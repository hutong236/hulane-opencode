# REQ-17 决策史（裁定日志）

按裁定时间排序；每条含依据与代码证据。Gate A 批准：GitHub Issue #112 评论 7482516609（含需求、
Planner 摘要、裁决 D1–D5、spec delta 全文、测试计划与 AC1–AC10）。对应实现分支：
`feat/cross-project-scheduler`（基于 origin/main `07ae769`）。工作单号为 REQ-16。

## D1 指南文档：无 frontend/backend 指南文档，按规格+先例执行（Gate A 裁定，采纳）

- 依据：实查仓库根与 `docs/`，无 frontend-ui-guidelines / backend-guidelines 文档（Gate A 包 D1 原文
  即按此裁决）。
- 裁定：UI 不变量取既有 OpenSpec 规格 + 页面先例——设计令牌、明暗双主题、antd 既有组件、零新依赖、
  面板随 /runs 页内既有布局（同 WB-016 把 DAG 图放进 /workflows 页内面板的先例）；补指南文档另列
  待定，不阻塞本项。实现侧 SchedulerPanel 全部走 antd 既有组件与共享令牌类，无新依赖、无组件库源码
  分叉、无 `transition: all`。

## D2 提交模型：显式提交（Gate A 裁定，采纳 Planner 建议）

- 裁定：调度任务经提交入口进入调度；重复提交为无副作用重放（同工作项至多一条调度行、审计不新增提交
  事件）；提交即钉子 2"确认的 DAG 版本"的落点——提交时把该工作项当时stored 依赖边集固化为
  `dag_snapshot_json` + sha256。不采用"全部 queued 自动纳入"。
- 代码落点：`packages/database/src/scheduler.ts` `submit()`（UNIQUE work_item_id + 幂等重放）；
  迁移 16 的 UNIQUE 约束为最终防线（scheduler-upgrade.spec 钉住）。

## D3 work_items.status 不回写（Gate A 裁定，采纳）

- 裁定：调度状态载体为 `scheduler_tasks.state` 八态；`work_items.status` 不回写——保留 WB-016 的
  诚实声明与 BUG-8 既有裁定，不动 work-item-sync / requirement-subtasks 两个能力规格。
- 代码证据：全仓 grep 无任何对 `work_items.status` 的调度侧 UPDATE；依赖满足判定 JOIN
  `scheduler_tasks.state`（完成态只认 completed）。

## D4 运行态视图：/runs 页内调度面板（Gate A 裁定，采纳）

- 裁定：不新增导航 section、不动页面骨架，`page_design_needed=false`。
- 代码落点：`apps/web/src/App.tsx` 的 `/runs` 分支以 Space 纵向叠加 RunMonitorPanel + SchedulerPanel；
  面板数据全部来自 `/api/scheduler/*`，client 严格解码（八态名单、UUID、sha256 长度、重复行拒绝、
  事件动作名单），零本地伪造行。

## D5 并发配置面：环境变量（Gate A 裁定，采纳；默认值实现期定）

- 裁定：`WORKBENCH_SCHED_MAX_RUNNING`（全局最大 running，默认 4，非法值启动即 fail loudly）与
  `WORKBENCH_SCHED_ROUND_MS`（轮询间隔，默认 5000ms，正整数校验），零新表；每项目至多 1 的写互斥
  不可配置——它是调度器自身不变量，叠加在作业队列领取互斥之上形成双保险。
- 代码落点：`apps/worker/src/scheduler.ts` `schedulerEnvOptions()` / `DEFAULT_MAX_RUNNING` /
  `DEFAULT_ROUND_INTERVAL_MS`；`packages/database/src/scheduler.ts` `MIN_MAX_RUNNING=1`。

## D6 归档目录落位 REQ-17（工单号 REQ-16 与归档号解耦，既有先例）

- 情况：本切片工单号为 REQ-16（worktree `.hulane/worktrees/REQ-16`），但 `openspec/changes/archive/
  REQ-16/` 在基线上已被 WB-017 多项目工作区隔离的决策史占用（其工单号为 REQ-13，同样解耦落位）；
  实查 archive 下最大编号为 REQ-16。目录名全局唯一。
- 裁定：落位 `REQ-17`（archive max+1）。派单预判「预计 REQ-17」，实查一致。先例：REQ-12（工单
  REQ-5）、REQ-13（工单 BUG-8）、REQ-14（工单 REQ-9）、REQ-15（工单 REQ-11）、REQ-16（工单 REQ-13）。

## D7 规格合并与 Gate A 包文字出入（实读校准，非语义变更）

