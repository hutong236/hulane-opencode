import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  // The server-side validators the canvas must stay in lockstep with: the cycle error and the advance
  // order here are the real publish-validation functions, imported from the database package's source,
  // so the assertion "same source" is a string/sequence equality, not a paraphrase.
  validateWorkflowDefinition, readyStepKeys,
} from '../../../packages/database/src/workflow-schema.js';
import { validateForPublish } from '../../../packages/database/src/workflow-publish.js';
import {
  MAX_CANVAS_STEPS, addStep, canvasToSteps, connect, dependsOnCandidates, disconnect,
  dependencyCycleError, edgeViewModel, nodeViewModel, publishableDocument, removeStep, renameStep,
  simulateAdvance, stepsToCanvas, type WorkflowDocumentInput,
} from '../src/components/workflow-canvas.js';

/**
 * The REQ-27 (WB-027 CP2) canvas ⇄ document conversion suite: the five-field round trip, the cycle
 * rejection with the exact server error string, the layout-stripped publish bytes, the 50-step ceiling,
 * and the zero-write simulated advance. Empty graph / single chain / branch / join / cycle / cap are all
 * covered, per the approved acceptance criteria.
 */

const CHAIN: WorkflowDocumentInput = {
  steps: [
    { key: 'a', kind: 'intake' },
    { key: 'b', kind: 'gate', dependsOn: ['a'], payload: { gate_kind: 'approval' } },
    { key: 'c', kind: 'test', dependsOn: ['b'], timeoutMs: 30_000, payload: { command: 'node --version' } },
  ],
};

const FORK_JOIN: WorkflowDocumentInput = {
  steps: [
    { key: 'a', kind: 'intake' },
    { key: 'b', kind: 'design', dependsOn: ['a'], payload: { instruction: '设计' } },
    { key: 'c', kind: 'code', dependsOn: ['a'], payload: { command: 'make' } },
    { key: 'd', kind: 'review', dependsOn: ['b', 'c'], payload: { instruction: '评审' } },
  ],
};

const fullFiveFields = (): WorkflowDocumentInput => ({
  steps: [
    { key: 'solo', kind: 'agent', dependsOn: ['root'], timeoutMs: 123_456,
      payload: { agent: 'worker-a', instruction: '分析' } },
    { key: 'root', kind: 'gate', payload: { gate_kind: 'verification' } },
  ],
  layout: { solo: { x: 300, y: 20 }, root: { x: 40, y: 20 } },
});

test('empty graph converts to an empty canvas and back', () => {
  const canvas = stepsToCanvas({ steps: [] });
  assert.deepEqual(canvas, { nodes: [], edges: [] });
  const back = canvasToSteps(canvas.nodes);
  assert.deepEqual(back.steps, []);
  assert.deepEqual(back.layout, {});
});

test('single chain renders nodes and dependsOn in-edges', () => {
  const canvas = stepsToCanvas(CHAIN);
  assert.equal(canvas.nodes.length, 3);
  assert.deepEqual(canvas.edges.map(edge => `${edge.source}->${edge.target}`),
    ['a->b', 'b->c']);
  // The topological fallback layout walks columns left to right.
  assert.deepEqual(canvas.nodes.map(node => node.x), [40, 340, 640]);
});

test('branch and join keep every dependency as an in-edge', () => {
  const canvas = stepsToCanvas(FORK_JOIN);
  assert.equal(canvas.edges.length, 4);
  const join = canvas.edges.filter(edge => edge.target === 'd');
  assert.deepEqual(join.map(edge => edge.source).sort(), ['b', 'c']);
});

