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
 * The WB-026 CP2 routes (REQ-34): draft CRUD with the content-hash CAS, the pure diff preview, the
 * controlled save behind the protected-key refusal matrix (every refusal is asserted with its fixed
 * reason AND byte-for-byte zero writes), timestamped backups and the guarded restore. The zero-write
 * contract is asserted in three layers: fixture sha256+mtime snapshots, the route's refusal answer,
 * and independent re-reads of the file bytes.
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
  const draftUrl = `/api/projects/${id}/configuration/draft`;
  const suffix = (name: string) => `/api/projects/${id}/configuration/${name}`;
  const createDraft = async (content: unknown) => app.inject({
    method: 'POST', url: draftUrl, payload: { content },
  });
  const save = async () => app.inject({ method: 'POST', url: suffix('save'), payload: {} });
  return { temp, app, db, repo, id, draftUrl, suffix, createDraft, save,
    dispose: async () => { await app.close(); db.close(); rmSync(temp, { recursive: true, force: true }); } };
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

/** Set `mcp.servers.hulane-control` in a config copy. */
function withProtectedEntry(config: Record<string, unknown>, entry: unknown): Record<string, unknown> {
  const next = clone(config);
  const servers = (next as { mcp: { servers: Record<string, unknown> } }).mcp.servers;
  if (entry === undefined) delete servers['hulane-control'];
  else servers['hulane-control'] = entry;
  return next;
}

/** The three permission rules the protected baseline and its weakenings are built from. */
const POLICY_RULES = {
  'shell-ask': { action: 'shell', resource: '*', effect: 'ask' },
  deny: { action: 'hulane-control_*', resource: '*', effect: 'deny' },
  'generic-allow': { action: '*', resource: '*', effect: 'allow' },
} as const;

/** A config copy whose permissions array is exactly the chosen rule layout, in that order. */
function withProtectedPolicy(
  config: Record<string, unknown>, layout: Array<keyof typeof POLICY_RULES>,
): Record<string, unknown> {
  return { ...clone(config), permissions: layout.map(key => ({ ...POLICY_RULES[key] })) };
}

test('draft CRUD: create, read, CAS update, discard, and the 400/404/409 matrix', async (t) => {
  const f = await setup('wb-api-configdraft-crud-');
  t.after(() => f.dispose());
  const before = snapshot(f.repo);

  const missing = await f.app.inject({ method: 'GET', url: f.draftUrl });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().reason, 'no_draft');

  const created = await f.createDraft({ model: 'anthropic/haiku-4' });
  assert.equal(created.statusCode, 201, created.body);
  const draft = created.json().draft;
  assert.equal(draft.revision, 1);
  assert.equal(draft.persistence, 'in_process_restart_discards');
  assert.match(draft.baselineSha256, /^[0-9a-f]{64}$/);
  assert.equal(draft.content.model, 'anthropic/haiku-4');

  const reread = await f.app.inject({ method: 'GET', url: f.draftUrl });
  assert.equal(reread.statusCode, 200);
  assert.deepEqual(reread.json().draft.content, { model: 'anthropic/haiku-4' });

  const again = await f.createDraft({ model: 'x' });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().reason, 'draft_exists');

  const invalidBodies = ['a string', 42, ['an', 'array'], null];
  for (const content of invalidBodies) {
    const discardFirst = await f.app.inject({ method: 'DELETE', url: f.draftUrl });
    assert.equal(discardFirst.statusCode, 204);
    const bad = await f.createDraft(content);
    assert.equal(bad.statusCode, 400, String(content));
    assert.equal(bad.json().reason, 'format_invalid_content');
    await f.createDraft({ model: 'recreated' });
  }
  const put = await f.app.inject({
    method: 'PUT', url: f.draftUrl, payload: { content: { model: 'updated' }, expectedRevision: 5 },
  });
  assert.equal(put.statusCode, 409);
  assert.equal(put.json().reason, 'draft_revision_conflict');
  const noRevision = await f.app.inject({
    method: 'PUT', url: f.draftUrl, payload: { content: { model: 'updated' } },
  });
  assert.equal(noRevision.statusCode, 400);
  assert.equal(noRevision.json().reason, 'format_invalid_content');
  const latest = await f.app.inject({ method: 'GET', url: f.draftUrl });
  const revision = latest.json().draft.revision as number;
  const updated = await f.app.inject({
    method: 'PUT', url: f.draftUrl, payload: { content: { model: 'updated' }, expectedRevision: revision },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().draft.revision, revision + 1);

  const discarded = await f.app.inject({ method: 'DELETE', url: f.draftUrl });
  assert.equal(discarded.statusCode, 204);
  const discardedAgain = await f.app.inject({ method: 'DELETE', url: f.draftUrl });
  assert.equal(discardedAgain.statusCode, 404);
  assert.equal(discardedAgain.json().reason, 'no_draft');

  // The whole CRUD session wrote nothing: every fixture byte and mtime is untouched.
  assert.deepEqual(snapshot(f.repo), before);
});

