import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';
import { WorkspaceManager } from '@hulane/workbench-worker';
import { fixturePrefix } from './fixture-prefix.js';

/**
 * The read-only code evidence API of WB-020: per-worktree Git facts are collected with read-only commands
 * only, the PR dimension degrades fail-closed through the fake hulane-control, the five delivery states are
 * distinguishable (and an unpushed head never reports pushed — the D4 ruling), a moved head or a rebased base
 * is annotated with both sides, evidence requests leave the repositories and the workspace audit untouched,
 * and the errors map 400/404 without ever carrying a credential.
 */

const FAKE_HULANE = new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url).pathname;

const GIT_AUTHOR = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function commitAll(root: string, message: string): string {
  git(root, ...GIT_AUTHOR, 'add', '-A');
  return git(root, ...GIT_AUTHOR, 'commit', '-q', '-m', message);
}

interface EvidenceRow {
  work_item_id: string;
  project_slug: string;
  workspace_id: string | null;
  delivery_status: string;
  ci_failed: boolean;
  recorded_head_sha: string | null;
  inconsistencies: Array<{ kind: string; base_sha: string | null;
    actual_head_sha: string | null; recorded_head_sha: string | null }>;
  evidence_error: string | null;
  evidence: {
    worktree_path: string; branch: string | null; base_sha: string | null; actual_head_sha: string | null;
    dirty: boolean; upstream_branch: string | null; upstream_tip_sha: string | null;
    base_in_history: boolean | null; remote_url: string | null;
    diff: { files_changed: number; insertions: number; deletions: number; fresh_at: string } | null;
    file_changes: Array<{ path: string; added: number; deleted: number; binary: boolean }>;
    commits: Array<{ sha: string; subject: string; author_name: string; committed_at: string }>;
    fresh_at: Record<string, string>; collected_at: string;
  } | null;
  pr: { channel: string; pr_number: number | null; merged: boolean; checks: string | null; reason: string | null };
  runs: Array<{ run_id: string; status: string; events_path: string }>;
}

interface Fixture {
  dir: string;
  database: WorkbenchDatabase;
  projects: Array<{ id: string; slug: string; root: string; itemId: string; ticket: string }>;
  requirementId: string;
  manager: WorkspaceManager;
  call(method: 'GET' | 'POST', url: string, payload?: unknown): Promise<{
    status: number; json: <T = any>() => T; body: string;
  }>;
  evidenceOf(url: string): Promise<{ status: number; rows: EvidenceRow[]; body: string; collectedAt: string }>;
  prepare(projectIndex: number): Promise<{ id: string; worktreePath: string; branch: string; baseSha: string }>;
  dispose(): Promise<void>;
}

