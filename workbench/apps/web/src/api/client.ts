export interface ApiHealth {
  status: 'ok';
  service: string;
}

export class ApiError extends Error {
  constructor(message: string, readonly status = 0, readonly reason?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function requestJson<T>(path: string, decode: (data: unknown) => T, signal?: AbortSignal): Promise<T> {
  if (!path.startsWith('/api/')) throw new ApiError('禁止访问非本地 /api/ 接口');
  let response: Response;
  try {
    response = await fetch(path, { signal, cache: 'no-store', headers: { Accept: 'application/json' } });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (!response.ok) throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
  let json: unknown;
  try { json = await response.json(); }
  catch { throw new ApiError('API 返回无效 JSON', response.status); }
  try { return decode(json); }
  catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('API 返回的数据结构不正确', response.status);
  }
}

export function getHealth(signal?: AbortSignal): Promise<ApiHealth> {
  return requestJson('/api/health', value => {
    if (!value || typeof value !== 'object') throw new Error('Invalid health payload');
    const row = value as Record<string, unknown>;
    if (row.status !== 'ok' || typeof row.service !== 'string' || !row.service) {
      throw new Error('Invalid health payload');
    }
    return { status: 'ok', service: row.service };
  }, signal);
}

/** Project list contract is intentionally strict: never render unvalidated API data. */
export interface RegisteredProject {
  id: string;
  slug: string;
  name: string;
  repo_root: string;
  default_branch: string;
  /** The `origin` URL without any user name or password; null when the repository has none. */
  remote_url: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

/** The API strips credentials before storing a remote. Never show them either, should one slip through. */
function withoutCredentials(url: string): string | null {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return null;
  }
}

export function decodeProjectList(value: unknown): RegisteredProject[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError('API 返回的数据结构不正确');
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.projects)) throw new ApiError('API 返回的数据结构不正确');
  const ids = new Set<string>();
  return data.projects.map((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ApiError('API 返回的数据结构不正确');
    const row = item as Record<string, unknown>;
    const fields = ['id', 'slug', 'name', 'repo_root', 'default_branch', 'created_at', 'updated_at'] as const;
    if (fields.some(key => typeof row[key] !== 'string' || !(row[key] as string).trim()) ||
        !Number.isSafeInteger(row.revision) || (row.revision as number) < 0 ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.id as string) ||
        !(row.repo_root as string).startsWith('/') || ids.has(row.id as string)) {
      throw new ApiError('API 返回的数据结构不正确');
    }
    // A remote is either null or a non-empty URL. Missing is not accepted: the field is part of the contract.
    if (row.remote_url !== null &&
        (typeof row.remote_url !== 'string' || !(row.remote_url as string).trim())) {
      throw new ApiError('API 返回的数据结构不正确');
    }
    const remoteUrl = row.remote_url === null ? null : withoutCredentials(row.remote_url as string);
    if (remoteUrl === null && row.remote_url !== null) throw new ApiError('API 返回的数据结构不正确');
    ids.add(row.id as string);
    const entries = [...fields.map(key => [key, row[key]]), ['remote_url', remoteUrl], ['revision', row.revision]];
    return Object.fromEntries(entries) as unknown as RegisteredProject;
  });
}

export function getProjects(signal?: AbortSignal): Promise<RegisteredProject[]> {
  return requestJson('/api/projects', decodeProjectList, signal);
}

/** What the API says is wrong with a path, in words. Anything it does not name gets the general message. */
const REJECTIONS: Record<string, string> = {
  not_absolute: '必须使用绝对路径',
  missing: '目录不存在',
  not_directory: '该路径不是目录',
  symlink: '路径中包含符号链接，请使用真实路径',
  unreadable: '没有读取该目录的权限',
  not_git_root: '该目录不是 Git 仓库的根目录',
};

async function rejectionReason(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { reason?: unknown } | null;
    const reason = payload?.reason;
    return typeof reason === 'string' && Object.hasOwn(REJECTIONS, reason) ? REJECTIONS[reason] : '仓库路径或登记信息无效';
  } catch {
    return '仓库路径或登记信息无效';
  }
}

/** Register a local Git repository. Server-side realpath/Git validation remains authoritative. */
export async function registerProject(input: { path: string; slug: string; name: string }, signal?: AbortSignal): Promise<RegisteredProject> {
  if (!input.path.startsWith('/') || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(input.slug) || !input.name.trim()) {
    throw new ApiError('请填写有效的绝对路径、项目标识和名称', 400);
  }
  let response: Response;
  try {
    response = await fetch('/api/projects', {
      method: 'POST', signal, cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: input.path, slug: input.slug, name: input.name }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (!response.ok) {
    if (response.status === 409) throw new ApiError('项目或仓库已登记', 409);
    if (response.status === 400) throw new ApiError(await rejectionReason(response), 400);
    throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
  }
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new ApiError('API 返回无效 JSON', response.status); }
  return decodeProjectList({ projects: [payload] })[0]!;
}

/** Rename the catalog entry only. `revision` must be the one the caller loaded, so a newer rename is never overwritten. */
export async function renameProject(id: string, input: { name: string; revision: number }, signal?: AbortSignal): Promise<RegisteredProject> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new ApiError('项目 ID 无效', 400);
  }
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    throw new ApiError('项目信息已过期，请刷新列表后重试', 409);
  }
  if (!input.name.trim() || input.name.trim().length > 120) throw new ApiError('项目名称需为 1–120 个字符', 400);
  let response: Response;
  try {
    response = await fetch(`/api/projects/${id}`, {
      method: 'PATCH', signal, cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: input.name, revision: input.revision }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (response.status === 404) throw new ApiError('项目不存在', 404);
  if (response.status === 409) throw new ApiError('项目已被其他操作修改，请关闭后刷新列表再重试', 409);
  if (response.status === 400) throw new ApiError('项目名称无效', 400);
  if (!response.ok) throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new ApiError('API 返回无效 JSON', response.status); }
  return decodeProjectList({ projects: [payload] })[0]!;
}

/** Live Git status for a registered project; never accepts an arbitrary filesystem path. */
export interface ProjectGitStatus {
  repoRoot: string;
  headSha: string | null;
  branch: string | null;
  dirty: boolean;
}

export function decodeProjectGitStatus(value: unknown): ProjectGitStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError('API 返回的数据结构不正确');
  const row = value as Record<string, unknown>;
  if (typeof row.repoRoot !== 'string' || !row.repoRoot.startsWith('/') ||
      (row.headSha !== null && (typeof row.headSha !== 'string' || !/^[0-9a-f]{40}$/i.test(row.headSha))) ||
      (row.branch !== null && (typeof row.branch !== 'string' || !row.branch.trim())) ||
      typeof row.dirty !== 'boolean') {
    throw new ApiError('API 返回的数据结构不正确');
  }
  return { repoRoot: row.repoRoot, headSha: row.headSha, branch: row.branch, dirty: row.dirty };
}

export async function getProjectStatus(id: string, signal?: AbortSignal): Promise<ProjectGitStatus> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new ApiError('项目 ID 无效', 400);
  }
  try {
    return await requestJson(`/api/projects/${id}/status`, decodeProjectGitStatus, signal);
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) throw new ApiError('已登记的 Git 仓库不可用', 409);
    if (error instanceof ApiError && error.status === 404) throw new ApiError('项目不存在', 404);
    throw error;
  }
}

/** Unregister only the catalog entry. Never sends a filesystem path or deletes repository files. */
export async function unregisterProject(id: string, signal?: AbortSignal): Promise<void> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new ApiError('项目 ID 无效', 400);
  }
  let response: Response;
  try {
    response = await fetch(`/api/projects/${id}`, {
      method: 'DELETE', signal, cache: 'no-store', headers: { Accept: 'application/json' },
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (response.status === 404) throw new ApiError('项目不存在', 404);
  if (!response.ok) throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
  if (response.status !== 204) throw new ApiError('API 返回意外的删除结果', response.status);
}

/* ------------------------------- Requirements ------------------------------ */

export type RequirementStatus = 'draft' | 'reviewed' | 'approved' | 'archived';
export type RequirementPriority = 'low' | 'medium' | 'high' | 'critical';
export interface RequirementAcceptanceCriterion { id: string; text: string }
export interface RequirementContent {
  title: string;
  background: string;
  goal: string;
  scope: string;
  /** 部署环境与依赖：影响分析规则的静态输入。缺省表示未填。 */
  environment?: string;
  acceptanceCriteria: RequirementAcceptanceCriterion[];
  priority: RequirementPriority;
  risk: string;
}
export interface Requirement {
  id: string;
  requirement_key: string;
  title: string;
  status: RequirementStatus;
  current_version: number;
  revision: number;
  created_at: string;
  updated_at: string;
  content: RequirementContent;
  content_sha256: string;
}
export interface RequirementVersion {
  id: string;
  requirement_id: string;
  version: number;
  content: RequirementContent;
  content_sha256: string;
  actor: string;
  summary: string;
  created_at: string;
}

export const REQUIREMENT_STATUSES: readonly RequirementStatus[] = ['draft', 'reviewed', 'approved', 'archived'];
export const REQUIREMENT_PRIORITIES: readonly RequirementPriority[] = ['low', 'medium', 'high', 'critical'];
/** draft→reviewed→approved→archived, one way. The API refuses anything else. */
export const ALLOWED_TRANSITIONS: Readonly<Record<RequirementStatus, readonly RequirementStatus[]>> = {
  draft: ['reviewed'], reviewed: ['approved'], approved: ['archived'], archived: [],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUIREMENT_KEY = /^REQ-[0-9]{3,6}$/;
const SHA = /^[0-9a-f]{64}$/;

function decodeContent(value: unknown): RequirementContent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid content');
  const row = value as Record<string, unknown>;
  for (const field of ['title', 'background', 'goal', 'scope', 'risk'] as const) {
    if (typeof row[field] !== 'string') throw new Error('Invalid content');
  }
  if ((row.title as string).trim().length === 0) throw new Error('Invalid content');
  if (!Array.isArray(row.acceptanceCriteria) || row.acceptanceCriteria.length > 50) throw new Error('Invalid content');
  const ids = new Set<string>();
  const criteria = row.acceptanceCriteria.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid content');
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== 'string' || !item.id || typeof item.text !== 'string' || !item.text.trim()) {
      throw new Error('Invalid content');
    }
    if (ids.has(item.id)) throw new Error('Invalid content');
    ids.add(item.id);
    return { id: item.id, text: item.text };
  });
  if (!REQUIREMENT_PRIORITIES.includes(row.priority as RequirementPriority)) throw new Error('Invalid content');
  const decoded: RequirementContent = {
    title: row.title as string, background: row.background as string, goal: row.goal as string,
    scope: row.scope as string, acceptanceCriteria: criteria,
    priority: row.priority as RequirementPriority, risk: row.risk as string,
  };
  // The environment is optional by contract and stays absent when the API left it out; dropping a present one
  // would silently wipe it on the next saved revision.
  if (typeof row.environment === 'string') decoded.environment = row.environment;
  return decoded;
}

/** The requirement contract is strict like the project one: never render unvalidated API data. */
function decodeRequirement(value: unknown): Requirement {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid requirement');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !UUID.test(row.id)) throw new Error('Invalid requirement');
  if (typeof row.requirement_key !== 'string' || !REQUIREMENT_KEY.test(row.requirement_key)) throw new Error('Invalid requirement');
  if (typeof row.title !== 'string' || !row.title.trim()) throw new Error('Invalid requirement');
  if (!REQUIREMENT_STATUSES.includes(row.status as RequirementStatus)) throw new Error('Invalid requirement');
  for (const field of ['created_at', 'updated_at'] as const) {
    if (typeof row[field] !== 'string' || !(row[field] as string).trim()) throw new Error('Invalid requirement');
  }
  if (!Number.isSafeInteger(row.current_version) || (row.current_version as number) < 1) throw new Error('Invalid requirement');
  if (!Number.isSafeInteger(row.revision) || (row.revision as number) < 1) throw new Error('Invalid requirement');
  if (typeof row.content_sha256 !== 'string' || !SHA.test(row.content_sha256)) throw new Error('Invalid requirement');
  return {
    id: row.id as string, requirement_key: row.requirement_key as string, title: row.title as string,
    status: row.status as RequirementStatus,
    current_version: row.current_version as number, revision: row.revision as number,
    created_at: row.created_at as string, updated_at: row.updated_at as string,
    content: decodeContent(row.content), content_sha256: row.content_sha256 as string,
  };
}

/** A snapshot is strict like the requirement itself; its content is read-only by contract. */
function decodeVersion(value: unknown): RequirementVersion {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid version');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !UUID.test(row.id)) throw new Error('Invalid version');
  if (typeof row.requirement_id !== 'string' || !UUID.test(row.requirement_id)) throw new Error('Invalid version');
  if (!Number.isSafeInteger(row.version) || (row.version as number) < 1) throw new Error('Invalid version');
  if (typeof row.actor !== 'string' || !row.actor.trim()) throw new Error('Invalid version');
  if (typeof row.summary !== 'string') throw new Error('Invalid version');
  if (typeof row.created_at !== 'string' || !(row.created_at as string).trim()) throw new Error('Invalid version');
  if (typeof row.content_sha256 !== 'string' || !SHA.test(row.content_sha256)) throw new Error('Invalid version');
  return {
    id: row.id, requirement_id: row.requirement_id, version: row.version as number,
    content: decodeContent(row.content), content_sha256: row.content_sha256,
    actor: row.actor, summary: row.summary, created_at: row.created_at,
  };
}

export function decodeRequirementList(value: unknown): Requirement[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError('API 返回的数据结构不正确');
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.requirements)) throw new ApiError('API 返回的数据结构不正确');
  const ids = new Set<string>();
  return data.requirements.map((item: unknown) => {
    const requirement = decodeRequirement(item);
    if (ids.has(requirement.id)) throw new ApiError('API 返回的数据结构不正确');
    ids.add(requirement.id);
    return requirement;
  });
}

async function writeRequirement(path: string, method: string, payload: unknown, signal?: AbortSignal): Promise<Requirement> {
  let response: Response;
  try {
    response = await fetch(path, {
      method, signal, cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (!response.ok) {
    if (response.status === 409) throw new ApiError('需求已被他人修改或状态不允许该转换，请刷新后重试', 409);
    if (response.status === 404) throw new ApiError('需求不存在', 404);
    if (response.status === 400) throw new ApiError('需求输入无效或格式不正确', 400);
    throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
  }
  try { return decodeRequirement(await response.json()); }
  catch { throw new ApiError('API 返回的数据结构不正确', response.status); }
}

export interface RequirementInput {
  requirementKey: string;
  content: RequirementContent;
  actor: string;
  summary: string;
}

/** The API reads the content fields from the top level of the body, beside key, actor and summary. */
const writeBody = (input: RequirementInput & { expectedRevision?: number }) => ({
  ...input.content,
  requirementKey: input.requirementKey,
  actor: input.actor,
  summary: input.summary,
  ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
});

export async function createRequirement(input: RequirementInput, signal?: AbortSignal): Promise<Requirement> {
  return writeRequirement('/api/requirements', 'POST', writeBody(input), signal);
}

export function getRequirements(signal?: AbortSignal): Promise<Requirement[]> {
  return requestJson('/api/requirements', decodeRequirementList, signal);
}

export async function getRequirement(id: string, signal?: AbortSignal): Promise<Requirement> {
  if (!UUID.test(id)) throw new ApiError('需求 ID 无效', 400);
  return requestJson(`/api/requirements/${id}`, decodeRequirement, signal);
}

export async function updateRequirement(
  id: string, input: RequirementInput & { expectedRevision: number }, signal?: AbortSignal,
): Promise<Requirement> {
  if (!UUID.test(id)) throw new ApiError('需求 ID 无效', 400);
  return writeRequirement(`/api/requirements/${id}`, 'PUT', writeBody(input), signal);
}

export async function transitionRequirement(
  id: string, input: { status: RequirementStatus; expectedRevision: number; actor: string; summary: string }, signal?: AbortSignal,
): Promise<Requirement> {
  if (!UUID.test(id)) throw new ApiError('需求 ID 无效', 400);
  return writeRequirement(`/api/requirements/${id}/transitions`, 'POST', input, signal);
}

export async function restoreRequirement(
  id: string, input: { version: number; expectedRevision: number; actor: string; summary: string }, signal?: AbortSignal,
): Promise<Requirement> {
  if (!UUID.test(id)) throw new ApiError('需求 ID 无效', 400);
  return writeRequirement(`/api/requirements/${id}/restore`, 'POST', input, signal);
}

export async function getRequirementVersions(id: string, signal?: AbortSignal): Promise<RequirementVersion[]> {
  if (!UUID.test(id)) throw new ApiError('需求 ID 无效', 400);
  return requestJson(`/api/requirements/${id}/versions`, (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError('API 返回的数据结构不正确');
    const data = value as Record<string, unknown>;
    if (!Array.isArray(data.versions)) throw new ApiError('API 返回的数据结构不正确');
    return data.versions.map(decodeVersion);
  }, signal);
}

export async function getRequirementVersion(id: string, version: number, signal?: AbortSignal): Promise<RequirementVersion> {
  if (!UUID.test(id) || !Number.isSafeInteger(version) || version < 1) throw new ApiError('需求版本无效', 400);
  return requestJson(`/api/requirements/${id}/versions/${version}`, decodeVersion, signal);
}

/* ----------------------------- Requirement diffs ---------------------------- */

export type DiffOp = 'added' | 'modified' | 'deleted' | 'needs_review';
export type NeedsReviewReason =
  | 'duplicate_id' | 'unkeyed_array_changed' | 'reordered' | 'possible_rename' | 'ambiguous_match';
export interface RequirementDiffChange {
  op: DiffOp;
  pointer: string;
  value?: unknown;
  old_value?: unknown;
  new_value?: unknown;
  reason?: NeedsReviewReason;
  related?: string[];
}
export interface RequirementDiffSummary {
  added: number;
  modified: number;
  deleted: number;
  needs_review: number;
  unchanged: number;
}
export interface RequirementDiff {
  schema: 1;
  base_sha256: string;
  target_sha256: string;
  summary: RequirementDiffSummary;
  changes: RequirementDiffChange[];
  unchanged: string[];
}
/** A comparison without its changes, as a list of comparisons gives it. */
export interface RequirementDiffRecord {
  id: string;
  requirement_id: string;
  base_version: number;
  target_version: number;
  base_version_id: string;
  target_version_id: string;
  base_sha256: string;
  target_sha256: string;
  diff_sha256: string;
  summary: RequirementDiffSummary;
  created_at: string;
}
export interface StoredRequirementDiff extends RequirementDiffRecord {
  diff: RequirementDiff;
}

export const DIFF_OPS: readonly DiffOp[] = ['added', 'modified', 'deleted', 'needs_review'];
export const NEEDS_REVIEW_REASONS: readonly NeedsReviewReason[] = [
  'duplicate_id', 'unkeyed_array_changed', 'reordered', 'possible_rename', 'ambiguous_match',
];
const SHA256 = /^[0-9a-f]{64}$/;
const malformed = (): ApiError => new ApiError('API 返回的数据结构不正确');

function decodeDiffSummary(value: unknown): RequirementDiffSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw malformed();
  const row = value as Record<string, unknown>;
  for (const key of ['added', 'modified', 'deleted', 'needs_review', 'unchanged'] as const) {
    if (!Number.isSafeInteger(row[key]) || (row[key] as number) < 0) throw malformed();
  }
  return {
    added: row.added as number, modified: row.modified as number, deleted: row.deleted as number,
    needs_review: row.needs_review as number, unchanged: row.unchanged as number,
  };
}

function decodeDiffChange(value: unknown): RequirementDiffChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw malformed();
  const row = value as Record<string, unknown>;
  if (!DIFF_OPS.includes(row.op as DiffOp) || typeof row.pointer !== 'string') throw malformed();
  const has = (key: string): boolean => Object.hasOwn(row, key);
  if (row.op === 'added' && !has('value')) throw malformed();
  if ((row.op === 'deleted' || row.op === 'modified') && !has('old_value')) throw malformed();
  if (row.op === 'modified' && !has('new_value')) throw malformed();
  if (row.op === 'needs_review') {
    if (!NEEDS_REVIEW_REASONS.includes(row.reason as NeedsReviewReason) || !Array.isArray(row.related) ||
        !row.related.every(pointer => typeof pointer === 'string')) {
      throw malformed();
    }
  }
  const change: RequirementDiffChange = { op: row.op as DiffOp, pointer: row.pointer };
  if (has('value')) change.value = row.value;
  if (has('old_value')) change.old_value = row.old_value;
  if (has('new_value')) change.new_value = row.new_value;
  if (row.op === 'needs_review') {
    change.reason = row.reason as NeedsReviewReason;
    change.related = row.related as string[];
  }
  return change;
}

/** The diff of one comparison. The summary has to agree with the entries, or the answer is refused as a whole. */
function decodeDiff(value: unknown): RequirementDiff {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw malformed();
  const row = value as Record<string, unknown>;
  if (row.schema !== 1 || typeof row.base_sha256 !== 'string' || !SHA256.test(row.base_sha256) ||
      typeof row.target_sha256 !== 'string' || !SHA256.test(row.target_sha256)) {
    throw malformed();
  }
  const summary = decodeDiffSummary(row.summary);
  if (!Array.isArray(row.changes) || !Array.isArray(row.unchanged) ||
      !row.unchanged.every(pointer => typeof pointer === 'string')) {
    throw malformed();
  }
  const changes = row.changes.map(decodeDiffChange);
  const counted = { added: 0, modified: 0, deleted: 0, needs_review: 0, unchanged: row.unchanged.length };
  for (const change of changes) counted[change.op] += 1;
  for (const key of Object.keys(counted) as (keyof RequirementDiffSummary)[]) {
    if (counted[key] !== summary[key]) throw malformed();
  }
  return {
    schema: 1, base_sha256: row.base_sha256, target_sha256: row.target_sha256, summary, changes,
    unchanged: row.unchanged as string[],
  };
}

function decodeDiffRecord(value: unknown): RequirementDiffRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw malformed();
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !UUID.test(row.id) || typeof row.requirement_id !== 'string' || !UUID.test(row.requirement_id)) {
    throw malformed();
  }
  for (const field of ['base_version_id', 'target_version_id'] as const) {
    if (typeof row[field] !== 'string' || !UUID.test(row[field])) throw malformed();
  }
  for (const field of ['base_version', 'target_version'] as const) {
    if (!Number.isSafeInteger(row[field]) || (row[field] as number) < 1) throw malformed();
  }
  if ((row.base_version as number) === row.target_version) throw malformed();
  for (const field of ['base_sha256', 'target_sha256', 'diff_sha256'] as const) {
    if (typeof row[field] !== 'string' || !SHA256.test(row[field])) throw malformed();
  }
  if (typeof row.created_at !== 'string' || !row.created_at.trim()) throw malformed();
  return {
    id: row.id, requirement_id: row.requirement_id,
    base_version: row.base_version as number, target_version: row.target_version as number,
    base_version_id: row.base_version_id as string, target_version_id: row.target_version_id as string,
    base_sha256: row.base_sha256 as string, target_sha256: row.target_sha256 as string,
    diff_sha256: row.diff_sha256 as string, summary: decodeDiffSummary(row.summary), created_at: row.created_at,
  };
}

function decodeStoredDiff(value: unknown): StoredRequirementDiff {
  const record = decodeDiffRecord(value);
  const diff = decodeDiff((value as Record<string, unknown>).diff);
  // The diff names the two snapshots the record says were compared.
  if (diff.base_sha256 !== record.base_sha256 || diff.target_sha256 !== record.target_sha256) throw malformed();
  return { ...record, diff };
}

export async function getRequirementDiffs(id: string, signal?: AbortSignal): Promise<RequirementDiffRecord[]> {
  if (!UUID.test(id)) throw new ApiError('需求 ID 无效', 400);
  return requestJson(`/api/requirements/${id}/diffs`, value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw malformed();
    const data = value as Record<string, unknown>;
    if (!Array.isArray(data.diffs)) throw malformed();
    const ids = new Set<string>();
    return data.diffs.map((item: unknown) => {
      const record = decodeDiffRecord(item);
      // A record of another requirement is not an answer to this question.
      if (record.requirement_id !== id || ids.has(record.id)) throw malformed();
      ids.add(record.id);
      return record;
    });
  }, signal);
}

export async function getRequirementDiff(id: string, diffId: string, signal?: AbortSignal): Promise<StoredRequirementDiff> {
  if (!UUID.test(id)) throw new ApiError('需求 ID 无效', 400);
  if (!UUID.test(diffId)) throw new ApiError('差分 ID 无效', 400);
  const stored = requestJson(`/api/requirements/${id}/diffs/${diffId}`, value => {
    const record = decodeStoredDiff(value);
    if (record.id !== diffId || record.requirement_id !== id) throw malformed();
    return record;
  }, signal);
  return stored.catch(error => {
    if (error instanceof ApiError && error.status === 404) throw new ApiError('这个差分不存在', 404);
    throw error;
  });
}

/** Compare two versions. The first comparison is stored; a later one for the same pair gives the stored result. */
export async function compareRequirementVersions(
  id: string, input: { baseVersion: number; targetVersion: number }, signal?: AbortSignal,
): Promise<StoredRequirementDiff> {
  if (!UUID.test(id)) throw new ApiError('需求 ID 无效', 400);
  let response: Response;
  try {
    response = await fetch(`/api/requirements/${id}/diffs`, {
      method: 'POST', signal, cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseVersion: input.baseVersion, targetVersion: input.targetVersion }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (!response.ok) {
    if (response.status === 404) throw new ApiError('需求或版本不存在', 404);
    if (response.status === 400) throw new ApiError('请选择两个不同的版本进行比较', 400);
    throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
  }
  try {
    const stored = decodeStoredDiff(await response.json());
    if (stored.requirement_id !== id) throw malformed();
    return stored;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw malformed();
  }
}

/* -------------------------------- OpenCode --------------------------------- */

const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID = /^ses_[A-Za-z0-9]{2,120}$/;

/** How the API says the project's OpenCode server is. After `running` come the ways it ended, then the failures. */
export type OpenCodeServerState = string;
export interface OpenCodeServerRecord {
  id: string;
  project_id: string;
  kind: 'managed' | 'attached';
  directory: string;
  base_url: string | null;
  pid: number | null;
  version: string | null;
  state: OpenCodeServerState;
  readonly_agent: boolean;
  started_at: string | null;
  ended_at: string | null;
}
export interface OpenCodeServerStatus {
  server: OpenCodeServerRecord | null;
  /** Whether this Workbench process can stop the server and give a session a task. */
  held: boolean;
}
/** A session of the project's server. `agent` is null until one was switched to the session. */
export interface OpenCodeSessionView {
  id: string;
  title: string;
  agent: string | null;
  created: number;
  updated: number;
}
export type OpenCodeMessagePart =
  | { type: 'text' | 'reasoning'; text: string }
  | { type: 'tool'; name: string; status: string; error: string | null };
export interface OpenCodeMessageView {
  id: string;
  type: string;
  created: number;
  text: string;
  parts: OpenCodeMessagePart[];
  agent: string | null;
  model: string | null;
  outcome: string | null;
  error: string | null;
  changed: boolean;
}
export interface OpenCodePermissionView {
  id: string;
  action: string;
  resources: string[];
}

/** What the Workbench remembers of a project's sessions while no server is running. */
export interface RecordedSession {
  session_id: string;
  title: string;
  created_at: string;
  last_seen_at: string;
  on_server: boolean;
}

function decodeServerRecord(value: unknown): OpenCodeServerRecord {
  if (!value || typeof value !== 'object') throw new Error('Invalid server record');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || typeof row.project_id !== 'string' ||
      (row.kind !== 'managed' && row.kind !== 'attached') || typeof row.directory !== 'string' ||
      !(typeof row.base_url === 'string' || row.base_url === null) ||
      !(typeof row.pid === 'number' || row.pid === null) ||
      !(typeof row.version === 'string' || row.version === null) ||
      // A state the page does not know is shown as what it is; a newer API must not fail the whole panel.
      typeof row.state !== 'string' || !row.state ||
      typeof row.readonly_agent !== 'boolean' ||
      !(typeof row.started_at === 'string' || row.started_at === null) ||
      !(typeof row.ended_at === 'string' || row.ended_at === null)) {
    throw new Error('Invalid server record');
  }
  return {
    id: row.id, project_id: row.project_id, kind: row.kind, directory: row.directory, base_url: row.base_url,
    pid: row.pid, version: row.version, state: row.state, readonly_agent: row.readonly_agent,
    started_at: row.started_at, ended_at: row.ended_at,
  };
}
function decodeServerStatus(value: unknown): OpenCodeServerStatus {
  if (!value || typeof value !== 'object') throw new Error('Invalid server status');
  const row = value as Record<string, unknown>;
  if (typeof row.held !== 'boolean' || !(row.server === null || typeof row.server === 'object')) {
    throw new Error('Invalid server status');
  }
  return { server: row.server === null ? null : decodeServerRecord(row.server), held: row.held };
}
function decodeSession(value: unknown): OpenCodeSessionView {
  if (!value || typeof value !== 'object') throw new Error('Invalid session');
  const row = value as Record<string, unknown>;
  // A session the server itself made can come without a title, as the adapter also reads it.
  if (typeof row.id !== 'string' || !SESSION_ID.test(row.id) ||
      !(row.title === undefined || typeof row.title === 'string') ||
      !(row.agent === null || typeof row.agent === 'string') ||
      typeof row.created !== 'number' || typeof row.updated !== 'number') {
    throw new Error('Invalid session');
  }
  return {
    id: row.id, title: row.title ?? '', agent: row.agent ?? null, created: row.created, updated: row.updated,
  };
}
function decodePart(value: unknown): OpenCodeMessagePart | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.type === 'text' || row.type === 'reasoning') {
    return typeof row.text === 'string' ? { type: row.type, text: row.text } : null;
  }
  if (row.type !== 'tool' || typeof row.name !== 'string') return null;
  return {
    type: 'tool', name: row.name,
    status: typeof row.status === 'string' ? row.status : 'pending',
    error: typeof row.error === 'string' ? row.error : null,
  };
}
function decodeMessage(value: unknown): OpenCodeMessageView {
  if (!value || typeof value !== 'object') throw new Error('Invalid message');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id || typeof row.type !== 'string' || typeof row.created !== 'number' ||
      typeof row.text !== 'string' || !Array.isArray(row.parts) ||
      !(row.agent === null || typeof row.agent === 'string') ||
      !(row.model === null || typeof row.model === 'string') ||
      !(row.outcome === null || typeof row.outcome === 'string') ||
      !(row.error === null || typeof row.error === 'string') || typeof row.changed !== 'boolean') {
    throw new Error('Invalid message');
  }
  const parts: OpenCodeMessagePart[] = [];
  for (const item of row.parts) {
    const part = decodePart(item);
    // A part of a type the page does not know is left out, not the whole message.
    if (part) parts.push(part);
  }
  return {
    id: row.id, type: row.type, created: row.created, text: row.text, parts, agent: row.agent,
    model: row.model, outcome: row.outcome, error: row.error, changed: row.changed,
  };
}
function decodePermission(value: unknown): OpenCodePermissionView {
  if (!value || typeof value !== 'object') throw new Error('Invalid permission');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id || typeof row.action !== 'string' || !Array.isArray(row.resources) ||
      row.resources.some(resource => typeof resource !== 'string')) {
    throw new Error('Invalid permission');
  }
  return { id: row.id, action: row.action, resources: row.resources as string[] };
}
function decodeRecorded(value: unknown): RecordedSession {
  if (!value || typeof value !== 'object') throw new Error('Invalid recorded session');
  const row = value as Record<string, unknown>;
  if (typeof row.session_id !== 'string' || typeof row.title !== 'string' || typeof row.created_at !== 'string' ||
      typeof row.last_seen_at !== 'string' || typeof row.on_server !== 'boolean') {
    throw new Error('Invalid recorded session');
  }
  return {
    session_id: row.session_id, title: row.title, created_at: row.created_at,
    last_seen_at: row.last_seen_at, on_server: row.on_server,
  };
}

