# workbench-cross-project-dag Specification

## Purpose

承载工作台 WB-016（REQ-11，Gate A 已批）跨项目任务依赖图的行为基线：在执行工作项（`work_items`——
每项目一条、子任务排队交接产生、WB-017/018 跨项目编排的消费对象）之间建立**交接层**依赖边，做到可建、
可校验、可查、违规可拒。三层 DAG 边界：规划层（WB-008 同需求版本内的子任务依赖）与步骤层（workflow
depends_on）不属于本能力且行为不受影响；本能力只新增迁移 14 的两张纯增量表
（`work_item_dependencies` / `work_item_dependency_events`，零 ALTER 零重建零回填）、数据库仓储
`work-item-dag.ts`、四个 API 路由与 /workflows 页内折叠面板。依赖边对调度派发的强制消费按
workbench-cross-project-scheduler 能力执行（REQ-16 起，提交时快照+派发事务内判定）；作业领取顺序、
同项目互斥、工作流推进、子任务依赖行为全部不变。
图查询对存储边集真实跑 Kahn 拓扑并 DFS 找环，坏图如实标出 `valid=false` 与环路径、绝不伪报拓扑序；
响应永不含 repo_root 或任何本地路径。诚实声明：执行工作项的状态今日恒为 `queued`（排队交接产生、
暂无回写），节点状态字段如实呈现现状。本规格描述的行为由实读的
`workbench/packages/database/src/{schema,work-item-dag}.ts`、`workbench/apps/api/src/work-item-dag.ts`、
`workbench/apps/web/src/api/client.ts` 与 `workbench/apps/web/src/components/WorkItemDagPanel.tsx` 校准。

## Requirements

### Requirement: 跨项目依赖只建在已存在的执行工作项之间且禁止自引用

依赖边 SHALL 只能建立在两端都存在的执行工作项之间：任一端不存在时 SHALL 以 404 语义拒绝且不产生任何行；
工作项依赖自身（自引用）SHALL 在存储层 CHECK 之前由代码显式拒绝（409 reason 'dependency'），存储层
`CHECK(work_item_id <> depends_on_id)` 为最终防线。每次加边 SHALL 记录 actor（1–100 字符），缺失或
畸形 actor 与畸形 ID（非 UUID）SHALL 以 400 拒绝。删除语义 SHALL 固定为：被依赖侧 FK RESTRICT、
依赖方侧 FK CASCADE。

#### Scenario: 自引用被拒绝

- WHEN 对同一执行工作项发起加边请求（dependsOnId 与自身相同）
- THEN 请求被 409 拒绝且 reason 为 dependency，依赖表不产生任何行

#### Scenario: 未知端点被拒绝

- WHEN 加边请求的 workItemId 或 dependsOnId 不存在于执行工作项
- THEN 请求被 404 拒绝，依赖表与审计表均不产生任何行

### Requirement: 加边即环校验且留审计

加边 SHALL 在同一 immediate 事务内沿被依赖方的依赖出边做可达性检查：可达发起方即闭环，SHALL 以 409
（reason 'dependency'）拒绝且不留下任何新边；该检查永远在线，跨项目环（含经中间节点、跨 2+ 项目）与
同项目环一律拒绝。重复加同一条已存在的边 SHALL 为无副作用重放：不产生重复行、不产生重复审计事件。
成功加边 SHALL 在同一事务内留下 `dependency_added` 审计事件（含 actor 与被依赖工作项 id）；移除边 SHALL
留 `dependency_removed` 审计（同事务）。移除边无需环校验（只可能解环）。

#### Scenario: 跨项目环被拒绝

- WHEN 加边请求会使依赖图闭环（直环或经中间节点的长环）
- THEN 请求被 409 拒绝且 reason 为 dependency，依赖表仅保留已有边

#### Scenario: 重复加边无副作用重放

- WHEN 对已存在的同一条边重复发起加边
- THEN 响应成功且依赖表仍只有一行、审计事件不增加

#### Scenario: 加边留审计

- WHEN 一次加边成功
- THEN 审计表出现 dependency_added 事件，含 actor 与两端工作项 id

### Requirement: 依赖图查询返回拓扑序且不含本地路径

`GET /api/work-items/dag` SHALL 返回节点（id、project_id、project_name、status、payload 标题）、跨项目
边集与对存储边集真实 Kahn 出的拓扑序，拓扑序中每个节点 SHALL 排在其全部依赖之后，并列节点的次序 SHALL
确定性稳定；可选 `projectId` 过滤 SHALL 保留该项目的跨项目邻居（一跳）及保留节点之间的全部边（邻居间
的环整环可见）。端点 SHALL 上限 500 行（节点与边各自截断）且无分页；非法 projectId SHALL 400。响应
SHALL NOT 含 repo_root 或任何本地文件系统路径。

#### Scenario: 跨项目拓扑序正确

- WHEN 存在跨项目依赖链并查询依赖图
- THEN 响应给出节点（项目名/状态/标题）、边集与拓扑序，拓扑序中每个节点排在其全部依赖之后，projectId 过滤保留跨项目邻居

#### Scenario: 响应不含本地路径

- WHEN 查询依赖图（带或不带过滤）
- THEN 响应不含 repo_root 字段或任何本地文件系统路径

### Requirement: 坏图如实校验不伪报

绕过 API 直库写入的坏边（成环边）MUST NOT 被伪报为有拓扑序：图查询 SHALL 对存储边集真实运行 Kahn，
图非 DAG 时 SHALL 返回 `valid=false` 并以 DFS 给出具体环路径（节点 id 序列，逐边真实存在于存储边集），
且 SHALL NOT 返回任何拓扑序。

#### Scenario: 直库坏边被如实标出

- WHEN 直库插入的成环边存在并查询依赖图
- THEN 响应 valid=false 且给出环路径，不含任何拓扑序

### Requirement: 被依赖工作项受删除保护且队列语义不变

被依赖的执行工作项 SHALL 受存储层 RESTRICT 保护:绕过删除通道的直库删除在存在入边时 SHALL 仍被
数据库拒绝(RESTRICT 为最后防线);经受控删除通道(REQ-49 执行工作项受控删除通道)删除工作项时
SHALL 在同一事务内清除其双边依赖边(出边与指向它的入边)后删除工作项行。作业队列本身的领取顺序、
同项目互斥与工作流步骤 DAG 推进 SHALL 保持不变;已提交调度任务的依赖快照 SHALL NOT 受运行期
图编辑影响;依赖边对调度派发的强制消费 SHALL 按 workbench-cross-project-scheduler 能力执行,
本能力的图写入与图查询行为不变。

#### Scenario: 被依赖方删除被拒绝

- WHEN 某执行工作项被其他工作项依赖时绕过删除通道直库删除它
- THEN 删除被存储层外键约束拒绝，行与边都保留

#### Scenario: 删除通道清双边边

- WHEN 经受控删除通道删除一个带出边与入边的已结算工作项
- THEN 同一事务内双边依赖边与工作项行一并消失，其他工作项相互之间的边不受影响

#### Scenario: 作业队列语义照旧而派发消费依赖

- WHEN 存在跨项目依赖边时发生作业领取与排队交接
- THEN 作业领取顺序、同项目互斥、工作流推进与子任务依赖行为不变;调度器按快照在派发时消费依赖边

#### Scenario: 有依赖边时队列互斥照旧

- WHEN 存在跨项目依赖边的同时发生作业领取与排队交接
- THEN 作业领取顺序、同项目互斥、工作流推进与子任务依赖行为与无依赖边时完全一致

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
