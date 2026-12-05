# REQ-14 提案:WB-012 CP3b —— workflow delegate(委托步骤经 opencode.run 真实执行并回填结算)

## What(改什么)

工作台 WB-012 的 CP3b 切片:把工作流引擎的委托型协作步骤(intake/design/review)从「只落库记录」
升级为「经既有 `opencode.run` 执行作业真实驱动只读 OpenCode 会话,并按作业结算回填步骤」:

1. `workflow-schema.ts`(database 包):委托型 kind 的 `validatePayload` 增加可选 `instruction` 校验
   ——字段可选(不存在即合法),存在时必须为 1–20000 字符非空白文本,否则发布期拒绝;校验只作用于
   新发布定义,已冻结运行不受影响。
2. `workflow-advance.ts`(worker 包):`DELEGATE_KINDS = ['intake','design','review']`;带合法
   instruction 的委托步骤在 advance walk 中以确定性幂等键 `wf-delegate-<runId>-<stepKey>` 入队
   `opencode.run`(指令原文透传、title 缺省 `wf <runId 前8> <stepKey>`、timeoutMs 取步骤超时缺省
   120000),审计追加 `step_delegated`(只含步骤键/kind/委托作业 id/指令长度),本轮推进以成功注记
   结束;walk 之前新增结算扫描(settle-scan):作业 succeeded → completeStep(output 只含 job_id/
   session_id/answer_chars/duration_ms),failed/cancelled/needs_attention → failStep(错误透传截
   2000)且本轮推进不再重试,pending/running → 成功注记「等待委托作业」(绝不 waiting_approval),
   作业缺失 → 同键补入队自愈;无 instruction 的协作步骤(含 worktree/pr_evidence)保持 recorded
   结算,注入 `options.delegates` 优先级最高不变。
3. `runtime.ts`(worker 包):`workOne` 在 `complete()` 与最终 `fail()`(settled.state==='failed')
   之后,`workflow_run_id` 非空的作业触发 `enqueueWorkflowAdvance(runId)` 链入下一次推进;中间失败
   (退避中)不触发;`workflow.advance` 自身的完成不触发(否则每次推进完成都会再入队下一次推进,
   形成无终点的空转链,见 decisions.md D4)。
4. `hulane-template.ts`:intake/design/review 三步补真实可执行的中文只读指令(与只读 Agent 能力匹
   配),模板自然升版 hulane-dev v2。
5. 规格层:workbench-workflow-engine 主规格落 Gate A 包 delta——1 个 ADDED Requirement(3 场景)+
   2 个 MODIFIED Requirement(3+4 场景),其余 Requirement 与场景一字不动。

## Why(为什么)

WB-012 CP3a 已把 `opencode.run` 落为独立 Worker 驱动的真实执行作业(受管服务、只读 Agent 核验、密
码零留痕);本切片把工作流的协作步骤接到这条真实执行通道上,使 intake/design/review 的产出由真实
模型分析支撑,而不再只是「记录自身 payload」的占位结算。委托状态经既有 /runs 任务树与作业列表呈
现,API 与 Web 本单零改动(规划已裁定);`hulane/` 整目录零修改。

Gate A:已批准(Issue #99 评论 7399184151,delta 全文 1 ADDED/3S + 2 MODIFIED/7S 与八项
scope_question 裁定)。实现分支 `feat/workflow-delegate`(基于 main `9f29ef2`)。
