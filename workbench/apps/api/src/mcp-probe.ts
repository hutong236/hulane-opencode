import type { FastifyInstance, FastifyReply } from 'fastify';
import type { WorkbenchDatabase } from '@hulane/workbench-database';
import { type McpProbe, type OpenCodeServers } from './opencode.js';

/**
 * WB-026 CP3 (REQ-35): the MCP liveness probe route — one GET per registered project, answering the
 * host-layer status of every configured MCP entry when the Workbench holds that project's OpenCode
 * server, and a fixed not-held state (200, never a 4xx) when it does not. The boundaries this module
 * keeps (the D2 ruling): the probe is a pure read through the adapter's `mcp.list` seam; it starts no
 * process, stops none, never executes anything an entry declares, and never starts an OpenCode server
 * to have something to ask. The answer carries status kinds only — no host error text, no credential
 * value, no local path — and it never presents the configuration-derived connection states of the CP1
 * scan as liveness. The configuration-derived state and the host-layer state are two different fields
 * of two different surfaces; this route is only the second one.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RegisteredProject {
  id: string;
}

/**
 * The registered-project precedent of the CP1 scan and the CP2 draft routes, reduced to the two states
 * the probe can hit: a malformed id is 400 and an unknown project is 404. The probe reads no file of the
 * repository, so there is no unavailable-repository state here.
 */
function registeredProject(reply: FastifyReply, database: () => WorkbenchDatabase, id: string): RegisteredProject | null {
  if (!UUID.test(id)) {
    reply.code(400).send({ error: 'Invalid project ID' });
    return null;
  }
  if (database().projects.find(id) === null) {
    reply.code(404).send({ error: 'Project not found' });
    return null;
  }
  return { id };
}

/** The fixed declarations every probe answer carries, so a client never has to guess the boundary. */
const DECLARATIONS = {
  mode: 'read_only',
  /** The host layer is asked only through the adapter's `mcp.list` seam (@opencode/client 2.2.7). */
  hostLayer: 'opencode_mcp_list',
  /** The configuration-derived connection state of the CP1 scan is a different surface, not this answer. */
  configDerivedState: 'separate_surface',
  processEffects: 'none',
  commandExecution: 'none',
  credentials: 'none',
  notice: '活性探测为只读查询：仅当工作台持有该项目的 OpenCode 服务时经宿主只读列表接口逐条目返回' +
    '宿主状态；未持有时如实返回未持有状态。探测不启动、不终止任何进程，不执行任何条目声明的命令，' +
    '响应不含凭据与本地路径；配置派生状态（CP1 扫描）与宿主活性状态分开呈现。',
};

export interface McpProbeAnswer {
  probe: McpProbe & { declarations: typeof DECLARATIONS };
}

/**
 * Register the probe route beside the CP1 artifacts and the CP2 draft routes, in the same
 * `/configuration` namespace and with the same registered-project refusals. GET only: there is no
 * write here for any method to guard, and the origin guard's own semantics cover the route (reads are
 * Origin-exempt; the hook runs before this handler either way).
 */
export function registerMcpProbeRoutes(
  app: FastifyInstance, database: () => WorkbenchDatabase, servers: () => OpenCodeServers,
): void {
  app.get<{ Params: { id: string } }>('/api/projects/:id/configuration/mcp-probe', async (request, reply) => {
    const project = registeredProject(reply, database, request.params.id);
    if (project === null) return reply;
    const probe = await servers().mcpProbe(project.id);
    return { probe: { ...probe, declarations: DECLARATIONS } };
  });
}
