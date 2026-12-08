import { randomUUID } from 'node:crypto';
import {
  WorkbenchDatabase, classifyCrashResidue, redactText,
  type WorkflowStepRecord,
} from '@hulane/workbench-database';
import { HulaneMcpClient } from '@hulane/workbench-hulane-adapter';
import { enqueueWorkflowAdvance } from './workflow-advance.js';
import type { JobHandler } from './runtime.js';

/**
 * The recovery channel of WB-019: a persistent self-chaining `recovery.reconcile` job (the approval-expire /
 * scheduler.round shape) whose rounds scan the crash residues the existing recovery semantics do not own, read
 * only read-only external facts, classify from the frozen payload alone, and land the result — a deterministic
 * replay settled in place, or a `needs_attention` finding plus the run-level park, waiting for a person. The
 * dangerous classes never re-execute anything: the channel's code path does not even contain a creating tool
 * call — "no duplicated Issue/worktree" is structural, not a promise.
 */

/** How often the next reconcile round is due; `WORKBENCH_RECOVERY_ROUND_MS` overrides it (D3). */
export const DEFAULT_RECOVERY_ROUND_INTERVAL_MS = 60_000;

/** The per-round candidate cap across all scan classes; `WORKBENCH_RECOVERY_MAX_CANDIDATES` overrides it (D3). */
export const DEFAULT_RECOVERY_MAX_CANDIDATES = 10;

/** One target's external-read budget; the round itself stays inside its job lease on top of this. */
export const DEFAULT_EXTERNAL_TIMEOUT_MS = 10_000;

export interface RecoveryRoundOptions {
  /** The gap between one round and the next round's due time. */
  intervalMs?: number;
  /** The maximum number of candidates one round consumes across all scan classes. */
  maxCandidates?: number;
  /** The budget of one target's external read. */
  externalTimeoutMs?: number;
  /**
   * The read-only external fact reader; tests inject a fake or a hanging reader. The default reads
   * `hulane_status` for a target whose work item carries an active workspace naming a Hulane ticket, and a
   * local filesystem existence check for a workspace target — nothing else, and never a creating tool.
   */
  readExternalFacts?: ExternalFactReader;
}

/** What one external read answers: the facts, the read-only tools they came from, and whether it timed out. */
export interface ExternalFactAnswer {
  facts: Record<string, unknown> | null;
  tools: readonly string[];
  timedOut: boolean;
}

export interface ExternalFactTarget {
  projectId: string;
  workItemId?: string | null;
  hulaneWorkItemId?: string | null;
  worktreePath?: string | null;
}

export type ExternalFactReader =
  (target: ExternalFactTarget, timeoutMs: number) => Promise<ExternalFactAnswer>;

export interface RecoveryEnvOptions {
  intervalMs?: number;
  maxCandidates?: number;
}

/** Reads the two D3 environment knobs once; invalid values fail loudly at registration time. */
export function recoveryEnvOptions(env: NodeJS.ProcessEnv = process.env): RecoveryEnvOptions {
  const options: RecoveryEnvOptions = {};
  const roundRaw = env.WORKBENCH_RECOVERY_ROUND_MS;
  if (roundRaw !== undefined) {
    const value = Number(roundRaw);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error('WORKBENCH_RECOVERY_ROUND_MS must be a positive integer');
    }
    options.intervalMs = value;
  }
  const maxRaw = env.WORKBENCH_RECOVERY_MAX_CANDIDATES;
  if (maxRaw !== undefined) {
    const value = Number(maxRaw);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error('WORKBENCH_RECOVERY_MAX_CANDIDATES must be an integer of at least 1');
    }
    options.maxCandidates = value;
  }
  return options;
}

/**
 * Enqueues the recovery channel's first round, unless a round is already queued or in flight — the chain a
 * crash can leave behind is picked up here again. The job rides one registered project (a job needs a home
 * project for the queue's foreign key and mutex); the reconciliation itself is global over every project's
 * residues. Returns the created or replayed job, or null when no project exists to host it yet.
 */
