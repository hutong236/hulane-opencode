import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';
import { RequirementNotFoundError } from './requirements.js';

export type WorkItemStatus = 'pending_local' | 'synced' | 'conflict';

export interface WorkItemRecord {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  /** The requirement version's content hash: the link alone proves which version it was made for. */
  version_sha256: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  /** The WB-008 subtask this link serves, when it has one; a deleted subtask leaves the link standing. */
  subtask_id: string | null;
  /** One key per intended creation: a retried or restarted sync replays to this row instead of a second one. */
  idempotency_key: string;
  status: WorkItemStatus;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface ExternalWorkItemRef {
  id: string;
  work_item_id: string;
  /** The Hulane side's own local id, `REQ-123` or `BUG-45`, in that repository's numbering. */
  hulane_work_item_id: string;
  github_issue_url: string | null;
  github_issue_number: number | null;
  /** True while the Hulane item exists only locally and its GitHub Issue is not created yet. */
  issue_pending: boolean;
  /** The Hulane status string as the external side last reported it. Read-only evidence, never invented here. */
  external_status: string;
  /** The external state's revision at the last read; the next read compares against it (CAS). */
  external_revision: number;
  last_synced_at: string | null;
  last_verified_at: string | null;
  updated_at: string;
}

export interface WorkItemEvent {
  id: string;
  work_item_id: string;
  actor: string;
  action: 'linked' | 'pending' | 'flush_synced' | 'verified' | 'conflict' | 'conflict_resolved' | 'unlinked';
  detail: Record<string, unknown>;
  created_at: string;
}

export interface WorkItemWithRef {
  item: WorkItemRecord;
  ref: ExternalWorkItemRef | null;
}

/** The row changed since it was read: reload and retry, never overwrite blind. */
export class WorkItemConflictError extends Error {
  constructor(message = 'The work item changed since it was loaded; reload and retry') {
    super(message);
    this.name = 'WorkItemConflictError';
  }
}

interface ItemRow extends Omit<WorkItemRecord, 'project_slug' | 'project_name'> {
  project_slug: string;
  project_name: string;
}

interface RefRow extends Omit<ExternalWorkItemRef, 'issue_pending'> {
  issue_pending: number;
}

interface EventRow extends Omit<WorkItemEvent, 'detail'> {
  detail_json: string;
}

const HULANE_ID = /^(REQ|BUG)-[1-9][0-9]*$/;

function refOf(row: RefRow): ExternalWorkItemRef {
  return { ...row, issue_pending: row.issue_pending === 1 };
}

function eventOf(row: EventRow): WorkItemEvent {
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.detail_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  } catch { /* a corrupted detail reads as empty; the event itself is still served */ }
  return { ...row, detail };
}

const SELECT_ITEM = `
  SELECT w.*, p.slug AS project_slug, p.name AS project_name
  FROM requirement_work_item_links w JOIN projects p ON p.id = w.project_id
`;

/**
 * The Hulane work item links of WB-009: a global requirement version, per project, points at the REQ/BUG work item
 * that lives in that repository's own Hulane state. The external side is only ever read and mirrored here — the
 * workbench never writes `.hulane/state.json`; creation and flush go through hulane's own tools, and the
 * idempotency key is what makes a retry or a restart land on the same row instead of a second ticket. A read that
 * disagrees with the mirror marks the conflict and stops: nothing fakes completion.
 */
export class WorkItemRepository {
  constructor(private readonly db: Sqlite.Database) {}

  /**
   * Links one requirement version's project to a Hulane work item. The idempotency key replays: the same key
   * returns the stored link untouched, whatever the arguments say the second time.
   */
  link(
    requirementId: string, versionId: string, projectId: string,
    input: {
      hulaneWorkItemId: string; idempotencyKey: string;
      subtaskId?: string | null; issuePending?: boolean; externalStatus?: string; externalRevision?: number;
      actor: string;
    },
  ): { link: WorkItemWithRef; created: boolean } {
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length < 8 ||
        input.idempotencyKey.length > 128) {
      throw new Error('An idempotency key is 8–128 characters');
    }
    if (!HULANE_ID.test(input.hulaneWorkItemId)) {
      throw new Error('A Hulane work item id is REQ-123 or BUG-45');
    }
    const stored = this.byIdempotencyKey(input.idempotencyKey);
    if (stored) return { link: stored, created: false };

