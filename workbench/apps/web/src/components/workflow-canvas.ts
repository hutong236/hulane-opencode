/**
 * The workflow designer's canvas ⇄ document conversion of REQ-27 (WB-027 CP2): pure functions only, no
 * fetch, no storage, no rendering. A draft document's steps become the canvas model — one node per step,
 * one in-edge per dependsOn entry — and the canvas model converts back without losing any of the five
 * step fields (key / kind / dependsOn / timeoutMs / payload). Layout coordinates live in the draft
 * document only and are stripped from the publish-ready bytes (the publish canonicalization stores the
 * validated steps alone). Dependency cycles are rejected with the exact error the server's
 * `validateWorkflowDefinition` produces for the same document — the message format and the DFS walk here
 * mirror `workbench/packages/database/src/workflow-schema.ts` line for line, and the test suite asserts
 * the strings are identical.
 */

import { STEP_KIND_GROUPS, WORKFLOW_STEP_KINDS, type WorkflowStepKind } from './workflow-kinds.js';

/** One step of a draft document, exactly the five fields the engine's schema knows. */
export interface WorkflowStepInput {
  key: string;
  kind: string;
  /** The keys this step waits for. Present stays present (even empty) so an unmodified document
   * round-trips byte-faithfully — the publish canonicalization keeps an explicit empty array too. */
  dependsOn?: readonly string[];
  timeoutMs?: number;
  payload?: Record<string, unknown>;
}

/** A draft document: the steps plus the optional canvas layout, which never reaches published bytes. */
export interface WorkflowDocumentInput {
  steps: readonly WorkflowStepInput[];
  /** Canvas coordinates keyed by step key; designer-only, stripped on publish. */
  layout?: Readonly<Record<string, { x: number; y: number }>>;
}

/** One canvas node: the step's five fields plus its position. */
export interface CanvasNodeModel {
  key: string;
  kind: string;
  dependsOn?: readonly string[];
  timeoutMs?: number;
  payload?: Record<string, unknown>;
  x: number;
  y: number;
}

/** One canvas edge: `target` waits for `source` (an entry of target's dependsOn). */
export interface CanvasEdgeModel {
  id: string;
  source: string;
  target: string;
}

export interface CanvasModel {
  nodes: CanvasNodeModel[];
  edges: CanvasEdgeModel[];
}

/** The step key contract the engine's schema enforces; the canvas refuses anything else up front. */
export const STEP_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The step-count ceiling the engine's schema enforces (50); the canvas palette disables beyond it. */
export const MAX_CANVAS_STEPS = 50;

/* ------------------------------ cycle detection ----------------------------- */

/**
 * The first dependency-cycle error of the given steps, in the server's exact wording, or null. The DFS
 * below is a line-for-line mirror of the schema validator's cycle walk (same visiting/done sets, same
 * path building, same message), so the canvas rejection and the publish rejection carry one string.
 */
export function dependencyCycleError(
  steps: ReadonlyArray<{ key: string; dependsOn?: readonly string[] }>,
): string | null {
  const done = new Set<string>();
  const visiting = new Set<string>();
  const errors: string[] = [];
  const visit = (key: string, path: readonly string[]): void => {
    if (done.has(key) || visiting.has(key)) {
      if (visiting.has(key)) errors.push(`a dependency cycle runs through ${[...path, key].join(' → ')}`);
      return;
    }
    visiting.add(key);
    const step = steps.find(candidate => candidate.key === key);
    if (step === undefined) return; // a dangling reference is the schema validator's error, not a cycle
    for (const dependency of step.dependsOn ?? []) visit(dependency, [...path, key]);
    visiting.delete(key);
    done.add(key);
  };
  for (const step of steps) visit(step.key, []);
  return errors.length > 0 ? errors[0]! : null;
}

/* --------------------------- document ⇄ canvas model ------------------------- */

