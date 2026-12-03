import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test } from '@playwright/test';

/**
 * The WB-014 acceptance example on the real stack: an `opencode.run` job is enqueued through the development
 * API (the one behind the page's own proxy), a real standalone Worker — attached to the very same SQLite the
 * API serves — drives a real (fake-shim) OpenCode session and narrates every step into its execution stream,
 * and the /runs page shows the events both in the JSON replay and live off its SSE connection, unintercepted.
 * The service password stays out of the database (the event rows included) and out of every answer and page.
 * Nothing under /api is mocked. A last case fails a job on a payload no attempt can run and reads the refusal
 * back out of the stream.
 */
test.describe.configure({ mode: 'serial', timeout: 180_000 });

/** The development API the `npm run dev` web server proxies /api to. */
const API_ORIGIN = 'http://127.0.0.1:4000';

interface EventEnvelope {
  id: string;
  run_id: string | null;
  job_id: string | null;
  project_id: string | null;
  seq: number;
  source: string;
  event_type: string;
  payload: Record<string, unknown>;
  occurred_at: string;
}

let worker: ChildProcess | undefined;
let workerOutput = '';
let dataDirectory: string | undefined;
let marks: string | undefined;
let receipt: string | undefined;
const ANSWER = 'fake 回答：执行事件流端到端验证完成';
const TOOL_CALLS = [
  { name: 'Read', status: 'completed', input: { file: 'src/JobsPanel.tsx', password: 'hunter2-in-tool-input' }, output: '文件内容已读取' },
  { name: 'Grep', status: 'completed', input: { pattern: 'STATE_TAG' }, output: '命中 3 处' },
];

const call = async (method: 'GET' | 'POST', path: string, payload?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${API_ORIGIN}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
};

const replayOf = async (jobId: string, after = 0, limit = 1000): Promise<{ events: EventEnvelope[]; total: number }> =>
  (await call('GET', `/api/jobs/${jobId}/events?after=${after}&limit=${limit}`)).body;

/**
 * Asserts the execution_events table itself holds the secret nowhere — every payload row read straight out of
 * the database over a read-only connection, not the API's view of it.
 */
const expectTableWithoutSecret = (password: string): void => {
  const database = new Database(join(dataDirectory!, 'workbench.sqlite'), { readonly: true });
  try {
    const rows = database.prepare('SELECT payload_json, source, event_type FROM execution_events').all() as
      Array<{ payload_json: string; source: string; event_type: string }>;
    expect(rows.length, 'the execution_events table is not empty').toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.payload_json.includes(password),
        `the password appears in the payload of a ${row.event_type} row`).toBe(false);
      expect(row.source.includes(password), 'the password appears in a source field').toBe(false);
    }
  } finally { database.close(); }
};

/** Reads an SSE answer until the needle appears (or the deadline passes), returning everything read. */
const readStreamUntil = async (
  response: Response, needle: string, deadlineMs = 90_000,
): Promise<string> => {
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const next = await Promise.race([
      reader.read(),
      new Promise<'tick'>(resolve => setTimeout(() => resolve('tick'), 1_000)),
    ]);
    if (next === 'tick') continue;
    if (next.done) break;
    text += decoder.decode(next.value, { stream: true });
    if (text.includes(needle)) break;
  }
  await reader.cancel().catch(() => undefined);
  return text;
};

const framesOf = (text: string): Array<{ id: number; event: string; envelope: EventEnvelope }> =>
  text.split('\n\n').filter(frame => frame !== '' && !frame.startsWith(':')).map(frame => {
    const lines = frame.split('\n');
    const id = Number(lines.find(line => line.startsWith('id:'))!.slice(4).trim());
    const event = lines.find(line => line.startsWith('event:'))!.slice(7).trim();
    const envelope = JSON.parse(lines.find(line => line.startsWith('data:'))!.slice(6)) as EventEnvelope;
    return { id, event, envelope };
  });

test.beforeAll(async () => {
  // The directory the playwright config handed the dev API; this Worker joins that database, as the real
  // standalone Worker joins the API's in production.
  dataDirectory = process.env.WORKBENCH_DATA_DIR;
  expect(dataDirectory, 'the dev-stack data directory is exported by the playwright config').toBeTruthy();
  const workbenchRoot = dirname(test.info().config.configFile!);
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(`${API_ORIGIN}/api/health`)).ok) break; } catch { /* not listening yet */ }
    if (attempt === 300) throw new Error('the dev API did not become healthy');
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  // The program the Worker is told to start: the fake, behind a shim that stands for `opencode`.
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-ev-events-'));
  const shim = join(scratch, 'opencode');
  const fake = join(workbenchRoot, 'packages', 'opencode-adapter', 'test', 'fake-opencode.mjs');
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  chmodSync(shim, 0o755);
  marks = join(scratch, 'running');
  mkdirSync(marks);
  receipt = join(scratch, 'receipt.json');
  process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));

  const workerChild: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/index.ts'], {
    cwd: workbenchRoot,
    env: {
      ...process.env,
      WORKBENCH_DATA_DIR: dataDirectory,
      WORKBENCH_WORKER_ID: 'events-e2e-worker',
      WORKBENCH_WORKER_POLL_MS: '200',
      WORKBENCH_WORKER_LEASE_MS: '60000',
      WORKBENCH_OPENCODE_BIN: shim,
      WORKBENCH_OPENCODE_START_TIMEOUT_MS: '30000',
      FAKE_OPENCODE_ANSWER: ANSWER,
      FAKE_OPENCODE_ANSWER_TOOLS: JSON.stringify(TOOL_CALLS),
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
  if (marks) {
    for (const mark of readdirSync(marks)) {
      try { process.kill(Number(mark), 'SIGKILL'); } catch { /* gone */ }
    }
  }
});

