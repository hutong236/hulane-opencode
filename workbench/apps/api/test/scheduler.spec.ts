import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';

const NOW = '2026-12-07T00:00:00.000Z';

/**
 * The scheduling HTTP surface of WB-018: an idempotent submission answers 201 then 200, the state and UUID
 * name lists are enforced with 400, an unknown task or work item is a 404, an illegal state move is a 409,
 * and no answer ever carries a repo_root or any other local path.
 */
function fixture(prefix: string) {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database });
  const projects: Record<string, string> = {};
  for (const [slug, name] of [['cmdb', 'CMDB'], ['monitoring', 'Monitoring']] as const) {
    projects[slug] = database.projects.create({ slug, name, repoRoot: `/tmp/${prefix}${slug}` }).id;
  }
  const requirement = database.requirements.create({
    requirementKey: 'REQ-916',
    content: {
      title: '跨项目调度', background: '背景', goal: '目标', scope: '范围',
      acceptanceCriteria: [{ id: 'AC-1', text: '调度提交可幂等' }], priority: 'high', risk: '低',
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const items: Record<string, string> = {};
  const seed = (key: string, projectId: string): string => {
    const id = randomUUID();
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)
    `).run(id, projectId, versionId, `sched-${key}`, NOW, NOW);
    items[key] = id;
    return id;
  };
  seed('a', projects.cmdb!);
  seed('b', projects.monitoring!);
  seed('c', projects.monitoring!);
  // A real frozen run plus a real queue job, the way the worker's own dispatch binds them.
  const dispatch = (): Parameters<typeof database.scheduler.runRound>[0]['dispatch'] => task => {
    const { definition } = database.workflows.createDefinition('sched-api-test', {
      steps: [{ key: 'work', kind: 'code', payload: { command: 'echo done' } }],
    });
    const { run } = database.workflows.createRun(definition.id, task.work_item_id);
    const { job } = database.jobs.enqueue({
      kind: 'workflow.advance', projectId: task.project_id,
      idempotencyKey: `wf-adv-${run.id}-api`, workflowRunId: run.id,
    });
    return { runId: run.id, jobId: job.id };
  };
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const response = await app.inject({
      method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    return {
      status: response.statusCode,
      json: <T = any>() => response.json() as T,
      body: response.body,
    };
  };
  return {
    app, database, projects, items, seed, versionId, dispatch, call,
    dispose: async () => { await app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

test('submission answers 201 then replays 200 with the same row and no second audit', async (t) => {
  const f = fixture('wb-sched-api-submit-');
  try {
    const first = await f.call('POST', '/api/scheduler/tasks',
      { workItemId: f.items.a!, actor: 'alice', priority: 5 });
    assert.equal(first.status, 201);
    const task = first.json();
    assert.equal(task.state, 'runnable');
    assert.equal(task.priority, 5);
    assert.equal(task.project_id, f.projects.cmdb);
    assert.ok(typeof task.dag_snapshot_sha256 === 'string' && task.dag_snapshot_sha256.length === 64);

    const replay = await f.call('POST', '/api/scheduler/tasks',
      { workItemId: f.items.a!, actor: 'bob', priority: 99 });
    assert.equal(replay.status, 200);
    assert.equal(replay.json().id, task.id, 'the replay is the same scheduling row');
    assert.equal(replay.json().priority, 5, 'a replay changes nothing');
    const detail = await f.call('GET', `/api/scheduler/tasks/${task.id}`);
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.json().events.map((event: { action: string }) => event.action), ['submitted'],
      'no second submission audit');
    const list = await f.call('GET', '/api/scheduler/tasks');
    assert.equal(list.json().tasks.length, 1);
  } finally { await f.dispose(); }
});

test('invalid submissions are refused with 400 or 404 and nothing is written', async (t) => {
  const f = fixture('wb-sched-api-invalid-');
  try {
    const cases: Array<[string, Record<string, unknown>, number]> = [
      ['non-UUID work item', { workItemId: 'not-a-uuid', actor: 'alice' }, 400],
      ['missing work item', { actor: 'alice' }, 400],
      ['missing actor', { workItemId: f.items.a! }, 400],
      ['blank actor', { workItemId: f.items.a!, actor: '   ' }, 400],
      ['overlong actor', { workItemId: f.items.a!, actor: 'a'.repeat(101) }, 400],
      ['priority above 100', { workItemId: f.items.a!, actor: 'alice', priority: 101 }, 400],
      ['non-integer priority', { workItemId: f.items.a!, actor: 'alice', priority: 1.5 }, 400],
      ['unknown work item', { workItemId: randomUUID(), actor: 'alice' }, 404],
    ];
    for (const [name, payload, expected] of cases) {
      const response = await f.call('POST', '/api/scheduler/tasks', payload);
      assert.equal(response.status, expected, name);
    }
    assert.equal(f.database.scheduler.list().length, 0, 'no scheduling row was written');
  } finally { await f.dispose(); }
});

test('the list and detail endpoints validate the name lists and answer with tasks and timelines', async (t) => {
  const f = fixture('wb-sched-api-read-');
  try {
    const { task } = f.database.scheduler.submit({ workItemId: f.items.a!, actor: 'alice' });
    f.database.scheduler.submit({ workItemId: f.items.b!, actor: 'alice' });

    const all = await f.call('GET', '/api/scheduler/tasks');
    assert.equal(all.status, 200);
    assert.equal(all.json().tasks.length, 2);
    const byState = await f.call('GET', '/api/scheduler/tasks?state=runnable');
    assert.equal(byState.status, 200);
    assert.equal(byState.json().tasks.length, 2);
    const byProject = await f.call('GET', `/api/scheduler/tasks?projectId=${f.projects.monitoring}`);
    assert.equal(byProject.status, 200);
    assert.deepEqual(byProject.json().tasks.map((row: { work_item_id: string }) => row.work_item_id), [f.items.b]);
    const byBadState = await f.call('GET', '/api/scheduler/tasks?state=teleported');
    assert.equal(byBadState.status, 400);
    const byBadProject = await f.call('GET', '/api/scheduler/tasks?projectId=not-a-uuid');
    assert.equal(byBadProject.status, 400);

    const detail = await f.call('GET', `/api/scheduler/tasks/${task.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json().task.id, task.id);
    assert.deepEqual(detail.json().events.map((event: { action: string }) => event.action), ['submitted']);
    const unknown = await f.call('GET', `/api/scheduler/tasks/${randomUUID()}`);
    assert.equal(unknown.status, 404);
    const malformed = await f.call('GET', '/api/scheduler/tasks/not-a-uuid');
    assert.equal(malformed.status, 400);
  } finally { await f.dispose(); }
});

