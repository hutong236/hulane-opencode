import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';

/**
 * The WB-012 CP3a acceptance example on the real stack: an `opencode.run` job is enqueued over the real API and
 * a real standalone Worker process — sharing only the SQLite database — starts its own managed OpenCode server
 * (here the adapter's fake, behind the same shim a start by binary name would run), drives a real read-only
 * session through it, and finishes the job with the session recorded. Nothing under /api is mocked.
 *
 * A second case runs the same job against the real OpenCode CLI; it is skipped unless that CLI is the verified
 * 2.2.7 AND `WORKBENCH_REAL_MODEL_TEST=1` asks for it, since a prompt is run by the public model over the
 * network and a plain test run does not do that unasked.
 */
test.describe.configure({ mode: 'serial', timeout: 180_000 });

const run = promisify(execFile);
const CLI = process.env.OPENCODE_BIN ?? 'opencode';
/** `opencode v2.2.7` as the CLI prints it, or null when there is no such program. */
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

interface JobView {
  id: string;
  state: string;
  opencode_session_id: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
}

let api: { port: number; origin: string; stop(): Promise<void> } | undefined;
let worker: ChildProcess | undefined;
let workerOutput = '';
let dataDirectory: string | undefined;
let marks: string | undefined;
let receipt: string | undefined;
const ANSWER = 'fake 回答：仓库状态良好，没有发现待办事项';

const call = async (method: 'GET' | 'POST', path: string, payload?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${api!.origin}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
};

test.beforeAll(async () => {
  const workbenchRoot = dirname(test.info().config.configFile!);
  dataDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-oc-jobs-'));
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

  // The program the Worker is told to start: the fake, behind a small script that stands for `opencode`.
  const shim = join(dataDirectory, 'opencode');
  const fake = join(workbenchRoot, 'packages', 'opencode-adapter', 'test', 'fake-opencode.mjs');
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  chmodSync(shim, 0o755);
  // Every fake the Worker starts leaves a mark while it runs; the sweep ends whatever a failure left.
  marks = join(dataDirectory, 'running');
  mkdirSync(marks);
  receipt = join(dataDirectory, 'receipt.json');

  const workerChild: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/index.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env,
      WORKBENCH_DATA_DIR: dataDirectory,
      WORKBENCH_WORKER_ID: 'oc-jobs-worker',
      WORKBENCH_WORKER_POLL_MS: '200',
      WORKBENCH_WORKER_LEASE_MS: '60000',
      WORKBENCH_OPENCODE_BIN: shim,
      WORKBENCH_OPENCODE_START_TIMEOUT_MS: '30000',
      FAKE_OPENCODE_ANSWER: ANSWER,
      FAKE_OPENCODE_PRINT_PASSWORD: '1',
      FAKE_OPENCODE_RECEIPT: receipt,
      FAKE_OPENCODE_RECEIPT_PASSWORD: '1',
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
    for (const mark of readdirSync(marks)) {
      try { process.kill(Number(mark), 'SIGKILL'); } catch { /* gone */ }
    }
  }
  if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
});

