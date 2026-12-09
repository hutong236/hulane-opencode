# REQ-34 提案 — WB-026 CP2 配置草稿/diff/受控保存/备份恢复 + U5 解绑修复

工单 REQ-34(GitHub Issue #149),需求源 Issue #30(WB-026,M6 P1)的 CP2 切片。
Gate A 已批:审批包见 Issue #149 评论 7554357243(切片裁决 + U5 独立先行修复裁决 +
范围裁决 D1–D2 + spec delta 全文 MODIFIED 3R + ADDED 4R,requirementCounts 6→10,
全文经 `gh api repos/hutong236/hulane-opencode/issues/comments/7554357243` 逐字取回,
以包原文为准)。实现分支 `feat/config-draft`(基于 ba39862/origin/main);
归档目录 = archive 实查 max+1(实查最大 REQ-24 → REQ-25),工单号 34 与归档号 25 解耦,
映射记 decisions.md D0。

## What(做什么)

- **U5 独立先行修复(checkpoint 0,独立提交内容)**:`workbench/packages/database/src/projects.ts`
  的 delete 事务内,删除 projects 前先 `UPDATE workflow_drafts SET project_id = NULL
  WHERE project_id = ?` 解绑(`workflow_drafts.project_id` 为 ON DELETE RESTRICT,
  schema.ts 迁移 20;此前删除带绑定草稿的项目 500)。**排除 CASCADE**(静默删用户草稿
  违反 fail-closed 取向),RESTRICT 保留,行为在事务层修复,无 schema 改动。回归测试落
  `workflow-designer.spec.ts`(绑定草稿项目删除 → 204 且草稿保留 project_id NULL;
  未绑定草稿项目不受影响)。
- **配置草稿引擎与路由**:`workbench/apps/api/src/config-draft.ts`(新)+ `app.ts` 挂载。
  进程内草稿存储,每注册项目至多一份;草稿 CRUD(创建 409 draft_exists / CAS 更新 /
  读取 / 丢弃),草稿基线 = 创建时磁盘原始字节内容哈希(absent/unreadable 记空串哈希),
  重启丢弃以 `persistence: in_process_restart_discards` 字段如实声明;diff 预览为纯函数
  逐路径 add/update/remove + before/after(RFC 6901 指针),附基线冲突标记与保护键
  拒绝原因预评估;受控保存按序执行基线冲突检测(409 baseline_conflict)→ 格式校验
  (JSONC 并存 `format_jsonc_conflict`、现有文件不可解析 `format_invalid_existing`、
  草稿非严格 JSON 对象 `format_invalid_content`)→ 保护键拒绝矩阵(逐例固定 reason,
  零写入)→ 备份(`<file>.hulane-opencode.bak.<Date.now()>`,install.mjs:110-113 布局)
  → 写回(2 空格缩进 + 换行,mode 0o600 先例)→ 丢弃草稿并在响应声明;备份列表
  (时间戳枚举 + 各备份内容 sha256 + 当前磁盘内容哈希,不泄露凭据/绝对路径)与受控恢复
  (调用方提供 saw 时内容哈希做冲突检测,备份内容经同套格式校验与保护键守卫后逐字节
  写回,写回前再为当前文件创建备份)。保护键评估谓词在草稿对象上重实现
  (hulane-diagnostics.ts:166-181 语义:deny 存在/denyLast/weakened/shellAsk),
  不修改 WB-011 模块。
- **C1/C2 清偿**(config-scan.ts):C1 = `cfg.artifacts.skipped` 检查码逐条点名被过滤的
  agents/commands 条目(子目录/非 .md/文件名不合法三态 reason),inventory 结构化
  `skipped` 字段同步;C2 = 全部保护相关检查(ok/error/unevaluable/deny_missing/
  deny_weakened/shell_ask_missing/protected_ok/protected_conflict/protected_disabled/
  protected_missing)消息携带「不得经普通 UI 覆盖」,面板受保护 Tag(title/aria-label)
  与 MCP 卡片提示行同文案。
