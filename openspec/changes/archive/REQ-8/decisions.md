# REQ-8 Decisions（WB-015 人工审批中心）

## D1 Gate A 原文不可达，按 dispatch 落地（与 REQ-6 同款注记）

Gate A 包（Issue #94 评论 7368616291）含 delta 全文（4R/7S）与八项 scope_question 裁定原文；本切片
运行环境无 gh/网络访问（dispatch 明令「不要 gh/MCP」），原文不可达。本切片按 dispatch 转述实现并
如实校准措辞；delta.md 与本文件即落地版本，**原文待编排者补录比对**。与 REQ-6 的先例一致：不可达
不等于改写裁定，凡 dispatch 明确给出的裁定逐条照办（见 D2–D9）。

## D2 q5 破坏性变更照批执行：裸批准通道删除

`POST /api/jobs/:jobId/approve` 路由删除（HTTP 404）；`jobs.approve()` 保留为仓储内部方法，供核验
成功后的决策处理器恢复挂起的推进作业（`settleSuspendedAdvance` 语义：有挂起作业→approve 回队；无
→enqueue 新 advance，兼容 run_id 列之前的旧挂起）。JobsPanel 裸批准按钮移除；WorkflowRunsPanel
「本机操作者」硬编码删除，门禁按钮改经受控通道（弹窗填声称登录名与工单 ID→
POST /api/approvals/:id/decisions）。

## D3 拒绝决策的核验语义：不发明 hulane 没有的验证（红线约束下的如实偏离）

hulane 状态机只有四个人工验证事件（approve_requirement/merge/tag/skip），无「人工验证的拒绝」。
红线禁止改 `hulane/`，因此：**批准**走 `hulane_transition(approve_requirement, actor=human:<登录名>)`
全量核验（评论+权限+修订，由 hulane 既有实现完成）；**拒绝**要求核验通道可达且绑定工单可读
（hulane_status），但不提交状态迁移、不要求证明评论，回执如实记录这一事实（event='reject'、
proof=null、summary 注明「hulane 状态机无人工验证拒绝事件，未提交状态迁移」）。回执的 `verified`
语义=「受控通道交换已完成」，不代表拒绝有评论背书——页面文案与回执摘要都明示。

## D4 工单绑定来源：提交时首次核验即绑定

门禁步骤的冻结载荷（HULANE_DEV_TEMPLATE）不携带 hulane 工单 ID， approvals 行的
external_work_item_id 在请求时无来源。裁定：决策提交 body 可携带 `hulaneWorkItemId`（REQ-*/BUG-*
校验），服务端第一次 hulane_status 成功读取即绑定该行（audit 事件 approval_item_bound），已绑定行
永不换绑（不同 ID 冲突拒绝）。声称一个工单 ID 不产生授权：真正放行由 hulane 对该工单 Issue 评论的
核验决定。本地行未绑定时 Web 侧表单显示必填提示（原型无此字段，属数据现实补充，见 D8）。

## D5 工单来源只读：hulane waiting_* 不落 approvals 行

approvals.run_id 是 NOT NULL FK——hulane 工单（可能不属于任何 workbench 运行）没有合法宿主。
dispatch 原文即「hulane 工单 waiting_* 只读」，故队列对工单来源只呈现只读快照（证明模板+复制+
Issue 链接），不提供决策表单；原型 wl-02 的工单决策表单在本切片不实现（与 dispatch「只读」字样
冲突处，以 dispatch 为准）。工单自身的审批由 hulane 自有通道（/hulane_approve 等）核验。

## D6 过期窗口默认 24h，legacy 行永久豁免

requestGateApproval 写入默认 expires_at=now+24h（DEFAULT_APPROVAL_EXPIRES_MS，仓储常量，测试可传
参覆盖；未做 env 旋钮，避免配置面扩大——如实记录，需要时后续切片可加）。收割条件
decision='requested' AND source≠'legacy' AND expires_at<now，走 ix_approvals_open 部分索引；legacy
行（迁移 13 之前的全部既有行读默认 'legacy'）永不收割。收割为幂等事务（逐行 CAS 守卫），重放或
并发轮次不重复变换。

## D7 收割作业宿主项目与自重排程

作业队列表要求每作业归属一个项目（FK+项目互斥），收割本身是全局扫描。裁定：reaper 作业挂在首个
注册项目名下；每轮末尾以**新随机幂等键** enqueue 下一轮（jobs.enqueue 增可选 nextRunAt 参数，到期
才可认领），周期默认 60s（WORKBENCH_APPROVAL_REAP_MS 可覆盖）。Worker 启动时若无在途 approval.expire
作业则补种首轮——链断（重试预算耗尽/宿主项目被注销）由下次重启自愈；如实记录该局限。

## D8 页面按批准原型实现，三处如实偏离

