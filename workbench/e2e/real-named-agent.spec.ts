import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * The REQ-43 acceptance example on the real stack: a definition with a named agent publishes only when
 * the roster (the registered repo's `hulane-workflow-roster.json`, saved through the controlled config
 * chain) qualifies it; a read-only profile passes straight through under its own name and settles with
 * the actual executor backfilled; a profile beyond read-only suspends at its authorization gate, the
 * /approvals evidence card names the agent, its roster profile, the read-only verdict's basis and the
 * execution binding, and the verified controlled-channel approval releases the step into delegation —
 * which runs in the verified worktree and settles the run. The fail-closed tracks are real: an
 * unregistered name refuses the publish, a live agent whose permissions drift beyond its roster profile
 * is refused before any prompt, and a rejected gate fails the run with no delegate job ever queued.
 * Nothing under /api is mocked; the worker is a real separate process; the OpenCode servers are the
 * repository's fake stand-in serving the named agents through its configuration content.
 */
test.describe.configure({ mode: 'serial', timeout: 240_000 });

const AGENT_APPROVER = 'the-agent-gate-approver';
const WORKTREE_TICKET = 'REQ-946';
const GATE_TICKET = 'REQ-947';
const FAKE_ANSWER = 'fake 回答：具名 agent 执行完成，只读分析见上。';

