import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * The WB-008 acceptance example on the real stack: a requirement whose approved impact candidates split into
 * CMDB/Automation/Monitoring subtasks, edited one by one on the real page, confirmed with one dispatch, and read
 * back bound to the requirement version and its hash. Nothing under /api is mocked and no model is needed.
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
    method,
    headers: payload === undefined ? {} : { 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

test.beforeAll(async () => {
  const workbenchRoot = dirname(test.info().config.configFile!);
  dataDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-subtasks-'));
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

test('REQ-902 splits into the three projects, edits alone, confirms once, and binds the version hash', async ({ page }) => {
  await openProjects(page);
  const realData = realpathSync(dataDirectory!);
  const signals: Array<[string, string, string[], string[], string[]]> = [
    ['cmdb', 'CMDB', ['cmdb', 'asset-model'], ['mysql'], ['/api/assets/*']],
    ['automation', 'Automation', ['automation'], [], ['/api/deploy/*']],
    ['monitoring', 'Monitoring', ['monitoring'], [], ['/api/metrics/*']],
  ];
  const ids: Record<string, string> = {};
  for (const [slug, name, capability, dependency, interfaces] of signals) {
    const root = join(realData, slug);
    mkdirSync(root, { recursive: true });
    execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
    execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'init']);
    const registered = await apiJson('POST', '/api/projects', { path: root, slug, name });
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);
    ids[slug] = registered.body.id;
    const tagged = await apiJson('PUT', `/api/projects/${ids[slug]}/tags`,
      { capability, dependency, expectedRevision: 1 });
    expect(tagged.status, JSON.stringify(tagged.body)).toBe(200);
    for (const path of interfaces) {
      expect((await apiJson('POST', `/api/projects/${ids[slug]}/interfaces`, { path })).status).toBe(201);
    }
  }
  const created = await apiJson('POST', '/api/requirements', {
    requirementKey: 'REQ-902',
    title: '资产扩容与发布', background: '背景', goal: '目标', scope: '范围', risk: '低', priority: 'high',
    environment: '扩容依赖 MySQL 8 与 Redis；发布经由 Automation 的 /api/deploy/pipeline 触发，指标由 Monitoring 的 /api/metrics/node 采集',
    acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }],
    actor: 'alice', summary: '初稿',
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const requirementId = created.body.id as string;
  // The rules flag all three; a person approves every candidate, which is what authorizes a subtask.
  const analyzed = await apiJson('POST', `/api/requirements/${requirementId}/impact`);
  expect(analyzed.status, JSON.stringify(analyzed.body)).toBe(201);
  const versionId = analyzed.body.analysis.requirement_version_id as string;
  // The route answers the version row itself, without a wrapper.
  const versionHash = (await apiJson('GET', `/api/requirements/${requirementId}/versions/1`))
    .body.content_sha256 as string;
  for (const candidate of analyzed.body.candidates as Array<{ id: string; revision: number }>) {
    const approved = await apiJson('PATCH',
      `/api/requirements/${requirementId}/impact/${analyzed.body.analysis.id}/candidates/${candidate.id}`,
      { expectedRevision: candidate.revision, status: 'approved' });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  }

  // The page: three editable draft rows, then the tasks.
  await page.goto('/requirements');
  await expect(page.getByText('API 已连接')).toBeVisible();
  await page.getByRole('button', { name: '任务拆分 REQ-902' }).click();
  const panel = page.getByLabel('需求 REQ-902 的任务拆分');
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel('待起草列表')).toBeVisible({ timeout: 30_000 });
  for (const name of ['CMDB', 'Automation', 'Monitoring']) {
    await expect(panel.getByLabel(`起草行 ${name}`)).toBeVisible();
  }
  await panel.getByLabel('起草标题 CMDB').fill('CMDB 资产模型扩容');
  await panel.getByRole('button', { name: '起草子任务' }).click();
  await expect(panel.getByLabel('子任务 CMDB 资产模型扩容')).toBeVisible();
  await expect(panel.getByText('草稿', { exact: true })).toHaveCount(3);

  // One task is edited on its own — the acceptance line asks for exactly that.
  await panel.getByRole('button', { name: '编辑 Automation 子任务' }).click();
  await panel.getByLabel('编辑标题 Automation 子任务').fill('发布流水线接入');
  await panel.getByLabel('编辑顺序 Automation 子任务').fill('2');
  await panel.getByRole('button', { name: '保存子任务' }).click();
  await expect(panel.getByLabel('子任务 发布流水线接入')).toBeVisible();

  // One dispatch confirms the three drafts; before it, the runner-visible list was empty.
  const before = await apiJson('GET', `/api/requirements/${requirementId}/subtasks/dispatchable?version=1`);
  expect(before.body.subtasks).toEqual([]);
  await panel.getByRole('button', { name: '统一确认全部草稿' }).click();
  await expect(panel.getByText('已确认 3 项任务')).toBeVisible();
  await expect(panel.getByText('已确认', { exact: true })).toHaveCount(3);

  // A repeated draft adds nothing: the double click generates no second task.
  const again = await apiJson('POST', `/api/requirements/${requirementId}/subtasks/draft`, {
    drafts: [{ projectId: ids.cmdb, title: '重复起草', objective: '重复目标' }],
    actor: 'alice',
  });
  expect([again.status, again.body.created, again.body.subtasks.length]).toEqual([200, 0, 3]);

  // The tasks are bound to the requirement version and its content hash; the history is on the row.
  const listed = await apiJson('GET', `/api/requirements/${requirementId}/subtasks`);
  expect(listed.body.length).toBe(3);
  for (const task of listed.body as Array<{
    id: string; project_slug: string; status: string; requirement_version_id: string; version_sha256: string;
  }>) {
    expect(task.requirement_version_id).toBe(versionId);
    expect(task.version_sha256).toBe(versionHash);
    expect(task.status).toBe('confirmed');
    const detail = await apiJson('GET', `/api/requirements/${requirementId}/subtasks/${task.id}`);
    const actions = (detail.body.events as Array<{ action: string }>).map(event => event.action);
    expect(actions[0]).toBe('created');
    expect(actions).toContain('confirmed');
    expect(actions).toContain(task.project_slug === 'automation' ? 'updated' : 'confirmed');
  }
  const dispatchable = await apiJson('GET', `/api/requirements/${requirementId}/subtasks/dispatchable?version=1`);
  expect((dispatchable.body.subtasks as Array<{ project_slug: string }>).map(row => row.project_slug).sort())
    .toEqual(['automation', 'cmdb', 'monitoring']);

  // One task queues on the page; the runner-visible list keeps it, and the drawer offers no edit on it.
  await panel.getByRole('button', { name: '排队 CMDB 资产模型扩容' }).click();
  await expect(panel.getByText('已排队', { exact: true })).toHaveCount(1);
  await expect(panel.getByRole('button', { name: '编辑 CMDB 资产模型扩容' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '移除 CMDB 资产模型扩容' })).toHaveCount(0);
  const afterQueue = await apiJson('GET', `/api/requirements/${requirementId}/subtasks/dispatchable?version=1`);
  expect((afterQueue.body.subtasks as Array<{ id: string }>).length).toBe(3);
  const queued = (afterQueue.body.subtasks as Array<{ project_slug: string; status: string }>)
    .find(row => row.project_slug === 'cmdb');
  expect(queued?.status).toBe('queued');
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
