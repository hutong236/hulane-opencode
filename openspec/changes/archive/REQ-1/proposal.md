# REQ-1 Proposal：M2 需求管理收尾——WB-008/WB-009 验收核对与规格补齐

## What

本切片不写任何业务代码。WB-008（#12，PR #80）与 WB-009（#13，PR #81）的实现已全部
合入 main `73f2ba0b`，但规格层零覆盖（既有 4 个规格均为 Hulane 插件自身纪律，不覆盖
工作台的任务拆分/分派与工单映射同步）。本切片做四件事：

1. 在核实 SHA `73f2ba0b` 上重跑全部测试轨留证（database/api/web/hulane-adapter 各
   workspace 单测、browser e2e `--retries=0` 全套、real 轨 real-subtasks /
   work-item-sync / real-impact、根目录 `npm test` 与 `check:syntax`）。
2. 对照 #12/#13 验收条目逐条产出证据（含负向场景复验：未批准候选起草被拒、draft 对
   runner 不可见、重复 dispatch key 幂等重放、stale expectedRevision 409、依赖环
   409、同 idempotency_key 重试外部侧恰好一张工单、离线 pending_local 可查询、外部
   revision 变动显式 conflict 不伪造完成）。
3. 新增两份能力规格 `openspec/specs/workbench-requirement-subtasks/spec.md` 与
   `openspec/specs/workbench-work-item-sync/spec.md`（delta 见本目录 delta.md）。
4. 更新 `docs/SESSION_HANDOFF.md` 交接记录。

## Why：为何是追溯性补规格

行为已在 main（`73f2ba0b`，PR #80/#81 交付并经 CI 验证），规格层却无对应能力文件——
这是 spec sync 缺口，不是新功能。spec_sync_required=true 裁定成立：本切片把「已实现
且已验收口径的行为」补进规格层，规格描述以现实现为准（写前已对照
`packages/database/src/subtasks.ts`、`apps/api/src/subtasks.ts`、
`packages/database/src/work-items.ts`、`apps/api/src/hulane.ts`、
`packages/hulane-adapter/src/client.ts` 逐条核对）。#12/#13 的最终关闭由用户验收
决定，本切片不关闭任何 issue。

## 边界

queued 子任务在 main 无消费方（Worker 在未合并 Draft PR #83/#84）；流程闭环属
M3（WB-012/013）集成点，本切片不假设其可用。无新迁移、无运行时变更。
