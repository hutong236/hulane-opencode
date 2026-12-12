# workbench-requirement-registry Specification

## Purpose

承载工作台需求登记域(REQ-49,Gate A 已批)的整条删除行为基线:业主 2026-12-11「全部资源可删」
决策后,需求登记域(需求行、内容版本、版本 diff、影响分析、子任务、派发、工单链接、需求级验收)
获得与 REQ-47 执行域对称的受控删除通道——需求本体 DELETE 仅限 archived 终态且不越过执行域边界
(任一版本被 work_items 或 scheduler_tasks 引用即 409),通过守卫后在同一 immediate 事务内子表
先行清除全部需求域从属数据,执行域与文件系统零触碰;影响分析本体 DELETE 候选随级联、子任务绑定
409、删后同版本可重分析。支撑迁移:`requirement_domain_deletable`(v23)按同一决策移除
requirement_versions / requirement_acceptance_reports 两表的触发器级不可变(workflow_publish_events /
config_write_events 触发器归 C4 不动),仓储层仍无 UPDATE 路径,历史行字节不变,不可逆(恢复需
手工重建触发器)。需求域审计表随需求行消亡,删除不在库内留下存活审计行,留痕为 `?actor=` 访问
日志与交付记录。本规格描述的行为由实读的
`workbench/packages/database/src/{schema,requirements,impact-analyses}.ts` 与
`workbench/apps/api/src/{requirements,impact}.ts` 校准。

## Requirements

### Requirement: 需求整条删除仅限终态且不越过执行域边界

系统 SHALL 提供整条需求删除通道 DELETE /api/requirements/:id?actor=：仅 archived 终态可删，
非终态 SHALL 以 409(reason requirement_status) 拒绝并引导先归档；任一版本被执行域
(scheduler_tasks 或 work_items) 引用时 SHALL 以 409(reason execution_domain) 拒绝；通过守卫后
SHALL 在同一 immediate 事务内按子表先行顺序清除全部需求域从属数据（验收事件→验收记录→验收
报告→子任务→派发→工单链接→影响分析→版本 diff→版本行→需求行），不触碰执行域任何行与文件系统；
未知与重复删除 SHALL 404，畸形 id 与 actor SHALL 400；需求域审计表随需求消亡，删除不在库内
留下存活审计行，留痕为 ?actor= 访问日志与交付记录（业主 2026-12-11 决策）。

#### Scenario: 非终态被拒

- WHEN 对 draft/reviewed/approved 状态的需求发起整条删除
- THEN 请求以 409 拒绝且 reason 为 requirement_status，任何行不变

#### Scenario: 执行域引用被拒

- WHEN 需求任一版本仍被 work_items 或 scheduler_tasks 引用时发起删除
- THEN 请求以 409 拒绝且 reason 为 execution_domain，执行域行零变化

#### Scenario: archived 全清

- WHEN 对 archived 且无执行域引用的需求发起删除
- THEN 同一事务内需求域十三张从属表对该需求清零，外键检查干净，其他需求的行不受影响

#### Scenario: 重复删除幂等

- WHEN 对已删除的需求再次发起删除
- THEN 响应 404，无任何副作用

### Requirement: 影响分析本体可删且候选随行级联

系统 SHALL 提供影响分析本体删除通道 DELETE /api/requirements/:id/impact/:analysisId?actor=：
候选行随本体 CASCADE 一并删除；分析被子任务绑定时 SHALL 以 409(reason subtask_binding) 拒绝，
绑定只能经需求整条删除通道解除；删除后该版本可重新分析并产生全新规则候选，此前人工编辑随之
消失（删除语义）。404/400 幂等语义与需求整删一致。

#### Scenario: 候选随本体级联删除

- WHEN 删除一条带候选行的影响分析
- THEN 分析行与全部候选行同一事务内消失，同需求其他分析不受影响

#### Scenario: 子任务绑定拒绝

- WHEN 存在 requirement_subtasks 行引用该分析时发起分析删除
- THEN 请求以 409 拒绝且 reason 为 subtask_binding，分析与其候选不变
