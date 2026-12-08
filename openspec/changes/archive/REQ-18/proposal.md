# REQ-18 提案 — WB-019 跨进程断点恢复、幂等副作用与不确定状态治理（Recovery/Reconciler）

工单 REQ-17（GitHub Issue #115），需求源 Issue #23（M4, P0）。Gate A 已批：审批包见
Issue #115 评论 7503930262（需求 + Planner 关键发现 + 裁决 D1–D3 + spec delta 全文 + 测试计划 +
AC1–AC11）。实现分支 `feat/crash-recovery`（基于 origin/main `a53e0fc`）；归档目录 = archive 实查
max+1（REQ-17 已被 WB-018 占用 → REQ-18），工单号与归档号解耦（既有先例），映射记 decisions.md D6。

## What（做什么）

执行载体崩溃后，先核实事实再恢复，不重复危险副作用：

- **迁移 17 `crash_recovery`**（纯追加）：`recovery_operations` 一表——scope 六枚举
  （job/workflow_run/workflow_step/scheduler_task/workspace/work_item_link）、run_id/step_key/job_id
  （FK SET NULL）/task_id/workspace_id/work_item_link_id、finding_json（冻结局部事实 + 只读外部事实 +
  只读工具名 + 处置史）、classification（deterministic_replay/reconciled/needs_attention）、status
  （open/resolved/dismissed，默认 open）、resolution（retried/skipped/confirmed_external/repaired_local，
  仅 resolved 可有）、revision（CAS ≥1）、actor、时间戳；索引 (status, project_id)。每目标至多一条
  open 发现：SQLite 唯一索引对 NULL 不去重，故在仓储 BEGIN IMMEDIATE 事务内检查强制。
- **database `recovery.ts` 仓储**：发现创建（同目标 open 重放）、CAS 处置（resolve/dismiss，冲突抛
  既有形状错误 RecoveryConflictError）、外部超时如实记录、崩溃残留扫描（非委托 running 步骤 /
  needs_attention 作业 / preparing 工作区行，逐类有界）、恢复定义的两类受控重入队（running 步骤→pending、
  needs_attention 作业→pending，各带 run/job 流审计事件）；纯分级函数 `classifyCrashResidue`
  （只读冻结载荷与 kind）。
- **workflow 引擎恢复通道迁移**：`parkRunForRecovery`（running→needs_attention，仅当存在引用本运行的
  打开发现，带审计事件与发现引用）、`resumeRunAfterRecovery`（needs_attention→running，仅当无打开发现）；
  needs_attention 运行对推进为无事可做的成功重放（workflow-advance）；parked 运行不启动任何步骤
  （startStep 守卫）。
- **worker `recovery.reconcile` 自链作业**（approval.expire/scheduler.round 形状；崩溃断链由启动入队
  拾起）：每轮扫描→只读外部事实对账（默认读 `hulane_status`，单目标读取超时为通道自有边界，任何
  reader 行为都有界）→分级→确定性重放（条件/门禁/记录式，留 crash_replay_settled 审计并补入队下一次
  推进）或落发现+停运行+两段式取消在途推进作业。**恢复代码路径不含任何创建类工具调用**（AC5 的结构
  保证，fake-hulane 调用台账计数断言）。
- **API `recovery.ts` 路由**：list（status/projectId/classification/scope 过滤）、detail（发现 + 处置史）、
  resolve（retry/skip/confirm_external/repair_local + expectedRevision，CAS 409；应用恢复定义的受控
  重入队与运行恢复/续推进）、dismiss；UUID/枚举校验；响应无 repo_root/本地路径/凭据/提示词原文。
- **Web**：/runs 页内 RecoveryPanel（与 RunMonitorPanel/SchedulerPanel 同层叠加先例，REQ-18 decisions
  D4/R2），client 严格解码（状态/范围/分类/处置名单 + UUID + 重复行拒绝），零新依赖、零伪造。

## Why（为什么）

真实缺口（Planner 勘定）：workbench 全仓不存在 GitHub PR/Tag 创建路径；Issue #23 唯一对应的真实风险是
**非委托步骤崩溃后滞留 running 永久阻塞 DAG、worktree 半途崩溃留 preparing 孤儿、无机制区分"确定性
可重放"与"效果不可证"**。没有恢复通道时，崩溃的 code/test 步骤让运行卡死在"等待人工决策"的伪
waiting_approval 形态且无人能安全续走；危险重跑只能靠人肉核对。本单把"先核实再恢复"落为结构：
只读对账 + 冻结载荷分级 + 人工受控处置 + 全程 CAS 审计。

## 验收（AC1–AC11 → 测试映射见交付报告）

覆盖：动作前/后崩溃注入、远端超时不伪造、CAS 竞争、双 Worker 恢复、重复点击零副作用、分工边界逐项
状态断言、分级依据冻结载荷、操作日志唯一 open、自链有界重建、迁移纯追加、门禁回执通道零改动。
