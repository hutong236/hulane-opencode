import { createHash, randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';
import { canonicalJson } from './requirement-diff.js';

/**
 * The requirement-level acceptance domain (WB-024): the durable audit layer of WB-024's aggregate report,
 * terminal decision and rework trail. One `requirement_acceptance_records` row per requirement version
 * (UNIQUE, D2) — a decision is final, re-opening one means producing a new version. Every row carries the
 * version's content sha256, so a record alone proves what was decided, and the decision-time report is frozen
 * into `requirement_acceptance_reports` as an immutable snapshot (migration 19's triggers refuse UPDATE and
 * DELETE). The invariant verdicts are re-verified inside the same BEGIN IMMEDIATE transaction that writes
 * (the caller hands the repository an `evaluate` closure; a gating failure aborts the write with
 * `AcceptanceInvariantsError`), so a concurrent decision either sees the verified facts or conflicts —
 * it never writes past them.
 */

export const ACCEPTANCE_DECISIONS = ['accepted', 'rejected'] as const;
export type AcceptanceDecision = (typeof ACCEPTANCE_DECISIONS)[number];

export const ACCEPTANCE_EVENT_ACTIONS =
  ['accepted', 'rejected', 'rework_requested', 'rework_linked'] as const;
export type AcceptanceEventAction = (typeof ACCEPTANCE_EVENT_ACTIONS)[number];

/** One hard invariant's verdict as the service evaluated it; `gating` false means report-only (INV-5). */
export interface AcceptanceInvariantResult {
  id: string;
  name: string;
  pass: boolean;
  gating: boolean;
  reason: string | null;
}

/** A version already carries a terminal decision: the UNIQUE index speaks, never a silent second row. */
export class AcceptanceConflictError extends Error {
  constructor(message = 'This requirement version already has a terminal acceptance decision') {
    super(message);
    this.name = 'AcceptanceConflictError';
  }
}

/** A gating invariant failed inside the decision transaction: the write is aborted with every verdict. */
export class AcceptanceInvariantsError extends Error {
  constructor(readonly invariants: readonly AcceptanceInvariantResult[]) {
    super('Acceptance invariants failed');
    this.name = 'AcceptanceInvariantsError';
  }
}

/** The requirement or one of its versions does not exist. */
export class AcceptanceNotFoundError extends Error {
  constructor(message = 'Requirement or version not found') {
    super(message);
    this.name = 'AcceptanceNotFoundError';
  }
}

/** A rework request that the stored decisions cannot support (the version is not rejected, or nothing moved). */
export class AcceptanceStateError extends Error {
  constructor(message = 'The acceptance state does not allow this rework') {
    super(message);
    this.name = 'AcceptanceStateError';
  }
}

export interface AcceptanceReportRecord {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  /** The requirement version's number, joined from requirement_versions. */
  version: number;
  version_sha256: string;
  report: Record<string, unknown>;
  report_sha256: string;
  invariants: AcceptanceInvariantResult[];
  actor: string;
  created_at: string;
}

export interface AcceptanceReportMeta {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  /** The requirement version's number, joined from requirement_versions for the history tables. */
  version: number;
  version_sha256: string;
  report_sha256: string;
  actor: string;
  created_at: string;
}

export interface AcceptanceDecisionRecord {
  id: string;
  requirement_id: string;
  requirement_version_id: string;
  /** The requirement version's number, joined from requirement_versions for the history tables. */
  version: number;
  version_sha256: string;
  decision: AcceptanceDecision;
  reason: string | null;
  report_id: string;
  actor: string;
  revision: number;
  created_at: string;
}

export interface AcceptanceEventRecord {
  id: string;
  record_id: string;
  actor: string;
  action: AcceptanceEventAction;
  detail: Record<string, unknown>;
  created_at: string;
}

export interface CreateDecisionInput {
  requirementId: string;
  /** The version number the decision binds to; the row's own content sha256 is read inside the transaction. */
  versionNumber: number;
  decision: AcceptanceDecision;
  /** Required exactly when rejecting — the schema enforces the same rule. */
  reason: string | null;
  actor: string;
  /** The collected report snapshot; frozen outside the transaction, canonicalized and hashed here. */
  report: Record<string, unknown>;
  /** The invariants report-only column shares (also part of the report body). */
  invariants: readonly AcceptanceInvariantResult[];
  /** Called inside the BEGIN IMMEDIATE transaction; its verdicts gate the write (INV-1…INV-4 re-verified). */
  evaluate: () => readonly AcceptanceInvariantResult[];
}

export interface ReworkLinkInput {
  requirementId: string;
  /** The rejected version number the rework traces back to. */
  versionNumber: number;
  /** The new draft version number the rework produced (created via the requirements restore path). */
  newVersionNumber: number;
  actor: string;
}

interface ReportRow extends Omit<AcceptanceReportRecord, 'report' | 'invariants'> {
  report_json: string;
  invariants_json: string;
}

interface EventRow extends Omit<AcceptanceEventRecord, 'detail'> {
  detail_json: string;
}

function parseObject(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseInvariants(text: string): AcceptanceInvariantResult[] {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is AcceptanceInvariantResult =>
      entry !== null && typeof entry === 'object' && !Array.isArray(entry))
      .map(entry => entry as AcceptanceInvariantResult);
  } catch {
    return [];
  }
}

