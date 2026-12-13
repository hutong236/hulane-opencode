import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import { BASE_MIGRATIONS, WorkbenchDatabase, applyMigrations, verifySchema } from '../src/index.ts';

const NOW = '2026-12-05T00:00:00.000Z';
// Fixed 36-char ids, so the seeded scaffold rows are nameable from both connections.
const ID = {
  projectA: 'd0d0d0d0-0000-4000-8000-000000000001',
  projectB: 'd0d0d0d0-0000-4000-8000-000000000002',
  requirement: 'd0d0d0d0-0000-4000-8000-000000000003',
  version: 'd0d0d0d0-0000-4000-8000-000000000004',
  itemA: 'd0d0d0d0-0000-4000-8000-000000000005',
  itemB: 'd0d0d0d0-0000-4000-8000-000000000006',
};

test('a version-13 database gains the DAG tables on the next start: its scaffold rows stand untouched, the new edges behave, and the schema verifies', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-dag-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  // A database as the release before the cross-project DAG left it: thirteen migrations and the execution
  // scaffold in use — two projects, one requirement version and one queued work item each, no DAG table yet.
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 13));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 13);
    const tables = old.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as
      Array<{ name: string }>;
    assert.ok(!tables.some(row => row.name === 'work_item_dependencies'), 'the old database already has the edge table');
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.projectA, 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.projectB, 'monitoring', 'Monitoring', '/tmp/monitoring', NOW, NOW);
    old.prepare(`INSERT INTO requirements(id,requirement_key,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run(ID.requirement, 'REQ-903', '跨项目扩容', NOW, NOW);
    old.prepare(`INSERT INTO requirement_versions(id,requirement_id,version,content_json,content_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.version, ID.requirement, 1, JSON.stringify({ title: '跨项目扩容' }), 'b'.repeat(64), NOW);
    old.prepare(`INSERT INTO work_items(id,project_id,requirement_version_id,external_key,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
      .run(ID.itemA, ID.projectA, ID.version, 'subtask-a', 'queued', NOW, NOW);
    old.prepare(`INSERT INTO work_items(id,project_id,requirement_version_id,external_key,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
      .run(ID.itemB, ID.projectB, ID.version, 'subtask-b', 'queued', NOW, NOW);
  } finally { old.close(); }
  // The next start of the Workbench: the constructor applies the missing migrations and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    // Migrations 14 and 15, exactly once each, and the file's own version says 15.
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string }>;
    assert.deepEqual(applied.map(row => [row.version, row.name]), [
      ...Array.from({ length: 13 }, (_, index) => [index + 1, BASE_MIGRATIONS[index].name]),
      [14, 'cross_project_task_dag'],
      [15, 'work_item_workspaces'],
      [16, 'cross_project_scheduler'],
      [17, 'crash_recovery'],
      [18, 'test_runs'],
      [19, 'requirement_acceptance'],
      [20, 'workflow_designer'],
      [21, 'workflow_publish_draft_deleted'],
      [22, 'config_write_audit'],
      // REQ-49: v23 需求域可删——四条需求域触发器 DROP。
      [23, 'requirement_domain_deletable'],
      // REQ-51: v24 审计表可删——发布/配置审计四条触发器 DROP。
      [24, 'audit_tables_deletable'],
    ]);
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
    assert.equal(applyMigrations(database.connection), BASE_MIGRATIONS.length);
    // The scaffold rows the database already carried are byte-identical: migration 14 added tables only.
    const items = database.connection.prepare(
      'SELECT id, status FROM work_items ORDER BY id').all() as Array<{ id: string; status: string }>;
    assert.deepEqual(items, [
      { id: ID.itemA, status: 'queued' },
      { id: ID.itemB, status: 'queued' },
    ]);
    // A cross-project edge behaves on the upgraded schema: the insert lands, the self-reference CHECK holds,
    // and the depended-on work item is delete-protected while the edge exists.
    database.connection.prepare(
      'INSERT INTO work_item_dependencies(work_item_id, depends_on_id, created_at) VALUES (?,?,?)')
      .run(ID.itemA, ID.itemB, NOW);
    assert.throws(() => database.connection.prepare(
      'INSERT INTO work_item_dependencies(work_item_id, depends_on_id, created_at) VALUES (?,?,?)')
      .run(ID.itemA, ID.itemA, NOW), /CHECK constraint/);
    assert.throws(() => database.connection.prepare('DELETE FROM work_items WHERE id = ?').run(ID.itemB),
      /FOREIGN KEY constraint/);
    const edgeCount = (database.connection.prepare(
      'SELECT COUNT(*) AS n FROM work_item_dependencies').get() as { n: number }).n;
    assert.equal(edgeCount, 1);
    // The audit table takes a well-formed event and refuses a malformed one.
    database.connection.prepare(`
      INSERT INTO work_item_dependency_events(id, work_item_id, actor, action, detail_json, created_at)
      VALUES (?,?,?,?,?,?)
    `).run('d0d0d0d0-0000-4000-8000-000000000007', ID.itemA, 'alice', 'dependency_added', '{}', NOW);
    assert.throws(() => database.connection.prepare(`
      INSERT INTO work_item_dependency_events(id, work_item_id, actor, action, detail_json, created_at)
      VALUES (?,?,?,?,?,?)
    `).run('d0d0d0d0-0000-4000-8000-000000000008', ID.itemA, 'alice', 'dependency_added', 'not json', NOW),
    /CHECK constraint/);
    // The schema the upgrade leaves behind is the schema the Workbench requires.
    verifySchema(database.connection);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});