test('five-field round trip is lossless for a document with every field set', () => {
  const original = fullFiveFields();
  const canvas = stepsToCanvas(original);
  const back = canvasToSteps(canvas.nodes);
  // The five fields match field for field (deep-equal, order included), and the layout survives too.
  assert.deepEqual(back.steps.map(({ key, kind, dependsOn, timeoutMs, payload }) => ({ key, kind, dependsOn, timeoutMs, payload })),
    original.steps.map(({ key, kind, dependsOn, timeoutMs, payload }) => ({ key, kind, dependsOn, timeoutMs, payload })));
  assert.deepEqual(back.layout, original.layout);
  // The reverse also holds: an explicit empty dependsOn stays present, an absent one stays absent.
  const withEmpty = stepsToCanvas({ steps: [{ key: 'x', kind: 'worktree', dependsOn: [] }] });
  assert.deepEqual(canvasToSteps(withEmpty.nodes).steps, [{ key: 'x', kind: 'worktree', dependsOn: [] }]);
});

test('publish-ready bytes carry the steps alone: no layout field ever travels', () => {
  const original = fullFiveFields();
  const publishable = publishableDocument(original);
  assert.deepEqual(Object.keys(publishable), ['steps']);
  assert.deepEqual(publishable.steps, original.steps);
  // And the server validator accepts those bytes as-is.
  assert.equal(validateWorkflowDefinition(publishable).valid, true);
});

test('a cycle is rejected with the exact publish-validation error string', () => {
  // b already depends on a; connecting a ← b closes a → b → a.
  const result = connect(CHAIN, 'b', 'a');
  assert.equal(result.ok, false);
  const wouldBe = {
    steps: CHAIN.steps.map(step => (step.key === 'a'
      ? { ...step, dependsOn: ['b'] } : step)),
  };
  const server = validateWorkflowDefinition(wouldBe);
  assert.equal(server.valid, false);
  const cycleError = server.errors.find(error => error.startsWith('a dependency cycle runs through'));
  assert.ok(cycleError !== undefined);
  // Same source: the canvas rejection and the publish validation name the same cycle, character for character.
  assert.equal(result.error, cycleError);
  assert.equal(dependencyCycleError(wouldBe.steps), cycleError);
});

test('a longer cycle (through a join) is rejected with the server string too', () => {
  const doc: WorkflowDocumentInput = {
    steps: [
      { key: 'a', kind: 'intake' },
      { key: 'b', kind: 'design', dependsOn: ['a'] },
      { key: 'c', kind: 'review', dependsOn: ['b'] },
      { key: 'd', kind: 'worktree', dependsOn: ['b'] },
    ],
  };
  // c ← a closes a → b → c → a.
  const result = connect(doc, 'c', 'a');
  assert.equal(result.ok, false);
  const wouldBe = { steps: doc.steps.map(step => (step.key === 'a'
    ? { ...step, dependsOn: ['c'] } : step)) };
  const server = validateWorkflowDefinition(wouldBe);
  assert.equal(server.valid, false);
  assert.equal(result.error,
    server.errors.find(error => error.startsWith('a dependency cycle runs through')));
});

test('self-dependency, unknown keys and duplicates are refused like the schema refuses them', () => {
  assert.equal(connect(CHAIN, 'a', 'a').ok, false);
  assert.equal(connect(CHAIN, 'a', 'a').error, 'a: a step cannot depend on itself');
  assert.equal(connect(CHAIN, 'ghost', 'a').error, 'ghost: unknown step');
  assert.equal(connect(CHAIN, 'a', 'ghost').error, 'ghost: unknown step');
  assert.equal(connect(FORK_JOIN, 'a', 'b').error, 'b: duplicate dependency');
  // The refused edge leaves the document untouched.
  const before = structuredClone(CHAIN);
  const refused = connect(CHAIN, 'b', 'a');
  if (!refused.ok) assert.deepEqual(CHAIN, before);
});

