import type Sqlite from 'better-sqlite3';
import { WORKSPACE_STATES, type WorkspaceState } from './workspaces.js';

/**
 * WB-018: the cross-project ready queue. The scheduler reads the execution work items, their cross-project
 * dependency edges (WB-016) and the durable job queue, and answers one question without writing anything: which
 * queued work items a dispatcher may start now, in which order, and why every other item must wait.
 *
 * Three constraints are evaluated together, in this order:
 *   1. dependency gates — an item is only runnable when every predecessor is `completed`; a failed, cancelled or
 *      waiting-approval predecessor blocks every downstream item, traced transitively;
 *   2. the project write lock — a project never has two writers, whether the running holder is a job, a running
 *      work item or an in-use workspace;
 *   3. the global concurrency quota — at most `maxRunning` jobs may be running across all projects, so a busy
 *      project cannot starve the rest of the fleet.
 *
 * Within the runnable set, priority decides first (higher first), and equal priority is handed out fairly: the
 * project that was dispatched longest ago goes first, then stored order. The plan is a pure read of one database
 * snapshot — calling it twice on unchanged state produces the same answer, which is what makes retries idempotent.
 *
 * This is the planning slice of WB-018. Nothing is dispatched and no decision row is persisted here; the queue's
 * existing per-project mutex remains the enforcing write path until the dispatcher lands.
 */

export const DEFAULT_MAX_RUNNING = 4;
export const MAX_SCHEDULER_RUNNING = 32;
const DEFAULT_PRIORITY = 50;

export type SchedulerItemState =
  | 'runnable' | 'blocked' | 'waiting_approval' | 'running' | 'failed' | 'completed' | 'cancelled';

export type SchedulerBlockReason =
  | 'dependency_pending' | 'dependency_failed' | 'dependency_cancelled' | 'dependency_waiting_approval'
  | 'dependency_cycle' | 'dependency_missing'
  | 'not_queued'
  | 'workspace_preparing' | 'workspace_needs_attention' | 'workspace_in_use'
  | 'project_write_lock' | 'global_quota';

/** One execution work item as the scheduler sees it. No repository or filesystem path ever leaves this shape. */
export interface SchedulerItem {
  id: string;
  project_id: string;
  project_name: string;
  title: string;
  /** The stored `work_items.status` string, unmodified. */
  status: string;
  /** The item's payload priority, 0–100, defaulting to 50 when the payload names none. */
  priority: number;
  state: SchedulerItemState;
  /** The latest workflow run's status, or null when the item has never been run. */
  run_status: string | null;
  workspace_state: WorkspaceState | null;
  /** Empty unless a gate blocks the item. */
  blocked_reasons: SchedulerBlockReason[];
  /** Direct predecessors that are not completed; for a lock or quota block, the current holder. */
  blocked_by: string[];
}

/** One auditable scheduling decision. Decisions exist only for queued items: the others are not candidates. */
export interface SchedulerDecision {
  at: string;
  work_item_id: string;
  project_id: string;
  decision: 'dispatch' | 'defer';
  reason: 'dispatch' | SchedulerBlockReason;
  detail: string;
}

export interface SchedulerProjectLock {
  project_id: string;
  project_name: string;
  /** True when a job, a running work item or an in-use workspace holds the project right now. */
  currently_held: boolean;
  running_job_ids: string[];
  running_work_item_ids: string[];
}

export interface SchedulerQuota {
  max_running: number;
  running: number;
  available: number;
}

export interface SchedulerPlan {
  generated_at: string;
  quota: SchedulerQuota;
  /** Work item ids in the order they should be dispatched. */
  ready: string[];
  items: SchedulerItem[];
  project_locks: SchedulerProjectLock[];
  decisions: SchedulerDecision[];
}

export interface SchedulerPlanOptions {
  /** Global running-job quota; 1–32, default 4. */
  maxRunning?: number;
  /** Fixed clock, for deterministic tests; defaults to now. */
  now?: Date;
}

/** The stored graph carries no priority yet, so the payload is the only source; anything else reads as default. */
function priorityOf(payloadJson: string): number {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const priority = (parsed as Record<string, unknown>).priority;
      if (Number.isSafeInteger(priority) && (priority as number) >= 0 && (priority as number) <= 100) {
        return priority as number;
      }
    }
  } catch { /* a payload that is not JSON reads as the default priority */ }
  return DEFAULT_PRIORITY;
}

function titleOf(payloadJson: string): string {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const title = (parsed as Record<string, unknown>).title;
      if (typeof title === 'string') return title;
    }
  } catch { /* an untitled payload reads as empty; the row itself is still served */ }
  return '';
}

