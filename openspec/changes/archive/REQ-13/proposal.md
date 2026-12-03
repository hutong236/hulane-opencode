# REQ-13 Proposal：GUI 验收 P1/P2 修复批——执行工作项创建链、离线建单交付策略、适配器默认路径、/workflows 挂载

## What

修复 2026-12-03 GUI 黑盒验收（证据 `gui-test-screenshots/`）发现的 4 项 P1/P2 缺陷（工单
BUG-8，GitHub Issue #96，Gate A 批准于评论 7373106470）：

- **F1 执行工作项创建链 + 可见性**：`work_items` 此前没有任何生产创建入口，内部 UUID 在 GUI 无
  展示面，「启动 Hulane 模板」必然 404 `Execution work item not found`。修复选桥接方案：
  `workbench/packages/database/src/subtasks.ts` 的 `queue()` 在既有 `.immediate()` 事务内、CAS
  UPDATE 成功后补一条 `INSERT INTO work_items`（project_id / requirement_version_id 取自子任务行、
  **external_key = 子任务 id**——不放 REQ-x，那属 WB-009 链接表域、status='queued'、payload_json
  存 `{subtask_id, title}`、revision=1）；CAS 失败即整体回滚，draft/confirmed 阶段零副作用。
  可见性：`workbench/apps/api/src/jobs.ts` 新增 `GET /api/workflows/work-items`（可选 projectId
  过滤、UUID 校验非法 400、LIMIT 200、title 从 payload_json 防御性解析、响应绝不含
  repo_root/本地路径），`workbench/apps/web` 新增对应严格 decode 的 fetch，`WorkflowRunsPanel`
  在既有 `InputWorkItem` 旁加 antd Select「选择执行工作项」选中回填（原 input 与
  aria-label「执行工作项 ID」一字不动——real-workflow.spec.ts:137 依赖）。
- **F2 离线建单补 delivery_reason**：`workbench/apps/api/src/hulane.ts` `createOffline` 调
  `hulane_open_work_item` 时补 `delivery_reason`（模块常量默认文案「工作台离线建单：无独立发布
  诉求，按批次随合并后的批量发布出镜像」），并接受 `body.create.deliveryReason`（string，trim 后
  ≤500 字符）显式覆盖；配套 `fake-hulane.mjs` `openWorkItem` 镜像控制面硬化
  （`delivery_required===false && !delivery_reason` → isError，文案与
  `hulane/scripts/lib/state-machine.mjs:246-247` 一致），`client.spec.ts` openArgs 补字段。
  `hulane/` 目录零修改。
- **F3 适配器默认路径**：`workbench/packages/hulane-adapter/src/client.ts` 默认命令三级上跳落到
  不存在的 `workbench/hulane/mcp/server.mjs`，改为四级 `../../../../hulane/mcp/server.mjs`
  （src 与 dist 同深度，四级到仓库根）；导出 `defaultCommand`（既有导出面保持兼容），新增
  src/dist 双基准 existsSync 与显式 command 优先的测试。
- **F4 /workflows 挂载**：`workbench/apps/web/src/App.tsx` 路由分支链在 placeholder 兜底前加
  `section.path === '/workflows' ? <WorkflowRunsPanel />`；/runs 的 RunMonitorPanel 折叠区
  （含 WorkflowRunsPanel/JobsPanel）原样不动，routes.ts 文案不动（挂载后即如实）。

## Why

- F1：执行域的启动链在生产上是死路——排队交接的子任务没有投影成执行工作项，页面也无从得知
  可启动的 UUID。桥接选 queue 时点是对齐 migration 8「queued 是交接」的语义：单写点、queued
  拒删杜绝孤儿、CAS 天然幂等。
- F2：控制面已硬化（`delivery_required=false` 必须携带非空 `delivery_reason`），工作台的离线
  建单没传该字段，导致 GUI「工单同步」离线建单 100% 失败（502）。
- F3：默认路径差一级，真实控制面从未被默认布局启动过，核验通道在未设测试缝的环境全挂。
- F4：导航文案称「工作流中心」，页面却是「待开放 · WB-013」占位——工作流 UI 实际在 /runs
  折叠区。挂既有面板即让文案如实。

## 范围裁定（Gate A 六项 scope_question，见 decisions.md D1–D6）

- q1：F1 仅桥接（不做显式建单 API+表单）。
- q2：桥接时点 = queue（非 confirm/dispatch）。
- q3：external_key = 子任务 id（不放 REQ-x 工单号）。
- q4：F4 挂面板（/workflows 渲染 WorkflowRunsPanel），/runs 折叠区原样、routes.ts 文案不动。
- q5：F2 delivery_reason 取值 = 固定默认文案 + `create.deliveryReason` 可选覆盖（≤500）。
- q6：归档目录 = `openspec/changes/archive/REQ-13/`（工单 BUG-8 与目录号解耦，archive max+1）。

## 边界

- 不修 P3 三项（favicon 404、antd React19 静态方法告警、Issue #15 无 GUI 面属设计事实）。
- 不做两件出圈事项：`work_items.status` 不随运行回写（运行状态由 workflow_runs 承载）、不给
  WorkItemsPanel/SubtasksPanel 加内部 UUID 展示（选择器已解决可见性）。
- `hulane/` 整目录零修改；既有验收 e2e（real-workflow/real-approvals/real-jobs/
  real-execution-events/shell/work-item-sync/real-subtasks）一字不改，只新增测试文件。
- 无迁移（`work_items` 表迁移 1 已存在，本批只新增向前插入），无鉴权变化，无公共 API 不兼容。
