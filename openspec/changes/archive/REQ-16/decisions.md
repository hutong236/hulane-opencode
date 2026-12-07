# REQ-16 决策史（裁定日志）

按裁定时间排序；每条含依据与代码证据。Gate A 批准：GitHub Issue #108 评论 7471400090（含需求、Planner
摘要、裁决 D1–D5、spec delta 全文、测试计划与 6 条验收标准）。对应实现分支：`feat/workspace-manager`
（基于 main `e514db05`，workbench 依赖已 npm ci）。工作单号为 REQ-13。

## D1 归档目录落位 REQ-16（工单号 REQ-13 与归档号解耦，既有先例）

- 情况：本切片工单号为 REQ-13（worktree 目录 `.hulane/worktrees/REQ-13`），但
  `openspec/changes/archive/REQ-13/` 在 main `e514db05` 上已被 GUI 验收 P1/P2 修复批（BUG-8，
  Issue #96）的决策史占用；实查 archive 下最大编号为 REQ-15。目录名全局唯一。
- 裁定：落位 `REQ-16`（archive max+1），工单号与归档目录号解耦——与 REQ-12（工单 REQ-5）、REQ-13
  （工单 BUG-8）、REQ-14（工单 REQ-9）、REQ-15（工单 REQ-11）的既有先例一致。派单已预判「已知最大
  REQ-15,预计 REQ-16」，实查一致。

## D2 opencode.run 工作区绑定的 payload 形状（冻结兼容原则自定）

- 依据：Gate A 包未固定绑定字段形状，派单要求「具体形状按冻结兼容原则自定并写进 decisions」。
- 裁定：payload 增加可选字段 `workspaceId`（`work_item_workspaces` 行 UUID）。缺省 → 与修订前逐字节
  同行为（既有 payload 键全部不变，既有 opencode-run.spec 全数通过）；存在 → 必须为 UUID（否则 400
  语义的人可读拒绝、retry:false）。选择行 UUID 而非 worktree 路径：绑定的是**记录**而非路径字符串——
  路径可被盘上改名伪造，行 UUID 经 `work_item_workspaces` 校验（存在、属本项目、状态可绑定），再由
  check 用行内字段核验现实。

## D3 状态机语义与「不产生半初始化映射行」的实现口径

- 证据：实读 `workbench/packages/database/src/schema.ts` 迁移 15 CHECK 与部分唯一索引、
  `workspaces.ts` 事务边界、`hulane/scripts/lib/worktree.mjs:29-50`（createWorktree 先建后返回）。
- 裁定：
  1. prepare 一开始就落 `preparing` 行（`prepare_started` 审计），后续任何失败经 `markRejected`
     转 needs_attention + `rejected` 审计——审计事件 FK 指向行，行必须先存在才能留痕；「不产生半
     初始化映射行」落为「没有命名（worktree_path/branch/base/head 全 NULL）的行永远不进 ready/
     in_use」（迁移 15 的 CHECK 强制），needs_attention 空命名行不是可执行映射，是留痕的拒绝记录。
  2. 拒绝行停在 needs_attention（非 removed）：它占据部分唯一索引槽位，天然阻止队列/重试对 Hulane
     状态机的反复打击（D4 的结构性落实）；恢复路径唯一且显式——operator 经 cleanup（无 worktree
     可脏，无 blocker 时 confirm 即 removed）腾出槽位后才能重试 prepare。
  3. `recordPrepared` 只允许一次：已记录命名的 preparing 行拒绝覆盖（WorkspaceStateError），命名
     原样记录绝不改写。
  4. 部分唯一索引的口径：Gate A 文本「worktree_path 唯一」落为 `WHERE worktree_path IS NOT NULL AND
     state != 'removed'`——全列唯一会让 removed 行的历史路径永久封死同一 worktree 的合法再准备
     （Hulane 侧同名路径可复用）；removed 是历史记录不是活动声明，与「每 work_item 至多一个非
     removed 活动」同一口径。
  5. needs_attention → ready 的恢复只经真实 check 通过（观察，不是修复）；check 绝不执行任何写盘
     修复动作。

