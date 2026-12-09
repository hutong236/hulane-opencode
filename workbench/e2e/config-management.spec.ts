import { expect, test, type Page } from '@playwright/test';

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
        type: 'agents', state: 'listed', skipped: [{ name: 'draft scratch.md', reason: 'invalid_name' }],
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
        type: 'commands', state: 'listed', skipped: [],
        entries: [{
          name: 'review', kind: 'command', form: 'file', mode: '', description: 'Review',
          frontmatter: 'parsed', permissions: [], highRisk: false,
        }],
      },
      {
        type: 'skills', state: 'listed', skipped: [],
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
    { code: 'cfg.protection.ok', level: 'ok', message: '受保护策略基线完整。受保护策略不得经普通 UI 覆盖。' },
    { code: 'cfg.artifacts.skipped', level: 'warning', message: '条目 draft scratch.md 未列入清单：文件名不合法。' },
    { code: 'cfg.mcp.remote_entry', level: 'warning', message: 'MCP 条目 weather 为 remote 类型。' },
    { code: 'cfg.permissions.high_risk_shell_allow', level: 'warning', message: 'risky-helper 高危。' },
  ],
  declarations: {
    mode: 'read_only', mcpConnection: 'config_derived', globalScope: 'calibrated',
    credentials: 'names_only', notice: '本扫描只读取配置与产物文件，不写入、不启动 MCP 服务器、不做在线探测。',
  },
};

const draft = (revision: number, content: Record<string, unknown>) => ({
  projectId: project.id, revision, content,
  baselineSha256: 'b'.repeat(64),
  createdAt: '2026-12-09T10:00:00.000Z', updatedAt: '2026-12-09T10:05:00.000Z',
  persistence: 'in_process_restart_discards',
});

const cleanDiff = {
  baselineSha256: 'b'.repeat(64),
  currentSha256: 'c'.repeat(64),
  conflict: false,
  changes: [{ op: 'updated', path: '/model', before: 'old-model', after: 'new-model' }],
  summary: { added: 0, updated: 1, removed: 0 },
  protection: { evaluable: true, refusalReasons: [] },
};

const backups = {
  backups: [
    { file: 'opencode.json.hulane-opencode.bak.1733740000000', timestamp: 1733740000000, sha256: 'd'.repeat(64) },
    { file: 'opencode.json.hulane-opencode.bak.1733730000000', timestamp: 1733730000000, sha256: 'e'.repeat(64) },
  ],
  currentSha256: 'c'.repeat(64),
};

const draftJson = JSON.stringify({ model: 'new-model' });

// The CP3 (REQ-35) host-layer probe answer: held, one status per configured entry, plus the fixed
// boundary declarations the page renders verbatim. No error text, no path, no credential.
const probe = {
  probe: {
    held: true, reason: 'held',
    servers: [
      { name: 'hulane-control', status: 'connected' },
      { name: 'weather', status: 'connected' },
    ],
    declarations: {
      mode: 'read_only', hostLayer: 'opencode_mcp_list', configDerivedState: 'separate_surface',
      processEffects: 'none', commandExecution: 'none', credentials: 'none',
      notice: '活性探测为只读查询：仅当工作台持有该项目的 OpenCode 服务时经宿主只读列表接口逐条目返回宿主状态。',
    },
  },
};

const mcpDraftJson = JSON.stringify({
  model: 'anthropic/claude-sonnet-4',
  mcp: { servers: {
    'hulane-control': { type: 'local', command: ['node', 'control.js'], disabled: false },
    weather: { type: 'remote', url: 'https://mcp.example.invalid/v1', disabled: false },
  } },
  permissions: [
    { action: 'shell', resource: '*', effect: 'ask' },
    { action: 'hulane-control_*', resource: '*', effect: 'deny' },
  ],
});

async function mockDiscovery(page: Page): Promise<void> {
  await page.route('**/api/projects', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [project] }),
  }));
  await page.route('**/api/projects/*/configuration/artifacts', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ scan }),
  }));
  await page.route('**/api/projects/*/configuration/mcp-probe', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(probe),
  }));
}