/** Reads one JSON answer of the OpenCode routes, turning its reason into the message the page shows. */
async function opencodeJson<T>(path: string, decode: (value: unknown) => T, init: RequestInit & { signal?: AbortSignal } = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init, cache: 'no-store', headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (response.ok) {
    // 204 answers with nothing, and a reader of nothing is not a failure of the request.
    if (response.status === 204) return undefined as T;
    let json: unknown;
    try { json = await response.json(); }
    catch { throw new ApiError('API 返回无效 JSON', response.status); }
    try { return decode(json); }
    catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('API 返回的数据结构不正确', response.status);
    }
  }
  let reason = '';
  let described = '';
  try {
    const payload = (await response.json()) as { reason?: unknown; error?: unknown } | null;
    if (typeof payload?.reason === 'string') reason = payload.reason;
    if (typeof payload?.error === 'string') described = payload.error;
  } catch { /* the failure is the status */ }
  if (response.status === 404 && (reason === 'not_found' || path.includes('/sessions/'))) {
    throw new ApiError('该项目没有这样的会话', 404);
  }
  if (response.status === 409 && reason === 'no_server') throw new ApiError('该项目没有正在使用的工作台 OpenCode 服务', 409);
  if (response.status === 409 && reason === 'not_readonly') throw new ApiError('该会话未运行经验证的只读 Agent，不派发任务', 409);
  if (described) throw new ApiError(described, response.status);
  throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
}

function projectPath(projectId: string, rest = ''): string {
  if (!PROJECT_ID.test(projectId)) throw new ApiError('项目 ID 无效', 400);
  return `/api/projects/${projectId}/opencode${rest}`;
}

export function getOpenCodeServer(projectId: string, signal?: AbortSignal): Promise<OpenCodeServerStatus> {
  return opencodeJson(projectPath(projectId, '/server'), decodeServerStatus, { signal });
}
export function startOpenCodeServer(projectId: string, signal?: AbortSignal): Promise<OpenCodeServerStatus> {
  return opencodeJson(projectPath(projectId, '/server'), value => {
    if (!value || typeof value !== 'object' || !(value as { server?: unknown }).server) {
      throw new Error('Invalid server record');
    }
    return { server: decodeServerRecord((value as { server: unknown }).server), held: true };
  }, { method: 'POST', body: JSON.stringify({ mode: 'managed' }), signal });
}
export function stopOpenCodeServer(projectId: string, signal?: AbortSignal): Promise<{ result: string; server: OpenCodeServerRecord | null }> {
  return opencodeJson(projectPath(projectId, '/server'), value => {
    if (!value || typeof value !== 'object') throw new Error('Invalid stop result');
    const row = value as { result?: unknown; server?: unknown };
    if (typeof row.result !== 'string' || !(row.server === null || typeof row.server === 'object')) {
      throw new Error('Invalid stop result');
    }
    return { result: row.result, server: row.server === null ? null : decodeServerRecord(row.server) };
  }, { method: 'DELETE', signal });
}
export function listOpenCodeSessions(projectId: string, signal?: AbortSignal): Promise<{ sessions: OpenCodeSessionView[]; recorded: RecordedSession[] }> {
  return opencodeJson(projectPath(projectId, '/sessions'), value => {
    if (!value || typeof value !== 'object') throw new Error('Invalid session list');
    const row = value as { sessions?: unknown; recorded?: unknown };
    if (!Array.isArray(row.sessions) || !Array.isArray(row.recorded)) throw new Error('Invalid session list');
    return { sessions: row.sessions.map(decodeSession), recorded: row.recorded.map(decodeRecorded) };
  }, { signal });
}
export function createOpenCodeSession(projectId: string, title: string, signal?: AbortSignal): Promise<OpenCodeSessionView> {
  return opencodeJson(projectPath(projectId, '/sessions'), value => {
    if (!value || typeof value !== 'object' || !(value as { session?: unknown }).session) throw new Error('Invalid session');
    return decodeSession((value as { session: unknown }).session);
  }, { method: 'POST', body: JSON.stringify({ title }), signal });
}
function sessionPath(projectId: string, sessionId: string, rest = ''): string {
  if (!SESSION_ID.test(sessionId)) throw new ApiError('会话 ID 无效', 400);
  return projectPath(projectId, `/sessions/${sessionId}${rest}`);
}
export function getOpenCodeMessages(projectId: string, sessionId: string, signal?: AbortSignal): Promise<OpenCodeMessageView[]> {
  return opencodeJson(sessionPath(projectId, sessionId, '/messages'), value => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { messages?: unknown }).messages)) {
      throw new Error('Invalid message list');
    }
    return ((value as { messages: unknown[] }).messages).map(decodeMessage);
  }, { signal });
}
/** The text is queued; the answer arrives later through the events of the session. */
export function sendOpenCodePrompt(projectId: string, sessionId: string, text: string, signal?: AbortSignal): Promise<void> {
  return opencodeJson(sessionPath(projectId, sessionId, '/prompt'), () => undefined,
    { method: 'POST', body: JSON.stringify({ text }), signal });
}
export function abortOpenCodeSession(projectId: string, sessionId: string, signal?: AbortSignal): Promise<{ interrupted: boolean }> {
  return opencodeJson(sessionPath(projectId, sessionId, '/abort'), value => {
    if (!value || typeof value !== 'object' || typeof (value as { interrupted?: unknown }).interrupted !== 'boolean') {
      throw new Error('Invalid abort result');
    }
    return { interrupted: (value as { interrupted: boolean }).interrupted };
  }, { method: 'POST', signal });
}
export function getOpenCodePermissions(projectId: string, sessionId: string, signal?: AbortSignal): Promise<OpenCodePermissionView[]> {
  return opencodeJson(sessionPath(projectId, sessionId, '/permissions'), value => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { permissions?: unknown }).permissions)) {
      throw new Error('Invalid permission list');
    }
    return ((value as { permissions: unknown[] }).permissions).map(decodePermission);
  }, { signal });
}
export function replyOpenCodePermission(
  projectId: string, sessionId: string, requestID: string, decision: 'allow' | 'reject', signal?: AbortSignal,
): Promise<void> {
  if (!/^[\w-]{1,128}$/.test(requestID)) throw new ApiError('权限请求 ID 无效', 400);
  if (decision !== 'allow' && decision !== 'reject') throw new ApiError('权限请求只能允许或拒绝', 400);
  return opencodeJson(sessionPath(projectId, sessionId, `/permissions/${requestID}/reply`), () => undefined,
    { method: 'POST', body: JSON.stringify({ decision }), signal });
}

/** One event of the session's stream, as the page reads it: its type and its parts. */
export interface SessionEvent { type: string; [field: string]: unknown }

/**
 * Reads the events of one session until the signal is aborted or the stream ends. The head arrives before the first
 * event, so a reader that waits for the answer and a stream that waits for something to tell do not hold each other.
 */
export async function streamSessionEvents(
  projectId: string, sessionId: string, onEvent: (event: SessionEvent) => void, signal: AbortSignal,
): Promise<void> {
  const response = await fetch(sessionPath(projectId, sessionId, '/events'), { signal, cache: 'no-store' });
  if (!response.ok || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    throw new ApiError('无法打开会话事件流', response.status);
  }
  if (!response.body) throw new ApiError('会话事件流为空', response.status);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at;
      while ((at = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          try { onEvent(JSON.parse(line.slice(5))); }
          catch { /* a frame that is not an event is skipped, not the stream */ }
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** One JSON write to the impact or signal routes, with its failure mapping. */
async function postJson<T>(path: string, method: 'POST' | 'PUT' | 'PATCH', body: unknown, decode: (value: unknown) => T,
  signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method, signal, cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (response.status === 204) return undefined as T;
  if (!response.ok) {
    let described = '';
    try {
      const payload = (await response.json()) as { error?: unknown } | null;
      if (typeof payload?.error === 'string') described = payload.error;
    } catch { /* the failure is the status */ }
    if (described) throw new ApiError(described, response.status);
    throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
  }
  try { return decode(await response.json()); }
  catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('API 返回的数据结构不正确', response.status);
  }
}

/** The impact routes of one requirement. A path that is not an API path never leaves the page. */
function impactPath(requirementId: string, rest = ''): string {
  if (!PROJECT_ID.test(requirementId)) throw new ApiError('需求 ID 无效', 400);
  return `/api/requirements/${requirementId}/impact${rest}`;
}

/* ------------------------- WB-007 impact analysis -------------------------- */

export interface ProjectTags {
  capability: string[];
  dependency: string[];
}
export interface ProjectInterfaceView {
  id: string;
  path: string;
  description: string;
}
export interface ImpactEvidenceView {
  kind: 'capability' | 'dependency' | 'interface' | 'name';
  value: string;
  pointer: string;
}
export interface ImpactAnalysisView {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  created_at: string;
  updated_at: string;
}
export interface ImpactCandidateView {
  id: string;
  analysis_id: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  source: 'rule' | 'ai' | 'manual';
  status: 'pending' | 'approved' | 'rejected';
  reasons: string[];
  revision: number;
}
/** The gate: only the projects whose candidate a person approved may ever be triggered. */
export interface ImpactRead {
  analysis: ImpactAnalysisView;
  candidates: ImpactCandidateView[];
  approved: string[];
}
export interface ImpactAnalysisSummary {
  id: string;
  requirement_id: string;
  created_at: string;
}
export interface RecordedImpact {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  created_at: string;
}

const stringsOf = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`Invalid ${field}`);
  }
  return value as string[];
};

export function decodeProjectTags(value: unknown): ProjectTags {
  if (!value || typeof value !== 'object') throw new Error('Invalid tags');
  const row = value as Record<string, unknown>;
  return { capability: stringsOf(row.capability, 'tags'), dependency: stringsOf(row.dependency, 'tags') };
}
export function decodeInterface(value: unknown): ProjectInterfaceView {
  if (!value || typeof value !== 'object') throw new Error('Invalid interface');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || typeof row.path !== 'string' || row.path.length < 2 ||
      !(row.description === undefined || typeof row.description === 'string')) {
    throw new Error('Invalid interface');
  }
  return { id: row.id, path: row.path, description: typeof row.description === 'string' ? row.description : '' };
}
function decodeAnalysis(value: unknown): ImpactAnalysisView {
  if (!value || typeof value !== 'object') throw new Error('Invalid analysis');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || typeof row.requirement_id !== 'string' ||
      typeof row.requirement_version_id !== 'string' ||
      typeof row.created_at !== 'string' || typeof row.updated_at !== 'string') {
    throw new Error('Invalid analysis');
  }
  return {
    id: row.id, requirement_id: row.requirement_id, requirement_version_id: row.requirement_version_id,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}
function decodeCandidate(value: unknown): ImpactCandidateView {
  if (!value || typeof value !== 'object') throw new Error('Invalid candidate');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || typeof row.analysis_id !== 'string' || typeof row.project_id !== 'string' ||
      typeof row.project_slug !== 'string' || typeof row.project_name !== 'string' ||
      !['rule', 'ai', 'manual'].includes(row.source as string) ||
      !['pending', 'approved', 'rejected'].includes(row.status as string) ||
      !Array.isArray(row.reasons) || row.reasons.some(reason => typeof reason !== 'string') ||
      typeof row.revision !== 'number') {
    throw new Error('Invalid candidate');
  }
  return {
    id: row.id, analysis_id: row.analysis_id, project_id: row.project_id, project_slug: row.project_slug,
    project_name: row.project_name, source: row.source as ImpactCandidateView['source'],
    status: row.status as ImpactCandidateView['status'], reasons: row.reasons as string[], revision: row.revision,
  };
}
function decodeImpactRead(value: unknown): ImpactRead {
  if (!value || typeof value !== 'object') throw new Error('Invalid impact read');
  const row = value as Record<string, unknown>;
  if (!(row.analysis && typeof row.analysis === 'object') || !Array.isArray(row.candidates) ||
      !Array.isArray(row.approved) || row.approved.some(item => typeof item !== 'string')) {
    throw new Error('Invalid impact read');
  }
  return {
    analysis: decodeAnalysis(row.analysis),
    candidates: row.candidates.map(decodeCandidate),
    approved: row.approved as string[],
  };
}

export function getProjectTags(id: string, signal?: AbortSignal): Promise<ProjectTags> {
  return requestJson(`/api/projects/${id}/tags`, decodeProjectTags, signal);
}
export function putProjectTags(
  id: string, input: { capability: string[]; dependency: string[]; expectedRevision: number }, signal?: AbortSignal,
): Promise<ProjectTags> {
  return postJson(`/api/projects/${id}/tags`, 'PUT', input, decodeProjectTags, signal);
}
export function getProjectInterfaces(id: string, signal?: AbortSignal): Promise<ProjectInterfaceView[]> {
  return requestJson(`/api/projects/${id}/interfaces`, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { interfaces?: unknown }).interfaces)) {
      throw new Error('Invalid interfaces');
    }
    return ((value as { interfaces: unknown[] }).interfaces).map(decodeInterface);
  }, signal);
}
export function addProjectInterface(
  id: string, input: { path: string; description?: string }, signal?: AbortSignal,
): Promise<ProjectInterfaceView> {
  return postJson(`/api/projects/${id}/interfaces`, 'POST', input, decodeInterface, signal);
}
export async function removeProjectInterface(id: string, interfaceId: string, signal?: AbortSignal): Promise<void> {
  const path = `/api/projects/${id}/interfaces`;
  const response = await fetch(`${path}/${interfaceId}`, { method: 'DELETE', signal, cache: 'no-store' }).catch(() => null);
  if (response === null || (response.status !== 204 && response.status !== 404)) {
    throw new ApiError('删除接口路径失败，请重试', response?.status ?? 0);
  }
}

export function analyzeImpact(requirementId: string, signal?: AbortSignal): Promise<ImpactRead & { created: boolean }> {
  return postJson(impactPath(requirementId, ''), 'POST', {}, (value) => {
    if (!value || typeof value !== 'object' || typeof (value as { created?: unknown }).created !== 'boolean') {
      throw new Error('Invalid impact analysis');
    }
    return { ...decodeImpactRead(value), created: (value as { created: boolean }).created };
  }, signal);
}
/** The optional AI recommendation. A failure degrades: the rule candidates come back untouched. */
export function recommendImpact(
  requirementId: string, analysisId: string, signal?: AbortSignal,
): Promise<{ added: ImpactCandidateView[]; aiError: string | null; candidates: ImpactCandidateView[]; approved: string[] }> {
  return postJson(`${impactPath(requirementId, `/${analysisId}/recommend`)}`, 'POST', {}, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { candidates?: unknown }).candidates) ||
        !Array.isArray((value as { approved?: unknown }).approved) ||
        !(value as { aiError?: unknown }).aiError === undefined && typeof (value as { aiError?: unknown }).aiError !== 'string') {
      throw new Error('Invalid impact recommendation');
    }
    return {
      added: Array.isArray((value as { added?: unknown }).added)
        ? ((value as { added: unknown[] }).added).map(decodeCandidate) : [],
      aiError: (value as { aiError: string | null }).aiError,
      candidates: ((value as { candidates: unknown[] }).candidates).map(decodeCandidate),
      approved: (value as { approved: string[] }).approved,
    };
  }, signal);
}

export function getImpactAnalyses(requirementId: string, signal?: AbortSignal): Promise<RecordedImpact[]> {
  return requestJson(impactPath(requirementId, ''), (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { analyses?: unknown }).analyses)) {
      throw new Error('Invalid impact analyses');
    }
    return ((value as { analyses: unknown[] }).analyses).map((item) => {
      if (!item || typeof item !== 'object') throw new Error('Invalid impact analyses');
      const row = item as Record<string, unknown>;
      if (typeof row.id !== 'string' || typeof row.requirement_id !== 'string' ||
          typeof row.requirement_version_id !== 'string' || typeof row.created_at !== 'string') {
        throw new Error('Invalid impact analyses');
      }
      return {
        id: row.id, requirement_id: row.requirement_id, requirement_version_id: row.requirement_version_id,
        created_at: row.created_at,
      };
    });
  }, signal);
}
export function getImpactRead(requirementId: string, analysisId: string, signal?: AbortSignal): Promise<ImpactRead> {
  return requestJson(impactPath(requirementId, `/${analysisId}`), decodeImpactRead, signal);
}
export function addImpactCandidate(
  requirementId: string, analysisId: string, projectId: string, reasons: string[] = [], signal?: AbortSignal,
): Promise<ImpactCandidateView> {
  return postJson(impactPath(requirementId, `/${analysisId}/candidates`), 'POST',
    { projectId, reasons }, decodeCandidate, signal);
}
export async function removeImpactCandidate(
  requirementId: string, analysisId: string, candidateId: string, signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(`${impactPath(requirementId, `/${analysisId}/candidates`)}/${candidateId}`, {
    method: 'DELETE', signal, cache: 'no-store',
  }).catch(() => null);
  if (response === null || (response.status !== 204 && response.status !== 404)) {
    throw new ApiError('移除候选失败，请重试', response?.status ?? 0);
  }
}
/** A review change: status and/or reasons, against the revision the reader saw. A stale one is 409. */
export function patchImpactCandidate(
  requirementId: string, analysisId: string, candidateId: string,
  input: { expectedRevision: number; status?: 'pending' | 'approved' | 'rejected'; reasons?: string[] },
  signal?: AbortSignal,
): Promise<{ candidate: ImpactCandidateView; approved: string[] }> {
  return postJson(`${impactPath(requirementId, `/${analysisId}/candidates`)}/${candidateId}`, 'PATCH',
    input, (value) => {
      if (!value || typeof value !== 'object' || !Array.isArray((value as { approved?: unknown }).approved)) {
        throw new Error('Invalid impact patch');
      }
      return {
        candidate: decodeCandidate((value as { candidate: unknown }).candidate),
        approved: (value as { approved: string[] }).approved,
      };
    }, signal);
}

/** The requirement subtasks of WB-008: a version's approved candidates split into per-project tasks. */
export type SubtaskStatusView = 'draft' | 'confirmed' | 'queued';
export interface SubtaskView {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  version_sha256: string;
  analysis_id: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  title: string;
  objective: string;
  boundary: string;
  input_contract: string;
  output_contract: string;
  acceptance: string[];
  execution_order: number;
  risk: string;
  status: SubtaskStatusView;
  revision: number;
  created_at: string;
  updated_at: string;
}
export interface SubtaskEventView {
  id: string;
  subtask_id: string;
  actor: string;
  action: 'created' | 'updated' | 'confirmed' | 'queued' | 'deleted' |
    'dependency_added' | 'dependency_removed';
  detail: Record<string, unknown>;
  created_at: string;
}
export interface SubtaskDetail {
  subtask: SubtaskView;
  dependencies: SubtaskView[];
  dependents: SubtaskView[];
  events: SubtaskEventView[];
}
export interface DispatchView {
  dispatch: { id: string; dispatch_key: string; actor: string; created_at: string };
  subtasks: SubtaskView[];
  replayed: boolean;
}

function decodeSubtask(value: unknown): SubtaskView {
  if (!value || typeof value !== 'object') throw new Error('Invalid subtask');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || typeof row.requirement_id !== 'string' ||
      typeof row.requirement_version_id !== 'string' || typeof row.version_sha256 !== 'string' ||
      typeof row.analysis_id !== 'string' || typeof row.project_id !== 'string' ||
      typeof row.project_slug !== 'string' || typeof row.project_name !== 'string' ||
      typeof row.title !== 'string' || typeof row.objective !== 'string' ||
      typeof row.boundary !== 'string' || typeof row.input_contract !== 'string' ||
      typeof row.output_contract !== 'string' || !Array.isArray(row.acceptance) ||
      row.acceptance.some(item => typeof item !== 'string') ||
      typeof row.execution_order !== 'number' || typeof row.risk !== 'string' ||
      !['draft', 'confirmed', 'queued'].includes(row.status as string) ||
      typeof row.revision !== 'number' || typeof row.created_at !== 'string' ||
      typeof row.updated_at !== 'string') {
    throw new Error('Invalid subtask');
  }
  return { ...row, acceptance: row.acceptance as string[], status: row.status as SubtaskStatusView } as SubtaskView;
}
function decodeSubtaskList(value: unknown): SubtaskView[] {
  if (!Array.isArray(value)) throw new Error('Invalid subtask list');
  return value.map(decodeSubtask);
}
function decodeSubtaskEvent(value: unknown): SubtaskEventView {
  if (!value || typeof value !== 'object') throw new Error('Invalid subtask event');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || typeof row.subtask_id !== 'string' || typeof row.actor !== 'string' ||
      typeof row.action !== 'string' || !(row.detail && typeof row.detail === 'object') ||
      typeof row.created_at !== 'string') {
    throw new Error('Invalid subtask event');
  }
  return { ...row, detail: row.detail as Record<string, unknown> } as SubtaskEventView;
}

function subtaskPath(requirementId: string, rest = ''): string {
  if (!PROJECT_ID.test(requirementId)) throw new ApiError('需求 ID 无效', 400);
  return `/api/requirements/${requirementId}/subtasks${rest}`;
}

/** Drafts per-project tasks from approved impact candidates; a repeat adds nothing for projects already drafted. */
export function draftSubtasks(
  requirementId: string,
  drafts: Array<{ projectId: string; title: string; objective: string; boundary?: string;
    inputContract?: string; outputContract?: string; acceptance?: string[]; executionOrder?: number; risk?: string }>,
  actor: string, signal?: AbortSignal,
): Promise<{ subtasks: SubtaskView[]; created: number }> {
  return postJson(subtaskPath(requirementId, '/draft'), 'POST', { drafts, actor }, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { subtasks?: unknown }).subtasks) ||
        typeof (value as { created?: unknown }).created !== 'number') {
      throw new Error('Invalid subtask draft');
    }
    return {
      subtasks: ((value as { subtasks: unknown[] }).subtasks).map(decodeSubtask),
      created: (value as { created: number }).created,
    };
  }, signal);
}
export function listSubtasks(requirementId: string, signal?: AbortSignal): Promise<SubtaskView[]> {
  return requestJson(subtaskPath(requirementId), decodeSubtaskList, signal);
}
export function getSubtask(requirementId: string, subtaskId: string, signal?: AbortSignal): Promise<SubtaskDetail> {
  return requestJson(`${subtaskPath(requirementId)}/${subtaskId}`, (value) => {
    if (!value || typeof value !== 'object' || !(value as { subtask?: unknown }).subtask ||
        !Array.isArray((value as { dependencies?: unknown }).dependencies) ||
        !Array.isArray((value as { dependents?: unknown }).dependents) ||
        !Array.isArray((value as { events?: unknown }).events)) {
      throw new Error('Invalid subtask detail');
    }
    const row = value as { subtask: unknown; dependencies: unknown[]; dependents: unknown[]; events: unknown[] };
    return {
      subtask: decodeSubtask(row.subtask),
      dependencies: row.dependencies.map(decodeSubtask),
      dependents: row.dependents.map(decodeSubtask),
      events: row.events.map(decodeSubtaskEvent),
    };
  }, signal);
}
/** The runner-visible answer: confirmed and queued tasks of one version, drafts absent by construction. */
export function getDispatchableSubtasks(
  requirementId: string, version: number, signal?: AbortSignal,
): Promise<SubtaskView[]> {
  return requestJson(`${subtaskPath(requirementId)}/dispatchable?version=${version}`, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { subtasks?: unknown }).subtasks)) {
      throw new Error('Invalid dispatchable list');
    }
    return ((value as { subtasks: unknown[] }).subtasks).map(decodeSubtask);
  }, signal);
}
export function patchSubtask(
  requirementId: string, subtaskId: string,
  input: { expectedRevision: number; actor: string; patch: Partial<{
    title: string; objective: string; boundary: string; inputContract: string; outputContract: string;
    acceptance: string[]; executionOrder: number; risk: string;
  }> },
  signal?: AbortSignal,
): Promise<SubtaskView> {
  return postJson(`${subtaskPath(requirementId)}/${subtaskId}`, 'PATCH', input, decodeSubtask, signal);
}
/** One idempotency key for the batch: the same key replays to the stored dispatch. */
export function dispatchSubtasks(
  requirementId: string,
  input: { dispatchKey: string; tasks: Array<{ subtaskId: string; expectedRevision: number }>; actor: string },
  signal?: AbortSignal,
): Promise<DispatchView> {
  return postJson(subtaskPath(requirementId, '/dispatch'), 'POST', input, (value) => {
    if (!value || typeof value !== 'object' || !(value as { dispatch?: unknown }).dispatch ||
        !Array.isArray((value as { subtasks?: unknown }).subtasks) ||
        typeof (value as { replayed?: unknown }).replayed !== 'boolean') {
      throw new Error('Invalid dispatch');
    }
    const row = value as { dispatch: Record<string, unknown>; subtasks: unknown[]; replayed: boolean };
    if (typeof row.dispatch.id !== 'string' || typeof row.dispatch.dispatch_key !== 'string') {
      throw new Error('Invalid dispatch');
    }
    return {
      dispatch: row.dispatch as DispatchView['dispatch'],
      subtasks: row.subtasks.map(decodeSubtask),
      replayed: row.replayed,
    };
  }, signal);
}
export function queueSubtask(
  requirementId: string, subtaskId: string, input: { expectedRevision: number; actor: string },
  signal?: AbortSignal,
): Promise<SubtaskView> {
  return postJson(`${subtaskPath(requirementId)}/${subtaskId}/queue`, 'POST', input, decodeSubtask, signal);
}
export function addSubtaskDependency(
  requirementId: string, subtaskId: string, input: { dependsOnId: string; actor: string },
  signal?: AbortSignal,
): Promise<{ dependencies: SubtaskView[] }> {
  return postJson(`${subtaskPath(requirementId)}/${subtaskId}/dependencies`, 'POST', input, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { dependencies?: unknown }).dependencies)) {
      throw new Error('Invalid dependency');
    }
    return { dependencies: ((value as { dependencies: unknown[] }).dependencies).map(decodeSubtask) };
  }, signal);
}
export async function removeSubtaskDependency(
  requirementId: string, subtaskId: string, dependsOnId: string, actor: string, signal?: AbortSignal,
): Promise<void> {
  const path = `${subtaskPath(requirementId)}/${subtaskId}/dependencies/${dependsOnId}?actor=${encodeURIComponent(actor)}`;
  const response = await fetch(path, { method: 'DELETE', signal, cache: 'no-store' }).catch(() => null);
  if (response === null || (response.status !== 204 && response.status !== 404)) {
    throw new ApiError('移除依赖失败，请重试', response?.status ?? 0);
  }
}
export async function removeSubtask(
  requirementId: string, subtaskId: string, signal?: AbortSignal,
): Promise<void> {
  const path = `${subtaskPath(requirementId)}/${subtaskId}`;
  const response = await fetch(path, { method: 'DELETE', signal, cache: 'no-store' }).catch(() => null);
  if (response === null || (response.status !== 204 && response.status !== 404)) {
    throw new ApiError('移除子任务失败，请重试', response?.status ?? 0);
  }
}

/** The Hulane work item links of WB-009: a requirement version's project points at a repository's REQ/BUG ticket. */
export type WorkItemStatusView = 'pending_local' | 'synced' | 'conflict';
export interface WorkItemLinkView {
  item: {
    id: string;
    requirement_id: string;
    requirement_version_id: string;
    version_sha256: string;
    project_id: string;
    project_slug: string;
    project_name: string;
    subtask_id: string | null;
    status: WorkItemStatusView;
    revision: number;
    created_at: string;
    updated_at: string;
  };
  ref: {
    id: string;
    work_item_id: string;
    hulane_work_item_id: string;
    github_issue_url: string | null;
    github_issue_number: number | null;
    issue_pending: boolean;
    external_status: string;
    external_revision: number;
    last_synced_at: string | null;
    last_verified_at: string | null;
    updated_at: string;
  } | null;
}
export interface WorkItemEventView {
  id: string;
  work_item_id: string;
  actor: string;
  action: string;
  detail: Record<string, unknown>;
  created_at: string;
}
export interface WorkItemDetail extends WorkItemLinkView {
  events: WorkItemEventView[];
}

function decodeWorkItemLink(value: unknown): WorkItemLinkView {
  if (!value || typeof value !== 'object') throw new Error('Invalid work item link');
  const row = value as Record<string, unknown>;
  if (!(row.item && typeof row.item === 'object')) throw new Error('Invalid work item link');
  const item = row.item as Record<string, unknown>;
  if (typeof item.id !== 'string' || typeof item.requirement_id !== 'string' ||
      typeof item.requirement_version_id !== 'string' || typeof item.version_sha256 !== 'string' ||
      typeof item.project_id !== 'string' || typeof item.project_slug !== 'string' ||
      typeof item.project_name !== 'string' ||
      !['pending_local', 'synced', 'conflict'].includes(item.status as string) ||
      typeof item.revision !== 'number' || typeof item.created_at !== 'string' ||
      typeof item.updated_at !== 'string') {
    throw new Error('Invalid work item link');
  }
  let ref: WorkItemLinkView['ref'] = null;
  if (row.ref !== null && row.ref !== undefined) {
    const r = row.ref as Record<string, unknown>;
    if (typeof r.id !== 'string' || typeof r.work_item_id !== 'string' ||
        typeof r.hulane_work_item_id !== 'string' ||
        !(r.github_issue_url === null || typeof r.github_issue_url === 'string') ||
        !(r.github_issue_number === null || typeof r.github_issue_number === 'number') ||
        typeof r.issue_pending !== 'boolean' || typeof r.external_status !== 'string' ||
        typeof r.external_revision !== 'number' ||
        !(r.last_synced_at === null || typeof r.last_synced_at === 'string') ||
        !(r.last_verified_at === null || typeof r.last_verified_at === 'string') ||
        typeof r.updated_at !== 'string') {
      throw new Error('Invalid work item link');
    }
    ref = {
      id: r.id, work_item_id: r.work_item_id, hulane_work_item_id: r.hulane_work_item_id,
      github_issue_url: r.github_issue_url as string | null,
      github_issue_number: r.github_issue_number as number | null,
      issue_pending: r.issue_pending, external_status: r.external_status,
      external_revision: r.external_revision,
      last_synced_at: r.last_synced_at as string | null, last_verified_at: r.last_verified_at as string | null,
      updated_at: r.updated_at,
    };
  }
  return {
    item: {
      id: item.id, requirement_id: item.requirement_id, requirement_version_id: item.requirement_version_id,
      version_sha256: item.version_sha256, project_id: item.project_id, project_slug: item.project_slug,
      project_name: item.project_name, subtask_id: (item.subtask_id as string | null) ?? null,
      status: item.status as WorkItemStatusView, revision: item.revision,
      created_at: item.created_at, updated_at: item.updated_at,
    },
    ref,
  };
}

