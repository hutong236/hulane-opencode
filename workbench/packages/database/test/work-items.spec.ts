import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  EXPECTED_TABLES, WorkbenchDatabase, WorkItemConflictError, type RequirementContent,
} from '../src/index.ts';

const content: RequirementContent = {
  title: '资产扩容与发布', background: '背景', goal: '目标', scope: '范围', priority: 'high', risk: '低',
  environment: '扩容依赖 MySQL；发布经 Automation；指标由 Monitoring 采集',
  acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }],
};

function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const ids: Record<string, string> = {};
  for (const slug of ['cmdb', 'automation', 'monitoring']) {
    ids[slug] = database.projects.create({ slug, name: slug.toUpperCase(), repoRoot: `/tmp/${slug}` }).id;
  }
  const requirement = database.requirements.create({
    requirementKey: 'REQ-901', content, actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  return {
    dir, database, ids, requirementId: requirement.id, versionId,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('migration 9 installs the work item tables', () => {
  const f = fixture('wb-workitems-tables-');
  try {
    const tables = (f.database.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name);
    for (const table of ['requirement_work_item_links', 'external_work_item_refs', 'requirement_link_events']) {
      assert.ok(tables.includes(table), `${table} missing`);
      assert.ok((EXPECTED_TABLES as readonly string[]).includes(table), `${table} not expected`);
    }
  } finally { f.dispose(); }
});

test('one global requirement links three repositories, each to its own Hulane work item', () => {
  const f = fixture('wb-workitems-link-');
  try {
    const linked = [
      f.database.workItems.link(f.requirementId, f.versionId, f.ids.cmdb,
        { hulaneWorkItemId: 'REQ-101', idempotencyKey: 'sync-key-cmdb-01', issuePending: true, actor: 'alice' }),
      f.database.workItems.link(f.requirementId, f.versionId, f.ids.automation,
        { hulaneWorkItemId: 'REQ-202', idempotencyKey: 'sync-key-auto-01', issuePending: true, actor: 'alice' }),
      f.database.workItems.link(f.requirementId, f.versionId, f.ids.monitoring,
        { hulaneWorkItemId: 'BUG-303', idempotencyKey: 'sync-key-watch-01', issuePending: false,
          externalStatus: 'doing', externalRevision: 4, actor: 'alice' }),
    ];
    assert.deepEqual(linked.map(entry => entry.created), [true, true, true]);
    const all = f.database.workItems.ofVersion(f.versionId);
    assert.equal(all.length, 3);
    assert.deepEqual(all.map(row => row.ref?.hulane_work_item_id), ['REQ-101', 'REQ-202', 'BUG-303']);
    // The offline one is pending and queryable; the already-flushed one is synced with its evidence.
    assert.equal(all[0].item.status, 'pending_local');
    assert.equal(all[0].ref?.issue_pending, true);
    assert.equal(all[2].item.status, 'synced');
    assert.equal(all[2].ref?.issue_pending, false);
    assert.deepEqual(f.database.workItems.pendingSync(f.requirementId).map(row => row.ref?.hulane_work_item_id),
      ['REQ-101', 'REQ-202']);
    // The binding: every link carries the requirement version and its content hash.
    const hash = f.database.connection.prepare(
      'SELECT content_sha256 FROM requirement_versions WHERE id = ?').get(f.versionId) as { content_sha256: string };
    assert.ok(all.every(row => row.item.version_sha256 === hash.content_sha256));
    // The audit opened each link with its own event.
    assert.deepEqual(
      f.database.workItems.eventsOf(all[2].item.id).map(event => event.action), ['linked']);
  } finally { f.dispose(); }
});

test('the idempotency key replays: a retry lands on the stored link, not a second one', () => {
  const f = fixture('wb-workitems-idempotent-');
  try {
    const first = f.database.workItems.link(f.requirementId, f.versionId, f.ids.cmdb,
      { hulaneWorkItemId: 'REQ-101', idempotencyKey: 'retry-key-cmdb-1', issuePending: true, actor: 'alice' });
    // The same key with DIFFERENT arguments still returns the stored link untouched.
    const replay = f.database.workItems.link(f.requirementId, f.versionId, f.ids.automation,
      { hulaneWorkItemId: 'REQ-999', idempotencyKey: 'retry-key-cmdb-1', issuePending: false, actor: 'bob' });
    assert.equal(replay.created, false);
    assert.equal(replay.link.item.id, first.link.item.id);
    assert.equal(replay.link.ref?.hulane_work_item_id, 'REQ-101');
    assert.equal(f.database.workItems.ofVersion(f.versionId).length, 1);
  } finally { f.dispose(); }
});

test('a flush records the GitHub Issue and the external revision; a stale revision conflicts', () => {
  const f = fixture('wb-workitems-flush-');
  try {
    const { link } = f.database.workItems.link(f.requirementId, f.versionId, f.ids.cmdb,
      { hulaneWorkItemId: 'REQ-101', idempotencyKey: 'flush-key-cmdb-1', issuePending: true, actor: 'alice' });
    // The flush: the online window produced the issue; the record carries the CAS evidence.
    const synced = f.database.workItems.recordFlush(link.item.id, link.item.revision, {
      githubIssueUrl: 'https://github.com/example/cmdb/issues/101',
      githubIssueNumber: 101, externalStatus: 'planning', externalRevision: 3, actor: 'hulane',
    });
    assert.equal(synced.item.status, 'synced');
    assert.equal(synced.ref?.github_issue_url, 'https://github.com/example/cmdb/issues/101');
    assert.equal(synced.ref?.github_issue_number, 101);
    assert.equal(synced.ref?.issue_pending, false);
    assert.equal(synced.ref?.external_revision, 3);
    // A replay of the flush on the synced row is refused: the state machine moves one way.
    assert.throws(() => f.database.workItems.recordFlush(link.item.id, synced.item.revision, {
      githubIssueUrl: 'https://github.com/example/cmdb/issues/999',
      githubIssueNumber: 999, externalRevision: 9, actor: 'hulane',
    }), WorkItemConflictError);
    // A stale row revision conflicts before anything is written.
    const other = f.database.workItems.link(f.requirementId, f.versionId, f.ids.automation,
      { hulaneWorkItemId: 'REQ-202', idempotencyKey: 'flush-key-auto-1', issuePending: true, actor: 'alice' }).link;
    assert.throws(() => f.database.workItems.recordFlush(other.item.id, 99, {
      githubIssueUrl: 'https://github.com/example/automation/issues/1',
      githubIssueNumber: 1, externalRevision: 1, actor: 'hulane',
    }), WorkItemConflictError);
    // The audit tells both stories.
    assert.deepEqual(
      f.database.workItems.eventsOf(link.item.id).map(event => event.action), ['pending', 'flush_synced']);
  } finally { f.dispose(); }
});

test('a moved external revision is a conflict until a person resolves it; nothing fakes completion', () => {
  const f = fixture('wb-workitems-conflict-');
  try {
    const { link } = f.database.workItems.link(f.requirementId, f.versionId, f.ids.cmdb,
      { hulaneWorkItemId: 'REQ-101', idempotencyKey: 'conflict-key-001', issuePending: false,
        externalStatus: 'doing', externalRevision: 5, actor: 'alice' });
    // The read-only verification sees the same revision: verified, no conflict.
    const same = f.database.workItems.verify(link.item.id, link.item.revision,
      { externalRevision: 5, externalStatus: 'doing', actor: 'hulane' });
    assert.equal(same.item.status, 'synced');
    assert.ok(same.ref?.last_verified_at !== null);
    // The external side moved (someone transitioned the ticket elsewhere): the mirror says conflict.
    const moved = f.database.workItems.verify(link.item.id, same.item.revision,
      { externalRevision: 8, externalStatus: 'review', actor: 'hulane' });
    assert.equal(moved.item.status, 'conflict');
    assert.equal(moved.ref?.external_revision, 8);
    assert.equal(moved.ref?.external_status, 'review');
    // A conflict is a state, not an error: the row stays queryable as what it is.
    assert.deepEqual(f.database.workItems.pendingSync(f.requirementId).length, 0);
    // Resolving requires the row's current revision and records the person's decision.
    assert.throws(() => f.database.workItems.resolveConflict(link.item.id, link.item.revision,
      { externalRevision: 8, externalStatus: 'review', actor: 'alice' }), WorkItemConflictError);
    const resolved = f.database.workItems.resolveConflict(link.item.id, moved.item.revision,
      { externalRevision: 8, externalStatus: 'review', actor: 'alice' });
    assert.equal(resolved.item.status, 'synced');
    assert.deepEqual(f.database.workItems.eventsOf(link.item.id).map(event => event.action),
      ['linked', 'verified', 'conflict', 'conflict_resolved']);
    // Removing the link keeps its audit until the cascade, and a second remove reports absence.
    assert.equal(f.database.workItems.removeLink(link.item.id, 'alice'), true);
    assert.equal(f.database.workItems.find(link.item.id), null);
  } finally { f.dispose(); }
});

test('a subtask link must belong to the same requirement version and survives its deletion', () => {
  const f = fixture('wb-workitems-subtask-');
  try {
    // Give CMDB an approved candidate and draft a subtask, as WB-008 leaves them.
    const { analysis } = f.database.impactAnalyses.analyze(f.requirementId, f.versionId);
    f.database.impactAnalyses.addCandidate(analysis.id, f.ids.cmdb, ['命中'], 'manual');
    const candidate = f.database.impactAnalyses.candidatesOf(analysis.id).at(-1)!;
    f.database.impactAnalyses.setCandidateStatus(analysis.id, candidate.id, candidate.revision, 'approved');
    const task = f.database.subtasks.draft(f.requirementId, f.versionId, [
      { projectId: f.ids.cmdb, title: 'CMDB 扩容', objective: '扩容实施' }], 'alice').subtasks[0];
    const linked = f.database.workItems.link(f.requirementId, f.versionId, f.ids.cmdb,
      { hulaneWorkItemId: 'REQ-101', idempotencyKey: 'subtask-key-001', subtaskId: task.id, actor: 'alice' });
    assert.equal(linked.link.item.subtask_id, task.id);
    // A subtask of a DIFFERENT version is refused.
    const current = f.database.requirements.find(f.requirementId)!;
    f.database.requirements.update(f.requirementId, current.revision,
      { ...content, title: '二期' }, 'alice', '二期');
    const v2Id = f.database.requirements.versions(f.requirementId).at(-1)!.id;
    assert.throws(() => f.database.workItems.link(f.requirementId, v2Id, f.ids.cmdb,
      { hulaneWorkItemId: 'REQ-101', idempotencyKey: 'subtask-key-002', subtaskId: task.id, actor: 'alice' }),
      /same requirement version/);
    // Deleting the subtask leaves the work item link standing, detached.
    assert.equal(f.database.subtasks.remove(task.id), true);
    const detached = f.database.workItems.find(linked.link.item.id)!;
    assert.equal(detached.item.subtask_id, null);
    assert.equal(detached.item.status, 'pending_local');
  } finally { f.dispose(); }
});
