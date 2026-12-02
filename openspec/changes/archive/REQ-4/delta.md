# REQ-4 Delta:workbench-job-queue-runtime 与 workbench-workflow-engine 能力(ADDED 快照)

<!-- 本文件是 REQ-4 规划期起草、Gate A 批准(评论 7352241115)并经 Coder 按实读代码校准的 delta 快照(决策史归档)。
     主规格已随实现 PR 智能合并至 openspec/specs/workbench-job-queue-runtime/spec.md 与
     openspec/specs/workbench-workflow-engine/spec.md。两个新能力的条目合并为一个 ADDED 组(对称 REQ-1 先例)。 -->

## ADDED Requirements

### Requirement: 作业入队幂等重放

系统 SHALL 以幂等键(8–128 字符,全库唯一)对作业去重:同一幂等键的重复提交 MUST 返回既有作业
(created 为 false),第二次提交的其他参数不影响落库记录。

#### Scenario: 同幂等键重复提交

- WHEN 以相同 idempotency_key 两次提交作业
- THEN 第二次返回第一次的作业记录且 created 为 false,队列中不产生第二条

### Requirement: 领取受租约与项目互斥保护

系统 SHALL 在单个 BEGIN IMMEDIATE 事务内领取到期作业:领取以带状态守卫的 UPDATE 完成,作业转
为 running 并携 worker 租约与审计尝试行;同项目同时至多一个 running 作业。

#### Scenario: 同项目第二作业不被并发领取

- WHEN 某项目已有 running 作业
- THEN 该项目其余 pending 作业不被任何 worker 领取,直至 running 作业终结

### Requirement: 失败按预算退避重试

系统 SHALL 在尝试预算内让失败作业回到 pending 并按有界指数退避推迟再领;预算耗尽或取消在场时
终结为 failed,不再被领取。

#### Scenario: 预算耗尽终结

- WHEN 作业失败次数达到 max_attempts
- THEN 作业终结为 failed 且不再被领取

### Requirement: 租约回收与审计

系统 SHALL 回收租约过期的 running 作业并为未关闭尝试行写入 lease_expired 结果;取消请求在场或
预算耗尽时 MUST 终结为 needs_attention。

#### Scenario: worker 失联回收

- WHEN 持租约的 worker 超时未续
- THEN 作业被回收、尝试行获得 lease_expired 结果、按取消在场与预算余量决定 pending 或 needs_attention

### Requirement: 取消为请求-确认两段式

运行中作业的取消 SHALL 实现为请求标记加 worker 确认,worker 缺席时由租约回收兜底;失败重试被
取消请求覆盖,重复请求为无副作用重放。

#### Scenario: 运行中作业取消

- WHEN 对 running 作业请求取消
- THEN 作业仅标记取消请求,待 worker 确认或租约回收后终结为 cancelled

### Requirement: 审批等待挂起与恢复

命中审批门的作业 SHALL 由持租约 worker 挂起为 waiting_approval 并释放租约;批准使作业回到
pending 重新入队;再领取时复用原尝试行。

#### Scenario: 批准后重新入队

- WHEN 对 waiting_approval 作业执行批准
- THEN 作业回到 pending,按正常领取流程再次运行

### Requirement: Worker 为独立进程

Worker Runtime SHALL 作为独立进程消费队列;API 进程 MUST NOT 内嵌作业执行循环或回收定时器,
API 关闭不得中断进行中的作业;Worker 停止 SHALL 在当前作业边界有序进行,绝不伪记成功。

#### Scenario: API 重启作业不受影响

- WHEN API 进程重启
- THEN worker 持续消费队列,进行中作业不受 API 生命周期影响

### Requirement: 作业 API 受控暴露

作业的入队/列表/详情/取消/批准 HTTP 接口 SHALL 校验项目与作业标识与 state 名单,按既有错误映射
返回 400/404/409,且不回显本机文件系统路径。

#### Scenario: 未知作业查询

- WHEN 以不存在的作业 ID 查询
- THEN 返回 404 且响应不含文件系统路径

### Requirement: 定义按版本不可变发布

Workflow 定义 SHALL 以(名称,版本)唯一发布并记录规范化 JSON 与 sha256 摘要;同字节重复发布
MUST 返回既有定义;已发布版本 MUST 不可修改。

#### Scenario: 同名同字节重复发布

- WHEN 以相同名称与相同文档字节再次发布定义
- THEN 返回既有定义且 created 为 false,不产生新版本行

### Requirement: 运行冻结定义字节

运行创建 SHALL 冻结其定义字节与摘要进运行行,并为每个定义步骤生成携带依赖与超时的 pending 步骤
行;模板编辑只能产生新版本,永不改写已启动运行。

#### Scenario: 模板编辑不影响已启动运行

- WHEN 一个运行已启动而其定义发布了新版本
- THEN 该运行继续按冻结字节执行,不受新版本影响

### Requirement: 运行与步骤状态机受控迁移

运行与步骤 SHALL 仅沿合法状态迁移,以状态守卫 CAS 写入;步骤失败停住运行,全部步骤 succeeded
或 skipped 时运行结算为 succeeded。

#### Scenario: 非法状态迁移被拒绝

- WHEN 请求一条状态机不允许的迁移
- THEN 迁移被拒绝且当前状态不变

### Requirement: 步骤推进依 DAG 就绪序

步骤仅在其全部依赖 succeeded 或 skipped 时就绪可启动;跳过的步骤其后继视其为已完成。

#### Scenario: 依赖未就绪不得启动

- WHEN 步骤的任一依赖尚未 succeeded 或 skipped
- THEN 该步骤不得启动,启动尝试以冲突错误拒绝

### Requirement: 步骤推进留序审计

每次步骤与运行的状态变化 SHALL 产生同一运行内 seq 严格递增且唯一的执行事件,可按序回放;人工
决策事件标记 human 来源并记录决策人。

#### Scenario: 推进产生顺序事件

- WHEN 一个步骤被推进
- THEN 产生 seq 严格递增的执行事件且可按序回放

### Requirement: 审批门挂起与恢复

命中审批门的步骤 SHALL 挂起为 waiting_approval 并留 approvals 决策记录;批准使步骤结算为
succeeded、运行恢复并由队列续走;拒绝使步骤失败、运行终结为 failed。

#### Scenario: 审批门批准后恢复

- WHEN 人员批准挂起步骤
- THEN 步骤结算为 succeeded,运行恢复并由队列续走推进

### Requirement: 推进经作业队列驱动

Workflow 推进 SHALL 经持久作业队列由独立 Worker 执行(workflow.advance 作业携带
workflow_run_id);门禁挂起推进作业,人工批准后由 API 入队下一次推进;终结运行的推进为无事可
做的成功重放。

#### Scenario: 推进以作业形式入队

- WHEN 触发一次运行推进
- THEN 生成 workflow.advance 队列作业,由 Worker 消费执行,页面关闭后推进继续
