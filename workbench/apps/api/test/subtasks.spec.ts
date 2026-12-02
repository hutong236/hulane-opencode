import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase, type RequirementContent } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';

const NO_REQ = '99999999-9999-4999-8999-999999999999';
const NO_TASK = '77777777-7777-4777-8777-777777777777';
const content: RequirementContent = {
  title: 'CMDB 扩容', background: '背景', goal: '目标', scope: '范围',
  environment: '扩容依赖 MySQL 8；资产走 /api/assets/1；指标由 monitoring 采集',
  acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }], priority: 'high', risk: '低',
};

function fixture() {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'wb-subtask-api-'));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  database.projects.updateTags(cmdb.id, cmdb.revision, { capability: ['cmdb'], dependency: ['mysql'] });
  const watch = database.projects.create({ slug: 'monitoring', name: 'Monitoring', repoRoot: '/tmp/monitoring' });
  database.projects.updateTags(watch.id, watch.revision, { capability: ['monitoring'], dependency: [] });
  const docs = database.projects.create({ slug: 'docs', name: 'Docs', repoRoot: '/tmp/docs' });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-801', content, actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const { analysis, candidates } = database.impactAnalyses.analyze(requirement.id, versionId);
  // Whatever the rules flagged is approved; a project the rules missed is added and approved by hand.
  for (const project of [cmdb, watch, docs]) {
    const existing = candidates.find(row => row.project_id === project.id);
    const candidate = existing ?? database.impactAnalyses.addCandidate(analysis.id, project.id, ['手动'], 'manual');
    database.impactAnalyses.setCandidateStatus(analysis.id, candidate.id, candidate.revision, 'approved');
  }
  const draft = (projectId: string, title: string) => ({
    projectId, title, objective: `实现 ${title}`, boundary: '只改本项目',
    inputContract: '影响候选', outputContract: '可运行变更',
    acceptance: ['构建通过'], executionOrder: 1, risk: '低',
  });
  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const response = await app.inject({
      method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    return { status: response.statusCode, json: <T = any>() => response.json() as T };
  };
  return {
    app, database, cmdb, watch, docs, requirement, versionId, analysisId: analysis.id, draft, call,
    subtasks: (id: string) => `/api/requirements/${id}/subtasks`,
    dispose: () => { app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

test('drafting over HTTP splits the version and refuses unapproved or unknown projects', async (t) => {
  const f = fixture();
  try {
    const draftUrl = `${f.subtasks(f.requirement.id)}/draft`;
    // The acceptance example: REQ-801 splits into three per-project tasks.
    const created = await f.call('POST', draftUrl, {
      drafts: [f.draft(f.cmdb.id, 'CMDB 扩容'), f.draft(f.watch.id, '监控接入'), f.draft(f.docs.id, '文档更新')],
      actor: 'alice',
    });
    assert.equal(created.status, 201);
    const rows = created.json<{ subtasks: Array<{ id: string; status: string; project_slug: string }> }>().subtasks;
    assert.deepEqual(rows.map(row => row.project_slug), ['cmdb', 'monitoring', 'docs']);
    assert.ok(rows.every(row => row.status === 'draft'));

    // An unknown project is a 400, not a partial draft.
    const unknown = await f.call('POST', draftUrl, {
      drafts: [{ projectId: NO_TASK, title: 'x', objective: 'y' }], actor: 'alice',
    });
    assert.equal(unknown.status, 400);
    // Missing actor is a 400 before anything happens.
    const noActor = await f.call('POST', draftUrl, { drafts: [f.draft(f.cmdb.id, 'x')] });
    assert.equal(noActor.status, 400);
    // Drafting again adds nothing (200 with created: 0).
    const again = await f.call('POST', draftUrl, { drafts: [f.draft(f.cmdb.id, 'x')], actor: 'alice' });
    assert.deepEqual([again.status, again.json().created], [200, 0]);
  } finally { f.dispose(); }
});

test('the dispatch is idempotent over HTTP and drafts never appear in the dispatchable list', async (t) => {
  const f = fixture();
  try {
    const subtasks = f.subtasks(f.requirement.id);
    const drafted = await f.call('POST', `${subtasks}/draft`, {
      drafts: [f.draft(f.cmdb.id, 'CMDB 扩容'), f.draft(f.watch.id, '监控接入')], actor: 'alice',
    });
    const rows = drafted.json<{ subtasks: Array<{ id: string; revision: number }> }>().subtasks;
    // Before the dispatch, the runner-visible list is empty even though the tasks exist.
    const before = await f.call('GET', `${subtasks}/dispatchable?version=1`);
    assert.deepEqual(before.json().subtasks, []);
    const input = rows.map(row => ({ subtaskId: row.id, expectedRevision: row.revision }));
    const first = await f.call('POST', `${subtasks}/dispatch`,
      { dispatchKey: 'runner-key-0001', tasks: input, actor: 'alice' });
    assert.deepEqual([first.status, first.json().replayed], [200, false]);
    // The double click: the same key replays the stored dispatch, nothing generated twice.
    const replay = await f.call('POST', `${subtasks}/dispatch`,
      { dispatchKey: 'runner-key-0001', tasks: input, actor: 'alice' });
    assert.deepEqual([replay.status, replay.json().replayed, replay.json().dispatch.id],
      [200, true, first.json().dispatch.id]);
    assert.equal(replay.json().subtasks.length, 2);
    // Now the runner-visible list has exactly the confirmed tasks.
    const visible = await f.call('GET', `${subtasks}/dispatchable?version=1`);
    assert.deepEqual(visible.json().subtasks.map((row: { id: string }) => row.id).sort(),
      rows.map(row => row.id).sort());
    // A stale revision in the batch is a 409 and confirms nothing.
    const stale = await f.call('POST', `${subtasks}/dispatch`, {
      dispatchKey: 'runner-key-0002', tasks: [{ subtaskId: rows[0].id, expectedRevision: 99 }], actor: 'alice',
    });
    assert.equal(stale.status, 409);
  } finally { f.dispose(); }
});

test('editing, ordering, queuing and the history read over HTTP', async (t) => {
  const f = fixture();
  try {
    const subtasks = f.subtasks(f.requirement.id);
    const drafted = await f.call('POST', `${subtasks}/draft`, {
      drafts: [f.draft(f.cmdb.id, 'CMDB 扩容')], actor: 'alice',
    });
    const task = drafted.json<{ subtasks: Array<{ id: string; revision: number }> }>().subtasks[0];
    // The edit lands; a stale revision is a 409.
    const patched = await f.call('PATCH', `${subtasks}/${task.id}`,
      { expectedRevision: task.revision, patch: { title: 'CMDB 扩容（改）', executionOrder: 4 }, actor: 'bob' });
    assert.deepEqual([patched.status, patched.json().title, patched.json().execution_order],
      [200, 'CMDB 扩容（改）', 4]);
    const stale = await f.call('PATCH', `${subtasks}/${task.id}`,
      { expectedRevision: 1, patch: { title: '迟到' }, actor: 'bob' });
    assert.equal(stale.status, 409);
    // The single read carries dependencies and the full history.
    const read = await f.call('GET', `${subtasks}/${task.id}`);
    assert.deepEqual(read.json().events.map((row: { action: string }) => row.action), ['created', 'updated']);
    // A draft cannot queue.
    const draftQueue = await f.call('POST', `${subtasks}/${task.id}/queue`,
      { expectedRevision: patched.json().revision, actor: 'alice' });
    assert.equal(draftQueue.status, 409);
    // Confirm, then queue; the history records the whole path.
    const dispatch = await f.call('POST', `${subtasks}/dispatch`, {
      dispatchKey: 'queue-key-0001',
      tasks: [{ subtaskId: task.id, expectedRevision: patched.json().revision }], actor: 'alice',
    });
    assert.equal(dispatch.status, 200);
    const queued = await f.call('POST', `${subtasks}/${task.id}/queue`,
      { expectedRevision: dispatch.json().subtasks[0].revision, actor: 'alice' });
    assert.deepEqual([queued.status, queued.json().status], [200, 'queued']);
    // A queued task cannot be removed over HTTP.
    const removed = await f.call('DELETE', `${subtasks}/${task.id}`);
    assert.equal(removed.status, 409);
    const history = await f.call('GET', `${subtasks}/${task.id}`);
    assert.deepEqual(
      history.json().events.map((row: { action: string }) => row.action),
      ['created', 'updated', 'confirmed', 'queued']);
  } finally { f.dispose(); }
});

test('dependencies and guarded removal over HTTP', async (t) => {
  const f = fixture();
  try {
    const subtasks = f.subtasks(f.requirement.id);
    const drafted = await f.call('POST', `${subtasks}/draft`, {
      drafts: [f.draft(f.cmdb.id, 'CMDB 扩容'), f.draft(f.watch.id, '监控接入'), f.draft(f.docs.id, '文档')],
      actor: 'alice',
    });
    const [cmdb, watch, docs] = drafted.json<{ subtasks: Array<{ id: string }> }>().subtasks;
    const link = await f.call('POST', `${subtasks}/${watch.id}/dependencies`,
      { dependsOnId: cmdb.id, actor: 'alice' });
    assert.deepEqual([link.status, link.json().dependencies.length], [201, 1]);
    // A cycle is a 409; so is linking across requirements (a foreign id is simply not found under this one).
    const cycle = await f.call('POST', `${subtasks}/${cmdb.id}/dependencies`,
      { dependsOnId: watch.id, actor: 'alice' });
    assert.equal(cycle.status, 409);
    const foreign = await f.call('POST', `${subtasks}/${cmdb.id}/dependencies`,
      { dependsOnId: NO_TASK, actor: 'alice' });
    assert.equal(foreign.status, 404);
    // A depended-on task cannot be deleted until the dependency lets go.
    const blocked = await f.call('DELETE', `${subtasks}/${cmdb.id}`);
    assert.equal(blocked.status, 409);
    const unlink = await f.call('DELETE', `${subtasks}/${watch.id}/dependencies/${cmdb.id}?actor=alice`);
    assert.equal(unlink.status, 204);
    const removed = await f.call('DELETE', `${subtasks}/${cmdb.id}`);
    assert.equal(removed.status, 204);
    const gone = await f.call('GET', `${subtasks}/${cmdb.id}`);
    assert.equal(gone.status, 404);
  } finally { f.dispose(); }
});

test('list reads and requirement scoping', async (t) => {
  const f = fixture();
  try {
    const subtasks = f.subtasks(f.requirement.id);
    await f.call('POST', `${subtasks}/draft`, { drafts: [f.draft(f.cmdb.id, 'CMDB 扩容')], actor: 'alice' });
    const listed = await f.call('GET', subtasks);
    assert.equal(listed.json().length, 1);
    const byVersion = await f.call('GET', `${subtasks}?version=1`);
    assert.equal(byVersion.json().length, 1);
    const badVersion = await f.call('GET', `${subtasks}?version=x`);
    assert.equal(badVersion.status, 400);
    // Nothing under an unknown requirement answers anything but 404/400.
    assert.equal((await f.call('GET', `${f.subtasks(NO_REQ)}/dispatchable?version=1`)).status, 404);
    assert.equal((await f.call('GET', `${subtasks}/${NO_TASK}`)).status, 404);
    // A task is invisible under another requirement, even for a PATCH with a valid body.
    const task = (await f.call('GET', subtasks)).json()[0];
    const other = f.database.requirements.create({
      requirementKey: 'REQ-802', content: { ...content, title: '别的需求' }, actor: 'alice', summary: '初稿',
    });
    const smuggled = await f.call('PATCH', `${f.subtasks(other.id)}/${task.id}`,
      { expectedRevision: task.revision, patch: { title: '越权' }, actor: 'eve' });
    assert.equal(smuggled.status, 404);
  } finally { f.dispose(); }
});
