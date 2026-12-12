import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';
import { redactPayload, type RedactOptions } from './redaction.js';

/** One execution event, as every reader of a stream sees it: its stream, its per-stream `seq`, its payload. */
export interface ExecutionEventEnvelope {
  id: string;
  run_id: string | null;
  step_id: string | null;
  job_id: string | null;
  project_id: string | null;
  /** Strictly increasing within one stream, without gaps — the cursor an SSE reader resumes from. */
  seq: number;
  source: string;
  event_type: string;
  payload: Record<string, unknown>;
  occurred_at: string;
}

interface EventRow {
  id: string;
  run_id: string | null;
  step_id: string | null;
  job_id: string | null;
  project_id: string | null;
  seq: number;
  source: string;
  event_type: string;
  payload_json: string;
  occurred_at: string;
}

function envelopeOf(row: EventRow): ExecutionEventEnvelope {
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.payload_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
  } catch { /* a corrupted payload reads as empty; the row itself is still served */ }
  return {
    id: row.id, run_id: row.run_id, step_id: row.step_id, job_id: row.job_id, project_id: row.project_id,
    seq: row.seq, source: row.source, event_type: row.event_type, payload, occurred_at: row.occurred_at,
  };
}

export interface AppendEventInput {
  source: string;
  /** The event's kind, e.g. `job_claimed`, `tool_call`, `step_started`. */
  type: string;
  payload: Record<string, unknown>;
  /**
   * Exact secret strings this one append knows about (e.g. the password of a server the caller started and
   * holds in memory): a string value equal to one of them is stored as `[password]`. On top of whatever the
   * repository itself was constructed with.
   */
  knownSecrets?: readonly string[];
}

export interface AppendRunEventInput extends AppendEventInput {
  runId: string;
  stepId?: string | null;
  projectId?: string | null;
}

export interface AppendJobEventInput extends AppendEventInput {
  jobId: string;
  projectId?: string | null;
}

const DEFAULT_PAGE = 200;
const MAX_PAGE = 1_000;

/**
 * The execution event store of WB-014: one append-only stream per workflow run and one per job. Every append
 * allocates its `seq` inside a BEGIN IMMEDIATE transaction — the write lock is taken before the maximum is
 * read — so two processes appending to the same stream (the API's engine writes, the standalone Worker's job
 * writes) can never hand out the same number, and the per-stream `UNIQUE` constraint catches whatever else.
 * Every payload passes the redaction layer before a byte reaches the table.
 */
export class ExecutionEventRepository {
  private readonly redactOptions: RedactOptions;

  constructor(
    private readonly db: Sqlite.Database,
    options: { redaction?: RedactOptions } = {},
  ) {
    this.redactOptions = options.redaction ?? {};
  }

  /** Appends one event to a run's stream. Returns the envelope as stored, with its allocated `seq`. */
  appendRunEvent(input: AppendRunEventInput): ExecutionEventEnvelope {
    const runId = input.runId;
    const { source, type, payload } = this.readInput(input);
    const stepId = input.stepId ?? null;
    const projectId = input.projectId ?? null;
    return this.append(
      // One stream per run: every event of the run — engine, worker or opencode — shares this maximum.
      'SELECT COALESCE(MAX(seq), 0) AS seq FROM execution_events WHERE run_id = ?', runId,
      (seq, id, now) => this.db.prepare(`
        INSERT INTO execution_events(id, run_id, step_id, job_id, project_id, seq, source, event_type, payload_json, occurred_at)
        VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
      `).run(id, runId, stepId, projectId, seq, source, type, JSON.stringify(payload), now),
    );
  }

