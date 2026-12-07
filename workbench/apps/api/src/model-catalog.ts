import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { WorkbenchDatabase } from '@hulane/workbench-database';
import { defaultHulaneSourceRoot } from './hulane-diagnostics.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `provider/model`: one separator, so a key can be split without guessing. */
const MODEL_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const AGENT_ID = /^[\w:-]{1,64}$/;
const HULANE_AGENT = /^hulane-[a-z0-9-]+\.md$/;

type JsonObject = Record<string, unknown>;

export type CatalogConfigState = 'absent' | 'parsed' | 'malformed' | 'not_object' | 'unreadable' | 'jsonc_only';
export type CatalogCheckLevel = 'ok' | 'warning' | 'error';
export type CatalogProviderAuth = 'configured' | 'not_required' | 'unverified' | 'missing';

export interface CatalogCheck {
  code: string;
  level: CatalogCheckLevel;
  message: string;
}

export interface CatalogModel {
  /** `provider/model`, the key an OpenCode session is given. */
  key: string;
  provider: string;
  id: string;
  name: string;
  source: 'project' | 'builtin';
  available: boolean;
}

export interface CatalogProvider {
  id: string;
  name: string;
  source: 'project';
  auth: CatalogProviderAuth;
  available: boolean;
  models: CatalogModel[];
}

export interface CatalogAgent {
  id: string;
  name: string;
  source: 'hulane' | 'project' | 'config';
  mode: string;
  description: string;
  model: string | null;
  /** The agent file exists in the project's `.opencode/agents` tree. */
  installed: boolean;
  /** The project configuration declares this agent id. */
  configured: boolean;
  available: boolean;
  /** Why an agent cannot be selected, or null when it can. */
  reason: string | null;
}

export interface CatalogSource {
  id: 'project' | 'auth' | 'hulane' | 'builtin';
  priority: number;
  kind: 'config' | 'credentials' | 'agents' | 'defaults';
  state: string;
  description: string;
}

export interface ModelCatalog {
  projectId: string;
  /** SHA-256 of the sanitized configuration snapshot: stable across reads, not a secret. */
  configVersion: string;
  config: {
    state: CatalogConfigState;
    jsoncPresent: boolean;
    schema: string | null;
    defaultModel: string | null;
    defaultAgent: string | null;
  };
  sources: CatalogSource[];
  providers: CatalogProvider[];
  models: CatalogModel[];
  agents: CatalogAgent[];
  /** Only provider ids are read from the credential store; values never leave it. */
  auth: { state: 'absent' | 'parsed' | 'malformed' | 'unreadable'; providers: string[] };
  compatibility: { verifiedVersion: string; mode: 'read_only'; notice: string };
  checks: CatalogCheck[];
}

export interface ModelCatalogOptions {
  /** The Hulane source checkout whose agents are listed. Tests inject a fixture. */
  hulaneSourceRoot?: string;
  /** The credential store to inspect for provider names only. Tests inject a fixture. */
  authFile?: string;
}

interface ReadConfig {
  state: CatalogConfigState;
  value: JsonObject;
  jsoncPresent: boolean;
}

interface ReadAuth {
  state: 'absent' | 'parsed' | 'malformed' | 'unreadable';
  providers: Set<string>;
}

interface AgentFile {
  id: string;
  mode: string;
  description: string;
  model: string | null;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function objectAt(value: unknown, key: string): JsonObject {
  return isObject(value) && isObject(value[key]) ? value[key] : {};
}

function stringAt(value: unknown, key: string): string | null {
  return isObject(value) && typeof value[key] === 'string' ? value[key] : null;
}

/** Read `opencode.json` only. JSONC is named as such and never guessed at. */
function readProjectConfig(repoRoot: string): ReadConfig {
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

function defaultAuthFile(): string {
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(data, 'opencode', 'auth.json');
}

/** Provider names only: the values in this file are never read into the catalog. */
function readAuthStore(file: string): ReadAuth {
  if (!existsSync(file)) return { state: 'absent', providers: new Set() };
  let text: string;
  try { text = readFileSync(file, 'utf8'); }
  catch { return { state: 'unreadable', providers: new Set() }; }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return { state: 'malformed', providers: new Set() }; }
  if (!isObject(parsed)) return { state: 'malformed', providers: new Set() };
  const providers = new Set(Object.keys(parsed).filter(id => PROVIDER_ID.test(id)));
  return { state: 'parsed', providers };
}

/** Keys that make an option object a credential. Only their presence is read, never a value. */
function isCredentialKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^a-z0-9]+/gi, '_').toLowerCase();
  return normalized === 'key' || normalized === 'api_key' || normalized === 'apikey' || normalized === 'token' ||
    normalized === 'access_token' || normalized === 'refresh_token' || normalized === 'secret' ||
    normalized === 'password' || normalized === 'authorization' || normalized === 'credentials' ||
    normalized.endsWith('_api_key') || normalized.endsWith('_token') || normalized.endsWith('_secret') ||
    normalized.endsWith('_password');
}

function hasCredentialValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasCredentialValue);
  if (!isObject(value)) return false;
  return Object.entries(value).some(([key, item]) =>
    (isCredentialKey(key) && item !== undefined && item !== null && item !== '') || hasCredentialValue(item));
}

function hasAnyOption(value: unknown): boolean {
  return isObject(value) && Object.keys(value).length > 0;
}

function readAgentFile(path: string, id: string): AgentFile | null {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch { return null; }
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  let mode = '';
  let description = '';
  let model: string | null = null;
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at < 1) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim().replace(/^["']|["']$/g, '');
    if (key === 'mode') mode = value;
    else if (key === 'description') description = value;
    else if (key === 'model' && value) model = value;
  }
  return { id, mode, description, model };
}

/** Agent files directly below `root`, with `/`-free names. Nested trees are not agent files. */
function agentFiles(root: string): Array<{ id: string; path: string }> {
  let entries: Dirent[];
  try { entries = readdirSync(root, { withFileTypes: true }); }
  catch { return []; }
  return entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => ({ id: entry.name.slice(0, -3), path: join(root, entry.name) }))
    .filter(entry => AGENT_ID.test(entry.id))
    .sort((left, right) => left.id.localeCompare(right.id));
}

const check = (code: string, level: CatalogCheckLevel, message: string): CatalogCheck => ({ code, level, message });

function modelKeyOf(provider: string, model: string): string {
  return `${provider}/${model}`;
}

/**
 * Discover the model and agent configuration of one registered project. The read is side-effect free: no server
 * is started, no file is written, and provider options or credential values are never copied into the answer.
 */
