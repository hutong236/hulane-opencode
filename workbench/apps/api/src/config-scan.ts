import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { WorkbenchDatabase } from '@hulane/workbench-database';
import {
  buildModelCatalog, type CatalogAgent, type CatalogCheckLevel, type CatalogConfigState,
  type ModelCatalogOptions,
} from './model-catalog.js';
import { defaultHulaneSourceRoot, inspectHulane } from './hulane-diagnostics.js';

/**
 * WB-026 CP1: read-only configuration discovery for one registered project. The scan composes the existing
 * WB-025 model catalog and WB-011 Hulane diagnosis without modifying either, and adds the overlays neither
 * module computes: the `.opencode/{agents,commands,skills}` inventories with frontmatter permission rules,
 * every `mcp.servers` entry (not only `hulane-control`), the global OpenCode config directory's source
 * existence, and the protected-policy assessment. Nothing here writes, starts a server, or probes MCP
 * liveness: a connection state is derived from configuration text, never from a live process.
 */

/** The artifact kinds `bin/install.mjs` copies; the same order everywhere an inventory list is built. */
const TYPES = ['agents', 'commands', 'skills'] as const;
type ArtifactType = typeof TYPES[number];

const GLOBAL_SOURCES = ['config', 'agents', 'commands', 'skills'] as const;
type GlobalSourceType = typeof GLOBAL_SOURCES[number];

type JsonObject = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTRY_ID = /^[\w:-]{1,64}$/;
/** The protected MCP entry the installer owns; its baseline lives in `bin/install.mjs`. */
const PROTECTED_MCP = 'hulane-control';

export interface ConfigScanCheck {
  code: string;
  level: CatalogCheckLevel;
  message: string;
}

/** One frontmatter permission rule, exactly the three keys the agents declare. */
export interface ScanPermissionRule {
  action: string;
  resource: string;
  effect: string;
}

export interface ScanArtifactEntry {
  name: string;
  kind: 'agent' | 'command' | 'skill';
  form: 'file' | 'directory';
  mode: string;
  description: string;
  /** Whether a frontmatter block was read: parsed, none found, or the file could not be read. */
  frontmatter: 'parsed' | 'none' | 'unreadable';
  permissions: ScanPermissionRule[];
  /** An `effect: allow` shell wildcard rule: the high-risk marker of R5. */
  highRisk: boolean;
}

/** C1 (REQ-34): one entry the scan filtered out of an agents/commands inventory, named, not dropped. */
export interface ScanSkippedEntry {
  name: string;
  reason: 'subdirectory' | 'not_markdown' | 'invalid_name';
}

export interface ScanArtifactInventory {
  type: ArtifactType;
  state: 'absent' | 'listed' | 'unreadable';
  entries: ScanArtifactEntry[];
  /** Why each filtered-out entry was skipped; empty for absent/unreadable roots and for skills. */
  skipped: ScanSkippedEntry[];
}

/** The command of an MCP entry as a shape, never as a value: no argv text and no local path leaves the scan. */
export interface McpCommandShape {
  present: boolean;
  form: 'argv' | 'string' | 'other';
  /** The basename of the first argv element, or null when the command is not an argv array. */
  program: string | null;
  argc: number | null;
}

export interface McpServerEntryView {
  name: string;
  type: 'local' | 'remote' | 'unknown';
  disabled: boolean;
  /** A remote entry is marked prominently; its URL is reported only as present or absent. */
  remote: boolean;
  url: boolean;
  command: McpCommandShape;
  /** True for the `hulane-control` entry: the protected marker of R3/R4. */
  protectedEntry: boolean;
}

/** The `hulane-control` baseline states, evaluated against the installer baseline via the WB-011 diagnosis. */
export type ProtectedBaseline = 'ok' | 'conflict' | 'disabled' | 'missing';

export interface ConfigProtectionView {
  mcpDeny: boolean;
  denyLast: boolean;
  weakened: boolean;
  shellAsk: boolean;
  status: 'ok' | 'error' | 'unevaluable';
  hulaneControl: ProtectedBaseline;
}

