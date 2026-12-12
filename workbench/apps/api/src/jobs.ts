import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  HULANE_DEV_TEMPLATE,
  JobConflictError, JobStateError, TERMINAL_JOB_STATES, TERMINAL_RUN_STATES, WorkbenchDatabase,
  WorkflowDefinitionInvalidError, WorkflowStepConflictError, type JobState,
} from '@hulane/workbench-database';
import type { ApprovalCenterService } from './approvals.js';
import { approvalFailure } from './approvals.js';
import { actorGuard, beforeGuard, nameListGuard } from './query-guards.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID = /^ses_[A-Za-z0-9]+$/;
const STATES = new Set(['pending', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'needs_attention']);

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof JobConflictError) {
    return reply.code(409).send({ error: error.message, reason: 'conflict' });
  }
  if (error instanceof JobStateError) {
    return reply.code(409).send({ error: error.message, reason: 'job_state' });
  }
  if (error instanceof WorkflowStepConflictError) {
    return reply.code(409).send({ error: error.message, reason: 'run_state' });
  }
  const message = error instanceof Error ? error.message : '';
  if (message === 'Job not found' || message === 'Project not found' || message === 'Workflow run not found') {
    return reply.code(404).send({ error: message });
  }
  if (message === 'Workflow run does not belong to this project') {
    return reply.code(400).send({ error: message, reason: 'workflow_run_project_mismatch' });
  }
  if (process.env.WB_DEBUG_ROUTES === '1') {
    console.error('[dbg] route error:', message || String(error));
  }
  return reply.code(400).send({ error: 'Invalid job request' });
}

/** The payload's title, read defensively: a corrupt or titleless payload answers as an untitled row. */
function titleOfWorkItem(payloadJson: unknown): string {
  if (typeof payloadJson !== 'string') return '';
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const title = (parsed as Record<string, unknown>).title;
      if (typeof title === 'string') return title;
    }
  } catch { /* a payload that is not JSON reads as untitled; the row itself is still served */ }
  return '';
}

/**
 * The job API of WB-012: enqueue (idempotent by key), read the queue and one job with its attempts, cancel,
 * and the workflow endpoints of WB-013. Nothing here runs anything — the standalone Worker claims from the
 * same database — so a job enqueued from a page keeps running with the page closed and the API restarted.
 * (REQ-7: a gate-waiting job resumes only through the approval center's controlled channel.)
 */
