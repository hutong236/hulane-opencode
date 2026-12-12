import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';
import { evidenceToReasons, matchImpact, type ImpactMatch } from './impact.js';
import { RequirementNotFoundError } from './requirements.js';

export interface ImpactAnalysisRecord {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  created_at: string;
  updated_at: string;
}

export interface ImpactCandidateRecord {
  id: string;
  analysis_id: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  /** `rule`: from the static analysis. `manual`: added by a person. `ai`: reserved for the optional recommendation. */
  source: 'rule' | 'ai' | 'manual';
  /** `pending` is unreviewed and must never trigger execution; a person moves it to approved or rejected. */
  status: 'pending' | 'approved' | 'rejected';
  /** The human-readable reasons, shown as-is and editable by a person. */
  reasons: string[];
  revision: number;
  created_at: string;
  updated_at: string;
}

interface CandidateRow extends Omit<ImpactCandidateRecord, 'reasons'> {
  reasons_json: string;
}

const MAX_REASONS = 20;
const MAX_REASON_LENGTH = 500;

/** A stale revision on a candidate: the caller must reload before retrying, never overwrite blind. */
export class ImpactCandidateConflictError extends Error {
  constructor() {
    super('The candidate changed since it was loaded; reload and retry');
    this.name = 'ImpactCandidateConflictError';
  }
}

/** 分析仍被子任务绑定:REQ-49 删除通道要求先解绑(或删除)绑定该分析的 requirement_subtasks 行。 */
export class ImpactSubtaskBindingError extends Error {
  constructor(message = '分析仍被子任务绑定,不可删除;先处理绑定的子任务再删除') {
    super(message);
    this.name = 'ImpactSubtaskBindingError';
  }
}

function normalizeReasons(reasons: readonly string[]): string[] {
  if (!Array.isArray(reasons) || reasons.length > MAX_REASONS) {
    throw new Error(`A candidate carries at most ${MAX_REASONS} reasons`);
  }
  return reasons.map(reason => {
    if (typeof reason !== 'string' || !reason.trim()) throw new Error('A reason must be non-empty text');
    if (reason.length > MAX_REASON_LENGTH) throw new Error('A reason exceeds 500 characters');
    return reason;
  });
}

function candidateOf(row: CandidateRow): ImpactCandidateRecord {
  const { reasons_json, ...rest } = row;
  let reasons: string[] = [];
  try {
    const parsed: unknown = JSON.parse(reasons_json);
    if (Array.isArray(parsed)) reasons = parsed.filter(reason => typeof reason === 'string');
  } catch { /* a corrupted list reads as empty; the row itself is still served */ }
  return { ...rest, reasons };
}

/**
 * The impact analyses of WB-007: which registered projects a requirement version may affect, from the static rules,
 * with the per-project candidates a person reviews, edits and can add to or remove from. An analysis belongs to one
 * immutable requirement version, so a re-analysis of that version reads the stored row — the person's edits are the
 * truth once the rules have had their first say.
 */
export class ImpactAnalysisRepository {
  constructor(private readonly db: Sqlite.Database) {}

