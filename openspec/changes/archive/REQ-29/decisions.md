# REQ-29 决策史(工单 REQ-40 / draft_deleted 发布事件审计,迁移 21 重建事件表)

裁决来源:Gate A 审批包(Issue #160 评论 7575980254,2026-12-10,经
`gh api repos/hutong236/hulane-opencode/issues/comments/7575980254` 只读取回,以包原文为准;
业主「立单修复」2026-12-10 既授权)。包以裁决摘要形式给出切片 D1–D4、显式红线五条、验收标准
八条与规格增量要点(ADDED 1R/3S),未附逐字 delta 正文;`delta.md` 按包裁决起草,场景数与组序
与包一致(见其头注)。基线 9003cab;实现分支 `feat/draft-deleted-audit`。

## D0 工单号与归档目录号解耦

实查 `openspec/changes/archive/` max = REQ-28(REQ-37/WB-027 CP3 占用),本单落位 max+1 =
**REQ-29**;工单号 REQ-40 与归档目录号解耦的既有规则照旧(REQ-22/REQ-23/REQ-27/REQ-28 先例)。

## D1 审计载荷 = `{ draft_id, revision, project_id }`(转录 + 实现层落实)

与既有 draft 场景事件恒带 draft_id 一致;revision/project_id 同事务删除前从草稿行读取;拒绝
文档快照(偏离小 detail 形态)与步骤数。实现层落实:`deleteDraft` 在 BEGIN IMMEDIATE 事务内
读草稿行 → DELETE → `appendEvent`(`draft_deleted` 载荷三字段,经既有红色层);绑定态
project_id 为绑定项目 id,未绑定态为 null(载荷形状恒定)。文档字节不可追溯记 known limits。

## D2 新增只读事件查询路由 = `GET /api/workflows/designer/events?name=`(转录 + 实现层落实)

repo 层 `eventsOf(name?)` 已存在但 API 零暴露,审计可查性需落地。实现层落实:只读 GET 路由,
name 按 WORKFLOW_NAME 校验(镜像既有 `published/:name` 守卫,非法 400),缺省全量,响应沿既有
路由风格 `{ events: [...] }`;零写入。包内「不入本单则降级为 DB 断言、3S→2S」的退路未启用,
三场景全落。

## D3 迁移失败回滚语义 = 复用 applyMigrations 单 BEGIN IMMEDIATE 事务保证(转录)

SQLite 事务化 DDL 重建原子,失败全量回滚有实证(database.spec.ts「failed migration rolls back
DDL」用例);迁移 21 为单个自洽 SQL 脚本(迁移 12 同构),不引入备份/影子库机制。

## D4 API 删除路由响应保持 204 空响应不变(转录 + 实现层落实)

204→200+body 会波及 web 客户端删除成功契约,违反零行为面外溢;事件经 D2 路由可查。实现层
落实:DELETE 路由仅增 actor 采集(沿 actorOf 先例,缺省 'web';DELETE 携带可选 body,web
客户端 deleteDesignerDraft 不传 body 走缺省,web 零改动),204/404 响应面逐字节不变。

## 事实更正

「禁原地 ALTER」裁决原文实落 **archive/REQ-27/decisions.md D6**(「需迁移 21 重建
workflow_publish_events 扩 action CHECK 枚举,触及不可变触发器,禁原地 ALTER」);REQ-28 D6
为预览标注收窄,与本题无关——工单引用文件有误,Gate A 包已更正,此处照录。

## 实现层补充裁决(不与包冲突,照实读裁决)

- **迁移名与钉扎**:迁移 21 命名 `workflow_publish_draft_deleted`;全仓九处升级/校验和测试的
  末位迁移钉扎按 acceptance-upgrade 先例(迁移 20 落地时把 acceptance-upgrade 的末位钉扎从 19
  抬至 20 的同构改动)抬升至 21:project-remote-url 校验和表追加 `[21, 名, sha256]` 且迁移 20
  行逐字不动(正文字节零改动的可执行证明),workflow-engine/workspace/cross-project-dag 三个
  全列表升级测试各追加 `[21, 名]`,test-runs(两处)/scheduler/crash-recovery/acceptance(两处)
  的 `at(-1)` 钉扎与 workflow-designer-upgrade 的末位断言抬至 21,e2e real-workspace 的
  user_version 断言 20→21(机械抬升,非新 e2e 轨)。
- **触发器重建时机**:DROP TABLE 随旧表带走两条不可变触发器,RENAME 不携带;两条触发器在
  RENAME 之后逐字重建(RENAME 后建为仓库内新面),升级测试断言 sqlite_master 存储的触发器
  正文与迁移 20 文本逐字一致,并对历史行 UPDATE/DELETE 双中止(包验收红线)。
- **既有断言语义等价更新**:repo 层既有删除断言(deleteDraft 调用)随签名增 actor 更新并补
  draft_deleted 事件断言;upgrade 钉扎抬升均为末位版本随迁,断言语义不变;database 套件计数
  201→203、api 套件 205→206,零回退。
- **web/worker 零改动核实**:client.ts deleteDesignerDraft 已为无 body DELETE(缺省 actor 生效
  于 API 侧),web 组件与 worker 全部零 diff;未为 GET events 增 web 函数(无 UI 需求,API 面
  已就绪,后续如需属允许的加法)。
- **e2e 不加轨**:draft 删除无 UI 入口,database 升级测试 + api 级断言达验收线(Gate A 裁决)。
