import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';
import { redactPayload, redactText } from './redaction.js';
import { WorkflowStepConflictError, type WorkflowStepRecord } from './workflows.js';
import { DELEGATE_STEP_KINDS } from './workflow-schema.js';

/**
 * The recovery channel's durable state layer (WB-019). A `recovery_operations` row is one finding: the frozen
 * local facts, the facts gathered from read-only external sources, the classification the frozen payload alone
 * decides, and the disposal history appended in place. The channel is structurally read-only towards the
 * outside — the only external tool its code path names is `hulane_status` — and its writes are the finding
 * rows, the two run-level moves the workflow engine gained for it (park/resume), and the two human-disposition
 * re-queues the division-of-labor boundary explicitly carves out. Everything else — lease reclaim, delegate
 * settlement, scheduler settlement, waiting_approval semantics, work_items.status — stays with its existing
 * owner.
 */

export const RECOVERY_SCOPES = [
  'job', 'workflow_run', 'workflow_step', 'scheduler_task', 'workspace', 'work_item_link',
] as const;

export type RecoveryScope = (typeof RECOVERY_SCOPES)[number];

export const RECOVERY_CLASSIFICATIONS = [
  'deterministic_replay', 'reconciled', 'needs_attention',
] as const;

export type RecoveryClassification = (typeof RECOVERY_CLASSIFICATIONS)[number];

export const RECOVERY_STATUSES = ['open', 'resolved', 'dismissed'] as const;

export type RecoveryStatus = (typeof RECOVERY_STATUSES)[number];

export const RECOVERY_RESOLUTIONS = [
  'retried', 'skipped', 'confirmed_external', 'repaired_local',
] as const;

export type RecoveryResolution = (typeof RECOVERY_RESOLUTIONS)[number];

/** The state changed since the caller read it: a conflict the caller reports, never a blind overwrite. */
export class RecoveryConflictError extends Error {
  constructor(message = 'The recovery operation changed since it was loaded; reload and retry') {
    super(message);
    this.name = 'RecoveryConflictError';
  }
}

/** One disposal-history entry, appended inside the same transaction as the change it records. */
export interface RecoveryHistoryEntry {
  at: string;
  actor: string;
  action: 'finding_opened' | 'external_timeout' | 'resolved' | 'dismissed' | 'run_parked' | 'run_resumed'
    | 'step_requeued' | 'job_requeued';
  detail: Record<string, unknown>;
}

export interface RecoveryOperationRecord {
  id: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  scope: RecoveryScope;
  run_id: string | null;
  step_key: string | null;
  job_id: string | null;
  task_id: string | null;
  workspace_id: string | null;
  work_item_link_id: string | null;
  finding: {
    local: Record<string, unknown>;
    external: Record<string, unknown> | null;
    readonly_tools: string[];
    history: RecoveryHistoryEntry[];
  };
  classification: RecoveryClassification;
  status: RecoveryStatus;
  resolution: RecoveryResolution | null;
  revision: number;
  actor: string;
  created_at: string;
  updated_at: string;
}

export interface CreateFindingInput {
  projectId: string;
  scope: RecoveryScope;
  /** The target's ids — exactly the ones the scope names; others stay null. */
  runId?: string | null;
  stepKey?: string | null;
  jobId?: string | null;
  taskId?: string | null;
  workspaceId?: string | null;
  workItemLinkId?: string | null;
  /** The frozen local facts (ids, states, attempts, frozen-payload summary — never paths or prompt text). */
  local: Record<string, unknown>;
  /** Facts read from read-only external sources, or null when none were reachable. Never faked. */
  external?: Record<string, unknown> | null;
  /** The read-only tool names the external facts came from (e.g. `hulane_status`). */
  readonlyTools?: readonly string[];
  classification: RecoveryClassification;
  actor: string;
}

interface OperationRow extends Omit<RecoveryOperationRecord, 'finding' | 'project_slug' | 'project_name'> {
  project_slug: string;
  project_name: string;
  finding_json: string;
}

interface HistoryEntryRow {
  at: string;
  actor: string;
  action: RecoveryHistoryEntry['action'];
  detail: Record<string, unknown>;
}