function workItemPath(requirementId: string, rest = ''): string {
  if (!PROJECT_ID.test(requirementId)) throw new ApiError('需求 ID 无效', 400);
  return `/api/requirements/${requirementId}/work-items${rest}`;
}

export function listWorkItems(requirementId: string, signal?: AbortSignal): Promise<WorkItemLinkView[]> {
  return requestJson(workItemPath(requirementId), (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { links?: unknown }).links)) {
      throw new Error('Invalid work item list');
    }
    return ((value as { links: unknown[] }).links).map(decodeWorkItemLink);
  }, signal);
}
export function getWorkItem(
  requirementId: string, workItemId: string, signal?: AbortSignal,
): Promise<WorkItemDetail> {
  return requestJson(`${workItemPath(requirementId)}/${workItemId}`, (value) => {
    if (!value || typeof value !== 'object' || !(value as { events?: unknown }).events) {
      throw new Error('Invalid work item detail');
    }
    const base = decodeWorkItemLink(value);
    const events = (value as { events: unknown[] }).events as Array<Record<string, unknown>>;
    if (!Array.isArray(events) || events.some(event =>
      typeof event.id !== 'string' || typeof event.actor !== 'string' || typeof event.action !== 'string' ||
      typeof event.created_at !== 'string')) {
      throw new Error('Invalid work item detail');
    }
    return {
      ...base,
      events: events.map(event => ({
        id: event.id as string, work_item_id: event.work_item_id as string, actor: event.actor as string,
        action: event.action as string, detail: (event.detail ?? {}) as Record<string, unknown>,
        created_at: event.created_at as string,
      })),
    };
  }, signal);
}
/** Links an existing ticket, or — with `create` — opens one offline in the repository's own Hulane state. */
export function linkWorkItem(
  requirementId: string,
  input: {
    projectId: string; idempotencyKey: string; actor: string; version?: number; subtaskId?: string;
    hulaneWorkItemId?: string;
    create?: { title: string; type: string; riskLevel: string; plannerSummary: string; acceptanceCriteria: string[] };
  },
  signal?: AbortSignal,
): Promise<WorkItemLinkView> {
  return postJson(workItemPath(requirementId), 'POST', input, decodeWorkItemLink, signal);
}
export function flushWorkItem(
  requirementId: string, workItemId: string, input: { expectedRevision: number; actor: string },
  signal?: AbortSignal,
): Promise<WorkItemLinkView> {
  return postJson(`${workItemPath(requirementId)}/${workItemId}/flush`, 'POST', input, decodeWorkItemLink, signal);
}
export function verifyWorkItem(
  requirementId: string, workItemId: string, input: { expectedRevision: number; actor: string },
  signal?: AbortSignal,
): Promise<WorkItemLinkView> {
  return postJson(`${workItemPath(requirementId)}/${workItemId}/verify`, 'POST', input, decodeWorkItemLink, signal);
}
export function resolveWorkItem(
  requirementId: string, workItemId: string, input: { expectedRevision: number; actor: string },
  signal?: AbortSignal,
): Promise<WorkItemLinkView> {
  return postJson(`${workItemPath(requirementId)}/${workItemId}/resolve`, 'POST', input, decodeWorkItemLink, signal);
}
export async function removeWorkItemLink(
  requirementId: string, workItemId: string, actor: string, signal?: AbortSignal,
): Promise<void> {
  const path = `${workItemPath(requirementId)}/${workItemId}?actor=${encodeURIComponent(actor)}`;
  const response = await fetch(path, { method: 'DELETE', signal, cache: 'no-store' }).catch(() => null);
  if (response === null || (response.status !== 204 && response.status !== 404)) {
    throw new ApiError('移除工单链接失败，请重试', response?.status ?? 0);
  }
}

/** The durable jobs of WB-012: enqueued here, run by the standalone Worker, never tied to a page. */
export type JobStateView =
  | 'pending' | 'running' | 'waiting_approval'
  | 'succeeded' | 'failed' | 'cancelled' | 'needs_attention';
export interface JobView {
  id: string;
  kind: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  opencode_session_id: string | null;
  workflow_run_id: string | null;
  idempotency_key: string;
  state: JobStateView;
  max_attempts: number;
  attempt_count: number;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  next_run_at: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  cancellation_requested: boolean;
  created_at: string;
  updated_at: string;
}
export interface JobAttemptView {
  id: string;
  job_id: string;
  worker_id: string;
  started_at: string;
  finished_at: string | null;
  outcome: 'succeeded' | 'failed' | 'lease_expired' | 'cancelled' | null;
  error: string | null;
}

function decodeJob(value: unknown): JobView {
  if (!value || typeof value !== 'object') throw new Error('Invalid job');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || typeof row.kind !== 'string' || typeof row.project_id !== 'string' ||
      typeof row.project_slug !== 'string' || typeof row.project_name !== 'string' ||
      !(row.opencode_session_id === null || typeof row.opencode_session_id === 'string') ||
      !(row.workflow_run_id === null || typeof row.workflow_run_id === 'string') ||
      typeof row.idempotency_key !== 'string' ||
      !['pending', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'needs_attention']
        .includes(row.state as string) ||
      typeof row.max_attempts !== 'number' || typeof row.attempt_count !== 'number' ||
      !(row.payload && typeof row.payload === 'object') ||
      !(row.result === null || (row.result && typeof row.result === 'object')) ||
      !(row.error === null || typeof row.error === 'string') ||
      !(row.next_run_at === null || typeof row.next_run_at === 'string') ||
      !(row.lease_owner === null || typeof row.lease_owner === 'string') ||
      !(row.lease_expires_at === null || typeof row.lease_expires_at === 'string') ||
      typeof row.cancellation_requested !== 'boolean' ||
      typeof row.created_at !== 'string' || typeof row.updated_at !== 'string') {
    throw new Error('Invalid job');
  }
  return { ...row, state: row.state as JobStateView } as JobView;
}

function decodeAttempt(value: unknown): JobAttemptView {
  if (!value || typeof value !== 'object') throw new Error('Invalid job attempt');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || typeof row.job_id !== 'string' || typeof row.worker_id !== 'string' ||
      typeof row.started_at !== 'string' ||
      !(row.finished_at === null || typeof row.finished_at === 'string') ||
      !(row.outcome === null || ['succeeded', 'failed', 'lease_expired', 'cancelled'].includes(row.outcome as string)) ||
      !(row.error === null || typeof row.error === 'string')) {
    throw new Error('Invalid job attempt');
  }
  return row as unknown as JobAttemptView;
}

export function listJobs(filter: { projectId?: string; states?: string } = {}, signal?: AbortSignal): Promise<JobView[]> {
  const params = new URLSearchParams();
  if (filter.projectId !== undefined) params.set('projectId', filter.projectId);
  if (filter.states !== undefined && filter.states !== '') params.set('state', filter.states);
  const query = params.size > 0 ? `?${params.toString()}` : '';
  return requestJson(`/api/jobs${query}`, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { jobs?: unknown }).jobs)) {
      throw new Error('Invalid job list');
    }
    return ((value as { jobs: unknown[] }).jobs).map(decodeJob);
  }, signal);
}
export function getJob(jobId: string, signal?: AbortSignal): Promise<{ job: JobView; attempts: JobAttemptView[] }> {
  return requestJson(`/api/jobs/${jobId}`, (value) => {
    if (!value || typeof value !== 'object' || !(value as { job?: unknown }).job ||
        !Array.isArray((value as { attempts?: unknown }).attempts)) {
      throw new Error('Invalid job detail');
    }
    return {
      job: decodeJob((value as { job: unknown }).job),
      attempts: ((value as { attempts: unknown[] }).attempts).map(decodeAttempt),
    };
  }, signal);
}
/** The built-in echo kind: a real job the Worker runs — enqueue it and poll. */
export function enqueueEchoJob(
  input: { projectId: string; payload?: Record<string, unknown>; idempotencyKey?: string },
  signal?: AbortSignal,
): Promise<JobView> {
  return postJson('/api/jobs/echo', 'POST', input, decodeJob, signal);
}
export function cancelJob(jobId: string, signal?: AbortSignal): Promise<JobView> {
  return postJson(`/api/jobs/${jobId}/cancel`, 'POST', {}, decodeJob, signal);
}
/** The workflow runs of WB-013: a frozen definition walked by the queue, steps audited per transition. */
export interface WorkflowRunRow {
  id: string;
  definition_id: string;
  work_item_id: string;
  status: 'pending' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'needs_attention';
  revision: number;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  frozen_json: string | null;
  frozen_sha256: string | null;
  definition_name: string;
  definition_version: number;
}
export interface WorkflowStepRow {
  id: string;
  run_id: string;
  step_key: string;
  kind: string;
  status: string;
  attempt: number;
  depends_on: string[];
  payload: Record<string, unknown>;
  output: Record<string, unknown> | null;
  error: string | null;
  skip_reason: string | null;
  started_at: string | null;
  finished_at: string | null;
}
export interface WorkflowEventRow {
  seq: number;
  source: string;
  event_type: string;
  payload: Record<string, unknown>;
  occurred_at: string;
}
export interface WorkflowRunDetail {
  run: {
    id: string; definition_id: string; work_item_id: string; status: string;
    started_at: string | null; finished_at: string | null; created_at: string;
    frozen_json: string | null; frozen_sha256: string | null;
  };
  definition: { id: string; name: string; version: number; schema_sha256: string };
  steps: WorkflowStepRow[];
  events: WorkflowEventRow[];
}
export interface WorkflowDefinitionView {
  id: string;
  name: string;
  version: number;
  schema_sha256: string;
  created_at: string;
}

export function listWorkflowRuns(
  filter: { projectId?: string; workItemId?: string } = {}, signal?: AbortSignal,
): Promise<WorkflowRunRow[]> {
  const params = new URLSearchParams();
  if (filter.projectId !== undefined) params.set('projectId', filter.projectId);
  if (filter.workItemId !== undefined) params.set('workItemId', filter.workItemId);
  const query = params.size > 0 ? `?${params.toString()}` : '';
  return requestJson(`/api/workflows/runs-list${query}`, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { runs?: unknown }).runs)) {
      throw new Error('Invalid runs list');
    }
    return (value as { runs: unknown[] }).runs as WorkflowRunRow[];
  }, signal);
}
/** One execution work item the start face can offer: the queued handovers plus anything else stored. */
export interface ExecutionWorkItemRow {
  id: string;
  project_id: string;
  project_name: string;
  status: string;
  title: string;
  created_at: string;
}

/** The work-items list behind the start-face selector. Strict decode: never render unvalidated API data. */
export function listExecutionWorkItems(
  filter: { projectId?: string } = {}, signal?: AbortSignal,
): Promise<ExecutionWorkItemRow[]> {
  const params = new URLSearchParams();
  if (filter.projectId !== undefined) params.set('projectId', filter.projectId);
  const query = params.size > 0 ? `?${params.toString()}` : '';
  return requestJson(`/api/workflows/work-items${query}`, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { workItems?: unknown }).workItems)) {
      throw new Error('Invalid work item list');
    }
    const ids = new Set<string>();
    return ((value as { workItems: unknown[] }).workItems).map((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid work item');
      const row = item as Record<string, unknown>;
      if (typeof row.id !== 'string' || !UUID.test(row.id) ||
          typeof row.project_id !== 'string' || !UUID.test(row.project_id) ||
          typeof row.project_name !== 'string' || !row.project_name.trim() ||
          typeof row.status !== 'string' || !row.status ||
          typeof row.title !== 'string' ||
          typeof row.created_at !== 'string' || !row.created_at.trim() ||
          ids.has(row.id)) {
        throw new Error('Invalid work item');
      }
      ids.add(row.id);
      return {
        id: row.id, project_id: row.project_id, project_name: row.project_name,
        status: row.status, title: row.title, created_at: row.created_at,
      };
    });
  }, signal);
}

export function getHulaneTemplate(signal?: AbortSignal): Promise<WorkflowDefinitionView> {
  return postJson('/api/workflows/hulane-template', 'POST', {}, (value) => {
    if (!value || typeof value !== 'object' || typeof (value as { id?: unknown }).id !== 'string') {
      throw new Error('Invalid template definition');
    }
    const row = value as Record<string, unknown>;
    return {
      id: row.id as string, name: row.name as string, version: row.version as number,
      schema_sha256: row.schema_sha256 as string, created_at: row.created_at as string,
    };
  }, signal);
}
/**
 * Starts a run: by an explicit definition version or by the workflow name (REQ-27 pointer wiring — the
 * name path freezes the bytes the name's current publish pointer stands on). Exactly one of the two.
 */
export function startWorkflowRun(
  input: { definitionId?: string; name?: string; workItemId: string }, signal?: AbortSignal,
): Promise<{ run: { id: string; status: string; definition_id: string }; steps: WorkflowStepRow[];
  definition: WorkflowDefinitionView }> {
  if ((input.definitionId === undefined) === (input.name === undefined)) {
    return Promise.reject(new ApiError('启动需要 definitionId 或 name 二选一，且只能提供其一', 400));
  }
  if (input.definitionId !== undefined && !UUID.test(input.definitionId)) {
    return Promise.reject(new ApiError('定义 ID 无效', 400));
  }
  if (input.name !== undefined && !/^[a-z0-9][a-z0-9-_]{1,63}$/.test(input.name)) {
    return Promise.reject(new ApiError('工作流名称需为 2–64 个小写字母、数字、连字符或下划线', 400));
  }
  return postJson('/api/workflows/runs', 'POST', input, (value) => {
    if (!value || typeof value !== 'object' || !(value as { run?: unknown }).run ||
        !Array.isArray((value as { steps?: unknown }).steps) ||
        !(value as { definition?: unknown }).definition) {
      throw new Error('Invalid run start');
    }
    const row = value as Record<string, unknown>;
    const run = row.run as Record<string, unknown>;
    if (typeof run.id !== 'string' || typeof run.status !== 'string' ||
        typeof run.definition_id !== 'string') {
      throw new Error('Invalid run start');
    }
    const definition = decodeDefinitionView(row.definition);
    return {
      run: { id: run.id as string, status: run.status as string, definition_id: run.definition_id as string },
      steps: (row.steps as unknown[]) as WorkflowStepRow[],
      definition,
    };
  }, signal);
}

function decodeDefinitionView(value: unknown): WorkflowDefinitionView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid definition');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !UUID.test(row.id) ||
      typeof row.name !== 'string' || !row.name ||
      !Number.isSafeInteger(row.version) || (row.version as number) < 1 ||
      typeof row.schema_sha256 !== 'string' || !SHA256.test(row.schema_sha256) ||
      typeof row.created_at !== 'string' || !row.created_at) {
    throw new Error('Invalid definition');
  }
  return {
    id: row.id as string, name: row.name as string, version: row.version as number,
    schema_sha256: row.schema_sha256 as string, created_at: row.created_at as string,
  };
}
export function getWorkflowRun(runId: string, signal?: AbortSignal): Promise<WorkflowRunDetail> {
  return requestJson(`/api/workflows/runs/${runId}`, (value) => {
    if (!value || typeof value !== 'object' || !(value as { steps?: unknown }).steps ||
        !Array.isArray((value as { events?: unknown }).events)) {
      throw new Error('Invalid workflow run detail');
    }
    return value as unknown as WorkflowRunDetail;
  }, signal);
}

/* --------------------- WB-014 execution event streams ---------------------- */

/** One execution event, as the streams serve it: its stream, its per-stream `seq`, its redacted payload. */
export interface ExecutionEventView {
  id: string;
  run_id: string | null;
  step_id: string | null;
  job_id: string | null;
  project_id: string | null;
  seq: number;
  source: string;
  event_type: string;
  payload: Record<string, unknown>;
  occurred_at: string;
}

/** Which stream to read: one workflow run's or one job's. Exactly one of the two. */
export interface EventStreamTarget { runId?: string; jobId?: string }

function decodeExecutionEvent(value: unknown): ExecutionEventView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid execution event');
  const row = value as Record<string, unknown>;
  const optionalId = (key: string): boolean =>
    row[key] === null || (typeof row[key] === 'string' && UUID.test(row[key] as string));
  if (typeof row.id !== 'string' || !UUID.test(row.id) ||
      typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq) || row.seq < 1 ||
      typeof row.source !== 'string' || !row.source ||
      typeof row.event_type !== 'string' || !row.event_type ||
      !(row.payload !== null && typeof row.payload === 'object' && !Array.isArray(row.payload)) ||
      typeof row.occurred_at !== 'string' || !row.occurred_at ||
      !optionalId('run_id') || !optionalId('step_id') || !optionalId('job_id') || !optionalId('project_id')) {
    throw new Error('Invalid execution event');
  }
  return {
    id: row.id,
    run_id: row.run_id as string | null,
    step_id: row.step_id as string | null,
    job_id: row.job_id as string | null,
    project_id: row.project_id as string | null,
    seq: row.seq,
    source: row.source,
    event_type: row.event_type,
    payload: row.payload as Record<string, unknown>,
    occurred_at: row.occurred_at,
  };
}

function eventStreamPath(target: EventStreamTarget): string {
  if ((target.runId !== undefined) === (target.jobId !== undefined)) {
    throw new ApiError('事件流必须恰好指定一个运行或一个任务', 400);
  }
  if (target.runId !== undefined) {
    if (!UUID.test(target.runId)) throw new ApiError('运行 ID 无效', 400);
    return `/api/runs/${target.runId}/events`;
  }
  const jobId = target.jobId as string;
  if (!UUID.test(jobId)) throw new ApiError('任务 ID 无效', 400);
  return `/api/jobs/${jobId}/events`;
}

/** One replay page of a stream, `seq` ascending, plus the stream's total size. */
export function listRunEvents(
  target: EventStreamTarget, after = 0, limit = 200, signal?: AbortSignal,
): Promise<{ events: ExecutionEventView[]; total: number }> {
  if (!Number.isSafeInteger(after) || after < 0) throw new ApiError('事件游标无效', 400);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new ApiError('事件页大小无效', 400);
  return requestJson(`${eventStreamPath(target)}?after=${after}&limit=${limit}`, (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid event page');
    const row = value as Record<string, unknown>;
    if (!Array.isArray(row.events) || typeof row.total !== 'number' || !Number.isSafeInteger(row.total) ||
        row.total < 0) {
      throw new Error('Invalid event page');
    }
    return { events: row.events.map(decodeExecutionEvent), total: row.total };
  }, signal);
}

/** How the connection to a stream is doing, as the page shows it. */
export type EventStreamStatus = 'live' | 'reconnecting' | 'closed';

/** One SSE frame of an execution event stream: its `id` cursor, its `event` kind, its `data` envelope JSON. */
export interface EventFrame { id: number; event: string; data: string }

/** Parses one frame (the text between two blank lines). A comment-only or shapeless frame reads as null. */
export function parseEventFrame(frame: string): EventFrame | null {
  let id: number | null = null;
  let event = '';
  let data = '';
  for (const line of frame.split('\n')) {
    if (line.startsWith(':')) continue; // a comment: keep-alive only
    if (line.startsWith('id:')) {
      const value = Number(line.slice(3).trim());
      if (Number.isSafeInteger(value) && value >= 0) id = value;
    } else if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      data = line.slice(5).trim();
    }
  }
  if (id === null || data === '') return null;
  return { id, event, data };
}

export interface StreamRunEventsOptions {
  onEvent: (event: ExecutionEventView) => void;
  /** The connection's state, with the reconnect attempt number and the last `seq` received so far. */
  onStatus?: (status: EventStreamStatus, meta: { attempt: number; lastSeq: number }) => void;
  signal?: AbortSignal;
}

/**
 * Reads one execution event stream until the signal is aborted, reconnecting on its own: after a break the next
 * request resumes from the last `seq` received — as the request's `Last-Event-ID`, the cursor the API replays
 * after — so nothing is lost and nothing is shown twice; an event whose `seq` is not newer than what this
 * connection already saw is dropped. The status callback drives the page's live/reconnecting/closed tag.
 */
export function streamRunEvents(target: EventStreamTarget, options: StreamRunEventsOptions): void {
  const { onEvent, onStatus, signal } = options;
  const path = eventStreamPath(target);
  let lastSeq = 0;
  let attempt = 0;
  void (async () => {
    while (signal === undefined || !signal.aborted) {
      try {
        if (attempt > 0) onStatus?.('reconnecting', { attempt, lastSeq });
        const response = await fetch(path, {
          ...(signal === undefined ? {} : { signal }), cache: 'no-store',
          // No `after` here: a query asking for a page would be answered JSON. The resume rides the header.
          ...(lastSeq > 0 ? { headers: { 'Last-Event-ID': String(lastSeq) } } : {}),
        });
        if (!response.ok || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
          throw new ApiError('无法打开执行事件流', response.status);
        }
        if (!response.body) throw new ApiError('执行事件流为空', response.status);
        onStatus?.('live', { attempt: 0, lastSeq });
        attempt = 0;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let at;
            while ((at = buffer.indexOf('\n\n')) >= 0) {
              const frame = parseEventFrame(buffer.slice(0, at));
              buffer = buffer.slice(at + 2);
              if (frame === null) continue; // a comment or a shapeless frame is skipped, not the stream
              let envelope: unknown;
              try { envelope = JSON.parse(frame.data); } catch { continue; }
              let decoded: ExecutionEventView;
              try { decoded = decodeExecutionEvent(envelope); } catch { continue; }
              // Only what is new is reported; a rewind of the replay never repeats an event.
              if (decoded.seq <= lastSeq) continue;
              lastSeq = decoded.seq;
              onEvent(decoded);
            }
          }
        } finally {
          void reader.cancel().catch(() => undefined);
        }
        // The server closed its side: fall through to the reconnect below.
      } catch (error) {
        if (signal?.aborted) break;
        if (error instanceof ApiError && error.status === 404) {
          // A stream that was refused (the run or job is gone) is not retried in a loop.
          onStatus?.('closed', { attempt, lastSeq });
          return;
        }
      }
      if (signal?.aborted) break;
      attempt += 1;
      onStatus?.('reconnecting', { attempt, lastSeq });
      await new Promise(resolve => setTimeout(resolve, Math.min(1_000 * attempt, 5_000)));
    }
    onStatus?.('closed', { attempt, lastSeq });
  })();
}

/* ---------------------- WB-015 the human approval center --------------------- */

/** One approval row, as the /approvals queue serves it: the decision, its scope, and any verified receipt. */
export interface ApprovalRowView {
  id: string;
  run_id: string;
  step_id: string | null;
  decision: 'requested' | 'approved' | 'rejected' | 'revoked';
  actor: string;
  reason: string | null;
  evidence_sha: string | null;
  created_at: string;
  source: 'web' | 'legacy' | 'ticket' | 'mcp';
  gate_kind: string | null;
  target_repository: string | null;
  target_branch: string | null;
  target_pr_sha: string | null;
  bound_frozen_sha256: string | null;
  external_work_item_id: string | null;
  external_issue_number: number | null;
  evidence_event_seq: number | null;
  verified_by: string | null;
  verification: Record<string, unknown> | null;
  expires_at: string | null;
}

/** One read-only hulane ticket the queue mirrors: the store's own waiting_* state, never a local row. */
export interface HulaneTicketView {
  key: string;
  project_id: string;
  project_slug: string;
  item_id: string;
  title: string;
  status: string;
  risk_level: string | null;
  revision: number;
  issue_number: number | null;
  github_issue_url: string | null;
  updated_at: string | null;
  proof: string;
}

/** One project's ticket-source reachability: false means that source is named unavailable, not an empty queue. */
export interface TicketSourceView {
  project_id: string;
  project_slug: string;
  reachable: boolean;
  error: string | null;
}

export interface ApprovalQueueView {
  approvals: ApprovalRowView[];
  total: number;
  page: number;
  pageSize: number;
  tickets: HulaneTicketView[];
  sources: TicketSourceView[];
}

function decodeApprovalRow(value: unknown): ApprovalRowView {
  if (!value || typeof value !== 'object') throw new Error('Invalid approval row');
  const row = value as Record<string, unknown>;
  const str = (key: string): boolean => row[key] === null || typeof row[key] === 'string';
  if (typeof row.id !== 'string' || !UUID.test(row.id) ||
      typeof row.run_id !== 'string' || !UUID.test(row.run_id) ||
      !str('step_id') ||
      !['requested', 'approved', 'rejected', 'revoked'].includes(row.decision as string) ||
      typeof row.actor !== 'string' ||
      !str('reason') || !str('evidence_sha') || typeof row.created_at !== 'string' ||
      !['web', 'legacy', 'ticket', 'mcp'].includes(row.source as string) ||
      !str('gate_kind') || !str('target_repository') || !str('target_branch') || !str('target_pr_sha') ||
      !str('bound_frozen_sha256') || !str('external_work_item_id') ||
      !(row.external_issue_number === null || (typeof row.external_issue_number === 'number' && row.external_issue_number >= 1)) ||
      !(row.evidence_event_seq === null || (typeof row.evidence_event_seq === 'number' && row.evidence_event_seq >= 1)) ||
      !str('verified_by') ||
      !(row.verification === null || (row.verification !== null && typeof row.verification === 'object')) ||
      !str('expires_at')) {
    throw new Error('Invalid approval row');
  }
  return row as unknown as ApprovalRowView;
}

function decodeTicket(value: unknown): HulaneTicketView {
  if (!value || typeof value !== 'object') throw new Error('Invalid hulane ticket');
  const row = value as Record<string, unknown>;
  if (typeof row.key !== 'string' || typeof row.project_id !== 'string' || !UUID.test(row.project_id) ||
      typeof row.project_slug !== 'string' || typeof row.item_id !== 'string' ||
      typeof row.title !== 'string' || typeof row.status !== 'string' ||
      !(row.risk_level === null || typeof row.risk_level === 'string') ||
      typeof row.revision !== 'number' ||
      !(row.issue_number === null || (typeof row.issue_number === 'number' && row.issue_number >= 1)) ||
      !(row.github_issue_url === null || typeof row.github_issue_url === 'string') ||
      !(row.updated_at === null || typeof row.updated_at === 'string') ||
      typeof row.proof !== 'string') {
    throw new Error('Invalid hulane ticket');
  }
  return row as unknown as HulaneTicketView;
}

function decodeSource(value: unknown): TicketSourceView {
  if (!value || typeof value !== 'object') throw new Error('Invalid ticket source');
  const row = value as Record<string, unknown>;
  if (typeof row.project_id !== 'string' || !UUID.test(row.project_id) ||
      typeof row.project_slug !== 'string' || typeof row.reachable !== 'boolean' ||
      !(row.error === null || typeof row.error === 'string')) {
    throw new Error('Invalid ticket source');
  }
  return row as unknown as TicketSourceView;
}

/** The /approvals queue: the local rows (filtered, one page) plus the read-only hulane waiting_* tickets. */
export function listApprovals(
  filter: { projectId?: string; decision?: string; runId?: string; page?: number; pageSize?: number } = {},
  signal?: AbortSignal,
): Promise<ApprovalQueueView> {
  const params = new URLSearchParams();
  if (filter.projectId !== undefined) params.set('projectId', filter.projectId);
  if (filter.decision !== undefined) params.set('decision', filter.decision);
  if (filter.runId !== undefined) params.set('runId', filter.runId);
  if (filter.page !== undefined) params.set('page', String(filter.page));
  if (filter.pageSize !== undefined) params.set('pageSize', String(filter.pageSize));
  const query = params.size > 0 ? `?${params.toString()}` : '';
  return requestJson(`/api/approvals${query}`, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { approvals?: unknown }).approvals) ||
        !Array.isArray((value as { tickets?: unknown }).tickets) ||
        !Array.isArray((value as { sources?: unknown }).sources) ||
        typeof (value as { total?: unknown }).total !== 'number' ||
        typeof (value as { page?: unknown }).page !== 'number' ||
        typeof (value as { pageSize?: unknown }).pageSize !== 'number') {
      throw new Error('Invalid approval queue');
    }
    const row = value as Record<string, unknown>;
    return {
      approvals: (row.approvals as unknown[]).map(decodeApprovalRow),
      total: row.total as number,
      page: row.page as number,
      pageSize: row.pageSize as number,
      tickets: (row.tickets as unknown[]).map(decodeTicket),
      sources: (row.sources as unknown[]).map(decodeSource),
    };
  }, signal);
}

export interface ApprovalDecisionResult {
  step: { id: string; run_id: string; step_key: string; status: string };
  approval: ApprovalRowView;
  receipt: { verified: boolean; event: string; actor: string; issue_number: number | null; proof: string | null; summary: string };
}

/** The controlled decision submit: the claimed login is an input; the hulane verification is the authority. */
export function submitApprovalDecision(
  approvalId: string,
  input: { decision: 'approved' | 'rejected'; claimedLogin: string; hulaneWorkItemId?: string },
  signal?: AbortSignal,
): Promise<ApprovalDecisionResult> {
  return postJson(`/api/approvals/${approvalId}/decisions`, 'POST', input, (value) => {
    if (!value || typeof value !== 'object' || !(value as { step?: unknown }).step ||
        !(value as { approval?: unknown }).approval || !(value as { receipt?: unknown }).receipt) {
      throw new Error('Invalid approval decision result');
    }
    const row = value as Record<string, unknown>;
    const step = row.step as Record<string, unknown>;
    const receipt = row.receipt as Record<string, unknown>;
    if (typeof step.step_key !== 'string' || typeof step.status !== 'string' ||
        typeof receipt.verified !== 'boolean' || typeof receipt.event !== 'string' ||
        typeof receipt.actor !== 'string' || typeof receipt.summary !== 'string') {
      throw new Error('Invalid approval decision result');
    }
    return {
      step: step as unknown as ApprovalDecisionResult['step'],
      approval: decodeApprovalRow(row.approval),
      receipt: receipt as unknown as ApprovalDecisionResult['receipt'],
    };
  }, signal);
}

/* ------------------ WB-016 cross-project work-item DAG --------------------- */

