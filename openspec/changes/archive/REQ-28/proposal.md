# REQ-37 提案 — WB-027 CP3 agent/mcp/project_task 三类步骤执行器(安全语义收敛版)

工单 REQ-37(GitHub Issue #155),需求源 Issue #31(WB-027,M6 P2)第三切片。授权链:业主
「开单处理」(2026-12-09,剩余队列既授权)。前置:REQ-23(WB-027 CP1,PR #144)、REQ-27
(WB-027 CP2,PR #154,画布+指针接线)已合并,基线 5245053(origin/main),规格
workflow-engine 16R/53S、crash-recovery 6R/15S。Gate A 已批:审批包见 Issue #155 评论
7564835493(风险裁定 D1=a/D2=c/D3=c + D4/D5/D6 + 显式红线三条 + 两能力 spec delta 全文,
经 `gh api repos/hutong236/hulane-opencode/issues/comments/7564835493` 逐字取回并以包原文为准)。
实现分支 `feat/workflow-executors`(基于 origin/main `5245053`);归档目录 = archive 实查
max+1(实查最大 REQ-27 → REQ-28),工单号 37 与归档号 28 解耦,沿 D0 先例,映射记
decisions.md D0。

## What(做什么)

- **agent 委托执行(D1=a)**:`apps/worker/src/workflow-advance.ts` default 分支为 agent 步骤
  加委托路径——带合法 instruction 时沿既有 `enqueueDelegateJob`/`wf-delegate-<runId>-<stepKey>`
  幂等键入队 `opencode.run`(执行 agent 恒为 READONLY_AGENT_ID,适配器与 opencode-run.ts
  只读证明链零改动);无 instruction 时沿委托先例 recorded 结算;结算 output 如实记录
  job_id/session_id/实际 agent 名(workbench-readonly)/answer_chars/duration_ms。
  结算扫描 isDelegateKind 扩入 agent。
- **mcp 只读校验执行器(D2=c)**:新增 `apps/worker/src/workflow-mcp.ts` 注入式 delegate
  (沿 worktree 委托注册先例,worker/src/index.ts 注册):默认探测读宿主 `listMcpServers`
  (适配器既有只读接缝,仅 attached 记录可询问);目标 server `connected` → 以 status 证据
  结算 succeeded;`disabled`/`failed`/`needs_auth`/`pending`/受保护 hulane-control/宿主未持有
  任一命中 → 人可读失败关闭;零业务工具调用、零进程拉起。
- **project_task 维持 fail-closed(D3=c)**:default 尾部语义不变(无执行器即失败关闭,
  后继 pending),既有回归断言更新后语义等价;UI/预览侧保持「将失败关闭」标注。
- **D4 发布期 project 存在性事实**:`workflow-publish.ts` PublishEnvironmentFacts 增 projects
  维度(id+slug,来源=注册清单 projects 表,与 agent/mcp 配置发现分开);validateForPublish
  校验 project_task 目标项目存在,不存在或事实缺失即拒绝;apps/api environmentFacts 组装
  (factsProjectOf 链:绑定优先、显式覆盖)同步补 projects。这是 workflow-publish.ts 唯一
  被批准的语义改动。
- **D5 恢复与结算一致性**:结算扫描委托 kind 扩入 agent;`packages/database/src/recovery.ts`
  scanCrashResidues 崩溃残留排除清单同步扩入 agent(运行中 agent 步骤不误判残留);
  crash-recovery 规格 MODIFIED 加第 4 场景。
- **D6 预览标注收窄**:web 侧模拟推进标注——agent 改「将以只读代理执行」、mcp 改「将以校验
  型执行」、project_task 保持「将失败关闭」;节点卡诚实态徽章同步(agent 只读代理/mcp 校验
  执行/project_task 暂无执行器);零写入不变。
- **测试**:worker 单测 workflow-executors.spec.ts(agent 幂等入队/结算回填/漂移失败关闭/
  只读证明失败不派发;mcp 两态+构造 status 数组覆盖失败分支+进程集合断言;project_task
  fail-closed 等价回归);database 侧 recovery 排除清单一致性断言与 publish projects 三例;
  api app.inject 事实矩阵补 project_task 两例;e2e 沿 real-workflow delegate 断言模式加
  执行器主流程与失败关闭轨(--retries=0)。

## Why(为什么)

CP1/CP2 只交付了三类新步骤的 schema 接受与发布期校验,运行期一律失败关闭(引擎无执行器)。
本切片在**零授权扩张**的前提下收敛执行语义:agent 的真实执行被只读证明链全程锁死(与
REQ-5「writable agent 归 WB-015 审批轨」、REQ-36 D5「授权扩张单独评审」裁决链一致),
mcp 通道纯读探测零业务副作用,project_task 不写(授权真空不是规划层可裁掉的事项,独立单
待权限链设计),D4 是 fail-closed 方向纯收紧,D5 保证恢复通道不把运行中委托步骤误判为崩溃
残留。红线三条(只读代理恒定/受保护 hulane-control 不可触达/零 spawn 配置 command)为包
载体,零触碰。

## 非目标

具名非只读 agent 执行(独立单业主轨)、mcp 业务工具调用、project_task 通道(独立单待权限
链)、U6 配置审计表(既有独立单)、Gate B/C 与生产验收 Issue #3。