function workspaceStateOf(value: string | null): WorkspaceState | null {
  return value !== null && (WORKSPACE_STATES as readonly string[]).includes(value)
    ? value as WorkspaceState : null;
}

/** The reason order an item reports when several gates fail at once: the hardest root cause first. */
const REASON_ORDER: readonly SchedulerBlockReason[] = [
  'dependency_failed', 'dependency_cancelled', 'dependency_cycle', 'dependency_missing',
  'dependency_waiting_approval', 'dependency_pending',
  'not_queued',
  'workspace_preparing', 'workspace_needs_attention', 'workspace_in_use',
  'project_write_lock', 'global_quota',
];

interface ItemRow {
  id: string;
  project_id: string;
  project_name: string;
  status: string;
  payload_json: string;
  created_at: string;
  stored_order: number;
  run_status: string | null;
  workspace_state: string | null;
}

interface DependencyRow {
  work_item_id: string;
  depends_on_id: string;
}

interface RunningJobRow {
  job_id: string;
  project_id: string;
  project_name: string;
  work_item_id: string | null;
}

const ITEM_SELECT = `
  SELECT w.id, w.project_id, p.name AS project_name, w.status, w.payload_json, w.created_at,
    w.rowid AS stored_order,
    (SELECT r.status FROM workflow_runs r WHERE r.work_item_id = w.id
      ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1) AS run_status,
    (SELECT ws.state FROM work_item_workspaces ws
      WHERE ws.work_item_id = w.id AND ws.state != 'removed' LIMIT 1) AS workspace_state
  FROM work_items w JOIN projects p ON p.id = w.project_id
  ORDER BY w.created_at ASC, w.rowid ASC
`;

const RUNNING_JOB_SELECT = `
  SELECT j.id AS job_id, j.project_id, p.name AS project_name, r.work_item_id
  FROM jobs j
  JOIN projects p ON p.id = j.project_id
  LEFT JOIN workflow_runs r ON r.id = j.workflow_run_id
  WHERE j.state = 'running'
  ORDER BY j.created_at ASC, j.rowid ASC
`;

/**
 * Reads the persisted scheduling facts and answers the ready-queue question. One instance per database; the
 * method holds no state between calls, so two readers always see the same snapshot semantics.
 */
export class CrossProjectScheduler {
  constructor(private readonly db: Sqlite.Database) {}

  plan(options: SchedulerPlanOptions = {}): SchedulerPlan {
    const maxRunning = options.maxRunning ?? DEFAULT_MAX_RUNNING;
    if (!Number.isSafeInteger(maxRunning) || maxRunning < 1 || maxRunning > MAX_SCHEDULER_RUNNING) {
      throw new Error(`maxRunning is between 1 and ${MAX_SCHEDULER_RUNNING}`);
    }
    const now = options.now ?? new Date();
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('now must be a valid Date');
    const at = now.toISOString();
    // One deferred read transaction: every SELECT below sees the same WAL snapshot, so a job that starts or
    // finishes between two reads can never tear this plan into an impossible combination of states.
    return this.db.transaction((): SchedulerPlan => this.planSnapshot(maxRunning, at)).deferred();
  }

