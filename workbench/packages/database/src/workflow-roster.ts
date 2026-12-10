import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The workflow execution roster of REQ-43: the config-declared register of named agents a workflow may
 * actually execute, one entry per agent with its allowed tool face and its worktree requirement. The
 * roster is the single declaration source for both ends of the authorization chain — the publish-time
 * qualification fact (a definition's named agents must be registered here, else the publish refuses)
 * and the execution-time roster proof (a job proves the live agent's effective permissions ⊆ its entry's
 * profile before any prompt). It lives beside `opencode.json` in the registered project root — the
 * existing configuration storage, no new table — and its writes land through the controlled configuration
 * write chain, so every save and removal is one audited `config_write_events` row.
 *
 * Readers fail closed: an absent, unreadable, malformed or shape-invalid roster file reads as `null`,
 * and every consumer treats `null` as "this agent is not registered". Nothing here ever probes a live
 * server — the only read-only declaration of what an agent may do.
 */

/** The roster file beside `opencode.json`, in the registered project root. */
export const ROSTER_FILE_NAME = 'hulane-workflow-roster.json';

/** One roster entry: who may run, with which tool face, and whether a bound worktree is required. */
export interface AgentRosterEntry {
  /** The named agent id, as the environment discovery lists it: 1–100 characters of non-blank text. */
  agent: string;
  /** The allowed tool face: permission action names, 1–24 unique entries of 1–64 characters each. */
  allowedTools: string[];
  /** True when the step must run in a verified worktree (the non-readonly half of the radius bound). */
  worktreeRequired: boolean;
}

export interface WorkflowRosterDocument {
  entries: AgentRosterEntry[];
}

/** The profile a proof or a gate needs from one entry — the entry minus its name. */
export interface AgentRosterProfile {
  allowedTools: readonly string[];
  worktreeRequired: boolean;
}

/**
 * The tools that only read: a profile is read-only exactly when every tool it allows is one of these —
 * the same surface the built-in read-only agent proves (readonly-agent.ts's READING_ACTIONS), so a
 * read-only profile passthrough keeps the existing chain's strength.
 */
export const READ_ONLY_ROSTER_TOOLS: readonly string[] = ['read', 'glob', 'list'];

/**
 * The tools no roster entry may declare (REQ-43 R3, the approved shape): bash and shell stay out of
 * every profile — the declaration surface refuses them, and a hand-edited roster file carrying one is
 * invalid, so they can never reach a proof or a gate through the roster.
 */
export const ROSTER_FORBIDDEN_TOOLS: readonly string[] = ['bash', 'shell'];

const AGENT_NAME_MAX = 100;
const TOOL_MAX = 64;
const TOOL_LIMIT = 24;
/** A tool is a plain permission action name: lowercase letters, digits, dots, dashes, underscores. */
const TOOL_NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A valid roster document and its itemized errors, the publish-validation shape. */
export type RosterParse =
  | { valid: true; roster: WorkflowRosterDocument }
  | { valid: false; errors: string[] };

/**
 * Validates a roster document: an object with an `entries` array; each entry carries a non-blank agent
 * name (≤100), a non-empty list of 1–24 unique plain tool names (no bash, no shell, nothing longer than
 * 64 characters), and a boolean worktree flag. Duplicate agents are refused — one agent, one entry.
 * Every problem is reported, never just the first.
 */
export function parseRosterDocument(value: unknown): RosterParse {
  const errors: string[] = [];
  if (!isObject(value)) return { valid: false, errors: ['名册文档必须是对象'] };
  const rawEntries = value.entries;
  if (!Array.isArray(rawEntries)) return { valid: false, errors: ['名册文档必须携带 entries 数组'] };
  if (rawEntries.length > 200) errors.push('名册条目至多 200 条');
  const seen = new Set<string>();
  const entries: AgentRosterEntry[] = [];
  for (const [index, raw] of rawEntries.entries()) {
    const label = `entries[${index}]`;
    if (!isObject(raw)) { errors.push(`${label} 必须是对象`); continue; }
    const agent = raw.agent;
    if (typeof agent !== 'string' || agent.trim() === '' || agent.length > AGENT_NAME_MAX) {
      errors.push(`${label}: agent 名必须是 1–${AGENT_NAME_MAX} 字符的非空文本`);
      continue;
    }
    if (seen.has(agent)) { errors.push(`${label}: agent "${agent}" 重复，一个 agent 至多一条目`); continue; }
    seen.add(agent);
    const tools = raw.allowedTools;
    if (!Array.isArray(tools) || tools.length < 1 || tools.length > TOOL_LIMIT) {
      errors.push(`${label}: allowedTools 必须是 1–${TOOL_LIMIT} 个工具名的数组`);
      continue;
    }
    const cleaned: string[] = [];
    let toolsInvalid = false;
    for (const tool of tools) {
      if (typeof tool !== 'string' || !TOOL_NAME.test(tool)) {
        errors.push(`${label}: 工具名 "${String(tool)}" 必须是 1–${TOOL_MAX} 位小写字母、数字、点、横线或下划线`);
        toolsInvalid = true;
        continue;
      }
      if (ROSTER_FORBIDDEN_TOOLS.includes(tool)) {
        errors.push(`${label}: 工具 "${tool}" 不得进入任何执行名册 profile（bash/shell 默认禁入）`);
        toolsInvalid = true;
        continue;
      }
      if (cleaned.includes(tool)) {
        errors.push(`${label}: 工具 "${tool}" 重复`);
        toolsInvalid = true;
        continue;
      }
      cleaned.push(tool);
    }
    if (toolsInvalid) continue;
    const worktreeRequired = raw.worktreeRequired;
    if (typeof worktreeRequired !== 'boolean') {
      errors.push(`${label}: worktreeRequired 必须是布尔值`);
      continue;
    }
    entries.push({ agent, allowedTools: cleaned, worktreeRequired });
  }
  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, roster: { entries } };
}

/**
 * Reads the project's roster file, or `null` when there is none, it cannot be read, or its shape is
 * invalid — the fail-closed reading every consumer (publish facts, the engine's roster lookup, the
 * executor's proof) shares: no roster, no named execution.
 */
export function readRoster(repoRoot: string): WorkflowRosterDocument | null {
  const path = join(repoRoot, ROSTER_FILE_NAME);
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
  const parsedDoc = parseRosterDocument(parsed);
  return parsedDoc.valid ? parsedDoc.roster : null;
}

/** One entry's profile, or `null` when the roster does not register the agent. */
export function rosterProfileOf(roster: WorkflowRosterDocument, agent: string): AgentRosterProfile | null {
  const entry = roster.entries.find(candidate => candidate.agent === agent);
  return entry === undefined ? null : { allowedTools: entry.allowedTools, worktreeRequired: entry.worktreeRequired };
}

/** True when the profile allows nothing beyond the read-only surface — the passthrough half of the chain. */
export function profileIsReadOnly(profile: AgentRosterProfile): boolean {
  return profile.allowedTools.every(tool => READ_ONLY_ROSTER_TOOLS.includes(tool));
}
