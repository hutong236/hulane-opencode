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