- **Web 增量**:client.ts 严格 decoder(draft/diff/backups/save/restore,拒绝 reason
  映射为固定中文文案)+ 8 个请求函数;config-management.ts 状态机扩展
  reduceDraftEditor(idle/draft/dirty/conflict/refused)+ diff/backup 行辅助;面板新增
  「配置草稿与受控保存(WB-026 CP2)」卡片(编辑/读取差异(保存按钮以差异已读+无冲突
  +无拒绝预评估为启用前提)/受控保存/备份列表/恢复);App.tsx 设置页占位文案按
  CP2 兑现部分与 CP3 未开放部分分开表述。design token 与既有 antd 主题,无新增自定义色。
- **测试**:api `config-draft.spec.ts`(11 例:CRUD/400-404-409 矩阵/diff 纯读/受控保存
  成功+备份/外部漂移 409/保护键拒绝矩阵 7 例逐例零写入/格式守卫/备份列表与恢复
  round-trip/恢复守卫零写入/absent 场景两例/Origin 403 回归);config-scan.spec.ts
  追加 C1/C2 各一例;web 单测(decoder/拒绝映射/状态机/行列辅助/parseDraftText/
  protectionLine 提示);e2e `config-management.spec.ts` 断言反转(写入控件存在并走通
  编辑→diff→保存拒绝呈现;备份列表+恢复;保护提示可见;失败态不破页)。
- **规格层**:spec_sync_required=true;不建新能力(capabilities pin 维持 21),
  `workbench-config-management` MODIFIED 3R + ADDED 4R 按 Gate A 包 delta 合并进主规格
  (既有场景保留,与 delta 正文冲突的旧「无写入控件」场景被包正文取代,记 decisions.md
  D5);归档 `openspec/changes/archive/REQ-25/{proposal,delta,decisions}.md`;
  `test/specs.test.mjs` pin requirementCounts 6→10、archivedIds +REQ-25;
  `docs/SESSION_HANDOFF.md` 顶部 checkpoint 条目。

## Why(为什么)

CP1(REQ-30)落地了只读配置发现,但发现出的保护策略漂移只能看不能修;配置是单用户
loopback 工具的高频操作面,「看得到、修不了、改坏了没备份」是 WB-026 的核心缺口。
CP2 把写入通道收进唯一的守卫引擎:草稿永远不直接落盘,保存必须先呈现差异、通过基线
冲突检测与保护键拒绝矩阵、先备份后写;`hulane-control` MCP 条目本体与
`hulane-control_*` 最终 deny/shell-ask 基线是不可经 UI 削弱的安全边界,拒绝矩阵逐例
固定原因并零写入断言(fixture sha256+mtime、路由级固定 reason、独立重读三层)。
草稿存储维持 Gate A 进程内裁决:配置草稿是短生命周期编辑会话产物,基线永远是磁盘
文件,内容哈希 CAS 足够;CP2 零迁移,审计表仍留人裁,跨重启丢草稿如实声明。
U5 是 REQ-31 引入的真实缺陷(删除带绑定草稿的项目 500),按 Gate A 裁决独立先行修复:
事务内解绑而非 CASCADE/拒绝,草稿是全局用户资产,project_id 仅是发布期环境发现种子。

## 非目标(红线)

- 不实现 CP3 内容(MCP 条目启停、活性探测);
- 零迁移(schema.ts 零改动;capabilities pin 维持 21);
- 不修改:hulane-diagnostics.ts、model-catalog.ts、bin/install.mjs、hulane/ 主插码、
  origin-guard.ts、workflow-publish.ts、workflow-designer.ts(workflow-designer.spec.ts
  仅追加 U5 回归用例);
- 同族 RESTRICT 子表(work_item_workspaces/scheduler_tasks)不扩围(裁决 D2,另立单);
- docs/04 §0 不动(裁决 D3,REQ-32 已交付);shell.spec 间歇失败不入本单(裁决 D4);
- 不实现配置写入审计表(人裁);OS 沙盒、Gate B/C 与 #3 不在本单。
