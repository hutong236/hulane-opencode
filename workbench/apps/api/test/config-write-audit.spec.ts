import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';
import { defaultHulaneSourceRoot } from '../src/hulane-diagnostics.js';
import { fixturePrefix } from './fixture-prefix.js';

/**
 * The configuration write audit of REQ-41 (docs/06 U6 closure): every save/restore guard-chain refusal
 * and every success leaves exactly one `config_write_events` row — refusals carry their fixed reason
 * plus the offline fingerprint of the content the write would have landed, successes carry the hash of
 * the bytes actually written and the bare backup name — while pre-guard errors (no draft, malformed
 * request, missing backup, the registered-project gate) and everything that never writes (draft CRUD,
 * diff, backup lists, the read-only event query itself) leave none. Every assertion here is additive:
 * the save/restore answers keep their exact shapes, and the zero-write snapshots prove the audit never
 * touched the fixture bytes.
 */

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A full protected baseline, exactly the shape the installer writes for the protection keys. */
const PROTECTED_CONFIG = {
  $schema: 'https://opencode.ai/config.json',
  model: 'anthropic/claude-sonnet-4',
  mcp: {
    servers: {
      'hulane-control': {
        type: 'local', command: ['node', 'control.js'], cwd: '.', codemode: false, disabled: false,
      },
      weather: { type: 'remote', url: 'https://mcp.example.invalid/v1' },
    },
  },
  permissions: [
    { action: 'shell', resource: '*', effect: 'ask' },
    { action: 'hulane-control_*', resource: '*', effect: 'deny' },
  ],
};

const protectedText = `${JSON.stringify(PROTECTED_CONFIG, null, 2)}\n`;

