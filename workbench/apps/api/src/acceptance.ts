import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  AcceptanceConflictError, AcceptanceInvariantsError, AcceptanceNotFoundError, AcceptanceStateError,
  canonicalJson,
} from '@hulane/workbench-database';
import type {
  AcceptanceDecisionRecord, AcceptanceEventRecord, AcceptanceInvariantResult, AcceptanceReportMeta,
  AcceptanceReportRecord, WorkbenchDatabase, RequirementVersion,
} from '@hulane/workbench-database';
import { workbenchHeadSha } from './integration-tests/runner.js';
import { EvidenceService, type EvidenceInconsistency, type EvidenceWorkItemRow } from './evidence.js';

/**
 * The requirement-level acceptance domain (WB-024): the aggregate JSON report, the hard invariants and the
 * rework entry. Two phases keep the red line of WB-020 intact — the slow reads (per-workspace Git evidence
 * and the PR facts through the shared read-only `EvidenceService`, the workbench HEAD through the safe Git
 * seam) happen outside any transaction and freeze their facts; the decision then re-verifies every
 * library-level invariant inside its BEGIN IMMEDIATE transaction (INV-1/INV-2/INV-3's suite table re-read;
 * INV-3's HEAD and INV-4's evidence stay frozen from the collection phase), so the snapshot a reviewer saw is
 * the snapshot the server re-proves at write time. A preview never persists; a decision freezes the report as
 * an immutable snapshot and lands exactly one terminal record per version (a second one is a 409, never an
 * overwrite). Nothing here merges, pushes, or writes an audit line anywhere but its own three tables, and the
 * requirements state machine is untouched (D4) — rework only links a rejected version to the draft the
 * requirements restore path already created.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AcceptanceOptions {
  /** The Git root the INV-3 check pins the code version against; tests inject a fixed root. */
  workbenchRoot?: string;
}

/** Resolves the workbench checkout root once, from this file's location, without touching the environment. */
function defaultWorkbenchRoot(): string {
  return resolve(dirname(fileURLToPath(new URL(import.meta.url))), '../../..');
}

/** The five invariants: INV-1…INV-4 gate the decision, INV-5 is the report-only environment rollup (Gate A). */
const INVARIANT_NAMES: ReadonlyArray<{ id: string; name: string; gating: boolean }> = [
  { id: 'INV-1', name: '必要子任务全部排队且执行工作项已完成', gating: true },
  { id: 'INV-2', name: '关联运行无未决/被拒/被撤销审批', gating: true },
  { id: 'INV-3', name: '每套件最新已结束集成测试运行通过且代码版本一致', gating: true },
  { id: 'INV-4', name: '交付状态全部已合并且无证据不一致', gating: true },
  { id: 'INV-5', name: '环境汇总仅报告呈现', gating: false },
];

const verdict = (id: string, pass: boolean, reason: string | null): AcceptanceInvariantResult => {
  const meta = INVARIANT_NAMES.find(entry => entry.id === id)!;
  return { id: meta.id, name: meta.name, pass, gating: meta.gating, reason };
};

/** One suite's latest finished run, or none — the table INV-3 walks. */
interface SuiteFact {
  suite_id: string;
  run_id: string | null;
  status: string | null;
  code_commit_sha: string | null;
  started_at: string | null;
}

/** One approval row on the version's runs, whatever gate it guards (D3: no kind filter). */
interface ApprovalFact {
  id: string;
  run_id: string;
  decision: string;
  actor: string;
  created_at: string;
}

export interface AcceptanceCaseRow {
  run_id: string;
  suite_id: string;
  case_id: string;
  service: string;
  status: string;
  error: string | null;
  duration_ms: number | null;
}

