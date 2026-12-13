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