test('cancel, pause, resume and retry move the task; illegal moves answer 409 and repeats replay 200', async (t) => {
  const f = fixture('wb-sched-api-actions-');
  try {
    // Pause a runnable task, then resume it: 200 each way, the second pause a 200 replay.
    const { task: pausable } = f.database.scheduler.submit({ workItemId: f.items.a!, actor: 'alice' });
    const paused = await f.call('POST', `/api/scheduler/tasks/${pausable.id}/pause`, { actor: 'alice' });
    assert.equal(paused.status, 200);
    assert.equal(paused.json().task.state, 'paused');
    assert.equal((await f.call('POST', `/api/scheduler/tasks/${pausable.id}/pause`, { actor: 'alice' })).status, 200);
    const resumed = await f.call('POST', `/api/scheduler/tasks/${pausable.id}/resume`, { actor: 'alice' });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json().task.state, 'runnable');

    // A dispatched (running) task refuses the pause with the honest 409.
    const { task: runner } = f.database.scheduler.submit({ workItemId: f.items.b!, actor: 'alice' });
    f.database.scheduler.runRound({ maxRunning: 4, actor: 'round', dispatch: f.dispatch() });
    assert.equal(f.database.scheduler.find(runner.id)!.state, 'running');
    const refused = await f.call('POST', `/api/scheduler/tasks/${runner.id}/pause`, { actor: 'alice' });
    assert.equal(refused.status, 409);
    assert.equal(refused.json().reason, 'scheduler_state');
    assert.equal(f.database.scheduler.find(runner.id)!.state, 'running', 'the refusal changed nothing');

    // The run fails; the round settles the task failed; the retry answers 200 twice (real then replay).
    const runId = f.database.scheduler.find(runner.id)!.workflow_run_id!;
    f.database.connection.prepare('UPDATE workflow_runs SET status = ? WHERE id = ?').run('failed', runId);
    f.database.scheduler.runRound({ maxRunning: 4, actor: 'round', dispatch: f.dispatch() });
    assert.equal(f.database.scheduler.find(runner.id)!.state, 'failed');
    const retried = await f.call('POST', `/api/scheduler/tasks/${runner.id}/retry`, { actor: 'alice' });
    assert.equal(retried.status, 200);
    assert.equal(retried.json().task.state, 'runnable');
    const retriedAgain = await f.call('POST', `/api/scheduler/tasks/${runner.id}/retry`, { actor: 'alice' });
    assert.equal(retriedAgain.status, 200);
    assert.equal(retriedAgain.json().task.state, 'runnable', 'the repeat retry is a replay, not a second dispatch');
    const retryEvents = await f.call('GET', `/api/scheduler/tasks/${runner.id}`);
    assert.deepEqual(
      retryEvents.json().events.map((event: { action: string }) => event.action).filter((a: string) => a === 'retried'),
      ['retried'], 'exactly one retry audit');

    // Cancelling the still-runnable pausable task terminates it; a repeat cancel replays 200.
    const cancelled = await f.call('POST', `/api/scheduler/tasks/${pausable.id}/cancel`, { actor: 'alice' });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.json().task.state, 'cancelled');
    const cancelledAgain = await f.call('POST', `/api/scheduler/tasks/${pausable.id}/cancel`, { actor: 'alice' });
    assert.equal(cancelledAgain.status, 200);
    assert.equal(cancelledAgain.json().task.state, 'cancelled');

    // An unknown task id is a 404 on every action route; a malformed id is a 400; a missing actor is a 400.
    for (const action of ['cancel', 'pause', 'resume', 'retry']) {
      const unknown = await f.call('POST', `/api/scheduler/tasks/${randomUUID()}/${action}`, { actor: 'alice' });
      assert.equal(unknown.status, 404, action);
      assert.ok(!unknown.body.includes('/tmp/'), 'a 404 must not leak a local path');
      const malformed = await f.call('POST', `/api/scheduler/tasks/not-a-uuid/${action}`, { actor: 'alice' });
      assert.equal(malformed.status, 400, action);
      const noActor = await f.call('POST', `/api/scheduler/tasks/${pausable.id}/${action}`, {});
      assert.equal(noActor.status, 400, action);
    }
  } finally { await f.dispose(); }
});

