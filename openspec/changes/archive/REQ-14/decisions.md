# REQ-14 决策史(裁定日志)

按裁定时间排序;每条含依据与代码证据。Gate A 批准:Issue #99 评论 7399184151(含 delta 全文
1 ADDED/3S + 2 MODIFIED/7S 与八项 scope_question 裁定)。对应实现分支:`feat/workflow-delegate`
(基于 main `9f29ef2`,workbench 依赖已 npm ci)。

## D1 归档目录落位 REQ-14(工单号 REQ-9 与归档号解耦,既有先例)

- 情况:本切片工单号为 REQ-9(worktree 目录名 `.hulane/worktrees/REQ-9`),但
  `openspec/changes/archive/REQ-9/` 在 main `9f29ef2` 上已被 hulane 执行纪律守卫的决策史占用
  (`test/specs.test.mjs` archivedIds 与 expectedGroups 均已钉住其内容),目录名全局唯一;规划给定
  的 REQ-8(被 WB-15 占用)与 REQ-13(被 BUG-8 占用)同样不可用。
- 裁定:按规划指示落位 `REQ-14`(archive max+1),工单号与归档号解耦——与 REQ-12(WB-012 CP3a,
  工单 REQ-5)、REQ-13(BUG-8)的既有先例一致;proposal 标题保留 WB-012 CP3b 以对应工单。

## D2 Gate A 评论原文不可达,delta 按 dispatch 转述结构重建(如实声明)

- 情况:本切片无 gh/MCP 权限,Issue #99 评论 7399184151 原文不可达;dispatch 只转述 delta 结构
  (1 ADDED Requirement「委托步骤经 opencode.run 真实执行并回填结算」3 场景 + 2 MODIFIED
  「步骤推进留序审计」3 场景/「推进经作业队列驱动」4 场景)、各 SHALL 扩写要点与八项裁定存在性。
- 裁定:delta 与主规格以 dispatch 给出的需求名/场景数/扩写要点为骨架、以实读代码校准措辞(对称
  REQ-12 D2 的做法);「其余 Requirement 与场景一字不动」严格执行。若 Gate A 包原文与本文有出入,
  以 Gate A 包为准,由编排者修订。
- R1 更正:本条前提「原文不可达」有误——不可达的只是写通道,只读 gh api 可达,Gate A 评论原文
  已逐字取得并据以修复 Reviewer 阻断项 B1(见 D11 的「D2 前提修正」);「以 Gate A 包为准」的
  预留即由此启用。

## D3 DELEGATE_KINDS 与模板 kind 实读一致,共用 schema 常量

- 证据:实读 `workflow-schema.ts` STEP_KINDS 与 `hulane-template.ts`——intake/design/review 三类
  kind 与 dispatch 给定名单一致;worktree/pr_evidence 是「真动作在 hulane 控制面」的协作类,不在
  委托名单。
- 裁定:schema 侧新增导出常量 `DELEGATE_STEP_KINDS = ['intake','design','review']`,worker 侧以
  `DELEGATE_KINDS` 引用同一常量(单一定义点,publish 校验与 walk 判定永不漂移)。

## D4 runtime 挂钩排除 workflow.advance 自身(发现真实环,按 dispatch 替代缝裁定)

- 情况:dispatch 原文条件是「job.workflow_run_id !== null 则调 enqueueWorkflowAdvance」。实读发现
  `enqueueWorkflowAdvance` 给每条 `workflow.advance` 作业行本身也写 workflow_run_id(供审批收割器
  定位挂起推进)——若不排除 advance 自身,每次推进完成(含终结运行的「无事可做」成功重放)都会再
  入队下一次推进,形成无终点的空转作业链。
- 裁定:按 dispatch 预留的偏离通道处理——挂钩增加 `job.kind === 'workflow.advance'` 排除;链入只
  由「改变运行事实的作业」触发(委托作业终态、门禁放行 API 自行的入队)。测试钉住:终态触发/退避
  不触发/非工作流作业不触发/advance 完成不再链。另:workOne 的 handler 抛错路径(catch 分支)落为
  最终 failed 时同样触发挂钩——与 complete()/最终 fail() 同属「终态触发」,否则一个未捕获崩溃的委
  托作业会让步骤永远 running;dispatch 所列两处之外的这一处是其语义的自然补全,非行为扩张。

