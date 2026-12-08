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
 *
 * REQ-7 added the human-approval surface the workbench approval center drives:
 *   FAKE_HULANE_APPROVAL_LOGIN=u  the login whose GitHub comment matches the current revision's proof text;
 *                                 any other login fails with hulane's own no-comment wording
 *   FAKE_HULANE_VERIFY_MODE=no_comment      hulane_transition answers hulane's no-current-comment error
 *   FAKE_HULANE_VERIFY_MODE=no_permission   hulane_transition answers the missing-permission error
 *   FAKE_HULANE_VERIFY_MODE=revision_drift  hulane_transition verifies against revision+1 (proof drift)
 *   FAKE_HULANE_FAIL_TRANSITION=<msg>       hulane_transition answers isError with the given message text
 *
 * REQ-13 added the worktree capability the workspace manager drives (real git worktrees under <cwd>/.hulane,
 * the same naming the real worktree.mjs uses):
 *   FAKE_HULANE_FAIL_WORKTREE=1  hulane_worktree_create answers isError with the given message text
 *
 * REQ-17 added the call ledger the recovery channel's read-only guarantee is asserted against: every
 * tools/call appends the tool's name to the JSON-lines file the variable names, so a test can prove a code
 * path made zero creating calls:
 *   FAKE_HULANE_CALL_LOG=<path>  append one {"tool":...} object per tools/call to this JSONL file
 *
 * WB-020 (REQ-19) added a read-only field overlay the code-evidence channel drives: a JSON object keyed by
 * ticket id whose fields ride on that ticket's `hulane_status` answer — the PR facts the real state.json
 * carries (pr_number, pr_checks, merged_sha, github_pr_url) that the seed line has no room for. Applied
 * after the refresh mutation, so even the refresh-forced status can be overridden:
 *   FAKE_HULANE_STATUS_FIELDS={"REQ-970":{"pr_number":12,"pr_checks":"failed"}}
 */
