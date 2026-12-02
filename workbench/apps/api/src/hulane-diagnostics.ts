import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type { WorkbenchDatabase } from '@hulane/workbench-database';

const execFileAsync = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The three trees `bin/install.mjs` copies into a target project. */
const TYPES = ['agents', 'commands', 'skills'] as const;
type ArtifactType = typeof TYPES[number];

type JsonObject = Record<string, unknown>;

export interface HulaneOptions {
  /** The Hulane source checkout whose installer and `opencode/` tree are read. Never taken from a request. */
  sourceRoot?: string;
}

/** The repository checkout this API belongs to: `workbench/apps/api/{src,dist}` is four levels below it. */
export function defaultHulaneSourceRoot(): string {
  return resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function objectAt(value: unknown, key: string): JsonObject {
  return isObject(value) && isObject(value[key]) ? value[key] : {};
}

export type HulaneConfigState = 'absent' | 'parsed' | 'malformed' | 'not_object' | 'unreadable' | 'jsonc_only';

interface ProjectConfig {
  state: HulaneConfigState;
  value: JsonObject;
  text: string | null;
  jsoncPresent: boolean;
}

/** Read `opencode.json` the way the installer does: JSON only, an object, never JSONC. */
function readProjectConfig(repoRoot: string): ProjectConfig {
  const jsonPath = join(repoRoot, 'opencode.json');
  const jsoncPresent = existsSync(join(repoRoot, 'opencode.jsonc'));
  if (!existsSync(jsonPath)) {
    return { state: jsoncPresent ? 'jsonc_only' : 'absent', value: {}, text: null, jsoncPresent };
  }
  let text: string;
  try { text = readFileSync(jsonPath, 'utf8'); }
  catch { return { state: 'unreadable', value: {}, text: null, jsoncPresent }; }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return { state: 'malformed', value: {}, text, jsoncPresent }; }
  if (!isObject(parsed)) return { state: 'not_object', value: {}, text, jsoncPresent };
  return { state: 'parsed', value: parsed, text, jsoncPresent };
}

function expectedServer(sourceRoot: string) {
  return {
    type: 'local',
    command: [process.execPath, join(sourceRoot, 'hulane', 'mcp', 'server.mjs')],
    cwd: '.',
    codemode: false,
    disabled: false,
  };
}

/** File names below one artifact directory, sorted, with `/` separators. */
function walk(root: string, base = ''): string[] {
  if (!existsSync(root)) return [];
  let entries: Dirent[];
  try { entries = readdirSync(root, { withFileTypes: true }); }
  catch { return []; }
  const names: string[] = [];
  for (const entry of entries) {
    const name = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) names.push(...walk(join(root, entry.name), name));
    else if (entry.isFile()) names.push(name);
  }
  return names.sort();
}

interface SourceFile {
  type: ArtifactType;
  path: string;
  content: Buffer;
}

/** The files the installer would copy, read from the source checkout. */
function sourceFiles(sourceRoot: string): SourceFile[] {
  const files: SourceFile[] = [];
  for (const type of TYPES) {
    const root = join(sourceRoot, 'opencode', type);
    for (const path of walk(root)) {
      files.push({ type, path, content: readFileSync(join(root, path)) });
    }
  }
  return files;
}

export type HulaneCheckLevel = 'ok' | 'warning' | 'error';

export interface HulaneCheck {
  code: string;
  level: HulaneCheckLevel;
  message: string;
}

export interface HulaneArtifacts {
  /** The files the source checkout holds for this kind. */
  expected: string[];
  /** The files the target project holds for this kind. */
  installed: string[];
  missing: string[];
  outdated: string[];
  /** Project-owned files the installer does not own; they are left alone. */
  extra: string[];
}

export type HulaneStatus = 'ready' | 'needs_install' | 'needs_review' | 'broken';

