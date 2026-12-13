import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import { BASE_MIGRATIONS, WorkbenchDatabase, applyMigrations, verifySchema } from '../src/index.ts';

const NOW = '2026-12-07T00:00:00.000Z';
const ID = {
  project: 'e0e0e0e0-0000-4000-8000-000000000001',
  requirement: 'e0e0e0e0-0000-4000-8000-000000000002',
  version: 'e0e0e0e0-0000-4000-8000-000000000003',
  item: 'e0e0e0e0-0000-4000-8000-000000000004',
};

test('a version-15 database gains the scheduler tables on the next start: its rows stand untouched, the new constraints bite, and the schema verifies', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-sched-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  // A database as the release before the cross-project scheduler left it: fifteen migrations in use — one
  // project, one requirement version, one queued work item, no scheduler table yet.
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 15));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 15);
    const tables = old.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as
      Array<{ name: string }>;
    assert.ok(!tables.some(row => row.name === 'scheduler_tasks'), 'the old database already has the scheduler table');
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.project, 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
    old.prepare(`INSERT INTO requirements(id,requirement_key,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run(ID.requirement, 'REQ-905', '调度收敛', NOW, NOW);
    old.prepare(`INSERT INTO requirement_versions(id,requirement_id,version,content_json,content_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.version, ID.requirement, 1, JSON.stringify({ title: '调度收敛' }), 'c'.repeat(64), NOW);
    old.prepare(`INSERT INTO work_items(id,project_id,requirement_version_id,external_key,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
      .run(ID.item, ID.project, ID.version, 'sched-item', 'queued', NOW, NOW);
  } finally { old.close(); }
  // The next start of the Workbench: the constructor applies migration 16 and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string }>;
    // REQ-49: v23 需求域可删;REQ-51: v24 审计表可删——钉扎顺延两位。
    assert.deepEqual(applied.at(-2), { version: 23, name: 'requirement_domain_deletable' });
    assert.deepEqual(applied.at(-1), { version: 24, name: 'audit_tables_deletable' });
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
    assert.equal(applyMigrations(database.connection), BASE_MIGRATIONS.length);
    // The scaffold rows the database already carried are byte-identical: migration 16 added tables only.
    const items = database.connection.prepare('SELECT id, status FROM work_items').all() as
      Array<{ id: string; status: string }>;
    assert.deepEqual(items, [{ id: ID.item, status: 'queued' }]);
    // A well-formed task row inserts; every named constraint holds.
    database.connection.prepare(`
      INSERT INTO scheduler_tasks(
        id, work_item_id, project_id, requirement_version_id,
        dag_snapshot_json, dag_snapshot_sha256, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'runnable', ?, ?)
    `).run('e0e0e0e0-0000-4000-8000-000000000010', ID.item, ID.project, ID.version,
      '{"edges":[]}', 'd'.repeat(64), NOW, NOW);
    const eventId = 'e0e0e0e0-0000-4000-8000-000000000011';
    database.connection.prepare(`
      INSERT INTO scheduler_task_events(id, task_id, actor, action, detail_json, created_at)
      VALUES (?, ?, 'alice', 'submitted', '{}', ?)
    `).run(eventId, 'e0e0e0e0-0000-4000-8000-000000000010', NOW);
    // The work item binding is UNIQUE: a second scheduling row for the same work item is impossible.
    assert.throws(() => database.connection.prepare(`
      INSERT INTO scheduler_tasks(
        id, work_item_id, project_id, requirement_version_id,
        dag_snapshot_json, dag_snapshot_sha256, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, '{"edges":[]}', ?, 'runnable', ?, ?)
    `).run('e0e0e0e0-0000-4000-8000-000000000012', ID.item, ID.project, ID.version,
      'e'.repeat(64), NOW, NOW), /UNIQUE constraint/);
    // The state name list is closed.
    assert.throws(() => database.connection.prepare(`
      UPDATE scheduler_tasks SET state = 'thinking' WHERE id = ?
    `).run('e0e0e0e0-0000-4000-8000-000000000010'), /CHECK constraint/);
    // A blocked row without a reason is impossible — and a reason outside blocked is too.
    assert.throws(() => database.connection.prepare(`
      UPDATE scheduler_tasks SET state = 'blocked', blocked_reason = NULL WHERE id = ?
    `).run('e0e0e0e0-0000-4000-8000-000000000010'), /CHECK constraint/);
    assert.throws(() => database.connection.prepare(`
      UPDATE scheduler_tasks SET blocked_reason = '为什么' WHERE id = ?
    `).run('e0e0e0e0-0000-4000-8000-000000000010'), /CHECK constraint/);
    // Priority lives between -100 and 100.
    assert.throws(() => database.connection.prepare(`
      UPDATE scheduler_tasks SET priority = 101 WHERE id = ?
    `).run('e0e0e0e0-0000-4000-8000-000000000010'), /CHECK constraint/);
    // A dispatch instant without its bound execution job is impossible.
    assert.throws(() => database.connection.prepare(`
      UPDATE scheduler_tasks SET last_dispatched_at = ? WHERE id = ?
    `).run(NOW, 'e0e0e0e0-0000-4000-8000-000000000010'), /CHECK constraint/);
    // The audit's action list is closed.
    assert.throws(() => database.connection.prepare(`
      INSERT INTO scheduler_task_events(id, task_id, actor, action, detail_json, created_at)
      VALUES (?, ?, 'alice', 'teleported', '{}', ?)
    `).run('e0e0e0e0-0000-4000-8000-000000000013', 'e0e0e0e0-0000-4000-8000-000000000010', NOW),
    /CHECK constraint/);
    // The schema the upgrade leaves behind is the schema the Workbench requires.
    verifySchema(database.connection);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});
