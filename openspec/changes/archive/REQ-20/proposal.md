# REQ-20 提案 — WB-023 跨服务契约测试：Integration Test Runner 与 REQ-001 E2E 套件

工单 REQ-20（GitHub Issue #121），需求源 Issue #27（M5 P1）。前置 WB-016–020 均已交付。Gate A 已批：
审批包见 Issue #121 评论 7515911790（需求 + Planner 摘要 + 裁决 D1–D7 + spec delta 全文 + 页面设计，
全文经 `gh api repos/hutong236/hulane-opencode/issues/comments/7515911790` 逐字取回并以包原文为准）。
实现分支 `feat/integration-test-runner`（基于 origin/main `a8f40c8`）；归档目录 = archive 实查
max+1（实查最大 REQ-19 → REQ-20），本单工单号恰同为 20 属巧合，映射记 decisions.md D5。
页面设计 PAGE_DESIGN=true 走完 3 轮设计循环（第 3 轮 9/10 passed），原型
`.hulane/designs/REQ-20.html`，面板按原型实现（D7）。

## What（做什么）

- **examples v2（D1 隐含范围）**：CMDB 增 `POST /api/assets`（environment 必填、未知值 400）+ GET
  可读；Automation `POST /api/runs` 增 environment（job 与 env 不一致 409 且不记 run，一致 201）；
  Monitoring `GET /api/events|alerts?environment=` 精确过滤 + 未知 env 400；种子数据带 environment；
  契约 `contracts/req-001.json` 升 exampleVersion=2/status closed/移除 knownGap；wb-021 回归钉死
  断言有意翻转（D2，同 CP 同 commit）。
- **迁移 18**（纯追加）：`test_runs`（版本四元组 + transport in-process|compose 预留 + 计数 + 报告
  路径与 sha256 + CHECK running⇔finished_at NULL）与 `test_run_cases`（服务归属 + CHECK
  failed⇔error NOT NULL + UNIQUE(run_id,case_id)）+ 部分唯一索引 `ux_test_runs_active` 挡并发。
- **Runner**：launcher 进程内直起三服务（`app.listen({host:'127.0.0.1',port:0})` ephemeral 端口，
  finally close 零残留，boot 后 POST /api/fixtures/reset；D3 不走 compose）；故障注入 seam
  strip-environment（Fastify onSend 剥字段）/corrupt-schema（构建前改 schema 常量并恢复）；12 用例
  机判执行（fetch 真实 HTTP + AbortSignal 超时，case 10s/请求 5s，超时记 failed 继续）；报告写盘
  `<dataDirectory>/test-reports/<runId>/junit.xml + report.json`（D6，sha256 入库，通用
  `<testsuites>` 结构无新增依赖）；套件声明 `suites/req-001.ts`（suiteId/suiteVersion v3/12 用例，
  覆盖三条链路 + 跨服务 AC4 + 负向：未知 env 400/409/缺字段拒绝）。
- **路由**：POST /api/test-runs（启动：校验→建行 running→setImmediate 异步执行；同套件 running 409；
  workbench HEAD SHA 经 runGit rev-parse fail-closed，拿不到拒绝启动）、GET /api/test-runs（列表含
  计数）、GET /api/test-runs/:id（明细含 case 行）、GET /api/test-runs/:id/report/junit.xml|report.json
  （读盘 + sha256 回验）。错误映射 400/404/409，无凭据。
- **Web**：client.ts 严格 decoder（run/case 逐字段校验，cases 归属 run、case_id 唯一、failed⇒error）
  + 请求函数；新 `IntegrationTestsPanel.tsx` 按已批准原型实现（套件条 + 运行触发 + run 列表微条 +
  最新失败 run 默认展开 + 失败定位 Alert + 409 警告 + 错误重试态），App.tsx /integration 挂载
  （替换占位，不新增路由）。
- **规格层**：新能力 `workbench-integration-test-runner`（ADDED 4R/9S），delta→主规格合并随本 PR
  完成；决策史落 `openspec/changes/archive/REQ-20/`。

## Why（为什么）

M5 的第一块是"跨服务契约验证"：REQ-001 环境闭环在 examples v1 是有意留白的契约目标，工作台一直
缺一个不靠 LLM 主观判断、用真实 HTTP 与机判校验证明三服务链路真实可用的入口。本件把验证锚定在
四元组版本钉死（suite 快照/代码 SHA/契约 sha256/服务 schemaVersion）+ 真实 socket 驱动 + 按服务
归属的失败标注上：服务起不来是 failed 不是 skip，接口不匹配是 failed 不是"看起来对"，重复启动是
409 不是竞态，报告落盘可追溯。这是需求源 #27（M5 P1）的交付物：Integration Test Runner、REQ-001
E2E 套件与结果 API。

## 非目标

不写生产密钥、不真实部署、不触碰 jobs/workflows/scheduler/recovery/environments 既有行为、Gate B/C
与生产验收 Issue #3 不在本项；不把 Runner 挂上 jobs 队列（D4：强绑 project_id/worker 域）；不为
transport=compose 提供行为（D3：字段预留枚举）。

## 影响面

`workbench/examples/{cmdb,automation,monitoring}/src/{app,schema,seed}.ts`、
`workbench/examples/{cmdb,automation,monitoring}/test/*.spec.ts`、`workbench/examples/contracts/req-001.json`、
`workbench/examples/README.md`、`workbench/packages/database/src/{schema,test-runs,storage,index}.ts`、
`workbench/packages/database/test/test-runs-upgrade.spec.ts(新)`、
`workbench/apps/api/src/integration-tests/{launcher,runner,reporter}.ts(新)`、
`workbench/apps/api/src/integration-tests/suites/req-001.ts(新)`、`workbench/apps/api/src/test-runs.ts(新)`、
`workbench/apps/api/src/{app,test-runs 依赖}`、`workbench/apps/api/test/{wb-021-examples,test-runs}.spec.ts`、
`workbench/apps/web/src/api/client.ts`、`workbench/apps/web/src/components/IntegrationTestsPanel.tsx(新)`、
`workbench/apps/web/src/{App.tsx,style.css}`、`workbench/apps/web/test/integration-client.spec.ts(新)`、
`openspec/specs/workbench-integration-test-runner/spec.md(新)`、
`openspec/changes/archive/REQ-20/{proposal,delta,decisions}.md(新)`、`test/specs.test.mjs`、
`docs/SESSION_HANDOFF.md`。