## D4 cleanup 的守门清单与「移除」的边界

- 证据：实读 Gate A 验收第 4 条、delta「脏工作区清理被拒绝」场景、`hulane/mcp/tools.mjs` 工具清单
  （只有 `hulane_worktree_create`，无 worktree 移除工具）。
- 裁定：
  1. 阻断清单（任一命中即 cleanup_refused + 行转 needs_attention）：`workspace_in_use`（绑定会话
     未清）、`workspace_dirty`（git status --porcelain 非空）、`unfinished_workflow_run`（该工作项
     的 run 处于 pending/running/waiting_approval）、`unfinished_job`（该项目的 job 处于
     running/waiting_approval）。dirty 一律拒绝——confirm 不构成对未提交变更的覆盖，人工必须先
     自行处置（提交/清理），处置后 confirm 才能移除（验收第 4 条的 e2e 即走此全流程）。
  2. cleanup 的 dirty 读取独立于完整 check：worktree 目录消失 → 无可保留 → 不脏（移除允许）；
     完整 check 失败不阻断移除（目录都没了恰是要移除的形态）。
  3. 「移除」只移映射行（state=removed + removed 审计）；盘上 worktree 目录不由本通道删除——Hulane
     本批无 worktree 移除工具，「Hulane MCP 管 worktree 生命周期,工作台管记录、调度与 API」（Gate A
     复用边界）；审计 detail 原文注明此边界。
  4. POST cleanup 不带 confirm = dry-run：留 `cleanup_requested` 审计、返回 removable/blockers，
     状态零变更；带 confirm 且无 blocker 才真移除。

## D5 code/test 回退仓库根的审计与「冻结不变」

- 证据：实读 `workflow-advance.ts` 的 runCommand/defaultRunCommand（argv 直跑、无 shell、超时、中止
  信号）与 delta「无工作区的既有运行仍在仓库根执行」场景。
- 裁定：
  1. cwd 解析每轮推进一次并记忆；映射行存在但检查未过 → 回退 repo_root，且本轮只落一次
     `workspace_fallback` 执行事件（含 problems 摘要，不含路径以外的文件系统信息）——回退是如实
     记录的事实，检查本身已把行转 needs_attention，不是静默降级。
  2. 冻结运行 `frozen_json` 字节零触碰：cwd 解析是运行期读世界，不写定义、不写步骤 payload；无工作
     区行的运行连事件都不产生（e2e 断言 workspace_fallback 不出现）。

## D6 偏差与实读校准（相对 Gate A 包，如实记录）

1. **fake-hulane.mjs 扩展**：为 `hulane_worktree_create` 增补 fake 工具（真实 git worktree add、
   ready 前置、命名与真实 `worktree.mjs` 同构、ready→planning 迁移镜像真实 tools.mjs），并让
   FAKE_HULANE_SEED 支持逗号分隔多种子（三项目并发 e2e/单测需要）。fake 是 workbench 测试基础设施
   （packages/hulane-adapter/test/），不是 hulane/ 控制面；`hulane/` 目录零改动（git status 复核）。
2. **worktree 锁检查的实现面**：MERGE_HEAD/CHERRY_PICK_HEAD/REVERT_HEAD/rebase-merge/rebase-apply
   于 worktree 内 + index.lock/rebase 标记于 linked gitdir（`.git` 文件解析）。「锁如实标记」的
   可验证具体化；git status 失败本身计为 workspace_locked 问题（fail-closed）。
3. **worker opencode-run.spec.ts 的迁移计数 pin 14→15、approval-center/execution-events/
   workflow-engine-upgrade/cross-project-dag-upgrade/project-remote-url（checksum 清单 +15）的既有
   pin 相应顺延**——迁移 pin 的惯常随动（REQ-15 decisions D3.7 先例），非行为变更。
4. **API cleanup 响应含 `removed`/`removable` 双字段**：confirm 成功回 `removed:true`，dry-run 回
   `removed:false, removable:true` 与 blockers；409 回 `reason:'cleanup_refused'` + blockers——
   400/404/409 映射与「响应不含凭据」按 Gate A 不变，响应形状为该裁定的可验证具体化。
