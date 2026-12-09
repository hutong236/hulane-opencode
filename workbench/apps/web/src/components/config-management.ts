import type {
  ConfigScanInventory, ConfigScanView, ModelCatalogCheck,
} from '../api/client';

/**
 * The WB-026 CP1 panel's pure logic: a small read-only state machine, the check→alert mapping and the
 * source grouping the settings page renders. No function here mutates anything and no write affordance
 * exists in this module — the panel's only action is re-reading.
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

/** The only actions the read-only panel offers; every one of them is a read. */
export const PANEL_ACTIONS = ['rescan'] as const;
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
}

/** One row per configured MCP entry; the hulane-control row carries the installer baseline verdict. */
export function mcpRows(scan: ConfigScanView): McpRow[] {
  return scan.project.mcpServers.map(entry => ({
    key: entry.name,
    name: entry.name,
    entry,
    baseline: entry.protectedEntry ? scan.project.protection.hulaneControl : 'external',
    shape: entry.command.form === 'argv'
      ? `${entry.command.program ?? '?'} ×${entry.command.argc ?? 0}`
      : entry.command.form === 'string' ? '命令字符串' : '未声明命令',
  }));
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
  if (protection.status === 'unevaluable') return '受保护策略未评估：项目配置无法读取。';
  if (protection.status === 'ok') return '受保护策略基线完整：hulane-control_* 最终 deny 与 shell-ask 齐备，无削弱规则。';
  return '受保护策略未通过：存在缺失、削弱或被禁用的保护项，详见检查项。';
}
