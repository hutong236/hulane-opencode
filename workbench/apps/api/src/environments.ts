import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { WorkbenchDatabase } from '@hulane/workbench-database';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMIT = /^[0-9a-f]{40}$/i;
const SERVICE_NAME = /^[a-z][a-z0-9-]{1,30}$/;
const COMPOSE_PROJECT = /^wbh-[0-9a-f]{12}$/;
const OWNER_LABEL = 'io.hulane.workbench.run_id';
const MANAGED_LABEL = 'io.hulane.workbench.managed';
const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';
const TEMPLATE_VERSION = 1;
const OPERATION_LIMIT = 200;
const LOG_LIMIT = 20_000;
/**
 * The three WB-021 sandbox projects, in the order an environment starts them. The container port is also the
 * project's default `PORT`; the host port is checked before anything is started instead of being shifted.
 */
const DEFAULT_SANDBOX_ROOT = fileURLToPath(new URL('../../../examples/', import.meta.url));

export interface SandboxService {
  name: string;
  /** The directory below the sandbox root whose project is built into this service. */
  project: string;
  hostPort: number;
  containerPort: number;
  healthPath: string;
}

export const SANDBOX_SERVICES: readonly SandboxService[] = [
  { name: 'cmdb', project: 'cmdb', hostPort: 4101, containerPort: 4101, healthPath: '/health' },
  { name: 'automation', project: 'automation', hostPort: 4102, containerPort: 4102, healthPath: '/health' },
  { name: 'monitoring', project: 'monitoring', hostPort: 4103, containerPort: 4103, healthPath: '/health' },
];

export type EnvironmentStatus = 'starting' | 'running' | 'stopped' | 'failed' | 'destroyed';
export type EnvironmentFailure =
  | 'invalid'
  | 'not_found'
  | 'docker_unavailable'
  | 'port_conflict'
  | 'not_running'
  | 'ownership_refused'
  | 'start_failed'
  | 'stop_failed'
  | 'destroy_failed'
  | 'logs_failed';

export class EnvironmentError extends Error {
  constructor(
    readonly failure: EnvironmentFailure,
    message: string,
    readonly detail: Readonly<Record<string, string | number>> = {},
  ) {
    super(message);
    this.name = 'EnvironmentError';
  }
}

export interface DockerRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The only way this module reaches Docker. Tests inject a fake; the default passes an argument array to execFile. */
export interface DockerRunner {
  run(args: readonly string[], options?: { timeoutMs?: number }): Promise<DockerRunResult>;
}

export interface EnvironmentOptions {
  docker?: DockerRunner;
  isPortFree?: (port: number) => Promise<boolean>;
  /** Writes the generated compose document and returns its absolute path. */
  writeComposeFile?: (name: string, content: string) => Promise<string>;
  removeComposeFile?: (path: string) => Promise<void>;
  sandboxRoot?: string;
  now?: () => string;
  newRunId?: () => string;
  timeoutMs?: number;
  services?: readonly SandboxService[];
}

export interface EnvironmentServiceView {
  name: string;
  hostPort: number;
  containerPort: number;
  healthPath: string;
  state: string;
}

export interface EnvironmentOperationView {
  at: string;
  actor: string;
  action: string;
  ok: boolean;
  detail: string;
}

export interface EnvironmentView {
  runId: string;
  projectId: string;
  projectSlug: string;
  codeVersion: string;
  templateVersion: number;
  composeProject: string;
  status: EnvironmentStatus;
  services: EnvironmentServiceView[];
  createdAt: string;
  updatedAt: string;
  failure: { service: string; reason: string; message: string } | null;
  operations: EnvironmentOperationView[];
}

export interface EnvironmentHealthService extends EnvironmentServiceView {
  health: string | null;
}

export interface EnvironmentHealth {
  runId: string;
  status: 'healthy' | 'degraded' | 'unhealthy' | 'unknown' | 'stopped' | 'failed' | 'destroyed';
  checkedAt: string;
  services: EnvironmentHealthService[];
}

interface StoredService extends SandboxService {
  state: string;
}

