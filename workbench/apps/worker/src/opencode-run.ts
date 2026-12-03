import { JobConflictError, WorkbenchDatabase, type JobRecord } from '@hulane/workbench-database';
import {
  READONLY_AGENT_ID, OpenCodeError, readOnlyProblems, startManagedOpenCode,
  type OpenCodeMessage, type RunningOpenCodeServer,
} from '@hulane/workbench-opencode-adapter';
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
}

interface RunPayload {
  instruction: string;
  title?: string;
  timeoutMs: number;
}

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
 * second and half an hour — the workflow schema's step-timeout bounds.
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
  return { instruction, ...(title === undefined ? {} : { title }), timeoutMs };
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
  return async (job, signal): Promise<
    { outcome: 'succeeded'; result: Record<string, unknown> } |
    { outcome: 'failed'; error: string; retry?: boolean }
  > => {
    const started = Date.now();
    const payload = readPayload(job);
    if (typeof payload === 'string') return { outcome: 'failed', error: payload, retry: false };

    const project = database.projects.find(job.project_id);
    if (project === null) {
      return { outcome: 'failed', error: `opencode.run: 项目 ${job.project_id} 不存在，无法执行`, retry: false };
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

    let server: RunningOpenCodeServer;
    try {
      server = await startManagedOpenCode({
        directory: project.repo_root,
        ...(options.command === undefined ? {} : { command: options.command }),
        startTimeoutMs,
      });
    } catch (error) {
      // The adapter ends whatever half-started; what the server printed is its own log, and stays out of here.
      return { outcome: 'failed', error: `opencode.run: OpenCode 服务无法启动：${messageOf(error)}`, retry: true };
    }

    let sessionId: string | undefined;
    try {
      // The server proved its read-only agent when it started; it is read once more right before any use, since
      // a server that cannot prove it now gets no session and no task.
      let problems: string[];
      try {
        const agent = await server.adapter.getAgent(READONLY_AGENT_ID);
        problems = agent === null
          ? [`there is no agent named "${READONLY_AGENT_ID}"`]
          : readOnlyProblems(agent);
      } catch (error) {
        problems = [messageOf(error)];
      }
      if (problems.length > 0) {
        return {
          outcome: 'failed',
          error: `opencode.run: 服务的 "${READONLY_AGENT_ID}" Agent 未被证明只读（${problems.join('; ')}），不给它任何任务`,
          retry: false,
        };
      }

      const session = await server.adapter.createSession({ title: payload.title ?? `opencode.run ${job.id.slice(0, 8)}` });
      sessionId = session.id;
      // The switch is read back by the adapter itself: a session that does not demonstrably run the proven
      // read-only agent is refused here, before anything can be asked of it.
      const switched = await server.adapter.setSessionAgent(session.id, READONLY_AGENT_ID);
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

      const sent = await server.adapter.sendPrompt(session.id, { text: payload.instruction });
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
      return {
        outcome: 'succeeded',
        result: { sessionId: session.id, answer: text, durationMs: Date.now() - started },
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

/** 30 s, or `WORKBENCH_OPENCODE_START_TIMEOUT_MS` on a slow or loaded machine — as the API's own starts read it. */
function startTimeoutFromEnvironment(): number {
  const fromEnvironment = Number(process.env.WORKBENCH_OPENCODE_START_TIMEOUT_MS);
  return Number.isSafeInteger(fromEnvironment) && fromEnvironment >= 1_000 ? fromEnvironment : 30_000;
}

export type { JobRecord };
