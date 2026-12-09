/**
 * The versioned workflow definition of WB-013: a named DAG of typed steps. Validation is pure — the repository
 * stores only what passes here, and the checksum it writes next to the canonical JSON is what a run's frozen
 * snapshot carries, so a started run always knows exactly which document it is executing.
 */

export const STEP_KINDS = [
  'intake', 'design', 'gate', 'worktree', 'code', 'test', 'review', 'pr_evidence', 'condition',
  'agent', 'mcp', 'project_task',
] as const;

/**
 * The kinds whose payload names an environment fact — an installed agent, an MCP server, a target project.
 * Publishing a definition with such a step requires the environment discovery to be available and to list the
 * named entry (REQ-31 / WB-027 CP1); the advance engine has no executor for them yet, so a run that reaches
 * one fails closed with a human-readable reason (the no-executor branch of workflow-advance).
 */
export const ENVIRONMENT_STEP_KINDS = ['agent', 'mcp', 'project_task'] as const;

export type EnvironmentStepKind = (typeof ENVIRONMENT_STEP_KINDS)[number];

export type StepKind = (typeof STEP_KINDS)[number];

/**
 * The kinds a run may delegate to a real `opencode.run` job (WB-012 CP3b): the coordination steps whose
 * payload may carry an `instruction` the engine hands the read-only agent. A step of these kinds without an
 * instruction stays on the recorded settlement — delegation is opt-in per definition, never a behavior change.
 */
export const DELEGATE_STEP_KINDS = ['intake', 'design', 'review'] as const;

export interface WorkflowStepDefinition {
  /** The DAG key: unique within the definition, lowercase letters, digits and dashes. */
  key: string;
  kind: StepKind;
  /** The keys this step waits for; all of them must be succeeded or skipped before it may start. */
  dependsOn?: readonly string[];
  /** The step's execution budget, 1 second to 30 minutes. */
  timeoutMs?: number;
  /** Kind-specific configuration, validated per kind. */
  payload?: Record<string, unknown>;
}

export interface WorkflowDefinitionDocument {
  steps: readonly WorkflowStepDefinition[];
}

export type WorkflowDefinitionValidation =
  | { valid: true; steps: WorkflowStepDefinition[] }
  | { valid: false; errors: string[] };

const KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_STEPS = 50;
/**
 * The named entry an agent/mcp/project_task step carries (D3 ruling): 1–100 characters. The agent and MCP
 * names are OpenCode entry names as the environment discovery lists them; a project name is the project slug
 * or its id, the two shapes the registered catalog actually answers by.
 */
const NAMED_ENTRY_MAX = 100;
const PROJECT_SLUG = /^[a-z0-9][a-z0-9-]{1,63}$/;
const PROJECT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const namedEntry = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= NAMED_ENTRY_MAX;

/** A project name is the registered slug or the project id — the shapes `projects` answers by. */
export const isProjectNameShape = (value: string): boolean =>
  PROJECT_SLUG.test(value) || PROJECT_UUID.test(value);

/** A `gate` needs the approval kind it gates on; a `condition` needs the expression it decides on. */
function validatePayload(kind: StepKind, payload: Record<string, unknown> | undefined, errors: string[], key: string): void {
  if (kind === 'gate') {
    const gateKind = payload?.gate_kind;
    if (gateKind !== 'approval' && gateKind !== 'verification') {
      errors.push(`${key}: a gate payload names gate_kind "approval" or "verification"`);
    }
    return;
  }
  if (kind === 'condition') {
    // A condition decides either by a deterministic skip_when (step + field + equals) or by an expression
    // string; exactly one of the two, so a step can never be both and neither.
    const hasSkipWhen = payload?.skip_when !== undefined;
    const hasExpression = typeof payload?.expression === 'string' && payload.expression.trim() !== '';
    if (hasSkipWhen === hasExpression) {
      errors.push(`${key}: a condition payload carries exactly one of skip_when or expression`);
    }
    if (hasSkipWhen) {
      const rule = (payload as { skip_when?: Record<string, unknown> }).skip_when ?? {};
      if (typeof rule.step !== 'string' || typeof rule.field !== 'string' ||
          rule.step === '' || rule.field === '') {
        errors.push(`${key}: skip_when names the step and the output field it compares`);
      }
    } else if (hasExpression && (payload!.expression as string).length > 500) {
      errors.push(`${key}: an expression is at most 500 characters`);
    }
    return;
  }
  if (kind === 'code' || kind === 'test') {
    const command = payload?.command;
    if (typeof command !== 'string' || !command.trim() || command.length > 500) {
      errors.push(`${key}: ${kind} steps carry the command they run (at most 500 characters)`);
    }
  }
  if (kind === 'agent') {
    // The named agent the step runs: required, 1–100 characters (D3). The instruction follows the delegation
    // precedent — optional, and 1–20 000 characters of non-blank text when present.
    const agent = payload?.agent;
    if (!namedEntry(agent)) {
      errors.push(`${key}: agent steps carry the named agent (at most 100 characters)`);
    }
    const instruction = payload?.instruction;
    if (instruction !== undefined &&
        (typeof instruction !== 'string' || instruction.length < 1 || instruction.length > 20_000 ||
         !instruction.trim())) {
      errors.push(`${key}: instruction, when present, is 1–20000 characters of non-blank text`);
    }
  }
  if (kind === 'mcp') {
    // The named MCP server the step calls: required, 1–100 characters. Publish-level checks additionally
    // demand it is discovered, not the protected hulane-control entry, and not disabled.
    const server = payload?.server;
    if (!namedEntry(server)) {
      errors.push(`${key}: mcp steps carry the named server (at most 100 characters)`);
    }
  }
  if (kind === 'project_task') {
    // The project the task targets: required, the registered slug or the project id shape.
    const project = payload?.project;
    if (!namedEntry(project) || !isProjectNameShape(project)) {
      errors.push(`${key}: project_task steps carry the target project (its slug or id, at most 100 characters)`);
    }
  }
  if ((DELEGATE_STEP_KINDS as readonly string[]).includes(kind)) {
    // The instruction a delegation hands the read-only agent: optional — a step without one is recorded as
    // before — and when present 1–20 000 characters of non-blank text, refused at publish time otherwise.
    const instruction = payload?.instruction;
    if (instruction !== undefined &&
        (typeof instruction !== 'string' || instruction.length < 1 || instruction.length > 20_000 ||
         !instruction.trim())) {
      errors.push(`${key}: instruction, when present, is 1–20000 characters of non-blank text`);
    }
  }
}

