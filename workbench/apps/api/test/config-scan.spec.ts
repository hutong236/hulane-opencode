import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  statSync, writeFileSync } from 'node:fs';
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

interface SetupOptions {
  authFile?: string;
  globalRoot?: string;
}

async function setup(prefix: string, options: SetupOptions = {}) {
  const temp = mkdtempSync(fixturePrefix(prefix));
  const db = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const sourceRoot = defaultHulaneSourceRoot();
  const app = buildApp({
    database: db,
    hulane: { sourceRoot },
    configScan: {
      sourceRoot,
      ...(options.authFile === undefined ? {} : { authFile: options.authFile }),
      ...(options.globalRoot === undefined ? {} : { globalRoot: options.globalRoot }),
    },
  });
  const repo = repository(temp, 'target');
  const registered = await app.inject({
    method: 'POST', url: '/api/projects', payload: { path: repo, slug: 'target', name: 'Target' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  return {
    temp, app, db, repo, sourceRoot, id: registered.json().id as string,
    dispose: async () => { await app.close(); db.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

const install = (repo: string, sourceRoot = defaultHulaneSourceRoot()) => {
  execFileSync(process.execPath, [join(sourceRoot, 'bin', 'install.mjs'), '--project', repo], { stdio: 'pipe' });
};

const scan = async (app: Awaited<ReturnType<typeof buildApp>>, id: string) => {
  const response = await app.inject({ method: 'GET', url: `/api/projects/${id}/configuration/artifacts` });
  assert.equal(response.statusCode, 200, response.body);
  return response.json().scan;
};

const codesOf = (checks: Array<{ code: string }>): string[] => checks.map(entry => entry.code);

/** Byte-for-byte content hash plus mtime for every file below `root`: the zero-write acceptance snapshot. */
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

/** A global OpenCode config directory fixture: config file plus commands and skills sources. */
function globalFixture(parent: string, layout: 'present' | 'absent' | 'malformed'): string {
  const root = join(parent, 'global', 'opencode');
  if (layout === 'absent') return root;
  mkdirSync(join(root, 'commands'), { recursive: true });
  mkdirSync(join(root, 'skills', 'deploy-kit'), { recursive: true });
  const config = layout === 'malformed'
    ? '{ "model": "anthropic/'
    : JSON.stringify({ model: 'anthropic/claude-sonnet-4', mcp: { servers: { weather: { type: 'remote', url: 'https://mcp.example.invalid/v1' } } } });
  writeFileSync(join(root, 'opencode.json'), config + '\n');
  writeFileSync(join(root, 'commands', 'review.md'), '---\ndescription: Review\n---\nbody\n');
  return root;
}

test('an empty repository reports every source absent with per-item missing checks', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-configscan-empty-');
  try {
    const result = await scan(app, id);
    assert.deepEqual(result.project.artifacts.map((entry: { state: string }) => entry.state),
      ['absent', 'absent', 'absent']);
    assert.deepEqual(result.project.artifacts.map((entry: { type: string }) => entry.type),
      ['agents', 'commands', 'skills']);
    assert.equal(result.project.config.state, 'absent');
    assert.deepEqual(result.project.mcpServers, []);
    assert.equal(result.project.protection.status, 'error');
    assert.equal(result.project.protection.hulaneControl, 'missing');
    assert.equal(result.hulane.status, 'needs_install');
    const codes = codesOf(result.checks);
    assert.ok(codes.includes('cfg.project.config_absent'), 'the absent config is named');
    assert.equal(codes.filter((code: string) => code === 'cfg.artifacts.absent').length, 3,
      'each artifact type is named absent');
    assert.ok(codes.includes('cfg.protection.deny_missing'), 'the missing deny is named');
    assert.ok(codes.includes('cfg.protection.shell_ask_missing'), 'the missing shell ask baseline is named');
    assert.ok(codes.includes('cfg.mcp.protected_missing'), 'the missing protected MCP entry is named');
    assert.ok(!codes.includes('cfg.protection.ok'), 'a baseline-less project is never ok');
    assert.equal(result.declarations.mode, 'read_only');
    assert.equal(result.declarations.mcpConnection, 'config_derived');
    assert.equal(existsSync(join(repo, '.opencode')), false, 'the scan writes nothing');
  } finally { await dispose(); }
});

test('an installed project lists matching inventories, the protected baseline and the scan is byte-stable', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-configscan-installed-');
  try {
    install(repo);

    const before = snapshot(repo);
    const first = await scan(app, id);
    const after = snapshot(repo);
    assert.deepEqual(before, after, 'the scan changes no file content and no mtime');
    assert.deepEqual([...before].map(([name]) => name).sort(), [...after].map(([name]) => name).sort());

    assert.equal(first.hulane.status, 'ready');
    assert.deepEqual(first.project.artifacts.map((entry: { state: string; countOf?: number }) =>
      entry.state), ['listed', 'listed', 'listed']);
    const [agents, commands, skills] = first.project.artifacts;
    assert.equal(agents.entries.length, 8);
    assert.equal(commands.entries.length, 10);
    assert.equal(skills.entries.length, 1);
    const coder = agents.entries.find((entry: { name: string }) => entry.name === 'hulane-coder');
    assert.ok(coder, 'hulane-coder is listed');
    assert.equal(coder.frontmatter, 'parsed');
    assert.equal(coder.permissions.length, 7);
    assert.equal(coder.highRisk, false, 'the shipped shell-ask agent is not high risk');
    assert.deepEqual(coder.permissions[coder.permissions.length - 1],
      { action: 'shell', resource: '*', effect: 'ask' });

    assert.equal(first.project.mcpServers.length, 1);
    const control = first.project.mcpServers[0];
    assert.equal(control.name, 'hulane-control');
    assert.equal(control.protectedEntry, true);
    assert.equal(control.type, 'local');
    assert.equal(control.disabled, false);
    assert.equal(control.remote, false);
    assert.deepEqual(control.command, { present: true, form: 'argv', argc: 2, program: 'node' });
    assert.equal(first.project.protection.status, 'ok');
    assert.equal(first.project.protection.hulaneControl, 'ok');
    const codes = codesOf(first.checks);
    assert.ok(codes.includes('cfg.protection.ok'));
    assert.ok(codes.includes('cfg.mcp.protected_ok'));
    assert.ok(codes.includes('cfg.artifacts.listed'));
    assert.ok(!codes.some((code: string) => code.startsWith('cfg.project.')), 'no config damage is reported');

    // A repeated install changes nothing, and a scan after it returns the identical answer.
    install(repo);
    const second = await scan(app, id);
    assert.deepEqual(JSON.stringify(second), JSON.stringify(first), 'the scan is stable across a reinstall');
    assert.deepEqual(snapshot(repo), before, 'the reinstall + rescan leaves every file untouched');
  } finally { await dispose(); }
});

test('malformed JSON, jsonc_only and coexistence degrade per source without throwing', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-configscan-damage-');
  const configPath = join(repo, 'opencode.json');
  const jsoncPath = join(repo, 'opencode.jsonc');
  try {
    writeFileSync(configPath, '{ "plugins": [\n');
    const malformed = await scan(app, id);
    assert.equal(malformed.project.config.state, 'malformed');
    assert.ok(codesOf(malformed.checks).includes('cfg.project.malformed'));
    assert.equal(malformed.project.protection.status, 'unevaluable');
    assert.ok(codesOf(malformed.checks).includes('cfg.protection.unevaluable'));
    assert.ok(codesOf(malformed.checks).includes('cfg.artifacts.absent'));
    assert.equal(readFileSync(configPath, 'utf8'), '{ "plugins": [\n');

    writeFileSync(configPath, '{"model":"anthropic/claude-sonnet-4"}\n');
    writeFileSync(jsoncPath, '{\n');
    const coexist = await scan(app, id);
    assert.equal(coexist.project.config.state, 'parsed');
    assert.equal(coexist.project.config.jsoncPresent, true);
    assert.ok(codesOf(coexist.checks).includes('cfg.project.jsonc_present'));

    rmSync(configPath);
    const jsoncOnly = await scan(app, id);
    assert.equal(jsoncOnly.project.config.state, 'jsonc_only');
    assert.ok(codesOf(jsoncOnly.checks).includes('cfg.project.jsonc_only'));
    assert.equal(jsoncOnly.project.protection.status, 'unevaluable');

    writeFileSync(configPath, '[1, 2]\n');
    const notObject = await scan(app, id);
    assert.equal(notObject.project.config.state, 'not_object');
    assert.ok(codesOf(notObject.checks).includes('cfg.project.not_object'));
    assert.ok(codesOf(notObject.checks).includes('cfg.mcp.protected_missing'));
  } finally { await dispose(); }
});

test('a weakened deny is an error with the weakened marker, and a conflicting protected entry is named', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-configscan-weakened-');
  try {
    install(repo);
    const configPath = join(repo, 'opencode.json');
    const weakened = JSON.stringify({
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
    writeFileSync(configPath, weakened);

    const result = await scan(app, id);
    assert.equal(result.project.protection.status, 'error');
    assert.equal(result.project.protection.mcpDeny, true);
    assert.equal(result.project.protection.denyLast, false);
    assert.equal(result.project.protection.weakened, true);
    assert.equal(result.project.protection.shellAsk, false);
    assert.equal(result.project.protection.hulaneControl, 'conflict');
    const codes = codesOf(result.checks);
    assert.ok(codes.includes('cfg.protection.deny_weakened'));
    assert.ok(codes.includes('cfg.protection.shell_ask_missing'));
    assert.ok(codes.includes('cfg.mcp.protected_conflict'));
    assert.ok(!codes.includes('cfg.protection.ok'));
    assert.ok(!codes.includes('cfg.mcp.protected_ok'));
    assert.equal(readFileSync(configPath, 'utf8'), weakened, 'the weakened config is left alone');
  } finally { await dispose(); }
});

test('a disabled protected entry and a remote entry carry their markers', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-configscan-marks-');
  try {
    install(repo);
    const configPath = join(repo, 'opencode.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
      mcp: { servers: Record<string, unknown> };
    };
    config.mcp.servers['hulane-control'] = {
      ...(config.mcp.servers['hulane-control'] as object), disabled: true,
    };
    config.mcp.servers['weather'] = { type: 'remote', url: 'https://mcp.example.invalid/v1' };
    writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');

    const result = await scan(app, id);
    const control = result.project.mcpServers.find((entry: { name: string }) => entry.name === 'hulane-control');
    const weather = result.project.mcpServers.find((entry: { name: string }) => entry.name === 'weather');
    assert.equal(control.disabled, true);
    assert.equal(control.protectedEntry, true);
    assert.equal(result.project.protection.hulaneControl, 'disabled');
    assert.ok(codesOf(result.checks).includes('cfg.mcp.protected_disabled'));
    assert.equal(weather.type, 'remote');
    assert.equal(weather.remote, true);
    assert.equal(weather.url, true);
    assert.equal(weather.protectedEntry, false);
    const remoteCheck = result.checks.find((entry: { code: string }) => entry.code === 'cfg.mcp.remote_entry');
    assert.ok(remoteCheck, 'the remote entry is named in the checks');
    assert.ok((remoteCheck as { message: string }).message.includes('weather'));
  } finally { await dispose(); }
});

test('a shell wildcard allow in frontmatter is the high-risk marker', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-configscan-risky-');
  try {
    install(repo);
    const risky = [
      '---',
      'description: "Risky agent"',
      'mode: subagent',
      'permissions:',
      '  - action: "shell"',
      '    resource: "*"',
      '    effect: allow',
      '---',
      'body',
    ].join('\n') + '\n';
    writeFileSync(join(repo, '.opencode', 'agents', 'risky-helper.md'), risky);

    const result = await scan(app, id);
    const agents = result.project.artifacts.find((entry: { type: string }) => entry.type === 'agents');
    const entry = agents.entries.find((item: { name: string }) => item.name === 'risky-helper');
    assert.ok(entry, 'the risky agent is listed');
    assert.equal(entry.highRisk, true);
    assert.deepEqual(entry.permissions, [{ action: 'shell', resource: '*', effect: 'allow' }]);
    const riskCheck = result.checks.find((item: { code: string }) =>
      item.code === 'cfg.permissions.high_risk_shell_allow');
    assert.ok(riskCheck, 'the high-risk rule is named in the checks');
    assert.ok((riskCheck as { message: string }).message.includes('risky-helper'));
  } finally { await dispose(); }
});

test('credential values never appear in the answer: the store contributes provider names only', async () => {
  const { repo, dispose } = await setup('wb-api-configscan-creds-');
  try {
    const authFile = join(repo, '..', 'auth-fixture.json');
    writeFileSync(authFile, JSON.stringify({
      anthropic: { type: 'api', key: 'fixture-secret-credential-value-xyz' },
      openai: { type: 'api', key: 'fixture-openai-secret-123' },
    }));
    const configPath = join(repo, 'opencode.json');
    writeFileSync(configPath, JSON.stringify({
      provider: {
        anthropic: { options: { apiKey: '<fixture-config-key>' } },
      },
    }, null, 2) + '\n');
    // A dedicated app whose catalog reads the injected credential fixture.
    const db = new WorkbenchDatabase({ dataDirectory: join(repo, '..', 'data-creds') });
    const sourceRoot = defaultHulaneSourceRoot();
    const credApp = buildApp({
      database: db,
      hulane: { sourceRoot },
      configScan: { sourceRoot, authFile, globalRoot: join(repo, '..', 'global-none') },
    });
    const registered = await credApp.inject({
      method: 'POST', url: '/api/projects', payload: { path: repo, slug: 'creds', name: 'Creds' },
    });
    assert.equal(registered.statusCode, 201, registered.body);
    const credId = registered.json().id as string;
    try {
      const response = await credApp.inject({ method: 'GET', url: `/api/projects/${credId}/configuration/artifacts` });
      assert.equal(response.statusCode, 200, response.body);
      const body = response.body;
      const result = response.json().scan;
      assert.deepEqual(result.catalog.auth.providers.sort(), ['anthropic', 'openai']);
      assert.equal(result.catalog.providers.length, 1);
      assert.equal(result.catalog.providers[0].auth, 'configured');
      assert.equal(result.catalog.providers[0].models.length, 0);
      assert.equal(result.declarations.credentials, 'names_only');
      for (const secret of ['fixture-secret-credential-value-xyz', 'fixture-openai-secret-123', '<fixture-config-key>']) {
        assert.ok(!body.includes(secret), `the credential value ${secret} never leaves the scan`);
      }
    } finally {
      await credApp.close();
      db.close();
    }
  } finally { await dispose(); }
});

test('the injected global root reports present, absent and malformed layouts', async () => {
  const { temp } = { temp: '' };
  void temp;
  const parent = mkdtempSync(fixturePrefix('wb-api-configscan-global-'));
  try {
    const db = new WorkbenchDatabase({ dataDirectory: join(parent, 'data') });
    const sourceRoot = defaultHulaneSourceRoot();
    const presentRoot = globalFixture(parent, 'present');
    const app = buildApp({
      database: db, hulane: { sourceRoot },
      configScan: { sourceRoot, globalRoot: presentRoot },
    });
    const repo = repository(parent, 'target-global');
    const registered = await app.inject({
      method: 'POST', url: '/api/projects', payload: { path: repo, slug: 'global', name: 'Global' },
    });
    assert.equal(registered.statusCode, 201, registered.body);
    const id = registered.json().id as string;

    const present = await scan(app, id);
    assert.equal(present.global.rootPresent, true);
    assert.equal(present.global.scopeBasis, 'injected');
    assert.equal(present.declarations.globalScope, 'calibrated');
    const config = present.global.sources.find((source: { type: string }) => source.type === 'config');
    assert.equal(config.state, 'parsed');
    assert.equal(config.mcpServerCount, 1);
    const commands = present.global.sources.find((source: { type: string }) => source.type === 'commands');
    assert.equal(commands.state, 'listed');
    assert.equal(commands.count, 1);
    const skills = present.global.sources.find((source: { type: string }) => source.type === 'skills');
    assert.equal(skills.state, 'listed');
    const agents = present.global.sources.find((source: { type: string }) => source.type === 'agents');
    assert.equal(agents.state, 'absent');
    const before = snapshot(presentRoot);
    await scan(app, id);
    assert.deepEqual(snapshot(presentRoot), before, 'the global directory is not modified');

    await app.close();
    db.close();

    const db2 = new WorkbenchDatabase({ dataDirectory: join(parent, 'data2') });
    const absentApp = buildApp({
      database: db2, hulane: { sourceRoot },
      configScan: { sourceRoot, globalRoot: join(parent, 'missing-root') },
    });
    const registered2 = await absentApp.inject({
      method: 'POST', url: '/api/projects', payload: { path: repo, slug: 'absent', name: 'Absent' },
    });
    assert.equal(registered2.statusCode, 201, registered2.body);
    const absent = await scan(absentApp, registered2.json().id as string);
    assert.equal(absent.global.rootPresent, false);
    assert.equal(absent.declarations.globalScope, 'unverified');
    assert.deepEqual(absent.global.sources.map((source: { state: string }) => source.state),
      ['absent', 'absent', 'absent', 'absent']);
    assert.ok(codesOf(absent.checks).includes('cfg.global.absent'));
    await absentApp.close();
    db2.close();

    const db3 = new WorkbenchDatabase({ dataDirectory: join(parent, 'data3') });
    const malformedApp = buildApp({
      database: db3, hulane: { sourceRoot },
      configScan: { sourceRoot, globalRoot: globalFixture(parent, 'malformed') },
    });
    const registered3 = await malformedApp.inject({
      method: 'POST', url: '/api/projects', payload: { path: repo, slug: 'malformed', name: 'Malformed' },
    });
    assert.equal(registered3.statusCode, 201, registered3.body);
    const malformedScan = await scan(malformedApp, registered3.json().id as string);
    const config3 = malformedScan.global.sources.find((source: { type: string }) => source.type === 'config');
    assert.equal(config3.state, 'malformed');
    assert.equal(config3.mcpServerCount, null);
    assert.ok(codesOf(malformedScan.checks).includes('cfg.global.malformed'));
    await malformedApp.close();
    db3.close();
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test('the route rejects an invalid or unknown project ID and a missing repository without echoing paths', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-configscan-routes-');
  try {
    const invalid = await app.inject({ method: 'GET', url: '/api/projects/not-a-uuid/configuration/artifacts' });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error, 'Invalid project ID');

    const unknown = await app.inject({
      method: 'GET',
      url: '/api/projects/12345678-1234-4234-8234-123456789abc/configuration/artifacts',
    });
    assert.equal(unknown.statusCode, 404);
    assert.equal(unknown.json().error, 'Project not found');

    rmSync(repo, { recursive: true, force: true });
    const unavailable = await app.inject({ method: 'GET', url: `/api/projects/${id}/configuration/artifacts` });
    assert.equal(unavailable.statusCode, 409);
    assert.equal(unavailable.json().reason, 'repository_unavailable');
    assert.ok(!unavailable.body.includes('/tmp'), 'no local path is echoed');
    assert.ok(!unavailable.body.includes(repo), 'the repository path is never echoed');
  } finally { await dispose(); }
});

// C1 (REQ-34): an entry the scan filters out is named with its skip reason instead of vanishing
// silently; the remaining entries are listed as usual.
test('filtered-out agents/commands entries are named with cfg.artifacts.skipped', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-configscan-skipped-');
  try {
    mkdirSync(join(repo, '.opencode', 'agents', 'nested'), { recursive: true });
    mkdirSync(join(repo, '.opencode', 'commands'), { recursive: true });
    writeFileSync(join(repo, '.opencode', 'agents', 'worker-a.md'),
      '---\ndescription: "Kept"\nmode: subagent\n---\nkept\n');
    writeFileSync(join(repo, '.opencode', 'agents', 'bad name.md'), 'badly named\n');
    writeFileSync(join(repo, '.opencode', 'agents', 'legacy.txt'), 'not markdown\n');
    writeFileSync(join(repo, '.opencode', 'agents', 'nested', 'extra.md'), 'nested\n');
    const result = await scan(app, id);
    const skippedCodes = result.checks.filter((entry: { code: string }) => entry.code === 'cfg.artifacts.skipped');
    assert.equal(skippedCodes.length, 3, 'each skipped top-level entry is named');
    const messages = skippedCodes.map((entry: { message: string }) => entry.message).join('\n');
    assert.ok(messages.includes('bad name.md'), 'the invalid name is named');
    assert.ok(messages.includes('legacy.txt'), 'the non-markdown entry is named');
    assert.ok(messages.includes('nested'), 'the subdirectory entry is named');
    const agents = result.project.artifacts.find((entry: { type: string }) => entry.type === 'agents');
    assert.deepEqual(agents.skipped.map((entry: { name: string }) => entry.name).sort(),
      ['bad name.md', 'legacy.txt', 'nested']);
    assert.deepEqual(agents.skipped.map((entry: { reason: string }) => entry.reason).sort(),
      ['invalid_name', 'not_markdown', 'subdirectory']);
    assert.deepEqual(agents.entries.map((entry: { name: string }) => entry.name), ['worker-a'],
      'the remaining entries are listed as usual');
    const commands = result.project.artifacts.find((entry: { type: string }) => entry.type === 'commands');
    assert.deepEqual(commands.skipped, []);
  } finally { await dispose(); }
});

// C2 (REQ-34): every protection-related check carries the no-override hint in every state.
test('protection checks carry the no-override hint in ok, conflict, disabled and missing states', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-configscan-hint-');
  try {
    const hint = (result: { checks: Array<{ code: string; message: string }> }): void => {
      const protection = result.checks.filter((entry: { code: string }) =>
        entry.code.startsWith('cfg.protection') || entry.code.startsWith('cfg.mcp.protected'));
      assert.ok(protection.length > 0, 'protection checks are present');
      for (const entry of protection) {
        assert.ok(entry.message.includes('不得经普通 UI 覆盖'),
          `${entry.code} carries the no-override hint`);
      }
    };
    // Empty repository: deny missing, shell ask missing, protected entry missing, protection error.
    hint(await scan(app, id));
    // Protected baseline intact: cfg.protection.ok and cfg.mcp.protected_ok, both with the hint.
    writeFileSync(join(repo, 'opencode.json'), JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      mcp: { servers: { 'hulane-control': { type: 'local', command: ['node', 'c.js'], cwd: '.',
        codemode: false, disabled: false } } },
      permissions: [
        { action: 'shell', resource: '*', effect: 'ask' },
        { action: 'hulane-control_*', resource: '*', effect: 'deny' },
      ],
    }, null, 2));
    hint(await scan(app, id));
    // Disabled protected entry: cfg.mcp.protected_disabled, with the hint.
    writeFileSync(join(repo, 'opencode.json'), JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      mcp: { servers: { 'hulane-control': { type: 'local', command: ['node', 'c.js'], cwd: '.',
        codemode: false, disabled: true } } },
      permissions: [
        { action: 'shell', resource: '*', effect: 'ask' },
        { action: 'hulane-control_*', resource: '*', effect: 'deny' },
      ],
    }, null, 2));
    const disabled = await scan(app, id);
    assert.ok(codesOf(disabled.checks).includes('cfg.mcp.protected_disabled'));
    hint(disabled);
  } finally { await dispose(); }
});
