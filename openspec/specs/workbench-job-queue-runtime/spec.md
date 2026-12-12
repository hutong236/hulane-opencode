# workbench-job-queue-runtime Specification

## Purpose

承载工作台 WB-012 CP2(持久作业队列与独立 Worker Runtime)的行为基线:作业以幂等键落库
(`jobs` 表,迁移 10 job_queue),独立 Worker 进程经共享 SQLite(WAL + busy_timeout +
BEGIN IMMEDIATE)领取、租约保护、心跳续租并完成作业,API 进程只做受控暴露、绝不内嵌执行
循环——作业越过页面关闭与 API 重启继续运行。本规格描述的行为由 PR #84
(feat/workflow-schema)交付,REQ-4 将其重落于 main `a177e96` 之上,措辞按实读的
`workbench/packages/database/src/jobs.ts`、`workbench/apps/worker/src/runtime.ts` 与
`workbench/apps/api/src/jobs.ts` 校准。

## Requirements

### Requirement: 作业入队幂等重放

系统 SHALL 以幂等键(8–128 字符,全库唯一)对作业去重:同一幂等键的重复提交 MUST 返回既有
作业(created 为 false),第二次提交的其他参数不影响落库记录;kind 为 1–100 字符、项目必须
已注册、maxAttempts 介于 1–20,违反以显式错误拒绝。

#### Scenario: 同幂等键重复提交

- WHEN 以相同 idempotency_key 两次提交作业
- THEN 第二次返回第一次的作业记录且 created 为 false,队列中不产生第二条

#### Scenario: 未注册项目被拒绝

- WHEN 以不存在的 projectId 提交作业
- THEN 提交被拒绝并返回项目缺失错误,不落任何作业行

### Requirement: 领取受租约与项目互斥保护

系统 SHALL 在单个 BEGIN IMMEDIATE 事务内领取到期作业:候选为 pending、无取消请求、退避到期
的作业,按创建先后排序;领取以带状态守卫的 UPDATE 完成(两 worker 同抢只有一人成功),作业转
为 running 并携 worker 租约(worker id + 到期时间),attempt_count 递增并打开审计尝试行;同
项目同时至多一个 running 作业,已有 running 作业的项目其余候选被跳过。

#### Scenario: 同项目第二作业不被并发领取

- WHEN 某项目已有 running 作业
- THEN 该项目其余 pending 作业不被任何 worker 领取,直至 running 作业终结

#### Scenario: 两 worker 同抢一作业只有一人成功

- WHEN 两个 worker 在同一事务边界竞争同一 pending 作业
- THEN 仅一个带守卫的 UPDATE 生效,败者不得重复计入尝试或重复执行

### Requirement: 失败按预算退避重试

系统 SHALL 在尝试预算内(attempt_count < max_attempts 且无取消请求)让失败作业回到
pending 并按有界指数退避(5 s 起倍增,封顶 5 分钟)推迟再领;预算耗尽或取消在场时终结为
failed,不再被领取。终结由租约所有者写入:仅持租约的 worker 能完成/失败/取消运行中作业,
租约已失则为冲突,作业由新所有者重新核验。

#### Scenario: 预算耗尽终结

- WHEN 作业失败次数达到 max_attempts
- THEN 作业终结为 failed 且不再被领取

#### Scenario: 失败退避后重试

- WHEN 尝试预算未耗尽的作业失败
- THEN 作业回到 pending 且 next_run_at 按退避推迟,到期后才可再领

#### Scenario: 失租 worker 不能终结作业

- WHEN 不再持有租约的 worker 试图完成或失败作业
- THEN 写入被拒绝(冲突错误),作业状态保持不变

### Requirement: 租约回收与审计

系统 SHALL 回收租约过期的 running 作业:每次回收为未关闭的尝试行写入 lease_expired 结果;
取消请求在场或预算耗尽时作业 MUST 终结为 needs_attention(而非静默成功),否则回到 pending
且立即到期(回收不带失败退避)。心跳续租 SHALL 仅对仍持租约的运行中作业生效,失租心跳为
冲突并中止持有方的工作。

#### Scenario: worker 失联回收

- WHEN 持租约的 worker 超时未续
- THEN 作业被回收、尝试行获得 lease_expired 结果、按取消在场与预算余量决定 pending 或 needs_attention

#### Scenario: 回收立即到期

- WHEN 作业经租约回收回到 pending
- THEN 其 next_run_at 为空,下一次领取即可认领,不附加失败退避

### Requirement: 取消为请求-确认两段式

运行中作业的取消 SHALL 实现为请求标记加 worker 确认:pending 或 waiting_approval 的作业被
请求取消时立即以状态守卫终结为 cancelled;running 作业仅置取消请求标记,由 worker 以
cancelled 结果确认,worker 缺席时由租约回收兜底;失败重试被取消请求覆盖。重复请求与对已终结
作业的请求 MUST 为无副作用的重放。