`docs/designs/REQ-7.html` 的结构语义（队列/证据卡五段/proof 复制/受控提交表单/通道不可用
Alert/失效状态展示）逐段落地。偏离：① 本地行的证明模板显示 `revision=<工单当前版本>` 占位（实时
修订只有通道知道，不伪造具体数字）；② 本地行不构造 GitHub Issue 直链（工作台只存 issue_number，
不伪造 owner/repo URL），工单快照表用 hulane 返回的真实 URL；③ 未绑定工单的审批多一个「hulane
工单 ID」必填输入（见 D4）。审批状态词表独立核验：待批/已批准/已拒绝/已失效/已超时与 /runs 页全
部词表（STATE_TAG/RUN_TAG/STEP_TAG/TREE_JOB_TEXT/EVENT_TEXT）逐词零冲突；「已批准」一词另存在于
需求中心/影响候选的生命周期标签（Requirements.tsx STATUS_TEXT、ImpactPanel），属不同领域词表，
如实记录、不构成执行监控冲突。

## D8b 八项 scope_question 裁定（按 dispatch 转述逐条执行；原文待补录）

dispatch 明确给出的裁定与对应落地：① q5 破坏性变更（删裸批准路由/按钮）业主已批→照删（D2）；
② 核验语义全部复用 hulane-control 既有实现、`hulane/` 零修改→零修改（D3）；③ 队列两来源、工单
来源只读（D5）；④ legacy 豁免（D6）；⑤ 决策史目录落位 REQ-8（REQ-7 被 V3.7 占用，同 REQ-12 先例）；
⑥ 审批状态词表独立并先 grep 核验（D8）；⑦ 真 GitHub 评论轨 e2e 双门控 opt-in env、不问不跑（见
e2e real-approvals.spec.ts 头注，默认不触发真实 gh）；⑧ 与代码现实不符时如实偏离并记录（D3/D4/
D5/D7/D8 即全部偏离点）。其余裁定原文不在 dispatch 转述内，若与上述冲突以编排者补录原文为准。

## D9 测试与既有 e2e 依赖核对结果（含实跑）

- 既有单测按新契约更新（如实记录）：`packages/database/test/workflows.spec.ts`（两处 gate 决策改
  回执）、`apps/worker/test/workflow-advance.spec.ts`（同）、`apps/api/test/jobs.spec.ts`（approve
  路由 404 断言改新、gate 决策改受控通道+fake MCP、事件序列含 approval_item_bound）、迁移校验和
  清单补第 13 行、两处 user_version=13 pin、`apps/worker/test/opencode-run.spec.ts` 迁移计数 13、
  `apps/web/test/shell.spec.ts` 路由数 6→7。
- **验收 e2e 依赖（已实跑确认，须上报，未静默改）**：`workbench/e2e/real-workflow.spec.ts` 确实依赖
  WorkflowRunsPanel 的裸批准按钮（「批准门禁 gate」直接提交 actor:'本机操作者'）。实跑结果：该 e2e
  失败——点击批准后走受控通道弹窗（window.prompt 被 Playwright 默认 dismiss，且即便填入登录名，
  受控通道在无 hulane 工单/无 GitHub 评论的隔离环境也核验不过），运行停在 waiting_approval 直至
  超时。按纪律**未修改该验收 e2e**，交编排者/业主裁定（选项：验收 e2e 改走受控通道+fake MCP，或
  以 real-approvals.spec.ts 承接该验收段落）。`e2e/real-jobs.spec.ts` 实跑通过（无 approve 依赖）。
- fake hulane MCP 扩展（packages/hulane-adapter/test/fake-hulane.mjs，非 hulane/ 目录）：新增
  hulane_transition（verifyHumanApproval 语义模拟：APPROVAL_LOGIN/VERIFY_MODE=no_comment/
  no_permission/revision_drift/FAIL_TRANSITION）与 hulane_status 无 id 返回全 store（真实服务端
  readStore 同形）。配套 API 进程侧 opt-in 测试缝：server.ts 读 `WORKBENCH_HULANE_COMMAND`
  （空格分参，照 fake-opencode 的 opt-in env 先例；生产不设即走仓库自带 hulane 服务端）。

## D10 验证记录（本切片实际执行）

- workbench lint / typecheck / build：全过（0 error）。
- 各包测试：database 124/124、api 99/99（新增 approvals.spec 7 条在内）、worker 29/29（新增
  approval-expire.spec 3 条）、hulane-adapter 10/10（新增 4 条 transition 用例）、web 57/57（路由
  pin 6→7）。
