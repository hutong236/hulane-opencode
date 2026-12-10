import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AGENT_GATE_KIND, ROSTER_FILE_NAME, WorkbenchDatabase, WorkflowDefinitionInvalidError,
  parseRosterDocument, profileIsReadOnly, readRoster, rosterProfileOf, validateForPublish,
  type AgentRosterEntry, type PublishEnvironmentFacts,
} from '../src/index.ts';

/**
 * The REQ-43 roster: the config declaration's shape (parse), its fail-closed reading (readRoster), and
 * the publish-time qualification it feeds — a definition whose agent steps name a roster agent publishes,
 * one that names an unregistered agent refuses with the itemized error, and a document with agent steps
 * whose facts carry no roster refuses closed. The designer's publish transaction is driven twice as well
 * (the D4 double-write precedent): the refusal must land no row at all.
 */

const validEntry: AgentRosterEntry = { agent: 'worker-a', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false };

const factsWith = (roster?: AgentRosterEntry[]): PublishEnvironmentFacts => ({
  agents: [{ name: 'worker-a', available: true }, { name: 'workbench-readonly', available: true }],
  mcpServers: [],
  ...(roster === undefined ? {} : { roster }),
});

const agentDoc = { steps: [{ key: 'step', kind: 'agent', payload: { agent: 'worker-a', instruction: '做' } }] };

test('a roster document parses entry by entry and refuses every broken shape', () => {
  const ok = parseRosterDocument({ entries: [validEntry, { agent: 'editor', allowedTools: ['edit', 'write'], worktreeRequired: true }] });
  assert.ok(ok.valid);
  assert.deepEqual(ok.roster.entries, [
    validEntry,
    { agent: 'editor', allowedTools: ['edit', 'write'], worktreeRequired: true },
  ]);

  const broken = parseRosterDocument({
    entries: [
      { agent: '', allowedTools: ['read'], worktreeRequired: false },
      { agent: 'no-tools', allowedTools: [], worktreeRequired: false },
      { agent: 'dup', allowedTools: ['read'], worktreeRequired: false },
      { agent: 'dup', allowedTools: ['glob'], worktreeRequired: false },
      { agent: 'bashy', allowedTools: ['read', 'bash'], worktreeRequired: false },
      { agent: 'shelly', allowedTools: ['shell'], worktreeRequired: false },
      { agent: 'badtool', allowedTools: ['Read', 'edit write'], worktreeRequired: false },
      { agent: 'noflag', allowedTools: ['read'], worktreeRequired: 'yes' },
      'not-an-object',
    ],
  }) as { valid: false; errors: string[] };
  assert.equal(broken.valid, false);
  for (const fragment of [
    'agent 名必须是', 'allowedTools 必须', '重复', 'bash', 'shell', '工具名', 'worktreeRequired', '必须是对象',
  ]) {
    assert.ok(broken.errors.some(error => error.includes(fragment)), `${fragment} missing from ${broken.errors.join('; ')}`);
  }
  // Not a document at all: the object and entries-array contracts.
  assert.equal(parseRosterDocument(null).valid, false);
  assert.equal(parseRosterDocument([]).valid, false);
  assert.equal(parseRosterDocument({}).valid, false);
});

test('readRoster answers null for absent, unreadable and invalid files — fail-closed readers', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-roster-read-'));
  try {
    assert.equal(readRoster(dir), null, 'no roster file reads as no roster');
    writeFileSync(join(dir, ROSTER_FILE_NAME), `${JSON.stringify({ entries: [validEntry] }, null, 2)}\n`);
    assert.deepEqual(readRoster(dir), { entries: [validEntry] });
    writeFileSync(join(dir, ROSTER_FILE_NAME), '{"entries": [ {"agent": "bashy", "allowedTools": ["bash"]} ]}');
    assert.equal(readRoster(dir), null, 'a broken file reads as no roster');
    writeFileSync(join(dir, ROSTER_FILE_NAME), `${JSON.stringify({ entries: [{ ...validEntry, allowedTools: ['shell'] }] })}\n`);
    assert.equal(readRoster(dir), null, 'a shell-declaring file reads as no roster — the ban is structural');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a roster profile answers by agent and read-only exactly on the reading tool set', () => {
  const roster = { entries: [validEntry, { agent: 'editor', allowedTools: ['read', 'edit'], worktreeRequired: true }] };
  assert.deepEqual(rosterProfileOf(roster, 'worker-a'), { allowedTools: ['read', 'glob', 'list'], worktreeRequired: false });
  assert.deepEqual(rosterProfileOf(roster, 'editor'), { allowedTools: ['read', 'edit'], worktreeRequired: true });
  assert.equal(rosterProfileOf(roster, 'nobody'), null);
  assert.equal(profileIsReadOnly(rosterProfileOf(roster, 'worker-a')!), true);
  assert.equal(profileIsReadOnly(rosterProfileOf(roster, 'editor')!), false);
});

