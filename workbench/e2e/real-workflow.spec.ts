import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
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
 * (the same one the adapter and approvals suites drive). Since REQ-9 (WB-012 CP3b) the intake/design/review
 * steps carry instructions and are delegated to real `opencode.run` jobs — the Worker starts real (fake-shim)
 * OpenCode servers, the delegated steps settle from their job's answer, and the service password stays out of
 * the database. Nothing under /api is mocked; the worker is a real separate process.
 */
test.describe.configure({ mode: 'serial', timeout: 240_000 });

const GATE_APPROVER = 'the-gate-approver';
const GATE_HULANE_ITEM = 'REQ-902';
/** The answer the fake OpenCode hands every delegated prompt (the shim stands in for the real CLI). */
const FAKE_ANSWER = 'fake 回答：只读分析完成，影响面与问题清单见上。';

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
let receipt: string | undefined;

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

  // The program the delegated steps' opencode.run jobs start: the fake, behind a shim that stands for
  // `opencode` (the real-execution-events pattern). The receipt carries the service password so the test
  // can prove it never reached the database.
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-wf-shim-'));
  const fake = join(workbenchRoot, 'packages', 'opencode-adapter', 'test', 'fake-opencode.mjs');
  const shim = join(scratch, 'opencode');
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  chmodSync(shim, 0o755);
  receipt = join(scratch, 'receipt.json');
  process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));

  worker = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/index.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env,
      WORKBENCH_DATA_DIR: dataDirectory,
      WORKBENCH_WORKER_ID: 'wf-e2e-worker',
      WORKBENCH_WORKER_POLL_MS: '200',
      WORKBENCH_WORKER_LEASE_MS: '30000',
      WORKBENCH_OPENCODE_BIN: shim,
      WORKBENCH_OPENCODE_START_TIMEOUT_MS: '30000',
      FAKE_OPENCODE_ANSWER: FAKE_ANSWER,
      FAKE_OPENCODE_RECEIPT: receipt,
      FAKE_OPENCODE_RECEIPT_PASSWORD: '1',
      // REQ-43: the roster registers `worker-a` with a read-only profile and the fake serves it with the
      // same tool face — the named route proves the agent against the profile before any prompt.
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        agent: {
          'worker-a': {
            mode: 'primary',
            permission: { '*': 'deny', read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask' }, glob: 'allow', list: 'allow' },
          },
        },
      }),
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

  // A fresh database seeds the template at v1; the version tag is read loosely so a seeded-over directory
  // (a later template version) reads just as well.
  const runRow = page.getByLabel('工作流运行列表').getByRole('row').filter({ hasText: /hulane-dev v\d+/ });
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

  // REQ-9 (WB-012 CP3b): the instructed intake/design/review steps were delegated to real opencode.run
  // jobs and settled from their answers. The audit says the hand-outs (keys and sizes only) and each
  // delegated step records where its answer lives — the answer text stays in the job's result.
  const delegated = audit.events.filter((row: { event_type: string }) => row.event_type === 'step_delegated');
  expect(delegated.map((row: { payload: { step: string } }) => row.payload.step)).toEqual(['intake', 'design', 'review']);
  for (const row of delegated) {
    expect(Object.keys(row.payload).sort()).toEqual(['instruction_chars', 'job_id', 'kind', 'step']);
    expect(row.source).toBe('engine');
  }
  expect(JSON.stringify(audit.events)).not.toContain(FAKE_ANSWER);
  for (const key of ['intake', 'design', 'review']) {
    const step = audit.steps.find((row: { step_key: string }) => row.step_key === key);
    expect(step.status, `${key} 已结算`).toBe('succeeded');
    const output = step.output as { job_id: string; session_id: string; answer_chars: number; duration_ms: number };
    expect(output.job_id).toBeTruthy();
    expect(String(output.session_id)).toMatch(/^ses_/);
    expect(output.answer_chars).toBe(FAKE_ANSWER.length);
    expect(output.duration_ms).toBeGreaterThanOrEqual(0);
  }
  // The delegation state rides the existing /runs job tree: three succeeded opencode.run jobs bound to the
  // run — no new API surface.
  const delegateJobs = ((await apiJson('GET', `/api/jobs?projectId=${project.id}`)).body.jobs as
    Array<{ kind: string; state: string; workflow_run_id: string | null }>)
    .filter(job => job.kind === 'opencode.run');
  expect(delegateJobs).toHaveLength(3);
  expect(delegateJobs.every(job => job.state === 'succeeded')).toBe(true);
  expect(delegateJobs.every(job => job.workflow_run_id === runId)).toBe(true);

  // The service password existed only in the Worker's memory: the receipt carries it, the database (the
  // event rows included) never does — the real-execution-events scan, over this run's own store.
  const storedPassword = (JSON.parse(readFileSync(receipt!, 'utf8')) as { password?: string }).password;
  expect(typeof storedPassword).toBe('string');
  expect((storedPassword as string).length).toBeGreaterThanOrEqual(16);
  const databaseText = ['workbench.sqlite', 'workbench.sqlite-wal', 'workbench.sqlite-shm']
    .map(name => join(dataDirectory!, name))
    .filter(name => existsSync(name))
    .map(name => readFileSync(name).toString('latin1'))
    .join('\n');
  expect(databaseText.includes(storedPassword as string), 'the password appears in the database file').toBe(false);
  const scan = new (Sqlite as any)(join(dataDirectory!, 'workbench.sqlite'), { readonly: true });
  try {
    const rows = scan.prepare('SELECT payload_json FROM execution_events').all() as
      Array<{ payload_json: string }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.payload_json.includes(storedPassword as string), 'the password appears in an event row').toBe(false);
    }
  } finally { scan.close(); }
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

