import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';
import { RequirementNotFoundError } from './requirements.js';

export type SubtaskStatus = 'draft' | 'confirmed' | 'queued';

export interface SubtaskRecord {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  /** The requirement version's `content_sha256`, kept on the row: the row alone proves what it was written against. */
  version_sha256: string;
  /** The impact analysis the task came from; its approved candidate is what made this project draftable. */
  analysis_id: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  title: string;
  objective: string;
  boundary: string;
  input_contract: string;
  output_contract: string;
  acceptance: string[];
  execution_order: number;
  risk: string;
  status: SubtaskStatus;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface SubtaskEventRecord {
  id: string;
  subtask_id: string;
  actor: string;
  action: 'created' | 'updated' | 'confirmed' | 'queued' | 'deleted' |
    'dependency_added' | 'dependency_removed';
  detail: Record<string, unknown>;
  created_at: string;
}

export interface SubtaskDraftInput {
  projectId: string;
  title: string;
  objective: string;
  boundary?: string;
  inputContract?: string;
  outputContract?: string;
  acceptance?: readonly string[];
  executionOrder?: number;
  risk?: string;
}

/** The editable fields of a draft; everything left out keeps its stored value. */
export interface SubtaskPatch {
  title?: string;
  objective?: string;
  boundary?: string;
  inputContract?: string;
  outputContract?: string;
  acceptance?: readonly string[];
  executionOrder?: number;
  risk?: string;
}

export interface DispatchRecord {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  dispatch_key: string;
  actor: string;
  created_at: string;
}

interface SubtaskRow extends Omit<SubtaskRecord, 'acceptance'> {
  acceptance_json: string;
}

interface EventRow extends Omit<SubtaskEventRecord, 'detail'> {
  detail_json: string;
}

const MAX_ACCEPTANCE = 20;
const MAX_ACCEPTANCE_LENGTH = 500;

/** A stale revision, or a transition the row's current status does not allow: reload before retrying. */
export class SubtaskConflictError extends Error {
  constructor(message = 'The subtask changed since it was loaded; reload and retry') {
    super(message);
    this.name = 'SubtaskConflictError';
  }
}

/** A dependency that would self-reference, cycle, or a removal other tasks still depend on. */
export class SubtaskDependencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubtaskDependencyError';
  }
}

function subtaskOf(row: SubtaskRow): SubtaskRecord {
  const { acceptance_json, ...rest } = row;
  let acceptance: string[] = [];
  try {
    const parsed: unknown = JSON.parse(acceptance_json);
    if (Array.isArray(parsed)) acceptance = parsed.filter(item => typeof item === 'string');
  } catch { /* a corrupted list reads as empty; the row itself is still served */ }
  return { ...rest, acceptance };
}

function eventOf(row: EventRow): SubtaskEventRecord {
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.detail_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  } catch { /* as above */ }
  return { ...row, detail };
}

function normalizeAcceptance(acceptance: readonly string[] | undefined): string[] {
  if (acceptance === undefined) return [];
  if (!Array.isArray(acceptance) || acceptance.length > MAX_ACCEPTANCE) {
    throw new Error(`A subtask carries at most ${MAX_ACCEPTANCE} acceptance criteria`);
  }
  return acceptance.map(item => {
    if (typeof item !== 'string' || !item.trim()) throw new Error('An acceptance criterion must be non-empty text');
    if (item.length > MAX_ACCEPTANCE_LENGTH) throw new Error('An acceptance criterion exceeds 500 characters');
    return item;
  });
}

function text(field: string, value: string | undefined, max: number): string {
  if (value === undefined) return '';
  if (typeof value !== 'string') throw new Error(`${field} must be text`);
  if (value.length > max) throw new Error(`${field} exceeds ${max} characters`);
  return value;
}

