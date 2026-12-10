import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import {
  BASE_MIGRATIONS, WorkbenchDatabase, applyMigrations, classifyCrashResidue,
  RecoveryConflictError, WorkflowStepConflictError, WorkItemConflictError,
  type RecoveryOperationRecord,
} from '../src/index.ts';

/**
 * The recovery channel's durable layer (WB-019) at the database: the finding rows, the one-open-per-target
 * rule (enforced inside the BEGIN IMMEDIATE transaction — SQLite unique indexes do not deduplicate across
 * NULLs), the CAS a human disposition must match, the pure classification of a crashed residue, the
 * recovery-owned re-queues, and the two run-level moves the workflow engine gained for the channel.
 */

const NOW = '2026-12-08T00:00:00.000Z';

function fixture(prefix: string): { database: WorkbenchDatabase; projectId: string; dispose: () => void } {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: dir, busyTimeoutMs: 5_000 });
  const project = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  return { database, projectId: project.id, dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** A live run of a two-step definition, with one step forced into the crash residue the caller names. */
function seedRun(
  database: WorkbenchDatabase,
  steps: Array<{ key: string; kind: string; payload?: Record<string, unknown> }>,
): { runId: string; itemId: string } {
  const definition = database.workflows.createDefinition('recovery-flow', { steps });
  const requirement = database.requirements.create({
    requirementKey: `REQ-${Math.floor(Math.random() * 9000 + 1000)}`,
    content: {
      title: '恢复夹具', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const itemId = crypto.randomUUID();
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'queued', ?, ?)
  `).run(itemId, database.projects.list()[0]!.id, versionId, `rec-${itemId.slice(0, 8)}`, NOW, NOW);
  const { run } = database.workflows.createRun(definition.definition.id, itemId);
  return { runId: run.id, itemId };
}

const forceRunning = (database: WorkbenchDatabase, runId: string, stepKey: string): void => {
  database.connection.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
    .run(NOW, runId);
  database.connection.prepare("UPDATE workflow_steps SET status = 'running', started_at = ? WHERE run_id = ? AND step_key = ?")
    .run(NOW, runId, stepKey);
};

test('the classification reads the frozen payload alone: deterministic for condition/gate/recorded kinds, needs_attention for effect-unprovable kinds', () => {
  assert.deepEqual(classifyCrashResidue({ kind: 'condition', payload: { skip_when: { step: 'a', field: 'b', equals: 1 } } }),
    { classification: 'deterministic_replay', reason: classifyCrashResidue({ kind: 'condition', payload: {} }).reason });
  assert.equal(classifyCrashResidue({ kind: 'condition', payload: {} }).classification, 'deterministic_replay');
  assert.equal(classifyCrashResidue({ kind: 'gate', payload: { gate_kind: 'approval' } }).classification, 'deterministic_replay');
  assert.equal(classifyCrashResidue({ kind: 'pr_evidence', payload: { note: 'x' } }).classification, 'deterministic_replay');
  // A worktree step that named a Hulane ticket carries an unprovable external effect (D1) — one that named
  // none keeps the recorded settlement.
  assert.equal(classifyCrashResidue({ kind: 'worktree', payload: { hulaneWorkItemId: 'REQ-916' } }).classification, 'needs_attention');
  assert.equal(classifyCrashResidue({ kind: 'worktree', payload: { id: 'BUG-12' } }).classification, 'needs_attention');
  assert.equal(classifyCrashResidue({ kind: 'worktree', payload: { note: '隔离分支' } }).classification, 'deterministic_replay');
  assert.equal(classifyCrashResidue({ kind: 'worktree', payload: { hulaneWorkItemId: 'not-a-ticket' } }).classification, 'deterministic_replay');
  // The command may already have run: never replayed, always a person.
  assert.equal(classifyCrashResidue({ kind: 'code', payload: { command: 'node --version' } }).classification, 'needs_attention');
  assert.equal(classifyCrashResidue({ kind: 'test', payload: { command: 'npm test' } }).classification, 'needs_attention');
  assert.equal(classifyCrashResidue({ kind: 'unknown_kind', payload: {} }).classification, 'needs_attention');
});

test('a finding lands with its frozen facts; a rescan of the same target replays, a different target gets its own row', () => {
  const f = fixture('wb-recovery-create-');
  try {
    const { runId } = seedRun(f.database, [
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
      { key: 'test', kind: 'test', payload: { command: 'node --version' } },
    ]);
    const first = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'workflow_step', runId, stepKey: 'code',
      local: { kind: 'code', attempt: 1 }, external: { item_status: 'planning' }, readonlyTools: ['hulane_status'],
      classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    assert.equal(first.created, true);
    assert.equal(first.operation.status, 'open');
    assert.equal(first.operation.revision, 1);
    assert.deepEqual(first.operation.finding.readonly_tools, ['hulane_status']);
    assert.equal(first.operation.finding.history.length, 1);
    assert.equal(first.operation.finding.history[0]!.action, 'finding_opened');
    // Same target again: the open row replays — never a second open finding.
    const rescan = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'workflow_step', runId, stepKey: 'code',
      local: { kind: 'code', attempt: 1 }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    assert.equal(rescan.created, false);
    assert.equal(rescan.operation.id, first.operation.id);
    assert.equal(f.database.recovery.list({ status: 'open' }).length, 1);
    // A different step of the same run is a different target.
    const other = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'workflow_step', runId, stepKey: 'test',
      local: { kind: 'test' }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    assert.equal(other.created, true);
    // The scope is part of the target: the same id under a different scope is its own row.
    const runScope = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'workflow_run', runId,
      local: {}, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    assert.equal(runScope.created, true);
    assert.equal(f.database.recovery.list({ status: 'open' }).length, 3);
  } finally { void f.dispose(); }
});

test('the one-open-per-target rule holds across processes: the guard reads inside the write transaction, so a committed finding is always seen', () => {
  const f = fixture('wb-recovery-race-');
  let peer: Sqlite.Database | undefined;
  try {
    peer = new Sqlite(f.database.path);
    peer.pragma('foreign_keys = ON');
    peer.pragma('journal_mode = WAL');
    applyMigrations(peer, BASE_MIGRATIONS);
    const jobId = crypto.randomUUID();
    peer!.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-peer-job-01', 'needs_attention', ?, ?)
    `).run(jobId, f.projectId, NOW, NOW);
    // Writer transactions serialize on the WAL write lock, so any interleaving of two racing creations ends
    // in one of these two orders; both are proven here with the peer's own BEGIN IMMEDIATE transaction:
    // (1) before the owner's finding, the guard inside a write transaction sees nothing;
    const guardBefore = peer!.transaction(():
      { id: string } | undefined => peer!.prepare(
        'SELECT id FROM recovery_operations WHERE status = ? AND scope = ? AND job_id = ?')
        .get('open', 'job', jobId) as { id: string } | undefined,
    ).immediate();
    assert.equal(guardBefore, undefined, 'no finding yet: the guard inside a write transaction sees none');
    // (2) after the owner's finding commits, the same write transaction sees it — a second insert would
    // replay, never double. The true simultaneous race itself is covered by the worker suite's dual-runtime
    // spec, whose two connections contend for real rounds.
    const { operation } = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'job', jobId,
      local: {}, classification: 'needs_attention', actor: 'worker-a',
    });
    const guardAfter = peer!.transaction(():
      { id: string } | undefined => peer!.prepare(
        'SELECT id FROM recovery_operations WHERE status = ? AND scope = ? AND job_id = ?')
        .get('open', 'job', jobId) as { id: string } | undefined,
    ).immediate();
    assert.equal(guardAfter?.id, operation.id, 'the committed finding is visible to the peer inside a write transaction');
    const rescan = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'job', jobId,
      local: {}, classification: 'needs_attention', actor: 'worker-b',
    });
    assert.equal(rescan.created, false);
    assert.equal(rescan.operation.id, operation.id);
    assert.equal(f.database.recovery.list({ status: 'open' }).length, 1);
  } finally {
    peer?.close();
    void f.dispose();
  }
});

