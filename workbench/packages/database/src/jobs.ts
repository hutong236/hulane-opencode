import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';
import { ProjectRepository } from './projects.js';

export type JobState =
  | 'pending' | 'running' | 'waiting_approval'
  | 'succeeded' | 'failed' | 'cancelled' | 'needs_attention';

export interface JobRecord {
  id: string;
  kind: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  opencode_session_id: string | null;
  workflow_run_id: string | null;
  idempotency_key: string;
  state: JobState;
  max_attempts: number;
  attempt_count: number;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  /** When the job becomes due again after a backoff; NULL means due now. */
  next_run_at: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  cancellation_requested: boolean;
  created_at: string;
  updated_at: string;
}

export interface JobAttemptRecord {
  id: string;
  job_id: string;
  worker_id: string;
  started_at: string;
  finished_at: string | null;
  outcome: 'succeeded' | 'failed' | 'lease_expired' | 'cancelled' | null;
  error: string | null;
}

/** The row changed since the caller read it: reload and retry, never overwrite blind. */
export class JobConflictError extends Error {
  constructor(message = 'The job changed since it was loaded; reload and retry') {
    super(message);
    this.name = 'JobConflictError';
  }
}

/**
 * The deletion guard of REQ-47: only a terminal job (succeeded/failed/cancelled) leaves the queue through the
 * delete channel. A pending/running/waiting_approval job is in flight, a needs_attention one is the recovery
 * channel's park — deleting either would erase a live or parked execution; both refuse here and the queue's own
 * cancel path remains the way a not-yet-terminal job stops.
 */
export class JobStateError extends Error {
  constructor(message = '只有终态(succeeded/failed/cancelled)作业可删除;非终态作业请先经取消通道停止') {
    super(message);
    this.name = 'JobStateError';
  }
}

/** The job states the delete and purge channels may remove; everything else is live or parked. */
export const TERMINAL_JOB_STATES = ['succeeded', 'failed', 'cancelled'] as const;

interface JobRow extends Omit<JobRecord, 'payload' | 'result' | 'cancellation_requested' | 'project_slug' | 'project_name'> {
  payload_json: string;
  result_json: string | null;
  cancellation_requested: number;
  project_slug: string;
  project_name: string;
}

interface AttemptRow extends JobAttemptRecord {}

const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 300_000;

function jobOf(row: JobRow): JobRecord {
  const { payload_json, result_json, cancellation_requested, project_slug, project_name, ...rest } = row;
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(payload_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
  } catch { /* a corrupted payload reads as empty; the row itself is still served */ }
  let result: Record<string, unknown> | null = null;
  if (result_json !== null) {
    try {
      const parsed: unknown = JSON.parse(result_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) result = parsed as Record<string, unknown>;
    } catch { /* as above */ }
  }
  return {
    ...rest, project_slug, project_name, payload, result,
    cancellation_requested: cancellation_requested === 1,
  };
}

function backoffDelayMs(attempt: number): number {
  // 5 s, 10 s, 20 s, 40 s … capped at five minutes: retry soon, never hammer.
  return Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
}

function dueTimestamp(value: string): boolean {
  return /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})/.test(value);
}

/**
 * The durable job queue of WB-012: jobs survive the API process, the page and the worker, and are claimed
 * transactionally under a lease. The per-project mutex is enforced at claim time — a project never has two jobs
 * running at once. Every claim, finish, failure, expiry and cancellation leaves an attempt row; the audit is the
 * lease's memory.
 */
export class JobRepository {
  constructor(
    private readonly db: Sqlite.Database,
    private readonly projects: ProjectRepository,
  ) {}