test('no scheduling answer ever carries a repo_root or a local path', async (t) => {
  const f = fixture('wb-sched-api-paths-');
  try {
    const { task } = f.database.scheduler.submit({ workItemId: f.items.a!, actor: 'alice' });
    const bodies: string[] = [];
    const submitted = await f.call('POST', '/api/scheduler/tasks', { workItemId: f.items.b!, actor: 'alice' });
    bodies.push(submitted.body);
    const list = await f.call('GET', '/api/scheduler/tasks');
    bodies.push(list.body);
    const filtered = await f.call('GET', `/api/scheduler/tasks?projectId=${f.projects.cmdb}`);
    bodies.push(filtered.body);
    const detail = await f.call('GET', `/api/scheduler/tasks/${task.id}`);
    bodies.push(detail.body);
    for (const action of ['cancel', 'pause', 'resume', 'retry']) {
      const moved = await f.call('POST', `/api/scheduler/tasks/${task.id}/${action}`, { actor: 'alice' });
      bodies.push(moved.body);
    }
    bodies.push(JSON.stringify(await f.call('GET', '/api/scheduler/tasks', undefined)));
    for (const body of bodies) {
      assert.ok(!body.includes('repo_root'), 'no answer names the repo_root field');
      assert.ok(!body.includes('/tmp/'), 'no answer carries a local path');
    }
  } finally { await f.dispose(); }
});
