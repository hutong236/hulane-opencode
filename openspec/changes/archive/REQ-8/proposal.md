# REQ-8 Proposal：WB-015——人工审批中心（决策经受控核验通道写入 + 范围绑定与超时收割）

> 归档目录说明：本切片 dispatch 工单号为 REQ-7，但 `openspec/changes/archive/REQ-7` 已被 V3.7.0
> 「Gate A 白名单化」占用（见其 decisions.md D1 先例），决策史落位 REQ-8，与 REQ-5→REQ-12 同理。

## What

给 Workbench 补上「等一个人」的统一入口与安全收口：

- **迁移 13（`approval_center`）**：`approvals` 表 ALTER 新增 source（默认 'legacy'，CHECK 枚举
  web/legacy/ticket/mcp）、gate_kind、target_repository/target_branch/target_pr_sha、
  bound_frozen_sha256（64 hex）、external_work_item_id（REQ-*/BUG-* GLOB）、external_issue_number、
  evidence_event_seq、verified_by、verification_json（json_valid）、expires_at；部分索引
  ix_approvals_open ON approvals(decision,expires_at) WHERE decision='requested'。迁移 1–12 字节
  不动，校验和清单补第 13 行。
- **仓储重构**：`requestGateApproval` 冻结决策范围（运行 frozen_sha256、目标仓库/分支、gate_kind）
  并写入默认 24h 过期窗口；`decideGateApproval` 决策入参从裸 actor 字符串改为**核验回执**对象
  （verified/event/actor/issue_number/proof/source='hulane_mcp'/summary），回执结构校验（缺
  verified、proof 与 `HULANE_APPROVAL <event> <id> revision=<n>` 形状不符、非 hulane MCP 来源均拒）；
  决策落地前重读运行当前 frozen_sha256 与绑定值比对，漂移→拒绝并置 revoked 留原因；决策写入
  verified_by/verification_json/evidence_event_seq。新增审批查询（过滤分页）、过期扫描、置 revoked、
  绑定外部工单方法；超时收割（revoked+步骤 failed『审批超时』+运行 failed+审计）。
- **API 受控通道**（`apps/api/src/approvals.ts`，新）：`ApprovalCenterService` 经
  `@hulane/workbench-hulane-adapter` 的 HulaneMcpClient（per-project client，照 HulaneSyncService
  既有形态）调 `hulane_status`（读取绑定工单与 Issue 号）与 `hulane_transition`
  （approve_requirement，actor=`human:<登录名>`；拒绝事件 hulane 状态机无人工验证对应物，仅要求
  通道与工单可达并如实记录，不发明新语义）。核验成功回执→落库+审计；失败/超时→502 人可读、审批
  保持 requested。路由：GET /api/approvals（两来源队列：本地行过滤分页 + hulane waiting_* 只读，
  不可达按来源明示）、POST /api/approvals/:id/decisions；gate 路由收口为同一通道的委托
  （body.actor→claimedLogin 仅比对输入）；**删除** POST /api/jobs/:jobId/approve（jobs.approve()
  保留为仓储内部方法供核验后决策处理器恢复挂起推进作业）；JobsPanel 裸批准按钮移除。
- **Worker 收割作业**：`approval.expire`——扫 requested 且 expires_at<now 且 source≠legacy→审批
  revoked（审批超时）+步骤 failed+运行 failed+挂起 advance 作业 requestCancel+审计；末尾以新幂等键
  自重排程下一轮（jobs.enqueue 增可选 nextRunAt）；index.ts 在 WORKBENCH_DATA_DIR 守卫内注册。
- **Web /approvals**：第七导航段「人工审批」（不占 /workflows）；`ApprovalCenterPanel` 按批准原型
  `docs/designs/REQ-7.html` 的结构语义实现——通道不可用 Alert、命令条（项目/状态筛选、统计、通道
  状态、时钟、刷新，照 RunMonitorPanel）、队列与证据卡（证明三步/proof 复制降级/风险范围/审计时间
  线/核验回执/受控决策表单：登录名输入行内说明+二次确认+核验中提示+失效与已决状态展示）、hulane
  工单只读快照表；审批状态词表独立（待批/已批准/已拒绝/已失效/已超时）；WorkflowRunsPanel 门禁
  批准/拒绝改造为受控通道提交（弹窗填登录名与工单 ID，经 /api/approvals 决策接口），「本机操作者」
  硬编码删除。
- 规格同步（spec_sync_required=true）：新能力 `workbench-approval-center`（4 需求/7 场景）；
  MODIFIED `workbench-workflow-engine` 两条需求（步骤推进留序审计/审批门挂起与恢复）；决策史归档
  REQ-8；dogfood pin 更新（能力 11→12、归档 +REQ-8、新能力 requirementCounts=4）。

## Why

- WB-013 的门禁决策此前是一条裸 HTTP 通道：`POST /api/workflows/runs/:runId/gate/:stepKey` 收一个
  任意字符串 actor，页面按钮硬编码「本机操作者」，`POST /api/jobs/:jobId/approve` 更是无核验放行。
  授权事实（谁批的、凭什么）完全不受控。Hulane 侧已有完整的人工审批核验实现
  （`verifyHumanApproval`：GitHub 评论+权限+修订一致性），工作台零修改复用（`hulane/` 红线）即可
  把决策的授权锚到 GitHub 评论事实上。
- 门禁挂起没有窗口：一个无人处理的门禁让运行永久 waiting_approval。过期窗口+收割作业把停等变成
  可预期——超时即作废并关闭运行，legacy 存量不受影响。
- 风险：迁移动的只是 approvals 表（新增列全可空或带默认），既有行读 source='legacy' 且永不过期；
  q5 破坏性变更（裸批准路由/按钮删除）已获业主批准。