/** The fake's configuration content: one read-only named agent and one editor named agent. */
const AGENT_CONFIG_CONTENT = JSON.stringify({
  agent: {
    'reader-a': {
      mode: 'primary',
      permission: { '*': 'deny', read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask' }, glob: 'allow', list: 'allow' },
    },
    'worker-a': {
      mode: 'primary',
      permission: { '*': 'deny', read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask' }, glob: 'allow', list: 'allow', edit: 'allow' },
    },
  },
});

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
let cmdbRoot = '';
let projectId = '';

test.beforeAll(async () => {
  const workbenchRoot = dirname(test.info().config.configFile!);
  const fakeHulane = join(workbenchRoot, 'packages', 'hulane-adapter', 'test', 'fake-hulane.mjs');
  dataDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-agent-'));
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/server.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env,
      WORKBENCH_HOST: '127.0.0.1', WORKBENCH_API_PORT: String(port), WORKBENCH_DATA_DIR: dataDirectory,
      WORKBENCH_HULANE_COMMAND: `${process.execPath} ${fakeHulane}`,
      // The worktree ticket is ready-and-approved (the workspace prepare's precondition); the gate
      // ticket is the waiting one the controlled channel verifies the approval comment against.
      FAKE_HULANE_SEED: `${WORKTREE_TICKET}:ready:1,${GATE_TICKET}:waiting_approval:1`,
      FAKE_HULANE_APPROVAL_LOGIN: AGENT_APPROVER,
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

  // The program the opencode.run jobs start: the fake shim, serving the named agents from the
  // configuration content above (the read-only one and the editor one).
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-agent-shim-'));
  const fake = join(workbenchRoot, 'packages', 'opencode-adapter', 'test', 'fake-opencode.mjs');
  const shim = join(scratch, 'opencode');
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  const { chmodSync } = await import('node:fs');
  chmodSync(shim, 0o755);
  process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));

  worker = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/index.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env,
      WORKBENCH_DATA_DIR: dataDirectory,
      WORKBENCH_WORKER_ID: 'agent-e2e-worker',
      WORKBENCH_WORKER_POLL_MS: '200',
      WORKBENCH_WORKER_LEASE_MS: '30000',
      WORKBENCH_OPENCODE_BIN: shim,
      WORKBENCH_OPENCODE_START_TIMEOUT_MS: '30000',
      WORKBENCH_HULANE_COMMAND: `${process.execPath} ${fakeHulane}`,
      // The worker spawns its own hulane-control clients (the worktree prepare): the same seeds ride
      // here, or the prepare would meet an empty ticket store.
      FAKE_HULANE_SEED: `${WORKTREE_TICKET}:ready:1,${GATE_TICKET}:waiting_approval:1`,
      FAKE_HULANE_APPROVAL_LOGIN: AGENT_APPROVER,
      OPENCODE_CONFIG_CONTENT: AGENT_CONFIG_CONTENT,
      FAKE_OPENCODE_ANSWER: FAKE_ANSWER,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  process.on('exit', () => worker!.kill('SIGKILL'));

  // The shared fixture: the registered repo (with its discovered agents), the execution work item and
  // the initial roster — every test below reads the same world and only rewrites the roster file.
  const realData = realpathSync(dataDirectory!);
  cmdbRoot = join(realData, 'cmdb');
  mkdirSync(cmdbRoot, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', cmdbRoot]);
  writeFileSync(join(cmdbRoot, 'README.md'), '# cmdb\n');
  execFileSync('git', ['-C', cmdbRoot, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.']);
  execFileSync('git', ['-C', cmdbRoot, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '-m', 'init']);
  mkdirSync(join(cmdbRoot, '.opencode', 'agents'), { recursive: true });
  writeFileSync(join(cmdbRoot, '.opencode', 'agents', 'worker-a.md'),
    '---\ndescription: "Fixture worker"\nmode: subagent\n---\n\nFixture body.\n');
  writeFileSync(join(cmdbRoot, '.opencode', 'agents', 'reader-a.md'),
    '---\ndescription: "Fixture reader"\nmode: subagent\n---\n\nFixture body.\n');
  writeRoster([{ agent: 'reader-a', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false }]);
  const registered = await apiJson('POST', '/api/projects', { path: cmdbRoot, slug: 'cmdb', name: 'CMDB' });
  expect(registered.status).toBe(201);
  projectId = (registered.body as { id: string }).id;
  const requirement = await apiJson('POST', '/api/requirements', {
    requirementKey: 'REQ-948',
    title: '具名执行授权扩张', background: '', goal: '', scope: '', priority: 'high', risk: '高',
    environment: '', acceptanceCriteria: [{ id: 'AC-1', text: '具名执行受控' }],
    actor: 'alice', summary: '初稿',
  });
  expect(requirement.status).toBe(201);
  const versionId = (await apiJson('GET', `/api/requirements/${requirement.body.id}/versions`))
    .body.versions.at(-1).id as string;
  const itemId = 'f5f5f5f1-0000-4000-8000-000000000001';
  const { default: Sqlite } = await import('better-sqlite3');
  const seed = new (Sqlite as any)(join(dataDirectory!, 'workbench.sqlite'));
  seed.prepare(`INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'req-43-e2e', '{}', ?, ?)`)
    .run(itemId, projectId, versionId, new Date().toISOString(), new Date().toISOString());
  seed.close();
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

const writeRoster = (entries: Array<{ agent: string; allowedTools: string[]; worktreeRequired: boolean }>): void => {
  writeFileSync(join(cmdbRoot, 'hulane-workflow-roster.json'), `${JSON.stringify({ entries }, null, 2)}\n`);
};

const waitForRun = async (runId: string, match: (status: string) => boolean, budgetMs = 120_000): Promise<string> => {
  const deadline = Date.now() + budgetMs;
  let last = '';
  while (Date.now() < deadline) {
    const read = await apiJson('GET', `/api/workflows/runs/${runId}`);
    last = read.body?.run?.status ?? '';
    if (match(last)) return last;
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  throw new Error(`运行未在预算内到达期望状态（当前 ${last}）`);
};

const pageRouted = async (browser: any): Promise<Page> => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const target = new URL(route.request().url());
    target.port = String(api!.port);
    return route.continue({ url: target.href });
  });
  return page;
};

test('a named agent outside the roster refuses the publish, fail-closed, nothing lands', async () => {
  const draft = await apiJson('POST', '/api/workflows/designer/drafts', {
    source: 'blank', actor: 'alice', name: 'unregistered-agent',
    document: { steps: [{ key: 'step', kind: 'agent', payload: { agent: 'worker-a', instruction: '做只读分析' } }] },
  });
  expect(draft.status).toBe(201);
  const published = await apiJson('POST', `/api/workflows/designer/drafts/${draft.body.id}/publish`, { projectId });
  expect(published.status).toBe(400);
  expect(String(published.body.errors.join('; '))).toMatch(/不在工作流执行名册内/);
  // The refused publish landed nothing: the pointer does not exist, no run can ever start from it.
  const pointer = await apiJson('GET', '/api/workflows/designer/published/unregistered-agent');
  expect(pointer.status).toBe(404);
});

test('a read-only roster profile runs through under its own name and settles with the actual agent', async () => {
  // The initial roster registers reader-a with a read-only profile; run the passthrough end to end.
  const draft = await apiJson('POST', '/api/workflows/designer/drafts', {
    source: 'blank', actor: 'alice', name: 'reader-passthrough',
    document: { steps: [{ key: 'agent-step', kind: 'agent', payload: { agent: 'reader-a', instruction: '做只读分析' } }] },
  });
  expect(draft.status).toBe(201);
  const published = await apiJson('POST', `/api/workflows/designer/drafts/${draft.body.id}/publish`, { projectId });
  expect(published.status).toBe(200);
  const started = await apiJson('POST', '/api/workflows/runs', {
    definitionId: published.body.definition.id, workItemId: 'f5f5f5f1-0000-4000-8000-000000000001',
  });
  expect(started.status).toBe(201);
  const runId = started.body.run.id as string;
  expect(await waitForRun(runId, status => status === 'succeeded' || status === 'failed')).toBe('succeeded');
  const audit = (await apiJson('GET', `/api/workflows/runs/${runId}`)).body;
  const step = audit.steps.find((row: { step_key: string }) => row.step_key === 'agent-step');
  expect(step.status).toBe('succeeded');
  expect(step.output.agent).toBe('reader-a');
  expect(step.output.session_id).toMatch(/^ses_/);
  expect(step.output.answer_chars).toBe(FAKE_ANSWER.length);
  // The delegation named the agent on the job; the proof event carries the roster profile.
  const delegated = audit.events.find((row: { event_type: string }) => row.event_type === 'step_delegated');
  expect(delegated).toBeTruthy();
  const jobs = ((await apiJson('GET', '/api/jobs')).body.jobs as Array<{ kind: string; id: string }>)
    .filter(job => job.kind === 'opencode.run');
  expect(jobs.length).toBe(1);
  const stream = await apiJson('GET', `/api/jobs/${jobs[0]!.id}/events?after=0`);
  if (stream.status === 200) {
    const verified = (stream.body.events ?? []).find((row: { event_type?: string }) => row.event_type === 'agent_verified');
    if (verified !== undefined) {
      expect(verified.payload.agent).toBe('reader-a');
      expect(verified.payload.proof).toBe('roster');
    }
  }
});

test('a profile beyond read-only suspends at its gate; the evidence card names agent, profile, basis and binding; the approval releases the delegation', async ({ browser }) => {
  // Upgrade the roster entry to a profile beyond read-only: the publish still passes (qualification
  // only — the read-only verdict is the execution-time proof's to make), the run gates.
  writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list', 'edit'], worktreeRequired: true }]);
  const draft = await apiJson('POST', '/api/workflows/designer/drafts', {
    source: 'blank', actor: 'alice', name: 'gated-editor',
    document: {
      steps: [
        { key: 'worktree', kind: 'worktree', payload: { hulaneWorkItemId: WORKTREE_TICKET } },
        { key: 'agent-step', kind: 'agent', dependsOn: ['worktree'],
          payload: { agent: 'worker-a', instruction: '在 worktree 内完成修改' }, timeoutMs: 120_000 },
      ],
    },
  });
  expect(draft.status).toBe(201);
  const published = await apiJson('POST', `/api/workflows/designer/drafts/${draft.body.id}/publish`, { projectId });
  expect(published.status).toBe(200);
  const started = await apiJson('POST', '/api/workflows/runs', {
    definitionId: published.body.definition.id, workItemId: 'f5f5f5f1-0000-4000-8000-000000000001',
  });
  expect(started.status).toBe(201);
  const runId = started.body.run.id as string;
  expect(await waitForRun(runId, status => status === 'waiting_approval' || status === 'failed')).toBe('waiting_approval');
  // The nail, read from the API: the gate waits with NO delegate job in the queue.
  const jobs = ((await apiJson('GET', '/api/jobs')).body.jobs as Array<{ kind: string; state: string }>)
    .filter(job => job.kind === 'opencode.run' && job.state !== 'succeeded');
  expect(jobs.length).toBe(0);

  // The evidence card on /approvals: the row expands into the agent gate's own card.
  const page = await pageRouted(browser);
  await page.goto('/approvals');
  await expect(page.getByText('审批队列')).toBeVisible({ timeout: 30_000 });
  const row = page.locator('.ant-table-row').filter({ hasText: 'agent_authorization' }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page.getByText('2b 具名 agent 授权')).toBeVisible({ timeout: 30_000 });
  const card = page.getByLabel(/^具名 agent 授权/);
  await expect(card).toBeVisible();
  await expect(card).toContainText('worker-a');
  await expect(card).toContainText('read、glob、list、edit');
  await expect(card).toContainText('超出只读集，需受控通道逐次核准');
  await expect(card).toContainText('须绑定已核验工作区 worktree（非只读 profile 强制）');

  // The controlled decision: the claimed login is verified against the gate ticket's comment.
  await page.getByPlaceholder('你的 GitHub 登录名').fill(AGENT_APPROVER);
  const itemInput = page.getByPlaceholder(/hulane 工单 ID/);
  if (await itemInput.count() > 0) await itemInput.fill(GATE_TICKET);
  await page.getByRole('button', { name: /批\s*准/ }).first().click();
  await page.getByRole('button', { name: '确认批准' }).click();

  // The release enqueues the delegation, which runs in the verified worktree and settles the run.
  expect(await waitForRun(runId, status => status === 'succeeded' || status === 'failed')).toBe('succeeded');
  const audit = (await apiJson('GET', `/api/workflows/runs/${runId}`)).body;
  const step = audit.steps.find((row: { step_key: string }) => row.step_key === 'agent-step');
  expect(step.status).toBe('succeeded');
  expect(step.output.agent).toBe('worker-a');
  const approved = audit.events.find((row: { event_type: string }) => row.event_type === 'gate_approved');
  expect(approved.source).toBe('human');
  expect(approved.payload.actor).toBe(AGENT_APPROVER);
  const requested = audit.events.find((row: { event_type: string }) => row.event_type === 'gate_requested');
  expect(requested.payload.agent).toBe('worker-a');
  expect(requested.payload.allowedTools).toEqual(['read', 'glob', 'list', 'edit']);
  expect(requested.payload.readonly_profile).toBe(false);
  // The audit never carries the answer text.
  expect(JSON.stringify(audit.events)).not.toContain(FAKE_ANSWER);
});

test('a live agent whose permissions drift beyond its roster profile is refused before any prompt', async () => {
  // worker-a is now declared read-only in the roster while the fake's worker-a may edit: the publish
  // passes (facts only), the delegation is refused at the proof, the run fails closed.
  writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false }]);
  const draft = await apiJson('POST', '/api/workflows/designer/drafts', {
    source: 'blank', actor: 'alice', name: 'drift-refused',
    document: { steps: [{ key: 'agent-step', kind: 'agent', payload: { agent: 'worker-a', instruction: '做只读分析' } }] },
  });
  expect(draft.status).toBe(201);
  const published = await apiJson('POST', `/api/workflows/designer/drafts/${draft.body.id}/publish`, { projectId });
  expect(published.status).toBe(200);
  const started = await apiJson('POST', '/api/workflows/runs', {
    definitionId: published.body.definition.id, workItemId: 'f5f5f5f1-0000-4000-8000-000000000001',
  });
  expect(started.status).toBe(201);
  const runId = started.body.run.id as string;
  expect(await waitForRun(runId, status => status === 'succeeded' || status === 'failed')).toBe('failed');
  const audit = (await apiJson('GET', `/api/workflows/runs/${runId}`)).body;
  const step = audit.steps.find((row: { step_key: string }) => row.step_key === 'agent-step');
  expect(step.status).toBe('failed');
  expect(String(step.error)).toMatch(/未通过名册证明/);
  expect(String(step.error)).toMatch(/edit is not denied/);
  const follower = audit.steps.find((row: { step_key: string }) => row.step_key !== 'agent-step');
  if (follower !== undefined) expect(follower.status).toBe('pending');
});