/**
 * The requirement subtasks of WB-008: a requirement version's approved impact candidates split into per-project
 * work packages a person owns. Every row is bound to one immutable requirement version and carries that version's
 * content hash, so a task alone proves what it was written against. `draft` is the person's working state and is
 * invisible to any runner; only a recorded dispatch — one idempotency key per batch, replayed to the same stored
 * result — moves drafts to `confirmed`; `queued` is the handover a later execution stage reads.
 */
export class SubtaskRepository {
  constructor(private readonly db: Sqlite.Database) {}

  /**
   * Drafts one subtask per given input, for one requirement version. A project may only be drafted when its
   * impact candidate for this version's analysis is approved — the person's review is what authorizes a task.
   * A project that already has a subtask on this version is left untouched, so drafting twice adds nothing.
   */
  draft(
    requirementId: string, versionId: string, drafts: readonly SubtaskDraftInput[], actor: string,
  ): { subtasks: SubtaskRecord[]; created: number } {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    const version = this.db.prepare(
      'SELECT id, requirement_id, content_sha256 FROM requirement_versions WHERE id = ?',
    ).get(versionId) as { id: string; requirement_id: string; content_sha256: string } | undefined;
    if (!version || version.requirement_id !== requirementId) throw new RequirementNotFoundError();
    const analysis = this.db.prepare(
      'SELECT id FROM impact_analyses WHERE requirement_version_id = ?',
    ).get(versionId) as { id: string } | undefined;
    if (!analysis) throw new Error('This requirement version has no impact analysis to draw tasks from');
    const approved = new Set((this.db.prepare(
      "SELECT project_id FROM impact_candidates WHERE analysis_id = ? AND status = 'approved'",
    ).all(analysis.id) as Array<{ project_id: string }>).map(row => row.project_id));
    const existing = new Set((this.db.prepare(
      'SELECT project_id FROM requirement_subtasks WHERE requirement_version_id = ?',
    ).all(versionId) as Array<{ project_id: string }>).map(row => row.project_id));

    let created = 0;
    const now = new Date().toISOString();
    this.db.transaction((): void => {
      const insert = this.db.prepare(`
        INSERT INTO requirement_subtasks(
          id, requirement_id, requirement_version_id, version_sha256, analysis_id, project_id,
          title, objective, boundary, input_contract, output_contract, acceptance_json,
          execution_order, risk, status, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 1, ?, ?)
      `);
      const event = this.db.prepare(`
        INSERT INTO requirement_subtask_events(id, subtask_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, 'created', ?, ?)
      `);
      for (const draft of drafts) {
        if (typeof draft.projectId !== 'string' || !draft.projectId) throw new Error('A draft names a project');
        if (!approved.has(draft.projectId)) {
          throw new Error('Only an approved impact candidate can be drafted into a subtask');
        }
        if (existing.has(draft.projectId)) continue;
        if (typeof draft.title !== 'string' || !draft.title.trim() || draft.title.length > 200) {
          throw new Error('A subtask title is 1–200 characters');
        }
        if (typeof draft.objective !== 'string' || !draft.objective.trim() || draft.objective.length > 2000) {
          throw new Error('A subtask objective is 1–2000 characters');
        }
        const order = draft.executionOrder ?? 0;
        if (!Number.isSafeInteger(order) || order < 0) throw new Error('executionOrder must be a non-negative integer');
        const id = randomUUID();
        insert.run(
          id, requirementId, versionId, version.content_sha256, analysis.id, draft.projectId,
          draft.title, draft.objective, text('boundary', draft.boundary, 2000),
          text('inputContract', draft.inputContract, 2000), text('outputContract', draft.outputContract, 2000),
          JSON.stringify(normalizeAcceptance(draft.acceptance)), order, text('risk', draft.risk, 1000), now, now,
        );
        event.run(randomUUID(), id, actor, JSON.stringify({ analysis_id: analysis.id }), now);
        existing.add(draft.projectId);
        created++;
      }
    }).immediate();
    return { subtasks: this.ofVersion(versionId), created };
  }

  find(subtaskId: string): SubtaskRecord | null {
    const row = this.row(subtaskId);
    return row ? subtaskOf(row) : null;
  }

