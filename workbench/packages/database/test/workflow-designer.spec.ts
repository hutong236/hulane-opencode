import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  EXPECTED_TABLES, HULANE_DEV_TEMPLATE, WorkbenchDatabase,
  WorkflowDefinitionInvalidError, WorkflowDraftConflictError, WorkflowPointerConflictError,
  WORKFLOW_ENVELOPE_FORMAT, WORKFLOW_ENVELOPE_VERSION,
  validateForPublish, validateWorkflowDefinition,
  type PublishEnvironmentFacts,
} from '../src/index.ts';

/**
 * The draft/publish domain of REQ-31 (WB-027 CP1). The invariants under test mirror the approved delta:
 * a draft save never lands a definition row; publish is one fail-closed transaction (validate, the engine's
 * untouched createDefinition, the pointer, the audit); the same bytes replay to one version; rollback moves
 * the pointer alone; the envelope round-trips; the preview writes nothing.
 */

/** The environment facts the publish tests run against: one good agent, one unusable, three MCP states. */
const FACTS: PublishEnvironmentFacts = {
  agents: [
    { name: 'worker-a', available: true },
    { name: 'sleepy', available: false },
  ],
  mcpServers: [
    { name: 'helper', disabled: false, protectedEntry: false },
    { name: 'hulane-control', disabled: false, protectedEntry: true },
    { name: 'off', disabled: true, protectedEntry: false },
  ],
};

const SIMPLE = { steps: [{ key: 'intake', kind: 'intake' }] };
const WITH_AGENT = { steps: [{ key: 'run', kind: 'agent', payload: { agent: 'worker-a' } }] };
const WITH_MCP = { steps: [{ key: 'call', kind: 'mcp', payload: { server: 'helper' } }] };
const WITH_PROJECT = { steps: [{ key: 'hand', kind: 'project_task', payload: { project: 'cmdb' } }] };

