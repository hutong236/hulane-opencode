## MODIFIED Requirements

### Requirement: 设计器发布链全程可审计

草稿删除 SHALL 与其 `draft_deleted` 审计事件在同一事务内落库:事件载荷冻结
`{draft_id, revision, project_id}`(删除前从草稿行读取),actor 留名,经既有脱敏层;删除不存在
的草稿 MUST 返回不存在且 MUST NOT 产生任何事件。发布事件表的触发器级不可变已由迁移 24 按业主
决策移除(留痕见迁移注释与 PR):事件行内容不可改写由存储层无 UPDATE 路径保证,行级删除仅经
批准的删除通道进入。已发布定义的删除 SHALL 携其全部 `workflow_publish_events` 行、发布指针与
全部版本定义行在同一事务内离开系统(发布链审计随其审计对象消亡,不落墓碑事件,留痕为
?actor= 访问日志与交付记录);同名草稿与兄弟名称不受影响,删后同名可从版本 1 全新发布。发布链
审计 SHALL 可经只读路由查询(可按工作流名称过滤,名称校验与既有守卫同源;缺省返回全量),查询
MUST 零写入;草稿删除路由的成功/不存在响应面 MUST 保持不变。

#### Scenario: 草稿删除同事务留审计

- WHEN 删除一个已存在的草稿
- THEN 草稿行删除与 draft_deleted 事件在同一事务内落库,载荷含 draft_id、revision 与 project_id,actor 留名;删除不存在的草稿返回不存在且不产生任何事件

#### Scenario: 发布审计随已发布定义删除离开

- WHEN 经删除通道移除一个无运行引用的已发布名称
- THEN 该名称的全部发布事件行、发布指针与全部版本定义行在同一事务内消失,发布链不落墓碑事件,同名草稿与兄弟名称的行不受影响,外键检查干净

#### Scenario: 审计可查且查询零写入

- WHEN 经只读路由按名称(或缺省全量)查询发布链审计
- THEN 事件(含 actor 与载荷)如实可读且查询零写入;草稿删除路由成功仍返回无正文成功响应、不存在仍返回资源不存在

## ADDED Requirements

### Requirement: 已发布定义可删且运行引用拒绝

系统 SHALL 提供已发布工作流名称的整名删除通道 DELETE /api/workflows/designer/published/:name?actor=:
名称路径 SHALL 经 WORKFLOW_NAME 形状守卫(畸形 400),actor 必填(缺失或畸形 400);任一
workflow_runs 行——终态(含 succeeded)运行在内——引用该名称任一版本定义时 SHALL 以
409(reason run_reference,携带引用运行 ids)拒绝,不自动级联删除任何运行,引导先走运行清理
通道;通过守卫后 SHALL 在同一 immediate 事务内按发布事件行→发布指针→全部版本定义行顺序清零
三表,同名草稿与兄弟名称不动,删除后同名可从版本 1 全新发布;未知名称与重复删除 SHALL 404。

#### Scenario: 运行引用拒绝且零行变化

- WHEN 对任一运行(终态在内)仍引用其定义版本的已发布名称发起删除
- THEN 请求以 409 拒绝且 reason 为 run_reference 并携带引用运行 ids,三表与运行行全部原样,守卫不产生部分删除

#### Scenario: 无引用三表清零且可全新发布

- WHEN 清除引用后对同一名称发起删除
- THEN 同一事务内发布事件行、发布指针与全部版本定义行清零,重复删除与未知名称返回 404,此后同名发布从版本 1 重新开始
