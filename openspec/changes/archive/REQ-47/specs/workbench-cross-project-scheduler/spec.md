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
