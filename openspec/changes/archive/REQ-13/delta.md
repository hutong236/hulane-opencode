# REQ-13 Delta：GUI 验收 P1/P2 修复批（4 Requirement / 10 Scenario 快照）

<!-- 本文件是 BUG-8 规划期起草、Gate A 批准（Issue #96 评论 7373106470，含 delta 全文 4R/11S（标题原笔误 10S，见 decisions R2））
     的 delta 快照（决策史归档）。三段能力的 ADDED 按 REQ-1 先例合并为一个 ADDED 组，
     组内以 capability 注记行分段；主规格已随实现智能合并至
     openspec/specs/{workbench-requirement-subtasks,workbench-workflow-engine,
     workbench-work-item-sync}/spec.md。措辞按实读代码校准，偏离见 decisions.md。 -->

## ADDED Requirements

（capability：workbench-requirement-subtasks）

### Requirement: 排队交接创建执行工作项

子任务从 confirmed 转为 queued 的同一事务内，系统 SHALL 为其创建执行工作项行（work_items）：
行上携带该子任务的 project_id、requirement_version_id、external_key 等于子任务 id、status 为
queued，payload 记录来源子任务 id 与标题；draft 子任务与仅经分派确认而未排队的子任务 MUST NOT
产生任何执行工作项行；排队的乐观锁 CAS 失败（重复排队或 revision 不匹配）MUST NOT 产生执行
工作项行。

#### Scenario: 排队即交接

- WHEN 对一个 confirmed 子任务以匹配的 expectedRevision 发起排队
- THEN 同一事务内产生恰好一条 work_items 行，其 project_id 与 requirement_version_id 与子任务
  所载一致，status 为 queued，external_key 为该子任务 id

#### Scenario: 重复排队不产生第二行

- WHEN 对已 queued 的子任务再次排队，或携带过期 revision 排队
- THEN 请求以冲突失败，该子任务对应的 work_items 行数不变（仍为一条）

#### Scenario: 确认阶段不建执行工作项

- WHEN 子任务仅被分派确认而从未排队
- THEN 不产生任何对应的 work_items 行

（capability：workbench-workflow-engine）

### Requirement: 执行工作项可发现且启动入口如实呈现

系统 SHALL 提供执行工作项列表接口 GET /api/workflows/work-items（projectId 可选过滤），每项
返回 id、项目标识与名称、状态与载荷标题，MUST NOT 回显本机文件系统路径；工作流启动面（/runs
既有折叠面板与 /workflows 工作流中心页）SHALL 提供从该列表选择执行工作项并回填启动输入的
方式；承载真实面板的页面 MUST NOT 再渲染「待开放」占位。运行启动对不存在的执行工作项 MUST
以 404 拒绝且不创建运行与推进作业。

#### Scenario: 列表返回可启动项且不泄路径

- WHEN 以 GET /api/workflows/work-items 查询（可带 projectId）
- THEN 返回 workItems 数组，每项含 id/项目名/状态/标题，响应不含 repo_root 或任何本地路径

#### Scenario: 选择即填入并可启动

- WHEN 在启动面从列表选中一个排队交接产生的执行工作项并提交启动
- THEN 输入框得到该行 UUID，POST /api/workflows/runs 返回 201，运行与步骤落库并被队列推进

#### Scenario: 工作流中心页承载真实面板

- WHEN 访问 /workflows
- THEN 渲染工作流运行面板（模板启动与运行列表），页面不出现「待开放」占位文案

#### Scenario: 缺失工作项启动被拒

- WHEN POST /api/workflows/runs 携带不存在的 workItemId
- THEN 返回 404「Execution work item not found」，不产生运行行与推进作业

（capability：workbench-work-item-sync）

### Requirement: 离线建单携带完整交付策略

工作台经 hulane_open_work_item 的离线创建 SHALL 携带完整交付策略：delivery_required=false 时
MUST 同时携带非空 delivery_reason（默认文案说明无独立发布诉求、按批次随合并后的批量发布出
镜像，可由请求显式覆盖）；控制面校验拒绝时 API SHALL 以 502 返回工具错误，且链接镜像与外部
状态保持调用前原样。

#### Scenario: 交付策略齐全的离线建单成功

- WHEN 以 delivery_required=false 与非空 delivery_reason 发起离线创建
- THEN 控制面通过校验，链接以 pending_local 落库，hulane 侧工单 issue_pending=true 且持久化
  了 delivery_reason

#### Scenario: 缺失 delivery_reason 被拒且镜像不变

- WHEN delivery_required=false 而未携带 delivery_reason
- THEN 控制面校验失败，API 返回 502，requirement_work_item_links 与外部状态均无新增或变更

### Requirement: 适配器默认命令解析到仓库自带控制面

HulaneMcpClient 在未显式传入 command 时 SHALL 以仓库检出自带的 hulane/mcp/server.mjs 为默认
启动命令，src 与 dist 两种模块深度 MUST 解析到同一真实存在的文件；显式传入的 command（含
WORKBENCH_HULANE_COMMAND 注入的测试缝）SHALL 优先于默认值，测试缝行为 MUST 不变。

#### Scenario: 未设环境时默认路径存在

- WHEN 未设置 WORKBENCH_HULANE_COMMAND 且构造客户端未传 command，读取默认命令解析出的绝对路径
- THEN 该路径指向仓库根 hulane/mcp/server.mjs 且文件存在，src 与 dist 基准解析结果一致

#### Scenario: 显式命令优先

- WHEN 构造客户端时传入 command（如 fake-hulane 测试缝）
- THEN 以传入命令启动服务，不使用默认路径
