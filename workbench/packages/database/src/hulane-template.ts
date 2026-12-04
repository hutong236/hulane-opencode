import type { WorkflowDefinitionDocument } from './workflow-schema.js';

/**
 * The Hulane development template of WB-013: the single-repository flow the Workbench orchestrates around —
 * intake, design, the approval gate, the isolated worktree, code, test, review, and the PR/evidence close.
 * Every protected action stays in Hulane's own control plane: the workflow only records and orders them.
 * Since REQ-9 (WB-012 CP3b) the intake/design/review steps carry an `instruction`: the advance engine hands it
 * verbatim to a real `opencode.run` job, whose read-only agent produces the step's analysis and the engine
 * settles the step from the job's answer. The instructions ask for read-only analysis only — the delegated
 * agent never edits, never runs mutating commands.
 */
export const HULANE_DEV_TEMPLATE: WorkflowDefinitionDocument = {
  steps: [
    {
      key: 'intake', kind: 'intake',
      payload: {
        note: '需求确认与规划输入',
        instruction: '你是需求 intake 分析员。请只读浏览当前仓库（目录结构、README、与需求标题相关的模块），给出：1) 仓库现状要点；2) 本需求涉及的影响面清单（可能改动的模块与文件）；3) 需求中含糊或需人工确认的问题清单。不要修改任何文件，不要执行任何写操作。',
      },
    },
    {
      key: 'design', kind: 'design', dependsOn: ['intake'],
      payload: {
        note: '方案与影响面',
        instruction: '你是方案设计分析员。请只读阅读当前仓库结构与相关代码，围绕本需求给出实现方案要点：1) 建议的改动模块与文件；2) 数据表/接口/构建产物的影响面；3) 测试建议（要补哪些用例）；4) 风险与回滚思路。不要修改任何文件，不要执行任何写操作。',
      },
    },
    {
      key: 'gate', kind: 'gate', dependsOn: ['design'], payload: { gate_kind: 'approval' },
    },
    { key: 'worktree', kind: 'worktree', dependsOn: ['gate'], payload: { note: '隔离分支/工作树（由 hulane 建立并守卫）' } },
    { key: 'code', kind: 'code', dependsOn: ['worktree'], payload: { command: 'node --version' }, timeoutMs: 300_000 },
    { key: 'test', kind: 'test', dependsOn: ['code'], payload: { command: 'node --version' }, timeoutMs: 600_000 },
    {
      key: 'review', kind: 'review', dependsOn: ['test'],
      payload: {
        note: '评审结论',
        instruction: '你是评审分析员。请只读检查当前工作树的改动（git status/diff 与相关文件内容），给出评审结论：1) 变更摘要；2) 与需求验收标准的符合度；3) 发现的问题与改进建议。不要修改任何文件，不要执行任何写操作。',
      },
    },
    { key: 'pr', kind: 'pr_evidence', dependsOn: ['review'], payload: { note: 'PR 与交付证据（由 hulane 核验）' } },
  ],
};
