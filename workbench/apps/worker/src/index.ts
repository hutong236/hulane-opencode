import { WorkbenchDatabase, defaultDataDirectory } from '@hulane/workbench-database';
import { WorkerRuntime } from './runtime.js';
import { createOpenCodeRunHandler } from './opencode-run.js';
import { createWorkflowAdvanceHandler } from './workflow-advance.js';
import { createApprovalExpireHandler, enqueueApprovalExpire, DEFAULT_REAP_INTERVAL_MS } from './approval-expire.js';
import {
  createSchedulerRoundHandler, enqueueSchedulerRound, schedulerEnvOptions,
  DEFAULT_MAX_RUNNING, DEFAULT_ROUND_INTERVAL_MS,
} from './scheduler.js';
import {
  createRecoveryReconcileHandler, enqueueRecoveryRound, recoveryEnvOptions,
  DEFAULT_RECOVERY_MAX_CANDIDATES, DEFAULT_RECOVERY_ROUND_INTERVAL_MS,
} from './recovery.js';
import { WorkspaceManager, createWorktreeDelegate } from './workspace-manager.js';
import { createMcpValidateDelegate } from './workflow-mcp.js';

export { WorkerRuntime } from './runtime.js';
export type { JobHandler, WorkerRuntimeOptions } from './runtime.js';
export { createOpenCodeRunHandler } from './opencode-run.js';
export type { OpenCodeRunOptions } from './opencode-run.js';
export { createWorkflowAdvanceHandler, enqueueWorkflowAdvance, delegateInstruction, delegateJobKey } from './workflow-advance.js';
export type { AdvanceDelegate, WorkflowAdvanceOptions } from './workflow-advance.js';
export { createApprovalExpireHandler, enqueueApprovalExpire, DEFAULT_REAP_INTERVAL_MS } from './approval-expire.js';
export type { ApprovalExpireOptions } from './approval-expire.js';
export {
  createSchedulerRoundHandler, enqueueSchedulerRound, schedulerEnvOptions,
  DEFAULT_MAX_RUNNING, DEFAULT_ROUND_INTERVAL_MS,
} from './scheduler.js';
export type { SchedulerRoundOptions } from './scheduler.js';
export {
  createRecoveryReconcileHandler, enqueueRecoveryRound, recoveryEnvOptions,
  defaultExternalFactReader, DEFAULT_RECOVERY_MAX_CANDIDATES, DEFAULT_RECOVERY_ROUND_INTERVAL_MS,
  DEFAULT_EXTERNAL_TIMEOUT_MS,
} from './recovery.js';
export type {
  RecoveryRoundOptions, RecoveryEnvOptions, ExternalFactReader, ExternalFactTarget, ExternalFactAnswer,
} from './recovery.js';
export { WorkspaceManager, createWorktreeDelegate, workspaceCwdOf, canonicalPath, inside } from './workspace-manager.js';
export type {
  WorkspaceManagerOptions, WorkspaceCheckResult, WorkspaceCheckProblem, StepWorkspaceCwd,
} from './workspace-manager.js';
export { createMcpValidateDelegate, defaultMcpHostProbe } from './workflow-mcp.js';
export type { McpValidateOptions, McpHostProbe, McpHostAnswer } from './workflow-mcp.js';

/**
 * The standalone Worker process of WB-012. It shares the Workbench's SQLite database (WORKBENCH_DATA_DIR) with
 * the API and the page — no HTTP between them — so a job enqueued in a browser keeps running with the page
 * closed and the API restarted. The built-in demonstration handler writes nothing outside the database; real
 * kinds register their own handlers here as the execution stages land.
 */
