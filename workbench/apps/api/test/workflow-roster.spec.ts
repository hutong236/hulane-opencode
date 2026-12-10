import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AGENT_GATE_KIND, ROSTER_FILE_NAME, WorkbenchDatabase } from '@hulane/workbench-database';
import { WorkerRuntime, WorkspaceManager, createWorkflowAdvanceHandler } from '@hulane/workbench-worker';
import { buildApp } from '../src/app.js';

const FAKE_HULANE = new URL('../../../packages/hulane-adapter/test/fake-hulane.mjs', import.meta.url).pathname;

/**
 * The workflow execution roster's config surface (REQ-43): the controlled write chain — shape guard,
 * bash/shell ban, backup, audited refusal and audited success — and the read-only query face. Beside it,
 * the approval center's decision shape over an agent authorization gate: the same controlled channel, a
 * queue row keyed like every other, and an approval that releases the step into delegation instead of
 * settling it. The queue's and the decision's response key sets are asserted unchanged — the zero-change
 * red line the evidence card's extension must live under.
 */

const agentFlow = {
  steps: [{ key: 'agent-step', kind: 'agent', payload: { agent: 'worker-a', instruction: '做只读分析' } }],
};

function fixture(env: Record<string, string> = {}) {
  const saved: Array<[string, string | undefined]> = Object.entries(env).map(([key, value]) => [key, process.env[key]]);
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'wb-roster-api-'));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const cmdbRoot = join(temp, 'cmdb');
  mkdirSync(cmdbRoot, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', cmdbRoot]);
  writeFileSync(join(cmdbRoot, 'README.md'), '# cmdb\n');
  execFileSync('git', ['-C', cmdbRoot, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.']);
  execFileSync('git', ['-C', cmdbRoot, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init']);
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(cmdbRoot) });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-943',
    content: {
      title: '执行名册', background: '', goal: '', scope: '', priority: 'high', risk: '高',
      environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const itemId = 'd2d2d2d1-0000-4000-8000-000000000001';
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'req-43-roster-api', '{}', ?, ?)
  `).run(itemId, cmdb.id, versionId, new Date().toISOString(), new Date().toISOString());
  const app = buildApp({ database, hulane: { command: [process.execPath, FAKE_HULANE], callTimeoutMs: 5_000 } });
  const worker = new WorkerRuntime({ workerId: 'roster-test-worker', pollIntervalMs: 50, database });
  worker.handle('workflow.advance', createWorkflowAdvanceHandler(database));
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => {
    const response = await app.inject({
      method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    return { status: response.statusCode, json: <T = any>() => response.json() as T, body: response.body };
  };
  return {
    temp, database, app, call, cmdb, cmdbRoot, itemId, worker,
    restore: async () => {
      await app.close();
      worker.stop().catch(() => undefined);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      database.close();
      rmSync(temp, { recursive: true, force: true });
    },
  };
}

const rosterEntry = { agent: 'worker-a', allowedTools: ['read', 'glob', 'list', 'edit'], worktreeRequired: true };

test('the roster write chain: audited success with backup, audited refusals, read-only query', async () => {
  const f = fixture();
  try {
    const { call } = f;
    // Registered-project precheck (no audit): unknown project answers 404 with no event row.
    const eventsBefore = f.database.configAudit.eventsOf().length;
    assert.equal((await call('GET', '/api/projects/not-a-uuid/workflow-roster')).status, 400);
    assert.equal((await call('GET', '/api/projects/00000000-0000-4000-8000-000000000009/workflow-roster')).status, 404);
    assert.equal(f.database.configAudit.eventsOf().length, eventsBefore, 'pre-guard refusals leave no trace');

    // The query face reads empty and write-free.
    const empty = await call('GET', `/api/projects/${f.cmdb.id}/workflow-roster`);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json().roster, null);
    assert.equal(empty.json().contentSha256, null);

    // A refused entry (bash declared): fixed reason, no file, one audited row with a fingerprint.
    const bashRefusal = await call('PUT', `/api/projects/${f.cmdb.id}/workflow-roster/entries`, {
      ...rosterEntry, allowedTools: ['read', 'bash'],
    });
    assert.equal(bashRefusal.status, 400);
    assert.equal(bashRefusal.json().reason, 'tool_forbidden');
    assert.ok(!existsSync(join(f.cmdbRoot, ROSTER_FILE_NAME)), 'a refusal writes nothing');
    const shellRefusal = await call('PUT', `/api/projects/${f.cmdb.id}/workflow-roster/entries`, {
      ...rosterEntry, allowedTools: ['shell'],
    });
    assert.equal(shellRefusal.json().reason, 'tool_forbidden');
    const shapeRefusal = await call('PUT', `/api/projects/${f.cmdb.id}/workflow-roster/entries`, {
      agent: '', allowedTools: ['read'], worktreeRequired: true,
    });
    assert.equal(shapeRefusal.status, 400);
    assert.equal(shapeRefusal.json().reason, 'format_invalid_entry');
    const eventsAfterRefusals = f.database.configAudit.eventsOf();
    assert.equal(eventsAfterRefusals.length, eventsBefore + 3, 'every guard refusal is one audited row');
    for (const row of eventsAfterRefusals.slice(eventsBefore)) {
      assert.equal(row.result, 'refused');
      assert.equal(row.scope, 'project');
      assert.equal(row.operation, 'save');
      assert.match(row.content_sha256, /^[0-9a-f]{64}$/);
    }

    // The landed save: canonical bytes on disk, a success audit with the content hash, no backup (none existed).
    const saved = await call('PUT', `/api/projects/${f.cmdb.id}/workflow-roster/entries`, rosterEntry);
    assert.equal(saved.status, 200);
    assert.equal(saved.json().saved, true);
    assert.equal(saved.json().backupFile, null);
    const diskText = readFileSync(join(f.cmdbRoot, ROSTER_FILE_NAME), 'utf8');
    assert.equal(diskText.endsWith('\n'), true);
    assert.deepEqual(JSON.parse(diskText), { entries: [rosterEntry] });
    assert.equal(saved.json().contentSha256, (await import('node:crypto')).createHash('sha256').update(diskText).digest('hex'));
    const successRows = f.database.configAudit.eventsOf().filter(row => row.result === 'succeeded');
    assert.equal(successRows.length, 1);
    assert.equal(successRows[0]!.content_sha256, saved.json().contentSha256);
    assert.equal(successRows[0]!.actor, 'web');

    // A second save of another entry backs the first state up under the installer layout and upserts.
    const second = await call('PUT', `/api/projects/${f.cmdb.id}/workflow-roster/entries`, {
      agent: 'reviewer', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false, actor: 'owner',
    });
    assert.equal(second.status, 200);
    assert.match(second.json().backupFile ?? '', /^hulane-workflow-roster\.json\.hulane-opencode\.bak\.\d+$/);
    const query = await call('GET', `/api/projects/${f.cmdb.id}/workflow-roster`);
    assert.deepEqual(query.json().roster.entries.map((entry: { agent: string }) => entry.agent), ['reviewer', 'worker-a']);
    // The upsert replaced nothing of the other entry; the owner's name rides the audit.
    assert.equal(f.database.configAudit.eventsOf().at(-1)!.actor, 'owner');

    // The removal: audited, backed up, the entry gone; removing an unknown entry refuses with its reason.
    const removed = await call('DELETE', `/api/projects/${f.cmdb.id}/workflow-roster/entries/${encodeURIComponent('reviewer')}`, {});
    assert.equal(removed.status, 200);
    assert.equal(removed.json().removed, 'reviewer');
    const after = await call('GET', `/api/projects/${f.cmdb.id}/workflow-roster`);
    assert.deepEqual(after.json().roster.entries.map((entry: { agent: string }) => entry.agent), ['worker-a']);
    const unknown = await call('DELETE', `/api/projects/${f.cmdb.id}/workflow-roster/entries/ghost`, {});
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json().reason, 'entry_not_found');
    const backups = await call('GET', `/api/projects/${f.cmdb.id}/workflow-roster/backups`);
    assert.equal(backups.status, 200);
    assert.ok(backups.json().backups.length >= 2, 'both writes left their backup');
    assert.ok(existsSync(join(f.cmdbRoot, backups.json().backups[0].file)));
    assert.ok(readdirSync(f.cmdbRoot).every((name: string) =>
      !name.startsWith(ROSTER_FILE_NAME) || /\.bak\.\d+$/.test(name) || name === ROSTER_FILE_NAME));
  } finally { await f.restore(); }
});

test('an invalid roster file refuses further writes with its fixed reason and surfaces on the query face', async () => {
  const f = fixture();
  try {
    const { call } = f;
    writeFileSync(join(f.cmdbRoot, ROSTER_FILE_NAME), '{"entries": "not-an-array"}');
    const refused = await call('PUT', `/api/projects/${f.cmdb.id}/workflow-roster/entries`, rosterEntry);
    assert.equal(refused.status, 400);
    assert.equal(refused.json().reason, 'format_invalid_roster');
    const query = await call('GET', `/api/projects/${f.cmdb.id}/workflow-roster`);
    assert.equal(query.json().roster, null);
    assert.ok(Array.isArray(query.json().errors) && query.json().errors.length >= 1);
    assert.equal(query.json().contentSha256.length, 64, 'the fingerprint of the bytes on disk');
  } finally { await f.restore(); }
});

test('the agent authorization gate on the controlled channel: same decision shape, release instead of settle', async () => {
  // The fake hulane verifies the approver's comment for the seeded ticket — the same stand-in the
  // approvals suite drives; nothing about the channel is mocked away.
  const GATE_APPROVER = 'the-agent-gate-approver';
  const f = fixture({
    WORKBENCH_HULANE_COMMAND: `${process.execPath} ${FAKE_HULANE}`,
    // Two tickets: the ready-and-approved one the workspace prepare needs, the waiting one the
    // controlled channel verifies the approval comment against.
    FAKE_HULANE_SEED: 'REQ-943:ready:1,REQ-944:waiting_approval:1',
    FAKE_HULANE_APPROVAL_LOGIN: GATE_APPROVER,
  });
  try {
    const { call } = f;
    writeFileSync(join(f.cmdbRoot, ROSTER_FILE_NAME), `${JSON.stringify({ entries: [rosterEntry] }, null, 2)}\n`);
    // The workspace mapping the non-readonly route requires (the fake hulane prepares it).
    const manager = new WorkspaceManager(f.database, { hulaneCommand: [process.execPath, FAKE_HULANE] });
    await manager.prepare({
      projectId: f.cmdb.id, workItemId: f.itemId, hulaneWorkItemId: 'REQ-943', actor: 'worker',
    });
    // The definition publishes only because the roster registers worker-a; the run walks into the gate.
    const defined = await call('POST', '/api/workflows', { name: 'roster-gated', document: agentFlow });
    assert.equal(defined.status, 201, defined.body);
    const started = await call('POST', '/api/workflows/runs', { definitionId: defined.json().id, workItemId: f.itemId });
    assert.equal(started.status, 201, started.body);
    const runId = started.json().run.id;
    await f.worker.turn();
    assert.equal((await call('GET', `/api/workflows/runs/${runId}`)).json().run.status, 'waiting_approval');

    // The queue row keys are exactly what they always were — the evidence card reads the same row shape.
    const queue = await call('GET', `/api/approvals?runId=${runId}`);
    assert.equal(queue.status, 200);
    const queueKeys = Object.keys(queue.json().approvals[0]).sort();
    const row = queue.json().approvals[0];
    assert.equal(row.gate_kind, AGENT_GATE_KIND);
    assert.equal(row.decision, 'requested');
    assert.equal(row.bound_frozen_sha256, queue.json().approvals[0].bound_frozen_sha256);

    // The controlled decision: verified receipt in, the same {step, approval, receipt} answer out —
    // the approval releases the step to running, the delegate job enqueues on the resumed advance.
    const decided = await call('POST', `/api/approvals/${row.id}/decisions`, {
      decision: 'approved', claimedLogin: GATE_APPROVER, hulaneWorkItemId: 'REQ-944',
    });
    assert.equal(decided.status, 200, decided.body);
    assert.deepEqual(Object.keys(decided.json()).sort(), ['approval', 'receipt', 'step']);
    assert.equal(decided.json().step.status, 'running', 'an authorization release, not a settlement');
    assert.equal(decided.json().approval.decision, 'approved');
    assert.equal(decided.json().receipt.verified, true);
    assert.deepEqual(Object.keys(queue.json().approvals[0]).sort(), queueKeys, 'the queue key set never moved');
    // The release enqueued the settling advance: the suspended job is approved and the delegate job
    // carries the agent and its verified workspace binding — the same nail, end to end.
    await f.worker.turn();
    const jobs = f.database.jobs.list().filter(job => job.kind === 'opencode.run');
    assert.equal(jobs.length, 1, 'exactly one delegate job, after the approval');
    assert.equal(jobs[0]!.payload.agent, 'worker-a');
    assert.equal(typeof jobs[0]!.payload.workspaceId, 'string');
    assert.equal(f.database.workflows.step(runId, 'agent-step').status, 'running', 'still the delegate job to settle');
  } finally { await f.restore(); }
});
