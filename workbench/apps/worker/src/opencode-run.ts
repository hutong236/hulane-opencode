import {
  ExecutionEventRepository, JobConflictError, WorkbenchDatabase, profileIsReadOnly, readRoster, rosterProfileOf,
  type AgentRosterProfile, type JobRecord, type WorkspaceRecord,
} from '@hulane/workbench-database';
import {
  READONLY_AGENT_ID, OpenCodeError, readOnlyProblems, rosterProblems, startManagedOpenCode,
  type OpenCodeMessage, type OpenCodeMessagePart, type RunningOpenCodeServer,
} from '@hulane/workbench-opencode-adapter';
import { WorkspaceManager, type WorkspaceCheckProblem } from './workspace-manager.js';
import type { JobHandler } from './runtime.js';

/** How long a prompt may take to be answered when the job says nothing. A workflow step's default scale. */
const DEFAULT_TIMEOUT_MS = 120_000;
/** How often the answer is polled for, like the API's own AI recommendation run. */
const DEFAULT_POLL_INTERVAL_MS = 500;

export interface OpenCodeRunOptions {
  /**
   * The program that starts the server. Left out, the adapter starts `WORKBENCH_OPENCODE_BIN`, or `opencode`
   * when the environment names none — the binary comes from the Worker's own environment, never from a job.
   */
  command?: readonly string[];
  /** How long a start may take. 30 s, or `WORKBENCH_OPENCODE_START_TIMEOUT_MS` on a slow or loaded machine. */
  startTimeoutMs?: number;
  /** How often the answer of a sent prompt is polled for. 500 ms. */
  pollIntervalMs?: number;
  /**
   * The execution event store the attempt narrates into (WB-014). Left out, the database's own store is used —
   * the same table the page's event streams read.
   */
  events?: ExecutionEventRepository;
}

interface RunPayload {
  instruction: string;
  title?: string;
  timeoutMs: number;
  /** Optional WB-017 binding: the `work_item_workspaces` row id the attempt must execute in. */
  workspaceId?: string;
  /**
   * Optional REQ-43 named route: the roster-registered agent this attempt runs as, proved against its
   * roster profile before any prompt. Absent, the attempt keeps the proven read-only executor.
   */
  agent?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The three binding refusals the acceptance names, each its own human-readable sentence. */
const REJECTION_REASON: Record<WorkspaceCheckProblem, string> = {
  symlink_escape: '工作区 realpath 越出项目仓库根（符号链接逃逸）',
  repo_root: '工作区解析为项目仓库根目录，绑定会话拒绝从仓库根启动',
  branch_mismatch: '工作区分支与映射行不一致',
  toplevel_mismatch: 'worktree toplevel 与映射行路径不一致',
  workspace_locked: '工作区存在未完成的 Git 操作标记或锁',
  not_prepared: '工作区尚未完成准备',
};

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The answer of an assistant row: its text, or its text parts joined. */
const textOf = (row: OpenCodeMessage): string =>
  row.text || row.parts.filter(part => part.type === 'text').map(part => part.text).join('\n');

/**
 * Reads and checks the job's payload, or says why it is refused. `instruction` is 1–20 000 characters of text;
 * `title` is optional text of at most 500; `timeoutMs` is an optional whole number of milliseconds between one
 * second and half an hour — the workflow schema's step-timeout bounds; `agent` is optional text of 1–100
 * characters — the roster-registered name the attempt must prove (REQ-43).
 */
function readPayload(job: JobRecord): RunPayload | string {
  const instruction = job.payload.instruction;
  if (typeof instruction !== 'string' || instruction.length < 1 || instruction.length > 20_000 ||
      !instruction.trim()) {
    return 'opencode.run: instruction 必须是 1–20000 字符的非空文本';
  }
  const title = job.payload.title;
  if (title !== undefined && (typeof title !== 'string' || title.length > 500)) {
    return 'opencode.run: title 至多是 500 字符的文本';
  }
  const timeoutMs = job.payload.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : job.payload.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1_000 || timeoutMs > 1_800_000) {
    return 'opencode.run: timeoutMs 是 1000–1800000 之间的整数毫秒';
  }
  const workspaceId = job.payload.workspaceId;
  if (workspaceId !== undefined && (typeof workspaceId !== 'string' || !UUID.test(workspaceId))) {
    return 'opencode.run: workspaceId 是工作区映射行的 UUID';
  }
  const agent = job.payload.agent;
  if (agent !== undefined && (typeof agent !== 'string' || agent.trim() === '' || agent.length > 100)) {
    return 'opencode.run: agent 是 1–100 字符的非空文本（工作流执行名册内的具名 agent）';
  }
  return { instruction, ...(title === undefined ? {} : { title }), timeoutMs,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(agent === undefined ? {} : { agent }) };
}

