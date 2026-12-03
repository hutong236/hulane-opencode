# REQ-12 Proposal:WB-012 CP3a——队列作业类型 opencode.run 由独立 Worker 驱动真实 OpenCode 会话

## What

给 Workbench 作业队列加第一个真实执行作业类型 `opencode.run`,由独立 Worker 进程(既有
WorkerRuntime + 租约)经 opencode-adapter 执行:

- **新执行器** `workbench/apps/worker/src/opencode-run.ts`:`createOpenCodeRunHandler(database,
  options)` 返回既有 `JobHandler` 契约的实现。流程=payload 校验(instruction 1–20000 字符、
  title ≤500、timeoutMs 缺省 120000 界 1000–1800000,与 workflow-schema 步骤超时边界一致)→
  `projects.find` 取 repo_root → 他方服务冲突检查(他方存活进程持有的 running 服务 → 人可读
  失败且不抢占)→ `startManagedOpenCode(directory=repo_root, bin 来自 WORKBENCH_OPENCODE_BIN)` →
  只读核验(`readOnlyProblems(getAgent(READONLY_AGENT_ID))`)→ `createSession` +
  `setSessionAgent(workbench-readonly)` 读回核验(不证明只读则零提示词)→
  `markSession(jobId, sessionId, workerId)` → `sendPrompt(instruction)` → 轮询 `getMessages` 至
  idle 且 created ≥ sent.created 的 assistant 回答(照 recommendViaAi 模式),受 timeoutMs 与作业
  signal 中断 → result 含 sessionId、回答文本、时长;finally 中 `abort(sessionId)` + 停服务。
  密码纪律:服务密码只在 Worker 进程内存,不进 result/error/payload/数据库。
- **数据库** `workbench/packages/database/src/jobs.ts` 加 `markSession(jobId, sessionId,
  workerId)`:带租约守卫的 `UPDATE jobs SET opencode_session_id=? WHERE id=? AND lease_owner=? AND
  state='running'`,失租抛既有 `JobConflictError`。列在迁移 10 已存在,无新迁移。
- **注册** `workbench/apps/worker/src/index.ts` 在既有 `WORKBENCH_DATA_DIR` 守卫下与
  `workflow.advance` 同位注册 `runtime.handle('opencode.run', ...)`。
- **API 与 Web 零改动**(q6:JobsPanel 不加按钮;入队走既有 `POST /api/jobs`)。
- 规格同步(spec_sync_required=true):新能力规格 `workbench-opencode-executor`,决策史归档,
  dogfood pin 更新。

## Why

- WB-012 CP2 只交付了队列与运行时,队列里唯一的真实消费方是 `workflow.advance` 的模板命令;
  WB-010 的 OpenCode 会话此前只能在页面持有服务的窗口内使用。`opencode.run` 让"给只读 Agent
  派一个真实 OpenCode 任务"成为可离线排队、可审计、可重试的队列作业:页面关闭、API 重启后
  作业照常执行,与队列的存在理由一致。
- 安全面沿用已验证的只读 Agent 与受管服务纪律:每作业自持服务、用完即停、密码不留痕,不新增
  任何写权限。

## 范围裁定(Gate A 六项 scope_question 之四项,见 decisions.md)

- q1:每作业启动受管服务、用完即停,不常驻。
- q2:他方持有的运行中服务 → 尝试失败、人可读原因、retry:false,不抢占。
- q4:真 CLI 可选轨沿 `real-opencode-sessions.spec.ts` 的 cliVersion 探测 skip。
- q6:API 与 Web 零改动,JobsPanel 不加按钮。

(q3、q5 原文不在本切片可得材料内,未虚构;见 decisions.md D8。)
