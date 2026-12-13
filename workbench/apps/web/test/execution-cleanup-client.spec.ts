import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApiError, deleteApproval, deleteImpactAnalysis, deleteJob, deleteOpencodeSession,
  deletePublishedDefinition, deleteRecoveryOperation, deleteRequirement, deleteSchedulerTask,
  deleteTestRun, deleteWorkflowRun, deleteWorkItem, deleteWorkspace, purgeApprovals,
  purgeConfigAuditEvents, purgeExecutionEvents, purgeJobs, purgeRecoveryOperations, purgeSchedulerTasks,
  purgeTestRuns, purgeWorkflowRuns, purgeWorkspaces,
} from '../src/api/client.ts';

/**
 * The REQ-47 cleanup channels as the web client calls them (REQ-48): one-row deletes answer 204 and settle,
 * batch purges answer 200 `{ deleted: n }` and answer the count, every ask names its actor `web`, a malformed
 * id or an empty `before` never leaves the page, and a 409 refusal's reason is said in the page's words — an
 * unknown reason falls back to the API's own message, a 404 says the row is gone.
 */

const JOB_ID = 'a1a1a1a1-0000-4000-8000-000000000001';
const RUN_ID = 'b2b2b2b2-0000-4000-8000-000000000002';
const APPROVAL_ID = 'c3c3c3c3-0000-4000-8000-000000000003';
const TEST_RUN_ID = 'd4d4d4d4-0000-4000-8000-000000000004';
const TASK_ID = 'e5e5e5e5-0000-4000-8000-000000000005';
const OPERATION_ID = 'f6f6f6f6-0000-4000-8000-000000000006';
const WORKSPACE_ID = 'a7a7a7a7-0000-4000-8000-000000000007';
const REQUIREMENT_ID = 'b8b8b8b8-0000-4000-8000-000000000008';
const WORK_ITEM_ID = 'c9c9c9c9-0000-4000-8000-000000000009';
const ANALYSIS_ID = 'd0d0d0d0-0000-4000-8000-00000000000a';
const PROJECT_ID = 'e1e1e1e1-0000-4000-8000-00000000000b'; // REQ-51: the project-dimension deletes
const BEFORE = '2026-12-12T00:00:00.000Z';

/** Installs a fetch stub that answers every call with the given status and body, and records the asks. */
function stubFetch(answer: () => { status: number; body?: unknown }): {
  asked: string[];
  restore(): void;
} {
  const asked: string[] = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push(`${init?.method ?? 'GET'} ${String(input)}`);
    const { status, body } = answer();
    return body === undefined
      ? new Response(undefined, { status })
      : new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { asked, restore: () => { globalThis.fetch = oldFetch; } };
}

async function refuses(run: () => unknown, note: string): Promise<ApiError> {
  try { await run(); }
  catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  assert.fail(`expected a refusal: ${note}`);
}

test('a one-row delete sends the web actor and settles on 204', async () => {
  const stub = stubFetch(() => ({ status: 204 }));
  try {
    await deleteJob(JOB_ID);
    assert.deepEqual(stub.asked, [`DELETE /api/jobs/${JOB_ID}?actor=web`]);
    await deleteWorkflowRun(RUN_ID);
    await deleteApproval(APPROVAL_ID);
    await deleteTestRun(TEST_RUN_ID);
    await deleteSchedulerTask(TASK_ID);
    await deleteRecoveryOperation(OPERATION_ID);
    await deleteWorkspace(WORKSPACE_ID);
    assert.equal(stub.asked.length, 7);
    assert.deepEqual(stub.asked.slice(1), [
      `DELETE /api/workflows/runs/${RUN_ID}?actor=web`,
      `DELETE /api/approvals/${APPROVAL_ID}?actor=web`,
      `DELETE /api/test-runs/${TEST_RUN_ID}?actor=web`,
      `DELETE /api/scheduler/tasks/${TASK_ID}?actor=web`,
      `DELETE /api/recovery/operations/${OPERATION_ID}?actor=web`,
      `DELETE /api/workspaces/${WORKSPACE_ID}?actor=web`,
    ]);
  } finally { stub.restore(); }
});