export interface AcceptanceReportJson {
  kind: 'requirement_acceptance_report';
  requirement_id: string;
  requirement_key: string;
  title: string;
  requirement_version_id: string;
  version: number;
  version_sha256: string;
  collected_at: string;
  head_sha256: string | null;
  acceptance_coverage: { total: number; covered: number; uncovered: string[] };
  subtasks: Array<{ id: string; project_slug: string; project_name: string; title: string; status: string }>;
  projects: Array<{
    project_id: string;
    project_slug: string;
    project_name: string;
    delivery_status: string;
    ci_failed: boolean;
    inconsistencies: EvidenceInconsistency[];
    work_items: EvidenceWorkItemRow[];
    test_cases: AcceptanceCaseRow[];
  }>;
  suites: SuiteFact[];
  approvals: ApprovalFact[];
  environments: Array<{ suite_id: string; environment_id: string | null; services: Record<string, unknown> }>;
  invariants: AcceptanceInvariantResult[];
}

/** The preview answer: the whole report a decision would freeze, built fresh, persisted nowhere. */
export interface AcceptancePreview {
  collected_at: string;
  report: AcceptanceReportJson;
  /** The sha256 of the canonical report bytes — the snapshot hash the store re-verifies. */
  report_sha256: string;
  /**
   * The sha256 over the report's facts with every collection timestamp stripped. This is the id a decision
   * binds to (`expectedReportId`): facts are re-collected at decision time, so a *byte* hash could never
   * match, while any fact change — a new approval, a moved run, a different delivery — does.
   */
  facts_sha256: string;
}

/** One terminal decision's whole answer: the record, its frozen snapshot and the audit event. */
export interface AcceptanceDecisionAnswer {
  record: AcceptanceDecisionRecord;
  report: AcceptanceReportRecord;
  event: AcceptanceEventRecord;
}

export class AcceptanceService {
  constructor(
    private readonly database: () => WorkbenchDatabase,
    private readonly evidence: EvidenceService,
    private readonly options: AcceptanceOptions = {},
  ) {}

  /** The acceptance overview: every terminal decision, every snapshot's metadata, the whole event trail. */
  overview(requirementId: string): {
    records: AcceptanceDecisionRecord[]; reports: AcceptanceReportMeta[]; events: AcceptanceEventRecord[];
  } {
    const records = this.database().acceptance.listDecisions(requirementId);
    const events = records.flatMap(record => this.database().acceptance.listEvents(record.id));
    return { records, reports: this.database().acceptance.listReports(requirementId), events };
  }

  /** One frozen snapshot with its parsed body — the history drill-down and the JSON export both read this. */
  report(requirementId: string, reportId: string): AcceptanceReportRecord {
    if (!UUID.test(reportId)) throw new AcceptanceNotFoundError('Report not found');
    const row = this.database().acceptance.getReport(reportId);
    if (row === null || row.requirement_id !== requirementId) {
      throw new AcceptanceNotFoundError('Report not found');
    }
    return row;
  }

  async buildPreview(requirementId: string, versionNumber?: number): Promise<AcceptancePreview> {
    const { report } = await this.collect(requirementId, versionNumber);
    return {
      collected_at: report.collected_at,
      report,
      report_sha256: reportSha256Of(report),
      facts_sha256: factsSha256Of(report),
    };
  }

  /**
   * One terminal decision: collect (slow, outside any transaction), verify the caller's expectation about
   * which snapshot this decides on, then let the repository re-verify the invariants inside its BEGIN
   * IMMEDIATE transaction and land report + record + event together — or nothing at all.
   */
  async decide(input: {
    requirementId: string;
    versionNumber: number;
    decision: 'accepted' | 'rejected';
    reason: string | null;
    actor: string;
    expectedReportSha256?: string;
  }): Promise<AcceptanceDecisionAnswer> {
    const { report, evidenceRows } = await this.collect(input.requirementId, input.versionNumber);
    const factsSha256 = factsSha256Of(report);
    // 防绑旧报告: the caller decides on the facts they saw; a changed workbench decides on nothing. The
    // digest ignores collection timestamps (they move on every collect) and pins everything else.
    if (input.expectedReportSha256 !== undefined && input.expectedReportSha256 !== factsSha256) {
      throw new AcceptanceStateError('报告已过期：决策时的事实快照与预览不一致，请刷新后重试');
    }
    const answer = this.database().acceptance.createDecision({
      requirementId: input.requirementId,
      versionNumber: input.versionNumber,
      decision: input.decision,
      reason: input.reason,
      actor: input.actor,
      report: report as unknown as Record<string, unknown>,
      invariants: report.invariants,
      // Inside the transaction: the library facts re-read; the HEAD and evidence stay frozen from above.
      evaluate: () => this.evaluate(report.requirement_version_id, report.head_sha256, evidenceRows),
    });
    return { record: answer.record, report: answer.report, event: answer.event };
  }

