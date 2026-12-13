import { createHash, randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';
import { canonicalJson } from './requirement-diff.js';
import { redactPayload } from './redaction.js';
import { HULANE_DEV_TEMPLATE } from './hulane-template.js';
import { WorkflowRepository, WorkflowDefinitionInvalidError, type WorkflowDefinitionRecord } from './workflows.js';
import {
  validateForPublish,
  type PublishEnvironmentFacts, type WorkflowPublishValidation,
} from './workflow-publish.js';

/**
 * The workflow designer's draft/publish domain of REQ-31 (WB-027 CP1). Drafts live beside the published
 * definitions, never inside them: saving a draft lands nothing in `workflow_definitions`, and publishing is
 * the only door from a draft to a runnable version — one BEGIN IMMEDIATE transaction that validates at
 * publish level, reuses the engine's `createDefinition` unchanged, moves the single current-version pointer,
 * and appends the audit event. Rollback moves the pointer alone; imports only ever produce drafts; the
 * preview computes and writes nothing. Frozen runs are untouched by every path here, as is every
 * `workflow_definitions` row's immutability — the engine's invariants hold because this domain writes none
 * of their columns and takes none of their UPDATE paths.
 */

export { WorkflowDefinitionInvalidError };

/** A draft changed (or vanished) since the caller loaded it: reload, re-decide, never force. */
export class WorkflowDraftConflictError extends Error {
  constructor(message = 'The workflow draft changed since it was loaded; reload and retry') {
    super(message);
    this.name = 'WorkflowDraftConflictError';
  }
}

/** The publish pointer moved since the caller read it (a concurrent publish or rollback won). */
export class WorkflowPointerConflictError extends Error {
  constructor(message = 'The published pointer changed since it was loaded; reload and retry') {
    super(message);
    this.name = 'WorkflowPointerConflictError';
  }
}

/**
 * The published name still stands on runs: any run — terminal ones included, the REQ-47 delete channel's
 * own frozen-definition semantics — references one of the name's definition versions, so the definition
 * cannot leave while a run may be replayed against it. The refusal names the fixed reason `run_reference`
 * and carries the referencing runs' ids; the caller is pointed at the run cleanup channel first, and no
 * row of the three has moved when it fires.
 */
export class WorkflowPublishedReferencedError extends Error {
  constructor(readonly runs: readonly string[]) {
    super(runs.length === 1
      ? `The published definition is still referenced by workflow run ${runs[0]}`
      : `The published definition is still referenced by ${runs.length} workflow runs`);
    this.name = 'WorkflowPublishedReferencedError';
  }
}

/** The versioned export/import envelope: a draft on the wire, never a published version. */
export const WORKFLOW_ENVELOPE_FORMAT = 'hulane.workflow-envelope';
/** The only envelope version this repository reads or writes; anything else is refused on import. */
export const WORKFLOW_ENVELOPE_VERSION = 1;

export interface WorkflowEnvelope {
  format: string;
  version: number;
  name: string;
  document: unknown;
  /** The canonical sha256 of `document` at export time; the import re-checks it so a damaged envelope
   * cannot silently drift from what was exported. */
  document_sha256: string;
}

export type WorkflowDraftSource = 'blank' | 'template' | 'copy' | 'import';

export interface WorkflowDraftRecord {
  id: string;
  name: string;
  project_id: string | null;
  document_json: string;
  revision: number;
  actor: string;
  created_at: string;
  updated_at: string;
}

export interface WorkflowPublishedRecord {
  name: string;
  definition_id: string;
  published_at: string;
  actor: string;
}

export type WorkflowPublishAction =
  | 'draft_saved' | 'published' | 'rolled_back' | 'imported' | 'exported' | 'draft_deleted';

export interface WorkflowPublishEventRecord {
  id: string;
  name: string;
  action: WorkflowPublishAction;
  detail: Record<string, unknown>;
  actor: string;
  created_at: string;
}

export interface WorkflowPublishResult {
  definition: WorkflowDefinitionRecord;
  pointer: WorkflowPublishedRecord;
  /** True when the bytes were already published under this name: the replay returns the existing definition
   * and the pointer again, so concurrent publishers of the same draft bytes converge on one version. */
  replayed: boolean;
}

export interface WorkflowPreviewResult {
  validation: WorkflowPublishValidation;
  /** The order a run's advance would walk; empty unless the validation passed. */
  order: string[];
}

/** The workflow-name contract the engine's `createDefinition` already enforces; drafts publish under it. */
const WORKFLOW_NAME = /^[a-z0-9][a-z0-9-_]{1,63}$/;

interface DraftRow extends WorkflowDraftRecord {}
interface PointerRow extends WorkflowPublishedRecord {}
interface EventRow extends Omit<WorkflowPublishEventRecord, 'detail'> { detail_json: string }

const draftOf = (row: DraftRow): WorkflowDraftRecord => ({ ...row });
const pointerOf = (row: PointerRow): WorkflowPublishedRecord => ({ ...row });
const eventOf = (row: EventRow): WorkflowPublishEventRecord => {
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.detail_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  } catch { /* as everywhere: a corrupted detail reads as empty */ }
  const { detail_json, ...rest } = row;
  return { ...rest, detail };
};

