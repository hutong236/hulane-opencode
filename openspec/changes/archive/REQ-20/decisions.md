# REQ-20 决策史（裁定日志）

按裁定时间排序；每条含依据与代码证据。Gate A 批准：GitHub Issue #121 评论 7515911790
（需求 + Planner 摘要 + 裁决 D1–D7 + spec delta 全文 + 页面设计，全文经
`gh api repos/hutong236/hulane-opencode/issues/comments/7515911790` 逐字取回并以包原文为准）。
实现分支：`feat/integration-test-runner`（基于 origin/main `a8f40c8`，workbench 依赖已 npm ci）。
工作单号为 REQ-20。

## D1 examples v2 升级纳入本单（Gate A 裁决，逐字采纳）

- 裁决：examples 三服务 v1 故意缺 environment（CMDB 无写入路由、Automation 无 409、Monitoring 无
  环境过滤；契约 status=open 记 knownGap）——不升级到 v2 则验收 1 逻辑上不可达，本单包含 v2 升级。
- 实现：CMDB `POST /api/assets`（environment 必填、未知值 400 'Unknown environment'、id 服务端
  生成 asset-NNN 不与既有冲突）+ 种子三资产各带 dev/test/prod；Automation `POST /api/runs` 增
  environment（缺失/非字符串 400、未知值 400、job 不存在 404、job.environment 不一致 409 并带
  expected 字段且不记 run、一致 201 且 run 带 environment）；Monitoring `GET /api/events|alerts
  ?environment=` 精确过滤 + 未知 env 400 'Unknown environment'；三服务 /api/schema 升 version 2
  且各 schema 带 environment enum；种子数据带 environment（events 覆盖 dev/prod 两个环境供过滤
  断言）。契约升 exampleVersion=2/status=closed/移除 knownGap。wb-021 钉死断言翻转见 D2。

## D2 wb-021 回归断言有意翻转（Gate A 裁决 D2，同 CP 同 commit）

- 裁决：wb-021-examples.spec.ts 的钉死断言（status=open、exampleVersion=1、knownGap.services、
  body.version===1、JSON 不含 "environment"）是有意的中间态记录，v2 落地同 CP 同 commit 翻转，
  避免中间态。
- 实现：翻转后钉 v2 事实——status='closed'、exampleVersion=2、`'knownGap' in contract === false`、
  version===2、JSON 含 "environment"；Automation/CMDB/Monitoring 用例 payload 全部带 environment
  并补 409（且 runs 不变）、POST /api/assets 201/400、环境精确过滤、未知 env 400 断言。三服务
  自测（cmdb/automation/monitoring.spec.ts）同步更新并扩 v2 行为用例。

## D3 进程内直起服务，不走 compose（Gate A 裁决，逐字采纳）

- 裁决：不走 WB-022 compose（三夹具无 Dockerfile，被测对象是 HTTP 逻辑）——进程内直起三服务实例
  `app.listen({host:'127.0.0.1',port:0})` 真实 HTTP + ephemeral 端口 + finally close 零残留；
  transport 字段预留 in-process|compose。服务起不来/health 不达/超时 = failed 并标明服务，不是 skip。
- 实现：launcher 逐服务 build→listen(ephemeral)→health 闸（响应 ok 且 contract==='REQ-001'）→
  fixtures/reset；单服务失败记 unavailable（带原因），run 继续、依赖 case 记 failed
  （`<service> unavailable: <原因>`），三服务全挂才由 case 全 failed 呈现；close 有界（10s race
  兜底——三个客户端 abort 的 in-flight 请求可拖住 server.close() 实测 ~68s，兜底后 close 仍在
  后台完成，干净路径实测毫秒级）；test_runs.transport 落 'in-process'，'compose' 仅存在于 CHECK
  枚举。api 测试 `never starts` 案钉 6 failed/6 passed/0 skipped。

## D4 不挂 jobs 队列，API 内异步 + 迁移 18（Gate A 裁决，逐字采纳）

- 裁决：不挂 jobs 队列（强绑 project_id/worker 域）；API 内异步执行 + 迁移 18 两表
  （test_runs/test_run_cases）；同套件至多一个 running（部分 UNIQUE 索引，重复启动 409）。
- 实现：POST /api/test-runs 校验→建 running 行→`setImmediate` 异步 executeTestRun→201 返回
  running 行；并发重复启动由 repository.create 捕获部分唯一索引冲突抛 TestRunConflictError →
  409；迁移 18 纯追加（无 ALTER/无 rebuild/无 backfill），test_run_cases CHECK
  failed⇔error NOT NULL、UNIQUE(run_id,case_id)；升级测试钉 version-17→18 旧行不动。

