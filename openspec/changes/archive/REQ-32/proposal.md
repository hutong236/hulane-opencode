# REQ-43 设计文档:具名非只读 agent 工作流执行(授权扩张)

> 设计-only 呈报:批准前零实现代码。本文档为业主门呈报物,§10 为业主逐项批准清单。所有路径相对仓库根 `/Users/hutong/hutong_mac/code/my_code/hulane-opencode`(main @ bddd078 口径)。

## §0 摘要与推荐定案

**语义定案:推荐「名册资格 + 名册证明链 + 逐次授权门」三环节授权模型。** 具名 agent 只有列入业主维护的**工作流执行名册**(config 面,条目声明其允许工具面 profile,写入落 REQ-41 审计)才可被工作流具名真实执行;执行时点由既有只读证明链的推广形态(**名册证明**:每次尝试内 getAgent(具名) + 有效权限⊆profile 判定 + setSessionAgent 读回)裁决:profile 只读 → 直通按具名执行(安全强度与现状等价);profile 超出只读 → 该步骤在推进到达时挂起审批门,业主经审批中心受控核验通道逐次批准后方可委托派发;证明失败 / agent 不可用 / 名册外 / 无绑定工作区 → 一律失败关闭,不派发。结算回填实际执行的 agent。

**交付定案:本单为设计-only,批准前零实现。** 实现切片是否随设计批准立项,列为业主裁决项(R6)。

**诚实声明(单用户语境):** 本工作台为单用户本地工作台,授权人在任何设计下恒为业主本人——授权扩张不产生权限分离,其真实价值是四件事:①把「隐式权能让渡」变为「逐次、显式、带冻结范围与核验回执的同意」;②同意前不派发(委托作业从未入队即不可执行,结构性保证);③每次授权可审计可回放;④爆炸半径有硬上限(名册 profile + 强制 worktree + 单写者互斥 + 用毕即停)。本文档不发明任何新授权机制,三环节的每一环都有既有机制锚点。

**关键现状结论(实读,需求前提核验):授权扩张尚不存在,前提成立。** 具名 agent 从未被执行:委托载荷不携带 agent 字段(workflow-advance.ts:312-317;测试断言载荷不含具名 workflow-executors.spec.ts:172-175),`opencode.run` 执行器恒证明并切换到 `workbench-readonly`(opencode-run.ts:219-242),结算缺省记 `READONLY_AGENT_ID`(workflow-advance.ts:163-165;opencode-run 结果今天不含 agent 字段,opencode-run.ts:320-330)。规格红线 R16「全过程 MUST NOT 出现具名非只读 agent 执行」继续真实(workbench-workflow-engine/spec.md:433-435)。无需降级,但附一条诚实发现:**发布期已接受非只读具名 agent**(workflow-publish.ts:88-96 仅验「在已发现清单内+available」,不验只读),执行时被替换为只读代理——该替换在预览标注(REQ-28 D6「将以只读代理执行」)与结算回填(workflow-advance.ts:163-165)双处如实披露,非静默谎报;本设计把这一现状如实化为「具名只读 agent 直通执行」。

**「当前无消费者」论断(实读证据):** 内置唯一模板 HULANE_DEV_TEMPLATE 无 agent 步骤(hulane-template.ts:12-43);全仓静态检索 `kind: 'agent'` 仅命中 worker 测试构造(workflow-executors.spec.ts:160/179/196/229/240/267/295、workflow-advance.spec.ts:200)与 schema kind 清单(workflow-schema.ts:9),无文件化模板或生产定义使用;运行时库内定义不可静态实查,口径沿 REQ-42 §0(archive/REQ-31/proposal.md:9)。

## §1 执行语义定案

**现状链(实读,零凭空发明):** 带合法 instruction 的 agent 步骤沿 `DELEGATE_KINDS` 以确定性幂等键 `wf-delegate-<runId>-<stepKey>` 入队真实 `opencode.run` 作业(workflow-advance.ts:15、:33-35、:253-270),审计 `step_delegated` 只含键与长度(:259-261);作业执行器=每尝试启动自持受管服务→执行前重证只读→切换会话→提示(opencode-run.ts:96-102、:197-204、:215-242),证伪即拒绝(:226-232);无指令 agent 步骤保持 recorded 结算(:273-279);无执行器类型失败关闭(:280-282);project_task 维持失败关闭(REQ-28 decisions.md D3;spec.md:427-429)。具名 agent 仅作发布期存在性校验(workflow-publish.ts:82-96;workbench-workflow-engine Purpose 注记「具名 agent 仅作发布校验」,spec.md:21-23)。

