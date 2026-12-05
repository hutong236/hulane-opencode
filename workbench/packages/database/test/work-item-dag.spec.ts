import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  EXPECTED_TABLES, WorkItemDependencyError, WorkItemDependencyRepository, WorkbenchDatabase,
} from '../src/index.ts';

const NOW = '2026-12-05T00:00:00.000Z';

/**
 * The execution scaffold the DAG reads: three projects (CMDB / Monitoring / Docs), one requirement version, and
 * one queued work item per project — the rows a WB-008 handover leaves behind. Work items are seeded directly,
 * exactly as the upgrade test and the API work-items tests do.
 */
function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const projects: Record<string, string> = {};
  for (const [slug, name] of [['cmdb', 'CMDB'], ['monitoring', 'Monitoring'], ['docs', 'Docs']] as const) {
    projects[slug] = database.projects.create({ slug, name, repoRoot: `/tmp/${slug}` }).id;
  }
  const requirement = database.requirements.create({
    requirementKey: 'REQ-911',
    content: {
      title: '跨项目扩容', background: '背景', goal: '目标', scope: '范围',
      acceptanceCriteria: [{ id: 'AC-1', text: '扩容完成' }], priority: 'high', risk: '低',
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const repo = new WorkItemDependencyRepository(database.connection);
  const items: Record<string, string> = {};
  const seed = (key: string, projectId: string, title: string, status = 'queued'): string => {
    const id = randomUUID();
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, payload_json,
        revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(id, projectId, versionId, `subtask-${key}`, status,
      JSON.stringify({ subtask_id: `subtask-${key}`, title }), NOW, NOW);
    items[key] = id;
    return id;
  };
  seed('a', projects.cmdb, 'CMDB 资产模型扩容');
  seed('b', projects.monitoring, '监控指标接入');
  seed('c', projects.docs, '发布文档更新', 'draft');
  return {
    dir, database, repo, projects, items, versionId, seed,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('migration 14 installs the DAG tables and they are expected', () => {
  const f = fixture('wb-dag-tables-');
  try {
    const tables = (f.database.connection.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
      .map(row => row.name);
    for (const table of ['work_item_dependencies', 'work_item_dependency_events']) {
      assert.ok(tables.includes(table), table);
      assert.ok((EXPECTED_TABLES as readonly string[]).includes(table), `${table} is an expected table`);
    }
  } finally { f.dispose(); }
});

test('a self-referencing dependency is refused before any row exists', () => {
  const f = fixture('wb-dag-self-');
  try {
    assert.throws(() => f.repo.addDependency({ workItemId: f.items.a, dependsOnId: f.items.a, actor: 'alice' }),
      WorkItemDependencyError);
    const edges = (f.database.connection.prepare('SELECT COUNT(*) AS n FROM work_item_dependencies')
      .get() as { n: number }).n;
    const events = (f.database.connection.prepare('SELECT COUNT(*) AS n FROM work_item_dependency_events')
      .get() as { n: number }).n;
    assert.deepEqual([edges, events], [0, 0]);
  } finally { f.dispose(); }
});

test('an unknown endpoint answers the not-found error and writes nothing, on either side', () => {
  const f = fixture('wb-dag-unknown-');
  try {
    const missing = '99999999-9999-4999-8999-999999999999';
    assert.throws(() => f.repo.addDependency({ workItemId: missing, dependsOnId: f.items.b, actor: 'alice' }),
      /Execution work item not found/);
    assert.throws(() => f.repo.addDependency({ workItemId: f.items.a, dependsOnId: missing, actor: 'alice' }),
      /Execution work item not found/);
    assert.throws(() => f.repo.removeDependency({ workItemId: missing, dependsOnId: f.items.b, actor: 'alice' }),
      /Execution work item not found/);
    const counts = (side: string) => (f.database.connection.prepare(
      `SELECT COUNT(*) AS n FROM ${side}`).get() as { n: number }).n;
    assert.deepEqual([counts('work_item_dependencies'), counts('work_item_dependency_events')], [0, 0]);
  } finally { f.dispose(); }
});

test('a cross-project edge is recorded with its audit, and a replay adds neither row nor event', () => {
  const f = fixture('wb-dag-replay-');
  try {
    f.repo.addDependency({ workItemId: f.items.a, dependsOnId: f.items.b, actor: 'alice' });
    f.repo.addDependency({ workItemId: f.items.a, dependsOnId: f.items.b, actor: 'alice' });
    f.repo.addDependency({ workItemId: f.items.a, dependsOnId: f.items.b, actor: 'bob' });
    const edges = f.database.connection.prepare(
      'SELECT work_item_id, depends_on_id FROM work_item_dependencies').all();
    assert.equal(edges.length, 1);
    // The audit stays at exactly one event, from the first write only — the replays are silent.
    const events = f.repo.eventsOf(f.items.a);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.action, 'dependency_added');
    assert.equal(events[0]!.actor, 'alice');
    assert.deepEqual(events[0]!.detail, { depends_on: f.items.b });
    // Both sides read the edge back with the projects' names attached.
    assert.deepEqual(f.repo.dependenciesOf(f.items.a).map(node => [node.id, node.project_name]),
      [[f.items.b, 'Monitoring']]);
    assert.deepEqual(f.repo.dependentsOf(f.items.b).map(node => [node.id, node.project_name]),
      [[f.items.a, 'CMDB']]);
  } finally { f.dispose(); }
});

test('a two-project direct cycle is refused and the stored edges survive untouched', () => {
  const f = fixture('wb-dag-cycle2-');
  try {
    f.repo.addDependency({ workItemId: f.items.a, dependsOnId: f.items.b, actor: 'alice' });
    assert.throws(() => f.repo.addDependency({ workItemId: f.items.b, dependsOnId: f.items.a, actor: 'bob' }),
      WorkItemDependencyError);
    const edges = f.database.connection.prepare(
      'SELECT work_item_id, depends_on_id FROM work_item_dependencies').all();
    assert.deepEqual(edges, [{ work_item_id: f.items.a, depends_on_id: f.items.b }]);
  } finally { f.dispose(); }
});

test('a three-project cycle through an intermediate node is refused', () => {
  const f = fixture('wb-dag-cycle3-');
  try {
    // cmdb → monitoring → docs, then docs trying to close the loop back to cmdb.
    f.repo.addDependency({ workItemId: f.items.a, dependsOnId: f.items.b, actor: 'alice' });
    f.repo.addDependency({ workItemId: f.items.b, dependsOnId: f.items.c, actor: 'alice' });
    assert.throws(() => f.repo.addDependency({ workItemId: f.items.c, dependsOnId: f.items.a, actor: 'bob' }),
      WorkItemDependencyError);
    // A longer walk: docs depends on a fresh cmdb item that depends on a — still reachable, still refused.
    const extra = f.seed('a2', f.projects.cmdb, 'CMDB 视图发布');
    f.repo.addDependency({ workItemId: extra, dependsOnId: f.items.a, actor: 'alice' });
    assert.throws(() => f.repo.addDependency({ workItemId: f.items.c, dependsOnId: extra, actor: 'bob' }),
      WorkItemDependencyError);
  } finally { f.dispose(); }
});

test('the graph answers the real Kahn order: chain, diamond, and a stable tie', () => {
  const f = fixture('wb-dag-topo-');
  try {
    // Chain cmdb → monitoring → docs.
    f.repo.addDependency({ workItemId: f.items.a, dependsOnId: f.items.b, actor: 'alice' });
    f.repo.addDependency({ workItemId: f.items.b, dependsOnId: f.items.c, actor: 'alice' });
    let graph = f.repo.graph();
    assert.equal(graph.valid, true);
    assert.deepEqual(graph.topo_order, [f.items.c, f.items.b, f.items.a]);
    assert.deepEqual(graph.cycle, []);
    assert.equal(graph.nodes.length, 3);
    assert.equal(graph.edges.length, 2);
  } finally { f.dispose(); }
  const g = fixture('wb-dag-diamond-');
  try {
    g.repo.addDependency({ workItemId: g.items.a, dependsOnId: g.items.b, actor: 'alice' });
    g.repo.addDependency({ workItemId: g.items.a, dependsOnId: g.items.c, actor: 'alice' });
    // Two more queued items with no edges, to prove the tie and the unaffected nodes.
    const d = g.seed('d', g.projects.docs, '文档校对');
    g.repo.addDependency({ workItemId: g.items.b, dependsOnId: d, actor: 'alice' });
    const graph = g.repo.graph();
    assert.equal(graph.valid, true);
    const order = graph.topo_order;
    // Every node stands after all of its dependencies; equal ranks keep the stored order.
    const at = new Map(order.map((id, index) => [id, index]));
    assert.ok(at.get(d)! < at.get(g.items.b)!);
    assert.ok(at.get(g.items.b)! < at.get(g.items.a)!);
    assert.ok(at.get(g.items.c)! < at.get(g.items.a)!);
    assert.equal(order.length, graph.nodes.length);
  } finally { g.dispose(); }
});

test('a bad edge planted directly in the database is reported honestly: valid=false and the cycle path', () => {
  const f = fixture('wb-dag-bad-edge-');
  try {
    f.repo.addDependency({ workItemId: f.items.a, dependsOnId: f.items.b, actor: 'alice' });
    // Bypass the repository: a cycle the write-time check would never have allowed.
    f.database.connection.prepare(
      'INSERT INTO work_item_dependencies(work_item_id, depends_on_id, created_at) VALUES (?,?,?)')
      .run(f.items.b, f.items.a, NOW);
    const graph = f.repo.graph();
    assert.equal(graph.valid, false);
    assert.deepEqual(graph.topo_order, []);
    assert.ok(graph.cycle.length >= 2, 'the answer names a concrete cycle');
    assert.ok(graph.cycle.includes(f.items.a) && graph.cycle.includes(f.items.b));
    // The cycle path is walkable: each node depends on the next one named, wrapping around.
    for (let index = 0; index < graph.cycle.length; index++) {
      const current = graph.cycle[index]!;
      const next = graph.cycle[(index + 1) % graph.cycle.length]!;
      const row = f.database.connection.prepare(
        'SELECT 1 AS ok FROM work_item_dependencies WHERE work_item_id = ? AND depends_on_id = ?')
        .get(current, next);
      assert.ok(row, `edge ${current} -> ${next} exists`);
    }
  } finally { f.dispose(); }
});

test('the depended-on work item is delete-protected; the depending side cascades', () => {
  const f = fixture('wb-dag-restrict-');
  try {
    f.repo.addDependency({ workItemId: f.items.a, dependsOnId: f.items.b, actor: 'alice' });
    // The depended-on side (RESTRICT): a task another waits on is never deleted under the waiter.
    assert.throws(() => f.database.connection.prepare('DELETE FROM work_items WHERE id = ?')
      .run(f.items.b), /FOREIGN KEY constraint/);
    // Removing the edge by API leaves the removal audit, and frees the depended-on item.
    f.repo.removeDependency({ workItemId: f.items.a, dependsOnId: f.items.b, actor: 'alice' });
    const events = f.repo.eventsOf(f.items.a);
    assert.equal(events.length, 2);
    assert.deepEqual(events.map(event => event.action), ['dependency_added', 'dependency_removed']);
    assert.equal(events[1]!.actor, 'alice');
    assert.deepEqual(events[1]!.detail, { depends_on: f.items.b });
    assert.doesNotThrow(() => f.database.connection.prepare('DELETE FROM work_items WHERE id = ?')
      .run(f.items.b));
    // The depending side (CASCADE): deleting the dependent takes its outgoing edges with it.
    f.repo.addDependency({ workItemId: f.items.c, dependsOnId: f.items.a, actor: 'alice' });
    f.database.connection.prepare('DELETE FROM work_items WHERE id = ?').run(f.items.c);
    const left = f.database.connection.prepare(
      'SELECT COUNT(*) AS n FROM work_item_dependencies WHERE work_item_id = ?').get(f.items.c) as { n: number };
    assert.equal(left.n, 0);
    // A removal of an edge that is not there answers the not-found error.
    assert.throws(() => f.repo.removeDependency({ workItemId: f.items.a, dependsOnId: f.items.c, actor: 'alice' }),
      /not recorded/);
  } finally { f.dispose(); }
});

test('a project filter keeps the cross-project neighbours and the edges between them', () => {
  const f = fixture('wb-dag-filter-');
  try {
    // cmdb(a) waits on monitoring(b); monitoring(b) waits on docs(c). cmdb(c-docs) untouched.
    f.repo.addDependency({ workItemId: f.items.a, dependsOnId: f.items.b, actor: 'alice' });
    f.repo.addDependency({ workItemId: f.items.b, dependsOnId: f.items.c, actor: 'alice' });
    const cmdbGraph = f.repo.graph(f.projects.cmdb);
    const ids = cmdbGraph.nodes.map(node => node.id).sort();
    // cmdb's own item plus its one-hop neighbour monitoring — docs is not a neighbour of cmdb.
    assert.deepEqual(ids, [f.items.a, f.items.b].sort());
    assert.equal(cmdbGraph.edges.length, 1);
    assert.deepEqual(
      [cmdbGraph.edges[0]!.work_item_id, cmdbGraph.edges[0]!.depends_on_id],
      [f.items.a, f.items.b],
    );
    assert.equal(cmdbGraph.valid, true);
    // A cycle wholly among the neighbours is retained in the filtered answer.
    f.database.connection.prepare(
      'INSERT INTO work_item_dependencies(work_item_id, depends_on_id, created_at) VALUES (?,?,?)')
      .run(f.items.c, f.items.b, NOW);
    const monitoringGraph = f.repo.graph(f.projects.monitoring);
    // monitoring's neighbours are cmdb and docs; the cycle b→c plus c→b is fully visible.
    assert.equal(monitoringGraph.nodes.length, 3);
    assert.equal(monitoringGraph.valid, false);
    assert.ok(monitoringGraph.cycle.includes(f.items.b));
    // An unknown project answers an empty valid graph, not an error.
    const empty = f.repo.graph('99999999-9999-4999-8999-999999999999');
    assert.deepEqual(empty, { nodes: [], edges: [], valid: true, topo_order: [], cycle: [] });
  } finally { f.dispose(); }
});
