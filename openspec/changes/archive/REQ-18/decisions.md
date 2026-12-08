# REQ-18 决策史（裁定日志）

按裁定时间排序；每条含依据与代码证据。Gate A 批准：GitHub Issue #115 评论 7503930262（需求 +
Planner 关键发现 + 裁决 D1–D3 + spec delta 全文 + 测试计划 + AC1–AC11，全文经
`gh issue view 115 --repo hutong236/hulane-opencode --json comments` 逐字取回并以包原文为准）。
实现分支：`feat/crash-recovery`（基于 origin/main `a53e0fc`，workbench 依赖已 npm ci）。工作单号为
REQ-17。

## D1 `hulane_worktree_create` 幂等性未实测（Gate A 裁决，逐字采纳）

- 裁决：在 Hulane 侧实测或裁决之前，preparing 孤儿行一律停 needs_attention 人工处置，不做自动修复
  ——workbench 代码无法回答 Hulane 侧行为，不猜。
- 实现：`scanCrashResidues` 收录 preparing 工作区行 → 发现分类 needs_attention，处置仅记录决策
  （confirmed_external/repaired_local 均为记录级，工作区修复走既有 workspace API 通道——check
  fail-closed / cleanup 守门，本通道零自动修复）；发现落行后工作区行状态零改动
  （recovery-reconcile.spec AC5 案断言 `state === 'preparing'` 不变）。

## D2 危险类处置约束级别（Gate A 裁决，逐字采纳）

- 裁决：采用"受控 API + actor/依据审计 + 不绕过既有门禁（核验回执通道零改动）"；**不**升级到
  approval-center 回执级。
- 实现：处置仅经 `POST /api/recovery/operations/:id/resolve|dismiss`（actor + expectedRevision +
  detail 依据）；`approvals` 表与核验回执通道零 diff；waiting_approval 门禁的既有语义未被触碰
  （worker spec「crashed gate replays / waiting_approval run untouched」案）。

## D3 轮询参数环境变量（Gate A 裁决，逐字采纳，默认值实现期定）

- 裁决：`WORKBENCH_RECOVERY_ROUND_MS` 间隔与每轮候选上限默认值实现期定，仿 D5 环境变量约定
  （非法值启动即失败），零新表。
- 实现：`WORKBENCH_RECOVERY_ROUND_MS`（默认 60_000，正整数）、`WORKBENCH_RECOVERY_MAX_CANDIDATES`
  （默认 10，≥1 整数）；`recoveryEnvOptions()` 一次性解析，非法值抛错（注册期即失败）；
  单目标外部读取超时为通道自有边界 `withExternalBound`（默认 10_000，选项可注入）——reader 挂起/
  抛错/迟到都变为 facts=null + timedOut 记录，绝不伪造对账（外部超时不伪造场景）。

## D6 归档目录落位 REQ-18（工单号 REQ-17 与归档号解耦，既有先例）

- 情况：本切片工单号为 REQ-17，但 `openspec/changes/archive/REQ-17/` 在 main `a53e0fc` 上已被
  WB-018 跨项目调度（上一单）的决策史占用；实查 archive 下最大编号为 REQ-17。目录名全局唯一。
- 裁定：落位 `REQ-18`（archive max+1），工单号与归档目录号解耦——与 REQ-12（工单 REQ-5）、REQ-14
  （工单 REQ-9）、REQ-15（工单 REQ-11）、REQ-16（工单 REQ-13）、REQ-17（工单 REQ-16）的既有先例一致。

## D7 规格计数勘定：ADDED 6R/15S（包首"13S"与正文不符，以正文为准）

- 依据：Gate A 包首写「ADDED 6R/13S」，delta 正文实数 6 需求 15 场景（2+3+3+2+3+2）。REQ-17
  （WB-018）先例 D7 已确立"包首计数与正文不符，以正文为准"。
