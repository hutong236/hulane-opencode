# REQ-4 决策史(裁定日志)

按裁定时间排序;每条含依据与代码证据。对应实现 PR:#84(feat/workflow-schema,合并后原地更新)。

## D1 合并策略:merge origin/main 于 #84 分支,原地更新 PR(方案 B)

- 裁定:在 `feat/workflow-schema` @ `d75d42b3` 上 `git merge origin/main --no-commit --no-ff`
  (origin/main = `a177e96`),消解后留暂存区,由编排者完成合并提交;不 rebase、不 force-push。
- 实证:自动合并后唯一内容冲突为 `workbench/apps/api/src/app.ts`,与 Gate A scratch merge 预判一致。

## D2 app.ts 冲突消解:main 为基 + 单一 jobs 注册入口

- 裁定:保留 main 侧全部 11 组注册与 `registerHulaneRoutes` 调用原样;追加 #84 侧增量两行:
  `import { registerJobRoutes } from './jobs.js';`(置于 hulane-diagnostics import 之后)与
  `registerJobRoutes(app, database);`(置于 `registerHulaneRoutes` 之后、`registerOpenCodeRoutes`
  之前)。
- 实读校准:#84 侧 app.ts 并无独立的 workflows import/注册——workflows 路由组
  (`/api/workflows`、`/api/workflows/runs`、`/api/workflows/runs/:runId`、
  `/api/workflows/runs-list`、`/api/workflows/hulane-template`、
  `/api/workflows/runs/:runId/gate/:stepKey`)与 jobs 路由组(`/api/jobs` 系列)同由
  `registerJobRoutes` 注册,函数内 jobs 端点在前、workflows 端点在后,与 Gate A 包
  「jobs 在前 workflows 在后」的次序天然一致。工单预想的「workflows 独立注册调用」不存在,
  以实读为准,未虚构第二个注册点。
- 核验:`git diff origin/main -- workbench/apps/api/src/app.ts` 仅 +2 行,无删改重排;
  buildApp options 类型保持 main 侧(`hulane?: HulaneOptions & HulaneDiagnosticOptions`)。

## D3 onClose 裁定(q1):走默认分支——onClose 不动

- 裁定依据(代码证据):
  - `workbench/apps/api/src/jobs.ts`:全部端点只做 `database().jobs.enqueue(...)` / 读 / CAS
    状态写入;`enqueueWorkflowAdvance` 经动态 import 调用后也只是队列写入。文件内无
    setInterval/setTimeout、无进程内执行循环、无回收定时器。
  - 回收与执行循环在独立 Worker:`workbench/apps/worker/src/runtime.ts` 的 `run()` 轮询循环
    (每轮 `reclaimExpired()` → `claim()` → 单线程 `workOne()`)与租约心跳
    `setInterval`(unref);`workbench/apps/worker/src/index.ts` 以 SIGINT/SIGTERM →
    `runtime.stop()`(当前作业边界)→ 10 s 强制退出兜底。
  - `apps/api/src/app.ts` 的 onClose 钩子(hulane.close → opencode.close → ownedDatabase.close)
    与作业无关,保持 main 原样未改。
- 结论:Worker 是独立进程、经共享 SQLite(WAL + busy_timeout + BEGIN IMMEDIATE)与 API 解耦,
  无内嵌定时器需要 onClose 终止。

## D4 迁移核对:恰为连续 1..11,version 10 字节一致,11 为前向扩展

- 连续性:BASE_MIGRATIONS 恰为 version 1..11 各一条;`applyMigrations` 自身强制
  「连续且自 1 开始」,合并不触碰该守卫。
- 字节一致:以 `git show a177e96:...schema.ts` 与合并树对 version 10(job_queue)块逐字节
  比较(`cmp`)——完全一致;sha256 历史守卫(`schema_migrations.sha256`)对该结论双重兜底。
- 迁移 11(workflow_engine)SQL 要点:仅 7 条 `ALTER TABLE ... ADD COLUMN`,作用于迁移 1 已
  建的 `workflow_runs`/`workflow_steps`——`frozen_json`、`frozen_sha256`、`timeout_ms`、
  `output_json`、`error`、`skip_reason` 均为可空列;`depends_on_json` 为 `NOT NULL DEFAULT
  '[]'`(带默认,非空表安全);不触 1..10 任何字节,不建新表,不加无默认 NOT NULL 列。
- EXPECTED_TABLES:无需扩充——迁移 11 不建新表,`jobs`/`job_attempts`/
  `workflow_definitions`/`workflow_runs`/`workflow_steps` 已在列表内。

## D5 规格校准偏离:两能力规格较 Gate A delta 草案 +3 条需求

- Gate A 草案 job-queue 7 条 / workflow-engine 5 条;实写 8 + 7=15 条。新增 3 条均按实读代码
  补齐核心行为面、措辞不与草案冲突:
  1. job-queue「审批等待挂起与恢复」:`JobRepository.markAwaitingApproval`/`approve`/领取复用
     未关闭尝试行(jobs.ts:327-344、211-219)是队列级行为,草案漏列。
  2. workflow-engine「运行冻结定义字节」:`createRun` 冻结 `frozen_json`/`frozen_sha256`
     (workflows.ts:169-202)是 WB-013 的差异化保证,草案仅在注释层提及。
  3. workflow-engine「步骤推进依 DAG 就绪序」:`readySteps`/`readyStepKeys` 的依赖就绪判定与
     skip 视同完成(workflows.ts:419-425、workflow-schema.ts)是状态机推进的前提规则。
