import { randomUUID } from 'node:crypto';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import type { JobHandler } from './runtime.js';

/** How often the reaper's next round is due; `WORKBENCH_APPROVAL_REAP_MS` overrides it. */
export const DEFAULT_REAP_INTERVAL_MS = 60_000;

export interface ApprovalExpireOptions {
  /** The gap between one harvest and the next round's due time. */
  intervalMs?: number;
}

/**
 * Enqueues the reaper's first round, unless a round is already queued or in flight — the chain a crash can
 * leave behind is picked up here again. The job rides one registered project (a job needs a home project for
 * the queue's foreign key and mutex); the harvest itself is global over every approval in the database.
 * Returns the created or replayed job, or null when no project exists to host it yet.
 */
export function enqueueApprovalExpire(
  database: WorkbenchDatabase, options: { intervalMs?: number } = {},
): { jobId: string; created: boolean } | null {
  const live = database.jobs.list({ states: ['pending', 'running', 'waiting_approval'] })
    .some(job => job.kind === 'approval.expire');
  if (live) return null;
  const host = database.projects.list().at(0);
  if (host === undefined) return null; // no project registered yet: the next start tries again
  const result = database.jobs.enqueue({
    kind: 'approval.expire',
    projectId: host.id,
    idempotencyKey: `approval-expire-${randomUUID()}`,
    payload: { intervalMs: options.intervalMs ?? DEFAULT_REAP_INTERVAL_MS },
    maxAttempts: 5,
  });
  return { jobId: result.job.id, created: result.created };
}

/**
 * The `approval.expire` handler of WB-015: the reaper whose rounds the queue drives. Each round harvests the
 * requested approvals whose window has closed — approval revoked (审批超时), its gate step failed with the
 * same error, its run settled failed — and stops the advance job the gate suspension left waiting. It then
 * enqueues the next round under a fresh idempotency key, due `intervalMs` later: a retried round re-runs an
 * empty harvest and reschedules, never doubling anything.
 */
export function createApprovalExpireHandler(
  database: WorkbenchDatabase, options: ApprovalExpireOptions = {},
): JobHandler {
  return async (job, signal) => {
    void signal;
    const payload = job.payload as { intervalMs?: unknown };
    const gap = Number.isSafeInteger(payload.intervalMs) && (payload.intervalMs as number) > 0
      ? payload.intervalMs as number
      : options.intervalMs ?? DEFAULT_REAP_INTERVAL_MS;
    const harvested = database.workflows.reapExpiredApprovals();
    for (const approval of harvested) {
      // The gate suspension parked one advance job; the expired window stops it, the run having ended failed.
      const suspended = database.connection.prepare(`
        SELECT id FROM jobs WHERE workflow_run_id = ? AND kind = 'workflow.advance'
          AND state = 'waiting_approval'
      `).all(approval.run_id) as Array<{ id: string }>;
      for (const row of suspended) {
        try { database.jobs.requestCancel(row.id, 1); }
        catch { /* a job another actor just settled is not this round's business */ }
      }
    }
    const nextRunAt = new Date(Date.now() + gap).toISOString();
    const host = database.jobs.find(job.id)?.project_id ?? job.project_id;
    database.jobs.enqueue({
      kind: 'approval.expire',
      projectId: host,
      idempotencyKey: `approval-expire-${randomUUID()}`,
      payload: { intervalMs: gap },
      nextRunAt,
      maxAttempts: 5,
    });
    return {
      outcome: 'succeeded',
      result: {
        harvested: harvested.length,
        approvals: harvested.map(approval => approval.id),
        next_round_due: nextRunAt,
      },
    };
  };
}
