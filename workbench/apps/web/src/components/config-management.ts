import type {
  ConfigBackupEntryView, ConfigDiffChangeView, ConfigScanInventory, ConfigScanView, McpHostStatus,
  McpProbeView, ModelCatalogCheck,
} from '../api/client';

/**
 * The WB-026 panel's pure logic: a small read-only state machine, the check→alert mapping and the source
 * grouping the settings page renders, plus the CP3 increments — the host-layer probe view joined onto
 * each MCP row, and the pure toggle helper that turns a start/stop click into an edit of the draft text.
 * No function here touches the network or the disk: the toggle only ever rewrites draft text, and the
 * draft's own create/update/diff/save chain stays the one and only way anything reaches a file.
 */

export type ConfigPanelState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; scan: ConfigScanView };

export type ConfigPanelEvent =
  | { type: 'load' }
  | { type: 'loaded'; scan: ConfigScanView }
  | { type: 'failed'; message: string }
  | { type: 'reset' };

export function reduceConfigPanel(state: ConfigPanelState, event: ConfigPanelEvent): ConfigPanelState {
  switch (event.type) {
    case 'load': return { status: 'loading' };
    case 'loaded': return { status: 'ready', scan: event.scan };
    case 'failed': return { status: 'error', message: event.message };
    case 'reset': return { status: 'idle' };
  }
}

/** The actions the panel offers at its own level; every one of them is a read. */
export const PANEL_ACTIONS = ['rescan', 'probe-liveness'] as const;
export type PanelAction = typeof PANEL_ACTIONS[number];

export const alertTypeOf = (check: ModelCatalogCheck): 'error' | 'warning' | 'success' =>
  check.level === 'error' ? 'error' : check.level === 'warning' ? 'warning' : 'success';

export interface ArtifactGroup {
  key: 'skills' | 'commands' | 'agents';
  title: string;
  inventory: ConfigScanInventory | null;
}

export const artifactGroupTitle: Record<ArtifactGroup['key'], string> = {
  skills: 'Skills', commands: 'Commands', agents: 'Agents',
};

/** The three project artifact groups in display order, each with its inventory (null when missing). */
export function artifactGroups(scan: ConfigScanView): ArtifactGroup[] {
  const byType = new Map(scan.project.artifacts.map(inventory => [inventory.type, inventory]));
  return (['skills', 'commands', 'agents'] as const).map(key => ({
    key, title: artifactGroupTitle[key], inventory: byType.get(key) ?? null,
  }));
}

export interface McpRow {
  key: string;
  name: string;
  entry: ConfigScanView['project']['mcpServers'][number];
  baseline: ConfigScanView['project']['protection']['hulaneControl'] | 'external';
  shape: string;
  /**
   * The host-layer status joined from the probe answer, kept strictly apart from `entry.disabled` (the
   * configuration-derived state). `not_probed` until a probe was read, `not_held` when the probe said
   * the Workbench holds no OpenCode server for the project.
   */
  host: { kind: McpHostStatus | 'not_probed' | 'not_held' | 'query_failed'; label: string };
}

/** The fixed Chinese wording of each host-layer state; the status kind is the contract, this is its face. */
export const MCP_HOST_STATUS_LABELS: Record<McpRow['host']['kind'], string> = {
  connected: '宿主 connected',
  pending: '宿主 pending',
  disabled: '宿主 disabled',
  failed: '宿主 failed',
  needs_auth: '宿主 needs_auth',
  not_probed: '未探测',
  not_held: '未持有',
  query_failed: '查询失败',
};

/**
 * One row per configured MCP entry; the hulane-control row carries the installer baseline verdict and
 * never a start/stop affordance. The probe answer, when one was read, is joined by entry name.
 */
export function mcpRows(scan: ConfigScanView, probe: McpProbeView | null): McpRow[] {
  const hostStatuses = new Map(
    (probe?.held && probe.servers !== null ? probe.servers : []).map(server => [server.name, server.status]),
  );
  return scan.project.mcpServers.map(entry => {
    let kind: McpRow['host']['kind'] = 'not_probed';
    const hostStatus = hostStatuses.get(entry.name);
    if (probe !== null && probe.reason === 'no_server') kind = 'not_held';
    else if (probe !== null && probe.reason === 'host_query_failed') kind = 'query_failed';
    else if (hostStatus !== undefined) kind = hostStatus;
    return {
      key: entry.name,
      name: entry.name,
      entry,
      baseline: entry.protectedEntry ? scan.project.protection.hulaneControl : 'external',
      shape: entry.command.form === 'argv'
        ? `${entry.command.program ?? '?'} ×${entry.command.argc ?? 0}`
        : entry.command.form === 'string' ? '命令字符串' : '未声明命令',
      host: { kind, label: MCP_HOST_STATUS_LABELS[kind] },
    };
  });
}

