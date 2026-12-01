import type { WorkflowDefinitionDocument } from './workflow-schema.js';

/**
 * The Hulane development template of WB-013: the single-repository flow the Workbench orchestrates around —
 * intake, design, the approval gate, the isolated worktree, code, test, review, and the PR/evidence close.
 * Every protected action stays in Hulane's own control plane: the workflow only records and orders them.
 */
export const HULANE_DEV_TEMPLATE: WorkflowDefinitionDocument = {
  steps: [
    { key: 'intake', kind: 'intake', payload: { note: '需求确认与规划输入' } },
    { key: 'design', kind: 'design', dependsOn: ['intake'], payload: { note: '方案与影响面' } },
    { key: 'gate', kind: 'gate', dependsOn: ['design'], payload: { gate_kind: 'approval' } },
    { key: 'worktree', kind: 'worktree', dependsOn: ['gate'], payload: { note: '隔离分支/工作树（由 hulane 建立并守卫）' } },
    { key: 'code', kind: 'code', dependsOn: ['worktree'], payload: { command: 'node --version' }, timeoutMs: 300_000 },
    { key: 'test', kind: 'test', dependsOn: ['code'], payload: { command: 'node --version' }, timeoutMs: 600_000 },
    { key: 'review', kind: 'review', dependsOn: ['test'], payload: { note: '评审结论' } },
    { key: 'pr', kind: 'pr_evidence', dependsOn: ['review'], payload: { note: 'PR 与交付证据（由 hulane 核验）' } },
  ],
};
