import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import {
  BASE_MIGRATIONS, WorkbenchDatabase, WorkflowPublishedReferencedError, applyMigrations, verifySchema,
} from '../src/index.ts';

/**
 * REQ-51 (C4, Issue #183, Gate A approved): the audit/designer/session delete channels. Migration 24
 * drops the last two trigger pairs (`workflow_publish_events` / `config_write_events`), pinned both
 * ways — the v23 prefix library keeps the old world (triggers verbatim, UPDATE/DELETE abort), the full
 * library asserts them gone with the historical bytes unchanged and the direct writes landing. The three
 * sanctioned removers get their own suites: `ConfigAuditRepository.purgeProjectBefore` (project scope
 * only, `global` rows survive, the cutoff is honored, no tombstone row), `WorkflowDesignerRepository.
 * deletePublished` (three-table clear in one transaction, any referencing run — terminal included —
 * refuses with `run_reference`, sibling names untouched, unknown name false), and
 * `OpenCodeSessionRepository.forget` (the composite-key record delete; the held-server refusal lives at
 * the API layer, so here only the row face: found, not-found, idempotent).
 */

const NOW = '2026-12-13T00:00:00.000Z';
const SHA64 = 'c'.repeat(64);
const SIMPLE = { steps: [{ key: 'intake', kind: 'intake' }] };
const V24_TRIGGER_DROPS = [
  'workflow_publish_events_no_update', 'workflow_publish_events_no_delete',
  'config_write_events_no_update', 'config_write_events_no_delete',
];

const countOf = (database: WorkbenchDatabase, table: string): number =>
  (database.connection.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** The direct inserts the audit rows need (the repository append covers its own shape elsewhere). */
function insertAuditRow(
  database: { connection: Sqlite.Database }, id: string, scope: 'project' | 'global',
  operation: 'save' | 'restore', result: 'succeeded' | 'refused', createdAt: string,
): void {
  database.connection.prepare(`
    INSERT INTO config_write_events(id, scope, operation, result, reason, content_sha256, backup_file, actor, created_at)
    VALUES (?, ?, ?, ?, ?, ?, null, 'alice', ?)
  `).run(id, scope, operation, result, result === 'refused' ? 'baseline_conflict' : null, SHA64, createdAt);
}

test('a version-23 database still holds all four audit triggers: UPDATE and DELETE abort (the old world REQ-51 retires)', () => {
  // The prefix library as the release before REQ-51 left it: twenty-three migrations in use — every
  // audit row of both tables still frozen by its trigger pair.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-audit-del-v23-'));
  const file = join(dir, 'workbench.sqlite');
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 23));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 23);
    const insertEvent = old.prepare(`
      INSERT INTO workflow_publish_events(id, name, action, detail_json, actor, created_at)
      VALUES (?, 'audit-flow', 'published', '{}', 'alice', ?)
    `);
    insertEvent.run('b1b1b1b1-0000-4000-8000-000000000001', NOW);
    const insertAudit = old.prepare(`
      INSERT INTO config_write_events(id, scope, operation, result, reason, content_sha256, backup_file, actor, created_at)
      VALUES (?, 'project', 'save', 'refused', 'baseline_conflict', ?, null, 'alice', ?)
    `);
    insertAudit.run('b1b1b1b1-0000-4000-8000-000000000002', SHA64, NOW);
    // All four triggers exist, and both tables refuse UPDATE and DELETE on a real row each.
    const triggers = (old.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as
      Array<{ name: string }>).map(row => row.name);
    for (const trigger of V24_TRIGGER_DROPS) {
      assert.ok(triggers.includes(trigger), `${trigger} must exist at v23`);
    }
    assert.throws(() => old.prepare(
      'UPDATE workflow_publish_events SET actor = ? WHERE id = ?',
    ).run('mallory', 'b1b1b1b1-0000-4000-8000-000000000001'), /workflow_publish_events rows are immutable/);
    assert.throws(() => old.prepare(
      'DELETE FROM workflow_publish_events WHERE id = ?',
    ).run('b1b1b1b1-0000-4000-8000-000000000001'), /workflow_publish_events rows are immutable/);
    assert.throws(() => old.prepare(
      'UPDATE config_write_events SET actor = ? WHERE id = ?',
    ).run('mallory', 'b1b1b1b1-0000-4000-8000-000000000002'), /config_write_events rows are immutable/);
    assert.throws(() => old.prepare(
      'DELETE FROM config_write_events WHERE id = ?',
    ).run('b1b1b1b1-0000-4000-8000-000000000002'), /config_write_events rows are immutable/);
  } finally { old.close(); }
});

