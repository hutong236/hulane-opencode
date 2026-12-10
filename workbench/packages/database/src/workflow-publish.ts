/**
 * The publish-time validation of REQ-31 (WB-027 CP1): everything beyond the schema a document must prove
 * before it may become a runnable definition. Pure functions only — the environment facts (the discovered
 * agent and MCP lists of the target project) are injected by the caller, never probed here, so the same
 * validation runs in the repository's publish transaction and in the read-only preview.
 *
 * Fail-closed by construction: a definition with agent/mcp steps and no environment facts is refused, not
 * waved through. Every problem is reported at once — the caller shows the itemized list.
 */

import { readyStepKeys, validateWorkflowDefinition, type WorkflowStepDefinition } from './workflow-schema.js';
import type { AgentRosterEntry } from './workflow-roster.js';

/** The environment facts publish validation needs: what the target project's discovery actually found. */
export interface PublishEnvironmentFacts {
  /** The discovered agents: the OpenCode entry names and whether each is selectable. */
  agents: ReadonlyArray<{ name: string; available: boolean }>;
  /** The discovered MCP servers with their protection and enabledness flags. */
  mcpServers: ReadonlyArray<{ name: string; disabled: boolean; protectedEntry: boolean }>;
  /**
   * The registered projects (REQ-37 D4): each entry's id and slug — the two shapes a `project_task` payload
   * names. This dimension comes from the workbench's own project registry, a different source than the
   * agent/MCP configuration discovery, and it is only consulted when the document carries `project_task`
   * steps; omitted facts fail those documents closed, as every missing fact does.
   */
  projects?: ReadonlyArray<{ id: string; slug: string }>;
  /**
   * The workflow execution roster (REQ-43): the config-declared register of agents a workflow may execute.
   * A different source again — the roster file the controlled configuration write chain maintains — and it
   * is only consulted when the document carries `agent` steps; omitted roster facts fail those documents
   * closed, exactly like every other missing fact.
   */
  roster?: ReadonlyArray<AgentRosterEntry>;
}

export type WorkflowPublishValidation =
  | { valid: true; steps: WorkflowStepDefinition[]; order: string[] }
  | { valid: false; errors: string[] };

/**
 * The conditions a `skip_when` rule compares against must live in the same document: a dangling reference
 * would decide at run time from a step that does not exist.
 */
function danglingSkipWhen(steps: readonly WorkflowStepDefinition[], errors: string[]): void {
  const keys = new Set(steps.map(step => step.key));
  for (const step of steps) {
    if (step.kind !== 'condition') continue;
    const referenced = (step.payload as { skip_when?: { step?: unknown } } | undefined)?.skip_when?.step;
    if (typeof referenced === 'string' && referenced !== '' && !keys.has(referenced)) {
      errors.push(`${step.key}: skip_when references unknown step "${referenced}"`);
    }
  }
}

/** The Kahn walk over the DAG's ready sets: the order a run's advance would take. */
function topologicalOrder(steps: readonly WorkflowStepDefinition[]): string[] {
  const states = steps.map(step => ({ key: step.key, dependsOn: step.dependsOn ?? [], state: 'pending' }));
  const order: string[] = [];
  while (order.length < steps.length) {
    const ready = readyStepKeys(states);
    // A cycle never reaches here (the schema validation refuses it first), so the ready set only empties
    // once every step is ordered.
    if (ready.length === 0) break;
    for (const key of ready) {
      order.push(key);
      const state = states.find(candidate => candidate.key === key);
      if (state !== undefined) state.state = 'succeeded';
    }
  }
  return order;
}

/**
 * Validates a document for publishing: the schema validation first, then the publish-level additions — a
 * `skip_when` reference must exist in the document, and every named agent/MCP entry must be in the injected
 * environment facts, not the protected hulane-control entry, not disabled; a `project_task` step's target
 * project must be in the injected registered-project list (REQ-37 D4 — the registry is a different source
 * than the agent/MCP discovery, and missing facts refuse the document, never wave it through); an `agent`
 * step's named agent must additionally be in the injected workflow execution roster (REQ-43 — the config
 * declaration of who may execute, a third source, read-only; roster facts that are missing refuse agent
 * documents closed, never wave them through). A document with agent/mcp steps and no facts at all is
 * refused (the environment discovery was unavailable or not provided — never degrade to pass). Every
 * problem is reported at once.
 */