#### Scenario: 运行中作业取消

- WHEN 对 running 作业请求取消
- THEN 作业仅标记取消请求,待 worker 确认或租约回收后终结为 cancelled

#### Scenario: 待运行作业即时取消

- WHEN 对 pending 或 waiting_approval 作业请求取消
- THEN 作业立即终结为 cancelled,不再被领取

### Requirement: 审批等待挂起与恢复

命中审批门的作业 SHALL 由持租约 worker 挂起为 waiting_approval 并释放租约(挂起属于当前打开
的尝试行,再领取时复用该尝试行不新开);批准使作业回到 pending 重新入队。挂起与恢复均以状态
守卫写入,竞争者收到冲突错误。

#### Scenario: 门禁挂起释放租约

- WHEN worker 报告作业等待审批
- THEN 作业转为 waiting_approval 且租约字段清空,原尝试行保持未关闭

#### Scenario: 批准后重新入队

- WHEN 对 waiting_approval 作业执行批准
- THEN 作业回到 pending,按正常领取流程再次运行

### Requirement: Worker 为独立进程

Worker Runtime SHALL 作为独立进程消费队列:每轮先回收失租作业再领取到期作业,单线程逐个执
行;心跳定时器 MUST NOT 阻止进程退出;API 进程 MUST NOT 内嵌作业执行循环或回收定时器
(API 侧 jobs 模块只写入队列),API 关闭不得中断进行中的作业;Worker 收到停止信号 SHALL 在
当前作业边界有序停止,绝不把在途作业伪记为成功。

#### Scenario: API 重启作业不受影响

- WHEN API 进程重启
- THEN worker 持续消费队列,进行中作业不受 API 生命周期影响

#### Scenario: 停止不伪造成功

- WHEN Worker 收到停止信号
- THEN 运行时在当前作业边界停止,在途作业经退避回到 pending 或经租约回收,不得被伪记为成功

### Requirement: 作业 API 受控暴露

工作台 SHALL 提供作业 HTTP 接口:入队 `POST /api/jobs`(幂等重放,201/200)、列表
`GET /api/jobs`(可按 projectId 与逗号分隔 state 过滤)、详情 `GET /api/jobs/:jobId`(含
按时间排序的尝试行)、取消请求 `POST /api/jobs/:jobId/cancel`、批准 `POST
/api/jobs/:jobId/approve` 与演示回声 `POST /api/jobs/echo`。接口 SHALL 校验项目与作业标识
(UUID)与 state 名单,按既有错误映射返回 400/404/409,且不回显本机文件系统路径。

#### Scenario: 未知作业查询

- WHEN 以不存在的作业 ID 查询
- THEN 返回 404 且响应不含文件系统路径

#### Scenario: 非法过滤参数被拒绝

- WHEN 列表查询携带非法 projectId 或未知名的 state
- THEN 返回 400,不泄露任何作业行

#### Scenario: 幂等键重放在 API 可见

- WHEN 以同一幂等键向 POST /api/jobs 重复提交
- THEN 首次返回 201,其后返回 200 与同一作业记录

### Requirement: 作业删除与终态批量清理
系统 SHALL 提供终态(succeeded/failed/cancelled)作业的单条删除与批量清理通道：
DELETE /api/jobs/:jobId 仅对终态作业生效并返回 204，job_attempts 与该作业的事件流随外键
级联消失，重复删除返回 404；非终态(pending/running/waiting_approval/needs_attention)作业
删除 MUST 以 409 拒绝。批量 DELETE /api/jobs?state=terminal&before=<ISO> SHALL 在单事务内
仅清除 created_at 早于 before 的终态作业并返回 {deleted: n}，同事务 MUST 将引用被删作业的
scheduler_tasks.execution_job_id 置 NULL；before 缺失或非法 MUST 以 400 拒绝。删除端点
SHALL 携带 ?actor= 且响应不回显本地路径。

#### Scenario: 终态作业删除级联清零
- WHEN 对一个 succeeded 作业发起 DELETE 且其带有尝试行与事件流
- THEN 返回 204，job_attempts 与作业流事件行数为零，二次删除返回 404

#### Scenario: 非终态作业拒绝删除
- WHEN 对 pending/running/waiting_approval/needs_attention 任一状态的作业发起 DELETE
- THEN 返回 409，作业行与状态不变

#### Scenario: 批量清理只触及 before 前的终态行
- WHEN 批量 DELETE 携带 state=terminal 与 before，库中存在 before 前后的终态作业与活跃作业
- THEN 仅 before 前的终态作业被清除并返回精确计数，引用它们的调度行 execution_job_id 置 NULL，
  活跃作业与 before 之后的作业原样保留
