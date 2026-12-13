import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import {
  BASE_MIGRATIONS, TestRunConflictError, TestRunRepository, WorkbenchDatabase, applyMigrations, verifySchema,
} from '../src/index.ts';

const NOW = '2026-12-08T00:00:00.000Z';
const SHA40 = 'a'.repeat(40);
const SHA64 = 'b'.repeat(64);

const SUITE = { suiteId: 'req-001-e2e', cases: [{ id: 'it-01', service: 'cmdb' }] };
const SERVICES = { cmdb: 2, automation: 2, monitoring: 2 };

function createInput(): Parameters<TestRunRepository['create']>[0] {
  return {
    suiteId: 'req-001-e2e',
    suiteVersion: 3,
    suite: SUITE,
    suiteSha256: SHA64,
    codeCommitSha: SHA40,
    contractSha256: SHA64,
    transport: 'in-process',
    services: SERVICES,
  };
}

test('a fresh database carries both test-run tables and verifies', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-truns-'));
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as
      Array<{ version: number; name: string }>;
    // REQ-49: v23 需求域可删;REQ-51: v24 审计表可删——钉扎顺延两位。
    assert.deepEqual(applied.at(-2), { version: 23, name: 'requirement_domain_deletable' });
    assert.deepEqual(applied.at(-1), { version: 24, name: 'audit_tables_deletable' });
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
    verifySchema(database.connection);
    const tables = database.connection.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as
      Array<{ name: string }>;
    assert.ok(tables.some(row => row.name === 'test_run_cases'), 'the case table is missing');
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a version-17 database gains the test-run tables on the next start: its rows stand untouched and the constraints bite', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-truns-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  // A database as the release before the integration test runner left it: seventeen migrations in use — one
  // project, no test_runs table yet.
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 17));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 17);
    const tables = old.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as
      Array<{ name: string }>;
    assert.ok(!tables.some(row => row.name === 'test_runs'), 'the old database already has the test_runs table');
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run('f0f0f0f0-0000-4000-8000-000000000001', 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
  } finally { old.close(); }
  // The next start of the Workbench: the constructor applies migration 18 and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as
      Array<{ version: number; name: string }>;
    // REQ-49: v23 需求域可删;REQ-51: v24 审计表可删——钉扎顺延两位。
    assert.deepEqual(applied.at(-2), { version: 23, name: 'requirement_domain_deletable' });
    assert.deepEqual(applied.at(-1), { version: 24, name: 'audit_tables_deletable' });
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
    assert.equal(applyMigrations(database.connection), BASE_MIGRATIONS.length);
    // The scaffold rows the database already carried are byte-identical: migration 18 added tables only.
    const projects = database.connection.prepare('SELECT id, slug FROM projects').all() as
      Array<{ id: string; slug: string }>;
    assert.deepEqual(projects, [{ id: 'f0f0f0f0-0000-4000-8000-000000000001', slug: 'cmdb' }]);
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a run opens running, takes case rows, finishes once, and refuses a second start while running', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-truns-repo-'));
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const runs = database.testRuns;
    const run = runs.create(createInput());
    assert.equal(run.status, 'running');
    assert.equal(run.finished_at, null);
    assert.deepEqual(run.suite, SUITE);
    assert.deepEqual(run.services, SERVICES);
    assert.match(run.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(run.suite_sha256, SHA64);
    assert.equal(run.code_commit_sha, SHA40);
    assert.equal(run.transport, 'in-process');

    // The partial UNIQUE index speaks: a second start for the same suite is a conflict, not a race.
    assert.throws(() => runs.create(createInput()), TestRunConflictError);
    assert.equal(runs.list().length, 1);

    // A failed case must carry its error; a passed one must not.
    runs.appendCase(run.id, { caseId: 'it-01', service: 'cmdb', status: 'passed', durationMs: 12, startedAt: NOW });
    runs.appendCase(run.id, {
      caseId: 'it-02', service: 'automation', status: 'failed',
      error: 'contract validation failed: missing environment', detail: { http_status: 422 }, durationMs: 30,
      startedAt: NOW,
    });
    runs.appendCase(run.id, { caseId: 'it-03', service: 'monitoring', status: 'skipped' });
    assert.throws(() => runs.appendCase(run.id, {
      caseId: 'it-04', service: 'cmdb', status: 'failed',
    }), /CHECK constraint/);
    assert.throws(() => runs.appendCase(run.id, {
      caseId: 'it-01', service: 'cmdb', status: 'passed',
    }), /UNIQUE constraint/);
    assert.throws(() => database.connection.prepare(`
      INSERT INTO test_run_cases(run_id, case_id, service, status, error)
      VALUES (?, 'it-05', 'cmdb', 'aborted', 'nope')
    `).run(run.id), /CHECK constraint/);

    // Finishing writes the counters and the report facts exactly once; a second finish is a conflict.
    runs.finish(run.id, {
      status: 'failed', total: 3, passed: 1, failed: 1, skipped: 1,
      reportDir: '/data/test-reports/x', reportJsonSha256: SHA64, reportJunitSha256: SHA64,
    });
    const finished = runs.find(run.id)!;
    assert.equal(finished.status, 'failed');
    assert.deepEqual(
      [finished.total, finished.passed, finished.failed, finished.skipped], [3, 1, 1, 1]);
    assert.ok(finished.finished_at !== null);
    assert.equal(finished.report_json_sha256, SHA64);
    assert.throws(() => runs.finish(run.id, {
      status: 'succeeded', total: 3, passed: 3, failed: 0, skipped: 0,
    }), TestRunConflictError);

    // The case rows read back in suite order with their detail parsed.
    const cases = runs.listCases(run.id);
    assert.deepEqual(cases.map(entry => entry.case_id), ['it-01', 'it-02', 'it-03']);
    assert.deepEqual(cases.map(entry => entry.status), ['passed', 'failed', 'skipped']);
    assert.equal(cases[1]!.detail!.http_status, 422);
    assert.equal(cases[1]!.error, 'contract validation failed: missing environment');
    assert.equal(cases[2]!.duration_ms, null);

    // The newest run lists first; the running pre-check only sees running rows.
    assert.equal(runs.list()[0]!.id, run.id);
    assert.equal(runs.findRunning('req-001-e2e'), null);
    const second = runs.create({ ...createInput(), suiteId: 'other-suite' });
    assert.equal(runs.findRunning('other-suite')!.id, second.id);
    assert.equal(runs.find('no-such-run'), null);
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the run counters and the shape of the schema columns refuse malformed writes', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-truns-shape-'));
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const connection = database.connection;
    // The transport list is closed (compose is reserved, in-process is the only live mode).
    assert.throws(() => connection.prepare(`
      INSERT INTO test_runs(id, suite_id, suite_version, suite_json, suite_sha256, code_commit_sha,
        transport, services_json, started_at, created_at, updated_at)
      VALUES ('g0f0f0f0-0000-4000-8000-000000000001', 's', 1, '{}', ?, ?, 'ssh', '{}', ?, ?, ?)
    `).run(SHA64, SHA40, NOW, NOW, NOW), /CHECK constraint/);
    // The code commit SHA is exactly 40 hex characters — a run without a pinned version cannot exist.
    assert.throws(() => connection.prepare(`
      INSERT INTO test_runs(id, suite_id, suite_version, suite_json, suite_sha256, code_commit_sha,
        transport, services_json, started_at, created_at, updated_at)
      VALUES ('g0f0f0f0-0000-4000-8000-000000000002', 's', 1, '{}', ?, 'short', 'in-process', '{}', ?, ?, ?)
    `).run(SHA64, NOW, NOW, NOW), /CHECK constraint/);
    // A running row never carries a finish time; a finished row always does.
    assert.throws(() => connection.prepare(`
      INSERT INTO test_runs(id, suite_id, suite_version, suite_json, suite_sha256, code_commit_sha,
        transport, services_json, status, started_at, finished_at, created_at, updated_at)
      VALUES ('g0f0f0f0-0000-4000-8000-000000000003', 's', 1, '{}', ?, ?, 'in-process', '{}', 'running', ?, ?, ?, ?)
    `).run(SHA64, SHA40, NOW, NOW, NOW, NOW), /CHECK constraint/);
    assert.throws(() => connection.prepare(`
      INSERT INTO test_runs(id, suite_id, suite_version, suite_json, suite_sha256, code_commit_sha,
        transport, services_json, status, started_at, finished_at, created_at, updated_at)
      VALUES ('g0f0f0f0-0000-4000-8000-000000000004', 's', 1, '{}', ?, ?, 'in-process', '{}', 'succeeded', ?, NULL, ?, ?)
    `).run(SHA64, SHA40, NOW, NOW, NOW), /CHECK constraint/);
    // Negative counters are impossible.
    assert.throws(() => connection.prepare(`
      INSERT INTO test_runs(id, suite_id, suite_version, suite_json, suite_sha256, code_commit_sha,
        transport, services_json, total, started_at, created_at, updated_at)
      VALUES ('g0f0f0f0-0000-4000-8000-000000000005', 's', 1, '{}', ?, ?, 'in-process', '{}', -1, ?, ?, ?)
    `).run(SHA64, SHA40, NOW, NOW, NOW), /CHECK constraint/);
    assert.equal((connection.prepare('SELECT COUNT(*) AS n FROM test_runs').get() as { n: number }).n, 0);
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