  private planSnapshot(maxRunning: number, at: string): SchedulerPlan {
    const rows = this.db.prepare(ITEM_SELECT).all() as ItemRow[];
    const itemsById = new Map<string, SchedulerItem>();
    const rowsById = new Map<string, ItemRow>();
    const items = rows.map(row => {
      const item: SchedulerItem = {
        id: row.id,
        project_id: row.project_id,
        project_name: row.project_name,
        title: titleOf(row.payload_json),
        status: row.status,
        priority: priorityOf(row.payload_json),
        state: this.baseStateOf(row),
        run_status: row.run_status,
        workspace_state: workspaceStateOf(row.workspace_state),
        blocked_reasons: [],
        blocked_by: [],
      };
      itemsById.set(item.id, item);
      rowsById.set(item.id, row);
      return item;
    });

    const dependencies = this.db.prepare(
      'SELECT work_item_id, depends_on_id FROM work_item_dependencies ORDER BY rowid ASC',
    ).all() as DependencyRow[];
    const depsOf = new Map<string, string[]>();
    for (const edge of dependencies) {
      const list = depsOf.get(edge.work_item_id);
      if (list === undefined) depsOf.set(edge.work_item_id, [edge.depends_on_id]);
      else list.push(edge.depends_on_id);
    }

    // A handover that is still draft/confirmed is not a candidate yet; it is blocked, never dispatched.
    for (const item of items) {
      if (item.state === 'blocked') item.blocked_reasons = ['not_queued'];
    }

    const candidates = items.filter(item => item.state === 'runnable');
    const dependencyMemo = new Map<string, SchedulerBlockReason[]>();
    const reasonsFor = (id: string, visiting: Set<string>): SchedulerBlockReason[] => {
      const cached = dependencyMemo.get(id);
      if (cached !== undefined) return cached;
      if (visiting.has(id)) return ['dependency_cycle'];
      const next = new Set(visiting);
      next.add(id);
      const reasons = new Set<SchedulerBlockReason>();
      for (const dependsOnId of depsOf.get(id) ?? []) {
        const dependency = itemsById.get(dependsOnId);
        if (dependency === undefined) { reasons.add('dependency_missing'); continue; }
        switch (dependency.state) {
          case 'completed': break;
          case 'failed': reasons.add('dependency_failed'); break;
          case 'cancelled': reasons.add('dependency_cancelled'); break;
          case 'waiting_approval': reasons.add('dependency_waiting_approval'); break;
          case 'running': reasons.add('dependency_pending'); break;
          case 'runnable': {
            // A queued predecessor that could itself run must still finish first; recursing also carries a
            // transitive failure or stored cycle upward instead of letting it look like ordinary waiting.
            const nested = reasonsFor(dependsOnId, next);
            reasons.add(this.rootReasonOf(nested));
            break;
          }
          case 'blocked': {
            // Propagate the hardest root cause so a chain under a failed item is itself "failed", not "pending".
            reasons.add(this.rootReasonOf(reasonsFor(dependsOnId, next)));
            break;
          }
        }
      }
      const list = REASON_ORDER.filter(reason => reasons.has(reason));
      dependencyMemo.set(id, list);
      return list;
    };

    for (const item of candidates) {
      const reasons = reasonsFor(item.id, new Set());
      if (reasons.length === 0) continue;
      item.state = 'blocked';
      item.blocked_reasons = reasons;
      item.blocked_by = (depsOf.get(item.id) ?? []).filter(dependsOnId =>
        itemsById.get(dependsOnId)?.state !== 'completed');
    }

    // A workspace that is preparing, broken or already in use must not receive another writer.
    for (const item of candidates) {
      if (item.state !== 'runnable') continue;
      const workspace = item.workspace_state;
      if (workspace === 'preparing') {
        item.state = 'blocked';
        item.blocked_reasons = ['workspace_preparing'];
      } else if (workspace === 'needs_attention') {
        item.state = 'blocked';
        item.blocked_reasons = ['workspace_needs_attention'];
      } else if (workspace === 'in_use') {
        item.state = 'blocked';
        item.blocked_reasons = ['workspace_in_use'];
      }
    }

    const runningJobs = this.db.prepare(RUNNING_JOB_SELECT).all() as RunningJobRow[];
    const runningItems = items.filter(item => item.state === 'running');
    const inUseWorkspaceItems = items.filter(item => item.workspace_state === 'in_use');
    const lockedProjects = new Set<string>([
      ...runningJobs.map(job => job.project_id),
      ...runningItems.map(item => item.project_id),
      ...inUseWorkspaceItems.map(item => item.project_id),
    ]);
    // What holds a project in the stored snapshot, before this plan's own dispatch order is applied.
    const heldNow = new Set(lockedProjects);
    const holders = new Map<string, string[]>();
    for (const item of runningItems) this.addHolder(holders, item.project_id, item.id);
    for (const item of inUseWorkspaceItems) this.addHolder(holders, item.project_id, item.id);
    for (const job of runningJobs) {
      if (job.work_item_id !== null) this.addHolder(holders, job.project_id, job.work_item_id);
    }

    // Fairness between equal priorities: the project whose last job was created longest ago goes first.
    const lastDispatch = new Map<string, string>();
    for (const row of this.db.prepare(
      'SELECT project_id, MAX(created_at) AS last_at FROM jobs GROUP BY project_id').all() as
      Array<{ project_id: string; last_at: string }>) {
      lastDispatch.set(row.project_id, row.last_at);
    }
    const orderedCandidates = [...candidates].sort((left, right) => {
      if (left.priority !== right.priority) return right.priority - left.priority;
      const lastLeft = lastDispatch.get(left.project_id);
      const lastRight = lastDispatch.get(right.project_id);
      if (lastLeft !== lastRight) {
        if (lastLeft === undefined) return -1;
        if (lastRight === undefined) return 1;
        return lastLeft < lastRight ? -1 : 1;
      }
      const orderLeft = rowsById.get(left.id)!.stored_order;
      const orderRight = rowsById.get(right.id)!.stored_order;
      return orderLeft - orderRight;
    });

    const available = Math.max(0, maxRunning - runningJobs.length);
    const ready: string[] = [];
    const decisions: SchedulerDecision[] = [];
    for (const item of orderedCandidates) {
      if (item.state !== 'runnable') {
        decisions.push(this.decisionOf(at, item, 'defer', item.blocked_reasons[0] ?? 'not_queued'));
        continue;
      }
      if (lockedProjects.has(item.project_id)) {
        item.state = 'blocked';
        item.blocked_reasons = ['project_write_lock'];
        item.blocked_by = holders.get(item.project_id) ?? [];
        decisions.push(this.decisionOf(at, item, 'defer', 'project_write_lock'));
        continue;
      }
      if (ready.length >= available) {
        item.state = 'blocked';
        item.blocked_reasons = ['global_quota'];
        decisions.push(this.decisionOf(at, item, 'defer', 'global_quota'));
        continue;
      }
      ready.push(item.id);
      // The planned dispatch itself holds the project until the next plan; a second item waits behind it.
      lockedProjects.add(item.project_id);
      holders.set(item.project_id, [item.id]);
      decisions.push(this.decisionOf(at, item, 'dispatch', 'dispatch'));
    }

    const projectNames = new Map<string, string>();
    for (const item of items) projectNames.set(item.project_id, item.project_name);
    for (const job of runningJobs) projectNames.set(job.project_id, job.project_name);
    const projectLocks: SchedulerProjectLock[] = [...projectNames.entries()]
      .sort(([leftId, leftName], [rightId, rightName]) => {
        if (leftName !== rightName) return leftName < rightName ? -1 : 1;
        if (leftId === rightId) return 0;
        return leftId < rightId ? -1 : 1;
      })
      .map(([projectId, projectName]) => ({
        project_id: projectId,
        project_name: projectName,
        currently_held: heldNow.has(projectId),
        running_job_ids: runningJobs.filter(job => job.project_id === projectId).map(job => job.job_id),
        running_work_item_ids: runningItems
          .filter(item => item.project_id === projectId).map(item => item.id),
      }));

    return {
      generated_at: at,
      quota: { max_running: maxRunning, running: runningJobs.length, available },
      ready,
      items,
      project_locks: projectLocks,
      decisions,
    };
  }

