import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';
import { defaultHulaneSourceRoot } from '../src/hulane-diagnostics.js';
import { fixturePrefix } from './fixture-prefix.js';

/**
 * The designer routes of REQ-31 (WB-027 CP1): the error mapping (400 itemized / 404 / 409), the
 * environment-facts matrix against a real registered repository (installed / unknown / protected /
 * disabled agent and MCP entries, fail-closed without facts), concurrent publish of the same bytes,
 * the export→import round-trip and the zero-side-effect preview.
 */

const SIMPLE = { steps: [{ key: 'intake', kind: 'intake' }] };
const WITH_AGENT = { steps: [{ key: 'run', kind: 'agent', payload: { agent: 'worker-a' } }] };
const WITH_HULANE_AGENT = { steps: [{ key: 'run', kind: 'agent', payload: { agent: 'hulane-reviewer' } }] };
const WITH_HELPER = { steps: [{ key: 'call', kind: 'mcp', payload: { server: 'helper' } }] };
const WITH_CONTROL = { steps: [{ key: 'call', kind: 'mcp', payload: { server: 'hulane-control' } }] };
const WITH_OFF = { steps: [{ key: 'call', kind: 'mcp', payload: { server: 'off' } }] };
const WITH_GHOST_MCP = { steps: [{ key: 'call', kind: 'mcp', payload: { server: 'ghost-server' } }] };

