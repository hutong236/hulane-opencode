## ADDED Requirements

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
