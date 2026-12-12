# workbench-cross-project-scheduler Specification

## Purpose

承载工作台 WB-018（REQ-16，Gate A 已批）跨项目并发调度与资源互斥的行为基线：把执行工作项显式提交进
调度（D2），调度器只决定"何时入队哪些"——`scheduler_tasks` 是状态/审计覆盖层而非第二条队列，执行
复用既有工作流引擎与作业队列（WB-013/017/012 全部既有语义），派发 = 提交时快照的依赖集全部满足后，
同一事务内 createRun（冻结模板）+ enqueueWorkflowAdvance。两条钉子：①依赖满足在派发事务内强制；
②执行只引用提交时快照的依赖集（`dag_snapshot_json`+sha256，提交即确认点）。并发配额为全局最大
running（D5 环境变量）+每项目至多 1（与 jobs 互斥双保险）；公平性 = 优先级降序 + 最久未派发优先 +
提交先后，确定性可重放。状态机落 `scheduler_tasks` 八态，`work_items.status` 不回写（D3）；worker 侧
`scheduler.round` 自链轮询；调度面 API；/runs 页内调度面板（D4）。审计记 actor/动作/原因/关键 id，
绝不记提示词原文或本地路径。本规格描述的行为由实读的
`workbench/packages/database/src/{schema,scheduler}.ts`、`workbench/apps/worker/src/scheduler.ts`、
`workbench/apps/api/src/scheduler.ts`、`workbench/apps/web/src/components/SchedulerPanel.tsx` 与
`workbench/apps/web/src/api/client.ts` 校准。

## Requirements

### Requirement: 调度任务显式提交并持久化调度状态

系统 SHALL 提供把执行工作项显式提交进调度的入口:同一工作项 SHALL 至多一条调度行(重复提交为无副作用重放),
提交 SHALL 绑定该工作项的需求版本与当时的依赖边快照;调度状态(runnable/blocked/waiting_approval/running/
failed/paused/cancelled/completed)SHALL 持久化并在 API 重启后存活,任何视图 SHALL NOT 伪造状态。

#### Scenario: 重复提交无副作用重放

- WHEN 对已提交的执行工作项再次提交
- THEN 返回既有调度行,不产生第二条,审计不新增提交事件

#### Scenario: 调度状态持久化

- WHEN 调度行进入 blocked/running 等状态后 API 进程重启
- THEN 状态从数据库读出且与重启前一致

### Requirement: 依赖满足在派发时强制(REQ-11 裁决 D1)

调度器 SHALL 在派发事务内校验快照依赖集:存在未满足依赖(未完成/未成功)的工作项 SHALL NOT 被派发执行,
SHALL 转 blocked 并记录逐项原因(依赖 id 与其状态);依赖全部满足 SHALL 在同一事务内派发;上游终结失败或
被取消时,其传递闭包内的下游 SHALL 转 blocked 且原因为上游失败/上游取消,并留逐项审计。

#### Scenario: 依赖未满足不派发

- WHEN 调度轮询时某任务的快照依赖中存在未完成项
- THEN 该任务不被派发任何执行作业,状态为 blocked 且阻塞原因列出未满足依赖

#### Scenario: 依赖满足即派发

- WHEN 快照依赖集全部到达完成态
- THEN 调度器在同一事务内派发执行并留 dispatched 审计

#### Scenario: 上游失败阻塞下游

- WHEN 某任务的执行终结为 failed
- THEN 其直接与间接下游全部转 blocked,原因为上游失败,并各留一条审计

### Requirement: 执行只引用提交时快照的依赖集

执行判定 SHALL 只读取提交时固化的依赖快照(边集 + 校验和);运行期对依赖图的编辑(加边/删边/环修复)
SHALL NOT 改变已提交任务的派发判定;快照被外部篡改或含环时调度器 SHALL 拒绝派发并给出人可读原因,
绝不伪报满足。

#### Scenario: 提交后删边不影响已提交任务

- WHEN 任务已提交后其依赖边被移除
- THEN 该任务的派发判定仍按快照等待原依赖,不受删边影响

#### Scenario: 提交后加边不影响已提交任务

- WHEN 任务已提交后被新增一条依赖边
- THEN 该任务仍按快照判定,新边只影响其后新提交的任务

### Requirement: 同项目单写者与并发配额

调度器 SHALL 保证同一项目同时至多一个被派发的调度任务(与作业队列的项目互斥形成双保险), SHALL 施加
全局最大并发运行数配额,超配额的任务 SHALL 保持 runnable 不派发;两个任务 SHALL 永不共享同一活跃
Worktree(每工作项至多一个活跃工作区且路径全局唯一为既有防线)。

#### Scenario: 同项目第二任务不派发

- WHEN 某项目已有 running 调度任务且另一同项目任务依赖已满足
- THEN 后者不被派发,保持 runnable 待轮询,任何时刻同项目至多一个执行中的工作项

#### Scenario: 全局配额耗尽不派发

