import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  WorkbenchDatabase, type WorkspaceRecord, type WorkspaceState,
} from '@hulane/workbench-database';
import { HulaneMcpClient } from '@hulane/workbench-hulane-adapter';
import { runGit } from './repository-status.js';
import { redactRemoteUrl } from './repository-metadata.js';

/**
 * The read-only code evidence aggregation of WB-020: for an execution work item's mapped workspace, read the
 * real Git facts (base/head SHA, diff statistics, file changes, commits, branch, upstream tip, redacted
 * remote) and the ticket's PR facts through the read-only `hulane_status`, and answer them for a review.
 *
 * The one red line this module never crosses: everything here only *reads*. Every Git call goes through the
 * safe `runGit` (no locks, no hooks, no fsmonitor, no shell, no inherited GIT_* environment), and the PR
 * dimension goes only through the bounded read-only `hulane_status`. Nothing commits, merges, pushes, marks a
 * check or writes an audit event — a page that polls the evidence view must not refresh any workspace row
 * (the honest check stays where it belongs, on `/api/workspaces/:id`), and unknown facts are degraded, never
 * invented: a missing upstream is "not pushed" (the D4 ruling), an unreachable hulane-control is "PR state
 * unknown" (fail-closed), and a stored row that disagrees with the worktree is annotated with both sides
 * instead of silently picking one.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How many work items one aggregation answers; each row may run Git and one MCP read. */
const MAX_WORK_ITEMS = 50;
/** Bounds on the per-row answers, so one huge branch cannot blow the response. */
const MAX_COMMITS = 200;
const MAX_FILE_CHANGES = 500;
/** How many in-memory evidence snapshots the cache keeps; the key covers the whole code-version identity. */
const MAX_CACHE_ENTRIES = 500;

export type DeliveryStatus =
  | 'unprepared' | 'unavailable' | 'uncommitted' | 'committed' | 'pushed' | 'pr_opened' | 'pr_merged';

export type PrChannel = 'linked' | 'none' | 'unknown';

export interface EvidenceInconsistency {
  /** The stored row disagrees with the worktree: the head moved without the row, or the base left the history. */
  kind: 'head_mismatch' | 'base_rebased';
  recorded_head_sha: string | null;
  actual_head_sha: string | null;
  base_sha: string | null;
}

export interface EvidenceFileChange {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}

export interface EvidenceCommit {
  sha: string;
  short_sha: string;
  subject: string;
  author_name: string;
  committed_at: string;
}

/** The cheap read-only probes that name a worktree's current code-version identity. */
interface WorktreeProbe {
  branch: string | null;
  actual_head_sha: string | null;
  dirty: boolean;
  status_readable: boolean;
  upstream_branch: string | null;
  upstream_tip_sha: string | null;
}

/** One worktree's Git facts as one snapshot. `fresh_at` names when each dimension was actually read. */
export interface GitWorktreeEvidence {
  worktree_path: string;
  branch: string | null;
  base_sha: string | null;
  actual_head_sha: string | null;
  dirty: boolean;
  upstream_branch: string | null;
  upstream_tip_sha: string | null;
  base_in_history: boolean | null;
  /** The `origin` URL with any user name and password removed; null when there is none. */
  remote_url: string | null;
  diff: { files_changed: number; insertions: number; deletions: number; fresh_at: string } | null;
  file_changes: EvidenceFileChange[];
  commits: EvidenceCommit[];
  fresh_at: Record<string, string>;
  collected_at: string;
}

export interface EvidencePrFacts {
  channel: PrChannel;
  pr_number: number | null;
  pr_url: string | null;
  merged_sha: string | null;
  merged: boolean;
  item_status: string | null;
  checks: string | null;
  reason: string | null;
  fresh_at: string | null;
}

export interface EvidenceRunRef {
  run_id: string;
  status: string;
  created_at: string;
  events_path: string;
}

export interface EvidenceWorkItemRow {
  work_item_id: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  title: string;
  workspace_id: string | null;
  workspace_state: WorkspaceState | null;
  delivery_status: DeliveryStatus;
  ci_failed: boolean;
  /** The workspace row's own head_sha, kept beside the actual one: neither side is silently chosen. */
  recorded_head_sha: string | null;
  inconsistencies: EvidenceInconsistency[];
  evidence: GitWorktreeEvidence | null;
  evidence_error: string | null;
  pr: EvidencePrFacts;
  runs: EvidenceRunRef[];
}