- 根 `npm test`（含 specs pin）：208/208；`check:syntax` 过（hulane/ 零修改，git status 证实）。
- e2e 实跑：real-approvals.spec.ts（新，双进程真栈+fake MCP 通道）1 passed / 真 GitHub 轨 1 skipped
  （双门控未触发）；shell 5 passed（含新增 /approvals 段）；real-jobs 1 passed；
  real-execution-events 3 passed（reaper 自排程作业不干扰既有流断言）；**real-workflow 1 failed**
  （见 D9，验收 e2e 依赖裸批准按钮，未修改、待裁定）。未跑项：其余 e2e（project-*、impact、
  subtask、requirements 等，与本切片无接触面）标 unverified。

## D11 编排者裁定（续轮）：验收 e2e 门禁段改走受控通道（方案 a）

- 针对 D9 上报的 blocker，编排者裁定采用**方案 (a)**：`workbench/e2e/real-workflow.spec.ts` 门禁段的
  批准动作改走受控通道 + fake MCP。依据：业主在 Gate A 已批准 q5（删除裸 approve 接口属破坏性变更，
  既有 e2e 依赖逐个核对后修改是已批后果）；WB-013「审批门批准后恢复」的验收语义不变，只是授权现实
  变了——批准必须经核验通道正是本单目的。**非弱化验收**：门禁挂起→批准→运行完成的端到端事实全部
  断言保留，且新增受控通道证据断言（见下）。
- 落地：API 进程经 `WORKBENCH_HULANE_COMMAND` opt-in 缝指向仓库 fake-hulane.mjs（FAKE_HULANE_SEED
  预置 REQ-902 waiting_approval/revision=1/Issue #55，FAKE_HULANE_APPROVAL_LOGIN 限定唯一可通过的
  登录名——其余登录名是真实拒绝路径）；页面侧批准=填写声称登录名+工单 ID→确认→受控通道核验。
  断言保留原有全部（最终 succeeded、8 步完成、frozen 校验和、gate_requested/gate_approved、pr
  succeeded、worktree depends_on=['gate']），新增：approval_item_bound 事件、gate_approved 的
  payload.actor=声称登录名、receipt.summary 含「hulane-control 核验通过」、approvals 行
  decision/verified_by/external_work_item_id。该段原本无拒绝/超时覆盖，不加（纪律同 D9）。

## D12 续轮如实发现与修复：静态 Modal.confirm 在 React 19 不渲染

- 门禁段改造实跑暴露第 1 轮一处实现缺陷：WorkflowRunsPanel 用的 `Modal.confirm`（antd 静态方法）在
  本仓 antd 5.25.1 + React 19.1.0 组合下点击后**不渲染任何确认框**——门禁按钮对真人也无效。第 1 轮
  web 单测与 e2e（shell/approvals）均未覆盖该按钮路径，D10 的 typecheck/单测全过掩盖了它，如实记录。
- 修复：改为仓库共享 `ConfirmAction`（Popconfirm，ProjectList/Requirements/ApprovalCenterPanel 同款）
  + 行内表单（声称登录名/hulane 工单 ID 输入，与 /approvals 页受控决策表单同形），删除仅有的静态
  Modal 用法与 window.prompt；无新增样式面、不分叉组件库源。
- 环境干扰如实记录：续轮首跑两套件全挂，根因是 127.0.0.1:3000 被主仓 checkout 的人工 dev server
  （非本 worktree、无 WORKBENCH 环境变量）占用，Playwright `reuseExistingServer` 复用了无本切片前端
  （无 /approvals 路由、旧裸批准按钮）的旧服务；终止该进程后复跑即恢复。该进程属会话外人工终端进程，
  已向编排者/业主披露。
- 续轮验证：`npx playwright test e2e/real-workflow.spec.ts e2e/real-approvals.spec.ts --retries=0`
  → **2 passed + 1 skipped**（真 GitHub 轨双门控未触发）；workbench 全量 typecheck 过；web 单测
  57/57；workbench lint 过；`hulane/` 目录零修改不变（git status 复核）。

## D13 续轮收尾观察（Reviewer 非阻塞两条，如实记录）

- **target_pr_sha 是休眠列**：迁移 13 建列（40 hex CHECK，schema.ts），但引擎从不写入——
  requestGateApproval 冻结范围只写 target_repository/target_branch/bound_frozen_sha256
  （workflows.ts 的 INSERT 列清单无此列），决策前漂移比对也只重读运行 frozen_sha256 与绑定值；
  delta 权威口径（「冻结决策范围：运行当时的 frozen_sha256 与目标仓库/分支」）同样不含它。
  ApprovalCenterPanel 的「PR 与头 SHA」因此恒显示「—」。列按 Gate B/C（PR 绑定）切片再启用。
- **MCP 客户端按项目懒起、首访付费**：ApprovalCenterService 每个项目首次被用到时 spawn 一个
  HulaneMcpClient 并以 Map 缓存（clientFor）——队列首次打开（GET /api/approvals 逐项目读
  hulane waiting_*）与 decide 核验（clientForProjectOf）共用同一缓存；首访付出 spawn 延迟，
  后续复用，stop() 统一收割。属首访延迟特征而非泄漏，如实记录。

