import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  AGENT_GATE_KIND, DELEGATE_STEP_KINDS, WorkbenchDatabase, profileIsReadOnly, readRoster, rosterProfileOf,
  type JobRecord, type WorkflowStepRecord,
} from '@hulane/workbench-database';
import { READONLY_AGENT_ID } from '@hulane/workbench-opencode-adapter';
import { workspaceCwdOf } from './workspace-manager.js';
import type { JobHandler } from './runtime.js';

/**
 * The kinds a run may delegate to a real `opencode.run` job (REQ-9's intake/design/review, REQ-37's agent
 * steps): the schema's own delegate list plus the agent kind, which delegates under the same deterministic
 * key when its frozen payload carries a legal instruction. Since REQ-43 the named agent is executed as
 * itself — routed through the roster and, for a profile beyond read-only, through the per-step
 * authorization gate; a payload that names no agent keeps the proven read-only executor of D1=a.
 * The schema list itself stays untouched — the schema's validation semantics are frozen.
 */
const DELEGATE_KINDS: readonly string[] = [...DELEGATE_STEP_KINDS, 'agent'];

const isDelegateKind = (kind: string): boolean => DELEGATE_KINDS.includes(kind);

/**
 * The instruction a delegate-kind step's frozen payload carries, verbatim. Present and 1–20 000 characters of
 * non-blank text means the step delegates; anything else (missing, blank, wrong type) means it does not — the
 * step keeps its recorded settlement, it is not skipped and it does not fail.
 */
export function delegateInstruction(payload: Record<string, unknown>): string | undefined {
  const instruction = payload.instruction;
  return typeof instruction === 'string' && instruction.length >= 1 && instruction.length <= 20_000 &&
    instruction.trim() !== ''
    ? instruction
    : undefined;
}

/** The deterministic idempotency key of one step's delegation job: the same step never spawns a second job. */
export function delegateJobKey(runId: string, stepKey: string): string {
  return `wf-delegate-${runId}-${stepKey}`;
}

export interface AdvanceDelegateResult {
  outcome: 'succeeded' | 'failed';
  output?: Record<string, unknown>;
  error?: string;
}

