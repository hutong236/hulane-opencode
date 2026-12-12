import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  EXPECTED_TABLES, WorkbenchDatabase, WorkflowDefinitionInvalidError, WorkflowStepConflictError,
  type GateVerificationReceipt,
} from '../src/index.ts';

/** A receipt shaped the way the controlled channel produces it (REQ-7): verified, hulane-origin, proofed. */
const receiptOf = (decision: 'approved' | 'rejected', actor: string): GateVerificationReceipt => ({
  verified: true,
  event: decision === 'approved' ? 'approve_requirement' : 'reject',
  actor,
  issue_number: 94,
  proof: decision === 'approved' ? 'HULANE_APPROVAL approve_requirement REQ-901 revision=1' : null,
  source: 'hulane_mcp',
  summary: '核验通道回执（测试）',
});

function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
  const requirement = database.requirements.create({
    requirementKey: 'REQ-901',
    content: {
      title: '资产扩容', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '扩容依赖 MySQL', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
  // The scaffold's execution work item a run is bound to.
  const itemId = randomOf36();
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'wb-013-run-1', '{}', ?, ?)
  `).run(itemId, cmdb.id, versionId, new Date().toISOString(), new Date().toISOString());
  return {
    dir, database, cmdb, itemId, requirementId: requirement.id, versionId,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const randomOf36 = (): string => 'b1b1b1b1-0000-4000-8000-000000000001';

/** The Hulane development template shape: intake → design → gate → worktree → code → test → review → PR. */
const hulaneTemplate = {
  steps: [
    { key: 'intake', kind: 'intake', payload: { planner_summary: '资产扩容' } },
    { key: 'design', kind: 'design', dependsOn: ['intake'] },
    { key: 'gate', kind: 'gate', dependsOn: ['design'], payload: { gate_kind: 'approval' } },
    { key: 'worktree', kind: 'worktree', dependsOn: ['gate'], payload: { branch: 'hulane/req-901' } },
    { key: 'code', kind: 'code', dependsOn: ['worktree'], payload: { command: 'opencode run' } },
    { key: 'test', kind: 'test', dependsOn: ['code'], payload: { command: 'npm test' } },
    { key: 'review', kind: 'review', dependsOn: ['test'] },
    { key: 'pr', kind: 'pr_evidence', dependsOn: ['review'] },
  ],
};

test('migration 11 adds the engine columns and the tables stay expected', () => {
  const f = fixture('wb-wf-tables-');
  try {
    const columns = (f.database.connection.prepare('PRAGMA table_info(workflow_runs)').all() as
      Array<{ name: string }>).map(row => row.name);
    for (const column of ['frozen_json', 'frozen_sha256']) assert.ok(columns.includes(column), column);
    const stepColumns = (f.database.connection.prepare('PRAGMA table_info(workflow_steps)').all() as
      Array<{ name: string }>).map(row => row.name);
    for (const column of ['depends_on_json', 'timeout_ms', 'output_json', 'error', 'skip_reason']) {
      assert.ok(stepColumns.includes(column), column);
    }
    for (const table of ['workflow_definitions', 'workflow_runs', 'workflow_steps', 'execution_events', 'approvals']) {
      assert.ok((EXPECTED_TABLES as readonly string[]).includes(table), table);
    }
  } finally { f.dispose(); }
});

test('a valid definition stores the next version with its checksum; the same bytes replay', () => {
  const f = fixture('wb-wf-define-');
  try {
    const first = f.database.workflows.createDefinition('hulane-dev', hulaneTemplate);
    assert.equal(first.created, true);
    assert.equal(first.definition.version, 1);
    assert.equal(first.definition.schema_sha256.length, 64);
    // The same bytes under the same name: the stored version, not a second one.
    const replay = f.database.workflows.createDefinition('hulane-dev', hulaneTemplate);
    assert.equal(replay.created, false);
    assert.equal(replay.definition.id, first.definition.id);
    // Changed bytes: a NEW version. Editing a template never touches the old row.
    const changed = f.database.workflows.createDefinition('hulane-dev', {
      steps: [...hulaneTemplate.steps.slice(0, -1)],
    });
    assert.equal(changed.created, true);
    assert.equal(changed.definition.version, 2);
    assert.deepEqual(f.database.workflows.versionsOf('hulane-dev').map(row => row.version), [2, 1]);
  } finally { f.dispose(); }
});

test('invalid documents are refused with every problem named', () => {
  const f = fixture('wb-wf-invalid-');
  try {
    const cases: Array<[unknown, RegExp]> = [
      [{ steps: [] }, /1–50/],
      [{ steps: [{ key: 'X', kind: 'intake' }] }, /lowercase/],
      [{ steps: [{ key: 'a', kind: 'teleport' }] }, /kind is one of/],
      [{ steps: [{ key: 'a', kind: 'intake' }, { key: 'a', kind: 'test', payload: { command: 'x' } }] }, /duplicate/],
      [{ steps: [{ key: 'a', kind: 'test', payload: {} }] }, /command/],
      [{ steps: [{ key: 'a', kind: 'gate', payload: {} }] }, /gate_kind/],
      [{ steps: [{ key: 'a', kind: 'condition', payload: { expression: '' } }] }, /exactly one of skip_when or expression/],
      [{ steps: [{ key: 'a', kind: 'intake', dependsOn: ['ghost'] }] }, /unknown step/],
      [{
        steps: [
          { key: 'a', kind: 'intake', dependsOn: ['b'] },
          { key: 'b', kind: 'test', payload: { command: 'x' }, dependsOn: ['a'] },
        ],
      }, /cycle/],
      [{ steps: [{ key: 'a', kind: 'intake', dependsOn: ['a'] }] }, /cannot depend on itself/],
      [{ steps: [{ key: 'a', kind: 'intake', timeoutMs: 100 }] }, /timeoutMs/],
      // REQ-9(WB-012 CP3b): a delegate kind's instruction is optional, and when present 1–20000 non-blank.
      [{ steps: [{ key: 'a', kind: 'design', payload: { instruction: '' } }] }, /instruction/],
      [{ steps: [{ key: 'a', kind: 'review', payload: { instruction: '   ' } }] }, /instruction/],
      [{ steps: [{ key: 'a', kind: 'intake', payload: { instruction: 'x'.repeat(20_001) } }] }, /instruction/],
      [{ steps: [{ key: 'a', kind: 'intake', payload: { instruction: 42 } }] }, /instruction/],
    ];
    for (const [document, pattern] of cases) {
      assert.throws(
        () => f.database.workflows.createDefinition('bad-wf', document),
        (error: unknown) => error instanceof WorkflowDefinitionInvalidError && pattern.test(error.message),
        JSON.stringify(document)?.slice(0, 60),
      );
    }
    // A valid one with several problems reports more than the first.
    try {
      f.database.workflows.createDefinition('multi-bad', {
        steps: [
          { key: 'BAD-KEY', kind: 'intake' },
          { key: 'b', kind: 'gate', payload: {} },
        ],
      });
      assert.fail('should have thrown');
    } catch (error) {
      assert.ok(error instanceof WorkflowDefinitionInvalidError);
      assert.ok(error.errors.length >= 2, `expected both problems, got ${JSON.stringify(error.errors)}`);
    }
  } finally { f.dispose(); }
});

test('a delegate kind carries an optional instruction into the frozen steps', () => {
  const f = fixture('wb-wf-instruction-');
  try {
    // Omitted instruction stays legal; a 1–20000 non-blank one is accepted and frozen byte-exact.
    const definition = f.database.workflows.createDefinition('instructed-flow', {
      steps: [
        { key: 'intake', kind: 'intake' },
        { key: 'design', kind: 'design', dependsOn: ['intake'], payload: { instruction: '请只读分析本仓库' } },
        { key: 'review', kind: 'review', dependsOn: ['design'],
          payload: { instruction: `审阅${'x'.repeat(19_000)}` } },
      ],
    }).definition;
    const run = f.database.workflows.createRun(definition.id, f.itemId);
    assert.deepEqual(run.steps.find(step => step.step_key === 'intake')!.payload, {});
    assert.deepEqual(
      run.steps.find(step => step.step_key === 'design')!.payload,
      { instruction: '请只读分析本仓库' });
    const review = run.steps.find(step => step.step_key === 'review')!;
    assert.equal((review.payload as { instruction: string }).instruction.length, 19_002);
  } finally { f.dispose(); }
});

test('a run freezes the definition bytes; template edits never touch a started run', () => {
  const f = fixture('wb-wf-run-');
  try {
    const v1 = f.database.workflows.createDefinition('hulane-dev', hulaneTemplate).definition;
    const run = f.database.workflows.createRun(v1.id, f.itemId);
    assert.equal(run.run.status, 'pending');
    assert.equal(run.run.frozen_sha256, v1.schema_sha256);
    assert.equal(JSON.parse(run.run.frozen_json!).steps.length, hulaneTemplate.steps.length);
    // One pending step per definition step, carrying its DAG and payload.
    assert.equal(run.steps.length, hulaneTemplate.steps.length);
    const worktree = run.steps.find(step => step.step_key === 'worktree')!;
    assert.deepEqual(worktree.depends_on, ['gate']);
    assert.deepEqual(worktree.payload, { branch: 'hulane/req-901' });
    assert.equal(worktree.status, 'pending');
    // A new template version now exists — the run's frozen copy is byte-stable.
    f.database.workflows.createDefinition('hulane-dev', { steps: [hulaneTemplate.steps[0]] });
    const frozen = f.database.workflows.findRun(run.run.id)!;
    assert.equal(frozen.frozen_sha256, v1.schema_sha256);
    assert.equal(f.database.workflows.detail(run.run.id)!.definition.version, 1);
    // The audit opened with run_created and the frozen checksum.
    const detail = f.database.workflows.detail(run.run.id)!;
    assert.deepEqual(detail.events.map(row => row.event_type), ['run_created']);
    assert.equal(detail.events[0].payload.sha256, v1.schema_sha256);
    // A run of a missing definition or work item is refused.
    assert.throws(() => f.database.workflows.createRun('00000000-0000-0000-0000-000000000000', f.itemId), /definition not found/);
    assert.throws(() => f.database.workflows.createRun(v1.id, '00000000-0000-0000-0000-000000000000'), /work item not found/i);
  } finally { f.dispose(); }
});

test('readyStepKeys hands out exactly the steps whose dependencies are done', () => {
  const f = fixture('wb-wf-ready-');
  try {
    const definition = f.database.workflows.createDefinition('hulane-dev', hulaneTemplate).definition;
    const { run, steps } = f.database.workflows.createRun(definition.id, f.itemId);
    // Only intake is ready at first.
    assert.deepEqual(f.database.workflows.readySteps(run.id), ['intake']);
    // Mark intake succeeded (directly, as the executor will): design becomes ready, gate still not.
    f.database.connection.prepare("UPDATE workflow_steps SET status = 'succeeded' WHERE run_id = ? AND step_key = 'intake'")
      .run(run.id);
    assert.deepEqual(f.database.workflows.readySteps(run.id), ['design']);
    // The gate path: design done, gate skipped by condition — worktree then becomes ready too.
    f.database.connection.prepare("UPDATE workflow_steps SET status = 'succeeded' WHERE run_id = ? AND step_key = 'design'")
      .run(run.id);
    f.database.connection.prepare("UPDATE workflow_steps SET status = 'skipped', skip_reason = ? WHERE run_id = ? AND step_key = 'gate'")
      .run('条件不满足：自动跳过', run.id);
    assert.deepEqual(
      f.database.workflows.readySteps(run.id).sort(), ['worktree']);
    // Everything before review: code and test both succeed, review becomes ready.
    for (const key of ['worktree', 'code', 'test']) {
      f.database.connection.prepare("UPDATE workflow_steps SET status = 'succeeded' WHERE run_id = ? AND step_key = ?")
        .run(run.id, key);
    }
    assert.deepEqual(f.database.workflows.readySteps(run.id), ['review']);
    // The untouched run detail still shows the frozen checksum.
    assert.equal(f.database.workflows.findRun(run.id)!.frozen_sha256, definition.schema_sha256);
    void steps;
  } finally { f.dispose(); }
});

test('the full state machine: the template walks intake→design→gate→…→PR with audits and guards', () => {
  const f = fixture('wb-wf-machine-');
  try {
    const definition = f.database.workflows.createDefinition('hulane-dev', hulaneTemplate).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    // Starting a downstream step before its dependencies is refused.
    assert.throws(() => f.database.workflows.startStep(run.id, 'code'),
      (error: unknown) => error instanceof WorkflowStepConflictError && /dependencies/.test(error.message));
    // intake starts, design starts only after intake completes.
    const intake = f.database.workflows.startStep(run.id, 'intake');
    assert.equal(intake.status, 'running');
    assert.equal(intake.attempt, 1);
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'running');
    assert.throws(() => f.database.workflows.startStep(run.id, 'intake'), WorkflowStepConflictError);
    assert.throws(() => f.database.workflows.startStep(run.id, 'design'), /dependencies/);
    f.database.workflows.completeStep(run.id, 'intake', { summary: '扩容方案' });
    const design = f.database.workflows.startStep(run.id, 'design');
    f.database.workflows.completeStep(run.id, 'design', { plan: '方案' });
    // The gate asks for a person; a rejection fails it and the run stops — successors stay pending.
    const gate = f.database.workflows.startStep(run.id, 'gate');
    const requested = f.database.workflows.requestGateApproval(run.id, 'gate');
    assert.ok(requested.approvalId.length > 0);
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'waiting_approval');
    assert.equal(f.database.workflows.step(run.id, 'gate').status, 'waiting_approval');
    const rejected = f.database.workflows.decideGateApproval(run.id, 'gate', 'rejected', receiptOf('rejected', 'bob'));
    assert.equal(rejected.status, 'failed');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'failed');
    assert.equal(f.database.workflows.step(run.id, 'worktree').status, 'pending');
    assert.deepEqual(f.database.workflows.readySteps(run.id), []);
    // Even a ready-listed step cannot start in a failed run: the run guard outranks readiness.
    assert.throws(() => f.database.workflows.startStep(run.id, 'worktree'),
      (error: unknown) => error instanceof WorkflowStepConflictError && /run is failed/.test(error.message));
    // The audit recorded every transition, including the human decision.
    const types = f.database.workflows.eventsOf(run.id).map(row => row.event_type);
    assert.deepEqual(types, [
      'run_created', 'step_started', 'step_succeeded', 'step_started', 'step_succeeded',
      'step_started', 'gate_requested', 'gate_rejected',
    ]);
    // The approvals ledger holds one row per gate, migrated requested → decided; the request trail is in events.
    const approvals = f.database.connection.prepare(
      'SELECT decision, actor FROM approvals WHERE run_id = ? ORDER BY created_at').all(run.id) as
      Array<{ decision: string; actor: string }>;
    assert.deepEqual(approvals, [{ decision: 'rejected', actor: 'bob' }]);
  } finally { f.dispose(); }
});

test('an approved gate resumes; skipping a condition unblocks its dependents; a run settles complete', () => {
  const f = fixture('wb-wf-gate-');
  try {
    const template = {
      steps: [
        { key: 'intake', kind: 'intake' },
        { key: 'gate', kind: 'gate', dependsOn: ['intake'], payload: { gate_kind: 'approval' } },
        { key: 'extra', kind: 'condition', dependsOn: ['gate'], payload: { expression: '若无需补测' } },
        { key: 'done-marker', kind: 'review', dependsOn: ['extra'] },
      ],
    };
    const definition = f.database.workflows.createDefinition('gated-flow', template).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    f.database.workflows.startStep(run.id, 'intake');
    f.database.workflows.completeStep(run.id, 'intake', {});
    f.database.workflows.startStep(run.id, 'gate');
    f.database.workflows.requestGateApproval(run.id, 'gate');
    const approved = f.database.workflows.decideGateApproval(run.id, 'gate', 'approved', receiptOf('approved', 'alice'));
    // The person's vote IS the gate's work: the step settles succeeded and the run resumes.
    assert.equal(approved.status, 'succeeded');
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'running');
    // The condition's skip unblocks done-marker; the last completion settles the whole run.
    const extra = f.database.workflows.startStep(run.id, 'extra');
    assert.equal(extra.status, 'running');
    const skipped = f.database.workflows.skipStep(run.id, 'extra', '条件不满足：自动跳过');
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.skip_reason, '条件不满足：自动跳过');
    f.database.workflows.startStep(run.id, 'done-marker');
    const final = f.database.workflows.completeStep(run.id, 'done-marker', {});
    assert.equal(final.status, 'succeeded');
    const ended = f.database.workflows.findRun(run.id)!;
    assert.equal(ended.status, 'succeeded');
    assert.ok(ended.finished_at !== null);
    assert.deepEqual(f.database.workflows.eventsOf(run.id).map(row => row.event_type), [
      'run_created', 'step_started', 'step_succeeded', 'step_started', 'gate_requested',
      'gate_approved', 'step_started', 'step_skipped', 'step_started', 'step_succeeded',
      'run_succeeded',
    ]);
    // A finished run takes no further transitions: the step guard fires first, and on a still-pending
    // step of a dead run the run guard does.
    assert.throws(() => f.database.workflows.startStep(run.id, 'intake'), /Only a pending step can start/);
  } finally { f.dispose(); }
});

test('unregistering a project purges its execution domain and keeps the requirement', () => {
  const f = fixture('wb-wf-unregister-');
  try {
    // 子任务 + 作业 + 执行工作项：注销时应一并清除，需求域数据保留
    const definition = f.database.workflows.createDefinition('purge-flow', {
      steps: [{ key: 'intake', kind: 'intake' }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    // 一个挂在项目名下的子任务：注销时应与执行域一起清除
    const analyzed = f.database.impactAnalyses.analyze(f.requirementId, f.versionId);
    f.database.impactAnalyses.addCandidate(analyzed.analysis.id, f.cmdb.id, ['验收'], 'manual');
    const candidate = f.database.impactAnalyses.candidatesOf(analyzed.analysis.id).at(-1)!;
    f.database.impactAnalyses.setCandidateStatus(analyzed.analysis.id, candidate.id, candidate.revision, 'approved');
    f.database.subtasks.draft(f.requirementId, f.versionId,
      [{ projectId: f.cmdb.id, title: 'CMDB 侧子任务', objective: '扩容实施' }], 'alice');
    f.database.jobs.enqueue({ kind: 'workbench.echo', projectId: f.cmdb.id, idempotencyKey: 'purge-key-echo-01' });
    const before = f.database.connection.prepare(`
      SELECT
        (SELECT COUNT(*) FROM work_items WHERE project_id = ?) AS wi,
        (SELECT COUNT(*) FROM jobs WHERE project_id = ?) AS jobs,
        (SELECT COUNT(*) FROM requirement_subtasks WHERE project_id = ?) AS st,
        (SELECT COUNT(*) FROM workflow_runs WHERE work_item_id IN (SELECT id FROM work_items WHERE project_id = ?)) AS runs
    `).get(f.cmdb.id, f.cmdb.id, f.cmdb.id, f.cmdb.id);
    assert.deepEqual(before, { wi: 1, jobs: 1, st: 1, runs: 1 });
    void run;
    assert.equal(f.database.projects.delete(f.cmdb.id), true);
    const after = f.database.connection.prepare(`
      SELECT
        (SELECT COUNT(*) FROM work_items WHERE project_id = ?) AS wi,
        (SELECT COUNT(*) FROM jobs WHERE project_id = ?) AS jobs,
        (SELECT COUNT(*) FROM requirement_subtasks WHERE project_id = ?) AS st,
        (SELECT COUNT(*) FROM workflow_runs WHERE work_item_id IN (SELECT id FROM work_items WHERE project_id = ?)) AS runs,
        (SELECT COUNT(*) FROM requirements WHERE id = ?) AS req
    `).get(f.cmdb.id, f.cmdb.id, f.cmdb.id, f.cmdb.id, f.requirementId);
    assert.deepEqual(after, { wi: 0, jobs: 0, st: 0, runs: 0, req: 1 });
  } finally { f.dispose(); }
});

test('unregistering a project also purges scheduler, workspace and recovery rows', () => {
  const f = fixture('wb-wf-unregister-cascade-');
  try {
    // 项目 A 的调度任务与工作区映射（同一执行工作项），再加一条运行供 recovery 的 workflow_run 目标
    const { task } = f.database.scheduler.submit({ workItemId: f.itemId, actor: 'alice' });
    const workspace = f.database.workspaces.create({
      projectId: f.cmdb.id, workItemId: f.itemId, hulaneWorkItemId: 'REQ-901',
      repoRoot: f.cmdb.repo_root, actor: 'worker',
    });
    const definition = f.database.workflows.createDefinition('cascade-purge-flow', {
      steps: [{ key: 'intake', kind: 'intake' }],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    // 三条 recovery finding：scope 分别覆盖 run / task / workspace 三个目标
    f.database.recovery.createFinding({
      projectId: f.cmdb.id, scope: 'workflow_run', runId: run.id,
      local: { attempt: 1 }, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    f.database.recovery.createFinding({
      projectId: f.cmdb.id, scope: 'scheduler_task', taskId: task.id,
      local: {}, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    f.database.recovery.createFinding({
      projectId: f.cmdb.id, scope: 'workspace', workspaceId: workspace.id,
      local: {}, classification: 'needs_attention', actor: 'recovery-reconcile',
    });
    // 绑定项目 A 的草稿：注销时应仅解绑（project_id = NULL），不删除
    const draft = f.database.workflowDesigner.createDraft({
      name: 'cascade-draft', source: 'blank', actor: 'alice', projectId: f.cmdb.id,
    });
    assert.equal(draft.project_id, f.cmdb.id);

    // 隔离项目 B：自己的执行工作项（subtasks 全公开 API 链）+ 调度任务 + 工作区映射
    const monitor = f.database.projects.create({ slug: 'monitor', name: 'Monitor', repoRoot: '/tmp/monitor' });
    const analyzed = f.database.impactAnalyses.analyze(f.requirementId, f.versionId);
    f.database.impactAnalyses.addCandidate(analyzed.analysis.id, monitor.id, ['验收'], 'manual');
    const candidate = f.database.impactAnalyses.candidatesOf(analyzed.analysis.id)
      .find(row => row.project_id === monitor.id)!;
    f.database.impactAnalyses.setCandidateStatus(analyzed.analysis.id, candidate.id, candidate.revision, 'approved');
    const drafted = f.database.subtasks.draft(f.requirementId, f.versionId,
      [{ projectId: monitor.id, title: 'Monitor 侧子任务', objective: '隔离观察' }], 'alice');
    const confirmed = f.database.subtasks.dispatch(f.requirementId, f.versionId, 'cascade-purge-dispatch-01',
      [{ subtaskId: drafted.subtasks[0]!.id, expectedRevision: drafted.subtasks[0]!.revision }], 'alice');
    const confirmedTask = confirmed.subtasks[0]!;
    f.database.subtasks.queue(confirmedTask.id, confirmedTask.revision, 'alice');
    const monitorItemId = (f.database.connection.prepare(
      'SELECT id FROM work_items WHERE external_key = ?').get(confirmedTask.id) as { id: string }).id;
    f.database.scheduler.submit({ workItemId: monitorItemId, actor: 'alice' });
    f.database.workspaces.create({
      projectId: monitor.id, workItemId: monitorItemId, hulaneWorkItemId: 'REQ-901',
      repoRoot: monitor.repo_root, actor: 'worker',
    });

    // 注销前：A 的三表与需求域都在位
    const before = f.database.connection.prepare(`
      SELECT
        (SELECT COUNT(*) FROM scheduler_tasks WHERE project_id = ?) AS sched,
        (SELECT COUNT(*) FROM work_item_workspaces WHERE project_id = ?) AS ws,
        (SELECT COUNT(*) FROM recovery_operations WHERE project_id = ?) AS rec,
        (SELECT COUNT(*) FROM requirements WHERE id = ?) AS req,
        (SELECT COUNT(*) FROM requirement_versions WHERE requirement_id = ?) AS versions,
        (SELECT COUNT(*) FROM workflow_drafts WHERE id = ?) AS drafts
    `).get(f.cmdb.id, f.cmdb.id, f.cmdb.id, f.requirementId, f.requirementId, draft.id);
    assert.deepEqual(before, { sched: 1, ws: 1, rec: 3, req: 1, versions: 1, drafts: 1 });

    assert.equal(f.database.projects.delete(f.cmdb.id), true);

    // 注销后：A 作用域三表与工作项归零；两事件表随 CASCADE 只剩 B 各自的 1 条
    const after = f.database.connection.prepare(`
      SELECT
        (SELECT COUNT(*) FROM scheduler_tasks WHERE project_id = ?) AS sched,
        (SELECT COUNT(*) FROM work_item_workspaces WHERE project_id = ?) AS ws,
        (SELECT COUNT(*) FROM recovery_operations WHERE project_id = ?) AS rec,
        (SELECT COUNT(*) FROM work_items WHERE project_id = ?) AS wi,
        (SELECT COUNT(*) FROM scheduler_task_events) AS schedEvents,
        (SELECT COUNT(*) FROM work_item_workspace_events) AS wsEvents
    `).get(f.cmdb.id, f.cmdb.id, f.cmdb.id, f.cmdb.id);
    assert.deepEqual(after, { sched: 0, ws: 0, rec: 0, wi: 0, schedEvents: 1, wsEvents: 1 });

    // 隔离：B 的调度任务、工作区映射与 work_items 计数不变
    const kept = f.database.connection.prepare(`
      SELECT
        (SELECT COUNT(*) FROM scheduler_tasks WHERE project_id = ?) AS sched,
        (SELECT COUNT(*) FROM work_item_workspaces WHERE project_id = ?) AS ws,
        (SELECT COUNT(*) FROM work_items WHERE project_id = ?) AS wi
    `).get(monitor.id, monitor.id, monitor.id);
    assert.deepEqual(kept, { sched: 1, ws: 1, wi: 1 });

    // 需求域保留；workflow_drafts 仅解绑
    const domain = f.database.connection.prepare(`
      SELECT
        (SELECT COUNT(*) FROM requirements WHERE id = ?) AS req,
        (SELECT COUNT(*) FROM requirement_versions WHERE requirement_id = ?) AS versions,
        (SELECT COUNT(*) FROM workflow_drafts WHERE id = ?) AS drafts,
        (SELECT COUNT(*) FROM workflow_drafts WHERE id = ? AND project_id IS NULL) AS unbound
    `).get(f.requirementId, f.requirementId, draft.id, draft.id);
    assert.deepEqual(domain, { req: 1, versions: 1, drafts: 1, unbound: 1 });
  } finally { f.dispose(); }
});