test('a malformed id never leaves the page', async () => {
  let asked = 0;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async () => { asked += 1; return new Response(undefined, { status: 204 }); }) as typeof fetch;
  try {
    await refuses(() => deleteJob('../escape'), 'path traversal id');
    await refuses(() => deleteWorkflowRun(''), 'empty id');
    await refuses(() => deleteApproval('not-a-uuid'), 'non-UUID id');
    await refuses(() => deleteTestRun(JOB_ID.slice(1)), 'truncated id');
    await refuses(() => deleteSchedulerTask('zz'), 'garbage id');
    await refuses(() => deleteRecoveryOperation('123'), 'numeric id');
    await refuses(() => deleteWorkspace('...'), 'dot id');
    assert.equal(asked, 0, 'no request was made for a malformed id');
  } finally { globalThis.fetch = oldFetch; }
});

test('a 409 refusal names its reason in the page\'s words and keeps the reason', async () => {
  const cases: Array<[() => Promise<unknown>, string, string]> = [
    [() => deleteJob(JOB_ID), 'job_state', '仅终态作业'],
    [() => deleteWorkflowRun(RUN_ID), 'run_state', '仅终态运行'],
    [() => deleteApproval(APPROVAL_ID), 'approval_channel', '删除不是决策'],
    [() => deleteTestRun(TEST_RUN_ID), 'test_run_state', '执行中的套件运行'],
    [() => deleteSchedulerTask(TASK_ID), 'scheduler_state', '仅终态调度任务'],
    [() => deleteWorkspace(WORKSPACE_ID), 'workspace_state', '仅已移除的工作区记录'],
  ];
  for (const [run, reason, words] of cases) {
    const stub = stubFetch(() => ({ status: 409, body: { error: 'raw api text', reason } }));
    try {
      const caught = await refuses(run, reason);
      assert.equal(caught.status, 409);
      assert.equal(caught.reason, reason);
      assert.ok(caught.message.includes(words), `'${caught.message}' should say ${words}`);
    } finally { stub.restore(); }
  }
  // The replay guard has its own words: an approved row is the audit's basis, never deleted.
  const replay = stubFetch(() => ({ status: 409, body: { error: 'raw api text', reason: 'approval_replay' } }));
  try {
    const caught = await refuses(() => deleteApproval(APPROVAL_ID), 'approval_replay');
    assert.ok(caught.message.includes('已批准的审批不能删除'));
  } finally { replay.restore(); }
});

test('an unknown reason falls back to the API\'s own message; a bare 404 says the row is gone', async () => {
  const unknown = stubFetch(() => ({ status: 409, body: { error: '原始原因文本', reason: 'future_reason' } }));
  try {
    const caught = await refuses(() => deleteJob(JOB_ID), 'unknown reason');
    assert.equal(caught.message, '原始原因文本');
    assert.equal(caught.status, 409);
  } finally { unknown.restore(); }
  const gone = stubFetch(() => ({ status: 404, body: { error: 'Job not found' } }));
  try {
    const caught = await refuses(() => deleteJob(JOB_ID), 'unknown row');
    assert.equal(caught.message, '记录不存在或已被删除');
    assert.equal(caught.status, 404);
  } finally { gone.restore(); }
});

test('a batch purge sends the state/before/actor query and answers the deleted count', async () => {
  const stub = stubFetch(() => ({ status: 200, body: { deleted: 4 } }));
  try {
    assert.equal(await purgeJobs(BEFORE), 4);
    assert.equal(await purgeWorkflowRuns(BEFORE), 4);
    assert.equal(await purgeApprovals(BEFORE), 4);
    assert.equal(await purgeExecutionEvents(BEFORE), 4);
    assert.equal(await purgeTestRuns(BEFORE), 4);
    assert.equal(await purgeSchedulerTasks(BEFORE), 4);
    assert.equal(await purgeRecoveryOperations(BEFORE), 4);
    assert.equal(await purgeWorkspaces(BEFORE), 4);
    assert.deepEqual(stub.asked, [
      `DELETE /api/jobs?state=terminal&before=${encodeURIComponent(BEFORE)}&actor=web`,
      `DELETE /api/workflows/runs?state=terminal&before=${encodeURIComponent(BEFORE)}&actor=web`,
      `DELETE /api/approvals?decision=rejected,revoked&before=${encodeURIComponent(BEFORE)}&actor=web`,
      `DELETE /api/execution-events?before=${encodeURIComponent(BEFORE)}&actor=web`,
      `DELETE /api/test-runs?before=${encodeURIComponent(BEFORE)}&actor=web`,
      `DELETE /api/scheduler/tasks?state=terminal&before=${encodeURIComponent(BEFORE)}&actor=web`,
      `DELETE /api/recovery/operations?status=resolved,dismissed&before=${encodeURIComponent(BEFORE)}&actor=web`,
      `DELETE /api/workspaces?state=removed&before=${encodeURIComponent(BEFORE)}&actor=web`,
    ]);
  } finally { stub.restore(); }
});

