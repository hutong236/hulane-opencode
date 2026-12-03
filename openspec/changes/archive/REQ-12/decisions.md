# REQ-12 决策史(裁定日志)

按裁定时间排序;每条含依据与代码证据。Gate A 批准:Issue #90 评论 7364072594(含 delta 全文与
六项 scope_question 裁定)。对应实现分支:`feat/opencode-run-executor`(基于 main `a3482c8`)。

## D1 归档目录落位 REQ-12(方案给定 REQ-5 已被占用;实现偏离,待编排者确认)

- 情况:方案原文把决策史归档定在 `openspec/changes/archive/REQ-5/`,并要求 pin「归档清单加
  REQ-5」。但 `archive/REQ-5/` 在 main `a3482c8` 上已存在且内容为 hulane V3.7.0「Gate A 单单
  预授权 + 轻量批量发版」的决策史(hulane-release-workflow 能力,`test/specs.test.mjs` 的
  archivedIds 与 expectedGroups 均已钉住其内容),目录名全局唯一。
- 裁定:不覆盖既有决策史;本变更归档落位下一个空闲号 `REQ-12`,proposal 标题保留
  「WB-012 CP3a」以对应编排者的工单;若编排者裁定另一编号,`git mv` 目录并同步 pin 即可。
- 影响:`test/specs.test.mjs` 的 archivedIds 由 7 项变 8 项(+REQ-12),expectedGroups 加
  `"REQ-12": ["ADDED"]`。

## D2 delta 文本按 Gate A 包摘要重建(原文不可达,如实声明)

- 情况:本切片无 gh/MCP 权限,Issue #90 评论原文不可达;dispatch 仅转述三条需求名(真实执行
  作业由独立 Worker 驱动真实 OpenCode 会话/执行服务由 Worker 自持且密码不留痕/重试重新核验
  外部事实)与「5 场景」总量,以及四项 scope_question 裁定。
- 裁定:delta 与主规格以三条需求名为骨架、以实读代码校准措辞(对称 REQ-4 的做法);场景分配
  2+2+1。若 Gate A 包原文与本文有出入,以 Gate A 包为准,由编排者修订。

## D3 密码零出现断言的实现通道(stdout 而非「回答里回显」)

- 情况:方案建议给 fake-opencode 加「服务回答里回显密码」的 env(如
  `FAKE_OPENCODE_PRINT_PASSWORD`)。实读发现该名已被占用:现有 `FAKE_OPENCODE_PRINT_PASSWORD=1`
  让服务把密码打印到**标准输出**(模拟真实 CLI 自建密码时的行为);且 `RunningOpenCodeServer`
  不向 handler 暴露密码,handler 无法按密码过滤模型回答——若强迫「回答含密码」,密码必然随
  result.answer 落库,与本变更「result 不含密码」的要求自相矛盾。
- 裁定:负向断言走标准输出通道(现有 env 语义不变):服务把密码打印到 stdout(Worker 捕获该
  输出的内存),新增 `FAKE_OPENCODE_RECEIPT_PASSWORD=1` 让 receipt 携带密码原文,测试据此断言
  密码串零出现在 jobs/jobs_attempts/opencode_servers/opencode_sessions 全部行与 API 响应中。
  另加 `FAKE_OPENCODE_AGENT_SWITCH_IGNORED=1`(服务切换 Agent 应答但不生效)覆盖「切换失败零
  提示词」路径——此前 mock 有 `agentSwitchIgnored` 但 fake 未暴露。

## D4 handler 的 retry:false 为契约声明,WorkerRuntime 语义未改

- 证据:实读 `runtime.ts` 的 `workOne`——`fail()` 由仓储按尝试预算决定退避重试,不读 handler
  返回的 `retry` 标志(REQ-4 时已如此)。
- 裁定:q2 的「retry:false」按既有契约以返回值声明(测试断言返回值),不改 runtime/仓储语义;
  强行让 runtime 分支 `retry:false` 属 WB-012 运行时行为变更,超出本切片。负向效果等价成立:
  他方持有场景每次尝试都重新核验并再次以人可读原因失败,预算耗尽后终结 failed。

## D5 handler 不写 opencode_servers 行

- 裁定:作业的受管服务是尝试级瞬态(每作业启动、用完即停),dispatch 流程未含服务记录写入;
  不写 `opencode_servers`,页面 OpenCode 面板不显示作业的服务(q6 零 API/Web 改动一致)。作业侧
  留痕走 `jobs.opencode_session_id` 与 `opencode_sessions`。

