import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApiError, decodeRecoveryOperationDetail, decodeRecoveryOperationList, dismissRecoveryOperation,
  getRecoveryOperation, listRecoveryOperations, RECOVERY_RESOLUTIONS, RECOVERY_STATUS_FILTERS,
  resolveRecoveryOperation, resumeRecoveredRun,
} from '../src/api/client.ts';

/**
 * The recovery client, apart from the page: only the statuses, scopes, classifications and resolutions the
 * database itself allows decode, every operation carries a UUID id and its redacted finding shape, the
 * history must be the API's own audit shape, duplicate rows and unknown states are refused before anything
 * renders, and the disposition calls carry the revision the page saw.
 */

const OPERATION_ID = 'a1a1a1a1-0000-4000-8000-000000000001';
const PROJECT_ID = 'c3c3c3c3-0000-4000-8000-000000000003';

function operationPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: OPERATION_ID, project_id: PROJECT_ID, project_slug: 'cmdb', project_name: 'CMDB',
    scope: 'workflow_step', run_id: 'd4d4d4d4-0000-4000-8000-000000000004', step_key: 'code',
    job_id: null, task_id: null, workspace_id: null, work_item_link_id: null,
    finding: {
      local: { kind: 'code', attempt: 1 },
      external: null,
      readonly_tools: ['hulane_status'],
      history: [{
        at: '2026-12-08T00:00:00.000Z', actor: 'recovery-reconcile',
        action: 'finding_opened', detail: { scope: 'workflow_step', classification: 'needs_attention' },
      }],
    },
    classification: 'needs_attention', status: 'open', resolution: null,
    revision: 1, actor: 'recovery-reconcile',
    created_at: '2026-12-08T00:00:00.000Z', updated_at: '2026-12-08T00:00:00.000Z',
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

test('the list decodes only well-formed operations: unknown status, unknown action or a duplicate id refuse to render', () => {
  const good = decodeRecoveryOperationList({ operations: [operationPayload()] });
  assert.equal(good.length, 1);
  assert.equal(good[0]!.finding.readonly_tools[0], 'hulane_status');
  assert.equal(good[0]!.finding.history[0]!.action, 'finding_opened');
  assert.deepEqual(RECOVERY_STATUS_FILTERS, ['open', 'resolved', 'dismissed']);
  assert.deepEqual(RECOVERY_RESOLUTIONS, ['retried', 'skipped', 'confirmed_external', 'repaired_local']);

  const refusals: Array<[string, Record<string, unknown>]> = [
    ['unknown status', operationPayload({ status: 'forgotten' })],
    ['unknown scope', operationPayload({ scope: 'pipeline' })],
    ['unknown classification', operationPayload({ classification: 'guessed' })],
    ['unknown resolution', operationPayload({ status: 'resolved', resolution: 'deleted' })],
    ['non-uuid id', operationPayload({ id: 'not-a-uuid' })],
    ['history action unknown', operationPayload({
      finding: {
        local: {}, external: null, readonly_tools: [],
        history: [{ at: 'x', actor: 'a', action: 'teleported', detail: {} }],
      },
    })],
    ['finding missing', operationPayload({ finding: undefined })],
    ['readonly tools not strings', operationPayload({
      finding: { local: {}, external: null, readonly_tools: [1], history: [] },
    })],
  ];
  for (const [name, payload] of refusals) {
    assert.throws(() => decodeRecoveryOperationList({ operations: [payload] }), Error, name);
  }
  assert.throws(() => decodeRecoveryOperationList({
    operations: [operationPayload(), operationPayload()],
  }), ApiError, 'a duplicate id is a protocol breach, not a page');
  assert.throws(() => decodeRecoveryOperationList({}), ApiError);
});

test('the detail decodes and a disposition carries the revision the page saw; a 409 names the conflict', async () => {
  const detail = decodeRecoveryOperationDetail({
    operation: operationPayload({
      status: 'resolved', resolution: 'skipped', revision: 2,
      finding: {
        local: {}, external: null, readonly_tools: [],
        history: [
          { at: '2026-12-08T00:00:00.000Z', actor: 'recovery-reconcile', action: 'finding_opened', detail: {} },
          { at: '2026-12-08T01:00:00.000Z', actor: 'alice', action: 'resolved', detail: { resolution: 'skipped' } },
        ],
      },
    }),
    history: [
      { at: '2026-12-08T00:00:00.000Z', actor: 'recovery-reconcile', action: 'finding_opened', detail: {} },
      { at: '2026-12-08T01:00:00.000Z', actor: 'alice', action: 'resolved', detail: { resolution: 'skipped' } },
    ],
  });
  assert.equal(detail.operation.revision, 2);
  assert.equal(detail.history.at(-1)!.actor, 'alice');

  const stub = stubFetch(() => ({
    status: 409,
    body: { error: '发现已处置为 resolved/skipped，不能改为 retried', reason: 'recovery_conflict' },
  }));
  try {
    await assert.rejects(
      resolveRecoveryOperation(OPERATION_ID, { resolution: 'retried', expectedRevision: 1 }),
      (error: unknown) => error instanceof ApiError && error.status === 409 &&
        error.message.includes('不能改为'),
    );
    // The ask carried the actor `web` and the revision the page saw.
    assert.deepEqual(stub.bodies[0], { resolution: 'retried', expectedRevision: 1, actor: 'web' });
  } finally { stub.restore(); }
});