5. **e2e 越界拒绝作业用 maxAttempts:1**：队列既有语义是 fail 按预算退避重试（runtime 不消费
   handler 的 retry:false，这是 WB-012 既有行为，本项不改动）；fail-closed 拒绝不因重试而改善，
   e2e 用单次尝试让最终 error 停在拒绝原文。单测层已直接断言 handler 的 retry:false 与三类文案。
6. **`check` 为同步实现**（spawnSync git + fs）：无网络无长任务，同步使 opencode-run/workflow-advance/
   API 三处调用点免于无谓的 await 链；git 调用带 10s 超时上限。
7. **无工单号的 worktree 步骤保持 recorded 结算（实现发现，回归实据）**：内建 Hulane 模板
   （hulane-template，WB-013）的 worktree 阶段是冻结载荷无 `hulaneWorkItemId` 的协作步骤——注入执行器
   落地后若对该形状报错失败，既有模板运行与 real-workflow e2e 不可变更验收即被打破（违反验收第 5 条
   「既有套件全绿」与冻结运行不受影响的边界）。裁定：注入执行器对**未指名工单**的 worktree 步骤透传
   既有 recorded 结算（output 形状逐字节同无执行器路径 `{recorded: payload}`），对**指名了畸形工单**
   的步骤才以人可读原因失败（那是真实的准备请求出错）。delta 措辞「无执行器时保持既有 recorded 结算」
   按此校准为「无执行器、或冻结载荷未指名合法 Hulane 工单时保持既有 recorded 结算」——语义是 delta
   「注入优先级不变 + 冻结运行不受影响」两条既有边界的可执行化，非扩权。单测
   （workspace-manager.spec delegate 用例）与 real-workflow e2e 双向钉住。
8. **单测对 handler `retry:false` 的钉住与队列语义的边界**：runtime 的 workOne 不消费 handler 返回的
   retry 标志（WB-012 既有行为：fail 一律按预算退避重试，终态 error 为最后一次尝试的文案）——本项
   不改动该语义；三类拒绝在单测层钉住 handler 直返（retry:false + 各自文案），e2e 的越界拒绝作业用
   `maxAttempts:1` 让终态 error 停在拒绝原文。队列预算语义的演进（如 retry:false 直达终态）归
   WB-018/后续单，不属本项。

## D7 尝试结束释放会话绑定（返工 B1 裁决：选方案 a）

- 证据：Reviewer#1 blocker 实证 + 返工实读复核——`opencode_session_id` 全库唯一写入方
  `bindSession`（workspaces.ts），cleanup 阻断条件含 `state === 'in_use' || opencode_session_id !== null`
  （workspace-manager.ts），opencode.run 主路径发提示词前 bind → 行 in_use+session，作业终态后无任何
  回置路径 → confirm 清理永远 409 `workspace_in_use`，验收第 4 条主路径不可达，与状态机注释
  「in_use → … → removed」矛盾。既有测试全部用从未绑定过的工作区绕开了它。
