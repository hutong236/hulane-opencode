import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { WorkerRuntime } from '../src/runtime.ts';
import { createWorkflowAdvanceHandler, enqueueWorkflowAdvance } from '../src/workflow-advance.ts';
import { WorkspaceManager, createWorktreeDelegate } from '../src/workspace-manager.ts';

/**
 * The WB-017 wiring of the workflow engine: code/test run inside the work item's ready workspace worktree
 * (pwd is the evidence), a mapped-but-unusable workspace falls back to the repository root with the fallback
 * on the record, and a run whose work item has no workspace at all behaves exactly as before. The worktree
 * step itself is the injected executor's to drive: it prepares through Hulane, and injection keeps its
 * priority — without it, a worktree step keeps its recorded settlement.
 */

const FAKE_HULANE = new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url).pathname;

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

interface Fixture {
  dir: string;
  database: WorkbenchDatabase;
  project: { id: string; root: string; itemId: string };
  runtime: WorkerRuntime;
  manager: WorkspaceManager;
  enqueue(runId: string): void;
  prepareWorkspace(ticket: string): Promise<{ id: string; worktreePath: string; branch: string }>;
  dispose(): Promise<void>;
}

function fixture(prefix: string, ticket: string): Fixture {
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
    requirementKey: ticket,
    content: {
      title: '工作区内执行', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(req.id).at(-1)!.id;
  const itemId = 'b1b1b1b1-0000-4000-8000-000000000001';
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, created_at, updated_at)
    VALUES (?, ?, ?, 'subtask-advance-ws', ?, ?)
  `).run(itemId, project.id, versionId, new Date().toISOString(), new Date().toISOString());
  const manager = new WorkspaceManager(database, { hulaneCommand: [process.execPath, FAKE_HULANE] });
  const runtime = new WorkerRuntime({ workerId: 'ws-advance-worker', pollIntervalMs: 50, database });
  // No handler registered here on purpose: each test registers exactly the shape it is proving — the worker's
  // own main() adds the injected worktree executor; the no-workspace case registers none.
  const enqueue = (runId: string) => enqueueWorkflowAdvance(database, runId, project.id);
  const dispose = async () => { await runtime.stop(); database.close(); rmSync(dir, { recursive: true, force: true }); };
  return {
    dir, database, project: { id: project.id, root: realpathSync(root), itemId }, runtime, manager, enqueue,
    prepareWorkspace: async () => {
      const row = await manager.prepare({
        projectId: project.id, workItemId: itemId, hulaneWorkItemId: ticket, actor: 'worker',
      });
      return { id: row.id, worktreePath: row.worktree_path as string, branch: row.branch as string };
    },
    dispose,
  };
}

test('a worktree step is driven by the injected executor and the run advances on inside the workspace',
  { timeout: 120_000 }, async (t) => {
    process.env.FAKE_HULANE_SEED = 'REQ-961:ready:1';
    t.after(() => { delete process.env.FAKE_HULANE_SEED; });
    const f = fixture('wb-wf-ws-ready-', 'REQ-961');
    try {
      // The delegate the worker registers, wired to the fixture's own manager (same seam, deterministic fake).
      f.runtime.handle('workflow.advance', createWorkflowAdvanceHandler(f.database, {
        delegates: { worktree: createWorktreeDelegate(f.database, { hulaneCommand: [process.execPath, FAKE_HULANE] }) },
      }));
      const definition = f.database.workflows.createDefinition('ws-flow', {
        steps: [
          { key: 'worktree', kind: 'worktree', payload: { hulaneWorkItemId: 'REQ-961' } },
          { key: 'probe', kind: 'code', dependsOn: ['worktree'], payload: { command: 'pwd' }, timeoutMs: 30_000 },
        ],
      }).definition;
      const { run } = f.database.workflows.createRun(definition.id, f.project.itemId);
      f.enqueue(run.id);
      await f.runtime.turn();
      const detail = f.database.workflows.detail(run.id)!;
      assert.equal(detail.run.status, 'succeeded');
      const worktree = detail.steps.find(step => step.step_key === 'worktree')!;
      assert.equal(worktree.status, 'succeeded');
      const output = worktree.output as { workspace_id: string; state: string };
      assert.equal(output.state, 'ready');
      // pwd is the evidence: the code step executed inside the prepared worktree.
      const probe = detail.steps.find(step => step.step_key === 'probe')!;
      assert.equal(probe.status, 'succeeded');
      assert.equal((probe.output as { stdout: string }).stdout,
        f.database.workspaces.find(output.workspace_id)!.worktree_path);
      // The prepared workspace stands: ready, checked, mapped.
      assert.equal(f.database.workspaces.find(output.workspace_id)!.state, 'ready');
    } finally { await f.dispose(); }
  });

test('a mapped workspace whose check fails falls back to the repository root with the fallback on the record',
  { timeout: 120_000 }, async (t) => {
    process.env.FAKE_HULANE_SEED = 'REQ-962:ready:1';
    t.after(() => { delete process.env.FAKE_HULANE_SEED; });
    const f = fixture('wb-wf-ws-fallback-', 'REQ-962');
    try {
      f.runtime.handle('workflow.advance', createWorkflowAdvanceHandler(f.database, {
        delegates: { worktree: createWorktreeDelegate(f.database, { hulaneCommand: [process.execPath, FAKE_HULANE] }) },
      }));
      const workspace = await f.prepareWorkspace('REQ-962');
      // The world moves under the mapping: the worktree switches to a foreign branch.
      git(workspace.worktreePath, 'checkout', '-q', '-b', 'foreign');
      const definition = f.database.workflows.createDefinition('ws-fallback-flow', {
        steps: [{ key: 'probe', kind: 'code', payload: { command: 'pwd' }, timeoutMs: 30_000 }],
      }).definition;
      const { run } = f.database.workflows.createRun(definition.id, f.project.itemId);
      f.enqueue(run.id);
      await f.runtime.turn();
      const detail = f.database.workflows.detail(run.id)!;
      assert.equal(detail.run.status, 'succeeded');
      const probe = detail.steps.find(step => step.step_key === 'probe')!;
      assert.equal(probe.status, 'succeeded');
      // The command ran where the frozen template always meant: the repository root, not the broken worktree.
      assert.equal((probe.output as { stdout: string }).stdout, f.project.root);
      // The fallback is narrated once, with the reasons; the workspace row waits at needs_attention.
      const fallback = detail.events.filter(event => event.event_type === 'workspace_fallback');
      assert.equal(fallback.length, 1);
      assert.match((fallback[0]!.payload as { problems: string[] }).problems[0], /分支/);
      assert.equal(f.database.workspaces.find(workspace.id)!.state, 'needs_attention');
    } finally { await f.dispose(); }
  });

test('a run whose work item has no workspace keeps executing in the repository root, byte for byte',
  { timeout: 60_000 }, async (t) => {
    const f = fixture('wb-wf-ws-none-', 'REQ-963');
    try {
      f.runtime.handle('workflow.advance', createWorkflowAdvanceHandler(f.database));
      const definition = f.database.workflows.createDefinition('ws-none-flow', {
        steps: [
          { key: 'probe', kind: 'code', payload: { command: 'pwd' }, timeoutMs: 30_000 },
          { key: 'record', kind: 'worktree', dependsOn: ['probe'] },
        ],
      }).definition;
      const { run } = f.database.workflows.createRun(definition.id, f.project.itemId);
      f.enqueue(run.id);
      await f.runtime.turn();
      const detail = f.database.workflows.detail(run.id)!;
      assert.equal(detail.run.status, 'succeeded');
      const probe = detail.steps.find(step => step.step_key === 'probe')!;
      assert.equal((probe.output as { stdout: string }).stdout, f.project.root);
      // The un-exercised worktree step keeps its recorded settlement: no executor, no workspace row.
      const record = detail.steps.find(step => step.step_key === 'record')!;
      assert.equal(record.status, 'succeeded');
      assert.deepEqual(record.output, { recorded: record.payload });
      assert.equal(f.database.workspaces.list().length, 0);
      assert.equal(detail.events.some(event => event.event_type === 'workspace_fallback'), false);
    } finally { await f.dispose(); }
  });
