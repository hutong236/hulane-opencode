import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';

/**
 * The workspace mapping of an execution work item (WB-017). A row says which repository root, which git
 * worktree, which branch and which OpenCode session one work item executes in. The naming is never invented
 * here: whatever Hulane's own worktree capability returned is stored verbatim, and everything else — states,
 * checks, bindings, cleanups — lands with an audit event in the same immediate transaction. This repository
 * knows rows, not the filesystem: reading reality is the workspace manager's job, and it fails closed there.
 */

/** The life of a workspace: preparing → ready → in_use → (needs_attention ⇄ ready/in_use) → removed. */
export type WorkspaceState = 'preparing' | 'ready' | 'in_use' | 'needs_attention' | 'removed';

export const WORKSPACE_STATES: readonly WorkspaceState[] =
  ['preparing', 'ready', 'in_use', 'needs_attention', 'removed'];

export interface WorkspaceRecord {
  id: string;
  project_id: string;
  work_item_id: string;
  hulane_work_item_id: string;
  repo_root: string;
  worktree_path: string | null;
  branch: string | null;
  base_sha: string | null;
  head_sha: string | null;
  opencode_session_id: string | null;
  state: WorkspaceState;
  dirty: boolean;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

export type WorkspaceEventAction =
  | 'prepare_started' | 'prepared' | 'check_passed' | 'check_failed' | 'bound' | 'released'
  | 'marked_dirty' | 'cleanup_requested' | 'cleanup_refused' | 'removed' | 'rejected';

/**
 * Why an attempt's session binding is released (WB-017 rework B1, decisions D7): the attempt that bound the
 * session reached its settlement while still holding the job's lease. How it ended decides where the row
 * lands — a clean success goes back to `ready`, anything else waits at `needs_attention`, and a retry that
 * is only backed off keeps its `in_use` claim (the job is not done, the next attempt re-verifies and re-binds).
 */
export type WorkspaceReleaseOutcome = 'succeeded' | 'failed' | 'cancelled' | 'retry_pending';

export interface WorkspaceEventRecord {
  id: string;
  workspace_id: string;
  actor: string;
  action: WorkspaceEventAction;
  detail: Record<string, unknown>;
  created_at: string;
}

/** A prepare that cannot start: the work item already has an active workspace (or its path is taken). */
export class WorkspaceConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceConflictError';
  }
}

/** A state transition the row's life does not allow (settling a prepared row, binding a removed one, …). */
export class WorkspaceStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceStateError';
  }
}

interface WorkspaceRow extends Omit<WorkspaceRecord, 'dirty'> {
  dirty: number;
}

function workspaceOf(row: WorkspaceRow): WorkspaceRecord {
  return { ...row, dirty: row.dirty === 1 };
}

interface EventRow extends Omit<WorkspaceEventRecord, 'detail'> {
  detail_json: string;
}

function eventOf(row: EventRow): WorkspaceEventRecord {
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.detail_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  } catch { /* a corrupted list reads as empty; the row itself is still served */ }
  return { ...row, detail };
}

const COLUMNS = `id, project_id, work_item_id, hulane_work_item_id, repo_root, worktree_path, branch,
  base_sha, head_sha, opencode_session_id, state, dirty, last_checked_at, created_at, updated_at`;

/**
 * Reads and writes `work_item_workspaces` and its audit. Every mutation is one immediate transaction with its
 * event, so a racing prepare cannot sneak a second active row past the partial unique index, and no state
 * change is ever visible without its audit. The repository never looks at the disk.
 */
export class WorkspaceRepository {
  constructor(private readonly db: Sqlite.Database) {}

