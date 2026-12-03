import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  RequirementNotFoundError, WorkbenchDatabase, WorkItemConflictError,
  type WorkItemRecord, type WorkItemWithRef,
} from '@hulane/workbench-database';
import { HulaneMcpClient, HulaneToolError } from '@hulane/workbench-hulane-adapter';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION = /^[1-9][0-9]{0,8}$/;

/**
 * The delivery policy the workbench's own offline creations carry: `delivery_required=false` without a
 * non-empty `delivery_reason` is refused by the control plane's hardening, so every offline ticket states
 * why no standalone delivery is asked for. A request may override it explicitly (≤500 characters).
 */
const DEFAULT_DELIVERY_REASON = '工作台离线建单：无独立发布诉求，按批次随合并后的批量发布出镜像';

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof RequirementNotFoundError) return reply.code(404).send({ error: 'Requirement not found' });
  if (error instanceof WorkItemConflictError) {
    return reply.code(409).send({ error: error.message, reason: 'conflict' });
  }
  if (error instanceof HulaneToolError) {
    return reply.code(502).send({ error: error.message, reason: 'hulane', tool: error.tool });
  }
  if (error instanceof Error && error.message.includes('hulane MCP server')) {
    return reply.code(502).send({ error: error.message, reason: 'hulane' });
  }
  const message = error instanceof Error ? error.message : '';
  if (message === 'Work item not found' || message === 'Project not found') {
    return reply.code(404).send({ error: message });
  }
  return reply.code(400).send({ error: 'Invalid work item request' });
}

export interface HulaneOptions {
  /** The command that serves the hulane-control MCP; tests inject the fake here. */
  command?: readonly string[];
  callTimeoutMs?: number;
}

/**
 * The hulane sync of WB-009: link a requirement version's project to a Hulane work item — an existing one read
 * through `hulane_status`, or a new one created offline through `hulane_open_work_item` — and flush it online when
 * the window comes. Every write goes through the adapter, the mirror records the external revision as CAS, and a
 * read that moved is a conflict a person resolves. One client per project, started lazily, ended with the app.
 */
export class HulaneSyncService {
  private readonly clients = new Map<string, HulaneMcpClient>();

  constructor(
    private readonly database: () => WorkbenchDatabase,
    private readonly options: HulaneOptions = {},
  ) {}

  /** Links an existing Hulane work item: its current state is read first and mirrored as-is. */
  async linkExisting(
    requirementId: string, versionId: string, projectId: string,
    input: { hulaneWorkItemId: string; idempotencyKey: string; subtaskId?: string | null; actor: string },
  ): Promise<WorkItemWithRef> {
    // The replay check comes before every adapter call: a retried link touches no server at all.
    const replayed = this.database().workItems.byIdempotencyKey(input.idempotencyKey);
    if (replayed !== null) return replayed;
    const status = await (await this.clientFor(projectId)).call<Record<string, any>>('hulane_status',
      { id: input.hulaneWorkItemId });
    const item = status.structured.item as Record<string, any>;
    const result = this.database().workItems.link(requirementId, versionId, projectId, {
      hulaneWorkItemId: input.hulaneWorkItemId,
      idempotencyKey: input.idempotencyKey,
      subtaskId: input.subtaskId ?? null,
      issuePending: item.issue_pending === true,
      externalStatus: String(item.status ?? ''),
      externalRevision: Number(item.revision ?? 0),
      actor: input.actor,
    });
    return result.link;
  }

  /**
   * Creates the Hulane work item offline first (zero network): the ticket exists in the repository's local state
   * with `issue_pending`, and the workbench mirror records exactly that. The idempotency key is what makes a
   * retried creation land on this row instead of a second ticket.
   */
  async createOffline(
    requirementId: string, versionId: string, projectId: string,
    input: {
      title: string; type: string; riskLevel: string; plannerSummary: string;
      acceptanceCriteria: readonly string[]; idempotencyKey: string; subtaskId?: string | null; actor: string;
      deliveryReason?: string;
    },
  ): Promise<WorkItemWithRef> {
    // The replay check comes before the offline creation: a retried create makes no second ticket.
    const replayed = this.database().workItems.byIdempotencyKey(input.idempotencyKey);
    if (replayed !== null) return replayed;
    const opened = await (await this.clientFor(projectId)).call<Record<string, any>>('hulane_open_work_item', {
      title: input.title,
      type: input.type,
      risk_level: input.riskLevel,
      delivery_required: false,
      delivery_reason: input.deliveryReason?.trim() || DEFAULT_DELIVERY_REASON,
      skip_allowed: true,
      planner_summary: input.plannerSummary,
      acceptance_criteria: [...input.acceptanceCriteria],
    });
    const item = opened.structured.item as Record<string, any>;
    const result = this.database().workItems.link(requirementId, versionId, projectId, {
      hulaneWorkItemId: String(item.id),
      idempotencyKey: input.idempotencyKey,
      subtaskId: input.subtaskId ?? null,
      issuePending: true,
      externalStatus: String(item.status ?? ''),
      externalRevision: Number(item.revision ?? 0),
      actor: input.actor,
    });
    return result.link;
  }

