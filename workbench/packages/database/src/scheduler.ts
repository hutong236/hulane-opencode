import { createHash, randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';
import { canonicalJson } from './requirement-diff.js';
import { JobConflictError, JobRepository } from './jobs.js';

/**
 * The cross-project scheduler's durable state layer (WB-018). `scheduler_tasks` is a scheduling overlay of one
 * execution work item each — never a second queue: a dispatch is a decision this repository makes inside one
 * immediate transaction (snapshot dependencies satisfied + global quota + per-project write mutex), and the
 * execution itself rides the existing workflow engine and job queue through the `dispatch` callback the caller
 * binds in. The dependency edge set is frozen at submission (`dag_snapshot_json` + sha256): runtime graph edits
 * never move a submitted task, and a tampered or cyclic snapshot refuses dispatch with a human-readable reason
 * instead of faking satisfaction. Every state transition lands with an audit event in the same transaction;
 * reasons and details carry ids and states only — never a prompt text or a local path.
 */

export const SCHEDULER_TASK_STATES = [
  'runnable', 'blocked', 'waiting_approval', 'running', 'failed', 'paused', 'cancelled', 'completed',
] as const;

export type SchedulerTaskState = (typeof SCHEDULER_TASK_STATES)[number];

export const SCHEDULER_TASK_ACTIONS = [
  'submitted', 'blocked', 'unblocked', 'dispatched', 'execution_bound', 'failed', 'downstream_blocked',
  'paused', 'resumed', 'cancelled', 'retried', 'completed',
] as const;

export type SchedulerTaskAction = (typeof SCHEDULER_TASK_ACTIONS)[number];

/** The concurrency quota must be at least one; `WORKBENCH_SCHED_MAX_RUNNING` feeds it in production. */
export const MIN_MAX_RUNNING = 1;

/** A state move the current state does not allow: a conflict, never a silent rewrite. */
export class SchedulerStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchedulerStateError';
  }
}

export interface SchedulerTaskRecord {
  id: string;
  work_item_id: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  requirement_version_id: string;
  dag_snapshot_json: string;
  dag_snapshot_sha256: string;
  workflow_run_id: string | null;
  execution_job_id: string | null;
  priority: number;
  state: SchedulerTaskState;
  blocked_reason: string | null;
  attempt_count: number;
  last_dispatched_at: string | null;
  settled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SchedulerTaskEventRecord {
  id: string;
  task_id: string;
  actor: string;
  action: SchedulerTaskAction;
  reason: string | null;
  detail: Record<string, unknown>;
  created_at: string;
}

/** One snapshot's frozen dependency edge set: the only graph the dispatch judgment ever reads. */
export interface DagSnapshot {
  edges: Array<{ work_item_id: string; depends_on_id: string }>;
}

/** What one dispatched task gets bound to: the workflow run and its queue advance job, created by the caller. */
export interface DispatchBinding {
  runId: string;
  jobId: string;
}

/**
 * The execution-binding seam: called by this repository inside the deciding transaction, so the run's creation
 * and the advance job's enqueue commit atomically with the task's `running` state. Implemented on the worker
 * side with `workflows.createRun` (frozen template) + `enqueueWorkflowAdvance`.
 */
export type SchedulerDispatch = (task: SchedulerTaskRecord) => DispatchBinding;

export interface RoundOutcome {
  /** Runnable candidates the fairness order offered this round. */
  considered: number;
  /** Running/waiting_approval tasks whose bound run settled this round. */
  settled: Array<{ taskId: string; from: SchedulerTaskState; to: SchedulerTaskState }>;
  dispatched: Array<{ taskId: string; runId: string; jobId: string }>;
  /** Tasks moved to blocked this round, with the per-item reason. */
  blocked: Array<{ taskId: string; reason: string }>;
  /** Candidates kept runnable because the quota or the project mutex held this round. */
  deferred: number;
}

/** The queue states that keep a run's execution channel alive (an advance or a delegate still moving). */
const LIVE_JOB_STATES = "('pending','running','waiting_approval')";

/** The task states the delete and purge channels (REQ-47) may remove; every other state is active. */
export const TERMINAL_TASK_STATES = ['failed', 'cancelled', 'completed'] as const;

interface TaskRow extends Omit<SchedulerTaskRecord, 'project_slug' | 'project_name'> {
  project_slug: string;
  project_name: string;
}

interface EventRow extends Omit<SchedulerTaskEventRecord, 'detail'> {
  detail_json: string;
}

function eventOf(row: EventRow): SchedulerTaskEventRecord {
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.detail_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  } catch { /* a corrupted detail reads as empty; the event itself is still served */ }
  return { ...row, detail };
}

