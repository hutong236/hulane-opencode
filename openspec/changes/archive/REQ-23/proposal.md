# REQ-31 提案 — WB-027 CP1 Workflow Schema 域与发布状态机(草稿隔离/发布级校验/版本指针/导入导出)

工单 REQ-31(GitHub Issue #143),需求源 Issue #31(WB-027,M6 P2)的 CP1 切片。前置
WB-013(#17)、WB-016(#20)均关闭;REQ-30 config-scan(已合并)为发布校验的环境事实来源。
Gate A 已批:审批包见 Issue #143 评论 7547148102(发布裁决 + 切片裁决 + 范围裁决 D1–D3 +
spec delta 全文 MODIFIED 1R/2S + ADDED 6R/12S,全文经
`gh api repos/hutong236/hulane-opencode/issues/comments/7547148102` 逐字取回并以包原文为准;
首版散文误写 17S,REQ-31 返工第 1 轮勘误,见 decisions.md R 节)。
实现分支 `feat/workflow-designer-schema`(基于 origin/main `ba39862`);归档目录 = archive
实查 max+1(实查最大 REQ-22 → REQ-23),工单号 31 与归档号 23 解耦,映射记 decisions.md D0。

## What(做什么)

- **迁移 20 `workflow_designer`(纯增三表,无 ALTER 无回填)**:`workflow_drafts`
  (id UUID pk、name、project_id nullable 引用 projects、document_json CHECK json_valid、
  revision CAS、actor、created_at、updated_at);`workflow_published`(name PK、definition_id
  REFERENCES workflow_definitions ON DELETE RESTRICT、published_at、actor)单一当前发布版本
  指针;`workflow_publish_events`(append-only:id、name、action CHECK ∈ draft_saved/published/
  rolled_back/imported/exported、detail_json 经既有 redactPayload 先例、actor、created_at,
  no-update/no-delete trigger 守护)。EXPECTED_TABLES 同步;升级 spec
  `workflow-designer-upgrade.spec.ts` 镜像 workflow-engine-upgrade 先例(slice(0,19) 库→20 幂等)。
- **STEP_KINDS 扩三类**:`agent`/`mcp`/`project_task` + per-kind payload 校验(具名 1–100
  字符;agent 的 instruction 沿用 1–20000 可选边界;project_task 具名 = 项目 slug 或 UUID 形状);
  既有九类全量报错先例保持。
- **发布级校验纯函数 `workflow-publish.ts`**:在既有校验之上追加——condition 的 skip_when.step
  引用存在性;agent/mcp 步骤具名条目须在注入的"环境事实"(已发现 agent 清单/mcp 清单)内、
  非 hulane-control、非 disabled;定义含 agent/mcp 步骤而环境事实不可用 → fail-closed 拒绝;
  多问题一次性全报;通过时附拓扑推进序。
- **仓库层 `workflow-designer.ts`**:草稿 CRUD(四种来源:空白/HULANE_DEV_TEMPLATE 复制/
  既有版本复制/导入信封;revision CAS 更新;删除)、publish 单事务 BEGIN IMMEDIATE
  (发布级校验→createDefinition 复用→指针 upsert→审计事件;同字节并发幂等 replay)、指针查询
  与回滚(仅移指针+CAS+审计)、导入(format/version/sha 校验,只进草稿)/导出、预览(校验结果+
  拓扑序,零副作用)。`workflow_definitions` 与 `workflow_runs` 零列改动、零 UPDATE 路径。
- **API 路由 `workflow-designer.ts` + app.ts 注册**:草稿 CRUD、publish、指针 get/rollback、
  export/import、preview。环境事实注入:publish/preview 时若有 project_id 则调 buildConfigScan
  组装发现清单;无 project_id 且含 agent/mcp 步骤 → fail-closed 400。错误映射 400(逐项)/404/
  409(CAS),无本地路径回显。
- **worker 零改动 + spec 用例**:workflow-advance.spec.ts 补 agent/mcp/project_task 推进走
  既有"无执行器即失败"分支(failStep 人可读原因、后继 pending、run failed)。
- **测试**:database `workflow-designer.spec.ts`(11 例)+ `workflow-designer-upgrade.spec.ts`;
  api `workflow-designer.spec.ts`(6 例);worker 补 1 例。
- **规格层**:spec_sync_required=true;单一能力 workbench-workflow-engine:R1 MODIFIED + 6 组
  ADDED(不建新目录,specs pin 20 能力精确断言不破坏);delta→主规格合并随本片完成;决策史落
  `openspec/changes/archive/REQ-23/`;`test/specs.test.mjs` pin 更新(workflow-engine 9→15、
  archivedIds+REQ-23);`docs/SESSION_HANDOFF.md` 顶部 checkpoint 条目。

## Why(为什么)

仓库已有"发布"语义:`createDefinition` 校验通过即落不可变版本,无 draft 概念。本方案不补
workflow_definitions 状态列,新增独立草稿存储:publish = 发布级校验(纯函数 + 环境事实注入)+
既有 createDefinition + 当前版本指针更新 + 审计,单事务完成。既有 9R 中"定义按版本不可变发布"
语义原样保留,冻结 run 不可触红线零风险。环境事实来自 REQ-30 的只读 config-scan,发布期把
"引用了不存在的 agent/MCP/受保护条目"从运行期意外变成发布期逐项拒绝。

## 非目标

CP2/CP3 内容(画布 UI、画布→steps 转换、新类型执行器接入、运行预览 UI、版本对比/回滚 UI、
导入导出 UI、按项目命名空间隔离)、Gate B/C 与生产验收 Issue #3。worker 执行器接入属 CP2,
本片规格只声明"无执行器即失败关闭"的既有行为。
