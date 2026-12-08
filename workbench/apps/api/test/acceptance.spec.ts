import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';
import { WorkspaceManager } from '@hulane/workbench-worker';
import { fixturePrefix } from './fixture-prefix.js';

/**
 * The requirement-level acceptance API (WB-024): the preview answers the whole report and persists nothing,
 * a green acceptance freezes report + record + event and a second decision for the same version is a 409,
 * each hard invariant names its own reason (unmerged PR, stale test SHA, a requested approval, missing test
 * evidence, missing subtasks), a rejection works at any moment and its rework links back to a new draft, and
 * a stale expectedReportId refuses to bind an old snapshot. The evidence dimension runs against real Git
 * worktrees and the fake hulane-control; the INV-3 HEAD is pinned to an injected workbench root.
 */

const FAKE_HULANE = new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url).pathname;

const GIT_AUTHOR = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function commitAll(root: string, message: string): string {
  git(root, ...GIT_AUTHOR, 'add', '-A');
  return git(root, ...GIT_AUTHOR, 'commit', '-q', '-m', message);
}

interface InvariantRow {
  id: string;
  pass: boolean;
  gating: boolean;
  reason: string | null;
}

interface AcceptanceRecord {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  version_sha256: string;
  decision: string;
  reason: string | null;
  report_id: string;
  actor: string;
  created_at: string;
}

interface Fixture {
  dir: string;
  database: WorkbenchDatabase;
  requirementId: string;
  versionId: string;
  versionNumber: number;
  versionSha256: string;
  /** The injected workbench root's HEAD — the sha every green test run pins and INV-3 compares against. */
  headSha(): string;
  moveWorkbenchHead(): string;
  /** Prepares every project's workspace and syncs the recorded head, so INV-4 has honest merged evidence. */
  prepareWorkspaces(): Promise<void>;
  /** Subtasks (queued) + execution work items (completed) for the version, one per project. */
  seedExecutionFacts(): void;
  seedTestRun(options?: { status?: 'succeeded' | 'failed'; sha?: string; suiteId?: string }): string;
  seedApproval(decision: string): void;
  call(method: 'GET' | 'POST', url: string, payload?: unknown): Promise<{
    status: number; json: <T = any>() => T; body: string;
  }>;
  dispose(): Promise<void>;
}

