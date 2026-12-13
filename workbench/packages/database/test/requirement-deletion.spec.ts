import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import {
  BASE_MIGRATIONS, ExecutionWorkItemRepository, ImpactSubtaskBindingError, RequirementExecutionDomainError,
  RequirementStatusError, WorkbenchDatabase, applyMigrations, verifySchema,
  type RequirementContent,
} from '../src/index.ts';

/**
 * REQ-49 (Issue #179): the requirement domain joins the delete channels. Migration 23 drops the four
 * immutability triggers on `requirement_versions` / `requirement_acceptance_reports` (the owner's
 * 2026-12-11 "all resources deletable" ruling; the workflow_publish_events / config_write_events pairs are
 * C4's scope and stay). `RequirementRepository.delete` removes one archived requirement with its whole
 * domain in the approved ten-statement order; `ImpactAnalysisRepository.deleteAnalysis` removes one
 * analysis; the execution domain still holding a pointer refuses.
 */

const NOW = '2026-12-12T00:00:00.000Z';
const SHA64 = 'c'.repeat(64);
const ID = {
  project: 'd1d1d1d1-0000-4000-8000-000000000001',
  requirement: 'd1d1d1d1-0000-4000-8000-000000000002',
  version1: 'd1d1d1d1-0000-4000-8000-000000000003',
  version2: 'd1d1d1d1-0000-4000-8000-000000000004',
  report: 'd1d1d1d1-0000-4000-8000-000000000005',
};
const DROPPED_TRIGGERS = [
  'requirement_versions_no_update', 'requirement_versions_no_delete',
  'requirement_acceptance_reports_no_update', 'requirement_acceptance_reports_no_delete',
];
// REQ-51: the C4 pairs v23 deliberately kept are dropped by migration 24 (the owner's all-resources-
// deletable ruling covers the last two audit tables too), so the full database holds no immutability
// trigger at all — asserted in the same red/green split this test already keeps for v23.
const C4_TRIGGERS_GONE_AFTER_V24 = [
  'workflow_publish_events_no_update', 'workflow_publish_events_no_delete',
  'config_write_events_no_update', 'config_write_events_no_delete',
];
/** Every table a whole-requirement delete must leave empty, explicit statements and CASCADE children alike. */
const DELETION_TABLES = [
  'requirement_acceptance_events', 'requirement_acceptance_records', 'requirement_acceptance_reports',
  'requirement_subtasks', 'requirement_subtask_dependencies', 'requirement_subtask_events',
  'requirement_dispatches', 'requirement_dispatch_subtasks',
  'requirement_work_item_links', 'external_work_item_refs', 'requirement_link_events',
  'impact_analyses', 'impact_candidates', 'requirement_diffs', 'requirement_versions', 'requirements',
];

const directory = (prefix: string) => mkdtempSync(join(realpathSync(tmpdir()), prefix));

const content = (title: string): RequirementContent => ({
  title, background: '背景', goal: '目标', scope: '范围', environment: '',
  acceptanceCriteria: [{ id: 'AC-1', text: '闭环可审计' }], priority: 'high', risk: '低',
});

const countOf = (database: WorkbenchDatabase, table: string): number =>
  (database.connection.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** The flags the impact rules fire on: CMDB's mysql tag and its asset interface. */
function ruleContent(): RequirementContent {
  return {
    title: 'CMDB 扩容', background: '背景', goal: '目标', scope: '范围',
    environment: '扩容依赖 MySQL;资产走 /api/assets/1',
    acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }], priority: 'high', risk: '低',
  };
}