test('disconnect removes one dependency and keeps an explicit empty dependsOn present', () => {
  const result = disconnect(FORK_JOIN, 'b', 'd');
  assert.equal(result.ok, true);
  if (result.ok) {
    const join = result.document.steps.find(step => step.key === 'd');
    assert.deepEqual(join?.dependsOn, ['c']);
  }
  const chain = disconnect(CHAIN, 'b', 'c');
  assert.equal(chain.ok, true);
  if (chain.ok) {
    const tail = chain.document.steps.find(step => step.key === 'c');
    assert.deepEqual(tail?.dependsOn, []);
  }
});

test('step removal rewires both directions and keeps the layout of the rest', () => {
  const doc: WorkflowDocumentInput = {
    ...FORK_JOIN,
    layout: { a: { x: 1, y: 2 }, b: { x: 3, y: 4 }, c: { x: 5, y: 6 }, d: { x: 7, y: 8 } },
  };
  const result = removeStep(doc, 'b');
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.document.steps.map(step => step.key), ['a', 'c', 'd']);
    const join = result.document.steps.find(step => step.key === 'd');
    assert.deepEqual(join?.dependsOn, ['c']);
    assert.deepEqual(result.document.layout, { a: { x: 1, y: 2 }, c: { x: 5, y: 6 }, d: { x: 7, y: 8 } });
  }
  assert.equal(removeStep(doc, 'ghost').ok, false);
});

test('rename rewires the key, its dependents and the layout entry', () => {
  const result = renameStep(FORK_JOIN, 'a', 'start');
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.document.steps.find(step => step.key === 'b')?.dependsOn, ['start']);
    assert.deepEqual(result.document.steps.find(step => step.key === 'c')?.dependsOn, ['start']);
    assert.ok(result.document.steps.every(step => step.key !== 'a'));
  }
  assert.equal(renameStep(FORK_JOIN, 'a', 'B').ok, false);
  assert.equal(renameStep(FORK_JOIN, 'a', 'b').error, 'b: duplicate step key');
});

test('the palette cap mirrors the schema ceiling of 50 steps', () => {
  assert.equal(MAX_CANVAS_STEPS, 50);
  const fifty: WorkflowDocumentInput = {
    steps: Array.from({ length: 50 }, (_, index) => ({ key: `s-${index}`, kind: 'worktree' })),
  };
  const result = addStep(fifty, { key: 'one-more', kind: 'worktree' });
  assert.equal(result.ok, false);
  assert.equal(result.ok ? '' : result.error, 'steps is an array of 1–50 steps');
  // 49 steps still admit one more, and the canvas of 50 nodes validates server-side.
  const fortyNine = { steps: fifty.steps.slice(0, 49) };
  const adding = addStep(fortyNine, { key: 'one-more', kind: 'worktree' });
  assert.equal(adding.ok, true);
  assert.equal(validateWorkflowDefinition({ steps: fifty.steps }).valid, true);
});

test('addStep refuses the key/kind shapes the schema refuses, with the schema wording', () => {
  assert.equal(addStep({ steps: [] }, { key: 'BAD', kind: 'intake' }).error,
    'a step key is 1–64 lowercase letters, digits or dashes: "BAD"');
  assert.equal(addStep({ steps: [{ key: 'a', kind: 'intake' }] }, { key: 'a', kind: 'intake' }).error,
    'a: duplicate step key');
  assert.equal(addStep({ steps: [] }, { key: 'a', kind: 'teleport' }).error,
    'a: kind is one of intake, design, gate, worktree, code, test, review, pr_evidence, condition, agent, mcp, project_task');
});

test('dependsOn candidates disable exactly the cycle-closing choices (and self is absent)', () => {
  // Every other step of the fork/join waits for a transitively, so any of them as a's dependency
  // would close a cycle — all disabled, the keyboard equivalent of the canvas edge refusal.
  const candidates = dependsOnCandidates(FORK_JOIN, 'a');
  assert.deepEqual(candidates.map(candidate => [candidate.key, candidate.disabled]), [
    ['b', true], ['c', true], ['d', true],
  ]);
  const fromJoin = dependsOnCandidates(FORK_JOIN, 'd');
  // Nothing waits for d yet: a is a fresh legal candidate, b and c are already connected.
  assert.deepEqual(fromJoin.map(candidate => [candidate.key, candidate.disabled, candidate.connected]), [
    ['a', false, false], ['b', false, true], ['c', false, true],
  ]);
  assert.ok(candidates.find(candidate => candidate.key === 'b')?.disabledReason.includes('依赖环'));
  assert.deepEqual(dependsOnCandidates(FORK_JOIN, 'ghost'), []);
});