interface StoredEnvironment {
  runId: string;
  runKey: string;
  projectId: string;
  projectSlug: string;
  composeProject: string;
  codeVersion: string;
  templateVersion: number;
  composeFile: string | null;
  status: EnvironmentStatus;
  services: StoredService[];
  createdAt: string;
  updatedAt: string;
  failure: { service: string; reason: string; message: string } | null;
  operations: EnvironmentOperationView[];
}

interface ComposeDocumentInput {
  composeProject: string;
  runId: string;
  codeVersion: string;
  services: readonly SandboxService[];
  sandboxRoot: string;
}

/** The compose document is generated, never taken from a request. Only loopback addresses are published. */
export function buildComposeDocument(input: ComposeDocumentInput): string {
  const quote = (value: string) => JSON.stringify(value);
  const lines = [
    `name: ${quote(input.composeProject)}`,
    '# Generated by the Hulane Workbench for one sandbox environment. It is rewritten on the next start.',
    'services:',
  ];
  for (const service of input.services) {
    const context = join(input.sandboxRoot, service.project);
    const healthUrl = `http://127.0.0.1:${service.containerPort}${service.healthPath}`;
    const probe = `fetch('${healthUrl}').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))`;
    lines.push(
      `  ${service.name}:`,
      '    build:',
      `      context: ${quote(context)}`,
      '    command: ["npm", "start"]',
      '    ports:',
      `      - ${quote(`127.0.0.1:${service.hostPort}:${service.containerPort}`)}`,
      '    environment:',
      `      PORT: ${quote(String(service.containerPort))}`,
      `      WB_CODE_VERSION: ${quote(input.codeVersion)}`,
      '    labels:',
      `      ${MANAGED_LABEL}: "true"`,
      `      ${OWNER_LABEL}: ${quote(input.runId)}`,
      `      io.hulane.workbench.service: ${quote(service.name)}`,
      `      io.hulane.workbench.code_version: ${quote(input.codeVersion)}`,
      '    healthcheck:',
      `      test: ["CMD", "node", "-e", ${quote(probe)}]`,
      '      interval: "10s"',
      '      timeout: "3s"',
      '      retries: 6',
      '    restart: "no"',
    );
  }
  lines.push(
    'networks:',
    '  default:',
    '    labels:',
    `      ${MANAGED_LABEL}: "true"`,
    `      ${OWNER_LABEL}: ${quote(input.runId)}`,
  );
  return `${lines.join('\n')}\n`;
}

/**
 * The environments of WB-022, one bounded slice: an instance record keyed by run id, a controlled compose
 * executor built from argument arrays, and start/stop/destroy/health/logs. Records live in this process; a later
 * slice persists them and reconciles containers left by an earlier process. Nothing here trusts a request with a
 * command, a Docker argument or a filesystem path.
 */
export class EnvironmentManager {
  private readonly records = new Map<string, StoredEnvironment>();
  private readonly active = new Map<string, string>();
  private readonly docker: DockerRunner;
  private readonly isPortFree: (port: number) => Promise<boolean>;
  private readonly writeComposeFile: (name: string, content: string) => Promise<string>;
  private readonly removeComposeFile: (path: string) => Promise<void>;
  private readonly sandboxRoot: string;
  private readonly now: () => string;
  private readonly newRunId: () => string;
  private readonly timeoutMs: number;
  private readonly services: readonly SandboxService[];

  constructor(options: EnvironmentOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.docker = options.docker ?? { run: (args, runOptions) => runDocker(args, runOptions?.timeoutMs ?? this.timeoutMs) };
    this.isPortFree = options.isPortFree ?? portIsFree;
    this.writeComposeFile = options.writeComposeFile ?? writeTemporaryCompose;
    this.removeComposeFile = options.removeComposeFile ?? removeTemporaryCompose;
    this.sandboxRoot = (options.sandboxRoot ?? process.env.WORKBENCH_SANDBOX_ROOT ?? DEFAULT_SANDBOX_ROOT)
      .replace(/\/+$/, '');
    this.now = options.now ?? (() => new Date().toISOString());
    this.newRunId = options.newRunId ?? randomUUID;
    this.services = options.services ?? SANDBOX_SERVICES;
  }

