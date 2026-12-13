import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import {
  BASE_MIGRATIONS, WorkbenchDatabase, applyMigrations, verifySchema,
} from '../src/index.ts';

const NOW = '2026-12-08T00:00:00.000Z';
const SHA64 = 'b'.repeat(64);
const ID = {
  project: 'a1a1a1a1-0000-4000-8000-000000000001',
  requirement: 'a1a1a1a1-0000-4000-8000-000000000002',
  version: 'a1a1a1a1-0000-4000-8000-000000000003',
};

test('a fresh database carries the three acceptance tables and verifies', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-acc-'));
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
    for (const table of ['requirement_acceptance_records', 'requirement_acceptance_reports',
      'requirement_acceptance_events']) {
      assert.ok(tables.some(row => row.name === table), `the ${table} table is missing`);
    }
    // REQ-49: v23 dropped both report immutability triggers — the delete channel owns row removal now,
    // and the repository layer still has no UPDATE path into the table.
    const triggers = database.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>;
    for (const trigger of ['requirement_acceptance_reports_no_update', 'requirement_acceptance_reports_no_delete']) {
      assert.ok(!triggers.some(row => row.name === trigger), `the ${trigger} trigger is still present`);
    }
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a version-18 database gains the acceptance tables on the next start: its rows stand untouched and the schema verifies', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-acc-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  // A database as the release before the acceptance domain left it: eighteen migrations in use — one project,
  // one requirement version, no acceptance table yet.
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 18));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 18);
    const tables = old.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as
      Array<{ name: string }>;
    assert.ok(!tables.some(row => row.name === 'requirement_acceptance_records'),
      'the old database already has the acceptance record table');
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.project, 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
    old.prepare(`INSERT INTO requirements(id,requirement_key,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run(ID.requirement, 'REQ-907', '需求级验收', NOW, NOW);
    old.prepare(`INSERT INTO requirement_versions(id,requirement_id,version,content_json,content_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.version, ID.requirement, 1, JSON.stringify({ title: '需求级验收' }), SHA64, NOW);
  } finally { old.close(); }
  // The next start of the Workbench: the constructor applies migration 19 and verifies the schema.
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
    // The scaffold rows the database already carried are byte-identical: migration 19 added tables only.
    const versions = database.connection.prepare(
      'SELECT id, version, content_sha256 FROM requirement_versions').all() as
      Array<{ id: string; version: number; content_sha256: string }>;
    assert.deepEqual(versions, [{ id: ID.version, version: 1, content_sha256: SHA64 }]);
    verifySchema(database.connection);
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the decision row shape refuses malformed writes: decision list, rejection reason, version hash, one decision per version', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-acc-shape-'));
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const connection = database.connection;
    connection.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.project, 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
    connection.prepare(`INSERT INTO requirements(id,requirement_key,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run(ID.requirement, 'REQ-908', '验收约束', NOW, NOW);
    connection.prepare(`INSERT INTO requirement_versions(id,requirement_id,version,content_json,content_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.version, ID.requirement, 1, JSON.stringify({ title: '验收约束' }), SHA64, NOW);
    const reportId = 'a1a1a1a1-0000-4000-8000-000000000010';
    connection.prepare(`
      INSERT INTO requirement_acceptance_reports(
        id, requirement_id, requirement_version_id, version_sha256, report_json, report_sha256,
        invariants_json, actor, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'alice', ?)
    `).run(reportId, ID.requirement, ID.version, SHA64, JSON.stringify({ kind: 'report' }), SHA64, '[]', NOW);
    const insert = (overrides: Record<string, unknown>): void => {
      const row = {
        id: 'a1a1a1a1-0000-4000-8000-000000000011',
        version_sha256: SHA64,
        decision: 'accepted',
        reason: null as string | null,
        report_id: reportId,
        ...overrides,
      };
      connection.prepare(`
        INSERT INTO requirement_acceptance_records(
          id, requirement_id, requirement_version_id, version_sha256, decision, reason, report_id, actor, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'alice', ?)
      `).run(row.id, ID.requirement, ID.version, row.version_sha256, row.decision, row.reason, row.report_id, NOW);
    };
    // A well-formed acceptance lands.
    insert({});
    // The decision list is closed.
    assert.throws(() => insert({ id: 'a1a1a1a1-0000-4000-8000-000000000012', decision: 'postponed' }),
      /CHECK constraint/);
    // An accepted row never carries a reason; a rejected row always does (the recovery_operations rule).
    assert.throws(() => insert({ id: 'a1a1a1a1-0000-4000-8000-000000000013', reason: '不需要' }),
      /CHECK constraint/);
    assert.throws(() => insert({ id: 'a1a1a1a1-0000-4000-8000-000000000014', decision: 'rejected', reason: null }),
      /CHECK constraint/);
    // One terminal decision per version: the UNIQUE index is the whole point (D2).
    assert.throws(() => insert({ id: 'a1a1a1a1-0000-4000-8000-000000000015' }), /UNIQUE constraint/);
    // The version hash is exactly 64 hex characters.
    assert.throws(() => insert({ id: 'a1a1a1a1-0000-4000-8000-000000000016',
      version_sha256: 'short' }), /CHECK constraint/);
    // REQ-49: v23 dropped the report immutability triggers — a direct UPDATE no longer aborts, and an
    // unreferenced report deletes without one (the repository layer still exposes no such path; the
    // record's RESTRICT reference is schema, unchanged here, so the referenced row stays).
    connection.prepare('UPDATE requirement_acceptance_reports SET report_json = ? WHERE id = ?')
      .run('{"kind":"rewritten"}', reportId);
    const orphanReportId = 'a1a1a1a1-0000-4000-8000-000000000017';
    connection.prepare(`
      INSERT INTO requirement_acceptance_reports(
        id, requirement_id, requirement_version_id, version_sha256, report_json, report_sha256,
        invariants_json, actor, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'alice', ?)
    `).run(orphanReportId, ID.requirement, ID.version, SHA64, '{}', SHA64, '[]', NOW);
    connection.prepare('DELETE FROM requirement_acceptance_reports WHERE id = ?').run(orphanReportId);
    assert.equal((connection.prepare(
      'SELECT COUNT(*) AS n FROM requirement_acceptance_reports WHERE id = ?').get(orphanReportId) as
      { n: number }).n, 0);
    // The audit event's action list is closed and its detail must be valid JSON.
    const recordId = 'a1a1a1a1-0000-4000-8000-000000000011';
    connection.prepare(`
      INSERT INTO requirement_acceptance_events(id, record_id, actor, action, detail_json, created_at)
      VALUES (?, ?, 'alice', 'accepted', '{}', ?)
    `).run('a1a1a1a1-0000-4000-8000-000000000020', recordId, NOW);
    assert.throws(() => connection.prepare(`
      INSERT INTO requirement_acceptance_events(id, record_id, actor, action, detail_json, created_at)
      VALUES (?, ?, 'alice', 'reopened', '{}', ?)
    `).run('a1a1a1a1-0000-4000-8000-000000000021', recordId, NOW), /CHECK constraint/);
    assert.throws(() => connection.prepare(`
      INSERT INTO requirement_acceptance_events(id, record_id, actor, action, detail_json, created_at)
      VALUES (?, ?, 'alice', 'accepted', 'not-json', ?)
    `).run('a1a1a1a1-0000-4000-8000-000000000022', recordId, NOW), /CHECK constraint/);
    // The decision record is delete-protected while its audit events reference it.
    assert.throws(() => connection.prepare(
      'DELETE FROM requirement_acceptance_records WHERE id = ?').run(recordId),
      /FOREIGN KEY constraint/);
    assert.equal((connection.prepare(
      'SELECT COUNT(*) AS n FROM requirement_acceptance_records').get() as { n: number }).n, 1);
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
