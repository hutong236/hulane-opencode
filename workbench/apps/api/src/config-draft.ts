import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  ROSTER_FILE_NAME, ROSTER_FORBIDDEN_TOOLS, parseRosterDocument,
  type AgentRosterEntry, type WorkflowRosterDocument, type WorkbenchDatabase,
} from '@hulane/workbench-database';
import { actorGuard, beforeGuard } from './query-guards.js';

/**
 * WB-026 CP2: the in-process configuration draft engine and its controlled write surface for one
 * registered project — at most one draft per project, a content-hash CAS against the disk file, a
 * path-by-path diff preview, a controlled save that refuses any protected-key change with a fixed
 * reason, and a timestamped backup list with a guarded restore. The red lines this module enforces:
 * drafts never write anything (the baseline is always the disk file itself), every write to
 * `opencode.json` passes format validation, the baseline conflict check and the protected-key
 * refusal matrix, and every overwrite first copies the existing file to
 * `<file>.hulane-opencode.bak.<timestamp>` (the `bin/install.mjs` layout). Drafts live in this
 * process only: an API restart discards them, and every draft answer says so. The protected-key
 * predicate is re-implemented here from the WB-011 semantics (hulane-diagnostics.ts:166-181) —
 * that module stays untouched. Routes take no path from any request: the target file is only ever
 * a registered project's `opencode.json`.
 *
 * REQ-41 (docs/06 U6 closure): the write surface is audited. Every guard-chain refusal and every
 * success of the save and restore engines lands one append-only `config_write_events` row through
 * the repository (refusals carry their fixed reason and the offline fingerprint of the content the
 * write would have landed; successes carry the hash of the bytes actually written and the bare
 * backup name). Pre-guard errors — an unknown draft, a malformed request, a missing backup, the
 * registered-project gate — leave no trace: nothing was attempted against the disk. The audit is
 * pure addition: no guard, status code, reason code or response shape below exists because of it.
 */

type JsonObject = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
/** The installer's backup layout: `<file>.hulane-opencode.bak.<Date.now()>`, beside the file. */
const BACKUP_PATTERN = /^opencode\.json\.hulane-opencode\.bak\.(\d{1,15})$/;
/** The protected MCP entry the installer owns; the draft engine refuses every change to it. */
const PROTECTED_MCP = 'hulane-control';
/** The final deny rule the installer appends; its presence, lastness and un-weakened state are protected. */
const DENY_RULE: JsonObject = { action: 'hulane-control_*', resource: '*', effect: 'deny' };
const SHELL_ASK_RULE: JsonObject = { action: 'shell', resource: '*', effect: 'ask' };

export interface ConfigDraftRecord {
  projectId: string;
  /** The house CAS counter: 1 at creation, +1 per accepted update. A stale revision is refused. */
  revision: number;
  content: JsonObject;
  /** Content hash of the disk file the draft was created against; the save conflict check re-reads it. */
  baselineSha256: string;
  createdAt: string;
  updatedAt: string;
  /** Drafts are in-process by design; this string is echoed in every answer so the UI can declare it. */
  persistence: 'in_process_restart_discards';
}

export interface ConfigDiffChange {
  op: 'added' | 'updated' | 'removed';
  /** RFC 6901 JSON Pointer into the configuration object, e.g. `/mcp/servers/weather`. */
  path: string;
  before?: unknown;
  after?: unknown;
}

export interface ConfigDiff {
  baselineSha256: string;
  currentSha256: string;
  /** True when the disk file changed after the draft baseline: the save will be refused with 409. */
  conflict: boolean;
  changes: ConfigDiffChange[];
  summary: { added: number; updated: number; removed: number };
  protection: {
    evaluable: boolean;
    /** Reasons the save engine would refuse this draft right now, in check order. */
    refusalReasons: ProtectionReason[];
  };
}

export interface ConfigBackupEntry {
  /** The bare file name beside `opencode.json`; never an absolute path. */
  file: string;
  timestamp: number;
  sha256: string;
}

/**
 * The fixed protected-key refusal reasons. Each matrix case has exactly one code; the save and
 * restore engines return them in this check order and never write on refusal.
 */
export type ProtectionReason =
  | 'protected_mcp_deleted'
  | 'protected_mcp_disabled'
  | 'protected_mcp_modified'
  | 'protected_deny_deleted'
  | 'protected_deny_added'
  | 'protected_shell_ask_deleted'
  | 'protected_shell_ask_added'
  | 'protected_policy_weakened'
  | 'protected_policy_modified'
  | 'protected_deny_not_last';

/** The fixed error text per refusal reason; the reason field is the contract, this is its wording. */
export const PROTECTION_REJECTION_TEXT: Record<ProtectionReason, string> = {
  protected_mcp_deleted: 'The protected mcp.servers.hulane-control entry must not be deleted',
  protected_mcp_disabled: 'The protected mcp.servers.hulane-control entry must not be disabled',
  protected_mcp_modified: 'The protected mcp.servers.hulane-control entry must not be modified',
  protected_deny_deleted: 'The hulane-control_* final deny rule must not be deleted',
  protected_deny_added: 'The protected permission baseline must not be changed; the installer owns the deny rule',
  protected_deny_not_last: 'The hulane-control_* final deny rule must stay the last permission entry',
  protected_shell_ask_deleted: 'The shell "ask" baseline rule must not be deleted',
  protected_shell_ask_added: 'The protected permission baseline must not be changed; the installer owns the shell ask baseline',
  protected_policy_weakened: 'A generic allow or ask after the final deny weakens the protected policy',
  protected_policy_modified: 'The weakening state of the protected policy must not be changed',
};

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepEquals(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => deepEquals(item, right[index]));
  }
  if (isObject(left) && isObject(right)) {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return leftKeys.length === rightKeys.length &&
      leftKeys.every((key, index) => key === rightKeys[index] && deepEquals(left[key], right[key]));
  }
  return false;
}

