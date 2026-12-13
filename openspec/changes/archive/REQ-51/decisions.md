# REQ-51 决策史(C4 审计/设计器/会话删除:v24 迁移 + 三删除通道 + 前端三入口)

裁决来源:Gate A 审批包(Issue #183 评论 7653456298,2026-12-12,经
`gh api repos/hutong236/hulane-opencode/issues/183/comments` 只读取回,以包原文为准;
业主「全部资源可删」2026-12-11 既授权,本票高风险经 `/hulane_approve REQ-51` 显式批准,
2026-12-13)。包给出 v24 迁移形状、purge 方案 A/B 对比与推荐、published 三表清零与终态 run
同拒、会话仅记录行可删、scope 九问裁决与 10 条验收标准。基线 50a6775;实现分支
`req-51-audit-designer-session-deletion`;归档号 REQ-51(工单号与归档目录同号)。

## D1 v24 迁移不可逆(方案沿 v23 先例)

纯 `DROP TRIGGER IF EXISTS` ×4(workflow_publish_events / config_write_events 各
no-update/no-delete,名称经 sqlite_master 语义实读核对),无表重建无回填,历史行字节不变;
恢复触发器级不可变需新迁移加新裁决,不存在自动回滚。迁移注释与 PR 双留痕后果:配置审计链
清理后该区间不可回溯、发布审计随已发布定义删除一并消失。v23 迁移块一字不动——其 sha256
已钉扎 project-remote-url.spec.ts,本票哈希表追加 v24 行(实测 sha256)。

## D2 配置审计清理=方案 B(purge 不写审计行)

purgeProjectBefore 仅按 `scope='project' AND created_at < ?` 计数删除,不落墓碑审计行
(方案 B,REQ-49 D7 口径:删除后无幸存事件载体,墓碑行需 v21 式并表 rebuild 代价大)。
留痕=响应计数 + `?actor=` 访问日志 + 交付记录;global 行不在清理面(与 eventsOf 的项目维度
同口径);before 必填(ISO 归一,空库/重复清理答 0 幂等);磁盘配置文件与备份零触碰。

## D3 published 删除=三表同事务+终态 run 同拒

deletePublished 事务内守卫(任一 workflow_runs 行含终态引用该名称任一版本定义即抛
`WorkflowPublishedReferencedError`,reason run_reference 携引用运行 ids)→三语句
publish_events(name)→published(name)→definitions(name) 清零(RESTRICT 外键序)。不自动
级联删 run,引导先走 REQ-47 run 清理;同名草稿与兄弟名称不动;删后同名从 v1 全新发布;
未知名称 false → 路由 404。原因依据:发布事件表是纯审计叶表无外键,指针行对定义行
RESTRICT,故指针必须先于定义行消失;终态 run 仍证明定义字节执行过一次,与 REQ-47 的
needs_attention 恢复语义并行不悖(run 删除本就走其自身通道)。

## D4 组序以正文为准(包首计数笔误)

包首"组序按 delta 文件出现序 = [MODIFIED, MODIFIED, MODIFIED, ADDED]"与其正文列出的组结构
不符:正文三 capability 只含 2 个 MODIFIED 需求(config-management「配置写入全程可审计」、
workflow-engine「设计器发布链全程可审计」)与 2 个 ADDED 需求(workflow-engine
「已发布定义可删且运行引用拒绝」、opencode-executor「会话记录可删且持有服务拒绝」),凑不出
第三个 MODIFIED 组。按 REQ-17 D7/REQ-49 D9 既有规则(包首计数与正文不符,以正文为准),
delta.md 起草为 4 组 [MODIFIED, MODIFIED, ADDED, ADDED](两 ADDED 分组对齐 REQ-47 每能力
一组先例),specs.test.mjs expectedGroups 按 validateDeltaSpec 实测输出钉扎。

## D5 会话删除=仅记录行+持有先拒

forget 仅删 opencode_sessions 记录行(复合主键),宿主侧会话不受影响,不新增 adapter 宿主
删除面;opencode_servers 保持替换语义不加删除端点(包 scope 裁决第 6 条)。服务层先查持有
map:持有即 409 server_holds_session(删行会被 sessions() 的下一次 see 复活,删除会是谎言),
未持有才落 DELETE;任何路径不启动、停止或询问 OpenCode 服务。持有拒绝在 API 层测
(opencode-servers.spec held map 构造参照既有 start 用例),仓储层仅测行面(true/false/幂等)。

## D6 /immutable/ 断言双向拆分

前缀库保留旧世界红绿灯(workflow-designer-upgrade slice(0,21) 逐字重建断言、
config-audit-upgrade slice(0,22) 首建即断言、audit-deletion slice(0,23) 四触发器断言),
全量库改写正向(触发器消失、直库 UPDATE/DELETE 成功、历史行字节不变);v23 迁移块一字不动。
apps/api config-write-audit.spec 的 DROP TABLE 500 用例不依赖触发器,保持原样。

## D7 审计面不变与前端首次呈现

save/restore 的守卫顺序、状态码、固定原因与响应体形状因审计存在与否均不变(REQ-41 既有
红线),本票只在审计"读取面"新增只读列表呈现(ConfigManagementPanel 审计事件列表首次上面板)
与"删除面"新增三个端点;清理按钮 before=当前时刻,ConfirmAction 明示不可回溯;
run_reference / server_holds_session 经 CLEANUP_REFUSALS 映射为页面文案,错误走既有展示
惯例,零新依赖。

## D8 purpose 展期收编

opencode-executor 既有 3 需求一字不动;capability 的 Purpose 段落展期一句,把会话记录删除
通道收编进能力概览(包 scope 裁决第 8 条);新增 ADDED 需求 2 场景(持有 409 零副作用/
未持有 204-404 幂等)。