function reportOf(row: ReportRow): AcceptanceReportRecord {
  return {
    ...row,
    report: parseObject(row.report_json),
    invariants: parseInvariants(row.invariants_json),
  };
}

function eventOf(row: EventRow): AcceptanceEventRecord {
  return { ...row, detail: parseObject(row.detail_json) };
}

export class AcceptanceRepository {
  private readonly connection: Sqlite.Database;

  constructor(connection: Sqlite.Database) {
    this.connection = connection;
  }

  /**
   * One terminal decision: inside a single BEGIN IMMEDIATE transaction the version row is re-read (its
   * content sha256 is the authoritative version_sha256), the invariants are re-verified through the caller's
   * closure, an existing decision is refused, and the frozen report, the record and the audit event land
   * together — or nothing does.
   */
  createDecision(
    input: CreateDecisionInput,
  ): { record: AcceptanceDecisionRecord; report: AcceptanceReportRecord; event: AcceptanceEventRecord } {
    if (!ACCEPTANCE_DECISIONS.includes(input.decision)) throw new Error('Invalid acceptance decision');
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    if ((input.decision === 'rejected') !== (typeof input.reason === 'string' && input.reason.trim().length > 0)) {
      throw new Error('A rejection requires a reason; an acceptance carries none');
    }
    const run = this.connection.transaction((): {
      record: AcceptanceDecisionRecord; report: AcceptanceReportRecord; event: AcceptanceEventRecord;
    } => {
      const version = this.connection.prepare(`
        SELECT id, requirement_id, version, content_sha256 FROM requirement_versions
        WHERE requirement_id = ? AND version = ?
      `).get(input.requirementId, input.versionNumber) as
        { id: string; requirement_id: string; version: number; content_sha256: string } | undefined;
      if (version === undefined) throw new AcceptanceNotFoundError('Requirement version not found');

      const invariants = [...input.evaluate()];
      // The invariants gate an acceptance only: a rejection is the refusal itself and stays available at any
      // moment (the reason records why), while its verdicts still freeze into the snapshot for the audit.
      const failed = invariants.find(entry => entry.gating && !entry.pass);
      if (failed !== undefined && input.decision === 'accepted') {
        throw new AcceptanceInvariantsError(invariants);
      }

      // 先查后插: the pre-check gives the conflict its own word; the UNIQUE index remains the wall for a race.
      const existing = this.connection.prepare(`
        SELECT 1 FROM requirement_acceptance_records WHERE requirement_version_id = ?
      `).get(version.id);
      if (existing !== undefined) throw new AcceptanceConflictError();

      const now = new Date().toISOString();
      const reportId = randomUUID();
      const reportJson = canonicalJson(input.report);
      this.connection.prepare(`
        INSERT INTO requirement_acceptance_reports(
          id, requirement_id, requirement_version_id, version_sha256, report_json, report_sha256,
          invariants_json, actor, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        reportId, input.requirementId, version.id, version.content_sha256, reportJson,
        sha256Of(reportJson), canonicalJson(invariants), input.actor, now,
      );

      const recordId = randomUUID();
      try {
        this.connection.prepare(`
          INSERT INTO requirement_acceptance_records(
            id, requirement_id, requirement_version_id, version_sha256, decision, reason, report_id,
            actor, revision, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        `).run(
          recordId, input.requirementId, version.id, version.content_sha256, input.decision,
          input.decision === 'rejected' ? (input.reason as string).trim() : null,
          reportId, input.actor, now,
        );
      } catch (error) {
        if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
          throw new AcceptanceConflictError();
        }
        throw error;
      }

      const eventId = randomUUID();
      this.connection.prepare(`
        INSERT INTO requirement_acceptance_events(id, record_id, actor, action, detail_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(eventId, recordId, input.actor, input.decision, canonicalJson({
        version_sha256: version.content_sha256, report_id: reportId, report_sha256: sha256Of(reportJson),
        ...(input.reason === null ? {} : { reason: input.reason }),
      }), now);

      return {
        record: this.findRecord(recordId)!,
        report: this.getReport(reportId)!,
        event: this.findEvent(eventId)!,
      };
    });
    return run.immediate();
  }

  /** Appends one audit event to an existing decision's trail (the rework channel uses this). */
  recordEvent(input: {
    recordId: string; actor: string; action: AcceptanceEventAction; detail: Record<string, unknown>;
  }): AcceptanceEventRecord {
    if (!ACCEPTANCE_EVENT_ACTIONS.includes(input.action)) throw new Error('Invalid acceptance event action');
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    if (this.findRecord(input.recordId) === null) throw new AcceptanceNotFoundError('Acceptance record not found');
    const id = randomUUID();
    this.connection.prepare(`
      INSERT INTO requirement_acceptance_events(id, record_id, actor, action, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, input.recordId, input.actor, input.action, canonicalJson(input.detail), new Date().toISOString());
    return this.findEvent(id)!;
  }

  /**
   * The rework trail: the rejected version's decision must exist and must be a rejection, and the new draft
   * version must be a real later version of the same requirement. Two events land in one transaction —
   * `rework_requested` (who asked, against which rejected snapshot) and `rework_linked` (the new version id
   * and its content sha256) — so the new version's acceptance can quote the whole chain.
   */
  linkRework(input: ReworkLinkInput): { requested: AcceptanceEventRecord; linked: AcceptanceEventRecord } {
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('Invalid actor');
    }
    if (input.versionNumber === input.newVersionNumber) {
      throw new AcceptanceStateError('The rework target must be a different version than the rejected one');
    }
    const run = this.connection.transaction((): { requested: AcceptanceEventRecord; linked: AcceptanceEventRecord } => {
      const source = this.connection.prepare(`
        SELECT r.id AS record_id, r.decision, r.requirement_id, v.id AS version_id, v.content_sha256
        FROM requirement_versions v
        JOIN requirement_acceptance_records r ON r.requirement_version_id = v.id
        WHERE v.requirement_id = ? AND v.version = ?
      `).get(input.requirementId, input.versionNumber) as
        { record_id: string; decision: AcceptanceDecision; requirement_id: string;
          version_id: string; content_sha256: string } | undefined;
      if (source === undefined) throw new AcceptanceNotFoundError('Rejected version or decision not found');
      if (source.decision !== 'rejected') throw new AcceptanceStateError('Only a rejected version can be reworked');
      const target = this.connection.prepare(`
        SELECT id, content_sha256 FROM requirement_versions WHERE requirement_id = ? AND version = ?
      `).get(input.requirementId, input.newVersionNumber) as
        { id: string; content_sha256: string } | undefined;
      if (target === undefined) throw new AcceptanceNotFoundError('New draft version not found');

      const requested = this.recordEvent({
        recordId: source.record_id, actor: input.actor, action: 'rework_requested',
        detail: { version_id: source.version_id, version_sha256: source.content_sha256 },
      });
      const linked = this.recordEvent({
        recordId: source.record_id, actor: input.actor, action: 'rework_linked',
        detail: {
          version_id: source.version_id, version_sha256: source.content_sha256,
          new_version_id: target.id, new_version_sha256: target.content_sha256,
        },
      });
      return { requested, linked };
    });
    return run.immediate();
  }

  /** One frozen report with its parsed body; the sha256 the caller re-verifies is over the stored bytes. */
  getReport(id: string): AcceptanceReportRecord | null {
    const row = this.connection.prepare(`
      SELECT p.*, v.version FROM requirement_acceptance_reports p
      JOIN requirement_versions v ON v.id = p.requirement_version_id
      WHERE p.id = ?
    `).get(id) as (ReportRow & { version: number }) | undefined;
    return row === undefined ? null : reportOf(row);
  }

  /** The requirement's report snapshots, newest first, without their bodies. */
  listReports(requirementId: string): AcceptanceReportMeta[] {
    return (this.connection.prepare(`
      SELECT p.id, p.requirement_id, p.requirement_version_id, v.version, p.version_sha256,
             p.report_sha256, p.actor, p.created_at
      FROM requirement_acceptance_reports p
      JOIN requirement_versions v ON v.id = p.requirement_version_id
      WHERE p.requirement_id = ?
      ORDER BY p.created_at DESC, p.rowid DESC
    `).all(requirementId) as AcceptanceReportMeta[]);
  }

  /** The requirement's terminal decisions, newest first. */
  listDecisions(requirementId: string): AcceptanceDecisionRecord[] {
    return (this.connection.prepare(`
      SELECT r.*, v.version
      FROM requirement_acceptance_records r
      JOIN requirement_versions v ON v.id = r.requirement_version_id
      WHERE r.requirement_id = ?
      ORDER BY r.created_at DESC, r.rowid DESC
    `).all(requirementId) as AcceptanceDecisionRecord[]);
  }

  /** The decision of one exact version, if it exists — the fast pre-check and the rework gate both read this. */
  findDecisionByVersion(requirementVersionId: string): AcceptanceDecisionRecord | null {
    const row = this.connection.prepare(`
      SELECT r.*, v.version
      FROM requirement_acceptance_records r
      JOIN requirement_versions v ON v.id = r.requirement_version_id
      WHERE r.requirement_version_id = ?
    `).get(requirementVersionId) as AcceptanceDecisionRecord | undefined;
    return row === undefined ? null : row;
  }

  /** The full audit trail of one decision, oldest first. */
  listEvents(recordId: string): AcceptanceEventRecord[] {
    return (this.connection.prepare(`
      SELECT * FROM requirement_acceptance_events WHERE record_id = ? ORDER BY created_at ASC, rowid ASC
    `).all(recordId) as EventRow[]).map(eventOf);
  }

  private findRecord(id: string): AcceptanceDecisionRecord | null {
    const row = this.connection.prepare(
      'SELECT * FROM requirement_acceptance_records WHERE id = ?',
    ).get(id) as AcceptanceDecisionRecord | undefined;
    return row === undefined ? null : row;
  }

  private findEvent(id: string): AcceptanceEventRecord | null {
    const row = this.connection.prepare(
      'SELECT * FROM requirement_acceptance_events WHERE id = ?',
    ).get(id) as EventRow | undefined;
    return row === undefined ? null : eventOf(row);
  }
}

function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