- 裁定：`workbench-crash-recovery` 主规格按正文落 6R/15S；spec pin `requirementCounts` 钉 6；
  归档 delta 逐字保留包原文（含其自身标题行），`expectedGroups["REQ-18"] = ["ADDED","MODIFIED"]`
  （校验器把相邻 MODIFIED 组并为一个组，REQ-16 先例）。

## D8 有界测试约定（承 REQ-16/WB-018 D8，本轮硬要求）

- 裁决：每测试 node:test timeout；驱动循环 maxTurns + 墙钟 deadline 双上限；禁 `await runtime.run()`；
  SQLITE_BUSY 视为重试节拍。上轮 Coder#1 死于无界等待。
- 实现补强：崩溃注入测试的驱动轮对 `worker.turn()` 附加墙钟 race（`Promise.race([turn, sleep])`）——
  一个挂在真实悬挂工具上的 turn 永不返回，race 让驱动继续、让悬挂 turn 如实保留租约（与真实"活worker
  卡死"同构）；worker `recovery.reconcile` 的单目标外部读取为通道自有边界（D3），注入的悬挂 reader
  也被兜住。实测：崩溃注入案 1.5s 内收敛，全套 11 案约 5s。

## D9 处置史落位：finding_json 内追加式 history（Gate A 未固定表示，实现期自定）

- 依据：迁移契约钉死 EXPECTED_TABLES +1（仅 `recovery_operations` 一表）且工单列清单未含独立事件表；
  Gate A delta「操作日志与 CAS」条款把"局部与外部事实、分类、处置史"并列为同一操作日志行的内容。
- 裁定：处置史为 finding_json 内的追加式 `history` 数组（每条 {at, actor, action, detail}，与状态
  变更同事务追加，经 redactPayload 脱敏）；冻结部分（local/external/readonly_tools）永不改写。
  API detail 响应同时返回扁平 history 数组。`run_parked`/`run_resumed` 等运行级审计另落
  execution_events（带发现引用），两处各司其职。

## D10 门禁崩溃残留的分级：确定性重放审批请求（Gate A delta 未逐项列 gate，实现期裁定）

- 依据：分级 SHALL「只按冻结载荷」；delta 只点名条件判定/记录式结算为确定性、code/test/worktree 为
  危险。running 门禁=崩溃发生在 startStep 与 requestGateApproval 之间（若已请求则为 waiting_approval
  ——分工边界明言不触碰）。
- 裁定：running 门禁 → deterministic_replay，重放既有 `requestGateApproval` 路径（引擎自有语义，
  幂等守卫 only-running，产生一条审批请求等待真人决策）——不新建发现、不停运行；等待中的门禁与
  waiting_approval 运行零触碰（worker spec 专案断言：状态/事件 seq/推进作业全不变）。

## D11 处置效果矩阵：哪些决议落哪些受控重入队（Gate A 未逐格固定，实现期自定并记档）

- workflow_step：retried → 步骤重入队（running→pending，恢复定义的受控迁移，分工边界「除本能力定义的
  人工处置」明言 carve-out）；skipped → 引擎 skipStep（running→skipped 既有合法迁移）；
  confirmed_external → completeStep（人工外部确认结算为 succeeded，output 带 confirmation 标记与
  发现引用）；repair_local → 仅记录（不适用）。
- job：retried → `requeueJob`（needs_attention→pending，恢复定义的受控迁移，租约/退避/预算等队列
  自有语义零改动）；其余仅记录。
- workspace/scheduler_task/work_item_link：全部仅记录——工作区修复走既有 workspace API（D1）、调度
  侧走既有 cancel/retry 通道（settleRunning 不重复）。
- 运行级：处置后若运行仍 parked 且无打开发现 → resumeRunAfterRecovery + 入队下一次推进（gate release
  先例：API 入队、页面永不拥有推进）；dismiss 亦触发同一恢复检查（人工确认无需处理也是一种处置）。
- Web 面板按范围给按钮（actionsFor），记录级决议不给误导性按钮。

## D12 已知边界与未验证事项（如实声明，不阻塞）