  /** The online window: flush the pending ticket to its GitHub Issue and record the produced evidence. */
  async flush(workItemId: string, expectedRevision: number, actor: string): Promise<WorkItemWithRef> {
    const link = this.database().workItems.find(workItemId);
    if (link === null) throw new Error('Work item not found');
    if (link.ref?.issue_pending !== true) {
      throw new WorkItemConflictError('This work item has no pending GitHub Issue to flush');
    }
    const flushed = await (await this.clientFor(link.item.project_id)).call<Record<string, any>>('hulane_flush',
      { id: link.ref.hulane_work_item_id, actor: 'orchestrator', evidence: `workbench flush by ${actor}` });
    return this.database().workItems.recordFlush(workItemId, expectedRevision, {
      githubIssueUrl: String(flushed.structured.issue_url),
      githubIssueNumber: Number(flushed.structured.issue_number),
      externalStatus: String((flushed.structured.item as Record<string, any>).status ?? ''),
      externalRevision: Number((flushed.structured.item as Record<string, any>).revision ?? 0),
      actor,
    });
  }

  /** The read-only truth check: the external revision moves, the mirror says conflict — never a silent success. */
  async verify(workItemId: string, expectedRevision: number, actor: string): Promise<WorkItemWithRef> {
    const link = this.database().workItems.find(workItemId);
    if (link === null) throw new Error('Work item not found');
    const pending = link.ref?.issue_pending === true;
    const status = await (await this.clientFor(link.item.project_id)).call<Record<string, any>>('hulane_status',
      { id: link.ref!.hulane_work_item_id, ...(pending ? {} : { refresh_from_github: true }) });
    const item = status.structured.item as Record<string, any>;
    return this.database().workItems.verify(workItemId, expectedRevision, {
      externalRevision: Number(item.revision ?? 0),
      externalStatus: String(item.status ?? ''),
      issuePending: item.issue_pending === true,
      githubIssueUrl: item.github_issue_url ?? null,
      actor,
    });
  }

  /** A person reads the conflict and records the external read as the truth. */
  resolve(workItemId: string, expectedRevision: number, actor: string): WorkItemWithRef {
    const link = this.database().workItems.find(workItemId);
    if (link === null) throw new Error('Work item not found');
    if (link.item.status !== 'conflict' || link.ref === null) {
      throw new WorkItemConflictError('Only a conflicting work item can be resolved');
    }
    return this.database().workItems.resolveConflict(workItemId, expectedRevision, {
      externalRevision: link.ref.external_revision,
      externalStatus: link.ref.external_status,
      actor,
    });
  }

  async close(): Promise<void> {
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map(client => client.stop()));
  }

  /**
   * One started client per project, built on the project's registered repository root. A client whose server
   * fails to start is not cached: the next call tries again.
   */
  private async clientFor(projectId: string): Promise<HulaneMcpClient> {
    const existing = this.clients.get(projectId);
    if (existing) return existing;
    const project = this.database().projects.find(projectId);
    if (project === null) throw new Error('Project not found');
    const client = new HulaneMcpClient({
      ...(this.options.command === undefined ? {} : { command: this.options.command }),
      cwd: project.repo_root,
      ...(this.options.callTimeoutMs === undefined ? {} : { callTimeoutMs: this.options.callTimeoutMs }),
    });
    await client.start();
    this.clients.set(projectId, client);
    return client;
  }
}