export interface EvidenceAnswer {
  collected_at: string;
  work_item?: EvidenceWorkItemRow;
  work_items?: EvidenceWorkItemRow[];
}

export interface EvidenceOptions {
  /** The command that serves the hulane-control MCP; tests inject the fake here. */
  command?: readonly string[];
  startTimeoutMs?: number;
  callTimeoutMs?: number;
}

const nowIso = (): string => new Date().toISOString();

/** True when the workspace row still owes its naming: nothing on disk to read yet. */
const unpreparedRow = (row: WorkspaceRecord | null): boolean =>
  row === null || (row.state === 'preparing' && row.worktree_path === null);

/** True when the row is past its naming but not current anymore (history, not the active mapping). */
const rowWithoutWorktree = (row: WorkspaceRecord): boolean => row.worktree_path === null;

/**
 * Reads the identity of one worktree with read-only commands only: its branch, actual head, dirt and the
 * upstream tracking branch *of that branch* — `HEAD@{upstream}`, never `origin/HEAD` (which names origin's
 * default branch and would mistake a shared default for this branch's push state). No upstream is an honest
 * null: the worktree has not been pushed, or Git cannot say (the D4 ruling — never guess).
 */
export async function probeWorktree(worktreePath: string): Promise<WorktreeProbe> {
  const run = (...args: string[]) => runGit(worktreePath, ...args);
  const branch = await run('symbolic-ref', '--quiet', '--short', 'HEAD').catch(() => null);
  const porcelain = await run('status', '--porcelain=v1', '--untracked-files=normal').catch(() => null);
  const actualHead = await run('rev-parse', '--verify', 'HEAD').catch(() => null);
  const upstreamBranch = branch === null
    ? null
    : await run('rev-parse', '--verify', '--symbolic-full-name', '--abbrev-ref', 'HEAD@{upstream}')
      .catch(() => null);
  const upstreamTip = upstreamBranch === null
    ? null
    : await run('rev-parse', '--verify', 'HEAD@{upstream}').catch(() => null);
  return {
    branch, actual_head_sha: actualHead,
    dirty: porcelain === null ? false : porcelain.length > 0,
    status_readable: porcelain !== null,
    upstream_branch: upstreamBranch, upstream_tip_sha: upstreamTip,
  };
}

/** One `git ...` answer with its exit code, so "not an ancestor" (1) stays apart from "cannot read" (128). */
async function gitExitCode(repoRoot: string, ...args: string[]): Promise<number> {
  try {
    await runGit(repoRoot, ...args);
    return 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === 'number' ? code : 128;
  }
}

function parseShortstat(output: string): { files_changed: number; insertions: number; deletions: number } {
  const files = /(\d+) files? changed/.exec(output);
  const insertions = /(\d+) insertions?\(\+\)/.exec(output);
  const deletions = /(\d+) deletions?\(-\)/.exec(output);
  return {
    files_changed: files === null ? 0 : Number(files[1]),
    insertions: insertions === null ? 0 : Number(insertions[1]),
    deletions: deletions === null ? 0 : Number(deletions[1]),
  };
}

const COMMIT_FIELD = '%H%x1f%h%x1f%an%x1f%cI%x1f%s%x1e';

function parseCommits(output: string): EvidenceCommit[] {
  const commits: EvidenceCommit[] = [];
  for (const record of output.split('\x1e')) {
    const line = record.replace(/^\n/, '');
    if (!line.trim()) continue;
    const [sha, shortSha, authorName, committedAt, ...subject] = line.split('\x1f');
    if (!/^[0-9a-f]{40}$/i.test(sha ?? '') || subject.length === 0) continue;
    commits.push({
      sha: sha!, short_sha: shortSha ?? '', author_name: authorName ?? '',
      committed_at: committedAt ?? '', subject: subject.join('\x1f').slice(0, 500),
    });
    if (commits.length >= MAX_COMMITS) break;
  }
  return commits;
}

