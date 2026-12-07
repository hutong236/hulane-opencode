import { WorkbenchDatabase, type JobRecord, type WorkspaceReleaseOutcome } from '@hulane/workbench-database';
import { enqueueWorkflowAdvance } from './workflow-advance.js';
import { WorkspaceManager } from './workspace-manager.js';

/** What a handler does with one claimed job. The runtime holds the lease; the handler only works. */
export type JobHandler = (job: JobRecord, signal: AbortSignal) => Promise<{
  outcome: 'succeeded';
  result: Record<string, unknown>;
} | {
  outcome: 'failed';
  error: string;
  /** The side effect may already be visible outside; a retry must re-verify facts, not assume. */
  retry?: boolean;
} | {
  outcome: 'waiting_approval';
  reason: string;
}>;

export interface WorkerRuntimeOptions {
  workerId?: string;
  /** How often an idle worker polls for due work. */
  pollIntervalMs?: number;
  /** The lease budget one heartbeat renews; a stuck handler loses the job after this. */
  leaseMs?: number;
  /** How often the heartbeat renews the lease of the job being worked. */
  heartbeatMs?: number;
  database?: WorkbenchDatabase;
}

const DEFAULTS = {
  pollIntervalMs: 2_000,
  leaseMs: 60_000,
  heartbeatMs: leaseRenewBefore(60_000),
};

/** The heartbeat must land comfortably before the lease dies. */
function leaseRenewBefore(leaseMs: number): number {
  return Math.max(Math.floor(leaseMs / 3), 500);
}

/**
 * The standalone Worker runtime of WB-012: an own process that claims due jobs, holds their lease with a
 * heartbeat, runs the registered handler, and finishes the attempt — success, bounded retry, a gate pause or a
 * cancellation the person asked for. Expired leases of dead workers are reclaimed with their own audit rows.
 * The runtime survives page closes and API restarts by construction: it talks to the database, not to the API.
 */
export class WorkerRuntime {
  readonly workerId: string;
  private readonly handlers = new Map<string, JobHandler>();
  private readonly pollIntervalMs: number;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private owned: WorkbenchDatabase | undefined;
  private readonly database: () => WorkbenchDatabase;
  private stopped = false;
  private heartbeatsDead = false;
  private loop?: Promise<void>;

