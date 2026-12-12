# Hulane OpenCode Workbench — 页面 CRUD 与数据清理能力审计矩阵

> **基线：** commit `1821134`（= origin/main）｜ **生成日期：** 2026-12-11（探索日期）｜ **工单：** REQ-45
>
> **用途：** 集中编目 Workbench 前端各页面的增删改能力现状、后端资源与 HTTP 方法的覆盖矩阵与缺失端点、数据库层的约束与清理能力，作为 REQ-45 后续 C1–C6 checkpoint 的实施依据。除特别标注外，本档事实均经逐文件读码核验（基线 `1821134`）；推断性内容单独标明。

## 一、前端页面 CRUD 现状矩阵

结论：全站删除能力集中在「项目管理」与「工作流设计器」两处，执行域与需求域页面均无删除入口；确认类交互未形成统一体系，存在三处无确认弹层的危险操作。

路由配置为 `workbench/apps/web/src/routes.ts`（`sections` 数组即菜单数据源），手写 history 路由，无 react-router；菜单渲染与页面分发在 `workbench/apps/web/src/App.tsx`。技术栈 React 19 + antd 5。下表「组件文件」均位于 `workbench/apps/web/src/components/`。

| 页面 | 路由 | 组件文件 | 新增 | 修改 | 删除 | 其他操作 |
| --- | --- | --- | --- | --- | --- | --- |
| 项目管理 | `/projects` | `ProjectList.tsx` | 登记本地 Git 仓库表单 | 行「重命名」Modal（revision 乐观锁）+ 影响信号抽屉内标签/接口增删 | 行「取消登记」ConfirmAction（Popconfirm） | ProjectHealth 实时 Git 状态、OpenCode 会话抽屉；行操作列宽 300 |
| 需求中心 | `/requirements` | `Requirements.tsx` | 「新建需求」Modal | 「保存修订」生成新版本 + 状态流转（标记已评审/批准/归档）+「恢复为新草稿」 | 无整条删除（仅表单内验收条目可删） | 详情/版本历史（含版本对比）/影响分析/任务拆分/工单同步；行操作列宽 260 |
| 工作流中心 | `/workflows` | `WorkflowRunsPanel.tsx` | 启动运行 | 门禁批准/拒绝（受控表单） | 无 | 行展开步骤；底部内嵌 WorkItemDagPanel（跨项目依赖添加/移除） |
| 工作流设计器 | `/workflows/designer` | `WorkflowDesignerPanel.tsx` | 新建草稿/模板复制/导入信封/画布加节点 | 保存草稿/节点属性侧栏/连线 | 删节点（ConfirmAction + 键盘 Delete 确认）、删边；发布用原生 Popconfirm；草稿可 DELETE | 预览抽屉、导出信封 JSON、发布/回滚 |
| 执行监控 | `/runs` | `RunMonitorPanel.tsx`（折叠 WorkflowRunsPanel + JobsPanel） | 无（本体只读） | 无（本体只读） | 无（本体只读） | 筛选/任务树/SSE 实时事件流/失败定位 |
| └ 执行任务（折叠） | `/runs`（同页折叠） | `JobsPanel.tsx` | 入队 echo 任务 | 无 | 无（仅行「取消」cancelJob，无 Popconfirm） | 行展开尝试历史；waiting_approval 引导审批中心 |
| └ 跨项目调度（折叠） | `/runs`（同页折叠） | `SchedulerPanel.tsx` | 无 | 状态流转（继续/暂停/重试/取消，无确认弹层） | 无 | 展开行调度决策时间线；3s 轮询 |
| └ 崩溃恢复（折叠） | `/runs`（同页折叠） | `RecoveryPanel.tsx` | 无 | 处置（重试/跳过/确认外部已生效/本地已修复，expectedRevision 乐观锁）+「忽略」 | 无 | — |
| 人工审批 | `/approvals` | `ApprovalCenterPanel.tsx` | 无 | 受控决策：展开证据卡填 GitHub 登录名 → 批准/拒绝（ConfirmAction） | 无 | 五段证据卡（含 REQ-43 名册只读卡）、审计时间线；无独立 agent 名册页面 |
| 集成测试 | `/integration` | `IntegrationTestsPanel.tsx` | 「运行完整套件」 | 无 | 无 | 行展开用例明细、junit.xml/report.json 下载；3s 轮询 |
| 系统配置 | `/settings` | `App.tsx` + `ModelCatalogPanel.tsx` + `ConfigManagementPanel.tsx` | 配置草稿创建、保存到磁盘（守卫链 + 审计） | 草稿编辑/丢弃、MCP 条目启停 Switch | 无 | 恢复备份；ModelCatalog 完全只读；外观设置卡深色模式；`config_write_events` 审计只读 |

