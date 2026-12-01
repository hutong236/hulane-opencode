import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * The acceptance example of WB-007 on the real stack: three registered projects with their tags and interfaces, a
 * requirement whose environment names them, and the real page recommending all three with reasons. Nothing under
 * /api is mocked; no OpenCode CLI and no model is needed — the rules are deterministic.
 */
test.describe.configure({ mode: 'serial', timeout: 120_000 });

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address();
    const port = address && typeof address === 'object' ? address.port : 0;
    probe.close(() => resolve(port));
  });
});

let api: { port: number; origin: string; stop(): Promise<void> } | undefined;
let dataDirectory: string | undefined;
const apiJson = async (method: string, path: string, payload?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${api!.origin}${path}`, {
    method, headers: { 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

test.beforeAll(async () => {
  const workbenchRoot = dirname(test.info().config.configFile!);
  dataDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-impact-'));
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/server.ts'], {
    cwd: workbenchRoot,
    env: { ...process.env, WORKBENCH_HOST: '127.0.0.1', WORKBENCH_API_PORT: String(port), WORKBENCH_DATA_DIR: dataDirectory },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  process.on('exit', () => child.kill('SIGKILL'));
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null) throw new Error('API exited during startup');
    try { if ((await fetch(`${origin}/api/health`)).ok) break; } catch { /* not listening yet */ }
    if (attempt === 300) { child.kill('SIGKILL'); throw new Error('API did not become healthy'); }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  api = { port, origin, stop: async () => { child.kill('SIGTERM'); await exited; } };
});
test.afterAll(async () => {
  await api?.stop();
  if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
});

test('the environment example recommends the three projects with reasons, reviewed on the page', async ({ page }) => {
  await openProjects(page);
  // Three projects, each with its tags and the interface paths the rules match against.
  // macOS's /var is a symlink; the repository root must be the resolved real path.
  const realData = realpathSync(dataDirectory!);
  const signals: Array<[string, string, string, string[], string[], string[]]> = [
    ['cmdb', 'CMDB', join(realData, 'cmdb'), ['cmdb', 'asset-model'], ['mysql'], ['/api/assets/*']],
    ['automation', 'Automation', join(realData, 'automation'), ['automation'], [], ['/api/deploy/*']],
    ['monitoring', 'Monitoring', join(realData, 'monitoring'), ['monitoring'], [], ['/api/metrics/*']],
  ];
  const ids: Record<string, string> = {};
  for (const [slug, name, root, capability, dependency, interfaces] of signals) {
    mkdirSync(root, { recursive: true });
    execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
    execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'init']);
    const registered = await apiJson('POST', '/api/projects', { path: root, slug, name });
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);
    ids[slug] = registered.body.id;
    const tagged = await apiJson('PUT', `/api/projects/${ids[slug]}/tags`, {
      capability, dependency, expectedRevision: 1,
    });
    expect(tagged.status, JSON.stringify(tagged.body)).toBe(200);
    for (const path of interfaces) {
      const added = await apiJson('POST', `/api/projects/${ids[slug]}/interfaces`, { path });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
    }
  }

  // The requirement: the environment field names what the three projects provide and expose.
  // The create route takes a flat body: the requirement key, the content fields and the audit fields together.
  const created = await apiJson('POST', '/api/requirements', {
    requirementKey: 'REQ-901',
    title: '资产扩容与发布', background: '背景', goal: '目标', scope: '范围', risk: '低', priority: 'high',
    environment: '扩容依赖 MySQL 8 与 Redis；发布经由 Automation 的 /api/deploy/pipeline 触发，指标由 Monitoring 的 /api/metrics/node 采集',
    acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }],
    actor: 'alice', summary: '初稿',
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);

  // The page: the routes are already forwarded; go to the requirements center and run the analysis from the row.
  await page.goto('/requirements');
  await expect(page.getByText('API 已连接')).toBeVisible();
  await page.getByRole('button', { name: '影响分析 REQ-901' }).click();
  const panel = page.getByLabel('需求 REQ-901 的影响分析');
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel('影响候选列表')).toBeVisible({ timeout: 30_000 });
  for (const name of ['CMDB', 'Automation', 'Monitoring']) {
    await expect(panel.getByLabel(`候选 ${name}`, { exact: true })).toBeVisible();
  }
  // Every candidate carries the rule reasons its project earned.
  await expect(panel.getByLabel('候选 CMDB', { exact: true }))
    .toContainText('服务依赖「mysql」命中 /environment');
  await expect(panel.getByLabel('候选 Automation', { exact: true }))
    .toContainText('能力标签「automation」命中 /environment');
  await expect(panel.getByLabel('候选 Monitoring', { exact: true }))
    .toContainText('能力标签「monitoring」命中 /environment');

  // A person approves two; the gate is visible and says exactly that.
  await panel.getByRole('button', { name: '批准 CMDB' }).click();
  await expect(panel.getByLabel('已批准项目列表')).toContainText('CMDB');
  await panel.getByRole('button', { name: '批准 Automation' }).click();
  await expect(panel.getByLabel('已批准项目列表')).toContainText('Automation');
  // The review is the authority; the page's own gate already says so. The API read may lag a StrictMode re-mount's
  // late analyze response, so it is polled until the statuses settle.
  const readAnalysis = async () => {
    const list = await apiJson('GET', `/api/requirements/${created.body.id}/impact`);
    return apiJson('GET', `/api/requirements/${created.body.id}/impact/${list.body.analyses[0].id}`);
  };
  await expect.poll(async () => {
    const read = await readAnalysis();
    return Object.fromEntries((read.body.candidates as Array<{ project_slug: string; status: string }>)
      .map(row => [row.project_slug, row.status]));
  }, { timeout: 15_000 }).toEqual({ cmdb: 'approved', automation: 'approved', monitoring: 'pending' });
  const after = await readAnalysis();
  expect(after.body.approved.sort(), JSON.stringify(after.body)).toEqual([ids.automation, ids.cmdb].sort());

  // The rules also flag the docs project for nothing: a requirements-free project is simply absent.
  await expect(panel.getByLabel('候选 Docs')).toHaveCount(0);
});

async function openProjects(page: Page): Promise<void> {
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const target = new URL(route.request().url());
    target.port = String(api!.port);
    return route.continue({ url: target.href });
  });
  await page.goto('/projects');
  await expect(page.getByText('API 已连接')).toBeVisible();
}
