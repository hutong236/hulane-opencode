import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { ROSTER_FILE_NAME, WorkbenchDatabase, type AgentRosterEntry, type JobRecord, type WorkflowStepRecord } from '@hulane/workbench-database';
import { startMockOpenCode, type MockOpenCode } from '../../../packages/opencode-adapter/test/mock-server.mjs';
import { WorkerRuntime } from '../src/runtime.ts';
import { createOpenCodeRunHandler } from '../src/opencode-run.ts';
import {
  createWorkflowAdvanceHandler, delegateJobKey, enqueueWorkflowAdvance,
  type WorkflowAdvanceOptions,
} from '../src/workflow-advance.ts';
import { createMcpValidateDelegate, defaultMcpHostProbe } from '../src/workflow-mcp.ts';

/**
 * The REQ-37 step executors (WB-027 CP3): agent steps delegate to real `opencode.run` jobs under the
 * deterministic key and settle with the execution evidence (D1=a); mcp steps settle on the host's own
 * read-only status list and never start a process (D2=c); project_task steps keep failing closed (D3=c).
 * The unit layer runs the advance handler directly on a probe job (no queue claim, exact outcomes, the
 * workflow-delegate.spec.ts mixed method) and the agent integration loop through the queue with the
 * fake-opencode stand-in; the mcp executor meets a real mock host over its read-only list route.
 */

/** The program that stands in for `opencode`, as the adapter's own tests start it. */
const FAKE: readonly string[] = [
  process.execPath, fileURLToPath(new URL('../../../packages/opencode-adapter/test/fake-opencode.mjs', import.meta.url)),
];

const INSTRUCTION = '请只读浏览当前仓库并给出影响面清单，不要修改任何文件。';
const ANSWER = 'fake 回答：影响面分析完成，共三个模块。';
const noSignal = new AbortController().signal;

/** The variables each test changed, so that repeated calls put back what the test began with. */
const beforeTheTest = new WeakMap<TestContext, Map<string, string | undefined>>();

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

interface ExecutorFixture {
  dir: string;
  database: WorkbenchDatabase;
  cmdb: { id: string };
  itemId: string;
  callAdvance(runId: string, options?: WorkflowAdvanceOptions): ReturnType<ReturnType<typeof createWorkflowAdvanceHandler>>;
  stepOf(runId: string, key: string): WorkflowStepRecord;
  delegateJobs(): JobRecord[];
  dispose(): void;
}

