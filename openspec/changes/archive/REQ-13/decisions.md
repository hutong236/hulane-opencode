# REQ-13 决策史（裁定日志）

按裁定时间排序；每条含依据与代码证据。Gate A 批准：Issue #96 评论 7373106470（含四发现选定
方案、六项 scope_question 裁定、delta 全文 4R/11S（标题原笔误 10S）、页面设计 false 裁定、不修清单）。对应实现
分支：`fix/gui-accept-p1p2`（基于 main `2f7c5ed`）。工单 BUG-8 与归档目录号解耦（见 D6）。

## D1 F1 方向：仅桥接，不做显式建单入口（scope_question q1）

- 情况：`work_items` 无生产创建入口，页面无从得知可启动 UUID。选项有 (a) 桥接、(b) 显式建单
  API+表单、(c) 双轨。
- 裁定：**(a) 仅桥接**（queue 时点）+ 列表端点/选择器解决可见性。实读依据：`work_items` 的
  全部生产读点（jobs.ts 启动校验与推进入队、approvals.ts 核验通道、workflow-advance.ts 的
  repo_root、workflows.ts createRun 校验与列表 join）都是「拿 project_id/repo_root 去接执行链」，
  语义上就是「已交接子任务」的投影；显式入口会与 WB-008 确认流重复并产生两个创建口与状态漂移。

## D2 F1 桥接时点：queue，不是 dispatch/confirm（scope_question q2）

- 裁定：**queue**。依据：migration 8 注释「queued 是后期执行阶段读取的交接」与语义精确对齐；
  queue 单向且 queued 子任务拒删（`subtasks.ts` remove 的 handed over 守卫），工作项不成孤儿；
  CAS 失败即整体回滚，天然幂等无需额外去重；draft/confirmed 阶段零副作用，与「draft 对执行方
  不可见」的既有不变量一致。若 confirm 时建行，confirmed 可删会留孤儿且 queue 还要补状态回写。

## D3 external_key 语义：= 子任务 id，不放 REQ-x（scope_question q3）

- 裁定：**external_key = 子任务 id**（UUID 文本），借 `UNIQUE(project_id, external_key)` 作数据
  库层防重兜底；`{subtask_id, title}` 入 payload_json。**不放 hulane 工单号**——REQ-x 属
  WB-009 的 `requirement_work_item_links`/`external_work_item_refs` 域（两张不同的「工单」表），
  两域严禁混列；工单号与执行绑定行没有一对关系（一张工单可对应多个项目侧执行行）。

## D4 F4 方向：/workflows 挂既有面板，/runs 一字不动（scope_question q4）

- 裁定：**(a) /workflows 渲染 WorkflowRunsPanel**，RunMonitorPanel 折叠区（含
  WorkflowRunsPanel/JobsPanel）原样保留，routes.ts 文案不动（挂载后「编排受控执行流程」即为
  如实描述）。依据：real-workflow/real-approvals 等验收 e2e 全在 /runs 上依赖折叠面板与启动
  表单（real-workflow.spec.ts:137 `getByLabel('执行工作项 ID')`），面板只能加挂不能搬走；
  备选 (b) 仅改文案被否——面板已存在且可用，占位是假话而非谦虚；全仓 grep 无测试断言占位文案。

## D5 F2 delivery_reason 取值：固定默认文案 + 可选覆盖（scope_question q5）

- 裁定：**模块常量默认文案**「工作台离线建单：无独立发布诉求，按批次随合并后的批量发布出镜像」，
  并接受 `body.create.deliveryReason`（string，trim 后非空且 ≤500 字符，非法 400）显式覆盖。
  依据：控制面 `state-machine.mjs:246-247` 只校验非空（「Non-runtime delivery policy requires
  delivery_reason」），文案语义由 workbench 自担；默认文案贴合本单 delivery_required=false +
  skip_allowed=true 的批量发布策略；`hulane/mcp/tools.mjs` schema 已有该字段，`hulane/` 零修改。

## D6 归档目录 = REQ-13，工单号与目录号解耦（scope_question q6）