/**
 * The `opencode.run` handler of WB-012 CP3a: a real execution job that an independent Worker runs against a real
 * OpenCode server. Every attempt starts its own managed server in the project's registered root (the binary comes
 * from the Worker's environment), proves the server's read-only agent, opens a session switched to that agent —
 * a session that is not demonstrably read-only is given no prompt at all — sends the instruction, and polls for
 * the answer until the run ends, the job's time runs out, or the worker loses the job. The attempt ends with the
 * session aborted and the server stopped: nothing it started is left behind, and the server's password exists
 * only in this process's memory — never in a result, an error, the payload or the database. Every attempt
 * re-verifies the world before it acts: the project, the server another process may hold, and the agent.
 */
export function createOpenCodeRunHandler(
  database: WorkbenchDatabase,
  options: OpenCodeRunOptions = {},
): JobHandler {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const startTimeoutMs = options.startTimeoutMs ?? startTimeoutFromEnvironment();
  const events = options.events ?? database.executionEvents;
  return async (job, signal): Promise<
    { outcome: 'succeeded'; result: Record<string, unknown> } |
    { outcome: 'failed'; error: string; retry?: boolean }
  > => {
    const started = Date.now();
    // The password of the server this attempt starts lands here the moment the server is up, and every event
    // append below hands it to the redaction layer: a secret that rode into a payload — a tool input, an
    // output, any free text — is stored as `[password]`, not as the credential itself.
    const knownSecrets: string[] = [];
    // The attempt narrates itself into its job's execution stream (WB-014). A failure to record an event is
    // never a failure of the attempt: it goes to standard error and the work goes on.
    const emit = (type: string, payload: Record<string, unknown>): void => {
      try {
        events.appendJobEvent({
          jobId: job.id, projectId: job.project_id, source: 'opencode', type, payload, knownSecrets,
        });
      } catch (error) {
        process.stderr.write(`opencode.run: 事件 ${type} 未记录（作业照常继续）：${messageOf(error)}\n`);
      }
    };
    const payload = readPayload(job);
    if (typeof payload === 'string') return { outcome: 'failed', error: payload, retry: false };

    const project = database.projects.find(job.project_id);
    if (project === null) {
      return { outcome: 'failed', error: `opencode.run: 项目 ${job.project_id} 不存在，无法执行`, retry: false };
    }
    // The named route's roster facts (REQ-43), read fresh from the registered root on every attempt: a
    // roster row removed, a file broken or a name unregistered since the delegation refuses the attempt
    // here — before any server is started, no prompt, no dispatch residue. A non-readonly profile (or one
    // the entry declares worktree-bound) must carry a workspace binding; without one the job is refused
    // before the world is touched, the dispatch-side half of the radius bound (R4).
    let rosterProfile: AgentRosterProfile | null = null;
    if (payload.agent !== undefined) {
      const roster = readRoster(project.repo_root);
      rosterProfile = roster === null ? null : rosterProfileOf(roster, payload.agent);
      if (rosterProfile === null) {
        return {
          outcome: 'failed',
          error: `opencode.run: 作业具名 agent "${payload.agent}" 不在工作流执行名册内（名册缺失、不可读或条目不存在），拒绝执行`,
          retry: false,
        };
      }
      if ((rosterProfile.worktreeRequired || !profileIsReadOnly(rosterProfile)) && payload.workspaceId === undefined) {
        return {
          outcome: 'failed',
          error: `opencode.run: 作业具名 agent "${payload.agent}" 的名册 profile 要求绑定已核验工作区，而载荷未携带 workspaceId，拒绝派发`,
          retry: false,
        };
      }
    }
    // A server the page or another Worker still holds is not this attempt's to use: it is refused outright,
    // since the record is re-read on every attempt anyway.
    const record = database.opencodeServers.forProject(job.project_id);
    if (record?.state === 'running' && record.owner_pid !== null &&
        record.owner_pid !== process.pid && alive(record.owner_pid)) {
      return {
        outcome: 'failed',
        error: `opencode.run: 项目的 OpenCode 服务正由另一进程（pid ${record.owner_pid}）持有，作业不抢占`,
        retry: false,
      };
    }

    // The optional workspace binding (WB-017) is re-verified before anything is started: the mapping row must
    // belong to this project and be bindable, and reality must match it — canonical realpath inside the
    // repository root, never the root itself, toplevel and branch as mapped. Any miss refuses the attempt
    // with its own human-readable sentence and an execution event, and no prompt is ever sent.
    let workspace: WorkspaceRecord | null = null;
    let directory = project.repo_root;
    if (payload.workspaceId !== undefined) {
      const row = database.workspaces.find(payload.workspaceId);
      const refuse = (error: string, detail: Record<string, unknown> = {}): {
        outcome: 'failed'; error: string; retry: boolean;
      } => {
        emit('workspace_rejected', { workspace_id: payload.workspaceId, ...detail });
        return { outcome: 'failed', error, retry: false };
      };
      if (row === null || row.project_id !== job.project_id) {
        return refuse(`opencode.run: 工作区绑定无效：映射行 ${payload.workspaceId} 不存在或不属于本项目`,
          { reason: 'workspace_not_found' });
      }
      if (row.state === 'preparing') {
        return refuse(`opencode.run: 工作区 ${row.id} 仍在准备中，不能绑定执行`, { reason: 'preparing' });
      }
      if (row.state === 'removed') {
        return refuse(`opencode.run: 工作区 ${row.id} 已移除，不能绑定执行`, { reason: 'removed' });
      }
      if (row.state === 'needs_attention') {
        return refuse(`opencode.run: 工作区 ${row.id} 处于 needs_attention，先解决检查问题再绑定`,
          { reason: 'needs_attention' });
      }
      const check = new WorkspaceManager(database).check(row.id, 'opencode-run');
      if (!check.ok || check.canonicalWorktreePath === null) {
        const primary = check.classes.find(problemClass => problemClass in REJECTION_REASON);
        const reason = primary === undefined
          ? `工作区检查未通过：${check.problems.join('；')}`
          : REJECTION_REASON[primary];
        return refuse(`opencode.run: ${reason}，绑定被拒绝（${check.problems.join('；')}）`,
          { classes: check.classes, problems: check.problems });
      }
      workspace = check.row;
      directory = check.canonicalWorktreePath;
      emit('workspace_verified', {
        workspace_id: workspace.id, worktree_path: workspace.worktree_path, branch: workspace.branch,
        reason: '工作区绑定核验通过：canonical、非仓库根、分支与映射一致',
      });
    }

    let server: RunningOpenCodeServer;
    const startBegan = Date.now();
    try {
      server = await startManagedOpenCode({
        directory,
        ...(options.command === undefined ? {} : { command: options.command }),
        startTimeoutMs,
      });
    } catch (error) {
      // The adapter ends whatever half-started; what the server printed is its own log, and stays out of here.
      return { outcome: 'failed', error: `opencode.run: OpenCode 服务无法启动：${messageOf(error)}`, retry: true };
    }
    // From here on, every narrated event knows the server's password, so the redaction can catch it verbatim.
    knownSecrets.push(server.secret);
    emit('server_started', {
      project_id: project.id, project_slug: project.slug, attempt: job.attempt_count,
      duration_ms: Date.now() - startBegan, reason: 'OpenCode 服务已就绪（本次尝试自持，用毕即停）',
    });

    let sessionId: string | undefined;
    try {
      // The server proved its read-only agent when it started; it is read once more right before any use, since
      // a server that cannot prove it now gets no session and no task. The named route proves the roster agent
      // the same way, against its roster profile (REQ-43): effective permissions ⊆ declared tool face, the
      // catch-all deny and the secret-file rules as unrelenting as the read-only proof's. A proof that fails
      // sends no prompt at all — the attempt fails closed with its own human-readable reason.
      const named = payload.agent;
      const agentId = named ?? READONLY_AGENT_ID;
      let problems: string[];
      try {
        const agent = await server.adapter.getAgent(agentId);
        problems = agent === null
          ? [`there is no agent named "${agentId}"`]
          : named === undefined ? readOnlyProblems(agent) : rosterProblems(agent, rosterProfile!);
      } catch (error) {
        problems = [messageOf(error)];
      }
      if (problems.length > 0) {
        return {
          outcome: 'failed',
          error: named === undefined
            ? `opencode.run: 服务的 "${READONLY_AGENT_ID}" Agent 未被证明只读（${problems.join('; ')}），不给它任何任务`
            : `opencode.run: 服务的 "${named}" Agent 未通过名册证明（${problems.join('; ')}），不给它任何任务`,
          retry: false,
        };
      }
      emit('agent_verified', named === undefined ? {
        project_id: project.id, agent: READONLY_AGENT_ID, attempt: job.attempt_count,
        reason: '只读 Agent 已核验，可接受任务',
      } : {
        project_id: project.id, agent: named, attempt: job.attempt_count,
        profile: { allowedTools: [...rosterProfile!.allowedTools], worktreeRequired: rosterProfile!.worktreeRequired },
        proof: 'roster',
        reason: '名册 Agent 已核验：有效权限 ⊆ 名册 profile，可接受任务',
      });

      const session = await server.adapter.createSession({ title: payload.title ?? `opencode.run ${job.id.slice(0, 8)}` });
      sessionId = session.id;
      // The switch is read back by the adapter itself: a session that does not demonstrably run the proven
      // agent is refused here, before anything can be asked of it.
      const switched = await server.adapter.setSessionAgent(session.id, agentId);
      database.opencodeSessions.see(project.id, [switched]);
      const owner = job.lease_owner;
      if (owner === null) {
        return { outcome: 'failed', error: 'opencode.run: 作业没有租约，无法记录会话', retry: true };
      }
      try {
        database.jobs.markSession(job.id, session.id, owner);
      } catch (error) {
        if (error instanceof JobConflictError) {
          // The lease is gone: this attempt stops before any prompt, and the next one verifies everything again.
          return { outcome: 'failed', error: 'opencode.run: 作业租约已失，本次尝试放弃，未发送提示词', retry: true };
        }
        throw error;
      }
      // The bound workspace records the session too: the row moves to in_use and the mapping and the job now
      // name the same session (the adapter proved the session lives in the worktree directory at creation).
      if (workspace !== null) {
        workspace = new WorkspaceManager(database).bindSession(workspace.id, session.id);
        emit('workspace_bound', {
          workspace_id: workspace.id, session_id: session.id,
          worktree_path: workspace.worktree_path, branch: workspace.branch,
          reason: '会话已绑定到已核验的工作区（映射行 in_use）',
        });
      }
      emit('session_started', {
        project_id: project.id, session_id: session.id, agent: switched.agent ?? agentId,
        reason: named === undefined ? '会话已建立并切换到已核验的只读 Agent' : '会话已建立并切换到已证明的名册 Agent',
      });

      const sent = await server.adapter.sendPrompt(session.id, { text: payload.instruction });
      emit('prompt_sent', {
        project_id: project.id, session_id: session.id, instruction_chars: payload.instruction.length,
        reason: '提示词已发送（只存长度，不存原文）',
      });
      // The tool calls the model makes are streamed out as they appear: each poll reports the parts of the
      // answer rows this attempt has not reported yet, keyed by the part id the server gave them.
      const reportedTools = new Set<string>();
      const emitToolCalls = (messages: readonly OpenCodeMessage[]): void => {
        for (const row of messages) {
          if (row.type !== 'assistant' || row.created < sent.created) continue;
          for (const part of row.parts) {
            if (part.type !== 'tool' || reportedTools.has(part.id)) continue;
            reportedTools.add(part.id);
            emit('tool_call', {
              project_id: project.id, session_id: session.id, name: part.name, status: part.status,
              input: inputOf(part), output: part.output, ...(part.error === null ? {} : { error: part.error }),
            });
          }
        }
      };
      // The answer is only complete once the run has ended: the server lists the assistant row while the model
      // is still answering, so its text is read only when an idle entry follows our prompt.
      const deadline = Date.now() + payload.timeoutMs;
      let answer: OpenCodeMessage | undefined;
      while (Date.now() < deadline) {
        if (signal.aborted) {
          return { outcome: 'failed', error: 'opencode.run: worker 停止或租约已失，本次尝试中止', retry: true };
        }
        await sleep(pollIntervalMs);
        const messages = await server.adapter.getMessages(session.id);
        emitToolCalls(messages);
        if (!messages.some(row => row.type === 'idle' && row.created >= sent.created)) continue;
        answer = messages.filter(row => row.type === 'assistant' && row.created >= sent.created).at(-1);
        break;
      }
      if (answer === undefined) {
        return { outcome: 'failed', error: `opencode.run: 模型未在 ${payload.timeoutMs} ms 内回答`, retry: true };
      }
      const text = textOf(answer);
      if (text.length === 0) {
        const reason = answer.error !== null ? `模型回答失败：${answer.error}` : '模型没有返回文本回答';
        return { outcome: 'failed', error: `opencode.run: ${reason}`, retry: true };
      }
      emit('answer_received', {
        project_id: project.id, session_id: session.id, answer_chars: text.length,
        duration_ms: Date.now() - started, reason: '模型回答已接收（只存长度，不存原文）',
      });
      return {
        outcome: 'succeeded',
        result: {
          sessionId: session.id, answer: text, durationMs: Date.now() - started,
          // The agent that actually ran: the settlement backfill (the engine's) reads it, so the step's
          // output names the executor it really was — the named roster agent or the read-only one.
          agent: agentId,
          ...(workspace === null ? {} : {
            workspace: {
              id: workspace.id, worktreePath: workspace.worktree_path, branch: workspace.branch,
            },
          }),
        },
      };
    } catch (error) {
      if (error instanceof JobConflictError) {
        return { outcome: 'failed', error: 'opencode.run: 作业租约已失，本次尝试中止', retry: true };
      }
      return { outcome: 'failed', error: `opencode.run: OpenCode 会话执行失败：${messageOf(error)}`, retry: true };
    } finally {
      // Whatever became of the attempt, the run is interrupted and the server this attempt started is stopped.
      if (sessionId !== undefined) await server.adapter.abort(sessionId).catch(() => undefined);
      try { await server.stop(); } catch { server.killNow(); }
    }
  };
}

/** A tool part's input as the server stored it, parsed back into a shape the redactor can walk. */
function inputOf(part: OpenCodeMessagePart & { type: 'tool' }): unknown {
  try {
    const parsed: unknown = JSON.parse(part.input);
    return parsed === null ? {} : parsed;
  } catch {
    return part.input;
  }
}

/** 30 s, or `WORKBENCH_OPENCODE_START_TIMEOUT_MS` on a slow or loaded machine — as the API's own starts read it. */
function startTimeoutFromEnvironment(): number {
  const fromEnvironment = Number(process.env.WORKBENCH_OPENCODE_START_TIMEOUT_MS);
  return Number.isSafeInteger(fromEnvironment) && fromEnvironment >= 1_000 ? fromEnvironment : 30_000;
}

export type { JobRecord };