async function setup(prefix: string) {
  const temp = mkdtempSync(fixturePrefix(prefix));
  const db = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const sourceRoot = defaultHulaneSourceRoot();
  const app = buildApp({ database: db, hulane: { sourceRoot }, configScan: { sourceRoot } });
  // A real registered repository whose discovered environment is fully shaped for the matrix: one local
  // agent, three MCP servers (a helper, the protected entry, a disabled one).
  const repo = join(temp, 'target');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), 'target\n');
  execFileSync('git', ['-C', repo, 'add', '--', 'README.md']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Workbench Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial'], { stdio: 'ignore' });
  mkdirSync(join(repo, '.opencode', 'agents'), { recursive: true });
  writeFileSync(join(repo, '.opencode', 'agents', 'worker-a.md'),
    '---\ndescription: "Fixture worker"\nmode: subagent\n---\n\nFixture body.\n');
  writeFileSync(join(repo, 'opencode.json'), JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      servers: {
        helper: { command: ['node', 'helper.js'] },
        'hulane-control': { command: ['node', 'control.js'] },
        off: { command: ['node', 'off.js'], disabled: true },
      },
    },
  }));
  const registered = await app.inject({
    method: 'POST', url: '/api/projects', payload: { path: repo, slug: 'target', name: 'Target' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const projectId = registered.json().id as string;
  const designer = (database: WorkbenchDatabase) => database.workflowDesigner;
  const createDraft = async (body: Record<string, unknown>) => app.inject({
    method: 'POST', url: '/api/workflows/designer/drafts', payload: { source: 'blank', actor: 'alice', ...body },
  });
  return {
    temp, app, db, repo, projectId, designer, createDraft,
    dispose: async () => { await app.close(); db.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

const countOf = (db: WorkbenchDatabase, table: string): number =>
  (db.connection.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

test('draft routes: create, list, get, CAS patch, delete, and the not-found mapping', async (t) => {
  const f = await setup('wb-api-designer-crud-');
  t.after(() => f.dispose());
  const created = await f.createDraft({ name: 'crud-flow' });
  assert.equal(created.statusCode, 201);
  const draft = created.json();
  assert.equal(draft.name, 'crud-flow');
  assert.equal(draft.revision, 1);

  const list = await f.app.inject({ url: '/api/workflows/designer/drafts' });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().drafts.length, 1);

  const badId = await f.app.inject({ url: '/api/workflows/designer/drafts/not-a-uuid' });
  assert.equal(badId.statusCode, 400);
  const missing = await f.app.inject({ url: `/api/workflows/designer/drafts/00000000-0000-4000-8000-000000000001` });
  assert.equal(missing.statusCode, 404);

  const patched = await f.app.inject({
    method: 'PATCH', url: `/api/workflows/designer/drafts/${draft.id}`,
    payload: { revision: 1, document: SIMPLE },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal(patched.json().revision, 2);
  const stale = await f.app.inject({
    method: 'PATCH', url: `/api/workflows/designer/drafts/${draft.id}`,
    payload: { revision: 1, document: { steps: [] } },
  });
  assert.equal(stale.statusCode, 409);

  const badBody = await f.app.inject({
    method: 'PATCH', url: `/api/workflows/designer/drafts/${draft.id}`, payload: { revision: 2 },
  });
  assert.equal(badBody.statusCode, 400);

  const removed = await f.app.inject({ method: 'DELETE', url: `/api/workflows/designer/drafts/${draft.id}` });
  assert.equal(removed.statusCode, 204);
  const removedAgain = await f.app.inject({ method: 'DELETE', url: `/api/workflows/designer/drafts/${draft.id}` });
  assert.equal(removedAgain.statusCode, 404);
});

test('publish routes: the environment-facts matrix lands or refuses exactly as discovered', async (t) => {
  const f = await setup('wb-api-designer-matrix-');
  t.after(() => f.dispose());
  const before = countOf(f.db, 'workflow_definitions');
  // Installed agent, facts injected via the registered project: the publish lands.
  const good = await (await f.createDraft({ name: 'matrix-good', document: WITH_AGENT })).json();
  const ok = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${good.id}/publish`, payload: { projectId: f.projectId },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().definition.version, 1);
  assert.equal(ok.json().replayed, false);
  assert.equal(countOf(f.db, 'workflow_definitions'), before + 1);
  // A plain helper MCP server publishes the same way.
  const helper = await (await f.createDraft({ name: 'matrix-helper', document: WITH_HELPER })).json();
  const okHelper = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${helper.id}/publish`, payload: { projectId: f.projectId },
  });
  assert.equal(okHelper.statusCode, 200, okHelper.body);
  // The hulane source agents exist in the catalog but are not installed in the project: refused.
  const uninstalled = await (await f.createDraft({ name: 'matrix-uninstalled', document: WITH_HULANE_AGENT })).json();
  const refusedUninstalled = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${uninstalled.id}/publish`, payload: { projectId: f.projectId },
  });
  assert.equal(refusedUninstalled.statusCode, 400);
  assert.match(refusedUninstalled.json().errors.join('; '), /hulane-reviewer/);
  // The protected hulane-control entry: refused.
  const control = await (await f.createDraft({ name: 'matrix-control', document: WITH_CONTROL })).json();
  const refusedControl = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${control.id}/publish`, payload: { projectId: f.projectId },
  });
  assert.equal(refusedControl.statusCode, 400);
  assert.match(refusedControl.json().errors.join('; '), /hulane-control/);
  // A disabled entry: refused.
  const off = await (await f.createDraft({ name: 'matrix-off', document: WITH_OFF })).json();
  const refusedOff = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${off.id}/publish`, payload: { projectId: f.projectId },
  });
  assert.equal(refusedOff.statusCode, 400);
  assert.match(refusedOff.json().errors.join('; '), /disabled/);
  // An undiscovered entry: refused.
  const ghost = await (await f.createDraft({ name: 'matrix-ghost', document: WITH_GHOST_MCP })).json();
  const refusedGhost = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${ghost.id}/publish`, payload: { projectId: f.projectId },
  });
  assert.equal(refusedGhost.statusCode, 400);
  // No project, but the document carries agent/mcp steps: fail-closed, nothing lands.
  const noFacts = await (await f.createDraft({ name: 'matrix-nofacts', document: WITH_AGENT })).json();
  const refusedNoFacts = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${noFacts.id}/publish`, payload: {},
  });
  assert.equal(refusedNoFacts.statusCode, 400);
  assert.match(refusedNoFacts.json().errors.join('; '), /fail-closed/);
  assert.equal(countOf(f.db, 'workflow_definitions'), before + 2);
  // A document without agent/mcp steps publishes without any project.
  const plain = await (await f.createDraft({ name: 'matrix-plain', document: SIMPLE })).json();
  const okPlain = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${plain.id}/publish`, payload: {},
  });
  assert.equal(okPlain.statusCode, 200, okPlain.body);
  // A CAS mismatch on the draft revision refuses with 409.
  const cas = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${plain.id}/publish`, payload: { expectedRevision: 99 },
  });
  assert.equal(cas.statusCode, 409);
  // An unknown draft is a 404.
  const missing = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/00000000-0000-4000-8000-000000000009/publish`, payload: {},
  });
  assert.equal(missing.statusCode, 404);
});