test('the upgrade to v24 removes exactly the four audit triggers, keeps every row byte-identical, and the direct writes land', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-audit-del-up-'));
  const file = join(dir, 'workbench.sqlite');
  // The v23 release database: one event row and one audit row, whose bytes must survive untouched.
  const old = new Sqlite(file);
  let eventsBefore: unknown[];
  let auditsBefore: unknown[];
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 23));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 23);
    old.prepare(`
      INSERT INTO workflow_publish_events(id, name, action, detail_json, actor, created_at)
      VALUES ('b2b2b2b2-0000-4000-8000-000000000001', 'audit-flow', 'published', '{"step":1}', 'alice', ?)
    `).run(NOW);
    insertAuditRow({ connection: old }, 'b2b2b2b2-0000-4000-8000-000000000002', 'project', 'save', 'refused', NOW);
    eventsBefore = old.prepare('SELECT * FROM workflow_publish_events ORDER BY rowid').all();
    auditsBefore = old.prepare('SELECT * FROM config_write_events ORDER BY rowid').all();
  } finally { old.close(); }
  // The next start of the Workbench: the constructor applies migration 24 and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as
      Array<{ version: number; name: string }>;
    assert.deepEqual(applied.at(-2), { version: 23, name: 'requirement_domain_deletable' });
    assert.deepEqual(applied.at(-1), { version: 24, name: 'audit_tables_deletable' }); // REQ-51
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
    assert.equal(applyMigrations(database.connection), BASE_MIGRATIONS.length);
    // All four triggers are gone; no other trigger was touched (the requirement-domain pairs v23 dropped
    // stay dropped, and nothing else ever had one — the database now holds zero triggers).
    const triggers = (database.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>)
      .map(row => row.name);
    for (const trigger of V24_TRIGGER_DROPS) {
      assert.ok(!triggers.includes(trigger), `${trigger} should be gone after v24`);
    }
    assert.deepEqual(triggers, []);
    // Historical rows keep their bytes: no ALTER, no rebuild, no backfill.
    assert.deepEqual(database.connection.prepare('SELECT * FROM workflow_publish_events ORDER BY rowid').all(),
      eventsBefore);
    assert.deepEqual(database.connection.prepare('SELECT * FROM config_write_events ORDER BY rowid').all(),
      auditsBefore);
    // Direct writes land now: UPDATE and DELETE on each table succeed with a changes count (the delete
    // channels are the only sanctioned removers; raw SQL here because the repository exposes no UPDATE).
    assert.equal(database.connection.prepare(
      'UPDATE workflow_publish_events SET actor = ? WHERE id = ?',
    ).run('mallory', 'b2b2b2b2-0000-4000-8000-000000000001').changes, 1);
    assert.equal(database.connection.prepare(
      'DELETE FROM workflow_publish_events WHERE id = ?',
    ).run('b2b2b2b2-0000-4000-8000-000000000001').changes, 1);
    assert.equal(database.connection.prepare(
      'UPDATE config_write_events SET actor = ? WHERE id = ?',
    ).run('mallory', 'b2b2b2b2-0000-4000-8000-000000000002').changes, 1);
    assert.equal(database.connection.prepare(
      'DELETE FROM config_write_events WHERE id = ?',
    ).run('b2b2b2b2-0000-4000-8000-000000000002').changes, 1);
    verifySchema(database.connection);
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('purgeProjectBefore removes exactly the project rows before the cutoff: global rows survive, the cutoff is honored, the append keeps working, no tombstone lands', () => {
  const { database, cleanup } = (() => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-audit-del-purge-'));
    const database = new WorkbenchDatabase({ dataDirectory: dir });
    return { database, cleanup: () => { database.close(); rmSync(dir, { recursive: true, force: true }); } };
  })();
  try {
    const audit = database.configAudit;
    // Three project rows across the cutoff, one global row before it. Rows inside the repo use distinct
    // instants so the `before` comparison is real.
    insertAuditRow(database, 'c1c1c1c1-0000-4000-8000-000000000001', 'project', 'save', 'refused', '2026-01-01T00:00:00.000Z');
    insertAuditRow(database, 'c1c1c1c1-0000-4000-8000-000000000002', 'project', 'restore', 'succeeded', '2026-06-01T00:00:00.000Z');
    insertAuditRow(database, 'c1c1c1c1-0000-4000-8000-000000000003', 'project', 'save', 'succeeded', '2026-12-01T00:00:00.000Z');
    insertAuditRow(database, 'c1c1c1c1-0000-4000-8000-000000000004', 'global', 'save', 'succeeded', '2026-01-01T00:00:00.000Z');
    const rowsBefore = database.connection.prepare('SELECT * FROM config_write_events ORDER BY id').all();
    // The purge takes exactly the two project rows before 2026-07 and answers their count; the global
    // row and the project row at 2026-12 survive.
    assert.equal(audit.purgeProjectBefore('2026-07-01T00:00:00.000Z'), 2);
    assert.deepEqual(audit.eventsOf().map(row => row.id), [
      'c1c1c1c1-0000-4000-8000-000000000004', 'c1c1c1c1-0000-4000-8000-000000000003',
    ]);
    assert.deepEqual(audit.eventsOf('any-selector-value-the-dimension-is-the-scope').map(row => row.id),
      ['c1c1c1c1-0000-4000-8000-000000000003']);
    assert.equal((database.connection.prepare(
      "SELECT COUNT(*) AS n FROM config_write_events WHERE scope = 'global'").get() as { n: number }).n, 1);
    // The purge itself wrote no tombstone row (方案 B): the table only lost rows — every surviving row
    // reads byte-identically to its pre-purge self, and nothing new landed.
    const rowsAfter = database.connection.prepare('SELECT * FROM config_write_events ORDER BY id').all();
    assert.deepEqual(rowsAfter, rowsBefore.filter((row) => {
      const record = row as { scope: string; created_at: string };
      return !(record.scope === 'project' && record.created_at < '2026-07-01T00:00:00.000Z');
    }));
    // An empty window answers 0 (the idempotent second ask of the route), and the append path keeps
    // working beside the delete channel.
    assert.equal(audit.purgeProjectBefore('2026-07-01T00:00:00.000Z'), 0);
    const appended = audit.append({
      scope: 'project', operation: 'save', result: 'succeeded', contentSha256: SHA64,
      backupFile: null, actor: 'web',
    });
    // The selector form stays project-dimension: the global row stays out of it, the appended row is in.
    assert.deepEqual(audit.eventsOf('anything').map(row => row.id), [
      'c1c1c1c1-0000-4000-8000-000000000003', appended.id,
    ]);
  } finally { cleanup(); }
});

