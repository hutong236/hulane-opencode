import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, listExecutionWorkItems } from '../src/api/client.js';

/**
 * The start-face work-items client, apart from the page: the exact path it asks, the strict decode that
 * refuses anything malformed before a row is rendered, and the projectId filter. fetch is replaced, so a
 * call that reaches the network fails the case.
 */
const ITEM = {
  id: 'b1b1b1b1-0000-4000-8000-000000000001',
  project_id: 'c1c1c1c1-0000-4000-8000-00000000000c',
  project_name: 'CMDB',
  status: 'queued',
  title: 'CMDB 资产模型扩容',
  created_at: '2026-12-03T00:00:00.000Z',
};

/** Answers one request with the given payload; records the URL the client asked for. */
function answering(payload: unknown, asked: string[]): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

test('the list asks the workflow work-items endpoint and decodes rows strictly', async () => {
  const restore = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = answering({ workItems: [ITEM] }, asked);
  try {
    const rows = await listExecutionWorkItems();
    assert.deepEqual(rows, [ITEM]);
    assert.equal(asked[0], '/api/workflows/work-items');
    // A projectId filter rides the query string.
    await listExecutionWorkItems({ projectId: ITEM.project_id });
    assert.equal(asked[1], `/api/workflows/work-items?projectId=${ITEM.project_id}`);
  } finally { globalThis.fetch = restore; }
});

test('a malformed row is refused before anything is rendered', async () => {
  const restore = globalThis.fetch;
  try {
    const refuses = async (payload: unknown, note: string): Promise<void> => {
      globalThis.fetch = answering(payload, []);
      await assert.rejects(() => listExecutionWorkItems(),
        (error: unknown) => error instanceof ApiError && error.message.includes('结构不正确'), note);
    };
    await refuses({}, 'no workItems array');
    await refuses({ workItems: 'nope' }, 'workItems not an array');
    await refuses({ workItems: [{ ...ITEM, id: 'not-a-uuid' }] }, 'bad id');
    await refuses({ workItems: [{ ...ITEM, project_name: '' }] }, 'blank project name');
    await refuses({ workItems: [{ ...ITEM, title: 7 }] }, 'title not text');
    await refuses({ workItems: [ITEM, ITEM] }, 'duplicate id');
    await refuses({ workItems: [{ ...ITEM, created_at: '' }] }, 'blank created_at');
  } finally { globalThis.fetch = restore; }
});

test('a non-OK answer is an ApiError carrying the status', async () => {
  const restore = globalThis.fetch;
  globalThis.fetch = (async () => new Response('boom', { status: 500 })) as typeof fetch;
  try {
    await assert.rejects(() => listExecutionWorkItems(),
      (error: unknown) => error instanceof ApiError && error.status === 500);
  } finally { globalThis.fetch = restore; }
});