test('concurrent publish of the same bytes converges on exactly one version', async (t) => {
  const f = await setup('wb-api-designer-concurrent-');
  t.after(() => f.dispose());
  const draft = await (await f.createDraft({ name: 'race-flow', document: SIMPLE })).json();
  const before = countOf(f.db, 'workflow_definitions');
  const [first, second] = await Promise.all([
    f.app.inject({ method: 'POST', url: `/api/workflows/designer/drafts/${draft.id}/publish`, payload: {} }),
    f.app.inject({ method: 'POST', url: `/api/workflows/designer/drafts/${draft.id}/publish`, payload: {} }),
  ]);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(second.statusCode, 200, second.body);
  // Both publishers received the SAME definition: exactly one version exists for the same bytes.
  assert.equal(new Set([first.json().definition.id, second.json().definition.id]).size, 1);
  assert.equal(countOf(f.db, 'workflow_definitions'), before + 1);
  const replayed = [first.json().replayed, second.json().replayed].sort();
  assert.deepEqual(replayed, [false, true]);
  const pointer = await f.app.inject({ url: '/api/workflows/designer/published/race-flow' });
  assert.equal(pointer.statusCode, 200);
  assert.equal(pointer.json().definition_id, first.json().definition.id);
});

test('pointer routes: read, default rollback, explicit rollback and its conflicts', async (t) => {
  const f = await setup('wb-api-designer-pointer-');
  t.after(() => f.dispose());
  const draft = await (await f.createDraft({ name: 'rb-flow', document: SIMPLE })).json();
  const v1 = (await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${draft.id}/publish`, payload: {},
  })).json();
  await f.app.inject({
    method: 'PATCH', url: `/api/workflows/designer/drafts/${draft.id}`,
    payload: { revision: 1, document: { steps: [{ key: 'intake', kind: 'intake' }, { key: 'extra', kind: 'intake', dependsOn: ['intake'] }] } },
  });
  const v2 = (await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${draft.id}/publish`, payload: {},
  })).json();
  assert.equal(v2.definition.version, 2);
  // The pointer read.
  const pointer = await f.app.inject({ url: '/api/workflows/designer/published/rb-flow' });
  assert.equal(pointer.statusCode, 200);
  assert.equal(pointer.json().definition_id, v2.definition.id);
  assert.ok(pointer.json().definition.schema_sha256, 'the pointer carries its definition');
  const badName = await f.app.inject({ url: '/api/workflows/designer/published/NOT-A-NAME' });
  assert.equal(badName.statusCode, 400);
  const unpublished = await f.app.inject({ url: '/api/workflows/designer/published/never-published' });
  assert.equal(unpublished.statusCode, 404);
  // The default rollback steps back one version; the definitions and their bytes stay.
  const rolled = await f.app.inject({
    method: 'POST', url: '/api/workflows/designer/published/rb-flow/rollback', payload: { actor: 'bob' },
  });
  assert.equal(rolled.statusCode, 200, rolled.body);
  assert.equal(rolled.json().definition_id, v1.definition.id);
  // The CAS on the pointer: a stale expectation is a 409.
  const conflict = await f.app.inject({
    method: 'POST', url: '/api/workflows/designer/published/rb-flow/rollback',
    payload: { expectedDefinitionId: v2.definition.id },
  });
  assert.equal(conflict.statusCode, 409);
  // An explicit target from another name is a 404.
  const wrongTarget = await f.app.inject({
    method: 'POST', url: '/api/workflows/designer/published/rb-flow/rollback',
    payload: { toDefinitionId: '00000000-0000-4000-8000-000000000009' },
  });
  assert.equal(wrongTarget.statusCode, 404);
  // A name without a pointer has nothing to roll back.
  const nothing = await f.app.inject({
    method: 'POST', url: '/api/workflows/designer/published/never-published/rollback', payload: {},
  });
  assert.equal(nothing.statusCode, 404);
});

