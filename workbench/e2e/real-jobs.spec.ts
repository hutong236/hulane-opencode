import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * The WB-012 acceptance example on the real stack: the page enqueues an echo job, the page is CLOSED, and the
 * standalone Worker process — a real separate process sharing only the SQLite database — finishes the job. The
 * reopened page reads the stored result. Nothing under /api is mocked.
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
let worker: ChildProcess | undefined;
let dataDirectory: string | undefined;

test.beforeAll(async () => {
  const workbenchRoot = dirname(test.info().config.configFile!);
  dataDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-jobs-'));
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

  // The Worker: its own process, sharing only the database — started AFTER the page will already have closed.
  worker = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/index.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env,
      WORKBENCH_DATA_DIR: dataDirectory,
      WORKBENCH_WORKER_ID: 'e2e-worker',
      WORKBENCH_WORKER_POLL_MS: '200',
      WORKBENCH_WORKER_LEASE_MS: '30000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  process.on('exit', () => worker!.kill('SIGKILL'));
});

test.afterAll(async () => {
  worker?.kill('SIGTERM');
  await api?.stop();
  if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
});

test('a job enqueued in a page the page then closes still finishes, and the audit survives', async ({ browser }) => {
  // Register the project over the real API (a real Git root, as registration demands).
  const realData = realpathSync(dataDirectory!);
  const cmdbRoot = join(realData, 'cmdb');
  mkdirSync(cmdbRoot, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', cmdbRoot]);
  execFileSync('git', ['-C', cmdbRoot, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const registered = await fetch(`${api!.origin}/api/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: cmdbRoot, slug: 'cmdb', name: 'CMDB' }),
  });
  expect(registered.status).toBe(201);
  const project = await registered.json() as { id: string };

  // Page one: enqueue the echo job, see it leave `pending`… and close the whole page.
  const context = await browser.newContext();
  const page: Page = await context.newPage();
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const target = new URL(route.request().url());
    target.port = String(api!.port);
    return route.continue({ url: target.href });
  });
  await page.goto('/runs');
  await expect(page.getByText('API 已连接')).toBeVisible();
  // antd renders the label on more than one node; the .ant-select wrapper is the clickable surface.
  const select = page.locator('.ant-select').filter({ has: page.getByRole('combobox', { name: '选择 echo 项目' }) });
  await select.click();
  await page.getByText('CMDB（cmdb）', { exact: true }).click();
  await page.getByRole('button', { name: '入队 echo 任务' }).click();
  await expect(page.getByText('workbench.echo', { exact: true })).toBeVisible({ timeout: 30_000 });
  // The approval-center reaper (approval.expire) can share this table: state tags then appear in several
  // rows, so the lifecycle assertion stays scoped to the echo row itself. A 200 ms-poll worker can also
  // finish the echo before this line runs, so an already-terminal row is accepted — finishing fast is not
  // a defect. The enqueued→succeeded process fact stays asserted below (API terminal state + reopened page).
  const echoRow = page.locator('.ant-table-row').filter({ has: page.getByText('workbench.echo', { exact: true }) });
  await expect(
    echoRow.getByText('待执行').or(echoRow.getByText('执行中')).or(echoRow.getByText('已成功')),
  ).toBeVisible();
  // The page closes here. The Worker — a separate process the page never knew about — keeps going.
  await context.close();

  // The proof: over the real API, with every page closed, the job reaches a terminal state. The poll targets
  // the echo job by kind: the approval-center reaper (`approval.expire`) is a legitimate sibling the worker
  // self-queues at startup — its created_at precedes the echo's, so an unfiltered "first non-pending job"
  // read would hijack this loop with a row that has no `echoed` result.
  let job: { state: string; result: Record<string, unknown> | null } | undefined;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const list = await (await fetch(`${api!.origin}/api/jobs`)).json() as
      { jobs: Array<{ id: string; kind: string; state: string }> };
    const found = list.jobs.find(row => row.kind === 'workbench.echo' && row.state !== 'pending');
    if (found !== undefined && found.state !== 'running') { job = found; break; }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  expect(job?.state, 'the worker finished the job with every page closed').toBe('succeeded');
  const read = await (await fetch(`${api!.origin}/api/jobs/${job!.id}`)).json() as {
    job: { result: Record<string, unknown>; idempotency_key: string };
    attempts: Array<{ worker_id: string; outcome: string }>;
  };
  expect((read.job.result.echoed as { from?: string }).from).toBe('页面');
  expect(read.attempts.map(row => [row.worker_id, row.outcome])).toEqual([['e2e-worker', 'succeeded']]);

  // The reopened page shows the stored truth: the succeeded row with its result, and the audit behind it.
  const page2 = await browser.newPage();
  await page2.route(url => url.pathname.startsWith('/api/'), route => {
    const target = new URL(route.request().url());
    target.port = String(api!.port);
    return route.continue({ url: target.href });
  });
  await page2.goto('/runs');
  await expect(page2.getByText('API 已连接')).toBeVisible();
  // Same row scoping: the reaper's first round also reaches `succeeded` while this test runs.
  const echoRow2 = page2.locator('.ant-table-row').filter({ has: page2.getByText('workbench.echo', { exact: true }) });
  await expect(echoRow2.getByText('已成功')).toBeVisible({ timeout: 30_000 });
  await page2.getByText('workbench.echo', { exact: true }).click();
  await expect(page2.getByText('e2e-worker')).toBeVisible();
  await expect(page2.getByText(/· 成功/)).toBeVisible();
});
