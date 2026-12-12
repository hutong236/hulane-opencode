## ADDED Requirements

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
