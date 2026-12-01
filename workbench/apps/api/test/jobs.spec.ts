import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase, type RequirementContent } from '@hulane/workbench-database';
import { WorkerRuntime } from '@hulane/workbench-worker';
import { buildApp } from '../src/app.js';
import { createWorkflowAdvanceHandler } from '@hulane/workbench-worker';

const content: RequirementContent = {
  title: 't', background: '', goal: '', scope: '', priority: 'high', risk: '',
  environment: '扩容依赖 MySQL', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
};

/**
 * The whole WB-012 stack in one fixture: the API, the database it shares, and a real Worker runtime claiming
 * through `turn()` — the acceptance shape of "the page closed and the job kept running", with the page simply
 * absent from the start.
 */
function fixture() {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'wb-jobs-api-'));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const cmdbRoot = join(temp, 'cmdb');
  mkdirSync(cmdbRoot, { recursive: true });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(cmdbRoot) });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-701',
    content: {
      title: 't', background: '', goal: '', scope: '', priority: 'high', risk: '',
      environment: '扩容依赖 MySQL', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const app = buildApp({ database });
  const worker = new WorkerRuntime({ workerId: 'api-test-worker', pollIntervalMs: 50, database });
  worker.handle('workbench.echo', async job => ({
    outcome: 'succeeded',
    result: { echoed: job.payload, workedAt: new Date().toISOString() },
  }));
  // The list test's kinds claim nothing fancy — they just need a handler so a claim settles them.
  worker.handle('k1', async job => ({ outcome: 'succeeded', result: { kind: job.kind } }));
  worker.handle('k2', async job => ({ outcome: 'succeeded', result: { kind: job.kind } }));
  // The workflow engine rides the same queue: the fixture's worker advances runs like the process would.
  worker.handle('workflow.advance', createWorkflowAdvanceHandler(database));
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const response = await app.inject({
      method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    return { status: response.statusCode, json: <T = any>() => response.json() as T };
  };
  return {
    app, database, cmdb, versionId, worker, call,
    dispose: async () => { await worker.stop(); await app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

test('enqueue over HTTP, the worker turns, the page was never there', async (t) => {
  const f = fixture();
  try {
    const created = await f.call('POST', '/api/jobs', {
      kind: 'workbench.echo', projectId: f.cmdb.id, idempotencyKey: 'api-key-echo-01',
      payload: { n: 5 },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json().state, 'pending');
    // The retried submit replays to the same job.
    const replay = await f.call('POST', '/api/jobs', {
      kind: 'workbench.echo', projectId: f.cmdb.id, idempotencyKey: 'api-key-echo-01', payload: { n: 9 },
    });
    assert.deepEqual([replay.status, replay.json().id], [200, created.json().id]);
    // The worker — a separate runtime the page knows nothing about — finishes it.
    await f.worker.turn();
    const read = await f.call('GET', `/api/jobs/${created.json().id}`);
    assert.deepEqual([read.json().job.state, read.json().job.result.echoed], ['succeeded', { n: 5 }]);
    assert.deepEqual(read.json().attempts.map((row: { worker_id: string }) => row.worker_id), ['api-test-worker']);
  } finally { await f.dispose(); }
});

test('the list filters by project and state; one job reads with its attempts', async (t) => {
  const f = fixture();
  try {
    await f.call('POST', '/api/jobs', { kind: 'k1', projectId: f.cmdb.id, idempotencyKey: 'api-key-k1-0001' });
    await f.call('POST', '/api/jobs', { kind: 'k2', projectId: f.cmdb.id, idempotencyKey: 'api-key-k2-0001' });
    // The turn claims the oldest and settles it synchronously: one succeeded, one still pending — the
    // per-project mutex left the second untouched. `state=running` is a live window this fast handler
    // never shows, so the settled truth is what the filter proves.
    await f.worker.turn();
    const pending = await f.call('GET', `/api/jobs?projectId=${f.cmdb.id}&state=pending`);
    assert.equal(pending.json().jobs.length, 1);
    const settled = await f.call('GET', `/api/jobs?state=succeeded,failed`);
    assert.equal(settled.json().jobs.length, 1);
    assert.notEqual(pending.json().jobs[0].kind, settled.json().jobs[0].kind);
    const bad = await f.call('GET', '/api/jobs?state=nonsense');
    assert.equal(bad.status, 400);
    const missing = await f.call('GET', '/api/jobs/00000000-0000-0000-0000-000000000000');
    assert.equal(missing.status, 404);
  } finally { await f.dispose(); }
});

test('cancel and approve over HTTP drive the state machine the worker honors', async (t) => {
  const f = fixture();
  try {
    // A pending job cancels at once and is never handed to the worker.
    const p = await f.call('POST', '/api/jobs', { kind: 'k1', projectId: f.cmdb.id, idempotencyKey: 'api-key-c1-0001' });
    const cancelled = await f.call('POST', `/api/jobs/${p.json().id}/cancel`);
    assert.equal(cancelled.json().state, 'cancelled');
    await f.worker.turn();
    const after = await f.call('GET', `/api/jobs/${p.json().id}`);
    assert.equal(after.json().job.state, 'cancelled');

    // A gate-paused job is approved over HTTP and then finishes on the worker's next turn.
    const worker = new WorkerRuntime({ workerId: 'gate-worker', pollIntervalMs: 50, database: f.database });
    worker.handle('k2', async () => ({ outcome: 'waiting_approval', reason: '需要确认' }));
    try {
      const g = await f.call('POST', '/api/jobs', { kind: 'k2', projectId: f.cmdb.id, idempotencyKey: 'api-key-g1-0001' });
      await worker.turn();
      assert.equal((await f.call('GET', `/api/jobs/${g.json().id}`)).json().job.state, 'waiting_approval');
      const approved = await f.call('POST', `/api/jobs/${g.json().id}/approve`);
      assert.equal(approved.json().state, 'pending');
      worker.handle('k2', async job => ({ outcome: 'succeeded', result: { after: job.kind } }));
      await worker.turn();
      const done = await f.call('GET', `/api/jobs/${g.json().id}`);
      assert.equal(done.json().job.state, 'succeeded');
    } finally { await worker.stop(); }

    // An unknown job answers 404 for both actions.
    assert.equal((await f.call('POST', '/api/jobs/00000000-0000-0000-0000-000000000000/cancel')).status, 404);
    assert.equal((await f.call('POST', '/api/jobs/00000000-0000-0000-0000-000000000000/approve')).status, 404);
    void content;
  } finally { await f.dispose(); }
});

test('the echo helper enqueues the built-in kind a page can poll', async (t) => {
  const f = fixture();
  try {
    const created = await f.call('POST', '/api/jobs/echo', { projectId: f.cmdb.id, payload: { hello: '工作台' } });
    assert.equal(created.status, 201);
    assert.equal(created.json().kind, 'workbench.echo');
    await f.worker.turn();
    const read = await f.call('GET', `/api/jobs/${created.json().id}`);
    assert.equal(read.json().job.state, 'succeeded');
    assert.deepEqual(read.json().job.result.echoed, { hello: '工作台' });
    // A repeated submit with the same idempotency key replays to the same job.
    const again = await f.call('POST', '/api/jobs/echo', {
      projectId: f.cmdb.id, payload: {}, idempotencyKey: (created.json() as { idempotency_key: string }).idempotency_key,
    });
    assert.deepEqual([again.status, again.json().id], [200, created.json().id]);
  } finally { await f.dispose(); }
});

test('the workflow API: define, start a run, the advance rides the queue, the gate decides', async (t) => {
  const f = fixture();
  try {
    const defined = await f.call('POST', '/api/workflows', {
      name: 'hulane-dev', document: { steps: [
        { key: 'intake', kind: 'intake' },
        { key: 'gate', kind: 'gate', dependsOn: ['intake'], payload: { gate_kind: 'approval' } },
        { key: 'verify', kind: 'test', dependsOn: ['gate'], payload: { command: 'node --version' }, timeoutMs: 30000 },
      ] },
    });
    assert.equal(defined.status, 201);
    const definition = defined.json();
    const invalid = await f.call('POST', '/api/workflows', {
      name: 'hulane-dev', document: { steps: [{ key: 'BAD', kind: 'intake' }] },
    });
    assert.equal(invalid.status, 400);
    assert.ok(Array.isArray(invalid.json().errors));
    // A run needs an execution work item; create it the way the scaffold stores them.
    const itemId = 'c1c1c1c1-0000-4000-8000-000000000001';
    f.database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, 'wb-013-api-1', '{}', ?, ?)
    `).run(itemId, f.cmdb.id, f.versionId, new Date().toISOString(), new Date().toISOString());
    const started = await f.call('POST', '/api/workflows/runs', { definitionId: definition.id, workItemId: itemId });
    assert.equal(started.status, 201);
    const runId = started.json().run.id;
    assert.equal(started.json().steps.length, 3);
    // The advance job rides the queue: the worker's turn walks intake and pauses the run at the gate.
    await f.worker.turn();
    const paused = await f.call('GET', `/api/workflows/runs/${runId}`);
    assert.equal(paused.json().run.status, 'waiting_approval');
    assert.deepEqual(paused.json().steps.map((row: { status: string }) => row.status),
      ['succeeded', 'waiting_approval', 'pending']);
    // The gate decision carries the person's name; then the released advance finishes the run.
    const decided = await f.call('POST', `/api/workflows/runs/${runId}/gate/gate`,
      { decision: 'approved', actor: 'alice' });
    assert.equal(decided.json().status, 'succeeded');
    await f.worker.turn();
    const done = await f.call('GET', `/api/workflows/runs/${runId}`);
    assert.equal(done.json().run.status, 'succeeded');
    assert.deepEqual(done.json().steps.map((row: { status: string }) => row.status),
      ['succeeded', 'succeeded', 'succeeded']);
    // The audit is one GET away.
    assert.deepEqual(done.json().events.map((row: { event_type: string }) => row.event_type),
      ['run_created', 'step_started', 'step_succeeded', 'step_started', 'gate_requested',
       'gate_approved', 'step_started', 'step_succeeded', 'run_succeeded']);
  } finally { await f.dispose(); }
});
