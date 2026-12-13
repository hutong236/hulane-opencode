import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';

/**
 * The WB-017 acceptance example on the real stack: a workflow run prepares an execution work item's workspace
 * through the Hulane worktree capability (the repository's fake MCP behind the same WORKBENCH_HULANE_COMMAND
 * seam the API already uses — a real git worktree lands on disk), the run's code step executes inside the
 * worktree (pwd is the evidence), a bound `opencode.run` job starts its server there and records the session
 * into the mapping, a broken worktree refuses the binding fail-closed, and a dirty worktree refuses a confirmed
 * cleanup with 409 until a person clears it. Nothing under /api is mocked; the Worker is a real separate
 * process sharing only the SQLite database with the API.
 *
 * A second case drives the same flow through the real hulane-control MCP and the real OpenCode CLI; it is
 * skipped unless both gates are set (WORKBENCH_REAL_MODEL_TEST=1 and WORKBENCH_REAL_HULANE_MCP=1 plus a real
 * Hulane repository/ticket), since it mutates real control-plane state and runs the public model.
 */
test.describe.configure({ mode: 'serial', timeout: 240_000 });

const run = promisify(execFile);
const CLI = process.env.OPENCODE_BIN ?? 'opencode';
const TICKET = 'REQ-970';
/** Every ticket the fake seeds for this file's prepares: ready ones for the happy paths, a non-ready one for D4. */
const SEEDS = [`${TICKET}:ready:1`, 'REQ-971:ready:1', 'BUG-972:planning:1'].join(',');