/**
 * The start/stop click, as a pure edit of the draft text: set `disabled` on one non-protected MCP entry.
 * The entry must already be in the draft — a click never fabricates a partial entry out of the scan (that
 * would make the draft's diff look like a rewrite of the whole entry, and saving it would drop the
 * entry's other fields). Everything else in the draft text is preserved value-for-value by re-stringifying
 * the parsed object (layout/whitespace may normalize); the draft's create/update → diff → save chain does the rest.
 */
export function applyMcpDisabled(
  draftText: string, name: string, disabled: boolean,
): { ok: true; text: string } | { ok: false; message: string } {
  // The protected entry has no start/stop control anywhere; the helper refuses it too, so the refusal
  // does not depend on which row a caller thought it was rendering.
  if (name === 'hulane-control') return { ok: false, message: PROTECTED_TAG_HINT };
  let content: unknown;
  try { content = JSON.parse(draftText); } catch { return { ok: false, message: '草稿文本不是合法的 JSON 对象，无法切换启停' }; }
  if (content === null || typeof content !== 'object' || Array.isArray(content)) {
    return { ok: false, message: '草稿文本不是 JSON 对象，无法切换启停' };
  }
  const root = content as Record<string, unknown>;
  const mcp = root.mcp;
  const servers = mcp !== null && typeof mcp === 'object' && !Array.isArray(mcp)
    ? (mcp as Record<string, unknown>).servers : undefined;
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers) ||
      !(name in (servers as Record<string, unknown>))) {
    return { ok: false, message: `草稿中没有 ${name} 条目；请先在草稿文本中包含该条目再切换启停` };
  }
  const entry = (servers as Record<string, unknown>)[name];
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, message: `草稿中的 ${name} 条目不是 JSON 对象，无法切换启停` };
  }
  const next = { ...root, mcp: { ...(mcp as Record<string, unknown>), servers: {
    ...(servers as Record<string, unknown>), [name]: { ...(entry as Record<string, unknown>), disabled },
  } } };
  return { ok: true, text: JSON.stringify(next, null, 2) };
}

/**
 * What the draft text currently says about each MCP entry's `disabled`, for the switch's checked state.
 * Null when the text is not a JSON object; entries without their own object are left out. A pure read.
 */
export function draftDisabledOf(draftText: string): Record<string, boolean> | null {
  let content: unknown;
  try { content = JSON.parse(draftText); } catch { return null; }
  if (content === null || typeof content !== 'object' || Array.isArray(content)) return null;
  const mcp = (content as Record<string, unknown>).mcp;
  const servers = mcp !== null && typeof mcp === 'object' && !Array.isArray(mcp)
    ? (mcp as Record<string, unknown>).servers : undefined;
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) return null;
  const disabled: Record<string, boolean> = {};
  for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      disabled[name] = (entry as Record<string, unknown>).disabled === true;
    }
  }
  return disabled;
}

export interface GlobalSourceRow {
  key: string;
  label: string;
  state: string;
  detail: string;
}

const GLOBAL_LABELS: Record<ConfigScanView['global']['sources'][number]['type'], string> = {
  config: '全局配置 (opencode.json)', agents: '全局 Agents', commands: '全局 Commands', skills: '全局 Skills',
};

export function globalSourceRows(scan: ConfigScanView): GlobalSourceRow[] {
  return scan.global.sources.map(source => ({
    key: source.type,
    label: GLOBAL_LABELS[source.type],
    state: source.state,
    detail: source.type === 'config'
      ? (source.mcpServerCount === null ? '' : `mcp.servers 条目：${source.mcpServerCount}`)
      : `${source.count} 项`,
  }));
}

