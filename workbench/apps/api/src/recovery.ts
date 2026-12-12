import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  RECOVERY_CLASSIFICATIONS, RECOVERY_RESOLUTIONS, RECOVERY_SCOPES, RECOVERY_STATUSES,
  RecoveryConflictError, WorkflowStepConflictError, WorkbenchDatabase,
  type RecoveryClassification, type RecoveryResolution, type RecoveryScope, type RecoveryStatus,
} from '@hulane/workbench-database';
import { actorGuard, beforeGuard, nameListGuard } from './query-guards.js';

/** The next advance rides the job queue (the approval API's own import shape — the page is never the owner). */
const enqueueAdvance = async (
  database: WorkbenchDatabase, runId: string, projectId: string,
): Promise<void> => {
  const { enqueueWorkflowAdvance } = await import('@hulane/workbench-worker');
  enqueueWorkflowAdvance(database, runId, projectId);
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The repository's error words, mapped like the scheduler routes: 400 validation, 404 unknown, 409 state/CAS. */
function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof RecoveryConflictError) {
    return reply.code(409).send({ error: error.message, reason: 'recovery_conflict' });
  }
  // A step/run state conflict is a state answer too (the engine's own CAS vocabulary): the caller reloads,
  // never a blind write. The disposition effects are race-tolerant, so what still escapes here is a genuine
  // concurrent move the caller must see as 409 — not the 400 that used to wedge a resolved finding (C1).
  if (error instanceof WorkflowStepConflictError) {
    return reply.code(409).send({ error: error.message, reason: 'workflow_step_conflict' });
  }
  const message = error instanceof Error ? error.message : '';
  if (message === 'Recovery operation not found') return reply.code(404).send({ error: message });
  if (message === 'Workflow run not found' || message === 'Workflow step not found' ||
      message === 'Job not found') {
    return reply.code(404).send({ error: message });
  }
  return reply.code(400).send({ error: 'Invalid recovery request' });
}

/**
 * The domain effect of one resolution, applied after the finding closed: the recovery-defined moves the
 * division-of-labor boundary carves out. A step finding's retry re-queues the crashed step (running →
 * pending) and its skip settles it skipped; both (and an external confirmation's settle) then resume the run
 * once no open finding references it and enqueue the next sanctioned advance — the gate-release shape. A job
 * finding's retry sends the needs_attention job back to pending. Everything else is the recorded decision
 * alone: the person's remaining work rides the existing workspace and scheduler channels.
 *
 * The step effect is race-tolerant by design (the C1 deadlock's answer): between the scan that opened the
 * finding and this disposition, an in-flight advance may have settled the very step the person decided on.
 * A step that is no longer running cannot be re-queued, skipped or settled again — and it must not 400 the
 * request either, because the finding is already closed at that point and a failed effect would leave the
 * run parked with zero open findings and no route out. Instead the already-settled state is the outcome:
 * the decision is recorded, the resume path below decides the run's exit (a fully-settled parked run
 * resumes straight to succeeded — the engine's own settle in the resume transaction).
 */
async function applyResolutionEffect(database: WorkbenchDatabase, operation: {
  id: string; scope: RecoveryScope; resolution: RecoveryResolution | null;
  run_id: string | null; step_key: string | null; job_id: string | null;
}, actor: string): Promise<{ applied: string[] }> {
  const applied: string[] = [];
  if (operation.scope === 'workflow_step' && operation.run_id !== null && operation.step_key !== null) {
    const step = database.workflows.step(operation.run_id, operation.step_key);
    if (step.status !== 'running') {
      applied.push('step_already_settled');
    } else if (operation.resolution === 'retried') {
      database.recovery.reopenCrashedStep(operation.run_id, operation.step_key, actor,
        `恢复处置重试（发现 ${operation.id}）`);
      applied.push('step_requeued');
    } else if (operation.resolution === 'skipped') {
      database.workflows.skipStep(operation.run_id, operation.step_key,
        `恢复处置跳过（发现 ${operation.id}）`);
      applied.push('step_skipped');
    } else if (operation.resolution === 'confirmed_external') {
      database.workflows.completeStep(operation.run_id, operation.step_key, {
        recovery_confirmation: 'confirmed_external', finding: operation.id,
      });
      applied.push('step_settled_external');
    }
  }
  if (operation.scope === 'job' && operation.job_id !== null && operation.resolution === 'retried') {
    database.recovery.requeueJob(operation.job_id, actor, `恢复处置重试（发现 ${operation.id}）`);
    applied.push('job_requeued');
  }
  // The run a disposed finding referenced resumes only when its last open finding closed; live again (or
  // never parked), the next advance is enqueued so the DAG continues from where the crash stopped it. A
  // resume that lands a fully-settled run reports succeeded — there is nothing left for an advance to do.
  if (operation.run_id !== null && ['workflow_step', 'workflow_run'].includes(operation.scope)) {
    const run = database.workflows.findRun(operation.run_id);
    if (run !== null && run.status === 'needs_attention' &&
        !database.recovery.hasOpenFindingForRun(operation.run_id)) {
      database.workflows.resumeRunAfterRecovery(operation.run_id, actor);
      applied.push('run_resumed');
    }
    const live = database.workflows.findRun(operation.run_id);
    if (live !== null && live.status === 'running') {
      await enqueueRunAdvance(database, operation.run_id, applied);
    }
  }
  return { applied };
}

