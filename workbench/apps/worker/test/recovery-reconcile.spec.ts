import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  WorkbenchDatabase, RecoveryConflictError,
  type GateVerificationReceipt, type WorkflowStepRecord,
} from '@hulane/workbench-database';
import { WorkerRuntime } from '../src/runtime.ts';
import { createWorkflowAdvanceHandler, delegateJobKey, enqueueWorkflowAdvance } from '../src/workflow-advance.ts';
import {
  DEFAULT_EXTERNAL_TIMEOUT_MS, DEFAULT_RECOVERY_MAX_CANDIDATES, DEFAULT_RECOVERY_ROUND_INTERVAL_MS,
  classifyFlushResidue, createRecoveryReconcileHandler, defaultExternalFactReader, enqueueRecoveryRound,
  recoveryEnvOptions,
} from '../src/recovery.ts';

/**
 * The recovery channel of WB-019 driven the way the Worker drives it: `recovery.reconcile` rounds chained
 * through the job queue, real `workflow.advance` handlers walking the runs, and real crash windows made with
 * `stopHeartbeatsOnly()` + `turn()` — a dead process simply never heartbeats again. AC5's structural
 * guarantee rides the fake hulane's call ledger: the recovery code path can be proven to have made zero
 * creating calls. Every wait in this file is bounded — a turn budget and a wall-clock deadline cut each drive
 * loop, and every async test carries its own node:test timeout — so a recovery bug can fail a test but can
 * never hang it.
 */

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const RECEIPT: GateVerificationReceipt = {
  verified: true, event: 'approve_requirement', actor: 'bob', issue_number: 22,
  proof: 'HULANE_APPROVAL approve_requirement REQ-916 revision=1',
  source: 'hulane_mcp', summary: '核验通道回执（恢复测试）',
};

type RunCommand = () => Promise<{ exitCode: number; stdout: string; stderr: string }>;

interface Fixture {
  dir: string;
  dataDir: string;
  database: WorkbenchDatabase;
  peer(): WorkbenchDatabase;
  seedRun(steps: Array<{
    key: string; kind: string; payload?: Record<string, unknown>; dependsOn?: string[]; timeoutMs?: number;
  }>): { runId: string; itemId: string };
  advanceHandler(own: WorkbenchDatabase, options?: { runCommand?: RunCommand }): any;
  recoveryHandler(own: WorkbenchDatabase, options?: Parameters<typeof createRecoveryReconcileHandler>[1]): any;
  runtimeOf(workerId: string, own: WorkbenchDatabase): WorkerRuntime;
  drive(options: {
    runtimes: WorkerRuntime[]; until: () => boolean; maxTurns?: number; deadlineMs?: number; onSweep?: () => void;
  }): Promise<{ turns: number; deadlineHit: boolean; busy: number }>;
  dispose(): Promise<void>;
}

