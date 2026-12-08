import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CrossProjectScheduler, DEFAULT_MAX_RUNNING, MAX_SCHEDULER_RUNNING, WorkbenchDatabase,
} from '../src/index.ts';

const NOW = '2026-12-05T00:00:00.000Z';
const AT = new Date('2026-12-05T00:00:10.000Z');
const LEASE_DEADLINE = '2026-12-05T00:10:00.000Z';

interface SeedItemOptions {
  status?: string;
  priority?: number;
  createdAt?: string;
}

/**
 * The scheduling scaffold: three projects (P1/P2/P3), one requirement version and direct-seeded execution work
 * items, dependency edges, runs, jobs and workspaces — the rows WB-008/WB-016/WB-017 leave behind.
 */
function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const projects: Record<string, string> = {};
  for (const [slug, name] of [['p1', '项目一'], ['p2', '项目二'], ['p3', '项目三'], ['p4', '项目四']] as const) {
    projects[slug] = database.projects.create({ slug, name, repoRoot: `/tmp/${prefix}${slug}` }).id;
  }
  const requirement = database.requirements.create({
    requirementKey: 'REQ-918',
    content: {
      title: '跨项目并发调度', background: '背景', goal: '目标', scope: '范围',
      acceptanceCriteria: [{ id: 'AC-1', text: '并发可控' }], priority: 'high', risk: '低',
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const scheduler = new CrossProjectScheduler(database.connection);
  const items: Record<string, string> = {};

  const seedItem = (key: string, projectId: string, options: SeedItemOptions = {}): string => {
    const id = randomUUID();
    const payload: Record<string, unknown> = { subtask_id: `subtask-${key}`, title: `工作项 ${key}` };
    if (options.priority !== undefined) payload.priority = options.priority;
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, payload_json,
        revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(id, projectId, versionId, `subtask-${key}`, options.status ?? 'queued',
      JSON.stringify(payload), options.createdAt ?? NOW, options.createdAt ?? NOW);
    items[key] = id;
    return id;
  };

  const seedEdge = (workItemId: string, dependsOnId: string): void => {
    database.connection.prepare(
      'INSERT INTO work_item_dependencies(work_item_id, depends_on_id, created_at) VALUES (?, ?, ?)',
    ).run(workItemId, dependsOnId, NOW);
  };

  let definitionId: string | null = null;
  const seedRun = (workItemId: string, status: string): string => {
    if (definitionId === null) {
      definitionId = randomUUID();
      database.connection.prepare(`
        INSERT INTO workflow_definitions(id, name, version, schema_json, schema_sha256, created_at)
        VALUES (?, 'scheduler-test', 1, '{"steps":[]}', ?, ?)
      `).run(definitionId, 'a'.repeat(64), NOW);
    }
    const runId = randomUUID();
    database.connection.prepare(`
      INSERT INTO workflow_runs(id, definition_id, work_item_id, status, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(runId, definitionId, workItemId, status, NOW);
    return runId;
  };

  const seedJob = (
    projectId: string, createdAt: string,
    options: { state?: string; workItemId?: string; key?: string } = {},
  ): string => {
    const state = options.state ?? 'pending';
    const runId = options.workItemId === undefined ? null : seedRun(options.workItemId, 'running');
    const running = state === 'running';
    const id = randomUUID();
    database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, workflow_run_id, idempotency_key, state, payload_json,
        created_at, updated_at, lease_owner, lease_expires_at)
      VALUES (?, 'opencode.run', ?, ?, ?, ?, '{}', ?, ?, ?, ?)
    `).run(id, projectId, runId, options.key ?? `scheduler-${randomUUID()}`.slice(0, 60), state,
      createdAt, createdAt, running ? 'worker-1' : null, running ? LEASE_DEADLINE : null);
    return id;
  };

  const seedWorkspace = (
    workItemId: string, projectId: string, state: string,
    input: { path?: string | null } = {},
  ): string => {
    const id = randomUUID();
    const ready = state === 'ready' || state === 'in_use';
    database.connection.prepare(`
      INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root,
        worktree_path, branch, base_sha, head_sha, state, created_at, updated_at)
      VALUES (?, ?, ?, 'REQ-918', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, workItemId, `/tmp/${prefix}`, ready ? (input.path ?? `/tmp/${id}`) : null,
      ready ? 'hulane/REQ-918' : null, ready ? 'a'.repeat(40) : null, ready ? 'b'.repeat(40) : null,
      state, NOW, NOW);
    return id;
  };

  const setStatus = (workItemId: string, status: string): void => {
    database.connection.prepare('UPDATE work_items SET status = ? WHERE id = ?').run(status, workItemId);
  };

  return {
    dir, database, scheduler, projects, items, versionId,
    seedItem, seedEdge, seedRun, seedJob, seedWorkspace, setStatus,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('independent projects run in parallel, the plan is deterministic and it writes nothing', (t) => {
  const f = fixture('wb-sched-parallel-');
  try {
    // An empty database answers an empty plan with the default quota.
    const empty = f.scheduler.plan({ now: AT });
    assert.deepEqual({ ready: empty.ready, items: empty.items, decisions: empty.decisions, locks: empty.project_locks },
      { ready: [], items: [], decisions: [], locks: [] });
    assert.deepEqual(empty.quota, { max_running: DEFAULT_MAX_RUNNING, running: 0, available: DEFAULT_MAX_RUNNING });
    assert.equal(empty.generated_at, AT.toISOString());

    f.seedItem('a', f.projects.p1, { createdAt: '2026-12-05T00:00:01.000Z' });
    f.seedItem('b', f.projects.p2, { createdAt: '2026-12-05T00:00:02.000Z' });
    f.seedItem('c', f.projects.p3, { createdAt: '2026-12-05T00:00:03.000Z' });
    const first = f.scheduler.plan({ now: AT });
    assert.deepEqual(first.ready, [f.items.a, f.items.b, f.items.c]);
    assert.deepEqual(first.items.map(item => [item.id, item.state, item.blocked_reasons]),
      [[f.items.a, 'runnable', []], [f.items.b, 'runnable', []], [f.items.c, 'runnable', []]]);
    assert.deepEqual(first.decisions.map(decision => [decision.work_item_id, decision.decision, decision.reason]),
      [[f.items.a, 'dispatch', 'dispatch'], [f.items.b, 'dispatch', 'dispatch'],
        [f.items.c, 'dispatch', 'dispatch']]);
    assert.ok(first.decisions.every(decision => decision.at === AT.toISOString()));
    // A second read of the same snapshot answers the same plan: retries never duplicate anything.
    assert.deepEqual(f.scheduler.plan({ now: AT }), first);
    const jobs = (f.database.connection.prepare('SELECT COUNT(*) AS n FROM jobs').get() as { n: number }).n;
    const runs = (f.database.connection.prepare('SELECT COUNT(*) AS n FROM workflow_runs').get() as { n: number }).n;
    assert.deepEqual([jobs, runs], [0, 0]);
  } finally { f.dispose(); }
});

test('a dependent item waits for its predecessor and becomes runnable when the chain completes', (t) => {
  const f = fixture('wb-sched-depends-');
  try {
    f.seedItem('a', f.projects.p1);
    f.seedItem('b', f.projects.p2);
    f.seedItem('c', f.projects.p3);
    f.seedEdge(f.items.a, f.items.b);
    f.seedEdge(f.items.c, f.items.a);

    const waiting = f.scheduler.plan({ now: AT });
    assert.deepEqual(waiting.ready, [f.items.b]);
    const byId = new Map(waiting.items.map(item => [item.id, item]));
    assert.deepEqual([byId.get(f.items.a)!.state, byId.get(f.items.a)!.blocked_reasons,
      byId.get(f.items.a)!.blocked_by], ['blocked', ['dependency_pending'], [f.items.b]]);
    assert.deepEqual([byId.get(f.items.c)!.state, byId.get(f.items.c)!.blocked_reasons],
      ['blocked', ['dependency_pending']]);
    assert.deepEqual(waiting.decisions.filter(decision => decision.decision === 'defer')
      .map(decision => [decision.work_item_id, decision.reason]),
      [[f.items.a, 'dependency_pending'], [f.items.c, 'dependency_pending']]);

    f.setStatus(f.items.b, 'completed');
    const second = f.scheduler.plan({ now: AT });
    assert.deepEqual(second.ready, [f.items.a]);
    assert.equal(second.items.find(item => item.id === f.items.c)!.state, 'blocked');

    f.setStatus(f.items.a, 'completed');
    const third = f.scheduler.plan({ now: AT });
    assert.deepEqual(third.ready, [f.items.c]);
    assert.equal(third.items.find(item => item.id === f.items.c)!.state, 'runnable');
  } finally { f.dispose(); }
});

test('failed, cancelled and waiting-approval predecessors block downstream items transitively', (t) => {
  const f = fixture('wb-sched-failed-');
  try {
    f.seedItem('failed', f.projects.p1, { status: 'failed' });
    f.seedItem('afterFailed', f.projects.p2);
    f.seedItem('grandchild', f.projects.p3);
    f.seedEdge(f.items.afterFailed, f.items.failed);
    f.seedEdge(f.items.grandchild, f.items.afterFailed);
    f.seedItem('cancelled', f.projects.p1, { status: 'cancelled' });
    f.seedItem('afterCancelled', f.projects.p2);
    f.seedEdge(f.items.afterCancelled, f.items.cancelled);
    // A run status outranks the still-queued handover row: the stored failure is the truth.
    f.seedItem('runFailed', f.projects.p3);
    f.seedRun(f.items.runFailed, 'failed');
    f.seedItem('afterRunFailed', f.projects.p4);
    f.seedEdge(f.items.afterRunFailed, f.items.runFailed);
    // An approval pause is a wait, not a failure; downstream still names the pause.
    f.seedItem('gated', f.projects.p1);
    f.seedRun(f.items.gated, 'waiting_approval');
    f.seedItem('afterGated', f.projects.p2);
    f.seedEdge(f.items.afterGated, f.items.gated);
    // Inserted in the reverse of the chain order: transitivity must not depend on the stored row order.
    f.seedItem('deepGrandchild', f.projects.p4);
    f.seedItem('deepMiddle', f.projects.p3);
    f.seedItem('deepFailed', f.projects.p2, { status: 'failed' });
    f.seedEdge(f.items.deepGrandchild, f.items.deepMiddle);
    f.seedEdge(f.items.deepMiddle, f.items.deepFailed);

    const plan = f.scheduler.plan({ now: AT });
    const byId = new Map(plan.items.map(item => [item.id, item]));
    assert.deepEqual([byId.get(f.items.runFailed)!.state, byId.get(f.items.gated)!.state],
      ['failed', 'waiting_approval']);
    assert.deepEqual(byId.get(f.items.afterFailed)!.blocked_reasons, ['dependency_failed']);
    assert.deepEqual(byId.get(f.items.grandchild)!.blocked_reasons, ['dependency_failed']);
    assert.deepEqual(byId.get(f.items.afterCancelled)!.blocked_reasons, ['dependency_cancelled']);
    assert.deepEqual(byId.get(f.items.afterRunFailed)!.blocked_reasons, ['dependency_failed']);
    assert.deepEqual(byId.get(f.items.afterGated)!.blocked_reasons, ['dependency_waiting_approval']);
    assert.deepEqual(byId.get(f.items.deepMiddle)!.blocked_reasons, ['dependency_failed']);
    assert.deepEqual(byId.get(f.items.deepGrandchild)!.blocked_reasons, ['dependency_failed']);
    assert.deepEqual(plan.ready, []);
    assert.deepEqual(plan.decisions.filter(decision => decision.decision === 'defer')
      .map(decision => decision.reason).sort(),
      ['dependency_cancelled', 'dependency_failed', 'dependency_failed', 'dependency_failed',
        'dependency_failed', 'dependency_failed', 'dependency_waiting_approval']);
  } finally { f.dispose(); }
});

test('a stored dependency cycle fails closed instead of dispatching or looping', (t) => {
  const f = fixture('wb-sched-cycle-');
  try {
    f.seedItem('a', f.projects.p1);
    f.seedItem('b', f.projects.p2);
    f.seedEdge(f.items.a, f.items.b);
    f.seedEdge(f.items.b, f.items.a);
    const plan = f.scheduler.plan({ now: AT });
    assert.deepEqual(plan.ready, []);
    assert.deepEqual(plan.items.map(item => item.blocked_reasons),
      [['dependency_cycle'], ['dependency_cycle']]);
  } finally { f.dispose(); }
});

test('the project write lock admits one item per project and names the holder', (t) => {
  const f = fixture('wb-sched-lock-');
  try {
    f.seedItem('first', f.projects.p1, { createdAt: '2026-12-05T00:00:01.000Z' });
    f.seedItem('second', f.projects.p1, { createdAt: '2026-12-05T00:00:02.000Z' });
    f.seedItem('other', f.projects.p2, { createdAt: '2026-12-05T00:00:03.000Z' });
    const plan = f.scheduler.plan({ now: AT });
    assert.deepEqual(plan.ready, [f.items.first, f.items.other]);
    const second = plan.items.find(item => item.id === f.items.second)!;
    assert.deepEqual([second.state, second.blocked_reasons, second.blocked_by],
      ['blocked', ['project_write_lock'], [f.items.first]]);
    assert.deepEqual(plan.project_locks.filter(lock => lock.project_id === f.projects.p1)
      .map(lock => [lock.currently_held, lock.running_job_ids]), [[false, []]]);
  } finally { f.dispose(); }
});

test('a running job holds its project and consumes the global quota', (t) => {
  const f = fixture('wb-sched-quota-');
  try {
    f.seedItem('running', f.projects.p1);
    f.seedItem('sameProject', f.projects.p1);
    f.seedItem('otherProject', f.projects.p2);
    f.seedItem('thirdProject', f.projects.p3);
    const jobId = f.seedJob(f.projects.p1, '2026-12-05T00:00:05.000Z',
      { state: 'running', workItemId: f.items.running });

    const oneSlot = f.scheduler.plan({ maxRunning: 2, now: AT });
    assert.deepEqual(oneSlot.quota, { max_running: 2, running: 1, available: 1 });
    assert.deepEqual(oneSlot.ready, [f.items.otherProject]);
    const byId = new Map(oneSlot.items.map(item => [item.id, item]));
    assert.equal(byId.get(f.items.running)!.state, 'running');
    assert.deepEqual([byId.get(f.items.sameProject)!.blocked_reasons,
      byId.get(f.items.sameProject)!.blocked_by], [['project_write_lock'], [f.items.running]]);
    assert.deepEqual(byId.get(f.items.thirdProject)!.blocked_reasons, ['global_quota']);
    const p1Lock = oneSlot.project_locks.find(lock => lock.project_id === f.projects.p1)!;
    assert.deepEqual([p1Lock.currently_held, p1Lock.running_job_ids, p1Lock.running_work_item_ids],
      [true, [jobId], [f.items.running]]);

    const noSlot = f.scheduler.plan({ maxRunning: 1, now: AT });
    assert.deepEqual(noSlot.quota, { max_running: 1, running: 1, available: 0 });
    assert.deepEqual(noSlot.ready, []);
    assert.deepEqual(noSlot.items.find(item => item.id === f.items.otherProject)!.blocked_reasons,
      ['global_quota']);

    for (const invalid of [0, MAX_SCHEDULER_RUNNING + 1, 2.5, Number.NaN]) {
      assert.throws(() => f.scheduler.plan({ maxRunning: invalid }), /maxRunning is between 1 and 32/);
    }
  } finally { f.dispose(); }
});

test('priority wins and equal priorities rotate between projects for fairness', (t) => {
  const f = fixture('wb-sched-fair-');
  try {
    f.seedItem('p1', f.projects.p1, { priority: 50 });
    f.seedItem('p2', f.projects.p2, { priority: 50 });
    f.seedItem('p3', f.projects.p3, { priority: 50 });
    // P1 was the most recent project to receive a job, P2 before it, P3 never: P3 → P2 → P1.
    f.seedJob(f.projects.p1, '2026-12-05T00:00:03.000Z');
    f.seedJob(f.projects.p2, '2026-12-05T00:00:01.000Z');
    assert.deepEqual(f.scheduler.plan({ now: AT }).ready, [f.items.p3, f.items.p2, f.items.p1]);

    f.database.connection.prepare('UPDATE work_items SET payload_json = ? WHERE id = ?')
      .run(JSON.stringify({ title: 'P1 高优先级', priority: 90 }), f.items.p1);
    assert.deepEqual(f.scheduler.plan({ now: AT }).ready, [f.items.p1, f.items.p3, f.items.p2]);

    // Boundary payloads: 0 is legal, 101 falls back to the default 50 rather than being clamped silently.
    f.database.connection.prepare('UPDATE work_items SET payload_json = ? WHERE id = ?')
      .run(JSON.stringify({ title: 'P2 低优先级', priority: 0 }), f.items.p2);
    f.database.connection.prepare('UPDATE work_items SET payload_json = ? WHERE id = ?')
      .run(JSON.stringify({ title: 'P3 越界优先级', priority: 101 }), f.items.p3);
    const items = new Map(f.scheduler.plan({ now: AT }).items.map(item => [item.id, item]));
    assert.deepEqual([items.get(f.items.p2)!.priority, items.get(f.items.p3)!.priority], [0, 50]);
  } finally { f.dispose(); }
});

test('a handover that is not queued is blocked and produces no dispatch decision', (t) => {
  const f = fixture('wb-sched-not-queued-');
  try {
    f.seedItem('draft', f.projects.p1, { status: 'draft' });
    f.seedItem('confirmed', f.projects.p2, { status: 'confirmed' });
    const plan = f.scheduler.plan({ now: AT });
    assert.deepEqual(plan.ready, []);
    assert.deepEqual(plan.items.map(item => [item.state, item.blocked_reasons]),
      [['blocked', ['not_queued']], ['blocked', ['not_queued']]]);
    assert.deepEqual(plan.decisions, []);
  } finally { f.dispose(); }
});

test('a workspace that is preparing, broken or in use never receives another writer', (t) => {
  const f = fixture('wb-sched-workspace-');
  try {
    f.seedItem('preparing', f.projects.p1);
    f.seedWorkspace(f.items.preparing, f.projects.p1, 'preparing');
    f.seedItem('broken', f.projects.p2);
    f.seedWorkspace(f.items.broken, f.projects.p2, 'needs_attention');
    f.seedItem('inUse', f.projects.p3);
    f.seedWorkspace(f.items.inUse, f.projects.p3, 'in_use');
    f.seedItem('sameProjectAsInUse', f.projects.p3);
    f.seedItem('ready', f.projects.p4);
    f.seedWorkspace(f.items.ready, f.projects.p4, 'ready');

    const plan = f.scheduler.plan({ now: AT });
    assert.deepEqual(plan.ready, [f.items.ready]);
    const byId = new Map(plan.items.map(item => [item.id, item]));
    assert.deepEqual(byId.get(f.items.preparing)!.blocked_reasons, ['workspace_preparing']);
    assert.deepEqual(byId.get(f.items.broken)!.blocked_reasons, ['workspace_needs_attention']);
    assert.deepEqual(byId.get(f.items.inUse)!.blocked_reasons, ['workspace_in_use']);
    assert.deepEqual([byId.get(f.items.sameProjectAsInUse)!.blocked_reasons,
      byId.get(f.items.sameProjectAsInUse)!.blocked_by], [['project_write_lock'], [f.items.inUse]]);
    assert.equal(byId.get(f.items.ready)!.workspace_state, 'ready');
    assert.deepEqual(plan.decisions.filter(decision => decision.decision === 'defer')
      .map(decision => decision.reason),
      ['workspace_preparing', 'workspace_needs_attention', 'workspace_in_use', 'project_write_lock']);
  } finally { f.dispose(); }
});
