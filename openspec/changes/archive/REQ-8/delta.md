# REQ-8 Delta：WB-015 人工审批中心

> 说明：Gate A 包（Issue #94 评论 7368616291）的 delta 全文在本切片环境不可达（无 gh/网络），
> 本文件按 dispatch 转述的四条 ADDED 需求与两条 MODIFIED 需求落定，措辞按实读代码校准；
> 原文待编排者补录比对（见 decisions.md D1）。

## ADDED Requirements

### Requirement: 审批队列与证据展示

审批中心 SHALL 汇聚两来源的待批与已决事项：本地 `approvals` 行（经受控通道写入的每一行，支持按
项目/决策过滤与分页，最新在前）与 hulane 工单存储中 waiting_* 状态的只读快照；hulane 来源仅在
通道可达时呈现，不可达时 SHALL 明示该来源不可用而非呈现空队列。每条待批行 SHALL 展开证据卡：
证明模板原文（带复制降级）、冻结的风险范围、按序回放的审计事件流与已落库核验回执。页面状态词表
（待批/已批准/已拒绝/已失效/已超时）SHALL 独立于执行监控既有词表，且队列零伪造数据。

#### Scenario: 队列呈现两来源并支持过滤分页

- WHEN 打开 /approvals 队列
- THEN 本地审批行按过滤与分页呈现且 hulane waiting_* 工单作为只读来源并列，来源不可达时明确标注

#### Scenario: 证据卡承载证明、范围、审计与回执

- WHEN 展开一条待批审批行
- THEN 证据卡给出证明模板与复制入口、冻结范围四格、按 seq 回放的审计时间线与核验回执区

### Requirement: 决策只经受控核验通道写入

审批决策 SHALL 只写入核验回执：提交携带声称的 GitHub 登录名仅作比对输入，服务端经
hulane-control MCP 读取绑定工单并以 `human:<登录名>` 提交对应事件（批准为 `approve_requirement`），
由 hulane 侧既有实现核验 GitHub 评论、权限与修订一致性；核验成功回执 SHALL 落库——审批行置对应
决策、记录 verified_by、verification_json 与审计事件 seq 锚点，批准使门禁步骤结算 succeeded、运行
恢复并由队列续走，拒绝使步骤失败、运行 failed；无回执、回执缺 verified、proof 与审批证明形状不符
或非 hulane MCP 来源的提交 MUST 被拒绝；通道不可达或核验失败 MUST 返回 502 人可读理由且审批保持
requested；裸 actor 字符串决策路由与按钮 MUST 不存在。

#### Scenario: 核验成功回执落库并放行

- WHEN 提交的决策经 hulane-control 核验成功
- THEN 审批行落 verified 回执与事件锚点，门禁步骤结算 succeeded，挂起的推进作业回队续走

#### Scenario: 无回执或伪造回执被拒

- WHEN 以裸 actor 字符串、缺 verified 的回执或 proof 与证明形状不匹配的回执提交决策
- THEN 提交被拒绝，审批保持 requested，无任何审批或步骤状态变化

### Requirement: 范围绑定与漂移失效

门禁请求审批 SHALL 冻结决策范围：运行当时的 frozen_sha256 与目标仓库/分支随审批行保存；决策落地
前 SHALL 重读运行当前 frozen_sha256 与绑定值比对，不一致时 MUST 拒绝决策并置审批 revoked 留失效
原因——已失效审批对同一门禁不再可决策，后续只能重新发起门禁。

#### Scenario: 范围漂移拒绝决策并作废

- WHEN 决策落地前运行冻结摘要与审批绑定不一致
- THEN 决策被拒绝，审批置 revoked 且失效原因留痕，步骤与运行保持原状

### Requirement: 超时收割

requested 审批 SHALL 携带过期窗口（请求时写入 expires_at）；Worker 的 `approval.expire` 作业 SHALL
按周期自重排程收割过期窗口：审批置 revoked（原因「审批超时」）、门禁步骤以同一原因失败、运行终结
failed、后继保持 pending、挂起的推进作业被 requestCancel 终止，全程留审计事件；source=legacy 的
审批行 SHALL 永不收割（迁移前存量豁免）；收割 SHALL 幂等——重放或并发轮次不得重复变换任何已决行。

#### Scenario: 过期窗口收割全链

- WHEN requested 审批的 expires_at 到期且收割轮次运行
- THEN 审批置 revoked 留超时原因，门禁步骤失败、运行 failed，挂起推进作业被终止并留审计

#### Scenario: legacy 行豁免收割

- WHEN 迁移前 legacy 审批行存在且时间久远
- THEN 收割轮次不触碰 legacy 行，其决策状态保持迁移前原样

## MODIFIED Requirements

### Requirement: 步骤推进留序审计

每次步骤与运行的状态变化 SHALL 产生顺序执行事件：同一运行内 seq 严格递增且唯一，可按序回放；事件
覆盖运行创建、步骤启动/成功/失败/跳过、门禁请求、审批项绑定、人工决策、审批作废（范围漂移与超时
收割）与运行结算；人工决策事件 SHALL 标记 human 来源并携带核验登录名与回执摘要（经 hulane-control
核验通道产生，绝不只是裸 actor 字符串），决策行 SHALL 记录该事件 seq 作为锚点。

#### Scenario: 推进产生顺序事件

- WHEN 一个步骤被推进
- THEN 产生 seq 严格递增的执行事件且可按序回放

#### Scenario: 人工决策留名

- WHEN 人员对门禁步骤作出批准或拒绝
- THEN 审计出现 human 来源的 gate_approved/gate_rejected 事件，载荷含核验登录名与回执摘要，决策行记录该事件 seq

### Requirement: 审批门挂起与恢复

命中审批门的步骤 SHALL 挂起为 waiting_approval（运行同步挂起），并在 `approvals` 留 requested 决策
行：行随请求冻结决策范围（运行当时 frozen_sha256 与目标仓库/分支）和过期窗口；此后每次决策 MUST
携带 hulane-control 核验回执（verified、proof 与 hulane MCP 来源），拒绝裸 actor 决策。批准使步骤以
该决策为工作直接结算为 succeeded、运行恢复 running、挂起的推进作业回队续走下一次推进；拒绝使步骤
失败（错误为审批拒绝）、运行终结为 failed 且后继保持 pending、挂起的推进作业被终止。决策仅对存在
requested 决策行的 waiting_approval 步骤有效；范围漂移的决策被拒绝且审批作废留原因（见
workbench-approval-center），legacy 决策行不受超时收割。

#### Scenario: 审批门批准后恢复

- WHEN 人员以核验成功的回执批准挂起步骤
- THEN 步骤离开 waiting_approval 结算为 succeeded，运行恢复，挂起的推进作业回队续走推进

#### Scenario: 审批拒绝停住运行

- WHEN 人员以受控通道提交拒绝
- THEN 步骤失败、运行终结为 failed，后继保持 pending，挂起的推进作业被终止

#### Scenario: 门禁请求留决策记录

- WHEN 运行中的门禁步骤请求审批
- THEN 步骤与运行转为 waiting_approval，approvals 出现 requested 决策行并携带冻结范围与过期窗口
