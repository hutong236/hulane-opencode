import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { WorkbenchDatabase, type JobRecord } from '@hulane/workbench-database';
import { createOpenCodeRunHandler } from '../src/opencode-run.ts';
import { WorkerRuntime } from '../src/runtime.ts';
import { WorkspaceManager, canonicalPath } from '../src/workspace-manager.ts';

/**
 * The WB-017 workspace binding of `opencode.run`: a job bound to a checked worktree starts its server there,
 * records the session into the mapping row, and never touches the repository root; a job bound to a workspace
 * whose world has moved (symlink escape, the root itself, a foreign branch) is refused per class with no
 * prompt at all. A job without a binding keeps the repo-root behaviour of every earlier release.
 */

const FAKE_OPENCODE = new URL('../../../packages/opencode-adapter/test/fake-opencode.mjs', import.meta.url).pathname;
const FAKE_HULANE = new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url).pathname;

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

interface Fixture {
  dir: string;
  database: WorkbenchDatabase;
  project: { id: string; root: string; itemId: string };
  prepare(): Promise<{ id: string; worktreePath: string; branch: string }>;
  runDirect(payload: Record<string, unknown>): Promise<{
    outcome: string; result?: Record<string, unknown>; error?: string; retry?: boolean;
  }>;
  /** Enqueues one job and settles it through the real runtime (claim → work → settle → release). */
  runViaRuntime(payload: Record<string, unknown>, options?: { maxAttempts?: number }): Promise<JobRecord>;
  /** Re-claims a backed-off job: the queue's own backoff timestamp is moved aside, not waited out. */
  requeue(jobId: string): void;
  jobEvents(jobId: string): Array<{ event_type: string; payload: Record<string, unknown> }>;
  sessionRows(): Array<{ session_id: string }>;
  runningFakes(): string[];
  dispose(): void;
}

let sequence = 0;