- 裁定：**选方案 (a) 尝试结束释放绑定**，弃方案 (b)（cleanup 放行已停会话）。理由：opencode.run 的
  会话本就是 per-attempt「用毕即停」——handler 的 finally 无条件 abort 会话并停掉本次自持的服务，作业
  一结算会话必然已死；此时行内 `opencode_session_id` 是过期事实而非活绑定，与其在 cleanup 时去校验
  「会话已终态/服务已停」（工作台对 OpenCode 会话没有可靠活性事实，只能信 absence，且行永远停在
  in_use、状态面说谎），不如在结算点如实释放。释放语义：
  1. **释放点**：仅 `WorkerRuntime.workOne` 的结算路径——complete/fail（含 catch 兜底 fail）成功
     （CAS 赢得租约）之后；lost-lease 在任何结算前返回、崩溃根本不结算，故崩溃/回收路径**不释放**，
     行保持 in_use+session 可查，cleanup 继续拒绝（fail-closed，「未完成执行」阻断优先不变）。
     waiting_approval（门暂停）同样不释放——尝试只是暂停，声明继续持有。
  2. **落点按结算结果如实**：succeeded 且无脏 → ready；failed/cancelled → needs_attention+dirty 如实
     （脏由 manager 现读 git status，一次真实观察）；succeeded 但有脏 → needs_attention+dirty；仅
     退避重试（settled=pending）→ 清 session 但**保留 in_use**（作业未完，下一次尝试重验证重绑定，
     两尝试间隙 cleanup 不得插入）。行级守卫是 session id 本身：行上不是这个 session 的绑定一律
     不动（幂等：重复释放、session=null、已 removed 都是无事发生的原样返回），崩溃恢复的新绑定
     不会被旧结算覆盖。
  3. **AC2 证据链重述（映射行 session 字段语义变更）**：`work_item_workspaces.opencode_session_id`
     是「当前/最近一次活动绑定」，只在尝试存续期保证有值；终态后的持久审计事实是
     `jobs.opencode_session_id`（每次尝试 markSession 写入）+ 执行事件流（`workspace_bound` →
     `workspace_released` 同 session id 成对）+ 工作区审计（`bound` → `released`）。进行中的映射行
     断言由 handler 直返测试钉住（runDirect 结算前行内 in_use+session 与作业行一致）；终态后断言
     以作业行+事件为审计事实（runtime 路径测试与 e2e 双向钉住）。作业行与工单行零改动。
  4. **实现面**：迁移 15 的 events action CHECK 增 `released`（迁移 15 本身未发布，属本分支新增，
     1..14 零触碰）；`WorkspaceRepository.releaseSession`（immediate 事务 + 同事务审计）、
     `WorkspaceManager.releaseSession`（脏现读后交仓储）、`WorkerRuntime.releaseWorkspaceBinding`
     （payload.workspaceId 键入，失败只上 stderr 不影响已结算作业）。
- 已知边界（如实声明，不静默修补）：作业在退避期被外部取消（requestCancel 于 pending → cancelled）
  时结算已发生过，行停留 in_use 无 session——cleanup 以 `workspace_in_use` 拒绝，需人工处置；崩溃后
  尝试预算耗尽（reclaim → needs_attention）同理不释放，现场保留待人工。两者都是 fail-closed 侧的
  保守面，不是放行。

## D8 prepare 窗口并发 check 不降级 preparing 行（返工 C1 裁决）

- 证据：行落 preparing（无命名）后、MCP 往返窗口内，任何 check()（GET /api/workspaces/:id 即真实
  检查；workspaceCwdOf 同路）经 markCheck 把行打到 needs_attention，随后 recordPrepared 抛
  WorkspaceStateError，prepare 失败转 rejected——状态查询竞态能拒绝一次真实 prepare。
- 裁定：**修一处——仓储 `markCheck` 对「无命名的 preparing 行」不翻状态**（状态保持 preparing，检查
  事实照常入账：last_checked_at 更新、check_failed/check_passed 事件如实、dirty 如实）。理由：无名
  preparing 行归 prepare() 所有，其唯一合法降级路径是 prepare 自己的 markRejected；check 对它的
  not_prepared 是真话但不是降级依据。recordPrepared 保持严格（只允许 preparing、命名只记一次），
  不开 needs_attention 恢复口子。带命名的 preparing 行不受此特例保护（prepare 的终检照常可判
  ready/needs_attention）。

## R 编排者复核与验证收口

### R1 返工第 1/3 轮记录（Reviewer#1 changes_requested → 本轮修复）

- Reviewer#1 结论：1 blocker（B1，见 D7）+ 2 concern（C1，见 D8；C2 规格计数笔误）+ 8 observation。
- C2：计数勘误——新能力规格实为 **4 需求 6 场景（2+2+1+1）**，proposal.md「ADDED 4R/7S」、delta.md
  「4 需求 7 场景」、test/specs.test.mjs 两处注释（「七个场景」「场景共七个 2+2+1+2」）、
  docs/SESSION_HANDOFF.md「4R/7S」共五处文字更正；规格结构（需求/场景正文）零改动。
