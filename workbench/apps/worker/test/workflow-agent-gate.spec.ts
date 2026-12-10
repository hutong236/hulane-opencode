import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import {
  AGENT_GATE_KIND, ROSTER_FILE_NAME, WorkbenchDatabase,
  type AgentRosterEntry, type GateVerificationReceipt, type JobRecord, type WorkflowStepRecord,
} from '@hulane/workbench-database';
import { WorkerRuntime } from '../src/runtime.ts';
import { createOpenCodeRunHandler } from '../src/opencode-run.ts';
import {
  createWorkflowAdvanceHandler, delegateJobKey, enqueueWorkflowAdvance, type WorkflowAdvanceOptions,
} from '../src/workflow-advance.ts';
import { WorkspaceManager } from '../src/workspace-manager.ts';

/**
 * The REQ-43 roster route of the agent step: the roster (config declaration) qualifies a named agent,
 * the authorization gate stands between a non-readonly profile and its delegation, and everything else —
 * the deterministic idempotency key, the settlement backfill, the timeout reaper — is the existing chain
 * unchanged. The unit layer runs the advance handler on a probe job; the integration layer drives the
 * queue with the fake-opencode stand-in serving the named agents through its configuration content.
 */

/** The program that stands in for `opencode`, as the adapter's own tests start it. */
const FAKE: readonly string[] = [
  process.execPath, fileURLToPath(new URL('../../../packages/opencode-adapter/test/fake-opencode.mjs', import.meta.url)),
];

const FAKE_HULANE = new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url).pathname;

const INSTRUCTION = '请只读浏览当前仓库并给出影响面清单，不要修改任何文件。';
const ANSWER = 'fake 回答：影响面分析完成，共三个模块。';
const noSignal = new AbortController().signal;

/** The configuration content a managed fake serves: one named agent with the given permission shape. */
const configContentOf = (permission: Record<string, unknown>): string => JSON.stringify({
  agent: { 'worker-a': { mode: 'primary', permission } },
});
const READONLY_PERMISSION = {
  '*': 'deny', read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask' }, glob: 'allow', list: 'allow',
} as const;
const EDITOR_PERMISSION = { ...READONLY_PERMISSION, edit: 'allow' };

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

const REceipt = (): GateVerificationReceipt => ({
  verified: true, event: 'approve_requirement', actor: 'bob', issue_number: 901,
  proof: 'HULANE_APPROVAL approve_requirement REQ-901 revision=1',
  source: 'hulane_mcp', summary: '核验通道回执（测试）',
});

interface GateFixture {
  dir: string;
  database: WorkbenchDatabase;
  cmdb: { id: string };
  itemId: string;
  root: string;
  callAdvance(runId: string, options?: WorkflowAdvanceOptions): ReturnType<ReturnType<typeof createWorkflowAdvanceHandler>>;
  stepOf(runId: string, key: string): WorkflowStepRecord;
  delegateJobs(): JobRecord[];
  writeRoster(entries: AgentRosterEntry[]): void;
  dispose(): void;
}