test('publish qualification: a rostered agent publishes, an unregistered one refuses, missing roster facts refuse closed', () => {
  const inRoster = validateForPublish(agentDoc, factsWith([validEntry]));
  assert.equal(inRoster.valid, true);

  const notInRoster = validateForPublish(agentDoc, factsWith([]));
  assert.equal(notInRoster.valid, false);
  if (!notInRoster.valid) {
    assert.ok(notInRoster.errors.some(error => error.includes('不在工作流执行名册内')),
      notInRoster.errors.join('; '));
    assert.ok(notInRoster.errors.some(error => error.includes('worker-a')));
  }

  const noRosterFacts = validateForPublish(agentDoc, factsWith());
  assert.equal(noRosterFacts.valid, false);
  if (!noRosterFacts.valid) {
    assert.ok(noRosterFacts.errors.some(error => error.includes('工作流执行名册不可用')),
      noRosterFacts.errors.join('; '));
  }

  // Documents without agent steps never consult the roster: the discovery-only facts stay sufficient.
  const noAgents = validateForPublish({ steps: [{ key: 'gate', kind: 'gate', payload: { gate_kind: 'approval' } }] }, factsWith());
  assert.equal(noAgents.valid, true);
  // The schema's own report still stands beside the roster one (both errors, one refusal).
  const both = validateForPublish(
    { steps: [{ key: 'step', kind: 'agent', payload: { agent: 'ghost', instruction: '做' } }] },
    { agents: [], mcpServers: [], roster: [validEntry] },
  );
  assert.equal(both.valid, false);
  if (!both.valid) assert.ok(both.errors.some(error => error.includes('已发现清单')));
});

