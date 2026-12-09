# REQ-26 决策史(工单 REQ-35 / WB-026 CP3 非保护 MCP 条目受控启停/宿主层活性探测/权限回归补口)

裁决来源:Gate A 审批包(Issue #151 评论 7557673611,2026-12-10,经
`gh api repos/hutong236/hulane-opencode/issues/comments/7557673611` 逐字取回,以包原文为准)。
delta = MODIFIED 1R + ADDED 2R(requirementCounts 10→12、场景 32→40;包正文逐字落盘于本目录
delta.md,一字未动,归档后经逐字符 diff 复核与包一致)。

## D0 工单号与归档目录号解耦

实查 `openspec/changes/archive/` max = REQ-25(REQ-34/WB-026 CP2 占用),本单落位
max+1 = **REQ-26**;工单号 REQ-35 与归档目录号解耦的既有规则照旧(REQ-22/24/25 先例)。
**本目录 REQ-26 与工单体系中的 REQ-26(如有)完全无关**,仅是归档目录编号。

## D1 启停语义 = 非保护条目经草稿引擎切 disabled(转录)

本仓 MCP 条目唯一启停字段是 `disabled`(@opencode/schema mcp.d.ts,无 `enabled` 字段;
安装器写入形状 install.mjs 含 `disabled:false`)。CP3 启停 = 非受保护 MCP 条目的 `disabled`
经既有草稿/受控保存引擎切换,零新写入路径(单写入者原则);`hulane-control` 条目本体(含
disabled 字段)被 CP2 拒绝矩阵(`protected_mcp_disabled`)永久锁定,CP3 对它只探测呈现、
无任何停用控件。不接 OpenCode experimental `mcp.connect/disconnect`(宿主生命周期属扩围且
绕开单写入者)。
本单落实:面板非保护行 Switch 点击 = `applyMcpDisabled` 纯函数改**草稿文本**中该条目的
`disabled`,走既有「创建/更新草稿 → 读取差异 → 受控保存」链落盘留备份;helper 内对
`hulane-control` 直接拒绝(防调用方误用);受保护行不渲染 Switch,渲染
「无启停控件」文案并保留 PROTECTED_TAG_HINT。

## D2 探测 = 配置层 + 宿主层,未持有 200 + 状态字段,禁自启/禁执行 command,GET,响应无凭据无本地路径(转录)

hulane-control MCP server 为 stdio JSON-RPC,无 HTTP 端点;工作台(Fastify 独立进程)拿不到
宿主 stdio 句柄。探测 = 两级:配置层(现有 config-scan,恒可,`mcpConnection:'config_derived'`
语义不变)+ 宿主层(仅当工作台当前持有该项目 OpenCode 服务时,经 @opencode/client 2.2.7
`mcp.list` 只读查询逐条目宿主状态 connected/pending/disabled/failed/needs_auth)。禁止:
自启任何进程、执行任何条目 `command`、为探测启动 OpenCode 服务、把配置派生状态表述为宿主
活性。未持有时返回 200 + 固定「未持有」状态字段(非 4xx,面板直呈);探测用 GET;响应不含
凭据与本地路径值。
本单落实:路由 `GET /api/projects/:id/configuration/mcp-probe`;宿主层经适配器新增只读
`listMcpServers()`(`GET /api/mcp`,即 SDK 2.2.7 `mcp.list` 同一路由);**响应逐条目仅
name + status kind,宿主 error 文本一律不透传**(实现层收严:failed/needs_auth 的宿主错误
串可能含命令路径等任意内容,与其做不可靠的净化不如整段不外发——适配器层保留完整解码供
进程内使用,HTTP 答案只给状态种类);每答案携带固定 declarations(mode: read_only /
hostLayer: opencode_mcp_list / configDerivedState: separate_surface / processEffects: none /
commandExecution: none / credentials: none),web decoder 对边界声明逐字段强校验
(processEffects/commandExecution 非 none 即拒绝渲染)。

## D3 探测不留痕,启停审计沿 docs/06 U6 独立单(转录)

探测 = 读操作不留痕;启停落盘经受控保存,其审计沿用 docs/06 U6 既有要求——配置审计事件表
按 REQ-13 审计先例独立单落地,CP3 不顺带补表,响应与面板如实声明现状。
本单落实:探测路由零写库、零写盘;面板启停提示明示「切换本身不写盘、不启停任何进程」,
保存审计现状照旧声明(保存成功即备份留痕,事件审计表未建属 U6 已登记未完成条件)。

## D4 同族 RESTRICT/shell.spec/draft_deleted 审计不入本单,不聚合矩阵只补口(转录)