const escapePointerToken = (token: string): string => token.replace(/~/g, '~0').replace(/\//g, '~1');

/**
 * The path-by-path diff of two configuration values: objects recurse into their keys, arrays into
 * their indices, and every other difference is one update with both values. Pure — nothing here
 * touches a file — and deterministic: keys and indices are walked in sorted/index order.
 */
export function diffConfigValues(before: unknown, after: unknown, pointer = ''): ConfigDiffChange[] {
  if (isObject(before) && isObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    const changes: ConfigDiffChange[] = [];
    for (const key of keys) {
      const child = `${pointer}/${escapePointerToken(key)}`;
      const inBefore = Object.prototype.hasOwnProperty.call(before, key);
      const inAfter = Object.prototype.hasOwnProperty.call(after, key);
      if (!inBefore) changes.push({ op: 'added', path: child, after: after[key] });
      else if (!inAfter) changes.push({ op: 'removed', path: child, before: before[key] });
      else changes.push(...diffConfigValues(before[key], after[key], child));
    }
    return changes;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const changes: ConfigDiffChange[] = [];
    for (let index = 0; index < Math.max(before.length, after.length); index++) {
      const child = `${pointer}/${index}`;
      if (index >= before.length) changes.push({ op: 'added', path: child, after: after[index] });
      else if (index >= after.length) changes.push({ op: 'removed', path: child, before: before[index] });
      else changes.push(...diffConfigValues(before[index], after[index], child));
    }
    return changes;
  }
  return deepEquals(before, after) ? [] : [{ op: 'updated', path: pointer || '/', before, after }];
}

interface ProtectedPolicyEval {
  mcpDeny: boolean;
  denyLast: boolean;
  weakened: boolean;
  shellAsk: boolean;
}

/**
 * The WB-011 protected-policy predicate (hulane-diagnostics.ts:166-181), re-implemented on an
 * arbitrary configuration object so the WB-011 module itself stays untouched: deny existence,
 * deny-last among matching rules, the weakened flag and the shell-ask baseline.
 */
export function evaluateProtectedPolicy(config: JsonObject): ProtectedPolicyEval {
  const rules = Array.isArray(config.permissions) ? config.permissions.filter(isObject) : [];
  const shellAsk = rules.some((rule) =>
    rule.action === 'shell' && rule.resource === '*' && rule.effect === 'ask');
  const mcpDeny = rules.some((rule) =>
    rule.action === 'hulane-control_*' && rule.resource === '*' && rule.effect === 'deny');
  const matchingRules = rules.filter((rule) =>
    rule.resource === '*' && typeof rule.action === 'string' &&
    (rule.action === '*' || rule.action.startsWith('hulane-control')));
  const lastMatching = matchingRules[matchingRules.length - 1];
  const denyLast = lastMatching !== undefined && lastMatching.effect === 'deny';
  const weakened = mcpDeny && lastMatching !== undefined && lastMatching.effect !== 'deny';
  return { mcpDeny, denyLast, weakened, shellAsk };
}

interface ProtectedEntryState {
  present: boolean;
  disabled: boolean;
  value: unknown;
}

const protectedEntryState = (config: JsonObject): ProtectedEntryState => {
  const servers = isObject(config.mcp) && isObject((config.mcp as JsonObject).servers)
    ? (config.mcp as JsonObject).servers as JsonObject : {};
  const present = Object.prototype.hasOwnProperty.call(servers, PROTECTED_MCP);
  const value = servers[PROTECTED_MCP];
  return { present, value, disabled: isObject(value) && value.disabled === true };
};

/** The deny rule is "last" when it is the final element of the permissions array itself. */
const denyIsLastEntry = (config: JsonObject): boolean => {
  if (!Array.isArray(config.permissions)) return false;
  const entries = config.permissions as unknown[];
  const last = entries[entries.length - 1];
  return entries.length > 0 && isObject(last) && deepEquals(last, DENY_RULE);
};

/**
 * The protected-key refusal matrix: every change a draft makes to a protected key, in check order,
 * each with its fixed reason and whether the change weakens the protection. The save engine refuses
 * every finding; the restore engine refuses only the weakening ones (restoring more protection is
 * recovery, and its approved scenario scopes the refusal to weakening differences).
 */
export function protectedKeyFindings(disk: JsonObject, draft: JsonObject): Array<{
  reason: ProtectionReason; weakening: boolean;
}> {
  const findings: Array<{ reason: ProtectionReason; weakening: boolean }> = [];
  const diskEntry = protectedEntryState(disk);
  const draftEntry = protectedEntryState(draft);
  if (diskEntry.present && !draftEntry.present) {
    findings.push({ reason: 'protected_mcp_deleted', weakening: true });
  } else if (draftEntry.present && diskEntry.present) {
    if (draftEntry.disabled && !diskEntry.disabled) {
      findings.push({ reason: 'protected_mcp_disabled', weakening: true });
    } else if (!deepEquals(diskEntry.value, draftEntry.value)) {
      findings.push({ reason: 'protected_mcp_modified', weakening: true });
    }
  } else if (draftEntry.present && !diskEntry.present) {
    findings.push({ reason: 'protected_mcp_modified', weakening: false });
  }
  const diskPolicy = evaluateProtectedPolicy(disk);
  const draftPolicy = evaluateProtectedPolicy(draft);
  if (diskPolicy.mcpDeny && !draftPolicy.mcpDeny) {
    findings.push({ reason: 'protected_deny_deleted', weakening: true });
  } else if (!diskPolicy.mcpDeny && draftPolicy.mcpDeny) {
    findings.push({ reason: 'protected_deny_added', weakening: false });
  }
  if (diskPolicy.shellAsk && !draftPolicy.shellAsk) {
    findings.push({ reason: 'protected_shell_ask_deleted', weakening: true });
  } else if (!diskPolicy.shellAsk && draftPolicy.shellAsk) {
    findings.push({ reason: 'protected_shell_ask_added', weakening: false });
  }
  if (draftPolicy.weakened && !diskPolicy.weakened) {
    findings.push({ reason: 'protected_policy_weakened', weakening: true });
  } else if (diskPolicy.weakened && !draftPolicy.weakened) {
    findings.push({ reason: 'protected_policy_modified', weakening: false });
  }
  const diskDenyLast = denyIsLastEntry(disk);
  const draftDenyLast = denyIsLastEntry(draft);
  if (diskDenyLast && !draftDenyLast) {
    findings.push({ reason: 'protected_deny_not_last', weakening: true });
  } else if (!diskDenyLast && draftDenyLast) {
    findings.push({ reason: 'protected_deny_not_last', weakening: false });
  }
  return findings;
}

/** The save-engine policy: any protected-key change is refused. */
export const saveRefusalReasons = (disk: JsonObject, draft: JsonObject): ProtectionReason[] =>
  protectedKeyFindings(disk, draft).map(finding => finding.reason);

/** The restore-engine policy: only weakening differences are refused; strengthening is recovery. */
export const restoreRefusalReasons = (disk: JsonObject, backup: JsonObject): ProtectionReason[] =>
  protectedKeyFindings(disk, backup).filter(finding => finding.weakening).map(finding => finding.reason);

/* ------------------------------ The draft engine ---------------------------- */

interface DiskConfigRead {
  state: 'absent' | 'parsed' | 'malformed' | 'not_object' | 'unreadable';
  text: string | null;
  value: JsonObject;
}

/** Read `opencode.json` only, exactly the states the CP1 scan reports; JSONC is never guessed at. */
function readDiskConfig(repoRoot: string): DiskConfigRead {
  const jsonPath = join(repoRoot, 'opencode.json');
  if (!existsSync(jsonPath)) return { state: 'absent', text: null, value: {} };
  let text: string;
  try { text = readFileSync(jsonPath, 'utf8'); }
  catch { return { state: 'unreadable', text: null, value: {} }; }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return { state: 'malformed', text, value: {} }; }
  if (!isObject(parsed)) return { state: 'not_object', text, value: {} };
  return { state: 'parsed', text, value: parsed };
}

