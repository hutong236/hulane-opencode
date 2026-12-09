# workbench-config-management Specification

## Purpose

承载工作台 WB-026 第一片(CP1,只读配置发现)的行为基线:对注册项目一次性只读发现
`.opencode/` 下 agents、commands、skills 清单(agent/command frontmatter 权限规则解析)、
项目 `opencode.json` 的 `mcp.servers` 全部条目(type/disabled/命令形状)与全局 OpenCode
配置目录的对应来源存在性;扫描组合既有 WB-025 模型目录与 WB-011 Hulane 诊断而不修改二者,
MCP 连接状态一律由配置派生、不启动任何 MCP 服务器、不做在线探测;`hulane-control_*`
最终 deny、shell-ask 基线与 `hulane-control` MCP 条目本体识别为系统保护策略,削弱、缺失
与禁用以 error 检查码点名,effect=allow 的 shell 通配规则标记高危;凭据存储只读取键名,
任何凭据值不得出现在响应中;扫描不得写入、修改或删除目标仓库与全局配置的任何文件。
Web 设置页在既有模型配置面板之下挂载只读配置管理面板,不新增路由、不提供写入控件。
CP2(草稿/diff/受控保存/备份恢复)与 CP3(非保护条目启停、活性探测)的行为不在本规格内。
本规格由 REQ-30(工单 #141,Gate A 批准)在分支 feat/config-scan 上交付。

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

每个配置来源 SHALL 给出结构化状态(absent/parsed/malformed/not_object/unreadable/jsonc_only)
与稳定检查码;非法 JSON 或 JSONC MUST NOT 使整个发现失败,而是降级为该来源的状态报告并继续
其余来源;项目 `opencode.jsonc` 单独存在或与 `opencode.json` 并存 SHALL 被点名提示。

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

发现 SHALL 将 `hulane-control_*` 的最终 deny、受控 shell ask 基线与 `hulane-control` MCP
条目本体识别为系统保护策略:deny 缺失、deny 之后出现 allow/ask 削弱规则、基线 shell-ask
缺失或 `hulane-control` 被禁用 SHALL 以 error 检查项显著标记;受保护条目在响应中 SHALL 携带
受保护标记,并提示后续维护不得经普通 UI 覆盖。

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

Web 设置页 SHALL 在既有模型配置面板之下挂载配置管理面板,按来源分组展示 Skills、Commands、
Agents、MCP 连接状态与全部检查项;面板 SHALL 声明只读性质且不提供任何写入控件,并与既有
面板共存于同一页面骨架,不新增路由。

#### Scenario: 清单与状态可见

- WHEN 用户打开设置页配置管理面板
- THEN 面板按来源分组展示清单、连接状态与检查项告警

#### Scenario: 无写入控件

- WHEN 渲染配置管理面板
- THEN 页面不出现保存、启停、删除或恢复控件