/** One fixture: three real repositories, one requirement with one version, one work item per repository. */
function fixture(prefix: string): Fixture {
  const temp = mkdtempSync(fixturePrefix(prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  // The injected workbench root INV-3 pins to: one real Git repository whose HEAD the tests control.
  const workbenchRoot = join(temp, 'workbench');
  mkdirSync(workbenchRoot, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', workbenchRoot], { cwd: temp });
  writeFileSync(join(workbenchRoot, 'pin.txt'), 'v1\n');
  commitAll(workbenchRoot, 'pin head');
  const app = buildApp({
    database,
    evidence: { command: [process.execPath, FAKE_HULANE], callTimeoutMs: 5_000 },
    acceptance: { workbenchRoot },
  });
  const req = database.requirements.create({
    requirementKey: 'REQ-961',
    content: {
      title: '需求级验收', background: '', goal: '', scope: '', priority: 'high', risk: '低', environment: '',
      acceptanceCriteria: [{ id: 'AC-1', text: '闭环可审计' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const version = database.requirements.versions(req.id).at(-1)!;
  const slugs = ['cmdb', 'automation', 'monitoring'];
  const projects = slugs.map((slug, index) => {
    const root = join(temp, slug);
    mkdirSync(root, { recursive: true });
    execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root], { cwd: temp });
    writeFileSync(join(root, '.gitignore'), '.hulane/\n');
    writeFileSync(join(root, 'README.md'), `# ${slug}\n`);
    commitAll(root, 'init');
    const registered = database.projects.create({ slug, name: slug.toUpperCase(), repoRoot: realpathSync(root) });
    const itemId = `c2c2c2c2-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    const now = new Date().toISOString();
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'draft', ?, ?)
    `).run(itemId, registered.id, version.id, `subtask-${slug}`, now, now);
    return { id: registered.id, slug, root: realpathSync(root), itemId, ticket: `REQ-96${index + 1}` };
  });
  const manager = new WorkspaceManager(database, {
    hulaneCommand: [process.execPath, FAKE_HULANE], callTimeoutMs: 5_000,
  });
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const response = await app.inject({
      method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    return { status: response.statusCode, json: <T = any>() => response.json() as T, body: response.body };
  };
  const headSha = () => git(workbenchRoot, 'rev-parse', 'HEAD');
  const fx: Fixture = {
    dir: temp, database, requirementId: req.id,
    versionId: version.id, versionNumber: version.version, versionSha256: version.content_sha256,
    headSha,
    moveWorkbenchHead: () => {
      writeFileSync(join(workbenchRoot, 'pin.txt'), `${randomUUID()}\n`);
      commitAll(workbenchRoot, 'move head');
      return headSha();
    },
    prepareWorkspaces: async () => {
      for (const project of projects) {
        // The worktree stays exactly where prepare recorded it: a merged ticket then decides pr_merged with
        // no head drift and no inconsistency annotation.
        await manager.prepare({
          projectId: project.id, workItemId: project.itemId, hulaneWorkItemId: project.ticket, actor: 'worker',
        });
      }
    },
    seedExecutionFacts: () => {
      const now = new Date().toISOString();
      const analysisId = randomUUID();
      database.connection.prepare(`
        INSERT INTO impact_analyses(id, requirement_id, requirement_version_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(analysisId, req.id, version.id, now, now);
      for (const project of projects) {
        const subtaskId = randomUUID();
        database.connection.prepare(`
          INSERT INTO requirement_subtasks(id, requirement_id, requirement_version_id, version_sha256,
            analysis_id, project_id, title, objective, status, execution_order, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)
        `).run(subtaskId, req.id, version.id, version.content_sha256, analysisId, project.id,
          `${project.slug} 子任务`, `完成 ${project.slug} 的验收条目`, now, now);
        database.connection.prepare(
          "UPDATE work_items SET status = 'completed' WHERE id = ?").run(project.itemId);
      }
    },
  seedTestRun: (options: { status?: 'succeeded' | 'failed'; sha?: string; suiteId?: string } = {}) => {
    const runs = database.testRuns;
    const run = runs.create({
      suiteId: options.suiteId ?? 'req-001-e2e',
      suiteVersion: 3,
      suite: { suiteId: 'req-001-e2e', cases: [
        { id: 'it-01', title: 'cmdb 用例', service: 'cmdb', timeoutMs: 10_000 },
        { id: 'it-02', title: 'automation 用例', service: 'automation', timeoutMs: 10_000 },
        { id: 'it-03', title: 'monitoring 用例', service: 'monitoring', timeoutMs: 10_000 },
      ] },
      suiteSha256: 'a'.repeat(64),
      codeCommitSha: options.sha ?? headSha(),
      transport: 'in-process',
      services: { cmdb: 2, automation: 2, monitoring: 2 },
    });
    const status = options.status ?? 'succeeded';
    runs.finish(run.id, {
      status,
      total: 3, passed: status === 'succeeded' ? 3 : 0, failed: status === 'succeeded' ? 0 : 3, skipped: 0,
    });
      for (const [index, project] of projects.entries()) {
        runs.appendCase(run.id, {
          caseId: `it-0${index + 1}`, service: project.slug,
          status: status === 'succeeded' ? 'passed' : 'failed',
          error: status === 'succeeded' ? null : `${project.slug} unavailable: 契约校验失败`,
        });
      }
      return run.id;
    },
    seedApproval: (decision: string) => {
      const now = new Date().toISOString();
      const definitionId = randomUUID();
      database.connection.prepare(`
        INSERT INTO workflow_definitions(id, name, version, schema_json, schema_sha256, created_at)
        VALUES (?, ?, 1, '{}', ?, ?)
      `).run(definitionId, `flow-${randomUUID().slice(0, 8)}`, 'a'.repeat(64), now);
      const runId = randomUUID();
      database.connection.prepare(`
        INSERT INTO workflow_runs(id, definition_id, work_item_id, status, created_at) VALUES (?, ?, ?, 'succeeded', ?)
      `).run(runId, definitionId, projects[0]!.itemId, now);
      database.connection.prepare(`
        INSERT INTO approvals(id, run_id, step_id, decision, actor, created_at) VALUES (?, ?, NULL, ?, 'engine', ?)
      `).run(randomUUID(), runId, decision, now);
    },
    call,
    dispose: async () => { await app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
  };
  return fx;
}

/** The green world: merged evidence, queued subtasks, completed work items, pinned green runs, no approvals. */
async function greenFixture(prefix: string): Promise<Fixture> {
  process.env.FAKE_HULANE_SEED = 'REQ-961:ready:1,REQ-962:ready:1,REQ-963:ready:1';
  process.env.FAKE_HULANE_STATUS_FIELDS = JSON.stringify({
    'REQ-961': { pr_number: 11, merged_sha: 'a'.repeat(40), status: 'done', pr_checks: 'passed' },
    'REQ-962': { pr_number: 12, merged_sha: 'b'.repeat(40), status: 'done', pr_checks: 'passed' },
    'REQ-963': { pr_number: 13, merged_sha: 'c'.repeat(40), status: 'done', pr_checks: 'passed' },
  });
  const f = fixture(prefix);
  await f.prepareWorkspaces();
  f.seedExecutionFacts();
  f.seedTestRun();
  return f;
}

/** The failing-evidence worlds vary the overlay per ticket; the helper reads it back out of the test's way. */
function setTicketFields(fields: Record<string, Record<string, unknown>>): void {
  process.env.FAKE_HULANE_STATUS_FIELDS = JSON.stringify(fields);
}

const cleanupEnv = (t: { after(hook: () => Promise<void>): void }) => {
  t.after(async () => {
    delete process.env.FAKE_HULANE_SEED;
    delete process.env.FAKE_HULANE_STATUS_FIELDS;
  });
};

test('a green acceptance freezes report, record and event; the preview persisted nothing', { timeout: 120_000 },
  async (t) => {
    cleanupEnv(t);
    const f = await greenFixture('wb-acc-green-');
    try {
      // The preview answers the full report but leaves the three acceptance tables untouched.
      const preview = await f.call('GET', `/api/requirements/${f.requirementId}/acceptance/preview`);
      assert.equal(preview.status, 200);
      const previewBody = preview.json<{ report: { invariants: InvariantRow[]; projects: Array<{
        project_slug: string; delivery_status: string; test_cases: Array<{ case_id: string; status: string }>;
      }>; version_sha256: string; acceptance_coverage: { total: number; covered: number } };
        report_sha256: string; facts_sha256: string }>();
      assert.ok(previewBody.report.invariants.every(entry => entry.pass),
        JSON.stringify(previewBody.report.invariants));
      assert.equal(previewBody.report.version_sha256, f.versionSha256);
      assert.deepEqual(previewBody.report.projects.map(project => project.delivery_status),
        ['pr_merged', 'pr_merged', 'pr_merged']);
      assert.deepEqual(previewBody.report.projects.map(project => project.test_cases.map(entry => entry.status)),
        [['passed'], ['passed'], ['passed']]);
      const counts = f.database.connection.prepare(`
        SELECT (SELECT COUNT(*) FROM requirement_acceptance_records) AS records,
               (SELECT COUNT(*) FROM requirement_acceptance_reports) AS reports,
               (SELECT COUNT(*) FROM requirement_acceptance_events) AS events
      `).get() as { records: number; reports: number; events: number };
      assert.deepEqual(counts, { records: 0, reports: 0, events: 0 });

      // The decision on the facts the preview showed: 201 with record, report and event.
      const accepted = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/accept`, {
        version: f.versionNumber, actor: 'reviewer', expectedReportId: previewBody.facts_sha256,
      });
      assert.equal(accepted.status, 201);
      const answer = accepted.json<{ record: AcceptanceRecord; report: { report_sha256: string;
        report: { projects: unknown[] }; version_sha256: string }; event: { action: string } }>();
      assert.equal(answer.record.decision, 'accepted');
      assert.equal(answer.record.version_sha256, f.versionSha256);
      assert.match(answer.record.report_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      assert.equal(answer.report.version_sha256, f.versionSha256);
      assert.equal(answer.event.action, 'accepted');

      // A second decision for the same version is a conflict either way — the record stands.
      const second = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/accept`, {
        version: f.versionNumber, actor: 'reviewer',
      });
      assert.equal(second.status, 409);
      const rejectedAgain = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/reject`, {
        version: f.versionNumber, actor: 'reviewer', reason: '不存在第二次',
      });
      assert.equal(rejectedAgain.status, 409);
      const overview = await f.call('GET', `/api/requirements/${f.requirementId}/acceptance`);
      assert.equal(overview.status, 200);
      const overviewBody = overview.json<{ records: AcceptanceRecord[]; reports: Array<{ id: string }>;
        events: Array<{ action: string }> }>();
      assert.equal(overviewBody.records.length, 1);
      assert.equal(overviewBody.records[0]!.decision, 'accepted');
      assert.equal(overviewBody.reports.length, 1);
      assert.deepEqual(overviewBody.events.map(entry => entry.action), ['accepted']);

      // The frozen snapshot the id names is the snapshot the decision froze.
      const stored = await f.call('GET',
        `/api/requirements/${f.requirementId}/acceptance/reports/${overviewBody.reports[0]!.id}`);
      assert.equal(stored.status, 200);
      const storedBody = stored.json<{ report: { report_sha256: string } }>();
      assert.equal(storedBody.report.report_sha256, answer.report.report_sha256);
    } finally { await f.dispose(); }
  });

test('each blocked invariant answers 409 with its own reason and nothing lands', { timeout: 240_000 },
  async (t) => {
    cleanupEnv(t);
    // The four failures ride one fixture each: the shared green world minus exactly one fact.
    const scenarios: Array<{ name: string; seed: string; fields: Record<string, Record<string, unknown>>;
      mutate(fx: Fixture): void; expect(reason: string): void }> = [
      {
        name: 'pr_opened blocks (INV-4)',
        seed: 'REQ-961:ready:1,REQ-962:ready:1,REQ-963:ready:1',
        fields: {
          'REQ-961': { pr_number: 11, merged_sha: 'a'.repeat(40), status: 'done', pr_checks: 'passed' },
          'REQ-962': { pr_number: 12, pr_checks: 'passed' },
          'REQ-963': { pr_number: 13, merged_sha: 'c'.repeat(40), status: 'done', pr_checks: 'passed' },
        },
        mutate: () => {},
        expect: reason => { assert.match(reason, /automation/); assert.match(reason, /pr_opened/); },
      },
      {
        name: 'a stale test SHA blocks (INV-3)',
        seed: 'REQ-961:ready:1,REQ-962:ready:1,REQ-963:ready:1',
        fields: {
          'REQ-961': { pr_number: 11, merged_sha: 'a'.repeat(40), status: 'done', pr_checks: 'passed' },
          'REQ-962': { pr_number: 12, merged_sha: 'b'.repeat(40), status: 'done', pr_checks: 'passed' },
          'REQ-963': { pr_number: 13, merged_sha: 'c'.repeat(40), status: 'done', pr_checks: 'passed' },
        },
        mutate: fx => { fx.moveWorkbenchHead(); },
        expect: reason => { assert.match(reason, /过期|HEAD/); },
      },
      {
        name: 'a requested approval blocks (INV-2)',
        seed: 'REQ-961:ready:1,REQ-962:ready:1,REQ-963:ready:1',
        fields: {
          'REQ-961': { pr_number: 11, merged_sha: 'a'.repeat(40), status: 'done', pr_checks: 'passed' },
          'REQ-962': { pr_number: 12, merged_sha: 'b'.repeat(40), status: 'done', pr_checks: 'passed' },
          'REQ-963': { pr_number: 13, merged_sha: 'c'.repeat(40), status: 'done', pr_checks: 'passed' },
        },
        mutate: fx => fx.seedApproval('requested'),
        expect: reason => { assert.match(reason, /审批/); assert.match(reason, /requested/); },
      },
      {
        name: 'missing finished test evidence blocks (INV-3)',
        seed: 'REQ-961:ready:1,REQ-962:ready:1,REQ-963:ready:1',
        fields: {
          'REQ-961': { pr_number: 11, merged_sha: 'a'.repeat(40), status: 'done', pr_checks: 'passed' },
          'REQ-962': { pr_number: 12, merged_sha: 'b'.repeat(40), status: 'done', pr_checks: 'passed' },
          'REQ-963': { pr_number: 13, merged_sha: 'c'.repeat(40), status: 'done', pr_checks: 'passed' },
        },
        mutate: fx => fx.seedTestRun({ status: 'failed' }),
        expect: reason => { assert.match(reason, /req-001-e2e/); assert.match(reason, /failed/); },
      },
    ];
    for (const scenario of scenarios) {
      process.env.FAKE_HULANE_SEED = scenario.seed;
      setTicketFields(scenario.fields);
      const f = fixture(`wb-acc-block-${scenarios.indexOf(scenario)}-`);
      try {
        await f.prepareWorkspaces();
        f.seedExecutionFacts();
        f.seedTestRun();
        scenario.mutate(f);
        const blocked = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/accept`, {
          version: f.versionNumber, actor: 'reviewer',
        });
        assert.equal(blocked.status, 409, `${scenario.name}: ${blocked.body}`);
        const body = blocked.json<{ error: string; invariants: InvariantRow[] }>();
        assert.equal(body.error, '验收硬性不变量未满足');
        const failed = body.invariants.filter(entry => !entry.pass && entry.gating);
        assert.equal(failed.length, 1, `${scenario.name}: ${JSON.stringify(body.invariants)}`);
        scenario.expect(failed[0]!.reason ?? '');
        const counts = f.database.connection.prepare(
          'SELECT COUNT(*) AS n FROM requirement_acceptance_records').get() as { n: number };
        assert.equal(counts.n, 0, `${scenario.name}: a blocked acceptance must not land`);
      } finally { await f.dispose(); }
    }
    // Missing evidence entirely: no test run at all is its own 409 (证据缺失).
    process.env.FAKE_HULANE_SEED = 'REQ-961:ready:1,REQ-962:ready:1,REQ-963:ready:1';
    setTicketFields({
      'REQ-961': { pr_number: 11, merged_sha: 'a'.repeat(40), status: 'done', pr_checks: 'passed' },
      'REQ-962': { pr_number: 12, merged_sha: 'b'.repeat(40), status: 'done', pr_checks: 'passed' },
      'REQ-963': { pr_number: 13, merged_sha: 'c'.repeat(40), status: 'done', pr_checks: 'passed' },
    });
    const f = fixture('wb-acc-noruns-');
    try {
      await f.prepareWorkspaces();
      f.seedExecutionFacts();
      const blocked = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/accept`, {
        version: f.versionNumber, actor: 'reviewer',
      });
      assert.equal(blocked.status, 409);
      const body = blocked.json<{ invariants: InvariantRow[] }>();
      const inv3 = body.invariants.find(entry => entry.id === 'INV-3')!;
      assert.equal(inv3.pass, false);
      assert.match(inv3.reason ?? '', /证据缺失|没有任何集成测试运行/);
    } finally { await f.dispose(); }
    // Zero subtasks is the INV-1 blocker (缺必要子任务).
    const noSubtasks = fixture('wb-acc-nosub-');
    try {
      await noSubtasks.prepareWorkspaces();
      noSubtasks.seedTestRun();
      const blocked = await noSubtasks.call(
        'POST', `/api/requirements/${noSubtasks.requirementId}/acceptance/accept`,
        { version: noSubtasks.versionNumber, actor: 'reviewer' });
      assert.equal(blocked.status, 409);
      const body = blocked.json<{ invariants: InvariantRow[] }>();
      const inv1 = body.invariants.find(entry => entry.id === 'INV-1')!;
      assert.equal(inv1.pass, false);
      assert.match(inv1.reason ?? '', /子任务/);
    } finally { await noSubtasks.dispose(); }
  });

test('a rejection works at any moment and its rework links the rejected snapshot to a new draft', { timeout: 120_000 },
  async (t) => {
    cleanupEnv(t);
    const f = await greenFixture('wb-acc-rework-');
    try {
      // Rejected while everything is green: the refusal never needed the invariants.
      const rejected = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/reject`, {
        version: f.versionNumber, actor: 'reviewer', reason: '验收条目覆盖不全，返工后再来',
      });
      assert.equal(rejected.status, 201);
      const record = rejected.json<{ record: AcceptanceRecord; event: { action: string; detail: { reason: string } } }>();
      assert.equal(record.record.decision, 'rejected');
      assert.equal(record.record.reason, '验收条目覆盖不全，返工后再来');
      assert.equal(record.event.detail.reason, '验收条目覆盖不全，返工后再来');

      // The rework needs a new draft version first: restore V1 as V2 through the requirements path.
      const current = f.database.requirements.find(f.requirementId)!;
      f.database.requirements.restore(f.requirementId, f.versionNumber, current.revision,
        'owner', '复制 V1 为新草稿');
      const restored = f.database.requirements.find(f.requirementId)!;
      assert.equal(restored.current_version, 2);

      // The rework link records both audit events, binding the rejected snapshot to the new version.
      const wrongTarget = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/rework-link`, {
        version: f.versionNumber, newVersion: f.versionNumber, actor: 'owner',
      });
      assert.equal(wrongTarget.status, 409);
      const linked = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/rework-link`, {
        version: f.versionNumber, newVersion: restored.current_version, actor: 'owner',
      });
      assert.equal(linked.status, 201);
      const events = linked.json<{ events: Array<{ action: string; detail: Record<string, unknown> }> }>();
      assert.deepEqual(events.events.map(entry => entry.action), ['rework_requested', 'rework_linked']);
      assert.equal(events.events[1]!.detail.version_sha256, f.versionSha256);
      assert.equal(typeof events.events[1]!.detail.new_version_id, 'string');
      const overview = await f.call('GET', `/api/requirements/${f.requirementId}/acceptance`);
      const trail = overview.json<{ events: Array<{ action: string }> }>();
      assert.deepEqual(trail.events.map(entry => entry.action),
        ['rejected', 'rework_requested', 'rework_linked']);
    } finally { await f.dispose(); }
  });

test('a stale expectedReportId refuses to bind the old snapshot, and the errors map 400/404', { timeout: 120_000 },
  async (t) => {
    cleanupEnv(t);
    const f = await greenFixture('wb-acc-stale-');
    try {
      const preview = await f.call('GET', `/api/requirements/${f.requirementId}/acceptance/preview`);
      const seen = preview.json<{ report_sha256: string; facts_sha256: string }>();
      // The world moves after the preview: a requested approval appears (any frozen fact changing works).
      f.seedApproval('requested');
      const stale = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/accept`, {
        version: f.versionNumber, actor: 'reviewer', expectedReportId: seen.facts_sha256,
      });
      assert.equal(stale.status, 409);
      assert.match(stale.json<{ error: string }>().error, /报告已过期/);
      const counts = f.database.connection.prepare(
        'SELECT COUNT(*) AS n FROM requirement_acceptance_records').get() as { n: number };
      assert.equal(counts.n, 0);

      // The bad-request and unknown-resource words.
      const badId = await f.call('GET', '/api/requirements/not-a-uuid/acceptance');
      assert.equal(badId.status, 400);
      const unknown = await f.call('GET', `/api/requirements/${randomUUID()}/acceptance`);
      assert.equal(unknown.status, 404);
      const missingReason = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/reject`, {
        version: f.versionNumber, actor: 'reviewer',
      });
      assert.equal(missingReason.status, 400);
      const badVersion = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/accept`, {
        version: 0, actor: 'reviewer',
      });
      assert.equal(badVersion.status, 400);
      const badActor = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/accept`, {
        version: f.versionNumber, actor: '   ',
      });
      assert.equal(badActor.status, 400);
      const unknownVersion = await f.call('POST', `/api/requirements/${f.requirementId}/acceptance/accept`, {
        version: 99, actor: 'reviewer',
      });
      assert.equal(unknownVersion.status, 404);
      const unknownReport = await f.call('GET',
        `/api/requirements/${f.requirementId}/acceptance/reports/${randomUUID()}`);
      assert.equal(unknownReport.status, 404);
    } finally { await f.dispose(); }
  });