function fixture(prefix: string): ExecutorFixture {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const root = join(dir, 'cmdb');
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(root) });
  const req = database.requirements.create({
    requirementKey: 'REQ-937',
    content: {
      title: '执行器推进', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(req.id).at(-1)!.id;
  const itemId = 'e3e3e3e1-0000-4000-8000-000000000001';
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'wb-027-cp3', '{}', ?, ?)
  `).run(itemId, cmdb.id, versionId, new Date().toISOString(), new Date().toISOString());
  const callAdvance = (runId: string, options: WorkflowAdvanceOptions = {}) =>
    createWorkflowAdvanceHandler(database, options)(probeJob(runId, cmdb.id), noSignal);
  return {
    dir, database, cmdb, itemId, callAdvance,
    stepOf: (runId, key) => database.workflows.step(runId, key),
    delegateJobs: () => database.jobs.list().filter(job => job.kind === 'opencode.run'),
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

function probeJob(runId: string, projectId: string): JobRecord {
  const now = new Date().toISOString();
  return {
    id: 'probe-job', kind: 'workflow.advance', project_id: projectId, project_slug: 'cmdb',
    project_name: 'CMDB', opencode_session_id: null, workflow_run_id: runId, idempotency_key: 'probe-key-0001',
    state: 'running', max_attempts: 3, attempt_count: 1, payload: { runId }, result: null, error: null,
    next_run_at: null, lease_owner: 'probe-worker', lease_expires_at: null, cancellation_requested: false,
    created_at: now, updated_at: now,
  };
}

/**
 * Writes the project's execution roster (REQ-43): the config declaration a named delegation is routed by.
 * Without it, every named agent step fails closed — the roster is the qualification half of the chain.
 */
function writeRoster(f: ExecutorFixture, entries: AgentRosterEntry[]): void {
  const root = f.database.projects.find(f.cmdb.id)!.repo_root;
  writeFileSync(join(root, ROSTER_FILE_NAME), `${JSON.stringify({ entries }, null, 2)}\n`);
}

/** Drives queue turns until the run settles (or the guard runs out), returning the final run status. */
async function runUntil(
  database: WorkbenchDatabase, runtime: WorkerRuntime, runId: string,
  options: { guard?: number; dueNow?: boolean } = {},
): Promise<string> {
  for (let round = 0; round < (options.guard ?? 60); round++) {
    const status = database.workflows.findRun(runId)?.status;
    if (status === 'succeeded' || status === 'failed') return status;
    if (options.dueNow) {
      database.connection.prepare("UPDATE jobs SET next_run_at = NULL WHERE state = 'pending'").run();
    }
    await runtime.turn();
  }
  return database.workflows.findRun(runId)?.status ?? 'unknown';
}

function integrationFixture(prefix: string) {
  const f = fixture(prefix);
  const runtime = new WorkerRuntime({ workerId: `${prefix}-worker`, pollIntervalMs: 20, database: f.database });
  runtime.handle('workflow.advance', createWorkflowAdvanceHandler(f.database));
  runtime.handle('opencode.run', createOpenCodeRunHandler(f.database, {
    command: FAKE, startTimeoutMs: 10_000, pollIntervalMs: 100,
  }));
  return { ...f, runtime, dispose: async () => { await runtime.stop(); f.dispose(); } };
}

/** The pids of every process this test process has spawned right now: the executor must not change it. */
function childProcesses(): number[] {
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' });
  assert.equal(ps.status, 0, ps.stderr);
  const own = ps.pid ?? -1;
  return (ps.stdout ?? '').split('\n')
    .map(line => line.trim().split(/\s+/))
    .filter(([pid, ppid]) => pid !== undefined && ppid !== undefined && Number(ppid) === process.pid)
    .map(([pid]) => Number(pid))
    .filter(pid => pid !== own)
    .sort((left, right) => left - right);
}

// ------------------------------ D1: agent delegation ------------------------------

test('an instructed agent step delegates on the deterministic key: payload, audit, idempotent replay', async () => {
  const f = fixture('wf-exec-agent-enqueue-');
  try {
    // REQ-43: the named agent rides the delegation — the roster registers worker-a with a read-only
    // profile, so the step passes straight through under its own name (no gate, no binding).
    writeRoster(f, [{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false }]);
    const definition = f.database.workflows.createDefinition('exec-agent-1', {
      steps: [
        { key: 'agent-step', kind: 'agent', payload: { agent: 'worker-a', instruction: INSTRUCTION }, timeoutMs: 90_000 },
        { key: 'after', kind: 'review', dependsOn: ['agent-step'] },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'succeeded');
    const delegateJob = f.delegateJobs()[0]!;
    assert.equal(delegateJob.idempotency_key, delegateJobKey(run.id, 'agent-step'));
    assert.equal(delegateJob.workflow_run_id, run.id);
    // The frozen instruction rides verbatim and the named agent rides with it (REQ-43's passthrough):
    // the executor proves `worker-a` against its roster profile before any prompt.
    assert.deepEqual(delegateJob.payload, {
      instruction: INSTRUCTION, title: `wf ${run.id.slice(0, 8)} agent-step`, timeoutMs: 90_000,
      agent: 'worker-a',
    });
    // The audit says the step was handed out — keys and sizes only, never the instruction text.
    const event = f.database.workflows.detail(run.id)!.events.find(row => row.event_type === 'step_delegated')!;
    assert.deepEqual(event.payload, {
      step: 'agent-step', kind: 'agent', job_id: delegateJob.id, instruction_chars: INSTRUCTION.length,
    });
    assert.equal(JSON.stringify(event.payload).includes(INSTRUCTION), false);
    // A replayed advance returns the same job: no second job, no second audit row, the waiting note.
    const again = await f.callAdvance(run.id);
    assert.equal(again.outcome, 'succeeded');
    assert.equal(f.delegateJobs().length, 1);
    assert.match(String((again as { result: Record<string, unknown> }).result.note), /等待委托作业/);
    assert.equal(f.database.workflows.detail(run.id)!.events.filter(row => row.event_type === 'step_delegated').length, 1);
  } finally { f.dispose(); }
});

test('a succeeded delegate job settles the agent step with the execution evidence and the actual agent', async () => {
  const f = fixture('wf-exec-agent-settle-');
  try {
    writeRoster(f, [{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false }]);
    const definition = f.database.workflows.createDefinition('exec-agent-2', {
      steps: [
        { key: 'agent-step', kind: 'agent', payload: { agent: 'worker-a', instruction: INSTRUCTION } },
        { key: 'after', kind: 'review', dependsOn: ['agent-step'] },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    await f.callAdvance(run.id);
    const delegateJob = f.delegateJobs()[0]!;
    f.database.jobs.claim('delegate-worker', { leaseMs: 120_000 });
    // The executor's result names the agent that actually ran (REQ-43): the roster agent itself.
    f.database.jobs.complete(delegateJob.id, 'delegate-worker', {
      sessionId: 'ses_exec01', answer: ANSWER, durationMs: 4321, agent: 'worker-a',
    });
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'succeeded');
    const step = f.stepOf(run.id, 'agent-step');
    assert.equal(step.status, 'succeeded');
    // The settlement records where the answer lives and who actually executed it: the job, the session,
    // the named roster agent, and the sizes.
    assert.deepEqual(step.output, {
      job_id: delegateJob.id, session_id: 'ses_exec01', agent: 'worker-a',
      answer_chars: ANSWER.length, duration_ms: 4321,
    });
    assert.equal(JSON.stringify(step.output).includes(ANSWER), false);
    // The walk continued in the same round: the successor settled, the run is done.
    assert.equal(f.stepOf(run.id, 'after').status, 'succeeded');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'succeeded');

    // A result that names no agent (an older executor's job shape) backfills the proven read-only agent —
    // the settlement default keeps its zero-regression meaning.
    const legacy = f.database.workflows.createDefinition('exec-agent-2b', {
      steps: [
        { key: 'agent-step', kind: 'agent', payload: { agent: 'worker-a', instruction: INSTRUCTION } },
        { key: 'after', kind: 'review', dependsOn: ['agent-step'] },
      ],
    }).definition;
    const legacyRun = f.database.workflows.createRun(legacy.id, f.itemId).run;
    await f.callAdvance(legacyRun.id);
    const legacyJob = f.delegateJobs().find(job => job.id !== delegateJob.id)!;
    f.database.jobs.claim('delegate-worker', { leaseMs: 120_000 });
    f.database.jobs.complete(legacyJob.id, 'delegate-worker', {
      sessionId: 'ses_exec02', answer: ANSWER, durationMs: 111,
    });
    await f.callAdvance(legacyRun.id);
    assert.deepEqual(f.stepOf(legacyRun.id, 'agent-step').output, {
      job_id: legacyJob.id, session_id: 'ses_exec02', agent: 'workbench-readonly',
      answer_chars: ANSWER.length, duration_ms: 111,
    });
  } finally { f.dispose(); }
});

test('an agent step without an instruction keeps the recorded settlement; an injected delegate wins', async () => {
  const f = fixture('wf-exec-agent-recorded-');
  try {
    const definition = f.database.workflows.createDefinition('exec-agent-3', {
      steps: [{ key: 'agent-step', kind: 'agent', payload: { agent: 'worker-a' } }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'succeeded');
    assert.equal(f.delegateJobs().length, 0);
    assert.deepEqual(f.stepOf(run.id, 'agent-step').output, { recorded: { agent: 'worker-a' } });
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'succeeded');

    // An injected delegate keeps priority over the default delegation (the seam the tools plug into).
    const injected = f.database.workflows.createDefinition('exec-agent-4', {
      steps: [{ key: 'agent-step', kind: 'agent', payload: { agent: 'worker-a', instruction: INSTRUCTION } }],
    }).definition;
    const injectedRun = f.database.workflows.createRun(injected.id, f.itemId).run;
    const injectedAnswer = await f.callAdvance(injectedRun.id, {
      delegates: { agent: async () => ({ outcome: 'succeeded', output: { injected: true } }) },
    });
    assert.equal(injectedAnswer.outcome, 'succeeded');
    assert.equal(f.delegateJobs().length, 0);
    assert.deepEqual(f.stepOf(injectedRun.id, 'agent-step').output, { injected: true });
  } finally { f.dispose(); }
});

test('agent drift at execution time fails closed: unproven or missing read-only agent, successors pending',
  { timeout: 120_000 }, async (t) => {
  // The unnamed delegation (REQ-9's intake/design/review, zero regression) keeps the proven read-only
  // executor as its only agent; its two execution-time drift shapes are the fake's `unsafe` (present but
  // not read-only — 不可用) and `none` (not there at all — 不存在). The delegate job fails with the
  // human-readable refusal and the settlement scan fails the step: successors stay pending, the reason
  // and the audit event stay on record, nothing is skipped.
  for (const [variable, drift] of [
    ['unsafe', /not proven read-only/],
    ['none', /there is no agent named "workbench-readonly"/],
  ] as const) {
    withEnv(t, { FAKE_OPENCODE_AGENT: variable, FAKE_OPENCODE_ANSWER: ANSWER });
    const f = integrationFixture(`wf-exec-agent-drift-${variable}-`);
    try {
      const definition = f.database.workflows.createDefinition(`exec-agent-drift-${variable}`, {
        steps: [
          { key: 'delegate-step', kind: 'review', payload: { instruction: INSTRUCTION } },
          { key: 'after', kind: 'review', dependsOn: ['delegate-step'] },
        ],
      }).definition;
      const { run } = f.database.workflows.createRun(definition.id, f.itemId);
      enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
      assert.equal(await runUntil(f.database, f.runtime, run.id, { dueNow: true, guard: 40 }), 'failed', variable);
      const step = f.stepOf(run.id, 'delegate-step');
      assert.equal(step.status, 'failed', variable);
      assert.match(step.error!, /opencode\.run: /, variable);
      assert.match(step.error!, drift, variable);
      assert.equal(f.stepOf(run.id, 'after').status, 'pending', variable);
      // The audit event is on record with the human-readable reason, and the job spent its budget.
      const failed = f.database.workflows.detail(run.id)!.events.filter(row => row.event_type === 'step_failed');
      assert.equal(failed.length, 1, variable);
      assert.equal((failed[0]!.payload as { key?: string }).key, 'delegate-step', variable);
      assert.equal(f.delegateJobs()[0]!.state, 'failed', variable);
      assert.equal(f.delegateJobs()[0]!.attempt_count, 3, variable);
    } finally { await f.dispose(); }
  }
});

test('a failed read-only proof dispatches nothing: no session, no prompt, no answer events',
  { timeout: 120_000 }, async (t) => {
  withEnv(t, { FAKE_OPENCODE_AGENT: 'none', FAKE_OPENCODE_ANSWER: ANSWER });
  const f = integrationFixture('wf-exec-agent-proof-');
  try {
    const definition = f.database.workflows.createDefinition('exec-agent-proof', {
      steps: [{ key: 'delegate-step', kind: 'review', payload: { instruction: INSTRUCTION } }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
    assert.equal(await runUntil(f.database, f.runtime, run.id, { dueNow: true, guard: 40 }), 'failed');
    // Nothing was dispatched to any agent: no session row exists, and the job's execution stream carries
    // no session_started and no prompt_sent — the refusal happened before anything could be asked.
    assert.deepEqual(f.database.opencodeSessions.forProject(f.cmdb.id), []);
    const jobEvents = f.database.executionEvents.eventsOfJob(f.delegateJobs()[0]!.id);
    assert.deepEqual(
      jobEvents.filter(event => event.source === 'opencode').map(event => event.event_type),
      [],
      'the unproven agent got nothing: not even a server was reported started, no session, no prompt',
    );
    assert.match(f.stepOf(run.id, 'delegate-step').error!, /not proven read-only/);
  } finally { await f.dispose(); }
});

// ------------------------------ D2: mcp validation ------------------------------

test('an mcp step settles succeeded on connected status evidence, by reads only, spawning nothing', async (t) => {
  const f = fixture('wf-exec-mcp-ok-');
  const mock = await startMockOpenCode({ directory: realpathSync(f.dir) });
  try {
    t.after(async () => { await mock.close(); });
    mock.mcpServers = [
      { name: 'weather', status: { status: 'connected' } },
      { name: 'half-built', status: { status: 'pending' } },
    ];
    // The host the default probe asks: the recorded attached server of the run's project.
    f.database.opencodeServers.save({
      projectId: f.cmdb.id, kind: 'attached', directory: realpathSync(f.dir), baseUrl: mock.origin,
      version: '2.2.7', state: 'running', readonlyAgent: true,
    });
    const definition = f.database.workflows.createDefinition('exec-mcp-ok', {
      steps: [{ key: 'mcp-step', kind: 'mcp', payload: { server: 'weather' } }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    const children = childProcesses();
    const requestsBefore = mock.requests.length;
    const answer = await f.callAdvance(run.id, {
      delegates: { mcp: createMcpValidateDelegate(f.database) },
    });
    assert.equal(answer.outcome, 'succeeded');
    const step = f.stepOf(run.id, 'mcp-step');
    assert.equal(step.status, 'succeeded');
    // The settlement carries the status evidence: the entry, its host status, when it was read.
    const output = step.output as { server: string; status: string; checked_at: string };
    assert.deepEqual([output.server, output.status], ['weather', 'connected']);
    assert.ok(typeof output.checked_at === 'string' && !Number.isNaN(Date.parse(output.checked_at)));
    // The host received the read-only list request and nothing else; no process appeared or vanished.
    assert.deepEqual(
      mock.requests.slice(requestsBefore).map(request => `${request.method} ${request.path}`),
      ['GET /api/mcp'],
    );
    assert.deepEqual(childProcesses(), children, 'the mcp executor spawned no process and stopped none');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'succeeded');
  } finally { await f.dispose(); }
});

test('mcp failure branches all fail closed: every non-connected status, a missing entry, the protected name', async (t) => {
  const f = fixture('wf-exec-mcp-fail-');
  const mock = await startMockOpenCode({ directory: realpathSync(f.dir) });
  try {
    t.after(async () => { await mock.close(); });
    // The constructed status array covers every failure branch the host's five states plus a missing
    // entry can produce — each must fail the step with a readable reason, never skip.
    mock.mcpServers = [
      { name: 'switched-off', status: { status: 'disabled' } },
      { name: 'crashed', status: { status: 'failed', error: 'spawn somewhere ENOENT' } },
      { name: 'locked', status: { status: 'needs_auth', error: 'OAuth required' } },
      { name: 'half-built', status: { status: 'pending' } },
      { name: 'hulane-control', status: { status: 'connected' } },
    ];
    f.database.opencodeServers.save({
      projectId: f.cmdb.id, kind: 'attached', directory: realpathSync(f.dir), baseUrl: mock.origin,
      version: '2.2.7', state: 'running', readonlyAgent: true,
    });
    const delegate = createMcpValidateDelegate(f.database);
    for (const [name, expected] of [
      ['switched-off', /disabled/],
      ['crashed', /failed/],
      ['locked', /needs_auth/],
      ['half-built', /pending/],
      ['missing-entry', /未持有/],
      ['hulane-control', /受保护的 hulane-control 条目/],
    ] as const) {
      const definition = f.database.workflows.createDefinition(`exec-mcp-${name}`, {
        steps: [{ key: 'mcp-step', kind: 'mcp', payload: { server: name } }],
      }).definition;
      const { run } = f.database.workflows.createRun(definition.id, f.itemId);
      await f.callAdvance(run.id, { delegates: { mcp: delegate } });
      const step = f.stepOf(run.id, 'mcp-step');
      assert.equal(step.status, 'failed', name);
      assert.match(step.error!, expected);
      assert.match(step.error!, /失败关闭/);
      // No host error text rides through: the reasons carry status kinds, not the host's messages.
      assert.equal(step.error!.includes('ENOENT'), false, name);
      assert.equal(step.error!.includes('OAuth required'), false, name);
      assert.equal(f.database.workflows.findRun(run.id)!.status, 'failed', name);
    }
    // The protected entry's own connected status was never asked for beyond the list read: the refusal
    // is the executor's own, before the probe's answer is even consulted.
  } finally { await f.dispose(); }
});

test('a host the workbench does not hold fails the mcp step closed; the default probe starts nothing', async (t) => {
  const f = fixture('wf-exec-mcp-notheld-');
  try {
    // No server record at all: the default probe answers not-held and the step fails closed.
    const definition = f.database.workflows.createDefinition('exec-mcp-notheld', {
      steps: [
        { key: 'mcp-step', kind: 'mcp', payload: { server: 'weather' } },
        { key: 'after', kind: 'review', dependsOn: ['mcp-step'] },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    const children = childProcesses();
    const answer = await f.callAdvance(run.id, {
      delegates: { mcp: createMcpValidateDelegate(f.database) },
    });
    assert.equal(answer.outcome, 'failed');
    const step = f.stepOf(run.id, 'mcp-step');
    assert.equal(step.status, 'failed');
    assert.match(step.error!, /未持有/);
    assert.equal(f.stepOf(run.id, 'after').status, 'pending');
    // A managed record is not askable from this process either — the reason says so, no spawn happens.
    const probe = defaultMcpHostProbe(f.database);
    f.database.opencodeServers.save({
      projectId: f.cmdb.id, kind: 'managed', directory: realpathSync(f.dir), baseUrl: 'http://127.0.0.1:9',
      version: '2.2.7', state: 'running', readonlyAgent: true, ownerPid: process.pid,
    });
    const managed = await probe(f.cmdb.id);
    assert.equal(managed.held, false);
    assert.match(managed.reason, /受管自持实例/);
    assert.deepEqual(childProcesses(), children, 'the not-held path spawned no process and stopped none');
  } finally { await f.dispose(); }
});

// ------------------------------ D3: project_task fail-closed ------------------------------

test('a project_task step keeps failing closed: readable reason, successors pending, nothing skipped', async () => {
  const f = fixture('wf-exec-pt-closed-');
  try {
    const definition = f.database.workflows.createDefinition('exec-pt-closed', {
      steps: [
        { key: 'pt-step', kind: 'project_task', payload: { project: 'cmdb' } },
        { key: 'after', kind: 'review', dependsOn: ['pt-step'] },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    const answer = await f.callAdvance(run.id, {
      // The production worker registers the mcp delegate; project_task has no executor anywhere.
      delegates: { mcp: createMcpValidateDelegate(f.database) },
    });
    assert.equal(answer.outcome, 'failed');
    assert.equal((answer as { retry?: boolean }).retry, false);
    const step = f.stepOf(run.id, 'pt-step');
    assert.equal(step.status, 'failed');
    assert.match(step.error!, /project_task.*没有已注册的执行器/);
    assert.equal(f.stepOf(run.id, 'after').status, 'pending');
    const failed = f.database.workflows.detail(run.id)!.events.filter(row => row.event_type === 'step_failed');
    assert.equal(failed.length, 1);
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'failed');
  } finally { f.dispose(); }
});
