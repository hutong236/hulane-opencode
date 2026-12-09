## MODIFIED Requirements

### Requirement: 当前发布版本指针与历史回滚

系统 SHALL 为每个工作流名称维护单一当前发布版本指针:启动面缺省选用指针版本,按名称启动运行
时冻结字节 SHALL 取指针所指定义;调度通道创建或复用默认模板 SHALL 同步维护其指针行;回滚 SHALL
仅移动指针到既有定义并留审计;指针变化 MUST NOT 影响任何既有运行。

#### Scenario: 回滚后既有运行不受影响

- WHEN 指针从版本 N 回滚到版本 M
- THEN 既有运行继续按各自冻结字节执行,frozen_sha256 不变

#### Scenario: 按名称启动缺省取指针版本

- WHEN 以工作流名称启动运行且未显式指定定义版本
- THEN 运行冻结的文档为该名称指针所指定义,响应与运行列表如实呈现所用版本

#### Scenario: 调度通道维护指针行

- WHEN 调度通道建立或复用默认模板定义
- THEN 该名称的发布指针行存在且指向所用定义,回滚面板可见该指针

### Requirement: 草稿可预览推进序

系统 SHALL 对草稿文档提供只读预览:发布级校验结果(逐项错误可定位到步骤)与拓扑推进序,并可
选呈现零写入的模拟推进标注(门禁停等、条件按样例输出跳过、无执行器步骤如实标注将失败关闭);
预览 MUST NOT 创建运行行、步骤行或作业。

#### Scenario: 预览无副作用

- WHEN 对合法草稿请求预览
- THEN 返回校验结果与推进序,workflow_runs/workflow_steps/jobs 无新行

#### Scenario: 校验错误可定位

- WHEN 对含发布级校验错误的草稿请求预览
- THEN 逐项错误携带可定位的步骤标识,前端可高亮对应节点

#### Scenario: 模拟推进零写入如实标注

- WHEN 呈现含门禁与条件步骤草稿的模拟推进
- THEN 门禁标注停等、条件按样例输出标注跳过、无执行器步骤标注将失败关闭,且全部零写入

### Requirement: 发布期校验节点引用与环境事实

发布校验 SHALL 在既有 schema 校验之上追加:condition 的 skip_when 引用的步骤 MUST 存在于文档;
agent 步骤具名的 agent 与 mcp 步骤具名的 server MUST 在目标项目的已发现清单内、非受保护
(hulane-control)且非 disabled;目标项目 SHALL 优先取草稿自身绑定的 project_id,请求显式提供时
作为覆盖;定义含 agent/mcp 步骤而环境发现不可用且无目标项目可取时 MUST 拒绝发布;推进遇无执行
器的新类型步骤 MUST 保持失败关闭,不静默跳过。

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

#### Scenario: 环境事实优先取草稿绑定项目

- WHEN 发布未显式提供 projectId 且草稿绑定 project_id
- THEN 环境事实按该绑定项目组装,校验语义与显式提供一致

## ADDED Requirements

### Requirement: 设计器画布与文档互转

Web 设计器 SHALL 提供草稿文档的画布编辑视图:步骤为节点、dependsOn 为入边,steps 与画布模型
双向转换且五字段(key/kind/dependsOn/timeoutMs/payload)往返零丢失;画布侧产生依赖环 MUST 即时
拒绝且错误与发布校验同源;画布布局坐标 SHALL 仅存草稿文档并在发布规范化时剥离;画布交互 MUST
满足键盘可达与 aria 标注基线,并按既有设计体系(design-token/亮暗两态)呈现。

#### Scenario: steps 与画布往返无损

- WHEN 加载含分支与汇合的草稿并在画布中不做修改导出文档
- THEN 文档五字段与原草稿逐字段一致

#### Scenario: 画布成环即时拒绝

- WHEN 在画布中建立使依赖图成环的连线
- THEN 该边不落成,即时呈现与发布校验同源的环错误,文档不变

#### Scenario: 布局不入发布字节

- WHEN 对含画布布局坐标的草稿执行发布
- THEN 规范化发布文档不含布局字段,既有运行冻结语义不受影响