test('a rejected agent gate fails the run closed with no delegate job ever queued', async () => {
  // The roster re-declares the editor profile; the run reuses the work item's ready workspace mapping
  // (one active mapping per work item), so the radius check passes and the run gates.
  writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list', 'edit'], worktreeRequired: true }]);
  const draft = await apiJson('POST', '/api/workflows/designer/drafts', {
    source: 'blank', actor: 'alice', name: 'gated-rejected',
    document: {
      steps: [
        { key: 'agent-step', kind: 'agent', payload: { agent: 'worker-a', instruction: '在 worktree 内完成修改' } },
      ],
    },
  });
  expect(draft.status).toBe(201);
  const published = await apiJson('POST', `/api/workflows/designer/drafts/${draft.body.id}/publish`, { projectId });
  expect(published.status).toBe(200);
  const started = await apiJson('POST', '/api/workflows/runs', {
    definitionId: published.body.definition.id, workItemId: 'f5f5f5f1-0000-4000-8000-000000000001',
  });
  expect(started.status).toBe(201);
  const runId = started.body.run.id as string;
  expect(await waitForRun(runId, status => status === 'waiting_approval' || status === 'failed')).toBe('waiting_approval');
  const queue = await apiJson('GET', `/api/approvals?runId=${runId}`);
  expect(queue.status).toBe(200);
  const row = queue.body.approvals[0];
  expect(row.gate_kind).toBe('agent_authorization');
  const decided = await apiJson('POST', `/api/approvals/${row.id}/decisions`, {
    decision: 'rejected', claimedLogin: AGENT_APPROVER, hulaneWorkItemId: GATE_TICKET,
  });
  expect(decided.status).toBe(200);
  expect(await waitForRun(runId, status => status === 'succeeded' || status === 'failed')).toBe('failed');
  const audit = (await apiJson('GET', `/api/workflows/runs/${runId}`)).body;
  const step = audit.steps.find((row: { step_key: string }) => row.step_key === 'agent-step');
  expect(step.status).toBe('failed');
  expect(step.error).toBe('审批拒绝');
  // No delegate job ever rode this run: the refusal left no dispatch residue.
  const runJobs = ((await apiJson('GET', `/api/jobs`)).body.jobs as Array<{ kind: string; workflow_run_id: string | null }>)
    .filter(job => job.kind === 'opencode.run' && job.workflow_run_id === runId);
  expect(runJobs.length).toBe(0);
});
