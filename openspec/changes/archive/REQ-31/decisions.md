# REQ-31 decisions — REQ-42 project_task 执行通道权限链设计(设计-only 归档)

## D0 归档映射

实查 `openspec/changes/archive/` max=REQ-30(REQ-41 占用)→ 本单设计文档落位 **REQ-31**;工单号 42 与归档号 31 解耦,沿 D0 先例(REQ-28 decisions.md D0 起)。

## 交付定案(业主批准,2026-12-10)

**业主批准(逐字)**:「R1–R5 全部按推荐批准」——对编排者 §10 五项裁决询问的回复;批准落档 Issue #162 评论 7583764653,设计文档全文见本目录 proposal.md(同文先发 Issue #162 评论 7583737500)。

- **R1**:执行语义 (b)——草稿+门禁+核准派发(实现切片立项时生效;立项前 project_task 维持 fail-closed)。
- **R2**:授权载体=审批中心逐次决策(每次运行×每步骤);不设 config 白名单、不设工作流级长期授权。
- **R3**:目标草稿形态=work_items 草稿(queued 惰性、幂等键 wf-<runId>-<stepKey>、requirement_version_id=源需求版本,选项 i)。
- **R4**:爆炸半径=单步一稿、每稿一门禁、单运行≤50(既有)、目标项目单写者、拒绝/超时草稿惰性残留不删除。
- **R5**:交付裁决=**设计-only 留档,实现切片推迟至真实消费需求出现再立项**(实读证据:HULANE_DEV_TEMPLATE 无 project_task 步骤,当前无消费者)。

## D-spec 设计-only 的 specs 处理

本交付零代码/零迁移/零行为变化——主规格(workbench-workflow-engine 19R/64S)零改动,无 spec delta。`spec_sync_required` 按 approve_requirement 时未能预见的交付形态保持 true(该字段仅 approve_requirement 可写,且事件已消费);specs 校验走 record_specs_synced 的全树回退(无 specs/ 快照的归档目录触发全 openspec/specs 树校验)——对零 spec 变更的交付,该校验即「合并树中全部规格有效」的确认性断言,语义如实。

## 实现切片 delta 草案(存档,待 R5 翻转立项时由实现切片 Gate A 包逐字定稿)

见 proposal.md §8.3(workbench-workflow-engine MODIFIED 2 + workbench-approval-center MODIFIED 1 草案)。立项前置:真实消费需求(含 project_task 步骤的工作流定义出现)+ 本设计定稿版随 Gate A 包重发。

## 授权链

- 业主「立单修复」(2026-12-10):开单授权。
- 业主「批准」(2026-12-10,评论 7583764653):设计文档 R1–R5 逐项批准。
- Issue #162 原文经编排者 gh api 实读核验一致(Planner scope_question ①闭合)。