/** The fallback layout: one topological column per depth level, rows in input order. */
export function topologicalLayout(
  steps: ReadonlyArray<{ key: string; dependsOn?: readonly string[] }>,
): Record<string, { x: number; y: number }> {
  const depthOf = new Map<string, number>();
  const depth = (key: string, seen: Set<string>): number => {
    if (depthOf.has(key)) return depthOf.get(key)!;
    if (seen.has(key)) return 0; // a cycle never reaches layout: the schema refuses it first
    seen.add(key);
    const step = steps.find(candidate => candidate.key === key);
    const value = step === undefined || step.dependsOn === undefined || step.dependsOn.length === 0
      ? 0
      : Math.max(...step.dependsOn.map(dependency => depth(dependency, seen) + 1));
    depthOf.set(key, value);
    return value;
  };
  const rows = new Map<number, number>();
  const layout: Record<string, { x: number; y: number }> = {};
  for (const step of steps) {
    const column = depth(step.key, new Set());
    const row = rows.get(column) ?? 0;
    rows.set(column, row + 1);
    layout[step.key] = { x: 40 + column * 300, y: 40 + row * 150 };
  }
  return layout;
}

/** Reads a draft document into the canvas: nodes carry the five fields and their position, and each
 * dependsOn entry becomes one in-edge. Dangling dependsOn entries (the schema validator's error, a
 * half-written draft may hold them) render as nodes alone — the preview and publish report them. */
export function stepsToCanvas(document: WorkflowDocumentInput): CanvasModel {
  const layout = { ...topologicalLayout(document.steps), ...(document.layout ?? {}) };
  const keys = new Set(document.steps.map(step => step.key));
  const nodes: CanvasNodeModel[] = document.steps.map(step => ({
    key: step.key,
    kind: step.kind,
    ...(step.dependsOn === undefined ? {} : { dependsOn: [...step.dependsOn] }),
    ...(step.timeoutMs === undefined ? {} : { timeoutMs: step.timeoutMs }),
    ...(step.payload === undefined ? {} : { payload: { ...step.payload } }),
    x: layout[step.key]?.x ?? 40,
    y: layout[step.key]?.y ?? 40,
  }));
  const edges: CanvasEdgeModel[] = [];
  for (const step of document.steps) {
    for (const dependency of step.dependsOn ?? []) {
      // An edge needs both ends; the dangling case is the preview's itemized error, not a broken edge.
      if (!keys.has(dependency)) continue;
      edges.push({ id: `e-${dependency}-${step.key}`, source: dependency, target: step.key });
    }
  }
  return { nodes, edges };
}

/** Writes the canvas back into a draft document: the five fields verbatim plus the layout the canvas
 * holds. An unmodified round trip reproduces the loaded document exactly (the layout included). */
export function canvasToSteps(
  nodes: ReadonlyArray<Omit<CanvasNodeModel, 'x' | 'y'> & { x: number; y: number }>,
): WorkflowDocumentInput {
  const steps: WorkflowStepInput[] = nodes.map(node => ({
    key: node.key,
    kind: node.kind,
    ...(node.dependsOn === undefined ? {} : { dependsOn: [...node.dependsOn] }),
    ...(node.timeoutMs === undefined ? {} : { timeoutMs: node.timeoutMs }),
    ...(node.payload === undefined ? {} : { payload: { ...node.payload } }),
  }));
  const layout: Record<string, { x: number; y: number }> = {};
  for (const node of nodes) layout[node.key] = { x: node.x, y: node.y };
  return { steps, layout };
}

/** The publish-ready bytes of a draft document: the steps alone — layout coordinates never travel. */
export function publishableDocument(document: WorkflowDocumentInput): { steps: WorkflowStepInput[] } {
  return { steps: document.steps.map(step => ({
    key: step.key,
    kind: step.kind,
    ...(step.dependsOn === undefined ? {} : { dependsOn: [...step.dependsOn] }),
    ...(step.timeoutMs === undefined ? {} : { timeoutMs: step.timeoutMs }),
    ...(step.payload === undefined ? {} : { payload: { ...step.payload } }),
  })) };
}

/* ------------------------------ document edits ------------------------------- */

export type DocumentEditResult =
  | { ok: true; document: WorkflowDocumentInput }
  | { ok: false; error: string };

