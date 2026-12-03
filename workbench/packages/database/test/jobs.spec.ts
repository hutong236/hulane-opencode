import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EXPECTED_TABLES, JobConflictError, WorkbenchDatabase } from '../src/index.ts';

function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  const watch = database.projects.create({ slug: 'monitoring', name: 'Monitoring', repoRoot: '/tmp/monitoring' });
  return {
    dir, database, cmdb, watch,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const enqueueInput = (projectId: string, key: string, kind = 'demo-task') => ({
  kind, projectId, idempotencyKey: key, payload: { target: 'assets' },
});

test('migration 10 installs the job tables', () => {
  const f = fixture('wb-jobs-tables-');
  try {
    const tables = (f.database.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name);
    for (const table of ['jobs', 'job_attempts']) {
      assert.ok(tables.includes(table), `${table} missing`);
      assert.ok((EXPECTED_TABLES as readonly string[]).includes(table), `${table} not expected`);
    }
  } finally { f.dispose(); }
});

test('enqueue is idempotent by key and validates its inputs', () => {
  const f = fixture('wb-jobs-enqueue-');
  try {
    const first = f.database.jobs.enqueue(enqueueInput(f.cmdb.id, 'submit-key-cmdb-01'));
    assert.equal(first.created, true);
    assert.equal(first.job.state, 'pending');
    assert.deepEqual(first.job.payload, { target: 'assets' });
    // The replay: the same key with different arguments returns the stored job untouched.
    const replay = f.database.jobs.enqueue({ ...enqueueInput(f.watch.id, 'submit-key-cmdb-01'), kind: 'other' });
    assert.equal(replay.created, false);
    assert.equal(replay.job.id, first.job.id);
    assert.equal(replay.job.kind, 'demo-task');
    // Bad inputs are refused before anything is stored.
    assert.throws(() => f.database.jobs.enqueue(enqueueInput(f.cmdb.id, 'short')), /idempotency key/);
    assert.throws(() => f.database.jobs.enqueue(enqueueInput('00000000-0000-0000-0000-000000000000', 'submit-key-miss')), /Project not found/);
    assert.throws(() => f.database.jobs.enqueue({
      ...enqueueInput(f.cmdb.id, 'submit-key-ses-01'), opencodeSessionId: 'not-a-session',
    }), /ses_/);
  } finally { f.dispose(); }
});

test('claim hands each job to exactly one worker, one running job per project at a time', () => {
  const f = fixture('wb-jobs-claim-');
  try {
    for (const key of ['claim-key-a1', 'claim-key-a2', 'claim-key-a3']) {
      f.database.jobs.enqueue(enqueueInput(f.cmdb.id, key));
    }
    f.database.jobs.enqueue(enqueueInput(f.watch.id, 'claim-key-b1'));
    // Two workers race; each claim takes one job and the same job is never handed twice.
    const w1 = f.database.jobs.claim('worker-1', { leaseMs: 60_000 });
    const w2 = f.database.jobs.claim('worker-2', { leaseMs: 60_000 });
    assert.equal(w1.length, 1);
    assert.equal(w2.length, 1);
    assert.notEqual(w1[0].id, w2[0].id);
    for (const job of [...w1, ...w2]) {
      assert.equal(job.state, 'running');
      assert.equal(job.attempt_count, 1);
      assert.ok(job.lease_expires_at !== null);
    }
    // The per-project mutex: with cmdb's first job running, worker-2 skips both queued cmdb jobs and
    // gets the MONITORING one; nothing else is claimable until a lease ends or a job finishes.
    assert.equal(w2[0].project_id, f.watch.id);
    assert.deepEqual(f.database.jobs.claim('worker-3', { leaseMs: 60_000 }), []);
    assert.deepEqual(f.database.jobs.claim('worker-4', { leaseMs: 60_000 }), []);
    // The attempts opened the audit.
    for (const job of [...w1, ...w2]) {
      const attempts = f.database.jobs.attemptsOf(job.id);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].finished_at, null);
    }
  } finally { f.dispose(); }
});

test('heartbeat extends a held lease; a lost lease refuses the heartbeat', async () => {
  const f = fixture('wb-jobs-heartbeat-');
  try {
    f.database.jobs.enqueue(enqueueInput(f.cmdb.id, 'hb-key-01'));
    const claimed = f.database.jobs.claim('worker-1', { leaseMs: 60_000 });
    const job = claimed[0];
    const before = job.lease_expires_at!;
    await new Promise(resolve => setTimeout(resolve, 50));
    const extended = f.database.jobs.heartbeat(job.id, 'worker-1', 120_000);
    assert.ok(extended.lease_expires_at! > before);
    // Another worker cannot extend someone else's lease.
    assert.throws(() => f.database.jobs.heartbeat(job.id, 'worker-2', 60_000), JobConflictError);
  } finally { f.dispose(); }
});