  /** Links a rejected version to the draft the requirements restore path created; two audit events land. */
  linkRework(input: {
    requirementId: string; versionNumber: number; newVersionNumber: number; actor: string;
  }): { requested: AcceptanceEventRecord; linked: AcceptanceEventRecord } {
    return this.database().acceptance.linkRework(input);
  }

  /**
   * The collection phase: requirement/version lookup, the evidence rows through the shared pool, the
   * workbench HEAD, and the frozen report. Every invariant is evaluated once here for the preview; the
   * decision path re-evaluates inside the transaction with the same frozen facts and fresh library reads.
   */
  private async collect(requirementId: string, versionNumber?: number): Promise<{
    report: AcceptanceReportJson; evidenceRows: EvidenceWorkItemRow[];
  }> {
    const database = this.database();
    const requirement = database.requirements.find(requirementId);
    if (requirement === null) throw new AcceptanceNotFoundError('Requirement not found');
    const resolvedVersion = versionNumber ?? requirement.current_version;
    if (!Number.isSafeInteger(resolvedVersion) || resolvedVersion < 1) {
      throw new AcceptanceNotFoundError('Requirement version not found');
    }
    const version: RequirementVersion | null = database.requirements.version(requirementId, resolvedVersion);
    if (version === null) throw new AcceptanceNotFoundError('Requirement version not found');

    const headSha256 = await workbenchHeadSha(this.workbenchRoot());
    const evidenceRows = await Promise.all(
      this.evidence.workItemsOfRequirement(requirementId, null)
        .map(workItemId => this.evidence.collect(workItemId)));

    const subtaskRows = database.subtasks.ofVersion(version.id);
    const coverageIds = new Set(subtaskRows.flatMap(row => row.acceptance));
    const criteria = version.content.acceptanceCriteria;
    const uncovered = criteria.map(entry => entry.id).filter(id => !coverageIds.has(id));

    const report: AcceptanceReportJson = {
      kind: 'requirement_acceptance_report',
      requirement_id: requirementId,
      requirement_key: requirement.requirement_key,
      title: version.content.title,
      requirement_version_id: version.id,
      version: version.version,
      version_sha256: version.content_sha256,
      collected_at: new Date().toISOString(),
      head_sha256: headSha256,
      acceptance_coverage: { total: criteria.length, covered: criteria.length - uncovered.length, uncovered },
      subtasks: subtaskRows.map(row => ({
        id: row.id, project_slug: row.project_slug, project_name: row.project_name,
        title: row.title, status: row.status,
      })),
      projects: [],
      suites: this.readSuites(),
      approvals: this.readApprovals(version.id),
      environments: database.testRuns.list(200).map(run => ({
        suite_id: run.suite_id, environment_id: run.environment_id, services: run.services,
      })),
      invariants: [],
    };

    // Per-project blocks: every evidence row stays inside its own project; a project merges only when all
    // its work items did. The test cases ride the same service name (the project slug) from each suite's
    // latest finished run.
    const latestFinished = this.latestFinishedRuns();
    const projectMap = new Map<string, AcceptanceReportJson['projects'][number]>();
    for (const row of evidenceRows) {
      let block = projectMap.get(row.project_id);
      if (block === undefined) {
        block = {
          project_id: row.project_id, project_slug: row.project_slug, project_name: row.project_name,
          delivery_status: 'pr_merged', ci_failed: false, inconsistencies: [],
          work_items: [], test_cases: [],
        };
        projectMap.set(row.project_id, block);
      }
      block.work_items.push(row);
      if (row.delivery_status !== 'pr_merged') block.delivery_status = row.delivery_status;
      if (row.ci_failed) block.ci_failed = true;
      block.inconsistencies.push(...row.inconsistencies);
      block.test_cases.push(...this.casesOfProject(row.project_slug, latestFinished));
    }
    report.projects = [...projectMap.values()];
    report.invariants = this.evaluate(version.id, headSha256, evidenceRows);
    return { report, evidenceRows };
  }

