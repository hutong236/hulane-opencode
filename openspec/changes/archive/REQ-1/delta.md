# REQ-1 Delta：已批准 delta 全文快照

批准来源：Gate A 审计于 GitHub Issue #85 审批包评论 7332101245（2026-12-02，
`/hulane_approve REQ-1`，human:hutong236）。以下为该 delta 的逐字快照（场景由审批包
的压缩形式展开为 `#### Scenario:` WHEN/THEN 行，需求正文保持批准原文），两份主规格
智能合并以此为准。

## ADDED Requirements

（capability：workbench-requirement-subtasks，新建主规格
`openspec/specs/workbench-requirement-subtasks/spec.md`——WB-008 任务拆分/分派的行为
基线，对应 PR #80 已交付行为）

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

（capability：workbench-work-item-sync，新建主规格
`openspec/specs/workbench-work-item-sync/spec.md`——WB-009 工单映射同步的行为基线，
对应 PR #81 已交付行为）

### Requirement: 工单创建与链接以幂等键去重

工单链接与离线创建 SHALL 以唯一 idempotency_key 为幂等单元；重放检查 MUST 发生在任何外部调用之前，使断线重试或重启后的同步不会在外部侧产生第二张工单。

#### Scenario: 重试不重复建单

- WHEN 同一 idempotency_key 的创建请求重放
- THEN 外部侧工单总数不变，返回已存链接行

#### Scenario: 重放不触碰外部服务

- WHEN 一个已存在的 key 再次到达
- THEN 不发起任何对 hulane 工具的调用

### Requirement: 离线创建与在线冲刷

创建工单 SHALL 先离线完成（工单存在于仓库本地 Hulane 状态并带 issue_pending），在线窗口到来时才冲刷为 GitHub Issue；冲刷结果（Issue URL、编号、外部 revision）MUST 记入镜像并使状态转为 synced。

#### Scenario: 离线创建可查询待同步状态

- WHEN 离线创建一张工单后查询待同步列表
- THEN 该链接以 pending_local 状态出现在结果中

#### Scenario: 冲刷记录 GitHub 证据

- WHEN 冲刷成功
- THEN 镜像记录 Issue URL 与编号，状态转为 synced，留 flush_synced 事件

### Requirement: 外部状态只读核验，revision CAS 冲突必须显式化

工作台 SHALL 只通过只读核验获取外部状态，并以外部 revision 作 CAS：核验发现 revision 变动时链接 MUST 转为 conflict 且不得自动清除或伪造完成；只有人携带当前 revision 的显式决定才能解除冲突。

#### Scenario: 外部变动成为冲突

- WHEN 核验读到的外部 revision 与镜像不一致
- THEN 链接转为 conflict，页面以明确文案呈现，无任何成功伪装

#### Scenario: 人工解除冲突

- WHEN 人确认外部为准并提交当前 revision
- THEN 链接转回 synced 并留 conflict_resolved 事件

### Requirement: 外部状态写入只经受控通道

工作台 MUST NOT 直接修改仓库的 .hulane/state.json；一切外部读写 SHALL 经 hulane-control MCP 适配器完成，工具失败 MUST 以 502 带工具自身信息返回且镜像保持不变。

#### Scenario: 工具失败不污染镜像

- WHEN hulane 工具调用失败
- THEN API 以 502 返回工具信息，镜像与链接状态保持调用前原样

### Requirement: 一条需求关联多仓库工单并留审计

一条全局需求版本 SHALL 可同时关联多个注册项目各自的 REQ/BUG 工单（每版本每项目一条链接），链接的建立、待同步、冲刷、核验、冲突与解除 MUST 全部留有审计事件；移除链接不得抹除审计。

#### Scenario: 多仓库关联共存

- WHEN 对三个项目分别建立同一需求版本的工单链接
- THEN 三条链接共存且互不影响，各自的事件历史完整可回读
