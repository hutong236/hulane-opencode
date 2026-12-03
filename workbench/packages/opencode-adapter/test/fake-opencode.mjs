#!/usr/bin/env node
/**
 * Stands in for `opencode serve`: the same command line, the same first line on standard output, the same password in
 * the environment, and it ends on SIGTERM. What it is told to do wrong comes from `FAKE_OPENCODE_*` variables, so that
 * a test can make it fail the way a real server can.
 *
 *   FAKE_OPENCODE_RECEIPT=<file>        writes { cwd, pid, argv, configContent } there before it starts
 *   FAKE_OPENCODE_RECEIPT_PASSWORD=1    the receipt carries `password` too, so a test can assert a secret stays put
 *   FAKE_OPENCODE_EXIT=<code>           ends at once with this code, after printing an error
 *   FAKE_OPENCODE_READY_DELAY_MS=<n>    waits before it listens
 *   FAKE_OPENCODE_HANG=1               never says it listens
 *   FAKE_OPENCODE_VERSION=<version>     reports another version
 *   FAKE_OPENCODE_PID=<pid>             reports another pid
 *   FAKE_OPENCODE_IGNORE_SIGTERM=1     stays alive on SIGTERM
 *   FAKE_OPENCODE_PRINT_PASSWORD=1     prints the password, as the real one does when it makes its own
 *   FAKE_OPENCODE_PRINT_ADDRESS=<url>   says it listens there, wherever that is
 *   FAKE_OPENCODE_ORPHAN=1             stays when the process that started it is gone
 *   FAKE_OPENCODE_ANSWER=<text>        every prompt gets this text as the assistant's reply
 *   FAKE_OPENCODE_ANSWER_TOOLS=<json>  a JSON array of tool calls the answer carries (`name`, `status`, `input`, `output`)
 *   FAKE_OPENCODE_ANSWER_DELAY_MS=<n>  the answer lands this many milliseconds after the prompt, listed first without its text
 *   FAKE_OPENCODE_PIDS=<dir>            leaves an empty file named after its process number there until it ends
 *   FAKE_OPENCODE_AGENT=none           has no read-only agent
 *   FAKE_OPENCODE_AGENT=unsafe         its read-only agent may edit and run commands
 *   FAKE_OPENCODE_AGENT=agents-key     it was configured under `agents`, so the agent's rules are not applied
 *   FAKE_OPENCODE_AGENT=slow           the first listing of a directory is empty
 *   FAKE_OPENCODE_AGENT=late          its read-only agent is there half a second after it listens
 *   FAKE_OPENCODE_AGENT_SWITCH_IGNORED=1  the switch of an agent is answered and does nothing
 *   SIGUSR1                            it stops answering and stays alive
 */
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_AGENTS, startMockOpenCode } from './mock-server.mjs';

const args = process.argv.slice(2);
if (args[0] !== 'serve') {
  process.stderr.write('usage: fake-opencode serve --hostname <host> --port <port>\n');
  process.exit(1);
}
const value = (flag) => { const at = args.indexOf(flag); return at === -1 ? undefined : args[at + 1]; };
const hostname = value('--hostname') ?? '127.0.0.1';
const port = Number(value('--port') ?? '4096');
const env = process.env;

// A test sweeps this directory at its end, so that a server a failing case left running does not keep it alive.
if (env.FAKE_OPENCODE_PIDS) {
  const mark = join(env.FAKE_OPENCODE_PIDS, String(process.pid));
  writeFileSync(mark, '');
  process.on('exit', () => { try { unlinkSync(mark); } catch { /* gone with the directory */ } });
}
if (env.FAKE_OPENCODE_RECEIPT) {
  writeFileSync(env.FAKE_OPENCODE_RECEIPT, JSON.stringify({
    cwd: process.cwd(), pid: process.pid, argv: args, configContent: env.OPENCODE_CONFIG_CONTENT ?? null,
    // Only a test that asks for it gets the password, so that it can prove the secret stayed put.
    ...(env.FAKE_OPENCODE_RECEIPT_PASSWORD ? { password: env.OPENCODE_PASSWORD } : {}),
  }));
}
if (env.FAKE_OPENCODE_EXIT !== undefined) {
  process.stderr.write(`ServeError: Failed to start server. Is port ${port} in use?\n`);
  process.exit(Number(env.FAKE_OPENCODE_EXIT));
}
if (env.FAKE_OPENCODE_IGNORE_SIGTERM) process.on('SIGTERM', () => undefined);
if (env.FAKE_OPENCODE_READY_DELAY_MS) await new Promise((resolve) => setTimeout(resolve, Number(env.FAKE_OPENCODE_READY_DELAY_MS)));
if (env.FAKE_OPENCODE_PRINT_PASSWORD) process.stdout.write(`server password ${env.OPENCODE_PASSWORD}\n`);
if (env.FAKE_OPENCODE_HANG) await new Promise(() => setInterval(() => undefined, 1_000));

let content = env.OPENCODE_CONFIG_CONTENT ?? null;
if (env.FAKE_OPENCODE_AGENT === 'agents-key' && content !== null) {
  const parsed = JSON.parse(content);
  content = JSON.stringify({ ...parsed, agents: parsed.agent, agent: undefined });
}
let answerTools = [];
if (env.FAKE_OPENCODE_ANSWER_TOOLS) {
  const parsed = JSON.parse(env.FAKE_OPENCODE_ANSWER_TOOLS);
  if (!Array.isArray(parsed)) throw new Error('FAKE_OPENCODE_ANSWER_TOOLS must be a JSON array');
  answerTools = parsed;
}
const server = await startMockOpenCode({ password: env.OPENCODE_PASSWORD, configContent: content,
  autoAnswer: env.FAKE_OPENCODE_ANSWER ?? null,
  ...(answerTools.length > 0 ? { autoAnswerTools: answerTools } : {}),
  autoAnswerDelayMs: Number.parseInt(env.FAKE_OPENCODE_ANSWER_DELAY_MS ?? '0', 10) || 0 });
// It does not outlive the process that started it, whatever a test forgot, unless it is told to stand alone.
if (!env.FAKE_OPENCODE_ORPHAN) {
  const parent = process.ppid;
  setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 500);
}
const late = server.agents.get('workbench-readonly');
server.version = env.FAKE_OPENCODE_VERSION ?? server.version;
if (env.FAKE_OPENCODE_PID) server.reportedPid = Number(env.FAKE_OPENCODE_PID);
if (env.FAKE_OPENCODE_AGENT === 'none') server.agents.delete('workbench-readonly');
if (env.FAKE_OPENCODE_AGENT === 'unsafe') {
  server.agents.set('workbench-readonly', { ...BUILTIN_AGENTS[0], id: 'workbench-readonly', name: 'workbench-readonly' });
}
if (env.FAKE_OPENCODE_AGENT === 'slow') server.agentFirstListEmpty = true;
if (env.FAKE_OPENCODE_AGENT_SWITCH_IGNORED) server.agentSwitchIgnored = true;
// On SIGUSR1 it stops answering but stays alive, as a process that gave up its port would.
process.on('SIGUSR1', () => { void server.close(); });
if (env.FAKE_OPENCODE_AGENT === 'late') {
  server.agents.delete('workbench-readonly');
  const wait = Number(env.FAKE_OPENCODE_AGENT_LATE_MS ?? 500);
  setTimeout(() => server.agents.set('workbench-readonly', late), wait).unref();
}
const address = env.FAKE_OPENCODE_PRINT_ADDRESS ?? `http://${hostname}:${server.origin.slice('http://127.0.0.1:'.length)}`;
process.stdout.write(`server listening on ${address}\n`);
