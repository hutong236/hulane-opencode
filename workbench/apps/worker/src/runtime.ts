import { WorkbenchDatabase, type JobRecord } from '@hulane/workbench-database';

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
    if (handler === undefined) {
      // Nobody registered for this kind: the job fails with a reason a person can act on.
      this.database().jobs.fail(job.id, this.workerId, `No handler registered for ${job.kind}`);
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
        this.database().jobs.complete(job.id, this.workerId, answer.result);
      } else if (answer.outcome === 'failed') {
        this.database().jobs.fail(job.id, this.workerId, answer.error);
      } else {
        this.database().jobs.markAwaitingApproval(job.id, this.workerId);
      }
    } catch (error) {
      if (leaseLost) return;
      const message = error instanceof Error ? error.message : String(error);
      // The runtime's own failure is a job failure like any other: audited, retried behind the backoff.
      this.database().jobs.fail(job.id, this.workerId, message.slice(0, 2000));
    } finally {
      clearInterval(beat);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
