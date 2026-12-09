import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  WorkbenchDatabase, WorkItemDependencyRepository,
  type GateVerificationReceipt, type SchedulerTaskRecord,
} from '@hulane/workbench-database';
import { WorkerRuntime } from '../src/runtime.ts';
import { createWorkflowAdvanceHandler, enqueueWorkflowAdvance } from '../src/workflow-advance.ts';
import {
  DEFAULT_MAX_RUNNING, DEFAULT_ROUND_INTERVAL_MS, createSchedulerRoundHandler, enqueueSchedulerRound,
  schedulerEnvOptions,
} from '../src/scheduler.ts';

/**
 * The cross-project scheduler of WB-018 driven the way the Worker drives it: rounds of settle-then-dispatch
 * decisions chained through the job queue, with real `workflow.advance` handlers walking the runs they
 * dispatch. The multi-runtime cases give each WorkerRuntime its own database connection over one shared
 * SQLite file, exactly as two worker processes would. Every wait in this file is bounded — a turn budget and
 * a wall-clock deadline cut each drive loop, and every async test carries its own node:test timeout — so a
 * scheduling bug can fail a test but can never hang it.
 */

const RECEIPT: GateVerificationReceipt = {
  verified: true, event: 'approve_requirement', actor: 'bob', issue_number: 22,
  proof: 'HULANE_APPROVAL approve_requirement REQ-916 revision=1',
  source: 'hulane_mcp', summary: '核验通道回执（调度测试）',
};

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

interface DriveResult {
  turns: number;
  deadlineHit: boolean;
  busy: number;
}

interface Fixture {
  dir: string;
  database: WorkbenchDatabase;
  peer(): WorkbenchDatabase;
  newProject(slug: string): { id: string; repoRoot: string };
  runtimeOf(workerId: string, own: WorkbenchDatabase): WorkerRuntime;
  seedItem(projectId: string): string;
  submit(workItemId: string, priority?: number): SchedulerTaskRecord;
  addEdge(workItemId: string, dependsOnId: string): void;
  approveOpenGates(own: WorkbenchDatabase): number;
  /** One bounded round-robin drive; `onSweep` samples after every full pass over the runtimes. */
  drive(options: {
    runtimes: WorkerRuntime[];
    until: () => boolean;
    maxTurns?: number;
    deadlineMs?: number;
    onSweep?: () => void;
  }): Promise<DriveResult>;
  dispose(): Promise<void>;
}