const SELECT_DRAFT = 'SELECT * FROM workflow_drafts';
const SELECT_POINTER = 'SELECT * FROM workflow_published';
const SELECT_EVENT = 'SELECT * FROM workflow_publish_events';

/** The assertion helper for the envelope contract: every field the format requires, exactly one way. */
function envelopeOf(value: unknown): WorkflowEnvelope {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new WorkflowDefinitionInvalidError(['The envelope is an object']);
  }
  const raw = value as Record<string, unknown>;
  if (raw.format !== WORKFLOW_ENVELOPE_FORMAT) {
    throw new WorkflowDefinitionInvalidError([`envelope format is "${WORKFLOW_ENVELOPE_FORMAT}"`]);
  }
  if (raw.version !== WORKFLOW_ENVELOPE_VERSION) {
    throw new WorkflowDefinitionInvalidError([`envelope version is ${WORKFLOW_ENVELOPE_VERSION}`]);
  }
  if (typeof raw.name !== 'string' || !WORKFLOW_NAME.test(raw.name)) {
    throw new WorkflowDefinitionInvalidError(['envelope name is 2–64 lowercase letters, digits, dashes or underscores']);
  }
  const document = raw.document;
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new WorkflowDefinitionInvalidError(['envelope document is an object with a steps array']);
  }
  if (typeof raw.document_sha256 !== 'string' || raw.document_sha256.length !== 64) {
    throw new WorkflowDefinitionInvalidError(['envelope document_sha256 is the 64-character canonical checksum']);
  }
  const sha256 = createHash('sha256').update(canonicalJson(document), 'utf8').digest('hex');
  if (sha256 !== raw.document_sha256) {
    throw new WorkflowDefinitionInvalidError(['envelope document_sha256 does not match its document']);
  }
  return {
    format: raw.format, version: raw.version, name: raw.name,
    document, document_sha256: raw.document_sha256,
  };
}

export class WorkflowDesignerRepository {
  constructor(private readonly db: Sqlite.Database) {}