export function enqueueRecoveryRound(
  database: WorkbenchDatabase, options: RecoveryRoundOptions = {},
): { jobId: string; created: boolean } | null {
  const live = database.jobs.list({ states: ['pending', 'running', 'waiting_approval'] })
    .some(job => job.kind === 'recovery.reconcile');
  if (live) return null;
  const host = database.projects.list().at(0);
  if (host === undefined) return null; // no project registered yet: the next start tries again
  const result = database.jobs.enqueue({
    kind: 'recovery.reconcile',
    projectId: host.id,
    idempotencyKey: `recovery-round-${randomUUID()}`,
    payload: {
      intervalMs: options.intervalMs ?? DEFAULT_RECOVERY_ROUND_INTERVAL_MS,
      maxCandidates: options.maxCandidates ?? DEFAULT_RECOVERY_MAX_CANDIDATES,
    },
    maxAttempts: 5,
  });
  return { jobId: result.job.id, created: result.created };
}

/**
 * The default read-only fact reader. For a target whose work item has an active workspace naming a Hulane
 * ticket: one `hulane_status` call (a read-only fact source), bounded by the timeout — a timeout is recorded
 * as unreachable, never faked into facts. For a workspace target: one local filesystem existence check. A
 * target with neither external handle reads nothing (not a timeout — simply nothing to read). No creating tool
 * appears anywhere in this code path.
 */
export function defaultExternalFactReader(
  database: WorkbenchDatabase, hulaneCommand?: readonly string[],
): ExternalFactReader {
  return async (target, timeoutMs): Promise<ExternalFactAnswer> => {
    if (target.hulaneWorkItemId !== null && target.hulaneWorkItemId !== undefined) {
      const project = database.projects.find(target.projectId);
      if (project === null) return { facts: null, tools: [], timedOut: false };
      const client = new HulaneMcpClient({
        ...(hulaneCommand === undefined ? {} : { command: hulaneCommand }),
        cwd: project.repo_root,
        callTimeoutMs: timeoutMs,
        startTimeoutMs: timeoutMs,
      });
      try {
        await client.start();
        const status = await client.call<{ item?: Record<string, unknown> }>(
          'hulane_status', { id: target.hulaneWorkItemId });
        const item = status.structured.item ?? {};
        return {
          facts: {
            source: 'hulane_status',
            item: {
              id: target.hulaneWorkItemId,
              status: typeof item.status === 'string' ? item.status : null,
              revision: typeof item.revision === 'number' ? item.revision : null,
              title: typeof item.title === 'string' ? item.title : null,
              issue_pending: item.issue_pending === true,
              issue_number: typeof item.issue_number === 'number' ? item.issue_number : null,
              github_issue_url: typeof item.github_issue_url === 'string' ? item.github_issue_url : null,
            },
          },
          tools: ['hulane_status'],
          timedOut: false,
        };
      } catch {
        return { facts: null, tools: ['hulane_status'], timedOut: true };
      } finally {
        await client.stop().catch(() => undefined);
      }
    }
    if (target.worktreePath !== null && target.worktreePath !== undefined) {
      const { existsSync } = await import('node:fs');
      return {
        facts: { source: 'local_filesystem', worktree_path_exists: existsSync(target.worktreePath) },
        tools: ['local_filesystem'],
        timedOut: false,
      };
    }
    return { facts: null, tools: [], timedOut: false };
  };
}

