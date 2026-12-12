import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  AGENT_GATE_KIND, ApprovalChannelGuardError, ApprovalReplayGuardError, ApprovalScopeDriftError,
  WorkflowStepConflictError, WorkbenchDatabase,
  type ApprovalDecision, type ApprovalRecord, type GateVerificationReceipt,
} from '@hulane/workbench-database';
import { HulaneMcpClient, HulaneToolError } from '@hulane/workbench-hulane-adapter';
import type { HulaneOptions } from './hulane.js';
import { actorGuard, beforeGuard, nameListGuard } from './query-guards.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GITHUB_LOGIN = /^[A-Za-z0-9-]{1,39}$/;
const HULANE_ITEM = /^((REQ|BUG)-[A-Za-z0-9._-]{1,100})$/;
const WAITING = /^waiting_/;

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Maps the controlled channel's failures onto their statuses: the gate route delegates here too. */
export function approvalFailure(reply: FastifyReply, error: unknown) {
  return failure(reply, error);
}

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof ApprovalScopeDriftError) {
    return reply.code(409).send({ error: error.message, reason: 'scope_drift' });
  }
  if (error instanceof ApprovalChannelGuardError) {
    return reply.code(409).send({ error: error.message, reason: 'approval_channel' });
  }
  if (error instanceof ApprovalReplayGuardError) {
    return reply.code(409).send({ error: error.message, reason: 'approval_replay' });
  }
  if (error instanceof WorkflowStepConflictError) {
    return reply.code(409).send({ error: error.message, reason: 'conflict' });
  }
  if (error instanceof HulaneToolError) {
    // The channel answered and refused (or answered nothing usable): the verification failed, the approval
    // stays requested, and the tool's own human-readable reason is what the page shows.
    return reply.code(502).send({ error: error.message, reason: 'hulane', tool: error.tool });
  }
  const message = error instanceof Error ? error.message : '';
  if (message.includes('hulane MCP server') || message.includes('did not answer within')) {
    return reply.code(502).send({ error: message, reason: 'hulane' });
  }
  if (message === 'Approval not found' || message === 'Workflow step not found') {
    return reply.code(404).send({ error: message });
  }
  if (message === 'Workflow run not found') {
    return reply.code(404).send({ error: message });
  }
  return reply.code(400).send({ error: message || 'Invalid approval request' });
}

/** One hulane ticket the queue shows read-only: the store's own waiting_* state, never a local row. */
export interface HulaneTicketView {
  key: string;
  project_id: string;
  project_slug: string;
  item_id: string;
  title: string;
  status: string;
  risk_level: string | null;
  revision: number;
  issue_number: number | null;
  github_issue_url: string | null;
  updated_at: string | null;
  /** The exact comment text approving this ticket's current revision requires. */
  proof: string;
}

export interface TicketSourceState {
  project_id: string;
  project_slug: string;
  reachable: boolean;
  error: string | null;
}

export interface ApprovalQueue {
  approvals: ApprovalRecord[];
  total: number;
  page: number;
  pageSize: number;
  tickets: HulaneTicketView[];
  /** Per-project reachability of the hulane ticket source: false means that source is shown unavailable. */
  sources: TicketSourceState[];
}

/**
 * The approval center's controlled channel of WB-015: a decision exists only after a hulane-control exchange
 * — the service reads the bound work item live, submits the matching event with the claimed `human:<login>`
 * actor, and hulane's own GitHub-comment verification (never a bare actor string) decides. A refused or
 * unreachable channel is a 502 with the tool's reason, and the approval stays exactly as it was. One client
 * per project, started lazily, ended with the app — the same shape the WB-009 sync service keeps.
 */
export class ApprovalCenterService {
  private readonly clients = new Map<string, HulaneMcpClient>();

  constructor(
    private readonly database: () => WorkbenchDatabase,
    private readonly options: HulaneOptions = {},
  ) {}