test('complete and fail follow the budget: retry behind backoff, then failed', () => {
  const f = fixture('wb-jobs-budget-');
  try {
    f.database.jobs.enqueue(enqueueInput(f.cmdb.id, 'budget-key-ok-1'));
    const job = f.database.jobs.claim('worker-1', { leaseMs: 60_000 })[0];
    const done = f.database.jobs.complete(job.id, 'worker-1', { ok: true, wrote: 3 });
    assert.deepEqual([done.state, done.result?.wrote, done.lease_owner], ['succeeded', 3, null]);
    assert.deepEqual(
      f.database.jobs.attemptsOf(job.id).map(row => row.outcome), ['succeeded']);
    assert.deepEqual(f.database.jobs.claim('worker-1', { leaseMs: 60_000 }), []);

    // A failing job retries while the budget holds: pending again, due after the backoff.
    const retry = f.database.jobs.enqueue({ ...enqueueInput(f.cmdb.id, 'budget-key-01'), maxAttempts: 2 });
    const claimed = f.database.jobs.claim('worker-1', { leaseMs: 60_000 });
    assert.equal(claimed[0].id, retry.job.id);
    const failed = f.database.jobs.fail(retry.job.id, 'worker-1', '外部依赖超时');
    assert.equal(failed.state, 'pending');
    assert.ok(failed.next_run_at !== null);
    assert.ok(failed.lease_owner === null);
    assert.deepEqual(f.database.jobs.claim('worker-1', { leaseMs: 60_000 }), []); // not due yet
    // The second failure exhausts the budget: failed, permanently.
    f.database.connection.prepare("UPDATE jobs SET next_run_at = NULL WHERE id = ?").run(retry.job.id);
    const second = f.database.jobs.claim('worker-1', { leaseMs: 60_000 });
    assert.equal(second[0].attempt_count, 2);
    const dead = f.database.jobs.fail(retry.job.id, 'worker-1', 'again');
    assert.equal(dead.state, 'failed');
    assert.equal(dead.error, 'again');
    assert.deepEqual(
      f.database.jobs.attemptsOf(retry.job.id).map(row => row.outcome), ['failed', 'failed']);
    // Only the lease owner may finish a job.
    const third = f.database.jobs.enqueue({ ...enqueueInput(f.watch.id, 'budget-key-02') });
    const owned = f.database.jobs.claim('worker-1', { leaseMs: 60_000 })[0];
    assert.throws(() => f.database.jobs.complete(third.job.id, 'worker-2', {}), JobConflictError);
    void owned;
  } finally { f.dispose(); }
});

test('an expired lease is reclaimed with its own audit and the exhausted budget becomes needs_attention', () => {
  const f = fixture('wb-jobs-lease-');
  try {
    f.database.jobs.enqueue(enqueueInput(f.cmdb.id, 'lease-key-ghost-1'));
    const job = f.database.jobs.claim('worker-ghost', { leaseMs: 60_000 })[0];
    // The worker died: the lease is in the past.
    f.database.connection.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), job.id);
    const reclaimed = f.database.jobs.reclaimExpired();
    assert.equal(reclaimed.length, 1);
    assert.equal(reclaimed[0].id, job.id);
    assert.equal(reclaimed[0].state, 'pending'); // the first attempt still had budget
    assert.equal(reclaimed[0].next_run_at, null); // a dead holder guards nothing: due at once
    assert.deepEqual(f.database.jobs.attemptsOf(job.id).map(row => row.outcome), ['lease_expired']);
    // The same job is claimed again immediately, and a cancellation requested while nobody watches
    // lands as needs_attention — not a blind retry into a world that may have changed.
    const second = f.database.jobs.claim('worker-2', { leaseMs: 60_000 });
    assert.equal(second.length, 1);
    f.database.connection.prepare("UPDATE jobs SET lease_expires_at = ?, cancellation_requested = 1 WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), second[0].id);
    const stuck = f.database.jobs.reclaimExpired();
    assert.equal(stuck[0].state, 'needs_attention');
    assert.deepEqual(
      f.database.jobs.attemptsOf(second[0].id).map(row => row.outcome), ['lease_expired', 'lease_expired']);
    // A job whose budget the expiries exhausted also lands in needs_attention.
    const tight = f.database.jobs.enqueue({ ...enqueueInput(f.watch.id, 'lease-key-01'), maxAttempts: 1 });
    const held = f.database.jobs.claim('worker-3', { leaseMs: 60_000 });
    assert.equal(held[0].id, tight.job.id);
    f.database.connection.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), tight.job.id);
    const exhausted = f.database.jobs.reclaimExpired();
    assert.equal(exhausted[0].state, 'needs_attention');
  } finally { f.dispose(); }
});