/** One node of the dependency graph: an execution work item with its project name, as the API serves it. */
export interface WorkItemDagNodeView {
  id: string;
  project_id: string;
  project_name: string;
  status: string;
  title: string;
}
export interface WorkItemDagEdgeView {
  work_item_id: string;
  depends_on_id: string;
  created_at: string;
}
/**
 * The graph answer, honest by contract: a real topological order when `valid`, the cycle path when not —
 * never both at once, and never a repo_root or any other local path.
 */
export interface WorkItemDagView {
  nodes: WorkItemDagNodeView[];
  edges: WorkItemDagEdgeView[];
  valid: boolean;
  topo_order: string[];
  cycle: string[];
}

function decodeDagNode(value: unknown): WorkItemDagNodeView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid DAG node');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !UUID.test(row.id) ||
      typeof row.project_id !== 'string' || !UUID.test(row.project_id) ||
      typeof row.project_name !== 'string' || !row.project_name.trim() ||
      typeof row.status !== 'string' || !row.status ||
      typeof row.title !== 'string') {
    throw new Error('Invalid DAG node');
  }
  return {
    id: row.id, project_id: row.project_id, project_name: row.project_name,
    status: row.status, title: row.title,
  };
}

function decodeDagEdge(value: unknown): WorkItemDagEdgeView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid DAG edge');
  const row = value as Record<string, unknown>;
  if (typeof row.work_item_id !== 'string' || !UUID.test(row.work_item_id) ||
      typeof row.depends_on_id !== 'string' || !UUID.test(row.depends_on_id) ||
      row.work_item_id === row.depends_on_id ||
      typeof row.created_at !== 'string' || !row.created_at.trim()) {
    throw new Error('Invalid DAG edge');
  }
  return {
    work_item_id: row.work_item_id, depends_on_id: row.depends_on_id, created_at: row.created_at,
  };
}

/** The graph contract is strict end to end: the order covers every node, or the cycle names real ones. */
function decodeWorkItemDag(value: unknown): WorkItemDagView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid DAG graph');
  const row = value as Record<string, unknown>;
  if (!Array.isArray(row.nodes) || !Array.isArray(row.edges) || typeof row.valid !== 'boolean' ||
      !Array.isArray(row.topo_order) || !Array.isArray(row.cycle)) {
    throw new Error('Invalid DAG graph');
  }
  const seen = new Set<string>();
  const nodes = row.nodes.map(item => {
    const node = decodeDagNode(item);
    if (seen.has(node.id)) throw new Error('Invalid DAG graph');
    seen.add(node.id);
    return node;
  });
  const edges = row.edges.map(decodeDagEdge);
  const uuidList = (list: unknown[]): string[] => {
    if (!list.every(id => typeof id === 'string' && UUID.test(id))) throw new Error('Invalid DAG graph');
    return list as string[];
  };
  const topoOrder = uuidList(row.topo_order);
  const cycle = uuidList(row.cycle);
  if (row.valid) {
    if (cycle.length > 0 || topoOrder.length !== nodes.length ||
        !topoOrder.every(id => seen.has(id))) {
      throw new Error('Invalid DAG graph');
    }
  } else {
    if (topoOrder.length > 0 || cycle.length === 0 || !cycle.every(id => seen.has(id))) {
      throw new Error('Invalid DAG graph');
    }
  }
  return { nodes, edges, valid: row.valid, topo_order: topoOrder, cycle };
}

/** The stored graph, optionally focused on one project (cross-project neighbours included). */
export function listWorkItemDag(filter: { projectId?: string } = {}, signal?: AbortSignal): Promise<WorkItemDagView> {
  const params = new URLSearchParams();
  if (filter.projectId !== undefined) params.set('projectId', filter.projectId);
  const query = params.size > 0 ? `?${params.toString()}` : '';
  return requestJson(`/api/work-items/dag${query}`, decodeWorkItemDag, signal);
}

/** Adds one dependency edge. A closing edge comes back as 409 and the message says so. */
export async function addWorkItemDependency(
  workItemId: string, input: { dependsOnId: string; actor: string }, signal?: AbortSignal,
): Promise<{ dependencies: WorkItemDagNodeView[] }> {
  return postJson(workItemDagPath(workItemId, '/dependencies'), 'POST', input, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { dependencies?: unknown }).dependencies)) {
      throw new Error('Invalid dependency answer');
    }
    return { dependencies: ((value as { dependencies: unknown[] }).dependencies).map(decodeDagNode) };
  }, signal);
}

/** Removes one dependency edge. An edge that is not there reads as already removed. */
export async function removeWorkItemDependency(
  workItemId: string, dependsOnId: string, actor: string, signal?: AbortSignal,
): Promise<void> {
  const path = `${workItemDagPath(workItemId, `/dependencies/${dependsOnId}`)}?actor=${encodeURIComponent(actor)}`;
  const response = await fetch(path, { method: 'DELETE', signal, cache: 'no-store' }).catch(() => null);
  if (response === null || (response.status !== 204 && response.status !== 404)) {
    throw new ApiError('移除依赖失败，请重试', response?.status ?? 0);
  }
}

/** Both sides of one work item's edges, each node with its project name. */
export async function listWorkItemDependencies(
  workItemId: string, signal?: AbortSignal,
): Promise<{ dependencies: WorkItemDagNodeView[]; dependents: WorkItemDagNodeView[] }> {
  return requestJson(workItemDagPath(workItemId, '/dependencies'), (value) => {
    if (!value || typeof value !== 'object' ||
        !Array.isArray((value as { dependencies?: unknown }).dependencies) ||
        !Array.isArray((value as { dependents?: unknown }).dependents)) {
      throw new Error('Invalid dependency list');
    }
    return {
      dependencies: ((value as { dependencies: unknown[] }).dependencies).map(decodeDagNode),
      dependents: ((value as { dependents: unknown[] }).dependents).map(decodeDagNode),
    };
  }, signal);
}

function workItemDagPath(workItemId: string, rest = ''): string {
  if (!UUID.test(workItemId)) throw new ApiError('工作项 ID 无效', 400);
  return `/api/work-items/${workItemId}${rest}`;
}

/* ------------------- WB-025 model / provider / agent catalog ------------------ */

export type ModelCatalogConfigState = 'absent' | 'parsed' | 'malformed' | 'not_object' | 'unreadable' | 'jsonc_only';
export type ModelCatalogCheckLevel = 'ok' | 'warning' | 'error';
export interface ModelCatalogCheck {
  code: string;
  level: ModelCatalogCheckLevel;
  message: string;
}
export interface ModelCatalogModel {
  key: string;
  provider: string;
  id: string;
  name: string;
  source: 'project' | 'builtin';
  available: boolean;
}
export interface ModelCatalogProvider {
  id: string;
  name: string;
  source: 'project';
  auth: 'configured' | 'not_required' | 'unverified' | 'missing';
  available: boolean;
  models: ModelCatalogModel[];
}
export interface ModelCatalogAgent {
  id: string;
  name: string;
  source: 'hulane' | 'project' | 'config';
  mode: string;
  description: string;
  model: string | null;
  installed: boolean;
  configured: boolean;
  available: boolean;
  reason: string | null;
}
export interface ModelCatalogSource {
  id: 'project' | 'auth' | 'hulane' | 'builtin';
  priority: number;
  kind: 'config' | 'credentials' | 'agents' | 'defaults';
  state: string;
  description: string;
}
export interface ModelCatalogView {
  projectId: string;
  configVersion: string;
  config: {
    state: ModelCatalogConfigState;
    jsoncPresent: boolean;
    schema: string | null;
    defaultModel: string | null;
    defaultAgent: string | null;
  };
  sources: ModelCatalogSource[];
  providers: ModelCatalogProvider[];
  models: ModelCatalogModel[];
  agents: ModelCatalogAgent[];
  auth: { state: 'absent' | 'parsed' | 'malformed' | 'unreadable'; providers: string[] };
  compatibility: { verifiedVersion: string; mode: 'read_only'; notice: string };
  checks: ModelCatalogCheck[];
}
export interface ModelSelectionPreview {
  model: string | null;
  agent: string | null;
  configVersion: string;
  appliesTo: 'new_run';
  persisted: false;
  checks: ModelCatalogCheck[];
}

const CATALOG_STATES: readonly ModelCatalogConfigState[] = [
  'absent', 'parsed', 'malformed', 'not_object', 'unreadable', 'jsonc_only',
];
const SOURCE_IDS: readonly ModelCatalogSource['id'][] = ['project', 'auth', 'hulane', 'builtin'];
const SOURCE_KINDS: readonly ModelCatalogSource['kind'][] = ['config', 'credentials', 'agents', 'defaults'];
const MODEL_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AGENT_ID = /^[\w:-]{1,64}$/;
const CATALOG_SHA256 = /^[0-9a-f]{64}$/;

function decodeCatalogCheck(value: unknown): ModelCatalogCheck {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid catalog check');
  const row = value as Record<string, unknown>;
  if (typeof row.code !== 'string' || !row.code ||
      !['ok', 'warning', 'error'].includes(row.level as string) ||
      typeof row.message !== 'string') {
    throw new Error('Invalid catalog check');
  }
  return { code: row.code, level: row.level as ModelCatalogCheckLevel, message: row.message };
}

function decodeCatalogModel(value: unknown): ModelCatalogModel {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid catalog model');
  const row = value as Record<string, unknown>;
  if (typeof row.key !== 'string' || !MODEL_KEY.test(row.key) ||
      typeof row.provider !== 'string' || typeof row.id !== 'string' ||
      typeof row.name !== 'string' || !row.name ||
      !['project', 'builtin'].includes(row.source as string) ||
      typeof row.available !== 'boolean') {
    throw new Error('Invalid catalog model');
  }
  return {
    key: row.key, provider: row.provider, id: row.id, name: row.name,
    source: row.source as ModelCatalogModel['source'], available: row.available,
  };
}

function decodeCatalogProvider(value: unknown): ModelCatalogProvider {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid catalog provider');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id || typeof row.name !== 'string' || !row.name ||
      row.source !== 'project' ||
      !['configured', 'not_required', 'unverified', 'missing'].includes(row.auth as string) ||
      typeof row.available !== 'boolean' || !Array.isArray(row.models)) {
    throw new Error('Invalid catalog provider');
  }
  const models = row.models.map(decodeCatalogModel);
  if (models.some(model => model.provider !== row.id)) throw new Error('Invalid catalog provider');
  return {
    id: row.id, name: row.name, source: 'project',
    auth: row.auth as ModelCatalogProvider['auth'], available: row.available, models,
  };
}

function decodeCatalogAgent(value: unknown): ModelCatalogAgent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid catalog agent');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !AGENT_ID.test(row.id) ||
      typeof row.name !== 'string' || !row.name ||
      !['hulane', 'project', 'config'].includes(row.source as string) ||
      typeof row.mode !== 'string' || typeof row.description !== 'string' ||
      !(row.model === null || typeof row.model === 'string') ||
      typeof row.installed !== 'boolean' || typeof row.configured !== 'boolean' ||
      typeof row.available !== 'boolean' ||
      !(row.reason === null || typeof row.reason === 'string')) {
    throw new Error('Invalid catalog agent');
  }
  return {
    id: row.id, name: row.name, source: row.source as ModelCatalogAgent['source'],
    mode: row.mode, description: row.description, model: row.model as string | null,
    installed: row.installed, configured: row.configured, available: row.available,
    reason: row.reason as string | null,
  };
}

function decodeCatalogSource(value: unknown): ModelCatalogSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid catalog source');
  const row = value as Record<string, unknown>;
  if (!SOURCE_IDS.includes(row.id as ModelCatalogSource['id']) ||
      typeof row.priority !== 'number' || !Number.isSafeInteger(row.priority) ||
      !SOURCE_KINDS.includes(row.kind as ModelCatalogSource['kind']) ||
      typeof row.state !== 'string' || !row.state ||
      typeof row.description !== 'string' || !row.description) {
    throw new Error('Invalid catalog source');
  }
  return {
    id: row.id as ModelCatalogSource['id'], priority: row.priority,
    kind: row.kind as ModelCatalogSource['kind'], state: row.state, description: row.description,
  };
}

/** Strict catalog decode: the settings page never renders unvalidated provider or agent data. */
export function decodeModelCatalog(value: unknown): ModelCatalogView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid catalog');
  const row = value as Record<string, unknown>;
  if (typeof row.projectId !== 'string' || !UUID.test(row.projectId) ||
      typeof row.configVersion !== 'string' || !CATALOG_SHA256.test(row.configVersion) ||
      !row.config || typeof row.config !== 'object' || Array.isArray(row.config) ||
      !Array.isArray(row.sources) || !Array.isArray(row.providers) || !Array.isArray(row.models) ||
      !Array.isArray(row.agents) || !row.auth || typeof row.auth !== 'object' || Array.isArray(row.auth) ||
      !row.compatibility || typeof row.compatibility !== 'object' || Array.isArray(row.compatibility) ||
      !Array.isArray(row.checks)) {
    throw new Error('Invalid catalog');
  }
  const config = row.config as Record<string, unknown>;
  if (!CATALOG_STATES.includes(config.state as ModelCatalogConfigState) ||
      typeof config.jsoncPresent !== 'boolean' ||
      !(config.schema === null || typeof config.schema === 'string') ||
      !(config.defaultModel === null || (typeof config.defaultModel === 'string' && MODEL_KEY.test(config.defaultModel))) ||
      !(config.defaultAgent === null || (typeof config.defaultAgent === 'string' && AGENT_ID.test(config.defaultAgent)))) {
    throw new Error('Invalid catalog');
  }
  const auth = row.auth as Record<string, unknown>;
  if (!['absent', 'parsed', 'malformed', 'unreadable'].includes(auth.state as string) ||
      !Array.isArray(auth.providers) || auth.providers.some(id => typeof id !== 'string')) {
    throw new Error('Invalid catalog');
  }
  const compatibility = row.compatibility as Record<string, unknown>;
  if (typeof compatibility.verifiedVersion !== 'string' || !compatibility.verifiedVersion ||
      compatibility.mode !== 'read_only' || typeof compatibility.notice !== 'string') {
    throw new Error('Invalid catalog');
  }
  const sources = row.sources.map(decodeCatalogSource);
  const providers = row.providers.map(decodeCatalogProvider);
  const models = row.models.map(decodeCatalogModel);
  const agents = row.agents.map(decodeCatalogAgent);
  const modelKeys = new Set<string>();
  for (const model of models) {
    if (modelKeys.has(model.key)) throw new Error('Invalid catalog');
    modelKeys.add(model.key);
  }
  const providerIds = new Set<string>();
  for (const provider of providers) {
    if (providerIds.has(provider.id)) throw new Error('Invalid catalog');
    providerIds.add(provider.id);
  }
  const agentIds = new Set<string>();
  for (const agent of agents) {
    if (agentIds.has(agent.id)) throw new Error('Invalid catalog');
    agentIds.add(agent.id);
  }
  return {
    projectId: row.projectId,
    configVersion: row.configVersion,
    config: {
      state: config.state as ModelCatalogConfigState,
      jsoncPresent: config.jsoncPresent,
      schema: config.schema as string | null,
      defaultModel: config.defaultModel as string | null,
      defaultAgent: config.defaultAgent as string | null,
    },
    sources,
    providers,
    models,
    agents,
    auth: { state: auth.state as ModelCatalogView['auth']['state'], providers: auth.providers as string[] },
    compatibility: {
      verifiedVersion: compatibility.verifiedVersion,
      mode: 'read_only',
      notice: compatibility.notice,
    },
    checks: row.checks.map(decodeCatalogCheck),
  };
}

function catalogPath(projectId: string, rest = ''): string {
  if (!UUID.test(projectId)) throw new ApiError('项目 ID 无效', 400);
  return `/api/projects/${projectId}/configuration${rest}`;
}

export function getModelCatalog(projectId: string, signal?: AbortSignal): Promise<ModelCatalogView> {
  return requestJson(catalogPath(projectId, '/catalog'), value => {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        !(value as { catalog?: unknown }).catalog) {
      throw new Error('Invalid catalog answer');
    }
    return decodeModelCatalog((value as { catalog: unknown }).catalog);
  }, signal);
}

const SELECTION_REASONS: Record<string, string> = {
  invalid_request: '选择请求无效',
  invalid_model: '模型格式无效，应为 provider/model',
  invalid_agent: 'Agent 名格式无效',
  unknown_model: '模型不在已发现的列表中',
  model_unavailable: '模型所属 Provider 缺少可用凭据',
  unknown_agent: 'Agent 不在已发现的列表中',
  agent_unavailable: 'Agent 未安装或不可用',
};

function decodeSelectionPreview(value: unknown): ModelSelectionPreview {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid selection preview');
  const row = value as Record<string, unknown>;
  if (!(row.model === null || (typeof row.model === 'string' && MODEL_KEY.test(row.model))) ||
      !(row.agent === null || (typeof row.agent === 'string' && AGENT_ID.test(row.agent))) ||
      typeof row.configVersion !== 'string' || !CATALOG_SHA256.test(row.configVersion) ||
      row.appliesTo !== 'new_run' || row.persisted !== false || !Array.isArray(row.checks)) {
    throw new Error('Invalid selection preview');
  }
  return {
    model: row.model as string | null, agent: row.agent as string | null,
    configVersion: row.configVersion, appliesTo: 'new_run', persisted: false,
    checks: row.checks.map(decodeCatalogCheck),
  };
}

/** Preview a model/agent selection. Nothing is saved; a refusal is an ApiError with the API's reason. */
export async function previewModelSelection(
  projectId: string, input: { model?: string; agent?: string }, signal?: AbortSignal,
): Promise<ModelSelectionPreview> {
  const path = catalogPath(projectId, '/preview');
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST', signal, cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (!response.ok) {
    let reason = '';
    try {
      const payload = (await response.json()) as { reason?: unknown } | null;
      if (typeof payload?.reason === 'string') reason = payload.reason;
    } catch { /* the failure is the status */ }
    throw new ApiError(SELECTION_REASONS[reason] ?? `API 请求失败：HTTP ${response.status}`, response.status);
  }
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new ApiError('API 返回无效 JSON', response.status); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      !(payload as { preview?: unknown }).preview) {
    throw new ApiError('API 返回的数据结构不正确', response.status);
  }
  try { return decodeSelectionPreview((payload as { preview: unknown }).preview); }
  catch { throw new ApiError('API 返回的数据结构不正确', response.status); }
}

// ---------------------------------------------------------------------------
// The cross-project scheduler of WB-018. The contract is intentionally strict:
// only the states the database itself allows decode, and every event detail is
// the API's own object — the page never invents a task, a state or a reason.
// ---------------------------------------------------------------------------

export type SchedulerTaskStateView =
  | 'runnable' | 'blocked' | 'waiting_approval' | 'running'
  | 'failed' | 'paused' | 'cancelled' | 'completed';

export const SCHEDULER_STATE_FILTERS: readonly SchedulerTaskStateView[] = [
  'runnable', 'blocked', 'waiting_approval', 'running', 'failed', 'paused', 'cancelled', 'completed',
];

const SCHEDULER_ACTIONS = [
  'submitted', 'blocked', 'unblocked', 'dispatched', 'execution_bound', 'failed', 'downstream_blocked',
  'paused', 'resumed', 'cancelled', 'retried', 'completed',
];

export interface SchedulerTaskView {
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
  state: SchedulerTaskStateView;
  blocked_reason: string | null;
  attempt_count: number;
  last_dispatched_at: string | null;
  settled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SchedulerEventView {
  id: string;
  task_id: string;
  actor: string;
  action: string;
  reason: string | null;
  detail: Record<string, unknown>;
  created_at: string;
}

function decodeSchedulerTask(value: unknown): SchedulerTaskView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid scheduler task');
  const row = value as Record<string, unknown>;
  const idFields = ['id', 'work_item_id', 'project_id', 'project_slug', 'project_name',
    'requirement_version_id', 'dag_snapshot_json', 'dag_snapshot_sha256', 'created_at', 'updated_at'] as const;
  const optionalFields = ['workflow_run_id', 'execution_job_id', 'blocked_reason',
    'last_dispatched_at', 'settled_at'] as const;
  if (idFields.some(key => typeof row[key] !== 'string' || !(row[key] as string).trim()) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.id as string) ||
      typeof row.dag_snapshot_sha256 !== 'string' || (row.dag_snapshot_sha256 as string).length !== 64 ||
      !Number.isSafeInteger(row.priority) || Math.abs(row.priority as number) > 100 ||
      typeof row.attempt_count !== 'number' || (row.attempt_count as number) < 0 ||
      !SCHEDULER_STATE_FILTERS.includes(row.state as SchedulerTaskStateView) ||
      optionalFields.some(key => row[key] !== null && typeof row[key] !== 'string')) {
    throw new Error('Invalid scheduler task');
  }
  return { ...row, state: row.state as SchedulerTaskStateView } as unknown as SchedulerTaskView;
}

export function decodeSchedulerTaskList(value: unknown): SchedulerTaskView[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError('API 返回的数据结构不正确');
  }
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.tasks)) throw new ApiError('API 返回的数据结构不正确');
  const ids = new Set<string>();
  return data.tasks.map(item => {
    const task = decodeSchedulerTask(item);
    if (ids.has(task.id)) throw new ApiError('API 返回的数据结构不正确');
    ids.add(task.id);
    return task;
  });
}

function decodeSchedulerEvent(value: unknown): SchedulerEventView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid scheduler event');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id.trim() || typeof row.task_id !== 'string' || !row.task_id.trim() ||
      typeof row.actor !== 'string' || !row.actor.trim() ||
      typeof row.action !== 'string' || !SCHEDULER_ACTIONS.includes(row.action) ||
      !(row.reason === null || (typeof row.reason === 'string' && row.reason.trim())) ||
      !(row.detail && typeof row.detail === 'object' && !Array.isArray(row.detail)) ||
      typeof row.created_at !== 'string' || !row.created_at.trim()) {
    throw new Error('Invalid scheduler event');
  }
  return row as unknown as SchedulerEventView;
}

export function decodeSchedulerTaskDetail(value: unknown): {
  task: SchedulerTaskView; events: SchedulerEventView[];
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError('API 返回的数据结构不正确');
  }
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.events)) throw new ApiError('API 返回的数据结构不正确');
  return {
    task: decodeSchedulerTask(data.task),
    events: data.events.map(decodeSchedulerEvent),
  };
}

export function listSchedulerTasks(
  filter: { state?: SchedulerTaskStateView; projectId?: string } = {}, signal?: AbortSignal,
): Promise<SchedulerTaskView[]> {
  const params = new URLSearchParams();
  if (filter.state !== undefined) params.set('state', filter.state);
  if (filter.projectId !== undefined) params.set('projectId', filter.projectId);
  const query = params.toString();
  return requestJson(`/api/scheduler/tasks${query === '' ? '' : `?${query}`}`, decodeSchedulerTaskList, signal);
}

export function getSchedulerTask(
  taskId: string, signal?: AbortSignal,
): Promise<{ task: SchedulerTaskView; events: SchedulerEventView[] }> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(taskId)) {
    return Promise.reject(new ApiError('调度任务 ID 无效', 400));
  }
  return requestJson(`/api/scheduler/tasks/${taskId}`, decodeSchedulerTaskDetail, signal);
}

/** Every action the page takes names its actor: the audit records who moved the task. */
const WEB_ACTOR = 'web';

function schedulerAction(path: string, signal?: AbortSignal): Promise<SchedulerTaskView> {
  return postJson(path, 'POST', { actor: WEB_ACTOR }, decodeSchedulerTask, signal);
}

export function cancelSchedulerTask(taskId: string, signal?: AbortSignal): Promise<SchedulerTaskView> {
  return schedulerAction(`/api/scheduler/tasks/${taskId}/cancel`, signal);
}

export function pauseSchedulerTask(taskId: string, signal?: AbortSignal): Promise<SchedulerTaskView> {
  return schedulerAction(`/api/scheduler/tasks/${taskId}/pause`, signal);
}

export function resumeSchedulerTask(taskId: string, signal?: AbortSignal): Promise<SchedulerTaskView> {
  return schedulerAction(`/api/scheduler/tasks/${taskId}/resume`, signal);
}

export function retrySchedulerTask(taskId: string, signal?: AbortSignal): Promise<SchedulerTaskView> {
  return schedulerAction(`/api/scheduler/tasks/${taskId}/retry`, signal);
}


// ---------------------------------------------------------------------------
// The crash recovery channel of WB-019. The contract is intentionally strict,
// the scheduler's shape again: only the states, scopes, classifications and
// resolutions the database itself allows decode, the finding's history comes
// verbatim from the API, and every disposition carries the revision the page
// saw — a stale page is a 409 the person reloads, never a blind overwrite.
// ---------------------------------------------------------------------------

export type RecoveryStatusView = 'open' | 'resolved' | 'dismissed';

export type RecoveryScopeView =
  | 'job' | 'workflow_run' | 'workflow_step' | 'scheduler_task' | 'workspace' | 'work_item_link';

export type RecoveryClassificationView = 'deterministic_replay' | 'reconciled' | 'needs_attention';

export type RecoveryResolutionView = 'retried' | 'skipped' | 'confirmed_external' | 'repaired_local';

export const RECOVERY_STATUS_FILTERS: readonly RecoveryStatusView[] = ['open', 'resolved', 'dismissed'];

export const RECOVERY_RESOLUTIONS: readonly RecoveryResolutionView[] = [
  'retried', 'skipped', 'confirmed_external', 'repaired_local',
];

const RECOVERY_HISTORY_ACTIONS = [
  'finding_opened', 'external_timeout', 'resolved', 'dismissed',
  'run_parked', 'run_resumed', 'step_requeued', 'job_requeued',
];

export interface RecoveryHistoryView {
  at: string;
  actor: string;
  action: string;
  detail: Record<string, unknown>;
}

export interface RecoveryOperationView {
  id: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  scope: RecoveryScopeView;
  run_id: string | null;
  step_key: string | null;
  job_id: string | null;
  task_id: string | null;
  workspace_id: string | null;
  work_item_link_id: string | null;
  finding: {
    local: Record<string, unknown>;
    external: Record<string, unknown> | null;
    readonly_tools: string[];
    history: RecoveryHistoryView[];
  };
  classification: RecoveryClassificationView;
  status: RecoveryStatusView;
  resolution: RecoveryResolutionView | null;
  revision: number;
  actor: string;
  created_at: string;
  updated_at: string;
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeRecoveryHistory(value: unknown): RecoveryHistoryView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid recovery history entry');
  const row = value as Record<string, unknown>;
  if (typeof row.at !== 'string' || !row.at.trim() ||
      typeof row.actor !== 'string' || !row.actor.trim() ||
      typeof row.action !== 'string' || !RECOVERY_HISTORY_ACTIONS.includes(row.action) ||
      !(row.detail && typeof row.detail === 'object' && !Array.isArray(row.detail))) {
    throw new Error('Invalid recovery history entry');
  }
  return row as unknown as RecoveryHistoryView;
}

function decodeRecoveryOperation(value: unknown): RecoveryOperationView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid recovery operation');
  const row = value as Record<string, unknown>;
  const stringFields = ['id', 'project_id', 'project_slug', 'project_name', 'actor', 'created_at', 'updated_at'] as const;
  const optionalFields = ['run_id', 'step_key', 'job_id', 'task_id', 'workspace_id', 'work_item_link_id'] as const;
  if (stringFields.some(key => typeof row[key] !== 'string' || !(row[key] as string).trim()) ||
      !UUID_SHAPE.test(row.id as string) || !UUID_SHAPE.test(row.project_id as string) ||
      optionalFields.some(key => row[key] !== null && typeof row[key] !== 'string') ||
      typeof row.revision !== 'number' || (row.revision as number) < 1 ||
      !RECOVERY_STATUS_FILTERS.includes(row.status as RecoveryStatusView) ||
      !(RECOVERY_RESOLUTIONS as readonly string[]).includes(row.resolution as string) && row.resolution !== null ||
      !['job', 'workflow_run', 'workflow_step', 'scheduler_task', 'workspace', 'work_item_link']
        .includes(row.scope as string) ||
      !['deterministic_replay', 'reconciled', 'needs_attention'].includes(row.classification as string)) {
    throw new Error('Invalid recovery operation');
  }
  const finding = row.finding;
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
    throw new Error('Invalid recovery operation');
  }
  const findingRow = finding as Record<string, unknown>;
  if (!(findingRow.local && typeof findingRow.local === 'object' && !Array.isArray(findingRow.local)) ||
      !(findingRow.external === null ||
        (findingRow.external && typeof findingRow.external === 'object' && !Array.isArray(findingRow.external))) ||
      !Array.isArray(findingRow.readonly_tools) ||
      !findingRow.readonly_tools.every(tool => typeof tool === 'string') ||
      !Array.isArray(findingRow.history)) {
    throw new Error('Invalid recovery operation');
  }
  return {
    ...row,
    finding: {
      local: findingRow.local as Record<string, unknown>,
      external: findingRow.external as Record<string, unknown> | null,
      readonly_tools: findingRow.readonly_tools as string[],
      history: (findingRow.history as unknown[]).map(decodeRecoveryHistory),
    },
  } as unknown as RecoveryOperationView;
}

export function decodeRecoveryOperationList(value: unknown): RecoveryOperationView[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError('API 返回的数据结构不正确');
  }
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.operations)) throw new ApiError('API 返回的数据结构不正确');
  const ids = new Set<string>();
  return data.operations.map(item => {
    const operation = decodeRecoveryOperation(item);
    if (ids.has(operation.id)) throw new ApiError('API 返回的数据结构不正确');
    ids.add(operation.id);
    return operation;
  });
}

export function decodeRecoveryOperationDetail(value: unknown): {
  operation: RecoveryOperationView; history: RecoveryHistoryView[];
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError('API 返回的数据结构不正确');
  }
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.history)) throw new ApiError('API 返回的数据结构不正确');
  return {
    operation: decodeRecoveryOperation(data.operation),
    history: data.history.map(decodeRecoveryHistory),
  };
}

export function listRecoveryOperations(
  filter: { status?: RecoveryStatusView; projectId?: string } = {}, signal?: AbortSignal,
): Promise<RecoveryOperationView[]> {
  const params = new URLSearchParams();
  if (filter.status !== undefined) params.set('status', filter.status);
  if (filter.projectId !== undefined) params.set('projectId', filter.projectId);
  const query = params.toString();
  return requestJson(`/api/recovery/operations${query === '' ? '' : `?${query}`}`, decodeRecoveryOperationList, signal);
}

export function getRecoveryOperation(
  operationId: string, signal?: AbortSignal,
): Promise<{ operation: RecoveryOperationView; history: RecoveryHistoryView[] }> {
  if (!UUID_SHAPE.test(operationId)) return Promise.reject(new ApiError('恢复发现 ID 无效', 400));
  return requestJson(`/api/recovery/operations/${operationId}`, decodeRecoveryOperationDetail, signal);
}