test('a human disposition is CAS-guarded: a stale revision is a conflict, the same resolution replays, a different one conflicts', () => {
  const f = fixture('wb-recovery-cas-');
  try {
    const jobId = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-cas-job-001', 'needs_attention', ?, ?)
    `).run(jobId, f.projectId, NOW, NOW);
    const { operation } = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'job', jobId,
      local: { kind: 'opencode.run' }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    // A stale revision is a conflict and overwrites nothing.
    assert.throws(() => f.database.recovery.resolve(operation.id, {
      resolution: 'retried', actor: 'alice', expectedRevision: 99,
    }), RecoveryConflictError);
    assert.equal(f.database.recovery.find(operation.id)!.status, 'open');
    assert.throws(() => f.database.recovery.resolve(operation.id, {
      resolution: 'retried', actor: 'alice', expectedRevision: 0,
    }), /expectedRevision/);
    // The good revision resolves and appends the history entry.
    const resolved = f.database.recovery.resolve(operation.id, {
      resolution: 'retried', actor: 'alice', expectedRevision: 1, detail: { note: '人工确认重跑' },
    });
    assert.equal(resolved.replayed, false);
    assert.deepEqual([resolved.operation.status, resolved.operation.resolution, resolved.operation.revision],
      ['resolved', 'retried', 2]);
    // The duplicate click replays with zero side effects — no second history entry, no revision bump.
    const replay = f.database.recovery.resolve(operation.id, {
      resolution: 'retried', actor: 'bob', expectedRevision: 2,
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.operation.revision, 2);
    assert.equal(replay.operation.finding.history.length, 2);
    // A different resolution after a disposal is a conflict, not an overwrite.
    assert.throws(() => f.database.recovery.resolve(operation.id, {
      resolution: 'skipped', actor: 'bob', expectedRevision: 2,
    }), RecoveryConflictError);
    assert.throws(() => f.database.recovery.dismiss(operation.id, { actor: 'bob', expectedRevision: 2 }),
      RecoveryConflictError);
    assert.throws(() => f.database.recovery.resolve('no-such-id', {
      resolution: 'retried', actor: 'bob', expectedRevision: 1,
    }), /not found/);
  } finally { void f.dispose(); }
});

test('dismiss closes a finding without a resolution; the history stays in time order and external timeouts keep the finding open', () => {
  const f = fixture('wb-recovery-dismiss-');
  try {
    const workspaceId = crypto.randomUUID();
    const itemRow = f.database.connection.prepare(
      "SELECT id FROM work_items LIMIT 1").get() as { id: string } | undefined;
    if (itemRow === undefined) {
      const requirement = f.database.requirements.create({
        requirementKey: 'REQ-4321',
        content: {
          title: '工作区发现', background: '', goal: '', scope: '', priority: 'high', risk: '低',
          acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
        },
        actor: 'alice', summary: '初稿',
      });
      const versionId = f.database.requirements.versions(requirement.id).at(-1)!.id;
      const itemId = crypto.randomUUID();
      f.database.connection.prepare(`
        INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'queued', ?, ?)
      `).run(itemId, f.projectId, versionId, 'ws-item', NOW, NOW);
    }
    f.database.connection.prepare(`
      INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root, state, created_at, updated_at)
      VALUES (?, ?, ?, 'REQ-916', '/tmp/cmdb', 'preparing', ?, ?)
    `).run(workspaceId, f.projectId, (f.database.connection.prepare(
      'SELECT id FROM work_items LIMIT 1').get() as { id: string }).id, NOW, NOW);
    const { operation } = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'workspace', workspaceId,
      local: { state: 'preparing' }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    f.database.recovery.recordExternalTimeout(operation.id, { actor: 'recovery-reconcile', tool: 'hulane_status', withinMs: 2_000 });
    const timedOut = f.database.recovery.find(operation.id)!;
    assert.equal(timedOut.status, 'open', 'the finding stays open after an external timeout');
    assert.equal(timedOut.finding.external, null, 'no external facts were faked');
    assert.equal(timedOut.finding.history.at(-1)!.action, 'external_timeout');
    const dismissed = f.database.recovery.dismiss(operation.id, { actor: 'alice', expectedRevision: 1, detail: { note: '已人工核实 Hulane 侧' } });
    assert.equal(dismissed.replayed, false);
    assert.deepEqual([dismissed.operation.status, dismissed.operation.resolution, dismissed.operation.revision],
      ['dismissed', null, 2]);
    const history = f.database.recovery.find(operation.id)!.finding.history;
    assert.deepEqual(history.map(entry => entry.action), ['finding_opened', 'external_timeout', 'dismissed']);
    assert.deepEqual(history.map(entry => entry.actor), ['recovery-reconcile', 'recovery-reconcile', 'alice']);
    const times = history.map(entry => Date.parse(entry.at));
    assert.deepEqual(times, [...times].sort((a, b) => a - b), 'the history is in time order');
    // A dismissed row replays further dismissals (any revision) — the honest duplicate-click answer.
    const replayed = f.database.recovery.dismiss(operation.id, { actor: 'bob', expectedRevision: 1 });
    assert.equal(replayed.replayed, true);
  } finally { void f.dispose(); }
});

test('the scan sees exactly the crash residues: running non-delegate steps of live runs, needs_attention jobs, preparing workspaces — and nothing else', () => {
  const f = fixture('wb-recovery-scan-');
  try {
    const delegateRun = seedRun(f.database, [
      { key: 'intake', kind: 'intake', payload: { instruction: 'x' } }, { key: 'end', kind: 'condition', payload: { expression: 'true' } },
    ]);
    // REQ-37 D5: an agent step is a delegated kind too — the engine settles it from its wf-delegate job,
    // so a running one must never be judged a crash residue here.
    const agentRun = seedRun(f.database, [
      { key: 'agent-step', kind: 'agent', payload: { agent: 'worker-a', instruction: 'x' } },
    ]);
    const { runId: codeRun, itemId: codeItem } = seedRun(f.database, [
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
      { key: 'test', kind: 'test', payload: { command: 'node --version' } },
      { key: 'cond', kind: 'condition', payload: { skip_when: { step: 'code', field: 'exitCode', equals: 0 } } },
      { key: 'wt', kind: 'worktree', payload: { hulaneWorkItemId: 'REQ-916' } },
      { key: 'pr', kind: 'pr_evidence', payload: { note: 'x' } },
      { key: 'gate', kind: 'gate', payload: { gate_kind: 'approval' } },
    ]);
    // The delegate step is running in a live run: the engine's settle scan owns it, the recovery scan does not see it.
    forceRunning(f.database, delegateRun.runId, 'intake');
    forceRunning(f.database, agentRun.runId, 'agent-step');
    // Every non-delegate kind runs in the other run: all five are the recovery scan's business.
    for (const key of ['code', 'test', 'cond', 'wt', 'pr', 'gate']) forceRunning(f.database, codeRun, key);
    // One job the queue's own recovery parked, one still in flight.
    const parkedJob = crypto.randomUUID();
    const liveJob = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, attempt_count, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-j-1-0001', 'needs_attention', 3, ?, ?)
    `).run(parkedJob, f.projectId, NOW, NOW);
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-j-2-0002', 'running', ?, ?)
    `).run(liveJob, f.projectId, NOW, NOW);
    const preparingWorkspace = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO work_item_workspaces(id, project_id, work_item_id, hulane_work_item_id, repo_root, state, created_at, updated_at)
      VALUES (?, ?, ?, 'REQ-916', '/tmp/cmdb', 'preparing', ?, ?)
    `).run(preparingWorkspace, f.projectId, codeItem, NOW, NOW);

    const residues = f.database.recovery.scanCrashResidues(50);
    assert.deepEqual(residues.steps.map(step => step.step_key), ['code', 'test', 'cond', 'wt', 'pr', 'gate'],
      'the delegate-kind steps (intake and the agent kind alike) are excluded; every non-delegate running step of a live run is included');
    assert.deepEqual(residues.jobs.map(job => job.id), [parkedJob], 'only the needs_attention job is a residue');
    assert.deepEqual(residues.workspaces.map(row => row.id), [preparingWorkspace]);
    // The limit bounds each class.
    const bounded = f.database.recovery.scanCrashResidues(2);
    assert.equal(bounded.steps.length, 2);
    assert.equal(bounded.jobs.length, 1);
    assert.equal(bounded.workspaces.length, 1);
  } finally { void f.dispose(); }
});

