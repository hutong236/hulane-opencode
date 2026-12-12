import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ExecutionWorkItemRepository, WorkbenchDatabase, WorkItemActiveError, WorkItemDependencyRepository,
} from '../src/index.ts';

/**
 * REQ-49 (Issue #179): the execution work items' delete channel. A work item whose workspace, scheduler
 * overlay or runs still live refuses with its own reason; a settled one leaves with its whole execution
 * domain — the scheduler task and its events, the workspace mappings and theirs, the runs (steps and event
 * streams by CASCADE), the approval rows, the bound jobs (attempts CASCADE), the recovery findings naming
 * any of them, and both directions of its dependency edges. Siblings keep everything.
 */

const NOW = '2026-12-12T00:00:00.000Z';
const SHA64 = 'c'.repeat(64);

/** One project, one requirement version, and named work items on it. */
function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: dir, busyTimeoutMs: 50 });
  const execution = new ExecutionWorkItemRepository(database.connection);
  const dag = new WorkItemDependencyRepository(database.connection);
  const project = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-966',
    content: {
      title: '执行域可删', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  let counter = 0;
  const seedItem = (): string => {
    counter += 1;
    const id = `e1e1e1e1-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)
    `).run(id, project.id, versionId, `wi-${counter}`, NOW, NOW);
    return id;
  };
  const countOf = (table: string): number =>
    (database.connection.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return {
    dir, database, execution, dag, project, versionId, seedItem, countOf,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('each live pointer refuses with its own reason, and clearing it unblocks the delete', () => {
  const f = fixture('wb-exe-wi-guards-');
  try {
    // 工作区守卫:未移除的工作区行挡住删除,removed 后放行。
    const withWorkspace = f.seedItem();
    const workspace = f.database.workspaces.create({
      projectId: f.project.id, workItemId: withWorkspace, hulaneWorkItemId: 'REQ-966',
      repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    assert.throws(
      () => f.execution.deleteWorkItem(withWorkspace),
      (error: unknown) => error instanceof WorkItemActiveError && error.reason === 'workspace_active',
    );
    f.database.workspaces.markRemoved(workspace.id, 'operator', { note: '人工确认' });
    assert.equal(f.execution.deleteWorkItem(withWorkspace), true);
    assert.equal(f.countOf('work_item_workspaces'), 0);
    assert.equal(f.countOf('work_item_workspace_events'), 0);

    // 调度守卫:活跃任务挡住删除,终态化后放行(任务与其事件随删)。
    const withTask = f.seedItem();
    f.database.scheduler.submit({ workItemId: withTask, actor: 'alice' });
    assert.throws(
      () => f.execution.deleteWorkItem(withTask),
      (error: unknown) => error instanceof WorkItemActiveError && error.reason === 'scheduler_active',
    );
    f.database.connection.prepare("UPDATE scheduler_tasks SET state = 'cancelled' WHERE work_item_id = ?")
      .run(withTask);
    assert.equal(f.execution.deleteWorkItem(withTask), true);
    assert.equal(f.countOf('scheduler_tasks'), 0);
    assert.equal(f.countOf('scheduler_task_events'), 0);

    // 运行守卫:非终态运行挡住删除,终态化后放行(步骤与事件流随 CASCADE)。
    const withRun = f.seedItem();
    const { definition } = f.database.workflows.createDefinition('exe-del-test', {
      steps: [{ key: 'work', kind: 'code', payload: { command: 'echo done' } }],
    });
    const { run } = f.database.workflows.createRun(definition.id, withRun);
    assert.throws(
      () => f.execution.deleteWorkItem(withRun),
      (error: unknown) => error instanceof WorkItemActiveError && error.reason === 'run_active',
    );
    f.database.connection.prepare("UPDATE workflow_runs SET status = 'succeeded' WHERE id = ?").run(run.id);
    assert.equal(f.execution.deleteWorkItem(withRun), true);
    assert.equal(f.countOf('workflow_runs'), 0);
    assert.equal(f.countOf('workflow_steps'), 0);
    assert.equal(f.countOf('execution_events'), 0);
    assert.equal(f.countOf('work_items'), 0);
    assert.deepEqual(f.database.connection.pragma('foreign_key_check'), []);
  } finally { f.dispose(); }
});

test('a settled work item leaves with its whole domain, in-edges included, and its neighbours keep theirs', () => {
  const f = fixture('wb-exe-wi-full-');
  try {
    const item = f.seedItem();
    const neighbour = f.seedItem(); // depends on `item` — the in-edge the delete must clear
    const downstream = f.seedItem(); // `item` depends on it — the out-edge cleared with him
    // removed workspace history, a completed scheduler task, a succeeded run with a bound job and approval.
    const workspace = f.database.workspaces.create({
      projectId: f.project.id, workItemId: item, hulaneWorkItemId: 'REQ-966',
      repoRoot: '/tmp/cmdb', actor: 'worker',
    });
    f.database.workspaces.markRemoved(workspace.id, 'operator', { note: '人工确认' });
    f.database.scheduler.submit({ workItemId: item, actor: 'alice' });
    f.database.connection.prepare("UPDATE scheduler_tasks SET state = 'completed' WHERE work_item_id = ?")
      .run(item);
    const { definition } = f.database.workflows.createDefinition('exe-del-full', {
      steps: [{ key: 'work', kind: 'code', payload: { command: 'echo done' } }],
    });
    const { run } = f.database.workflows.createRun(definition.id, item);
    const { job } = f.database.jobs.enqueue({
      kind: 'workflow.advance', projectId: f.project.id,
      idempotencyKey: `wf-adv-${run.id}`, workflowRunId: run.id,
    });
    f.database.connection.prepare("UPDATE workflow_runs SET status = 'succeeded' WHERE id = ?").run(run.id);
    // One attempt row proves the job's CASCADE child goes too, and one approval row proves the run's.
    f.database.connection.prepare(`
      INSERT INTO job_attempts(id, job_id, worker_id, started_at) VALUES (?, ?, 'worker-1', ?)
    `).run('e2e2e2e2-0000-4000-8000-000000000001', job.id, NOW);
    f.database.connection.prepare(`
      INSERT INTO approvals(id, run_id, decision, actor, created_at)
      VALUES ('e2e2e2e2-0000-4000-8000-000000000002', ?, 'approved', 'operator', ?)
    `).run(run.id, NOW);
    // One recovery finding naming the task, the workspace, the run and the job at once.
    f.database.connection.prepare(`
      INSERT INTO recovery_operations(
        id, project_id, scope, run_id, job_id, task_id, workspace_id, finding_json, classification,
        status, actor, created_at, updated_at
      ) VALUES ('e2e2e2e2-0000-4000-8000-000000000003', ?, 'scheduler_task', ?, ?, ?, ?, '{}',
        'needs_attention', 'open', 'worker', ?, ?)
    `).run(f.project.id, run.id, job.id,
      (f.database.connection.prepare('SELECT id FROM scheduler_tasks WHERE work_item_id = ?').get(item) as
        { id: string }).id, workspace.id, NOW, NOW);
    // Both edge directions plus a neighbour-to-downstream edge that must survive the delete.
    f.dag.addDependency({ workItemId: neighbour, dependsOnId: item, actor: 'alice' });
    f.dag.addDependency({ workItemId: item, dependsOnId: downstream, actor: 'alice' });
    f.dag.addDependency({ workItemId: neighbour, dependsOnId: downstream, actor: 'alice' });

    assert.equal(f.execution.deleteWorkItem(item), true);
    // The item's whole domain is empty, table by table (the neighbours' own rows and their surviving
    // neighbour→downstream edge are asserted separately below).
    for (const table of [
      'scheduler_tasks', 'scheduler_task_events', 'work_item_workspaces',
      'work_item_workspace_events', 'approvals', 'jobs', 'job_attempts', 'workflow_runs', 'workflow_steps',
      'execution_events', 'recovery_operations',
    ]) {
      assert.equal(f.countOf(table), 0, `${table} should be empty after the delete`);
    }
    // Both of the deleted item's edges are gone; exactly the neighbour→downstream edge survives.
    assert.equal(f.countOf('work_item_dependencies'), 1);
    // The deleted item's own dependency events cascaded; the neighbour's two edge audits stay.
    assert.equal(f.countOf('work_item_dependency_events'), 2);
    assert.deepEqual(f.database.connection.pragma('foreign_key_check'), []);
    // Isolation: the neighbour keeps its surviving edge to downstream, and both its items.
    assert.equal(f.countOf('work_items'), 2);
    assert.deepEqual(f.dag.dependenciesOf(neighbour).map(node => node.id), [downstream]);
    assert.deepEqual(f.dag.dependentsOf(downstream).map(node => node.id), [neighbour]);
    // A repeated delete answers false.
    assert.equal(f.execution.deleteWorkItem(item), false);
  } finally { f.dispose(); }
});