## D5 委托步骤 stuck-running 且无作业、无合法指令时 failStep(可自愈性收口)

- 情况:结算扫描要求「作业缺失 → 同键补入队」,但补入队前提是载荷带合法 instruction。该组合
  (running + 无作业 + 无合法指令)经本处理器不可达(带合法指令才会 startStep;缺指令走同步
  recorded 结算不停留 running),仅可能来自外部改库或历史脏数据;若放任则该步骤永远无法结算。
- 裁定:此不可达分支 failStep 留人可读原因(「委托步骤没有对应的委托作业,且载荷缺少可委托的指
  令」)并终结运行,不虚构等待;dispatch 的「缺失时不委托不 skip 不 fail」指的是 walk 入口的
  pending 步骤,语义不冲突。

## D6 e2e WORKBENCH_OPENCODE_BIN 以 shim 指向 fake-opencode.mjs(env 语义不变)

- 证据:实读 `managed-server.ts`——`WORKBENCH_OPENCODE_BIN` 是 execFile 的 argv[0],不能直接指向
  .mjs;`real-execution-events.spec.ts` 的既有手法是写一个 `#!/bin/sh exec node fake-opencode.mjs`
  shim 并以 WORKBENCH_OPENCODE_BIN 指向 shim。
- 裁定:沿既有 shim 手法(dispatch「指向 fake-opencode.mjs」按实效落为「shim 指向 fake」),密
  码零落库扫描沿用 real-execution-events 的 receipt + 数据库文件字节扫描。

## D7 八项 scope_question 裁定原文不可达,按 dispatch 行为约束落地(待编排者补录)

- 情况:同 D2,八项裁定的逐条原文不可达。从 dispatch 可辨的行为约束有:委托状态经既有 /runs 任务
  树与作业列表呈现(API/Web 零改动)、`hulane/` 整目录零修改、e2e Worker env 注入
  WORKBENCH_OPENCODE_BIN、真 CLI 轨门控不变、instruction 1–20000 校验边界、委托作业超时缺省
  120000、幂等键 `wf-delegate-<runId>-<stepKey>`、step_delegated 不含指令原文与凭据。
- 裁定:实现严格按上述约束落地,不虚构裁定编号与措辞;请编排者据 Gate A 包原文补录八项裁定的
  逐条对照,如与本实现有出入以 Gate A 包为准修订。
- R1 关闭:八项裁定原文已逐字补录于 D10,与本实现无出入,本条预留关闭。

## D8 委托作业结算链的时序与幂等依据

- 证据:`jobs.enqueue` 幂等键重放(同键返回既有作业);`completeStep/failStep` 状态守卫 CAS;
  `enqueueWorkflowAdvance` 每次随机幂等键(推进本身允许重复入队,由结算扫描的 running 过滤保证
  重放不重复变换)。
- 裁定:结算 MUST 幂等的实现依据是「结算扫描只看 running 状态的委托步骤」——已回填的步骤不再
  running,重放推进天然跳过;并发推进由 per-project 互斥(claim 时跳过)与状态守卫兜底。

## D9 验证记录(实现切片自测)

- database 126/126(新增 instruction 校验 4 反例 + 1 正例冻结);worker 43/43(既有 29 + 新增
  workflow-delegate.spec.ts 14:入队契约/审计/重放/recorded 回退/worktree-pr_evidence 不入队/
  注入优先/结算扫描六状态+自愈/挂钩四象限/队列全链闭环/门禁组合/预算耗尽透传)。
- workbench lint/typecheck/build、根 npm test(含 specs pin)、check:syntax、real-workflow 等 e2e:
  见实现汇报;未跑项如实标注 unverified。

## D10 编排者补录:Gate A 八项 scope_question 原文(D7 预留关闭)