function fixture(prefix: string, testContext: TestContext): Fixture {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const root = join(dir, 'cmdb');
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
  writeFileSync(join(root, '.gitignore'), '.hulane/\n');
  writeFileSync(join(root, 'README.md'), '# cmdb\n');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init');
  const project = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(root) });
  const req = database.requirements.create({
    requirementKey: 'REQ-960',
    content: {
      title: '工作区绑定执行', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(req.id).at(-1)!.id;
  const itemId = 'b1b1b1b1-0000-4000-8000-000000000001';
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, created_at, updated_at)
    VALUES (?, ?, ?, 'subtask-binding', ?, ?)
  `).run(itemId, project.id, versionId, new Date().toISOString(), new Date().toISOString());
  // The fake MCP server is seeded through the environment the child processes inherit.
  const savedEnv: Array<[string, string | undefined]> = [];
  const setEnv = (key: string, value: string | undefined): void => {
    savedEnv.push([key, process.env[key]]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  setEnv('FAKE_HULANE_SEED', 'REQ-960:ready:1');
  setEnv('FAKE_OPENCODE_ANSWER', '工作区内的回答');
  const marks = join(dir, 'running');
  mkdirSync(marks);
  testContext.after(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const manager = new WorkspaceManager(database, { hulaneCommand: [process.execPath, FAKE_HULANE] });
  const runDirect = async (payload: Record<string, unknown>) => {
    sequence += 1;
    database.jobs.enqueue({
      kind: 'opencode.run', projectId: project.id, idempotencyKey: `oc-ws-${String(sequence).padStart(4, '0')}-key`,
      payload, maxAttempts: 1,
    });
    const job = database.jobs.claim('binding-worker', { leaseMs: 120_000 })[0]!;
    const owner = job.lease_owner as string;
    const answer = await createOpenCodeRunHandler(database, {
      command: [process.execPath, FAKE_OPENCODE], startTimeoutMs: 20_000, pollIntervalMs: 100,
    })(job, new AbortController().signal);
    if (answer.outcome === 'succeeded') database.jobs.complete(job.id, owner, answer.result);
    else database.jobs.fail(job.id, owner, answer.outcome === 'failed' ? answer.error : '测试用例结束');
    return answer;
  };
  // The runtime path is the settlement path the release hook lives on (rework B1): claim → work → settle,
  // with the workspace release running exactly where production runs it.
  const runViaRuntime = async (payload: Record<string, unknown>, options?: { maxAttempts?: number }): Promise<JobRecord> => {
    sequence += 1;
    const { job } = database.jobs.enqueue({
      kind: 'opencode.run', projectId: project.id, idempotencyKey: `oc-ws-rt-${String(sequence).padStart(4, '0')}-key`,
      payload, ...(options?.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
    });
    const runtime = new WorkerRuntime({ workerId: `release-worker-${sequence}`, pollIntervalMs: 50, database });
    runtime.handle('opencode.run', createOpenCodeRunHandler(database, {
      command: [process.execPath, FAKE_OPENCODE], startTimeoutMs: 20_000, pollIntervalMs: 100,
    }));
    await runtime.turn();
    return database.jobs.find(job.id)!;
  };
  const requeue = (jobId: string): void => {
    database.connection.prepare('UPDATE jobs SET next_run_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1_000).toISOString(), jobId);
  };
  return {
    dir, database, project: { id: project.id, root: realpathSync(root), itemId },
    prepare: async () => {
      const row = await manager.prepare({
        projectId: project.id, workItemId: itemId, hulaneWorkItemId: 'REQ-960', actor: 'worker',
      });
      return { id: row.id, worktreePath: row.worktree_path as string, branch: row.branch as string };
    },
    runDirect,
    runViaRuntime,
    requeue,
    jobEvents: (jobId: string) => {
      const rows = database.connection.prepare(
        'SELECT event_type, payload_json FROM execution_events WHERE job_id = ? ORDER BY seq',
      ).all(jobId) as Array<{ event_type: string; payload_json: string }>;
      return rows.map(row => ({ event_type: row.event_type, payload: JSON.parse(row.payload_json) }));
    },
    sessionRows: () => database.connection.prepare('SELECT session_id FROM opencode_sessions').all() as
      Array<{ session_id: string }>,
    runningFakes: () => readdirSync(marks),
    dispose: () => {
      for (const mark of readdirSync(marks)) {
        try { process.kill(Number(mark), 'SIGKILL'); } catch { /* gone */ }
      }
      database.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a job bound to a checked workspace runs its session in the worktree and leaves the root untouched',
  { timeout: 90_000 }, async (t) => {
    const f = fixture('wb-oc-ws-bound-', t);
    try {
      const workspace = await f.prepare();
      const answer = await f.runDirect({ instruction: '在批准的 worktree 里读一下仓库', workspaceId: workspace.id });
      assert.equal(answer.outcome, 'succeeded', answer.error);
      const result = answer.result as { sessionId: string; answer: string; workspace: { id: string; worktreePath: string; branch: string } };
      assert.match(result.sessionId, /^ses_/);
      assert.equal(result.answer, '工作区内的回答');
      // The answer names the bound workspace: the row, the worktree path, the branch — all the mapping's own.
      assert.equal(result.workspace.id, workspace.id);
      assert.equal(result.workspace.worktreePath, canonicalPath(workspace.worktreePath));
      assert.equal(result.workspace.branch, workspace.branch);
      // The mapping row moved to in_use and records the very session the job's own row records. (This harness
      // settles the job by hand, so the assertion sees the binding the way the acceptance named it: while the
      // attempt lives, the mapping row carries the session; once the runtime settles the attempt — the tests
      // below — the row releases it, and the durable session facts stay on the job row and the event stream.)
      const row = f.database.workspaces.find(workspace.id)!;
      assert.equal(row.state, 'in_use');
      assert.equal(row.opencode_session_id, result.sessionId);
      const job = f.database.connection.prepare(
        'SELECT id, opencode_session_id FROM jobs ORDER BY created_at DESC LIMIT 1').get() as
        { id: string; opencode_session_id: string };
      assert.equal(job.opencode_session_id, result.sessionId);
      // The audit walked the binding: verified before the server, bound as soon as the session existed.
      // (job_claimed belongs to the runtime; this harness runs the handler directly.)
      assert.deepEqual(f.jobEvents(job.id).map(event => event.event_type),
        ['workspace_verified', 'server_started', 'agent_verified', 'workspace_bound', 'session_started',
          'prompt_sent', 'answer_received']);
      // The repository root has no writes: the fake only reads, and git sees a clean root.
      assert.equal(git(f.project.root, 'status', '--porcelain'), '');
      assert.deepEqual(f.runningFakes(), [], 'the server of the attempt was stopped');
    } finally { f.dispose(); }
  });

/** Runs one refusal case on its own fresh fixture: a failed check parks the row at needs_attention, so each
 * of the three classes is triggered independently — exactly what the acceptance asks to be provable. */
async function refusalCase(t: TestContext, prefix: string, breakWorld: (f: Fixture, workspace: {
  id: string; worktreePath: string; branch: string;
}) => void, expectedPhrase: RegExp, expectedClass: string): Promise<void> {
  const f = fixture(prefix, t);
  try {
    const workspace = await f.prepare();
    breakWorld(f, workspace);
    const answer = await f.runDirect({ instruction: '不该被发送', workspaceId: workspace.id });
    assert.deepEqual([answer.outcome, answer.retry], ['failed', false]);
    assert.match(answer.error as string, expectedPhrase);
    // No session anywhere: no prompt ever left, and no server was started for a refused binding.
    assert.deepEqual(f.sessionRows(), []);
    assert.deepEqual(f.runningFakes(), []);
    // The refusal is on the attempt's own stream with its class.
    const job = f.database.connection.prepare('SELECT id FROM jobs ORDER BY created_at DESC LIMIT 1')
      .get() as { id: string };
    const rejections = f.jobEvents(job.id).filter(event => event.event_type === 'workspace_rejected');
    assert.equal(rejections.length, 1);
    assert.deepEqual((rejections[0]!.payload as { classes: string[] }).classes, [expectedClass]);
    // The check that refused the binding also moved the row to needs_attention.
    assert.equal(f.database.workspaces.find(workspace.id)!.state, 'needs_attention');
  } finally { f.dispose(); }
}

test('a worktree path that escapes the repository root refuses the binding as symlink_escape',
  { timeout: 90_000 }, async (t) => {
    await refusalCase(t, 'wb-oc-ws-escape-', (f, workspace) => {
      rmSync(workspace.worktreePath, { recursive: true, force: true });
      const outside = join(f.dir, 'outside');
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, workspace.worktreePath, 'dir');
    }, /符号链接逃逸/, 'symlink_escape');
  });

test('a worktree path that resolves to the repository root itself refuses the binding as repo_root',
  { timeout: 90_000 }, async (t) => {
    await refusalCase(t, 'wb-oc-ws-root-', (f, workspace) => {
      rmSync(workspace.worktreePath, { recursive: true, force: true });
      symlinkSync(f.project.root, workspace.worktreePath, 'dir');
    }, /解析为项目仓库根目录/, 'repo_root');
  });

test('a worktree sitting on a foreign branch refuses the binding as branch_mismatch',
  { timeout: 90_000 }, async (t) => {
    await refusalCase(t, 'wb-oc-ws-branch-', (_f, workspace) => {
      git(workspace.worktreePath, 'checkout', '-q', '-b', 'someone-elses-branch');
    }, /分支与映射行不一致/, 'branch_mismatch');
  });

test('a binding that does not name a bindable workspace is refused before anything starts',
  { timeout: 60_000 }, async (t) => {
    const f = fixture('wb-oc-ws-invalid-', t);
    try {
      const workspace = await f.prepare();
      const gone = 'a1a1a1a1-0000-4000-8000-000000000009';
      const unknown = await f.runDirect({ instruction: '你好', workspaceId: gone });
      assert.deepEqual([unknown.outcome, unknown.retry], ['failed', false]);
      assert.match(unknown.error as string, /不存在或不属于本项目/);
      // A removed workspace is refused, too.
      f.database.workspaces.markRemoved(workspace.id, 'operator');
      const removed = await f.runDirect({ instruction: '你好', workspaceId: workspace.id });
      assert.deepEqual([removed.outcome, removed.retry], ['failed', false]);
      assert.match(removed.error as string, /已移除/);
      // The malformed shape never reaches the world at all.
      const malformed = await f.runDirect({ instruction: '你好', workspaceId: 'not-a-uuid' });
      assert.deepEqual([malformed.outcome, malformed.retry], ['failed', false]);
      assert.match(malformed.error as string, /workspaceId/);
      assert.deepEqual(f.sessionRows(), []);
      assert.deepEqual(f.runningFakes(), []);
    } finally { f.dispose(); }
  });

test('a job without a binding keeps the repo-root behaviour of every earlier release',
  { timeout: 90_000 }, async (t) => {
    const f = fixture('wb-oc-ws-unbound-', t);
    try {
      // A workspace exists on the work item — but the job does not name it, so nothing changes.
      await f.prepare();
      const answer = await f.runDirect({ instruction: '在仓库根读一下仓库' });
      assert.equal(answer.outcome, 'succeeded', answer.error);
      const result = answer.result as { sessionId: string; answer: string; workspace?: { id: string } };
      assert.equal(result.answer, '工作区内的回答');
      assert.equal(result.workspace, undefined, 'an unbound job answers without a workspace block');
      // The mapping row stands ready — an unbound job never touches it.
      const [row] = f.database.workspaces.list(f.project.id);
      assert.equal(row.state, 'ready');
      assert.equal(row.opencode_session_id, null);
      assert.deepEqual(f.runningFakes(), []);
    } finally { f.dispose(); }
  });

test('a settled success releases the binding: ready again, cleanable again (rework B1)',
  { timeout: 90_000 }, async (t) => {
    const f = fixture('wb-oc-ws-release-ok-', t);
    try {
      const workspace = await f.prepare();
      const job = await f.runViaRuntime({ instruction: '在批准的 worktree 里读一下仓库', workspaceId: workspace.id });
      assert.equal(job.state, 'succeeded', job.error ?? '');
      // The mapping row let the attempt go: the session id is off the row, the workspace is ready again —
      // the acceptance-4 path (a finished workspace can be cleaned up) exists again.
      const row = f.database.workspaces.find(workspace.id)!;
      assert.equal(row.state, 'ready');
      assert.equal(row.opencode_session_id, null);
      // AC2's evidence chain, restated for the per-attempt semantics (decisions D7): the job's own row keeps
      // the session, and the attempt's stream carries bound → released with the same session id.
      const result = job.result as { sessionId: string };
      assert.match(result.sessionId, /^ses_/);
      assert.equal(job.opencode_session_id, result.sessionId);
      const events = f.jobEvents(job.id).map(event => event.event_type);
      assert.ok(events.includes('workspace_bound'), JSON.stringify(events));
      const released = f.jobEvents(job.id).find(event => event.event_type === 'workspace_released');
      assert.equal((released!.payload as { session_id: string }).session_id, result.sessionId);
      assert.equal((released!.payload as { outcome: string }).outcome, 'succeeded');
      // The workspace audit walked the whole life including the release (two honest checks: the prepare's
      // final one and the binding's own re-verification).
      assert.deepEqual(f.database.workspaces.events(workspace.id).map(event => event.action),
        ['prepare_started', 'prepared', 'check_passed', 'check_passed', 'bound', 'released']);
      // And the acceptance-4 path itself: an explicitly confirmed cleanup now removes the finished workspace.
      const cleanup = new WorkspaceManager(f.database).cleanup(workspace.id, { confirm: true, actor: 'operator' });
      assert.equal(cleanup.removable, true);
      assert.equal(cleanup.row.state, 'removed');
    } finally { f.dispose(); }
  });

test('a settled failure releases into an honest needs_attention: dirty waits, the person decides, then it removes',
  { timeout: 90_000 }, async (t) => {
    const f = fixture('wb-oc-ws-release-fail-', t);
    const saved: Array<[string, string | undefined]> = [];
    try {
      saved.push(['FAKE_OPENCODE_ANSWER_DELAY_MS', process.env.FAKE_OPENCODE_ANSWER_DELAY_MS]);
      process.env.FAKE_OPENCODE_ANSWER_DELAY_MS = '1500'; // the answer lands after the job's own timeout
      const workspace = await f.prepare();
      // The crashed-looking attempt left uncommitted work in the worktree; the binding check marks it found.
      writeFileSync(join(workspace.worktreePath, 'WIP.md'), '未提交的半成品\n');
      const job = await f.runViaRuntime(
        { instruction: '不会等到回答', workspaceId: workspace.id, timeoutMs: 1000 }, { maxAttempts: 1 });
      assert.equal(job.state, 'failed', JSON.stringify(job.result));
      assert.match(job.error as string, /未在 1000 ms 内回答/);
      // The release told the truth: the attempt failed, the worktree is dirty — needs_attention with dirt up.
      const row = f.database.workspaces.find(workspace.id)!;
      assert.equal(row.state, 'needs_attention');
      assert.equal(row.dirty, true);
      assert.equal(row.opencode_session_id, null);
      // The job's own row keeps the bound session as the audit fact; its result stays empty on a failure.
      assert.match(job.opencode_session_id as string, /^ses_/);
      assert.equal(job.result, null);
      // Even a confirmed cleanup is refused while the work is there; the person commits it; then it removes.
      const manager = new WorkspaceManager(f.database);
      const refused = manager.cleanup(workspace.id, { confirm: true, actor: 'operator' });
      assert.equal(refused.removable, false);
      assert.ok(refused.blockers.includes('workspace_dirty'), JSON.stringify(refused.blockers));
      git(workspace.worktreePath, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.');
      git(workspace.worktreePath, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
        'commit', '-q', '-m', 'wip');
      const removed = manager.cleanup(workspace.id, { confirm: true, actor: 'operator' });
      assert.equal(removed.removable, true);
      assert.equal(removed.row.state, 'removed');
      assert.deepEqual(f.database.workspaces.events(workspace.id).map(event => event.action),
        ['prepare_started', 'prepared', 'check_passed', 'check_passed', 'marked_dirty', 'bound', 'released',
          'cleanup_requested', 'cleanup_refused', 'cleanup_requested', 'removed']);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      f.dispose();
    }
  });

test('a backed-off retry keeps its claim and re-binds on the next attempt, which releases on success',
  { timeout: 120_000 }, async (t) => {
    const f = fixture('wb-oc-ws-release-retry-', t);
    const saved: Array<[string, string | undefined]> = [];
    try {
      saved.push(['FAKE_OPENCODE_ANSWER_DELAY_MS', process.env.FAKE_OPENCODE_ANSWER_DELAY_MS]);
      process.env.FAKE_OPENCODE_ANSWER_DELAY_MS = '1500';
      const workspace = await f.prepare();
      const job = await f.runViaRuntime(
        { instruction: '第一次不会等到回答', workspaceId: workspace.id, timeoutMs: 1000 }, { maxAttempts: 2 });
      // Attempt one failed into the queue's backoff: the binding is released but the in_use claim stays —
      // the job is not done, and a cleanup must not slip in between the attempts.
      assert.equal(job.state, 'pending');
      let row = f.database.workspaces.find(workspace.id)!;
      assert.equal(row.state, 'in_use');
      assert.equal(row.opencode_session_id, null);
      // The second attempt (backoff aside) re-verifies the claimed workspace, re-binds its own session,
      // answers, and the settlement releases into ready.
      delete process.env.FAKE_OPENCODE_ANSWER_DELAY_MS;
      const sameJob = f.database.jobs.find(job.id)!;
      f.requeue(sameJob.id);
      const runtime = new WorkerRuntime({ workerId: 'retry-worker', pollIntervalMs: 50, database: f.database });
      runtime.handle('opencode.run', createOpenCodeRunHandler(f.database, {
        command: [process.execPath, FAKE_OPENCODE], startTimeoutMs: 20_000, pollIntervalMs: 100,
      }));
      await runtime.turn();
      const settled = f.database.jobs.find(sameJob.id)!;
      assert.equal(settled.state, 'succeeded', settled.error ?? '');
      row = f.database.workspaces.find(workspace.id)!;
      assert.equal(row.state, 'ready');
      assert.equal(row.opencode_session_id, null);
      // Two releases, two outcomes; the job row keeps the last attempt's session as the audit fact.
      const outcomes = f.jobEvents(sameJob.id)
        .filter(event => event.event_type === 'workspace_released')
        .map(event => (event.payload as { outcome: string }).outcome);
      assert.deepEqual(outcomes, ['retry_pending', 'succeeded']);
      assert.match(settled.opencode_session_id as string, /^ses_/);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      f.dispose();
    }
  });

test('a crashed attempt is never released: the row stays in_use, the cleanup keeps refusing it (rework B1)',
  { timeout: 60_000 }, async (t) => {
    const f = fixture('wb-oc-ws-release-crash-', t);
    try {
      const workspace = await f.prepare();
      // The attempt is under way: the job claimed with its lease, the session bound into the mapping row —
      // and then the worker dies, with no settlement and therefore no release.
      const { job } = f.database.jobs.enqueue({
        kind: 'opencode.run', projectId: f.project.id, idempotencyKey: 'oc-ws-crash-key',
        payload: { instruction: '永远等不到结算', workspaceId: workspace.id }, maxAttempts: 1,
      });
      f.database.jobs.claim('crashed-worker', { leaseMs: 60_000 });
      new WorkspaceManager(f.database).bindSession(workspace.id, 'ses_crash0000000000000000000', 'opencode-run');
      f.database.connection.prepare('UPDATE jobs SET lease_expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1_000).toISOString(), job.id);
      const [reclaimed] = f.database.jobs.reclaimExpired();
      // The reclaim lands the job at needs_attention (the budget was one) — and touches no workspace row.
      assert.equal(reclaimed.state, 'needs_attention');
      const row = f.database.workspaces.find(workspace.id)!;
      assert.equal(row.state, 'in_use');
      assert.equal(row.opencode_session_id, 'ses_crash0000000000000000000');
      // Cleanup keeps refusing even an explicitly confirmed removal: an unfinished execution is on the scene.
      const refused = new WorkspaceManager(f.database).cleanup(workspace.id, { confirm: true, actor: 'operator' });
      assert.equal(refused.removable, false);
      assert.ok(refused.blockers.includes('workspace_in_use'), JSON.stringify(refused.blockers));
      assert.equal(f.database.workspaces.find(workspace.id)!.state, 'needs_attention');
      assert.deepEqual(f.database.workspaces.events(workspace.id).map(event => event.action).slice(-2),
        ['cleanup_requested', 'cleanup_refused']);
    } finally { f.dispose(); }
  });
