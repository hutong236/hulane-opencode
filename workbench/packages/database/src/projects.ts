import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';

export interface Project {
  id: string;
  slug: string;
  name: string;
  repo_root: string;
  default_branch: string;
  revision: number;
  created_at: string;
  updated_at: string;
  /** URL of the `origin` remote without any user name or password; null when the repository has none. */
  remote_url: string | null;
}

export interface NewProject {
  slug: string;
  name: string;
  repoRoot: string;
  defaultBranch?: string;
  remoteUrl?: string | null;
}

/** A capability tag says what a project provides; a dependency tag says what it depends on. */
export type ProjectTagKind = 'capability' | 'dependency';
export interface ProjectTags { capability: string[]; dependency: string[] }

/** The most distinct tags a project has per kind. */
export const PROJECT_TAG_LIMIT = 64;
const TAG_KINDS: readonly ProjectTagKind[] = ['capability', 'dependency'];

/**
 * A tag is one lowercase token of letters, digits, `.`, `_`, `/` and `-`, at most 64 characters long. Spaces around it
 * are removed and a repeat collapses. Anything else is refused with the position of the offender, not its text.
 */
function normalizeTags(tags: ProjectTags): ProjectTags {
  if (!tags || typeof tags !== 'object') throw new Error('Project tags must name both kinds');
  const normalized = { capability: [], dependency: [] } as ProjectTags;
  for (const kind of TAG_KINDS) {
    const values: unknown = tags[kind];
    if (!Array.isArray(values)) throw new Error(`Project tags of kind "${kind}" must be an array`);
    const unique = new Set<string>();
    values.forEach((value: unknown, index: number) => {
      const token = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (!/^[a-z0-9][a-z0-9._/-]{0,63}$/.test(token)) throw new Error(`Invalid project tag at index ${index} of "${kind}"`);
      unique.add(token);
    });
    if (unique.size > PROJECT_TAG_LIMIT) throw new Error(`A project has at most ${PROJECT_TAG_LIMIT} "${kind}" tags`);
    normalized[kind] = [...unique].sort();
  }
  return normalized;
}

const sameTags = (a: ProjectTags, b: ProjectTags) =>
  TAG_KINDS.every(kind => a[kind].length === b[kind].length && a[kind].every(value => b[kind].includes(value)));

export class ProjectRepository {
  constructor(private readonly db: Sqlite.Database) {}

