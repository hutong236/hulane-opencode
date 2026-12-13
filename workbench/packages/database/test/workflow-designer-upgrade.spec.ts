import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import { BASE_MIGRATIONS, WorkbenchDatabase, applyMigrations, verifySchema } from '../src/index.ts';

/**
 * The workflow-designer upgrades, mirroring the workflow-engine-upgrade precedent: the migration-20 upgrade
 * of REQ-31 (WB-027 CP1 — a version-19 database gains the three designer tables purely additively) and the
 * migration-21 upgrade of REQ-40 (Issue #160 — a version-20 database's publish-event table is rebuilt in
 * place-name with the widened `draft_deleted` action enum, the history keeps its bytes, and the two
 * immutability triggers live again on the rebuilt table). REQ-51 (migration 24) retires that immutability
 * in both directions: the v21 prefix library pins the old world — the triggers the rebuild recreated
 * verbatim refusing UPDATE and DELETE — while the full library asserts the triggers gone, the history
 * bytes unchanged and a direct DELETE landing.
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
  // The next start of the Workbench: the constructor applies migrations 20 and 21 and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as
      Array<{ version: number; name: string }>;
    assert.deepEqual(applied.at(-5), { version: 20, name: 'workflow_designer' });
    assert.deepEqual(applied.at(-4), { version: 21, name: 'workflow_publish_draft_deleted' });
    assert.deepEqual(applied.at(-3), { version: 22, name: 'config_write_audit' });
    // REQ-49: v23 需求域可删迁移落库,钉扎顺延一位。
    assert.deepEqual(applied.at(-2), { version: 23, name: 'requirement_domain_deletable' });
    // REQ-51: v24 审计表可删——发布/配置审计触发器 DROP,钉扎再顺延一位。
    assert.deepEqual(applied.at(-1), { version: 24, name: 'audit_tables_deletable' });
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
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

test('a version-20 database rebuilds the event table for draft_deleted: history bytes keep, immutability triggers hold again, the widened enum accepts old and new actions, and the schema verifies', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-designer-events-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  const NOW = '2026-12-10T00:00:00.000Z';
  const OLD_ACTIONS = ['draft_saved', 'published', 'rolled_back', 'imported', 'exported'] as const;
  const eventId = (n: number): string => `e1e1e1e1-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
  const eventIdOf = (action: (typeof OLD_ACTIONS)[number]): string => eventId(OLD_ACTIONS.indexOf(action) + 1);
  // A database as the release before REQ-40 left it: twenty migrations in use — one project, one draft
  // bound to it, and the whole audit chain of the draft covering every one of the five old actions.
  const old = new Sqlite(file);
  let history: Array<{ id: string; name: string; action: string; detail_json: string; actor: string; created_at: string }>;
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 20));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 20);
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run('c0c0c0c0-0000-4000-8000-000000000001', 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
    old.prepare(`
      INSERT INTO workflow_drafts(id, name, project_id, document_json, revision, actor, created_at, updated_at)
      VALUES (?, ?, ?, ?, 3, ?, ?, ?)
    `).run('d0d0d0d0-0000-4000-8000-000000000001', 'audit-flow', 'c0c0c0c0-0000-4000-8000-000000000001',
      JSON.stringify({ steps: [] }), 'alice', NOW, NOW);
    const insert = old.prepare(`
      INSERT INTO workflow_publish_events(id, name, action, detail_json, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const [index, action] of OLD_ACTIONS.entries()) {
      insert.run(eventId(index + 1), 'audit-flow', action,
        JSON.stringify({ draft_id: 'd0d0d0d0-0000-4000-8000-000000000001', step: index }), 'alice', NOW);
    }
    history = old.prepare(`
      SELECT id, name, action, detail_json, actor, created_at FROM workflow_publish_events ORDER BY created_at, rowid
    `).all() as Array<{ id: string; name: string; action: string; detail_json: string; actor: string; created_at: string }>;
    assert.equal(history.length, 5);
  } finally { old.close(); }
  // The next start of the Workbench: the constructor applies migrations 21 through 24 and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as
      Array<{ version: number; name: string }>;
    assert.deepEqual(applied.at(-4), { version: 21, name: 'workflow_publish_draft_deleted' });
    assert.deepEqual(applied.at(-3), { version: 22, name: 'config_write_audit' });
    // REQ-49: v23 需求域可删迁移落库,钉扎顺延一位。
    assert.deepEqual(applied.at(-2), { version: 23, name: 'requirement_domain_deletable' });
    // REQ-51: v24 审计表可删——发布/配置审计触发器 DROP,钉扎再顺延一位。
    assert.deepEqual(applied.at(-1), { version: 24, name: 'audit_tables_deletable' });
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
    assert.equal(applyMigrations(database.connection), BASE_MIGRATIONS.length);
    // ① The rebuild is a column-for-column copy: every historical event row reads exactly the bytes it
    // carried before, and nothing else in the designer domain moved with it.
    const rebuilt = database.connection.prepare(`
      SELECT id, name, action, detail_json, actor, created_at FROM workflow_publish_events ORDER BY created_at, rowid
    `).all();
    assert.deepEqual(rebuilt, history);
    const draft = database.connection.prepare(
      'SELECT id, name, project_id, revision, actor FROM workflow_drafts WHERE id = ?')
      .get('d0d0d0d0-0000-4000-8000-000000000001');
    assert.deepEqual(draft, {
      id: 'd0d0d0d0-0000-4000-8000-000000000001', name: 'audit-flow',
      project_id: 'c0c0c0c0-0000-4000-8000-000000000001', revision: 3, actor: 'alice',
    });
    // ② REQ-51: migration 24 dropped the immutability triggers, so neither trigger name survives and a
    // direct UPDATE and DELETE on a history row both land (the old world — the triggers the rebuild had
    // recreated verbatim refusing both — is pinned on the v21 prefix library in the next test). History
    // rows keep their bytes through all of it: no ALTER, no rebuild, no backfill.
    const triggers = (database.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>)
      .map(row => row.name);
    for (const trigger of ['workflow_publish_events_no_update', 'workflow_publish_events_no_delete',
      'config_write_events_no_update', 'config_write_events_no_delete']) {
      assert.ok(!triggers.includes(trigger), `${trigger} should be gone after v24`);
    }
    assert.equal(database.connection.prepare(
      'UPDATE workflow_publish_events SET actor = ? WHERE id = ?').run('mallory', eventIdOf('published')).changes, 1);
    assert.equal(database.connection.prepare(
      'DELETE FROM workflow_publish_events WHERE id = ?').run(eventIdOf('exported')).changes, 1);
    // ③ The widened enum accepts 'draft_deleted' and every one of the five old values keeps inserting;
    // the new rows are deletable too — the append path keeps working beside the delete channel.
    const insert = database.connection.prepare(`
      INSERT INTO workflow_publish_events(id, name, action, detail_json, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `);
    insert.run(eventId(6), 'audit-flow', 'draft_deleted',
      JSON.stringify({ draft_id: 'd0d0d0d0-0000-4000-8000-000000000001', revision: 3, project_id: null }), 'bob', NOW);
    for (const [index, action] of OLD_ACTIONS.entries()) {
      insert.run(eventId(index + 7), 'audit-flow', action, '{}', 'bob', NOW);
    }
    assert.equal((database.connection.prepare('SELECT COUNT(*) AS n FROM workflow_publish_events').get() as { n: number }).n, 10);
    assert.equal(database.connection.prepare(
      'DELETE FROM workflow_publish_events WHERE id = ?').run(eventId(6)).changes, 1);
    // The repository domain keeps reading the rebuilt table beside the audit — after the two deletions
    // above the trail is the four remaining history rows, the draft_deleted row having proven deletable,
    // then the five fresh rows.
    assert.equal(database.workflowDesigner.drafts().length, 1);
    assert.deepEqual(database.workflowDesigner.eventsOf('audit-flow').map(row => row.action), [
      ...OLD_ACTIONS.slice(0, 4), ...OLD_ACTIONS,
    ]);
    // ④ The schema the upgrade leaves behind is the schema the Workbench requires.
    verifySchema(database.connection);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a version-21 database still holds the immutability triggers the rebuild recreated verbatim: UPDATE and DELETE abort (the old world REQ-51 retired)', () => {
  // The prefix library as the release after REQ-40 left it: twenty-one migrations in use — the rebuild
  // has happened, and its acceptance red line was that the two triggers came back verbatim. Migration 24
  // (REQ-51) is what removes them, so the old world is pinned here, on the slice(0, 21) library.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-designer-events-v21-'));
  const file = join(dir, 'workbench.sqlite');
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 21));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 21);
    old.prepare(`
      INSERT INTO workflow_publish_events(id, name, action, detail_json, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `).run('e1e1e1e1-0000-4000-8000-000000000001', 'audit-flow', 'published',
      JSON.stringify({ draft_id: 'd0d0d0d0-0000-4000-8000-000000000001' }), 'alice', '2026-12-10T00:00:00.000Z');
    // The acceptance red line of the rebuild: DROP TABLE took the immutability triggers with the old table
    // and RENAME carries none, so both were recreated verbatim after the RENAME — the stored trigger bytes
    // are the migration-20 text, and a history row refuses UPDATE and DELETE exactly as before the rebuild.
    const objects = old.prepare(`
      SELECT type, name, sql FROM sqlite_master
      WHERE name IN ('workflow_publish_events_no_update', 'workflow_publish_events_no_delete', 'ix_workflow_publish_events_name')
      ORDER BY name
    `).all();
    assert.deepEqual(objects, [
      { type: 'index', name: 'ix_workflow_publish_events_name', sql: 'CREATE INDEX ix_workflow_publish_events_name ON workflow_publish_events(name, created_at)' },
      { type: 'trigger', name: 'workflow_publish_events_no_delete', sql: `CREATE TRIGGER workflow_publish_events_no_delete\nBEFORE DELETE ON workflow_publish_events\nBEGIN\n  SELECT RAISE(ABORT, 'workflow_publish_events rows are immutable');\nEND` },
      { type: 'trigger', name: 'workflow_publish_events_no_update', sql: `CREATE TRIGGER workflow_publish_events_no_update\nBEFORE UPDATE ON workflow_publish_events\nBEGIN\n  SELECT RAISE(ABORT, 'workflow_publish_events rows are immutable');\nEND` },
    ]);
    assert.throws(() => old.prepare(
      'UPDATE workflow_publish_events SET actor = ? WHERE id = ?').run('mallory', 'e1e1e1e1-0000-4000-8000-000000000001'),
      /workflow_publish_events rows are immutable/);
    assert.throws(() => old.prepare(
      'DELETE FROM workflow_publish_events WHERE id = ?').run('e1e1e1e1-0000-4000-8000-000000000001'),
      /workflow_publish_events rows are immutable/);
  } finally { old.close(); rmSync(dir, { recursive: true, force: true }); }
});