/**
 * Enqueues the next sanctioned advance for a live run — the gate-release shape: the API enqueues, the page
 * never owns the walk.
 */
async function enqueueRunAdvance(
  database: WorkbenchDatabase, runId: string, applied: string[],
): Promise<void> {
  const item = database.connection.prepare(`
    SELECT w.project_id AS project_id FROM workflow_runs r
    JOIN work_items w ON w.id = r.work_item_id WHERE r.id = ?
  `).get(runId) as { project_id: string } | undefined;
  if (item !== undefined) {
    await enqueueAdvance(database, runId, item.project_id);
    applied.push('advance_enqueued');
  }
}

/**
 * The recovery API of WB-019: read the findings (list with the state/project filters, detail with the
 * disposal history), dismiss one, record a human resolution — retry / skip / confirm_external /
 * repair_local — under the CAS guard the row's revision provides, with the recovery-owned re-queues applied,
 * or resume a run parked with zero open findings through the controlled run-level exit (CAS on the parked
 * status the caller saw). Every answer carries ids, states, counts and reasons; never a repo_root, a local
 * path, a credential or a prompt text (the finding's facts are redacted at write time and the row shapes
 * carry no path fields).
 */
export function registerRecoveryRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {
  const recovery = () => database().recovery;

  app.get<{ Querystring: { status?: string; projectId?: string; classification?: string; scope?: string } }>(
    '/api/recovery/operations', async (request, reply) => {
      const query = request.query as Record<string, string | undefined>;
      if (query.status !== undefined && !RECOVERY_STATUSES.includes(query.status as RecoveryStatus)) {
        return reply.code(400).send({ error: 'Unknown recovery status' });
      }
      if (query.projectId !== undefined && !UUID.test(query.projectId)) {
        return reply.code(400).send({ error: 'Invalid project ID' });
      }
      if (query.classification !== undefined &&
          !RECOVERY_CLASSIFICATIONS.includes(query.classification as RecoveryClassification)) {
        return reply.code(400).send({ error: 'Unknown recovery classification' });
      }
      if (query.scope !== undefined && !RECOVERY_SCOPES.includes(query.scope as RecoveryScope)) {
        return reply.code(400).send({ error: 'Unknown recovery scope' });
      }
      try {
        return {
          operations: recovery().list({
            ...(query.status === undefined ? {} : { status: query.status as RecoveryStatus }),
            ...(query.projectId === undefined ? {} : { projectId: query.projectId }),
            ...(query.classification === undefined
              ? {} : { classification: query.classification as RecoveryClassification }),
            ...(query.scope === undefined ? {} : { scope: query.scope as RecoveryScope }),
          }),
        };
      } catch (error) { return failure(reply, error); }
    });

  app.get<{ Params: { id: string } }>('/api/recovery/operations/:id', async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid recovery operation ID' });
    const operation = recovery().find(request.params.id);
    if (operation === null) return reply.code(404).send({ error: 'Recovery operation not found' });
    return { operation, history: operation.finding.history };
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/api/recovery/operations/:id/resolve',
    async (request, reply) => {
      if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid recovery operation ID' });
      const body = bodyOf(request.body);
      if (typeof body.resolution !== 'string' || !RECOVERY_RESOLUTIONS.includes(body.resolution as RecoveryResolution)) {
        return reply.code(400).send({ error: 'Invalid recovery resolution' });
      }
      if (typeof body.actor !== 'string' || !body.actor.trim() || body.actor.length > 100) {
        return reply.code(400).send({ error: 'Invalid recovery request' });
      }
      if (!Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 1) {
        return reply.code(400).send({ error: 'expectedRevision must be a positive integer' });
      }
      try {
        const resolved = recovery().resolve(request.params.id, {
          resolution: body.resolution as RecoveryResolution,
          actor: body.actor,
          expectedRevision: body.expectedRevision as number,
          detail: body.detail && typeof body.detail === 'object' && !Array.isArray(body.detail)
            ? body.detail as Record<string, unknown> : {},
        });
        if (!resolved.replayed) {
          const { applied } = await applyResolutionEffect(database(), {
            ...resolved.operation, resolution: body.resolution as RecoveryResolution,
          }, body.actor);
          return reply.code(200).send({ operation: recovery().find(request.params.id), replayed: false, applied });
        }
        // The duplicate click: the stored answer, zero side effects — no re-queue, no new trace.
        return reply.code(200).send({ operation: resolved.operation, replayed: true, applied: [] });
      } catch (error) { return failure(reply, error); }
    });

  app.post<{ Params: { id: string }; Body: unknown }>('/api/recovery/operations/:id/dismiss',
    async (request, reply) => {
      if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid recovery operation ID' });
      const body = bodyOf(request.body);
      if (typeof body.actor !== 'string' || !body.actor.trim() || body.actor.length > 100) {
        return reply.code(400).send({ error: 'Invalid recovery request' });
      }
      if (!Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 1) {
        return reply.code(400).send({ error: 'expectedRevision must be a positive integer' });
      }
      try {
        const dismissed = recovery().dismiss(request.params.id, {
          actor: body.actor,
          expectedRevision: body.expectedRevision as number,
          detail: body.detail && typeof body.detail === 'object' && !Array.isArray(body.detail)
            ? body.detail as Record<string, unknown> : {},
        });
        if (!dismissed.replayed && dismissed.operation.run_id !== null) {
          const runId = dismissed.operation.run_id;
          const run = database().workflows.findRun(runId);
          if (run !== null && run.status === 'needs_attention' &&
              !database().recovery.hasOpenFindingForRun(runId)) {
            database().workflows.resumeRunAfterRecovery(runId, body.actor);
          }
          // Only a run that is live after the resume gets the next advance — a fully-settled one the resume
          // settled straight to succeeded has nothing left to walk.
          const live = database().workflows.findRun(runId);
          if (live !== null && live.status === 'running') {
            await enqueueRunAdvance(database(), runId, []);
          }
        }
        return reply.code(200).send({ operation: recovery().find(request.params.id), replayed: dismissed.replayed });
      } catch (error) { return failure(reply, error); }
    });

  /**
   * The direct exit for a run parked with zero open findings — the disposition-deadlock's controlled answer.
   * The ordinary route out is a disposal's own resume (resolve/dismiss carry it); this one exists for the run
   * some earlier effect conflict left parked with nothing left on the record. The CAS is on the state the
   * caller saw: the body names `expectedStatus: 'needs_attention'` — anything else is a stale page and gets
   * a 409, never a write. The repository's own guards do the rest: an open finding (or a run not parked at
   * all) is a conflict, and a fully-settled parked run lands succeeded in the same transaction.
   */
  app.post<{ Params: { runId: string }; Body: unknown }>('/api/recovery/runs/:runId/resume',
    async (request, reply) => {
      if (!UUID.test(request.params.runId)) return reply.code(400).send({ error: 'Invalid workflow run ID' });
      const body = bodyOf(request.body);
      if (typeof body.actor !== 'string' || !body.actor.trim() || body.actor.length > 100) {
        return reply.code(400).send({ error: 'Invalid recovery request' });
      }
      if (body.expectedStatus !== 'needs_attention') {
        return reply.code(409).send({ error: '运行状态与所见不符，请刷新后重试', reason: 'recovery_conflict' });
      }
      try {
        database().workflows.resumeRunAfterRecovery(request.params.runId, body.actor);
        const applied: string[] = [];
        const live = database().workflows.findRun(request.params.runId);
        if (live !== null && live.status === 'running') {
          await enqueueRunAdvance(database(), request.params.runId, applied);
        }
        return reply.code(200).send({
          run_id: request.params.runId, status: live?.status ?? 'unknown', applied,
        });
      } catch (error) { return failure(reply, error); }
    });

  // REQ-47: deletes one finding in any status — open included, by the owner's all-resources-deletable
  // ruling. A parked run keeps its park: its only exit stays the controlled resume route above. The
  // finding's frozen facts and disposal history go with the row.
  app.delete<{ Params: { id: string }; Querystring: { actor?: string } }>('/api/recovery/operations/:id',
    async (request, reply) => {
      if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid recovery operation ID' });
      if (actorGuard((request.query as { actor?: string }).actor) === null) {
        return reply.code(400).send({ error: 'Invalid recovery request' });
      }
      try {
        return database().recovery.deleteOperation(request.params.id)
          ? reply.code(204).send()
          : reply.code(404).send({ error: 'Recovery operation not found' });
      } catch (error) { return failure(reply, error); }
    });

  // REQ-47: the disposed findings' batch purge — resolved/dismissed only; `status=open` is a 400, because a
  // batch channel must never blanket-erase undisposed crash discoveries; `before` required.
  app.delete<{ Querystring: { status?: string; before?: string; actor?: string } }>('/api/recovery/operations',
    async (request, reply) => {
      const query = request.query as { status?: string; before?: string; actor?: string };
      if (actorGuard(query.actor) === null) return reply.code(400).send({ error: 'Invalid recovery request' });
      const statuses = nameListGuard(query.status, ['resolved', 'dismissed']) as RecoveryStatus[] | null;
      if (statuses === null) {
        return reply.code(400).send({ error: 'Unknown recovery status' });
      }
      const before = beforeGuard(query.before);
      if (before === null) return reply.code(400).send({ error: 'before is required and must be an ISO date' });
      try {
        return { deleted: database().recovery.purgeDisposed(before, statuses) };
      } catch (error) { return failure(reply, error); }
    });
}
