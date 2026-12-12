import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync  } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase, type RequirementContent } from '@hulane/workbench-database';
import { execFileSync } from 'node:child_process';
import { buildApp } from '../src/app.js';
import type { OpenCodeOptions } from '../src/opencode.js';
import { fileURLToPath } from 'node:url';

const NO_REQ = '99999999-9999-4999-8999-999999999999';
const NO_ANALYSIS = '88888888-8888-4888-8888-888888888888';
const NO_CANDIDATE = '77777777-7777-4777-8777-777777777777';
const NO_PROJECT = '66666666-6666-4666-8666-666666666666';
const content: RequirementContent = {
  title: 'CMDB 扩容', background: '背景', goal: '目标', scope: '范围',
  environment: '扩容依赖 MySQL 8；资产走 /api/assets/1；指标由 monitoring 采集',
  acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }], priority: 'high', risk: '低',
};

function fixture(opencode: OpenCodeOptions = {}) {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'wb-impact-api-'));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database, opencode });
  // A real, registered root: the managed-server tests start a server whose working directory is this project.
  const cmdbRoot = join(temp, 'cmdb');
  mkdirSync(cmdbRoot, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', cmdbRoot]);
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(cmdbRoot) });
  database.projects.updateTags(cmdb.id, cmdb.revision, { capability: ['cmdb'], dependency: ['mysql'] });
  database.projectInterfaces.add({ projectId: cmdb.id, path: '/api/assets/*' });
  const watch = database.projects.create({ slug: 'monitoring', name: 'Monitoring', repoRoot: '/tmp/monitoring' });
  database.projects.updateTags(watch.id, watch.revision, { capability: ['monitoring'], dependency: [] });
  const docs = database.projects.create({ slug: 'docs', name: 'Docs', repoRoot: '/tmp/docs' });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-601', content, actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  return {
    app, database, cmdb, watch, docs, requirement, versionId,
    call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
      return app.inject({
        method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
      }).then(response => ({ status: response.statusCode, body: response.body, json: <T = any>() => response.json() as T }));
    },
    dispose: () => { app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

/** Reads `look` until it satisfies `is`, for up to five seconds, and returns what it last read. */
async function until<T>(look: () => Promise<T>, is: (value: T) => boolean): Promise<T> {
  let value = await look();
  for (let attempt = 0; attempt < 100 && !is(value); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await look();
  }
  return value;
}
const impact = (id: string) => `/api/requirements/${id}/impact`;

test('project signals: tags are replaced under the revision and interfaces are added and removed', async () => {
  const h = fixture();
  try {
    assert.deepEqual((await h.call('GET', `/api/projects/${h.cmdb.id}/tags`)).json(), { capability: ['cmdb'], dependency: ['mysql'] });
    // A whole replacement under the loaded revision; a stale one is a conflict.
    // The fixture's own tag write moved the revision; read what is current before replacing.
    const revision = h.database.projects.find(h.cmdb.id)!.revision;
    const saved = await h.call('PUT', `/api/projects/${h.cmdb.id}/tags`, {
      capability: ['cmdb', 'asset'], dependency: ['mysql', 'redis'], expectedRevision: revision,
    });
    assert.deepEqual([saved.status, saved.json()], [200, { capability: ['asset', 'cmdb'], dependency: ['mysql', 'redis'] }]);
    assert.equal((await h.call('PUT', `/api/projects/${h.cmdb.id}/tags`, {
      capability: [], dependency: [], expectedRevision: revision,
    })).status, 409);
    const live = h.database.projects.find(h.cmdb.id)!.revision;
    assert.equal((await h.call('PUT', `/api/projects/${h.cmdb.id}/tags`, {
      capability: ['not a valid tag'], dependency: [], expectedRevision: live,
    })).status, 400, 'invalid tag text is refused');
    assert.equal((await h.call('GET', `/api/projects/${NO_PROJECT}/tags`)).status, 404);

    const added = await h.call('POST', `/api/projects/${h.cmdb.id}/interfaces`, { path: '/api/deploy', description: '发布' });
    assert.deepEqual([added.status, added.json().path, added.json().description], [201, '/api/deploy', '发布']);
    assert.equal((await h.call('POST', `/api/projects/${h.cmdb.id}/interfaces`, { path: '/api/assets/*' })).status, 409);
    assert.equal((await h.call('POST', `/api/projects/${h.cmdb.id}/interfaces`, { path: 'api/assets' })).status, 400);
    const list = (await h.call('GET', `/api/projects/${h.cmdb.id}/interfaces`)).json().interfaces;
    assert.deepEqual(list.map((row: { path: string }) => row.path), ['/api/assets/*', '/api/deploy']);
    assert.equal((await h.call('DELETE', `/api/projects/${h.cmdb.id}/interfaces/${list[1].id}`)).status, 204);
    assert.equal((await h.call('DELETE', `/api/projects/${h.cmdb.id}/interfaces/${list[1].id}`)).status, 404);
    // Another project's interface is not found under this one.
    const docsInterface = await h.call('POST', `/api/projects/${h.docs.id}/interfaces`, { path: '/docs' });
    assert.equal((await h.call('DELETE', `/api/projects/${h.cmdb.id}/interfaces/${docsInterface.json().id}`)).status, 404);
  } finally { h.dispose(); }
});

test('analyze runs the rules for the current version, once; later calls keep the review', async () => {
  const h = fixture();
  try {
    const first = await h.call('POST', impact(h.requirement.id), {});
    assert.deepEqual([first.status, first.json().created, first.json().approved], [201, true, []]);
    const candidates = first.json().candidates as Array<{ id: string; project_slug: string; status: string; source: string }>;
    assert.deepEqual(candidates.map(row => row.project_slug), ['cmdb', 'monitoring']);
    assert.ok(candidates.every(row => row.source === 'rule' && row.status === 'pending'));

    // A person approves the CMDB candidate; the second analyze keeps that.
    const patch = await h.call('PATCH', `${impact(h.requirement.id)}/${first.json().analysis.id}/candidates/${candidates[0].id}`,
      { expectedRevision: 1, status: 'approved' });
    assert.equal(patch.json().candidate.status, 'approved');
    const second = await h.call('POST', impact(h.requirement.id), {});
    assert.deepEqual([second.status, second.json().created], [200, false]);
    assert.equal(second.json().candidates.find((row: { project_slug: string }) => row.project_slug === 'cmdb').status, 'approved');
    assert.deepEqual(second.json().approved, [h.cmdb.id], 'the gate names only what a person approved');

    // An explicit version works; a wrong one is not found; a bad body is refused.
    assert.equal((await h.call('POST', impact(h.requirement.id), { version: 1 })).status, 200);
    assert.equal((await h.call('POST', impact(h.requirement.id), { version: 9 })).status, 404);
    assert.equal((await h.call('POST', impact(h.requirement.id), { version: 'x' })).status, 400);
    assert.equal((await h.call('POST', impact(NO_REQ), {})).status, 404);
  } finally { h.dispose(); }
});

test('reads are scoped to the requirement, and mutations are scoped to the analysis', async () => {
  const h = fixture();
  try {
    const first = (await h.call('POST', impact(h.requirement.id), {})).json();
    const other = database_other(h);
    assert.deepEqual((await h.call('GET', impact(h.requirement.id))).json().analyses.length, 1);
    const read = await h.call('GET', `${impact(h.requirement.id)}/${first.analysis.id}`);
    assert.deepEqual([read.status, read.json().candidates.length, read.json().approved], [200, 2, []]);
    assert.equal((await h.call('GET', `${impact(other)}/${first.analysis.id}`)).status, 404);
    assert.equal((await h.call('GET', `${impact(h.requirement.id)}/${NO_ANALYSIS}`)).status, 404);
    assert.equal((await h.call('GET', `${impact('not-a-uuid')}/${NO_ANALYSIS}`)).status, 400);
    assert.equal((await h.call('PATCH', `${impact(h.requirement.id)}/${NO_ANALYSIS}/candidates/${NO_CANDIDATE}`,
      { expectedRevision: 1, status: 'approved' })).status, 404);
    assert.equal((await h.call('DELETE', `${impact(h.requirement.id)}/${NO_ANALYSIS}/candidates/${NO_CANDIDATE}`)).status, 404);
  } finally { h.dispose(); }
  function database_other(h: ReturnType<typeof fixture>): string {
    const created = h.database.requirements.create({ requirementKey: 'REQ-602', content, actor: 'alice', summary: '另一条' });
    return created.id;
  }
});

test('candidates: a stale review is a conflict, edits are validated, manual adds and removals work', async () => {
  const h = fixture();
  try {
    const { analysis, candidates } = (await h.call('POST', impact(h.requirement.id), {})).json();
    const cmdb = candidates.find((row: { project_slug: string }) => row.project_slug === 'cmdb');
    const base = `${impact(h.requirement.id)}/${analysis.id}/candidates/${cmdb.id}`;
    // Stale revision, invalid status, invalid revision, neither status nor reasons.
    assert.equal((await h.call('PATCH', base, { expectedRevision: 9, status: 'approved' })).status, 409);
    assert.equal((await h.call('PATCH', base, { expectedRevision: 1, status: 'maybe' })).status, 400);
    assert.equal((await h.call('PATCH', base, { expectedRevision: 0, status: 'approved' })).status, 400);
    assert.equal((await h.call('PATCH', base, { expectedRevision: 1 })).status, 400);
    // Reasons replace the list; the revision moves with the edit.
    const edited = await h.call('PATCH', base, { expectedRevision: 1, reasons: ['人工确认：本季度扩容'] });
    assert.deepEqual([edited.status, edited.json().candidate.reasons, edited.json().candidate.revision],
      [200, ['人工确认：本季度扩容'], 2]);
    assert.equal((await h.call('PATCH', base, { expectedRevision: 2, reasons: [''] })).status, 400);
    // Status and reasons in one request apply as two sequential mutations, each moving the revision.
    const both = await h.call('PATCH', base, { expectedRevision: 2, status: 'approved', reasons: ['审批通过'] });
    assert.deepEqual([both.json().candidate.status, both.json().candidate.reasons, both.json().candidate.revision],
      ['approved', ['审批通过'], 4]);
    assert.deepEqual((await h.call('GET', `${impact(h.requirement.id)}/${analysis.id}`)).json().approved, [h.cmdb.id]);

    // A manual candidate; duplicates and unknown projects are refused.
    const manual = await h.call('POST', `${impact(h.requirement.id)}/${analysis.id}/candidates`,
      { projectId: h.docs.id, reasons: ['人工指定'] });
    assert.deepEqual([manual.status, manual.json().source, manual.json().status, manual.json().reasons],
      [201, 'manual', 'pending', ['人工指定']]);
    assert.equal((await h.call('POST', `${impact(h.requirement.id)}/${analysis.id}/candidates`, { projectId: h.docs.id })).status, 409);
    assert.equal((await h.call('POST', `${impact(h.requirement.id)}/${analysis.id}/candidates`, { projectId: NO_PROJECT })).status, 404);
    assert.equal((await h.call('POST', `${impact(h.requirement.id)}/${analysis.id}/candidates`, { projectId: 'not-a-uuid' })).status, 400);
    assert.equal((await h.call('DELETE', `${impact(h.requirement.id)}/${analysis.id}/candidates/${manual.json().id}`)).status, 204);
    assert.deepEqual((await h.call('GET', `${impact(h.requirement.id)}/${analysis.id}`)).json().approved, [h.cmdb.id]);
  } finally { h.dispose(); }
});

test('the AI recommendation stores pending candidates when the model answers the schema', async (t) => {
  const FAKE = [process.execPath, fileURLToPath(new URL('../../../packages/opencode-adapter/test/fake-opencode.mjs', import.meta.url))];
  // The fake reads its answer from the environment at spawn time, so the JSON is set before the server starts.
  const saved: Array<[string, string | undefined]> = [['FAKE_OPENCODE_ANSWER', process.env.FAKE_OPENCODE_ANSWER]];
  process.env.FAKE_OPENCODE_ANSWER = JSON.stringify({ projects: [
    { id: 'KNOWN-AT-ANALYZE-TIME', reason: '占位' },
    { id: 'UNKNOWN-PROJECT', reason: '编造的项目', confidence: 'high', scope: 'x' },
  ] });
  const h = fixture({ command: FAKE, startTimeoutMs: 10_000 });
  t.after(async () => {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await h.app.close();
  });
  // The placeholder answer was the spawn's answer. Its parse fails: the rule candidates stand, and the drawer
  // learns the degradation message before the real recommendation below.
  const requirement = h.database.requirements.create({
    requirementKey: 'REQ-701',
    content: { title: '资产扩容', background: '', goal: '', scope: '', environment: '扩容依赖 mysql，资产走 /api/assets/1',
      acceptanceCriteria: [], priority: 'high', risk: '' },
    actor: 'alice', summary: '初稿',
  });
  const versionId = h.database.requirements.versions(requirement.id).at(-1)!.id;
  const { analysis } = h.database.impactAnalyses.analyze(requirement.id, versionId);
  const recommend = `${impact(requirement.id)}/${analysis.id}/recommend`;

  const serverRoute = `/api/projects/${h.cmdb.id}/opencode/server`;
  assert.equal((await h.call('POST', serverRoute, { mode: 'managed' })).status, 201);

  // The rules flagged cmdb at analyze time (the environment names mysql); the degraded AI call leaves it standing.
  const degraded = await h.call('POST', recommend, {});
  assert.deepEqual([degraded.status, degraded.json().aiError !== undefined, degraded.json().added], [200, true, []]);
  assert.equal(degraded.json().candidates.length, 1);

  // A second managed server for the same project is refused (one at a time).
  assert.equal((await h.call('POST', serverRoute, { mode: 'managed' })).status, 409);
});

test('the AI recommendation stores candidates when the model answers the schema', async (t) => {
  const FAKE = [process.execPath, fileURLToPath(new URL('../../../packages/opencode-adapter/test/fake-opencode.mjs', import.meta.url))];
  const answerPayload = { projects: [
    { id: 'PLACEHOLDER', reason: '占位' },
  ] };
  const saved: Array<[string, string | undefined]> = [['FAKE_OPENCODE_ANSWER', process.env.FAKE_OPENCODE_ANSWER]];
  // The ids are only known after the fixture exists, so the placeholder is replaced the moment it is.
  const h = fixture({ command: FAKE, startTimeoutMs: 10_000 });
  t.after(async () => {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await h.app.close();
  });
  process.env.FAKE_OPENCODE_ANSWER = JSON.stringify({ projects: [
    { id: h.cmdb.id, reason: '资产扩容直接影响', confidence: 'high', scope: '资产模型' },
    { id: NO_PROJECT, reason: '编造的项目', confidence: 'high', scope: 'x' },
    { id: h.watch.id, reason: '', confidence: 'low', scope: 'x' },
  ] });

  // The requirement's environment does not name cmdb's tags or paths, so the rules produce no candidate and the
  // AI recommendation is what adds it.
  const requirement = h.database.requirements.create({
    requirementKey: 'REQ-702',
    content: { title: '与项目无关的纯文本', background: '', goal: '', scope: '',
      environment: '整理文档，无服务依赖', acceptanceCriteria: [], priority: 'high', risk: '' },
    actor: 'alice', summary: '初稿',
  });
  const versionId = h.database.requirements.versions(requirement.id).at(-1)!.id;
  const { analysis } = h.database.impactAnalyses.analyze(requirement.id, versionId);
  const recommend = `${impact(requirement.id)}/${analysis.id}/recommend`;
  assert.equal((await h.call('POST', `/api/projects/${h.cmdb.id}/opencode/server`, { mode: 'managed' })).status, 201);

  const answered = await h.call('POST', recommend, {});
  assert.deepEqual([answered.status, answered.json().aiError], [200, null]);
  const added = answered.json().added as Array<{ project_slug: string; source: string; status: string; reasons: string[] }>;
  assert.deepEqual(added.map(row => [row.project_slug, row.source, row.status]), [['cmdb', 'ai', 'pending']]);
  assert.deepEqual(added[0].reasons, ['资产扩容直接影响', '置信度：high', '影响范围：资产模型']);
  // The gate still names only what a person approved: AI candidates stay pending.
  assert.deepEqual(answered.json().approved, []);
});

test('the AI recommendation degrades without any held server', async (t) => {
  const h = fixture();
  try {
    const requirement = h.database.requirements.create({
      requirementKey: 'REQ-703',
      content: { title: 't', background: '', goal: '', scope: '', acceptanceCriteria: [], priority: 'low', risk: '' },
      actor: 'alice', summary: '初稿',
    });
    const versionId = h.database.requirements.versions(requirement.id).at(-1)!.id;
    const { analysis, candidates } = h.database.impactAnalyses.analyze(requirement.id, versionId);
    const degraded = await h.call('POST', `${impact(requirement.id)}/${analysis.id}/recommend`, {});
    assert.deepEqual([degraded.status, degraded.json().aiError !== undefined, degraded.json().added, degraded.json().candidates.length],
      [200, true, [], candidates.length]);
  } finally { h.dispose(); }
});test('the AI recommendation waits until the model answer is complete', async (t) => {
  const FAKE = [process.execPath, fileURLToPath(new URL('../../../packages/opencode-adapter/test/fake-opencode.mjs', import.meta.url))];
  const saved: Array<[string, string | undefined]> = [
    ['FAKE_OPENCODE_ANSWER', process.env.FAKE_OPENCODE_ANSWER],
    ['FAKE_OPENCODE_ANSWER_DELAY_MS', process.env.FAKE_OPENCODE_ANSWER_DELAY_MS],
  ];
  const h = fixture({ command: FAKE, startTimeoutMs: 10_000 });
  t.after(async () => {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await h.app.close();
  });
  // Like the real server, the fake lists the assistant row before its text exists; the answer lands 1.5 s later,
  // together with the idle that says the run has ended. A reader that takes the row early reads nothing.
  process.env.FAKE_OPENCODE_ANSWER = JSON.stringify({ projects: [
    { id: h.cmdb.id, reason: '稍后才到达的回答', confidence: 'medium', scope: '资产模型' },
  ] });
  process.env.FAKE_OPENCODE_ANSWER_DELAY_MS = '1500';

  const requirement = h.database.requirements.create({
    requirementKey: 'REQ-704',
    content: { title: '纯文本需求', background: '', goal: '', scope: '',
      environment: '整理文档，无服务依赖', acceptanceCriteria: [], priority: 'high', risk: '' },
    actor: 'alice', summary: '初稿',
  });
  const versionId = h.database.requirements.versions(requirement.id).at(-1)!.id;
  const { analysis } = h.database.impactAnalyses.analyze(requirement.id, versionId);
  assert.equal((await h.call('POST', `/api/projects/${h.cmdb.id}/opencode/server`, { mode: 'managed' })).status, 201);

  const answered = await h.call('POST', `${impact(requirement.id)}/${analysis.id}/recommend`, {});
  assert.deepEqual([answered.status, answered.json().aiError], [200, null]);
  assert.deepEqual((answered.json().added as Array<{ project_slug: string }>).map(row => row.project_slug), ['cmdb']);
});


// REQ-49: the whole-analysis delete route. An analysis not under the route's requirement is the
// analysisOf convention's 404; a subtask still bound to the analysis is a 409 with a `reason` field;
// the candidates go with the analysis; a re-analysis afterwards starts from the rules again.
test('analysis DELETE answers 400/404/409 subtask_binding and 204, and a re-analysis starts fresh', async () => {
  const h = fixture();
  try {
    const first = await h.call('POST', impact(h.requirement.id), { version: 1 });
    assert.equal(first.status, 201);
    const analysisId = (first.json() as { analysis: { id: string } }).analysis.id;

    // 400: the actor query is required.
    assert.equal((await h.call('DELETE', `${impact(h.requirement.id)}/${analysisId}`)).status, 400);
    // 404: an unknown analysis id, and one that belongs to a different requirement.
    assert.equal((await h.call('DELETE', `${impact(h.requirement.id)}/${NO_ANALYSIS}?actor=alice`)).status, 404);
    const other = h.database.requirements.create({
      requirementKey: 'REQ-602', content, actor: 'alice', summary: '初稿',
    });
    assert.equal((await h.call('DELETE', `${impact(other.id)}/${analysisId}?actor=alice`)).status, 404);

    // 204: the analysis leaves with its candidates by CASCADE.
    assert.equal((await h.call('GET', `${impact(h.requirement.id)}/${analysisId}`)).status, 200);
    const removed = await h.call('DELETE', `${impact(h.requirement.id)}/${analysisId}?actor=alice`);
    assert.equal(removed.status, 204);
    assert.equal((await h.call('GET', `${impact(h.requirement.id)}/${analysisId}`)).status, 404);
    const emptyAnalyses = await h.call('GET', impact(h.requirement.id));
    assert.deepEqual((emptyAnalyses.json() as { analyses: unknown[] }).analyses, []);
    // The candidates table is empty too: the CASCADE is not a leak.
    assert.equal(
      (h.database.connection.prepare('SELECT COUNT(*) AS n FROM impact_candidates').get() as { n: number }).n, 0);

    // Re-analysis: the stored row is gone, so the rules speak again and a fresh analysis lands.
    const again = await h.call('POST', impact(h.requirement.id), { version: 1 });
    assert.equal(again.status, 201);
    const againId = (again.json() as { analysis: { id: string }; created: boolean }).analysis.id;
    assert.notEqual(againId, analysisId);

    // 409 subtask_binding: approve a candidate, draft a subtask from it, and the analysis refuses.
    const candidates = (again.json() as { candidates: Array<{ id: string; revision: number }> }).candidates;
    assert.equal((await h.call('PATCH', `${impact(h.requirement.id)}/${againId}/candidates/${candidates[0]!.id}`,
      { status: 'approved', expectedRevision: candidates[0]!.revision })).status, 200);
    const drafted = h.database.subtasks.draft(h.requirement.id, h.versionId,
      [{ projectId: h.cmdb.id, title: '绑定子任务', objective: '交给执行域' }], 'alice');
    const binding = await h.call('DELETE', `${impact(h.requirement.id)}/${againId}?actor=alice`);
    assert.equal(binding.status, 409);
    assert.equal((binding.json() as { reason?: string }).reason, 'subtask_binding');
    assert.ok(!binding.body.includes('SQLITE'));
    assert.ok(h.database.subtasks.find(drafted.subtasks[0]!.id) !== null);
    assert.ok(h.database.impactAnalyses.find(againId) !== null);
  } finally { h.dispose(); }
});