/** Every action names its actor and the revision the page saw: the CAS the repository guards with. */
export async function resolveRecoveryOperation(
  operationId: string, input: { resolution: RecoveryResolutionView; expectedRevision: number; detail?: Record<string, unknown> },
  signal?: AbortSignal,
): Promise<{ operation: RecoveryOperationView; replayed: boolean; applied: string[] }> {
  if (!UUID_SHAPE.test(operationId)) return Promise.reject(new ApiError('恢复发现 ID 无效', 400));
  return postJson(`/api/recovery/operations/${operationId}/resolve`, 'POST', {
    resolution: input.resolution, expectedRevision: input.expectedRevision,
    ...(input.detail === undefined ? {} : { detail: input.detail }), actor: 'web',
  }, value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid recovery answer');
    const row = value as Record<string, unknown>;
    if (typeof row.replayed !== 'boolean' || !Array.isArray(row.applied) ||
        !row.applied.every(item => typeof item === 'string')) throw new Error('Invalid recovery answer');
    return {
      operation: decodeRecoveryOperation(row.operation),
      replayed: row.replayed,
      applied: row.applied as string[],
    };
  }, signal);
}

export async function dismissRecoveryOperation(
  operationId: string, input: { expectedRevision: number; detail?: Record<string, unknown> },
  signal?: AbortSignal,
): Promise<{ operation: RecoveryOperationView; replayed: boolean }> {
  if (!UUID_SHAPE.test(operationId)) return Promise.reject(new ApiError('恢复发现 ID 无效', 400));
  return postJson(`/api/recovery/operations/${operationId}/dismiss`, 'POST', {
    expectedRevision: input.expectedRevision,
    ...(input.detail === undefined ? {} : { detail: input.detail }), actor: 'web',
  }, value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid recovery answer');
    const row = value as Record<string, unknown>;
    if (typeof row.replayed !== 'boolean') throw new Error('Invalid recovery answer');
    return { operation: decodeRecoveryOperation(row.operation), replayed: row.replayed };
  }, signal);
}

/**
 * The controlled exit for a run parked with zero open findings (the disposition-deadlock's answer): the page
 * names the parked status it saw — anything else comes back 409 and the page refreshes, never a blind write.
 * A run the resume leaves fully settled answers `succeeded` with no advance enqueued.
 */
export async function resumeRecoveredRun(
  runId: string, input: { expectedStatus: 'needs_attention' }, signal?: AbortSignal,
): Promise<{ runId: string; status: string; applied: string[] }> {
  if (!UUID_SHAPE.test(runId)) return Promise.reject(new ApiError('运行 ID 无效', 400));
  return postJson(`/api/recovery/runs/${runId}/resume`, 'POST', {
    expectedStatus: input.expectedStatus, actor: 'web',
  }, value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid recovery answer');
    const row = value as Record<string, unknown>;
    if (typeof row.run_id !== 'string' || typeof row.status !== 'string' ||
        !Array.isArray(row.applied) || !row.applied.every(item => typeof item === 'string')) {
      throw new Error('Invalid recovery answer');
    }
    return { runId: row.run_id, status: row.status, applied: row.applied as string[] };
  }, signal);
}

/* -------------------------- WB-020 code evidence --------------------------- */

/**
 * The read-only code evidence of WB-020: per work item the worktree's real Git facts and the ticket's PR
 * facts. The contract is strict like every other one — an answer that does not prove its shape is refused
 * before anything renders, and a PR answer that says "unknown" is never turned into "no PR" here.
 */

export type EvidenceDeliveryStatus =
  | 'unprepared' | 'unavailable' | 'uncommitted' | 'committed' | 'pushed' | 'pr_opened' | 'pr_merged';
export type EvidencePrChannel = 'linked' | 'none' | 'unknown';
export type EvidenceWorkspaceState = 'preparing' | 'ready' | 'in_use' | 'needs_attention' | 'removed';

export const EVIDENCE_DELIVERY_STATUSES: readonly EvidenceDeliveryStatus[] =
  ['unprepared', 'unavailable', 'uncommitted', 'committed', 'pushed', 'pr_opened', 'pr_merged'];
export const EVIDENCE_PR_CHANNELS: readonly EvidencePrChannel[] = ['linked', 'none', 'unknown'];
export const EVIDENCE_WORKSPACE_STATES: readonly EvidenceWorkspaceState[] =
  ['preparing', 'ready', 'in_use', 'needs_attention', 'removed'];
export const EVIDENCE_INCONSISTENCY_KINDS: readonly string[] = ['head_mismatch', 'base_rebased'];

export interface EvidenceInconsistencyView {
  kind: 'head_mismatch' | 'base_rebased';
  recorded_head_sha: string | null;
  actual_head_sha: string | null;
  base_sha: string | null;
}
export interface EvidenceFileChangeView {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}
export interface EvidenceCommitView {
  sha: string;
  short_sha: string;
  subject: string;
  author_name: string;
  committed_at: string;
}
export interface EvidenceDiffSummaryView {
  files_changed: number;
  insertions: number;
  deletions: number;
  fresh_at: string;
}
export interface GitWorktreeEvidenceView {
  worktree_path: string;
  branch: string | null;
  base_sha: string | null;
  actual_head_sha: string | null;
  dirty: boolean;
  upstream_branch: string | null;
  upstream_tip_sha: string | null;
  base_in_history: boolean | null;
  remote_url: string | null;
  diff: EvidenceDiffSummaryView | null;
  file_changes: EvidenceFileChangeView[];
  commits: EvidenceCommitView[];
  fresh_at: Record<string, string>;
  collected_at: string;
}
export interface EvidencePrView {
  channel: EvidencePrChannel;
  pr_number: number | null;
  pr_url: string | null;
  merged_sha: string | null;
  merged: boolean;
  item_status: string | null;
  checks: string | null;
  reason: string | null;
  fresh_at: string | null;
}
export interface EvidenceRunView {
  run_id: string;
  status: string;
  created_at: string;
  events_path: string;
}
export interface EvidenceWorkItemRowView {
  work_item_id: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  title: string;
  workspace_id: string | null;
  workspace_state: EvidenceWorkspaceState | null;
  delivery_status: EvidenceDeliveryStatus;
  ci_failed: boolean;
  recorded_head_sha: string | null;
  inconsistencies: EvidenceInconsistencyView[];
  evidence: GitWorktreeEvidenceView | null;
  evidence_error: string | null;
  pr: EvidencePrView;
  runs: EvidenceRunView[];
}
export interface EvidenceAnswerView {
  collected_at: string;
  work_item: EvidenceWorkItemRowView | null;
  work_items: EvidenceWorkItemRowView[];
}

const SHA40 = /^[0-9a-f]{40}$/i;
const evidenceMalformed = (): ApiError => new ApiError('API 返回的数据结构不正确');

function decodeFreshAt(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw evidenceMalformed();
  const stamps: Record<string, string> = {};
  for (const [key, stamp] of Object.entries(value)) {
    if (typeof stamp !== 'string' || !stamp.trim()) throw evidenceMalformed();
    stamps[key] = stamp;
  }
  return stamps;
}

function decodeEvidenceDiff(value: unknown): EvidenceDiffSummaryView | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw evidenceMalformed();
  const row = value as Record<string, unknown>;
  for (const field of ['files_changed', 'insertions', 'deletions'] as const) {
    if (!Number.isSafeInteger(row[field]) || (row[field] as number) < 0) throw evidenceMalformed();
  }
  if (typeof row.fresh_at !== 'string' || !row.fresh_at.trim()) throw evidenceMalformed();
  return {
    files_changed: row.files_changed as number, insertions: row.insertions as number,
    deletions: row.deletions as number, fresh_at: row.fresh_at,
  };
}

function decodeEvidencePr(value: unknown): EvidencePrView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw evidenceMalformed();
  const row = value as Record<string, unknown>;
  if (!EVIDENCE_PR_CHANNELS.includes(row.channel as EvidencePrChannel)) throw evidenceMalformed();
  if (!(row.pr_number === null || (Number.isSafeInteger(row.pr_number) && (row.pr_number as number) >= 1)) ||
      !(row.pr_url === null || (typeof row.pr_url === 'string' && row.pr_url.trim())) ||
      !(row.merged_sha === null || (typeof row.merged_sha === 'string' && row.merged_sha.trim())) ||
      typeof row.merged !== 'boolean' ||
      !(row.item_status === null || (typeof row.item_status === 'string' && row.item_status.trim())) ||
      !(row.checks === null || (typeof row.checks === 'string' && row.checks.trim())) ||
      !(row.reason === null || (typeof row.reason === 'string' && row.reason.trim())) ||
      !(row.fresh_at === null || (typeof row.fresh_at === 'string' && row.fresh_at.trim()))) {
    throw evidenceMalformed();
  }
  return {
    channel: row.channel as EvidencePrChannel, pr_number: row.pr_number as number | null,
    pr_url: row.pr_url as string | null, merged_sha: row.merged_sha as string | null,
    merged: row.merged as boolean, item_status: row.item_status as string | null,
    checks: row.checks as string | null, reason: row.reason as string | null,
    fresh_at: row.fresh_at as string | null,
  };
}

function decodeEvidenceRow(value: unknown): EvidenceWorkItemRowView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw evidenceMalformed();
  const row = value as Record<string, unknown>;
  for (const field of ['work_item_id', 'project_id'] as const) {
    if (typeof row[field] !== 'string' || !UUID_SHAPE.test(row[field] as string)) throw evidenceMalformed();
  }
  for (const field of ['project_slug', 'project_name', 'title'] as const) {
    if (typeof row[field] !== 'string') throw evidenceMalformed();
  }
  if (!(row.workspace_id === null || (typeof row.workspace_id === 'string' && UUID_SHAPE.test(row.workspace_id)))) {
    throw evidenceMalformed();
  }
  if (!(row.workspace_state === null ||
      EVIDENCE_WORKSPACE_STATES.includes(row.workspace_state as EvidenceWorkspaceState))) {
    throw evidenceMalformed();
  }
  if (!EVIDENCE_DELIVERY_STATUSES.includes(row.delivery_status as EvidenceDeliveryStatus)) {
    throw evidenceMalformed();
  }
  if (typeof row.ci_failed !== 'boolean') throw evidenceMalformed();
  if (!(row.recorded_head_sha === null ||
      (typeof row.recorded_head_sha === 'string' && SHA40.test(row.recorded_head_sha)))) {
    throw evidenceMalformed();
  }
  if (!Array.isArray(row.inconsistencies)) throw evidenceMalformed();
  const inconsistencies = row.inconsistencies.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw evidenceMalformed();
    const item = entry as Record<string, unknown>;
    if (!EVIDENCE_INCONSISTENCY_KINDS.includes(item.kind as string) ||
        !(item.recorded_head_sha === null ||
          (typeof item.recorded_head_sha === 'string' && SHA40.test(item.recorded_head_sha))) ||
        !(item.actual_head_sha === null ||
          (typeof item.actual_head_sha === 'string' && SHA40.test(item.actual_head_sha))) ||
        !(item.base_sha === null || (typeof item.base_sha === 'string' && SHA40.test(item.base_sha)))) {
      throw evidenceMalformed();
    }
    return {
      kind: item.kind as EvidenceInconsistencyView['kind'],
      recorded_head_sha: item.recorded_head_sha as string | null,
      actual_head_sha: item.actual_head_sha as string | null,
      base_sha: item.base_sha as string | null,
    };
  });
  let evidence: GitWorktreeEvidenceView | null = null;
  if (row.evidence !== null) {
    const raw = row.evidence;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw evidenceMalformed();
    const item = raw as Record<string, unknown>;
    if (typeof item.worktree_path !== 'string' || !item.worktree_path.startsWith('/') ||
        !(item.branch === null || (typeof item.branch === 'string' && item.branch.trim())) ||
        !(item.base_sha === null || (typeof item.base_sha === 'string' && SHA40.test(item.base_sha))) ||
        !(item.actual_head_sha === null ||
          (typeof item.actual_head_sha === 'string' && SHA40.test(item.actual_head_sha))) ||
        typeof item.dirty !== 'boolean' ||
        !(item.upstream_branch === null ||
          (typeof item.upstream_branch === 'string' && item.upstream_branch.trim())) ||
        !(item.upstream_tip_sha === null ||
          (typeof item.upstream_tip_sha === 'string' && SHA40.test(item.upstream_tip_sha))) ||
        !(item.base_in_history === null || typeof item.base_in_history === 'boolean') ||
        !(item.remote_url === null || (typeof item.remote_url === 'string' && item.remote_url.trim())) ||
        typeof item.collected_at !== 'string' || !item.collected_at.trim()) {
      throw evidenceMalformed();
    }
    if (!Array.isArray(item.file_changes)) throw evidenceMalformed();
    const fileChanges = item.file_changes.map((change: unknown) => {
      if (!change || typeof change !== 'object' || Array.isArray(change)) throw evidenceMalformed();
      const changeRow = change as Record<string, unknown>;
      if (typeof changeRow.path !== 'string' || !changeRow.path ||
          !Number.isSafeInteger(changeRow.added) || (changeRow.added as number) < 0 ||
          !Number.isSafeInteger(changeRow.deleted) || (changeRow.deleted as number) < 0 ||
          typeof changeRow.binary !== 'boolean') {
        throw evidenceMalformed();
      }
      return {
        path: changeRow.path, added: changeRow.added as number,
        deleted: changeRow.deleted as number, binary: changeRow.binary as boolean,
      };
    });
    if (!Array.isArray(item.commits)) throw evidenceMalformed();
    const commits = item.commits.map((commit: unknown) => {
      if (!commit || typeof commit !== 'object' || Array.isArray(commit)) throw evidenceMalformed();
      const commitRow = commit as Record<string, unknown>;
      if (typeof commitRow.sha !== 'string' || !SHA40.test(commitRow.sha) ||
          typeof commitRow.short_sha !== 'string' || typeof commitRow.subject !== 'string' ||
          typeof commitRow.author_name !== 'string' ||
          typeof commitRow.committed_at !== 'string' || !commitRow.committed_at.trim()) {
        throw evidenceMalformed();
      }
      return commitRow as unknown as EvidenceCommitView;
    });
    evidence = {
      worktree_path: item.worktree_path, branch: item.branch as string | null,
      base_sha: item.base_sha as string | null, actual_head_sha: item.actual_head_sha as string | null,
      dirty: item.dirty as boolean, upstream_branch: item.upstream_branch as string | null,
      upstream_tip_sha: item.upstream_tip_sha as string | null,
      base_in_history: item.base_in_history as boolean | null,
      remote_url: item.remote_url as string | null,
      diff: decodeEvidenceDiff(item.diff), file_changes: fileChanges, commits,
      fresh_at: decodeFreshAt(item.fresh_at), collected_at: item.collected_at,
    };
  }
  if (!Array.isArray(row.runs)) throw evidenceMalformed();
  const runs = row.runs.map((run: unknown) => {
    if (!run || typeof run !== 'object' || Array.isArray(run)) throw evidenceMalformed();
    const runRow = run as Record<string, unknown>;
    if (typeof runRow.run_id !== 'string' || !UUID_SHAPE.test(runRow.run_id) ||
        typeof runRow.status !== 'string' || !runRow.status ||
        typeof runRow.created_at !== 'string' || !runRow.created_at.trim() ||
        typeof runRow.events_path !== 'string' || !runRow.events_path.startsWith('/api/runs/')) {
      throw evidenceMalformed();
    }
    return runRow as unknown as EvidenceRunView;
  });
  if (!(row.evidence_error === null ||
      (typeof row.evidence_error === 'string' && row.evidence_error.trim()))) {
    throw evidenceMalformed();
  }
  return {
    work_item_id: row.work_item_id as string, project_id: row.project_id as string,
    project_slug: row.project_slug as string, project_name: row.project_name as string,
    title: row.title as string, workspace_id: row.workspace_id as string | null,
    workspace_state: row.workspace_state as EvidenceWorkspaceState | null,
    delivery_status: row.delivery_status as EvidenceDeliveryStatus,
    ci_failed: row.ci_failed as boolean, recorded_head_sha: row.recorded_head_sha as string | null,
    inconsistencies, evidence,
    evidence_error: row.evidence_error as string | null,
    pr: decodeEvidencePr(row.pr), runs,
  };
}

export function decodeEvidenceAnswer(value: unknown): EvidenceAnswerView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw evidenceMalformed();
  const row = value as Record<string, unknown>;
  if (typeof row.collected_at !== 'string' || !row.collected_at.trim()) throw evidenceMalformed();
  if (row.work_item !== undefined) {
    return { collected_at: row.collected_at, work_item: decodeEvidenceRow(row.work_item), work_items: [] };
  }
  if (!Array.isArray(row.work_items)) throw evidenceMalformed();
  const ids = new Set<string>();
  const rows = row.work_items.map((item: unknown) => {
    const decoded = decodeEvidenceRow(item);
    if (ids.has(decoded.work_item_id)) throw evidenceMalformed();
    ids.add(decoded.work_item_id);
    return decoded;
  });
  return { collected_at: row.collected_at, work_item: null, work_items: rows };
}

/** One work item's evidence. A malformed identifier never leaves the page. */
export async function getWorkItemEvidence(workItemId: string, signal?: AbortSignal): Promise<EvidenceAnswerView> {
  if (!UUID_SHAPE.test(workItemId)) throw new ApiError('工作项 ID 无效', 400);
  return requestJson(`/api/evidence/work-items/${workItemId}`, decodeEvidenceAnswer, signal);
}

/** A requirement's evidence across its work items, optionally narrowed to one project. */
export async function getRequirementEvidence(
  requirementId: string, options: { projectId?: string } = {}, signal?: AbortSignal,
): Promise<EvidenceAnswerView> {
  if (!UUID_SHAPE.test(requirementId)) throw new ApiError('需求 ID 无效', 400);
  let path = `/api/evidence/requirements/${requirementId}`;
  if (options.projectId !== undefined) {
    if (!UUID_SHAPE.test(options.projectId)) throw new ApiError('项目 ID 无效', 400);
    path += `?projectId=${options.projectId}`;
  }
  return requestJson(path, decodeEvidenceAnswer, signal);
}

/* ----------------------- WB-023 integration test runs ---------------------- */

/** The run states of the integration test runner, in the panel's own words (tag mapping lives in the panel). */
export type IntegrationRunStatus = 'running' | 'succeeded' | 'failed' | 'error';
export type IntegrationCaseStatus = 'passed' | 'failed' | 'skipped';

/** One declared case of the frozen suite snapshot; the title renders the per-case table. */
export interface IntegrationSuiteCaseView {
  id: string;
  title: string;
  service: string;
  timeoutMs: number;
}

export interface IntegrationRunView {
  id: string;
  suite_id: string;
  suite_version: number;
  suite: { cases: IntegrationSuiteCaseView[]; [field: string]: unknown };
  suite_sha256: string;
  code_commit_sha: string;
  contract_sha256: string | null;
  transport: string;
  services: Record<string, unknown>;
  status: IntegrationRunStatus;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  started_at: string;
  finished_at: string | null;
  report_dir: string | null;
  report_json_sha256: string | null;
  report_junit_sha256: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface IntegrationCaseView {
  run_id: string;
  case_id: string;
  service: string;
  status: IntegrationCaseStatus;
  error: string | null;
  detail: Record<string, unknown> | null;
  duration_ms: number | null;
  started_at: string | null;
}

export interface IntegrationRunDetail {
  run: IntegrationRunView;
  cases: IntegrationCaseView[];
}

export const INTEGRATION_RUN_STATUSES: readonly IntegrationRunStatus[] =
  ['running', 'succeeded', 'failed', 'error'];
export const INTEGRATION_CASE_STATUSES: readonly IntegrationCaseStatus[] = ['passed', 'failed', 'skipped'];
export const INJECTION_MODES_VIEW: readonly string[] = ['none', 'strip-environment', 'corrupt-schema'];

const SHA64_SHAPE = /^[0-9a-f]{64}$/;
const SHA40_SHAPE = /^[0-9a-f]{40}$/;
const integrationMalformed = (): ApiError => new ApiError('API 返回的数据结构不正确');

function decodeSuiteCase(value: unknown): IntegrationSuiteCaseView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw integrationMalformed();
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id.trim() || typeof row.title !== 'string' ||
      typeof row.service !== 'string' || !row.service.trim() ||
      !Number.isSafeInteger(row.timeoutMs) || (row.timeoutMs as number) <= 0) {
    throw integrationMalformed();
  }
  return { id: row.id, title: row.title, service: row.service, timeoutMs: row.timeoutMs as number };
}

function decodeIntegrationRun(value: unknown): IntegrationRunView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw integrationMalformed();
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !UUID_SHAPE.test(row.id) ||
      typeof row.suite_id !== 'string' || !row.suite_id.trim() ||
      !Number.isSafeInteger(row.suite_version) || (row.suite_version as number) < 1 ||
      !INTEGRATION_RUN_STATUSES.includes(row.status as IntegrationRunStatus) ||
      typeof row.suite_sha256 !== 'string' || !SHA64_SHAPE.test(row.suite_sha256) ||
      typeof row.code_commit_sha !== 'string' || !SHA40_SHAPE.test(row.code_commit_sha) ||
      !(row.contract_sha256 === null ||
        (typeof row.contract_sha256 === 'string' && SHA64_SHAPE.test(row.contract_sha256))) ||
      (row.transport !== 'in-process' && row.transport !== 'compose') ||
      !row.services || typeof row.services !== 'object' || Array.isArray(row.services) ||
      typeof row.started_at !== 'string' || !row.started_at.trim() ||
      typeof row.created_at !== 'string' || !row.created_at.trim() ||
      typeof row.updated_at !== 'string' || !row.updated_at.trim() ||
      !(row.finished_at === null || (typeof row.finished_at === 'string' && row.finished_at.trim())) ||
      !(row.error === null || (typeof row.error === 'string' && row.error.trim())) ||
      !(row.report_dir === null || (typeof row.report_dir === 'string' && row.report_dir.startsWith('/'))) ||
      !(row.report_json_sha256 === null ||
        (typeof row.report_json_sha256 === 'string' && SHA64_SHAPE.test(row.report_json_sha256))) ||
      !(row.report_junit_sha256 === null ||
        (typeof row.report_junit_sha256 === 'string' && SHA64_SHAPE.test(row.report_junit_sha256)))) {
    throw integrationMalformed();
  }
  for (const counter of ['total', 'passed', 'failed', 'skipped'] as const) {
    if (!Number.isSafeInteger(row[counter]) || (row[counter] as number) < 0) throw integrationMalformed();
  }
  const suite = row.suite;
  if (!suite || typeof suite !== 'object' || Array.isArray(suite) || !Array.isArray((suite as {
    cases?: unknown;
  }).cases)) {
    throw integrationMalformed();
  }
  return {
    id: row.id, suite_id: row.suite_id, suite_version: row.suite_version as number,
    suite: { ...(suite as Record<string, unknown>), cases: ((suite as { cases: unknown[] }).cases)
      .map(decodeSuiteCase) },
    suite_sha256: row.suite_sha256, code_commit_sha: row.code_commit_sha,
    contract_sha256: row.contract_sha256 as string | null,
    transport: row.transport, services: row.services as Record<string, unknown>,
    status: row.status as IntegrationRunStatus,
    total: row.total as number, passed: row.passed as number, failed: row.failed as number,
    skipped: row.skipped as number,
    started_at: row.started_at, finished_at: row.finished_at as string | null,
    report_dir: row.report_dir as string | null,
    report_json_sha256: row.report_json_sha256 as string | null,
    report_junit_sha256: row.report_junit_sha256 as string | null,
    error: row.error as string | null, created_at: row.created_at, updated_at: row.updated_at,
  };
}

/** The run list contract is strict like every other one: the newest run first, ids unique. */
export function decodeIntegrationRunList(value: unknown): IntegrationRunView[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw integrationMalformed();
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.runs)) throw integrationMalformed();
  const ids = new Set<string>();
  return data.runs.map((item: unknown) => {
    const run = decodeIntegrationRun(item);
    if (ids.has(run.id)) throw integrationMalformed();
    ids.add(run.id);
    return run;
  });
}

function decodeIntegrationCase(value: unknown, runId: string, seen: Set<string>): IntegrationCaseView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw integrationMalformed();
  const row = value as Record<string, unknown>;
  if (typeof row.run_id !== 'string' || row.run_id !== runId ||
      typeof row.case_id !== 'string' || !row.case_id.trim() || seen.has(row.case_id) ||
      typeof row.service !== 'string' || !row.service.trim() ||
      !INTEGRATION_CASE_STATUSES.includes(row.status as IntegrationCaseStatus) ||
      !(row.error === null || (typeof row.error === 'string' && row.error.trim())) ||
      !(row.detail === null || (row.detail !== undefined && typeof row.detail === 'object' &&
        !Array.isArray(row.detail))) ||
      !(row.duration_ms === null || (Number.isSafeInteger(row.duration_ms) && (row.duration_ms as number) >= 0)) ||
      !(row.started_at === null || (typeof row.started_at === 'string' && row.started_at.trim()))) {
    throw integrationMalformed();
  }
  if (row.status === 'failed' && row.error === null) throw integrationMalformed();
  seen.add(row.case_id);
  return {
    run_id: row.run_id, case_id: row.case_id, service: row.service,
    status: row.status as IntegrationCaseStatus, error: row.error as string | null,
    detail: (row.detail ?? null) as Record<string, unknown> | null,
    duration_ms: row.duration_ms as number | null, started_at: row.started_at as string | null,
  };
}

/** The run detail contract: the run and its case rows, the cases each belonging to the run, once each. */
export function decodeIntegrationRunDetail(value: unknown): IntegrationRunDetail {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw integrationMalformed();
  const row = value as Record<string, unknown>;
  const run = decodeIntegrationRun(row.run);
  if (!Array.isArray(row.cases)) throw integrationMalformed();
  const seen = new Set<string>();
  return { run, cases: row.cases.map((item: unknown) => decodeIntegrationCase(item, run.id, seen)) };
}

/** The runs of every suite, newest first. */
export function getIntegrationTestRuns(signal?: AbortSignal): Promise<IntegrationRunView[]> {
  return requestJson('/api/test-runs', decodeIntegrationRunList, signal);
}

/** One run with its per-case rows. A malformed identifier never leaves the page. */
export async function getIntegrationTestRun(id: string, signal?: AbortSignal): Promise<IntegrationRunDetail> {
  if (!UUID_SHAPE.test(id)) throw new ApiError('运行 ID 无效', 400);
  try {
    return await requestJson(`/api/test-runs/${id}`, decodeIntegrationRunDetail, signal);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) throw new ApiError('这个运行不存在', 404);
    throw error;
  }
}

/** Starts a suite run. A 409 means another run of the same suite is still going. */
export async function startIntegrationTestRun(
  input: { suiteId?: string; injection?: string } = {}, signal?: AbortSignal,
): Promise<IntegrationRunView> {
  if (input.suiteId !== undefined && (typeof input.suiteId !== 'string' || !input.suiteId.trim())) {
    throw new ApiError('套件标识无效', 400);
  }
  if (input.injection !== undefined && !INJECTION_MODES_VIEW.includes(input.injection)) {
    throw new ApiError('注入模式无效', 400);
  }
  let response: Response;
  try {
    response = await fetch('/api/test-runs', {
      method: 'POST', signal, cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(input.suiteId === undefined ? {} : { suiteId: input.suiteId }),
        ...(input.injection === undefined || input.injection === 'none' ? {} : { injection: input.injection }),
      }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (response.status === 409) throw new ApiError('已有执行中的套件运行', 409);
  if (response.status === 400) throw new ApiError('套件或注入模式无效', 400);
  if (!response.ok) throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
  try { return decodeIntegrationRun(await response.json()); }
  catch (error) {
    if (error instanceof ApiError) throw error;
    throw integrationMalformed();
  }
}

/** A report URL for an anchor download. The id is validated here, never interpolated blind. */
export function integrationReportUrl(id: string, file: 'junit.xml' | 'report.json'): string {
  if (!UUID_SHAPE.test(id)) throw new ApiError('运行 ID 无效', 400);
  return `/api/test-runs/${id}/report/${file}`;
}

/**
 * The twelve-cell micro bar: one cell per suite case in suite order — passed, failed and skipped cells first
 * (they have happened), then the not-yet-executed remainder while the run is still going.
 */
export function integrationSegments(run: IntegrationRunView): Array<'passed' | 'failed' | 'skipped' | 'pending'> {
  const segments: Array<'passed' | 'failed' | 'skipped' | 'pending'> = [];
  for (let i = 0; i < run.passed; i += 1) segments.push('passed');
  for (let i = 0; i < run.failed; i += 1) segments.push('failed');
  for (let i = 0; i < run.skipped; i += 1) segments.push('skipped');
  const total = Math.max(run.suite.cases.length, run.total);
  while (segments.length < total) segments.push('pending');
  return segments.slice(0, Math.max(total, segments.length));
}

/** The most recent failed (or errored) run id — the detail row the panel opens by default. */
export function pickDefaultExpanded(runs: IntegrationRunView[]): string | null {
  return runs.find(run => run.status === 'failed' || run.status === 'error')?.id ?? null;
}

/* --------------------- WB-024 requirement-level acceptance ------------------ */

/** The verdict of one hard invariant; INV-5 rides along with gating=false (report-only, never a gate). */
export interface AcceptanceInvariantView {
  id: string;
  name: string;
  pass: boolean;
  gating: boolean;
  reason: string | null;
}

export type AcceptanceCaseStatus = 'passed' | 'failed' | 'skipped';

export interface AcceptanceCaseRowView {
  run_id: string;
  suite_id: string;
  case_id: string;
  service: string;
  status: AcceptanceCaseStatus;
  error: string | null;
  duration_ms: number | null;
}

export interface AcceptanceProjectBlockView {
  project_id: string;
  project_slug: string;
  project_name: string;
  delivery_status: EvidenceDeliveryStatus;
  ci_failed: boolean;
  inconsistencies: EvidenceInconsistencyView[];
  work_items: EvidenceWorkItemRowView[];
  test_cases: AcceptanceCaseRowView[];
}

/** The versioned aggregate report — the same JSON the decision freezes into the immutable snapshot. */
export interface AcceptanceReportView {
  kind: 'requirement_acceptance_report';
  requirement_id: string;
  requirement_key: string;
  title: string;
  requirement_version_id: string;
  version: number;
  version_sha256: string;
  collected_at: string;
  head_sha256: string | null;
  acceptance_coverage: { total: number; covered: number; uncovered: string[] };
  subtasks: Array<{ id: string; project_slug: string; project_name: string; title: string; status: string }>;
  projects: AcceptanceProjectBlockView[];
  suites: Array<{ suite_id: string; run_id: string | null; status: string | null;
    code_commit_sha: string | null; started_at: string | null }>;
  approvals: Array<{ id: string; run_id: string; decision: string; actor: string; created_at: string }>;
  environments: Array<{ suite_id: string; environment_id: string | null; services: Record<string, unknown> }>;
  invariants: AcceptanceInvariantView[];
}

export interface AcceptancePreviewView {
  collected_at: string;
  report: AcceptanceReportView;
  report_sha256: string;
  facts_sha256: string;
}

export type AcceptanceDecisionState = 'accepted' | 'rejected';

export interface AcceptanceRecordView {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  version: number;
  version_sha256: string;
  decision: AcceptanceDecisionState;
  reason: string | null;
  report_id: string;
  actor: string;
  revision: number;
  created_at: string;
}

export interface AcceptanceReportMetaView {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  version: number;
  version_sha256: string;
  report_sha256: string;
  actor: string;
  created_at: string;
}

export interface AcceptanceEventView {
  id: string;
  record_id: string;
  actor: string;
  action: 'accepted' | 'rejected' | 'rework_requested' | 'rework_linked';
  detail: Record<string, unknown>;
  created_at: string;
}

export interface AcceptanceOverviewView {
  records: AcceptanceRecordView[];
  reports: AcceptanceReportMetaView[];
  events: AcceptanceEventView[];
}

export interface AcceptanceStoredReportView extends AcceptanceReportMetaView {
  report: AcceptanceReportView;
  invariants: AcceptanceInvariantView[];
}

export interface AcceptanceDecisionAnswerView {
  record: AcceptanceRecordView;
  report: AcceptanceStoredReportView;
  event: AcceptanceEventView;
}

const ACCEPTANCE_DECISIONS_VIEW: readonly AcceptanceDecisionState[] = ['accepted', 'rejected'];
const ACCEPTANCE_EVENT_ACTIONS_VIEW: readonly AcceptanceEventView['action'][] =
  ['accepted', 'rejected', 'rework_requested', 'rework_linked'];
const CASE_STATUSES_VIEW: readonly AcceptanceCaseStatus[] = ['passed', 'failed', 'skipped'];
const acceptanceMalformed = (): ApiError => new ApiError('API 返回的数据结构不正确');

function decodeAcceptanceInvariant(value: unknown): AcceptanceInvariantView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw acceptanceMalformed();
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id.trim() ||
      typeof row.name !== 'string' || !row.name.trim() ||
      typeof row.pass !== 'boolean' || typeof row.gating !== 'boolean' ||
      !(row.reason === null || (typeof row.reason === 'string' && row.reason.trim()))) {
    throw acceptanceMalformed();
  }
  return {
    id: row.id, name: row.name, pass: row.pass, gating: row.gating,
    reason: row.reason as string | null,
  };
}

