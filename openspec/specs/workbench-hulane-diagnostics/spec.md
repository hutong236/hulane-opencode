# workbench-hulane-diagnostics Specification

## Purpose

承载工作台 WB-011 第一片(Hulane 安装器、Agent 与 MCP 发现诊断)的行为基线:对一个注册项目
仓库,诊断它能否运行 Hulane 安装器写入的产物(agents/commands/skills)、插件入口、
`hulane-control` MCP 配置与 shell-ask / MCP-deny 权限基线,并以安装器 dry-run 预览一次安装
将改变什么——全部只读、不写不修。诊断路由与 WB-009 工单同步路由(WB-009 的行为由
workbench-work-item-sync 规格承载)同应用共存、互不持有状态。本规格描述的行为由
PR #79(feat/WB-011-autodev)交付,REQ-2 将其重落于 main `af79db3` 之上,措辞按实读路由校准。

## Requirements

### Requirement: 安装诊断只读探测安装产物

工作台 SHALL 提供只读诊断路由 `GET /api/projects/:id/hulane`,报告注册项目仓库内 Hulane 安装
产物的存在、缺失与过时(含安装器可用性与版本),并给出 ready / needs_install / needs_review /
broken 的结构化状态与稳定检查码;诊断 MUST NOT 写入或修复目标仓库,缺失项以结构化结果逐项点名。
仓库不可用或诊断失败 SHALL 以 409 返回固定原因,不回显 Git stderr 或本地文件系统路径。

#### Scenario: 完整安装报告为健康

- WHEN 项目仓库已被安装器写入全部产物且配置与权限基线一致
- THEN 诊断返回 status ready 与每类产物齐全的结构化结果

#### Scenario: 缺失产物被点名且不修复

- WHEN 任一产物目录或配置缺失
- THEN 结果逐项列出缺失,仓库内容保持不变

#### Scenario: 错误不回显本地路径

- WHEN 项目 ID 非法、不存在或注册仓库不可用
- THEN API 分别以 400、404、409 返回固定错误与原因字段,响应不含本地路径或 stderr

### Requirement: Agent 与 Skill 清单可发现

诊断 SHALL 按 agents、commands、skills 三类列出期望清单(Hulane 源检出内安装器将复制的文件)
与已装清单(目标仓库 `.opencode/` 下的文件),文件名以 `/` 分隔排序;两类清单的差异 SHALL 逐项
归入 missing、outdated、extra。

#### Scenario: 清单逐项可对照

- WHEN 诊断读取 agent、command 与 skill 清单
- THEN 每类给出期望与已装文件名列表,差异逐项列为 missing、outdated 或 extra

### Requirement: MCP 发现诊断对照安装器基线

MCP 发现诊断 SHALL 将项目 `opencode.json` 的 `mcp.servers.hulane-control` 与 Hulane 源检出内
安装器基线对照(存在、一致、disabled),并检查 shell-ask 与 MCP-deny 权限基线;deny 之后的
规则将其削弱的 SHALL 以 error 检查项点名。基线读取自源检出的文件而非启动 MCP 服务器,探测
MUST NOT 伪造在线状态。

#### Scenario: MCP 条目与基线一致

- WHEN 项目配置的 hulane-control 条目与安装器基线一致
- THEN 诊断报告 mcp 一致且对应检查为 ok

#### Scenario: 冲突或削弱被点名

- WHEN hulane-control 条目与基线不同,或 deny 之后存在削弱规则
- THEN 诊断以 error 检查项点名,状态转为 needs_review

### Requirement: 安装预览只做 dry-run 不落盘

工作台 SHALL 提供预览路由 `POST /api/projects/:id/hulane/preview`,仅以 `--dry-run` 运行源检出
内现有安装器(仅当既有 hulane-control 条目冲突时 dry-run 附加 `--force`),返回 blocked /
canInstall / requiresForce、逐文件 add / update / unchanged 计划、配置动作与变更键、以及
file_modified / mcp_conflict 等冲突项;预览 MUST NOT 向目标仓库写入任何文件或配置。

#### Scenario: 预览不写仓库

- WHEN 预览完成后检查目标仓库
- THEN 无新文件、无配置写入,既有文件内容原样

#### Scenario: 变更文件需要显式 force

- WHEN 已装文件与源检出不同
- THEN 预览 requiresForce 为真并以 file_modified 冲突逐项点名该文件

### Requirement: 诊断与工单同步互不干扰

诊断路由与 WB-009 工单同步路由 SHALL 同应用共存且 URL 互不冲突;诊断 MUST NOT 启动、停止或
污染同步服务的每项目 MCP 客户端,诊断不持有任何长连接客户端,应用关闭时无可诊断侧资源需要释放。

#### Scenario: 诊断后同步链路仍可用

- WHEN 先调用任一诊断路由再执行工单同步
- THEN 同步行为与未调用诊断时一致(幂等键重放、冲刷、核验不变)

#### Scenario: 诊断与同步路由共存

- WHEN 诊断路由与工单同步路由注册于同一 Fastify 应用
- THEN 两组路由全部注册成功,互不覆盖