test('export and import routes round-trip the canonical bytes; the format guard refuses', async (t) => {
  const f = await setup('wb-api-designer-envelope-');
  t.after(() => f.dispose());
  const draft = await (await f.createDraft({ name: 'rt-flow', document: SIMPLE })).json();
  const published = (await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${draft.id}/publish`, payload: {},
  })).json();
  const exported = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/definitions/${published.definition.id}/export`, payload: {},
  });
  assert.equal(exported.statusCode, 200, exported.body);
  const envelope = exported.json();
  assert.equal(envelope.name, 'rt-flow');
  assert.equal(envelope.document_sha256, published.definition.schema_sha256);
  const imported = await f.app.inject({
    method: 'POST', url: '/api/workflows/designer/imports', payload: { envelope, projectId: f.projectId },
  });
  assert.equal(imported.statusCode, 201, imported.body);
  assert.equal(imported.json().name, 'rt-flow');
  assert.equal(imported.json().project_id, f.projectId);
  // Republishing the import replays the same definition: the canonical sha256 is equal end to end.
  const republished = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${imported.json().id}/publish`, payload: { projectId: f.projectId },
  });
  assert.equal(republished.statusCode, 200);
  assert.equal(republished.json().definition.id, published.definition.id);
  assert.equal(republished.json().replayed, true);
  assert.equal(republished.json().definition.schema_sha256, published.definition.schema_sha256);
  // The format guard: unknown format and damaged checksum refuse with the itemized 400.
  const wrongFormat = await f.app.inject({
    method: 'POST', url: '/api/workflows/designer/imports',
    payload: { envelope: { ...envelope, format: 'other' } },
  });
  assert.equal(wrongFormat.statusCode, 400);
  assert.match(wrongFormat.json().errors.join('; '), /format/);
  const wrongChecksum = await f.app.inject({
    method: 'POST', url: '/api/workflows/designer/imports',
    payload: { envelope: { ...envelope, document_sha256: 'a'.repeat(64) } },
  });
  assert.equal(wrongChecksum.statusCode, 400);
  const missingBody = await f.app.inject({
    method: 'POST', url: '/api/workflows/designer/imports', payload: {},
  });
  assert.equal(missingBody.statusCode, 400);
  // The export of an unknown definition is a 404.
  const missingExport = await f.app.inject({
    method: 'POST', url: '/api/workflows/designer/definitions/00000000-0000-4000-8000-000000000009/export', payload: {},
  });
  assert.equal(missingExport.statusCode, 404);
});

test('the preview route returns the validation and the order and the run-side tables gain nothing', async (t) => {
  const f = await setup('wb-api-designer-preview-');
  t.after(() => f.dispose());
  const before = {
    runs: countOf(f.db, 'workflow_runs'), steps: countOf(f.db, 'workflow_steps'), jobs: countOf(f.db, 'jobs'),
  };
  const good = await (await f.createDraft({ name: 'preview-good', document: WITH_AGENT })).json();
  const preview = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${good.id}/preview`, payload: { projectId: f.projectId },
  });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.json().validation.valid, true);
  assert.deepEqual(preview.json().order, ['run']);
  // Without the project the same draft reports the fail-closed error instead.
  const closed = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${good.id}/preview`, payload: {},
  });
  assert.equal(closed.statusCode, 200);
  assert.equal(closed.json().validation.valid, false);
  assert.match(closed.json().validation.errors.join('; '), /fail-closed/);
  // A broken document reports the itemized errors.
  const bad = await (await f.createDraft({
    name: 'preview-bad',
    document: { steps: [{ key: 'run', kind: 'agent', payload: {} }] },
  })).json();
  const failed = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${bad.id}/preview`, payload: { projectId: f.projectId },
  });
  assert.equal(failed.statusCode, 200);
  assert.equal(failed.json().validation.valid, false);
  assert.match(failed.json().validation.errors.join('; '), /named agent/);
  assert.deepEqual(failed.json().order, []);
  // The unknown draft is a 404 and nothing ever landed in the run-side tables.
  const missing = await f.app.inject({
    method: 'POST', url: '/api/workflows/designer/drafts/00000000-0000-4000-8000-000000000009/preview', payload: {},
  });
  assert.equal(missing.statusCode, 404);
  assert.equal(countOf(f.db, 'workflow_runs'), before.runs);
  assert.equal(countOf(f.db, 'workflow_steps'), before.steps);
  assert.equal(countOf(f.db, 'jobs'), before.jobs);
});