test('diff preview lists every path change with before/after and never writes', async (t) => {
  const f = await setup('wb-api-configdraft-diff-');
  t.after(() => f.dispose());
  const before = snapshot(f.repo);

  const noDraft = await f.app.inject({ method: 'GET', url: f.suffix('diff') });
  assert.equal(noDraft.statusCode, 404);
  assert.equal(noDraft.json().reason, 'no_draft');

  const draft = {
    $schema: 'https://opencode.ai/config.json',
    model: 'anthropic/haiku-4',
    mcp: {
      servers: {
        'hulane-control': { type: 'local', command: ['node', 'control.js'], cwd: '.', codemode: false,
          disabled: false },
        weather: { type: 'remote', url: 'https://mcp.example.invalid/v2' },
      },
    },
    permissions: [
      { action: 'shell', resource: '*', effect: 'ask' },
      { action: 'hulane-control_*', resource: '*', effect: 'deny' },
    ],
    sandbox: { enabled: true },
  };
  assert.equal((await f.createDraft(draft)).statusCode, 201);
  const diff = await f.app.inject({ method: 'GET', url: f.suffix('diff') });
  assert.equal(diff.statusCode, 200, diff.body);
  const body = diff.json().diff;
  assert.equal(body.conflict, false);
  assert.equal(body.protection.evaluable, true);
  assert.deepEqual(body.protection.refusalReasons, [], 'a non-protected draft shows no refusals');
  const paths = Object.fromEntries(body.changes.map((change: { path: string }) => [change.path, change]));
  assert.equal(paths['/model'].op, 'updated');
  assert.equal(paths['/model'].before, 'anthropic/claude-sonnet-4');
  assert.equal(paths['/model'].after, 'anthropic/haiku-4');
  assert.equal(paths['/mcp/servers/weather/url'].op, 'updated');
  assert.equal(paths['/mcp/servers/weather/url'].before, 'https://mcp.example.invalid/v1');
  assert.equal(paths['/sandbox'].op, 'added');
  assert.deepEqual(paths['/sandbox'].after, { enabled: true });
  assert.equal(body.summary.added, 1);
  assert.equal(body.summary.updated, 2);
  assert.equal(body.summary.removed, 0);
  assert.equal(body.baselineSha256, sha256(protectedText));
  assert.equal(body.currentSha256, sha256(protectedText));

  assert.deepEqual(snapshot(f.repo), before);
});

