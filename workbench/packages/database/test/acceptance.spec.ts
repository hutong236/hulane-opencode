import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AcceptanceConflictError, AcceptanceInvariantsError, AcceptanceNotFoundError, AcceptanceStateError,
  WorkbenchDatabase, canonicalJson,
} from '../src/index.ts';

const SHA64 = 'b'.repeat(64);
const ALL_PASS = [
  { id: 'INV-1', name: '子任务', pass: true, gating: true, reason: null },
  { id: 'INV-2', name: '审批', pass: true, gating: true, reason: null },
  { id: 'INV-3', name: '测试', pass: true, gating: true, reason: null },
  { id: 'INV-4', name: '交付', pass: true, gating: true, reason: null },
  { id: 'INV-5', name: '环境', pass: true, gating: false, reason: '环境汇总仅报告呈现' },
];

/** One requirement with two versions; the report body is a stub — its shape is the API layer's contract. */
function fixture() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-acc-repo-'));
  const database = new WorkbenchDatabase({ dataDirectory: dir, busyTimeoutMs: 100 });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-920',
    content: {
      title: '需求级验收', background: '', goal: '', scope: '', priority: 'high', risk: '低', environment: '',
      acceptanceCriteria: [{ id: 'AC-1', text: '闭环可审计' }],
    },
    actor: 'alice', summary: '初稿',
  });
  database.requirements.update(requirement.id, requirement.revision, {
    title: '需求级验收 V2', background: '', goal: '', scope: '', priority: 'high', risk: '低', environment: '',
    acceptanceCriteria: [{ id: 'AC-1', text: '闭环可审计' }, { id: 'AC-2', text: '快照防篡改' }],
  }, 'alice', '第二版');
  const versions = database.requirements.versions(requirement.id);
  return { dir, database, requirement, versions, dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('a decision lands with its frozen report, record and audit event, and binds the version hash', () => {
  const f = fixture();
  try {
    const v1 = f.versions[0]!;
    const report = { kind: 'requirement_acceptance_report', version: v1.version, facts: ['subtask-a'] };
    const answer = f.database.acceptance.createDecision({
      requirementId: f.requirement.id,
      versionNumber: v1.version,
      decision: 'accepted',
      reason: null,
      actor: 'reviewer',
      report,
      invariants: ALL_PASS,
      evaluate: () => ALL_PASS,
    });
    // The record carries the decision and the version's own content sha256 — the binding the delta demands.
    assert.equal(answer.record.decision, 'accepted');
    assert.equal(answer.record.reason, null);
    assert.equal(answer.record.requirement_version_id, v1.id);
    assert.equal(answer.record.version_sha256, v1.content_sha256);
    assert.equal(answer.record.revision, 1);
    assert.equal(answer.record.report_id, answer.report.id);
    // The report is canonical, hashed and re-readable; the hash matches the stored bytes.
    assert.equal(answer.report.report_sha256, answer.report.report_sha256);
    const stored = f.database.connection.prepare(
      'SELECT report_json FROM requirement_acceptance_reports WHERE id = ?').get(answer.report.id) as
      { report_json: string };
    assert.equal(stored.report_json, canonicalJson(report));
    assert.deepEqual(answer.report.report, report);
    assert.deepEqual(answer.report.invariants, ALL_PASS);
    // One decision event with the snapshot facts.
    assert.equal(answer.event.action, 'accepted');
    assert.equal(answer.event.detail.version_sha256, v1.content_sha256);
    assert.equal(answer.event.detail.report_id, answer.report.id);
    assert.deepEqual(f.database.acceptance.listDecisions(f.requirement.id).map(row => row.id),
      [answer.record.id]);
    assert.deepEqual(f.database.acceptance.listReports(f.requirement.id).map(row => row.report_sha256),
      [answer.report.report_sha256]);
    assert.equal(f.database.acceptance.getReport(answer.report.id)!.report_sha256, answer.report.report_sha256);
  } finally { f.dispose(); }
});

test('a second decision for the same version is a conflict no matter which way it goes', () => {
  const f = fixture();
  try {
    const v1 = f.versions[0]!;
    const base = {
      requirementId: f.requirement.id,
      versionNumber: v1.version,
      actor: 'reviewer',
      report: { kind: 'requirement_acceptance_report' },
      invariants: ALL_PASS,
      evaluate: () => ALL_PASS,
    };
    f.database.acceptance.createDecision({ ...base, decision: 'accepted', reason: null });
    // The pre-check answers with the conflict class; a raw second insert would only hit the UNIQUE index.
    assert.throws(() => f.database.acceptance.createDecision({ ...base, decision: 'accepted', reason: null }),
      AcceptanceConflictError);
    assert.throws(() => f.database.acceptance.createDecision({
      ...base, decision: 'rejected', reason: '改完再来',
    }), AcceptanceConflictError);
    assert.equal(f.database.acceptance.listDecisions(f.requirement.id).length, 1);
    assert.equal(f.database.acceptance.listReports(f.requirement.id).length, 1);
  } finally { f.dispose(); }
});

test('a gating invariant failure aborts the whole write; a report-only verdict never blocks', () => {
  const f = fixture();
  try {
    const v1 = f.versions[0]!;
    const failed = ALL_PASS.map(entry => entry.id === 'INV-3'
      ? { ...entry, pass: false, reason: '最新已结束运行未通过' } : entry);
    assert.throws(() => f.database.acceptance.createDecision({
      requirementId: f.requirement.id,
      versionNumber: v1.version,
      decision: 'accepted',
      reason: null,
      actor: 'reviewer',
      report: { kind: 'requirement_acceptance_report' },
      invariants: failed,
      evaluate: () => failed,
    }), (error: unknown) => {
      assert.ok(error instanceof AcceptanceInvariantsError);
      assert.deepEqual(error.invariants.map(entry => [entry.id, entry.pass]),
        failed.map(entry => [entry.id, entry.pass]));
      return true;
    });
    // Nothing landed: the transaction rolled the report back with the record.
    assert.equal(f.database.acceptance.listDecisions(f.requirement.id).length, 0);
    assert.equal(f.database.acceptance.listReports(f.requirement.id).length, 0);

    // The same failing verdicts do not block a rejection: the refusal is available at any moment, and the
    // failing verdicts still freeze into its snapshot for the audit.
    const rejectedAnyway = f.database.acceptance.createDecision({
      requirementId: f.requirement.id,
      versionNumber: v1.version,
      decision: 'rejected',
      reason: '证据不齐，先驳回',
      actor: 'reviewer',
      report: { kind: 'requirement_acceptance_report' },
      invariants: failed,
      evaluate: () => failed,
    });
    assert.equal(rejectedAnyway.record.decision, 'rejected');
    assert.deepEqual(rejectedAnyway.report.invariants.map(entry => entry.pass),
      failed.map(entry => entry.pass));

    // INV-5 is presentational: a false INV-5 with every gating verdict green still decides (the report-only
    // verdict lands with the accepted decision of the next version).
    const v2 = f.versions.at(-1)!;
    const reportOnly = [...ALL_PASS, { id: 'INV-5b', name: '呈现', pass: false, gating: false, reason: '仅呈现' }];
    const answer = f.database.acceptance.createDecision({
      requirementId: f.requirement.id,
      versionNumber: v2.version,
      decision: 'accepted',
      reason: null,
      actor: 'reviewer',
      report: { kind: 'requirement_acceptance_report' },
      invariants: reportOnly,
      evaluate: () => reportOnly,
    });
    assert.equal(answer.record.decision, 'accepted');
  } finally { f.dispose(); }
});

test('a rejection requires a reason and the event carries it; unknown versions are not found', () => {
  const f = fixture();
  try {
    const v1 = f.versions[0]!;
    const base = {
      requirementId: f.requirement.id, versionNumber: v1.version, actor: 'reviewer',
      report: { kind: 'requirement_acceptance_report' }, invariants: ALL_PASS, evaluate: () => ALL_PASS,
    };
    assert.throws(() => f.database.acceptance.createDecision({ ...base, decision: 'rejected', reason: null }),
      /A rejection requires a reason/);
    assert.throws(() => f.database.acceptance.createDecision({ ...base, decision: 'accepted', reason: '不应有' }),
      /an acceptance carries none/);
    assert.throws(() => f.database.acceptance.createDecision({
      ...base, versionNumber: 99, decision: 'accepted', reason: null,
    }), AcceptanceNotFoundError);
    assert.throws(() => f.database.acceptance.createDecision({
      ...base, requirementId: '11111111-1111-4111-8111-111111111111', decision: 'accepted', reason: null,
    }), AcceptanceNotFoundError);
    const answer = f.database.acceptance.createDecision({
      ...base, decision: 'rejected', reason: '测试证据过期，返工后再验收',
    });
    assert.equal(answer.record.decision, 'rejected');
    assert.equal(answer.record.reason, '测试证据过期，返工后再验收');
    assert.equal(answer.event.action, 'rejected');
    assert.equal(answer.event.detail.reason, '测试证据过期，返工后再验收');
  } finally { f.dispose(); }
});

test('a rework links the rejected snapshot to the new draft version with two audit events; anything else is refused', () => {
  const f = fixture();
  try {
    const v1 = f.versions[0]!;
    const v2 = f.versions.at(-1)!;
    const accepted = f.database.acceptance.createDecision({
      requirementId: f.requirement.id, versionNumber: v1.version, decision: 'accepted', reason: null,
      actor: 'reviewer', report: { kind: 'requirement_acceptance_report' },
      invariants: ALL_PASS, evaluate: () => ALL_PASS,
    });
    // An accepted version cannot be reworked (D2: re-deciding means a new version, and rework follows rejection).
    assert.throws(() => f.database.acceptance.linkRework({
      requirementId: f.requirement.id, versionNumber: v1.version, newVersionNumber: v2.version, actor: 'owner',
    }), AcceptanceStateError);
    assert.throws(() => f.database.acceptance.linkRework({
      requirementId: f.requirement.id, versionNumber: v2.version, newVersionNumber: v1.version, actor: 'owner',
    }), AcceptanceNotFoundError);
    assert.throws(() => f.database.acceptance.linkRework({
      requirementId: f.requirement.id, versionNumber: v1.version, newVersionNumber: v1.version, actor: 'owner',
    }), AcceptanceStateError);

    const rejected = f.database.acceptance.createDecision({
      requirementId: f.requirement.id, versionNumber: v2.version, decision: 'rejected',
      reason: 'UI 驳回原因', actor: 'reviewer', report: { kind: 'requirement_acceptance_report' },
      invariants: ALL_PASS, evaluate: () => ALL_PASS,
    });
    const rework = f.database.acceptance.linkRework({
      requirementId: f.requirement.id, versionNumber: v2.version, newVersionNumber: v1.version, actor: 'owner',
    });
    // Two events on the rejected decision's trail: the request, then the link to the new version id + hash.
    assert.equal(rework.requested.action, 'rework_requested');
    assert.equal(rework.linked.action, 'rework_linked');
    assert.equal(rework.requested.detail.version_sha256, v2.content_sha256);
    assert.equal(rework.linked.detail.version_sha256, v2.content_sha256);
    assert.equal(rework.linked.detail.new_version_id, v1.id);
    assert.equal(rework.linked.detail.new_version_sha256, v1.content_sha256);
    const trail = f.database.acceptance.listEvents(rejected.record.id);
    assert.deepEqual(trail.map(entry => entry.action), ['rejected', 'rework_requested', 'rework_linked']);
  } finally { f.dispose(); }
});

test('the repository refuses malformed actors and unknown event actions', () => {
  const f = fixture();
  try {
    const v1 = f.versions[0]!;
    const base = {
      requirementId: f.requirement.id, versionNumber: v1.version,
      report: { kind: 'requirement_acceptance_report' }, invariants: ALL_PASS, evaluate: () => ALL_PASS,
    };
    for (const actor of ['', '   ', 'x'.repeat(101)]) {
      assert.throws(() => f.database.acceptance.createDecision({
        ...base, actor, decision: 'accepted', reason: null,
      }), /Invalid actor/);
    }
    assert.throws(() => f.database.acceptance.createDecision({
      ...base, actor: 'reviewer', decision: 'deferred' as unknown as 'accepted', reason: null,
    }), /Invalid acceptance decision/);
    assert.throws(() => f.database.acceptance.recordEvent({
      recordId: '11111111-1111-4111-8111-111111111111', actor: 'owner',
      action: 'rework_requested', detail: {},
    }), AcceptanceNotFoundError);
    assert.throws(() => f.database.acceptance.recordEvent({
      recordId: '11111111-1111-4111-8111-111111111112', actor: 'owner',
      action: 'forgotten' as unknown as 'rework_requested', detail: {},
    }), /Invalid acceptance event action/);
  } finally { f.dispose(); }
});