/**
 * A delegate runs one delegated step kind. Delegates are the seam the Hulane tools plug into: an injected
 * delegate keeps the highest priority; without one, an instructed intake/design/review step delegates to a
 * real `opencode.run` job (REQ-9 / WB-012 CP3b), and the worktree/pr_evidence coordination kinds record
 * themselves — their real actions live in Hulane's own control plane.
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

export function enqueueWorkflowAdvance(
  database: WorkbenchDatabase, runId: string, projectId: string,
): { job: JobRecord; created: boolean } {
  // Every advance is its own submission: the queue retries THIS job on failure, and the gate's release
  // enqueues the next one. Same-run advances are serialized by the per-project mutex. The run id rides the
  // row too, so the approval reaper can find and stop the advance a gate suspension left behind. The created
  // job is returned so a caller that binds it (the cross-project scheduler's dispatch) can record the id.
  return database.jobs.enqueue({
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
 * frozen template's command as a direct argv (no shell — protected actions never degrade to one), in the work
 * item's checked workspace worktree when it has a ready one, else in the project's repository root (WB-017);
 * a gate pauses the whole advance job at `waiting_approval` until the person's decision enqueues the next
 * advance; a condition decides deterministically from a prior step's stored output; a delegate-kind step
 * carrying an instruction (REQ-9 / WB-012 CP3b, and REQ-37's agent steps under the same key) is enqueued as a
 * real `opencode.run` job and the walk ends for the round — the delegate job's own completion enqueues the
 * settling advance. Before the walk, every delegate-kind step left running by an earlier round is settled from
 * its job: succeeded completes it, spent states fail the run, and a job still in flight ends this round with a
 * waiting note (never `waiting_approval` — that state belongs to a person's gate and would wedge the approval
 * suspension).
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
    if (['succeeded', 'failed', 'cancelled', 'needs_attention'].includes(detail.run.status)) {
      // needs_attention is the recovery channel's park (WB-019): the run sits with an open danger finding
      // until a person disposes of it, and an advance that reaches it here has nothing to do — the walk
      // never starts a step in a parked run.
      return { outcome: 'succeeded', result: { note: `run 已是 ${detail.run.status}，无事可做` } };
    }
    const repoRoot = projectRepoRoot(database, detail.run.work_item_id);
    // The work item's ready workspace decides where code/test run (WB-017): its checked worktree when the
    // mapping exists and the world matches it, the repository root otherwise. Resolved once per advance and
    // remembered, so a mapped-but-unusable workspace narrates its fallback once, not per step.
    let stepCwd: { cwd: string; problems: string[] } | undefined;
    let fallbackNarrated = false;
    const cwdForCodeTest = (): { cwd: string; problems: string[] } => {
      if (stepCwd === undefined) {
        const resolved = workspaceCwdOf(database, detail.run.work_item_id, repoRoot);
        stepCwd = { cwd: resolved.cwd, problems: resolved.problems };
      }
      return stepCwd;
    };

    // The settlement scan (REQ-9): steps of a delegate kind left running by an earlier round settle from the
    // job their delegation enqueued, keyed deterministically. Idempotent by construction — a replayed advance
    // finds an already-settled step (no longer running) and re-does nothing.
    const waiting: string[] = [];
    for (const step of detail.steps.filter(row => row.status === 'running' && isDelegateKind(row.kind))) {
      const delegateJob = database.jobs.byIdempotencyKey(delegateJobKey(runId, step.step_key));
      if (delegateJob === null) {
        // A crash between startStep and the enqueue: re-enqueue on the same deterministic key (self-heal).
        // A named agent step re-enters the same roster route first — the replay can never bypass the
        // authorization gate: without an approved approval row the step sits at its gate again, exactly
        // as a walk that reaches it fresh would leave it.
        const instruction = delegateInstruction(step.payload);
        if (instruction === undefined) {
          // Unreachable through this handler (a step only runs when its delegation was decided); no job and
          // no instruction can never settle — fail it with a reason a person can act on.
          database.workflows.failStep(runId, step.step_key, '委托步骤没有对应的委托作业，且载荷缺少可委托的指令');
          return { outcome: 'failed', error: `步骤 ${step.step_key} 的委托作业缺失且无法补入队`, retry: false };
        }
        let agent: string | undefined;
        let workspaceId: string | undefined;
        if (step.kind === 'agent') {
          const routed = routeNamedAgentStep(database, runId, step, repoRoot);
          if (routed.outcome === 'failed') {
            database.workflows.failStep(runId, step.step_key, routed.reason);
            return { outcome: 'failed', error: `步骤 ${step.step_key} 的具名 agent 无法执行：${routed.reason}`, retry: false };
          }
          if (routed.outcome === 'gate') {
            database.workflows.requestGateApproval(runId, step.step_key, {
              gateKind: AGENT_GATE_KIND, evidence: routed.evidence,
            });
            return { outcome: 'waiting_approval', reason: `agent 授权门 ${step.step_key}（${routed.agent}）等待审批` };
          }
          agent = routed.agent;
          workspaceId = routed.workspaceId;
        }
        const { job: healed, created } =
          enqueueDelegateJob(database, job.project_id, runId, step, instruction, { agent, workspaceId });
        if (created) {
          database.workflows.appendEvent(runId, step.id, 'engine', 'step_delegated', {
            step: step.step_key, kind: step.kind, job_id: healed.id, instruction_chars: instruction.length,
          }, new Date().toISOString());
        }
        waiting.push(step.step_key);
        continue;
      }
      if (delegateJob.state === 'succeeded') {
        // The answer's full text stays in the delegate job's result; the step records where it lives. The
        // intake/design/review settlement keeps the frozen four-field shape (workbench-workflow-engine:
        // job_id/session_id/answer_chars/duration_ms, nothing else). An agent step additionally records the
        // executed agent as it actually ran: the `opencode.run` handler proves and switches every session to
        // the read-only agent before any prompt (REQ-37 D1=a), so when the result names no agent the
        // executor it ran was — provably — the read-only one. A named step agent is never executed.
        const result = delegateJob.result ?? {};
        const answer = typeof result.answer === 'string' ? result.answer : '';
        database.workflows.completeStep(runId, step.step_key, {
          job_id: delegateJob.id,
          session_id: typeof result.sessionId === 'string' ? result.sessionId : null,
          ...(step.kind === 'agent'
            ? { agent: typeof result.agent === 'string' ? result.agent : READONLY_AGENT_ID }
            : {}),
          answer_chars: answer.length,
          duration_ms: typeof result.durationMs === 'number' ? result.durationMs : null,
        });
        continue;
      }
      if (['failed', 'cancelled', 'needs_attention'].includes(delegateJob.state)) {
        // The delegate job's attempt budget is spent: the walk does not retry what already retried.
        const reason = (delegateJob.error ?? `委托作业 ${delegateJob.state}`).slice(0, 2000);
        database.workflows.failStep(runId, step.step_key, reason);
        return { outcome: 'failed', error: `步骤 ${step.step_key} 的委托作业 ${delegateJob.state}：${reason}`, retry: false };
      }
      // pending / running: the job is in flight or waiting out its backoff. This round ends here — never
      // with waiting_approval, which is a person's gate state and would wedge the approval suspension.
      waiting.push(step.step_key);
    }
    if (waiting.length > 0) {
      return {
        outcome: 'succeeded',
        result: { note: `等待委托作业结算：${waiting.join('、')}（结算后由下一次推进续走）`, awaiting: waiting },
      };
    }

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
          const { cwd, problems } = cwdForCodeTest();
          if (problems.length > 0 && !fallbackNarrated) {
            // A mapped workspace that failed its check already sits at needs_attention; the step still runs
            // in the repository root the frozen template always meant, and the fallback is narrated once.
            fallbackNarrated = true;
            database.workflows.appendEvent(runId, step.id, 'engine', 'workspace_fallback', {
              workspace_id: null, cwd: repoRoot, problems: problems.slice(0, 5),
            }, new Date().toISOString());
          }
          try {
            const outcome = await runCommand(command, cwd, timeoutMs, signal);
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
          // A delegate kind with an instruction becomes a real `opencode.run` job (REQ-9): the walk ends for
          // this round, the delegate job's own completion enqueues the advance that settles it. An injected
          // delegate still wins — the seam the Hulane tools plug into keeps its priority. An agent step is
          // routed through the roster first (REQ-43): a read-only profile delegates straight through under
          // its own name; a profile beyond read-only either sits at its authorization gate (frozen scope,
          // named agent, roster profile) or — once the controlled channel approved it — delegates on the
          // same deterministic key; everything else fails closed with a human-readable reason.
          const instruction = isDelegateKind(step.kind) ? delegateInstruction(step.payload) : undefined;
          if (instruction !== undefined && options.delegates?.[step.kind] === undefined) {
            let named: string | undefined;
            let workspaceId: string | undefined;
            if (step.kind === 'agent') {
              const routed = routeNamedAgentStep(database, runId, step, repoRoot);
              if (routed.outcome === 'failed') {
                database.workflows.failStep(runId, key, routed.reason);
                return { outcome: 'failed', error: `步骤 ${key} 的具名 agent 无法执行：${routed.reason}`, retry: false };
              }
              if (routed.outcome === 'gate') {
                database.workflows.requestGateApproval(runId, key, {
                  gateKind: AGENT_GATE_KIND, evidence: routed.evidence,
                });
                // The job pauses here; the person's approve enqueues the next advance, whose settlement
                // scan finds the approved row and delegates — the nail: no dispatch before approval.
                return { outcome: 'waiting_approval', reason: `agent 授权门 ${key}（${routed.agent}）等待审批` };
              }
              named = routed.agent;
              workspaceId = routed.workspaceId;
            }
            const { job: delegateJob, created } =
              enqueueDelegateJob(database, job.project_id, runId, step, instruction, { agent: named, workspaceId });
            if (created) {
              // The audit says the step was handed out — keys and sizes only, never the instruction text.
              database.workflows.appendEvent(runId, step.id, 'engine', 'step_delegated', {
                step: key, kind: step.kind, job_id: delegateJob.id, instruction_chars: instruction.length,
              }, new Date().toISOString());
            }
            return {
              outcome: 'succeeded',
              result: {
                note: `步骤 ${key} 已委托 opencode.run 作业 ${delegateJob.id}（结算后由下一次推进续走）`,
                delegated: { step: key, kind: step.kind, job_id: delegateJob.id },
              },
            };
          }
          // The other coordination kinds record themselves — their real actions live in Hulane's own control
          // plane (the worktree, the PR and their guards are Hulane's; the workflow orders and records
          // them). An agent step without a legal instruction stays on the same recorded settlement (D1=a:
          // delegation is opt-in per definition, a legacy or instruction-less step is never failed for it).
          // Injected delegates override the default when a real runner lands.
          const coordination =
            ['intake', 'design', 'review', 'pr_evidence', 'worktree', 'agent'].includes(step.kind);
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

/**
 * Enqueues one step's delegation as a real `opencode.run` job under the deterministic key: the frozen
 * instruction rides verbatim, the title names the run and the step, the step's own timeout bounds the attempt
 * (the executor's 120 s default otherwise), and the run id rides the row so the Worker can chain the settling
 * advance. Since REQ-43 an agent step's named agent rides the payload too — the executor proves it against
 * its roster profile before any prompt; a delegation that names no agent stays on the read-only executor as
 * before. A replayed submission returns the stored job — never a second one.
 */
