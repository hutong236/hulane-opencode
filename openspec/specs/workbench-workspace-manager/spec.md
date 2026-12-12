# workbench-workspace-manager Specification

## Purpose

承载工作台 WB-017(REQ-13)的行为基线:执行工作项的工作区映射(`work_item_workspaces` + 审计事件,
迁移 15)与 Workspace Manager——创建只经 Hulane MCP `hulane_worktree_create`(命名字段原样记录,工作台
不自造命名、不直写 Hulane 状态存储),绑定执行前与状态查询时按 canonical realpath/符号链接/分支/toplevel
/脏工作区/锁做 fail-closed 检查(绝不静默自动修复),清理前检未提交变更与未完成执行、dirty 一律拒绝自动
清理、移除须经显式人工确认,状态 API 为 operator 面(回显完整 worktree_path,响应不含凭据)。措辞按实读的
`workbench/apps/worker/src/workspace-manager.ts`、`workbench/packages/database/src/workspaces.ts`、
`workbench/apps/api/src/workspaces.ts` 与 `hulane/scripts/lib/worktree.mjs` 校准。

## Requirements

### Requirement: 执行工作项工作区映射可审计且经 Hulane 受控能力创建

系统 SHALL 为执行工作项维护工作区映射行(project/task→repo_root/worktree/branch/base_sha/session),命名字段
SHALL 原样记录 Hulane Worktree 能力的返回(分支 hulane/<id>、路径 <控制目录>/worktrees/<id>),工作台 MUST
NOT 自造命名或直写 Hulane 状态存储;创建 MUST 仅经 hulane_worktree_create 完成,每次 prepare/check/remove
SHALL 留审计事件;同一执行工作项至多一个活动工作区。

#### Scenario: 一需求三项目各得独立工作区

- WHEN 同一全局需求在三个项目的工作项各完成一次工作区准备
- THEN 三行映射(项目各一、路径与分支互不相同、base_sha 一致),各项目原 checkout 分支与状态不变

#### Scenario: 创建冲突被拒绝且留痕

- WHEN 目标 worktree 路径已存在或 Hulane 侧工单不满足创建前置
- THEN 准备失败并留下人可读原因与审计事件,不产生半初始化映射行

### Requirement: 工作区检查 fail-closed

系统 SHALL 在绑定执行前与状态查询时检查工作区:canonical realpath 不得含符号链接逃逸、分支与 worktree
toplevel 必须与映射行一致、脏工作区与锁 SHALL 如实标记;任一不满足 MUST 拒绝执行绑定并转
needs_attention,绝不静默自动修复。

#### Scenario: 跨目录符号链接被拒绝

- WHEN worktree_path 的任一组件经符号链接指向仓库外
- THEN 检查失败,工作区标记 needs_attention,执行作业以人可读原因拒绝

#### Scenario: 分支不匹配被拒绝

- WHEN 会话所在工作区分支与映射行 branch 不一致
- THEN 绑定被拒绝并留审计,不发送任何提示词

### Requirement: 清理守门保留有价值的未提交变更

清理 SHALL 在检测到未提交变更或未完成执行时拒绝自动执行并保留现场;移除 MUST 经显式人工确认,且确认与
结果 SHALL 留审计。

#### Scenario: 脏工作区清理被拒绝

- WHEN 对 dirty 的工作区请求自动清理
- THEN 请求被拒绝、行保持 needs_attention 与 dirty 标记,worktree 目录原样保留

### Requirement: 工作区状态 API 不泄露凭据

工作台 SHALL 提供工作区状态查询与受控清理请求接口,按既有错误映射返回 400/404/409,响应 MUST NOT 含服务
密码或任何凭据;路径回显口径按 D3 裁决执行(operator 面回显完整路径)。

#### Scenario: 状态查询按错误映射拒绝

- WHEN 以不存在的工作区或工作项查询/请求清理
- THEN 返回 404 且响应不含本机路径以外的额外文件系统信息与任何凭据

### Requirement: 移除行硬删除与磁盘取舍留痕
系统 SHALL 提供工作区映射行的硬删除：DELETE /api/workspaces/:id 仅对 state='removed' 的
软删行生效并返回 204，work_item_workspace_events 随级联消失；活动态(preparing/ready/
in_use/needs_attention) MUST 以 409 拒绝并指向既有受控清理流程（确认清理 → markRemoved →
硬删）。批量 DELETE /api/workspaces?state=removed&before=<ISO> SHALL 返回 {deleted: n}。
硬删除 SHALL NOT 触碰磁盘 worktree——与项目注销的「注销不清磁盘」取舍一致（BUG-46 确立），
留下的 worktree 目录孤儿由业主决策接受。

#### Scenario: 活动工作区拒绝硬删
- WHEN 对 state=in_use 的工作区行发起 DELETE
- THEN 返回 409 且提示走受控清理流程，行与磁盘均不变

#### Scenario: removed 行硬删且磁盘不动
- WHEN 对 state='removed' 的行发起 DELETE
- THEN 返回 204、事件行清零，worktree_path 指向的磁盘目录原样保留
