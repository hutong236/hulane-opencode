import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import { BASE_MIGRATIONS, WorkbenchDatabase, applyMigrations, verifySchema } from '../src/index.ts';

/**
 * The migration-20 upgrade of REQ-31 (WB-027 CP1), mirroring the workflow-engine-upgrade precedent: a
 * version-19 database (the release before the designer) gains the three designer tables on the next start,
 * the pre-existing workflow rows keep their bytes, nothing is ALTERed or backfilled, and the schema the
 * upgrade leaves behind is the schema the Workbench requires.
 */

test('a version-19 database gains the designer tables on the next start: prior rows keep their bytes and the schema verifies', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-designer-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  // A database as the release before the designer left it: nineteen migrations and the workflow scaffold
  // in use — a definition, a run and one step, none of the designer tables existing yet.
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 19));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 19);
    const tableNames = (old.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map(row => row.name);
    for (const table of ['workflow_drafts', 'workflow_published', 'workflow_publish_events']) {
      assert.ok(!tableNames.includes(table), `the old database already has ${table}`);
    }
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run('c0c0c0c0-0000-4000-8000-000000000001', 'cmdb', 'CMDB', '/tmp/cmdb', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z');
    old.prepare(`INSERT INTO requirements(id,requirement_key,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run('c0c0c0c0-0000-4000-8000-000000000002', 'REQ-932', '既有运行', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z');
    old.prepare(`INSERT INTO requirement_versions(id,requirement_id,version,content_json,content_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run('c0c0c0c0-0000-4000-8000-000000000003', 'c0c0c0c0-0000-4000-8000-000000000002', 1,
        JSON.stringify({ title: '既有运行' }), 'b'.repeat(64), '2026-12-09T00:00:00.000Z');
    old.prepare(`INSERT INTO work_items(id,project_id,requirement_version_id,external_key,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run('c0c0c0c0-0000-4000-8000-000000000004', 'c0c0c0c0-0000-4000-8000-000000000001',
        'c0c0c0c0-0000-4000-8000-000000000003', 'req-932', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z');
    old.prepare(`INSERT INTO workflow_definitions(id,name,version,schema_json,schema_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run('c0c0c0c0-0000-4000-8000-000000000005', 'legacy-flow', 1,
        JSON.stringify({ steps: [{ key: 'intake', kind: 'intake' }] }), 'a'.repeat(64),
        '2026-12-09T00:00:00.000Z');
    old.prepare(`INSERT INTO workflow_runs(id,definition_id,work_item_id,frozen_json,frozen_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run('c0c0c0c0-0000-4000-8000-000000000006', 'c0c0c0c0-0000-4000-8000-000000000005',
        'c0c0c0c0-0000-4000-8000-000000000004',
        JSON.stringify({ steps: [{ key: 'intake', kind: 'intake' }] }), 'a'.repeat(64),
        '2026-12-09T00:00:00.000Z');
  } finally { old.close(); }
  // The next start of the Workbench: the constructor applies migration 20 and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as
      Array<{ version: number; name: string }>;
    assert.equal(applied.at(-1)!.version, 20);
    assert.equal(applied.at(-1)!.name, 'workflow_designer');
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 20);
    assert.equal(applyMigrations(database.connection), BASE_MIGRATIONS.length);
    // The three tables exist with their designer columns; the migration is purely additive — no ALTER, no
    // backfill — so the scaffold rows read exactly the bytes they carried before.
    const tables = (database.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map(row => row.name);
    for (const table of ['workflow_drafts', 'workflow_published', 'workflow_publish_events']) {
      assert.ok(tables.includes(table), table);
    }
    assert.deepEqual(
      (database.connection.prepare('PRAGMA table_info(workflow_published)').all() as
        Array<{ name: string }>).map(row => row.name),
      ['name', 'definition_id', 'published_at', 'actor'],
    );
    const definition = database.connection.prepare(
      'SELECT schema_json, schema_sha256 FROM workflow_definitions WHERE name = ?').get('legacy-flow') as
      { schema_json: string; schema_sha256: string };
    const run = database.connection.prepare(
      'SELECT frozen_json, frozen_sha256 FROM workflow_runs WHERE id = ?')
      .get('c0c0c0c0-0000-4000-8000-000000000006') as { frozen_json: string; frozen_sha256: string };
    assert.deepEqual([definition.schema_sha256, run.frozen_sha256], ['a'.repeat(64), 'a'.repeat(64)]);
    assert.deepEqual(JSON.parse(definition.schema_json), JSON.parse(run.frozen_json));
    // The empty designer tables answer immediately, and the engine domain keeps working beside them.
    assert.deepEqual(database.workflowDesigner.drafts(), []);
    assert.equal(database.workflowDesigner.publishedPointer('legacy-flow'), null);
    assert.equal(database.workflows.versionsOf('legacy-flow').length, 1);
    // The schema the upgrade leaves behind is the schema the Workbench requires.
    verifySchema(database.connection);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});
