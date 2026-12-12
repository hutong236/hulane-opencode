# REQ-47 delta — 执行域 8+2 资源删除与批量清理(8 capability 全部 ADDED)

来源:Issue #175 Gate A 审批包评论(2026-12-12,经 `gh issue view 175 --repo
hutong236/hulane-opencode --json comments` 只读取回)。本文件为批准 delta 快照,
正文逐字照录包内「规格 delta」一节(8 capability 全 ADDED);逐字一致性由提取脚本
对包原文比对通过(ALL_VERBATIM_OK)。主规格合并时 ADDED 直接追加到对应 capability
的 `## Requirements` 末尾,既有 Requirement 不动。
### 规格 delta（spec_sync_required=true，8 capability 全部 ADDED，全文如下）

affected_capabilities: workbench-job-queue-runtime / workbench-workflow-engine / workbench-approval-center / workbench-execution-event-stream / workbench-integration-test-runner / workbench-cross-project-scheduler / workbench-crash-recovery / workbench-workspace-manager

#### workbench-job-queue-runtime
```
## ADDED Requirements

### Requirement: 作业删除与终态批量清理
系统 SHALL 提供终态(succeeded/failed/cancelled)作业的单条删除与批量清理通道：
DELETE /api/jobs/:jobId 仅对终态作业生效并返回 204，job_attempts 与该作业的事件流随外键
级联消失，重复删除返回 404；非终态(pending/running/waiting_approval/needs_attention)作业
删除 MUST 以 409 拒绝。批量 DELETE /api/jobs?state=terminal&before=<ISO> SHALL 在单事务内
仅清除 created_at 早于 before 的终态作业并返回 {deleted: n}，同事务 MUST 将引用被删作业的
scheduler_tasks.execution_job_id 置 NULL；before 缺失或非法 MUST 以 400 拒绝。删除端点
SHALL 携带 ?actor= 且响应不回显本地路径。

#### Scenario: 终态作业删除级联清零
- WHEN 对一个 succeeded 作业发起 DELETE 且其带有尝试行与事件流
- THEN 返回 204，job_attempts 与作业流事件行数为零，二次删除返回 404

#### Scenario: 非终态作业拒绝删除
- WHEN 对 pending/running/waiting_approval/needs_attention 任一状态的作业发起 DELETE
- THEN 返回 409，作业行与状态不变

#### Scenario: 批量清理只触及 before 前的终态行
- WHEN 批量 DELETE 携带 state=terminal 与 before，库中存在 before 前后的终态作业与活跃作业
- THEN 仅 before 前的终态作业被清除并返回精确计数，引用它们的调度行 execution_job_id 置 NULL，
  活跃作业与 before 之后的作业原样保留
```

#### workbench-workflow-engine
```
## ADDED Requirements

### Requirement: 终态运行删除与引用解除
系统 SHALL 提供终态(succeeded/failed/cancelled)工作流运行的单条删除与批量清理：
DELETE /api/workflows/runs/:runId SHALL 在单事务内按序解除全部 RESTRICT 引用——先将引用该运行的
scheduler_tasks.workflow_run_id 与 execution_job_id 置 NULL，再删引用该运行的
recovery_operations 与 approvals，再删绑定的全部 jobs（含其尝试行与事件流，不限状态），
最后删除运行行——workflow_steps 与运行事件流随外键级联消失；非终态（含 needs_attention）
运行 MUST 以 409 拒绝，未知运行 404。needs_attention 拒删 SHALL 保留恢复通道对 parked
运行的人工处置语义。批量 DELETE /api/workflows/runs?state=terminal&before=<ISO> SHALL
对满足条件的终态运行集合执行同一事务顺序并返回 {deleted: n}。

#### Scenario: 终态运行事务内全序清除
- WHEN 对一个带调度绑定、恢复发现、审批、绑定作业与步骤的终态运行发起 DELETE
- THEN 返回 204，上述从属行全部清零，调度行本身保留且两个指针为 NULL，重复删除返回 404

#### Scenario: 非终态运行拒绝删除
- WHEN 对 running 或 needs_attention 的运行发起 DELETE
- THEN 返回 409，运行及其全部从属行不变
```

#### workbench-approval-center
```
## ADDED Requirements

### Requirement: 已决审批行清理与受控通道保留
系统 SHALL 提供审批行删除与已决行批量清理：DELETE /api/approvals/:approvalId 对已决(approved/rejected/
revoked)行返回 204 并在该运行的事件流追加带 actor 的 approval_removed 审计事件；decision
为 requested 的行 MUST 以 409 拒绝删除——删除未决审批不是决策，REQ-7 受控核验通道的独占
写入语义不被删除通道绕过；decision 为 approved 且所属运行非终态的行 MUST 以 409 拒绝——
保留引擎崩溃窗口重放对已批准行的读取。终态运行删除事务 SHALL 随行清除其全部审批行。
批量 DELETE /api/approvals?decision=rejected,revoked&before=<ISO> SHALL 仅清除已决中被拒/被撤销
的行并返回 {deleted: n}，MUST NOT 接受 approved 或 requested。

#### Scenario: requested 审批删除被拒绝
- WHEN 对 decision=requested 的审批行发起 DELETE
- THEN 返回 409 且审批行、门禁步骤与挂起作业均不变

#### Scenario: 已决行删除留痕
- WHEN 对 rejected 审批行发起 DELETE
- THEN 返回 204，行消失，运行事件流新增 approval_removed 事件并携带 actor
```