  private workbenchRoot(): string {
    return this.options.workbenchRoot ?? defaultWorkbenchRoot();
  }

  /** The per-suite latest finished run, keyed for the per-project case drill-down. */
  private latestFinishedRuns(): Map<string, SuiteFact> {
    const latest = new Map<string, SuiteFact>();
    for (const suite of this.readSuites()) {
      if (suite.run_id !== null) latest.set(suite.suite_id, suite);
    }
    return latest;
  }

  /** The suite table INV-3 walks: every suite any test run ever named, with its latest finished run or none. */
  private readSuites(): SuiteFact[] {
    return this.database().connection.prepare(`
      SELECT t.suite_id, f.run_id, f.status, f.code_commit_sha, f.started_at
      FROM (SELECT DISTINCT suite_id FROM test_runs) t
      LEFT JOIN (
        SELECT suite_id, id AS run_id, status, code_commit_sha, started_at
        FROM test_runs
        WHERE status != 'running'
          AND NOT EXISTS (
            SELECT 1 FROM test_runs newer
            WHERE newer.suite_id = test_runs.suite_id AND newer.status != 'running'
              AND (newer.started_at, newer.id) > (test_runs.started_at, test_runs.id)
          )
      ) f ON f.suite_id = t.suite_id
      ORDER BY t.suite_id
    `).all() as SuiteFact[];
  }

  /** The approvals on the version's runs' rows, whatever gate kind they carry (D3: no kind filter). */
  private readApprovals(versionId: string): ApprovalFact[] {
    return this.database().connection.prepare(`
      SELECT a.id, a.run_id, a.decision, a.actor, a.created_at
      FROM approvals a
      WHERE a.run_id IN (
        SELECT r.id FROM workflow_runs r
        JOIN work_items w ON w.id = r.work_item_id
        WHERE w.requirement_version_id = ?
      )
      ORDER BY a.created_at ASC
    `).all(versionId) as ApprovalFact[];
  }

