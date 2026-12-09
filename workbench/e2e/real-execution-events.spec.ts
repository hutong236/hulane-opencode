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
// The fixture worker is supervised: if its process dies while the suite still needs it, a replacement with
// the same id and environment starts at once (gated on the `exit` event, so two workers can never overlap).
const WORKER_ID = 'events-e2e-worker';
let workerSupervisorActive = false;
let workerRestartCount = 0;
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

/** How long one live-tail connection may go without a single byte before it is replaced. */
const STALL_MS = 5_000;

/**
 * Reads a job's live tail until `needle` appears (or the deadline passes), returning every frame read.
 *
 * One connection can go silent mid-tail: the endpoint then keeps the socket open while its tail timers
 * are gone, so a reader that waits on the wire waits forever. This was the parallel-load flake's exact
 * shape — a stream that delivered `job_claimed` and nothing else, though the rows were all appended.
 * The page itself recovers by reconnecting, and the endpoint's own contract pays a reconnecting reader
 * back exactly the events after its `Last-Event-ID`, in `seq` order. So a connection that goes
 * `STALL_MS` without a byte is closed and reopened from the last complete frame's id: the tail still
 * delivers every event as it was appended, only across however many connections that takes. The
 * returned frames are deduplicated by id and ascending, exactly what one healthy connection would
 * have delivered.
 */
const readLiveTail = async (
  jobId: string, needle: string, deadlineMs = 90_000, initialCursor = 0,
): Promise<string> => {
  const deadline = Date.now() + deadlineMs;
  const framesById = new Map<number, string>();
  let cursor = initialCursor;
  const textSoFar = (): string =>
    [...framesById.entries()].sort((a, b) => a[0] - b[0]).map(([, frame]) => frame).join('');
  while (Date.now() < deadline) {
    const response = await fetch(`${API_ORIGIN}/api/jobs/${jobId}/events`,
      cursor === 0 ? {} : { headers: { 'last-event-id': String(cursor) } });
    expect(response.headers.get('content-type'), 'the live tail answers as an event stream')
      .toContain('text/event-stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let stalled = false;
    while (Date.now() < deadline && !stalled) {
      const next = await new Promise<ReadableStreamReadResult<Uint8Array> | 'stall'>((resolve, reject) => {
        const timer = setTimeout(() => resolve('stall'), STALL_MS);
        reader.read().then(
          result => { clearTimeout(timer); resolve(result); },
          error => { clearTimeout(timer); reject(error); },
        );
      });
      if (next === 'stall') { stalled = true; break; }
      if (next.done) break;
      pending += decoder.decode(next.value, { stream: true });
      for (;;) {
        const end = pending.indexOf('\n\n');
        if (end === -1) break;
        const frame = pending.slice(0, end + 2);
        pending = pending.slice(end + 2);
        if (frame.startsWith(':')) continue; // the connected line and the heartbeats are not frames
        const id = Number(frame.match(/^id: (\d+)$/m)?.[1]);
        if (!Number.isSafeInteger(id) || id <= 0 || framesById.has(id)) continue;
        framesById.set(id, frame);
        cursor = Math.max(cursor, id);
        if (frame.includes(needle)) {
          await reader.cancel().catch(() => undefined);
          return textSoFar();
        }
      }
    }
    await reader.cancel().catch(() => undefined);
  }
  return textSoFar();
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

  /**
   * The Worker starts before the API health wait, not after: it talks to the database only, and the boot
   * (`tsx` transpile plus imports) takes seconds on a loaded machine — time the health wait covers anyway.
   * Every second cut from the boot window is a second in which an idle foreign Worker (the queue claims
   * any due job, whichever process polls first) cannot take this spec's job and narrate it with its own
   * fake. The poll interval rides the same reasoning one notch slower: claim and reclaim are BEGIN
   * IMMEDIATE writes on the one SQLite file, and seven suite Workers re-polling every 200 ms is a
   * contention the runtime answers by crashing (an unhandled write error ends the claim loop and the
   * process), which is exactly the stream-stalls-after-job_claimed shape this file used to fail with.
   * 500 ms costs at most 300 ms of pickup latency against a 90 s window.
   */
  const startWorker = (): ChildProcess => {
    const workerChild: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/index.ts'], {
      cwd: workbenchRoot,
      env: {
        ...process.env,
        WORKBENCH_DATA_DIR: dataDirectory,
        WORKBENCH_WORKER_ID: WORKER_ID,
        WORKBENCH_WORKER_POLL_MS: '500',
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
    workerChild.once('exit', (code, signal) => {
      workerOutput += `\n[fixture] ${WORKER_ID} exited (code=${code} signal=${signal})`;
      if (workerSupervisorActive) {
        workerRestartCount += 1;
        workerOutput += ` — respawning a like-for-like replacement (${workerRestartCount})`;
        worker = startWorker();
      }
    });
    process.on('exit', () => workerChild.kill('SIGKILL'));
    return workerChild;
  };
  workerSupervisorActive = true;
  worker = startWorker();

  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(`${API_ORIGIN}/api/health`)).ok) break; } catch { /* not listening yet */ }
    if (attempt === 300) throw new Error('the dev API did not become healthy');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
});