test('the simulated advance walks the same order the publish validation computes', () => {
  const fiveFieldNoExecutor = (): WorkflowDocumentInput => ({
    steps: [
      { key: 'root', kind: 'gate', payload: { gate_kind: 'verification' }, timeoutMs: 5_000 },
      { key: 'work', kind: 'test', dependsOn: ['root'], timeoutMs: 60_000, payload: { command: 'node -v' } },
    ],
  });
  for (const doc of [CHAIN, FORK_JOIN, fiveFieldNoExecutor()]) {
    const server = validateForPublish(publishableDocument(doc));
    assert.equal(server.valid, true);
    const simulated = simulateAdvance(doc.steps);
    assert.deepEqual(simulated.order, server.valid ? server.order : []);
  }
  // The ready-set semantics it reuses are readyStepKeys itself.
  const states = CHAIN.steps.map(step => ({ key: step.key, dependsOn: step.dependsOn ?? [], state: 'pending' }));
  assert.deepEqual(readyStepKeys(states), ['a']);
  // And the five-field document (with an agent step under injected facts) orders the same way too.
  // REQ-43: an agent step also needs the roster fact — the declared register of executable agents —
  // so the injected facts carry the qualification beside the discovery, exactly as the API assembles.
  const full = fullFiveFields();
  const facts = {
    agents: [{ name: 'worker-a', available: true }], mcpServers: [],
    roster: [{ agent: 'worker-a', allowedTools: ['read', 'glob', 'list'], worktreeRequired: false }],
  };
  const withFacts = validateForPublish(publishableDocument(full), facts);
  assert.equal(withFacts.valid, true);
  assert.deepEqual(simulateAdvance(full.steps).order, withFacts.valid ? withFacts.order : []);
});

test('the simulated advance annotates gates, conditions, executors and honest failures', () => {
  const doc: WorkflowDocumentInput = {
    steps: [
      { key: 'start', kind: 'intake', payload: { instruction: '跑' } },
      { key: 'decide', kind: 'condition', dependsOn: ['start'], payload: { skip_when: { step: 'start', field: 'ok', equals: 'yes' } } },
      { key: 'hold', kind: 'gate', dependsOn: ['decide'], payload: { gate_kind: 'approval' } },
      { key: 'agent', kind: 'agent', dependsOn: ['hold'], payload: { agent: 'worker-a', instruction: '看' } },
      { key: 'check', kind: 'mcp', dependsOn: ['agent'], payload: { server: 'helper' } },
      { key: 'record', kind: 'worktree', dependsOn: ['check'] },
    ],
  };
  const simulated = simulateAdvance(doc.steps);
  assert.equal(simulated.stopsAtGate, 'hold');
  // REQ-37 (D6 收窄): only project_task still fails a run closed; agent and mcp have executors now.
  assert.equal(simulated.failsClosedAt, null);
  const notes = new Map(simulated.timeline.map(entry => [entry.key, entry.note] as const));
  const tones = new Map(simulated.timeline.map(entry => [entry.key, entry.tone] as const));
  assert.ok(notes.get('hold')?.includes('门禁停等'));
  assert.ok(notes.get('decide')?.includes('skip_when'));
  assert.ok(notes.get('agent')?.includes('将以只读代理执行'));
  assert.equal(tones.get('agent'), 'readonly-agent');
  assert.ok(notes.get('check')?.includes('将以校验型执行'));
  assert.equal(tones.get('check'), 'validate');
  assert.ok(notes.get('start')?.includes('委托 opencode 作业'));
  assert.ok(notes.get('record')?.includes('记录态'));
});

