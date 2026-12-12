# REQ-47 提案 — 执行域 8+2 资源单条删除 + 批量清理端点(C2 纯后端)

工单 REQ-47(GitHub Issue #175),需求源业主决策(2026-12-11):全部资源可删、存量垃圾一并清理。
本票为执行域 8 资源(作业/工作流运行/审批/执行事件/集成测试运行/调度任务/恢复发现/工作区映射行)
补齐单条删除 + 批量清理端点(纯后端;前端入口随 C2b 另票),是 C5 存量清理的前置。
授权链:Gate A 审批包见 Issue #175 评论(IC_kwDOVpcFtc8AAAAByASfOw,2026-12-12,经
`gh issue view 175 --repo hutong236/hulane-opencode --json comments` 只读取回并以包原文为准)。
基线 0e167a1(origin/main);实现分支 `req-47-execution-cleanup-api`;归档目录按工单 ID 落位 REQ-47。

## What(做什么)

- **仓储层**(packages/database/src):jobs/workflows/scheduler/recovery/workspaces/test-runs/
  execution-events 七文件各增单条 delete 与(除 execution-events 外)批量 purge 方法;统一模式为
  事务外读行判存在(404)与状态(409)、事务内 CAS 形状 DELETE(changes===0 → 409)、批量返回删除计数。
  新增 `JobStateError`(jobs.ts,终态守卫)与 `ApprovalChannelGuardError`/`ApprovalReplayGuardError`
  (workflows.ts,受控通道守卫与重放守卫),均 export 自 index.ts。
- **API 路由层**(apps/api/src):八个既有 registerXxxRoutes 内追加 15 个 DELETE 端点——7 单条
  (`?actor=` 必填,204/400/404/409;execution-events 按批准设计无单删)+ 8 批量(`state=terminal` 或真实终态名 / `decision=rejected,revoked`
  / `status=resolved,dismissed` / `state=removed` / 仅 `before`,一律 200 `{deleted:n}`,before 必填)。
  新增共享参数守卫 `src/query-guards.ts`(actor 1–100 / ISO before 归一化 / 名单列表)。
  test-runs 磁盘清理在路由层 `rmSync(dir, {recursive, force})` try/catch,失败仅 `reply.log.warn`。
- **jobs.enqueue 归属校验**:携带 workflowRunId 时先校验运行存在且与作业同项目,未知运行 404、
  跨项目 400(reason workflow_run_project_mismatch)。
- **测试**:`apps/api/test/execution-cleanup.spec.ts` 主矩阵(8 资源分组 × 七项标准断言 + 资源特有
  断言);test-runs.spec.ts 追加磁盘目录消失 + 下载端点 404;jobs.spec.ts 追加归属校验断言。
- **规格**:8 capability 全 ADDED,批准文本逐字落 archive 并合并进主 spec(本目录 specs/ 与
  openspec/specs/ 对应文件)。

## Why(为什么)

C5 存量清理需要受控的删除/清理通道;无通道则垃圾行只增不减,有通道则必须逐资源带终态守卫、
before 硬闸与审计留痕,防止删除通道绕过 REQ-7 受控审批、恢复陷阱(parked run)与调度互斥等
既有安全语义。规格依据见 Gate A 审批包与 8 个 capability 的 ADDED Requirement 正文。
