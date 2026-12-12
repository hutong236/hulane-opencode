# REQ-49 提案 — 需求域删除纯后端(C3:v23 迁移 + 需求/分析/工作项三删除通道)

工单 REQ-49(GitHub Issue #179),需求源业主决策(2026-12-11):全部资源可删。本票为需求域删除
纯后端(前端入口随 C3b 另票),参照 REQ-47 已合并实现(jobs/workflows 的 delete 方法风格、
query-guards actorGuard、projects.delete 事务模式)。授权链:Gate A 审批包见 Issue #179 评论
7652138569(2026-12-12,经
`gh api repos/hutong236/hulane-opencode/issues/179/comments` 只读取回并以包原文为准)。
基线 1ba51fb(origin/main);实现分支 `req-49-requirement-deletion`;归档号 REQ-49
(工单号与归档目录同号;REQ-48 已被 C2b 占用,归档号按批复修正为 REQ-49)。

## What(做什么)

- **v23 迁移**(packages/database/src/schema.ts):`requirement_domain_deletable`,纯
  `DROP TRIGGER IF EXISTS` ×4(requirement_versions / requirement_acceptance_reports 的
  no-update/no-delete)——业主决策放弃两表触发器级不可变,PR 与迁移注释双留痕;
  workflow_publish_events / config_write_events 触发器归 C4 本迁移不动;仓储层仍无 UPDATE 路径;
  历史行字节不变;无表重建无回填;不可逆(恢复需手工重建触发器)。
- **需求整删 = 方案 B 执行域边界 409**(Gate A 确认):仅 archived 终态可删,非终态
  409(reason requirement_status);任一版本被 work_items 或 scheduler_tasks 引用即
  409(reason execution_domain,双查 fail-closed);通过守卫后单 immediate 事务子表先行
  十语句清需求域:验收事件→验收记录→验收报告→子任务→派发→工单链接→影响分析→版本 diff→
  版本行→需求行,执行域零触碰,不触碰文件系统。
- **work_items 真 DELETE**(新 execution-work-items.ts):三执行态守卫
  (未移除工作区行 workspace_active / 活跃调度 scheduler_active / 非终态运行 run_active)→
  单事务八语句子表先行:恢复发现(四指针圈定)→调度行→工作区行(含 removed 历史)→审批→
  绑定作业→终态运行→双边依赖边→工作项行;磁盘 worktree 不触碰(D8 对齐);
  被依赖项删除清入边(projects.delete 先例)。
- **impact 分析本体 DELETE**(impact-analyses.ts deleteAnalysis):候选随 CASCADE;
  子任务绑定 409(reason subtask_binding);删后同版本可重分析得全新规则候选。
- **API 路由**(apps/api/src):requirements.ts / impact.ts / work-item-dag.ts 各增一个
  DELETE 端点,`?actor=` actorGuard 必填,204/400/404/409 矩阵,409 带 reason 字段,
  重复删 404,畸形 id/actor 400。
- **测试**:packages/database 新增 requirement-deletion.spec.ts(v23 升级 + 需求整删全套 +
  impact 删除)与 execution-work-items.spec.ts(三守卫 + 终态残留清空 + 双边边 + 隔离);
  九个既有钉扎 spec 更新至 v23;apps/api requirements/impact/work-item-dag 三 spec 扩展
  端点矩阵用例。
- **规格**:spec_sync_required=true,三 capability——workbench-requirement-registry(新,
  2 ADDED)/ workbench-requirement-acceptance(2 MODIFIED)/ workbench-cross-project-dag
  (1 MODIFIED + 1 ADDED)。批准 delta 逐字落 archive 并合并进主 spec(本目录 specs/ 与
  openspec/specs/ 对应文件)。

## Why(为什么)

C3 需求域此前无删除通道:需求、版本、验收报表带触发器级不可变,行只增不减;业主
2026-12-11 决策全部资源可删后,需求域必须与 REQ-47 执行域同样获得受控删除通道,且不得
绕过执行域边界(queued 子任务必然已建 work_items,删除需求前必须先清执行域)。规格依据见
Gate A 审批包与三 capability 的 delta 正文。

## 验收标准(Issue #179 body 12 条)

迁移落地/dist 四条 DROP TRIGGER/升级字节不变/409 矩阵/13 表清零/queued 场景/幂等 404/
work_items 三守卫+清空/双边边+快照/impact 级联+重分析/既有测试清单更新/specs.test.mjs
四处钉扎同 commit。
