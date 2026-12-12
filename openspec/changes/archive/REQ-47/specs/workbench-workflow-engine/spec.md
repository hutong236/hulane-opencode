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