同族 RESTRICT 子表清偿(REQ-34 D2)、shell.spec 间歇(D4)、draft_deleted 审计(U3)均不入
本单。不做矩阵聚合工程(现有 node:test 平铺风格与仓库惯例一致),只补 3 个加强方向拒绝码
路由级用例(`protected_deny_added`/`protected_shell_ask_added`/`protected_policy_modified`)
+ CP3 新路径用例(探测两态、探测 origin-guard、启停经草稿)。
本单落实:三个拒绝码用例逐例固定 reason + 字节级零写入快照,平铺追加于
config-draft.spec.ts,不重组既有结构;探测新用例独立新文件 mcp-probe.spec.ts。

## D5 无指南按通用基线 + 既有面板样板(转录)

前端/后端指南文档不存在(docs/ 实查):按通用基线 + ConfigManagementPanel/ModelCatalogPanel
既有样板执行(REQ-34 D1 同例);指南文档另立单。
本单落实:Panel 复用 antd 组件与既有类名约定(`config-management-panel`),交互控件全部
携带 aria-label,Tag 只用预设色(green/red/orange/gold/default),无新增自定义颜色、无组件内
暗色覆写(dark mode 沿主题 token 翻转)。

## D6 宿主层查询的持有判定与诚实第三态(实现层)

持有判定 = `OpenCodeServers.held` Map(managed/attached 同权),与状态路由 `held` 字段同源;
`mcpProbe` 方法先 `lookedOnce()` 与 `project()`(400/404 先例),未持有即返回
`{held:false, reason:'no_server', servers:null}`,不触碰任何服务。持有但适配器查询失败
(服务刚退出、协议失败等)返回 `{held:true, reason:'host_query_failed', servers:null}`——
不把它伪装成未持有、也不伪装成任何宿主状态;该态是两个已批准场景之外的诚实补充分支,
面板以「查询失败」Tag 呈现并归入未探测语义行。探测路由永不为探测调用 start/attach。

## D7 零进程副作用的断言方式(实现层)

三段互证:①替身(mock OpenCode)记录收到的每个请求——已持有探测全程仅 `GET /api/mcp`
一次,无 POST、无 experimental connect/disconnect;②测试进程的子进程集合(`ps` 按 ppid
过滤,剔除 ps 自身)探测前后逐 pid 相等;③未持有用例另断言 OpenCode 状态面
`held:false、server:null` 且子进程集合不变(不为探测启动 OpenCode 服务)。
「探测拒绝代执行命令」场景由①+响应无命令字段证伪(替身配置的条目 command 从未被任何
进程执行,响应也不含条目命令内容)。

## D8 web 启停控件与草稿态的绑定(实现层)

Switch checked 跟随草稿文本(`draftDisabledOf` 读回)而非仅扫描快照:有草稿时控件呈现
「待生效意图」,无草稿/草稿不可解析时回退配置派生状态;点击时若无草稿或草稿文本不含该
条目对象,以固定中文错误如实拒绝(从不从扫描数据伪造部分条目——那会让 diff 呈现整条目
改写、保存将丢掉条目其余字段)。差异→受控保存→留备份全程复用 CP2 引擎,前端无任何旁路。

## D9 既有测试的同毫秒备份间歇修复(实现层,唯一既有用例改动,如实披露)

`config-draft.spec.ts` 备份 round-trip 用例在快机器上间歇失败(实测 HEAD 基线 5 跑 3 败):
两次受控保存落在同一 `Date.now()` 毫秒即撞同一备份名(REQ-34 known limit ⑤ 已记录的
installer 同行为),用例 `notEqual(backupB, backupA)` 对时钟分辨率敏感。修复 = 两次保存间
插入 5ms 步进 + 注释说明,**引擎与全部断言零改动**(非放宽;与工单 #151 正文验收
标准「既有 config-draft 套件、config-management e2e 全部零改动通过」的张力如实记录——
该句为工单正文同域摘要、Gate A 包(评论 7557673611)内无此句,包验收标准 2 的实际要求
是保护矩阵全绿零回退,未被本修复触及:该用例在基线即不稳定,不修则本机验证与后续
Tester/CI 复跑随机红;Tester 已实证基线 3 跑 1 败、修复后 3/3 稳定)。

## D10 契约同步非放宽(实现层)

web 单测 `mcpRows(scan)` → `mcpRows(scan, probe)` 签名同步、`PANEL_ACTIONS`
`['rescan']` → `['rescan', 'probe-liveness']`(探测是读,只读面断言语义不变)、e2e mock
fixture 增探测答案与宿主状态字段——均为 API 契约同步(REQ-34 known limit ⑥ 先例);
全部负向断言(凭据不渲染、保存禁用、保护提示、拒绝呈现)逐条保留并新增负向
(decoder 拒绝非 read_only/非 none 边界声明、保护行无 Switch、宿主 error 文本不透传)。