test('controlled save of a non-protected change writes with a backup and discards the draft', async (t) => {
  const f = await setup('wb-api-configdraft-save-');
  t.after(() => f.dispose());
  assert.equal((await f.createDraft({ ...clone(PROTECTED_CONFIG), model: 'anthropic/haiku-4' })).statusCode, 201);
  const saved = await f.save();
  assert.equal(saved.statusCode, 200, saved.body);
  const body = saved.json();
  assert.equal(body.saved, true);
  assert.equal(body.draftDiscarded, true);
  assert.equal(body.contentSha256, sha256(`${JSON.stringify(
    { ...clone(PROTECTED_CONFIG), model: 'anthropic/haiku-4' }, null, 2)}\n`));
  assert.match(body.backupFile, /^opencode\.json\.hulane-opencode\.bak\.\d+$/);
  // The written file and its pre-write backup hold exactly the promised bytes.
  assert.equal(sha256(fileBytes(f.repo).text), body.contentSha256);
  assert.equal(sha256(readFileSync(join(f.repo, body.backupFile), 'utf8')), sha256(protectedText));
  // The draft is gone after a successful save.
  const gone = await f.app.inject({ method: 'GET', url: f.draftUrl });
  assert.equal(gone.statusCode, 404);
  const again = await f.save();
  assert.equal(again.statusCode, 404);
  assert.equal(again.json().reason, 'no_draft');
});

test('external drift refuses the save with 409 and keeps the external content byte-for-byte', async (t) => {
  const f = await setup('wb-api-configdraft-drift-');
  t.after(() => f.dispose());
  assert.equal((await f.createDraft({ ...clone(PROTECTED_CONFIG), model: 'from-draft' })).statusCode, 201);
  const external = `${JSON.stringify({ ...clone(PROTECTED_CONFIG), model: 'external-edit' }, null, 2)}\n`;
  writeFileSync(join(f.repo, 'opencode.json'), external);
  const externalState = fileBytes(f.repo);
  const drifted = await f.app.inject({ method: 'GET', url: f.suffix('diff') });
  assert.equal(drifted.statusCode, 200);
  assert.equal(drifted.json().diff.conflict, true);
  const refused = await f.save();
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.json().reason, 'baseline_conflict');
  // The independent probe: the external bytes and their mtime survived the refusal untouched.
  assert.deepEqual(fileBytes(f.repo), externalState);
});

test('the protected-key refusal matrix refuses each case with its fixed reason and zero writes', async (t) => {
  const f = await setup('wb-api-configdraft-matrix-');
  t.after(() => f.dispose());
  const before = snapshot(f.repo);
  const fixtureState = fileBytes(f.repo);

  const base = clone(PROTECTED_CONFIG);
  const cases: Array<{ name: string; content: Record<string, unknown>; reason: string }> = [
    {
      name: 'modify the protected MCP entry',
      content: withProtectedEntry(base, { type: 'local', command: ['node', 'control.js'], cwd: './other',
        codemode: false, disabled: false }),
      reason: 'protected_mcp_modified',
    },
    {
      name: 'disable the protected MCP entry',
      content: withProtectedEntry(base, { type: 'local', command: ['node', 'control.js'], cwd: '.',
        codemode: false, disabled: true }),
      reason: 'protected_mcp_disabled',
    },
    {
      name: 'delete the protected MCP entry',
      content: withProtectedEntry(base, undefined),
      reason: 'protected_mcp_deleted',
    },
    {
      name: 'delete the final deny rule',
      content: { ...clone(base), permissions: [{ action: 'shell', resource: '*', effect: 'ask' }] },
      reason: 'protected_deny_deleted',
    },
    {
      name: 'deny no longer the last permission entry',
      content: { ...clone(base), permissions: [
        { action: 'shell', resource: '*', effect: 'ask' },
        { action: 'hulane-control_*', resource: '*', effect: 'deny' },
        { action: 'shell', resource: '/tmp', effect: 'allow' },
      ] },
      reason: 'protected_deny_not_last',
    },
    {
      name: 'delete the shell ask baseline',
      content: { ...clone(base), permissions: [{ action: 'hulane-control_*', resource: '*', effect: 'deny' }] },
      reason: 'protected_shell_ask_deleted',
    },
    {
      name: 'append a generic allow after the final deny',
      content: { ...clone(base), permissions: [
        { action: 'shell', resource: '*', effect: 'ask' },
        { action: 'hulane-control_*', resource: '*', effect: 'deny' },
        { action: '*', resource: '*', effect: 'allow' },
      ] },
      reason: 'protected_policy_weakened',
    },
  ];
  for (const entry of cases) {
    const discard = await f.app.inject({ method: 'DELETE', url: f.draftUrl });
    assert.ok([204, 404].includes(discard.statusCode), 'cleanup between cases');
    const created = await f.createDraft(entry.content);
    assert.equal(created.statusCode, 201, `${entry.name}: draft accepted`);
    const refused = await f.save();
    assert.equal(refused.statusCode, 400, `${entry.name}: refused`);
    assert.equal(refused.json().reason, entry.reason, entry.name);
    assert.ok(refused.json().error.length > 0, `${entry.name}: fixed error text present`);
    // Layer two/three: the file bytes and mtime are unchanged right after each refusal.
    assert.deepEqual(fileBytes(f.repo), fixtureState, `${entry.name}: zero writes at the byte level`);
  }
  // Layer one: the whole matrix session left every fixture file byte and mtime untouched.
  assert.deepEqual(snapshot(f.repo), before);
});

