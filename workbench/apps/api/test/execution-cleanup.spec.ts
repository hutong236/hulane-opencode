import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchDatabase, type GateVerificationReceipt } from '@hulane/workbench-database';
import { buildApp } from '../src/app.js';

/**
 * The REQ-47 execution-cleanup main matrix: every one of the eight execution-domain resources answers the
 * same seven questions — a successful delete zeroes the row and its cascades, a repeat is a 404, a
 * non-terminal/active row is a 409, the batch purges exactly the aged terminal rows (the count matches a
 * manual count), the rows after `before` and the active rows survive, and deleting resource A never touches
 * resource B. Every row is built through the public API or repository methods; the only SQL besides the
 * specs' established work-item insert is the created_at/occurred_at time travel the purge boundary needs
 * (the repositories do not expose the timestamp fields).
 */

// 远过去/远中界:aged 行拨到 OLD,before 取 MID,真实时钟的"现在"必在 MID 之后——幸存行不依赖时钟精度。
const OLD = '2026-01-01T00:00:00.000Z';
const MID = '2026-06-01T00:00:00.000Z';
const ACTOR = 'alice';

interface CleanupFixture {
  app: ReturnType<typeof buildApp>;
  database: WorkbenchDatabase;
  projectId: string;
  dataDir: string;
  call(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown): Promise<{
    status: number; json: <T = any>() => T;
  }>;
  seedItem(): string;
  age(table: string, id: string, at?: string): void;
  count(table: string, where?: string, ...params: unknown[]): number;
  newJob(state: 'pending' | 'running' | 'succeeded' | 'cancelled' | 'needs_attention'): { id: string; state: string };
  newRun(itemId: string, shape: 'plain' | 'gate'): { runId: string; steps: string[] };
  driveToGate(runId: string, steps: string[]): string;
  decide(runId: string, stepKey: string, decision: 'approved' | 'rejected'): void;
  newFinding(input: { runId?: string; status: 'open' | 'resolved' | 'dismissed' }): string;
  newTestRun(shape: 'running' | 'succeeded', withReport?: boolean): { id: string; reportDir: string | null };
  newWorkspace(shape: 'preparing' | 'removed'): { id: string; worktreePath: string };
  dispose(): Promise<void>;
}

const RECEIPT: Record<'approved' | 'rejected', GateVerificationReceipt> = {
  approved: {
    verified: true, event: 'approve_requirement', actor: ACTOR, issue_number: 1,
    proof: 'HULANE_APPROVAL approve_requirement REQ-947 revision=1', source: 'hulane_mcp',
    summary: '测试核验回执:受控通道已核验',
  },
  rejected: {
    verified: true, event: 'reject', actor: ACTOR, issue_number: 1, proof: null,
    source: 'hulane_mcp', summary: '测试核验回执:拒绝经通道提交',
  },
};

