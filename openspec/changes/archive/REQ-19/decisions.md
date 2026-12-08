# REQ-19 决策史（裁定日志）

按裁定时间排序；每条含依据与代码证据。Gate A 批准：GitHub Issue #119 评论 7511425512
（node_id IC_kwDOVpcFtc8AAAABv7dB6A；需求 + Planner 摘要 + 裁决 D1–D4 + spec delta 全文 +
测试计划 + AC1–AC9，全文经 `gh issue view 119 --repo hutong236/hulane-opencode --json comments`
逐字取回并以包原文为准）。实现分支：`feat/code-evidence`（基于 origin/main `fcb635d0`，
workbench 依赖已 npm ci）。工作单号为 REQ-19。

## D1 能力命名 `workbench-code-evidence`（Gate A 裁决，逐字采纳）

- 裁决：新能力名 `workbench-code-evidence`——16 个既有 spec 均无此行为 owner。
- 实现：主规格 `openspec/specs/workbench-code-evidence/spec.md`（ADDED 5R/9S 逐字落盘）；
  归档 delta 见本目录 `delta.md`；`test/specs.test.mjs` capabilities 计数 16→17 并钉
  `requirementCounts["workbench-code-evidence"] = 5`。不改 workbench-workspace-manager
  （其 Requirements 全保持，证据读路径新规则落新能力并显式引用其不变量）。

## D2 证据读为纯只读观察，不复用 WB-017 诚实检查（Gate A 裁决，逐字采纳）

- 裁决：证据视图为纯只读观察——不调 markCheck、不写工作区审计，避免页面轮询刷审计事件/降级
  工作区行；权威检查仍走既有 `/api/workspaces/:id`（其"查询即真实检查"语义不变）。两者口径分工
  写进规格。
- 实现：`workbench/apps/api/src/evidence.ts` 的全部 Git 调用走 `repository-status.ts` 的
  `runGit`（--no-optional-locks、core.fsmonitor=false、core.hooksPath=/dev/null、execFile 非
  shell、剥 GIT_* env、5s 超时），只含读命令（rev-parse / symbolic-ref / status --porcelain /
  merge-base --is-ancestor / diff --shortstat / --numstat / log / remote get-url）；PR 维度只经
  `HulaneMcpClient.call('hulane_status', { refresh_from_github: true })`（annotations
  readOnlyHint=true 的工具，hulane/mcp/tools.mjs:68-73）。api 测试实断：聚合请求前后仓库
  refs/status 逐字节一致、workspace 审计事件序列零新增（evidence.spec 三仓库案）。

## D3 面板挂需求详情之下，不新增路由（Gate A 裁决，逐字采纳）

- 裁决：EvidencePanel 挂需求详情之下（贴合"在一个需求页面核对"），不新增 /evidence 路由；
  若未来升独立路由再触发页面设计循环。
- 实现：`Requirements.tsx` 需求详情 Modal 内、Descriptions 之下折叠挂 `EvidencePanel`
  （antd Collapse，默认收起，展开才拉取）；`routes.ts` 与 App.tsx 导航零改动；operator 面按
  裁决回显完整 worktree 路径（证据行 `evidence.worktree_path` 原样呈现，与 WB-017 的
  projects/workspace 先例同口径）。

## D4 无 upstream 如实显示"未推送"，不猜测 remote 状态（Gate A 裁决，逐字采纳）

- 裁决：无 upstream 追踪分支的仓库如实显示"未推送"，不猜测 remote 状态。
- 实现：upstream 判定读**当前分支自身**的 tracking（`HEAD@{upstream}` 两步：符号名 + tip SHA），
  不是 `refs/remotes/origin/HEAD`（那是 origin 默认分支，会把共享默认值误当本分支推送状态）；
  upstream 缺失 → tip=null → 交付状态停 `committed`（已提交未推送），永不上报 pushed；面板文案
  「无 upstream（如实视为未推送）」。api 测试断言五态案中 no-upstream 行
  `upstream_tip_sha === null` 且状态 committed；pushed 行 tip === 实际 HEAD。