test('REQ-37/43 executors: a rostered agent step runs its named agent for real, mcp and project_task fail closed', async () => {
  // The discovered environment the publish facts need: one installed agent, one plain MCP server —
  // the same fixture shape the api matrix test registers, in the project test one created. REQ-43 adds
  // the execution roster: the publish also demands the named agent be registered, with a read-only
  // profile here, so the step passes straight through under its own name.
  const realData = realpathSync(dataDirectory!);
  const cmdbRoot = join(realData, 'cmdb');
  mkdirSync(join(cmdbRoot, '.opencode', 'agents'), { recursive: true });
  writeFileSync(join(cmdbRoot, '.opencode', 'agents', 'worker-a.md'),
    '---\ndescription: "Fixture worker"\nmode: subagent\n---\n\nFixture body.\n');
  writeFileSync(join(cmdbRoot, 'opencode.json'), JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    mcp: { servers: { helper: { command: ['node', 'helper.js'] } } },
  }));
  writeFileSync(join(cmdbRoot, 'hulane-workflow-roster.json'), `${JSON.stringify({
    entries: [{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false }],
  }, null, 2)}\n`);
  const project = ((await apiJson('GET', '/api/projects')).body.projects as Array<{ id: string; slug: string }>)
    .find(row => row.slug === 'cmdb')!;
  const itemId = 'd1d1d1d1-0000-4000-8000-000000000001';
  const publish = async (name: string, document: unknown): Promise<string> => {
    const draft = await apiJson('POST', '/api/workflows/designer/drafts',
      { name, source: 'blank', document, projectId: project.id });
    expect(draft.status, draft.body && JSON.stringify(draft.body).slice(0, 200)).toBe(201);
    const published = await apiJson('POST', `/api/workflows/designer/drafts/${(draft.body as { id: string }).id}/publish`,
      { projectId: project.id });
    expect(published.status, JSON.stringify(published.body).slice(0, 300)).toBe(200);
    return (published.body as { definition: { id: string } }).definition.id;
  };
  const startAndWait = async (definitionId: string): Promise<{ status: string; audit: any }> => {
    const started = await apiJson('POST', '/api/workflows/runs', { definitionId, workItemId: itemId });
    expect(started.status, JSON.stringify(started.body).slice(0, 200)).toBe(201);
    const runId = (started.body as { run: { id: string } }).run.id;
    const deadline = Date.now() + 120_000;
    let status = '';
    let audit: any;
    while (Date.now() < deadline) {
      audit = (await apiJson('GET', `/api/workflows/runs/${runId}`)).body;
      status = audit.run.status;
      if (status === 'succeeded' || status === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    return { status, audit };
  };

  // Main flow (REQ-43 roster route over REQ-37's chain): the instructed agent step delegates on the
  // deterministic key to a real opencode.run job; the named agent rides the payload, is proved against
  // its read-only roster profile before any prompt, and the settlement records the anchors and the agent
  // that actually executed — the roster agent itself.
  const agentDefinition = await publish('wf-executors-agent', {
    steps: [{ key: 'do', kind: 'agent', payload: { agent: 'worker-a', instruction: '只读分析当前仓库。' } }],
  });
  const agentRun = await startAndWait(agentDefinition);
  expect(agentRun.status, JSON.stringify(agentRun.audit.steps)).toBe('succeeded');
  const doStep = agentRun.audit.steps.find((row: { step_key: string }) => row.step_key === 'do');
  expect(doStep.status).toBe('succeeded');
  const output = doStep.output as {
    job_id: string; session_id: string; agent: string; answer_chars: number; duration_ms: number;
  };
  expect(output.job_id).toBeTruthy();
  expect(String(output.session_id)).toMatch(/^ses_/);
  expect(output.agent).toBe('worker-a', 'the settlement names the roster agent that ran');
  expect(output.answer_chars).toBe(FAKE_ANSWER.length);
  const delegated = agentRun.audit.events.filter((row: { event_type: string }) => row.event_type === 'step_delegated');
  expect(delegated.map((row: { payload: { step: string; kind: string } }) => [row.payload.step, row.payload.kind]))
    .toEqual([['do', 'agent']]);
  expect(JSON.stringify(agentRun.audit.events)).not.toContain('只读分析当前仓库。');

  // Fail-closed track one (D2=c): the worker holds no host server, so the mcp step fails closed with a
  // readable reason and its successor never sneaks past — no process was started to have something to ask.
  const mcpDefinition = await publish('wf-executors-mcp', {
    steps: [
      { key: 'check', kind: 'mcp', payload: { server: 'helper' } },
      { key: 'after', kind: 'review', dependsOn: ['check'] },
    ],
  });
  const mcpRun = await startAndWait(mcpDefinition);
  expect(mcpRun.status).toBe('failed');
  const check = mcpRun.audit.steps.find((row: { step_key: string }) => row.step_key === 'check');
  expect(check.status).toBe('failed');
  expect(String(check.error)).toMatch(/失败关闭/);
  expect(mcpRun.audit.steps.find((row: { step_key: string }) => row.step_key === 'after').status).toBe('pending');

  // Fail-closed track two (D3=c): the project_task step still has no executor anywhere — the same
  // human-readable no-executor failure, successors pending, nothing skipped.
  const taskDefinition = await publish('wf-executors-task', {
    steps: [
      { key: 'hand', kind: 'project_task', payload: { project: 'cmdb' } },
      { key: 'after', kind: 'review', dependsOn: ['hand'] },
    ],
  });
  const taskRun = await startAndWait(taskDefinition);
  expect(taskRun.status).toBe('failed');
  const hand = taskRun.audit.steps.find((row: { step_key: string }) => row.step_key === 'hand');
  expect(hand.status).toBe('failed');
  expect(String(hand.error)).toMatch(/project_task.*没有已注册的执行器/);
  expect(taskRun.audit.steps.find((row: { step_key: string }) => row.step_key === 'after').status).toBe('pending');
});