import process from 'node:process';
import readline from 'node:readline';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const env = process.env;
const items = new Map();
let seq = 0;
const now = () => new Date().toISOString();
const AUTH_EVENTS = new Set(['approve_requirement', 'approve_merge', 'approve_tag', 'approve_skip']);
// `ID:status:revision[:title]` — comma-separate several seeds (a store that already holds a store's worth of
// tickets, the way the workbench workspace tests point three projects at one fake). The optional 4th segment
// overrides the preset title — REQ-17 AC3's flush-mirror repair proves the ticket's title against the
// requirement version, and the injected answer must be able to carry it.
if (env.FAKE_HULANE_SEED) {
  for (const seed of env.FAKE_HULANE_SEED.split(',')) {
    const [id, status, revision, title] = seed.split(':');
    const number = 55;
    items.set(id, {
      id, title: title ?? '预置工单', status, risk_level: 'low', delivery_required: false, skip_allowed: false,
      human_approval: 'approved', issue_pending: false, issue_number: number,
      github_issue_url: `https://github.com/example/repo/issues/${number}`,
      revision: Number(revision), created_at: now(), updated_at: now(),
    });
  }
  persistStore();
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
  // The control plane's delivery-policy hardening, mirrored: delivery_required=false demands a
  // non-empty delivery_reason (state-machine.mjs validateWorkItemInput).
  if (args.delivery_required === false && !String(args.delivery_reason ?? '').trim()) {
    throw new Error('Non-runtime delivery policy requires delivery_reason');
  }
  seq += 1;
  const id = env.FAKE_HULANE_NEXT_ID ?? `REQ-${100 + seq}`;
  const item = {
    id,
    title: args.title,
    status: 'waiting_approval',
    risk_level: args.risk_level,
    delivery_required: args.delivery_required,
    delivery_reason: String(args.delivery_reason ?? '').trim(),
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

/** The WB-020 read-only overlay: the seeded test's per-ticket PR facts, applied last on a status answer.
 * Scoped to `refresh_from_github` reads — the code-evidence channel is the only caller that refreshes, so a
 * workspace manager's readiness check of the same ticket still sees the seeded status, not the overlay. */
function overlayStatusFields(item, args) {
  if (!env.FAKE_HULANE_STATUS_FIELDS || args.refresh_from_github !== true) return item;
  try {
    const parsed = JSON.parse(env.FAKE_HULANE_STATUS_FIELDS);
    const fields = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed[item.id] : undefined;
    if (fields && typeof fields === 'object' && !Array.isArray(fields)) return { ...item, ...fields };
  } catch { /* an unparsable overlay is ignored: the answer stays the stored item */ }
  return item;
}

function status(args) {
  if (args.id === undefined || args.id === null || args.id === '') {
    // The whole store, the way the real server's readStore answers: the approval center's queue source.
    return { items: Object.fromEntries(items), projection_file: '/fake/projection.md' };
  }
  const item = items.get(args.id);
  if (item === undefined) throw new Error(`${args.id}: no such work item`);
  if (args.refresh_from_github === true) {
    // The remote truth wins: the revision moves, as an external change would.
    item.revision += 1;
    item.status = 'review';
    item.updated_at = now();
  }
  return { item: overlayStatusFields(item, args), facts: null };
}

/** The proof text hulane's human-approval check requires for one item's current revision. */
function expectedProof(item, event) {
  return `HULANE_APPROVAL ${event} ${item.id} revision=${item.revision}`;
}

/**
 * The human-approval verification the real server runs before an approve_* event lands: the actor must name a
 * real login, the item must be flushed to an Issue, and a comment by that login must carry the exact proof of
 * the item's current revision. The fake simulates the outcome space — the comment exists (APPROVAL_LOGIN or
 * unset), no comment, no permission, or the revision having moved under the proof.
 */
function verifyHumanApproval(item, args) {
  const match = String(args.actor ?? '').match(/^human:([A-Za-z0-9-]+)$/);
  if (!match) throw new Error('Human approval actor must be a real GitHub login');
  if (item.issue_pending === true || !Number.isInteger(item.issue_number) || item.issue_number < 1) {
    throw new Error('Human approval requires a flushed GitHub Issue; run hulane_flush first');
  }
  if (env.FAKE_HULANE_VERIFY_MODE === 'no_permission') {
    throw new Error('GitHub approval author lacks write/maintain/admin repository permission');
  }
  const revision = env.FAKE_HULANE_VERIFY_MODE === 'revision_drift' ? item.revision + 1 : item.revision;
  const expected = `HULANE_APPROVAL ${args.event} ${item.id} revision=${revision}`;
  // The comment a person left carries the revision the workbench read; a drift moved the requirement past it,
  // so the stored comment no longer matches whatever the check expects now.
  const commented = env.FAKE_HULANE_VERIFY_MODE !== 'no_comment' &&
    env.FAKE_HULANE_VERIFY_MODE !== 'revision_drift' &&
    (env.FAKE_HULANE_APPROVAL_LOGIN === undefined ||
      env.FAKE_HULANE_APPROVAL_LOGIN.toLowerCase() === match[1].toLowerCase());
  if (!commented) throw new Error('No current-revision GitHub human approval comment found: ' + expected);
  return { verified: true, event: args.event, actor: match[1], issue_number: item.issue_number, proof: expected };
}

function transition(args) {
  if (env.FAKE_HULANE_FAIL_TRANSITION) throw new Error(env.FAKE_HULANE_FAIL_TRANSITION);
  const item = items.get(args.id);
  if (item === undefined) throw new Error(`${args.id}: no such work item`);
  if (AUTH_EVENTS.has(args.event)) {
    const receipt = verifyHumanApproval(item, args);
    // The state machine's approve_requirement: waiting_approval → ready, Gate A trace recorded.
    if (args.event === 'approve_requirement') {
      if (item.status !== 'waiting_approval') {
        throw new Error(`${args.id} is ${item.status}; approve_requirement applies to waiting_approval`);
      }
      item.status = 'ready';
      item.approval_source = 'issue_stop';
      item.human_approval = 'approved';
    }
    item.revision += 1;
    item.updated_at = now();
    item.history = [...(item.history ?? []), {
      revision: item.revision, event: args.event, from: 'waiting_approval', to: item.status,
      actor: args.actor, evidence: args.evidence, at: now(),
    }];
    persistStore();
    return { ...receipt, item, projection_file: '/fake/projection.md', github: { skipped: false } };
  }
  throw new Error(`Unsupported transition event: ${args.event}`);
}

/**
 * The worktree capability the real `hulane_worktree_create` offers, on real git: the branch is
 * `hulane/<id lowercase>`, the path `<cwd>/.hulane/worktrees/<id>`, the precondition a ready item, and the
 * answer records exactly what was created — as the real tool.mjs does before its ready→planning transition.
 */
function createWorktree(args) {
  if (env.FAKE_HULANE_FAIL_WORKTREE) throw new Error(env.FAKE_HULANE_FAIL_WORKTREE);
  const item = items.get(args.id);
  if (item === undefined) throw new Error(`${args.id}: no such work item`);
  if (item.status !== 'ready') throw new Error('Worktree creation requires ready state');
  const root = process.cwd();
  const branch = `hulane/${String(args.id).toLowerCase()}`;
  const path = resolve(root, '.hulane', 'worktrees', String(args.id));
  if (existsSync(path)) throw new Error(`Worktree path already exists: ${path}`);
  const base = String(args.base ?? 'HEAD');
  mkdirSync(resolve(root, '.hulane', 'worktrees'), { recursive: true });
  const add = spawnSync('git', ['worktree', 'add', '-b', branch, path, base], { cwd: root, encoding: 'utf8' });
  if (add.status !== 0) {
    throw new Error(`git worktree add failed: ${String(add.stderr || add.stdout || '').trim()}`);
  }
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' });
  if (head.status !== 0) throw new Error('git rev-parse HEAD failed in the new worktree');
  // The real tool applies start_planning right after creating the worktree; the fake mirrors that honestly.
  item.status = 'planning';
  item.branch = branch;
  item.worktree_path = path;
  item.revision += 1;
  item.updated_at = now();
  item.history = [...(item.history ?? []), {
    revision: item.revision, event: 'start_planning', from: 'ready', to: 'planning',
    actor: args.actor, evidence: args.evidence, at: now(),
  }];
  persistStore();
  return {
    worktree: { id: args.id, branch, path, base, head: head.stdout.trim() },
    item,
    projection_file: '/fake/projection.md',
    github: { skipped: true },
  };
}

const tools = {
  hulane_open_work_item: {
    required: ['title', 'type', 'risk_level', 'delivery_required', 'skip_allowed', 'planner_summary', 'acceptance_criteria'],
    run: openWorkItem,
  },
  hulane_flush: { required: ['id', 'actor', 'evidence'], run: flush },
  hulane_status: { required: [], run: status },
  hulane_transition: { required: ['id', 'event', 'actor', 'evidence'], run: transition },
  hulane_worktree_create: { required: ['id', 'actor', 'evidence', 'base'], run: createWorktree },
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
    if (env.FAKE_HULANE_CALL_LOG) {
      // Best effort: the ledger is evidence for tests, never a dependency of the answers.
      try { appendFileSync(env.FAKE_HULANE_CALL_LOG, `${JSON.stringify({ tool: message.params.name, at: now() })}\n`); }
      catch { /* the call still answers */ }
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