  /** The durable facts decide the state; a run, when it exists, outranks the work item's handover status. */
  private baseStateOf(row: ItemRow): SchedulerItemState {
    const run = row.run_status;
    if (run === 'running' || run === 'pending') return 'running';
    if (run === 'waiting_approval') return 'waiting_approval';
    if (run === 'succeeded') return 'completed';
    if (run === 'failed' || run === 'needs_attention') return 'failed';
    if (run === 'cancelled') return 'cancelled';
    if (row.status === 'completed') return 'completed';
    if (row.status === 'cancelled') return 'cancelled';
    if (row.status === 'failed' || row.status === 'needs_attention') return 'failed';
    if (row.status === 'running') return 'running';
    if (row.status === 'queued') return 'runnable';
    return 'blocked';
  }

  private addHolder(holders: Map<string, string[]>, projectId: string, workItemId: string): void {
    const list = holders.get(projectId);
    if (list === undefined) holders.set(projectId, [workItemId]);
    else if (!list.includes(workItemId)) list.push(workItemId);
  }

  /** The hardest root cause among a predecessor's blockers; plain waiting when none is terminal. */
  private rootReasonOf(nested: readonly SchedulerBlockReason[]): SchedulerBlockReason {
    const root = REASON_ORDER.find(reason =>
      (reason === 'dependency_failed' || reason === 'dependency_cancelled' ||
        reason === 'dependency_cycle' || reason === 'dependency_missing') && nested.includes(reason));
    return root ?? 'dependency_pending';
  }

  private decisionOf(
    at: string, item: SchedulerItem, decision: 'dispatch' | 'defer', reason: 'dispatch' | SchedulerBlockReason,
  ): SchedulerDecision {
    return {
      at,
      work_item_id: item.id,
      project_id: item.project_id,
      decision,
      reason,
      detail: decision === 'dispatch'
        ? `Dispatch ${item.id} for project ${item.project_name}`
        : `Deferred (${reason})`,
    };
  }
}