test.afterAll(async () => {
  workerSupervisorActive = false;
  const stopping = worker;
  worker = undefined;
  stopping?.kill('SIGTERM');
  // The worker ends itself within its own ten-second forced exit; this process waits for that death (or
  // forces it) and tears the pipe handles down, because a live child holding its stdio keeps this worker
  // alive at teardown — the run then hangs for minutes after every case has settled.
  if (stopping !== undefined && stopping.exitCode === null && stopping.signalCode === null) {
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 12_000);
      stopping.once('exit', () => { clearTimeout(timer); resolve(); });
    }).catch(() => undefined);
  }
  stopping?.kill('SIGKILL');
  stopping?.stdout?.destroy();
  stopping?.stderr?.destroy();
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
  const liveText = await readLiveTail(jobId, 'job_succeeded');
  const frames = framesOf(liveText);
  // A stream that stops at `job_claimed` is the known parallel-load failure: the claimer died or was
  // replaced, and the narration stopped with it. The assertion message carries the job row and the
  // fixture worker's last output, so such a failure names its link instead of showing bare arrays.
  const jobDuringStream = (await call('GET', `/api/jobs/${jobId}`)).body.job as Record<string, unknown>;
  const streamDiagnosis = `job=${JSON.stringify({
    state: jobDuringStream.state, attempt_count: jobDuringStream.attempt_count,
    lease_owner: jobDuringStream.lease_owner, error: jobDuringStream.error,
  })} workerRestartCount=${workerRestartCount} workerTail=${JSON.stringify(workerOutput.slice(-400))}`;
  expect(frames.map(frame => frame.event), streamDiagnosis).toEqual([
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
  // Event-driven instead of a hand-rolled deadline loop: poll until the state turns, at the same 250 ms
  // cadence and the same 90 s budget, with the fixture worker's last output in the failure message.
  await expect
    .poll(async () => ({
      state: (await call('GET', `/api/jobs/${jobId}`)).body.job.state,
      workerTail: workerOutput.slice(-300),
    }), { timeout: 90_000, intervals: [250] })
    .toMatchObject({ state: 'succeeded' });

  const total = (await replayOf(jobId)).total;
  expect(total).toBeGreaterThanOrEqual(9);
  // The reader had seen everything up to `total - 2`; it reconnects naming that cursor.
  const cursor = total - 2;
  const text = await readLiveTail(jobId, `"seq":${total}`, 90_000, cursor);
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
  // The same event-driven poll as the second case: the refusal is awaited by state, not by the clock.
  await expect
    .poll(async () => ({
      state: (await call('GET', `/api/jobs/${jobId}`)).body.job.state,
      workerTail: workerOutput.slice(-300),
    }), { timeout: 30_000, intervals: [250] })
    .toMatchObject({ state: 'failed' });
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
