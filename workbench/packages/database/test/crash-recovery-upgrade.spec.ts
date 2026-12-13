import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import { BASE_MIGRATIONS, WorkbenchDatabase, applyMigrations, verifySchema } from '../src/index.ts';

const NOW = '2026-12-08T00:00:00.000Z';
const ID = {
  project: 'f0f0f0f0-0000-4000-8000-000000000001',
  requirement: 'f0f0f0f0-0000-4000-8000-000000000002',
  version: 'f0f0f0f0-0000-4000-8000-000000000003',
  item: 'f0f0f0f0-0000-4000-8000-000000000004',
};

test('a version-16 database gains the recovery_operations table on the next start: its rows stand untouched, the new constraints bite, and the schema verifies', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-recovery-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  // A database as the release before the crash recovery left it: sixteen migrations in use — one project, one
  // requirement version, one queued work item, no recovery table yet.
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 16));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 16);
    const tables = old.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as
      Array<{ name: string }>;
    assert.ok(!tables.some(row => row.name === 'recovery_operations'), 'the old database already has the recovery table');
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.project, 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
    old.prepare(`INSERT INTO requirements(id,requirement_key,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run(ID.requirement, 'REQ-906', '崩溃恢复', NOW, NOW);
    old.prepare(`INSERT INTO requirement_versions(id,requirement_id,version,content_json,content_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.version, ID.requirement, 1, JSON.stringify({ title: '崩溃恢复' }), 'c'.repeat(64), NOW);
    old.prepare(`INSERT INTO work_items(id,project_id,requirement_version_id,external_key,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
      .run(ID.item, ID.project, ID.version, 'recovery-item', 'queued', NOW, NOW);
  } finally { old.close(); }
  // The next start of the Workbench: the constructor applies migration 17 and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string }>;
    // REQ-49: v23 需求域可删;REQ-51: v24 审计表可删——钉扎顺延两位。
    assert.deepEqual(applied.at(-2), { version: 23, name: 'requirement_domain_deletable' });
    assert.deepEqual(applied.at(-1), { version: 24, name: 'audit_tables_deletable' });
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
    assert.equal(applyMigrations(database.connection), BASE_MIGRATIONS.length);
    // The scaffold rows the database already carried are byte-identical: migration 17 added a table only.
    const items = database.connection.prepare('SELECT id, status FROM work_items').all() as
      Array<{ id: string; status: string }>;
    assert.deepEqual(items, [{ id: ID.item, status: 'queued' }]);
    // A well-formed finding row inserts with its defaults: open, revision 1, no resolution.
    const operationId = 'f0f0f0f0-0000-4000-8000-000000000010';
    database.connection.prepare(`
      INSERT INTO recovery_operations(
        id, project_id, scope, job_id, finding_json, classification, actor, created_at, updated_at
      ) VALUES (?, ?, 'job', NULL, ?, 'needs_attention', 'recovery-reconcile', ?, ?)
    `).run(operationId, ID.project, JSON.stringify({ local: {}, external: null, readonly_tools: [], history: [] }), NOW, NOW);
    const row = database.connection.prepare(
      'SELECT status, resolution, revision FROM recovery_operations WHERE id = ?').get(operationId) as
      { status: string; resolution: string | null; revision: number };
    assert.deepEqual(row, { status: 'open', resolution: null, revision: 1 });
    // The scope list is closed.
    assert.throws(() => database.connection.prepare(`
      INSERT INTO recovery_operations(
        id, project_id, scope, finding_json, classification, actor, created_at, updated_at
      ) VALUES (?, ?, 'pipeline', '{}', 'needs_attention', 'recovery-reconcile', ?, ?)
    `).run('f0f0f0f0-0000-4000-8000-000000000011', ID.project, NOW, NOW), /CHECK constraint/);
    // The classification list is closed.
    assert.throws(() => database.connection.prepare(`
      INSERT INTO recovery_operations(
        id, project_id, scope, finding_json, classification, actor, created_at, updated_at
      ) VALUES (?, ?, 'job', '{}', 'guessed', 'recovery-reconcile', ?, ?)
    `).run('f0f0f0f0-0000-4000-8000-000000000012', ID.project, NOW, NOW), /CHECK constraint/);
    // The status list is closed, and a resolved row must name its resolution while an open one must not.
    assert.throws(() => database.connection.prepare(
      "UPDATE recovery_operations SET status = 'forgotten' WHERE id = ?").run(operationId), /CHECK constraint/);
    assert.throws(() => database.connection.prepare(
      "UPDATE recovery_operations SET status = 'resolved' WHERE id = ?").run(operationId), /CHECK constraint/);
    assert.throws(() => database.connection.prepare(
      "UPDATE recovery_operations SET resolution = 'retried' WHERE id = ?").run(operationId), /CHECK constraint/);
    // The revision never drops below one.
    assert.throws(() => database.connection.prepare(
      'UPDATE recovery_operations SET revision = 0 WHERE id = ?').run(operationId), /CHECK constraint/);
    // The project is delete-protected while any finding references it.
    assert.throws(() => database.connection.prepare(
      'DELETE FROM projects WHERE id = ?').run(ID.project), /FOREIGN KEY constraint/);
    // The finding payload must be valid JSON.
    assert.throws(() => database.connection.prepare(`
      INSERT INTO recovery_operations(
        id, project_id, scope, finding_json, classification, actor, created_at, updated_at
      ) VALUES (?, ?, 'job', 'not-json', 'needs_attention', 'recovery-reconcile', ?, ?)
    `).run('f0f0f0f0-0000-4000-8000-000000000013', ID.project, NOW, NOW), /CHECK constraint/);
    // The schema the upgrade leaves behind is the schema the Workbench requires.
    verifySchema(database.connection);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});
