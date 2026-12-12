import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import { BASE_MIGRATIONS, WorkbenchDatabase, applyMigrations, verifySchema } from '../src/index.ts';

/**
 * The migration-22 upgrade of REQ-41 (docs/06 U6 closure, Issue #161): a version-21 database gains the
 * `config_write_events` audit table purely additively — no ALTER, no rebuild, no backfill — with the
 * immutability triggers built alongside it. Unlike the migration-21 rebuild the table is new, so there
 * are no historical rows to keep byte-identical; the acceptance red line is instead that the triggers
 * exist verbatim from the first moment and refuse UPDATE and DELETE on every row that ever lands.
 */

const NOW = '2026-12-10T00:00:00.000Z';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const NO_UPDATE_SQL = `CREATE TRIGGER config_write_events_no_update\nBEFORE UPDATE ON config_write_events\nBEGIN\n  SELECT RAISE(ABORT, 'config_write_events rows are immutable');\nEND`;
const NO_DELETE_SQL = `CREATE TRIGGER config_write_events_no_delete\nBEFORE DELETE ON config_write_events\nBEGIN\n  SELECT RAISE(ABORT, 'config_write_events rows are immutable');\nEND`;

test('a version-21 database gains the config write audit table on the next start: structure complete, immutability holds from the first row, and the schema verifies', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-config-audit-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  // A database as the release before REQ-41 left it: twenty-one migrations in use and no audit table.
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 21));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 21);
    const tableNames = (old.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map(row => row.name);
    assert.ok(!tableNames.includes('config_write_events'), 'the old database already has the audit table');
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run('c0c0c0c0-0000-4000-8000-000000000001', 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
  } finally { old.close(); }
  // The next start of the Workbench: the constructor applies migrations 22 and 23 and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as
      Array<{ version: number; name: string }>;
    assert.deepEqual(applied.at(-3), { version: 21, name: 'workflow_publish_draft_deleted' });
    assert.deepEqual(applied.at(-2), { version: 22, name: 'config_write_audit' });
    // REQ-49: v23 需求域可删迁移落库,钉扎顺延一位。
    assert.deepEqual(applied.at(-1), { version: 23, name: 'requirement_domain_deletable' });
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 23); // REQ-49
    assert.equal(applyMigrations(database.connection), BASE_MIGRATIONS.length);
    // ① The table exists under its approved name and EXPECTED_TABLES now requires it.
    const tables = (database.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map(row => row.name);
    assert.ok(tables.includes('config_write_events'), 'config_write_events');
    assert.ok(BASE_MIGRATIONS.map(migration => migration.name).includes('config_write_audit'));
    const columns = (database.connection.prepare('PRAGMA table_info(config_write_events)').all() as
      Array<{ name: string }>).map(column => column.name);
    assert.deepEqual(columns, [
      'id', 'scope', 'operation', 'result', 'reason', 'content_sha256', 'backup_file', 'actor', 'created_at',
    ]);
    // ② The acceptance red line: both immutability triggers exist from the first moment, their stored
    // bytes are the migration text verbatim, and a row refuses UPDATE and DELETE.
    const objects = database.connection.prepare(`
      SELECT type, name, sql FROM sqlite_master
      WHERE name IN ('config_write_events_no_update', 'config_write_events_no_delete', 'ix_config_write_events_scope')
      ORDER BY name
    `).all();
    assert.deepEqual(objects, [
      { type: 'trigger', name: 'config_write_events_no_delete', sql: NO_DELETE_SQL },
      { type: 'trigger', name: 'config_write_events_no_update', sql: NO_UPDATE_SQL },
      { type: 'index', name: 'ix_config_write_events_scope', sql: 'CREATE INDEX ix_config_write_events_scope ON config_write_events(scope, created_at)' },
    ]);
    // ③ The row shape the engines write is legal: the refused shape carries its fixed reason, the
    // succeeded shape carries none, and both scopes the enum reserves insert.
    const insert = database.connection.prepare(`
      INSERT INTO config_write_events(id, scope, operation, result, reason, content_sha256, backup_file, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const refusedId = 'a1a1a1a1-0000-4000-8000-000000000001';
    insert.run(refusedId, 'project', 'save', 'refused', 'baseline_conflict', 'b'.repeat(64), null, 'alice', NOW);
    const succeededId = 'a1a1a1a1-0000-4000-8000-000000000002';
    insert.run(succeededId, 'project', 'restore', 'succeeded', null, sha256('restored-bytes'), null, 'web', NOW);
    insert.run('a1a1a1a1-0000-4000-8000-000000000003', 'global', 'save', 'succeeded', null, 'c'.repeat(64), null, 'bob', NOW);
    assert.throws(() => insert.run(
      'a1a1a1a1-0000-4000-8000-000000000004', 'workspace', 'save', 'succeeded', null, 'd'.repeat(64), null, 'bob', NOW,
    ), /CHECK constraint/, 'an unknown scope is refused by the CHECK');
    assert.throws(() => insert.run(
      'a1a1a1a1-0000-4000-8000-000000000004', 'project', 'truncate', 'succeeded', null, 'd'.repeat(64), null, 'bob', NOW,
    ), /CHECK constraint/, 'an unknown operation is refused by the CHECK');
    assert.throws(() => insert.run(
      'a1a1a1a1-0000-4000-8000-000000000004', 'project', 'save', 'aborted', null, 'd'.repeat(64), null, 'bob', NOW,
    ), /CHECK constraint/, 'an unknown result is refused by the CHECK');
    assert.throws(() => insert.run(
      'a1a1a1a1-0000-4000-8000-000000000004', 'project', 'save', 'refused', null, 'd'.repeat(64), null, 'bob', NOW,
    ), /CHECK constraint/, 'a refusal without its reason is refused by the CHECK');
    assert.throws(() => insert.run(
      'a1a1a1a1-0000-4000-8000-000000000004', 'project', 'save', 'succeeded', 'baseline_conflict', 'd'.repeat(64), null, 'bob', NOW,
    ), /CHECK constraint/, 'a success carrying a reason is refused by the CHECK');
    assert.throws(() => insert.run(
      'a1a1a1a1-0000-4000-8000-000000000004', 'project', 'save', 'succeeded', null, 'd'.repeat(64), null, '', NOW,
    ), /CHECK constraint/, 'an empty actor is refused by the CHECK');
    assert.throws(() => insert.run(
      'a1a1a1a1-0000-4000-8000-000000000004', 'project', 'save', 'succeeded', null, 'd'.repeat(64), null, 'x'.repeat(101), NOW,
    ), /CHECK constraint/, 'a 101-character actor is refused by the CHECK');
    assert.throws(() => insert.run(
      'not-a-uuid', 'project', 'save', 'succeeded', null, 'd'.repeat(64), null, 'bob', NOW,
    ), /CHECK constraint/, 'an id that is not 36 characters is refused by the CHECK');
    // ④ The immutability covers the rows that landed: UPDATE and DELETE abort on each of them, and the
    // repository domain appends beside the raw rows only to find its own row frozen too.
    for (const id of [refusedId, succeededId]) {
      assert.throws(() => database.connection.prepare(
        'UPDATE config_write_events SET actor = ? WHERE id = ?').run('mallory', id),
        /config_write_events rows are immutable/);
      assert.throws(() => database.connection.prepare(
        'DELETE FROM config_write_events WHERE id = ?').run(id),
        /config_write_events rows are immutable/);
    }
    const appended = database.configAudit.append({
      scope: 'project', operation: 'save', result: 'succeeded', contentSha256: sha256('fresh'),
      backupFile: null, actor: 'web',
    });
    assert.throws(() => database.connection.prepare(
      'DELETE FROM config_write_events WHERE id = ?').run(appended.id),
      /config_write_events rows are immutable/);
    // ⑤ The reads answer: the trail comes back oldest first with every field, and the project-dimension
    // selector narrows to the project scope.
    assert.deepEqual(database.configAudit.eventsOf().map(row => row.id),
      [refusedId, succeededId, 'a1a1a1a1-0000-4000-8000-000000000003', appended.id]);
    assert.deepEqual(database.configAudit.eventsOf('c0c0c0c0-0000-4000-8000-000000000001').map(row => row.result),
      ['refused', 'succeeded', 'succeeded']);
    // ⑥ The schema the upgrade leaves behind is the schema the Workbench requires.
    verifySchema(database.connection);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a failing migration-22 script rolls back with zero residue and a corrected retry lands', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-config-audit-rollback-'));
  const file = join(dir, 'workbench.sqlite');
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 21));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 21);
  } finally { old.close(); }
  // The same single BEGIN IMMEDIATE that carries every upgrade carries the rollback: a broken migration-22
  // script leaves the database at version 21 with no trace of the attempt (the failed-migration precedent).
  const broken = new Sqlite(file);
  try {
    assert.throws(() => applyMigrations(broken, [
      ...BASE_MIGRATIONS.slice(0, 21),
      {
        version: 22, name: 'config_write_audit',
        sql: 'CREATE TABLE config_write_events (id TEXT PRIMARY KEY NOT NULL); INSERT INTO no_such_table VALUES (1);',
      },
    ]));
    assert.equal(Number(broken.pragma('user_version', { simple: true })), 21);
    assert.equal((broken.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n, 21);
    assert.equal((broken.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'config_write_events'").get() as { n: number }).n, 0);
  } finally { broken.close(); }
  // The corrected retry lands cleanly on the very same database file.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 23); // REQ-49
    verifySchema(database.connection);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});