  /**
   * Opens a prepare: a `preparing` row with the work item's project and the Hulane ticket it names, plus the
   * `prepare_started` audit. Refused when the work item already has an active workspace — removed rows are
   * history and never block a retry. The caller owns what happens next; a prepare that fails is marked
   * `rejected` here, never silently dropped.
   */
  create(input: {
    projectId: string; workItemId: string; hulaneWorkItemId: string; repoRoot: string; actor: string;
  }): WorkspaceRecord {
    const actor = this.actorOf(input.actor);
    const now = new Date().toISOString();
    return this.db.transaction((): WorkspaceRecord => {
      const active = this.db.prepare(
        'SELECT id FROM work_item_workspaces WHERE work_item_id = ? AND state != \'removed\'',
      ).get(input.workItemId);
      if (active !== undefined) throw new WorkspaceConflictError('该执行工作项已有一个活动工作区映射行');
      const item = this.db.prepare('SELECT project_id FROM work_items WHERE id = ?').get(input.workItemId) as
        { project_id: string } | undefined;
      if (item === undefined) throw new Error('Execution work item not found');
      if (item.project_id !== input.projectId) throw new Error('Execution work item not found');
      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO work_item_workspaces(${COLUMNS})
        VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, 'preparing', 0, NULL, ?, ?)
      `).run(id, input.projectId, input.workItemId, input.hulaneWorkItemId, input.repoRoot, now, now);
      this.appendEvent(id, actor, 'prepare_started', { hulane_work_item_id: input.hulaneWorkItemId }, now);
      return this.find(id)!;
    }).immediate();
  }

  /**
   * Records what Hulane's worktree capability returned, verbatim, on a still-`preparing` row. The naming is
   * stored as given — branch, path, base and head are never derived or rewritten here.
   */
  recordPrepared(id: string, fields: {
    worktreePath: string; branch: string; baseSha: string; headSha: string;
  }, actor: string, detail: Record<string, unknown> = {}): WorkspaceRecord {
    const checked = this.actorOf(actor);
    const now = new Date().toISOString();
    return this.db.transaction((): WorkspaceRecord => {
      const row = this.find(id);
      if (row === null) throw new Error('Workspace not found');
      if (row.state !== 'preparing') throw new WorkspaceStateError(`工作区 ${id} 不在 preparing，不能记录准备结果`);
      if (row.worktree_path !== null) throw new WorkspaceStateError(`工作区 ${id} 已记录过命名，不能覆盖`);
      this.db.prepare(`
        UPDATE work_item_workspaces
        SET worktree_path = ?, branch = ?, base_sha = ?, head_sha = ?, updated_at = ?
        WHERE id = ?
      `).run(fields.worktreePath, fields.branch, fields.baseSha, fields.headSha, now, id);
      this.appendEvent(id, checked, 'prepared', { ...detail }, now);
      return this.find(id)!;
    }).immediate();
  }

  /**
   * Records one honest check's outcome. A passing check moves preparing/needs_attention rows to `ready` and
   * leaves ready/in_use rows alone; a failing one moves the row to `needs_attention`. Nothing is ever repaired
   * here — a check that finds the world otherwise says so, it does not fix it. The one exception to the
   * demotion (rework C1): a `preparing` row that carries no naming yet belongs to a prepare in flight —
   * a concurrent check of it reports the not-prepared fact but does not demote the row, or every prepare
   * would race its own status reads into a rejected failure.
   */
  markCheck(id: string, result: { ok: boolean; problems: string[]; dirty: boolean }, actor: string): WorkspaceRecord {
    const checked = this.actorOf(actor);
    const now = new Date().toISOString();
    return this.db.transaction((): WorkspaceRecord => {
      const row = this.find(id);
      if (row === null) throw new Error('Workspace not found');
      if (row.state === 'removed') throw new WorkspaceStateError('工作区已移除，不再检查');
      const preparing = row.state === 'preparing' && row.worktree_path === null;
      const becameDirty = result.dirty && !row.dirty;
      const state = preparing ? 'preparing'
        : result.ok ? (row.state === 'in_use' ? 'in_use' : 'ready') : 'needs_attention';
      this.db.prepare(`
        UPDATE work_item_workspaces SET dirty = ?, last_checked_at = ?, state = ?, updated_at = ? WHERE id = ?
      `).run(result.dirty ? 1 : 0, now, state, now, id);
      if (result.ok) {
        this.appendEvent(id, checked, 'check_passed', { dirty: result.dirty }, now);
      } else {
        this.appendEvent(id, checked, 'check_failed', { problems: result.problems.slice(0, 10) }, now);
      }
      if (becameDirty) this.appendEvent(id, checked, 'marked_dirty', { dirty: true }, now);
      return this.find(id)!;
    }).immediate();
  }

  /** Records a prepare's rejection with the reason a person can act on; the row waits at needs_attention. */
  markRejected(id: string, reason: string, actor: string): WorkspaceRecord {
    const checked = this.actorOf(actor);
    const now = new Date().toISOString();
    return this.db.transaction((): WorkspaceRecord => {
      const row = this.find(id);
      if (row === null) throw new Error('Workspace not found');
      if (row.state === 'removed') throw new WorkspaceStateError('工作区已移除');
      this.db.prepare('UPDATE work_item_workspaces SET state = ?, updated_at = ? WHERE id = ?')
        .run('needs_attention', now, id);
      this.appendEvent(id, checked, 'rejected', { reason: reason.slice(0, 2000) }, now);
      return this.find(id)!;
    }).immediate();
  }

  /**
   * Binds one OpenCode session: the row moves to `in_use` and keeps the session id. Allowed from `ready` and,
   * for a retry that re-verifies everything, from `in_use` — never from needs_attention or removed.
   */
  bindSession(id: string, sessionId: string, actor: string): WorkspaceRecord {
    const checked = this.actorOf(actor);
    const now = new Date().toISOString();
    return this.db.transaction((): WorkspaceRecord => {
      const row = this.find(id);
      if (row === null) throw new Error('Workspace not found');
      if (row.state !== 'ready' && row.state !== 'in_use') {
        throw new WorkspaceStateError(`工作区 ${id} 状态为 ${row.state}，不能绑定会话`);
      }
      this.db.prepare(
        'UPDATE work_item_workspaces SET opencode_session_id = ?, state = ?, updated_at = ? WHERE id = ?',
      ).run(sessionId, 'in_use', now, id);
      this.appendEvent(id, checked, 'bound', { session_id: sessionId }, now);
      return this.find(id)!;
    }).immediate();
  }

  /**
   * Releases one attempt's session binding (WB-017 rework B1, decisions D7): the session's opencode_session_id
   * says「当前/最近一次活动绑定」, not a permanent lease — when the attempt that bound it settles, the id
   * leaves the row so a finished workspace can be cleaned up again (acceptance 4). The guard is the session
   * id itself: only a row whose binding is exactly the settling session is released, so a crash-recovery
   * attempt that re-bound its own session is never clobbered, a double release is a no-op, and a row without
   * this session's id has nothing of this session to release. Where the row lands is the outcome's honest
   * answer: a clean success back to `ready`, a failed/cancelled attempt to `needs_attention` with the dirt the
   * caller read, a merely-backed-off retry keeps its `in_use` claim (the job still means to come back). The
   * audit event rides in the same immediate transaction, as every other mutation's does.
   */
  releaseSession(id: string, input: {
    sessionId: string | null; outcome: WorkspaceReleaseOutcome; dirty: boolean; actor: string;
    detail?: Record<string, unknown>;
  }): WorkspaceRecord {
    const checked = this.actorOf(input.actor);
    const now = new Date().toISOString();
    return this.db.transaction((): WorkspaceRecord => {
      const row = this.find(id);
      if (row === null) throw new Error('Workspace not found');
      if (row.state === 'removed') return row;
      if (input.sessionId === null || row.opencode_session_id !== input.sessionId) return row;
      const state: WorkspaceState = input.outcome === 'succeeded' && !input.dirty ? 'ready'
        : input.outcome === 'retry_pending' ? 'in_use' : 'needs_attention';
      this.db.prepare(`
        UPDATE work_item_workspaces SET opencode_session_id = NULL, state = ?, dirty = ?, updated_at = ?
        WHERE id = ?
      `).run(state, input.dirty ? 1 : 0, now, id);
      this.appendEvent(id, checked, 'released', {
        session_id: input.sessionId, outcome: input.outcome, dirty: input.dirty, ...input.detail,
      }, now);
      return this.find(id)!;
    }).immediate();
  }

  /** Records that a cleanup was asked for. No state change — the guard's answer is its own event. */
  recordCleanupRequest(id: string, actor: string, detail: Record<string, unknown> = {}): void {
    const checked = this.actorOf(actor);
    const now = new Date().toISOString();
    this.db.transaction((): void => {
      const row = this.find(id);
      if (row === null) throw new Error('Workspace not found');
      if (row.state === 'removed') throw new WorkspaceStateError('工作区已移除');
      this.appendEvent(id, checked, 'cleanup_requested', detail, now);
    }).immediate();
  }

  /**
   * Refuses a cleanup: the row waits at needs_attention and the reason lands in the audit. The dirty flag the
   * guard read rides along when given — the refusal's whole point is what the check just saw.
   */
  refuseCleanup(id: string, reason: string, actor: string, dirty?: boolean): WorkspaceRecord {
    const checked = this.actorOf(actor);
    const now = new Date().toISOString();
    return this.db.transaction((): WorkspaceRecord => {
      const row = this.find(id);
      if (row === null) throw new Error('Workspace not found');
      if (row.state === 'removed') throw new WorkspaceStateError('工作区已移除');
      this.db.prepare('UPDATE work_item_workspaces SET state = ?, dirty = ?, updated_at = ? WHERE id = ?')
        .run('needs_attention', (dirty ?? row.dirty) ? 1 : 0, now, id);
      this.appendEvent(id, checked, 'cleanup_refused',
        { reason: reason.slice(0, 2000), ...(dirty === undefined ? {} : { dirty }) }, now);
      return this.find(id)!;
    }).immediate();
  }

  /** The explicit, confirmed removal: the row leaves the active set, the removal lands in the audit. */
  markRemoved(id: string, actor: string, detail: Record<string, unknown> = {}): WorkspaceRecord {
    const checked = this.actorOf(actor);
    const now = new Date().toISOString();
    return this.db.transaction((): WorkspaceRecord => {
      const row = this.find(id);
      if (row === null) throw new Error('Workspace not found');
      if (row.state === 'removed') throw new WorkspaceStateError('工作区已移除');
      this.db.prepare('UPDATE work_item_workspaces SET state = ?, updated_at = ? WHERE id = ?')
        .run('removed', now, id);
      this.appendEvent(id, checked, 'removed', { ...detail }, now);
      return this.find(id)!;
    }).immediate();
  }

  /**
   * Hard-deletes one workspace mapping row (REQ-47): only a `removed` row — the soft-deleted history a
   * finished cleanup leaves behind — leaves the table. An active row refuses here and points at the
   * controlled cleanup flow (confirm-cleanup → markRemoved → this delete); the row's event history goes with
   * it by CASCADE, and the worktree on disk is never touched — the BUG-46 trade (unregistering never cleans
   * the filesystem), accepted again by the owner's ruling together with the orphaned worktree directory.
   */
  deleteRemoved(id: string): boolean {
    const row = this.find(id);
    if (row === null) return false;
    if (row.state !== 'removed') {
      throw new WorkspaceStateError(
        `工作区状态为 ${row.state},仅 removed 行可硬删除;活动工作区请走受控清理流程(确认清理 → markRemoved → 硬删)`);
    }
    this.db.transaction((): void => {
      const changed = this.db.prepare(
        "DELETE FROM work_item_workspaces WHERE id = ? AND state = 'removed'",
      ).run(id).changes === 1;
      if (!changed) throw new WorkspaceStateError('工作区状态在读取后发生变化,不可删除');
    }).immediate();
    return true;
  }

  /** Purges removed rows created before `before` (REQ-47), event rows cascading; disk untouched. Returns the count. */
  purgeRemoved(before: string): number {
    return this.db.prepare(`
      DELETE FROM work_item_workspaces WHERE state = 'removed' AND created_at < ?
    `).run(before).changes;
  }

  /** One workspace row, or null. */
  find(id: string): WorkspaceRecord | null {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM work_item_workspaces WHERE id = ?`).get(id) as
      WorkspaceRow | undefined;
    return row === undefined ? null : workspaceOf(row);
  }