export interface HulaneDiagnosis {
  status: HulaneStatus;
  installer: { version: string | null; installedVersion: string | null; available: boolean };
  config: {
    state: HulaneConfigState;
    jsoncPresent: boolean;
    plugin: { configured: boolean; current: boolean };
    mcp: { present: boolean; matches: boolean; disabled: boolean };
    permissions: { shellAsk: boolean; mcpDeny: boolean; denyLast: boolean; weakened: boolean };
  };
  artifacts: Record<ArtifactType, HulaneArtifacts>;
  checks: HulaneCheck[];
}

function sourceVersion(sourceRoot: string): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8'));
    return isObject(parsed) && typeof parsed.version === 'string' ? parsed.version : null;
  } catch { return null; }
}

const check = (code: string, level: HulaneCheckLevel, message: string): HulaneCheck => ({ code, level, message });

/**
 * Read a registered project and say whether it can run the Hulane agents, commands, skills and MCP server.
 * Nothing is written and no process is started.
 */
export function inspectHulane(repoRoot: string, sourceRoot: string): HulaneDiagnosis {
  const source = sourceFiles(sourceRoot);
  const config = readProjectConfig(repoRoot);
  const expected = expectedServer(sourceRoot);
  const checks: HulaneCheck[] = [];

  const values = config.value;
  const plugins = Array.isArray(values.plugins) ? values.plugins : [];
  const pluginConfigured = plugins.length > 0;
  const pluginCurrent = plugins.some((entry) =>
    entry === sourceRoot || (isObject(entry) && entry.package === sourceRoot));

  const servers = objectAt(objectAt(values.mcp, 'servers'), 'hulane-control');
  const mcpPresent = Object.prototype.hasOwnProperty.call(objectAt(values.mcp, 'servers'), 'hulane-control');
  const mcpMatches = mcpPresent && JSON.stringify(servers) === JSON.stringify(expected);
  const mcpDisabled = mcpPresent && servers.disabled === true;

  const rules = Array.isArray(values.permissions) ? values.permissions.filter(isObject) : [];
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

  const artifacts = {} as Record<ArtifactType, HulaneArtifacts>;
  for (const type of TYPES) {
    const wanted = source.filter((file) => file.type === type);
    const installed = walk(join(repoRoot, '.opencode', type));
    const installedSet = new Set(installed);
    const missing = wanted.filter((file) => !installedSet.has(file.path)).map((file) => file.path);
    const outdated = wanted
      .filter((file) => installedSet.has(file.path) &&
        !readFileSync(join(repoRoot, '.opencode', type, file.path)).equals(file.content))
      .map((file) => file.path);
    const wantedSet = new Set(wanted.map((file) => file.path));
    const extra = installed.filter((path) => !wantedSet.has(path));
    artifacts[type] = { expected: wanted.map((file) => file.path), installed, missing, outdated, extra };
  }

  const installerAvailable = existsSync(join(sourceRoot, 'bin', 'install.mjs'));
  const version = sourceVersion(sourceRoot);
  const installedVersion = pluginCurrent ? version : null;

  if (!installerAvailable) {
    checks.push(check('installer.source', 'error', 'bin/install.mjs was not found in the Hulane source checkout.'));
  }
  if (version === null) {
    checks.push(check('installer.version', 'warning', 'The Hulane source checkout has no readable package version.'));
  }
  if (config.state === 'malformed') {
    checks.push(check('config.malformed', 'error',
      'opencode.json is malformed or JSONC; the installer will not merge it, so merge the configuration manually.'));
  } else if (config.state === 'not_object') {
    checks.push(check('config.not_object', 'error', 'opencode.json must be a JSON object.'));
  } else if (config.state === 'unreadable') {
    checks.push(check('config.unreadable', 'error', 'opencode.json cannot be read.'));
  } else if (config.state === 'jsonc_only') {
    checks.push(check('config.jsonc_only', 'error',
      'opencode.jsonc exists without opencode.json; the installer refuses it, so merge the configuration manually.'));
  } else if (config.state === 'parsed' && config.jsoncPresent) {
    checks.push(check('config.jsonc_present', 'warning',
      'opencode.jsonc is ignored while opencode.json exists; review it for settings that are not applied.'));
  }
  if (config.state === 'parsed' || config.state === 'absent') {
    checks.push(pluginCurrent
      ? check('config.plugin', 'ok', 'The Hulane plugin of this source checkout is configured.')
      : check('config.plugin_missing', 'warning', 'The Hulane plugin of this source checkout is not configured.'));
    if (mcpMatches) checks.push(check('config.mcp', 'ok', 'mcp.servers.hulane-control matches the installer baseline.'));
    else if (!mcpPresent) checks.push(check('config.mcp_missing', 'warning', 'mcp.servers.hulane-control is not configured.'));
    else checks.push(check('config.mcp_conflict', 'error',
      'mcp.servers.hulane-control differs from the installer baseline; installing needs an explicit force.'));
    if (mcpDisabled) {
      checks.push(check('config.mcp_disabled', 'warning', 'mcp.servers.hulane-control is disabled in the project.'));
    }
    checks.push(shellAsk
      ? check('permissions.shell_ask', 'ok', 'Shell commands ask before running.')
      : check('permissions.shell_ask_missing', 'warning', 'The shell "ask" baseline rule is missing.'));
    checks.push(mcpDeny
      ? check('permissions.mcp_deny', 'ok', 'The Hulane MCP deny baseline rule is present.')
      : check('permissions.mcp_deny_missing', 'error', 'The Hulane MCP deny baseline rule is missing.'));
    if (weakened) {
      checks.push(check('permissions.mcp_deny_weakened', 'error',
        'A Hulane MCP permission rule after the deny turns it back into allow or ask.'));
    }
  }
  for (const type of TYPES) {
    const artifact = artifacts[type];
    const problems: string[] = [];
    if (artifact.missing.length) problems.push(`${artifact.missing.length} missing`);
    if (artifact.outdated.length) problems.push(`${artifact.outdated.length} outdated`);
    checks.push(problems.length
      ? check(`artifacts.${type}`, 'warning', `${type} differ from the source checkout: ${problems.join(', ')}.`)
      : check(`artifacts.${type}`, 'ok', `${type} match the source checkout (${artifact.expected.length}).`));
  }

  const broken = !installerAvailable ||
    (config.state !== 'parsed' && config.state !== 'absent');
  const review = !broken && (mcpPresent && !mcpMatches || weakened);
  const needsInstall = !broken && !review && (
    !pluginCurrent || !mcpPresent || !mcpMatches ||
    !shellAsk || !mcpDeny ||
    TYPES.some((type) => artifacts[type].missing.length > 0 || artifacts[type].outdated.length > 0)
  );
  const status: HulaneStatus = broken ? 'broken' : review ? 'needs_review' : needsInstall ? 'needs_install' : 'ready';

  return {
    status,
    installer: { version, installedVersion, available: installerAvailable },
    config: {
      state: config.state,
      jsoncPresent: config.jsoncPresent,
      plugin: { configured: pluginConfigured, current: pluginCurrent },
      mcp: { present: mcpPresent, matches: mcpMatches, disabled: mcpDisabled },
      permissions: { shellAsk, mcpDeny, denyLast, weakened },
    },
    artifacts,
    checks,
  };
}

