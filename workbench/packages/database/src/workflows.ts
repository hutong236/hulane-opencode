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
    if (['succeeded', 'failed', 'cancelled'].includes(run.status)) {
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
   * a rejection fails it — the run stops, successors stay pending.
   */
  requestGateApproval(runId: string, stepKey: string): { step: WorkflowStepRecord; approvalId: string } {
    const step = this.step(runId, stepKey);
    if (step.status !== 'running') throw new WorkflowStepConflictError('Only a running gate can ask for approval');
    const now = new Date().toISOString();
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
        INSERT INTO approvals(id, run_id, step_id, decision, actor, created_at) VALUES (?, ?, ?, 'requested', ?, ?)
      `).run(approvalId, runId, step.id, 'engine', now);
      this.appendEvent(runId, step.id, 'engine', 'gate_requested', { key: stepKey }, now);
      return true;
    }).immediate();
    if (!changed) throw new WorkflowStepConflictError();
    return { step: this.step(runId, stepKey), approvalId };
  }

  /** The person's decision on a gate: approve resumes the step; reject fails it and stops the run. */
  decideGateApproval(runId: string, stepKey: string, decision: 'approved' | 'rejected', actor: string): WorkflowStepRecord {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    const step = this.step(runId, stepKey);
    if (step.status !== 'waiting_approval') {
      throw new WorkflowStepConflictError('Only a step waiting for approval can be decided');
    }
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const open = this.db.prepare(`
        SELECT id FROM approvals WHERE run_id = ? AND step_id = ? AND decision = 'requested'
      `).get(runId, step.id) as { id: string } | undefined;
      if (open === undefined) return false;
      this.db.prepare('UPDATE approvals SET decision = ?, actor = ? WHERE id = ?')
        .run(decision, actor, open.id);
      if (decision === 'approved') {
        // The person's approval IS the gate's work: the step completes, the run resumes.
        this.db.prepare(`
          UPDATE workflow_steps SET status = 'succeeded', finished_at = ? WHERE id = ?
        `).run(now, step.id);
        this.db.prepare("UPDATE workflow_runs SET status = 'running' WHERE id = ?").run(runId);
        this.appendEvent(runId, step.id, 'human', 'gate_approved', { key: stepKey, actor }, now);
      } else {
        this.db.prepare(`
          UPDATE workflow_steps SET status = 'failed', error = '审批拒绝', finished_at = ? WHERE id = ?
        `).run(now, step.id);
        this.db.prepare(`
          UPDATE workflow_runs SET status = 'failed', finished_at = ? WHERE id = ?
        `).run(now, runId);
        this.appendEvent(runId, step.id, 'human', 'gate_rejected', { key: stepKey, actor }, now);
      }
      return true;
    }).immediate();
    if (!changed) throw new WorkflowStepConflictError();
    return this.step(runId, stepKey);
  }

  /** A run succeeded when every step is succeeded or skipped. */
  private settleRunIfComplete(runId: string, now: string): void {
    const open = this.db.prepare(`
      SELECT COUNT(*) AS n FROM workflow_steps WHERE run_id = ? AND status NOT IN ('succeeded','skipped')
    `).get(runId) as { n: number };
    if (open.n === 0) {
      this.db.prepare(`
        UPDATE workflow_runs SET status = 'succeeded', finished_at = ? WHERE id = ?
      `).run(now, runId);
      this.appendEvent(runId, null, 'engine', 'run_succeeded', {}, now);
    }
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