  /**
   * The five invariants. INV-1/INV-2/INV-3's suite table re-read their library facts on every call (the
   * decision transaction calls this with them fresh); INV-3's HEAD and INV-4's evidence rows arrive frozen
   * from the collection phase. Pure reads and pure computation — no Git, no MCP.
   */
  private evaluate(
    versionId: string, headSha256: string | null, evidenceRows: readonly EvidenceWorkItemRow[],
  ): AcceptanceInvariantResult[] {
    const database = this.database();
    const subtasks = database.connection.prepare(
      'SELECT id, status FROM requirement_subtasks WHERE requirement_version_id = ? ORDER BY execution_order')
      .all(versionId) as Array<{ id: string; status: string }>;
    const workItems = database.connection.prepare(
      'SELECT id, status FROM work_items WHERE requirement_version_id = ? ORDER BY created_at')
      .all(versionId) as Array<{ id: string; status: string }>;
    const approvals = this.readApprovals(versionId);
    const suites = this.readSuites();

    // INV-1: every subtask of this version queued, every execution work item of it completed. A version
    // without subtasks is missing its necessary decomposition; subtasks that were never dispatched have no
    // execution work items at all. All three fail closed.
    const unqueued = subtasks.filter(row => row.status !== 'queued');
    const unfinished = workItems.filter(row => row.status !== 'completed');
    const inv1 = subtasks.length === 0
      ? verdict('INV-1', false, '该版本没有任何已拆分子任务（缺必要子任务），不能验收')
      : unqueued.length > 0
        ? verdict('INV-1', false, `有 ${unqueued.length} 个子任务未排队（状态：${
          [...new Set(unqueued.map(row => row.status))].join('、')}）`)
        : workItems.length === 0
          ? verdict('INV-1', false, '子任务尚未派生出执行工作项，无执行证据')
          : unfinished.length === 0
            ? verdict('INV-1', true, null)
            : verdict('INV-1', false, `有 ${unfinished.length} 个执行工作项未完成（状态：${
              [...new Set(unfinished.map(row => row.status))].join('、')}）`);

    // INV-2: the related runs' approvals must hold no requested / rejected / revoked row, whatever gate kind (D3).
    const blocking = approvals.filter(row => ['requested', 'rejected', 'revoked'].includes(row.decision));
    const inv2 = blocking.length === 0
      ? verdict('INV-2', true, null)
      : verdict('INV-2', false, `存在 ${blocking.length} 条未决/被拒/被撤销审批（decision：${
        [...new Set(blocking.map(row => row.decision))].join('、')}）`);

    // INV-3: every suite's latest finished run succeeded and pins exactly the decision-time HEAD; a suite
    // without any finished run is missing evidence, and an unreadable HEAD fails closed.
    const inv3 = (() => {
      if (suites.length === 0) return verdict('INV-3', false, '没有任何集成测试运行（证据缺失）');
      if (headSha256 === null) return verdict('INV-3', false, '工作台代码 HEAD 不可读，无法核对运行版本');
      for (const suite of suites) {
        if (suite.run_id === null || suite.status === null) {
          return verdict('INV-3', false, `套件 ${suite.suite_id} 没有任何已结束的测试运行（证据缺失）`);
        }
        if (suite.status !== 'succeeded') {
          return verdict('INV-3', false, `套件 ${suite.suite_id} 最新已结束运行状态为 ${suite.status}`);
        }
        if (suite.code_commit_sha !== headSha256) {
          return verdict('INV-3', false, `套件 ${suite.suite_id} 最新通过运行的代码版本已过期（run ${
            suite.code_commit_sha?.slice(0, 10)} ≠ 当前 HEAD ${headSha256.slice(0, 10)}）`);
        }
      }
      return verdict('INV-3', true, null);
    })();

    // INV-4: every delivery merged, no failed CI, no evidence inconsistency, no unknown PR channel.
    const inv4 = (() => {
      if (evidenceRows.length === 0) return verdict('INV-4', false, '没有任何交付证据（无执行工作项）');
      const problems: string[] = [];
      for (const row of evidenceRows) {
        const parts: string[] = [];
        if (row.delivery_status !== 'pr_merged') parts.push(`交付状态 ${row.delivery_status}`);
        if (row.ci_failed) parts.push('CI 失败');
        if (row.inconsistencies.length > 0) parts.push('存在证据不一致');
        if (row.pr.channel === 'unknown') parts.push('PR 状态未知');
        if (parts.length > 0) problems.push(`${row.project_slug}：${parts.join('、')}`);
      }
      return problems.length === 0
        ? verdict('INV-4', true, null)
        : verdict('INV-4', false, problems.join('；'));
    })();

    const inv5 = verdict('INV-5', true, '环境汇总仅报告呈现，不作为硬性门槛');
    return [inv1, inv2, inv3, inv4, inv5];
  }

  /** The per-case rows of each suite's latest finished run, kept to one project's service name. */
  private casesOfProject(projectSlug: string, latestFinished: Map<string, SuiteFact>): AcceptanceCaseRow[] {
    const cases: AcceptanceCaseRow[] = [];
    for (const [suiteId, latest] of latestFinished) {
      if (latest.run_id === null) continue;
      for (const entry of this.database().testRuns.listCases(latest.run_id)) {
        if (entry.service !== projectSlug) continue;
        cases.push({
          run_id: entry.run_id, suite_id: suiteId, case_id: entry.case_id, service: entry.service,
          status: entry.status, error: entry.error, duration_ms: entry.duration_ms,
        });
      }
    }
    return cases;
  }
}