test('a job narrates its whole run into its stream: the rows, the SSE live tail, the page, and no password', async ({ browser }) => {
  const cmdbRoot = join(realpathSync(dataDirectory!), 'cmdb-events');
  mkdirSync(cmdbRoot, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', cmdbRoot]);
  execFileSync('git', ['-C', cmdbRoot, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const registered = await call('POST', '/api/projects', { path: cmdbRoot, slug: 'cmdb-events', name: 'CMDB Events' });
  if (registered.status === 409) {
    // A run that kept the registration behind: the same root means the same project.
    registered.body = (await call('GET', '/api/projects')).body.projects
      .find((project: { slug: string }) => project.slug === 'cmdb-events');
  }
  expect(registered.body.id, JSON.stringify(registered.body).slice(0, 200)).toBeTruthy();
  const projectId = registered.body.id as string;

  // The job exists before its stream is opened, so the stream opens instead of answering 404.
  const enqueued = await call('POST', '/api/jobs', {
    kind: 'opencode.run', projectId, idempotencyKey: 'events-e2e-0001',
    payload: { instruction: '读一下这个仓库并给出状态', title: 'e2e 事件流', timeoutMs: 60_000 },
  });
  expect(enqueued.status).toBe(201);
  const jobId = enqueued.body.id as string;

  // The live tail, opened before the Worker even claims: every event arrives as it is appended.
  const live = await fetch(`${API_ORIGIN}/api/jobs/${jobId}/events`);
  expect(live.status).toBe(200);
  const liveText = await readStreamUntil(live, 'job_succeeded');
  const frames = framesOf(liveText);
  expect(frames.map(frame => frame.event)).toEqual([
    'job_claimed', 'server_started', 'agent_verified', 'session_started', 'prompt_sent',
    'tool_call', 'tool_call', 'answer_received', 'job_succeeded',
  ]);
  expect(frames.map(frame => frame.id)).toEqual(frames.map((_, index) => index + 1));
  const tool = frames.find(frame => frame.event === 'tool_call')!.envelope;
  expect(tool.source).toBe('opencode');
  expect([tool.payload.name, tool.payload.status]).toEqual(['Read', 'completed']);
  expect((tool.payload.input as Record<string, unknown>).password).toBe('[redacted]');
  expect((tool.payload.input as Record<string, unknown>).file).toBe('src/JobsPanel.tsx');
  expect(tool.project_id).toBe(projectId);
  const claimed = frames[0]!.envelope;
  expect(claimed.source).toBe('worker');
  expect(claimed.payload.attempt).toBe(1);
  const answer = frames.find(frame => frame.event === 'answer_received')!.envelope;
  expect(answer.payload.answer_chars).toBe(ANSWER.length);

  // The JSON replay agrees with what the stream told: same rows, ascending, with a total.
  const replay = await replayOf(jobId);
  expect(replay.total).toBe(9);
  expect(replay.events.map(event => event.seq)).toEqual(Array.from({ length: 9 }, (_, index) => index + 1));
  expect(replay.events.map(event => event.event_type)).toEqual(frames.map(frame => frame.event));

  // The service password is in the receipt the fake wrote — and nowhere the Workbench keeps or serves.
  const password = (JSON.parse(readFileSync(receipt!, 'utf8')) as { password?: string }).password;
  expect(typeof password).toBe('string');
  expect((password as string).length).toBeGreaterThanOrEqual(16);
  const databaseText = ['workbench.sqlite', 'workbench.sqlite-wal', 'workbench.sqlite-shm']
    .map(name => join(dataDirectory!, name))
    .filter(name => existsSync(name))
    .map(name => readFileSync(name).toString('latin1'))
    .join('\n');
  expect(databaseText.includes(password as string), 'the password appears in the database file').toBe(false);
  // The event rows themselves: read back out of the execution_events table, not through any endpoint.
  expectTableWithoutSecret(password as string);
  // The event API: both answers of /api/jobs/:id/events — the JSON replay page and the SSE live tail.
  const served = JSON.stringify(replay) + liveText;
  expect(served.includes(password as string), 'the password appears in the event API').toBe(false);

  // The page: the job sits in the tree, its stream opens on a click, the events are there live — the SSE
  // connection runs through the page's own proxy, unintercepted.
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/runs');
  await expect(page.getByText('API 已连接')).toBeVisible();
  const jobNode = page.getByRole('treeitem').filter({ hasText: 'opencode.run' });
  await expect(jobNode).toBeVisible({ timeout: 15_000 });
  await jobNode.first().click();
  await expect(page.getByLabel('实时事件流').getByText('事件流 · 实时')).toBeVisible({ timeout: 20_000 });
  const stream = page.getByLabel('事件流列表，最新事件在上');
  await expect(stream.getByText('任务认领')).toBeVisible({ timeout: 15_000 });
  await expect(stream.getByText('服务就绪').first()).toBeVisible();
  await expect(stream.getByText('工具调用').first()).toBeVisible();
  await expect(stream.getByText('回答接收')).toBeVisible();
  await expect(stream.getByText('任务成功')).toBeVisible();
  // The newest event stands first (倒序): its seq is the largest on the page.
  const seqs = await stream.getByRole('cell').filter({ hasText: /^\d+$/ }).allTextContents();
  const numbers = seqs.map(text => Number(text)).filter(number => Number.isSafeInteger(number) && number > 0);
  expect(numbers[0]).toBe(Math.max(...numbers));
  // The password never reached the page either.
  expect((await page.textContent('body'))!.includes(password as string)).toBe(false);
  await context.close();
});

test('a reconnecting reader sends Last-Event-ID and is paid back exactly the events it missed', async () => {
  // A second job, so the resumed stream has something new to be paid back.
  const projects = (await call('GET', '/api/projects')).body.projects as Array<{ id: string }>;
  const enqueued = await call('POST', '/api/jobs', {
    kind: 'opencode.run', projectId: projects[0]!.id, idempotencyKey: 'events-e2e-0002',
    payload: { instruction: '再读一遍仓库', timeoutMs: 60_000 },
  });
  expect(enqueued.status).toBe(201);
  const jobId = enqueued.body.id as string;
  let done = false;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && !done) {
    const read = await call('GET', `/api/jobs/${jobId}`);
    done = read.body.job.state === 'succeeded';
    if (!done) await new Promise(resolve => setTimeout(resolve, 250));
  }
  expect(done, `the second job did not finish: ${workerOutput.slice(-300)}`).toBe(true);

  const total = (await replayOf(jobId)).total;
  expect(total).toBeGreaterThanOrEqual(9);
  // The reader had seen everything up to `total - 2`; it reconnects naming that cursor.
  const cursor = total - 2;
  const missed = await fetch(`${API_ORIGIN}/api/jobs/${jobId}/events`, {
    headers: { 'last-event-id': String(cursor) },
  });
  const text = await readStreamUntil(missed, `"seq":${total}`);
  const frames = framesOf(text);
  expect(frames.length).toBe(2);
  expect(frames.map(frame => frame.id)).toEqual([cursor + 1, cursor + 2]);
  // The payback is exactly the tail: the answer and the success, nothing from before the cursor.
  expect(frames.map(frame => frame.event)).toEqual(['answer_received', 'job_succeeded']);
  expect(frames.every(frame => frame.id > cursor)).toBe(true);
  expect(text.includes('job_claimed'), 'the past was not replayed').toBe(false);
});

test('a failing job leaves a person-readable refusal in its stream, and the box reads the same reason', async () => {
  // A job whose payload no attempt can run: the handler refuses it at once. One attempt, no retry.
  const projects = (await call('GET', '/api/projects')).body.projects as Array<{ id: string; slug: string }>;
  const enqueued = await call('POST', '/api/jobs', {
    kind: 'opencode.run', projectId: projects[0]!.id, idempotencyKey: 'events-e2e-fail-0001',
    payload: { title: '这条不该被发送' }, maxAttempts: 1,
  });
  expect(enqueued.status).toBe(201);
  const jobId = enqueued.body.id as string;
  let failed = false;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !failed) {
    const read = await call('GET', `/api/jobs/${jobId}`);
    failed = read.body.job.state === 'failed';
    if (!failed) await new Promise(resolve => setTimeout(resolve, 250));
  }
  expect(failed, `the job did not fail: ${workerOutput.slice(-300)}`).toBe(true);
  // The stream tells the story a person needs: the claim and the refusal with its reason — no prompt, no
  // session, no server: the payload was refused before anything was started.
  const replay = await replayOf(jobId);
  const types = replay.events.map(event => event.event_type);
  expect(types[0]).toBe('job_claimed');
  expect(types[types.length - 1]).toBe('job_failed');
  expect(types).not.toContain('prompt_sent');
  expect(types).not.toContain('session_started');
  const failure = replay.events.find(event => event.event_type === 'job_failed')!;
  expect(String(failure.payload.error)).toContain('instruction');
  expect(String(failure.payload.reason)).toContain('失败');
  // What the /runs page's failure box reads is this same human reason.
  const job = (await call('GET', `/api/jobs/${jobId}`)).body.job as { error: string | null };
  expect(job.error).toContain('instruction');
  // And the refusal never carried the server password out — not into this stream's replay, not into the
  // execution_events table.
  const password = (JSON.parse(readFileSync(receipt!, 'utf8')) as { password?: string }).password;
  if (typeof password === 'string' && password.length >= 16) {
    expect(JSON.stringify(replay).includes(password)).toBe(false);
    expectTableWithoutSecret(password);
  }
});