/** The work item (and its active workspace's Hulane ticket) a finding target hangs off, if any. */
function externalTargetOf(
  database: WorkbenchDatabase, workItemId: string | null,
): ExternalFactTarget | null {
  if (workItemId === null) return null;
  const item = database.connection.prepare(
    'SELECT id, project_id FROM work_items WHERE id = ?').get(workItemId) as
    { id: string; project_id: string } | undefined;
  if (item === undefined) return null;
  const workspace = database.connection.prepare(`
    SELECT hulane_work_item_id, worktree_path FROM work_item_workspaces
    WHERE work_item_id = ? AND state != 'removed' LIMIT 1
  `).get(workItemId) as { hulane_work_item_id: string; worktree_path: string | null } | undefined;
  const hulaneWorkItemId = workspace?.hulane_work_item_id ?? null;
  const worktreePath = workspace?.worktree_path ?? null;
  if (hulaneWorkItemId === null && worktreePath === null) return null; // nothing external to read
  return { projectId: item.project_id, workItemId: item.id, hulaneWorkItemId, worktreePath };
}

/**
 * The channel's own bound on one external read, on top of whatever the reader enforces: whatever the reader
 * does — hang, throw, or answer late — the round gets an answer within `timeoutMs`, the facts stay null and
 * the read is recorded as unreachable. The single-target read budget the spec names lives HERE, not in the
 * reader's good behavior.
 */
function withExternalBound(
  read: Promise<ExternalFactAnswer>, timeoutMs: number, fallbackTool: string,
): Promise<ExternalFactAnswer> {
  return new Promise<ExternalFactAnswer>(resolve => {
    // The bound is deliberately NOT unref'd: it must fire while the round is in flight even when it is the
    // only scheduled handle (a hanging external read leaves nothing else). An unref'd timer lets the event
    // loop drain and the process exit with the read still pending — on Node 20/22 test runners that kills
    // the whole file with `cancelledByParent` instead of recording the timeout the round exists to record.
    const timer = setTimeout(() => resolve({ facts: null, tools: [fallbackTool], timedOut: true }), timeoutMs);
    read.then(
      answer => { clearTimeout(timer); resolve(answer); },
      () => { clearTimeout(timer); resolve({ facts: null, tools: [fallbackTool], timedOut: true }); },
    );
  });
}

/**
 * The frozen mirror facts one `issue_pending`-stuck link row carries (the scan's read) — what the verdict below
 * compares the `hulane_status` answer against.
 */
export interface FlushMirrorResidue {
  hulaneWorkItemId: string;
  externalStatus: string;
  externalRevision: number;
  versionTitle: string;
}

/** The read-only verdict for one stuck link: repair the mirror, stop at a conflict, or stop for a person. */
export type FlushMirrorVerdict =
  | { action: 'repair'; reason: string }
  | { action: 'conflict'; reason: string }
  | { action: 'needs_attention'; reason: string }
  | { action: 'pending_online'; reason: string };

/**
 * The verdict for one `issue_pending`-stuck link, decided by the frozen local facts and one `hulane_status`
 * answer alone — the AC3 rework's three branches plus the ordinary state the channel must leave alone:
 *
 * - remote still `issue_pending` → the flush's online window never came; the existing pendingSync flow owns
 *   the row and the recovery channel opens nothing and writes nothing.
 * - the Issue provably exists (pending=false with a real issue number and GitHub URL) and everything except
 *   the flush's own +1 revision move matches the frozen facts (ticket id, title, external status) → the lost
 *   `recordFlush` replays as a pure mirror repair. No issue is created — nothing here could.
 * - the Issue exists but the revision or status moved beyond the flush → the existing verify path's conflict:
 *   a person resolves it, nothing is auto-cleared.
 * - anything else — no answer, a mismatched ticket id, a title that does not match the requirement version,
 *   malformed fields — stops at needs_attention; the mirror is never cleared and never guessed at (D1).
 */
