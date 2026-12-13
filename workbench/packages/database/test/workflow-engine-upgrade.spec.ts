import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import { BASE_MIGRATIONS, WorkbenchDatabase, applyMigrations, verifySchema } from '../src/index.ts';

const NOW = '2026-12-03T00:00:00.000Z';
// Fixed 36-char ids, so the seeded scaffold rows are nameable from both connections.
const ID = {
  project: 'c0c0c0c0-0000-4000-8000-000000000001',
  requirement: 'c0c0c0c0-0000-4000-8000-000000000002',
  version: 'c0c0c0c0-0000-4000-8000-000000000003',
  item: 'c0c0c0c0-0000-4000-8000-000000000004',
  definition: 'c0c0c0c0-0000-4000-8000-000000000005',
  run: 'c0c0c0c0-0000-4000-8000-000000000006',
};
const SCHEMA_JSON = JSON.stringify({ steps: [{ key: 'intake', kind: 'intake' }, { key: 'design', kind: 'design' }] });
const SCHEMA_SHA = 'a'.repeat(64);

const columnsOf = (database: Sqlite.Database, table: string): Array<{ name: string }> =>
  database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;

test('a version-10 database gains the engine columns on the next start: its scaffold rows take the defaults, both ALTERed tables accept engine rows, and the schema verifies', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-wf-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  // A database as the release before the engine left it: ten migrations and the workflow scaffold in use —
  // a definition, a run and its two steps, none of the engine columns existing yet.
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 10));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 10);
    const runColumns = columnsOf(old, 'workflow_runs').map(column => column.name);
    const stepColumns = columnsOf(old, 'workflow_steps').map(column => column.name);
    assert.ok(!runColumns.includes('frozen_json') && !runColumns.includes('frozen_sha256'), 'the old database already has the frozen columns');
    assert.ok(!stepColumns.includes('depends_on_json'), 'the old database already has the DAG column');
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.project, 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
    old.prepare(`INSERT INTO requirements(id,requirement_key,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run(ID.requirement, 'REQ-901', '资产扩容', NOW, NOW);
    old.prepare(`INSERT INTO requirement_versions(id,requirement_id,version,content_json,content_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.version, ID.requirement, 1, JSON.stringify({ title: '资产扩容' }), 'b'.repeat(64), NOW);
    old.prepare(`INSERT INTO work_items(id,project_id,requirement_version_id,external_key,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.item, ID.project, ID.version, 'req-901', NOW, NOW);
    old.prepare(`INSERT INTO workflow_definitions(id,name,version,schema_json,schema_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.definition, 'hulane-dev', 1, SCHEMA_JSON, SCHEMA_SHA, NOW);
    old.prepare(`INSERT INTO workflow_runs(id,definition_id,work_item_id,started_at,created_at) VALUES (?,?,?,?,?)`)
      .run(ID.run, ID.definition, ID.item, NOW, NOW);
    old.prepare(`INSERT INTO workflow_steps(id,run_id,step_key,kind,status,started_at) VALUES (?,?,?,?,?,?)`)
      .run('c0c0c0c0-0000-4000-8000-000000000007', ID.run, 'intake', 'intake', 'succeeded', NOW);
    old.prepare(`INSERT INTO workflow_steps(id,run_id,step_key,kind) VALUES (?,?,?,?)`)
      .run('c0c0c0c0-0000-4000-8000-000000000008', ID.run, 'design', 'design');
  } finally { old.close(); }
  // The next start of the Workbench: the constructor applies the missing migration and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    // The engine's migration, the event-stream rebuild, the approval center, the cross-project DAG and the
    // workspace mapping land, exactly once each, and the file's version says 15.
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string }>;
    assert.deepEqual(applied.map(row => [row.version, row.name]), [
      ...Array.from({ length: 10 }, (_, index) => [index + 1, BASE_MIGRATIONS[index].name]),
      [11, 'workflow_engine'],
      [12, 'execution_event_streams'],
      [13, 'approval_center'],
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
    // Migrations 13–15 land with it: 1–12 keep their bytes, the file's version says 15.
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
    assert.equal(applyMigrations(database.connection), BASE_MIGRATIONS.length);
    // The run gains its frozen-definition columns; the steps gain the DAG, the timeout, the output and the skip reason.
    const runColumns = columnsOf(database.connection, 'workflow_runs').map(column => column.name);
    const stepColumns = columnsOf(database.connection, 'workflow_steps').map(column => column.name);
    for (const column of ['frozen_json', 'frozen_sha256']) assert.ok(runColumns.includes(column), column);
    for (const column of ['depends_on_json', 'timeout_ms', 'output_json', 'error', 'skip_reason']) {
      assert.ok(stepColumns.includes(column), column);
    }
    // The scaffold rows the database already carried read the engine's defaults: the DAG column is an empty
    // dependency list, and the frozen definition is still nothing, exactly as the engine treats an unfrozen run.
    const step = database.connection.prepare(
      'SELECT depends_on_json, timeout_ms, output_json, error, skip_reason FROM workflow_steps WHERE step_key = ?')
      .get('design') as { depends_on_json: string; timeout_ms: number | null; output_json: string | null; error: string | null; skip_reason: string | null };
    assert.deepEqual(step, { depends_on_json: '[]', timeout_ms: null, output_json: null, error: null, skip_reason: null });
    const run = database.connection.prepare('SELECT frozen_json, frozen_sha256 FROM workflow_runs WHERE id = ?')
      .get(ID.run) as { frozen_json: string | null; frozen_sha256: string | null };
    assert.deepEqual(run, { frozen_json: null, frozen_sha256: null });
    // A run of the upgraded schema freezes its definition bytes, and a step carries its DAG through the new columns.
    const runId = 'c0c0c0c0-0000-4000-8000-000000000009';
    database.connection.prepare(`INSERT INTO workflow_runs(id,definition_id,work_item_id,status,frozen_json,frozen_sha256,started_at,created_at)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(runId, ID.definition, ID.item, 'running', SCHEMA_JSON, SCHEMA_SHA, NOW, NOW);
    database.connection.prepare(`INSERT INTO workflow_steps(id,run_id,step_key,kind,depends_on_json,timeout_ms) VALUES (?,?,?,?,?,?)`)
      .run('c0c0c0c0-0000-4000-8000-000000000010', runId, 'design', 'design', JSON.stringify(['intake']), 60000);
    const frozen = database.connection.prepare('SELECT frozen_json, frozen_sha256 FROM workflow_runs WHERE id = ?').get(runId) as
      { frozen_json: string; frozen_sha256: string };
    const dag = database.connection.prepare('SELECT depends_on_json, timeout_ms FROM workflow_steps WHERE id = ?')
      .get('c0c0c0c0-0000-4000-8000-000000000010') as { depends_on_json: string; timeout_ms: number };
    assert.deepEqual([frozen.frozen_json, frozen.frozen_sha256, dag.depends_on_json, dag.timeout_ms], [SCHEMA_JSON, SCHEMA_SHA, '["intake"]', 60000]);
    // The CHECK the columns came with holds: a frozen run carries JSON bytes or nothing, never prose.
    assert.throws(() => database.connection.prepare(
      'UPDATE workflow_runs SET frozen_json = ? WHERE id = ?').run('not json', runId), /CHECK constraint/);
    // The schema the upgrade leaves behind is the schema the Workbench requires.
    verifySchema(database.connection);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});