**推荐语义链(七环,每环锚点):**

1. **发布期·资格事实:** 具名 ∈ 已发现清单且 available(既有,workflow-publish.ts:88-96)+ 具名 ∈ 执行名册(新增静态校验,同文件同形状 fail-closed)。
2. **推进到达·资格复核与前置半径检查:** 名册行缺失/已移除 → 步骤失败关闭;非只读 profile 且运行工作项无 ready worktree → 先失败关闭,不劳人工。
3. **授权门挂起:** 非只读 profile 的具名步骤 requestGateApproval 挂起(既有挂起形状,workflow-advance.ts:204-207),审批行冻结范围(运行 frozen_sha256+目标仓库/分支,既有)+具名 agent 身份与名册 profile。
4. **人确认:** 审批中心证据卡(既有页面)扩展展示具名 agent、名册 profile、执行目标绑定;决策只经受控核验通道(既有,workbench-approval-center/spec.md:39-57)。
5. **核准委托:** 核验成功→同一决策事务内置 approved→由既有「批准入队下一次推进」链续走;推进遇已核准的 agent 步骤→running+幂等键委托(既有委托链全复用,workflow-advance.ts:253-270、:304-319);拒绝/超时→既有失败关闭全链(approval-center R3/R4)。
6. **执行前名册证明:** 作业内每次尝试 getAgent(具名)→有效权限⊆名册 profile + catch-all deny + .env 规则 + mode 判定(setSessionAgent 读回,opencode-run.ts:215-242 形状推广)→失败即无提示词失败关闭。
7. **执行与结算:** tool_call 流式审计(既有,opencode-run.ts:280-292,脱敏 :114-128)→结算回填实际执行 agent(既有字段,workflow-advance.ts:163-165)→作业终结链入队下一次推进(既有 D5,archive/REQ-28/decisions.md:57-64)。

**待审批对象(两个对象,一条钉子):** ①挂起的审批行(冻结范围+具名 agent 身份+名册 profile);②(核准后)幂等键委托作业。钉子:「同意」与「派发」是两个独立写入,引擎无任何路径在 approvals 行 approved 前入队具名非只读委托——未核准时推进一律先挂起。

**唯一真正的行为 delta(门禁语义扩展):** 既有门禁批准=步骤直接结算 succeeded(workbench-workflow-engine/spec.md:156-157);授权门批准=放行进入委托(步骤 running+入队,结算归作业终态,既有 :171-176 形状)。approvals 行已有来源/门禁类型列承载区分(workbench-approval-center Purpose,spec.md:6-7)。

**与 REQ-42 project_task 权限链异同(实读 archive/REQ-31/proposal.md):**

| 维度 | REQ-42(archive/REQ-31) | REQ-43(本设计) |
|---|---|---|
| 授权对象 | 跨项目写一行工作项草稿(数据面一次写) | 具名 agent 真实执行(执行面持续权能) |
| 核准后路径 | scheduler.submit→调度链→dispatchBinding(proposal.md:20) | 引擎内既有 opencode.run 委托链,零调度链介入 |
| 独有环节 | 目标绑定草稿(幂等键防重) | 名册资格(发布+执行双落点)+名册证明(工具面白名单) |
| 拒绝残留 | 草稿惰性 queued 留审计 | 无任何派发残留(作业从未入队) |
| 复用清单 | 门禁挂起形状(workflow-advance.ts:204-207)、受控核验/漂移作废/超时收割(approval-center 全套)、幂等键形态(:33-35)、结算透传(:171-176)、冻结范围 | 同左,全部复用 |

## §2 授权模型

**谁可授权:** 业主本人,经审批中心受控核验通道(单用户语境不存在第二授权人;核验通道保证「决策确为业主本人经可核验通道作出」,既有唯一授权事实,不加第二条)。

**授权载体(三候选诚实比较):**

