# REQ-51 提案 — C4 审计/设计器/会话删除(v24 迁移 + 三删除通道 + 前端三入口)

工单 REQ-51(GitHub Issue #183),需求源业主决策(2026-12-11)「全部资源可删」对最后两张触发器级
不可变审计表的收口。本票为高风险 Gate A:移除 config_write_events(配置审计链)与
workflow_publish_events(发布审计链)的全部不可变触发器并提供破坏性批量清理端点,此后全库零
触发器级不可变表;配置审计链清理后不可回溯,发布审计随已发布定义删除一并消失;恢复不可变需
新迁移加新裁决。授权链:Gate A 审批包见 Issue #183 评论 7653456298(2026-12-12,经
`gh api repos/hutong236/hulane-opencode/issues/183/comments` 只读取回并以包原文为准);
业主已 `/hulane_approve REQ-51` 显式批准(2026-12-13)。基线 50a6775(origin/main);
实现分支 `req-51-audit-designer-session-deletion`;归档号 REQ-51(工单号与归档目录同号)。
参照已合并的 REQ-47/49 实现:query-guards.ts actorGuard/beforeGuard、REQ-48 cleanup client
模式、projects.ts/requirements.ts 事务模式。

## What(做什么)

- **v24 迁移**(packages/database/src/schema.ts):`audit_tables_deletable`,纯
  `DROP TRIGGER IF EXISTS` ×4(workflow_publish_events / config_write_events 各 update/delete
  触发器对)——迁移注释与 PR 双留痕后果与不可逆性;无表重建、历史行字节不变;v23 迁移块一字
  不动(其 sha256 已钉扎 project-remote-url.spec.ts,本票哈希表追加 v24 行)。
- **配置审计清理**(config-audit.ts + config-draft.ts):仓储 `purgeProjectBefore(before)` 按
  `scope='project' AND created_at < ?` 计数删除;路由
  `DELETE /api/projects/:id/configuration/events?before=&actor=` → 200 `{deleted:n}`,
  actorGuard+beforeGuard 必填,对齐既有 GET events 路由的注册项目前置(400/404/409);
  global 行不在清理面;purge 不写审计行(方案 B,REQ-49 D7 口径),留痕=?actor= 访问日志
  与交付记录,清理后该区间不可回溯。
- **已发布定义删除**(workflow-designer.ts):仓储 `deletePublished(name, actor)`——事务内
  守卫(SELECT EXISTS workflow_runs JOIN workflow_definitions,任一 run 含终态命中即抛新
  `WorkflowPublishedReferencedError`,reason run_reference 携 run ids);通过后单 immediate
  事务三语句 publish_events(name)→published(name)→definitions(name) 三表清零;同名草稿与
  兄弟名称不动;删后同名可从 v1 全新发布;未知名称 false。路由
  `DELETE /api/workflows/designer/published/:name?actor=` → WORKFLOW_NAME 正则守卫 400;
  204/404/409 run_reference。
- **OpenCode 会话删除**(opencode-sessions.ts + opencode.ts):仓储 `forget(projectId,sessionId)`
  复合主键 DELETE;服务 `forgetSession` 先查持有 map,持有即 409 `server_holds_session`
  (删行会被 sessions() 读取复活),未持有删记录行 204/404;不新增 adapter 宿主删除面;
  opencode_servers 保持替换语义不加删除端点。
- **前端三入口**(apps/web):client.ts 追加 3 函数复用 REQ-48 cleanup 模式
  (purgeConfigAuditEvents→{deleted:n}、deletePublishedDefinition→204、
  deleteOpencodeSession→204),CLEANUP_REFUSALS 追加 run_reference/server_holds_session
  映射文案;ConfigManagementPanel 审计事件列表首次上面板(只读 GET)与「清理配置审计」批量
  按钮(before=当前时刻);WorkflowDesignerPanel 已发布行删除;OpenCodePanel 会话行与历史会话
  行删除;全部 ConfirmAction,错误走既有展示惯例,不回显本地路径,零新依赖。
- **测试**:packages/database 新增 audit-deletion.spec.ts(v23 前缀库旧世界红绿灯 → v24 升级
  正向断言 + 三仓储方法全套);workflow-designer-upgrade/config-audit-upgrade /immutable/
  断言双向拆分(前缀库留旧世界、全量库改写正向);13 件 database 钉扎 + worker opencode-run
  + e2e real-workspace 版本钉扎 23→24;apps/api 三 spec 扩展端点矩阵;前端
  execution-cleanup-client.spec.ts 追加 3 函数用例。
- **规格**:spec_sync_required=true,三 capability——workbench-config-management(1 MODIFIED,
  4 场景改写)/workbench-workflow-engine(1 MODIFIED 3 场景改写 + 1 ADDED 2 场景)/
  workbench-opencode-executor(purpose 展期收编 + 1 ADDED 2 场景)。批准 delta 逐字落
  archive 并合并进主 spec(MODIFIED 整块替换=正文与所列场景替换,delta 未提及的既有场景
  保留,REQ-49 先例)。

## Why(为什么)

C4 收口后全库零触发器级不可变表:两张审计表的行从"只增不减"转为"经受控删除通道可清"。
配置审计链清理后该区间不可回溯、发布审计随定义删除消失,均为业主 2026-12-11「全部资源可删」
裁决的既定后果,且业主已显式批准高风险 Gate A。规格依据见 Gate A 审批包与三 capability 的
delta 正文。

## 验收标准(Issue #183 body 10 条)

v24 迁移/钉扎清零/配置审计清理/已发布删除守卫/会话删除/前端三入口/双留痕/审计面不变/
spec 同步/dist 重建+CI 双绿。