  /** The work item's active workspace, if it has one — removed rows never answer here. */
  findActiveByWorkItem(workItemId: string): WorkspaceRecord | null {
    const row = this.db.prepare(
      `SELECT ${COLUMNS} FROM work_item_workspaces WHERE work_item_id = ? AND state != 'removed'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(workItemId) as WorkspaceRow | undefined;
    return row === undefined ? null : workspaceOf(row);
  }

  /** Every workspace, newest first, optionally of one project. Removed rows included: history stays visible. */
  list(projectId?: string): WorkspaceRecord[] {
    const rows = (projectId === undefined
      ? this.db.prepare(`SELECT ${COLUMNS} FROM work_item_workspaces ORDER BY created_at DESC, rowid DESC`).all()
      : this.db.prepare(
        `SELECT ${COLUMNS} FROM work_item_workspaces WHERE project_id = ? ORDER BY created_at DESC, rowid DESC`,
      ).all(projectId)) as WorkspaceRow[];
    return rows.map(workspaceOf);
  }

  /** One workspace's audit history, oldest first. */
  events(id: string): WorkspaceEventRecord[] {
    return (this.db.prepare(
      'SELECT * FROM work_item_workspace_events WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC',
    ).all(id) as EventRow[]).map(eventOf);
  }

  private appendEvent(workspaceId: string, actor: string, action: WorkspaceEventAction,
    detail: Record<string, unknown>, at: string): void {
    this.db.prepare(`
      INSERT INTO work_item_workspace_events(id, workspace_id, actor, action, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), workspaceId, actor, action, JSON.stringify(detail), at);
  }

  private actorOf(actor: string): string {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    return actor;
  }
}