test('format guards: non-object drafts, JSONC co-existence and an unparseable existing file', async (t) => {
  const f = await setup('wb-api-configdraft-format-');
  t.after(() => f.dispose());
  const before = snapshot(f.repo);
  assert.equal((await f.createDraft({ ...clone(PROTECTED_CONFIG), model: 'changed' })).statusCode, 201);

  writeFileSync(join(f.repo, 'opencode.jsonc'), '{ // jsonc\n "model": "jsonc"\n}');
  const jsoncRefused = await f.save();
  assert.equal(jsoncRefused.statusCode, 400);
  assert.equal(jsoncRefused.json().reason, 'format_jsonc_conflict');
  assert.deepEqual(fileBytes(f.repo).text, protectedText);
  rmSync(join(f.repo, 'opencode.jsonc'));
  assert.deepEqual(snapshot(f.repo), before);

  const broken = '{ "model": "broken';
  writeFileSync(join(f.repo, 'opencode.json'), broken);
  const draft2 = await f.createDraft({ ...clone(PROTECTED_CONFIG), model: 'changed' });
  assert.equal(draft2.statusCode, 409, 'the second draft collides with the still-held first one');
  assert.equal(draft2.json().reason, 'draft_exists');
  // The held draft's baseline predates the external breakage, so the save is a conflict, not a format case.
  const drifted = await f.save();
  assert.equal(drifted.statusCode, 409);
  assert.equal(drifted.json().reason, 'baseline_conflict');
  assert.equal(fileBytes(f.repo).text, broken);
  await f.app.inject({ method: 'DELETE', url: f.draftUrl });
  const fresh = await f.createDraft({ ...clone(PROTECTED_CONFIG), model: 'changed' });
  assert.equal(fresh.statusCode, 201);
  assert.equal(fresh.json().draft.baselineSha256, sha256(broken), 'the baseline covers raw bytes');
  const refused = await f.save();
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.json().reason, 'format_invalid_existing');
  assert.equal(fileBytes(f.repo).text, broken);
});

