# REQ-16 Delta：WB-017 多项目 Git Worktree 与 OpenCode Session 工作区隔离（spec delta 快照）

<!-- 本文件是 REQ-13 Gate A 审批包（GitHub Issue #108 评论 7471400090）携带的 delta 全文原样落盘
     （决策史归档）。工单号为 REQ-13，归档目录落位 REQ-16（archive max+1：既有 REQ-13 已被 GUI
     验收修复批占用，最大编号 REQ-15），工单号与归档目录号解耦为既有先例，见 decisions.md D1。
     主规格已随实现合并：
     - openspec/specs/workbench-workspace-manager/spec.md（新，ADDED 4 需求 6 场景逐字一致）；
     - openspec/specs/workbench-opencode-executor/spec.md（MODIFIED 1 需求，既有 SHALL 全文保留并追加
       工作区绑定句，新增 2 场景，既有 2 场景保留）；
     - openspec/specs/workbench-workflow-engine/spec.md（MODIFIED 1 需求「推进经作业队列驱动」，既有
       SHALL 保留并按 delta 修改执行目录句，新增 2 场景，既有 4 场景保留）。 -->

## ADDED Requirements

### Requirement: 执行工作项工作区映射可审计且经 Hulane 受控能力创建

系统 SHALL 为执行工作项维护工作区映射行(project/task→repo_root/worktree/branch/base_sha/session),
命名字段 SHALL 原样记录 Hulane Worktree 能力的返回(分支 hulane/<id>、路径 <控制目录>/worktrees/<id>),
工作台 MUST NOT 自造命名或直写 Hulane 状态存储;创建 MUST 仅经 hulane_worktree_create 完成,每次
prepare/check/remove SHALL 留审计事件;同一执行工作项至多一个活动工作区。

#### Scenario: 一需求三项目各得独立工作区

- WHEN 同一全局需求在三个项目的工作项各完成一次工作区准备
- THEN 三行映射(项目各一、路径与分支互不相同、base_sha 一致),各项目原 checkout 分支与状态不变

#### Scenario: 创建冲突被拒绝且留痕

- WHEN 目标 worktree 路径已存在或 Hulane 侧工单不满足创建前置
- THEN 准备失败并留下人可读原因与审计事件,不产生半初始化映射行

### Requirement: 工作区检查 fail-closed

系统 SHALL 在绑定执行前与状态查询时检查工作区:canonical realpath 不得含符号链接逃逸、分支与
worktree toplevel 必须与映射行一致、脏工作区与锁 SHALL 如实标记;任一不满足 MUST 拒绝执行绑定并转
needs_attention,绝不静默自动修复。

#### Scenario: 跨目录符号链接被拒绝

- WHEN worktree_path 的任一组件经符号链接指向仓库外
- THEN 检查失败,工作区标记 needs_attention,执行作业以人可读原因拒绝

#### Scenario: 分支不匹配被拒绝

- WHEN 会话所在工作区分支与映射行 branch 不一致
- THEN 绑定被拒绝并留审计,不发送任何提示词

### Requirement: 清理守门保留有价值的未提交变更

清理 SHALL 在检测到未提交变更或未完成执行时拒绝自动执行并保留现场;移除 MUST 经显式人工确认,且
确认与结果 SHALL 留审计。

#### Scenario: 脏工作区清理被拒绝

- WHEN 对 dirty 的工作区请求自动清理
- THEN 请求被拒绝、行保持 needs_attention 与 dirty 标记,worktree 目录原样保留

### Requirement: 工作区状态 API 不泄露凭据

工作台 SHALL 提供工作区状态查询与受控清理请求接口,按既有错误映射返回 400/404/409,响应 MUST NOT
含服务密码或任何凭据;路径回显口径按 D3 裁决执行(operator 面回显完整路径)。

#### Scenario: 状态查询按错误映射拒绝

- WHEN 以不存在的工作区或工作项查询/请求清理
- THEN 返回 404 且响应不含本机路径以外的额外文件系统信息与任何凭据

## MODIFIED Requirements

### Requirement: 真实执行作业由独立 Worker 驱动真实 OpenCode 会话

(在既有 SHALL 全文基础上追加)当作业或其运行绑定到已批准工作区时,系统 SHALL 在该工作区映射行的
worktree 路径启动受管服务并在启动前重验 canonical realpath 与分支匹配;解析结果为项目仓库根目录
或与映射行不符时 MUST 拒绝启动;无工作区绑定的作业 SHALL 保持项目 repo_root 的既有行为不变。

#### Scenario: 绑定工作区的作业从批准 Worktree 启动

- WHEN 携带工作区绑定的 opencode.run 作业被领取且检查通过
- THEN 受管服务以 worktree 路径启动,会话目录等于该路径,映射行记录 session,原 repo_root 无任何写入

#### Scenario: 无工作区绑定的作业行为不变

- WHEN 作业与其运行均未绑定工作区
- THEN 行为与修订前完全一致(repo_root 启动、只读核验、用毕即停)

### Requirement: 推进经作业队列驱动

(在既有 SHALL 全文基础上修改)code/test 步骤的执行目录 SHALL 为该运行工作项的已批准工作区
worktree(存在且检查通过时),否则保持项目仓库根;argv 直跑、无 shell、超时与中止信号语义不变。
worktree 步骤 SHALL 经注入执行器驱动工作区准备(注入优先级不变),无执行器时保持既有 recorded 结算。

#### Scenario: code/test 在批准工作区内执行

- WHEN 运行的工作项已有 ready 工作区且 code/test 步骤被执行
- THEN 命令以 worktree 路径为 cwd 直跑 argv,工作区外无写入

#### Scenario: 无工作区的既有运行仍在仓库根执行

- WHEN 冻结运行的工作项没有工作区行
- THEN code/test 仍在项目 repo_root 执行,结果与修订前一致