  /** A requirement's subtasks across all its versions, oldest first. */
  list(requirementId: string): SubtaskRecord[] {
    return (this.db.prepare(`
      SELECT s.*, p.slug AS project_slug, p.name AS project_name
      FROM requirement_subtasks s JOIN projects p ON p.id = s.project_id
      WHERE s.requirement_id = ?
      ORDER BY s.created_at ASC, s.rowid ASC
    `).all(requirementId) as SubtaskRow[]).map(subtaskOf);
  }

  /** One version's subtasks, in planned execution order. */
  ofVersion(versionId: string): SubtaskRecord[] {
    return (this.db.prepare(`
      SELECT s.*, p.slug AS project_slug, p.name AS project_name
      FROM requirement_subtasks s JOIN projects p ON p.id = s.project_id
      WHERE s.requirement_version_id = ?
      ORDER BY s.execution_order ASC, s.rowid ASC
    `).all(versionId) as SubtaskRow[]).map(subtaskOf);
  }

  /**
   * The only list a runner may ever read: confirmed and queued tasks of one version, in execution order. A draft —
   * anything a person has not confirmed — is absent here by construction, not by convention.
   */
  dispatchableOfVersion(versionId: string): SubtaskRecord[] {
    return (this.db.prepare(`
      SELECT s.*, p.slug AS project_slug, p.name AS project_name
      FROM requirement_subtasks s JOIN projects p ON p.id = s.project_id
      WHERE s.requirement_version_id = ? AND s.status IN ('confirmed','queued')
      ORDER BY s.execution_order ASC, s.rowid ASC
    `).all(versionId) as SubtaskRow[]).map(subtaskOf);
  }

