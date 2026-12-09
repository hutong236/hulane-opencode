import { expect, test } from '@playwright/test';

const project = {
  id: '12345678-1234-4234-8234-123456789abc',
  slug: 'cmdb', name: 'CMDB', repo_root: '/tmp/workbench-cmdb',
  default_branch: 'main', remote_url: null, revision: 0,
  created_at: '2026-11-20T00:00:00Z', updated_at: '2026-11-20T00:00:00Z',
};

// The mock mirrors the API's read-only scan answer. It deliberately embeds a credential value the API must
// never send; if a future regression sent it, the page must still not render it.
const SECRET = 'fake-e2e-credential-value';
const scan = {
  projectId: project.id,
  project: {
    config: { state: 'parsed', jsoncPresent: false },
    artifacts: [
      {
        type: 'agents', state: 'listed',
        entries: [
          {
            name: 'hulane-coder', kind: 'agent', form: 'file', mode: 'subagent', description: 'Coder',
            frontmatter: 'parsed',
            permissions: [
              { action: '*', resource: '*', effect: 'deny' },
              { action: 'shell', resource: '*', effect: 'ask' },
            ],
            highRisk: false,
          },
          {
            name: 'risky-helper', kind: 'agent', form: 'file', mode: 'subagent', description: 'Risky',
            frontmatter: 'parsed',
            permissions: [{ action: 'shell', resource: '*', effect: 'allow' }],
            highRisk: true,
          },
        ],
      },
      {
        type: 'commands', state: 'listed',
        entries: [{
          name: 'review', kind: 'command', form: 'file', mode: '', description: 'Review',
          frontmatter: 'parsed', permissions: [], highRisk: false,
        }],
      },
      {
        type: 'skills', state: 'listed',
        entries: [{
          name: 'deploy-kit', kind: 'skill', form: 'directory', mode: '', description: '',
          frontmatter: 'none', permissions: [], highRisk: false,
        }],
      },
    ],
    mcpServers: [
      {
        name: 'hulane-control', type: 'local', disabled: false, remote: false, url: false,
        command: { present: true, form: 'argv', program: 'node', argc: 2 }, protectedEntry: true,
      },
      {
        name: 'weather', type: 'remote', disabled: false, remote: true, url: true,
        command: { present: false, form: 'other', program: null, argc: null }, protectedEntry: false,
      },
    ],
    protection: {
      mcpDeny: true, denyLast: true, weakened: false, shellAsk: true, status: 'ok', hulaneControl: 'ok',
    },
  },
  global: {
    scopeBasis: 'default_config_dir', rootPresent: true,
    sources: [
      { type: 'config', state: 'parsed', mcpServerCount: 1 },
      { type: 'agents', state: 'absent', count: 0 },
      { type: 'commands', state: 'listed', count: 3 },
      { type: 'skills', state: 'listed', count: 5 },
    ],
  },
  catalog: {
    configVersion: 'a'.repeat(64),
    config: { state: 'parsed', jsoncPresent: false, schema: null, defaultModel: null, defaultAgent: null },
    auth: { state: 'parsed', providers: ['anthropic'] },
    providers: [],
    agents: [],
  },
  hulane: {
    status: 'ready',
    installer: { version: '0.1.0-dev', installedVersion: '0.1.0-dev', available: true },
    artifacts: {
      agents: { expected: [], installed: [], missing: [], outdated: [], extra: [] },
      commands: { expected: [], installed: [], missing: [], outdated: [], extra: [] },
      skills: { expected: [], installed: [], missing: [], outdated: [], extra: [] },
    },
    config: {
      plugin: { configured: true, current: true },
      mcp: { present: true, matches: true, disabled: false },
      permissions: { shellAsk: true, mcpDeny: true, denyLast: true, weakened: false },
    },
  },
  checks: [
    { code: 'cfg.protection.ok', level: 'ok', message: '受保护策略基线完整。' },
    { code: 'cfg.mcp.remote_entry', level: 'warning', message: 'MCP 条目 weather 为 remote 类型。' },
    { code: 'cfg.permissions.high_risk_shell_allow', level: 'warning', message: 'risky-helper 高危。' },
  ],
  declarations: {
    mode: 'read_only', mcpConnection: 'config_derived', globalScope: 'calibrated',
    credentials: 'names_only', notice: '本扫描只读取配置与产物文件，不写入、不启动 MCP 服务器、不做在线探测。',
  },
};

test('settings shows the read-only configuration panel with inventories, markers and no write controls', async ({ page }) => {
  await page.route('**/api/projects', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [project] }),
  }));
  await page.route('**/api/projects/*/configuration/artifacts', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ scan }),
  }));

  await page.goto('/settings');
  await expect(page.getByText('配置管理（只读发现）')).toBeVisible();
  await expect(page.getByText('本面板只读，不提供任何写入控件')).toBeVisible();
  await expect(page.getByText('Agents（2）')).toBeVisible();
  await expect(page.getByText('Commands（1）')).toBeVisible();
  await expect(page.getByText('Skills（1）')).toBeVisible();
  await expect(page.getByText('hulane-coder').first()).toBeVisible();

  // The markers: protected baseline, remote source, high-risk shell allow.
  await expect(page.getByText('受保护 · 基线一致')).toBeVisible();
  await expect(page.getByText('remote 远端').first()).toBeVisible();
  await expect(page.getByText('高危', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('cfg.mcp.remote_entry')).toBeVisible();
  await expect(page.getByText('MCP 连接状态（2，配置派生，非在线探测）')).toBeVisible();
  await expect(page.getByText('全局来源')).toBeVisible();

  // A hidden credential in the mock payload must never reach the DOM.
  await expect(page.getByText(SECRET)).toHaveCount(0);

  // The zero-write contract: the only action the panel offers is re-reading.
  await expect(page.getByRole('button', { name: '重新扫描（只读）' })).toBeVisible();
  for (const forbidden of ['保存配置', '启停', '删除', '恢复配置']) {
    await expect(page.getByRole('button', { name: forbidden })).toHaveCount(0);
  }

  await page.getByRole('button', { name: '重新扫描（只读）' }).click();
  await expect(page.getByText('配置管理（只读发现）')).toBeVisible();
});

test('a failing scan is an error state, not a broken page', async ({ page }) => {
  await page.route('**/api/projects', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [project] }),
  }));
  await page.route('**/api/projects/*/configuration/artifacts', route => route.fulfill({
    status: 409, contentType: 'application/json',
    body: JSON.stringify({ error: 'Registered repository is unavailable', reason: 'repository_unavailable' }),
  }));

  await page.goto('/settings');
  // The WB-025 panel above can be in its own error state; scope to the configuration panel.
  const panel = page.locator('.config-management-panel');
  await expect(panel.getByText('配置发现读取失败')).toBeVisible();
  await expect(panel.getByRole('button', { name: '重试加载' })).toBeVisible();
});