async function cliVersion(): Promise<string | null> {
  try {
    const { stdout } = await run(CLI, ['--version'], { encoding: 'utf8' });
    return stdout.replace(/\u001b\[[0-9;]*m/g, '').trim();
  } catch { return null; }
}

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
let workerOutput = '';
let dataDirectory: string | undefined;
let marks: string | undefined;
const ANSWER = 'fake 回答：工作区内只读巡检完成';

const call = async (method: 'GET' | 'POST', path: string, payload?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${api!.origin}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
};

interface RunDetail {
  run: { id: string; status: string };
  steps: Array<{ step_key: string; status: string; output: Record<string, unknown> | null; error: string | null }>;
}

const git = (root: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

test.beforeAll(async () => {
  const workbenchRoot = dirname(test.info().config.configFile!);
  dataDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-workspace-'));
  const port = await freePort();
  const fakeHulane = join(workbenchRoot, 'packages', 'hulane-adapter', 'test', 'fake-hulane.mjs');
  const hulaneCommand = `${process.execPath} ${fakeHulane}`;
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/server.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env, WORKBENCH_HOST: '127.0.0.1', WORKBENCH_API_PORT: String(port),
      WORKBENCH_DATA_DIR: dataDirectory, WORKBENCH_HULANE_COMMAND: hulaneCommand,
      FAKE_HULANE_SEED: SEEDS,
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

  // The fake OpenCode behind a shim, and the marks dir whose sweep ends whatever a failure left.
  const shim = join(dataDirectory, 'opencode');
  const fake = join(workbenchRoot, 'packages', 'opencode-adapter', 'test', 'fake-opencode.mjs');
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  chmodSync(shim, 0o755);
  marks = join(dataDirectory, 'running');
  mkdirSync(marks);

  const workerChild: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/index.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env,
      WORKBENCH_DATA_DIR: dataDirectory,
      WORKBENCH_WORKER_ID: 'workspace-e2e-worker',
      WORKBENCH_WORKER_POLL_MS: '200',
      WORKBENCH_WORKER_LEASE_MS: '60000',
      WORKBENCH_HULANE_COMMAND: hulaneCommand,
      WORKBENCH_OPENCODE_BIN: shim,
      WORKBENCH_OPENCODE_START_TIMEOUT_MS: '30000',
      FAKE_HULANE_SEED: SEEDS,
      FAKE_OPENCODE_ANSWER: ANSWER,
      FAKE_OPENCODE_PIDS: marks,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = (chunk: Buffer) => { workerOutput = (workerOutput + chunk.toString()).slice(-16_384); };
  workerChild.stdout?.on('data', collect);
  workerChild.stderr?.on('data', collect);
  process.on('exit', () => workerChild.kill('SIGKILL'));
  worker = workerChild;
});

test.afterAll(async () => {
  worker?.kill('SIGTERM');
  await api?.stop();
  if (marks) {
    for (const mark of readdirSafe(marks)) {
      try { process.kill(Number(mark), 'SIGKILL'); } catch { /* gone */ }
    }
  }
  if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
});

function readdirSafe(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

/** One project with a real Git root, its requirement version and one execution work item. */
async function registerProject(slug: string, requirementKey: string): Promise<{
  projectId: string; itemId: string; root: string; versionId: string;
}> {
  const root = join(realpathSync(dataDirectory!), slug);
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
  // A Hulane-managed repository ignores its control directory, exactly like this repository's own .gitignore.
  writeFileSync(join(root, '.gitignore'), '.hulane/\n');
  writeFileSync(join(root, 'README.md'), `# ${slug}\n`);
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init');
  const registered = await call('POST', '/api/projects', { path: root, slug, name: slug.toUpperCase() });
  expect(registered.status).toBe(201);
  const projectId = registered.body.id as string;
  const requirement = await call('POST', '/api/requirements', {
    requirementKey, title: `工作区隔离 ${slug}`, background: '', goal: '', scope: '', priority: 'high',
    risk: '低', environment: '', acceptanceCriteria: [{ id: 'AC-1', text: '工作区就绪' }],
    actor: 'alice', summary: '初稿',
  });
  expect(requirement.status).toBe(201);
  const versionId = (await call('GET', `/api/requirements/${requirement.body.id}/versions`))
    .body.versions.at(-1).id as string;
  const itemId = randomUUID();
  const { default: Sqlite } = await import('better-sqlite3');
  const seed = new (Sqlite as any)(join(dataDirectory!, 'workbench.sqlite'));
  seed.prepare(`INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, '{}', ?, ?)`)
    .run(itemId, projectId, versionId, `subtask-${slug}`, new Date().toISOString(), new Date().toISOString());
  seed.close();
  return { projectId, itemId, root, versionId };
}

const waitForJob = async (jobId: string, timeoutMs = 60_000): Promise<any> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const read = await call('GET', `/api/jobs/${jobId}`);
    if (read.body.job.state !== 'pending' && read.body.job.state !== 'running') return read.body.job;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`job ${jobId} did not finish in time`);
};

const waitForRun = async (runId: string, statuses: string[], timeoutMs = 120_000): Promise<RunDetail> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const read = await call('GET', `/api/workflows/runs/${runId}`);
    if (statuses.includes(read.body.run.status)) return read.body as RunDetail;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error(`run ${runId} did not reach ${statuses.join('/')} in time; worker tail: ${workerOutput.slice(-400)}`);
};