/**
 * Free-form error text is where a job's stderr lives, and stderr names local paths. Whatever a caller puts
 * under an `error` key in the frozen facts passes the text redaction here, at the one door every finding
 * must cross — the audit SHALL NOT carry a local path, so the guarantee does not rest on each producer
 * remembering to redact first. Other keys stay untouched (the denylist layer owns credential keys).
 */
function redactErrorTexts(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (key === 'error' && typeof item === 'string') return [key, redactText(item, 300)];
    if (Array.isArray(item)) return [key, item.map(entry =>
      entry !== null && typeof entry === 'object' && !Array.isArray(entry)
        ? redactErrorTexts(entry as Record<string, unknown>) : entry)];
    if (item !== null && typeof item === 'object') {
      return [key, redactErrorTexts(item as Record<string, unknown>)];
    }
    return [key, item];
  }));
}

/** One workflow_steps row as the table stores it, before the JSON columns are parsed. */
interface RawStepRow {
  id: string;
  run_id: string;
  step_key: string;
  kind: string;
  status: WorkflowStepRecord['status'];
  attempt: number;
  depends_on_json: string;
  timeout_ms: number | null;
  payload_json: string;
  output_json: string | null;
  error: string | null;
  skip_reason: string | null;
  started_at: string | null;
  finished_at: string | null;
}

/** The same defensive JSON parsing the workflow repository applies, kept local to avoid wider coupling. */
function stepOf(row: RawStepRow): WorkflowStepRecord {
  let dependsOn: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.depends_on_json);
    if (Array.isArray(parsed)) dependsOn = parsed.filter(item => typeof item === 'string');
  } catch { /* a corrupted list reads as empty */ }
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.payload_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
  } catch { /* as above */ }
  let output: Record<string, unknown> | null = null;
  if (row.output_json !== null) {
    try {
      const parsed: unknown = JSON.parse(row.output_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) output = parsed as Record<string, unknown>;
    } catch { /* as above */ }
  }
  const { depends_on_json, payload_json, output_json, ...rest } = row;
  return { ...rest, depends_on: dependsOn, payload, output };
}

/** The scan one recovery round works from: crash residues the existing recovery semantics do not own. */
export interface CrashResidues {
  /** Running non-delegate steps of still-running runs — the DAG wedges the planner's gap named. */
  steps: WorkflowStepRecord[];
  /** Jobs the queue's own recovery parked at needs_attention (its audit stays in job_attempts). */
  jobs: Array<{ id: string; kind: string; project_id: string; state: string; attempt_count: number; error: string | null }>;
  /** Workspace mapping rows left preparing by a crashed prepare — D1: never auto-repaired. */
  workspaces: Array<{ id: string; project_id: string; work_item_id: string; state: string; created_at: string }>;
  /**
   * Work item links whose flush record the crash lost (AC3): `issue_pending` still stuck locally while the
   * remote flush may already have succeeded. The round reads `hulane_status` and either repairs the mirror
   * from the provable answer, stops at a conflict (the external revision moved beyond the flush), or stops
   * for a person — it never re-flushes and never clears the row blind.
   */
  workItemLinks: Array<{
    work_item_id: string;
    project_id: string;
    hulane_work_item_id: string;
    link_status: string;
    link_revision: number;
    external_status: string;
    external_revision: number;
    version_title: string;
  }>;
}

/**
 * The pure classification of one crashed residue, decided by the frozen payload and the step kind alone —
 * never by a guess about what the outside world may or may not have received. Delegate kinds never reach this:
 * their settlement stays with the workflow engine's own settle scan.
 */
export function classifyCrashResidue(step: { kind: string; payload: Record<string, unknown> }): {
  classification: 'deterministic_replay' | 'needs_attention';
  reason: string;
} {
  switch (step.kind) {
    case 'condition':
      return { classification: 'deterministic_replay', reason: '条件判定只读存量输出，可确定性重放结算' };
    case 'gate':
      return { classification: 'deterministic_replay', reason: '门禁尚未请求审批，按既有路径确定性重放审批请求' };
    case 'pr_evidence':
      return { classification: 'deterministic_replay', reason: '协作类步骤为记录式结算，无外部效果，可确定性重放' };
    case 'worktree': {
      const named = step.payload.hulaneWorkItemId ?? step.payload.id;
      const namesTicket = typeof named === 'string' && /^(REQ|BUG)-[1-9][0-9]*$/.test(named);
      return namesTicket
        ? { classification: 'needs_attention', reason: 'worktree 步骤委托了 Hulane 创建，创建效果未知（D1：不猜 Hulane 侧行为）' }
        : { classification: 'deterministic_replay', reason: 'worktree 步骤未指名 Hulane 工单，保持记录式结算' };
    }
    case 'code':
    case 'test':
      return { classification: 'needs_attention', reason: '命令是否已执行不可证，重跑可能重复副作用，停待人工处置' };
    default:
      return { classification: 'needs_attention', reason: `步骤类型 ${step.kind} 的崩溃残留效果不可证，停待人工处置` };
  }
}