  /**
   * The analysis of one requirement version. The first call runs the static rules and stores one pending candidate
   * per flagged project; later calls return the stored analysis unchanged (`created: false`), whatever the rules
   * would say now — the version is immutable and a person's edits are not to be overwritten.
   */
  analyze(requirementId: string, versionId: string): {
    analysis: ImpactAnalysisRecord;
    candidates: ImpactCandidateRecord[];
    created: boolean;
  } {
    const source = this.db.prepare(
      'SELECT content_json FROM requirement_versions WHERE id = ? AND requirement_id = ?',
    ).get(versionId, requirementId) as { content_json: string } | undefined;
    if (!source) throw new RequirementNotFoundError();

    const existing = this.findForVersion(versionId);
    if (existing) {
      return { analysis: existing, candidates: this.candidatesOf(existing.id), created: false };
    }

    const content = JSON.parse(source.content_json) as Parameters<typeof matchImpact>[0];
    const projects = this.db.prepare('SELECT id, slug, name FROM projects ORDER BY created_at ASC, id ASC').all() as
      Array<{ id: string; slug: string; name: string }>;
    const inputs = projects.map(project => ({
      project: { id: project.id, slug: project.slug, name: project.name },
      tags: this.tagsOf(project.id),
      interfaces: (this.db.prepare(
        'SELECT path FROM project_interfaces WHERE project_id = ? ORDER BY path ASC',
      ).all(project.id) as Array<{ path: string }>).map(row => row.path),
    }));
    const matches = matchImpact(content, inputs);

    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      this.db.transaction((): void => {
        this.db.prepare(`
          INSERT INTO impact_analyses(id, requirement_id, requirement_version_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(id, requirementId, versionId, now, now);
        const insert = this.db.prepare(`
          INSERT INTO impact_candidates(
            id, analysis_id, project_id, source, status, reasons_json, revision, created_at, updated_at
          ) VALUES (?, ?, ?, 'rule', 'pending', ?, 1, ?, ?)
        `);
        for (const match of matches) {
          insert.run(randomUUID(), id, match.projectId, JSON.stringify(evidenceToReasons(match.evidence)), now, now);
        }
      }).immediate();
    } catch (error) {
      // Two concurrent analyzes of the same version (a double-mounted page) race on the UNIQUE version key; the
      // loser reports the winner's stored analysis instead of a 500.
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        const stored = this.findForVersion(versionId)!;
        return { analysis: stored, candidates: this.candidatesOf(stored.id), created: false };
      }
      throw error;
    }
    const analysis = this.find(id)!;
    return { analysis, candidates: this.candidatesOf(id), created: true };
  }

  find(id: string): ImpactAnalysisRecord | null {
    return (this.db.prepare('SELECT * FROM impact_analyses WHERE id = ?').get(id) ?? null) as ImpactAnalysisRecord | null;
  }

  findForVersion(versionId: string): ImpactAnalysisRecord | null {
    return (this.db.prepare('SELECT * FROM impact_analyses WHERE requirement_version_id = ?').get(versionId) ?? null) as
      ImpactAnalysisRecord | null;
  }

  /** The requirement's analyses, newest first. */
  list(requirementId: string): ImpactAnalysisRecord[] {
    return this.db.prepare(
      'SELECT * FROM impact_analyses WHERE requirement_id = ? ORDER BY created_at DESC, id DESC',
    ).all(requirementId) as ImpactAnalysisRecord[];
  }

  /** The candidates of one analysis, with the project's name for the page, oldest first. */
  candidatesOf(analysisId: string): ImpactCandidateRecord[] {
    const rows = this.db.prepare(`
      SELECT c.*, p.slug AS project_slug, p.name AS project_name
      FROM impact_candidates c JOIN projects p ON p.id = c.project_id
      WHERE c.analysis_id = ?
      -- Candidates created in the same transaction share a timestamp; the insertion order is what is stable.
      ORDER BY c.rowid ASC
    `).all(analysisId) as CandidateRow[];
    return rows.map(candidateOf);
  }

  candidate(analysisId: string, candidateId: string): ImpactCandidateRecord | null {
    const row = this.db.prepare(`
      SELECT c.*, p.slug AS project_slug, p.name AS project_name
      FROM impact_candidates c JOIN projects p ON p.id = c.project_id
      WHERE c.analysis_id = ? AND c.id = ?
    `).get(analysisId, candidateId) as CandidateRow | undefined;
    return row ? candidateOf(row) : null;
  }

  /** Moves a candidate to approved or rejected (or back to pending). A stale revision is a conflict. */
  setCandidateStatus(
    analysisId: string, candidateId: string, expectedRevision: number, status: ImpactCandidateRecord['status'],
  ): ImpactCandidateRecord {
    if (!['pending', 'approved', 'rejected'].includes(status)) throw new Error('Invalid candidate status');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive integer');
    }
    const changed = this.db.prepare(`
      UPDATE impact_candidates SET status = ?, revision = revision + 1, updated_at = ?
      WHERE analysis_id = ? AND id = ? AND revision = ?
    `).run(status, new Date().toISOString(), analysisId, candidateId, expectedRevision);
    if (changed.changes !== 1) throw new ImpactCandidateConflictError();
    return this.candidate(analysisId, candidateId)!;
  }

  /** Replaces the candidate's reasons. A stale revision is a conflict, so two editors cannot overwrite each other. */
  setCandidateReasons(
    analysisId: string, candidateId: string, expectedRevision: number, reasons: readonly string[],
  ): ImpactCandidateRecord {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error('expectedRevision must be a positive integer');
    }
    const validated = normalizeReasons(reasons);
    const changed = this.db.prepare(`
      UPDATE impact_candidates SET reasons_json = ?, revision = revision + 1, updated_at = ?
      WHERE analysis_id = ? AND id = ? AND revision = ?
    `).run(JSON.stringify(validated), new Date().toISOString(), analysisId, candidateId, expectedRevision);
    if (changed.changes !== 1) throw new ImpactCandidateConflictError();
    return this.candidate(analysisId, candidateId)!;
  }

  /** Adds a project as a candidate (by the rules, the AI or a person). One per project and analysis. */
  addCandidate(
    analysisId: string, projectId: string, reasons: readonly string[] = [],
    source: ImpactCandidateRecord['source'] = 'manual',
  ): ImpactCandidateRecord {
    const validated = normalizeReasons(reasons);
    const project = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId) as { id: string } | undefined;
    if (!project) throw new Error('Project not found');
    if (this.find(analysisId) === null) throw new RequirementNotFoundError();
    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      this.db.prepare(`
        INSERT INTO impact_candidates(
          id, analysis_id, project_id, source, status, reasons_json, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'pending', ?, 1, ?, ?)
      `).run(id, analysisId, projectId, source, JSON.stringify(validated), now, now);
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        throw new Error('That project is already a candidate of this analysis');
      }
      throw error;
    }
    return this.candidate(analysisId, id)!;
  }

  removeCandidate(analysisId: string, candidateId: string): boolean {
    return this.db.prepare(
      'DELETE FROM impact_candidates WHERE analysis_id = ? AND id = ?',
    ).run(analysisId, candidateId).changes === 1;
  }

  /**
   * Deletes one whole analysis (REQ-49): its candidates go with it by CASCADE, and a re-analysis of the same
   * requirement version afterwards starts from the rules again (the stored row was the person's truth; once
   * deleted there is nothing to return to). One guard before the single DELETE: an analysis a subtask is still
   * bound to refuses (`requirement_subtasks.analysis_id` is RESTRICT anyway — the guard answers 409 instead of
   * leaking SQLite), because deleting the analysis under a bound subtask would orphan the version link the
   * subtask proves itself with. The guard and the DELETE ride one transaction so a subtask created in between
   * cannot slip past it.
   */
  deleteAnalysis(analysisId: string): boolean {
    const exists = this.db.prepare('SELECT 1 FROM impact_analyses WHERE id = ?').get(analysisId) !== undefined;
    if (!exists) return false;
    this.db.transaction((): void => {
      const bound = this.db.prepare(
        'SELECT 1 FROM requirement_subtasks WHERE analysis_id = ?',
      ).get(analysisId) !== undefined;
      if (bound) throw new ImpactSubtaskBindingError();
      const changed = this.db.prepare('DELETE FROM impact_analyses WHERE id = ?').run(analysisId).changes === 1;
      if (!changed) throw new RequirementNotFoundError();
    }).immediate();
    return true;
  }

  /**
   * The gate every later execution path must respect: only the projects whose candidate a person has approved. A
   * pending or rejected candidate never triggers anything.
   */
  approvedProjectIds(analysisId: string): string[] {
    return (this.db.prepare(
      'SELECT project_id FROM impact_candidates WHERE analysis_id = ? AND status = ? ORDER BY project_id',
    ).all(analysisId, 'approved') as Array<{ project_id: string }>).map(row => row.project_id);
  }

  private tagsOf(projectId: string): { capability: string[]; dependency: string[] } {
    const rows = this.db.prepare(
      'SELECT kind, value FROM project_tags WHERE project_id = ? ORDER BY kind, value',
    ).all(projectId) as Array<{ kind: 'capability' | 'dependency'; value: string }>;
    const tags = { capability: [], dependency: [] } as { capability: string[]; dependency: string[] };
    for (const row of rows) tags[row.kind].push(row.value);
    return tags;
  }
}

export type { ImpactMatch };
