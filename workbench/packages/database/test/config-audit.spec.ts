import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createIsolatedTestDatabase } from '../src/index.ts';

/**
 * The configuration write audit repository of REQ-41: one append and one read over the migration-22
 * table. The append validates the reason XOR rule and the actor contract before the schema CHECK can
 * surface as a raw constraint error, passes the event bundle through the redaction layer, and the
 * read answers the trail oldest first (created_at ASC, rowid ASC — the workflow designer's eventsOf
 * order). Migration 24 (REQ-51) removed the no-update/no-delete triggers; the repository still exposes
 * no UPDATE path, and its one sanctioned remover is the project-scope purgeProjectBefore (no tombstone
 * row — the 方案 B ruling), so the append and the read keep their shapes beside it.
 */

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

test('a succeeded append stores every field, answers on both read forms, and keeps insertion order', () => {
  const { database, cleanup } = createIsolatedTestDatabase();
  try {
    const audit = database.configAudit;
    const first = audit.append({
      scope: 'project', operation: 'save', result: 'succeeded',
      contentSha256: sha256('first-bytes'), backupFile: 'opencode.json.hulane-opencode.bak.1700000000000',
      actor: 'web',
    });
    assert.match(first.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(first.scope, 'project');
    assert.equal(first.operation, 'save');
    assert.equal(first.result, 'succeeded');
    assert.equal(first.reason, null);
    assert.equal(first.content_sha256, sha256('first-bytes'));
    assert.equal(first.backup_file, 'opencode.json.hulane-opencode.bak.1700000000000');
    assert.equal(first.actor, 'web');
    assert.match(first.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // The bare backup name is stored exactly as given — never rewritten into a path.
    const row = database.connection.prepare(
      'SELECT backup_file FROM config_write_events WHERE id = ?').get(first.id) as { backup_file: string };
    assert.equal(row.backup_file, 'opencode.json.hulane-opencode.bak.1700000000000');

    const second = audit.append({
      scope: 'project', operation: 'restore', result: 'refused', reason: 'baseline_conflict',
      contentSha256: sha256('refused-fingerprint'), backupFile: null, actor: 'alice',
    });
    assert.equal(second.reason, 'baseline_conflict');
    assert.equal(second.backup_file, null);

    // The trail reads back oldest first on both forms; the same-millisecond rows keep their rowid order.
    assert.deepEqual(audit.eventsOf().map(row => row.id), [first.id, second.id]);
    assert.deepEqual(audit.eventsOf('11111111-1111-4111-8111-111111111111').map(row => row.id),
      [first.id, second.id],
      'the project-dimension selector answers the project scope, which is every row today');
    assert.deepEqual(audit.eventsOf().map(row => [row.operation, row.result]),
      [['save', 'succeeded'], ['restore', 'refused']]);
  } finally { cleanup(); }
});

test('the append validates the reason XOR rule, the actor contract and the content hash before the CHECK can', () => {
  const { database, cleanup } = createIsolatedTestDatabase();
  try {
    const audit = database.configAudit;
    assert.throws(() => audit.append({
      scope: 'project', operation: 'save', result: 'refused',
      contentSha256: sha256('no-reason'), actor: 'web',
    }), /A refused write carries its fixed reason/);
    assert.throws(() => audit.append({
      scope: 'project', operation: 'save', result: 'succeeded', reason: 'baseline_conflict',
      contentSha256: sha256('with-reason'), actor: 'web',
    }), /A succeeded write carries no reason/);
    assert.throws(() => audit.append({
      scope: 'project', operation: 'save', result: 'succeeded',
      contentSha256: sha256('empty-actor'), actor: '   ',
    }), /An actor is 1–100 characters/);
    assert.throws(() => audit.append({
      scope: 'project', operation: 'save', result: 'succeeded',
      contentSha256: sha256('long-actor'), actor: 'x'.repeat(101),
    }), /An actor is 1–100 characters/);
    assert.throws(() => audit.append({
      scope: 'project', operation: 'save', result: 'succeeded',
      contentSha256: 'not-a-hash', actor: 'web',
    }), /A content hash is the 64-character sha256/);
    // The wire enums stay schema-enforced: a runtime caller outside the union types meets the CHECK.
    assert.throws(() => audit.append({
      scope: 'namespace' as never, operation: 'save', result: 'succeeded',
      contentSha256: sha256('bad-scope'), actor: 'web',
    }), /CHECK constraint/);
    assert.equal((database.connection.prepare(
      'SELECT COUNT(*) AS n FROM config_write_events').get() as { n: number }).n, 0,
      'no rejected append left a row behind');
  } finally { cleanup(); }
});