/** Adds a step, refusing the shape the schema refuses (key format, duplicates, the 50-step ceiling). */
export function addStep(document: WorkflowDocumentInput, step: WorkflowStepInput): DocumentEditResult {
  if (document.steps.length >= MAX_CANVAS_STEPS) {
    return { ok: false, error: `steps is an array of 1–${MAX_CANVAS_STEPS} steps` };
  }
  if (typeof step.key !== 'string' || !STEP_KEY_PATTERN.test(step.key)) {
    return { ok: false, error: `a step key is 1–64 lowercase letters, digits or dashes: ${JSON.stringify(step.key)}` };
  }
  if (document.steps.some(existing => existing.key === step.key)) {
    return { ok: false, error: `${step.key}: duplicate step key` };
  }
  if (!(WORKFLOW_STEP_KINDS as readonly string[]).includes(step.kind)) {
    return { ok: false, error: `${step.key}: kind is one of ${WORKFLOW_STEP_KINDS.join(', ')}` };
  }
  return { ok: true, document: { ...document, steps: [...document.steps, { ...step }] } };
}

/** Removes a step and every dependency that named it (both directions), keeping the rest verbatim. */
export function removeStep(document: WorkflowDocumentInput, key: string): DocumentEditResult {
  if (!document.steps.some(step => step.key === key)) {
    return { ok: false, error: `${key}: unknown step` };
  }
  const steps = document.steps
    .filter(step => step.key !== key)
    .map(step => {
      if (step.dependsOn === undefined || !step.dependsOn.includes(key)) return step;
      return { ...step, dependsOn: step.dependsOn.filter(entry => entry !== key) };
    });
  const layout = { ...(document.layout ?? {}) };
  delete layout[key];
  return { ok: true, document: { steps, ...(Object.keys(layout).length === 0 ? {} : { layout }) } };
}

/** Renames a step key (the sidebar's key field), rewiring every dependency that named it. */
export function renameStep(document: WorkflowDocumentInput, from: string, to: string): DocumentEditResult {
  if (from === to) return { ok: true, document };
  if (typeof to !== 'string' || !STEP_KEY_PATTERN.test(to)) {
    return { ok: false, error: `a step key is 1–64 lowercase letters, digits or dashes: ${JSON.stringify(to)}` };
  }
  if (document.steps.some(step => step.key === to)) {
    return { ok: false, error: `${to}: duplicate step key` };
  }
  if (!document.steps.some(step => step.key === from)) {
    return { ok: false, error: `${from}: unknown step` };
  }
  const steps = document.steps.map(step => {
    const key = step.key === from ? to : step.key;
    if (step.dependsOn === undefined || !step.dependsOn.includes(from)) return { ...step, key };
    return { ...step, key, dependsOn: step.dependsOn.map(entry => (entry === from ? to : entry)) };
  });
  const layout = document.layout === undefined ? undefined
    : Object.fromEntries(Object.entries(document.layout).map(([key, value]) => [key === from ? to : key, value]));
  return { ok: true, document: { steps, ...(layout === undefined ? {} : { layout }) } };
}

/** The keys reachable from `from` through dependsOn edges: everything `from` waits for, transitively. */
function reachableFrom(
  steps: ReadonlyArray<{ key: string; dependsOn?: readonly string[] }>, from: string,
): Set<string> {
  const seen = new Set<string>();
  const visit = (key: string): void => {
    const step = steps.find(candidate => candidate.key === key);
    if (step === undefined) return;
    for (const dependency of step.dependsOn ?? []) {
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      visit(dependency);
    }
  };
  visit(from);
  return seen;
}

/** The connect attempt of the canvas: `target` gains `source` in its dependsOn. A cycle refuses the
 * edge with the server's exact error string, and the document comes back untouched. */
export function connect(
  document: WorkflowDocumentInput, source: string, target: string,
): DocumentEditResult {
  const targetStep = document.steps.find(step => step.key === target);
  if (targetStep === undefined) return { ok: false, error: `${target}: unknown step` };
  if (!document.steps.some(step => step.key === source)) return { ok: false, error: `${source}: unknown step` };
  if (source === target) return { ok: false, error: `${target}: a step cannot depend on itself` };
  if ((targetStep.dependsOn ?? []).includes(source)) return { ok: false, error: `${target}: duplicate dependency` };
  // The would-be document decides: the cycle walk over it produces the same string the publish
  // validation would produce for the same bytes.
  const wouldBe = document.steps.map(step => (step.key === target
    ? { ...step, dependsOn: [...(step.dependsOn ?? []), source] }
    : step));
  const cycle = dependencyCycleError(wouldBe);
  if (cycle !== null) return { ok: false, error: cycle };
  return { ok: true, document: { ...document, steps: wouldBe } };
}

