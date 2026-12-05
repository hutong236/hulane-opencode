# REQ-15 提案：WB-016 跨项目任务 DAG——执行工作项依赖图与拓扑校验

（工单号为 REQ-11；归档目录落位 REQ-15——既有 `archive/REQ-11/` 已被离线韧性单占用，
工单号与归档目录号解耦为既有先例，见 decisions.md D1。）

## What（改什么）

工作台 WB-016（M4 开篇件，issue #20）：为跨项目编排（WB-017/018）提供数据与契约基础——在执行工作项
（`work_items`，每项目一条、子任务排队交接产生）之间建立**交接层**依赖边，可建、可校验、可查、违规可拒：

1. 迁移 14 `cross_project_task_dag`（packages/database）：两张纯增量表——`work_item_dependencies`
   （复合主键 + CHECK 两端不等 + 被依赖侧 FK RESTRICT + 依赖方侧 FK CASCADE + depends_on 索引）与
   `work_item_dependency_events`（actor/action CHECK 审计 + 索引）；1–13 号迁移零触碰、零 ALTER 零重建
   零回填；EXPECTED_TABLES 增两行；升级测试照 workflow-engine-upgrade 先例。
2. 数据库仓储 `work-item-dag.ts`：加边在 immediate 事务内沿被依赖方出边 BFS 环检查（subtasks.ts 先例）、
   重复加边无副作用重放、双侧依赖列表、`graph({projectId?})` 真实 Kahn 拓扑 + DFS 找环
   （直库坏边 `valid=false` 如实标出）、上限 500；错误类 `WorkItemDependencyError` → API 409。
3. API 四路由（apps/api）：`GET /api/work-items/dag?projectId=`（节点/边/valid/topo_order/cycle，
   过滤保留跨项目邻居，响应无 repo_root）、`POST/DELETE /api/work-items/:id/dependencies(/:dependsOnId)`
   （actor 审计，201/204/400/404/409）、`GET /api/work-items/:id/dependencies`（双侧带项目名）。
4. Web（apps/web）：/workflows 页内折叠面板（节点表/边列表/拓扑序/加边移边控件，复用 SubtasksPanel
   Select+按钮形态，409/404 错误文案呈现，valid=false 显式警示），纯 antd 组件、零图形库；client 严格 decode。
5. 规格层：ADDED 新能力 `workbench-cross-project-dag`（5R/10S），既有 12 份主规格全部仍真不改；
   specs.test.mjs pin 只加强（capabilities 12→13、requirementCounts +5、archivedIds +REQ-15）。

## Why（为什么）

WB-017/018 跨项目编排需要一个「谁须等谁」的持久事实来源：规划层子任务依赖（WB-008）被需求版本圈死、
步骤层 depends_on 只描述单次运行内的步骤序，都无法表达「项目 A 的执行工作项须等项目 B 的执行工作项完成」。
本单把这条事实落为可审计的存储层边集与可校验的图查询，但不做执行编排：依赖边声明性，排队/分派不拦依赖
满足，强制消费留给 WB-017/018。`hulane/` 整目录零修改；`subtasks.ts`、`jobs.ts`、`workflows.ts`、
`workflow-schema.ts`、`workflow-advance.ts` 零改动（三层 DAG 边界裁定）。

Gate A：已批准（Issue #102 评论 7439242968，含 delta 全文 5R/10S 与七项 scope_question 裁定）。
实现分支 `feat/cross-project-dag`（基于 main `ab068bc`）。