export type HulaneConfigAction = 'none' | 'create' | 'update' | 'unchanged';

export interface HulanePreviewFile {
  /** Path below the project root, with `/` separators. */
  path: string;
  action: 'add' | 'update' | 'unchanged';
}

export interface HulanePreviewConflict {
  kind: 'file_modified' | 'mcp_conflict' | 'config_malformed' | 'config_unreadable' | 'config_jsonc' |
    'config_invalid' | 'installer_failed' | 'installer_missing' | 'repository_unavailable';
  path?: string;
  message: string;
}

export interface HulanePreview {
  /** True when the installer would refuse even with a force, or cannot run at all. */
  blocked: boolean;
  /** True when an install would succeed without `--force`. */
  canInstall: boolean;
  /** True when the install needs an explicit force because files or the MCP entry differ. */
  requiresForce: boolean;
  files: HulanePreviewFile[];
  config: { action: HulaneConfigAction; changes: Array<{ key: string; action: 'add' | 'update' }> };
  conflicts: HulanePreviewConflict[];
  dryRun: { ok: boolean; reason?: string; forced?: boolean } | null;
}

function dryRunConfig(stdout: string): JsonObject | null {
  // `bin/install.mjs` prints three header lines, the last ending in " [dry run]", then the expected config.
  const marker = '[dry run]\n';
  const at = stdout.indexOf(marker);
  if (at < 0) return null;
  try {
    const parsed: unknown = JSON.parse(stdout.slice(at + marker.length));
    return isObject(parsed) ? parsed : null;
  } catch { return null; }
}

