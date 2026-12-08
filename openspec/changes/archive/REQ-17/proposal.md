# REQ-17 提案：WB-018 跨项目并发调度与资源互斥（Cross Project Scheduler）

（工单号为 REQ-16（GitHub Issue #112，需求源 Issue #22，M4、P0）；归档目录落位 REQ-17——既有
`archive/REQ-16/` 已被 WB-017 多项目工作区隔离的决策史占用，最大编号实查 REQ-16，工单号与归档目录号
解耦为既有先例（REQ-12/13/14/15/16 同），见 decisions.md D6。）

## What（改什么）

给工作台落跨项目调度器（Gate A 批准：Issue #112 评论 7482516609，含需求、Planner 摘要、裁决 D1–D5、
spec delta 全文、测试计划与 AC1–AC10）。复用 jobs 队列做执行，调度器只决定"何时入队哪些"——
`scheduler_tasks` 是状态/审计覆盖层而非第二条队列：

1. **迁移 16 `cross_project_scheduler`**（packages/database）：纯增量两张表——`scheduler_tasks`
   （work_item UNIQUE 绑定、双 FK RESTRICT、快照 json+sha256 CHECK、八态封闭 CHECK、blocked 必有
   reason、派发必有绑定作业的 CHECK、优先级 −100..100）与 `scheduler_task_events`（动作封闭枚举审计、
   CASCADE、时间序索引）；1–15 号迁移零触碰、零 ALTER 零重建零回填；EXPECTED_TABLES +2；升级测试
   照 cross-project-dag-upgrade 先例（v15→v16）+ 迁移 checksum pin 落 project-remote-url.spec。
2. **数据库仓储 `scheduler.ts`**：submit（快照冻结+幂等重放）、runRound（一个 immediate 事务内先结算
   后派发：快照校验和/环拒绝、逐项依赖原因、全局配额、每项目互斥、公平序=优先级降序+最久未派发优先+
   提交先后）、settleRunning（run 终态如实映射，needs_attention/死通道=failed 不伪报 completed）、
   cancel（两段式：未派发即终结/运行中走队列 requestCancel，下游闭包上游取消阻塞）、pause/resume
   （暂停只挡未派发，运行中 409 如实拒绝）、retry（幂等，同事务解除下游上游失败阻塞）、
   unblockClosure/propagateBlocked（闭包逐项审计）；状态迁移 `SchedulerStateError` → API 409。
3. **Worker `scheduler.round`**（apps/worker）：自链轮询（approval-expire 形状）——轮内决策、轮末以新
   幂等键入队下一轮（`WORKBENCH_SCHED_ROUND_MS` 定时，D5）；派发绑定回调在决策事务内
   `createRun`（HULANE_DEV_TEMPLATE 冻结）+ `enqueueWorkflowAdvance`（返回值带 job id，签名按冻结
   兼容原则扩展并记 decisions）；`WORKBENCH_SCHED_MAX_RUNNING` 配额（D5）。禁止长驻 work_item.execute
   作业（占死项目互斥）。
4. **API 调度面**（apps/api `scheduler.ts` + app.ts 注册）：`POST /api/scheduler/tasks`（幂等提交
   201/200）、`GET /api/scheduler/tasks`（state/projectId 过滤）、`GET /api/scheduler/tasks/:id`
   （含事件时间线）、四动作路由 cancel/pause/resume/retry；UUID/状态名单/actor 校验，400/404/409
   既有映射；响应无 repo_root 与本地路径。
5. **Web 调度面板**（apps/web）：/runs 页内新增 SchedulerPanel（D4，不新增导航、不动页面骨架）——
   八态中文标签、阻塞原因、可展开决策事件时间线、四动作按钮；client 严格解码（状态名单、UUID、
   sha256 长度、重复行拒绝），数据全部来自调度 API 零伪造。
6. **规格层**：新能力 `workbench-cross-project-scheduler`（ADDED 9 需求/18 场景，Gate A delta 正文
   逐字——包首标注"8R"与正文 9 个 Requirement 不符，以正文为准，见 decisions.md D7）；
   `workbench-cross-project-dag` MODIFIED 1R（删除"依赖边仅为声明"条款，队列语义不变，既有场景保留）；
   决策史落本目录；`test/specs.test.mjs` pin 随动（capabilities 14→15、archivedIds +REQ-17、
   expectedGroups +REQ-17、需求名钉住）。

## Why（为什么）

需求源 Issue #22：不同项目按 DAG 自动执行，兼顾独立任务并行与同项目单写者；调度决策与阻塞原因可审计；
调度状态 Web 展示并持久化。前置 WB-012/016/017 全部闭环，本单为确定性收敛（autodev 三连败后的手动
全流程收敛）。

## 验收标准（AC1–AC10，Gate A 持久化进工单）

覆盖：并行+依赖等待（Issue 1）、同项目单写者+下游阻塞（Issue 2）、持久化+Web 展示（Issue 3）、两条
钉子、配额公平、取消/暂停/重试、审计无泄露、回归钉、迁移纯追加。

## 明示边界（Gate A）

- D1 指南文档：仓库无 frontend/backend 指南文档——按既有 OpenSpec 规格 + 页面先例执行，补文档另列待定。
- D2 提交模型：显式提交，重复提交幂等重放，提交即快照确认点。
- D3 `work_items.status` 不回写：状态载体为 scheduler_tasks，不动 work-item-sync/requirement-subtasks 规格。
- D4 运行态视图：/runs 页内调度面板，不新增导航 section。
- D5 并发配置面：环境变量 `WORKBENCH_SCHED_MAX_RUNNING` / `WORKBENCH_SCHED_ROUND_MS`，零新表。
- 禁止长驻 work_item.execute 作业（占死项目互斥，死锁）；Hook ≠ OS 沙盒；不做分布式集群；
  Gate B/C 与 #3 不在本项；`hulane/` 预期零 diff。
