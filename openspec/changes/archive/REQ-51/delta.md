# REQ-51 delta — C4 审计/设计器/会话删除(config-management 1 MODIFIED / workflow-engine 1 MODIFIED + 1 ADDED / opencode-executor 1 ADDED)

来源:Issue #183 Gate A 审批包评论 7653456298(2026-12-12,经
`gh api repos/hutong236/hulane-opencode/issues/183/comments` 只读取回)。业主已
`/hulane_approve REQ-51` 显式批准高风险 Gate A(2026-12-13)。本文件为批准 delta 快照:
- workbench-config-management 的 MODIFIED 需求,包正文为括号内改写要点(保留落库/拒绝留痕/脱敏/
  只读查询 SHALL;迁移 24 移除触发器强制;新增项目域批量清理通道,before 必填、global 不入面、
  清理不产生审计事件、留痕=计数+访问日志+交付记录、清理后该区间不可回溯;4 场景),按
  REQ-29/REQ-30 既有先例依要点起草完整正文与场景。
- workbench-workflow-engine 与 workbench-opencode-executor 各需求同式依要点起草;
  「已发布定义可删且运行引用拒绝」与「会话记录可删且持有服务拒绝」为 ADDED(包正文 2 场景要点)。
- 组序以 validateDeltaSpec 实测为准钉扎(见 decisions.md D4:包首组序计数与正文组结构不符,
  以正文为准,REQ-17 D7 先例)。主规格合并规则:MODIFIED 整块替换正文与所列场景,delta 未提及
  的既有场景按批准正文保留(恢复成功留审计/只读查询零写入;事件表不可改不可删与事件表重建保
  历史与不可变两场景随触发器移除被包正文取代)。

## MODIFIED Requirements

### Requirement: 配置写入全程可审计

工作台 SHALL 为注册项目配置的每次受控写入落一条审计事件(迁移 22 `config_write_events`,scope
枚举一次到位为 project/global):save 与 restore 成功时记录 scope/operation/result='succeeded'/
实际写盘字节哈希/裸备份文件名/actor 与 ISO 时间戳;守卫链拒绝(基线冲突、JSONC 并存、现有文件
不可解析、保护键固定原因、format_invalid_backup)时记录 result='refused'、固定拒绝原因码与
企图写入内容的离线指纹哈希(save 按将写入序列化同式计算,restore 对已读入备份文本哈希,拒绝时
零写盘),backup_file 为空;守卫链前错误与零写入面 MUST NOT 产生审计事件;事件行内容 MUST NOT
被改写——由内容哈希与存储层无 UPDATE 路径保证(迁移 24 按业主 2026-12-11 决策与显式批准移除
UPDATE/DELETE 触发器强制,PR 与迁移注释明示);审计 SHALL 经只读路由按项目维度前置查询,响应
返回全部字段且 MUST NOT 含凭据值与本地路径,查询 MUST 零写入;save/restore 的守卫顺序、状态码、
固定原因与响应体形状 MUST NOT 因审计存在而改变。系统 SHALL 提供项目域批量清理通道
DELETE /api/projects/:id/configuration/events?before=&actor=:before 为必填 ISO 时刻防全表误删,
actor 必填留名;清理面为 scope='project' 维度(与只读查询同维度),scope='global' 行不在清理面;
清理 SHALL 回答实际删除计数且 MUST NOT 产生任何审计事件(留痕=响应计数、?actor= 访问日志与
交付记录),清理后该时间区间的配置审计链不可回溯(业主决策既定后果);清理 SHALL NOT 触碰磁盘
配置文件及其备份;注册项目前置与只读查询同源(400/404/409)。

#### Scenario: 保存成功留审计

- WHEN 对通过守卫链的草稿执行受控保存成功
- THEN 落一条 scope/operation 正确且 result='succeeded' 的事件,content_sha256 与响应哈希一致,backup_file 为裸文件名并与响应一致,actor 与 ISO 时间戳在案,经只读查询路由可查

#### Scenario: 守卫链拒绝留痕且零写入

- WHEN save 或 restore 在守卫链任一拒绝点被拒
- THEN 各落一条 result='refused' 的事件,reason 为固定原因码,content_sha256 为企图写入内容的离线指纹哈希,backup_file 为空,目标文件零变化;守卫链前错误与零写入面不留任何审计事件

#### Scenario: 项目域清理计数且 global 不入面

- WHEN 以合法 actor 与 before 时刻发起配置审计批量清理,截断前存在 project 与 global 两类行
- THEN 响应回答 {deleted:n},n 为被删的 project 行数,global 行原样幸存,清理不产生任何审计事件,磁盘配置文件与备份零变化

#### Scenario: 断档后新写入照常

- WHEN 清理完成后再次执行受控保存或恢复
- THEN 每次写入照常落一条新审计事件,新事件与幸存行之间留下清理断档,只读查询如实按时间序返回两段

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

## ADDED Requirements

### Requirement: 会话记录可删且持有服务拒绝

系统 SHALL 提供项目已记录 OpenCode 会话的删除通道 DELETE
/api/projects/:id/opencode/sessions/:sessionId?actor=:会话路径 SHALL 经 ses_ 形状守卫,actor
必填;本进程持有该项目 OpenCode 服务时 SHALL 以 409(reason server_holds_session)拒绝且零
副作用——持有期间删除记录行会被下一次会话读取复活,文案 SHALL 引导先停止服务;未持有时
SHALL 仅删除工作台自身的会话记录行(复合主键定位),204 成功、未知或重复删除 404 幂等;
宿主侧会话不受影响,MUST NOT 新增宿主删除面,opencode_servers 记录保持替换语义不加删除端点;
任何路径 SHALL NOT 启动、停止或询问任何 OpenCode 服务。

#### Scenario: 持有服务拒绝零副作用

- WHEN 本进程持有该项目的 OpenCode 服务时发起会话记录删除
- THEN 请求以 409 拒绝且 reason 为 server_holds_session,记录行与任何服务状态零变化,未向任何 OpenCode 服务发起请求

#### Scenario: 未持有删记录幂等

- WHEN 本进程未持有服务时对已记录会话发起删除
- THEN 仅该记录行离开(同项目其他会话行与其他项目同名会话行不受影响),响应 204;重复删除与未知会话返回 404,宿主侧会话不受影响
