import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';

/**
 * The integration test runner's durable state layer (WB-023). One `test_runs` row per suite run, frozen at
 * start: the immutable suite snapshot, the code commit SHA, the contract sha256 and the per-service schema
 * versions pin the exact code version a result can be traced to. The per-case rows keep the service
 * attribution and the failure reason. At most one running row per suite lives by the partial UNIQUE index of
 * migration 18; the conflict surfaces here as `TestRunConflictError` so the route can answer a 409.
 */

export const TEST_RUN_STATUSES = ['running', 'succeeded', 'failed', 'error'] as const;
export type TestRunStatus = (typeof TEST_RUN_STATUSES)[number];

export const TEST_RUN_TRANSPORTS = ['in-process', 'compose'] as const;
export type TestRunTransport = (typeof TEST_RUN_TRANSPORTS)[number];

export const TEST_CASE_STATUSES = ['passed', 'failed', 'skipped'] as const;
export type TestCaseStatus = (typeof TEST_CASE_STATUSES)[number];

/** The suite already has a running run: the API answers 409 instead of racing a second one. */
export class TestRunConflictError extends Error {
  constructor(message = 'This suite already has a running test run') {
    super(message);
    this.name = 'TestRunConflictError';
  }
}

export interface TestRunRecord {
  id: string;
  suite_id: string;
  suite_version: number;
  suite: Record<string, unknown>;
  suite_sha256: string;
  code_commit_sha: string;
  contract_sha256: string | null;
  transport: TestRunTransport;
  environment_id: string | null;
  services: Record<string, unknown>;
  status: TestRunStatus;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  started_at: string;
  finished_at: string | null;
  report_dir: string | null;
  report_json_sha256: string | null;
  report_junit_sha256: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface TestRunCaseRecord {
  run_id: string;
  case_id: string;
  service: string;
  status: TestCaseStatus;
  error: string | null;
  detail: Record<string, unknown> | null;
  duration_ms: number | null;
  started_at: string | null;
}

export interface CreateTestRunInput {
  suiteId: string;
  suiteVersion: number;
  suite: Record<string, unknown>;
  suiteSha256: string;
  codeCommitSha: string;
  contractSha256?: string | null;
  transport: TestRunTransport;
  environmentId?: string | null;
  services: Record<string, unknown>;
}

export interface AppendCaseInput {
  caseId: string;
  service: string;
  status: TestCaseStatus;
  error?: string | null;
  detail?: Record<string, unknown> | null;
  durationMs?: number | null;
  startedAt?: string | null;
}

export interface FinishTestRunInput {
  status: Exclude<TestRunStatus, 'running'>;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  reportDir?: string | null;
  reportJsonSha256?: string | null;
  reportJunitSha256?: string | null;
  error?: string | null;
}

interface RunRow extends Omit<TestRunRecord, 'suite' | 'services'> {
  suite_json: string;
  services_json: string;
}

interface CaseRow extends Omit<TestRunCaseRecord, 'detail'> {
  detail_json: string | null;
}

function parseObject(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function runOf(row: RunRow): TestRunRecord {
  return {
    ...row,
    suite: parseObject(row.suite_json),
    services: parseObject(row.services_json),
  };
}

function caseOf(row: CaseRow): TestRunCaseRecord {
  return {
    run_id: row.run_id,
    case_id: row.case_id,
    service: row.service,
    status: row.status,
    error: row.error,
    detail: row.detail_json === null ? null : parseObject(row.detail_json),
    duration_ms: row.duration_ms,
    started_at: row.started_at,
  };
}

export class TestRunRepository {
  private readonly connection: Sqlite.Database;

  constructor(connection: Sqlite.Database) {
    this.connection = connection;
  }

  /** Opens a run in the running state. A concurrent start for the same suite is refused, never raced. */
  create(input: CreateTestRunInput): TestRunRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      this.connection.prepare(`
        INSERT INTO test_runs(
          id, suite_id, suite_version, suite_json, suite_sha256, code_commit_sha, contract_sha256,
          transport, environment_id, services_json, status, started_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)
      `).run(
        id, input.suiteId, input.suiteVersion, JSON.stringify(input.suite), input.suiteSha256,
        input.codeCommitSha, input.contractSha256 ?? null, input.transport, input.environmentId ?? null,
        JSON.stringify(input.services), now, now, now,
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        throw new TestRunConflictError();
      }
      throw error;
    }
    return this.find(id)!;
  }

