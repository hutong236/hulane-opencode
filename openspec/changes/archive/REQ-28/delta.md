# REQ-37 delta — WB-027 CP3 两能力 MODIFIED/ADDED(审批包逐字快照)

来源:Issue #155 审批包评论 7564835493「Spec Delta 全文」与「workbench-crash-recovery
MODIFIED(随本包生效)」两节,逐字落档。两个能力的组同落本 delta(workflow-engine 2
MODIFIED + 2 ADDED;crash-recovery 1 MODIFIED);主规格合并时 MODIFIED 以整块替换
(正文与场景全按本 delta),delta 未提及的既有场景保留;ADDED 直接追加。合并后
workflow-engine 16R/53S → 18R/61S,crash-recovery 6R/15S → 6R/16S。

# REQ-37 Delta Spec:workbench-workflow-engine 能力(MODIFIED)

## MODIFIED Requirements

### Requirement: 新步骤类型与发布期载荷校验

schema SHALL 接受 agent、mcp、project_task 三类步骤并校验其载荷形状(具名 1–100 字符,agent 的
instruction 沿用 1–20000 边界);运行推进时三类步骤 SHALL 按注册执行器区分语义:agent 步骤经
已证明只读代理真实执行并以确定性幂等键委托与结算,mcp 步骤仅以宿主只读列表状态做校验型结算,
project_task 步骤在权限链设计落地前 SHALL 保持失败关闭;任一执行失败 SHALL 留人可读原因且后继
保持 pending,不静默跳过。

#### Scenario: 新类型载荷形状校验

- WHEN 发布的 agent/mcp/project_task 步骤载荷缺具名或超长
- THEN 校验拒绝并逐项报错

#### Scenario: agent 步骤委托执行与幂等结算

- WHEN 运行到达带合法 instruction 的 agent 步骤
- THEN 以确定性幂等键入队只读代理执行作业,同键重放不产生第二条作业,成功结算回填执行证据

#### Scenario: agent 执行时点漂移失败关闭

- WHEN agent 步骤具名的 agent 在执行时点不存在或不可用
- THEN 步骤以人可读原因失败,后继保持 pending,留审计事件,不静默跳过

#### Scenario: mcp 步骤校验型执行结算与失败关闭

- WHEN 运行到达 mcp 步骤且目标 server 宿主状态为 connected
- THEN 以状态证据结算成功;disabled、failed、受保护条目或宿主未持有任一命中则失败关闭

#### Scenario: project_task 推进失败关闭

- WHEN 运行推进到 project_task 步骤
- THEN 步骤以人可读原因失败,后继保持 pending,不静默跳过

### Requirement: 发布期校验节点引用与环境事实

发布校验 SHALL 在既有 schema 校验之上追加:condition 的 skip_when 引用的步骤 MUST 存在于文档;
agent 步骤具名的 agent 与 mcp 步骤具名的 server MUST 在目标项目的已发现清单内、非受保护
(hulane-control)且非 disabled;project_task 步骤的目标项目 MUST 在注册项目清单内;目标项目
SHALL 优先取草稿自身绑定的 project_id,请求显式提供时作为覆盖;定义含环境类步骤而环境发现
不可用且无目标项目可取时 MUST 拒绝发布;推进遇无执行器的步骤类型 MUST 保持失败关闭,不静默
跳过。

#### Scenario: 缺失 Agent 拒绝发布

- WHEN 发布包含具名未安装 agent 的 agent 步骤
- THEN 发布被拒并返回逐项错误

#### Scenario: 越权 MCP 拒绝发布

- WHEN mcp 步骤引用受保护 hulane-control、未安装或 disabled 的条目
- THEN 发布被拒

#### Scenario: 发现不可用时 fail-closed

- WHEN 定义含 agent/mcp 步骤而项目配置扫描不可用
- THEN 发布被拒,不降级放行

#### Scenario: skip_when 悬空引用拒绝发布

- WHEN condition 的 skip_when.step 不在文档步骤中
- THEN 发布被拒,既有运行不受影响

#### Scenario: 环境事实优先取草稿绑定项目

- WHEN 发布未显式提供 projectId 且草稿绑定 project_id
- THEN 环境事实按该绑定项目组装,校验语义与显式提供一致

#### Scenario: 目标项目不存在拒绝发布

- WHEN 发布含 project_task 步骤且目标项目不在注册项目清单
- THEN 发布被拒,不落任何行

# REQ-37 Delta Spec:workbench-workflow-engine 能力(ADDED)

## ADDED Requirements

### Requirement: agent 步骤经已证明只读代理真实执行

agent 步骤的执行 SHALL 经既有作业链委托给只读证明通过的 workbench-readonly 代理:执行前只读
证明失败 SHALL 不派发任务并以人可读原因失败;成功结算 SHALL 回填作业与会话锚点及实际执行的
agent 标识;全过程 MUST NOT 出现具名非只读 agent 执行。

#### Scenario: 只读证明失败不派发任务

- WHEN 执行前只读证明未通过
- THEN 不派发执行任务,步骤以人可读原因失败,后继保持 pending

#### Scenario: 成功结算回填实际执行 agent

- WHEN 只读代理执行成功
- THEN 步骤结算回填作业与会话锚点及实际执行的 agent 标识,与实际执行者一致

### Requirement: mcp 步骤只读校验执行

mcp 步骤的执行 SHALL 仅读取宿主服务器的连接状态列表做校验型结算:MUST NOT 执行任何条目声明
的命令,MUST NOT 调用任何业务工具,MUST NOT 启动或终止任何进程;宿主服务未持有时 SHALL 失败
关闭并如实呈现,不得为执行而启动服务。

#### Scenario: 零进程拉起零业务工具调用

- WHEN mcp 步骤执行前后对比系统进程与工具调用
- THEN 无任何进程被拉起或终止,无任何业务工具被调用

#### Scenario: 宿主未持有时失败关闭

- WHEN 工作台未持有目标项目的宿主服务而运行到达 mcp 步骤
- THEN 步骤以人可读原因失败关闭,不为执行启动服务

# REQ-37 Delta Spec:workbench-crash-recovery 能力(MODIFIED)

## MODIFIED Requirements

### Requirement: 与既有租约恢复和调度器恢复的分工边界

恢复通道 MUST NOT 重复既有恢复语义:不回收作业租约、不自行改变运行中作业状态(除本能力
定义的人工处置)、不重复 workbench-workflow-engine 的委托步骤结算扫描与确定性键补入队
(委托类 kind 集合以引擎侧为准,含后续扩入的委托化步骤)、不重复
workbench-cross-project-scheduler 的 settleRunning 结算、不触碰任何
waiting_approval(作业/门禁步骤/调度任务)且不回写 work_items.status(D3);审批超时
收割仍归 approval.expire,租约回收仍归作业队列。

#### Scenario: 不回收租约
- WHEN 恢复轮询遇到租约未过期的 running 作业
- THEN 不做任何状态写入,租约语义仍归作业队列(WB-012 reclaimExpired)

#### Scenario: 委托结算不双跑
- WHEN 委托类步骤已由既有结算扫描结算或可按确定性键补入队
- THEN 恢复通道不为其另立恢复判定或发现

#### Scenario: waiting_approval 不触碰
- WHEN 存在 waiting_approval 的作业、门禁步骤或调度任务
- THEN 恢复通道不改变其状态,也不停止其推进

#### Scenario: 委托化 kind 的运行步骤不被判残留
- WHEN 恢复扫描遇到运行中的委托化 kind(agent 等)步骤
- THEN 不判为崩溃残留,其结算与补入队仍归引擎委托结算链