test('a run prepares its workspace through Hulane and its code step executes inside the worktree', async () => {
  const p = await registerProject('cmdb-ws', 'REQ-970');
  const published = await call('POST', '/api/workflows', {
    name: 'ws-e2e-flow', document: { steps: [
      { key: 'worktree', kind: 'worktree', payload: { hulaneWorkItemId: TICKET } },
      { key: 'probe', kind: 'code', dependsOn: ['worktree'], payload: { command: 'pwd' }, timeoutMs: 60_000 },
    ] },
  });
  expect(published.status, JSON.stringify(published.body).slice(0, 300)).toBe(201);
  const started = await call('POST', '/api/workflows/runs', {
    definitionId: published.body.id, workItemId: p.itemId,
  });
  expect(started.status).toBe(201);
  const runId = started.body.run.id as string;

  const detail = await waitForRun(runId, ['succeeded', 'failed']);
  expect(detail.run.status, JSON.stringify(detail.steps).slice(0, 400)).toBe('succeeded');
  const worktree = detail.steps.find(step => step.step_key === 'worktree')!;
  expect(worktree.status).toBe('succeeded');
  const workspaceId = worktree.output!.workspace_id as string;
  expect(typeof workspaceId).toBe('string');
  // pwd is the evidence: the code step ran inside the prepared worktree, not the repository root.
  const probe = detail.steps.find(step => step.step_key === 'probe')!;
  expect(probe.status).toBe('succeeded');
  expect(probe.output!.stdout).toBe(join(p.root, '.hulane', 'worktrees', TICKET));

  // The status API answers the operator surface: the full worktree path, a ready row, a passing check.
  const status = await call('GET', `/api/workspaces/${workspaceId}`);
  expect(status.status).toBe(200);
  expect(status.body.workspace.state).toBe('ready');
  expect(status.body.workspace.worktree_path).toBe(join(p.root, '.hulane', 'worktrees', TICKET));
  expect(status.body.workspace.branch).toBe(`hulane/${TICKET.toLowerCase()}`);
  expect(status.body.check.ok).toBe(true);
  // The project's own checkout stands untouched: main, clean (the control directory is ignored).
  expect(git(p.root, 'branch', '--show-current')).toBe('main');
  expect(git(p.root, 'status', '--porcelain')).toBe('');
  // The database reached migration 24 on this real stack (23 = REQ-49 requirement_domain_deletable,
  // 24 = REQ-51 audit_tables_deletable,随本启动落位).
  const { default: Sqlite } = await import('better-sqlite3');
  const db = new (Sqlite as any)(join(dataDirectory!, 'workbench.sqlite'));
  const version = Number(db.pragma('user_version', { simple: true }));
  db.close();
  expect(version).toBe(24);
});

test('a bound opencode.run job runs its session in the worktree and records it into the mapping', async () => {
  const p = await registerProject('binding-ws', 'REQ-971');
  const published = await call('POST', '/api/workflows', {
    name: 'ws-binding-flow', document: { steps: [
      { key: 'worktree', kind: 'worktree', payload: { hulaneWorkItemId: 'REQ-971' } },
    ] },
  });
  expect(published.status).toBe(201);
  const started = await call('POST', '/api/workflows/runs', {
    definitionId: published.body.id, workItemId: p.itemId,
  });
  expect(started.status).toBe(201);
  const detail = await waitForRun(started.body.run.id, ['succeeded', 'failed']);
  expect(detail.run.status).toBe('succeeded');
  const workspaceId = detail.steps.find(step => step.step_key === 'worktree')!.output!.workspace_id as string;

  // The bound job goes through the real queue and runs against the worktree.
  const enqueued = await call('POST', '/api/jobs', {
    kind: 'opencode.run', projectId: p.projectId, idempotencyKey: 'ws-e2e-bound-0001',
    payload: { instruction: '在批准的 worktree 里巡检', timeoutMs: 60_000, workspaceId },
  });
  expect(enqueued.status).toBe(201);
  const job = await waitForJob(enqueued.body.id as string);
  expect(job.state, String(job.error)).toBe('succeeded');
  expect(String(job.result.sessionId)).toMatch(/^ses_/);
  expect(job.result.workspace.id).toBe(workspaceId);
  expect(job.opencode_session_id).toBe(job.result.sessionId);
  // The mapping row released the attempt at its settlement (rework B1, decisions D7): the durable session
  // facts are the job's own row and its event stream (bound → released, same session id), while the
  // workspace row is ready — and cleanable — again.
  const status = await call('GET', `/api/workspaces/${workspaceId}`);
  expect(status.body.workspace.state).toBe('ready');
  expect(status.body.workspace.opencode_session_id).toBeNull();
  const stream = await call('GET', `/api/jobs/${job.id}/events?limit=200`);
  const types = (stream.body.events as Array<{ event_type: string }>).map(row => row.event_type);
  expect(types).toContain('workspace_bound');
  expect(types).toContain('workspace_released');
  // The repository root has no writes.
  expect(git(p.root, 'status', '--porcelain')).toBe('');
});

