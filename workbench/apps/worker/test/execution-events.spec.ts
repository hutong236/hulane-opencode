import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { WorkbenchDatabase, type JobRecord } from '@hulane/workbench-database';
import { WorkerRuntime } from '../src/runtime.ts';
import { createOpenCodeRunHandler } from '../src/opencode-run.ts';

/** The program that stands in for `opencode`, as the adapter's own tests start it. */
const FAKE: readonly string[] = [
  process.execPath, fileURLToPath(new URL('../../../packages/opencode-adapter/test/fake-opencode.mjs', import.meta.url)),
];

const CONTENT = {
  title: '巡检', background: '', goal: '', scope: '', priority: 'high', risk: '',
  acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
};

interface Fixture {
  dir: string;
  database: WorkbenchDatabase;
  project: { id: string };
  /** Enqueues one job without claiming it: the runtime's turn is what claims and works it. */
  enqueue(kind: string, payload: Record<string, unknown>): JobRecord;
  /** Enqueues and claims at once, for a handler driven by hand. */
  enqueueAndClaim(kind: string, payload: Record<string, unknown>): JobRecord;
  /** Runs one turn of the runtime: claims and works exactly what is due. */
  turn(): Promise<void>;
  /** The event rows of one job's stream, oldest first. */
  eventsOf(jobId: string): Array<{ seq: number; source: string; event_type: string; payload: Record<string, unknown> }>;
  dispose(): void;
}

