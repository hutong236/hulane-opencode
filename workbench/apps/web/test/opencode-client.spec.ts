import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApiError, getOpenCodeMessages, getOpenCodeServer, listOpenCodeSessions, replyOpenCodePermission,
} from '../src/api/client.js';

/**
 * The OpenCode client contract, apart from any page: what it refuses before anything is asked of the API, and what
 * it refuses in an answer. A fetch that answers is replaced, so a call that reaches the network fails the case.
 */
const PROJECT = '12345678-1234-4234-8234-123456789abc';
const SESSION = 'ses_Ab01';

const server = (overrides: Record<string, unknown> = {}) => ({
  id: 'srv', project_id: PROJECT, kind: 'managed', directory: '/tmp/cmdb', base_url: 'http://127.0.0.1:4096',
  pid: 4321, version: '2.2.7', state: 'running', readonly_agent: true, started_at: null, ended_at: null, ...overrides,
});
const session = (overrides: Record<string, unknown> = {}) => ({
  id: SESSION, title: 'look', agent: 'workbench-readonly', created: 1, updated: 2, ...overrides,
});
const message = (overrides: Record<string, unknown> = {}) => ({
  id: 'msg_1', type: 'user', created: 1, text: 'hello', parts: [], agent: null, model: null, outcome: null,
  error: null, changed: false, ...overrides,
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

/** Answers one JSON body and records that the network was reached. */
function answer(body: unknown, status = 200) {
  const reached: string[] = [];
  const globalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    reached.push(String(input));
    return new Response(status === 204 ? null : JSON.stringify(body), {
      status, headers: { 'content-type': status === 204 ? 'none' : 'application/json' },
    });
  }) as typeof fetch;
  return { reached, restore: () => { globalThis.fetch = globalFetch; } };
}

test('a session is named by its id and a project by its UUID before anything is asked', async () => {
  for (const bad of ['../event', 'SES_upper', 'ses_', 'x'.repeat(200), '']) {
    await refuses(() => getOpenCodeMessages(PROJECT, bad), bad);
    await refuses(() => replyOpenCodePermission(PROJECT, bad, 'per_1', 'allow'), bad);
  }
  await refuses(() => getOpenCodeServer('not-a-uuid'), 'project id');
  await refuses(() => listOpenCodeSessions('..'), 'project id');
  // A reply that is neither allow nor reject is refused here as well.
  const asked = answer({ permissions: [] });
  try {
    await refuses(() => replyOpenCodePermission(PROJECT, SESSION, 'per_1', 'perhaps' as 'allow'), '');
    assert.deepEqual(asked.reached, [], 'something was asked of the API');
  } finally { asked.restore(); }
});

test('a server record is read only in the shapes the API sends', async () => {
  const ok = answer({ server: server(), held: true });
  try {
    assert.deepEqual(await getOpenCodeServer(PROJECT), { server: server(), held: true });
    // A state the page does not know is still a record: a newer API must not fail the whole panel.
    assert.equal((await getOpenCodeServer(PROJECT)).server?.state, 'running');
    for (const broken of [
      server({ state: '' }), server({ state: 5 }), server({ kind: 'ours' }), server({ pid: '4321' }),
      server({ readonly_agent: 'yes' }), server({ base_url: 9 }), server({ ended_at: 0 }),
      { held: true },
    ]) {
      const refused = answer({ server: broken, held: true });
      try {
        await refuses(() => getOpenCodeServer(PROJECT), JSON.stringify(broken).slice(0, 60));
      } finally { refused.restore(); }
    }
  } finally { ok.restore(); }
});

test('a session list and a message list are read only in the shapes the API sends', async () => {
  const sessions = answer({ sessions: [session()], recorded: [] });
  try {
    assert.deepEqual((await listOpenCodeSessions(PROJECT)).sessions, [session()]);
    // A title the server left out is an empty one, not a refusal.
    const bare = answer({ sessions: [session({ title: undefined })], recorded: [] });
    try { assert.deepEqual((await listOpenCodeSessions(PROJECT)).sessions[0].title, ''); }
    finally { bare.restore(); }
    for (const broken of [
      session({ id: '../event' }), session({ created: '1' }), session({ agent: 7 }),
      { sessions: {}, recorded: [] }, { sessions: [] },
    ]) {
      const refused = answer(Array.isArray(broken) ? broken : { sessions: [broken], recorded: [] });
      try {
        await refuses(() => listOpenCodeSessions(PROJECT), JSON.stringify(broken).slice(0, 60));
      } finally { refused.restore(); }
    }
  } finally { sessions.restore(); }

  const messages = answer({ messages: [message()] });
  try {
    assert.deepEqual(await getOpenCodeMessages(PROJECT, SESSION), [message()]);
    for (const broken of [
      message({ parts: 'none' }), message({ changed: 'no' }), message({ error: 1 }),
      message({ type: 7 }), message({ id: '' }),
      { messages: {} },
    ]) {
      const refused = answer({ messages: [broken] });
      try {
        await refuses(() => getOpenCodeMessages(PROJECT, SESSION), JSON.stringify(broken).slice(0, 60));
      } finally { refused.restore(); }
    }
  } finally { messages.restore(); }
});

test('a message part of a type the page does not know is left out, not the message', async () => {
  const mixed = answer({
    messages: [message({
      parts: [
        { type: 'text', text: 'a' },
        { type: 'video', url: 'x' },
        { type: 'reasoning', text: 'why' },
        { type: 'tool', name: 'read', status: 'completed', error: null },
      ],
    })],
  });
  try {
    const [read] = await getOpenCodeMessages(PROJECT, SESSION);
    assert.deepEqual(read.parts, [
      { type: 'text', text: 'a' },
      { type: 'reasoning', text: 'why' },
      { type: 'tool', name: 'read', status: 'completed', error: null },
    ]);
  } finally { mixed.restore(); }
});
