# workbench-workflow-engine Specification

## Purpose

承载工作台 WB-013 CP1(版本化 Workflow Schema、运行冻结与受控步骤状态机)的行为基线:定义
以(名称,版本)唯一发布、以规范化 JSON 与 sha256 摘要落库(`workflow_definitions`,脚手架表
自迁移 1,引擎扩展列自迁移 11 workflow_engine);运行创建时把定义字节冻结进自身行
(`frozen_json`/`frozen_sha256`),模板编辑只能产生新版本、永不改写已启动的运行;步骤按 DAG
依赖推进,状态迁移以状态守卫与 revision 乐观锁保护,每次推进留序审计于 `execution_events`,
审批决策留 `approvals`。推进由独立 Worker 经持久作业队列执行(`workflow.advance`),门禁挂
起整个推进作业,人工批准后由队列续走。本规格描述的行为由 PR #84(feat/workflow-schema)
交付,REQ-4 将其重落于 main `a177e96` 之上,措辞按实读的
`workbench/packages/database/src/workflows.ts`、`workflow-schema.ts`、
`workbench/apps/worker/src/workflow-advance.ts` 与 `workbench/apps/api/src/jobs.ts` 校准。

## Requirements

### Requirement: 定义按版本不可变发布

系统 SHALL 以(名称,版本)唯一发布经校验的 workflow 定义文档:文档以规范化 JSON 存储,同
名同字节重复发布 MUST 返回既有定义而非新版本;同名新文档版本号 SHALL 递增;已发布版本
MUST 不可修改(不存在任何更新通道),名称为 2–64 个小写字母/数字/连字符/下划线,校验失败
SHALL 以结构化错误清单拒绝。

#### Scenario: 同名同字节重复发布

- WHEN 以相同名称与相同文档字节再次发布定义
- THEN 返回既有定义且 created 为 false,不产生新版本行

#### Scenario: 校验失败被拒绝

- WHEN 提交未通过 schema 校验的定义文档
- THEN 发布被拒绝并返回逐项错误清单,不落任何定义行

### Requirement: 运行冻结定义字节

运行创建 SHALL 冻结其定义:运行行保存规范化文档字节与 sha256 快照,每个定义步骤生成一条
pending 步骤行(携带依赖列表、超时与载荷),并留 run_created 审计;模板编辑只能产生新版本,
MUST NOT 改写任何已启动运行的执行字节。

#### Scenario: 模板编辑不影响已启动运行

- WHEN 一个运行已启动而其定义发布了新版本
- THEN 该运行继续按冻结字节执行,不受新版本影响

#### Scenario: 运行创建展开步骤

- WHEN 以定义 ID 与执行工作项创建运行
- THEN 运行为 pending,每个定义步骤各有一条 pending 步骤行并记录 run_created 审计

### Requirement: 运行与步骤状态机受控迁移

Workflow 运行与步骤 SHALL 仅沿合法状态迁移:步骤仅 pending 可启动(且运行未终结、依赖就
绪)、仅 running 可完成/失败、pending 或 running 可跳过、仅 running 的门禁可请求审批、仅
waiting_approval 可被决策;步骤失败使运行终结为 failed(后继保持 pending 不越失败继续),
全部步骤 succeeded 或 skipped 时运行结算为 succeeded;每次迁移以状态守卫 CAS 写入,竞争者
MUST 收到冲突错误而非盲目覆盖。运行 SHALL 可由恢复通道(workbench-crash-recovery)从
running 迁移到 needs_attention——仅当存在打开的恢复发现且带审计事件;needs_attention
运行对推进 MUST 为无事可做的成功重放;人工处置完成后运行 SHALL 可回到 running 续走。

#### Scenario: 非法状态迁移被拒绝

- WHEN 请求一条状态机不允许的迁移(如完成未启动的步骤)
- THEN 迁移被拒绝且当前状态不变

#### Scenario: 步骤失败停住运行

- WHEN 一个 running 步骤失败
- THEN 运行终结为 failed,其后继步骤保持 pending

#### Scenario: 全部步骤完成即结算运行

- WHEN 运行的每个步骤均为 succeeded 或 skipped
- THEN 运行结算为 succeeded 并留 run_succeeded 审计

#### Scenario: 崩溃残留运行停 needs_attention

- WHEN 恢复通道停入一个危险发现
- THEN 运行从 running 迁移到 needs_attention,留审计事件与发现引用

#### Scenario: needs_attention 运行推进为无事可做

- WHEN 对 needs_attention 运行触发推进
- THEN 推进成功返回且不改变任何步骤或运行状态

#### Scenario: 人工处置后运行恢复

- WHEN 人工对危险发现作出处置(如跳过该崩溃残留步骤)
- THEN 运行回到 running,下一次推进按 DAG 续走

### Requirement: 步骤推进依 DAG 就绪序

系统 SHALL 以依赖 DAG 决定可启动步骤:仅当步骤为 pending 且其全部依赖已 succeeded 或
skipped 时就绪;跳过的步骤其后继视其为已完成;依赖未就绪的启动尝试 MUST 被拒绝。

#### Scenario: 依赖未就绪不得启动

- WHEN 步骤的任一依赖尚未 succeeded 或 skipped
- THEN 该步骤不得启动,启动尝试以冲突错误拒绝

#### Scenario: 跳过视同完成放行后继

- WHEN 条件步骤被跳过(留跳过原因)
- THEN 依赖它的步骤按依赖已满足参与就绪判定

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

