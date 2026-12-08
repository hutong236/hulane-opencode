# REQ-18 Delta：workbench-crash-recovery 新能力（6 ADDED 需求快照）+ workbench-workflow-engine MODIFIED（1 需求快照）

<!-- 本文件是 Gate A 批准（Issue #115 评论 7503930262）的 spec delta 快照（决策史归档），逐字落盘。
     主规格已随实现合并：workbench-crash-recovery 为新能力（openspec/specs/workbench-crash-recovery/
     spec.md，6 需求 15 场景逐字一致）；workbench-workflow-engine 按 MODIFIED 合并（openspec/specs/
     workbench-workflow-engine/spec.md「运行与步骤状态机受控迁移」正文按 delta 替换，delta 未提及的
     既有三个场景按合并规则保留，需求总数 9 不变）。
     归档目录落位 REQ-18：工单号为 REQ-17，但既有 REQ-17 目录已被 WB-018 跨项目调度占用，
     取 archive 实查 max+1，工单号与归档号解耦（见 decisions.md D6）。 -->

## ADDED Requirements

### Requirement: 恢复对账只读外部事实
Recovery/Reconciler 对账 SHALL 只调用只读事实源(hulane_status、OpenCode 服务注册表、
本地 git/文件系统检查),MUST NOT 在恢复通道内调用任何产生副作用的工具(hulane_flush、
hulane_worktree_create、会话创建、提示词发送);外部事实不可达时发现 SHALL 保持 open,
不得伪记已对账或改写目标状态。

#### Scenario: 对账只读
- WHEN 恢复轮询为某个打开发现读取外部事实
- THEN 仅调用只读工具,创建类工具零调用,不产生任何新 Issue/worktree/会话

#### Scenario: 外部超时不伪造
- WHEN 外部事实源在对账期限内未应答
- THEN 发现保持 open 并记录超时事实,目标状态不变

### Requirement: 与既有租约恢复和调度器恢复的分工边界
恢复通道 MUST NOT 重复既有恢复语义:不回收作业租约、不自行改变运行中作业状态(除本能力
定义的人工处置)、不重复 workbench-workflow-engine 的委托步骤结算扫描与确定性键补入队、
不重复 workbench-cross-project-scheduler 的 settleRunning 结算、不触碰任何
waiting_approval(作业/门禁步骤/调度任务)且不回写 work_items.status(D3);审批超时
收割仍归 approval.expire,租约回收仍归作业队列。

#### Scenario: 不回收租约
- WHEN 恢复轮询遇到租约未过期的 running 作业
- THEN 不做任何状态写入,租约语义仍归作业队列(WB-012 reclaimExpired)

#### Scenario: 委托结算不双跑
- WHEN 委托类步骤已由既有结算扫描结算或可按确定性键补入队
- THEN 恢复通道不为其另立恢复判定或发现

#### Scenario: waiting_approval 不触碰
- WHEN 存在 waiting_approval 的作业、门禁步骤或调度任务
- THEN 恢复通道不改变其状态,也不停止其推进

### Requirement: 崩溃残留步骤确定性重放与危险分级
对执行载体崩溃遗留的 running 步骤,恢复通道 SHALL 只按冻结载荷分级:确定性步骤(条件
判定、无执行器协作类的记录式结算)按存量输出重放结算;效果不可证的步骤(code/test 命令
是否已执行不可证、worktree 创建结果未知)SHALL 将运行停入 needs_attention 并留打开
发现;委托类步骤维持既有结算扫描。已 succeeded/skipped 的步骤 MUST NOT 被重复执行,
委托步骤按原幂等键重放返回既有作业。

#### Scenario: 条件步骤确定性重放
- WHEN 条件步骤因崩溃滞留 running 且其依赖步骤输出已在库
- THEN 恢复按存量输出重放判定并结算为 succeeded 或 skipped

#### Scenario: 危险残留停 needs_attention
- WHEN code/test 或 worktree 步骤滞留 running 且其效果不可证
- THEN 运行停入 needs_attention、生成打开发现、在途推进作业被两段式取消请求终止