function fixture(prefix: string): Fixture {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const dataDir = join(dir, 'data');
  const database = new WorkbenchDatabase({ dataDirectory: dataDir, busyTimeoutMs: 15_000 });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-916',
    content: {
      title: '崩溃恢复', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const root = join(dir, 'repo-host');
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  let host: { id: string } | undefined;
  const ensureHost = (): { id: string } => host ??= database.projects.create({
    slug: 'host', name: 'HOST', repoRoot: realpathSync(root),
  });
  let itemCounter = 0;
  const seedRun: Fixture['seedRun'] = steps => {
    itemCounter += 1;
    ensureHost();
    const definition = database.workflows.createDefinition(`recovery-${itemCounter}`, { steps });
    const itemId = crypto.randomUUID();
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)
    `).run(itemId, ensureHost().id, versionId, `rec-${itemCounter}`, new Date().toISOString(), new Date().toISOString());
    const { run } = database.workflows.createRun(definition.definition.id, itemId);
    return { runId: run.id, itemId };
  };
  const drive: Fixture['drive'] = async ({ runtimes, until, maxTurns = 400, deadlineMs = 30_000, onSweep }) => {
    const started = Date.now();
    let turns = 0;
    let busy = 0;
    while (!until() && turns < maxTurns && Date.now() - started < deadlineMs) {
      turns += 1;
      try {
        await runtimes[(turns - 1) % runtimes.length]!.turn();
      } catch (error) {
        // A busy write lock is a retried beat, not a failure; every other error is a real one.
        if ((error as { code?: string }).code === 'SQLITE_BUSY') { busy += 1; } else { throw error; }
      }
      if (turns % runtimes.length === 0) { onSweep?.(); await sleep(3); }
    }
    return { turns, deadlineHit: Date.now() - started >= deadlineMs, busy };
  };
  return {
    dir, dataDir, database,
    peer: () => new WorkbenchDatabase({ dataDirectory: dataDir, busyTimeoutMs: 15_000 }),
    seedRun,
    advanceHandler: (own, options = {}) => createWorkflowAdvanceHandler(own, {
      runCommand: options.runCommand ?? (async () => ({ exitCode: 0, stdout: 'v0', stderr: '' })),
      delegates: {
        intake: async () => ({ outcome: 'succeeded', output: { answer: 'intake' } }),
        design: async () => ({ outcome: 'succeeded', output: { answer: 'design' } }),
        review: async () => ({ outcome: 'succeeded', output: { answer: 'review' } }),
      },
    }),
    recoveryHandler: (own, options = {}) => createRecoveryReconcileHandler(own, options),
    runtimeOf: (workerId, own) =>
      new WorkerRuntime({ workerId, pollIntervalMs: 20, database: own, leaseMs: 120_000 }),
    drive,
    dispose: async () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const stepOf = (database: WorkbenchDatabase, runId: string, key: string): WorkflowStepRecord =>
  database.workflows.stepsOf(runId).find(step => step.step_key === key)!;

test('the D3 knobs parse once and the first round is enqueued exactly once on a registered project', () => {
  const f = fixture('wb-recovery-w-env-');
  try {
    assert.deepEqual(recoveryEnvOptions({ WORKBENCH_RECOVERY_ROUND_MS: '250', WORKBENCH_RECOVERY_MAX_CANDIDATES: '3' }),
      { intervalMs: 250, maxCandidates: 3 });
    assert.throws(() => recoveryEnvOptions({ WORKBENCH_RECOVERY_ROUND_MS: '0' }), /positive/);
    assert.throws(() => recoveryEnvOptions({ WORKBENCH_RECOVERY_ROUND_MS: 'soon' }), /integer/);
    assert.throws(() => recoveryEnvOptions({ WORKBENCH_RECOVERY_MAX_CANDIDATES: '0' }), /at least 1/);
    assert.deepEqual(recoveryEnvOptions({}), {});
    assert.ok(DEFAULT_RECOVERY_ROUND_INTERVAL_MS > 0);
    assert.ok(DEFAULT_RECOVERY_MAX_CANDIDATES >= 1);
    assert.ok(DEFAULT_EXTERNAL_TIMEOUT_MS >= 1_000);

    // Without a registered project nothing hosts the round: null, and no job row was written.
    assert.equal(enqueueRecoveryRound(f.database, { intervalMs: 20 }), null);
    assert.equal(f.database.jobs.list().length, 0);

    // The fixture registers its host project on the first seeded run; a round then chains exactly once.
    f.seedRun([{ key: 'c', kind: 'code', payload: { command: 'x' } }]);
    const first = enqueueRecoveryRound(f.database, { intervalMs: 20, maxCandidates: 4 });
    assert.ok(first !== null && first.created);
    const round = f.database.jobs.find(first.jobId)!;
    assert.equal(round.kind, 'recovery.reconcile');
    assert.deepEqual(round.payload, { intervalMs: 20, maxCandidates: 4 });
    // A live round blocks a second submission: the chain never forks.
    assert.equal(enqueueRecoveryRound(f.database, { intervalMs: 20 }), null);
    assert.equal(f.database.jobs.list({ states: ['pending'] }).filter(job => job.kind === 'recovery.reconcile').length, 1);
  } finally { void f.dispose(); }
});

test('a crash before the command finishes: the wedged run is parked with one finding and the command never runs twice', { timeout: 120_000 }, async () => {
  const f = fixture('wb-recovery-w-crash-before-');
  let peer: WorkbenchDatabase | undefined;
  try {
    const { runId } = f.seedRun([
      { key: 'code', kind: 'code', payload: { command: 'node --version' }, timeoutMs: 5_000 },
      { key: 'after', kind: 'condition', dependsOn: ['code'], payload: { expression: 'true' } },
    ]);
    let commandRuns = 0;
    const hang: RunCommand = () => new Promise(() => {
      commandRuns += 1; // the remote tool never answers: the crash window opens here
    });

    // A one-second lease: the heartbeat dies with the "process", and the lease dies one second later.
    const crasher = new WorkerRuntime({ workerId: 'crasher', pollIntervalMs: 20, database: f.database, leaseMs: 1_000 });
    crasher.handle('workflow.advance', f.advanceHandler(f.database, { runCommand: hang }));
    peer = f.peer();
    const worker = f.runtimeOf('worker-b', peer);
    worker.handle('workflow.advance', f.advanceHandler(peer, { runCommand: hang }));
    worker.handle('recovery.reconcile', f.recoveryHandler(peer, { intervalMs: 20, externalTimeoutMs: 1_000 }));
    enqueueWorkflowAdvance(f.database, runId, f.database.projects.list()[0]!.id);
    enqueueRecoveryRound(peer, { intervalMs: 20 });

    // A real crash: the worker holding the hung command stops heartbeating (the runtime's test seam — a dead
    // process does exactly this) the moment it has claimed the advance; the lease dies one second later and
    // the peer's turns reclaim it. The queue's own recovery does that — ours never touches it. The hung turn
    // is deliberately not awaited: it never returns.
    void crasher.turn(); // claims the advance and hangs inside it
    crasher.stopHeartbeatsOnly();
    await sleep(1_400);

    // The peer holds this drive, but a turn that claims the still-hung advance never returns — a live
    // worker IS stuck on a hung tool call while the world moves on. Every turn is raced against a short
    // wall-clock slice (the D8 shape: bounded waits); the lingering turn keeps its heartbeat, exactly like a
    // real stuck worker, while later turns run the recovery rounds.
    const started = Date.now();
    let turns = 0;
    while (f.database.workflows.findRun(runId)!.status !== 'needs_attention' &&
        f.database.recovery.list({ status: 'open' }).length < 1 &&
        turns < 400 && Date.now() - started < 25_000) {
      turns += 1;
      await Promise.race([worker.turn(), sleep(60)]);
    }

    // The park: the run sits at needs_attention with exactly one open finding naming the crashed step.
    const finding = f.database.recovery.list({ status: 'open' }).at(0)!;
    assert.equal(finding.scope, 'workflow_step');
    assert.equal(finding.step_key, 'code');
    assert.equal(finding.classification, 'needs_attention');
    assert.equal(finding.run_id, runId);
    const parkEvents = f.database.workflows.eventsOf(runId)
      .filter(event => event.event_type === 'run_parked_for_recovery');
    assert.equal(parkEvents.length, 1);
    assert.equal((parkEvents[0]!.payload as { finding?: string }).finding, finding.id);
    // The reclaim the crash produced is the queue's work; the recovery rounds added no second reclaim.
    const reclaimAfterPark = (f.database.connection.prepare(
      "SELECT COUNT(*) AS n FROM job_attempts WHERE outcome = 'lease_expired'").get() as { n: number }).n;

    // The in-flight advance the crash left behind got the two-phase stop request: cancelled where it was not
    // claimed, a cancellation flag on the one a live (stuck) worker still holds.
    const wedged = f.database.jobs.list().filter(job => job.kind === 'workflow.advance' && job.workflow_run_id === runId);
    assert.ok(wedged.length >= 1);
    assert.ok(wedged.every(job => job.state === 'cancelled' || job.cancellation_requested === true),
      `every advance of the parked run was asked to stop: ${JSON.stringify(wedged.map(job => [job.state, job.cancellation_requested]))}`);

    // AC5 / 危险步骤不自动重跑: whatever the rounds do from here, the hung command ran exactly once.
    for (let extra = 0; extra < 20; extra += 1) await Promise.race([worker.turn(), sleep(40)]);
    assert.equal(commandRuns, 1, 'the dangerous command ran at most once across every recovery round');
    assert.equal(stepOf(f.database, runId, 'code').status, 'running',
      'the crashed step itself is untouched — only a person disposes of it');
    assert.equal(f.database.workflows.findRun(runId)!.status, 'needs_attention');
    const reclaimAfterRounds = (f.database.connection.prepare(
      "SELECT COUNT(*) AS n FROM job_attempts WHERE outcome = 'lease_expired'").get() as { n: number }).n;
    assert.equal(reclaimAfterRounds, reclaimAfterPark, 'the recovery channel never reclaims a lease');

    // The channel re-chains itself: a next round is pending, due in the future.
    const rounds = f.database.jobs.list().filter(job => job.kind === 'recovery.reconcile');
    assert.ok(rounds.some(job => job.state === 'pending' && job.next_run_at !== null &&
      Date.parse(job.next_run_at!) > Date.now() - 1_000), 'the next round is chained');

    // The parked run's advance is a no-op success replay: enqueue one, run it, nothing moves.
    const reaper = f.runtimeOf('reaper', f.database);
    reaper.handle('workflow.advance', f.advanceHandler(f.database, { runCommand: hang }));
    const { job } = enqueueWorkflowAdvance(f.database, runId, wedged[0]!.project_id);
    await reaper.turn();
    const settled = f.database.jobs.find(job.id)!;
    assert.equal(settled.state, 'succeeded');
    assert.match(JSON.stringify(settled.result), /needs_attention/);
    assert.equal(commandRuns, 1, 'the parked run advanced nothing');
    await reaper.stop();
  } finally {
    await peer?.close();
    await f.dispose();
  }
});

test('a crashed condition step replays deterministically from stored output; a recorded step replays its settlement; neither parks anything', { timeout: 90_000 }, async () => {
  const f = fixture('wb-recovery-w-deterministic-');
  try {
    const { runId } = f.seedRun([
      { key: 'intake', kind: 'intake', payload: { instruction: 'read-only analysis' } },
      { key: 'cond', kind: 'condition', dependsOn: ['intake'], payload: { skip_when: { step: 'intake', field: 'answer', equals: 'intake' } } },
      { key: 'pr', kind: 'pr_evidence', dependsOn: ['cond'], payload: { note: 'PR 与交付证据' } },
    ]);
    // The crash residue: intake succeeded, cond and pr stuck running (a crash mid-walk), the intake delegate
    // job already succeeded so the settle scan has nothing pending.
    f.database.connection.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
      .run(new Date().toISOString(), runId);
    f.database.connection.prepare(
      "UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = 'intake'")
      .run(new Date().toISOString(), runId);
    for (const key of ['cond', 'pr']) {
      f.database.connection.prepare(
        "UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = ?")
        .run(new Date().toISOString(), runId, key);
    }
    f.database.workflows.completeStep(runId, 'intake', { answer: 'intake' });

    const worker = f.runtimeOf('deterministic', f.database);
    worker.handle('workflow.advance', f.advanceHandler(f.database));
    worker.handle('recovery.reconcile', f.recoveryHandler(f.database, { intervalMs: 20 }));
    enqueueRecoveryRound(f.database, { intervalMs: 20 });

    const result = await f.drive({
      runtimes: [worker],
      until: () => f.database.workflows.findRun(runId)!.status === 'succeeded',
      maxTurns: 200,
      deadlineMs: 30_000,
    });
    assert.equal(result.deadlineHit, false);
    assert.equal(f.database.workflows.findRun(runId)!.status, 'succeeded');
    assert.equal(stepOf(f.database, runId, 'cond').status, 'skipped', 'the condition replayed to its skip');
    assert.equal(stepOf(f.database, runId, 'pr').status, 'succeeded', 'the recorded step replayed its settlement');
    assert.equal(f.database.recovery.list().length, 0, 'no findings: deterministic residues need no person');
    const replayEvents = f.database.workflows.eventsOf(runId)
      .filter(event => event.event_type === 'crash_replay_settled');
    assert.deepEqual(replayEvents.map(event => (event.payload as { step?: string }).step), ['cond', 'pr']);
    // No park, no audit gap: the run never carried a needs_attention moment.
    assert.equal(f.database.workflows.eventsOf(runId)
      .filter(event => event.event_type === 'run_parked_for_recovery').length, 0);
  } finally { void f.dispose(); }
});

test('a crashed gate replays its approval request; a waiting_approval run is never touched by the recovery channel', { timeout: 90_000 }, async () => {
  const f = fixture('wb-recovery-w-gate-');
  try {
    // Run A: a gate stuck running (crash between start and the approval request) — deterministic replay.
    const gateRun = f.seedRun([
      { key: 'gate', kind: 'gate', payload: { gate_kind: 'approval' } },
    ]);
    f.database.connection.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
      .run(new Date().toISOString(), gateRun.runId);
    f.database.connection.prepare(
      "UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = 'gate'")
      .run(new Date().toISOString(), gateRun.runId);
    // Run B: a gate genuinely waiting on its person — the boundary the channel must not cross.
    const waitingRun = f.seedRun([
      { key: 'gate', kind: 'gate', payload: { gate_kind: 'approval' } },
      { key: 'code', kind: 'code', dependsOn: ['gate'], payload: { command: 'node --version' } },
    ]);
    f.database.workflows.startStep(waitingRun.runId, 'gate');
    f.database.workflows.requestGateApproval(waitingRun.runId, 'gate');
    assert.equal(f.database.workflows.findRun(waitingRun.runId)!.status, 'waiting_approval');
    const waitingApproval = f.database.workflows.eventsOf(waitingRun.runId).at(-1)!.seq;

    const worker = f.runtimeOf('gate-worker', f.database);
    worker.handle('workflow.advance', f.advanceHandler(f.database));
    worker.handle('recovery.reconcile', f.recoveryHandler(f.database, { intervalMs: 20 }));
    enqueueRecoveryRound(f.database, { intervalMs: 20 });

    await f.drive({
      runtimes: [worker],
      until: () => f.database.workflows.step(gateRun.runId, 'gate').status === 'waiting_approval',
      maxTurns: 160,
      deadlineMs: 20_000,
    });
    // The crashed gate replayed its request; the run waits like any gate — no finding, no park.
    assert.equal(f.database.workflows.findRun(gateRun.runId)!.status, 'waiting_approval');
    assert.equal(f.database.recovery.list().length, 0);
    // The genuinely-waiting run is byte-for-byte where it was: same status, no new events, approval untouched.
    assert.equal(f.database.workflows.findRun(waitingRun.runId)!.status, 'waiting_approval');
    assert.equal(stepOf(f.database, waitingRun.runId, 'gate').status, 'waiting_approval');
    assert.equal(f.database.workflows.eventsOf(waitingRun.runId).at(-1)!.seq, waitingApproval,
      'the waiting run gained no recovery events');
    // The recovery channel enqueued nothing for the waiting run and stopped none of its machinery: no new
    // job rows reference it, and its approval row still stands requested for its person.
    assert.equal(f.database.jobs.list().filter(job => job.workflow_run_id === waitingRun.runId).length, 0);
    const approvals = f.database.connection.prepare(
      'SELECT decision FROM approvals WHERE run_id = ?').all(waitingRun.runId) as Array<{ decision: string }>;
    assert.deepEqual(approvals, [{ decision: 'requested' }]);
  } finally { void f.dispose(); }
});

test('delegate residues stay with the engine: the recovery channel opens no finding for them and the settle scan self-heals the missing job', { timeout: 90_000 }, async () => {
  const f = fixture('wb-recovery-w-delegate-');
  try {
    const { runId } = f.seedRun([
      { key: 'intake', kind: 'intake', payload: { instruction: 'read-only analysis' } },
    ]);
    // The crash between startStep and the delegation enqueue: the step runs, the delegate job is missing.
    f.database.connection.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
      .run(new Date().toISOString(), runId);
    f.database.connection.prepare(
      "UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = 'intake'")
      .run(new Date().toISOString(), runId);

    const worker = f.runtimeOf('delegate-worker', f.database);
    worker.handle('workflow.advance', f.advanceHandler(f.database));
    worker.handle('opencode.run', async () => ({ outcome: 'succeeded', result: { answer: 'intake-answer' } }));
    worker.handle('recovery.reconcile', f.recoveryHandler(f.database, { intervalMs: 20 }));
    enqueueRecoveryRound(f.database, { intervalMs: 20 });
    enqueueWorkflowAdvance(f.database, runId, f.database.projects.list()[0]!.id);

    const result = await f.drive({
      runtimes: [worker],
      until: () => f.database.workflows.findRun(runId)!.status === 'succeeded' &&
        f.database.jobs.byIdempotencyKey(delegateJobKey(runId, 'intake'))?.state === 'succeeded',
      maxTurns: 200,
      deadlineMs: 30_000,
    });
    assert.equal(result.deadlineHit, false);
    // The engine's settle scan self-healed the missing delegation on the deterministic key; the run walked on.
    const delegateJob = f.database.jobs.byIdempotencyKey(delegateJobKey(runId, 'intake'))!;
    assert.equal(delegateJob.state, 'succeeded');
    assert.equal(f.database.workflows.findRun(runId)!.status, 'succeeded');
    // The recovery channel stayed out: no finding for the delegate residue, no replay event of ours.
    assert.equal(f.database.recovery.list({ scope: 'workflow_step' }).length, 0);
    assert.equal(f.database.workflows.eventsOf(runId)
      .filter(event => event.event_type === 'crash_replay_settled').length, 0);
  } finally { void f.dispose(); }
});

test('an external source that never answers leaves the finding open with the timeout on record and the target untouched', { timeout: 90_000 }, async () => {
  const f = fixture('wb-recovery-w-remote-hang-');
  try {
    const { runId, itemId } = f.seedRun([
      { key: 'test', kind: 'test', payload: { command: 'node --version' } },
    ]);
    f.database.connection.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
      .run(new Date().toISOString(), runId);
    f.database.connection.prepare(
      "UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = 'test'")
      .run(new Date().toISOString(), runId);
    // The run's work item carries a workspace naming a Hulane ticket — the external handle the round would
    // read through (and the bound it must survive when the source never answers).
    f.database.connection.prepare(`
      INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root, state, created_at, updated_at)
      VALUES (?, ?, ?, 'REQ-916', ?, 'preparing', ?, ?)
    `).run(crypto.randomUUID(), f.database.projects.list()[0]!.id, itemId,
      f.database.projects.list()[0]!.repo_root, new Date().toISOString(), new Date().toISOString());

    const worker = f.runtimeOf('hang-worker', f.database);
    worker.handle('workflow.advance', f.advanceHandler(f.database));
    // The remote read hangs forever (the fake hulane's FAKE_HULANE_HANG_TOOL injection, mirrored here) —
    // the round must stay bounded and must not fabricate facts.
    worker.handle('recovery.reconcile', f.recoveryHandler(f.database, {
      intervalMs: 20, externalTimeoutMs: 150,
      readExternalFacts: async () => new Promise(() => undefined),
    }));
    enqueueRecoveryRound(f.database, { intervalMs: 20 });

    const result = await f.drive({
      runtimes: [worker],
      until: () => f.database.recovery.list({ status: 'open' }).length === 1,
      maxTurns: 160,
      deadlineMs: 20_000,
    });
    assert.equal(result.deadlineHit, false, `the bounded round finished: ${JSON.stringify(result)}`);
    const finding = f.database.recovery.list({ status: 'open' }).at(0)!;
    assert.equal(finding.finding.external, null, 'nothing was faked into facts');
    assert.deepEqual(finding.finding.history.map(entry => entry.action),
      ['finding_opened', 'external_timeout']);
    assert.equal(finding.finding.history.at(-1)!.detail.within_ms, 150);
    // The target state is exactly what the crash left: running step, running run, no settlement.
    assert.equal(f.database.workflows.findRun(runId)!.status, 'needs_attention', 'the run parked on the danger');
    assert.equal(stepOf(f.database, runId, 'test').status, 'running');
    assert.equal(stepOf(f.database, runId, 'test').output, null);
    assert.equal(stepOf(f.database, runId, 'test').finished_at, null);
  } finally { void f.dispose(); }
});

test('AC5 structural: a full recovery round over live targets makes zero creating calls — the fake hulane ledger counts them', { timeout: 120_000 }, async () => {
  const f = fixture('wb-recovery-w-ac5-');
  const previousRoundMs = process.env.WORKBENCH_RECOVERY_ROUND_MS;
  const previousSeed = process.env.FAKE_HULANE_SEED;
  const previousLog = process.env.FAKE_HULANE_CALL_LOG;
  try {
    const { runId } = f.seedRun([
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
    ]);
    f.database.connection.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
      .run(new Date().toISOString(), runId);
    f.database.connection.prepare(
      "UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = 'code'")
      .run(new Date().toISOString(), runId);
    // A preparing workspace row naming a real (seeded) Hulane ticket — the default reader's external target.
    const itemId = (f.database.connection.prepare(
      'SELECT id FROM work_items ORDER BY rowid DESC LIMIT 1').get() as { id: string }).id;
    const workspaceId = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root, state, created_at, updated_at)
      VALUES (?, ?, ?, 'REQ-916', ?, 'preparing', ?, ?)
    `).run(workspaceId, f.database.projects.list()[0]!.id, itemId, f.database.projects.list()[0]!.repo_root,
      new Date().toISOString(), new Date().toISOString());

    const callLog = join(f.dir, 'hulane-calls.jsonl');
    process.env.FAKE_HULANE_SEED = 'REQ-916:ready:1';
    process.env.FAKE_HULANE_CALL_LOG = callLog;
    const fakeHulane = join(realpathSync(tmpdir()), 'fake-hulane-under-test.mjs');
    writeFileSync(fakeHulane, readFileSync(
      new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url)));
    const hulaneCommand = [process.execPath, fakeHulane];

    const worker = f.runtimeOf('ac5-worker', f.database);
    worker.handle('workflow.advance', f.advanceHandler(f.database));
    worker.handle('recovery.reconcile', f.recoveryHandler(f.database, {
      intervalMs: 20, externalTimeoutMs: 5_000,
      readExternalFacts: defaultExternalFactReader(f.database, hulaneCommand),
    }));
    enqueueRecoveryRound(f.database, { intervalMs: 20 });

    await f.drive({
      runtimes: [worker],
      until: () => f.database.recovery.list({ status: 'open' }).length === 2,
      maxTurns: 160,
      deadlineMs: 30_000,
    });
    const findings = f.database.recovery.list({ status: 'open' });
    assert.equal(findings.length, 2);
    const stepFinding = findings.find(entry => entry.scope === 'workflow_step')!;
    const workspaceFinding = findings.find(entry => entry.scope === 'workspace')!;
    // The external facts came from hulane_status only — the seeded ticket's real answer.
    assert.equal((stepFinding.finding.external as { item?: { status?: string } }).item?.status, 'ready');
    assert.deepEqual(stepFinding.finding.readonly_tools, ['hulane_status']);
    assert.deepEqual(workspaceFinding.finding.readonly_tools, ['hulane_status']);
    // The ledger: only the read-only tool was ever called. No flush, no worktree_create, no open, no
    // transition — "no duplicated Issue/worktree" is structural, counted, not promised.
    const ledger = readFileSync(callLog, 'utf8').trim().split('\n')
      .map(line => (JSON.parse(line) as { tool: string }).tool);
    assert.ok(ledger.length >= 2, `the ledger saw the reads: ${JSON.stringify(ledger)}`);
    assert.ok(ledger.every(tool => tool === 'hulane_status'),
      `every recovery call was read-only: ${JSON.stringify(ledger)}`);
    // The workspace row itself: untouched (D1 — no auto repair), still preparing for its person.
    const workspaceRow = f.database.connection.prepare(
      'SELECT state FROM work_item_workspaces WHERE id = ?').get(workspaceId) as { state: string };
    assert.equal(workspaceRow.state, 'preparing');
    void runId;
  } finally {
    for (const [key, value] of [['WORKBENCH_RECOVERY_ROUND_MS', previousRoundMs],
      ['FAKE_HULANE_SEED', previousSeed], ['FAKE_HULANE_CALL_LOG', previousLog]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await f.dispose();
  }
});