### Requirement: 审批门挂起与恢复

命中审批门的步骤 SHALL 挂起为 waiting_approval（运行同步挂起），并在 `approvals` 留 requested 决策
行：行随请求冻结决策范围（运行当时 frozen_sha256 与目标仓库/分支）和过期窗口；此后每次决策 MUST
携带 hulane-control 核验回执（verified、proof 与 hulane MCP 来源），拒绝裸 actor 决策。批准使步骤以
该决策为工作直接结算为 succeeded、运行恢复 running、挂起的推进作业回队续走下一次推进；拒绝使步骤
失败（错误为审批拒绝）、运行终结为 failed 且后继保持 pending、挂起的推进作业被终止。决策仅对存在
requested 决策行的 waiting_approval 步骤有效；范围漂移的决策被拒绝且审批作废留原因（见
workbench-approval-center），legacy 决策行不受超时收割。

#### Scenario: 审批门批准后恢复

- WHEN 人员以核验成功的回执批准挂起步骤
- THEN 步骤离开 waiting_approval 结算为 succeeded，运行恢复，挂起的推进作业回队续走推进

#### Scenario: 审批拒绝停住运行

- WHEN 人员以受控通道提交拒绝
- THEN 步骤失败、运行终结为 failed，后继保持 pending，挂起的推进作业被终止

#### Scenario: 门禁请求留决策记录

- WHEN 运行中的门禁步骤请求审批
- THEN 步骤与运行转为 waiting_approval，approvals 出现 requested 决策行并携带冻结范围与过期窗口

### Requirement: 推进经作业队列驱动

Workflow 推进 SHALL 经持久作业队列由独立 Worker 执行:每次推进为其自己的 `workflow.advance`
作业(携带 workflow_run_id,幂等键含随机量,失败由队列预算退避重试),API 与页面 MUST NOT
成为推进的所有者;推进处理器按就绪序推进步骤直至 DAG 阻塞或单轮推进预算用尽:门禁步骤使整
个推进作业挂起为 waiting_approval(人工批准的 API 负责入队下一次推进),条件步骤按先前步骤
的存量输出确定性判定,code/test 步骤以直接 argv(不经 shell)执行,执行目录 SHALL 为该运行工
作项的已批准工作区 worktree(存在且检查通过时,WB-017),否则保持项目仓库根,超时与中止信号
语义不变,工作区检查未过而回退仓库根时留 workspace_fallback 审计,带合法 instruction 的委托型
步骤(intake/design/review)以确定性幂等键入队真实 `opencode.run` 作业并于本轮推进以成功注记
结束、其作业由队列真实执行,对运行中或退避中的委托作业,推进 SHALL 以等待注记成功结束而不触
碰步骤(绝不置为 waiting_approval),作业终结为 failed/cancelled/needs_attention 时步骤以作业
错误透传(截 2000)失败、运行终结 failed 且本轮推进不再重试,作业缺失时按同一键补入队自愈,
无指令的协作类步骤(pr_evidence 等)保持既有 recorded 结算,worktree 步骤 SHALL 经注入执行器
驱动工作区准备(注入优先级不变;无执行器、或冻结载荷未指名合法 Hulane 工单时——内建模板的
worktree 阶段正是此类冻结步骤——保持既有 recorded 结算)、注入执行器优先级最高、
无执行器的类型 MUST 失败并留人可读原因;终结状态(succeeded/failed/cancelled)的运行对推进
MUST 为无事可做的成功重放。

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

#### Scenario: code/test 在批准工作区内执行

- WHEN 运行的工作项已有 ready 工作区且 code/test 步骤被执行
- THEN 命令以 worktree 路径为 cwd 直跑 argv,工作区外无写入

#### Scenario: 无工作区的既有运行仍在仓库根执行

- WHEN 冻结运行的工作项没有工作区行
- THEN code/test 仍在项目 repo_root 执行,结果与修订前一致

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

### Requirement: 执行工作项可发现且启动入口如实呈现

系统 SHALL 提供执行工作项列表接口 GET /api/workflows/work-items（projectId 可选过滤），每项
返回 id、项目标识与名称、状态与载荷标题，MUST NOT 回显本机文件系统路径；工作流启动面（/runs
既有折叠面板与 /workflows 工作流中心页）SHALL 提供从该列表选择执行工作项并回填启动输入的
方式；承载真实面板的页面 MUST NOT 再渲染「待开放」占位。运行启动对不存在的执行工作项 MUST
以 404 拒绝且不创建运行与推进作业。

#### Scenario: 列表返回可启动项且不泄路径

- WHEN 以 GET /api/workflows/work-items 查询（可带 projectId）
- THEN 返回 workItems 数组，每项含 id/项目名/状态/标题，响应不含 repo_root 或任何本地路径

#### Scenario: 选择即填入并可启动

- WHEN 在启动面从列表选中一个排队交接产生的执行工作项并提交启动
- THEN 输入框得到该行 UUID，POST /api/workflows/runs 返回 201，运行与步骤落库并被队列推进

#### Scenario: 工作流中心页承载真实面板

- WHEN 访问 /workflows
- THEN 渲染工作流运行面板（模板启动与运行列表），页面不出现「待开放」占位文案

#### Scenario: 缺失工作项启动被拒

- WHEN POST /api/workflows/runs 携带不存在的 workItemId
- THEN 返回 404「Execution work item not found」，不产生运行行与推进作业