export function buildModelCatalog(
  projectId: string, repoRoot: string, options: ModelCatalogOptions = {},
): ModelCatalog {
  const config = readProjectConfig(repoRoot);
  const auth = readAuthStore(resolve(options.authFile ?? defaultAuthFile()));
  const hulaneSourceRoot = resolve(options.hulaneSourceRoot ?? defaultHulaneSourceRoot());
  const checks: CatalogCheck[] = [];
  const values = config.value;

  if (config.state === 'malformed') {
    checks.push(check('config.malformed', 'error', 'opencode.json 无法解析为 JSON；配置未被读取。'));
  } else if (config.state === 'not_object') {
    checks.push(check('config.not_object', 'error', 'opencode.json 顶层必须是 JSON 对象。'));
  } else if (config.state === 'unreadable') {
    checks.push(check('config.unreadable', 'error', 'opencode.json 无法读取。'));
  } else if (config.state === 'jsonc_only') {
    checks.push(check('config.jsonc_only', 'warning',
      '仅存在 opencode.jsonc；本页只读取 opencode.json，请确认实际生效的配置。'));
  } else if (config.state === 'parsed' && config.jsoncPresent) {
    checks.push(check('config.jsonc_present', 'warning',
      'opencode.jsonc 在 opencode.json 存在时被忽略，请检查其中是否有未生效的设置。'));
  }
  if (auth.state === 'malformed') {
    checks.push(check('auth.malformed', 'warning', 'OpenCode 凭据存储格式无法识别；只显示已配置状态。'));
  } else if (auth.state === 'unreadable') {
    checks.push(check('auth.unreadable', 'warning', 'OpenCode 凭据存储无法读取；只显示已配置状态。'));
  }

  const providerConfigs = objectAt(values, 'provider');
  const declaredProviders = Object.prototype.hasOwnProperty.call(values, 'provider');
  if (declaredProviders && !isObject(values.provider)) {
    checks.push(check('provider.invalid', 'error', 'provider 必须是对象。'));
  }

  const providers: CatalogProvider[] = [];
  const models: CatalogModel[] = [];
  for (const id of Object.keys(providerConfigs).sort()) {
    if (!PROVIDER_ID.test(id)) {
      checks.push(check('provider.invalid_id', 'warning', '一个 Provider 名不符合格式，已跳过。'));
      continue;
    }
    const entry = providerConfigs[id];
    if (!isObject(entry)) {
      checks.push(check('provider.invalid_entry', 'warning', '一个 Provider 配置不是对象，已跳过。'));
      continue;
    }
    const optionsValue = objectAt(entry, 'options');
    const configured = hasCredentialValue(optionsValue) || auth.providers.has(id);
    // A credential store that could not be read proves nothing: such a provider is not called unusable.
    const authState: CatalogProviderAuth = configured
      ? 'configured'
      : hasAnyOption(optionsValue) ? 'not_required'
        : auth.state === 'parsed' ? 'missing' : 'unverified';
    const providerModels: CatalogModel[] = [];
    const rawModels = objectAt(entry, 'models');
    if (Object.prototype.hasOwnProperty.call(entry, 'models') && !isObject(entry.models)) {
      checks.push(check('provider.models_invalid', 'warning', '一个 Provider 的 models 必须是对象。'));
    }
    for (const modelId of Object.keys(rawModels).sort()) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(modelId)) {
        checks.push(check('provider.model_invalid_id', 'warning', '一个模型名不符合格式，已跳过。'));
        continue;
      }
      const modelConfig = rawModels[modelId];
      const name = stringAt(modelConfig, 'name') || modelId;
      const model: CatalogModel = {
        key: modelKeyOf(id, modelId), provider: id, id: modelId, name,
        source: 'project', available: authState !== 'missing',
      };
      providerModels.push(model);
      models.push(model);
    }
    if (providerModels.length === 0) {
      checks.push(check('provider.no_models', 'warning', '一个 Provider 没有声明可用模型。'));
    }
    const providerName = stringAt(entry, 'name') || id;
    providers.push({
      id, name: providerName, source: 'project', auth: authState,
      available: providerModels.some(model => model.available), models: providerModels,
    });
  }
  if (providers.length === 0 && config.state !== 'malformed' && config.state !== 'not_object' && config.state !== 'unreadable') {
    checks.push(check('provider.none', 'warning', '项目配置中没有声明任何模型 Provider。'));
  }
  if (providers.some(provider => provider.auth === 'unverified')) {
    checks.push(check('provider.auth_unverified', 'warning',
      '部分 Provider 的凭据状态无法从配置或凭据存储确认；未将这些 Provider 标记为不可用。'));
  }
  if (config.state === 'parsed' && providers.length > 0) {
    checks.push(check('provider.discovered', 'ok', `已从项目配置发现 ${providers.length} 个 Provider。`));
  }

  const declaredModel = typeof values.model === 'string' && values.model.trim() ? values.model.trim() : null;
  const defaultModel = declaredModel !== null && MODEL_KEY.test(declaredModel) ? declaredModel : null;
  if (values.model !== undefined && (typeof values.model !== 'string' || !values.model.trim())) {
    checks.push(check('model.default_invalid', 'warning', 'model 必须是 provider/model 格式的字符串。'));
  } else if (declaredModel !== null && defaultModel === null) {
    checks.push(check('model.default_invalid', 'warning', 'model 必须是 provider/model 格式的字符串。'));
  } else if (defaultModel !== null) {
    if (!models.some(model => model.key === defaultModel)) {
      checks.push(check('model.default_unknown', 'warning', '默认 model 未出现在已发现的模型列表中。'));
    } else if (!models.find(model => model.key === defaultModel)?.available) {
      checks.push(check('model.default_unavailable', 'warning', '默认 model 所属 Provider 缺少可读的凭据。'));
    }
  }

  const declaredAgent = typeof values.default_agent === 'string' && values.default_agent.trim()
    ? values.default_agent.trim() : null;
  const defaultAgent = declaredAgent !== null && AGENT_ID.test(declaredAgent) ? declaredAgent : null;
  if (values.default_agent !== undefined && (typeof values.default_agent !== 'string' || !values.default_agent.trim())) {
    checks.push(check('agent.default_invalid', 'warning', 'default_agent 必须是非空字符串。'));
  } else if (declaredAgent !== null && defaultAgent === null) {
    checks.push(check('agent.default_invalid', 'warning', 'default_agent 必须是合法的 Agent 名。'));
  }

  const agentsById = new Map<string, CatalogAgent>();
  let hulaneCount = 0;
  for (const file of agentFiles(join(hulaneSourceRoot, 'opencode', 'agents'))) {
    if (!HULANE_AGENT.test(`${file.id}.md`)) continue;
    const parsed = readAgentFile(file.path, file.id);
    if (parsed === null) continue;
    hulaneCount += 1;
    agentsById.set(file.id, {
      id: file.id, name: file.id, source: 'hulane', mode: parsed.mode, description: parsed.description,
      model: parsed.model, installed: existsSync(join(repoRoot, '.opencode', 'agents', `${file.id}.md`)),
      configured: false, available: false, reason: 'not_installed',
    });
  }
  if (hulaneCount === 0) {
    checks.push(check('agents.hulane_missing', 'warning', 'Hulane Agent 源目录中未找到 Agent 文件。'));
  }

  for (const file of agentFiles(join(repoRoot, '.opencode', 'agents'))) {
    const parsed = readAgentFile(file.path, file.id);
    if (parsed === null) continue;
    const existing = agentsById.get(file.id);
    if (existing !== undefined) {
      agentsById.set(file.id, {
        ...existing, mode: parsed.mode || existing.mode,
        description: parsed.description || existing.description,
        model: parsed.model ?? existing.model,
        installed: true, available: true, reason: null,
      });
    } else {
      agentsById.set(file.id, {
        id: file.id, name: file.id, source: 'project', mode: parsed.mode, description: parsed.description,
        model: parsed.model, installed: true, configured: false, available: true, reason: null,
      });
    }
  }

  const configuredAgents = objectAt(values, 'agent');
  if (Object.prototype.hasOwnProperty.call(values, 'agent') && !isObject(values.agent)) {
    checks.push(check('agent.invalid', 'error', 'agent 必须是对象。'));
  }
  for (const id of Object.keys(configuredAgents).sort()) {
    if (!AGENT_ID.test(id)) {
      checks.push(check('agent.invalid_id', 'warning', '一个 Agent 名不符合格式，已跳过。'));
      continue;
    }
    const entry = configuredAgents[id];
    if (!isObject(entry)) {
      checks.push(check('agent.invalid_entry', 'warning', '一个 Agent 配置不是对象，已跳过。'));
      continue;
    }
    const existing = agentsById.get(id);
    const model = stringAt(entry, 'model') ?? existing?.model ?? null;
    agentsById.set(id, {
      id, name: id, source: existing?.source === 'hulane' ? 'hulane' : 'config',
      mode: stringAt(entry, 'mode') ?? existing?.mode ?? '',
      description: stringAt(entry, 'description') ?? existing?.description ?? '',
      model, installed: existing?.installed ?? false, configured: true, available: true, reason: null,
    });
  }

  const agents = [...agentsById.values()].sort((left, right) => left.id.localeCompare(right.id));
  for (const agent of agents) {
    if (agent.model !== null && (!MODEL_KEY.test(agent.model) || !models.some(model => model.key === agent.model))) {
      checks.push(check('agent.model_unknown', 'warning', '一个 Agent 指定的 model 未出现在模型列表中。'));
      break;
    }
  }
  if (defaultAgent !== null && !agents.some(agent => agent.id === defaultAgent && agent.available)) {
    checks.push(check('agent.default_unknown', 'warning', '默认 Agent 未出现在可用 Agent 列表中。'));
  }

  const configVersion = createHash('sha256').update(JSON.stringify({
    state: config.state,
    schema: stringAt(values, '$schema'),
    declaredModel,
    declaredAgent,
    defaultModel,
    defaultAgent,
    providers: providers.map(provider => ({
      id: provider.id, auth: provider.auth, models: provider.models.map(model => model.id),
    })),
    agents: agents.map(agent => ({
      id: agent.id, source: agent.source, model: agent.model,
      installed: agent.installed, configured: agent.configured,
    })),
  })).digest('hex');

  const sources: CatalogSource[] = [
    {
      id: 'project', priority: 300, kind: 'config', state: config.state,
      description: '项目根目录的 opencode.json；优先级最高。',
    },
    {
      id: 'auth', priority: 200, kind: 'credentials', state: auth.state,
      description: 'OpenCode 既有凭据存储；只读取 Provider 名，不读取凭据值。',
    },
    {
      id: 'hulane', priority: 150, kind: 'agents', state: hulaneCount > 0 ? 'available' : 'absent',
      description: 'Hulane 源目录中的 Agent 定义。',
    },
    {
      id: 'builtin', priority: 100, kind: 'defaults', state: 'fallback',
      description: 'OpenCode 内置默认；本页不启动服务，因此不将其展示为已探测模型。',
    },
  ];

  return {
    projectId,
    configVersion,
    config: {
      state: config.state,
      jsoncPresent: config.jsoncPresent,
      schema: stringAt(values, '$schema'),
      defaultModel,
      defaultAgent,
    },
    sources,
    providers,
    models,
    agents,
    auth: { state: auth.state, providers: [...auth.providers].sort() },
    compatibility: {
      verifiedVersion: '2.2.7',
      mode: 'read_only',
      notice: '本页只读取配置和 Agent 文件；模型是否真的可用以 OpenCode 服务实际返回为准。',
    },
    checks,
  };
}