/** The snapshot bytes are the canonical JSON of the edge set sorted by (dependent, dependency) — hashable. */
export function snapshotOf(edges: Array<{ work_item_id: string; depends_on_id: string }>): {
  json: string; sha256: string; snapshot: DagSnapshot;
} {
  const sorted = [...edges].sort((a, b) =>
    a.work_item_id.localeCompare(b.work_item_id) || a.depends_on_id.localeCompare(b.depends_on_id));
  const snapshot: DagSnapshot = { edges: sorted.map(edge => ({ ...edge })) };
  const json = canonicalJson(snapshot);
  return { json, sha256: createHash('sha256').update(json, 'utf8').digest('hex'), snapshot };
}

/** Parses a stored snapshot defensively: a corrupted blob reads as invalid, never as "no dependencies". */
export function parseSnapshot(json: string): DagSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const edges = (parsed as { edges?: unknown }).edges;
    if (!Array.isArray(edges)) return null;
    const clean: Array<{ work_item_id: string; depends_on_id: string }> = [];
    for (const edge of edges) {
      if (!edge || typeof edge !== 'object' || Array.isArray(edge)) return null;
      const row = edge as Record<string, unknown>;
      if (typeof row.work_item_id !== 'string' || typeof row.depends_on_id !== 'string') return null;
      clean.push({ work_item_id: row.work_item_id, depends_on_id: row.depends_on_id });
    }
    return { edges: clean };
  } catch {
    return null;
  }
}

/**
 * The scheduling decisions over submitted work items. All reads and writes of one decision land in one
 * BEGIN IMMEDIATE transaction; two racing rounds (or a racing submit and round) serialize on the database
 * write lock, so a task is never dispatched twice and a quota slot is never double-counted.
 */
export class SchedulerRepository {
  constructor(
    private readonly db: Sqlite.Database,
    private readonly jobs: JobRepository,
  ) {}