export interface GlobalConfigSourceView {
  type: 'config';
  state: CatalogConfigState;
  /** Number of `mcp.servers` entries, or null when the global config could not be parsed. */
  mcpServerCount: number | null;
}

export interface GlobalArtifactSourceView {
  type: Exclude<GlobalSourceType, 'config'>;
  state: 'absent' | 'listed' | 'unreadable';
  count: number;
}

export type GlobalSourceView = GlobalConfigSourceView | GlobalArtifactSourceView;

export interface ConfigScan {
  projectId: string;
  project: {
    config: { state: CatalogConfigState; jsoncPresent: boolean };
    artifacts: ScanArtifactInventory[];
    mcpServers: McpServerEntryView[];
    protection: ConfigProtectionView;
  };
  global: {
    /** How the global root was chosen: the fixed default config dir, or an injected fixture (tests only). */
    scopeBasis: 'default_config_dir' | 'injected';
    rootPresent: boolean;
    sources: GlobalSourceView[];
  };
  catalog: {
    configVersion: string;
    config: {
      state: CatalogConfigState;
      jsoncPresent: boolean;
      schema: string | null;
      defaultModel: string | null;
      defaultAgent: string | null;
    };
    /** The credential store contributes provider names only; no credential value is ever copied. */
    auth: { state: 'absent' | 'parsed' | 'malformed' | 'unreadable'; providers: string[] };
    providers: Array<{ id: string; name: string; auth: string; available: boolean;
      models: Array<{ key: string; name: string; available: boolean }> }>;
    agents: CatalogAgent[];
  };
  hulane: {
    status: string;
    installer: { version: string | null; installedVersion: string | null; available: boolean };
    artifacts: Record<ArtifactType, {
      expected: string[]; installed: string[]; missing: string[]; outdated: string[]; extra: string[];
    }>;
    config: {
      plugin: { configured: boolean; current: boolean };
      mcp: { present: boolean; matches: boolean; disabled: boolean };
      permissions: { shellAsk: boolean; mcpDeny: boolean; denyLast: boolean; weakened: boolean };
    };
  };
  checks: ConfigScanCheck[];
  declarations: {
    mode: 'read_only';
    /** D3: a connection state is configuration-derived; no MCP server is started, nothing is probed live. */
    mcpConnection: 'config_derived';
    /** D2: the layout claim is calibrated against the observed directory, or unverified when absent. */
    globalScope: 'calibrated' | 'unverified';
    credentials: 'names_only';
    notice: string;
  };
}

export interface ConfigScanOptions {
  /** The Hulane source checkout the diagnosis and the installer baseline read. Never taken from a request. */
  sourceRoot?: string;
  /** The agent source the WB-025 catalog lists. Tests inject a fixture. */
  hulaneSourceRoot?: string;
  /** The credential store the catalog reads for provider names only. Tests inject a fixture. */
  authFile?: string;
  /** The global OpenCode config directory. Fixed default otherwise; never accepted from a request. */
  globalRoot?: string;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function objectAt(value: unknown, key: string): JsonObject {
  return isObject(value) && isObject(value[key]) ? value[key] : {};
}

interface ProjectConfig {
  state: CatalogConfigState;
  value: JsonObject;
  jsoncPresent: boolean;
}

/** Read `opencode.json` only, with the same states the WB-025/WB-011 readers report. JSONC is never guessed at. */
function readProjectConfig(repoRoot: string): ProjectConfig {
  const jsonPath = join(repoRoot, 'opencode.json');
  const jsoncPresent = existsSync(join(repoRoot, 'opencode.jsonc'));
  if (!existsSync(jsonPath)) {
    return { state: jsoncPresent ? 'jsonc_only' : 'absent', value: {}, jsoncPresent };
  }
  let text: string;
  try { text = readFileSync(jsonPath, 'utf8'); }
  catch { return { state: 'unreadable', value: {}, jsoncPresent }; }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return { state: 'malformed', value: {}, jsoncPresent }; }
  if (!isObject(parsed)) return { state: 'not_object', value: {}, jsoncPresent };
  return { state: 'parsed', value: parsed, jsoncPresent };
}