test('settings shows the discovery panel with protection hints and the guarded CP2 write controls', async ({ page }) => {
  await mockDiscovery(page);
  await page.route('**/api/projects/*/configuration/draft', route => route.fulfill({
    status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no draft', reason: 'no_draft' }),
  }));
  await page.route('**/api/projects/*/configuration/backups', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(backups),
  }));

  await page.goto('/settings');
  await expect(page.getByText('配置管理', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Agents（2）')).toBeVisible();
  await expect(page.getByText('hulane-coder').first()).toBeVisible();

  // C1: the skipped entry is named, not silently dropped.
  await expect(page.getByText('draft scratch.md').first()).toBeVisible();
  // C2: the no-override hint is visible in every protection state the page renders.
  await expect(page.getByText('受保护条目不得经普通 UI 覆盖').first()).toBeVisible();
  await expect(page.getByText(
    '受保护策略基线完整：hulane-control_* 最终 deny 与 shell-ask 齐备，无削弱规则。受保护策略不得经普通 UI 覆盖。')).toBeVisible();
  await expect(page.getByLabel(/受保护 · 基线一致/)).toBeVisible();

  // A hidden credential in the mock payload must never reach the DOM.
  await expect(page.getByText(SECRET)).toHaveCount(0);

  // CP2 is delivered: the guarded draft/save controls exist; CP3 (REQ-35) adds the probe read and the
  // non-protected start/stop toggles.
  const panel = page.locator('.config-management-panel');
  await expect(panel.getByText('配置草稿与受控保存（WB-026 CP2）')).toBeVisible();
  for (const name of ['创建配置草稿', '读取配置差异', '受控保存到磁盘', '丢弃配置草稿', '读取备份列表']) {
    await expect(panel.getByRole('button', { name })).toBeVisible();
  }

  // CP3: the two state surfaces are named apart — the configuration-derived column and the host column
  // — and the probe answer renders per entry, with the boundary statement in plain sight. Before the
  // probe is read, every row says 未探测, not a state.
  await expect(panel.getByText('配置派生状态 ≠ 宿主活性状态')).toBeVisible();
  await expect(panel.getByRole('button', { name: '探测宿主活性（只读）' })).toBeVisible();
  await expect(panel.getByLabel('宿主状态 weather 未探测')).toBeVisible();
  await panel.getByRole('button', { name: '探测宿主活性（只读）' }).click();
  await expect(panel.getByText('已探测 · 持有 OpenCode 服务（2 条）')).toBeVisible();
  await expect(panel.getByLabel('宿主状态 weather 宿主 connected')).toBeVisible();
  await expect(panel.getByLabel('宿主状态 hulane-control 宿主 connected')).toBeVisible();

  // The start/stop inversion (REQ-35): the protected row has NO switch anywhere; the non-protected row
  // has its own, scoped per row.
  const protectedRow = page.getByRole('row', { name: /hulane-control/ });
  const weatherRow = page.getByRole('row', { name: /weather/ });
  await expect(protectedRow.getByRole('switch')).toHaveCount(0);
  await expect(weatherRow.getByRole('switch', { name: '启停 weather' })).toBeVisible();

  // The save button starts disabled: the diff must be presented before a save is even offered.
  await expect(panel.getByRole('button', { name: '受控保存到磁盘' })).toBeDisabled();

  // The backup list renders timestamp, bare file name and content hash.
  await panel.getByRole('button', { name: '读取备份列表' }).click();
  await expect(panel.getByText('opencode.json.hulane-opencode.bak.1733740000000')).toBeVisible();
  await expect(panel.getByText(`${'d'.repeat(12)}…`)).toBeVisible();
});

test('the draft flow runs create, diff presentation and a refused save with its fixed reason', async ({ page }) => {
  await mockDiscovery(page);
  let revision = 0;
  await page.route('**/api/projects/*/configuration/draft', async (route) => {
    if (route.request().method() === 'POST') {
      revision = 1;
      return route.fulfill({ status: 201, contentType: 'application/json',
        body: JSON.stringify({ draft: draft(1, JSON.parse(draftJson)) }) });
    }
    if (route.request().method() === 'GET') {
      return route.fulfill({ status: revision === 0 ? 404 : 200, contentType: 'application/json',
        body: JSON.stringify(revision === 0 ? { error: 'no draft', reason: 'no_draft' }
          : { draft: draft(revision, JSON.parse(draftJson)) }) });
    }
    return route.fulfill({ status: 405, contentType: 'application/json', body: '{}' });
  });
  await page.route('**/api/projects/*/configuration/diff', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ diff: cleanDiff }),
  }));
  // The save engine refuses: the fixed reason must be presented, and the page must not break.
  await page.route('**/api/projects/*/configuration/save', route => route.fulfill({
    status: 400, contentType: 'application/json',
    body: JSON.stringify({ error: 'The hulane-control_* final deny rule must not be deleted',
      reason: 'protected_deny_deleted' }),
  }));

  await page.goto('/settings');
  const panel = page.locator('.config-management-panel');
  await expect(panel.getByText('无草稿', { exact: true })).toBeVisible();

  await page.getByLabel('配置草稿内容').fill(draftJson);
  await panel.getByRole('button', { name: '创建配置草稿' }).click();
  await expect(panel.getByText('草稿已创建；保存前请先读取差异')).toBeVisible();
  await expect(panel.getByText('草稿（未改动）', { exact: true })).toBeVisible();

  // A local edit flips the state to dirty.
  await page.getByLabel('配置草稿内容').fill(JSON.stringify({ model: 'edited-model' }));
  await expect(panel.getByText('草稿（本地改动）', { exact: true })).toBeVisible();

  // The diff is presented path by path before a save is possible.
  await panel.getByRole('button', { name: '读取配置差异' }).click();
  await expect(panel.getByText('/model')).toBeVisible();
  await expect(panel.getByText('old-model')).toBeVisible();
  await expect(panel.getByText('new-model')).toBeVisible();
  const save = panel.getByRole('button', { name: '受控保存到磁盘' });
  await expect(save).toBeEnabled();

  await save.click();
  await expect(panel.getByText('操作被拒绝（固定原因）')).toBeVisible();
  await expect(panel.getByText('保护键拒绝：不得删除 hulane-control_* 最终 deny 规则')).toBeVisible();
  // The refusal leaves the page intact and the draft session usable.
  await expect(panel.getByText('已被拒绝', { exact: true })).toBeVisible();
  await expect(page.getByText('配置管理', { exact: true }).first()).toBeVisible();
});