- **"ADDED 8R" 标注与 delta 正文 9 个 Requirement 不符**：Gate A 包 affected_capabilities 写
  「workbench-cross-project-scheduler（新建，ADDED 8R）」，但其 delta 正文逐字含 9 个 `### Requirement:`
  （提交持久化/派发时依赖强制/快照唯一权威/单写者配额/公平防饥饿/取消暂停重试/可审计/API 受控暴露/
  运行态视图）。裁定：**以 delta 正文为准（逐字）**，新能力规格落 9 需求 18 场景；包首计数视为摘要
  笔误，不改动 Gate A 包。
- **dag MODIFIED 的场景合并**：按派单合并规则「MODIFIED 替换 delta 声明的场景、保留 delta 未提及的
  既有场景」——既有场景「有依赖边时队列互斥照旧」delta 未提及，予以保留；故合并后该需求含 3 场景
  （delta 的 2 个逐字 + 保留的 1 个），需求数仍为 5。delta 快照本身只含 delta 声明的 2 个场景（快照
  = delta 原文，不含保留场景）。
- **Purpose 一致性小修**：dag 规格 Purpose 中「依赖边在本批为声明性：排队与分派不拦截依赖满足（强制
  消费属 WB-017/018）」与新 MODIFIED 需求正文矛盾，改为指向 workbench-cross-project-scheduler 能力；
  其余 Purpose 段落逐字不动。
- **enqueueWorkflowAdvance 签名扩展**：既有签名返回 void；调度派发需在决策事务内记录绑定作业 id，
  按冻结兼容原则改为返回 `{ job, created }`（既有键与行为不变，全部既有调用方编译通过）。

## D8 悬挂事故与并发测试的有界性约定（续作轮裁定）

- 情况：第 1 轮 Coder 在 8.5 小时无进展、无存活测试进程、无文件写入的硬证据下被强制终止。实读其
  遗留源码判定：调度决策路径无天然死锁——`runRound` 全程同步、单个 BEGIN IMMEDIATE 事务内完成，
  派发回调（createRun/enqueueWorkflowAdvance）在同一连接上以 savepoint 嵌套， jobs 互斥在 claim 时
  强制、enqueue 不互斥；WAL + busy_timeout=5000 下双连接竞争表现为重试或 SQLITE_BUSY 异常而非挂死。
  最可能死因：测试侧**无界等待**（如 `await runtime.run()` 的永续轮询、或无截止的 while 轮询）。
- 裁定：本仓库所有调度并发测试**必须有界**——每测试 node:test 显式 timeout、驱动循环 maxTurns+
  墙钟 deadline 双上限、等待一律有限次轮询；SQLITE_BUSY 视为重试节拍不吞真错误。禁止在测试内
  `await runtime.run()`（永续循环），一律以公开的 `turn()` 驱动。此约定记入本文件供后续轮次遵循。

## R2 双验证收口与编排者补充裁定（2026-12-08）

- Tester **passed**（全部实跑）：database 160/160、worker 78/78、api 131/131、web 74/74、根 208/208、specs pin 8/8；全套浏览器 e2e `--retries=0` 27 文件/99 tests：96 passed + 3 双门禁 skip + 0 failed；AC1–AC10 逐条 PASS；"提交后加边不改已提交判定"由 Tester 临时脚本手工实测补证（通过）。
- Reviewer **approve**（零 blocker）：钉子 1/2 的实现与测试逐字核实（scheduler.ts:342-393 派发事务、:185-196/:578 快照固化与只读判定、篡改/含环 fail-closed）；并发测试有界性（D8）实测执行；hulane/ 零 diff、迁移 1..15 逐字节未动复核成立。
- **补充裁定（Reviewer concern-2）**：`waiting_approval` 的调度任务**不计入**全局配额与每项目互斥——两处查询均以 `state='running'` 计数。理由：与作业队列自身的 waiting_approval 语义同形（挂起等待审批不占执行位）；实际执行仍被 jobs claim 互斥串行化，第二道保险闭合；规格场景以 running 定义派发占用，本裁定为 SHALL 语义的澄清而非放宽。后续 delta 若收紧措辞，以本裁定为基线。
- **后续 checkpoint 清单（记录，不阻塞）**：concern-1——Gate A 测试计划的 e2e 列（两项目并行+依赖链端到端、同项目串行、失败/取消链路、配额行为）由 worker 多 runtime 共库层等价覆盖，浏览器级调度标本留待独立小任务；AC3 的"重启后打开面板比对"复合场景由四层测试拼接覆盖，无单次端到端演示；面板视觉基线（明暗/焦点环/reduced-motion）需人工过目。
- 自报数字勘误：handoff 原 worker 84/api 117/web 71 与 e2e "26 文件/97 tests" 为 Coder 笔误，实测 78/131/74 与 27 文件/99 tests，文档已更正。