- 来源:Gate A 审批包原文(Issue #99 评论 7399184151,R1 返工期经只读 gh api 逐字取得,
  `gh api repos/hutong236/hulane-opencode/issues/comments/7399184151 --jq .body`)。裁定段
  原文逐字:「八项 scope_question 全取规划师默认:q1 kind 名单如上;q2 instruction 显式开关;
  q3 不做模板插值(留后续);q4 重试归作业预算 run 失败即停;q5 不加周期扫描(崩溃窗口 settle-scan
  自愈如实记录);q6 不加 run 级并发限制(项目互斥已覆盖);q7 **归档目录=REQ-14**(REQ-8 已被
  WB-15 决策史占用;工单号 REQ-9 与归档号解耦——既有先例);q8 不加作业标签展示(/runs 任务树
  已可定位)」。
- 逐条对照(原文 → 实现结论):
  - q1「kind 名单如上」→ 指包内「委托 kind 名单(实读模板):intake/design/review(只读 Agent 能
    产出的分析文本);worktree/pr_evidence 排除(CP4 hulane MCP/hulane 核验);options.delegates
    注入缝隙保留」——与 D3 的 DELEGATE_STEP_KINDS 一致。
  - q2「instruction 显式开关」→ payload.instruction 存在且合法(1–20000)才委托,缺失保持
    recorded——与实现一致。
  - q3「不做模板插值(留后续)」→ 模板指令为静态原文,无插值机制——与实现一致,留后续。
  - q4「重试归作业预算 run 失败即停」→ 委托作业重试走队列尝试预算(3 次+退避),预算耗尽
    settle-scan failStep 终结 run——与 D8/实现一致。
  - q5「不加周期扫描(崩溃窗口 settle-scan 自愈如实记录)」→ 无周期扫描器;崩溃窗口由下一次
    推进的结算扫描按同键自愈——与实现一致。
  - q6「不加 run 级并发限制(项目互斥已覆盖)」→ 未加 run 级限制,队列 per-project 互斥兜底——
    与实现一致。
  - q7「归档目录=REQ-14」→ 与 D1 一致(工单号 REQ-9 与归档号解耦)。
  - q8「不加作业标签展示」→ API/Web 零改动,委托状态经既有 /runs 任务树与作业列表呈现——与
    实现一致。

## D11 R1 返工:Reviewer 阻断项 B1 修复(生产行为零改动;规格合同与记录,外加允许的测试小补)

- B1 事实(Round 1 评审):合并规格相对 Gate A 原文丢失两条规范子句——①「Worker SHALL 在携带
  workflow_run_id 的作业终结为 succeeded/failed 后入队该运行的下一次推进」(第 1 轮只剩括注
  「其作业经 workflow_run_id 由 Worker 链入」);②「结算 MUST 幂等,重放不得重复变换」(第 1 轮
  只有委托键重放 MUST,结算扫描重放幂等无规范子句)。场景重排偏离:Gate A ADDED 的 3 场景
  (①带指令的委托步骤入队真实作业 ②委托作业成功回填并续走 ③委托作业终结失败停住运行)被并为
  合并版单一场景「委托作业结算回填步骤」;MODIFIED「推进经作业队列驱动」第 4 场景原文「无指令的
  协作步骤保持记录式结算」被换成「委托在途以注记等待」。
- D2 前提修正:第 1 轮所记「无 gh/MCP 权限故 Gate A 评论原文不可达」不成立——只读 gh api 可达
  (Reviewer 证实 `gh api repos/hutong236/hulane-opencode/issues/comments/7399184151` 返回
  Gate A 包全文),不可达的只是写通道。D2「以 Gate A 包为准,由编排者修订」的预留通道据此启用。
