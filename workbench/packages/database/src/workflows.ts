import { createHash, randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';
import { canonicalJson } from './requirement-diff.js';
import { redactPayload } from './redaction.js';
import {
  validateWorkflowDefinition, readyStepKeys,
  type WorkflowDefinitionDocument, type WorkflowStepDefinition,
} from './workflow-schema.js';

export interface WorkflowDefinitionRecord {
  id: string;
  name: string;
  version: number;
  /** The canonical JSON of the validated document — the bytes the checksum was taken over. */
  schema_json: string;
  schema_sha256: string;
  created_at: string;
}

export interface WorkflowRunRecord {
  id: string;
  definition_id: string;
  work_item_id: string;
  status: 'pending' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'needs_attention';
  revision: number;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  /** The run's own copy of the definition: a template edit produces a new version, never a changed run. */
  frozen_json: string | null;
  frozen_sha256: string | null;
}

export interface WorkflowStepRecord {
  id: string;
  run_id: string;
  step_key: string;
  kind: string;
  status: 'pending' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'skipped';
  attempt: number;
  depends_on: string[];
  timeout_ms: number | null;
  payload: Record<string, unknown>;
  output: Record<string, unknown> | null;
  error: string | null;
  skip_reason: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface WorkflowRunDetail {
  run: WorkflowRunRecord;
  definition: WorkflowDefinitionRecord;
  steps: WorkflowStepRecord[];
  events: Array<{ seq: number; source: string; event_type: string; payload: Record<string, unknown>; occurred_at: string }>;
}

/** The step (or its run) was not in the state the transition needs: reload, re-decide, never force. */
export class WorkflowStepConflictError extends Error {
  constructor(message = 'The workflow step changed since it was loaded; reload and retry') {
    super(message);
    this.name = 'WorkflowStepConflictError';
  }
}

/** The definition document did not pass validation: the errors are what the caller shows. */
export class WorkflowDefinitionInvalidError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid workflow definition: ${errors.join('; ')}`);
    this.name = 'WorkflowDefinitionInvalidError';
    this.errors = errors;
  }
}

/**
 * The run's frozen checksum no longer matches what the approval bound when the gate asked: the approval is
 * revoked with the reason recorded and the decision never lands — reload the world, never force.
 */
export class ApprovalScopeDriftError extends Error {
  constructor(message = '审批范围已漂移：运行冻结摘要与审批绑定不一致，审批已作废') {
    super(message);
    this.name = 'ApprovalScopeDriftError';
  }
}

export type ApprovalDecision = 'requested' | 'approved' | 'rejected' | 'revoked';
export type ApprovalSource = 'web' | 'legacy' | 'ticket' | 'mcp';

/**
 * The gate kind an agent authorization request writes (REQ-43): the approvals row's `gate_kind` column
 * marks the two gate families apart. A plain gate's approval IS the step's work — approve settles the
 * step `succeeded`. An agent authorization gate's approval only releases the step back to `running`, so
 * the engine's own delegation chain (idempotency key, roster proof, settlement) takes over; the settle
 * belongs to the delegate job's terminal state.
 */
export const AGENT_GATE_KIND = 'agent_authorization';

/**
 * The verified receipt a gate decision carries, as the hulane-control exchange produced it: `verified` is the
 * receipt's own claim of a completed verification, `proof` is the exact approval text the GitHub comment had to
 * match. The workbench never accepts a bare actor string in its place — the repository refuses any decision
 * whose receipt is missing `verified`, whose `proof` does not match the approval-text shape, or whose origin is
 * not the hulane MCP channel.
 */
export interface GateVerificationReceipt {
  verified: true;
  /** The hulane event the channel exchanged: `approve_requirement` for an approval, `reject` for a refusal. */
  event: string;
  /** The GitHub login the hulane side checked (its `human:<login>` actor, stripped of the prefix). */
  actor: string;
  issue_number: number | null;
  proof: string | null;
  source: 'hulane_mcp';
  /** A human-readable line about what the channel actually did, stored with the receipt and audited. */
  summary: string;
}

export interface ApprovalRecord {
  id: string;
  run_id: string;
  step_id: string | null;
  decision: ApprovalDecision;
  actor: string;
  reason: string | null;
  evidence_sha: string | null;
  created_at: string;
  source: ApprovalSource;
  gate_kind: string | null;
  target_repository: string | null;
  target_branch: string | null;
  target_pr_sha: string | null;
  /** The run's frozen checksum at the moment the gate asked: the scope the decision is bound to. */
  bound_frozen_sha256: string | null;
  /** The hulane work item the decision verifies against, once the submit channel learned it. */
  external_work_item_id: string | null;
  external_issue_number: number | null;
  /** The audit event's seq the decision produced — the anchor a reader replays from. */
  evidence_event_seq: number | null;
  verified_by: string | null;
  verification: Record<string, unknown> | null;
  expires_at: string | null;
}

/**
 * The deletion guard of REQ-47 on the controlled approval channel: a requested row is not garbage — it is an
 * open gate a person has yet to decide, and deletion is not a decision. REQ-7's exclusive-write semantics are
 * not bypassed by the delete channel; a requested gate leaves the queue only through the controlled decision
 * or the reaper's revocation.
 */
export class ApprovalChannelGuardError extends Error {
  constructor(message = '未决(requested)审批不可删除:删除不是决策,请走受控核验通道') {
    super(message);
    this.name = 'ApprovalChannelGuardError';
  }
}

/**
 * The replay guard of REQ-47: an approved row of a still-live run is exactly what the engine's crash-window
 * replay reads to decide a delegate may proceed. Deleting it would reopen the gate a person already opened —
 * it stays until the run reaches a terminal state (or goes with the run's own delete transaction).
 */
export class ApprovalReplayGuardError extends Error {
  constructor(message = '已批准(approved)审批所属运行未终态,删除会打开崩溃重放窗口') {
    super(message);
    this.name = 'ApprovalReplayGuardError';
  }
}

/** The run states the delete and purge channels may remove; everything else is live or parked. */
export const TERMINAL_RUN_STATES = ['succeeded', 'failed', 'cancelled'] as const;

/** How long a fresh requested approval stays decidable. The reaper scans the ones past this. */
export const DEFAULT_APPROVAL_EXPIRES_MS = 24 * 60 * 60 * 1000;

/** The proof text shape hulane's human approval requires — the receipt must carry exactly this. */
export const APPROVAL_PROOF_PATTERN = /^HULANE_APPROVAL [a-z_]+ \S+ revision=[0-9]+$/;

interface ApprovalRow extends Omit<ApprovalRecord, 'verification'> {
  verification_json: string | null;
}

interface DefinitionRow extends WorkflowDefinitionRecord {}
interface RunRow extends WorkflowRunRecord {}
interface StepRow extends Omit<WorkflowStepRecord, 'depends_on' | 'payload' | 'output'> {
  depends_on_json: string;
  payload_json: string;
  output_json: string | null;
}
interface EventRow {
  seq: number; source: string; event_type: string; payload_json: string; occurred_at: string;
}

function stepOf(row: StepRow): WorkflowStepRecord {
  let dependsOn: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.depends_on_json);
    if (Array.isArray(parsed)) dependsOn = parsed.filter(item => typeof item === 'string');
  } catch { /* as everywhere: a corrupted list reads as empty */ }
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

const SELECT_DEFINITION = 'SELECT * FROM workflow_definitions';
const SELECT_RUN = 'SELECT * FROM workflow_runs';
const SELECT_STEPS = `
  SELECT s.* FROM workflow_steps s
`;
const SELECT_EVENTS = `
  SELECT seq, source, event_type, payload_json, occurred_at FROM execution_events
`;

/**
 * The versioned workflow storage of WB-013: definitions are validated documents stored under an immutable
 * (name, version) with their canonical checksum; a run freezes the document it executes into its own row, so
 * editing a template can only ever create a new version — a started run always knows the exact bytes it runs.
 */
export class WorkflowRepository {
  constructor(private readonly db: Sqlite.Database) {}

  /** Validates and stores the next version of a named workflow. The document is stored as canonical JSON. */
  createDefinition(name: string, document: unknown): { definition: WorkflowDefinitionRecord; created: boolean } {
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-_]{1,63}$/.test(name)) {
      throw new Error('A workflow name is 2–64 lowercase letters, digits, dashes or underscores');
    }
    const validation = validateWorkflowDefinition(document);
    if (!validation.valid) throw new WorkflowDefinitionInvalidError(validation.errors);
    const canonical = canonicalJson({
      steps: validation.steps.map(step => ({
        key: step.key, kind: step.kind,
        ...(step.dependsOn === undefined ? {} : { dependsOn: [...step.dependsOn] }),
        ...(step.timeoutMs === undefined ? {} : { timeoutMs: step.timeoutMs }),
        ...(step.payload === undefined ? {} : { payload: step.payload }),
      })),
    });
    const sha256 = createHash('sha256').update(canonical).digest('hex');
    const existing = this.db.prepare(
      'SELECT id FROM workflow_definitions WHERE name = ? AND schema_sha256 = ?').get(name, sha256) as
      { id: string } | undefined;
    if (existing !== undefined) return { definition: this.findDefinition(existing.id)!, created: false };
    const version = ((this.db.prepare(
      'SELECT MAX(version) AS v FROM workflow_definitions WHERE name = ?').get(name) as { v: number | null }).v ?? 0) + 1;
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO workflow_definitions(id, name, version, schema_json, schema_sha256, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, name, version, canonical, sha256, new Date().toISOString());
    return { definition: this.findDefinition(id)!, created: true };
  }

  findDefinition(definitionId: string): WorkflowDefinitionRecord | null {
    return (this.db.prepare(`${SELECT_DEFINITION} WHERE id = ?`).get(definitionId) ?? null) as
      DefinitionRow | null;
  }

  versionsOf(name: string): WorkflowDefinitionRecord[] {
    return this.db.prepare(`${SELECT_DEFINITION} WHERE name = ? ORDER BY version DESC`).all(name) as
      DefinitionRow[];
  }

  /**
   * Creates a run of one definition for one execution work item: the definition is frozen into the run (bytes +
   * checksum), one pending step row per definition step carries its DAG and payload, and the audit opens.
   */
  createRun(definitionId: string, workItemId: string): { run: WorkflowRunRecord; steps: WorkflowStepRecord[] } {
    const definition = this.findDefinition(definitionId);
    if (definition === null) throw new Error('Workflow definition not found');
    const item = this.db.prepare('SELECT id FROM work_items WHERE id = ?').get(workItemId) as
      { id: string } | undefined;
    if (item === undefined) throw new Error('Execution work item not found');
    const document = JSON.parse(definition.schema_json) as WorkflowDefinitionDocument;
    const validation = validateWorkflowDefinition(document);
    if (!validation.valid) throw new WorkflowDefinitionInvalidError(validation.errors);
    const now = new Date().toISOString();
    const runId = randomUUID();
    this.db.transaction((): void => {
      this.db.prepare(`
        INSERT INTO workflow_runs(id, definition_id, work_item_id, status, frozen_json, frozen_sha256, created_at)
        VALUES (?, ?, ?, 'pending', ?, ?, ?)
      `).run(runId, definitionId, workItemId, definition.schema_json, definition.schema_sha256, now);
      // The scaffold's step table has no created_at; its audit lives in execution_events.
      const insert = this.db.prepare(`
        INSERT INTO workflow_steps(
          id, run_id, step_key, kind, payload_json, depends_on_json, timeout_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const step of validation.steps) {
        insert.run(
          randomUUID(), runId, step.key, step.kind,
          JSON.stringify(step.payload ?? {}), JSON.stringify(step.dependsOn ?? []),
          step.timeoutMs ?? null,
        );
      }
      this.appendEvent(runId, null, 'engine', 'run_created',
        { definition: definitionId, sha256: definition.schema_sha256, steps: validation.steps.length }, now);
    }).immediate();
    return { run: this.findRun(runId)!, steps: this.stepsOf(runId) };
  }

  findRun(runId: string): WorkflowRunRecord | null {
    return (this.db.prepare(`${SELECT_RUN} WHERE id = ?`).get(runId) ?? null) as RunRow | null;
  }

  stepsOf(runId: string): WorkflowStepRecord[] {
    return (this.db.prepare(`${SELECT_STEPS} WHERE s.run_id = ? ORDER BY s.rowid ASC`).all(runId) as StepRow[])
      .map(stepOf);
  }

  eventsOf(runId: string): WorkflowRunDetail['events'] {
    return (this.db.prepare(`${SELECT_EVENTS} WHERE run_id = ? ORDER BY seq ASC`).all(runId) as EventRow[])
      .map(row => {
        let payload: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(row.payload_json);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
        } catch { /* as above */ }
        return { seq: row.seq, source: row.source, event_type: row.event_type, payload, occurred_at: row.occurred_at };
      });
  }

  detail(runId: string): WorkflowRunDetail | null {
    const run = this.findRun(runId);
    if (run === null) return null;
    const definition = this.findDefinition(run.definition_id)!;
    return { run, definition, steps: this.stepsOf(runId), events: this.eventsOf(runId) };
  }

  /**
   * Starts one step: pending, its dependencies all satisfied, and the run itself live. The attempt opens,
   * `started_at` lands, the audit records the start.
   */
  startStep(runId: string, stepKey: string): WorkflowStepRecord {
    const step = this.step(runId, stepKey);
    if (step.status !== 'pending') throw new WorkflowStepConflictError('Only a pending step can start');
    const run = this.findRun(runId)!;
    if (['succeeded', 'failed', 'cancelled', 'needs_attention'].includes(run.status)) {
      // needs_attention is the recovery channel's park: no step starts in a parked run (WB-019).
      throw new WorkflowStepConflictError(`The run is ${run.status}; no step starts in it`);
    }
    const ready = this.readySteps(runId);
    if (!ready.includes(stepKey)) {
      throw new WorkflowStepConflictError(`"${stepKey}" waits on dependencies that are not done yet`);
    }
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const claimed = this.db.prepare(`
        UPDATE workflow_steps SET status = 'running', attempt = attempt + 1, started_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(now, step.id).changes === 1;
      if (!claimed) return false;
      if (run.started_at === null) {
        this.db.prepare("UPDATE workflow_runs SET status = 'running', started_at = ? WHERE id = ?")
          .run(now, runId);
      }
      this.appendEvent(runId, step.id, 'engine', 'step_started', { key: stepKey, attempt: step.attempt + 1 }, now);
      return true;
    }).immediate();
    if (!changed) throw new WorkflowStepConflictError();
    return this.step(runId, stepKey);
  }

  /** Finishes a started step with its output. The run completes when the last step does. */
  completeStep(runId: string, stepKey: string, output: Record<string, unknown>): WorkflowStepRecord {
    const step = this.step(runId, stepKey);
    if (step.status !== 'running') throw new WorkflowStepConflictError('Only a running step can complete');
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const settled = this.db.prepare(`
        UPDATE workflow_steps SET status = 'succeeded', output_json = ?, finished_at = ?
        WHERE id = ? AND status = 'running'
      `).run(JSON.stringify(output ?? {}), now, step.id).changes === 1;
      if (!settled) return false;
      this.appendEvent(runId, step.id, 'engine', 'step_succeeded', { key: stepKey }, now);
      this.settleRunIfComplete(runId, now);
      return true;
    }).immediate();
    if (!changed) throw new WorkflowStepConflictError();
    return this.step(runId, stepKey);
  }

  /** Marks a started step failed: the run stops — successors stay pending, never running past a failure. */
  failStep(runId: string, stepKey: string, error: string): WorkflowStepRecord {
    if (typeof error !== 'string' || !error.trim() || error.length > 2000) {
      throw new Error('A step error is 1–2000 characters');
    }
    const step = this.step(runId, stepKey);
    if (step.status !== 'running') throw new WorkflowStepConflictError('Only a running step can fail');
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const marked = this.db.prepare(`
        UPDATE workflow_steps SET status = 'failed', error = ?, finished_at = ?
        WHERE id = ? AND status = 'running'
      `).run(error, now, step.id).changes === 1;
      if (!marked) return false;
      this.db.prepare(`
        UPDATE workflow_runs SET status = 'failed', finished_at = ?
        WHERE id = ? AND status IN ('pending','running')
      `).run(now, runId);
      this.appendEvent(runId, step.id, 'engine', 'step_failed', { key: stepKey, error }, now);
      return true;
    }).immediate();
    if (!changed) throw new WorkflowStepConflictError();
    return this.step(runId, stepKey);
  }

  /** Records why a condition step was skipped; its dependents treat the skip as done. */
  skipStep(runId: string, stepKey: string, reason: string): WorkflowStepRecord {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      throw new Error('A skip reason is 1–500 characters');
    }
    const step = this.step(runId, stepKey);
    if (step.status !== 'pending' && step.status !== 'running') {
      throw new WorkflowStepConflictError('Only a pending or running step can be skipped');
    }
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const skipped = this.db.prepare(`
        UPDATE workflow_steps SET status = 'skipped', skip_reason = ?, finished_at = ?
        WHERE id = ? AND status IN ('pending','running')
      `).run(reason, now, step.id).changes === 1;
      if (!skipped) return false;
      this.appendEvent(runId, step.id, 'engine', 'step_skipped', { key: stepKey, reason }, now);
      this.settleRunIfComplete(runId, now);
      return true;
    }).immediate();
    if (!changed) throw new WorkflowStepConflictError();
    return this.step(runId, stepKey);
  }

  /**
   * A gate step asks for a person: the step pauses at `waiting_approval` and the decision is recorded in
   * `approvals`. The person approves or rejects; approve resumes the step to running (the engine re-enters it),
   * a rejection fails it — the run stops, successors stay pending. The request freezes the decision's scope:
   * the run's frozen checksum, the target repository/branch the run belongs to, and the window the reaper
   * harvests at (`expiresAt`, default one day; `null` means never expiring).
   *
   * REQ-43 adds two optional carriers, both without a migration: `gateKind` overrides the row's gate kind
   * (the agent authorization gate marks itself `agent_authorization`, the column's own 1–100 contract), and
   * `evidence` extends the `gate_requested` audit payload with what the decision's evidence card must show —
   * for an agent gate the named agent and its roster profile, frozen at request time. A plain gate's event
   * stays byte-identical: no evidence, no extra fields.
   */
  requestGateApproval(runId: string, stepKey: string, options: {
    expiresAt?: string | null; gateKind?: string; evidence?: Record<string, unknown>;
  } = {}): { step: WorkflowStepRecord; approvalId: string } {
    const step = this.step(runId, stepKey);
    if (step.status !== 'running') throw new WorkflowStepConflictError('Only a running gate can ask for approval');
    const run = this.findRun(runId)!;
    if (options.expiresAt !== undefined && options.expiresAt !== null &&
        !approvalsTimestamp(options.expiresAt)) {
      throw new Error('expiresAt must be an ISO timestamp or null');
    }
    let gateKind: string | null = gateKindOf(step);
    if (options.gateKind !== undefined) {
      if (typeof options.gateKind !== 'string' || !options.gateKind.trim() || options.gateKind.length > 100) {
        throw new Error('A gate kind is 1–100 characters');
      }
      gateKind = options.gateKind;
    }
    const now = new Date().toISOString();
    const expiresAt = options.expiresAt !== undefined
      ? options.expiresAt
      : new Date(Date.now() + DEFAULT_APPROVAL_EXPIRES_MS).toISOString();
    const approvalId = randomUUID();
    const changed = this.db.transaction((): boolean => {
      const paused = this.db.prepare(`
        UPDATE workflow_steps SET status = 'waiting_approval' WHERE id = ? AND status = 'running'
      `).run(step.id).changes === 1;
      if (!paused) return false;
      this.db.prepare(`
        UPDATE workflow_runs SET status = 'waiting_approval' WHERE id = ?
      `).run(runId);
      this.db.prepare(`
        INSERT INTO approvals(
          id, run_id, step_id, decision, actor, created_at,
          source, gate_kind, target_repository, target_branch, bound_frozen_sha256, expires_at
        ) VALUES (?, ?, ?, 'requested', ?, ?, 'web', ?, ?, ?, ?, ?)
      `).run(
        approvalId, runId, step.id, 'engine', now,
        gateKind, targetRepositoryOf(this.db, run.work_item_id), targetBranchOf(this.db, run.work_item_id),
        run.frozen_sha256, expiresAt,
      );
      // The link a reader replays: the agent gate's evidence names the approval row it freezes beside, so
      // an evidence card can find the request that carries its frozen agent identity.
      this.appendEvent(runId, step.id, 'engine', 'gate_requested',
        options.evidence === undefined ? { key: stepKey } : { key: stepKey, approval: approvalId, ...options.evidence },
        now);
      return true;
    }).immediate();
    if (!changed) throw new WorkflowStepConflictError();
    return { step: this.step(runId, stepKey), approvalId };
  }

  /**
   * The approved approval row of one step, newest first (REQ-43): the engine's crash-window replay asks
   * exactly this — may this agent step delegate now? A non-readonly profile step may only enqueue its
   * delegate job when the controlled channel has already approved it; a missing or undecided row keeps
   * the step at its gate. Read-only: a SELECT and nothing else.
   */
  approvedGateApprovalOf(runId: string, stepKey: string): ApprovalRecord | null {
    const step = this.step(runId, stepKey);
    const row = this.db.prepare(`
      SELECT * FROM approvals WHERE run_id = ? AND step_id = ? AND decision = 'approved'
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(runId, step.id) as ApprovalRow | undefined;
    return row === undefined ? null : approvalOf(row);
  }

  /** One approval row, by its id. */
  findApproval(approvalId: string): ApprovalRecord | null {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as
      ApprovalRow | undefined;
    return row === undefined ? null : approvalOf(row);
  }

  /**
   * Binds the hulane work item a decision verifies against, once the submit channel has read it live: the
   * binding and the item's Issue number land on the row, the audit says who learned it and when. A row that
   * already carries a binding never re-binds — the first verified read wins, a different id is a conflict.
   */
  bindExternalItem(approvalId: string, itemId: string, issueNumber: number | null): ApprovalRecord {
    if (!/^((REQ|BUG)-[A-Za-z0-9._-]{1,100})$/.test(itemId)) {
      throw new Error('A hulane work item id looks like REQ-… or BUG-…');
    }
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as
      ApprovalRow | undefined;
    if (row === undefined) throw new Error('Approval not found');
    if (row.external_work_item_id !== null && row.external_work_item_id !== itemId) {
      throw new WorkflowStepConflictError(
        `This approval is already bound to ${row.external_work_item_id}; a different item cannot replace it`);
    }
    const changed = this.db.prepare(`
      UPDATE approvals SET external_work_item_id = ?, external_issue_number = COALESCE(?, external_issue_number)
      WHERE id = ? AND external_work_item_id IS NULL
    `).run(itemId, issueNumber, approvalId).changes === 1;
    if (!changed) return this.findApproval(approvalId)!; // already bound to the same id: replay is a no-op
    this.appendEvent(row.run_id, row.step_id, 'engine', 'approval_item_bound',
      { approval: approvalId, item: itemId, issue_number: issueNumber }, new Date().toISOString());
    return this.findApproval(approvalId)!;
  }

  /**
   * The approval queue: one page of rows, newest first, filtered by decision/source/run or by the project the
   * run's work item belongs to (the /approvals page's project filter).
   */
  listApprovals(filter: {
    decision?: ApprovalDecision; source?: ApprovalSource; runId?: string; projectId?: string;
    page?: number; pageSize?: number;
  } = {}): { approvals: ApprovalRecord[]; total: number; page: number; pageSize: number } {
    const page = filter.page ?? 1;
    const pageSize = filter.pageSize ?? 50;
    if (!Number.isSafeInteger(page) || page < 1) throw new Error('page is a whole number >= 1');
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200) {
      throw new Error('pageSize is a whole number between 1 and 200');
    }
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.decision !== undefined) { clauses.push('a.decision = ?'); params.push(filter.decision); }
    if (filter.source !== undefined) { clauses.push('a.source = ?'); params.push(filter.source); }
    if (filter.runId !== undefined) { clauses.push('a.run_id = ?'); params.push(filter.runId); }
    if (filter.projectId !== undefined) { clauses.push('w.project_id = ?'); params.push(filter.projectId); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = (this.db.prepare(`
      SELECT COUNT(*) AS n FROM approvals a
      LEFT JOIN workflow_runs r ON r.id = a.run_id
      LEFT JOIN work_items w ON w.id = r.work_item_id
      ${where}
    `).get(...params) as { n: number }).n;
    const rows = this.db.prepare(`
      SELECT a.* FROM approvals a
      LEFT JOIN workflow_runs r ON r.id = a.run_id
      LEFT JOIN work_items w ON w.id = r.work_item_id
      ${where}
      ORDER BY a.created_at DESC, a.rowid DESC
      LIMIT ? OFFSET ?
    `).all(...params, pageSize, (page - 1) * pageSize) as ApprovalRow[];
    return { approvals: rows.map(approvalOf), total, page, pageSize };
  }

  /**
   * The requested approvals whose window has closed: decision `requested`, past `expires_at`, and not legacy —
   * legacy rows (everything recorded before the approval center) never expire.
   */
  expiredRequestedApprovals(now = new Date()): ApprovalRecord[] {
    const at = now.toISOString();
    return (this.db.prepare(`
      SELECT * FROM approvals
      WHERE decision = 'requested' AND source != 'legacy'
        AND expires_at IS NOT NULL AND expires_at < ?
      ORDER BY expires_at ASC, rowid ASC
    `).all(at) as ApprovalRow[]).map(approvalOf);
  }

  /**
   * Revokes one requested approval with the reason recorded (the reaper's timeout, a person's scope-drift
   * verdict): the row leaves the queue and the audit says why. Anything but a requested row is a conflict.
   */
  revokeApproval(approvalId: string, reason: string): ApprovalRecord {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
      throw new Error('A revocation reason is 1–500 characters');
    }
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as
      ApprovalRow | undefined;
    if (row === undefined) throw new Error('Approval not found');
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const revoked = this.db.prepare(`
        UPDATE approvals SET decision = 'revoked', reason = ? WHERE id = ? AND decision = 'requested'
      `).run(reason, approvalId).changes === 1;
      if (!revoked) return false;
      this.appendEvent(row.run_id, row.step_id, 'engine', 'approval_revoked',
        { approval: approvalId, reason }, now);
      return true;
    }).immediate();
    if (!changed) throw new WorkflowStepConflictError('Only a requested approval can be revoked');
    return this.findApproval(approvalId)!;
  }

  /**
   * The reaper's harvest: every expired requested approval revokes with the reason 审批超时, its gate step
   * fails with the same error, its run settles failed — the successors never walk past an expired gate — and
   * the audit records each of the three transitions. One transaction per approval: a failure on one never
   * stops the others.
   */
  reapExpiredApprovals(now = new Date()): ApprovalRecord[] {
    const harvested: ApprovalRecord[] = [];
    for (const approval of this.expiredRequestedApprovals(now)) {
      const at = now.toISOString();
      const changed = this.db.transaction((): boolean => {
        const revoked = this.db.prepare(`
          UPDATE approvals SET decision = 'revoked', reason = '审批超时'
          WHERE id = ? AND decision = 'requested'
        `).run(approval.id).changes === 1;
        if (!revoked) return false;
        if (approval.step_id !== null) {
          this.db.prepare(`
            UPDATE workflow_steps SET status = 'failed', error = '审批超时', finished_at = ?
            WHERE id = ? AND status = 'waiting_approval'
          `).run(at, approval.step_id);
        }
        this.db.prepare(`
          UPDATE workflow_runs SET status = 'failed', finished_at = ?
          WHERE id = ? AND status = 'waiting_approval'
        `).run(at, approval.run_id);
        this.appendEvent(approval.run_id, approval.step_id, 'engine', 'approval_expired',
          { approval: approval.id, reason: '审批超时', expires_at: approval.expires_at }, at);
        return true;
      }).immediate();
      if (changed) harvested.push(this.findApproval(approval.id)!);
    }
    return harvested;
  }

  /**
   * The person's decision on a gate — only through a verified receipt: approve resumes the step; reject fails
   * it and stops the run. The receipt is the hulane-control exchange's outcome, never a bare actor string:
   * the repository refuses any decision whose receipt is missing `verified`, is not from the hulane MCP
   * channel, or whose `proof` does not match the approval-text shape an approval requires. Before the decision
   * lands, the run's current frozen checksum is re-read against what the approval bound — a mismatch revokes
   * the approval with the reason recorded and refuses the decision.
   *
   * REQ-43 adds the `onApprove` shape, the one behavioral delta between the two gate families: the default
   * `settle` keeps the existing semantics (the person's approval IS the gate's work — the step completes);
   * `resume` only releases the step back to `running`, so the engine's delegation chain — re-entered by the
   * resumed advance — carries it from there and the settlement belongs to the delegate job. Scope drift,
   * receipt checks, rejection and the audit path are the same for both.
   */
  decideGateApproval(
    runId: string, stepKey: string, decision: 'approved' | 'rejected', receipt: GateVerificationReceipt,
    options: { onApprove?: 'settle' | 'resume' } = {},
  ): WorkflowStepRecord {
    assertValidReceipt(decision, receipt);
    const resume = options.onApprove === 'resume';
    const step = this.step(runId, stepKey);
    if (step.status !== 'waiting_approval') {
      throw new WorkflowStepConflictError('Only a step waiting for approval can be decided');
    }
    const now = new Date().toISOString();
    const outcome: 'ok' | 'drift' | 'no_open' = this.db.transaction((): 'ok' | 'drift' | 'no_open' => {
      const open = this.db.prepare(`
        SELECT * FROM approvals WHERE run_id = ? AND step_id = ? AND decision = 'requested'
      `).get(runId, step.id) as ApprovalRow | undefined;
      if (open === undefined) return 'no_open';
      // Scope binding: the run must still be the run the gate froze. A drifted approval revokes in place.
      if (open.bound_frozen_sha256 !== null) {
        const current = (this.db.prepare('SELECT frozen_sha256 FROM workflow_runs WHERE id = ?')
          .get(runId) as { frozen_sha256: string | null }).frozen_sha256;
        if (current !== open.bound_frozen_sha256) {
          this.db.prepare(`
            UPDATE approvals SET decision = 'revoked', reason = '范围漂移：运行冻结摘要与审批绑定不一致'
            WHERE id = ?
          `).run(open.id);
          this.appendEvent(runId, step.id, 'engine', 'approval_revoked', {
            approval: open.id, reason: '范围漂移：运行冻结摘要与审批绑定不一致',
            bound: open.bound_frozen_sha256, current,
          }, now);
          return 'drift';
        }
      }
      const eventSeq = this.appendEvent(runId, step.id, 'human',
        decision === 'approved' ? 'gate_approved' : 'gate_rejected',
        {
          key: stepKey, actor: receipt.actor,
          receipt: { event: receipt.event, actor: receipt.actor, proof: receipt.proof, summary: receipt.summary },
        }, now);
      this.db.prepare(`
        UPDATE approvals SET decision = ?, actor = ?, verified_by = ?, verification_json = ?,
          evidence_event_seq = ?, external_issue_number = COALESCE(?, external_issue_number)
        WHERE id = ?
      `).run(
        decision, receipt.actor, receipt.actor, JSON.stringify(receipt), eventSeq,
        receipt.issue_number, open.id,
      );
      if (decision === 'approved' && resume) {
        // An agent authorization gate's approval only releases the step: the walk re-enters a running
        // step through its settlement scan, which now finds the approved row and delegates.
        this.db.prepare(`
          UPDATE workflow_steps SET status = 'running' WHERE id = ?
        `).run(step.id);
        this.db.prepare("UPDATE workflow_runs SET status = 'running' WHERE id = ?").run(runId);
      } else if (decision === 'approved') {
        // The person's approval IS the gate's work: the step completes, the run resumes.
        this.db.prepare(`
          UPDATE workflow_steps SET status = 'succeeded', finished_at = ? WHERE id = ?
        `).run(now, step.id);
        this.db.prepare("UPDATE workflow_runs SET status = 'running' WHERE id = ?").run(runId);
      } else {
        this.db.prepare(`
          UPDATE workflow_steps SET status = 'failed', error = '审批拒绝', finished_at = ? WHERE id = ?
        `).run(now, step.id);
        this.db.prepare(`
          UPDATE workflow_runs SET status = 'failed', finished_at = ? WHERE id = ?
        `).run(now, runId);
      }
      return 'ok';
    }).immediate();
    if (outcome === 'drift') throw new ApprovalScopeDriftError();
    if (outcome === 'no_open') throw new WorkflowStepConflictError();
    return this.step(runId, stepKey);
  }

  /**
   * A run succeeded when every step is succeeded or skipped — and the run itself is still live. The status
   * guard is the park×advance race's answer (WB-019): an in-flight advance can settle the last running step
   * after the recovery channel parked the run, but a parked (or failed/cancelled/waiting_approval) run is
   * never flipped to succeeded from here — the park stands until a person disposes of it, and only the
   * recovery resume (which settles a fully-settled run in the same transaction) ends a parked run.
   */
  private settleRunIfComplete(runId: string, now: string): void {
    const open = this.db.prepare(`
      SELECT COUNT(*) AS n FROM workflow_steps WHERE run_id = ? AND status NOT IN ('succeeded','skipped')
    `).get(runId) as { n: number };
    if (open.n !== 0) return;
    const settled = this.db.prepare(`
      UPDATE workflow_runs SET status = 'succeeded', finished_at = ?
      WHERE id = ? AND status IN ('pending','running')
    `).run(now, runId).changes === 1;
    if (settled) this.appendEvent(runId, null, 'engine', 'run_succeeded', {}, now);
  }

  /**
   * The recovery channel's park (WB-019): a running run whose danger finding exists moves to
   * `needs_attention` with the audit event carrying the finding's id. Only a running run parks — a parked
   * run replays untouched, anything else is a conflict — and the guard reads the open finding inside the same
   * transaction, so a finding closed a moment earlier cannot park a run on its way out. A run at
   * needs_attention makes the next advance a no-op success (the engine reads it below), and the recovery
   * worker two-phase-cancels the advance jobs still in flight for it.
   */
  parkRunForRecovery(runId: string, findingId: string, actor: string): WorkflowRunRecord {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    if (typeof findingId !== 'string' || !findingId.trim()) throw new Error('A finding id is required');
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const run = this.db.prepare('SELECT status FROM workflow_runs WHERE id = ?').get(runId) as
        { status: string } | undefined;
      if (run === undefined) throw new Error('Workflow run not found');
      if (run.status === 'needs_attention') return false; // already parked: a replay, not a second park
      if (run.status !== 'running') {
        throw new WorkflowStepConflictError(`只有 running 的运行可停入 needs_attention（当前 ${run.status}）`);
      }
      const openFinding = this.db.prepare(`
        SELECT 1 FROM recovery_operations WHERE status = 'open' AND run_id = ? LIMIT 1
      `).get(runId);
      if (openFinding === undefined) {
        throw new WorkflowStepConflictError('没有引用本运行的打开恢复发现，不允许停入 needs_attention');
      }
      const parked = this.db.prepare(`
        UPDATE workflow_runs SET status = 'needs_attention' WHERE id = ? AND status = 'running'
      `).run(runId).changes === 1;
      if (!parked) return false;
      this.appendEvent(runId, null, 'recovery', 'run_parked_for_recovery',
        { finding: findingId, actor }, now);
      return true;
    }).immediate();
    void changed;
    return this.findRun(runId)!;
  }

  /**
   * The recovery channel's resume: after the human dispositions closed every open finding that referenced the
   * run, it returns to `running` and the next advance walks the DAG from where the crash stopped it. A run
   * with an open finding — or one not parked at all — is a conflict: resume is the last step of a disposal,
   * never a way around an unresolved danger. A run the park×advance race already left fully settled resumes
   * straight to `succeeded` in the same transaction (the engine's own settle semantics; the settle guard keeps
   * the park intact until exactly this moment) — no advance is needed for a run with nothing left to do.
   */
  resumeRunAfterRecovery(runId: string, actor: string): WorkflowRunRecord {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const run = this.db.prepare('SELECT status FROM workflow_runs WHERE id = ?').get(runId) as
        { status: string } | undefined;
      if (run === undefined) throw new Error('Workflow run not found');
      if (run.status !== 'needs_attention') {
        throw new WorkflowStepConflictError(`只有 needs_attention 的运行可恢复（当前 ${run.status}）`);
      }
      const openFinding = this.db.prepare(`
        SELECT 1 FROM recovery_operations WHERE status = 'open' AND run_id = ? LIMIT 1
      `).get(runId);
      if (openFinding !== undefined) {
        throw new WorkflowStepConflictError('仍有打开的恢复发现引用本运行，先完成人工处置再恢复');
      }
      const resumed = this.db.prepare(`
        UPDATE workflow_runs SET status = 'running' WHERE id = ? AND status = 'needs_attention'
      `).run(runId).changes === 1;
      if (!resumed) return false;
      this.appendEvent(runId, null, 'recovery', 'run_resumed_after_recovery', { actor }, now);
      this.settleRunIfComplete(runId, now);
      return true;
    }).immediate();
    void changed;
    return this.findRun(runId)!;
  }

  /**
   * Deletes one terminal run (REQ-47) in a single transaction that unbinds every RESTRICT reference in the
   * approved order: the scheduler's two execution pointers go NULL first, then the run's recovery findings,
   * then its approval rows, then its bound jobs (a terminal run's execution machinery, any state), and the
   * run row itself goes last under a terminal-state CAS. The steps and the run's execution-event stream go
   * with it by CASCADE. The scheduler task itself survives — its audit history is the trail a reader keeps.
   * A non-terminal run — needs_attention included — refuses: the park is the recovery channel's human
   * disposition trap, and deletion is not a disposition.
   */
  deleteRun(runId: string): boolean {
    const run = this.db.prepare('SELECT id, status FROM workflow_runs WHERE id = ?').get(runId) as
      { id: string; status: WorkflowRunRecord['status'] } | undefined;
    if (run === undefined) return false;
    if (!TERMINAL_RUN_STATES.includes(run.status as (typeof TERMINAL_RUN_STATES)[number])) {
      throw new WorkflowStepConflictError(
        `运行状态为 ${run.status},不可删除;仅终态(succeeded/failed/cancelled)运行可删除,needs_attention 请走受控恢复出口`);
    }
    this.db.transaction((): void => {
      // last_dispatched_at 随 execution_job_id 一并置空(schema CHECK:派发时刻只在执行作业存在时为真)。
      this.db.prepare(`
        UPDATE scheduler_tasks SET workflow_run_id = NULL, execution_job_id = NULL, last_dispatched_at = NULL
        WHERE workflow_run_id = ?
      `).run(runId);
      this.db.prepare('DELETE FROM recovery_operations WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM approvals WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM jobs WHERE workflow_run_id = ?').run(runId);
      const changed = this.db.prepare(`
        DELETE FROM workflow_runs WHERE id = ? AND status IN ('succeeded','failed','cancelled')
      `).run(runId).changes === 1;
      if (!changed) throw new WorkflowStepConflictError('运行状态在读取后发生变化,不可删除');
    }).immediate();
    return true;
  }

  /**
   * The batch shape of `deleteRun` (REQ-47): every terminal run created before `before`, the same transaction
   * order set-ized with `IN (SELECT id FROM workflow_runs …)` subqueries, the run rows themselves removed by a
   * plain DELETE (the set is already terminal-filtered). `statuses` may narrow the set; anything outside the
   * terminal states — or an empty list — is refused. Returns the deleted count.
   */
  purgeRunsTerminal(before: string, statuses: readonly WorkflowRunRecord['status'][] = [...TERMINAL_RUN_STATES]): number {
    const set = [...new Set(statuses)];
    if (set.length === 0 ||
        set.some(status => !TERMINAL_RUN_STATES.includes(status as (typeof TERMINAL_RUN_STATES)[number]))) {
      throw new WorkflowStepConflictError('批量清理只接受终态运行状态(succeeded/failed/cancelled)');
    }
    const list = set.map(status => `'${status}'`).join(',');
    const selectIds = `
      SELECT id FROM workflow_runs WHERE status IN (${list}) AND created_at < ?
    `;
    return this.db.transaction((): number => {
      this.db.prepare(`
        UPDATE scheduler_tasks SET workflow_run_id = NULL, execution_job_id = NULL, last_dispatched_at = NULL
        WHERE workflow_run_id IN (${selectIds})
      `).run(before);
      this.db.prepare(`DELETE FROM recovery_operations WHERE run_id IN (${selectIds})`).run(before);
      this.db.prepare(`DELETE FROM approvals WHERE run_id IN (${selectIds})`).run(before);
      this.db.prepare(`DELETE FROM jobs WHERE workflow_run_id IN (${selectIds})`).run(before);
      return this.db.prepare(`
        DELETE FROM workflow_runs WHERE status IN (${list}) AND created_at < ?
      `).run(before).changes;
    }).immediate();
  }

  /**
   * Deletes one decided approval row (REQ-47) and records the removal on its run's event stream through the
   * engine's own append channel — actor and decision in the payload, the redaction layer over it as over every
   * other write. A requested row refuses (the channel guard): deletion is not a decision. An approved row of a
   * still-live run refuses (the replay guard). A rejected/revoked row — and an approved row whose run has gone
   * terminal — goes with its audit line.
   */
  deleteApproval(approvalId: string, actor: string): boolean {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as
      ApprovalRow | undefined;
    if (row === undefined) return false;
    if (row.decision === 'requested') throw new ApprovalChannelGuardError();
    if (row.decision === 'approved') {
      const run = this.db.prepare('SELECT status FROM workflow_runs WHERE id = ?').get(row.run_id) as
        { status: string } | undefined;
      if (run !== undefined && !TERMINAL_RUN_STATES.includes(run.status as (typeof TERMINAL_RUN_STATES)[number])) {
        throw new ApprovalReplayGuardError();
      }
    }
    this.db.transaction((): void => {
      const changed = this.db.prepare('DELETE FROM approvals WHERE id = ?').run(approvalId).changes === 1;
      if (!changed) throw new WorkflowStepConflictError('审批行在读取后发生变化,不可删除');
      this.appendEvent(row.run_id, row.step_id, 'engine', 'approval_removed',
        { approval: approvalId, decision: row.decision, actor }, new Date().toISOString());
    }).immediate();
    return true;
  }

  /**
   * The batch shape of `deleteApproval` (REQ-47): only decided rejected/revoked rows created before `before` —
   * never approved (the replay protection) and never requested (the channel guard). Every affected run keeps
   * its audit: the deleted rows are grouped by their run and one summary `approval_removed` event per run is
   * appended through the engine's own channel (count plus the id/decision list) — a per-row event over a purge
   * would amplify the write for history that left the queue by one decision each. `statuses` may narrow the
   * set within rejected/revoked; `approved`/`requested` — or an empty list — is refused.
   */
  purgeApprovalsDecided(
    before: string, statuses: readonly ApprovalDecision[] = ['rejected', 'revoked'],
  ): number {
    const set = [...new Set(statuses)];
    const allowed: readonly ApprovalDecision[] = ['rejected', 'revoked'];
    if (set.length === 0 || set.some(decision => !allowed.includes(decision))) {
      throw new ApprovalChannelGuardError('批量清理只接受已决状态(rejected/revoked),approved/requested 永不进入批量通道');
    }
    const list = set.map(decision => `'${decision}'`).join(',');
    return this.db.transaction((): number => {
      const rows = this.db.prepare(`
        SELECT id, run_id, step_id, decision FROM approvals
        WHERE decision IN (${list}) AND created_at < ? ORDER BY rowid ASC
      `).all(before) as Array<Pick<ApprovalRow, 'id' | 'run_id' | 'step_id' | 'decision'>>;
      if (rows.length === 0) return 0;
      const changed = this.db.prepare(`
        DELETE FROM approvals WHERE decision IN (${list}) AND created_at < ?
      `).run(before).changes;
      if (changed !== rows.length) {
        throw new WorkflowStepConflictError('审批行在读取与删除之间发生变化,清理中止');
      }
      const now = new Date().toISOString();
      const byRun = new Map<string, Array<Pick<ApprovalRow, 'id' | 'decision'>>>();
      for (const row of rows) {
        const group = byRun.get(row.run_id) ?? [];
        group.push({ id: row.id, decision: row.decision });
        byRun.set(row.run_id, group);
      }
      for (const [runId, group] of byRun) {
        this.appendEvent(runId, null, 'engine', 'approval_removed',
          { batch: true, count: group.length, approvals: group }, now);
      }
      return changed;
    }).immediate();
  }

  /** One step of a run, by its key. */
  step(runId: string, stepKey: string): WorkflowStepRecord {
    const row = this.db.prepare(`${SELECT_STEPS} WHERE s.run_id = ? AND s.step_key = ?`)
      .get(runId, stepKey) as StepRow | undefined;
    if (row === undefined) throw new Error('Workflow step not found');
    return stepOf(row);
  }

  /** The steps a run may start next: pending, every dependency succeeded or skipped. */
  readySteps(runId: string): string[] {
    const steps = this.stepsOf(runId).map(step => ({
      key: step.step_key, dependsOn: step.depends_on, state: step.status,
    }));
    return readyStepKeys(steps);
  }

  appendEvent(runId: string, stepId: string | null, source: string, eventType: string,
    payload: Record<string, unknown>, occurredAt: string, projectId: string | null = null): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM execution_events WHERE run_id = ?')
      .get(runId) as { seq: number };
    const seq = row.seq + 1;
    // The engine's and the person's words pass the same redaction layer every other writer uses: a credential
    // under a denied key never reaches the audit, whatever wrote the event.
    const redacted = redactPayload(payload);
    this.db.prepare(`
      INSERT INTO execution_events(id, run_id, step_id, project_id, seq, source, event_type, payload_json, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), runId, stepId, projectId, seq, source, eventType, JSON.stringify(redacted), occurredAt);
    return seq;
  }

}

function approvalOf(row: ApprovalRow): ApprovalRecord {
  let verification: Record<string, unknown> | null = null;
  if (row.verification_json !== null) {
    try {
      const parsed: unknown = JSON.parse(row.verification_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        verification = parsed as Record<string, unknown>;
      }
    } catch { /* as everywhere: a corrupted payload reads as null, the row itself is still served */ }
  }
  const { verification_json, ...rest } = row;
  return { ...rest, verification };
}

/**
 * The receipt check every gate decision passes before the repository writes anything: a receipt is an object
 * from the hulane MCP channel, `verified` true, a named event, an actor a GitHub login names, and — for an
 * approval — the proof text in exactly the shape hulane's comment check requires. A fabricated or malformed
 * receipt is refused here, at the only door the approvals table has.
 */
function assertValidReceipt(decision: 'approved' | 'rejected', receipt: GateVerificationReceipt): void {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    throw new Error('无效核验回执：缺少回执对象');
  }
  const row = receipt as unknown as Record<string, unknown>;
  if (row.source !== 'hulane_mcp') throw new Error('无效核验回执：回执必须来自 hulane-control 核验通道');
  if (row.verified !== true) throw new Error('无效核验回执：回执未标记 verified');
  if (typeof row.event !== 'string' || !row.event.trim() || row.event.length > 100) {
    throw new Error('无效核验回执：缺少核验事件');
  }
  if (decision === 'approved' && row.event !== 'approve_requirement') {
    throw new Error('无效核验回执：批准决策的核验事件必须是 approve_requirement');
  }
  if (typeof row.actor !== 'string' || !row.actor.trim() || row.actor.length > 100) {
    throw new Error('无效核验回执：缺少核验登录名');
  }
  const issue = row.issue_number;
  const issueOk = issue === null ||
    (typeof issue === 'number' && Number.isSafeInteger(issue) && issue >= 1);
  if (!issueOk) throw new Error('无效核验回执：Issue 号不合法');
  const proofOk = row.proof === null ||
    (typeof row.proof === 'string' && APPROVAL_PROOF_PATTERN.test(row.proof));
  if (!proofOk) throw new Error('无效核验回执：proof 与审批证明文本形状不匹配');
  if (decision === 'approved' && typeof row.proof !== 'string') {
    throw new Error('无效核验回执：批准决策必须携带已核验的 proof');
  }
  if (typeof row.summary !== 'string' || row.summary.length > 2000) {
    throw new Error('无效核验回执：缺少回执摘要');
  }
}

/** The gate kind the step's payload names, or the plain `approval` the template writes. */
function gateKindOf(step: WorkflowStepRecord): string | null {
  const kind = (step.payload as { gate_kind?: unknown }).gate_kind;
  return typeof kind === 'string' && kind.trim() && kind.length <= 100 ? kind : null;
}

/** The registered target repository of the run's project: its origin URL, or its local root as a fallback. */
function targetRepositoryOf(db: Sqlite.Database, workItemId: string): string | null {
  const row = db.prepare(`
    SELECT p.remote_url AS remote, p.repo_root AS root FROM work_items w
    JOIN projects p ON p.id = w.project_id WHERE w.id = ?
  `).get(workItemId) as { remote: string | null; root: string } | undefined;
  if (row === undefined) return null;
  return row.remote ?? row.root;
}

/** The registered default branch of the run's project. */
function targetBranchOf(db: Sqlite.Database, workItemId: string): string | null {
  const row = db.prepare(`
    SELECT p.default_branch AS branch FROM work_items w
    JOIN projects p ON p.id = w.project_id WHERE w.id = ?
  `).get(workItemId) as { branch: string | null } | undefined;
  return row?.branch ?? null;
}

/** The timestamp shape the `expires_at` CHECK allows, applied before a write too. */
function approvalsTimestamp(value: string): boolean {
  return /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})/.test(value);
}