function decodeAcceptanceCase(value: unknown): AcceptanceCaseRowView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw acceptanceMalformed();
  const row = value as Record<string, unknown>;
  if (typeof row.run_id !== 'string' || !UUID_SHAPE.test(row.run_id) ||
      typeof row.suite_id !== 'string' || !row.suite_id.trim() ||
      typeof row.case_id !== 'string' || !row.case_id.trim() ||
      typeof row.service !== 'string' || !row.service.trim() ||
      !CASE_STATUSES_VIEW.includes(row.status as AcceptanceCaseStatus) ||
      !(row.error === null || (typeof row.error === 'string' && row.error.trim())) ||
      !(row.duration_ms === null || (Number.isSafeInteger(row.duration_ms) && (row.duration_ms as number) >= 0))) {
    throw acceptanceMalformed();
  }
  return {
    run_id: row.run_id, suite_id: row.suite_id, case_id: row.case_id, service: row.service,
    status: row.status as AcceptanceCaseStatus, error: row.error as string | null,
    duration_ms: row.duration_ms as number | null,
  };
}

function decodeAcceptanceReport(value: unknown): AcceptanceReportView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw acceptanceMalformed();
  const row = value as Record<string, unknown>;
  if (row.kind !== 'requirement_acceptance_report' ||
      typeof row.requirement_id !== 'string' || !UUID_SHAPE.test(row.requirement_id) ||
      typeof row.requirement_key !== 'string' || !row.requirement_key.trim() ||
      typeof row.title !== 'string' || !row.title.trim() ||
      typeof row.requirement_version_id !== 'string' || !UUID_SHAPE.test(row.requirement_version_id) ||
      !Number.isSafeInteger(row.version) || (row.version as number) < 1 ||
      typeof row.version_sha256 !== 'string' || !SHA64_SHAPE.test(row.version_sha256) ||
      typeof row.collected_at !== 'string' || !row.collected_at.trim() ||
      !(row.head_sha256 === null || (typeof row.head_sha256 === 'string' && SHA40.test(row.head_sha256))) ||
      !row.acceptance_coverage || typeof row.acceptance_coverage !== 'object' ||
      !Array.isArray(row.subtasks) || !Array.isArray(row.projects) ||
      !Array.isArray(row.suites) || !Array.isArray(row.approvals) ||
      !Array.isArray(row.environments) || !Array.isArray(row.invariants)) {
    throw acceptanceMalformed();
  }
  const coverage = row.acceptance_coverage as Record<string, unknown>;
  if (!Number.isSafeInteger(coverage.total) || (coverage.total as number) < 0 ||
      !Number.isSafeInteger(coverage.covered) || (coverage.covered as number) < 0 ||
      !Array.isArray(coverage.uncovered)) {
    throw acceptanceMalformed();
  }
  const projects = row.projects.map((project: unknown) => {
    if (!project || typeof project !== 'object' || Array.isArray(project)) throw acceptanceMalformed();
    const block = project as Record<string, unknown>;
    if (typeof block.project_id !== 'string' || !UUID_SHAPE.test(block.project_id) ||
        typeof block.project_slug !== 'string' || !block.project_slug.trim() ||
        typeof block.project_name !== 'string' || !block.project_name.trim() ||
        typeof block.delivery_status !== 'string' || !block.delivery_status.trim() ||
        typeof block.ci_failed !== 'boolean' ||
        !Array.isArray(block.inconsistencies) || !Array.isArray(block.work_items) ||
        !Array.isArray(block.test_cases)) {
      throw acceptanceMalformed();
    }
    return {
      project_id: block.project_id, project_slug: block.project_slug, project_name: block.project_name,
      delivery_status: block.delivery_status as EvidenceDeliveryStatus, ci_failed: block.ci_failed,
      inconsistencies: (block.inconsistencies as unknown[]).map(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw acceptanceMalformed();
        const mark = entry as Record<string, unknown>;
        if (mark.kind !== 'head_mismatch' && mark.kind !== 'base_rebased') throw acceptanceMalformed();
        return {
          kind: mark.kind as EvidenceInconsistencyView['kind'],
          recorded_head_sha: (mark.recorded_head_sha ?? null) as string | null,
          actual_head_sha: (mark.actual_head_sha ?? null) as string | null,
          base_sha: (mark.base_sha ?? null) as string | null,
        };
      }),
      // The per-work-item evidence rows are exactly the read-only evidence contract of WB-020.
      work_items: (block.work_items as unknown[]).map(item => decodeEvidenceRow(item)),
      test_cases: (block.test_cases as unknown[]).map(entry => decodeAcceptanceCase(entry)),
    };
  });
  return {
    kind: 'requirement_acceptance_report',
    requirement_id: row.requirement_id,
    requirement_key: row.requirement_key,
    title: row.title,
    requirement_version_id: row.requirement_version_id,
    version: row.version as number,
    version_sha256: row.version_sha256,
    collected_at: row.collected_at,
    head_sha256: row.head_sha256 as string | null,
    acceptance_coverage: {
      total: coverage.total as number, covered: coverage.covered as number,
      uncovered: (coverage.uncovered as unknown[]).map(id => {
        if (typeof id !== 'string' || !id.trim()) throw acceptanceMalformed();
        return id;
      }),
    },
    subtasks: (row.subtasks as unknown[]).map(subtask => {
      if (!subtask || typeof subtask !== 'object' || Array.isArray(subtask)) throw acceptanceMalformed();
      const entry = subtask as Record<string, unknown>;
      if (typeof entry.id !== 'string' || !entry.id.trim() ||
          typeof entry.project_slug !== 'string' || typeof entry.project_name !== 'string' ||
          typeof entry.title !== 'string' || !entry.title.trim() ||
          typeof entry.status !== 'string' || !entry.status.trim()) {
        throw acceptanceMalformed();
      }
      return {
        id: entry.id, project_slug: entry.project_slug,
        project_name: entry.project_name, title: entry.title, status: entry.status,
      };
    }),
    projects,
    suites: (row.suites as unknown[]).map(suite => {
      if (!suite || typeof suite !== 'object' || Array.isArray(suite)) throw acceptanceMalformed();
      const entry = suite as Record<string, unknown>;
      if (typeof entry.suite_id !== 'string' || !entry.suite_id.trim() ||
          !(entry.run_id === null || (typeof entry.run_id === 'string' && UUID_SHAPE.test(entry.run_id))) ||
          !(entry.status === null || (typeof entry.status === 'string' && entry.status.trim())) ||
          !(entry.code_commit_sha === null ||
            (typeof entry.code_commit_sha === 'string' && SHA40.test(entry.code_commit_sha))) ||
          !(entry.started_at === null || (typeof entry.started_at === 'string' && entry.started_at.trim()))) {
        throw acceptanceMalformed();
      }
      return {
        suite_id: entry.suite_id, run_id: entry.run_id as string | null,
        status: entry.status as string | null, code_commit_sha: entry.code_commit_sha as string | null,
        started_at: entry.started_at as string | null,
      };
    }),
    approvals: (row.approvals as unknown[]).map(approval => {
      if (!approval || typeof approval !== 'object' || Array.isArray(approval)) throw acceptanceMalformed();
      const entry = approval as Record<string, unknown>;
      if (typeof entry.id !== 'string' || !UUID_SHAPE.test(entry.id) ||
          typeof entry.run_id !== 'string' || !UUID_SHAPE.test(entry.run_id) ||
          typeof entry.decision !== 'string' || !entry.decision.trim() ||
          typeof entry.actor !== 'string' || !entry.actor.trim() ||
          typeof entry.created_at !== 'string' || !entry.created_at.trim()) {
        throw acceptanceMalformed();
      }
      return {
        id: entry.id, run_id: entry.run_id, decision: entry.decision,
        actor: entry.actor, created_at: entry.created_at,
      };
    }),
    environments: (row.environments as unknown[]).map(environment => {
      if (!environment || typeof environment !== 'object' || Array.isArray(environment)) {
        throw acceptanceMalformed();
      }
      const entry = environment as Record<string, unknown>;
      if (typeof entry.suite_id !== 'string' || !entry.suite_id.trim() ||
          !(entry.environment_id === null ||
            (typeof entry.environment_id === 'string' && entry.environment_id.trim())) ||
          !entry.services || typeof entry.services !== 'object' || Array.isArray(entry.services)) {
        throw acceptanceMalformed();
      }
      return {
        suite_id: entry.suite_id, environment_id: entry.environment_id as string | null,
        services: entry.services as Record<string, unknown>,
      };
    }),
    invariants: (row.invariants as unknown[]).map(entry => decodeAcceptanceInvariant(entry)),
  };
}

function decodeAcceptanceRecord(value: unknown): AcceptanceRecordView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw acceptanceMalformed();
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !UUID_SHAPE.test(row.id) ||
      typeof row.requirement_id !== 'string' || !UUID_SHAPE.test(row.requirement_id) ||
      typeof row.requirement_version_id !== 'string' || !UUID_SHAPE.test(row.requirement_version_id) ||
      !Number.isSafeInteger(row.version) || (row.version as number) < 1 ||
      typeof row.version_sha256 !== 'string' || !SHA64_SHAPE.test(row.version_sha256) ||
      !ACCEPTANCE_DECISIONS_VIEW.includes(row.decision as AcceptanceDecisionState) ||
      !(row.reason === null || (typeof row.reason === 'string' && row.reason.trim())) ||
      typeof row.report_id !== 'string' || !UUID_SHAPE.test(row.report_id) ||
      typeof row.actor !== 'string' || !row.actor.trim() ||
      !Number.isSafeInteger(row.revision) || (row.revision as number) < 1 ||
      typeof row.created_at !== 'string' || !row.created_at.trim()) {
    throw acceptanceMalformed();
  }
  return {
    id: row.id, requirement_id: row.requirement_id, requirement_version_id: row.requirement_version_id,
    version: row.version as number, version_sha256: row.version_sha256,
    decision: row.decision as AcceptanceDecisionState,
    reason: row.reason as string | null, report_id: row.report_id, actor: row.actor,
    revision: row.revision as number, created_at: row.created_at,
  };
}

function decodeAcceptanceEvent(value: unknown): AcceptanceEventView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw acceptanceMalformed();
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !UUID_SHAPE.test(row.id) ||
      typeof row.record_id !== 'string' || !UUID_SHAPE.test(row.record_id) ||
      typeof row.actor !== 'string' || !row.actor.trim() ||
      !ACCEPTANCE_EVENT_ACTIONS_VIEW.includes(row.action as AcceptanceEventView['action']) ||
      !row.detail || typeof row.detail !== 'object' || Array.isArray(row.detail) ||
      typeof row.created_at !== 'string' || !row.created_at.trim()) {
    throw acceptanceMalformed();
  }
  return {
    id: row.id, record_id: row.record_id, actor: row.actor,
    action: row.action as AcceptanceEventView['action'],
    detail: row.detail as Record<string, unknown>, created_at: row.created_at,
  };
}

/** The overview: terminal decisions, snapshot metadata, and the audit trail, each strict. */
export function decodeAcceptanceOverview(value: unknown): AcceptanceOverviewView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw acceptanceMalformed();
  const row = value as Record<string, unknown>;
  if (!Array.isArray(row.records) || !Array.isArray(row.reports) || !Array.isArray(row.events)) {
    throw acceptanceMalformed();
  }
  const reports = row.reports.map((report: unknown) => {
    if (!report || typeof report !== 'object' || Array.isArray(report)) throw acceptanceMalformed();
    const meta = report as Record<string, unknown>;
    if (typeof meta.id !== 'string' || !UUID_SHAPE.test(meta.id) ||
        typeof meta.requirement_id !== 'string' || !UUID_SHAPE.test(meta.requirement_id) ||
        typeof meta.requirement_version_id !== 'string' || !UUID_SHAPE.test(meta.requirement_version_id) ||
        !Number.isSafeInteger(meta.version) || (meta.version as number) < 1 ||
        typeof meta.version_sha256 !== 'string' || !SHA64_SHAPE.test(meta.version_sha256) ||
        typeof meta.report_sha256 !== 'string' || !SHA64_SHAPE.test(meta.report_sha256) ||
        typeof meta.actor !== 'string' || !meta.actor.trim() ||
        typeof meta.created_at !== 'string' || !meta.created_at.trim()) {
      throw acceptanceMalformed();
    }
    return {
      id: meta.id, requirement_id: meta.requirement_id, requirement_version_id: meta.requirement_version_id,
      version: meta.version as number, version_sha256: meta.version_sha256, report_sha256: meta.report_sha256,
      actor: meta.actor, created_at: meta.created_at,
    };
  });
  const recordIds = new Set(row.records.map((entry: unknown) => decodeAcceptanceRecord(entry).id));
  const events = row.events.map((event: unknown) => {
    const decoded = decodeAcceptanceEvent(event);
    if (!recordIds.has(decoded.record_id)) throw acceptanceMalformed();
    return decoded;
  });
  return {
    records: row.records.map((entry: unknown) => decodeAcceptanceRecord(entry)),
    reports, events,
  };
}

export function decodeAcceptancePreview(value: unknown): AcceptancePreviewView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw acceptanceMalformed();
  const row = value as Record<string, unknown>;
  if (typeof row.collected_at !== 'string' || !row.collected_at.trim() ||
      typeof row.report_sha256 !== 'string' || !SHA64_SHAPE.test(row.report_sha256) ||
      typeof row.facts_sha256 !== 'string' || !SHA64_SHAPE.test(row.facts_sha256)) {
    throw acceptanceMalformed();
  }
  return {
    collected_at: row.collected_at,
    report: decodeAcceptanceReport(row.report),
    report_sha256: row.report_sha256, facts_sha256: row.facts_sha256,
  };
}

function decodeAcceptanceStoredReport(value: unknown): AcceptanceStoredReportView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw acceptanceMalformed();
  const row = value as Record<string, unknown>;
  const meta = {
    id: row.id, requirement_id: row.requirement_id, requirement_version_id: row.requirement_version_id,
    version_sha256: row.version_sha256, report_sha256: row.report_sha256,
    actor: row.actor, created_at: row.created_at,
  };
  const decodedMeta = decodeAcceptanceReportMeta(meta);
  if (!Array.isArray(row.invariants)) throw acceptanceMalformed();
  return {
    ...decodedMeta,
    report: decodeAcceptanceReport(row.report),
    invariants: (row.invariants as unknown[]).map(entry => decodeAcceptanceInvariant(entry)),
  };
}

function decodeAcceptanceReportMeta(value: unknown): AcceptanceReportMetaView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw acceptanceMalformed();
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !UUID_SHAPE.test(row.id) ||
      typeof row.requirement_id !== 'string' || !UUID_SHAPE.test(row.requirement_id) ||
      typeof row.requirement_version_id !== 'string' || !UUID_SHAPE.test(row.requirement_version_id) ||
      !Number.isSafeInteger(row.version) || (row.version as number) < 1 ||
      typeof row.version_sha256 !== 'string' || !SHA64_SHAPE.test(row.version_sha256) ||
      typeof row.report_sha256 !== 'string' || !SHA64_SHAPE.test(row.report_sha256) ||
      typeof row.actor !== 'string' || !row.actor.trim() ||
      typeof row.created_at !== 'string' || !row.created_at.trim()) {
    throw acceptanceMalformed();
  }
  return {
    id: row.id, requirement_id: row.requirement_id, requirement_version_id: row.requirement_version_id,
    version: row.version as number, version_sha256: row.version_sha256, report_sha256: row.report_sha256,
    actor: row.actor, created_at: row.created_at,
  };
}

function decodeAcceptanceDecisionAnswer(value: unknown): AcceptanceDecisionAnswerView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw acceptanceMalformed();
  const row = value as Record<string, unknown>;
  const record = decodeAcceptanceRecord(row.record);
  const stored = decodeAcceptanceStoredReport(row.report);
  if (record.report_id !== stored.id) throw acceptanceMalformed();
  return { record, report: stored, event: decodeAcceptanceEvent(row.event) };
}

/** The version's aggregate report, built fresh — a preview persists nothing. */
export async function getAcceptancePreview(
  requirementId: string, options: { version?: number } = {}, signal?: AbortSignal,
): Promise<AcceptancePreviewView> {
  if (!UUID_SHAPE.test(requirementId)) throw new ApiError('需求 ID 无效', 400);
  let path = `/api/requirements/${requirementId}/acceptance/preview`;
  if (options.version !== undefined) {
    if (!Number.isSafeInteger(options.version) || options.version < 1) throw new ApiError('版本号无效', 400);
    path += `?version=${options.version}`;
  }
  return requestJson(path, decodeAcceptancePreview, signal);
}

/** The overview: every terminal decision, snapshot metadata and the audit trail. */
export function getAcceptanceOverview(requirementId: string, signal?: AbortSignal): Promise<AcceptanceOverviewView> {
  if (!UUID_SHAPE.test(requirementId)) throw new ApiError('需求 ID 无效', 400);
  return requestJson(`/api/requirements/${requirementId}/acceptance`, decodeAcceptanceOverview, signal);
}

/** One frozen snapshot with its parsed body — the history drill-down. */
export async function getAcceptanceReport(
  requirementId: string, reportId: string, signal?: AbortSignal,
): Promise<AcceptanceStoredReportView> {
  if (!UUID_SHAPE.test(requirementId) || !UUID_SHAPE.test(reportId)) throw new ApiError('ID 无效', 400);
  try {
    return await requestJson(`/api/requirements/${requirementId}/acceptance/reports/${reportId}`,
      (value: unknown) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw acceptanceMalformed();
        return decodeAcceptanceStoredReport((value as Record<string, unknown>).report);
      }, signal);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) throw new ApiError('这份报告不存在', 404);
    throw error;
  }
}

/** Posts one decision; the answer carries the record, the frozen snapshot and the audit event. */
async function postAcceptanceDecision(
  requirementId: string, path: 'accept' | 'reject',
  input: { version: number; actor: string; reason?: string; expectedReportId?: string },
  signal?: AbortSignal,
): Promise<AcceptanceDecisionAnswerView> {
  if (!UUID_SHAPE.test(requirementId)) throw new ApiError('需求 ID 无效', 400);
  if (!Number.isSafeInteger(input.version) || input.version < 1) throw new ApiError('版本号无效', 400);
  if (!input.actor.trim() || input.actor.trim().length > 100) throw new ApiError('请填写操作人', 400);
  if (path === 'reject' && (!input.reason || !input.reason.trim())) throw new ApiError('驳回必须填写原因', 400);
  let response: Response;
  try {
    response = await fetch(`/api/requirements/${requirementId}/acceptance/${path}`, {
      method: 'POST', signal, cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: input.version, actor: input.actor.trim(),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.expectedReportId === undefined ? {} : { expectedReportId: input.expectedReportId }),
      }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (!response.ok) {
    const message = await acceptanceRejectionReason(response);
    throw new ApiError(message, response.status);
  }
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new ApiError('API 返回无效 JSON', response.status); }
  try { return decodeAcceptanceDecisionAnswer(payload); }
  catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('API 返回的数据结构不正确', response.status);
  }
}

/** Reads the 409 body's per-invariant reasons into one readable line; unknown bodies get the status. */
async function acceptanceRejectionReason(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown; invariants?: unknown } | null;
    const base = typeof payload?.error === 'string' && payload.error.trim() ? payload.error : '';
    if (base === '验收硬性不变量未满足' && Array.isArray(payload?.invariants)) {
      const failed = (payload!.invariants as Array<{ id?: unknown; reason?: unknown }>)
        .filter(entry => entry && typeof entry === 'object' && entry.id !== undefined && entry.reason)
        .map(entry => `${entry.id}：${entry.reason}`);
      if (failed.length > 0) return `${base}（${failed.join('；')}）`;
    }
    return base || `API 请求失败：HTTP ${response.status}`;
  } catch {
    return `API 请求失败：HTTP ${response.status}`;
  }
}

/** One acceptance. The invariants gate on the server; a 409 here carries the per-item reasons. */
export function acceptRequirement(
  requirementId: string, input: { version: number; actor: string; expectedReportId?: string },
  signal?: AbortSignal,
): Promise<AcceptanceDecisionAnswerView> {
  return postAcceptanceDecision(requirementId, 'accept', input, signal);
}

/** One rejection. The reason is required; it works whether or not the invariants pass. */
export function rejectRequirement(
  requirementId: string, input: { version: number; actor: string; reason: string; expectedReportId?: string },
  signal?: AbortSignal,
): Promise<AcceptanceDecisionAnswerView> {
  return postAcceptanceDecision(requirementId, 'reject', input, signal);
}

/** Links a rejected version to the draft the restore path created; two audit events land. */
export async function linkAcceptanceRework(
  requirementId: string, input: { version: number; newVersion: number; actor: string },
  signal?: AbortSignal,
): Promise<AcceptanceEventView[]> {
  if (!UUID_SHAPE.test(requirementId)) throw new ApiError('需求 ID 无效', 400);
  if (!Number.isSafeInteger(input.version) || input.version < 1 ||
      !Number.isSafeInteger(input.newVersion) || input.newVersion < 1) {
    throw new ApiError('版本号无效', 400);
  }
  if (!input.actor.trim()) throw new ApiError('请填写操作人', 400);
  let response: Response;
  try {
    response = await fetch(`/api/requirements/${requirementId}/acceptance/rework-link`, {
      method: 'POST', signal, cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: input.version, newVersion: input.newVersion, actor: input.actor.trim() }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (!response.ok) throw new ApiError(await acceptanceRejectionReason(response), response.status);
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new ApiError('API 返回无效 JSON', response.status); }
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        !Array.isArray((payload as Record<string, unknown>).events)) {
      throw acceptanceMalformed();
    }
    return ((payload as Record<string, unknown>).events as unknown[]).map(entry => decodeAcceptanceEvent(entry));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('API 返回的数据结构不正确', response.status);
  }
}

/* ---------------- WB-026 CP1 read-only configuration discovery ---------------- */

export interface ConfigScanPermissionRule {
  action: string;
  resource: string;
  effect: string;
}
export interface ConfigScanArtifactEntry {
  name: string;
  kind: 'agent' | 'command' | 'skill';
  form: 'file' | 'directory';
  mode: string;
  description: string;
  frontmatter: 'parsed' | 'none' | 'unreadable';
  permissions: ConfigScanPermissionRule[];
  highRisk: boolean;
}
export interface ConfigScanSkippedEntry {
  name: string;
  reason: 'subdirectory' | 'not_markdown' | 'invalid_name';
}
export interface ConfigScanInventory {
  type: 'agents' | 'commands' | 'skills';
  state: 'absent' | 'listed' | 'unreadable';
  entries: ConfigScanArtifactEntry[];
  /** C1 (REQ-34): the entries the scan filtered out, named with their skip reason. */
  skipped: ConfigScanSkippedEntry[];
}
export interface ConfigScanMcpCommand {
  present: boolean;
  form: 'argv' | 'string' | 'other';
  program: string | null;
  argc: number | null;
}
export interface ConfigScanMcpEntry {
  name: string;
  type: 'local' | 'remote' | 'unknown';
  disabled: boolean;
  remote: boolean;
  url: boolean;
  command: ConfigScanMcpCommand;
  protectedEntry: boolean;
}
export interface ConfigScanProtection {
  mcpDeny: boolean;
  denyLast: boolean;
  weakened: boolean;
  shellAsk: boolean;
  status: 'ok' | 'error' | 'unevaluable';
  hulaneControl: 'ok' | 'conflict' | 'disabled' | 'missing';
}
export interface ConfigScanGlobalConfigSource {
  type: 'config';
  state: ModelCatalogConfigState;
  mcpServerCount: number | null;
}
export interface ConfigScanGlobalArtifactSource {
  type: 'agents' | 'commands' | 'skills';
  state: 'absent' | 'listed' | 'unreadable';
  count: number;
}
export type ConfigScanGlobalSource = ConfigScanGlobalConfigSource | ConfigScanGlobalArtifactSource;
export interface ConfigScanView {
  projectId: string;
  project: {
    config: { state: ModelCatalogConfigState; jsoncPresent: boolean };
    artifacts: ConfigScanInventory[];
    mcpServers: ConfigScanMcpEntry[];
    protection: ConfigScanProtection;
  };
  global: {
    scopeBasis: 'default_config_dir' | 'injected';
    rootPresent: boolean;
    sources: ConfigScanGlobalSource[];
  };
  catalog: {
    configVersion: string;
    config: {
      state: ModelCatalogConfigState;
      jsoncPresent: boolean;
      schema: string | null;
      defaultModel: string | null;
      defaultAgent: string | null;
    };
    auth: { state: 'absent' | 'parsed' | 'malformed' | 'unreadable'; providers: string[] };
    providers: Array<{ id: string; name: string; auth: ModelCatalogProvider['auth']; available: boolean;
      models: Array<{ key: string; name: string; available: boolean }> }>;
    agents: ModelCatalogAgent[];
  };
  hulane: {
    status: string;
    installer: { version: string | null; installedVersion: string | null; available: boolean };
    artifacts: Record<'agents' | 'commands' | 'skills', {
      expected: string[]; installed: string[]; missing: string[]; outdated: string[]; extra: string[];
    }>;
    config: {
      plugin: { configured: boolean; current: boolean };
      mcp: { present: boolean; matches: boolean; disabled: boolean };
      permissions: { shellAsk: boolean; mcpDeny: boolean; denyLast: boolean; weakened: boolean };
    };
  };
  checks: ModelCatalogCheck[];
  declarations: {
    mode: 'read_only';
    mcpConnection: 'config_derived';
    globalScope: 'calibrated' | 'unverified';
    credentials: 'names_only';
    notice: string;
  };
}

const ARTIFACT_KIND_OF: Record<ConfigScanInventory['type'], ConfigScanArtifactEntry['kind']> = {
  agents: 'agent', commands: 'command', skills: 'skill',
};
const GLOBAL_SOURCE_TYPES: readonly ConfigScanGlobalSource['type'][] = ['config', 'agents', 'commands', 'skills'];
const ENTRY_NAME = /^[\w:-]{1,64}$/;
const SKILL_NAME = /^[\w.:-]{1,128}$/;
const MCP_NAME = /^[\w.:-]{1,128}$/;

/** The high-risk rule itself; the decoder re-derives the marker instead of trusting it. */
const isShellWildcardAllow = (rule: ConfigScanPermissionRule): boolean =>
  rule.action === 'shell' && rule.resource === '*' && rule.effect === 'allow';

function decodeScanPermissionRule(value: unknown): ConfigScanPermissionRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid permission rule');
  const row = value as Record<string, unknown>;
  if (typeof row.action !== 'string' || typeof row.resource !== 'string' || typeof row.effect !== 'string' ||
      row.action.length === 0 || row.resource.length === 0 || row.effect.length === 0) {
    throw new Error('Invalid permission rule');
  }
  return { action: row.action, resource: row.resource, effect: row.effect };
}

function decodeScanEntry(value: unknown, kind: ConfigScanArtifactEntry['kind']): ConfigScanArtifactEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid scan entry');
  const row = value as Record<string, unknown>;
  const namePattern = kind === 'skill' ? SKILL_NAME : ENTRY_NAME;
  if (typeof row.name !== 'string' || !namePattern.test(row.name) || row.kind !== kind ||
      (row.form !== 'file' && row.form !== 'directory') ||
      typeof row.mode !== 'string' || typeof row.description !== 'string' ||
      !['parsed', 'none', 'unreadable'].includes(row.frontmatter as string) ||
      !Array.isArray(row.permissions) || typeof row.highRisk !== 'boolean') {
    throw new Error('Invalid scan entry');
  }
  const permissions = row.permissions.map(decodeScanPermissionRule);
  const highRisk = permissions.some(isShellWildcardAllow);
  if (row.highRisk !== highRisk) throw new Error('Invalid scan entry');
  if (kind !== 'skill' && row.frontmatter === 'parsed' && row.form !== 'file') throw new Error('Invalid scan entry');
  return {
    name: row.name, kind, form: row.form, mode: row.mode, description: row.description,
    frontmatter: row.frontmatter as ConfigScanArtifactEntry['frontmatter'], permissions, highRisk,
  };
}