| 候选 | 机制 | 优点 | 缺点(诚实) | 判定 |
|---|---|---|---|---|
| ① 逐次决策(审批中心授权门) | 每运行×每具名非只读步骤一次显式同意 | 同意时点=派发前一刻;复用 REQ-42 全套既有机制;审计=approvals 行+事件锚点 | 每次运行多一道人门 | **采纳,唯一授权事实** |
| ② config 白名单 | 配置面列举允许执行的 agent,运行即自动放行 | 零运行期摩擦;写入可落 REQ-41 审计 | 单用户语境配置者=授权者=业主本人,不产生新授权者;把逐次同意降为一次长期授权,同意时点从派发时刻移走,重新引入 REQ-42 §0 裁决过的授权真空 | **不作为授权;降级为「名册」=候选资格+工具面声明(事实门)** |
| ③ 工作流定义内声明 | 定义声明即授权,发布通过即可执行 | 零新机制(发布期具名校验既有,workflow-publish.ts:88-96) | 发布≠逐次同意,同意时点错误;定义可复制、按名称反复启动,一次发布意图变成每轮运行的真实非只读执行;直接推翻 REQ-37 D1 红线而无补偿人门 | **拒绝作为授权;保留为声明+资格校验环节** |

**推荐=三环节串联:①名册(config,写入落审计)→②发布期声明与校验(定义)→③逐次授权门(审批中心)。** 授权事实唯一落在③;①②是事实门,不是授权。任何预授权形态(名册内默认放行、定义级长期授权)不入推荐设计;业主如坚持,列 R2 修改项。

**授权粒度:** 每次运行×每个具名非只读 profile 的 agent 步骤;不设每工作流长期授权、不设每 agent 常设授权(任何预授权都把同意时点从派发时刻移走)。只读 profile 具名 agent 直通无门(证明链同一强度,无授权增量)。

**越权处理(fail-closed 人可读):** 发布期名册外→拒绝发布不落行(新增,沿既有形状 workflow-publish.ts:84-96);执行期名册行缺失/agent 不存在/证明失败→失败关闭不派发(既有拒绝形状 opencode-run.ts:226-232 推广);决策期范围漂移→决策拒绝、审批 revoked(既有,approval-center R3);全链无核验回执一律拒绝(既有,approval-center R2)。

## §3 执行路径细节

- **执行器:** 既有 `opencode.run` 作业链同一 handler(createOpenCodeRunHandler)扩展,不经新执行器;具名路由=作业载荷新增可选 `agent` 字段(载荷形状校验沿 readPayload 既有边界,opencode-run.ts:60-91 区段)。
- **进程边界:** 每尝试独立受管 OpenCode 服务(startManagedOpenCode,opencode-run.ts:197-204),仅 127.0.0.1 本机监听(managed-server.ts:13、:55-56),服务密码仅进程内存、零落库零出站(opencode-run.ts:114-128、:206-207),用毕即停 abort+stop(:336-340);二进制来自 Worker 自身环境(managed-server.ts:50-54)。
- **工作目录:** 非只读 profile 强制绑定 ready workspace worktree——复用既有 workspaceId 验证链(canonical realpath 于仓库根内、非仓库根本身、分支与映射一致,opencode-run.ts:149-192);无绑定→派发前失败关闭(推荐 R4)。只读 profile 沿现状可选绑定,无绑定行为不变(workbench-opencode-executor/spec.md:42-45 既有场景)。
- **网络与文件面(诚实声明):** 工具面由名册 profile 约束——推荐 profile 默认排除 bash/shell/browser/webfetch,允许面仅及声明动作;OpenCode 权限规则是**模型面(提示时)强制,不是 OS 沙箱**,shell 一旦入 profile 即存在绝对路径逃逸理论面;真正的进程/文件系统硬隔离不在本设计范围(列 §12 第 4 项)。文件写入半径由 worktree 分支隔离+PR 评审链收口。

## §4 审计与留痕

**零新增事件族,只扩展既有载荷字段(不新增顶替):** 引擎线 step_delegated(既有,不含指令原文,workflow-advance.ts:259-261);门禁线 gate_requested/gate_approved/gate_rejected(既有 approval-center 全套);执行线 agent_verified(扩具名 agent 与证明结果,opencode-run.ts:233-236)、tool_call 流式(既有,:280-292,knownSecrets 脱敏 :114-128,审计不含凭据)、session_started/prompt_sent(只存长度,:267-276);结算线 output.agent 回填实际执行(既有字段,workflow-advance.ts:163-165)。

**三条审计线边界(沿 REQ-42 §4 体例):** execution_events=引擎/执行审计线(本设计扩展既有载荷);config_write_events(REQ-41)=名册写入审计(本设计唯一新交集,R2 批准后生效);workflow_publish_events(REQ-40)=发布链审计(发布期名册校验沿用既有校验器形状,无新 action,零交集)。approvals 决策行既有。

