import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Sqlite from 'better-sqlite3';
import {
  ApprovalScopeDriftError, BASE_MIGRATIONS, WorkbenchDatabase, WorkflowStepConflictError,
  applyMigrations, type GateVerificationReceipt,
} from '../src/index.ts';

const NOW = '2026-12-03T00:00:00.000Z';
const ID = {
  project: 'a0a0a0a0-0000-4000-8000-000000000001',
  requirement: 'a0a0a0a0-0000-4000-8000-000000000002',
  version: 'a0a0a0a0-0000-4000-8000-000000000003',
  item: 'a0a0a0a0-0000-4000-8000-000000000004',
  definition: 'a0a0a0a0-0000-4000-8000-000000000005',
  legacyApproval: 'a0a0a0a0-0000-4000-8000-000000000006',
};
const SCHEMA_JSON = JSON.stringify({ steps: [{ key: 'gate', kind: 'gate' }] });
const SCHEMA_SHA = 'c'.repeat(64);

const receipt = (overrides: Partial<GateVerificationReceipt> = {}): GateVerificationReceipt => ({
  verified: true,
  event: 'approve_requirement',
  actor: 'hutong236',
  issue_number: 94,
  proof: 'HULANE_APPROVAL approve_requirement REQ-701 revision=1',
  source: 'hulane_mcp',
  summary: 'hulane-control 核验通过',
  ...overrides,
});

interface Fixture {
  database: WorkbenchDatabase;
  cmdb: { id: string };
  itemId: string;
  gatedRun(): { runId: string };
  dispose(): void;
}

