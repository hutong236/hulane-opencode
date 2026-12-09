# REQ-32 提案 — WB-028 收尾单:Origin/Host 加固、集中负向矩阵、威胁清单与生产验收边界

工单 REQ-32(GitHub Issue #145),需求源 Issue #32(WB-028,M6 P1)的收尾切片(单 CP)。
Gate A 已批:审批包见 Issue #145 评论 7551408426(重叠裁决 + 真实剩余四点 + 范围裁决 D1–D4 +
spec delta 全文 ADDED 1R/4S,全文经
`gh api repos/hutong236/hulane-opencode/issues/comments/7551408426` 逐字取回并以包原文为准)。
实现分支 `feat/api-hardening`(基于 origin/main `761e586`);归档目录 = archive 实查 max+1
(实查最大 REQ-23 → REQ-24),工单号 32 与归档号 24 解耦,映射记 decisions.md D0;
与工单体系中的"REQ-24/WB-024 Shell 容器三探针"无关,纯目录编号。

## What(做什么)

- **Origin/Host 校验中间件(唯一实质代码)**:`workbench/apps/api/src/origin-guard.ts`(新)
  + `app.ts` 挂载。Fastify `onRequest` 钩子,先于 body 解析与一切 handler/数据库访问:
  ①不安全方法(POST/PUT/PATCH/DELETE)携带 Origin 时,Origin 必须为 loopback 同站
  (http://127.0.0.1[:port] / http://localhost[:port] / http://[::1][:port]),否则 403 零副作用;
  ②Host 头仅接受 loopback 形态(127.0.0.1/localhost/[::1],带或不带端口,大小写不敏感),
  否则 403(DNS rebinding 防护),全方法生效;③无 Origin 的请求放行(保 app.inject 测试与
  非浏览器客户端);④GET/HEAD/OPTIONS 不校验 Origin;⑤允许集可注入(buildApp options seam,
  config-scan globalRoot 先例),默认 loopback 模式天然覆盖 Web 自身来源
  (127.0.0.1:3000 / localhost:3000 / [::1]:3000;vite 代理 `changeOrigin` 默认 false,
  浏览器 Origin 原样转发——实读 `workbench/apps/web/vite.config.ts` 校准)。拒绝响应不回显
  Origin/Host 值。
- **负向安全测试矩阵集中化**:新增 `workbench/apps/api/test/origin-guard.spec.ts`(6 例:
  四象限 + GET 豁免 + 允许集注入,403 零副作用以项目计数前后不变断言);既有负向安全测试
  (path-guards 反逃逸、六组凭据不泄、CAS 冲突、fail-closed 迁移)编目进 `docs/06` §3 矩阵表;
  全量集中运行(7 套件 + e2e 29 spec --retries=0)数字附工单报告。
- **威胁清单与生产验收边界**:`docs/06-安全威胁清单与生产验收边界.md`(新):威胁面清单
  (文件系统逃逸/凭据泄露/跨站/DNS rebinding/MCP 保护策略/危险命令/依赖安全)、已实证边界
  逐项+证据链接、未完成条件逐项(WB-026 CP2/CP3、容器执行器产品化、draft_deleted 审计、
  shell.spec 间歇失败)、生产护栏明文;`docs/04` §0 过时状态表(停留 2026-11-17)刷新为
  当前事实。
- **运维手册补章**:`docs/04` 补安装/升级/迁移/备份/恢复/回滚六环节章节,引用 REQ-25
  双环境四阶段实跑证据与迁移 append-only 回滚语义(回滚=备份恢复)。
- **规格层**:spec_sync_required=true;新能力 `workbench-api-hardening`(ADDED 1R/4S,
  严格按 Gate A 包 delta 落盘);归档 `openspec/changes/archive/REQ-24/{proposal,delta,decisions}.md`;
  `test/specs.test.mjs` pin capabilities 20→21、requirementCounts=4;`docs/SESSION_HANDOFF.md`
  顶部 checkpoint 条目。

## Why(为什么)

审批包"重叠裁决"判定约七成已被 REQ-22~28 与既有能力覆盖,真实剩余四点之首是
**回环 API 对浏览器跨站与 DNS rebinding 零防护**(app.ts 全文无任何鉴权/Origin/CSRF hook)。
Workbench API 只服务本机回环,这是它全部安全声明的根基:跨站页面对不安全方法的伪造请求、
以及把攻击域名解析到 127.0.0.1 的 rebinding 读取,都绕过了"只服务本机"的前提。本片以
入口钩子补上该缺口,拒绝发生在 handler 与数据库访问之前,零副作用可断言;同时保持
无 Origin 放行,使既有全部 app.inject 测试与非浏览器客户端零改动兼容。其余三点是文档与
测试编目收尾:把散落的负向测试集中成可审计的矩阵,把"已实证边界/未完成条件"写成不会被
误读为生产放行的清单(护栏明文:工作台功能完成 ≠ Hulane 生产级验收,#3 仅业主签字关闭)。

## 非目标(红线)

- 不实现配置写入功能(WB-026 CP2/CP3 属后续单)、OS 沙盒产品化、生产放行决策;
- 不替代 Issue #3(生产 Gate/Ruleset/发布/OS 沙盒事项仍由 #3 追踪);
- hulane/ 主插码与既有 19 个能力规格零改动(新增能力除外);
- 既有全部 app.inject 测试零改动通过;全量 e2e(29 spec)零失败是本单验收硬标准;
- 不动 3000/4000 端口(若 e2e 需要先 lsof 查,被占则报告不杀)。
