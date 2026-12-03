import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  EXPECTED_TABLES, SubtaskConflictError, SubtaskDependencyError,
  WorkbenchDatabase, type RequirementContent,
} from '../src/index.ts';

const content = (title: string, environment: string): RequirementContent => ({
  title, background: '背景', goal: '目标', scope: '范围', environment,
  acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }], priority: 'high', risk: '低',
});

/** The WB-007 end state this builds on: three projects whose impact candidates a person has approved. */
function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const ids: Record<string, string> = {};
  for (const [slug, name] of [['cmdb', 'CMDB'], ['automation', 'Automation'], ['monitoring', 'Monitoring']] as const) {
    ids[slug] = database.projects.create({ slug, name, repoRoot: `/tmp/${slug}` }).id;
  }
  const requirement = database.requirements.create({
    requirementKey: 'REQ-901', content: content('资产扩容与发布', '扩容依赖 MySQL；发布经 Automation；指标由 Monitoring 采集'),
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const { analysis, candidates } = database.impactAnalyses.analyze(requirement.id, versionId);
  // The names in the environment text already drew rule candidates; whatever a project lacks is added by hand,
  // and every candidate a subtask may come from is approved, as WB-007's review leaves them.
  for (const slug of ['cmdb', 'automation', 'monitoring']) {
    const existing = candidates.find(row => row.project_id === ids[slug]);
    const candidate = existing ?? database.impactAnalyses.addCandidate(analysis.id, ids[slug], ['环境命中'], 'manual');
    database.impactAnalyses.setCandidateStatus(analysis.id, candidate.id, candidate.revision, 'approved');
  }
  return {
    dir, database, ids, requirementId: requirement.id, versionId, analysisId: analysis.id,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

function draftOf(projectId: string, order: number) {
  return {
    projectId,
    title: `子任务 ${order}`,
    objective: `实现第 ${order} 个项目的工作`,
    boundary: '只改本项目',
    inputContract: '影响分析候选',
    outputContract: '可运行变更',
    acceptance: ['构建通过', '测试通过'],
    executionOrder: order,
    risk: '低',
  };
}

test('migration 8 installs the subtask tables', () => {
  const f = fixture('wb-subtasks-tables-');
  try {
    const tables = (f.database.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name);
    for (const table of ['requirement_subtasks', 'requirement_subtask_dependencies',
      'requirement_subtask_events', 'requirement_dispatches', 'requirement_dispatch_subtasks']) {
      assert.ok(tables.includes(table), `${table} missing`);
      assert.ok((EXPECTED_TABLES as readonly string[]).includes(table), `${table} not expected`);
    }
  } finally { f.dispose(); }
});

test('drafting splits the version into one editable subtask per approved project, bound to version and hash', () => {
  const f = fixture('wb-subtasks-draft-');
  try {
    const sha = f.database.connection.prepare(
      'SELECT content_sha256 FROM requirement_versions WHERE id = ?').get(f.versionId) as { content_sha256: string };
    const first = f.database.subtasks.draft(f.requirementId, f.versionId, [
      draftOf(f.ids.cmdb, 1), draftOf(f.ids.automation, 2), draftOf(f.ids.monitoring, 3),
    ], 'alice');
    assert.equal(first.created, 3);
    assert.deepEqual(first.subtasks.map(row => row.project_slug), ['cmdb', 'automation', 'monitoring']);
    for (const row of first.subtasks) {
      assert.equal(row.status, 'draft');
      assert.equal(row.version_sha256, sha.content_sha256);
      assert.equal(row.analysis_id, f.analysisId);
      assert.deepEqual(row.acceptance, ['构建通过', '测试通过']);
    }
    // The acceptance example: the version splits into the three projects, each editable alone.
    const patched = f.database.subtasks.update(first.subtasks[1].id, 1, { title: '发布流水线接入', executionOrder: 5 }, 'bob');
    assert.equal(patched.title, '发布流水线接入');
    assert.equal(patched.execution_order, 5);
    // Drafting again adds nothing: one subtask per project and version.
    const again = f.database.subtasks.draft(f.requirementId, f.versionId, [draftOf(f.ids.cmdb, 1)], 'alice');
    assert.equal(again.created, 0);
    assert.equal(again.subtasks.length, 3);
    // History is on the row: created per task, plus the edit.
    assert.deepEqual(
      f.database.subtasks.eventsOf(first.subtasks[1].id).map(row => row.action), ['created', 'updated']);
  } finally { f.dispose(); }
});

test('only an approved candidate drafts; stale revisions and frozen states conflict', () => {
  const f = fixture('wb-subtasks-gate-');
  try {
    // A project that is not an approved candidate of this version cannot become a task.
    assert.throws(() => f.database.subtasks.draft(f.requirementId, f.versionId, [
      { projectId: '00000000-0000-0000-0000-000000000000', title: 't', objective: 'o' },
    ], 'alice'), /approved impact candidate/);
    const task = f.database.subtasks.draft(f.requirementId, f.versionId, [draftOf(f.ids.cmdb, 1)], 'alice').subtasks[0];
    // Optimistic lock: a stale revision is refused.
    assert.throws(() => f.database.subtasks.update(task.id, 99, { title: '竞态' }, 'bob'), SubtaskConflictError);
    // After confirm the task is frozen for edits.
    const confirmed = f.database.subtasks.dispatch(f.requirementId, f.versionId, 'dispatch-key-001',
      [{ subtaskId: task.id, expectedRevision: task.revision }], 'alice');
    assert.equal(confirmed.replayed, false);
    assert.equal(confirmed.subtasks[0].status, 'confirmed');
    assert.throws(
      () => f.database.subtasks.update(task.id, confirmed.subtasks[0].revision, { title: '改不动' }, 'bob'), /frozen/);
  } finally { f.dispose(); }
});

test('a dispatch replays by key without generating anything twice', () => {
  const f = fixture('wb-subtasks-idempotent-');
  try {
    const tasks = f.database.subtasks.draft(f.requirementId, f.versionId, [
      draftOf(f.ids.cmdb, 1), draftOf(f.ids.automation, 2),
    ], 'alice').subtasks;
    // The optimistic lock: a batch naming a stale revision fails whole, before anything is confirmed.
    assert.throws(
      () => f.database.subtasks.dispatch(f.requirementId, f.versionId, 'stale-key-0001',
        [{ subtaskId: tasks[0].id, expectedRevision: tasks[0].revision + 5 }], 'alice'),
      SubtaskConflictError);
    assert.ok(f.database.subtasks.ofVersion(f.versionId).every(row => row.status === 'draft'));
    const input = tasks.map(row => ({ subtaskId: row.id, expectedRevision: row.revision }));
    const first = f.database.subtasks.dispatch(f.requirementId, f.versionId, 'idempot-key-abc', input, 'alice');
    assert.equal(first.replayed, false);
    assert.equal(first.subtasks.length, 2);
    // The double click: the same key returns the stored dispatch, its tasks confirmed, nothing generated twice.
    const replay = f.database.subtasks.dispatch(f.requirementId, f.versionId, 'idempot-key-abc', input, 'alice');
    assert.equal(replay.replayed, true);
    assert.equal(replay.dispatch.id, first.dispatch.id);
    assert.deepEqual(replay.subtasks.map(row => row.id), first.subtasks.map(row => row.id));
    assert.ok(replay.subtasks.every(row => row.status === 'confirmed'));
    // A different key over already-confirmed tasks confirms nothing: every row refuses the stale draft state.
    assert.throws(
      () => f.database.subtasks.dispatch(f.requirementId, f.versionId, 'idempot-key-xyz', input, 'alice'),
      SubtaskConflictError);
    // The confirmation is recorded once per task, by exactly one dispatch.
    const stored = f.database.subtasks.storedDispatch(f.versionId, 'idempot-key-abc')!;
    assert.equal(f.database.subtasks.dispatchSubtasks(stored.id).length, 2);
    for (const row of first.subtasks) {
      assert.equal(
        f.database.subtasks.eventsOf(row.id).filter(event => event.action === 'confirmed').length, 1);
    }
  } finally { f.dispose(); }
});

test('a concurrent dispatch race: the loser replays the stored winner', () => {
  const f = fixture('wb-subtasks-race-');
  try {
    const task = f.database.subtasks.draft(f.requirementId, f.versionId, [draftOf(f.ids.cmdb, 1)], 'alice').subtasks[0];
    // Another process wins the key between our two calls: the confirm and the dispatch row land first.
    f.database.connection.prepare(
      "UPDATE requirement_subtasks SET status = 'confirmed' WHERE id = ?").run(task.id);
    f.database.connection.prepare(`
      INSERT INTO requirement_dispatches(id, requirement_id, requirement_version_id, dispatch_key, actor, created_at)
      VALUES ('11111111-1111-4111-8111-111111111111', ?, ?, 'race-key-12345', 'other', ?)
    `).run(f.requirementId, f.versionId, new Date().toISOString());
    f.database.connection.prepare(
      'INSERT INTO requirement_dispatch_subtasks(dispatch_id, subtask_id) VALUES (?, ?)')
      .run('11111111-1111-4111-8111-111111111111', task.id);
    const lost = f.database.subtasks.dispatch(f.requirementId, f.versionId, 'race-key-12345',
      [{ subtaskId: task.id, expectedRevision: task.revision }], 'alice');
    assert.equal(lost.replayed, true);
    assert.equal(lost.dispatch.id, '11111111-1111-4111-8111-111111111111');
    assert.deepEqual(lost.subtasks.map(row => row.id), [task.id]);
  } finally { f.dispose(); }
});

test('queuing hands a confirmed task over; drafts never appear in the dispatchable list', () => {
  const f = fixture('wb-subtasks-queue-');
  try {
    const tasks = f.database.subtasks.draft(f.requirementId, f.versionId, [
      draftOf(f.ids.cmdb, 1), draftOf(f.ids.automation, 2),
    ], 'alice').subtasks;
    // Before any dispatch the runner-visible list is empty even though tasks exist.
    assert.deepEqual(f.database.subtasks.dispatchableOfVersion(f.versionId), []);
    const confirmed = f.database.subtasks.dispatch(f.requirementId, f.versionId, 'queue-key-0001',
      tasks.map(row => ({ subtaskId: row.id, expectedRevision: row.revision })), 'alice').subtasks;
    assert.equal(f.database.subtasks.dispatchableOfVersion(f.versionId).length, 2);
    // A draft cannot be queued straight away.
    const later = f.database.subtasks.draft(f.requirementId, f.versionId, [draftOf(f.ids.monitoring, 3)], 'alice');
    const draft = later.subtasks.find(row => row.project_slug === 'monitoring')!;
    assert.throws(() => f.database.subtasks.queue(draft.id, draft.revision, 'alice'), SubtaskConflictError);
    assert.equal(f.database.subtasks.dispatchableOfVersion(f.versionId).length, 2);
    // The confirmed task queues; a stale revision does not.
    const queued = f.database.subtasks.queue(confirmed[0].id, confirmed[0].revision, 'alice');
    assert.equal(queued.status, 'queued');
    assert.throws(
      () => f.database.subtasks.queue(confirmed[1].id, confirmed[1].revision - 1, 'alice'), SubtaskConflictError);
    // A queued task is frozen against removal — it has been handed over.
    assert.throws(() => f.database.subtasks.remove(confirmed[0].id), /handed over/);
    assert.deepEqual(
      f.database.subtasks.eventsOf(confirmed[0].id).map(row => row.action), ['created', 'confirmed', 'queued']);
  } finally { f.dispose(); }
});

test('queue creates exactly one execution work item; repeats and stale queues never add a second row', () => {
  const f = fixture('wb-subtasks-handoff-');
  try {
    const workItemCount = (): number => (f.database.connection.prepare(
      'SELECT COUNT(*) AS n FROM work_items').get() as { n: number }).n;
    const tasks = f.database.subtasks.draft(f.requirementId, f.versionId, [
      draftOf(f.ids.cmdb, 1), draftOf(f.ids.automation, 2),
    ], 'alice').subtasks;
    // Drafting alone creates no execution work item.
    assert.equal(workItemCount(), 0);
    const confirmed = f.database.subtasks.dispatch(f.requirementId, f.versionId, 'handoff-key-001',
      tasks.map(row => ({ subtaskId: row.id, expectedRevision: row.revision })), 'alice').subtasks;
    // Confirmation alone creates none either — only the queue hands over.
    assert.equal(workItemCount(), 0);

    const queued = f.database.subtasks.queue(confirmed[0]!.id, confirmed[0]!.revision, 'alice');
    const rows = f.database.connection.prepare(
      'SELECT * FROM work_items').all() as Array<Record<string, any>>;
    assert.equal(rows.length, 1, 'queue creates exactly one execution work item');
    const row = rows[0]!;
    assert.equal(row.project_id, f.ids.cmdb, 'project_id comes from the subtask');
    assert.equal(row.requirement_version_id, f.versionId, 'requirement_version_id comes from the subtask');
    assert.equal(row.external_key, confirmed[0]!.id, 'external_key is the subtask id, never a REQ-x number');
    assert.equal(row.status, 'queued');
    assert.equal(row.revision, 1);
    const payload = JSON.parse(row.payload_json) as { subtask_id: string; title: string };
    assert.equal(payload.subtask_id, confirmed[0]!.id);
    assert.equal(payload.title, confirmed[0]!.title, 'payload carries the subtask title');
    assert.ok(row.created_at && row.updated_at);

    // Re-queuing the already-queued task and a stale-revision queue both conflict; the row count stands.
    assert.throws(() => f.database.subtasks.queue(queued.id, queued.revision, 'alice'), SubtaskConflictError);
    assert.throws(
      () => f.database.subtasks.queue(confirmed[1]!.id, confirmed[1]!.revision - 1, 'alice'), SubtaskConflictError);
    assert.equal(workItemCount(), 1, 'a repeated or stale queue never yields a second row');

    // The second confirmed task queues to its own row when its revision matches.
    f.database.subtasks.queue(confirmed[1]!.id, confirmed[1]!.revision, 'alice');
    assert.equal(workItemCount(), 2);
  } finally { f.dispose(); }
});

test('dependencies: ordering links, cycle refusal, and a depended-on task cannot be deleted', () => {
  const f = fixture('wb-subtasks-depend-');
  try {
    const tasks = f.database.subtasks.draft(f.requirementId, f.versionId, [
      draftOf(f.ids.cmdb, 1), draftOf(f.ids.automation, 2), draftOf(f.ids.monitoring, 3),
    ], 'alice').subtasks;
    const [cmdb, automation, monitoring] = tasks;
    f.database.subtasks.depend(automation.id, cmdb.id, 'alice');
    f.database.subtasks.depend(monitoring.id, automation.id, 'alice');
    assert.deepEqual(f.database.subtasks.dependenciesOf(automation.id).map(row => row.project_slug), ['cmdb']);
    assert.deepEqual(f.database.subtasks.dependentsOf(cmdb.id).map(row => row.project_slug), ['automation']);
    // A cycle in any depth is refused: cmdb depending on monitoring would close cmdb ← automation ← monitoring.
    assert.throws(() => f.database.subtasks.depend(cmdb.id, monitoring.id, 'alice'), SubtaskDependencyError);
    assert.throws(() => f.database.subtasks.depend(cmdb.id, cmdb.id, 'alice'), SubtaskDependencyError);
    // A repeated dependency adds nothing.
    f.database.subtasks.depend(automation.id, cmdb.id, 'alice');
    assert.equal(f.database.subtasks.dependenciesOf(automation.id).length, 1);
    // Deleting a depended-on task is refused until its dependents let go.
    assert.throws(() => f.database.subtasks.remove(cmdb.id), /depend on this one/);
    f.database.subtasks.undepend(monitoring.id, automation.id, 'alice');
    f.database.subtasks.undepend(automation.id, cmdb.id, 'alice');
    assert.equal(f.database.subtasks.remove(cmdb.id), true);
    assert.equal(f.database.subtasks.find(cmdb.id), null);
    // The dependency edits left their trace on the surviving rows.
    assert.deepEqual(
      f.database.subtasks.eventsOf(monitoring.id).map(row => row.action),
      ['created', 'dependency_added', 'dependency_removed']);
  } finally { f.dispose(); }
});

test('a new requirement version drafts its own linked tasks; the old version stays untouched', () => {
  const f = fixture('wb-subtasks-versions-');
  try {
    const v1 = f.database.subtasks.draft(f.requirementId, f.versionId, [draftOf(f.ids.cmdb, 1)], 'alice').subtasks;
    // A second version of the same requirement: its own content, its own hash, its own subtasks.
    const current = f.database.requirements.find(f.requirementId)!;
    f.database.requirements.update(f.requirementId, current.revision,
      content('资产扩容与发布（二期）', '扩容依赖 MySQL；发布经 Automation'), 'alice', '二期');
    const v2Id = f.database.requirements.versions(f.requirementId).at(-1)!.id;
    assert.notEqual(v2Id, f.versionId);
    f.database.impactAnalyses.analyze(f.requirementId, v2Id);
    const v2Analysis = f.database.impactAnalyses.findForVersion(v2Id)!;
    const v2Candidates = f.database.impactAnalyses.candidatesOf(v2Analysis.id);
    for (const slug of ['cmdb', 'automation']) {
      const existing = v2Candidates.find(row => row.project_id === f.ids[slug]);
      const candidate = existing ?? f.database.impactAnalyses.addCandidate(v2Analysis.id, f.ids[slug], ['环境命中'], 'manual');
      f.database.impactAnalyses.setCandidateStatus(v2Analysis.id, candidate.id, candidate.revision, 'approved');
    }
    const v2Sha = f.database.connection.prepare(
      'SELECT content_sha256 FROM requirement_versions WHERE id = ?').get(v2Id) as { content_sha256: string };
    const v2 = f.database.subtasks.draft(f.requirementId, v2Id, [draftOf(f.ids.cmdb, 1)], 'alice');
    assert.equal(v2.created, 1);
    assert.equal(v2.subtasks[0].requirement_version_id, v2Id);
    assert.equal(v2.subtasks[0].version_sha256, v2Sha.content_sha256);
    assert.notEqual(v2.subtasks[0].version_sha256, v1[0].version_sha256);
    // The old version's task is untouched and still bound to v1.
    assert.equal(f.database.subtasks.find(v1[0].id)!.requirement_version_id, f.versionId);
    // All of a requirement's tasks trace across its versions.
    assert.equal(f.database.subtasks.list(f.requirementId).length, 2);
  } finally { f.dispose(); }
});
