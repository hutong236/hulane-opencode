import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApiError, cancelSchedulerTask, decodeSchedulerTaskDetail, decodeSchedulerTaskList, getSchedulerTask,
  listSchedulerTasks, pauseSchedulerTask, resumeSchedulerTask, retrySchedulerTask, SCHEDULER_STATE_FILTERS,
} from '../src/api/client.ts';

/**
 * The scheduler client, apart from the page: only the eight states the database itself allows decode, every
 * task carries a UUID id and a 64-hex checksum, events must be the API's own audit shape, duplicate rows and
 * unknown states are refused before anything renders, and the action calls name the actor `web`.
 */

const TASK_ID = 'a1a1a1a1-0000-4000-8000-000000000001';
const ITEM_ID = 'b2b2b2b2-0000-4000-8000-000000000002';
const PROJECT_ID = 'c3c3c3c3-0000-4000-8000-000000000003';

function taskPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: TASK_ID, work_item_id: ITEM_ID, project_id: PROJECT_ID,
    project_slug: 'cmdb', project_name: 'CMDB',
    requirement_version_id: 'd4d4d4d4-0000-4000-8000-000000000004',
    dag_snapshot_json: '{"edges":[]}', dag_snapshot_sha256: 'a'.repeat(64),
    workflow_run_id: null, execution_job_id: null, priority: 0, state: 'runnable',
    blocked_reason: null, attempt_count: 0, last_dispatched_at: null, settled_at: null,
    created_at: '2026-12-07T00:00:00.000Z', updated_at: '2026-12-07T00:00:00.000Z',
    ...overrides,
  };
}

function eventPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'e5e5e5e5-0000-4000-8000-000000000005', task_id: TASK_ID, actor: 'alice',
    action: 'submitted', reason: null, detail: { edges: 0, sha256: 'a'.repeat(64) },
    created_at: '2026-12-07T00:00:00.000Z',
    ...overrides,
  };
}

/** Installs a fetch stub that answers every call with the given status and body, and records the asks. */
function stubFetch(answer: () => { status: number; body: unknown }): {
  asked: string[];
  bodies: unknown[];
  restore(): void;
} {
  const asked: string[] = [];
  const bodies: unknown[] = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push(`${init?.method ?? 'GET'} ${String(input)}`);
    try { bodies.push(JSON.parse(String(init?.body ?? 'null'))); } catch { bodies.push(null); }
    const { status, body } = answer();
    return new Response(body === undefined ? undefined : JSON.stringify(body), { status });
  }) as typeof fetch;
  return {
    asked, bodies,
    restore: () => { globalThis.fetch = oldFetch; },
  };
}

async function refuses(run: () => unknown, note: string): Promise<void> {
  try { await run(); }
  catch (error) {
    if (error instanceof ApiError) return;
    throw error;
  }
  assert.fail(`expected a refusal: ${note}`);
}

/** A decode-level refusal: the decoder throws before anything renders, however the caller wraps it. */
async function throwsAny(run: () => unknown, note: string): Promise<void> {
  try { await run(); }
  catch (error) {
    if (error instanceof Error) return;
    throw error;
  }
  assert.fail(`expected a refusal: ${note}`);
}

test('a list decodes strictly: only the eight real states, unique UUID rows, and the filter rides the query', async () => {
  const stub = stubFetch(() => ({
    status: 200, body: { tasks: [taskPayload()] },
  }));
  try {
    const tasks = await listSchedulerTasks({ state: 'blocked', projectId: PROJECT_ID });
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.state, 'runnable');
    assert.equal(stub.asked.at(-1), `GET /api/scheduler/tasks?state=blocked&projectId=${PROJECT_ID}`);
    const unfiltered = await listSchedulerTasks();
    assert.equal(unfiltered.length, 1);
    assert.equal(stub.asked.at(-1), 'GET /api/scheduler/tasks');
    assert.deepEqual([...SCHEDULER_STATE_FILTERS],
      ['runnable', 'blocked', 'waiting_approval', 'running', 'failed', 'paused', 'cancelled', 'completed']);
  } finally { stub.restore(); }
});

