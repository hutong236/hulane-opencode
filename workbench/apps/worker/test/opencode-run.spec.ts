import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { JobConflictError, WorkbenchDatabase, type JobRecord } from '@hulane/workbench-database';
import { WorkerRuntime } from '../src/runtime.ts';
import { createOpenCodeRunHandler } from '../src/opencode-run.ts';

/** The program that stands in for `opencode`, as the adapter's own tests start it. */
const FAKE: readonly string[] = [
  process.execPath, fileURLToPath(new URL('../../../packages/opencode-adapter/test/fake-opencode.mjs', import.meta.url)),
];

interface Fixture {
  dir: string;
  database: WorkbenchDatabase;
  cmdb: { id: string };
  marks: string;
  claim(payload: Record<string, unknown>): JobRecord;
  handler(): ReturnType<typeof createOpenCodeRunHandler>;
  /** Runs the handler directly on a claimed job and finishes the attempt, so the project is free again. */
  runDirect(payload: Record<string, unknown>): Promise<{
    outcome: string;
    result?: Record<string, unknown>;
    error?: string;
    retry?: boolean;
  }>;
  dump(): string;
  runningFakes(): string[];
  dispose(): void;
}

function fixture(prefix: string): Fixture {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  // A real directory: the managed server works in the registered root.
  const root = join(dir, 'cmdb');
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(root) });
  // Every fake started below leaves a mark while it runs; the sweep kills whatever a failing case left.
  const marks = join(dir, 'running');
  mkdirSync(marks);
  const handler = () => createOpenCodeRunHandler(database, {
    command: FAKE, startTimeoutMs: 10_000, pollIntervalMs: 100,
  });
  let sequence = 0;
  const claim = (payload: Record<string, unknown>): JobRecord => {
    sequence += 1;
    database.jobs.enqueue({
      kind: 'opencode.run', projectId: cmdb.id, idempotencyKey: `oc-run-${String(sequence).padStart(4, '0')}-key`,
      payload, maxAttempts: 1,
    });
    return database.jobs.claim('attempt-worker', { leaseMs: 120_000 })[0]!;
  };
  return {
    dir, database, cmdb, marks, handler,
    claim,
    runDirect: async (payload: Record<string, unknown>) => {
      const job = claim(payload);
      const owner = job.lease_owner as string;
      const answer = await handler()(job, noSignal);
      // The attempt is finished by hand: the runtime is not involved here, and the per-project write
      // mutex must let go of the project before the next case claims its own job.
      if (answer.outcome === 'succeeded') database.jobs.complete(job.id, owner, answer.result);
      else database.jobs.fail(job.id, owner, answer.outcome === 'failed' ? answer.error : '测试用例结束');
      return answer;
    },
    dump: () => ['jobs', 'job_attempts', 'opencode_servers', 'opencode_sessions', 'execution_events']
      .map(table => JSON.stringify(database.connection.prepare(`SELECT * FROM ${table}`).all()))
      .join('\n'),
    runningFakes: () => readdirSync(marks),
    dispose: () => {
      for (const mark of readdirSync(marks)) {
        try { process.kill(Number(mark), 'SIGKILL'); } catch { /* gone */ }
      }
      database.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The variables each test changed, so that repeated calls put back what the test began with. */
const beforeTheTest = new WeakMap<TestContext, Map<string, string | undefined>>();

/**
 * Sets variables the fake reads. Whatever a variable was before the test began is put back when the test
 * ends, however often this is called. An empty or undefined value takes the variable away.
 */
function withEnv(testContext: TestContext, variables: NodeJS.ProcessEnv): void {
  let saved = beforeTheTest.get(testContext);
  if (!saved) {
    const restore = new Map<string, string | undefined>();
    beforeTheTest.set(testContext, restore);
    testContext.after(() => {
      for (const [key, value] of restore) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    saved = restore;
  }
  for (const [key, value] of Object.entries(variables)) {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const noSignal = new AbortController().signal;

test('a payload that is not runnable is refused before anything is started', async (t) => {
  const f = fixture('wb-oc-run-payload-');
  try {
    const tooLongTitle = '标'.repeat(501);
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{}, /instruction/],
      [{ instruction: '' }, /instruction/],
      [{ instruction: '   ' }, /instruction/],
      [{ instruction: '字'.repeat(20_001) }, /instruction/],
      [{ instruction: 'ok', timeoutMs: 999 }, /timeoutMs/],
      [{ instruction: 'ok', timeoutMs: 1_800_001 }, /timeoutMs/],
      [{ instruction: 'ok', timeoutMs: 1.5 }, /timeoutMs/],
      [{ instruction: 'ok', timeoutMs: '很快' }, /timeoutMs/],
      [{ instruction: 'ok', title: tooLongTitle }, /title/],
      [{ instruction: 'ok', title: 42 }, /title/],
    ];
    for (const [payload, reason] of cases) {
      const answer = await f.runDirect(payload);
      assert.deepEqual([answer.outcome, answer.retry], ['failed', false], JSON.stringify(payload));
      assert.match(answer.error as string, reason);
      assert.match(answer.error as string, /^opencode\.run: /);
    }
    // Nothing was started and nothing was recorded: the refusal happened before the world was touched.
    assert.deepEqual(f.runningFakes(), []);
    assert.deepEqual(f.database.connection.prepare('SELECT * FROM opencode_sessions').all(), []);
    assert.equal(f.dump().includes('ses_'), false);
  } finally { f.dispose(); }
});

test('a job whose project is gone fails with a reason a person can act on', async (t) => {
  const f = fixture('wb-oc-run-project-');
  try {
    const job: JobRecord = {
      id: randomUUID(), kind: 'opencode.run', project_id: '00000000-0000-4000-8000-000000000000',
      project_slug: 'gone', project_name: 'Gone', opencode_session_id: null, workflow_run_id: null,
      idempotency_key: 'oc-gone-key-0001', state: 'running', max_attempts: 3, attempt_count: 1,
      payload: { instruction: '你好' }, result: null, error: null, next_run_at: null,
      lease_owner: 'attempt-worker', lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      cancellation_requested: false, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    const answer = await f.handler()(job, noSignal);
    assert.deepEqual([answer.outcome, (answer as { retry?: boolean }).retry], ['failed', false]);
    assert.match((answer as { error: string }).error, /项目 .* 不存在/);
    assert.deepEqual(f.runningFakes(), []);
  } finally { f.dispose(); }
});

test('a server another live process holds is not preempted; its record is untouched', async (t) => {
  const f = fixture('wb-oc-run-held-');
  try {
    // A process that is alive and is not this one.
    const stranger = spawn(process.execPath, ['-e', 'setTimeout(() => undefined, 30_000)'], { stdio: 'ignore' });
    t.after(() => { try { stranger.kill('SIGKILL'); } catch { /* gone */ } });
    f.database.opencodeServers.save({
      projectId: f.cmdb.id, kind: 'managed', directory: '/tmp/cmdb', baseUrl: 'http://127.0.0.1:4096',
      pid: stranger.pid as number, pidStarted: 'Thu Jan 1 00:00:00 1970', ownerPid: stranger.pid as number,
      version: '2.2.7', state: 'running', readonlyAgent: true, startedAt: new Date().toISOString(),
    });
    const before = f.database.opencodeServers.forProject(f.cmdb.id);
    const answer = await f.handler()(f.claim({ instruction: '你好' }), noSignal);
    assert.deepEqual([answer.outcome, (answer as { retry?: boolean }).retry], ['failed', false]);
    assert.match((answer as { error: string }).error, new RegExp(`另一进程（pid ${stranger.pid}）持有`));
    // The other side's record says exactly what it said before, and no server of ours was started.
    assert.deepEqual(f.database.opencodeServers.forProject(f.cmdb.id), before);
    assert.deepEqual(f.runningFakes(), []);
    assert.deepEqual(f.database.connection.prepare('SELECT * FROM opencode_sessions').all(), []);
  } finally { f.dispose(); }
});

test('a server whose read-only agent is not proven fails before any session exists', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-oc-run-readonly-');
  const receipt = join(f.dir, 'receipt.json');
  try {
    for (const way of ['none', 'unsafe'] as const) {
      withEnv(t, {
        FAKE_OPENCODE_AGENT: way,
        FAKE_OPENCODE_RECEIPT: way === 'none' ? receipt : undefined,
        FAKE_OPENCODE_ANSWER: '本回答不该被请求',
      });
      const answer = await f.runDirect({ instruction: '你好' });
      assert.equal(answer.outcome, 'failed', way);
      assert.match(answer.error as string, /opencode\.run: /, way);
      assert.match(answer.error as string, /workbench-readonly/, way);
      // No session was created, nothing was asked, and the half-started server is gone.
      assert.deepEqual(f.database.connection.prepare('SELECT * FROM opencode_sessions').all(), [], way);
      assert.deepEqual(f.runningFakes(), [], way);
    }
    assert.equal(existsSync(receipt), true, 'the refused start got as far as a server process');
  } finally { f.dispose(); }
});

test('a session that cannot prove the read-only agent is given no prompt at all', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-oc-run-switch-');
  try {
    // The switch is answered and does nothing; the adapter's own read-back refuses it before any prompt.
    // A prompt sent anyway would be answered by the fake below, so a success here would mean the
    // guarantee was broken.
    withEnv(t, { FAKE_OPENCODE_AGENT_SWITCH_IGNORED: '1', FAKE_OPENCODE_ANSWER: '本回答不该被请求' });
    const answer = await f.runDirect({ instruction: '你好' });
    assert.equal(answer.outcome, 'failed');
    assert.match(answer.error as string, /The session was not switched to the agent "workbench-readonly"/);
    assert.deepEqual(f.database.connection.prepare('SELECT * FROM opencode_sessions').all(), []);
    const job = f.database.connection.prepare('SELECT opencode_session_id FROM jobs')
      .get() as { opencode_session_id: string | null };
    assert.equal(job.opencode_session_id, null);
    assert.deepEqual(f.runningFakes(), []);
  } finally { f.dispose(); }
});

test('a finished run stores its session and answer, and the service password stays out of every record',
  { timeout: 60_000 }, async (t) => {
    const f = fixture('wb-oc-run-secret-');
    try {
      // The server prints its password, as the real CLI does when it makes its own; the receipt carries it so
      // this test can prove the secret never left the Worker's memory.
      const receipt = join(f.dir, 'receipt.json');
      withEnv(t, {
        FAKE_OPENCODE_ANSWER: '只读回答文本',
        FAKE_OPENCODE_PRINT_PASSWORD: '1',
        FAKE_OPENCODE_RECEIPT: receipt,
        FAKE_OPENCODE_RECEIPT_PASSWORD: '1',
      });
      const answer = await f.runDirect({ instruction: '报告仓库状态', title: '巡检' });
      assert.equal(answer.outcome, 'succeeded');
      const result = (answer as { result: Record<string, unknown> }).result;
      assert.match(String(result.sessionId), /^ses_/);
      assert.equal(result.answer, '只读回答文本');
      assert.equal(typeof result.durationMs, 'number');

      const password = (JSON.parse(readFileSync(receipt, 'utf8')) as { password?: string }).password;
      assert.equal(typeof password, 'string');
      assert.ok((password as string).length >= 16, 'the receipt carries the real secret');
      assert.equal(f.dump().includes(password as string), false, 'the password appears in the database');

      const job = f.database.connection.prepare('SELECT opencode_session_id, result_json, error FROM jobs')
        .get() as { opencode_session_id: string; result_json: string; error: null };
      assert.equal(job.opencode_session_id, result.sessionId);
      assert.deepEqual(JSON.parse(job.result_json), result);
      const sessions = f.database.connection.prepare('SELECT * FROM opencode_sessions').all() as
        Array<{ session_id: string; on_server: number }>;
      assert.deepEqual(sessions.map(row => [row.session_id, row.on_server]), [[result.sessionId, 1]]);
      assert.deepEqual(f.runningFakes(), [], 'the server of the attempt was stopped');
    } finally { f.dispose(); }
  });

test('a prompt that is not answered in time fails the attempt behind the retry', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-oc-run-slow-');
  try {
    withEnv(t, { FAKE_OPENCODE_ANSWER: '迟到的回答', FAKE_OPENCODE_ANSWER_DELAY_MS: '1500' });
    const answer = await f.handler()(f.claim({ instruction: '你好', timeoutMs: 1_000 }), noSignal);
    assert.deepEqual([answer.outcome, (answer as { retry?: boolean }).retry], ['failed', true]);
    assert.match((answer as { error: string }).error, /模型未在 1000 ms 内回答/);
    assert.deepEqual(f.runningFakes(), []);
  } finally { f.dispose(); }
});

test('a lost lease stops the attempt; the next one re-verifies and opens its own session',
  { timeout: 90_000 }, async (t) => {
    const f = fixture('wb-oc-run-lease-');
    try {
      // The answer is slow, so the first attempt is still polling when its lease dies. The receipt names
      // the process of the server each attempt started, so the test can tell the two servers apart — the
      // mock names sessions per process, and two fresh servers would both say ses_mock000001.
      const receipt = join(f.dir, 'receipt.json');
      withEnv(t, {
        FAKE_OPENCODE_ANSWER: '第二次的回答', FAKE_OPENCODE_ANSWER_DELAY_MS: '2500', FAKE_OPENCODE_RECEIPT: receipt,
      });
      const runtimeOf = (workerId: string) => {
        const instance = new WorkerRuntime({ workerId, pollIntervalMs: 50, database: f.database });
        instance.handle('opencode.run', f.handler());
        return instance;
      };
      const ghost = runtimeOf('ghost');
      const job = f.database.jobs.enqueue({
        kind: 'opencode.run', projectId: f.cmdb.id, idempotencyKey: 'oc-run-lease-key-0001',
        payload: { instruction: '你好', timeoutMs: 30_000 }, maxAttempts: 3,
      }).job;
      const ghostTurn = ghost.turn();
      // The ghost's turn is expected to end in the lease conflict; it is held from the start, so its
      // rejection is handled long before it is asked about.
      const ghostOutcome = ghostTurn.then(
        () => 'settled' as const,
        (error: unknown) => error,
      );
      // The first attempt has its session recorded; then its process "dies" — heartbeats stop, lease expires.
      let firstSession: string | null = null;
      for (let attempt = 0; attempt < 200 && firstSession === null; attempt++) {
        firstSession = f.database.jobs.find(job.id)!.opencode_session_id;
        if (firstSession === null) await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(firstSession !== null, 'the first attempt never recorded its session');
      const firstPid = (JSON.parse(readFileSync(receipt, 'utf8')) as { pid: number }).pid;
      ghost.stopHeartbeatsOnly();
      f.database.connection.prepare('UPDATE jobs SET lease_expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1_000).toISOString(), job.id);

      const survivor = runtimeOf('survivor');
      await survivor.turn();
      const done = f.database.jobs.find(job.id)!;
      assert.equal(done.state, 'succeeded');
      const result = done.result as { sessionId: string; answer: string };
      assert.equal(done.opencode_session_id, result.sessionId);
      // The second attempt started and used its own server, so its session is its own, however the mock
      // names it; the lease guard is what let the new owner's session stand.
      const secondPid = (JSON.parse(readFileSync(receipt, 'utf8')) as { pid: number }).pid;
      assert.notEqual(secondPid, firstPid, 'the second attempt reused the first attempt\u2019s server');
      assert.deepEqual(
        f.database.jobs.attemptsOf(job.id).map(row => [row.worker_id, row.outcome]),
        [['ghost', 'lease_expired'], ['survivor', 'succeeded']]);
      const sessions = f.database.connection.prepare('SELECT session_id FROM opencode_sessions').all() as
        Array<{ session_id: string }>;
      assert.deepEqual(sessions.map(row => row.session_id), [result.sessionId]);
      // The ghost's late finish is refused by the lease guard: the new owner's record stands.
      const refused = await ghostOutcome;
      assert.ok(refused instanceof JobConflictError, `the ghost's turn ended with ${String(refused)}`);
      assert.deepEqual(f.runningFakes(), []);
      await ghost.stop();
      await survivor.stop();
    } finally { f.dispose(); }
  });

test('an enqueued opencode.run job runs the whole chain and leaves the schema at migration 24',
  { timeout: 90_000 }, async (t) => {
    const f = fixture('wb-oc-run-queue-');
    try {
      withEnv(t, { FAKE_OPENCODE_ANSWER: '队列回答文本' });
      const runtime = new WorkerRuntime({ workerId: 'integration-worker', pollIntervalMs: 50, database: f.database });
      runtime.handle('opencode.run', f.handler());
      try {
        const { job } = f.database.jobs.enqueue({
          kind: 'opencode.run', projectId: f.cmdb.id, idempotencyKey: 'oc-run-queue-key-0001',
          payload: { instruction: '读一下仓库' },
        });
        await runtime.turn();
        const done = f.database.jobs.find(job.id)!;
        assert.equal(done.state, 'succeeded');
        const result = done.result as { sessionId: string; answer: string; durationMs: number };
        assert.match(result.sessionId, /^ses_/);
        assert.equal(result.answer, '队列回答文本');
        assert.equal(typeof result.durationMs, 'number');
        assert.equal(done.opencode_session_id, result.sessionId);
        assert.deepEqual(
          f.database.jobs.attemptsOf(job.id).map(row => [row.worker_id, row.outcome]),
          [['integration-worker', 'succeeded']]);
        const sessions = f.database.connection.prepare(
          'SELECT session_id FROM opencode_sessions WHERE project_id = ?',
        ).all(f.cmdb.id) as Array<{ session_id: string }>;
        assert.deepEqual(sessions.map(row => row.session_id), [result.sessionId]);
        const migrations = (f.database.connection.prepare(
          'SELECT COUNT(*) AS count FROM schema_migrations',
        ).get() as { count: number }).count;
        assert.equal(migrations, 24); // REQ-51: v23 需求域可删落库后,v24 审计表可删再落库。
        assert.deepEqual(f.runningFakes(), []);
      } finally { await runtime.stop(); }
    } finally { f.dispose(); }
  });