  /**
   * Starts an environment for one project at one commit. The same project, commit and service set replays to the
   * record it already has; a stopped environment is started again on the same ports and run id.
   */
  async start(
    projectId: string, projectSlug: string,
    input: { commitSha?: unknown; services?: unknown; actor?: unknown },
  ): Promise<{ environment: EnvironmentView; reused: boolean }> {
    if (!UUID.test(projectId)) throw new EnvironmentError('invalid', 'Invalid project ID');
    if (typeof input.commitSha !== 'string' || !COMMIT.test(input.commitSha)) {
      throw new EnvironmentError('invalid', 'commitSha must be a 40-character Git commit SHA');
    }
    const commitSha = input.commitSha.toLowerCase();
    const actor = actorOf(input.actor);
    const selected = this.selectServices(input.services);
    const runKey = [projectId, commitSha, `v${TEMPLATE_VERSION}`, selected.map(service => service.name).join('+')]
      .join(':');
    const activeId = this.active.get(runKey);
    const existing = activeId === undefined ? undefined : this.records.get(activeId);

    if (existing && (existing.status === 'running' || existing.status === 'starting')) {
      this.logOperation(existing, actor, 'start', true, 'already_running');
      return { environment: viewOf(existing), reused: true };
    }
    if (existing && (existing.status === 'stopped' || existing.status === 'failed')) {
      return { environment: await this.restart(existing, actor), reused: false };
    }
    return { environment: await this.create(projectId, projectSlug, commitSha, selected, actor, runKey), reused: false };
  }

  /** Stops every service of the environment. A stopped, destroyed or failed environment is a no-op. */
  async stop(runId: string, actorInput?: unknown): Promise<{ environment: EnvironmentView; reused: boolean }> {
    const record = this.require(runId);
    const actor = actorOf(actorInput);
    if (record.status === 'stopped' || record.status === 'destroyed' ||
        (record.status === 'failed' && record.composeFile === null)) {
      this.logOperation(record, actor, 'stop', true, 'nothing_running');
      return { environment: viewOf(record), reused: true };
    }
    await this.ensureDocker();
    const result = await this.docker.run(this.composeArgs(record, 'stop'));
    if (result.code !== 0) {
      this.logOperation(record, actor, 'stop', false, 'compose stop failed');
      throw new EnvironmentError('stop_failed', 'The sandbox environment could not be stopped', { runId });
    }
    record.status = 'stopped';
    record.services = record.services.map(service => ({ ...service, state: 'stopped' }));
    this.logOperation(record, actor, 'stop', true, 'stopped');
    return { environment: viewOf(record), reused: false };
  }

  /**
   * Removes the environment's compose project, its network and any volume. Before Docker is asked to remove
   * anything, every container, network and volume of that compose project must carry this run's label; a project
   * that holds something else is refused instead of cleaned.
   */
  async destroy(runId: string, actorInput?: unknown): Promise<{ environment: EnvironmentView; reused: boolean }> {
    const record = this.require(runId);
    const actor = actorOf(actorInput);
    if (record.status === 'destroyed') {
      this.logOperation(record, actor, 'destroy', true, 'already_destroyed');
      return { environment: viewOf(record), reused: true };
    }
    if (!COMPOSE_PROJECT.test(record.composeProject)) {
      throw new EnvironmentError('ownership_refused', 'Refusing to remove an environment whose project name is not ours', {
        runId,
      });
    }
    const composeFile = record.composeFile;
    if (composeFile !== null) {
      await this.ensureDocker();
      await this.assertOnlyOwned(record, actor);
      const result = await this.docker.run(this.composeArgs(record, 'down', '--volumes', '--remove-orphans'));
      if (result.code !== 0) {
        this.logOperation(record, actor, 'destroy', false, 'compose down failed');
        throw new EnvironmentError('destroy_failed', 'The sandbox environment could not be removed', { runId });
      }
      await this.removeComposeFile(composeFile).catch(() => undefined);
      record.composeFile = null;
    }
    record.status = 'destroyed';
    record.failure = null;
    record.services = record.services.map(service => ({ ...service, state: 'destroyed' }));
    this.logOperation(record, actor, 'destroy', true, 'destroyed');
    if (this.active.get(record.runKey) === record.runId) this.active.delete(record.runKey);
    return { environment: viewOf(record), reused: false };
  }