export function classifyFlushResidue(local: FlushMirrorResidue, item: Record<string, unknown>): FlushMirrorVerdict {
  if (typeof item.id === 'string' && item.id !== local.hulaneWorkItemId) {
    return { action: 'needs_attention', reason: 'hulane_status 应答的工单号与镜像不符，归属不可证，停待人工处置' };
  }
  if (item.issue_pending === true) {
    return { action: 'pending_online', reason: '远端仍未 flush（正常离线窗口），非崩溃残留，归既有 pendingSync 通道' };
  }
  const flushed = Number.isSafeInteger(item.issue_number) && (item.issue_number as number) >= 1 &&
    typeof item.github_issue_url === 'string' && item.github_issue_url.startsWith('https://github.com/') &&
    (item.github_issue_url as string).length <= 300;
  if (!flushed) {
    return { action: 'needs_attention', reason: '远端应答缺少可证的 Issue 字段（编号/URL 不完整），镜像不动，停待人工处置' };
  }
  if (item.title !== local.versionTitle) {
    return { action: 'needs_attention', reason: '远端标题与需求版本标题不符，归属不可证，镜像不动，停待人工处置' };
  }
  if (typeof item.status !== 'string' || !Number.isSafeInteger(item.revision)) {
    return { action: 'needs_attention', reason: '远端应答缺少状态/revision 字段，flush 效果不可证（D1：不猜），停待人工处置' };
  }
  if (item.status !== local.externalStatus || item.revision !== local.externalRevision + 1) {
    return { action: 'conflict', reason: '远端在 flush 之外还有变更（状态或 revision 越过 flush 自增），转 conflict 停待人工' };
  }
  return { action: 'repair', reason: '远端 flush 成功而本地记录丢失：Issue 存在且工单号/标题匹配、状态未变、revision 恰为 flush 自增——确定性修复镜像' };
}

/**
 * The division-of-labor discriminator at the moment of use: a run whose `workflow.advance` job still holds an
 * unexpired lease is ALIVE — some worker is executing it right now, and the queue's lease is the truth of
 * that. The scan's snapshot can go stale while a round reads external facts (the queue's mutex is per
 * project, the round rides one host project, other projects' advances keep running), so the round re-checks
 * before it spends an external read or lands any write: a live advance means zero findings, zero park, zero
 * cancellation for that run — the lease-held job is never written (WB-019 boundary SHALL).
 */
function runHasLiveAdvance(database: WorkbenchDatabase, runId: string): boolean {
  return database.connection.prepare(`
    SELECT 1 FROM jobs
    WHERE workflow_run_id = ? AND kind = 'workflow.advance'
      AND state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at > ?
    LIMIT 1
  `).get(runId, new Date().toISOString()) !== undefined;
}

/** The run's live advance jobs get the queue's own two-phase cancellation (the approval-expire shape). */
function cancelInFlightAdvances(database: WorkbenchDatabase, runId: string): string[] {
  const live = database.connection.prepare(`
    SELECT id, state, lease_expires_at FROM jobs WHERE workflow_run_id = ? AND kind = 'workflow.advance'
      AND state IN ('pending','running','waiting_approval')
  `).all(runId) as Array<{ id: string; state: string; lease_expires_at: string | null }>;
  const requested: string[] = [];
  for (const row of live) {
    // B1's predicate again, at the write itself: between the round's re-check and this cancel, a pending
    // advance can be claimed under a fresh lease — a lease-held running job is never written, the queue
    // owns it (the parked run makes that advance a no-op success anyway).
    if (row.state === 'running' && row.lease_expires_at !== null &&
        row.lease_expires_at > new Date().toISOString()) {
      continue;
    }
    try {
      database.jobs.requestCancel(row.id, 1);
      requested.push(row.id);
    } catch { /* a job another actor just settled is not this round's business */ }
  }
  return requested;
}

/** The deterministic replay of one crashed condition step — the engine's own skip_when logic, byte for byte. */
function replayCondition(database: WorkbenchDatabase, runId: string, step: WorkflowStepRecord): string {
  const skipWhen = (step.payload as { skip_when?: { step?: string; field?: string; equals?: unknown } }).skip_when;
  if (skipWhen?.step !== undefined && skipWhen.field !== undefined) {
    const prior = database.workflows.stepsOf(runId).find(row => row.step_key === skipWhen.step);
    const value = (prior?.output as Record<string, unknown> | null)?.[skipWhen.field!];
    if (value === skipWhen.equals) {
      database.workflows.skipStep(runId, step.step_key,
        `条件命中（崩溃恢复确定性重放）：${skipWhen.step}.${skipWhen.field} === ${JSON.stringify(skipWhen.equals)}`);
      return 'skipped';
    }
  }
  database.workflows.completeStep(runId, step.step_key, { evaluated: true, skipped: false });
  return 'succeeded';
}

