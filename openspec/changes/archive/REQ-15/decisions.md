# REQ-15 决策史（裁定日志）

按裁定时间排序；每条含依据与代码证据。Gate A 批准：Issue #102 评论 7439242968（含 delta 全文 5R/10S
与七项 scope_question 裁定）。对应实现分支：`feat/cross-project-dag`（基于 main `ab068bc`，workbench
依赖已 npm ci）。

## D1 归档目录落位 REQ-15（工单号 REQ-11 与归档号解耦，既有先例）

- 情况：本切片工单号为 REQ-11（worktree 目录 `.hulane/worktrees/REQ-11`），但
  `openspec/changes/archive/REQ-11/` 在 main `ab068bc` 上已被离线韧性单的决策史占用
  （`test/specs.test.mjs` archivedIds/expectedGroups 已钉住 `REQ-11: ["ADDED","MODIFIED"]`），目录名全局
  唯一。
- 裁定：按 Gate A 七项 scope_question 之 q2 与规划指示落位 `REQ-15`（archive max+1），工单号与归档目录
  号解耦——与 REQ-12（工单 REQ-5）、REQ-13（工单 BUG-8）、REQ-14（工单 REQ-9）的既有先例一致。

## D2 七项 scope_question 全取规划师默认（Gate A 批准）

1. q1 建模对象=执行工作项 `work_items`（不是 jobs——jobs 是运行时尝试单元，不是任务身份）。
2. q2 归档目录=REQ-15（REQ-11 被离线韧性单占用），见 D1。
3. q3 排队/分派不拦依赖满足——依赖边声明性，强制消费留 WB-017/018。
4. q4 与 WB-008 子任务依赖两域独立、不强制同步（规划层依赖与交接层依赖各管各的）。
5. q5 dag 端点 LIMIT 500、无分页。
6. q6 前端列表呈现、不引图形库。
7. q7 缺失 guidelines 文档时按通用不变量回退、不阻塞。

## D3 红线与实现落点（实读校准）

- 证据：实读 `workbench/apps/api/src/subtasks.ts:16`（SubtaskDependencyError→409 reason 'dependency'
  先例）、`subtasks.ts:417`（BFS 环检查先例）、`workflow-engine-upgrade.spec.ts`（升级测试先例）、
  `jobs.spec.ts:187`（seed 两项目 work_items 先例）、`apps/web/src/components/SubtasksPanel.tsx:330-337`
  （Select+按钮加依赖形态）。
- 裁定：
  - `packages/database/src/` 改动严格限于 schema.ts（迁移 14 + EXPECTED_TABLES 两行）、新
    `work-item-dag.ts`、index.ts 导出；`storage.ts` 不动（API 层以
    `new WorkItemDependencyRepository(database().connection)` 直接构造，仓储本身无状态）。
  - `apps/api/src/` 只新增 `work-item-dag.ts` 并在 `app.ts` 加一行 import + 一行注册
    （registerWorkItemDagRoutes，置于 subtasks 之后、work-item routes 之前）。
  - `hulane/`、`subtasks.ts`、`jobs.ts`、`workflows.ts`、`workflow-schema.ts`、`workflow-advance.ts`
    零改动。

## D4 与 Gate A 包/规划的实现级偏离与实读校准（如实记录）

1. **BFS 环检查移入 immediate 事务内**：dispatch 原文「同一 immediate 事务内：BFS 可达性检查、INSERT 边
   + INSERT 审计」即已如此要求；subtasks.ts 先例是先查后插（两段）。本实现取「整个加边判定+写入都在一个
   immediate 事务」，并发加边不可能合力绕过环检查，语义更强，与 dispatch 文字一致。
2. **removeDependency 的「不存在」细分为两种 404**：workItemId 整个不存在 → 'Execution work item not
   found'；workItemId 存在但边不存在 → 'That dependency is not recorded'（均映射 404，与 dispatch 的
   「204；不存在 404」一致；subtasks 先例的 undepend 映射 409，此处按本单 dispatch 的 404 裁定为准）。