/** One fixture: `slugs.length` real repositories, one requirement, one execution work item per repository. */
function fixture(prefix: string, slugs: readonly string[], tickets: readonly string[],
  options: { callTimeoutMs?: number } = {}): Fixture {
  const temp = mkdtempSync(fixturePrefix(prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({
    database,
    evidence: {
      command: [process.execPath, FAKE_HULANE],
      ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
    },
  });
  const req = database.requirements.create({
    requirementKey: 'REQ-961',
    content: {
      title: '代码证据聚合', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: '证据各归其位' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const requirementId = req.id;
  const versionId = database.requirements.versions(requirementId).at(-1)!.id;
  const projects = slugs.map((slug, index) => {
    const root = join(temp, slug);
    mkdirSync(root, { recursive: true });
    execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root], { cwd: temp });
    // Repo-level identity (BUG-23): CI runners carry no global user.name/user.email, and a worktree
    // shares its parent repository's config, so every fixture commit and rebase resolves it from here.
    git(root, 'config', 'user.name', 't');
    git(root, 'config', 'user.email', 't@example.invalid');
    writeFileSync(join(root, '.gitignore'), '.hulane/\n');
    writeFileSync(join(root, 'README.md'), `# ${slug}\n`);
    commitAll(root, 'init');
    const registered = database.projects.create({ slug, name: slug.toUpperCase(), repoRoot: realpathSync(root) });
    const itemId = `b1b1b1b1-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, created_at, updated_at)
      VALUES (?, ?, ?, 'subtask-evidence', ?, ?)
    `).run(itemId, registered.id, versionId, new Date().toISOString(), new Date().toISOString());
    return { id: registered.id, slug, root: realpathSync(root), itemId, ticket: tickets[index]! };
  });
  const manager = new WorkspaceManager(database, {
    hulaneCommand: [process.execPath, FAKE_HULANE], callTimeoutMs: 5_000,
  });
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const response = await app.inject({
      method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    return { status: response.statusCode, json: <T = any>() => response.json() as T, body: response.body };
  };
  const evidenceOf = async (url: string) => {
    const answer = await call('GET', url);
    const payload = answer.json() as { collected_at: string; work_item?: EvidenceRow; work_items?: EvidenceRow[] };
    return {
      status: answer.status, body: answer.body, collectedAt: payload.collected_at,
      rows: payload.work_item !== undefined ? [payload.work_item] : (payload.work_items ?? []),
    };
  };
  return {
    dir: temp, database, projects, requirementId, manager, call, evidenceOf,
    prepare: async (projectIndex: number) => {
      const project = projects[projectIndex]!;
      const row = await manager.prepare({
        projectId: project.id, workItemId: project.itemId, hulaneWorkItemId: project.ticket, actor: 'worker',
      });
      return {
        id: row.id, worktreePath: row.worktree_path as string,
        branch: row.branch as string, baseSha: row.base_sha as string,
      };
    },
    dispose: async () => { await app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

test('three repositories answer evidence each their own: diff stats, commits, branch and path never mix',
  { timeout: 120_000 }, async (t) => {
    process.env.FAKE_HULANE_SEED = 'REQ-961:ready:1,REQ-962:ready:1,REQ-963:ready:1';
    t.after(() => { delete process.env.FAKE_HULANE_SEED; });
    const f = fixture('wb-ev-three-', ['cmdb', 'automation', 'monitoring'],
      ['REQ-961', 'REQ-962', 'REQ-963']);
    try {
      const prepared = [];
      for (let index = 0; index < 3; index++) {
        const workspace = await f.prepare(index);
        writeFileSync(join(workspace.worktreePath, `change-${index}.ts`), `export const n = ${index + 1};\n`);
        commitAll(workspace.worktreePath, `work in ${f.projects[index]!.slug}`);
        prepared.push(workspace);
      }
      const answer = await f.evidenceOf(`/api/evidence/requirements/${f.requirementId}`);
      assert.equal(answer.status, 200);
      assert.equal(answer.rows.length, 3);
      // Each row belongs to exactly one project and carries exactly that project's facts.
      const byslug = new Map(answer.rows.map(row => [row.project_slug, row]));
      assert.deepEqual([...byslug.keys()].sort(), ['automation', 'cmdb', 'monitoring']);
      for (const [index, project] of f.projects.entries()) {
        const row = byslug.get(project.slug)!;
        assert.equal(row.delivery_status, 'committed'); // a commit exists, no upstream: honestly not pushed
        assert.equal(row.evidence!.branch, prepared[index]!.branch);
        assert.equal(row.evidence!.worktree_path, prepared[index]!.worktreePath);
        assert.equal(row.evidence!.base_sha, prepared[index]!.baseSha);
        assert.equal(row.evidence!.diff!.files_changed, 1);
        assert.equal(row.evidence!.file_changes[0]!.path, `change-${index}.ts`);
        assert.deepEqual(row.evidence!.commits.map(commit => commit.subject),
          [`work in ${project.slug}`]);
        assert.equal(row.evidence!.remote_url, null); // no origin configured: no remote claimed either
        assert.ok(row.evidence!.fresh_at.diff);
        assert.ok(row.evidence!.collected_at);
        assert.equal(row.pr.channel, 'none'); // the ticket answered, no pr_number: 无 PR
        assert.ok(row.pr.reason!.includes('pr_number'));
        assert.equal(row.ci_failed, false);
      }
      // The three rows' commit SHAs never cross: one project's work never appears in another's evidence.
      const shas = answer.rows.map(row => row.evidence!.commits.map(commit => commit.sha).join(','));
      for (const row of answer.rows) {
        for (const sha of row.evidence!.commits) {
          assert.equal(shas.filter(other => other.includes(sha.sha)).length, 1);
        }
      }
      // The read-only red line: refs, status and the workspace audit are exactly what they were.
      for (const project of f.projects) {
        const before = `${git(project.root, 'rev-parse', 'HEAD')}|${git(project.root, 'status', '--porcelain')}`;
        const auditBefore = f.database.workspaces
          .events(f.database.workspaces.list().find(row => row.project_id === project.id)!.id)
          .map(event => event.action).join(',');
        await f.evidenceOf(`/api/evidence/requirements/${f.requirementId}?projectId=${project.id}`);
        assert.equal(`${git(project.root, 'rev-parse', 'HEAD')}|${git(project.root, 'status', '--porcelain')}`, before);
        const auditAfter = f.database.workspaces
          .events(f.database.workspaces.list().find(row => row.project_id === project.id)!.id)
          .map(event => event.action).join(',');
        assert.equal(auditAfter, auditBefore);
      }
    } finally { await f.dispose(); }
  });

test('the five delivery states are distinguishable and ci_failed only rides a failed ticket', { timeout: 240_000 },
  async (t) => {
    process.env.FAKE_HULANE_SEED =
      'REQ-961:ready:1,REQ-962:ready:1,REQ-963:ready:1,REQ-964:ready:1,REQ-965:ready:1';
    process.env.FAKE_HULANE_STATUS_FIELDS = JSON.stringify({
      'REQ-964': { pr_number: 12, pr_checks: 'failed', github_pr_url: 'https://github.com/example/repo/pull/12' },
      'REQ-962': { pr_checks: 'passed' },
      'REQ-965': { pr_number: 13, merged_sha: 'a'.repeat(40), status: 'done' },
    });
    t.after(() => {
      delete process.env.FAKE_HULANE_SEED;
      delete process.env.FAKE_HULANE_STATUS_FIELDS;
    });
    const f = fixture('wb-ev-states-', ['cmdb', 'automation', 'monitoring', 'inventory', 'billing'],
      ['REQ-961', 'REQ-962', 'REQ-963', 'REQ-964', 'REQ-965']);
    try {
      for (let index = 0; index < 5; index++) {
        const workspace = await f.prepare(index);
        writeFileSync(join(workspace.worktreePath, `w${index}.ts`), `export const n = ${index};\n`);
      }
      const pathOf = (index: number) =>
        f.database.workspaces.list().find(row => row.work_item_id === f.projects[index]!.itemId)!
          .worktree_path as string;
      // uncommitted: REQ-961 keeps its dirt.
      // committed (D4): REQ-962 commits with no upstream — honestly 未推送, never pushed.
      commitAll(pathOf(1), 'committed work');
      // pushed: REQ-963 pushes its branch to a local bare origin and tracks it.
      const bare = join(f.dir, 'origin-monitoring.git');
      execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare], { cwd: f.dir });
      git(pathOf(2), 'remote', 'add', 'origin', bare);
      commitAll(pathOf(2), 'pushed work');
      git(pathOf(2), 'push', '-q', '-u', 'origin', 'hulane/req-963');
      // REQ-964 commits too; its ticket carries an open PR with failed checks.
      commitAll(pathOf(3), 'pr work');
      // REQ-965's ticket is merged: the merged_sha/status overlay decides, not the worktree.

      const answer = await f.evidenceOf(`/api/evidence/requirements/${f.requirementId}`);
      assert.equal(answer.status, 200);
      const byslug = new Map(answer.rows.map(row => [row.project_slug, row]));
      assert.equal(byslug.get('cmdb')!.delivery_status, 'uncommitted');
      assert.equal(byslug.get('automation')!.delivery_status, 'committed');
      assert.equal(byslug.get('automation')!.evidence!.upstream_tip_sha, null); // D4: no upstream, honest
      assert.equal(byslug.get('monitoring')!.delivery_status, 'pushed');
      assert.equal(byslug.get('monitoring')!.evidence!.upstream_tip_sha,
        byslug.get('monitoring')!.evidence!.actual_head_sha);
      assert.equal(byslug.get('inventory')!.delivery_status, 'pr_opened');
      assert.equal(byslug.get('inventory')!.pr.pr_number, 12);
      assert.equal(byslug.get('billing')!.delivery_status, 'pr_merged');
      assert.equal(byslug.get('billing')!.pr.merged, true);
      // ci_failed is only the ticket's own pr_checks=failed, never inferred from anything else.
      assert.equal(byslug.get('inventory')!.ci_failed, true);
      assert.equal(byslug.get('automation')!.ci_failed, false);
      assert.equal(byslug.get('billing')!.ci_failed, false);
    } finally { await f.dispose(); }
  });

test('an unreachable hulane-control degrades the PR dimension to unknown with the reason, HTTP 200 intact',
  { timeout: 60_000 }, async (t) => {
    process.env.FAKE_HULANE_SEED = 'REQ-961:ready:1';
    t.after(() => {
      delete process.env.FAKE_HULANE_SEED;
      delete process.env.FAKE_HULANE_HANG_TOOL;
    });
    const f = fixture('wb-ev-hang-', ['cmdb'], ['REQ-961'], { callTimeoutMs: 1200 });
    try {
      await f.prepare(0);
      // The hang is switched on only for the evidence read: the evidence service has not spawned its own
      // hulane client yet, so its fresh server inherits the hang while the manager's prepared one is done.
      process.env.FAKE_HULANE_HANG_TOOL = 'hulane_status';
      const answer = await f.evidenceOf(`/api/evidence/work-items/${f.projects[0]!.itemId}`);
      assert.equal(answer.status, 200); // the degradation is a normal answer, not an error
      const row = answer.rows[0]!;
      assert.equal(row.pr.channel, 'unknown');
      assert.ok(row.pr.reason!.length > 0);
      // The local Git facts are untouched by the far side's failure.
      assert.equal(row.evidence!.branch, 'hulane/req-961');
      assert.ok(row.evidence!.worktree_path.length > 0);
      assert.equal(row.ci_failed, false); // an unknown is never annotated as failed
      // And the "we cannot say" and "there is none" shapes stay distinguishable.
      assert.notEqual(row.pr.channel, 'none');
    } finally { await f.dispose(); }
  });

test('a head that advances recomputes the evidence: the cached snapshot gives way to the new head',
  { timeout: 60_000 }, async (t) => {
    process.env.FAKE_HULANE_SEED = 'REQ-961:ready:1';
    t.after(() => { delete process.env.FAKE_HULANE_SEED; });
    const f = fixture('wb-ev-cache-', ['cmdb'], ['REQ-961']);
    try {
      const workspace = await f.prepare(0);
      const itemId = f.projects[0]!.itemId;
      const first = await f.evidenceOf(`/api/evidence/work-items/${itemId}`);
      assert.equal(first.rows[0]!.evidence!.commits.length, 0); // empty change set: zero commits, zero diff
      assert.equal(first.rows[0]!.evidence!.diff!.files_changed, 0);
      const again = await f.evidenceOf(`/api/evidence/work-items/${itemId}`);
      // The cache key (path, base, head, upstream, dirty) held: the same snapshot is served again.
      assert.equal(again.rows[0]!.evidence!.collected_at, first.rows[0]!.evidence!.collected_at);
      // The head advances; the key changes and the answer follows the new head.
      writeFileSync(join(workspace.worktreePath, 'second.ts'), 'export const n = 2;\n');
      commitAll(workspace.worktreePath, 'second commit');
      writeFileSync(join(workspace.worktreePath, 'third.ts'), 'export const n = 3;\n');
      commitAll(workspace.worktreePath, 'third commit');
      const third = await f.evidenceOf(`/api/evidence/work-items/${itemId}`);
      assert.equal(third.rows[0]!.evidence!.commits.length, 2);
      assert.equal(third.rows[0]!.evidence!.commits[0]!.subject, 'third commit');
      assert.equal(third.rows[0]!.evidence!.diff!.files_changed, 2);
      assert.notEqual(third.rows[0]!.evidence!.collected_at, first.rows[0]!.evidence!.collected_at);
      assert.notEqual(third.rows[0]!.evidence!.fresh_at.commits, first.rows[0]!.evidence!.fresh_at.commits);
    } finally { await f.dispose(); }
  });

test('a rebase that removes the base from the history is annotated, and both sides keep their SHAs',
  { timeout: 60_000 }, async (t) => {
    process.env.FAKE_HULANE_SEED = 'REQ-961:ready:1';
    t.after(() => { delete process.env.FAKE_HULANE_SEED; });
    const f = fixture('wb-ev-rebase-', ['cmdb'], ['REQ-961']);
    try {
      const workspace = await f.prepare(0);
      const row = f.database.workspaces.find(workspace.id)!;
      assert.equal(row.head_sha, workspace.baseSha);
      // One local commit, then the base commit itself is rewritten under the branch (amend = new root SHA,
      // with a forced committer date so the rewrite cannot land on the same second and keep the old SHA)
      // and the branch rebases onto the new line: the recorded base no longer is an ancestor of the new head.
      writeFileSync(join(workspace.worktreePath, 'w.ts'), 'export const n = 1;\n');
      commitAll(workspace.worktreePath, 'local work');
      execFileSync('git', [...GIT_AUTHOR, 'commit', '--amend', '--no-edit'], {
        cwd: f.projects[0]!.root, encoding: 'utf8',
        env: { ...process.env, GIT_COMMITTER_DATE: '2026-12-08T00:00:00+00:00' },
      });
      git(workspace.worktreePath, ...GIT_AUTHOR, 'rebase', 'main');
      const answer = await f.evidenceOf(`/api/evidence/work-items/${f.projects[0]!.itemId}`);
      const kinds = answer.rows[0]!.inconsistencies.map(entry => entry.kind);
      assert.ok(kinds.includes('base_rebased'), JSON.stringify(answer.rows[0]!.inconsistencies));
      const rebased = answer.rows[0]!.inconsistencies.find(entry => entry.kind === 'base_rebased')!;
      assert.equal(rebased.base_sha, workspace.baseSha); // the base, as recorded
      assert.equal(rebased.actual_head_sha, answer.rows[0]!.evidence!.actual_head_sha);
      assert.notEqual(rebased.base_sha, rebased.actual_head_sha);
      // The row's stale head is annotated too — both annotations, never a silent pick.
      assert.ok(kinds.includes('head_mismatch'));
      const mismatch = answer.rows[0]!.inconsistencies.find(entry => entry.kind === 'head_mismatch')!;
      assert.equal(mismatch.recorded_head_sha, workspace.baseSha);
      assert.equal(mismatch.actual_head_sha, answer.rows[0]!.evidence!.actual_head_sha);
      // and base_in_history says false — the fact itself, not a guess.
      assert.equal(answer.rows[0]!.evidence!.base_in_history, false);
    } finally { await f.dispose(); }
  });

test('a stored head_sha that disagrees with the real HEAD is annotated with both values, never silently chosen',
  { timeout: 60_000 }, async (t) => {
    process.env.FAKE_HULANE_SEED = 'REQ-961:ready:1';
    t.after(() => { delete process.env.FAKE_HULANE_SEED; });
    const f = fixture('wb-ev-mismatch-', ['cmdb'], ['REQ-961']);
    try {
      const workspace = await f.prepare(0);
      writeFileSync(join(workspace.worktreePath, 'w.ts'), 'export const n = 1;\n');
      commitAll(workspace.worktreePath, 'one more commit');
      const answer = await f.evidenceOf(`/api/evidence/work-items/${f.projects[0]!.itemId}`);
      const row = answer.rows[0]!;
      assert.deepEqual(row.inconsistencies.map(entry => entry.kind), ['head_mismatch']);
      assert.equal(row.recorded_head_sha, workspace.baseSha); // what the row claims
      assert.equal(row.inconsistencies[0]!.actual_head_sha, row.evidence!.actual_head_sha);
      assert.notEqual(row.recorded_head_sha, row.inconsistencies[0]!.actual_head_sha);
    } finally { await f.dispose(); }
  });

test('evidence errors map 400/404, credentials never reach a response, and remotes come back redacted',
  { timeout: 60_000 }, async (t) => {
    process.env.FAKE_HULANE_SEED = 'REQ-961:ready:1';
    t.after(() => { delete process.env.FAKE_HULANE_SEED; });
    const f = fixture('wb-ev-errors-', ['cmdb'], ['REQ-961']);
    try {
      await f.prepare(0);
      // The repository's own origin carries a token; the evidence answer must not carry it anywhere.
      git(f.projects[0]!.root, 'remote', 'add', 'origin', 'https://user:token123@example.com/owner/repo.git');
      const withRemote = await f.evidenceOf(`/api/evidence/work-items/${f.projects[0]!.itemId}`);
      assert.equal(withRemote.rows[0]!.evidence!.remote_url, 'https://example.com/owner/repo.git');
      // 400: malformed identifiers of every shape.
      assert.equal((await f.call('GET', '/api/evidence/work-items/not-a-uuid')).status, 400);
      assert.equal((await f.call('GET', '/api/evidence/projects/not-a-uuid')).status, 400);
      assert.equal((await f.call('GET', `/api/evidence/requirements/${f.requirementId}?projectId=nope`)).status, 400);
      // 404: unknown work item, project and requirement.
      assert.equal((await f.call('GET', '/api/evidence/work-items/b1b1b1b1-0000-4000-8000-000000000099')).status, 404);
      assert.equal((await f.call('GET', '/api/evidence/projects/c1c1c1c1-0000-4000-8000-000000000099')).status, 404);
      assert.equal((await f.call('GET', '/api/evidence/requirements/c2c2c2c2-0000-4000-8000-000000000099')).status, 404);
      assert.equal((await f.call('GET',
        `/api/evidence/requirements/${f.requirementId}?projectId=c1c1c1c1-0000-4000-8000-000000000099`)).status, 404);
      // No credential anywhere in any answer above.
      assert.equal(/password|token|credential|user:.*@/i.test(withRemote.body), false, withRemote.body.slice(0, 200));
    } finally { await f.dispose(); }
  });

test('a work item without a workspace mapping shows 未准备 and fabricates no evidence', { timeout: 60_000 },
  async (t) => {
    process.env.FAKE_HULANE_SEED = 'REQ-961:ready:1';
    t.after(() => { delete process.env.FAKE_HULANE_SEED; });
    const f = fixture('wb-ev-unprepared-', ['cmdb'], ['REQ-961']);
    try {
      // No prepare: the work item stands alone, no workspace row, no worktree.
      const answer = await f.evidenceOf(`/api/evidence/work-items/${f.projects[0]!.itemId}`);
      const row = answer.rows[0]!;
      assert.equal(row.delivery_status, 'unprepared');
      assert.equal(row.workspace_id, null);
      assert.equal(row.evidence, null);
      assert.equal(row.recorded_head_sha, null);
      assert.deepEqual(row.inconsistencies, []);
      assert.equal(row.pr.channel, 'unknown'); // no ticket addressable: unknown, never 无 PR
      assert.equal(row.pr.reason, '该执行工作项没有活动的工作区映射，读不到工单的 PR 事实');
      assert.deepEqual(row.runs, []);
    } finally { await f.dispose(); }
  });

test('the evidence row links the work item\'s workflow runs to their existing event streams', { timeout: 60_000 },
  async (t) => {
    process.env.FAKE_HULANE_SEED = 'REQ-961:ready:1';
    t.after(() => { delete process.env.FAKE_HULANE_SEED; });
    const f = fixture('wb-ev-runs-', ['cmdb'], ['REQ-961']);
    try {
      await f.prepare(0);
      const published = await f.call('POST', '/api/workflows', {
        name: 'evidence-flow', document: { steps: [
          { key: 'probe', kind: 'code', payload: { command: 'pwd' }, timeoutMs: 60_000 },
        ] },
      });
      assert.equal(published.status, 201, published.body.slice(0, 300));
      const started = await f.call('POST', '/api/workflows/runs', {
        definitionId: published.json().id, workItemId: f.projects[0]!.itemId,
      });
      assert.equal(started.status, 201, started.body.slice(0, 300));
      const runId = started.json().run.id as string;
      const answer = await f.evidenceOf(`/api/evidence/work-items/${f.projects[0]!.itemId}`);
      assert.equal(answer.rows[0]!.runs.length, 1);
      assert.equal(answer.rows[0]!.runs[0]!.run_id, runId);
      assert.equal(answer.rows[0]!.runs[0]!.events_path, `/api/runs/${runId}/events`);
      // The link hits the existing stream: a replay page answers 200 on that very path.
      const stream = await f.call('GET', `${answer.rows[0]!.runs[0]!.events_path}?after=0&limit=10`);
      assert.equal(stream.status, 200);
    } finally { await f.dispose(); }
  });
