import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';

/**
 * The WB-014 event API in one fixture: the real app over a real database, its streams seeded through the same
 * repositories the pipeline writes through. The SSE cases listen on a real socket, because a hijacked answer
 * does not end within inject().
 */
function fixture() {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'wb-events-api-'));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  const job = database.jobs.enqueue({
    kind: 'workbench.echo', projectId: cmdb.id, idempotencyKey: 'events-api-job-01',
  });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-912',
    content: {
      title: 't', background: '', goal: '', scope: '', priority: 'high', risk: '',
      acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'events-api-item', '{}', ?, ?)
  `).run(crypto.randomUUID(), cmdb.id, versionId, new Date().toISOString(), new Date().toISOString());
  const itemId = (database.connection.prepare(
    'SELECT id FROM work_items ORDER BY rowid DESC LIMIT 1').get() as { id: string }).id;
  const definition = database.workflows.createDefinition('hulane-dev', { steps: [{ key: 'intake', kind: 'intake' }] });
  const run = database.workflows.createRun(definition.definition.id, itemId);
  const app = buildApp({ database });
  const call = async (method: 'GET', url: string, headers: Record<string, string> = {}) => {
    const response = await app.inject({ method, url, headers });
    return { status: response.statusCode, json: () => response.json(), payload: response.payload };
  };
  return {
    app, database, cmdb, jobId: job.job.id, runId: run.run.id, call,
    dispose: async () => { await app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
    temp,
  };
}

test('a stream that does not exist is a 404 answer, never an opened stream', async (t) => {
  const f = fixture();
  t.after(() => { void f.dispose(); });
  const noRun = await f.call('GET', '/api/runs/00000000-0000-4000-8000-0000000000ff/events');
  assert.equal(noRun.status, 404);
  assert.deepEqual(noRun.json(), { error: 'Workflow run not found' });
  const noJob = await f.call('GET', '/api/jobs/00000000-0000-4000-8000-0000000000ff/events');
  assert.equal(noJob.status, 404);
  assert.deepEqual(noJob.json(), { error: 'Job not found' });
  // A malformed cursor or page size is refused before anything else happens.
  const seeded = f.database.executionEvents.appendJobEvent({ jobId: f.jobId, source: 'worker', type: 'job_claimed', payload: {} });
  assert.equal(seeded.seq, 1);
  assert.equal((await f.call('GET', `/api/jobs/${f.jobId}/events?after=-1`)).status, 400);
  assert.equal((await f.call('GET', `/api/jobs/${f.jobId}/events?limit=0`)).status, 400);
  assert.equal((await f.call('GET', `/api/jobs/${f.jobId}/events?limit=abc`)).status, 400);
});

test('the replay page hands out ascending pages with a total, capped at a thousand', async (t) => {
  const f = fixture();
  t.after(() => { void f.dispose(); });
  const events = f.database.executionEvents;
  for (let index = 0; index < 1_005; index++) {
    events.appendJobEvent({ jobId: f.jobId, source: 'worker', type: 'tick', payload: { index } });
  }
  // The default page is two hundred.
  const first = await f.call('GET', `/api/jobs/${f.jobId}/events?after=0`);
  assert.equal(first.status, 200);
  const page = first.json() as { events: Array<{ seq: number }>; total: number };
  assert.equal(page.total, 1_005);
  assert.equal(page.events.length, 200);
  assert.deepEqual(page.events.map(event => event.seq), Array.from({ length: 200 }, (_, index) => index + 1));
  // A cursor hands out the next page; nothing before it, ascending.
  const second = await f.call('GET', `/api/jobs/${f.jobId}/events?after=200&limit=6`);
  assert.deepEqual((second.json() as { events: Array<{ seq: number }> }).events.map(event => event.seq),
    [201, 202, 203, 204, 205, 206]);
  // A page size past the cap is capped, not trusted.
  const capped = await f.call('GET', `/api/jobs/${f.jobId}/events?after=0&limit=5000`);
  assert.equal((capped.json() as { events: unknown[] }).events.length, 1000);
  // The envelope is the whole event: its stream, its seq, its payload.
  const one = (second.json() as { events: Array<Record<string, unknown>> }).events[0]!;
  assert.deepEqual(
    [typeof one.id, one.job_id, one.run_id, one.source, one.event_type, one.payload],
    ['string', f.jobId, null, 'worker', 'tick', { index: 200 }],
  );
  // Past the end of the stream: an empty page, the total still told.
  const tail = await f.call('GET', `/api/jobs/${f.jobId}/events?after=9999`);
  assert.deepEqual([tail.json().events.length, tail.json().total], [0, 1_005]);
  // The run's own stream is separate.
  const runPage = await f.call('GET', `/api/runs/${f.runId}/events?after=0`);
  assert.deepEqual([runPage.json().total, runPage.json().events[0].event_type], [1, 'run_created']);
});

test('a stream replays its backlog, then pushes new events as they are appended', async (t) => {
  const f = fixture();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  t.after(async () => {
    await reader?.cancel().catch(() => undefined);
    await f.app.close();
    f.database.close();
  });
  const events = f.database.executionEvents;
  events.appendJobEvent({ jobId: f.jobId, source: 'worker', type: 'job_claimed', payload: { attempt: 1 } });
  events.appendJobEvent({ jobId: f.jobId, source: 'opencode', type: 'server_started', payload: {} });
  await f.app.listen({ port: 0, host: '127.0.0.1' });
  const address = `http://127.0.0.1:${(f.app.server.address() as { port: number }).port}`;
  const response = await fetch(`${address}/api/jobs/${f.jobId}/events`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const readUntil = async (needle: string, what: string): Promise<string> => {
    let text = '';
    while (!text.includes(needle)) {
      const next = await Promise.race([
        reader!.read(),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5_000)),
      ]);
      assert.notEqual(next, 'timeout', `${what} never arrived`);
      if (next === 'timeout' || next.done) break;
      text += decoder.decode(next.value, { stream: true });
    }
    return text;
  };
  // The backlog replays in order, each frame carrying its cursor, its kind and its whole envelope.
  const backlog = await readUntil('"seq":2', 'the backlog');
  assert.ok(backlog.startsWith(': connected\n\n'), `the head is a comment: ${JSON.stringify(backlog.slice(0, 24))}`);
  const frames = backlog.split('\n\n').filter(frame => frame !== '' && !frame.startsWith(':'));
  assert.equal(frames.length, 2);
  const [first, second] = frames.map(frame => frame.split('\n'));
  assert.deepEqual(first!.slice(0, 2), ['id: 1', 'event: job_claimed']);
  assert.equal(first!.at(-1)!.startsWith('data: {'), true);
  const envelope = JSON.parse(first!.at(-1)!.slice(6)) as Record<string, unknown>;
  assert.deepEqual([envelope.seq, envelope.source, envelope.payload, envelope.occurred_at !== undefined],
    [1, 'worker', { attempt: 1 }, true]);
  assert.deepEqual(second!.slice(0, 2), ['id: 2', 'event: server_started']);
  // A live append arrives within the poll interval, as the next frame.
  events.appendJobEvent({ jobId: f.jobId, source: 'opencode', type: 'agent_verified', payload: { ok: true } });
  const live = await readUntil('"seq":3', 'the live event');
  assert.ok(live.includes('event: agent_verified'), live);
  assert.ok(live.includes('"payload":{"ok":true}'), 'the envelope carries the payload');
  // The reader hanging up leaves the application answering as before.
  await reader.cancel().catch(() => undefined);
  const health = await f.call('GET', '/api/health');
  assert.equal(health.status, 200);
});