  /** Appends one executed case row. A failed case must carry its error — the schema refuses one without. */
  appendCase(runId: string, input: AppendCaseInput): void {
    this.connection.prepare(`
      INSERT INTO test_run_cases(run_id, case_id, service, status, error, detail_json, duration_ms, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      runId, input.caseId, input.service, input.status, input.error ?? null,
      input.detail === undefined || input.detail === null ? null : JSON.stringify(input.detail),
      input.durationMs ?? null, input.startedAt ?? null,
    );
  }

  /** Moves a run to a terminal state with its counters and report facts, in one write. */
  finish(runId: string, input: FinishTestRunInput): void {
    const now = new Date().toISOString();
    const outcome = this.connection.prepare(`
      UPDATE test_runs
      SET status = ?, total = ?, passed = ?, failed = ?, skipped = ?, finished_at = ?,
          report_dir = ?, report_json_sha256 = ?, report_junit_sha256 = ?, error = ?, updated_at = ?
      WHERE id = ? AND status = 'running'
    `).run(
      input.status, input.total, input.passed, input.failed, input.skipped, now,
      input.reportDir ?? null, input.reportJsonSha256 ?? null, input.reportJunitSha256 ?? null,
      input.error ?? null, now, runId,
    );
    if (outcome.changes === 0) {
      const existing = this.find(runId);
      if (!existing) throw new Error(`Test run not found: ${runId}`);
      throw new TestRunConflictError(`Test run ${runId} already finished`);
    }
  }

  /** The runs of every suite, newest first; each row carries its counters. */
  list(limit = 100): TestRunRecord[] {
    const rows = this.connection.prepare(
      'SELECT * FROM test_runs ORDER BY started_at DESC, created_at DESC LIMIT ?',
    ).all(limit) as RunRow[];
    return rows.map(runOf);
  }

  /**
   * Deletes one finished test run (REQ-47): only succeeded/failed/error rows leave — a running run refuses,
   * its in-flight execution untouched. The run's per-case rows go with it by CASCADE. The repository reads and
   * returns the run's report directory but never touches the disk: row deletion is the authority, and the
   * best-effort directory removal belongs to the route layer.
   */
  delete(id: string): { reportDir: string | null } {
    const row = this.find(id);
    if (row === null) throw new Error(`Test run not found: ${id}`);
    if (row.status === 'running') {
      throw new TestRunConflictError(`Test run ${id} is still running; only a finished run can be deleted`);
    }
    const reportDir = this.connection.transaction((): string | null => {
      const collected = this.connection.prepare('SELECT report_dir FROM test_runs WHERE id = ?').get(id) as
        { report_dir: string | null };
      const changed = this.connection.prepare(`
        DELETE FROM test_runs WHERE id = ? AND status IN ('succeeded','failed','error')
      `).run(id).changes === 1;
      if (!changed) throw new TestRunConflictError(`Test run ${id} changed after it was read; not deleted`);
      return collected.report_dir;
    }).immediate();
    return { reportDir };
  }

  /**
   * Purges finished runs created before `before` (REQ-47), case rows cascading. Running rows never enter the
   * batch, whatever their age. The report directories are returned for the route layer's best-effort removal —
   * the repository stays off the disk. Returns the deleted count and the directories to clean.
   */
  purgeFinished(before: string): { deleted: number; reportDirs: string[] } {
    return this.connection.transaction((): { deleted: number; reportDirs: string[] } => {
      const rows = this.connection.prepare(`
        SELECT report_dir FROM test_runs
        WHERE status IN ('succeeded','failed','error') AND created_at < ?
      `).all(before) as Array<{ report_dir: string | null }>;
      const deleted = this.connection.prepare(`
        DELETE FROM test_runs WHERE status IN ('succeeded','failed','error') AND created_at < ?
      `).run(before).changes;
      return {
        deleted,
        reportDirs: rows.map(row => row.report_dir).filter((dir): dir is string => dir !== null),
      };
    }).immediate();
  }

  find(id: string): TestRunRecord | null {
    const row = this.connection.prepare('SELECT * FROM test_runs WHERE id = ?').get(id) as RunRow | undefined;
    return row === undefined ? null : runOf(row);
  }

  /** The suite's running run, if any — the fast pre-check before the index has to speak. */
  findRunning(suiteId: string): TestRunRecord | null {
    const row = this.connection.prepare(
      "SELECT * FROM test_runs WHERE suite_id = ? AND status = 'running'",
    ).get(suiteId) as RunRow | undefined;
    return row === undefined ? null : runOf(row);
  }

  /** The executed cases of one run, in suite order as appended. */
  listCases(runId: string): TestRunCaseRecord[] {
    const rows = this.connection.prepare(
      'SELECT * FROM test_run_cases WHERE run_id = ? ORDER BY rowid',
    ).all(runId) as CaseRow[];
    return rows.map(caseOf);
  }
}