- 修复内容(编排者裁定,按 D2 通道以原文为准补回):
  1. ADDED 正文补回两条子句:链入 SHALL 按 D4 排除语义书写——「除 workflow.advance 自身外」
     (enqueueWorkflowAdvance 给 advance 作业行本身也写 workflow_run_id,不排除即无终点空转链),
     其终态结算 SHALL(成功回填/失败停住/不再重试)与「结算 MUST 幂等,重放不得重复变换」一并
     落回正文;
  2. ADDED 场景恢复原文 3 场景划分,场景 2 按 Reviewer 观察精确化(混合态:本轮已结算步骤的后继
     由链入推进按 DAG 续走,不强求与结算同轮);
  3. MODIFIED「推进经作业队列驱动」恢复原文第 4 场景;等待注记以原文 SHALL 形态留正文(「对运行
     中或退避中的委托作业,推进 SHALL 以等待注记成功结束而不触碰步骤」),在途注记不再单列场景
     (Reviewer 观察其已由正文覆盖);MODIFIED「步骤推进留序审计」逐字对照无缺(原文尾句「委托入队
     事件 SHALL 携带步骤键、kind、委托作业 id 与指令长度,MUST NOT 携带指令原文或任何凭据」在
     合并版以「只含…绝不含…」括注等价保留);
  4. delta.md 与主规格逐字同步(程序化比对:三块需求全等,ADDED 1548 字符/留序审计 641/推进条
     1147)。
  生产行为零改动:委托行为第 1 轮已实现且测试钉住,本轮不动任何生产源码(hulane/ 零修改;workbench
  生产源零 diff);改动仅规格合同、决策记录,以及 dispatch 允许的可选测试小补(D5 直接用例,见下)。
- Reviewer 非阻塞观察入档(风险栏):
  - 外部取消路径盲区:API cancel、claim 期取消、租约回收(needs_attention)不经 workOne 的终态
    挂钩,委托步骤不会被链入下一次推进,需等任一后续推进的结算扫描补结算——Gate A 批准包未覆盖
    此路径,记为风险,后续工单评估补偿扫描。
  - D5 分支(running+无作业+无合法指令→failStep)缺直接测试:R1 补直接用例(workflow-delegate
    .spec.ts 以 SQL 构造外部改库状态驱动结算扫描,断言步骤 failed 留人可读原因、run 终结 failed、
    不补入队),worker 测试 43→44。
  - 老库模板 v1→v2 自然升版缺专测(现靠发布校验与入队契约间接覆盖):记为后续,不阻塞本单。
  - review 步骤 instruction 文案「请只读检查当前工作树的改动…」与 CP4 前现实不符(opencode.run
    会话起于 repoRoot,无 worktree 工作树概念):本轮按「代码零改动」取如实注明选项——CP4 前该
    指令以仓库根为工作区执行,只读 Agent 审的是仓库根当前状态与最近变更;CP4 落地后再把文案对齐
    为「审阅仓库根当前状态与最近变更」一类与只读 Agent 现实匹配的表述。

## R2 编排者复核与验证收口(2026-12-04)

- **第 2 轮双绿**:Tester#2 passed(全量 e2e 88 passed/0 failed/2 gated skipped;B1 五项在位核验;D5 测试非恒真有判别力;根 208/208+typecheck+lint)+Reviewer#2 approved(以 gh api 取回的 Gate A 包原文为基准逐字对照:两条 SHALL/MUST 逐词在位、场景 3/3/4 对齐、delta==main 程序化逐字节全等 1549/642/1148、D10 八项原文与实现逐条对照、生产源码返工零 diff、红线零 diff 复核)。
- **留档不追溯两条(Reviewer#2 非阻塞)**:①留序审计 MODIFIED 场景 3 名「委托入队留痕」为实现校准形(Gate A 原文名「委托步骤留作业锚点」),语义等价、3/3 场景数保持、WHEN/THEN 为实现校准形(补自愈括注/engine 来源/凭据排除落正文括注),第 1 轮已在位未列阻断;②Gate A ADDED 尾句(委托重试归作业自身尝试预算)未在合并 ADDED 正文重述,规范力由 workbench-job-queue-runtime 规格「失败按预算退避重试」SHALL+本规格「推进对该结算不再重试」+D10 q4 对照+预算耗尽用例共同覆盖,无缺口。D11 点 3「逐字对照无缺」表述以本条补足(场景名差异如实记录)。
- **外部取消路径盲区**(D11 风险栏):API cancel/claim 期取消/租约回收不经 workOne 终态挂钩,委托运行停在 running 直到其他机制入队推进——Reviewer#2 核实 runtime.ts 挂钩仅在成功/预算耗尽失败/handler 抛错落终态三处调用;留待后续工单评估补偿扫描。