function decodeScanInventory(value: unknown): ConfigScanInventory {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid scan inventory');
  const row = value as Record<string, unknown>;
  if (row.type !== 'agents' && row.type !== 'commands' && row.type !== 'skills' ||
      !['absent', 'listed', 'unreadable'].includes(row.state as string) || !Array.isArray(row.entries) ||
      !Array.isArray(row.skipped)) {
    throw new Error('Invalid scan inventory');
  }
  const entries = row.entries.map(entry => decodeScanEntry(entry, ARTIFACT_KIND_OF[row.type as ConfigScanInventory['type']]));
  if ((row.state === 'absent' || row.state === 'unreadable') && (entries.length > 0 || row.skipped.length > 0)) {
    throw new Error('Invalid scan inventory');
  }
  const skipped = (row.skipped as unknown[]).map((item): ConfigScanSkippedEntry => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid scan inventory');
    const entry = item as Record<string, unknown>;
    // A skipped name is a raw file name (spaces and dots allowed), only ever displayed, never a path:
    // no separators and no relative traversal may pass.
    if (typeof entry.name !== 'string' || entry.name.length === 0 || entry.name.length > 255 ||
        /[\\/]/.test(entry.name) || entry.name === '.' || entry.name === '..' ||
        !['subdirectory', 'not_markdown', 'invalid_name'].includes(entry.reason as string)) {
      throw new Error('Invalid scan inventory');
    }
    return { name: entry.name, reason: entry.reason as ConfigScanSkippedEntry['reason'] };
  });
  return {
    type: row.type as ConfigScanInventory['type'],
    state: row.state as ConfigScanInventory['state'],
    entries, skipped,
  };
}

function decodeScanMcpEntry(value: unknown): ConfigScanMcpEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid MCP entry');
  const row = value as Record<string, unknown>;
  if (typeof row.name !== 'string' || !MCP_NAME.test(row.name) ||
      !['local', 'remote', 'unknown'].includes(row.type as string) ||
      typeof row.disabled !== 'boolean' || typeof row.remote !== 'boolean' || typeof row.url !== 'boolean' ||
      !row.command || typeof row.command !== 'object' || Array.isArray(row.command) ||
      typeof row.protectedEntry !== 'boolean') {
    throw new Error('Invalid MCP entry');
  }
  const command = row.command as Record<string, unknown>;
  if (typeof command.present !== 'boolean' ||
      !['argv', 'string', 'other'].includes(command.form as string) ||
      !(command.program === null || typeof command.program === 'string') ||
      !(command.argc === null || (Number.isSafeInteger(command.argc) && (command.argc as number) >= 0))) {
    throw new Error('Invalid MCP entry');
  }
  const type = row.type as ConfigScanMcpEntry['type'];
  if (row.remote !== (type === 'remote')) throw new Error('Invalid MCP entry');
  return {
    name: row.name, type, disabled: row.disabled, remote: row.remote, url: row.url,
    command: {
      present: command.present, form: command.form as ConfigScanMcpCommand['form'],
      program: command.program as string | null, argc: command.argc as number | null,
    },
    protectedEntry: row.protectedEntry,
  };
}

function decodeScanProtection(value: unknown): ConfigScanProtection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid protection');
  const row = value as Record<string, unknown>;
  if (typeof row.mcpDeny !== 'boolean' || typeof row.denyLast !== 'boolean' ||
      typeof row.weakened !== 'boolean' || typeof row.shellAsk !== 'boolean' ||
      !['ok', 'error', 'unevaluable'].includes(row.status as string) ||
      !['ok', 'conflict', 'disabled', 'missing'].includes(row.hulaneControl as string)) {
    throw new Error('Invalid protection');
  }
  const complete = row.mcpDeny === true && row.shellAsk === true && row.weakened === false;
  if (row.status === 'ok' && !complete) throw new Error('Invalid protection');
  if (row.status === 'error' && complete) throw new Error('Invalid protection');
  return {
    mcpDeny: row.mcpDeny, denyLast: row.denyLast, weakened: row.weakened, shellAsk: row.shellAsk,
    status: row.status as ConfigScanProtection['status'],
    hulaneControl: row.hulaneControl as ConfigScanProtection['hulaneControl'],
  };
}

function decodeScanGlobalSource(value: unknown): ConfigScanGlobalSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid global source');
  const row = value as Record<string, unknown>;
  if (!GLOBAL_SOURCE_TYPES.includes(row.type as ConfigScanGlobalSource['type'])) {
    throw new Error('Invalid global source');
  }
  if (row.type === 'config') {
    if (!CATALOG_STATES.includes(row.state as ModelCatalogConfigState) ||
        !(row.mcpServerCount === null ||
          (Number.isSafeInteger(row.mcpServerCount) && (row.mcpServerCount as number) >= 0))) {
      throw new Error('Invalid global source');
    }
    return {
      type: 'config', state: row.state as ModelCatalogConfigState,
      mcpServerCount: row.mcpServerCount as number | null,
    };
  }
  if (!['absent', 'listed', 'unreadable'].includes(row.state as string) ||
      !Number.isSafeInteger(row.count) || (row.count as number) < 0 ||
      (row.state === 'absent' && row.count !== 0)) {
    throw new Error('Invalid global source');
  }
  return {
    type: row.type as ConfigScanGlobalArtifactSource['type'],
    state: row.state as ConfigScanGlobalArtifactSource['state'], count: row.count as number,
  };
}

function decodeScanCatalog(value: unknown): ConfigScanView['catalog'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid scan catalog');
  const row = value as Record<string, unknown>;
  if (typeof row.configVersion !== 'string' || !CATALOG_SHA256.test(row.configVersion) ||
      !row.config || typeof row.config !== 'object' || Array.isArray(row.config) ||
      !row.auth || typeof row.auth !== 'object' || Array.isArray(row.auth) ||
      !Array.isArray(row.providers) || !Array.isArray(row.agents)) {
    throw new Error('Invalid scan catalog');
  }
  const config = row.config as Record<string, unknown>;
  if (!CATALOG_STATES.includes(config.state as ModelCatalogConfigState) ||
      typeof config.jsoncPresent !== 'boolean' ||
      !(config.schema === null || typeof config.schema === 'string') ||
      !(config.defaultModel === null || typeof config.defaultModel === 'string') ||
      !(config.defaultAgent === null || typeof config.defaultAgent === 'string')) {
    throw new Error('Invalid scan catalog');
  }
  const auth = row.auth as Record<string, unknown>;
  if (!['absent', 'parsed', 'malformed', 'unreadable'].includes(auth.state as string) ||
      !Array.isArray(auth.providers) || auth.providers.some(id => typeof id !== 'string')) {
    throw new Error('Invalid scan catalog');
  }
  const providers = (row.providers as unknown[]).map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid scan catalog');
    const provider = item as Record<string, unknown>;
    if (typeof provider.id !== 'string' || !provider.id || typeof provider.name !== 'string' || !provider.name ||
        !['configured', 'not_required', 'unverified', 'missing'].includes(provider.auth as string) ||
        typeof provider.available !== 'boolean' || !Array.isArray(provider.models)) {
      throw new Error('Invalid scan catalog');
    }
    const models = (provider.models as unknown[]).map(model => {
      if (!model || typeof model !== 'object' || Array.isArray(model)) throw new Error('Invalid scan catalog');
      const entry = model as Record<string, unknown>;
      if (typeof entry.key !== 'string' || !MODEL_KEY.test(entry.key) ||
          typeof entry.name !== 'string' || typeof entry.available !== 'boolean') {
        throw new Error('Invalid scan catalog');
      }
      return { key: entry.key, name: entry.name, available: entry.available };
    });
    return {
      id: provider.id, name: provider.name,
      auth: provider.auth as ModelCatalogProvider['auth'], available: provider.available, models,
    };
  });
  // The agent rows are the WB-025 catalog rows verbatim; the same strict decode applies.
  const agents = (row.agents as unknown[]).map(decodeCatalogAgent);
  return {
    configVersion: row.configVersion,
    config: {
      state: config.state as ModelCatalogConfigState, jsoncPresent: config.jsoncPresent,
      schema: config.schema as string | null,
      defaultModel: config.defaultModel as string | null, defaultAgent: config.defaultAgent as string | null,
    },
    auth: { state: auth.state as ConfigScanView['catalog']['auth']['state'], providers: auth.providers as string[] },
    providers, agents,
  };
}

function decodeScanHulane(value: unknown): ConfigScanView['hulane'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid scan diagnosis');
  const row = value as Record<string, unknown>;
  if (typeof row.status !== 'string' || !row.status ||
      !row.installer || typeof row.installer !== 'object' || Array.isArray(row.installer) ||
      !row.artifacts || typeof row.artifacts !== 'object' || Array.isArray(row.artifacts) ||
      !row.config || typeof row.config !== 'object' || Array.isArray(row.config)) {
    throw new Error('Invalid scan diagnosis');
  }
  const installer = row.installer as Record<string, unknown>;
  if (!(installer.version === null || typeof installer.version === 'string') ||
      !(installer.installedVersion === null || typeof installer.installedVersion === 'string') ||
      typeof installer.available !== 'boolean') {
    throw new Error('Invalid scan diagnosis');
  }
  const artifacts: ConfigScanView['hulane']['artifacts'] = {
    agents: { expected: [], installed: [], missing: [], outdated: [], extra: [] },
    commands: { expected: [], installed: [], missing: [], outdated: [], extra: [] },
    skills: { expected: [], installed: [], missing: [], outdated: [], extra: [] },
  };
  const source = row.artifacts as Record<string, unknown>;
  for (const type of ['agents', 'commands', 'skills'] as const) {
    const entry = source[type];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid scan diagnosis');
    const lists = entry as Record<string, unknown>;
    for (const field of ['expected', 'installed', 'missing', 'outdated', 'extra'] as const) {
      if (!Array.isArray(lists[field]) || (lists[field] as unknown[]).some(name => typeof name !== 'string')) {
        throw new Error('Invalid scan diagnosis');
      }
      artifacts[type][field] = lists[field] as string[];
    }
  }
  const config = row.config as Record<string, unknown>;
  const booleansOf = (value: unknown, fields: readonly string[]): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid scan diagnosis');
    for (const field of fields) if (typeof (value as Record<string, unknown>)[field] !== 'boolean') {
      throw new Error('Invalid scan diagnosis');
    }
  };
  booleansOf(config.plugin, ['configured', 'current']);
  booleansOf(config.mcp, ['present', 'matches', 'disabled']);
  booleansOf(config.permissions, ['shellAsk', 'mcpDeny', 'denyLast', 'weakened']);
  return {
    status: row.status,
    installer: {
      version: installer.version as string | null,
      installedVersion: installer.installedVersion as string | null,
      available: installer.available,
    },
    artifacts,
    config: config as unknown as ConfigScanView['hulane']['config'],
  };
}

/** Strict scan decode: the read-only panel never renders unvalidated inventory, MCP or policy data. */
export function decodeConfigScan(value: unknown): ConfigScanView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid scan');
  const row = value as Record<string, unknown>;
  if (typeof row.projectId !== 'string' || !UUID.test(row.projectId) ||
      !row.project || typeof row.project !== 'object' || Array.isArray(row.project) ||
      !row.global || typeof row.global !== 'object' || Array.isArray(row.global) ||
      !row.catalog || typeof row.catalog !== 'object' || Array.isArray(row.catalog) ||
      !row.hulane || typeof row.hulane !== 'object' || Array.isArray(row.hulane) ||
      !Array.isArray(row.checks) ||
      !row.declarations || typeof row.declarations !== 'object' || Array.isArray(row.declarations)) {
    throw new Error('Invalid scan');
  }
  const project = row.project as Record<string, unknown>;
  if (!project.config || typeof project.config !== 'object' || Array.isArray(project.config) ||
      !Array.isArray(project.artifacts) || !Array.isArray(project.mcpServers) ||
      !project.protection || typeof project.protection !== 'object' || Array.isArray(project.protection)) {
    throw new Error('Invalid scan');
  }
  const config = project.config as Record<string, unknown>;
  if (!CATALOG_STATES.includes(config.state as ModelCatalogConfigState) ||
      typeof config.jsoncPresent !== 'boolean') {
    throw new Error('Invalid scan');
  }
  const inventories = project.artifacts.map(decodeScanInventory);
  const types = inventories.map(inventory => inventory.type).sort();
  if (JSON.stringify(types) !== JSON.stringify(['agents', 'commands', 'skills'])) {
    throw new Error('Invalid scan');
  }
  const mcpServers = project.mcpServers.map(decodeScanMcpEntry);
  const names = new Set<string>();
  for (const entry of mcpServers) {
    if (names.has(entry.name)) throw new Error('Invalid scan');
    names.add(entry.name);
  }
  const protection = decodeScanProtection(project.protection);
  const global = row.global as Record<string, unknown>;
  if (!['default_config_dir', 'injected'].includes(global.scopeBasis as string) ||
      typeof global.rootPresent !== 'boolean' || !Array.isArray(global.sources)) {
    throw new Error('Invalid scan');
  }
  const sources = (global.sources as unknown[]).map(decodeScanGlobalSource);
  const sourceTypes = sources.map(source => source.type);
  if (JSON.stringify([...sourceTypes].sort()) !== JSON.stringify([...GLOBAL_SOURCE_TYPES].sort())) {
    throw new Error('Invalid scan');
  }
  const declarations = row.declarations as Record<string, unknown>;
  if (declarations.mode !== 'read_only' || declarations.mcpConnection !== 'config_derived' ||
      !['calibrated', 'unverified'].includes(declarations.globalScope as string) ||
      declarations.credentials !== 'names_only' || typeof declarations.notice !== 'string' || !declarations.notice) {
    throw new Error('Invalid scan');
  }
  const catalog = decodeScanCatalog(row.catalog);
  const hulane = decodeScanHulane(row.hulane);
  return {
    projectId: row.projectId,
    project: {
      config: { state: config.state as ModelCatalogConfigState, jsoncPresent: config.jsoncPresent },
      artifacts: inventories, mcpServers, protection,
    },
    global: {
      scopeBasis: global.scopeBasis as ConfigScanView['global']['scopeBasis'],
      rootPresent: global.rootPresent,
      sources,
    },
    catalog, hulane,
    checks: row.checks.map(decodeCatalogCheck),
    declarations: declarations as unknown as ConfigScanView['declarations'],
  };
}

function configScanPath(projectId: string): string {
  if (!UUID.test(projectId)) throw new ApiError('项目 ID 无效', 400);
  return `/api/projects/${projectId}/configuration/artifacts`;
}

/** The WB-026 CP1 read-only discovery request. The route takes no path and accepts no write body. */
export function getConfigScan(projectId: string, signal?: AbortSignal): Promise<ConfigScanView> {
  return requestJson(configScanPath(projectId), value => {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        !(value as { scan?: unknown }).scan) {
      throw new Error('Invalid scan answer');
    }
    return decodeConfigScan((value as { scan: unknown }).scan);
  }, signal);
}

/* ------------ WB-026 CP2 configuration draft / diff / controlled save / backups ------------ */

/**
 * The fixed refusal reasons of the CP2 routes. The API maps each refusal matrix case to exactly one
 * code; the page renders the Chinese wording below. Codes are the contract, never displayed raw.
 */
export type ConfigDraftRefusalReason =
  | 'no_draft' | 'draft_exists' | 'draft_revision_conflict' | 'baseline_conflict'
  | 'format_invalid_content' | 'format_invalid_request' | 'format_jsonc_conflict'
  | 'format_invalid_existing' | 'format_invalid_backup' | 'backup_not_found'
  | 'repository_unavailable'
  | 'protected_mcp_deleted' | 'protected_mcp_disabled' | 'protected_mcp_modified'
  | 'protected_deny_deleted' | 'protected_deny_added' | 'protected_shell_ask_deleted'
  | 'protected_shell_ask_added' | 'protected_policy_weakened' | 'protected_policy_modified'
  | 'protected_deny_not_last';

export const CONFIG_REFUSAL_MESSAGES: Record<ConfigDraftRefusalReason, string> = {
  no_draft: '该项目当前没有配置草稿',
  draft_exists: '该项目已有一份配置草稿；每个项目至多一份',
  draft_revision_conflict: '草稿已被其他操作修改，请刷新草稿后重试',
  baseline_conflict: '配置文件在基线之后被外部修改；请重新读取差异后再操作',
  format_invalid_content: '草稿内容必须是严格的 JSON 对象',
  format_invalid_request: '请求缺少必要字段',
  format_jsonc_conflict: '存在 opencode.jsonc；工作台只写 opencode.json，拒绝含混布局',
  format_invalid_existing: '现有 opencode.json 不是可读的 JSON 对象；请先手工修复',
  format_invalid_backup: '所选备份内容不是可读的 JSON 对象',
  backup_not_found: '该时间戳的备份不存在',
  repository_unavailable: '已登记的仓库不可用',
  protected_mcp_deleted: '保护键拒绝：不得删除 mcp.servers.hulane-control 条目',
  protected_mcp_disabled: '保护键拒绝：不得停用 mcp.servers.hulane-control 条目',
  protected_mcp_modified: '保护键拒绝：不得改动 mcp.servers.hulane-control 条目本体',
  protected_deny_deleted: '保护键拒绝：不得删除 hulane-control_* 最终 deny 规则',
  protected_deny_added: '保护键拒绝：deny 规则由安装器维护，不得经配置界面增删',
  protected_deny_not_last: '保护键拒绝：hulane-control_* 最终 deny 必须保持在末位',
  protected_shell_ask_deleted: '保护键拒绝：不得删除 shell "ask" 基线规则',
  protected_shell_ask_added: '保护键拒绝：shell ask 基线由安装器维护，不得经配置界面增删',
  protected_policy_weakened: '保护键拒绝：在最终 deny 之后追加通用 allow/ask 会削弱受保护策略',
  protected_policy_modified: '保护键拒绝：受保护策略的削弱状态不得经配置界面改动',
};

const CONFIG_REFUSAL_REASONS = new Set(Object.keys(CONFIG_REFUSAL_MESSAGES));

/** The in-process configuration draft, exactly what the API stores and echoes. */
export interface ConfigDraftView {
  projectId: string;
  revision: number;
  content: Record<string, unknown>;
  baselineSha256: string;
  createdAt: string;
  updatedAt: string;
  persistence: 'in_process_restart_discards';
}

export interface ConfigDiffChangeView {
  op: 'added' | 'updated' | 'removed';
  path: string;
  before?: unknown;
  after?: unknown;
}

export interface ConfigDiffView {
  baselineSha256: string;
  currentSha256: string;
  conflict: boolean;
  changes: ConfigDiffChangeView[];
  summary: { added: number; updated: number; removed: number };
  protection: { evaluable: boolean; refusalReasons: string[] };
}

export interface ConfigBackupEntryView {
  file: string;
  timestamp: number;
  sha256: string;
}

export interface ConfigBackupListView {
  backups: ConfigBackupEntryView[];
  currentSha256: string;
}

export interface ConfigSaveResult {
  saved: true;
  contentSha256: string;
  backupFile: string | null;
  draftDiscarded: true;
}

export interface ConfigRestoreResult {
  restored: true;
  contentSha256: string;
  backupFile: string | null;
}

const CONFIG_BACKUP_FILE = /^opencode\.json\.hulane-opencode\.bak\.(\d{1,15})$/;

function decodeConfigDraft(value: unknown): ConfigDraftView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid draft');
  const row = value as Record<string, unknown>;
  const content = row.content;
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw new Error('Invalid draft');
  if (typeof row.projectId !== 'string' || !UUID.test(row.projectId) ||
      !Number.isSafeInteger(row.revision) || (row.revision as number) < 1 ||
      typeof row.baselineSha256 !== 'string' || !SHA256.test(row.baselineSha256) ||
      typeof row.createdAt !== 'string' || !row.createdAt.trim() ||
      typeof row.updatedAt !== 'string' || !row.updatedAt.trim() ||
      row.persistence !== 'in_process_restart_discards') {
    throw new Error('Invalid draft');
  }
  return {
    projectId: row.projectId, revision: row.revision as number,
    content: content as Record<string, unknown>,
    baselineSha256: row.baselineSha256, createdAt: row.createdAt, updatedAt: row.updatedAt,
    persistence: 'in_process_restart_discards',
  };
}

const DIFF_OPS_CP2 = new Set(['added', 'updated', 'removed']);

function decodeConfigDiff(value: unknown): ConfigDiffView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid diff');
  const row = value as Record<string, unknown>;
  if (typeof row.baselineSha256 !== 'string' || !SHA256.test(row.baselineSha256) ||
      typeof row.currentSha256 !== 'string' || !SHA256.test(row.currentSha256) ||
      typeof row.conflict !== 'boolean' || !Array.isArray(row.changes) ||
      !row.protection || typeof row.protection !== 'object' || Array.isArray(row.protection)) {
    throw new Error('Invalid diff');
  }
  const summary = row.summary as Record<string, unknown> | undefined;
  if (!summary || !Number.isSafeInteger(summary.added) || !Number.isSafeInteger(summary.updated) ||
      !Number.isSafeInteger(summary.removed)) {
    throw new Error('Invalid diff');
  }
  const counted = { added: 0, updated: 0, removed: 0 };
  const changes = (row.changes as unknown[]).map((item): ConfigDiffChangeView => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid diff');
    const change = item as Record<string, unknown>;
    if (typeof change.path !== 'string' || !change.path.startsWith('/') ||
        !DIFF_OPS_CP2.has(change.op as string)) {
      throw new Error('Invalid diff');
    }
    const has = (key: string): boolean => Object.hasOwn(change, key);
    if (change.op === 'added' && (!has('after') || has('before'))) throw new Error('Invalid diff');
    if (change.op === 'removed' && (!has('before') || has('after'))) throw new Error('Invalid diff');
    if (change.op === 'updated' && (!has('before') || !has('after'))) throw new Error('Invalid diff');
    counted[change.op as 'added' | 'updated' | 'removed'] += 1;
    return { op: change.op as ConfigDiffChangeView['op'], path: change.path,
      ...(has('before') ? { before: change.before } : {}),
      ...(has('after') ? { after: change.after } : {}) };
  });
  if (counted.added !== summary.added || counted.updated !== summary.updated ||
      counted.removed !== summary.removed) {
    throw new Error('Invalid diff');
  }
  const protection = row.protection as Record<string, unknown>;
  if (typeof protection.evaluable !== 'boolean' || !Array.isArray(protection.refusalReasons) ||
      protection.refusalReasons.some(reason => typeof reason !== 'string')) {
    throw new Error('Invalid diff');
  }
  return {
    baselineSha256: row.baselineSha256, currentSha256: row.currentSha256, conflict: row.conflict,
    changes, summary: { added: summary.added as number, updated: summary.updated as number,
      removed: summary.removed as number },
    protection: { evaluable: protection.evaluable,
      refusalReasons: protection.refusalReasons as string[] },
  };
}

function decodeBackupList(value: unknown): ConfigBackupListView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid backup list');
  const row = value as Record<string, unknown>;
  if (!Array.isArray(row.backups) || typeof row.currentSha256 !== 'string' ||
      !SHA256.test(row.currentSha256)) {
    throw new Error('Invalid backup list');
  }
  const seen = new Set<number>();
  const backups = (row.backups as unknown[]).map((item): ConfigBackupEntryView => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid backup list');
    const entry = item as Record<string, unknown>;
    if (typeof entry.file !== 'string' || !CONFIG_BACKUP_FILE.test(entry.file) ||
        typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256) ||
        !Number.isSafeInteger(entry.timestamp) || (entry.timestamp as number) <= 0) {
      throw new Error('Invalid backup list');
    }
    if (Number(CONFIG_BACKUP_FILE.exec(entry.file)![1]) !== entry.timestamp || seen.has(entry.timestamp)) {
      throw new Error('Invalid backup list');
    }
    seen.add(entry.timestamp);
    return { file: entry.file, timestamp: entry.timestamp as number, sha256: entry.sha256 };
  });
  for (let index = 1; index < backups.length; index++) {
    if (backups[index - 1].timestamp <= backups[index].timestamp) throw new Error('Invalid backup list');
  }
  return { backups, currentSha256: row.currentSha256 };
}

function decodeSaveResult(value: unknown): ConfigSaveResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid save result');
  const row = value as Record<string, unknown>;
  if (row.saved !== true || row.draftDiscarded !== true ||
      typeof row.contentSha256 !== 'string' || !SHA256.test(row.contentSha256) ||
      !(row.backupFile === null || (typeof row.backupFile === 'string' &&
        CONFIG_BACKUP_FILE.test(row.backupFile)))) {
    throw new Error('Invalid save result');
  }
  return { saved: true, contentSha256: row.contentSha256,
    backupFile: row.backupFile as string | null, draftDiscarded: true };
}

function decodeRestoreResult(value: unknown): ConfigRestoreResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid restore result');
  const row = value as Record<string, unknown>;
  if (row.restored !== true || typeof row.contentSha256 !== 'string' || !SHA256.test(row.contentSha256) ||
      !(row.backupFile === null || (typeof row.backupFile === 'string' &&
        CONFIG_BACKUP_FILE.test(row.backupFile)))) {
    throw new Error('Invalid restore result');
  }
  return { restored: true, contentSha256: row.contentSha256,
    backupFile: row.backupFile as string | null };
}

function configDraftPath(projectId: string, suffix = ''): string {
  if (!UUID.test(projectId)) throw new ApiError('项目 ID 无效', 400);
  return `/api/projects/${projectId}/configuration${suffix}`;
}

/** One write-ish call to the CP2 routes: refusals come back as ApiError with the fixed reason. */
async function configDraftRequest<T>(
  path: string, method: 'POST' | 'PUT' | 'DELETE', body: unknown, decode: (value: unknown) => T,
  signal?: AbortSignal,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method, signal, cache: 'no-store',
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (!response.ok) {
    let reason = '';
    try {
      const payload = (await response.json()) as { reason?: unknown } | null;
      if (typeof payload?.reason === 'string' && CONFIG_REFUSAL_REASONS.has(payload.reason)) {
        reason = payload.reason;
      }
    } catch { /* the failure is the status */ }
    if (reason) throw new ApiError(CONFIG_REFUSAL_MESSAGES[reason as ConfigDraftRefusalReason], response.status,
      reason);
    throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
  }
  if (response.status === 204) return undefined as T;
  let json: unknown;
  try { json = await response.json(); }
  catch { throw new ApiError('API 返回无效 JSON', response.status); }
  try { return decode(json); }
  catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('API 返回的数据结构不正确', response.status);
  }
}

async function configDraftRead<T>(path: string, decode: (value: unknown) => T, signal?: AbortSignal): Promise<T> {
  try {
    return await requestJson(path, decode, signal);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      throw new ApiError(CONFIG_REFUSAL_MESSAGES.no_draft, 404, 'no_draft');
    }
    throw error;
  }
}

export function getConfigDraft(projectId: string, signal?: AbortSignal): Promise<ConfigDraftView> {
  return configDraftRead(configDraftPath(projectId, '/draft'),
    value => {
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          !(value as { draft?: unknown }).draft) throw new Error('Invalid draft answer');
      return decodeConfigDraft((value as { draft: unknown }).draft);
    }, signal);
}

export function createConfigDraft(
  projectId: string, content: Record<string, unknown>, signal?: AbortSignal,
): Promise<ConfigDraftView> {
  return configDraftRequest(configDraftPath(projectId, '/draft'), 'POST', { content },
    value => decodeConfigDraft((value as { draft: unknown }).draft), signal);
}

export function updateConfigDraft(
  projectId: string, input: { content: Record<string, unknown>; expectedRevision: number }, signal?: AbortSignal,
): Promise<ConfigDraftView> {
  return configDraftRequest(configDraftPath(projectId, '/draft'), 'PUT', input,
    value => decodeConfigDraft((value as { draft: unknown }).draft), signal);
}

export async function discardConfigDraft(projectId: string, signal?: AbortSignal): Promise<void> {
  try {
    await configDraftRequest(configDraftPath(projectId, '/draft'), 'DELETE', undefined,
      () => undefined, signal);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      throw new ApiError(CONFIG_REFUSAL_MESSAGES.no_draft, 404, 'no_draft');
    }
    throw error;
  }
}

export function getConfigDiff(projectId: string, signal?: AbortSignal): Promise<ConfigDiffView> {
  return configDraftRead(configDraftPath(projectId, '/diff'),
    value => {
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          !(value as { diff?: unknown }).diff) throw new Error('Invalid diff answer');
      return decodeConfigDiff((value as { diff: unknown }).diff);
    }, signal);
}

/** The controlled save. Refusals (protection/format/conflict) carry their fixed reason on the ApiError. */
export function saveConfiguration(projectId: string, signal?: AbortSignal): Promise<ConfigSaveResult> {
  return configDraftRequest(configDraftPath(projectId, '/save'), 'POST', {}, decodeSaveResult, signal);
}

export function getConfigBackups(projectId: string, signal?: AbortSignal): Promise<ConfigBackupListView> {
  return configDraftRead(configDraftPath(projectId, '/backups'), decodeBackupList, signal);
}

export function restoreConfiguration(
  projectId: string, input: { timestamp: number; expectedContentSha256: string }, signal?: AbortSignal,
): Promise<ConfigRestoreResult> {
  if (!Number.isSafeInteger(input.timestamp) || input.timestamp <= 0 ||
      !/^[0-9a-f]{64}$/.test(input.expectedContentSha256)) {
    return Promise.reject(new ApiError('请选择有效备份并先读取备份列表', 400));
  }
  return configDraftRequest(configDraftPath(projectId, '/restore'), 'POST', input, decodeRestoreResult, signal);
}

/* ---------------- REQ-51 the configuration write audit trail on the page ---------------- */

/** One audit row of the write trail, exactly the fields the read-only route answers (no path, no credential). */
export interface ConfigAuditEventView {
  id: string;
  scope: 'project' | 'global';
  operation: 'save' | 'restore';
  result: 'succeeded' | 'refused';
  reason: string | null;
  content_sha256: string;
  backup_file: string | null;
  actor: string;
  created_at: string;
}

function decodeAuditEvent(value: unknown): ConfigAuditEventView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid audit event');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !UUID.test(row.id) ||
      (row.scope !== 'project' && row.scope !== 'global') ||
      (row.operation !== 'save' && row.operation !== 'restore') ||
      (row.result !== 'succeeded' && row.result !== 'refused') ||
      !(row.reason === null || typeof row.reason === 'string') ||
      typeof row.content_sha256 !== 'string' || !SHA256.test(row.content_sha256) ||
      !(row.backup_file === null || typeof row.backup_file === 'string') ||
      typeof row.actor !== 'string' || row.actor === '' ||
      typeof row.created_at !== 'string' || row.created_at === '') {
    throw new Error('Invalid audit event');
  }
  return {
    id: row.id, scope: row.scope, operation: row.operation, result: row.result,
    reason: row.reason as string | null, content_sha256: row.content_sha256,
    backup_file: row.backup_file as string | null, actor: row.actor, created_at: row.created_at,
  };
}

/** The project scope's write-audit trail, oldest first: the list the settings panel shows above the draft. */
export function listConfigAuditEvents(projectId: string, signal?: AbortSignal): Promise<ConfigAuditEventView[]> {
  return requestJson(configDraftPath(projectId, '/events'), value => {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        !Array.isArray((value as { events?: unknown }).events)) {
      throw new Error('Invalid audit trail');
    }
    return ((value as { events: unknown[] }).events).map(decodeAuditEvent);
  }, signal);
}