## §5 发布期与执行期校验衔接

- **发布期:** 具名 ∈ 已发现清单+available(既有,workflow-publish.ts:88-96)+ ∈ 执行名册(新增,静态事实,fail-closed 不落行)。发布期**不做**只读性判定——发布期 facts 来自 config-scan 静态声明(mode='read_only',零活探测,config-scan.ts:166-168),无法读取服务器运行时有效权限;只读性唯一判定源=执行期名册证明,避免两个判定源分叉。
- **执行期·名册证明:** 每次尝试内重证(既有先例:server 启动后 getAgent+readOnlyProblems,opencode-run.ts:215-232);具名 agent 配置在发布后被改→有效权限超出名册 profile→证明失败→失败关闭(「还是刚才那个吗」漂移语义)。
- **双落点结论:** 发布期回答「在名册里吗」(资格事实),执行期证明回答「声明的工具面还在吗」(漂移),门禁回答「被同意了吗」(授权),三层各自 fail-closed。

## §6 爆炸半径控制

| 维度 | 上限 | 锚点 |
|---|---|---|
| 授权半径 | 每运行×每步骤一门禁;拒绝/超时→失败关闭全链 | 既有状态机(approval-center R3/R4) |
| 文件半径 | 非只读 profile 强制 worktree(canonical、非仓库根、分支一致);worktree 是评审与回滚边界,非 OS 沙箱(诚实声明见 §3) | opencode-run.ts:149-192 |
| 工具面半径 | 有效权限⊆名册 profile+catch-all deny+未知工具一律拒绝;bash/shell 默认不入推荐 profile | readonly-agent.ts:92-95、:106-131 结构推广 |
| 并发半径 | 同项目服务不抢占、同运行推进互斥 | opencode-run.ts:139-147;workflow-advance.ts:63-67 |
| 规模半径 | 单运行≤50 步预算 | workflow-advance.ts:188-189 |
| 会话半径 | 每尝试自持服务、密码零落库、用毕即停 | opencode-run.ts:114-128、:336-340 |

## §7 测试策略(实现切片口径)

- **adapter:** 名册证明函数权限矩阵单测(只读 profile 通过/超 profile 拒绝/未知工具拒绝/.env ask 规则缺失拒绝/mode 不符拒绝;复用 fake agent 构造与 resolvePermission 既有语义,readonly-agent.ts:83-131)。
- **worker:** 载荷 agent 字段校验;名册路由(profile 只读→直通按具名执行;非只读→门禁挂起);门禁批准→委托入队、拒绝→失败关闭、超时→既有收割;崩溃窗口自愈(批准后委托前崩溃→下一次推进按 approvals 行重放,幂等键 :33-35);漂移失败关闭(沿 FAKE_OPENCODE_AGENT=unsafe/none 既有形状推广,archive/REQ-28/decisions.md:77-82);强制 worktree(无绑定派发前失败);结算回填实际 agent。
- **api:** 授权门决策形状(区分既有直接结算门);裸 actor/伪造回执拒绝矩阵既有零回退;响应面键集零变化红线。
- **database:** 发布校验名册资格(在/不在/facts 缺失三例双写,沿 D4 先例 archive/REQ-28/decisions.md:47-55);schema 载荷 agent 字段形状。
- **e2e:** 全链(定义含具名 agent→发布→运行→证据卡→批准→执行→结算回填)与 fail-closed 轨(名册外/证明失败/未核准)。
- **既有回归:** 只读代理直通零回退(READONLY_AGENT_ID 默认委托、intake/design/review 委托语义断言保留);默认模板零影响断言(workflow-executors.spec.ts 既有 8 处 agent 用例按新语义更新)。

## §8 规格影响

**实读现规格计数:** workbench-workflow-engine **19R/64S**、workbench-approval-center **4R/7S**、workbench-opencode-executor **3R/7S**、capabilities **21**(本次实读;REQ-42 文档 §8 所记 approval-center「3R/9S」与本次实读不符,以本次实读为准,不影响本设计)。**本单(设计-only)specs 零改动**:红线条文 R16「全过程 MUST NOT 出现具名非只读 agent 执行」(spec.md:433-435)在业主批准实现切片前继续真实。归档落位:实查 `openspec/changes/archive/` max=REQ-31(REQ-42 占用)→ 本设计归档 **REQ-32**(工单号与归档号解耦先例,archive/REQ-28/decisions.md D0)。

