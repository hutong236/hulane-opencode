import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase, type GateVerificationReceipt } from '@hulane/workbench-database';
import { WorkerRuntime, createWorkflowAdvanceHandler } from '@hulane/workbench-worker';
import { buildApp } from '../src/app.js';

const FAKE = [process.execPath, new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url).pathname];

/**
 * The approval center's API on the controlled channel (REQ-7): the queue's two sources over the fake
 * hulane-control server, and the decision submit's verified path and every refusal a person can hit.
 */
function fixture(env: Record<string, string> = {}, callTimeoutMs = 5_000) {
  const saved: Array<[string, string | undefined]> = Object.entries(env).map(([key, value]) => [key, process.env[key]]);
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'wb-approvals-api-'));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const cmdbRoot = join(temp, 'cmdb');
  mkdirSync(cmdbRoot, { recursive: true });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(cmdbRoot) });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-701',
    content: {
      title: '审批中心', background: '', goal: '', scope: '', priority: 'high', risk: '高',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const itemId = 'c1c1c1c1-0000-4000-8000-000000000001';
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'wb-015-api-1', '{}', ?, ?)
  `).run(itemId, cmdb.id, versionId, new Date().toISOString(), new Date().toISOString());
  const app = buildApp({ database, hulane: { command: FAKE, callTimeoutMs } });
  const worker = new WorkerRuntime({ workerId: 'approvals-test-worker', pollIntervalMs: 50, database });
  worker.handle('workflow.advance', createWorkflowAdvanceHandler(database));
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const response = await app.inject({
      method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    return { status: response.statusCode, json: <T = any>() => response.json() as T };
  };
  /** A gated run paused at its gate, with its requested approval row. */
  const gatedRun = async (): Promise<{ runId: string; approvalId: string }> => {
    const defined = await call('POST', '/api/workflows', {
      name: `gated-${Math.random().toString(36).slice(2, 8)}`, document: {
        steps: [{ key: 'gate', kind: 'gate', payload: { gate_kind: 'approval' } }],
      },
    });
    assert.equal(defined.status, 201);
    const started = await call('POST', '/api/workflows/runs', { definitionId: defined.json().id, workItemId: itemId });
    assert.equal(started.status, 201, started.json().error ?? '');
    await worker.turn();
    assert.equal((await call('GET', `/api/workflows/runs/${started.json().run.id}`)).json().run.status,
      'waiting_approval');
    const approvals = (await call('GET',
      `/api/approvals?runId=${started.json().run.id}&decision=requested`)).json().approvals as Array<{ id: string }>;
    assert.equal(approvals.length, 1);
    return { runId: started.json().run.id, approvalId: approvals[0].id };
  };
  return {
    app, database, cmdb, itemId, worker, call, gatedRun,
    dispose: async () => {
      await worker.stop();
      await app.close();
      database.close();
      rmSync(temp, { recursive: true, force: true });
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

const receipt = (): GateVerificationReceipt => ({
  verified: true, event: 'approve_requirement', actor: 'hutong236', issue_number: 94,
  proof: 'HULANE_APPROVAL approve_requirement REQ-701 revision=1', source: 'hulane_mcp',
  summary: '核验通道回执（测试）',
});

test('the queue serves both sources: local rows with filters and paging, hulane waiting_* tickets read-only', async (t) => {
  const f = fixture({ FAKE_HULANE_SEED: 'REQ-901:waiting_approval:3' });
  try {
    await f.gatedRun();
    const queue = await f.call('GET', '/api/approvals');
    assert.equal(queue.status, 200);
    // The local source: one requested gate approval, newest first, with its totals.
    assert.equal(queue.json().total, 1);
    assert.equal(queue.json().approvals.length, 1);
    assert.equal(queue.json().approvals[0].decision, 'requested');
    // The hulane source: the fake store's waiting_approval ticket, projected read-only with its proof.
    const tickets = queue.json().tickets as Array<Record<string, unknown>>;
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0].item_id, 'REQ-901');
    assert.equal(tickets[0].status, 'waiting_approval');
    assert.equal(tickets[0].issue_number, 55);
    assert.equal(tickets[0].proof, 'HULANE_APPROVAL approve_requirement REQ-901 revision=3');
    assert.equal(queue.json().sources[0].reachable, true);
    // Filters and paging narrow the local source.
    const filtered = await f.call('GET', '/api/approvals?decision=requested&projectId=' + f.cmdb.id);
    assert.equal(filtered.json().approvals.length, 1);
    const empty = await f.call('GET', '/api/approvals?decision=approved');
    assert.equal(empty.json().approvals.length, 0);
    const paged = await f.call('GET', '/api/approvals?page=1&pageSize=1');
    assert.equal(paged.json().pageSize, 1);
    assert.equal(paged.json().page, 1);
    const badPage = await f.call('GET', '/api/approvals?page=0');
    assert.equal(badPage.status, 400);
  } finally { await f.dispose(); }
});

test('an unreachable hulane source is named unavailable, not an empty queue; a run-scoped read skips the walk', async (t) => {
  const f = fixture({ FAKE_HULANE_HANG_TOOL: 'hulane_status' }, 1_000);
  try {
    await f.gatedRun();
    const queue = await f.call('GET', '/api/approvals');
    assert.equal(queue.status, 200);
    // The local source is intact; the ticket source is explicitly unreachable, with the reason.
    assert.equal(queue.json().approvals.length, 1);
    assert.deepEqual(queue.json().tickets, []);
    assert.equal(queue.json().sources[0].reachable, false);
    assert.match(String(queue.json().sources[0].error), /did not answer within|hulane/);
  } finally { await f.dispose(); }
});

test('the verified approve path lands the receipt and resumes the run; a bare actor is refused before any channel call', async (t) => {
  const f = fixture({ FAKE_HULANE_SEED: 'REQ-701:waiting_approval:1' });
  try {
    const { runId, approvalId } = await f.gatedRun();
    // The bare actor body the old route accepted is gone: claimedLogin is required.
    const bare = await f.call('POST', `/api/workflows/runs/${runId}/gate/gate`,
      { decision: 'approved', actor: '本机操作者' });
    assert.equal(bare.status, 400);
    // The controlled submit: the fake verifies (unset approval mode accepts the login's comment) and the
    // receipt lands; the run resumes and the suspended advance is back in the queue.
    const decided = await f.call('POST', `/api/approvals/${approvalId}/decisions`,
      { decision: 'approved', claimedLogin: 'hutong236', hulaneWorkItemId: 'REQ-701' });
    assert.equal(decided.status, 200, decided.json().error ?? '');
    assert.equal(decided.json().step.status, 'succeeded');
    assert.equal(decided.json().receipt.verified, true);
    assert.equal(decided.json().receipt.actor, 'hutong236');
    assert.match(String(decided.json().receipt.proof), /^HULANE_APPROVAL approve_requirement REQ-701 revision=1$/);
    const resumed = await f.call('GET', `/api/workflows/runs/${runId}`);
    assert.equal(resumed.json().run.status, 'running');
    const approval = await f.call('GET', `/api/approvals?runId=${runId}`);
    const row = (approval.json().approvals as Array<Record<string, unknown>>)[0];
    assert.equal(row.decision, 'approved');
    assert.equal(row.verified_by, 'hutong236');
    assert.equal(row.external_work_item_id, 'REQ-701');
    assert.ok(Number(row.evidence_event_seq) >= 1);
    // The suspended advance moved back to pending: the walk continues without a page.
    const advance = f.database.jobs.list().find(job => job.kind === 'workflow.advance' &&
      job.workflow_run_id === runId);
    assert.ok(advance !== undefined);
    assert.equal(advance.state, 'pending');
  } finally { await f.dispose(); }
});

test('a rejected verification (no comment, no permission, drift, unreachable channel) is a 502 and the approval stays requested', async (t) => {
  for (const [name, env] of Object.entries({
    'no comment': { FAKE_HULANE_SEED: 'REQ-701:waiting_approval:1', FAKE_HULANE_VERIFY_MODE: 'no_comment' },
    'no permission': { FAKE_HULANE_SEED: 'REQ-701:waiting_approval:1', FAKE_HULANE_VERIFY_MODE: 'no_permission' },
    'revision drift': { FAKE_HULANE_SEED: 'REQ-701:waiting_approval:1', FAKE_HULANE_VERIFY_MODE: 'revision_drift' },
  } as Record<string, Record<string, string>>)) {
    const f = fixture(env);
    try {
      const { runId, approvalId } = await f.gatedRun();
      const refused = await f.call('POST', `/api/approvals/${approvalId}/decisions`,
        { decision: 'approved', claimedLogin: 'hutong236', hulaneWorkItemId: 'REQ-701' });
      assert.equal(refused.status, 502, `${name}: ${JSON.stringify(refused.json())}`);
      assert.equal(refused.json().reason, 'hulane');
      // Nothing moved: the approval is still requested, the gate still waits, the run still waits.
      const after = await f.call('GET', `/api/approvals?runId=${runId}&decision=requested`);
      assert.equal(after.json().approvals.length, 1, name);
      assert.equal(f.database.workflows.step(runId, 'gate').status, 'waiting_approval', name);
      assert.equal(f.database.workflows.findRun(runId)!.status, 'waiting_approval', name);
    } finally { await f.dispose(); }
  }
  // The channel itself is down: a hanging status read answers the readable timeout, nothing lands.
  const f = fixture({ FAKE_HULANE_SEED: 'REQ-701:waiting_approval:1', FAKE_HULANE_HANG_TOOL: 'hulane_status' }, 1_000);
  try {
    const { runId, approvalId } = await f.gatedRun();
    const timeout = await f.call('POST', `/api/approvals/${approvalId}/decisions`,
      { decision: 'approved', claimedLogin: 'hutong236', hulaneWorkItemId: 'REQ-701' });
    assert.equal(timeout.status, 502);
    assert.match(String(timeout.json().error), /did not answer within|hulane/);
    assert.equal((await f.call('GET', `/api/approvals?runId=${runId}&decision=requested`)).json().approvals.length, 1);
  } finally { await f.dispose(); }
});

test('a reject needs the channel and the item live, records the honest receipt, and stops the run and the advance', async (t) => {
  const f = fixture({ FAKE_HULANE_SEED: 'REQ-701:waiting_approval:1' });
  try {
    const { runId, approvalId } = await f.gatedRun();
    const rejected = await f.call('POST', `/api/approvals/${approvalId}/decisions`,
      { decision: 'rejected', claimedLogin: 'hutong236', hulaneWorkItemId: 'REQ-701' });
    assert.equal(rejected.status, 200, rejected.json().error ?? '');
    assert.equal(rejected.json().receipt.event, 'reject');
    assert.equal(rejected.json().receipt.proof, null);
    assert.match(String(rejected.json().receipt.summary), /无人工验证拒绝事件/);
    assert.equal(f.database.workflows.step(runId, 'gate').status, 'failed');
    assert.equal(f.database.workflows.findRun(runId)!.status, 'failed');
    // The suspended advance was asked to stop: the run has ended failed.
    const advance = f.database.jobs.list().find(job => job.kind === 'workflow.advance' &&
      job.workflow_run_id === runId);
    assert.equal(advance?.state, 'cancelled');
  } finally { await f.dispose(); }
});

test('a decision without a bound hulane item and without a claim is refused with a readable 400', async (t) => {
  const f = fixture();
  try {
    const { runId, approvalId } = await f.gatedRun();
    const missing = await f.call('POST', `/api/approvals/${approvalId}/decisions`,
      { decision: 'approved', claimedLogin: 'hutong236' });
    assert.equal(missing.status, 400);
    assert.match(String(missing.json().error), /未绑定 hulane 工单/);
    // A bogus login and an unknown approval are refused too.
    const login = await f.call('POST', `/api/approvals/${approvalId}/decisions`,
      { decision: 'approved', claimedLogin: '不合法登录名!', hulaneWorkItemId: 'REQ-701' });
    assert.equal(login.status, 400);
    const unknown = await f.call('POST', '/api/approvals/00000000-0000-4000-8000-000000000000/decisions',
      { decision: 'approved', claimedLogin: 'hutong236', hulaneWorkItemId: 'REQ-701' });
    assert.equal(unknown.status, 404, 'a well-formed but unknown approval is a 404');
    const malformed = await f.call('POST', '/api/approvals/not-a-uuid/decisions',
      { decision: 'approved', claimedLogin: 'hutong236', hulaneWorkItemId: 'REQ-701' });
    assert.equal(malformed.status, 400, 'a malformed id is a 400 before any lookup');
    void runId;
  } finally { await f.dispose(); }
});

test('the queue endpoint tolerates a non-uuid runId filter by ignoring it', async (t) => {
  const f = fixture();
  try {
    await f.gatedRun();
    const response = await f.call('GET', '/api/approvals?runId=not-a-uuid');
    assert.equal(response.status, 200);
    assert.equal(response.json().approvals.length, 1, 'a malformed filter reads as no filter');
  } finally { await f.dispose(); }
});
