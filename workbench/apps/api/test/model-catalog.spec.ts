import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';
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

const HULANE_AGENTS = [
  'hulane-build-checker', 'hulane-coder', 'hulane-design-critic', 'hulane-designer',
  'hulane-orchestrator', 'hulane-planner', 'hulane-reviewer', 'hulane-tester',
] as const;

function hulaneSource(parent: string): string {
  const root = join(parent, 'hulane-source');
  const agents = join(root, 'opencode', 'agents');
  mkdirSync(agents, { recursive: true });
  for (const id of HULANE_AGENTS) {
    writeFileSync(join(agents, `${id}.md`),
      `---\ndescription: "Fixture ${id}"\nmode: subagent\n---\n\nFixture body for ${id}.\n`);
  }
  return root;
}

async function setup(prefix: string) {
  const temp = mkdtempSync(fixturePrefix(prefix));
  const db = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const sourceRoot = hulaneSource(temp);
  const authFile = join(temp, 'auth.json');
  const app = buildApp({ database: db, modelCatalog: { hulaneSourceRoot: sourceRoot, authFile } });
  const repo = repository(temp, 'target');
  const registered = await app.inject({
    method: 'POST', url: '/api/projects', payload: { path: repo, slug: 'target', name: 'Target' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  return {
    temp, app, db, repo, authFile, sourceRoot, id: registered.json().id as string,
    dispose: async () => { await app.close(); db.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

const configPathOf = (repo: string) => join(repo, 'opencode.json');

test('the catalog lists configured providers, models and Hulane agents without exposing credentials', async () => {
  const { app, repo, authFile, id, dispose } = await setup('wb-api-model-catalog-');
  const configPath = configPathOf(repo);
  const secretConfig = 'fake-config-credential-value';
  const secretAuth = 'fake-auth-credential-value';
  const configText = `${JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    model: 'anthropic/claude-sonnet-4',
    default_agent: 'hulane-coder',
    agent: {
      'code-reviewer': { description: 'Reviews changes', mode: 'subagent', model: 'openai/gpt-5' },
    },
    provider: {
      anthropic: {
        options: { apiKey: secretConfig },
        models: { 'claude-sonnet-4': { name: 'Sonnet 4' }, 'claude-haiku-4': { name: 'Haiku 4' } },
      },
      openai: { options: { apiKey: secretConfig }, models: { 'gpt-5': {} } },
      local: { options: { baseURL: 'http://127.0.0.1:11434/v1' }, models: { llama: {} } },
    },
  }, null, 2)}\n`;
  writeFileSync(configPath, configText);
  writeFileSync(authFile, JSON.stringify({ openai: { type: 'api', key: secretAuth } }));
  mkdirSync(join(repo, '.opencode', 'agents'), { recursive: true });
  writeFileSync(join(repo, '.opencode', 'agents', 'hulane-coder.md'),
    '---\ndescription: "Installed coder"\nmode: subagent\n---\n\nInstalled fixture body.\n');

  try {
    const response = await app.inject({ method: 'GET', url: `/api/projects/${id}/configuration/catalog` });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.body.includes(secretConfig), false, 'a provider option value is not returned');
    assert.equal(response.body.includes(secretAuth), false, 'a credential-store value is not returned');
    const catalog = response.json().catalog;
    assert.match(catalog.configVersion, /^[0-9a-f]{64}$/);
    assert.equal(catalog.config.state, 'parsed');
    assert.equal(catalog.config.defaultModel, 'anthropic/claude-sonnet-4');
    assert.equal(catalog.config.defaultAgent, 'hulane-coder');
    assert.deepEqual(catalog.sources.map((source: { id: string; priority: number }) => [source.id, source.priority]),
      [['project', 300], ['auth', 200], ['hulane', 150], ['builtin', 100]]);
    assert.deepEqual(catalog.providers.map((provider: { id: string }) => provider.id), ['anthropic', 'local', 'openai']);
    const anthropic = catalog.providers.find((provider: { id: string }) => provider.id === 'anthropic');
    assert.equal(anthropic.auth, 'configured');
    assert.equal(anthropic.available, true);
    assert.deepEqual(anthropic.models.map((model: { key: string }) => model.key),
      ['anthropic/claude-haiku-4', 'anthropic/claude-sonnet-4']);
    assert.equal(anthropic.models[1].name, 'Sonnet 4');
    const local = catalog.providers.find((provider: { id: string }) => provider.id === 'local');
    assert.equal(local.auth, 'not_required');
    assert.equal(local.available, true);
    assert.equal(catalog.auth.state, 'parsed');
    assert.deepEqual(catalog.auth.providers, ['openai']);
    assert.equal(catalog.models.length, 4);
    assert.equal(catalog.agents.filter((agent: { source: string }) => agent.source === 'hulane').length, 8);
    const coder = catalog.agents.find((agent: { id: string }) => agent.id === 'hulane-coder');
    assert.equal(coder.installed, true);
    assert.equal(coder.available, true);
    assert.equal(coder.description, 'Installed coder');
    const uninstalled = catalog.agents.find((agent: { id: string }) => agent.id === 'hulane-tester');
    assert.equal(uninstalled.installed, false);
    assert.equal(uninstalled.available, false);
    assert.equal(uninstalled.reason, 'not_installed');
    const configured = catalog.agents.find((agent: { id: string }) => agent.id === 'code-reviewer');
    assert.equal(configured.configured, true);
    assert.equal(configured.available, true);
    assert.equal(configured.model, 'openai/gpt-5');
    assert.equal(catalog.checks.some((entry: { code: string; level: string }) =>
      entry.code === 'model.default_unknown'), false, 'the default model is known');

    const preview = await app.inject({
      method: 'POST', url: `/api/projects/${id}/configuration/preview`,
      payload: { model: 'openai/gpt-5', agent: 'hulane-coder' },
    });
    assert.equal(preview.statusCode, 200, preview.body);
    const result = preview.json().preview;
    assert.equal(result.model, 'openai/gpt-5');
    assert.equal(result.agent, 'hulane-coder');
    assert.equal(result.appliesTo, 'new_run');
    assert.equal(result.persisted, false);
    assert.equal(result.configVersion, catalog.configVersion);
    assert.equal(readFileSync(configPath, 'utf8'), configText, 'the preview leaves the project configuration alone');
  } finally { await dispose(); }
});

test('malformed and JSONC-only configuration is diagnosed without being rewritten', async () => {
  const { app, repo, id, dispose } = await setup('wb-api-model-catalog-broken-');
  const configPath = configPathOf(repo);
  const jsoncPath = join(repo, 'opencode.jsonc');
  try {
    writeFileSync(configPath, '{ "provider": {\n');
    const malformedResponse = await app.inject({ method: 'GET', url: `/api/projects/${id}/configuration/catalog` });
    assert.equal(malformedResponse.statusCode, 200, malformedResponse.body);
    const malformed = malformedResponse.json().catalog;
    assert.equal(malformed.config.state, 'malformed');
    assert.equal(malformed.providers.length, 0);
    assert.ok(malformed.checks.some((entry: { code: string; level: string }) =>
      entry.code === 'config.malformed' && entry.level === 'error'));
    assert.equal(readFileSync(configPath, 'utf8'), '{ "provider": {\n', 'the malformed file is left alone');

    rmSync(configPath);
    writeFileSync(jsoncPath, '{}\n');
    const jsonc = (await app.inject({ method: 'GET', url: `/api/projects/${id}/configuration/catalog` })).json().catalog;
    assert.equal(jsonc.config.state, 'jsonc_only');
    assert.equal(jsonc.config.jsoncPresent, true);
    assert.ok(jsonc.checks.some((entry: { code: string }) =>
      entry.code === 'config.jsonc_only'), 'the ignored JSONC file is named');

    rmSync(jsoncPath);
    const absent = (await app.inject({ method: 'GET', url: `/api/projects/${id}/configuration/catalog` })).json().catalog;
    assert.equal(absent.config.state, 'absent');
    assert.ok(absent.checks.some((entry: { code: string }) => entry.code === 'provider.none'));
  } finally { await dispose(); }
});

test('unknown, unavailable and malformed selections are refused and the boundary values are reported', async () => {
  const { app, repo, authFile, id, dispose } = await setup('wb-api-model-catalog-reject-');
  const configPath = configPathOf(repo);
  try {
    // A readable credential store that names no provider makes an absent credential a provable one.
    writeFileSync(authFile, '{}\n');
    writeFileSync(configPath, `${JSON.stringify({
      model: 'missing/provider-model',
      provider: {
        empty: { models: {} },
        broken: { models: ['not-an-object'] },
        offline: { models: { model: {} } },
      },
    }, null, 2)}\n`);
    const catalog = (await app.inject({ method: 'GET', url: `/api/projects/${id}/configuration/catalog` })).json().catalog;
    assert.ok(catalog.checks.some((entry: { code: string }) => entry.code === 'provider.no_models'));
    assert.ok(catalog.checks.some((entry: { code: string }) => entry.code === 'model.default_unknown'));
    const offline = catalog.providers.find((provider: { id: string }) => provider.id === 'offline');
    assert.equal(offline.auth, 'missing');
    assert.equal(offline.available, false);
    assert.equal(offline.models[0].available, false);

    const cases: Array<[unknown, string]> = [
      [{ model: 'no-separator' }, 'invalid_model'],
      [{ model: 'nope/nope' }, 'unknown_model'],
      [{ model: 'offline/model' }, 'model_unavailable'],
      [{ agent: 'bad/agent' }, 'invalid_agent'],
      [{ agent: 'does-not-exist' }, 'unknown_agent'],
      [{ agent: 'hulane-tester' }, 'agent_unavailable'],
      [{ model: 42 }, 'invalid_model'],
      [null, 'invalid_request'],
    ];
    for (const [payload, reason] of cases) {
      const response = await app.inject({ method: 'POST', url: `/api/projects/${id}/configuration/preview`, payload: payload as never });
      assert.equal(response.statusCode, 400, `${JSON.stringify(payload)} → ${response.body}`);
      assert.equal(response.json().reason, reason);
    }

    const invalidId = await app.inject({ method: 'GET', url: '/api/projects/not-an-id/configuration/catalog' });
    assert.equal(invalidId.statusCode, 400);
    const missing = await app.inject({
      method: 'GET', url: '/api/projects/99999999-9999-4999-8999-999999999999/configuration/catalog',
    });
    assert.equal(missing.statusCode, 404);

    rmSync(repo, { recursive: true, force: true });
    const gone = await app.inject({ method: 'GET', url: `/api/projects/${id}/configuration/catalog` });
    assert.equal(gone.statusCode, 409);
    assert.equal(gone.json().reason, 'repository_unavailable');
    assert.equal(existsSync(configPath), false);
  } finally { await dispose(); }
});