test('a reconnecting reader sends Last-Event-ID and receives only what came after it', async (t) => {
  const f = fixture();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  t.after(async () => {
    await reader?.cancel().catch(() => undefined);
    await f.app.close();
    f.database.close();
  });
  const events = f.database.executionEvents;
  for (const type of ['job_claimed', 'server_started', 'agent_verified']) {
    events.appendJobEvent({ jobId: f.jobId, source: 'worker', type, payload: {} });
  }
  await f.app.listen({ port: 0, host: '127.0.0.1' });
  const address = `http://127.0.0.1:${(f.app.server.address() as { port: number }).port}`;
  // The reader had seen seq 1 and 2 before its connection dropped; it reconnects naming 2.
  const response = await fetch(`${address}/api/jobs/${f.jobId}/events`, {
    headers: { 'last-event-id': '2' },
  });
  reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && !text.includes('"seq":3')) {
    const next = await Promise.race([
      reader.read(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1_000)),
    ]);
    if (next === 'timeout' || next.done) break;
    text += decoder.decode(next.value, { stream: true });
  }
  const frames = text.split('\n\n').filter(frame => frame !== '' && !frame.startsWith(':'));
  assert.deepEqual(frames.map(frame => frame.split('\n')[0]), ['id: 3'],
    'only what came after the cursor is replayed');
  // A live append continues from there, never repeating the past.
  events.appendJobEvent({ jobId: f.jobId, source: 'worker', type: 'job_succeeded', payload: {} });
  while (!text.includes('"seq":4')) {
    const next = await Promise.race([
      reader.read(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3_000)),
    ]);
    if (next === 'timeout' || next.done) break;
    text += decoder.decode(next.value, { stream: true });
  }
  assert.ok(text.includes('id: 4\nevent: job_succeeded'), text);
  assert.ok(!text.includes('"seq":1') && !text.includes('"seq":2'), 'the past is not replayed twice');
  await reader.cancel().catch(() => undefined);
});