test('a batch purge without before never leaves the page; a broken answer is refused', async () => {
  let asked = 0;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async () => { asked += 1; return new Response('{"deleted":0}', { status: 200 }); }) as typeof fetch;
  try {
    await refuses(() => purgeJobs('  '), 'blank before');
    await refuses(() => purgeExecutionEvents(''), 'empty before');
    await refuses(() => purgeWorkspaces('   '), 'whitespace before');
    assert.equal(asked, 0, 'no request was made without a before');
  } finally { globalThis.fetch = oldFetch; }

  const broken = stubFetch(() => ({ status: 200, body: { deleted: 'many' } }));
  try {
    await refuses(() => purgeJobs(BEFORE), 'deleted not a number');
  } finally { broken.restore(); }
  const negative = stubFetch(() => ({ status: 200, body: { deleted: -1 } }));
  try {
    await refuses(() => purgeJobs(BEFORE), 'deleted negative');
  } finally { negative.restore(); }
  const shape = stubFetch(() => ({ status: 200, body: { rows: 1 } }));
  try { await refuses(() => purgeJobs(BEFORE), 'deleted missing'); }
  finally { shape.restore(); }
});

test('a batch refusal without a mapped reason shows the API\'s own error line', async () => {
  const stub = stubFetch(() => ({ status: 400, body: { error: 'before is required and must be an ISO date' } }));
  try {
    // A malformed before the client's own guard lets through (blank is refused, garbage is the API's call):
    // the API's 400 text is what the page shows.
    const caught = await refuses(() => purgeTestRuns('2026-13-99T00:00:00Z'), 'malformed before');
    assert.equal(caught.message, 'before is required and must be an ISO date');
    assert.equal(caught.status, 400);
  } finally { stub.restore(); }
});

/* --------------------- REQ-50: the requirement domain's deletes --------------------- */

test('a requirement-domain delete sends the web actor and settles on 204', async () => {
  const stub = stubFetch(() => ({ status: 204 }));
  try {
    await deleteRequirement(REQUIREMENT_ID);
    await deleteWorkItem(WORK_ITEM_ID);
    await deleteImpactAnalysis(REQUIREMENT_ID, ANALYSIS_ID);
    assert.deepEqual(stub.asked, [
      `DELETE /api/requirements/${REQUIREMENT_ID}?actor=web`,
      `DELETE /api/work-items/${WORK_ITEM_ID}?actor=web`,
      `DELETE /api/requirements/${REQUIREMENT_ID}/impact/${ANALYSIS_ID}?actor=web`,
    ]);
  } finally { stub.restore(); }
});

test('a malformed requirement-domain id never leaves the page', async () => {
  let asked = 0;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async () => { asked += 1; return new Response(undefined, { status: 204 }); }) as typeof fetch;
  try {
    await refuses(() => deleteRequirement('../escape'), 'path traversal requirement id');
    await refuses(() => deleteWorkItem(''), 'empty work item id');
    await refuses(() => deleteImpactAnalysis('not-a-uuid', ANALYSIS_ID), 'non-UUID requirement id');
    await refuses(() => deleteImpactAnalysis(REQUIREMENT_ID, 'zz'), 'garbage analysis id');
    assert.equal(asked, 0, 'no request was made for a malformed id');
  } finally { globalThis.fetch = oldFetch; }
});

test('a requirement-domain 409 refusal names its reason in the page\'s words and keeps the reason', async () => {
  const cases: Array<[() => Promise<unknown>, string, string]> = [
    [() => deleteRequirement(REQUIREMENT_ID), 'requirement_status', '仅已归档需求可删除'],
    [() => deleteRequirement(REQUIREMENT_ID), 'execution_domain', '需求仍有关联执行工作项'],
    [() => deleteImpactAnalysis(REQUIREMENT_ID, ANALYSIS_ID), 'subtask_binding', '分析被子任务绑定'],
  ];
  for (const [run, reason, words] of cases) {
    const stub = stubFetch(() => ({ status: 409, body: { error: 'raw api text', reason } }));
    try {
      const caught = await refuses(run, reason);
      assert.equal(caught.status, 409);
      assert.equal(caught.reason, reason);
      assert.ok(caught.message.includes(words), `'${caught.message}' should say ${words}`);
    } finally { stub.restore(); }
  }
});