function parseFileChanges(output: string): EvidenceFileChange[] {
  const changes: EvidenceFileChange[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const at = line.indexOf('\t');
    const second = at === -1 ? -1 : line.indexOf('\t', at + 1);
    if (second === -1) continue;
    const added = line.slice(0, at);
    const deleted = line.slice(at + 1, second);
    const path = line.slice(second + 1);
    if (!path) continue;
    const binary = added === '-' || deleted === '-';
    changes.push({
      path, binary,
      added: binary ? 0 : Number(added) || 0,
      deleted: binary ? 0 : Number(deleted) || 0,
    });
    if (changes.length >= MAX_FILE_CHANGES) break;
  }
  return changes;
}

/**
 * Reads one worktree's whole Git evidence with read-only commands only, on the probe that named the snapshot.
 * Every dimension is collected independently: one that cannot be read stays null/empty and is named in the
 * returned errors, so a partially unreadable worktree still answers the facts it can prove.
 */
export async function collectGitEvidence(input: {
  repoRoot: string;
  worktreePath: string;
  baseSha: string | null;
  probe: WorktreeProbe;
}): Promise<{ evidence: GitWorktreeEvidence; errors: string[] }> {
  const { worktreePath, baseSha, probe } = input;
  const run = (...args: string[]) => runGit(worktreePath, ...args);
  const errors: string[] = [];
  const fresh: Record<string, string> = {};
  const stamp = (dimension: string): string => { fresh[dimension] = nowIso(); return fresh[dimension]!; };

  if (!probe.status_readable) errors.push('status_unreadable');

  let counted: GitWorktreeEvidence['diff'] = null;
  let fileChanges: EvidenceFileChange[] = [];
  let commits: EvidenceCommit[] = [];
  if (probe.actual_head_sha !== null) {
    // The committed work: base..head. A base the worktree no longer knows (a rebase or force-push rewrote
    // the line, the object went away) is an honest null — the inconsistency annotation says why.
    const range = baseSha !== null ? `${baseSha}..${probe.actual_head_sha}` : probe.actual_head_sha;
    const shortstat = await run('diff', '--shortstat', range).catch(() => { errors.push('diff_unreadable'); return null; });
    if (shortstat !== null) counted = { ...parseShortstat(shortstat), fresh_at: stamp('diff') };
    const numstat = await run('diff', '--numstat', range).catch(() => { errors.push('numstat_unreadable'); return null; });
    if (numstat !== null) {
      fileChanges = parseFileChanges(numstat);
      stamp('file_changes');
    }
    const log = await run('log', `--pretty=format:${COMMIT_FIELD}`, range)
      .catch(() => { errors.push('log_unreadable'); return null; });
    if (log !== null) {
      commits = parseCommits(log);
      stamp('commits');
    }
  }

  const remoteUrl = await run('remote', 'get-url', 'origin').catch(() => null);
  if (remoteUrl !== null) stamp('remote');

  let baseInHistory: boolean | null = null;
  if (baseSha !== null && probe.actual_head_sha !== null) {
    const exit = await gitExitCode(worktreePath, 'merge-base', '--is-ancestor', baseSha, probe.actual_head_sha);
    if (exit === 0) baseInHistory = true;
    else if (exit === 1) baseInHistory = false;
    else errors.push('base_history_unreadable');
  }

  return {
    evidence: {
      worktree_path: worktreePath,
      branch: probe.branch, base_sha: baseSha, actual_head_sha: probe.actual_head_sha,
      dirty: probe.dirty,
      upstream_branch: probe.upstream_branch, upstream_tip_sha: probe.upstream_tip_sha,
      base_in_history: baseInHistory,
      remote_url: remoteUrl === null ? null : redactRemoteUrl(remoteUrl),
      diff: counted, file_changes: fileChanges, commits,
      fresh_at: fresh, collected_at: nowIso(),
    },
    errors,
  };
}

/**
 * The ticket's PR facts, read through the one read-only channel: `hulane_status` with
 * `refresh_from_github=true`, under the adapter's bounded timeouts. Anything that keeps the answer from
 * arriving — a server that will not start, one that answers isError, a call that runs out of time — degrades
 * to `unknown` with the reason. An unknown is never reported as "no PR".
 */