  /**
   * Submits one execution work item into the schedule. The work item's stored dependency edges are frozen into
   * the snapshot at this instant (nail 2: submission is the confirmed DAG version); a repeat submission of the
   * same work item replays the stored row with zero side effects — no second row, no audit event.
   */
  submit(input: { workItemId: string; actor: string; priority?: number }):
    { task: SchedulerTaskRecord; created: boolean } {
    const actor = this.actorOf(input.actor);
    const priority = input.priority ?? 0;
    if (!Number.isSafeInteger(priority) || priority < -100 || priority > 100) {
      throw new Error('Priority is an integer between -100 and 100');
    }
    return this.db.transaction((): { task: SchedulerTaskRecord; created: boolean } => {
      const existing = this.rowByWorkItem(input.workItemId);
      if (existing !== undefined) return { task: existing, created: false };
      const item = this.db.prepare(
        'SELECT id, project_id, requirement_version_id FROM work_items WHERE id = ?',
      ).get(input.workItemId) as
        { id: string; project_id: string; requirement_version_id: string } | undefined;
      if (item === undefined) throw new Error('Execution work item not found');
      const edges = (this.db.prepare(
        'SELECT work_item_id, depends_on_id FROM work_item_dependencies WHERE work_item_id = ?',
      ).all(input.workItemId) as Array<{ work_item_id: string; depends_on_id: string }>);
      const { json, sha256 } = snapshotOf(edges);
      const now = new Date().toISOString();
      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO scheduler_tasks(
          id, work_item_id, project_id, requirement_version_id,
          dag_snapshot_json, dag_snapshot_sha256, priority, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'runnable', ?, ?)
      `).run(id, item.id, item.project_id, item.requirement_version_id, json, sha256, priority, now, now);
      this.appendEvent(id, actor, 'submitted', null, { edges: edges.length, sha256 }, now);
      return { task: this.row(id)!, created: true };
    }).immediate();
  }

  /** Every task, optionally filtered by state and/or project. Names ride along; paths never do. */
  list(filter: { state?: SchedulerTaskState; projectId?: string } = {}): SchedulerTaskRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.state !== undefined) {
      if (!SCHEDULER_TASK_STATES.includes(filter.state)) throw new Error('Unknown scheduler task state');
      clauses.push('t.state = ?');
      params.push(filter.state);
    }
    if (filter.projectId !== undefined) {
      clauses.push('t.project_id = ?');
      params.push(filter.projectId);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    return (this.db.prepare(`
      SELECT t.*, p.slug AS project_slug, p.name AS project_name
      FROM scheduler_tasks t JOIN projects p ON p.id = t.project_id${where}
      ORDER BY t.created_at ASC, t.rowid ASC
    `).all(...params) as TaskRow[]).map(row => row as SchedulerTaskRecord);
  }

  find(taskId: string): SchedulerTaskRecord | null {
    const row = this.row(taskId);
    return row ?? null;
  }

  /** The audit history of one task, oldest first — the decision trail the page replays. */
  eventsOf(taskId: string): SchedulerTaskEventRecord[] {
    return (this.db.prepare(
      'SELECT * FROM scheduler_task_events WHERE task_id = ? ORDER BY created_at ASC, rowid ASC',
    ).all(taskId) as EventRow[]).map(eventOf);
  }

  /**
   * Deletes one terminal task (REQ-47): only failed/cancelled/completed rows leave the schedule — an active
   * task cannot disappear through the delete channel, and a scheduling round would trip over the hole. The
   * task's event rows go with it by CASCADE; the rounds themselves never read a deleted row, so a terminal
   * row's deletion is invisible to scheduling. `recovery_operations.task_id` releases automatically (SET NULL).
   */
  deleteTask(id: string): boolean {
    const row = this.db.prepare('SELECT id, state FROM scheduler_tasks WHERE id = ?').get(id) as
      { id: string; state: SchedulerTaskState } | undefined;
    if (row === undefined) return false;
    if (!TERMINAL_TASK_STATES.includes(row.state as (typeof TERMINAL_TASK_STATES)[number])) {
      throw new SchedulerStateError(`任务状态为 ${row.state},活跃任务不可删除`);
    }
    return this.db.transaction((): boolean => {
      const changed = this.db.prepare(`
        DELETE FROM scheduler_tasks WHERE id = ? AND state IN ('failed','cancelled','completed')
      `).run(id).changes === 1;
      if (!changed) throw new SchedulerStateError('任务状态在读取后发生变化,不可删除');
      return true;
    }).immediate();
  }

  /**
   * Purges terminal tasks created before `before` (REQ-47), event rows cascading with them. `states` may
   * narrow the set within the terminal states; anything active — or an empty list — is refused. Returns the
   * deleted count; active tasks and newer rows are never touched.
   */
  purgeTerminal(before: string, states: readonly SchedulerTaskState[] = [...TERMINAL_TASK_STATES]): number {
    const set = [...new Set(states)];
    if (set.length === 0 ||
        set.some(state => !TERMINAL_TASK_STATES.includes(state as (typeof TERMINAL_TASK_STATES)[number]))) {
      throw new SchedulerStateError('批量清理只接受终态任务状态(failed/cancelled/completed)');
    }
    const list = set.map(state => `'${state}'`).join(',');
    return this.db.prepare(`
      DELETE FROM scheduler_tasks WHERE state IN (${list}) AND created_at < ?
    `).run(before).changes;
  }

  /**
   * Cancels a task. Not yet dispatched (runnable/blocked/paused) it terminates at once; dispatched
   * (running/waiting_approval) the termination is a request: the bound run's live jobs get the queue's own
   * two-phase cancellation (pending jobs die in place, a running job stops when its worker acknowledges), and
   * the task records the request honestly while its project slot frees immediately. The downstream closure
   * moves to blocked with the upstream-cancelled reason either way. A terminal task replays with no event.
   */
  cancel(taskId: string, actor: string): { task: SchedulerTaskRecord; replayed: boolean } {
    return this.terminalize(taskId, actor, 'cancelled', task => {
      if (task.state === 'running' || task.state === 'waiting_approval') {
        const requested: string[] = [];
        const refused: Array<{ jobId: string; error: string }> = [];
        if (task.workflow_run_id !== null) {
          const live = this.db.prepare(
            `SELECT id FROM jobs WHERE workflow_run_id = ? AND state IN ${LIVE_JOB_STATES}`,
          ).all(task.workflow_run_id) as Array<{ id: string }>;
          for (const job of live) {
            try {
              this.jobs.requestCancel(job.id, 1);
              requested.push(job.id);
            } catch (error) {
              refused.push({ jobId: job.id, error: error instanceof Error ? error.message : String(error) });
            }
          }
        }
        return {
          detail: { phase: 'in_flight', cancel_requested: requested, cancel_refused: refused },
        };
      }
      return { detail: { phase: 'before_dispatch' } };
    });
  }

  /**
   * Pauses a task. Pause only holds a not-yet-dispatched task out of the dispatch order (runnable or blocked);
   * a running or waiting task is never interrupted by a pause — that is the honest scope the refusal names.
   * A paused or terminal task replays without a second event.
   */
  pause(taskId: string, actor: string): { task: SchedulerTaskRecord; replayed: boolean } {
    return this.transition(taskId, actor, task => {
      if (task.state === 'running' || task.state === 'waiting_approval') {
        throw new SchedulerStateError(
          '任务正在运行,暂停不会中断执行;暂停只阻止未派发任务的派发(如实声明)',
        );
      }
      if (task.state === 'paused') return null; // replay
      if (['failed', 'cancelled', 'completed'].includes(task.state)) {
        throw new SchedulerStateError(`任务已是终态 ${task.state},不可暂停`);
      }
      return {
        to: 'paused' as const,
        action: 'paused' as const,
        detail: { from: task.state },
      };
    });
  }

  /** Lifts a pause: the task returns to runnable and the next round judges it again. Others replay untouched. */
  resume(taskId: string, actor: string): { task: SchedulerTaskRecord; replayed: boolean } {
    return this.transition(taskId, actor, task => {
      if (task.state !== 'paused') return null; // replay
      return { to: 'runnable' as const, action: 'resumed' as const, detail: { from: 'paused' } };
    });
  }

  /**
   * Retries a failed task, idempotently: only a failed task retries; a repeat request while the task is no
   * longer failed replays with zero side effects (at most one new dispatch trace ever). The retry lifts the
   * upstream-failure blocking of the task's downstream closure — each unblocked task keeps its own audit —
   * in the same transaction as the task's own revival, so a crash can never leave the revival without the
   * unblocking; the next round re-judges everything from the snapshots.
   */
  retry(taskId: string, actor: string): { task: SchedulerTaskRecord; replayed: boolean } {
    const result = this.db.transaction((): { task: SchedulerTaskRecord; replayed: boolean } | null => {
      const task = this.row(taskId);
      if (task === undefined) throw new Error('Scheduler task not found');
      if (task.state !== 'failed') return { task, replayed: true }; // replay
      const now = new Date().toISOString();
      const changed = this.db.prepare(`
        UPDATE scheduler_tasks SET state = 'runnable', blocked_reason = NULL, settled_at = NULL, updated_at = ?
        WHERE id = ? AND state = 'failed'
      `).run(now, taskId).changes === 1;
      if (!changed) return { task, replayed: true };
      this.appendEvent(taskId, actor, 'retried', null, { attempt_count: task.attempt_count }, now);
      this.unblockClosure(taskId, actor, now, '上游重试解除阻塞', { retry_source: taskId });
      return { task: this.row(taskId)!, replayed: false };
    }).immediate();
    return result ?? { task: this.find(taskId)!, replayed: true };
  }

  /**
   * One scheduler round, one transaction. First the settlement: every dispatched task reads its bound run —
   * the run's terminal state maps to the task's (a run that ended needs_attention settles failed, honestly
   * not-completed; a run whose execution channel died with no live job left settles failed too), and an
   * upstream failure or cancellation propagates the downstream closure to blocked. Then the dispatch: the
   * fairness order (priority descending, longest-undispatched first, submission order last) walks the runnable
   * tasks; a task whose snapshot is tampered or cyclic is blocked with a human-readable reason, one with
   * unmet snapshot dependencies is blocked with the per-dependency reasons, one held by the quota or the
   * project mutex stays runnable for the next round, and one that passes is dispatched through the caller's
   * binding in this same transaction.
   */
  runRound(options: { maxRunning: number; actor: string; dispatch: SchedulerDispatch }): RoundOutcome {
    const { maxRunning, actor } = options;
    if (!Number.isSafeInteger(maxRunning) || maxRunning < MIN_MAX_RUNNING) {
      throw new Error(`maxRunning is an integer of at least ${MIN_MAX_RUNNING}`);
    }
    const outcome: RoundOutcome = { considered: 0, settled: [], dispatched: [], blocked: [], deferred: 0 };
    this.db.transaction((): void => {
      this.settleRunning(actor, outcome);
      // The deterministic fairness order: priority first, then the longest since the last dispatch (a task
      // never dispatched sorts before any dispatched one), then submission order — created_at with the rowid
      // as the same-millisecond tiebreak, exactly the jobs queue's own stable order.
      const candidates = this.db.prepare(`
        SELECT id FROM scheduler_tasks WHERE state = 'runnable'
        ORDER BY priority DESC, COALESCE(last_dispatched_at, '') ASC, created_at ASC, rowid ASC
      `).all() as Array<{ id: string }>;
      let running = (this.db.prepare(
        "SELECT COUNT(*) AS n FROM scheduler_tasks WHERE state = 'running'").get() as { n: number }).n;
      const runningProjects = new Set((this.db.prepare(
        "SELECT DISTINCT project_id FROM scheduler_tasks WHERE state = 'running'").all() as
        Array<{ project_id: string }>).map(row => row.project_id));
      for (const candidate of candidates) {
        const task = this.row(candidate.id);
        if (task === undefined || task.state !== 'runnable') continue;
        outcome.considered += 1;
        // A snapshot that fails its own checksum or carries a cycle is never dispatched with a fake pass.
        const snapshotProblem = this.snapshotProblemOf(task);
        if (snapshotProblem !== null) {
          outcome.blocked.push({ taskId: task.id, reason: snapshotProblem });
          this.blockTask(task, snapshotProblem, actor, { kind: 'snapshot' });
          continue;
        }
        const unmet = this.unmetDependenciesOf(task);
        if (unmet.length > 0) {
          const reason = `依赖未满足: ${unmet.map(item => `${item.depends_on}(${item.note})`).join('; ')}`;
          outcome.blocked.push({ taskId: task.id, reason });
          this.blockTask(task, reason, actor, { kind: 'deps', unmet });
          continue;
        }
        if (running >= maxRunning) { outcome.deferred += 1; continue; }
        if (runningProjects.has(task.project_id)) { outcome.deferred += 1; continue; }
        // The binding lands inside this transaction: run creation, advance enqueue and the running state
        // commit together or not at all.
        const binding = options.dispatch(task);
        const now = new Date().toISOString();
        const changed = this.db.prepare(`
          UPDATE scheduler_tasks SET state = 'running', workflow_run_id = ?, execution_job_id = ?,
            blocked_reason = NULL, attempt_count = attempt_count + 1, last_dispatched_at = ?, updated_at = ?
          WHERE id = ? AND state = 'runnable'
        `).run(binding.runId, binding.jobId, now, now, task.id).changes === 1;
        if (!changed) continue; // unreachable under the write lock; kept as the CAS the design names
        this.appendEvent(task.id, actor, 'dispatched', null, {
          run_id: binding.runId, job_id: binding.jobId, attempt: task.attempt_count + 1,
        }, now);
        running += 1;
        runningProjects.add(task.project_id);
        outcome.dispatched.push({ taskId: task.id, runId: binding.runId, jobId: binding.jobId });
      }
    }).immediate();
    return outcome;
  }

  /**
   * The settlement half of a round: every dispatched task maps its bound run's truth into its own state. A
   * run that finished needs_attention (a dead lease's honest end) or lost its execution channel entirely
   * (no live job left for the run) settles failed — never completed — and propagates the downstream block.
   */
  private settleRunning(actor: string, outcome: RoundOutcome): void {
    const dispatched = this.db.prepare(`
      SELECT id FROM scheduler_tasks WHERE state IN ('running','waiting_approval') ORDER BY rowid ASC
    `).all() as Array<{ id: string }>;
    for (const { id } of dispatched) {
      const task = this.row(id);
      if (task === undefined) continue;
      const now = new Date().toISOString();
      let to: SchedulerTaskState | null = null;
      let reason: string | null = null;
      let propagate: 'upstream_failed' | 'upstream_cancelled' | null = null;
      if (task.workflow_run_id === null) {
        to = 'failed';
        reason = '运行绑定缺失,任务不可能完成';
        propagate = 'upstream_failed';
      } else {
        const run = this.db.prepare('SELECT status FROM workflow_runs WHERE id = ?')
          .get(task.workflow_run_id) as { status: string } | undefined;
        if (run === undefined) {
          to = 'failed';
          reason = '绑定的运行不存在,任务不可能完成';
          propagate = 'upstream_failed';
        } else {
          switch (run.status) {
            case 'succeeded':
              to = 'completed';
              break;
            case 'failed':
              to = 'failed';
              reason = `运行已失败 (${task.workflow_run_id})`;
              propagate = 'upstream_failed';
              break;
            case 'cancelled':
              to = 'cancelled';
              propagate = 'upstream_cancelled';
              break;
            case 'needs_attention':
              to = 'failed';
              reason = '运行以 needs_attention 结束,任务未完成';
              propagate = 'upstream_failed';
              break;
            case 'waiting_approval':
              to = 'waiting_approval';
              break;
            default: { // pending / running: in flight only while some live job can still move the run
              const live = this.db.prepare(
                `SELECT 1 FROM jobs WHERE workflow_run_id = ? AND state IN ${LIVE_JOB_STATES} LIMIT 1`,
              ).get(task.workflow_run_id);
              if (live === undefined) {
                to = 'failed';
                reason = `执行通道已停:运行 ${run.status} 且无在途作业`;
                propagate = 'upstream_failed';
              }
            }
          }
        }
      }
      if (to === null || to === task.state) continue;
      const terminal = ['completed', 'failed', 'cancelled'].includes(to);
      const changed = this.db.prepare(`
        UPDATE scheduler_tasks SET state = ?, blocked_reason = NULL,
          settled_at = ${terminal ? '?' : 'NULL'}, updated_at = ?
        WHERE id = ? AND state = ?
      `).run(to, ...(terminal ? [now] : []), now, task.id, task.state).changes === 1;
      if (!changed) continue;
      this.appendEvent(task.id, actor,
        to === 'completed' ? 'completed' : to === 'failed' ? 'failed' : to === 'cancelled' ? 'cancelled'
          : 'execution_bound',
        reason, { run_id: task.workflow_run_id, from: task.state }, now);
      outcome.settled.push({ taskId: task.id, from: task.state, to });
      if (to === 'completed') {
        // A completed upstream lifts the dep-wait blocking of its downstream closure — each with its own
        // audit — and the same round's dispatch phase then judges them from the snapshots.
        this.unblockClosure(task.id, actor, now, '上游完成解除阻塞', { completed_upstream: task.id });
      }
      if (propagate !== null) {
        this.propagateBlocked(task.id, propagate, actor, now);
      }
    }
  }

  /** Lifts the block of every blocked task in the stored graph's downstream closure of `sourceTaskId`. */
  private unblockClosure(
    sourceTaskId: string, actor: string, now: string, reason: string, detail: Record<string, unknown>,
  ): void {
    for (const dependent of this.closureTaskIds(sourceTaskId)) {
      const row = this.row(dependent);
      if (row === undefined || row.state !== 'blocked') continue;
      const changed = this.db.prepare(`
        UPDATE scheduler_tasks SET state = 'runnable', blocked_reason = NULL, updated_at = ?
        WHERE id = ? AND state = 'blocked'
      `).run(now, dependent).changes === 1;
      if (!changed) continue;
      this.appendEvent(dependent, actor, 'unblocked', reason, { ...detail, source_upstream: sourceTaskId }, now);
    }
  }

  /** The snapshot's honesty: a checksum mismatch, an unreadable shape or a cycle each refuse the dispatch. */
  private snapshotProblemOf(task: SchedulerTaskRecord): string | null {
    const { json, sha256 } = snapshotOf(parseSnapshot(task.dag_snapshot_json)?.edges ?? []);
    if (json !== task.dag_snapshot_json || sha256 !== task.dag_snapshot_sha256) {
      return `快照校验和不符(dag_snapshot_sha256 不匹配),拒绝派发: ${task.id}`;
    }
    const snapshot = parseSnapshot(task.dag_snapshot_json)!;
    const cycle = this.cycleInSnapshot(snapshot);
    if (cycle !== null) {
      return `快照依赖集含环(${cycle.join(' -> ')}),拒绝派发: ${task.id}`;
    }
    return null;
  }

  /** Kahn over exactly the snapshot's edges; a leftover node means a cycle, and one is walked out by DFS. */
  private cycleInSnapshot(snapshot: DagSnapshot): string[] | null {
    const nodes = new Set<string>();
    const outgoing = new Map<string, string[]>();
    const inDegree = new Map<string, number>();
    for (const edge of snapshot.edges) {
      nodes.add(edge.work_item_id);
      nodes.add(edge.depends_on_id);
      inDegree.set(edge.work_item_id, (inDegree.get(edge.work_item_id) ?? 0) + 1);
      const list = outgoing.get(edge.depends_on_id) ?? [];
      list.push(edge.work_item_id);
      outgoing.set(edge.depends_on_id, list);
    }
    const ready = [...nodes].filter(node => (inDegree.get(node) ?? 0) === 0);
    let placed = 0;
    while (ready.length > 0) {
      const current = ready.pop()!;
      placed += 1;
      for (const next of outgoing.get(current) ?? []) {
        const left = (inDegree.get(next) ?? 0) - 1;
        inDegree.set(next, left);
        if (left === 0) ready.push(next);
      }
    }
    if (placed === nodes.size) return null;
    // Kahn came up short, so a cycle exists among the leftovers; a white/gray/black walk digs one concrete
    // cycle out — the gray revisit is the cycle, cross-edges to finished branches never fake one.
    const remaining = [...nodes].filter(node => (inDegree.get(node) ?? 0) > 0);
    const set = new Set(remaining);
    const color = new Map<string, 'white' | 'gray' | 'black'>(remaining.map(node => [node, 'white']));
    for (const start of remaining) {
      if (color.get(start) !== 'white') continue;
      const path = [start];
      const cursors = new Map<string, number>([[start, 0]]);
      color.set(start, 'gray');
      let current = start;
      walk: while (true) {
        const neighbors = (outgoing.get(current) ?? []).filter(node => set.has(node));
        const cursor = cursors.get(current) ?? 0;
        if (cursor < neighbors.length) {
          cursors.set(current, cursor + 1);
          const next = neighbors[cursor]!;
          const state = color.get(next);
          if (state === 'gray') return path.slice(path.indexOf(next));
          if (state === 'white') {
            color.set(next, 'gray');
            cursors.set(next, 0);
            path.push(next);
            current = next;
          }
          continue walk;
        }
        color.set(current, 'black');
        path.pop();
        const parent = path.at(-1);
        if (parent === undefined) break walk;
        current = parent;
      }
    }
    // Kahn said cyclic, so a cycle exists; this line is a belt-and-braces answer, not a report of one.
    return remaining.slice(0, 1);
  }

  /** The snapshot's dependencies against the scheduler's truth: only a completed upstream satisfies. */
  private unmetDependenciesOf(task: SchedulerTaskRecord): Array<{ depends_on: string; note: string }> {
    const snapshot = parseSnapshot(task.dag_snapshot_json);
    if (snapshot === null) return [{ depends_on: '?', note: '快照不可读' }];
    const unmet: Array<{ depends_on: string; note: string }> = [];
    for (const edge of snapshot.edges) {
      const upstream = this.db.prepare(`
        SELECT s.state AS state, w.status AS item_status FROM scheduler_tasks s
        JOIN work_items w ON w.id = s.work_item_id WHERE s.work_item_id = ?
      `).get(edge.depends_on_id) as { state: SchedulerTaskState; item_status: string } | undefined;
      if (upstream === undefined) {
        const item = this.db.prepare('SELECT status FROM work_items WHERE id = ?')
          .get(edge.depends_on_id) as { status: string } | undefined;
        unmet.push({
          depends_on: edge.depends_on_id,
          note: item === undefined ? '依赖工作项不存在' : `未提交调度,工作项状态 ${item.status}`,
        });
      } else if (upstream.state === 'failed') {
        unmet.push({ depends_on: edge.depends_on_id, note: '上游失败' });
      } else if (upstream.state === 'cancelled') {
        unmet.push({ depends_on: edge.depends_on_id, note: '上游取消' });
      } else if (upstream.state !== 'completed') {
        unmet.push({ depends_on: edge.depends_on_id, note: `未完成(调度状态 ${upstream.state})` });
      }
    }
    return unmet;
  }

  /** One runnable task moves to blocked with its reason, in the caller's transaction, with its audit. */
  private blockTask(
    task: SchedulerTaskRecord, reason: string, actor: string,
    detail: { kind: 'snapshot' } | { kind: 'deps'; unmet: Array<{ depends_on: string; note: string }> },
  ): void {
    const now = new Date().toISOString();
    const changed = this.db.prepare(`
      UPDATE scheduler_tasks SET state = 'blocked', blocked_reason = ?, updated_at = ?
      WHERE id = ? AND state = 'runnable'
    `).run(reason, now, task.id).changes === 1;
    if (!changed) return;
    this.appendEvent(task.id, actor, 'blocked', reason,
      detail.kind === 'snapshot' ? { kind: 'snapshot' } : { kind: 'deps', unmet: detail.unmet }, now);
  }

  /**
   * The terminal-state mover shared by cancel: an idempotent guard (a terminal task replays untouched), the
   * cancel-specific detail from the callback, the downstream propagation, one audit event — all in the
   * caller-enclosing immediate transaction.
   */
  private terminalize(
    taskId: string, actor: string, to: Extract<SchedulerTaskState, 'cancelled'>,
    detailOf: (task: SchedulerTaskRecord, now: string) => { detail: Record<string, unknown> },
  ): { task: SchedulerTaskRecord; replayed: boolean } {
    const result = this.db.transaction((): { task: SchedulerTaskRecord; replayed: boolean } | null => {
      const task = this.row(taskId);
      if (task === undefined) throw new Error('Scheduler task not found');
      if (['failed', 'cancelled', 'completed'].includes(task.state)) {
        return { task, replayed: true };
      }
      const now = new Date().toISOString();
      const { detail } = detailOf(task, now);
      const changed = this.db.prepare(`
        UPDATE scheduler_tasks SET state = ?, blocked_reason = NULL, settled_at = ?, updated_at = ?
        WHERE id = ? AND state = ?
      `).run(to, now, now, task.id, task.state).changes === 1;
      if (!changed) return { task: this.row(taskId)!, replayed: true };
      this.appendEvent(task.id, actor, 'cancelled', null, { from: task.state, ...detail }, now);
      this.propagateBlocked(task.id, 'upstream_cancelled', actor, now);
      return { task: this.row(taskId)!, replayed: false };
    }).immediate();
    return result ?? { task: this.row(taskId)!, replayed: true };
  }

  /** The generic state mover behind pause/resume/retry: a null plan is an idempotent replay. */
  private transition(
    taskId: string, actor: string,
    plan: (task: SchedulerTaskRecord) => { to: SchedulerTaskState; action: SchedulerTaskAction;
      detail: Record<string, unknown> } | null,
    after?: (task: SchedulerTaskRecord) => void,
  ): { task: SchedulerTaskRecord; replayed: boolean } {
    const result = this.db.transaction(():
      { task: SchedulerTaskRecord; replayed: boolean } | null => {
      const task = this.row(taskId);
      if (task === undefined) throw new Error('Scheduler task not found');
      const move = plan(task);
      if (move === null) return { task, replayed: true };
      const now = new Date().toISOString();
      const clearReason = move.to !== 'blocked';
      const changed = this.db.prepare(`
        UPDATE scheduler_tasks SET state = ?, blocked_reason = ${clearReason ? 'NULL' : 'blocked_reason'},
          settled_at = NULL, updated_at = ?
        WHERE id = ? AND state = ?
      `).run(move.to, now, task.id, task.state).changes === 1;
      if (!changed) return { task: this.row(taskId)!, replayed: true };
      this.appendEvent(task.id, actor, move.action, null, { from: task.state, ...move.detail }, now);
      return { task: this.row(taskId)!, replayed: false };
    }).immediate();
    if (result === null) return { task: this.row(taskId)!, replayed: true };
    if (!result.replayed && after !== undefined) after(result.task);
    return result;
  }

  /**
   * The stored graph's downstream closure of one task's work item, mapped to submitted scheduler tasks —
   * the transitive set an upstream failure/cancel blocks and a retry unblocks. Every closure member keeps
   * its own audit line.
   */
  private closureTaskIds(taskId: string): string[] {
    const task = this.row(taskId);
    if (task === undefined) return [];
    const found: string[] = [];
    const seen = new Set<string>([task.work_item_id]);
    const frontier = [task.work_item_id];
    while (frontier.length > 0) {
      const current = frontier.pop()!;
      const dependents = this.db.prepare(
        'SELECT work_item_id FROM work_item_dependencies WHERE depends_on_id = ?',
      ).all(current) as Array<{ work_item_id: string }>;
      for (const { work_item_id } of dependents) {
        if (seen.has(work_item_id)) continue;
        seen.add(work_item_id);
        frontier.push(work_item_id);
        const row = this.db.prepare('SELECT id FROM scheduler_tasks WHERE work_item_id = ?')
          .get(work_item_id) as { id: string } | undefined;
        if (row !== undefined) found.push(row.id);
      }
    }
    return found;
  }

  /**
   * The transitive downstream of a failed or cancelled task moves to blocked with the propagation reason —
   * runnable and already-blocked tasks take the reason (逐项审计); dispatched (running/waiting_approval),
   * paused (a person's freeze; the next round re-judges on resume) and terminal tasks keep theirs.
   */
  private propagateBlocked(
    sourceTaskId: string, cause: 'upstream_failed' | 'upstream_cancelled', actor: string, now: string,
  ): void {
    const reason = cause === 'upstream_failed'
      ? `上游失败: ${sourceTaskId}`
      : `上游取消: ${sourceTaskId}`;
    for (const dependent of this.closureTaskIds(sourceTaskId)) {
      const row = this.row(dependent);
      if (row === undefined || !['runnable', 'blocked'].includes(row.state)) continue;
      const changed = this.db.prepare(`
        UPDATE scheduler_tasks SET state = 'blocked', blocked_reason = ?, updated_at = ?
        WHERE id = ? AND state IN ('runnable','blocked')
      `).run(reason, now, dependent).changes === 1;
      if (!changed) continue;
      this.appendEvent(dependent, actor, 'downstream_blocked', reason,
        { source_upstream: sourceTaskId, cause }, now);
    }
  }

  private appendEvent(
    taskId: string, actor: string, action: SchedulerTaskAction,
    reason: string | null, detail: Record<string, unknown>, now: string,
  ): void {
    this.db.prepare(`
      INSERT INTO scheduler_task_events(id, task_id, actor, action, reason, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), taskId, actor, action, reason, JSON.stringify(detail), now);
  }

  private row(taskId: string): SchedulerTaskRecord | undefined {
    return this.db.prepare(`
      SELECT t.*, p.slug AS project_slug, p.name AS project_name
      FROM scheduler_tasks t JOIN projects p ON p.id = t.project_id
      WHERE t.id = ?
    `).get(taskId) as SchedulerTaskRecord | undefined;
  }

  private rowByWorkItem(workItemId: string): SchedulerTaskRecord | undefined {
    return this.db.prepare(`
      SELECT t.*, p.slug AS project_slug, p.name AS project_name
      FROM scheduler_tasks t JOIN projects p ON p.id = t.project_id
      WHERE t.work_item_id = ?
    `).get(workItemId) as SchedulerTaskRecord | undefined;
  }

  private actorOf(actor: string): string {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    return actor;
  }
}

/** Re-exported so callers catching a lost cancellation race need no second import. */
export { JobConflictError };