- 声明补录（observation，不改行为、不修补，逐条入 handoff known limits）：
  - **O3** `createWorktreeDelegate` 的 `payload.hulaneWorkItemId ?? payload.id` 回退通道
    （workspace-manager.ts）：未来 worktree 步骤定义若携带无关的 `id` 字段会被当作工单号判不合法而
    失败步骤；现状冻结模板无此形状，属对未来定义的约束。
  - **O4** `opencode.run` 的 `workspaceId` 未校验与作业所属 work item 挂钩：同项目跨工作项的错配
    绑定在手工 API 面可能发生（行仍须属本项目、过 check、服务以行内 worktree 启动——世界核验全部
    生效，错配只是映射语义上的「借道」）。
  - **O5** 同一工作区可被并发绑定作业共享，单 session 字段后写覆盖：bindSession 无占用校验，后绑定
    的作业覆盖前行内 session id。D7 选 (a) 后的并发终态释放行为：两作业并发结算时，释放以 session
    id 为守卫——各自只清自己绑定的 id，后结算者清自己所绑；若 B 先绑 A 后覆盖（O5 共享），A 结算时
    行上已是 B 的 id，A 的释放是无事发生的 no-op，B 结算时如实释放。不会出现「A 的结算清掉 B 的活
    绑定」。
  - **O6** check 为 spawnSync 实现（fs 停滞时单次 git 调用至多 ~10s 事件循环阻塞，gitTimeoutMs 上限），
    API 进程共享该实现（GET /api/workspaces/:id 即真实检查）——D6.6 既裁定其同步取舍，此处补记
    阻塞面。
- 返工验证收口与全套实跑数字由本轮实现报告给出（见交付报告），编排者复核后在此收口。

### R2 第 2 轮独立验证收口（编排者，2026-12-07）

- Tester#2（独立实跑，返工后代码）：**passed**。lint/typecheck/build 干净；database 147/147、worker 70/70、api 112/112、web 66/66、workbench 根 7/7、hulane-adapter 11/11、opencode-adapter 40+2 门禁 skip；根 `npm test` 208/208、`check:syntax` 干净；全套浏览器 e2e `--retries=0` **26 文件 / 97 tests：94 passed / 3 skipped（全部双门禁真实轨道）/ 0 failed**。AC1–AC6 逐条 PASS；首轮其一次 e2e 尝试 2 failed 经查证为验证者自身 `/tmp` 符号链接环境设置错误（environment_failure），干净重跑 0 failed。崩溃→409 场景为单元级覆盖（无浏览器 e2e 文件），如实记录。
- Reviewer#2：**approve**。B1/C1/C2 全部闭合；释放落点/守卫/退避/崩溃边界逐点核实（runtime.ts:159/187/223、workspaces.ts:248 等）；独立重算迁移 15 checksum 与 pin 一致；`hulane/`、`opencode/` 零 diff、1..14 逐字节未动属实；并发面（释放×cleanup、释放×再 prepare、O5 共享）无新增危害。
- 非阻塞发现（记录为后续收口项，不阻断本单）：**N-1** 结算释放可改写「尝试中途被并发 check 降级的 needs_attention 行」的状态/dirty（窗口极窄、下次 bind 前强制重查自愈、审计保留）——下次规格/实现触点补一句裁决或一行守卫；**N-2** 合并规格未写 session 释放语义（实现无 SHALL 冲突）——最小修订句「session 为当前/最近一次活动绑定，尝试结算即释放；终态审计事实在作业行与 bound→released 事件对」随下次规格触点落地；engine 既有场景「协作类步骤保持 recorded 结算」与修改后 SHALL 的措辞张力源自 Gate A 已批 delta 本身，一并校准；**O-1** no-op 释放的作业事件措辞、**O-2** 释放失败仅 stderr 无事件痕迹（建议后续补一条 emitJobEvent）、**O-3** waiting_approval 不释放与间隙 cleanup 拒绝无专属用例。
- 结论：Tester#2 passed × Reviewer#2 approve → 编排者分块提交、授权 push、建 PR（Refs #108），进入 verify/合并流程。
