import Fastify from 'fastify';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { readRepositoryMetadata } from './repository-metadata.js';
import { RepositoryRootError, validateRepositoryRoot } from './repository-root.js';
import { readRepositoryStatus } from './repository-status.js';
import { OpenCodeServers, registerOpenCodeRoutes, type OpenCodeOptions } from './opencode.js';
import { registerImpactRoutes } from './impact.js';
import { HulaneSyncService, registerWorkItemRoutes, type HulaneOptions } from './hulane.js';
import { registerHulaneRoutes, type HulaneOptions as HulaneDiagnosticOptions } from './hulane-diagnostics.js';
import { ApprovalCenterService, registerApprovalRoutes } from './approvals.js';
import { registerJobRoutes } from './jobs.js';
import { registerExecutionEventRoutes } from './execution-events.js';
import { registerSubtaskRoutes } from './subtasks.js';
import { registerProjectSignalRoutes } from './project-signals.js';
import { registerRequirementRoutes } from './requirements.js';
import { registerWorkItemDagRoutes } from './work-item-dag.js';
import { registerWorkspaceRoutes } from './workspaces.js';
import { registerSchedulerRoutes } from './scheduler.js';
import { registerRecoveryRoutes } from './recovery.js';
import { EvidenceService, registerEvidenceRoutes, type EvidenceOptions } from './evidence.js';
import { AcceptanceService, registerAcceptanceRoutes, type AcceptanceOptions } from './acceptance.js';
import { EnvironmentManager, registerEnvironmentRoutes, type EnvironmentOptions } from './environments.js';
import { registerModelCatalogRoutes, type ModelCatalogOptions } from './model-catalog.js';
import { registerConfigScanRoutes, type ConfigScanOptions } from './config-scan.js';
import { registerConfigDraftRoutes, registerWorkflowRosterRoutes } from './config-draft.js';
import { registerMcpProbeRoutes } from './mcp-probe.js';
import { registerWorkflowDesignerRoutes } from './workflow-designer.js';
import { registerTestRunRoutes, type IntegrationTestOptions } from './test-runs.js';
import { registerOriginGuard, type OriginGuardOptions } from './origin-guard.js';

/** The reason names a kind of problem and is safe to show. The path itself is never echoed. */
const reasonOf = (error: unknown) => error instanceof RepositoryRootError ? error.reason : 'not_git_root';