function fixture(prefix: string, frozen = true): Fixture {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-701',
    content: {
      title: '审批中心', background: '', goal: '', scope: '', priority: 'high', risk: '高',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const itemId = ID.item;
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'wb-015-1', '{}', ?, ?)
  `).run(itemId, cmdb.id, versionId, NOW, NOW);
  return {
    database, cmdb, itemId,
    gatedRun: () => {
      const definition = database.workflows.createDefinition('gated', {
        steps: [{ key: 'gate', kind: 'gate', payload: { gate_kind: 'approval' } }],
      }).definition;
      const { run } = database.workflows.createRun(definition.id, itemId);
      database.workflows.startStep(run.id, 'gate');
      database.workflows.requestGateApproval(run.id, 'gate');
      return { runId: run.id };
    },
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('a version-12 database gains the approval-center columns: legacy rows read source=legacy, the checks hold, the open index exists', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-appr-upgrade-'));
  const file = join(dir, 'workbench.sqlite');
  const old = new Sqlite(file);
  try {
    applyMigrations(old, BASE_MIGRATIONS.slice(0, 12));
    assert.equal(Number(old.pragma('user_version', { simple: true })), 12);
    // One gate already asked for a person before the approval center existed: the legacy row.
    old.prepare(`INSERT INTO projects(id,slug,name,repo_root,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.project, 'cmdb', 'CMDB', '/tmp/cmdb', NOW, NOW);
    old.prepare(`INSERT INTO requirements(id,requirement_key,title,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run(ID.requirement, 'REQ-701', '审批中心', NOW, NOW);
    old.prepare(`INSERT INTO requirement_versions(id,requirement_id,version,content_json,content_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.version, ID.requirement, 1, '{}', 'b'.repeat(64), NOW);
    old.prepare(`INSERT INTO work_items(id,project_id,requirement_version_id,external_key,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.item, ID.project, ID.version, 'req-701', NOW, NOW);
    old.prepare(`INSERT INTO workflow_definitions(id,name,version,schema_json,schema_sha256,created_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.definition, 'gated', 1, SCHEMA_JSON, SCHEMA_SHA, NOW);
    old.prepare(`INSERT INTO workflow_runs(id,definition_id,work_item_id,created_at) VALUES (?,?,?,?)`)
      .run('a0a0a0a0-0000-4000-8000-000000000007', ID.definition, ID.item, NOW);
    old.prepare(`INSERT INTO workflow_steps(id,run_id,step_key,kind) VALUES (?,?,?,?)`)
      .run('a0a0a0a0-0000-4000-8000-000000000008', 'a0a0a0a0-0000-4000-8000-000000000007', 'gate', 'gate');
    old.prepare(`INSERT INTO approvals(id,run_id,step_id,decision,actor,created_at) VALUES (?,?,?,?,?,?)`)
      .run(ID.legacyApproval, 'a0a0a0a0-0000-4000-8000-000000000007',
        'a0a0a0a0-0000-4000-8000-000000000008', 'requested', 'engine', NOW);
  } finally { old.close(); }
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  try {
    // 1–12 keep their bytes; the file's version says 13 exactly once, and 14/15 (the cross-project DAG, the
    // workspace mapping) ride along.
    const applied = database.connection.prepare('SELECT version FROM schema_migrations ORDER BY version')
      .all() as Array<{ version: number }>;
    assert.equal(applied.length, 24); // REQ-51: v23 需求域可删落库后,v24 审计表可删再落库。
    assert.equal(Number(database.connection.pragma('user_version', { simple: true })), 24); // REQ-51
    const columns = (database.connection.prepare('PRAGMA table_info(approvals)').all() as
      Array<{ name: string }>).map(column => column.name);
    for (const column of ['source', 'gate_kind', 'target_repository', 'target_branch', 'target_pr_sha',
      'bound_frozen_sha256', 'external_work_item_id', 'external_issue_number', 'evidence_event_seq',
      'verified_by', 'verification_json', 'expires_at']) {
      assert.ok(columns.includes(column), column);
    }
    // The pre-existing row reads the legacy default and carries none of the new scope: it never expires.
    const legacy = database.workflows.findApproval(ID.legacyApproval)!;
    assert.equal(legacy.source, 'legacy');
    assert.equal(legacy.decision, 'requested');
    assert.equal(legacy.expires_at, null);
    assert.deepEqual(database.workflows.expiredRequestedApprovals(new Date('2030-01-01T00:00:00.000Z')), []);
    // The CHECKs the columns came with hold: source is an enum, the frozen binding is 64 hex, the bound
    // item is a hulane id, the receipt bytes are JSON.
    const refuses = (sql: string, ...params: unknown[]): void =>
      assert.throws(() => database.connection.prepare(sql).run(...params), /CHECK constraint/);
    refuses('UPDATE approvals SET source = ? WHERE id = ?', 'github', ID.legacyApproval);
    refuses('UPDATE approvals SET bound_frozen_sha256 = ? WHERE id = ?', 'short', ID.legacyApproval);
    refuses('UPDATE approvals SET external_work_item_id = ? WHERE id = ?', 'ISSUE-1', ID.legacyApproval);
    refuses('UPDATE approvals SET verification_json = ? WHERE id = ?', 'not json', ID.legacyApproval);
    refuses('UPDATE approvals SET expires_at = ? WHERE id = ?', 'soon', ID.legacyApproval);
    // The reaper's scan is the partial index the migration shipped.
    const index = database.connection.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'ix_approvals_open'").get() as
      { name: string; sql: string } | undefined;
    assert.ok(index !== undefined);
    assert.match(index.sql, /WHERE decision = 'requested'/);
  } finally { database.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a gate request freezes the decision scope and window; the receipt contract admits only verified channel receipts', () => {
  const f = fixture('wb-appr-contract-');
  try {
    const { runId } = f.gatedRun();
    const run = f.database.workflows.findRun(runId)!;
    const [row] = f.database.workflows.listApprovals({ decision: 'requested' }).approvals;
    // The request froze the scope: the run's frozen checksum, the target repository/branch, a window.
    assert.equal(row.bound_frozen_sha256, run.frozen_sha256);
    assert.equal(row.target_repository, '/tmp/cmdb');
    assert.equal(row.target_branch, 'main');
    assert.equal(row.source, 'web');
    assert.equal(row.gate_kind, 'approval');
    assert.ok(row.expires_at !== null && Date.parse(row.expires_at) > Date.now());
    // The step cannot be decided by an actor string any more — the signature takes a receipt.
    assert.throws(() => f.database.workflows.decideGateApproval(runId, 'gate', 'approved',
      'alice' as unknown as GateVerificationReceipt), /回执/);
    // A fabricated receipt: missing verified, wrong origin, mismatched proof shape, unproofed approval.
    // The forged shapes, typed loosely: the repository must refuse each before touching any row.
    const forged: Array<[string, Record<string, unknown>]> = [
      ['missing verified', { verified: false }],
      ['wrong origin', { source: 'web' }],
      ['mismatched proof', { proof: 'HULANE_APPROVAL approve_requirement REQ-701 revision=TWO' }],
      ['missing proof on approve', { proof: null }],
      ['wrong event on approve', { event: 'reject' }],
    ];
    for (const [name, bad] of forged) {
      assert.throws(() => f.database.workflows.decideGateApproval(runId, 'gate', 'approved',
        receipt(bad as Parameters<typeof receipt>[0])), /无效核验回执/, name);
      const unchanged = f.database.workflows.findApproval(row.id)!;
      assert.equal(unchanged.decision, 'requested', name);
      assert.equal(f.database.workflows.step(runId, 'gate').status, 'waiting_approval', name);
    }
    // A verified receipt lands: the row carries who, the receipt bytes and the audit anchor; the run resumes.
    const step = f.database.workflows.decideGateApproval(runId, 'gate', 'approved', receipt());
    assert.equal(step.status, 'succeeded');
    assert.equal(f.database.workflows.findRun(runId)!.status, 'running');
    const decided = f.database.workflows.findApproval(row.id)!;
    assert.equal(decided.decision, 'approved');
    assert.equal(decided.verified_by, 'hutong236');
    assert.equal(decided.external_issue_number, 94);
    assert.ok(decided.evidence_event_seq !== null && decided.evidence_event_seq >= 1);
    const verification = decided.verification as { verified: boolean; proof: string };
    assert.equal(verification.verified, true);
    assert.match(verification.proof, /^HULANE_APPROVAL approve_requirement REQ-701 revision=1$/);
    // The audit event the anchor points at is the human decision carrying the receipt summary.
    const anchor = f.database.workflows.eventsOf(runId)
      .find(event => event.seq === decided.evidence_event_seq)!;
    assert.equal(anchor.event_type, 'gate_approved');
    assert.equal(anchor.source, 'human');
    assert.equal((anchor.payload as { actor?: string }).actor, 'hutong236');
    assert.match(String((anchor.payload as { receipt?: { summary?: unknown } }).receipt?.summary), /核验通过/);
    // A decided approval cannot be decided twice.
    assert.throws(() => f.database.workflows.decideGateApproval(runId, 'gate', 'rejected', receipt()),
      WorkflowStepConflictError);
  } finally { f.dispose(); }
});

test('a drifted scope refuses the decision and revokes the approval with the reason recorded', () => {
  const f = fixture('wb-appr-drift-');
  try {
    const { runId } = f.gatedRun();
    const row = f.database.workflows.listApprovals({ decision: 'requested' }).approvals[0];
    // The world moved under the approval: the run's frozen checksum no longer matches the binding.
    f.database.connection.prepare('UPDATE workflow_runs SET frozen_sha256 = ? WHERE id = ?')
      .run('d'.repeat(64), runId);
    assert.throws(() => f.database.workflows.decideGateApproval(runId, 'gate', 'approved', receipt()),
      ApprovalScopeDriftError);
    const revoked = f.database.workflows.findApproval(row.id)!;
    assert.equal(revoked.decision, 'revoked');
    assert.match(revoked.reason ?? '', /范围漂移/);
    // Nothing else moved: the gate still waits, the run still waits, the audit says why.
    assert.equal(f.database.workflows.step(runId, 'gate').status, 'waiting_approval');
    assert.equal(f.database.workflows.findRun(runId)!.status, 'waiting_approval');
    const events = f.database.workflows.eventsOf(runId).map(event => event.event_type);
    assert.ok(events.includes('approval_revoked'));
    // The revoked approval is no longer decidable on this gate.
    assert.throws(() => f.database.workflows.decideGateApproval(runId, 'gate', 'approved', receipt()),
      WorkflowStepConflictError);
  } finally { f.dispose(); }
});

test('the reaper harvests an expired window end to end and exempts legacy rows; revocation reuses the existing enum', () => {
  const f = fixture('wb-appr-reap-');
  try {
    const { runId } = f.gatedRun();
    const row = f.database.workflows.listApprovals({ decision: 'requested' }).approvals[0];
    // A second, legacy requested row on the same run: the migration-era shape, never harvested.
    f.database.connection.prepare(`
      INSERT INTO approvals(id, run_id, step_id, decision, actor, created_at, source) VALUES (?, ?, ?, 'requested', 'engine', ?, 'legacy')
    `).run(ID.legacyApproval, runId, row.step_id, NOW);
    // The window closes; nothing has harvested it yet.
    assert.deepEqual(f.database.workflows.expiredRequestedApprovals(), []);
    f.database.connection.prepare('UPDATE approvals SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), row.id);
    assert.deepEqual([...f.database.workflows.expiredRequestedApprovals().map(entry => entry.id)], [row.id]);
    // The harvest: approval revoked (审批超时), gate step failed with the same error, run failed, audited.
    const harvested = f.database.workflows.reapExpiredApprovals();
    assert.deepEqual([...harvested.map(entry => entry.id)], [row.id]);
    assert.equal(harvested[0].decision, 'revoked');
    assert.match(harvested[0].reason ?? '', /审批超时/);
    assert.equal(f.database.workflows.step(runId, 'gate').status, 'failed');
    assert.equal(f.database.workflows.step(runId, 'gate').error, '审批超时');
    assert.equal(f.database.workflows.findRun(runId)!.status, 'failed');
    const types = f.database.workflows.eventsOf(runId).map(event => event.event_type);
    assert.ok(types.includes('approval_expired'));
    // The legacy row on the same gate keeps its pre-migration state untouched.
    const legacy = f.database.workflows.findApproval(ID.legacyApproval)!;
    assert.equal(legacy.decision, 'requested');
    assert.equal(legacy.source, 'legacy');
    // A replay of the same round harvests nothing: reaping is idempotent over decided rows.
    assert.deepEqual(f.database.workflows.reapExpiredApprovals(), []);
    // revoked rides the migration-1 enum: no CHECK migration was needed and the row stores it as-is.
    const stored = f.database.connection.prepare('SELECT decision FROM approvals WHERE id = ?')
      .get(row.id) as { decision: string };
    assert.equal(stored.decision, 'revoked');
    // A person-initiated revocation shares the same path with its own reason.
    f.database.connection.prepare('UPDATE approvals SET decision = ?, expires_at = NULL WHERE id = ?')
      .run('requested', ID.legacyApproval);
    assert.throws(() => f.database.workflows.revokeApproval(ID.legacyApproval, ''), /reason/);
    const revokedByPerson = f.database.workflows.revokeApproval(ID.legacyApproval, '业主要求作废');
    assert.equal(revokedByPerson.decision, 'revoked');
    assert.equal(revokedByPerson.reason, '业主要求作废');
  } finally { f.dispose(); }
});

test('the approval queue filters, paginates and joins the project of the run', () => {
  const f = fixture('wb-appr-queue-');
  try {
    f.gatedRun();
    // The queue is one page with a total: newest first, project-filterable through the run's work item.
    const whole = f.database.workflows.listApprovals({ pageSize: 1 });
    assert.equal(whole.total, 1);
    assert.equal(whole.approvals.length, 1);
    assert.equal(whole.page, 1);
    assert.deepEqual(f.database.workflows.listApprovals({ projectId: f.cmdb.id }).approvals.length, 1);
    assert.deepEqual(f.database.workflows.listApprovals({ projectId: '00000000-0000-4000-8000-000000000099' }).approvals, []);
    assert.deepEqual(f.database.workflows.listApprovals({ decision: 'approved' }).approvals, []);
    // Page bounds are validated before any query runs.
    assert.throws(() => f.database.workflows.listApprovals({ page: 0 }), /page/);
    assert.throws(() => f.database.workflows.listApprovals({ pageSize: 500 }), /pageSize/);
  } finally { f.dispose(); }
});
