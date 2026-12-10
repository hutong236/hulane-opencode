# REQ-29 提案 — draft_deleted 发布事件审计(迁移 21 重建事件表)

工单 REQ-40(GitHub Issue #160),需求源 WB-027 CP1 交接 CARRYOVER 第 5 项(docs/06 U3 登记,
REQ-32 裁决 D2 指向的后续单)。授权链:业主「立单修复」(2026-12-10)既授权;Gate A 审批包见
Issue #160 评论 7575980254(切片裁决 D1–D4 + 显式红线五条 + 验收标准八条,经
`gh api repos/hutong236/hulane-opencode/issues/comments/7575980254` 只读取回并以包原文为准)。
基线 9003cab(origin/main);实现分支 `feat/draft-deleted-audit`;归档目录 = archive 实查
max+1(实查最大 REQ-28 → REQ-29),工单号 40 与归档号 29 解耦,沿 D0 先例,映射记
decisions.md D0。

## What(做什么)

- **迁移 21(`workflow_publish_draft_deleted`)**:`workflow_publish_events` 以迁移 12 同构的
  单个自洽 SQL 脚本同名重建——列形态与迁移 20 逐字一致,action CHECK 枚举 = 旧 5 值 ∪
  `draft_deleted`;INSERT SELECT 逐列直拷(零转换);DROP 旧表 → RENAME 新表;**两条不可变
  触发器在 RENAME 之后逐字重建**(DROP 随旧表带走触发器、RENAME 不携带,漏建即静默弱化审计,
  升级测试以 UPDATE/DELETE 双中止为验收红线断言);索引 `ix_workflow_publish_events_name`
  重建。表名不变 → EXPECTED_TABLES 零改动;迁移 20 正文字节零改动(sha256 钉扎不触发
  mismatch);该表为叶表,无外键牵连。
- **deleteDraft 事务化**(packages/database/src/workflow-designer.ts):改
  `.transaction(...).immediate()` 模式(镜像 createDraft/updateDraft 先例),签名增 actor 参数;
  同事务内读草稿行(取 revision/project_id 载荷)→ DELETE → `appendEvent` 追 `draft_deleted`
  (载荷 `{ draft_id, revision, project_id }`,经既有红色层);删除不存在返回 false 且零事件;
  调用方(API 路由与 repo 测试)同步适配。
- **API 路由**(apps/api/src/workflow-designer.ts):DELETE 路由采集 actor(沿 actorOf 先例,
  缺省 'web';web 客户端 deleteDesignerDraft 不传 body,零改动),204/404 响应面不变;新增只读
  路由 `GET /api/workflows/designer/events?name=`(暴露既有 `eventsOf`,name 按 WORKFLOW_NAME
  校验镜像既有守卫,缺省全量,响应沿 `{ events: [...] }` 既有路由风格)。
- **测试**:database 升级测试(版本 20 旧库预种覆盖全部 5 个旧 action 值的事件行:①历史事件行
  逐列字节不变;②重建后对历史行 UPDATE/DELETE 双中止(红线);③draft_deleted 可插入、旧值
  仍可插入;④触发器与索引在册、user_version=21、幂等、verifySchema);repo 层 deleteDraft
  同事务事件断言与不存在零事件断言;api 层 DELETE 204/404 与 GET events 可查/零写入/过滤/
  400 断言;全仓迁移末位钉扎按 acceptance-upgrade 先例抬升至 21(迁移 20 哈希逐字不变)。

## Why(为什么)

CP1 交付的发布事件审计缺草稿删除一环:action 枚举无 `draft_deleted`,删除草稿不留任何痕迹
(REQ-31 known limit ⑧,docs/06 U3)。SQLite 无法原地放宽 CHECK 约束,禁原地 ALTER 裁决
(实落 REQ-27 decisions.md D6;工单引用文件有误已更正,见 decisions.md 事实更正)指向迁移
12 先例的重建路径——重建本身触碰不可变触发器,「漏建不报错、只静默弱化审计」是本单唯一的
medium 风险,以升级测试红线断言钉死。D2 只读查询路由让审计从「可存」走到「可查」,是可审计
性的另一半。既有 5 个 action 值语义与载荷零变化、appendEvent 与红色层零改动、web/worker 零
改动,均为包载体红线。

## 非目标

配置写入审计表(REQ-41 独立单)、workflow 引擎步骤审计扩展、project_task/具名非只读 agent
(REQ-42/43 各自裁决)、文档快照入审计载荷(D1 明示拒绝,文档字节不可追溯记 known limits)、
Gate B/C 与生产验收 Issue #3。
