# REQ-43 delta — 具名非只读 agent 工作流执行(授权扩张,业主批准的实现段定稿)

来源:Issue #163 Gate A 实现段包(评论 7586587438)「一、规格 delta 逐字定稿」一节,逐字落档。
业主 R1–R6 全部按推荐批准(评论 7586562138)后,实现段经业主确认开工(同上评论)生效。
四个能力的组同落本 delta(workflow-engine 2 MODIFIED、opencode-executor 1 MODIFIED、
approval-center 1 MODIFIED、config-management 1 ADDED)。包以合并指令给出的三个 MODIFIED
(engine ②/executor/approval-center),本档按指令与既有条文合成整块(指令原文见合并段引文),
未提及的既有正文与场景逐字保留;主规格合并结果与本档整块一致。合并实测:
workflow-engine 19R/64S → 19R/67S,opencode-executor 3R/7S → 3R/8S,
approval-center 4R/7S → 4R/8S,config-management 13R/45S → 14R/46S(实测口径见
decisions.md D2;包首"64→68/+1R/2S"为包内推算,以合并实测为准)。R16 条文被 engine ①
整块替换取代(业主 R1 批准)。

# REQ-43 Delta Spec:workbench-workflow-engine 能力(MODIFIED ①②)

## MODIFIED Requirements

### Requirement: agent 步骤具名执行经名册证明与授权门

agent 步骤的执行 SHALL 经既有作业链委托:无具名声明时沿用只读证明通过的 workbench-readonly 代理
(既有语义零回退);具名 agent MUST 在工作流执行名册内——名册 profile 只读时经与只读链同强度的
名册证明(getAgent、有效权限⊆profile、读回会话切换)后按具名真实执行;profile 超出只读时推进 SHALL
先挂起审批门(冻结范围含具名 agent 身份与名册 profile),经受控核验通道核准后方可委托派发。名册外、
证明失败、agent 不可用或非只读 profile 无已批准工作区绑定 SHALL 不派发任务并以人可读原因失败;
成功结算 SHALL 回填作业与会话锚点及实际执行的 agent 标识。intake/design/review 委托语义 MUST 零回退。

#### Scenario: 名册外具名拒绝执行

- WHEN 运行到达具名 agent 不在执行名册内的 agent 步骤
- THEN 步骤以人可读原因失败,后继保持 pending,不派发任何作业

#### Scenario: 非只读 profile 未核准不派发

- WHEN 非只读 profile 的具名 agent 步骤尚未获受控通道核准
- THEN 步骤挂起等待审批,无委托作业入队;核准后按幂等键委托并回填实际执行 agent 标识

#### Scenario: 名册证明失败不派发任务

- WHEN 执行前名册证明未通过(有效权限超出名册 profile 或 agent 不可用)
- THEN 不派发执行任务,步骤以人可读原因失败,后继保持 pending

#### Scenario: 成功结算回填实际执行 agent

- WHEN 具名或只读代理执行成功
- THEN 步骤结算回填作业与会话锚点及实际执行的 agent 标识,与实际执行者一致

### Requirement: 发布期校验节点引用与环境事实

发布校验 SHALL 在既有 schema 校验之上追加:condition 的 skip_when 引用的步骤 MUST 存在于文档;
agent 步骤具名的 agent 与 mcp 步骤具名的 server MUST 在目标项目的已发现清单内、非受保护
(hulane-control)且非 disabled;具名 agent 步骤具名的 agent MUST 在工作流执行名册内,否则拒绝发布
不落任何行;project_task 步骤的目标项目 MUST 在注册项目清单内;目标项目 SHALL 优先取草稿自身绑定
的 project_id,请求显式提供时作为覆盖;定义含环境类步骤而环境发现不可用且无目标项目可取时 MUST
拒绝发布;推进遇无执行器的步骤类型 MUST 保持失败关闭,不静默跳过。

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

#### Scenario: 名册外具名拒绝发布

- WHEN 发布含具名 agent 不在执行名册的 agent 步骤
- THEN 发布被拒并逐项报错,不落任何行

# REQ-43 Delta Spec:workbench-opencode-executor 能力(MODIFIED)

## MODIFIED Requirements

### Requirement: 真实执行作业由独立 Worker 驱动真实 OpenCode 会话