export function validateForPublish(
  document: unknown, facts?: PublishEnvironmentFacts,
): WorkflowPublishValidation {
  const schema = validateWorkflowDefinition(document);
  if (!schema.valid) return schema;
  const steps = schema.steps;
  const errors: string[] = [];
  danglingSkipWhen(steps, errors);
  const agentSteps = steps.filter(step => step.kind === 'agent');
  const mcpSteps = steps.filter(step => step.kind === 'mcp');
  if (agentSteps.length > 0 || mcpSteps.length > 0) {
    if (facts === undefined) {
      errors.push('环境发现不可用：定义含 agent/mcp 步骤时必须提供目标项目的环境事实，发布拒绝（fail-closed）');
    } else {
      const agents = new Map(facts.agents.map(entry => [entry.name, entry]));
      // The roster qualification (REQ-43): a publish-time fact gate alongside the discovery — being
      // discovered and installed is one thing, being registered for workflow execution is another. The
      // roster is read-only declared config; facts that carry none refuse the document, the same
      // fail-closed shape the discovery facts follow.
      const roster = facts.roster === undefined ? null : new Map(facts.roster.map(entry => [entry.agent, entry]));
      if (agentSteps.length > 0 && roster === null) {
        errors.push('工作流执行名册不可用：定义含 agent 步骤时必须提供执行名册事实，发布拒绝（fail-closed）');
      }
      for (const step of agentSteps) {
        const named = (step.payload as { agent?: unknown } | undefined)?.agent;
        if (typeof named !== 'string') continue; // the schema validation already reported the shape
        const found = agents.get(named);
        if (found === undefined) {
          errors.push(`${step.key}: agent "${named}" 不在目标项目的已发现清单内`);
        } else if (!found.available) {
          errors.push(`${step.key}: agent "${named}" 已发现但不可用（未安装或未配置）`);
        }
        if (roster !== null && !roster.has(named)) {
          errors.push(`${step.key}: agent "${named}" 不在工作流执行名册内`);
        }
      }
      const servers = new Map(facts.mcpServers.map(entry => [entry.name, entry]));
      for (const step of mcpSteps) {
        const named = (step.payload as { server?: unknown } | undefined)?.server;
        if (typeof named !== 'string') continue; // the schema validation already reported the shape
        const found = servers.get(named);
        if (found === undefined) {
          errors.push(`${step.key}: MCP server "${named}" 不在目标项目的已发现清单内`);
        } else if (found.protectedEntry) {
          errors.push(`${step.key}: MCP server "${named}" 是受保护的 hulane-control 条目，不得经工作流调用`);
        } else if (found.disabled) {
          errors.push(`${step.key}: MCP server "${named}" 已被 disabled`);
        }
      }
    }
  }
  // The project_task targets (REQ-37 D4): a document that would write into a project must name one the
  // workbench actually has registered, by id or by slug. Facts that carry no project list — an assembly
  // that predates the dimension or a caller that could not read the registry — refuse the document, the
  // same fail-closed shape the agent/mcp facts follow.
  const projectSteps = steps.filter(step => step.kind === 'project_task');
  if (projectSteps.length > 0) {
    const registered = facts?.projects;
    if (registered === undefined) {
      errors.push('注册项目清单不可用：定义含 project_task 步骤时必须提供注册项目事实，发布拒绝（fail-closed）');
    } else {
      const names = new Set(registered.flatMap(project => [project.id, project.slug]));
      for (const step of projectSteps) {
        const named = (step.payload as { project?: unknown } | undefined)?.project;
        if (typeof named !== 'string') continue; // the schema validation already reported the shape
        if (!names.has(named)) {
          errors.push(`${step.key}: 目标项目 "${named}" 不在注册项目清单内`);
        }
      }
    }
  }
  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, steps, order: topologicalOrder(steps) };
}
