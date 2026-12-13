import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { ROSTER_FILE_NAME } from '@hulane/workbench-database';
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
  // The execution roster (REQ-43): the matrix's agent documents publish only when the named agent is
  // registered, so the fixture declares worker-a read-only beside the discovered environment.
  writeFileSync(join(repo, ROSTER_FILE_NAME), `${JSON.stringify({
    entries: [{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false }],
  }, null, 2)}\n`);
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

test('draft deletion joins the audit: the 204 names its actor, the 404 lands nothing, and the events route reads without writing', async (t) => {
  const f = await setup('wb-api-designer-audit-');
  t.after(() => f.dispose());
  const created = await f.createDraft({ name: 'audit-flow' });
  const draft = created.json();
  // The 204 response face is unchanged, and the actor rides the optional body (the web client sends none
  // and the route answers as the web default).
  const noBody = await f.app.inject({ method: 'DELETE', url: `/api/workflows/designer/drafts/${draft.id}` });
  assert.equal(noBody.statusCode, 204);
  assert.equal(noBody.body, '');
  const events = await f.app.inject({ url: '/api/workflows/designer/events' });
  assert.equal(events.statusCode, 200);
  type EventRow = { id: string; name: string; action: string; detail: Record<string, unknown>; actor: string; created_at: string };
  const trailOf = (response: { json: () => unknown }): EventRow[] =>
    (response.json() as { events: EventRow[] }).events;
  assert.deepEqual(trailOf(events).map(row => [row.name, row.action, row.actor]), [
    ['audit-flow', 'draft_saved', 'alice'],
    ['audit-flow', 'draft_deleted', 'web'],
  ]);
  assert.deepEqual(trailOf(events).at(-1)!.detail, {
    draft_id: draft.id, revision: 1, project_id: null,
  });
  // A 404 deletion lands no event.
  const missing = await f.app.inject({
    method: 'DELETE', url: '/api/workflows/designer/drafts/00000000-0000-4000-8000-000000000001',
    payload: { actor: 'bob' },
  });
  assert.equal(missing.statusCode, 404);
  assert.equal(trailOf(await f.app.inject({ url: '/api/workflows/designer/events' })).length, 2);
  // The name filter narrows to one workflow; an unknown name answers an empty list, an invalid name is 400.
  const other = await (await f.createDraft({ name: 'quiet-flow' })).json();
  assert.equal(other.name, 'quiet-flow');
  const filtered = await f.app.inject({ url: '/api/workflows/designer/events?name=quiet-flow' });
  assert.equal(filtered.statusCode, 200);
  assert.deepEqual(trailOf(filtered).map(row => [row.name, row.action]), [['quiet-flow', 'draft_saved']]);
  const empty = await f.app.inject({ url: '/api/workflows/designer/events?name=nobody-flow' });
  assert.equal(empty.statusCode, 200);
  assert.deepEqual(trailOf(empty), []);
  const invalid = await f.app.inject({ url: '/api/workflows/designer/events?name=NOT_A_NAME' });
  assert.equal(invalid.statusCode, 400);
  // The route is read-only: the whole trail and the drafts answer identically after every query above.
  const after = await f.app.inject({ url: '/api/workflows/designer/events' });
  assert.deepEqual(trailOf(after), [...trailOf(events), ...trailOf(filtered)]);
  const drafts = await f.app.inject({ url: '/api/workflows/designer/drafts' });
  assert.deepEqual((drafts.json() as { drafts: Array<{ name: string }> }).drafts.map(row => row.name), ['quiet-flow']);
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
  // REQ-37 D4: a project_task step targeting the registered project (by slug) publishes; the registry
  // rides the same assembled facts, so no explicit facts ever travel the wire.
  const task = await (await f.createDraft({
    name: 'matrix-task', document: { steps: [{ key: 'hand', kind: 'project_task', payload: { project: 'target' } }] },
  })).json();
  const okTask = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${task.id}/publish`, payload: { projectId: f.projectId },
  });
  assert.equal(okTask.statusCode, 200, okTask.body);
  // A target outside the registered projects refuses, nothing lands.
  const ghostTask = await (await f.createDraft({
    name: 'matrix-task-ghost', document: { steps: [{ key: 'hand', kind: 'project_task', payload: { project: 'ghost-project' } }] },
  })).json();
  const refusedGhostTask = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${ghostTask.id}/publish`, payload: { projectId: f.projectId },
  });
  assert.equal(refusedGhostTask.statusCode, 400);
  assert.match(refusedGhostTask.json().errors.join('; '), /不在注册项目清单内/);
  // No project, but the document carries agent/mcp steps: fail-closed, nothing lands.
  const noFacts = await (await f.createDraft({ name: 'matrix-nofacts', document: WITH_AGENT })).json();
  const refusedNoFacts = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${noFacts.id}/publish`, payload: {},
  });
  assert.equal(refusedNoFacts.statusCode, 400);
  assert.match(refusedNoFacts.json().errors.join('; '), /fail-closed/);
  assert.equal(countOf(f.db, 'workflow_definitions'), before + 3);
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

// REQ-51: the published delete route. The run fixture is the runs table's handover shape (a work item
// binding a requirement version) — the guard counts every run state, terminal included.
function seedRun(db: WorkbenchDatabase, definitionId: string): string {
  const projectId = db.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' }).id;
  const requirement = db.requirements.create({
    requirementKey: 'REQ-951', content: {
      title: '审计删除', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    }, actor: 'alice', summary: '初稿',
  });
  const versionId = db.requirements.versions(requirement.id).at(-1)!.id;
  const itemId = 'd7d7d7d7-0000-4000-8000-000000000001';
  db.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, created_at, updated_at)
    VALUES (?, ?, ?, 'req-951-run-1', ?, ?)
  `).run(itemId, projectId, versionId, '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z');
  const runId = 'd7d7d7d7-0000-4000-8000-000000000002';
  db.connection.prepare(`
    INSERT INTO workflow_runs(id, definition_id, work_item_id, status, frozen_json, frozen_sha256, created_at)
    VALUES (?, ?, ?, 'succeeded', '{}', ?, ?)
  `).run(runId, definitionId, itemId, 'a'.repeat(64), '2026-12-13T00:00:00.000Z');
  return runId;
}