/** An absent or unreadable file hashes the empty string: both refuse at the format step anyway. */
function hashDiskState(disk: DiskConfigRead): string {
  return createHash('sha256').update(disk.text ?? '').digest('hex');
}

interface RegisteredProject {
  id: string;
  repo_root: string;
}

/** The registeredProject precedent of the CP1 scan: 400 invalid ID, 404 unknown, 409 unavailable repo. */
function registeredProject(reply: FastifyReply, database: () => WorkbenchDatabase, id: string): RegisteredProject | null {
  if (!UUID.test(id)) {
    reply.code(400).send({ error: 'Invalid project ID' });
    return null;
  }
  const project = database().projects.find(id);
  if (project === null) {
    reply.code(404).send({ error: 'Project not found' });
    return null;
  }
  if (!existsSync(project.repo_root)) {
    reply.code(409).send({ error: 'Registered repository is unavailable', reason: 'repository_unavailable' });
    return null;
  }
  return { id: project.id, repo_root: project.repo_root };
}

/** The fixed refusal answer: the reason field is the contract, the text never echoes a local path. */
const refuse = (reply: FastifyReply, status: 400 | 404 | 409, error: string, reason: string): FastifyReply =>
  reply.code(status).send({ error, reason });

/**
 * REQ-41: the audit actor follows the workflow-designer precedent — a plausible body-provided name
 * passes through, everything else (absent body included) defaults to 'web', which is what the web
 * client sends today. The 1–100 actor contract the table's CHECK enforces is never violated by this.
 */
const actorOf = (body: unknown): string => {
  const actor = body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>).actor : undefined;
  return typeof actor === 'string' && actor.trim() !== '' && actor.length <= 100 ? actor : 'web';
};

/** One audit trace's content: everything a `config_write_events` row needs beyond scope and actor. */
interface ConfigWriteAuditLine {
  operation: 'save' | 'restore';
  result: 'succeeded' | 'refused';
  /** The fixed reason code; present exactly for refusals (the repository validates the same rule). */
  reason?: string;
  contentSha256: string;
  /** The bare backup file name when the write created one; never a path. */
  backupFile?: string | null;
}

/** Appends one audit row for a controlled write on a registered project's configuration. */
const auditLine = (
  database: () => WorkbenchDatabase, projectId: string, actor: string, line: ConfigWriteAuditLine,
): void => {
  database().configAudit.append({
    scope: 'project',
    operation: line.operation,
    result: line.result,
    ...(line.reason === undefined ? {} : { reason: line.reason }),
    contentSha256: line.contentSha256,
    backupFile: line.backupFile ?? null,
    actor,
  });
};

