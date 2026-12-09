## MODIFIED Requirements

### Requirement: 定义按版本不可变发布
系统 SHALL 以(名称,版本)唯一发布经校验的 workflow 定义文档(既有语义不变)。草稿 MUST 保存于独立
草稿存储且 MUST NOT 产生定义行;发布 SHALL 是文档成为可运行定义的唯一通道;草稿保存、发布、回滚
与导入导出 MUST NOT 修改任何已发布版本行或任何运行行的冻结字节。

#### Scenario: 草稿保存不产生定义行
- WHEN 保存一个草稿文档
- THEN workflow_definitions 无新行,草稿以独立存储与 CAS 修订号落库

#### Scenario: 回滚不改历史字节
- WHEN 将当前发布指针回滚到历史版本
- THEN 指针指向该既有定义,任何定义行与运行行不被修改,审计留回滚事件

## ADDED Requirements

### Requirement: 草稿与发布隔离且发布幂等
系统 SHALL 提供独立于已发布定义的草稿存储:草稿可创建、按修订号 CAS 更新与删除;发布 SHALL 在单
事务内完成发布级校验、定义写入、当前版本指针更新与审计;并发发布同一草稿的相同字节 MUST 幂等
(重放返回既有定义);发布 MUST fail-closed——任一发布级校验不通过即拒绝且不落任何行。

#### Scenario: 并发发布同一草稿
- WHEN 两个发布请求携带同一草稿的相同字节
- THEN 恰产生一个新版本,另一方重放既有定义且指针一致

#### Scenario: 发布失败不落行
- WHEN 发布文档未通过发布级校验
- THEN 无定义行、无指针变更、无版本递增,调用方收到逐项错误

### Requirement: 发布期校验节点引用与环境事实
发布校验 SHALL 在既有 schema 校验之上追加:condition 的 skip_when 引用的步骤 MUST 存在于文档;
agent 步骤具名的 agent 与 mcp 步骤具名的 server MUST 在目标项目的已发现清单内、非受保护
(hulane-control)且非 disabled;定义含 agent/mcp 步骤而环境发现不可用或未提供时 MUST 拒绝发布;
推进遇无执行器的新类型步骤 MUST 保持失败关闭,不静默跳过。

#### Scenario: 缺失 Agent 拒绝发布
- WHEN 发布包含具名未安装 agent 的 agent 步骤
- THEN 发布被拒并返回逐项错误

#### Scenario: 越权 MCP 拒绝发布
- WHEN mcp 步骤引用受保护 hulane-control、未安装或 disabled 的条目
- THEN 发布被拒

#### Scenario: 发现不可用时 fail-closed
- WHEN 定义含 agent/mcp 步骤而项目配置扫描不可用
- THEN 发布被拒,不降级放行

#### Scenario: skip_when 悬空引用拒绝发布
- WHEN condition 的 skip_when.step 不在文档步骤中
- THEN 发布被拒,既有运行不受影响

### Requirement: 当前发布版本指针与历史回滚
系统 SHALL 为每个工作流名称维护单一当前发布版本指针:启动面缺省选用指针版本;回滚 SHALL 仅移动
指针到既有定义并留审计;指针变化 MUST NOT 影响任何既有运行。

#### Scenario: 回滚后既有运行不受影响
- WHEN 指针从版本 N 回滚到版本 M
- THEN 既有运行继续按各自冻结字节执行,frozen_sha256 不变

### Requirement: 定义可导入导出且版本化信封
系统 SHALL 以版本化信封导出已发布定义并导入为草稿:导入 MUST 经草稿通道,发布仍需显式发布动作;
信封 format 不识别时 MUST 拒绝导入。

#### Scenario: 导入进草稿不直接发布
- WHEN 导入合法信封
- THEN 产生草稿而非定义行

#### Scenario: 不识别的信封版本被拒
- WHEN 导入携带未知 format 的信封
- THEN 导入被拒且不落任何行

### Requirement: 草稿可预览推进序
系统 SHALL 对草稿文档提供只读预览:发布级校验结果与拓扑推进序;预览 MUST NOT 创建运行行、步骤行
或作业。

#### Scenario: 预览无副作用
- WHEN 对合法草稿请求预览
- THEN 返回校验结果与推进序,workflow_runs/workflow_steps/jobs 无新行

### Requirement: 新步骤类型与发布期载荷校验
schema SHALL 接受 agent、mcp、project_task 三类步骤并校验其载荷形状(具名 1–100 字符,agent 的
instruction 沿用 1–20000 边界);运行推进到无执行器的该类步骤 SHALL 失败并留人可读原因。

#### Scenario: 新类型载荷形状校验
- WHEN 发布的 agent/mcp/project_task 步骤载荷缺具名或超长
- THEN 校验拒绝并逐项报错

#### Scenario: 无执行器的新类型推进失败关闭
- WHEN 运行推进到 agent/mcp/project_task 步骤且无注册执行器
- THEN 步骤失败并留人可读原因,后继保持 pending