test('the designer publish transaction refuses an unregistered agent and lands no row (D4 double-write)', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-roster-publish-'));
  try {
    mkdirSync(join(dir, 'repo'), { recursive: true });
    const database = new WorkbenchDatabase({ dataDirectory: dir });
    const draft = database.workflowDesigner.createDraft({
      name: 'roster-flow', source: 'blank', actor: 'alice',
      document: { steps: [{ key: 'step', kind: 'agent', payload: { agent: 'worker-a', instruction: '做' } }] },
    });
    const definitionsBefore = database.connection
      .prepare('SELECT COUNT(*) AS n FROM workflow_definitions').get() as { n: number };
    assert.throws(
      () => database.workflowDesigner.publish(draft.id, 'alice', { facts: factsWith([]) }),
      (error: unknown) => error instanceof WorkflowDefinitionInvalidError &&
        error.errors.some(message => message.includes('不在工作流执行名册内')),
    );
    const definitionsAfter = database.connection
      .prepare('SELECT COUNT(*) AS n FROM workflow_definitions').get() as { n: number };
    assert.equal(definitionsAfter.n, definitionsBefore.n, 'the refusal landed no definition row');
    assert.equal(database.workflowDesigner.publishedPointer('roster-flow'), null, 'and no pointer row');

    // The same bytes publish once the roster registers the agent.
    const published = database.workflowDesigner.publish(draft.id, 'alice', { facts: factsWith([validEntry]) });
    assert.equal(published.replayed, false);
    assert.ok(published.definition.id);
    database.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the agent authorization gate: a marked row, a frozen evidence event, and an approval that resumes', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wb-roster-gate-'));
  try {
    const database = new WorkbenchDatabase({ dataDirectory: dir });
    const cmdb = database.projects.create({ slug: 'cmdb', name: 'CMDB', repoRoot: '/tmp/cmdb' });
    const requirement = database.requirements.create({
      requirementKey: 'REQ-943',
      content: {
        title: '具名执行授权门', background: '', goal: '', scope: '', priority: 'high', risk: '高',
        environment: '', acceptanceCriteria: [{ id: 'AC-1', text: 'a' }],
      },
      actor: 'alice', summary: '初稿',
    });
    const versionId = database.requirements.versions(requirement.id).at(-1)!.id;
    const itemId = 'f4f4f4f1-0000-4000-8000-000000000001';
    database.connection.prepare(`
      INSERT INTO work_items(id, project_id, requirement_version_id, external_key, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, 'req-43-gate', '{}', ?, ?)
    `).run(itemId, cmdb.id, versionId, new Date().toISOString(), new Date().toISOString());
    const definition = database.workflows.createDefinition('gate-flow', {
      steps: [
        { key: 'agent-step', kind: 'agent', payload: { agent: 'worker-a', instruction: '做' } },
        { key: 'after', kind: 'review', dependsOn: ['agent-step'] },
      ],
    }).definition;
    const { run } = database.workflows.createRun(definition.id, itemId);
    database.workflows.startStep(run.id, 'agent-step');
    assert.equal(database.workflows.approvedGateApprovalOf(run.id, 'agent-step'), null);
    const evidence = {
      gate: AGENT_GATE_KIND, agent: 'worker-a', allowedTools: ['read', 'edit'],
      worktreeRequired: true, readonly_profile: false, basis: 'profile 超出只读面',
    };
    const requested = database.workflows.requestGateApproval(run.id, 'agent-step', {
      gateKind: AGENT_GATE_KIND, evidence,
    });
    const row = database.workflows.listApprovals({ runId: run.id }).approvals[0]!;
    assert.equal(row.id, requested.approvalId);
    assert.equal(row.gate_kind, AGENT_GATE_KIND);
    assert.equal(row.decision, 'requested');
    // The audit event carries the approval link and the frozen agent identity beside the step key.
    const requestedEvent = database.workflows.detail(run.id)!.events
      .find(event => event.event_type === 'gate_requested')!;
    assert.deepEqual(requestedEvent.payload, { key: 'agent-step', approval: row.id, ...evidence });

    // A plain gate's event stays exactly what it always was: no evidence, no extra fields.
    const plainDefinition = database.workflows.createDefinition('plain-gate-flow', {
      steps: [{ key: 'gate', kind: 'gate', payload: { gate_kind: 'approval' } }],
    }).definition;
    const plainRun = database.workflows.createRun(plainDefinition.id, itemId).run;
    database.workflows.startStep(plainRun.id, 'gate');
    database.workflows.requestGateApproval(plainRun.id, 'gate');
    const plainEvent = database.workflows.detail(plainRun.id)!.events
      .find(event => event.event_type === 'gate_requested')!;
    assert.deepEqual(plainEvent.payload, { key: 'gate' });
    assert.equal(database.workflows.listApprovals({ runId: plainRun.id }).approvals[0]!.gate_kind, 'approval');

    // The resume approval: the step returns to running — the delegation chain's door, not a settlement.
    const receipt: Parameters<typeof database.workflows.decideGateApproval>[3] = {
      verified: true, event: 'approve_requirement', actor: 'bob', issue_number: 943,
      proof: 'HULANE_APPROVAL approve_requirement REQ-943 revision=1',
      source: 'hulane_mcp', summary: '核验通道回执（测试）',
    };
    database.workflows.decideGateApproval(run.id, 'agent-step', 'approved', receipt, { onApprove: 'resume' });
    assert.equal(database.workflows.step(run.id, 'agent-step').status, 'running');
    assert.equal(database.workflows.findRun(run.id)!.status, 'running');
    const approved = database.workflows.approvedGateApprovalOf(run.id, 'agent-step');
    assert.ok(approved, 'the approved row is the replay anchor');
    assert.equal(approved!.decision, 'approved');
    assert.equal(approved!.verified_by, 'bob');

    // The default settle approval is untouched: a plain gate's approval completes its step.
    const plainReceipt = { ...receipt, event: 'approve_requirement' };
    database.workflows.decideGateApproval(plainRun.id, 'gate', 'approved', plainReceipt);
    assert.equal(database.workflows.step(plainRun.id, 'gate').status, 'succeeded');
    database.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
