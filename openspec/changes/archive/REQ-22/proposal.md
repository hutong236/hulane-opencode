# REQ-30 提案 — WB-026 CP1 只读配置发现(Skills/Commands/Agents/MCP 与受保护策略标记)

工单 REQ-30(GitHub Issue #141),需求源 Issue #30(M6 P1)的 CP1 切片。前置 WB-011(#15)、
WB-025(#29)均已关闭。Gate A 已批:审批包见 Issue #141 评论 7546135899(切片裁决 +
范围裁决 D1–D5 + spec delta 全文 6R/13S,全文经
`gh api repos/hutong236/hulane-opencode/issues/comments/7546135899` 逐字取回并以包原文为准)。
实现分支 `feat/config-scan`(基于 origin/main `131c6ec`);归档目录 = archive 实查 max+1
(实查最大 REQ-21 → REQ-22),工单号 30 与归档号 22 解耦,映射记 decisions.md D0。

## What(做什么)

- **`workbench/apps/api/src/config-scan.ts`(新)**:`buildConfigScan(projectId, repoRoot, options)`
  组合既有 `buildModelCatalog`(WB-025)与 `inspectHulane`(WB-011)产出,组合调用不修改两模块;
  叠加本片自有发现:`.opencode/{agents,commands,skills}` 产物清单(agent/command frontmatter
  权限规则逐条解析)、`opencode.json` 的 `mcp.servers` 全量条目(type/disabled/命令形状,命令只出
  形状不出 argv 值)、全局来源存在性、受保护策略评估(复用 hulane-diagnostics.ts:171-181 语义:
  deny 缺失/削弱/shell-ask 缺失 → error,基线齐备 → ok)、hulane-control 与安装器基线对照
  (ok/conflict/disabled/missing)、remote 条目显著标记、shell 通配 allow 高危标记。
  检查码统一 `cfg.*` 命名空间、checks 结构 {code,level,message},严格 decoder,扫描零写入。
- **只读路由**:`GET /api/projects/:id/configuration/artifacts`,与既有 configuration/catalog、
  hulane* 族共存;错误路径 400(非法 UUID)/404(未知项目)/409(仓库不可用),固定原因,
  无本地路径/stderr 回显;`app.ts` 注册。
- **Web**:`client.ts` 请求函数 + 严格 decoder(逐字段校验 + 标记/状态交叉校验,未知字段丢弃);
  新 `ConfigManagementPanel.tsx`(挂 /settings 页 ModelCatalogPanel 之下,不新增路由,按来源分组,
  checks→Alert,受保护/高危/远端标记,零写入控件,只读声明可见);纯逻辑模块
  `config-management.ts`(只读状态机/checks 映射/来源分组);App.tsx 设置页占位文案如实更新
  (WB-026 CP1 部分兑现,CP2/CP3 未开放如实声明)。
- **测试**:api `config-scan.spec.ts`(9 例:空仓库全缺失、安装后清单一致+控制 ok+零写入断言、
  malformed/jsonc_only/并存降级、not_object、削弱 deny error、disabled/remote 标记、shell 通配
  allow 高危、凭据 fixture 响应零值、全局 fixture present/absent/malformed、400/404/409、
  重装后再扫描一致);web `config-management-client.spec.ts`(decoder 严格性、面板状态机、
  checks 映射、无写入控件断言);e2e `config-management.spec.ts`(route mock:清单与标记呈现、
  mock 内藏凭据值不渲染、失败态不破页)。
- **规格层**:新能力 `workbench-config-management`(ADDED 6R/13S),delta→主规格合并随本片完成;
  决策史落 `openspec/changes/archive/REQ-22/`;`test/specs.test.mjs` pin 更新
  (capabilities 19→20、archivedIds+REQ-22、requirementCounts=6);`docs/SESSION_HANDOFF.md`
  顶部 checkpoint 条目。

## Why(为什么)

M6 P1 的第一刀是"先看清再动手":工作台至今没有任何一处把一个项目的 OpenCode 配置全景
(产物清单、MCP 条目、权限规则、保护策略)只读地呈现出来。CP1 只做只读发现与标记,零写入、
零迁移、不启动 MCP 服务器,为 CP2(草稿/diff/受控保存/备份恢复,红线:保存引擎遇保护键
diff 必须拒绝)与 CP3(非保护条目启停+权限回归矩阵)提供事实底座。保护策略标记让"配置被
削弱/禁用"从不可见变为 error 点名,凭据只取键名维持 WB-025 先例。

## 非目标

CP2/CP3 内容(草稿、diff 预览、受控保存、备份恢复、启停、MCP 在线活性探测)、OS 级沙盒、
MCP 自动执行、覆盖保护策略、Gate B/C 与生产验收 Issue #3。需求源 Issue #30 的验收 2 属 CP2、
验收 3 属 CP3,本片规格不声明未实现行为。