**实现切片 delta 草案(随本设计存档,逐字定稿归实现切片 Gate A 包):**

```markdown
## workbench-workflow-engine — MODIFIED Requirements

### Requirement: agent 步骤具名执行经名册证明与授权门(整块替换「agent 步骤经已证明只读代理真实执行」)
系统 SHALL 经名册证明裁决具名 agent 执行:具名 agent 在执行名册内且 profile 只读时,经与既有
只读链同强度的名册证明后按具名真实执行;profile 超出只读时,推进 SHALL 先挂起审批门,经受控
核验通道核准后方可委托;证明失败、agent 不可用、名册外或非只读 profile 无绑定工作区 SHALL 不
派发并以人可读原因失败;结算 SHALL 回填实际执行的 agent 标识。默认无具名委托
(READONLY_AGENT_ID)与 intake/design/review 委托语义 MUST 零回退。

#### Scenario: 名册外具名拒绝执行
- WHEN 运行到达具名 agent 不在执行名册内的 agent 步骤
- THEN 步骤以人可读原因失败,后继保持 pending,不派发任何作业

#### Scenario: 非只读 profile 未核准不派发
- WHEN 非只读 profile 的具名 agent 步骤尚未获受控通道核准
- THEN 步骤挂起等待审批,无委托作业入队;核准后按幂等键委托并回填实际执行 agent

### Requirement: 发布期校验节点引用与环境事实(追加一条)
发布校验 SHALL 追加:agent 步骤具名的 agent MUST 在工作流执行名册内,否则拒绝发布不落任何行。

#### Scenario: 名册外具名拒绝发布
- WHEN 发布含具名 agent 不在执行名册的 agent 步骤
- THEN 发布被拒并逐项报错,不落任何行

## workbench-opencode-executor — MODIFIED Requirements

### Requirement: 真实执行作业由独立 Worker 驱动真实 OpenCode 会话(具名路由扩展)
携带具名 agent 的作业 SHALL 在每次尝试的任何提示前证明该 agent 有效权限⊆名册 profile 并读回
会话切换;非只读 profile 作业 MUST 绑定已核验工作区,无绑定拒绝派发;证明失败不发送任何提示词。

#### Scenario: 具名非只读证明失败不给提示词
- WHEN 作业具名 agent 的有效权限超出其名册 profile
- THEN 该尝试以人可读原因失败,无提示词发送,无成功结算

## workbench-approval-center — MODIFIED Requirements

### Requirement: 审批队列与证据展示(授权门证据卡扩展)
agent 授权门行 SHALL 在证据卡展示具名 agent、名册 profile(允许工具面)、只读性判定依据与执行
目标绑定,决策仍只经受控核验通道。

#### Scenario: 授权门证据卡完整呈现
- WHEN 展开一条 agent 授权门待批行
- THEN 证据卡给出具名 agent、名册 profile、目标绑定与核验回执区

## workbench-config-management — ADDED Requirements(条件:R2 批准名册载体)

### Requirement: 工作流执行名册及其审计
系统 SHALL 提供工作流执行名册配置(条目=agent、允许工具面、是否强制工作区),写入 SHALL 经配置
保存链逐条落 config_write_events 审计。

#### Scenario: 名册写入留审计
- WHEN 业主保存或修改执行名册条目
- THEN 配置写入落 config_write_events,条目变更可回放
```

## §9 设计文档验收自验清单(已自验)

1. 三候选授权载体逐项诚实比较+推荐定案,单用户诚实声明在案(§0/§2)。
2. 现状 fail-closed 边界全部代码锚点实读,零凭空发明(§1,20+ 锚点)。
3. 「当前无消费者」有实读证据与口径声明(§0)。
4. 需求前提核验:授权扩张尚不存在,前提成立,无需降级;附带发现(发布期接受非只读具名+执行替换披露)如实呈报(§0)。
5. 与 REQ-42 权限链异同成表+复用清单(§1)。
6. 证明机制形态明确(名册证明=既有链推广,启动尝试内重证+工具面白名单+失败不派发,对应 REQ-43 AC 第 2 条)(§3/§5)。
7. §10 R1–R6 完备,批准/拒绝含义双向。
8. 设计-only 不变式:零实现/零迁移/零 specs 改动;delta 草案随档;归档落位实查(REQ-32)。

## §10 业主逐项批准清单

