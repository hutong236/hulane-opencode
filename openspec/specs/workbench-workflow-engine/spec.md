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
`workbench/apps/worker/src/workflow-advance.ts` 与 `workbench/apps/api/src/jobs.ts` 校准;
REQ-31(WB-027 CP1)增补草稿/发布状态机:独立草稿存储、发布级校验、当前版本指针与回滚、
版本化导入导出信封、只读预览与 agent/mcp/project_task 三类新步骤(见对应需求,措辞按实读的
`workflow-designer.ts`、`workflow-publish.ts`、`apps/api/src/workflow-designer.ts` 校准)。
REQ-27(WB-027 CP2,工单 #153)增补设计器画布与指针接线:画布↔steps 双向转换纯函数、
发布/预览环境事实取草稿绑定优先(显式覆盖兼容)、调度通道指针行补写、按名称启动缺省取
指针版本、零写入模拟推进呈现(见对应需求;实现层补充记归档 decisions.md)。
REQ-37(WB-027 CP3,工单 #155)增补三类步骤执行器:agent 步骤经已证明只读代理真实执行
(确定性幂等键委托与结算,具名 agent 仅作发布校验)、mcp 步骤只读校验执行(宿主状态列表,
零进程零业务工具)、发布期注册项目事实(D4)与 project_task 维持失败关闭(D3),见对应需求
(实现层补充记归档 decisions.md)。
REQ-40(draft_deleted 发布事件审计,工单 #160)增补发布链审计闭环:草稿删除与 `draft_deleted`
审计事件同事务落库(载荷 draft_id/revision/project_id),发布事件表经迁移 21 同名重建扩入
draft_deleted 枚举(历史字节不变、不可变触发器逐字重建),审计可经只读路由按名称查询,见对应
需求(实现层补充记归档 decisions.md)。

## Requirements

### Requirement: 定义按版本不可变发布

系统 SHALL 以(名称,版本)唯一发布经校验的 workflow 定义文档(既有语义不变)。草稿 MUST 保存于独立
草稿存储且 MUST NOT 产生定义行;发布 SHALL 是文档成为可运行定义的唯一通道;草稿保存、发布、回滚
与导入导出 MUST NOT 修改任何已发布版本行或任何运行行的冻结字节。

#### Scenario: 同名同字节重复发布

- WHEN 以相同名称与相同文档字节再次发布定义
- THEN 返回既有定义且 created 为 false,不产生新版本行

#### Scenario: 校验失败被拒绝

- WHEN 提交未通过 schema 校验的定义文档
- THEN 发布被拒绝并返回逐项错误清单,不落任何定义行

#### Scenario: 草稿保存不产生定义行

- WHEN 保存一个草稿文档
- THEN workflow_definitions 无新行,草稿以独立存储与 CAS 修订号落库

#### Scenario: 回滚不改历史字节

- WHEN 将当前发布指针回滚到历史版本
- THEN 指针指向该既有定义,任何定义行与运行行不被修改,审计留回滚事件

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

### Requirement: 草稿与发布隔离且发布幂等

系统 SHALL 提供独立于已发布定义的草稿存储:草稿可创建、按修订号 CAS 更新与删除;发布 SHALL 在单
事务内完成发布级校验、定义写入、当前版本指针更新与审计;并发发布同一草稿的相同字节 MUST 幂等
(重放返回既有定义);发布 MUST fail-closed——任一发布级校验不通过即拒绝且不落任何行。

#### Scenario: 并发发布同一草稿

- WHEN 两个发布请求携带同一草稿的相同字节
- THEN 恰产生一个新版本,另一方重放既有定义且指针一致

#### Scenario: 发布失败不落行

- WHEN 发布文档未通过发布级校验
- THEN 无定义行、无指针变更、无版本递增,调用方收到逐项错误

### Requirement: 发布期校验节点引用与环境事实

发布校验 SHALL 在既有 schema 校验之上追加:condition 的 skip_when 引用的步骤 MUST 存在于文档;
agent 步骤具名的 agent 与 mcp 步骤具名的 server MUST 在目标项目的已发现清单内、非受保护
(hulane-control)且非 disabled;具名 agent 步骤具名的 agent MUST 在工作流执行名册内,否则拒绝发布
不落任何行;project_task 步骤的目标项目 MUST 在注册项目清单内;目标项目 SHALL 优先取草稿自身绑定
的 project_id,请求显式提供时作为覆盖;定义含环境类步骤而环境发现不可用且无目标项目可取时 MUST
拒绝发布;推进遇无执行器的步骤类型 MUST 保持失败关闭,不静默跳过。

#### Scenario: 缺失 Agent 拒绝发布

- WHEN 发布包含具名未安装 agent 的 agent 步骤
- THEN 发布被拒并返回逐项错误

#### Scenario: 越权 MCP 拒绝发布

- WHEN mcp 步骤引用受保护 hulane-control、未安装或 disabled 的条目
- THEN 发布被拒

#### Scenario: 发现不可用时 fail-closed

- WHEN 定义含 agent/mcp 步骤而项目配置扫描不可用
- THEN 发布被拒,不降级放行

#### Scenario: skip_when 悬空引用拒绝发布

- WHEN condition 的 skip_when.step 不在文档步骤中
- THEN 发布被拒,既有运行不受影响

#### Scenario: 环境事实优先取草稿绑定项目

- WHEN 发布未显式提供 projectId 且草稿绑定 project_id
- THEN 环境事实按该绑定项目组装,校验语义与显式提供一致

#### Scenario: 目标项目不存在拒绝发布

- WHEN 发布含 project_task 步骤且目标项目不在注册项目清单
- THEN 发布被拒,不落任何行

#### Scenario: 名册外具名拒绝发布

- WHEN 发布含具名 agent 不在执行名册的 agent 步骤
- THEN 发布被拒并逐项报错,不落任何行

### Requirement: 当前发布版本指针与历史回滚

系统 SHALL 为每个工作流名称维护单一当前发布版本指针:启动面缺省选用指针版本,按名称启动运行
时冻结字节 SHALL 取指针所指定义;调度通道创建或复用默认模板 SHALL 同步维护其指针行;回滚 SHALL
仅移动指针到既有定义并留审计;指针变化 MUST NOT 影响任何既有运行。

#### Scenario: 回滚后既有运行不受影响

- WHEN 指针从版本 N 回滚到版本 M
- THEN 既有运行继续按各自冻结字节执行,frozen_sha256 不变

#### Scenario: 按名称启动缺省取指针版本

- WHEN 以工作流名称启动运行且未显式指定定义版本
- THEN 运行冻结的文档为该名称指针所指定义,响应与运行列表如实呈现所用版本

#### Scenario: 调度通道维护指针行

- WHEN 调度通道建立或复用默认模板定义
- THEN 该名称的发布指针行存在且指向所用定义,回滚面板可见该指针

### Requirement: 定义可导入导出且版本化信封

系统 SHALL 以版本化信封导出已发布定义并导入为草稿:导入 MUST 经草稿通道,发布仍需显式发布动作;
信封 format 不识别时 MUST 拒绝导入。

#### Scenario: 导入进草稿不直接发布

- WHEN 导入合法信封
- THEN 产生草稿而非定义行

#### Scenario: 不识别的信封版本被拒

- WHEN 导入携带未知 format 的信封
- THEN 导入被拒且不落任何行

### Requirement: 草稿可预览推进序

系统 SHALL 对草稿文档提供只读预览:发布级校验结果(逐项错误可定位到步骤)与拓扑推进序,并可
选呈现零写入的模拟推进标注(门禁停等、条件按样例输出跳过、无执行器步骤如实标注将失败关闭);
预览 MUST NOT 创建运行行、步骤行或作业。

#### Scenario: 预览无副作用

- WHEN 对合法草稿请求预览
- THEN 返回校验结果与推进序,workflow_runs/workflow_steps/jobs 无新行

#### Scenario: 校验错误可定位

- WHEN 对含发布级校验错误的草稿请求预览
- THEN 逐项错误携带可定位的步骤标识,前端可高亮对应节点

#### Scenario: 模拟推进零写入如实标注

- WHEN 呈现含门禁与条件步骤草稿的模拟推进
- THEN 门禁标注停等、条件按样例输出标注跳过、无执行器步骤标注将失败关闭,且全部零写入

### Requirement: 新步骤类型与发布期载荷校验

schema SHALL 接受 agent、mcp、project_task 三类步骤并校验其载荷形状(具名 1–100 字符,agent 的
instruction 沿用 1–20000 边界);运行推进时三类步骤 SHALL 按注册执行器区分语义:agent 步骤经
已证明只读代理真实执行并以确定性幂等键委托与结算,mcp 步骤仅以宿主只读列表状态做校验型结算,
project_task 步骤在权限链设计落地前 SHALL 保持失败关闭;任一执行失败 SHALL 留人可读原因且后继
保持 pending,不静默跳过。

#### Scenario: 新类型载荷形状校验

- WHEN 发布的 agent/mcp/project_task 步骤载荷缺具名或超长
- THEN 校验拒绝并逐项报错

#### Scenario: agent 步骤委托执行与幂等结算

- WHEN 运行到达带合法 instruction 的 agent 步骤
- THEN 以确定性幂等键入队只读代理执行作业,同键重放不产生第二条作业,成功结算回填执行证据

#### Scenario: agent 执行时点漂移失败关闭

- WHEN agent 步骤具名的 agent 在执行时点不存在或不可用
- THEN 步骤以人可读原因失败,后继保持 pending,留审计事件,不静默跳过

#### Scenario: mcp 步骤校验型执行结算与失败关闭

- WHEN 运行到达 mcp 步骤且目标 server 宿主状态为 connected
- THEN 以状态证据结算成功;disabled、failed、受保护条目或宿主未持有任一命中则失败关闭

#### Scenario: project_task 推进失败关闭

- WHEN 运行推进到 project_task 步骤
- THEN 步骤以人可读原因失败,后继保持 pending,不静默跳过

### Requirement: agent 步骤具名执行经名册证明与授权门

agent 步骤的执行 SHALL 经既有作业链委托:无具名声明时沿用只读证明通过的 workbench-readonly 代理
(既有语义零回退);具名 agent MUST 在工作流执行名册内——名册 profile 只读时经与只读链同强度的
名册证明(getAgent、有效权限⊆profile、读回会话切换)后按具名真实执行;profile 超出只读时推进 SHALL
先挂起审批门(冻结范围含具名 agent 身份与名册 profile),经受控核验通道核准后方可委托派发。名册外、
证明失败、agent 不可用或非只读 profile 无已批准工作区绑定 SHALL 不派发任务并以人可读原因失败;
成功结算 SHALL 回填作业与会话锚点及实际执行的 agent 标识。intake/design/review 委托语义 MUST 零回退。

#### Scenario: 名册外具名拒绝执行

- WHEN 运行到达具名 agent 不在执行名册内的 agent 步骤
- THEN 步骤以人可读原因失败,后继保持 pending,不派发任何作业

#### Scenario: 非只读 profile 未核准不派发

- WHEN 非只读 profile 的具名 agent 步骤尚未获受控通道核准
- THEN 步骤挂起等待审批,无委托作业入队;核准后按幂等键委托并回填实际执行 agent 标识

#### Scenario: 名册证明失败不派发任务

- WHEN 执行前名册证明未通过(有效权限超出名册 profile 或 agent 不可用)
- THEN 不派发执行任务,步骤以人可读原因失败,后继保持 pending

#### Scenario: 成功结算回填实际执行 agent

- WHEN 具名或只读代理执行成功
- THEN 步骤结算回填作业与会话锚点及实际执行的 agent 标识,与实际执行者一致

### Requirement: mcp 步骤只读校验执行

mcp 步骤的执行 SHALL 仅读取宿主服务器的连接状态列表做校验型结算:MUST NOT 执行任何条目声明
的命令,MUST NOT 调用任何业务工具,MUST NOT 启动或终止任何进程;宿主服务未持有时 SHALL 失败
关闭并如实呈现,不得为执行而启动服务。

#### Scenario: 零进程拉起零业务工具调用

- WHEN mcp 步骤执行前后对比系统进程与工具调用
- THEN 无任何进程被拉起或终止,无任何业务工具被调用

#### Scenario: 宿主未持有时失败关闭

- WHEN 工作台未持有目标项目的宿主服务而运行到达 mcp 步骤
- THEN 步骤以人可读原因失败关闭,不为执行启动服务

### Requirement: 设计器画布与文档互转

Web 设计器 SHALL 提供草稿文档的画布编辑视图:步骤为节点、dependsOn 为入边,steps 与画布模型
双向转换且五字段(key/kind/dependsOn/timeoutMs/payload)往返零丢失;画布侧产生依赖环 MUST 即时
拒绝且错误与发布校验同源;画布布局坐标 SHALL 仅存草稿文档并在发布规范化时剥离;画布交互 MUST
满足键盘可达与 aria 标注基线,并按既有设计体系(design-token/亮暗两态)呈现。

#### Scenario: steps 与画布往返无损

- WHEN 加载含分支与汇合的草稿并在画布中不做修改导出文档
- THEN 文档五字段与原草稿逐字段一致

#### Scenario: 画布成环即时拒绝

- WHEN 在画布中建立使依赖图成环的连线
- THEN 该边不落成,即时呈现与发布校验同源的环错误,文档不变

#### Scenario: 布局不入发布字节

- WHEN 对含画布布局坐标的草稿执行发布
- THEN 规范化发布文档不含布局字段,既有运行冻结语义不受影响

### Requirement: 设计器发布链全程可审计

草稿删除 SHALL 与其 `draft_deleted` 审计事件在同一事务内落库:事件载荷冻结
`{draft_id, revision, project_id}`(删除前从草稿行读取),actor 留名,经既有脱敏层;删除不存在
的草稿 MUST 返回不存在且 MUST NOT 产生任何事件。发布事件表的触发器级不可变已由迁移 24 按业主
决策移除(留痕见迁移注释与 PR):事件行内容不可改写由存储层无 UPDATE 路径保证,行级删除仅经
批准的删除通道进入。已发布定义的删除 SHALL 携其全部 `workflow_publish_events` 行、发布指针与
全部版本定义行在同一事务内离开系统(发布链审计随其审计对象消亡,不落墓碑事件,留痕为
?actor= 访问日志与交付记录);同名草稿与兄弟名称不受影响,删后同名可从版本 1 全新发布。发布链
审计 SHALL 可经只读路由查询(可按工作流名称过滤,名称校验与既有守卫同源;缺省返回全量),查询
MUST 零写入;草稿删除路由的成功/不存在响应面 MUST 保持不变。

#### Scenario: 草稿删除同事务留审计

- WHEN 删除一个已存在的草稿
- THEN 草稿行删除与 draft_deleted 事件在同一事务内落库,载荷含 draft_id、revision 与 project_id,actor 留名;删除不存在的草稿返回不存在且不产生任何事件

#### Scenario: 发布审计随已发布定义删除离开

- WHEN 经删除通道移除一个无运行引用的已发布名称
- THEN 该名称的全部发布事件行、发布指针与全部版本定义行在同一事务内消失,发布链不落墓碑事件,同名草稿与兄弟名称的行不受影响,外键检查干净

#### Scenario: 审计可查且查询零写入

- WHEN 经只读路由按名称(或缺省全量)查询发布链审计
- THEN 事件(含 actor 与载荷)如实可读且查询零写入;草稿删除路由成功仍返回无正文成功响应、不存在仍返回资源不存在

### Requirement: 已发布定义可删且运行引用拒绝

系统 SHALL 提供已发布工作流名称的整名删除通道 DELETE /api/workflows/designer/published/:name?actor=:
名称路径 SHALL 经 WORKFLOW_NAME 形状守卫(畸形 400),actor 必填(缺失或畸形 400);任一
workflow_runs 行——终态(含 succeeded)运行在内——引用该名称任一版本定义时 SHALL 以
409(reason run_reference,携带引用运行 ids)拒绝,不自动级联删除任何运行,引导先走运行清理
通道;通过守卫后 SHALL 在同一 immediate 事务内按发布事件行→发布指针→全部版本定义行顺序清零
三表,同名草稿与兄弟名称不动,删除后同名可从版本 1 全新发布;未知名称与重复删除 SHALL 404。

#### Scenario: 运行引用拒绝且零行变化

- WHEN 对任一运行(终态在内)仍引用其定义版本的已发布名称发起删除
- THEN 请求以 409 拒绝且 reason 为 run_reference 并携带引用运行 ids,三表与运行行全部原样,守卫不产生部分删除

#### Scenario: 无引用三表清零且可全新发布

- WHEN 清除引用后对同一名称发起删除
- THEN 同一事务内发布事件行、发布指针与全部版本定义行清零,重复删除与未知名称返回 404,此后同名发布从版本 1 重新开始

### Requirement: 终态运行删除与引用解除
系统 SHALL 提供终态(succeeded/failed/cancelled)工作流运行的单条删除与批量清理：
DELETE /api/workflows/runs/:runId SHALL 在单事务内按序解除全部 RESTRICT 引用——先将引用该运行的
scheduler_tasks.workflow_run_id 与 execution_job_id 置 NULL，再删引用该运行的
recovery_operations 与 approvals，再删绑定的全部 jobs（含其尝试行与事件流，不限状态），
最后删除运行行——workflow_steps 与运行事件流随外键级联消失；非终态（含 needs_attention）
运行 MUST 以 409 拒绝，未知运行 404。needs_attention 拒删 SHALL 保留恢复通道对 parked
运行的人工处置语义。批量 DELETE /api/workflows/runs?state=terminal&before=<ISO> SHALL
对满足条件的终态运行集合执行同一事务顺序并返回 {deleted: n}。

#### Scenario: 终态运行事务内全序清除
- WHEN 对一个带调度绑定、恢复发现、审批、绑定作业与步骤的终态运行发起 DELETE
- THEN 返回 204，上述从属行全部清零，调度行本身保留且两个指针为 NULL，重复删除返回 404

#### Scenario: 非终态运行拒绝删除
- WHEN 对 running 或 needs_attention 的运行发起 DELETE
- THEN 返回 409，运行及其全部从属行不变
