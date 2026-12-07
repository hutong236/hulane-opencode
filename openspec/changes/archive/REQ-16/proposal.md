# REQ-16 Proposal：WB-017 多项目 Git Worktree 与 OpenCode Session 工作区隔离

（工单号为 REQ-13（GitHub Issue #108，需求源 Issue #21）；归档目录落位 REQ-16——既有 `archive/REQ-13/`
已被 GUI 验收 P1/P2 修复批占用，最大编号 REQ-15，工单号与归档目录号解耦为既有先例，见 decisions.md D1。）

## What（改什么）

给工作台落 Workspace Manager（Gate A 批准：Issue #108 评论 7471400090，含 delta 全文与裁决 D1–D5）：
执行工作项在专属 Worktree 内执行并复用 Hulane 既有门禁——

1. **迁移 15 `work_item_workspaces`**（packages/database）：纯增量两张表——`work_item_workspaces`
   （project/work_item 双 FK RESTRICT、hulane_work_item_id GLOB CHECK、ready/in_use 必有命名字段的
   CHECK、每 work_item 至多一个非 removed 活动行的部分唯一索引、worktree_path 非 removed 唯一部分
   索引）与 `work_item_workspace_events`（action 枚举审计，CASCADE）；1–14 号迁移零触碰、零 ALTER
   零重建零回填；EXPECTED_TABLES +2；升级测试照 cross-project-dag-upgrade 先例（v14→v15）。
2. **数据库仓储 `workspaces.ts`**：create/recordPrepared/markCheck/markRejected/bindSession/
   recordCleanupRequest/refuseCleanup/markRemoved 全部 immediate 事务 + 审计同事务；状态机守卫
   （WorkspaceStateError）与活动冲突（WorkspaceConflictError）。
3. **Workspace Manager**（apps/worker 新 `workspace-manager.ts`）：prepare 经 `HulaneMcpClient`
   （fake 经 command 注入）调 `hulane_worktree_create`，D4 预检（hulane_status 只读，工单须
   ready+approved，人可读失败 + rejected 审计，不代改 Hulane 状态）；check 以 canonical realpath +
   inside 模式（TS 重实现 hulane opencode-worktree-guard 的 canonical/inside）做符号链接逃逸/
   repo_root/toplevel/分支/脏/锁检查，fail-closed 转 needs_attention；cleanup 拒绝 dirty 与未完成
   执行（cleanup_refused），显式 confirm 才移除（removed 审计，盘上 worktree 不由本通道删除）。
4. **opencode.run 工作区绑定**（apps/worker `opencode-run.ts`）：payload 可选 `workspaceId`（UUID）；
   绑定 → 启动前重验（canonical、非 repo_root、分支/toplevel 匹配），三类拒绝各自人可读 +
   `workspace_rejected` 执行事件，不发提示词；服务以 worktree 路径为 directory 启动，会话建立后
   `bindSession`（行 in_use）+ `workspace_bound` 事件，result 回带 workspace 锚点；无绑定 → repo_root
   现行为逐字节不变；服务密码只在 Worker 内存、他方持有服务拒绝、只读 agent 核验等既有红线不动。
5. **workflow-advance 接线**：worktree 步骤注入执行器（`createWorktreeDelegate`，注入优先语义不变，
   无执行器保持既有 recorded 结算）；code/test cwd = 该运行工作项 ready 工作区（存在且检查通过），
   否则 repo_root，检查未过回退留 `workspace_fallback` 审计；argv 直跑/无 shell/超时/中止不变；
   冻结运行 frozen_json 字节不变。
6. **API 工作区路由**（apps/api 新 `workspaces.ts` + app.ts 注册）：GET 列表/详情（详情即真实检查）、
   POST cleanup（confirm=false 为 dry-run，refused 409 reason cleanup_refused）；400/404/409 映射；
   operator 面回显完整 worktree_path（D3）；响应不含凭据。
7. **规格层**：新能力 `workbench-workspace-manager`（ADDED 4R/6S）；`workbench-opencode-executor`
   与 `workbench-workflow-engine` 各 MODIFIED 1R/2S（既有场景保留）；决策史落本目录；
   `test/specs.test.mjs` pin 随动（capabilities +1、archivedIds +REQ-16、expectedGroups +REQ-16）。

## 验收标准（6 条，Gate A 持久化进工单）

1. 一需求三项目各得独立工作区，原 checkout 不受影响、git status 干净。
2. 绑定 opencode.run：directory==canonical(worktree_path)、分支匹配、会话-工作区核验相等、session 同记
   映射与作业行、repo_root 零写入。
3. 符号链接/解析为 repo_root/分支不匹配三类拒绝独立可触发，不发提示词、留审计。
4. 失败/崩溃后现场保留（dirty=1，needs_attention），脏清理 409 拒绝，人工确认后移除并留 removed 审计。
5. 迁移 14→15 幂等；无绑定冻结运行行为不变；既有套件全绿。
6. 有 ready 工作区时 code/test 实际 cwd 为 worktree（pwd 证据）；无绑定回退 repoRoot。

## 明示边界（Gate A）

- D1 依赖强制归 WB-018，本项不做；D2 只做工作区绑定+匹配+越界拒绝（真实可写 coder agent 另开项）；
- D3 operator 面回显完整路径，DAG/子任务面不回显；D4 Hulane 工单前置只预检 + 人可读失败；
- D5 无指南文档，按通用不变量（分层、审计、fail-closed、响应无凭据）执行；
- Hook ≠ OS 沙盒；`hulane/` 预期零 diff；真实 MCP/真实 CLI e2e 轨道保持双门禁 skip。