test('a broken list is refused before anything renders', async () => {
  const stub = stubFetch(() => ({ status: 200, body: { tasks: [] } }));
  try {
    const broken: Array<[string, unknown]> = [
      ['not an object', []],
      ['tasks missing', {}],
      ['tasks not an array', { tasks: {} }],
      ['state outside the name list', { tasks: [taskPayload({ state: 'thinking' })] }],
      ['id not a UUID', { tasks: [taskPayload({ id: 'not-a-uuid' })] }],
      ['checksum not 64 hex', { tasks: [taskPayload({ dag_snapshot_sha256: 'short' })] }],
      ['priority out of range', { tasks: [taskPayload({ priority: 101 })] }],
      ['attempt count negative', { tasks: [taskPayload({ attempt_count: -1 })] }],
      ['optional field typed wrong', { tasks: [taskPayload({ workflow_run_id: 7 })] }],
      ['created_at missing', { tasks: [taskPayload({ created_at: '' })] }],
      ['duplicate rows', { tasks: [taskPayload(), taskPayload()] }],
    ];
    for (const [note, payload] of broken) {
      await throwsAny(() => decodeSchedulerTaskList(payload), note);
    }
    // The live path refuses the same way.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ tasks: [{ id: 'x' }] }), { status: 200 })) as typeof fetch;
    await refuses(() => listSchedulerTasks(), 'live broken payload');
  } finally { stub.restore(); }
});

test('a detail decodes the task and its audit timeline; an unknown action is refused', async () => {
  const good = decodeSchedulerTaskDetail({ task: taskPayload(), events: [eventPayload()] });
  assert.equal(good.task.id, TASK_ID);
  assert.equal(good.events.length, 1);
  assert.deepEqual(good.events[0]!.detail, { edges: 0, sha256: 'a'.repeat(64) });

  const broken: Array<[string, unknown]> = [
    ['no task', { events: [] }],
    ['broken task', { task: { id: 'x' }, events: [] }],
    ['events missing', { task: taskPayload() }],
    ['events not an array', { task: taskPayload(), events: {} }],
    ['event without id', { task: taskPayload(), events: [eventPayload({ id: null })] }],
    ['event action outside the list', { task: taskPayload(), events: [eventPayload({ action: 'teleported' })] }],
    ['event actor blank', { task: taskPayload(), events: [eventPayload({ actor: '  ' })] }],
    ['event reason typed wrong', { task: taskPayload(), events: [eventPayload({ reason: 3 })] }],
    ['event detail not an object', { task: taskPayload(), events: [eventPayload({ detail: [] })] }],
    ['event created_at missing', { task: taskPayload(), events: [eventPayload({ created_at: '' })] }],
  ];
  for (const [note, payload] of broken) await throwsAny(() => decodeSchedulerTaskDetail(payload), note);
});

test('the detail call refuses a non-UUID id before anything is asked of the API', async () => {
  let asked = 0;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async () => { asked += 1; return new Response('{}', { status: 200 }); }) as typeof fetch;
  try {
    await refuses(() => getSchedulerTask('../escape'), 'path traversal id');
    await refuses(() => getSchedulerTask(''), 'empty id');
    assert.equal(asked, 0, 'no request was made for a malformed id');
  } finally { globalThis.fetch = oldFetch; }
});

test('the action calls POST the web actor and decode the moved task; refusals carry the status', async () => {
  const stub = stubFetch(() => ({ status: 200, body: taskPayload({ state: 'paused' }) }));
  try {
    const paused = await cancelSchedulerTask(TASK_ID);
    assert.equal(paused.state, 'paused', 'the answer decodes into the moved task the API returned');
    assert.equal(stub.asked.at(-1), `POST /api/scheduler/tasks/${TASK_ID}/cancel`);
    const resume = await resumeSchedulerTask(TASK_ID);
    assert.equal(resume.id, TASK_ID);
    await pauseSchedulerTask(TASK_ID);
    await retrySchedulerTask(TASK_ID);
    assert.equal(stub.asked.length, 4);
    // Every action names its actor: the audit records who moved the task.
    for (const body of stub.bodies) assert.deepEqual(body, { actor: 'web' });
  } finally { stub.restore(); }

  const refusal = stubFetch(() => ({
    status: 409, body: { error: '任务正在运行,暂停不会中断执行;暂停只阻止未派发任务的派发(如实声明)' },
  }));
  try {
    let caught: unknown;
    try { await pauseSchedulerTask(TASK_ID); }
    catch (error) { caught = error; }
    assert.ok(caught instanceof ApiError, 'a refusal is an ApiError');
    assert.equal((caught as ApiError).status, 409);
    assert.match((caught as ApiError).message, /暂停/);
  } finally { refusal.restore(); }
});
