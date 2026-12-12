# workbench-requirement-acceptance Specification

## Purpose

承载工作台 WB-024（REQ-21，Gate A 已批，需求源 Issue #28 M5 收尾件）需求级验收 Domain 的行为基线：
聚合项目工作流、交付证据、集成测试运行与审批，生成需求级 JSON 报告快照，并以服务端硬性不变量强制
验收决策。验收是独立于 requirements 状态机的审计层（D4：不动 draft→reviewed→approved→archived），
针对不可变的需求版本：每个版本至多一条 accepted/rejected 终局决策（D2，UNIQUE 强制），行携带
version_sha256 钉死追溯；决策时冻结不可变报告快照（report_json + sha256 + 逐项不变量结论，
UPDATE/DELETE 触发器拒绝）；accept 由服务端在同一事务内逐项复验（INV-1 子任务全部 queued 且工作项
completed、INV-2 关联 runs 审批无 requested/rejected/revoked（D3 不按 kind 过滤）、INV-3 每套件最新
已结束 run succeeded 且 code_commit_sha==决策时 HEAD、INV-4 交付全 pr_merged 且无 CI 失败/无不一致/
PR 通道非 unknown），任一不满足 409 逐项原因，前端置灰只是呈现；INV-5 环境汇总仅报告呈现不作为门槛。
git/MCP 慢读事务外收集冻结，SQLite 事务内只复验库级项；决策携带 expectedReportId 防绑旧报告；
驳回任何时刻可用且必填原因；返工以 rework_requested/rework_linked 审计事件把被驳 version_sha256 与
新草稿版本 id 回链，新版本验收从零开始。Web 面板按已批准页面设计挂需求详情（EvidencePanel 之下，
不新增路由），打印 @media print 隐藏操作区并强制展开明细。本规格描述的行为由实读的
`workbench/apps/api/src/acceptance.ts`、`workbench/apps/api/src/evidence.ts`、
`workbench/packages/database/src/{schema,acceptance}.ts`、`workbench/apps/api/src/app.ts` 与
`workbench/apps/web/src/components/AcceptancePanel.tsx` 校准。

## Requirements

### Requirement: 验收决策每需求版本唯一且不可改
系统 SHALL 将验收决策存储为独立于 requirements 状态机的审计层:每个需求版本至多一条
accepted/rejected 决策记录,行上 SHALL 携带 requirement_version_id 与该版本内容 sha256;
决策一经落库,验收域自身 MUST NOT 提供任何修改或删除路径,决策记录 MUST NOT 经任何验收端点
被删除——仅随整条需求的删除通道在同一事务离开系统(REQ-49,workbench-requirement-registry
能力);重复决策 MUST 以冲突失败。

#### Scenario: 同版本二次决策被拒
- WHEN 对已有 accepted 决策的需求版本再次提交 accept 或 reject
- THEN 请求以 409 失败,决策记录不变

#### Scenario: 决策绑定版本哈希
- WHEN 读取任一验收决策
- THEN 能同时得到 requirement_version_id 与该版本的 content_sha256

#### Scenario: 决策记录仅随需求整删离开
- WHEN 对验收记录单独调用任何验收端点寻求删除
- THEN 不存在这样的端点，记录不变；仅整条需求删除时随同一事务消失

### Requirement: 验收受服务端硬性不变量强制
验收 accept SHALL 由服务端在同一事务内逐项校验:该版本全部子任务已排队且其执行工作项
completed、关联运行无未决/被拒审批、每套件最新已结束集成测试运行 succeeded 且其代码
commit SHA 与当前工作台 HEAD 一致、全部代码证据交付状态为 pr_merged 且无证据不一致;
任一不满足 MUST 以带逐项原因的冲突失败,前端状态 MUST NOT 能绕过服务端校验。

#### Scenario: 未合并 PR 阻止验收
- WHEN 某项目工作区交付状态为 pr_opened(PR 已开未合并)时提交 accept
- THEN 服务端以 409 拒绝并注明该项目未合并,决策不落库

#### Scenario: 过期测试 SHA 阻止验收
- WHEN 最新 succeeded 运行的 code_commit_sha 与当前 workbench HEAD 不一致时提交 accept
- THEN 服务端以 409 拒绝并注明版本过期

#### Scenario: 失败 Gate 阻止验收
- WHEN 需求关联运行存在 decision=requested 的审批行时提交 accept
- THEN 服务端以 409 拒绝并注明未决审批

#### Scenario: 无测试证据阻止验收
- WHEN 某套件无任何已结束的测试运行时提交 accept
- THEN 服务端以 409 拒绝并注明证据缺失

### Requirement: 验收报告版本化且可审计
系统 SHALL 在决策时生成需求级 JSON 报告快照(含各项目证据、测试用例明细、审批与子任务
汇总、逐项不变量结论)并落库,报告行 SHALL 携带 sha256 且行内容 MUST NOT 被更新——由内容
哈希与存储层无 UPDATE 路径保证(迁移 23 按业主 2026-12-11 决策移除触发器级强制,PR 与迁移
注释明示);报告行仅随整条需求删除通道离开(REQ-49);Web SHALL 提供可打印报告视图并支持
按项目与测试用例钻取。

#### Scenario: 三项目证据各归其位可钻取
- WHEN REQ-001 三项目均有工作项证据与测试用例行
- THEN 报告按项目分组给出交付状态与 per-case 明细,可按服务和用例展开

#### Scenario: 报告快照防篡改
- WHEN 读取任一历史报告并尝试直接改写报告行
- THEN 其内容 sha256 与存储一致且存储层无更新路径,报告行仅随整条需求删除通道消失

### Requirement: 驳回产生可追踪返工记录
驳回 SHALL 记录独立于验收决策的原因与 actor;返工 SHALL 以审计事件关联被驳版本,并在
基于该版本创建新草稿版本后将新版本 id 回链,新版本的验收 SHALL 从零开始且可追溯到原版本。

#### Scenario: 返工可追到原版本
- WHEN 对被驳版本执行返工并创建新草稿版本
- THEN 返工事件同时记录被驳 version_sha256 与新版本 id,新版本首份报告可引用该链路
