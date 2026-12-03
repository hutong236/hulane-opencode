import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApiError, listRunEvents, parseEventFrame, streamRunEvents,
  type EventStreamStatus, type ExecutionEventView,
} from '../src/api/client.js';

/**
 * The execution event client, apart from the page: what it refuses before anything is asked of the API, the
 * frames it parses, and how it reconnects — resuming from the last seq it received and never repeating an
 * event. fetch is replaced, so a call that reaches the network fails the case.
 */
const JOB = '12345678-1234-4234-8234-123456789abc';

const envelope = (seq: number, type = 'job_claimed'): unknown => ({
  id: `00000000-0000-4000-8000-0000000000${String(seq).padStart(2, '0')}`,
  run_id: null, step_id: null, job_id: JOB, project_id: JOB,
  seq, source: 'worker', event_type: type, payload: { attempt: seq }, occurred_at: '2026-12-03T00:00:00.000Z',
});

const frameOf = (event: unknown): string =>
  `id: ${(event as { seq: number }).seq}\nevent: ${(event as { event_type: string }).event_type}\ndata: ${JSON.stringify(event)}\n\n`;

/** An SSE answer whose body carries the given frames, then either closes or holds until the signal aborts. */
function sseResponse(frames: readonly string[], hold = false, signal?: AbortSignal): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      if (hold) {
        signal?.addEventListener('abort', () => {
          try { controller.error(new Error('aborted')); } catch { /* already closed */ }
        });
      } else {
        controller.close();
      }
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('a frame is its cursor, its kind and its data; comments and shapeless frames read as nothing', () => {
  assert.deepEqual(parseEventFrame('id: 7\nevent: tool_call\ndata: {"seq":7}'), {
    id: 7, event: 'tool_call', data: '{"seq":7}',
  });
  assert.equal(parseEventFrame(': heartbeat'), null, 'a keep-alive comment is not an event');
  assert.equal(parseEventFrame('event: tool_call\ndata: {}'), null, 'no cursor, no event');
  assert.equal(parseEventFrame('id: x\nevent: t\ndata: {}'), null, 'a cursor that is not a number is no event');
  assert.equal(parseEventFrame('id: 3'), null, 'no data, no event');
});

/** Reads a refusal: a throw of ApiError, whether the call throws at once or rejects. */
async function refuses(run: () => unknown, note: string): Promise<void> {
  try { await run(); }
  catch (error) {
    if (error instanceof ApiError) return;
    throw error;
  }
  assert.fail(`expected a refusal: ${note}`);
}

test('a stream target is exactly one run or one job, both named by UUID, before anything is asked', async () => {
  const restoreFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    assert.fail('nothing may be asked of the API for a malformed target');
  }) as typeof fetch;
  try {
    for (const bad of [{}, { runId: JOB, jobId: JOB }, { runId: 'nope' }, { jobId: '../x' }]) {
      await refuses(() => listRunEvents(bad, 0, 10), JSON.stringify(bad));
    }
    await refuses(() => listRunEvents({ jobId: JOB }, -1, 10), 'cursor');
    await refuses(() => listRunEvents({ jobId: JOB }, 0, 0), 'limit');
  } finally { globalThis.fetch = restoreFetch; }
});

test('a replay page is decoded strictly: envelope in, view out; a broken page is refused', async () => {
  const asked: string[] = [];
  const globalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response(JSON.stringify({ events: [envelope(1), envelope(2, 'job_succeeded')], total: 2 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const page = await listRunEvents({ jobId: JOB }, 0, 200);
    assert.equal(asked[0], `/api/jobs/${JOB}/events?after=0&limit=200`);
    assert.equal(page.total, 2);
    const first = page.events[0]! as ExecutionEventView;
    assert.deepEqual(
      [first.seq, first.source, first.event_type, first.job_id, first.payload.attempt, first.occurred_at],
      [1, 'worker', 'job_claimed', JOB, 1, '2026-12-03T00:00:00.000Z'],
    );
    // The cursor and the page size the reader asked for are in the query.
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      return new Response(JSON.stringify({ events: [], total: 0 }), { status: 200 });
    }) as typeof fetch;
    await listRunEvents({ runId: JOB }, 40, 5);
    assert.equal(asked[1], `/api/runs/${JOB}/events?after=40&limit=5`);
    // A page that lies about its shape is refused as a whole.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ events: [{ seq: 0 }], total: 1 }), { status: 200 })) as typeof fetch;
    await assert.rejects(() => listRunEvents({ jobId: JOB }, 0, 10), ApiError);
  } finally { globalThis.fetch = globalFetch; }
});

