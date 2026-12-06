import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApiError, decodeModelCatalog, getModelCatalog, previewModelSelection,
} from '../src/api/client.ts';

const PROJECT_ID = '12345678-1234-4234-8234-123456789abc';

function catalogPayload() {
  return {
    projectId: PROJECT_ID,
    configVersion: 'a'.repeat(64),
    config: {
      state: 'parsed', jsoncPresent: false, schema: 'https://opencode.ai/config.json',
      defaultModel: 'anthropic/claude-sonnet-4', defaultAgent: 'hulane-coder',
    },
    sources: [
      { id: 'project', priority: 300, kind: 'config', state: 'parsed', description: '项目 opencode.json' },
      { id: 'auth', priority: 200, kind: 'credentials', state: 'parsed', description: '凭据存储' },
      { id: 'hulane', priority: 150, kind: 'agents', state: 'available', description: 'Hulane Agent' },
      { id: 'builtin', priority: 100, kind: 'defaults', state: 'fallback', description: '内置默认' },
    ],
    providers: [
      {
        id: 'anthropic', name: 'anthropic', source: 'project', auth: 'configured', available: true,
        models: [
          {
            key: 'anthropic/claude-sonnet-4', provider: 'anthropic', id: 'claude-sonnet-4',
            name: 'Sonnet 4', source: 'project', available: true,
          },
        ],
      },
    ],
    models: [
      {
        key: 'anthropic/claude-sonnet-4', provider: 'anthropic', id: 'claude-sonnet-4',
        name: 'Sonnet 4', source: 'project', available: true,
      },
    ],
    agents: [
      {
        id: 'hulane-coder', name: 'hulane-coder', source: 'hulane', mode: 'subagent',
        description: 'Coder', model: 'anthropic/claude-sonnet-4', installed: true, configured: false,
        available: true, reason: null,
      },
    ],
    auth: { state: 'parsed', providers: ['anthropic'] },
    compatibility: { verifiedVersion: '2.2.7', mode: 'read_only', notice: '只读' },
    checks: [{ code: 'provider.discovered', level: 'ok', message: '发现 1 个 Provider。' }],
  };
}

test('the catalog decoder accepts a complete answer and normalizes source priority', () => {
  const catalog = decodeModelCatalog(catalogPayload());
  assert.equal(catalog.projectId, PROJECT_ID);
  assert.equal(catalog.providers.length, 1);
  assert.equal(catalog.providers[0].models[0].key, 'anthropic/claude-sonnet-4');
  assert.equal(catalog.agents[0].source, 'hulane');
  assert.deepEqual(catalog.sources.map(source => source.priority), [300, 200, 150, 100]);
  assert.throws(() => decodeModelCatalog({ ...catalogPayload(), configVersion: 'not-a-hash' }));
  assert.throws(() => decodeModelCatalog({
    ...catalogPayload(),
    providers: [{ ...catalogPayload().providers[0], models: [{ ...catalogPayload().models[0], provider: 'other' }] }],
  }));
  assert.throws(() => decodeModelCatalog({ ...catalogPayload(), agents: [catalogPayload().agents[0], catalogPayload().agents[0]] }));
});

test('the catalog request is rejected when the answer is not a catalog', async () => {
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ catalog: { projectId: 'broken' } }), { status: 200 });
    await assert.rejects(getModelCatalog(PROJECT_ID), /结构不正确/);
    globalThis.fetch = async () => new Response('not json', { status: 200 });
    await assert.rejects(getModelCatalog(PROJECT_ID), /无效 JSON/);
    globalThis.fetch = async () => new Response('{}', { status: 500 });
    await assert.rejects(getModelCatalog(PROJECT_ID), (error: unknown) => error instanceof ApiError && error.status === 500);
  } finally { globalThis.fetch = oldFetch; }
});

test('a selection preview returns the accepted values, and a refusal names its reason', async () => {
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      preview: {
        model: 'anthropic/claude-sonnet-4', agent: 'hulane-coder', configVersion: 'a'.repeat(64),
        appliesTo: 'new_run', persisted: false,
        checks: [{ code: 'selection.model_valid', level: 'ok', message: '模型可被选择。' }],
      },
    }), { status: 200 });
    const preview = await previewModelSelection(PROJECT_ID, { model: 'anthropic/claude-sonnet-4', agent: 'hulane-coder' });
    assert.equal(preview.model, 'anthropic/claude-sonnet-4');
    assert.equal(preview.agent, 'hulane-coder');
    assert.equal(preview.appliesTo, 'new_run');
    assert.equal(preview.persisted, false);

    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Invalid model or agent selection', reason: 'unknown_model' }), { status: 400 });
    await assert.rejects(previewModelSelection(PROJECT_ID, { model: 'unknown/model' }),
      (error: unknown) => error instanceof ApiError && error.status === 400 && /不在已发现的列表中/.test(error.message));

    globalThis.fetch = async () => new Response(JSON.stringify({
      preview: { model: 'bad', agent: null, configVersion: 'a'.repeat(64), appliesTo: 'new_run', persisted: false, checks: [] },
    }), { status: 200 });
    await assert.rejects(previewModelSelection(PROJECT_ID, { model: 'anthropic/claude-sonnet-4' }), /结构不正确/);
  } finally { globalThis.fetch = oldFetch; }
});