async function main(): Promise<void> {
  const workerId = process.env.WORKBENCH_WORKER_ID || undefined;
  const runtime = new WorkerRuntime({
    ...(workerId === undefined ? {} : { workerId }),
    pollIntervalMs: numberFromEnv('WORKBENCH_WORKER_POLL_MS', 2_000),
    leaseMs: numberFromEnv('WORKBENCH_WORKER_LEASE_MS', 60_000),
  });

  runtime.handle('workbench.echo', async job => ({
    outcome: 'succeeded',
    result: { echoed: job.payload, kind: job.kind, at: new Date().toISOString() },
  }));
  // The workflow engine's advance handler: the queue walks ready steps of frozen runs. The `opencode.run`
  // handler of WB-012 CP3a drives a real OpenCode session per attempt, in the project's registered root.
  {
    // The database is the same one the API uses (default dir or WORKBENCH_DATA_DIR) — the handlers are
    // registered unconditionally: a worker without them claims jobs only to fail them.
    const shared = process.env.WORKBENCH_DATA_DIR ?? defaultDataDirectory();
    const database = new WorkbenchDatabase({ dataDirectory: shared });
      // Opt-in test seam (the API's WORKBENCH_HULANE_COMMAND precedent): point the workspace manager's
      // hulane-control clients at a stand-in server. Unset in production, they spawn the repository's own
      // hulane server as always.
      const hulaneCommand = process.env.WORKBENCH_HULANE_COMMAND?.trim();
      const workspaceOptions = hulaneCommand === undefined || hulaneCommand === ''
        ? {}
        : { hulaneCommand: hulaneCommand.split(/\s+/) };
      // The workflow engine's advance handler: the queue walks ready steps of frozen runs. The `opencode.run`
      // handler of WB-012 CP3a drives a real OpenCode session per attempt, in the project's registered root —
      // or, when the job carries a workspace binding (WB-017), in that checked worktree. The worktree step's
      // injected executor (WB-017) prepares workspaces through the Hulane worktree capability; injection keeps
      // its priority, and a worker that leaves it out keeps the recorded settlement. The mcp step's injected
      // executor (REQ-37, D2=c) settles on the host's own MCP status list read through the adapter's read-only
      // seam — it starts no process and asks nothing else; a host that is not askable fails the step closed.
      runtime.handle('workflow.advance', createWorkflowAdvanceHandler(database, {
        delegates: {
          worktree: createWorktreeDelegate(database, workspaceOptions),
          mcp: createMcpValidateDelegate(database),
        },
      }));
      // The event store the attempt narrates into is the same table the page's streams read (WB-014).
      runtime.handle('opencode.run', createOpenCodeRunHandler(database, { events: database.executionEvents }));
      // The approval center's reaper (WB-015): rounds of expired-window harvests, rescheduled by each round.
      const reapIntervalMs = numberFromEnv('WORKBENCH_APPROVAL_REAP_MS', DEFAULT_REAP_INTERVAL_MS);
      runtime.handle('approval.expire', createApprovalExpireHandler(database, { intervalMs: reapIntervalMs }));
      enqueueApprovalExpire(database, { intervalMs: reapIntervalMs });
      // The cross-project scheduler's polling loop (WB-018): rounds of settle-then-dispatch decisions,
      // rescheduled by each round. The quota and the round gap ride the D5 environment knobs.
      const schedulerOptions = schedulerEnvOptions();
      runtime.handle('scheduler.round', createSchedulerRoundHandler(database, schedulerOptions));
      enqueueSchedulerRound(database, schedulerOptions);
      // The crash recovery channel (WB-019): rounds of read-only reconciliation over the crash residues the
      // other recovery semantics do not own. The round gap and the candidate cap ride the D3 environment
      // knobs; the startup enqueue picks a chain a crashed worker left behind.
      const recoveryOptions = recoveryEnvOptions();
      runtime.handle('recovery.reconcile', createRecoveryReconcileHandler(database, recoveryOptions));
      enqueueRecoveryRound(database, recoveryOptions);
  }

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      const forced = setTimeout(() => process.exit(1), 10_000);
      forced.unref();
      void runtime.stop().finally(() => process.exit(0));
    });
  }
  await runtime.run();
}

function numberFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

// Running as the main module starts the worker; importing it (tests) does not.
const invoked = process.argv[1] ? import.meta.url.endsWith(basename(process.argv[1])) : false;
if (invoked) await main();

function basename(path: string): string {
  const parts = path.replaceAll('\\', '/').split('/');
  return parts[parts.length - 1] ?? '';
}
