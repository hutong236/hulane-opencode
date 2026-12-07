import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  WorkbenchDatabase, WorkspaceConflictError,
  type WorkspaceRecord, type WorkspaceReleaseOutcome,
} from '@hulane/workbench-database';
import { HulaneMcpClient, HulaneToolError } from '@hulane/workbench-hulane-adapter';
import type { AdvanceDelegate, AdvanceDelegateResult } from './workflow-advance.js';

/**
 * The workspace manager of WB-017: the one place that turns Hulane's own worktree capability into a mapped,
 * checked, auditable workspace for an execution work item — and the one that refuses to lie about reality.
 * Creation goes only through the Hulane MCP `hulane_worktree_create` (naming recorded verbatim from what it
 * returned; the workbench never invents a branch or a path, and never writes Hulane's state store). Checks
 * re-implement the guard's canonical-realpath pattern on this side and fail closed: a workspace that escapes
 * the repository root, resolves to the root itself, sits on the wrong branch, or carries a git lock is marked
 * needs_attention and left for a person — never silently repaired. Cleanup keeps what is valuable: a dirty
 * worktree or an unfinished execution refuses an automatic removal even when someone confirms it.
 */

/** One way a workspace check can fail, coarse enough for a rejection reason, precise enough for an audit. */
export type WorkspaceCheckProblem =
  | 'not_prepared' | 'symlink_escape' | 'repo_root' | 'toplevel_mismatch'
  | 'branch_mismatch' | 'workspace_locked';

export interface WorkspaceCheckResult {
  /** The row as the check's honest answer left it (ready / in_use / needs_attention, dirty flag fresh). */
  row: WorkspaceRecord;
  ok: boolean;
  dirty: boolean;
  /** Human-readable problems, one per finding, in check order. Empty when ok. */
  problems: string[];
  /** The coarse classes of those problems, same order, deduplicated. */
  classes: WorkspaceCheckProblem[];
  /** The resolved worktree path when the world allowed resolving one; null otherwise. */
  canonicalWorktreePath: string | null;
}

export interface WorkspaceManagerOptions {
  /**
   * The program that serves the hulane-control MCP. Left out, the adapter starts the repository's own server;
   * tests inject the fake here (the `command` seam of `HulaneMcpClient`).
   */
  hulaneCommand?: readonly string[];
  startTimeoutMs?: number;
  callTimeoutMs?: number;
  /** How long one git invocation of a check may take. 10 s. */
  gitTimeoutMs?: number;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Resolves a path the way the OpenCode worktree guard does (`hulane/scripts/lib/opencode-worktree-guard.mjs`):
 * the deepest existing ancestor is real-pathed, the non-existing tail is appended back — so a symlinked
 * component resolves to where it really points, instead of a string comparison believing the name.
 */
export function canonicalPath(target: string): string {
  let current = resolve(target);
  if (!isAbsolute(target)) throw new Error(`路径不是绝对路径: ${target}`);
  const pending: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) throw new Error(`Unable to resolve requested path: ${target}`);
    pending.unshift(basename(current));
    current = parent;
  }
  return resolve(realpathSync(current), ...pending);
}

