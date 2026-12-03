import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { WorkbenchDatabase, type JobRecord } from '@hulane/workbench-database';
import type { JobHandler } from './runtime.js';

export interface AdvanceDelegateResult {
  outcome: 'succeeded' | 'failed';
  output?: Record<string, unknown>;
  error?: string;
}

/**
 * A delegate runs one delegated step kind (worktree, intake, design, review, pr_evidence). Delegates are the
 * seam the Hulane tools plug into: CP4 wires the worktree delegate to the checkout's own hulane MCP; the other
 * kinds are coordination steps whose record IS the deliverable until their real runners land.
 */
export type AdvanceDelegate = (
  step: { key: string; kind: string; payload: Record<string, unknown> },
  context: { runId: string; repoRoot: string; signal: AbortSignal },
) => Promise<AdvanceDelegateResult>;

export interface WorkflowAdvanceOptions {
  /** Runs commands of code/test steps; defaults to execFile with no shell, argv split on spaces. */
  runCommand?: (command: string, cwd: string, timeoutMs: number, signal: AbortSignal) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Delegates by step kind; a kind without one fails the step with a reason a person can act on. */
  delegates?: Record<string, AdvanceDelegate>;
}

export function enqueueWorkflowAdvance(database: WorkbenchDatabase, runId: string, projectId: string): void {
  // Every advance is its own submission: the queue retries THIS job on failure, and the gate's release
  // enqueues the next one. Same-run advances are serialized by the per-project mutex. The run id rides the
  // row too, so the approval reaper can find and stop the advance a gate suspension left behind.
  database.jobs.enqueue({
    kind: 'workflow.advance',
    projectId,
    idempotencyKey: `wf-adv-${runId}-${randomUUID()}`,
    payload: { runId },
    workflowRunId: runId,
    maxAttempts: 3,
  });
}

/**
 * The `workflow.advance` handler of WB-013: walks a run's ready steps until the DAG blocks. code/test run the
 * frozen template's command as a direct argv (no shell — protected actions never degrade to one); a gate pauses
 * the whole advance job at `waiting_approval` until the person's decision enqueues the next advance; a
 * condition decides deterministically from a prior step's stored output; delegated kinds go to their delegate.
 */