  /** The queue: local requested/decision rows (filtered, paged) plus the read-only hulane waiting_* tickets. */
  async queue(filter: {
    projectId?: string; decision?: ApprovalDecision; runId?: string; page?: number; pageSize?: number;
  }): Promise<ApprovalQueue> {
    const rows = this.database().workflows.listApprovals({
      ...(filter.projectId === undefined ? {} : { projectId: filter.projectId }),
      ...(filter.decision === undefined ? {} : { decision: filter.decision }),
      ...(filter.runId === undefined ? {} : { runId: filter.runId }),
      ...(filter.page === undefined ? {} : { page: filter.page }),
      ...(filter.pageSize === undefined ? {} : { pageSize: filter.pageSize }),
    });
    // A run-scoped read (the runs panel resolving its gate's approval row) skips the ticket walk entirely.
    if (filter.runId !== undefined) {
      return { ...rows, tickets: [], sources: [] };
    }
    const sources: TicketSourceState[] = [];
    const tickets: HulaneTicketView[] = [];
    for (const project of this.database().projects.list()) {
      if (filter.projectId !== undefined && project.id !== filter.projectId) continue;
      try {
        const store = await (await this.clientFor(project.id)).call<Record<string, any>>('hulane_status', {});
        const items = store.structured.items;
        for (const item of Object.values((items ?? {}) as Record<string, any>)) {
          if (!WAITING.test(String(item?.status ?? ''))) continue;
          const itemId = String(item.id);
          tickets.push({
            key: `${project.id}:${itemId}`,
            project_id: project.id,
            project_slug: project.slug,
            item_id: itemId,
            title: String(item.title ?? ''),
            status: String(item.status ?? ''),
            risk_level: item.risk_level === null || item.risk_level === undefined ? null : String(item.risk_level),
            revision: Number(item.revision ?? 0),
            issue_number: Number.isInteger(item.issue_number) && Number(item.issue_number) >= 1
              ? Number(item.issue_number) : null,
            github_issue_url: typeof item.github_issue_url === 'string' ? item.github_issue_url : null,
            updated_at: typeof item.updated_at === 'string' ? item.updated_at : null,
            proof: `HULANE_APPROVAL approve_requirement ${itemId} revision=${Number(item.revision ?? 0)}`,
          });
        }
        sources.push({ project_id: project.id, project_slug: project.slug, reachable: true, error: null });
      } catch (error) {
        // One unreadable project never sinks the queue: its tickets are named unavailable instead.
        sources.push({
          project_id: project.id, project_slug: project.slug, reachable: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { ...rows, tickets, sources };
  }

  /**
   * A decision's only door: the claimed login is an input the exchange compares against; the write happens
   * because the hulane side verified a GitHub comment (approve) or the channel read the item live (reject —
   * hulane's state machine carries no human-verified rejection event, and this service does not invent one).
   * Every failure leaves the approval `requested`.
   */
  async decide(approvalId: string, input: {
    decision: 'approved' | 'rejected'; claimedLogin: string; hulaneWorkItemId?: string;
  }): Promise<{ step: Awaited<ReturnType<WorkbenchDatabase['workflows']['decideGateApproval']>>; approval: ApprovalRecord; receipt: GateVerificationReceipt }> {
    const approval = this.database().workflows.findApproval(approvalId);
    if (approval === null) throw new Error('Approval not found');
    if (approval.decision !== 'requested') {
      throw new WorkflowStepConflictError(`This approval is already ${approval.decision}; only a requested one can be decided`);
    }
    const login = input.claimedLogin.trim();
    if (!GITHUB_LOGIN.test(login)) {
      throw new Error('claimedLogin 必须是 1–39 位 GitHub 登录名（字母、数字、连字符）');
    }
    const run = this.database().workflows.findRun(approval.run_id);
    if (run === null) throw new Error('Workflow run not found');

    // The item the decision verifies against: the row's binding, or the submit's claim — which binds on the
    // first live read, and never replaces an existing one.
    const claimedItem = typeof input.hulaneWorkItemId === 'string' ? input.hulaneWorkItemId.trim() : '';
    const itemId = approval.external_work_item_id ?? (claimedItem || '');
    if (!HULANE_ITEM.test(itemId)) {
      throw new Error('该审批未绑定 hulane 工单：请提供 hulaneWorkItemId（REQ-…/BUG-…）以便核验通道读取工单');
    }

    // 1. Live read: the channel must be up and the item must exist before any decision path runs.
    const client = await this.clientForProjectOf(run.work_item_id);
    const status = await client.call<Record<string, any>>('hulane_status', { id: itemId });
    const item = status.structured.item as Record<string, any>;
    const issueNumber = Number.isInteger(item.issue_number) && Number(item.issue_number) >= 1
      ? Number(item.issue_number) : null;
    // The first verified read binds the claimed item to the row, with the audit event beside it.
    if (approval.external_work_item_id === null) {
      this.database().workflows.bindExternalItem(approvalId, itemId, issueNumber);
    }

    let receipt: GateVerificationReceipt;
    if (input.decision === 'approved') {
      // 2a. The proof text the GitHub comment must carry for the item's current revision.
      const proof = `HULANE_APPROVAL approve_requirement ${itemId} revision=${Number(item.revision ?? 0)}`;
      // 3a. The hulane side verifies comment + permission + revision currency; its refusal throws.
      const transitioned = await client.call<Record<string, any>>('hulane_transition', {
        id: itemId,
        event: 'approve_requirement',
        actor: `human:${login}`,
        evidence: `workbench approval center decision on run ${run.id} step ${approval.step_id ?? ''} by ${login}`,
        sync: true,
      });
      const next = transitioned.structured.item as Record<string, any>;
      receipt = {
        verified: true,
        event: 'approve_requirement',
        actor: login,
        issue_number: issueNumber,
        proof,
        source: 'hulane_mcp',
        summary: `hulane-control 核验通过：Issue #${issueNumber ?? '?'} 评论与 ${proof} 一致，工单迁移至 ${String(next.status ?? '?')}`,
      };
    } else {
      // 2b. A rejection needs the channel and the item real, but no state migration: hulane defines no
      // human-verified reject event, and the receipt says exactly what was and was not verified.
      receipt = {
        verified: true,
        event: 'reject',
        actor: login,
        issue_number: issueNumber,
        proof: null,
        source: 'hulane_mcp',
        summary: `拒绝决策经受控通道提交：核验通道可达，工单 ${itemId} 已读取（hulane 状态机无人工验证拒绝事件，未提交状态迁移）`,
      };
    }

    // 4. Only a verified receipt reaches the repository; the scope binding is re-checked there. The two
    // gate families differ in exactly one behavior (REQ-43): a plain gate's approval IS the step's work
    // (the repository settles it succeeded); an agent authorization gate's approval only releases the
    // step back to running — the engine's own delegation chain takes over, and the settlement belongs to
    // the delegate job's terminal state. Verification, drift and rejection are identical for both.
    const step = this.database().workflows.decideGateApproval(approval.run_id, stepKeyOf(this.database(), approval), input.decision, receipt,
      approval.gate_kind === AGENT_GATE_KIND ? { onApprove: 'resume' } : {});
    // 5. The suspended advance: an approval requeues it (the repository's own resume — the walk continues
    // with no page and no request involved); a rejection stops it, the run having ended failed. A run whose
    // suspension predates the run-id column has no such job — a fresh advance is enqueued, the old move.
    const suspended = this.database().connection.prepare(`
      SELECT id FROM jobs WHERE workflow_run_id = ? AND kind = 'workflow.advance'
        AND state = 'waiting_approval'
    `).all(run.id) as Array<{ id: string }>;
    if (input.decision === 'approved') {
      if (suspended.length === 0) {
        const item = this.database().connection.prepare('SELECT project_id FROM work_items WHERE id = ?')
          .get(run.work_item_id) as { project_id: string } | undefined;
        if (item !== undefined) {
          const { enqueueWorkflowAdvance } = await import('@hulane/workbench-worker');
          enqueueWorkflowAdvance(this.database(), run.id, item.project_id);
        }
      } else {
        for (const job of suspended) this.database().jobs.approve(job.id);
      }
    } else {
      for (const job of suspended) this.database().jobs.requestCancel(job.id, 1);
    }
    return { step, approval: this.database().workflows.findApproval(approvalId)!, receipt };
  }

  async close(): Promise<void> {
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map(client => client.stop()));
  }

  /** The project client for the run's work item's project — where the bound repository's .hulane state lives. */
  private async clientForProjectOf(workItemId: string): Promise<HulaneMcpClient> {
    const row = this.database().connection.prepare(`
      SELECT p.id, p.repo_root FROM work_items w JOIN projects p ON p.id = w.project_id WHERE w.id = ?
    `).get(workItemId) as { id: string; repo_root: string } | undefined;
    if (row === undefined) throw new Error('Workflow run not found');
    return this.clientFor(row.id, row.repo_root);
  }

  /** One started client per project, built on the project's registered repository root. */
  private async clientFor(projectId: string, repoRoot?: string): Promise<HulaneMcpClient> {
    const existing = this.clients.get(projectId);
    if (existing) return existing;
    const root = repoRoot ?? this.database().projects.find(projectId)?.repo_root;
    if (!root) throw new Error('Project not found');
    const client = new HulaneMcpClient({
      ...(this.options.command === undefined ? {} : { command: this.options.command }),
      cwd: root,
      ...(this.options.callTimeoutMs === undefined ? {} : { callTimeoutMs: this.options.callTimeoutMs }),
    });
    await client.start();
    this.clients.set(projectId, client);
    return client;
  }
}

/** The gate step's key — decideGateApproval addresses steps by key, the approval row carries the id. */
function stepKeyOf(database: WorkbenchDatabase, approval: ApprovalRecord): string {
  if (approval.step_id === null) throw new WorkflowStepConflictError('This approval has no gate step');
  const step = database.workflows.stepsOf(approval.run_id).find(candidate => candidate.id === approval.step_id);
  if (step === undefined) throw new Error('Workflow step not found');
  return step.step_key;
}

/**
 * The approval center's API: the queue (both sources, the hulane one named unavailable when its channel is
 * down) and the controlled decision submit. The gate route in jobs.ts delegates here too — this is the only
 * writer the approvals table has.
 */
export function registerApprovalRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase, approvals: ApprovalCenterService,
): void {

  app.get<{ Querystring: Record<string, unknown> }>('/api/approvals', async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    try {
      const projectId = typeof query.projectId === 'string' && UUID.test(query.projectId)
        ? query.projectId : undefined;
      const decision = typeof query.decision === 'string' &&
        ['requested', 'approved', 'rejected', 'revoked'].includes(query.decision)
        ? query.decision as ApprovalDecision : undefined;
      const runId = typeof query.runId === 'string' && UUID.test(query.runId) ? query.runId : undefined;
      const page = query.page === undefined ? undefined : Number(query.page);
      const pageSize = query.pageSize === undefined ? undefined : Number(query.pageSize);
      return await approvals.queue({
        projectId,
        decision,
        runId,
        ...(page === undefined || !Number.isSafeInteger(page) ? {} : { page }),
        ...(pageSize === undefined || !Number.isSafeInteger(pageSize) ? {} : { pageSize }),
      });
    } catch (error) { return failure(reply, error); }
  });

  app.post<{ Params: { approvalId: string }; Body: unknown }>(
    '/api/approvals/:approvalId/decisions', async (request, reply) => {
      if (!UUID.test(request.params.approvalId)) return reply.code(400).send({ error: 'Invalid approval ID' });
      const body = bodyOf(request.body);
      try {
        if (typeof body.decision !== 'string' || !['approved', 'rejected'].includes(body.decision) ||
            typeof body.claimedLogin !== 'string' || !body.claimedLogin.trim()) {
          throw new Error('decision (approved|rejected) 与 claimedLogin 为必填');
        }
        const result = await approvals.decide(request.params.approvalId, {
          decision: body.decision as 'approved' | 'rejected',
          claimedLogin: body.claimedLogin,
          ...(typeof body.hulaneWorkItemId === 'string' ? { hulaneWorkItemId: body.hulaneWorkItemId } : {}),
        });
        return result;
      } catch (error) { return failure(reply, error); }
    });

  // REQ-47: deletes one decided approval row — the run's stream gains the approval_removed audit line with
  // the actor. A requested row is a 409 (the channel guard: deletion is not a decision); an approved row of a
  // still-live run is a 409 (the replay guard). An unknown id is a 404, so a repeated delete is 404 too.
  app.delete<{ Params: { approvalId: string }; Querystring: { actor?: string } }>('/api/approvals/:approvalId',
    async (request, reply) => {
      if (!UUID.test(request.params.approvalId)) return reply.code(400).send({ error: 'Invalid approval ID' });
      if (actorGuard((request.query as { actor?: string }).actor) === null) {
        return reply.code(400).send({ error: 'Invalid approval request' });
      }
      try {
        const deleted = database().workflows.deleteApproval(request.params.approvalId,
          (request.query as { actor: string }).actor);
        return deleted ? reply.code(204).send() : reply.code(404).send({ error: 'Approval not found' });
      } catch (error) { return failure(reply, error); }
    });

  // REQ-47: the decided rows' batch purge — rejected/revoked only, never approved (replay) nor requested
  // (channel); `before` required. Every affected run keeps one summary approval_removed audit event.
  app.delete<{ Querystring: { decision?: string; before?: string; actor?: string } }>('/api/approvals',
    async (request, reply) => {
      const query = request.query as { decision?: string; before?: string; actor?: string };
      if (actorGuard(query.actor) === null) return reply.code(400).send({ error: 'Invalid approval request' });
      const decisions = nameListGuard(query.decision, ['rejected', 'revoked']) as ApprovalDecision[] | null;
      if (decisions === null) {
        return reply.code(400).send({ error: 'decision must be a rejected/revoked list — approved and requested never purge' });
      }
      const before = beforeGuard(query.before);
      if (before === null) return reply.code(400).send({ error: 'before is required and must be an ISO date' });
      try {
        return { deleted: database().workflows.purgeApprovalsDecided(before, decisions) };
      } catch (error) { return failure(reply, error); }
    });
}
