# workbench-api-hardening Specification

## Purpose

承载工作台 API 回环服务本体的入口加固行为基线(REQ-32,WB-028 收尾单):API 服务对浏览器
跨站伪造(CSRF)与 DNS rebinding 两类入口威胁 fail-closed。携带 Origin 头的不安全方法
(POST/PUT/PATCH/DELETE)必须为 loopback 同站来源,否则 403 拒绝且目标资源零副作用
(拒绝发生在任何 handler 与数据库访问之前);Host 头仅接受 loopback 形态
(127.0.0.1/localhost/[::1],带或不带端口);无 Origin 的请求(同源直连、测试注入、
非浏览器客户端)放行;GET/HEAD/OPTIONS 不做 Origin 校验;允许的 loopback Origin 集合
覆盖 Workbench Web 自身的开发与代理来源(vite dev/代理原样转发浏览器 Origin,端口 3000),
集合可注入(options seam)便于测试。本能力不引入任何鉴权模型、不改变既有路由语义,
由 REQ-32(工单 #145,Gate A 批准)在分支 feat/api-hardening 上交付。

## Requirements

### Requirement: 跨站来源与主机校验
API 服务 SHALL 对携带 Origin 头的不安全方法(POST/PUT/PATCH/DELETE)校验来源:
非 loopback 同站 Origin MUST 以 403 拒绝且目标资源零副作用;Host 头 MUST 仅接受
loopback 形态;无 Origin 的请求(同源直连、测试注入、非浏览器客户端)SHALL 放行;
允许的 loopback Origin 集合 SHALL 覆盖 Workbench Web 自身的开发与代理来源。

#### Scenario: 伪造 Origin 被拒

- WHEN 恶意页面从 http://evil.example 向 http://127.0.0.1:4000 发起 POST 且 Origin: http://evil.example
- THEN 返回 403,目标资源零变更

#### Scenario: Web 自身来源放行

- WHEN Web 经 vite 代理携带 Origin: http://127.0.0.1:3000 调用 API
- THEN 请求正常处理,行为与校验前一致

#### Scenario: 无 Origin 请求放行

- WHEN 测试 inject() 或非浏览器客户端不带 Origin 调用不安全方法
- THEN 请求正常处理

#### Scenario: 非回环 Host 被拒

- WHEN 请求 Host 头不是 127.0.0.1/localhost/[::1] 形态
- THEN 返回 403(DNS rebinding 防护)
