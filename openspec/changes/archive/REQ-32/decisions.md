# REQ-32(工单 REQ-43)决策记录:具名非只读 agent 工作流执行(授权扩张)

## D0 归档落位与授权链

- **归档序号:** 实查 `openspec/changes/archive/` max=REQ-31(REQ-42 占用)→ 本设计归档落位 **REQ-32**。工单号 43 与归档目录号解耦,先例:archive/REQ-28/decisions.md D0、REQ-22 decisions.md D0。
- **批准链(在线实读,GitHub Issue #163):**
  1. 设计段呈报(设计文档全文=proposal.md)→ 业主逐项批准:**「R1–R6 全部按推荐批准」**(#163 评论 7586562138)。
  2. 实现段呈报(Gate A 实现段包:delta 逐字定稿+分片计划+红线,第二段)→ 业主确认开工:**「确认开工」**(对实现段呈报包询问的会话内逐项确认答复;补录落档 #163 评论 7588935519,呈报包本身=评论 7586587438)。delta 定稿文本=该包第一节,逐字落档 delta.md,为实现段法律文本,不得改写语义。
  3. 风险分级:实现切片=high(修改安全不变量 R16+真实写路径;五重护栏=名册资格+名册证明+逐次门+worktree 绑定+流式审计);合并门 waiting_human_merge 预期,届时仍需业主批准合并。
- **R16 红线条文的处置:**「全过程 MUST NOT 出现具名非只读 agent 执行」(原 spec.md:433-435)随 R1 批准被 delta ①整块替换取代——这是本次唯一被显式取代的红线条文,取代依据=业主 R1 批准(授权扩张语义成为唯一合法语义)。
- **诚实声明(随实现继续有效):** OpenCode 权限规则为模型面强制非 OS 沙箱(设计 §3);「当前无消费者」已如实呈报,业主 R6 知情立项。

## D1 业主逐项批准记录(R1–R6,全部按推荐)

| # | 裁决内容 | 批准结果 |
|---|---|---|
| R1 | 执行语义 | **(b) 名册+证明+逐次门,具名真实执行**——agent 步骤具名执行的唯一合法语义;实现切片按设计立项 |
| R2 | 授权载体与粒度 | 名册=config 资格+工具面声明(写入落 REQ-41 审计)+逐次授权门(每运行×每具名非只读步骤,审批中心受控通道);不设纯白名单预授权、不设定义声明即授权;唯一授权事实=受控核验通道回执 |
| R3 | 名册证明与 profile 形状 | 条目={agent, allowedTools, worktreeRequired};证明=有效权限⊆profile+catch-all deny+.env 规则+mode;**bash/shell 默认不入任何名册 profile**(声明面拒收,手改文件按无效名册 fail-closed) |
| R4 | 执行路径 | 非只读 profile 强制 ready worktree 绑定,无绑定派发前失败关闭;只读 profile 沿现状可选绑定 |
| R5 | 审计与结算 | 零新增事件族;agent_verified/step_delegated/结算 output.agent 扩具名;审计不含凭据(既有脱敏) |
| R6 | 交付裁决 | **立项**:设计批准后实现切片随即开工(五片单轮交付) |

## D2 实现段关键裁决(随 Gate A 包定稿)

- **门禁语义扩展(唯一行为 delta):** 既有门禁批准=步骤直接结算 succeeded;agent 授权门批准=放行进入委托(步骤回到 running+按幂等键委托,结算归委托作业终态)。钉子:同意与派发是两个独立写入,引擎无任何路径在 approvals 行 approved 前入队具名非只读委托——未核准时推进一律先挂起;批准后委托前崩溃→下一次推进按 approvals 行重放(幂等键自愈),绝不重复挂门。
- **名册载体:** 工作流执行名册=注册项目仓库根 `hulane-workflow-roster.json`(既有配置存储,零新表零迁移;不写入 opencode.json——名册是工作台自有执行政策,非 OpenCode 配置,避免受管服务读到非其配置语义的键)。条目写入经配置守卫链(形状校验+bash/shell 拒收+备份+写入),逐次落 `config_write_events` 审计(REQ-41 既有表,operation='save',scope='project');查询路由只读;无效/缺失名册文件对所有读者 fail-closed。
- **只读性判定源唯一化:** 发布期不做只读性判定(config-scan 静态声明不支持活探测),发布期名册只回答资格事实(「在名册里吗」);只读性唯一判定源=执行期名册证明(「声明的工具面还在吗」);门禁回答「被同意了吗」。三层各自 fail-closed。
- **名册证明形态:** readonly-agent.ts 既有语义推广=`rosterProblems(agent, profile)`:mode 判定+catch-all deny+未列入 profile 的已知动作一律 deny+profile 外 allow/ask 规则一律拒绝+.env 秘密文件 ask-or-deny;子集语义(⊆ 非 =,agent 可窄于 profile);每次尝试启动后 getAgent(具名)→证明→setSessionAgent 读回,失败即无提示词失败关闭。
- **specs pin 实测(Gate A 包所记 64→68 为包内推算,以合并实测为准):** workbench-workflow-engine 19R/64S→**19R/67S**(①整块替换 2 场景→4 场景、②追加 1 场景);workbench-opencode-executor 3R/7S→**3R/8S**;workbench-approval-center 4R/7S→**4R/8S**;workbench-config-management 13R/45S→**14R/46S**(包记「+1R/2S」与 ADDED 正文 1 场景不符,以正文实测为准,先例:REQ-22 decisions.md D6)。capabilities 21→21。