- 恢复扫描不含「可按确定性键补入队」的委托步骤残留判定（分工边界 SHALL：委托类维持既有结算扫描；
  worker spec 断言恢复通道对其零发现、零 replay 事件，advance 自愈按键补入队）。
- 活 worker 卡死（租约未死）期间，同项目恢复轮被既有每项目互斥挡住——租约回收仍归作业队列（分工
  边界 SHALL），恢复轮在其后自然拾起；这是队列既有语义的如实结果，不是本通道缺陷。
- e2e：不新增硬指标（worker 双 runtime 共库层等价覆盖先例），既有标本全绿；恢复链路浏览器级标本留
  独立小任务（WB-018 D4/R2 同款）。
- OpenCode 服务注册表 pid 存活检查未纳入本轮默认 reader（只读事实源清单中的可选项，非必须项；
  hulane_status + 本地文件系统检查已覆盖本轮全部发现类型），留待有 opencode.run 崩溃场景的实际需要
  时以同款注入 reader 落地。

## R1 返工第 1/3 轮（Tester#1 判 AC3 failed）：issue_pending 滞留的只读核验与镜像修复（R 节返工记录）

- 判定事实（Tester 独立实跑，本轮实读复核）：第 1 轮 `scanCrashResidues` 只覆盖三类（非委托 running
  步骤 / needs_attention 作业 / preparing 工作区行）；scope 枚举虽有 `work_item_link` 但恢复链路从不读
  `external_work_item_refs.issue_pending` 滞留行——`hulane_flush` 远端成功而本地 `recordFlush` 丢失的
  崩溃窗口无检出、无修复、无测试、decisions 无 descope 记载（AC3 failed）。
- 裁定（扫描挂点与四分支语义）：滞留行列为**第四类崩溃残留**——`scanCrashResidues` 增 `workItemLinks`
  （`external_work_item_refs r JOIN requirement_work_item_links w JOIN requirement_versions v`，取
  `r.issue_pending = 1`，逐类有界同前三类），携带镜像冻结事实（工单号/link_status/link_revision/
  external_status/external_revision/版本标题 `json_extract(content_json,'$.title')`）。恢复轮
  （`recovery.reconcile`，挂在 workspaces 循环之后）对每行只读调 `hulane_status`（复用既有 reader 通道
  + `withExternalBound` 超时边界，超时预算不变），按纯分级器 `classifyFlushResidue` 落四分支：
  1. **pending_online（跳过，零写入）**：远端仍 `issue_pending=true` → flush 在线窗口未到，非崩溃残留，
     归既有 pendingSync 通道——恢复通道不为其立发现、不为其读第二次（本地无法区分"已发起 flush 而记录
     丢失"与"窗口未到"，读是唯一判别手段，故每轮每滞留行恰一次只读，代价有界 D3）；
  2. **repair（确定性镜像重放，AC3 主路径）**：远端 Issue 可证存在（`issue_pending=false` + 编号为正
     整数 + `https://github.com/` URL）且工单号、标题（=需求版本 content.title，本地唯一可得基准——
     自定标题创建的滞留行因此一律停人工，保守侧）、external_status 均与本地冻结事实一致、revision 恰为
     本地+1（flush 自增，fake 与 flush 语义一致；不满足即不可证）→ `repairFlushMirror` 只补记账写
     （link `pending_local`→`synced` 以 link 自身 revision CAS、ref 落 Issue 编号/URL/external_revision/
     last_synced_at、同事务 `flush_synced` 审计带 `recovered_by: recovery-reconcile`）——**绝不调用
     hulane_flush（AC5 台账断言零创建类调用对新路径照旧全绿）**；
  3. **conflict（停人工）**：Issue 存在但 revision 越过 flush 自增或 status 变动 → 复用既有
     `work-items.verify` 路径语义落 conflict（ref 如实刷新、link 转 conflict），发现保持 open 转
     needs_attention——不自动清除；
  4. **needs_attention（停人工）**：超时 / 工单号不符 / 标题不符 / Issue 字段不完整 / status/revision
     字段缺失 → 镜像零改动，发现 open（超时另记 external_timeout）——**D1 边界仍守：不可证即不修复、
     不伪造、不猜 Hulane 侧行为**；repair 的 CAS 冲突（并发变更）同样转 needs_attention 发现。