function enqueueDelegateJob(
  database: WorkbenchDatabase, projectId: string, runId: string,
  step: WorkflowStepRecord, instruction: string, named: { agent?: string; workspaceId?: string } = {},
): { job: JobRecord; created: boolean } {
  return database.jobs.enqueue({
    kind: 'opencode.run',
    projectId,
    idempotencyKey: delegateJobKey(runId, step.step_key),
    payload: {
      instruction,
      title: `wf ${runId.slice(0, 8)} ${step.step_key}`,
      timeoutMs: step.timeout_ms ?? 120_000,
      ...(named.agent === undefined ? {} : { agent: named.agent }),
      ...(named.workspaceId === undefined ? {} : { workspaceId: named.workspaceId }),
    },
    workflowRunId: runId,
  });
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

/**
 * The roster route one named agent step takes when its delegation is due (REQ-43). Every branch fails
 * closed: a payload without a legal agent name, a missing, unreadable or non-registering roster, or a
 * worktree-bound profile without a usable bound worktree all refuse the delegation with a human-readable
 * reason — nothing is dispatched, no successor moves. A read-only profile without a worktree declaration
 * passes straight through under its own name (the same strength the built-in chain proves, binding
 * optional as before); a profile beyond read-only — or one the entry declares worktree-bound — carries
 * the ready workspace binding on the delegation (the executor re-verifies it before anything starts),
 * and may only pass when the controlled channel has already approved THIS step — otherwise the step sits
 * at its authorization gate with the agent identity and the roster profile frozen into the audit.
 */
type NamedAgentRoute =
  | { outcome: 'delegate'; agent: string; workspaceId?: string }
  | { outcome: 'gate'; agent: string; workspaceId?: string; evidence: Record<string, unknown> }
  | { outcome: 'failed'; reason: string };

function routeNamedAgentStep(
  database: WorkbenchDatabase, runId: string, step: WorkflowStepRecord, repoRoot: string,
): NamedAgentRoute {
  const raw = step.payload.agent;
  const named = typeof raw === 'string' && raw.trim() !== '' && raw.length <= 100 ? raw : null;
  if (named === null) {
    return { outcome: 'failed', reason: '步骤载荷的具名 agent 不合法（应为 1–100 字符的非空文本）' };
  }
  const roster = readRoster(repoRoot);
  const profile = roster === null ? null : rosterProfileOf(roster, named);
  if (profile === null) {
    return { outcome: 'failed', reason: `agent "${named}" 不在工作流执行名册内（名册缺失、不可读或条目不存在），拒绝执行` };
  }
  // The radius bound lands before the gate: a worktree-bound profile without a usable bound worktree is
  // refused outright, so a person is never asked to approve an execution that could not run anyway. A
  // profile beyond read-only is always worktree-bound (R4); a read-only entry binds only when its owner
  // declared the flag.
  const worktreeBound = profile.worktreeRequired || !profileIsReadOnly(profile);
  if (worktreeBound) {
    const run = database.workflows.findRun(runId)!;
    const resolved = workspaceCwdOf(database, run.work_item_id, repoRoot);
    if (resolved.workspace === null || resolved.problems.length > 0) {
      return {
        outcome: 'failed',
        reason: `agent "${named}" 的名册 profile 要求绑定 ready 工作区，而运行工作项没有可用的已映射工作区，拒绝执行`,
      };
    }
    if (!profileIsReadOnly(profile) && database.workflows.approvedGateApprovalOf(runId, step.step_key) === null) {
      return {
        outcome: 'gate',
        agent: named,
        workspaceId: resolved.workspace.id,
        evidence: {
          gate: AGENT_GATE_KIND, agent: named,
          allowedTools: [...profile.allowedTools], worktreeRequired: profile.worktreeRequired,
          readonly_profile: false,
          basis: '只读性判定依据：名册 profile 工具面超出只读集（read/glob/list），需受控通道逐次核准后方可委托',
        },
      };
    }
    return { outcome: 'delegate', agent: named, workspaceId: resolved.workspace.id };
  }
  return { outcome: 'delegate', agent: named };
}

export type { JobRecord };