/** The protection summary line the panel shows above the MCP table. */
export function protectionLine(scan: ConfigScanView): string {
  const protection = scan.project.protection;
  if (protection.status === 'unevaluable') return '受保护策略未评估：项目配置无法读取。受保护策略不得经普通 UI 覆盖。';
  if (protection.status === 'ok') {
    return '受保护策略基线完整：hulane-control_* 最终 deny 与 shell-ask 齐备，无削弱规则。受保护策略不得经普通 UI 覆盖。';
  }
  return '受保护策略未通过：存在缺失、削弱或被禁用的保护项，详见检查项。受保护策略不得经普通 UI 覆盖。';
}

/** The hint every protected marker in the panel carries, in every state (C2, REQ-34). */
export const PROTECTED_TAG_HINT = '受保护条目不得经普通 UI 覆盖';

/* ----------------------- WB-026 CP2 draft editor state machine ---------------------- */

/**
 * The CP2 draft editor: a small pure state machine for one project's configuration draft. `draft`
 * means the text matches the server draft, `dirty` means local edits exist, `conflict` means the
 * server refused for a baseline/revision conflict, and `refused` means the save/restore was refused
 * (protection key or format) — the fixed reason is carried for rendering. No function here touches
 * the network or the disk; the panel drives the requests and feeds events in.
 */
export type DraftEditorState =
  | { status: 'idle'; text: string }
  | { status: 'draft' | 'dirty'; text: string; cleanText: string; revision: number }
  | { status: 'conflict' | 'refused'; text: string; cleanText: string; revision: number;
      message: string; reason: string };

export type DraftEditorEvent =
  | { type: 'created' | 'loaded' | 'saved_to_server'; text: string; revision: number }
  | { type: 'edit'; text: string }
  | { type: 'conflict'; message: string; reason: string }
  | { type: 'refused'; message: string; reason: string }
  | { type: 'discarded' }
  | { type: 'reset' };

export function reduceDraftEditor(state: DraftEditorState, event: DraftEditorEvent): DraftEditorState {
  switch (event.type) {
    case 'created':
    case 'loaded':
    case 'saved_to_server':
      return { status: 'draft', text: event.text, cleanText: event.text, revision: event.revision };
    case 'edit': {
      // While idle the text is the not-yet-created draft content the create button reads.
      if (state.status === 'idle') return { status: 'idle', text: event.text };
      return {
        status: event.text === state.cleanText ? 'draft' : 'dirty',
        text: event.text, cleanText: state.cleanText, revision: state.revision,
      };
    }
    case 'conflict':
    case 'refused': {
      if (state.status === 'idle') return state;
      return {
        status: event.type === 'conflict' ? 'conflict' : 'refused',
        text: state.text, cleanText: state.cleanText, revision: state.revision,
        message: event.message, reason: event.reason,
      };
    }
    case 'discarded':
    case 'reset':
      return { status: 'idle', text: '' };
  }
}

/** Strict-ish draft text check: the API only ever accepts a strict JSON object as draft content. */
export function parseDraftText(text: string): { valid: boolean; value: unknown } {
  try {
    const value: unknown = JSON.parse(text);
    return { valid: value !== null && typeof value === 'object' && !Array.isArray(value), value };
  } catch {
    return { valid: false, value: undefined };
  }
}

export interface ConfigDiffRow {
  key: string;
  op: ConfigDiffChangeView['op'];
  opLabel: string;
  path: string;
  before: string;
  after: string;
}

const DIFF_OP_LABELS: Record<ConfigDiffChangeView['op'], string> = {
  added: '新增', updated: '修改', removed: '删除',
};

/** Display form of one diff value: compact JSON, truncated so a table row stays readable. */
export function formatDiffValue(value: unknown): string {
  const text = JSON.stringify(value) ?? '—';
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

export function diffRows(changes: ConfigDiffChangeView[]): ConfigDiffRow[] {
  return changes.map((change, index) => ({
    key: `${change.path}-${index}`,
    op: change.op,
    opLabel: DIFF_OP_LABELS[change.op],
    path: change.path,
    before: change.before === undefined ? '—' : formatDiffValue(change.before),
    after: change.after === undefined ? '—' : formatDiffValue(change.after),
  }));
}

export interface ConfigBackupRow {
  key: string;
  file: string;
  timestampLabel: string;
  timestamp: number;
  sha256: string;
}

export function backupRows(backups: ConfigBackupEntryView[]): ConfigBackupRow[] {
  return backups.map(entry => ({
    key: entry.file,
    file: entry.file,
    timestamp: entry.timestamp,
    timestampLabel: new Date(entry.timestamp).toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
    sha256: entry.sha256,
  }));
}
