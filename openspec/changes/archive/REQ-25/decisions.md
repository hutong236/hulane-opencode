# REQ-25 决策史(工单 REQ-34 / WB-026 CP2 配置草稿/diff/受控保存/备份恢复 + U5 解绑修复)

裁决来源:Gate A 审批包(Issue #149 评论 7554357243,2026-12-09,经
`gh api repos/hutong236/hulane-opencode/issues/comments/7554357243` 逐字取回,以包原文为准)。
delta = MODIFIED 3R + ADDED 4R(requirementCounts 6→10;包正文逐字落盘于本目录 delta.md,
一字未动;包首计数与正文一致,无计数勘误)。

## D0 工单号与归档目录号解耦

实查 `openspec/changes/archive/` max = REQ-24(REQ-32/WB-028 收尾单占用),本单落位
max+1 = **REQ-25**;工单号 REQ-34 与归档目录号解耦的既有规则照旧(REQ-22/24 先例)。
**本目录 REQ-25 与工单体系中的 REQ-25(如有)完全无关**,仅是归档目录编号。

## D1 前端/后端指南文档不存在,按通用基线执行(转录)

前端/后端指南文档不存在:按通用基线 + ModelCatalogPanel 样板执行;指南文档另立单。
本单落实:Panel 复用 antd 组件与既有类名约定(`config-management-panel`),交互控件
全部携带 aria-label,无新增自定义颜色、无组件内暗色覆写(dark mode 沿主题 token 翻转)。

## D2 U5 归属 CP2 分支 checkpoint 0 独立提交;同族 RESTRICT 子表不扩围(转录)

U5(workflow_drafts RESTRICT 致删除带绑定草稿项目 500)独立先行修复,作为 CP2 分支
checkpoint 0 独立提交内容,不与 CP2 主提交合并(单一提交契约)。方案 = 事务内解绑
(`UPDATE workflow_drafts SET project_id = NULL WHERE project_id = ?`),排除 CASCADE
(静默删用户草稿违反 fail-closed 取向)与拒绝方案(与弱耦合语义不匹配;schema 注释
明言草稿 project_id 仅作发布期环境发现种子,草稿是全局用户资产)。无 schema 改动。
同族 RESTRICT 子表(work_item_workspaces/scheduler_tasks)同样未被 projects 删除事务
处理——不扩围,本单仅修 workflow_drafts 解绑;同族清偿另立单(记录在案)。

## D3 docs/04 §0 刷新已由 REQ-32 交付,本单不动 docs/04 §0(转录)

REQ-32 已交付 docs/04 §0 状态表刷新,本单不再触碰 docs/04 §0。

## D4 shell.spec 间歇失败独立小单,不入本单(转录)

`workbench/e2e/shell.spec.ts` 间歇失败(pre-existing,REQ-23 decisions.md R4 记录)
独立小单处理;本单全量 e2e 若命中,按既有记录如实定性,不以本单代码归因。

## D5 主规格合并:「无写入控件」旧场景被包正文取代(实现层)

MODIFIED R「Web 设置页呈现配置管理面板」的 Gate A 包正文明确「面板 SHALL 提供配置草稿
编辑、差异预览、受控保存、备份列表与受控恢复控件」,与既有场景「无写入控件(页面不出现
保存、启停、删除或恢复控件)」直接冲突。合并规则「delta 未提及的既有场景保留」以不产生
规格内矛盾为前提:该场景描述的行为已被包正文取代(检查码层面 CP1 的只读发现声明保留),
故不再保留该场景,保留「清单与状态可见」并新增「草稿编辑与差异可见」「拒绝原因可见」。
CP3 的「启停」仍无控件,e2e 以「启停按钮 count 0」继续锁定。R「来源状态逐项点名且不整体
失败」与 R「受保护策略削弱被显著标记」的既有场景全部保留,新增 delta 场景。

## D6 保护键拒绝矩阵的评估语义与原因码(实现层)

