# REQ-27 决策史(工单 REQ-36 / WB-027 CP2 设计器画布/指针接线/预览呈现 + TOCTOU 清偿)

裁决来源:Gate A 审批包(Issue #153 评论 7561395098,2026-12-10,经
`gh api repos/hutong236/hulane-opencode/issues/comments/7561395098` 逐字取回,以包原文为准)。
`delta.md` 为包内 spec delta 全文(```markdown 围栏内正文)的逐字记录,一字未动;MODIFIED 3 +
ADDED 1,主规格合并后 workbench-workflow-engine 15R/45S → 16R/53S(场景:既有四十五个中四十个
保留,三个 MODIFIED 需求按包正文整块替换并各带入其新增场景 +5,ADDED 3,合计 53)。

## D0 工单号与归档目录号解耦

实查 `openspec/changes/archive/` max = REQ-26(REQ-35/WB-026 CP3 占用),本单落位 max+1 =
**REQ-27**;工单号 REQ-36 与归档目录号解耦的既有规则照旧(REQ-22/REQ-23 先例)。

## D1 画布选型 @xyflow/react(转录 + 实现层落实)

引 `@xyflow/react`,精确钉版(`13.0.3`,无 `^` 前缀),`npm audit` 0 vulnerabilities(经官方
registry 实跑,默认镜像不提供 audit 端点),React ≥18 对等约束与本仓 react 19.1.0 兼容;bundle
增量入验收报告。若实现期发现库不满足,回退自绘拓扑视图+表单编辑须作为范围变更报告而非静默
自绘——实现期未触发回退,库承载拖拽命中/连线/键盘焦点符合预期。

## D2 落位子路由 /workflows/designer(转录 + 实现层落实)

routes.ts 精确匹配扩展为「精确子路由表」:`/workflows/designer` 精确命中归入 /workflows 节,
菜单选中态保持 /workflows,7 节骨架(Sider/Header/Breadcrumb/Content)与暗色翻转机制零改动,
shell e2e 保绿;内容区仅该子路由放宽 max-width 1120(设计稿偏离声明 D3 的已批项)。

## D3 布局入草稿、发布规范化剥离(转录 + 实现层落实)

画布坐标存草稿文档(`document.layout`,与 steps 并列的顶层字段),发布规范化剥离——引擎
`createDefinition` 的 canonical JSON 本就只存经校验的 steps 五字段,布局字段天然不进发布字节;
测试双写:转换纯函数 `publishableDocument` 断言无 layout 键,api/e2e 断言 canonical 发布文档
(definition.schema_json)不含布局字段。

## D4 环境事实来源(TOCTOU 清偿,转录 + 实现层落实)

publish/preview 路由环境事实来源改为:草稿自身 `project_id` 绑定优先;请求体显式 `projectId`
(字符串)覆盖允许(既有测试传参兼容);两者皆无保持既有 fail-closed 语义(含 agent/mcp 步骤
时 400 逐项拒绝,预览恒 200 如实报告)。实现层补充:显式覆盖为双向语义(绑定项目的事实不用于
覆盖请求——未绑定草稿可借显式 projectId 取得事实),测试以「绑定优先/双向覆盖/双无 fail-closed」
三例双写。只读发现仍在请求时新鲜读取草稿行,不经调用方陈旧副本。

## D5 零执行器(转录 + 实现层落实)

引擎 `workflow-advance.ts` 零改动(本单未触碰该文件);agent/mcp/project_task 三类步骤保持
default fail-closed 现状;UI 以诚实态呈现:环境类节点恒显橙「暂无执行器」角标,属性侧栏恒显
warning Alert,预览模拟推进如实标注「推进到此将失败关闭」,绝不呈现为可运行。

## D6 draft_deleted 审计不入本单(转录)

draft_deleted 审计留独立小单(需迁移 21 重建 workflow_publish_events 扩 action CHECK 枚举,
触及不可变触发器,禁原地 ALTER);本单删除草稿仍走既有 `deleteDraft`(无审计事件,与 CP1 现状
一致)。

## CP2_CARRYOVER 对账(5 项逐项,处置照包)

RESTRICT 500 删除绑定草稿项目(REQ-34/PR #150 已清偿,无动作);C1 静默过滤点名(REQ-34
cfg.artifacts.skipped 已清偿,无动作);指针接线(未清偿→**入本单**,三处落位);TOCTOU
(未清偿→**入本单**,D4);draft_deleted 审计(未清偿→独立小单,D6)。

## 实现层补充裁决(不与包冲突,照实读裁决)

- **发布清单只读端点**:启动面与模板库的「已发布列表」需要按名称枚举指针,CP1 仅有单指针
  查询 `publishedPointer(name)`;新增仓库只读方法 `publishedPointers()`(全表 SELECT,行为与
  `publishedPointer` 同构,含 RESTRICT 下不可达行的丢弃分支)与只读路由
  `GET /api/workflows/designer/published`。发布事务/回滚/信封语义零改动;三表零新行断言锁定
  其只读性。
- **upsertPointer 公开复用**:调度通道指针行补写走仓库既有 `upsertPointer` 语句(visibility
  private→public,内部一字未改),publish 事务内调用不变;调度通道在派发决定事务内调用,
  幂等(同字节重放指针不变)。
- **按名称启动响应契约**:POST /api/workflows/runs 响应新增 `definition`(所用版本的完整定义记录
  视图),definitionId 既有路径同样携带——加法性变更,既有响应字段与语义不变;未知名称映射
  404「Workflow is not published」,格式非法名称经既有校验 400。
- **展示名不入文档**:设计稿属性侧栏的「标题(展示名)」为会话态展示(组件状态,不落五字段
  契约)——存入文档将破坏「五字段往返零丢失」硬标准与冻结字节稳定性;节点卡题名缺省用 kind
  中文题名。
- **发布前自动保存**:发布校验的是已存草稿字节,画布有未保存改动时先保存再发布(Popconfirm
  文案明示),保证「所见即所验」;409 冲突时中止发布并出横幅。
- **发布反馈状态化**:发布成功/失败的反馈用面板内 Alert(状态化)而非瞬时 toast——React 19
  下 antd 静态/瞬时通道不可靠为仓库既有结论(runs 面板先例注释),状态化呈现可读且可测。