  /**
   * Enqueues one job. The idempotency key replays: the same key returns the stored job, whatever the arguments
   * say the second time — a retried submission is never a second job.
   */
  enqueue(input: {
    kind: string; projectId: string; idempotencyKey: string;
    payload?: Record<string, unknown>; maxAttempts?: number;
    opencodeSessionId?: string | null; workflowRunId?: string | null;
    /** When the job first becomes due (a scheduled job's future round); absent or past means due now. */
    nextRunAt?: string | null;
  }): { job: JobRecord; created: boolean } {
    if (typeof input.kind !== 'string' || !input.kind.trim() || input.kind.length > 100) {
      throw new Error('A job kind is 1–100 characters');
    }
    if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length < 8 ||
        input.idempotencyKey.length > 128) {
      throw new Error('An idempotency key is 8–128 characters');
    }
    if (this.projects.find(input.projectId) === null) throw new Error('Project not found');
    // REQ-47 归属校验（scope_question 6）：作业携带 workflowRunId 时，运行必须存在且与作业同项目——
    // 运行删除通道按 workflow_run_id 圈定作业，跨项目孤儿作业会既删不到也清不到（BUG-46 评审发现）。
    if (input.workflowRunId !== undefined && input.workflowRunId !== null) {
      const run = this.db.prepare(`
        SELECT w.project_id AS project_id FROM workflow_runs r
        JOIN work_items w ON w.id = r.work_item_id WHERE r.id = ?
      `).get(input.workflowRunId) as { project_id: string } | undefined;
      if (run === undefined) throw new Error('Workflow run not found');
      if (run.project_id !== input.projectId) throw new Error('Workflow run does not belong to this project');
    }
    const stored = this.byIdempotencyKey(input.idempotencyKey);
    if (stored) return { job: stored, created: false };

