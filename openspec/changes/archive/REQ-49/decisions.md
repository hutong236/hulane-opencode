# REQ-49 决策史(需求域删除纯后端,C3:v23 迁移 + 三删除通道)

裁决来源:Gate A 审批包(Issue #179 评论 7652138569,2026-12-12,经
`gh api repos/hutong236/hulane-opencode/issues/179/comments` 只读取回,以包原文为准;
业主「全部资源可删」2026-12-11 既授权)。包给出 v23 迁移形状、方案 A/B 对比与推荐、
work_items 三守卫与八语句顺序、impact 删除语义、scope 五问裁决与 12 条验收标准。
基线 1ba51fb;实现分支 `req-49-requirement-deletion`;归档号 REQ-49。

## D1 方案 B 选择(执行域边界 409)

需求整删采用方案 B:仅 archived 终态可删 + 任一版本被执行域(work_items / scheduler_tasks)
引用即 409(reason execution_domain)。A/B 对比后包推荐 B,Gate A 确认。与 C2 终态守卫哲学
一致:archived 是唯一不可逆终态,非终态先走状态机归档;queued 子任务必然已建 work_items,
守卫必然 409,对既有 subtasks 钉扎零豁免。

## D2 归档号修正

工单 REQ-49 归档号按批复落位 REQ-49(包 scope 裁决第 4 条:REQ-48 已被 C2b 执行域清理前端
入口占用)。本票工单号与归档目录同号,非解耦先例。

## D3 work_items 双边清除

删除工作项时依赖边双清(出边与指向它的入边一并消失)——包 scope 裁决确认,沿 projects.delete
先例(项目注销双清)。被依赖侧 RESTRICT 仍为存储层最后防线:绕过删除通道的直库删除照旧被
数据库拒绝;已提交调度任务的依赖快照不受运行期图编辑影响。

## D4 语句顺序(批准文本照录)

需求整删十语句:验收事件→验收记录→验收报告→子任务→派发→工单链接→影响分析→版本 diff→
版本行→需求行。依据:九张表对 requirement_versions 的 RESTRICT、acceptance 三层 RESTRICT 链
(events→records→reports)、subtasks.analysis_id RESTRICT 先于影响分析删除。
work_items 删除八语句:恢复发现(task_id/workspace_id/run_id/job_id 四指针圈定)→调度行→
工作区行(含 removed 历史)→审批→绑定作业→终态运行→双边依赖边→工作项行。依据:recovery
run_id RESTRICT、approvals.run_id RESTRICT、jobs.workflow_run_id RESTRICT、
dependencies.depends_on_id RESTRICT 全部先于所指行消失。

## D5 v23 迁移不可逆

纯 `DROP TRIGGER IF EXISTS` ×4,无表重建无回填,历史行字节不变;恢复触发器级不可变需新迁移
加新裁决,不存在自动回滚。workflow_publish_events / config_write_events 触发器归 C4,本迁移
不动(config-audit-upgrade.spec 的触发器断言与 broken-migration 用例保持);仓储层仍无 UPDATE
路径——触发器移除后行内容不可改写由内容哈希与无更新路径保证。

## D6 impact 删除与重分析语义

分析本体删除,候选随 CASCADE;子任务绑定 409(reason subtask_binding),绑定只能经需求整删
解除;删后同版本可重新分析,产生全新规则候选——此前人工编辑随删消失,即删除语义(包 scope
裁决第 5 条确认)。

## D7 审计留痕口径

需求域审计表(验收事件/子任务事件/链接事件)随需求行一并消亡,删除不在库内留下存活审计行;
留痕为 `?actor=` 访问日志与交付记录。REQ-47 approval_removed 的"删行留事件"先例不可复制——
需求删除后无幸存事件载体,PR 明示该局限(批准文本第 5 条)。

## D8 错误类型与 reason 映射

RequirementStatusError(requirement_status)/ RequirementExecutionDomainError(execution_domain)/
ImpactSubtaskBindingError(subtask_binding)各自独立类型,export 自 index.ts;
work_items 三守卫统一 WorkItemActiveError 携带 reason 字段
(workspace_active / scheduler_active / run_active),路由原样映射 409 的 reason。

## D9 delta 起草口径

包原文 MODIFIED 需求正文为括号内改写要点、未附内联场景,与本仓 delta 校验器
(MODIFIED 需求须至少一个 Scenario)不相容,按 REQ-29/REQ-30 既有先例依要点起草完整正文与
场景;registry 两条 ADDED 逐字照录。主规格合并:MODIFIED 整块替换正文与所列场景,delta 未
提及的既有场景保留(验收决策两场景 / 三项目证据场景 / dag 两队列场景);dag ADDED 追加至
Requirements 末尾。