- 情况：本单工单号为 BUG-8（本地计数会给出 REQ-8，与 GitHub Issue #96 亦不同）；archive 目录
  已占 REQ-1/3/4/5/6/7/8/9/11/12（REQ-8 已被 REQ-7 决策史占用、REQ-6 亦存在），空闲号 2/10
  语义易混。
- 裁定：归档落位 **`openspec/changes/archive/REQ-13/`**——按 REQ-12（工单 REQ-5、目录取
  archive max+1）、REQ-8（工单 REQ-7、目录避让）先例，取 archive 最大号 12+1=13。工单号、
  GitHub Issue 号、目录号三者解耦，本文件即裁定记录。

## D7 F3 规格归属挂 workbench-work-item-sync，不新建能力（规划 q7）

- 裁定：适配器默认命令的 Requirement 挂 **workbench-work-item-sync**——其 Purpose 明言「一切外部
  读写经 hulane-control MCP 适配器」，适配器是它的受控通道部件。不新建能力（新建要动
  specs.test.mjs capabilities 清单与 dogfood 结构，收益低）。

## D8 缺失指引文档的回退口径（规划 q8）

- 情况：仓内没有 `docs/frontend-ui-guidelines.md` 与 `docs/backend-guidelines.md`（只有 01-04
  中文设计文档），无从引用。
- 裁定：回退到仓内既有惯例——前端 antd5 + ConfigProvider 主题 token、全控件 aria-label、中文
  文案、light/dark 由既有 theme 算法统一；后端 Fastify handler → WorkbenchDatabase →
  `failure()` 哨兵错误映射（jobs.ts 模式）、响应平铺 `{ runs: ... }` 风格、不回显路径。

## D9 P3 三项不修（范围裁定）

- **favicon 404**：不修，纯静态资源缺失，不影响任何验收路径。
- **antd 在 React 19 的静态方法告警**：不修，`Modal.confirm` 静态调用在 React 19 下不渲染已是
  既有事实，REQ-7 已用共享 ConfirmAction 绕开（WorkflowRunsPanel 门禁按钮即是），剩余告警为
  已知噪声。
- **Issue #15 无 GUI 面**：不修，属设计事实（模型/Agent/Skill/MCP 管理尚未开放，settings 页
  已有说明文案），非缺陷。

## D10 两项出圈决定（范围裁定）

- **`work_items.status` 不随运行回写**：运行状态由 `workflow_runs` 承载（pending/running/… 是
  运行的词表），work_items.status 保持交接时的 queued；给它加状态机属执行域新写点、跨表回写，
  本批不做。
- **不给 WorkItemsPanel/SubtasksPanel 加内部 UUID 展示**：F1 的选择器（列表接口 + 启动面
  Select 回填）已解决「UUID 不可见」的验收诉求；面板内再展示内部行 id 属冗余暴露。

## D11 实现偏离记录（对照方案，如实）

- **fake-hulane 的 openWorkItem 同时把 delivery_reason 存进工单行**：方案只要求「缺 reason →
  isError」的硬化；但验收 AC4 要断言「hulane 侧工单 delivery_reason 非空」，不存字段无从断言。
  控制面 `state-machine.mjs` createWorkItem 本就持久化该字段（`delivery_reason: String(input.
  delivery_reason ?? "").trim()`），fake 镜像存储是对齐而非偏离语义。
- **work-items.spec 的缺 reason 负向用例走「直连 MCP 调用」而非路由**：F2 修复后路由恒带
  reason，缺 reason 只能在绕过路由的直接工具调用中复现；路由级 502 映射回归用
  `FAKE_HULANE_FAIL_OPEN` 注入同文案覆盖。两段合起来等价于验收 AC4 的「缺参回归仍 502 且
  镜像零变化」。
- **deliveryReason 校验为 400 而非 502**：超长/空白的显式覆盖在请求解析处即拒（从未触达控制
  面），与本文件其他输入校验（400）一致；502 只留给控制面工具失败。