3. **graph 过滤语义**：projectId 过滤保留「该项目节点 + 一跳跨项目邻居 + 保留节点之间的全部边」——邻居
   之间的环整环可见（坏图如实不伪报在过滤视图下同样成立），节点/边各自 LIMIT 500 截断。Gate A 包只裁定
   「过滤保留跨项目邻居」，此处为该裁定的可验证具体化。
4. **错误文案语言**：仓储错误消息沿用 database 包既有英文风格（SubtaskDependencyError 同）；Web 面板以
   中文前缀（如「添加依赖被拒绝：」）呈现服务端原文，与既有面板呈现约定一致。
5. **面板挂载点**：实读后落位 `WorkflowRunsPanel.tsx`（/workflows 页主 Card 内、运行表之下），App.tsx
   零改动——dispatch 给出「WorkflowRunsPanel.tsx 或 App.tsx」两个选项，取前者因面板语义（工作项依赖图）
   与运行表同属工作流中心，且改动面更小。
6. **拓扑并列序确定性**：Kahn 就绪集每次取「存储序（created_at,rowid）最小者」，无字典序/随机性。
7. **升级 pin 顺延**：迁移 14 使 `approval-center.spec.ts`（13→14）、`execution-events.spec.ts`
   （13→14）、`workflow-engine-upgrade.spec.ts`（applied 尾部 + [14,'cross_project_task_dag']）、
   `project-remote-url.spec.ts`（checksum 清单 +14 行）的既有 pin 相应只加强顺延，均为迁移 pin 的
   惯常随动，非行为变更。
8. **诚实声明**：work_items.status 今日恒为 queued（排队交接产生、暂无回写），节点状态如实呈现现状
   （Gate A 包同句声明），非缺陷。

## D5 规格合并（智能合并结果）

- 新能力 `workbench-cross-project-dag/spec.md`：5 ADDED 需求、10 场景（2+3+2+1+2），与本文 delta 逐字
  一致；既有 12 份主规格字节未动；`test/specs.test.mjs` pin 只加强（capabilities 12→13、
  requirementCounts["workbench-cross-project-dag"]=5、archivedIds +REQ-15、expectedGroups
  "REQ-15": ["ADDED"]）。

## R 编排者复核与验证收口(2026-12-05)

- **第 1 轮双绿**:Tester#1 passed(全量 e2e 25 文件 chrome 89 passed/2 gated skipped/0 failed,11.3m;7 条验收全映射;全套件数字与自报逐项吻合)+Reviewer#1 approved(零阻断、零 requirement gaps;并发正确性结构性证实;迁移 14 硬核验;Gate A 原文逐条对照一致;D4.1-D4.8 全部合理;归档撞号核实无误;四方口径一致——任务指令「八项 scope_question」为笔误以 Gate A 七项为准,工作产物无缺陷)。
- **留档不追溯四条(Reviewer#1 非阻塞)**:①双连接并发竞态测试缺(保证为结构性 BEGIN IMMEDIATE 序列化,建议 WB-017/018 引入消费方时补两连接环竞态用例);②graph() 多语句读未包事务(今日 worker 零触碰 DAG 表无撕裂可能,未来跨进程写边建议包 deferred 事务取一致快照);③graph(projectId) 种子+邻居合计超 500 时最终节点查询按存储序截断(与 delta「各自截断」声明一致,WB-017/018 设计消费方需知悉);④老库 v1→v2 模板升级无专测(由 createDefinition 内容哈希 MAX(version)+1 机制隐式覆盖)。
- **handoff 补录**:编排者已在同一提交批次补录 SESSION_HANDOFF REQ-11 条目(本归档同步提交)。
- **work_items 状态口径**(D8 重申):状态今日恒为 queued 是现状如实呈现;WB-017/018 编排接入后由消费方回写,不属本单。