test('two runtimes sharing one database: the recovery chain is picked up, one finding lands, and no double park happens', { timeout: 120_000 }, async () => {
  const f = fixture('wb-recovery-w-dual-');
  let peer: WorkbenchDatabase | undefined;
  try {
    const { runId } = f.seedRun([
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
    ]);
    f.database.connection.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
      .run(new Date().toISOString(), runId);
    f.database.connection.prepare(
      "UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = 'code'")
      .run(new Date().toISOString(), runId);

    peer = f.peer();
    const runtimes = [f.runtimeOf('rec-a', f.database), f.runtimeOf('rec-b', peer)];
    for (const [index, runtime] of runtimes.entries()) {
      const own = index === 0 ? f.database : peer!;
      runtime.handle('recovery.reconcile', f.recoveryHandler(own, { intervalMs: 20 }));
    }
    enqueueRecoveryRound(f.database, { intervalMs: 20 });

    const result = await f.drive({
      runtimes,
      until: () => f.database.workflows.findRun(runId)!.status === 'needs_attention',
      maxTurns: 200,
      deadlineMs: 30_000,
    });
    assert.equal(result.deadlineHit, false);
    // Exactly one finding, one park — the one-open rule and the park guard held across the two connections.
    const findings = f.database.recovery.list();
    assert.equal(findings.length, 1);
    assert.equal(f.database.workflows.eventsOf(runId)
      .filter(event => event.event_type === 'run_parked_for_recovery').length, 1);
  } finally {
    await peer?.close();
    await f.dispose();
  }
});