  /**
   * Creates a draft from one of the four sources: blank (the given document or an empty steps array — a
   * draft may be a half-written document, publish-time validation is where it must pass), the Hulane
   * development template, an existing published version, or an import envelope. Only the draft row lands,
   * plus its audit event; never a definition row.
   */
  createDraft(input: {
    name: string; source: WorkflowDraftSource; actor: string;
    document?: unknown; projectId?: string | null;
    fromDefinitionId?: string; envelope?: unknown;
  }): WorkflowDraftRecord {
    const { name, source, actor } = input;
    if (typeof name !== 'string' || !WORKFLOW_NAME.test(name)) {
      throw new Error('A workflow name is 2–64 lowercase letters, digits, dashes or underscores');
    }
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) {
      throw new Error('An actor is 1–100 characters');
    }
    if (input.projectId !== undefined && input.projectId !== null &&
        (typeof input.projectId !== 'string' ||
         !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.projectId))) {
      throw new Error('A project id is a UUID');
    }
    let document: unknown;
    if (source === 'blank') {
      document = input.document === undefined ? { steps: [] } : input.document;
      if (document === null || typeof document !== 'object' || Array.isArray(document)) {
        throw new Error('A draft document is an object');
      }
    } else if (source === 'template') {
      document = JSON.parse(JSON.stringify(HULANE_DEV_TEMPLATE)) as unknown;
    } else if (source === 'copy') {
      const origin = new WorkflowRepository(this.db).findDefinition(input.fromDefinitionId ?? '');
      if (origin === null) throw new Error('Workflow definition not found');
      document = JSON.parse(origin.schema_json) as unknown;
    } else if (source === 'import') {
      document = envelopeOf(input.envelope).document;
    } else {
      throw new Error('A draft source is one of blank, template, copy, import');
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.transaction((): void => {
      if (input.projectId !== undefined && input.projectId !== null) {
        const project = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(input.projectId);
        if (project === undefined) throw new Error('Project not found');
      }
      this.db.prepare(`
        INSERT INTO workflow_drafts(id, name, project_id, document_json, revision, actor, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?, ?)
      `).run(id, name, input.projectId ?? null, JSON.stringify(document), actor, now, now);
      this.appendEvent(name, source === 'import' ? 'imported' : 'draft_saved', {
        draft_id: id, source,
      }, actor, now);
    }).immediate();
    return this.findDraft(id)!;
  }

  /** Replaces a draft's document under the CAS revision: two editors cannot overwrite each other. */
  updateDraft(draftId: string, expectedRevision: number, document: unknown, actor: string): WorkflowDraftRecord {
    if (document === null || typeof document !== 'object' || Array.isArray(document)) {
      throw new Error('A draft document is an object');
    }
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) {
      throw new Error('An actor is 1–100 characters');
    }
    const draft = this.findDraft(draftId);
    if (draft === null) throw new Error('Workflow draft not found');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error('A draft revision is a positive integer');
    }
    const now = new Date().toISOString();
    const changed = this.db.transaction((): boolean => {
      const updated = this.db.prepare(`
        UPDATE workflow_drafts SET document_json = ?, revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ?
      `).run(JSON.stringify(document), now, draftId, expectedRevision).changes === 1;
      if (!updated) return false;
      this.appendEvent(draft.name, 'draft_saved', {
        draft_id: draftId, revision: expectedRevision + 1,
      }, actor, now);
      return true;
    }).immediate();
    if (!changed) throw new WorkflowDraftConflictError();
    return this.findDraft(draftId)!;
  }

  /**
   * Deletes the draft row and appends its `draft_deleted` audit event in one BEGIN IMMEDIATE transaction
   * (REQ-40): the event payload `{ draft_id, revision, project_id }` is read from the draft row before the
   * delete lands, so the audit keeps at least the shape of what vanished (the document bytes themselves are
   * deliberately not snapshotted). An unknown draft id deletes nothing and appends nothing — it answers
   * false. The draft's history, definitions and runs are untouched.
   */
  deleteDraft(draftId: string, actor: string): boolean {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) {
      throw new Error('An actor is 1–100 characters');
    }
    const now = new Date().toISOString();
    return this.db.transaction((): boolean => {
      const draft = this.db.prepare(`${SELECT_DRAFT} WHERE id = ?`).get(draftId) as DraftRow | undefined;
      if (draft === undefined) return false;
      this.db.prepare('DELETE FROM workflow_drafts WHERE id = ?').run(draftId);
      this.appendEvent(draft.name, 'draft_deleted', {
        draft_id: draftId, revision: draft.revision, project_id: draft.project_id,
      }, actor, now);
      return true;
    }).immediate();
  }

  findDraft(draftId: string): WorkflowDraftRecord | null {
    const row = this.db.prepare(`${SELECT_DRAFT} WHERE id = ?`).get(draftId) as DraftRow | undefined;
    return row === undefined ? null : draftOf(row);
  }

  /**
   * REQ-51: deletes one published workflow name outright — every `workflow_publish_events` row of the
   * name, the current-version pointer, and every definition version of the name, in that order, in one
   * BEGIN IMMEDIATE transaction (the publish chain's audit leaves with the definition it audits; the
   * migration-24 comment and the PR say this in the open). The guard runs inside the same transaction:
   * any `workflow_runs` row — terminal included — referencing one of the name's definition versions
   * throws `WorkflowPublishedReferencedError` (reason `run_reference`) and nothing has moved; the caller
   * is pointed at the REQ-47 run cleanup first, never an automatic cascade into runs. A draft of the
   * same name and every sibling name are untouched, and after the delete the name can publish fresh from
   * version 1. An unknown name deletes nothing and answers false.
   */
  deletePublished(name: string, actor: string): boolean {
    if (typeof name !== 'string' || !WORKFLOW_NAME.test(name)) {
      throw new Error('A workflow name is 2–64 lowercase letters, digits, dashes or underscores');
    }
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) {
      throw new Error('An actor is 1–100 characters');
    }
    return this.db.transaction((): boolean => {
      const definitionIds = (this.db.prepare(
        'SELECT id FROM workflow_definitions WHERE name = ? ORDER BY version',
      ).all(name) as Array<{ id: string }>).map(row => row.id);
      if (definitionIds.length === 0) return false;
      // The run-reference guard, fail-closed: one query covers every definition version of the name,
      // terminal runs included — a finished run still proves the definition bytes were executed once.
      const referencing = this.db.prepare(`
        SELECT DISTINCT workflow_runs.id FROM workflow_runs
        JOIN workflow_definitions ON workflow_runs.definition_id = workflow_definitions.id
        WHERE workflow_definitions.name = ? ORDER BY workflow_runs.id
      `).all(name) as Array<{ id: string }>;
      if (referencing.length > 0) throw new WorkflowPublishedReferencedError(referencing.map(row => row.id));
      this.db.prepare('DELETE FROM workflow_publish_events WHERE name = ?').run(name);
      this.db.prepare('DELETE FROM workflow_published WHERE name = ?').run(name);
      const placeholders = definitionIds.map(() => '?').join(', ');
      this.db.prepare(`DELETE FROM workflow_definitions WHERE id IN (${placeholders})`).run(...definitionIds);
      return true;
    }).immediate();
  }

  drafts(): WorkflowDraftRecord[] {
    return (this.db.prepare(`${SELECT_DRAFT} ORDER BY updated_at DESC`).all() as DraftRow[]).map(draftOf);
  }

  /**
   * Publishes a draft: publish-level validation against the injected environment facts (fail-closed without
   * them when the document needs them), then the engine's untouched `createDefinition`, then the pointer
   * upsert, then the audit — one BEGIN IMMEDIATE transaction. The same bytes published concurrently replay:
   * `createDefinition` hands back the existing version, the pointer is idempotent, and the second audit
   * event marks the replay. A failed validation lands nothing.
   */
  publish(
    draftId: string, actor: string,
    options: { facts?: PublishEnvironmentFacts; expectedRevision?: number } = {},
  ): WorkflowPublishResult {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) {
      throw new Error('An actor is 1–100 characters');
    }
    const now = new Date().toISOString();
    const result = this.db.transaction((): WorkflowPublishResult => {
      const draft = this.findDraft(draftId);
      if (draft === null) throw new Error('Workflow draft not found');
      if (options.expectedRevision !== undefined && options.expectedRevision !== draft.revision) {
        throw new WorkflowDraftConflictError();
      }
      let document: unknown;
      try { document = JSON.parse(draft.document_json); }
      catch { throw new WorkflowDefinitionInvalidError(['The draft document is unreadable JSON']); }
      const validation = validateForPublish(document, options.facts);
      if (!validation.valid) throw new WorkflowDefinitionInvalidError(validation.errors);
      const { definition, created } = new WorkflowRepository(this.db).createDefinition(draft.name, document);
      const pointer = this.upsertPointer(definition, actor, now);
      this.appendEvent(draft.name, 'published', {
        draft_id: draftId, definition_id: definition.id, version: definition.version,
        document_sha256: definition.schema_sha256, replayed: !created,
      }, actor, now);
      return { definition, pointer, replayed: !created };
    }).immediate();
    return result;
  }

  /** The single current-version pointer of one workflow name, with the definition it stands on. */
  publishedPointer(name: string): (WorkflowPublishedRecord & { definition: WorkflowDefinitionRecord }) | null {
    if (typeof name !== 'string' || !WORKFLOW_NAME.test(name)) {
      throw new Error('A workflow name is 2–64 lowercase letters, digits, dashes or underscores');
    }
    const row = this.db.prepare(`${SELECT_POINTER} WHERE name = ?`).get(name) as PointerRow | undefined;
    if (row === undefined) return null;
    const definition = new WorkflowRepository(this.db).findDefinition(row.definition_id);
    if (definition === null) return null; // unreachable while the RESTRICT foreign key holds
    return { ...pointerOf(row), definition };
  }

  /**
   * Rolls the pointer back to an existing definition of the same name: the pointer moves, nothing else —
   * no definition row, no run row, only the audit. The move is a CAS on the pointer's current target: a
   * concurrent publish or rollback between the caller's read and this write is refused, never overwritten.
   * Without an explicit target the pointer steps back to the newest version older than the current one.
   */
  rollback(
    name: string, actor: string,
    options: { expectedDefinitionId?: string; toDefinitionId?: string } = {},
  ): WorkflowPublishedRecord {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) {
      throw new Error('An actor is 1–100 characters');
    }
    if (typeof name !== 'string' || !WORKFLOW_NAME.test(name)) {
      throw new Error('A workflow name is 2–64 lowercase letters, digits, dashes or underscores');
    }
    const now = new Date().toISOString();
    this.db.transaction((): void => {
      const current = this.db.prepare(`${SELECT_POINTER} WHERE name = ?`).get(name) as PointerRow | undefined;
      if (current === undefined) throw new Error('Workflow is not published');
      if (options.expectedDefinitionId !== undefined && options.expectedDefinitionId !== current.definition_id) {
        throw new WorkflowPointerConflictError();
      }
      let targetId = options.toDefinitionId;
      if (targetId === undefined) {
        const currentVersion = (this.db.prepare('SELECT version FROM workflow_definitions WHERE id = ?')
          .get(current.definition_id) as { version: number }).version;
        const versions = this.db.prepare(`
          SELECT id FROM workflow_definitions WHERE name = ? AND version < ? ORDER BY version DESC LIMIT 1
        `).all(name, currentVersion) as Array<{ id: string }>;
        if (versions.length === 0) throw new WorkflowPointerConflictError('No older version exists to roll back to');
        targetId = versions[0]!.id;
      }
      const target = this.db.prepare('SELECT id FROM workflow_definitions WHERE id = ? AND name = ?')
        .get(targetId, name) as { id: string } | undefined;
      if (target === undefined) throw new Error('Workflow definition not found');
      const updated = this.db.prepare(`
        UPDATE workflow_published SET definition_id = ?, published_at = ?, actor = ?
        WHERE name = ? AND definition_id = ?
      `).run(targetId, now, actor, name, current.definition_id).changes === 1;
      if (!updated) throw new WorkflowPointerConflictError();
      this.appendEvent(name, 'rolled_back', {
        from_definition_id: current.definition_id, to_definition_id: targetId,
      }, actor, now);
    }).immediate();
    return this.rawPointer(name);
  }

  /** Exports a published definition as the versioned envelope: the canonical bytes travel unchanged. */
  exportDefinition(definitionId: string, actor: string): WorkflowEnvelope {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 100) {
      throw new Error('An actor is 1–100 characters');
    }
    const definition = new WorkflowRepository(this.db).findDefinition(definitionId);
    if (definition === null) throw new Error('Workflow definition not found');
    const document = JSON.parse(definition.schema_json) as unknown;
    const envelope: WorkflowEnvelope = {
      format: WORKFLOW_ENVELOPE_FORMAT, version: WORKFLOW_ENVELOPE_VERSION,
      name: definition.name, document, document_sha256: definition.schema_sha256,
    };
    this.appendEvent(definition.name, 'exported', {
      definition_id: definition.id, version: definition.version, document_sha256: definition.schema_sha256,
    }, actor, new Date().toISOString());
    return envelope;
  }

  /** Imports an envelope as a draft. The format is checked strictly; publishing stays an explicit act. */
  importEnvelope(
    envelope: unknown, actor: string, options: { projectId?: string | null } = {},
  ): WorkflowDraftRecord {
    const parsed = envelopeOf(envelope);
    return this.createDraft({
      name: parsed.name, source: 'import', actor,
      envelope: parsed, projectId: options.projectId,
    });
  }

  /** The read-only preview: publish-level validation plus the advance order. Nothing is written anywhere. */
  preview(draftId: string, facts?: PublishEnvironmentFacts): WorkflowPreviewResult {
    const draft = this.findDraft(draftId);
    if (draft === null) throw new Error('Workflow draft not found');
    let document: unknown;
    try { document = JSON.parse(draft.document_json); }
    catch {
      return { validation: { valid: false, errors: ['The draft document is unreadable JSON'] }, order: [] };
    }
    const validation = validateForPublish(document, facts);
    return { validation, order: validation.valid ? validation.order : [] };
  }

  /** The audit trail, newest last; optionally scoped to one workflow name. */
  eventsOf(name?: string): WorkflowPublishEventRecord[] {
    const rows = (name === undefined
      ? this.db.prepare(`${SELECT_EVENT} ORDER BY created_at ASC, rowid ASC`).all()
      : this.db.prepare(`${SELECT_EVENT} WHERE name = ? ORDER BY created_at ASC, rowid ASC`).all(name)) as EventRow[];
    return rows.map(eventOf);
  }

  /**
   * Every current-version pointer, newest first, each with the definition it stands on. A read-only
   * addition of REQ-27 (WB-027 CP2) for the start face and the template library's published list —
   * the publish transaction, the rollback and the envelope semantics are untouched; this only reads.
   */
  publishedPointers(): Array<WorkflowPublishedRecord & { definition: WorkflowDefinitionRecord }> {
    const rows = this.db.prepare(`${SELECT_POINTER} ORDER BY published_at DESC`).all() as PointerRow[];
    const definitions = new WorkflowRepository(this.db);
    return rows.flatMap(row => {
      const definition = definitions.findDefinition(row.definition_id);
      // Unreachable while the RESTRICT foreign key holds; a reader of pointers never repairs one.
      return definition === null ? [] : [{ ...pointerOf(row), definition }];
    });
  }

  /**
   * The pointer upsert inside the publish transaction: one row per name, always pointing at a definition.
   * Public since REQ-27 (WB-027 CP2) for the scheduler channel's pointer wiring — the dispatch binding
   * get-or-creates the default template definition and backfills this name's pointer row through this
   * very statement, unchanged; publish keeps calling it inside its own transaction as before.
   */
  upsertPointer(definition: WorkflowDefinitionRecord, actor: string, now: string): WorkflowPublishedRecord {
    this.db.prepare(`
      INSERT INTO workflow_published(name, definition_id, published_at, actor)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET definition_id = excluded.definition_id, published_at = excluded.published_at, actor = excluded.actor
    `).run(definition.name, definition.id, now, actor);
    return this.rawPointer(definition.name);
  }

  private rawPointer(name: string): WorkflowPublishedRecord {
    return pointerOf(this.db.prepare(`${SELECT_POINTER} WHERE name = ?`).get(name) as PointerRow);
  }

  /** The audit append: the detail passes the redaction layer (the WB-014 precedent) before it lands. */
  private appendEvent(
    name: string, action: WorkflowPublishAction,
    detail: Record<string, unknown>, actor: string, now: string,
  ): void {
    this.db.prepare(`
      INSERT INTO workflow_publish_events(id, name, action, detail_json, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), name, action, JSON.stringify(redactPayload(detail)), actor, now);
  }
}
