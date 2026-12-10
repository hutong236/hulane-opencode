import {
  OpenCodeError, OpenCodeHttpAdapter,
} from '@hulane/workbench-opencode-adapter';
import type { WorkbenchDatabase } from '@hulane/workbench-database';
import type { AdvanceDelegate } from './workflow-advance.js';

/**
 * The mcp step's read-only validation executor of REQ-37 (D2=c): a workflow's mcp step names an MCP server;
 * executing it means reading the host OpenCode server's own MCP status list — the adapter's existing read-only
 * seam (`listMcpServers`, the same GET the WB-026 CP3 probe uses) — and settling on the status evidence
 * alone. The boundaries this module keeps (the D2 ruling, mirrored from `apps/api/src/mcp-probe.ts`):
 * it starts no process, stops none, never executes anything an entry declares, never calls a business tool,
 * and never starts an OpenCode server to have something to ask — a host the Workbench does not hold (or one
 * this process cannot ask) fails the step closed with a reason a person can act on. The target's own name is
 * checked against the protected `hulane-control` entry first: a publish-time refusal (workflow-publish) is
 * doubled by an execution-time one, so the protected entry stays unreachable through a workflow even if a
 * stale definition ever got past an older validator.
 *
 * The host list is read through an injected probe; the default probe reads it from the project's recorded
 * attached server (the only shape whose address the database keeps — a managed server's password lives only
 * in the process that started it and is never askable from here). Every failure is honest: no status is ever
 * invented, and the answer carries status kinds only — no host error text, no credential, no local path.
 */

/** The protected entry no workflow may reach (config-scan's PROTECTED_MCP; kept verbatim, not imported). */
const PROTECTED_MCP = 'hulane-control';

/** How long one host list read may take — the step must not hang the advance on a dead address. */
const HOST_QUERY_TIMEOUT_MS = 10_000;

/** The host's own per-entry status kinds, without any error text, credential or local path. */
export interface McpHostStatusList {
  readonly held: true;
  readonly servers: ReadonlyArray<{ name: string; status: string }>;
}

/** The host is not askable from this process: the honest reason rides along, nothing is dressed up. */
export interface McpHostNotHeld {
  readonly held: false;
  readonly reason: string;
}

export type McpHostAnswer = McpHostStatusList | McpHostNotHeld;

/**
 * Reads the host's MCP status list for one project. Injected by tests; the default reads the recorded
 * attached server through the adapter's read-only seam. It never starts anything.
 */
export type McpHostProbe = (projectId: string) => Promise<McpHostAnswer>;

export interface McpValidateOptions {
  /** The host probe. Left out, the default attached-server probe below is used. */
  probe?: McpHostProbe;
}