export class SelectionError extends Error {
  constructor(readonly reason: string) { super(reason); }
}

export interface SelectionPreview {
  model: string | null;
  agent: string | null;
  configVersion: string;
  /** A selection is only ever applied to a new Run; an already-started Run keeps its frozen configuration. */
  appliesTo: 'new_run';
  /** This preview does not write configuration or create a Run. */
  persisted: false;
  checks: CatalogCheck[];
}

/** Validate a model and agent choice against the catalog. Unknown or unavailable values are refused here. */
export function previewSelection(catalog: ModelCatalog, body: unknown): SelectionPreview {
  if (!isObject(body)) throw new SelectionError('invalid_request');
  const checks: CatalogCheck[] = [];
  const requestedModel = body.model;
  const requestedAgent = body.agent;
  if (requestedModel !== undefined && typeof requestedModel !== 'string') throw new SelectionError('invalid_model');
  if (requestedAgent !== undefined && typeof requestedAgent !== 'string') throw new SelectionError('invalid_agent');

  let model: string | null;
  if (typeof requestedModel === 'string') {
    if (!MODEL_KEY.test(requestedModel)) throw new SelectionError('invalid_model');
    const found = catalog.models.find(entry => entry.key === requestedModel);
    if (found === undefined) throw new SelectionError('unknown_model');
    if (!found.available) throw new SelectionError('model_unavailable');
    model = found.key;
    checks.push(check('selection.model_valid', 'ok', `模型 ${found.key} 可被选择。`));
  } else {
    model = catalog.config.defaultModel;
    if (model !== null && !catalog.models.some(entry => entry.key === model)) {
      checks.push(check('selection.model_default_unknown', 'warning', '继承的默认模型未出现在模型列表中。'));
    }
  }

  let agent: string | null;
  if (typeof requestedAgent === 'string') {
    if (!AGENT_ID.test(requestedAgent)) throw new SelectionError('invalid_agent');
    const found = catalog.agents.find(entry => entry.id === requestedAgent);
    if (found === undefined) throw new SelectionError('unknown_agent');
    if (!found.available) throw new SelectionError('agent_unavailable');
    agent = found.id;
    checks.push(check('selection.agent_valid', 'ok', `Agent ${found.id} 可被选择。`));
  } else {
    agent = catalog.config.defaultAgent;
    if (agent !== null && !catalog.agents.some(entry => entry.id === agent && entry.available)) {
      checks.push(check('selection.agent_default_unknown', 'warning', '继承的默认 Agent 不在可用 Agent 列表中。'));
    }
  }

  checks.push(check('selection.new_run_only', 'ok', '选择只作用于之后的新 Run；已开始的 Run 保留启动时的配置快照。'));
  return { model, agent, configVersion: catalog.configVersion, appliesTo: 'new_run', persisted: false, checks };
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

/** The read-only WB-025 catalog and selection preview. Nothing here writes configuration or starts a server. */
export function registerModelCatalogRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase, options: ModelCatalogOptions = {},
): void {
  const catalogueOptions: ModelCatalogOptions = {
    ...(options.hulaneSourceRoot === undefined ? {} : { hulaneSourceRoot: options.hulaneSourceRoot }),
    ...(options.authFile === undefined ? {} : { authFile: options.authFile }),
  };

  app.get<{ Params: { id: string } }>('/api/projects/:id/configuration/catalog', async (request, reply) => {
    const project = registeredProject(reply, database, request.params.id);
    if (project === null) return reply;
    try {
      return { catalog: buildModelCatalog(project.id, project.repo_root, catalogueOptions) };
    } catch {
      return reply.code(409).send({ error: 'Registered repository cannot be read', reason: 'repository_unavailable' });
    }
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/api/projects/:id/configuration/preview', async (request, reply) => {
    const project = registeredProject(reply, database, request.params.id);
    if (project === null) return reply;
    try {
      const catalog = buildModelCatalog(project.id, project.repo_root, catalogueOptions);
      return { preview: previewSelection(catalog, request.body) };
    } catch (error) {
      if (error instanceof SelectionError) {
        return reply.code(400).send({ error: 'Invalid model or agent selection', reason: error.reason });
      }
      return reply.code(409).send({ error: 'Registered repository cannot be read', reason: 'repository_unavailable' });
    }
  });
}
