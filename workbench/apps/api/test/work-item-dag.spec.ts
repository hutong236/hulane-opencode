import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';

const NOW = '2026-12-05T00:00:00.000Z';

/**
 * The cross-project DAG fixture: three projects, one requirement version, one execution work item per project —
 * the rows a WB-008 handover leaves behind, seeded directly exactly as the workflow work-items tests do.
 */
function fixture(prefix: string) {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database });
  const projects: Record<string, string> = {};
  for (const [slug, name] of [['cmdb', 'CMDB'], ['monitoring', 'Monitoring'], ['docs', 'Docs']] as const) {
    projects[slug] = database.projects.create({ slug, name, repoRoot: `/tmp/${prefix}${slug}` }).id;
  }
  const requirement = database.requirements.create({
    requirementKey: 'REQ-912',
    content: {
      title: '跨项目扩容', background: '背景', goal: '目标', scope: '范围',
      acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }], priority: 'high', risk: '低',
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const items: Record<string, string> = {};
  const seed = (key: string, projectId: string, title = `工作项 ${key}`): string => {
    const id = randomUUID();
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, payload_json,
        revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, 1, ?, ?)
    `).run(id, projectId, versionId, `subtask-${key}`, JSON.stringify({ subtask_id: `subtask-${key}`, title }),
      NOW, NOW);
    items[key] = id;
    return id;
  };
  seed('a', projects.cmdb, 'CMDB 资产模型扩容');
  seed('b', projects.monitoring, '监控指标接入');
  seed('c', projects.docs, '发布文档更新');
  const call = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) => {
    const response = await app.inject({
      method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    return {
      status: response.statusCode,
      json: <T = any>() => response.json() as T,
      body: response.body,
    };
  };
  return {
    app, database, projects, items, seed, versionId, call,
    dispose: async () => { await app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
  };
}

test('a cross-project edge is created over HTTP with its audit, and a replay changes nothing', async (t) => {
  const f = fixture('wb-dag-api-create-');
  try {
    const created = await f.call('POST', `/api/work-items/${f.items.a}/dependencies`,
      { dependsOnId: f.items.b, actor: 'alice' });
    assert.equal(created.status, 201);
    const dependencies = created.json().dependencies as Array<{ id: string; project_name: string; status: string; title: string }>;
    assert.deepEqual(dependencies.map(node => [node.id, node.project_name]),
      [[f.items.b, 'Monitoring']]);
    assert.equal(dependencies[0]!.status, 'queued');
    assert.equal(dependencies[0]!.title, '监控指标接入');
    // The replay answers the same list and writes nothing more.
    const replay = await f.call('POST', `/api/work-items/${f.items.a}/dependencies`,
      { dependsOnId: f.items.b, actor: 'alice' });
    assert.deepEqual(replay.json(), created.json());
    const edges = (f.database.connection.prepare('SELECT COUNT(*) AS n FROM work_item_dependencies')
      .get() as { n: number }).n;
    const events = (f.database.connection.prepare('SELECT COUNT(*) AS n FROM work_item_dependency_events')
      .get() as { n: number }).n;
    assert.deepEqual([edges, events], [1, 1]);
  } finally { await f.dispose(); }
});

test('a closing edge answers 409 with reason dependency, an unknown endpoint 404, bad ids 400', async (t) => {
  const f = fixture('wb-dag-api-refuse-');
  try {
    await f.call('POST', `/api/work-items/${f.items.a}/dependencies`, { dependsOnId: f.items.b, actor: 'alice' });
    // The direct cycle.
    const cycle = await f.call('POST', `/api/work-items/${f.items.b}/dependencies`,
      { dependsOnId: f.items.a, actor: 'bob' });
    assert.equal(cycle.status, 409);
    assert.equal(cycle.json().reason, 'dependency');
    assert.equal(typeof cycle.json().error, 'string');
    // The unknown endpoint, on either side.
    const missing = '99999999-9999-4999-8999-999999999999';
    assert.equal((await f.call('POST', `/api/work-items/${missing}/dependencies`,
      { dependsOnId: f.items.b, actor: 'alice' })).status, 404);
    assert.equal((await f.call('POST', `/api/work-items/${f.items.a}/dependencies`,
      { dependsOnId: missing, actor: 'alice' })).status, 404);
    // Bad shapes: non-UUID path or body ids, a missing actor.
    assert.equal((await f.call('POST', '/api/work-items/not-a-uuid/dependencies',
      { dependsOnId: f.items.b, actor: 'alice' })).status, 400);
    assert.equal((await f.call('POST', `/api/work-items/${f.items.a}/dependencies`,
      { dependsOnId: 'also-not-a-uuid', actor: 'alice' })).status, 400);
    assert.equal((await f.call('POST', `/api/work-items/${f.items.a}/dependencies`,
      { dependsOnId: f.items.b, actor: '' })).status, 400);
    assert.equal((await f.call('POST', `/api/work-items/${f.items.a}/dependencies`,
      { dependsOnId: f.items.b })).status, 400);
    // The self-reference: refused with the dependency reason before the CHECK ever runs.
    const self = await f.call('POST', `/api/work-items/${f.items.a}/dependencies`,
      { dependsOnId: f.items.a, actor: 'alice' });
    assert.equal(self.status, 409);
    assert.equal(self.json().reason, 'dependency');
    // Nothing beyond the first edge landed.
    const edges = (f.database.connection.prepare('SELECT COUNT(*) AS n FROM work_item_dependencies')
      .get() as { n: number }).n;
    assert.equal(edges, 1);
  } finally { await f.dispose(); }
});

test('the graph endpoint answers nodes, edges and a real topo order, without any local path', async (t) => {
  const f = fixture('wb-dag-api-graph-');
  try {
    await f.call('POST', `/api/work-items/${f.items.a}/dependencies`, { dependsOnId: f.items.b, actor: 'alice' });
    await f.call('POST', `/api/work-items/${f.items.b}/dependencies`, { dependsOnId: f.items.c, actor: 'alice' });
    const whole = await f.call('GET', '/api/work-items/dag');
    assert.equal(whole.status, 200);
    const graph = whole.json() as {
      nodes: Array<{ id: string; project_id: string; project_name: string; status: string; title: string }>;
      edges: Array<{ work_item_id: string; depends_on_id: string }>;
      valid: boolean; topo_order: string[]; cycle: string[];
    };
    assert.equal(graph.valid, true);
    assert.deepEqual(graph.topo_order, [f.items.c, f.items.b, f.items.a]);
    assert.deepEqual(graph.cycle, []);
    assert.equal(graph.nodes.length, 3);
    assert.deepEqual(graph.edges.map(edge => [edge.work_item_id, edge.depends_on_id]), [
      [f.items.a, f.items.b],
      [f.items.b, f.items.c],
    ]);
    // Every node stands after all of its dependencies, and carries the project name.
    const names = new Map(graph.nodes.map(node => [node.id, node.project_name]));
    assert.deepEqual([...names.values()].sort(), ['CMDB', 'Docs', 'Monitoring']);
    // The answer never names where a repository lives.
    assert.equal(whole.body.includes('repo_root'), false);
    assert.equal(whole.body.includes('/tmp/'), false);
    // The project filter keeps the cross-project neighbours.
    const focused = await f.call('GET', `/api/work-items/dag?projectId=${f.projects.cmdb}`);
    const focusedGraph = focused.json() as typeof graph;
    assert.deepEqual(focusedGraph.nodes.map(node => node.id).sort(), [f.items.a, f.items.b].sort());
    assert.equal(focusedGraph.valid, true);
    assert.equal(focused.body.includes('/tmp/'), false);
    // A malformed projectId is a 400 before any query runs; an unknown one is an empty valid graph.
    assert.equal((await f.call('GET', '/api/work-items/dag?projectId=not-a-uuid')).status, 400);
    const empty = await f.call('GET', `/api/work-items/dag?projectId=99999999-9999-4999-8999-999999999999`);
    assert.deepEqual(empty.json(), { nodes: [], edges: [], valid: true, topo_order: [], cycle: [] });
  } finally { await f.dispose(); }
});

test('a bad edge planted directly in the database is reported as an invalid graph with the cycle', async (t) => {
  const f = fixture('wb-dag-api-bad-');
  try {
    await f.call('POST', `/api/work-items/${f.items.a}/dependencies`, { dependsOnId: f.items.b, actor: 'alice' });
    f.database.connection.prepare(
      'INSERT INTO work_item_dependencies(work_item_id, depends_on_id, created_at) VALUES (?,?,?)')
      .run(f.items.b, f.items.a, NOW);
    const graph = (await f.call('GET', '/api/work-items/dag')).json() as {
      valid: boolean; topo_order: string[]; cycle: string[];
    };
    assert.equal(graph.valid, false);
    assert.deepEqual(graph.topo_order, []);
    assert.ok(graph.cycle.includes(f.items.a) && graph.cycle.includes(f.items.b));
  } finally { await f.dispose(); }
});

test('removing an edge answers 204 with its audit; a missing edge 404s; the both-sides list reads back', async (t) => {
  const f = fixture('wb-dag-api-remove-');
  try {
    await f.call('POST', `/api/work-items/${f.items.a}/dependencies`, { dependsOnId: f.items.b, actor: 'alice' });
    await f.call('POST', `/api/work-items/${f.items.c}/dependencies`, { dependsOnId: f.items.a, actor: 'alice' });
    const both = await f.call('GET', `/api/work-items/${f.items.a}/dependencies`);
    assert.equal(both.status, 200);
    assert.deepEqual((both.json().dependencies as Array<{ id: string }>).map(node => node.id), [f.items.b]);
    assert.deepEqual((both.json().dependents as Array<{ id: string }>).map(node => node.id), [f.items.c]);
    // Removal over HTTP, the actor named in the query.
    const removed = await f.call('DELETE',
      `/api/work-items/${f.items.a}/dependencies/${f.items.b}?actor=${encodeURIComponent('王五')}`);
    assert.equal(removed.status, 204);
    const events = f.database.connection.prepare(
      'SELECT actor, action FROM work_item_dependency_events WHERE work_item_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(f.items.a) as Array<{ actor: string; action: string }>;
    assert.deepEqual(events.map(event => [event.actor, event.action]),
      [['alice', 'dependency_added'], ['王五', 'dependency_removed']]);
    // The same removal again: the edge is not there any more.
    const again = await f.call('DELETE',
      `/api/work-items/${f.items.a}/dependencies/${f.items.b}?actor=alice`);
    assert.equal(again.status, 404);
    // A malformed id or a missing actor is a 400 before any query runs.
    assert.equal((await f.call('DELETE', `/api/work-items/not-a-uuid/dependencies/${f.items.b}?actor=alice`)).status, 400);
    assert.equal((await f.call('DELETE', `/api/work-items/${f.items.a}/dependencies/${f.items.b}`)).status, 400);
    // The list of an unknown work item is a 404; a malformed one a 400.
    assert.equal((await f.call('GET', '/api/work-items/99999999-9999-4999-8999-999999999999/dependencies')).status, 404);
    assert.equal((await f.call('GET', '/api/work-items/not-a-uuid/dependencies')).status, 400);
    const after = (f.database.connection.prepare('SELECT COUNT(*) AS n FROM work_item_dependencies')
      .get() as { n: number }).n;
    assert.equal(after, 1);
  } finally { await f.dispose(); }
});

test('the graph answer is capped at five hundred nodes and edges', async (t) => {
  const f = fixture('wb-dag-api-cap-');
  try {
    const insert = f.database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, payload_json,
        revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', '{}', 1, ?, ?)
    `);
    const many: string[] = [];
    for (let index = 0; index < 501; index++) {
      const id = randomUUID();
      many.push(id);
      insert.run(id, f.projects.docs, f.versionId, `bulk-${index}`, NOW, NOW);
    }
    // One chain edge per item keeps the edge count at 500 while the node count passes it.
    const edge = f.database.connection.prepare(
      'INSERT INTO work_item_dependencies(work_item_id, depends_on_id, created_at) VALUES (?,?,?)');
    for (let index = 1; index < many.length; index++) edge.run(many[index]!, many[index - 1]!, NOW);
    const graph = (await f.call('GET', '/api/work-items/dag')).json() as { nodes: unknown[]; edges: unknown[] };
    // The node answer stops at the cap; the edge answer covers the capped node set, itself capped.
    assert.equal(graph.nodes.length, 500);
    assert.ok(graph.edges.length <= 500, `edges within the cap (got ${graph.edges.length})`);
  } finally { await f.dispose(); }
});