/** One project + one requirement version + one work item, the run fixture's handover shape. */
function designerFixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  const project = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-951', content: {
      title: '审计删除', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    }, actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const itemId = randomUUID();
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, created_at, updated_at)
    VALUES (?, ?, ?, 'req-951-run-1', ?, ?)
  `).run(itemId, project.id, versionId, NOW, NOW);
  return { dir, database, itemId, dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('deletePublished clears events, pointer and every definition version in one transaction; an unknown name answers false', () => {
  const f = designerFixture('wb-audit-del-pub-');
  try {
    const designer = f.database.workflowDesigner;
    // Two versions of the target name (the delete takes every version), one sibling name, one draft.
    const first = designer.publish(designer.createDraft({ name: 'del-flow', source: 'blank', actor: 'alice', document: SIMPLE }).id, 'alice');
    // The second version carries different bytes, so the publish lands a new version instead of replaying v1.
    const secondDraft = designer.createDraft({
      name: 'del-flow', source: 'blank', actor: 'alice',
      document: { steps: [{ key: 'intake', kind: 'intake' }, { key: 'extra', kind: 'intake' }] },
    });
    const second = designer.publish(secondDraft.id, 'alice');
    const sibling = designer.publish(designer.createDraft({ name: 'keep-flow', source: 'blank', actor: 'alice', document: SIMPLE }).id, 'alice');
    assert.ok(second.definition.version > first.definition.version);
    assert.equal(countOf(f.database, 'workflow_definitions'), 3);
    assert.ok(designer.eventsOf('del-flow').length >= 2);
    assert.ok(designer.eventsOf().length >= 4);

    assert.equal(designer.deletePublished('del-flow', 'bob'), true);
    // All three tables are clear of the name; the sibling keeps everything.
    assert.deepEqual(designer.eventsOf('del-flow'), []);
    assert.equal(designer.publishedPointer('del-flow'), null);
    assert.equal(designer.eventsOf('keep-flow').length >= 1, true);
    assert.ok(designer.publishedPointer('keep-flow') !== null);
    assert.equal(designer.eventsOf().every(event => event.name !== 'del-flow'), true);
    assert.equal((f.database.connection.prepare(
      'SELECT COUNT(*) AS n FROM workflow_definitions WHERE name = ?').get('del-flow') as { n: number }).n, 0);
    assert.equal((f.database.connection.prepare(
      'SELECT COUNT(*) AS n FROM workflow_definitions WHERE name = ?').get('keep-flow') as { n: number }).n, 1);
    // The sibling's pointer still stands on its definition (the RESTRICT foreign key never fired).
    assert.equal((f.database.connection.prepare(
      'SELECT definition_id FROM workflow_published WHERE name = ?').get('keep-flow') as
      { definition_id: string }).definition_id, sibling.definition.id);
    // The delete landed no event anywhere: the publish-chain audit of the name left with the name.
    assert.equal(designer.eventsOf().some(event => event.action === 'draft_deleted' && event.name === 'del-flow'), false);
    // After the delete the name can publish fresh from version 1.
    const fresh = designer.publish(designer.createDraft({ name: 'del-flow', source: 'blank', actor: 'alice', document: SIMPLE }).id, 'alice');
    assert.equal(fresh.definition.version, 1);
    // An unknown name deletes nothing and answers false (the route's 404); a repeat answers false too.
    assert.equal(designer.deletePublished('ghost-flow', 'bob'), false);
    assert.equal(designer.deletePublished('keep-flow', 'bob'), true);
    assert.equal(designer.deletePublished('keep-flow', 'bob'), false);
    assert.deepEqual(f.database.connection.pragma('foreign_key_check'), []);
  } finally { f.dispose(); }
});

test('deletePublished refuses while any run — terminal included — references a definition of the name, with zero rows changed', () => {
  const f = designerFixture('wb-audit-del-ref-');
  try {
    const designer = f.database.workflowDesigner;
    const { definition } = designer.publish(
      designer.createDraft({ name: 'ref-flow', source: 'blank', actor: 'alice', document: SIMPLE }).id, 'alice');
    const run = f.database.workflows.createRun(definition.id, f.itemId).run;
    const draft = designer.createDraft({ name: 'other-flow', source: 'blank', actor: 'alice', document: SIMPLE });
    const snapshot = (): unknown[] => [
      countOf(f.database, 'workflow_definitions'), countOf(f.database, 'workflow_published'),
      countOf(f.database, 'workflow_publish_events'), countOf(f.database, 'workflow_runs'),
    ];
    const before = snapshot();
    // A pending run refuses; the error carries the fixed reason shape and the referencing run's id.
    assert.throws(
      () => designer.deletePublished('ref-flow', 'bob'),
      (error: unknown) => error instanceof WorkflowPublishedReferencedError,
    );
    // A terminal run refuses exactly the same way — a finished run still proves the bytes ran once.
    f.database.connection.prepare(
      "UPDATE workflow_runs SET status = 'succeeded' WHERE id = ?").run(run.id);
    assert.throws(
      () => designer.deletePublished('ref-flow', 'bob'),
      (error: unknown) => {
        if (!(error instanceof WorkflowPublishedReferencedError)) return false;
        assert.deepEqual(error.runs, [run.id]);
        assert.match(error.message, /workflow run/);
        return true;
      },
    );
    // The refusal is a guard, not a partial delete: all three tables keep their rows, and the run row
    // itself is untouched (the channel never cascades into runs — the run cleanup owns those).
    assert.deepEqual(snapshot(), before);
    assert.equal((f.database.connection.prepare(
      'SELECT status FROM workflow_runs WHERE id = ?').get(run.id) as { status: string }).status, 'succeeded');
    // The unrelated draft of another name is untouched by the refusal too.
    assert.ok(designer.findDraft(draft.id) !== null);
  } finally { f.dispose(); }
});

test('forget removes exactly one composite-key record row: found true, unknown false, repeat false, other rows untouched', () => {
  const { database, cleanup } = (() => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-audit-del-forget-'));
    const database = new WorkbenchDatabase({ dataDirectory: dir });
    return { database, cleanup: () => { database.close(); rmSync(dir, { recursive: true, force: true }); } };
  })();
  try {
    const sessions = database.opencodeSessions;
    // opencode_sessions carries a projects foreign key, so the two projects are registered first.
    const projectId = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' }).id;
    const otherProject = database.projects.create({ slug: 'watch', name: 'Watch', repoRoot: '/tmp/watch' }).id;
    sessions.see(projectId, [
      { id: 'ses_target000000000000000000000000001', title: '目标会话', created: 1 },
      { id: 'ses_survivor000000000000000000000001', title: '幸存会话', created: 2 },
    ]);
    // Found: the row leaves; the sibling of the same project and the same session id under another
    // project are composite-key distinct.
    assert.equal(sessions.forget(projectId, 'ses_target000000000000000000000000001'), true);
    assert.deepEqual(sessions.forProject(projectId).map(row => row.session_id),
      ['ses_survivor000000000000000000000001']);
    sessions.see(otherProject,
      [{ id: 'ses_target000000000000000000000000001', title: '别的项目同名会话', created: 3 }]);
    assert.equal(sessions.forProject(otherProject).length, 1);
    // Unknown and repeat answer false — the route's 404 face and its idempotency.
    assert.equal(sessions.forget(projectId, 'ses_target000000000000000000000000001'), false);
    assert.equal(sessions.forget(projectId, 'ses_missing00000000000000000000000001'), false);
    assert.deepEqual(sessions.forProject(otherProject).map(row => row.session_id),
      ['ses_target000000000000000000000000001']);
  } finally { cleanup(); }
});