  create(input: NewProject): Project {
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(input.slug)) throw new Error('Invalid project slug');
    if (!input.name.trim()) throw new Error('Project name is required');
    if (!input.repoRoot.startsWith('/')) throw new Error('Repository root must be absolute');
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO projects(id,slug,name,repo_root,default_branch,remote_url,created_at,updated_at)
      VALUES (@id,@slug,@name,@repo_root,@default_branch,@remote_url,@created_at,@updated_at)
    `).run({
      id, slug: input.slug, name: input.name.trim(), repo_root: input.repoRoot,
      default_branch: input.defaultBranch || 'main', remote_url: input.remoteUrl ?? null,
      created_at: now, updated_at: now,
    });
    return this.find(id)!;
  }

  find(id: string): Project | null {
    return (this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Project | undefined) ?? null;
  }

  /** Look up a canonical repository root before registration. The database UNIQUE constraint remains authoritative. */
  findByRoot(repoRoot: string): Project | null {
    return (this.db.prepare('SELECT * FROM projects WHERE repo_root = ?').get(repoRoot) as Project | undefined) ?? null;
  }

  /** Stable ordering for the project registry; no local repository is opened. */
  list(): Project[] {
    return this.db.prepare('SELECT * FROM projects ORDER BY created_at ASC, id ASC').all() as Project[];
  }

  /**
   * Removes the registration row together with the project-scoped execution domain: its jobs (and attempts),
   * execution work items, their workflow runs (steps, events, approvals, gate decisions), the per-project
   * subtask and work-item-link rows, the scheduler tasks, the recovery findings and the workspace mappings,
   * and the dispatch edges into them — all in one transaction, children first. Workspace rows go with the
   * unregister (removed history rows included), and the worktree on disk is not cleaned up: unregistering
   * never touches the filesystem, and refusing to unregister while workspace rows exist would make every
   * project that ever used a workspace impossible to unregister. Bound workflow drafts are unbound
   * (`project_id = NULL`), never deleted: a draft is a global user asset and its project reference is only a
   * publish-time environment seed. Requirement-domain data (requirements, versions, diffs) is never touched:
   * a requirement outlives any one project. Never accesses the repository filesystem.
   */
  delete(id: string): boolean {
    const exists = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(id);
    if (exists === undefined) return false;
    this.db.transaction((): void => {
      // U5 (REQ-34): workflow_drafts.project_id 是 RESTRICT（schema 迁移 20），删除前必须在此事务内
      // 解绑，否则删除带绑定草稿的项目会 500。CASCADE 被明确排除：草稿是全局用户资产，project_id
      // 仅作发布期环境发现种子，静默删除用户草稿违反 fail-closed 取向——解绑保留草稿。
      this.db.prepare('UPDATE workflow_drafts SET project_id = NULL WHERE project_id = ?').run(id);
      // v15/v16/v17 补口：三张对 projects/work_items/jobs/runs 带 RESTRICT 的表，注销时随执行域清除。
      // 三表均带 NOT NULL project_id 且与工作项严格同域（scheduler submit 与 workspace create 均校验），
      // 按 project_id 圈定即完备；先于 jobs / workflow_runs / work_items / projects 删除，
      // 一次性满足全部 RESTRICT 失效顺序（scheduler_tasks.execution_job_id→jobs、
      // recovery_operations.run_id→workflow_runs、work_item_workspaces.work_item_id→work_items）。
      this.db.prepare('DELETE FROM recovery_operations WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM scheduler_tasks WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM work_item_workspaces WHERE project_id = ?').run(id);
      // 项目自己的执行工作项上的审批与运行（含步骤/事件）：先删子表，再删运行
      this.db.prepare(`
        DELETE FROM approvals WHERE run_id IN (
          SELECT id FROM workflow_runs WHERE work_item_id IN (SELECT id FROM work_items WHERE project_id = ?))
      `).run(id);
      // 作业（含尝试记录）先于运行删除：作业的 workflow_run_id 对运行是 RESTRICT
      this.db.prepare('DELETE FROM jobs WHERE project_id = ?').run(id);
      this.db.prepare(`
        DELETE FROM workflow_runs WHERE work_item_id IN (SELECT id FROM work_items WHERE project_id = ?)
      `).run(id);
      // 跨项目交接边：项目离开时，它的出边随之消失，指向它的入边因被依赖方不复存在而一并清除
      this.db.prepare(`
        DELETE FROM work_item_dependencies WHERE work_item_id IN (
          SELECT id FROM work_items WHERE project_id = ?)
          OR depends_on_id IN (SELECT id FROM work_items WHERE project_id = ?)
      `).run(id, id);
      // 每项目工单链接与子任务（依赖/事件/派发边随级联消失）
      this.db.prepare('DELETE FROM requirement_work_item_links WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM requirement_subtasks WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM work_items WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    })();
    return true;
  }

  updateName(id: string, expectedRevision: number, name: string): Project | null {
    if (!name.trim()) throw new Error('Project name is required');
    const result = this.db.prepare(`
      UPDATE projects SET name = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND revision = ?
    `).run(name.trim(), new Date().toISOString(), id, expectedRevision);
    return result.changes === 1 ? this.find(id) : null;
  }

  /** Both kinds of tags of a project, each sorted; null when there is no such project. */
  tags(id: string): ProjectTags | null {
    if (!this.find(id)) return null;
    const tags = { capability: [], dependency: [] } as ProjectTags;
    const rows = this.db.prepare('SELECT kind, value FROM project_tags WHERE project_id = ? ORDER BY kind, value').all(id) as
      Array<{ kind: ProjectTagKind; value: string }>;
    for (const row of rows) tags[row.kind].push(row.value);
    return tags;
  }

  /**
   * Replace both kinds of tags at once. Like a rename, this needs the revision the caller saw, so a stale list never
   * overwrites a newer change, and it raises the revision. Saving the tags that are already stored changes nothing.
   * Returns null when the project does not exist or the revision is stale; nothing is written then.
   */
  updateTags(id: string, expectedRevision: number, tags: ProjectTags): ProjectTags | null {
    const next = normalizeTags(tags);
    return this.db.transaction((): ProjectTags | null => {
      const current = this.tags(id);
      if (!current) return null;
      if (sameTags(current, next)) return current;
      const changed = this.db.prepare(`
        UPDATE projects SET revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?
      `).run(new Date().toISOString(), id, expectedRevision);
      if (changed.changes !== 1) return null;
      this.db.prepare('DELETE FROM project_tags WHERE project_id = ?').run(id);
      const insert = this.db.prepare('INSERT INTO project_tags(project_id, kind, value, created_at) VALUES (?, ?, ?, ?)');
      const now = new Date().toISOString();
      for (const kind of TAG_KINDS) for (const value of next[kind]) insert.run(id, kind, value, now);
      return next;
    }).immediate();
  }

  /** The projects carrying a tag, in registry order. A tag is looked up without regard to case. */
  taggedWith(kind: ProjectTagKind, value: string): Project[] {
    if (!TAG_KINDS.includes(kind)) throw new Error('Invalid project tag kind');
    return this.db.prepare(`
      SELECT p.* FROM projects p
      JOIN project_tags t ON t.project_id = p.id AND t.kind = ? AND t.value = ?
      ORDER BY p.created_at ASC, p.id ASC
    `).all(kind, value.trim().toLowerCase()) as Project[];
  }
}
