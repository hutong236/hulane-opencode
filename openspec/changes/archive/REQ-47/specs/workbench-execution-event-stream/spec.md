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
