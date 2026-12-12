# REQ-47 决策史(执行域 8+2 资源单条删除 + 批量清理端点,C2 纯后端)

裁决来源:Gate A 审批包(Issue #175 评论 IC_kwDOVpcFtc8AAAAByASfOw,2026-12-12,经
`gh issue view 175 --repo hutong236/hulane-opencode --json comments` 只读取回,以包原文为准;
业主「全部资源可删、存量垃圾一并清理」2026-12-11 既授权)。包给出端点形状、逐资源守卫矩阵、
六条 scope 裁决与验收标准;规格增量为 8 capability 全 ADDED 且附逐字正文,`specs/<capability>/spec.md`
与 `delta.md` 均逐字照录(提取脚本比对 ALL_VERBATIM_OK)。基线 0e167a1;实现分支
`req-47-execution-cleanup-api`。

## D0 端点形状

单条 `DELETE ?actor=`(204/400/404/409,幂等=重复删 404);批量 `DELETE ?state=terminal&
before=<ISO>&actor=` 返回 `200 {deleted:n}`;**before 必填**,是防全表误删的唯一硬闸
(C5 显式传当前时间做全量);不做 limit 参数。

## D1 jobs

终态=succeeded/failed/cancelled;needs_attention 拒删(Q4,恢复通道的 park 不是垃圾);
批量同事务置空 `scheduler_tasks.execution_job_id`;批量 purge 全局维度无 projectId 过滤
(活跃行永不触碰)。schema CHECK(last_dispatched_at IS NULL OR execution_job_id IS NOT NULL)
强制指针置空时同步置空 last_dispatched_at——派发时刻只在执行作业存在时为真,实现照办。

## D2 workflow_runs

六语句(批准文本枚举五条 SQL:调度指针置空 → 删恢复发现 → 删审批 → 删绑定作业(不限状态)
→ CAS 删 run)单事务顺序固定;steps/事件流 CASCADE;调度行保留、指针 NULL、审计不丢。
非终态含 needs_attention 409,恢复陷阱语义保留。含批量 state=terminal&before(scope_question 1)。

## D3 approvals

requested → 409(reason approval_channel,REQ-7 受控通道不被删除绕过);approved 且 run 非终态
→ 409(reason approval_replay,崩溃重放窗口保护);已决行 204 且 run 事件流追加带 actor 的
`approval_removed` 审计事件(走既有 appendEvent 通道,经既有 redaction)。批量 decision=
rejected,revoked&before(scope_question 2;永不接受 approved/requested)。**批量事件写入方式
(实现裁决)**:逐行写会放大写入,统一为每受影响 run 各写一条汇总 `approval_removed`
(batch:true + count + id/decision 清单),每个受影响 run 的流都留痕。

## D4 execution_events

无单删(设计决策,避免 seq 空洞,Q3);批量 before 清理;整流清除后 seq 从 1 重编号,
SSE 游标 0 重连兼容。实现确认:append 为流内 `COALESCE(MAX(seq),0)+1`(BEGIN IMMEDIATE 内),
整流后自然从 1 重编号,无需调整。

## D5 test-runs

终态 204 + 磁盘 `<dataDirectory>/test-reports/<runId>/` 尽力删(失败仅 warn——行删除权威,
磁盘失败不回滚);running 409;重复 404。仓储不碰磁盘,返回目录列表给路由层。

## D6 scheduler

五活跃态(runnable/blocked/waiting_approval/running/paused)409,活跃任务不可经删除通道消失;
终态删除对调度轮零感知(轮次不读已删行);事件行级联。当作业或运行被其删除通道清除时,
调度行保留且两指针同事务置 NULL,审计历史不丢。

## D7 recovery

open 可单删(业主全量可删决策覆盖;open 删除后 parked run 保持 needs_attention,唯一出口是
既有受控恢复路由);批量拒绝 status=open(400)——批量永不掩盖未处置崩溃发现;
statuses 仅允许 ['resolved','dismissed'] 子集。发现行删除时操作日志随行消失。

## D8 workspaces

仅 removed 行硬删;活动态 409 指向既有受控清理流程(确认清理 → markRemoved → 硬删);
磁盘 worktree 不触碰(对齐 BUG-46「注销不清磁盘」取舍),留下的 worktree 目录孤儿由业主
决策接受。事件行级联。

## D9 jobs.enqueue 归属校验(scope_question 6)

workflowRunId 不存在即拒绝(404)、跨项目即拒绝(400 reason workflow_run_project_mismatch)——
闭合 BUG-46 评审发现的"删不掉也清不到"孤儿作业路径。

## D10 其余 scope 裁决

事件不做单删(Q3,见 D4);needs_attention 作业拒删(Q4,见 D1);before 强制(Q5,见 D0)。