function operationOf(row: OperationRow): RecoveryOperationRecord {
  let finding: RecoveryOperationRecord['finding'] = {
    local: {}, external: null, readonly_tools: [], history: [],
  };
  try {
    const parsed: unknown = JSON.parse(row.finding_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const raw = parsed as Record<string, unknown>;
      const local = raw.local && typeof raw.local === 'object' && !Array.isArray(raw.local)
        ? raw.local as Record<string, unknown> : {};
      const external = raw.external && typeof raw.external === 'object' && !Array.isArray(raw.external)
        ? raw.external as Record<string, unknown> : null;
      const readonlyTools = Array.isArray(raw.readonly_tools)
        ? raw.readonly_tools.filter(item => typeof item === 'string') : [];
      const history = Array.isArray(raw.history) ? raw.history as HistoryEntryRow[] : [];
      finding = {
        local,
        external,
        readonly_tools: readonlyTools,
        history: history.map(entry => ({
          at: String(entry.at ?? ''), actor: String(entry.actor ?? ''),
          action: entry.action as RecoveryHistoryEntry['action'],
          detail: entry.detail && typeof entry.detail === 'object' && !Array.isArray(entry.detail)
            ? entry.detail as Record<string, unknown> : {},
        })).filter(entry => entry.at !== '' && entry.actor !== ''),
      };
    }
  } catch { /* a corrupted finding reads as the empty shape; the row itself is still served */ }
  const { finding_json, ...rest } = row;
  return { ...rest, finding };
}

/**
 * The open-target guard SQL of one scope. A SQLite UNIQUE index cannot deduplicate across NULLs — the target
 * columns are individually nullable — so "at most one open finding per target" is checked inside the
 * repository's BEGIN IMMEDIATE transaction, where a racing second insert waits and then sees the committed
 * first row.
 */
interface RecoveryTarget {
  runId?: string | null; stepKey?: string | null; jobId?: string | null; taskId?: string | null;
  workspaceId?: string | null; workItemLinkId?: string | null;
}

function openGuardOf(scope: RecoveryScope, target: RecoveryTarget): { sql: string; params: unknown[] } {
  switch (scope) {
    case 'job': return { sql: "scope = 'job' AND job_id = ?", params: [target.jobId ?? null] };
    case 'workflow_run': return { sql: "scope = 'workflow_run' AND run_id = ?", params: [target.runId ?? null] };
    case 'workflow_step':
      return { sql: "scope = 'workflow_step' AND run_id = ? AND step_key = ?", params: [target.runId ?? null, target.stepKey ?? null] };
    case 'scheduler_task': return { sql: "scope = 'scheduler_task' AND task_id = ?", params: [target.taskId ?? null] };
    case 'workspace': return { sql: "scope = 'workspace' AND workspace_id = ?", params: [target.workspaceId ?? null] };
    case 'work_item_link':
      return { sql: "scope = 'work_item_link' AND work_item_link_id = ?", params: [target.workItemLinkId ?? null] };
  }
}

const SELECT_OPERATION = `
  SELECT o.*, p.slug AS project_slug, p.name AS project_name
  FROM recovery_operations o JOIN projects p ON p.id = o.project_id
`;

/**
 * The recovery findings and their dispositions. Reads are plain; every write — finding creation, human
 * disposition, the recovery-owned re-queues — lands in one BEGIN IMMEDIATE transaction with the audit entry
 * appended in the same write. Details carry ids, states and counts only: never a prompt text or a local path
 * (the redaction layer runs over the finding before a byte reaches the table, and again over each history
 * append).
 */
