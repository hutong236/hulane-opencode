# REQ-19 提案 — WB-020 多仓库代码证据聚合：Git Diff API 与跨仓库审查 UI

工单 REQ-19（GitHub Issue #119），需求源 Issue #24（M4 P0，M4 收尾件）。前置 WB-017（#21）、
WB-018（#22）、WB-019（REQ-17）均已交付。Gate A 已批：审批包见 Issue #119 评论
7511425512（REST ID，node_id IC_kwDOVpcFtc8AAAABv7dB6A，经 `gh api` 实查同一条）；
需求 + Planner 摘要 + 裁决 D1–D4 + spec delta 全文 + 测试计划 + AC1–AC9，全文经
`gh issue view 119 --repo hutong236/hulane-opencode --json comments` 逐字取回并以包原文为准。
实现分支 `feat/code-evidence`（基于 origin/main `fcb635d0`）；归档目录 = archive 实查
max+1（实查最大 REQ-18 → REQ-19），本单工单号恰同为 19 属巧合，映射记 decisions.md D5。

## What（做什么）

在一个需求页面核对所有项目真实代码变更，不把模型文字当 Git 交付证据：

- **聚合纯函数**（`workbench/apps/api/src/evidence.ts`）：只读 git 读取封装，复用
  `repository-status.ts` 的 runGit 安全模式（剥 GIT_* env、禁 hooks/fsmonitor、超时、非 shell）；
  读 rev-parse / status --porcelain / merge-base --is-ancestor / diff --shortstat / --numstat / log /
  remote（经 `redactRemoteUrl` 先例）；内存缓存键 =（worktree_path, base_sha, head_sha, upstream_tip,
  dirty），任一变化重算；响应携带 collected_at 与各维度 fresh_at。纯只读红线：任何路径不得
  commit/merge/push，不得调用 markCheck/写审计。
- **PR 维度**：经 HulaneMcpClient（`packages/hulane-adapter`，fake 经 command 注入）调只读
  `hulane_status(refresh_from_github=true)`；有界超时；超时/不可达降级 pr=unknown+原因（HTTP 200）；
  工单无 pr_number → "无 PR"；两者字段可区分；ci_failed 仅工单 pr_checks=failed 时标注；
  工单状态映射 pr_opened/pr_merged（merged_sha/done）。
- **路由**：`GET /api/evidence/work-items/:workItemId`、`GET /api/evidence/projects/:projectId`、
  `GET /api/evidence/requirements/:requirementId?projectId=`——严格入参校验，400/404 映射，无凭据、
  remote redact，operator 面回显完整 worktree 路径（D3）；run 关联字段（可命中
  /api/runs/:runId/events）；无映射行的 preparing 工作区显示未准备，不虚构证据。
- **Web**：client.ts 追加严格 decoder + 请求函数；新 `EvidencePanel.tsx`（项目 Select + 状态 Tag +
  展开 diff 明细 + run 关联链接），折叠挂入需求详情 Modal（不新增路由）；纯 React 文本渲染。
- **测试**：api 九案（三仓库/五态/降级/缓存失效/变基标注/HEAD 失配/400-404/redact/run 关联）、
  web decoder + 面板渲染、e2e `real-evidence.spec.ts`（真实双进程 + 临时三仓库夹具；真实 MCP 轨道
  双门禁 skip）。
- **规格层**：新能力 `workbench-code-evidence`（ADDED 5R/9S），delta→主规格合并随本 PR 完成；
  决策史随 PR 落 `openspec/changes/archive/REQ-19/`。

## Why（为什么）

M4 的交付核对一直缺"Git 事实"一环：工单状态、模型文字与数据库陈值都可能说"做完了"，但没有一个
视图回答"各仓库 worktree 里到底改了什么、推没推、PR 开没开、CI 挂没挂"。本件把核对锚定在
Git/GitHub 事实上：只读聚合器只算不写（避免页面轮询刷工作区审计/降级行），PR 事实只走
hulane-control 只读通道且未知如实降级，证据不一致（行 head 失配、变基）两侧数值同时呈现不静默择一，
无 upstream 如实显示未推送。这是 M4 收尾件（需求源 #24，P0）。

## 非目标

不代提交/合并/推送；不做 OS 沙盒；不改 Hulane 状态机与 state.json；不直连 gh CLI（PR 事实只走
hulane-control）；零迁移（work_item_workspaces 行已是持久事实，默认方案成立，未发现必须建表的验收
缺口）；Gate B/C 与生产验收 Issue #3 不在本项。

## 影响面

`workbench/apps/api/src/{evidence.ts(新),app.ts}`、`workbench/apps/web/src/api/client.ts`、
`workbench/apps/web/src/components/{EvidencePanel.tsx(新),Requirements.tsx}`、
`workbench/apps/api/test/evidence.spec.ts(新)`、`workbench/apps/web/test/evidence-client.spec.ts(新)`、
`workbench/e2e/real-evidence.spec.ts(新)`、`workbench/packages/hulane-adapter/test/fake-hulane.mjs`
（只读 overlay，向后兼容）、`openspec/specs/workbench-code-evidence/spec.md(新)`、
`openspec/changes/archive/REQ-19/{proposal,delta,decisions}.md(新)`、`test/specs.test.mjs`、
`docs/SESSION_HANDOFF.md`。
