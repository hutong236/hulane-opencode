import { expect, test } from '@playwright/test';

const project = {
  id: '12345678-1234-4234-8234-123456789abc',
  slug: 'cmdb', name: 'CMDB', repo_root: '/tmp/workbench-cmdb',
  default_branch: 'main', remote_url: null, revision: 0,
  created_at: '2026-11-20T00:00:00Z', updated_at: '2026-11-20T00:00:00Z',
};

const model = {
  key: 'anthropic/claude-sonnet-4', provider: 'anthropic', id: 'claude-sonnet-4',
  name: 'Sonnet 4', source: 'project', available: true,
};

const catalog = {
  projectId: project.id,
  configVersion: 'a'.repeat(64),
  config: {
    state: 'parsed', jsoncPresent: false, schema: 'https://opencode.ai/config.json',
    defaultModel: model.key, defaultAgent: 'hulane-coder',
  },
  sources: [
    { id: 'project', priority: 300, kind: 'config', state: 'parsed', description: '项目 opencode.json' },
    { id: 'auth', priority: 200, kind: 'credentials', state: 'parsed', description: '凭据存储' },
    { id: 'hulane', priority: 150, kind: 'agents', state: 'available', description: 'Hulane Agent' },
    { id: 'builtin', priority: 100, kind: 'defaults', state: 'fallback', description: '内置默认' },
  ],
  providers: [{
    id: 'anthropic', name: 'anthropic', source: 'project', auth: 'configured', available: true,
    // A value the API must never send; if it did, the page must not render it either.
    options: { apiKey: 'fake-e2e-credential-value' },
    models: [model],
  }],
  models: [model],
  agents: [{
    id: 'hulane-coder', name: 'hulane-coder', source: 'hulane', mode: 'subagent',
    description: 'Coder', model: model.key, installed: true, configured: false, available: true, reason: null,
  }],
  auth: { state: 'parsed', providers: ['anthropic'] },
  compatibility: { verifiedVersion: '2.2.7', mode: 'read_only', notice: '只读取配置与 Agent 文件。' },
  checks: [{ code: 'provider.discovered', level: 'ok', message: '已发现 1 个 Provider。' }],
};

test('settings lists providers and Hulane agents, previews a selection, and never shows a credential', async ({ page }) => {
  await page.route('**/api/projects', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [project] }),
  }));
  await page.route('**/api/projects/*/configuration/catalog', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ catalog }),
  }));
  await page.route('**/api/projects/*/configuration/preview', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      preview: {
        model: model.key, agent: 'hulane-coder', configVersion: catalog.configVersion,
        appliesTo: 'new_run', persisted: false,
        checks: [{ code: 'selection.model_valid', level: 'ok', message: '模型可被选择。' }],
      },
    }),
  }));

  await page.goto('/settings');
  await expect(page.getByText('模型与 Agent 配置中心')).toBeVisible();
  await expect(page.getByText('只读取配置与 Agent 文件。')).toBeVisible();
  await expect(page.getByText(model.key).first()).toBeVisible();
  await expect(page.getByText('hulane-coder').first()).toBeVisible();
  await expect(page.getByText('fake-e2e-credential-value')).toHaveCount(0);

  await page.getByRole('button', { name: '验证选择' }).click();
  await expect(page.getByText('选择格式有效')).toBeVisible();
  await expect(page.getByText('仅预览，尚未写入配置或创建 Run。')).toBeVisible();
});

test('an unavailable provider is shown as a diagnostic instead of a usable model', async ({ page }) => {
  const unavailable = {
    ...catalog,
    providers: [{
      ...catalog.providers[0],
      auth: 'missing', available: false,
      models: [{ ...model, available: false }],
    }],
    models: [{ ...model, available: false }],
    checks: [{ code: 'model.default_unavailable', level: 'warning', message: '默认模型缺少可用凭据。' }],
  };
  await page.route('**/api/projects', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [project] }),
  }));
  await page.route('**/api/projects/*/configuration/catalog', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ catalog: unavailable }),
  }));
  await page.goto('/settings');
  await expect(page.getByText('默认模型缺少可用凭据。')).toBeVisible();
  await expect(page.getByLabel('模型 anthropic/claude-sonnet-4 不可用')).toBeVisible();
});