## D5 版本四元组绑定 fail-closed（Gate A 裁决，逐字采纳）

- 裁决：套件代码内声明式版本化（suites/req-001.ts），run 启动时落不可变快照 suite_json +
  suite_sha256 + workbench HEAD SHA（fail-closed，拿不到拒绝启动）+ contract sha256 + 各服务
  schemaVersion，四元组钉死代码版本。
- 实现：route 先 `runGit(workbenchRoot, rev-parse --verify HEAD)`（repository-status.ts 只读安全
  模式先例：剥 GIT_* env、禁 hooks/fsmonitor、超时、非 shell；workbenchRoot 默认由本文件位置推导，
  测试可注入），非 40 hex 拒绝启动 400 'The workbench code version cannot be read; refusing to
  start'；contract sha256 读 `examples/contracts/req-001.json` 字节哈希，读不到拒绝启动 400；
  suite_json=REQ001_SUITE 字面量快照 + sha256；services_json={cmdb:2,automation:2,monitoring:2}
  （SERVICES_SCHEMA_VERSIONS 常量，examples schema version 2，被三套自测钉住）。api 测试正向案
  逐字段断言四元组形状（40hex/64hex/suite_version=3/transport）。

## D6 报告落盘 `<dataDir>/test-reports/<runId>/`（Gate A 裁决，逐字采纳）

- 裁决：`<dataDirectory>/test-reports/<runId>/junit.xml + report.json`（仿 storage backups 先例），
  DB 存路径+sha256，API 下载端点；JUnit 用通用 `<testsuites>` 结构，无新增三方依赖。
- 实现：reporter 纯函数拼 junit.xml（testsuites/testsuite/testcase + failure/skipped，仅字符串
  拼装与转义）与 report.json（run_id/四元组/injection/started/finished/status/totals/cases），
  writeFileSync 落 `<database 目录>/test-reports/<runId>/`（mode 0600/0700），sha256 入
  test_runs 三列（report_dir/report_json_sha256/report_junit_sha256）；GET
  /api/test-runs/:id/report/junit.xml|report.json 读盘后**回验 sha256** 再回（不匹配 409、
  running 无报告 409、缺哈希 409、坏 id 400、未知 run 404），响应只回字节不回路径。api 测试
  断言 served bytes 哈希 === DB 存值、testsuites 结构 12 testcase 0 failure。

## D7 面板按已批准原型实现（Gate A 裁决，逐字采纳）

- 裁决：IntegrationTestsPanel 按 PAGE_DESIGN=true 走完 3 轮设计循环的原型
  `.hulane/designs/REQ-20.html` 实现挂 `/integration` 占位页（替换占位 Card，不新增路由）。
- 实现：Card size=small（标题 Space + WB Tag + extra 刷新/主按钮）= RecoveryPanel 同款骨架；套件
  条（req-001-e2e · v3 + 链路三色点 Badge + 用例数 + 当前代码 SHA 8 位 + 计数带）；run 列表
  antd Table size=small（展开钮/运行 id 8 位/状态 Tag 执行中 processing·全部通过 green·未通过
  red·执行出错 volcano/12 格微条含 pending 未执行段/SHA/开始时间/耗时/报告单行下载）；最新失败
  run 默认展开（失败定位 Alert 点名服务 + per-case 表失败行红底+左缘红竖条，样式走
  style.css 面板令牌 .theme-dark 翻转）；409 警告 Alert warning closable role=alert + 读取失败
  Alert error 重试态 + 读取失败时主按钮 disabled；微条与状态词颜色全部走 antd theme token
  （useToken）与预设色，无第二套配色；面板自有词表与 /runs 页零冲突。a11y：表格 aria-label、
  微条 role=img aria-label 报计数、失败定位/警告 role=alert、报告按钮 aria-label 带运行 id 与
  全文件名、错误原因单行省略 title 全文。与原型的已声明偏差仅一处（见实现偏差记录）：空态下
  套件版本/用例数/当前代码 SHA 依赖首个 run 快照，无 run 时如实显示 '—'，不从演示数据虚构。

## D5b 归档目录落位 REQ-20：工单号恰同为 20 属巧合，非耦合