test('a worktree whose realpath escapes the repository refuses the binding fail-closed', async () => {
  const p = await registerProject('escape-ws', 'REQ-973');
  const published = await call('POST', '/api/workflows', {
    name: 'ws-escape-flow', document: { steps: [
      { key: 'worktree', kind: 'worktree', payload: { hulaneWorkItemId: TICKET } },
    ] },
  });
  const started = await call('POST', '/api/workflows/runs', {
    definitionId: published.body.id, workItemId: p.itemId,
  });
  const detail = await waitForRun(started.body.run.id, ['succeeded', 'failed']);
  expect(detail.run.status).toBe('succeeded');
  const workspaceId = detail.steps.find(step => step.step_key === 'worktree')!.output!.workspace_id as string;
  const status = await call('GET', `/api/workspaces/${workspaceId}`);
  const worktreePath = status.body.workspace.worktree_path as string;

  // The world moves: the worktree path becomes a symlink pointing out of the repository.
  rmSync(worktreePath, { recursive: true, force: true });
  const outside = join(realpathSync(dataDirectory!), 'outside-escape');
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, worktreePath, 'dir');

  // One attempt: a fail-closed refusal does not improve by being retried, and the final error is the
  // refusal itself, not a later attempt's needs_attention echo.
  const enqueued = await call('POST', '/api/jobs', {
    kind: 'opencode.run', projectId: p.projectId, idempotencyKey: 'ws-e2e-escape-0001', maxAttempts: 1,
    payload: { instruction: '不该被发送', timeoutMs: 60_000, workspaceId },
  });
  expect(enqueued.status).toBe(201);
  const job = await waitForJob(enqueued.body.id as string);
  expect(job.state).toBe('failed');
  expect(String(job.error)).toMatch(/符号链接逃逸/);
  expect(job.opencode_session_id).toBeNull();
  // The workspace waits at needs_attention with the failed check on record.
  const refused = await call('GET', `/api/workspaces/${workspaceId}`);
  expect(refused.body.workspace.state).toBe('needs_attention');
  expect(refused.body.check.ok).toBe(false);
  expect(JSON.stringify(refused.body.check.problems)).toMatch(/越出项目仓库根/);
});