/** Build an application without opening a socket, so tests can use inject(). */
export function buildApp(options: {
  database?: WorkbenchDatabase; opencode?: OpenCodeOptions;
  hulane?: HulaneOptions & HulaneDiagnosticOptions;
  modelCatalog?: ModelCatalogOptions;
  configScan?: ConfigScanOptions;
  environments?: EnvironmentOptions;
  evidence?: EvidenceOptions;
  acceptance?: AcceptanceOptions;
  integrationTests?: IntegrationTestOptions;
  originGuard?: OriginGuardOptions;
} = {}) {
  // A session's event stream is a connection the application's own lifecycle does not track, so ending the
  // application closes the connections itself instead of waiting for a reader that may never hang up.
  const app = Fastify({ logger: true, forceCloseConnections: true });
  // The loopback origin/host guard of REQ-32: first hook in, before body parsing and every handler,
  // so its 403s have zero side effects. Requests without an Origin header pass unchanged — the
  // contract every inject() test and non-browser client relies on.
  registerOriginGuard(app, options.originGuard);
  let ownedDatabase: WorkbenchDatabase | undefined;
  const database = () => options.database ?? (ownedDatabase ??= new WorkbenchDatabase());
  // In one hook, in this order: the servers are ended while their records can still be written.
  const opencode = new OpenCodeServers(database, options.opencode, options.opencode?.mayAsk);
  app.decorate('opencode', opencode);
  const hulane = new HulaneSyncService(database, options.hulane);
  // The approval center's controlled channel (REQ-7): the only writer the approvals table has. It shares the
  // hulane options — the same per-project MCP command the sync service builds its clients from.
  const approvals = new ApprovalCenterService(database, options.hulane);
  // The read-only evidence aggregation of WB-020: its own client pool, on the same MCP command seam. It
  // writes nothing anywhere — no commit, no merge, no push, no check, no audit row (the D2 ruling).
  const evidence = new EvidenceService(database, {
    ...(options.evidence?.command === undefined
      ? (options.hulane?.command === undefined ? {} : { command: options.hulane.command })
      : { command: options.evidence.command }),
    ...(options.evidence?.startTimeoutMs === undefined ? {} : { startTimeoutMs: options.evidence.startTimeoutMs }),
    ...(options.evidence?.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.evidence.callTimeoutMs }),
  });
  app.addHook('onClose', async () => {
    await evidence.close();
    await approvals.close();
    await hulane.close();
    await opencode.close();
    ownedDatabase?.close();
  });
  app.post<{ Body: { path?: string; slug?: string; name?: string } }>('/api/projects', async (request, reply) => {
    const body = request.body;
    if (typeof body?.path !== 'string' || typeof body.slug !== 'string' ||
        !/^[a-z0-9][a-z0-9-]{1,63}$/.test(body.slug) ||
        typeof body.name !== 'string' || !body.name.trim()) {
      return reply.code(400).send({ error: 'Invalid project registration' });
    }
    let repoRoot: string;
    try { repoRoot = await validateRepositoryRoot(body.path); }
    catch (error) { return reply.code(400).send({ error: 'Invalid Git repository root', reason: reasonOf(error) }); }
    try {
      const projects = database().projects;
      if (projects.findByRoot(repoRoot)) return reply.code(409).send({ error: 'Repository already registered' });
      // Read from Git once, at registration: where new work starts and which origin the repository tracks.
      const metadata = await readRepositoryMetadata(repoRoot).catch(() => null);
      if (!metadata) return reply.code(400).send({ error: 'Repository metadata is unreadable' });
      return reply.code(201).send(projects.create({
        slug: body.slug, name: body.name, repoRoot,
        defaultBranch: metadata.defaultBranch, remoteUrl: metadata.remoteUrl,
      }));
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        return reply.code(409).send({ error: 'Project already registered' });
      }
      throw error;
    }
  });
  // Read persisted metadata only: listing must not execute Git or inspect user files.
  app.get('/api/projects', async () => ({ projects: database().projects.list() }));
  // Return only persisted registration metadata; never touch or delete the repository.
  app.get<{ Params: { id: string } }>('/api/projects/:id', async (request, reply) => {
    const id = request.params.id;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return reply.code(400).send({ error: 'Invalid project ID' });
    }
    const project = database().projects.find(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    return project;
  });
  // Rename the catalog entry only. The revision must be the one the caller saw, so two editors cannot overwrite each other.
  app.patch<{ Params: { id: string }; Body: { name?: unknown; revision?: unknown } }>('/api/projects/:id', async (request, reply) => {
    const id = request.params.id;
    const body = request.body;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return reply.code(400).send({ error: 'Invalid project ID' });
    }
    if (!body || typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120 ||
        !Number.isSafeInteger(body.revision) || (body.revision as number) < 0) {
      return reply.code(400).send({ error: 'Invalid project update' });
    }
    const projects = database().projects;
    if (!projects.find(id)) return reply.code(404).send({ error: 'Project not found' });
    // A stale revision means the project was renamed since the caller loaded it: never overwrite that change.
    if (!projects.updateName(id, body.revision as number, body.name)) {
      return reply.code(409).send({ error: 'Project changed since it was loaded' });
    }
    return projects.find(id);
  });
  // Resolve status only from a persisted project ID; clients cannot substitute an arbitrary path.
  app.get<{ Params: { id: string } }>('/api/projects/:id/status', async (request, reply) => {
    const id = request.params.id;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return reply.code(400).send({ error: 'Invalid project ID' });
    }
    const project = database().projects.find(id);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    try {
      return await readRepositoryStatus(project.repo_root);
    } catch {
      // The repository may have been moved or deleted since registration.
      return reply.code(409).send({ error: 'Registered Git repository is unavailable' });
    }
  });
  // Unregister only the SQLite record; never remove or modify the local Git repository.
  app.delete<{ Params: { id: string } }>('/api/projects/:id', async (request, reply) => {
    const id = request.params.id;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return reply.code(400).send({ error: 'Invalid project ID' });
    }
    // An OpenCode server the Workbench started for the project is ended first. The record of it goes with the project.
    await opencode.forget(id);
    if (!database().projects.delete(id)) return reply.code(404).send({ error: 'Project not found' });
    return reply.code(204).send();
  });
  app.get('/api/health', async () => ({ status: 'ok', service: 'hulane-workbench-api' }));
  app.post<{ Body: { path?: string } }>('/api/projects/validate', async (request, reply) => {
    if (typeof request.body?.path !== 'string') {
      return reply.code(400).send({ error: 'Repository path must be a string' });
    }
    try {
      const repoRoot = await validateRepositoryRoot(request.body.path);
      return { repoRoot };
    } catch (error) {
      return reply.code(400).send({ error: 'Invalid Git repository root', reason: reasonOf(error) });
    }
  });
  // Status is read-only and always revalidates the supplied canonical Git root.
  app.post<{ Body: { path?: string } }>('/api/projects/status', async (request, reply) => {
    if (typeof request.body?.path !== 'string') {
      return reply.code(400).send({ error: 'Repository path must be a string' });
    }
    try {
      return await readRepositoryStatus(request.body.path);
    } catch {
      // Never expose Git stderr or local filesystem paths in an HTTP response.
      return reply.code(400).send({ error: 'Invalid Git repository root or unreadable status' });
    }
  });
  registerRequirementRoutes(app, database);
  // The controlled compose environments of WB-022, scoped to a registered project and one commit SHA.
  registerEnvironmentRoutes(app, database, new EnvironmentManager(options.environments));
  registerProjectSignalRoutes(app, database);
  registerImpactRoutes(app, database, () => opencode);
  registerSubtaskRoutes(app, database);
  // The cross-project task DAG of WB-016, after the groups that create the work items its edges join.
  registerWorkItemDagRoutes(app, database);
  // The workspace status surface of WB-017, after the DAG that shares its work items.
  registerWorkspaceRoutes(app, database);
  // The cross-project scheduler of WB-018, after the DAG whose edges its dispatches consume.
  registerSchedulerRoutes(app, database);
  // The crash-recovery surface of WB-019, after the scheduler whose tasks its findings may name.
  registerRecoveryRoutes(app, database);
  // The read-only code evidence of WB-020, after the workspaces whose rows it reads and the runs it links to.
  registerEvidenceRoutes(app, database, evidence);
  // The requirement-level acceptance domain of WB-024: it reuses the evidence service's own read-only client
  // pool (one close lifecycle), collects outside every transaction and re-verifies the hard invariants
  // inside the decision's own one — its writes stop at its three acceptance tables.
  registerAcceptanceRoutes(app, database,
    new AcceptanceService(database, evidence, options.acceptance));
  // The cross-service integration test runner of WB-023: its runs start, list and report here.
  registerTestRunRoutes(app, database, options.integrationTests);
  registerWorkItemRoutes(app, database, hulane);
  registerHulaneRoutes(app, database, options.hulane);
  // WB-025: read-only model/provider/agent discovery and selection preview. Nothing here writes configuration.
  registerModelCatalogRoutes(app, database, options.modelCatalog);
  // WB-026 CP1: read-only configuration discovery (artifacts, MCP entries, protected policies). It writes
  // nothing, starts no server, and takes no path from any request.
  registerConfigScanRoutes(app, database, options.configScan);
  // WB-026 CP2: the configuration draft/diff/controlled-save/backup-restore surface. It is the only
  // writer for a registered project's opencode.json: every write passes format validation, the
  // baseline conflict check and the protected-key refusal matrix, and backs the file up first. The
  // draft store is in-process and takes no path from any request.
  registerConfigDraftRoutes(app, database);
  // REQ-43: the workflow execution roster rides the same controlled configuration chain — the guard
  // chain, the refuseAudited audit shape and the backup layout — for the roster file beside opencode.json.
  registerWorkflowRosterRoutes(app, database);
  // WB-026 CP3: the MCP liveness probe. A pure GET against a server this process already holds; it
  // starts nothing, executes nothing, and answers a fixed not-held state when nothing is held.
  registerMcpProbeRoutes(app, database, () => opencode);
  // REQ-31 WB-027 CP1: the workflow designer's draft/publish surface. It shares the config-scan options —
  // the publish-time environment facts come from the same read-only discovery — and its only door to a
  // runnable definition is the repository's own publish transaction.
  registerWorkflowDesignerRoutes(app, database, options.configScan);
  // The approval center after the workflow group it decides on; the job routes' gate decision delegates here.
  registerApprovalRoutes(app, database, approvals);
  registerJobRoutes(app, database, approvals);
  registerOpenCodeRoutes(app, () => opencode);
  // The execution event streams of WB-014, after every group that appends to or owns the underlying entities.
  registerExecutionEventRoutes(app, database);
  return app;
}