function prFactsOfItem(item: Record<string, unknown>, readAt: string): EvidencePrFacts {
  const prNumber = typeof item.pr_number === 'number' && Number.isSafeInteger(item.pr_number)
    ? item.pr_number : null;
  const mergedSha = typeof item.merged_sha === 'string' && item.merged_sha.trim() ? item.merged_sha : null;
  const itemStatus = typeof item.status === 'string' && item.status ? item.status : null;
  const prUrl = typeof item.github_pr_url === 'string' && item.github_pr_url.trim() ? item.github_pr_url : null;
  const checks = typeof item.pr_checks === 'string' && item.pr_checks ? item.pr_checks : null;
  const merged = mergedSha !== null || itemStatus === 'done';
  return {
    channel: prNumber === null ? 'none' : 'linked',
    pr_number: prNumber, pr_url: prUrl, merged_sha: mergedSha, merged,
    item_status: itemStatus, checks,
    reason: prNumber === null ? '工单没有已开启的 PR（pr_number 为空）' : null,
    fresh_at: readAt,
  };
}

const unknownPr = (reason: string): EvidencePrFacts => ({
  channel: 'unknown', pr_number: null, pr_url: null, merged_sha: null, merged: false,
  item_status: null, checks: null, reason, fresh_at: nowIso(),
});

/**
 * The evidence service: per-project hulane clients (the same seam the sync service uses) and the in-memory
 * snapshot cache. The cache key is the worktree's whole code-version identity — path, base, actual head,
 * upstream tip, dirty — so any change of code version invalidates the snapshot and the next read recomputes.
 */
export class EvidenceService {
  private readonly clients = new Map<string, HulaneMcpClient>();
  private readonly cache = new Map<string, { evidence: GitWorktreeEvidence | null; errors: string[] }>();

  constructor(
    private readonly database: () => WorkbenchDatabase,
    private readonly options: EvidenceOptions = {},
  ) {}

  /** Ends every pooled hulane server; in-flight reads fail their degradation paths. */
  async close(): Promise<void> {
    const clients = [...this.clients.values()];
    this.clients.clear();
    this.cache.clear();
    await Promise.allSettled(clients.map(client => client.stop()));
  }

  /** One started client per project, on the project's registered repository root. */
  private async clientFor(projectId: string): Promise<HulaneMcpClient> {
    const existing = this.clients.get(projectId);
    if (existing) return existing;
    const project = this.database().projects.find(projectId);
    if (project === null) throw new Error('Project not found');
    const client = new HulaneMcpClient({
      ...(this.options.command === undefined ? {} : { command: this.options.command }),
      cwd: project.repo_root,
      ...(this.options.startTimeoutMs === undefined ? {} : { startTimeoutMs: this.options.startTimeoutMs }),
      ...(this.options.callTimeoutMs === undefined ? {} : { callTimeoutMs: this.options.callTimeoutMs }),
    });
    await client.start();
    this.clients.set(projectId, client);
    return client;
  }