- 实现：database `work-items.ts` 增 `repairFlushMirror`（CAS + ref 更新 + 同事务审计，校验同
  recordFlush 契约）；database `recovery.ts` 扫描增第四类；worker `recovery.ts` 增 `classifyFlushResidue`
  纯分级器与 work_item_link 循环（round result 增 `recovered` 台账，scanned 计入第四类）；默认 reader 的
  hulane_status 事实抽取纯追加字段（title/issue_pending/issue_number/github_issue_url，既有断言不受
  影响）；fake-hulane 纯追加 SEED 第 4 段可选标题（既有 3 段行为不变）。
- 测试（全部 D8 有界）：database 2 新案（扫描第四类有界+镜像冻结字段；repairFlushMirror CAS/审计/
  失败不改审计）；worker 4 新案（分级器四分支单测；远端 flush 成功→镜像修复+台账仅 hulane_status+
  零发现+round result 台账；revision 越过→verify conflict+发现 open 停人工；status 悬挂→open 保持+
  external_timeout+镜像原样）。
- 勘误（Tester 实测为准）：第 1 轮交付自报的实跑数字经 Tester 独立复核确认无偏差（database 170/170、
  worker 89/89、api 135/135、web 77/77、根 208/208、e2e 27 文件 96+3skip）；本轮返工后数字以最终实跑
  为准（database +2、worker +4）。

## R2 返工第 2/3 轮（Reviewer#1 判 changes_requested：1 blocker + 3 concerns，全部有 file:line 证据，本轮实读复核后修复）

### B1（blocker）残留判别补"推进作业租约存活"依据——跨项目误停活命令

- 判定事实（实读复核）：`scanCrashResidues` 原步扫描只看"running 运行的非委托 running 步骤"，不读
  jobs 表；恢复轮寄宿第一个项目而扫描全局，每项目互斥只在 claim 时挡同项目——多项目部署下，宿主项目
  的恢复轮与非宿主项目活推进作业并发，一条仍在执行（默认 timeout 300s）的 code/test 命令被误判
  needs_attention→park→`requestCancel` 写到租约未过期的活作业上，违反分工 SHALL"不回收租约/租约未过期
  的 running 作业不做任何状态写入"。
- 裁定（双层判别，租约列名为准 `jobs.lease_owner/lease_expires_at/state`）：
  1. **扫描层**：步扫描加 `NOT EXISTS (SELECT 1 FROM jobs j WHERE j.workflow_run_id = s.run_id AND
     j.kind = 'workflow.advance' AND j.state = 'running' AND j.lease_expires_at IS NOT NULL AND
     j.lease_expires_at > now)`——租约未过期的 running 推进作业护住其运行的步骤；
  2. **落写层（worker `runHasLiveAdvance` 复判）**：扫描快照在外部只读读取（预算内可达 10s，D3）期间可
     变陈旧，恢复轮在花外部读取/立发现/park/取消**之前**按同一谓词复判——活推进存在即跳过该目标：
     零发现、零 park、零取消写入；`cancelInFlightAdvances` 另按同一谓词过滤——复判与取消之间 pending
     推进被新认领（新租约）的窗口内，租约未过期的 running 作业不再被写取消（parked 运行使其本就是
     无事可做的成功重放，队列自有语义收尾）。
- 新语义如实声明（见 D12 补强）：心跳存活的活 worker 卡在长命令上时，恢复通道**永不** park 该运行
  （同项目被互斥挡、跨项目被本判别挡）——租约语义归作业队列，这是分工边界的如实结果；租约在复判与
  park 之间死亡→park 照落（崩溃为真）；租约在扫描与复判之间死亡→本轮跳过、下一轮照常 park（延迟有界
  于轮间隔，D3）。
