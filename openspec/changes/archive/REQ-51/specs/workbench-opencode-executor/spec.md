## ADDED Requirements

### Requirement: 会话记录可删且持有服务拒绝

系统 SHALL 提供项目已记录 OpenCode 会话的删除通道 DELETE
/api/projects/:id/opencode/sessions/:sessionId?actor=:会话路径 SHALL 经 ses_ 形状守卫,actor
必填;本进程持有该项目 OpenCode 服务时 SHALL 以 409(reason server_holds_session)拒绝且零
副作用——持有期间删除记录行会被下一次会话读取复活,文案 SHALL 引导先停止服务;未持有时
SHALL 仅删除工作台自身的会话记录行(复合主键定位),204 成功、未知或重复删除 404 幂等;
宿主侧会话不受影响,MUST NOT 新增宿主删除面,opencode_servers 记录保持替换语义不加删除端点;
任何路径 SHALL NOT 启动、停止或询问任何 OpenCode 服务。

#### Scenario: 持有服务拒绝零副作用

- WHEN 本进程持有该项目的 OpenCode 服务时发起会话记录删除
- THEN 请求以 409 拒绝且 reason 为 server_holds_session,记录行与任何服务状态零变化,未向任何 OpenCode 服务发起请求

#### Scenario: 未持有删记录幂等

- WHEN 本进程未持有服务时对已记录会话发起删除
- THEN 仅该记录行离开(同项目其他会话行与其他项目同名会话行不受影响),响应 204;重复删除与未知会话返回 404,宿主侧会话不受影响