function fixture(prefix: string): CleanupFixture {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(temp, 'data') });
  const app = buildApp({ database });
  const project = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: `/tmp/${prefix}cmdb` });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-947',
    content: {
      title: '执行域清理', background: '背景', goal: '目标', scope: '范围',
      acceptanceCriteria: [{ id: 'AC-1', text: '清理受控' }], priority: 'high', risk: '中',
    },
    actor: ACTOR, summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  const plain = database.workflows.createDefinition('cleanup-plain', {
    steps: [{ key: 'work', kind: 'code', payload: { command: 'echo done' } }],
  }).definition;
  const gateSuite = database.workflows.createDefinition('cleanup-gate', {
    steps: [
      { key: 'work', kind: 'intake' },
      { key: 'gate', kind: 'gate', dependsOn: ['work'], payload: { gate_kind: 'approval' } },
      { key: 'verify', kind: 'code', dependsOn: ['gate'], payload: { command: 'echo ok' }, timeoutMs: 30000 },
    ],
  }).definition;

  const f: CleanupFixture = {
    app, database, projectId: project.id, dataDir: temp,
    call: async (method, url, payload) => {
      const response = await app.inject({
        method, url, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
      });
      return { status: response.statusCode, json: <T = any>() => response.json() as T };
    },
    // 既有 spec 的建行路径复用:执行工作项无公开建行方法,沿 scheduler/jobs/recovery spec 的 INSERT。
    seedItem(): string {
      const id = randomUUID();
      const now = new Date().toISOString();
      database.connection.prepare(`
        INSERT INTO work_items(id, project_id, requirement_version_id, external_key, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'queued', ?, ?)
      `).run(id, project.id, versionId, `cleanup-${id.slice(0, 8)}`, now, now);
      return id;
    },
    age(table, id, at = OLD): void {
      database.connection.prepare(`UPDATE ${table} SET created_at = ? WHERE id = ?`).run(at, id);
    },
    count(table, where = '1=1', ...params): number {
      return (database.connection.prepare(
        `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...params) as { n: number }).n;
    },
    newJob(state) {
      const { job } = database.jobs.enqueue({
        kind: 'cleanup.echo', projectId: project.id, idempotencyKey: `cleanup-job-${randomUUID()}`,
      });
      if (state === 'pending') return { id: job.id, state };
      // 领取即处理:claim 取最老 pending,各状态逐一落定,保证下一个 newJob 领到的正是它自己的作业。
      database.jobs.claim('cleanup-worker', { leaseMs: 60_000 });
      if (state === 'running') return { id: job.id, state };
      if (state === 'succeeded') database.jobs.complete(job.id, 'cleanup-worker', {});
      if (state === 'cancelled') database.jobs.cancelRunning(job.id, 'cleanup-worker');
      if (state === 'needs_attention') {
        database.jobs.requestCancel(job.id, 1);
        database.connection.prepare('UPDATE jobs SET lease_expires_at = ? WHERE id = ?').run(OLD, job.id);
        database.jobs.reclaimExpired();
      }
      return { id: job.id, state: database.jobs.find(job.id)!.state };
    },
    newRun(itemId, shape) {
      const definition = shape === 'plain' ? plain : gateSuite;
      const { run } = database.workflows.createRun(definition.id, itemId);
      const steps = database.workflows.stepsOf(run.id).map(step => step.step_key);
      return { runId: run.id, steps };
    },
    driveToGate(runId, steps) {
      database.workflows.startStep(runId, steps[0]!);
      database.workflows.completeStep(runId, steps[0]!, {});
      database.workflows.startStep(runId, 'gate');
      const { approvalId } = database.workflows.requestGateApproval(runId, 'gate');
      return approvalId;
    },
    decide(runId, stepKey, decision) {
      database.workflows.decideGateApproval(runId, stepKey, decision, RECEIPT[decision]);
    },
    newFinding(input) {
      const { operation } = database.recovery.createFinding({
        projectId: project.id, scope: 'workflow_run', ...(input.runId === undefined ? {} : { runId: input.runId }),
        local: { note: 'cleanup-finding' }, classification: 'needs_attention', actor: 'cleanup-reconcile',
      });
      if (input.status === 'resolved') {
        database.recovery.resolve(operation.id, { resolution: 'confirmed_external', actor: ACTOR, expectedRevision: 1 });
      }
      if (input.status === 'dismissed') {
        database.recovery.dismiss(operation.id, { actor: ACTOR, expectedRevision: 1 });
      }
      return operation.id;
    },
    newTestRun(shape, withReport = false) {
      const run = database.testRuns.create({
        suiteId: `cleanup-suite-${randomUUID()}`, suiteVersion: 1, suite: { name: 'cleanup' },
        suiteSha256: 'a'.repeat(64), codeCommitSha: 'b'.repeat(40), transport: 'in-process',
        services: {},
      });
      database.testRuns.appendCase(run.id, {
        caseId: 'c1', service: 'cmdb', status: 'passed', durationMs: 5, startedAt: new Date().toISOString(),
      });
      let reportDir: string | null = null;
      if (shape === 'succeeded') {
        if (withReport) {
          reportDir = join(temp, 'test-reports', run.id);
          mkdirSync(reportDir, { recursive: true });
          writeFileSync(join(reportDir, 'junit.xml'), '<xml/>');
        }
        database.testRuns.finish(run.id, {
          status: 'succeeded', total: 1, passed: 1, failed: 0, skipped: 0, reportDir,
        });
      }
      return { id: run.id, reportDir };
    },
    newWorkspace(shape) {
      const itemId = f.seedItem();
      const row = database.workspaces.create({
        projectId: project.id, workItemId: itemId, hulaneWorkItemId: 'REQ-947', repoRoot: '/tmp/cleanup-root',
        actor: ACTOR,
      });
      const worktreePath = join(temp, 'worktrees', row.id);
      mkdirSync(worktreePath, { recursive: true });
      database.workspaces.recordPrepared(row.id, {
        worktreePath, branch: 'wt/cleanup', baseSha: 'c'.repeat(40), headSha: 'd'.repeat(40),
      }, ACTOR);
      if (shape === 'removed') database.workspaces.markRemoved(row.id, ACTOR);
      return { id: row.id, worktreePath };
    },
    dispose: async () => { await app.close(); database.close(); rmSync(temp, { recursive: true, force: true }); },
  };
  return f;
}

test('jobs: 终态单删级联清零、非终态 409、批量精确计数与指针置空', async (t) => {
  const f = fixture('wb-cleanup-jobs-');
  t.after(() => { void f.dispose(); });
  const succeededOld = f.newJob('succeeded');
  const cancelledOld = f.newJob('cancelled');
  const attentionOld = f.newJob('needs_attention');
  const succeededFresh = f.newJob('succeeded');
  // pending 建在最后:claim 取最老 pending,先建会让后续终态作业领错行。
  const pendingOld = f.newJob('pending');
  f.age('jobs', succeededOld.id);
  f.age('jobs', cancelledOld.id);
  f.age('jobs', pendingOld.id);
  f.age('jobs', attentionOld.id);
  // 作业事件流与尝试行随行走:先让 succeeded 作业带上一条事件与尝试行。
  f.database.executionEvents.appendJobEvent({
    jobId: succeededOld.id, source: 'worker', type: 'job_claimed', payload: {},
  });
  assert.ok(f.count('job_attempts', 'job_id = ?', succeededOld.id) >= 1);
  assert.equal(f.count('execution_events', 'job_id = ?', succeededOld.id), 1);

  // 隔离基线:A 资源删除不触碰 B 资源。
  const foreignRun = f.newTestRun('succeeded');
  const foreignWorkspace = f.newWorkspace('preparing');

  // 单删成功:204,尝试行与作业流事件清零。
  const deleted = await f.call('DELETE', `/api/jobs/${succeededOld.id}?actor=${ACTOR}`);
  assert.equal(deleted.status, 204);
  assert.equal(f.count('jobs', 'id = ?', succeededOld.id), 0);
  assert.equal(f.count('job_attempts', 'job_id = ?', succeededOld.id), 0);
  assert.equal(f.count('execution_events', 'job_id = ?', succeededOld.id), 0);

  // 404 幂等:重复删与非 UUID 沿 jobOf 惯例均 404。
  assert.equal((await f.call('DELETE', `/api/jobs/${succeededOld.id}?actor=${ACTOR}`)).status, 404);
  assert.equal((await f.call('DELETE', '/api/jobs/not-a-uuid?actor=x')).status, 404);

  // 非终态 409:pending 与 needs_attention 拒删,行与状态不变。
  for (const job of [pendingOld, attentionOld]) {
    const refused = await f.call('DELETE', `/api/jobs/${job.id}?actor=${ACTOR}`);
    assert.equal(refused.status, 409);
    assert.equal(refused.json().reason, 'job_state');
    assert.equal(f.count('jobs', 'id = ? AND state = ?', job.id, job.state), 1);
  }

  // 批量:仅 before 前的终态行被清除,计数与手工 count 一致;活跃行与 after 行幸存。
  const manual = f.count('jobs', "state IN ('succeeded','failed','cancelled') AND created_at < ?", MID);
  assert.equal(manual, 1, '仅 cancelledOld 落在 before 前');
  const purged = await f.call('DELETE', `/api/jobs?state=terminal&before=${encodeURIComponent(MID)}&actor=${ACTOR}`);
  assert.equal(purged.status, 200);
  assert.equal(purged.json().deleted, manual);
  assert.equal(f.count('jobs', 'id = ?', cancelledOld.id), 0);
  assert.equal(f.count('jobs', 'id = ?', succeededFresh.id), 1, 'before 之后的终态行幸存');
  assert.equal(f.count('jobs', 'id = ?', pendingOld.id), 1, '活跃行幸存');
  assert.equal(f.count('jobs', 'id = ?', attentionOld.id), 1, 'needs_attention 行幸存');
  assert.equal((await f.call('DELETE', `/api/jobs?actor=${ACTOR}`)).status, 400, 'before 缺失 400');
  assert.equal((await f.call('DELETE', `/api/jobs?state=terminal&before=nonsense&actor=${ACTOR}`)).status, 400);
  assert.equal((await f.call('DELETE', `/api/jobs?state=pending&before=${encodeURIComponent(MID)}&actor=${ACTOR}`)).status, 400,
    'state 非终态名 400');
  assert.equal((await f.call('DELETE', `/api/jobs?state=terminal&before=${encodeURIComponent(MID)}`)).status, 400,
    'actor 缺失 400');

  // 调度指针置空:绑定调度的终态作业删除后 execution_job_id 为 NULL,调度行与运行指针保留。
  const item = f.seedItem();
  const submitted = f.database.scheduler.submit({ workItemId: item, actor: ACTOR });
  f.database.scheduler.runRound({
    maxRunning: 2, actor: 'scheduler',
    dispatch: (task) => {
      const definition = f.database.workflows.createDefinition('cleanup-bind', {
        steps: [{ key: 'work', kind: 'code', payload: { command: 'echo bind' } }],
      }).definition;
      const { run } = f.database.workflows.createRun(definition.id, task.work_item_id);
      const { job } = f.database.jobs.enqueue({
        kind: 'workflow.advance', projectId: task.project_id,
        idempotencyKey: `cleanup-adv-${run.id}`, workflowRunId: run.id,
      });
      return { runId: run.id, jobId: job.id };
    },
  });
  const boundTask = f.database.scheduler.find(submitted.task.id)!;
  assert.notEqual(boundTask.execution_job_id, null);
  f.database.jobs.requestCancel(boundTask.execution_job_id!, 1);
  assert.equal((await f.call('DELETE', `/api/jobs/${boundTask.execution_job_id}?actor=${ACTOR}`)).status, 204);
  const pointer = f.database.connection.prepare(
    'SELECT execution_job_id, workflow_run_id FROM scheduler_tasks WHERE id = ?').get(boundTask.id) as
    { execution_job_id: string | null; workflow_run_id: string | null };
  assert.equal(pointer.execution_job_id, null, '调度行 execution_job_id 已置空');
  assert.notEqual(pointer.workflow_run_id, null, '运行指针不受作业删除影响');

  // 隔离性:作业删除通道不触碰测试运行与工作区行。
  assert.equal(f.count('test_runs', 'id = ?', foreignRun.id), 1);
  assert.equal(f.count('work_item_workspaces', 'id = ?', foreignWorkspace.id), 1);
});

test('workflows/runs: 终态单删全序清除、调度行保留指针 NULL、needs_attention 409', async (t) => {
  const f = fixture('wb-cleanup-runs-');
  t.after(() => { void f.dispose(); });

  // 带全量引用的终态运行:调度绑定 + 恢复发现 + 审批(已决) + 绑定作业,经公开仓储方法驱动到 succeeded。
  const item = f.seedItem();
  const submitted = f.database.scheduler.submit({ workItemId: item, actor: ACTOR });
  let boundRunId = '';
  f.database.scheduler.runRound({
    maxRunning: 2, actor: 'scheduler',
    dispatch: (task) => {
      const { runId, steps } = f.newRun(task.work_item_id, 'gate');
      boundRunId = runId;
      const { job } = f.database.jobs.enqueue({
        kind: 'workflow.advance', projectId: task.project_id,
        idempotencyKey: `cleanup-adv-${runId}`, workflowRunId: runId,
      });
      return { runId, jobId: job.id };
    },
  });
  const approvalId = f.driveToGate(boundRunId, f.database.workflows.stepsOf(boundRunId).map(s => s.step_key));
  f.decide(boundRunId, 'gate', 'approved');
  const verifyStep = f.database.workflows.stepsOf(boundRunId).at(-1)!;
  f.database.workflows.startStep(boundRunId, verifyStep.step_key);
  f.database.workflows.completeStep(boundRunId, verifyStep.step_key, {});
  assert.equal(f.database.workflows.findRun(boundRunId)!.status, 'succeeded');
  const findingId = f.newFinding({ runId: boundRunId, status: 'open' });
  const boundTask = f.database.scheduler.find(submitted.task.id)!;
  assert.notEqual(boundTask.workflow_run_id, null);

  // 全量从属行基线。
  assert.ok(f.count('approvals', 'run_id = ?', boundRunId) >= 1);
  assert.ok(f.count('recovery_operations', 'run_id = ?', boundRunId) >= 1);
  assert.ok(f.count('jobs', 'workflow_run_id = ?', boundRunId) >= 1);
  assert.ok(f.count('workflow_steps', 'run_id = ?', boundRunId) >= 1);
  assert.ok(f.count('execution_events', 'run_id = ?', boundRunId) >= 1);
  const taskEventsBefore = f.database.scheduler.eventsOf(boundTask.id).length;
  assert.ok(taskEventsBefore >= 1);

  const deleted = await f.call('DELETE', `/api/workflows/runs/${boundRunId}?actor=${ACTOR}`);
  assert.equal(deleted.status, 204);
  assert.equal(f.count('workflow_runs', 'id = ?', boundRunId), 0, '运行行清零');
  assert.equal(f.count('workflow_steps', 'run_id = ?', boundRunId), 0, '步骤级联清零');
  assert.equal(f.count('execution_events', 'run_id = ?', boundRunId), 0, '运行事件流级联清零');
  assert.equal(f.count('approvals', 'run_id = ?', boundRunId), 0, '审批行随行清除');
  assert.equal(f.count('recovery_operations', 'run_id = ?', boundRunId), 0, '恢复发现随行清除');
  assert.equal(f.count('jobs', 'workflow_run_id = ?', boundRunId), 0, '绑定作业随行清除');
  const pointer = f.database.connection.prepare(
    'SELECT workflow_run_id, execution_job_id FROM scheduler_tasks WHERE id = ?').get(boundTask.id) as
    { workflow_run_id: string | null; execution_job_id: string | null };
  assert.equal(pointer.workflow_run_id, null, '调度行 workflow_run_id 置空');
  assert.equal(pointer.execution_job_id, null, '调度行 execution_job_id 置空');
  assert.equal(f.database.scheduler.find(boundTask.id)!.state, 'running', '调度行本身保留');
  assert.ok(f.database.scheduler.eventsOf(boundTask.id).length >= taskEventsBefore, '调度审计历史不丢');
  assert.equal((await f.call('DELETE', `/api/workflows/runs/${boundRunId}?actor=${ACTOR}`)).status, 404, '重复删 404');
  assert.equal((await f.call('DELETE', '/api/workflows/runs/not-a-uuid?actor=x')).status, 404, '非 UUID 404');

  // 非终态 409:running 与 needs_attention(恢复陷阱保留)。
  const runningRun = f.newRun(f.seedItem(), 'plain');
  f.database.workflows.startStep(runningRun.runId, runningRun.steps[0]!);
  const runningRefused = await f.call('DELETE', `/api/workflows/runs/${runningRun.runId}?actor=${ACTOR}`);
  assert.equal(runningRefused.status, 409);
  assert.equal(runningRefused.json().reason, 'run_state');
  assert.equal(f.count('workflow_runs', 'id = ?', runningRun.runId), 1);

  const parkedRun = f.newRun(f.seedItem(), 'plain');
  f.database.workflows.startStep(parkedRun.runId, parkedRun.steps[0]!);
  const parkFinding = f.newFinding({ runId: parkedRun.runId, status: 'open' });
  f.database.workflows.parkRunForRecovery(parkedRun.runId, parkFinding, 'cleanup-reconcile');
  const parkedRefused = await f.call('DELETE', `/api/workflows/runs/${parkedRun.runId}?actor=${ACTOR}`);
  assert.equal(parkedRefused.status, 409);
  assert.equal(parkedRefused.json().reason, 'run_state');
  assert.equal(f.database.workflows.findRun(parkedRun.runId)!.status, 'needs_attention');

  // 批量:仅 before 前的终态运行清除,活跃行(含 aged 的 running)与 after 行幸存。
  const oldTerminal = f.newRun(f.seedItem(), 'plain');
  f.database.workflows.startStep(oldTerminal.runId, oldTerminal.steps[0]!);
  f.database.workflows.completeStep(oldTerminal.runId, oldTerminal.steps[0]!, {});
  f.age('workflow_runs', oldTerminal.runId);
  const freshTerminal = f.newRun(f.seedItem(), 'plain');
  f.database.workflows.startStep(freshTerminal.runId, freshTerminal.steps[0]!);
  f.database.workflows.completeStep(freshTerminal.runId, freshTerminal.steps[0]!, {});
  f.age('workflow_runs', runningRun.runId); // 活跃行也在 before 前,但状态保护它
  const manual = f.count('workflow_runs', "status IN ('succeeded','failed','cancelled') AND created_at < ?", MID);
  assert.equal(manual, 1);
  const purged = await f.call('DELETE',
    `/api/workflows/runs?state=terminal&before=${encodeURIComponent(MID)}&actor=${ACTOR}`);
  assert.equal(purged.status, 200);
  assert.equal(purged.json().deleted, manual);
  assert.equal(f.count('workflow_runs', 'id = ?', oldTerminal.runId), 0);
  assert.equal(f.count('workflow_runs', 'id = ?', freshTerminal.runId), 1);
  assert.equal(f.count('workflow_runs', 'id = ?', runningRun.runId), 1, '活跃运行不受批量触碰');
  assert.equal((await f.call('DELETE', `/api/workflows/runs?actor=${ACTOR}`)).status, 400);
  assert.equal((await f.call('DELETE',
    `/api/workflows/runs?state=running&before=${encodeURIComponent(MID)}&actor=${ACTOR}`)).status, 400);
});

test('approvals: requested/approved 守卫 409、已决删行留痕、批量精确且 approved 永不清', async (t) => {
  const f = fixture('wb-cleanup-appr-');
  t.after(() => { void f.dispose(); });
  const gateSteps = (runId: string) => f.database.workflows.stepsOf(runId).map(s => s.step_key);

  // requested → 409 approval_channel:审批行、门禁步骤与挂起作业均不变。
  const requestedRun = f.newRun(f.seedItem(), 'gate');
  const requestedApproval = f.driveToGate(requestedRun.runId, gateSteps(requestedRun.runId));
  const suspended = f.database.jobs.enqueue({
    kind: 'workflow.advance', projectId: f.projectId,
    idempotencyKey: `cleanup-susp-${requestedRun.runId}`, workflowRunId: requestedRun.runId,
  });
  const refusedChannel = await f.call('DELETE', `/api/approvals/${requestedApproval}?actor=${ACTOR}`);
  assert.equal(refusedChannel.status, 409);
  assert.equal(refusedChannel.json().reason, 'approval_channel');
  assert.equal(f.count('approvals', "id = ? AND decision = 'requested'", requestedApproval), 1);
  assert.equal(f.database.workflows.step(requestedRun.runId, 'gate').status, 'waiting_approval');
  assert.equal(f.database.jobs.find(suspended.job.id)!.state, 'pending', '挂起作业不变');

  // approved 且 run 非终态 → 409 approval_replay。
  f.decide(requestedRun.runId, 'gate', 'approved');
  const refusedReplay = await f.call('DELETE', `/api/approvals/${requestedApproval}?actor=${ACTOR}`);
  assert.equal(refusedReplay.status, 409);
  assert.equal(refusedReplay.json().reason, 'approval_replay');
  assert.equal(f.count('approvals', "id = ? AND decision = 'approved'", requestedApproval), 1);

  // rejected(run 终态)单删 → 204,事件流出现带 actor 的 approval_removed。
  const rejectedRun = f.newRun(f.seedItem(), 'gate');
  const rejectedApproval = f.driveToGate(rejectedRun.runId, gateSteps(rejectedRun.runId));
  f.decide(rejectedRun.runId, 'gate', 'rejected');
  const eventsBefore = f.database.workflows.eventsOf(rejectedRun.runId)
    .filter(event => event.event_type === 'approval_removed').length;
  const deletedRejected = await f.call('DELETE', `/api/approvals/${rejectedApproval}?actor=${ACTOR}`);
  assert.equal(deletedRejected.status, 204);
  assert.equal(f.count('approvals', 'id = ?', rejectedApproval), 0);
  const removedEvents = f.database.workflows.eventsOf(rejectedRun.runId)
    .filter(event => event.event_type === 'approval_removed');
  assert.equal(removedEvents.length, eventsBefore + 1);
  assert.equal(removedEvents.at(-1)!.payload.actor, ACTOR);
  assert.equal(removedEvents.at(-1)!.payload.decision, 'rejected');

  // revoked(用 revokeApproval 产生,run 仍非终态)单删 → 204 + 留痕。
  const revokedRun = f.newRun(f.seedItem(), 'gate');
  const revokedApproval = f.driveToGate(revokedRun.runId, gateSteps(revokedRun.runId));
  f.database.workflows.revokeApproval(revokedApproval, '清理测试撤销');
  const deletedRevoked = await f.call('DELETE', `/api/approvals/${revokedApproval}?actor=${ACTOR}`);
  assert.equal(deletedRevoked.status, 204);
  assert.equal(f.count('approvals', 'id = ?', revokedApproval), 0);
  assert.equal(f.database.workflows.eventsOf(revokedRun.runId)
    .filter(event => event.event_type === 'approval_removed' && event.payload.actor === ACTOR).length, 1);

  // approved 且 run 终态 → 204。
  const terminalRun = f.newRun(f.seedItem(), 'gate');
  const terminalApproval = f.driveToGate(terminalRun.runId, gateSteps(terminalRun.runId));
  f.decide(terminalRun.runId, 'gate', 'approved');
  const verifyStep = f.database.workflows.stepsOf(terminalRun.runId).at(-1)!;
  f.database.workflows.startStep(terminalRun.runId, verifyStep.step_key);
  f.database.workflows.completeStep(terminalRun.runId, verifyStep.step_key, {});
  assert.equal(f.database.workflows.findRun(terminalRun.runId)!.status, 'succeeded');
  assert.equal((await f.call('DELETE', `/api/approvals/${terminalApproval}?actor=${ACTOR}`)).status, 204);

  // 404 幂等与非 UUID 400。
  assert.equal((await f.call('DELETE', `/api/approvals/${rejectedApproval}?actor=${ACTOR}`)).status, 404);
  assert.equal((await f.call('DELETE', '/api/approvals/not-a-uuid?actor=x')).status, 400);
  assert.equal((await f.call('DELETE', `/api/approvals/${requestedApproval}`)).status, 400, 'actor 缺失 400');

  // 批量:rejected/revoked 集合删,approved(即使终态 run 上且 aged)与 requested 永不进入批量;
  // 每个受影响 run 恰好一条汇总 approval_removed(batch:true, count 精确)。
  const batchRun1 = f.newRun(f.seedItem(), 'gate');
  const batchApproval1 = f.driveToGate(batchRun1.runId, gateSteps(batchRun1.runId));
  f.decide(batchRun1.runId, 'gate', 'rejected');
  f.age('approvals', batchApproval1);
  const batchRun2 = f.newRun(f.seedItem(), 'gate');
  const batchApproval2 = f.driveToGate(batchRun2.runId, gateSteps(batchRun2.runId));
  f.database.workflows.revokeApproval(batchApproval2, '批量测试撤销');
  f.age('approvals', batchApproval2);
  f.age('approvals', requestedApproval); // approved 且 aged:重放保护,批量不清
  const manual = f.count('approvals', "decision IN ('rejected','revoked') AND created_at < ?", MID);
  assert.equal(manual, 2);
  const purged = await f.call('DELETE',
    `/api/approvals?decision=rejected,revoked&before=${encodeURIComponent(MID)}&actor=${ACTOR}`);
  assert.equal(purged.status, 200);
  assert.equal(purged.json().deleted, manual);
  assert.equal(f.count('approvals', 'id = ?', batchApproval1), 0);
  assert.equal(f.count('approvals', 'id = ?', batchApproval2), 0);
  assert.equal(f.count('approvals', 'id = ?', requestedApproval), 1, 'approved 行不被批量清除');
  const summary = f.database.workflows.eventsOf(batchRun1.runId)
    .filter(event => event.event_type === 'approval_removed');
  assert.equal(summary.length, 1, '每受影响 run 一条汇总事件');
  assert.equal(summary[0]!.payload.batch, true);
  assert.equal(summary[0]!.payload.count, 1);
  assert.deepEqual((summary[0]!.payload.approvals as Array<{ id: string }>).map(row => row.id), [batchApproval1]);

  // 批量参数校验:approved/requested/非法 decision 与 before 缺失均 400。
  assert.equal((await f.call('DELETE',
    `/api/approvals?decision=approved&before=${encodeURIComponent(MID)}&actor=${ACTOR}`)).status, 400);
  assert.equal((await f.call('DELETE',
    `/api/approvals?decision=requested&before=${encodeURIComponent(MID)}&actor=${ACTOR}`)).status, 400);
  assert.equal((await f.call('DELETE',
    `/api/approvals?decision=junk&before=${encodeURIComponent(MID)}&actor=${ACTOR}`)).status, 400);
  assert.equal((await f.call('DELETE', `/api/approvals?decision=rejected,revoked&actor=${ACTOR}`)).status, 400);
});

test('execution-events: 批量清理精确、整流清除后 seq 从 1 重编号、无单删端点', async (t) => {
  const f = fixture('wb-cleanup-events-');
  t.after(() => { void f.dispose(); });
  const run = f.newRun(f.seedItem(), 'plain');
  const job = f.newJob('pending');
  for (const [index, at] of [[1, OLD], [2, OLD], [3, new Date().toISOString()]] as const) {
    const event = f.database.executionEvents.appendRunEvent({
      runId: run.runId, source: 'worker', type: `tick-${index}`, payload: { index },
    });
    f.database.connection.prepare('UPDATE execution_events SET occurred_at = ? WHERE id = ?')
      .run(at, event.id);
  }
  const keepJobEvent = f.database.executionEvents.appendJobEvent({
    jobId: job.id, source: 'worker', type: 'job_claimed', payload: {},
  });
  f.database.connection.prepare('UPDATE execution_events SET occurred_at = ? WHERE id = ?').run(OLD, keepJobEvent.id);
  assert.equal(f.count('execution_events', 'run_id = ?', run.runId), 4, 'run_created + 3 ticks');

  // 批量清理:仅 before 前的事件删除,计数与手工 count 一致。
  const manual = f.count('execution_events', 'occurred_at < ?', MID);
  assert.equal(manual, 3);
  const purged = await f.call('DELETE', `/api/execution-events?before=${encodeURIComponent(MID)}&actor=${ACTOR}`);
  assert.equal(purged.status, 200);
  assert.equal(purged.json().deleted, manual);
  assert.equal(f.count('execution_events', 'run_id = ?', run.runId), 2, 'before 之后的事件幸存(run_created + tick-3)');
  const survivor = f.database.executionEvents.eventsOfRun(run.runId);
  assert.deepEqual(survivor.map(event => event.seq), [1, 4], '幸存事件 seq 原样保留');

  // 整流清除:run 流全空后新追加 seq=1,SSE 游标 0 重连拿到新事件。
  const full = await f.call('DELETE',
    `/api/execution-events?before=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}&actor=${ACTOR}`);
  assert.ok(full.status === 200);
  assert.equal(f.count('execution_events', 'run_id = ?', run.runId), 0);
  const reborn = f.database.executionEvents.appendRunEvent({
    runId: run.runId, source: 'engine', type: 'run_replay', payload: {},
  });
  assert.equal(reborn.seq, 1, '整流清除后新事件从 1 重编号');
  const replayed = f.database.executionEvents.eventsOfRun(run.runId, 0);
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0]!.seq, 1);

  // 参数校验与「无单删端点」。
  assert.equal((await f.call('DELETE', '/api/execution-events?actor=x')).status, 400, 'before 缺失 400');
  assert.equal((await f.call('DELETE', `/api/execution-events?before=nonsense&actor=${ACTOR}`)).status, 400);
  assert.equal((await f.call('DELETE', `/api/execution-events?before=${encodeURIComponent(MID)}`)).status, 400);
  assert.equal((await f.call('DELETE', `/api/execution-events/${randomUUID()}?actor=${ACTOR}`)).status, 404,
    'SHALL NOT 提供事件单删端点');
});

test('test-runs: 终态单删清行清目录、running 409、批量精确计数', async (t) => {
  const f = fixture('wb-cleanup-tests-');
  t.after(() => { void f.dispose(); });
  const foreignJob = f.newJob('pending');

  const oldDone = f.newTestRun('succeeded', true);
  f.age('test_runs', oldDone.id);
  assert.ok(oldDone.reportDir !== null && existsSync(oldDone.reportDir));
  const freshDone = f.newTestRun('succeeded', true);
  const oldRunning = f.newTestRun('running');
  f.age('test_runs', oldRunning.id);

  // 单删:204,cases 清零,磁盘报告目录消失。
  const deleted = await f.call('DELETE', `/api/test-runs/${oldDone.id}?actor=${ACTOR}`);
  assert.equal(deleted.status, 204);
  assert.equal(f.count('test_runs', 'id = ?', oldDone.id), 0);
  assert.equal(f.count('test_run_cases', 'run_id = ?', oldDone.id), 0);
  assert.equal(existsSync(oldDone.reportDir!), false, '磁盘报告目录已删除');
  assert.equal((await f.call('DELETE', `/api/test-runs/${oldDone.id}?actor=${ACTOR}`)).status, 404, '重复删 404');
  assert.equal((await f.call('DELETE', '/api/test-runs/not-a-uuid?actor=x')).status, 400, '非 UUID 400');

  // running 409:行与状态不变。
  const refused = await f.call('DELETE', `/api/test-runs/${oldRunning.id}?actor=${ACTOR}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.json().reason, 'test_run_state');
  assert.equal(f.count('test_runs', "id = ? AND status = 'running'", oldRunning.id), 1);

  // 批量:仅 before 前的终态行清除,running(即使 aged)与 after 行幸存;报告目录随清。
  const extraOld = f.newTestRun('succeeded');
  f.age('test_runs', extraOld.id);
  const manual = f.count('test_runs', "status IN ('succeeded','failed','error') AND created_at < ?", MID);
  assert.equal(manual, 1);
  const purged = await f.call('DELETE', `/api/test-runs?before=${encodeURIComponent(MID)}&actor=${ACTOR}`);
  assert.equal(purged.status, 200);
  assert.equal(purged.json().deleted, manual);
  assert.equal(f.count('test_runs', 'id = ?', extraOld.id), 0);
  assert.equal(f.count('test_runs', 'id = ?', freshDone.id), 1, 'before 之后的行幸存');
  assert.ok(freshDone.reportDir !== null && existsSync(freshDone.reportDir));
  assert.equal(f.count('test_runs', "id = ? AND status = 'running'", oldRunning.id), 1, 'running 不进批量');
  assert.equal((await f.call('DELETE', `/api/test-runs?actor=${ACTOR}`)).status, 400, 'before 缺失 400');
  assert.equal((await f.call('DELETE', `/api/test-runs?before=nonsense&actor=${ACTOR}`)).status, 400);

  // 隔离性:作业行不受影响。
  assert.equal(f.count('jobs', 'id = ?', foreignJob.id), 1);
});