const draftOf = (record: ConfigDraftRecord): ConfigDraftRecord => ({ ...record, content: { ...record.content } });

/**
 * Register the WB-026 CP2 routes. Every write to the disk goes through the same guard sequence:
 * baseline conflict, then format validation, then the protected-key matrix, then backup, then write.
 * The draft store is a plain in-process map — one draft per project, discarded on restart, declared
 * as such everywhere.
 */
export function registerConfigDraftRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {
  const drafts = new Map<string, ConfigDraftRecord>();

  app.get<{ Params: { id: string } }>('/api/projects/:id/configuration/draft', async (request, reply) => {
    const project = registeredProject(reply, database, request.params.id);
    if (project === null) return reply;
    const record = drafts.get(project.id);
    if (record === undefined) {
      return refuse(reply, 404, 'No configuration draft exists for this project', 'no_draft');
    }
    return { draft: draftOf(record) };
  });

  app.post<{ Params: { id: string }; Body: { content?: unknown } }>('/api/projects/:id/configuration/draft',
    async (request, reply) => {
      const project = registeredProject(reply, database, request.params.id);
      if (project === null) return reply;
      if (!isObject(request.body?.content)) {
        return refuse(reply, 400, 'Draft content must be a JSON object', 'format_invalid_content');
      }
      if (drafts.has(project.id)) {
        return refuse(reply, 409, 'A configuration draft already exists for this project', 'draft_exists');
      }
      const disk = readDiskConfig(project.repo_root);
      const now = new Date().toISOString();
      const record: ConfigDraftRecord = {
        projectId: project.id,
        revision: 1,
        content: request.body.content,
        baselineSha256: hashDiskState(disk),
        createdAt: now,
        updatedAt: now,
        persistence: 'in_process_restart_discards',
      };
      drafts.set(project.id, record);
      return reply.code(201).send({ draft: draftOf(record) });
    });

  app.put<{ Params: { id: string }; Body: { content?: unknown; expectedRevision?: unknown } }>(
    '/api/projects/:id/configuration/draft', async (request, reply) => {
      const project = registeredProject(reply, database, request.params.id);
      if (project === null) return reply;
      const record = drafts.get(project.id);
      if (record === undefined) {
        return refuse(reply, 404, 'No configuration draft exists for this project', 'no_draft');
      }
      const body = request.body;
      if (!isObject(body?.content) || !Number.isSafeInteger(body.expectedRevision) ||
          (body.expectedRevision as number) < 1) {
        return refuse(reply, 400, 'Draft update requires JSON object content and the expected revision',
          'format_invalid_content');
      }
      if ((body.expectedRevision as number) !== record.revision) {
        return refuse(reply, 409, 'The draft changed since it was loaded', 'draft_revision_conflict');
      }
      record.content = body.content;
      record.revision += 1;
      record.updatedAt = new Date().toISOString();
      return { draft: draftOf(record) };
    });

  app.delete<{ Params: { id: string } }>('/api/projects/:id/configuration/draft', async (request, reply) => {
    const project = registeredProject(reply, database, request.params.id);
    if (project === null) return reply;
    if (!drafts.delete(project.id)) {
      return refuse(reply, 404, 'No configuration draft exists for this project', 'no_draft');
    }
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id/configuration/diff', async (request, reply) => {
    const project = registeredProject(reply, database, request.params.id);
    if (project === null) return reply;
    const record = drafts.get(project.id);
    if (record === undefined) {
      return refuse(reply, 404, 'No configuration draft exists for this project', 'no_draft');
    }
    const disk = readDiskConfig(project.repo_root);
    const currentSha256 = hashDiskState(disk);
    const changes = diffConfigValues(disk.value, record.content);
    const evaluable = disk.state === 'parsed' || disk.state === 'absent';
    return {
      diff: {
        baselineSha256: record.baselineSha256,
        currentSha256,
        conflict: currentSha256 !== record.baselineSha256,
        changes,
        summary: {
          added: changes.filter(change => change.op === 'added').length,
          updated: changes.filter(change => change.op === 'updated').length,
          removed: changes.filter(change => change.op === 'removed').length,
        },
        protection: {
          evaluable,
          refusalReasons: evaluable ? saveRefusalReasons(disk.value, record.content) : [],
        },
      },
    };
  });

  app.post<{ Params: { id: string }; Body: { actor?: unknown } }>(
    '/api/projects/:id/configuration/save', async (request, reply) => {
      const project = registeredProject(reply, database, request.params.id);
      if (project === null) return reply;
      const record = drafts.get(project.id);
      if (record === undefined) {
        return refuse(reply, 404, 'No configuration draft exists for this project', 'no_draft');
      }
      const actor = actorOf(request.body);
      // REQ-41: the attempted write's fingerprint — the exact serialization the save would land, hashed
      // offline before anything is touched; every guard-chain refusal records it.
      const attemptedSha256 = createHash('sha256')
        .update(`${JSON.stringify(record.content, null, 2)}\n`).digest('hex');
      // A refusal's trace is best-effort: the refusal's HTTP face never changes because of the audit,
      // so a failed insert here is logged and the fixed refusal still answers.
      const refuseAudited = (status: 400 | 404 | 409, error: string, reason: string): FastifyReply => {
        try {
          auditLine(database, project.id, actor, {
            operation: 'save', result: 'refused', reason, contentSha256: attemptedSha256, backupFile: null,
          });
        } catch (error) {
          request.log.error({ err: error, projectId: project.id, operation: 'save', result: 'refused', reason },
            'config write audit insert failed on a refused save');
        }
        return refuse(reply, status, error, reason);
      };
      const disk = readDiskConfig(project.repo_root);
      // 1. Baseline conflict: the disk file changed after the draft baseline — never overwrite that.
      if (hashDiskState(disk) !== record.baselineSha256) {
        return refuseAudited(409, 'The configuration file changed since the draft baseline', 'baseline_conflict');
      }
      // 2. Format guards: JSONC co-existence and an existing file that is not a JSON object.
      if (existsSync(join(project.repo_root, 'opencode.jsonc'))) {
        return refuseAudited(400,
          'opencode.jsonc exists; the workbench only writes opencode.json and refuses ambiguous layouts',
          'format_jsonc_conflict');
      }
      if (disk.state === 'malformed' || disk.state === 'not_object' || disk.state === 'unreadable') {
        return refuseAudited(400, 'The existing opencode.json is not a readable JSON object', 'format_invalid_existing');
      }
      // 3. The protected-key matrix: any protected change refuses with its fixed reason, zero writes.
      const [reason] = saveRefusalReasons(disk.value, record.content);
      if (reason !== undefined) {
        return refuseAudited(400, PROTECTION_REJECTION_TEXT[reason], reason);
      }
      // 4. Backup before write (the installer layout), then write the draft as the installer would.
      const jsonPath = join(project.repo_root, 'opencode.json');
      let backupName: string | null = null;
      if (disk.state === 'parsed') {
        backupName = `opencode.json.hulane-opencode.bak.${Date.now()}`;
        copyFileSync(jsonPath, join(project.repo_root, backupName));
      }
      const written = `${JSON.stringify(record.content, null, 2)}\n`;
      writeFileSync(jsonPath, written, { mode: 0o600 });
      const contentSha256 = createHash('sha256').update(written).digest('hex');
      // 5. The draft served its purpose: saving ends it, and the answer says so.
      drafts.delete(project.id);
      // REQ-41: the success trace, after the bytes are on disk. A failed insert here is the one
      // cross-storage window the Gate A ruling settles with a 500: the caller must never read a save
      // as silently un-audited, and the on-disk state of steps 4–5 is reported in the log.
      try {
        auditLine(database, project.id, actor, {
          operation: 'save', result: 'succeeded', contentSha256, backupFile: backupName,
        });
      } catch (error) {
        request.log.error({ err: error, projectId: project.id, operation: 'save', result: 'succeeded' },
          'config write audit insert failed after the disk write');
        return reply.code(500).send({ error: 'The configuration was saved but its audit record failed' });
      }
      return { saved: true, contentSha256, backupFile: backupName, draftDiscarded: true };
    });

  app.get<{ Params: { id: string } }>('/api/projects/:id/configuration/backups', async (request, reply) => {
    const project = registeredProject(reply, database, request.params.id);
    if (project === null) return reply;
    const backups: ConfigBackupEntry[] = [];
    let names: string[];
    try { names = readdirSync(project.repo_root); }
    catch {
      return reply.code(409).send({ error: 'Registered repository cannot be read', reason: 'repository_unavailable' });
    }
    for (const name of names) {
      const match = BACKUP_PATTERN.exec(name);
      if (match === null) continue;
      try {
        backups.push({
          file: name, timestamp: Number(match[1]),
          sha256: createHash('sha256').update(readFileSync(join(project.repo_root, name))).digest('hex'),
        });
      } catch { /* a backup that vanished between listing and reading is skipped */ }
    }
    backups.sort((left, right) => right.timestamp - left.timestamp);
    return { backups, currentSha256: hashDiskState(readDiskConfig(project.repo_root)) };
  });

  app.post<{ Params: { id: string }; Body: { timestamp?: unknown; expectedContentSha256?: unknown; actor?: unknown } }>(
    '/api/projects/:id/configuration/restore', async (request, reply) => {
      const project = registeredProject(reply, database, request.params.id);
      if (project === null) return reply;
      const body = request.body;
      if (!Number.isSafeInteger(body?.timestamp) || (body.timestamp as number) < 0 ||
          typeof body.expectedContentSha256 !== 'string' || !SHA256.test(body.expectedContentSha256)) {
        return refuse(reply, 400, 'Restore requires a backup timestamp and the content hash the caller saw',
          'format_invalid_request');
      }
      const backupName = `opencode.json.hulane-opencode.bak.${body.timestamp}`;
      const backupPath = join(project.repo_root, backupName);
      if (!existsSync(backupPath)) {
        return refuse(reply, 404, 'No configuration backup exists for this timestamp', 'backup_not_found');
      }
      const actor = actorOf(request.body);
      // REQ-41: the fingerprint of what this restore would write — the backup's bytes once read, the
      // empty-string hash while unreadable (the hashDiskState precedent for unreadable content). Every
      // guard-chain refusal records it; nothing has touched the disk yet.
      let backupSha256 = createHash('sha256').update('').digest('hex');
      // A refusal's trace is best-effort: the refusal's HTTP face never changes because of the audit,
      // so a failed insert here is logged and the fixed refusal still answers.
      const refuseAudited = (status: 400 | 404 | 409, error: string, reason: string): FastifyReply => {
        try {
          auditLine(database, project.id, actor, {
            operation: 'restore', result: 'refused', reason, contentSha256: backupSha256, backupFile: null,
          });
        } catch (error) {
          request.log.error({ err: error, projectId: project.id, operation: 'restore', result: 'refused', reason },
            'config write audit insert failed on a refused restore');
        }
        return refuse(reply, status, error, reason);
      };
      let backupText: string;
      try { backupText = readFileSync(backupPath, 'utf8'); }
      catch {
        return refuseAudited(400, 'The backup content is not readable', 'format_invalid_backup');
      }
      backupSha256 = createHash('sha256').update(backupText).digest('hex');
      let backupValue: unknown;
      try { backupValue = JSON.parse(backupText); }
      catch {
        return refuseAudited(400, 'The backup content is not a valid JSON object', 'format_invalid_backup');
      }
      if (!isObject(backupValue)) {
        return refuseAudited(400, 'The backup content is not a valid JSON object', 'format_invalid_backup');
      }
      const disk = readDiskConfig(project.repo_root);
      // The same guards as the save, against the hash the caller saw when listing the backups.
      if (hashDiskState(disk) !== body.expectedContentSha256) {
        return refuseAudited(409, 'The configuration file changed since it was read', 'baseline_conflict');
      }
      if (existsSync(join(project.repo_root, 'opencode.jsonc'))) {
        return refuseAudited(400,
          'opencode.jsonc exists; the workbench only writes opencode.json and refuses ambiguous layouts',
          'format_jsonc_conflict');
      }
      if (disk.state === 'malformed' || disk.state === 'not_object' || disk.state === 'unreadable') {
        return refuseAudited(400, 'The existing opencode.json is not a readable JSON object', 'format_invalid_existing');
      }
      const [reason] = restoreRefusalReasons(disk.value, backupValue);
      if (reason !== undefined) {
        return refuseAudited(400, PROTECTION_REJECTION_TEXT[reason], reason);
      }
      // Backup the current file before the restore overwrites it, then write the backup verbatim so
      // the restored bytes hash exactly like the chosen backup's listed hash.
      let preRestoreBackup: string | null = null;
      if (disk.state !== 'absent') {
        preRestoreBackup = `opencode.json.hulane-opencode.bak.${Date.now()}`;
        copyFileSync(join(project.repo_root, 'opencode.json'), join(project.repo_root, preRestoreBackup));
      }
      writeFileSync(join(project.repo_root, 'opencode.json'), backupText, { mode: 0o600 });
      // REQ-41: the success trace, after the bytes are on disk. A failed insert here is the one
      // cross-storage window the Gate A ruling settles with a 500: the caller must never read a
      // restore as silently un-audited, and the on-disk state is reported in the log.
      try {
        auditLine(database, project.id, actor, {
          operation: 'restore', result: 'succeeded', contentSha256: backupSha256, backupFile: preRestoreBackup,
        });
      } catch (error) {
        request.log.error({ err: error, projectId: project.id, operation: 'restore', result: 'succeeded' },
          'config write audit insert failed after the disk write');
        return reply.code(500).send({ error: 'The configuration was restored but its audit record failed' });
      }
      return {
        restored: true,
        contentSha256: backupSha256,
        backupFile: preRestoreBackup,
      };
    });

  // REQ-41: the read-only audit query. The registered-project precheck gates the surface (the same
  // 400 invalid ID / 404 unknown / 409 unavailable answer the configuration family already gives) and
  // the query itself is one SELECT: zero writes, and rows that never hold a credential or a local
  // path — the table stores a bare backup file name, never the repo root.
  app.get<{ Params: { id: string } }>('/api/projects/:id/configuration/events', async (request, reply) => {
    const project = registeredProject(reply, database, request.params.id);
    if (project === null) return reply;
    return { events: database().configAudit.eventsOf(project.id) };
  });

  // REQ-51 (Gate A approved): the project scope's batch purge of the audit trail — the destructive
  // counterpart of the read-only query above, gated by the same registered-project precheck (400 invalid
  // ID / 404 unknown / 409 unavailable). `actor` is required (the REQ-47 cleanup convention; it names the
  // purge in the access log, the trace that survives it) and `before` is a required ISO instant, so a
  // bare call can never take the whole trail. The answer is `{ deleted: n }`; the purge itself writes no
  // tombstone audit row (方案 B — the removed interval's chain is not reconstructible, the migration-24
  // comment and the PR say this in the open) and never touches a `scope = 'global'` row. The disk, the
  // config file and its backups are untouched: this channel deletes audit rows, nothing else.
  app.delete<{ Params: { id: string }; Querystring: { before?: string; actor?: string } }>(
    '/api/projects/:id/configuration/events', async (request, reply) => {
      const project = registeredProject(reply, database, request.params.id);
      if (project === null) return reply;
      const query = request.query as { before?: string; actor?: string };
      if (actorGuard(query.actor) === null) {
        return reply.code(400).send({ error: 'Invalid configuration request' });
      }
      const before = beforeGuard(query.before);
      if (before === null) {
        return reply.code(400).send({ error: 'before is required and must be an ISO date' });
      }
      return { deleted: database().configAudit.purgeProjectBefore(before) };
    });
}

