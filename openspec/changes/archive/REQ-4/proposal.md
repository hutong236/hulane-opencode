# REQ-4 Proposal:WB-012+013 重落——PR #84(Worker+Workflow)在新 main 上合并

## What

把挂起的 PR #84(`feat/workflow-schema` @ `d75d42b3`,13 提交,含 #83 全部内容)合并到
main `a177e96` 之上:

- workbench 同时获得 WB-012 CP2(独立 Worker Runtime + 持久作业队列 `jobs`/`job_attempts` +
  Job API + jobs 页)与 WB-013 CP1(版本化 Workflow Schema + 迁移 11 workflow_engine +
  步骤状态机/序审计/审批门 + `workflow.advance` 推进执行器 + 工作流页);#83 随之关闭(内容
  已含,业主授权)。
- 唯一 git 冲突 `workbench/apps/api/src/app.ts`:以 main 为基(保留其全部注册:projects/
  status/tags/interfaces/opencode/work-items/diagnostics(registerHulaneRoutes)/subtasks/
  impact/requirements/health),追加 #84 侧 jobs 注册(import + `registerJobRoutes(app,
  database)`,置于 `registerHulaneRoutes` 之后);jobs 端点在前、workflows 端点在后由
  `registerJobRoutes` 内部顺序天然保证(#84 侧 app.ts 只有一个注册入口,workflows 路由组注册
  于同一函数内)。
- 规格同步(spec_sync_required=true):新增两能力规格 `workbench-job-queue-runtime` 与
  `workbench-workflow-engine`,决策史归档 `openspec/changes/archive/REQ-4/`,dogfood pin
  更新(capabilities 7→9、archivedIds + REQ-4、两能力 requirementCounts)。

## Why

- PR #84 基于 main 旧基线,不能直接合;重落使 main 一次收齐 Worker 与 Workflow 两条生产
  验收路径的前置(WB-012/013 本体验收缺口如实记录、不补,#16/#17 保持开放)。
- jobs/workflows 是生产验收路径核心行为面,Gate A 裁定推迟扩大缺口:以两份新能力规格 + pin
  钉扎,对称 REQ-2 先例。

## 方案对比与裁决

| 维度 | 方案 A(放弃 #84 重写) | 方案 B(在 #84 分支上 merge main,#84 原地更新;Gate A 裁决采用) |
| --- | --- | --- |
| 历史保留 | 丢 13 提交及评审痕迹 | 全部保留,合并提交落在 PR 内 |
| 审查面 | 全新 PR 重新评审 | 增量仅为冲突消解 + 规格交付 |
| 风险 | 重写引入回归 | 冲突面单一(app.ts),迁移经 sha256 守卫兜底 |

Gate A 依据业主 2026-12-02 对「合并挂起 PR 批次(含 #84 修复与 #83 联动关闭)」的连续明确
指令(「你直接执行」+「继续」)批准;risk_level: medium。

## 范围裁定

- 只做「让 #84 成立并合并」:不补 WB-012/013 本体验收缺口,不新增执行阶段,不动
  onClose(app.ts 钩子保持 main 原样)。
- 指南文档另立工单,不在本切片。