test('the recovery-owned re-queues move exactly the states they own, with their audit events', () => {
  const f = fixture('wb-recovery-requeue-');
  try {
    const { runId } = seedRun(f.database, [
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
      { key: 'after', kind: 'condition', payload: { expression: 'true' } },
    ]);
    forceRunning(f.database, runId, 'code');
    const reopened = f.database.recovery.reopenCrashedStep(runId, 'code', 'alice', '人工确认重跑');
    assert.equal(reopened.status, 'pending');
    assert.equal(reopened.started_at, null);
    const events = f.database.workflows.eventsOf(runId).filter(event => event.event_type === 'step_requeued_for_recovery');
    assert.equal(events.length, 1);
    assert.equal(events[0]!.source, 'recovery');
    assert.equal((events[0]!.payload as { actor?: string }).actor, 'alice');
    // Only a running step re-queues; the step is pending now, so a second call conflicts.
    assert.throws(() => f.database.recovery.reopenCrashedStep(runId, 'code', 'alice', 'again'), WorkflowStepConflictError);
    // The job re-queue only lifts a needs_attention park.
    const jobId = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-requeue-0001', 'needs_attention', ?, ?)
    `).run(jobId, f.projectId, NOW, NOW);
    const requeued = f.database.recovery.requeueJob(jobId, 'alice', '人工确认重试');
    assert.deepEqual(requeued, { id: jobId, state: 'pending' });
    const jobRow = f.database.connection.prepare('SELECT state, next_run_at FROM jobs WHERE id = ?').get(jobId) as
      { state: string; next_run_at: string | null };
    assert.equal(jobRow.state, 'pending');
    assert.equal(jobRow.next_run_at, null);
    const jobEvents = f.database.executionEvents.eventsOfJob(jobId)
      .filter(event => event.event_type === 'recovery_retried');
    assert.equal(jobEvents.length, 1);
    f.database.connection.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(jobId);
    assert.throws(() => f.database.recovery.requeueJob(jobId, 'alice', 'again'), RecoveryConflictError);
    assert.throws(() => f.database.recovery.requeueJob(crypto.randomUUID(), 'alice', 'x'), /Job not found/);
    assert.throws(() => f.database.recovery.reopenCrashedStep(runId, 'after', 'alice', 'x'), WorkflowStepConflictError);
  } finally { void f.dispose(); }
});

test('the run parks to needs_attention only on an open finding and only from running; the resume requires every finding closed', () => {
  const f = fixture('wb-recovery-park-');
  try {
    const { runId } = seedRun(f.database, [
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
    ]);
    forceRunning(f.database, runId, 'code');
    // No open finding yet: the park refuses.
    assert.throws(() => f.database.workflows.parkRunForRecovery(runId, 'finding-x', 'recovery-reconcile'),
      WorkflowStepConflictError);
    assert.equal(f.database.workflows.findRun(runId)!.status, 'running');
    const { operation } = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'workflow_step', runId, stepKey: 'code',
      local: { kind: 'code' }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    const parked = f.database.workflows.parkRunForRecovery(runId, operation.id, 'recovery-reconcile');
    assert.equal(parked.status, 'needs_attention');
    const parkEvents = f.database.workflows.eventsOf(runId)
      .filter(event => event.event_type === 'run_parked_for_recovery');
    assert.equal(parkEvents.length, 1);
    assert.equal((parkEvents[0]!.payload as { finding?: string }).finding, operation.id);
    assert.equal((parkEvents[0]!.payload as { actor?: string }).actor, 'recovery-reconcile');
    // A parked run replays untouched — no second audit event.
    f.database.workflows.parkRunForRecovery(runId, operation.id, 'recovery-reconcile');
    assert.equal(f.database.workflows.eventsOf(runId)
      .filter(event => event.event_type === 'run_parked_for_recovery').length, 1);
    // No resume while the finding is open.
    assert.throws(() => f.database.workflows.resumeRunAfterRecovery(runId, 'alice'), WorkflowStepConflictError);
    assert.equal(f.database.workflows.findRun(runId)!.status, 'needs_attention');
    // Disposing the finding opens the resume; the resume lands running with its own audit event.
    f.database.recovery.dismiss(operation.id, { actor: 'alice', expectedRevision: 1 });
    const resumed = f.database.workflows.resumeRunAfterRecovery(runId, 'alice');
    assert.equal(resumed.status, 'running');
    const resumeEvents = f.database.workflows.eventsOf(runId)
      .filter(event => event.event_type === 'run_resumed_after_recovery');
    assert.equal(resumeEvents.length, 1);
    assert.equal((resumeEvents[0]!.payload as { actor?: string }).actor, 'alice');
    // Only a parked run resumes.
    assert.throws(() => f.database.workflows.resumeRunAfterRecovery(runId, 'alice'), WorkflowStepConflictError);
    // A run never parked does not resume either.
    const { runId: fresh } = seedRun(f.database, [{ key: 'c2', kind: 'code', payload: { command: 'x' } }]);
    assert.throws(() => f.database.workflows.resumeRunAfterRecovery(fresh, 'alice'), WorkflowStepConflictError);
  } finally { void f.dispose(); }
});

test('finding facts pass the redaction layer: denied keys never reach the stored JSON, and history appends are redacted too', () => {
  const f = fixture('wb-recovery-redact-');
  try {
    const jobId = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-secret-job-1', 'needs_attention', ?, ?)
    `).run(jobId, f.projectId, NOW, NOW);
    const { operation } = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'job', jobId,
      local: { kind: 'opencode.run', password: 'super-secret', token: 'tok', serverPassword: 'p', note: 'ok' },
      classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    const raw = f.database.connection.prepare(
      'SELECT finding_json FROM recovery_operations WHERE id = ?').get(operation.id) as { finding_json: string };
    assert.ok(!raw.finding_json.includes('super-secret'));
    const stored = JSON.parse(raw.finding_json) as { local: Record<string, unknown> };
    assert.equal(stored.local.token, '[redacted]');
    assert.equal(stored.local.serverPassword, '[redacted]');
    assert.equal(stored.local.note, 'ok');
    f.database.recovery.resolve(operation.id, {
      resolution: 'confirmed_external', actor: 'alice', expectedRevision: 1, detail: { apiKey: 'secret-key' },
    });
    const after = JSON.parse((f.database.connection.prepare(
      'SELECT finding_json FROM recovery_operations WHERE id = ?').get(operation.id) as { finding_json: string }).finding_json) as
      { history: Array<{ detail: Record<string, unknown> }> };
    assert.equal(after.history.at(-1)!.detail.apiKey, '[redacted]');
    const listed: RecoveryOperationRecord[] = f.database.recovery.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.project_slug, 'cmdb');
    assert.equal(listed[0]!.finding.local.password, '[redacted]');
  } finally { void f.dispose(); }
});

