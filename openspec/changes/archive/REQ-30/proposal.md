# REQ-30 提案 — 配置写入审计表(docs/06 U6 闭合,迁移 22 纯加法)

工单 REQ-41(GitHub Issue #161),需求源 docs/06 U6(配置事件审计缺位;REQ-34 CP2 时裁决
「配置审计表留人裁」随本单闭合,与 REQ-40/U3 的 workflow_publish_events 是两条审计线不互顶)。
授权链:业主「立单修复」(2026-12-10)既授权;Gate A 审批包见 Issue #161 评论 7578115543
(切片裁决 D1–D4、跨存储时序裁决、字段语义点名、实现要点、显式红线六条、验收标准八条,经
`gh api repos/hutong236/hulane-opencode/issues/comments/7578115543` 只读取回并以包原文为准)。
基线 7eceee3(origin/main);实现分支 `feat/config-write-audit`;归档目录 = archive 实查
max+1(实查最大 REQ-29 → REQ-30),工单号 41 与归档号解耦,沿 D0 先例,映射记 decisions.md D0。

## What(做什么)

- **迁移 22(`config_write_audit`)**:schema.ts 迁移数组追加 version 22,纯加法单脚本——
  CREATE TABLE `config_write_events`(id TEXT PRIMARY KEY NOT NULL + length=36 家规、scope
  CHECK IN ('project','global')(D2 枚举一次到位)、operation CHECK IN ('save','restore')、
  result CHECK IN ('succeeded','refused')、reason 可空含 `(result='refused')=(reason IS NOT
  NULL)` 同构守卫(迁移 19 先例 schema.ts:882)、content_sha256 NOT NULL、backup_file 可空、
  actor NOT NULL CHECK(length BETWEEN 1 AND 100)、created_at NOT NULL);两条不可变触发器
  `config_write_events_no_update/no_delete`(RAISE(ABORT,'config_write_events rows are
  immutable') 家规形态)随建;索引 `ix_config_write_events_scope(scope, created_at)`;
  EXPECTED_TABLES 追加 `'config_write_events'`;全仓迁移钉扎按 REQ-40 先例机械抬升至 22
  (校验和表追加且迁移 21 行逐字不动)。
- **repo 层**:新增 `ConfigAuditRepository`(packages/database/src/config-audit.ts)——append
  先行校验 reason XOR 规则(refused 必带固定原因、succeeded 不带)与 actor 1–100 契约,事件
  束经 redactPayload 红色层落库(WB-014 先例的结构性守卫);`eventsOf(projectId?)` 只读查询
  (ORDER BY created_at ASC, rowid ASC 沿 workflow designer eventsOf 先例);storage.ts 门面
  `database().configAudit` 暴露,沿 WorkflowDesignerRepository 先例;index.ts 导出类型。
- **审计写点**(apps/api/src/config-draft.ts,响应面零变化):save 四个守卫链拒绝点(基线冲突
  409/JSONC 并存 400/现有文件不可解析 400/保护键固定原因 400)与 restore 六个守卫链拒绝点
  (format_invalid_backup 三分支/基线冲突/JSONC/格式/保护键削弱)在 refuse 返回前落
  result='refused' + reason=固定码 + content_sha256=企图写入离线指纹(save:
  sha256(JSON.stringify(content,null,2)+'\n');restore:已读入备份文本哈希,不可读分支沿
  hashDiskState 先例以空串哈希承载)+ backup_file=NULL;save/restore 成功点(写盘后)落
  result='succeeded' + content_sha256=实际写盘字节哈希 + backup_file=裸文件名;守卫链前错误
  (no_draft/format_invalid_request/backup_not_found/项目级 400/404/409)与零写入面不留痕;
  actor 沿 actorOf 先例(body.actor 可选缺省 'web',save/restore 的 Body 类型加可选字段,
  响应体形状逐字节不变);写盘成功后审计插入失败返回 500 + pino 结构化错误(跨存储时序裁决),
  拒绝路径审计失败仅记日志、拒绝 HTTP 面逐字节不变(红线 4)。
- **D4 只读路由**:`GET /api/projects/:id/configuration/events`(registeredProject 前置,
  UUID 校验沿既有;响应 `{ events: [...] }` 含全部字段;查询零写入;不含凭据与 repo_root);
  web 零改动、不加 UI。
- **测试**:database 升级测试新轨(version-21 旧库 → 迁移 22:表存在+EXPECTED_TABLES 过、
  双触发器 sqlite_master 正文逐字在册且 UPDATE/DELETE 双中止(既有行与 repo 新增行)、合法行
  可插入 + CHECK 矩阵、user_version=22、幂等、失败回滚零残留沿既有用例);repo 层审计测试
  (append 字段/顺序/双读形态/XOR 与 actor 校验/CHECK 兜底);api 层新审计断言(save 成功/
  restore 成功/守卫链各族拒绝留痕含固定 reason 与指纹/守卫链前不留痕/查询零写入无路径无凭据/
  500 病态路径+拒绝面不变)——全部为加法;既有 app.inject 零改动通过。
- **规格层**:workbench-config-management ADDED 1R/5S「配置写入全程可审计」(12R→13R),场景
  逐字落 Gate A 包验收标准 1–6 对应语义;归档本目录;specs pin:13、archivedIds+REQ-30、
  expectedGroups `"REQ-30": ["ADDED"]`;docs/06 U6 行清偿、E4 行五类→六类;handoff 记录在案。

## Why(为什么)

配置写入面(WB-026 CP2 交付的受控保存/恢复)是唯一能改写注册项目 `opencode.json` 的通道,但
交付时无审计:保护键守卫拒绝、基线冲突拒绝与成功写回都不留任何痕迹,审计线在「谁在何时改了
配置、改了什么、被什么挡下」处断裂(docs/06 U6)。本单以追加式审计表闭合该缺口:拒绝留痕让
保护键矩阵的每一次行使可复核,成功留痕让写盘字节有哈希凭据,不可变触发器让审计自身免于篡改;
scope 枚举一次到位避免未来全局写入面再付迁移 21 式同名重建代价(Gate A D2)。审计为纯加法:
守卫顺序、状态码、固定原因、响应体形状逐字节不变(包红线 2/4),守卫链前错误不留痕避免请求
形态噪音稀释审计线(Gate A D1)。

## 非目标

具名非只读 agent(REQ-43)、project_task 通道(REQ-42)、workflow 引擎步骤审计
(execution_events 已有,以「是否触达受控写入面」划界)、逐项目归属列(九列表无该列,留待
全局写入面出现时另立单)、web UI(无需求,API 面就绪)、Gate B/C 与生产验收 Issue #3。