| # | 裁决内容 | 推荐 | 批准后含义 | 拒绝后含义 |
|---|---|---|---|---|
| **R1** | 执行语义:(a) 维持现状(具名永不执行,执行恒只读代理)/ **(b) 名册+证明+逐次门,具名真实执行** / (c) 全部具名一律门(不分 profile 只读与否) | **(b)** | (b) 成为 agent 步骤具名执行的唯一合法语义,实现切片可按本设计立项;R16 红线条文随实现切片被 delta 取代 | 语义维持现状;本设计降级为存档裁决请求,具名 agent 永久不执行,REQ-43 目标需另寻路径 |
| **R2** | 授权载体与粒度:名册=config 资格+工具面声明(写入落 REQ-41 审计)+ 逐次授权门(每运行×每具名非只读步骤,审批中心受控通道);不设纯白名单预授权、不设定义声明即授权 | 是 | 唯一授权事实=受控核验通道回执;名册只是资格门 | (视为修改):业主可改「名册内默认放行(纯白名单预授权)」——设计删③环,授权真空风险业主自担,逐次同意与门禁审计消失 |
| **R3** | 名册证明与 profile 形状:条目={agent, allowedTools, worktreeRequired};证明=有效权限⊆profile+catch-all deny+.env 规则+mode;bash/shell 默认不入任何推荐 profile | 是 | 证明机制形态钉死(与 READONLY 链同强度) | 可改:允许特定条目显式声明 bash/shell(仍受逐次门+worktree 约束);或收紧为只允许只读 profile 条目(则 R1 实质退回 (a)) |
| **R4** | 执行路径:非只读 profile 强制 ready worktree 绑定,无绑定派发前失败关闭;只读 profile 沿现状可选绑定 | 是 | 半径上限=worktree 分支+profile 工具面 | 可改:允许仓库根直跑(半径上限降为分支+审计+门禁,无 worktree 隔离,业主自担) |
| **R5** | 审计与结算:零新增事件族;agent_verified/step_delegated/结算 output.agent 扩具名;审计不含凭据(既有脱敏) | 是 | 审计粒度定案,REQ-43 AC「tool_call 流式审计覆盖非只读执行」由既有能力承载 | 可改:要求独立非只读审计事件族(新增面,需另立 delta) |
| **R6** | 交付裁决:设计批准后立即立项实现切片(本单 AC 两阶段);或设计留档推迟至真实消费需求出现 | **立项**(本单即为此立;「当前无消费者」事实已如实呈报于 §0,业主可翻转) | 实现切片进入 Gate A,分片交付(§7 口径) | 推迟:现状语义继续,本设计归档 REQ-32 待召 |

## §11 风险分级

本单(设计-only)=**low**(零代码/零迁移/零行为变化/零 specs 变化)。实现切片(若 R6 批准)=**high**(授权扩张本质是修改安全不变量 R16+具名 agent 真实写路径;五重护栏=名册资格+名册证明+逐次门+worktree 绑定+流式审计;「模型面强制非 OS 强制」限制如实声明于 §3/§6;与 REQ-43 frontmatter risk_level=high 一致)。本设计文档交付可 auto_intake——纯设计裁决载体,不含任何执行面。

## §12 scope_questions

1. **Issue #163 原文核验结论:** 编排者 gh api 在线实读(2026-12-10):标题「REQ-43 具名非只读 agent 工作流执行(授权扩张,业主审批轨)」、state=open,正文 6 条 AC 与本设计 §1/§2/§4/§5/§7/§8 逐条对应;需求前提成立。✅(补:REQ-43.md 本地 plan 文件「背景」段残留 issue_pending=true 陈旧文本,与 frontmatter 不一致,以 frontmatter 为准,不影响本设计)
2. 发布期不做只读性判定(判定源唯一化到执行期名册证明,config-scan 静态声明不支持活探测,config-scan.ts:166-168)——是否接受,列 R2/R3 附带裁决。
3. bash/shell 是否可进任何名册 profile——推荐默认禁止,如需开放走 R3 修改态,每次声明本身是显式配置同意。
4. OS 级沙箱(进程/文件系统硬隔离)不在本设计范围;如业主要求,另立独立单。
5. REQ-42 归档文档 §8 所记 approval-center「3R/9S」与本次实读(4R/7S)不一致,以本次实读为准;不影响本设计结论。
6. 归档序号:实查 archive max=REQ-31 → 本设计归档落位 **REQ-32**(D0 解耦先例,archive/REQ-28/decisions.md:12-15)。
