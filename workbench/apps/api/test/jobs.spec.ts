import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase, type RequirementContent } from '@hulane/workbench-database';
import { WorkerRuntime } from '@hulane/workbench-worker';
import { buildApp } from '../src/app.js';
import { createWorkflowAdvanceHandler } from '@hulane/workbench-worker';

/** The fake hulane-control server the controlled approval channel of REQ-7 verifies decisions through. */
const FAKE_HULANE = [process.execPath,
  new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url).pathname];

/** Points the app's hulane clients at the fake for one test; the env is read at MCP spawn time. */
function withFakeHulaneEnv(env: Record<string, string>, run: () => Promise<void>): Promise<void> {
  const saved = Object.entries(env).map(([key, value]) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  return run().finally(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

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
  const app = buildApp({ database, hulane: { command: FAKE_HULANE, callTimeoutMs: 5_000 } });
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

test('cancel over HTTP drives the state machine the worker honors; the bare approve route is gone (REQ-7)', async (t) => {
  const f = fixture();
  try {
    // A pending job cancels at once and is never handed to the worker.
    const p = await f.call('POST', '/api/jobs', { kind: 'k1', projectId: f.cmdb.id, idempotencyKey: 'api-key-c1-0001' });
    const cancelled = await f.call('POST', `/api/jobs/${p.json().id}/cancel`);
    assert.equal(cancelled.json().state, 'cancelled');
    await f.worker.turn();
    const after = await f.call('GET', `/api/jobs/${p.json().id}`);
    assert.equal(after.json().job.state, 'cancelled');

    // REQ-7 收口:a gate-paused job no longer resumes through a bare HTTP button — the route is gone and the
    // suspended job stays waiting until a verified approval decision (the approval center's channel) moves it.
    const worker = new WorkerRuntime({ workerId: 'gate-worker', pollIntervalMs: 50, database: f.database });
    worker.handle('k2', async () => ({ outcome: 'waiting_approval', reason: '需要确认' }));
    try {
      const g = await f.call('POST', '/api/jobs', { kind: 'k2', projectId: f.cmdb.id, idempotencyKey: 'api-key-g1-0001' });
      await worker.turn();
      const paused = (await f.call('GET', `/api/jobs/${g.json().id}`)).json().job;
      assert.equal(paused.state, 'waiting_approval');
      const approved = await f.call('POST', `/api/jobs/${g.json().id}/approve`);
      assert.equal(approved.status, 404, 'the bare approve route is deleted');
      const still = (await f.call('GET', `/api/jobs/${g.json().id}`)).json().job;
      assert.equal(still.state, 'waiting_approval', 'nothing moved the paused job');
      // The repository-internal resume the verified decision path calls still works.
      f.database.jobs.approve(g.json().id);
      worker.handle('k2', async job => ({ outcome: 'succeeded', result: { after: job.kind } }));
      await worker.turn();
      const done = await f.call('GET', `/api/jobs/${g.json().id}`);
      assert.equal(done.json().job.state, 'succeeded');
    } finally { await worker.stop(); }

    // An unknown job answers 404 for the cancel action.
    assert.equal((await f.call('POST', '/api/jobs/00000000-0000-0000-0000-000000000000/cancel')).status, 404);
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

test('the work-items list serves the start face: shape, filter, refusal, and no local path', async (t) => {
  const f = fixture();
  try {
    // An empty table answers an empty list, not an error.
    const empty = await f.call('GET', '/api/workflows/work-items');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json(), { workItems: [] });

    // A seeded row reads back with its project name and payload title.
    const itemId = 'b1b1b1b1-0000-4000-8000-000000000001';
    const otherId = 'b2b2b2b2-0000-4000-8000-000000000002';
    const now = new Date().toISOString();
    f.database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, payload_json,
        revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, 1, ?, ?)
    `).run(itemId, f.cmdb.id, f.versionId, 'subtask-1',
      JSON.stringify({ subtask_id: 'subtask-1', title: 'CMDB 资产模型扩容' }), now, now);
    // A second project's row proves the filter; a titleless payload must not break the decode.
    const second = f.database.projects.create({ slug: 'other', name: 'Other', repoRoot: '/tmp/other-root' });
    f.database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, payload_json,
        revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'draft', '{}', 1, ?, ?)
    `).run(otherId, second.id, f.versionId, 'subtask-2', now, now);

    const listed = await f.call('GET', '/api/workflows/work-items');
    assert.equal(listed.status, 200);
    const items = listed.json().workItems as Array<Record<string, unknown>>;
    assert.equal(items.length, 2);
    const row = items.find(item => item.id === itemId)!;
    assert.deepEqual(
      [row.project_id, row.project_name, row.status, row.title],
      [f.cmdb.id, 'CMDB', 'queued', 'CMDB 资产模型扩容'],
    );
    assert.equal(typeof row.created_at, 'string');
    // The untitled row decodes to an empty title instead of failing the whole list.
    assert.equal(items.find(item => item.id === otherId)!.title, '');

    // projectId filters; a foreign project answers zero rows.
    const filtered = await f.call('GET', `/api/workflows/work-items?projectId=${f.cmdb.id}`);
    assert.deepEqual((filtered.json().workItems as Array<{ id: string }>).map(item => item.id), [itemId]);
    const elsewhere = await f.call('GET', `/api/workflows/work-items?projectId=${second.id}`);
    assert.deepEqual((elsewhere.json().workItems as Array<{ id: string }>).map(item => item.id), [otherId]);

    // A malformed projectId is a 400 before any query runs.
    const bad = await f.call('GET', '/api/workflows/work-items?projectId=not-a-uuid');
    assert.equal(bad.status, 400);

    // The answer never carries repo_root or any other local path.
    const raw = JSON.stringify(listed.json());
    assert.equal(raw.includes('repo_root'), false);
    assert.equal(raw.includes('/tmp/'), false);
    assert.equal(raw.includes('other-root'), false);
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
    // REQ-7 收口:the gate decision goes through the controlled channel — the claimed login is only an input;
    // the fake hulane-control verifies (its unset approval mode accepts any login's comment) and the verified
    // receipt lands. A bare actor string is refused with 400 before any channel call.
    const bare = await f.call('POST', `/api/workflows/runs/${runId}/gate/gate`,
      { decision: 'approved', actor: 'alice' });
    assert.equal(bare.status, 400, 'body.actor alone is no longer accepted');
    const undecidable = await f.call('POST', `/api/workflows/runs/${runId}/gate/gate`,
      { decision: 'approved', claimedLogin: 'alice' });
    assert.equal(undecidable.status, 400, 'no hulane work item, no channel exchange');

    await withFakeHulaneEnv({ FAKE_HULANE_SEED: 'REQ-701:waiting_approval:1' }, async () => {
      const decided = await f.call('POST', `/api/workflows/runs/${runId}/gate/gate`,
        { decision: 'approved', claimedLogin: 'alice', hulaneWorkItemId: 'REQ-701' });
      assert.equal(decided.status, 200, decided.json().error ?? '');
      assert.equal(decided.json().status, 'succeeded');
      await f.worker.turn();
      const done = await f.call('GET', `/api/workflows/runs/${runId}`);
      assert.equal(done.json().run.status, 'succeeded');
      assert.deepEqual(done.json().steps.map((row: { status: string }) => row.status),
        ['succeeded', 'succeeded', 'succeeded']);
      // The audit is one GET away; the human decision event carries the receipt summary.
      assert.deepEqual(done.json().events.map((row: { event_type: string }) => row.event_type),
        ['run_created', 'step_started', 'step_succeeded', 'step_started', 'gate_requested',
         'approval_item_bound', 'gate_approved', 'step_started', 'step_succeeded', 'run_succeeded']);
      const gateEvent = done.json().events.find((row: { event_type: string }) => row.event_type === 'gate_approved');
      assert.equal(gateEvent.payload.actor, 'alice');
      assert.match(String(gateEvent.payload.receipt.summary), /hulane-control 核验通过/);
      // The approvals row carries the verified decision: who, the receipt bytes, the event anchor.
      const approval = f.database.connection.prepare(
        'SELECT * FROM approvals WHERE run_id = ? AND decision = ?').get(runId, 'approved') as
        { verified_by: string; verification_json: string; evidence_event_seq: number; external_work_item_id: string };
      assert.equal(approval.verified_by, 'alice');
      assert.equal(approval.external_work_item_id, 'REQ-701');
      const verification = JSON.parse(approval.verification_json) as { verified: boolean; proof: string };
      assert.equal(verification.verified, true);
      assert.match(verification.proof, /^HULANE_APPROVAL approve_requirement REQ-701 revision=1$/);
      assert.ok(approval.evidence_event_seq >= 1);
    });
  } finally { await f.dispose(); }
});

// REQ-47 归属校验:enqueue 携带 workflowRunId 时,运行必须存在且与作业同项目——闭合"删不掉也清不到"的
// 跨项目孤儿作业路径(BUG-46 评审发现)。
test('enqueue with workflowRunId verifies the run exists and belongs to the same project', async (t) => {
  const f = fixture();
  try {
    const itemId = 'd1d1d1d1-0000-4000-8000-000000000001';
    f.database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
      VALUES (?, ?, ?, 'req-47-ownership', 'queued', ?, ?)
    `).run(itemId, f.cmdb.id, f.versionId, new Date().toISOString(), new Date().toISOString());
    const defined = await f.call('POST', '/api/workflows', {
      name: 'ownership-suite', document: { steps: [{ key: 'intake', kind: 'intake' }] },
    });
    assert.equal(defined.status, 201);
    const started = await f.call('POST', '/api/workflows/runs', { definitionId: defined.json().id, workItemId: itemId });
    assert.equal(started.status, 201);
    const runId = started.json().run.id;

    // 同项目运行:入队成功。
    const ok = await f.call('POST', '/api/jobs', {
      kind: 'k1', projectId: f.cmdb.id, idempotencyKey: 'api-key-own-0001', workflowRunId: runId,
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.json().workflow_run_id, runId);

    // 未知运行:404。
    const unknown = await f.call('POST', '/api/jobs', {
      kind: 'k1', projectId: f.cmdb.id, idempotencyKey: 'api-key-own-0002',
      workflowRunId: '00000000-0000-0000-0000-000000000000',
    });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json().error, 'Workflow run not found');

    // 跨项目运行:400,reason 点名归属不符。
    const other = f.database.projects.create({ slug: 'other-own', name: 'Other', repoRoot: '/tmp/other-own' });
    const cross = await f.call('POST', '/api/jobs', {
      kind: 'k1', projectId: other.id, idempotencyKey: 'api-key-own-0003', workflowRunId: runId,
    });
    assert.equal(cross.status, 400);
    assert.equal(cross.json().reason, 'workflow_run_project_mismatch');
    void content;
  } finally { await f.dispose(); }
});