test('a needs_attention job gets its finding; the human retry re-queues exactly that job and nothing else moves', { timeout: 90_000 }, async () => {
  const f = fixture('wb-recovery-w-job-');
  try {
    f.seedRun([{ key: 'c', kind: 'code', payload: { command: 'x' } }]); // hosts the project
    const jobId = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, attempt_count, error, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-recovery-job-1', 'needs_attention', 3, 'worker died mid-session', ?, ?)
    `).run(jobId, f.database.projects.list()[0]!.id, new Date().toISOString(), new Date().toISOString());

    const worker = f.runtimeOf('job-worker', f.database);
    worker.handle('opencode.run', async () => ({ outcome: 'succeeded', result: { answer: 'retry-ok' } }));
    worker.handle('recovery.reconcile', f.recoveryHandler(f.database, { intervalMs: 20 }));
    enqueueRecoveryRound(f.database, { intervalMs: 20 });
    await f.drive({
      runtimes: [worker],
      until: () => f.database.recovery.list({ status: 'open', scope: 'job' }).length === 1,
      maxTurns: 120,
      deadlineMs: 15_000,
    });
    const finding = f.database.recovery.list({ status: 'open', scope: 'job' }).at(0)!;
    assert.equal(finding.job_id, jobId);
    assert.equal((finding.finding.local as { attempt_count?: number }).attempt_count, 3);
    // The human retry, CAS-guarded: a stale revision conflicts, the good one re-queues the job.
    assert.throws(() => f.database.recovery.resolve(finding.id, {
      resolution: 'retried', actor: 'alice', expectedRevision: 99,
    }), RecoveryConflictError);
    const resolved = f.database.recovery.resolve(finding.id, {
      resolution: 'retried', actor: 'alice', expectedRevision: finding.revision, detail: { note: '人工确认重试' },
    });
    assert.equal(resolved.replayed, false);
    const requeued = f.database.recovery.requeueJob(jobId, 'alice', '人工确认重试');
    assert.deepEqual(requeued, { id: jobId, state: 'pending' });
    // The scan no longer sees it; the retried job goes back through the queue and succeeds this time.
    await f.drive({
      runtimes: [worker],
      until: () => (f.database.jobs.find(jobId)?.state ?? '') === 'succeeded',
      maxTurns: 40, deadlineMs: 8_000,
    });
    assert.equal(f.database.recovery.list().filter(entry => entry.status === 'open').length, 0);
    assert.equal((f.database.jobs.find(jobId)!.state), 'succeeded');
  } finally { void f.dispose(); }
});

test('AC6: after a full crash-recovery-human flow the other owners\' states are exactly what they would have been without the channel', { timeout: 120_000 }, async () => {
  const f = fixture('wb-recovery-w-ac6-');
  let peer: WorkbenchDatabase | undefined;
  try {
    // The crashed code step (the danger the channel parks).
    const { runId, itemId } = f.seedRun([
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
      { key: 'test', kind: 'test', dependsOn: ['code'], payload: { command: 'node --version' } },
    ]);
    f.database.connection.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
      .run(new Date().toISOString(), runId);
    f.database.connection.prepare(
      "UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = 'code'")
      .run(new Date().toISOString(), runId);
    // A scheduler task bound to this run — settleRunning is the scheduler's own round business.
    const taskId = crypto.randomUUID();
    const project = f.database.projects.list()[0]!;
    f.database.connection.prepare(`
      INSERT INTO scheduler_tasks(
        id, work_item_id, project_id, requirement_version_id,
        dag_snapshot_json, dag_snapshot_sha256, workflow_run_id, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, '{"edges":[]}', ?, ?, 'running', ?, ?)
    `).run(taskId, itemId, project.id,
      (f.database.connection.prepare(
        'SELECT requirement_version_id FROM work_items WHERE id = ?').get(itemId) as
        { requirement_version_id: string }).requirement_version_id,
      'd'.repeat(64), runId, new Date().toISOString(), new Date().toISOString());

    peer = f.peer();
    const worker = f.runtimeOf('ac6-worker', peer);
    worker.handle('workflow.advance', f.advanceHandler(peer));
    worker.handle('recovery.reconcile', f.recoveryHandler(peer, { intervalMs: 20 }));
    enqueueRecoveryRound(peer, { intervalMs: 20 });

    await f.drive({
      runtimes: [worker],
      until: () => f.database.workflows.findRun(runId)!.status === 'needs_attention',
      maxTurns: 160,
      deadlineMs: 20_000,
    });
    const finding = f.database.recovery.list({ status: 'open' }).at(0)!;

    // The human skips the crashed step: the finding closes, the run resumes, the DAG walks on — by the next
    // sanctioned advance, which the API-side disposition would enqueue (mirrored here).
    f.database.recovery.resolve(finding.id, {
      resolution: 'skipped', actor: 'alice', expectedRevision: finding.revision, detail: { note: '跳过崩溃残留' },
    });
    f.database.workflows.skipStep(runId, 'code', '恢复处置：人工跳过崩溃残留步骤');
    f.database.workflows.resumeRunAfterRecovery(runId, 'alice');
    enqueueWorkflowAdvance(f.database, runId, project.id);

    await f.drive({
      runtimes: [worker],
      until: () => f.database.workflows.findRun(runId)!.status === 'succeeded' &&
        stepOf(f.database, runId, 'test').status === 'succeeded',
      maxTurns: 200,
      deadlineMs: 30_000,
    });
    assert.equal(f.database.workflows.findRun(runId)!.status, 'succeeded');
    assert.equal(stepOf(f.database, runId, 'code').status, 'skipped');
    assert.equal(stepOf(f.database, runId, 'test').status, 'succeeded');
    assert.equal(stepOf(f.database, runId, 'test').output!.exitCode, 0);

    // AC6 boundary ledger, item by item:
    // (1) lease reclaim: only the crash's own reclaim exists (the channel never reclaims) — nothing to count
    //     here beyond the queue's, asserted by the shape of the attempts table.
    const reclaimCount = (f.database.connection.prepare(
      "SELECT COUNT(*) AS n FROM job_attempts WHERE outcome = 'lease_expired'").get() as { n: number }).n;
    assert.equal(reclaimCount, 0, 'no lease ever died in this scenario; the channel did not invent one');
    // (2) delegate settlement: no delegate job was ever enqueued behind the recovery channel's back.
    assert.equal(f.database.jobs.list().filter(job => job.kind === 'opencode.run').length, 0);
    // (3) settleRunning: the scheduler task is still running — the scheduler's own round owns it, and the
    //     channel never wrote a scheduler row.
    const taskRow = f.database.connection.prepare(
      'SELECT state, settled_at FROM scheduler_tasks WHERE id = ?').get(taskId) as
      { state: string; settled_at: string | null };
    assert.deepEqual(taskRow, { state: 'running', settled_at: null });
    // (4) waiting_approval: nothing in this scenario ever was, and nothing became one behind our back.
    assert.equal((f.database.connection.prepare(
      'SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n, 0);
    // (5) work_items.status: still queued — the channel never writes it.
    assert.equal((f.database.connection.prepare(
      'SELECT status FROM work_items WHERE id = ?').get(itemId) as { status: string }).status, 'queued');
    // The finding's own record: resolved with the person's name and the reason on file.
    const closed = f.database.recovery.find(finding.id)!;
    assert.deepEqual([closed.status, closed.resolution], ['resolved', 'skipped']);
    assert.ok(closed.finding.history.some(entry =>
      entry.action === 'resolved' && entry.actor === 'alice' && entry.detail.note === '跳过崩溃残留'));
  } finally {
    await peer?.close();
    await f.dispose();
  }
});

test('two racing dispositions on one revision: exactly one lands, the other gets the conflict', { timeout: 30_000 }, async () => {
  const f = fixture('wb-recovery-w-cas-race-');
  try {
    f.seedRun([{ key: 'c', kind: 'code', payload: { command: 'x' } }]);
    const jobId = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-cas-race-job-1', 'needs_attention', ?, ?)
    `).run(jobId, f.database.projects.list()[0]!.id, new Date().toISOString(), new Date().toISOString());
    const { operation } = f.database.recovery.createFinding({
      projectId: f.database.projects.list()[0]!.id, scope: 'job', jobId,
      local: { kind: 'opencode.run' }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    // Two clients read revision 1 and both act; only the first CAS wins.
    const first = f.database.recovery.resolve(operation.id, {
      resolution: 'retried', actor: 'alice', expectedRevision: 1,
    });
    assert.equal(first.replayed, false);
    assert.throws(() => f.database.recovery.resolve(operation.id, {
      resolution: 'skipped', actor: 'bob', expectedRevision: 1,
    }), RecoveryConflictError);
    assert.deepEqual(
      [f.database.recovery.find(operation.id)!.resolution, f.database.recovery.find(operation.id)!.revision],
      ['retried', 2]);
    // And the job was re-queued exactly once.
    const requeued = f.database.recovery.requeueJob(jobId, 'alice', '第一条处置生效后的重试');
    assert.deepEqual(requeued, { id: jobId, state: 'pending' });
    assert.throws(() => f.database.recovery.requeueJob(jobId, 'bob', '第二条处置也试图重试'), RecoveryConflictError);
  } finally { void f.dispose(); }
});

test('classifyFlushResidue reads only the frozen facts and the one status answer: repair, conflict, needs_attention, or the ordinary offline window', () => {
  const local = {
    hulaneWorkItemId: 'REQ-916', externalStatus: 'waiting_approval', externalRevision: 1, versionTitle: '崩溃恢复',
  };
  const flushed = { id: 'REQ-916', issue_pending: false, issue_number: 55,
    github_issue_url: 'https://github.com/example/repo/issues/55', title: '崩溃恢复',
    status: 'waiting_approval', revision: 2 };
  assert.equal(classifyFlushResidue(local, flushed).action, 'repair');
  // The remote flush never happened: the ordinary offline window, not a residue — the channel moves on.
  assert.equal(classifyFlushResidue(local, { id: 'REQ-916', issue_pending: true }).action, 'pending_online');
  // The external state moved beyond the flush's own +1: a person resolves it.
  assert.equal(classifyFlushResidue(local, { ...flushed, status: 'review', revision: 5 }).action, 'conflict');
  assert.equal(classifyFlushResidue(local, { ...flushed, revision: 3 }).action, 'conflict');
  // Identity or shape unprovable: a person, never a guess (D1).
  assert.equal(classifyFlushResidue(local, { ...flushed, id: 'BUG-7' }).action, 'needs_attention');
  assert.equal(classifyFlushResidue(local, { ...flushed, title: '别的工单' }).action, 'needs_attention');
  assert.equal(classifyFlushResidue(local, { id: 'REQ-916', issue_pending: false }).action, 'needs_attention');
  assert.equal(classifyFlushResidue(local, { ...flushed, github_issue_url: 'http://example.com/i/55' }).action,
    'needs_attention');
  assert.equal(classifyFlushResidue(local, { ...flushed, status: 42, revision: null }).action, 'needs_attention');
});

/** The AC3 residue: one linked ticket whose flush record the crash lost (mirror at revision 1, issue_pending). */
function seedStuckLink(f: Fixture): { linkId: string } {
  const version = f.database.connection.prepare(`
    SELECT requirement_id, id, json_extract(content_json, '$.title') AS title
    FROM requirement_versions ORDER BY rowid DESC LIMIT 1
  `).get() as { requirement_id: string; id: string; title: string };
  const { link } = f.database.workItems.link(version.requirement_id, version.id,
    f.database.projects.list()[0]!.id, {
      hulaneWorkItemId: 'REQ-916', idempotencyKey: 'k-flush-lost-0001',
      issuePending: true, externalStatus: 'waiting_approval', externalRevision: 1, actor: 'alice',
    });
  return { linkId: link.item.id };
}

/** Points the default reader at a seeded fake hulane with its call ledger on (env restored by the caller). */
function spawnFakeHulane(seed: string, callLog: string): readonly string[] {
  process.env.FAKE_HULANE_SEED = seed;
  process.env.FAKE_HULANE_CALL_LOG = callLog;
  const fakeHulane = join(realpathSync(tmpdir()), 'fake-hulane-under-test.mjs');
  writeFileSync(fakeHulane, readFileSync(
    new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url)));
  return [process.execPath, fakeHulane];
}

