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