/* ----------------------- The workflow execution roster (REQ-43) ----------------------- */

/**
 * The workflow execution roster's controlled config surface (REQ-43): the config-declared register of
 * named agents a workflow may actually execute, one entry per agent with its allowed tool face and its
 * worktree flag. The roster lives beside `opencode.json` in the registered project root — the existing
 * configuration storage, no new table — and it rides the same chain this module enforces for the
 * configuration itself: the registered-project precheck gates the surface (no audit — nothing was
 * attempted), every guard-chain refusal lands one `config_write_events` row through the refuseAudited
 * shape (the fixed reason plus the offline fingerprint of the roster state the write was attempted
 * against), every landed write is backed up first and audited with the hash of the bytes actually
 * written and the bare backup name. bash and shell are refused in any entry — the declaration surface
 * enforces the approved profile shape (R3) before an unprovable tool face can ever reach a proof or a
 * gate. The query route is read-only: one read of the roster file and its hash, zero writes.
 */

/** The roster backup layout, the installer's pattern beside the roster file itself. */
const ROSTER_BACKUP_PATTERN = /^hulane-workflow-roster\.json\.hulane-opencode\.bak\.(\d{1,15})$/;

/** The roster routes' body reader: an object body as itself, anything else as an empty object. */
const bodyOf = (value: unknown): Record<string, unknown> =>
  isObject(value) ? value : {};

