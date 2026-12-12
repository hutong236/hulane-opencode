import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RecoveryConflictError, WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';

const NOW = '2026-12-08T00:00:00.000Z';

/**
 * The recovery HTTP surface of WB-019: list and detail carry the finding and its disposal history and never a
 * repo_root or a local path; the name lists (status/scope/classification/resolution) are enforced with 400;
 * an unknown finding is a 404; a stale revision is a 409 the caller reloads from; a resolution's controlled
 * re-queues land with the actor on the audit trail; and the duplicate click replays with zero side effects.
 */
function fixture(prefix: string) {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database });
  const project = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: `/tmp/${prefix}cmdb` });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-916',
    content: {
      title: '崩溃恢复', background: '背景', goal: '目标', scope: '范围',
      acceptanceCriteria: [{ id: 'AC-1', text: '恢复处置受控' }], priority: 'high', risk: '低',
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const itemId = randomUUID();
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'queued', ?, ?)
  `).run(itemId, project.id, versionId, 'rec-api', NOW, NOW);
  const definition = database.workflows.createDefinition('recovery-api', {
    steps: [
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
      { key: 'after', kind: 'condition', dependsOn: ['code'], payload: { expression: 'true' } },
    ],
  });
  const { run } = database.workflows.createRun(definition.definition.id, itemId);
  // The crash residue: the run live, the code step stuck running.
  database.connection.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
    .run(NOW, run.id);
  database.connection.prepare(
    "UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = 'code'")
    .run(NOW, run.id);
  const { operation } = database.recovery.createFinding({
    projectId: project.id, scope: 'workflow_step', runId: run.id, stepKey: 'code',
    local: { kind: 'code', attempt: 1 }, classification: 'needs_attention', actor: 'recovery-reconcile',
  });
  database.workflows.parkRunForRecovery(run.id, operation.id, 'recovery-reconcile');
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
    app, database, project, runId: run.id, itemId, operation, call,
    dispose: async () => { await app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

test('list and detail return the finding with its history and never a path or a repo_root', async () => {
  const f = fixture('wb-recovery-api-list-');
  try {
    const list = await f.call('GET', '/api/recovery/operations?status=open');
    assert.equal(list.status, 200);
    const operations = list.json<{ operations: Array<Record<string, unknown>> }>().operations;
    assert.equal(operations.length, 1);
    assert.equal(operations[0]!['scope'], 'workflow_step');
    assert.equal(operations[0]!['project_slug'], 'cmdb');
    const detail = await f.call('GET', `/api/recovery/operations/${f.operation.id}`);
    assert.equal(detail.status, 200);
    const payload = detail.json<{ operation: { finding: { history: unknown[] } }; history: unknown[] }>();
    assert.equal(payload.history.length, 1);
    assert.equal((payload.operation.finding.history[0] as { action: string }).action, 'finding_opened');
    for (const response of [list.body, detail.body]) {
      assert.ok(!response.includes('/tmp/'), `no local path in the answer: ${response.slice(0, 200)}`);
      assert.ok(!response.includes('repo_root'));
    }
    // The name lists are enforced.
    assert.equal((await f.call('GET', '/api/recovery/operations?status=forgotten')).status, 400);
    assert.equal((await f.call('GET', '/api/recovery/operations?scope=pipe')).status, 400);
    assert.equal((await f.call('GET', '/api/recovery/operations?classification=guessed')).status, 400);
    assert.equal((await f.call('GET', '/api/recovery/operations?projectId=not-a-uuid')).status, 400);
    assert.equal((await f.call('GET', '/api/recovery/operations/not-a-uuid')).status, 400);
    assert.equal((await f.call('GET', `/api/recovery/operations/${randomUUID()}`)).status, 404);
  } finally { await f.dispose(); }
});

test('a resolution is CAS-guarded (409 on a stale revision), applies the controlled re-queues, and resumes the run', async () => {
  const f = fixture('wb-recovery-api-resolve-');
  try {
    // A stale revision is a 409 the caller reloads from — never an overwrite.
    const stale = await f.call('POST', `/api/recovery/operations/${f.operation.id}/resolve`,
      { resolution: 'skipped', actor: 'alice', expectedRevision: 99 });
    assert.equal(stale.status, 409);
    assert.equal(stale.json<{ reason?: string }>().reason, 'recovery_conflict');
    // Validation: the resolution name list, the actor, the revision.
    assert.equal((await f.call('POST', `/api/recovery/operations/${f.operation.id}/resolve`,
      { resolution: 'deleted', actor: 'alice', expectedRevision: 1 })).status, 400);
    assert.equal((await f.call('POST', `/api/recovery/operations/${f.operation.id}/resolve`,
      { resolution: 'skipped', actor: '', expectedRevision: 1 })).status, 400);
    assert.equal((await f.call('POST', `/api/recovery/operations/${f.operation.id}/resolve`,
      { resolution: 'skipped', actor: 'alice', expectedRevision: 0 })).status, 400);
    assert.equal((await f.call('POST', `/api/recovery/operations/${randomUUID()}/resolve`,
      { resolution: 'skipped', actor: 'alice', expectedRevision: 1 })).status, 404);

    // The good revision: the finding closes, the crashed step is skipped, the run resumes, the next advance
    // is enqueued — the whole disposition chain, each step in the applied list.
    const resolved = await f.call('POST', `/api/recovery/operations/${f.operation.id}/resolve`,
      { resolution: 'skipped', actor: 'alice', expectedRevision: 1, detail: { note: '人工确认跳过' } });
    assert.equal(resolved.status, 200);
    const answer = resolved.json<{ replayed: boolean; applied: string[]; operation: { status: string; resolution: string; revision: number } }>();
    assert.equal(answer.replayed, false);
    assert.deepEqual(answer.applied, ['step_skipped', 'run_resumed', 'advance_enqueued']);
    assert.equal(answer.operation.status, 'resolved');
    assert.equal(answer.operation.resolution, 'skipped');
    assert.equal(f.database.workflows.step(f.runId, 'code').status, 'skipped');
    assert.equal(f.database.workflows.findRun(f.runId)!.status, 'running');
    const resumeEvents = f.database.workflows.eventsOf(f.runId)
      .filter(event => event.event_type === 'run_resumed_after_recovery');
    assert.equal(resumeEvents.length, 1);
    assert.equal((resumeEvents[0]!.payload as { actor?: string }).actor, 'alice');
    assert.ok(f.database.jobs.list().some(job =>
      job.kind === 'workflow.advance' && job.workflow_run_id === f.runId && job.state === 'pending'));
    // The audit carries the actor and the reason.
    const history = f.database.recovery.find(f.operation.id)!.finding.history;
    assert.deepEqual(history.map(entry => entry.action), ['finding_opened', 'resolved']);
    assert.equal(history.at(-1)!.actor, 'alice');
    assert.equal((history.at(-1)!.detail as { note?: string }).note, '人工确认跳过');
    // The duplicate click replays with zero side effects: no second history entry, no new advance.
    const advancesBefore = f.database.jobs.list().filter(job => job.kind === 'workflow.advance').length;
    const replay = await f.call('POST', `/api/recovery/operations/${f.operation.id}/resolve`,
      { resolution: 'skipped', actor: 'bob', expectedRevision: 2 });
    assert.equal(replay.status, 200);
    assert.equal(replay.json<{ replayed: boolean }>().replayed, true);
    assert.deepEqual(replay.json<{ applied: string[] }>().applied, []);
    assert.equal(f.database.recovery.find(f.operation.id)!.finding.history.length, 2);
    assert.equal(f.database.jobs.list().filter(job => job.kind === 'workflow.advance').length, advancesBefore);
  } finally { await f.dispose(); }
});

test('dismiss closes a finding and resumes the run; the retirement of a second open finding holds the resume', async () => {
  const f = fixture('wb-recovery-api-dismiss-');
  try {
    // A second open finding on the same run: the resume must wait for both.
    const second = f.database.recovery.createFinding({
      projectId: f.project.id, scope: 'workflow_run', runId: f.runId,
      local: { note: '另一个未决发现' }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    f.database.workflows.parkRunForRecovery(f.runId, second.operation.id, 'recovery-reconcile');
    const dismissed = await f.call('POST', `/api/recovery/operations/${f.operation.id}/dismiss`,
      { actor: 'alice', expectedRevision: 1 });
    assert.equal(dismissed.status, 200);
    assert.equal(dismissed.json<{ replayed: boolean }>().replayed, false);
    assert.equal(f.database.workflows.findRun(f.runId)!.status, 'needs_attention',
      'one open finding still stands: the run stays parked');
    // The second finding dismissed too: now the resume lands.
    const dismissedSecond = await f.call('POST', `/api/recovery/operations/${second.operation.id}/dismiss`,
      { actor: 'alice', expectedRevision: 1 });
    assert.equal(dismissedSecond.status, 200);
    assert.equal(f.database.workflows.findRun(f.runId)!.status, 'running');
    assert.ok(f.database.jobs.list().some(job =>
      job.kind === 'workflow.advance' && job.workflow_run_id === f.runId && job.state === 'pending'));
    // A dismissed row replays; a resolution on it is a 409.
    const replay = await f.call('POST', `/api/recovery/operations/${f.operation.id}/dismiss`,
      { actor: 'bob', expectedRevision: 2 });
    assert.equal(replay.status, 200);
    assert.equal(replay.json<{ replayed: boolean }>().replayed, true);
    assert.equal((await f.call('POST', `/api/recovery/operations/${f.operation.id}/resolve`,
      { resolution: 'retried', actor: 'bob', expectedRevision: 2 })).status, 409);
  } finally { await f.dispose(); }
});

test('a job finding resolution re-queues exactly that job; the repository conflict shape maps to 409', async () => {
  const f = fixture('wb-recovery-api-job-');
  let operationId = '';
  try {
    const jobId = randomUUID();
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, attempt_count, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-recovery-api-job', 'needs_attention', 3, ?, ?)
    `).run(jobId, f.project.id, NOW, NOW);
    const created = f.database.recovery.createFinding({
      projectId: f.project.id, scope: 'job', jobId,
      local: { kind: 'opencode.run' }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    operationId = created.operation.id;
    const resolved = await f.call('POST', `/api/recovery/operations/${operationId}/resolve`,
      { resolution: 'retried', actor: 'alice', expectedRevision: 1 });
    assert.equal(resolved.status, 200);
    assert.deepEqual(resolved.json<{ applied: string[] }>().applied, ['job_requeued']);
    assert.equal((f.database.connection.prepare('SELECT state FROM jobs WHERE id = ?').get(jobId) as
      { state: string }).state, 'pending');
    // A repository-level conflict (the job left needs_attention in the meantime) maps to 409 as well.
    try {
      f.database.recovery.requeueJob(jobId, 'alice', '再次重试');
      assert.fail('the requeue of a non-needs_attention job must conflict');
    } catch (error) {
      assert.ok(error instanceof RecoveryConflictError);
    }
    // A scope the resolutions do not act on records the decision alone.
    const workspaceId = randomUUID();
    f.database.connection.prepare(`
      INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root, state, created_at, updated_at)
      VALUES (?, ?, ?, 'REQ-916', '/tmp/somewhere', 'preparing', ?, ?)
    `).run(workspaceId, f.project.id, f.itemId, NOW, NOW);
    const workspaceFinding = f.database.recovery.createFinding({
      projectId: f.project.id, scope: 'workspace', workspaceId,
      local: { state: 'preparing' }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    const recorded = await f.call('POST', `/api/recovery/operations/${workspaceFinding.operation.id}/resolve`,
      { resolution: 'repaired_local', actor: 'alice', expectedRevision: 1 });
    assert.equal(recorded.status, 200);
    assert.deepEqual(recorded.json<{ applied: string[] }>().applied, [],
      'workspace remediation rides the workspace channels; the decision is recorded alone');
    // BUG-46: the unregister cascades — even with a pending workspace finding riding this project, the
    // delete succeeds and the project-scoped recovery rows (and workspace mappings) go with it.
    assert.equal(f.database.projects.delete(f.project.id), true);
    assert.equal((f.database.connection.prepare(
      'SELECT COUNT(*) AS n FROM recovery_operations WHERE project_id = ?').get(f.project.id) as
      { n: number }).n, 0);
    assert.equal((f.database.connection.prepare(
      'SELECT COUNT(*) AS n FROM work_item_workspaces WHERE project_id = ?').get(f.project.id) as
      { n: number }).n, 0);
  } finally { await f.dispose(); }
});

test('C1: the park×advance race settles the step first — the disposition records the decision, the run still gets its way out', async () => {
  const f = fixture('wb-recovery-api-race-');
  try {
    // The in-flight advance settles the crashed step while the finding waits (the park×advance window).
    f.database.workflows.completeStep(f.runId, 'code', { exitCode: 0, stdout: 'v0' });
    assert.equal(f.database.workflows.findRun(f.runId)!.status, 'needs_attention',
      'C2: the settle guard keeps the parked run parked even with its last step settled');
    assert.equal(f.database.workflows.step(f.runId, 'code').status, 'succeeded');

    // The human confirms external settlement anyway: no 400, no wedged finding — the already-settled step
    // is the outcome, the decision is recorded, and the resume path still routes the run.
    const resolved = await f.call('POST', `/api/recovery/operations/${f.operation.id}/resolve`,
      { resolution: 'confirmed_external', actor: 'alice', expectedRevision: 1 });
    assert.equal(resolved.status, 200);
    const answer = resolved.json<{ replayed: boolean; applied: string[] }>();
    assert.equal(answer.replayed, false);
    assert.deepEqual(answer.applied, ['step_already_settled', 'run_resumed', 'advance_enqueued']);
    assert.equal(f.database.workflows.step(f.runId, 'code').status, 'succeeded',
      'the racing settlement is not overwritten or re-applied');
    assert.equal(f.database.workflows.findRun(f.runId)!.status, 'running');
    assert.ok(f.database.jobs.list().some(job =>
      job.kind === 'workflow.advance' && job.workflow_run_id === f.runId && job.state === 'pending'));
  } finally { await f.dispose(); }
});

test('the controlled resume route: a parked run with zero open findings gets its exit, CAS-guarded, and a fully-settled one lands succeeded', async () => {
  const f = fixture('wb-recovery-api-resume-');
  const seedParkedRun = () => {
    const definition = f.database.workflows.createDefinition('recovery-resume-extra', {
      steps: [{ key: 'solo', kind: 'code', payload: { command: 'node --version' } }],
    });
    const itemId = randomUUID();
    f.database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)
    `).run(itemId, f.project.id,
      (f.database.connection.prepare(
        'SELECT requirement_version_id FROM work_items WHERE id = ?').get(f.itemId) as
        { requirement_version_id: string }).requirement_version_id,
      'rec-resume', NOW, NOW);
    const { run } = f.database.workflows.createRun(definition.definition.id, itemId);
    f.database.connection.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
      .run(NOW, run.id);
    f.database.connection.prepare(
      "UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = 'solo'")
      .run(NOW, run.id);
    return run.id;
  };
  try {
    // Validation: the run id shape, the actor, and the CAS name the caller must carry.
    assert.equal((await f.call('POST', '/api/recovery/runs/not-a-uuid/resume',
      { actor: 'alice', expectedStatus: 'needs_attention' })).status, 400);
    assert.equal((await f.call('POST', `/api/recovery/runs/${f.runId}/resume`,
      { actor: '', expectedStatus: 'needs_attention' })).status, 400);
    const stale = await f.call('POST', `/api/recovery/runs/${f.runId}/resume`,
      { actor: 'alice', expectedStatus: 'running' });
    assert.equal(stale.status, 409);
    assert.equal(stale.json<{ reason?: string }>().reason, 'recovery_conflict');

    // The repository's own guards ride the route: an open finding holds the resume at 409.
    const held = await f.call('POST', `/api/recovery/runs/${f.runId}/resume`,
      { actor: 'alice', expectedStatus: 'needs_attention' });
    assert.equal(held.status, 409);
    assert.equal(f.database.workflows.findRun(f.runId)!.status, 'needs_attention');

    // Case A: the run the old wedge left parked with zero open findings — the direct exit works, and the
    // next advance is enqueued (the gate-release shape).
    f.database.recovery.dismiss(f.operation.id, { actor: 'alice', expectedRevision: 1 });
    assert.equal(f.database.workflows.findRun(f.runId)!.status, 'needs_attention');
    const resumed = await f.call('POST', `/api/recovery/runs/${f.runId}/resume`,
      { actor: 'alice', expectedStatus: 'needs_attention' });
    assert.equal(resumed.status, 200);
    const answer = resumed.json<{ run_id: string; status: string; applied: string[] }>();
    assert.equal(answer.run_id, f.runId);
    assert.equal(answer.status, 'running');
    assert.deepEqual(answer.applied, ['advance_enqueued']);
    assert.ok(f.database.jobs.list().some(job =>
      job.kind === 'workflow.advance' && job.workflow_run_id === f.runId && job.state === 'pending'));
    const resumeEvents = f.database.workflows.eventsOf(f.runId)
      .filter(event => event.event_type === 'run_resumed_after_recovery');
    assert.equal((resumeEvents.at(-1)!.payload as { actor?: string }).actor, 'alice');
    // A second call against the now-running run is a 409, not a write.
    assert.equal((await f.call('POST', `/api/recovery/runs/${f.runId}/resume`,
      { actor: 'bob', expectedStatus: 'needs_attention' })).status, 409);

    // Case B: the fully-settled parked run resumes straight to succeeded, no advance enqueued.
    const settledRun = seedParkedRun();
    const { operation: settledFinding } = f.database.recovery.createFinding({
      projectId: f.project.id, scope: 'workflow_step', runId: settledRun, stepKey: 'solo',
      local: { kind: 'code' }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    f.database.workflows.parkRunForRecovery(settledRun, settledFinding.id, 'recovery-reconcile');
    f.database.workflows.completeStep(settledRun, 'solo', { exitCode: 0 });
    assert.equal(f.database.workflows.findRun(settledRun)!.status, 'needs_attention');
    f.database.recovery.dismiss(settledFinding.id, { actor: 'alice', expectedRevision: 1 });
    const settled = await f.call('POST', `/api/recovery/runs/${settledRun}/resume`,
      { actor: 'alice', expectedStatus: 'needs_attention' });
    assert.equal(settled.status, 200);
    assert.equal(settled.json<{ status: string; applied: string[] }>().status, 'succeeded');
    assert.deepEqual(settled.json<{ applied: string[] }>().applied, [],
      'nothing is left to walk: no advance is enqueued for a settled run');
    assert.equal(f.database.workflows.findRun(settledRun)!.status, 'succeeded');
  } finally { await f.dispose(); }
});

test('C3: a job finding whose error text carried local paths serves redacted — neither list nor detail carries the path', async () => {
  const f = fixture('wb-recovery-api-leak-');
  let operationId = '';
  try {
    const jobId = randomUUID();
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, attempt_count, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-api-leak-0001', 'needs_attention', 3, ?, ?)
    `).run(jobId, f.project.id, NOW, NOW);
    const created = f.database.recovery.createFinding({
      projectId: f.project.id, scope: 'job', jobId,
      local: {
        kind: 'opencode.run',
        error: 'session died: cannot read /tmp/hulane-api-leak/secret/trace.log: ENOENT',
      },
      classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    assert.equal(created.created, true);
    operationId = created.operation.id;
    const list = await f.call('GET', '/api/recovery/operations?scope=job');
    const detail = await f.call('GET', `/api/recovery/operations/${operationId}`);
    assert.equal(list.status, 200);
    assert.equal(detail.status, 200);
    for (const response of [list.body, detail.body]) {
      assert.ok(!response.includes('/tmp/hulane-api-leak'), `no local path in the answer: ${response.slice(0, 300)}`);
      assert.ok(response.includes('[local-path]'), 'the redaction marker is on the record');
    }
  } finally { await f.dispose(); }
});