/**
 * Validates a definition document. Every problem is reported (not just the first): the repository stores a
 * definition only when `valid` is true, and the errors are what the caller shows.
 */
export function validateWorkflowDefinition(document: unknown): WorkflowDefinitionValidation {
  const errors: string[] = [];
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return { valid: false, errors: ['The definition is an object with a steps array'] };
  }
  const raw = (document as { steps?: unknown }).steps;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_STEPS) {
    return { valid: false, errors: [`steps is an array of 1–${MAX_STEPS} steps`] };
  }
  const steps: WorkflowStepDefinition[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push('every step is an object');
      continue;
    }
    const row = entry as Record<string, unknown>;
    const key = row.key;
    if (typeof key !== 'string' || !KEY.test(key)) {
      errors.push(`a step key is 1–64 lowercase letters, digits or dashes: ${JSON.stringify(key)}`);
      continue;
    }
    if (seen.has(key)) { errors.push(`${key}: duplicate step key`); continue; }
    seen.add(key);
    const kind = row.kind;
    if (typeof kind !== 'string' || !(STEP_KINDS as readonly string[]).includes(kind)) {
      errors.push(`${key}: kind is one of ${STEP_KINDS.join(', ')}`);
      continue;
    }
    const step: WorkflowStepDefinition = { key, kind: kind as StepKind };
    const dependsOn = row.dependsOn;
    if (dependsOn !== undefined) {
      if (!Array.isArray(dependsOn) || dependsOn.some(item => typeof item !== 'string')) {
        errors.push(`${key}: dependsOn is a list of step keys`);
        continue;
      }
      if (dependsOn.includes(key)) { errors.push(`${key}: a step cannot depend on itself`); continue; }
      step.dependsOn = dependsOn as string[];
    }
    if (row.timeoutMs !== undefined) {
      const timeout = row.timeoutMs;
      if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) ||
          timeout < 1_000 || timeout > 1_800_000) {
        errors.push(`${key}: timeoutMs is between 1000 and 1800000`);
        continue;
      }
      step.timeoutMs = timeout;
    }
    const payload = row.payload;
    if (payload !== undefined) {
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        errors.push(`${key}: payload is an object`);
        continue;
      }
      step.payload = payload as Record<string, unknown>;
    }
    validatePayload(step.kind, step.payload, errors, key);
    steps.push(step);
  }
  // The DAG: every dependency names an existing key, and nothing forms a cycle.
  for (const step of steps) {
    for (const dependency of step.dependsOn ?? []) {
      if (!seen.has(dependency)) errors.push(`${step.key}: depends on unknown step "${dependency}"`);
    }
  }
  if (errors.length === 0) {
    const done = new Set<string>();
    const visiting = new Set<string>();
    const visit = (key: string, path: readonly string[]): void => {
      if (done.has(key) || visiting.has(key)) {
        if (visiting.has(key)) errors.push(`a dependency cycle runs through ${[...path, key].join(' → ')}`);
        return;
      }
      visiting.add(key);
      const step = steps.find(candidate => candidate.key === key)!;
      for (const dependency of step.dependsOn ?? []) visit(dependency, [...path, key]);
      visiting.delete(key);
      done.add(key);
    };
    for (const step of steps) visit(step.key, []);
  }
  return errors.length === 0 ? { valid: true, steps } : { valid: false, errors };
}

/** The steps a definition's run may start next: pending steps whose dependencies are all satisfied. */
export function readyStepKeys(
  steps: ReadonlyArray<{ key: string; dependsOn?: readonly string[]; state: string }>,
): string[] {
  return steps
    .filter(step => step.state === 'pending')
    .filter(step => (step.dependsOn ?? []).every(dependency => {
      const upstream = steps.find(candidate => candidate.key === dependency);
      return upstream === undefined || upstream.state === 'succeeded' || upstream.state === 'skipped';
    }))
    .map(step => step.key);
}