test('a kind or source that carries a newline is folded to one line, and the frame stays one frame', async (t) => {
  const f = fixture();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  t.after(async () => {
    await reader?.cancel().catch(() => undefined);
    await f.app.close();
    f.database.close();
  });
  // Nothing refuses such a value at the table (the checks are length-only), so the frame is where the
  // framing is defended: neither a `\r\n` in the kind nor in the source may split the SSE answer.
  f.database.executionEvents.appendJobEvent({
    jobId: f.jobId, source: 'bad\nsource', type: 'kind\r\nwith-newline', payload: { n: 1 },
  });
  await f.app.listen({ port: 0, host: '127.0.0.1' });
  const address = `http://127.0.0.1:${(f.app.server.address() as { port: number }).port}`;
  const response = await fetch(`${address}/api/jobs/${f.jobId}/events`);
  reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && !text.includes('"seq":1')) {
    const next = await Promise.race([
      reader.read(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1_000)),
    ]);
    if (next === 'timeout' || next.done) break;
    text += decoder.decode(next.value, { stream: true });
  }
  const frames = text.split('\n\n').filter(frame => frame !== '' && !frame.startsWith(':'));
  assert.equal(frames.length, 1, `the newline made more than one frame: ${JSON.stringify(text)}`);
  const lines = frames[0]!.split('\n');
  assert.deepEqual(lines.slice(0, 2), ['id: 1', 'event: kind with-newline'],
    'one cursor line and one kind line, both intact');
  assert.equal(lines.filter(line => line.startsWith('event:')).length, 1, 'one kind line, not two');
  const envelope = JSON.parse(lines.find(line => line.startsWith('data:'))!.slice(6)) as {
    source: string; event_type: string;
  };
  assert.equal(envelope.event_type, 'kind with-newline');
  assert.equal(envelope.source, 'bad source');
  await reader.cancel().catch(() => undefined);
});

test('a stream the server stops ends the reader\'s connection instead of leaving it hanging', async (t) => {
  const f = fixture();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  t.after(async () => {
    await reader?.cancel().catch(() => undefined);
    // The case itself closed the database, so the application's own close may have nothing left to say;
    // the teardown is still every handle, and the temp directory goes regardless.
    await f.app.close().catch(() => undefined);
    f.database.close();
    rmSync(f.temp, { recursive: true, force: true });
  });
  // One frame in the backlog, so the case knows the stream opened and replayed before the stop.
  f.database.executionEvents.appendJobEvent({ jobId: f.jobId, source: 'worker', type: 'job_claimed', payload: {} });
  await f.app.listen({ port: 0, host: '127.0.0.1' });
  const address = `http://127.0.0.1:${(f.app.server.address() as { port: number }).port}`;
  const response = await fetch(`${address}/api/jobs/${f.jobId}/events`);
  reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  // Wait past the backlog replay too (the '"seq":1' frame): asserting only on ': connected' could
  // race a transport that splits the header and the replayed frame into two chunks.
  while (!text.includes(': connected') || !text.includes('"seq":1')) {
    const next = await Promise.race([
      reader.read(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5_000)),
    ]);
    if (next === 'timeout') assert.fail('the connected head never arrived');
    if (next.done) break;
    text += decoder.decode(next.value, { stream: true });
  }
  assert.ok(text.includes(': connected'), 'the stream opened');
  // The database going away makes the stream's next poll fail — the same branch a failed read or write
  // takes. A stop that only dropped the timers left this connection open and silent: the reader waited
  // with no frame and no end, forever. A stop must also end the hijacked answer, so the reader's side
  // of the connection is told; it sees the stream's end instead of the silence.
  f.database.close();
  const next = await Promise.race([
    reader.read(),
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5_000)),
  ]);
  if (next === 'timeout') assert.fail('the connection hung after the stream stopped: no end ever arrived');
  assert.equal(next.done, true, 'the reader saw the end of the stream, not silence');
});