test('the published delete route: 400 guards, 204 clears three tables, a run reference is a 409, unknown is 404', async (t) => {
  const f = await setup('wb-api-designer-delpub-');
  t.after(() => f.dispose());
  const draft = await (await f.createDraft({ name: 'del-flow', document: SIMPLE })).json();
  const v1 = (await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${draft.id}/publish`, payload: {},
  })).json();
  const sibling = await (await f.createDraft({ name: 'keep-flow', document: SIMPLE })).json();
  await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${sibling.id}/publish`, payload: {},
  });
  const runId = seedRun(f.db, v1.definition.id);

  // The guards: a non-name path and a missing actor are 400s, before anything is looked up.
  const badName = await f.app.inject({ method: 'DELETE', url: '/api/workflows/designer/published/NOT-A-NAME?actor=bob' });
  assert.equal(badName.statusCode, 400);
  const noActor = await f.app.inject({ method: 'DELETE', url: '/api/workflows/designer/published/del-flow' });
  assert.equal(noActor.statusCode, 400);
  const emptyActor = await f.app.inject({ method: 'DELETE', url: '/api/workflows/designer/published/del-flow?actor=%20%20' });
  assert.equal(emptyActor.statusCode, 400);

  // The run-reference refusal: even a terminal run pins the name, 409 with the fixed reason and the
  // referencing run ids, and nothing anywhere has moved.
  const tablesBefore = [
    countOf(f.db, 'workflow_definitions'), countOf(f.db, 'workflow_published'),
    countOf(f.db, 'workflow_publish_events'), countOf(f.db, 'workflow_runs'),
  ];
  const referenced = await f.app.inject({ method: 'DELETE', url: '/api/workflows/designer/published/del-flow?actor=bob' });
  assert.equal(referenced.statusCode, 409);
  assert.equal(referenced.json().reason, 'run_reference');
  assert.deepEqual(referenced.json().runs, [runId]);
  assert.deepEqual([
    countOf(f.db, 'workflow_definitions'), countOf(f.db, 'workflow_published'),
    countOf(f.db, 'workflow_publish_events'), countOf(f.db, 'workflow_runs'),
  ], tablesBefore, 'the refusal is a guard, not a partial delete');

  // The run cleanup channel unblocks it; then the delete clears all three tables in one transaction,
  // leaves the sibling name whole, and a repeat and an unknown name are 404s.
  f.db.connection.prepare('DELETE FROM workflow_runs WHERE id = ?').run(runId);
  const deleted = await f.app.inject({ method: 'DELETE', url: '/api/workflows/designer/published/del-flow?actor=bob' });
  assert.equal(deleted.statusCode, 204);
  assert.equal(deleted.body, '');
  assert.equal(countOf(f.db, 'workflow_definitions'), 1);
  assert.equal(countOf(f.db, 'workflow_published'), 1);
  assert.ok(countOf(f.db, 'workflow_publish_events') >= 1, 'the sibling keeps its audit rows');
  assert.equal((f.db.connection.prepare(
    'SELECT COUNT(*) AS n FROM workflow_publish_events WHERE name = ?').get('del-flow') as { n: number }).n, 0);
  const pointer = await f.app.inject({ url: '/api/workflows/designer/published/keep-flow' });
  assert.equal(pointer.statusCode, 200);
  const repeat = await f.app.inject({ method: 'DELETE', url: '/api/workflows/designer/published/del-flow?actor=bob' });
  assert.equal(repeat.statusCode, 404);
  const unknown = await f.app.inject({ method: 'DELETE', url: '/api/workflows/designer/published/never-published?actor=bob' });
  assert.equal(unknown.statusCode, 404);
  // After the delete the name can publish fresh from version 1.
  const freshDraft = await (await f.createDraft({ name: 'del-flow', document: SIMPLE })).json();
  const fresh = (await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${freshDraft.id}/publish`, payload: {},
  })).json();
  assert.equal(fresh.definition.version, 1);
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

// ---------------------------------------------------------------------------
// REQ-27 (WB-027 CP2): the TOCTOU settlement (D4) and the pointer wiring.
// ---------------------------------------------------------------------------

/** A second registered repository whose discovery knows no agents — the override target of case 2. */
async function registerBareProject(f: Awaited<ReturnType<typeof setup>>) {
  const bareRepo = join(f.temp, 'bare');
  execFileSync('git', ['init', '-q', '-b', 'main', bareRepo]);
  writeFileSync(join(bareRepo, 'README.md'), 'bare\n');
  execFileSync('git', ['-C', bareRepo, 'add', '--', 'README.md']);
  execFileSync('git', ['-C', bareRepo, '-c', 'user.name=Workbench Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial'], { stdio: 'ignore' });
  const registered = await f.app.inject({
    method: 'POST', url: '/api/projects', payload: { path: bareRepo, slug: 'bare', name: 'Bare' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  return registered.json().id as string;
}

/** Seeds one execution work item over a fresh requirement version (the runs route's binding row). */
function seedWorkItem(f: Awaited<ReturnType<typeof setup>>, itemId: string): void {
  const requirement = f.db.requirements.create({
    requirementKey: 'REQ-702',
    content: {
      title: '设计器接线', background: '', goal: '', scope: '', priority: 'medium', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = f.db.requirements.versions(requirement.id).at(-1)!.id;
  f.db.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'wb-027-pointer', '{}', ?, ?)
  `).run(itemId, f.projectId, versionId, new Date().toISOString(), new Date().toISOString());
}

