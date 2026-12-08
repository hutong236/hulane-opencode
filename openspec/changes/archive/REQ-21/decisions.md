# REQ-21 决策史（裁定日志）

按裁定时间排序；每条含依据与代码证据。Gate A 批准：GitHub Issue #123 评论 7520089514
（需求 + Planner 摘要 + 裁决 D1–D5 + spec delta 全文 4R/9S + 页面设计处置，全文经
`gh api repos/hutong236/hulane-opencode/issues/comments/7520089514` 逐字取回并以包原文为准；
包首"8S"为算术笔误，实际 9 场景，以 delta 正文为准——REQ-20 O1 同款勘误先例）。
实现分支：`feat/requirement-acceptance`（基于 origin/main `c308c22`，workbench 依赖已 npm ci）。
工作单号为 REQ-21。

## D1 能力名 workbench-requirement-acceptance：新 spec（Gate A 裁决，逐字采纳）

- 裁决：新能力 `workbench-requirement-acceptance`，ADDED 4R/9S（唯一不可改决策 2S / 服务端硬性
  不变量 4S / 报告版本化可审计 2S / 驳回返工追溯 1S），delta 全文见本目录 delta.md（与 Gate A 包
  正文逐字一致），主规格合并随本 PR 完成。
- 实现：`openspec/specs/workbench-requirement-acceptance/spec.md`（Purpose 按实读代码校准 +
  四需求九场景逐字落位）；`test/specs.test.mjs` capabilities 18→19、requirementCounts 钉 4、
  archivedIds 增 "REQ-21"、expectedGroups 增 `"REQ-21": ["ADDED"]`、delta 需求名逐字钉住。

## D2 一版本一条终局决策，重议须出新版本（Gate A 裁决，逐字采纳）

- 裁决：验收为独立审计层，决策针对版本；每个需求版本至多一条 accepted/rejected 记录
  （UNIQUE(requirement_version_id)），行携带 requirement_version_id + 该版本内容 sha256；
  决策一经落库不可改删，重复决策 409；报告快照不可变（触发器拒 UPDATE/DELETE，
  照 requirement_versions 先例）。
- 实现：迁移 19 三表纯追加；repository.createDecision 在 BEGIN IMMEDIATE 事务内先查后插
  （pre-check 给冲突自己的报错、UNIQUE 索引兜底竞态），version_sha256 从 requirement_versions
  行内重读（authoritative）；报告/决策/事件同事务落库或全不落；api 双 accept / accept 后 reject
  均 409（数据库与 api 层各钉）。

## D3 Gate 集合=关联 runs 审批无 requested/rejected/revoked，不按 kind 过滤（Gate A 裁决，逐字采纳）

- 裁决：INV-2 检查需求关联运行的全部审批行，凡 decision ∈ {requested, rejected, revoked} 即阻断，
  不按 gate_kind/source 过滤。
- 实现：approvals JOIN workflow_runs JOIN work_items（requirement_version_id = 决策版本）取全量
  审批行再过滤三状态，事务内重读；api 测试以 decision='requested' 的 legacy 形状审批行钉 409
  逐项原因。

## D4 不推进 requirements.status，验收针对版本，expectedReportId 防绑旧报告（Gate A 裁决，逐字采纳 + 机制细化）

- 裁决：不动 requirements 状态机（draft→reviewed→approved→archived 原样，归档走既有转换）；
  决策与报告携带 version_sha256（该版本内容 sha256）；决策时冻结快照落库，预览 GET 不落库；
  决策携带 expectedReportId 防绑旧报告。
- 实现（机制细化，见 I2）：预览与决策都全量重建报告；快照防篡改用 stored bytes sha256
  （report_sha256 = sha256(canonicalJson(report_json))，列存强校验）；expectedReportId 比对
  facts_sha256（剔除 collected_at/fresh_at 后的规范化事实摘要）——收集时间戳每次采集必变，
  字节哈希永远对不上，事实摘要则任一事实变化即失配（api 测试：预览后注入 requested 审批 →
  accept 409 "报告已过期"）。

## D5 归档目录落位 REQ-21 + 本单不补 workbench 自身 e2e（Gate A 裁决，逐字采纳）

- 情况：本切片工单号为 REQ-21；实查 `openspec/changes/archive/` 最大编号为 REQ-20（REQ-2、REQ-10
  历史缺号不影响 max 判定），归档落位 archive max+1 = REQ-21。工单号与归档号本次数值相同属巧合
  ——映射规则与 REQ-19/REQ-20（工单号恰同）、REQ-18（工单 REQ-17）、REQ-17（工单 REQ-16）一致：
  取实查 max+1，与工单号解耦。
