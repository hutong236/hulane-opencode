import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import { BASE_MIGRATIONS, WorkbenchDatabase, applyMigrations, verifySchema } from '../src/index.ts';

const NOW = '2026-12-06T00:00:00.000Z';
// Fixed 36-char ids, so the seeded scaffold rows are nameable from both connections.
const ID = {
  project: 'd0d0d0d0-0000-4000-8000-000000000001',
  requirement: 'd0d0d0d0-0000-4000-8000-000000000002',
  version: 'd0d0d0d0-0000-4000-8000-000000000003',
  item: 'd0d0d0d0-0000-4000-8000-000000000004',
  workspace: 'd0d0d0d0-0000-4000-8000-000000000005',
  event: 'd0d0d0d0-0000-4000-8000-000000000006',
};

test('a version-14 database gains the workspace tables on the next start: its rows stand untouched, the mapping behaves, the schema verifies', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-ws-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  // A database as the release before the workspaces left it: fourteen migrations and a queued work item,
  // no workspace table yet.
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 14));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 14);
    const tables = old.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as
      Array<{ name: string }>;
    assert.ok(!tables.some(row => row.name === 'work_item_workspaces'), 'the old database already has the workspace table');
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.project, 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
    old.prepare(`INSERT INTO requirements(id,requirement_key,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run(ID.requirement, 'REQ-951', '工作区隔离', NOW, NOW);
    old.prepare(`INSERT INTO requirement_versions(id,requirement_id,version,content_json,content_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.version, ID.requirement, 1, JSON.stringify({ title: '工作区隔离' }), 'c'.repeat(64), NOW);
    old.prepare(`INSERT INTO work_items(id,project_id,requirement_version_id,external_key,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
      .run(ID.item, ID.project, ID.version, 'subtask-a', 'queued', NOW, NOW);
  } finally { old.close(); }
  // The next start of the Workbench: the constructor applies the missing migration and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    // Migrations 15, 16 and 17, exactly once each, and the file's own version says 17.
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string }>;
    assert.deepEqual(applied.map(row => [row.version, row.name]), [
      ...Array.from({ length: 14 }, (_, index) => [index + 1, BASE_MIGRATIONS[index].name]),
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
    // The scaffold rows the database already carried are byte-identical: migration 15 added tables only.
    const items = database.connection.prepare('SELECT id, status FROM work_items ORDER BY id').all() as
      Array<{ id: string; status: string }>;
    assert.deepEqual(items, [{ id: ID.item, status: 'queued' }]);
    // A workspace mapping behaves on the upgraded schema: the naming CHECK holds for ready rows, the hulane
    // id CHECK holds, the partial unique index allows one active row and its removed successor, and the
    // depended-on project/work item are delete-protected while the row exists.
    database.connection.prepare(`
      INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root,
        worktree_path, branch, base_sha, head_sha, state, dirty, created_at, updated_at)
      VALUES (?, ?, ?, 'REQ-951', '/tmp/cmdb', '/tmp/cmdb/.hulane/worktrees/REQ-951', 'hulane/req-951',
        ?, ?, 'ready', 0, ?, ?)
    `).run(ID.workspace, ID.project, ID.item, 'a'.repeat(40), 'b'.repeat(40), NOW, NOW);
    // A ready row without the naming would claim a workspace it cannot name: refused by the CHECK.
    assert.throws(() => database.connection.prepare(`
      INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root,
        state, dirty, created_at, updated_at)
      VALUES (?, ?, ?, 'REQ-951', '/tmp/cmdb', 'ready', 0, ?, ?)
    `).run('d0d0d0d0-0000-4000-8000-000000000007', ID.project, ID.item, NOW, NOW), /CHECK constraint/);
    // A second active row for the same work item is refused by the partial unique index…
    assert.throws(() => database.connection.prepare(`
      INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root,
        state, dirty, created_at, updated_at)
      VALUES (?, ?, ?, 'REQ-951', '/tmp/cmdb', 'preparing', 0, ?, ?)
    `).run('d0d0d0d0-0000-4000-8000-000000000008', ID.project, ID.item, NOW, NOW), /UNIQUE constraint/);
    // …and the state enum is closed: no bystander state sneaks in.
    assert.throws(() => database.connection.prepare(`
      INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root,
        state, dirty, created_at, updated_at)
      VALUES (?, ?, 'd0d0d0d0-0000-4000-8000-000000000009', 'REQ-951', '/tmp/cmdb', 'paused', 0, ?, ?)
    `).run('d0d0d0d0-0000-4000-8000-000000000009', ID.project, NOW, NOW), /CHECK constraint/);
    // The removal frees the work item: a removed row coexists with a fresh active one.
    database.connection.prepare('UPDATE work_item_workspaces SET state = ? WHERE id = ?')
      .run('removed', ID.workspace);
    database.connection.prepare(`
      INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root,
        state, dirty, created_at, updated_at)
      VALUES (?, ?, ?, 'REQ-951', '/tmp/cmdb', 'preparing', 0, ?, ?)
    `).run('d0d0d0d0-0000-4000-8000-000000000010', ID.project, ID.item, NOW, NOW);
    // The audit table takes a well-formed event and refuses an unknown action.
    database.connection.prepare(`
      INSERT INTO work_item_workspace_events(id, workspace_id, actor, action, detail_json, created_at)
      VALUES (?, ?, 'worker', 'prepare_started', '{}', ?)
    `).run(ID.event, ID.workspace, NOW);
    assert.throws(() => database.connection.prepare(`
      INSERT INTO work_item_workspace_events(id, workspace_id, actor, action, detail_json, created_at)
      VALUES (?, ?, 'worker', 'retried', '{}', ?)
    `).run('d0d0d0d0-0000-4000-8000-000000000011', ID.workspace, NOW), /CHECK constraint/);
    // RESTRICT, not CASCADE: a work item with workspace rows is not deletable.
    assert.throws(() => database.connection.prepare('DELETE FROM work_items WHERE id = ?').run(ID.item),
      /FOREIGN KEY constraint/);
    // The schema the upgrade leaves behind is the schema the Workbench requires.
    verifySchema(database.connection);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});
