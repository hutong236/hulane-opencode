# workbench-work-item-sync Specification

## Purpose

承载工作台 M2 工单同步（WB-009）的行为基线：一条全局需求版本如何按项目关联到各仓库
自己的 Hulane REQ/BUG 工单（幂等键去重、离线创建、在线冲刷），外部状态如何只读核验
（revision CAS、冲突显式化、人工解除），以及「工作台绝不直写 `.hulane/state.json`、
一切外部读写经 hulane-control MCP 适配器」的受控通道与全链路审计。本规格描述的行为
已在 main `73f2ba0b` 交付（PR #81），本文件为追溯性补规格。

## Requirements

### Requirement: 工单创建与链接以幂等键去重

工单链接与离线创建 SHALL 以唯一 idempotency_key 为幂等单元；重放检查 MUST 发生在任何外部调用之前，使断线重试或重启后的同步不会在外部侧产生第二张工单。

#### Scenario: 重试不重复建单

- WHEN 同一 idempotency_key 的创建请求重放
- THEN 外部侧工单总数不变，返回已存链接行

#### Scenario: 重放不触碰外部服务

- WHEN 一个已存在的 key 再次到达
- THEN 不发起任何对 hulane 工具的调用

### Requirement: 离线创建与在线冲刷

创建工单 SHALL 先离线完成（工单存在于仓库本地 Hulane 状态并带 issue_pending），在线窗口到来时才冲刷为 GitHub Issue；冲刷结果（Issue URL、编号、外部 revision）MUST 记入镜像并使状态转为 synced。

#### Scenario: 离线创建可查询待同步状态

- WHEN 离线创建一张工单后查询待同步列表
- THEN 该链接以 pending_local 状态出现在结果中

#### Scenario: 冲刷记录 GitHub 证据

- WHEN 冲刷成功
- THEN 镜像记录 Issue URL 与编号，状态转为 synced，留 flush_synced 事件

### Requirement: 外部状态只读核验，revision CAS 冲突必须显式化

工作台 SHALL 只通过只读核验获取外部状态，并以外部 revision 作 CAS：核验发现 revision 变动时链接 MUST 转为 conflict 且不得自动清除或伪造完成；只有人携带当前 revision 的显式决定才能解除冲突。

#### Scenario: 外部变动成为冲突

- WHEN 核验读到的外部 revision 与镜像不一致
- THEN 链接转为 conflict，页面以明确文案呈现，无任何成功伪装

#### Scenario: 人工解除冲突

- WHEN 人确认外部为准并提交当前 revision
- THEN 链接转回 synced 并留 conflict_resolved 事件

### Requirement: 外部状态写入只经受控通道

工作台 MUST NOT 直接修改仓库的 .hulane/state.json；一切外部读写 SHALL 经 hulane-control MCP 适配器完成，工具失败 MUST 以 502 带工具自身信息返回且镜像保持不变。

#### Scenario: 工具失败不污染镜像

- WHEN hulane 工具调用失败
- THEN API 以 502 返回工具信息，镜像与链接状态保持调用前原样

### Requirement: 一条需求关联多仓库工单并留审计

一条全局需求版本 SHALL 可同时关联多个注册项目各自的 REQ/BUG 工单（每版本每项目一条链接），链接的建立、待同步、冲刷、核验、冲突与解除 MUST 全部留有审计事件；移除链接不得抹除审计。

#### Scenario: 多仓库关联共存

- WHEN 对三个项目分别建立同一需求版本的工单链接
- THEN 三条链接共存且互不影响，各自的事件历史完整可回读