export function createWorkflowAdvanceHandler(
  database: WorkbenchDatabase,
  options: WorkflowAdvanceOptions = {},
): JobHandler {
  const runCommand = options.runCommand ?? defaultRunCommand;
  return async (job, signal): Promise<
    { outcome: 'succeeded'; result: Record<string, unknown> } |
    { outcome: 'failed'; error: string; retry?: boolean } |
    { outcome: 'waiting_approval'; reason: string }
  > => {
    const runId = String((job.payload as { runId?: unknown }).runId ?? '');
    const detail = database.workflows.detail(runId);
    if (detail === null) {
      return { outcome: 'failed', error: `workflow.advance: run ${runId} 不存在`, retry: false };
    }
    if (['succeeded', 'failed', 'cancelled'].includes(detail.run.status)) {
      return { outcome: 'succeeded', result: { note: `run 已是 ${detail.run.status}，无事可做` } };
    }
    const repoRoot = projectRepoRoot(database, detail.run.work_item_id);

    // Walk until the DAG blocks or the walk budget runs out (a 50-step definition cannot loop forever).
    for (let walked = 0; walked < 50; walked++) {
      const ready = database.workflows.readySteps(runId);
      if (ready.length === 0) {
        const run = database.workflows.findRun(runId)!;
        if (run.status === 'running') {
          return { outcome: 'waiting_approval', reason: '工作流在等待人工决策' };
        }
        return { outcome: 'succeeded', result: { note: `DAG 已推进到位：${run.status}` } };
      }
      const key = ready[0];
      const step = detail.steps.find(row => row.step_key === key)!;
      database.workflows.startStep(runId, key);
      if (signal.aborted) return { outcome: 'failed', error: 'worker 正在停止', retry: true };

      switch (step.kind) {
        case 'gate': {
          database.workflows.requestGateApproval(runId, key);
          // The job pauses here; the person's approve (CP4 API) enqueues the next advance.
          return { outcome: 'waiting_approval', reason: `门禁 ${key} 等待审批` };
        }
        case 'condition': {
          const skipWhen = (step.payload as { skip_when?: { step?: string; field?: string; equals?: unknown } }).skip_when;
          if (skipWhen?.step !== undefined && skipWhen.field !== undefined) {
            // Outputs are read live: earlier steps of THIS walk finished since the snapshot was taken.
            const prior = database.workflows.stepsOf(runId).find(row => row.step_key === skipWhen.step);
            const value = (prior?.output as Record<string, unknown> | null)?.[skipWhen.field!];
            if (value === skipWhen.equals) {
              database.workflows.skipStep(runId, key, `条件命中：${skipWhen.step}.${skipWhen.field} === ${JSON.stringify(skipWhen.equals)}`);
              break;
            }
          }
          database.workflows.completeStep(runId, key, { evaluated: true, skipped: false });
          break;
        }
        case 'code':
        case 'test': {
          const command = String((step.payload as { command?: unknown }).command ?? '');
          const timeoutMs = step.timeout_ms ?? 300_000;
          try {
            const outcome = await runCommand(command, repoRoot, timeoutMs, signal);
            if (outcome.exitCode !== 0) {
              database.workflows.failStep(runId, key, `${command} 退出码 ${outcome.exitCode}：${tail(outcome.stderr || outcome.stdout)}`);
              return { outcome: 'failed', error: `步骤 ${key} 的命令失败`, retry: true };
            }
            database.workflows.completeStep(runId, key, { exitCode: 0, stdout: tail(outcome.stdout) });
          } catch (error) {
            database.workflows.failStep(runId, key, `${command}：${error instanceof Error ? error.message : String(error)}`);
            return { outcome: 'failed', error: `步骤 ${key} 的命令无法启动`, retry: true };
          }
          break;
        }
        default: {
          // The coordination kinds record themselves — their real actions live in Hulane's own control
          // plane (the worktree, the PR and their guards are Hulane's; the workflow orders and records
          // them). Injected delegates override the default when a real runner lands.
          const coordination = ['intake', 'design', 'review', 'pr_evidence', 'worktree'].includes(step.kind);
          const recorded = async () => ({ outcome: 'succeeded' as const, output: { recorded: step.payload } });
          const delegate = options.delegates?.[step.kind] ?? (coordination ? recorded : undefined);
          if (delegate === undefined) {
            database.workflows.failStep(runId, key, `步骤类型 ${step.kind} 没有已注册的执行器`);
            return { outcome: 'failed', error: `步骤 ${key}（${step.kind}）缺少执行器`, retry: false };
          }
          const answer = await delegate(
            { key, kind: step.kind, payload: step.payload }, { runId, repoRoot, signal });
          if (answer.outcome === 'failed') {
            database.workflows.failStep(runId, key, answer.error ?? '委托步骤失败');
            return { outcome: 'failed', error: `步骤 ${key} 的委托失败`, retry: true };
          }
          database.workflows.completeStep(runId, key, answer.output ?? {});
        }
      }
    }
    return { outcome: 'succeeded', result: { note: '推进预算用尽，下一轮继续' } };
  };
}

function projectRepoRoot(database: WorkbenchDatabase, workItemId: string): string {
  const row = database.connection.prepare(`
    SELECT p.repo_root AS root FROM work_items w JOIN projects p ON p.id = w.project_id WHERE w.id = ?
  `).get(workItemId) as { root: string } | undefined;
  if (row === undefined) throw new Error(`执行工作项 ${workItemId} 不存在`);
  return row.root;
}

function tail(text: string, max = 400): string {
  const clean = text.slice(-max).trim();
  return clean;
}

/** The default command runner: direct argv, no shell — the frozen template's words are the sanctioned path. */
function defaultRunCommand(
  command: string, cwd: string, timeoutMs: number, signal: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const argv = command.trim().split(/\s+/);
  return new Promise((resolve, reject) => {
    execFile(argv[0]!, argv.slice(1), { cwd, timeout: timeoutMs, signal, maxBuffer: 1_000_000 }, (error, stdout, stderr) => {
      const exitCode = error && typeof (error as { code?: unknown }).code === 'number'
        ? (error as { code: number }).code
        : error ? -1 : 0;
      if (error && exitCode === -1 && !signal.aborted) { reject(error); return; }
      resolve({ exitCode, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export type { JobRecord };
