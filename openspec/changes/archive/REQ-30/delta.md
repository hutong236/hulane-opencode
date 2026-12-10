# REQ-30 delta — 配置写入审计表(workbench-config-management ADDED)

来源:Issue #161 Gate A 审批包评论 7578115543(2026-12-10,经 `gh api` 只读取回)。包以裁决
摘要形式给出规格增量——workbench-config-management **ADDED 1R/5S「配置写入全程可审计」**
(12R → 13R),未附逐字 delta 正文;五个场景按包内验收标准 1–6 对应语义落定(D1 拒绝留痕
范围、D2 scope 枚举、D3 actor 采集、D4 只读查询路由与 web、跨存储时序裁决、字段语义点名),
场景数与组序与包一致(见其头注)。主规格合并时 ADDED 直接追加;合并后
workbench-config-management 12R → 13R。

# REQ-30 Delta Spec:workbench-config-management 能力(ADDED)

## ADDED Requirements

### Requirement: 配置写入全程可审计

工作台 SHALL 为注册项目配置的每次受控写入落一条不可变审计事件(迁移 22
`config_write_events`,scope 枚举一次到位为 project/global,当前唯一写入者产生 project):save
与 restore 成功时记录 scope/operation/result='succeeded'/实际写盘字节哈希/裸备份文件名/actor
与 ISO 时间戳;守卫链拒绝(基线冲突、JSONC 并存、现有文件不可解析、保护键固定原因、
format_invalid_backup)时记录 result='refused'、固定拒绝原因码与企图写入内容的离线指纹哈希
(save 按将写入序列化同式计算,restore 对已读入备份文本哈希,拒绝时零写盘),backup_file 为空;
守卫链前错误(no_draft/format_invalid_request/backup_not_found/项目级 400/404/409)与零写入面
(草稿 CRUD、差异预览、备份列表、探测)MUST NOT 产生审计事件;事件表 MUST 对 UPDATE 与
DELETE 双中止(不可变触发器),EXPECTED_TABLES SHALL 含该表;审计 SHALL 经只读路由按项目
维度前置查询,响应返回全部字段且 MUST NOT 含凭据值与本地路径(repo_root 不出现),查询
MUST 零写入;save/restore 的守卫顺序、状态码、固定原因与响应体形状 MUST NOT 因审计存在而改变。

#### Scenario: 保存成功留审计

- WHEN 对通过守卫链的草稿执行受控保存成功
- THEN 落一条 scope/operation 正确且 result='succeeded' 的事件,content_sha256 与响应哈希一致,backup_file 为裸文件名并与响应一致,actor 与 ISO 时间戳在案,经只读查询路由可查

#### Scenario: 恢复成功留审计

- WHEN 经守卫链的受控恢复写回成功
- THEN 落一条 result='succeeded' 的 restore 事件,content_sha256 与响应哈希一致且恢复哈希一致语义不变,backup_file 为裸文件名,actor 留名,经只读查询路由可查

#### Scenario: 守卫链拒绝留痕且零写入

- WHEN save 或 restore 在守卫链任一拒绝点被拒
- THEN 各落一条 result='refused' 的事件,reason 为固定原因码,content_sha256 为企图写入内容的离线指纹哈希,backup_file 为空,目标文件零变化;守卫链前错误与零写入面不留任何审计事件

#### Scenario: 事件表不可改不可删

- WHEN 对 config_write_events 的任一行执行 UPDATE 或 DELETE
- THEN 均被不可变触发器中止,EXPECTED_TABLES 含该表且 verifySchema 通过

#### Scenario: 只读查询零写入且不含凭据与本地路径

- WHEN 经只读路由按注册项目查询配置写入审计
- THEN 响应返回全部字段且不含凭据值与本地路径,查询前后表行数与目标文件字节不变