  constructor(options: WorkerRuntimeOptions = {}) {
    this.workerId = options.workerId ?? `worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULTS.pollIntervalMs;
    this.leaseMs = options.leaseMs ?? DEFAULTS.leaseMs;
    this.heartbeatMs = options.heartbeatMs ?? leaseRenewBefore(this.leaseMs);
    if (options.database !== undefined) {
      this.owned = undefined;
      const given = options.database;
      this.database = () => given;
    } else {
      this.database = () => (this.owned ??= new WorkbenchDatabase());
    }
  }

  /** Registers the handler of one job kind. A second registration replaces the first. */
  handle(kind: string, handler: JobHandler): this {
    this.handlers.set(kind, handler);
    return this;
  }

  /** Runs until stopped. Each turn: reclaim the dead, claim the due, work one job at a time. */
  async run(): Promise<void> {
    if (this.loop !== undefined) throw new Error('The worker runtime is already running');
    this.stopped = false;
    this.loop = this.turn().then(() => this.forever());
    return this.loop;
  }

  /**
   * Stops after the current job: the handler's abort signal fires, the attempt finishes or the lease simply
   * expires — a stop never leaves a job falsely succeeded.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.loop?.catch(() => undefined);
    await this.owned?.close();
    this.owned = undefined;
  }

  /**
   * Test seam: the heartbeat timers stop (as a dead process's would) without waiting for an in-flight
   * handler and without stopping the loops. Production code stops through `stop`; a crash simply never
   * heartbeats again.
   */
  stopHeartbeatsOnly(): void {
    this.heartbeatsDead = true;
  }

  /** One poll-and-work turn, public for tests that want determinism instead of the loop. */
  async turn(): Promise<void> {
    if (this.stopped) return;
    // First, the jobs whose workers died: their leases come back with the audit.
    this.database().jobs.reclaimExpired();
    const claimed = this.database().jobs.claim(this.workerId, { leaseMs: this.leaseMs });
    for (const job of claimed) {
      if (this.stopped) return;
      await this.workOne(job);
    }
  }

  private async forever(): Promise<void> {
    while (!this.stopped) {
      await sleep(this.pollIntervalMs);
      if (this.stopped) return;
      await this.turn();
    }
  }

  private async workOne(job: JobRecord): Promise<void> {
    const handler = this.handlers.get(job.kind);
    const started = Date.now();
    this.emitJobEvent(job, 'job_claimed', {
      project_id: job.project_id, project_slug: job.project_slug, kind: job.kind,
      attempt: job.attempt_count, worker: this.workerId, reason: '作业已被 Worker 认领',
    });
    if (handler === undefined) {
      // Nobody registered for this kind: the job fails with a reason a person can act on.
      const reason = `No handler registered for ${job.kind}`;
      this.database().jobs.fail(job.id, this.workerId, reason);
      this.emitJobEvent(job, 'job_failed', {
        project_id: job.project_id, attempt: job.attempt_count, duration_ms: Date.now() - started,
        error: reason, reason: '作业失败：没有已注册的处理器',
      });
      return;
    }
    // The heartbeat renews the lease while the handler works; a lost lease aborts the handler.
    const controller = new AbortController();
    let leaseLost = false;
    const beat = setInterval(() => {
      if (this.stopped || this.heartbeatsDead) return; // a stopped runtime stops renewing, as a dead process would
      try {
        this.database().jobs.heartbeat(job.id, this.workerId, this.leaseMs);
      } catch {
        leaseLost = true;
        controller.abort();
      }
    }, this.heartbeatMs);
    beat.unref();
    try {
      const answer = await handler(this.database().jobs.find(job.id) ?? job, controller.signal);
      if (leaseLost) return; // the job is no longer ours; whatever we did, the new owner re-verifies
      if (answer.outcome === 'succeeded') {
        const settled = this.database().jobs.complete(job.id, this.workerId, answer.result);
        this.emitJobEvent(job, 'job_succeeded', {
          project_id: job.project_id, attempt: job.attempt_count,
          duration_ms: Date.now() - started, reason: '作业执行成功',
        });
        this.releaseWorkspaceBinding(settled);
        this.advanceWorkflowOf(job);
      } else if (answer.outcome === 'failed') {
        const settled = this.database().jobs.fail(job.id, this.workerId, answer.error);
        this.emitJobEvent(job, 'job_failed', {
          project_id: job.project_id, attempt: job.attempt_count,
          duration_ms: Date.now() - started, error: answer.error,
          reason: settled.state === 'pending' ? '作业失败，将按预算退避重试' : '作业失败，尝试预算已用尽',
        });
        this.releaseWorkspaceBinding(settled);
        // Only a spent attempt budget chains the workflow onward; a backed-off retry is a middle state the
        // next attempt may still undo.
        if (settled.state === 'failed') this.advanceWorkflowOf(job);
      } else {
        this.database().jobs.markAwaitingApproval(job.id, this.workerId);
        this.emitJobEvent(job, 'job_waiting_approval', {
          project_id: job.project_id, attempt: job.attempt_count,
          duration_ms: Date.now() - started, reason: answer.reason,
        });
      }
    } catch (error) {
      if (leaseLost) return;
      const message = error instanceof Error ? error.message : String(error);
      // The runtime's own failure is a job failure like any other: audited, retried behind the backoff.
      const settled = this.database().jobs.fail(job.id, this.workerId, message.slice(0, 2000));
      this.emitJobEvent(job, 'job_failed', {
        project_id: job.project_id, attempt: job.attempt_count, duration_ms: Date.now() - started,
        error: message.slice(0, 2000),
        reason: settled.state === 'pending' ? '作业失败，将按预算退避重试' : '作业失败，尝试预算已用尽',
      });
      this.releaseWorkspaceBinding(settled);
      // A crashed attempt that lands terminal is a terminal state like any other: the workflow chain reads
      // it in the settlement scan.
      if (settled.state === 'failed') this.advanceWorkflowOf(job);
    } finally {
      clearInterval(beat);
    }
  }

  /**
   * Releases the workspace session binding a settled attempt made (WB-017 rework B1, decisions D7). The
   * binding is per attempt — the handler's `finally` already aborted the session and stopped the server — so
   * at the settlement the mapping row must let the workspace go, or no finished workspace could ever be
   * cleaned up again. This runs only here, after a settlement the lease CAS just won: a lost lease returns
   * before any settlement, and a crash skips it altogether, so a recovered job's row stays in_use and
   * queryable — cleanup keeps refusing it (fail-closed) until a person decides. A gate pause skips the
   * release too: the attempt is paused, not over. A failure to release is never a failure of the settled
   * job: it is reported on standard error, and the workspace audit's `released` event either landed or did
   * not — the next attempt's re-verification and the cleanup guard still see the world as it is.
   */
  private releaseWorkspaceBinding(settled: JobRecord): void {
    const workspaceId = settled.payload.workspaceId;
    if (typeof workspaceId !== 'string') return;
    const outcome: WorkspaceReleaseOutcome | null = settled.state === 'succeeded' ? 'succeeded'
      : settled.state === 'failed' ? 'failed'
      : settled.state === 'cancelled' ? 'cancelled'
      : settled.state === 'pending' ? 'retry_pending'
      : null; // waiting_approval: the attempt pauses at a gate with its claim held
    if (outcome === null) return;
    try {
      new WorkspaceManager(this.database()).releaseSession(workspaceId, {
        sessionId: settled.opencode_session_id, jobId: settled.id, outcome, actor: 'worker-runtime',
      });
      this.emitJobEvent(settled, 'workspace_released', {
        workspace_id: workspaceId, session_id: settled.opencode_session_id, outcome,
        reason: '尝试已结算，会话绑定已释放（用毕即停；审计事实保留在作业行与事件流）',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`worker: 工作区 ${workspaceId} 的绑定释放未完成（作业照常继续）：${message}\n`);
    }
  }

  /**
   * REQ-9 (WB-012 CP3b): a job that carries a `workflow_run_id` is part of a workflow run — when it reaches a
   * terminal state, the next `workflow.advance` is enqueued so the run's settlement scan reads the job's
   * outcome and carries the DAG on (a delegate step completes; a spent delegate job fails its step). A mid
   * state (a backed-off retry) never triggers the chain. The advance job itself carries the run id too (the
   * approval reaper reads it), but chaining from its own completion would re-enqueue an advance for every
   * finished advance — an endless chain of no-ops — so the chain starts only from the other kinds; the gate's
   * release enqueues its own next advance. A failure to enqueue is never a failure of the job: it is reported
   * on standard error, and the next advance for the run — whenever anything enqueues one — still finds the
   * settled job in its scan.
   */
  private advanceWorkflowOf(job: JobRecord): void {
    if (job.workflow_run_id === null || job.kind === 'workflow.advance') return;
    try {
      enqueueWorkflowAdvance(this.database(), job.workflow_run_id, job.project_id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`worker: 运行 ${job.workflow_run_id} 的续推进未入队（作业照常继续）：${message}\n`);
    }
  }

  /**
   * Writes one event to the job's execution stream (WB-014). A failure to record an event is never a failure
   * of the job: it is reported on standard error and the work goes on.
   */
  private emitJobEvent(job: JobRecord, type: string, payload: Record<string, unknown>): void {
    try {
      this.database().executionEvents.appendJobEvent({
        jobId: job.id, projectId: job.project_id, source: 'worker', type, payload,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`worker: 事件 ${type} 未记录（作业照常继续）：${message}\n`);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
