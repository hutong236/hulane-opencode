# workbench-crash-recovery Specification

## Purpose

承载工作台 WB-019（REQ-17，Gate A 已批）跨进程断点恢复、幂等副作用与不确定状态治理的行为基线：执行
载体（Worker 进程、远端工具、工作区准备）崩溃后，恢复通道先核实事实再恢复，避免重复执行危险副作用。
恢复对账只读外部事实（`hulane_status`、本地 git/文件系统检查）——恢复代码路径结构性地不含任何创建类
工具调用，"不重复 Issue/worktree/会话"是结构性保证而非约定。崩溃残留（非委托类的 running 步骤、
needs_attention 作业、preparing 工作区行）按冻结载荷与存量输出分级：确定性步骤（条件判定、门禁审批
请求、记录式协作结算）按存量重放结算；效果不可证的步骤（code/test 命令是否已执行不可证、worktree
创建结果未知）停**运行级 needs_attention**并留打开发现，绝不自动重跑。每条发现落 `recovery_operations`
操作日志行（局部与外部事实、分类、处置史），同一目标同时至多一条 open 发现（在仓储 BEGIN IMMEDIATE
事务内强制——SQLite 唯一索引对 NULL 不去重）；人工处置（retry/skip/confirm_external/repair_local）以
CAS revision 守卫写入并留 actor 与依据审计，竞争者收到冲突错误而非盲目覆盖。与既有恢复语义的分工以
SHALL 钉死：不回收作业租约、不重复委托步骤结算扫描与确定性键补入队、不重复调度器 settleRunning、
不触碰任何 waiting_approval、不回写 work_items.status。恢复轮询为持久自链作业
（`recovery.reconcile`，链断由 worker 启动入队拾起），每轮候选数、单目标外部读取超时与整轮时长有界，
轮询间隔与候选上限走环境变量（D3），非法值启动即失败。运行级迁移 running→needs_attention→running 归
workbench-workflow-engine 的恢复通道条款。本规格描述的行为由实读的
`workbench/packages/database/src/{schema(recovery_operations),recovery,workflows}.ts`、
`workbench/apps/worker/src/{recovery,workflow-advance}.ts`、`workbench/apps/api/src/recovery.ts` 与
`workbench/apps/web/src/components/RecoveryPanel.tsx` 校准。REQ-37(WB-027 CP3,工单 #155)把
委托类 kind 集合的裁决权钉在引擎侧并显式覆盖后续扩入的委托化步骤(agent 等):运行中的委托化
步骤不判崩溃残留,结算与补入队仍归引擎委托结算链(见分工边界需求第 4 场景)。

## Requirements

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
定义的人工处置)、不重复 workbench-workflow-engine 的委托步骤结算扫描与确定性键补入队
(委托类 kind 集合以引擎侧为准,含后续扩入的委托化步骤)、不重复
workbench-cross-project-scheduler 的 settleRunning 结算、不触碰任何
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

#### Scenario: 委托化 kind 的运行步骤不被判残留
- WHEN 恢复扫描遇到运行中的委托化 kind(agent 等)步骤
- THEN 不判为崩溃残留,其结算与补入队仍归引擎委托结算链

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

### Requirement: 恢复发现清理与 parked 运行出口保留
系统 SHALL 提供恢复发现的单条删除（含 open 发现——业主全量可删决策覆盖；open 发现被删除
而其运行仍在 needs_attention 时，运行 SHALL 保持在 parked 态，唯一出口是既有的受控恢复
恢复路由）与批量清理：批量 DELETE /api/recovery/operations?status=resolved|dismissed&
before=<ISO> SHALL 只清除已处置发现并返回 {deleted: n}，status=open MUST 以 400 拒绝——
批量通道永不批量掩盖未处置的崩溃发现。发现行被删除时其操作日志随行消失，由业主决策覆盖。

#### Scenario: 已处置发现单删与批量清理
- WHEN 对 resolved 发现发起单条 DELETE，再以 status=resolved,dismissed 与 before 批量清理
- THEN 单条返回 204，批量返回 {deleted: n} 且只含已处置行

#### Scenario: open 发现批量拒绝与单删后出口
- WHEN 批量 DELETE 携带 status=open
- THEN 返回 400；当 open 发现被单条 DELETE 而其运行 parked 时，运行保持 needs_attention，
  受控恢复路由可将其恢复