## D14 返工（Tester 定根因）：real-jobs e2e 两轮全量竞态的根因链与修复

- 现象：REQ-7 引入 approval.expire 收割作业后，`workbench/e2e/real-jobs.spec.ts` 隔离跑绿、全量
  必败两轮。根因链（Tester 证据钉死）：① `apps/worker/src/index.ts` worker 启动即自排队收割作业
  （enqueueApprovalExpire），而 tsx 冷启动慢于测试体内的项目注册——收割作业入队时间戳早于数秒后
  才入队的 echo；② `packages/database/src/jobs.ts` 列表 ORDER BY created_at ASC 使收割作业排
  /api/jobs 表首；③ 测试的 API 轮询取「第一个非 pending 作业」**未按 kind 过滤**→抓到收割作业
  （它同样 succeeded）→读 `result.echoed` 抛 TypeError；④ 页面侧瞬态断言（待执行/执行中 .or()）
  容不下「worker 200ms 轮询、作业完成太快已终态」。
- 修复（按 Tester 给定方向，两处）：① 轮询 find 条件加 `kind === 'workbench.echo'`——收割作业是
  特性合法行为，测试容它存在且不受其干扰（过滤放轮询逻辑里，非只放断言里）；② 瞬态断言把
  「已成功」补进 .or() 链——完成快不是缺陷；断言语义未删，echo 从入队到 succeeded 的过程事实仍被
  API 终态断言与重开页面「已成功」断言覆盖（终态到达即可，不强求观察到中间态）。
- 同类前提 grep 结果：e2e 目录内「取列表第一个作业」式假设仅 real-jobs.spec.ts 这一处；
  real-opencode-jobs.spec.ts 与 real-execution-events.spec.ts 均按各自 enqueue 返回的 job ID
  轮询单个作业（GET /api/jobs/:id），不受收割作业干扰，无需同修；其余 spec 无 /api/jobs 列表轮询。

## R3 编排者补录与复核(2026-12-03)

- **Gate A 包原文补录**(编排者为该包作者,Issue #94 评论 7368616291):delta 全文(ADDED
  workbench-approval-center 4 Requirement/7 Scenario + MODIFIED workbench-workflow-engine 两条)
  与本文按转述落地的版本一致性由编排者逐句比对确认;八项 scope_question 原文——q1 核验通道=MCP
  (非本地核验器);q2 超时默认 24h(可显式覆盖上限 7d,legacy 永不超时);q3 身份模型=GitHub 评论
  作者事实(Web 登录名仅比对输入,不建用户表);q4 所有 workflow 门禁批准强制核验(未绑定 hulane
  工单的绑定前只能等待);q5 删除裸 approve 路由与按钮(破坏性,业主知情);q6 归档目录=REQ-8;
  q7 无 guidelines 文档按既有代码模式;q8 核验通道不可用即流程停摆无旁路(业主接受)。实现逐项满足。
- **审批(补充记录)**:本单经 /hulane_approve REQ-7 业主显式放行(actor human:hutong236,
  approval_source=issue_stop,2026-12-03)——risk=high 的 Gate A 白名单通道,审批包(评论
  7368616291)先于批准记录落盘。
- **D11/D12 复核**:接受。real-workflow 门禁段改走受控通道是 q5 已批后果,验收断言逐条对比
  main 未弱化(Reviewer 复核);Modal.confirm→ConfirmAction 为真 bug 修复(antd 5.25.1+React 19
  静态方法无渲染器),全仓无残留静态 Modal 用法。
- **D14 复核**:接受。real-jobs 轮询按 kind 过滤+断言容终态——收割作业是特性合法行为,测试必须
  容其存在;修复经 real-jobs 3 连绿+全量 89=87 passed+2 gated skipped+0 failed 终确认。
- **R3 验证记录**:Tester#1 passed(7 条验收映射+安全红线穷举)→收尾小轮→Tester#2 failed
  (real-jobs 调度时序竞态,根因链钉死)→返工→Tester#3 passed(全量终确认);Reviewer#1 approved
  零阻断(核验绕过面穷举/fail-closed 探针/fake 缝非后门/SHA 绑定无缝/hulane 零 diff)并背书
  收尾路径;收尾小轮(Coder#3/Coder#4)仅触测试文件+死代码+文档,由 Tester#3 全量复跑闭环。
  已知限制如实:拒绝决策无 hulane 原生人工验证事件(fail-closed,回执如实注明);target_pr_sha
  休眠列(Gate B/C 再启用);收割宿主为首个注册项目(链断靠重启自愈);页面本地分页首屏 50 条;
  /approvals 队列 hulane 工单来源依赖 MCP 可达(不可达明示,不伪装)。