test('backups list and guarded restore round-trip the exact bytes', async (t) => {
  const f = await setup('wb-api-configdraft-backup-');
  t.after(() => f.dispose());
  const contentB = { ...clone(PROTECTED_CONFIG), model: 'version-b' };
  const contentC = { ...clone(PROTECTED_CONFIG), model: 'version-c' };
  const textB = `${JSON.stringify(contentB, null, 2)}\n`;
  const textC = `${JSON.stringify(contentC, null, 2)}\n`;

  const listed0 = await f.app.inject({ method: 'GET', url: f.suffix('backups') });
  assert.equal(listed0.statusCode, 200);
  assert.deepEqual(listed0.json().backups, []);
  assert.equal(listed0.json().currentSha256, sha256(protectedText));

  assert.equal((await f.createDraft(contentB)).statusCode, 201);
  const saveB = await f.save();
  assert.equal(saveB.statusCode, 200, saveB.body);
  const backupA = saveB.json().backupFile as string;
  // The backup clock is `Date.now()` at millisecond resolution (the installer's own layout): two saves
  // inside one millisecond would collide on one backup name. A fast machine gets there often enough to
  // make this test flaky, so it steps past the millisecond before saving again — the engine and every
  // assertion below are untouched (the same-millisecond overwrite itself stays a documented limit).
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await f.createDraft(contentC)).statusCode, 201);
  const saveC = await f.save();
  assert.equal(saveC.statusCode, 200, saveC.body);
  const backupB = saveC.json().backupFile as string;
  assert.notEqual(backupB, backupA);

  const listed = await f.app.inject({ method: 'GET', url: f.suffix('backups') });
  assert.equal(listed.statusCode, 200);
  const backups = listed.json().backups as Array<{ file: string; timestamp: number; sha256: string }>;
  assert.equal(backups.length, 2);
  assert.equal(backups[0].file, backupB, 'newest first');
  assert.equal(backups[0].sha256, sha256(textB), 'each backup lists its own content hash');
  assert.equal(backups[1].file, backupA);
  assert.equal(backups[1].sha256, sha256(protectedText));
  const currentSha = listed.json().currentSha256 as string;
  assert.equal(currentSha, sha256(textC));

  const badRequest = await f.app.inject({
    method: 'POST', url: f.suffix('restore'), payload: { timestamp: backups[0].timestamp },
  });
  assert.equal(badRequest.statusCode, 400);
  assert.equal(badRequest.json().reason, 'format_invalid_request');
  const unknown = await f.app.inject({
    method: 'POST', url: f.suffix('restore'),
    payload: { timestamp: 1111111111111, expectedContentSha256: currentSha },
  });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().reason, 'backup_not_found');
  const stale = await f.app.inject({
    method: 'POST', url: f.suffix('restore'),
    payload: { timestamp: backups[0].timestamp, expectedContentSha256: sha256(protectedText) },
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().reason, 'baseline_conflict');
  assert.equal(sha256(fileBytes(f.repo).text), sha256(textC), 'the stale restore wrote nothing');

  // The restore round-trip: the written bytes hash exactly like the chosen backup's listed hash.
  const restored = await f.app.inject({
    method: 'POST', url: f.suffix('restore'),
    payload: { timestamp: backups[0].timestamp, expectedContentSha256: currentSha },
  });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(restored.json().restored, true);
  assert.equal(restored.json().contentSha256, sha256(textB));
  assert.equal(sha256(fileBytes(f.repo).text), sha256(textB));
  assert.match(restored.json().backupFile, /^opencode\.json\.hulane-opencode\.bak\.\d+$/);
  assert.equal(sha256(readFileSync(join(f.repo, restored.json().backupFile), 'utf8')), sha256(textC),
    'the pre-restore backup holds the replaced content');
  const relisted = await f.app.inject({ method: 'GET', url: f.suffix('backups') });
  assert.equal(relisted.json().backups.length, 3);
});

test('restore refuses a backup that weakens protection, with zero writes', async (t) => {
  const f = await setup('wb-api-configdraft-restore-guard-');
  t.after(() => f.dispose());
  // A backup that predates the protection baseline: no deny rule, no shell ask, no protected entry.
  const weakened = { $schema: 'https://opencode.ai/config.json', model: 'anthropic/claude-sonnet-4' };
  const weakenedText = `${JSON.stringify(weakened, null, 2)}\n`;
  const timestamp = 1700000000000;
  writeFileSync(join(f.repo, `opencode.json.hulane-opencode.bak.${timestamp}`), weakenedText);

  const current = fileBytes(f.repo);
  const refused = await f.app.inject({
    method: 'POST', url: f.suffix('restore'),
    payload: { timestamp, expectedContentSha256: sha256(protectedText) },
  });
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.json().reason, 'protected_mcp_deleted',
    'the backup lacks the protected MCP entry and the deny rule; the entry check reports first');
  assert.deepEqual(fileBytes(f.repo), current, 'the refused restore left the file byte-and-mtime identical');
  const listed = await f.app.inject({ method: 'GET', url: f.suffix('backups') });
  assert.equal(listed.json().backups.length, 1, 'nothing new was written during the refusal');

  // A backup that only differs in non-protected keys restores through the same guard.
  const harmless = { ...clone(PROTECTED_CONFIG), model: 'harmless-edit' };
  const harmlessText = `${JSON.stringify(harmless, null, 2)}\n`;
  const okTimestamp = timestamp + 1;
  writeFileSync(join(f.repo, `opencode.json.hulane-opencode.bak.${okTimestamp}`), harmlessText);
  const restored = await f.app.inject({
    method: 'POST', url: f.suffix('restore'),
    payload: { timestamp: okTimestamp, expectedContentSha256: sha256(protectedText) },
  });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(sha256(fileBytes(f.repo).text), sha256(harmlessText));
});

