# workbench-code-evidence Specification

## Purpose

承载工作台 WB-020（REQ-19，Gate A 已批）多仓库代码证据聚合的行为基线：在一个需求页面核对所有项目
的真实代码变更，不把模型文字或数据库陈值当作 Git 交付证据。聚合器只算不写——本地事实仅来自只读
git 读取（复用 runGit 安全模式：剥 GIT_* env、禁 hooks/fsmonitor、超时、非 shell），PR 事实仅来自
hulane-control 只读工具（`hulane_status(refresh_from_github=true)`，有界超时），聚合过程对任何仓库
或工作区零写入、零审计（与 WB-017 诚实检查的口径分工钉死：权威检查仍走 `/api/workspaces/:id`，
本能力是其旁路的只读观察面）。交付状态按事实区分 uncommitted/committed/pushed/pr_opened/pr_merged
并独立标注 ci_failed；无 upstream 如实视为未推送（不猜测 remote）；行 head_sha 与实际 HEAD 失配、
或 base_sha 不在分支历史（变基/强推）时两侧数值同时呈现，绝不静默择一；PR 维度 fail-closed 降级，
未知永不报告为"无 PR"；缓存以代码版本事实（worktree、base_sha、head_sha、upstream tip、dirty）为
键，任一变化重算，每份证据携带 collected_at 与各维度 fresh_at；无映射行的准备中工作区如实显示
未准备，不虚构证据；响应无凭据，remote 经 redact，operator 面回显完整 worktree 路径；证据关联既有
`/api/runs/:id/events` 事件流入口。Web 面板按裁决折叠挂入需求详情（不新增路由），纯文本渲染。
本规格描述的行为由实读的 `workbench/apps/api/src/evidence.ts`、`workbench/apps/api/src/app.ts`、
`workbench/apps/web/src/api/client.ts`、`workbench/apps/web/src/components/EvidencePanel.tsx`、
`workbench/apps/web/src/components/Requirements.tsx` 与
`workbench/packages/hulane-adapter/src/client.ts` 校准。

## Requirements

### Requirement: 代码证据聚合只读且以 Git/GitHub 事实为准
系统 SHALL 为需求页跨项目聚合代码证据(base/head SHA、diff 统计、文件变化、提交、分支、
去凭据 remote、PR URL/状态),本地事实 SHALL 仅来自只读 git 读取,PR 事实 SHALL 仅来自
hulane-control 只读工具;聚合 MUST NOT 对任何仓库或工作区执行 commit/merge/push 或任何
写操作,视图 MUST NOT 把模型文字或数据库陈值呈现为当前 Git 事实。

#### Scenario: 一需求三项目证据各归其位
- WHEN REQ-001 的三个项目工作区各存在真实代码变更
- THEN 聚合视图按项目分别给出各自的 base/head、diff 统计、提交记录与分支,互不串数据

#### Scenario: 聚合请求零写入
- WHEN 任意聚合请求到达
- THEN git 仅以只读参数执行,响应后仓库 refs/status 与请求前一致,无审计事件因浏览产生

### Requirement: 交付状态按事实区分且不一致证据如实标注
系统 SHALL 依据事实区分 uncommitted/committed/pushed/pr_opened/pr_merged,并独立标注
ci_failed(工单 pr_checks=failed);行 head_sha 与工作区实际 HEAD 不一致、或 base_sha 不在
分支历史(变基/强推)时 SHALL 标注证据不一致并给出两侧数值,MUST NOT 静默择一呈现。

#### Scenario: 四态明确区分
- WHEN 同一需求下三个工作区分别为未提交、已提交未推送、已推送未开 PR、PR 已开未合并
- THEN 视图对每一行给出唯一明确状态,未推送不显示为已推送,未合并不显示为已合并

#### Scenario: 变基后不一致被标注
- WHEN 分支被变基导致 base_sha 不再是 head 的祖先
- THEN 该行标注"证据不一致(变基)"并附 base 与当前 HEAD,不做隐式对齐

### Requirement: PR 证据通道 fail-closed 降级
PR 事实 SHALL 经有界超时的只读 hulane_status 读取;不可达时 SHALL 将 PR 维度标记为
unavailable 并给出原因,本地 Git 事实照常返回;未知 MUST NOT 被报告为"无 PR"。

#### Scenario: 断网降级
- WHEN hulane-control 不可达或读取超时
- THEN 响应照常携带本地 diff/commit 事实,PR 维度为 unavailable+原因,HTTP 200 非 5xx

#### Scenario: 无 PR 工单与不可知不混淆
- WHEN 工单无 pr_number 与读取失败分别发生
- THEN 前者显示"无 PR",后者显示"PR 状态未知",两者字段可区分

### Requirement: 证据时效与缓存失效
缓存证据 SHALL 以代码版本事实(worktree、base_sha、head_sha、upstream tip、dirty)为键,
任一变化 SHALL 重算;每份证据 SHALL 携带 collected_at 与各维度新鲜度;过期快照 MUST NOT
被作为当前事实返回。

#### Scenario: head 前进后旧统计不再出现
- WHEN 工作区新增提交后再次读取同一工作项证据
- THEN 缓存键变化触发重算,响应反映新 head 的 diff 统计与提交列表

### Requirement: 证据 API 契约与 Run 关联
系统 SHALL 提供只读证据查询接口,沿用 400/404 错误映射与严格入参校验,响应 MUST NOT 含
凭据,operator 面按 D3 回显完整路径;证据 SHALL 关联该工作项的 workflow run/job 事件流
入口。无映射行的准备中工作区 SHALL 显示未准备状态,不虚构证据。

#### Scenario: 错误映射与无凭据
- WHEN 以不存在的项目或工作项查询证据
- THEN 返回 404,响应不含凭据与超纲文件系统信息

#### Scenario: 证据关联执行 Run
- WHEN 某工作项有工作流运行记录
- THEN 证据响应携带其 run/job 标识,可跳转既有事件流(/api/runs/:id/events)
