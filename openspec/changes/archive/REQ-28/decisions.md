# REQ-28 决策史(工单 REQ-37 / WB-027 CP3 agent/mcp/project_task 三类步骤执行器,安全语义收敛版)

裁决来源:Gate A 审批包(Issue #155 评论 7564835493,2026-12-10,经
`gh api repos/hutong236/hulane-opencode/issues/comments/7564835493` 逐字取回,以包原文为准;
业主人工批准落档 Issue #155 评论 7572454680,逐字「批准」)。`delta.md` 为包内两节 spec delta
(workflow-engine「Spec Delta 全文」+ crash-recovery「MODIFIED(随本包生效)」)的逐字记录,
一字未动;合并后 workflow-engine 16R/53S → 18R/61S(既有五十三场景中五十二个保留、一个
被取代——「无执行器的新类型推进失败关闭」场景由三类步骤的区分语义取代,两个 MODIFIED 需求
按包正文整块替换:新步骤类型 2→5、发布期校验 5→6,ADDED 2+2,新增场景合计 9,53−1+9=61),
crash-recovery 6R/15S → 6R/16S(分工边界 3→4 场景,其余五个需求零改动)。

## D0 工单号与归档目录号解耦

实查 `openspec/changes/archive/` max = REQ-27(REQ-36/WB-027 CP2 占用),本单落位 max+1 =
**REQ-28**;工单号 REQ-37 与归档目录号解耦的既有规则照旧(REQ-22/REQ-23/REQ-27 先例)。

## D1 agent 委托执行 = (a) 只读代理(转录 + 实现层落实)

`workflow-advance.ts` default 分支:带合法 instruction 的 agent 步骤沿既有 `enqueueDelegateJob`
以 `wf-delegate-<runId>-<stepKey>` 幂等键入队 `opencode.run`;执行 agent 恒为
READONLY_AGENT_ID(readonly-agent.ts/managed-server.ts/opencode-run.ts 只读证明链零改动,
零适配器改动);无 instruction 时沿委托先例 recorded 结算(agent 步骤加入 recorded 协作集合,
与 intake/design/review 同语义);具名 agent 仅作发布期校验,永不被执行。实现层补充:结算
output 增 `agent` 字段——结果携带 agent 名时如实读之,否则记 `READONLY_AGENT_ID`(该 handler
在每次提示前重证并只切换到只读代理,证伪即拒答,故缺省即只读代理,与实际执行者一致)。

## D2 mcp 只读校验执行器 = (c)(转录 + 实现层落实)

新增 `apps/worker/src/workflow-mcp.ts` 注入式 delegate(worker/src/index.ts 沿 worktree 先例
注册)。只读接缝:适配器既有 `listMcpServers`(client.ts:400,与 WB-026 CP3 探测同一 GET)。
默认探测实现:`opencode_servers` 记录仅 attached+running+base_url 可询问(OpenCodeHttpAdapter
无密码只读列表读取,10s 有界);managed(密码只在启动进程内)/无记录/非 running/询问失败一律
如实 not-held。判定:精确 `connected` → 以 status 证据结算 succeeded(output 仅
server/status/checked_at,不含宿主错误文本、凭据、本地路径);`disabled`/`failed`/`needs_auth`/
`pending`/受保护 hulane-control(执行期与发布期双重拒绝)/宿主未持有 → 人可读失败关闭。
零进程断言沿 mcp-probe.spec.ts 的 ps 进程集合快照先例(执行前后子进程集合不变),宿主只收到
`GET /api/mcp` 且仅此一读(mock 请求日志断言)。

## D3 project_task 维持 fail-closed = (c)(转录)

default 尾部语义不变:无执行器即「步骤类型 project_task 没有已注册的执行器」失败关闭,后继
pending,审计事件在案。既有回归(workflow-advance.spec.ts 环境类步骤用例)更新后语义等价:
project_task/mcp 断言保持失败关闭;agent 断言按 D1 更新为 recorded 结算(该用例的 handler 为
裸构造、不注册 mcp delegate,mcp 仍走 no-executor 失败关闭——生产 worker 恒注册 mcp 执行器,
两者同属失败关闭族)。UI/预览侧 project_task 保持「将失败关闭」标注。

## D4 发布期 project 存在性事实(转录 + 实现层落实)

`workflow-publish.ts` PublishEnvironmentFacts 增 `projects?` 维度(id+slug;可选字段保证既有
facts 构造与全部 app.inject 测试零改动通过),这是该文件唯一被批准的语义改动。校验:文档含
project_task 步骤而 facts 缺 projects 维度 → 「注册项目清单不可用…fail-closed」拒绝;具名目标
按 id 与 slug 双形匹配注册清单,不在即逐项拒绝(「不落任何行」由既有单事务保证)。apps/api
`environmentFacts` 同步组装 projects(来源=注册清单 projects 表,与 agent/mcp 配置发现分开,
读失败随 facts 整体 fail-closed);factsProjectOf 链(绑定优先、显式覆盖)零改动沿用。
测试三例双写:存在(slug/id 双形)发布落行、不存在拒发不落行、facts 缺维度拒发。

## D5 恢复与结算一致性(转录 + 实现层落实)

结算扫描 isDelegateKind(workflow-advance.ts:10/:122)扩入 agent(schema 侧
DELEGATE_STEP_KINDS 冻结,扩展落 worker 侧列表)。`packages/database/src/recovery.ts`
scanCrashResidues(:534/:538)崩溃残留排除清单同步扩入 agent——运行中 agent 步骤不判残留,
其结算与补入队归引擎委托结算链;spec 层 crash-recovery MODIFIED 加第 4 场景钉死。一致性
断言:database recovery.spec.ts 扫描用例增运行中 agent 步骤并断言排除清单同时含 intake 与
agent。

## D6 预览标注收窄(转录 + 实现层落实)

web 侧模拟推进(workflow-canvas.ts `annotate`):agent 改「将以只读代理执行」(有指令
readonly-agent tone/无指令记录态结算,沿委托先例双态)、mcp 改「将以校验型执行」、
project_task 保持「将失败关闭」;零写入不变。实现层补充:节点卡诚实态徽章同步收窄——agent
「只读代理」、mcp「校验执行」、project_task 保持「暂无执行器」(徽章的诚实性承诺在 CP3 后
若不改将谎报 agent/mcp 无执行器);属性侧栏 Alert 分 kind 三态;预览抽屉 tone 配色随新 tone
扩展。既有 web 单测与 e2e(workflow-designer.spec)的 agent 标注断言按 D6 更新。

## 实现层补充裁决(不与包冲突,照实读裁决)

- **漂移失败关闭的触发点**:包场景「具名的 agent 在执行时点不存在或不可用」由只读证明链的
  两个既有拒绝形状承载——workbench-readonly 在启动证明/执行前重证「不存在」(there is no
  agent named)或「不可用」(not proven read-only)时,`opencode.run` 作业以人可读原因失败,
  结算扫描将步骤失败关闭、后继 pending、`step_failed` 审计事件在案。具名 agent 永不被执行
  (红线一),worker 侧无 agent 清单发现源,不新造发现管道;两形状以 fake-opencode
  (`FAKE_OPENCODE_AGENT=unsafe`/`=none`)逐字断言。
- **mcp 步骤的 executor 注册面**:`createWorkflowAdvanceHandler` 裸构造(单测)不注册 mcp
  delegate → no-executor 失败关闭;生产 worker(`worker/src/index.ts`)恒注册 → 校验型执行。
  两者均为失败关闭语义,不产生静默跳过路径。
- **受保护条目执行期拒绝**:worker 侧不 import apps/api 的 config-scan,`hulane-control` 常量
  按值镜像(workflow-mcp.ts 内注释指认 config-scan.ts:34 来源);发布期禁用语义
  (workflow-publish.ts:97-98)零改动。
- **e2e 拓扑**:e2e worker 为真实独立进程且不持有宿主服务,失败关闭轨(mcp 宿主未持有/
  project_task 无执行器)走生产注册面;主流程轨为 agent 委托(fake-shim opencode.run)。