/** The requirement version a work-item request names, or the requirement's current one. */
function versionOf(
  reply: FastifyReply, database: () => WorkbenchDatabase, requirementId: string, body: Record<string, unknown>,
): string | null {
  if (body.version === undefined) {
    const current = database().requirements.versions(requirementId).at(-1);
    if (current === undefined) {
      reply.code(404).send({ error: 'Requirement not found' });
      return null;
    }
    return current.id;
  }
  if (typeof body.version !== 'number' || !VERSION.test(String(body.version))) {
    reply.code(400).send({ error: 'Invalid work item request' });
    return null;
  }
  const version = database().requirements.version(requirementId, body.version);
  if (version === null) {
    reply.code(404).send({ error: 'Requirement version not found' });
    return null;
  }
  return version.id;
}

function itemOf(database: () => WorkbenchDatabase, requirementId: string, workItemId: string): WorkItemRecord | null {
  if (!UUID.test(workItemId)) return null;
  const link = database().workItems.find(workItemId);
  return link !== null && link.item.requirement_id === requirementId ? link.item : null;
}

export function registerWorkItemRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase, hulane: HulaneSyncService,
): void {
  const BASE = '/api/requirements/:id/work-items';

  app.get<{ Params: { id: string }; Querystring: { version?: string } }>(BASE, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid requirement ID' });
    const query = request.query as { version?: string };
    if (database().requirements.find(request.params.id) === null) {
      return reply.code(404).send({ error: 'Requirement not found' });
    }
    try {
      if (query.version === undefined) return { links: database().workItems.list(request.params.id) };
      const version = Number(query.version);
      if (!Number.isSafeInteger(version) || !VERSION.test(String(version))) {
        return reply.code(400).send({ error: 'Invalid work item request' });
      }
      const record = database().requirements.version(request.params.id, version);
      if (record === null) return reply.code(404).send({ error: 'Requirement version not found' });
      return { links: database().workItems.ofVersion(record.id) };
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { id: string } }>(`${BASE}/pending`, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid requirement ID' });
    if (database().requirements.find(request.params.id) === null) {
      return reply.code(404).send({ error: 'Requirement not found' });
    }
    return { links: database().workItems.pendingSync(request.params.id) };
  });

  app.post<{ Params: { id: string }; Body: unknown }>(BASE, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid requirement ID' });
    const body = bodyOf(request.body);
    try {
      if (typeof body.projectId !== 'string' || !UUID.test(body.projectId) ||
          typeof body.idempotencyKey !== 'string' ||
          typeof body.actor !== 'string' || !body.actor.trim()) {
        throw new Error('projectId, idempotencyKey and actor are required');
      }
      const versionId = versionOf(reply, database, request.params.id, body);
      if (versionId === null) return reply;
      const subtaskId = body.subtaskId === undefined ? null
        : (typeof body.subtaskId === 'string' && UUID.test(body.subtaskId) ? body.subtaskId : null);
      // An existing ticket links by id; a missing one is created offline in the project's own Hulane state.
      if (typeof body.hulaneWorkItemId === 'string' && body.hulaneWorkItemId.trim()) {
        const link = await hulane.linkExisting(request.params.id, versionId, body.projectId, {
          hulaneWorkItemId: body.hulaneWorkItemId.trim(),
          idempotencyKey: body.idempotencyKey,
          subtaskId,
          actor: body.actor,
        });
        return reply.code(201).send(link);
      }
      const create = bodyOf(body.create);
      if (typeof create.title !== 'string' || !create.title.trim() ||
          typeof create.type !== 'string' ||
          typeof create.riskLevel !== 'string' ||
          typeof create.plannerSummary !== 'string' ||
          !Array.isArray(create.acceptanceCriteria) ||
          create.acceptanceCriteria.some(item => typeof item !== 'string') ||
          create.acceptanceCriteria.length === 0) {
        throw new Error('Creating offline needs title, type, riskLevel, plannerSummary and acceptanceCriteria');
      }
      // An explicit delivery reason overrides the default policy text; it must be text of at most 500 characters.
      let deliveryReason: string | undefined;
      if (create.deliveryReason !== undefined) {
        if (typeof create.deliveryReason !== 'string' || !create.deliveryReason.trim() ||
            create.deliveryReason.trim().length > 500) {
          throw new Error('deliveryReason must be non-empty text of at most 500 characters');
        }
        deliveryReason = create.deliveryReason.trim();
      }
      const link = await hulane.createOffline(request.params.id, versionId, body.projectId, {
        title: create.title, type: create.type, riskLevel: create.riskLevel,
        plannerSummary: create.plannerSummary,
        acceptanceCriteria: create.acceptanceCriteria as readonly string[],
        idempotencyKey: body.idempotencyKey,
        subtaskId,
        actor: body.actor,
        ...(deliveryReason === undefined ? {} : { deliveryReason }),
      });
      return reply.code(201).send(link);
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { id: string; workItemId: string } }>(`${BASE}/:workItemId`, async (request, reply) => {
    if (!UUID.test(request.params.id) || !UUID.test(request.params.workItemId)) {
      return reply.code(400).send({ error: 'Invalid requirement ID' });
    }
    const link = database().workItems.find(request.params.workItemId);
    if (link === null || link.item.requirement_id !== request.params.id) {
      return reply.code(404).send({ error: 'Work item not found' });
    }
    return { ...link, events: database().workItems.eventsOf(link.item.id) };
  });

  app.post<{ Params: { id: string; workItemId: string }; Body: unknown }>(
    `${BASE}/:workItemId/flush`, async (request, reply) => {
      if (!UUID.test(request.params.id) || !UUID.test(request.params.workItemId)) {
        return reply.code(400).send({ error: 'Invalid requirement ID' });
      }
      const body = bodyOf(request.body);
      if (itemOf(database, request.params.id, request.params.workItemId) === null) {
        return reply.code(404).send({ error: 'Work item not found' });
      }
      try {
        if (typeof body.expectedRevision !== 'number' || typeof body.actor !== 'string' || !body.actor.trim()) {
          throw new Error('expectedRevision and actor are required');
        }
        return await hulane.flush(request.params.workItemId, body.expectedRevision, body.actor);
      } catch (error) { return failure(reply, error); }
    });

  app.post<{ Params: { id: string; workItemId: string }; Body: unknown }>(
    `${BASE}/:workItemId/verify`, async (request, reply) => {
      if (!UUID.test(request.params.id) || !UUID.test(request.params.workItemId)) {
        return reply.code(400).send({ error: 'Invalid requirement ID' });
      }
      const body = bodyOf(request.body);
      if (itemOf(database, request.params.id, request.params.workItemId) === null) {
        return reply.code(404).send({ error: 'Work item not found' });
      }
      try {
        if (typeof body.expectedRevision !== 'number' || typeof body.actor !== 'string' || !body.actor.trim()) {
          throw new Error('expectedRevision and actor are required');
        }
        return await hulane.verify(request.params.workItemId, body.expectedRevision, body.actor);
      } catch (error) { return failure(reply, error); }
    });

  app.post<{ Params: { id: string; workItemId: string }; Body: unknown }>(
    `${BASE}/:workItemId/resolve`, async (request, reply) => {
      if (!UUID.test(request.params.id) || !UUID.test(request.params.workItemId)) {
        return reply.code(400).send({ error: 'Invalid requirement ID' });
      }
      const body = bodyOf(request.body);
      if (itemOf(database, request.params.id, request.params.workItemId) === null) {
        return reply.code(404).send({ error: 'Work item not found' });
      }
      try {
        if (typeof body.expectedRevision !== 'number' || typeof body.actor !== 'string' || !body.actor.trim()) {
          throw new Error('expectedRevision and actor are required');
        }
        return hulane.resolve(request.params.workItemId, body.expectedRevision, body.actor);
      } catch (error) { return failure(reply, error); }
    });

  app.delete<{ Params: { id: string; workItemId: string }; Querystring: { actor?: string } }>(
    `${BASE}/:workItemId`, async (request, reply) => {
      if (!UUID.test(request.params.id) || !UUID.test(request.params.workItemId)) {
        return reply.code(400).send({ error: 'Invalid requirement ID' });
      }
      const actor = (request.query as { actor?: string }).actor;
      if (typeof actor !== 'string' || !actor.trim()) {
        return reply.code(400).send({ error: 'Invalid work item request' });
      }
      if (itemOf(database, request.params.id, request.params.workItemId) === null) {
        return reply.code(404).send({ error: 'Work item not found' });
      }
      const removed = database().workItems.removeLink(request.params.workItemId, actor);
      return removed ? reply.code(204).send() : reply.code(404).send({ error: 'Work item not found' });
    });
}
