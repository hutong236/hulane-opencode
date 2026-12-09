import { randomUUID } from 'node:crypto';
import {
  HULANE_DEV_TEMPLATE, MIN_MAX_RUNNING, WorkbenchDatabase,
  type DispatchBinding, type SchedulerTaskRecord,
} from '@hulane/workbench-database';
import { enqueueWorkflowAdvance } from './workflow-advance.js';
import type { JobHandler } from './runtime.js';

/** How often the scheduler's next round is due; `WORKBENCH_SCHED_ROUND_MS` overrides it (D5). */
export const DEFAULT_ROUND_INTERVAL_MS = 5_000;

/** The global concurrency quota; `WORKBENCH_SCHED_MAX_RUNNING` overrides it (D5). The per-project write
 * mutex of one is not configurable — it is the scheduler's own invariant, on top of the job queue's. */
export const DEFAULT_MAX_RUNNING = 4;

export interface SchedulerRoundOptions {
  /** The gap between one round and the next round's due time. */
  intervalMs?: number;
  /** The global maximum of concurrently running scheduler tasks. */
  maxRunning?: number;
}

/** Reads the two D5 environment knobs once; invalid values fail loudly at registration time. */
export function schedulerEnvOptions(env: NodeJS.ProcessEnv = process.env): SchedulerRoundOptions {
  const options: SchedulerRoundOptions = {};
  const maxRaw = env.WORKBENCH_SCHED_MAX_RUNNING;
  if (maxRaw !== undefined) {
    const value = Number(maxRaw);
    if (!Number.isSafeInteger(value) || value < MIN_MAX_RUNNING) {
      throw new Error(`WORKBENCH_SCHED_MAX_RUNNING must be an integer of at least ${MIN_MAX_RUNNING}`);
    }
    options.maxRunning = value;
  }
  const roundRaw = env.WORKBENCH_SCHED_ROUND_MS;
  if (roundRaw !== undefined) {
    const value = Number(roundRaw);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error('WORKBENCH_SCHED_ROUND_MS must be a positive integer');
    }
    options.intervalMs = value;
  }
  return options;
}

/**
 * Enqueues the scheduler's first round, unless a round is already queued or in flight — the chain a crash
 * can leave behind is picked up here again (the approval-expire shape). The job rides one registered project
 * (a job needs a home project for the queue's foreign key and mutex); the scheduling itself is global over
 * every project's tasks. Returns the created or replayed job, or null when no project exists to host it yet.
 */
export function enqueueSchedulerRound(
  database: WorkbenchDatabase, options: SchedulerRoundOptions = {},
): { jobId: string; created: boolean } | null {
  const live = database.jobs.list({ states: ['pending', 'running', 'waiting_approval'] })
    .some(job => job.kind === 'scheduler.round');
  if (live) return null;
  const host = database.projects.list().at(0);
  if (host === undefined) return null; // no project registered yet: the next start tries again
  const result = database.jobs.enqueue({
    kind: 'scheduler.round',
    projectId: host.id,
    idempotencyKey: `scheduler-round-${randomUUID()}`,
    payload: {
      intervalMs: options.intervalMs ?? DEFAULT_ROUND_INTERVAL_MS,
      maxRunning: options.maxRunning ?? DEFAULT_MAX_RUNNING,
    },
    maxAttempts: 5,
  });
  return { jobId: result.job.id, created: result.created };
}

/**
 * The execution binding a dispatched task gets, created inside the deciding transaction: the frozen built-in
 * Hulane template (idempotent by name + checksum) turns into a run whose bytes freeze the definition, and one
 * `workflow.advance` job is enqueued to walk it. This is deliberately NOT a long-lived work-item job — a
 * dedicated running job per task would hold the queue's per-project mutex forever and starve the very
 * `workflow.advance` that has to do the walking.
 *
 * REQ-27 (WB-027 CP2) pointer wiring: once the channel has created or reused the default template
 * definition, it backfills the name's current-version pointer row through the designer repository's own
 * `upsertPointer` statement (idempotent, called inside this same deciding transaction, internals
 * untouched) — so `publishedPointer('hulane-dev')` answers and the rollback panel sees the pointer.
 * Everything else about the dispatch is unchanged.
 */
function dispatchBinding(database: WorkbenchDatabase, task: SchedulerTaskRecord): DispatchBinding {
  const { definition } = database.workflows.createDefinition('hulane-dev', HULANE_DEV_TEMPLATE);
  database.workflowDesigner.upsertPointer(definition, 'scheduler-round', new Date().toISOString());
  const { run } = database.workflows.createRun(definition.id, task.work_item_id);
  const { job } = enqueueWorkflowAdvance(database, run.id, task.project_id);
  return { runId: run.id, jobId: job.id };
}

/**
 * The `scheduler.round` handler of WB-018: the queue-driven polling loop over the database-side round
 * decision. Each round settles the dispatched tasks from their bound runs, then dispatches by the fairness
 * order — all inside the repository's one immediate transaction — and enqueues the next round under a fresh
 * idempotency key, due `intervalMs` later. A retried round re-runs the decision from the database's truth and
 * reschedules, never doubling a dispatch (the deciding transaction and the UNIQUE work-item binding see to
 * that).
 */
export function createSchedulerRoundHandler(
  database: WorkbenchDatabase, options: SchedulerRoundOptions = {},
): JobHandler {
  return async (job, signal) => {
    void signal;
    const payload = job.payload as { intervalMs?: unknown; maxRunning?: unknown };
    const gap = Number.isSafeInteger(payload.intervalMs) && (payload.intervalMs as number) > 0
      ? payload.intervalMs as number
      : options.intervalMs ?? DEFAULT_ROUND_INTERVAL_MS;
    const maxRunning = Number.isSafeInteger(payload.maxRunning) &&
        (payload.maxRunning as number) >= MIN_MAX_RUNNING
      ? payload.maxRunning as number
      : options.maxRunning ?? DEFAULT_MAX_RUNNING;
    const outcome = database.scheduler.runRound({
      maxRunning,
      actor: 'scheduler-round',
      dispatch: task => dispatchBinding(database, task),
    });
    const nextRunAt = new Date(Date.now() + gap).toISOString();
    const host = database.jobs.find(job.id)?.project_id ?? job.project_id;
    database.jobs.enqueue({
      kind: 'scheduler.round',
      projectId: host,
      idempotencyKey: `scheduler-round-${randomUUID()}`,
      payload: { intervalMs: gap, maxRunning },
      nextRunAt,
      maxAttempts: 5,
    });
    return {
      outcome: 'succeeded',
      result: {
        considered: outcome.considered,
        settled: outcome.settled.length,
        dispatched: outcome.dispatched.map(entry => entry.taskId),
        blocked: outcome.blocked.map(entry => entry.taskId),
        deferred: outcome.deferred,
        next_round_due: nextRunAt,
      },
    };
  };
}