test('environment facts follow the draft binding first, the explicit projectId as override, and fail closed with neither (D4)', async (t) => {
  const f = await setup('wb-api-designer-toctou-');
  t.after(() => f.dispose());
  const bareId = await registerBareProject(f);

  // Case 1 — the draft's own binding is the default fact source: publishing without any body projectId
  // assembles the facts from the bound project and the installed agent passes.
  const bound = await f.createDraft({ name: 'toctou-bound', document: WITH_AGENT, projectId: f.projectId });
  assert.equal(bound.statusCode, 201, bound.body);
  const boundDraft = bound.json();
  assert.equal(boundDraft.project_id, f.projectId);
  const okBound = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${boundDraft.id}/publish`, payload: {},
  });
  assert.equal(okBound.statusCode, 200, okBound.body);
  assert.equal(okBound.json().definition.version, 1);
  // The preview rides the same fact source: valid, zero-write.
  const previewBound = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${boundDraft.id}/preview`, payload: {},
  });
  assert.equal(previewBound.statusCode, 200);
  assert.equal(previewBound.json().validation.valid, true, previewBound.body);

  // Case 2 — the request's explicit projectId overrides the binding, in both directions: the bound
  // project's facts are not used, and an unbound draft can borrow the facts of the named project.
  const overrideRefused = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${boundDraft.id}/publish`,
    payload: { projectId: bareId },
  });
  assert.equal(overrideRefused.statusCode, 400);
  assert.match(overrideRefused.json().errors.join('; '), /worker-a/);
  const unbound = await (await f.createDraft({ name: 'toctou-override', document: WITH_AGENT })).json();
  const overrideGranted = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${unbound.id}/publish`,
    payload: { projectId: f.projectId },
  });
  assert.equal(overrideGranted.statusCode, 200, overrideGranted.body);

  // Case 3 — neither binding nor override keeps the fail-closed semantics: the publish is refused with
  // the itemized environment error and nothing lands; the preview reports the same and writes nothing.
  const unboundBefore = {
    definitions: countOf(f.db, 'workflow_definitions'),
    runs: countOf(f.db, 'workflow_runs'),
    steps: countOf(f.db, 'workflow_steps'),
    jobs: countOf(f.db, 'jobs'),
  };
  const refused = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${unbound.id}/publish`, payload: {},
  });
  assert.equal(refused.statusCode, 400);
  assert.match(refused.json().error, /环境发现不可用/);
  const previewRefused = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${unbound.id}/preview`, payload: {},
  });
  assert.equal(previewRefused.statusCode, 200);
  assert.equal(previewRefused.json().validation.valid, false);
  assert.match(previewRefused.json().validation.errors.join('; '), /环境发现不可用/);
  assert.deepEqual({
    definitions: countOf(f.db, 'workflow_definitions'),
    runs: countOf(f.db, 'workflow_runs'),
    steps: countOf(f.db, 'workflow_steps'),
    jobs: countOf(f.db, 'jobs'),
  }, unboundBefore, 'the fail-closed publish and the preview write nothing into the run-side tables');
});

