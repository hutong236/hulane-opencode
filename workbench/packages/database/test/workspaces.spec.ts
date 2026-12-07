import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  WorkbenchDatabase, WorkspaceConflictError, WorkspaceStateError,
} from '../src/index.ts';

/** One seeded scaffold: a project with an execution work item, ready to gain workspaces. */
function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const project = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  const req = database.requirements.create({
    requirementKey: 'REQ-950',
    content: {
      title: '多项目工作区', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(req.id).at(-1)!.id;
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, created_at, updated_at)
    VALUES ('b1b1b1b1-0000-4000-8000-000000000001', ?, ?, 'subtask-1', ?, ?)
  `).run(project.id, versionId, new Date().toISOString(), new Date().toISOString());
  const workItemId = 'b1b1b1b1-0000-4000-8000-000000000001';
  const repo = database.workspaces;
  return {
    dir, database, project, workItemId, repo,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const PREPARED = { worktreePath: '/tmp/cmdb/.hulane/worktrees/REQ-950', branch: 'hulane/req-950',
  baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) };

test('a prepare opens one preparing row with its prepare_started audit, and a second active row is a conflict', (t) => {
  const f = fixture('wb-ws-conflict-');
  try {
    const row = f.repo.create({
      projectId: f.project.id, workItemId: f.workItemId, hulaneWorkItemId: 'REQ-950',
      repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    assert.equal(row.state, 'preparing');
    assert.equal(row.worktree_path, null);
    assert.deepEqual(f.repo.events(row.id).map(event => event.action), ['prepare_started']);
    assert.throws(() => f.repo.create({
      projectId: f.project.id, workItemId: f.workItemId, hulaneWorkItemId: 'REQ-950',
      repoRoot: '/tmp/cmdb', actor: 'worker',
    }), (error: unknown) => error instanceof WorkspaceConflictError);
    // A different work item may take its own row: the uniqueness is per work item.
    f.database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, created_at, updated_at)
      VALUES ('b1b1b1b1-0000-4000-8000-000000000002', ?,
        (SELECT requirement_version_id FROM work_items WHERE id = ?), 'subtask-2', ?, ?)
    `).run(f.project.id, f.workItemId, new Date().toISOString(), new Date().toISOString());
    const second = f.repo.create({
      projectId: f.project.id, workItemId: 'b1b1b1b1-0000-4000-8000-000000000002',
      hulaneWorkItemId: 'REQ-950', repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    assert.notEqual(second.id, row.id);
    // A work item that does not exist has no row to fail with.
    assert.throws(() => f.repo.create({
      projectId: f.project.id, workItemId: 'b1b1b1b1-0000-4000-8000-000000000099',
      hulaneWorkItemId: 'REQ-950', repoRoot: '/tmp/cmdb', actor: 'worker',
    }), /Execution work item not found/);
  } finally { f.dispose(); }
});