export class RecoveryRepository {
  constructor(private readonly db: Sqlite.Database) {}

  /**
   * Records one recovery finding. The same target with an open finding already there replays the stored row —
   * a rescanning round never produces a second open row. The frozen facts (local, external, readonly tools) and
   * the opening history entry commit together.
   */
  createFinding(input: CreateFindingInput): { operation: RecoveryOperationRecord; created: boolean } {
    if (!RECOVERY_SCOPES.includes(input.scope)) throw new Error('Unknown recovery scope');
    if (!RECOVERY_CLASSIFICATIONS.includes(input.classification)) {
      throw new Error('Unknown recovery classification');
    }
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    if (!input.local || typeof input.local !== 'object' || Array.isArray(input.local)) {
      throw new Error('The local facts are a JSON object');
    }
    if (input.external !== undefined && input.external !== null &&
        (typeof input.external !== 'object' || Array.isArray(input.external))) {
      throw new Error('The external facts are a JSON object or null');
    }
    const tools = (input.readonlyTools ?? []).filter(tool => typeof tool === 'string' && tool.trim() !== '');
    for (const tool of tools) {
      if (tool.length > 100) throw new Error('A readonly tool name is at most 100 characters');
    }
    const project = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(input.projectId);
    if (project === undefined) throw new Error('Project not found');
    const now = new Date().toISOString();
    return this.db.transaction((): { operation: RecoveryOperationRecord; created: boolean } => {
      const guard = openGuardOf(input.scope, input);
      const existing = this.db.prepare(
        `SELECT * FROM recovery_operations WHERE status = 'open' AND ${guard.sql} ORDER BY rowid ASC LIMIT 1`,
      ).get(...guard.params) as OperationRow | undefined;
      if (existing !== undefined) return { operation: operationOf(existing), created: false };
      const history: RecoveryHistoryEntry[] = [{
        at: now, actor: input.actor, action: 'finding_opened',
        detail: {
          scope: input.scope, classification: input.classification,
          ...(input.external === null || input.external === undefined ? { external: 'unreachable' } : {}),
        },
      }];
      const finding = redactPayload({
        local: redactErrorTexts(input.local),
        external: input.external ?? null,
        readonly_tools: tools,
        history,
      });
      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO recovery_operations(
          id, project_id, scope, run_id, step_key, job_id, task_id, workspace_id, work_item_link_id,
          finding_json, classification, status, resolution, revision, actor, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, 1, ?, ?, ?)
      `).run(
        id, input.projectId, input.scope, input.runId ?? null, input.stepKey ?? null, input.jobId ?? null,
        input.taskId ?? null, input.workspaceId ?? null, input.workItemLinkId ?? null,
        JSON.stringify(finding), input.classification, input.actor, now, now,
      );
      return { operation: this.row(id)!, created: true };
    }).immediate();
  }

  /** One finding, by id. */
  find(id: string): RecoveryOperationRecord | null {
    const row = this.row(id);
    return row ?? null;
  }

  /**
   * Deletes one finding (REQ-47) in any status — open included, by the owner's all-resources-deletable ruling.
   * The finding's frozen facts and disposal history are the row, so they go with it; that overwrite of an
   * undisposed crash discovery is the ruling's accepted trade, and the guarded paths stay intact: a parked run
   * keeps its needs_attention park (deleting the finding never resumes it) and its only exit remains the
   * controlled recovery resume.
   */
  deleteOperation(id: string): boolean {
    const exists = this.db.prepare('SELECT id FROM recovery_operations WHERE id = ?').get(id);
    if (exists === undefined) return false;
    this.db.transaction((): void => {
      const changed = this.db.prepare('DELETE FROM recovery_operations WHERE id = ?').run(id).changes === 1;
      if (!changed) throw new RecoveryConflictError('发现行在读取后发生变化,不可删除');
    }).immediate();
    return true;
  }

  /**
   * Purges disposed findings created before `before` (REQ-47). `statuses` may be any non-empty subset of
   * resolved/dismissed — `open` never enters the batch channel: a purge must never blanket-erase undisposed
   * crash discoveries. Returns the deleted count.
   */
  purgeDisposed(before: string, statuses: readonly RecoveryStatus[] = ['resolved', 'dismissed']): number {
    const set = [...new Set(statuses)];
    const allowed: readonly RecoveryStatus[] = ['resolved', 'dismissed'];
    if (set.length === 0 || set.some(status => !allowed.includes(status))) {
      throw new Error('批量清理只接受已处置状态(resolved/dismissed),open 永不进入批量通道');
    }
    const list = set.map(status => `'${status}'`).join(',');
    return this.db.prepare(`
      DELETE FROM recovery_operations WHERE status IN (${list}) AND created_at < ?
    `).run(before).changes;
  }

  /** The findings, newest first, optionally filtered. Names ride along; paths never do. */
  list(filter: {
    status?: RecoveryStatus; projectId?: string; classification?: RecoveryClassification; scope?: RecoveryScope;
  } = {}): RecoveryOperationRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.status !== undefined) {
      if (!RECOVERY_STATUSES.includes(filter.status)) throw new Error('Unknown recovery status');
      clauses.push('o.status = ?'); params.push(filter.status);
    }
    if (filter.projectId !== undefined) { clauses.push('o.project_id = ?'); params.push(filter.projectId); }
    if (filter.classification !== undefined) {
      if (!RECOVERY_CLASSIFICATIONS.includes(filter.classification)) {
        throw new Error('Unknown recovery classification');
      }
      clauses.push('o.classification = ?'); params.push(filter.classification);
    }
    if (filter.scope !== undefined) {
      if (!RECOVERY_SCOPES.includes(filter.scope)) throw new Error('Unknown recovery scope');
      clauses.push('o.scope = ?'); params.push(filter.scope);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    return (this.db.prepare(`${SELECT_OPERATION}${where} ORDER BY o.created_at DESC, o.rowid DESC`)
      .all(...params) as OperationRow[]).map(operationOf);
  }

  /** Whether an open finding still references this run (the park guard reads it inside its own transaction). */
  hasOpenFindingForRun(runId: string): boolean {
    return this.db.prepare(
      "SELECT 1 FROM recovery_operations WHERE status = 'open' AND run_id = ? LIMIT 1",
    ).get(runId) !== undefined;
  }

  /**
   * The open finding of one target, if any — the pre-check a scanning round makes before spending an external
   * read on a target that is already on the record (the create-time guard remains the enforcement).
   */
  findOpenTarget(scope: RecoveryScope, target: RecoveryTarget): RecoveryOperationRecord | null {
    const row = this.db.transaction((): OperationRow | undefined => {
      const guard = openGuardOf(scope, target);
      return this.db.prepare(
        `SELECT * FROM recovery_operations WHERE status = 'open' AND ${guard.sql} ORDER BY rowid ASC LIMIT 1`,
      ).get(...guard.params) as OperationRow | undefined;
    }).immediate();
    return row === undefined ? null : operationOf(row);
  }

  /** One recovery-sourced audit event in a run's stream (a deterministic replay leaves its trace here). */
  recordRunEvent(runId: string, eventType: string, payload: Record<string, unknown>): void {
    const now = new Date().toISOString();
    this.db.transaction((): void => {
      this.appendRunEvent(runId, null, eventType, payload, now);
    }).immediate();
  }

  /**
   * The human disposition of one open finding, CAS-guarded: `expectedRevision` must be the revision the caller
   * read. A concurrent disposition (or a stale page) is a conflict, never an overwrite. Repeating the same
   * resolution on an already-resolved finding replays with zero side effects — the duplicate-click answer the
   * spec names; a different resolution after a disposal is a conflict.
   */
  resolve(id: string, input: {
    resolution: RecoveryResolution; actor: string; expectedRevision: number; detail?: Record<string, unknown>;
  }): { operation: RecoveryOperationRecord; replayed: boolean } {
    if (!RECOVERY_RESOLUTIONS.includes(input.resolution)) throw new Error('Unknown recovery resolution');
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive integer');
    }
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    return this.db.transaction((): { operation: RecoveryOperationRecord; replayed: boolean } => {
      const row = this.rowForUpdate(id);
      if (row === undefined) throw new Error('Recovery operation not found');
      if (row.status === 'resolved' && row.resolution === input.resolution) {
        return { operation: operationOf(row), replayed: true };
      }
      if (row.status !== 'open') {
        throw new RecoveryConflictError(`发现已处置为 ${row.status}${row.resolution ? `/${row.resolution}` : ''}，不能改为 ${input.resolution}`);
      }
      const now = new Date().toISOString();
      const changed = this.db.prepare(`
        UPDATE recovery_operations SET status = 'resolved', resolution = ?, revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ? AND status = 'open'
      `).run(input.resolution, now, id, input.expectedRevision).changes === 1;
      if (!changed) throw new RecoveryConflictError();
      this.appendHistory(id, {
        at: now, actor: input.actor, action: 'resolved',
        detail: redactPayload({ resolution: input.resolution, ...(input.detail ?? {}) }),
      }, now);
      return { operation: this.row(id)!, replayed: false };
    }).immediate();
  }

  /**
   * Closes a finding as dismissed — the human looked and decided no action. Same CAS and replay semantics as
   * `resolve`; a dismissed row carries no resolution.
   */
  dismiss(id: string, input: {
    actor: string; expectedRevision: number; detail?: Record<string, unknown>;
  }): { operation: RecoveryOperationRecord; replayed: boolean } {
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive integer');
    }
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    return this.db.transaction((): { operation: RecoveryOperationRecord; replayed: boolean } => {
      const row = this.rowForUpdate(id);
      if (row === undefined) throw new Error('Recovery operation not found');
      if (row.status === 'dismissed') return { operation: operationOf(row), replayed: true };
      if (row.status !== 'open') {
        throw new RecoveryConflictError(`发现已处置为 ${row.status}${row.resolution ? `/${row.resolution}` : ''}，不能忽略`);
      }
      const now = new Date().toISOString();
      const changed = this.db.prepare(`
        UPDATE recovery_operations SET status = 'dismissed', revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ? AND status = 'open'
      `).run(now, id, input.expectedRevision).changes === 1;
      if (!changed) throw new RecoveryConflictError();
      this.appendHistory(id, {
        at: now, actor: input.actor, action: 'dismissed',
        detail: redactPayload({ ...(input.detail ?? {}) }),
      }, now);
      return { operation: this.row(id)!, replayed: false };
    }).immediate();
  }

  /**
   * Records an external-read timeout on an open finding: the finding stays open, the target state is
   * untouched, and the history says the source did not answer — an honest gap, never a faked reconciliation.
   */
  recordExternalTimeout(id: string, input: { actor: string; tool: string; withinMs: number }): void {
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    const now = new Date().toISOString();
    this.db.transaction((): void => {
      const row = this.db.prepare('SELECT id, status FROM recovery_operations WHERE id = ?').get(id) as
        { id: string; status: string } | undefined;
      if (row === undefined || row.status !== 'open') return;
      this.appendHistory(id, {
        at: now, actor: input.actor, action: 'external_timeout',
        detail: redactPayload({ tool: input.tool, within_ms: input.withinMs, external: 'unreachable' }),
      }, now);
    }).immediate();
  }

  /**
   * The crash-residue scan one recovery round works from, in the order the round consumes it: running
   * non-delegate steps of still-running runs (delegate kinds stay with the engine's settle scan — since
   * REQ-37 D5 that includes the agent steps delegated under the same deterministic key), then the
   * jobs the queue's own recovery parked at needs_attention, then the workspace rows a crashed prepare left
   * preparing, then the work item link rows whose flush record the crash lost (`issue_pending` stuck — the
   * remote flush may already have succeeded). A step whose run still has a `workflow.advance` job holding an
   * unexpired lease is NOT a residue — the round runs concurrently with that live advance (the queue's mutex
   * is per project, the recovery round rides one host project), and a command still executing under a live
   * lease is the queue's business, never a crash (WB-019 division of labor: no state write touches a
   * lease-held running job). An expired-lease or absent advance keeps the step a residue. Bounded by `limit`
   * per class — the overflow waits for the next round.
   */
  scanCrashResidues(limit: number): CrashResidues {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('limit is a whole number >= 1');
    // The delegated kinds whose running steps the recovery channel never judges a crash residue: the schema's
    // delegate list plus the agent kind the engine delegates under the same `wf-delegate-` key (REQ-37 D5).
    // The schema list itself is frozen — the extension lives here, with the engine's worker-side list.
    const delegatedKinds: readonly string[] = [...DELEGATE_STEP_KINDS, 'agent'];
    const delegateList = delegatedKinds.map(kind => `'${kind}'`).join(',');
    const now = new Date().toISOString();
    const steps = (this.db.prepare(`
      SELECT s.* FROM workflow_steps s JOIN workflow_runs r ON r.id = s.run_id
      WHERE s.status = 'running' AND r.status = 'running' AND s.kind NOT IN (${delegateList})
        AND NOT EXISTS (
          SELECT 1 FROM jobs j
          WHERE j.workflow_run_id = s.run_id AND j.kind = 'workflow.advance'
            AND j.state = 'running' AND j.lease_expires_at IS NOT NULL AND j.lease_expires_at > ?
        )
      ORDER BY s.rowid ASC LIMIT ?
    `).all(now, limit) as RawStepRow[]).map(stepOf);
    const jobs = (this.db.prepare(`
      SELECT id, kind, project_id, state, attempt_count, error FROM jobs
      WHERE state = 'needs_attention' ORDER BY rowid ASC LIMIT ?
    `).all(limit) as CrashResidues['jobs']);
    const workspaces = (this.db.prepare(`
      SELECT id, project_id, work_item_id, state, created_at FROM work_item_workspaces
      WHERE state = 'preparing' ORDER BY rowid ASC LIMIT ?
    `).all(limit) as CrashResidues['workspaces']);
    const workItemLinks = (this.db.prepare(`
      SELECT r.work_item_id, w.project_id, r.hulane_work_item_id, w.status AS link_status,
             w.revision AS link_revision, r.external_status, r.external_revision,
             COALESCE(json_extract(v.content_json, '$.title'), '') AS version_title
      FROM external_work_item_refs r
      JOIN requirement_work_item_links w ON w.id = r.work_item_id
      JOIN requirement_versions v ON v.id = w.requirement_version_id
      WHERE r.issue_pending = 1
      ORDER BY r.rowid ASC LIMIT ?
    `).all(limit) as CrashResidues['workItemLinks']);
    return { steps, jobs, workspaces, workItemLinks };
  }

  /**
   * The recovery-defined re-queue of one crashed step: running → pending so the next sanctioned advance may
   * run it again. This is one of the moves the division-of-labor boundary explicitly carves out for human
   * dispositions ("除本能力定义的人工处置"); it only applies to a running step of a live run, and the audit
   * event lands in the run's stream in the same transaction.
   */
  reopenCrashedStep(runId: string, stepKey: string, actor: string, reason: string): WorkflowStepRecord {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      throw new Error('A reopen reason is 1–500 characters');
    }
    const now = new Date().toISOString();
    return this.db.transaction((): WorkflowStepRecord => {
      const raw = this.db.prepare(
        'SELECT * FROM workflow_steps WHERE run_id = ? AND step_key = ?').get(runId, stepKey) as
        RawStepRow | undefined;
      if (raw === undefined) throw new Error('Workflow step not found');
      const step = stepOf(raw);
      if (step.status !== 'running') {
        throw new WorkflowStepConflictError(`只有 running 的崩溃残留步骤可重入队（当前 ${step.status}）`);
      }
      const run = this.db.prepare('SELECT status FROM workflow_runs WHERE id = ?').get(runId) as
        { status: string } | undefined;
      if (run === undefined || !['running', 'needs_attention'].includes(run.status)) {
        throw new WorkflowStepConflictError(`运行状态为 ${run?.status ?? 'missing'}，不允许重入队步骤`);
      }
      const changed = this.db.prepare(`
        UPDATE workflow_steps SET status = 'pending', started_at = NULL, finished_at = NULL
        WHERE id = ? AND status = 'running'
      `).run(step.id).changes === 1;
      if (!changed) throw new WorkflowStepConflictError();
      this.appendRunEvent(runId, step.id, 'step_requeued_for_recovery',
        { key: stepKey, actor, reason }, now);
      return stepOf(this.db.prepare(
        'SELECT * FROM workflow_steps WHERE run_id = ? AND step_key = ?').get(runId, stepKey) as RawStepRow);
    }).immediate();
  }

  /**
   * The recovery-defined re-queue of one job the queue's own recovery parked at needs_attention: the human's
   * retry sends it back to pending, due at once. The queue's own lease, backoff and budget semantics are
   * untouched — this only reverses the terminal park a person has decided to retry.
   */
  requeueJob(jobId: string, actor: string, reason: string): { id: string; state: string } {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      throw new Error('A requeue reason is 1–500 characters');
    }
    const now = new Date().toISOString();
    return this.db.transaction((): { id: string; state: string } => {
      const job = this.db.prepare('SELECT id, state, project_id FROM jobs WHERE id = ?').get(jobId) as
        { id: string; state: string; project_id: string } | undefined;
      if (job === undefined) throw new Error('Job not found');
      if (job.state !== 'needs_attention') {
        throw new RecoveryConflictError(`只有 needs_attention 的作业可重入队（当前 ${job.state}）`);
      }
      const changed = this.db.prepare(`
        UPDATE jobs SET state = 'pending', next_run_at = NULL, updated_at = ?
        WHERE id = ? AND state = 'needs_attention'
      `).run(now, jobId).changes === 1;
      if (!changed) throw new RecoveryConflictError();
      this.appendJobEvent(jobId, job.project_id, 'recovery_retried', { actor, reason }, now);
      return { id: jobId, state: 'pending' };
    }).immediate();
  }

  /** The row for update, read inside the caller's transaction. */
  private rowForUpdate(id: string): OperationRow | undefined {
    return this.db.prepare(`${SELECT_OPERATION} WHERE o.id = ?`).get(id) as OperationRow | undefined;
  }

  private row(id: string): RecoveryOperationRecord | undefined {
    const row = this.rowForUpdate(id);
    return row === undefined ? undefined : operationOf(row);
  }

  /** Appends one history entry to the finding's JSON, in the caller's transaction. */
  private appendHistory(id: string, entry: RecoveryHistoryEntry, now: string): void {
    const row = this.db.prepare('SELECT finding_json FROM recovery_operations WHERE id = ?').get(id) as
      { finding_json: string } | undefined;
    if (row === undefined) return;
    let finding: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.finding_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) finding = parsed as Record<string, unknown>;
    } catch { /* a corrupted finding restarts its history; the entry below still lands */ }
    const history = Array.isArray(finding.history) ? [...finding.history as unknown[]] : [];
    history.push({ at: entry.at, actor: entry.actor, action: entry.action, detail: entry.detail });
    finding.history = history;
    this.db.prepare('UPDATE recovery_operations SET finding_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(finding), now, id);
  }

  /** One event in a run's stream, seq-allocated inside the caller's transaction (the engine's own shape). */
  private appendRunEvent(
    runId: string, stepId: string | null, eventType: string, payload: Record<string, unknown>, now: string,
  ): void {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM execution_events WHERE run_id = ?')
      .get(runId) as { seq: number };
    const redacted = redactPayload(payload);
    this.db.prepare(`
      INSERT INTO execution_events(id, run_id, step_id, project_id, seq, source, event_type, payload_json, occurred_at)
      VALUES (?, ?, ?, NULL, ?, 'recovery', ?, ?, ?)
    `).run(randomUUID(), runId, stepId, row.seq + 1, eventType, JSON.stringify(redacted), now);
  }

  /** One event in a job's stream, seq-allocated inside the caller's transaction. */
  private appendJobEvent(
    jobId: string, projectId: string, eventType: string, payload: Record<string, unknown>, now: string,
  ): void {
    const row = this.db.prepare(
      'SELECT COALESCE(MAX(seq), 0) AS seq FROM execution_events WHERE job_id = ? AND run_id IS NULL',
    ).get(jobId) as { seq: number };
    const redacted = redactPayload(payload);
    this.db.prepare(`
      INSERT INTO execution_events(id, run_id, step_id, job_id, project_id, seq, source, event_type, payload_json, occurred_at)
      VALUES (?, NULL, NULL, ?, ?, ?, 'recovery', ?, ?, ?)
    `).run(randomUUID(), jobId, projectId, row.seq + 1, eventType, JSON.stringify(redacted), now);
  }
}

/** Re-exported so callers catching a lost state race need no second import. */
export { WorkflowStepConflictError };
