import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import {
  WorkbenchDatabase, type JobRecord, type WorkflowStepRecord,
} from '@hulane/workbench-database';
import { WorkerRuntime } from '../src/runtime.ts';
import { createOpenCodeRunHandler } from '../src/opencode-run.ts';
import {
  createWorkflowAdvanceHandler, delegateInstruction, delegateJobKey, enqueueWorkflowAdvance,
  type WorkflowAdvanceOptions,
} from '../src/workflow-advance.ts';

/** The program that stands in for `opencode`, as the adapter's own tests start it. */
const FAKE: readonly string[] = [
  process.execPath, fileURLToPath(new URL('../../../packages/opencode-adapter/test/fake-opencode.mjs', import.meta.url)),
];

const INSTRUCTION = '请只读浏览当前仓库并给出影响面清单，不要修改任何文件。';
const ANSWER = 'fake 回答：影响面分析完成，共三个模块。';
const noSignal = new AbortController().signal;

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

interface DelegateFixture {
  dir: string;
  database: WorkbenchDatabase;
  cmdb: { id: string };
  itemId: string;
  /** Calls the advance handler directly on a probe job (no queue claim): outcomes are exact, no mutex races. */
  callAdvance(runId: string, options?: WorkflowAdvanceOptions): ReturnType<ReturnType<typeof createWorkflowAdvanceHandler>>;
  /** The delegated step row of a run, re-read live. */
  stepOf(runId: string, key: string): WorkflowStepRecord;
  delegateJobs(): JobRecord[];
  dispose(): void;
}