  /** Reads the compose project's own view of its services. A Docker failure is reported as `unknown`, not a throw. */
  async health(runId: string): Promise<EnvironmentHealth> {
    const record = this.require(runId);
    const checkedAt = this.now();
    if (record.status === 'destroyed' || record.status === 'stopped') {
      return healthOf(record, checkedAt, record.status);
    }
    if (record.status === 'failed' && record.composeFile === null) {
      return healthOf(record, checkedAt, 'failed');
    }
    if (record.composeFile === null) return healthOf(record, checkedAt, 'unknown');
    const result = await this.docker.run(this.composeArgs(record, 'ps', '--format', 'json'),
      { timeoutMs: Math.min(this.timeoutMs, 15_000) });
    if (result.code !== 0) return healthOf(record, checkedAt, 'unknown');
    const rows = parseComposePs(result.stdout);
    const services: EnvironmentHealthService[] = record.services.map(service => {
      const row = rows.find(candidate => serviceRowOf(candidate) === service.name);
      const state = row ? stateOf(row) : 'unknown';
      const health = row && typeof row.Health === 'string' && row.Health.trim()
        ? row.Health.trim().toLowerCase() : null;
      service.state = state;
      return {
        name: service.name, hostPort: service.hostPort, containerPort: service.containerPort,
        healthPath: service.healthPath, state, health,
      };
    });
    const running = services.filter(service => service.state === 'running');
    const healthy = services.filter(service => service.state === 'running' && (service.health === null || service.health === 'healthy'));
    const status = healthy.length === services.length ? 'healthy'
      : running.length > 0 ? 'degraded' : 'unhealthy';
    return { runId, status, checkedAt, services };
  }

  /** Reads the tail of one service's log. The service must belong to this environment. */
  async logs(runId: string, serviceInput: unknown, tailInput?: unknown): Promise<{ runId: string; service: string; log: string }> {
    const record = this.require(runId);
    const service = typeof serviceInput === 'string' ? serviceInput : '';
    if (!record.services.some(candidate => candidate.name === service)) {
      throw new EnvironmentError('invalid', 'Unknown sandbox service');
    }
    const tail = tailInput === undefined ? 200 : Number(tailInput);
    if (!Number.isSafeInteger(tail) || tail < 1 || tail > 1_000) {
      throw new EnvironmentError('invalid', 'tail must be an integer between 1 and 1000');
    }
    if (record.status === 'destroyed' || record.composeFile === null) {
      throw new EnvironmentError('not_running', 'The environment has no compose project to read logs from', { runId });
    }
    await this.ensureDocker();
    const result = await this.docker.run(this.composeArgs(record, 'logs', '--no-color', '--tail', String(tail), service),
      { timeoutMs: Math.min(this.timeoutMs, 30_000) });
    if (result.code !== 0) {
      throw new EnvironmentError('logs_failed', 'The service log could not be read', { runId, service });
    }
    const log = truncate(sanitizeLog(result.stdout, [this.sandboxRoot]), LOG_LIMIT);
    return { runId, service, log };
  }

  get(runId: string): EnvironmentView {
    return viewOf(this.require(runId));
  }

  list(projectId: string): EnvironmentView[] {
    return [...this.records.values()]
      .filter(record => record.projectId === projectId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.runId.localeCompare(left.runId))
      .map(viewOf);
  }