页面内嵌子面板的操作现状如下（ImpactPanel 挂载在需求行）：

| 子面板 | 操作现状 |
| --- | --- |
| ImpactPanel | 候选行增/删/改已有；影响分析本体无删除 |
| SubtasksPanel | 起草/行内编辑/移除（danger 按钮，无确认）/依赖/派发 |
| WorkItemsPanel | 链接/冲刷/核验/冲突确认/移除链接（无确认） |
| EvidencePanel | 只读 |
| AcceptancePanel | 验收通过/驳回/返工回链/导出 |
| OpenCodePanel | 启停服务/会话/任务/权限应答；无删除 |
| ProjectSignalsPanel | 标签/接口增删 |

**缺口小结：** 全站无批量删除；需求不可删；jobs/test_runs/workflow_runs/approvals/scheduler/recovery/审计事件均无删除入口；JobsPanel 的取消与 Subtasks/WorkItems 的移除未挂确认弹层，与 ConfirmAction 体系不一致；无独立的事件/审计页面。

## 二、后端资源 × HTTP 方法与缺失端点

结论：写操作集中在 projects/requirements/designer/config-draft 等少数资源，执行域资源（jobs/test_runs/workflow_runs/approvals/execution_events/scheduler/recovery）普遍只有状态机通道而无 DELETE/PUT，全库没有任何 TTL、保留策略或批量清理端点。

API 入口为 `workbench/apps/api/src/app.ts`（Fastify）：projects 路由内联在 78–185 行，其余资源经 `registerXxxRoutes` 挂载。下表为逐路由文件读码核验的方法覆盖现状。

| 资源 | 方法与端点现状 |
| --- | --- |
| projects | POST / GET / GET :id / PATCH :id / DELETE :id（注销级联）/ status / validate |
| requirements | GET / POST / PUT :id / transitions / restore / versions / diffs；**DELETE 不存在**（只能 archive） |
| subtasks | draft / GET / PATCH :id / dispatch / queue / dependencies / DELETE :id / DELETE 依赖边 |
| project-signals | GET + PUT tags；GET + POST + DELETE interfaces |
| impact | POST / GET / GET :id / candidates POST；**candidates PATCH/DELETE**；recommend；分析本体无 DELETE |
| work-items（hulane.ts） | GET / POST / flush / verify / resolve / **DELETE（仅解链）**；work-item-dag：GET / POST / DELETE 依赖边 |
| workspaces | GET、POST cleanup；**无 HTTP DELETE**（cleanup 置 `state='removed'` 软态保留行） |
| scheduler | POST / GET / GET :id / cancel / pause / resume / retry；**无 DELETE / PUT** |
| recovery | GET / resolve / dismiss / resume；**无 DELETE** |
| jobs | POST 幂等入队 / GET / GET :id / cancel / echo；**无 DELETE / PUT** |
| workflows | 定义 POST / GET；runs POST / GET / GET :id / runs-list GET / work-items GET / hulane-template / gate；**定义与 run 均无 DELETE** |
| execution_events | GET（:runId / :jobId events，JSON 回放 + SSE）；append-only，无删除 |
| approvals | GET 队列 / POST decisions；**无 DELETE**（超时 reaper 置 revoked） |
| acceptance | overview / preview / reports / accept / reject / rework-link；报表行不可变（触发器） |
| evidence / model-catalog / config-scan / mcp-probe / hulane-diagnostics | 全只读 |
| environments | POST / GET / stop / **DELETE**（compose down + 内存态）/ health / logs（记录仅进程内存） |
| config-draft | GET / POST / PUT / DELETE draft、diff、backups、events(GET)、save、restore（守卫链 + 审计）；roster：GET / PUT entries / **DELETE entry** / backups |
| workflow-designer | drafts POST / GET / GET :id / PATCH / **DELETE** / publish / preview；published GET / rollback；export / imports / events |
| test-runs | POST / GET 列表 / 详情 / 报告文件；**无 DELETE，无更新** |
| opencode | server start / status / **DELETE（stop）**；sessions POST / GET / recorded/:id / prompt / abort / permissions / reply / events；**会话无删除路由** |

缺失端点清单（后续 checkpoint 的端点缺口对照表）：

| 资源 | 缺失 | 现状替代 |
| --- | --- | --- |
| requirements | DELETE | 仅 archive + restore |
| jobs | DELETE / PUT | 仅 cancel |
| workflow_definitions / workflow_runs | DELETE | 仅随项目注销级联 |
| approvals | DELETE | 仅 decide + reaper 置 revoked |
| execution_events | 全部写方法 | append-only |
| test_runs | DELETE / PUT | 完全无清理通道 |
| scheduler_tasks | DELETE / PUT | 仅状态机 |
| recovery_operations | DELETE | 仅 resolve / dismiss |
| acceptance_reports | 全部写方法 | 触发器不可变 |
| workspaces（表 work_item_workspaces；表行 DELETE 与资源 API 真 DELETE 同属此缺口） | DELETE | 仅 `removed` 软态 |
| opencode_sessions | DELETE 路由 | 仅随项目注销级联 |
| impact_analyses | 本体 DELETE | 仅候选行可删，本体随需求留存 |