- 实现：本目录（proposal/delta/decisions 三件）+ specs.test.mjs pin 如 D1；workbench 自身不补
  e2e（D5），覆盖在 database（升级/约束/触发器/决策/事件/rework）、api（状态聚合、四类 409 逐项
  原因、全绿 201、驳回、并发双 accept 一胜一 409、expectedReportId、400/404）、web（decoder 严格
  性 + 面板五态静态渲染）。

## 页面设计处置：原型暗色 P0 不传导进实现（Gate A 收口处置，硬性要求）

- 情况：设计循环 3 轮用满（8/10 → 8/10 → 6/10），第 3 轮补拍暗色失败态暴露 P0（原型暗色下切换器
  未选中项、INV 编号/标题、项目卡元数据、历史表等文本不可读）。处置已批：原型的暗色 CSS 缺陷
  不得照抄进实现；实现层强制 AntD ConfigProvider darkAlgorithm 真实 token（EvidencePanel/
  IntegrationTestsPanel 的既有实现已在真实应用验证），Tester/Reviewer 在真实应用验证暗色渲染
  （逐项对比 ≥4.5:1）。最终轮其余意见（冻结态"复制 V{n} 为新草稿"可见入口、操作人可见 label、
  文案校对、打印 Tag 符号冗余）转实现要求。
- 实现：AcceptancePanel 全部颜色来自 useToken（colorErrorBg/colorError/colorFillQuaternary 等）与
  antd 预设 Tag 色；仅两处 style.css 类（acceptance-case-fail 行强调）照 integration-* 先例走
  `.theme-dark` 令牌翻转（同一 antd red ramp 档位，REQ-20 已过评审）；原型暗色 CSS 零复制；
  打印 @media print 隐藏 .acceptance-actions/.acceptance-head-extra、强制展开 .acceptance-cases[hidden]；
  冻结态含"复制 V4 为新草稿"可见 ConfirmAction 入口；操作人输入可见 label（for/id 关联）。
  明暗主题实际渲染对比度由 Tester 在真实应用逐项验证（本单交付说明中的未验证事项）。

## I 实现裁决（Gate A 授权范围内的机制细化，均记录在此备复核）

### I1 驳回不受不变量门槛约束，任何时刻可用；INV-5 仅报告呈现

- 裁决依据：Gate A 测试计划"驳回任意时刻"；delta 正文只约束 accept（"验收 accept SHALL 由服务端
  …逐项校验"）；包摘要"INV-5 环境汇总仅报告呈现"。
- 实现：repository.createDecision 仅在 decision='accepted' 时对 gating=false 的不变量抛
  AcceptanceInvariantsError；reject 时不变量结论仍冻结进快照供审计；INV-5 恒 pass、gating=false、
  面板以"仅呈现"中性 Tag 展示。数据库测试钉"失败不变量下 reject 照常落库且快照带失败结论"。

### I2 expectedReportId 的哈希基线=事实摘要（D4 细化）

- 见 D4。preview 返回 report_sha256（字节）与 facts_sha256（绑定用）；面板发送
  expectedReportId=facts_sha256；服务端决策时对重建报告重算 facts_sha256 比对，失配 409。
- 理由：报告含 collected_at/fresh_at 等采集时间戳，逐次必变；若 expectedReportId 比对字节哈希，
  该防线永远触发，形同虚设。事实摘要剥离且仅剥离这两类时间戳键，其余全量参与。

### I3 INV-1/INV-3 的空集语义 fail-closed

- INV-1：零子任务=缺必要子任务阻断（delta 明示）；子任务存在但未派发出执行工作项（零工作项）
  同样阻断（"其执行工作项 completed"——无执行证据不得通过）。
- INV-3：套件集合= test_runs 中出现过的全部 DISTINCT suite_id（含只有 running 行的套件——该套件
  无任何已结束运行=证据缺失阻断）；test_runs 全空=没有任何集成测试运行（证据缺失）阻断；
  HEAD 不可读 fail-closed（照 WB-023 D5 先例）。api 测试分别钉"无任何 run"与"仅 failed run"两案。

### I4 报告的项目分组与 per-case 归属

- 项目块=按 project_id 分组的证据行（每组 delivery_status 聚合：任一未合并即取该行状态，全部
  合并才计 pr_merged；ci_failed 有真即真）；per-case=每套件最新已结束 run 的 test_run_cases 按
  service==项目 slug 过滤（test_runs 无需求绑定，服务名即归属）；验收条目覆盖=版本 acceptance
  criteria 与子任务 acceptance_json 的 id 差集，机械计算不虚构。