- 测试：database 步扫描判别单测（活租约排除/过期租约与无作业保留/租约死亡即翻转）；worker 直接调用
  恢复轮（免驱动环、D8 有界）跨项目双案——活租约×两轮恢复：零发现、运行 running、活作业
  state/lease_owner/lease_expires_at/cancellation_requested 逐字段不变；租约置过期×一轮：发现+park+
  cancelled_advances 命中该作业。

### C1（concern）处置死锁——选型：resolve 先提交保持不变 + 效果竞态容忍 + 受控 resume 出口

- 判定事实（实读复核）：resolve 在仓储 BEGIN IMMEDIATE 事务内先提交，效果后跑；步骤效果三支
  （reopen/skip/complete）全要求目标仍 running——park×advance 竞态窗口内推进先结算步骤后，效果抛
  WorkflowStepConflictError 映射 400，而发现已 resolved：重放 applied:[]、dismiss 409，运行永久停
  needs_attention 无路由可出。
- 选型理由（三选一实读后裁定）：
  - **同事务不可行**：效果链含跨模块 async 动态导入入队（`import('@hulane/workbench-worker')`）与三个
    仓储各自的 BEGIN IMMEDIATE 事务（reopenCrashedStep/requeueJob/skipStep…），嵌套需重构三个仓储的
    事务边界，超返工最小面；
  - **重排（效果先、resolve 后）更差**：效果写完 resolve CAS 才发现竞争冲突——受控重入队发生在没有
    落决策记录的发现上，审计与状态倒挂；
  - **采纳：效果竞态容忍 + 直接出口**。resolve 先提交的 CAS 语义不动；`applyResolutionEffect` 先读步骤
    现状——不再 running 即竞态已结算（推 `step_already_settled`），决策照落、续走 resume 路径
    （resume 会把已全结算的 parked 运行直接落 succeeded——见 C2）；`failure()` 补
    WorkflowStepConflictError→409（其自身注释契约"400 validation/404 unknown/409 state"本就如此，
    原 400 是漏映射）。
- **受控 resume 出口**：`POST /api/recovery/runs/:runId/resume`，CAS 于调用方所见状态——body 必携
  `expectedStatus:'needs_attention'`，不符即 409（`reason:'recovery_conflict'`）；仓储自有守卫照常生效
  （有打开发现/非 parked → 409），响应 `{ run_id, status, applied }`，resume 后仍 running 才入队下一次
  推进（gate release 先例：API 入队）。零打开发现的 parked 运行由此有了不经处置重放的最后出口；
  web client 增 `resumeRecoveredRun`（严格解码），面板入口不在本轮（见 D12 补强声明）。

### C2（随 C1）settleRunIfComplete 补运行状态守卫

- 裁定：结算 UPDATE 加 `status IN ('pending','running')` 守卫，且 `run_succeeded` 审计仅在 UPDATE 实际
  落地时追加。parked（needs_attention）运行绝不被竞态结算翻成 succeeded——park×advance 窗口内最后一步
  被推进结算后运行保持 needs_attention；failed/cancelled/waiting_approval 运行同获保护（顺带封住既有
  skipStep 不查运行状态导致 failed 运行可被翻 succeeded 的旧口子）。parked 运行的唯一出口是恢复 resume：
  `resumeRunAfterRecovery` 在同一事务内 resume 事件后调 `settleRunIfComplete`——已全结算的 parked 运行
  直接落 succeeded（不需要也不入队推进）；部分结算的 parked 运行照旧 resume 到 running。
- 测试：database（park 后 completeStep→保持 needs_attention 且零 run_succeeded 事件；活运行结算语义
  不变对照；全结算 parked→resume 落 succeeded（事件序 resume→succeeded）；部分结算 parked→resume 仍
  running）；api（竞态后 confirmed_external 处置 200 + `step_already_settled` + resume + 入队，步骤
  既有结算不被覆盖重放）。

### C3（concern）作业错误文本泄漏面——redactText 归纳 + 仓储门双保险

