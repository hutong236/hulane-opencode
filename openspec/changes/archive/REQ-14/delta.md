# REQ-14 Delta:workbench-workflow-engine 能力(1 ADDED + 2 MODIFIED 快照)

<!-- 本文件是 WB-012 CP3b 规划期起草、Gate A 批准(Issue #99 评论 7399184151)并由 Coder 按实读代码
     校准落盘的 delta 快照(决策史归档)。主规格已随实现智能合并至
     openspec/specs/workbench-workflow-engine/spec.md:ADDED 追加,MODIFIED 原位替换所声明的场景,
     其余 Requirement 与场景一字不动。
     归档目录落位 REQ-14:工单号为 REQ-9,但既有 REQ-9 目录已被 hulane 执行纪律守卫(REQ-9 既有
     归档)占用,工单号与归档目录号解耦是既有先例(REQ-12/REQ-13 同),详见 decisions.md D1。
     第 1 轮本 delta 以 dispatch 转述的结构(1 ADDED/3S + 2 MODIFIED/7S 与八项裁定要点)为骨架、
     以实读代码校准措辞,见 decisions.md D2。
     R1 返工更正(见 decisions.md D11):D2 的「原文不可达」前提有误——只读 gh api 可达,Gate A
     评论 7399184151 原文已逐字取得;第 1 轮合并相对原文丢失两条规范子句(Worker 链入 SHALL/结算
     幂等 MUST)且场景重排,本轮按原文补回并恢复场景划分,delta 与主规格保持逐字一致。 -->

## ADDED Requirements

### Requirement: 委托步骤经 opencode.run 真实执行并回填结算

委托型步骤(intake/design/review)SHALL 可经真实执行作业完成:定义发布期校验其载荷的 instruction
为可选字段(缺失合法,存在时必须为 1–20000 字符非空白文本,否则拒绝发布,已冻结运行不受影响);
推进遇此类步骤且冻结载荷携带合法 instruction 时,引擎 SHALL 先启动步骤(running),以确定性幂等键
`wf-delegate-<runId>-<stepKey>` 入队 `opencode.run` 作业(instruction 原文透传,title 缺省
`wf <runId 前8> <stepKey>`,timeoutMs 取步骤超时、缺省 120000,workflow_run_id 为运行 id),审计
追加 step_delegated(不含指令原文),本轮推进以成功注记结束(绝不原地等待——同项目作业互斥要求推进
让出执行权);同键重放 MUST 返回既有作业不产生第二条。Worker SHALL 在携带 workflow_run_id 的作业
(除 workflow.advance 自身外——推进入队器给 advance 作业行本身也写 workflow_run_id,不排除即无
终点空转链)终结为 succeeded/failed 后入队该运行的下一次推进;该推进 SHALL 按作业终态结算委托
步骤:succeeded 的作业使步骤 completeStep 且 output 只含 job_id/session_id/answer_chars/
duration_ms(回答全文留在作业 result 不复制)并继续按 DAG 推进(续走到的门禁照常挂起),
failed/cancelled/needs_attention 时步骤以透传的作业错误(截 2000)结算 failed、运行终结 failed、
后继保持 pending,推进对该结算不再重试;结算 MUST 幂等,重放不得重复变换。缺失合法 instruction
的步骤 SHALL 保持既有 recorded 结算(不委托、不 skip、不失败),注入执行器优先级最高。

#### Scenario: 带指令的委托步骤入队真实作业

- WHEN 推进遇到冻结载荷携带合法 instruction 的 intake/design/review 步骤
- THEN 以确定性幂等键入队 opencode.run 作业(instruction/timeoutMs/workflow_run_id 符合契约),步骤转 running 并留 step_delegated 审计,本轮推进以成功注记结束;同键重放返回既有作业不产生第二条

#### Scenario: 委托作业成功回填并续走

- WHEN 委托的 opencode.run 作业终结为 succeeded
- THEN Worker 入队下一次推进,推进按作业 result 把步骤结算为 succeeded(output 含作业/会话锚点),本轮已结算步骤的后继由链入推进按 DAG 续走(混合态:不强求与结算同轮),续走到的门禁照常挂起等待人工决策

#### Scenario: 委托作业终结失败停住运行

- WHEN 委托的 opencode.run 作业终结为 failed、cancelled 或 needs_attention
- THEN 步骤以透传的作业错误结算 failed,运行终结 failed,后继保持 pending,推进对该结算不再重试

## MODIFIED Requirements

### Requirement: 步骤推进留序审计

每次步骤与运行的状态变化 SHALL 产生顺序执行事件：同一运行内 seq 严格递增且唯一，可按序回放；事件
覆盖运行创建、步骤启动/成功/失败/跳过、委托入队（step_delegated，只含步骤键、kind、委托作业 id 与
指令长度，绝不含指令原文与任何凭据）、门禁请求、审批项绑定、人工决策、审批作废（范围漂移与超时
收割）与运行结算；人工决策事件 SHALL 标记 human 来源并携带核验登录名与回执摘要（经 hulane-control
核验通道产生，绝不只是裸 actor 字符串），决策行 SHALL 记录该事件 seq 作为锚点。

#### Scenario: 推进产生顺序事件

- WHEN 一个步骤被推进
- THEN 产生 seq 严格递增的执行事件且可按序回放

#### Scenario: 人工决策留名

- WHEN 人员对门禁步骤作出批准或拒绝
- THEN 审计出现 human 来源的 gate_approved/gate_rejected 事件，载荷含核验登录名与回执摘要，决策行记录该事件 seq

#### Scenario: 委托入队留痕

- WHEN 一个带指令的委托型步骤被入队委托（含崩溃后按同一键补入队的自愈）
- THEN 审计出现 engine 来源的 step_delegated 事件，载荷只含步骤键、kind、委托作业 id 与指令长度，不含指令原文

### Requirement: 推进经作业队列驱动

Workflow 推进 SHALL 经持久作业队列由独立 Worker 执行:每次推进为其自己的 `workflow.advance`
作业(携带 workflow_run_id,幂等键含随机量,失败由队列预算退避重试),API 与页面 MUST NOT
成为推进的所有者;推进处理器按就绪序推进步骤直至 DAG 阻塞或单轮推进预算用尽:门禁步骤使整
个推进作业挂起为 waiting_approval(人工批准的 API 负责入队下一次推进),条件步骤按先前步骤
的存量输出确定性判定,code/test 步骤以直接 argv(不经 shell)在运行所属项目仓库内执行并以
超时与中止信号保护,带合法 instruction 的委托型步骤(intake/design/review)以确定性幂等键入队
真实 `opencode.run` 作业并于本轮推进以成功注记结束、其作业由队列真实执行,对运行中或退避中的
委托作业,推进 SHALL 以等待注记成功结束而不触碰步骤(绝不置为 waiting_approval),作业终结为
failed/cancelled/
needs_attention 时步骤以作业错误透传(截 2000)失败、运行终结 failed 且本轮推进不再重试,作业
缺失时按同一键补入队自愈,无指令的协作类步骤(worktree/pr_evidence 等)保持既有 recorded 结算,
注入执行器优先级最高、无执行器的类型 MUST 失败并留人可读原因;终结状态(succeeded/failed/
cancelled)的运行对推进 MUST 为无事可做的成功重放。

#### Scenario: 推进以作业形式入队

- WHEN 触发一次运行推进
- THEN 生成 workflow.advance 队列作业,由 Worker 消费执行,页面关闭后推进继续

#### Scenario: 门禁挂起推进作业

- WHEN 推进遇到门禁步骤
- THEN 门禁被请求审批,推进作业挂起为 waiting_approval,由人工批准后的入队续走

#### Scenario: 终结运行的推进为无事可做

- WHEN 对已终结状态的运行触发推进
- THEN 推进作业成功返回且不改变任何步骤或运行状态

#### Scenario: 无指令的协作步骤保持记录式结算

- WHEN 推进遇到不带 instruction 的协作类步骤(含 worktree 与 pr_evidence)
- THEN 步骤按现状以载荷记录结算为 succeeded,不入队任何 opencode.run 作业