const sha256Of = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-931',
    content: {
      title: '工作流设计器', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const itemId = randomUUID();
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'wb-027-run-1', '{}', ?, ?)
  `).run(itemId, cmdb.id, versionId, new Date().toISOString(), new Date().toISOString());
  return {
    dir, database, cmdb, itemId,
    designer: database.workflowDesigner,
    countOf: (table: string): number =>
      (database.connection.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('migration 20 adds the three designer tables and the events are deletable after v24', (t) => {
  const f = fixture('wb-designer-tables-');
  t.after(() => f.dispose());
  for (const table of ['workflow_drafts', 'workflow_published', 'workflow_publish_events']) {
    assert.ok((EXPECTED_TABLES as readonly string[]).includes(table), table);
    const columns = (f.database.connection.prepare(`PRAGMA table_info(${table})`).all() as
      Array<{ name: string }>).map(row => row.name);
    assert.ok(columns.length >= 4, `${table} has its columns`);
  }
  // The draft columns per the approved schema: the CAS revision, the optional project binding, the actor.
  const draftColumns = (f.database.connection.prepare('PRAGMA table_info(workflow_drafts)').all() as
    Array<{ name: string }>).map(row => row.name);
  for (const column of ['id', 'name', 'project_id', 'document_json', 'revision', 'actor', 'created_at', 'updated_at']) {
    assert.ok(draftColumns.includes(column), column);
  }
  // The pointer is one row per name: the name is the primary key and the definition is RESTRICT-bound.
  const pointerColumns = (f.database.connection.prepare('PRAGMA table_info(workflow_published)').all() as
    Array<{ name: string }>).map(row => row.name);
  for (const column of ['name', 'definition_id', 'published_at', 'actor']) {
    assert.ok(pointerColumns.includes(column), column);
  }
  // The repository face keeps its shape: appendEvent is the only write path the domain exposes (REQ-51
  // dropped the immutability triggers — the delete channels own row removal now, and the repository
  // still has no UPDATE path into the table).
  assert.deepEqual(f.designer.eventsOf(), []);
  f.designer.createDraft({ name: 'audit-flow', source: 'blank', actor: 'alice' });
  const event = f.designer.eventsOf()[0];
  assert.equal(event.action, 'draft_saved');
  assert.equal(f.designer.eventsOf().length, 1);
  // Events are deletable after v24: the no-update/no-delete triggers are gone, so a direct UPDATE and a
  // direct DELETE both land (the delete channel is the only sanctioned remover; it is raw SQL here
  // precisely because the repository layer exposes no such path).
  assert.equal(f.database.connection.prepare(
    "UPDATE workflow_publish_events SET actor = 'x' WHERE id = ?").run(event.id).changes, 1);
  assert.equal(f.database.connection.prepare(
    'DELETE FROM workflow_publish_events WHERE id = ?').run(event.id).changes, 1);
  assert.deepEqual(f.designer.eventsOf(), []);
});

test('drafts come from all four sources and a save lands nothing in workflow_definitions', (t) => {
  const f = fixture('wb-designer-sources-');
  t.after(() => f.dispose());
  const definitionsBefore = f.countOf('workflow_definitions');
  const blank = f.designer.createDraft({ name: 'blank-flow', source: 'blank', actor: 'alice' });
  assert.deepEqual(JSON.parse(blank.document_json), { steps: [] });
  const explicit = f.designer.createDraft({
    name: 'explicit-flow', source: 'blank', actor: 'alice', document: SIMPLE,
  });
  assert.deepEqual(JSON.parse(explicit.document_json), SIMPLE);
  const fromTemplate = f.designer.createDraft({ name: 'hulane-dev', source: 'template', actor: 'alice' });
  assert.deepEqual(JSON.parse(fromTemplate.document_json), HULANE_DEV_TEMPLATE);
  // The copy source reads an existing published version's canonical bytes.
  const published = f.database.workflows.createDefinition('hulane-dev', HULANE_DEV_TEMPLATE).definition;
  const copied = f.designer.createDraft({
    name: 'copied-flow', source: 'copy', actor: 'alice', fromDefinitionId: published.id,
  });
  assert.deepEqual(JSON.parse(copied.document_json), HULANE_DEV_TEMPLATE);
  assert.throws(
    () => f.designer.createDraft({ name: 'ghost-copy', source: 'copy', actor: 'alice', fromDefinitionId: randomUUID() }),
    /Workflow definition not found/,
  );
  // The import source: the versioned envelope, format-checked.
  const imported = f.designer.importEnvelope({
    format: WORKFLOW_ENVELOPE_FORMAT, version: WORKFLOW_ENVELOPE_VERSION,
    name: 'imported-flow', document: SIMPLE, document_sha256: sha256Of(SIMPLE),
  }, 'alice');
  assert.equal(imported.name, 'imported-flow');
  // Every source: a draft row with revision 1 and its audit event; the definitions count only moved for the
  // createDefinition call above, never for a draft save.
  for (const draft of [blank, explicit, fromTemplate, copied, imported]) {
    assert.equal(draft.revision, 1);
    assert.equal(draft.project_id, null);
  }
  assert.equal(f.countOf('workflow_definitions'), definitionsBefore + 1);
  assert.deepEqual(f.designer.eventsOf().map(row => [row.name, row.action]), [
    ['blank-flow', 'draft_saved'], ['explicit-flow', 'draft_saved'], ['hulane-dev', 'draft_saved'],
    ['copied-flow', 'draft_saved'], ['imported-flow', 'imported'],
  ]);
  // A draft may carry the project binding; it is the environment-discovery seed, nothing else (D2).
  const bound = f.designer.createDraft({
    name: 'bound-flow', source: 'blank', actor: 'alice', projectId: f.cmdb.id,
  });
  assert.equal(bound.project_id, f.cmdb.id);
  assert.throws(
    () => f.designer.createDraft({
      name: 'ghost-project', source: 'blank', actor: 'alice',
      projectId: '00000000-0000-4000-8000-000000000009',
    }),
    /Project not found/,
  );
  assert.equal(f.designer.drafts().length, 6);
});

test('a draft updates under the CAS revision and deletes cleanly', (t) => {
  const f = fixture('wb-designer-cas-');
  t.after(() => f.dispose());
  const draft = f.designer.createDraft({ name: 'cas-flow', source: 'blank', actor: 'alice' });
  const updated = f.designer.updateDraft(draft.id, 1, SIMPLE, 'alice');
  assert.equal(updated.revision, 2);
  assert.deepEqual(JSON.parse(updated.document_json), SIMPLE);
  // A stale revision is refused, never overwritten.
  assert.throws(() => f.designer.updateDraft(draft.id, 1, { steps: [] }, 'alice'), WorkflowDraftConflictError);
  assert.deepEqual(JSON.parse(f.designer.findDraft(draft.id)!.document_json), SIMPLE);
  assert.equal(f.designer.deleteDraft(draft.id, 'alice'), true);
  assert.equal(f.designer.findDraft(draft.id), null);
  // REQ-40: the deletion lands its own audit event beside the two draft_saved ones.
  assert.deepEqual(f.designer.eventsOf('cas-flow').map(row => row.action), [
    'draft_saved', 'draft_saved', 'draft_deleted',
  ]);
  assert.equal(f.designer.deleteDraft(draft.id, 'alice'), false);
});

test('deleting a draft lands the draft_deleted audit in the same transaction; an unknown draft lands nothing', (t) => {
  const f = fixture('wb-designer-delete-');
  t.after(() => f.dispose());
  // A draft bound to a project and twice revised: the payload freezes the shape the draft had.
  const bound = f.designer.createDraft({
    name: 'delete-flow', source: 'blank', actor: 'alice', projectId: f.cmdb.id,
  });
  f.designer.updateDraft(bound.id, 1, SIMPLE, 'alice');
  assert.equal(f.designer.deleteDraft(bound.id, 'bob'), true);
  const deleted = f.designer.eventsOf('delete-flow').at(-1)!;
  assert.equal(deleted.action, 'draft_deleted');
  assert.equal(deleted.actor, 'bob');
  assert.deepEqual(deleted.detail, {
    draft_id: bound.id, revision: 2, project_id: f.cmdb.id,
  });
  assert.equal(f.designer.findDraft(bound.id), null);
  // An unbound draft audits a null project_id: the payload shape is constant.
  const unbound = f.designer.createDraft({ name: 'delete-plain', source: 'blank', actor: 'alice' });
  assert.equal(f.designer.deleteDraft(unbound.id, 'alice'), true);
  assert.deepEqual(f.designer.eventsOf('delete-plain').at(-1)!.detail, {
    draft_id: unbound.id, revision: 1, project_id: null,
  });
  // An unknown draft id: false, and not a single event more.
  const before = f.designer.eventsOf().length;
  assert.equal(f.designer.deleteDraft('00000000-0000-4000-8000-000000000001', 'alice'), false);
  assert.equal(f.designer.eventsOf().length, before);
  // An empty actor is refused before anything is read or written.
  assert.throws(() => f.designer.deleteDraft(unbound.id, '  '), /An actor is 1–100 characters/);
  assert.equal(f.designer.eventsOf().length, before);
});

test('publishing lands the definition, the pointer and the audit in one transaction; the same bytes replay', (t) => {
  const f = fixture('wb-designer-publish-');
  t.after(() => f.dispose());
  const draft = f.designer.createDraft({
    name: 'publish-flow', source: 'blank', actor: 'alice', document: SIMPLE,
  });
  const before = f.countOf('workflow_definitions');
  const first = f.designer.publish(draft.id, 'alice');
  assert.equal(first.replayed, false);
  assert.equal(first.definition.version, 1);
  assert.equal(first.pointer.name, 'publish-flow');
  assert.equal(first.pointer.definition_id, first.definition.id);
  assert.equal(f.countOf('workflow_definitions'), before + 1);
  // The pointer query reads the same truth with the definition attached.
  const pointer = f.designer.publishedPointer('publish-flow')!;
  assert.equal(pointer.definition_id, first.definition.id);
  assert.equal(pointer.definition.schema_sha256, first.definition.schema_sha256);
  // Concurrent publishers of the same bytes: the second replay returns the existing version, the pointer
  // stands unchanged, exactly one version exists.
  const again = f.designer.publish(draft.id, 'bob');
  assert.equal(again.replayed, true);
  assert.equal(again.definition.id, first.definition.id);
  assert.equal(again.pointer.definition_id, first.definition.id);
  assert.equal(f.countOf('workflow_definitions'), before + 1);
  assert.deepEqual(
    f.designer.eventsOf('publish-flow').filter(row => row.action === 'published')
      .map(row => [row.actor, row.detail.replayed]),
    [['alice', false], ['bob', true]],
  );
});

test('publishing is fail-closed: every rejection lands nothing and reports the itemized errors', (t) => {
  const f = fixture('wb-designer-reject-');
  t.after(() => f.dispose());
  const before = { definitions: f.countOf('workflow_definitions'), events: f.designer.eventsOf().length };
  const cases: Array<{ document: unknown; facts?: PublishEnvironmentFacts; error: RegExp }> = [
    // The schema layer: a cycle, a broken payload shape.
    { document: { steps: [
        { key: 'a', kind: 'intake', dependsOn: ['b'] },
        { key: 'b', kind: 'intake', dependsOn: ['a'] },
      ] }, facts: FACTS, error: /cycle/ },
    { document: { steps: [{ key: 'run', kind: 'agent', payload: {} }] }, facts: FACTS, error: /named agent/ },
    // The publish layer: the environment facts.
    { document: { steps: [{ key: 'run', kind: 'agent', payload: { agent: 'ghost-agent' } }] },
      facts: FACTS, error: /不在目标项目的已发现清单内/ },
    { document: { steps: [{ key: 'run', kind: 'agent', payload: { agent: 'sleepy' } }] },
      facts: FACTS, error: /已发现但不可用/ },
    { document: { steps: [{ key: 'call', kind: 'mcp', payload: { server: 'ghost-server' } }] },
      facts: FACTS, error: /不在目标项目的已发现清单内/ },
    { document: { steps: [{ key: 'call', kind: 'mcp', payload: { server: 'hulane-control' } }] },
      facts: FACTS, error: /受保护的 hulane-control/ },
    { document: { steps: [{ key: 'call', kind: 'mcp', payload: { server: 'off' } }] },
      facts: FACTS, error: /已被 disabled/ },
    { document: WITH_AGENT, error: /fail-closed/ },
    { document: { steps: [
        { key: 'probe', kind: 'code', payload: { command: 'node --version' } },
        { key: 'check', kind: 'condition', dependsOn: ['probe'],
          payload: { skip_when: { step: 'ghost', field: 'x', equals: 0 } } },
      ] }, facts: FACTS, error: /unknown step "ghost"/ },
    // Multiple problems report at once.
    { document: { steps: [
        { key: 'run', kind: 'agent', payload: { agent: 'ghost-agent' } },
        { key: 'call', kind: 'mcp', payload: { server: 'hulane-control' } },
      ] }, facts: FACTS, error: /不在目标项目的已发现清单内[\s\S]*受保护的 hulane-control/ },
  ];
  for (const [index, item] of cases.entries()) {
    const draft = f.designer.createDraft({
      name: `reject-${index}`, source: 'blank', actor: 'alice', document: item.document,
    });
    assert.throws(
      () => f.designer.publish(draft.id, 'alice', { ...(item.facts === undefined ? {} : { facts: item.facts }) }),
      (error: unknown) => error instanceof WorkflowDefinitionInvalidError && item.error.test(error.message),
      `case ${index}`,
    );
    assert.equal(f.designer.publishedPointer(`reject-${index}`), null, `case ${index} pointer`);
  }
  // Nothing landed: no definition, no pointer, no publish event — only the draft_saved rows exist.
  assert.equal(f.countOf('workflow_definitions'), before.definitions);
  assert.equal(f.designer.eventsOf().length, before.events + cases.length);
  assert.equal(f.designer.eventsOf().filter(row => row.action === 'published').length, 0);
});

test('project_task targets must be registered projects (REQ-37 D4): present publishes, absent or unknown facts refuse, nothing lands', (t) => {
  const f = fixture('wb-designer-projects-');
  t.after(() => f.dispose());
  const registered = [{ id: f.cmdb.id, slug: f.cmdb.slug }];
  // Present: the target project by slug (and by id) publishes and lands the pointer.
  for (const project of [f.cmdb.slug, f.cmdb.id]) {
    const draft = f.designer.createDraft({
      name: `pt-ok-${project === f.cmdb.slug ? 'slug' : 'id'}`, source: 'blank', actor: 'alice',
      document: { steps: [{ key: 'hand', kind: 'project_task', payload: { project } }] },
    });
    const published = f.designer.publish(draft.id, 'alice', {
      facts: { ...FACTS, projects: registered },
    });
    assert.equal(published.pointer.name.startsWith('pt-ok-'), true);
  }
  // Absent: an unregistered project refuses; unknown facts (a pre-REQ-37 caller's facts without the
  // dimension) refuse the document too; with the dimension present, the project error reports alongside
  // the agent error in one itemized answer.
  const before = { definitions: f.countOf('workflow_definitions') };
  const rejections: Array<{ document: unknown; facts: PublishEnvironmentFacts; error: RegExp }> = [
    { document: { steps: [{ key: 'hand', kind: 'project_task', payload: { project: 'ghost-project' } }] },
      facts: { ...FACTS, projects: registered }, error: /不在注册项目清单内/ },
    { document: WITH_PROJECT, facts: FACTS, error: /注册项目清单不可用[\s\S]*fail-closed/ },
    { document: { steps: [
        { key: 'hand', kind: 'project_task', payload: { project: 'ghost-project' } },
        { key: 'run', kind: 'agent', payload: { agent: 'ghost-agent' } },
      ] }, facts: { ...FACTS, projects: registered },
      error: /agent "ghost-agent" 不在[\s\S]*不在注册项目清单内/ },
  ];
  for (const [index, item] of rejections.entries()) {
    const draft = f.designer.createDraft({
      name: `pt-no-${index}`, source: 'blank', actor: 'alice', document: item.document,
    });
    assert.throws(
      () => f.designer.publish(draft.id, 'alice', { facts: item.facts }),
      (error: unknown) => error instanceof WorkflowDefinitionInvalidError && item.error.test(error.message),
      `case ${index}`,
    );
    assert.equal(f.designer.publishedPointer(`pt-no-${index}`), null, `case ${index} pointer`);
  }
  // A document without project_task steps publishes exactly as before, with or without the dimension.
  const plain = f.designer.createDraft({ name: 'pt-plain', source: 'blank', actor: 'alice', document: WITH_MCP });
  assert.equal(f.designer.publish(plain.id, 'alice', { facts: FACTS }).pointer.name, 'pt-plain');
  // After the snapshot only the plain publish landed: the rejections landed nothing.
  assert.equal(f.countOf('workflow_definitions'), before.definitions + 1);
});

test('a rollback moves only the pointer: definitions and frozen runs keep every byte', (t) => {
  const f = fixture('wb-designer-rollback-');
  t.after(() => f.dispose());
  const draft = f.designer.createDraft({ name: 'rb-flow', source: 'blank', actor: 'alice', document: SIMPLE });
  const v1 = f.designer.publish(draft.id, 'alice');
  const changed = {
    steps: [
      { key: 'intake', kind: 'intake' },
      { key: 'verify', kind: 'test', payload: { command: 'node --version' }, dependsOn: ['intake'] },
    ],
  };
  f.designer.updateDraft(draft.id, 1, changed, 'alice');
  const v2 = f.designer.publish(draft.id, 'alice');
  assert.equal(v2.definition.version, 2);
  // A run of version 2 freezes its bytes; the rollback below must not touch them.
  const { run, steps } = f.database.workflows.createRun(v2.definition.id, f.itemId);
  const frozen = f.database.workflows.findRun(run.id)!;
  const frozenSteps = f.database.workflows.stepsOf(run.id).map(step => ({
    key: step.step_key, status: step.status, payload: step.payload, depends_on: step.depends_on,
  }));
  const pointer = f.designer.rollback('rb-flow', 'bob');
  assert.equal(pointer.definition_id, v1.definition.id);
  assert.equal(f.designer.publishedPointer('rb-flow')!.definition_id, v1.definition.id);
  // No definition row changed: both versions still stand, byte for byte.
  assert.deepEqual(f.database.workflows.versionsOf('rb-flow').map(row => row.version).sort(), [1, 2]);
  assert.equal(f.database.workflows.findDefinition(v2.definition.id)!.schema_sha256, v2.definition.schema_sha256);
  // The frozen run is untouched, field for field.
  const after = f.database.workflows.findRun(run.id)!;
  assert.deepEqual(after.frozen_json, frozen.frozen_json);
  assert.deepEqual(after.frozen_sha256, frozen.frozen_sha256);
  assert.deepEqual(f.database.workflows.stepsOf(run.id).map(step => ({
    key: step.step_key, status: step.status, payload: step.payload, depends_on: step.depends_on,
  })), frozenSteps);
  assert.equal(steps.length, 2);
  // The audit carries the move with both anchors.
  const rollbackEvent = f.designer.eventsOf('rb-flow').find(row => row.action === 'rolled_back');
  assert.deepEqual(rollbackEvent!.detail, {
    from_definition_id: v2.definition.id, to_definition_id: v1.definition.id,
  });
  // The CAS: a rollback that read a stale pointer is refused.
  assert.throws(
    () => f.designer.rollback('rb-flow', 'bob', { expectedDefinitionId: v2.definition.id }),
    WorkflowPointerConflictError,
  );
  // An explicit target must belong to the same name.
  assert.throws(
    () => f.designer.rollback('rb-flow', 'bob', { toDefinitionId: '00000000-0000-4000-8000-000000000009' }),
    /Workflow definition not found/,
  );
  // A name without a pointer has nothing to roll back.
  assert.throws(() => f.designer.rollback('never-published', 'bob'), /not published/);
});

test('export and import round-trip the canonical bytes; unknown formats are refused', (t) => {
  const f = fixture('wb-designer-envelope-');
  t.after(() => f.dispose());
  const draft = f.designer.createDraft({ name: 'rt-flow', source: 'blank', actor: 'alice', document: SIMPLE });
  const published = f.designer.publish(draft.id, 'alice');
  const envelope = f.designer.exportDefinition(published.definition.id, 'alice');
  assert.equal(envelope.format, WORKFLOW_ENVELOPE_FORMAT);
  assert.equal(envelope.version, WORKFLOW_ENVELOPE_VERSION);
  assert.equal(envelope.name, 'rt-flow');
  assert.equal(envelope.document_sha256, published.definition.schema_sha256);
  // Import → draft → publish: the canonical checksum is the same bytes again.
  const imported = f.designer.importEnvelope(envelope, 'bob');
  assert.equal(imported.name, 'rt-flow');
  const republished = f.designer.publish(imported.id, 'bob');
  assert.equal(republished.definition.id, published.definition.id);
  assert.equal(republished.replayed, true);
  assert.equal(republished.definition.schema_sha256, published.definition.schema_sha256);
  // The export is audited, the import too.
  assert.deepEqual(
    f.designer.eventsOf('rt-flow').map(row => row.action),
    ['draft_saved', 'published', 'exported', 'imported', 'published'],
  );
  // An unknown format, an unknown version and a damaged checksum are refused before any row lands.
  const draftsBefore = f.designer.drafts().length;
  const eventsBefore = f.designer.eventsOf().length;
  assert.throws(
    () => f.designer.importEnvelope({ ...envelope, format: 'other.format' }, 'bob'),
    (error: unknown) => error instanceof WorkflowDefinitionInvalidError && /format/.test(error.message),
  );
  assert.throws(
    () => f.designer.importEnvelope({ ...envelope, version: 99 }, 'bob'),
    (error: unknown) => error instanceof WorkflowDefinitionInvalidError && /version/.test(error.message),
  );
  assert.throws(
    () => f.designer.importEnvelope({ ...envelope, document_sha256: 'a'.repeat(64) }, 'bob'),
    (error: unknown) => error instanceof WorkflowDefinitionInvalidError && /document_sha256/.test(error.message),
  );
  assert.equal(f.designer.drafts().length, draftsBefore);
  assert.equal(f.designer.eventsOf().length, eventsBefore);
});

test('the preview returns the validation and the advance order and writes nothing', (t) => {
  const f = fixture('wb-designer-preview-');
  t.after(() => f.dispose());
  const before = { runs: f.countOf('workflow_runs'), steps: f.countOf('workflow_steps'), jobs: f.countOf('jobs') };
  const good = f.designer.createDraft({
    name: 'preview-flow', source: 'blank', actor: 'alice',
    document: { steps: [
      { key: 'intake', kind: 'intake' },
      { key: 'probe', kind: 'code', dependsOn: ['intake'], payload: { command: 'node --version' } },
      { key: 'check', kind: 'condition', dependsOn: ['probe'],
        payload: { skip_when: { step: 'probe', field: 'exitCode', equals: 0 } } },
      { key: 'call', kind: 'mcp', dependsOn: ['check'], payload: { server: 'helper' } },
    ] },
  });
  const preview = f.designer.preview(good.id, FACTS);
  assert.equal(preview.validation.valid, true);
  assert.deepEqual(preview.order, ['intake', 'probe', 'check', 'call']);
  // A failing document reports the itemized errors and an empty order.
  const bad = f.designer.createDraft({
    name: 'preview-bad', source: 'blank', actor: 'alice', document: WITH_AGENT,
  });
  const failed = f.designer.preview(bad.id);
  assert.equal(failed.validation.valid, false);
  assert.match((failed.validation as { errors: string[] }).errors[0], /fail-closed/);
  assert.deepEqual(failed.order, []);
  // The three run-side tables gained nothing: the preview is a pure read.
  assert.equal(f.countOf('workflow_runs'), before.runs);
  assert.equal(f.countOf('workflow_steps'), before.steps);
  assert.equal(f.countOf('jobs'), before.jobs);
});

test('the new step kinds validate their payload shapes at the schema layer', () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ steps: [{ key: 'run', kind: 'agent', payload: {} }] }, /named agent/],
    [{ steps: [{ key: 'run', kind: 'agent', payload: { agent: 'x'.repeat(101) } }] }, /named agent/],
    [{ steps: [{ key: 'run', kind: 'agent', payload: { agent: 'a', instruction: 'x'.repeat(20_001) } }] }, /1–20000/],
    [{ steps: [{ key: 'call', kind: 'mcp', payload: { server: '' } }] }, /named server/],
    [{ steps: [{ key: 'task', kind: 'project_task', payload: {} }] }, /target project/],
    [{ steps: [{ key: 'task', kind: 'project_task', payload: { project: 'Not A Slug!' } }] }, /target project/],
  ];
  for (const [document, pattern] of cases) {
    const validation = validateWorkflowDefinition(document);
    assert.equal(validation.valid, false);
    assert.match((validation as { errors: string[] }).errors.join('; '), pattern);
  }
  // The accepted shapes: a slug and an id both pass; the instruction follows the delegation bounds.
  const good = validateWorkflowDefinition({ steps: [
    { key: 'task', kind: 'project_task', payload: { project: 'cmdb' } },
    { key: 'task2', kind: 'project_task', payload: { project: '0e6c2d34-3b32-4a5e-9d10-2a2b6a8d1234' } },
    { key: 'run', kind: 'agent', payload: { agent: 'worker-a', instruction: '只读分析' } },
  ] });
  assert.equal(good.valid, true);
});

test('validateForPublish orders the DAG the way an advance would walk it', () => {
  const result = validateForPublish({ steps: [
    { key: 'a', kind: 'intake' },
    { key: 'b', kind: 'intake' },
    { key: 'c', kind: 'test', dependsOn: ['a', 'b'], payload: { command: 'node --version' } },
    { key: 'd', kind: 'review', dependsOn: ['c'] },
  ] }, FACTS);
  assert.equal(result.valid, true);
  assert.deepEqual((result as { order: string[] }).order, ['a', 'b', 'c', 'd']);
});