interface RosterDiskRead {
  state: 'absent' | 'parsed' | 'invalid';
  value: WorkflowRosterDocument | null;
  /** The byte-exact file content, or null when there is none; the hash fingerprint reads from this. */
  text: string | null;
  errors: string[];
}

/** Reads the roster file only, exactly the three states the roster module's parse reports. */
function readDiskRoster(repoRoot: string): RosterDiskRead {
  const path = join(repoRoot, ROSTER_FILE_NAME);
  if (!existsSync(path)) return { state: 'absent', value: null, text: null, errors: [] };
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch { return { state: 'invalid', value: null, text: null, errors: ['名册文件不可读'] }; }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return { state: 'invalid', value: null, text, errors: ['名册文件不是合法 JSON'] }; }
  const doc = parseRosterDocument(parsed);
  return doc.valid
    ? { state: 'parsed', value: doc.roster, text, errors: [] }
    : { state: 'invalid', value: null, text, errors: doc.errors };
}

const rosterBytes = (roster: WorkflowRosterDocument): string => `${JSON.stringify(roster, null, 2)}\n`;

/** Validates one entry request body's fields; returns the reason code a refusal must carry. */
function entryRequestOf(body: Record<string, unknown>): { entry: AgentRosterEntry } | { reason: string; error: string } {
  const agent = body.agent;
  if (typeof agent !== 'string' || agent.trim() === '' || agent.length > 100) {
    return { reason: 'format_invalid_entry', error: 'agent 名必须是 1–100 字符的非空文本' };
  }
  const tools = body.allowedTools;
  if (!Array.isArray(tools) || tools.length < 1 || tools.length > 24) {
    return { reason: 'format_invalid_entry', error: 'allowedTools 必须是 1–24 个工具名的数组' };
  }
  const cleaned: string[] = [];
  for (const tool of tools) {
    if (typeof tool !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(tool)) {
      return { reason: 'format_invalid_entry', error: `工具名 "${String(tool)}" 必须是 1–64 位小写字母、数字、点、横线或下划线` };
    }
    if (ROSTER_FORBIDDEN_TOOLS.includes(tool)) {
      return { reason: 'tool_forbidden', error: `工具 "${tool}" 不得进入任何执行名册 profile（bash/shell 默认禁入）` };
    }
    if (cleaned.includes(tool)) {
      return { reason: 'format_invalid_entry', error: `工具 "${tool}" 重复` };
    }
    cleaned.push(tool);
  }
  if (typeof body.worktreeRequired !== 'boolean') {
    return { reason: 'format_invalid_entry', error: 'worktreeRequired 必须是布尔值' };
  }
  return { entry: { agent, allowedTools: cleaned, worktreeRequired: body.worktreeRequired } };
}

