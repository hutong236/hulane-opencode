# workbench-approval-center Specification

## Purpose

承载工作台 WB-015（人工审批中心，REQ-7）的行为基线：把「等一个人」的事项汇进一个队列——工作流
引擎的门禁审批行（`approvals`，迁移 13 `approval_center` 扩展来源/门禁类型/范围绑定/核验回执/过期
窗口列）与 hulane 工单自身的 waiting_* 状态（只读快照，hulane 的自有存储是唯一事实）；每条待批行
展示证据卡——证明模板原文、冻结的风险范围（目标仓库/分支/PR 头 SHA/运行冻结 sha256）、可回放的
审计时间线与核验回执；决策只经受控核验通道写入：服务端经 hulane-control MCP 读取绑定工单并提交
`approve_requirement` 等事件，hulane 侧的 GitHub 评论+权限+修订核验是唯一授权事实，成功回执落
`approvals`（verified_by/verification_json/事件锚点 seq），拒绝或通道不可达则审批保持 requested 且
以 502/409 人可读理由呈现；范围绑定以决策时重读的运行冻结摘要校验，漂移即作废；过期窗口由
Worker 的 `approval.expire` 收割作业扫 `ix_approvals_open` 部分索引驱动，超时审批置 revoked（留
原因）、门禁步骤失败、运行 failed、挂起的推进作业被终止；legacy 行（迁移前既有审批）永不过期。
本规格描述的行为由实读的 `workbench/packages/database/src/{schema,workflows}.ts`、
`workbench/apps/api/src/{approvals,jobs}.ts`、`workbench/apps/worker/src/approval-expire.ts` 与
`workbench/apps/web/src/components/ApprovalCenterPanel.tsx` 校准。

## Requirements

### Requirement: 审批队列与证据展示

审批中心 SHALL 汇聚两来源的待批与已决事项：本地 `approvals` 行（经受控通道写入的每一行，支持按
项目/决策过滤与分页，最新在前）与 hulane 工单存储中 waiting_* 状态的只读快照；hulane 来源仅在
通道可达时呈现，不可达时 SHALL 明示该来源不可用而非呈现空队列。每条待批行 SHALL 展开证据卡：
证明模板原文（带复制降级）、冻结的风险范围、按序回放的审计事件流与已落库核验回执；agent 授权门行
(REQ-43)SHALL 额外给出具名 agent、名册 profile(允许工具面)、只读性判定依据与执行目标绑定。
页面状态词表（待批/已批准/已拒绝/已失效/已超时）SHALL 独立于执行监控既有词表，且队列零伪造数据。

#### Scenario: 队列呈现两来源并支持过滤分页

- WHEN 打开 /approvals 队列
- THEN 本地审批行按过滤与分页呈现且 hulane waiting_* 工单作为只读来源并列，来源不可达时明确标注

#### Scenario: 证据卡承载证明、范围、审计与回执

- WHEN 展开一条待批审批行
- THEN 证据卡给出证明模板与复制入口、冻结范围四格、按 seq 回放的审计时间线与核验回执区

#### Scenario: 授权门证据卡完整呈现

- WHEN 展开一条 agent 授权门待批行
- THEN 证据卡额外给出具名 agent、名册 profile、只读性判定依据与执行目标绑定,决策仍只经受控核验通道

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

### Requirement: 已决审批行清理与受控通道保留
系统 SHALL 提供审批行删除与已决行批量清理：DELETE /api/approvals/:approvalId 对已决(approved/rejected/
revoked)行返回 204 并在该运行的事件流追加带 actor 的 approval_removed 审计事件；decision
为 requested 的行 MUST 以 409 拒绝删除——删除未决审批不是决策，REQ-7 受控核验通道的独占
写入语义不被删除通道绕过；decision 为 approved 且所属运行非终态的行 MUST 以 409 拒绝——
保留引擎崩溃窗口重放对已批准行的读取。终态运行删除事务 SHALL 随行清除其全部审批行。
批量 DELETE /api/approvals?decision=rejected,revoked&before=<ISO> SHALL 仅清除已决中被拒/被撤销
的行并返回 {deleted: n}，MUST NOT 接受 approved 或 requested。

#### Scenario: requested 审批删除被拒绝
- WHEN 对 decision=requested 的审批行发起 DELETE
- THEN 返回 409 且审批行、门禁步骤与挂起作业均不变

#### Scenario: 已决行删除留痕
- WHEN 对 rejected 审批行发起 DELETE
- THEN 返回 204，行消失，运行事件流新增 approval_removed 事件并携带 actor