test('the restore flow presents a conflict refusal with its fixed reason and keeps the page intact', async ({ page }) => {
  await mockDiscovery(page);
  await page.route('**/api/projects/*/configuration/draft', route => route.fulfill({
    status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no draft', reason: 'no_draft' }),
  }));
  await page.route('**/api/projects/*/configuration/backups', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(backups),
  }));
  await page.route('**/api/projects/*/configuration/restore', route => route.fulfill({
    status: 409, contentType: 'application/json',
    body: JSON.stringify({ error: 'The configuration file changed since it was read', reason: 'baseline_conflict' }),
  }));

  await page.goto('/settings');
  const panel = page.locator('.config-management-panel');
  await panel.getByRole('button', { name: '读取备份列表' }).click();
  await expect(panel.getByText('opencode.json.hulane-opencode.bak.1733740000000')).toBeVisible();
  await panel.getByRole('button', { name: /恢复备份/ }).first().click();
  await expect(panel.getByText('配置文件在基线之后被外部修改；请重新读取差异后再操作')).toBeVisible();
  await expect(page.getByText('配置管理', { exact: true }).first()).toBeVisible();
  await expect(panel.getByText('配置草稿与受控保存（WB-026 CP2）')).toBeVisible();
});

test('a failing scan is an error state, not a broken page', async ({ page }) => {
  await page.route('**/api/projects', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [project] }),
  }));
  await page.route('**/api/projects/*/configuration/artifacts', route => route.fulfill({
    status: 409, contentType: 'application/json',
    body: JSON.stringify({ error: 'Registered repository is unavailable', reason: 'repository_unavailable' }),
  }));
  await page.route('**/api/projects/*/configuration/draft', route => route.fulfill({
    status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no draft', reason: 'no_draft' }),
  }));
  await page.route('**/api/projects/*/configuration/backups', route => route.fulfill({
    status: 409, contentType: 'application/json',
    body: JSON.stringify({ error: 'Registered repository is unavailable', reason: 'repository_unavailable' }),
  }));

  await page.goto('/settings');
  // The WB-025 panel above can be in its own error state; scope to the configuration panel.
  const panel = page.locator('.config-management-panel');
  await expect(panel.getByText('配置发现读取失败')).toBeVisible();
  await expect(panel.getByRole('button', { name: '重试加载' })).toBeVisible();
});

test('the non-protected MCP toggle edits the draft, walks the diff and saves with a backup', async ({ page }) => {
  await mockDiscovery(page);
  const mcpDraft = JSON.parse(mcpDraftJson) as Record<string, unknown>;
  await page.route('**/api/projects/*/configuration/draft', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ draft: draft(3, mcpDraft) }),
  }));
  await page.route('**/api/projects/*/configuration/diff', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ diff: {
      baselineSha256: 'b'.repeat(64), currentSha256: 'c'.repeat(64), conflict: false,
      changes: [{ op: 'updated', path: '/mcp/servers/weather/disabled', before: false, after: true }],
      summary: { added: 0, updated: 1, removed: 0 },
      protection: { evaluable: true, refusalReasons: [] },
    } }),
  }));
  await page.route('**/api/projects/*/configuration/save', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      saved: true, contentSha256: 'f'.repeat(64),
      backupFile: 'opencode.json.hulane-opencode.bak.1733740000000', draftDiscarded: true,
    }),
  }));

  await page.goto('/settings');
  const panel = page.locator('.config-management-panel');
  await expect(panel.getByRole('switch', { name: '启停 weather' })).toBeVisible();

  // The toggle is an edit of the draft text only: the notice says so, and no save happened.
  await panel.getByRole('switch', { name: '启停 weather' }).click();
  await expect(panel.getByText('已把 weather 的 disabled 改为 true（仅草稿）；保存前请先读取差异并确认无拒绝'))
    .toBeVisible();
  await expect(panel.getByText('草稿（本地改动）', { exact: true })).toBeVisible();

  // The diff is presented before the save is even offered, exactly as for a typed edit.
  await panel.getByRole('button', { name: '读取配置差异' }).click();
  await expect(panel.getByText('/mcp/servers/weather/disabled')).toBeVisible();
  const save = panel.getByRole('button', { name: '受控保存到磁盘' });
  await expect(save).toBeEnabled();

  await save.click();
  await expect(panel.getByText(/保存完成；内容哈希 ffffffffffff；备份 opencode\.json\.hulane-opencode\.bak\.1733740000000/))
    .toBeVisible();
  // The protected row never offered a switch at any point of the flow.
  await expect(page.getByRole('row', { name: /hulane-control/ }).getByRole('switch')).toHaveCount(0);
});