## D6 「读回核验 agent===workbench-readonly」的强制点在 adapter

- 证据:`client.ts` 的 `setSessionAgent` 自带读回核验,未切换到目标名即抛
  `OpenCodeError('refused')`——handler 内再写一遍同样的判断是不可达死代码。
- 裁定:handler 依赖 adapter 的读回拒绝,失败落入 catch → `opencode.run: OpenCode 会话执行失败:…`
  的人可读失败;测试(`FAKE_OPENCODE_AGENT_SWITCH_IGNORED=1`)断言零提示词(回答回报 env 在场但
  作业失败)、零会话行、`jobs.opencode_session_id` 仍空。

## D7 e2e 真 CLI 轨的启用条件(q4)

- 裁定:沿 `real-opencode-sessions.spec.ts` 的 cliVersion 探测 skip,并叠加
  `WORKBENCH_REAL_MODEL_TEST=1` 门控——真 CLI 的作业必发真实提示词(公共模型、走网络),本仓
  惯例是「不问不跑」。两条件不满足时该用例 skip,job 全链路由 fake-opencode shim 轨覆盖。

## D8 Gate A 六项 scope_question 中的 q3、q5 原文不可达

- 情况:本切片无 gh/MCP 权限,dispatch 只转述了 q1(每作业启动+用完即停)、q2(他方持有
  retry:false)、q4(真 CLI 可选轨)、q6(API/Web 零改动)四项。
- 裁定:不虚构 q3、q5 内容;实现严格按 dispatch 落地,如 q3/q5 与本实现相关,请编排者据 Gate A
  包原文补录裁定。
- 编排者补录(2026-12-03,据 Issue #90 评论 7364072594 原文):
  - q3「不顺带 workflow delegate(留 CP3b,本单只做独立 kind)」——实现满足:`workflow-advance.ts`
    不在 diff 中,无任何 delegate 接线。
  - q5「instruction 执行超时上限复用步骤超时边界(1000–1800000,默认 120000)」——实现满足:
    opencode-run.ts 的 payload 校验与 `workflow-schema.ts` 步骤超时边界同值同界。

## D9 验证记录

- `npm run lint`(workbench)通过;`npm run typecheck`、`npm run build` 通过。
- database 108/108(新增 markSession 用例);worker 20/20(新增 9 个 opencode-run 用例,含
  队列全链路与迁移数仍为 11 的断言);api、opencode-adapter、hulane-adapter 套件随全量验证
  复跑;root `npm test` 全绿(含 specs pin 9→10 能力、归档 +REQ-12)。
- e2e `real-opencode-jobs.spec.ts`:fake 轨 1 passed;真 CLI 轨按 D7 skip。

## D10 编排者复核与评审后校准(2026-12-03)

- D1/D2 复核:编排者为 Gate A 包原作者,对照 Issue #90 评论 7364072594 原文逐句比对——三条
  Requirement 名与 SHALL 语义全部保留;场景分配按实读代码重排(「他方持有拒绝」由独立场景并入
  Requirement 3 SHALL 正文,行为仍有 deep-equal 测试钉住;「页面关闭后继续完成」落为工单验收
  标准 AC1 与 e2e 双进程真栈轨);无语义回退,裁定接受。D1 的 REQ-12 落位同轮裁定接受。
- 评审后校准(Reviewer 非阻塞建议,编排者落盘):Requirement 3 括注「(重试不再进行)」与可观测
  行为不符(jobs 默认 max_attempts=3、runtime 不读 handler retry 标志、按预算退避重试),改为
  「按既有尝试预算退避重试,每次尝试重新核验,预算耗尽终结 failed」——delta.md 与主规格
  spec.md 同步修改,场景数不变(5),pin 不钉句子文本,无需改测试。D8 补录 q3/q5 裁定引用。
- Tester 第 1 轮全量独立复验:workbench 全套件绿(root 7/7、api 87/87、web 52/52、worker 20/20、
  database 108/108、hulane-adapter 6/6、opencode-adapter 40+2skip),根 npm test 208/208,
  全量 browser e2e --retries=0 84 = 83 passed + 1 skipped + 0 failed(10.9m);Reviewer 第 1 轮
  approved 零阻断。双绿零返工。