/* ---------------- REQ-35 (WB-026 CP3) MCP liveness probe, host layer, read-only ---------------- */

/**
 * The host-layer states of a configured MCP server, exactly the five @opencode/schema 2.2.7 names. This
 * is what the OpenCode server itself reports; it is never derived from configuration text — that other
 * state lives in the CP1 scan and the two are presented side by side, never merged.
 */
export type McpHostStatus = 'connected' | 'pending' | 'disabled' | 'failed' | 'needs_auth';

export interface McpProbeServerView {
  name: string;
  status: McpHostStatus;
}

/** The fixed boundary declarations the API stamps on every probe answer. */
export interface McpProbeDeclarationsView {
  mode: string;
  hostLayer: string;
  configDerivedState: string;
  processEffects: string;
  commandExecution: string;
  credentials: string;
  notice: string;
}

export interface McpProbeView {
  /** True only when this Workbench process holds the project's OpenCode server right now. */
  held: boolean;
  reason: 'held' | 'no_server' | 'host_query_failed';
  /** The host's own per-entry status kinds. Null unless `held`; the API sends no error text here. */
  servers: McpProbeServerView[] | null;
  declarations: McpProbeDeclarationsView;
}

const MCP_HOST_STATUSES = new Set<McpHostStatus>(['connected', 'pending', 'disabled', 'failed', 'needs_auth']);

function decodeMcpProbe(value: unknown): McpProbeView {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('probe' in value)) {
    throw new Error('Invalid probe answer');
  }
  const row = (value as { probe: unknown }).probe as Record<string, unknown>;
  if (typeof row.held !== 'boolean' ||
      !(row.reason === 'held' || row.reason === 'no_server' || row.reason === 'host_query_failed')) {
    throw new Error('Invalid probe answer');
  }
  let servers: McpProbeServerView[] | null = null;
  if (row.servers !== null) {
    if (!Array.isArray(row.servers)) throw new Error('Invalid probe answer');
    servers = row.servers.map((item): McpProbeServerView => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid probe answer');
      const entry = item as Record<string, unknown>;
      if (typeof entry.name !== 'string' || !entry.name ||
          typeof entry.status !== 'string' || !MCP_HOST_STATUSES.has(entry.status as McpHostStatus)) {
        throw new Error('Invalid probe answer');
      }
      return { name: entry.name, status: entry.status as McpHostStatus };
    });
  }
  const declarations = row.declarations;
  if (!declarations || typeof declarations !== 'object' || Array.isArray(declarations)) {
    throw new Error('Invalid probe answer');
  }
  const boundary = declarations as Record<string, unknown>;
  // The boundary is the contract: a probe that does not declare itself read-only and side-effect free
  // is not the probe this page agreed to render.
  if (boundary.mode !== 'read_only' || boundary.hostLayer !== 'opencode_mcp_list' ||
      boundary.configDerivedState !== 'separate_surface' || boundary.processEffects !== 'none' ||
      boundary.commandExecution !== 'none' || boundary.credentials !== 'none' ||
      typeof boundary.notice !== 'string' || !boundary.notice.trim()) {
    throw new Error('Invalid probe answer');
  }
  return {
    held: row.held, reason: row.reason, servers,
    declarations: {
      mode: boundary.mode as string, hostLayer: boundary.hostLayer as string,
      configDerivedState: boundary.configDerivedState as string, processEffects: boundary.processEffects as string,
      commandExecution: boundary.commandExecution as string, credentials: boundary.credentials as string,
      notice: boundary.notice as string,
    },
  };
}

/** The read-only host-layer probe. No project path is sent; no body exists to send. */
export function getMcpProbe(projectId: string, signal?: AbortSignal): Promise<McpProbeView> {
  if (!UUID.test(projectId)) return Promise.reject(new ApiError('项目 ID 无效', 400));
  return requestJson(`/api/projects/${projectId}/configuration/mcp-probe`, decodeMcpProbe, signal);
}

/* ------------- REQ-27 (WB-027 CP2) workflow designer drafts / publish / preview ------------- */

/**
 * The designer's HTTP client: the draft CRUD with its CAS revision, the publish, the read-only preview,
 * the current-version pointer with its rollback and the versioned envelope. The contract is strict like
 * every other panel's — nothing unvalidated reaches a render — and the refusals carry the same fixed
 * Chinese wordings the CONFIG_REFUSAL_MESSAGES precedent established: codes are the contract, never
 * displayed raw.
 */

export interface WorkflowDraftView {
  id: string;
  name: string;
  /** The draft's own project binding (D4): the default source of the publish/preview environment facts. */
  project_id: string | null;
  document: { steps: unknown[] };
  revision: number;
  actor: string;
  created_at: string;
  updated_at: string;
}

export interface WorkflowPointerView {
  name: string;
  definition_id: string;
  published_at: string;
  actor: string;
  definition: WorkflowDefinitionView;
}

export interface WorkflowPublishResultView {
  definition: WorkflowDefinitionView;
  pointer: WorkflowPointerView;
  replayed: boolean;
}

export type WorkflowPreviewValidation =
  | { valid: true; order: string[] }
  | { valid: false; errors: string[] };

export interface WorkflowPreviewView {
  validation: WorkflowPreviewValidation;
  order: string[];
}

export interface WorkflowEnvelopeView {
  format: string;
  version: number;
  name: string;
  document: { steps: unknown[] };
  document_sha256: string;
}

/** The itemized publish/validation refusal: the list is what the preview drawer and the sidebar locate nodes by. */
export class WorkflowDefinitionErrorsError extends ApiError {
  constructor(readonly errors: string[]) {
    super('发布校验未通过，逐项错误见清单', 400, 'invalid_definition');
    this.name = 'WorkflowDefinitionErrorsError';
  }
}

/** The fixed refusal wordings of the designer routes (codes are the contract, never displayed raw). */
export const DESIGNER_REFUSAL_MESSAGES = {
  draft_conflict: '草稿已被其他操作修改，请刷新草稿后重试',
  pointer_conflict: '发布指针已被其他操作修改，请刷新后重试',
  invalid_definition: '发布校验未通过，逐项错误见清单',
  not_found: '草稿或工作流不存在',
} as const;

export type DesignerRefusalReason = keyof typeof DESIGNER_REFUSAL_MESSAGES;

const WORKFLOW_NAME_PATTERN = /^[a-z0-9][a-z0-9-_]{1,63}$/;
const ENVELOPE_FORMAT = 'hulane.workflow-envelope';

function decodeDraft(value: unknown): WorkflowDraftView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid draft');
  const row = value as Record<string, unknown>;
  const documentJson = row.document_json;
  if (typeof row.id !== 'string' || !UUID.test(row.id) ||
      typeof row.name !== 'string' || !WORKFLOW_NAME_PATTERN.test(row.name) ||
      !(row.project_id === null || (typeof row.project_id === 'string' && UUID.test(row.project_id))) ||
      typeof documentJson !== 'string' ||
      !Number.isSafeInteger(row.revision) || (row.revision as number) < 1 ||
      typeof row.actor !== 'string' || !row.actor ||
      typeof row.created_at !== 'string' || !row.created_at ||
      typeof row.updated_at !== 'string' || !row.updated_at) {
    throw new Error('Invalid draft');
  }
  let document: unknown;
  try { document = JSON.parse(documentJson); }
  catch { throw new Error('Invalid draft'); }
  if (!document || typeof document !== 'object' || Array.isArray(document) ||
      !Array.isArray((document as { steps?: unknown }).steps)) {
    throw new Error('Invalid draft');
  }
  return {
    id: row.id as string, name: row.name as string, project_id: row.project_id as string | null,
    document: document as { steps: unknown[] }, revision: row.revision as number,
    actor: row.actor as string, created_at: row.created_at as string, updated_at: row.updated_at as string,
  };
}

function decodePointer(value: unknown, name?: string, fallbackDefinition?: WorkflowDefinitionView): WorkflowPointerView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid pointer');
  const row = value as Record<string, unknown>;
  if (typeof row.name !== 'string' || !WORKFLOW_NAME_PATTERN.test(row.name) ||
      typeof row.definition_id !== 'string' || !UUID.test(row.definition_id) ||
      typeof row.published_at !== 'string' || !row.published_at ||
      typeof row.actor !== 'string' || !row.actor) {
    throw new Error('Invalid pointer');
  }
  if (name !== undefined && row.name !== name) throw new Error('Invalid pointer');
  // The publish result's pointer row carries no embedded definition (the repository's raw pointer);
  // the published definition rides beside it, so the caller's fallback fills it in. The manifest
  // route embeds it, and there the embedded one is required.
  if (fallbackDefinition === undefined && row.definition === undefined) {
    throw new Error('Invalid pointer');
  }
  return {
    name: row.name as string, definition_id: row.definition_id as string,
    published_at: row.published_at as string, actor: row.actor as string,
    definition: fallbackDefinition ?? decodeDefinitionView(row.definition),
  };
}

function decodePublishResult(value: unknown): WorkflowPublishResultView {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      typeof (value as { replayed?: unknown }).replayed !== 'boolean') {
    throw new Error('Invalid publish result');
  }
  const row = value as Record<string, unknown>;
  const definition = decodeDefinitionView(row.definition);
  return {
    definition,
    pointer: decodePointer(row.pointer, undefined, definition),
    replayed: row.replayed as boolean,
  };
}

function decodePreview(value: unknown): WorkflowPreviewView {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !(value as { validation?: unknown }).validation) throw new Error('Invalid preview');
  const row = value as Record<string, unknown>;
  const validation = row.validation as Record<string, unknown>;
  if (validation.valid === true) {
    if (!Array.isArray(row.order) || row.order.some(item => typeof item !== 'string')) {
      throw new Error('Invalid preview');
    }
    return { validation: { valid: true, order: row.order as string[] }, order: row.order as string[] };
  }
  if (validation.valid === false) {
    if (!Array.isArray(validation.errors) || validation.errors.some(item => typeof item !== 'string')) {
      throw new Error('Invalid preview');
    }
    return { validation: { valid: false, errors: validation.errors as string[] }, order: [] };
  }
  throw new Error('Invalid preview');
}

function decodeEnvelope(value: unknown): WorkflowEnvelopeView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid envelope');
  const row = value as Record<string, unknown>;
  const document = row.document;
  if (row.format !== ENVELOPE_FORMAT || row.version !== 1 ||
      typeof row.name !== 'string' || !WORKFLOW_NAME_PATTERN.test(row.name) ||
      !document || typeof document !== 'object' || Array.isArray(document) ||
      !Array.isArray((document as { steps?: unknown }).steps) ||
      typeof row.document_sha256 !== 'string' || !SHA256.test(row.document_sha256)) {
    throw new Error('Invalid envelope');
  }
  return {
    format: row.format as string, version: 1, name: row.name as string,
    document: document as { steps: unknown[] }, document_sha256: row.document_sha256 as string,
  };
}

/** One write-ish call to the designer routes; refusals come back as ApiError with the fixed wording. */
async function designerRequest<T>(
  path: string, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', body: unknown, decode: (value: unknown) => T,
  signal?: AbortSignal,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method, signal, cache: 'no-store',
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (!response.ok) {
    let described = '';
    let errors: string[] | null = null;
    try {
      const payload = (await response.json()) as { error?: unknown; errors?: unknown } | null;
      if (typeof payload?.error === 'string' && payload.error.trim() !== '') described = payload.error;
      if (Array.isArray(payload?.errors) && payload.errors.every(item => typeof item === 'string')) {
        errors = payload.errors as string[];
      }
    } catch { /* the failure is the status */ }
    if (response.status === 409) {
      throw new ApiError(DESIGNER_REFUSAL_MESSAGES.draft_conflict, 409, 'draft_conflict');
    }
    if (response.status === 404) throw new ApiError(DESIGNER_REFUSAL_MESSAGES.not_found, 404, 'not_found');
    if (errors !== null && errors.length > 0) throw new WorkflowDefinitionErrorsError(errors);
    if (described) throw new ApiError(described, response.status);
    throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
  }
  if (response.status === 204) return undefined as T;
  let json: unknown;
  try { json = await response.json(); }
  catch { throw new ApiError('API 返回无效 JSON', response.status); }
  try { return decode(json); }
  catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('API 返回的数据结构不正确', response.status);
  }
}

const DESIGNER_BASE = '/api/workflows/designer';

export function listDesignerDrafts(signal?: AbortSignal): Promise<WorkflowDraftView[]> {
  return requestJson(`${DESIGNER_BASE}/drafts`, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { drafts?: unknown }).drafts)) {
      throw new Error('Invalid drafts list');
    }
    const ids = new Set<string>();
    return ((value as { drafts: unknown[] }).drafts).map((item: unknown) => {
      const draft = decodeDraft(item);
      if (ids.has(draft.id)) throw new Error('Invalid drafts list');
      ids.add(draft.id);
      return draft;
    });
  }, signal);
}

export async function getDesignerDraft(draftId: string, signal?: AbortSignal): Promise<WorkflowDraftView> {
  if (!UUID.test(draftId)) throw new ApiError('草稿 ID 无效', 400);
  try {
    return await requestJson(`${DESIGNER_BASE}/drafts/${draftId}`, decodeDraft, signal);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      throw new ApiError(DESIGNER_REFUSAL_MESSAGES.not_found, 404, 'not_found');
    }
    throw error;
  }
}

export function createDesignerDraft(
  input: { source: 'blank' | 'template' | 'copy' | 'import'; name?: string;
    projectId?: string | null; document?: unknown; fromDefinitionId?: string; envelope?: unknown },
  signal?: AbortSignal,
): Promise<WorkflowDraftView> {
  return designerRequest(`${DESIGNER_BASE}/drafts`, 'POST', { actor: 'web', ...input },
    decodeDraft, signal);
}

export function updateDesignerDraft(
  draftId: string, document: unknown, expectedRevision: number, signal?: AbortSignal,
): Promise<WorkflowDraftView> {
  if (!UUID.test(draftId)) return Promise.reject(new ApiError('草稿 ID 无效', 400));
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return Promise.reject(new ApiError(DESIGNER_REFUSAL_MESSAGES.draft_conflict, 409, 'draft_conflict'));
  }
  return designerRequest(`${DESIGNER_BASE}/drafts/${draftId}`, 'PATCH',
    { document, revision: expectedRevision, actor: 'web' }, decodeDraft, signal);
}

export async function deleteDesignerDraft(draftId: string, signal?: AbortSignal): Promise<void> {
  if (!UUID.test(draftId)) throw new ApiError('草稿 ID 无效', 400);
  await designerRequest(`${DESIGNER_BASE}/drafts/${draftId}`, 'DELETE', undefined, () => undefined, signal);
}

/** Publishes a draft. The 400 itemized case arrives as WorkflowDefinitionErrorsError (the list rides along). */
export function publishDesignerDraft(
  draftId: string, input: { expectedRevision?: number; projectId?: string } = {}, signal?: AbortSignal,
): Promise<WorkflowPublishResultView> {
  if (!UUID.test(draftId)) return Promise.reject(new ApiError('草稿 ID 无效', 400));
  return designerRequest(`${DESIGNER_BASE}/drafts/${draftId}/publish`, 'POST',
    { actor: 'web', ...input }, decodePublishResult, signal);
}

/** The read-only preview: always 200, the validation result plus the advance order, zero side effects. */
export function previewDesignerDraft(
  draftId: string, input: { projectId?: string } = {}, signal?: AbortSignal,
): Promise<WorkflowPreviewView> {
  if (!UUID.test(draftId)) return Promise.reject(new ApiError('草稿 ID 无效', 400));
  return designerRequest(`${DESIGNER_BASE}/drafts/${draftId}/preview`, 'POST',
    { ...input }, decodePreview, signal);
}

/** Every current-version pointer: the start face's and the template library's published manifest. */
export function listPublishedWorkflows(signal?: AbortSignal): Promise<WorkflowPointerView[]> {
  return requestJson(`${DESIGNER_BASE}/published`, (value) => {
    if (!value || typeof value !== 'object' || !Array.isArray((value as { published?: unknown }).published)) {
      throw new Error('Invalid published list');
    }
    const names = new Set<string>();
    return ((value as { published: unknown[] }).published).map((item: unknown) => {
      const pointer = decodePointer(item);
      if (names.has(pointer.name)) throw new Error('Invalid published list');
      names.add(pointer.name);
      return pointer;
    });
  }, signal);
}

export function getPublishedWorkflow(name: string, signal?: AbortSignal): Promise<WorkflowPointerView> {
  if (!WORKFLOW_NAME_PATTERN.test(name)) return Promise.reject(new ApiError('工作流名称无效', 400));
  return requestJson(`${DESIGNER_BASE}/published/${name}`, value => decodePointer(value, name), signal)
    .catch(error => {
      if (error instanceof ApiError && error.status === 404) {
        throw new ApiError('工作流未发布', 404);
      }
      throw error;
    });
}

export function rollbackDesignerWorkflow(
  name: string, input: { expectedDefinitionId?: string; toDefinitionId?: string } = {}, signal?: AbortSignal,
): Promise<WorkflowPointerView> {
  if (!WORKFLOW_NAME_PATTERN.test(name)) return Promise.reject(new ApiError('工作流名称无效', 400));
  return designerRequest(`${DESIGNER_BASE}/published/${name}/rollback`, 'POST',
    { actor: 'web', ...input }, value => decodePointer(value, name), signal);
}

export function exportDesignerDefinition(definitionId: string, signal?: AbortSignal): Promise<WorkflowEnvelopeView> {
  if (!UUID.test(definitionId)) return Promise.reject(new ApiError('定义 ID 无效', 400));
  return designerRequest(`${DESIGNER_BASE}/definitions/${definitionId}/export`, 'POST',
    { actor: 'web' }, decodeEnvelope, signal);
}

export function importDesignerEnvelope(
  envelope: unknown, input: { projectId?: string | null } = {}, signal?: AbortSignal,
): Promise<WorkflowDraftView> {
  return designerRequest(`${DESIGNER_BASE}/imports`, 'POST',
    { envelope, actor: 'web', ...input }, decodeDraft, signal);
}

/* ------------------- REQ-48 the execution domain's cleanup ------------------ */

/**
 * The REQ-47 cleanup channels (15 DELETE endpoints over 8 resources), as the page calls them: one-row deletes
 * answer 204 and settle; batch purges answer 200 `{ deleted: n }` and answer the count. Every ask names its
 * actor `web` (the scheduler action's precedent), a malformed id never leaves the page, and a 409 refusal's
 * `reason` is said in the page's words — the same mapping idea the project registration's REJECTIONS keeps.
 */
const CLEANUP_REFUSALS: Record<string, string> = {
  job_state: '仅终态作业（已成功/已失败/已取消）可删除；进行中的作业请先取消',
  run_state: '仅终态运行（已完成/已失败/已取消）可删除；进行中的运行不会被清理',
  approval_channel: '待批审批不能删除：删除不是决策，请在受控通道批准或拒绝',
  approval_replay: '已批准的审批不能删除：它是运行重放与审计的依据',
  test_run_state: '执行中的套件运行不能删除，请等它结束',
  scheduler_state: '仅终态调度任务（失败/已取消/完成）可删除；进行中的任务不会被清理',
  workspace_state: '仅已移除的工作区记录可删除；活动工作区请走受控清理流程',
  // The REQ-49 requirement-domain deletes (REQ-50 puts them on the page): a refusal's reason is said here.
  requirement_status: '仅已归档需求可删除，请先在需求详情归档',
  execution_domain: '需求仍有关联执行工作项，请先在工作流中心删除对应工作项',
  subtask_binding: '分析被子任务绑定，请先删除整条需求',
  // The REQ-51 audit/designer/session deletes: a refusal's reason is said here too.
  run_reference: '存在引用该定义的运行，请先在执行监控删除对应运行',
  server_holds_session: '本进程持有该项目的 OpenCode 服务，请先停止服务再删除会话',
  // The REQ-49 work-item delete guards' live pointers (BUG-53 closes the REQ-50 review note):
  // each one points at the workflow center first, then the delete.
  workspace_active: '工作区尚未清理：请先在工作流中心走确认清理流程，再删除工作项',
  scheduler_active: '存在活跃调度任务：请先在工作流中心删除或取消对应调度任务',
  run_active: '存在非终态运行：请等待运行结束或取消后再删除工作项',
};

/** One cleanup DELETE: settles to the response when the API accepted it, or throws the refusal in words. */
async function cleanupSend(path: string, signal?: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'DELETE', signal, cache: 'no-store', headers: { Accept: 'application/json' },
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('无法连接本地 API，请确认服务已启动');
  }
  if (response.ok) return response;
  let described = '';
  let reason = '';
  try {
    const payload = (await response.json()) as { error?: unknown; reason?: unknown } | null;
    if (typeof payload?.error === 'string') described = payload.error;
    if (typeof payload?.reason === 'string') reason = payload.reason;
  } catch { /* the failure is the status */ }
  if (reason !== '' && Object.hasOwn(CLEANUP_REFUSALS, reason)) {
    throw new ApiError(CLEANUP_REFUSALS[reason]!, response.status, reason);
  }
  if (response.status === 404) throw new ApiError('记录不存在或已被删除', 404);
  if (described) throw new ApiError(described, response.status);
  throw new ApiError(`API 请求失败：HTTP ${response.status}`, response.status);
}

/** One row's delete: the API answers 204 and nothing else. */
async function cleanupRow(path: string, signal?: AbortSignal): Promise<void> {
  const response = await cleanupSend(path, signal);
  if (response.status !== 204) throw new ApiError('API 返回意外的删除结果', response.status);
}

/** One batch purge: the answer names how many rows left the store. */
async function cleanupBatch(path: string, signal?: AbortSignal): Promise<number> {
  const response = await cleanupSend(path, signal);
  let payload: unknown;
  try { payload = await response.json(); }
  catch { throw new ApiError('API 返回无效 JSON', response.status); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ApiError('API 返回的数据结构不正确', response.status);
  }
  const deleted = (payload as { deleted?: unknown }).deleted;
  if (!Number.isSafeInteger(deleted) || (deleted as number) < 0) {
    throw new ApiError('API 返回的数据结构不正确', response.status);
  }
  return deleted as number;
}

const cleanupGuard = (id: string, what: string): void => {
  if (!UUID.test(id)) throw new ApiError(`${what} ID 无效`, 400);
};

const cleanupBefore = (before: string): string => {
  if (before.trim() === '') throw new ApiError('清理时间无效：before 必须是 ISO 时刻', 400);
  return encodeURIComponent(before);
};

/* ----------------------------------- jobs ---------------------------------- */

/** Deletes one terminal job: its attempts and event stream cascade; a live job is the API's 409 refusal. */
export async function deleteJob(jobId: string, signal?: AbortSignal): Promise<void> {
  cleanupGuard(jobId, '任务');
  await cleanupRow(`/api/jobs/${jobId}?actor=${WEB_ACTOR}`, signal);
}

/** Purges every terminal job that occurred before `before` (state=terminal); the answer counts the rows. */
export async function purgeJobs(before: string, signal?: AbortSignal): Promise<number> {
  return await cleanupBatch(`/api/jobs?state=terminal&before=${cleanupBefore(before)}&actor=${WEB_ACTOR}`, signal);
}

/* ------------------------------- workflow runs ------------------------------ */

/** Deletes one terminal run: the API unbinds every RESTRICT reference in one transaction; a live run is 409. */
export async function deleteWorkflowRun(runId: string, signal?: AbortSignal): Promise<void> {
  cleanupGuard(runId, '运行');
  await cleanupRow(`/api/workflows/runs/${runId}?actor=${WEB_ACTOR}`, signal);
}

/** Purges every terminal run that occurred before `before` (state=terminal). */
export async function purgeWorkflowRuns(before: string, signal?: AbortSignal): Promise<number> {
  return await cleanupBatch(`/api/workflows/runs?state=terminal&before=${cleanupBefore(before)}&actor=${WEB_ACTOR}`, signal);
}

/* --------------------------------- approvals -------------------------------- */

/** Deletes one decided approval row (rejected/revoked); requested and approved rows are 409 refusals. */
export async function deleteApproval(approvalId: string, signal?: AbortSignal): Promise<void> {
  cleanupGuard(approvalId, '审批');
  await cleanupRow(`/api/approvals/${approvalId}?actor=${WEB_ACTOR}`, signal);
}

/** Purges the rejected and revoked approvals that occurred before `before`; requested never enters the set. */
export async function purgeApprovals(before: string, signal?: AbortSignal): Promise<number> {
  return await cleanupBatch(`/api/approvals?decision=rejected,revoked&before=${cleanupBefore(before)}&actor=${WEB_ACTOR}`, signal);
}

/* ------------------------------ execution events ----------------------------- */

/** Purges the execution events that occurred before `before`; there is deliberately no single-event delete. */
export async function purgeExecutionEvents(before: string, signal?: AbortSignal): Promise<number> {
  return await cleanupBatch(`/api/execution-events?before=${cleanupBefore(before)}&actor=${WEB_ACTOR}`, signal);
}

/* --------------------------------- test runs --------------------------------- */

/** Deletes one finished test run: its case rows cascade and the report directory is removed; a live run is 409. */
export async function deleteTestRun(id: string, signal?: AbortSignal): Promise<void> {
  cleanupGuard(id, '运行');
  await cleanupRow(`/api/test-runs/${id}?actor=${WEB_ACTOR}`, signal);
}

/** Purges every finished test run that occurred before `before`; running rows never enter the set. */
export async function purgeTestRuns(before: string, signal?: AbortSignal): Promise<number> {
  return await cleanupBatch(`/api/test-runs?before=${cleanupBefore(before)}&actor=${WEB_ACTOR}`, signal);
}

/* ------------------------------- scheduler tasks ------------------------------ */

/** Deletes one terminal scheduler task: its decision events cascade; an active task is a 409 refusal. */
export async function deleteSchedulerTask(taskId: string, signal?: AbortSignal): Promise<void> {
  cleanupGuard(taskId, '调度任务');
  await cleanupRow(`/api/scheduler/tasks/${taskId}?actor=${WEB_ACTOR}`, signal);
}

/** Purges every terminal scheduler task that occurred before `before` (state=terminal). */
export async function purgeSchedulerTasks(before: string, signal?: AbortSignal): Promise<number> {
  return await cleanupBatch(`/api/scheduler/tasks?state=terminal&before=${cleanupBefore(before)}&actor=${WEB_ACTOR}`, signal);
}

/* ----------------------------- recovery operations ---------------------------- */

/** Deletes one recovery finding in any status — open included, by the owner's all-resources-deletable ruling. */
export async function deleteRecoveryOperation(operationId: string, signal?: AbortSignal): Promise<void> {
  cleanupGuard(operationId, '恢复发现');
  await cleanupRow(`/api/recovery/operations/${operationId}?actor=${WEB_ACTOR}`, signal);
}

/** Purges the disposed findings (resolved/dismissed) that occurred before `before`; open rows never enter it. */
export async function purgeRecoveryOperations(before: string, signal?: AbortSignal): Promise<number> {
  return await cleanupBatch(`/api/recovery/operations?status=resolved,dismissed&before=${cleanupBefore(before)}&actor=${WEB_ACTOR}`, signal);
}

/* --------------------------------- workspaces --------------------------------- */

/** Deletes one removed workspace mapping row; an active row is a 409 pointing at the controlled cleanup flow. */
export async function deleteWorkspace(id: string, signal?: AbortSignal): Promise<void> {
  cleanupGuard(id, '工作区');
  await cleanupRow(`/api/workspaces/${id}?actor=${WEB_ACTOR}`, signal);
}

/** Purges the removed workspace rows that occurred before `before` (state=removed); the disk is never touched. */
export async function purgeWorkspaces(before: string, signal?: AbortSignal): Promise<number> {
  return await cleanupBatch(`/api/workspaces?state=removed&before=${cleanupBefore(before)}&actor=${WEB_ACTOR}`, signal);
}

/* ----------------------- REQ-50 the requirement domain's deletes ----------------------- */

/**
 * The REQ-49 requirement-domain deletes as the page calls them (REQ-50): one ask answers 204 and settles,
 * names its actor `web`, never sends a malformed id, and a 409 refusal's `reason` is said in the page's words
 * through the same CLEANUP_REFUSALS mapping the execution domain's cleanup keeps.
 */

/** Deletes one whole archived requirement — versions, diffs, analyses, subtasks, links and acceptance cascade. */
export async function deleteRequirement(id: string, signal?: AbortSignal): Promise<void> {
  cleanupGuard(id, '需求');
  await cleanupRow(`/api/requirements/${id}?actor=${WEB_ACTOR}`, signal);
}

/** Deletes one execution work item with its terminal residue — runs, scheduler rows, mappings, edges. */
export async function deleteWorkItem(id: string, signal?: AbortSignal): Promise<void> {
  cleanupGuard(id, '工作项');
  await cleanupRow(`/api/work-items/${id}?actor=${WEB_ACTOR}`, signal);
}

/** Deletes one impact analysis; its candidates cascade and a subtask-bound analysis is a 409 refusal. */
export async function deleteImpactAnalysis(requirementId: string, analysisId: string, signal?: AbortSignal): Promise<void> {
  cleanupGuard(requirementId, '需求');
  cleanupGuard(analysisId, '分析');
  await cleanupRow(`/api/requirements/${requirementId}/impact/${analysisId}?actor=${WEB_ACTOR}`, signal);
}

/* ------------------- REQ-51 the audit/designer/session deletes ------------------- */

/**
 * The REQ-51 deletes as the pages call them: the configuration audit trail's project-scope purge answers
 * 200 `{ deleted: n }` and answers the count, the published-definition delete and the recorded-session
 * delete answer 204 and settle. Every ask names its actor `web`, a malformed id or name never leaves the
 * page, and a 409 refusal's reason (`run_reference`, `server_holds_session`) is said in the page's words
 * through the same CLEANUP_REFUSALS mapping the execution domain's cleanup keeps.
 */

/** Purges the project-scope audit rows that occurred before `before`; `global` rows and the disk stay. */
export async function purgeConfigAuditEvents(projectId: string, before: string, signal?: AbortSignal): Promise<number> {
  cleanupGuard(projectId, '项目');
  return await cleanupBatch(
    `/api/projects/${projectId}/configuration/events?before=${cleanupBefore(before)}&actor=${WEB_ACTOR}`, signal);
}

/** Deletes one published workflow name outright — its versions, pointer and publish-chain audit events. */
export async function deletePublishedDefinition(name: string, signal?: AbortSignal): Promise<void> {
  if (!WORKFLOW_NAME_PATTERN.test(name)) throw new ApiError('工作流名称无效', 400);
  await cleanupRow(`${DESIGNER_BASE}/published/${name}?actor=${WEB_ACTOR}`, signal);
}

/** Deletes one recorded session row; a held server refuses first (the row would be re-recorded). */
export async function deleteOpencodeSession(projectId: string, sessionId: string, signal?: AbortSignal): Promise<void> {
  await cleanupRow(`${sessionPath(projectId, sessionId)}?actor=${WEB_ACTOR}`, signal);
}