/**
 * The `recovery.reconcile` handler of WB-019. Each round: scan the bounded crash residues, replay the
 * deterministic ones from stored output, open one `needs_attention` finding per dangerous target (the
 * finding-unique rule makes rescans free), park the run a danger finding references, cancel the run's
 * in-flight advance jobs with the queue's two-phase request, repair the flush mirror a crash lost when a
 * read-only `hulane_status` proof names the existing Issue (AC3) — and enqueue the next round under a fresh
 * idempotency key, due `intervalMs` later. A retried round re-runs the scan from the database's truth and
 * reschedules, never doubling anything.
 */
export function createRecoveryReconcileHandler(
  database: WorkbenchDatabase, options: RecoveryRoundOptions = {},
): JobHandler {
  const readExternalFacts = options.readExternalFacts ??
    defaultExternalFactReader(database);
  return async (job, signal) => {
    void signal;
    const payload = job.payload as { intervalMs?: unknown; maxCandidates?: unknown };
    const gap = Number.isSafeInteger(payload.intervalMs) && (payload.intervalMs as number) > 0
      ? payload.intervalMs as number
      : options.intervalMs ?? DEFAULT_RECOVERY_ROUND_INTERVAL_MS;
    const maxCandidates = Number.isSafeInteger(payload.maxCandidates) && (payload.maxCandidates as number) >= 1
      ? payload.maxCandidates as number
      : options.maxCandidates ?? DEFAULT_RECOVERY_MAX_CANDIDATES;
    const timeoutMs = options.externalTimeoutMs ?? DEFAULT_EXTERNAL_TIMEOUT_MS;

    const { steps, jobs, workspaces, workItemLinks } = database.recovery.scanCrashResidues(maxCandidates);
    const replays: Array<{ run_id: string; step: string; outcome: string }> = [];
    const findings: Array<{ id: string; scope: string; classification: string; created: boolean }> = [];
    let timeoutCount = 0;
    const parked: Array<{ run_id: string; finding: string; cancelled_advances: string[] }> = [];
    const recovered: Array<{ work_item_id: string; hulane_work_item_id: string; issue_number: number }> = [];

    for (const step of steps) {
      if (signal.aborted) break;
      // B1: the scan filtered at its own snapshot; re-check at the moment of use. A run whose advance still
      // holds an unexpired lease is alive — its steps are the live walk's business, never this round's.
      if (runHasLiveAdvance(database, step.run_id)) continue;
      const verdict = classifyCrashResidue(step);
      if (verdict.classification === 'deterministic_replay') {
        // The frozen payload says the settlement is provable: replay it from stored output and leave the
        // trace in the run's stream. No finding row — nothing here waits for a person.
        let outcome: string;
        if (step.kind === 'condition') {
          outcome = replayCondition(database, step.run_id, step);
        } else if (step.kind === 'gate') {
          database.workflows.requestGateApproval(step.run_id, step.step_key);
          outcome = 'approval_requested';
        } else {
          database.workflows.completeStep(step.run_id, step.step_key, { recorded: step.payload });
          outcome = 'recorded';
        }
        database.recovery.recordRunEvent(step.run_id, 'crash_replay_settled', {
          step: step.step_key, kind: step.kind, outcome, reason: verdict.reason,
        });
        replays.push({ run_id: step.run_id, step: step.step_key, outcome });
        // The chain the crash broke: a fresh advance re-walks the DAG; the wedged advance stops. The advance
        // rides the run's own project (the queue's per-project mutex follows the run, not this job's host).
        cancelInFlightAdvances(database, step.run_id);
        const runProject = (database.connection.prepare(`
          SELECT w.project_id AS project_id FROM workflow_runs r
          JOIN work_items w ON w.id = r.work_item_id WHERE r.id = ?
        `).get(step.run_id) as { project_id: string } | undefined)?.project_id ?? job.project_id;
        enqueueWorkflowAdvance(database, step.run_id, runProject);
        continue;
      }
      // Danger class: one open finding per target, the run parked, the in-flight advances cancelled.
      const open = database.recovery.findOpenTarget('workflow_step', { runId: step.run_id, stepKey: step.step_key });
      if (open !== null) continue; // already on the record: a rescan spends no external read on it
      const target = externalTargetOf(database,
        (database.connection.prepare('SELECT work_item_id FROM workflow_runs WHERE id = ?')
          .get(step.run_id) as { work_item_id: string } | undefined)?.work_item_id ?? null);
      let external: Record<string, unknown> | null = null;
      let tools: readonly string[] = [];
      let timedOut = false;
      if (target !== null) {
        const answer = await withExternalBound(
          Promise.resolve(readExternalFacts(target, timeoutMs)), timeoutMs,
          target.hulaneWorkItemId !== null ? 'hulane_status' : 'local_filesystem');
        external = answer.facts;
        tools = answer.tools;
        timedOut = answer.timedOut;
        if (timedOut) timeoutCount += 1;
      }
      const created = database.recovery.createFinding({
        projectId: job.project_id,
        scope: 'workflow_step', runId: step.run_id, stepKey: step.step_key,
        local: {
          kind: step.kind, attempt: step.attempt, started_at: step.started_at,
          payload_keys: Object.keys(step.payload), reason: verdict.reason,
        },
        external,
        readonlyTools: tools,
        classification: 'needs_attention',
        actor: 'recovery-reconcile',
      });
      findings.push({
        id: created.operation.id, scope: 'workflow_step',
        classification: 'needs_attention', created: created.created,
      });
      if (!created.created) continue;
      if (timedOut) {
        // The read-only source did not answer in its budget: the finding stays open, the target state is
        // untouched, and the history names the gap — never a faked reconciliation.
        database.recovery.recordExternalTimeout(created.operation.id, {
          actor: 'recovery-reconcile', tool: tools.at(0) ?? 'external', withinMs: timeoutMs,
        });
      }
      database.recovery.recordRunEvent(step.run_id, 'recovery_finding_opened', {
        finding: created.operation.id, step: step.step_key, kind: step.kind, reason: verdict.reason,
      });
      database.workflows.parkRunForRecovery(step.run_id, created.operation.id, 'recovery-reconcile');
      const cancelled = cancelInFlightAdvances(database, step.run_id);
      parked.push({ run_id: step.run_id, finding: created.operation.id, cancelled_advances: cancelled });
    }

    for (const residue of jobs) {
      if (signal.aborted) break;
      const open = database.recovery.findOpenTarget('job', { jobId: residue.id });
      if (open !== null) continue;
      const created = database.recovery.createFinding({
        projectId: residue.project_id,
        scope: 'job', jobId: residue.id,
        local: {
          kind: residue.kind, attempt_count: residue.attempt_count,
          // C3: a job's error is free-form stderr — local paths go through the text redaction before a byte
          // reaches the finding (the repository enforces the same at its own door).
          error: residue.error === null ? null : redactText(residue.error, 300),
        },
        classification: 'needs_attention',
        actor: 'recovery-reconcile',
      });
      findings.push({
        id: created.operation.id, scope: 'job', classification: 'needs_attention', created: created.created,
      });
    }

    for (const residue of workspaces) {
      if (signal.aborted) break;
      const open = database.recovery.findOpenTarget('workspace', { workspaceId: residue.id });
      if (open !== null) continue;
      // D1: a preparing orphan's external effect is unknown and is never auto-repaired — the finding stops
      // for a person; the read-only status read only names what Hulane currently says.
      let external: Record<string, unknown> | null = null;
      let tools: readonly string[] = [];
      let timedOut = false;
      const item = database.connection.prepare(
        'SELECT project_id, hulane_work_item_id FROM work_item_workspaces WHERE id = ?').get(residue.id) as
        { project_id: string; hulane_work_item_id: string } | undefined;
      if (item !== undefined) {
        const answer = await withExternalBound(
          Promise.resolve(readExternalFacts({
            projectId: item.project_id, workItemId: residue.work_item_id,
            hulaneWorkItemId: item.hulane_work_item_id,
          }, timeoutMs)), timeoutMs, 'hulane_status');
        external = answer.facts;
        tools = answer.tools;
        timedOut = answer.timedOut;
        if (timedOut) timeoutCount += 1;
      }
      const created = database.recovery.createFinding({
        projectId: residue.project_id,
        scope: 'workspace', workspaceId: residue.id,
        local: {
          hulane_work_item_id: (item?.hulane_work_item_id ?? null), work_item_id: residue.work_item_id,
          state: residue.state, created_at: residue.created_at,
          reason: '工作区准备半途崩溃，创建效果未知（D1：不自动修复，停待人工处置）',
        },
        external,
        readonlyTools: tools,
        classification: 'needs_attention',
        actor: 'recovery-reconcile',
      });
      findings.push({
        id: created.operation.id, scope: 'workspace', classification: 'needs_attention', created: created.created,
      });
      if (created.created && timedOut) {
        database.recovery.recordExternalTimeout(created.operation.id, {
          actor: 'recovery-reconcile', tool: tools.at(0) ?? 'external', withinMs: timeoutMs,
        });
      }
    }

    // AC3: the flush whose local record the crash lost. The mirror row still says `issue_pending` while the
    // remote flush may already have succeeded — one read-only `hulane_status` proof decides: repair the
    // mirror, stop at a conflict, or stop for a person. Nothing here ever re-creates an Issue; the only tool
    // this loop can name is the read-only one.
    for (const residue of workItemLinks) {
      if (signal.aborted) break;
      const open = database.recovery.findOpenTarget('work_item_link', { workItemLinkId: residue.work_item_id });
      if (open !== null) continue; // already on the record: a rescan spends no external read on it
      // A concurrent recordFlush may have caught up since the scan: re-read before spending the external read.
      const current = database.workItems.find(residue.work_item_id);
      if (current === null || current.ref?.issue_pending !== true) continue;
      const answer = await withExternalBound(
        Promise.resolve(readExternalFacts({
          projectId: residue.project_id, workItemId: residue.work_item_id,
          hulaneWorkItemId: residue.hulane_work_item_id,
        }, timeoutMs)), timeoutMs, 'hulane_status');
      if (answer.timedOut || answer.facts === null) {
        // The read-only source did not answer in its budget: the finding stays open, the mirror is untouched —
        // never a faked repair, never a blind clear.
        timeoutCount += 1;
        const created = database.recovery.createFinding({
          projectId: residue.project_id,
          scope: 'work_item_link', workItemLinkId: residue.work_item_id,
          local: {
            hulane_work_item_id: residue.hulane_work_item_id, issue_pending: true,
            external_status: residue.external_status, external_revision: residue.external_revision,
            link_status: residue.link_status,
            reason: 'issue_pending 滞留：远端 flush 可能已成功而本地记录丢失，但只读核验未应答（不修复、不清除）',
          },
          external: null,
          readonlyTools: ['hulane_status'],
          classification: 'needs_attention',
          actor: 'recovery-reconcile',
        });
        findings.push({
          id: created.operation.id, scope: 'work_item_link',
          classification: 'needs_attention', created: created.created,
        });
        if (created.created) {
          database.recovery.recordExternalTimeout(created.operation.id, {
            actor: 'recovery-reconcile', tool: answer.tools.at(0) ?? 'hulane_status', withinMs: timeoutMs,
          });
        }
        continue;
      }
      const item = (answer.facts as { item?: Record<string, unknown> }).item ?? {};
      const verdict = classifyFlushResidue({
        hulaneWorkItemId: residue.hulane_work_item_id, externalStatus: residue.external_status,
        externalRevision: residue.external_revision, versionTitle: residue.version_title,
      }, item);
      if (verdict.action === 'pending_online') continue; // the ordinary offline window — not a residue
      if (verdict.action === 'repair') {
        // Deterministic mirror replay: the read-only proof names the existing Issue, so only the lost
        // bookkeeping write is redone. A concurrent writer turns the CAS into a conflict finding, never an
        // overwrite.
        try {
          const repaired = database.workItems.repairFlushMirror(residue.work_item_id, residue.link_revision, {
            githubIssueUrl: String(item.github_issue_url),
            githubIssueNumber: Number(item.issue_number),
            externalStatus: String(item.status),
            externalRevision: Number(item.revision),
            actor: 'recovery-reconcile',
          });
          recovered.push({
            work_item_id: residue.work_item_id, hulane_work_item_id: residue.hulane_work_item_id,
            issue_number: repaired.ref?.github_issue_number ?? Number(item.issue_number),
          });
        } catch {
          const created = database.recovery.createFinding({
            projectId: residue.project_id,
            scope: 'work_item_link', workItemLinkId: residue.work_item_id,
            local: {
              hulane_work_item_id: residue.hulane_work_item_id, issue_pending: true,
              link_revision: residue.link_revision, reason: '镜像已被并发变更（CAS 冲突），停待人工处置',
            },
            external: answer.facts,
            readonlyTools: answer.tools,
            classification: 'needs_attention',
            actor: 'recovery-reconcile',
          });
          findings.push({
            id: created.operation.id, scope: 'work_item_link',
            classification: 'needs_attention', created: created.created,
          });
        }
        continue;
      }
      if (verdict.action === 'conflict') {
        // The external state moved beyond the flush: the existing verify path records the conflict on the
        // mirror (its own CAS semantics) and the finding stays open for the person who resolves it.
        database.workItems.verify(residue.work_item_id, residue.link_revision, {
          externalRevision: Number(item.revision), externalStatus: String(item.status),
          issuePending: item.issue_pending === true,
          githubIssueUrl: typeof item.github_issue_url === 'string' ? item.github_issue_url : null,
          actor: 'recovery-reconcile',
        });
      }
      const created = database.recovery.createFinding({
        projectId: residue.project_id,
        scope: 'work_item_link', workItemLinkId: residue.work_item_id,
        local: {
          hulane_work_item_id: residue.hulane_work_item_id, issue_pending: true,
          external_status: residue.external_status, external_revision: residue.external_revision,
          link_status: residue.link_status, reason: verdict.reason,
        },
        external: answer.facts,
        readonlyTools: answer.tools,
        classification: 'needs_attention',
        actor: 'recovery-reconcile',
      });
      findings.push({
        id: created.operation.id, scope: 'work_item_link',
        classification: 'needs_attention', created: created.created,
      });
    }

    const nextRunAt = new Date(Date.now() + gap).toISOString();
    const host = database.jobs.find(job.id)?.project_id ?? job.project_id;
    database.jobs.enqueue({
      kind: 'recovery.reconcile',
      projectId: host,
      idempotencyKey: `recovery-round-${randomUUID()}`,
      payload: { intervalMs: gap, maxCandidates },
      nextRunAt,
      maxAttempts: 5,
    });
    return {
      outcome: 'succeeded',
      result: {
        scanned: steps.length + jobs.length + workspaces.length + workItemLinks.length,
        replays, findings, parked, recovered, timeouts: timeoutCount, next_round_due: nextRunAt,
      },
    };
  };
}
