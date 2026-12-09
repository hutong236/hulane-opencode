/**
 * The workflow designer's step-kind metadata of REQ-27 (WB-027 CP2): the twelve kinds the engine's
 * schema defines, grouped into the five palette groups of the approved design (design.md §4). Colors
 * live in CSS tokens only (`--wf-g-*`, flipped by the shell's `.theme-dark` class); this module holds
 * the grouping, the Chinese titles and the icon keys the node cards and the palette render.
 */

export const WORKFLOW_STEP_KINDS = [
  'intake', 'design', 'gate', 'worktree', 'code', 'test', 'review', 'pr_evidence', 'condition',
  'agent', 'mcp', 'project_task',
] as const;

export type WorkflowStepKind = (typeof WORKFLOW_STEP_KINDS)[number];

export type StepGroupId = 'delegate' | 'collab' | 'exec' | 'control' | 'env';

export interface StepGroup {
  id: StepGroupId;
  /** The palette group heading. */
  label: string;
  /** The CSS token carrying the group color (referenced, never a literal here). */
  token: string;
  kinds: readonly WorkflowStepKind[];
  /** The @ant-design/icons icon key per kind (resolved to a component at render time). */
  iconOf: (kind: WorkflowStepKind) => string;
  /** The per-kind Chinese title the node card and the palette chip show. */
  titleOf: (kind: WorkflowStepKind) => string;
}

export const STEP_KIND_TITLES: Record<WorkflowStepKind, string> = {
  intake: '受理', design: '设计', review: '评审',
  worktree: '工作区', pr_evidence: '证据',
  code: '代码', test: '测试',
  gate: '门禁', condition: '条件',
  agent: 'Agent', mcp: 'MCP', project_task: '项目任务',
};

export const STEP_KIND_ICONS: Record<WorkflowStepKind, string> = {
  intake: 'InboxOutlined', design: 'EditOutlined', review: 'CheckSquareOutlined',
  worktree: 'BranchesOutlined', pr_evidence: 'DatabaseOutlined',
  code: 'CodeOutlined', test: 'CheckCircleOutlined',
  gate: 'PauseCircleOutlined', condition: 'ForkOutlined',
  agent: 'RobotOutlined', mcp: 'ApiOutlined', project_task: 'ProjectOutlined',
};

export const STEP_KIND_GROUPS: readonly StepGroup[] = [
  {
    id: 'delegate', label: '委托', token: '--wf-g-delegate',
    kinds: ['intake', 'design', 'review'],
    iconOf: kind => STEP_KIND_ICONS[kind],
    titleOf: kind => STEP_KIND_TITLES[kind],
  },
  {
    id: 'collab', label: '协作', token: '--wf-g-collab',
    kinds: ['worktree', 'pr_evidence'],
    iconOf: kind => STEP_KIND_ICONS[kind],
    titleOf: kind => STEP_KIND_TITLES[kind],
  },
  {
    id: 'exec', label: '执行', token: '--wf-g-exec',
    kinds: ['code', 'test'],
    iconOf: kind => STEP_KIND_ICONS[kind],
    titleOf: kind => STEP_KIND_TITLES[kind],
  },
  {
    id: 'control', label: '控制', token: '--wf-g-control',
    kinds: ['gate', 'condition'],
    iconOf: kind => STEP_KIND_ICONS[kind],
    titleOf: kind => STEP_KIND_TITLES[kind],
  },
  {
    id: 'env', label: '环境', token: '--wf-g-env',
    kinds: ['agent', 'mcp', 'project_task'],
    iconOf: kind => STEP_KIND_ICONS[kind],
    titleOf: kind => STEP_KIND_TITLES[kind],
  },
];