test('scheduler: 活跃态 409、终态单删事件级联清零、批量精确计数', async (t) => {
  const f = fixture('wb-cleanup-sched-');
  t.after(() => { void f.dispose(); });
  const foreignJob = f.newJob('pending');
  const submit = (): string => f.database.scheduler.submit({ workItemId: f.seedItem(), actor: ACTOR }).task.id;

  const runnableOld = submit();
  f.age('scheduler_tasks', runnableOld);
  const cancelledOld = submit();
  f.database.scheduler.cancel(cancelledOld, ACTOR);
  f.age('scheduler_tasks', cancelledOld);
  const cancelledFresh = submit();
  f.database.scheduler.cancel(cancelledFresh, ACTOR);

  // 活跃态 409:runnable 拒删,行与状态不变(后续调度轮继续按原状处理)。
  const refused = await f.call('DELETE', `/api/scheduler/tasks/${runnableOld}?actor=${ACTOR}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.json().reason, 'scheduler_state');
  assert.equal(f.count('scheduler_tasks', "id = ? AND state = 'runnable'", runnableOld), 1);

  // 终态单删:204,事件行级联清零。
  assert.ok(f.database.scheduler.eventsOf(cancelledOld).length >= 1);
  const deleted = await f.call('DELETE', `/api/scheduler/tasks/${cancelledOld}?actor=${ACTOR}`);
  assert.equal(deleted.status, 204);
  assert.equal(f.count('scheduler_tasks', 'id = ?', cancelledOld), 0);
  assert.equal(f.count('scheduler_task_events', 'task_id = ?', cancelledOld), 0);
  assert.equal((await f.call('DELETE', `/api/scheduler/tasks/${cancelledOld}?actor=${ACTOR}`)).status, 404, '重复删 404');
  assert.equal((await f.call('DELETE', '/api/scheduler/tasks/not-a-uuid?actor=x')).status, 400, '非 UUID 400');

  // 批量:仅 before 前的终态行,活跃行与 after 行幸存;计数精确。
  const manual = f.count('scheduler_tasks',
    "state IN ('failed','cancelled','completed') AND created_at < ?", MID);
  assert.equal(manual, 0);
  const extraOld = submit();
  f.database.scheduler.cancel(extraOld, ACTOR);
  f.age('scheduler_tasks', extraOld);
  const purged = await f.call('DELETE',
    `/api/scheduler/tasks?state=terminal&before=${encodeURIComponent(MID)}&actor=${ACTOR}`);
  assert.equal(purged.status, 200);
  assert.equal(purged.json().deleted, 1);
  assert.equal(f.count('scheduler_tasks', 'id = ?', extraOld), 0);
  assert.equal(f.count('scheduler_tasks', 'id = ?', cancelledFresh), 1, 'before 之后的终态行幸存');
  assert.equal(f.count('scheduler_tasks', 'id = ?', runnableOld), 1, '活跃行不受触碰');
  assert.equal((await f.call('DELETE', `/api/scheduler/tasks?actor=${ACTOR}`)).status, 400, 'before 缺失 400');
  assert.equal((await f.call('DELETE',
    `/api/scheduler/tasks?state=runnable&before=${encodeURIComponent(MID)}&actor=${ACTOR}`)).status, 400,
    'state 非终态名 400');
  assert.equal((await f.call('DELETE',
    `/api/scheduler/tasks?state=cancelled&before=${encodeURIComponent(MID)}&actor=${ACTOR}`)).status, 200,
    '真实终态名可用');

  // 隔离性:作业行不受影响。
  assert.equal(f.count('jobs', 'id = ?', foreignJob.id), 1);
});

test('recovery: open 可单删且 parked 出口保留、批量拒绝 open、精确计数', async (t) => {
  const f = fixture('wb-cleanup-recov-');
  t.after(() => { void f.dispose(); });
  const foreignJob = f.newJob('pending');

  const openOld = f.newFinding({ status: 'open' });
  f.age('recovery_operations', openOld);
  const resolvedOld = f.newFinding({ status: 'resolved' });
  f.age('recovery_operations', resolvedOld);
  const dismissedOld = f.newFinding({ status: 'dismissed' });
  f.age('recovery_operations', dismissedOld);
  const resolvedFresh = f.newFinding({ status: 'resolved' });

  // parked 运行:open 发现单删后运行保持 parked,唯一出口是受控恢复路由。
  const parkedRun = f.newRun(f.seedItem(), 'plain');
  f.database.workflows.startStep(parkedRun.runId, parkedRun.steps[0]!);
  const parkFinding = f.newFinding({ runId: parkedRun.runId, status: 'open' });
  f.database.workflows.parkRunForRecovery(parkedRun.runId, parkFinding, 'cleanup-reconcile');

  // 单删 open:204(业主全量可删裁决覆盖)。
  const deletedOpen = await f.call('DELETE', `/api/recovery/operations/${openOld}?actor=${ACTOR}`);
  assert.equal(deletedOpen.status, 204);
  assert.equal(f.count('recovery_operations', 'id = ?', openOld), 0);
  assert.equal((await f.call('DELETE', `/api/recovery/operations/${openOld}?actor=${ACTOR}`)).status, 404, '重复删 404');
  assert.equal((await f.call('DELETE', '/api/recovery/operations/not-a-uuid?actor=x')).status, 400, '非 UUID 400');

  const deletedPark = await f.call('DELETE', `/api/recovery/operations/${parkFinding}?actor=${ACTOR}`);
  assert.equal(deletedPark.status, 204);
  assert.equal(f.database.workflows.findRun(parkedRun.runId)!.status, 'needs_attention', '运行保持 parked');
  const resumed = await f.call('POST', `/api/recovery/runs/${parkedRun.runId}/resume`,
    { actor: ACTOR, expectedStatus: 'needs_attention' });
  assert.equal(resumed.status, 200);
  assert.equal(f.database.workflows.findRun(parkedRun.runId)!.status, 'running', '受控恢复路由可将其恢复');

  // 批量:status=open 与非法 status 均 400;仅已处置行清除,open(即使 aged)幸存。
  assert.equal((await f.call('DELETE',
    `/api/recovery/operations?status=open&before=${encodeURIComponent(MID)}&actor=${ACTOR}`)).status, 400);
  assert.equal((await f.call('DELETE',
    `/api/recovery/operations?status=junk&before=${encodeURIComponent(MID)}&actor=${ACTOR}`)).status, 400);
  assert.equal((await f.call('DELETE', `/api/recovery/operations?status=resolved&actor=${ACTOR}`)).status, 400);
  const manual = f.count('recovery_operations',
    "status IN ('resolved','dismissed') AND created_at < ?", MID);
  assert.equal(manual, 2);
  const purged = await f.call('DELETE',
    `/api/recovery/operations?status=resolved,dismissed&before=${encodeURIComponent(MID)}&actor=${ACTOR}`);
  assert.equal(purged.status, 200);
  assert.equal(purged.json().deleted, manual);
  assert.equal(f.count('recovery_operations', 'id = ?', resolvedOld), 0);
  assert.equal(f.count('recovery_operations', 'id = ?', dismissedOld), 0);
  assert.equal(f.count('recovery_operations', 'id = ?', resolvedFresh), 1, 'before 之后的行幸存');
  assert.equal((await f.call('DELETE', `/api/recovery/operations/${resolvedFresh}?actor=${ACTOR}`)).status, 204,
    '已处置行也可单删');

  // 隔离性:作业行不受影响。
  assert.equal(f.count('jobs', 'id = ?', foreignJob.id), 1);
});

test('workspaces: 活动态 409 指向受控清理、removed 硬删事件清零磁盘不动、批量精确', async (t) => {
  const f = fixture('wb-cleanup-ws-');
  t.after(() => { void f.dispose(); });
  const foreignJob = f.newJob('pending');

  const preparingOld = f.newWorkspace('preparing');
  f.age('work_item_workspaces', preparingOld.id);
  const removedOldA = f.newWorkspace('removed');
  f.age('work_item_workspaces', removedOldA.id);
  const removedOldB = f.newWorkspace('removed');
  f.age('work_item_workspaces', removedOldB.id);
  const removedFresh = f.newWorkspace('removed');

  // 活动态 409:行与磁盘均不变,提示走受控清理流程。
  const refused = await f.call('DELETE', `/api/workspaces/${preparingOld.id}?actor=${ACTOR}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.json().reason, 'workspace_state');
  assert.equal(f.count('work_item_workspaces', "id = ? AND state = 'preparing'", preparingOld.id), 1);
  assert.ok(existsSync(preparingOld.worktreePath));

  // removed 硬删:204,事件行清零,磁盘 worktree 原样保留。
  assert.ok(f.database.workspaces.events(removedOldA.id).length >= 2);
  const deleted = await f.call('DELETE', `/api/workspaces/${removedOldA.id}?actor=${ACTOR}`);
  assert.equal(deleted.status, 204);
  assert.equal(f.count('work_item_workspaces', 'id = ?', removedOldA.id), 0);
  assert.equal(f.count('work_item_workspace_events', 'workspace_id = ?', removedOldA.id), 0);
  assert.ok(existsSync(removedOldA.worktreePath), '磁盘 worktree 目录原样保留');
  assert.equal((await f.call('DELETE', `/api/workspaces/${removedOldA.id}?actor=${ACTOR}`)).status, 404, '重复删 404');
  assert.equal((await f.call('DELETE', '/api/workspaces/not-a-uuid?actor=x')).status, 400, '非 UUID 400');

  // 批量:仅 removed 行,活跃行(即使 aged)与 after 行幸存;磁盘照旧不动。
  const manual = f.count('work_item_workspaces', "state = 'removed' AND created_at < ?", MID);
  assert.equal(manual, 1);
  const purged = await f.call('DELETE',
    `/api/workspaces?state=removed&before=${encodeURIComponent(MID)}&actor=${ACTOR}`);
  assert.equal(purged.status, 200);
  assert.equal(purged.json().deleted, manual);
  assert.equal(f.count('work_item_workspaces', 'id = ?', removedOldB.id), 0);
  assert.ok(existsSync(removedOldB.worktreePath), '批量删除同样不触碰磁盘');
  assert.equal(f.count('work_item_workspaces', 'id = ?', removedFresh.id), 1, 'before 之后的行幸存');
  assert.equal(f.count('work_item_workspaces', 'id = ?', preparingOld.id), 1, '活跃行不受批量触碰');
  assert.equal((await f.call('DELETE', `/api/workspaces?actor=${ACTOR}`)).status, 400, 'before 缺失 400');
  assert.equal((await f.call('DELETE',
    `/api/workspaces?state=preparing&before=${encodeURIComponent(MID)}&actor=${ACTOR}`)).status, 400,
    'state 非 removed 400');

  // 隔离性:作业行不受影响。
  assert.equal(f.count('jobs', 'id = ?', foreignJob.id), 1);
});