  private async create(
    projectId: string, projectSlug: string, commitSha: string,
    selected: readonly SandboxService[], actor: string, runKey: string,
  ): Promise<EnvironmentView> {
    await this.ensureDocker();
    await this.ensurePorts(selected);
    const runId = this.newRunId();
    if (!UUID.test(runId)) throw new EnvironmentError('invalid', 'The environment run id is not a UUID');
    const composeProject = `wbh-${createHash('sha256').update(runKey).digest('hex').slice(0, 12)}`;
    const createdAt = this.now();
    const record: StoredEnvironment = {
      runId, runKey, projectId, projectSlug, composeProject, codeVersion: commitSha,
      templateVersion: TEMPLATE_VERSION, composeFile: null, status: 'starting',
      services: selected.map(service => ({ ...service, state: 'starting' })),
      createdAt, updatedAt: createdAt, failure: null, operations: [],
    };
    this.records.set(runId, record);
    this.active.set(runKey, runId);
    this.logOperation(record, actor, 'start', true, 'starting');
    try {
      record.composeFile = await this.writeComposeFile(composeProject, buildComposeDocument({
        composeProject, runId, codeVersion: commitSha, services: selected, sandboxRoot: this.sandboxRoot,
      }));
    } catch {
      const failure = {
        service: 'compose', reason: 'compose_file_unwritable', message: 'The compose file could not be written',
      };
      record.status = 'failed';
      record.failure = failure;
      this.logOperation(record, actor, 'start', false, failure.reason);
      throw new EnvironmentError('start_failed', 'The sandbox environment could not be started', {
        runId, service: 'compose', failureReason: failure.reason, detail: failure.message,
      });
    }
    return this.bringUp(record, actor);
  }

  private async restart(record: StoredEnvironment, actor: string): Promise<EnvironmentView> {
    await this.ensureDocker();
    await this.ensurePorts(record.services);
    if (record.composeFile === null) {
      try {
        record.composeFile = await this.writeComposeFile(record.composeProject, buildComposeDocument({
          composeProject: record.composeProject, runId: record.runId, codeVersion: record.codeVersion,
          services: record.services, sandboxRoot: this.sandboxRoot,
        }));
      } catch {
        const failure = {
          service: 'compose', reason: 'compose_file_unwritable', message: 'The compose file could not be written',
        };
        record.status = 'failed';
        record.failure = failure;
        this.logOperation(record, actor, 'start', false, failure.reason);
        throw new EnvironmentError('start_failed', 'The sandbox environment could not be started', {
          runId: record.runId, service: 'compose', failureReason: failure.reason, detail: failure.message,
        });
      }
    }
    record.status = 'starting';
    record.failure = null;
    record.services = record.services.map(service => ({ ...service, state: 'starting' }));
    this.logOperation(record, actor, 'start', true, 'restarting');
    return this.bringUp(record, actor);
  }

  private async bringUp(record: StoredEnvironment, actor: string): Promise<EnvironmentView> {
    const result = await this.docker.run(this.composeArgs(record, 'up', '--detach'), { timeoutMs: this.timeoutMs });
    if (result.code !== 0) {
      const failure = classifyComposeFailure(result.stderr, record.services.map(service => service.name), [
        this.sandboxRoot, record.composeFile ?? '',
      ]);
      record.status = 'failed';
      record.failure = failure;
      record.services = record.services.map(service => ({ ...service, state: 'failed' }));
      this.logOperation(record, actor, 'start', false, `${failure.reason}: ${failure.message}`);
      await this.rollback(record);
      throw new EnvironmentError('start_failed', 'The sandbox environment could not be started', {
        runId: record.runId, service: failure.service, failureReason: failure.reason, detail: failure.message,
      });
    }
    record.status = 'running';
    record.failure = null;
    record.services = record.services.map(service => ({ ...service, state: 'running' }));
    this.logOperation(record, actor, 'start', true, 'started');
    return viewOf(record);
  }

  /** A start that failed leaves nothing behind: compose down runs for this project only, then the file is removed. */
  private async rollback(record: StoredEnvironment): Promise<void> {
    const composeFile = record.composeFile;
    if (composeFile === null) return;
    const result = await this.docker.run(this.composeArgs(record, 'down', '--volumes', '--remove-orphans'));
    if (result.code === 0) {
      await this.removeComposeFile(composeFile).catch(() => undefined);
      record.composeFile = null;
      this.logOperation(record, 'system', 'rollback', true, 'start failure rolled back');
    } else {
      this.logOperation(record, 'system', 'rollback', false, 'rollback failed');
    }
  }

