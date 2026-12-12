import type Sqlite from 'better-sqlite3';
import { SCHEDULER_TASK_STATES, TERMINAL_TASK_STATES } from './scheduler.js';
import { TERMINAL_RUN_STATES } from './workflows.js';

/**
 * The delete channel of the execution work items (REQ-49, Issue #179): one `work_items` row leaves together
 * with its whole execution domain — the scheduler overlay, the workspace mappings, the runs (steps and event
 * streams by CASCADE), the bound jobs (attempts and their event streams CASCADE), the approval rows, the
 * recovery findings naming any of them, and both directions of its dependency edges. A work item that still
 * holds a live execution pointer refuses: an unmoved (non-`removed`) workspace row, a scheduler task outside
 * the terminal states, or a run outside the terminal states is each a 409 with its own reason — the controlled
 * exits (the workspace removal flow, the cancel/pause channels, the terminal settlement) are how a live item
 * earns its deletion, and a `needs_attention` park is the recovery channel's trap, not this channel's input.
 * The guards and the eight statements ride one transaction, children first, in the approved order; the audit
 * trail of a deleted row goes with it, as with every REQ-47 channel.
 */

/** The three live-pointer reasons a work item refuses deletion with; the route maps each to its own 409. */
export type WorkItemActiveReason = 'workspace_active' | 'scheduler_active' | 'run_active';

/** 执行工作项仍有活跃指针:工作区未移除 / 调度未终态 / 运行未终态,先走各自的受控出口再删除。 */
export class WorkItemActiveError extends Error {
  readonly reason: WorkItemActiveReason;

  constructor(reason: WorkItemActiveReason, message: string) {
    super(message);
    this.name = 'WorkItemActiveError';
    this.reason = reason;
  }
}

/** The scheduler states that keep the overlay alive: the eight-state vocabulary minus the terminal three. */
const ACTIVE_TASK_STATES: readonly string[] = SCHEDULER_TASK_STATES.filter(
  state => !TERMINAL_TASK_STATES.includes(state as (typeof TERMINAL_TASK_STATES)[number]),
);

/**
 * The execution work items' own repository (REQ-49). The table is written today by the submit/dispatch paths
 * of the scheduler and the workspace flow; this class holds the domain's delete channel, shaped like the
 * REQ-47 channels (`jobs.delete`, `deleteRun`, `deleteTask`).
 */
export class ExecutionWorkItemRepository {
  constructor(private readonly db: Sqlite.Database) {}

  /**
   * Deletes one execution work item. Returns false for an unknown id; throws {@link WorkItemActiveError}
   * carrying the reason for each live pointer; removes the row and its whole execution domain in one
   * immediate transaction otherwise. The final DELETE needs no CAS beyond the guards: every state a guard
   * reads is written only inside this same BEGIN IMMEDIATE, so a pointer that turned live mid-flight is
   * serialized behind this transaction and a re-read of a lost race lands on the guard.
   */
  deleteWorkItem(id: string): boolean {
    const exists = this.db.prepare('SELECT 1 FROM work_items WHERE id = ?').get(id) !== undefined;
    if (!exists) return false;
    this.db.transaction((): void => {
      // 工作区:任何未移除(state != 'removed')的映射行都是活指针,removed 历史行随删。
      const workspace = this.db.prepare(
        "SELECT 1 FROM work_item_workspaces WHERE work_item_id = ? AND state != 'removed'",
      ).get(id) !== undefined;
      if (workspace) {
        throw new WorkItemActiveError('workspace_active', '工作项仍有未移除的工作区,先走确认清理流程再删除');
      }
      // 调度:五活跃态之外的 failed/cancelled/completed 才可删(与 REQ-47 调度删除通道同一终态集)。
      const activePlaces = ACTIVE_TASK_STATES.map(() => '?').join(',');
      const scheduled = this.db.prepare(
        `SELECT 1 FROM scheduler_tasks WHERE work_item_id = ? AND state IN (${activePlaces})`,
      ).get(id, ...ACTIVE_TASK_STATES) !== undefined;
      if (scheduled) {
        throw new WorkItemActiveError('scheduler_active', '工作项仍有活跃调度任务,先经取消/完成通道终态化再删除');
      }
      // 运行:任一非终态运行(pending/running/waiting_approval/needs_attention)都是活指针。
      const terminalPlaces = TERMINAL_RUN_STATES.map(() => '?').join(',');
      const activeRun = this.db.prepare(
        `SELECT 1 FROM workflow_runs WHERE work_item_id = ? AND status NOT IN (${terminalPlaces})`,
      ).get(id, ...TERMINAL_RUN_STATES) !== undefined;
      if (activeRun) {
        throw new WorkItemActiveError('run_active', '工作项仍有非终态运行,先终态化运行再删除');
      }
      // 批准顺序(子表在前):恢复记录(四指针圈定)→调度→工作区→审批→作业→运行→依赖边→工作项本体。
      // 每一句都先于其 RESTRICT 引用的行消失(recovery.run_id、scheduler.workflow_run_id、approvals.run_id、
      // jobs.workflow_run_id、dependencies.depends_on_id)。
      const runsOf = 'SELECT id FROM workflow_runs WHERE work_item_id = ?';
      this.db.prepare(`
        DELETE FROM recovery_operations
        WHERE task_id IN (SELECT id FROM scheduler_tasks WHERE work_item_id = ?)
           OR workspace_id IN (SELECT id FROM work_item_workspaces WHERE work_item_id = ?)
           OR run_id IN (${runsOf})
           OR job_id IN (SELECT id FROM jobs WHERE workflow_run_id IN (${runsOf}))
      `).run(id, id, id, id);
      this.db.prepare('DELETE FROM scheduler_tasks WHERE work_item_id = ?').run(id);
      this.db.prepare('DELETE FROM work_item_workspaces WHERE work_item_id = ?').run(id);
      this.db.prepare(`DELETE FROM approvals WHERE run_id IN (${runsOf})`).run(id);
      this.db.prepare('DELETE FROM jobs WHERE workflow_run_id IN (' + runsOf + ')').run(id);
      this.db.prepare('DELETE FROM workflow_runs WHERE work_item_id = ?').run(id);
      // 双向依赖边:出边与指向它的入边一并清除(被依赖方 RESTRICT 因此必须先删边)。
      this.db.prepare(
        'DELETE FROM work_item_dependencies WHERE work_item_id = ? OR depends_on_id = ?',
      ).run(id, id);
      this.db.prepare('DELETE FROM work_items WHERE id = ?').run(id);
    }).immediate();
    return true;
  }
}