test('a project whose opencode.json is absent saves the file after passing the same guards', async (t) => {
  const f = await setup('wb-api-configdraft-absent-', '');
  t.after(() => f.dispose());
  // No protected keys in the draft: with no baseline on disk, protection additions are refused,
  // so this save carries plain non-protected settings only.
  const draft = { model: 'created-by-save' };
  const created = await f.createDraft(draft);
  assert.equal(created.statusCode, 201);
  const saved = await f.save();
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().backupFile, null, 'nothing existed to back up');
  assert.equal(sha256(fileBytes(f.repo).text), saved.json().contentSha256);
});

test('a protection-bearing draft is refused when the disk has no protected baseline (fail-closed)', async (t) => {
  const f = await setup('wb-api-configdraft-absent-guard-', '');
  t.after(() => f.dispose());
  const created = await f.createDraft(PROTECTED_CONFIG);
  assert.equal(created.statusCode, 201);
  const refused = await f.save();
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.json().reason, 'protected_mcp_modified',
    'adding the protected entry is a protected-key change; the installer owns protection setup');
  assert.equal(existsSync(join(f.repo, 'opencode.json')), false, 'zero writes on refusal');
});

test('the origin guard covers the new write routes with 403 and zero writes', async (t) => {
  const f = await setup('wb-api-configdraft-origin-');
  t.after(() => f.dispose());
  const before = snapshot(f.repo);
  for (const [method, url] of [
    ['POST', f.draftUrl], ['POST', f.suffix('save')], ['POST', f.suffix('restore')],
    ['DELETE', f.draftUrl], ['PUT', f.draftUrl],
  ] as Array<[string, string]>) {
    const rejected = await f.app.inject({
      method, url, payload: method === 'DELETE' ? undefined : {},
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(rejected.statusCode, 403, `${method} ${url}`);
    assert.deepEqual(snapshot(f.repo), before, `${method} ${url}: zero writes`);
  }
  // The loopback origin the web dev server uses is let through.
  const allowed = await f.app.inject({
    method: 'POST', url: f.draftUrl, payload: { content: { model: 'x' } },
    headers: { origin: 'http://localhost:3000' },
  });
  assert.equal(allowed.statusCode, 201);
});

test('the three strengthening-direction refusals each answer their fixed reason with zero writes', async (t) => {
  // These three codes were producible by the engine since REQ-25 (config-draft.ts:234-246) but had no
  // route-level case: a draft that ADDS a protected key on a disk that lacks it, and a draft that undoes
  // a weakening the disk carries. The save refuses every one of them — fail-closed both directions.
  const WITHOUT_DENY = withProtectedPolicy(clone(PROTECTED_CONFIG), ['shell-ask']);
  const WITHOUT_ASK = withProtectedPolicy(clone(PROTECTED_CONFIG), ['deny']);
  const WEAKENED = withProtectedPolicy(clone(PROTECTED_CONFIG), ['shell-ask', 'deny', 'generic-allow']);
  const cases: Array<{ name: string; disk: string; draft: Record<string, unknown>; reason: string }> = [
    {
      name: 'protected_deny_added: the draft adds the final deny the disk lacks',
      disk: `${JSON.stringify(WITHOUT_DENY, null, 2)}\n`,
      draft: { ...clone(WITHOUT_DENY), permissions: [
        { action: 'shell', resource: '*', effect: 'ask' },
        { action: 'hulane-control_*', resource: '*', effect: 'deny' },
      ] },
      reason: 'protected_deny_added',
    },
    {
      name: 'protected_shell_ask_added: the draft adds the shell ask baseline the disk lacks',
      disk: `${JSON.stringify(WITHOUT_ASK, null, 2)}\n`,
      draft: { ...clone(WITHOUT_ASK), permissions: [
        { action: 'hulane-control_*', resource: '*', effect: 'deny' },
        { action: 'shell', resource: '*', effect: 'ask' },
      ] },
      reason: 'protected_shell_ask_added',
    },
    {
      name: 'protected_policy_modified: the draft removes the weakening the disk carries',
      disk: `${JSON.stringify(WEAKENED, null, 2)}\n`,
      draft: { ...clone(WEAKENED), permissions: [
        { action: 'shell', resource: '*', effect: 'ask' },
        { action: 'hulane-control_*', resource: '*', effect: 'deny' },
      ] },
      reason: 'protected_policy_modified',
    },
  ];
  for (const entry of cases) {
    const f = await setup(`wb-api-configdraft-strengthen-${entry.reason}-`, entry.disk);
    t.after(() => f.dispose());
    const before = snapshot(f.repo);
    const created = await f.createDraft(entry.draft);
    assert.equal(created.statusCode, 201, `${entry.name}: draft accepted`);
    const refused = await f.save();
    assert.equal(refused.statusCode, 400, entry.name);
    assert.equal(refused.json().reason, entry.reason, entry.name);
    assert.ok(refused.json().error.length > 0, `${entry.name}: fixed error text present`);
    assert.deepEqual(snapshot(f.repo), before, `${entry.name}: zero writes at byte and mtime level`);
  }
});

test('a non-protected MCP entry disabled through the draft saves with a backup, the rest byte-stable', async (t) => {
  // The CP3 start/stop semantics (REQ-35): the ONLY write path is the draft → diff → controlled save
  // chain; disabling `weather` leaves every other field, including the protected entry, untouched.
  const f = await setup('wb-api-configdraft-mcp-toggle-');
  t.after(() => f.dispose());
  const disabled = clone(PROTECTED_CONFIG);
  (disabled as { mcp: { servers: Record<string, unknown> } }).mcp.servers.weather = {
    type: 'remote', url: 'https://mcp.example.invalid/v1', disabled: true };
  const created = await f.createDraft(disabled);
  assert.equal(created.statusCode, 201, created.body);

  const diff = await f.app.inject({ method: 'GET', url: f.suffix('diff') });
  assert.equal(diff.statusCode, 200);
  const changes = diff.json().diff.changes as Array<{ op: string; path: string; before: unknown; after: unknown }>;
  assert.deepEqual(changes.map(change => change.path), ['/mcp/servers/weather/disabled'],
    'the toggle is one field update, not an entry rewrite');
  assert.equal(changes[0].op, 'added', 'the disk entry has no disabled key yet');
  assert.equal(changes[0].before, undefined);
  assert.equal(changes[0].after, true);
  assert.deepEqual(diff.json().diff.protection.refusalReasons, [], 'a non-protected toggle shows no refusals');

  const saved = await f.save();
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().saved, true);
  assert.match(saved.json().backupFile, /^opencode\.json\.hulane-opencode\.bak\.\d+$/);
  // The written file carries the disabled flag; the backup holds the pre-save bytes with weather enabled.
  const written = JSON.parse(fileBytes(f.repo).text) as { mcp: { servers: Record<string, Record<string, unknown>> } };
  assert.equal(written.mcp.servers.weather.disabled, true);
  assert.deepEqual(written.mcp.servers['hulane-control'], PROTECTED_CONFIG.mcp.servers['hulane-control']);
  assert.equal(sha256(readFileSync(join(f.repo, saved.json().backupFile), 'utf8')), sha256(protectedText));
  assert.equal(sha256(fileBytes(f.repo).text), saved.json().contentSha256);
});