test('a work-item 409 refusal names its reason in the page\'s words and keeps the reason', async () => {
  // The work-item guards' own reasons (workspace_active/scheduler_active/run_active, BUG-53 closes the
  // REQ-50 review note): each live pointer now has the page's words instead of the API's raw line, and
  // the `reason` rides along on the ApiError for the page's own branching.
  const cases: Array<[string, string]> = [
    ['workspace_active', '工作区尚未清理：请先在工作流中心走确认清理流程，再删除工作项'],
    ['scheduler_active', '存在活跃调度任务：请先在工作流中心删除或取消对应调度任务'],
    ['run_active', '存在非终态运行：请等待运行结束或取消后再删除工作项'],
  ];
  for (const [reason, words] of cases) {
    const stub = stubFetch(() => ({ status: 409, body: { error: 'raw api text', reason } }));
    try {
      const caught = await refuses(() => deleteWorkItem(WORK_ITEM_ID), reason);
      assert.equal(caught.status, 409);
      assert.equal(caught.reason, reason);
      assert.equal(caught.message, words, `'${caught.message}' should say the mapped words for ${reason}`);
    } finally { stub.restore(); }
  }
});

/* ------------------------- REQ-51 the audit/designer/session deletes ------------------------- */

const SESSION_ID = 'ses_req51test00000000000000000001';
const PUBLISHED_NAME = 'del-flow';

test('the REQ-51 deletes send the web actor: the purge answers the count, the row deletes settle on 204', async () => {
  const stub = stubFetch(() => ({ status: 200, body: { deleted: 3 } }));
  try {
    assert.equal(await purgeConfigAuditEvents(PROJECT_ID, BEFORE), 3);
    assert.deepEqual(stub.asked, [
      `DELETE /api/projects/${PROJECT_ID}/configuration/events?before=${encodeURIComponent(BEFORE)}&actor=web`,
    ]);
    stub.asked.length = 0;
    const gone = stubFetch(() => ({ status: 204 }));
    try {
      await deletePublishedDefinition(PUBLISHED_NAME);
      await deleteOpencodeSession(PROJECT_ID, SESSION_ID);
      assert.deepEqual(gone.asked, [
        `DELETE /api/workflows/designer/published/${PUBLISHED_NAME}?actor=web`,
        `DELETE /api/projects/${PROJECT_ID}/opencode/sessions/${SESSION_ID}?actor=web`,
      ]);
    } finally { gone.restore(); }
  } finally { stub.restore(); }
});

test('a malformed project id, workflow name, session id or empty before never leaves the page', async () => {
  let asked = 0;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async () => { asked += 1; return new Response(undefined, { status: 204 }); }) as typeof fetch;
  try {
    await refuses(() => purgeConfigAuditEvents('not-a-uuid', BEFORE), 'bad project id');
    await refuses(() => purgeConfigAuditEvents(PROJECT_ID, '  '), 'empty before');
    await refuses(() => deletePublishedDefinition('NOT-A-NAME'), 'uppercase name');
    await refuses(() => deletePublishedDefinition(''), 'empty name');
    await refuses(() => deleteOpencodeSession('zzz', SESSION_ID), 'bad project id');
    await refuses(() => deleteOpencodeSession(PROJECT_ID, 'no-prefix'), 'session without the ses_ shape');
    assert.equal(asked, 0, 'no request was made for a malformed ask');
  } finally { globalThis.fetch = oldFetch; }
});

test('the REQ-51 refusals speak the page\'s words: run_reference and server_holds_session', async () => {
  const runRefusal = stubFetch(() => ({ status: 409, body: { error: 'raw api text', reason: 'run_reference' } }));
  try {
    const caught = await refuses(() => deletePublishedDefinition(PUBLISHED_NAME), 'run_reference');
    assert.equal(caught.status, 409);
    assert.equal(caught.reason, 'run_reference');
    assert.ok(caught.message.includes('存在引用该定义的运行'), `'${caught.message}' should name the run reference`);
  } finally { runRefusal.restore(); }
  const heldRefusal = stubFetch(() => ({ status: 409, body: { error: 'raw api text', reason: 'server_holds_session' } }));
  try {
    const caught = await refuses(() => deleteOpencodeSession(PROJECT_ID, SESSION_ID), 'server_holds_session');
    assert.equal(caught.status, 409);
    assert.equal(caught.reason, 'server_holds_session');
    assert.ok(caught.message.includes('请先停止服务'), `'${caught.message}' should point at stopping the server`);
  } finally { heldRefusal.restore(); }
});