  private async ensureDocker(): Promise<void> {
    const result = await this.docker.run(['info', '--format', '{{.ServerVersion}}'],
      { timeoutMs: Math.min(this.timeoutMs, 15_000) });
    if (result.code !== 0) {
      throw new EnvironmentError('docker_unavailable', 'Docker is not installed or its daemon is not reachable', {
        detail: sanitizeOutput(result.stderr, []) || 'docker info failed',
      });
    }
  }

  private async ensurePorts(services: readonly SandboxService[]): Promise<void> {
    for (const service of services) {
      if (!(await this.isPortFree(service.hostPort))) {
        throw new EnvironmentError('port_conflict', `Port ${service.hostPort} for ${service.name} is already in use`, {
          service: service.name, port: service.hostPort,
        });
      }
    }
  }

  /** Every compose resource of this project must carry the run label; anything else is a reason to refuse. */
  private async assertOnlyOwned(record: StoredEnvironment, actor: string): Promise<void> {
    const projectFilter = `label=${COMPOSE_PROJECT_LABEL}=${record.composeProject}`;
    const ownerFilter = `label=${OWNER_LABEL}=${record.runId}`;
    const groups: ReadonlyArray<{ kind: string; args: readonly string[] }> = [
      { kind: 'container', args: ['ps', '--all', '--quiet'] },
      { kind: 'network', args: ['network', 'ls', '--quiet'] },
      { kind: 'volume', args: ['volume', 'ls', '--quiet'] },
    ];
    for (const group of groups) {
      const project = await this.docker.run([...group.args, '--filter', projectFilter]);
      const owned = await this.docker.run([...group.args, '--filter', projectFilter, '--filter', ownerFilter]);
      if (project.code !== 0 || owned.code !== 0) {
        this.logOperation(record, actor, 'ownership_check', false, `could not inspect ${group.kind}s`);
        throw new EnvironmentError('destroy_failed', 'The environment Docker resources could not be inspected', {
          runId: record.runId,
        });
      }
      const ownedIds = idLines(owned.stdout);
      const foreign = idLines(project.stdout).filter(id => !ownedIds.includes(id));
      if (foreign.length > 0) {
        this.logOperation(record, actor, 'ownership_check', false, `refused foreign ${group.kind}`);
        throw new EnvironmentError('ownership_refused', 'Refusing to remove Docker resources this Workbench did not create', {
          runId: record.runId, kind: group.kind, count: foreign.length,
        });
      }
    }
  }

  private composeArgs(record: StoredEnvironment, ...command: string[]): string[] {
    if (record.composeFile === null) {
      throw new EnvironmentError('not_running', 'The environment has no compose project', { runId: record.runId });
    }
    return ['compose', '--project-name', record.composeProject, '--file', record.composeFile, ...command];
  }

  private selectServices(input: unknown): SandboxService[] {
    if (input === undefined) return [...this.services];
    if (!Array.isArray(input) || input.length === 0) {
      throw new EnvironmentError('invalid', 'services must be a non-empty array of sandbox service names');
    }
    const names: string[] = [];
    for (const value of input) {
      if (typeof value !== 'string' || !SERVICE_NAME.test(value) || names.includes(value)) {
        throw new EnvironmentError('invalid', 'services must contain distinct sandbox service names');
      }
      if (!this.services.some(service => service.name === value)) {
        throw new EnvironmentError('invalid', `Unknown sandbox service: ${value}`);
      }
      names.push(value);
    }
    return this.services.filter(service => names.includes(service.name));
  }

  private require(runId: string): StoredEnvironment {
    if (!UUID.test(runId)) throw new EnvironmentError('invalid', 'Invalid environment run ID');
    const record = this.records.get(runId);
    if (!record) throw new EnvironmentError('not_found', 'Environment not found');
    return record;
  }