    const maxAttempts = input.maxAttempts ?? 3;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
      throw new Error('maxAttempts is between 1 and 20');
    }
    if (input.opencodeSessionId !== undefined && input.opencodeSessionId !== null &&
        !/^ses_[A-Za-z0-9]+$/.test(input.opencodeSessionId)) {
      throw new Error('An OpenCode session id looks like ses_…');
    }
    if (input.nextRunAt !== undefined && input.nextRunAt !== null && !dueTimestamp(input.nextRunAt)) {
      throw new Error('nextRunAt must be an ISO timestamp or null');
    }
    const now = new Date().toISOString();
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO jobs(
        id, kind, project_id, opencode_session_id, workflow_run_id, idempotency_key,
        payload_json, max_attempts, next_run_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, input.kind, input.projectId, input.opencodeSessionId ?? null, input.workflowRunId ?? null,
      input.idempotencyKey, JSON.stringify(input.payload ?? {}), maxAttempts, input.nextRunAt ?? null, now, now,
    );
    return { job: this.find(id)!, created: true };
  }

  find(jobId: string): JobRecord | null {
    const row = this.row(jobId);
    return row ? jobOf(row) : null;
  }

  byIdempotencyKey(key: string): JobRecord | null {
    const row = this.rowByKey(key);
    return row ? jobOf(row) : null;
  }

  list(filter: { projectId?: string; states?: readonly JobState[] } = {}): JobRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.projectId !== undefined) { clauses.push('j.project_id = ?'); params.push(filter.projectId); }
    if (filter.states !== undefined && filter.states.length > 0) {
      clauses.push(`j.state IN (${filter.states.map(() => '?').join(',')})`);
      params.push(...filter.states);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    return (this.db.prepare(`
      SELECT j.*, p.slug AS project_slug, p.name AS project_name
      FROM jobs j JOIN projects p ON p.id = j.project_id${where}
      ORDER BY j.created_at ASC, j.rowid ASC
    `).all(...params) as JobRow[]).map(jobOf);
  }

  /**
   * Claims the next due job for a worker: one guarded transaction moves it to `running` under the lease and
   * opens its attempt row. A project with a running job is skipped (the write mutex); a job whose cancellation
   * was already requested is cancelled in flight instead of handed out.
   */
  claim(workerId: string, input: { leaseMs: number; limit?: number } = { leaseMs: 60_000 }): JobRecord[] {
    if (typeof workerId !== 'string' || !workerId.trim() || workerId.length > 100) {
      throw new Error('A worker id is 1–100 characters');
    }
    const leaseMs = input.leaseMs;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 15 * 60_000) {
      throw new Error('leaseMs is between 1 000 and 900 000');
    }
    const limit = input.limit ?? 1;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) throw new Error('limit is between 1 and 10');
    const now = new Date().toISOString();
    const deadline = new Date(Date.now() + leaseMs).toISOString();
    const claimed: JobRecord[] = [];
    this.db.transaction((): void => {
      // Due means pending, past any backoff, and not asked to cancel; the oldest first.
      const candidates = this.db.prepare(`
        SELECT j.*, p.slug AS project_slug, p.name AS project_name
        FROM jobs j JOIN projects p ON p.id = j.project_id
        WHERE j.state = 'pending'
          AND j.cancellation_requested = 0
          AND (j.next_run_at IS NULL OR j.next_run_at <= ?)
        ORDER BY j.created_at ASC, j.rowid ASC
      `).all(now) as JobRow[];
      const runningProjects = new Set((this.db.prepare(
        "SELECT DISTINCT project_id FROM jobs WHERE state = 'running'").all() as
        Array<{ project_id: string }>).map(row => row.project_id));
      for (const candidate of candidates) {
        if (claimed.length >= limit) break;
        // The per-project write mutex: one running job per project, across all workers.
        if (runningProjects.has(candidate.project_id)) continue;
        if (candidate.cancellation_requested === 1) continue;
        const changed = this.db.prepare(`
          UPDATE jobs SET state = 'running', lease_owner = ?, lease_expires_at = ?,
            attempt_count = attempt_count + 1, updated_at = ?
          WHERE id = ? AND state = 'pending' AND cancellation_requested = 0
        `).run(workerId, deadline, now, candidate.id).changes === 1;
        if (!changed) continue; // another worker won this one between the read and the write
        // A job that paused at a gate still has its open attempt; the pause belongs to that attempt.
        const openAttempt = this.db.prepare(
          'SELECT id FROM job_attempts WHERE job_id = ? AND finished_at IS NULL')
          .get(candidate.id) as { id: string } | undefined;
        if (openAttempt === undefined) {
          this.db.prepare(`
            INSERT INTO job_attempts(id, job_id, worker_id, started_at) VALUES (?, ?, ?, ?)
          `).run(randomUUID(), candidate.id, workerId, now);
        }
        claimed.push(jobOf(this.row(candidate.id)!));
        runningProjects.add(candidate.project_id);
      }
    }).immediate();
    return claimed;
  }

  /** Extends the lease of a job this worker still owns. A lost lease is a conflict the worker must abandon. */
  heartbeat(jobId: string, workerId: string, leaseMs: number): JobRecord {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 15 * 60_000) {
      throw new Error('leaseMs is between 1 000 and 900 000');
    }
    const deadline = new Date(Date.now() + leaseMs).toISOString();
    const changed = this.db.prepare(`
      UPDATE jobs SET lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND lease_owner = ? AND state = 'running'
    `).run(deadline, new Date().toISOString(), jobId, workerId).changes === 1;
    if (!changed) throw new JobConflictError('The lease was lost; stop working and let the job be reclaimed');
    return this.find(jobId)!;
  }

  /**
   * Records the OpenCode session a running job's attempt is driving, so a person can find the conversation the
   * job had. Only the lease owner may write it — a worker that lost its lease mid-session records nothing, and
   * the next attempt names its own session.
   */
  markSession(jobId: string, sessionId: string, workerId: string): JobRecord {
    if (!/^ses_[A-Za-z0-9]+$/.test(sessionId)) throw new Error('An OpenCode session id looks like ses_…');
    const changed = this.db.prepare(`
      UPDATE jobs SET opencode_session_id = ?, updated_at = ?
      WHERE id = ? AND lease_owner = ? AND state = 'running'
    `).run(sessionId, new Date().toISOString(), jobId, workerId).changes === 1;
    if (!changed) throw new JobConflictError('The lease was lost; the session is not recorded');
    return this.find(jobId)!;
  }

  /** Marks the attempt succeeded. Only the lease owner may finish a running job. */
  complete(jobId: string, workerId: string, result: Record<string, unknown>): JobRecord {
    return this.finish(jobId, workerId, 'succeeded', undefined, JSON.stringify(result ?? {}));
  }

  /**
   * Marks the attempt failed. While attempts remain the job returns to `pending` behind a bounded backoff;
   * the budget exhausted, it is `failed` — and a requested cancellation overrides the retry.
   */
  fail(jobId: string, workerId: string, error: string): JobRecord {
    if (typeof error !== 'string' || error.length > 2000) throw new Error('An error is at most 2000 characters');
    return this.finish(jobId, workerId, 'failed', error);
  }

  /** Acknowledges a requested cancellation: the attempt ends as cancelled and the job stops as cancelled. */
  cancelRunning(jobId: string, workerId: string): JobRecord {
    return this.finish(jobId, workerId, 'cancelled', undefined);
  }

  /**
   * Asks a job to stop. A pending job is cancelled at once; a running one gets the request flag and stops when
   * its worker acknowledges — or at lease reclaim if the worker never returns.
   */
  requestCancel(jobId: string, expectedRevision: number): JobRecord {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive integer');
    }
    const now = new Date().toISOString();
    const row = this.row(jobId);
    if (row === undefined) throw new Error('Job not found');
    if (row.cancellation_requested === 1 || ['cancelled', 'succeeded', 'failed'].includes(row.state)) {
      return jobOf(row); // already stopping or stopped: a repeated request is a no-op
    }
    if (row.state === 'pending' || row.state === 'waiting_approval') {
      // Not running yet: the state guard is the CAS, and a lost race re-reads.
      const changed = this.db.prepare(`
        UPDATE jobs SET state = 'cancelled', cancellation_requested = 1, updated_at = ?
        WHERE id = ? AND state IN ('pending','waiting_approval')
      `).run(now, jobId).changes === 1;
      if (!changed) throw new JobConflictError();
      return this.find(jobId)!;
    }
    const changed = this.db.prepare(`
      UPDATE jobs SET cancellation_requested = 1, updated_at = ? WHERE id = ? AND state = 'running'
    `).run(now, jobId).changes === 1;
    if (!changed) throw new JobConflictError();
    return this.find(jobId)!;
  }

  /**
   * Reclaims the jobs whose leases died. Each gets a `lease_expired` attempt outcome; while attempts remain the
   * job returns to `pending` behind the backoff, unless a cancellation was requested — then it is
   * `needs_attention`, because the outside world may have changed while nobody watched.
   */
  reclaimExpired(): JobRecord[] {
    const now = new Date().toISOString();
    const reclaimed: JobRecord[] = [];
    this.db.transaction((): void => {
      const expired = this.db.prepare(`
        SELECT * FROM jobs WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?
      `).all(now) as JobRow[];
      for (const row of expired) {
        const open = this.db.prepare(`
          SELECT id FROM job_attempts WHERE job_id = ? AND finished_at IS NULL
        `).get(row.id) as { id: string } | undefined;
        if (open !== undefined) {
          this.db.prepare(`
            UPDATE job_attempts SET finished_at = ?, outcome = 'lease_expired' WHERE id = ?
          `).run(now, open.id);
        }
        const exhausted = row.attempt_count >= row.max_attempts;
        const nextState = row.cancellation_requested === 1 || exhausted ? 'needs_attention' : 'pending';
        // A reclaimed lease is due at once: the holder is dead, so no backoff guards anything here — the
        // backoff belongs to failures, where the same world that broke the attempt is still there.
        this.db.prepare(`
          UPDATE jobs SET state = ?, lease_owner = NULL, lease_expires_at = NULL,
            next_run_at = NULL, updated_at = ?
          WHERE id = ? AND state = 'running' AND lease_expires_at < ?
        `).run(nextState, now, row.id, now);
        reclaimed.push(jobOf(this.row(row.id)!));
      }
    }).immediate();
    return reclaimed;
  }

  /** Moves a job into `waiting_approval` (a handler that hit a gate) and back with a person's approval. */
  markAwaitingApproval(jobId: string, workerId: string): JobRecord {
    const now = new Date().toISOString();
    const changed = this.db.prepare(`
      UPDATE jobs SET state = 'waiting_approval', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
      WHERE id = ? AND lease_owner = ? AND state = 'running'
    `).run(now, jobId, workerId).changes === 1;
    if (!changed) throw new JobConflictError();
    return this.find(jobId)!;
  }

  approve(jobId: string): JobRecord {
    const now = new Date().toISOString();
    const changed = this.db.prepare(`
      UPDATE jobs SET state = 'pending', updated_at = ? WHERE id = ? AND state = 'waiting_approval'
    `).run(now, jobId).changes === 1;
    if (!changed) throw new JobConflictError();
    return this.find(jobId)!;
  }

  attemptsOf(jobId: string): JobAttemptRecord[] {
    return this.db.prepare(
      'SELECT * FROM job_attempts WHERE job_id = ? ORDER BY started_at ASC, rowid ASC',
    ).all(jobId) as AttemptRow[];
  }

  /**
   * Deletes one terminal job (REQ-47): its attempts and its execution-event stream go with it by CASCADE,
   * and the scheduler's execution pointer is released in the same transaction (`scheduler_tasks.execution_job_id`
   * is RESTRICT, and settlement never nulls the column — the delete channel owns the release). A recovery
   * finding naming the job loses its reference automatically (`job_id` is SET NULL). The read outside the
   * transaction answers 404 and the state guard answers 409; the CAS inside keeps a job that turned
   * non-terminal between the read and the write from being removed.
   */
  delete(jobId: string): boolean {
    const row = this.db.prepare('SELECT id, state FROM jobs WHERE id = ?').get(jobId) as
      { id: string; state: JobState } | undefined;
    if (row === undefined) return false;
    if (!TERMINAL_JOB_STATES.includes(row.state as (typeof TERMINAL_JOB_STATES)[number])) {
      throw new JobStateError(`作业状态为 ${row.state},不可删除`);
    }
    this.db.transaction((): void => {
      // last_dispatched_at 与 execution_job_id 同置空:schema CHECK 规定派发时刻只在执行作业存在时为真,
      // 指针的所指被删除后,派发时刻随之失真。
      this.db.prepare(`
        UPDATE scheduler_tasks SET execution_job_id = NULL, last_dispatched_at = NULL WHERE execution_job_id = ?
      `).run(jobId);
      const changed = this.db.prepare(`
        DELETE FROM jobs WHERE id = ? AND state IN ('succeeded','failed','cancelled')
      `).run(jobId).changes === 1;
      if (!changed) throw new JobStateError('作业状态在读取后发生变化,不可删除');
    }).immediate();
    return true;
  }

  /**
   * Purges terminal jobs created before `before` (REQ-47), in one transaction: every referenced scheduler
   * pointer is released first, then the rows go. `states` may narrow the set to one terminal state; anything
   * outside the terminal set — or an empty list — is refused, so a purge can never widen beyond the terminal
   * states. Returns the deleted count; active jobs and newer rows are never touched.
   */
  purgeTerminal(before: string, states: readonly JobState[] = [...TERMINAL_JOB_STATES]): number {
    const set = [...new Set(states)];
    if (set.length === 0 || set.some(state => !TERMINAL_JOB_STATES.includes(state as (typeof TERMINAL_JOB_STATES)[number]))) {
      throw new JobStateError('批量清理只接受终态作业状态(succeeded/failed/cancelled)');
    }
    const list = set.map(state => `'${state}'`).join(',');
    return this.db.transaction((): number => {
      this.db.prepare(`
        UPDATE scheduler_tasks SET execution_job_id = NULL, last_dispatched_at = NULL
        WHERE execution_job_id IN (
          SELECT id FROM jobs WHERE state IN (${list}) AND created_at < ?
        )
      `).run(before);
      return this.db.prepare(`
        DELETE FROM jobs WHERE state IN (${list}) AND created_at < ?
      `).run(before).changes;
    }).immediate();
  }

  private finish(
    jobId: string, workerId: string,
    outcome: 'succeeded' | 'failed' | 'cancelled', error?: string, resultJson?: string,
  ): JobRecord {
    const now = new Date().toISOString();
    const row = this.row(jobId);
    if (row === undefined) throw new Error('Job not found');
    // A failed attempt retries while the budget holds and nobody asked to cancel; a requested cancellation
    // overrides the retry — stopping is what the person asked for.
    const retry = outcome === 'failed' && row.attempt_count < row.max_attempts &&
      row.cancellation_requested === 0;
    const nextState = retry ? 'pending'
      : outcome === 'cancelled' ? 'cancelled' : outcome === 'succeeded' ? 'succeeded' : 'failed';
    const changed = this.db.transaction((): boolean => {
      const claimed = this.db.prepare(`
        UPDATE jobs SET state = ?, result_json = COALESCE(?, result_json), error = ?,
          lease_owner = NULL, lease_expires_at = NULL, next_run_at = ?, updated_at = ?
        WHERE id = ? AND lease_owner = ? AND state = 'running'
      `).run(
        nextState, resultJson ?? null, error ?? null,
        retry ? new Date(Date.now() + backoffDelayMs(row.attempt_count)).toISOString() : null,
        now, jobId, workerId,
      ).changes === 1;
      if (!claimed) return false;
      this.db.prepare(`
        UPDATE job_attempts SET finished_at = ?, outcome = ?, error = ?
        WHERE job_id = ? AND finished_at IS NULL
      `).run(now, outcome, error ?? null, jobId);
      return true;
    }).immediate();
    if (!changed) throw new JobConflictError();
    return this.find(jobId)!;
  }

  private row(jobId: string): JobRow | undefined {
    return this.db.prepare(`
      SELECT j.*, p.slug AS project_slug, p.name AS project_name
      FROM jobs j JOIN projects p ON p.id = j.project_id
      WHERE j.id = ?
    `).get(jobId) as JobRow | undefined;
  }

  private rowByKey(key: string): JobRow | undefined {
    return this.db.prepare(`
      SELECT j.*, p.slug AS project_slug, p.name AS project_name
      FROM jobs j JOIN projects p ON p.id = j.project_id
      WHERE j.idempotency_key = ?
    `).get(key) as JobRow | undefined;
  }
}
