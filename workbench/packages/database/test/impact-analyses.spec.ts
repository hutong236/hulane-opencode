import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EXPECTED_TABLES, WorkbenchDatabase, type RequirementContent } from '../src/index.ts';

const directory = (prefix: string) => mkdtempSync(join(realpathSync(tmpdir()), prefix));
const content = (environment: string): RequirementContent => ({
  title: 'CMDB 扩容', background: '背景', goal: '目标', scope: '范围', environment,
  acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }], priority: 'high', risk: '低',
});

function fixture(prefix: string) {
  const dir = directory(prefix);
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  database.projects.updateTags(cmdb.id, cmdb.revision, { capability: ['cmdb'], dependency: ['mysql'] });
  database.projectInterfaces.add({ projectId: cmdb.id, path: '/api/assets/*', description: '资产接口' });
  const watch = database.projects.create({ slug: 'monitoring', name: 'Monitoring', repoRoot: '/tmp/monitoring' });
  database.projects.updateTags(watch.id, watch.revision, { capability: ['monitoring'], dependency: [] });
  const docs = database.projects.create({ slug: 'docs', name: 'Docs', repoRoot: '/tmp/docs' });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-101', content: content('扩容依赖 MySQL；资产走 /api/assets/1；指标由 monitoring 采集'),
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  return {
    dir, database, cmdb, watch, docs, requirement, versionId,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('the tables the impact analysis needs exist from migration 7', () => {
  const { database, dispose } = fixture('wb-impact-tables-');
  try {
    for (const table of ['project_interfaces', 'impact_analyses', 'impact_candidates']) {
      assert.ok((EXPECTED_TABLES as readonly string[]).includes(table), `${table} missing`);
    }
  } finally { dispose(); }
});

test('an analysis is created once per version, with one pending rule candidate per flagged project', () => {
  const { database, cmdb, watch, docs, requirement, versionId, dispose } = fixture('wb-impact-run-');
  try {
    const first = database.impactAnalyses.analyze(requirement.id, versionId);
    assert.equal(first.created, true);
    assert.deepEqual([first.analysis.requirement_id, first.analysis.requirement_version_id], [requirement.id, versionId]);
    // CMDB (mysql tag + /api/assets path) and monitoring (its tag) are flagged; docs with no signals is not.
    assert.deepEqual(first.candidates.map(row => [row.project_slug, row.source, row.status]),
      [['cmdb', 'rule', 'pending'], ['monitoring', 'rule', 'pending']]);
    const cmdbRow = first.candidates.find(row => row.project_slug === 'cmdb')!;
    assert.ok(cmdbRow.reasons.some(reason => reason.includes('mysql')), cmdbRow.reasons.join(' | '));
    assert.ok(cmdbRow.reasons.some(reason => reason.includes('/api/assets/*') && reason.includes('/environment')), cmdbRow.reasons.join(' | '));
    assert.ok(first.candidates.every(row => row.revision === 1));

    // The same version again: the stored analysis and the person's edits are the truth, not the rules.
    database.impactAnalyses.setCandidateStatus(first.analysis.id, first.candidates[0].id, 1, 'approved');
    const second = database.impactAnalyses.analyze(requirement.id, versionId);
    assert.equal(second.created, false);
    assert.equal(second.candidates.find(row => row.project_slug === 'cmdb')!.status, 'approved');
    // And a different requirement or a wrong version is not found.
    const other = database.requirements.create({
      requirementKey: 'REQ-102', content: content('无关'), actor: 'alice', summary: '初稿',
    });
    assert.throws(() => database.impactAnalyses.analyze(other.id, versionId), /Requirement not found/);
    assert.throws(() => database.impactAnalyses.analyze(requirement.id, 'ses_nope'), /Requirement not found/);
    void docs;
  } finally { dispose(); }
});

test('candidates are reviewed and edited with optimistic concurrency, added and removed', () => {
  const { database, docs, requirement, versionId, dispose } = fixture('wb-impact-edit-');
  try {
    const { analysis, candidates } = database.impactAnalyses.analyze(requirement.id, versionId);
    const cmdb = candidates[0];
    // Stale revision or an unknown status is refused; nothing is written.
    assert.throws(() => database.impactAnalyses.setCandidateStatus(analysis.id, cmdb.id, 99, 'approved'),
      /changed since it was loaded/);
    assert.throws(() => database.impactAnalyses.setCandidateStatus(analysis.id, cmdb.id, 1, 'maybe' as 'approved'),
      /Invalid candidate status/);
    assert.equal(database.impactAnalyses.candidate(analysis.id, cmdb.id)!.status, 'pending');
    const approved = database.impactAnalyses.setCandidateStatus(analysis.id, cmdb.id, 1, 'approved')!;
    assert.deepEqual([approved.status, approved.revision], ['approved', 2]);

    // Reasons: a stale revision is a conflict; bad content is refused before the write.
    assert.throws(() => database.impactAnalyses.setCandidateReasons(analysis.id, cmdb.id, 99, ['x']),
      /changed since it was loaded/);
    assert.throws(() => database.impactAnalyses.setCandidateReasons(analysis.id, cmdb.id, 0, ['x']), /expectedRevision/);
    assert.throws(() => database.impactAnalyses.setCandidateReasons(analysis.id, cmdb.id, 2, ['']), /non-empty/);
    assert.throws(() => database.impactAnalyses.setCandidateReasons(analysis.id, cmdb.id, 2, ['x'.repeat(501)]), /500/);
    assert.throws(() => database.impactAnalyses.setCandidateReasons(analysis.id, cmdb.id, 2, Array(21).fill('x')), /at most 20/);
    const edited = database.impactAnalyses.setCandidateReasons(analysis.id, cmdb.id, 2, ['人工确认：本季度不扩容'])!;
    assert.deepEqual([edited.reasons, edited.revision], [['人工确认：本季度不扩容'], 3]);

    // A manual candidate joins; a duplicate join and an unknown project are refused.
    const manual = database.impactAnalyses.addCandidate(analysis.id, docs.id, ['人工指定']);
    assert.deepEqual([manual.source, manual.status, manual.reasons], ['manual', 'pending', ['人工指定']]);
    assert.throws(() => database.impactAnalyses.addCandidate(analysis.id, docs.id), /already a candidate/);
    assert.throws(() => database.impactAnalyses.addCandidate(analysis.id, 'no-such-project'), /Project not found/);
    assert.throws(() => database.impactAnalyses.addCandidate('11111111-1111-4111-8111-111111111111', docs.id), /Requirement not found/);

    // The gate: only what a person approved. Pending and rejected never trigger.
    database.impactAnalyses.setCandidateStatus(analysis.id, candidates[1].id, 1, 'rejected');
    assert.deepEqual(database.impactAnalyses.approvedProjectIds(analysis.id), [cmdb.project_id]);
    assert.equal(database.impactAnalyses.removeCandidate(analysis.id, manual.id), true);
    assert.equal(database.impactAnalyses.removeCandidate(analysis.id, manual.id), false);
    assert.deepEqual(database.impactAnalyses.candidatesOf(analysis.id).map(row => row.project_slug), ['cmdb', 'monitoring']);
  } finally { dispose(); }
});

test('listings and lifecycle: newest first, requirement deletion cascades, project deletion clears its candidates', () => {
  const { database, watch, requirement, versionId, dispose } = fixture('wb-impact-life-');
  try {
    const { analysis, candidates } = database.impactAnalyses.analyze(requirement.id, versionId);
    assert.deepEqual(database.impactAnalyses.list(requirement.id).map(row => row.id), [analysis.id]);
    assert.deepEqual(database.impactAnalyses.findForVersion(versionId)?.id, analysis.id);
    // Unregistering a project takes its candidates with it; the analysis of the immutable version remains.
    database.projects.delete(watch.id);
    assert.deepEqual(database.impactAnalyses.candidatesOf(analysis.id).map(row => row.project_slug), ['cmdb']);
    assert.ok(database.impactAnalyses.find(analysis.id));
    // The stored analysis references the immutable version, so a project's return is not needed to read it.
    const first = candidates[0];
    assert.deepEqual(database.impactAnalyses.candidate(analysis.id, first.id)!.project_id, first.project_id);
  } finally { dispose(); }
});