function installerReason(stderr: string): string {
  if (/JSONC or malformed/.test(stderr)) return 'config_malformed';
  if (/opencode\.jsonc exists/.test(stderr)) return 'config_jsonc';
  if (/Invalid project OpenCode config/.test(stderr)) return 'config_invalid';
  if (/hulane-control entry conflicts/.test(stderr)) return 'mcp_conflict';
  if (/does not exist/.test(stderr)) return 'repository_unavailable';
  return 'installer_failed';
}

async function runInstallerDryRun(projectRoot: string, sourceRoot: string, force: boolean):
Promise<{ ok: true; expected: JsonObject } | { ok: false; reason: string }> {
  const script = join(sourceRoot, 'bin', 'install.mjs');
  if (!existsSync(script)) return { ok: false, reason: 'installer_missing' };
  try {
    const args = [script, '--project', projectRoot, '--dry-run'];
    // A conflicting MCP entry would make the installer refuse before printing its preview. A dry run writes
    // nothing, so it may be asked what a forced install would produce; the result is marked as requiring force.
    if (force) args.push('--force');
    const { stdout } = await execFileAsync(process.execPath, args, {
      timeout: 20_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    });
    const expected = dryRunConfig(stdout);
    return expected ? { ok: true, expected } : { ok: false, reason: 'installer_failed' };
  } catch (error) {
    const stderr = typeof (error as { stderr?: unknown }).stderr === 'string' ? (error as { stderr: string }).stderr : '';
    return { ok: false, reason: installerReason(stderr) };
  }
}

function conflictFor(reason: string): HulanePreviewConflict {
  if (reason === 'config_malformed' || reason === 'config_unreadable' || reason === 'config_jsonc' ||
      reason === 'config_invalid' || reason === 'installer_missing' || reason === 'repository_unavailable' ||
      reason === 'mcp_conflict') {
    const messages: Record<string, string> = {
      config_malformed: 'opencode.json is malformed or JSONC; the installer will not merge it.',
      config_unreadable: 'opencode.json cannot be read.',
      config_jsonc: 'opencode.jsonc exists without opencode.json; merge the configuration manually.',
      config_invalid: 'opencode.json is not a valid project configuration.',
      installer_missing: 'bin/install.mjs was not found in the Hulane source checkout.',
      repository_unavailable: 'The registered repository is not available.',
      mcp_conflict: 'mcp.servers.hulane-control differs from the installer baseline.',
    };
    return { kind: reason, message: messages[reason] };
  }
  return { kind: 'installer_failed', message: 'The installer dry run did not answer with an expected configuration.' };
}

function configChanges(current: JsonObject, expected: JsonObject): Array<{ key: string; action: 'add' | 'update' }> {
  const changes: Array<{ key: string; action: 'add' | 'update' }> = [];
  for (const key of Object.keys(expected)) {
    if (!Object.prototype.hasOwnProperty.call(current, key)) changes.push({ key, action: 'add' });
    else if (JSON.stringify(current[key]) !== JSON.stringify(expected[key])) changes.push({ key, action: 'update' });
  }
  return changes;
}

/**
 * Ask the existing installer for its dry-run preview and compare it with the target project. The installer is
 * never run without `--dry-run` here, so no file of the project is written.
 */
