import type { FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import {
  WorkbenchDatabase, WorkflowDefinitionInvalidError, WorkflowDraftConflictError, WorkflowPointerConflictError,
  WorkflowPublishedReferencedError, readRoster, type PublishEnvironmentFacts,
} from '@hulane/workbench-database';
import { actorGuard } from './query-guards.js';
import { buildConfigScan, type ConfigScanOptions } from './config-scan.js';

/**
 * The workflow designer's HTTP surface of REQ-31 (WB-027 CP1): draft CRUD with CAS revisions, publish,
 * the current-version pointer with its rollback, the versioned export/import envelope, and the read-only
 * preview. Publish is the only write path to a runnable definition and it goes through the repository's
 * single transaction; every failure maps to 400 (the itemized validation errors), 404 (unknown draft,
 * definition, project or pointer) or 409 (a CAS conflict) — never a local path in the response.
 *
 * Environment facts (REQ-27 / WB-027 CP2, the TOCTOU settlement): a publish or preview assembles the
 * discovered agent/MCP lists from the read-only configuration discovery (WB-026 CP1) for exactly one
 * project, chosen in a fixed order — the draft's own `project_id` binding first, the request's explicit
 * `projectId` as an override when provided, and when neither is present the facts stay undefined so a
 * document holding agent/mcp steps fails closed exactly as before (the validation reports it, publish
 * lands nothing). The facts are read fresh at request time from the draft row, never from a stale
 * caller's copy.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKFLOW_NAME = /^[a-z0-9][a-z0-9-_]{1,63}$/;
const BASE = '/api/workflows/designer';

const bodyOf = (value: unknown): Record<string, unknown> =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;

const actorOf = (body: Record<string, unknown>): string =>
  typeof body.actor === 'string' && body.actor.trim() !== '' && body.actor.length <= 100 ? body.actor : 'web';

/** The registered project's root, or null when the id is not a registered project (the caller maps 404). */
function projectRootOf(database: () => WorkbenchDatabase, projectId: string): string | null {
  if (!UUID.test(projectId)) return null;
  const project = database().projects.find(projectId);
  // The repository may have disappeared since registration; publish then fails closed on the missing facts.
  return project === null || !existsSync(project.repo_root) ? null : project.repo_root;
}

/** Assembles the publish facts from the read-only discovery; any failure yields undefined (fail-closed). */
function environmentFacts(
  database: () => WorkbenchDatabase, projectId: unknown, scanOptions: ConfigScanOptions,
): PublishEnvironmentFacts | undefined {
  if (typeof projectId !== 'string') return undefined;
  try {
    const repoRoot = projectRootOf(database, projectId);
    if (repoRoot === null) return undefined;
    const scan = buildConfigScan(projectId, repoRoot, scanOptions);
    // The roster dimension (REQ-43): the declared register of executable agents, read fresh from the
    // project's roster file. An absent, unreadable or invalid roster stays undefined — a document with
    // agent steps then fails closed on the missing facts, exactly like a broken discovery.
    const roster = readRoster(repoRoot);
    return {
      agents: scan.catalog.agents.map(agent => ({ name: agent.id, available: agent.available })),
      mcpServers: scan.project.mcpServers.map(server => ({
        name: server.name, disabled: server.disabled, protectedEntry: server.protectedEntry,
      })),
      // The registered-project dimension (REQ-37 D4): read from the workbench's own registry — a source
      // separate from the configuration discovery — so a `project_task` step's target can be proven to
      // exist. A registry read that fails fails the whole facts closed, exactly like the discovery.
      projects: database().projects.list().map(project => ({ id: project.id, slug: project.slug })),
      ...(roster === null ? {} : { roster: roster.entries }),
    };
  } catch {
    // The discovery is read-only but the world it reads can be broken: publish refuses rather than degrade.
    return undefined;
  }
}

/**
 * The project the environment facts are assembled for (D4): the draft's own `project_id` binding is
 * the default source of truth, the request's explicit `projectId` string overrides it, and when both
 * are absent the undefined result keeps the existing fail-closed semantics for agent/mcp documents.
 *
 * REQ-40 (WB-027 CARRYOVER #5, Issue #160): draft deletion joins the audit — the DELETE route names the
 * actor (defaulting to the web client) and the repo appends the `draft_deleted` event in the same
 * transaction, while the read-only `GET /events` route exposes the whole trail (optional `name` filter).
 */
function factsProjectOf(draft: { project_id: string | null }, body: Record<string, unknown>): string | undefined {
  if (typeof body.projectId === 'string') return body.projectId;
  return draft.project_id ?? undefined;
}

export function registerWorkflowDesignerRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase,
  configScanOptions: ConfigScanOptions = {},
): void {
  const scanOptions: ConfigScanOptions = {
    ...(configScanOptions.sourceRoot === undefined ? {} : { sourceRoot: configScanOptions.sourceRoot }),
    ...(configScanOptions.hulaneSourceRoot === undefined ? {} : { hulaneSourceRoot: configScanOptions.hulaneSourceRoot }),
    ...(configScanOptions.authFile === undefined ? {} : { authFile: configScanOptions.authFile }),
    ...(configScanOptions.globalRoot === undefined ? {} : { globalRoot: configScanOptions.globalRoot }),
  };
  const designer = () => database().workflowDesigner;

  // ---- drafts -------------------------------------------------------------

  app.post<{ Body: unknown }>(`${BASE}/drafts`, async (request, reply) => {
    const body = bodyOf(request.body);
    try {
      if (typeof body.name !== 'string' || typeof body.source !== 'string') {
        return reply.code(400).send({ error: 'name and source are required' });
      }
      const draft = designer().createDraft({
        name: body.name,
        source: body.source as 'blank' | 'template' | 'copy' | 'import',
        actor: actorOf(body),
        ...(body.document === undefined ? {} : { document: body.document }),
        ...(body.projectId === undefined ? {} : { projectId: body.projectId as string | null }),
        ...(body.fromDefinitionId === undefined ? {} : { fromDefinitionId: body.fromDefinitionId as string }),
        ...(body.envelope === undefined ? {} : { envelope: body.envelope }),
      });
      return reply.code(201).send(draft);
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get(`${BASE}/drafts`, async () => ({ drafts: designer().drafts() }));

  app.get<{ Params: { id: string } }>(`${BASE}/drafts/:id`, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid draft ID' });
    const draft = designer().findDraft(request.params.id);
    if (draft === null) return reply.code(404).send({ error: 'Workflow draft not found' });
    return draft;
  });

  app.patch<{ Params: { id: string }; Body: unknown }>(`${BASE}/drafts/:id`, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid draft ID' });
    const body = bodyOf(request.body);
    try {
      if (body.document === undefined || !Number.isSafeInteger(body.revision)) {
        return reply.code(400).send({ error: 'document and revision are required' });
      }
      const draft = designer().updateDraft(request.params.id, body.revision as number, body.document, actorOf(body));
      return draft;
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.delete<{ Params: { id: string }; Body: unknown }>(`${BASE}/drafts/:id`, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid draft ID' });
    // REQ-40: the actor rides the (optional) body like every other designer write; without one the route
    // answers as the web client. The 204/404 response face is unchanged.
    if (!designer().deleteDraft(request.params.id, actorOf(bodyOf(request.body)))) {
      return reply.code(404).send({ error: 'Workflow draft not found' });
    }
    return reply.code(204).send();
  });

  // ---- publish / preview --------------------------------------------------

  app.post<{ Params: { id: string }; Body: unknown }>(`${BASE}/drafts/:id/publish`, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid draft ID' });
    const body = bodyOf(request.body);
    try {
      const draft = designer().findDraft(request.params.id);
      if (draft === null) return reply.code(404).send({ error: 'Workflow draft not found' });
      // D4: the draft's own binding is the default fact source; the explicit body projectId overrides.
      const facts = environmentFacts(database, factsProjectOf(draft, body), scanOptions);
      const result = designer().publish(request.params.id, actorOf(body), {
        ...(facts === undefined ? {} : { facts }),
        ...(body.expectedRevision === undefined ? {} : { expectedRevision: body.expectedRevision as number }),
      });
      return result;
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post<{ Params: { id: string }; Body: unknown }>(`${BASE}/drafts/:id/preview`, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid draft ID' });
    const body = bodyOf(request.body);
    try {
      const draft = designer().findDraft(request.params.id);
      if (draft === null) return reply.code(404).send({ error: 'Workflow draft not found' });
      // D4: same fact source order as publish — binding first, explicit override, else fail-closed.
      const facts = environmentFacts(database, factsProjectOf(draft, body), scanOptions);
      return designer().preview(request.params.id, facts);
    } catch (error) {
      return failure(reply, error);
    }
  });

  // The published manifest of REQ-27 (WB-027 CP2): every current-version pointer for the start face and
  // the template library's published list. Read-only; the single-pointer route above stays untouched.
  app.get(`${BASE}/published`, async () => ({ published: designer().publishedPointers() }));

  // ---- the published pointer ----------------------------------------------

  app.get<{ Params: { name: string } }>(`${BASE}/published/:name`, async (request, reply) => {
    if (!WORKFLOW_NAME.test(request.params.name)) {
      return reply.code(400).send({ error: 'A workflow name is 2–64 lowercase letters, digits, dashes or underscores' });
    }
    const pointer = designer().publishedPointer(request.params.name);
    if (pointer === null) return reply.code(404).send({ error: 'Workflow is not published' });
    return pointer;
  });

  app.post<{ Params: { name: string }; Body: unknown }>(`${BASE}/published/:name/rollback`, async (request, reply) => {
    if (!WORKFLOW_NAME.test(request.params.name)) {
      return reply.code(400).send({ error: 'A workflow name is 2–64 lowercase letters, digits, dashes or underscores' });
    }
    const body = bodyOf(request.body);
    try {
      const pointer = designer().rollback(request.params.name, actorOf(body), {
        ...(body.expectedDefinitionId === undefined ? {} : { expectedDefinitionId: body.expectedDefinitionId as string }),
        ...(body.toDefinitionId === undefined ? {} : { toDefinitionId: body.toDefinitionId as string }),
      });
      return pointer;
    } catch (error) {
      return failure(reply, error);
    }
  });

  // ---- export / import ------------------------------------------------------

  app.post<{ Params: { id: string }; Body: unknown }>(`${BASE}/definitions/:id/export`, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid definition ID' });
    const body = bodyOf(request.body);
    try {
      return designer().exportDefinition(request.params.id, actorOf(body));
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post<{ Body: unknown }>(`${BASE}/imports`, async (request, reply) => {
    const body = bodyOf(request.body);
    try {
      if (body.envelope === undefined) return reply.code(400).send({ error: 'envelope is required' });
      const draft = designer().importEnvelope(body.envelope, actorOf(body), {
        ...(body.projectId === undefined ? {} : { projectId: body.projectId as string | null }),
      });
      return reply.code(201).send(draft);
    } catch (error) {
      return failure(reply, error);
    }
  });

  // REQ-51 (Gate A approved): deletes one published workflow name outright — the publish-chain audit
  // events, the current-version pointer and every definition version of the name leave in one repository
  // transaction (the approved order), while runs are never touched. A name-shaped path is required (400
  // otherwise) and the ask names its actor (400 otherwise, the REQ-47 cleanup convention). Any run —
  // terminal included — still referencing one of the name's definitions refuses with 409 `run_reference`
  // (the REQ-47 run cleanup is the way out), an unknown name is 404, a deleted name is gone for good and
  // can publish fresh from version 1.
  app.delete<{ Params: { name: string }; Querystring: { actor?: string } }>(
    `${BASE}/published/:name`, async (request, reply) => {
      if (!WORKFLOW_NAME.test(request.params.name)) {
        return reply.code(400).send({ error: 'A workflow name is 2–64 lowercase letters, digits, dashes or underscores' });
      }
      const actor = actorGuard((request.query as { actor?: string }).actor);
      if (actor === null) {
        return reply.code(400).send({ error: 'Invalid workflow designer request' });
      }
      try {
        const deleted = designer().deletePublished(request.params.name, actor);
        return deleted ? reply.code(204).send() : reply.code(404).send({ error: 'Workflow is not published' });
      } catch (error) {
        if (error instanceof WorkflowPublishedReferencedError) {
          return reply.code(409).send({
            error: error.message, reason: 'run_reference', runs: error.runs,
          });
        }
        return failure(reply, error);
      }
    });

  // ---- the publish-chain audit (REQ-40) ------------------------------------

  // The whole audit trail, newest last — read-only, no name filter gives every workflow's events, an
  // optional `name` narrows to one workflow under the same name contract as the published-pointer route.
  app.get(`${BASE}/events`, async (request, reply) => {
    const { name } = request.query as { name?: unknown };
    if (name !== undefined && (typeof name !== 'string' || !WORKFLOW_NAME.test(name))) {
      return reply.code(400).send({ error: 'A workflow name is 2–64 lowercase letters, digits, dashes or underscores' });
    }
    return { events: designer().eventsOf(name) };
  });
}

/** Every designer failure maps here: the itemized 400, the two conflicts, and the not-found messages. */
function failure(
  reply: { code: (code: number) => { send: (body: unknown) => unknown } },
  error: unknown,
): unknown {
  if (error instanceof WorkflowDefinitionInvalidError) {
    return reply.code(400).send({ error: error.message, errors: error.errors });
  }
  if (error instanceof WorkflowDraftConflictError || error instanceof WorkflowPointerConflictError) {
    return reply.code(409).send({ error: error.message });
  }
  const message = error instanceof Error ? error.message : '工作流设计器请求失败';
  if (message === 'Workflow draft not found' || message === 'Workflow definition not found' ||
      message === 'Project not found') {
    return reply.code(404).send({ error: message });
  }
  if (message === 'Workflow is not published') return reply.code(404).send({ error: message });
  return reply.code(400).send({ error: message });
}
