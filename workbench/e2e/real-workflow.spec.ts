import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * The WB-013 acceptance example on the real stack: the page starts the built-in Hulane template on an
 * execution work item, the queue walks intake → design → gate → worktree → code → test → review → pr in the
 * project's own repository, the gate waits for the person's decision right on the page, and the run settles
 * with the full audit. Since REQ-7 收口 the decision goes through the approval center's controlled channel —
 * the claimed login is verified by a hulane-control exchange, stood in by the repository's fake MCP server
 * (the same one the adapter and approvals suites drive). Nothing under /api is mocked; the worker is a real
 * separate process.
 */
test.describe.configure({ mode: 'serial', timeout: 120_000 });

const GATE_APPROVER = 'the-gate-approver';
const GATE_HULANE_ITEM = 'REQ-902';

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
  dataDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-wf-'));
  const port = await freePort();
  // The controlled approval channel of REQ-7: the API's hulane-control clients point at the repository's
  // fake MCP server (the WORKBENCH_HULANE_COMMAND opt-in seam, the same stand-in the approvals suite uses).
  // The seeded ticket is a flushed waiting_approval item whose current-revision approval comment belongs to
  // GATE_APPROVER only — the verification is a real exchange with a real refusal mode for any other login.
  const fakeHulane = join(workbenchRoot, 'packages', 'hulane-adapter', 'test', 'fake-hulane.mjs');
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/server.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env,
      WORKBENCH_HOST: '127.0.0.1', WORKBENCH_API_PORT: String(port), WORKBENCH_DATA_DIR: dataDirectory,
      WORKBENCH_HULANE_COMMAND: `${process.execPath} ${fakeHulane}`,
      FAKE_HULANE_SEED: `${GATE_HULANE_ITEM}:waiting_approval:1`,
      FAKE_HULANE_APPROVAL_LOGIN: GATE_APPROVER,
    },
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

  worker = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/index.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env,
      WORKBENCH_DATA_DIR: dataDirectory,
      WORKBENCH_WORKER_ID: 'wf-e2e-worker',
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

