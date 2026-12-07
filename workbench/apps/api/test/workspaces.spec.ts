import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';
import { WorkspaceManager } from '@hulane/workbench-worker';

/**
 * The workspace status API of WB-017: a status read is a real fail-closed check, a cleanup is guarded (dirty
 * → 409 even when confirmed), the errors map to 400/404/409, and the operator surface echoes the full
 * worktree path (D3) without ever carrying a credential.
 */

const FAKE_HULANE = new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url).pathname;

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

interface Fixture {
  dir: string;
  database: WorkbenchDatabase;
  project: { id: string; itemId: string; root: string };
  manager: WorkspaceManager;
  call(method: 'GET' | 'POST', url: string, payload?: unknown): Promise<{
    status: number; json: <T = any>() => T; body: string;
  }>;
  prepare(): Promise<{ id: string; worktreePath: string; branch: string }>;
  dispose(): Promise<void>;
}

function fixture(prefix: string, ticket: string): Fixture {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database });
  const root = join(temp, 'cmdb');
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
  writeFileSync(join(root, '.gitignore'), '.hulane/\n');
  writeFileSync(join(root, 'README.md'), '# cmdb\n');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init');
  const project = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(root) });
  const req = database.requirements.create({
    requirementKey: ticket,
    content: {
      title: '工作区状态 API', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(req.id).at(-1)!.id;
  const itemId = 'b1b1b1b1-0000-4000-8000-000000000001';
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, created_at, updated_at)
    VALUES (?, ?, ?, 'subtask-api-ws', ?, ?)
  `).run(itemId, project.id, versionId, new Date().toISOString(), new Date().toISOString());
  const manager = new WorkspaceManager(database, { hulaneCommand: [process.execPath, FAKE_HULANE] });
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const response = await app.inject({
      method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    return { status: response.statusCode, json: <T = any>() => response.json() as T, body: response.body };
  };
  return {
    dir: temp, database, project: { id: project.id, itemId, root: realpathSync(root) }, manager, call,
    prepare: async () => {
      const row = await manager.prepare({
        projectId: project.id, workItemId: itemId, hulaneWorkItemId: ticket, actor: 'worker',
      });
      return { id: row.id, worktreePath: row.worktree_path as string, branch: row.branch as string };
    },
    dispose: async () => { await app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

test('a status read checks the world and answers the full mapping row with its check', { timeout: 60_000 }, async (t) => {
  process.env.FAKE_HULANE_SEED = 'REQ-965:ready:1';
  t.after(() => { delete process.env.FAKE_HULANE_SEED; });
  const f = fixture('wb-ws-api-status-', 'REQ-965');
  try {
    const workspace = await f.prepare();
    const ok = await f.call('GET', `/api/workspaces/${workspace.id}`);
    assert.equal(ok.status, 200);
    const row = ok.json().workspace as { id: string; state: string; worktree_path: string; dirty: boolean };
    assert.equal(row.state, 'ready');
    // The operator surface echoes the full worktree path (the D3 ruling) and the mapping's own branch.
    assert.equal(row.worktree_path, workspace.worktreePath);
    assert.equal(ok.json().check.ok, true);
    // The status read was a real check: it left its audit on the row.
    assert.deepEqual(f.database.workspaces.events(workspace.id).map(event => event.action).at(-1), 'check_passed');
    // A broken world turns the same read into an honest needs_attention with the reasons.
    git(workspace.worktreePath, 'checkout', '-q', '-b', 'foreign');
    const broken = await f.call('GET', `/api/workspaces/${workspace.id}`);
    assert.equal(broken.status, 200);
    assert.equal((broken.json().workspace as { state: string }).state, 'needs_attention');
    assert.match((broken.json().check.problems as string[])[0], /分支/);
  } finally { await f.dispose(); }
});

test('a dirty workspace refuses a confirmed cleanup with 409, then removal lands only after the person clears it',
  { timeout: 60_000 }, async (t) => {
    process.env.FAKE_HULANE_SEED = 'REQ-966:ready:1';
    t.after(() => { delete process.env.FAKE_HULANE_SEED; });
    const f = fixture('wb-ws-api-cleanup-', 'REQ-966');
    try {
      const workspace = await f.prepare();
      writeFileSync(join(workspace.worktreePath, 'WIP.md'), '未提交\n');
      // Even confirmed, dirty is refused: 409 with the blocker named, the row waiting.
      const refused = await f.call('POST', `/api/workspaces/${workspace.id}/cleanup`, { confirm: true, actor: 'operator' });
      assert.equal(refused.status, 409);
      assert.equal(refused.json().reason, 'cleanup_refused');
      assert.ok((refused.json().blockers as string[]).includes('workspace_dirty'));
      assert.equal((refused.json().workspace as { state: string }).state, 'needs_attention');
      assert.equal((refused.json().workspace as { dirty: boolean }).dirty, true);
      // The scene stands: the uncommitted file is exactly where it was.
      const { existsSync } = await import('node:fs');
      assert.equal(existsSync(join(workspace.worktreePath, 'WIP.md')), true);
      // The refusal is audited.
      assert.ok(f.database.workspaces.events(workspace.id).map(event => event.action).includes('cleanup_refused'));
      // The person clears the work; the confirmed cleanup removes the row and lands the audit.
      git(workspace.worktreePath, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.');
      git(workspace.worktreePath, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
        'commit', '-q', '-m', 'wip');
      const removed = await f.call('POST', `/api/workspaces/${workspace.id}/cleanup`, { confirm: true, actor: 'operator' });
      assert.equal(removed.status, 200);
      assert.equal(removed.json().removed, true);
      assert.equal((removed.json().workspace as { state: string }).state, 'removed');
      assert.equal(f.database.workspaces.events(workspace.id).map(event => event.action).at(-1), 'removed');
      // A cleanup on a removed row is a 409 too.
      const again = await f.call('POST', `/api/workspaces/${workspace.id}/cleanup`, { confirm: true, actor: 'operator' });
      assert.equal(again.status, 409);
    } finally { await f.dispose(); }
  });

test('a cleanup without confirm is a dry run that names its blockers without moving anything', { timeout: 60_000 }, async (t) => {
  process.env.FAKE_HULANE_SEED = 'REQ-967:ready:1';
  t.after(() => { delete process.env.FAKE_HULANE_SEED; });
  const f = fixture('wb-ws-api-dry-', 'REQ-967');
  try {
    const workspace = await f.prepare();
    const dry = await f.call('POST', `/api/workspaces/${workspace.id}/cleanup`, { actor: 'operator' });
    assert.equal(dry.status, 200);
    assert.equal(dry.json().removed, false);
    assert.equal(dry.json().removable, true);
    assert.deepEqual(dry.json().blockers, []);
    assert.equal(dry.json().workspace.state, 'ready');
    assert.equal((dry.json().workspace as { state: string }).state, 'ready');
    // The ask itself is on the record; nothing else moved.
    assert.ok(f.database.workspaces.events(workspace.id).map(event => event.action).includes('cleanup_requested'));
    assert.deepEqual(f.database.workspaces.events(workspace.id).map(event => event.action),
      ['prepare_started', 'prepared', 'check_passed', 'cleanup_requested']);
  } finally { await f.dispose(); }
});

test('the workspace routes map their errors 400/404/409 and leak no credential', { timeout: 60_000 }, async (t) => {
  process.env.FAKE_HULANE_SEED = 'REQ-968:ready:1';
  t.after(() => { delete process.env.FAKE_HULANE_SEED; });
  const f = fixture('wb-ws-api-errors-', 'REQ-968');
  try {
    const workspace = await f.prepare();
    // 400: malformed ids and bodies.
    assert.equal((await f.call('GET', '/api/workspaces/not-a-uuid')).status, 400);
    assert.equal((await f.call('POST', '/api/workspaces/not-a-uuid/cleanup', { actor: 'op' })).status, 400);
    assert.equal((await f.call('POST', `/api/workspaces/${workspace.id}/cleanup`, {})).status, 400);
    assert.equal((await f.call('GET', '/api/workspaces?projectId=nope')).status, 400);
    // 404: unknown workspace, unknown project.
    assert.equal((await f.call('GET', '/api/workspaces/a1a1a1a1-0000-4000-8000-000000000009')).status, 404);
    assert.equal((await f.call('GET', `/api/workspaces/${workspace.id}/cleanup`)).status, 404);
    assert.equal((await f.call('GET', `/api/workspaces?projectId=a1a1a1a1-0000-4000-8000-000000000009`)).status, 404);
    // 409: a removed row asked for a check-flavoured read is refused as state, not 500.
    f.database.workspaces.markRemoved(workspace.id, 'operator');
    const removed = await f.call('POST', `/api/workspaces/${workspace.id}/cleanup`, { confirm: true, actor: 'operator' });
    assert.equal(removed.status, 409);
    assert.equal(removed.json().reason, 'cleanup_refused');
    // The list answers rows and echoes the full path, as the operator surface may.
    const list = await f.call('GET', '/api/workspaces');
    assert.equal(list.status, 200);
    const rows = list.json().workspaces as Array<{ worktree_path: string | null }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.worktree_path, workspace.worktreePath);
    // No credential anywhere in any answer above: the workspace surface has none to give.
    for (const text of [list.body, removed.body]) {
      assert.equal(/password|secret|token|credential/i.test(text), false, text.slice(0, 200));
    }
  } finally { await f.dispose(); }
});