test('a dirty worktree refuses a confirmed cleanup with 409 and keeps the scene until the person clears it', async () => {
  const p = await registerProject('cleanup-ws', 'REQ-974');
  const published = await call('POST', '/api/workflows', {
    name: 'ws-cleanup-flow', document: { steps: [
      { key: 'worktree', kind: 'worktree', payload: { hulaneWorkItemId: 'REQ-971' } },
    ] },
  });
  const started = await call('POST', '/api/workflows/runs', {
    definitionId: published.body.id, workItemId: p.itemId,
  });
  const detail = await waitForRun(started.body.run.id, ['succeeded', 'failed']);
  expect(detail.run.status).toBe('succeeded');
  const workspaceId = detail.steps.find(step => step.step_key === 'worktree')!.output!.workspace_id as string;
  const status = await call('GET', `/api/workspaces/${workspaceId}`);
  const worktreePath = status.body.workspace.worktree_path as string;

  // The cleanup guards a real binding life: a bound job first runs against the worktree, settles, and its
  // release hands the workspace back — ready, unclaimed, exactly the state a removal may decide about.
  const enqueued = await call('POST', '/api/jobs', {
    kind: 'opencode.run', projectId: p.projectId, idempotencyKey: 'ws-e2e-cleanup-0001',
    payload: { instruction: '在批准的 worktree 里巡检', timeoutMs: 60_000, workspaceId },
  });
  expect(enqueued.status).toBe(201);
  const boundJob = await waitForJob(enqueued.body.id as string);
  expect(boundJob.state, String(boundJob.error)).toBe('succeeded');
  expect(boundJob.opencode_session_id).toBe(boundJob.result.sessionId);
  const released = await call('GET', `/api/workspaces/${workspaceId}`);
  expect(released.body.workspace.state).toBe('ready');
  expect(released.body.workspace.opencode_session_id).toBeNull();

  // The crashed session left uncommitted work in the worktree.
  const wip = join(worktreePath, 'WIP.md');
  writeFileSync(wip, '未提交的半成品\n');
  const dirtyCheck = await call('GET', `/api/workspaces/${workspaceId}`);
  expect(dirtyCheck.body.check.dirty).toBe(true);

  // Even a confirmed cleanup is refused: 409, the row waiting, the file exactly where it was.
  const refused = await call('POST', `/api/workspaces/${workspaceId}/cleanup`, { confirm: true, actor: 'operator' });
  expect(refused.status).toBe(409);
  expect(refused.body.reason).toBe('cleanup_refused');
  expect(refused.body.blockers).toContain('workspace_dirty');
  expect(refused.body.workspace.state).toBe('needs_attention');
  expect(refused.body.workspace.dirty).toBe(true);
  expect(existsSync(wip)).toBe(true);

  // A dry run names the blocker without moving anything.
  const dry = await call('POST', `/api/workspaces/${workspaceId}/cleanup`, { actor: 'operator' });
  expect(dry.status).toBe(409);
  expect(dry.body.blockers).toContain('workspace_dirty');

  // The person commits the half-work; the confirmed cleanup removes the row and lands the audit.
  git(worktreePath, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.');
  git(worktreePath, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'wip');
  const removed = await call('POST', `/api/workspaces/${workspaceId}/cleanup`, { confirm: true, actor: 'operator' });
  expect(removed.status).toBe(200);
  expect(removed.body.removed).toBe(true);
  expect(removed.body.workspace.state).toBe('removed');
  // The on-disk worktree stays: its cleanup is Hulane's or the human's, never this channel's.
  expect(existsSync(worktreePath)).toBe(true);
  // The worktree directory was prepared by a real git worktree add in the first place.
  expect(git(p.root, 'worktree', 'list')).toContain('REQ-971');
});

test('a prepare whose Hulane ticket is not ready is refused with a human-readable failure and no state change', async () => {
  const p = await registerProject('notready-ws', 'REQ-975');
  const published = await call('POST', '/api/workflows', {
    name: 'ws-notready-flow', document: { steps: [
      { key: 'worktree', kind: 'worktree', payload: { hulaneWorkItemId: 'BUG-972' } },
    ] },
  });
  expect(published.status).toBe(201);
  const started = await call('POST', '/api/workflows/runs', {
    definitionId: published.body.id, workItemId: p.itemId,
  });
  const detail = await waitForRun(started.body.run.id, ['succeeded', 'failed']);
  expect(detail.run.status).toBe('failed');
  const worktree = detail.steps.find(step => step.step_key === 'worktree')!;
  expect(worktree.status).toBe('failed');
  expect(String(worktree.error)).toMatch(/不满足创建前置/);
  expect(String(worktree.error)).toMatch(/BUG-972/);
  // No workspace row with a claim was left behind — the refusal is a needs_attention row with no naming.
  const list = await call('GET', `/api/workspaces?projectId=${p.projectId}`);
  expect((list.body.workspaces as Array<Record<string, unknown>>).length).toBe(1);
  expect(list.body.workspaces[0].state).toBe('needs_attention');
  expect(list.body.workspaces[0].worktree_path).toBeNull();
  // The project's checkout never saw a worktree or a write.
  expect(git(p.root, 'worktree', 'list')).not.toContain('BUG-972');
  expect(git(p.root, 'status', '--porcelain')).toBe('');
});

test('the same flow runs through the real hulane-control MCP and the real OpenCode CLI when both gates are set',
  async ({ }, testInfo) => {
    const installed = await cliVersion();
    const asked = process.env.WORKBENCH_REAL_MODEL_TEST === '1' && process.env.WORKBENCH_REAL_HULANE_MCP === '1';
    const realRepo = process.env.WORKBENCH_REAL_WORKSPACE_REPO;
    const realTicket = process.env.WORKBENCH_REAL_WORKSPACE_TICKET;
    test.skip(!asked || installed !== 'opencode v2.2.7' || !realRepo || !realTicket,
      `needs opencode v2.2.7 (found ${String(installed)}), WORKBENCH_REAL_MODEL_TEST=1, ` +
      `WORKBENCH_REAL_HULANE_MCP=1, WORKBENCH_REAL_WORKSPACE_REPO and WORKBENCH_REAL_WORKSPACE_TICKET: ` +
      'this case prepares a worktree through the real Hulane control plane and runs the public model');
    // A dedicated worker without the command override: the repository's own hulane server serves the prepares,
    // and the real CLI serves the session. The real repository must already hold a ready, approved ticket.
    const workbenchRoot = dirname(testInfo.config.configFile!);
    const realWorker: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/index.ts'], {
      cwd: workbenchRoot,
      env: {
        ...process.env, WORKBENCH_DATA_DIR: dataDirectory, WORKBENCH_WORKER_ID: 'workspace-real-worker',
        WORKBENCH_WORKER_POLL_MS: '300', WORKBENCH_WORKER_LEASE_MS: '120000',
        WORKBENCH_OPENCODE_BIN: CLI, WORKBENCH_OPENCODE_START_TIMEOUT_MS: '90000',
        WORKBENCH_HULANE_COMMAND: undefined, FAKE_HULANE_SEED: undefined, FAKE_OPENCODE_ANSWER: undefined,
        FAKE_OPENCODE_PIDS: undefined,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    process.on('exit', () => realWorker.kill('SIGKILL'));
    try {
      const registered = await call('POST', '/api/projects', {
        path: realRepo, slug: 'real-ws', name: 'Real Workspace',
      });
      expect(registered.status).toBe(201);
      const published = await call('POST', '/api/workflows', {
        name: 'ws-real-flow', document: { steps: [
          { key: 'worktree', kind: 'worktree', payload: { hulaneWorkItemId: realTicket } },
          { key: 'probe', kind: 'code', dependsOn: ['worktree'], payload: { command: 'pwd' }, timeoutMs: 60_000 },
        ] },
      });
      expect(published.status).toBe(201);
      // The run needs an execution work item of the real project — seeded over the shared database, as above.
      const requirement = await call('POST', '/api/requirements', {
        requirementKey: 'REQ-970', title: '真实工作区', background: '', goal: '', scope: '', priority: 'high',
        risk: '低', environment: '', acceptanceCriteria: [{ id: 'AC-1', text: '真实工作区就绪' }],
        actor: 'alice', summary: '初稿',
      });
      expect([201, 409]).toContain(requirement.status);
      const versionId = (await call('GET', `/api/requirements/${requirement.body.id}/versions`))
        .body.versions.at(-1).id as string;
      const itemId = randomUUID();
      const { default: Sqlite } = await import('better-sqlite3');
      const seed = new (Sqlite as any)(join(dataDirectory!, 'workbench.sqlite'));
      seed.prepare(`INSERT OR IGNORE INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, 'real-ws', '{}', ?, ?)`)
        .run(itemId, registered.body.id, versionId, new Date().toISOString(), new Date().toISOString());
      seed.close();
      const started = await call('POST', '/api/workflows/runs', {
        definitionId: published.body.id, workItemId: itemId,
      });
      expect(started.status).toBe(201);
      const detail = await waitForRun(started.body.run.id, ['succeeded', 'failed'], 180_000);
      expect(detail.run.status).toBe('succeeded');
      expect(detail.steps.find(step => step.step_key === 'probe')!.output!.stdout)
        .toBe(join(String(realRepo), '.hulane', 'worktrees', String(realTicket)));
    } finally {
      realWorker.kill('SIGTERM');
    }
  });
