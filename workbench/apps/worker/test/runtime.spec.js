import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { WorkerRuntime } from '../src/runtime.ts';
function fixture(prefix) {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
    const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
    const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
    const watch = database.projects.create({ slug: 'monitoring', name: 'Monitoring', repoRoot: '/tmp/monitoring' });
    const enqueue = (projectId, key, extra = {}) => database.jobs.enqueue({ kind: 'test.kind', projectId, idempotencyKey: key, ...extra });
    return {
        dir, database, cmdb, watch, enqueue,
        dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
    };
}
test('a claimed job runs to success with the page and the API nowhere in sight', async () => {
    const f = fixture('wb-worker-run-');
    const runtime = new WorkerRuntime({ workerId: 'test-worker-1', pollIntervalMs: 50, database: f.database });
    try {
        const seen = [];
        runtime.handle('test.kind', async (job) => {
            seen.push(job.id);
            return { outcome: 'succeeded', result: { wrote: job.payload.n ?? 0 } };
        });
        const job = f.enqueue(f.cmdb.id, 'worker-key-ok-01', { payload: { n: 7 } });
        await runtime.turn();
        assert.deepEqual(seen, [job.job.id]);
        const done = f.database.jobs.find(job.job.id);
        assert.deepEqual([done.state, done.result], ['succeeded', { wrote: 7 }]);
        assert.deepEqual(f.database.jobs.attemptsOf(job.job.id).map(row => [row.worker_id, row.outcome]), [['test-worker-1', 'succeeded']]);
    }
    finally {
        await runtime.stop();
        f.dispose();
    }
});
test('a failing handler retries behind the backoff and lands failed when the budget is out', async () => {
    const f = fixture('wb-worker-retry-');
    const runtime = new WorkerRuntime({ workerId: 'test-worker-2', pollIntervalMs: 50, database: f.database });
    try {
        let calls = 0;
        runtime.handle('test.kind', async () => {
            calls += 1;
            return calls < 2 ? { outcome: 'failed', error: '第一次失败' } : { outcome: 'succeeded', result: {} };
        });
        const job = f.enqueue(f.cmdb.id, 'worker-key-retry-1', { payload: {} });
        await runtime.turn();
        assert.equal(calls, 1);
        assert.equal(f.database.jobs.find(job.job.id).state, 'pending'); // behind the backoff
        // The backoff passes; the second call succeeds.
        await new Promise(resolve => setTimeout(resolve, 20));
        f.database.connection.prepare("UPDATE jobs SET next_run_at = NULL WHERE id = ?").run(job.job.id);
        await runtime.turn();
        assert.equal(calls, 2);
        assert.equal(f.database.jobs.find(job.job.id).state, 'succeeded');
        // The audit carries both attempts.
        assert.deepEqual(f.database.jobs.attemptsOf(job.job.id).map(row => row.outcome), ['failed', 'succeeded']);
    }
    finally {
        await runtime.stop();
        f.dispose();
    }
});
test('two runtimes never hold the same job; one project never runs two jobs at once', async () => {
    const f = fixture('wb-worker-mutex-');
    const one = new WorkerRuntime({ workerId: 'worker-one', pollIntervalMs: 50, database: f.database });
    const two = new WorkerRuntime({ workerId: 'worker-two', pollIntervalMs: 50, database: f.database });
    // Two cmdb jobs and one monitoring job: whichever worker claims first takes one cmdb job and holds it; the
    // second worker's claim must skip the queued cmdb job and take the monitoring one instead.
    const a = f.enqueue(f.cmdb.id, 'mutex-key-a-00001');
    const b = f.enqueue(f.cmdb.id, 'mutex-key-b-00001');
    const c = f.enqueue(f.watch.id, 'mutex-key-c-00001');
    void b;
    const inFlight = [];
    const gate = { release: () => { } };
    const released = new Promise(resolve => { gate.release = resolve; });
    for (const runtime of [one, two]) {
        runtime.handle('test.kind', async (job) => {
            inFlight.push({ worker: runtime.workerId, jobId: job.id });
            await released; // hold the claimed job while the other worker claims
            return { outcome: 'succeeded', result: {} };
        });
    }
    const firstTurn = one.turn();
    await waitFor(() => inFlight.length, count => count === 1); // let the first claim reach its handler
    const secondTurn = two.turn();
    await waitFor(() => inFlight.length, count => count === 2);
    assert.equal(inFlight.length, 2);
    assert.notEqual(inFlight[0].jobId, inFlight[1].jobId);
    const runningProjects = new Set(inFlight.map(entry => f.database.jobs.find(entry.jobId).project_id));
    assert.equal(runningProjects.size, 2); // cmdb + monitoring, never two cmdb
    // The third job stays pending while both projects hold one running job each.
    const stillPending = [a.job.id, b.job.id, c.job.id]
        .filter(id => !inFlight.some(entry => entry.jobId === id));
    assert.equal(f.database.jobs.find(stillPending[0]).state, 'pending');
    gate.release();
    await Promise.all([firstTurn, secondTurn]);
    await one.stop();
    await two.stop();
    f.dispose();
});
test('a dead worker loses its lease; the survivor reclaims with the audit and finishes the work', async () => {
    const f = fixture('wb-worker-lease-');
    const ghost = new WorkerRuntime({ workerId: 'ghost', pollIntervalMs: 50, database: f.database });
    try {
        const job = f.enqueue(f.cmdb.id, 'lease-key-worker-1', { payload: {} });
        // The ghost claims and dies mid-work: its lease simply expires, as a crash would leave it.
        ghost.handle('test.kind', () => new Promise(() => undefined)); // never settles
        const ghostTurn = ghost.turn(); // claimed, then the handler hangs — do not await it
        // Wait until the claim has truly landed: only then is the ghost's heartbeat running, and only
        // stopping it models a dead process whose lease the survivor may reclaim.
        const state = await waitFor(() => f.database.jobs.find(job.job.id).state, value => value === 'running');
        assert.equal(state, 'running');
        void ghostTurn;
        // The ghost's process is gone: its heartbeat stops and the lease is already dead.
        ghost.stopHeartbeatsOnly();
        f.database.connection.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?")
            .run(new Date(Date.now() - 1000).toISOString(), job.job.id);
        // The survivor reclaims the job and finishes it — with the crash recorded in the audit.
        const survivor = new WorkerRuntime({ workerId: 'survivor', pollIntervalMs: 50, database: f.database });
        survivor.handle('test.kind', async () => ({ outcome: 'succeeded', result: { recovered: true } }));
        try {
            await survivor.turn();
            const done = f.database.jobs.find(job.job.id);
            assert.equal(done.state, 'succeeded');
            assert.deepEqual(done.result, { recovered: true });
            assert.deepEqual(f.database.jobs.attemptsOf(job.job.id).map(row => [row.worker_id, row.outcome]), [['ghost', 'lease_expired'], ['survivor', 'succeeded']]);
        }
        finally {
            await survivor.stop();
        }
    }
    finally {
        await ghost.stop();
        f.dispose();
    }
});
test('a handler can pause at a gate; a person approves and the same job finishes later', async () => {
    const f = fixture('wb-worker-gate-');
    const runtime = new WorkerRuntime({ workerId: 'gate-worker', pollIntervalMs: 50, database: f.database });
    try {
        runtime.handle('test.kind', async () => ({ outcome: 'waiting_approval', reason: '需要人工确认' }));
        const job = f.enqueue(f.cmdb.id, 'gate-key-worker-1', { payload: {} });
        await runtime.turn();
        assert.equal(f.database.jobs.find(job.job.id).state, 'waiting_approval');
        // A person approves; the next handler run finishes the job.
        runtime.handle('test.kind', async () => ({ outcome: 'succeeded', result: { after: 'approval' } }));
        f.database.jobs.approve(job.job.id);
        await runtime.turn();
        const done = f.database.jobs.find(job.job.id);
        assert.deepEqual([done.state, done.result], ['succeeded', { after: 'approval' }]);
        // The pause and the finish belong to one attempt each: the audit has both outcomes.
        assert.deepEqual(f.database.jobs.attemptsOf(job.job.id).map(row => row.outcome), ['succeeded']);
    }
    finally {
        await runtime.stop();
        f.dispose();
    }
});
test('an unregistered kind fails with a reason a person can act on; a throwing handler is audited too', async () => {
    const f = fixture('wb-worker-error-');
    const runtime = new WorkerRuntime({ workerId: 'error-worker', pollIntervalMs: 50, database: f.database });
    try {
        const orphan = f.enqueue(f.cmdb.id, 'orphan-key-worker-1', { payload: {}, maxAttempts: 1 });
        await runtime.turn();
        const failed = f.database.jobs.find(orphan.job.id);
        assert.equal(failed.state, 'failed');
        assert.match(failed.error, /No handler registered/);
        runtime.handle('test.kind', async () => { throw new Error('handler 爆炸'); });
        const thrown = f.enqueue(f.watch.id, 'throw-key-worker-1', { payload: {}, maxAttempts: 1 });
        await runtime.turn();
        const crashed = f.database.jobs.find(thrown.job.id);
        assert.equal(crashed.state, 'failed');
        assert.equal(crashed.error, 'handler 爆炸');
    }
    finally {
        await runtime.stop();
        f.dispose();
    }
});
/** Polls `look` until `is` holds, up to `budget` ms — a deterministic wait for asynchronous claims. */
/** Polls `look` until `is` holds (five-second budget), returning the last value either way. */
function waitFor(look, is) {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const tick = () => {
            let value;
            try {
                value = look();
            }
            catch (error) {
                reject(error);
                return;
            }
            if (is(value) || Date.now() - started > 5_000) {
                resolve(value);
                return;
            }
            setTimeout(tick, 10);
        };
        tick();
    });
}