/**
 * Registers the roster routes on the same guard-chain shape the save and restore engines keep. The
 * agent param is taken from the URL path for the delete and decoded once; the write never takes a path
 * from a request — the target file is only ever a registered project's roster file.
 */
export function registerWorkflowRosterRoutes(app: FastifyInstance, database: () => WorkbenchDatabase): void {

  // The read-only face: the current roster (or null with the parse errors named), and the hash the
  // caller can re-check across a write. Zero writes, no path in the response.
  app.get<{ Params: { id: string } }>('/api/projects/:id/workflow-roster', async (request, reply) => {
    const project = registeredProject(reply, database, request.params.id);
    if (project === null) return reply;
    const disk = readDiskRoster(project.repo_root);
    return {
      roster: disk.value,
      contentSha256: disk.text === null ? null : createHash('sha256').update(disk.text).digest('hex'),
      errors: disk.errors,
    };
  });

  app.put<{ Params: { id: string }; Body: unknown }>('/api/projects/:id/workflow-roster/entries',
    async (request, reply) => {
      const project = registeredProject(reply, database, request.params.id);
      if (project === null) return reply;
      const body = bodyOf(request.body);
      const actor = actorOf(body);
      const disk = readDiskRoster(project.repo_root);
      // The fingerprint the roster write was attempted against: the roster's bytes as they are, or the
      // empty-string hash while there is none — the hashDiskState precedent for absent content.
      const againstSha256 = createHash('sha256').update(disk.text ?? '').digest('hex');
      const refuseAudited = (status: 400 | 404 | 409, error: string, reason: string): FastifyReply => {
        try {
          auditLine(database, project.id, actor, {
            operation: 'save', result: 'refused', reason, contentSha256: againstSha256, backupFile: null,
          });
        } catch (error) {
          request.log.error({ err: error, projectId: project.id, operation: 'save', result: 'refused', reason },
            'config write audit insert failed on a refused roster save');
        }
        return refuse(reply, status, error, reason);
      };
      const entry = entryRequestOf(body);
      if ('reason' in entry) return refuseAudited(400, entry.error, entry.reason);
      if (disk.state === 'invalid') {
        return refuseAudited(400, 'The existing workflow roster is not a valid roster document', 'format_invalid_roster');
      }
      const current = disk.value ?? { entries: [] };
      const entries = current.entries.filter(candidate => candidate.agent !== entry.entry.agent);
      entries.push(entry.entry);
      entries.sort((left, right) => left.agent.localeCompare(right.agent));
      const roster: WorkflowRosterDocument = { entries };
      // Backup before write (the installer layout), then write the roster canonically.
      const rosterPath = join(project.repo_root, ROSTER_FILE_NAME);
      let backupName: string | null = null;
      if (disk.state === 'parsed') {
        backupName = `${ROSTER_FILE_NAME}.hulane-opencode.bak.${Date.now()}`;
        copyFileSync(rosterPath, join(project.repo_root, backupName));
      }
      const written = rosterBytes(roster);
      writeFileSync(rosterPath, written, { mode: 0o600 });
      const contentSha256 = createHash('sha256').update(written).digest('hex');
      // The success trace, after the bytes are on disk — the same cross-storage window the save engine
      // settles with a 500: a roster write must never read as silently un-audited.
      try {
        auditLine(database, project.id, actor, {
          operation: 'save', result: 'succeeded', contentSha256, backupFile: backupName,
        });
      } catch (error) {
        request.log.error({ err: error, projectId: project.id, operation: 'save', result: 'succeeded' },
          'config write audit insert failed after the roster write');
        return reply.code(500).send({ error: 'The workflow roster was saved but its audit record failed' });
      }
      return { saved: true, entry: entry.entry, contentSha256, backupFile: backupName };
    });

  app.delete<{ Params: { id: string; agent: string }; Body: unknown }>(
    '/api/projects/:id/workflow-roster/entries/:agent', async (request, reply) => {
      const project = registeredProject(reply, database, request.params.id);
      if (project === null) return reply;
      const body = bodyOf(request.body);
      const actor = actorOf(body);
      let named: string;
      try { named = decodeURIComponent(request.params.agent); }
      catch { named = request.params.agent; }
      const disk = readDiskRoster(project.repo_root);
      const againstSha256 = createHash('sha256').update(disk.text ?? '').digest('hex');
      const refuseAudited = (status: 400 | 404 | 409, error: string, reason: string): FastifyReply => {
        try {
          auditLine(database, project.id, actor, {
            operation: 'save', result: 'refused', reason, contentSha256: againstSha256, backupFile: null,
          });
        } catch (error) {
          request.log.error({ err: error, projectId: project.id, operation: 'save', result: 'refused', reason },
            'config write audit insert failed on a refused roster removal');
        }
        return refuse(reply, status, error, reason);
      };
      if (typeof named !== 'string' || named.trim() === '' || named.length > 100) {
        return refuseAudited(400, 'agent 名必须是 1–100 字符的非空文本', 'format_invalid_entry');
      }
      if (disk.state === 'invalid') {
        return refuseAudited(400, 'The existing workflow roster is not a valid roster document', 'format_invalid_roster');
      }
      if (disk.value === null) {
        return refuseAudited(404, 'No workflow roster exists for this project', 'roster_absent');
      }
      if (!disk.value.entries.some(candidate => candidate.agent === named)) {
        return refuseAudited(404, `No workflow roster entry exists for agent "${named}"`, 'entry_not_found');
      }
      const roster: WorkflowRosterDocument = {
        entries: disk.value.entries.filter(candidate => candidate.agent !== named),
      };
      const rosterPath = join(project.repo_root, ROSTER_FILE_NAME);
      const backupName = `${ROSTER_FILE_NAME}.hulane-opencode.bak.${Date.now()}`;
      copyFileSync(rosterPath, join(project.repo_root, backupName));
      const written = rosterBytes(roster);
      writeFileSync(rosterPath, written, { mode: 0o600 });
      const contentSha256 = createHash('sha256').update(written).digest('hex');
      try {
        auditLine(database, project.id, actor, {
          operation: 'save', result: 'succeeded', contentSha256, backupFile: backupName,
        });
      } catch (error) {
        request.log.error({ err: error, projectId: project.id, operation: 'save', result: 'succeeded' },
          'config write audit insert failed after the roster removal');
        return reply.code(500).send({ error: 'The workflow roster was saved but its audit record failed' });
      }
      return { saved: true, removed: named, contentSha256, backupFile: backupName };
    });

  // The roster's own backup listing — the configuration backups route's shape, over the roster pattern.
  app.get<{ Params: { id: string } }>('/api/projects/:id/workflow-roster/backups', async (request, reply) => {
    const project = registeredProject(reply, database, request.params.id);
    if (project === null) return reply;
    const backups: Array<{ file: string; timestamp: number; sha256: string }> = [];
    let names: string[];
    try { names = readdirSync(project.repo_root); }
    catch {
      return reply.code(409).send({ error: 'Registered repository cannot be read', reason: 'repository_unavailable' });
    }
    for (const name of names) {
      const match = ROSTER_BACKUP_PATTERN.exec(name);
      if (match === null) continue;
      try {
        backups.push({
          file: name, timestamp: Number(match[1]),
          sha256: createHash('sha256').update(readFileSync(join(project.repo_root, name))).digest('hex'),
        });
      } catch { /* a backup that vanished between listing and reading is skipped */ }
    }
    backups.sort((left, right) => right.timestamp - left.timestamp);
    const disk = readDiskRoster(project.repo_root);
    return {
      backups,
      contentSha256: disk.text === null ? null : createHash('sha256').update(disk.text).digest('hex'),
    };
  });
}
