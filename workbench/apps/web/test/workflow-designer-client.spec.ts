import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApiError, DESIGNER_REFUSAL_MESSAGES, WorkflowDefinitionErrorsError, createDesignerDraft,
  getDesignerDraft, listDesignerDrafts, listPublishedWorkflows, previewDesignerDraft,
  publishDesignerDraft, startWorkflowRun, updateDesignerDraft,
  type WorkflowDraftView,
} from '../src/api/client.js';

/**
 * The designer client, apart from the page (REQ-27 WB-027 CP2): the exact paths it asks, the strict
 * decoders that refuse malformed payloads before anything renders, the fixed refusal wordings (the
 * CONFIG_REFUSAL_MESSAGES precedent), and the itemized publish-validation error channel. fetch is
 * replaced, so a call that reaches the network fails the case.
 */

const DRAFT_ID = 'd1d1d1d1-0000-4000-8000-000000000001';
const PROJECT_ID = 'c1c1c1c1-0000-4000-8000-00000000000c';
const DEFINITION_ID = 'e2e2e2e2-0000-4000-8000-000000000002';

const DRAFT_ROW = {
  id: DRAFT_ID,
  name: 'crud-flow',
  project_id: PROJECT_ID,
  document_json: JSON.stringify({ steps: [{ key: 'a', kind: 'intake' }] }),
  revision: 1,
  actor: 'web',
  created_at: '2026-12-09T00:00:00.000Z',
  updated_at: '2026-12-09T00:00:00.000Z',
};

const POINTER_ROW = {
  name: 'crud-flow',
  definition_id: DEFINITION_ID,
  published_at: '2026-12-09T01:00:00.000Z',
  actor: 'web',
  definition: {
    id: DEFINITION_ID, name: 'crud-flow', version: 1,
    schema_sha256: 'a'.repeat(64), created_at: '2026-12-09T01:00:00.000Z',
  },
};

/** Answers one request with a JSON payload; records the method+URL the client asked for. */
function answering(payload: unknown, asked: Array<{ method: string; url: string }>, status = 200): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push({ method: init?.method ?? 'GET', url: String(input) });
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const refusesDecode = async (
  call: () => Promise<unknown>, payload: unknown, note: string,
): Promise<void> => {
  const restore = globalThis.fetch;
  globalThis.fetch = answering(payload, []);
  try {
    await assert.rejects(call, (error: unknown) =>
      error instanceof ApiError && error.message.includes('结构不正确'), note);
  } finally { globalThis.fetch = restore; }
};

test('drafts list and detail ask the designer routes and decode strictly', async () => {
  const asked: Array<{ method: string; url: string }> = [];
  const restore = globalThis.fetch;
  globalThis.fetch = answering({ drafts: [DRAFT_ROW] }, asked);
  try {
    const drafts = await listDesignerDrafts();
    assert.equal(asked[0]?.url, '/api/workflows/designer/drafts');
    assert.equal(drafts.length, 1);
    const draft = drafts[0] as WorkflowDraftView;
    assert.equal(draft.id, DRAFT_ID);
    assert.equal(draft.name, 'crud-flow');
    assert.equal(draft.project_id, PROJECT_ID);
    assert.deepEqual(draft.document.steps, [{ key: 'a', kind: 'intake' }]);
    assert.equal(draft.revision, 1);

    globalThis.fetch = answering(DRAFT_ROW, asked);
    await getDesignerDraft(DRAFT_ID);
    assert.equal(asked[1]?.url, `/api/workflows/designer/drafts/${DRAFT_ID}`);
  } finally { globalThis.fetch = restore; }
});

test('draft writes carry actor=web and the CAS revision', async () => {
  const asked: Array<{ method: string; url: string }> = [];
  const restore = globalThis.fetch;
  let body: unknown;
  const capturing = (payload: unknown): typeof fetch => (async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push({ method: init?.method ?? 'GET', url: String(input) });
    body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    globalThis.fetch = capturing(DRAFT_ROW);
    await createDesignerDraft({ source: 'blank', name: 'new-flow', projectId: PROJECT_ID });
    assert.equal(asked[0]?.method, 'POST');
    assert.deepEqual((body as Record<string, unknown>).source, 'blank');
    assert.deepEqual((body as Record<string, unknown>).actor, 'web');

    await updateDesignerDraft(DRAFT_ID, { steps: [] }, 3);
    assert.equal(asked[1]?.method, 'PATCH');
    assert.deepEqual((body as Record<string, unknown>).revision, 3);
  } finally { globalThis.fetch = restore; }
});

test('malformed payloads are refused before anything renders', async () => {
  await refusesDecode(() => listDesignerDrafts(), {}, 'no drafts array');
  await refusesDecode(() => listDesignerDrafts(), { drafts: 'nope' }, 'drafts not an array');
  await refusesDecode(() => listDesignerDrafts(), { drafts: [{ ...DRAFT_ROW, id: 'nope' }] }, 'bad id');
  await refusesDecode(() => listDesignerDrafts(),
    { drafts: [{ ...DRAFT_ROW, name: 'UPPER' }] }, 'bad name');
  await refusesDecode(() => listDesignerDrafts(),
    { drafts: [{ ...DRAFT_ROW, document_json: '{broken' }] }, 'unreadable document');
  await refusesDecode(() => listDesignerDrafts(),
    { drafts: [{ ...DRAFT_ROW, document_json: '[]' }] }, 'document without steps');
  await refusesDecode(() => listPublishedWorkflows(),
    { published: 'nope' }, 'published not an array');
  await refusesDecode(() => listPublishedWorkflows(), { published: [{ ...POINTER_ROW, name: 'X' }] }, 'bad pointer name');
  await refusesDecode(() => previewDesignerDraft(DRAFT_ID),
    { validation: { valid: true }, order: 'nope' }, 'preview order not an array');
  await refusesDecode(() => previewDesignerDraft(DRAFT_ID),
    { validation: { valid: false, errors: 'nope' } }, 'preview errors not an array');
});

