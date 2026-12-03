import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * One tool call's answer: the structured payload the hulane MCP server put in `structuredContent`, or — for a
 * tool that failed — nothing, with the error carried on the thrown `HulaneToolError`.
 */
export interface HulaneToolResult<T = Record<string, unknown>> {
  structured: T;
  /** The plain text the tool answered with, for evidence strings and logs. */
  text: string;
  isError: boolean;
}

/** The tool ran and answered `isError: true`, or the server answered a protocol error. */
export class HulaneToolError extends Error {
  readonly tool: string;
  constructor(tool: string, message: string) {
    super(message);
    this.name = 'HulaneToolError';
    this.tool = tool;
  }
}

export interface HulaneClientOptions {
  /** The command that serves the hulane-control MCP; defaults to the repository checkout's own server. */
  command?: readonly string[];
  /** The repository whose `.hulane` state is addressed: the server's working directory. */
  cwd: string;
  startTimeoutMs?: number;
  callTimeoutMs?: number;
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export const DEFAULT_START_TIMEOUT = 15_000;
export const DEFAULT_CALL_TIMEOUT = 60_000;
const PROTOCOL_VERSION = '2025-11-25';

/**
 * The hulane-control MCP client of WB-009: one stdio server per repository, spoken to in JSON-RPC. Mutations are
 * only ever sent here — the workbench never writes `.hulane/state.json` itself. `structuredContent` is what the
 * adapter reads; a tool that reports `isError` throws with the tool's own message.
 */
export class HulaneMcpClient {
  private child?: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private buffer = '';
  private nextId = 1;
  private exited?: Error;

  constructor(private readonly options: HulaneClientOptions) {}

  /** Starts the server and completes the initialize handshake. Safe to call twice; the second call is a no-op. */
  async start(): Promise<void> {
    if (this.child) return;
    const command = this.options.command ?? defaultCommand();
    const child = spawn(command[0]!, command.slice(1), {
      cwd: this.options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    this.child = child;
    const startTimeout = this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.consume(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', () => undefined); // the server logs for humans; the protocol is on stdout
    // A spawn failure fires `error`, not `exit`; both say the server is gone.
    const gone = (why: Error) => {
      if (this.exited) return;
      this.exited = new Error(
        `The hulane MCP server is gone (${why.message}); cwd was ${this.options.cwd}`);
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(this.exited);
      }
      this.pending.clear();
    };
    child.on('error', gone);
    const exit = new Promise<void>(resolve => child.once('exit', () => resolve()));
    void exit.then(() => gone(new Error('exited')));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(0);
        reject(new Error('The hulane MCP server did not answer initialize in time'));
      }, startTimeout);
      this.pending.set(0, {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (error: Error) => { clearTimeout(timer); reject(error); },
        timer,
      });
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0', id: 0, method: 'initialize',
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'hulane-workbench', version: '0.1.0' } },
      })}\n`);
    });
    // The capability notification goes out after the handshake, as the protocol asks.
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  }

  /** One tools/call. A tool that answers `isError: true` throws `HulaneToolError` with the tool's own message. */
  async call<T = Record<string, unknown>>(tool: string, args: Record<string, unknown> = {}): Promise<HulaneToolResult<T>> {
    if (!this.child) throw new Error('The hulane MCP client is not started');
    if (this.exited) throw this.exited;
    const id = this.nextId++;
    const callTimeout = this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT;
    const answer = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(new Error(`${tool} did not answer within ${callTimeout} ms`));
        },
        callTimeout,
      );
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0', id, method: 'tools/call',
        params: { name: tool, arguments: args },
      })}\n`);
    });
    if ((answer as { isError?: boolean }).isError === true) {
      const text = textOf(answer);
      throw new HulaneToolError(tool, text.length > 0 ? text : `${tool} failed without a message`);
    }
    const structured = (answer as { structuredContent?: T }).structuredContent;
    if (structured === undefined || structured === null || typeof structured !== 'object') {
      throw new HulaneToolError(tool, `${tool} answered without a structured payload`);
    }
    return { structured, text: textOf(answer), isError: false };
  }

  /** Ends the server. In-flight calls reject; a server that ignores SIGTERM is killed after a grace period. */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    child.kill('SIGTERM');
    const timeout = new Promise<void>(resolve => setTimeout(resolve, 2_000).unref());
    await Promise.race([exited, timeout]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await exited.catch(() => undefined);
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const at = this.buffer.indexOf('\n');
      if (at === -1) return;
      const line = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (!line) continue;
      let message: Record<string, unknown>;
      try { message = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      const id = message.id;
      if (typeof id !== 'number') continue;
      const pending = this.pending.get(id);
      if (pending === undefined) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      const error = message.error as { message?: string } | undefined;
      if (error && typeof error.message === 'string') pending.reject(new HulaneToolError('mcp', error.message));
      else pending.resolve((message.result ?? {}) as Record<string, unknown>);
    }
  }
}

function textOf(answer: Record<string, unknown>): string {
  const content = (answer as { content?: Array<{ type?: string; text?: string }> }).content;
  if (!Array.isArray(content)) return '';
  return content.filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n');
}

/**
 * The repository checkout's own hulane-control server, run with the repository as its working directory.
 * The package lives at `workbench/packages/hulane-adapter/{src,dist}/`, so four levels up reach the
 * repository root where `hulane/mcp/server.mjs` actually sits — both module depths resolve the same file.
 */
export function defaultCommand(): readonly string[] {
  return [process.execPath, fileURLToPath(new URL('../../../../hulane/mcp/server.mjs', import.meta.url))];
}
