# REQ-21 提案 — WB-024 需求级验收 Domain:聚合报告、硬性不变量与返工入口

工单 REQ-21（GitHub Issue #123），需求源 Issue #28（M5 收尾件）。前置 WB-016–023 均已交付关闭
（迁移至 18）。Gate A 已批：审批包见 Issue #123 评论 7520089514（需求 + Planner 摘要 + 裁决 D1–D5 +
spec delta 全文 4R/9S，全文经 `gh api repos/hutong236/hulane-opencode/issues/comments/7520089514`
逐字取回并以包原文为准；包首"8S"为笔误，实际 9 场景，REQ-20 O1 同款勘误先例）。
实现分支 `feat/requirement-acceptance`（基于 origin/main `c308c22`，workbench 依赖已 npm ci）；
归档目录 = archive 实查 max+1（实查最大 REQ-20 → REQ-21），本单工单号恰同为 21 属巧合，
映射记 decisions.md D5。页面设计 PAGE_DESIGN 走满 3 轮设计循环（第 3 轮 6/10 收口，暴露原型暗色
P0——处置已批：原型暗色 CSS 缺陷不得照抄进实现，实现层强制 AntD ConfigProvider darkAlgorithm
真实 token），原型 `.hulane/designs/REQ-21.html`，布局结构/状态词汇/信息分级以原型与包为准。

## What（做什么）

- **迁移 19（纯追加）**：`requirement_acceptance_records`（UNIQUE(requirement_version_id) 一版本
  一条终局决策 [Q2/D2]、rejected⇔reason NOT NULL CHECK（recovery_operations 风格）、version_sha256
  64hex CHECK、report_id FK、revision CAS 列预留无 UPDATE 路径）+ `requirement_acceptance_reports`
  （report_json json_valid、report_sha256、invariants_json、不可 UPDATE/DELETE 触发器照
  requirement_versions 先例）+ `requirement_acceptance_events`（action CHECK
  accepted|rejected|rework_requested|rework_linked）+ 三索引 + EXPECTED_TABLES 追加；升级测试
  version-18→19 旧行不动，各迁移 pin（含 project-remote-url 发布校验和清单、e2e real-workspace
  user_version）随动。
- **repository**（packages/database/src/acceptance.ts 新 + storage/index 接线）：createDecision
  （BEGIN IMMEDIATE 事务内先查后插、UNIQUE 冲突→AcceptanceConflictError、evaluate 闭包在事务内
  逐项复验不变量、accepted 才受门槛约束）、getReport/listReports/listDecisions/findDecisionByVersion、
  recordEvent、linkRework（rework_requested + rework_linked 两事件一事务）。
- **服务+路由**（apps/api/src/acceptance.ts 新 + app.ts 注册在 registerEvidenceRoutes 之后）：收集层
  事务外（复用 EvidenceService 同一客户端池与 close 生命周期、subtasks.ofVersion、test-runs 查询、
  approvals 关联查询、requirements.versions、workbenchHeadSha 只读 Git seam）；不变量 INV-1…INV-4
  决策事务内复验（库级项重读，HEAD/证据冻结）、INV-5 仅报告呈现；路由 GET 预览（不落库）、
  GET overview、GET reports/:id、POST accept（expectedReportId 防绑旧报告）、POST reject（原因必填，
  任何时刻可用）、POST rework-link；错误映射 400/404/409 逐项原因，无凭据。
- **Web**：client.ts 严格 decoder（report/record/reportMeta/event 逐字段校验、event 归属 record 校验、
  evidence 行复用 WB-020 decoder）+ 请求函数；新 `AcceptancePanel.tsx` 挂 Requirements 详情
  （EvidencePanel 之下，不新增路由）：报告头四元组 → INV 清单（pass/fail/仅呈现 + 原因，失败项
  红底竖条）→ 三项目证据分区（交付 Tag/PR/meta/提交/测试明细钻取）→ 操作区（accept 禁用来自
  payload + aria-disabled/describedby + "后端规则禁止验收,置灰仅为呈现"、驳回原因必填、冻结态
  单行说明 + "复制 V{n} 为新草稿"可见返工入口）→ 报告版本历史 + 快照查看；全部颜色走 antd
  token/darkAlgorithm 与既有 style.css 令牌翻转（禁抄原型暗色 CSS）；@media print 隐藏操作区、
  强制展开明细。
- **规格层**：新能力 `workbench-requirement-acceptance`（ADDED 4R/9S），delta→主规格合并随本 PR
  完成；决策史落 `openspec/changes/archive/REQ-21/`。

## Why（为什么）

M5 的收尾件是需求级可审计闭环：此前每个域各有事实（工作区交付、集成测试、审批、子任务），但
没有任何一处把它们汇成一份需求级证据、以硬性服务端不变量挡住"带病标记 accepted"。本件把验收
锚定在版本（version_sha256）+ 不可变快照 + 事务内复验上：必要子任务未排队、Gate 未决、测试过期
或失败、PR 未合并都不得通过；驳回与返工全程审计可追溯（D2：重议须出新版本）。这是需求源 #28
的交付物：验收 Domain、报告 UI/API、JSON 导出与证据校验测试。

## 非目标

不真实合并/推送 PR、不做 OS 沙盒、Gate B/C hulane 侧语义不动、生产验收 Issue #3 不在本项、
不改 suites/req-001.ts、不推进 requirements.status（D4，归档走既有转换）、不补 workbench 自身
e2e（D5，api/web/database 层覆盖）、返工不做 WB-008 新子任务（UNIQUE 禁止同版本同项目第二条）。

## 影响面

`workbench/packages/database/src/{schema,acceptance,storage,index}.ts`、
`workbench/packages/database/test/{acceptance-upgrade,acceptance}.spec.ts(新)`、
`workbench/packages/database/test/{test-runs-upgrade,scheduler-upgrade,crash-recovery-upgrade,
workspace-upgrade,workflow-engine-upgrade,execution-events,approval-center,cross-project-dag-upgrade,
project-remote-url}.spec.ts(迁移 pin 随动)`、`workbench/e2e/real-workspace.spec.ts(user_version 19)`、
`workbench/apps/api/src/{acceptance,app}.ts`、`workbench/apps/api/test/acceptance.spec.ts(新)`、
`workbench/apps/web/src/api/client.ts`、`workbench/apps/web/src/components/AcceptancePanel.tsx(新)`、
`workbench/apps/web/src/components/Requirements.tsx`、`workbench/apps/web/src/style.css`、
`workbench/apps/web/test/acceptance-client.spec.ts(新)`、
`openspec/specs/workbench-requirement-acceptance/spec.md(新)`、
`openspec/changes/archive/REQ-21/{proposal,delta,decisions}.md(新)`、`test/specs.test.mjs`、
`docs/SESSION_HANDOFF.md`。