/** The global OpenCode config directory: `XDG_CONFIG_HOME/opencode`, or `~/.config/opencode`. */
export function defaultGlobalRoot(): string {
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(configHome, 'opencode');
}

const check = (code: string, level: CatalogCheckLevel, message: string): ConfigScanCheck =>
  ({ code, level, message });

interface Frontmatter {
  frontmatter: 'parsed' | 'none';
  mode: string;
  description: string;
  permissions: ScanPermissionRule[];
}

/**
 * A line-based frontmatter subset: top-level `key: value` lines and one indented `permissions` list of
 * `{action, resource, effect}` items, exactly the shape the shipped agents declare. Anything else is
 * description text, never a guessed rule.
 */
function parseFrontmatter(text: string): Frontmatter {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!block) return { frontmatter: 'none', mode: '', description: '', permissions: [] };
  let mode = '';
  let description = '';
  const permissions: ScanPermissionRule[] = [];
  let inPermissions = false;
  let current: ScanPermissionRule | null = null;
  for (const raw of block[1].split(/\r?\n/)) {
    const topKey = /^([A-Za-z][\w-]*):/.exec(raw);
    if (topKey) {
      // A top-level key: `permissions` opens the list, any other key closes it.
      const key = topKey[1];
      const value = raw.slice(topKey[0].length).trim().replace(/^["']|["']$/g, '');
      if (key === 'permissions' && value === '') { inPermissions = true; current = null; continue; }
      if (key === 'mode') mode = value;
      else if (key === 'description') description = value;
      inPermissions = false;
      current = null;
      continue;
    }
    if (!inPermissions) continue;
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('- ')) {
      current = { action: '', resource: '', effect: '' };
      permissions.push(current);
      // The first key/value rides on the list item line itself: `- action: "shell"`.
      const item = line.slice(2).trim();
      const at = item.indexOf(':');
      if (at >= 1) {
        const key = item.slice(0, at).trim();
        const value = item.slice(at + 1).trim().replace(/^["']|["']$/g, '');
        if (key === 'action' || key === 'resource' || key === 'effect') current[key] = value;
      }
      continue;
    }
    if (current === null) continue;
    const at = line.indexOf(':');
    if (at < 1) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim().replace(/^["']|["']$/g, '');
    if (key === 'action' || key === 'resource' || key === 'effect') current[key] = value;
  }
  return { frontmatter: 'parsed', mode, description, permissions };
}

const isHighRisk = (permissions: ScanPermissionRule[]): boolean =>
  permissions.some(rule => rule.action === 'shell' && rule.resource === '*' && rule.effect === 'allow');

/** One `.opencode/<type>` inventory: agent and command files carry parsed permission rules, skills are names. */
function scanArtifacts(repoRoot: string, type: ArtifactType): ScanArtifactInventory {
  const root = join(repoRoot, '.opencode', type);
  let entries: Dirent[];
  try { entries = readdirSync(root, { withFileTypes: true }); }
  catch {
    return { type, state: existsSync(root) ? 'unreadable' : 'absent', entries: [], skipped: [] };
  }
  const listed: ScanArtifactEntry[] = [];
  const skipped: ScanSkippedEntry[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (type === 'skills') {
      // Skills are names only: a directory (the usual form) or a single file.
      if (!entry.isDirectory() && !entry.isFile()) continue;
      listed.push({
        name: entry.name, kind: 'skill',
        form: entry.isDirectory() ? 'directory' : 'file',
        mode: '', description: '', frontmatter: 'none', permissions: [], highRisk: false,
      });
      continue;
    }
    // C1 (REQ-34): a filtered-out entry is named with its skip reason instead of vanishing silently.
    if (entry.isDirectory()) {
      skipped.push({ name: entry.name, reason: 'subdirectory' });
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md')) {
      skipped.push({ name: entry.name, reason: 'not_markdown' });
      continue;
    }
    if (!ENTRY_ID.test(entry.name.slice(0, -3))) {
      skipped.push({ name: entry.name, reason: 'invalid_name' });
      continue;
    }
    const name = entry.name.slice(0, -3);
    let text: string;
    try { text = readFileSync(join(root, entry.name), 'utf8'); }
    catch {
      listed.push({
        name, kind: type === 'agents' ? 'agent' : 'command', form: 'file',
        mode: '', description: '', frontmatter: 'unreadable', permissions: [], highRisk: false,
      });
      continue;
    }
    const parsed = parseFrontmatter(text);
    listed.push({
      name, kind: type === 'agents' ? 'agent' : 'command', form: 'file',
      mode: parsed.mode, description: parsed.description, frontmatter: parsed.frontmatter,
      permissions: parsed.permissions, highRisk: isHighRisk(parsed.permissions),
    });
  }
  return { type, state: 'listed', entries: listed, skipped };
}

/** Every `mcp.servers` entry as a view: type, disabled, command shape. Values stay in the file. */
function scanMcpServers(config: ProjectConfig): McpServerEntryView[] {
  if (config.state !== 'parsed' && config.state !== 'absent') return [];
  const servers = objectAt(objectAt(config.value, 'mcp'), 'servers');
  return Object.keys(servers).sort().map((name) => {
    const entry = servers[name];
    const type = isObject(entry) && entry.type === 'remote' ? 'remote'
      : isObject(entry) && entry.type === 'local' ? 'local' : 'unknown';
    let command: McpCommandShape = { present: false, form: 'other', program: null, argc: null };
    if (isObject(entry) && Array.isArray(entry.command) &&
        entry.command.every(item => typeof item === 'string')) {
      command = {
        present: entry.command.length > 0, form: 'argv', argc: entry.command.length,
        program: entry.command.length > 0 ? basename(entry.command[0] as string) : null,
      };
    } else if (isObject(entry) && typeof entry.command === 'string') {
      command = { present: true, form: 'string', program: null, argc: null };
    }
    return {
      name,
      type,
      disabled: isObject(entry) && entry.disabled === true,
      remote: type === 'remote',
      url: isObject(entry) && typeof entry.url === 'string' && entry.url.length > 0,
      command,
      protectedEntry: name === PROTECTED_MCP,
    };
  });
}

function scanGlobalRoot(globalRoot: string): { rootPresent: boolean; sources: GlobalSourceView[] } {
  const rootPresent = existsSync(globalRoot);
  const sources: GlobalSourceView[] = [];
  for (const type of GLOBAL_SOURCES) {
    if (type === 'config') {
      const jsonPath = join(globalRoot, 'opencode.json');
      const jsoncPresent = existsSync(join(globalRoot, 'opencode.jsonc'));
      if (!existsSync(jsonPath)) {
        sources.push({ type, state: jsoncPresent ? 'jsonc_only' : 'absent', mcpServerCount: null });
        continue;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(readFileSync(jsonPath, 'utf8')); }
      catch { sources.push({ type, state: 'malformed', mcpServerCount: null }); continue; }
      if (!isObject(parsed)) { sources.push({ type, state: 'not_object', mcpServerCount: null }); continue; }
      const servers = objectAt(objectAt(parsed, 'mcp'), 'servers');
      const counted = Object.prototype.hasOwnProperty.call(objectAt(parsed, 'mcp'), 'servers');
      sources.push({ type, state: 'parsed', mcpServerCount: counted ? Object.keys(servers).length : null });
      continue;
    }
    let entries: Dirent[];
    try { entries = readdirSync(join(globalRoot, type), { withFileTypes: true }); }
    catch {
      sources.push({ type, state: existsSync(join(globalRoot, type)) ? 'unreadable' : 'absent', count: 0 });
      continue;
    }
    sources.push({ type, state: 'listed', count: entries.length });
  }
  return { rootPresent, sources };
}

/**
 * Compose the read-only discovery answer for one registered project: the WB-025 catalog and WB-011 diagnosis
 * as summaries, plus this scan's own overlays. Every reader catches its own errors — a damaged source becomes
 * a status and a check code, never a thrown error, and nothing in the target repository or the global
 * directory is modified.
 */
export function buildConfigScan(
  projectId: string, repoRoot: string, options: ConfigScanOptions = {},
): ConfigScan {
  const sourceRoot = resolve(options.sourceRoot ?? defaultHulaneSourceRoot());
  const catalogOptions: ModelCatalogOptions = {
    ...(options.hulaneSourceRoot === undefined ? {} : { hulaneSourceRoot: options.hulaneSourceRoot }),
    ...(options.authFile === undefined ? {} : { authFile: options.authFile }),
  };
  const catalog = buildModelCatalog(projectId, repoRoot, catalogOptions);
  const diagnosis = inspectHulane(repoRoot, sourceRoot);
  const config = readProjectConfig(repoRoot);
  const globalRoot = resolve(options.globalRoot ?? defaultGlobalRoot());
  const global = scanGlobalRoot(globalRoot);
  const checks: ConfigScanCheck[] = [];

  const artifacts = TYPES.map(type => scanArtifacts(repoRoot, type));
  const mcpServers = scanMcpServers(config);

  for (const inventory of artifacts) {
    if (inventory.state === 'absent') {
      checks.push(check('cfg.artifacts.absent', 'warning',
        `项目 .opencode/${inventory.type} 清单缺失；该来源以 absent 状态返回。`));
    } else if (inventory.state === 'unreadable') {
      checks.push(check('cfg.artifacts.unreadable', 'warning',
        `项目 .opencode/${inventory.type} 无法读取；清单未列入。`));
    } else {
      checks.push(check('cfg.artifacts.listed', 'ok',
        `项目 .opencode/${inventory.type} 清单已读取（${inventory.entries.length} 项）。`));
    }
  }

  // C1 (REQ-34): every filtered-out agents/commands entry is named with its skip reason instead of
  // vanishing silently; the remaining entries are listed as usual.
  const SKIPPED_REASON_TEXT: Record<ScanSkippedEntry['reason'], string> = {
    subdirectory: '条目位于子目录，本清单只读取顶层常规 .md 文件',
    not_markdown: '条目不是顶层常规 .md 文件',
    invalid_name: '文件名不符合清单条目命名（字母/数字/._:-，1–64 字符）',
  };
  for (const inventory of artifacts) {
    for (const entry of inventory.skipped) {
      checks.push(check('cfg.artifacts.skipped', 'warning',
        `项目 .opencode/${inventory.type} 中条目 ${entry.name} 未列入清单：${SKIPPED_REASON_TEXT[entry.reason]}。`));
    }
  }

  // Config states mirror the WB-025 wording: a damaged source is named and the scan continues.
  if (config.state === 'malformed') {
    checks.push(check('cfg.project.malformed', 'error', 'opencode.json 无法解析为 JSON；配置未被读取。'));
  } else if (config.state === 'not_object') {
    checks.push(check('cfg.project.not_object', 'error', 'opencode.json 顶层必须是 JSON 对象。'));
  } else if (config.state === 'unreadable') {
    checks.push(check('cfg.project.unreadable', 'error', 'opencode.json 无法读取。'));
  } else if (config.state === 'jsonc_only') {
    checks.push(check('cfg.project.jsonc_only', 'warning',
      '仅存在 opencode.jsonc；本扫描只读取 opencode.json，请确认实际生效的配置。'));
  } else if (config.state === 'absent') {
    checks.push(check('cfg.project.config_absent', 'warning', '项目 opencode.json 尚不存在；全部配置来源按缺失返回。'));
  } else if (config.jsoncPresent) {
    checks.push(check('cfg.project.jsonc_present', 'warning',
      'opencode.jsonc 在 opencode.json 存在时被忽略，请检查其中是否有未生效的设置。'));
  }
  if (catalog.auth.state === 'malformed') {
    checks.push(check('cfg.auth.malformed', 'warning', '凭据存储格式无法识别；只报告 Provider 键名。'));
  } else if (catalog.auth.state === 'unreadable') {
    checks.push(check('cfg.auth.unreadable', 'warning', '凭据存储无法读取；只报告 Provider 键名。'));
  }

  // MCP connection states are derived from configuration text; remote entries are named as remote sources.
  for (const entry of mcpServers) {
    if (entry.remote) {
      checks.push(check('cfg.mcp.remote_entry', 'warning',
        `MCP 条目 ${entry.name} 为 remote 类型：经由网络 URL 连接，与本地 stdio 条目不同；本扫描不做在线探测。`));
    }
  }

  // The protected baseline comes from the WB-011 diagnosis (same semantics as hulane-diagnostics.ts:171-181).
  const permissions = diagnosis.config.permissions;
  const hulaneControl: ProtectedBaseline = !diagnosis.config.mcp.present ? 'missing'
    : diagnosis.config.mcp.disabled ? 'disabled'
      : diagnosis.config.mcp.matches ? 'ok' : 'conflict';
  const evaluable = config.state === 'parsed' || config.state === 'absent';
  const protection: ConfigProtectionView = {
    mcpDeny: permissions.mcpDeny,
    denyLast: permissions.denyLast,
    weakened: permissions.weakened,
    shellAsk: permissions.shellAsk,
    status: !evaluable ? 'unevaluable'
      : permissions.mcpDeny && permissions.shellAsk && !permissions.weakened ? 'ok' : 'error',
    hulaneControl,
  };
  if (evaluable) {
    // C2 (REQ-34): every protection-related check carries the no-override hint in every state.
    if (!permissions.mcpDeny) {
      checks.push(check('cfg.protection.deny_missing', 'error',
        '缺少 hulane-control_* 的最终 deny 规则；系统保护策略缺失。受保护策略不得经普通 UI 覆盖。'));
    }
    if (permissions.weakened) {
      checks.push(check('cfg.protection.deny_weakened', 'error',
        'deny 之后存在削弱规则（allow/ask）；hulane-control_* 保护策略被削弱。受保护策略不得经普通 UI 覆盖。'));
    }
    if (!permissions.shellAsk) {
      checks.push(check('cfg.protection.shell_ask_missing', 'error',
        '缺少 shell "ask" 基线规则；受控 shell 询问基线缺失。受保护策略不得经普通 UI 覆盖。'));
    }
    checks.push(protection.status === 'ok'
      ? check('cfg.protection.ok', 'ok',
        '受保护策略基线完整：最终 deny 与 shell-ask 齐备且无削弱。受保护策略不得经普通 UI 覆盖。')
      : check('cfg.protection.error', 'error',
        '受保护策略评估未通过；详见各项 error 检查。受保护策略不得经普通 UI 覆盖。'));
  } else {
    checks.push(check('cfg.protection.unevaluable', 'warning',
      'opencode.json 无法读取，受保护策略未评估。受保护策略不得经普通 UI 覆盖。'));
  }
  if (hulaneControl === 'ok') {
    checks.push(check('cfg.mcp.protected_ok', 'ok',
      'mcp.servers.hulane-control 与安装器基线一致，携带受保护标记。受保护条目不得经普通 UI 覆盖。'));
  } else if (hulaneControl === 'conflict') {
    checks.push(check('cfg.mcp.protected_conflict', 'error',
      'mcp.servers.hulane-control 与安装器基线不一致；受保护条目被改动。受保护条目不得经普通 UI 覆盖。'));
  } else if (hulaneControl === 'disabled') {
    checks.push(check('cfg.mcp.protected_disabled', 'error',
      'mcp.servers.hulane-control 被置为 disabled；受保护条目不得经普通 UI 覆盖。'));
  } else {
    checks.push(check('cfg.mcp.protected_missing', 'warning',
      'mcp.servers.hulane-control 未配置；受保护条目缺失。受保护条目不得经普通 UI 覆盖。'));
  }

  // High-risk frontmatter rules: an allow on a shell wildcard is named per entry.
  for (const inventory of artifacts) {
    for (const entry of inventory.entries) {
      if (entry.highRisk) {
        checks.push(check('cfg.permissions.high_risk_shell_allow', 'warning',
          `${inventory.type} 条目 ${entry.name} 的 frontmatter 含 shell 通配 allow 规则：高危，任何 shell 命令将不经询问放行。`));
      }
    }
  }

  const globalConfig = global.sources.find(source => source.type === 'config') as GlobalConfigSourceView;
  if (!global.rootPresent) {
    checks.push(check('cfg.global.absent', 'warning', '全局 OpenCode 配置目录不存在；全局来源按缺失返回。'));
  } else if (globalConfig.state !== 'parsed' && globalConfig.state !== 'absent') {
    checks.push(check(`cfg.global.${globalConfig.state}`, 'warning',
      '全局 opencode.json 状态异常；全局配置来源未解析。'));
  }

  return {
    projectId,
    project: {
      config: { state: config.state, jsoncPresent: config.jsoncPresent },
      artifacts,
      mcpServers,
      protection,
    },
    global: {
      scopeBasis: options.globalRoot === undefined ? 'default_config_dir' : 'injected',
      rootPresent: global.rootPresent,
      sources: global.sources,
    },
    catalog: {
      configVersion: catalog.configVersion,
      config: catalog.config,
      auth: catalog.auth,
      providers: catalog.providers.map(provider => ({
        id: provider.id, name: provider.name, auth: provider.auth, available: provider.available,
        models: provider.models.map(model => ({ key: model.key, name: model.name, available: model.available })),
      })),
      agents: catalog.agents,
    },
    hulane: {
      status: diagnosis.status,
      installer: diagnosis.installer,
      artifacts: diagnosis.artifacts,
      config: diagnosis.config,
    },
    checks,
    declarations: {
      mode: 'read_only',
      mcpConnection: 'config_derived',
      globalScope: global.rootPresent ? 'calibrated' : 'unverified',
      credentials: 'names_only',
      notice: '本扫描只读取配置与产物文件，不写入、不启动 MCP 服务器、不做在线探测；' +
        'MCP 连接状态由配置派生；凭据存储只读取 Provider 键名。',
    },
  };
}

interface RegisteredProject {
  id: string;
  repo_root: string;
}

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

/**
 * The read-only WB-026 CP1 discovery route. It takes no path from any request: the global root is the fixed
 * default (or the injected test fixture), and the scanned repository is only ever a registered project's root.
 */
export function registerConfigScanRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase, options: ConfigScanOptions = {},
): void {
  const scanOptions: ConfigScanOptions = {
    ...(options.sourceRoot === undefined ? {} : { sourceRoot: options.sourceRoot }),
    ...(options.hulaneSourceRoot === undefined ? {} : { hulaneSourceRoot: options.hulaneSourceRoot }),
    ...(options.authFile === undefined ? {} : { authFile: options.authFile }),
    ...(options.globalRoot === undefined ? {} : { globalRoot: options.globalRoot }),
  };

  app.get<{ Params: { id: string } }>('/api/projects/:id/configuration/artifacts', async (request, reply) => {
    const project = registeredProject(reply, database, request.params.id);
    if (project === null) return reply;
    try {
      return { scan: buildConfigScan(project.id, project.repo_root, scanOptions) };
    } catch {
      return reply.code(409).send({ error: 'Registered repository cannot be read', reason: 'repository_unavailable' });
    }
  });
}