// REQ-49: the execution work item delete route, mounted on the /api/work-items resource this file owns.
// Each live pointer refuses with its own reason field; a settled item leaves with its whole domain; a
// missing actor is the shared 400 and an unknown (or already deleted) id a 404.
test('work item DELETE answers the three reasons with reason fields and 204 for a settled item', async () => {
  const h = fixture('wb-dag-delete-');
  try {
    // 400: actor required; 404: unknown id; 400: non-UUID.
    assert.equal((await h.call('DELETE', `/api/work-items/${h.items.a}`)).status, 400);
    assert.equal((await h.call('DELETE', `/api/work-items/${randomUUID()}?actor=alice`)).status, 404);
    assert.equal((await h.call('DELETE', '/api/work-items/not-a-uuid?actor=alice')).status, 400);

    // run_active: a non-terminal run blocks.
    const { definition } = h.database.workflows.createDefinition('dag-delete-test', {
      steps: [{ key: 'work', kind: 'code', payload: { command: 'echo done' } }],
    });
    const { run } = h.database.workflows.createRun(definition.id, h.items.a);
    const runRefusal = await h.call('DELETE', `/api/work-items/${h.items.a}?actor=alice`);
    assert.equal(runRefusal.status, 409);
    assert.equal((runRefusal.json() as { reason?: string }).reason, 'run_active');
    h.database.connection.prepare("UPDATE workflow_runs SET status = 'succeeded' WHERE id = ?").run(run.id);

    // scheduler_active: a submitted task blocks.
    h.database.scheduler.submit({ workItemId: h.items.b, actor: 'alice' });
    const taskRefusal = await h.call('DELETE', `/api/work-items/${h.items.b}?actor=alice`);
    assert.equal(taskRefusal.status, 409);
    assert.equal((taskRefusal.json() as { reason?: string }).reason, 'scheduler_active');
    h.database.connection.prepare("UPDATE scheduler_tasks SET state = 'cancelled' WHERE work_item_id = ?")
      .run(h.items.b);

    // workspace_active: an unmoved workspace row blocks.
    const workspace = h.database.workspaces.create({
      projectId: h.projects.docs, workItemId: h.items.c, hulaneWorkItemId: 'REQ-912',
      repoRoot: '/tmp/dag-delete-docs', actor: 'worker',
    });
    const workspaceRefusal = await h.call('DELETE', `/api/work-items/${h.items.c}?actor=alice`);
    assert.equal(workspaceRefusal.status, 409);
    assert.equal((workspaceRefusal.json() as { reason?: string }).reason, 'workspace_active');
    h.database.workspaces.markRemoved(workspace.id, 'operator', { note: '人工确认' });

    // All three clear now — each with its whole domain (task events, workspace events, steps, streams).
    for (const key of ['a', 'b', 'c']) {
      assert.equal((await h.call('DELETE', `/api/work-items/${h.items[key]}?actor=alice`)).status, 204, key);
    }
    for (const table of ['work_items', 'scheduler_tasks', 'scheduler_task_events', 'work_item_workspaces',
      'work_item_workspace_events', 'workflow_runs', 'workflow_steps', 'execution_events']) {
      const left = (h.database.connection.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      assert.equal(left, 0, `${table}`);
    }
    // A repeated delete is the not-found convention's 404.
    assert.equal((await h.call('DELETE', `/api/work-items/${h.items.a}?actor=alice`)).status, 404);
  } finally { await h.dispose(); }
});