function fixture(prefix: string): GateFixture {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const root = join(dir, 'cmdb');
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(root) });
  const req = database.requirements.create({
    requirementKey: 'REQ-943',
    content: {
      title: '具名执行授权门', background: '', goal: '', scope: '', priority: 'high', risk: '高',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(req.id).at(-1)!.id;
  const itemId = 'f4f4f4f1-0000-4000-8000-000000000001';
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'req-43-agent-gate', '{}', ?, ?)
  `).run(itemId, cmdb.id, versionId, new Date().toISOString(), new Date().toISOString());
  const callAdvance = (runId: string, options: WorkflowAdvanceOptions = {}) =>
    createWorkflowAdvanceHandler(database, options)(probeJob(runId, cmdb.id), noSignal);
  return {
    dir, database, cmdb, itemId, root: realpathSync(root), callAdvance,
    stepOf: (runId, key) => database.workflows.step(runId, key),
    delegateJobs: () => database.jobs.list().filter(job => job.kind === 'opencode.run'),
    writeRoster: (entries) => writeFileSync(
      join(realpathSync(root), ROSTER_FILE_NAME), `${JSON.stringify({ entries }, null, 2)}\n`),
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

function probeJob(runId: string, projectId: string): JobRecord {
  const now = new Date().toISOString();
  return {
    id: 'probe-job', kind: 'workflow.advance', project_id: projectId, project_slug: 'cmdb',
    project_name: 'CMDB', opencode_session_id: null, workflow_run_id: runId, idempotency_key: 'probe-key-0043',
    state: 'running', max_attempts: 3, attempt_count: 1, payload: { runId }, result: null, error: null,
    next_run_at: null, lease_owner: 'probe-worker', lease_expires_at: null, cancellation_requested: false,
    created_at: now, updated_at: now,
  };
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

/** A gate fixture whose work item owns one ready workspace worktree (the non-readonly route's bound half). */
async function workspaceFixture(prefix: string, ticket: string) {
  const f = integrationFixture(prefix);
  process.env.FAKE_HULANE_SEED = `${ticket}:ready:1`;
  const manager = new WorkspaceManager(f.database, { hulaneCommand: [process.execPath, FAKE_HULANE] });
  const row = await manager.prepare({
    projectId: f.cmdb.id, workItemId: f.itemId, hulaneWorkItemId: ticket, actor: 'worker',
  });
  return {
    ...f, manager, workspace: { id: row.id, worktreePath: row.worktree_path as string, branch: row.branch as string },
    dispose: () => { delete process.env.FAKE_HULANE_SEED; f.dispose(); },
  };
}

const agentFlow = (f: GateFixture, name: string, payload: Record<string, unknown> = { agent: 'worker-a', instruction: INSTRUCTION }) => {
  const definition = f.database.workflows.createDefinition(name, {
    steps: [
      { key: 'agent-step', kind: 'agent', payload, timeoutMs: 90_000 },
      { key: 'after', kind: 'review', dependsOn: ['agent-step'] },
    ],
  }).definition;
  return f.database.workflows.createRun(definition.id, f.itemId);
};

// ------------------------------ 名册外:fail-closed ------------------------------

test('a named agent outside the roster fails closed: readable reason, no job, successors pending', async () => {
  const f = fixture('wf-gate-outside-');
  try {
    // No roster file at all: the qualification half of the chain refuses before anything is dispatched.
    const { run } = agentFlow(f, 'gate-outside');
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'failed');
    assert.equal((answer as { retry?: boolean }).retry, false);
    assert.match((answer as { error: string }).error, /worker-a/);
    const step = f.stepOf(run.id, 'agent-step');
    assert.equal(step.status, 'failed');
    assert.match(step.error!, /不在工作流执行名册内/);
    assert.equal(f.delegateJobs().length, 0, 'nothing was dispatched');
    assert.equal(f.stepOf(run.id, 'after').status, 'pending');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'failed');
    const approvals = f.database.workflows.listApprovals({ runId: run.id });
    assert.equal(approvals.total, 0, 'no gate was asked for an unregistered agent');

    // A roster that exists but does not register the name reads the same way.
    f.writeRoster([{ agent: 'someone-else', allowedTools: ['read'], worktreeRequired: false }]);
    const next = agentFlow(f, 'gate-outside-2');
    const nextAnswer = await f.callAdvance(next.run.id);
    assert.equal(nextAnswer.outcome, 'failed');
    assert.match(f.stepOf(next.run.id, 'agent-step').error!, /不在工作流执行名册内/);
    assert.equal(f.delegateJobs().length, 0);
  } finally { f.dispose(); }
});

test('a frozen agent payload with an illegal name fails closed without touching the roster', async () => {
  const f = fixture('wf-gate-badname-');
  try {
    // The schema refuses an illegal name at publish time; a run frozen by an older validator can still
    // carry one, and the engine's defensive re-check fails it closed before the roster is even consulted.
    f.writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false }]);
    const { run } = agentFlow(f, 'gate-badname');
    f.database.connection.prepare(`
      UPDATE workflow_steps SET payload_json = ? WHERE run_id = ? AND step_key = 'agent-step'
    `).run(JSON.stringify({ agent: 'x'.repeat(101), instruction: INSTRUCTION }), run.id);
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'failed');
    assert.match(f.stepOf(run.id, 'agent-step').error!, /具名 agent 不合法/);
    assert.equal(f.delegateJobs().length, 0);
  } finally { f.dispose(); }
});

// ------------------------------ 只读 profile:直通 ------------------------------

test('a read-only roster profile passes through under its own name: proof, settlement, zero gates',
  { timeout: 120_000 }, async (t) => {
  // The fake serves a worker-a whose effective permissions satisfy the read-only profile.
  withEnv(t, { OPENCODE_CONFIG_CONTENT: configContentOf(READONLY_PERMISSION), FAKE_OPENCODE_ANSWER: ANSWER });
  const f = integrationFixture('wf-gate-readonly-');
  try {
    f.writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false }]);
    const { run } = agentFlow(f, 'gate-readonly');
    enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
    assert.equal(await runUntil(f.database, f.runtime, run.id, { dueNow: true, guard: 40 }), 'succeeded');
    const delegateJob = f.delegateJobs()[0]!;
    assert.equal(delegateJob.idempotency_key, delegateJobKey(run.id, 'agent-step'));
    assert.equal(delegateJob.payload.agent, 'worker-a');
    assert.equal(delegateJob.payload.workspaceId, undefined, 'a read-only profile binds nothing');
    const step = f.stepOf(run.id, 'agent-step');
    assert.equal(step.status, 'succeeded');
    assert.equal((step.output as { agent?: string }).agent, 'worker-a', 'the settlement names the executor that ran');
    assert.equal(f.stepOf(run.id, 'after').status, 'succeeded');
    // No gate stood in the way: no approvals row, no authorization pause.
    assert.equal(f.database.workflows.listApprovals({ runId: run.id }).total, 0);
    // The attempt proved the named agent against its roster profile, then switched the session to it.
    const verified = f.database.executionEvents.eventsOfJob(delegateJob.id)
      .find(event => event.event_type === 'agent_verified');
    assert.ok(verified, 'the proof is on the job stream');
    const payload = verified!.payload as { agent?: string; proof?: string; profile?: { allowedTools?: string[] } };
    assert.equal(payload.agent, 'worker-a');
    assert.equal(payload.proof, 'roster');
    assert.deepEqual(payload.profile, { allowedTools: ['read', 'glob', 'list'], worktreeRequired: false });
  } finally { await f.dispose(); }
});

// ------------------------------ 非只读 profile:门禁 ------------------------------

test('a non-readonly profile without a ready worktree fails closed before any gate is asked', async () => {
  const f = fixture('wf-gate-nowt-');
  try {
    // Declared worktree-bound (and non-readonly besides), but the work item has no workspace mapping:
    // the radius bound refuses outright — a person is never asked to approve what could not run anyway.
    f.writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list', 'edit'], worktreeRequired: true }]);
    const { run } = agentFlow(f, 'gate-nowt');
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'failed');
    assert.equal((answer as { retry?: boolean }).retry, false);
    assert.match(f.stepOf(run.id, 'agent-step').error!, /要求绑定 ready 工作区/);
    assert.equal(f.delegateJobs().length, 0);
    assert.equal(f.database.workflows.listApprovals({ runId: run.id }).total, 0, 'no gate for an unrunnable step');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'failed');
  } finally { f.dispose(); }
});

test('a non-readonly profile suspends at its authorization gate: frozen scope, no dispatch', async () => {
  const f = await workspaceFixture('wf-gate-suspend-', 'REQ-943');
  try {
    f.writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list', 'edit'], worktreeRequired: true }]);
    const { run } = agentFlow(f, 'gate-suspend');
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'waiting_approval');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'waiting_approval');
    assert.equal(f.stepOf(run.id, 'agent-step').status, 'waiting_approval');
    assert.equal(f.delegateJobs().length, 0, 'the nail: no delegate job before the person approves');
    // The approvals row is the agent authorization gate, with the run's frozen scope beside it.
    const queue = f.database.workflows.listApprovals({ runId: run.id });
    assert.equal(queue.total, 1);
    const row = queue.approvals[0]!;
    assert.equal(row.gate_kind, AGENT_GATE_KIND);
    assert.equal(row.decision, 'requested');
    assert.equal(row.bound_frozen_sha256, f.database.workflows.findRun(run.id)!.frozen_sha256);
    // The audit freezes the agent identity and the roster profile for the evidence card.
    const requested = f.database.workflows.detail(run.id)!.events
      .find(row => row.event_type === 'gate_requested')!;
    const evidence = requested.payload as {
      approval?: string; agent?: string; allowedTools?: string[]; worktreeRequired?: boolean;
      readonly_profile?: boolean; gate?: string;
    };
    assert.equal(evidence.approval, row.id);
    assert.equal(evidence.agent, 'worker-a');
    assert.deepEqual(evidence.allowedTools, ['read', 'glob', 'list', 'edit']);
    assert.equal(evidence.worktreeRequired, true);
    assert.equal(evidence.readonly_profile, false);
    assert.equal(evidence.gate, AGENT_GATE_KIND);
  } finally { f.dispose(); }
});

test('the approval releases the step into delegation: execute, settle, backfill the named agent',
  { timeout: 180_000 }, async (t) => {
  withEnv(t, { OPENCODE_CONFIG_CONTENT: configContentOf(EDITOR_PERMISSION), FAKE_OPENCODE_ANSWER: ANSWER });
  const f = await workspaceFixture('wf-gate-approved-', 'REQ-943');
  try {
    f.writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list', 'edit'], worktreeRequired: true }]);
    const { run } = agentFlow(f, 'gate-approved');
    assert.equal((await f.callAdvance(run.id)).outcome, 'waiting_approval');
    // The controlled channel approves; the step resumes to running and the suspended advance carries on.
    f.database.workflows.decideGateApproval(run.id, 'agent-step', 'approved', REceipt(), { onApprove: 'resume' });
    assert.equal(f.stepOf(run.id, 'agent-step').status, 'running');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'running');
    enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
    assert.equal(await runUntil(f.database, f.runtime, run.id, { dueNow: true, guard: 60 }), 'succeeded');
    // The delegation rode the same deterministic key, carrying the agent and its verified worktree binding.
    const delegateJob = f.delegateJobs()[0]!;
    assert.equal(delegateJob.idempotency_key, delegateJobKey(run.id, 'agent-step'));
    assert.equal(delegateJob.payload.agent, 'worker-a');
    assert.equal(delegateJob.payload.workspaceId, f.workspace.id);
    assert.equal(delegateJob.state, 'succeeded');
    const step = f.stepOf(run.id, 'agent-step');
    assert.equal(step.status, 'succeeded');
    assert.equal((step.output as { agent?: string }).agent, 'worker-a');
    assert.equal(f.stepOf(run.id, 'after').status, 'succeeded');
    // The executor ran inside the approved worktree and proved the named agent there.
    const bound = f.database.executionEvents.eventsOfJob(delegateJob.id)
      .find(event => event.event_type === 'workspace_verified');
    assert.ok(bound, 'the worktree binding was verified before anything started');
    // The approvals row records the decision with its verified receipt.
    const row = f.database.workflows.listApprovals({ runId: run.id }).approvals[0]!;
    assert.equal(row.decision, 'approved');
    assert.equal(row.verified_by, 'bob');
  } finally { f.dispose(); }
});

test('a rejected agent gate fails the run closed: no dispatch ever, successors pending', async () => {
  const f = await workspaceFixture('wf-gate-rejected-', 'REQ-943');
  try {
    f.writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list', 'edit'], worktreeRequired: true }]);
    const { run } = agentFlow(f, 'gate-rejected');
    assert.equal((await f.callAdvance(run.id)).outcome, 'waiting_approval');
    assert.equal(f.delegateJobs().length, 0);
    f.database.workflows.decideGateApproval(run.id, 'agent-step', 'rejected', REceipt());
    const step = f.stepOf(run.id, 'agent-step');
    assert.equal(step.status, 'failed');
    assert.equal(step.error, '审批拒绝');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'failed');
    // A later advance does not resurrect the step: the rejection is terminal.
    const again = await f.callAdvance(run.id);
    assert.equal(again.outcome, 'succeeded', 'the failed run is settled, the advance has nothing to do');
    assert.equal(f.delegateJobs().length, 0);
  } finally { f.dispose(); }
});

test('an expired agent gate is harvested by the existing reaper: step and run fail closed', async () => {
  const f = await workspaceFixture('wf-gate-expired-', 'REQ-943');
  try {
    f.writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list', 'edit'], worktreeRequired: true }]);
    const { run } = agentFlow(f, 'gate-expired');
    assert.equal((await f.callAdvance(run.id)).outcome, 'waiting_approval');
    // Age the window past its harvest point, then reap.
    f.database.connection.prepare(`
      UPDATE approvals SET expires_at = ? WHERE run_id = ?
    `).run(new Date(Date.now() - 1_000).toISOString(), run.id);
    const harvested = f.database.workflows.reapExpiredApprovals();
    assert.equal(harvested.length, 1);
    assert.equal(harvested[0]!.reason, '审批超时');
    assert.equal(f.stepOf(run.id, 'agent-step').status, 'failed');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'failed');
    assert.equal(f.delegateJobs().length, 0);
  } finally { f.dispose(); }
});

test('the crash window between approval and delegation replays on the approvals row, not a second gate', async () => {
  const f = await workspaceFixture('wf-gate-crash-', 'REQ-943');
  try {
    f.writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list', 'edit'], worktreeRequired: true }]);
    const { run } = agentFlow(f, 'gate-crash');
    assert.equal((await f.callAdvance(run.id)).outcome, 'waiting_approval');
    // The person approves; then a crash eats the resumed advance (the suspended job never runs). The next
    // advance finds the step running with its approved approval row and delegates on the same key — it
    // never asks the person twice.
    f.database.workflows.decideGateApproval(run.id, 'agent-step', 'approved', REceipt(), { onApprove: 'resume' });
    const answer = await f.callAdvance(run.id);
    assert.equal(answer.outcome, 'succeeded');
    const delegateJob = f.delegateJobs()[0]!;
    assert.equal(delegateJob.idempotency_key, delegateJobKey(run.id, 'agent-step'));
    assert.equal(delegateJob.payload.agent, 'worker-a');
    assert.equal(delegateJob.payload.workspaceId, f.workspace.id);
    // A replayed advance neither duplicates the job nor re-opens a gate.
    const again = await f.callAdvance(run.id);
    assert.equal(again.outcome, 'succeeded');
    assert.equal(f.delegateJobs().length, 1);
    assert.equal(f.database.workflows.listApprovals({ runId: run.id }).total, 1);
    assert.equal(f.database.workflows.listApprovals({ runId: run.id }).approvals[0]!.decision, 'approved');
    assert.equal(f.database.workflows.detail(run.id)!.events.filter(row => row.event_type === 'gate_requested').length, 1);
  } finally { f.dispose(); }
});

test('a named agent whose live permissions drift beyond its roster profile fails closed with no prompt',
  { timeout: 120_000 }, async (t) => {
  // The roster declares worker-a read-only, but the fake's worker-a may edit: the per-attempt proof
  // refuses — no session, no prompt, the job spends its budget, the scan fails the step.
  withEnv(t, { OPENCODE_CONFIG_CONTENT: configContentOf(EDITOR_PERMISSION), FAKE_OPENCODE_ANSWER: ANSWER });
  const f = integrationFixture('wf-gate-drift-');
  try {
    f.writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false }]);
    const { run } = agentFlow(f, 'gate-drift');
    enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
    assert.equal(await runUntil(f.database, f.runtime, run.id, { dueNow: true, guard: 40 }), 'failed');
    const step = f.stepOf(run.id, 'agent-step');
    assert.equal(step.status, 'failed');
    assert.match(step.error!, /未通过名册证明/);
    assert.match(step.error!, /edit is not denied/);
    assert.equal(f.stepOf(run.id, 'after').status, 'pending');
    assert.equal(f.database.opencodeSessions.forProject(f.cmdb.id).length, 0, 'no session for an unproven agent');
    const jobEvents = f.database.executionEvents.eventsOfJob(f.delegateJobs()[0]!.id)
      .filter(event => event.source === 'opencode').map(event => event.event_type);
    assert.equal(jobEvents.includes('prompt_sent'), false, 'no prompt ever');
    assert.equal(jobEvents.includes('session_started'), false, 'no session ever');
    assert.equal(jobEvents.includes('agent_verified'), false, 'no proof passed');
    assert.equal(f.delegateJobs()[0]!.attempt_count, 3);
  } finally { await f.dispose(); }
});

test('a named agent removed from the roster between delegation and execution refuses the attempt', async () => {
  const f = await workspaceFixture('wf-gate-removed-', 'REQ-943');
  try {
    f.writeRoster([{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list', 'edit'], worktreeRequired: true }]);
    const { run } = agentFlow(f, 'gate-removed');
    assert.equal((await f.callAdvance(run.id)).outcome, 'waiting_approval');
    f.database.workflows.decideGateApproval(run.id, 'agent-step', 'approved', REceipt(), { onApprove: 'resume' });
    enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
    await f.runtime.turn();
    const delegateJob = f.delegateJobs()[0]!;
    assert.equal(delegateJob.state, 'pending', 'the delegation is queued');
    // The roster row vanishes before the executor claims the job: the fresh roster read refuses the
    // attempt — the declaration source is the only source, and it now says no. (The approvals row is
    // deleted here only to prove the executor's refusal does not lean on it.)
    f.database.connection.prepare('DELETE FROM approvals WHERE run_id = ?').run(run.id);
    rmSync(join(f.root, ROSTER_FILE_NAME));
    await runUntil(f.database, f.runtime, run.id, { dueNow: true, guard: 40 });
    assert.equal(f.delegateJobs()[0]!.state, 'failed');
    assert.match(f.database.jobs.find(delegateJob.id)!.error ?? '', /不在工作流执行名册内/);
    assert.equal(f.stepOf(run.id, 'agent-step').status, 'failed');
  } finally { f.dispose(); }
});