export interface McpValidateResult {
  outcome: 'succeeded' | 'failed';
  output?: Record<string, unknown>;
  error?: string;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The default probe: the project's recorded server is askable only when it is an attached one that is up —
 * its address is the one shape the database keeps. A managed server (whose password only its starter knows)
 * or any down/unknown state is answered as not held, with the reason a person can act on. A failed read is
 * not dressed up as a status either. Nothing here starts or stops a process.
 */
export function defaultMcpHostProbe(database: WorkbenchDatabase): McpHostProbe {
  return async (projectId: string): Promise<McpHostAnswer> => {
    const record = database.opencodeServers.forProject(projectId);
    if (record === null) {
      return { held: false, reason: '工作台未持有该项目的 OpenCode 服务（无服务记录）' };
    }
    if (record.kind === 'managed') {
      return {
        held: false,
        reason: '项目的 OpenCode 服务为受管自持实例，执行进程无法询问其宿主状态（密码只在启动进程内）',
      };
    }
    if (record.state !== 'running' || record.base_url === null) {
      return {
        held: false,
        reason: `工作台未持有该项目可询问的 OpenCode 服务（服务状态 ${record.state}）`,
      };
    }
    try {
      // A read-only attach: one GET on the recorded address, bounded, password-less. The adapter refuses a
      // directory it cannot prove, and every failure below lands as not-held, never as a status.
      const adapter = new OpenCodeHttpAdapter({
        baseUrl: record.base_url, directory: record.directory, timeoutMs: HOST_QUERY_TIMEOUT_MS,
      });
      const servers = await adapter.listMcpServers();
      return {
        held: true,
        servers: servers.map(server => ({ name: server.name, status: server.status.status })),
      };
    } catch (error) {
      const reason = error instanceof OpenCodeError && error.kind === 'unauthorized'
        ? '项目的 OpenCode 服务需要授权才能询问宿主状态，执行进程无法询问'
        : '项目的 OpenCode 服务无法询问宿主状态';
      return { held: false, reason: `${reason}（${messageOf(error).slice(0, 200)}）` };
    }
  };
}

/**
 * The mcp step's executor (D2=c), wired as an injected `AdvanceDelegate` beside the worktree one. The target
 * server must be in the host's list with exactly the `connected` status to settle succeeded — on that status
 * evidence, and nothing else. A protected entry, a name the host does not list, and every other status
 * (`disabled`, `failed`, `needs_auth`, `pending`) fail the step closed with a human-readable sentence. The
 * settlement output carries the status kinds only: the entry's name, its status, and when it was read —
 * never the host's error text, a credential or a local path.
 */
export function createMcpValidateDelegate(
  database: WorkbenchDatabase, options: McpValidateOptions = {},
): AdvanceDelegate {
  const probe = options.probe ?? defaultMcpHostProbe(database);
  return async (step, context): Promise<McpValidateResult> => {
    const server = step.payload.server;
    if (typeof server !== 'string' || server.trim() === '') {
      // Unreachable past the schema validation; a frozen legacy row is failed honestly, not guessed.
      return { outcome: 'failed', error: `步骤 ${step.key} 的载荷缺少目标 server，无法校验` };
    }
    if (server === PROTECTED_MCP) {
      return {
        outcome: 'failed',
        error: `步骤 ${step.key} 的目标 "${server}" 是受保护的 hulane-control 条目，不得经工作流触达，mcp 步骤失败关闭`,
      };
    }
    const projectId = projectOfRun(database, context.runId);
    if (projectId === null) {
      return { outcome: 'failed', error: `步骤 ${step.key} 所在运行 ${context.runId} 没有可寻址的项目` };
    }
    let answer: McpHostAnswer;
    try {
      answer = await probe(projectId);
    } catch (error) {
      return {
        outcome: 'failed',
        error: `步骤 ${step.key} 的宿主状态探测失败关闭：${messageOf(error).slice(0, 500)}`,
      };
    }
    if (!answer.held) {
      return { outcome: 'failed', error: `步骤 ${step.key}（${server}）：${answer.reason}，mcp 步骤失败关闭` };
    }
    const entry = answer.servers.find(candidate => candidate.name === server);
    if (entry === undefined) {
      return {
        outcome: 'failed',
        error: `步骤 ${step.key}：宿主 MCP 列表未持有 "${server}"，mcp 步骤失败关闭（宿主列表 ${answer.servers.length} 条）`,
      };
    }
    if (entry.status !== 'connected') {
      return {
        outcome: 'failed',
        error: `步骤 ${step.key}：宿主报告 "${server}" 状态为 ${entry.status}（非 connected），mcp 步骤失败关闭`,
      };
    }
    return {
      outcome: 'succeeded',
      output: { server, status: entry.status, checked_at: new Date().toISOString() },
    };
  };
}

/** The project a run executes for — the same join the advance's repo-root lookup walks. */
function projectOfRun(database: WorkbenchDatabase, runId: string): string | null {
  const row = database.connection.prepare(`
    SELECT w.project_id AS project_id FROM workflow_runs r JOIN work_items w ON w.id = r.work_item_id
    WHERE r.id = ?
  `).get(runId) as { project_id: string } | undefined;
  return row?.project_id ?? null;
}