  /** Appends one event to a job's stream (a job of the standalone Worker has no run of its own). */
  appendJobEvent(input: AppendJobEventInput): ExecutionEventEnvelope {
    const { source, type, payload } = this.readInput(input);
    const jobId = input.jobId;
    const projectId = input.projectId ?? null;
    return this.append(
      // A job's stream is its own: only the events appended without a run count here.
      'SELECT COALESCE(MAX(seq), 0) AS seq FROM execution_events WHERE job_id = ? AND run_id IS NULL', jobId,
      (seq, id, now) => this.db.prepare(`
        INSERT INTO execution_events(id, run_id, step_id, job_id, project_id, seq, source, event_type, payload_json, occurred_at)
        VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, jobId, projectId, seq, source, type, JSON.stringify(payload), now),
    );
  }

  /** The events of one run's stream after `after`, ascending — a replay page. */
  eventsOfRun(runId: string, after = 0, limit = DEFAULT_PAGE): ExecutionEventEnvelope[] {
    return this.page('run_id = ?', runId, after, limit);
  }

  /** The events of one job's stream after `after`, ascending — a replay page. */
  eventsOfJob(jobId: string, after = 0, limit = DEFAULT_PAGE): ExecutionEventEnvelope[] {
    return this.page('job_id = ? AND run_id IS NULL', jobId, after, limit);
  }

  /** How many events a run's stream holds in total (the replay footer's "共 N 条"). */
  countOfRun(runId: string): number {
    return this.count('run_id = ?', runId);
  }

  /** How many events a job's stream holds in total. */
  countOfJob(jobId: string): number {
    return this.count('job_id = ? AND run_id IS NULL', jobId);
  }

  /**
   * The batch cleanup channel of REQ-47: every event that occurred before `before` leaves the store. There is
   * deliberately no single-event delete — a one-row removal would punch a `seq` hole into a stream the SSE
   * contract replays without gaps. Because a stream's `seq` is allocated as its own in-transaction
   * MAX(seq)+1, a stream the purge emptied simply renumbers from 1 on its next append; existing streams keep
   * their strict increase and the UNIQUE constraints hold.
   */
  purgeBefore(before: string): number {
    return this.db.transaction((): number =>
      this.db.prepare('DELETE FROM execution_events WHERE occurred_at < ?').run(before).changes,
    ).immediate();
  }

  /** The highest `seq` of a stream, or 0 when it has none — a reader's first cursor. */
  lastSeqOfRun(runId: string): number {
    return this.lastSeq('SELECT COALESCE(MAX(seq), 0) AS seq FROM execution_events WHERE run_id = ?', runId);
  }

  /** The highest `seq` of a job's stream, or 0 when it has none. */
  lastSeqOfJob(jobId: string): number {
    return this.lastSeq(
      'SELECT COALESCE(MAX(seq), 0) AS seq FROM execution_events WHERE job_id = ? AND run_id IS NULL', jobId,
    );
  }

  private append(
    maxSql: string, key: string,
    insert: (seq: number, id: string, now: string) => Sqlite.RunResult,
  ): ExecutionEventEnvelope {
    const id = randomUUID();
    const now = new Date().toISOString();
    const seq = this.db.transaction((): number => {
      // BEGIN IMMEDIATE first, then the maximum: the write lock is held across read and insert, so a second
      // process's append waits here instead of reading the same maximum and doubling the `seq`.
      const row = this.db.prepare(maxSql).get(key) as { seq: number };
      const next = row.seq + 1;
      insert(next, id, now);
      return next;
    }).immediate();
    const stored = this.db.prepare('SELECT * FROM execution_events WHERE id = ?').get(id) as EventRow;
    return envelopeOf({ ...stored, seq });
  }

  private page(where: string, key: string, after: number, limit: number): ExecutionEventEnvelope[] {
    const cursor = readCursor(after);
    const size = readLimit(limit);
    return (this.db.prepare(`
      SELECT * FROM execution_events WHERE ${where} AND seq > ? ORDER BY seq ASC LIMIT ?
    `).all(key, cursor, size) as EventRow[]).map(envelopeOf);
  }

  private count(where: string, key: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM execution_events WHERE ${where}`).get(key) as { n: number }).n;
  }

  private lastSeq(sql: string, key: string): number {
    return (this.db.prepare(sql).get(key) as { seq: number }).seq;
  }

  /** Validates one append and applies the redaction layer: nothing unredacted reaches an INSERT here. */
  private readInput(input: AppendEventInput): { source: string; type: string; payload: Record<string, unknown> } {
    if (typeof input.source !== 'string' || input.source.trim().length === 0 || input.source.length > 100) {
      throw new Error('An event source is 1–100 characters');
    }
    if (typeof input.type !== 'string' || input.type.trim().length === 0 || input.type.length > 100) {
      throw new Error('An event type is 1–100 characters');
    }
    if (!input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) {
      throw new Error('An event payload is a JSON object');
    }
    // The caller's own secrets join the repository's: a writer that holds a credential in memory (the
    // password of the server it started) names it here, per append.
    const knownSecrets = [...(this.redactOptions.knownSecrets ?? []), ...(input.knownSecrets ?? [])];
    return {
      source: input.source,
      type: input.type,
      payload: knownSecrets.length === 0
        ? redactPayload(input.payload)
        : redactPayload(input.payload, { knownSecrets }),
    };
  }
}

function readCursor(after: number): number {
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('An event cursor (`after`) is a whole number >= 0');
  return after;
}

function readLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('A page limit is a whole number >= 1');
  return Math.min(limit, MAX_PAGE);
}

export { DEFAULT_PAGE, MAX_PAGE };