- 情况：本切片工单号为 REQ-20；实查 `openspec/changes/archive/` 最大编号为 REQ-19（REQ-2、REQ-10
  历史缺号不影响 max 判定），归档落位 archive max+1 = REQ-20。工单号与归档号本次数值相同属巧合
  ——映射规则与 REQ-19（工单号恰同为 19）、REQ-18（工单 REQ-17）、REQ-17（工单 REQ-16）等一致：
  取实查 max+1，与工单号解耦；若后续工单再撞号，仍按此规则让位既有目录。
- 实现：本目录（proposal/delta/decisions 三件）+ `test/specs.test.mjs` capabilities 增
  `workbench-integration-test-runner`（17→18）、archivedIds 增 `"REQ-20"`、expectedGroups 增
  `"REQ-20": ["ADDED"]`、requirementCounts 钉 4。

## D8 有界测试约定（承 REQ-16/17/18/19 D8/D9，本轮硬要求）

- 实现：测试一律一次性目录/ephemeral 端口——api 夹具 mkdtemp 于 realpath(tmpdir())（fixture-prefix
  先例），launcher 服务全部 127.0.0.1 ephemeral 端口；database 升级测试先以 BASE_MIGRATIONS.slice(0,17)
  落 version-17 库再经构造函数升 18（scheduler-upgrade 先例）；web 测试经 initialRuns/initialError
  注入三态做静态渲染（无 jsdom 依赖，与既有 client spec 同法）；launcher builders seam 仅测试注入
  （生产调用方不传）。迁移 1..17 与 `hulane/` 目录零改动（git status 自查）。

## R 编排者复核与验证收口(2026-12-08)

### R1 双轮双验证收口

- **第 1 轮**:Tester#1 判 **failed**(单点 implementation_failure:real-workspace.spec.ts:241 迁移钉住 17≠18,e2e 文件漏改——worker 侧钉住已改但此文件遗漏,serial 级联 4 例跳过);Reviewer#1 同轮 **approve**(零 blocker)。Coder#2 返工:单文件 2 行(钉住+注释 17→18),全仓 grep 确认无其他当终态的 17 钉住(crash-recovery-upgrade 的 "migration 17" 为 16→17 历史语境,终态已 18)。
- **第 2 轮**:Tester#2 **passed**(lint/typecheck/build 干净;api 155/155、web 87/87、database 180/180、worker 95/95、hulane-adapter 11/11、opencode-adapter 40+2 门禁 skip、examples 11/11、wb-021 5/5、workbench 根 7/7、根 npm test 208/208、check:syntax 干净、specs pin 8/8;**全套 e2e --retries=0:98 passed / 4 双门禁 skip / 0 failed**,real-workspace 首例通过无级联,e2e 数据目录 user_version 实测 18;变更范围 49 文件逐文件对账一致,hulane/ 零 diff、schema.ts 纯追加零删除行)。Reviewer#2 **approve**(返工单点正确且非弱化、第 1 轮 approve 结论成立[关键行号零漂移]、C1/C2/C3 未被静默修复——处置正确:恢复语义需自己的 Gate A)。
- **非阻塞发现,记录为后续收口项(Reviewer#1 提出,Reviewer#2 复核维持,不阻断本单)**:
  - **C1**:进程在 run 执行中被杀/崩溃/重启后,running 行成孤儿,同套件再启动将永久 409(ux_test_runs_active 语义忠实实现,无清扫/恢复路径)——known limits 补披露;孤儿 running 恢复语义(如启动时判 error)属新行为,需走自己的 Gate A。
  - **C2**:路由 `setImmediate(() => { void executeTestRun(...) })` 无 .catch,兜底 finish 再抛时可能成 unhandled rejection——建议后续包一层兜底。
  - **C3**:报告盘外篡改→端点 409 分支(test-runs.ts:63-64)无负向测试——建议补"篡改文件→409"一案。
- **文档勘误(O1,随本收口修正)**:Gate A 包与 proposal/handoff/specs.test.mjs 注释的"8S/八个场景"为算术笔误,实际 **4R/9S(2+5+1+1)**——proposal.md:36、handoff 第 7 行、specs.test.mjs 注释三处已更正;spec.md 与 delta.md 正文正确未动,钉住断言只钉需求数不受影响。
- Tester 附加建议(human-confirmation 项):面板明暗主题实际渲染、键盘焦点环、reduced-motion 无自动化覆盖,建议人工点验一次。

### 结论

Tester#2 passed × Reviewer#2 approve(第 2 轮,返工 1/3 后)→ 编排者分块提交、授权推送、建 PR(Refs #121),进入 verify/合并流程。
