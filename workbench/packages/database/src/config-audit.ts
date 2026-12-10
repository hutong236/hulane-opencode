import { randomUUID } from 'node:crypto';
import type Sqlite from 'better-sqlite3';
import { redactPayload } from './redaction.js';

/**
 * The configuration write audit of REQ-41 (docs/06 U6 closure). Every controlled write to a registered
 * project's opencode.json — the save and restore engines' guard-chain refusals and their successes —
 * lands one append-only row in `config_write_events` (migration 22): the offline fingerprint of the
 * content the write would have landed, the fixed refusal reason when the guards refused (present exactly
 * when the result is 'refused'), and the bare backup file name whenever the write created one. The table
 * is immutable at the schema level (the no-update/no-delete trigger precedent), so this repository has an
 * insert and a read — nothing else. The event bundle passes the WB-014 redaction layer before it lands,
 * the same structural guard every other audit append here carries.
 */

export type ConfigWriteScope = 'project' | 'global';
export type ConfigWriteOperation = 'save' | 'restore';
export type ConfigWriteResult = 'succeeded' | 'refused';

export interface ConfigWriteEventRecord {
  id: string;
  scope: ConfigWriteScope;
  operation: ConfigWriteOperation;
  result: ConfigWriteResult;
  /** The fixed refusal reason code; present exactly when result is 'refused'. */
  reason: string | null;
  /** Success: the hash of the bytes actually written. Refusal: the fingerprint of the content the write
   * would have landed, computed offline without touching the disk. */
  content_sha256: string;
  /** The bare backup file name beside the config file, or null when none was created; never a path. */
  backup_file: string | null;
  actor: string;
  created_at: string;
}

export interface AppendConfigWriteEventInput {
  scope: ConfigWriteScope;
  operation: ConfigWriteOperation;
  result: ConfigWriteResult;
  /** Required for a refusal (the fixed reason code), forbidden for a success. */
  reason?: string;
  contentSha256: string;
  backupFile?: string | null;
  actor: string;
}

interface EventRow extends ConfigWriteEventRecord {}

const SELECT_EVENT = 'SELECT * FROM config_write_events';

export class ConfigAuditRepository {
  constructor(private readonly db: Sqlite.Database) {}

  /**
   * Appends one audit row. The reason XOR rule is validated here (a refusal carries its fixed reason, a
   * success carries none) so the schema CHECK never surfaces as a raw constraint error, and the actor
   * follows the house 1–100 contract. The bundle passes the redaction layer before the insert — today's
   * fields are fixed enums, a hash, a bare file name and the actor name, so the layer is a structural
   * guard against a credential-shaped field ever riding into storage, not a live filter.
   */
  append(input: AppendConfigWriteEventInput): ConfigWriteEventRecord {
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
      throw new Error('An actor is 1–100 characters');
    }
    if (typeof input.contentSha256 !== 'string' || input.contentSha256.length !== 64) {
      throw new Error('A content hash is the 64-character sha256');
    }
    const refused = input.result === 'refused';
    const reason = refused ? input.reason : undefined;
    if (refused && (typeof reason !== 'string' || reason === '')) {
      throw new Error('A refused write carries its fixed reason');
    }
    if (!refused && input.reason !== undefined) {
      throw new Error('A succeeded write carries no reason');
    }
    const now = new Date().toISOString();
    const event: ConfigWriteEventRecord = {
      id: randomUUID(),
      scope: input.scope,
      operation: input.operation,
      result: input.result,
      reason: reason ?? null,
      content_sha256: input.contentSha256,
      backup_file: input.backupFile ?? null,
      actor: input.actor,
      created_at: now,
    };
    // The WB-014 redaction precedent: the event bundle goes through the denylist before it lands.
    const bundle = redactPayload({
      scope: event.scope,
      operation: event.operation,
      result: event.result,
      reason: event.reason,
      content_sha256: event.content_sha256,
      backup_file: event.backup_file,
      actor: event.actor,
    });
    this.db.prepare(`
      INSERT INTO config_write_events(id, scope, operation, result, reason, content_sha256, backup_file, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.id, bundle.scope as string, bundle.operation as string, bundle.result as string,
      bundle.reason as string | null, bundle.content_sha256 as string,
      bundle.backup_file as string | null, bundle.actor as string, event.created_at,
    );
    return event;
  }

  /**
   * The audit trail, oldest first (the workflow designer's eventsOf precedent order). The optional
   * project-dimension selector narrows to the project scope: the approved table's project dimension is
   * the `scope` column itself (it carries no per-project column — the current writer only writes
   * registered projects' opencode.json, so every row is project-scope and the selector decides between
   * the project dimension and the whole trail). Read-only: a SELECT and nothing else.
   */
  eventsOf(projectId?: string): ConfigWriteEventRecord[] {
    const rows = (projectId === undefined
      ? this.db.prepare(`${SELECT_EVENT} ORDER BY created_at ASC, rowid ASC`).all()
      : this.db.prepare(`${SELECT_EVENT} WHERE scope = 'project' ORDER BY created_at ASC, rowid ASC`).all()) as
      EventRow[];
    return rows.map(row => ({ ...row }));
  }
}