## D5 归档目录落位 REQ-19：工单号恰同为 19 属巧合，非耦合

- 情况：本切片工单号为 REQ-19；实查 `openspec/changes/archive/` 最大编号为 REQ-18（REQ-2、
  REQ-10 历史缺号不影响 max 判定），归档落位 archive max+1 = REQ-19。工单号与归档号本次数值
  相同属巧合——映射规则与 REQ-12（工单 REQ-5）、REQ-14（工单 REQ-9）、REQ-15（工单 REQ-11）、
  REQ-16（工单 REQ-13）、REQ-17（工单 REQ-16）、REQ-18（工单 REQ-17）一致：取实查 max+1，
  与工单号解耦；若后续工单再撞号，仍按此规则让位既有目录。
- 实现：本目录（proposal/delta/decisions 三件）+ `test/specs.test.mjs` archivedIds 增
  `"REQ-19"`、expectedGroups 增 `"REQ-19": ["ADDED"]`（本单 delta 只有一个 ADDED 组）。

## D6 交付状态在包内五态之外补充 unprepared/unavailable 两个诚实降级值（实现期裁定，未扩包意涵）

- 依据：Gate A 包正文要求「无映射行的准备中工作区 SHALL 显示未准备状态，不虚构证据」；另在读路径
  上发现一处包未言明的诚实性问题——已准备好但 worktree 事后消失/不可读时，五态中任何一态都是
  编造（脏不可证、已提交不可证）。
- 裁定：API 契约在五态（uncommitted/committed/pushed/pr_opened/pr_merged）之外增加
  `unprepared`（无活动映射行 / preparing 未命名，delta 正文直接要求）与 `unavailable`
  （Git 读失败，与 PR 维度的 unavailable 降级同构）；两者均附带 evidence_error 原因字，面板以
  独立 Tag 呈现，不与五态互混。五态本身按包正文的互斥区分语义不变（api/web 测试逐值钉住）。

## D7 PR 维度实现口径（实现期裁定，包语义不变）

- 通道：每项目一个懒启动 `HulaneMcpClient`（与 HulaneSyncService 同一 command seam，app.ts 的
  `options.evidence.command ?? options.hulane.command`），调用仅
  `hulane_status(id, refresh_from_github=true)`；有界超时由 adapter 自带
  （startTimeoutMs/callTimeoutMs 可注入，api 测试以 FAKE_HULANE_HANG_TOOL + 1200ms 实测）。
- 降级：启动失败/调用超时/工具 isError/结构缺失 → `pr.channel = 'unknown'` + 原因（HTTP 200，
  本地 Git 事实照常）；工单应答但无 pr_number → `channel = 'none'`（"无 PR"）；有 pr_number →
  `'linked'`。unknown 永不折叠为 none（api 测试断言两通道值可区分）。
- pr_opened/pr_merged 映射：merged =（merged_sha 非空 或 工单 status='done'）；linked 且 merged
  → `pr_merged`，linked 且未 merged → `pr_opened`，PR 事实优先于本地 dirty/pushed 判定
  （工单已进 PR 流程时，本地脏标记是新一轮工作，照常在 evidence.dirty 呈现）。
- ci_failed：仅当本次读到的 `pr_checks === 'failed'` 时置 true；读取失败/无工单绝不标注
  （state-machine.mjs :553-554 语义，api 测试三向钉住）。

## D8 无工作区映射的执行工作项 PR 维度按"未知"呈现（实现期裁定）

- 依据：包正文「未知 MUST NOT 被报告为'无 PR'」。执行工作项没有活动工作区映射时，连工单身份都
  不可寻址，其 PR 存在与否客观未知。
- 裁定：此类行 `pr.channel = 'unknown'`、reason=`该执行工作项没有活动的工作区映射，读不到工单的
  PR 事实`，交付状态 `unprepared`，evidence=null——不虚构 diff，不虚构"无 PR"
  （api 测试未准备案逐值断言）。