/** Removes one dependency edge; a step whose dependsOn was present keeps it present (even empty). */
export function disconnect(
  document: WorkflowDocumentInput, source: string, target: string,
): DocumentEditResult {
  const targetStep = document.steps.find(step => step.key === target);
  if (targetStep === undefined || targetStep.dependsOn === undefined ||
      !targetStep.dependsOn.includes(source)) {
    return { ok: false, error: `${target}: dependency ${source} does not exist` };
  }
  const steps = document.steps.map(step => (step.key === target
    ? { ...step, dependsOn: step.dependsOn!.filter(entry => entry !== source) }
    : step));
  return { ok: true, document: { ...document, steps } };
}

/* ------------------------------ sidebar helpers ------------------------------ */

export interface DependsOnCandidate {
  key: string;
  kind: WorkflowStepKind;
  /** Self and every step the node (transitively) waits through would close a cycle: the checkbox is
   * disabled, the keyboard-equivalent refusal of the canvas edge rejection. */
  disabled: boolean;
  disabledReason: string;
  connected: boolean;
}

/** The dependsOn checkbox candidates of one node: every other step, cycle-closing ones disabled.
 * A candidate closes a cycle exactly when it already waits for the node transitively — the checkbox
 * is the keyboard-equivalent refusal of the canvas edge rejection. */
export function dependsOnCandidates(
  document: WorkflowDocumentInput, key: string,
): DependsOnCandidate[] {
  const step = document.steps.find(candidate => candidate.key === key);
  if (step === undefined) return [];
  const connected = new Set(step.dependsOn ?? []);
  return document.steps
    .filter(candidate => candidate.key !== key)
    .map(candidate => {
      const disabled = reachableFrom(document.steps, candidate.key).has(key);
      return {
        key: candidate.key,
        kind: candidate.kind as WorkflowStepKind,
        disabled,
        disabledReason: disabled ? '选择会形成依赖环' : '',
        connected: connected.has(candidate.key),
      };
    });
}

/* ------------------------------- simulated run ------------------------------- */

/**
 * The zero-write simulated advance of the preview drawer: the same Kahn walk the publish validation's
 * topological order uses (readyStepKeys semantics), annotated per step. Nothing here touches storage —
 * it is a presentation over the document the drawer already holds.
 */
export type AdvanceTone =
  | 'delegate' | 'collab' | 'exec' | 'gate' | 'condition' | 'readonly-agent' | 'validate' | 'no-executor';

export interface AdvanceAnnotation {
  key: string;
  kind: string;
  tone: AdvanceTone;
  /** The honest note the drawer renders beside the step. */
  note: string;
}

export interface SimulatedAdvance {
  order: string[];
  timeline: AdvanceAnnotation[];
  /** The first gate the run would stop at, if any. */
  stopsAtGate: string | null;
  /** The first step that would fail the run closed (no executor yet), if any. */
  failsClosedAt: string | null;
}

const payloadText = (payload: Record<string, unknown> | undefined, field: string): string =>
  (payload !== undefined && typeof payload[field] === 'string' ? payload[field] as string : '');