结论行：全库无 TTL / 保留策略 / 批量清理；唯一的批量清除通道 = 项目注销级联。

既有实现模式（后续 checkpoint 直接复用）：

- **DELETE 端点形状**：`?actor=` 查询参数携带操作者，响应 204 / 404 / 409。
- **事务内子表先行**：多表级联删除一律单事务、先删子表再删父表（见 `projects.ts` delete）。
- **乐观锁**：写路径携带 `expectedRevision`（如项目重命名、恢复处置）。
- **origin-guard**：`app.ts` 最早 hook，已覆盖 DELETE 方法（不安全方法校验 Origin）。
- **config-draft refuseAudited**：审计拒绝链 + 写盘前备份文件。
- **REQ-7 审批中心受控通道**：approve 需 GitHub 评论 proof 核验。
- **REQ-43 名册授权门**：具名 agent 走名册授权。

## 三、数据库约束与清理能力现状

结论：42 张表中外键约束以 RESTRICT 为主，删除能力只有「项目注销级联」一条通道；4 张触发器级不可变表 + 无任何保留策略，意味着执行域存量数据只增不减。

来源 `workbench/packages/database/src/schema.ts`（22 个迁移 v1–v22，SQLite + better-sqlite3，外键强制开启于 `storage.ts:98`）。

**42 张表按域分组清单**（`execution_events_streams` 为迁移期改名源表、`workflow_publish_events_new` 为迁移 21 重建临时表，均不计入活表）：

| 域 | 表 |
| --- | --- |
| 项目域（5） | projects、project_tags、opencode_servers、opencode_sessions、project_interfaces |
| 需求域（13） | requirements、requirement_versions（触发器不可变）、requirement_diffs、impact_analyses、impact_candidates、requirement_subtasks（+ _dependencies / _events）、requirement_dispatches（+ _subtasks）、requirement_acceptance_reports（触发器不可变）、requirement_acceptance_records、requirement_acceptance_events |
| 执行域（15） | work_items、work_item_dependencies（+ _events）、work_item_workspaces（+ _events）、scheduler_tasks（+ _events）、workflow_definitions、workflow_drafts、workflow_published、workflow_publish_events（触发器不可变）、workflow_runs、workflow_steps、execution_events、approvals |
| 作业运维域（9） | jobs、job_attempts、recovery_operations、test_runs（+ test_run_cases）、config_write_events（触发器不可变）、requirement_work_item_links、external_work_item_refs、requirement_link_events |

**触发器级不可变表（4 张）**：`RAISE(ABORT)` 形态的 no-update / no-delete 触发器——requirement_versions（v4）、requirement_acceptance_reports（v19）、workflow_publish_events（v20 建、v21 重建时原样恢复）、config_write_events（v22）。代码级 append-only：`ConfigAuditRepository` 自述只有 insert + read。测试锁死：`config-audit-upgrade.spec.ts` 等 4 处断言 `/immutable/`。

**RESTRICT 外键要点**（子表.列 → 父表）：

| 子表.列 | 父表 | 后果 / 备注 |
| --- | --- | --- |
| requirement_versions.requirement_id | requirements | 版本随需求存在；删除需求前必须先清版本（且表触发器不可变） |
| jobs.project_id | projects | 已知注销 500 根因族；现靠级联事务先删 jobs 化解 |
| jobs.workflow_run_id | workflow_runs | 删 run 前必须先删引用它的 jobs |
| work_item_dependencies.depends_on_id | work_items | 被依赖端 RESTRICT，删除工作项前先清双边依赖边 |
| work_item_workspaces.project_id / work_item_id | projects / work_items | 防 worktree 磁盘孤儿，刻意 RESTRICT |
| scheduler_tasks.work_item_id / project_id / workflow_run_id / execution_job_id | work_items / projects / workflow_runs / jobs | 多父引用，任一父删除路径都须先清调度行 |
| recovery_operations.project_id / run_id | projects / workflow_runs | 删 run 前必须先清恢复行 |
| workflow_drafts.project_id | projects | v20；删除前解绑（`project_id = NULL`），草稿不随项目删 |
| approvals.run_id / step_id | workflow_runs / workflow_steps | 删 run 前先删审批行 |

CASCADE 与 SET NULL 仅用于明确的从属表（如 execution_events、job_attempts 随父级联，workflow_drafts.project_id 走 SET NULL 语义的显式解绑）。

