# REQ-29 delta — draft_deleted 发布事件审计(workflow-engine ADDED)

来源:Issue #160 Gate A 审批包评论 7575980254(2026-12-10,经 `gh api` 只读取回)。包以裁决
摘要形式给出规格增量——workbench-workflow-engine **ADDED 1R/3S「设计器发布链全程可审计」**
(18R/61S → 19R/64S),未附逐字 delta 正文;三个场景按包内 D1–D4 裁决逐条落定(D1 审计载荷
`{draft_id, revision, project_id}`、D2 只读事件查询路由、D3 迁移重建原子性、D4 204 契约保持),
正文为归档时按包裁决起草,场景数与组序与包一致。主规格合并时 ADDED 直接追加;合并后
workflow-engine 18R/61S → 19R/64S。

# REQ-29 Delta Spec:workbench-workflow-engine 能力(ADDED)

## ADDED Requirements

### Requirement: 设计器发布链全程可审计

草稿删除 SHALL 与其 `draft_deleted` 审计事件在同一事务内落库:事件载荷冻结
`{draft_id, revision, project_id}`(删除前从草稿行读取),actor 留名,经既有脱敏层;删除不存在
的草稿 MUST 返回不存在且 MUST NOT 产生任何事件。发布事件表 SHALL 保持追加不可变——为 action
枚举扩入 `draft_deleted` 而进行的同名重建迁移 MUST 使全部历史事件行逐列字节不变,并把两条不可
变触发器逐字重建,历史行与新增行的 UPDATE/DELETE MUST 一律被中止,既有五个 action 值与新值
SHALL 继续可插入。发布链审计 SHALL 可经只读路由查询(可按工作流名称过滤,名称校验与既有
守卫同源;缺省返回全量),查询 MUST 零写入;删除路由的成功/不存在响应面 MUST 保持不变。

#### Scenario: 草稿删除同事务留审计

- WHEN 删除一个已存在的草稿
- THEN 草稿行删除与 draft_deleted 事件在同一事务内落库,载荷含 draft_id、revision 与 project_id,actor 留名;删除不存在的草稿返回不存在且不产生任何事件

#### Scenario: 事件表重建保历史与不可变

- WHEN 迁移为 action 枚举扩入 draft_deleted 而同名重建发布事件表
- THEN 全部历史事件行逐列字节不变,两条不可变触发器逐字重建,对历史行的 UPDATE 与 DELETE 均被中止,draft_deleted 与既有五个 action 值继续可插入

#### Scenario: 审计可查且查询零写入

- WHEN 经只读路由按名称(或缺省全量)查询发布链审计
- THEN 事件(含 actor 与载荷)如实可读且查询零写入;删除路由成功仍返回无正文成功响应、不存在仍返回资源不存在
