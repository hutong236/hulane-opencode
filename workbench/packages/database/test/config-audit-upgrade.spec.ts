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
 * are no historical rows to keep byte-identical. REQ-51 (migration 24) retires the immutability in both
 * directions: the v22 prefix library pins the old world — the triggers built verbatim from the first
 * moment refusing UPDATE and DELETE — while the full library asserts the triggers gone, the direct writes
 * landing, the append path still working and the purge as the one sanctioned remover.
 */

const NOW = '2026-12-10T00:00:00.000Z';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const NO_UPDATE_SQL = `CREATE TRIGGER config_write_events_no_update\nBEFORE UPDATE ON config_write_events\nBEGIN\n  SELECT RAISE(ABORT, 'config_write_events rows are immutable');\nEND`;
const NO_DELETE_SQL = `CREATE TRIGGER config_write_events_no_delete\nBEFORE DELETE ON config_write_events\nBEGIN\n  SELECT RAISE(ABORT, 'config_write_events rows are immutable');\nEND`;

test('a version-21 database gains the config write audit table on the next start: structure complete, the triggers gone after v24, the append and the purge working, and the schema verifies', () => {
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
  // The next start of the Workbench: the constructor applies migrations 22 through 24 and verifies the schema.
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
    // ② REQ-51: migration 24 dropped the immutability triggers — neither trigger name survives (the old
    // world, the triggers built verbatim from the first moment refusing UPDATE and DELETE, is pinned on
    // the v22 prefix library in the next test).
    const triggers = (database.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>)
      .map(row => row.name);
    for (const trigger of ['config_write_events_no_update', 'config_write_events_no_delete',
      'workflow_publish_events_no_update', 'workflow_publish_events_no_delete']) {
      assert.ok(!triggers.includes(trigger), `${trigger} should be gone after v24`);
    }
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
    // ④ REQ-51: the rows that landed are writable and deletable — the triggers are gone, a direct UPDATE
    // and DELETE both land on each of them, the repository's append keeps working beside the delete
    // channel (the repository still exposes no UPDATE path of its own), and the project-scope purge is
    // the one sanctioned remover: it takes exactly the `scope = 'project'` rows before the cutoff and
    // leaves the `global` row alone.
    for (const id of [refusedId, succeededId]) {
      assert.equal(database.connection.prepare(
        'UPDATE config_write_events SET actor = ? WHERE id = ?').run('mallory', id).changes, 1);
    }
    assert.equal(database.connection.prepare(
      'DELETE FROM config_write_events WHERE id = ?').run(refusedId).changes, 1);
    const appended = database.configAudit.append({
      scope: 'project', operation: 'save', result: 'succeeded', contentSha256: sha256('fresh'),
      backupFile: null, actor: 'web',
    });
    assert.equal(database.connection.prepare(
      'DELETE FROM config_write_events WHERE id = ?').run(appended.id).changes, 1);
    assert.equal(database.configAudit.purgeProjectBefore('2027-01-01T00:00:00.000Z'), 1);
    assert.equal((database.connection.prepare(
      "SELECT COUNT(*) AS n FROM config_write_events").get() as { n: number }).n, 1,
      'only the global row survives the purge');
    assert.equal((database.connection.prepare(
      "SELECT COUNT(*) AS n FROM config_write_events WHERE scope = 'global'").get() as { n: number }).n, 1);
    // ⑤ The reads answer: the trail comes back oldest first with every field, and the project-dimension
    // selector narrows to the project scope — after the purge the whole trail is the one global row,
    // and the project dimension reads empty.
    assert.deepEqual(database.configAudit.eventsOf().map(row => row.id),
      ['a1a1a1a1-0000-4000-8000-000000000003']);
    assert.deepEqual(database.configAudit.eventsOf('c0c0c0c0-0000-4000-8000-000000000001').map(row => row.result),
      []);
    // ⑥ The schema the upgrade leaves behind is the schema the Workbench requires.
    verifySchema(database.connection);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a version-22 database still holds the immutability triggers built verbatim from the first moment: UPDATE and DELETE abort (the old world REQ-51 retired)', () => {
  // The prefix library as the release after REQ-41 left it: twenty-two migrations in use — the audit
  // table has its two triggers, built verbatim from the first moment. Migration 24 (REQ-51) is what
  // removes them, so the old world is pinned here, on the slice(0, 22) library.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-config-audit-v22-'));
  const file = join(dir, 'workbench.sqlite');
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 22));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 22);
    const refusedId = 'a1a1a1a1-0000-4000-8000-000000000001';
    old.prepare(`
      INSERT INTO config_write_events(id, scope, operation, result, reason, content_sha256, backup_file, actor, created_at)
      VALUES (?, 'project', 'save', 'refused', 'baseline_conflict', ?, null, 'alice', ?)
    `).run(refusedId, 'b'.repeat(64), NOW);
    // The acceptance red line of migration 22: both triggers exist from the first moment, their stored
    // bytes are the migration text verbatim, and a row refuses UPDATE and DELETE.
    const objects = old.prepare(`
      SELECT type, name, sql FROM sqlite_master
      WHERE name IN ('config_write_events_no_update', 'config_write_events_no_delete', 'ix_config_write_events_scope')
      ORDER BY name
    `).all();
    assert.deepEqual(objects, [
      { type: 'trigger', name: 'config_write_events_no_delete', sql: NO_DELETE_SQL },
      { type: 'trigger', name: 'config_write_events_no_update', sql: NO_UPDATE_SQL },
      { type: 'index', name: 'ix_config_write_events_scope', sql: 'CREATE INDEX ix_config_write_events_scope ON config_write_events(scope, created_at)' },
    ]);
    assert.throws(() => old.prepare(
      'UPDATE config_write_events SET actor = ? WHERE id = ?').run('mallory', refusedId),
      /config_write_events rows are immutable/);
    assert.throws(() => old.prepare(
      'DELETE FROM config_write_events WHERE id = ?').run(refusedId),
      /config_write_events rows are immutable/);
  } finally { old.close(); rmSync(dir, { recursive: true, force: true }); }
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
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
    verifySchema(database.connection);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});
