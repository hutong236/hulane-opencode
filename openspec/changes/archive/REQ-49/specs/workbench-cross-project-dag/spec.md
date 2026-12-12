## MODIFIED Requirements

### Requirement: 被依赖工作项受删除保护且队列语义不变

被依赖的执行工作项 SHALL 受存储层 RESTRICT 保护:绕过删除通道的直库删除在存在入边时 SHALL 仍被
数据库拒绝(RESTRICT 为最后防线);经受控删除通道删除工作项时 SHALL 在同一事务内清除其双边依赖边
(出边与指向它的入边)后删除工作项行。作业队列本身的领取顺序、同项目互斥与工作流步骤 DAG 推进
SHALL 保持不变;已提交调度任务的依赖快照 SHALL NOT 受运行期图编辑影响;依赖边对调度派发的强制
消费 SHALL 按 workbench-cross-project-scheduler 能力执行,本能力的图写入与图查询行为不变。

#### Scenario: 被依赖方删除被拒绝

- WHEN 某执行工作项被其他工作项依赖时绕过删除通道直库删除它
- THEN 删除被存储层外键约束拒绝，行与边都保留

#### Scenario: 删除通道清双边边

- WHEN 经受控删除通道删除一个带出边与入边的已结算工作项
- THEN 同一事务内双边依赖边与工作项行一并消失，其他工作项相互之间的边不受影响

## ADDED Requirements

### Requirement: 执行工作项受控删除通道

系统 SHALL 提供执行工作项删除通道 DELETE /api/work-items/:id?actor=：存在未移除工作区行、
活跃调度任务或非终态运行 SHALL 分别以 409（workspace_active / scheduler_active / run_active）
拒绝并指向各自受控通道；通过守卫后 SHALL 在同一 immediate 事务内子表先行清除恢复发现、调度行、
工作区行（含 removed 历史）、审批行、绑定作业、终态运行、双边依赖边与工作项行；磁盘 worktree
不触碰；其他工作项行零变化；404/400 幂等语义同需求整删。

#### Scenario: 活跃执行态拒绝

- WHEN 工作项存在未移除工作区行、活跃调度任务或非终态运行之一时发起删除
- THEN 请求以对应 reason 的 409 拒绝，任何行不变

#### Scenario: 终态残留随行清空

- WHEN 对仅带终态运行与其审批、作业、removed 工作区历史的工作项发起删除
- THEN 同一事务内上述残留与工作项行全部消失，依赖双边边清除，其他工作项不受影响