function fixture(prefix: string): DelegateFixture {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  // A real Git root: code/test steps run their commands there.
  const root = join(dir, 'cmdb');
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(root) });
  const req = database.requirements.create({
    requirementKey: 'REQ-911',
    content: {
      title: '委托推进', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(req.id).at(-1)!.id;
  const itemId = 'c1c1c1c1-0000-4000-8000-000000000001';
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'wb-012-cp3b', '{}', ?, ?)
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

/** A job record shaped the way the queue claims one, for direct handler calls. */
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

test('delegateInstruction derives the payload text verbatim and nothing else', () => {
  assert.equal(delegateInstruction({ instruction: INSTRUCTION }), INSTRUCTION);
  assert.equal(delegateInstruction({}), undefined);
  assert.equal(delegateInstruction({ instruction: '   ' }), undefined);
  assert.equal(delegateInstruction({ instruction: '' }), undefined);
  assert.equal(delegateInstruction({ instruction: 'x'.repeat(20_001) }), undefined);
  assert.equal(delegateInstruction({ instruction: 42 }), undefined);
  assert.equal(delegateInstruction({ note: '没有指令' }), undefined);
});

test('an instructed intake step becomes a real opencode.run job: payload, running step, audit', async () => {
  const f = fixture('wf-del-enqueue-');
  try {
    const definition = f.database.workflows.createDefinition('del-flow-1', {
      steps: [
        { key: 'intake', kind: 'intake', payload: { instruction: INSTRUCTION }, timeoutMs: 90_000 },
        { key: 'after', kind: 'review', dependsOn: ['intake'] },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    const answer = await f.callAdvance(run.id);
    // The walk ends this round with the delegation noted — not waiting_approval, not failed.
    assert.equal(answer.outcome, 'succeeded');
    const delegateJob = f.delegateJobs()[0]!;
    assert.deepEqual((answer as unknown as { result: { delegated: unknown } }).result.delegated, {
      step: 'intake', kind: 'intake', job_id: delegateJob.id,
    });
    // The step is running (started before the hand-out) and waits for its job.
    assert.equal(f.stepOf(run.id, 'intake').status, 'running');
    assert.equal(f.stepOf(run.id, 'after').status, 'pending');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'running');
    // The job payload: the frozen instruction verbatim, the default title, the step's own timeout.
    assert.equal(delegateJob.kind, 'opencode.run');
    assert.equal(delegateJob.workflow_run_id, run.id);
    assert.deepEqual(delegateJob.payload, {
      instruction: INSTRUCTION, title: `wf ${run.id.slice(0, 8)} intake`, timeoutMs: 90_000,
    });
    // The audit event carries keys and sizes only — never the instruction text.
    const event = f.database.workflows.detail(run.id)!.events.find(row => row.event_type === 'step_delegated')!;
    assert.deepEqual(event.payload, {
      step: 'intake', kind: 'intake', job_id: delegateJob.id, instruction_chars: INSTRUCTION.length,
    });
    assert.equal(JSON.stringify(event.payload).includes(INSTRUCTION), false);
    assert.equal(event.source, 'engine');
  } finally { f.dispose(); }
});

test('a replayed advance returns the same delegate job: no second job, no second audit row', async () => {
  const f = fixture('wf-del-replay-');
  try {
    const definition = f.database.workflows.createDefinition('del-flow-2', {
      steps: [{ key: 'design', kind: 'design', payload: { instruction: INSTRUCTION } }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    await f.callAdvance(run.id);
    const again = await f.callAdvance(run.id);
    assert.equal(again.outcome, 'succeeded');
    assert.equal(f.delegateJobs().length, 1);
    const events = f.database.workflows.detail(run.id)!.events.filter(row => row.event_type === 'step_delegated');
    assert.equal(events.length, 1);
    // The second round is the waiting note, not a re-delegation.
    assert.match(String((again as { result: Record<string, unknown> }).result.note), /等待委托作业/);
  } finally { f.dispose(); }
});

test('a step without an instruction keeps the recorded settlement; legacy payloads are not skipped or failed', async () => {
  const f = fixture('wf-del-recorded-');
  try {
    const definition = f.database.workflows.createDefinition('del-flow-3', {
      steps: [
        { key: 'intake', kind: 'intake', payload: { note: '没有指令的协作步骤' } },
        { key: 'design', kind: 'design', dependsOn: ['intake'] },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    // A frozen step that predates publish-time enforcement: an invalid instruction is not delegated either —
    // the walk falls back to the recorded settlement (payload corruption never fails a run by itself).
    f.database.connection.prepare("UPDATE workflow_steps SET payload_json = ? WHERE run_id = ? AND step_key = 'design'")
      .run(JSON.stringify({ instruction: '   ' }), run.id);
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'succeeded');
    assert.equal(f.delegateJobs().length, 0);
    const detail = f.database.workflows.detail(run.id)!;
    assert.equal(detail.run.status, 'succeeded');
    assert.deepEqual(f.stepOf(run.id, 'intake').output, { recorded: { note: '没有指令的协作步骤' } });
    assert.deepEqual(f.stepOf(run.id, 'design').output, { recorded: { instruction: '   ' } });
  } finally { f.dispose(); }
});

test('worktree and pr_evidence never delegate, even with an instruction payload', async () => {
  const f = fixture('wf-del-coordination-');
  try {
    const definition = f.database.workflows.createDefinition('del-flow-4', {
      steps: [
        { key: 'worktree', kind: 'worktree', payload: { branch: 'hulane/req-911', instruction: INSTRUCTION } },
        { key: 'pr', kind: 'pr_evidence', dependsOn: ['worktree'], payload: { instruction: INSTRUCTION } },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'succeeded');
    assert.equal(f.delegateJobs().length, 0);
    const detail = f.database.workflows.detail(run.id)!;
    assert.equal(detail.run.status, 'succeeded');
    assert.equal((detail.steps.find(step => step.step_key === 'worktree')!.output as { recorded?: unknown }).recorded !== undefined, true);
  } finally { f.dispose(); }
});

test('an injected delegate keeps priority over the opencode.run delegation', async () => {
  const f = fixture('wf-del-injected-');
  try {
    const definition = f.database.workflows.createDefinition('del-flow-5', {
      steps: [{ key: 'review', kind: 'review', payload: { instruction: INSTRUCTION } }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    const answer = await f.callAdvance(run.id, {
      delegates: { review: async () => ({ outcome: 'succeeded', output: { injected: true } }) },
    });
    assert.equal(answer.outcome, 'succeeded');
    assert.equal(f.delegateJobs().length, 0);
    assert.deepEqual(f.stepOf(run.id, 'review').output, { injected: true });
  } finally { f.dispose(); }
});

test('settlement scan: a succeeded delegate job completes its step and the walk carries on', async () => {
  const f = fixture('wf-del-settle-ok-');
  try {
    const definition = f.database.workflows.createDefinition('del-flow-6', {
      steps: [
        { key: 'intake', kind: 'intake', payload: { instruction: INSTRUCTION } },
        { key: 'after', kind: 'review', dependsOn: ['intake'] },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    await f.callAdvance(run.id);
    const delegateJob = f.delegateJobs()[0]!;
    // The delegate job lands on its own: another worker claims and completes it with a full answer.
    const claimed = f.database.jobs.claim('delegate-worker', { leaseMs: 120_000 });
    assert.deepEqual(claimed.map(job => job.id), [delegateJob.id]);
    f.database.jobs.complete(delegateJob.id, 'delegate-worker', {
      sessionId: 'ses_abc123', answer: ANSWER, durationMs: 1234,
    });
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'succeeded');
    const intake = f.stepOf(run.id, 'intake');
    assert.equal(intake.status, 'succeeded');
    // The step records where the answer lives — the full text stays in the job's result.
    assert.deepEqual(intake.output, {
      job_id: delegateJob.id, session_id: 'ses_abc123', answer_chars: ANSWER.length, duration_ms: 1234,
    });
    assert.equal(JSON.stringify(intake.output).includes(ANSWER), false);
    // The walk continued in the same round: the recorded successor settled, the run is done.
    assert.equal(f.stepOf(run.id, 'after').status, 'succeeded');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'succeeded');
  } finally { f.dispose(); }
});

test('settlement scan: a spent delegate job fails the step with the error passed through, no retry', async () => {
  for (const state of ['failed', 'cancelled', 'needs_attention'] as const) {
    const f = fixture(`wf-del-settle-${state}-`);
    try {
      const definition = f.database.workflows.createDefinition(`del-flow-${state}`, {
        steps: [{ key: 'intake', kind: 'intake', payload: { instruction: INSTRUCTION } }],
      }).definition;
      const { run } = f.database.workflows.createRun(definition.id, f.itemId);
      await f.callAdvance(run.id);
      const delegateJob = f.delegateJobs()[0]!;
      // The job reached its spent state, its error longer than a step may keep.
      const longError = `opencode.run: 尝试失败（${state}）${'细节'.repeat(1200)}`;
      f.database.connection.prepare('UPDATE jobs SET state = ?, error = ? WHERE id = ?')
        .run(state, longError, delegateJob.id);
      const answer = await f.callAdvance(run.id);
      assert.equal(answer.outcome, 'failed');
      assert.equal((answer as { retry?: boolean }).retry, false);
      const intake = f.stepOf(run.id, 'intake');
      assert.equal(intake.status, 'failed');
      assert.equal(intake.error!.length, 2000); // truncated to the step's own budget
      assert.ok(intake.error!.includes(`opencode.run: 尝试失败（${state}）`));
      assert.equal(f.database.workflows.findRun(run.id)!.status, 'failed');
    } finally { f.dispose(); }
  }
});

test('settlement scan: a job still in flight ends the round with a waiting note, never waiting_approval', async () => {
  for (const [name, prepare] of [
    ['pending-backoff', (f: DelegateFixture, jobId: string) =>
      f.database.connection.prepare("UPDATE jobs SET next_run_at = '2030-01-01T00:00:00.000Z' WHERE id = ?").run(jobId)],
    ['running', (f: DelegateFixture, jobId: string) => {
      const claimed = f.database.jobs.claim('delegate-worker', { leaseMs: 120_000 });
      assert.deepEqual(claimed.map(job => job.id), [jobId]);
    }],
  ] as const) {
    const f = fixture(`wf-del-settle-wait-${name}-`);
    try {
      const definition = f.database.workflows.createDefinition(`del-flow-wait-${name}`, {
        steps: [{ key: 'intake', kind: 'intake', payload: { instruction: INSTRUCTION } }],
      }).definition;
      const { run } = f.database.workflows.createRun(definition.id, f.itemId);
      await f.callAdvance(run.id);
      prepare(f, f.delegateJobs()[0]!.id);
      const answer = await f.callAdvance(run.id);
      assert.equal(answer.outcome, 'succeeded', name);
      assert.match(String((answer as { result: Record<string, unknown> }).result.note), /等待委托作业/);
      assert.deepEqual((answer as { result: Record<string, unknown> }).result.awaiting, ['intake']);
      assert.equal(f.stepOf(run.id, 'intake').status, 'running');
      assert.equal(f.database.workflows.findRun(run.id)!.status, 'running');
    } finally { f.dispose(); }
  }
});

test('settlement scan: a crash before the enqueue self-heals on the same deterministic key', async () => {
  const f = fixture('wf-del-selfheal-');
  try {
    const definition = f.database.workflows.createDefinition('del-flow-heal', {
      steps: [{ key: 'intake', kind: 'intake', payload: { instruction: INSTRUCTION } }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    // The crash window: the step was started, the process died before the job was enqueued.
    f.database.workflows.startStep(run.id, 'intake');
    assert.equal(f.delegateJobs().length, 0);
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'succeeded');
    assert.match(String((answer as { result: Record<string, unknown> }).result.note), /等待委托作业/);
    const delegateJob = f.delegateJobs()[0]!;
    assert.equal(delegateJob.idempotency_key, delegateJobKey(run.id, 'intake'));
    assert.deepEqual(delegateJob.payload, {
      instruction: INSTRUCTION, title: `wf ${run.id.slice(0, 8)} intake`, timeoutMs: 120_000,
    });
    // The healed delegation is audited exactly once.
    const events = f.database.workflows.detail(run.id)!.events.filter(row => row.event_type === 'step_delegated');
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].payload, {
      step: 'intake', kind: 'intake', job_id: delegateJob.id, instruction_chars: INSTRUCTION.length,
    });
  } finally { f.dispose(); }
});

test('settlement scan: a running delegate step with no job and no instruction fails the step, it invents no work', async () => {
  // Unreachable through the handler (a step only runs once its delegation was decided), so the state
  // is fabricated the way external tampering or legacy dirty rows would leave it: the step is running,
  // no delegate job exists, and the payload carries no instruction — even the same-key self-heal has
  // nothing legal to enqueue, so the only honest settlement is a failed step (decisions.md D5).
  const f = fixture('wf-del-settle-d5-');
  try {
    const definition = f.database.workflows.createDefinition('del-flow-d5', {
      steps: [{ key: 'intake', kind: 'intake', payload: { instruction: INSTRUCTION } }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    f.database.workflows.startStep(run.id, 'intake');
    f.database.connection.prepare(
      "UPDATE workflow_steps SET payload_json = '{}' WHERE run_id = ? AND step_key = 'intake'",
    ).run(run.id);
    assert.deepEqual(f.delegateJobs(), []);
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'failed');
    assert.equal((answer as { retry?: boolean }).retry, false);
    const intake = f.stepOf(run.id, 'intake');
    assert.equal(intake.status, 'failed');
    assert.equal(intake.error, '委托步骤没有对应的委托作业，且载荷缺少可委托的指令');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'failed');
    // The branch settles honestly instead of fabricating a delegate job.
    assert.deepEqual(f.delegateJobs(), []);
  } finally { f.dispose(); }
});

test('the runtime chains a terminal workflow job into the next advance; middle states and plain jobs do not', async () => {
  const f = fixture('wf-del-hook-');
  const runtime = new WorkerRuntime({ workerId: 'hook-worker', pollIntervalMs: 20, database: f.database });
  const park = (jobId: string) =>
    f.database.connection.prepare("UPDATE jobs SET next_run_at = '2030-01-01T00:00:00.000Z' WHERE id = ?").run(jobId);
  const unpark = (jobId: string) =>
    f.database.connection.prepare('UPDATE jobs SET next_run_at = NULL WHERE id = ?').run(jobId);
  try {
    runtime.handle('test.kind', async () => ({ outcome: 'succeeded', result: {} }));
    runtime.handle('workflow.advance', async () => ({ outcome: 'succeeded', result: { note: 'probe advance' } }));
    // Real runs: the queue's workflow_run_id is a foreign key, as the reaper's seam requires.
    const definition = f.database.workflows.createDefinition('hook-flow', {
      steps: [{ key: 'intake', kind: 'intake' }],
    }).definition;
    const runA = f.database.workflows.createRun(definition.id, f.itemId).run.id;
    const runB = f.database.workflows.createRun(definition.id, f.itemId).run.id;
    const runC = f.database.workflows.createRun(definition.id, f.itemId).run.id;

    // A terminal workflow job chains the run onward.
    f.database.jobs.enqueue({
      kind: 'test.kind', projectId: f.cmdb.id, idempotencyKey: 'hook-chain-ok-0001', workflowRunId: runA,
    });
    await runtime.turn();
    const advances = f.database.jobs.list().filter(job => job.kind === 'workflow.advance');
    assert.equal(advances.length, 1);
    assert.equal((advances[0]!.payload as { runId?: string }).runId, runA);
    // The chained advance is parked, so each following turn claims exactly the job under test.
    park(advances[0]!.id);

    // A middle state (a backed-off retry) does not chain.
    runtime.handle('test.kind', async () => ({ outcome: 'failed', error: '中间失败，还将重试' }));
    const backedOff = f.database.jobs.enqueue({
      kind: 'test.kind', projectId: f.cmdb.id, idempotencyKey: 'hook-chain-retry-01', workflowRunId: runB,
    });
    await runtime.turn();
    assert.equal(f.database.jobs.find(backedOff.job.id)!.state, 'pending');
    assert.equal(f.database.jobs.list().filter(job => job.kind === 'workflow.advance').length, 1);
    park(backedOff.job.id); // pin the backoff, so the rest of the case is deterministic

    // A job without a workflow run never chains.
    runtime.handle('test.kind', async () => ({ outcome: 'succeeded', result: {} }));
    const plain = f.database.jobs.enqueue({
      kind: 'test.kind', projectId: f.cmdb.id, idempotencyKey: 'hook-chain-plain-1',
    });
    await runtime.turn();
    assert.equal(f.database.jobs.find(plain.job.id)!.state, 'succeeded');
    assert.equal(f.database.jobs.list().filter(job => job.kind === 'workflow.advance').length, 1);

    // The advance job itself carries the run id, but its own completion must not spawn the next advance —
    // chaining it would re-enqueue an advance for every finished advance, an endless chain of no-ops.
    enqueueWorkflowAdvance(f.database, runC, f.cmdb.id);
    unpark(advances[0]!.id);
    await runtime.turn(); // the parked advance of run A settles; no re-chain
    await runtime.turn(); // the new advance of run C settles; no re-chain
    const finalAdvances = f.database.jobs.list().filter(job => job.kind === 'workflow.advance');
    assert.equal(finalAdvances.length, 2);
    assert.equal(finalAdvances.every(job => job.state === 'succeeded'), true);
  } finally { await runtime.stop(); f.dispose(); }
});

/** Drives turns until the run settles (or the guard runs out), returning the final run status. */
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

test('a delegated intake and review close the loop through the queue: both real, run succeeds', async (t) => {
  withEnv(t, { FAKE_OPENCODE_ANSWER: ANSWER });
  const f = integrationFixture('wf-del-loop-');
  try {
    const definition = f.database.workflows.createDefinition('loop-flow', {
      steps: [
        { key: 'intake', kind: 'intake', payload: { instruction: INSTRUCTION } },
        { key: 'review', kind: 'review', dependsOn: ['intake'], payload: { instruction: INSTRUCTION } },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
    assert.equal(await runUntil(f.database, f.runtime, run.id), 'succeeded');
    const detail = f.database.workflows.detail(run.id)!;
    for (const key of ['intake', 'review']) {
      const output = detail.steps.find(step => step.step_key === key)!.output as
        { job_id: string; session_id: string; answer_chars: number; duration_ms: number };
      assert.match(output.session_id, /^ses_/);
      assert.equal(output.answer_chars, ANSWER.length);
      assert.equal(output.job_id.length, 36);
    }
    // Exactly two delegations, audited once each, the instruction text never in the audit.
    const delegated = detail.events.filter(row => row.event_type === 'step_delegated');
    assert.deepEqual(delegated.map(row => (row.payload as { step: string }).step), ['intake', 'review']);
    assert.equal(delegated.every(row => !JSON.stringify(row.payload).includes(INSTRUCTION)), true);
    // One initial advance plus one chained advance per settled delegation.
    assert.equal(f.database.jobs.list().filter(job => job.kind === 'opencode.run').length, 2);
    assert.equal(f.database.jobs.list().filter(job => job.kind === 'workflow.advance').length, 3);
    assert.equal(f.database.jobs.list().every(job => job.state === 'succeeded'), true);
  } finally { await f.dispose(); }
});

test('a delegation, a gate suspension, the controlled approval and the resume all compose', async (t) => {
  withEnv(t, { FAKE_OPENCODE_ANSWER: ANSWER });
  const f = integrationFixture('wf-del-gate-');
  try {
    const definition = f.database.workflows.createDefinition('gated-del-flow', {
      steps: [
        { key: 'intake', kind: 'intake', payload: { instruction: INSTRUCTION } },
        { key: 'gate', kind: 'gate', dependsOn: ['intake'], payload: { gate_kind: 'approval' } },
        { key: 'probe', kind: 'code', dependsOn: ['gate'], payload: { command: 'node --version' }, timeoutMs: 30_000 },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
    // The intake delegation settles; the gate suspends the next advance (the runtime parks the job).
    await runUntil(f.database, f.runtime, run.id);
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'waiting_approval');
    assert.equal(f.stepOf(run.id, 'intake').status, 'succeeded');
    assert.match((f.stepOf(run.id, 'intake').output as { session_id?: string }).session_id ?? '', /^ses_/);
    assert.equal(f.stepOf(run.id, 'gate').status, 'waiting_approval');
    // The person approves through the controlled channel; the release enqueues the next advance.
    f.database.workflows.decideGateApproval(run.id, 'gate', 'approved', {
      verified: true, event: 'approve_requirement', actor: 'bob', issue_number: 99,
      proof: 'HULANE_APPROVAL approve_requirement REQ-911 revision=1',
      source: 'hulane_mcp', summary: '核验通道回执（测试）',
    });
    enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
    assert.equal(await runUntil(f.database, f.runtime, run.id), 'succeeded');
    const detail = f.database.workflows.detail(run.id)!;
    assert.deepEqual(detail.events.map(row => row.event_type).filter(type => type.startsWith('gate')),
      ['gate_requested', 'gate_approved']);
    assert.equal(f.stepOf(run.id, 'probe').status, 'succeeded');
    assert.match(String((f.stepOf(run.id, 'probe').output as { stdout?: string }).stdout), /v\d+\./);
  } finally { await f.dispose(); }
});

test('a delegate job that spends its whole budget fails the step with the reason passed through', async (t) => {
  withEnv(t, { FAKE_OPENCODE_EXIT: '1' }); // every server start fails, the way a broken binary would
  const f = integrationFixture('wf-del-fail-');
  try {
    const definition = f.database.workflows.createDefinition('failing-del-flow', {
      steps: [{ key: 'review', kind: 'review', payload: { instruction: INSTRUCTION } }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
    assert.equal(await runUntil(f.database, f.runtime, run.id, { dueNow: true, guard: 40 }), 'failed');
    const delegateJob = f.delegateJobs()[0]!;
    assert.equal(delegateJob.state, 'failed');
    assert.equal(delegateJob.attempt_count, 3); // the job's own budget was spent, not the walk's
    const review = f.stepOf(run.id, 'review');
    assert.equal(review.status, 'failed');
    assert.match(review.error!, /opencode\.run: OpenCode 服务无法启动/);
    assert.equal(review.error!.length, delegateJob.error!.length); // the job's reason, verbatim
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'failed');
  } finally { await f.dispose(); }
});