系统 SHALL 让 `opencode.run` 作业由独立 Worker 进程经既有租约队列领取执行:每次尝试在项目注册的
repo_root 启动受管 OpenCode 服务(二进制来自 Worker 自身环境,绝不来自作业),核验已验证只读 Agent
后创建会话并切换到该 Agent(读回核验,未证明只读的会话一个提示词都不发送),将 payload 的
instruction(1–20000 字符;title 至多 500;timeoutMs 缺省 120000、界 1000–1800000)作为提示词发送,并
轮询至 idle 之后的 assistant 回答;作业 result 记录 sessionId、回答文本与时长,会话由带租约守卫的
markSession 写入 `jobs.opencode_session_id` 并记入 `opencode_sessions`;尝试结束(无论成败)须中止会话
并停止该次启动的服务。当作业或其运行绑定到已批准工作区时(WB-017,payload 可选工作区绑定字段),系统
SHALL 在该工作区映射行的 worktree 路径启动受管服务并在启动前重验 canonical realpath 与分支匹配;解析
结果为项目仓库根目录或与映射行不符时 MUST 拒绝启动(符号链接逃逸/解析为仓库根/分支不匹配三类各自
人可读拒绝并留执行事件,不发送任何提示词);绑定成立时映射行记录该会话(行转 in_use)并随 result 回带
工作区锚点;无工作区绑定的作业 SHALL 保持项目 repo_root 的既有行为不变。payload 携带具名 agent 时
(REQ-43 授权扩张),系统 SHALL 在每次尝试的任何提示前证明该 agent 有效权限⊆其名册 profile 并读回
会话切换;非只读 profile 作业 MUST 绑定已核验工作区,无绑定拒绝派发;证明失败不发送任何提示词。

#### Scenario: 作业执行成功落会话与结果

- WHEN Worker 领取合法 opencode.run 作业并驱动会话完成
- THEN 作业 succeeded,result 含 sessionId 与回答文本,opencode_sessions 有该会话行,jobs.opencode_session_id 已填,该次启动的服务已停止

#### Scenario: 只读不证明则不给提示词

- WHEN 受管服务或其会话未能证明运行已验证的只读 Agent
- THEN 作业以人可读原因失败,不创建会话或不发送任何提示词,该次服务不留后台进程

#### Scenario: 绑定工作区的作业从批准 Worktree 启动

- WHEN 携带工作区绑定的 opencode.run 作业被领取且检查通过
- THEN 受管服务以 worktree 路径启动,会话目录等于该路径,映射行记录 session,原 repo_root 无任何写入

#### Scenario: 无工作区绑定的作业行为不变

- WHEN 作业与其运行均未绑定工作区
- THEN 行为与修订前完全一致(repo_root 启动、只读核验、用毕即停)

#### Scenario: 具名非只读证明失败不给提示词

- WHEN 作业具名 agent 的有效权限超出其名册 profile
- THEN 该尝试以人可读原因失败,无提示词发送,无成功结算

# REQ-43 Delta Spec:workbench-approval-center 能力(MODIFIED)

## MODIFIED Requirements

### Requirement: 审批队列与证据展示

审批中心 SHALL 汇聚两来源的待批与已决事项:本地 `approvals` 行(经受控通道写入的每一行,支持按
项目/决策过滤与分页,最新在前)与 hulane 工单存储中 waiting_* 状态的只读快照;hulane 来源仅在
通道可达时呈现,不可达时 SHALL 明示该来源不可用而非呈现空队列。每条待批行 SHALL 展开证据卡:
证明模板原文(带复制降级)、冻结的风险范围、按序回放的审计事件流与已落库核验回执;agent 授权门行
(REQ-43)SHALL 额外给出具名 agent、名册 profile(允许工具面)、只读性判定依据与执行目标绑定。
页面状态词表(待批/已批准/已拒绝/已失效/已超时)SHALL 独立于执行监控既有词表,且队列零伪造数据。

#### Scenario: 队列呈现两来源并支持过滤分页

- WHEN 打开 /approvals 队列
- THEN 本地审批行按过滤与分页呈现且 hulane waiting_* 工单作为只读来源并列,来源不可达时明确标注

#### Scenario: 证据卡承载证明、范围、审计与回执

- WHEN 展开一条待批审批行
- THEN 证据卡给出证明模板与复制入口、冻结范围四格、按 seq 回放的审计时间线与核验回执区

#### Scenario: 授权门证据卡完整呈现

- WHEN 展开一条 agent 授权门待批行
- THEN 证据卡额外给出具名 agent、名册 profile、只读性判定依据与执行目标绑定,决策仍只经受控核验通道

# REQ-43 Delta Spec:workbench-config-management 能力(ADDED;条件:R2 批准名册载体——已批准)

## ADDED Requirements

### Requirement: 工作流执行名册及其审计

系统 SHALL 提供工作流执行名册配置(条目=agent、允许工具面 allowedTools、是否强制工作区
worktreeRequired),条目写入 SHALL 经配置保存链逐条落 config_write_events 审计;名册为发布期
资格事实与执行期名册证明的唯一声明源。

#### Scenario: 名册写入留审计

- WHEN 业主保存或修改执行名册条目
- THEN 配置写入落 config_write_events,条目变更可回放