function fixture(prefix: string): Fixture {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const dataDir = join(dir, 'data');
  const database = new WorkbenchDatabase({ dataDirectory: dataDir, busyTimeoutMs: 15_000 });
  const dag = new WorkItemDependencyRepository(database.connection);
  const requirement = database.requirements.create({
    requirementKey: 'REQ-916',
    content: {
      title: '跨项目调度', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  let itemCounter = 0;
  const newProject = (slug: string): { id: string; repoRoot: string } => {
    const root = join(dir, `repo-${slug}`);
    mkdirSync(root, { recursive: true });
    execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
    execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'init']);
    const created = database.projects.create({ slug, name: slug.toUpperCase(), repoRoot: realpathSync(root) });
    return { id: created.id, repoRoot: created.repo_root };
  };
  const seedItem = (projectId: string): string => {
    itemCounter += 1;
    const id = `c1c1c1c1-0000-4000-8000-${String(itemCounter).padStart(12, '0')}`;
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)
    `).run(id, projectId, versionId, `sched-${itemCounter}`, new Date().toISOString(), new Date().toISOString());
    return id;
  };
  // The recorded delegate seam keeps every analysis step in-process: no real opencode agents, no children.
  const recorded = async (step: { key: string; kind: string; payload: Record<string, unknown> }) =>
    ({ outcome: 'succeeded' as const, output: { recorded: step.payload } });
  const runtimeOf = (workerId: string, own: WorkbenchDatabase): WorkerRuntime => {
    const runtime = new WorkerRuntime({
      workerId, pollIntervalMs: 20, database: own, leaseMs: 120_000,
    });
    runtime.handle('scheduler.round', createSchedulerRoundHandler(own, { intervalMs: 20 }));
    runtime.handle('workflow.advance', createWorkflowAdvanceHandler(own, {
      runCommand: async () => ({ exitCode: 0, stdout: 'v0', stderr: '' }),
      delegates: { intake: recorded, design: recorded, review: recorded },
    }));
    return runtime;
  };
  const approveOpenGates = (own: WorkbenchDatabase): number => {
    const waiting = own.connection.prepare(`
      SELECT r.id AS run_id, w.project_id AS project_id
      FROM workflow_runs r JOIN work_items w ON w.id = r.work_item_id
      WHERE r.status = 'waiting_approval'
    `).all() as Array<{ run_id: string; project_id: string }>;
    let approved = 0;
    for (const row of waiting) {
      const task = own.connection.prepare(
        'SELECT state FROM scheduler_tasks WHERE workflow_run_id = ?').get(row.run_id) as
        { state: string } | undefined;
      if (task !== undefined && ['cancelled', 'failed', 'paused'].includes(task.state)) continue;
      const gate = own.workflows.step(row.run_id, 'gate');
      if (gate === null || gate === undefined || gate.status !== 'waiting_approval') continue;
      own.workflows.decideGateApproval(row.run_id, 'gate', 'approved', RECEIPT);
      enqueueWorkflowAdvance(own, row.run_id, row.project_id);
      approved += 1;
    }
    return approved;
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
      if (turns % runtimes.length === 0) {
        // The fixture's own connection is the person at the gate: every run waiting on its approval
        // gets approved and its next advance enqueued, exactly as the release path does.
        approveOpenGates(database);
        onSweep?.();
        await sleep(3);
      }
    }
    return { turns, deadlineHit: Date.now() - started >= deadlineMs, busy };
  };
  return {
    dir, database,
    peer: () => new WorkbenchDatabase({ dataDirectory: dataDir, busyTimeoutMs: 15_000 }),
    newProject,
    runtimeOf,
    seedItem,
    submit: (workItemId: string, priority?: number) =>
      database.scheduler.submit({
        workItemId, actor: 'alice', ...(priority === undefined ? {} : { priority }),
      }).task,
    addEdge: (workItemId: string, dependsOnId: string) => {
      dag.addDependency({ workItemId, dependsOnId, actor: 'alice' });
    },
    approveOpenGates,
    drive,
    dispose: async () => {
      database.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const eventsOf = (database: WorkbenchDatabase, taskId: string) =>
  database.scheduler.eventsOf(taskId).map(event => event.action);
const taskOfItem = (database: WorkbenchDatabase, workItemId: string): SchedulerTaskRecord =>
  database.scheduler.list().find(task => task.work_item_id === workItemId)!;
const dispatchOrderOf = (database: WorkbenchDatabase): string[] =>
  (database.connection.prepare(`
    SELECT task_id FROM scheduler_task_events WHERE action = 'dispatched' ORDER BY rowid ASC
  `).all() as Array<{ task_id: string }>).map(row => row.task_id);

test('the D5 knobs parse once and the first round is enqueued exactly once on a registered project', () => {
  const f = fixture('wb-sched-w-env-');
  try {
    assert.deepEqual(schedulerEnvOptions({ WORKBENCH_SCHED_MAX_RUNNING: '7', WORKBENCH_SCHED_ROUND_MS: '250' }),
      { maxRunning: 7, intervalMs: 250 });
    assert.throws(() => schedulerEnvOptions({ WORKBENCH_SCHED_MAX_RUNNING: '0' }), /at least 1/);
    assert.throws(() => schedulerEnvOptions({ WORKBENCH_SCHED_MAX_RUNNING: 'fast' }), /integer/);
    assert.throws(() => schedulerEnvOptions({ WORKBENCH_SCHED_ROUND_MS: '0' }), /positive/);
    assert.deepEqual(schedulerEnvOptions({}), {});
    assert.equal(DEFAULT_MAX_RUNNING >= 1, true);
    assert.equal(DEFAULT_ROUND_INTERVAL_MS > 0, true);

    // Without a registered project nothing hosts the round: null, and no job row was written.
    assert.equal(enqueueSchedulerRound(f.database, { intervalMs: 20 }), null);
    assert.equal(f.database.jobs.list().length, 0);

    f.newProject('host');
    const first = enqueueSchedulerRound(f.database, { intervalMs: 20, maxRunning: 2 });
    assert.ok(first !== null && first.created);
    const round = f.database.jobs.find(first.jobId)!;
    assert.equal(round.kind, 'scheduler.round');
    assert.deepEqual(round.payload, { intervalMs: 20, maxRunning: 2 });
    // A live round blocks a second submission: the chain never forks.
    assert.equal(enqueueSchedulerRound(f.database, { intervalMs: 20 }), null);
    assert.equal(f.database.jobs.list({ states: ['pending'] }).filter(job => job.kind === 'scheduler.round').length, 1);
  } finally { void f.dispose(); }
});

test('eight tasks across four projects, two runtimes sharing one database file: every task dispatches exactly once and completes', { timeout: 120_000 }, async () => {
  const f = fixture('wb-sched-w-concurrent-');
  let peerA: WorkbenchDatabase | undefined;
  let peerB: WorkbenchDatabase | undefined;
  try {
    const projects = ['cmdb', 'monitor', 'docs', 'billing'].map(slug => f.newProject(slug));
    const items: string[] = [];
    for (const project of projects) items.push(f.seedItem(project.id), f.seedItem(project.id));
    // Mixed priorities give the fairness order real work in every round.
    for (const [index, item] of items.entries()) f.submit(item, ((index % 5) - 2) * 10);
    // Two peers = three connections sharing one file; the runtimes ride the peers, the fixture's own
    // connection stays the person in the loop (submissions, gate approvals).
    peerA = f.peer();
    peerB = f.peer();
    const runtimes = [f.runtimeOf('worker-a', peerA), f.runtimeOf('worker-b', peerB)];
    const first = enqueueSchedulerRound(peerA, { intervalMs: 20, maxRunning: 3 });
    assert.ok(first !== null && first.created);

    let peakRunning = 0;
    let peakPerProject = 0;
    const sample = (): void => {
      const running = f.database.scheduler.list({ state: 'running' });
      peakRunning = Math.max(peakRunning, running.length);
      const perProject = new Map<string, number>();
      for (const task of running) perProject.set(task.project_id, (perProject.get(task.project_id) ?? 0) + 1);
      for (const n of perProject.values()) peakPerProject = Math.max(peakPerProject, n);
    };
    const result = await f.drive({
      runtimes,
      until: () => f.database.scheduler.list().every(task => task.state === 'completed'),
      maxTurns: 600,
      deadlineMs: 60_000,
      onSweep: sample,
    });
    sample();
    const states = f.database.scheduler.list().map(task => task.state);
    assert.ok(states.every(state => state === 'completed'),
      `every task completed; the drive ended at ${JSON.stringify(result)} with ${JSON.stringify(states)}`);
    assert.equal(result.deadlineHit, false, 'the drive finished inside its own deadline');
    // 不重: each task carries exactly one dispatch trace, one run, one bound job.
    // A settle round may legitimately catch the gate's approval wait between dispatch and completion: the
    // task lands waiting_approval with its one `execution_bound` audit (a second sampling short-circuits on
    // `to === task.state`, so the event is at most one). Whether it lands is pure interleaving — accepted.
    for (const item of items) {
      const task = taskOfItem(f.database, item);
      assert.equal(task.attempt_count, 1, item);
      const actions = eventsOf(f.database, task.id);
      assert.equal(actions.filter(action => action === 'dispatched').length, 1, item);
      assert.ok(actions.filter(action => action === 'execution_bound').length <= 1, item);
      assert.deepEqual(actions.filter(action => action !== 'execution_bound'),
        ['submitted', 'dispatched', 'completed'], item);
      const runs = f.database.connection.prepare(
        'SELECT COUNT(*) AS n FROM workflow_runs WHERE work_item_id = ?').get(item) as { n: number };
      assert.equal(runs.n, 1, `exactly one run for ${item}`);
    }
    // 不漏: all eight completed, and both runtimes actually claimed work.
    assert.equal(f.database.scheduler.list({ state: 'completed' }).length, 8);
    const workers = f.database.connection.prepare(`
      SELECT DISTINCT a.worker_id FROM job_attempts a JOIN jobs j ON j.id = a.job_id
      WHERE j.kind IN ('workflow.advance','scheduler.round') ORDER BY a.worker_id
    `).all() as Array<{ worker_id: string }>;
    assert.ok(workers.length >= 2, `both runtimes claimed work: ${JSON.stringify(workers)}`);
    // The quota and the mutex held at every sample.
    assert.ok(peakRunning <= 3, `global running never exceeded the quota (peak ${peakRunning})`);
    assert.ok(peakPerProject <= 1, `a project never ran two tasks (peak ${peakPerProject})`);
  } finally {
    await peerA?.close();
    await peerB?.close();
    await f.dispose();
  }
});

test('two same-project tasks race for one slot: the second lands only after the first settles', { timeout: 90_000 }, async () => {
  const f = fixture('wb-sched-w-mutex-');
  let peerA: WorkbenchDatabase | undefined;
  try {
    const project = f.newProject('solo');
    const firstItem = f.seedItem(project.id);
    const secondItem = f.seedItem(project.id);
    const first = f.submit(firstItem, 10);
    const second = f.submit(secondItem, 0);
    peerA = f.peer();
    const runtimes = [f.runtimeOf('worker-1', f.database), f.runtimeOf('worker-2', peerA)];
    enqueueSchedulerRound(f.database, { intervalMs: 20, maxRunning: 4 });

    let overlapSeen = false;
    const result = await f.drive({
      runtimes,
      until: () => [first, second].every(task => f.database.scheduler.find(task.id)!.state === 'completed'),
      maxTurns: 300,
      deadlineMs: 45_000,
      onSweep: () => {
        const running = f.database.scheduler.list({ state: 'running' })
          .filter(task => task.project_id === project.id);
        if (running.length > 1) overlapSeen = true;
      },
    });
    assert.equal(overlapSeen, false, 'the same project never ran two scheduler tasks at once');
    assert.equal(result.deadlineHit, false);
    // Exactly-once on both, in a strict order: the second dispatch happened only after the first settled.
    const firstRow = f.database.scheduler.find(first.id)!;
    const secondRow = f.database.scheduler.find(second.id)!;
    for (const row of [firstRow, secondRow]) {
      assert.equal(row.state, 'completed');
      assert.equal(eventsOf(f.database, row.id).filter(action => action === 'dispatched').length, 1);
      assert.equal(row.attempt_count, 1);
    }
    assert.ok(
      (secondRow.last_dispatched_at ?? '') >= (firstRow.settled_at ?? ''),
      'the second dispatch of the project waited for the first settlement');
  } finally {
    await peerA?.close();
    await f.dispose();
  }
});

test('a cancel landing at the dispatch instant kills the unclaimed advance and blocks the downstream closure', { timeout: 60_000 }, async () => {
  const f = fixture('wb-sched-w-cancel-dispatch-');
  try {
    const project = f.newProject('alpha');
    const upstreamItem = f.seedItem(project.id);
    const downstreamItem = f.seedItem(project.id);
    // The edge is frozen into the downstream's snapshot at submission — the order matters.
    f.addEdge(downstreamItem, upstreamItem);
    const upstreamTask = f.submit(upstreamItem, 5);
    const downstreamTask = f.submit(downstreamItem, 0);

    // The first round dispatches the upstream (higher priority, no deps) and blocks the downstream on it.
    const runtimes = [f.runtimeOf('canceller', f.database)];
    enqueueSchedulerRound(f.database, { intervalMs: 20, maxRunning: 4 });
    await f.drive({
      runtimes,
      until: () => f.database.scheduler.find(upstreamTask.id)!.state === 'running',
      maxTurns: 20,
      deadlineMs: 15_000,
    });
    const running = f.database.scheduler.find(upstreamTask.id)!;
    assert.equal(running.state, 'running');
    const advanceJobId = running.execution_job_id!;
    assert.equal(f.database.jobs.find(advanceJobId)!.state, 'pending', 'the advance is enqueued but unclaimed');

    // The cancel lands in that instant, before any runtime claims the advance.
    const cancelled = f.database.scheduler.cancel(upstreamTask.id, 'alice');
    assert.equal(cancelled.replayed, false);
    assert.equal(f.database.scheduler.find(upstreamTask.id)!.state, 'cancelled');
    assert.equal(f.database.jobs.find(advanceJobId)!.state, 'cancelled',
      'the pending advance was cancelled in place by the queue CAS');
    // The downstream closure moved with the upstream-cancelled reason.
    const blocked = f.database.scheduler.find(downstreamTask.id)!;
    assert.equal(blocked.state, 'blocked');
    assert.match(blocked.blocked_reason ?? '', new RegExp(`上游取消: ${upstreamTask.id}`));

    // Whatever the runtime does now, nothing resurrects: no steps run, states stand.
    await f.drive({ runtimes, until: () => false, maxTurns: 12, deadlineMs: 8_000 });
    assert.equal(f.database.scheduler.find(upstreamTask.id)!.state, 'cancelled');
    assert.equal(f.database.scheduler.find(downstreamTask.id)!.state, 'blocked');
    const runRow = f.database.connection.prepare(
      'SELECT id FROM workflow_runs WHERE work_item_id = ?').get(upstreamItem) as { id: string };
    const startedSteps = f.database.connection.prepare(
      'SELECT COUNT(*) AS n FROM workflow_steps WHERE run_id = ? AND status = ?').get(runRow.id, 'running') as
      { n: number };
    assert.equal(startedSteps.n, 0, 'no workflow step ever started for the cancelled task');
    assert.deepEqual(eventsOf(f.database, downstreamTask.id), ['submitted', 'blocked', 'downstream_blocked']);
  } finally { await f.dispose(); }
});

test('a cancel landing while the advance sits out its backoff cancels the backed-off job in place', { timeout: 60_000 }, async () => {
  const f = fixture('wb-sched-w-cancel-backoff-');
  try {
    const project = f.newProject('beta');
    const item = f.seedItem(project.id);
    const task = f.submit(item, 0);
    // An advance whose first attempt fails: the delegate fails exactly once, so the advance falls into its
    // bounded backoff (5 s after attempt one) while the task is running.
    let failures = 0;
    const failingRuntime = new WorkerRuntime({
      workerId: 'failing', pollIntervalMs: 20, database: f.database, leaseMs: 120_000,
    });
    failingRuntime.handle('scheduler.round', createSchedulerRoundHandler(f.database, { intervalMs: 20 }));
    failingRuntime.handle('workflow.advance', createWorkflowAdvanceHandler(f.database, {
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      delegates: {
        intake: async () => {
          failures += 1;
          return failures === 1
            ? { outcome: 'failed' as const, error: '首轮委托失败' }
            : { outcome: 'succeeded' as const, output: {} };
        },
        design: async () => ({ outcome: 'succeeded' as const, output: {} }),
        review: async () => ({ outcome: 'succeeded' as const, output: {} }),
      },
    }));
    enqueueSchedulerRound(f.database, { intervalMs: 20, maxRunning: 4 });
    await f.drive({
      runtimes: [failingRuntime],
      until: () => {
        const row = f.database.scheduler.find(task.id)!;
        if (row.state !== 'running' || row.execution_job_id === null) return false;
        const job = f.database.jobs.find(row.execution_job_id)!;
        return job.state === 'pending' && job.next_run_at !== null &&
          Date.parse(job.next_run_at) > Date.now();
      },
      maxTurns: 40,
      deadlineMs: 20_000,
    });
    const mid = f.database.scheduler.find(task.id)!;
    assert.equal(mid.state, 'running');
    const backedOff = f.database.jobs.find(mid.execution_job_id!)!;
    assert.equal(backedOff.state, 'pending');
    assert.ok(backedOff.next_run_at !== null && Date.parse(backedOff.next_run_at) > Date.now(),
      'the advance sits behind a real backoff');
    assert.equal(backedOff.attempt_count, 1);

    // Cancel inside the backoff window: the backed-off job dies in place, the task terminates.
    f.database.scheduler.cancel(task.id, 'alice');
    assert.equal(f.database.jobs.find(backedOff.id)!.state, 'cancelled',
      'the backed-off advance was cancelled in place');
    assert.equal(f.database.scheduler.find(task.id)!.state, 'cancelled');
    // When the backoff comes due, no worker resurrects it.
    await f.drive({ runtimes: [failingRuntime], until: () => false, maxTurns: 20, deadlineMs: 8_000 });
    const settledJob = f.database.jobs.find(backedOff.id)!;
    assert.equal(settledJob.state, 'cancelled');
    assert.equal(settledJob.attempt_count, backedOff.attempt_count, 'the cancelled job was never handed out again');
    assert.equal(f.database.scheduler.find(task.id)!.state, 'cancelled');
    const replay = f.database.scheduler.cancel(task.id, 'alice');
    assert.equal(replay.replayed, true);
    await failingRuntime.stop();
  } finally { await f.dispose(); }
});

test('quota of one queues the rest runnable and releases them in the fairness order', { timeout: 90_000 }, async () => {
  const f = fixture('wb-sched-w-quota-');
  try {
    const items: Array<{ taskId: string; priority: number }> = [];
    for (const [index, slug] of ['first', 'second', 'third'].entries()) {
      const project = f.newProject(slug);
      const priority = 10 - index * 10;
      items.push({ taskId: f.submit(f.seedItem(project.id), priority).id, priority });
    }
    const runtimes = [f.runtimeOf('quota-worker', f.database)];
    enqueueSchedulerRound(f.database, { intervalMs: 20, maxRunning: 1 });

    let peakRunning = 0;
    const result = await f.drive({
      runtimes,
      until: () => f.database.scheduler.list().every(task => task.state === 'completed'),
      maxTurns: 300,
      deadlineMs: 45_000,
      onSweep: () => {
        peakRunning = Math.max(peakRunning, f.database.scheduler.list({ state: 'running' }).length);
      },
    });
    assert.equal(result.deadlineHit, false);
    const expected = items.slice().sort((a, b) => b.priority - a.priority).map(entry => entry.taskId);
    assert.deepEqual(dispatchOrderOf(f.database), expected,
      'the single slot was released strictly by priority order');
    assert.ok(peakRunning <= 1, `the quota of one held (peak ${peakRunning})`);
    assert.equal(f.database.scheduler.list({ state: 'completed' }).length, 3);
  } finally { await f.dispose(); }
});

test('the fairness order is deterministic: equal priorities dispatch in submission order, replayable from the rows', { timeout: 90_000 }, async () => {
  const f = fixture('wb-sched-w-fairness-');
  let peerA: WorkbenchDatabase | undefined;
  try {
    const taskIds: string[] = [];
    for (const slug of ['equal-a', 'equal-b', 'equal-c']) {
      const project = f.newProject(slug);
      taskIds.push(f.submit(f.seedItem(project.id), 0).id);
    }
    peerA = f.peer();
    const runtimes = [f.runtimeOf('fair-a', f.database), f.runtimeOf('fair-b', peerA)];
    enqueueSchedulerRound(f.database, { intervalMs: 20, maxRunning: 1 });
    const result = await f.drive({
      runtimes,
      until: () => f.database.scheduler.list().every(task => task.state === 'completed'),
      maxTurns: 300,
      deadlineMs: 45_000,
    });
    assert.equal(result.deadlineHit, false);
    assert.deepEqual(dispatchOrderOf(f.database), taskIds,
      'with equal priorities the order is exactly the submission order (never-dispatched first, rowid last)');
    assert.equal(f.database.scheduler.list({ state: 'completed' }).length, 3);
    // The order is a property of the stored rows, not of the driver: re-deriving it from the database's own
    // round query reproduces the observed sequence.
    const replayed = (f.database.connection.prepare(`
      SELECT id FROM scheduler_tasks ORDER BY priority DESC, COALESCE(last_dispatched_at, '') ASC,
        created_at ASC, rowid ASC
    `).all() as Array<{ id: string }>).map(row => row.id);
    assert.deepEqual(replayed, taskIds);
  } finally {
    await peerA?.close();
    await f.dispose();
  }
});

test('high-priority tasks churn through the single slot; the low-priority task still lands within finite rounds', { timeout: 90_000 }, async () => {
  const f = fixture('wb-sched-w-starve-');
  try {
    const churners: string[] = [];
    for (const slug of ['churn-1', 'churn-2', 'churn-3']) {
      const project = f.newProject(slug);
      churners.push(f.submit(f.seedItem(project.id), 100).id);
    }
    const lowProject = f.newProject('low');
    const low = f.submit(f.seedItem(lowProject.id), -100);
    const runtimes = [f.runtimeOf('starve-worker', f.database)];
    enqueueSchedulerRound(f.database, { intervalMs: 20, maxRunning: 1 });

    const result = await f.drive({
      runtimes,
      until: () => f.database.scheduler.find(low.id)!.state === 'completed',
      maxTurns: 400,
      deadlineMs: 45_000,
    });
    assert.equal(result.deadlineHit, false, 'the low-priority task landed inside the drive deadline');
    const lowRow = f.database.scheduler.find(low.id)!;
    assert.equal(lowRow.state, 'completed');
    // The churners really did take the slot first: each dispatched before the low task was.
    for (const churner of churners) {
      const row = f.database.scheduler.find(churner)!;
      assert.equal(row.state, 'completed');
      assert.ok(
        (row.last_dispatched_at ?? '') < (lowRow.last_dispatched_at ?? ''),
        'each churner was dispatched before the low task');
    }
    // The whole story stayed finite: a bounded number of rounds carried it.
    const rounds = f.database.jobs.list().filter(job => job.kind === 'scheduler.round');
    assert.ok(rounds.length <= 30, `the churn needed a bounded number of rounds (${rounds.length})`);
  } finally { await f.dispose(); }
});

// REQ-27 (WB-027 CP2) pointer wiring: the scheduler channel backfills the hulane-dev pointer row
// through the designer repository's own upsertPointer, unchanged dispatch behavior included.
test('a dispatch backfills the hulane-dev pointer row to the definition the run freezes', { timeout: 60_000 }, async () => {
  const f = fixture('wb-sched-w-pointer-');
  try {
    const project = f.newProject('host');
    const itemId = f.seedItem(project.id);
    f.submit(itemId);
    const runtime = f.runtimeOf('pointer-worker', f.database);
    enqueueSchedulerRound(f.database, { intervalMs: 20 });

    const dispatched = await f.drive({
      runtimes: [runtime],
      until: () => f.database.workflowDesigner.publishedPointer('hulane-dev') !== null,
    });
    assert.equal(dispatched.deadlineHit, false, 'the pointer row landed inside the drive deadline');

    const pointer = f.database.workflowDesigner.publishedPointer('hulane-dev');
    assert.ok(pointer !== null, 'the pointer row exists after the first dispatch');
    assert.equal(pointer!.name, 'hulane-dev');
    // The pointer stands on the very definition the dispatched run froze its bytes from.
    const run = f.database.connection.prepare(
      'SELECT id, definition_id, frozen_sha256 FROM workflow_runs WHERE work_item_id = ?',
    ).get(itemId) as { id: string; definition_id: string; frozen_sha256: string };
    assert.equal(run.definition_id, pointer!.definition_id);
    assert.equal(run.frozen_sha256, pointer!.definition.schema_sha256);

    // The existing dispatch behavior is untouched: one submit+dispatch trace, exactly one run row,
    // and the advance job that walks it is live on the queue.
    const task = taskOfItem(f.database, itemId);
    assert.deepEqual(eventsOf(f.database, task.id), ['submitted', 'dispatched']);
    const runCount = (f.database.connection.prepare(
      'SELECT COUNT(*) AS n FROM workflow_runs WHERE work_item_id = ?').get(itemId) as { n: number }).n;
    assert.equal(runCount, 1);
    const advanceJobs = f.database.jobs.list({ states: ['pending', 'running', 'waiting_approval'] })
      .filter(job => job.kind === 'workflow.advance' && job.workflow_run_id === run.id);
    assert.equal(advanceJobs.length, 1, 'the advance job rides the queue as before');

    // A second dispatch of the same name replays the definition and keeps one idempotent pointer row.
    f.submit(f.seedItem(project.id));
    await f.drive({
      runtimes: [runtime],
      until: () => (f.database.connection.prepare(
        'SELECT COUNT(*) AS n FROM workflow_runs WHERE work_item_id = ?',
      ).get(itemId) as { n: number }).n === 2,
    });
    const pointers = (f.database.connection.prepare(
      'SELECT COUNT(*) AS n FROM workflow_published WHERE name = ?').get('hulane-dev') as { n: number }).n;
    assert.equal(pointers, 1);
    const pointerAfter = f.database.workflowDesigner.publishedPointer('hulane-dev')!;
    assert.equal(pointerAfter.definition_id, pointer!.definition_id, 'the same bytes keep the same pointer');
  } finally { await f.dispose(); }
});
