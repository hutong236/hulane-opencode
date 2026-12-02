import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';
import { defaultHulaneSourceRoot } from '../src/hulane-diagnostics.js';
import { fixturePrefix } from './fixture-prefix.js';

/** A registered repository with one commit on `main`. */
function repository(parent: string, name: string): string {
  const repo = join(parent, name);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), `${name}\n`);
  execFileSync('git', ['-C', repo, 'add', '--', 'README.md']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Workbench Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial'], { stdio: 'ignore' });
  return repo;
}

async function setup(prefix: string) {
  const temp = mkdtempSync(fixturePrefix(prefix));
  const db = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database: db, hulane: { sourceRoot: defaultHulaneSourceRoot() } });
  const repo = repository(temp, 'target');
  const registered = await app.inject({
    method: 'POST', url: '/api/projects', payload: { path: repo, slug: 'target', name: 'Target' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  return {
    temp, app, db, repo, id: registered.json().id as string,
    dispose: async () => { await app.close(); db.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

const install = (repo: string) => {
  execFileSync(process.execPath, [join(defaultHulaneSourceRoot(), 'bin', 'install.mjs'), '--project', repo], { stdio: 'pipe' });
};

test('a plain repository is diagnosed as needing an install, and the preview writes nothing', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-hulane-empty-');
  try {
    const response = await app.inject({ method: 'GET', url: `/api/projects/${id}/hulane` });
    assert.equal(response.statusCode, 200, response.body);
    const diagnosis = response.json().diagnosis;
    assert.equal(diagnosis.status, 'needs_install');
    assert.equal(diagnosis.config.state, 'absent');
    assert.equal(diagnosis.installer.available, true);
    const sourceVersion = JSON.parse(readFileSync(join(defaultHulaneSourceRoot(), 'package.json'), 'utf8')).version;
    assert.equal(diagnosis.installer.version, sourceVersion);
    assert.equal(diagnosis.installer.installedVersion, null, 'no plugin points at this source yet');
    assert.equal(diagnosis.artifacts.agents.expected.length, 8);
    assert.equal(diagnosis.artifacts.commands.expected.length, 10);
    assert.equal(diagnosis.artifacts.skills.expected.length, 1);
    assert.equal(diagnosis.artifacts.agents.missing.length, 8);
    assert.ok(diagnosis.checks.some((entry: { code: string }) => entry.code === 'config.plugin_missing'),
      'the missing plugin is named');
    assert.ok(diagnosis.checks.some((entry: { code: string; level: string }) =>
      entry.code === 'permissions.mcp_deny_missing' && entry.level === 'error'),
    'the missing MCP deny baseline is an error');

    const previewResponse = await app.inject({ method: 'POST', url: `/api/projects/${id}/hulane/preview`, payload: {} });
    assert.equal(previewResponse.statusCode, 200, previewResponse.body);
    const preview = previewResponse.json().preview;
    assert.equal(preview.blocked, false);
    assert.equal(preview.canInstall, true);
    assert.equal(preview.requiresForce, false);
    assert.deepEqual(preview.dryRun, { ok: true, forced: false });
    assert.equal(preview.config.action, 'create');
    assert.deepEqual(preview.config.changes.map((change: { key: string }) => change.key).sort(),
      ['$schema', 'mcp', 'permissions', 'plugins']);
    assert.ok(preview.files.length > 0, 'the plan names the copied files');
    assert.equal(preview.files.every((file: { action: string }) => file.action === 'add'), true,
      'every planned file is new');
    assert.ok(preview.files.some((file: { path: string }) =>
      file.path === '.opencode/agents/hulane-coder.md'), 'the agent tree is planned');
    assert.deepEqual(preview.conflicts, []);

    assert.equal(existsSync(join(repo, 'opencode.json')), false, 'the preview does not write the config');
    assert.equal(existsSync(join(repo, '.opencode')), false, 'the preview does not copy files');
  } finally { await dispose(); }
});

test('a complete install is ready and idempotent, and a changed file needs an explicit force', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-hulane-installed-');
  try {
    install(repo);
    const configPath = join(repo, 'opencode.json');
    const configBefore = readFileSync(configPath, 'utf8');
    install(repo);
    assert.equal(readFileSync(configPath, 'utf8'), configBefore, 'a repeated install leaves the config as it was');
    assert.deepEqual(readdirSync(repo).filter((name) => name.includes('.hulane-opencode.bak.')), [],
      'a repeated install makes no backup because nothing changed');

    const ready = (await app.inject({ method: 'GET', url: `/api/projects/${id}/hulane` })).json().diagnosis;
    assert.equal(ready.status, 'ready');
    assert.equal(ready.config.plugin.current, true);
    assert.equal(ready.config.mcp.matches, true);
    assert.equal(ready.config.permissions.denyLast, true);
    assert.deepEqual(ready.artifacts.agents.missing, []);
    assert.deepEqual(ready.artifacts.agents.outdated, []);
    assert.deepEqual(ready.artifacts.commands.outdated, []);
    assert.deepEqual(ready.artifacts.skills.outdated, []);

    const unchanged = (await app.inject({ method: 'POST', url: `/api/projects/${id}/hulane/preview`, payload: {} })).json().preview;
    assert.equal(unchanged.config.action, 'unchanged');
    assert.deepEqual(unchanged.config.changes, []);
    assert.equal(unchanged.files.every((file: { action: string }) => file.action === 'unchanged'), true);
    assert.equal(unchanged.requiresForce, false);
    assert.equal(unchanged.canInstall, true);

    const agent = join(repo, '.opencode', 'agents', 'hulane-coder.md');
    const edited = `${readFileSync(agent, 'utf8')}manual project note\n`;
    writeFileSync(agent, edited);

    const changed = (await app.inject({ method: 'GET', url: `/api/projects/${id}/hulane` })).json().diagnosis;
    assert.equal(changed.status, 'needs_install');
    assert.ok(changed.artifacts.agents.outdated.includes('hulane-coder.md'), 'the changed agent is named');

    const preview = (await app.inject({ method: 'POST', url: `/api/projects/${id}/hulane/preview`, payload: {} })).json().preview;
    assert.equal(preview.blocked, false);
    assert.equal(preview.requiresForce, true);
    assert.equal(preview.canInstall, false);
    assert.equal(preview.dryRun.ok, true);
    assert.equal(preview.dryRun.forced, false);
    assert.ok(preview.files.some((file: { path: string; action: string }) =>
      file.path === '.opencode/agents/hulane-coder.md' && file.action === 'update'), 'the plan would update the agent');
    assert.ok(preview.conflicts.some((conflict: { kind: string; path?: string }) =>
      conflict.kind === 'file_modified' && conflict.path === '.opencode/agents/hulane-coder.md'),
    'the differing file is a conflict');
    assert.equal(readFileSync(agent, 'utf8'), edited, 'the preview leaves the file alone');
  } finally { await dispose(); }
});

test('malformed JSON, JSONC and a weakened MCP deny are diagnosed without being changed', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-hulane-broken-');
  const configPath = join(repo, 'opencode.json');
  const jsoncPath = join(repo, 'opencode.jsonc');
  try {
    writeFileSync(configPath, '{ "plugins": [\n');
    const malformed = (await app.inject({ method: 'GET', url: `/api/projects/${id}/hulane` })).json().diagnosis;
    assert.equal(malformed.status, 'broken');
    assert.equal(malformed.config.state, 'malformed');
    assert.ok(malformed.checks.some((entry: { code: string; level: string }) =>
      entry.code === 'config.malformed' && entry.level === 'error'), 'the malformed config is an error');
    const blocked = (await app.inject({ method: 'POST', url: `/api/projects/${id}/hulane/preview`, payload: {} })).json().preview;
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.canInstall, false);
    assert.equal(blocked.dryRun, null);
    assert.equal(blocked.conflicts[0].kind, 'config_malformed');
    assert.equal(readFileSync(configPath, 'utf8'), '{ "plugins": [\n', 'the malformed config is left alone');

    rmSync(configPath);
    writeFileSync(jsoncPath, '{}\n');
    const jsonc = (await app.inject({ method: 'GET', url: `/api/projects/${id}/hulane` })).json().diagnosis;
    assert.equal(jsonc.status, 'broken');
    assert.equal(jsonc.config.state, 'jsonc_only');
    const jsoncPreview = (await app.inject({ method: 'POST', url: `/api/projects/${id}/hulane/preview`, payload: {} })).json().preview;
    assert.equal(jsoncPreview.blocked, true);
    assert.equal(jsoncPreview.conflicts[0].kind, 'config_jsonc');

    rmSync(jsoncPath);
    const conflicted = JSON.stringify({
      mcp: {
        servers: {
          'hulane-control': { type: 'local', command: ['node', 'elsewhere.mjs'], cwd: '.', codemode: false, disabled: false },
        },
      },
      permissions: [
        { action: 'hulane-control_*', resource: '*', effect: 'deny' },
        { action: 'hulane-control_*', resource: '*', effect: 'allow' },
      ],
    }, null, 2) + '\n';
    writeFileSync(configPath, conflicted);
    const review = (await app.inject({ method: 'GET', url: `/api/projects/${id}/hulane` })).json().diagnosis;
    assert.equal(review.status, 'needs_review');
    assert.equal(review.config.mcp.matches, false);
    assert.equal(review.config.permissions.mcpDeny, true);
    assert.equal(review.config.permissions.denyLast, false);
    assert.equal(review.config.permissions.weakened, true);
    assert.ok(review.checks.some((entry: { code: string; level: string }) =>
      entry.code === 'config.mcp_conflict' && entry.level === 'error'), 'the MCP conflict is an error');
    assert.ok(review.checks.some((entry: { code: string; level: string }) =>
      entry.code === 'permissions.mcp_deny_weakened' && entry.level === 'error'), 'the weakened deny is an error');

    const force = (await app.inject({ method: 'POST', url: `/api/projects/${id}/hulane/preview`, payload: {} })).json().preview;
    assert.equal(force.blocked, false);
    assert.equal(force.requiresForce, true);
    assert.equal(force.canInstall, false);
    assert.ok(force.conflicts.some((conflict: { kind: string }) => conflict.kind === 'mcp_conflict'),
      'the MCP entry is a conflict');
    assert.equal(force.dryRun.ok, true);
    assert.equal(force.dryRun.forced, true, 'the preview asked what a forced install would produce');
    assert.equal(readFileSync(configPath, 'utf8'), conflicted, 'the preview leaves the config alone');
  } finally { await dispose(); }
});

test('the Hulane routes reject an invalid or unknown project ID and a missing repository', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-hulane-routes-');
  const unknown = '00000000-0000-4000-8000-000000000000';
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/projects/not-a-uuid/hulane' })).statusCode, 400);
    assert.equal((await app.inject({ method: 'GET', url: `/api/projects/${unknown}/hulane` })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: `/api/projects/${unknown}/hulane/preview`, payload: {} })).statusCode, 404);

    rmSync(repo, { recursive: true, force: true });
    assert.equal((await app.inject({ method: 'GET', url: `/api/projects/${id}/hulane` })).statusCode, 409);
    assert.equal((await app.inject({ method: 'POST', url: `/api/projects/${id}/hulane/preview`, payload: {} })).statusCode, 409);
  } finally { await dispose(); }
});