/** The annotation of one step, honest about what the engine can and cannot do with it today. */
function annotate(step: { key: string; kind: string; payload?: Record<string, unknown> }): AdvanceAnnotation {
  const base = { key: step.key, kind: step.kind };
  if (step.kind === 'gate') {
    const gateKind = payloadText(step.payload, 'gate_kind') || '未配置';
    return { ...base, tone: 'gate', note: `门禁停等：等待人工${gateKind === 'verification' ? '核验' : '审批'}（${gateKind}）` };
  }
  if (step.kind === 'condition') {
    const target = step.payload !== undefined &&
      (step.payload as { skip_when?: { step?: unknown } }).skip_when !== undefined
      ? `命中 skip_when 则跳过（观察 ${(step.payload as { skip_when?: { step?: unknown } }).skip_when?.step}）`
      : '条件表达式评估，命中则跳过';
    return { ...base, tone: 'condition', note: `条件评估：${target}` };
  }
  if (step.kind === 'agent') {
    // REQ-37 (D6 收窄): agent steps have an executor since CP3 — the annotation says so honestly. The
    // executor is always the proven read-only agent (D1=a); the named agent is never executed.
    const named = payloadText(step.payload, 'agent');
    const instructed = payloadText(step.payload, 'instruction') !== '';
    return instructed
      ? { ...base, tone: 'readonly-agent', note: `将以只读代理执行（${named}）：委托只读代理作业并回填结算` }
      : { ...base, tone: 'collab', note: `记录态结算（${named}）：无指令，不入队作业` };
  }
  if (step.kind === 'mcp') {
    // REQ-37 (D6 收窄): mcp steps validate against the host's own read-only status list — no business tool,
    // no process; a host that is not held (or an entry that is not connected) fails closed.
    const named = payloadText(step.payload, 'server');
    return {
      ...base, tone: 'validate',
      note: `将以校验型执行（${named}）：只读宿主状态列表，未持有或非 connected 失败关闭`,
    };
  }
  if (step.kind === 'project_task') {
    const named = payloadText(step.payload, 'project');
    return {
      ...base, tone: 'no-executor',
      note: `暂无执行器${named === '' ? '' : `（${named}）`}：推进到此将失败关闭`,
    };
  }
  if (step.kind === 'intake' || step.kind === 'design' || step.kind === 'review') {
    const instructed = payloadText(step.payload, 'instruction') !== '';
    return instructed
      ? { ...base, tone: 'delegate', note: '委托 opencode 作业：入队真实执行作业并回填结算' }
      : { ...base, tone: 'collab', note: '记录态结算：无指令，不入队作业' };
  }
  if (step.kind === 'code' || step.kind === 'test') {
    return { ...base, tone: 'exec', note: `执行命令：${payloadText(step.payload, 'command') || '（未配置）'}` };
  }
  return { ...base, tone: 'collab', note: '记录态结算：协作步骤按载荷记录' };
}

/** The simulated advance: the topological order plus per-step annotations, all zero-write. */
export function simulateAdvance(
  steps: ReadonlyArray<{ key: string; kind: string; dependsOn?: readonly string[]; payload?: Record<string, unknown> }>,
): SimulatedAdvance {
  // The Kahn walk of the publish validation's topologicalOrder, over pending states.
  const states = steps.map(step => ({ key: step.key, dependsOn: step.dependsOn ?? [], state: 'pending' }));
  const order: string[] = [];
  while (order.length < states.length) {
    const ready = states
      .filter(state => state.state === 'pending')
      .filter(state => state.dependsOn.every(dependency => {
        const upstream = states.find(candidate => candidate.key === dependency);
        return upstream === undefined || upstream.state === 'succeeded' || upstream.state === 'skipped';
      }))
      .map(state => state.key);
    if (ready.length === 0) break;
    for (const key of ready) {
      order.push(key);
      const state = states.find(candidate => candidate.key === key);
      if (state !== undefined) state.state = 'succeeded';
    }
  }
  const byKey = new Map(steps.map(step => [step.key, step] as const));
  const timeline = order
    .map(key => byKey.get(key))
    .filter((step): step is { key: string; kind: string; dependsOn?: readonly string[]; payload?: Record<string, unknown> } => step !== undefined)
    .map(step => annotate(step));
  return {
    order,
    timeline,
    stopsAtGate: timeline.find(entry => entry.tone === 'gate')?.key ?? null,
    failsClosedAt: timeline.find(entry => entry.tone === 'no-executor')?.key ?? null,
  };
}

/* ------------------------------ node view model ------------------------------ */