  private logOperation(record: StoredEnvironment, actor: string, action: string, ok: boolean, detail: string): void {
    record.updatedAt = this.now();
    record.operations.push({ at: record.updatedAt, actor, action, ok, detail });
    if (record.operations.length > OPERATION_LIMIT) {
      record.operations.splice(0, record.operations.length - OPERATION_LIMIT);
    }
  }
}

/** The environment routes. Every identifier is checked here before the manager sees it. */
export function registerEnvironmentRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase, environments: EnvironmentManager,
): void {
  const projectPath = '/api/projects/:id/environments';
  const runPath = '/api/environments/:runId';

  app.post<{ Params: { id: string }; Body: unknown }>(projectPath, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid project ID' });
    const project = database().projects.find(request.params.id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    try {
      const started = await environments.start(project.id, project.slug, bodyOf(request.body));
      return reply.code(started.reused ? 200 : 201).send(started);
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { id: string } }>(projectPath, async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(400).send({ error: 'Invalid project ID' });
    if (!database().projects.find(request.params.id)) return reply.code(404).send({ error: 'Project not found' });
    return { environments: environments.list(request.params.id) };
  });

  app.get<{ Params: { runId: string } }>(runPath, async (request, reply) => {
    try { return environments.get(request.params.runId); }
    catch (error) { return failure(reply, error); }
  });

  app.post<{ Params: { runId: string }; Body: unknown }>(`${runPath}/stop`, async (request, reply) => {
    try { return await environments.stop(request.params.runId, bodyOf(request.body).actor); }
    catch (error) { return failure(reply, error); }
  });

  app.delete<{ Params: { runId: string }; Querystring: { actor?: string } }>(runPath, async (request, reply) => {
    try { return await environments.destroy(request.params.runId, (request.query as { actor?: string }).actor); }
    catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { runId: string } }>(`${runPath}/health`, async (request, reply) => {
    try { return await environments.health(request.params.runId); }
    catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { runId: string }; Querystring: { service?: string; tail?: string } }>(
    `${runPath}/logs`, async (request, reply) => {
      const query = request.query as { service?: string; tail?: string };
      try { return await environments.logs(request.params.runId, query.service, query.tail); }
      catch (error) { return failure(reply, error); }
    });
}

function failure(reply: FastifyReply, error: unknown) {
  if (!(error instanceof EnvironmentError)) throw error;
  const status: Record<EnvironmentFailure, number> = {
    invalid: 400,
    not_found: 404,
    docker_unavailable: 503,
    port_conflict: 409,
    not_running: 409,
    ownership_refused: 409,
    start_failed: 502,
    stop_failed: 502,
    destroy_failed: 502,
    logs_failed: 502,
  };
  return reply.code(status[error.failure]).send({ error: error.message, reason: error.failure, ...error.detail });
}

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function actorOf(input: unknown): string {
  if (input === undefined) return 'system';
  if (typeof input !== 'string' || !input.trim() || input.trim().length > 100) {
    throw new EnvironmentError('invalid', 'actor must be 1 to 100 characters');
  }
  return input.trim();
}

function viewOf(record: StoredEnvironment): EnvironmentView {
  return {
    runId: record.runId,
    projectId: record.projectId,
    projectSlug: record.projectSlug,
    codeVersion: record.codeVersion,
    templateVersion: record.templateVersion,
    composeProject: record.composeProject,
    status: record.status,
    services: record.services.map(service => ({
      name: service.name, hostPort: service.hostPort, containerPort: service.containerPort,
      healthPath: service.healthPath, state: service.state,
    })),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    failure: record.failure === null ? null : { ...record.failure },
    operations: record.operations.map(operation => ({ ...operation })),
  };
}

function healthOf(
  record: StoredEnvironment, checkedAt: string, status: EnvironmentHealth['status'],
): EnvironmentHealth {
  return {
    runId: record.runId,
    status,
    checkedAt,
    services: record.services.map(service => ({
      name: service.name, hostPort: service.hostPort, containerPort: service.containerPort,
      healthPath: service.healthPath, state: service.state, health: null,
    })),
  };
}

function parseComposePs(output: string): Array<Record<string, unknown>> {
  const text = output.trim();
  if (!text) return [];
  const rows: Array<Record<string, unknown>> = [];
  const pieces = text.startsWith('[') ? [text] : text.split('\n');
  for (const piece of pieces) {
    try {
      const parsed: unknown = JSON.parse(piece);
      if (Array.isArray(parsed)) {
        for (const row of parsed) if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row as Record<string, unknown>);
      } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push(parsed as Record<string, unknown>);
      }
    } catch { /* one unreadable line does not discard the others */ }
  }
  return rows;
}

function serviceRowOf(row: Record<string, unknown>): string {
  const service = typeof row.Service === 'string' ? row.Service.trim().toLowerCase() : '';
  if (service) return service;
  const name = typeof row.Name === 'string' ? row.Name.trim().toLowerCase() : '';
  return name.replace(/^.*-([a-z][a-z0-9-]*)-[0-9]+$/, '$1');
}

function stateOf(row: Record<string, unknown>): string {
  const state = typeof row.State === 'string' ? row.State.trim().toLowerCase() : '';
  if (state) return state;
  const status = typeof row.Status === 'string' ? row.Status.trim().toLowerCase() : '';
  return status || 'unknown';
}

function idLines(output: string): string[] {
  return output.split('\n').map(line => line.trim()).filter(Boolean);
}

function sanitizeOutput(text: string, redactions: readonly string[]): string {
  const value = sanitizeLog(text, redactions);
  const last = value.split('\n').map(part => part.trim()).filter(Boolean).at(-1) ?? '';
  return last.replace(/\s+/g, ' ').slice(0, 300);
}

/** Logs keep their line breaks; only terminal colors and the generated path prefix are removed. */
function sanitizeLog(text: string, redactions: readonly string[]): string {
  let value = text.replace(/\u001b\[[0-9;]*m/g, '');
  for (const path of redactions) {
    if (path) value = value.split(path).join('<path>');
  }
  return value;
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n... (truncated)` : text;
}

function classifyComposeFailure(
  stderr: string, serviceNames: readonly string[], redactions: readonly string[],
): { service: string; reason: string; message: string } {
  const text = stderr.toLowerCase();
  const service = serviceNames.find(name =>
    new RegExp(`(^|[^a-z0-9])${name}([^a-z0-9]|$)`).test(text)) ?? 'compose';
  let reason = 'compose_up_failed';
  if (/timed out|timeout/.test(text)) reason = 'compose_timeout';
  else if (/port is already allocated|address already in use/.test(text)) reason = 'port_conflict';
  else if (/failed to solve|build failed/.test(text)) reason = 'image_build_failed';
  else if (/no such file or directory|build context/.test(text)) reason = 'build_context_missing';
  const message = sanitizeOutput(stderr, redactions) || 'docker compose up failed';
  return { service, reason, message };
}

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', () => resolve(false));
    probe.listen({ host: '127.0.0.1', port }, () => {
      probe.close(() => resolve(true));
    });
  });
}

function runDocker(args: readonly string[], timeoutMs: number): Promise<DockerRunResult> {
  return new Promise((resolve) => {
    execFile('docker', [...args], {
      timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', windowsHide: true,
    }, (error, stdout, stderr) => {
      const failure = error as (Error & { code?: number | string; killed?: boolean }) | null;
      const code = failure ? (typeof failure.code === 'number' ? failure.code : 127) : 0;
      const message = failure?.killed
        ? 'docker command timed out'
        : failure && typeof failure.code === 'string'
          ? (failure.code === 'ENOENT' ? 'docker executable not found' : failure.message)
          : String(stderr ?? '');
      resolve({ code, stdout: String(stdout ?? ''), stderr: message });
    });
  });
}

async function writeTemporaryCompose(name: string, content: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'wb-env-'));
  const file = join(directory, `${name}.compose.yaml`);
  await writeFile(file, content, 'utf8');
  return file;
}

async function removeTemporaryCompose(file: string): Promise<void> {
  await rm(dirname(file), { recursive: true, force: true });
}
