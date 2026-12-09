# REQ-36 提案 — WB-027 CP2 设计器画布/指针接线/预览呈现(+TOCTOU 清偿)

工单 REQ-36(GitHub Issue #153),需求源 Issue #31(WB-027,M6 P2)第二切片 CP2。前置
REQ-23(WB-027 CP1,迁移 20 三表/12 类 STEP_KINDS/发布状态机/导入导出信封,已合并 PR #144)
与 REQ-30/34/35(config 发现族);基线 477b2cb。Gate A 已批:审批包见 Issue #153 评论
7561395098(切片与 D1–D6 裁决 + CP2_CARRYOVER 对账 + spec delta 全文 MODIFIED 3R + ADDED 1R,
全文经 `gh api repos/hutong236/hulane-opencode/issues/comments/7561395098` 逐字取回并以包原文为准)。
实现分支 `feat/workflow-designer-canvas`(基于 origin/main `477b2cb`);归档目录 = archive 实查
max+1(实查最大 REQ-26 → REQ-27),工单号 36 与归档号 27 解耦,映射记 decisions.md D0。

## What(做什么)

- **画布与转换核心(纯函数优先)**:`workbench/apps/web/src/components/workflow-canvas.ts` +
  `workflow-kinds.ts`——steps→画布模型(节点+dependsOn 入边)与画布→steps,五字段
  (key/kind/dependsOn/timeoutMs/payload)往返零丢失(显式空 dependsOn 与缺席语义逐字段保留);
  环检测即时拒绝,环错误与 `validateWorkflowDefinition` 逐字同源(镜像其 DFS 与报错文案,测试
  以跨包导入服务端校验源码断言字符串相等);布局坐标存草稿文档、发布规范化剥离(createDefinition
  canonical 只存五字段);`topologicalLayout`/`publishableDocument`/`addStep`(50 上限)/
  `connect`/`disconnect`/`removeStep`/`renameStep`/`dependsOnCandidates`(成环候选禁用)/
  `simulateAdvance`(复用 readyStepKeys 语义的零写入推演)。
- **Web 设计器页面**:子路由 `/workflows/designer`(D2,routes.ts 精确匹配扩展,菜单选中态保持
  /workflows,7 节骨架与 shell e2e 零改动);@xyflow/react 13.0.3 精确钉版(D1)承载画布
  (自定义 nodeTypes=仪器卡节点,5 组色 token `--wf-g-*` 亮暗两态/角标/诚实态,design.md §4);
  顶部工具条(草稿 Select/发布名/目标项目/保存/预览/模板库/发布 Popconfirm/「布局不入发布字节」Tag)、
  409 冲突横幅、节点面板(12 类 5 组,50 步上限禁用)、属性侧栏(per-kind 表单,dependsOn 候选
  含成环项禁用)、状态条(aria-live)、预览抽屉(逐项校验错误可定位节点+拓扑序+模拟推进标注)、
  模板库抽屉(hulane 内置模板复制为草稿+已发布列表+复制/导出+导入信封)。client.ts 新增 designer
  端点客户端+严格 decoder(沿 CONFIG_REFUSAL_MESSAGES 固定文案先例)。
- **指针接线(CARRYOVER)**:①调度通道(worker/src/scheduler.ts dispatchBinding)get-or-create
  hulane-dev 后经 `workflowDesigner.upsertPointer`(既有语句公开复用,内部不变)补写指针行,
  既有调度行为不变;②runs API(jobs.ts POST /api/workflows/runs)支持按 name 启动且缺省取指针
  (definitionId XOR name 校验,响应附所用 definition);③Web 启动面(WorkflowRunsPanel)提供
  已发布工作流选择(列表来自新只读清单路由 GET /published 的指针/发布清单),保留内置模板兼容。
- **TOCTOU 清偿(D4)**:publish/preview 路由环境事实来源改为草稿自身 project_id 优先、请求体
  显式 projectId 覆盖允许、两者皆无保持既有 400 fail-closed;行为变更测试双写(绑定优先/
  显式覆盖双向/双无 fail-closed 三例)。
- **预览呈现增强**:前端消费既有 preview 端点(恒 200 校验结果);模拟推进为新增纯函数
  (零写入,不落库);预览/清单只读性三表零新行断言。
- **测试**:web 转换纯函数套件(18 例,含服务端同源断言)+节点卡 SSR 组件级单测(5 例)+
  client decoder 套件(7 例);api TOCTOU 三例+指针接线/按名称启动/清单只读回归(3 例新增);
  worker 调度通道指针行测试;e2e 新增 workflow-designer.spec.ts(编辑→保存→发布→指针启动→
  运行可见链路,--retries=0 零失败)+shell.spec 保绿。
- **规格层**:spec_sync_required=true;单一能力 workbench-workflow-engine:MODIFIED 3(当前发布
  版本指针与历史回滚/草稿可预览推进序/发布期校验节点引用与环境事实)+ ADDED 1(设计器画布与
  文档互转)→ 16R/53S;delta→主规格合并随本单完成;决策史落 `openspec/changes/archive/REQ-27/`;
  `test/specs.test.mjs` pin 更新(workflow-engine 15→16、archivedIds+REQ-27、组序与需求名逐字);
  `docs/SESSION_HANDOFF.md` 顶部 checkpoint 条目。

## Why(为什么)

CP1 已把发布语义收进仓库层单事务,但指针无消费者、环境事实来源只认请求体(窄 TOCTOU 窗口)、
草稿编辑无可视化面。本片补齐三件事:画布编辑面(转换纯函数硬标准+环检测同源)把"草稿是
文档"升为"草稿可编辑";指针接线让发布→启动面按名称启动成为真实链路;TOCTOU 清偿把环境事实
的事实来源钉在草稿绑定上(显式覆盖仅作兼容入口),运行期不再有"读草稿-取项目"两步之间的
漂移。零执行器(D5)保持引擎授权面不动;布局坐标只存草稿、发布规范化天然剥离,冻结运行
零影响。

## 非目标

三类执行器(agent/mcp/project_task 的真实执行,CP3 或独立单,涉只读代理授权面/跨项目真实写
路径)、draft_deleted 审计(独立小单,迁移 21 重建 workflow_publish_events 扩 action CHECK)、
模板市场/社区语义(仅内置复制+已发布列表+导入导出,沿 CP1 信封)、Gate B/C 与 #3。
