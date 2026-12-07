import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import {
  WorkspaceManager, canonicalPath, createWorktreeDelegate, inside, workspaceCwdOf,
} from '../src/workspace-manager.ts';

/**
 * The workspace manager drives a real hulane-control MCP (the repository's own fake, behind the same command
 * seam production uses) against real git repositories in a temporary directory: a prepare creates a real git
 * worktree on disk, a check reads real symlinks and branches, a cleanup guards real uncommitted changes.
 */

const FAKE_HULANE = new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url).pathname;

interface Project {
  id: string; slug: string; root: string; itemId: string; ticket: string;
}

interface Fixture {
  dir: string;
  database: WorkbenchDatabase;
  projects: Project[];
  manager: WorkspaceManager;
  /** Registers one more project (a real git repository) with one execution work item. */
  addProject(slug: string, ticket: string): Project;
  dispose(): void;
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function fixture(prefix: string): Fixture {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const projects: Project[] = [];
  const manager = new WorkspaceManager(database, {
    hulaneCommand: [process.execPath, FAKE_HULANE],
    callTimeoutMs: 15_000,
    gitTimeoutMs: 10_000,
  });
  const fixtureObject: Fixture = {
    dir, database, projects, manager,
    addProject(slug: string, ticket: string): Project {
      const root = join(dir, slug);
      mkdirSync(root, { recursive: true });
      execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
      // A Hulane-managed repository ignores its own control directory (the repository's own .gitignore).
      writeFileSync(join(root, '.gitignore'), '.hulane/\n');
      writeFileSync(join(root, 'README.md'), `# ${slug}\n`);
      git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.');
      git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init');
      const project = database.projects.create({ slug, name: slug, repoRoot: realpathSync(root) });
      const req = database.requirements.create({
        requirementKey: ticket,
        content: {
          title: `多项目工作区 ${slug}`, background: '', goal: '', scope: '', priority: 'high', risk: '低',
          environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
        },
        actor: 'alice', summary: '初稿',
      });
      const versionId = database.requirements.versions(req.id).at(-1)!.id;
      const itemId = `b1b1b1b1-0000-4000-8000-${String(projects.length + 1).padStart(12, '0')}`;
      database.connection.prepare(`
        INSERT INTO work_items(id, project_id, requirement_version_id, external_key, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(itemId, project.id, versionId, `subtask-${slug}`, new Date().toISOString(), new Date().toISOString());
      const created: Project = { id: project.id, slug, root: realpathSync(root), itemId, ticket };
      projects.push(created);
      return created;
    },
    dispose() {
      database.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return fixtureObject;
}

/** Points the fake hulane MCP at seeded tickets (comma-separate several) for the duration of a test. */
function seed(t: TestContext, tickets: string, status: string, extra: NodeJS.ProcessEnv = {}): void {
  const saved: Array<[string, string | undefined]> = [];
  const set = (key: string, value: string | undefined): void => {
    saved.push([key, process.env[key]]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  const list = tickets.split(',').map(ticket => `${ticket}:${status}:1`).join(',');
  set('FAKE_HULANE_SEED', list);
  set('FAKE_HULANE_STORE', join(realpathSync(tmpdir()), `fake-hulane-store-${tickets.replace(/,/g, '-')}-${status}.json`));
  for (const [key, value] of Object.entries(extra)) set(key, value as string | undefined);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const storeTickets = (file: string): Array<Record<string, unknown>> =>
  existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Array<Record<string, unknown>> : [];

test('a prepare creates a real worktree through the Hulane capability and records its naming verbatim', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-wsm-prepare-');
  seed(t, 'REQ-951', 'ready');
  try {
    const p = f.addProject('cmdb', 'REQ-951');
    const base = git(p.root, 'rev-parse', 'HEAD');
    const row = await f.manager.prepare({ projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-951', actor: 'worker' });
    // The row is ready, the naming is Hulane's own, the worktree is real.
    assert.equal(row.state, 'ready');
    assert.equal(row.branch, 'hulane/req-951');
    assert.equal(row.worktree_path, join(p.root, '.hulane', 'worktrees', 'REQ-951'));
    assert.equal(row.base_sha, base);
    assert.match(row.head_sha as string, /^[0-9a-f]{40}$/);
    assert.equal(row.dirty, false);
    assert.ok(existsSync(join(p.root, '.hulane', 'worktrees', 'REQ-951', 'README.md')), 'the worktree holds the repository files');
    assert.equal(git(p.root, 'worktree', 'list').includes('REQ-951'), true, 'git knows the worktree');
    // The audit tells the whole prepare: started, Hulane's naming, the passing check.
    assert.deepEqual(f.database.workspaces.events(row.id).map(event => event.action),
      ['prepare_started', 'prepared', 'check_passed']);
    // Hulane moved its own ticket on (ready → planning), by itself; the workbench record only mirrors.
    const tickets = storeTickets(process.env.FAKE_HULANE_STORE as string);
    const ticket = tickets.find(item => item.id === 'REQ-951') as { status: string };
    assert.equal(ticket.status, 'planning');
    // A second prepare for the same work item is a conflict: one active workspace per work item.
    await assert.rejects(() => f.manager.prepare({
      projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-951', actor: 'worker',
    }), /已有一个活动工作区/);
  } finally { f.dispose(); }
});

test('a Hulane ticket that is not ready-and-approved is refused with a human-readable reason, audited, and never mutated', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-wsm-notready-');
  seed(t, 'REQ-952', 'waiting_approval');
  try {
    const p = f.addProject('cmdb', 'REQ-952');
    await assert.rejects(() => f.manager.prepare({
      projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-952', actor: 'worker',
    }), (error: unknown) => {
      assert.match((error as Error).message, /不满足创建前置/);
      assert.match((error as Error).message, /不会代改 Hulane 状态/);
      return true;
    });
    // The refusal is on the record: the row waits at needs_attention with the rejected audit…
    const [row] = f.database.workspaces.list(p.id);
    assert.equal(row.state, 'needs_attention');
    assert.deepEqual(f.database.workspaces.events(row.id).map(event => event.action), ['prepare_started', 'rejected']);
    assert.match(f.database.workspaces.events(row.id)[1]!.detail.reason as string, /不满足创建前置/);
    // …no half-initialized mapping claims a workspace (no naming was ever recorded)…
    assert.equal(row.worktree_path, null);
    // …Hulane was read, never written (the ticket stands where it stood)…
    const ticket = storeTickets(process.env.FAKE_HULANE_STORE as string).find(item => item.id === 'REQ-952');
    assert.equal((ticket as { status: string }).status, 'waiting_approval');
    // …and a blind retry cannot slip a second row past the refusal: cleanup must decide first.
    await assert.rejects(() => f.manager.prepare({
      projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-952', actor: 'worker',
    }), /已有一个活动工作区/);
  } finally { f.dispose(); }
});

test('a worktree path that already exists is a refused prepare, not a half-initialized row', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-wsm-path-taken-');
  seed(t, 'REQ-953', 'ready', { FAKE_HULANE_FAIL_WORKTREE: 'Worktree path already exists: /taken' });
  try {
    const p = f.addProject('cmdb', 'REQ-953');
    await assert.rejects(() => f.manager.prepare({
      projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-953', actor: 'worker',
    }), /Hulane 拒绝创建工作区.*already exists/);
    const [row] = f.database.workspaces.list(p.id);
    assert.equal(row.state, 'needs_attention');
    assert.equal(row.worktree_path, null);
    assert.deepEqual(f.database.workspaces.events(row.id).map(event => event.action),
      ['prepare_started', 'rejected']);
  } finally { f.dispose(); }
});

test('a worktree whose realpath escapes the repository root fails its check as symlink_escape', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-wsm-escape-');
  seed(t, 'REQ-954', 'ready');
  try {
    const p = f.addProject('cmdb', 'REQ-954');
    const row = await f.manager.prepare({ projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-954', actor: 'worker' });
    // The worktree directory becomes a symlink pointing out of the repository.
    rmSync(row.worktree_path as string, { recursive: true, force: true });
    const outside = join(f.dir, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, row.worktree_path as string, 'dir');
    const check = f.manager.check(row.id, 'test');
    assert.equal(check.ok, false);
    assert.deepEqual(check.classes, ['symlink_escape']);
    assert.equal(check.row.state, 'needs_attention');
    // The audit names the failure; nothing was repaired.
    assert.deepEqual(f.database.workspaces.events(row.id).map(event => event.action).at(-1), 'check_failed');
  } finally { f.dispose(); }
});

test('a worktree that resolves to the repository root itself is refused as repo_root', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-wsm-root-');
  seed(t, 'REQ-955', 'ready');
  try {
    const p = f.addProject('cmdb', 'REQ-955');
    const row = await f.manager.prepare({ projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-955', actor: 'worker' });
    rmSync(row.worktree_path as string, { recursive: true, force: true });
    symlinkSync(p.root, row.worktree_path as string, 'dir');
    const check = f.manager.check(row.id, 'test');
    assert.equal(check.ok, false);
    assert.deepEqual(check.classes, ['repo_root']);
    assert.equal(check.row.state, 'needs_attention');
  } finally { f.dispose(); }
});

test('a worktree sitting on a branch the mapping does not name is refused as branch_mismatch', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-wsm-branch-');
  seed(t, 'REQ-956', 'ready');
  try {
    const p = f.addProject('cmdb', 'REQ-956');
    const row = await f.manager.prepare({ projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-956', actor: 'worker' });
    git(row.worktree_path as string, 'checkout', '-q', '-b', 'someone-elses-branch');
    const check = f.manager.check(row.id, 'test');
    assert.equal(check.ok, false);
    assert.deepEqual(check.classes, ['branch_mismatch']);
    assert.equal(check.row.state, 'needs_attention');
    // The three refusals are independent classes: this one says branch, not symlink, not root.
    assert.equal(check.classes.includes('symlink_escape'), false);
    assert.equal(check.classes.includes('repo_root'), false);
  } finally { f.dispose(); }
});

test('three projects of one requirement prepare concurrently and land three distinct, mapped worktrees', { timeout: 120_000 }, async (t) => {
  const f = fixture('wb-wsm-three-');
  const tickets = ['REQ-957', 'REQ-958', 'REQ-959'];
  // One fake store seeds all three tickets: each project's prepare gets its own fake process, all reading
  // the same environment.
  seed(t, tickets.join(','), 'ready');
  try {
    const seeded = tickets.map(ticket => f.addProject(ticket.toLowerCase(), ticket));
    const rows = await Promise.all(seeded.map(project => f.manager.prepare({
      projectId: project.id, workItemId: project.itemId, hulaneWorkItemId: project.ticket, actor: 'worker',
    })));
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(row => row.state), ['ready', 'ready', 'ready']);
    // One mapping row per project, paths and branches pairwise distinct; each base is its own repository's HEAD.
    assert.equal(new Set(rows.map(row => row.worktree_path)).size, 3);
    assert.equal(new Set(rows.map(row => row.branch)).size, 3);
    for (const [index, project] of seeded.entries()) {
      assert.equal(rows[index]!.base_sha, git(project.root, 'rev-parse', 'HEAD'));
    }
    for (const project of seeded) {
      const worktrees = git(project.root, 'worktree', 'list');
      assert.ok(worktrees.includes(project.ticket), `${project.slug} got its worktree`);
      // The project's own checkout stands untouched on main, with a clean status.
      assert.equal(git(project.root, 'branch', '--show-current'), 'main');
      assert.equal(git(project.root, 'status', '--porcelain'), '');
    }
    assert.equal(f.database.workspaces.list().length, 3);
  } finally { f.dispose(); }
});

test('a crash leaves the scene standing: dirty work and unfinished runs refuse a cleanup until a person clears them', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-wsm-crash-');
  seed(t, 'REQ-954', 'ready');
  try {
    const p = f.addProject('cmdb', 'REQ-954');
    const row = await f.manager.prepare({ projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-954', actor: 'worker' });
    // The crashed session left uncommitted work in the worktree, and a run of the work item is still open.
    writeFileSync(join(row.worktree_path as string, 'WIP.md'), '未提交的半成品\n');
    const definition = f.database.workflows.createDefinition('crash-flow', {
      steps: [{ key: 'worktree', kind: 'worktree' }],
    }).definition;
    f.database.workflows.createRun(definition.id, p.itemId); // pending: an execution this removal would interrupt
    // Even a confirmed cleanup is refused: the work is worth more than the tidy row.
    const refused = f.manager.cleanup(row.id, { confirm: true, actor: 'operator' });
    assert.equal(refused.removable, false);
    assert.ok(refused.blockers.includes('workspace_dirty'), JSON.stringify(refused.blockers));
    assert.ok(refused.blockers.includes('unfinished_workflow_run'), JSON.stringify(refused.blockers));
    assert.equal(refused.row.state, 'needs_attention');
    assert.equal(refused.row.dirty, true);
    // The scene stands: the worktree and the uncommitted file are exactly where the crash left them.
    assert.equal(existsSync(join(row.worktree_path as string, 'WIP.md')), true);
    // The refusal is on the record.
    assert.deepEqual(f.database.workspaces.events(row.id).map(event => event.action).slice(-2),
      ['cleanup_requested', 'cleanup_refused']);
    // The person commits the half-work and lets the run settle (their choice, their hands); the blockers go.
    git(row.worktree_path as string, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.');
    git(row.worktree_path as string, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
      'commit', '-q', '-m', 'wip');
    f.database.connection.prepare(`UPDATE workflow_runs SET status = 'succeeded' WHERE work_item_id = ?`)
      .run(p.itemId);
    const removed = f.manager.cleanup(row.id, { confirm: true, actor: 'operator' });
    assert.equal(removed.removable, true);
    assert.equal(removed.row.state, 'removed');
    // The removal is audited; the on-disk worktree stays (its cleanup is Hulane's or the human's, not ours).
    assert.deepEqual(f.database.workspaces.events(row.id).map(event => event.action).at(-1), 'removed');
    assert.ok(existsSync(row.worktree_path as string));
  } finally { f.dispose(); }
});

test('workspaceCwdOf answers the checked worktree for a ready mapping and the repository root otherwise', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-wsm-cwd-');
  seed(t, 'REQ-956', 'ready');
  try {
    const p = f.addProject('cmdb', 'REQ-956');
    // No mapping: the frozen-template behaviour — the repository root.
    const unmapped = workspaceCwdOf(f.database, p.itemId, p.root);
    assert.equal(unmapped.cwd, p.root);
    assert.equal(unmapped.workspace, null);
    assert.deepEqual(unmapped.problems, []);
    const row = await f.manager.prepare({ projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-956', actor: 'worker' });
    const ready = workspaceCwdOf(f.database, p.itemId, p.root);
    assert.equal(ready.cwd, canonicalPath(row.worktree_path as string));
    assert.equal(ready.cwd.includes('.hulane/worktrees'), true);
    assert.deepEqual(ready.problems, []);
    // A mapping whose world moved: the root again, with the reason on the record.
    git(row.worktree_path as string, 'checkout', '-q', '-b', 'other');
    const broken = workspaceCwdOf(f.database, p.itemId, p.root);
    assert.equal(broken.cwd, p.root);
    assert.ok(broken.problems.some(problem => problem.includes('分支')), JSON.stringify(broken.problems));
    assert.equal(broken.workspace!.state, 'needs_attention');
  } finally { f.dispose(); }
});

test('the worktree delegate prepares through Hulane; a payload naming no ticket keeps the recorded settlement',
  { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-wsm-delegate-');
  seed(t, 'REQ-957', 'ready');
  try {
    const p = f.addProject('cmdb', 'REQ-957');
    const delegate = createWorktreeDelegate(f.database, { hulaneCommand: [process.execPath, FAKE_HULANE] });
    const signal = new AbortController().signal;
    // No ticket named: the recorded settlement every earlier release had — the Hulane template's own
    // worktree stage is exactly such a frozen step.
    const missing = await delegate(
      { key: 'worktree', kind: 'worktree', payload: { note: '协调记录' } },
      { runId: '00000000-0000-4000-8000-000000000000', repoRoot: p.root, signal });
    assert.deepEqual(missing, { outcome: 'succeeded', output: { recorded: { note: '协调记录' } } });
    assert.equal(f.database.workspaces.list().length, 0);
    // A named-but-malformed ticket is a real ask gone wrong: the step fails with a human-readable reason.
    const bad = await delegate(
      { key: 'worktree', kind: 'worktree', payload: { hulaneWorkItemId: 'not-a-ticket' } },
      { runId: '00000000-0000-4000-8000-000000000000', repoRoot: p.root, signal });
    assert.equal(bad.outcome, 'failed');
    assert.match(bad.error as string, /不合法/);
    assert.equal(f.database.workspaces.list().length, 0, 'a refused step opened no workspace row');
    // A real run and ticket prepare the workspace and name the row in the step output.
    const definition = f.database.workflows.createDefinition('wt-flow', {
      steps: [{ key: 'worktree', kind: 'worktree' }, { key: 'probe', kind: 'code', dependsOn: ['worktree'], payload: { command: 'pwd' }, timeoutMs: 30_000 }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, p.itemId);
    const prepared = await delegate(
      { key: 'worktree', kind: 'worktree', payload: { hulaneWorkItemId: p.ticket } },
      { runId: run.id, repoRoot: p.root, signal });
    assert.equal(prepared.outcome, 'succeeded');
    const output = (prepared as { output: Record<string, unknown> }).output;
    assert.equal(output.state, 'ready');
    assert.equal(output.hulane_work_item_id, p.ticket);
    assert.equal(f.database.workspaces.find(output.workspace_id as string)!.work_item_id, p.itemId);
  } finally { f.dispose(); }
});

test('a check of a still-unnamed preparing row reports the fact but leaves the prepare its row (rework C1)', { timeout: 60_000 }, async (t) => {
  const f = fixture('wb-wsm-unnamed-');
  try {
    const p = f.addProject('cmdb', 'REQ-954');
    // The window a prepare owns: the row exists (so refusals are auditable) but Hulane has not named the
    // worktree yet. A status read (GET /api/workspaces/:id runs a real check) lands inside that window.
    const row = f.database.workspaces.create({
      projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-954', repoRoot: p.root, actor: 'worker',
    });
    assert.equal(row.state, 'preparing');
    assert.equal(row.worktree_path, null);
    const raced = f.manager.check(row.id, 'operator-api');
    assert.equal(raced.ok, false);
    assert.deepEqual(raced.classes, ['not_prepared']);
    assert.equal(raced.row.state, 'preparing', 'the check reports, it does not demote a prepare in flight');
    // The prepare therefore still records Hulane's naming: before the fix, the raced check had already
    // thrown WorkspaceStateError here and rejected the whole prepare.
    f.database.workspaces.recordPrepared(row.id, {
      worktreePath: join(p.root, '.hulane', 'worktrees', 'REQ-954'),
      branch: 'hulane/req-954', baseSha: git(p.root, 'rev-parse', 'HEAD'), headSha: git(p.root, 'rev-parse', 'HEAD'),
    }, 'worker');
    assert.deepEqual(f.database.workspaces.events(row.id).map(event => event.action),
      ['prepare_started', 'check_failed', 'prepared']);
  } finally { f.dispose(); }
});

test('a check racing a prepare in flight never rejects the prepare; the run still lands ready (rework C1)',
  { timeout: 90_000 }, async (t) => {
  const f = fixture('wb-wsm-race-');
  seed(t, 'REQ-954', 'ready');
  try {
    const p = f.addProject('cmdb', 'REQ-954');
    const preparePromise = f.manager.prepare({
      projectId: p.id, workItemId: p.itemId, hulaneWorkItemId: 'REQ-954', actor: 'worker',
    });
    // Fire a real check the moment the prepare's row appears — inside the Hulane round-trip window.
    let raced: { ok: boolean; state: string } | null = null;
    for (let attempt = 0; attempt < 400 && raced === null; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 5));
      const row = f.database.workspaces.list(p.id)[0];
      if (row !== undefined && row.state === 'preparing' && row.worktree_path === null) {
        const midFlight = f.manager.check(row.id, 'operator-api');
        raced = { ok: midFlight.ok, state: midFlight.row.state };
      }
    }
    const row = await preparePromise;
    // The prepare survives its own status reads and lands ready with the passing check last.
    assert.equal(row.state, 'ready');
    assert.deepEqual(f.database.workspaces.events(row.id).map(event => event.action).at(-1), 'check_passed');
    if (raced !== null) {
      assert.equal(raced.ok, false, 'the mid-flight check honestly reported nothing to check yet');
      assert.equal(raced.state, 'preparing', 'and the row stayed with its prepare');
    }
  } finally { f.dispose(); }
});

test('canonicalPath and inside resolve symlinks the way the guard does', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-wsm-canonical-'));
  try {
    const root = join(dir, 'repo');
    mkdirSync(join(root, 'deep'), { recursive: true });
    const outside = join(dir, 'elsewhere');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(root, 'deep', 'link'), 'dir');
    // A symlinked component resolves to where it really points.
    assert.equal(canonicalPath(join(root, 'deep', 'link')), realpathSync(outside));
    // Inside/outside is decided on resolved paths, not names.
    assert.equal(inside(root, join(root, 'deep', 'file')), true);
    assert.equal(inside(root, outside), false);
    assert.equal(inside(root, root), true);
    // A non-existing tail hangs off the deepest real ancestor.
    assert.equal(canonicalPath(join(root, 'deep', 'file')), join(realpathSync(join(root, 'deep')), 'file'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