- 裁定：redaction.ts 增 `redactText(text, maxChars)`——自由文本（stderr）不是已知键负载，键拒绝清单
  看不见它；本地机器身份在路径里：POSIX 绝对路径（≥2 段）、`~/` 家目录、Windows 盘符与 UNC 共享路径
  整段替换为 `[local-path]`（`https://…` URL 的路径段因前界为 `/` 或词字符不命中，URL 保留；相对片段
  无机器根不动），脱敏后按上限截断（`…[truncated]`）。生产侧：worker 作业发现 `error` 经
  `redactText(…,300)`；**仓储门**：`createFinding` 对 local 事实内一切 `error` 键字符串递归脱敏
  ——SHALL"审计不含本地路径"不依赖每个生产方自觉。
- 测试：redaction 单测（/tmp、/Users、/var、cwd=、~/、盘符、UNC 全替换；URL 与普通词保留；截断在脱敏
  之后，切口处路径不可存活）；database（仓储门：顶层与嵌套 error 均脱敏、非 error 键不动）；worker
  （needs_attention 作业注入 /tmp 与 /Users 路径错误文本→finding_json 与 finding.local 两者皆不可见、
  `[local-path]` 在案、非路径正文保留、上限截断）；api（GET list/detail 应答不含路径、含
  `[local-path]`）。

### C4（concern）known limits 补声明（不改行为，逐条如实）

- **调度 failed 映射**：绑定了 parked 运行的 scheduler_tasks 会在调度器自己的 settleRunning 轮被如实
  映射为 **failed**（"运行以 needs_attention 结束,任务未完成"，scheduler.ts 既有语义）——调度器读运行
  真相、恢复通道零写调度行（分工 SHALL），本轮不改；运行此后 resume 并成功，任务仍是 failed（终态），
  重提交是人的路径。
- **B1 修复后的新语义**：见 B1 节"新语义如实声明"——活租约（心跳存活）期间永不 park，含跨项目面；
  D12 原"同项目被互斥挡住"条目由本判别扩展为全局语义。
- **O5 双链（无 DB 级防护）**：`enqueueRecoveryRound` 的活轮检查是"读后插"，幂等键为新 UUID，kind 上
  无 DB 级唯一约束——两个 worker 同时启动可各入队第一轮、各成一条自链（每项目 claim 互斥只是串行化
  执行，不去重链路）。后果有界：发现按一目标一 open 去重、确定性重放被步骤 CAS 保护（后者失败重试，
  噪音但安全），外部只读读取量翻倍（仍每轮有界）。本轮声明不修补。
- **O1 步骤级发现归属错位**：workflow_step 发现仍记恢复轮**宿主项目** id（job.project_id），非运行
  所属项目——按 projectId 过滤的列表会把别项目运行的发现显示在宿主项目名下。本轮声明不改（行为变更
  超返工范围）。
- **O2 handoff"API 5 路由"实为 4**：round-1 handoff 记"API recovery.ts 5 路由"，实数 4（list/detail/
  resolve/dismiss）——handoff 已勘误；本轮新增 runs/resume 出口后现为 5。
- **D12 补强**：resume 出口本轮只落 API+client 函数，RecoveryPanel 无运行级按钮（面板以发现为行，
  零打开发现的 parked 运行本就不出现在面板中；运行级入口留独立小任务）。
- 本轮测试与验证（全部 D8 有界，实跑）：database 176/176（+4）、worker 95/95（+2）、api 138/138（+3）、
  web 78/78（+1）、根 208/208、specs pin 8/8、check:syntax 过、lint 过、typecheck 0 错、workbench build
  过；受影响 e2e 单独跑（real-workspace+real-workflow+real-jobs）7 passed + 1 双门禁 skip + 0 failed；
  hulane/、opencode/、bin/ 对 origin/main 零 diff，schema.ts 对 main 纯增量（迁移 17 + EXPECTED_TABLES
  +1，迁移 1..16 零改动）；无疑似死锁发生（worker 全套 20s 内收敛，新案全部直接调用免驱动环）。
