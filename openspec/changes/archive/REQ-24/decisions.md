# REQ-24 决策史(工单 REQ-32 / WB-028 收尾单:Origin/Host 加固、集中负向矩阵、威胁清单与生产验收边界)

裁决来源:Gate A 审批包(Issue #145 评论 7551408426,2026-12-09,经
`gh api repos/hutong236/hulane-opencode/issues/comments/7551408426` 逐字取回,以包原文为准)。
delta = ADDED 1R/4S(包原文逐字落盘,一字未动;包首"1R/4S"与正文一致,无计数勘误)。

## D0 工单号与归档目录号解耦

实查 `openspec/changes/archive/` max = REQ-23(REQ-31/WB-027 CP1 占用),本单落位 max+1 =
**REQ-24**;工单号 REQ-32 与归档目录号解耦的既有规则照旧(REQ-22 先例)。**本目录 REQ-24
与工单体系中的 REQ-24(WB-024 Shell 容器三探针,已 CLOSED)完全无关**,仅是归档目录编号。

## D1 项目白名单维持"注册即授权+反逃逸校验"(转录)

项目目录白名单不引入新模型:注册即授权的语义维持,配合既有反逃逸校验
(嵌套路径/symlink 拒绝,`project-path-guards.spec.ts`/`project-path-reasons.spec.ts`)。
「本机任意 git 仓可注册」写入 `docs/06` 威胁清单为**已接受风险**(单用户本地工具的边界,
见 docs/06 §2 W7)。

## D2 draft_deleted 审计缺口留 REQ-23 后续单(转录)

REQ-31 known limit ⑧(工作流草稿删除无审计事件,action 枚举无 draft_deleted)不入本单,
留 REQ-23 后续切片处理,保持本单红线清晰。docs/06 未完成条件表逐项标注(见 docs/06 §4)。

## D3 docs/04 §0 过时状态表刷新属本单(转录)

docs/04 §0 状态表停留 2026-11-17("分支保护 FAIL/Rulesets FAIL/沙盒 NOT RUN"),
已被 REQ-22~28 的实跑进展推翻(沙盒三仓已建、Gate C node/go/vue 三沙箱复制达标、
Ruleset verify 全绿、依赖安全 0 vulnerabilities 等)。本单刷新为当前事实,
刷新后结论:开发基线验证充分,**生产安全验收仍未完成**,权威状态以 Issue #3 为准。

## D4 shell.spec 间歇失败独立小单(转录)

`workbench/e2e/shell.spec.ts` 的 strict mode 间歇失败已在基线 `ba39862` 复现
(REQ-23 decisions.md R4 记录,pre-existing),与本单零关联;独立小单处理,不入本单。
本单全量 e2e 若命中该间歇失败,按既有记录如实定性,不以本单代码归因。

## D5 默认允许集语义与注入 seam(实现层)

默认判定 = loopback 同站模式:`http://(127.0.0.1|localhost|[::1]|::1)[:port]`,**端口任意**
(scheme 仅 http,与包文"loopback 同站(http://127.0.0.1[:port]/...)"措辞一致)。该模式
天然覆盖 Web 自身三来源(127.0.0.1:3000/localhost:3000/[::1]:3000)与 API 自身 4000 端口。
`buildApp({ originGuard: { allowedOrigins } })` 注入精确允许集时**替换**默认模式(不是并集),
使测试可证明"允许集之外的 loopback 形态也被拒"(config-scan globalRoot 先例的 options seam)。
Host 头缺失(HTTP/1.0)放行——rebinding 权威在 Host 名本身,协议层自行处理 HTTP/1.1 的
Host 必带;Host 检查全方法生效,Origin 检查仅不安全方法(包文与 delta 逐字语义)。
`Origin: null`(sandboxed iframe/重定向)非 loopback 形态,拒绝(测试锁定)。

## D6 零副作用的实现与断言(实现层)

拒绝发生在 Fastify `onRequest` 钩子——先于 body 解析、一切 handler 与数据库访问;返回
`reply.code(403).send(...)` 终止生命周期,不存在"先入库再回滚"。测试以注册项目计数
前后不变断言零副作用(forged/null 两个 403 各断言一次);响应体仅 `{ error }` 固定文案,
不回显 Origin/Host 值(不泄露探测面)。

## D7 校准结论:vite 代理 Origin 实测形状(实现层)

实读 `workbench/apps/web/vite.config.ts`:dev server 绑定 `127.0.0.1:3000`,`/api` 代理
指向 `http://127.0.0.1:4000` 且未设 `changeOrigin`(http-proxy 默认 false)→ 浏览器 Origin
与 Host 均原样转发:API 实收 `Origin: http://127.0.0.1:3000`、`Host: 127.0.0.1:3000`,
两者皆 loopback 形态 → 默认模式下全链路放行。e2e 全量 29 spec --retries=0 通过为
本判定的最终实证(全 UI 中断即判定过严的兜底)。

## D8 specs pin 的 requirementCounts 语义(实现层)

工单散文"requirementCounts=4"把场景数读进了 pin 名;`requirementCounts[capability]` 是
该能力**需求数**(先例:cross-project-scheduler 9R→9)。包正文 delta = ADDED 1R/4S,
故 `test/specs.test.mjs` 钉 `workbench-api-hardening = 1`,四个场景由 delta 校验块与主规格
`#### Scenario` 逐字锁定;capabilities 精确断言 20→21 与 archivedIds+REQ-24 照常更新。
与包文无冲突(包首"1R/4S"以正文为准,无计数勘误)。