test('a removed row never blocks a retry, and its worktree path is history the active row may take again', (t) => {
  const f = fixture('wb-ws-retry-');
  try {
    const first = f.repo.create({
      projectId: f.project.id, workItemId: f.workItemId, hulaneWorkItemId: 'REQ-950',
      repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    f.repo.recordPrepared(first.id, PREPARED, 'worker');
    f.repo.markRemoved(first.id, 'operator', { note: '人工确认' });
    // The retry lands on a fresh row and may reuse the removed row's path: removed is history, not a claim.
    const second = f.repo.create({
      projectId: f.project.id, workItemId: f.workItemId, hulaneWorkItemId: 'REQ-950',
      repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    f.repo.recordPrepared(second.id, PREPARED, 'worker');
    assert.equal(second.state, 'preparing');
    assert.equal(f.repo.find(second.id)!.worktree_path, PREPARED.worktreePath);
    // Two live rows may not hold the same path: one live workspace per worktree at a time.
    f.database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, created_at, updated_at)
      VALUES ('b1b1b1b1-0000-4000-8000-000000000003', ?,
        (SELECT requirement_version_id FROM work_items WHERE id = ?), 'subtask-3', ?, ?)
    `).run(f.project.id, f.workItemId, new Date().toISOString(), new Date().toISOString());
    const third = f.repo.create({
      projectId: f.project.id, workItemId: 'b1b1b1b1-0000-4000-8000-000000000003',
      hulaneWorkItemId: 'REQ-950', repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    assert.throws(() => f.repo.recordPrepared(third.id, PREPARED, 'worker'), /UNIQUE/);
  } finally { f.dispose(); }
});

test('RESTRICT, not CASCADE: a work item or project with workspace rows is not deletable', (t) => {
  const f = fixture('wb-ws-restrict-');
  try {
    const row = f.repo.create({
      projectId: f.project.id, workItemId: f.workItemId, hulaneWorkItemId: 'REQ-950',
      repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    assert.throws(() => f.database.connection.prepare('DELETE FROM work_items WHERE id = ?').run(f.workItemId),
      /FOREIGN KEY constraint/);
    assert.throws(() => f.database.connection.prepare('DELETE FROM projects WHERE id = ?').run(f.project.id),
      /FOREIGN KEY constraint/);
    assert.equal(f.repo.find(row.id)!.id, row.id);
    // The audit events hang off the row (CASCADE there), and the row itself survives its project's refusal.
    assert.equal(f.repo.events(row.id).length, 1);
  } finally { f.dispose(); }
});

test('the whole life lands in order with one audit event each; out-of-life transitions are refused', (t) => {
  const f = fixture('wb-ws-life-');
  try {
    const row = f.repo.create({
      projectId: f.project.id, workItemId: f.workItemId, hulaneWorkItemId: 'REQ-950',
      repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    // A passing check of a still-unnamed preparing row does not move the row anywhere (rework C1): the row
    // stays preparing, owned by its in-flight prepare — no naming can be promoted to ready before it exists.
    const early = f.repo.markCheck(row.id, { ok: true, problems: [], dirty: false }, 'check');
    assert.equal(early.state, 'preparing');
    const prepared = f.repo.recordPrepared(row.id, PREPARED, 'worker', { hulane_work_item_id: 'REQ-950' });
    assert.equal(prepared.state, 'preparing');
    assert.throws(() => f.repo.recordPrepared(row.id, PREPARED, 'worker'), WorkspaceStateError);
    const checked = f.repo.markCheck(row.id, { ok: true, problems: [], dirty: false }, 'check');
    assert.equal(checked.state, 'ready');
    assert.notEqual(checked.last_checked_at, null);
    // Dirt is marked, not punished: a ready workspace stays ready with its dirty flag up.
    const dirty = f.repo.markCheck(row.id, { ok: true, problems: [], dirty: true }, 'check');
    assert.equal(dirty.state, 'ready');
    assert.equal(dirty.dirty, true);
    const bound = f.repo.bindSession(row.id, 'ses_workspace0000000000000000000000', 'opencode-run');
    assert.equal(bound.state, 'in_use');
    assert.equal(bound.opencode_session_id, 'ses_workspace0000000000000000000000');
    // A failed check moves the row out of the executable set, even mid-use.
    const failed = f.repo.markCheck(row.id, { ok: false, problems: ['分支不一致'], dirty: true }, 'check');
    assert.equal(failed.state, 'needs_attention');
    assert.equal(failed.dirty, true);
    // Binding a needs_attention row is refused: fail-closed, never re-opened by a blind write.
    assert.throws(() => f.repo.bindSession(row.id, 'ses_second', 'opencode-run'), WorkspaceStateError);
    // A cleanup refusal keeps the row waiting; the removal lands only with the explicit mark.
    const refused = f.repo.refuseCleanup(row.id, '清理被拒绝：workspace_dirty', 'operator');
    assert.equal(refused.state, 'needs_attention');
    const removed = f.repo.markRemoved(row.id, 'operator', { note: '人工确认移除' });
    assert.equal(removed.state, 'removed');
    assert.throws(() => f.repo.markCheck(row.id, { ok: true, problems: [], dirty: false }, 'check'),
      WorkspaceStateError);
    assert.throws(() => f.repo.markRemoved(row.id, 'operator'), WorkspaceStateError);
    assert.deepEqual(f.repo.events(row.id).map(event => event.action), [
      'prepare_started', 'check_passed', 'prepared', 'check_passed', 'check_passed', 'marked_dirty', 'bound',
      'check_failed', 'cleanup_refused', 'removed',
    ]);
    assert.deepEqual(f.repo.events(row.id).at(-1)!.detail, { note: '人工确认移除' });
    // The active lookup answers the row only while it lives; removed rows never come back as active.
    assert.equal(f.repo.findActiveByWorkItem(f.workItemId), null);
    assert.deepEqual(f.repo.list(f.project.id).map(row => row.id), [row.id]);
  } finally { f.dispose(); }
});

test('a settled attempt releases its binding by session guard: a clean success back to ready, twice is a no-op', (t) => {
  const f = fixture('wb-ws-release-');
  try {
    const row = f.repo.create({
      projectId: f.project.id, workItemId: f.workItemId, hulaneWorkItemId: 'REQ-950',
      repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    f.repo.recordPrepared(row.id, PREPARED, 'worker');
    f.repo.markCheck(row.id, { ok: true, problems: [], dirty: false }, 'check');
    const bound = f.repo.bindSession(row.id, 'ses_attempt00000000000000000000', 'opencode-run');
    assert.equal(bound.state, 'in_use');
    // A release guarded by another session's id is a no-op: only the settling session's own binding moves.
    const foreign = f.repo.releaseSession(row.id, {
      sessionId: 'ses_other000000000000000000000', outcome: 'succeeded', dirty: false, actor: 'worker-runtime',
    });
    assert.equal(foreign.state, 'in_use');
    assert.equal(foreign.opencode_session_id, 'ses_attempt00000000000000000000');
    assert.deepEqual(f.repo.events(row.id).map(event => event.action).at(-1), 'bound');
    // The clean success releases: ready again, the session id gone, the audit in the same transaction.
    const released = f.repo.releaseSession(row.id, {
      sessionId: 'ses_attempt00000000000000000000', outcome: 'succeeded', dirty: false, actor: 'worker-runtime',
      detail: { job_id: 'job-1' },
    });
    assert.equal(released.state, 'ready');
    assert.equal(released.opencode_session_id, null);
    assert.equal(released.dirty, false);
    const releasedEvent = f.repo.events(row.id).at(-1)!;
    assert.equal(releasedEvent.action, 'released');
    assert.deepEqual(releasedEvent.detail, {
      session_id: 'ses_attempt00000000000000000000', outcome: 'succeeded', dirty: false, job_id: 'job-1',
    });
    // A second release has nothing of this session left on the row: the same answer, no new event.
    const again = f.repo.releaseSession(row.id, {
      sessionId: 'ses_attempt00000000000000000000', outcome: 'succeeded', dirty: false, actor: 'worker-runtime',
    });
    assert.equal(again.state, 'ready');
    assert.deepEqual(f.repo.events(row.id).map(event => event.action).filter(a => a === 'released'), ['released']);
    // A null session id has nothing to release either.
    const nothing = f.repo.releaseSession(row.id, {
      sessionId: null, outcome: 'succeeded', dirty: false, actor: 'worker-runtime',
    });
    assert.equal(nothing.state, 'ready');
    assert.equal(f.repo.events(row.id).length, 5);
  } finally { f.dispose(); }
});

test('the release lands where the attempt ended: failure and cancellation wait, dirt is honest, a retry keeps its claim', (t) => {
  const f = fixture('wb-ws-release-outcome-');
  try {
    let sequence = 0;
    // One active row per work item: each outcome gets its own work item (the direct-rows precedent above).
    const mkBound = (): string => {
      sequence += 1;
      const workItemId = `b1b1b1b1-0000-4000-8000-${String(sequence + 1).padStart(12, '0')}`;
      f.database.connection.prepare(`
        INSERT INTO work_items(id, project_id, requirement_version_id, external_key, created_at, updated_at)
        VALUES (?, ?, (SELECT requirement_version_id FROM work_items WHERE id = ?), ?, ?, ?)
      `).run(workItemId, f.project.id, f.workItemId, `subtask-release-${sequence}`,
        new Date().toISOString(), new Date().toISOString());
      const row = f.repo.create({
        projectId: f.project.id, workItemId, hulaneWorkItemId: 'REQ-950',
        repoRoot: '/tmp/cmdb', actor: 'worker',
      });
      // One live worktree path at a time: each row names its own (the paths' uniqueness is on non-removed rows).
      f.repo.recordPrepared(row.id, { ...PREPARED, worktreePath: `${PREPARED.worktreePath}-${sequence}` }, 'worker');
      f.repo.markCheck(row.id, { ok: true, problems: [], dirty: false }, 'check');
      f.repo.bindSession(row.id, 'ses_attempt00000000000000000000', 'opencode-run');
      return row.id;
    };
    // A failed attempt parks the row at needs_attention, with the dirt the caller read riding along.
    const failed = f.repo.releaseSession(mkBound(), {
      sessionId: 'ses_attempt00000000000000000000', outcome: 'failed', dirty: true, actor: 'worker-runtime',
    });
    assert.equal(failed.state, 'needs_attention');
    assert.equal(failed.dirty, true);
    assert.equal(failed.opencode_session_id, null);
    // A cancelled attempt waits the same way.
    const cancelled = f.repo.releaseSession(mkBound(), {
      sessionId: 'ses_attempt00000000000000000000', outcome: 'cancelled', dirty: false, actor: 'worker-runtime',
    });
    assert.equal(cancelled.state, 'needs_attention');
    assert.equal(cancelled.dirty, false);
    // A success that left dirt is not a clean success: needs_attention says so.
    const dirtySuccess = f.repo.releaseSession(mkBound(), {
      sessionId: 'ses_attempt00000000000000000000', outcome: 'succeeded', dirty: true, actor: 'worker-runtime',
    });
    assert.equal(dirtySuccess.state, 'needs_attention');
    assert.equal(dirtySuccess.dirty, true);
    // A merely-backed-off retry keeps the in_use claim (the job still means to come back) — but the session
    // id is gone, and the next attempt re-verifies and re-binds.
    const retry = f.repo.releaseSession(mkBound(), {
      sessionId: 'ses_attempt00000000000000000000', outcome: 'retry_pending', dirty: false, actor: 'worker-runtime',
    });
    assert.equal(retry.state, 'in_use');
    assert.equal(retry.opencode_session_id, null);
    // A needs_attention row that released still binds again only after a real check passes.
    assert.throws(() => f.repo.bindSession(failed.id, 'ses_second0000000000000000000', 'opencode-run'),
      WorkspaceStateError);
  } finally { f.dispose(); }
});

test('a released-then-removed row has nothing left to release: removal is the end of the line', (t) => {
  const f = fixture('wb-ws-release-removed-');
  try {
    const row = f.repo.create({
      projectId: f.project.id, workItemId: f.workItemId, hulaneWorkItemId: 'REQ-950',
      repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    f.repo.recordPrepared(row.id, PREPARED, 'worker');
    f.repo.markCheck(row.id, { ok: true, problems: [], dirty: false }, 'check');
    f.repo.bindSession(row.id, 'ses_attempt00000000000000000000', 'opencode-run');
    f.repo.markRemoved(row.id, 'operator', { note: '人工确认移除' });
    const untouched = f.repo.releaseSession(row.id, {
      sessionId: 'ses_attempt00000000000000000000', outcome: 'failed', dirty: true, actor: 'worker-runtime',
    });
    assert.equal(untouched.state, 'removed');
    assert.deepEqual(f.repo.events(row.id).map(event => event.action).at(-1), 'removed');
    // A workspace row that does not exist has no row to release.
    assert.throws(() => f.repo.releaseSession('a1a1a1a1-0000-4000-8000-000000000009', {
      sessionId: 'ses_attempt00000000000000000000', outcome: 'failed', dirty: false, actor: 'worker-runtime',
    }), /Workspace not found/);
  } finally { f.dispose(); }
});

test('a concurrent check of a still-unnamed preparing row reports the fact but does not demote the row (rework C1)', (t) => {
  const f = fixture('wb-ws-check-race-');
  try {
    const row = f.repo.create({
      projectId: f.project.id, workItemId: f.workItemId, hulaneWorkItemId: 'REQ-950',
      repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    assert.equal(row.state, 'preparing');
    assert.equal(row.worktree_path, null);
    // The check honestly says "nothing to check yet" — and leaves the preparing row to its prepare.
    const raced = f.repo.markCheck(row.id, { ok: false, problems: ['工作区尚未完成准备，没有可检查的 worktree 路径'], dirty: false },
      'operator-api');
    assert.equal(raced.state, 'preparing');
    assert.notEqual(raced.last_checked_at, null);
    assert.deepEqual(f.repo.events(row.id).map(event => event.action),
      ['prepare_started', 'check_failed']);
    // The prepare therefore still records its naming and lands ready: the race no longer rejects a prepare.
    f.repo.recordPrepared(row.id, PREPARED, 'worker');
    const ready = f.repo.markCheck(row.id, { ok: true, problems: [], dirty: false }, 'check');
    assert.equal(ready.state, 'ready');
    assert.deepEqual(f.repo.events(row.id).map(event => event.action),
      ['prepare_started', 'check_failed', 'prepared', 'check_passed']);
  } finally { f.dispose(); }
});
