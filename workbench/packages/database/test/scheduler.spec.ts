import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  SchedulerRepository, SchedulerStateError, WorkbenchDatabase, WorkItemDependencyRepository, snapshotOf,
  type SchedulerDispatch, type SchedulerTaskRecord,
} from '../src/index.ts';

/**
 * The scheduling decisions of WB-018 at the database layer: submission freezes the snapshot, the round
 * decides inside one transaction (dependencies, quota, mutex, fairness, snapshot honesty), settlement maps
 * the bound run's truth, and cancel/pause/resume/retry keep their promises. The dispatch callback is the
 * seam the worker fills — here it creates a real frozen run and a real queue job so every foreign key holds.
 */

const NOW = '2026-12-07T00:00:00.000Z';

function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const dag = new WorkItemDependencyRepository(database.connection);
  const seedProject = (slug: string, index: number) =>
    database.projects.create({ slug, name: slug.toUpperCase(), repoRoot: `/tmp/${slug}-${index}` });
  let itemCounter = 0;
  const seedItem = (projectId: string): string => {
    itemCounter += 1;
    const id = `a0a0a0a0-0000-4000-8000-${String(itemCounter).padStart(12, '0')}`;
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)
    `).run(id, projectId, versionId(), `sched-${itemCounter}`, NOW, NOW);
    return id;
  };
  // One requirement version every work item binds to (created lazily on first use).
  let version: string | null = null;
  const versionId = (): string => {
    if (version !== null) return version;
    const requirement = database.requirements.create({
      requirementKey: 'REQ-906',
      content: {
        title: '调度收敛', background: '', goal: '', scope: '', priority: 'high', risk: '',
        environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
      },
      actor: 'alice', summary: '初稿',
    });
    version = database.requirements.versions(requirement.id).at(-1)!.id;
    return version;
  };
  let jobKeyCounter = 0;
  /** The worker-shaped dispatch: a real frozen run plus a real queue job to bind. */
  const realDispatch = (): SchedulerDispatch => task => {
    const { definition } = database.workflows.createDefinition('sched-test', {
      steps: [{ key: 'work', kind: 'code', payload: { command: 'echo done' } }],
    });
    const { run } = database.workflows.createRun(definition.id, task.work_item_id);
    const { job } = database.jobs.enqueue({
      kind: 'workflow.advance', projectId: task.project_id,
      idempotencyKey: `wf-adv-${run.id}-${jobKeyCounter++}`,
      workflowRunId: run.id,
    });
    return { runId: run.id, jobId: job.id };
  };
  const settleRun = (taskId: string, status: string): void => {
    const task = database.scheduler.find(taskId)!;
    database.connection.prepare('UPDATE workflow_runs SET status = ? WHERE id = ?')
      .run(status, task.workflow_run_id!);
  };
  const events = (taskId: string) => database.scheduler.eventsOf(taskId).map(event => event.action);
  const taskOf = (workItemId: string): SchedulerTaskRecord =>
    database.scheduler.list().find(task => task.work_item_id === workItemId)!;
  return {
    dir, database, dag, seedProject, seedItem, realDispatch, settleRun, events, taskOf,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('submission freezes the dependency snapshot and a repeat submission replays with zero side effects', () => {
  const f = fixture('wb-sched-submit-');
  try {
    const cmdb = f.seedProject('cmdb', 1);
    const monitor = f.seedProject('monitor', 2);
    const inCmdb = f.seedItem(cmdb.id);
    const inMonitor = f.seedItem(monitor.id);
    f.dag.addDependency({ workItemId: inCmdb, dependsOnId: inMonitor, actor: 'alice' });

    const first = f.database.scheduler.submit({ workItemId: inCmdb, actor: 'alice', priority: 5 });
    assert.equal(first.created, true);
    assert.equal(first.task.state, 'runnable');
    assert.equal(first.task.priority, 5);
    assert.equal(first.task.blocked_reason, null);
    assert.equal(first.task.project_id, cmdb.id);
    // The snapshot froze the edge set at submission, and the stored checksum covers exactly those bytes.
    const snapshot = JSON.parse(first.task.dag_snapshot_json) as
      { edges: Array<{ work_item_id: string; depends_on_id: string }> };
    assert.deepEqual(snapshot.edges, [{ work_item_id: inCmdb, depends_on_id: inMonitor }]);
    assert.deepEqual(f.events(first.task.id), ['submitted']);

    const before = f.database.scheduler.eventsOf(first.task.id);
    const replay = f.database.scheduler.submit({ workItemId: inCmdb, actor: 'bob', priority: 100 });
    assert.equal(replay.created, false);
    assert.equal(replay.task.id, first.task.id);
    assert.equal(replay.task.priority, 5, 'a replay changes nothing, whatever it asks for');
    assert.deepEqual(f.database.scheduler.eventsOf(first.task.id), before, 'no second submission audit');
    assert.equal(f.database.scheduler.list().length, 1, 'at most one scheduling row per work item');

    // Out-of-range priority, an unknown work item and a bad actor are refused without writing anything.
    assert.throws(() => f.database.scheduler.submit({ workItemId: inMonitor, actor: 'alice', priority: 101 }),
      /-100 and 100/);
    assert.throws(() => f.database.scheduler.submit({
      workItemId: 'a0a0a0a0-9999-4000-8000-000000000099', actor: 'a',
    }), /Execution work item not found/);
    assert.throws(() => f.database.scheduler.submit({ workItemId: inMonitor, actor: '' }), /Invalid actor/);
    assert.equal(f.database.scheduler.list().length, 1);
  } finally { f.dispose(); }
});

test('the round dispatches a dependency-free task in its transaction: running state, bound run and job, one audit', () => {
  const f = fixture('wb-sched-dispatch-');
  try {
    const cmdb = f.seedProject('cmdb', 1);
    const item = f.seedItem(cmdb.id);
    const { task } = f.database.scheduler.submit({ workItemId: item, actor: 'alice' });

    const outcome = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.equal(outcome.dispatched.length, 1);
    assert.equal(outcome.blocked.length, 0);
    assert.equal(outcome.deferred, 0);
    const after = f.database.scheduler.find(task.id)!;
    assert.equal(after.state, 'running');
    assert.equal(after.attempt_count, 1);
    assert.ok(after.last_dispatched_at !== null && after.execution_job_id !== null);
    assert.ok(after.workflow_run_id !== null);
    assert.equal(f.database.workflows.findRun(after.workflow_run_id)!.status, 'pending');
    assert.equal(f.database.jobs.find(after.execution_job_id)!.kind, 'workflow.advance');
    assert.deepEqual(f.events(task.id), ['submitted', 'dispatched']);

    // A second round cannot re-dispatch a running task: one dispatch, one trace.
    const again = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.equal(again.dispatched.length, 0);
    assert.equal(f.database.scheduler.find(task.id)!.attempt_count, 1);
  } finally { f.dispose(); }
});

test('unmet snapshot dependencies block with per-item reasons; the completed upstream lifts and the same round dispatches', () => {
  const f = fixture('wb-sched-deps-');
  try {
    const cmdb = f.seedProject('cmdb', 1);
    const monitor = f.seedProject('monitor', 2);
    const upstream = f.seedItem(monitor.id);
    const downstream = f.seedItem(cmdb.id);
    f.dag.addDependency({ workItemId: downstream, dependsOnId: upstream, actor: 'alice' });
    f.database.scheduler.submit({ workItemId: upstream, actor: 'alice' });
    const { task: down } = f.database.scheduler.submit({ workItemId: downstream, actor: 'alice' });

    // Round one: both runnable; the order runs the upstream first (ids tiebreak), the downstream sees an
    // uncompleted dependency and blocks with the per-item reason.
    const first = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.equal(first.dispatched.length, 1);
    assert.equal(first.blocked.length, 1);
    const blockedTask = f.database.scheduler.find(down.id)!;
    assert.equal(blockedTask.state, 'blocked');
    assert.match(blockedTask.blocked_reason ?? '', new RegExp(`依赖未满足.*${upstream}.*未完成`));
    assert.deepEqual(f.events(down.id), ['submitted', 'blocked']);

    // The upstream settles completed: its closure leaves the dep-wait block with its own audit, and the
    // dispatch phase of the very same round — judging only from the snapshots — dispatches the downstream.
    f.settleRun(f.taskOf(upstream).id, 'succeeded');
    const second = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.equal(second.settled.length, 1);
    assert.deepEqual(second.dispatched.map(entry => entry.taskId), [down.id]);
    const up = f.taskOf(upstream);
    assert.equal(f.database.scheduler.find(up.id)!.state, 'completed');
    assert.ok(f.database.scheduler.find(up.id)!.settled_at !== null);
    assert.deepEqual(f.events(up.id), ['submitted', 'dispatched', 'completed']);
    assert.deepEqual(f.events(down.id), ['submitted', 'blocked', 'unblocked', 'dispatched']);
    const dispatched = f.database.scheduler.find(down.id)!;
    assert.equal(dispatched.state, 'running');
    assert.equal(dispatched.blocked_reason, null);
  } finally { f.dispose(); }
});

test('an upstream failure propagates the whole downstream closure to blocked; retry revives and unblocks idempotently', () => {
  const f = fixture('wb-sched-propagate-');
  try {
    const a = f.seedProject('alpha', 1);
    const b = f.seedProject('beta', 2);
    const c = f.seedProject('gamma', 3);
    const root = f.seedItem(a.id);
    const middle = f.seedItem(b.id);
    const leaf = f.seedItem(c.id);
    f.dag.addDependency({ workItemId: middle, dependsOnId: root, actor: 'alice' });
    f.dag.addDependency({ workItemId: leaf, dependsOnId: middle, actor: 'alice' });
    for (const item of [root, middle, leaf]) f.database.scheduler.submit({ workItemId: item, actor: 'alice' });

    // Dispatch the root only (the middle/leaf are dep-blocked), then fail its run.
    f.database.scheduler.runRound({ maxRunning: 1, actor: 'round', dispatch: f.realDispatch() });
    const rootTask = f.taskOf(root);
    assert.equal(rootTask.state, 'running');
    f.settleRun(rootTask.id, 'failed');
    const outcome = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.equal(outcome.settled.length, 1);
    assert.equal(f.database.scheduler.find(rootTask.id)!.state, 'failed');
    // The transitive closure — middle AND leaf — is blocked with the upstream-failure reason, each audited.
    for (const item of [middle, leaf]) {
      const blocked = f.taskOf(item);
      assert.equal(blocked.state, 'blocked', item);
      assert.match(blocked.blocked_reason ?? '', new RegExp(`上游失败: ${rootTask.id}`));
      assert.deepEqual(f.events(blocked.id), ['submitted', 'blocked', 'downstream_blocked']);
    }

    // The retry revives the root and unblocks the closure in one transaction.
    const retried = f.database.scheduler.retry(rootTask.id, 'alice');
    assert.equal(retried.replayed, false);
    assert.equal(f.database.scheduler.find(rootTask.id)!.state, 'runnable');
    assert.equal(f.database.scheduler.find(rootTask.id)!.settled_at, null, 'a revived task has left its end');
    for (const item of [middle, leaf]) {
      const revived = f.taskOf(item);
      assert.equal(revived.state, 'runnable', item);
      assert.equal(revived.blocked_reason, null);
      assert.deepEqual(f.events(revived.id), ['submitted', 'blocked', 'downstream_blocked', 'unblocked']);
    }
    // A repeat retry replays: no second trace, at most one new dispatch trajectory ever.
    const replay = f.database.scheduler.retry(rootTask.id, 'alice');
    assert.equal(replay.replayed, true);
    assert.deepEqual(f.events(rootTask.id), ['submitted', 'dispatched', 'failed', 'retried']);
    // Retry of anything but failed replays too.
    assert.equal(f.database.scheduler.retry(f.taskOf(middle).id, 'alice').replayed, true);
  } finally { f.dispose(); }
});

test('the snapshot is the only graph the dispatch reads: edits after submission never move it, tampering refuses', () => {
  const f = fixture('wb-sched-snapshot-');
  try {
    const cmdb = f.seedProject('cmdb', 1);
    const monitor = f.seedProject('monitor', 2);
    const dependent = f.seedItem(cmdb.id);
    const dependency = f.seedItem(monitor.id);
    f.dag.addDependency({ workItemId: dependent, dependsOnId: dependency, actor: 'alice' });
    const { task } = f.database.scheduler.submit({ workItemId: dependent, actor: 'alice' });
    const frozen = task.dag_snapshot_json;

    // Removing the edge after submission does not touch the frozen snapshot; the judgment still waits on it.
    f.dag.removeDependency({ workItemId: dependent, dependsOnId: dependency, actor: 'alice' });
    assert.equal(task.dag_snapshot_json, frozen);
    const outcome = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.equal(outcome.dispatched.length, 0);
    const blocked = f.database.scheduler.find(task.id)!;
    assert.equal(blocked.state, 'blocked');
    assert.match(blocked.blocked_reason ?? '', new RegExp(dependency));

    // A tampered snapshot (bytes no longer matching the checksum) refuses dispatch with a readable reason.
    const tampered = f.seedItem(cmdb.id);
    const { task: suspect } = f.database.scheduler.submit({ workItemId: tampered, actor: 'alice' });
    f.database.connection.prepare(
      "UPDATE scheduler_tasks SET dag_snapshot_json = replace(dag_snapshot_json, 'edges', 'edgs') WHERE id = ?")
      .run(suspect.id);
    const tamperedOutcome = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    const tamperBlock = tamperedOutcome.blocked.find(entry => entry.taskId === suspect.id);
    assert.ok(tamperBlock !== undefined);
    assert.match(tamperBlock.reason, /快照校验和不符/);
    assert.equal(f.database.scheduler.find(suspect.id)!.state, 'blocked');

    // A cyclic snapshot (inserted past the write-time guard) refuses dispatch too, never a fake pass. The
    // forged row carries a checksum that matches its own bytes, so the cycle check is what refuses it.
    const cyclic = f.seedItem(cmdb.id);
    const friend = f.seedItem(monitor.id);
    const { task: cyclicTask } = f.database.scheduler.submit({ workItemId: cyclic, actor: 'alice' });
    const cyclicEdges = [
      { work_item_id: cyclic, depends_on_id: friend },
      { work_item_id: friend, depends_on_id: cyclic },
    ];
    const forged = snapshotOf(cyclicEdges);
    f.database.connection.prepare(`
      UPDATE scheduler_tasks SET dag_snapshot_json = ?, dag_snapshot_sha256 = ?,
        blocked_reason = NULL, state = 'runnable'
      WHERE id = ?
    `).run(forged.json, forged.sha256, cyclicTask.id);
    const cyclicOutcome = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    const cyclicBlock = cyclicOutcome.blocked.find(entry => entry.taskId === cyclicTask.id);
    assert.ok(cyclicBlock !== undefined);
    assert.match(cyclicBlock.reason, /含环/);
    assert.equal(f.database.scheduler.find(cyclicTask.id)!.state, 'blocked');
  } finally { f.dispose(); }
});

test('the global quota and the per-project mutex hold: deferred tasks stay runnable and dispatch in later rounds', () => {
  const f = fixture('wb-sched-quota-');
  try {
    const cmdb = f.seedProject('cmdb', 1);
    const monitor = f.seedProject('monitor', 2);
    const cmdbA = f.seedItem(cmdb.id);
    const cmdbB = f.seedItem(cmdb.id);
    const monitorA = f.seedItem(monitor.id);
    for (const item of [cmdbA, cmdbB, monitorA]) f.database.scheduler.submit({ workItemId: item, actor: 'alice' });

    // Quota 1: exactly one dispatch; the other two stay runnable (never blocked, never faked).
    const first = f.database.scheduler.runRound({
      maxRunning: 1, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.equal(first.dispatched.length, 1);
    assert.equal(first.deferred, 2);
    assert.equal(f.taskOf(cmdbA).state, 'running');
    assert.equal(f.taskOf(cmdbB).state, 'runnable');
    assert.equal(f.taskOf(monitorA).state, 'runnable');

    // The mutex holds even with quota to spare: a same-project second never runs alongside the first.
    const second = f.database.scheduler.runRound({
      maxRunning: 10, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.deepEqual(second.dispatched.map(entry => f.database.scheduler.find(entry.taskId)!.project_id),
      [monitor.id], 'only the other project gets the free slot');
    assert.equal(f.taskOf(cmdbB).state, 'runnable');

    // maxRunning below 1 is refused before any decision.
    assert.throws(() => f.database.scheduler.runRound({
      maxRunning: 0, actor: 'round', dispatch: f.realDispatch(),
    }), /at least 1/);

    // Both settle completed; the very same round frees the slots and dispatches the queued third.
    f.settleRun(f.taskOf(cmdbA).id, 'succeeded');
    f.settleRun(f.taskOf(monitorA).id, 'succeeded');
    const third = f.database.scheduler.runRound({
      maxRunning: 1, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.deepEqual(third.settled.map(entry => entry.taskId).sort(),
      [f.taskOf(cmdbA).id, f.taskOf(monitorA).id].sort());
    assert.deepEqual(third.dispatched.map(entry => entry.taskId), [f.taskOf(cmdbB).id]);
    assert.equal(f.database.scheduler.find(f.taskOf(cmdbB).id)!.state, 'running');
  } finally { f.dispose(); }
});

test('the fairness order is deterministic: priority first, never-dispatched before dispatched, id last', () => {
  const f = fixture('wb-sched-fairness-');
  try {
    const p1 = f.seedProject('one', 1);
    const p2 = f.seedProject('two', 2);
    const p3 = f.seedProject('three', 3);
    const low = f.seedItem(p1.id);
    const mid = f.seedItem(p2.id);
    const high = f.seedItem(p3.id);
    f.database.scheduler.submit({ workItemId: low, actor: 'alice', priority: -100 });
    f.database.scheduler.submit({ workItemId: mid, actor: 'alice', priority: 0 });
    f.database.scheduler.submit({ workItemId: high, actor: 'alice', priority: 100 });

    // Priority descending wins: the high-priority task takes the single slot regardless of submission order.
    const first = f.database.scheduler.runRound({
      maxRunning: 1, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.deepEqual(first.dispatched.map(entry => entry.taskId), [f.taskOf(high).id]);
    assert.equal(f.taskOf(low).state, 'runnable', 'the low task waits, never starved into blocked');

    // Quota 2: the mid task (priority 0) outranks the low task (-100) — the priority read is unambiguous.
    const second = f.database.scheduler.runRound({
      maxRunning: 2, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.deepEqual(second.dispatched.map(entry => entry.taskId), [f.taskOf(mid).id]);

    // Everything drains; the low task is finally dispatched — three rounds, no starvation.
    f.settleRun(f.taskOf(high).id, 'succeeded');
    f.settleRun(f.taskOf(mid).id, 'succeeded');
    const third = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.deepEqual(third.dispatched.map(entry => entry.taskId), [f.taskOf(low).id]);
    assert.equal(f.database.scheduler.find(f.taskOf(low).id)!.state, 'running');
  } finally { f.dispose(); }
});

test('high-priority tasks churning through one slot cannot starve the low-priority task: it lands within finite rounds', () => {
  const f = fixture('wb-sched-starve-');
  try {
    // Three churning high-priority tasks, each its own project, against one low-priority task; one slot.
    const churnProjects = [f.seedProject('c1', 1), f.seedProject('c2', 2), f.seedProject('c3', 3)];
    const churners = churnProjects.map(project => f.seedItem(project.id));
    const lowProject = f.seedProject('low', 4);
    const low = f.seedItem(lowProject.id);
    for (const churner of churners) {
      f.database.scheduler.submit({ workItemId: churner, actor: 'alice', priority: 100 });
    }
    f.database.scheduler.submit({ workItemId: low, actor: 'alice', priority: -100 });

    // Each round settles the previous churner and hands the freed slot back to the priority order: every
    // high-priority task outranks the low one, so the low task waits — but never forever.
    let lowDispatchedIn = -1;
    for (let round = 1; round <= 6 && lowDispatchedIn < 0; round++) {
      if (round > 1) f.settleRun(f.taskOf(churners[round - 2]!).id, 'succeeded');
      const outcome = f.database.scheduler.runRound({
        maxRunning: 1, actor: 'round', dispatch: f.realDispatch(),
      });
      if (outcome.dispatched.some(entry => entry.taskId === f.taskOf(low).id)) lowDispatchedIn = round;
    }
    assert.ok(lowDispatchedIn > 0, 'the low-priority task lands within a finite number of rounds');
    assert.ok(lowDispatchedIn <= 4,
      `it lands right after the churners had their chances (round ${lowDispatchedIn})`);
    assert.equal(f.database.scheduler.find(f.taskOf(low).id)!.state, 'running');
  } finally { f.dispose(); }
});

test('settlement maps the bound run honestly: succeeded/failed/cancelled/needs_attention, and a dead channel fails', () => {
  const f = fixture('wb-sched-settle-');
  try {
    const projects = [f.seedProject('s1', 1), f.seedProject('s2', 2), f.seedProject('s3', 3), f.seedProject('s4', 4)];
    const items = projects.map(project => f.seedItem(project.id));
    for (const item of items) f.database.scheduler.submit({ workItemId: item, actor: 'alice' });
    f.database.scheduler.runRound({ maxRunning: 4, actor: 'round', dispatch: f.realDispatch() });
    const tasks = items.map(item => f.taskOf(item));
    assert.ok(tasks.every(task => task.state === 'running'));

    const statuses = ['succeeded', 'failed', 'cancelled', 'needs_attention'] as const;
    for (const [index, status] of statuses.entries()) f.settleRun(tasks[index]!.id, status);
    const outcome = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    const settledStates = tasks.map(task => f.database.scheduler.find(task.id)!.state);
    assert.deepEqual(settledStates, ['completed', 'failed', 'cancelled', 'failed'],
      'needs_attention settles failed: honestly not-completed');
    for (const [index, task] of tasks.entries()) {
      assert.ok(f.database.scheduler.find(task.id)!.settled_at !== null, `settled_at on ${statuses[index]}`);
    }
    assert.deepEqual(f.events(tasks[0]!.id), ['submitted', 'dispatched', 'completed']);
    assert.deepEqual(f.events(tasks[1]!.id), ['submitted', 'dispatched', 'failed']);
    assert.deepEqual(f.events(tasks[2]!.id), ['submitted', 'dispatched', 'cancelled']);
    assert.match(f.database.scheduler.eventsOf(tasks[3]!.id).at(-1)!.reason ?? '', /needs_attention/);

    // A run stuck non-terminal with no live job left is a dead channel: the task fails, never hangs forever.
    const stuck = f.seedItem(projects[0]!.id);
    f.database.scheduler.submit({ workItemId: stuck, actor: 'alice' });
    f.database.scheduler.runRound({ maxRunning: 4, actor: 'round', dispatch: f.realDispatch() });
    const stuckTask = f.taskOf(stuck);
    // The bound advance job stops (as a worker acknowledgement or a cancel request would): the run it was
    // driving stays non-terminal, and no live job is left to move it.
    f.database.jobs.requestCancel(stuckTask.execution_job_id!, 1);
    const deadRound = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.equal(deadRound.settled.length, 1);
    const deadTask = f.database.scheduler.find(stuckTask.id)!;
    assert.equal(deadTask.state, 'failed');
    assert.match(f.database.scheduler.eventsOf(deadTask.id).at(-1)!.reason ?? '', /执行通道已停/);
  } finally { f.dispose(); }
});

test('cancel terminates an undispatched task at once and requests the two-phase stop of a dispatched one', () => {
  const f = fixture('wb-sched-cancel-');
  try {
    const cmdb = f.seedProject('cmdb', 1);
    const monitor = f.seedProject('monitor', 2);
    const pendingItem = f.seedItem(cmdb.id);
    const runningItem = f.seedItem(monitor.id);
    const downstreamOfRunning = f.seedItem(cmdb.id);
    f.dag.addDependency({ workItemId: downstreamOfRunning, dependsOnId: runningItem, actor: 'alice' });
    const pendingTask = f.database.scheduler.submit({ workItemId: pendingItem, actor: 'alice' }).task;
    f.database.scheduler.submit({ workItemId: runningItem, actor: 'alice' });
    f.database.scheduler.submit({ workItemId: downstreamOfRunning, actor: 'alice' });

    // Cancel before dispatch: terminal immediately, one audit.
    const cancelled = f.database.scheduler.cancel(pendingTask.id, 'alice');
    assert.equal(cancelled.replayed, false);
    assert.equal(f.database.scheduler.find(pendingTask.id)!.state, 'cancelled');
    assert.ok(f.database.scheduler.find(pendingTask.id)!.settled_at !== null);
    assert.deepEqual(f.events(pendingTask.id), ['submitted', 'cancelled']);
    // A repeat cancel replays without a second event.
    const replay = f.database.scheduler.cancel(pendingTask.id, 'bob');
    assert.equal(replay.replayed, true);
    assert.deepEqual(f.events(pendingTask.id), ['submitted', 'cancelled']);

    // Dispatch the running one; cancel it mid-flight: its pending advance job dies by the queue's own CAS,
    // the task records the request honestly, and its downstream closure blocks as upstream-cancelled.
    f.database.scheduler.runRound({ maxRunning: 4, actor: 'round', dispatch: f.realDispatch() });
    const runningTask = f.taskOf(runningItem);
    assert.equal(runningTask.state, 'running');
    f.database.scheduler.cancel(runningTask.id, 'alice');
    const afterCancel = f.database.scheduler.find(runningTask.id)!;
    assert.equal(afterCancel.state, 'cancelled');
    assert.equal(f.database.jobs.find(runningTask.execution_job_id!)!.state, 'cancelled',
      'a pending advance job is cancelled in place by the request');
    assert.deepEqual(f.events(runningTask.id), ['submitted', 'dispatched', 'cancelled']);
    const blockedDownstream = f.taskOf(downstreamOfRunning);
    assert.equal(blockedDownstream.state, 'blocked');
    assert.match(blockedDownstream.blocked_reason ?? '', new RegExp(`上游取消: ${runningTask.id}`));
    assert.deepEqual(f.events(blockedDownstream.id), ['submitted', 'blocked', 'downstream_blocked']);
  } finally { f.dispose(); }
});

test('pause holds only undispatched tasks and never interrupts a running one; resume re-enters the order', () => {
  const f = fixture('wb-sched-pause-');
  try {
    const cmdb = f.seedProject('cmdb', 1);
    const monitor = f.seedProject('monitor', 2);
    const runningItem = f.seedItem(cmdb.id);
    const holdableItem = f.seedItem(monitor.id);
    f.database.scheduler.submit({ workItemId: runningItem, actor: 'alice' });
    const holdable = f.database.scheduler.submit({ workItemId: holdableItem, actor: 'alice' }).task;
    // Quota 1: the first task runs, the second stays runnable and holds the deferred slot.
    f.database.scheduler.runRound({ maxRunning: 1, actor: 'round', dispatch: f.realDispatch() });
    const runningTask = f.taskOf(runningItem);
    assert.equal(runningTask.state, 'running');

    // Pausing a running task is refused with the honest scope; the task keeps running untouched.
    assert.throws(() => f.database.scheduler.pause(runningTask.id, 'alice'), SchedulerStateError);
    assert.equal(f.database.scheduler.find(runningTask.id)!.state, 'running');

    // Pausing the deferred task holds it out of every future round; a repeat pause replays.
    const paused = f.database.scheduler.pause(holdable.id, 'alice');
    assert.equal(paused.replayed, false);
    assert.equal(f.database.scheduler.find(holdable.id)!.state, 'paused');
    assert.equal(f.database.scheduler.pause(holdable.id, 'bob').replayed, true);
    const held = f.database.scheduler.runRound({
      maxRunning: 4, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.equal(held.dispatched.length, 0, 'a paused task is never dispatched');

    // Resume returns it to runnable; a resume of anything else replays. The quota still holds it this round.
    const resumed = f.database.scheduler.resume(holdable.id, 'alice');
    assert.equal(resumed.replayed, false);
    assert.equal(f.database.scheduler.find(holdable.id)!.state, 'runnable');
    assert.equal(f.database.scheduler.resume(holdable.id, 'alice').replayed, true);
    const stillHeld = f.database.scheduler.runRound({
      maxRunning: 1, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.equal(stillHeld.dispatched.length, 0);
    assert.equal(f.database.scheduler.find(holdable.id)!.state, 'runnable');

    // The running task settles; the freed slot reaches the resumed task in the next round.
    f.settleRun(runningTask.id, 'succeeded');
    const dispatched = f.database.scheduler.runRound({
      maxRunning: 1, actor: 'round', dispatch: f.realDispatch(),
    });
    assert.deepEqual(dispatched.dispatched.map(entry => entry.taskId), [holdable.id]);
    assert.throws(() => f.database.scheduler.pause(holdable.id, 'alice'), SchedulerStateError,
      'a dispatched task cannot be paused');
  } finally { f.dispose(); }
});

test('the round is race-free across two repositories on one database: no double dispatch, no quota overrun', () => {
  const f = fixture('wb-sched-race-');
  try {
    const cmdb = f.seedProject('cmdb', 1);
    const items = Array.from({ length: 6 }, () => f.seedItem(cmdb.id));
    for (const item of items) f.database.scheduler.submit({ workItemId: item, actor: 'alice' });
    // Two repositories over the same connection share the transaction discipline: each round serializes on
    // the write lock, so the quota and the mutex never double-count.
    const left = new SchedulerRepository(f.database.connection, f.database.jobs);
    const right = new SchedulerRepository(f.database.connection, f.database.jobs);
    const first = left.runRound({ maxRunning: 1, actor: 'left', dispatch: f.realDispatch() });
    const second = right.runRound({ maxRunning: 1, actor: 'right', dispatch: f.realDispatch() });
    assert.equal(first.dispatched.length + second.dispatched.length, 1,
      'the per-project mutex keeps the second round out');
    const running = f.database.scheduler.list({ state: 'running' });
    assert.equal(running.length, 1);
    assert.equal(running[0]!.attempt_count, 1);
  } finally { f.dispose(); }
});