**projects.delete 级联现状**（`packages/database/src/projects.ts:101-132`，已亲自核验）：单事务内依次执行——解绑 workflow_drafts → 删项目运行的 approvals → 删 jobs（先于 runs，RESTRICT）→ 删 workflow_runs → 删双边依赖边 → 删 links / subtasks → 删 work_items → 删 projects；execution_events 等靠 CASCADE 随行清除。**已核验缺口：级联未处理 work_item_workspaces（schema.ts:634-635）、scheduler_tasks（:693-699，其 execution_job_id → jobs RESTRICT 会在删 jobs 时先炸）、recovery_operations（:748/:751，其 run_id → workflow_runs RESTRICT 会在删 runs 时炸）——注销带这三类记录的项目会复现 FK RESTRICT 500**。

**软删除现状**：无通用软删除（全仓零命中 `deleted_at`）；特例为 work_item_workspaces 的 `state='removed'`、各状态机的终态、drafts 的解绑。

**保留策略**：无任何 TTL / 归档 / rotate 机制；worker 仅有 3 个循环作业（workflow.advance、scheduler.round、recovery.reconcile；另有 approval.expire 收割过期审批——仅把过期行置 revoked 不删行）。上述作业均不删除任何数据行。

**本地库位置**：`~/Library/Application Support/hulane-workbench/workbench.sqlite`（WAL 模式，API / worker / 页面共享同一库）。

## 四、后续 checkpoint 路线（C1–C6）

业主决策（2026-12-11）：全功能补齐、全部资源可删（含 4 张触发器不可变表，PR 与文档明示放弃不可变保证）、存量垃圾一并清理。实施原则：删除覆盖所有资源；修改仅补有业务可变字段的资源；删除一律 ConfirmAction + `?actor=` + 事务子表先行；批量清理端点必备（`DELETE /api/<res>?state=terminal&before=` 形状）。

| Checkpoint | 内容 | 覆盖页面 | 前置 |
| --- | --- | --- | --- |
| C1 | 修复 projects.delete 级联缺口：补 scheduler_tasks（先于 jobs）、work_item_workspaces（先于 work_items）、recovery_operations（先于 runs）三表清除 + 回归测试 | /projects 页（已有取消登记按钮，无 UI 改动） | 无 |
| C2 | 执行域清理端点：jobs DELETE + 批量、test_runs DELETE + 批量（含磁盘报告）、workflow_runs DELETE（顺序 approvals → jobs → runs）、approvals DELETE、execution_events 随父级联 + 批量、scheduler / recovery / workspaces DELETE + 批量；前端行删除 +「清理已完成/已取消」批量按钮 | 执行监控（Jobs / Scheduler / Recovery）、工作流中心、审批中心、集成测试 | C1 |
| C3 | 需求域删除：v23 迁移移除 requirement_versions / acceptance_reports 触发器；DELETE /api/requirements/:id 全量级联；work_items 真 DELETE（先清依赖双边 / links / scheduler / workspaces）；impact_analyses 本体 DELETE；前端需求行删除 + DAG 面板删除工作项 | 需求中心、DAG 面板 | C2 |
| C4 | 审计/设计器/会话：迁移移除 config_write_events / workflow_publish_events 触发器；config_write_events 清空端点；workflow definitions DELETE（校验引用）；opencode 会话 DELETE；前端配置页审计清理入口 | 系统配置、设计器、OpenCode 面板 | C3 |
| C5 | 存量垃圾清理（运行时操作）：只读 count 取证 → 按清单清理 dev 库（echo jobs / 旧 execution_events / 旧 test_runs / 终态 runs / revoked approvals / 终态 scheduler / recovery / removed workspaces），保留三个沙箱项目登记；before / after 计数入 handoff | C2–C4 全部 | C2–C4 |
| C6 | 收尾：handoff 汇总、README 如需更新 | C2–C5 | C2–C5 |

**风险明示**：

- 移除审计触发器 = 放弃 4 张表（requirement_versions、requirement_acceptance_reports、workflow_publish_events、config_write_events）的不可变保证，属业主明确选择，PR 与文档须明示。
- workflow_runs 删除需先解决 jobs.workflow_run_id 的 RESTRICT（顺序 approvals → jobs → runs）。
- config_write_events 清空后审计链不可回溯，由同一业主决策覆盖。

**C3 交付备注(REQ-49,2026-12-12)**:第三节 C3 行的后端已交付——v23 `requirement_domain_deletable` 实际移除四触发器为 `requirement_versions_no_update/no_delete` 与 `requirement_acceptance_reports_no_update/no_delete`(workflow_publish_events / config_write_events 触发器归 C4 未动);需求整删/work_items 真 DELETE/impact 分析删除三通道 409 reason 见 `openspec/changes/archive/REQ-49/decisions.md`;前端入口随 C3b。
