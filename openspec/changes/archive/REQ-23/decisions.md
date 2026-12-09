# REQ-23 决策史(工单 REQ-31 / WB-027 CP1 Workflow Schema 域与发布状态机)

裁决来源:Gate A 审批包(Issue #143 评论 7547148102,2026-12-09,经
`gh api repos/hutong236/hulane-opencode/issues/comments/7547148102` 逐字取回,以包原文为准)。
delta 计数勘误(REQ-31 返工第 1 轮,Tester#1 判 failed 后如实更正):MODIFIED 1R/2S +
ADDED 6R/12S(逐组 2+4+1+2+1+2),合计 14S。首版散文误写「ADDED 6R/17S、包首与正文计数
一致、无笔误需更正」——该断言不成立,系本档案首版笔误,非包文问题;包首无场景数断言,
`delta.md` 为 Gate A 包逐字记录,一字未动。

## D0 工单号与归档目录号解耦

实查 `openspec/changes/archive/` max = REQ-22(REQ-30/WB-026 CP1 占用),本单落位 max+1 =
**REQ-23**;工单号 REQ-31 与归档目录号解耦的既有规则照旧(REQ-22 先例)。

## D1 CP1 无 UI,CP2 画布页回退通用不变量(转录)

无 `docs/frontend-ui-guidelines.md`:CP1 本就无 UI;CP2 画布页回退通用不变量(antd 组件、
令牌色、明暗主题、可达性基线)。本片零 web 改动,worker 零改动。

## D2 命名全局唯一不变,草稿 project_id 仅用于环境发现(转录)

工作流命名保持全局唯一(既有 definitions name 唯一语义不变);草稿可选绑定 project_id 仅用于
环境发现,不做按项目命名空间隔离(影响唯一性约束的方案留 CP2 前裁决)。实现照此:
`workflow_drafts.project_id` 为 nullable 引用,仅作为 publish/preview 时 buildConfigScan 的
定位输入;草稿表不加 name 唯一约束,唯一性语义完全留在 `workflow_definitions(name,version)`。

## D3 三类 kind 命名与 payload 契约(转录 + 实现层补充)

agent/mcp/project_task 三类 kind 命名与 payload 契约按 Planner 草案确认(具名 1–100 字符;
agent instruction 沿用 1–20000 边界)。实现层补充裁决(不与包冲突,照实读裁决):

- **具名字段名**:`agent` 步骤 payload 键为 `agent`,`mcp` 步骤为 `server`(与审批包
  "agent 步骤具名的 agent 与 mcp 步骤具名的 server" 措辞一致)。
- **project_task 具名形状**:按实读 `projects` 表(app.ts:72 注册校验 slug
  `/^[a-z0-9][a-z0-9-]{1,63}$/`,id 为 UUID),具名接受**项目 slug 或 UUID** 两形状,记
  `isProjectNameShape`;是否/如何在发布期核验该项目存在于目标环境的注册清单属 CP2 执行器
  接入,本片不注入 project 清单环境事实。
- **agent instruction 可选**:沿用 DELEGATE_STEP_KINDS 先例——缺失合法,存在时须为 1–20000
  字符非空白文本(包文"沿用 1–20000 边界"即此义)。

## D4 发布失败审计与重放事件(实现层)

发布级校验拒绝时零落行(无定义行、无指针变更、无 published 事件,逐项错误上抛);同字节重放
(并发串行化后的第二者)`createDefinition` 返回既有定义,指针幂等 upsert,审计追加
`published` 事件且 `detail.replayed=true`——恰一版本可由事件流核验。回滚为指针 CAS
(`WHERE name=? AND definition_id=?`),拒绝过期视角,绝不覆盖并发移动。

## D5 预览与发布的 fail-closed 映射差异(实现层)

预览为只读接口,恒 200 并返回完整校验结果(含环境事实缺失的 fail-closed 逐项错误与空拓扑序),
与"预览=校验结果+推进序"的 delta 语义一致;发布为写路径,同一情形映射 400 逐项错误且零落行。
补充:发布请求携带 project_id 但项目未注册或仓库不可读时,与"未提供 project_id"同样按
fail-closed 处理(环境事实不可用→拒绝),不区分回 404——避免借错误码差异探测项目注册状态,
且"不降级放行"优先于错误码细分。

## D6 事件 append-only 的强制方式(实现层)

`workflow_publish_events` 以 no-update/no-delete trigger 守护(requirement_acceptance_reports
先例),替代仅靠仓储层纪律;detail_json 写入前过 `redactPayload`(WB-014 先例),审计链不含
凭据,本地路径不入库(API 层错误映射不回显 repo_root)。

## D7 信封契约(实现层)

信封 `format = 'hulane.workflow-envelope'`、`version = 1`、`name`、`document`、
`document_sha256`(canonical JSON 的 sha256,与 `workflow_definitions.schema_sha256` 同源)。
导入校验 format 与 version(未知即拒)、name 格式、document 形状与 sha 一致性;发布仍需显式
publish 动作,导入永不直接落定义行。round-trip 验收(导出→导入→发布 canonical sha256 相等)
由测试锁定。

## D8 发布名称契约

草稿与发布的 name 沿用既有 `createDefinition` 契约(2–64 小写字母/数字/连字符/下划线),
草稿创建期即校验,避免发布期才发现命名非法;D2 的全局唯一语义不受影响。

## R 返工记录(REQ-31 返工第 1 轮,2026-12-09)

Tester#1 判 VERDICT=failed(单点实现回归 + 文档口径问题),本轮逐项返工并如实记录:

- **R1 实现修复(e2e 迁移钉住漏同步)**:`workbench/e2e/real-workspace.spec.ts:236,241`
  迁移钉住与注释 19→20(迁移 20 = `workflow_designer`,WB-027 CP1;迁移 20 落位后
  `user_version` 实收 20)。全树唯一残留的 19 钉住,返工后 grep 复核零残留。修复后实跑
  `npx playwright test e2e/real-workspace.spec.ts --retries=0` 绿 ×2。
- **R2 场景计数散文勘误**:delta 实际 ADDED 6R/12S(逐组 2+4+1+2+1+2)+ R1 MODIFIED 2S,
  合计 14S。首版散文误写 17S,四处修正:①proposal.md;②本文件首段勘误(更正计数并删去
  不成立的"包首与正文计数一致、无笔误需更正"断言,如实记为首版笔误);③
  `test/specs.test.mjs` REQ-23 注释(场景共十四个 = ADDED 12 + R1 MODIFIED 2);④
  `docs/SESSION_HANDOFF.md` 沿用的 17S。`delta.md` 一字未动(逐字 Gate A 包记录,包首无
  场景数断言)。
- **R3 known limits 补录(Reviewer#1 未声明隐患,与 handoff known limits ⑥⑦⑧ 同文)**:
  1. 绑定草稿的项目删除:`workflow_drafts.project_id ON DELETE RESTRICT`(schema.ts)而
     projects 删除事务(projects.ts delete)未纳入草稿清理——经 `DELETE /api/projects/:id`
     删除带绑定草稿的项目将 500(事务回滚,fail-closed 无损,无数据破坏);正式修复留
     独立后续单,本片如实声明。
  2. 指针的 CP1 消费者缺位:`workflow_published` 指针在 CP1 无启动面消费者(worker
     scheduler.ts dispatchBinding 的 Hulane 模板直写 `createDefinition`,不产指针行,
     `publishedPointer('hulane-dev')` 恒 null);ADDED 条文"启动面缺省选用指针版本"的
     接线属 CP2。
  3. 删除草稿无审计事件(action 枚举无 draft_deleted,包未要求,记录备查);环境事实在
     事务外采集的窄 TOCTOU 窗口(只读发现,影响极小);parseFrontmatter 宽容子集与全局根
     软链接跟随未入 limits。
- **R4 顺带如实记录(不改行为)**:`workbench/e2e/shell.spec.ts` 的 strict mode 失败已在
  基线 `ba39862` 复现,属既有间歇失败(pre_existing),与本单零关联,记录供后续单独处理;
  返工轮实跑 3 次均 5/5 绿(间歇失败未复现,定性不变)。返工实跑数字:real-workspace
  --retries=0 绿 ×2(5 passed/1 skipped/0 failed,7.8s 与 7.0s,skipped 为双门控 MCP+CLI
  用例);`test/specs.test.mjs` 8/8。