function fixture(prefix: string): Fixture {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const root = join(dir, 'cmdb');
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const project = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(root) });
  const runtime = new WorkerRuntime({ workerId: 'events-worker', pollIntervalMs: 20, database });
  runtime.handle('workbench.echo', async job => ({ outcome: 'succeeded', result: { echoed: job.kind } }));
  runtime.handle('always.fails', async () => ({ outcome: 'failed', error: '炸了：故意失败的处理器' }));
  runtime.handle('needs.a.person', async () => ({ outcome: 'waiting_approval', reason: '门禁等待人工确认' }));
  let sequence = 0;
  const enqueue = (kind: string, payload: Record<string, unknown>): JobRecord => {
    sequence += 1;
    return database.jobs.enqueue({
      kind, projectId: project.id,
      idempotencyKey: `events-worker-${String(sequence).padStart(4, '0')}`,
      payload, maxAttempts: 2,
    }).job;
  };
  return {
    dir, database, project, enqueue,
    enqueueAndClaim: (kind: string, payload: Record<string, unknown>): JobRecord => {
      const job = enqueue(kind, payload);
      return database.jobs.claim('hand-worker', { leaseMs: 120_000 })[0]!;
    },
    turn: (): Promise<void> => runtime.turn(),
    eventsOf: (jobId: string): Array<{ seq: number; source: string; event_type: string; payload: Record<string, unknown> }> =>
      database.executionEvents.eventsOfJob(jobId),
    dispose: (): void => {
      void runtime.stop();
      database.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The variables the fake reads, saved and restored around the test. */
const savedEnv = new WeakMap<TestContext, Map<string, string | undefined>>();
function withEnv(testContext: TestContext, variables: NodeJS.ProcessEnv): void {
  let restore = savedEnv.get(testContext);
  if (!restore) {
    restore = new Map<string, string | undefined>();
    savedEnv.set(testContext, restore);
    testContext.after(() => {
      for (const [key, value] of restore!) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
  }
  for (const [key, value] of Object.entries(variables)) {
    if (!restore!.has(key)) restore!.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const noSignal = new AbortController().signal;

test('a worked job narrates its own stream: claimed, then succeeded, with real payload facts', async () => {
  const f = fixture('wb-worker-events-');
  try {
    const job = f.enqueue('workbench.echo', { hello: 'world' });
    await f.turn();
    const events = f.eventsOf(job.id);
    assert.deepEqual(events.map(event => event.event_type), ['job_claimed', 'job_succeeded']);
    assert.deepEqual(events.map(event => event.seq), [1, 2], 'the job stream is gapless');
    assert.deepEqual(events.map(event => event.source), ['worker', 'worker']);
    const [claimed, succeeded] = events;
    assert.deepEqual([claimed!.payload.project_id, claimed!.payload.attempt, claimed!.payload.worker],
      [f.project.id, 1, 'events-worker']);
    assert.equal(typeof succeeded!.payload.duration_ms, 'number');
    assert.ok(String(succeeded!.payload.reason).includes('成功'));
    // The events carry the project the /runs page filters by.
    assert.equal(events.every(event => event.payload.project_id === f.project.id), true);
  } finally { f.dispose(); }
});

test('a failed job and a gate-paused job tell a person why, in their streams', async () => {
  const f = fixture('wb-worker-events-fail-');
  try {
    const failing = f.enqueue('always.fails', {});
    await f.turn();
    const failed = f.eventsOf(failing.id);
    assert.deepEqual(failed.map(event => event.event_type), ['job_claimed', 'job_failed']);
    assert.equal(failed[1]!.payload.error, '炸了：故意失败的处理器');
    assert.ok(String(failed[1]!.payload.reason).includes('退避重试'));
    const waiting = f.enqueue('needs.a.person', {});
    await f.turn();
    const paused = f.eventsOf(waiting.id);
    assert.deepEqual(paused.map(event => event.event_type), ['job_claimed', 'job_waiting_approval']);
    assert.equal(paused[1]!.payload.reason, '门禁等待人工确认');
    // A job with no handler at all is a failed job with a reason, still in its stream.
    const orphan = f.enqueue('no.such.kind', {});
    await f.turn();
    const unknown = f.eventsOf(orphan.id);
    assert.deepEqual(unknown.map(event => event.event_type), ['job_claimed', 'job_failed']);
    assert.ok(String(unknown[1]!.payload.error).includes('No handler registered'));
  } finally { f.dispose(); }
});

test('a broken event store never breaks the job: the work goes on, the complaint goes to stderr', async (t) => {
  const f = fixture('wb-worker-events-broken-');
  try {
    // The store every append goes through is replaced by one that always throws.
    const broken = {
      appendJobEvent: () => { throw new Error('事件库坏了'); },
    } as unknown as WorkbenchDatabase['executionEvents'];
    Object.defineProperty(f.database, 'executionEvents', { value: broken, configurable: true });
    const complaints: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      complaints.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    t.after(() => { process.stderr.write = originalWrite; });
    const job = f.enqueue('workbench.echo', {});
    await f.turn();
    const settled = f.database.jobs.find(job.id)!;
    assert.equal(settled.state, 'succeeded', 'the job completed although no event could be written');
    assert.ok(complaints.some(line => line.includes('事件 job_claimed 未记录')), complaints.join('\n'));
    assert.ok(complaints.some(line => line.includes('事件 job_succeeded 未记录')), complaints.join('\n'));
  } finally { f.dispose(); }
});

test('an opencode.run attempt narrates server, agent, session, prompt, tool calls and answer into its stream', async (t) => {
  const f = fixture('wb-worker-events-oc-');
  try {
    withEnv(t, {
      FAKE_OPENCODE_ANSWER: 'fake 回答：事件流验证完成',
      FAKE_OPENCODE_ANSWER_TOOLS: JSON.stringify([
        { name: 'Read', status: 'completed', input: { file: '/tmp/a.ts', password: 'hunter2' }, output: 'file 内容' },
        { name: 'Grep', status: 'completed', input: { pattern: 'STATE_TAG' }, output: '3 处命中' },
      ]),
      FAKE_OPENCODE_PIDS: join(f.dir, 'running'),
    });
    mkdirSync(join(f.dir, 'running'), { recursive: true });
    const job = f.enqueueAndClaim('opencode.run', { instruction: '读一下仓库并汇报', timeoutMs: 30_000 });
    const handler = createOpenCodeRunHandler(f.database, {
      command: FAKE, startTimeoutMs: 10_000, pollIntervalMs: 100,
      events: f.database.executionEvents,
    });
    const answer = await handler(job, noSignal);
    assert.equal(answer.outcome, 'succeeded', JSON.stringify(answer));
    const events = f.eventsOf(job.id);
    assert.deepEqual(events.map(event => event.event_type), [
      'server_started', 'agent_verified', 'session_started', 'prompt_sent', 'tool_call', 'tool_call', 'answer_received',
    ]);
    assert.deepEqual(events.map(event => event.seq),
      Array.from({ length: events.length }, (_, index) => index + 1), 'the attempt stream is gapless');
    assert.ok(events.every(event => event.source === 'opencode'), 'the attempt narrates as opencode');
    assert.ok(events.every(event => event.payload.project_id === f.project.id));
    const [tool] = events.filter(event => event.event_type === 'tool_call');
    assert.deepEqual([tool!.payload.name, tool!.payload.status], ['Read', 'completed']);
    assert.deepEqual((tool!.payload.input as Record<string, unknown>).password, '[redacted]',
      'a credential key inside a tool input is redacted before the row is written');
    assert.equal((tool!.payload.input as Record<string, unknown>).file, '/tmp/a.ts');
    const prompt = events.find(event => event.event_type === 'prompt_sent')!;
    assert.deepEqual([prompt.payload.instruction_chars, prompt.payload.instruction],
      ['读一下仓库并汇报'.length, undefined], 'the instruction itself never lands in the stream');
    const answerEvent = events.find(event => event.event_type === 'answer_received')!;
    assert.equal(answerEvent.payload.answer_chars, 'fake 回答：事件流验证完成'.length);
  } finally { f.dispose(); }
});

test("every narrated event of an attempt hands the server's password to the redaction layer", async (t) => {
  const f = fixture('wb-worker-events-secret-');
  try {
    // The receipt carries the password the managed server was started with, so the test can compare it with
    // what the handler actually passed on every append.
    const receipt = join(f.dir, 'receipt.json');
    withEnv(t, {
      FAKE_OPENCODE_ANSWER: 'fake 回答：脱敏接线验证完成',
      FAKE_OPENCODE_ANSWER_TOOLS: JSON.stringify([
        { name: 'Read', status: 'completed', input: { file: '/tmp/a.ts' }, output: '文件内容' },
      ]),
      FAKE_OPENCODE_RECEIPT: receipt,
      FAKE_OPENCODE_RECEIPT_PASSWORD: '1',
      FAKE_OPENCODE_PIDS: join(f.dir, 'running'),
    });
    mkdirSync(join(f.dir, 'running'), { recursive: true });
    // The stand-in store captures every append verbatim: the wiring under test is the arguments, not the rows.
    const captured: Array<{
      jobId: string; source: string; type: string; payload: Record<string, unknown>;
      knownSecrets?: readonly string[];
    }> = [];
    const events = {
      appendJobEvent: (input: {
        jobId: string; source: string; type: string; payload: Record<string, unknown>;
        knownSecrets?: readonly string[];
      }): void => { captured.push(input); },
    };
    const job = f.enqueueAndClaim('opencode.run', { instruction: '读一下仓库并汇报', timeoutMs: 30_000 });
    const handler = createOpenCodeRunHandler(f.database, {
      command: FAKE, startTimeoutMs: 10_000, pollIntervalMs: 100,
      events: events as unknown as WorkbenchDatabase['executionEvents'],
    });
    const answer = await handler(job, noSignal);
    assert.equal(answer.outcome, 'succeeded', JSON.stringify(answer));

    const password = (JSON.parse(readFileSync(receipt, 'utf8')) as { password?: string }).password;
    assert.equal(typeof password, 'string');
    assert.ok((password as string).length >= 16, 'the receipt carries the real managed-server secret');
    // The handler narrated the whole run, and every one of those appends named the password: non-empty on
    // each call and equal to the secret the server this attempt started holds.
    const types = captured.map(call => call.type);
    assert.deepEqual(types, [
      'server_started', 'agent_verified', 'session_started', 'prompt_sent', 'tool_call', 'answer_received',
    ]);
    assert.equal(captured.length, types.length);
    for (const [index, call] of captured.entries()) {
      assert.equal(call.source, 'opencode');
      assert.ok(Array.isArray(call.knownSecrets) && call.knownSecrets.length === 1,
        `call ${index} (${call.type}) carried no knownSecrets list`);
      assert.equal(call.knownSecrets![0], password,
        `call ${index} (${call.type}) named exactly this attempt's server password`);
    }
  } finally { f.dispose(); }
});

test('the event ids are uuids the table accepted, one row per streamed event', async () => {
  const f = fixture('wb-worker-events-rows-');
  try {
    const job = f.enqueue('workbench.echo', {});
    await f.turn();
    const rows = f.database.connection.prepare(
      'SELECT id, job_id, project_id FROM execution_events WHERE job_id = ? ORDER BY seq ASC').all(job.id) as
      Array<{ id: string; job_id: string; project_id: string }>;
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.match(row.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      assert.equal(row.job_id, job.id);
      assert.equal(row.project_id, f.project.id);
    }
  } finally { f.dispose(); }
});