function reportSha256Of(report: AcceptanceReportJson): string {
  return createHash('sha256').update(canonicalJson(report as unknown as Record<string, unknown>)).digest('hex');
}

/** Strips the collection timestamps (the only values that move between two collects of unchanged facts). */
function stripVolatile(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(entry => stripVolatile(entry));
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(source)
        .filter(([key]) => key !== 'collected_at' && key !== 'fresh_at')
        .map(([key, entry]) => [key, stripVolatile(entry)]));
  }
  return value;
}

function factsSha256Of(report: AcceptanceReportJson): string {
  return createHash('sha256')
    .update(canonicalJson(stripVolatile(report) as Record<string, unknown>))
    .digest('hex');
}

/** Maps the domain errors to the house status codes without leaking SQLite messages or local paths. */
function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof AcceptanceInvariantsError) {
    return reply.code(409).send({ error: '验收硬性不变量未满足', invariants: error.invariants });
  }
  if (error instanceof AcceptanceConflictError) {
    return reply.code(409).send({ error: '该需求版本已有终局验收决策' });
  }
  if (error instanceof AcceptanceStateError) {
    return reply.code(409).send({ error: error.message });
  }
  if (error instanceof AcceptanceNotFoundError) {
    return reply.code(404).send({ error: error.message });
  }
  throw error;
}

interface AcceptanceBody {
  version?: unknown;
  actor?: unknown;
  reason?: unknown;
  expectedReportId?: unknown;
  newVersion?: unknown;
}

const bodyOf = (value: unknown): AcceptanceBody =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as AcceptanceBody : {};

const validActor = (actor: unknown): actor is string =>
  typeof actor === 'string' && actor.trim().length >= 1 && actor.trim().length <= 100;

const validVersion = (version: unknown): version is number =>
  Number.isSafeInteger(version) && (version as number) >= 1;

const validReason = (reason: unknown): reason is string =>
  typeof reason === 'string' && reason.trim().length >= 1 && reason.trim().length <= 2000;

/**
 * The acceptance routes of WB-024, mounted right below the evidence routes whose read-only pool they reuse.
 * Errors follow the house mapping: a malformed identifier or body is 400, an unknown one 404, a failed
 * invariant or an existing decision 409 with the per-invariant reasons. No credentials ever appear.
 */