谓词按 hulane-diagnostics.ts:166-181 在草稿对象上重实现(deny 存在 mcpDeny、末位
denyLast、削弱 weakened、shell-ask shellAsk),WB-011 模块零改动。守卫为对称比较
(draft vs 磁盘现值):保护键任一状态翻转即拒绝——条目改动/禁用/删除
(protected_mcp_modified/disabled/deleted)、deny 删除/新增(protected_deny_deleted/
added)、shell-ask 删除/新增(protected_shell_ask_deleted/added)、削弱引入
(protected_policy_weakened,即 delta 场景「deny 后追加通用 allow/ask」)、削弱状态改变
(protected_policy_modified)、deny 丢失数组末位(protected_deny_not_last)。检查顺序
固定,首个命中即返回的 reason,是逐例固定原因的契约。无保护的磁盘(如未安装项目)
上新增保护键同样拒绝(protected_*_added/modified):保护基线的安装是 install.mjs 的
职责,UI 写入通道 fail-closed。

## D7 恢复守卫的方向性:只拒削弱,不拒加固(实现层)

delta 恢复拒绝场景为「存在保护键差异且该差异**削弱**保护策略」,故恢复守卫复用同一
谓词但只对削弱方向的差异拒绝(条目删除/禁用/改动、deny/shell-ask 删除、末位丢失、
削弱引入);备份携带更强保护而当前文件缺失时属恢复而非削弱,放行。与保存的对称拒绝
(D6)不冲突:「经与保存相同的保护键守卫」按 delta 恢复场景的限定语义执行。

## D8 冲突检测与备份的字节语义(实现层)

草稿基线 = 创建时磁盘原始字节 sha256;absent/unreadable 记空串哈希(二者在保存的格式
校验层分别走「新建成功」与 `format_invalid_existing`,哈希合并无歧义)。外部漂移以
字节级哈希失配判定(409 baseline_conflict),不改写语义等价但字节不同的文件。
保存写回 = 2 空格缩进 JSON + 换行、mode 0o600(installer 先例);写回前对现有文件
`copyFileSync` 为 `<file>.hulane-opencode.bak.<Date.now()>`;成功后丢弃草稿并在响应
`draftDiscarded: true` 声明。恢复写回所选备份的**原始字节**,保证「文件哈希与所选备份
内容哈希一致」逐字节成立;恢复同样先为当前文件建备份。备份列表返回裸文件名(固定
模式 + 时间戳,不含绝对路径)与内容 sha256。

## D9 差异预览纯函数与保存前置条件(实现层)

diff 为纯函数(RFC 6901 指针,对象按键排序、数组按索引,deep-equal 递归),零副作用;
响应附 conflict 标记与保护键拒绝原因预评估(protection.refusalReasons)。面板以
「差异已读取且对应当前草稿版本 + 无冲突 + 无拒绝预评估」为保存按钮启用前提,落实
「保存与恢复 SHALL 先呈现差异」;API 层保存仍独立执行全部守卫,前端前置只是呈现层。

## D10 CP2 路由命名空间与既有面板共存(实现层)

路由挂 `/api/projects/:id/configuration/{draft,diff,save,backups,restore}`,与 CP1
`.../configuration/artifacts` 同命名空间;registeredProject 先例(400/404/409
repository_unavailable)沿用;origin-guard 自动覆盖新 POST/PUT/DELETE(回归断言:
恶意 Origin 403 且 fixture 快照不变)。web 端 `getConfigDraft` 等严格 decoder 与既有
`decodeConfigScan` 并列,拒绝 reason 以 `CONFIG_REFUSAL_MESSAGES` 映射固定中文文案,
reason code 是契约、文案只用于呈现。

## D11 U5 回归测试与测试面(实现层)

`workflow-designer.spec.ts` 追加两例(绑定草稿项目删除 → 204 且草稿保留 project_id NULL
且文档字节完好;未绑定草稿项目删除 → 204 且全局草稿不受影响),既有 app.inject 测试
零改动通过。实跑口径(与 Tester 独立复跑及 handoff 一致):api 套件 195 例(180 基线 +
config-draft 11 + workflow-designer U5 回归 2 + config-scan C1/C2 2)、web 套件 104 例
(基线 97 + 新增 7)、e2e config-management 4 例断言反转后 --retries=0 实跑绿。