/** One linked Hulane ticket for the AC3 fixture: its own requirement version keeps the UNIQUE(version, project). */
function seedLink(
  database: WorkbenchDatabase, projectId: string, key: string,
  input: { hulaneWorkItemId: string; issuePending: boolean; externalStatus: string; externalRevision: number;
    versionTitle?: string },
): string {
  const requirement = database.requirements.create({
    requirementKey: `REQ-${Math.floor(Math.random() * 9000 + 1000)}`,
    content: {
      title: input.versionTitle ?? '镜像修复', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const { link } = database.workItems.link(requirement.id, versionId, projectId, {
    hulaneWorkItemId: input.hulaneWorkItemId, idempotencyKey: key,
    issuePending: input.issuePending, externalStatus: input.externalStatus,
    externalRevision: input.externalRevision, actor: 'alice',
  });
  return link.item.id;
}

test('AC3: the scan names issue_pending-stuck work item links as the fourth crash-residue class — bounded, with the frozen mirror facts', () => {
  const f = fixture('wb-recovery-scan-link-');
  try {
    const stuckA = seedLink(f.database, f.projectId, 'k-flush-lost-0001',
      { hulaneWorkItemId: 'REQ-901', issuePending: true, externalStatus: 'waiting_approval', externalRevision: 1 });
    const stuckB = seedLink(f.database, f.projectId, 'k-flush-lost-0002',
      { hulaneWorkItemId: 'BUG-402', issuePending: true, externalStatus: 'ready', externalRevision: 3,
        versionTitle: '另一版本标题' });
    // The flush already recorded: not a residue — the ordinary synced state the scan must not pick up.
    seedLink(f.database, f.projectId, 'k-flush-done-0003',
      { hulaneWorkItemId: 'REQ-903', issuePending: false, externalStatus: 'ready', externalRevision: 4 });

    const residues = f.database.recovery.scanCrashResidues(50);
    assert.deepEqual(residues.workItemLinks.map(row => row.work_item_id), [stuckA, stuckB],
      'only the issue_pending-stuck links are residues; the synced link stays out');
    assert.deepEqual(residues.workItemLinks[0], {
      work_item_id: stuckA, project_id: f.projectId, hulane_work_item_id: 'REQ-901',
      link_status: 'pending_local', link_revision: 1,
      external_status: 'waiting_approval', external_revision: 1, version_title: '镜像修复',
    });
    assert.equal(residues.workItemLinks[1]!.version_title, '另一版本标题');
    // The limit bounds the class like every other class.
    const bounded = f.database.recovery.scanCrashResidues(1);
    assert.equal(bounded.workItemLinks.length, 1);
    assert.equal(bounded.workItemLinks[0]!.work_item_id, stuckA);
  } finally { void f.dispose(); }
});

test('AC3: repairFlushMirror replays only the lost bookkeeping write — CAS-guarded, audited in the same transaction, and a moved row conflicts', () => {
  const f = fixture('wb-recovery-flush-repair-');
  try {
    const linkId = seedLink(f.database, f.projectId, 'k-flush-repair-001',
      { hulaneWorkItemId: 'REQ-901', issuePending: true, externalStatus: 'waiting_approval', externalRevision: 1 });

    // A stale revision is a conflict and overwrites nothing.
    assert.throws(() => f.database.workItems.repairFlushMirror(linkId, 99, {
      githubIssueUrl: 'https://github.com/example/repo/issues/55', githubIssueNumber: 55,
      externalStatus: 'waiting_approval', externalRevision: 2, actor: 'recovery-reconcile',
    }), WorkItemConflictError);
    const untouched = f.database.workItems.find(linkId)!;
    assert.equal(untouched.item.status, 'pending_local');
    assert.equal(untouched.ref!.issue_pending, true);
    assert.equal(untouched.ref!.github_issue_number, null);

    // The repair: pending_local → synced with the proven Issue, the ref catches up, the audit lands.
    const repaired = f.database.workItems.repairFlushMirror(linkId, 1, {
      githubIssueUrl: 'https://github.com/example/repo/issues/55', githubIssueNumber: 55,
      externalStatus: 'waiting_approval', externalRevision: 2, actor: 'recovery-reconcile',
    });
    assert.equal(repaired.item.status, 'synced');
    assert.equal(repaired.item.revision, 2);
    assert.equal(repaired.ref!.issue_pending, false);
    assert.equal(repaired.ref!.github_issue_number, 55);
    assert.equal(repaired.ref!.github_issue_url, 'https://github.com/example/repo/issues/55');
    assert.equal(repaired.ref!.external_revision, 2);
    assert.equal(repaired.ref!.external_status, 'waiting_approval');
    assert.ok(repaired.ref!.last_synced_at !== null);
    const events = f.database.workItems.eventsOf(linkId);
    const last = events.at(-1)!;
    assert.equal(last.action, 'flush_synced');
    assert.equal(last.actor, 'recovery-reconcile');
    assert.deepEqual(last.detail, { issue: 55, external_revision: 2, recovered_by: 'recovery-reconcile' });

    // The row is no longer a residue, and a second repair attempt on the synced row conflicts.
    assert.equal(f.database.recovery.scanCrashResidues(50).workItemLinks.length, 0);
    assert.throws(() => f.database.workItems.repairFlushMirror(linkId, 2, {
      githubIssueUrl: 'https://github.com/example/repo/issues/55', githubIssueNumber: 55,
      externalStatus: 'waiting_approval', externalRevision: 2, actor: 'recovery-reconcile',
    }), WorkItemConflictError);
    // The failed attempt appended no second audit event.
    assert.equal(f.database.workItems.eventsOf(linkId).length, events.length);
    // Validation mirrors the recordFlush contract.
    assert.throws(() => f.database.workItems.repairFlushMirror(linkId, 1, {
      githubIssueUrl: 'https://github.com/example/repo/issues/55', githubIssueNumber: 0,
      externalRevision: 2, actor: 'recovery-reconcile',
    }), /positive integer/);
    assert.throws(() => f.database.workItems.repairFlushMirror(linkId, 1, {
      githubIssueUrl: 'http://example.com/issues/55', githubIssueNumber: 55,
      externalRevision: 2, actor: 'recovery-reconcile',
    }), /https:\/\/github\.com\//);
  } finally { void f.dispose(); }
});

test('B1: a step whose run still holds an unexpired-lease advance is not a residue — an expired or absent lease keeps it one', () => {
  const f = fixture('wb-recovery-scan-lease-');
  const future = new Date(Date.now() + 120_000).toISOString();
  const past = new Date(Date.now() - 1_000).toISOString();
  try {
    const { runId: liveRun } = seedRun(f.database, [
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
    ]);
    const { runId: deadRun } = seedRun(f.database, [
      { key: 'test', kind: 'test', payload: { command: 'node --version' } },
    ]);
    const { runId: orphanRun } = seedRun(f.database, [
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
    ]);
    for (const [runId, key] of [[liveRun, 'code'], [deadRun, 'test'], [orphanRun, 'code']] as const) {
      forceRunning(f.database, runId, key);
    }
    // The live shape: an advance claimed and running, its lease heartbeated into the future.
    const liveAdvance = enqueueAdvanceRow(f.database, liveRun);
    f.database.connection.prepare(`
      UPDATE jobs SET state = 'running', lease_owner = 'live-worker', lease_expires_at = ? WHERE id = ?
    `).run(future, liveAdvance);
    // The crashed shape: an advance whose lease died (the reclaim has not run yet).
    const deadAdvance = enqueueAdvanceRow(f.database, deadRun);
    f.database.connection.prepare(`
      UPDATE jobs SET state = 'running', lease_owner = 'dead-worker', lease_expires_at = ? WHERE id = ?
    `).run(past, deadAdvance);
    // The orphan shape: the chain's advance is merely pending again after the reclaim — no lease at all.

    const steps = f.database.recovery.scanCrashResidues(50).steps;
    assert.deepEqual(steps.map(step => step.step_key), ['test', 'code'],
      'the lease-held run is excluded; the expired-lease run and the advance-less run stay residues');
    assert.deepEqual(steps.map(step => step.run_id), [deadRun, orphanRun]);

    // The flip is the lease's life and death: once it expires, the same step becomes a residue.
    f.database.connection.prepare('UPDATE jobs SET lease_expires_at = ? WHERE id = ?').run(past, liveAdvance);
    const afterDeath = f.database.recovery.scanCrashResidues(50).steps;
    assert.ok(afterDeath.some(step => step.run_id === liveRun),
      'an expired lease hands the step back to the recovery scan');
    void deadAdvance;
  } finally { void f.dispose(); }
});

/** Enqueues one real workflow.advance for the run and returns its id (the queue's own shape). */
function enqueueAdvanceRow(database: WorkbenchDatabase, runId: string): string {
  const projectId = (database.connection.prepare(
    'SELECT id FROM projects ORDER BY rowid ASC LIMIT 1').get() as { id: string }).id;
  const { job } = database.jobs.enqueue({
    kind: 'workflow.advance', projectId, idempotencyKey: `wf-adv-${runId}-scan-lease`,
    payload: { runId }, workflowRunId: runId, maxAttempts: 3,
  });
  return job.id;
}

test('C2: the park×advance race cannot flip a parked run to succeeded — the resume settles it instead', () => {
  const f = fixture('wb-recovery-park-race-');
  try {
    const { runId } = seedRun(f.database, [
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
    ]);
    forceRunning(f.database, runId, 'code');
    const { operation } = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'workflow_step', runId, stepKey: 'code',
      local: { kind: 'code' }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    f.database.workflows.parkRunForRecovery(runId, operation.id, 'recovery-reconcile');
    assert.equal(f.database.workflows.findRun(runId)!.status, 'needs_attention');

    // The in-flight advance settles the last running step after the park — the old code flipped the parked
    // run to succeeded here; the guard keeps the park, and the audit keeps its silence.
    f.database.workflows.completeStep(runId, 'code', { exitCode: 0 });
    assert.equal(f.database.workflows.findRun(runId)!.status, 'needs_attention',
      'a parked run is never settled from a step completion');
    assert.equal(f.database.workflows.eventsOf(runId)
      .filter(event => event.event_type === 'run_succeeded').length, 0);

    // The live-run settle semantics are unchanged: a running run still settles when its last step does.
    const { runId: liveRun } = seedRun(f.database, [
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
    ]);
    forceRunning(f.database, liveRun, 'code');
    f.database.workflows.completeStep(liveRun, 'code', { exitCode: 0 });
    assert.equal(f.database.workflows.findRun(liveRun)!.status, 'succeeded');
    assert.equal(f.database.workflows.eventsOf(liveRun)
      .filter(event => event.event_type === 'run_succeeded').length, 1);

    // The human disposes of the finding; the resume takes the fully-settled parked run straight to
    // succeeded — resume event first, the engine's settle event after it, no advance needed.
    f.database.recovery.dismiss(operation.id, { actor: 'alice', expectedRevision: 1 });
    const resumed = f.database.workflows.resumeRunAfterRecovery(runId, 'alice');
    assert.equal(resumed.status, 'succeeded');
    assert.deepEqual(f.database.workflows.eventsOf(runId)
      .filter(event => ['run_resumed_after_recovery', 'run_succeeded'].includes(event.event_type))
      .map(event => event.event_type), ['run_resumed_after_recovery', 'run_succeeded']);
    // A partially-settled parked run still resumes to running, as before.
    const { runId: partial } = seedRun(f.database, [
      { key: 'code', kind: 'code', payload: { command: 'node --version' } },
      { key: 'test', kind: 'test', payload: { command: 'node --version' } },
    ]);
    forceRunning(f.database, partial, 'code');
    const { operation: partialFinding } = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'workflow_step', runId: partial, stepKey: 'code',
      local: { kind: 'code' }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    f.database.workflows.parkRunForRecovery(partial, partialFinding.id, 'recovery-reconcile');
    f.database.recovery.dismiss(partialFinding.id, { actor: 'alice', expectedRevision: 1 });
    assert.equal(f.database.workflows.resumeRunAfterRecovery(partial, 'alice').status, 'running');
  } finally { void f.dispose(); }
});

test('C3: error text under a finding’s local facts is path-redacted at the repository door', () => {
  const f = fixture('wb-recovery-local-error-');
  try {
    const jobId = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, attempt_count, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-error-redact-1', 'needs_attention', 3, ?, ?)
    `).run(jobId, f.projectId, NOW, NOW);
    const { operation } = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'job', jobId,
      local: {
        kind: 'opencode.run',
        error: "worker died: cannot read /tmp/hulane-leak-check/secret-repo/build.log: ENOENT",
      },
      classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    const raw = (f.database.connection.prepare(
      'SELECT finding_json FROM recovery_operations WHERE id = ?').get(operation.id) as
      { finding_json: string }).finding_json;
    assert.ok(!raw.includes('/tmp/hulane-leak-check'), `no local path survives: ${raw.slice(0, 200)}`);
    const stored = JSON.parse(raw) as { local: { error: string } };
    assert.match(stored.local.error, /\[local-path\]/);
    assert.match(stored.local.error, /ENOENT/, 'the error keeps its non-path substance');
    // Nested error facts are redacted too; other keys pass untouched. (A different job: the one-open rule
    // would replay the first row for the same target.)
    const secondJob = crypto.randomUUID();
    f.database.connection.prepare(`
      INSERT INTO jobs(id, kind, project_id, idempotency_key, state, attempt_count, created_at, updated_at)
      VALUES (?, 'opencode.run', ?, 'k-error-redact-2', 'needs_attention', 1, ?, ?)
    `).run(secondJob, f.projectId, NOW, NOW);
    const nested = f.database.recovery.createFinding({
      projectId: f.projectId, scope: 'job', jobId: secondJob,
      local: { kind: 'x', wrap: { error: 'see /Users/secret-user/notes.txt for detail' }, note: 'kept' },
      classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    const nestedJson = (f.database.connection.prepare(
      'SELECT finding_json FROM recovery_operations WHERE id = ?').get(nested.operation.id) as
      { finding_json: string }).finding_json;
    assert.ok(!nestedJson.includes('/Users/secret-user'));
    const nestedStored = JSON.parse(nestedJson) as { local: { wrap: { error: string }; note: string } };
    assert.match(nestedStored.local.wrap.error, /\[local-path\]/);
    assert.equal(nestedStored.local.note, 'kept');
  } finally { void f.dispose(); }
});
