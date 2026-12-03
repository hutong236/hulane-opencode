# workbench-requirement-subtasks Specification

## Purpose

承载工作台 M2 需求拆分（WB-008）的行为基线：一个需求版本的已批准影响候选如何拆成
各项目可执行子任务，人如何编辑、统一确认（幂等分派）并排队交接，执行方能看到什么，
以及子任务与不可变需求版本的绑定、审计追溯与同版本依赖防环。本规格描述的行为已在
main `73f2ba0b` 交付（PR #80），本文件为追溯性补规格。queued 子任务的消费方（Worker
运行时）属 M3（WB-012/013），不在本规格范围内。

## Requirements

### Requirement: 子任务只能来自已批准的影响候选

工作台 SHALL 只允许为影响分析候选状态为 approved 的项目起草需求子任务；对未批准、被拒绝或没有候选的项目，起草 MUST 被拒绝且不产生任何数据行。

#### Scenario: 已批准候选可起草

- WHEN 对某需求版本以一个候选已获人工批准的项目发起起草
- THEN 系统为该项目创建一条 draft 状态子任务，并记录 created 审计事件

#### Scenario: 未批准候选被拒绝

- WHEN 对候选为 pending/rejected 或不存在候选的项目发起起草
- THEN 请求以 4xx 失败，数据库不产生新的子任务行

### Requirement: 分派幂等且受乐观锁保护

分派 SHALL 以每版本唯一的 dispatch_key 为幂等单元：同一 key 重放必须返回已存分派结果且不再次生成或确认任何子任务；分派批次中每个子任务 MUST 携带其被读到的 revision，任一不匹配使整个分派失败。

#### Scenario: 重复确认不重复生成

- WHEN 同一 dispatch_key 被提交两次（如双击）
- THEN 第二次返回已存分派与子任务并标注 replayed，无新行、无二次状态迁移

#### Scenario: 过期批次整体失败

- WHEN 分派中某个子任务的 expectedRevision 与当前存储不符
- THEN 整个分派以 409 失败，批次内没有任何子任务被确认

### Requirement: 未确认的子任务对执行方不可见

执行方可读的子任务列表 SHALL 只包含 confirmed 与 queued 状态的子任务；draft 状态 MUST 因构造而缺席，而非靠约定过滤。

#### Scenario: 确认前列表为空

- WHEN 在分派前读取某版本的 runner 可见列表
- THEN 结果不含任何 draft 子任务

#### Scenario: 确认后列表可见

- WHEN 分派确认后再次读取
- THEN 被确认的子任务按计划执行顺序出现在列表中

### Requirement: 子任务与不可变需求版本绑定且历史可追溯

每条子任务 SHALL 绑定一个不可变的需求版本（版本 id 及其内容 sha256 同时在行上），其创建、编辑、确认、排队、删除 MUST 留有含 actor 与时间的审计事件；confirmed/queued 子任务 MUST 拒绝字段编辑，queued 子任务 MUST 拒绝删除。

#### Scenario: 任务可追溯到版本与哈希

- WHEN 读取任一子任务
- THEN 能同时得到其 requirement_version_id 与该版本的内容 sha256，并回读完整事件历史

#### Scenario: 已排队任务冻结

- WHEN 对 queued 子任务发起编辑或删除
- THEN 请求失败且状态不变

### Requirement: 同版本依赖不得成环

子任务依赖 SHALL 仅允许建立在同一需求版本的子任务之间，自引用与成环 MUST 被拒绝；被其他任务依赖的任务 MUST 先解除依赖才可删除。

#### Scenario: 环被拒绝

- WHEN 建立一条会闭环的依赖
- THEN 请求以 409 失败，依赖表不变

### Requirement: 排队交接创建执行工作项

子任务从 confirmed 转为 queued 的同一事务内，系统 SHALL 为其创建执行工作项行（work_items）：
行上携带该子任务的 project_id、requirement_version_id、external_key 等于子任务 id、status 为
queued，payload 记录来源子任务 id 与标题；draft 子任务与仅经分派确认而未排队的子任务 MUST NOT
产生任何执行工作项行；排队的乐观锁 CAS 失败（重复排队或 revision 不匹配）MUST NOT 产生执行
工作项行。

#### Scenario: 排队即交接

- WHEN 对一个 confirmed 子任务以匹配的 expectedRevision 发起排队
- THEN 同一事务内产生恰好一条 work_items 行，其 project_id 与 requirement_version_id 与子任务
  所载一致，status 为 queued，external_key 为该子任务 id

#### Scenario: 重复排队不产生第二行

- WHEN 对已 queued 的子任务再次排队，或携带过期 revision 排队
- THEN 请求以冲突失败，该子任务对应的 work_items 行数不变（仍为一条）

#### Scenario: 确认阶段不建执行工作项

- WHEN 子任务仅被分派确认而从未排队
- THEN 不产生任何对应的 work_items 行