- 草案其余 12 条全部保留,场景按实读路由/状态机/错误映射逐条校准(如门禁批准在代码中直接
  结算步骤为 succeeded——「人的批准就是门禁的工作」,场景按此措辞)。

## D6 pin 更新:只加强不削弱

- `test/specs.test.mjs`:capabilities 断言 7→9(增 `workbench-job-queue-runtime`、
  `workbench-workflow-engine`);archivedIds 增 `REQ-4`(组结构 ["ADDED"],15 条需求合并单组,
  对称 REQ-1 先例);requirementCounts 新增断言:job-queue=8、workflow-engine=7。既有断言一行
  未动。

## D7 web 零回归:导航以实读为准

- `workbench/apps/web/src/routes.ts` 在 main 与 #84 两侧字节一致:导航含 `/workflows`(工作流
  中心,WB-013)入口,与 main 既有六入口(projects/requirements/workflows/runs/integration/
  settings)共存;无独立 `/jobs` 导航入口——jobs 页面以 `JobsPanel` 形式挂载于 `/runs`
  (执行监控)页(`App.tsx:108`,与 `WorkflowRunsPanel` 纵向并列)。shell e2e 六页导航+深链
  +暗色主题用例全数保留并实跑。

## D8 e2e 隔离夹具(工单隐患 6 的核实结论)

- `workbench/e2e/real-jobs.spec.ts`:beforeAll 自建 `mkdtemp('workbench-jobs-*')` 临时数据目录,
  在空闲端口拉起专用 API 进程 + 专用 Worker 进程(`WORKBENCH_WORKER_POLL_MS=200`),
  afterAll SIGTERM 收尾;不经 playwright.config 的共享 webServer(3000)。
- `workbench/e2e/real-workflow.spec.ts`:同构,`mkdtemp('workbench-wf-*')`。
- 结论:两文件各自完全隔离的 SQLite 库与进程,JobRepository 项目级互斥无共享夹具串扰可能;
  main 侧其余 e2e 用 shell spec 的隔离 WORKBENCH_DATA_DIR 路径,互不影响。

## D9 构建残留不入库

- 合并后 worktree 无 worker/dist、database/dist、test-results、playwright-report、node_modules
  等 untracked 产物;`git status --short` 除暂存合并外无 `??` 行。新增文件均以显式路径
  `git add`。

## D10 本体验收缺口(如实声明,不补)

以下属 WB-012/013 本体验收范围,本次重落不补(工单范围裁定「只做让 #84 成立并合并」):

1. Worker 仅注册演示 `workbench.echo` 与 `workflow.advance` 两类 handler;真实执行阶段
   (intake/design/review/pr_evidence 等委托执行器)落地前,协调类步骤以「记录即交付」自洽。
2. `workflow.advance` 的 code/test 步骤以直接 argv 执行冻结模板命令(无 shell);无独立
   工作区隔离(工作树 delegate 为 CP4 接缝,未落地)。
3. 作业可见性无每项目权限过滤(列表按 projectId 过滤但由调用方自报);无重试策略配置化。
4. workflow 推进单轮预算 50 步;超长 DAG 依赖多轮推进收敛,无每轮预算配置。
5. WB-012/013 的生产 Gate B/C 验收(双进程并发压测、崩溃恢复演练)未执行,#16/#17 保持开放。

## D11 验证口径

- 全部验证在合并后、未提交态(worktree `/…/.hulane/worktrees/REQ-4`)实跑:workbench
  `npm ci` 后 lint/typecheck/build/test,Playwright e2e `--retries=0`,根 `npm test`(pin)与
  `check:syntax`;各 workspace 数字见实现报告。version-10 旧库升级路径未低成本构造,如实标未跑
  (fresh 库路径由 database 测试的隔离库覆盖;sha256 守卫保证旧库升 11 时 1..10 校验失败即拒)。
- 返工第 2 轮(2026-12-03)补齐:上句「未跑」为当时的如实记录;本切片已补提交升级测试
  `workbench/packages/database/test/workflow-engine-upgrade.spec.ts` › `a version-10 database
  gains the engine columns on the next start…`,v10→11 路径由该测试钉住(slice(0,10) 建库 →
  下次启动仅追加迁移 11 `{11, workflow_engine}`,既有 scaffold 步骤经列 DEFAULT 读到
  `depends_on_json` = '[]',两张 ALTER 表可插入引擎行,verifySchema 通过)。破坏验证:临时删去
  迁移 11 的 `frozen_sha256` ALTER,该测试即红;还原后 database 包 107/107(106 旧 + 1 新)。
  上条 SESSION_HANDOFF 同名行的「constructed and verified」过度声明一并更正为引用本测试。
