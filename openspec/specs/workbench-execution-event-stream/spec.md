# workbench-execution-event-stream Specification

## Purpose

承载工作台 WB-014 执行事件流的行为基线:采集管道(worker/opencode/engine/human 四来源)、按流统一落库
的严格递增序号、落库前的敏感凭据脱敏、事件 API 的 JSON 回放分页与 SSE 续传,以及 /runs 监控页对真实
执行的实时展示。措辞按实读的 `workbench/packages/database/src/schema.ts`(迁移 12
`execution_event_streams`)、`src/execution-events.ts`、`src/redaction.ts`、
`workbench/apps/worker/src/runtime.ts`、`workbench/apps/worker/src/opencode-run.ts`、
`workbench/apps/api/src/execution-events.ts` 与 `workbench/apps/web/src/components/RunMonitorPanel.tsx`
校准。

## Requirements

### Requirement: 执行事件按流落库且序号严格递增

系统 SHALL 把执行事件统一写入 `execution_events` 表(迁移 12 后的 `execution_event_streams` 结构):
一条事件必须属于一个运行流(run_id 非空)或一个作业流(job_id 非空),两者皆空的 INSERT 被 CHECK
拒绝;每条流内的序号 `seq` 在 BEGIN IMMEDIATE 事务内按 `MAX(seq)+1` 分配(先取写锁再读最大值,跨
进程的并发追加在同一把写锁上排队),因此每条流的序号严格递增、无重复,并受 `UNIQUE(run_id, seq)`
与 `ux_events_job_seq`(job 流部分唯一索引)约束兜底。事件载荷一律为合法 JSON(`json_valid` CHECK),
id 为 36 字符 UUID。

#### Scenario: 并发追加的序号严格递增且唯一

- WHEN 两个独立的数据库连接(如 API 进程与 Worker 进程)交替向同一条流追加事件
- THEN 每次追加在 BEGIN IMMEDIATE 内完成"读最大序号+插入",两条连接看到的事件序号合起来严格递增且无重复,任何一条事件都不因并发而丢失或得到相同 seq

#### Scenario: 无运行且无作业的事件被拒绝

- WHEN 一次追加既不指定 run_id 也不指定 job_id
- THEN INSERT 被 CHECK(run_id IS NOT NULL OR job_id IS NOT NULL) 拒绝,表中不出现无主流的事件行

### Requirement: 敏感凭据零落事件表零出事件 API

系统 SHALL 在每条事件落库前经统一脱敏层:载荷键名命中 denylist(password/token/secret/
authorization/api_key/env 及大小写、camelCase、分隔符变体,含 github_token、db_password 等后缀形态)
时,其值(任意嵌套层级、任意形状)整体替换为 `[redacted]`;调用方提供的 knownSecrets(如本进程启动的
服务的密码)与字符串值精确相等时替换为 `[password]`;数字与布尔值不受误伤;脱敏后序列化超过 16 KiB
的载荷截断为合法 JSON 存根并保留 `…[truncated]` 标记。事件 API 的任何响应不得携带未被脱敏的凭据。

#### Scenario: 凭据键与已知密码零出现

- WHEN 一条事件载荷包含 denylist 键(含嵌套对象中的键)、已知服务密码原文,以及普通数字与布尔字段
- THEN 落库的 payload_json 中凭据键的值为 `[redacted]`、已知密码为 `[password]`、数字与布尔保持原值;经事件 API(JSON 回放与 SSE)读回的结果同样检索不到凭据原文

### Requirement: 事件 API 支持回放、分页与 SSE 续传

系统 SHALL 暴露 `GET /api/runs/:runId/events` 与 `GET /api/jobs/:jobId/events`:query 携带 `after`
或 `limit` 时返回 JSON 回放页(seq 升序;`after` 缺省 0 只回 seq 大于游标的行;`limit` 缺省 200、
封顶 1000,非法值 400),响应含 `total`(该流事件总数);否则打开 SSE 流——先按 `Last-Event-ID` 请求
头(缺省 0)回放存量,再以 500ms 轮询续写新事件,帧格式为 `id: <seq>`、`event: <event_type>`、
`data: <完整 envelope JSON>`,无事件时以注释行心跳保活;未知 run/job 以既有错误映射返回 404 JSON,
绝不打开流。

#### Scenario: after/limit 分页边界与上限

- WHEN 读方以 `after=N`(含 N=0)与不同 `limit` 请求回放页,其中一次 `limit` 超过 1000
- THEN 每页返回 seq 升序、严格大于 after 的事件,`limit` 超过 1000 的请求按 1000 封顶,非法 after/limit 得到 400,响应的 total 与流中事件总数一致

#### Scenario: Last-Event-ID 续传只补后续

- WHEN 一个 SSE 读方以 `Last-Event-ID: N`(N 为它已收到的最大 seq)重新连接
- THEN 流先回放 seq 严格大于 N 的全部存量,再继续推送新追加的事件;seq ≤ N 的事件一帧都不重复发送

### Requirement: 监控页实时展示真实执行

系统 SHALL 让 /runs 监控页以真实 API 数据实时展示执行:指挥条提供项目与状态筛选、跨运行与作业的
统计计数和事件流连接状态三态(实时/重连中含尝试次数与最后 seq/已断开含立即重试);左侧任务树按
运行→步骤→作业四列(名称/状态/耗时/等待原因)展示,失败作业附失败定位(项目/作业/运行 ID 与人可读
原因);右侧事件流为倒序表(时间/seq/来源/事件中文名/载荷摘要悬浮全文)并随 SSE 实时更新;页面断流
时展示警告与立即重试;页面数据全部来自真实 API(listJobs、运行列表、事件流),不伪造演示数据;既有
WorkflowRunsPanel 与 JobsPanel 原样保留在页底折叠区。

#### Scenario: 事件实时到达且页面零伪造数据

- WHEN 一条作业在 Worker 上执行并逐段追加事件(认领、服务就绪、会话建立、提示词、工具调用、回答、完成),而 /runs 页选中该作业
- THEN 页面无需刷新即按 seq 倒序实时看到这些事件(中文名、来源、载荷摘要),任务树与统计来自真实的运行与作业数据,页面上不存在任何演示/伪造数据

### Requirement: 事件批量清理通道
系统 SHALL 提供执行事件的批量清理：DELETE /api/execution-events?before=<ISO> SHALL 删除
occurred_at 早于 before 的事件并返回 {deleted: n}；before 缺失或非法 MUST 以 400 拒绝。
系统 SHALL NOT 提供事件单条删除端点。清理后流的 seq 基线 SHALL 允许重编号：被整流清除的
流再次追加时从 1 重新分配（既有行的严格递增与 UNIQUE 约束不受破坏），SSE 读方 SHALL 以
重连（游标 0）恢复回放。本端点是 append-only 存储的显式清理通道，脱敏层与落库语义不变。

#### Scenario: 批量清理与计数
- WHEN 库中存在 before 前后的事件且发起带合法 before 的批量 DELETE
- THEN 仅 before 前的事件被删除，返回 {deleted: n} 与实际删除行数一致

#### Scenario: 整流清除后新事件重新编号
- WHEN 一条流的事件被全部清理后其运行仍存活并有新事件追加
- THEN 新事件从 seq=1 重新分配，重连的 SSE 读方以游标 0 收到新事件