  private async readPrFacts(projectId: string, hulaneWorkItemId: string): Promise<EvidencePrFacts> {
    try {
      const client = await this.clientFor(projectId);
      const answer = await client.call<Record<string, unknown>>('hulane_status',
        { id: hulaneWorkItemId, refresh_from_github: true });
      const item = answer.structured.item;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return unknownPr('hulane_status answered without a ticket item');
      }
      return prFactsOfItem(item as Record<string, unknown>, nowIso());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return unknownPr(`hulane-control 不可达或读取超时：${message.slice(0, 300)}`);
    }
  }

  /** The cached Git snapshot, or a fresh collection when any code-version fact changed. */
  private async gitEvidence(row: WorkspaceRecord): Promise<{ evidence: GitWorktreeEvidence | null; errors: string[] }> {
    const worktreePath = row.worktree_path;
    if (worktreePath === null) return { evidence: null, errors: ['no_worktree_path'] };
    // A worktree whose own status Git cannot read has no provable facts at all: no snapshot, nothing invented.
    const probe = await probeWorktree(worktreePath);
    if (!probe.status_readable) return { evidence: null, errors: ['git_unreadable'] };
    const key = JSON.stringify({
      worktree_path: worktreePath, base_sha: row.base_sha, head_sha: probe.actual_head_sha,
      upstream_tip: probe.upstream_tip_sha, dirty: probe.dirty,
    });
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const collected = await collectGitEvidence({
      repoRoot: row.repo_root, worktreePath, baseSha: row.base_sha, probe,
    });
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, collected);
    return collected;
  }

  /** One execution work item's whole evidence row. Reads only; never writes. */
  async collect(workItemId: string): Promise<EvidenceWorkItemRow> {
    const database = this.database();
    const item = database.connection.prepare(`
      SELECT wi.id, wi.project_id, wi.payload_json, p.slug AS project_slug, p.name AS project_name
      FROM work_items wi JOIN projects p ON p.id = wi.project_id WHERE wi.id = ?
    `).get(workItemId) as { id: string; project_id: string; payload_json: string;
      project_slug: string; project_name: string } | undefined;
    if (item === undefined) throw new Error('Work item not found');

    const row = database.workspaces.findActiveByWorkItem(workItemId);
    const runs = (database.connection.prepare(`
      SELECT id, status, created_at FROM workflow_runs WHERE work_item_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 5
    `).all(workItemId) as Array<{ id: string; status: string; created_at: string }>)
      .map(run => ({
        run_id: run.id, status: run.status, created_at: run.created_at,
        events_path: `/api/runs/${run.id}/events`,
      }));

    const pr = row === null
      ? unknownPr('该执行工作项没有活动的工作区映射，读不到工单的 PR 事实')
      : await this.readPrFacts(item.project_id, row.hulane_work_item_id);

    if (unpreparedRow(row) || rowWithoutWorktree(row as WorkspaceRecord)) {
      return {
        work_item_id: item.id, project_id: item.project_id,
        project_slug: item.project_slug, project_name: item.project_name,
        title: titleOf(item.payload_json),
        workspace_id: row?.id ?? null, workspace_state: row?.state ?? null,
        delivery_status: 'unprepared', ci_failed: pr.checks === 'failed',
        recorded_head_sha: row?.head_sha ?? null, inconsistencies: [],
        evidence: null,
        evidence_error: row === null ? 'no_workspace_mapping' : 'not_prepared',
        pr, runs,
      };
    }

    const prepared = row as WorkspaceRecord;
    let evidence: GitWorktreeEvidence | null = null;
    let evidenceError: string | null = null;
    try {
      const collected = await this.gitEvidence(prepared);
      evidence = collected.evidence;
      if (collected.errors.length > 0) evidenceError = collected.errors.join(',');
    } catch (error) {
      // The worktree may have been moved or deleted since it was prepared: say so, never invent facts.
      evidence = null;
      evidenceError = error instanceof Error ? `git_unreadable:${error.message.slice(0, 200)}` : 'git_unreadable';
    }

    const inconsistencies: EvidenceInconsistency[] = [];
    if (evidence !== null) {
      if (prepared.head_sha !== null && evidence.actual_head_sha !== null &&
          prepared.head_sha !== evidence.actual_head_sha) {
        inconsistencies.push({
          kind: 'head_mismatch', recorded_head_sha: prepared.head_sha,
          actual_head_sha: evidence.actual_head_sha, base_sha: prepared.base_sha,
        });
      }
      if (prepared.base_sha !== null && evidence.base_in_history === false) {
        inconsistencies.push({
          kind: 'base_rebased', recorded_head_sha: prepared.head_sha,
          actual_head_sha: evidence.actual_head_sha, base_sha: prepared.base_sha,
        });
      }
    }

    const delivery = deliveryStatusOf(evidence, pr);
    return {
      work_item_id: item.id, project_id: item.project_id,
      project_slug: item.project_slug, project_name: item.project_name,
      title: titleOf(item.payload_json),
      workspace_id: prepared.id, workspace_state: prepared.state,
      delivery_status: delivery, ci_failed: pr.checks === 'failed',
      recorded_head_sha: prepared.head_sha, inconsistencies,
      evidence, evidence_error: evidenceError,
      pr, runs,
    };
  }

  /** The execution work items a requirement (optionally of one project) holds, newest first. */
  workItemsOfRequirement(requirementId: string, projectId: string | null): string[] {
    return (this.database().connection.prepare(`
      SELECT wi.id FROM work_items wi
      WHERE wi.requirement_version_id IN (SELECT id FROM requirement_versions WHERE requirement_id = ?)
        AND (? IS NULL OR wi.project_id = ?)
      ORDER BY wi.created_at DESC, wi.rowid DESC LIMIT ${MAX_WORK_ITEMS}
    `).all(requirementId, projectId, projectId) as Array<{ id: string }>).map(row => row.id);
  }

  /** The execution work items one project holds, newest first. */
  workItemsOfProject(projectId: string): string[] {
    return (this.database().connection.prepare(`
      SELECT wi.id FROM work_items wi WHERE wi.project_id = ?
      ORDER BY wi.created_at DESC, wi.rowid DESC LIMIT ${MAX_WORK_ITEMS}
    `).all(projectId) as Array<{ id: string }>).map(row => row.id);
  }
}