test('publish backfills the pointer and the manifest lists it; the runs route starts by name from the pointer', async (t) => {
  const f = await setup('wb-api-designer-byname-');
  t.after(() => f.dispose());
  const itemId = 'd1d1d1d1-0000-4000-8000-000000000001';
  seedWorkItem(f, itemId);

  const created = await f.createDraft({ name: 'pointer-flow', document: SIMPLE });
  assert.equal(created.statusCode, 201, created.body);
  const draft = created.json();
  const published = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${draft.id}/publish`, payload: {},
  });
  assert.equal(published.statusCode, 200, published.body);
  const definitionV1 = published.json().definition;
  assert.equal(published.json().pointer.name, 'pointer-flow');

  // The manifest: every current-version pointer, with its definition — the read-only list.
  const manifest = await f.app.inject({ url: '/api/workflows/designer/published' });
  assert.equal(manifest.statusCode, 200);
  assert.deepEqual(manifest.json().published.map((row: { name: string; definition: { version: number } }) =>
    [row.name, row.definition.version]), [['pointer-flow', 1]]);

  // Start by name: the run freezes the bytes the pointer stands on, and the response names the version.
  const started = await f.app.inject({
    method: 'POST', url: '/api/workflows/runs', payload: { name: 'pointer-flow', workItemId: itemId },
  });
  assert.equal(started.statusCode, 201, started.body);
  assert.equal(started.json().run.definition_id, definitionV1.id);
  assert.equal(started.json().definition.id, definitionV1.id);
  assert.equal(started.json().definition.version, 1);
  const runDetail = await f.app.inject({ url: `/api/workflows/runs/${started.json().run.id}` });
  assert.equal(runDetail.json().run.frozen_json, definitionV1.schema_json, 'the frozen bytes are the pointer version');

  // Exactly one of the two: the ambiguous and empty inputs are refused, and the unknown name misses.
  const both = await f.app.inject({
    method: 'POST', url: '/api/workflows/runs',
    payload: { name: 'pointer-flow', definitionId: definitionV1.id, workItemId: itemId },
  });
  assert.equal(both.statusCode, 400);
  const neither = await f.app.inject({ method: 'POST', url: '/api/workflows/runs', payload: { workItemId: itemId } });
  assert.equal(neither.statusCode, 400);
  const ghost = await f.app.inject({
    method: 'POST', url: '/api/workflows/runs', payload: { name: 'no-such-flow', workItemId: itemId },
  });
  assert.equal(ghost.statusCode, 404);
  assert.equal(ghost.json().error, 'Workflow is not published');

  // The definitionId path keeps its semantics; and after a second publish the pointer moved, so a new
  // by-name start freezes the new version while the first run keeps its own bytes.
  const legacy = await f.app.inject({
    method: 'POST', url: '/api/workflows/runs', payload: { definitionId: definitionV1.id, workItemId: itemId },
  });
  assert.equal(legacy.statusCode, 201, legacy.body);
  // A second draft with different bytes: the publish creates v2 and moves the pointer.
  const second = await f.createDraft({
    name: 'pointer-flow',
    document: { steps: [{ key: 'intake', kind: 'intake' }, { key: 'extra', kind: 'intake', dependsOn: ['intake'] }] },
  });
  const republished = await f.app.inject({
    method: 'POST', url: `/api/workflows/designer/drafts/${second.json().id}/publish`, payload: {},
  });
  assert.equal(republished.statusCode, 200, republished.body);
  assert.equal(republished.json().definition.version, 2);
  const startedAgain = await f.app.inject({
    method: 'POST', url: '/api/workflows/runs', payload: { name: 'pointer-flow', workItemId: itemId },
  });
  assert.equal(startedAgain.statusCode, 201);
  assert.equal(startedAgain.json().definition.version, 2);
  const manifestAfter = await f.app.inject({ url: '/api/workflows/designer/published' });
  assert.deepEqual(manifestAfter.json().published.map((row: { definition: { version: number } }) => row.definition.version), [2]);
});

test('the manifest and the refused by-name start write nothing: the read side stays read-only', async (t) => {
  const f = await setup('wb-api-designer-quiet-');
  t.after(() => f.dispose());
  const created = await f.createDraft({ name: 'quiet-flow', document: SIMPLE });
  const draft = created.json();
  await f.app.inject({ method: 'POST', url: `/api/workflows/designer/drafts/${draft.id}/publish`, payload: {} });

  const before = {
    runs: countOf(f.db, 'workflow_runs'),
    steps: countOf(f.db, 'workflow_steps'),
    jobs: countOf(f.db, 'jobs'),
    events: countOf(f.db, 'workflow_publish_events'),
  };
  const manifest = await f.app.inject({ url: '/api/workflows/designer/published' });
  assert.equal(manifest.statusCode, 200);
  const ghostStart = await f.app.inject({
    method: 'POST', url: '/api/workflows/runs', payload: { name: 'quiet-flow', workItemId: 'd1d1d1d1-0000-4000-8000-000000000001' },
  });
  // The work item does not exist here: the refusal is the 404 of the missing binding row, and nothing writes.
  assert.equal(ghostStart.statusCode, 404);
  assert.deepEqual({
    runs: countOf(f.db, 'workflow_runs'),
    steps: countOf(f.db, 'workflow_steps'),
    jobs: countOf(f.db, 'jobs'),
    events: countOf(f.db, 'workflow_publish_events'),
  }, before, 'the manifest read and the refused start left every table untouched');
});