## D9 有界测试约定（承 REQ-16/WB-018 D8、REQ-17 D8、REQ-18 D8，本轮硬要求）

- 实现：测试一律一次性目录/端口——api 夹具 mkdtemp 于 realpath(tmpdir())（fixture-prefix 先例），
  e2e 夹具 mkdtemp + freePort + 双进程（API + Worker，参照 real-workspace.spec.ts）；
  fake-hulane 新增 `FAKE_HULANE_STATUS_FIELDS` 只读 overlay 仅作用于
  `refresh_from_github=true` 的 status 应答（workspace-manager 的就绪检查不带 refresh，
  不受影响——向后兼容，既有 fake 用法零改动）；e2e 真实 MCP/CLI 轨道保持双门禁 skip
  （WORKBENCH_REAL_MODEL_TEST=1 && WORKBENCH_REAL_HULANE_MCP=1 + 实仓/实单变量）。

## R 编排者复核与验证收口(2026-12-08)

### R1 第 1 轮双验证收口

- Tester#1(独立实跑)**passed**:lint/typecheck/build 干净;database 176/176、worker 95/95、api **147/147**(+9)、web **81/81**(+3)、hulane-adapter 11/11、opencode-adapter 40+2 skip、workbench 根 7/7、根 npm test 208/208、check:syntax 干净、specs pin 8/8;**全套浏览器 e2e `--retries=0` 28 文件:98 passed / 4 双门禁 skip / 0 failed**;9 条验收逐条 PASS。记账口径小出入:Coder 自报"受影响 e2e 7 passed+2 skip"与实测(real-evidence 实为 2 passed+1 skip,全套 4 skip)不完全对账,属记账松散非功能缺陷。
- Reviewer#1 **approve、零 blocker**:只读红线逐调用核验(9 类只读 git 命令全走 runGit,无 mutative 命中、无 shell/env 口子);聚合路径零 markCheck/零审计写入;凭据 redact 实测不泄;五态判定无虚构路径(pushed 需 upstream tip 实际相等;ci_failed 只读工单字段);delta→主规格逐字节一致;specs pin 正确;evil-merge/越界排除。
- **非阻塞发现,记录为后续收口项(不阻断本单)**:
  - **C1** e2e `real-evidence.spec.ts:217-218` 只读指纹断言为恒真式(两侧均在读之后求值,未捕获读前值)——只读红线由 api 套件真实前后对比钉住(evidence.spec.ts:184-196),产品风险为零;后续触点补 before 捕获。
  - **C2** PR 降级措辞与 spec SHALL 的口径差(spec 字面 `unavailable` vs 实现 `pr.channel='unknown'`,delivery_status 的 unavailable 为同构降级)——D6/D7 已声明;下次 delta 触点校正措辞。
  - **O1** 50/200/500 截断为静默截断,响应无"已截断"标记,边界无用例;**O2** EvidencePanel 未渲染 worktree_path(仅 API 载荷携带),D3"原样呈现"在 UI 层未兑现;**O3** getWorkItemEvidence 导出未用未测;**O4** readPrFacts/collect 的 catch 会把实现 bug 吞成业务降级(REQ-15 O1 同类,当前分支内代码 total,风险低);**O5** 缓存键不含 branch(极窄场景);**O6** removed/preparing-已命名 行为正确但无专项用例,并发聚合重复计算 benign;**O7** runs LIMIT 5 未披露。
  - Tester 附 1 项 human-confirmation 建议:浏览器内 EvidencePanel 的 Select 切换与展开明细点击交互建议人工点验一次(单测+client 级已覆盖,requirements.spec e2e 打开详情 Modal 时面板已隐式挂载全过)。
- 结论:Tester#1 passed × Reviewer#1 approve → 编排者分块提交、授权推送、建 PR(Refs #119),进入 verify/合并流程。