async function setup(prefix: string, configText: string = protectedText) {
  const temp = mkdtempSync(fixturePrefix(prefix));
  const db = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const sourceRoot = defaultHulaneSourceRoot();
  const app = buildApp({ database: db, hulane: { sourceRoot }, configScan: { sourceRoot } });
  const repo = join(temp, 'target');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), 'target\n');
  execFileSync('git', ['-C', repo, 'add', '--', 'README.md']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Workbench Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial'], { stdio: 'ignore' });
  if (configText !== '') writeFileSync(join(repo, 'opencode.json'), configText);
  const registered = await app.inject({
    method: 'POST', url: '/api/projects', payload: { path: repo, slug: 'target', name: 'Target' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const id = registered.json().id as string;
  const suffix = (name: string) => `/api/projects/${id}/configuration/${name}`;
  const createDraft = async (content: unknown) => app.inject({
    method: 'POST', url: suffix('draft'), payload: { content },
  });
  const save = async (actor?: string) => app.inject({
    method: 'POST', url: suffix('save'), payload: actor === undefined ? {} : { actor },
  });
  const restore = async (payload: Record<string, unknown>) => app.inject({
    method: 'POST', url: suffix('restore'), payload,
  });
  const events = async () => app.inject({ method: 'GET', url: suffix('events') });
  return {
    temp, app, db, repo, id, suffix, createDraft, save, restore, events,
    dispose: async () => { await app.close(); db.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

/** Byte-for-byte content hash plus mtime for every file below `root`: the zero-write snapshot. */
function snapshot(root: string): Map<string, { hash: string; mtime: number }> {
  const files = new Map<string, { hash: string; mtime: number }>();
  const walk = (dir: string, base = ''): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = base ? `${base}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path, name);
      else if (entry.isFile()) {
        files.set(name, {
          hash: createHash('sha256').update(readFileSync(path)).digest('hex'),
          mtime: statSync(path).mtimeMs,
        });
      }
    }
  };
  walk(root);
  return files;
}

const fileBytes = (repo: string): { text: string; mtime: number } => ({
  text: readFileSync(join(repo, 'opencode.json'), 'utf8'),
  mtime: statSync(join(repo, 'opencode.json')).mtimeMs,
});

const clone = (value: unknown): Record<string, unknown> => structuredClone(value) as Record<string, unknown>;

/** The audit rows as the table stores them, straight from the database. */
function auditRows(f: Awaited<ReturnType<typeof setup>>) {
  return f.db.connection.prepare(
    'SELECT * FROM config_write_events ORDER BY created_at ASC, rowid ASC').all() as
    Array<Record<string, unknown>>;
}

test('a successful save leaves exactly one audit row whose hash and backup name match the answer', async (t) => {
  const f = await setup('wb-api-configaudit-save-');
  t.after(() => f.dispose());
  const content = { ...clone(PROTECTED_CONFIG), model: 'anthropic/haiku-4' };
  assert.equal((await f.createDraft(content)).statusCode, 201);
  const saved = await f.save();
  assert.equal(saved.statusCode, 200, saved.body);
  // The response face is unchanged: the same four fields, nothing added because of the audit.
  assert.deepEqual(Object.keys(saved.json()).sort(), ['backupFile', 'contentSha256', 'draftDiscarded', 'saved']);
  const rows = auditRows(f);
  assert.equal(rows.length, 1, 'exactly one trace for one write');
  const [row] = rows;
  assert.equal(row.scope, 'project');
  assert.equal(row.operation, 'save');
  assert.equal(row.result, 'succeeded');
  assert.equal(row.reason, null);
  assert.equal(row.content_sha256, saved.json().contentSha256, 'the success trace hashes the written bytes');
  assert.equal(row.backup_file, saved.json().backupFile, 'the bare backup name matches the answer');
  assert.match(row.backup_file as string, /^opencode\.json\.hulane-opencode\.bak\.\d+$/);
  assert.equal(row.actor, 'web', 'an absent body actor defaults to web');
  assert.match(row.created_at as string, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  // The trace is queryable through the read-only route, field for field.
  const listed = await f.events();
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(listed.json().events, rows);
});

test('a successful restore leaves exactly one audit row and an explicit body actor is recorded', async (t) => {
  const f = await setup('wb-api-configaudit-restore-');
  t.after(() => f.dispose());
  assert.equal((await f.createDraft({ ...clone(PROTECTED_CONFIG), model: 'version-b' })).statusCode, 201);
  const saved = await f.save();
  assert.equal(saved.statusCode, 200, saved.body);
  const backupTimestamp = Number((saved.json().backupFile as string).split('.').at(-1));
  const restored = await f.restore({
    timestamp: backupTimestamp, expectedContentSha256: saved.json().contentSha256, actor: 'alice',
  });
  assert.equal(restored.statusCode, 200, restored.body);
  // The restore response face is unchanged: the same three fields.
  assert.deepEqual(Object.keys(restored.json()).sort(), ['backupFile', 'contentSha256', 'restored']);
  const rows = auditRows(f);
  assert.equal(rows.length, 2, 'the save and the restore each left one trace');
  const [, restoreRow] = rows;
  assert.equal(restoreRow.scope, 'project');
  assert.equal(restoreRow.operation, 'restore');
  assert.equal(restoreRow.result, 'succeeded');
  assert.equal(restoreRow.reason, null);
  assert.equal(restoreRow.content_sha256, restored.json().contentSha256,
    'the restore trace hashes the bytes the restore wrote');
  assert.equal(restoreRow.backup_file, restored.json().backupFile);
  assert.equal(restoreRow.actor, 'alice', 'the explicit body actor is recorded');
  const [saveRow] = rows;
  assert.equal(saveRow.actor, 'web', 'the save without a body actor stayed on the default');
  assert.equal((await f.events()).json().events.length, 2);
});

test('every save guard-chain refusal leaves one trace with its fixed reason, the attempt fingerprint and zero writes', async (t) => {
  const f = await setup('wb-api-configaudit-refuse-');
  t.after(() => f.dispose());
  const draft = { ...clone(PROTECTED_CONFIG), model: 'from-draft' };
  const attemptedSha = sha256(`${JSON.stringify(draft, null, 2)}\n`);

  // 1. baseline_conflict: the disk drifted after the draft baseline.
  assert.equal((await f.createDraft(draft)).statusCode, 201);
  const external = `${JSON.stringify({ ...clone(PROTECTED_CONFIG), model: 'external-edit' }, null, 2)}\n`;
  writeFileSync(join(f.repo, 'opencode.json'), external);
  const externalState = fileBytes(f.repo);
  const conflicted = await f.save();
  assert.equal(conflicted.statusCode, 409);
  assert.equal(conflicted.json().reason, 'baseline_conflict');
  assert.deepEqual(fileBytes(f.repo), externalState, 'the refusal left the external bytes untouched');

  // 2. format_jsonc_conflict: reset the disk, hold a fresh draft, drop a JSONC beside the file.
  await f.app.inject({ method: 'DELETE', url: f.suffix('draft') });
  writeFileSync(join(f.repo, 'opencode.json'), protectedText);
  assert.equal((await f.createDraft(draft)).statusCode, 201);
  writeFileSync(join(f.repo, 'opencode.jsonc'), '{ // jsonc\n}');
  const jsoncRefused = await f.save();
  assert.equal(jsoncRefused.statusCode, 400);
  assert.equal(jsoncRefused.json().reason, 'format_jsonc_conflict');
  rmSync(join(f.repo, 'opencode.jsonc'));

  // 3. format_invalid_existing: the existing file stops parsing (the fresh draft re-baselines onto it).
  await f.app.inject({ method: 'DELETE', url: f.suffix('draft') });
  const broken = '{ "model": "broken';
  writeFileSync(join(f.repo, 'opencode.json'), broken);
  assert.equal((await f.createDraft(draft)).statusCode, 201);
  const formatRefused = await f.save();
  assert.equal(formatRefused.statusCode, 400);
  assert.equal(formatRefused.json().reason, 'format_invalid_existing');

  // 4. the protected-key matrix: a disabled protected entry refuses with its fixed reason.
  writeFileSync(join(f.repo, 'opencode.json'), protectedText);
  await f.app.inject({ method: 'DELETE', url: f.suffix('draft') });
  const disabled = clone(PROTECTED_CONFIG);
  (disabled as { mcp: { servers: Record<string, Record<string, unknown>> } })
    .mcp.servers['hulane-control'].disabled = true;
  const disabledSha = sha256(`${JSON.stringify(disabled, null, 2)}\n`);
  assert.equal((await f.createDraft(disabled)).statusCode, 201);
  const beforeMatrix = snapshot(f.repo);
  const protectedRefused = await f.save();
  assert.equal(protectedRefused.statusCode, 400);
  assert.equal(protectedRefused.json().reason, 'protected_mcp_disabled');

  const rows = auditRows(f);
  assert.equal(rows.length, 4, 'one trace per guard-chain refusal, nothing else');
  assert.deepEqual(rows.map(row => [row.operation, row.result, row.reason, row.actor]), [
    ['save', 'refused', 'baseline_conflict', 'web'],
    ['save', 'refused', 'format_jsonc_conflict', 'web'],
    ['save', 'refused', 'format_invalid_existing', 'web'],
    ['save', 'refused', 'protected_mcp_disabled', 'web'],
  ]);
  assert.deepEqual(rows.map(row => row.content_sha256),
    [attemptedSha, attemptedSha, attemptedSha, disabledSha],
    'each refusal fingerprints the serialization its save would have landed');
  for (const row of rows) {
    assert.equal(row.backup_file, null, 'a refusal created no backup');
    assert.equal(row.scope, 'project');
  }
  // Zero writes: the final refusal session left the fixture bytes and mtimes untouched.
  assert.deepEqual(snapshot(f.repo), beforeMatrix);
});

test('every restore guard-chain refusal leaves one trace with the would-be-written backup fingerprint', async (t) => {
  const f = await setup('wb-api-configaudit-restore-refuse-');
  t.after(() => f.dispose());
  const currentSha = sha256(protectedText);
  // A corrupt backup: the bytes read fine, the JSON does not — the fingerprint is those bytes' hash.
  const corruptText = '{ "model": "broken';
  writeFileSync(join(f.repo, 'opencode.json.hulane-opencode.bak.1700000000000'), corruptText);
  const corruptRefused = await f.restore({ timestamp: 1700000000000, expectedContentSha256: currentSha });
  assert.equal(corruptRefused.statusCode, 400);
  assert.equal(corruptRefused.json().reason, 'format_invalid_backup');
  // A stale hash: the backup is fine but the disk moved since the caller read it — the fingerprint is
  // still that backup's bytes.
  const staleText = `${JSON.stringify({ ...clone(PROTECTED_CONFIG), model: 'stale' }, null, 2)}\n`;
  writeFileSync(join(f.repo, 'opencode.json.hulane-opencode.bak.1700000000001'), staleText);
  const staleRefused = await f.restore({
    timestamp: 1700000000001, expectedContentSha256: sha256(staleText),
  });
  assert.equal(staleRefused.statusCode, 409);
  assert.equal(staleRefused.json().reason, 'baseline_conflict');
  // A backup that weakens protection: the guard chain reaches the protected-key matrix.
  const weakenedText = `${JSON.stringify({
    $schema: 'https://opencode.ai/config.json', model: 'anthropic/claude-sonnet-4',
  }, null, 2)}\n`;
  writeFileSync(join(f.repo, 'opencode.json.hulane-opencode.bak.1700000000002'), weakenedText);
  const weakenedRefused = await f.restore({
    timestamp: 1700000000002, expectedContentSha256: currentSha, actor: 'carol',
  });
  assert.equal(weakenedRefused.statusCode, 400);
  assert.equal(weakenedRefused.json().reason, 'protected_mcp_deleted',
    'the backup lacks the protected MCP entry; the entry check reports first');

  const rows = auditRows(f);
  assert.equal(rows.length, 3, 'one trace per restore guard-chain refusal');
  assert.deepEqual(rows.map(row => [row.operation, row.result, row.reason, row.actor]), [
    ['restore', 'refused', 'format_invalid_backup', 'web'],
    ['restore', 'refused', 'baseline_conflict', 'web'],
    ['restore', 'refused', 'protected_mcp_deleted', 'carol'],
  ]);
  assert.deepEqual(rows.map(row => row.content_sha256), [
    sha256(corruptText), sha256(staleText), sha256(weakenedText),
  ], 'each restore refusal fingerprints the backup text it would have written');
  for (const row of rows) {
    assert.equal(row.backup_file, null);
    assert.equal(row.scope, 'project');
  }
  assert.deepEqual(fileBytes(f.repo).text, protectedText, 'the refusals wrote nothing');
});

test('pre-guard errors and zero-write surfaces leave no trace at all', async (t) => {
  const f = await setup('wb-api-configaudit-pre-');
  t.after(() => f.dispose());

  // No draft: nothing was attempted against the disk.
  const noDraft = await f.save();
  assert.equal(noDraft.statusCode, 404);
  assert.equal(noDraft.json().reason, 'no_draft');
  // A malformed restore request never reached the guards.
  const badRequest = await f.restore({ timestamp: 1 });
  assert.equal(badRequest.statusCode, 400);
  assert.equal(badRequest.json().reason, 'format_invalid_request');
  // A missing backup is a lookup miss, not a write attempt.
  const notFound = await f.restore({ timestamp: 1111111111111, expectedContentSha256: sha256(protectedText) });
  assert.equal(notFound.statusCode, 404);
  assert.equal(notFound.json().reason, 'backup_not_found');
  // The registered-project gate: invalid ID, unknown project, and an unavailable repository.
  const invalid = await f.app.inject({ method: 'GET', url: '/api/projects/not-a-uuid/configuration/events' });
  assert.equal(invalid.statusCode, 400);
  const unknown = await f.app.inject({
    method: 'GET', url: '/api/projects/11111111-1111-4111-8111-111111111111/configuration/events' });
  assert.equal(unknown.statusCode, 404);
  // An unavailable repository: the registered root no longer exists on disk.
  rmSync(f.repo, { recursive: true, force: true });
  const unavailable = await f.app.inject({ method: 'GET', url: `/api/projects/${f.id}/configuration/events` });
  assert.equal(unavailable.statusCode, 409);
  execFileSync('git', ['init', '-q', '-b', 'main', f.repo]);
  writeFileSync(join(f.repo, 'opencode.json'), protectedText);
  // Draft CRUD, the diff preview and the backup list never write, so they never trace either.
  const beforeCrud = snapshot(f.repo);
  assert.equal((await f.createDraft({ ...clone(PROTECTED_CONFIG), model: 'drafted' })).statusCode, 201);
  assert.equal((await f.app.inject({ method: 'GET', url: f.suffix('diff') })).statusCode, 200);
  assert.equal((await f.app.inject({ method: 'GET', url: f.suffix('backups') })).statusCode, 200);
  assert.equal((await f.app.inject({ method: 'DELETE', url: f.suffix('draft') })).statusCode, 204);
  // The read-only events query answers empty and writes nothing.
  const listed = await f.events();
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(listed.json().events, []);
  assert.deepEqual(snapshot(f.repo), beforeCrud, 'the zero-write session left every byte untouched');

  assert.equal(auditRows(f).length, 0, 'none of the above left a trace');
});

test('the events route answers read-only, without credentials or local paths, with every field', async (t) => {
  const f = await setup('wb-api-configaudit-events-');
  t.after(() => f.dispose());
  assert.equal((await f.createDraft({ ...clone(PROTECTED_CONFIG), model: 'v2' })).statusCode, 201);
  assert.equal((await f.save()).statusCode, 200);
  const beforeRows = auditRows(f);
  assert.equal(beforeRows.length, 1);
  const beforeSnapshot = snapshot(f.repo);

  const listed = await f.events();
  assert.equal(listed.statusCode, 200);
  const events = listed.json().events as Array<Record<string, unknown>>;
  assert.equal(events.length, 1);
  assert.deepEqual(Object.keys(events[0]).sort(), [
    'actor', 'backup_file', 'content_sha256', 'created_at', 'id', 'operation', 'reason', 'result', 'scope',
  ], 'every field of the audit row comes back');
  const serialized = JSON.stringify(listed.json());
  assert.equal(serialized.includes(f.repo), false, 'no local path in the response');
  assert.equal(serialized.includes(f.temp), false, 'no fixture path in the response');
  assert.equal(serialized.includes('control.js'), false, 'no configuration content rides the audit');

  assert.deepEqual((await f.events()).json().events, events, 'the query answers the same rows');
  assert.equal(auditRows(f).length, beforeRows.length, 'the query left the table untouched');
  assert.deepEqual(snapshot(f.repo), beforeSnapshot, 'and the fixture bytes untouched');
});

test('a failed audit insert after a successful disk write answers 500 with the bytes on disk', async (t) => {
  const f = await setup('wb-api-configaudit-500-');
  t.after(() => f.dispose());
  assert.equal((await f.createDraft({ ...clone(PROTECTED_CONFIG), model: 'recorded' })).statusCode, 201);
  // The pathological window: the table is gone (the store is otherwise healthy), so the post-write
  // trace cannot land. The Gate A ruling answers 500 — never a silent, un-audited success.
  f.db.connection.exec('DROP TABLE config_write_events');
  const saved = await f.save();
  assert.equal(saved.statusCode, 500);
  assert.deepEqual(Object.keys(saved.json()), ['error']);
  const written = JSON.parse(fileBytes(f.repo).text) as { model: string };
  assert.equal(written.model, 'recorded', 'the bytes the save wrote are on disk');
  const backups = readdirSync(f.repo).filter(name => /^opencode\.json\.hulane-opencode\.bak\.\d+$/.test(name));
  assert.equal(backups.length, 1, 'the pre-write backup the save created is there too');
  // A refusal on the same broken store keeps its fixed refusal answer — the refusal face never
  // changes because of the audit.
  await f.app.inject({ method: 'DELETE', url: f.suffix('draft') });
  const disabled = clone(PROTECTED_CONFIG);
  (disabled as { mcp: { servers: Record<string, Record<string, unknown>> } })
    .mcp.servers['hulane-control'].disabled = true;
  assert.equal((await f.createDraft(disabled)).statusCode, 201);
  const refused = await f.save();
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.json().reason, 'protected_mcp_disabled');
});

// REQ-51 (Gate A approved): the project scope's batch purge of the audit trail — the destructive
// counterpart of the read-only events query, gated by the same registered-project precheck.
test('the audit purge route removes exactly the project rows before the cutoff: global survives, repeat answers 0, and the purge itself writes no audit row', async (t) => {
  const f = await setup('wb-api-configaudit-purge-');
  t.after(() => f.dispose());
  // One project-scope row through the real save engine, one global row seeded before the cutoff.
  const content = { ...clone(PROTECTED_CONFIG), model: 'anthropic/haiku-4' };
  assert.equal((await f.createDraft(content)).statusCode, 201);
  assert.equal((await f.save('purge-alice')).statusCode, 200);
  f.db.connection.prepare(`
    INSERT INTO config_write_events(id, scope, operation, result, reason, content_sha256, backup_file, actor, created_at)
    VALUES ('a9a9a9a9-0000-4000-8000-000000000001', 'global', 'save', 'succeeded', null, ?, null, 'bob',
      '2020-01-01T00:00:00.000Z')
  `).run('d'.repeat(64));
  const rowsBefore = auditRows(f);
  assert.equal(rowsBefore.length, 2);

  // The guards: a missing actor, a missing/malformed before, and a bad project id are 400s; an unknown
  // project is the 404 the registered-project precheck gives.
  const noActor = await f.app.inject({ method: 'DELETE', url: f.suffix('events?before=2027-01-01T00:00:00.000Z') });
  assert.equal(noActor.statusCode, 400);
  const noBefore = await f.app.inject({ method: 'DELETE', url: `${f.suffix('events')}?actor=bob` });
  assert.equal(noBefore.statusCode, 400);
  const badBefore = await f.app.inject({ method: 'DELETE', url: `${f.suffix('events')}?actor=bob&before=not-a-date` });
  assert.equal(badBefore.statusCode, 400);
  const badId = await f.app.inject({ method: 'DELETE', url: '/api/projects/not-an-id/configuration/events?actor=bob&before=2027-01-01T00:00:00.000Z' });
  assert.equal(badId.statusCode, 400);
  const unknown = await f.app.inject({
    method: 'DELETE',
    url: '/api/projects/99999999-9999-4999-8999-999999999999/configuration/events?actor=bob&before=2027-01-01T00:00:00.000Z',
  });
  assert.equal(unknown.statusCode, 404);

  // The purge answers { deleted: n }; the global row is outside the surface, the project row is gone.
  const purged = await f.app.inject({
    method: 'DELETE', url: `${f.suffix('events')}?actor=bob&before=2027-01-01T00:00:00.000Z`,
  });
  assert.equal(purged.statusCode, 200);
  assert.deepEqual(purged.json(), { deleted: 1 });
  assert.deepEqual(auditRows(f).map(row => row.scope), ['global']);
  // The purge itself landed no tombstone row (方案 B): what remains is exactly the pre-purge global row,
  // byte-identical — the audit face gained nothing from the delete channel.
  assert.deepEqual(auditRows(f), rowsBefore.filter(row => row.scope === 'global'));
  const listed = await f.events();
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(listed.json().events, []);
  // A repeat and an empty window answer 0: the idempotent face of a batch purge.
  const repeat = await f.app.inject({
    method: 'DELETE', url: `${f.suffix('events')}?actor=bob&before=2027-01-01T00:00:00.000Z`,
  });
  assert.equal(repeat.statusCode, 200);
  assert.deepEqual(repeat.json(), { deleted: 0 });
});