#### Scenario: 已成功步骤零重复
- WHEN 恢复后同一运行被续走
- THEN 已 succeeded/skipped 步骤不被再次执行,委托步骤按原键返回既有作业

### Requirement: 操作日志与 CAS
每个恢复发现 SHALL 落操作日志行(局部与外部事实、分类、处置史),同一目标同时至多一条
open 发现;人工处置以 CAS 守卫写入并留审计,竞争者 MUST 收到冲突错误而非盲目覆盖;
审计 SHALL NOT 含提示词原文或本地路径。

#### Scenario: 唯一开放发现
- WHEN 同一目标已有 open 发现时恢复再次扫描
- THEN 不产生第二条 open 行

#### Scenario: CAS 竞争显式化
- WHEN 两个处置请求基于同一 revision 并发提交
- THEN 仅一个生效,另一个收到冲突错误,状态不被覆盖

### Requirement: 人工重试与跳过受控且幂等
needs_attention 的恢复处置 SHALL 经受控 API 显式发起,重复点击 MUST 为无副作用重放;
危险类发现的放行 MUST NOT 自动发生,只有显式人工决定(留 actor 与依据)能重试或跳过;
既有 waiting_approval 门禁的核验回执审批约束 MUST NOT 被绕过。

#### Scenario: 重复点击重放
- WHEN 对同一已处置发现重复提交重试
- THEN 返回既有结果,不重入队、不新建执行轨迹

#### Scenario: 危险步骤不自动重跑
- WHEN needs_attention 的 code/test 步骤未获人工决定
- THEN 恢复通道不重跑该命令

#### Scenario: 并发双击一条轨迹
- WHEN 两客户端并发点击同一发现的重试
- THEN 至多一条新执行轨迹,另一请求收到冲突

### Requirement: 对账轮询自链且有界
恢复轮询 SHALL 以持久自链作业运行(链因崩溃断裂时由 worker 启动入队重新拾起,不重复
轮),每轮候选数、单目标外部读取超时与整轮时长 SHALL 有界;轮询间隔与候选上限 SHALL 走
环境变量(D5 先例),非法值启动即失败。

#### Scenario: 崩溃后链被拾起
- WHEN 恢复作业的自链因崩溃断裂
- THEN worker 启动入队重建链,不产生重复轮

#### Scenario: 有界轮询
- WHEN 一轮候选超过上限或外部读取超时
- THEN 超出部分留待下一轮,本轮在期限内有界结束

## MODIFIED Requirements

### Requirement: 运行与步骤状态机受控迁移
Workflow 运行与步骤 SHALL 仅沿合法状态迁移:步骤仅 pending 可启动(且运行未终结、依赖就
绪)、仅 running 可完成/失败、pending 或 running 可跳过、仅 running 的门禁可请求审批、仅
waiting_approval 可被决策;步骤失败使运行终结为 failed(后继保持 pending 不越失败继续),
全部步骤 succeeded 或 skipped 时运行结算为 succeeded;每次迁移以状态守卫 CAS 写入,竞争者
MUST 收到冲突错误而非盲目覆盖。运行 SHALL 可由恢复通道(workbench-crash-recovery)从
running 迁移到 needs_attention——仅当存在打开的恢复发现且带审计事件;needs_attention
运行对推进 MUST 为无事可做的成功重放;人工处置完成后运行 SHALL 可回到 running 续走。

#### Scenario: 崩溃残留运行停 needs_attention
- WHEN 恢复通道停入一个危险发现
- THEN 运行从 running 迁移到 needs_attention,留审计事件与发现引用

#### Scenario: needs_attention 运行推进为无事可做
- WHEN 对 needs_attention 运行触发推进
- THEN 推进成功返回且不改变任何步骤或运行状态

#### Scenario: 人工处置后运行恢复
- WHEN 人工对危险发现作出处置(如跳过该崩溃残留步骤)
- THEN 运行回到 running,下一次推进按 DAG 续走