#### workbench-execution-event-stream
```
## ADDED Requirements

### Requirement: 事件批量清理通道
系统 SHALL 提供执行事件的批量清理：DELETE /api/execution-events?before=<ISO> SHALL 删除
occurred_at 早于 before 的事件并返回 {deleted: n}；before 缺失或非法 MUST 以 400 拒绝。
系统 SHALL NOT 提供事件单条删除端点。清理后流的 seq 基线 SHALL 允许重编号：被整流清除的
流再次追加时从 1 重新分配（既有行的严格递增与 UNIQUE 约束不受破坏），SSE 读方 SHALL 以
重连（游标 0）恢复回放。本端点是 append-only 存储的显式清理通道，脱敏层与落库语义不变。

#### Scenario: 批量清理与计数
- WHEN 库中存在 before 前后的事件且发起带合法 before 的批量 DELETE
- THEN 仅 before 前的事件被删除，返回 {deleted: n} 与实际删除行数一致

#### Scenario: 整流清除后新事件重新编号
- WHEN 一条流的事件被全部清理后其运行仍存活并有新事件追加
- THEN 新事件从 seq=1 重新分配，重连的 SSE 读方以游标 0 收到新事件
```

#### workbench-integration-test-runner
```
## ADDED Requirements

### Requirement: 运行行与磁盘报告清理
系统 SHALL 提供集成测试运行的单条删除与批量清理：DELETE /api/test-runs/:id 对终态
(succeeded/failed/error)运行返回 204 并尽力删除 <dataDirectory>/test-reports/<runId>/
报告目录（磁盘删除失败 SHALL 记录日志且不使请求失败——行删除是权威事实）；running 运行
MUST 以 409 拒绝。批量 DELETE /api/test-runs?before=<ISO> SHALL 只清除早于 before 的
终态运行并返回 {deleted: n}。已删运行的报告下载端点 SHALL 返回 404。

#### Scenario: 终态运行删除并清报告目录
- WHEN 对一个终态且落盘了 junit.xml/report.json 的运行发起 DELETE
- THEN 返回 204，test_run_cases 清零，磁盘报告目录不存在，报告下载端点返回 404

#### Scenario: running 运行拒绝删除
- WHEN 对 status=running 的运行发起 DELETE
- THEN 返回 409，运行行与其在途执行不受影响
```

#### workbench-cross-project-scheduler
```
## ADDED Requirements

### Requirement: 调度任务删除与终态批量清理
系统 SHALL 提供终态(failed/cancelled/completed)调度任务的单条删除与批量清理：DELETE
/api/scheduler/tasks/:id 返回 204 且 scheduler_task_events 随级联消失；活跃态
(runnable/blocked/waiting_approval/running/paused) MUST 以 409 拒绝——活跃任务不可经
删除通道消失，调度轮对终态行删除零感知。批量 DELETE /api/scheduler/tasks?state=terminal&
before=<ISO> SHALL 返回 {deleted: n}。当作业或运行被其删除通道清除时，调度行 SHALL 保留
且执行绑定指针(workflow_run_id/execution_job_id)在同一事务内置 NULL，审计历史不丢。

#### Scenario: 活跃任务拒绝删除
- WHEN 对 runnable 或 running 的调度任务发起 DELETE
- THEN 返回 409，任务行与状态不变，后续调度轮继续按原状处理

#### Scenario: 终态任务批量清理
- WHEN 批量 DELETE 携带 state=terminal 与 before
- THEN 仅 before 前的终态任务清除并返回精确计数，事件行随删，活跃任务不受触碰
```

#### workbench-crash-recovery
```
## ADDED Requirements

### Requirement: 恢复发现清理与 parked 运行出口保留
系统 SHALL 提供恢复发现的单条删除（含 open 发现——业主全量可删决策覆盖；open 发现被删除
而其运行仍在 needs_attention 时，运行 SHALL 保持在 parked 态，唯一出口是既有的受控恢复
恢复路由）与批量清理：批量 DELETE /api/recovery/operations?status=resolved|dismissed&
before=<ISO> SHALL 只清除已处置发现并返回 {deleted: n}，status=open MUST 以 400 拒绝——
批量通道永不批量掩盖未处置的崩溃发现。发现行被删除时其操作日志随行消失，由业主决策覆盖。

#### Scenario: 已处置发现单删与批量清理
- WHEN 对 resolved 发现发起单条 DELETE，再以 status=resolved,dismissed 与 before 批量清理
- THEN 单条返回 204，批量返回 {deleted: n} 且只含已处置行

#### Scenario: open 发现批量拒绝与单删后出口
- WHEN 批量 DELETE 携带 status=open
- THEN 返回 400；当 open 发现被单条 DELETE 而其运行 parked 时，运行保持 needs_attention，
  受控恢复路由可将其恢复
```

#### workbench-workspace-manager
```
## ADDED Requirements

### Requirement: 移除行硬删除与磁盘取舍留痕
系统 SHALL 提供工作区映射行的硬删除：DELETE /api/workspaces/:id 仅对 state='removed' 的
软删行生效并返回 204，work_item_workspace_events 随级联消失；活动态(preparing/ready/
in_use/needs_attention) MUST 以 409 拒绝并指向既有受控清理流程（确认清理 → markRemoved →
硬删）。批量 DELETE /api/workspaces?state=removed&before=<ISO> SHALL 返回 {deleted: n}。
硬删除 SHALL NOT 触碰磁盘 worktree——与项目注销的「注销不清磁盘」取舍一致（BUG-46 确立），
留下的 worktree 目录孤儿由业主决策接受。

#### Scenario: 活动工作区拒绝硬删
- WHEN 对 state=in_use 的工作区行发起 DELETE
- THEN 返回 409 且提示走受控清理流程，行与磁盘均不变

#### Scenario: removed 行硬删且磁盘不动
- WHEN 对 state='removed' 的行发起 DELETE
- THEN 返回 204、事件行清零，worktree_path 指向的磁盘目录原样保留
```
