import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * The BUG-8 / F1+F4 acceptance on the real stack: a confirmed subtask queues into exactly one execution
 * work item, GET /api/workflows/work-items lists it (without any local path), the start face's selector
 * offers it, picking it fills the untouched「执行工作项 ID」input, and starting the built-in template
 * answers 201 with the run and its pending steps stored. The same file asserts /workflows renders the
 * real workflow panel instead of the「待开放 · WB-013」placeholder. Nothing under /api is mocked.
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
  dataDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-wis-'));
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

/** Route every /api call of the page to this spec's own API process (the real-subtasks pattern). */
async function openPage(page: Page, path: string): Promise<void> {
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const target = new URL(route.request().url());
    target.port = String(api!.port);
    return route.continue({ url: target.href });
  });
  await page.goto(path);
  await expect(page.getByText('API 已连接')).toBeVisible();
}

test('a queued subtask becomes a selectable execution work item and starts a run on /workflows', async ({ page }) => {
  // --- The real stack: one project with a Git root, one requirement, one approved candidate, one subtask.
  const realData = realpathSync(dataDirectory!);
  const cmdbRoot = join(realData, 'cmdb');
  mkdirSync(cmdbRoot, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', cmdbRoot]);
  execFileSync('git', ['-C', cmdbRoot, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const registered = await apiJson('POST', '/api/projects', { path: cmdbRoot, slug: 'cmdb', name: 'CMDB' });
  expect(registered.status, JSON.stringify(registered.body)).toBe(201);
  const project = registered.body as { id: string };
  // The rules only flag projects their signals name; the mysql capability tag is what ties CMDB to
  // this requirement's environment text (a tagless project can never be flagged).
  const tagged = await apiJson('PUT', `/api/projects/${project.id}/tags`,
    { capability: ['mysql'], dependency: [], expectedRevision: 1 });
  expect(tagged.status, JSON.stringify(tagged.body)).toBe(200);

  const created = await apiJson('POST', '/api/requirements', {
    requirementKey: 'REQ-930',
    title: '资产扩容', background: '', goal: '', scope: '', priority: 'high', risk: '低',
    environment: '扩容依赖 MySQL', acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }],
    actor: 'alice', summary: '初稿',
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const requirementId = created.body.id as string;

  const analyzed = await apiJson('POST', `/api/requirements/${requirementId}/impact`);
  expect(analyzed.status, JSON.stringify(analyzed.body)).toBe(201);
  for (const candidate of analyzed.body.candidates as Array<{ id: string; revision: number }>) {
    const approved = await apiJson('PATCH',
      `/api/requirements/${requirementId}/impact/${analyzed.body.analysis.id}/candidates/${candidate.id}`,
      { expectedRevision: candidate.revision, status: 'approved' });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  }

  // --- draft → dispatch → queue: the bridge's three moments. Zero work items before the queue.
  const drafted = await apiJson('POST', `/api/requirements/${requirementId}/subtasks/draft`, {
    drafts: [{ projectId: project.id, title: 'CMDB 资产模型扩容', objective: '按新容量模型扩容资产表' }],
    actor: 'alice',
  });
  expect(drafted.status, JSON.stringify(drafted.body)).toBe(201);
  const subtask = drafted.body.subtasks[0] as { id: string; revision: number };
  const beforeQueue = await apiJson('GET', '/api/workflows/work-items');
  expect(beforeQueue.status).toBe(200);
  expect(beforeQueue.body.workItems).toEqual([]);

  const dispatched = await apiJson('POST', `/api/requirements/${requirementId}/subtasks/dispatch`, {
    dispatchKey: 'wis-dispatch-0001',
    tasks: [{ subtaskId: subtask.id, expectedRevision: subtask.revision }],
    actor: 'alice',
  });
  expect(dispatched.status, JSON.stringify(dispatched.body)).toBe(200);
  const confirmed = dispatched.body.subtasks[0] as { id: string; revision: number };
  const stillEmpty = await apiJson('GET', '/api/workflows/work-items');
  expect(stillEmpty.body.workItems, 'dispatch alone creates no execution work item').toEqual([]);

  const queued = await apiJson('POST', `/api/requirements/${requirementId}/subtasks/${confirmed.id}/queue`, {
    expectedRevision: confirmed.revision, actor: 'alice',
  });
  expect(queued.status, JSON.stringify(queued.body)).toBe(200);

  // --- The list: exactly this row, with its project name and payload title, and no local path anywhere.
  const listed = await apiJson('GET', '/api/workflows/work-items');
  expect(listed.status).toBe(200);
  const items = listed.body.workItems as Array<{
    id: string; project_id: string; project_name: string; status: string; title: string; created_at: string;
  }>;
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    project_id: project.id, project_name: 'CMDB', status: 'queued', title: 'CMDB 资产模型扩容',
  });
  const rawList = JSON.stringify(listed.body);
  expect(rawList.includes('repo_root')).toBe(false);
  expect(rawList.includes(realData)).toBe(false);
  const itemId = items[0]!.id;

  // The projectId filter narrows; a foreign project answers empty.
  const filtered = await apiJson('GET', `/api/workflows/work-items?projectId=${project.id}`);
  expect((filtered.body.workItems as Array<{ id: string }>).map(row => row.id)).toEqual([itemId]);
  const elsewhere = await apiJson('GET', '/api/workflows/work-items?projectId=00000000-0000-0000-0000-000000000000');
  expect(elsewhere.body.workItems).toEqual([]);
  const malformed = await apiJson('GET', '/api/workflows/work-items?projectId=not-a-uuid');
  expect(malformed.status).toBe(400);

  // --- /workflows renders the real panel — no「待开放 · WB-013」placeholder.
  await openPage(page, '/workflows');
  await expect(page.getByRole('heading', { name: '工作流中心' })).toBeVisible();
  await expect(page.getByText('待开放 · WB-013')).toHaveCount(0);
  await expect(page.getByLabel('工作流运行列表')).toBeVisible({ timeout: 30_000 });

  // --- The selector offers the row; picking it fills the untouched「执行工作项 ID」input.
  const select = page.locator('.ant-select').filter({
    has: page.getByRole('combobox', { name: '选择执行工作项' }),
  });
  await select.click();
  await page.locator('.ant-select-dropdown:visible')
    .locator('.ant-select-item-option', { hasText: 'CMDB 资产模型扩容' }).click();
  await expect(page.getByLabel('执行工作项 ID')).toHaveValue(itemId);

  // --- Starting answers 201: the run and its pending steps land, the advance job is enqueued.
  const startResponse = page.waitForResponse(response =>
    response.url().endsWith('/api/workflows/runs') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '启动工作流运行' }).click();
  const response = await startResponse;
  const responseBody = await response.text();
  expect(response.status(), responseBody.slice(0, 300)).toBe(201);
  const runId = (JSON.parse(responseBody) as { run: { id: string } }).run.id;

  const runs = await apiJson('GET', '/api/workflows/runs-list');
  expect((runs.body.runs as Array<{ id: string }>).map(row => row.id)).toContain(runId);
  const detail = await apiJson('GET', `/api/workflows/runs/${runId}`);
  expect(detail.status).toBe(200);
  const steps = detail.body.steps as Array<{ status: string }>;
  expect(steps.length).toBeGreaterThan(0);
  expect(steps.every(step => step.status === 'pending')).toBe(true);
  const events = detail.body.events as Array<{ event_type: string }>;
  expect(events.map(event => event.event_type)).toContain('run_created');
  const jobs = await apiJson('GET', '/api/jobs?state=pending');
  expect((jobs.body.jobs as Array<{ kind: string }>).some(job => job.kind === 'workflow.advance')).toBe(true);

  // --- A UUID that is no work item still refuses with 404 and creates no run.
  const missing = await apiJson('POST', '/api/workflows/runs', {
    definitionId: (await apiJson('POST', '/api/workflows/hulane-template')).body.id,
    workItemId: '99999999-9999-4999-8999-999999999999',
  });
  expect(missing.status).toBe(404);
  expect(missing.body.error).toBe('Execution work item not found');
  const runsAfter = await apiJson('GET', '/api/workflows/runs-list');
  expect((runsAfter.body.runs as Array<{ id: string }>).map(row => row.id)).toEqual([runId]);
});
