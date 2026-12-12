# REQ-49 delta — 需求域删除(registry 2 ADDED / acceptance 2 MODIFIED / dag 1 MODIFIED + 1 ADDED)

来源:Issue #179 Gate A 审批包评论 7652138569(2026-12-12,经
`gh api repos/hutong236/hulane-opencode/issues/179/comments` 只读取回)。本文件为批准 delta 快照:
- workbench-requirement-registry 两条 ADDED(4 场景)逐字照录包原文。
- workbench-requirement-acceptance 与 workbench-cross-project-dag 的 MODIFIED 需求,包原文正文为
  括号内改写要点、未附内联场景(与本仓 delta 校验器"MODIFIED 需求须至少一个 Scenario"不相容),
  按 REQ-29/REQ-30 既有先例依要点起草完整正文与场景;组序、需求数、新增/改写场景与包一致。
  主规格合并规则:MODIFIED 整块替换正文与所列场景,delta 未提及的既有场景保留
  (验收决策两场景 / 三项目证据场景 / dag 两队列场景),dag 的 ADDED 需求追加到 Requirements 末尾。

## ADDED Requirements

### Requirement: 需求整条删除仅限终态且不越过执行域边界
系统 SHALL 提供整条需求删除通道 DELETE /api/requirements/:id?actor=：仅 archived 终态可删，
非终态 SHALL 以 409(reason requirement_status) 拒绝并引导先归档；任一版本被执行域
(scheduler_tasks 或 work_items) 引用时 SHALL 以 409(reason execution_domain) 拒绝；通过守卫后
SHALL 在同一 immediate 事务内按子表先行顺序清除全部需求域从属数据（验收事件→验收记录→验收
报告→子任务→派发→工单链接→影响分析→版本 diff→版本行→需求行），不触碰执行域任何行与文件系统；
未知与重复删除 SHALL 404，畸形 id 与 actor SHALL 400；需求域审计表随需求消亡，删除不在库内
留下存活审计行，留痕为 ?actor= 访问日志与交付记录（业主 2026-12-11 决策）。

#### Scenario: 非终态被拒
- WHEN 对 draft/reviewed/approved 状态的需求发起整条删除
- THEN 请求以 409 拒绝且 reason 为 requirement_status，任何行不变

#### Scenario: 执行域引用被拒
- WHEN 需求任一版本仍被 work_items 或 scheduler_tasks 引用时发起删除
- THEN 请求以 409 拒绝且 reason 为 execution_domain，执行域行零变化

#### Scenario: archived 全清
- WHEN 对 archived 且无执行域引用的需求发起删除
- THEN 同一事务内需求域十三张从属表对该需求清零，外键检查干净，其他需求的行不受影响

#### Scenario: 重复删除幂等
- WHEN 对已删除的需求再次发起删除
- THEN 响应 404，无任何副作用

### Requirement: 影响分析本体可删且候选随行级联
系统 SHALL 提供影响分析本体删除通道 DELETE /api/requirements/:id/impact/:analysisId?actor=：
候选行随本体 CASCADE 一并删除；分析被子任务绑定时 SHALL 以 409(reason subtask_binding) 拒绝，
绑定只能经需求整条删除通道解除；删除后该版本可重新分析并产生全新规则候选，此前人工编辑随之
消失（删除语义）。404/400 幂等语义与需求整删一致。

#### Scenario: 候选随本体级联删除
- WHEN 删除一条带候选行的影响分析
- THEN 分析行与全部候选行同一事务内消失，同需求其他分析不受影响

#### Scenario: 子任务绑定拒绝
- WHEN 存在 requirement_subtasks 行引用该分析时发起分析删除
- THEN 请求以 409 拒绝且 reason 为 subtask_binding，分析与其候选不变


## MODIFIED Requirements

### Requirement: 验收决策每需求版本唯一且不可改

系统 SHALL 将验收决策存储为独立于 requirements 状态机的审计层:每个需求版本至多一条
accepted/rejected 决策记录,行上 SHALL 携带 requirement_version_id 与该版本内容 sha256;决策
一经落库,验收域自身 MUST NOT 提供任何修改或删除路径,决策记录 MUST NOT 经任何验收端点被
删除——仅随整条需求的删除通道在同一事务离开系统;重复决策 MUST 以冲突失败。

#### Scenario: 决策记录仅随需求整删离开

- WHEN 对验收记录单独调用任何验收端点寻求删除
- THEN 不存在这样的端点，记录不变；仅整条需求删除时随同一事务消失

### Requirement: 验收报告版本化且可审计

系统 SHALL 在决策时生成需求级 JSON 报告快照(含各项目证据、测试用例明细、审批与子任务汇总、
逐项不变量结论)并落库,报告行 SHALL 携带 sha256 且行内容 MUST NOT 被更新——由内容哈希与
存储层无 UPDATE 路径保证(迁移 23 按业主 2026-12-11 决策移除触发器级强制,PR 与迁移注释明示);
报告行仅随整条需求删除通道离开;Web SHALL 提供可打印报告视图并支持按项目与测试用例钻取。

#### Scenario: 报告快照防篡改

- WHEN 读取任一历史报告并尝试直接改写报告行
- THEN 其内容 sha256 与存储一致且存储层无更新路径，报告行仅随整条需求删除通道消失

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