/** One project pair plus one requirement with two versions, ready to gain the rest of its domain. */
function fixture(prefix: string, requirementKey = 'REQ-960') {
  const dir = directory(prefix);
  const database = new WorkbenchDatabase({ dataDirectory: dir, busyTimeoutMs: 50 });
  const project = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  // The tags and interface the static impact rules fire on (the impact-analyses fixture's shape).
  database.projects.updateTags(project.id, project.revision, { capability: ['cmdb'], dependency: ['mysql'] });
  database.projectInterfaces.add({ projectId: project.id, path: '/api/assets/*', description: '资产接口' });
  const watch = database.projects.create({ slug: 'monitoring', name: 'Monitoring', repoRoot: '/tmp/monitoring' });
  const requirement = database.requirements.create({
    requirementKey, content: content('V1 标题'), actor: 'alice', summary: '初稿',
  });
  database.requirements.update(requirement.id, requirement.revision, content('V2 标题'), 'alice', '第二版');
  const versions = database.requirements.versions(requirement.id);
  return {
    dir, database, project, watch, requirement, versions, versionId: versions.at(-1)!.id,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('v23 drops exactly the four requirement-domain triggers (and v24 retires the C4 pairs REQ-51 owns), and every stored byte survives', () => {
  const dir = directory('wb-req-del-upgrade-');
  const file = join(dir, 'workbench.sqlite');
  // A database as the release before REQ-49 left it: twenty-two migrations, the triggers alive.
  const old = new Sqlite(file);
  let versionsBefore: unknown[];
  let reportsBefore: unknown[];
  try {
    old.pragma('foreign_keys = ON');
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 22));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 22);
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.project, 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
    old.prepare(`INSERT INTO requirements(id,requirement_key,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run(ID.requirement, 'REQ-961', '可删需求', NOW, NOW);
    const insertVersion = old.prepare(`
      INSERT INTO requirement_versions(id,requirement_id,version,content_json,content_sha256,created_at)
      VALUES (?,?,?,?,?,?)
    `);
    insertVersion.run(ID.version1, ID.requirement, 1, JSON.stringify({ title: 'V1' }), SHA64, NOW);
    insertVersion.run(ID.version2, ID.requirement, 2, JSON.stringify({ title: 'V2' }), SHA64, NOW);
    old.prepare(`
      INSERT INTO requirement_acceptance_reports(
        id, requirement_id, requirement_version_id, version_sha256, report_json, report_sha256,
        invariants_json, actor, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'alice', ?)
    `).run(ID.report, ID.requirement, ID.version1, SHA64, '{"kind":"report"}', SHA64, '[]', NOW);
    // At v22 the immutability still holds: both writes abort.
    assert.throws(() => old.prepare(
      'UPDATE requirement_versions SET content_json = ? WHERE id = ?',
    ).run('{"tampered":true}', ID.version1), /immutable/);
    assert.throws(() => old.prepare(
      'DELETE FROM requirement_acceptance_reports WHERE id = ?',
    ).run(ID.report), /immutable/);
    versionsBefore = old.prepare('SELECT * FROM requirement_versions ORDER BY version').all();
    reportsBefore = old.prepare('SELECT * FROM requirement_acceptance_reports').all();
  } finally { old.close(); }

  // The next start: the constructor applies migrations 23 and 24 and verifies the schema.
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    const applied = database.connection.prepare(
      'SELECT version, name FROM schema_migrations ORDER BY version').all() as
      Array<{ version: number; name: string }>;
    assert.deepEqual(applied.at(-1), { version: 24, name: 'audit_tables_deletable' }); // REQ-51
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
    const triggers = (database.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>)
      .map(row => row.name);
    for (const trigger of DROPPED_TRIGGERS) {
      assert.ok(!triggers.includes(trigger), `${trigger} should be gone after v23`);
    }
    // The workflow_publish_events / config_write_events pairs are C4's scope — v23 kept them and v24
    // (REQ-51, the owner's explicit high-risk Gate A approval) drops them; the v23 semantics live on in
    // the C4 deliverable, this red/green split now asserts the whole database trigger-free.
    for (const trigger of C4_TRIGGERS_GONE_AFTER_V24) {
      assert.ok(!triggers.includes(trigger), `${trigger} should be gone after v24`);
    }
    // Historical rows keep their bytes: no ALTER, no rebuild, no backfill.
    assert.deepEqual(database.connection.prepare('SELECT * FROM requirement_versions ORDER BY version').all(),
      versionsBefore);
    assert.deepEqual(database.connection.prepare('SELECT * FROM requirement_acceptance_reports').all(),
      reportsBefore);
    // Direct writes no longer abort; the repository layer still holds no UPDATE path — this channel is
    // raw SQL precisely because the delete channel is the only sanctioned remover.
    assert.equal(database.connection.prepare(
      'UPDATE requirement_versions SET content_json = ? WHERE id = ?',
    ).run('{"tampered":true}', ID.version1).changes, 1);
    assert.equal(database.connection.prepare(
      'DELETE FROM requirement_versions WHERE id = ?',
    ).run(ID.version2).changes, 1);
    assert.equal(database.connection.prepare(
      'DELETE FROM requirement_acceptance_reports WHERE id = ?',
    ).run(ID.report).changes, 1);
    verifySchema(database.connection);
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The full domain of one requirement: diff, analysis, approved candidates, two ordered subtasks, dispatch, link, acceptance. */
function seedFullDomain(f: ReturnType<typeof fixture>): string {
  f.database.requirementDiffs.create(f.requirement.id, 1, 2);
  const { analysis } = f.database.impactAnalyses.analyze(f.requirement.id, f.versionId);
  const candidate = f.database.impactAnalyses.addCandidate(analysis.id, f.project.id, ['人工补充']);
  f.database.impactAnalyses.setCandidateStatus(analysis.id, candidate.id, candidate.revision, 'approved');
  const watchCandidate = f.database.impactAnalyses.addCandidate(analysis.id, f.watch.id, ['监控补充']);
  f.database.impactAnalyses.setCandidateStatus(analysis.id, watchCandidate.id, watchCandidate.revision, 'approved');
  const { subtasks } = f.database.subtasks.draft(f.requirement.id, f.versionId, [
    { projectId: f.project.id, title: '子任务一', objective: '完成一处改造' },
    { projectId: f.watch.id, title: '子任务二', objective: '跟随前序执行' },
  ], 'alice');
  // A real ordering edge so its CASCADE on delete is exercised, not assumed.
  f.database.subtasks.depend(subtasks[1]!.id, subtasks[0]!.id, 'alice');
  f.database.subtasks.dispatch(f.requirement.id, f.versionId, 'disp-req-960-0001',
    subtasks.map(subtask => ({ subtaskId: subtask.id, expectedRevision: subtask.revision })), 'alice');
  f.database.workItems.link(f.requirement.id, f.versionId, f.project.id, {
    hulaneWorkItemId: 'REQ-960', idempotencyKey: 'idem-req-960-0001', actor: 'alice',
  });
  const v1 = f.versions[0]!;
  const invariants = [
    { id: 'INV-1', name: '子任务', pass: true, gating: true, reason: null },
    { id: 'INV-2', name: '审批', pass: true, gating: true, reason: null },
    { id: 'INV-3', name: '测试', pass: true, gating: true, reason: null },
    { id: 'INV-4', name: '交付', pass: true, gating: true, reason: null },
  ];
  f.database.acceptance.createDecision({
    requirementId: f.requirement.id, versionNumber: v1.version, decision: 'accepted', reason: null,
    actor: 'reviewer', report: { kind: 'requirement_acceptance_report', version: v1.version },
    invariants, evaluate: () => invariants,
  });
  return analysis.id;
}

test('deleting an archived requirement empties its whole domain table by table and leaves the schema honest', () => {
  const f = fixture('wb-req-del-full-');
  try {
    const analysisId = seedFullDomain(f);
    // The domain is really there before the delete: sixteen tables carry rows.
    for (const table of DELETION_TABLES) {
      assert.ok(countOf(f.database, table) > 0, `${table} should hold rows before the delete`);
    }
    // Only an archived requirement deletes: draft/reviewed/approved each refuse.
    assert.throws(() => f.database.requirements.delete(f.requirement.id), RequirementStatusError);
    f.database.requirements.transition(
      f.requirement.id, f.database.requirements.find(f.requirement.id)!.revision, 'reviewed', 'alice', '评审');
    assert.throws(() => f.database.requirements.delete(f.requirement.id), RequirementStatusError);
    const approved = f.database.requirements.transition(
      f.requirement.id, f.database.requirements.find(f.requirement.id)!.revision, 'approved', 'alice', '批准');
    assert.throws(() => f.database.requirements.delete(f.requirement.id), RequirementStatusError);
    f.database.requirements.transition(f.requirement.id, approved.revision, 'archived', 'alice', '归档');

    assert.equal(f.database.requirements.delete(f.requirement.id), true);
    for (const table of DELETION_TABLES) {
      assert.equal(countOf(f.database, table), 0, `${table} should be empty after the delete`);
    }
    // The projects are not requirement data: they stay.
    assert.equal(countOf(f.database, 'projects'), 2);
    assert.deepEqual(f.database.connection.pragma('foreign_key_check'), []);
    // A repeated delete answers false, not an error.
    assert.equal(f.database.requirements.delete(f.requirement.id), false);
  } finally { f.dispose(); }
});

test('a requirement the execution domain still references refuses with zero rows changed', () => {
  const f = fixture('wb-req-del-exec-');
  try {
    seedFullDomain(f);
    f.database.requirements.transition(
      f.requirement.id,
      f.database.requirements.find(f.requirement.id)!.revision, 'reviewed', 'alice', '评审');
    const approved = f.database.requirements.transition(
      f.requirement.id,
      f.database.requirements.find(f.requirement.id)!.revision, 'approved', 'alice', '批准');
    f.database.requirements.transition(f.requirement.id, approved.revision, 'archived', 'alice', '归档');
    // One queued work item binds the requirement's version (the subtasks.queue handover shape).
    f.database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
      VALUES ('d2d2d2d2-0000-4000-8000-000000000001', ?, ?, 'wi-1', 'queued', ?, ?)
    `).run(f.project.id, f.versionId, NOW, NOW);
    const snapshot = (): number[] => DELETION_TABLES.map(table => countOf(f.database, table));
    const before = snapshot();
    assert.throws(
      () => f.database.requirements.delete(f.requirement.id),
      (error: unknown) => error instanceof RequirementExecutionDomainError,
    );
    // The refusal is a guard, not a partial delete: every table keeps exactly its rows.
    assert.deepEqual(snapshot(), before);
    // The scheduler overlay references the same version through a task of a *different* work item bound to
    // another requirement's version — the drift the second guard arm exists for.
    const otherRequirement = f.database.requirements.create({
      requirementKey: 'REQ-962', content: content('别的需求'), actor: 'alice', summary: '初稿',
    });
    const otherVersion = f.database.requirements.versions(otherRequirement.id).at(-1)!.id;
    f.database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
      VALUES ('d2d2d2d2-0000-4000-8000-000000000002', ?, ?, 'wi-2', 'draft', ?, ?)
    `).run(f.project.id, otherVersion, NOW, NOW);
    f.database.connection.prepare(`
      INSERT INTO scheduler_tasks(
        id, work_item_id, project_id, requirement_version_id, dag_snapshot_json, dag_snapshot_sha256,
        created_at, updated_at
      ) VALUES ('d2d2d2d2-0000-4000-8000-000000000003', 'd2d2d2d2-0000-4000-8000-000000000002', ?, ?,
        '{}', ?, ?, ?)
    `).run(f.project.id, f.versionId, SHA64, NOW, NOW);
    // Clear the first work item so the version has no work_items reference left — isolating the arm:
    // the scheduler_tasks row alone must refuse too.
    f.database.connection.prepare('DELETE FROM work_items WHERE id = ?')
      .run('d2d2d2d2-0000-4000-8000-000000000001');
    const beforeSecond = snapshot();
    assert.throws(
      () => f.database.requirements.delete(f.requirement.id),
      (error: unknown) => error instanceof RequirementExecutionDomainError,
      'a scheduler_tasks row alone must refuse too',
    );
    // The second guard fired with zero rows changed too — including the sibling requirement's own rows.
    assert.deepEqual(snapshot(), beforeSecond);
  } finally { f.dispose(); }
});

test('a requirement domain delete is isolated: the sibling requirement keeps every row', () => {
  const f = fixture('wb-req-del-iso-', 'REQ-963');
  try {
    const sibling = f.database.requirements.create({
      requirementKey: 'REQ-964', content: content('兄弟需求'), actor: 'alice', summary: '初稿',
    });
    f.database.requirements.update(sibling.id, sibling.revision, content('兄弟需求 V2'), 'alice', '第二版');
    seedFullDomain(f);
    f.database.requirements.transition(
      f.requirement.id,
      f.database.requirements.find(f.requirement.id)!.revision, 'reviewed', 'alice', '评审');
    const approved = f.database.requirements.transition(
      f.requirement.id,
      f.database.requirements.find(f.requirement.id)!.revision, 'approved', 'alice', '批准');
    f.database.requirements.transition(f.requirement.id, approved.revision, 'archived', 'alice', '归档');
    assert.equal(f.database.requirements.delete(f.requirement.id), true);
    // The sibling keeps both versions and its key.
    assert.equal(f.database.requirements.versions(sibling.id).length, 2);
    assert.deepEqual(f.database.requirements.list().map(row => row.requirement_key), ['REQ-964']);
    assert.deepEqual(f.database.connection.pragma('foreign_key_check'), []);
  } finally { f.dispose(); }
});

test('an analysis delete cascades its candidates, refuses under a subtask binding, and re-analysis starts fresh', () => {
  const f = fixture('wb-req-del-impact-');
  try {
    // A requirement whose content actually trips the static rules (the fixture's own has an empty environment).
    const requirement = f.database.requirements.create({
      requirementKey: 'REQ-965', content: ruleContent(), actor: 'alice', summary: '初稿',
    });
    const versionId = f.database.requirements.versions(requirement.id).at(-1)!.id;
    const { analysis } = f.database.impactAnalyses.analyze(requirement.id, versionId);
    // The rule candidate is cmdb's; the manual one is the other project (one per project and analysis).
    const manual = f.database.impactAnalyses.addCandidate(analysis.id, f.watch.id, ['人工补充']);
    assert.equal(countOf(f.database, 'impact_candidates'), 2);
    assert.equal(f.database.impactAnalyses.deleteAnalysis(analysis.id), true);
    assert.equal(countOf(f.database, 'impact_analyses'), 0);
    assert.equal(countOf(f.database, 'impact_candidates'), 0);
    assert.equal(f.database.impactAnalyses.deleteAnalysis(analysis.id), false);
    // Re-analysis of the same version: the stored row is gone, so the rules speak again.
    const again = f.database.impactAnalyses.analyze(requirement.id, versionId);
    assert.equal(again.created, true);
    assert.notEqual(again.analysis.id, analysis.id);
    assert.equal(again.candidates.length, 1); // the cmdb rule match regenerates
    assert.equal(again.candidates[0]!.source, 'rule');

    // A subtask bound to the analysis refuses the delete — the version link a subtask proves itself with.
    f.database.impactAnalyses.setCandidateStatus(again.analysis.id, again.candidates[0]!.id, 1, 'approved');
    const { subtasks } = f.database.subtasks.draft(requirement.id, versionId, [
      { projectId: f.project.id, title: '子任务二', objective: '完成另一处改造' },
    ], 'alice');
    assert.throws(
      () => f.database.impactAnalyses.deleteAnalysis(again.analysis.id),
      (error: unknown) => error instanceof ImpactSubtaskBindingError,
    );
    assert.equal(countOf(f.database, 'impact_analyses'), 1);
    assert.ok(f.database.subtasks.find(subtasks[0]!.id) !== null);
  } finally { f.dispose(); }
});

test('the queued-subtask handover: a requirement with a queued work item refuses, the work item delete unblocks it', () => {
  const f = fixture('wb-req-del-queued-');
  try {
    const execution = new ExecutionWorkItemRepository(f.database.connection);
    const { analysis } = f.database.impactAnalyses.analyze(f.requirement.id, f.versionId);
    const candidate = f.database.impactAnalyses.addCandidate(analysis.id, f.project.id, ['人工补充']);
    f.database.impactAnalyses.setCandidateStatus(analysis.id, candidate.id, candidate.revision, 'approved');
    const { subtasks } = f.database.subtasks.draft(f.requirement.id, f.versionId, [
      { projectId: f.project.id, title: '入队子任务', objective: '交给执行域' },
    ], 'alice');
    f.database.subtasks.dispatch(f.requirement.id, f.versionId, 'disp-req-960-0002',
      [{ subtaskId: subtasks[0]!.id, expectedRevision: subtasks[0]!.revision }], 'alice');
    const queued = f.database.subtasks.queue(
      subtasks[0]!.id, f.database.subtasks.find(subtasks[0]!.id)!.revision, 'alice');
    assert.equal(queued.status, 'queued');
    // queue() is the handover: one queued work_items row now binds the requirement's version.
    const workItem = f.database.connection.prepare(
      'SELECT id FROM work_items WHERE requirement_version_id = ?',
    ).get(f.versionId) as { id: string };
    for (const status of ['reviewed', 'approved', 'archived'] as const) {
      f.database.requirements.transition(
        f.requirement.id, f.database.requirements.find(f.requirement.id)!.revision, status, 'alice', status);
    }
    assert.throws(
      () => f.database.requirements.delete(f.requirement.id),
      (error: unknown) => error instanceof RequirementExecutionDomainError,
    );
    // The execution domain's own delete channel clears the handover row with its scheduler overlay.
    assert.equal(execution.deleteWorkItem(workItem.id), true);
    assert.equal(countOf(f.database, 'work_items'), 0);
    assert.equal(f.database.requirements.delete(f.requirement.id), true);
    assert.deepEqual(f.database.connection.pragma('foreign_key_check'), []);
  } finally { f.dispose(); }
});