const restoreFakeEnv = (previousSeed?: string, previousLog?: string): void => {
  for (const [key, value] of [['FAKE_HULANE_SEED', previousSeed],
    ['FAKE_HULANE_CALL_LOG', previousLog]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
};

const ledgerOf = (callLog: string): string[] => readFileSync(callLog, 'utf8').trim().split('\n')
  .map(line => (JSON.parse(line) as { tool: string }).tool);

test('AC3: a flush whose local record was lost is repaired from one read-only status proof — the ledger shows zero creating calls', { timeout: 120_000 }, async () => {
  const f = fixture('wb-recovery-w-flush-fix-');
  const previousSeed = process.env.FAKE_HULANE_SEED;
  const previousLog = process.env.FAKE_HULANE_CALL_LOG;
  try {
    f.seedRun([{ key: 'c', kind: 'code', payload: { command: 'x' } }]); // registers the host project
    const { linkId } = seedStuckLink(f);
    // The crash window, frozen: the remote flush succeeded (the seeded item holds the bound Issue, revision 2),
    // the local recordFlush never landed — the mirror above is exactly what the crash left behind.
    const callLog = join(f.dir, 'hulane-calls.jsonl');
    const hulaneCommand = spawnFakeHulane('REQ-916:waiting_approval:2:崩溃恢复', callLog);

    const worker = f.runtimeOf('flush-worker', f.database);
    worker.handle('recovery.reconcile', f.recoveryHandler(f.database, {
      intervalMs: 20, externalTimeoutMs: 5_000,
      readExternalFacts: defaultExternalFactReader(f.database, hulaneCommand),
    }));
    enqueueRecoveryRound(f.database, { intervalMs: 20 });

    const result = await f.drive({
      runtimes: [worker],
      until: () => f.database.workItems.find(linkId)!.item.status === 'synced',
      maxTurns: 160,
      deadlineMs: 20_000,
    });
    assert.equal(result.deadlineHit, false, `the bounded round finished: ${JSON.stringify(result)}`);
    // The mirror caught up with the remote truth — repaired, never re-created.
    const repaired = f.database.workItems.find(linkId)!;
    assert.equal(repaired.item.status, 'synced');
    assert.equal(repaired.ref!.issue_pending, false);
    assert.equal(repaired.ref!.github_issue_number, 55);
    assert.equal(repaired.ref!.github_issue_url, 'https://github.com/example/repo/issues/55');
    assert.equal(repaired.ref!.external_revision, 2);
    assert.equal(repaired.ref!.external_status, 'waiting_approval');
    // The repair opened no finding: a deterministic mirror replay needs no person.
    assert.equal(f.database.recovery.list().length, 0);
    // The audit: the same-transaction flush_synced event names the recovery actor.
    const events = f.database.workItems.eventsOf(linkId);
    assert.equal(events.at(-1)!.action, 'flush_synced');
    assert.equal((events.at(-1)!.detail as { recovered_by?: string }).recovered_by, 'recovery-reconcile');
    // The ledger: only the read-only tool was ever called — zero creating calls on the new path too.
    const ledger = ledgerOf(callLog);
    assert.ok(ledger.length >= 1, `the ledger saw the read: ${JSON.stringify(ledger)}`);
    assert.ok(ledger.every(tool => tool === 'hulane_status'),
      `every recovery call was read-only: ${JSON.stringify(ledger)}`);
    // The repairing round's result names the recovered link.
    for (let extra = 0; extra < 6; extra += 1) await Promise.race([worker.turn(), sleep(20)]);
    const rounds = f.database.jobs.list({ states: ['succeeded'] })
      .filter(job => job.kind === 'recovery.reconcile');
    assert.ok(rounds.some(job =>
      (JSON.stringify(job.result).match(/"recovered":\[\{"work_item_id"/) !== null)),
      'the repairing round reported the recovered link');
  } finally {
    restoreFakeEnv(previousSeed, previousLog);
    await f.dispose();
  }
});

test('AC3: an external state that moved beyond the flush turns the mirror conflict — the finding stays open for a person', { timeout: 120_000 }, async () => {
  const f = fixture('wb-recovery-w-flush-drift-');
  const previousSeed = process.env.FAKE_HULANE_SEED;
  const previousLog = process.env.FAKE_HULANE_CALL_LOG;
  try {
    f.seedRun([{ key: 'c', kind: 'code', payload: { command: 'x' } }]);
    const { linkId } = seedStuckLink(f);
    // The flush landed, but the ticket moved on remotely afterwards (status review, revision 5): the frozen
    // mirror facts no longer pin the flush alone — the verify path's conflict, not a repair.
    const callLog = join(f.dir, 'hulane-calls.jsonl');
    const hulaneCommand = spawnFakeHulane('REQ-916:review:5:崩溃恢复', callLog);

    const worker = f.runtimeOf('drift-worker', f.database);
    worker.handle('recovery.reconcile', f.recoveryHandler(f.database, {
      intervalMs: 20, externalTimeoutMs: 5_000,
      readExternalFacts: defaultExternalFactReader(f.database, hulaneCommand),
    }));
    enqueueRecoveryRound(f.database, { intervalMs: 20 });

    const result = await f.drive({
      runtimes: [worker],
      until: () => f.database.workItems.find(linkId)!.item.status === 'conflict' &&
        f.database.recovery.list({ status: 'open', scope: 'work_item_link' }).length === 1,
      maxTurns: 160,
      deadlineMs: 20_000,
    });
    assert.equal(result.deadlineHit, false, `the bounded round finished: ${JSON.stringify(result)}`);
    // The conflict is recorded on the mirror by the existing verify semantics — never silently repaired.
    const conflicted = f.database.workItems.find(linkId)!;
    assert.equal(conflicted.item.status, 'conflict');
    assert.equal(conflicted.ref!.issue_pending, false);
    assert.equal(conflicted.ref!.external_revision, 5);
    assert.equal(conflicted.ref!.github_issue_number, null, 'the conflict path writes no issue number');
    // The finding stays open with the real external facts on record, waiting for its person.
    const finding = f.database.recovery.list({ status: 'open', scope: 'work_item_link' }).at(0)!;
    assert.equal(finding.classification, 'needs_attention');
    assert.equal(finding.work_item_link_id, linkId);
    const externalItem = (finding.finding.external as { item?: { status?: string; revision?: number } }).item;
    assert.equal(externalItem?.status, 'review');
    assert.equal(externalItem?.revision, 5);
    assert.deepEqual(finding.finding.readonly_tools, ['hulane_status']);
    assert.ok(ledgerOf(callLog).every(tool => tool === 'hulane_status'));
  } finally {
    restoreFakeEnv(previousSeed, previousLog);
    await f.dispose();
  }
});

test('AC3: a status read that never answers leaves the stuck link untouched with the timeout on record', { timeout: 90_000 }, async () => {
  const f = fixture('wb-recovery-w-flush-hang-');
  try {
    f.seedRun([{ key: 'c', kind: 'code', payload: { command: 'x' } }]);
    const { linkId } = seedStuckLink(f);
    const worker = f.runtimeOf('flush-hang-worker', f.database);
    worker.handle('recovery.reconcile', f.recoveryHandler(f.database, {
      intervalMs: 20, externalTimeoutMs: 150,
      readExternalFacts: async () => new Promise(() => undefined),
    }));
    enqueueRecoveryRound(f.database, { intervalMs: 20 });

    const result = await f.drive({
      runtimes: [worker],
      until: () => f.database.recovery.list({ status: 'open', scope: 'work_item_link' }).length === 1,
      maxTurns: 160,
      deadlineMs: 20_000,
    });
    assert.equal(result.deadlineHit, false, `the bounded round finished: ${JSON.stringify(result)}`);
    const finding = f.database.recovery.list({ status: 'open', scope: 'work_item_link' }).at(0)!;
    assert.equal(finding.finding.external, null, 'nothing was faked into facts');
    assert.deepEqual(finding.finding.history.map(entry => entry.action),
      ['finding_opened', 'external_timeout']);
    // The mirror is exactly what the crash left — pending, not cleared, not repaired.
    const stuck = f.database.workItems.find(linkId)!;
    assert.equal(stuck.item.status, 'pending_local');
    assert.equal(stuck.item.revision, 1);
    assert.equal(stuck.ref!.issue_pending, true);
    assert.equal(stuck.ref!.github_issue_number, null);
  } finally { await f.dispose(); }
});

/**
 * A minimal job envelope the way the runtime hands a round to its handler — the direct-invocation shape
 * keeps the B1/C3 faces deterministic (no drive loop, no claim races): the overlap under test lives in the
 * data (the advance's lease), not in the scheduler.
 */
function manualRound(database: WorkbenchDatabase, projectId: string, options: { intervalMs?: number } = {}): any {
  return {
    id: crypto.randomUUID(), kind: 'recovery.reconcile', project_id: projectId,
    payload: { intervalMs: options.intervalMs ?? 20, maxCandidates: 10 },
  };
}

test('B1: a recovery round overlapping a live advance (unexpired lease) parks nothing, cancels nothing, finds nothing — the expiring lease hands the step back', { timeout: 30_000 }, async () => {
  const f = fixture('wb-recovery-w-live-advance-');
  try {
    f.seedRun([{ key: 'c', kind: 'code', payload: { command: 'x' } }]); // registers the host project
    // The victim run lives on a SECOND project — the shape the per-project mutex cannot serialize: the
    // round rides the host project while the other project's advance keeps running.
    const other = f.database.projects.create({ slug: 'other-live', name: 'OTHER-LIVE', repoRoot: f.dataDir });
    const definition = f.database.workflows.createDefinition('recovery-live-advance', {
      steps: [{ key: 'code', kind: 'code', payload: { command: 'node --version' } }],
    });
    const versionId = f.database.requirements.versions(
      f.database.requirements.list().at(-1)!.id).at(-1)!.id;
    const itemId = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)
    `).run(itemId, other.id, versionId, 'rec-live-advance', new Date().toISOString(), new Date().toISOString());
    const { run } = f.database.workflows.createRun(definition.definition.id, itemId);
    f.database.connection.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
      .run(new Date().toISOString(), run.id);
    f.database.connection.prepare(
      "UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = 'code'")
      .run(new Date().toISOString(), run.id);

    // The advance is claimed and alive: running state, lease heartbeated into the future.
    const { job: advance } = enqueueWorkflowAdvance(f.database, run.id, other.id);
    const futureLease = new Date(Date.now() + 120_000).toISOString();
    f.database.connection.prepare(`
      UPDATE jobs SET state = 'running', lease_owner = 'live-worker', lease_expires_at = ? WHERE id = ?
    `).run(futureLease, advance.id);

    const handler = f.recoveryHandler(f.database, { intervalMs: 20, externalTimeoutMs: 1_000 });
    const hostId = f.database.projects.list()[0]!.id;
    const first = await handler(manualRound(f.database, hostId), new AbortController().signal);
    const second = await handler(manualRound(f.database, hostId), new AbortController().signal);

    // Overlap verdict: zero findings for the step, the run untouched, the live advance never written.
    assert.equal(f.database.recovery.list({ scope: 'workflow_step' }).length, 0);
    assert.equal(first.result.parked.length, 0);
    assert.equal(second.result.parked.length, 0);
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'running');
    const live = f.database.jobs.find(advance.id)!;
    assert.equal(live.state, 'running');
    assert.equal(live.cancellation_requested, false, 'the lease-held advance got no cancellation write');
    assert.equal(live.lease_expires_at, futureLease, 'the lease itself is untouched');
    assert.equal(live.lease_owner, 'live-worker');

    // The flip is the lease's death: the same round now sees the crash residue and does its job.
    f.database.connection.prepare('UPDATE jobs SET lease_expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1_000).toISOString(), advance.id);
    const third = await handler(manualRound(f.database, hostId), new AbortController().signal);
    const finding = f.database.recovery.list({ scope: 'workflow_step' }).at(0)!;
    assert.ok(finding !== undefined, 'the expired-lease step is recovered now');
    assert.equal(finding.run_id, run.id);
    assert.equal(finding.step_key, 'code');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'needs_attention');
    assert.equal(third.result.parked.length, 1);
    assert.deepEqual(third.result.parked[0]!.cancelled_advances, [advance.id],
      'the dead advance gets the two-phase stop request');
    assert.equal(f.database.jobs.find(advance.id)!.cancellation_requested, true);
  } finally { void f.dispose(); }
});

test('C3: a needs_attention job whose error carries local paths lands them redacted — nothing readable survives into the finding', { timeout: 30_000 }, async () => {
  const f = fixture('wb-recovery-w-error-leak-');
  try {
    f.seedRun([{ key: 'c', kind: 'code', payload: { command: 'x' } }]); // hosts the project
    const jobId = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, attempt_count, error, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-error-leak-0001', 'needs_attention', 3, ?, ?, ?)
    `).run(jobId, f.database.projects.list()[0]!.id,
      'worker died mid-session: cannot read /tmp/hulane-leak-injection/secret/trace.log: ENOENT ' +
      '(cwd /Users/leaky-user/worktrees/REQ-17)', new Date().toISOString(), new Date().toISOString());

    const handler = f.recoveryHandler(f.database, { intervalMs: 20 });
    await handler(manualRound(f.database, f.database.projects.list()[0]!.id), new AbortController().signal);

    const finding = f.database.recovery.list({ scope: 'job' }).at(0)!;
    assert.equal(finding.job_id, jobId);
    const stored = (f.database.connection.prepare(
      'SELECT finding_json FROM recovery_operations WHERE id = ?').get(finding.id) as
      { finding_json: string }).finding_json;
    // The API serves this same row: nothing path-shaped may survive into the answer.
    assert.ok(!stored.includes('/tmp/hulane-leak-injection'), `no /tmp path survives: ${stored.slice(0, 200)}`);
    assert.ok(!stored.includes('/Users/leaky-user'), `no home path survives: ${stored.slice(0, 200)}`);
    const errorText = (finding.finding.local as { error?: string }).error ?? '';
    assert.ok(errorText.includes('[local-path]'), `paths became [local-path]: ${errorText}`);
    assert.ok(errorText.includes('worker died mid-session'), 'the non-path substance stays readable');
    assert.ok(errorText.length <= 300 + '…[truncated]'.length, 'the survivor is capped');
  } finally { void f.dispose(); }
});
