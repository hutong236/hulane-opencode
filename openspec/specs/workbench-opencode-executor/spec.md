# workbench-opencode-executor Specification

## Purpose

承载工作台 WB-012 CP3a(队列作业类型 `opencode.run`)的行为基线:真实执行作业由独立 Worker 进程
领取,经 opencode-adapter 为每次尝试启动受管 OpenCode 服务并驱动一个真实只读会话;会话与作业相互
留痕(`jobs.opencode_session_id`、`opencode_sessions`),服务密码只活在 Worker 进程内存。措辞按实读
的 `workbench/apps/worker/src/opencode-run.ts`、`workbench/packages/database/src/jobs.ts`(markSession)
与 `workbench/apps/worker/src/index.ts` 校准。

## Requirements

### Requirement: 真实执行作业由独立 Worker 驱动真实 OpenCode 会话

系统 SHALL 让 `opencode.run` 作业由独立 Worker 进程经既有租约队列领取执行:每次尝试在项目注册的
repo_root 启动受管 OpenCode 服务(二进制来自 Worker 自身环境,绝不来自作业),核验已验证只读 Agent
后创建会话并切换到该 Agent(读回核验,未证明只读的会话一个提示词都不发送),将 payload 的
instruction(1–20000 字符;title 至多 500;timeoutMs 缺省 120000、界 1000–1800000)作为提示词发送,并
轮询至 idle 之后的 assistant 回答;作业 result 记录 sessionId、回答文本与时长,会话由带租约守卫的
markSession 写入 `jobs.opencode_session_id` 并记入 `opencode_sessions`;尝试结束(无论成败)须中止会话
并停止该次启动的服务。当作业或其运行绑定到已批准工作区时(WB-017,payload 可选工作区绑定字段),系统
SHALL 在该工作区映射行的 worktree 路径启动受管服务并在启动前重验 canonical realpath 与分支匹配;解析
结果为项目仓库根目录或与映射行不符时 MUST 拒绝启动(符号链接逃逸/解析为仓库根/分支不匹配三类各自
人可读拒绝并留执行事件,不发送任何提示词);绑定成立时映射行记录该会话(行转 in_use)并随 result 回带
工作区锚点;无工作区绑定的作业 SHALL 保持项目 repo_root 的既有行为不变。payload 携带具名 agent 时
(REQ-43 授权扩张),系统 SHALL 在每次尝试的任何提示前证明该 agent 有效权限⊆其名册 profile 并读回
会话切换;非只读 profile 作业 MUST 绑定已核验工作区,无绑定拒绝派发;证明失败不发送任何提示词。

#### Scenario: 作业执行成功落会话与结果

- WHEN Worker 领取合法 opencode.run 作业并驱动会话完成
- THEN 作业 succeeded,result 含 sessionId 与回答文本,opencode_sessions 有该会话行,jobs.opencode_session_id 已填,该次启动的服务已停止

#### Scenario: 只读不证明则不给提示词

- WHEN 受管服务或其会话未能证明运行已验证的只读 Agent
- THEN 作业以人可读原因失败,不创建会话或不发送任何提示词,该次服务不留后台进程

#### Scenario: 绑定工作区的作业从批准 Worktree 启动

- WHEN 携带工作区绑定的 opencode.run 作业被领取且检查通过
- THEN 受管服务以 worktree 路径启动,会话目录等于该路径,映射行记录 session,原 repo_root 无任何写入

#### Scenario: 无工作区绑定的作业行为不变

- WHEN 作业与其运行均未绑定工作区
- THEN 行为与修订前完全一致(repo_root 启动、只读核验、用毕即停)

#### Scenario: 具名非只读证明失败不给提示词

- WHEN 作业具名 agent 的有效权限超出其名册 profile
- THEN 该尝试以人可读原因失败,无提示词发送,无成功结算

### Requirement: 执行服务由 Worker 自持且密码不留痕

系统 SHALL 由 Worker 为每次尝试自持受管服务(每作业启动、结束即停),服务密码只存在于 Worker 进程
内存:不得写入作业 result/error/payload、数据库任何表或任何对外响应;失败 error 只是人可读原因,
不携带服务输出原文或密码。

#### Scenario: 服务密码零落库零出站

- WHEN 服务进程把自建密码打印到其标准输出(真实 CLI 自建密码时的行为)且作业正常完成
- THEN 数据库(jobs、job_attempts、opencode_servers、opencode_sessions)与全部 API 响应中检索不到该密码串

#### Scenario: 失败原因人可读且不含服务输出原文

- WHEN 一次尝试在启动或会话阶段失败
- THEN error 为带 opencode.run 前缀的人可读原因,不含服务密码与服务输出原文

### Requirement: 重试重新核验外部事实

系统 SHALL 在每次尝试开始时重新核验全部外部事实(payload、项目存在、他方持有的运行中服务),不
假设上次尝试的结论:同一项目已有另一存活进程持有的运行中服务时,尝试以人可读原因失败且不改动
对方记录(按既有尝试预算退避重试,每次尝试重新核验,预算耗尽终结 failed);作业租约失守后,新尝试
重新走完整核验并开启自己的新服务与新会话,
markSession 仅租约所有者可写。

#### Scenario: 失租回收后新尝试自开新会话

- WHEN 一次尝试的租约失守并被回收,作业被再次领取
- THEN 新尝试重新核验项目与服务冲突,启动自己的服务并开启自己的会话,markSession 以新租约所有者改写 jobs.opencode_session_id,审计含 lease_expired 与新尝试的结果行
