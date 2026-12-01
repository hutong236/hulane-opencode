#!/usr/bin/env node
/**
 * Stands in for the hulane-control MCP server: the same JSON-RPC stdio framing, the same tools the WB-009
 * adapter drives, deterministic in-memory state, and failure injection through `FAKE_HULANE_*` variables.
 *
 *   FAKE_HULANE_FAIL_OPEN=1      hulane_open_work_item answers isError with the given message text
 *   FAKE_HULANE_FAIL_FLUSH=1     hulane_flush answers isError with the given message text
 *   FAKE_HULANE_HANG_TOOL=<name> that tool never answers (a timeout probe)
 *   FAKE_HULANE_NEXT_ID=REQ-77   the id the next open_work_item allocates
 *   FAKE_HULANE_REPOSITORY=r/o   the repository the store claims (a mismatched --repository is refused)
 */
import process from 'node:process';
import readline from 'node:readline';
import { writeFileSync } from 'node:fs';

const env = process.env;
const items = new Map();
let seq = 0;
const now = () => new Date().toISOString();
if (env.FAKE_HULANE_SEED) {
  const [id, status, revision] = env.FAKE_HULANE_SEED.split(':');
  const number = 55;
  items.set(id, {
    id, title: '预置工单', status, risk_level: 'low', delivery_required: false, skip_allowed: false,
    human_approval: 'approved', issue_pending: false, issue_number: number,
    github_issue_url: `https://github.com/example/repo/issues/${number}`,
    revision: Number(revision), created_at: now(), updated_at: now(),
  });
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function success(id, result) {
  send({ jsonrpc: '2.0', id, result });
}
function failure(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function openWorkItem(args) {
  if (env.FAKE_HULANE_FAIL_OPEN) throw new Error(env.FAKE_HULANE_FAIL_OPEN);
  if (args.repository && env.FAKE_HULANE_REPOSITORY && args.repository !== env.FAKE_HULANE_REPOSITORY) {
    throw new Error(`State store belongs to ${env.FAKE_HULANE_REPOSITORY}, not ${args.repository}`);
  }
  seq += 1;
  const id = env.FAKE_HULANE_NEXT_ID ?? `REQ-${100 + seq}`;
  const item = {
    id,
    title: args.title,
    status: 'waiting_approval',
    risk_level: args.risk_level,
    delivery_required: args.delivery_required,
    skip_allowed: args.skip_allowed,
    human_approval: 'required',
    issue_pending: true,
    issue_number: null,
    github_issue_url: null,
    revision: 1,
    created_at: now(),
    updated_at: now(),
  };
  items.set(id, item);
  persistStore();
  return {
    item,
    projection_file: '/fake/projection.md',
    github: null,
    issue_pending: true,
    flush_hint: 'GitHub Issue not created yet; call hulane_flush in the next online window',
  };
}

function flush(args) {
  if (env.FAKE_HULANE_FAIL_FLUSH) throw new Error(env.FAKE_HULANE_FAIL_FLUSH);
  const item = items.get(args.id);
  if (item === undefined) throw new Error(`${args.id}: no such work item`);
  if (item.issue_pending !== true) {
    throw new Error(`${args.id} has no pending GitHub Issue to flush (already bound to Issue #${item.issue_number})`);
  }
  const number = 400 + seq;
  item.issue_number = number;
  item.github_issue_url = `https://github.com/example/repo/issues/${number}`;
  item.issue_pending = false;
  item.revision += 1;
  item.updated_at = now();
  return {
    item,
    projection_file: '/fake/projection.md',
    github: { skipped: false },
    issue_number: number,
    issue_url: item.github_issue_url,
    reused_existing_issue: false,
  };
}

/** The fake's own store, mirrored to a file so a test can prove the hulane side got exactly one ticket. */
function persistStore() {
  if (env.FAKE_HULANE_STORE) {
    try { writeFileSync(env.FAKE_HULANE_STORE, JSON.stringify([...items.values()])); } catch { /* best effort */ }
  }
}

function status(args) {
  const item = items.get(args.id);
  if (item === undefined) throw new Error(`${args.id}: no such work item`);
  if (args.refresh_from_github === true) {
    // The remote truth wins: the revision moves, as an external change would.
    item.revision += 1;
    item.status = 'review';
    item.updated_at = now();
  }
  return { item, facts: null };
}

const tools = {
  hulane_open_work_item: {
    required: ['title', 'type', 'risk_level', 'delivery_required', 'skip_allowed', 'planner_summary', 'acceptance_criteria'],
    run: openWorkItem,
  },
  hulane_flush: { required: ['id', 'actor', 'evidence'], run: flush },
  hulane_status: { required: [], run: status },
};

for (const [name, tool] of Object.entries(tools)) {
  tool.run = name === env.FAKE_HULANE_HANG_TOOL
    ? () => new Promise(() => undefined)
    : tool.run;
}

async function handle(message) {
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    if (message.id !== undefined) failure(message.id, -32600, 'Invalid Request');
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'initialize') {
    return success(message.id, {
      protocolVersion: '2025-11-25',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'fake-hulane-control', version: '2.0.0' },
    });
  }
  if (message.method === 'ping') return success(message.id, {});
  if (message.method === 'tools/call') {
    const tool = tools[message.params?.name];
    if (tool === undefined) return failure(message.id, -32602, `Unknown tool: ${message.params?.name ?? '<missing>'}`);
    const args = message.params?.arguments ?? {};
    for (const field of tool.required) {
      if (args[field] === undefined) return failure(message.id, -32602, `Invalid tool input: ${field} is required`);
    }
    try {
      const value = await tool.run(args);
      return success(message.id, {
        resultType: 'complete',
        content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        structuredContent: value,
      });
    } catch (error) {
      return success(message.id, {
        resultType: 'complete',
        content: [{ type: 'text', text: error.message }],
        isError: true,
      });
    }
  }
  if (message.id !== undefined) failure(message.id, -32601, `Method not found: ${message.method}`);
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (!line.trim()) continue;
  try { handle(JSON.parse(line)); } catch { failure(null, -32603, 'Internal error'); }
}
