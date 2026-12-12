## ADDED Requirements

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