test('publish returns the result and the itemized 400 rides WorkflowDefinitionErrorsError', async () => {
  const asked: Array<{ method: string; url: string }> = [];
  const restore = globalThis.fetch;
  try {
    globalThis.fetch = answering({
      definition: POINTER_ROW.definition, pointer: POINTER_ROW, replayed: false,
    }, asked);
    const result = await publishDesignerDraft(DRAFT_ID, { expectedRevision: 1, projectId: PROJECT_ID });
    assert.equal(asked[0]?.url, `/api/workflows/designer/drafts/${DRAFT_ID}/publish`);
    assert.equal(result.definition.version, 1);
    assert.equal(result.pointer.name, 'crud-flow');
    assert.equal(result.replayed, false);

    globalThis.fetch = answering({ error: 'Invalid workflow definition: a: bad', errors: ['a: bad', 'b: worse'] }, [], 400);
    await assert.rejects(() => publishDesignerDraft(DRAFT_ID), (error: unknown) => {
      assert.ok(error instanceof WorkflowDefinitionErrorsError);
      assert.deepEqual(error.errors, ['a: bad', 'b: worse']);
      return true;
    });

    // The repository's publish pointer carries no embedded definition: the published definition that
    // rides beside it fills the pointer view in (the shape the real publish route answers with).
    globalThis.fetch = answering({
      definition: POINTER_ROW.definition,
      pointer: { name: 'crud-flow', definition_id: DEFINITION_ID, published_at: '2026-12-09T01:00:00.000Z', actor: 'web' },
      replayed: true,
    }, []);
    const replayed = await publishDesignerDraft(DRAFT_ID);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.pointer.definition.id, DEFINITION_ID);
    assert.equal(replayed.pointer.definition.version, 1);
  } finally { globalThis.fetch = restore; }
});

test('conflicts and misses carry the fixed refusal wordings, never raw codes', async () => {
  const restore = globalThis.fetch;
  const failing = (status: number, payload: unknown): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      void input; void init;
      return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
  try {
    globalThis.fetch = failing(409, { error: 'The workflow draft changed since it was loaded' });
    await assert.rejects(() => updateDesignerDraft(DRAFT_ID, { steps: [] }, 1),
      (error: unknown) => error instanceof ApiError &&
        error.message === DESIGNER_REFUSAL_MESSAGES.draft_conflict && error.status === 409);
    globalThis.fetch = failing(404, { error: 'Workflow draft not found' });
    await assert.rejects(() => getDesignerDraft(DRAFT_ID),
      (error: unknown) => error instanceof ApiError &&
        error.message === DESIGNER_REFUSAL_MESSAGES.not_found && error.status === 404);
    globalThis.fetch = failing(400, { error: 'Invalid workflow definition: a: bad', errors: ['a: bad'] });
    await assert.rejects(() => updateDesignerDraft(DRAFT_ID, { steps: [] }, 1),
      (error: unknown) => error instanceof WorkflowDefinitionErrorsError);
  } finally { globalThis.fetch = restore; }
});

test('the preview is a plain 200 read with the validation contract intact', async () => {
  const asked: Array<{ method: string; url: string }> = [];
  const restore = globalThis.fetch;
  try {
    globalThis.fetch = answering({ validation: { valid: true, steps: [], order: ['a', 'b'] }, order: ['a', 'b'] }, asked);
    const preview = await previewDesignerDraft(DRAFT_ID, { projectId: PROJECT_ID });
    assert.equal(asked[0]?.url, `/api/workflows/designer/drafts/${DRAFT_ID}/preview`);
    assert.equal(preview.validation.valid, true);
    assert.deepEqual(preview.order, ['a', 'b']);
    globalThis.fetch = answering({ validation: { valid: false, errors: ['环境发现不可用：…'] }, order: [] }, []);
    const failed = await previewDesignerDraft(DRAFT_ID);
    assert.deepEqual(failed.validation, { valid: false, errors: ['环境发现不可用：…'] });
    assert.deepEqual(failed.order, []);
  } finally { globalThis.fetch = restore; }
});

test('the by-name start freezes the pointer version and refuses an ambiguous input', async () => {
  const asked: Array<{ method: string; url: string }> = [];
  const restore = globalThis.fetch;
  try {
    globalThis.fetch = answering({
      run: { id: 'run-1', status: 'pending', definition_id: DEFINITION_ID },
      steps: [], definition: POINTER_ROW.definition,
    }, asked);
    const started = await startWorkflowRun({ name: 'crud-flow', workItemId: PROJECT_ID.replace('c', 'd') });
    assert.equal(asked[0]?.url, '/api/workflows/runs');
    assert.equal(started.definition.name, 'crud-flow');
    assert.equal(started.definition.version, 1);
    assert.equal(started.run.definition_id, DEFINITION_ID);
    await assert.rejects(() => startWorkflowRun({ name: 'crud-flow', definitionId: DEFINITION_ID, workItemId: 'x' }),
      (error: unknown) => error instanceof ApiError && error.status === 400);
    await assert.rejects(() => startWorkflowRun({ workItemId: 'x' }), ApiError);
  } finally { globalThis.fetch = restore; }
});