/**
 * The delivery status of one workspace, from facts only: the ticket's PR facts win (a merged ticket is
 * merged), then the worktree's own dirt, then whether the head reached the upstream. A worktree with no
 * upstream branch has honestly not been pushed (the D4 ruling) — it never reports pushed by guessing.
 */
export function deliveryStatusOf(
  evidence: GitWorktreeEvidence | null, pr: EvidencePrFacts,
): DeliveryStatus {
  if (pr.channel === 'linked' && pr.merged) return 'pr_merged';
  if (pr.channel === 'linked' && pr.pr_number !== null) return 'pr_opened';
  if (evidence === null) return 'unavailable';
  if (evidence.dirty) return 'uncommitted';
  if (evidence.upstream_tip_sha !== null && evidence.actual_head_sha !== null &&
      evidence.actual_head_sha === evidence.upstream_tip_sha) return 'pushed';
  return 'committed';
}

function titleOf(payloadJson: unknown): string {
  if (typeof payloadJson !== 'string') return '';
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed) === false) {
      const title = (parsed as Record<string, unknown>).title;
      return typeof title === 'string' ? title : '';
    }
  } catch { /* a payload that is not JSON reads as untitled; the row itself is still served */ }
  return '';
}

/** The 404 word the evidence routes answer with, shaped like every other group's. */
function notFound(reply: FastifyReply, what: string) {
  return reply.code(404).send({ error: `${what} not found` });
}

/**
 * The read-only evidence routes of WB-020. Every answer is derived from the repository's own rows and the
 * worktrees' real Git facts; nothing here writes anywhere. Errors follow the house mapping: a malformed
 * identifier is 400, an unknown one is 404 — and a degraded PR channel is still a 200 with the reason.
 */
export function registerEvidenceRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase, evidence: EvidenceService,
): void {
  app.get<{ Params: { workItemId: string } }>('/api/evidence/work-items/:workItemId', async (request, reply) => {
    if (!UUID.test(request.params.workItemId)) return reply.code(400).send({ error: 'Invalid work item ID' });
    try {
      return { collected_at: nowIso(), work_item: await evidence.collect(request.params.workItemId) };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message === 'Work item not found') return notFound(reply, 'Work item');
      if (message === 'Project not found') return notFound(reply, 'Project');
      throw error;
    }
  });

  app.get<{ Params: { projectId: string } }>('/api/evidence/projects/:projectId', async (request, reply) => {
    const projectId = request.params.projectId;
    if (!UUID.test(projectId)) return reply.code(400).send({ error: 'Invalid project ID' });
    if (database().projects.find(projectId) === null) return notFound(reply, 'Project');
    const rows = await Promise.all(evidence.workItemsOfProject(projectId)
      .map(workItemId => evidence.collect(workItemId)));
    return { collected_at: nowIso(), work_items: rows };
  });

  app.get<{ Params: { requirementId: string }; Querystring: { projectId?: string } }>(
    '/api/evidence/requirements/:requirementId', async (request, reply) => {
      const requirementId = request.params.requirementId;
      if (!UUID.test(requirementId)) return reply.code(400).send({ error: 'Invalid requirement ID' });
      if (database().requirements.find(requirementId) === null) return notFound(reply, 'Requirement');
      const query = request.query as { projectId?: string };
      let projectId: string | null = null;
      if (query.projectId !== undefined) {
        if (!UUID.test(query.projectId)) return reply.code(400).send({ error: 'Invalid project ID' });
        if (database().projects.find(query.projectId) === null) return notFound(reply, 'Project');
        projectId = query.projectId;
      }
      const rows = await Promise.all(evidence.workItemsOfRequirement(requirementId, projectId)
        .map(workItemId => evidence.collect(workItemId)));
      return { collected_at: nowIso(), work_items: rows };
    });
}