- **delta 与主规格措辞来源**：本切片无 gh 权限，Issue #96 评论 7373106470 原文未直接抓取；
  delta 全文取自 Gate A 包的落档转录（规划产物标题记录的 4R/10S（笔误，正文实为 11 场景，见 R2），state.json 亦记录「审批包
  含 delta 全文」），逐句与实读代码校准后写入主规格与本 delta。若与 Gate A 原文有出入，以
  Gate A 包为准，由编排者修订。

## D12 验证记录

- workbench `npm run lint`、`npm run typecheck`、`npm run build` 通过。
- 单测：database subtasks 9/9（含新增交接三断言）、api jobs 6/6（含 work-items 端点用例）、
  api work-items 6/6（含 F2 两条回归）、hulane-adapter 11/11（含 defaultCommand 双基准与
  fake 硬化）、web 新增 workflow-work-items-client 3/3。
- 根 `npm test`（specs pin：requirementCounts 5→6/7→8/5→7、archivedIds +REQ-13、
  expectedGroups +REQ-13）与 `npm run check:syntax` 见验证汇报。
- e2e `--retries=0`：新增 `workbench/e2e/real-work-item-start.spec.ts` 1 passed（排队→列表→
  选择器→启动 201→运行/步骤/推进作业落库、/workflows 无占位、缺失 UUID 404）；验收抽样
  real-workflow + shell + real-subtasks 7/7 passed；real-approvals + real-jobs +
  real-execution-events + work-item-sync 6 passed + 1 双门控 skip；**全量 browser e2e
  88 passed + 2 skipped（两条双门控 real-GitHub/real-CLI 轨）+ 0 failed（1.5m）**。
  验证初期 127.0.0.1:3000/4000 被主工作树 dev server 占用（vite pid 9201 / api pid 9203），
  按约定先报告未擅杀；端口释放后全部跑通，无 unverified 项。

## R2 编排者补录与仲裁（2026-12-03，Tester failed 后）

- **场景计数仲裁（Tester 唯一失败项）**：Tester 实测归档 delta 为 4R/**11S** 而全部在档记录写 4R/**10S**（禁 gh 无法比对原文，按可测代理判败并上有 gh 一方仲裁）。编排者 `gh api` 抓 Gate A 包原文（Issue #96 评论 7373106470）逐行计数：**正文确为 11 个 Scenario（R1 3 + R2 4 + R3 2 + R4 2）**；Reviewer 此前亦已独立做归一化逐字比对并结论「完全一致」。裁定：**归档 delta 与批准正文逐字正确，「10S」系编排者发包标题笔误**（非 Coder 缺陷、无场景丢失）；本段落档时已将 archive/handoff/pin 注释的 10S 统一改为 11S（delta.md 注释、本文件两处、SESSION_HANDOFF 两处、specs.test.mjs 注释「场景十个(3+4+2+1)」→「十一个(3+4+2+2)」）；state.json 与 Issue 机器评论中的历史串不手改（历史记录以本裁定为准）。
- **数据连续性（Reviewer 非阻塞 #2）**：本改动**前**已处 queued 的存量子任务没有 work_items 行，且 CAS 要求 status='confirmed' 无法重排——它们不会出现在启动面。遵守无迁移红线不做回填；如实记录：若真实库存量 queued 行需要启动面可见，属后续独立小单（重排或一次性回填脚本），本批 decisions 不掩盖该缺口。
- **比对 caveat 关闭（Reviewer D11.4）**：decisions 早先「delta 措辞未抓 gh 原文」的悬置 caveat 已由两方关闭——编排者抓原文仲裁 + Reviewer 归一化逐字比对，**结论：归档 delta 与批准正文一致**。
- **e2e 负载 flake 定性（Tester 实测）**：第 1 次全量 1 例 real-execution-events 失败（失败点两跑各异、孤立重跑与第 2 次全量全绿、断言路径不涉改动文件）→ 定性 test_infrastructure 负载 flake，非本批缺陷；终数以两跑一致的 **88 passed + 2 双门控 skip + 0 failed** 为准。