test('a broken stream reconnects from the last seq it received and never repeats an event', async () => {
  const asked: string[] = [];
  const cursors: Array<string | undefined> = [];
  const events: ExecutionEventView[] = [];
  const statuses: Array<{ status: EventStreamStatus; attempt: number; lastSeq: number }> = [];
  const controller = new AbortController();
  const globalFetch = globalThis.fetch;
  let call = 0;
  let holdSignal: AbortSignal | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    cursors.push(headers['Last-Event-ID']);
    call += 1;
    if (call === 1) {
      // First connection: the backlog replays, then the server's side drops.
      return sseResponse([': connected\n\n', frameOf(envelope(1)), frameOf(envelope(2, 'server_started'))]);
    }
    if (call === 2) {
      // The reconnect resumes past the cursor; what it already saw is not sent again — a rewound duplicate
      // is in the bytes, and the client is the one that has to drop it.
      return sseResponse([frameOf(envelope(2, 'server_started')), frameOf(envelope(3, 'prompt_sent'))]);
    }
    holdSignal = init?.signal;
    return sseResponse([': heartbeat\n\n'], true, holdSignal);
  }) as typeof fetch;
  try {
    streamRunEvents({ jobId: JOB }, {
      onEvent: event => events.push(event),
      onStatus: (status, meta) => statuses.push({ status, attempt: meta.attempt, lastSeq: meta.lastSeq }),
      signal: controller.signal,
    });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && events.length < 3) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual(events.map(event => event.seq), [1, 2, 3],
      'every event arrives exactly once, whatever the reconnect replayed twice');
    assert.deepEqual(events.map(event => event.event_type),
      ['job_claimed', 'server_started', 'prompt_sent']);
    // The stream opens without a query — an `after` query would be answered with a JSON page, not a stream —
    // and the reconnect resumes through the `Last-Event-ID` header instead.
    assert.deepEqual(asked.slice(0, 2), [`/api/jobs/${JOB}/events`, `/api/jobs/${JOB}/events`]);
    assert.deepEqual(cursors.slice(0, 2), [undefined, '2']);
    const goneLive = statuses.filter(entry => entry.status === 'live');
    assert.ok(goneLive.length >= 2, 'the connection went live after the first open and after the reconnect');
    assert.deepEqual(goneLive[0], { status: 'live', attempt: 0, lastSeq: 0 });
    const reconnections = statuses.filter(entry => entry.status === 'reconnecting');
    assert.ok(reconnections.length >= 1, 'the break was reported as reconnecting');
    assert.deepEqual(reconnections[0], { status: 'reconnecting', attempt: 1, lastSeq: 2 });
    assert.equal(reconnections[0]!.lastSeq, 2, 'the reconnecting tag names the last seq received');
    // The abort ends the loop with a closed report, not an unhandled rejection.
    controller.abort();
    const closed = await new Promise<{ status: EventStreamStatus; attempt: number; lastSeq: number } | undefined>(
      (resolve) => {
        const started = Date.now();
        const timer = setInterval(() => {
          const entry = statuses.at(-1);
          if (entry?.status === 'closed' || Date.now() - started > 5_000) {
            clearInterval(timer);
            resolve(entry);
          }
        }, 50);
      });
    assert.equal(closed?.status, 'closed');
  } finally {
    controller.abort();
    globalThis.fetch = globalFetch;
  }
});

test('a stream the API refuses with 404 is reported closed, not retried in a loop', async () => {
  const asked: string[] = [];
  const statuses: EventStreamStatus[] = [];
  const controller = new AbortController();
  const globalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response(JSON.stringify({ error: 'Job not found' }), {
      status: 404, headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    streamRunEvents({ jobId: JOB }, {
      onEvent: () => assert.fail('no event can arrive from a refused stream'),
      onStatus: status => statuses.push(status),
      signal: controller.signal,
    });
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && statuses.at(-1) !== 'closed') {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(statuses, ['closed']);
    assert.equal(asked.length, 1, 'the refusal is not retried');
  } finally {
    controller.abort();
    globalThis.fetch = globalFetch;
  }
});