test('an opencode.run job runs a real session on the Worker and leaves the service password nowhere', async () => {
  // Register the project over the real API (a real Git root, as registration demands).
  const cmdbRoot = join(realpathSync(dataDirectory!), 'cmdb');
  mkdirSync(cmdbRoot, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', cmdbRoot]);
  execFileSync('git', ['-C', cmdbRoot, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const registered = await call('POST', '/api/projects', { path: cmdbRoot, slug: 'cmdb', name: 'CMDB' });
  expect(registered.status).toBe(201);
  const projectId = registered.body.id as string;

  const enqueued = await call('POST', '/api/jobs', {
    kind: 'opencode.run', projectId, idempotencyKey: 'oc-jobs-e2e-0001',
    payload: { instruction: '读一下这个仓库并给出状态', title: 'e2e 巡检', timeoutMs: 60_000 },
  });
  expect(enqueued.status).toBe(201);
  const jobId = enqueued.body.id as string;

  // The Worker — a separate process nobody is watching — drives the session to an end.
  let done: JobView | undefined;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const read = await call('GET', `/api/jobs/${jobId}`);
    const job = read.body.job as JobView;
    if (job.state !== 'pending' && job.state !== 'running') { done = job; break; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  expect(done?.state, `the job did not finish: ${workerOutput.slice(-400)}`).toBe('succeeded');
  expect(String(done!.result!.sessionId)).toMatch(/^ses_/);
  expect(done!.result!.answer).toBe(ANSWER);
  expect(typeof done!.result!.durationMs).toBe('number');
  expect(done!.opencode_session_id).toBe(done!.result!.sessionId);

  // The audit names the standalone Worker; the session is among the project's recorded ones.
  const detail = await call('GET', `/api/jobs/${jobId}`);
  expect(detail.body.attempts.map((row: { worker_id: string; outcome: string }) => [row.worker_id, row.outcome]))
    .toEqual([['oc-jobs-worker', 'succeeded']]);
  const recorded = await call('GET', `/api/projects/${projectId}/opencode/sessions/recorded`);
  expect((recorded.body.recorded as Array<{ session_id: string }>).map(row => row.session_id))
    .toContain(done!.result!.sessionId);

  // The service password is in the receipt the fake wrote — and in nothing the Workbench keeps or serves.
  const password = (JSON.parse(readFileSync(receipt!, 'utf8')) as { password?: string }).password;
  expect(typeof password).toBe('string');
  expect((password as string).length).toBeGreaterThanOrEqual(16);
  const databaseText = ['workbench.sqlite', 'workbench.sqlite-wal', 'workbench.sqlite-shm']
    .map(name => join(dataDirectory!, name))
    .filter(name => existsSync(name))
    .map(name => readFileSync(name).toString('latin1'))
    .join('\n');
  expect(databaseText.includes(password as string), 'the password appears in the database file').toBe(false);
  const served = JSON.stringify([detail.body, (await call('GET', `/api/jobs?projectId=${projectId}`)).body]);
  expect(served.includes(password as string), 'the password appears in an API answer').toBe(false);
  // The attempt's server process is the receipt's pid; nothing of it is left running. The mark the fake
  // leaves behind can outlive it — a signal-killed process runs no exit handlers — so the process is what
  // tells the truth here.
  const serverPid = (JSON.parse(readFileSync(receipt!, 'utf8')) as { pid: number }).pid;
  expect(serverPid, 'the receipt names no server process').toBeGreaterThan(1);
  let serverGone = true;
  try { process.kill(serverPid, 0); serverGone = false; } catch { /* gone */ }
  expect(serverGone, 'the server of the attempt is still running').toBe(true);
});

test('the same job runs against the real OpenCode CLI when one is verified and asked for', async ({ }, testInfo) => {
  const installed = await cliVersion();
  const asked = process.env.WORKBENCH_REAL_MODEL_TEST === '1';
  test.skip(installed !== 'opencode v2.2.7' || !asked,
    `the real CLI prints ${String(installed)} and WORKBENCH_REAL_MODEL_TEST=${process.env.WORKBENCH_REAL_MODEL_TEST ?? '0'}; ` +
    'this case needs opencode v2.2.7 and an explicit ask, for the prompt runs on the public model');
  // A second Worker, started only now, reads the real CLI from the same environment variable the API's own
  // starts do. Its job's payload stays the person's own words.
  const workbenchRoot = dirname(testInfo.config.configFile!);
  const realWorker: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/index.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env,
      WORKBENCH_DATA_DIR: dataDirectory,
      WORKBENCH_WORKER_ID: 'oc-jobs-real-worker',
      WORKBENCH_WORKER_POLL_MS: '300',
      WORKBENCH_WORKER_LEASE_MS: '120000',
      WORKBENCH_OPENCODE_BIN: CLI,
      WORKBENCH_OPENCODE_START_TIMEOUT_MS: '90000',
      FAKE_OPENCODE_ANSWER: undefined, FAKE_OPENCODE_PRINT_PASSWORD: undefined,
      FAKE_OPENCODE_RECEIPT: undefined, FAKE_OPENCODE_RECEIPT_PASSWORD: undefined, FAKE_OPENCODE_PIDS: undefined,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  process.on('exit', () => realWorker.kill('SIGKILL'));
  try {
    const registered = await call('POST', '/api/projects', {
      path: join(realpathSync(dataDirectory!), 'cmdb'), slug: 'cmdb-real', name: 'CMDB Real',
    });
    expect(registered.status).toBe(201);
    const projectId = registered.body.id as string;
    const enqueued = await call('POST', '/api/jobs', {
      kind: 'opencode.run', projectId, idempotencyKey: 'oc-jobs-real-0001',
      payload: {
        instruction: 'Read README.md if there is one, else say: empty repository. Reply in one short line.',
        timeoutMs: 180_000,
      },
    });
    expect(enqueued.status).toBe(201);
    let done: JobView | undefined;
    const deadline = Date.now() + 170_000;
    while (Date.now() < deadline) {
      const read = await call('GET', `/api/jobs/${enqueued.body.id as string}`);
      const job = read.body.job as JobView;
      if (job.state !== 'pending' && job.state !== 'running') { done = job; break; }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    expect(done?.state).toBe('succeeded');
    expect(String(done!.result!.sessionId)).toMatch(/^ses_/);
  } finally {
    realWorker.kill('SIGTERM');
  }
});