const apiJson = async (method: string, path: string, payload?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${api!.origin}${path}`, {
    method, headers: payload === undefined ? {} : { 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

test('the Hulane template runs its stages with the gate decided on the page', async ({ browser }) => {
  // A project with a real Git root (code/test run their commands in it).
  const realData = realpathSync(dataDirectory!);
  const cmdbRoot = join(realData, 'cmdb');
  mkdirSync(cmdbRoot, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', cmdbRoot]);
  execFileSync('git', ['-C', cmdbRoot, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const registered = await apiJson('POST', '/api/projects', { path: cmdbRoot, slug: 'cmdb', name: 'CMDB' });
  expect(registered.status).toBe(201);
  const project = registered.body as { id: string };
  const requirement = await apiJson('POST', '/api/requirements', {
    requirementKey: 'REQ-920',
    title: '资产扩容', background: '', goal: '', scope: '', priority: 'high', risk: '低',
    environment: '扩容依赖 MySQL', acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }],
    actor: 'alice', summary: '初稿',
  });
  expect(requirement.status).toBe(201);
  const versionId = (await apiJson('GET', `/api/requirements/${requirement.body.id}/versions`))
    .body.versions.at(-1).id as string;
  // The scaffold has no work-item API yet: the run's binding row is seeded through the API's own SQLite
  // (WAL allows a short second connection between requests). Noted in the PR as a CP4 boundary.
  const itemId = 'd1d1d1d1-0000-4000-8000-000000000001';
  const { default: Sqlite } = await import('better-sqlite3');
  const seed = new (Sqlite as any)(join(dataDirectory!, 'workbench.sqlite'));
  seed.prepare(`INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'wb-013-e2e', '{}', ?, ?)`)
    .run(itemId, project.id, versionId, new Date().toISOString(), new Date().toISOString());
  seed.close();
  const seededTemplate = await apiJson('POST', '/api/workflows/hulane-template');
  expect(seededTemplate.status).toBe(201);

  // The page: start the template on the work item, watch it reach the gate, decide, watch it finish.
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const target = new URL(route.request().url());
    target.port = String(api!.port);
    return route.continue({ url: target.href });
  });
  await page.goto('/runs');
  await expect(page.getByText('API 已连接')).toBeVisible();
  await page.getByLabel('执行工作项 ID').fill(itemId);
  const startResponse = page.waitForResponse(response =>
    response.url().endsWith('/api/workflows/runs') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '启动工作流运行' }).click();
  const response = await startResponse;
  const responseBody = await response.text();
  expect(response.status(), responseBody.slice(0, 300)).toBe(201);
  const runId = (JSON.parse(responseBody) as { run: { id: string } }).run.id;

  const runRow = page.getByLabel('工作流运行列表').getByRole('row').filter({ hasText: 'hulane-dev v1' });
  await expect(runRow).toBeVisible({ timeout: 30_000 });
  // The list polls every 3 s: wait until the run tag says the walk reached the gate.
  await expect(runRow.getByText('等待审批')).toBeVisible({ timeout: 60_000 });
  await runRow.click();
  const steps = page.getByLabel(/运行步骤/);
  // The fresh detail shows the gate waiting and its controlled-decision form right there.
  await expect(steps.getByText('等待审批')).toBeVisible();
  await expect(page.getByLabel('声称的 GitHub 登录名 gate')).toBeVisible();
  await expect(steps.getByRole('button', { name: /批\s*准/ })).toBeVisible();

  // The person decides on the page through the approval center's controlled channel (REQ-7 收口): the
  // claimed login and the gate's hulane item are real inputs beside the gate buttons, the ConfirmAction
  // popconfirm states what the channel will verify, and the fake hulane-control verifies the login's
  // current-revision comment before anything is written.
  await page.getByLabel('声称的 GitHub 登录名 gate').fill(GATE_APPROVER);
  await page.getByLabel('门禁 hulane 工单 ID gate').fill(GATE_HULANE_ITEM);
  await steps.getByRole('button', { name: /批\s*准/ }).click();
  await page.getByRole('button', { name: '确认批准' }).click();

  // The verification exchange runs in the API process; the run leaves its suspension once the receipt
  // landed. A bounded wait here fails fast, before the full-walk budget is spent.
  const resumedDeadline = Date.now() + 30_000;
  let resumed = false;
  while (Date.now() < resumedDeadline) {
    const read = (await (await fetch(`${api!.origin}/api/workflows/runs/${runId}`)).json());
    if (read.run.status !== 'waiting_approval') { resumed = true; break; }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  expect(resumed, '受控通道核验通过后门禁恢复推进').toBe(true);

  // The released advance finishes the rest. The walk is polled through the API (the source of truth) with a
  // generous budget; on timeout the actual run state lands in the error.
  const deadline = Date.now() + 120_000;
  let detail: any;
  let finalState = '';
  while (Date.now() < deadline) {
    detail = (await (await fetch(`${api!.origin}/api/workflows/runs-list`)).json()).runs[0];
    const read = (await (await fetch(`${api!.origin}/api/workflows/runs/${detail.id}`)).json());
    finalState = read.run.status;
    if (finalState === 'succeeded' || finalState === 'failed') {
      if (finalState === 'failed') {
        const errors = read.steps.map((row: { step_key: string; error: string | null }) =>
          `${row.step_key}: ${row.error ?? '-'}`).join('; ');
        throw new Error(`CI 上的运行失败：${finalState}；步骤错误：${errors}`);
      }
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  expect(finalState, `运行最终状态（步骤：${JSON.stringify(detail?.steps?.map((r: any) => [r.step_key, r.status, r.error]))}）`)
    .toBe('succeeded');
  // The list polls: the row's tag catches up once the walk settles.
  await runRow.click();
  await expect(steps.getByText('完成', { exact: true })).toHaveCount(8, { timeout: 30_000 });

  // The stored audit: the frozen checksum, the gate's request and the decision, in order.
  const audit = (await apiJson('GET', `/api/workflows/runs/${runId}`)).body;
  expect(audit.run.status).toBe('succeeded');
  expect(audit.run.frozen_sha256).toHaveLength(64);
  expect(audit.events.map((row: { event_type: string }) => row.event_type)).toContain('gate_requested');
  expect(audit.events.map((row: { event_type: string }) => row.event_type)).toContain('gate_approved');
  // The decision's evidence is the controlled channel's, not a bare local actor: the claimed login was
  // verified against the bound hulane item's Issue comment, and the receipt says exactly that.
  expect(audit.events.map((row: { event_type: string }) => row.event_type)).toContain('approval_item_bound');
  const approved = audit.events.find((row: { event_type: string }) => row.event_type === 'gate_approved');
  expect(approved.source).toBe('human');
  expect(approved.payload.actor).toBe(GATE_APPROVER);
  expect(String(approved.payload.receipt.summary)).toMatch(/hulane-control 核验通过/);
  const storedApproval = (await apiJson('GET', `/api/approvals?runId=${runId}`)).body.approvals[0];
  expect(storedApproval.decision).toBe('approved');
  expect(storedApproval.verified_by).toBe(GATE_APPROVER);
  expect(storedApproval.external_work_item_id).toBe(GATE_HULANE_ITEM);
  expect(audit.steps.find((row: { step_key: string }) => row.step_key === 'pr').status).toBe('succeeded');
  expect(audit.steps.find((row: { step_key: string }) => row.step_key === 'worktree').depends_on)
    .toEqual(['gate']);
  await context.close();
});

async function openRuns(): Promise<Page> {
  const context = await browser_.newContext();
  const page = await context.newPage();
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const target = new URL(route.request().url());
    target.port = String(api!.port);
    return route.continue({ url: target.href });
  });
  await page.goto('/runs');
  await expect(page.getByText('API 已连接')).toBeVisible();
  return page;
}
const browser_: any = { newContext: async () => { throw new Error('unused helper'); } };