export function registerJobRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase, approvals: ApprovalCenterService,
): void {
  const BASE = '/api/jobs';

  app.post<{ Body: unknown }>(BASE, async (request, reply) => {
    const body = bodyOf(request.body);
    try {
      if (typeof body.kind !== 'string' || typeof body.projectId !== 'string' ||
          typeof body.idempotencyKey !== 'string') {
        throw new Error('kind, projectId and idempotencyKey are required');
      }
      const result = database().jobs.enqueue({
        kind: body.kind,
        projectId: body.projectId,
        idempotencyKey: body.idempotencyKey,
        ...(body.payload === undefined || (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload))
          ? { payload: body.payload as Record<string, unknown> }
          : {}),
        ...(body.maxAttempts === undefined ? {} : { maxAttempts: body.maxAttempts as number }),
        ...(body.opencodeSessionId === undefined ? {} : { opencodeSessionId: body.opencodeSessionId as string }),
        ...(body.workflowRunId === undefined ? {} : { workflowRunId: body.workflowRunId as string }),
      });
      return reply.code(result.created ? 201 : 200).send(result.job);
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Querystring: { projectId?: string; state?: string } }>(BASE, async (request, reply) => {
    const query = request.query as { projectId?: string; state?: string };
    try {
      if (query.projectId !== undefined && !UUID.test(query.projectId)) {
        throw new Error('Invalid job request');
      }
      let states: JobState[] | undefined;
      if (query.state !== undefined) {
        states = query.state.split(',').map(part => part.trim()).filter(Boolean) as JobState[];
        if (states.some(state => !STATES.has(state))) throw new Error('Invalid job request');
      }
      return { jobs: database().jobs.list({
        ...(query.projectId === undefined ? {} : { projectId: query.projectId }),
        ...(states === undefined || states.length === 0 ? {} : { states }),
      }) };
    } catch (error) { return failure(reply, error); }
  });

  const jobOf = (jobId: string) => (UUID.test(jobId) ? database().jobs.find(jobId) : null);

  app.get<{ Params: { jobId: string } }>(`${BASE}/:jobId`, async (request, reply) => {
    const job = jobOf(request.params.jobId);
    if (job === null) return reply.code(404).send({ error: 'Job not found' });
    return { job, attempts: database().jobs.attemptsOf(job.id) };
  });

  app.post<{ Params: { jobId: string }; Body: unknown }>(`${BASE}/:jobId/cancel`, async (request, reply) => {
    try {
      const job = jobOf(request.params.jobId);
      if (job === null) return reply.code(404).send({ error: 'Job not found' });
      return database().jobs.requestCancel(request.params.jobId, 1);
    } catch (error) { return failure(reply, error); }
  });

  // REQ-47: deletes one terminal job — attempts and its event stream cascade, the scheduler's execution
  // pointer releases in the same transaction. A non-terminal job is a 409 (the cancel route above is how a
  // live job stops); a non-UUID or unknown id is the jobOf convention's 404, so a repeated delete is 404 too.
  app.delete<{ Params: { jobId: string }; Querystring: { actor?: string } }>(`${BASE}/:jobId`, async (request, reply) => {
    if (actorGuard((request.query as { actor?: string }).actor) === null) {
      return reply.code(400).send({ error: 'Invalid job request' });
    }
    try {
      const job = jobOf(request.params.jobId);
      if (job === null) return reply.code(404).send({ error: 'Job not found' });
      return database().jobs.delete(job.id) ? reply.code(204).send() : reply.code(404).send({ error: 'Job not found' });
    } catch (error) { return failure(reply, error); }
  });

  // REQ-47: the terminal jobs' batch purge. `state` is `terminal` or one real terminal state name; `before`
  // is required — it is the only hard gate against an unfiltered full-table purge — and every referenced
  // scheduler pointer is released in the same transaction.
  app.delete<{ Querystring: { state?: string; before?: string; actor?: string } }>(BASE, async (request, reply) => {
    const query = request.query as { state?: string; before?: string; actor?: string };
    if (actorGuard(query.actor) === null) return reply.code(400).send({ error: 'Invalid job request' });
    const states = query.state === 'terminal'
      ? [...TERMINAL_JOB_STATES]
      : nameListGuard(query.state, [...TERMINAL_JOB_STATES]);
    if (states === null) {
      return reply.code(400).send({ error: 'state must be terminal or a terminal job state (succeeded/failed/cancelled)' });
    }
    const before = beforeGuard(query.before);
    if (before === null) return reply.code(400).send({ error: 'before is required and must be an ISO date' });
    try {
      return { deleted: database().jobs.purgeTerminal(before, states as JobState[]) };
    } catch (error) { return failure(reply, error); }
  });

  // REQ-7 收口:the bare `POST /api/jobs/:jobId/approve` route is gone — a waiting job resumes only through a
  // verified approval decision (`jobs.approve()` stays a repository-internal method the verified path calls),
  // never through a bare HTTP button.

  // The workflow endpoints of WB-013: define, start a run (its advance rides the job queue), decide a gate.
  app.post<{ Body: unknown }>('/api/workflows', async (request, reply) => {
    const body = bodyOf(request.body);
    try {
      if (typeof body.name !== 'string' || body.document === undefined) {
        throw new Error('name and document are required');
      }
      const result = database().workflows.createDefinition(body.name, body.document);
      return reply.code(result.created ? 201 : 200).send(result.definition);
    } catch (error) {
      if (error instanceof WorkflowDefinitionInvalidError) {
        return reply.code(400).send({ error: error.message, errors: error.errors });
      }
      return failure(reply, error);
    }
  });

  app.get<{ Querystring: { name?: string } }>('/api/workflows', async (request, reply) => {
    const query = request.query as { name?: string };
    try {
      if (query.name === undefined) throw new Error('A workflow name is required');
      return { versions: database().workflows.versionsOf(query.name) };
    } catch (error) { return failure(reply, error); }
  });

  app.post<{ Body: unknown }>('/api/workflows/runs', async (request, reply) => {
    const body = bodyOf(request.body);
    try {
      // REQ-27 (WB-027 CP2) pointer wiring: a run starts by an explicit definition version or by the
      // workflow name — exactly one of the two. The name path freezes the bytes the name's current
      // publish pointer stands on (the pointer is read fresh here, never a stale caller copy); the
      // definitionId path keeps its existing semantics untouched.
      const hasDefinitionId = typeof body.definitionId === 'string' && UUID.test(body.definitionId);
      const hasName = typeof body.name === 'string' && body.name.trim() !== '';
      if (hasDefinitionId === hasName) {
        throw new Error('启动需要 definitionId 或 name 二选一，且只能提供其一');
      }
      if (typeof body.workItemId !== 'string' || !UUID.test(body.workItemId)) {
        throw new Error('workItemId is required');
      }
      const definition = hasDefinitionId
        ? database().workflows.findDefinition(body.definitionId as string)
        : database().workflowDesigner.publishedPointer(body.name as string)?.definition ?? null;
      if (definition === null) {
        throw new Error(hasDefinitionId ? 'Workflow definition not found' : 'Workflow is not published');
      }
      // The work item must exist before the run is created (its project is the advance's project).
      const item = database().connection.prepare('SELECT id, project_id FROM work_items WHERE id = ?')
        .get(body.workItemId) as { id: string; project_id: string } | undefined;
      if (item === undefined) return reply.code(404).send({ error: 'Execution work item not found' });
      const { run, steps } = database().workflows.createRun(definition.id, body.workItemId);
      // The first advance rides the job queue; the page is never the owner of the walk.
      const { enqueueWorkflowAdvance } = await import('@hulane/workbench-worker');
      enqueueWorkflowAdvance(database(), run.id, item.project_id);
      // The response names the version it actually froze — the pointer may have moved since the picker read it.
      return reply.code(201).send({ run, steps, definition });
    } catch (error) {
      // Every failure here carries its real reason: the page shows why a run could not start.
      const message = error instanceof Error ? error.message : '启动工作流失败';
      const status = message === 'Workflow definition not found' || message === 'Execution work item not found'
        || message === 'Workflow is not published' ? 404 : 400;
      return reply.code(status).send({ error: message });
    }
  });

  app.get<{ Params: { runId: string } }>('/api/workflows/runs/:runId', async (request, reply) => {
    const detail = database().workflows.detail(request.params.runId);
    if (detail === null) return reply.code(404).send({ error: 'Workflow run not found' });
    return detail;
  });

  // REQ-47: deletes one terminal run — the repository's single transaction unbinds every RESTRICT reference
  // (scheduler pointers, recovery findings, approvals, bound jobs) before the terminal-CAS row delete. A
  // non-terminal run — needs_attention included — is a 409; the run's own 404 text stays the unknown answer.
  app.delete<{ Params: { runId: string }; Querystring: { actor?: string } }>('/api/workflows/runs/:runId',
    async (request, reply) => {
      if (actorGuard((request.query as { actor?: string }).actor) === null) {
        return reply.code(400).send({ error: 'Invalid workflow run request' });
      }
      try {
        const deleted = UUID.test(request.params.runId)
          ? database().workflows.deleteRun(request.params.runId)
          : false;
        return deleted ? reply.code(204).send() : reply.code(404).send({ error: 'Workflow run not found' });
      } catch (error) { return failure(reply, error); }
    });

  // REQ-47: the terminal runs' batch purge — the same transaction order set-ized; `before` required.
  app.delete<{ Querystring: { state?: string; before?: string; actor?: string } }>('/api/workflows/runs',
    async (request, reply) => {
      const query = request.query as { state?: string; before?: string; actor?: string };
      if (actorGuard(query.actor) === null) {
        return reply.code(400).send({ error: 'Invalid workflow run request' });
      }
      const states = query.state === 'terminal'
        ? [...TERMINAL_RUN_STATES] as (typeof TERMINAL_RUN_STATES)[number][]
        : nameListGuard(query.state, [...TERMINAL_RUN_STATES]) as (typeof TERMINAL_RUN_STATES)[number][] | null;
      if (states === null) {
        return reply.code(400).send({ error: 'state must be terminal or a terminal run state (succeeded/failed/cancelled)' });
      }
      const before = beforeGuard(query.before);
      if (before === null) return reply.code(400).send({ error: 'before is required and must be an ISO date' });
      try {
        return { deleted: database().workflows.purgeRunsTerminal(before, states) };
      } catch (error) { return failure(reply, error); }
    });

  // The page's list: every run of every definition, newest first. Optional filters: by execution work item, or
  // by the project the run's work item belongs to (what the /runs page's project filter needs).
  app.get<{ Querystring: { workItemId?: string; projectId?: string } }>('/api/workflows/runs-list', async (request, reply) => {
    const query = request.query as { workItemId?: string; projectId?: string };
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (query.workItemId !== undefined && UUID.test(query.workItemId)) {
      clauses.push('r.work_item_id = ?');
      params.push(query.workItemId);
    }
    if (query.projectId !== undefined && UUID.test(query.projectId)) {
      clauses.push('w.project_id = ?');
      params.push(query.projectId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = database().connection.prepare(`
      SELECT r.*, d.name AS definition_name, d.version AS definition_version
      FROM workflow_runs r JOIN workflow_definitions d ON d.id = r.definition_id
      JOIN work_items w ON w.id = r.work_item_id
      ${where}
      ORDER BY r.created_at DESC, r.rowid DESC
    `).all(...params) as Array<Record<string, unknown>>;
    return { runs: rows };
  });

  // The execution work items a page can start a run on: the queued handovers of WB-008 plus anything else
  // the scaffold stored. Optional projectId filter, capped at 200 rows — and never a repo_root or any other
  // local path: this answer is for the browser, which has no business knowing where a repository lives.
  app.get<{ Querystring: { projectId?: string } }>('/api/workflows/work-items', async (request, reply) => {
    const query = request.query as { projectId?: string };
    try {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (query.projectId !== undefined) {
        if (!UUID.test(query.projectId)) throw new Error('Invalid job request');
        clauses.push('w.project_id = ?');
        params.push(query.projectId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = database().connection.prepare(`
        SELECT w.id, w.project_id, p.name AS project_name, w.status, w.payload_json, w.created_at
        FROM work_items w JOIN projects p ON p.id = w.project_id
        ${where}
        ORDER BY w.created_at DESC, w.rowid DESC
        LIMIT 200
      `).all(...params) as Array<Record<string, unknown>>;
      return {
        workItems: rows.map(row => ({
          id: row.id,
          project_id: row.project_id,
          project_name: row.project_name,
          status: row.status,
          title: titleOfWorkItem(row.payload_json),
          created_at: row.created_at,
        })),
      };
    } catch (error) { return failure(reply, error); }
  });

  // The built-in Hulane development template: get-or-create by its canonical bytes.
  app.post<{ Body: unknown }>('/api/workflows/hulane-template', async (request, reply) => {
    try {
      const result = database().workflows.createDefinition('hulane-dev', HULANE_DEV_TEMPLATE);
      return reply.code(result.created ? 201 : 200).send(result.definition);
    } catch (error) {
      if (error instanceof WorkflowDefinitionInvalidError) {
        return reply.code(400).send({ error: error.message, errors: error.errors });
      }
      return failure(reply, error);
    }
  });

  // REQ-7 收口:the gate decision is a thin delegate onto the approval center's controlled channel — the
  // claimed login is an input the hulane exchange compares against, and only a verified receipt lands. No
  // receipt, no write; a refusal or an unreachable channel is a 502 with the approval untouched.
  app.post<{ Params: { runId: string; stepKey: string }; Body: unknown }>(
    '/api/workflows/runs/:runId/gate/:stepKey', async (request, reply) => {
      const body = bodyOf(request.body);
      try {
        if (typeof body.decision !== 'string' || !['approved', 'rejected'].includes(body.decision) ||
            typeof body.claimedLogin !== 'string' || !body.claimedLogin.trim()) {
          throw new Error('decision (approved|rejected) and claimedLogin are required');
        }
        const detail = database().workflows.detail(request.params.runId);
        if (detail === null) return reply.code(404).send({ error: 'Workflow run not found' });
        const step = detail.steps.find(candidate => candidate.step_key === request.params.stepKey);
        if (step === undefined) return reply.code(404).send({ error: 'Workflow step not found' });
        const requested = database().connection.prepare(`
          SELECT id FROM approvals WHERE run_id = ? AND step_id = ? AND decision = 'requested'
          ORDER BY created_at DESC LIMIT 1
        `).get(request.params.runId, step.id) as { id: string } | undefined;
        if (requested === undefined) {
          return reply.code(409).send({ error: 'This gate has no requested approval to decide', reason: 'conflict' });
        }
        const result = await approvals.decide(requested.id, {
          decision: body.decision as 'approved' | 'rejected',
          claimedLogin: body.claimedLogin,
          ...(typeof body.hulaneWorkItemId === 'string' ? { hulaneWorkItemId: body.hulaneWorkItemId } : {}),
        });
        return result.step;
      } catch (error) { return approvalFailure(reply, error); }
    });

  // The demo echo job the built-in worker handler serves; real kinds arrive with the execution stages.
  app.post<{ Body: unknown }>(`${BASE}/echo`, async (request, reply) => {
    const body = bodyOf(request.body);
    try {
      if (typeof body.projectId !== 'string' || !UUID.test(body.projectId)) {
        throw new Error('Invalid job request');
      }
      const result = database().jobs.enqueue({
        kind: 'workbench.echo',
        projectId: body.projectId,
        idempotencyKey: typeof body.idempotencyKey === 'string' && body.idempotencyKey.length >= 8
          ? body.idempotencyKey : `echo-${crypto.randomUUID()}`,
        payload: typeof body.payload === 'object' && body.payload !== null && !Array.isArray(body.payload)
          ? body.payload as Record<string, unknown> : {},
      });
      return reply.code(result.created ? 201 : 200).send(result.job);
    } catch (error) { return failure(reply, error); }
  });
}