// U5 regression (REQ-34): `workflow_drafts.project_id` is ON DELETE RESTRICT, so unregistering a project
// whose draft is bound to it used to fail with 500. The delete transaction now unbinds the drafts first —
// they survive as the global user assets they are, never silently deleted (CASCADE was rejected on purpose).
test('unregistering a project with a bound draft unbinds the draft instead of failing', async (t) => {
  const f = await setup('wb-api-designer-u5-');
  t.after(() => f.dispose());
  const created = await f.createDraft({ name: 'bound-flow', projectId: f.projectId });
  assert.equal(created.statusCode, 201, created.body);
  const draftId = created.json().id as string;

  const removed = await f.app.inject({ method: 'DELETE', url: `/api/projects/${f.projectId}` });
  assert.equal(removed.statusCode, 204, removed.body);

  const row = f.db.connection.prepare('SELECT name, project_id, document_json FROM workflow_drafts WHERE id = ?')
    .get(draftId) as { name: string; project_id: string | null; document_json: string } | undefined;
  assert.ok(row, 'the bound draft survives the project deletion');
  assert.equal(row.name, 'bound-flow');
  assert.equal(row.project_id, null, 'the draft is unbound, its document intact');
  assert.ok(JSON.parse(row.document_json));
});

// The unbound-draft shape stays untouched: a project without bound drafts deletes as before, and a global
// (never bound) draft is not part of the project's delete transaction at all.
test('unregistering a project leaves unbound drafts and their global rows untouched', async (t) => {
  const f = await setup('wb-api-designer-u5-unbound-');
  t.after(() => f.dispose());
  const created = await f.createDraft({ name: 'global-flow' });
  assert.equal(created.statusCode, 201, created.body);
  const draftId = created.json().id as string;

  const removed = await f.app.inject({ method: 'DELETE', url: `/api/projects/${f.projectId}` });
  assert.equal(removed.statusCode, 204, removed.body);

  const row = f.db.connection.prepare('SELECT project_id FROM workflow_drafts WHERE id = ?').get(draftId) as
    { project_id: string | null } | undefined;
  assert.ok(row, 'the unbound draft survives the project deletion');
  assert.equal(row.project_id, null);
  const count = f.db.connection.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number };
  assert.equal(count.n, 0, 'the project itself is gone');
});
