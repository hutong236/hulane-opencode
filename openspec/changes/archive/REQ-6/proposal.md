# REQ-6 Proposal:WB-014——执行事件流:采集管道 + SSE 续传 + /runs 监控页升级

## What

给 Workbench 补上执行的"神经系统":执行侧(worker、opencode.run、workflow 引擎)把发生的事按流
写进统一事件表,/runs 页通过 SSE 实时看到真实执行。

- **迁移 12(`execution_event_streams`)**:`execution_events` 重建——run_id 可空 FK→workflow_runs
  (CASCADE)、step_id 可空 FK→workflow_steps(SET NULL)、job_id 可空 FK→jobs(CASCADE)、project_id
  可空 FK→projects(CASCADE)、CHECK(run_id 非空 OR job_id 非空);INSERT…SELECT 全量搬旧行并经
  workflow_runs→work_items 回填 project_id;索引 ix_events_run_seq(沿用原名)、ux_events_job_seq
  (partial:job 非空且 run 为空)、ix_events_project_time。1-11 迁移字节不动。
- **采集管道**:`ExecutionEventRepository.appendJobEvent/appendRunEvent`——BEGIN IMMEDIATE 内按流
  MAX(seq)+1 分配序号;`WorkflowRepository.appendEvent` 加可选 project_id 参数(既有调用方不变);
  Worker runtime 埋点 job_claimed/job_succeeded/job_failed/job_waiting_approval(source=worker),
  opencode.run handler 埋点 server_started/agent_verified/session_started/prompt_sent/tool_call/
  answer_received(source=opencode);事件写失败只报 stderr、不阻断作业。
- **脱敏层**:`redactPayload`——键名 denylist 递归替换 `[redacted]`、knownSecrets 精确匹配替换
  `[password]`、序列化超 16 KiB 截断留 `…[truncated]`(保持合法 JSON)、数字/布尔不误伤;EventRepository
  落库前统一调用。
- **事件 API**:`GET /api/runs/:runId/events`、`GET /api/jobs/:jobId/events`——after/limit JSON 回放页
  (seq 升序,limit 缺省 200 封顶 1000,附 total),否则 SSE(Last-Event-ID 缺省 0 回放存量 + 500ms
  轮询续写,帧 `id:/event:/data:`,心跳注释行);未知 run/job 404。
- **/runs 监控页**:`RunMonitorPanel`——指挥条(项目/状态筛选、统计、连接状态三态 Tag + 立即重试)、
  左任务树(运行→步骤→作业,四列,失败定位盒)、右实时事件流(倒序表,460px 滚动体 + sticky 表头)、
  断流 warning Alert;数据全部来自真实 API;既有 WorkflowRunsPanel/JobsPanel 原样保留页底 Collapse。
  client.ts 增 `listRunEvents`(严格 decode)与 `streamRunEvents`(fetch+reader 手解帧、断流按
  after=lastSeq 自动重连、seq 去重、live/reconnecting/closed 状态回调)。
  > 返工更正注记:重连游标按 decisions.md D11 裁定实际走 `Last-Event-ID` 请求头(流式请求不带
  > after 查询参数,否则服务端以 JSON 页作答、SSE 永不打开),语义与「以 lastSeq 续传」等价。
- **测试基建**:fake-opencode 增 `FAKE_OPENCODE_ANSWER_TOOLS`(JSON 数组,answer 携带 tool parts,
  与 mock-server.mjs 的形状一致),向后兼容。
- 规格同步(spec_sync_required=true):新能力规格 `workbench-execution-event-stream`(4 需求/6 场景),
  决策史归档 REQ-6,dogfood pin 更新(能力 10→11、归档 +REQ-6)。

## Why

- WB-012/013 之后,执行已经真实发生(队列作业、workflow.advance、opencode.run 会话),但页面只能在
  3 秒轮询里看到状态的"最后一次快照":中间发生了什么、卡在哪一步、为什么失败,数据库里有审计碎片
  (job_attempts、execution_events)却不成流。执行事件流把这些碎片按流组织成严格递增的序号序列,
  SSE 续传让页面成为执行的实时窗口而不加重启丢失;脱敏层保证流水不变成新的凭据泄露面。
- 安全面不扩大:事件只是既有事实的有序投影,落库前统一脱敏;事件 API 只读;监控页零伪造数据。

## 范围裁定(见 decisions.md)

Gate A 包(Issue #92 评论 7366059681)含 delta 全文(4R/6S)与五项 scope_question 裁定;五项原文
在本切片不可达,按 dispatch 转述与实读代码落地的裁定见 decisions.md D2/D3,原文待编排者补录。
