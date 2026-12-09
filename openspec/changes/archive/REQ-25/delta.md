## MODIFIED Requirements

### Requirement: 来源状态逐项点名且不整体失败

工作台配置发现 SHALL 为每个配置来源给出结构化状态与稳定检查码;agents 与 commands
清单中因文件名不合法或嵌套目录而被排除的条目 SHALL 以检查码点名,不得从清单中静默消失。

#### Scenario: 被跳过的清单项被点名
- WHEN 项目 .opencode/agents 或 .opencode/commands 下存在文件名不合法或位于子目录的 .md 文件
- THEN 发现产生点名被跳过项的检查码,且其余条目照常列出

### Requirement: 受保护策略削弱被显著标记

发现 SHALL 将 `hulane-control_*` 最终 deny、受控 shell ask 基线与 `hulane-control` MCP 条目
本体识别为系统保护策略;所有保护相关检查(ok/conflict/disabled/missing 各态)与 Web 面板的
受保护标记 SHALL 携带"不得经普通 UI 覆盖"提示。

#### Scenario: 全部保护态携带覆盖禁令提示
- WHEN 任一 hulane-control 保护检查产生 ok、conflict 或 missing 结果
- THEN 该检查消息与面板对应标记均携带不得经普通 UI 覆盖的提示文案

### Requirement: Web 设置页呈现配置管理面板

Web 设置页 SHALL 在既有模型配置面板之下挂载配置管理面板,按来源分组展示清单、连接状态与
检查项;面板 SHALL 提供配置草稿编辑、差异预览、受控保存、备份列表与受控恢复控件,保存与
恢复 SHALL 先呈现差异,保护键拒绝与冲突拒绝 SHALL 以固定原因呈现,受保护条目 SHALL 携带
不得经普通 UI 覆盖提示;面板不新增路由。

#### Scenario: 草稿编辑与差异可见
- WHEN 用户在面板中编辑配置草稿并请求差异预览
- THEN 面板逐路径展示新增、修改、删除及其前后值后方可执行保存

#### Scenario: 拒绝原因可见
- WHEN 保存或恢复因保护键改动或基线冲突被拒绝
- THEN 面板呈现固定拒绝原因,且目标配置文件内容不变

## ADDED Requirements

### Requirement: 配置草稿进程内管理

工作台 SHALL 为每个注册项目维护至多一份进程内配置草稿,提供创建、更新与丢弃管理,并以
草稿基线的内容哈希做并发控制;草稿操作 MUST NOT 写入目标仓库与全局配置的任何文件;API
进程重启 SHALL 丢弃草稿并如实声明。

#### Scenario: 草稿创建与读取
- WHEN 对注册项目提交合法 JSON 对象创建草稿后查询草稿
- THEN 响应返回草稿文档、其基线内容哈希与版本,且目标文件字节不变

#### Scenario: 基线过期拒绝覆盖
- WHEN 以过期基线哈希提交草稿更新
- THEN 更新被拒绝并返回固定冲突原因,既有草稿保持不变

#### Scenario: 草稿操作零写入
- WHEN 对草稿执行创建、更新、读取或丢弃
- THEN 目标仓库与全局配置的所有文件内容与操作前逐字节一致

### Requirement: 保存前差异预览与冲突拒绝

工作台 SHALL 提供草稿对当前磁盘配置的差异预览,逐路径给出新增、修改与删除及前后值;当
磁盘文件内容自草稿基线后发生变化 SHALL 判为冲突,冲突时保存 MUST 拒绝且零写入。

#### Scenario: 差异逐路径呈现
- WHEN 对带草稿且磁盘未漂移的项目请求差异预览
- THEN 响应逐路径列出全部新增、修改与删除及其前后值,无冲突标记

#### Scenario: 磁盘漂移判冲突
- WHEN 草稿创建后项目 opencode.json 被外部修改,随后请求保存
- THEN 保存以固定冲突原因拒绝,文件内容保持外部修改后的状态

#### Scenario: 无草稿时预览报告缺失
- WHEN 对没有草稿的项目请求差异预览
- THEN 响应以缺失状态返回且不产生任何写入

### Requirement: 受控保存拒绝保护键改动

保存引擎 SHALL 拒绝任何改动受保护键的草稿:`hulane-control` MCP 条目本体、permissions 中
`hulane-control_*` 最终 deny 的存在性、末位与无削弱状态,以及 shell-ask 基线;经项目通用
allow 或 ask 规则削弱保护策略的草稿 SHALL 同样拒绝;拒绝 SHALL 以固定原因返回且零写入。
保存 SHALL 只接受可解析为 JSON 对象的草稿,并在 `opencode.jsonc` 与 `opencode.json` 并存
或现有文件不可解析时拒绝保存。

#### Scenario: 保护条目改动拒绝
- WHEN 草稿修改、禁用或删除 `mcp.servers.hulane-control` 条目后请求保存
- THEN 保存以保护键拒绝原因返回,文件零变化

#### Scenario: 通用 allow 削弱拒绝
- WHEN 草稿在 `hulane-control_*` 最终 deny 之后追加作用于该操作的 allow 或 ask 规则后请求保存
- THEN 保存以保护削弱拒绝原因返回,文件零变化,受保护 MCP 不得经项目通用规则放开

#### Scenario: 非保护改动保存成功并留备份
- WHEN 草稿仅改动非受保护键且基线一致、格式合法
- THEN 保存写回成功,返回新内容哈希与备份文件名,保护基线保持完整

#### Scenario: 非法格式拒绝
- WHEN 草稿或现有文件无法解析为 JSON 对象,或 opencode.jsonc 并存时请求保存
- THEN 保存以格式拒绝原因返回,文件零变化

### Requirement: 保存前备份与受控恢复

受控保存 SHALL 在写回前按安装器先例为现有文件创建 `<file>.hulane-opencode.bak.<时间戳>`
备份;备份列表 SHALL 按时间戳枚举该项目配置的备份并展示每份备份的内容哈希;恢复 SHALL
按所选时间戳备份经与保存相同的格式校验、冲突检测与保护键守卫后写回,拒绝时零写入。

#### Scenario: 保存产生备份
- WHEN 对已存在配置文件的项目保存成功
- THEN 写回前产生时间戳命名备份,备份内容为写回前的文件内容

#### Scenario: 备份列表含内容哈希
- WHEN 请求配置备份列表
- THEN 响应按时间戳列出全部备份及各自的内容哈希,不泄露文件内容之外的凭据或路径值

#### Scenario: 恢复经守卫写回
- WHEN 选择一份备份执行恢复且通过冲突与保护键守卫
- THEN 该备份内容写回目标文件,文件哈希与所选备份内容哈希一致

#### Scenario: 恢复触保护键拒绝
- WHEN 所选备份相对当前文件存在保护键差异且该差异削弱保护策略
- THEN 恢复以保护键拒绝原因返回,文件零变化