export function registerAcceptanceRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase, acceptance: AcceptanceService,
): void {
  // The overview: terminal decisions, snapshot metadata and the audit trail, in one read.
  app.get<{ Params: { requirementId: string } }>('/api/requirements/:requirementId/acceptance',
    async (request, reply) => {
      const requirementId = request.params.requirementId;
      if (!UUID.test(requirementId)) return reply.code(400).send({ error: 'Invalid requirement ID' });
      if (database().requirements.find(requirementId) === null) {
        return reply.code(404).send({ error: 'Requirement not found' });
      }
      return acceptance.overview(requirementId);
    });

  // The preview: built fresh from the live facts, persisted nowhere.
  app.get<{ Params: { requirementId: string }; Querystring: { version?: string } }>(
    '/api/requirements/:requirementId/acceptance/preview', async (request, reply) => {
      const requirementId = request.params.requirementId;
      if (!UUID.test(requirementId)) return reply.code(400).send({ error: 'Invalid requirement ID' });
      const query = request.query as { version?: string };
      let version: number | undefined;
      if (query.version !== undefined) {
        version = Number(query.version);
        if (!validVersion(version)) return reply.code(400).send({ error: 'Invalid requirement version' });
      }
      try {
        return await acceptance.buildPreview(requirementId, version);
      } catch (error) {
        return failure(reply, error);
      }
    });

  // One frozen snapshot by id: the history drill-down.
  app.get<{ Params: { requirementId: string; reportId: string } }>(
    '/api/requirements/:requirementId/acceptance/reports/:reportId', async (request, reply) => {
      const { requirementId, reportId } = request.params;
      if (!UUID.test(requirementId)) return reply.code(400).send({ error: 'Invalid requirement ID' });
      if (!UUID.test(reportId)) return reply.code(400).send({ error: 'Invalid report ID' });
      try {
        return { report: acceptance.report(requirementId, reportId) };
      } catch (error) {
        return failure(reply, error);
      }
    });

  /** Shared body validation for accept/reject; answers the 400 itself and tells the caller to stop. */
  const readDecisionBody = (body: AcceptanceBody, reply: FastifyReply, withReason: boolean): {
    versionNumber: number; actor: string; reason: string | null; expectedReportSha256?: string;
  } | undefined => {
    if (!validVersion(body.version)) {
      reply.code(400).send({ error: 'Invalid requirement version' });
      return undefined;
    }
    if (!validActor(body.actor)) {
      reply.code(400).send({ error: 'Invalid actor' });
      return undefined;
    }
    if (withReason && !validReason(body.reason)) {
      reply.code(400).send({ error: '驳回必须填写原因' });
      return undefined;
    }
    if (body.expectedReportId !== undefined &&
        (typeof body.expectedReportId !== 'string' || !/^[0-9a-f]{64}$/.test(body.expectedReportId))) {
      reply.code(400).send({ error: 'Invalid expected report id' });
      return undefined;
    }
    return {
      versionNumber: body.version as number,
      actor: (body.actor as string).trim(),
      reason: withReason ? (body.reason as string).trim() : null,
      ...(body.expectedReportId === undefined ? {} : { expectedReportSha256: body.expectedReportId as string }),
    };
  };

  app.post<{ Params: { requirementId: string }; Body: unknown }>(
    '/api/requirements/:requirementId/acceptance/accept', async (request, reply) => {
      const requirementId = request.params.requirementId;
      if (!UUID.test(requirementId)) return reply.code(400).send({ error: 'Invalid requirement ID' });
      const parsed = readDecisionBody(bodyOf(request.body), reply, false);
      if (parsed === undefined) return reply;
      try {
        return reply.code(201).send(await acceptance.decide({ requirementId, decision: 'accepted', ...parsed }));
      } catch (error) {
        return failure(reply, error);
      }
    });

  app.post<{ Params: { requirementId: string }; Body: unknown }>(
    '/api/requirements/:requirementId/acceptance/reject', async (request, reply) => {
      const requirementId = request.params.requirementId;
      if (!UUID.test(requirementId)) return reply.code(400).send({ error: 'Invalid requirement ID' });
      const parsed = readDecisionBody(bodyOf(request.body), reply, true);
      if (parsed === undefined) return reply;
      try {
        return reply.code(201).send(await acceptance.decide({ requirementId, decision: 'rejected', ...parsed }));
      } catch (error) {
        return failure(reply, error);
      }
    });

  app.post<{ Params: { requirementId: string }; Body: unknown }>(
    '/api/requirements/:requirementId/acceptance/rework-link', async (request, reply) => {
      const requirementId = request.params.requirementId;
      if (!UUID.test(requirementId)) return reply.code(400).send({ error: 'Invalid requirement ID' });
      const body = bodyOf(request.body);
      if (!validVersion(body.version) || !validVersion(body.newVersion) || !validActor(body.actor)) {
        return reply.code(400).send({ error: 'Invalid rework request' });
      }
      try {
        const answer = acceptance.linkRework({
          requirementId, versionNumber: body.version as number,
          newVersionNumber: body.newVersion as number, actor: (body.actor as string).trim(),
        });
        return reply.code(201).send({ events: [answer.requested, answer.linked] });
      } catch (error) {
        return failure(reply, error);
      }
    });
}
