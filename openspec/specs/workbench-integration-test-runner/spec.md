# workbench-integration-test-runner Specification

## Purpose

承载工作台 WB-023（REQ-20，Gate A 已批，需求源 Issue #27 M5 P1）跨服务契约测试的行为基线：以真实 HTTP
验证 CMDB→Automation→Monitoring 业务链路（REQ-001），接口不匹配或服务不可用必须真实失败，不由 LLM
主观判断成功。运行器在 127.0.0.1 ephemeral 端口进程内真实启动三示例服务实例并经 HTTP 驱动（裁决 D3，
不走 compose；transport 预留 in-process|compose），每个响应按契约机判校验，任何失败标明关联服务；服务
不可用或超时记为 failed 并注明原因，绝不记 skip、绝不判成功。套件代码内声明式版本化（suites/req-001.ts，
裁决 D5），run 启动时落不可变快照 suite_json+suite_sha256、workbench 代码 commit SHA（fail-closed，拿不
到拒绝启动）、契约 sha256 与各服务 schemaVersion，四元组钉死代码版本；同一套件至多一个 running（部分
UNIQUE 索引，重复启动 409，裁决 D4）；执行在 API 进程内异步，不挂 jobs 队列。运行结束于数据目录
`test-reports/<runId>/` 落 junit.xml（通用 `<testsuites>` 结构，无新增三方依赖）与 report.json（裁决
D6），DB 记路径与 sha256，API 提供下载端点并回验哈希。故障注入做在 launcher seam
（strip-environment/corrupt-schema），注入模式跑同套件必失败且标明服务。Web 面板按已批准页面设计挂
既有 /integration 占位路由（裁决 D7，不新增路由），纯 React 文本渲染。本规格描述的行为由实读的
`workbench/apps/api/src/integration-tests/{launcher,runner,reporter}.ts`、
`workbench/apps/api/src/integration-tests/suites/req-001.ts`、`workbench/apps/api/src/test-runs.ts`、
`workbench/packages/database/src/{schema,test-runs}.ts`、`workbench/examples/*` 与
`workbench/apps/web/src/components/IntegrationTestsPanel.tsx` 校准。

## Requirements

### Requirement: 集成测试运行器 SHALL 版本化持久化套件定义与运行结果
Workbench API SHALL 在每次集成测试运行启动时,将套件定义的不可变快照(suite_json + suite_sha256)、
workbench 代码 commit SHA、契约 sha256 与各服务 schema version 一并写入 test_runs 行;
任何运行结果 SHALL 能追溯到明确的代码版本。

#### Scenario: 运行记录绑定代码版本
- WHEN 通过 POST /api/test-runs 启动 req-001 套件
- THEN 创建的 test_runs 行包含 suite_json、suite_sha256、code_commit_sha(40 hex)、contract_sha256 与 services_json,且 status 为 running

#### Scenario: 重复运行互相隔离
- WHEN 对同一套件连续启动两次运行
- THEN 产生两行独立 test_runs(不同 id),旧行不被修改,运行内数据互不可见

### Requirement: 集成测试运行器 SHALL 以真实 HTTP 验证 REQ-001 跨服务链路并按服务归属失败
Runner SHALL 在 127.0.0.1 ephemeral 端口真实启动 CMDB/Automation/Monitoring 三服务实例并经 HTTP 驱动;
每个响应 SHALL 按契约(REQ-001 targetContracts 与服务 schema)机判校验;任何失败 SHALL 标明关联服务;
服务不可用或超时 SHALL 记为 failed 并注明原因,SHALL NOT 由主观判断标记成功。

#### Scenario: 正确实现下链路全部通过
- WHEN 三服务实现 REQ-001 v2(environment 写入/409 拦截/环境过滤)后运行完整套件
- THEN 全部 case passed,run 状态 succeeded

#### Scenario: environment 字段缺失时失败并标明服务
- WHEN 以 strip-environment 注入模式运行(响应缺 environment 字段)
- THEN 相关 case failed、error 注明缺失字段与关联服务(如 cmdb),run 状态 failed

#### Scenario: 契约被改坏时失败
- WHEN 以 corrupt-schema 注入模式运行(服务返回的 schema 与契约不一致)
- THEN 校验 case failed 并标明服务,run 状态 failed

#### Scenario: 服务不可用真实失败
- WHEN 某服务启动失败或 health 不达
- THEN 依赖该服务的 case 记为 failed(error 注明 unavailable/timeout),不记 skipped、不判成功

#### Scenario: 超时记为失败
- WHEN 某 case 超过其超时上限
- THEN 该 case failed 且 error 含 timeout,运行器继续执行其余 case

### Requirement: 集成测试运行 SHALL 生成 JUnit 与 JSON 报告并可经 API 获取
Runner SHALL 在运行结束时于数据目录生成 junit.xml 与 report.json,DB SHALL 记录其路径与 sha256,
API SHALL 提供报告下载端点。

#### Scenario: 报告落盘且可下载
- WHEN 一次运行到达终态
- THEN <dataDirectory>/test-reports/<runId>/ 下存在 junit.xml 与 report.json,DB 存其 sha256,GET /api/test-runs/:id/report/junit.xml 返回该文件

### Requirement: 集成测试运行 API SHALL 支持启动、查询与并发防护
API SHALL 提供 POST /api/test-runs(启动)、GET /api/test-runs(列表含计数)、
GET /api/test-runs/:id(明细含每 case 行);同一套件存在 running 行时 SHALL 拒绝再次启动(409)。

#### Scenario: 并发启动被拒绝
- WHEN 套件已有 running 运行时再次 POST /api/test-runs
- THEN 返回 409,不产生第二行 running

### Requirement: 运行行与磁盘报告清理
系统 SHALL 提供集成测试运行的单条删除与批量清理：DELETE /api/test-runs/:id 对终态
(succeeded/failed/error)运行返回 204 并尽力删除 <dataDirectory>/test-reports/<runId>/
报告目录（磁盘删除失败 SHALL 记录日志且不使请求失败——行删除是权威事实）；running 运行
MUST 以 409 拒绝。批量 DELETE /api/test-runs?before=<ISO> SHALL 只清除早于 before 的
终态运行并返回 {deleted: n}。已删运行的报告下载端点 SHALL 返回 404。

#### Scenario: 终态运行删除并清报告目录
- WHEN 对一个终态且落盘了 junit.xml/report.json 的运行发起 DELETE
- THEN 返回 204，test_run_cases 清零，磁盘报告目录不存在，报告下载端点返回 404

#### Scenario: running 运行拒绝删除
- WHEN 对 status=running 的运行发起 DELETE
- THEN 返回 409，运行行与其在途执行不受影响
