import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase, type RequirementContent } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';

const NO_REQ = '99999999-9999-4999-8999-999999999999';
const NO_ANALYSIS = '88888888-8888-4888-8888-888888888888';
const NO_CANDIDATE = '77777777-7777-4777-8777-777777777777';
const NO_PROJECT = '66666666-6666-4666-8666-666666666666';
const content: RequirementContent = {
  title: 'CMDB 扩容', background: '背景', goal: '目标', scope: '范围',
  environment: '扩容依赖 MySQL 8；资产走 /api/assets/1；指标由 monitoring 采集',
  acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }], priority: 'high', risk: '低',
};

function fixture() {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'wb-impact-api-'));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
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
