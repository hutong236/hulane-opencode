# REQ-30 决策史(工单 REQ-41 / 配置写入审计表,docs/06 U6 闭合,迁移 22 纯加法)

裁决来源:Gate A 审批包(Issue #161 评论 7578115543,2026-12-10,经
`gh api repos/hutong236/hulane-opencode/issues/comments/7578115543` 只读取回,以包原文为准;
业主「立单修复」2026-12-10 既授权)。包给出切片裁决 D1–D4、跨存储时序裁决(补充点)、字段
语义点名、实现要点、显式红线六条与验收标准八条;规格增量以裁决摘要形式给出
(workbench-config-management ADDED 1R/5S「配置写入全程可审计」,12R→13R),未附逐字 delta
正文,`delta.md` 按包裁决与验收标准 1–6 对应语义起草,场景数与组序与包一致(见其头注)。
基线 7eceee3;实现分支 `feat/config-write-audit`。

## D0 工单号与归档目录号解耦

实查 `openspec/changes/archive/` max = REQ-29(REQ-40/WB-027 CARRYOVER #5 占用),本单落位
max+1 = **REQ-30**;工单号 41 与归档目录号解耦的既有规则照旧(REQ-22/REQ-24/REQ-25/REQ-26/
REQ-27/REQ-28/REQ-29 先例)。

## D1 拒绝留痕范围(转录 + 实现层落实)

守卫链拒绝(save:基线冲突/JSONC 并存/现有文件不可解析/保护键全部固定 reason;restore:同族 +
`format_invalid_backup`)留痕 `result='refused'` + `reason=<固定码>` + `content_sha256`=企图
写入序列化指纹 + `backup_file=NULL`;守卫链前错误(`no_draft`/`format_invalid_request`/
`backup_not_found`/项目级 400/404/409)不留痕。实现层落实:save 四个拒绝点、restore 七个拒绝
点(`format_invalid_backup` 三分支;其中「备份不可读」分支无已读文本,沿 `hashDiskState` 对
不可读内容以空串哈希的既有先例承载指纹)在 refuse 返回前追加审计调用;拒绝路径的审计插入失败
仅 pino 记录、拒绝 HTTP 面逐字节不变(红线 4),该窗口记 known limits。

## D2 scope 枚举一次到位(转录 + 实现层落实)

`CHECK(scope IN ('project','global'))`——当前唯一写入者产生 `'project'`(本模块仅写注册项目
opencode.json,全局层写入面在 api/src 不存在);global 无事件属如实边界;预留枚举避免未来再付
迁移 21 式同名重建代价。实现层落实:事件表按包字段语义点名的九列定案,**无逐项目列**——
「project 维度」即 scope 列本身(包内「project 维度索引」明指 `ix_config_write_events_scope`);
查询路由 `:id` 经 registeredProject 前置(400/404/409 沿既有)后,repo 层
`eventsOf(projectId?)` 把 project 维度选择器收窄到 `scope='project'`(不带选择器返回全量,
沿 workflow designer `eventsOf(name?)` 先例;今日全行皆 project-scope,两种读法等价)。逐项目
归属列留待全局写入面出现时另立单,不在本单扩表。

## D3 actor 采集(转录 + 实现层落实)

save/restore 加可选 `body.actor` 缺省 `'web'`(actorOf 先例);列 `actor TEXT NOT NULL
CHECK(length BETWEEN 1 AND 100)`(家规);web 客户端零改动(现发空体,走缺省)。实现层落实:
config-draft.ts 内联同构 actorOf(body)(body 缺失/非对象/非字符串/空串/超 100 字符一律
'web',保证 CHECK 永不被触发);save/restore 路由 Body 类型各加可选 `actor` 字段(响应体形状
逐字节不变);repo 层 append 复核 1–100 与非空白。

## D4 查询路由与 web(转录 + 实现层落实)

`GET /api/projects/:id/configuration/events`(:id 即 project 维度前置,registeredProject 校验
沿既有;UUID 校验同源);响应 `{ events: [...] }` 含全部字段;web 零改动、不加 UI(REQ-40
实现层裁决先例:API 面就绪,后续如需属允许加法)。查询零写入(单条 SELECT),响应不含凭据值
与本地路径——由字段集本身保证(固定枚举/64 位哈希/裸备份文件名/actor/ISO 时间戳,表内从不
存 repo_root)。

## 跨存储时序裁决(转录 + 实现层落实)

写盘成功后审计插入失败:返回 500 + pino 结构化错误记录(`request.log.error({err, projectId,
operation, result}, ...)`,病态路径,SQLite 本地插入失败属罕见);不采用 pre-write 双段事件
(复杂度不值)。known limits 如实记载该窗口:500 时写盘字节与备份已落盘、草稿已丢弃,响应不含
contentSha256(客户端重建草稿重走,不产生重复写盘;盘上已有备份可恢复)。拒绝路径审计插入失败
仅记日志、拒绝 HTTP 面逐字节不变(红线 4)。

## 字段语义点名(转录,消除歧义)

拒绝路径的 `content_sha256` = **将写入序列化内容的离线计算哈希**(拒绝时无写盘;save 对
`JSON.stringify(content,null,2)+'\n'` 同式计算,restore 对已读入备份文本哈希;不可读备份分支以
空串哈希承载,沿 hashDiskState 先例),与成功路径「实际写盘字节哈希」同名但语义为「企图写入的
内容指纹」——规格场景文字已写明,测试断言按此语义(save 拒绝指纹逐例与 draft 序列化哈希比对、
restore 拒绝指纹逐例与备份文本哈希比对)。

## 实现层补充裁决(不与包冲突,照实读裁决)

- **迁移名与钉扎**:迁移 22 命名 `config_write_audit`;全仓钉扎按 REQ-40 先例(迁移 21 落地
  时把末位钉扎抬至 21 的同构改动)抬升至 22:project-remote-url 校验和表追加
  `[22, 名, sha256]` 且迁移 21 行逐字不动(正文字节零改动的可执行证明),workflow-engine/
  workspace/cross-project-dag 三个全列表升级测试各追加 `[22, 名]`,test-runs(两处)/scheduler/
  crash-recovery/acceptance(两处)的 `at(-1)` 钉扎原地抬至 22(REQ-40 对同组文件的原地替换
  先例),workflow-designer-upgrade 两轨按 REQ-40 的移位保留式抬升(21 钉扎移位保留 + 22
  新增),execution-events 的 user_version 与 approval-center 的 applied.length 抬至 22,e2e
  real-workspace 的 user_version 断言 21→22,worker opencode-run.spec 的迁移计数 21→22
  (REQ-40 同点先例)——机械抬升,非新轨。21 钉扎由 workflow-designer-upgrade 两轨与校验和表
  继续承载。
- **触发器随建时机**:纯加法建表无 DROP/RENAME,两条不可变触发器随 CREATE TABLE 同脚本建,
  无迁移 21 的重建风险;升级测试仍按红线断言 sqlite_master 存储正文逐字 + 对既有行与 repo 层
  新增行 UPDATE/DELETE 双中止。
- **既有断言语义等价更新**:钉扎抬升均为末位版本随迁,断言语义不变;save/restore 既有
  app.inject 断言零改动通过(响应面逐字节不变);database 套件 203→207(升级 2 + repo 2)、
  api 套件 206→213(审计 7),零回退。
- **红色层落点**:事件束经 redactPayload 落库(WB-014 先例),今日九字段皆为固定枚举/哈希/
  裸文件名/actor/时间戳,层为结构性守卫而非活过滤,如实记录。
- **worker/opencode-run 钉扎**:包实现要点列「约 15 处」,工单列 13 处;实读补齐 worker
  opencode-run.spec 迁移计数一处(REQ-40 同点先例),合计机械改动 13 个文件级落点,全部随迁
  抬升,无语义变化。