    const version = this.db.prepare(
      'SELECT id, requirement_id, content_sha256 FROM requirement_versions WHERE id = ?',
    ).get(versionId) as { id: string; requirement_id: string; content_sha256: string } | undefined;
    if (!version || version.requirement_id !== requirementId) throw new RequirementNotFoundError();
    if (!this.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)) {
      throw new Error('Project not found');
    }
    if (input.subtaskId !== undefined && input.subtaskId !== null) {
      const subtask = this.db.prepare(
        'SELECT id, requirement_version_id FROM requirement_subtasks WHERE id = ?',
      ).get(input.subtaskId) as { id: string; requirement_version_id: string } | undefined;
      if (!subtask || subtask.requirement_version_id !== versionId) {
        throw new Error('A subtask link must name a subtask of the same requirement version');
      }
    }
    const now = new Date().toISOString();
    const id = randomUUID();
    const pending = input.issuePending ?? true;
    this.db.transaction((): void => {
      this.db.prepare(`
        INSERT INTO requirement_work_item_links(
          id, requirement_id, requirement_version_id, version_sha256, project_id, subtask_id,
          idempotency_key, status, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(
        id, requirementId, versionId, version.content_sha256, projectId, input.subtaskId ?? null,
        input.idempotencyKey, pending ? 'pending_local' : 'synced', now, now,
      );
      this.db.prepare(`
        INSERT INTO external_work_item_refs(
          id, work_item_id, hulane_work_item_id, issue_pending, external_status, external_revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(randomUUID(), id, input.hulaneWorkItemId, pending ? 1 : 0,
        input.externalStatus ?? '', input.externalRevision ?? 0, now);
      this.db.prepare(`
        INSERT INTO requirement_link_events(id, work_item_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(randomUUID(), id, input.actor, pending ? 'pending' : 'linked',
        JSON.stringify({ hulane_work_item_id: input.hulaneWorkItemId }), now);
    }).immediate();
    return { link: this.find(id)!, created: true };
  }

  find(workItemId: string): WorkItemWithRef | null {
    const item = this.db.prepare(`${SELECT_ITEM} WHERE w.id = ?`).get(workItemId) as ItemRow | undefined;
    if (item === undefined) return null;
    return { item: this.withNames(item), ref: this.refOfItem(workItemId) };
  }

  byIdempotencyKey(idempotencyKey: string): WorkItemWithRef | null {
    const row = this.db.prepare(`${SELECT_ITEM} WHERE w.idempotency_key = ?`).get(idempotencyKey) as
      ItemRow | undefined;
    if (row === undefined) return null;
    return { item: this.withNames(row), ref: this.refOfItem(row.id) };
  }

  /** A requirement's links across its versions, oldest first. */
  list(requirementId: string): WorkItemWithRef[] {
    const rows = this.db.prepare(`${SELECT_ITEM} WHERE w.requirement_id = ?
      ORDER BY w.created_at ASC, w.rowid ASC`).all(requirementId) as ItemRow[];
    return rows.map(row => ({ item: this.withNames(row), ref: this.refOfItem(row.id) }));
  }

  /** One requirement version's links, per project. */
  ofVersion(versionId: string): WorkItemWithRef[] {
    const rows = this.db.prepare(`${SELECT_ITEM} WHERE w.requirement_version_id = ?
      ORDER BY w.created_at ASC, w.rowid ASC`).all(versionId) as ItemRow[];
    return rows.map(row => ({ item: this.withNames(row), ref: this.refOfItem(row.id) }));
  }

  /** The links waiting for their online window: offline-created, no GitHub Issue yet. */
  pendingSync(requirementId?: string): WorkItemWithRef[] {
    const rows = (requirementId === undefined
      ? this.db.prepare(`${SELECT_ITEM} WHERE w.status = 'pending_local' ORDER BY w.created_at ASC, w.rowid ASC`)
      : this.db.prepare(`${SELECT_ITEM} WHERE w.status = 'pending_local' AND w.requirement_id = ?
          ORDER BY w.created_at ASC, w.rowid ASC`)).all(...(requirementId === undefined ? [] : [requirementId])) as
      ItemRow[];
    return rows.map(row => ({ item: this.withNames(row), ref: this.refOfItem(row.id) }));
  }

  /**
   * Records what an online flush produced: the GitHub Issue and the external revision it left behind. The CAS
   * revision is the external state's own — the next read compares against exactly this number.
   */
  recordFlush(
    workItemId: string, expectedRevision: number,
    input: { githubIssueUrl: string; githubIssueNumber: number; externalStatus?: string;
      externalRevision: number; actor: string },
  ): WorkItemWithRef {
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive integer');
    }
    if (!Number.isSafeInteger(input.githubIssueNumber) || input.githubIssueNumber < 1) {
      throw new Error('A GitHub issue number is a positive integer');
    }
    if (typeof input.githubIssueUrl !== 'string' || !input.githubIssueUrl.startsWith('https://github.com/') ||
        input.githubIssueUrl.length > 300) {
      throw new Error('A GitHub issue url is an https://github.com/ url of at most 300 characters');
    }
    if (!Number.isSafeInteger(input.externalRevision) || input.externalRevision < 0) {
      throw new Error('The external revision is a non-negative integer');
    }
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const result = this.db.prepare(`
        UPDATE requirement_work_item_links SET status = 'synced', revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ? AND status = 'pending_local'
      `).run(now, workItemId, expectedRevision);
      if (result.changes !== 1) return false;
      this.db.prepare(`
        UPDATE external_work_item_refs SET
          github_issue_url = ?, github_issue_number = ?, issue_pending = 0, external_status = ?,
          external_revision = ?, last_synced_at = ?, updated_at = ?
        WHERE work_item_id = ?
      `).run(input.githubIssueUrl, input.githubIssueNumber, input.externalStatus ?? '',
        input.externalRevision, now, now, workItemId);
      this.db.prepare(`
        INSERT INTO requirement_link_events(id, work_item_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, 'flush_synced', ?, ?)
      `).run(randomUUID(), workItemId, input.actor,
        JSON.stringify({ issue: input.githubIssueNumber, external_revision: input.externalRevision }), now);
      return true;
    }).immediate();
    if (!changed) throw new WorkItemConflictError();
    return this.find(workItemId)!;
  }

  /**
   * The crash-recovery repair of one lost flush record (WB-019 AC3): the read-only verification has already
   * proved the remote Issue exists (a `hulane_status` answer naming this ticket's bound issue fields), so only
   * the local mirror catches up — pending_local → synced, the ref gains the issue and the external revision,
   * and the audit event lands in the same transaction. Nothing is created here: this replays exactly the
   * bookkeeping write the crash lost, never a flush. The CAS on the link's own revision makes a concurrent
   * writer a conflict, never a blind overwrite.
   */
  repairFlushMirror(
    workItemId: string, expectedRevision: number,
    input: { githubIssueUrl: string; githubIssueNumber: number; externalStatus?: string;
      externalRevision: number; actor: string },
  ): WorkItemWithRef {
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive integer');
    }
    if (!Number.isSafeInteger(input.githubIssueNumber) || input.githubIssueNumber < 1) {
      throw new Error('A GitHub issue number is a positive integer');
    }
    if (typeof input.githubIssueUrl !== 'string' || !input.githubIssueUrl.startsWith('https://github.com/') ||
        input.githubIssueUrl.length > 300) {
      throw new Error('A GitHub issue url is an https://github.com/ url of at most 300 characters');
    }
    if (!Number.isSafeInteger(input.externalRevision) || input.externalRevision < 0) {
      throw new Error('The external revision is a non-negative integer');
    }
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const result = this.db.prepare(`
        UPDATE requirement_work_item_links SET status = 'synced', revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ? AND status = 'pending_local'
      `).run(now, workItemId, expectedRevision);
      if (result.changes !== 1) return false;
      this.db.prepare(`
        UPDATE external_work_item_refs SET
          github_issue_url = ?, github_issue_number = ?, issue_pending = 0, external_status = ?,
          external_revision = ?, last_synced_at = ?, updated_at = ?
        WHERE work_item_id = ?
      `).run(input.githubIssueUrl, input.githubIssueNumber, input.externalStatus ?? '',
        input.externalRevision, now, now, workItemId);
      this.db.prepare(`
        INSERT INTO requirement_link_events(id, work_item_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, 'flush_synced', ?, ?)
      `).run(randomUUID(), workItemId, input.actor,
        JSON.stringify({ issue: input.githubIssueNumber, external_revision: input.externalRevision,
          recovered_by: input.actor }), now);
      return true;
    }).immediate();
    if (!changed) throw new WorkItemConflictError();
    return this.find(workItemId)!;
  }

  /**
   * A read-only verification against the external side. When the external revision moved since the last read, the
   * link becomes a conflict and stays one until a person resolves it — the mirror never claims success on its own.
   */
  verify(
    workItemId: string, expectedRevision: number,
    input: { externalRevision: number; externalStatus: string; githubIssueUrl?: string | null;
      issuePending?: boolean; actor: string },
  ): WorkItemWithRef {
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive integer');
    }
    if (!Number.isSafeInteger(input.externalRevision) || input.externalRevision < 0) {
      throw new Error('The external revision is a non-negative integer');
    }
    const existing = this.db.prepare(
      'SELECT external_revision FROM external_work_item_refs WHERE work_item_id = ?').get(workItemId) as
      { external_revision: number } | undefined;
    if (existing === undefined) throw new Error('Work item not found');
    const moved = input.externalRevision !== existing.external_revision;
    const now = new Date().toISOString();
    this.db.transaction((): void => {
      this.db.prepare(`
        UPDATE external_work_item_refs SET
          external_status = ?, external_revision = ?, issue_pending = ?,
          github_issue_url = COALESCE(?, github_issue_url), last_verified_at = ?, updated_at = ?
        WHERE work_item_id = ?
      `).run(input.externalStatus, input.externalRevision,
        (input.issuePending ?? existing.external_revision === 0) ? 1 : 0,
        input.githubIssueUrl ?? null, now, now, workItemId);
      // The row's own revision only moves on a real transition; a plain verification leaves it alone.
      if (moved) {
        this.db.prepare(
          'UPDATE requirement_work_item_links SET status = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
          .run('conflict', now, workItemId);
        this.db.prepare(`
          INSERT INTO requirement_link_events(id, work_item_id, actor, action, detail_json, created_at)
          VALUES (?, ?, ?, 'conflict', ?, ?)
        `).run(randomUUID(), workItemId, input.actor,
          JSON.stringify({ seen: existing.external_revision, found: input.externalRevision }), now);
      } else {
        this.db.prepare(`
          INSERT INTO requirement_link_events(id, work_item_id, actor, action, detail_json, created_at)
          VALUES (?, ?, ?, 'verified', ?, ?)
        `).run(randomUUID(), workItemId, input.actor,
          JSON.stringify({ external_revision: input.externalRevision }), now);
      }
    }).immediate();
    return this.find(workItemId)!;
  }

  /** A person looks at the conflict, decides the external read is the truth, and records exactly that. */
  resolveConflict(
    workItemId: string, expectedRevision: number,
    input: { externalRevision: number; externalStatus: string; actor: string },
  ): WorkItemWithRef {
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive integer');
    }
    if (!Number.isSafeInteger(input.externalRevision) || input.externalRevision < 0) {
      throw new Error('The external revision is a non-negative integer');
    }
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const result = this.db.prepare(`
        UPDATE requirement_work_item_links SET status = 'synced', revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ? AND status = 'conflict'
      `).run(now, workItemId, expectedRevision);
      if (result.changes !== 1) return false;
      this.db.prepare(`
        UPDATE external_work_item_refs SET external_status = ?, external_revision = ?, updated_at = ?
        WHERE work_item_id = ?
      `).run(input.externalStatus, input.externalRevision, now, workItemId);
      this.db.prepare(`
        INSERT INTO requirement_link_events(id, work_item_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, 'conflict_resolved', ?, ?)
      `).run(randomUUID(), workItemId, input.actor,
        JSON.stringify({ external_revision: input.externalRevision, external_status: input.externalStatus }), now);
      return true;
    }).immediate();
    if (!changed) throw new WorkItemConflictError();
    return this.find(workItemId)!;
  }

  /** Removes the link. The audit keeps the unlinked event; the external side is not touched. */
  removeLink(workItemId: string, actor: string): boolean {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) throw new Error('Invalid actor');
    const now = new Date().toISOString();
    const removed = this.db.transaction((): boolean => {
      const row = this.db.prepare('SELECT id FROM requirement_work_item_links WHERE id = ?').get(workItemId) as
        { id: string } | undefined;
      if (row === undefined) return false;
      this.db.prepare(`
        INSERT INTO requirement_link_events(id, work_item_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, 'unlinked', '{}', ?)
      `).run(randomUUID(), workItemId, actor, now);
      return this.db.prepare('DELETE FROM requirement_work_item_links WHERE id = ?').run(workItemId).changes === 1;
    }).immediate();
    return removed;
  }

  eventsOf(workItemId: string): WorkItemEvent[] {
    return (this.db.prepare(
      'SELECT * FROM requirement_link_events WHERE work_item_id = ? ORDER BY created_at ASC, rowid ASC',
    ).all(workItemId) as EventRow[]).map(eventOf);
  }

  private refOfItem(workItemId: string): ExternalWorkItemRef | null {
    const row = this.db.prepare('SELECT * FROM external_work_item_refs WHERE work_item_id = ?')
      .get(workItemId) as RefRow | undefined;
    return row ? refOf(row) : null;
  }

  private withNames(row: ItemRow): WorkItemRecord {
    const { project_slug, project_name, ...rest } = row;
    return { ...rest, project_slug, project_name };
  }
}