  /** Edits a draft's fields. A confirmed or queued task is frozen: delete and re-draft instead. */
  update(
    subtaskId: string, expectedRevision: number, patch: SubtaskPatch, actor: string,
  ): SubtaskRecord {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive integer');
    }
    const row = this.row(subtaskId);
    if (!row) throw new Error('Subtask not found');
    if (row.status !== 'draft') throw new SubtaskConflictError('A confirmed or queued subtask is frozen');
    if (patch.title !== undefined &&
        (typeof patch.title !== 'string' || !patch.title.trim() || patch.title.length > 200)) {
      throw new Error('A subtask title is 1–200 characters');
    }
    if (patch.objective !== undefined &&
        (typeof patch.objective !== 'string' || !patch.objective.trim() || patch.objective.length > 2000)) {
      throw new Error('A subtask objective is 1–2000 characters');
    }
    const order = patch.executionOrder ?? row.execution_order;
    if (!Number.isSafeInteger(order) || order < 0) throw new Error('executionOrder must be a non-negative integer');
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const result = this.db.prepare(`
        UPDATE requirement_subtasks SET
          title = ?, objective = ?, boundary = ?, input_contract = ?, output_contract = ?,
          acceptance_json = ?, execution_order = ?, risk = ?, revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ? AND status = 'draft'
      `).run(
        patch.title ?? row.title, patch.objective ?? row.objective,
        text('boundary', patch.boundary ?? row.boundary, 2000),
        text('inputContract', patch.inputContract ?? row.input_contract, 2000),
        text('outputContract', patch.outputContract ?? row.output_contract, 2000),
        JSON.stringify(normalizeAcceptance(patch.acceptance ?? subtaskOf(row).acceptance)),
        order, text('risk', patch.risk ?? row.risk, 1000), now, subtaskId, expectedRevision,
      );
      if (result.changes !== 1) return false;
      this.db.prepare(`
        INSERT INTO requirement_subtask_events(id, subtask_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, 'updated', ?, ?)
      `).run(randomUUID(), subtaskId, actor, JSON.stringify({ fields: Object.keys(patch) }), now);
      return true;
    }).immediate();
    if (!changed) throw new SubtaskConflictError();
    return this.find(subtaskId)!;
  }

  /**
   * The dispatch: one idempotency key moves a batch of drafts to `confirmed`. A replay of the same key on the same
   * version returns the stored dispatch and its subtasks untouched — a double click generates nothing twice. Each
   * row carries its own expected revision, so a concurrent edit fails the whole dispatch before anything lands.
   */
  dispatch(
    requirementId: string, versionId: string, dispatchKey: string,
    tasks: ReadonlyArray<{ subtaskId: string; expectedRevision: number }>, actor: string,
  ): { dispatch: DispatchRecord; subtasks: SubtaskRecord[]; replayed: boolean } {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    if (typeof dispatchKey !== 'string' || dispatchKey.length < 8 || dispatchKey.length > 128) {
      throw new Error('A dispatch key is 8–128 characters');
    }
    if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('A dispatch confirms at least one subtask');
    const version = this.db.prepare(
      'SELECT id, requirement_id FROM requirement_versions WHERE id = ?',
    ).get(versionId) as { id: string; requirement_id: string } | undefined;
    if (!version || version.requirement_id !== requirementId) throw new RequirementNotFoundError();

    const stored = this.storedDispatch(versionId, dispatchKey);
    if (stored) return { dispatch: stored, subtasks: this.dispatchSubtasks(stored.id), replayed: true };

    const ids = new Set(tasks.map(task => task.subtaskId));
    if (ids.size !== tasks.length) throw new Error('A dispatch names each subtask once');
    const now = new Date().toISOString();
    const dispatchId = randomUUID();
    try {
      this.db.transaction((): void => {
        const confirm = this.db.prepare(`
          UPDATE requirement_subtasks SET status = 'confirmed', revision = revision + 1, updated_at = ?
          WHERE id = ? AND revision = ? AND requirement_version_id = ? AND status = 'draft'
        `);
        const event = this.db.prepare(`
          INSERT INTO requirement_subtask_events(id, subtask_id, actor, action, detail_json, created_at)
          VALUES (?, ?, ?, 'confirmed', ?, ?)
        `);
        for (const task of tasks) {
          if (!Number.isSafeInteger(task.expectedRevision) || task.expectedRevision < 1) {
            throw new Error('expectedRevision must be a positive integer');
          }
          const changed = confirm.run(now, task.subtaskId, task.expectedRevision, versionId).changes === 1;
          if (!changed) throw new SubtaskConflictError();
          event.run(randomUUID(), task.subtaskId, actor, JSON.stringify({ dispatch_key: dispatchKey }), now);
        }
        this.db.prepare(`
          INSERT INTO requirement_dispatches(id, requirement_id, requirement_version_id, dispatch_key, actor, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(dispatchId, requirementId, versionId, dispatchKey, actor, now);
        const link = this.db.prepare(
          'INSERT INTO requirement_dispatch_subtasks(dispatch_id, subtask_id) VALUES (?, ?)',
        );
        for (const task of tasks) link.run(dispatchId, task.subtaskId);
      }).immediate();
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        // A concurrent dispatch won the key; its stored result is what both callers see.
        const winner = this.storedDispatch(versionId, dispatchKey)!;
        return { dispatch: winner, subtasks: this.dispatchSubtasks(winner.id), replayed: true };
      }
      throw error;
    }
    return { dispatch: this.findDispatch(dispatchId)!, subtasks: this.dispatchSubtasks(dispatchId), replayed: false };
  }

  /**
   * Hands a confirmed task to the later execution stage. A draft cannot be queued. The handover is also
   * the moment the execution domain gets its binding row: one `work_items` insert in the same immediate
   * transaction as the CAS — `external_key` is the subtask id (never a REQ-x ticket number, which belongs
   * to the WB-009 link tables), `payload_json` carries the source subtask and its title, and a failed CAS
   * rolls the whole transaction back, so a repeated or stale queue never yields a second row.
   */
  queue(subtaskId: string, expectedRevision: number, actor: string): SubtaskRecord {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive integer');
    }
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const result = this.db.prepare(`
        UPDATE requirement_subtasks SET status = 'queued', revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ? AND status = 'confirmed'
      `).run(now, subtaskId, expectedRevision);
      if (result.changes !== 1) return false;
      this.db.prepare(`
        INSERT INTO requirement_subtask_events(id, subtask_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, 'queued', '{}', ?)
      `).run(randomUUID(), subtaskId, actor, now);
      // The queued row itself is the handover record for the execution domain.
      const source = this.db.prepare(
        'SELECT project_id, requirement_version_id, title FROM requirement_subtasks WHERE id = ?',
      ).get(subtaskId) as { project_id: string; requirement_version_id: string; title: string };
      this.db.prepare(`
        INSERT INTO work_items(
          id, project_id, requirement_version_id, external_key, status, payload_json,
          revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'queued', ?, 1, ?, ?)
      `).run(
        randomUUID(), source.project_id, source.requirement_version_id, subtaskId,
        JSON.stringify({ subtask_id: subtaskId, title: source.title }), now, now,
      );
      return true;
    }).immediate();
    if (!changed) throw new SubtaskConflictError();
    return this.find(subtaskId)!;
  }

  /** Orders one task after another of the same version. A cycle — including self-reference — is refused. */
  depend(subtaskId: string, dependsOnId: string, actor: string): void {
    if (subtaskId === dependsOnId) throw new SubtaskDependencyError('A subtask cannot depend on itself');
    const one = this.row(subtaskId);
    const other = this.row(dependsOnId);
    if (!one || !other || one.requirement_version_id !== other.requirement_version_id) {
      throw new SubtaskDependencyError('A dependency links two subtasks of the same requirement version');
    }
    if (this.dependsOn(subtaskId, dependsOnId)) return; // already recorded: a repeated request adds nothing
    // Walk downstream from the would-be dependency; reaching the dependent again would close a cycle.
    const reached = new Set<string>([dependsOnId]);
    const frontier = [dependsOnId];
    while (frontier.length > 0) {
      const current = frontier.pop()!;
      for (const next of (this.db.prepare(
        'SELECT depends_on_id FROM requirement_subtask_dependencies WHERE subtask_id = ?',
      ).all(current) as Array<{ depends_on_id: string }>).map(row => row.depends_on_id)) {
        if (next === subtaskId) throw new SubtaskDependencyError('That dependency would close a cycle');
        if (!reached.has(next)) { reached.add(next); frontier.push(next); }
      }
    }
    const now = new Date().toISOString();
    this.db.transaction((): void => {
      this.db.prepare(`
        INSERT INTO requirement_subtask_dependencies(subtask_id, depends_on_id, created_at) VALUES (?, ?, ?)
      `).run(subtaskId, dependsOnId, now);
      this.db.prepare(`
        INSERT INTO requirement_subtask_events(id, subtask_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, 'dependency_added', ?, ?)
      `).run(randomUUID(), subtaskId, actor, JSON.stringify({ depends_on: dependsOnId }), now);
    }).immediate();
  }

  undepend(subtaskId: string, dependsOnId: string, actor: string): void {
    const now = new Date().toISOString();
    const removed = this.db.transaction((): boolean => {
      const result = this.db.prepare(
        'DELETE FROM requirement_subtask_dependencies WHERE subtask_id = ? AND depends_on_id = ?',
      ).run(subtaskId, dependsOnId);
      if (result.changes !== 1) return false;
      this.db.prepare(`
        INSERT INTO requirement_subtask_events(id, subtask_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, 'dependency_removed', ?, ?)
      `).run(randomUUID(), subtaskId, actor, JSON.stringify({ depends_on: dependsOnId }), now);
      return true;
    }).immediate();
    if (!removed) throw new SubtaskDependencyError('That dependency is not recorded');
  }

  dependenciesOf(subtaskId: string): SubtaskRecord[] {
    return (this.db.prepare(`
      SELECT s.*, p.slug AS project_slug, p.name AS project_name
      FROM requirement_subtask_dependencies d
      JOIN requirement_subtasks s ON s.id = d.depends_on_id
      JOIN projects p ON p.id = s.project_id
      WHERE d.subtask_id = ? ORDER BY s.execution_order ASC, s.rowid ASC
    `).all(subtaskId) as SubtaskRow[]).map(subtaskOf);
  }

  /** The tasks that cannot be deleted while this one exists. */
  dependentsOf(subtaskId: string): SubtaskRecord[] {
    return (this.db.prepare(`
      SELECT s.*, p.slug AS project_slug, p.name AS project_name
      FROM requirement_subtask_dependencies d
      JOIN requirement_subtasks s ON s.id = d.subtask_id
      JOIN projects p ON p.id = s.project_id
      WHERE d.depends_on_id = ? ORDER BY s.execution_order ASC, s.rowid ASC
    `).all(subtaskId) as SubtaskRow[]).map(subtaskOf);
  }

  /** Removes a draft or a confirmed task. A queued task is beyond editing, and a depended-on task must go last. */
  remove(subtaskId: string): boolean {
    const row = this.row(subtaskId);
    if (!row) return false;
    if (row.status === 'queued') throw new SubtaskConflictError('A queued subtask is handed over and cannot be removed');
    const dependedOn = (this.db.prepare(
      'SELECT COUNT(*) AS n FROM requirement_subtask_dependencies WHERE depends_on_id = ?',
    ).get(subtaskId) as { n: number }).n;
    if (dependedOn > 0) {
      throw new SubtaskDependencyError('Other subtasks depend on this one; remove those dependencies first');
    }
    return this.db.prepare('DELETE FROM requirement_subtasks WHERE id = ?').run(subtaskId).changes === 1;
  }

  /** The approval history of one task, oldest first. */
  eventsOf(subtaskId: string): SubtaskEventRecord[] {
    return (this.db.prepare(
      'SELECT * FROM requirement_subtask_events WHERE subtask_id = ? ORDER BY created_at ASC, rowid ASC',
    ).all(subtaskId) as EventRow[]).map(eventOf);
  }

  findDispatch(dispatchId: string): DispatchRecord | null {
    return (this.db.prepare('SELECT * FROM requirement_dispatches WHERE id = ?').get(dispatchId) ?? null) as
      DispatchRecord | null;
  }

  /** The dispatch a version and key already have, if any — the replay target. */
  storedDispatch(versionId: string, dispatchKey: string): DispatchRecord | null {
    return (this.db.prepare(
      'SELECT * FROM requirement_dispatches WHERE requirement_version_id = ? AND dispatch_key = ?',
    ).get(versionId, dispatchKey) ?? null) as DispatchRecord | null;
  }

  /** A dispatch's tasks, in the order the dispatch named them. */
  dispatchSubtasks(dispatchId: string): SubtaskRecord[] {
    const rows = this.db.prepare(`
      SELECT s.*, p.slug AS project_slug, p.name AS project_name
      FROM requirement_dispatch_subtasks ds
      JOIN requirement_subtasks s ON s.id = ds.subtask_id
      JOIN projects p ON p.id = s.project_id
      WHERE ds.dispatch_id = ? ORDER BY ds.rowid ASC
    `).all(dispatchId) as SubtaskRow[];
    return rows.map(subtaskOf);
  }

  private row(subtaskId: string): SubtaskRow | undefined {
    return this.db.prepare(`
      SELECT s.*, p.slug AS project_slug, p.name AS project_name
      FROM requirement_subtasks s JOIN projects p ON p.id = s.project_id
      WHERE s.id = ?
    `).get(subtaskId) as SubtaskRow | undefined;
  }

  private dependsOn(subtaskId: string, dependsOnId: string): boolean {
    return this.db.prepare(
      'SELECT 1 FROM requirement_subtask_dependencies WHERE subtask_id = ? AND depends_on_id = ?',
    ).get(subtaskId, dependsOnId) !== undefined;
  }
}
