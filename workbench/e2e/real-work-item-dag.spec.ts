import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import Database from 'better-sqlite3';

/**
 * The WB-016 acceptance example on the real stack: two projects' subtasks are queued over the real API (the
 * handover that creates execution work items), a cross-project edge is added, the /workflows page reads the
 * graph with its real topological order, a closing edge is refused with 409, the edge is removed again, and
 * the depended-on work item is delete-protected by the storage layer itself. Nothing under /api is mocked.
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
  dataDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-work-item-dag-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/server.ts'], {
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

async function openWorkflows(page: Page): Promise<void> {
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const target = new URL(route.request().url());
    target.port = String(api!.port);
    return route.continue({ url: target.href });
  });
  await page.goto('/workflows');
  await expect(page.getByText('API 已连接')).toBeVisible();
}

test('two queued handovers are joined across projects, the page reads the topo order, and a cycle is refused', async ({ page }) => {
  const realData = realpathSync(dataDirectory!);
  const ids: Record<string, string> = {};
  for (const [slug, name, capability] of [
    ['cmdb', 'CMDB', 'cmdb'], ['monitoring', 'Monitoring', 'monitoring'],
  ] as const) {
    const root = join(realData, slug);
    mkdirSync(root, { recursive: true });
    execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
    execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'init']);
    const registered = await apiJson('POST', '/api/projects', { path: root, slug, name });
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);
    ids[slug] = registered.body.id as string;
    const tagged = await apiJson('PUT', `/api/projects/${ids[slug]}/tags`,
      { capability: [capability], dependency: [], expectedRevision: 1 });
    expect(tagged.status, JSON.stringify(tagged.body)).toBe(200);
  }
  const created = await apiJson('POST', '/api/requirements', {
    requirementKey: 'REQ-913',
    title: '跨项目扩容', background: '背景', goal: '目标', scope: '范围', risk: '低', priority: 'high',
    environment: '扩容依赖 cmdb 的资产模型与 monitoring 的指标采集',
    acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }],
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
  const drafted = await apiJson('POST', `/api/requirements/${requirementId}/subtasks/draft`, {
    drafts: [
      { projectId: ids.cmdb, title: 'CMDB 资产模型扩容', objective: '扩容资产模型' },
      { projectId: ids.monitoring, title: '监控指标接入', objective: '接入扩容指标' },
    ],
    actor: 'alice',
  });
  expect(drafted.status, JSON.stringify(drafted.body)).toBe(201);
  const listed = await apiJson('GET', `/api/requirements/${requirementId}/subtasks`);
  const tasks = listed.body as Array<{ id: string; revision: number; project_slug: string }>;
  expect(tasks.length).toBe(2);
  const dispatched = await apiJson('POST', `/api/requirements/${requirementId}/subtasks/dispatch`, {
    dispatchKey: 'e2e-dag-dispatch-01',
    tasks: tasks.map(task => ({ subtaskId: task.id, expectedRevision: task.revision })),
    actor: 'alice',
  });
  expect(dispatched.status, JSON.stringify(dispatched.body)).toBe(200);
  for (const task of tasks) {
    const queued = await apiJson('POST', `/api/requirements/${requirementId}/subtasks/${task.id}/queue`,
      { expectedRevision: task.revision + 1, actor: 'alice' });
    expect(queued.status, JSON.stringify(queued.body)).toBe(200);
  }
  // The handovers exist: one execution work item per project.
  const workItems = (await apiJson('GET', '/api/workflows/work-items')).body
    .workItems as Array<{ id: string; project_name: string; status: string; title: string }>;
  const cmdbItem = workItems.find(item => item.project_name === 'CMDB')!;
  const monitoringItem = workItems.find(item => item.project_name === 'Monitoring')!;
  expect(cmdbItem.status).toBe('queued');
  expect(monitoringItem.status).toBe('queued');
  expect(cmdbItem.title).toBe('CMDB 资产模型扩容');
  expect(monitoringItem.title).toBe('监控指标接入');

  // The cross-project edge goes in over the real API.
  const added = await apiJson('POST', `/api/work-items/${cmdbItem.id}/dependencies`,
    { dependsOnId: monitoringItem.id, actor: 'alice' });
  expect(added.status, JSON.stringify(added.body)).toBe(201);

  // The page reads the graph: nodes, the edge, and a real topological order.
  await openWorkflows(page);
  const panel = page.getByLabel('跨项目任务依赖图');
  await panel.getByText('跨项目任务依赖').click();
  const nodesTable = panel.getByLabel('跨项目任务依赖节点表');
  await expect(nodesTable.getByText('CMDB 资产模型扩容', { exact: true })).toBeVisible();
  await expect(nodesTable.getByText('监控指标接入', { exact: true })).toBeVisible();
  await expect(panel.getByLabel('依赖拓扑序'))
    .toHaveText('拓扑序：监控指标接入（Monitoring） → CMDB 资产模型扩容（CMDB）');
  await expect(panel.getByText('CMDB 资产模型扩容（CMDB）依赖 → 监控指标接入（Monitoring）')).toBeVisible();

  // The direct cycle: refused with the dependency reason.
  const cycle = await apiJson('POST', `/api/work-items/${monitoringItem.id}/dependencies`,
    { dependsOnId: cmdbItem.id, actor: 'bob' });
  expect(cycle.status).toBe(409);
  expect(cycle.body.reason).toBe('dependency');

  // The edge comes off again; the removal is audited.
  const removed = await fetch(
    `${api!.origin}/api/work-items/${cmdbItem.id}/dependencies/${monitoringItem.id}?actor=${encodeURIComponent('王五')}`,
    { method: 'DELETE' });
  expect(removed.status).toBe(204);
  const removedAgain = await fetch(
    `${api!.origin}/api/work-items/${cmdbItem.id}/dependencies/${monitoringItem.id}?actor=alice`,
    { method: 'DELETE' });
  expect(removedAgain.status).toBe(404);

  // Re-add the edge and prove the storage-level delete protection on the real file: the depended-on item
  // cannot be deleted under its waiter, while the depending side cascades away with its edge.
  const reAdded = await apiJson('POST', `/api/work-items/${cmdbItem.id}/dependencies`,
    { dependsOnId: monitoringItem.id, actor: 'alice' });
  expect(reAdded.status, JSON.stringify(reAdded.body)).toBe(201);
  const sqlite = new Database(join(realData, 'workbench.sqlite'));
  try {
    // The audit so far: two additions and one removal, each with its actor (read before the cascade below,
    // which takes the depending side's own audit with it).
    const events = sqlite.prepare(
      'SELECT actor, action FROM work_item_dependency_events WHERE work_item_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(cmdbItem.id) as Array<{ actor: string; action: string }>;
    expect(events.map(event => [event.actor, event.action])).toEqual([
      ['alice', 'dependency_added'], ['王五', 'dependency_removed'], ['alice', 'dependency_added'],
    ]);
    expect(() => sqlite.prepare('DELETE FROM work_items WHERE id = ?').run(monitoringItem.id))
      .toThrow(/FOREIGN KEY constraint/);
    sqlite.prepare('DELETE FROM work_items WHERE id = ?').run(cmdbItem.id);
    const edges = (sqlite.prepare('SELECT COUNT(*) AS n FROM work_item_dependencies WHERE work_item_id = ?')
      .get(cmdbItem.id) as { n: number }).n;
    expect(edges).toBe(0);
    // The dependent's own audit cascaded away with it.
    const left = (sqlite.prepare('SELECT COUNT(*) AS n FROM work_item_dependency_events WHERE work_item_id = ?')
      .get(cmdbItem.id) as { n: number }).n;
    expect(left).toBe(0);
  } finally { sqlite.close(); }
});