export async function previewHulaneInstall(repoRoot: string, sourceRoot: string): Promise<HulanePreview> {
  const config = readProjectConfig(repoRoot);
  if (config.state !== 'parsed' && config.state !== 'absent') {
    const reason = config.state === 'jsonc_only' ? 'config_jsonc'
      : config.state === 'malformed' ? 'config_malformed'
        : config.state === 'unreadable' ? 'config_unreadable'
          : 'config_invalid';
    return {
      blocked: true, canInstall: false, requiresForce: false, files: [],
      config: { action: 'none', changes: [] }, conflicts: [conflictFor(reason)], dryRun: null,
    };
  }

  const planned = sourceFiles(sourceRoot).map((file): HulanePreviewFile => {
    const target = join(repoRoot, '.opencode', file.type, file.path);
    const action = !existsSync(target) ? 'add'
      : readFileSync(target).equals(file.content) ? 'unchanged' : 'update';
    return { path: `.opencode/${file.type}/${file.path}`, action };
  });
  if (planned.length === 0) {
    return {
      blocked: true, canInstall: false, requiresForce: false, files: [],
      config: { action: 'none', changes: [] }, conflicts: [conflictFor('installer_failed')],
      dryRun: { ok: false, reason: 'artifacts_missing' },
    };
  }

  const currentServers = objectAt(config.value.mcp, 'servers');
  const currentMcp = currentServers['hulane-control'];
  const mcpConflict = currentMcp !== undefined &&
    JSON.stringify(currentMcp) !== JSON.stringify(expectedServer(sourceRoot));

  const dry = await runInstallerDryRun(repoRoot, sourceRoot, mcpConflict);
  if (!dry.ok) {
    return {
      blocked: true, canInstall: false, requiresForce: false, files: planned,
      config: { action: 'none', changes: [] }, conflicts: [conflictFor(dry.reason)],
      dryRun: { ok: false, reason: dry.reason, forced: mcpConflict },
    };
  }

  const expectedText = JSON.stringify(dry.expected, null, 2) + '\n';
  const action: HulaneConfigAction = config.state === 'absent' ? 'create'
    : config.text === expectedText ? 'unchanged' : 'update';
  const changes = action === 'unchanged' ? [] : configChanges(config.value, dry.expected);
  const conflicts: HulanePreviewConflict[] = planned
    .filter((file) => file.action === 'update')
    .map((file) => ({
      kind: 'file_modified',
      path: file.path,
      message: 'An existing Hulane file differs; installing needs an explicit force.',
    }));
  if (mcpConflict) {
    conflicts.push({
      kind: 'mcp_conflict',
      message: 'mcp.servers.hulane-control differs from the installer baseline; installing needs an explicit force.',
    });
  }
  const requiresForce = planned.some((file) => file.action === 'update') || mcpConflict;

  return {
    blocked: false,
    canInstall: !requiresForce,
    requiresForce,
    files: planned,
    config: { action, changes },
    conflicts,
    dryRun: { ok: true, forced: mcpConflict },
  };
}

/** Diagnose and preview a registered project. Nothing is written and nothing is installed. */
export function registerHulaneRoutes(
  app: FastifyInstance,
  database: () => WorkbenchDatabase,
  options: HulaneOptions = {},
): void {
  const sourceRoot = resolve(options.sourceRoot ?? defaultHulaneSourceRoot());

  app.get<{ Params: { id: string } }>('/api/projects/:id/hulane', async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid project ID' });
    const project = database().projects.find(request.params.id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    if (!existsSync(project.repo_root)) {
      return reply.code(409).send({ error: 'Registered repository is unavailable', reason: 'repository_unavailable' });
    }
    try {
      return { diagnosis: inspectHulane(project.repo_root, sourceRoot) };
    } catch {
      return reply.code(409).send({ error: 'Registered repository cannot be diagnosed', reason: 'repository_unavailable' });
    }
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/hulane/preview', async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid project ID' });
    const project = database().projects.find(request.params.id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    if (!existsSync(project.repo_root)) {
      return reply.code(409).send({ error: 'Registered repository is unavailable', reason: 'repository_unavailable' });
    }
    try {
      return { preview: await previewHulaneInstall(project.repo_root, sourceRoot) };
    } catch {
      return reply.code(409).send({ error: 'Registered repository cannot be previewed', reason: 'repository_unavailable' });
    }
  });
}
