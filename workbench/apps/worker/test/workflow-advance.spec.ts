import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkbenchDatabase, type GateVerificationReceipt } from '@hulane/workbench-database';
import { WorkerRuntime } from '../src/runtime.ts';
import { createWorkflowAdvanceHandler, enqueueWorkflowAdvance } from '../src/workflow-advance.ts';

function fixture(prefix: string) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const database = new WorkbenchDatabase({ dataDirectory: join(dir, 'data') });
  // A real Git root: code/test steps run their commands there.
  const root = join(dir, 'cmdb');
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'init']);
  const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: realpathSync(root) });
  const req = database.requirements.create({
    requirementKey: 'REQ-910',
    content: {
      title: '资产扩容', background: '', goal: '', scope: '', priority: 'high', risk: '低',
      environment: '扩容依赖 MySQL', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
    },
    actor: 'alice', summary: '初稿',
  });
  const versionId = database.requirements.versions(req.id).at(-1)!.id;
  const itemId = 'b1b1b1b1-0000-4000-8000-000000000001';
  database.connection.prepare(`
    INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'wb-013-advance-1', '{}', ?, ?)
  `).run(itemId, cmdb.id, versionId, new Date().toISOString(), new Date().toISOString());
  const runtime = new WorkerRuntime({ workerId: 'advance-worker', pollIntervalMs: 50, database });
  runtime.handle('workflow.advance', createWorkflowAdvanceHandler(database));
  const enqueue = (runId: string) => enqueueWorkflowAdvance(database, runId, cmdb.id);
  return {
    dir, database, cmdb, itemId, runtime, enqueue,
    dispose: async () => { await runtime.stop(); database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('an advance walks the whole DAG: real commands run, the run settles succeeded', async () => {
  const f = fixture('wb-adv-full-');
  try {
    const definition = f.database.workflows.createDefinition('demo-flow', {
      steps: [
        { key: 'intake', kind: 'intake' },
        { key: 'probe', kind: 'code', dependsOn: ['intake'], payload: { command: 'node --version' }, timeoutMs: 30_000 },
        { key: 'verify', kind: 'test', dependsOn: ['probe'], payload: { command: 'node -p 40' }, timeoutMs: 30_000 },
        { key: 'record', kind: 'review', dependsOn: ['verify'] },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    f.enqueue(run.id);
    await f.runtime.turn();
    const detail = f.database.workflows.detail(run.id)!;
    assert.equal(detail.run.status, 'succeeded');
    const probe = detail.steps.find(step => step.step_key === 'probe')!;
    assert.equal(probe.status, 'succeeded');
    assert.match(String((probe.output as { stdout?: string }).stdout), /v\d+\./);
    assert.equal(detail.steps.find(step => step.step_key === 'record')!.status, 'succeeded');
    assert.deepEqual(detail.events.map(row => row.event_type), [
      'run_created', 'step_started', 'step_succeeded', 'step_started', 'step_succeeded',
      'step_started', 'step_succeeded', 'step_started', 'step_succeeded', 'run_succeeded',
    ]);
  } finally { await f.dispose(); }
});

test('a gate pauses the advance; the approval plus a new advance carries it on', async () => {
  const f = fixture('wb-adv-gate-');
  try {
    const definition = f.database.workflows.createDefinition('gated-flow', {
      steps: [
        { key: 'intake', kind: 'intake' },
        { key: 'gate', kind: 'gate', dependsOn: ['intake'], payload: { gate_kind: 'approval' } },
        { key: 'verify', kind: 'test', dependsOn: ['gate'], payload: { command: 'node --version' }, timeoutMs: 30_000 },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    f.enqueue(run.id);
    await f.runtime.turn();
    // The advance job paused at waiting_approval; the gate waits for a person.
    assert.equal(f.database.workflows.findRun(run.id)!.status, 'waiting_approval');
    assert.equal(f.database.workflows.step(run.id, 'gate').status, 'waiting_approval');
    // The person approves; the release enqueues the NEXT advance, which carries the rest.
    f.database.workflows.decideGateApproval(run.id, 'gate', 'approved', {
      verified: true, event: 'approve_requirement', actor: 'bob', issue_number: 94,
      proof: 'HULANE_APPROVAL approve_requirement REQ-901 revision=1',
      source: 'hulane_mcp', summary: '核验通道回执（测试）',
    } satisfies GateVerificationReceipt);
    f.enqueue(run.id);
    await f.runtime.turn();
    const detail = f.database.workflows.detail(run.id)!;
    assert.equal(detail.run.status, 'succeeded');
    assert.equal(detail.steps.find(step => step.step_key === 'verify')!.status, 'succeeded');
    assert.deepEqual(detail.events.map(row => row.event_type).filter(t => t.startsWith('gate')), ['gate_requested', 'gate_approved']);
  } finally { await f.dispose(); }
});

test('a condition decides deterministically from a prior step output', async () => {
  const f = fixture('wb-adv-condition-');
  try {
    const definition = f.database.workflows.createDefinition('condition-flow', {
      steps: [
        { key: 'probe', kind: 'code', payload: { command: 'node --version' }, timeoutMs: 30_000 },
        { key: 'check', kind: 'condition', dependsOn: ['probe'], payload: {
          skip_when: { step: 'probe', field: 'exitCode', equals: 0 } } },
        { key: 'after', kind: 'review', dependsOn: ['check'] },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    f.enqueue(run.id);
    await f.runtime.turn();
    const detail = f.database.workflows.detail(run.id)!;
    assert.equal(detail.steps.find(step => step.step_key === 'check')!.status, 'skipped');
    assert.match(detail.steps.find(step => step.step_key === 'check')!.skip_reason!, /条件命中/);
    assert.equal(detail.run.status, 'succeeded');
    assert.equal(detail.steps.find(step => step.step_key === 'after')!.status, 'succeeded');
  } finally { await f.dispose(); }
});

test('a failing command stops the run; successors never run past the failure', async () => {
  const f = fixture('wb-adv-fail-');
  try {
    const definition = f.database.workflows.createDefinition('failing-flow', {
      steps: [
        { key: 'break', kind: 'code', payload: { command: 'node -p process.exit(3)' }, timeoutMs: 30_000 },
        { key: 'after', kind: 'review', dependsOn: ['break'] },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    f.enqueue(run.id);
    await f.runtime.turn();
    const detail = f.database.workflows.detail(run.id)!;
    assert.equal(detail.run.status, 'failed');
    assert.match(detail.steps.find(step => step.step_key === 'break')!.error!, /退出码 3/);
    assert.equal(detail.steps.find(step => step.step_key === 'after')!.status, 'pending');
    // The advance job retried (the handler asked for retry) — the retry reads the failed run and no-ops.
    await f.runtime.turn();
    assert.equal(f.database.workflows.detail(run.id)!.run.status, 'failed');
  } finally { await f.dispose(); }
});

test('coordination kinds record themselves; a failing delegate carries its reason', async () => {
  const f = fixture('wb-adv-delegate-');
  const runtime = new WorkerRuntime({ workerId: 'delegate-worker', pollIntervalMs: 50, database: f.database });
  runtime.handle('workflow.advance', createWorkflowAdvanceHandler(f.database));
  try {
    // The coordination kinds (worktree among them) record their payload as the step's output.
    const definition = f.database.workflows.createDefinition('delegate-flow', {
      steps: [
        { key: 'worktree', kind: 'worktree', payload: { branch: 'hulane/req-910' } },
        { key: 'intake', kind: 'intake' },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    f.enqueue(run.id);
    await runtime.turn();
    const detail = f.database.workflows.detail(run.id)!;
    assert.equal(detail.steps.find(step => step.step_key === 'worktree')!.status, 'succeeded');
    assert.deepEqual(detail.steps.find(step => step.step_key === 'worktree')!.output, { recorded: { branch: 'hulane/req-910' } });
    assert.equal(detail.run.status, 'succeeded');

    // An injected delegate overrides the default; a failing one carries its reason into the step.
    const runner = new WorkerRuntime({ workerId: 'failing-worker', pollIntervalMs: 50, database: f.database });
    runner.handle('workflow.advance', createWorkflowAdvanceHandler(f.database, {
      delegates: {
        worktree: async () => ({ outcome: 'failed', error: 'hulane 侧建树失败' }),
      },
    }));
    try {
      const again = f.database.workflows.createDefinition('failing-delegate-flow', {
        steps: [{ key: 'worktree', kind: 'worktree', payload: { branch: 'hulane/x' } }],
      }).definition;
      const { run: run2 } = f.database.workflows.createRun(again.id, f.itemId);
      enqueueWorkflowAdvance(f.database, run2.id, f.cmdb.id);
      await runner.turn();
      const detail2 = f.database.workflows.detail(run2.id)!;
      assert.match(detail2.steps.find(step => step.step_key === 'worktree')!.error!, /hulane 侧建树失败/);
      assert.equal(detail2.run.status, 'failed');
    } finally { await runner.stop(); }
  } finally { await runtime.stop(); f.dispose(); }
});

test('the no-executor environment kinds fail closed: agent records, mcp/project_task fail with a readable reason, successors stay pending', async () => {
  const f = fixture('wb-adv-envkinds-');
  const runtime = new WorkerRuntime({ workerId: 'envkind-worker', pollIntervalMs: 50, database: f.database });
  runtime.handle('workflow.advance', createWorkflowAdvanceHandler(f.database));
  try {
    // REQ-37 (D1=a/D2=c/D3=c) updated semantics: an agent step without an instruction stays on the
    // recorded settlement like the coordination kinds; mcp and project_task still have no executor in
    // this bare handler (the production worker registers the mcp delegate), so a run that reaches one
    // fails the step with the human-readable no-executor reason and stops — the successor never sneaks
    // past a failed step.
    const definition = f.database.workflows.createDefinition('envkinds-flow', {
      steps: [
        { key: 'intake', kind: 'intake' },
        { key: 'agent-step', kind: 'agent', dependsOn: ['intake'], payload: { agent: 'worker-a' } },
        { key: 'after', kind: 'review', dependsOn: ['agent-step'] },
      ],
    }).definition;
    const { run } = f.database.workflows.createRun(definition.id, f.itemId);
    f.enqueue(run.id);
    await runtime.turn();
    const detail = f.database.workflows.detail(run.id)!;
    const agentStep = detail.steps.find(step => step.step_key === 'agent-step')!;
    assert.equal(agentStep.status, 'succeeded');
    assert.deepEqual(agentStep.output, { recorded: { agent: 'worker-a' } });
    assert.equal(detail.steps.find(step => step.step_key === 'after')!.status, 'succeeded');
    assert.equal(detail.run.status, 'succeeded');

    // The same fail-closed shape for the mcp and project_task kinds: each fails on its own no-executor branch.
    for (const [index, kind] of ['mcp', 'project_task'].entries()) {
      const payload = kind === 'mcp' ? { server: 'helper' } : { project: 'cmdb' };
      const next = f.database.workflows.createDefinition(`envkind-${kind}`, {
        steps: [
          { key: 'step', kind, payload },
          { key: 'after', kind: 'review', dependsOn: ['step'] },
        ],
      }).definition;
      const { run: nextRun } = f.database.workflows.createRun(next.id, f.itemId);
      enqueueWorkflowAdvance(f.database, nextRun.id, f.cmdb.id);
      await runtime.turn();
      const nextDetail = f.database.workflows.detail(nextRun.id)!;
      const step = nextDetail.steps.find(row => row.step_key === 'step')!;
      assert.equal(step.status, 'failed', kind);
      assert.match(step.error!, new RegExp(`${kind}.*没有已注册的执行器`));
      assert.equal(nextDetail.steps.find(row => row.step_key === 'after')!.status, 'pending');
      assert.equal(nextDetail.run.status, 'failed');
      void index;
    }
  } finally { await runtime.stop(); f.dispose(); }
});