/** True when `candidate` is `base` itself or lives under it, comparing resolved paths. */
export function inside(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${'/'}`) && !isAbsolute(rel));
}

interface GitAnswer {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function git(cwd: string, args: readonly string[], timeoutMs: number): GitAnswer {
  try {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: timeoutMs });
    if (result.error !== undefined || result.status !== 0) {
      return { ok: false, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? result.error ?? '') };
    }
    return { ok: true, stdout: String(result.stdout ?? '').trim(), stderr: String(result.stderr ?? '') };
  } catch (error) {
    return { ok: false, stdout: '', stderr: messageOf(error) };
  }
}

/** Reads the linked worktree's private git dir from the `.git` file a `git worktree add` writes. */
function worktreeGitDir(worktree: string): string | null {
  const dotGit = resolve(worktree, '.git');
  try {
    if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) return null;
    const line = (readFileSync(dotGit, 'utf8').split('\n')[0] ?? '').trim();
    return line.startsWith('gitdir:') ? resolve(worktree, line.slice('gitdir:'.length).trim()) : null;
  } catch {
    return null;
  }
}

/** The lock markers a crashed git operation leaves behind, in the worktree and in its private git dir. */
function workspaceLocked(worktree: string): boolean {
  const markers = [
    resolve(worktree, 'MERGE_HEAD'), resolve(worktree, 'CHERRY_PICK_HEAD'),
    resolve(worktree, 'REVERT_HEAD'), resolve(worktree, 'rebase-merge'), resolve(worktree, 'rebase-apply'),
  ];
  if (markers.some(marker => existsSync(marker))) return true;
  const gitDir = worktreeGitDir(worktree);
  if (gitDir !== null) {
    return existsSync(resolve(gitDir, 'index.lock')) ||
      existsSync(resolve(gitDir, 'rebase-merge')) || existsSync(resolve(gitDir, 'rebase-apply'));
  }
  return existsSync(resolve(worktree, '.git', 'index.lock'));
}

/**
 * The workspaces of WB-017. Owns the Hulane round-trip of a prepare, the fail-closed checks of a bind or a
 * status read, and the guarded cleanup. Row changes go through the repository (each with its audit); reading
 * reality is done here, with git and the canonical-realpath pattern of the hulane guard.
 */
export class WorkspaceManager {
  private readonly gitTimeoutMs: number;

  constructor(
    private readonly database: WorkbenchDatabase,
    private readonly options: WorkspaceManagerOptions = {},
  ) {
    this.gitTimeoutMs = options.gitTimeoutMs ?? 10_000;
  }

  /**
   * Prepares one execution work item's workspace: opens the mapping row (audited), pre-checks that the Hulane
   * ticket is a ready, approved work item (a refusal is a human-readable failure plus a `rejected` audit —
   * Hulane's state is never written by us, and a refusal is never retried behind the queue's backoff), then
   * asks `hulane_worktree_create` for the worktree and records exactly what it returned. The final check moves
   * the row to `ready` or `needs_attention`. Throws with a human-readable reason on any refusal; the mapping
   * row stays behind at needs_attention with its audit — no half-initialized row claims a workspace.
   */
  async prepare(input: {
    projectId: string; workItemId: string; hulaneWorkItemId: string; actor: string;
  }): Promise<WorkspaceRecord> {
    const workItem = this.database.connection.prepare(
      'SELECT id, project_id FROM work_items WHERE id = ?',
    ).get(input.workItemId) as { id: string; project_id: string } | undefined;
    if (workItem === undefined || workItem.project_id !== input.projectId) {
      throw new Error(`Execution work item ${input.workItemId} not found`);
    }
    const project = this.database.projects.find(input.projectId);
    if (project === null) throw new Error(`Project ${input.projectId} not found`);
    if (!/^(REQ|BUG)-[1-9][0-9]*$/.test(input.hulaneWorkItemId)) {
      throw new Error(`Hulane 工单编号不合法：${input.hulaneWorkItemId}（应为 REQ-<issue> 或 BUG-<issue>）`);
    }
    // One row from the very start, so the refusal of anything below is audited against it.
    const row = this.database.workspaces.create({
      projectId: input.projectId, workItemId: input.workItemId,
      hulaneWorkItemId: input.hulaneWorkItemId, repoRoot: project.repo_root, actor: input.actor,
    });
    try {
      // D4: the ticket must already be ready and approved. The pre-check is read-only (`hulane_status`); a
      // refused prepare never writes Hulane state, and the queue's retry budget is not spent hammering it.
      const client = new HulaneMcpClient({
        ...(this.options.hulaneCommand === undefined ? {} : { command: this.options.hulaneCommand }),
        cwd: project.repo_root,
        ...(this.options.startTimeoutMs === undefined ? {} : { startTimeoutMs: this.options.startTimeoutMs }),
        ...(this.options.callTimeoutMs === undefined ? {} : { callTimeoutMs: this.options.callTimeoutMs }),
      });
      try {
        await client.start();
        const status = await client.call<{ item?: { status?: string; human_approval?: string } }>(
          'hulane_status', { id: input.hulaneWorkItemId });
        const item = status.structured.item;
        if (item?.status !== 'ready' || item.human_approval !== 'approved') {
          throw new Error(
            `Hulane 工单 ${input.hulaneWorkItemId} 不满足创建前置（status=${item?.status ?? 'unknown'}, ` +
            `human_approval=${item?.human_approval ?? 'unknown'}）；需要 ready 且已批准的工单。` +
            '工作台不会代改 Hulane 状态，请先在 Hulane 侧推进该工单。',
          );
        }
        // The base is this repository's own HEAD: recorded verbatim from the answer, and the diff base of the
        // worktree is exactly the commit the workbench saw when it opened the row.
        const head = git(project.repo_root, ['rev-parse', 'HEAD'], this.gitTimeoutMs);
        if (!head.ok || !/^[0-9a-f]{40}$/.test(head.stdout)) {
          throw new Error(`无法解析项目仓库 HEAD：${head.stderr || head.stdout || 'git rev-parse HEAD 失败'}`);
        }
        const answer = await client.call<{ worktree?: Record<string, unknown> }>('hulane_worktree_create', {
          id: input.hulaneWorkItemId, actor: 'orchestrator', base: head.stdout,
          evidence: `workbench workspace prepare ${row.id}`,
        });
        const worktree = answer.structured.worktree;
        const branch = typeof worktree?.branch === 'string' ? worktree.branch : undefined;
        const path = typeof worktree?.path === 'string' ? worktree.path : undefined;
        const baseSha = typeof worktree?.base === 'string' ? worktree.base : undefined;
        const headSha = typeof worktree?.head === 'string' ? worktree.head : undefined;
        if (branch === undefined || path === undefined || baseSha === undefined || headSha === undefined) {
          throw new Error('hulane_worktree_create 返回缺少 worktree 命名字段（branch/path/base/head），拒绝记录');
        }
        // The naming is Hulane's, recorded verbatim — never derived here.
        this.database.workspaces.recordPrepared(row.id, {
          worktreePath: path, branch, baseSha, headSha,
        }, input.actor, { hulane_work_item_id: input.hulaneWorkItemId });
      } finally {
        await client.stop().catch(() => undefined);
      }
    } catch (error) {
      const reason = error instanceof HulaneToolError
        ? `Hulane 拒绝创建工作区：${error.message}`
        : `工作区准备失败：${messageOf(error)}`;
      this.database.workspaces.markRejected(row.id, reason, input.actor);
      throw new Error(reason);
    }
    const check = await this.check(row.id, input.actor);
    return check.row;
  }

  /**
   * One honest check of a workspace: the canonical realpath must stay inside the repository root, must not be
   * the root itself, the worktree's toplevel and branch must match the mapping row, and dirt and locks are
   * marked as found. Any failure moves the row to needs_attention (fail-closed) — nothing is ever repaired.
   */
  check(workspaceId: string, actor = 'workspace-check'): WorkspaceCheckResult {
    const row = this.database.workspaces.find(workspaceId);
    if (row === null) throw new Error('Workspace not found');
    if (row.state === 'removed') throw new WorkspaceConflictError('工作区已移除，不再检查');
    const problems: string[] = [];
    const classes: WorkspaceCheckProblem[] = [];
    const note = (problemClass: WorkspaceCheckProblem, problem: string): void => {
      if (!classes.includes(problemClass)) classes.push(problemClass);
      if (!problems.includes(problem)) problems.push(problem);
    };
    let canonicalWorktreePath: string | null = null;
    let dirty = false;
    if (row.worktree_path === null || row.branch === null) {
      note('not_prepared', '工作区尚未完成准备，没有可检查的 worktree 路径');
    } else {
      const rootResolved = (() => {
        try { return canonicalPath(row.repo_root); } catch (error) {
          note('not_prepared', `项目仓库根无法解析：${messageOf(error)}`);
          return null;
        }
      })();
      const worktreeResolved = (() => {
        try { return canonicalPath(row.worktree_path); } catch (error) {
          note('symlink_escape', `工作区路径无法解析（疑似悬空符号链接）：${messageOf(error)}`);
          return null;
        }
      })();
      if (rootResolved !== null && worktreeResolved !== null) {
        canonicalWorktreePath = worktreeResolved;
        if (!inside(rootResolved, worktreeResolved)) {
          note('symlink_escape',
            `工作区 realpath ${worktreeResolved} 越出项目仓库根 ${rootResolved}（符号链接逃逸）`);
        } else if (worktreeResolved === rootResolved) {
          note('repo_root', '工作区解析为项目仓库根目录，绑定执行必须使用隔离的 worktree');
        }
        if (classes.length === 0) {
          const toplevel = git(worktreeResolved, ['rev-parse', '--show-toplevel'], this.gitTimeoutMs);
          if (!toplevel.ok) {
            note('toplevel_mismatch', `无法读取 worktree toplevel：${toplevel.stderr || toplevel.stdout}`);
          } else {
            let toplevelResolved: string;
            try { toplevelResolved = canonicalPath(toplevel.stdout); }
            catch { toplevelResolved = resolve(toplevel.stdout.trim()); }
            if (toplevelResolved !== worktreeResolved) {
              note('toplevel_mismatch',
                `worktree toplevel ${toplevelResolved} 与映射行路径 ${worktreeResolved} 不一致`);
            }
          }
          const branch = git(worktreeResolved, ['branch', '--show-current'], this.gitTimeoutMs);
          if (!branch.ok) {
            note('branch_mismatch', `无法读取 worktree 分支：${branch.stderr || branch.stdout}`);
          } else if (branch.stdout !== row.branch) {
            note('branch_mismatch', `worktree 分支 ${branch.stdout || '(空)'} 与映射行 ${row.branch} 不一致`);
          }
          const status = git(worktreeResolved, ['status', '--porcelain'], this.gitTimeoutMs);
          if (!status.ok) {
            note('workspace_locked', `无法读取 worktree 状态：${status.stderr || status.stdout}`);
          } else {
            dirty = status.stdout.trim() !== '';
          }
          if (workspaceLocked(worktreeResolved)) {
            note('workspace_locked', 'worktree 存在未完成的 Git 操作标记或锁文件');
          }
        }
      }
    }
    const updated = this.database.workspaces.markCheck(
      row.id, { ok: problems.length === 0, problems, dirty }, actor);
    return { row: updated, ok: problems.length === 0, dirty, problems, classes, canonicalWorktreePath };
  }

  /**
   * Binds one OpenCode session to a checked workspace: the row moves to in_use with the session recorded.
   * The caller has already run `check` — this is the record of a fact, not a re-verification.
   */
  bindSession(workspaceId: string, sessionId: string, actor = 'opencode-run'): WorkspaceRecord {
    return this.database.workspaces.bindSession(workspaceId, sessionId, actor);
  }

  /**
   * Releases one settled attempt's session binding (WB-017 rework B1, decisions D7): the attempt is over —
   * its server was stopped and its session aborted — so the mapping row must not keep claiming it. The dirt
   * is read honestly here (one git status, the same read a cleanup guard does) before the repository's
   * session-guarded release: a clean success returns the row to `ready`, a failed or cancelled attempt parks
   * it at `needs_attention` with the dirt it saw, a backed-off retry keeps the `in_use` claim. A row that no
   * longer carries this session's id has nothing of this attempt to release and comes back untouched — the
   * release is idempotent, and crash-recovery re-binds are never clobbered. Nothing here removes a row.
   */
  releaseSession(workspaceId: string, input: {
    sessionId: string | null; jobId: string; outcome: WorkspaceReleaseOutcome; actor: string;
  }): WorkspaceRecord | null {
    const row = this.database.workspaces.find(workspaceId);
    if (row === null) return null;
    if (row.state === 'removed') return row;
    const dirty = row.worktree_path !== null ? this.dirtyWorktree(row) : false;
    return this.database.workspaces.releaseSession(workspaceId, {
      sessionId: input.sessionId, outcome: input.outcome, dirty, actor: input.actor,
      detail: { job_id: input.jobId },
    });
  }

  /**
   * The guarded cleanup. Refuses — even an explicitly confirmed request — while the worktree carries
   * uncommitted changes, while a session is bound, or while an execution of this work item / project is
   * still unfinished; a refusal keeps the scene and lands `cleanup_refused`. Only a clean, idle workspace
   * with an explicit confirm is removed, and the removal is audited. The mapping row is what is removed:
   * the on-disk worktree is Hulane's to keep or clean, never this side's to delete.
   */
  cleanup(workspaceId: string, input: { confirm: boolean; actor: string }): {
    row: WorkspaceRecord;
    removable: boolean;
    blockers: string[];
  } {
    const row = this.database.workspaces.find(workspaceId);
    if (row === null) throw new Error('Workspace not found');
    if (row.state === 'removed') {
      return { row, removable: false, blockers: ['workspace_already_removed'] };
    }
    this.database.workspaces.recordCleanupRequest(workspaceId, input.actor, { confirm: input.confirm });
    const blockers: string[] = [];
    if (row.state === 'in_use' || row.opencode_session_id !== null) blockers.push('workspace_in_use');
    const dirty = row.worktree_path !== null ? this.dirtyWorktree(row) : false;
    if (dirty) blockers.push('workspace_dirty');
    const unfinished = this.unfinishedExecutions(row.work_item_id, row.project_id);
    blockers.push(...unfinished);
    if (blockers.length > 0) {
      const updated = this.database.workspaces.refuseCleanup(
        workspaceId, `清理被拒绝：${blockers.join('、')}`, input.actor, dirty);
      return { row: updated, removable: false, blockers };
    }
    if (!input.confirm) {
      return { row, removable: true, blockers: [] };
    }
    const removed = this.database.workspaces.markRemoved(workspaceId, input.actor, {
      worktree_path: row.worktree_path, note: '人工确认移除；盘上 worktree 的清理归 Hulane/人工，不在本通道',
    });
    return { row: removed, removable: true, blockers: [] };
  }

  /** Reads the worktree's dirt directly; a vanished worktree has nothing left to preserve. */
  private dirtyWorktree(row: WorkspaceRecord): boolean {
    if (row.worktree_path === null || !existsSync(row.worktree_path)) return false;
    const status = git(row.worktree_path, ['status', '--porcelain'], this.gitTimeoutMs);
    return status.ok && status.stdout.trim() !== '';
  }

  /** The executions that must not be interrupted by a removal: an open run of this work item, a held job. */
  private unfinishedExecutions(workItemId: string, projectId: string): string[] {
    const blockers: string[] = [];
    const runs = this.database.connection.prepare(`
      SELECT id, status FROM workflow_runs WHERE work_item_id = ? AND status IN ('pending','running','waiting_approval')
    `).all(workItemId) as Array<{ id: string; status: string }>;
    if (runs.length > 0) blockers.push('unfinished_workflow_run');
    const jobs = this.database.connection.prepare(`
      SELECT id FROM jobs WHERE project_id = ? AND state IN ('running','waiting_approval')
    `).all(projectId) as Array<{ id: string }>;
    if (jobs.length > 0) blockers.push('unfinished_job');
    return blockers;
  }
}

/** The advance-time answer for code/test steps: the ready, checked worktree — or the repository root. */
export interface StepWorkspaceCwd {
  cwd: string;
  workspace: WorkspaceRecord | null;
  /** Non-empty when a mapped workspace exists but cannot be executed in (the cwd fell back to repo_root). */
  problems: string[];
}

/**
 * Resolves the directory a work item's code/test steps run in: its ready workspace's worktree when the row
 * exists and the check passes, the project repository root otherwise — the frozen-template behaviour the
 * workflow engine has always had. A mapped-but-unusable workspace falls back and says why; the check itself
 * has already moved the row to needs_attention, so the fallback is a fact on record, not a silent repair.
 */
export function workspaceCwdOf(database: WorkbenchDatabase, workItemId: string, repoRoot: string): StepWorkspaceCwd {
  const row = database.workspaces.findActiveByWorkItem(workItemId);
  if (row === null) return { cwd: repoRoot, workspace: null, problems: [] };
  const manager = new WorkspaceManager(database);
  const check = manager.check(row.id);
  if (check.ok && check.canonicalWorktreePath !== null) {
    return { cwd: check.canonicalWorktreePath, workspace: check.row, problems: [] };
  }
  return { cwd: repoRoot, workspace: check.row, problems: check.problems };
}

/**
 * The `worktree` step executor the worker registers for the workflow engine (injection beats the recorded
 * settlement): one step payload names one Hulane ticket (`hulaneWorkItemId`), the manager prepares the
 * workspace, and the step's output names the workspace row. A payload that names no ticket keeps the recorded
 * settlement of every earlier release — those frozen steps (the Hulane template's worktree stage among them)
 * were always the coordination record of Hulane's own worktree, not a workbench workspace ask, and a wrong
 * ticket shape fails the step with a human-readable reason (Hulane is told once, not hammered).
 */
export function createWorktreeDelegate(
  database: WorkbenchDatabase, options: WorkspaceManagerOptions = {},
): AdvanceDelegate {
  const manager = new WorkspaceManager(database, options);
  return async (step, context): Promise<AdvanceDelegateResult> => {
    const payload = step.payload;
    const raw = payload.hulaneWorkItemId ?? payload.id;
    if (raw === undefined) {
      // No ticket named: the recorded settlement the coordination kinds have always had.
      return { outcome: 'succeeded', output: { recorded: payload } };
    }
    if (typeof raw !== 'string' || !/^(REQ|BUG)-[1-9][0-9]*$/.test(raw)) {
      return {
        outcome: 'failed',
        error: `worktree 步骤 ${step.key} 的载荷 hulaneWorkItemId 不合法（应为 REQ-<issue>/BUG-<issue>），无法经 Hulane 准备工作区`,
      };
    }
    const run = database.connection.prepare('SELECT work_item_id FROM workflow_runs WHERE id = ?')
      .get(context.runId) as { work_item_id: string } | undefined;
    if (run === undefined) {
      return { outcome: 'failed', error: `worktree 步骤 ${step.key} 所在运行 ${context.runId} 不存在` };
    }
    const item = database.connection.prepare('SELECT project_id FROM work_items WHERE id = ?')
      .get(run.work_item_id) as { project_id: string } | undefined;
    if (item === undefined) {
      return { outcome: 'failed', error: `worktree 步骤 ${step.key} 的执行工作项 ${run.work_item_id} 不存在` };
    }
    try {
      const row = await manager.prepare({
        projectId: item.project_id, workItemId: run.work_item_id, hulaneWorkItemId: raw, actor: 'workflow-engine',
      });
      return {
        outcome: 'succeeded',
        output: {
          workspace_id: row.id, state: row.state, hulane_work_item_id: raw,
          worktree_path: row.worktree_path, branch: row.branch, base_sha: row.base_sha, head_sha: row.head_sha,
        },
      };
    } catch (error) {
      return { outcome: 'failed', error: messageOf(error).slice(0, 2000) };
    }
  };
}
