# workbench-config-management Specification

## Purpose

承载工作台 WB-026 的行为基线。CP1(只读配置发现,REQ-30 交付、归档 REQ-22):对注册项目
一次性只读发现 `.opencode/` 下 agents、commands、skills 清单(agent/command frontmatter
权限规则解析)、项目 `opencode.json` 的 `mcp.servers` 全部条目(type/disabled/命令形状)与
全局 OpenCode 配置目录的对应来源存在性;扫描组合既有 WB-025 模型目录与 WB-011 Hulane 诊断
而不修改二者,MCP 连接状态一律由配置派生、不启动任何 MCP 服务器、不做在线探测;
`hulane-control_*` 最终 deny、shell-ask 基线与 `hulane-control` MCP 条目本体识别为系统保护
策略,削弱、缺失与禁用以 error 检查码点名,effect=allow 的 shell 通配规则标记高危;凭据
存储只读取键名,任何凭据值不得出现在响应中;扫描不得写入、修改或删除目标仓库与全局配置
的任何文件。
CP2(REQ-34 交付、归档 REQ-25):为每个注册项目维护至多一份进程内配置草稿(创建/CAS
更新/读取/丢弃),以草稿基线的内容哈希做并发控制,草稿操作零写入、API 重启丢弃并如实
声明;提供逐路径 add/update/remove 及前后值的差异预览与磁盘漂移冲突标记;受控保存先经
格式校验(严格 JSON 对象、JSONC 并存与现有文件不可解析拒绝)、基线冲突检测(失配 409)
与保护键拒绝矩阵(`hulane-control` MCP 条目本体的改动/禁用/删除、`hulane-control_*` 最终
deny 的存在性/末位/无削弱状态、shell-ask 基线,以及经项目通用 allow/ask 削弱保护策略的
草稿),拒绝以固定原因返回且零写入,通过后按安装器先例先创建 `<file>.hulane-opencode.bak.<时间戳>`
备份再写回;备份列表按时间戳枚举并展示内容哈希,受控恢复按所选备份经同一套格式校验、
冲突检测与保护键守卫后写回,拒绝零写入。Web 设置页在同一配置管理面板内呈现只读发现与
草稿/受控保存/备份恢复控件,不新增路由。
CP3(REQ-35 交付、归档 REQ-26):非受保护 MCP 条目的启停只经既有配置草稿与受控保存引擎
切换其 `disabled` 字段,不设任何绕行写入路径,启停相关操作不启动、不终止任何进程、不执行
任何条目声明的命令;受保护条目 `hulane-control` 继续按保护键拒绝矩阵锁定,面板对它仅探测
呈现、不提供启停控件。宿主层活性探测为只读 GET:仅当工作台当前持有该项目的 OpenCode 服务
时经宿主只读列表接口逐条目返回宿主状态(connected/pending/disabled/failed/needs_auth),
未持有时以 200 返回固定未持有状态;探测不启动或终止任何进程、不执行配置条目声明的命令、
不把配置派生状态表述为宿主活性状态,响应不含凭据或本地路径值。配置派生状态与宿主活性
状态在 API 与面板分开呈现并各自声明边界。
CP1 部分由 REQ-30(工单 #141,Gate A 批准)在分支 feat/config-scan 上交付;CP2 部分由
REQ-34(工单 #149,Gate A 批准)在分支 feat/config-draft 上交付;CP3 部分由 REQ-35
(工单 #151,Gate A 批准)在分支 feat/mcp-lifecycle 上交付。
REQ-41(配置写入审计表,docs/06 U6 闭合,工单 #161)在分支 feat/config-write-audit 交付:save
与 restore 引擎的守卫链拒绝与成功各落一条不可变审计事件(迁移 22 `config_write_events` 纯加法
建表,随建不可变触发器),拒绝带固定原因码与企图写入内容的离线指纹、成功带实际写盘哈希与裸
备份名,守卫链前错误与零写入面不留痕,审计经只读路由按项目维度前置查询且响应不含凭据与本地
路径,见对应需求(实现层补充记归档 decisions.md)。

## Requirements

### Requirement: 配置发现只读扫描多来源

工作台 SHALL 提供只读配置发现路由,一次返回注册项目 `.opencode/` 下 agents、commands、skills
清单、项目 `opencode.json` 的 `mcp.servers` 全部条目,以及全局 OpenCode 配置目录的对应来源
存在性;扫描 MUST NOT 写入、修改或删除目标仓库与全局配置的任何文件。全局根 SHALL 取固定
默认并可注入,MUST NOT 接受请求提供的任意路径。

#### Scenario: 扫描前后仓库不变

- WHEN 对任一注册项目调用配置发现路由
- THEN 响应返回结构化清单,且目标仓库与全局配置的所有文件内容与扫描前逐字节一致

#### Scenario: 空项目报告全部缺失

- WHEN 项目仓库尚无 `.opencode` 与 `opencode.json`
- THEN 各来源以 absent 状态与逐项缺失清单返回,不视为错误

#### Scenario: 错误路径固定原因

- WHEN 项目 ID 非法、项目不存在或注册仓库不可用
- THEN API 分别以 400、404、409 返回固定错误与原因字段,响应不含本地路径或 stderr

### Requirement: 来源状态逐项点名且不整体失败

工作台配置发现 SHALL 为每个配置来源给出结构化状态与稳定检查码;agents 与 commands 清单中
因文件名不合法或嵌套目录而被排除的条目 SHALL 以检查码点名,不得从清单中静默消失。

#### Scenario: 被跳过的清单项被点名

- WHEN 项目 .opencode/agents 或 .opencode/commands 下存在文件名不合法或位于子目录的 .md 文件
- THEN 发现产生点名被跳过项的检查码,且其余条目照常列出

#### Scenario: 非法 JSON 降级处理

- WHEN 项目 `opencode.json` 无法解析
- THEN 该来源标记为 malformed 并产生 error 检查码,其余来源的清单照常返回

#### Scenario: jsonc_only 被点名

- WHEN 项目仅有 `opencode.jsonc` 而无 `opencode.json`
- THEN 来源标记为 jsonc_only 并点名提示,不猜测解析 JSONC 内容

### Requirement: MCP 连接状态按配置基线评估

发现 SHALL 为每个 `mcp.servers` 条目给出 type(local/remote)、disabled 与命令形状;
`hulane-control` 条目 SHALL 与 Hulane 源检出内安装器基线对照并给出受保护状态
(ok/conflict/disabled/missing);remote 类型条目 SHALL 显著标记为远端来源。探测 MUST NOT
启动任何 MCP 服务器,MUST NOT 将配置派生状态表述为在线探测结果。

#### Scenario: 基线一致标记受保护 ok

- WHEN 项目 `hulane-control` 条目与安装器基线一致且未禁用
- THEN 该条目受保护状态为 ok,连接状态说明基于配置而非活体探测

#### Scenario: 禁用与冲突被点名

- WHEN `hulane-control` 被置 disabled 或与基线不一致
- THEN 发现以对应检查码点名 disabled/conflict,状态不标 ok

#### Scenario: 远端条目显著标记

- WHEN 存在 type 为 remote 的 MCP 条目
- THEN 该条目带远端来源标记并提示其与本地 stdio 条目的区别

### Requirement: 受保护策略削弱被显著标记

发现 SHALL 将 `hulane-control_*` 最终 deny、受控 shell ask 基线与 `hulane-control` MCP 条目
本体识别为系统保护策略;所有保护相关检查(ok/conflict/disabled/missing 各态)与 Web 面板的
受保护标记 SHALL 携带"不得经普通 UI 覆盖"提示。

#### Scenario: 全部保护态携带覆盖禁令提示

- WHEN 任一 hulane-control 保护检查产生 ok、conflict 或 missing 结果
- THEN 该检查消息与面板对应标记均携带不得经普通 UI 覆盖的提示文案

#### Scenario: 削弱规则被 error 点名

- WHEN 项目权限数组中 deny 之后存在作用于 `hulane-control_*` 的 allow 或 ask 规则
- THEN 发现产生 error 检查码并将该策略标记为被削弱

#### Scenario: deny 缺失被点名

- WHEN 项目配置缺少 `hulane-control_*` 的 deny 规则
- THEN 发现产生 error 检查码点名保护策略缺失

#### Scenario: 基线完整时为 ok

- WHEN 最终 deny 与 shell-ask 基线齐备且无削弱
- THEN 保护策略评估为 ok 并携带受保护标记

### Requirement: 执行权限与高危命令可见

发现 SHALL 为 agent 与 command 定义展示其 frontmatter 声明的权限规则,并将 effect=allow 的
shell 通配规则显著标记为高危;凭据存储 SHALL 只读取键名,任何凭据值 MUST NOT 出现在响应中。

#### Scenario: shell 通配 allow 标记高危

- WHEN 某 agent 或 command 的权限声明包含 shell 通配 allow
- THEN 该条目带高危标记并在检查项中说明

#### Scenario: 凭据值不出现

- WHEN 发现读取凭据存储
- THEN 响应只含 Provider 键名,不含任何凭据值

### Requirement: Web 设置页呈现配置管理面板

Web 设置页 SHALL 在既有模型配置面板之下挂载配置管理面板,按来源分组展示清单、连接状态与
检查项;面板 SHALL 提供配置草稿编辑、差异预览、受控保存、备份列表与受控恢复控件,保存与
恢复 SHALL 先呈现差异,保护键拒绝与冲突拒绝 SHALL 以固定原因呈现,受保护条目 SHALL 携带
不得经普通 UI 覆盖提示;面板 SHALL 为非受保护 MCP 条目提供启停控件,启停意图 SHALL 经配置
草稿与受控保存落盘,受保护条目 SHALL 不提供启停控件;面板 SHALL 将配置派生状态与宿主活性
状态分开呈现并各自声明边界;面板不新增页面路由。

#### Scenario: 草稿编辑与差异可见

- WHEN 用户在面板中编辑配置草稿并请求差异预览
- THEN 面板逐路径展示新增、修改、删除及其前后值后方可执行保存

#### Scenario: 拒绝原因可见

- WHEN 保存或恢复因保护键改动或基线冲突被拒绝
- THEN 面板呈现固定拒绝原因,且目标配置文件内容不变

#### Scenario: 清单与状态可见

- WHEN 用户打开设置页配置管理面板
- THEN 面板按来源分组展示清单、连接状态与检查项告警

#### Scenario: 非保护条目启停控件经草稿生效

- WHEN 用户切换非受保护 MCP 条目的启停控件并走完差异预览与受控保存
- THEN 该条目 disabled 字段写回成功并留备份,受保护条目行不存在启停控件

#### Scenario: 探测结果与边界可见

- WHEN 面板请求活性探测
- THEN 探测结果与配置派生状态分开呈现,未持有 OpenCode 服务时如实呈现未持有边界而非成功状态

### Requirement: 非保护 MCP 条目受控启停

工作台 SHALL 仅经既有配置草稿与受控保存引擎切换非受保护 MCP 条目的 disabled 字段,不设任何
绕行写入路径;受保护条目 hulane-control 的禁用、修改与删除 SHALL 继续按保护键拒绝矩阵拒绝且
零写入;启停相关操作 MUST NOT 启动、终止任何进程或执行任何条目声明的命令。

#### Scenario: 非保护条目停用保存生效

- WHEN 草稿停用一条非受保护 MCP 条目且基线一致、格式合法
- THEN 受控保存写回成功并返回备份文件名,其余字段不变

#### Scenario: 受保护条目禁用拒绝

- WHEN 草稿将 hulane-control 条目置 disabled
- THEN 保存以固定保护键拒绝原因返回,文件零变化

#### Scenario: 启停全程零进程副作用

- WHEN 对启停相关草稿执行创建、更新、差异预览、保存或丢弃
- THEN 系统进程集合与操作前一致,无任何命令被代为执行

### Requirement: MCP 活性探测宿主层只读可见

工作台 SHALL 为注册项目提供 MCP 活性探测查询:仅当工作台当前持有该项目的 OpenCode 服务时,
经宿主只读列表接口返回逐条目宿主状态;未持有时 SHALL 返回明确的未持有状态;探测 MUST NOT
启动或终止任何进程,MUST NOT 执行配置条目声明的命令,MUST NOT 将配置派生状态表述为宿主
活性状态,响应 MUST NOT 包含凭据或本地路径值。

#### Scenario: 已持有服务返回宿主状态

- WHEN 对已持有 OpenCode 服务的项目请求活性探测
- THEN 响应逐条目返回宿主视角状态且零写入,探测前后进程集合不变

#### Scenario: 未持有服务如实报告

- WHEN 对未持有 OpenCode 服务的项目请求活性探测
- THEN 响应返回固定未持有状态,不启动 OpenCode 服务也不启动任何 MCP 进程

#### Scenario: 探测拒绝代执行命令

- WHEN 任一配置条目声明可执行命令
- THEN 探测不执行该命令,响应不因命令可执行而改变探测语义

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

#### Scenario: 恢复成功留审计

- WHEN 经守卫链的受控恢复写回成功
- THEN 落一条 result='succeeded' 的 restore 事件,content_sha256 与响应哈希一致且恢复哈希一致语义不变,backup_file 为裸文件名,actor 留名,经只读查询路由可查

#### Scenario: 守卫链拒绝留痕且零写入

- WHEN save 或 restore 在守卫链任一拒绝点被拒
- THEN 各落一条 result='refused' 的事件,reason 为固定原因码,content_sha256 为企图写入内容的离线指纹哈希,backup_file 为空,目标文件零变化;守卫链前错误与零写入面不留任何审计事件

#### Scenario: 项目域清理计数且 global 不入面

- WHEN 以合法 actor 与 before 时刻发起配置审计批量清理,截断前存在 project 与 global 两类行
- THEN 响应回答 {deleted:n},n 为被删的 project 行数,global 行原样幸存,清理不产生任何审计事件,磁盘配置文件与备份零变化

#### Scenario: 断档后新写入照常

- WHEN 清理完成后再次执行受控保存或恢复
- THEN 每次写入照常落一条新审计事件,新事件与幸存行之间留下清理断档,只读查询如实按时间序返回两段

#### Scenario: 只读查询零写入且不含凭据与本地路径

- WHEN 经只读路由按注册项目查询配置写入审计
- THEN 响应返回全部字段且不含凭据值与本地路径,查询前后表行数与目标文件字节不变

### Requirement: 工作流执行名册及其审计

系统 SHALL 提供工作流执行名册配置(条目=agent、允许工具面 allowedTools、是否强制工作区
worktreeRequired),条目写入 SHALL 经配置保存链逐条落 config_write_events 审计;名册为发布期
资格事实与执行期名册证明的唯一声明源。

#### Scenario: 名册写入留审计

- WHEN 业主保存或修改执行名册条目
- THEN 配置写入落 config_write_events,条目变更可回放
