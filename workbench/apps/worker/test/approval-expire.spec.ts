import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { WorkerRuntime } from '../src/runtime.ts';
import { createWorkflowAdvanceHandler, enqueueWorkflowAdvance } from '../src/workflow-advance.ts';
import { createApprovalExpireHandler, enqueueApprovalExpire } from '../src/approval-expire.ts';

function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  const req = database.requirements.create({
    requirementKey: 'REQ-701',
    content: {
      title: '审批中心', background: '', goal: '', scope: '', priority: 'high', risk: '高',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(req.id).at(-1)!.id;
  const itemId = 'b1b1b1b1-0000-4000-8000-000000000001';
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'wb-015-reap-1', '{}', ?, ?)
  `).run(itemId, cmdb.id, versionId, new Date().toISOString(), new Date().toISOString());
  const runtime = new WorkerRuntime({ workerId: 'reap-worker', pollIntervalMs: 50, database });
  runtime.handle('workflow.advance', createWorkflowAdvanceHandler(database));
  runtime.handle('approval.expire', createApprovalExpireHandler(database, { intervalMs: 60_000 }));
  return {
    dir, database, cmdb, itemId, runtime,
    dispose: async () => { await runtime.stop(); database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('the reaper harvests an expired gate: approval revoked, step failed, run failed, the suspended advance stopped', async () => {
  const f = fixture('wb-reap-chain-');
  try {
    // The queue walks the run into the gate; the advance job parks at waiting_approval.
    const definition = f.database.workflows.createDefinition('gated', {
      steps: [{ key: 'gate', kind: 'gate', payload: { gate_kind: 'approval' } }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
    await f.runtime.turn();
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'waiting_approval');
    // The reaper's first round is seeded only after the gate suspension (the turn claims one job at a time).
    const first = enqueueApprovalExpire(f.database, { intervalMs: 60_000 });
    assert.ok(first !== null && first.created);
    assert.equal(f.database.workflows.step(run.id, 'gate').status, 'waiting_approval');
    const approval = f.database.workflows.listApprovals({ runId: run.id, decision: 'requested' }).approvals[0];
    const suspended = f.database.jobs.list({ states: ['waiting_approval'] })
      .filter(job => job.workflow_run_id === run.id);
    assert.equal(suspended.length, 1);

    // The window closes; the reaper's round runs.
    f.database.connection.prepare('UPDATE approvals SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), approval.id);
    const reaper = await f.runtime.turn();
    void reaper;
    // The full chain landed: approval revoked with the timeout reason, step failed, run failed.
    const revoked = f.database.workflows.findApproval(approval.id)!;
    assert.equal(revoked.decision, 'revoked');
    assert.match(revoked.reason ?? '', /审批超时/);
    const gate = f.database.workflows.step(run.id, 'gate');
    assert.equal(gate.status, 'failed');
    assert.equal(gate.error, '审批超时');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'failed');
    // The suspended advance was asked to stop, and the audit records the harvest.
    const stopped = f.database.jobs.find(suspended[0].id)!;
    assert.equal(stopped.state, 'cancelled');
    const types = f.database.workflows.eventsOf(run.id).map(event => event.event_type);
    assert.ok(types.includes('approval_expired'));
    // The round enqueued its successor for later: pending, due after the interval, not before.
    const nextRound = f.database.jobs.list({ states: ['pending'] }).find(job => job.kind === 'approval.expire');
    assert.ok(nextRound !== undefined);
    assert.ok(nextRound.id !== first!.jobId, 'the next round is a fresh job with its own key');
    assert.ok(nextRound.next_run_at !== null && Date.parse(nextRound.next_run_at) > Date.now(),
      'the next round waits for its interval');
    // A replay of the reaper's work harvests nothing further.
    assert.deepEqual([...f.database.workflows.reapExpiredApprovals()], []);
  } finally { await f.dispose(); }
});

test('the reaper reschedules itself idempotently: a replayed submission lands on the stored job, a live chain is not re-seeded', async () => {
  const f = fixture('wb-reap-resched-');
  try {
    // The bootstrap seeds one round on the first registered project.
    const first = enqueueApprovalExpire(f.database, { intervalMs: 60_000 });
    assert.ok(first !== null && first.created);
    // A second bootstrap while the round is still queued plants nothing: the chain stays single.
    assert.equal(enqueueApprovalExpire(f.database, { intervalMs: 60_000 }), null);
    // A no-project database cannot host the reaper: it reports so instead of guessing a project.
    const bare = new WorkbenchDatabase({ dataDirectory: join(f.dir, 'bare') });
    try {
      assert.equal(enqueueApprovalExpire(bare, {}), null);
    } finally { bare.close(); }
    // Each finished round frees the chain: with no live round, the bootstrap seeds the next one under a
    // fresh idempotency key — keys never collide.
    f.database.connection.prepare("UPDATE jobs SET state = 'succeeded' WHERE id = ?").run(first!.jobId);
    const second = enqueueApprovalExpire(f.database, { intervalMs: 60_000 });
    assert.ok(second !== null && second.created, 'with no live round, the bootstrap seeds the next one');
    assert.notEqual(second!.jobId, first!.jobId);
  } finally { await f.dispose(); }
});

test('the reaper coexists with a concurrent claim: a settled approval is never re-harvested', async () => {
  const f = fixture('wb-reap-claim-');
  try {
    const definition = f.database.workflows.createDefinition('gated', {
      steps: [{ key: 'gate', kind: 'gate', payload: { gate_kind: 'approval' } }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    enqueueWorkflowAdvance(f.database, run.id, f.cmdb.id);
    await f.runtime.turn();
    const approval = f.database.workflows.listApprovals({ runId: run.id, decision: 'requested' }).approvals[0];
    // The window expires, but a person decides first (the repository's own verified path).
    f.database.connection.prepare('UPDATE approvals SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), approval.id);
    const decided = f.database.workflows.decideGateApproval(run.id, 'gate', 'approved', {
      verified: true, event: 'approve_requirement', actor: 'hutong236', issue_number: 94,
      proof: 'HULANE_APPROVAL approve_requirement REQ-701 revision=1',
      source: 'hulane_mcp', summary: '核验通道回执（测试）',
    });
    assert.equal(decided.status, 'succeeded');
    // The reaper's round claims alongside the resumed advance; the decided approval is not its business.
    enqueueApprovalExpire(f.database, { intervalMs: 60_000 });
    await f.runtime.turn();
    const settled = f.database.workflows.findApproval(approval.id)!;
    assert.equal(settled.decision, 'approved', 'a decided approval survives a reaper round');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'running');
  } finally { await f.dispose(); }
});