test('cancellation: a pending job stops at once, a running job stops when its worker acknowledges', () => {
  const f = fixture('wb-jobs-cancel-');
  try {
    // A job that will run: claimed first, so the later scenarios have a real lease holder.
    const runningJob = f.database.jobs.enqueue(enqueueInput(f.cmdb.id, 'cancel-key-running-1'));
    const running = f.database.jobs.claim('worker-1', { leaseMs: 60_000 })[0];
    assert.equal(running.id, runningJob.job.id);
    // Pending: cancelled immediately, before any worker sees it.
    const pending = f.database.jobs.enqueue(enqueueInput(f.watch.id, 'cancel-key-pending-1'));
    const cancelled = f.database.jobs.requestCancel(pending.job.id, 1);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(f.database.jobs.requestCancel(pending.job.id, 1).state, 'cancelled');
    // The running job gets the request flag; the worker's acknowledgment ends it as cancelled.
    assert.equal(f.database.jobs.requestCancel(running.id, 1).cancellation_requested, true);
    const acked = f.database.jobs.cancelRunning(running.id, 'worker-1');
    assert.equal(acked.state, 'cancelled');
    assert.deepEqual(f.database.jobs.attemptsOf(running.id).map(row => row.outcome), ['cancelled']);
    // A flagged pending job is not handed out to anyone.
    const queued = f.database.jobs.enqueue(enqueueInput(f.cmdb.id, 'cancel-key-queued-1'));
    f.database.jobs.requestCancel(queued.job.id, 1);
    assert.deepEqual(f.database.jobs.claim('worker-2', { leaseMs: 60_000 }), []);
  } finally { f.dispose(); }
});

test('a handler can pause at a gate and a person sends it back', () => {
  const f = fixture('wb-jobs-gate-');
  try {
    f.database.jobs.enqueue(enqueueInput(f.cmdb.id, 'gate-key-01'));
    const job = f.database.jobs.claim('worker-1', { leaseMs: 60_000 })[0];
    const paused = f.database.jobs.markAwaitingApproval(job.id, 'worker-1');
    assert.deepEqual([paused.state, paused.lease_owner], ['waiting_approval', null]);
    // While paused, nothing claims it.
    assert.deepEqual(f.database.jobs.claim('worker-2', { leaseMs: 60_000 }), []);
    // Only another worker holding the lease could pause; the lease was dropped, so pausing again conflicts.
    assert.throws(() => f.database.jobs.markAwaitingApproval(job.id, 'worker-1'), JobConflictError);
    const approved = f.database.jobs.approve(job.id);
    assert.equal(approved.state, 'pending');
    const requeued = f.database.jobs.claim('worker-2', { leaseMs: 60_000 });
    assert.equal(requeued.length, 1);
    assert.equal(requeued[0].id, job.id);
    // The pause belonged to the same attempt: the audit keeps one open row across the gate.
    const attempts = f.database.jobs.attemptsOf(job.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].finished_at, null);
  } finally { f.dispose(); }
});

test('markSession records the session a running attempt drives, only for the lease owner', () => {
  const f = fixture('wb-jobs-session-');
  try {
    f.database.jobs.enqueue(enqueueInput(f.cmdb.id, 'session-key-01'));
    const job = f.database.jobs.claim('worker-1', { leaseMs: 60_000 })[0];
    const marked = f.database.jobs.markSession(job.id, 'ses_run0000001', 'worker-1');
    assert.equal(marked.opencode_session_id, 'ses_run0000001');
    assert.equal(f.database.jobs.find(job.id)!.opencode_session_id, 'ses_run0000001');
    // The write is guarded twice: a worker that lost the lease records nothing…
    assert.throws(() => f.database.jobs.markSession(job.id, 'ses_run0000002', 'worker-2'), JobConflictError);
    assert.equal(f.database.jobs.find(job.id)!.opencode_session_id, 'ses_run0000001');
    // …and neither does one whose job is no longer running.
    f.database.jobs.complete(job.id, 'worker-1', {});
    assert.throws(() => f.database.jobs.markSession(job.id, 'ses_run0000003', 'worker-1'), JobConflictError);
    // What is not a session id is refused before anything is written.
    f.database.jobs.enqueue(enqueueInput(f.watch.id, 'session-key-02'));
    const second = f.database.jobs.claim('worker-3', { leaseMs: 60_000 })[0];
    assert.throws(() => f.database.jobs.markSession(second.id, 'not-a-session', 'worker-3'), /ses_/);
    assert.equal(f.database.jobs.find(second.id)!.opencode_session_id, null);
  } finally { f.dispose(); }
});