test('the list call and both disposition calls hit the recovery routes and decode the answers', async () => {
  const stub = stubFetch(() => ({
    status: 200,
    body: {
      operations: [operationPayload()],
      // The dispatch answers differ per route; the decoder only reads what each decoder reads.
    },
  }));
  // The stub answers the same body to everything; each call below asserts its own route + decode.
  stub.restore();

  const listStub = stubFetch(() => ({ status: 200, body: { operations: [operationPayload()] } }));
  try {
    const operations = await listRecoveryOperations({ status: 'open' });
    assert.equal(operations.length, 1);
    assert.deepEqual(listStub.asked[0], 'GET /api/recovery/operations?status=open');
  } finally { listStub.restore(); }

  const resolveStub = stubFetch(() => ({
    status: 200,
    body: { operation: operationPayload({ status: 'resolved', resolution: 'skipped', revision: 2 }), replayed: false, applied: ['step_skipped'] },
  }));
  try {
    const answer = await resolveRecoveryOperation(OPERATION_ID, { resolution: 'skipped', expectedRevision: 1 });
    assert.equal(answer.replayed, false);
    assert.deepEqual(answer.applied, ['step_skipped']);
    assert.deepEqual(resolveStub.asked[0], `POST /api/recovery/operations/${OPERATION_ID}/resolve`);
    assert.deepEqual(resolveStub.bodies[0], { resolution: 'skipped', expectedRevision: 1, actor: 'web' });
  } finally { resolveStub.restore(); }

  const dismissStub = stubFetch(() => ({
    status: 200,
    body: { operation: operationPayload({ status: 'dismissed', revision: 2 }), replayed: false },
  }));
  try {
    const answer = await dismissRecoveryOperation(OPERATION_ID, { expectedRevision: 1 });
    assert.equal(answer.replayed, false);
    assert.deepEqual(dismissStub.asked[0], `POST /api/recovery/operations/${OPERATION_ID}/dismiss`);
    assert.deepEqual(dismissStub.bodies[0], { expectedRevision: 1, actor: 'web' });
  } finally { dismissStub.restore(); }

  const detailStub = stubFetch(() => ({
    status: 200,
    body: {
      operation: operationPayload(),
      history: [{ at: '2026-12-08T00:00:00.000Z', actor: 'recovery-reconcile', action: 'finding_opened', detail: {} }],
    },
  }));
  try {
    const detail = await getRecoveryOperation(OPERATION_ID);
    assert.equal(detail.history.length, 1);
    assert.equal(detailStub.asked[0], `GET /api/recovery/operations/${OPERATION_ID}`);
  } finally { detailStub.restore(); }

  await assert.rejects(getRecoveryOperation('short'), ApiError);
  await assert.rejects(resolveRecoveryOperation('short', { resolution: 'skipped', expectedRevision: 1 }), ApiError);
});

test('the resume exit carries the parked status the page saw and decodes the run answer; a wrong shape refuses', async () => {
  const RUN_ID = 'e5e5e5e5-0000-4000-8000-000000000005';
  const stub = stubFetch(() => ({
    status: 200,
    body: { run_id: RUN_ID, status: 'running', applied: ['advance_enqueued'] },
  }));
  try {
    const answer = await resumeRecoveredRun(RUN_ID, { expectedStatus: 'needs_attention' });
    assert.equal(answer.runId, RUN_ID);
    assert.equal(answer.status, 'running');
    assert.deepEqual(answer.applied, ['advance_enqueued']);
    assert.deepEqual(stub.asked[0], `POST /api/recovery/runs/${RUN_ID}/resume`);
    assert.deepEqual(stub.bodies[0], { expectedStatus: 'needs_attention', actor: 'web' });
  } finally { stub.restore(); }

  const settled = stubFetch(() => ({
    status: 200,
    body: { run_id: RUN_ID, status: 'succeeded', applied: [] },
  }));
  try {
    const answer = await resumeRecoveredRun(RUN_ID, { expectedStatus: 'needs_attention' });
    assert.equal(answer.status, 'succeeded');
    assert.deepEqual(answer.applied, []);
  } finally { settled.restore(); }

  // The answer's shape is the API's contract: a missing status or a non-string applied list refuses.
  const badShape = stubFetch(() => ({ status: 200, body: { run_id: RUN_ID, applied: 'all' } }));
  try {
    await assert.rejects(resumeRecoveredRun(RUN_ID, { expectedStatus: 'needs_attention' }), Error);
  } finally { badShape.restore(); }
  // A non-UUID run id refuses before any network ask.
  await assert.rejects(resumeRecoveredRun('short', { expectedStatus: 'needs_attention' }), ApiError);
  // A stale page (the run moved on) gets the API's 409 and the message to refresh by.
  const conflict = stubFetch(() => ({
    status: 409, body: { error: '运行状态与所见不符，请刷新后重试', reason: 'recovery_conflict' },
  }));
  try {
    await assert.rejects(
      resumeRecoveredRun(RUN_ID, { expectedStatus: 'needs_attention' }),
      (error: unknown) => error instanceof ApiError && error.status === 409,
    );
  } finally { conflict.restore(); }
});