export interface WorkflowNodeViewModel {
  key: string;
  kind: WorkflowStepKind;
  /** The designer's five groups; each carries its token class and its palette label. */
  group: (typeof STEP_KIND_GROUPS)[number];
  title: string;
  icon: string;
  /** The honest badge: agent 只读代理, mcp 校验执行, project_task 暂无执行器; delegate kinds a 委托 dot. */
  badge: string | null;
  /** The mono payload summary line under the title. */
  summary: string;
  /** Number of dependencies this node waits for. */
  dependencyCount: number;
  ariaLabel: string;
}

const truncate = (text: string, width: number): string =>
  text.length <= width ? text : `${text.slice(0, width)}…`;

/** Builds the node card's view model: the design.md §4 mapping (group, badge, summary, aria). */
export function nodeViewModel(step: {
  key: string; kind: string; dependsOn?: readonly string[]; payload?: Record<string, unknown>;
}, options: { invalid?: boolean } = {}): WorkflowNodeViewModel {
  const kind = (WORKFLOW_STEP_KINDS as readonly string[]).includes(step.kind)
    ? step.kind as WorkflowStepKind : 'intake';
  const group = STEP_KIND_GROUPS.find(candidate => candidate.kinds.includes(kind)) ?? STEP_KIND_GROUPS[0]!;
  const payload = step.payload;
  const text = (field: string): string => payload !== undefined && typeof payload[field] === 'string' ? payload[field] as string : '';
  const dependencyCount = (step.dependsOn ?? []).length;
  let badge: string | null = null;
  let summary = `依赖 ${dependencyCount}`;
  if (group.id === 'delegate') {
    badge = text('instruction') !== '' ? '委托' : null;
    summary += ` · ${text('instruction') !== '' ? '指令已配置' : '指令未配置'}`;
  } else if (group.id === 'collab') {
    summary += ' · 协作步 · 记录态';
  } else if (kind === 'code' || kind === 'test') {
    const command = text('command');
    summary += ` · ${command === '' ? '命令未配置' : truncate(command, 18)}`;
  } else if (kind === 'gate') {
    summary += ` · ${text('gate_kind') === 'verification' ? '核验门禁' : text('gate_kind') === 'approval' ? '审批门禁' : '门禁未配置'}`;
  } else if (kind === 'condition') {
    const skipWhen = payload !== undefined ? (payload as { skip_when?: { step?: unknown } }).skip_when : undefined;
    summary += ` · ${skipWhen !== undefined && typeof skipWhen.step === 'string' ? `跳过观察 ${skipWhen.step}` : '表达式评估'}`;
  } else if (kind === 'agent') {
    // REQ-37 (D6 收窄): agent steps run — always through the proven read-only agent (D1=a), so the badge
    // says what will execute rather than pretending no executor exists.
    badge = '只读代理';
    summary += ` · agent ${truncate(text('agent'), 16)}`;
  } else if (kind === 'mcp') {
    badge = '校验执行';
    summary += ` · server ${truncate(text('server'), 16)}`;
  } else if (kind === 'project_task') {
    badge = '暂无执行器';
    summary += ` · project ${truncate(text('project'), 16)}`;
  }
  const title = group.titleOf(kind);
  const honest = badge === null ? '' : `，${badge}`;
  return {
    key: step.key, kind, group, title,
    icon: group.iconOf(kind),
    badge,
    summary,
    dependencyCount,
    ariaLabel: `${title} ${step.key}，${kind}，依赖 ${dependencyCount} 项${honest}${options.invalid === true ? '，校验错误' : ''}`,
  };
}

export interface WorkflowEdgeViewModel {
  id: string;
  source: string;
  target: string;
  /** The connect attempt that was refused renders as the dashed red edge for its 2.6 s lifetime. */
  rejected: boolean;
  ariaLabel: string;
}

/** The edge view model: honest labels for the accessibility tree, the rejection flag included. */
export function edgeViewModel(edge: { id: string; source: string; target: string }, rejected = false): WorkflowEdgeViewModel {
  return {
    ...edge,
    rejected,
    ariaLabel: rejected
      ? `被拒绝的连线 ${edge.source} → ${edge.target}：会形成依赖环`
      : `依赖连线 ${edge.target} 依赖于 ${edge.source}`,
  };
}

export { STEP_KIND_GROUPS, WORKFLOW_STEP_KINDS };
export type { WorkflowStepKind };