- WHEN 运行中调度任务数已达全局配额
- THEN 其余可运行任务本轮不派发,配额释放后按公平序派发

### Requirement: 优先级公平与防饥饿

派发次序 SHALL 按优先级降序、同优先级按最久未派发优先、仍并列按提交先后,且次序 SHALL 确定性可重放;
持续有高优先级提交时低优先级可运行任务 SHALL 仍最终被派发(无永久饥饿)。

#### Scenario: 同优先级最久未派发优先

- WHEN 多个同优先级任务竞争一个空闲配额
- THEN 上次派发时间最早(或从未派发)者被派发

#### Scenario: 低优先级不被永久饿死

- WHEN 高优先级任务持续进出而配额反复释放
- THEN 低优先级任务在有限轮次内被派发

### Requirement: 取消、暂停、继续与重试幂等

取消 SHALL 请求终止在途执行(未派发即终结;运行中走作业两段式取消)并把下游置为上游取消阻塞;暂停
SHALL 仅阻止未派发任务被派发(运行中任务不中断,如实声明);继续 SHALL 解除暂停恢复调度;失败任务的重试
SHALL 幂等(同一次重试永不产生两条执行轨迹),重试成功 SHALL 解除其下游的上游失败阻塞并按依赖重新判定。

#### Scenario: 取消阻塞下游

- WHEN 对运行中任务发起取消并经 worker 确认终结
- THEN 任务终态 cancelled,其下游转 blocked 原因为上游取消

#### Scenario: 暂停只挡未派发

- WHEN 对 runnable 任务暂停,而对另一 running 任务暂停
- THEN 前者不被派发直至继续;后者继续运行不中断,暂停事件如实记录范围

#### Scenario: 重试幂等

- WHEN 对 failed 任务发起重试后重复发起
- THEN 至多一条新派发轨迹,重复请求为无副作用重放

### Requirement: 调度决策与阻塞原因可审计

每次状态迁移(提交/阻塞/解除阻塞/派发/绑定/失败/下游阻塞/暂停/继续/取消/重试/完成)SHALL 在同一事务
留一条含 actor、动作、原因与关键 id 的审计事件;blocked 状态 SHALL 始终携带人可读原因;审计 SHALL NOT
记录提示词原文或任何本地文件系统路径。

#### Scenario: 阻塞留因可查

- WHEN 任务因依赖未满足进入 blocked
- THEN 审计表新增 blocked 事件,含未满足依赖 id 列表与人可读原因,可按任务时间序回放

### Requirement: 调度状态 API 受控暴露

工作台 SHALL 提供调度 HTTP 接口:提交、列表(可按状态/项目过滤)、详情(含事件时间线)、取消、暂停、
继续、重试;接口 SHALL 校验 UUID 与状态名单,按既有错误映射返回 400/404/409,幂等提交返回 201/200;
响应 SHALL NOT 含 repo_root 或本地路径。

#### Scenario: 非法参数被拒绝

- WHEN 以非 UUID 工作项或未知状态过滤调用调度接口
- THEN 返回 400,不泄露任何行

#### Scenario: 未知任务操作被拒绝

- WHEN 对不存在的调度任务发起取消
- THEN 返回 404 且响应不含本地路径

### Requirement: 运行态视图如实展示调度状态

工作台页 SHALL 在既有执行监控页内展示调度状态面板:各任务的调度状态、阻塞原因与最近决策事件,数据
SHALL 全部来自调度 API,页面 SHALL NOT 伪造任何数据;面板 SHALL 遵循页面既有布局与设计令牌,不新增
依赖。

#### Scenario: 面板零伪造数据

- WHEN 打开执行监控页的调度面板
- THEN 展示的状态、原因与事件与调度 API 返回逐字一致,无本地生成内容

### Requirement: 调度任务删除与终态批量清理
系统 SHALL 提供终态(failed/cancelled/completed)调度任务的单条删除与批量清理：DELETE
/api/scheduler/tasks/:id 返回 204 且 scheduler_task_events 随级联消失；活跃态
(runnable/blocked/waiting_approval/running/paused) MUST 以 409 拒绝——活跃任务不可经
删除通道消失，调度轮对终态行删除零感知。批量 DELETE /api/scheduler/tasks?state=terminal&
before=<ISO> SHALL 返回 {deleted: n}。当作业或运行被其删除通道清除时，调度行 SHALL 保留
且执行绑定指针(workflow_run_id/execution_job_id)在同一事务内置 NULL，审计历史不丢。

#### Scenario: 活跃任务拒绝删除
- WHEN 对 runnable 或 running 的调度任务发起 DELETE
- THEN 返回 409，任务行与状态不变，后续调度轮继续按原状处理

#### Scenario: 终态任务批量清理
- WHEN 批量 DELETE 携带 state=terminal 与 before
- THEN 仅 before 前的终态任务清除并返回精确计数，事件行随删，活跃任务不受触碰