test('an instructed agent annotates the read-only delegation, an uninstructed one the recorded settlement', () => {
  const annotated = simulateAdvance([
    { key: 'delegated', kind: 'agent', payload: { agent: 'worker-a', instruction: '看' } },
    { key: 'recorded', kind: 'agent', payload: { agent: 'worker-a' } },
    { key: 'closed', kind: 'project_task', payload: { project: 'cmdb' } },
  ]);
  const notes = new Map(annotated.timeline.map(entry => [entry.key, entry.note] as const));
  const tones = new Map(annotated.timeline.map(entry => [entry.key, entry.tone] as const));
  assert.ok(notes.get('delegated')?.includes('将以只读代理执行'));
  assert.equal(tones.get('delegated'), 'readonly-agent');
  assert.ok(notes.get('recorded')?.includes('记录态结算'));
  assert.ok(notes.get('recorded')?.includes('无指令'));
  // project_task keeps the honest fail-closed annotation (D3=c).
  assert.ok(notes.get('closed')?.includes('暂无执行器'));
  assert.ok(notes.get('closed')?.includes('失败关闭'));
  assert.equal(annotated.failsClosedAt, 'closed');
});

test('node view models carry the group, the honest badge and the payload summary', () => {
  const env = nodeViewModel({ key: 'a1', kind: 'agent', payload: { agent: 'worker-a' }, dependsOn: ['root'] });
  assert.equal(env.group.id, 'env');
  assert.equal(env.badge, '只读代理');
  assert.ok(env.summary.includes('worker-a'));
  assert.ok(env.ariaLabel.includes('a1'));
  assert.ok(env.ariaLabel.includes('只读代理'));

  const probe = nodeViewModel({ key: 'm1', kind: 'mcp', payload: { server: 'helper' } });
  assert.equal(probe.badge, '校验执行');
  assert.ok(probe.ariaLabel.includes('校验执行'));

  const closed = nodeViewModel({ key: 'p1', kind: 'project_task', payload: { project: 'cmdb' } });
  assert.equal(closed.badge, '暂无执行器');
  assert.ok(closed.ariaLabel.includes('暂无执行器'));

  const delegate = nodeViewModel({ key: 'd1', kind: 'intake', payload: { instruction: 'x' } });
  assert.equal(delegate.group.id, 'delegate');
  assert.equal(delegate.badge, '委托');
  const plain = nodeViewModel({ key: 'd2', kind: 'intake' });
  assert.equal(plain.badge, null);
  assert.ok(plain.summary.includes('指令未配置'));

  const gate = nodeViewModel({ key: 'g1', kind: 'gate', payload: { gate_kind: 'verification' } });
  assert.equal(gate.group.id, 'control');
  assert.ok(gate.summary.includes('核验门禁'));

  const command = nodeViewModel({ key: 'c1', kind: 'code', payload: { command: 'echo 请执行' } });
  assert.equal(command.group.id, 'exec');
  assert.ok(command.summary.includes('echo 请执行'));

  const invalid = nodeViewModel({ key: 'c1', kind: 'code', payload: { command: 'x' } }, { invalid: true });
  assert.ok(invalid.ariaLabel.includes('校验错误'));
});

test('edge view models label the dependency and the refusal honestly', () => {
  const edge = edgeViewModel({ id: 'e-a-b', source: 'a', target: 'b' });
  assert.equal(edge.ariaLabel, '依赖连线 b 依赖于 a');
  const rejected = edgeViewModel({ id: 'e-b-a', source: 'b', target: 'a' }, true);
  assert.equal(rejected.rejected, true);
  assert.ok(rejected.ariaLabel.includes('依赖环'));
});
