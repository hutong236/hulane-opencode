import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ApiError, addWorkItemDependency, listWorkItemDag, listWorkItemDependencies, removeWorkItemDependency,
  type WorkItemDagView,
} from '../src/api/client.js';
import { WorkItemDagPanel, chainLabel, nodeLabel } from '../src/components/WorkItemDagPanel.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';

const dagGraph: WorkItemDagView = {
  nodes: [
    { id: UUID_A, project_id: UUID_A, project_name: 'CMDB', status: 'queued', title: 'CMDB 资产模型扩容' },
    { id: UUID_B, project_id: UUID_B, project_name: 'Monitoring', status: 'queued', title: '监控指标接入' },
  ],
  edges: [{ work_item_id: UUID_A, depends_on_id: UUID_B, created_at: '2026-12-05T00:00:00.000Z' }],
  valid: true,
  topo_order: [UUID_B, UUID_A],
  cycle: [],
};

function withFetch(run: (calls: Array<{ url: string; init: RequestInit | undefined }>) => Promise<void>,
  respond: (url: string, init: RequestInit | undefined) => Response): Promise<void> {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return respond(String(url), init);
  };
  return run(calls).finally(() => { globalThis.fetch = original; });
}

test('the DAG list decodes a good graph and sends the projectId filter', async () => {
  await withFetch(async (calls) => {
    const graph = await listWorkItemDag({ projectId: UUID_A });
    assert.equal(graph.valid, true);
    assert.deepEqual(graph.topo_order, dagGraph.topo_order);
    assert.equal(graph.nodes[0]!.project_name, 'CMDB');
    assert.equal(calls[0]!.url, `/api/work-items/dag?projectId=${UUID_A}`);
    // A bare read has no query at all.
    await listWorkItemDag();
    assert.equal(calls[1]!.url, '/api/work-items/dag');
  }, () => new Response(JSON.stringify(dagGraph), { status: 200 }));
});

test('a graph answer that breaks its own contract is refused, never rendered', async () => {
  const cases: unknown[] = [
    // A valid graph whose topo order does not cover its nodes.
    { ...dagGraph, topo_order: [UUID_B] },
    // An invalid graph without a cycle path.
    { ...dagGraph, valid: false, topo_order: [], cycle: [] },
    // A cycle naming an id the node set does not carry.
    { ...dagGraph, valid: false, topo_order: [], cycle: [UUID_C] },
    // A self-edge.
    { ...dagGraph, edges: [{ work_item_id: UUID_A, depends_on_id: UUID_A, created_at: '2026-12-05T00:00:00.000Z' }] },
    // A node with a malformed id.
    { ...dagGraph, nodes: [{ ...dagGraph.nodes[0], id: 'not-a-uuid' }] },
    // Not an object at all.
    [],
  ];
  for (const payload of cases) {
    await withFetch(async () => {
      await assert.rejects(() => listWorkItemDag(), ApiError);
    }, () => new Response(JSON.stringify(payload), { status: 200 }));
  }
});

test('adding an edge posts the body and surfaces the 409 refusal with its message', async () => {
  await withFetch(async (calls) => {
    const answer = await addWorkItemDependency(UUID_A, { dependsOnId: UUID_B, actor: 'alice' });
    assert.deepEqual(answer.dependencies.map(node => node.id), [UUID_A]);
    assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)),
      { dependsOnId: UUID_B, actor: 'alice' });
  }, () => new Response(JSON.stringify({ dependencies: [dagGraph.nodes[0]!] }), { status: 201 }));
  await withFetch(async () => {
    await assert.rejects(() => addWorkItemDependency(UUID_B, { dependsOnId: UUID_A, actor: 'bob' }),
      (error: unknown) => error instanceof ApiError && error.status === 409 &&
        error.message.includes('close a cycle'));
  }, () => new Response(JSON.stringify({ error: 'That dependency would close a cycle', reason: 'dependency' }),
    { status: 409 }));
  // A malformed local id never leaves the page.
  await assert.rejects(() => addWorkItemDependency('nope', { dependsOnId: UUID_B, actor: 'alice' }),
    (error: unknown) => error instanceof ApiError && error.status === 400);
});

test('removing an edge sends the actor in the query and reads 204 or 404 as done', async () => {
  await withFetch(async (calls) => {
    await removeWorkItemDependency(UUID_A, UUID_B, '王 五');
    assert.equal(calls[0]!.url, `/api/work-items/${UUID_A}/dependencies/${UUID_B}?actor=${encodeURIComponent('王 五')}`);
    assert.equal(calls[0]!.init?.method, 'DELETE');
  }, () => new Response(null, { status: 204 }));
  await withFetch(async () => {
    await removeWorkItemDependency(UUID_A, UUID_B, 'alice');
  }, () => new Response(JSON.stringify({ error: 'That dependency is not recorded' }), { status: 404 }));
  await withFetch(async () => {
    await assert.rejects(() => removeWorkItemDependency(UUID_A, UUID_B, 'alice'),
      (error: unknown) => error instanceof ApiError && error.status === 500);
  }, () => new Response('boom', { status: 500 }));
});

test('the both-sides list decodes dependencies and dependents', async () => {
  await withFetch(async () => {
    const answer = await listWorkItemDependencies(UUID_A);
    assert.deepEqual(answer.dependencies.map(node => node.id), [UUID_B]);
    assert.deepEqual(answer.dependents.map(node => node.id), [UUID_C]);
  }, () => new Response(JSON.stringify({
    dependencies: [dagGraph.nodes[1]],
    dependents: [{ ...dagGraph.nodes[0], id: UUID_C, project_id: UUID_C }],
  }), { status: 200 }));
});

test('the labels render ids as titles with projects, and the panel mounts to static markup', () => {
  assert.equal(nodeLabel(dagGraph.nodes[0]!), 'CMDB 资产模型扩容');
  assert.equal(nodeLabel({ id: UUID_C, title: '  ' }), UUID_C.slice(0, 8));
  assert.equal(chainLabel(dagGraph, dagGraph.topo_order), '监控指标接入（Monitoring） → CMDB 资产模型扩容（CMDB）');
  // The closed panel renders its shell (the read happens in an effect, so nothing is fetched here);
  // a crash here would take the whole /workflows page down with it.
  const markup = renderToStaticMarkup(createElement(WorkItemDagPanel));
  assert.ok(markup.includes('跨项目任务依赖'), markup.slice(0, 200));
});
