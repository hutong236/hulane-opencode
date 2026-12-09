# REQ-35 提案 — WB-026 CP3 非保护 MCP 条目受控启停/宿主层活性探测/权限回归补口

工单 REQ-35(GitHub Issue #151),需求源 Issue #30(WB-026,M6 P1)第三切片。
Gate A 已批:审批包见 Issue #151 评论 7557673611(切片与 D1–D5 裁决 + spec delta 全文
MODIFIED 1R + ADDED 2R,requirementCounts 10→12、场景 32→40,全文经
`gh api repos/hutong236/hulane-opencode/issues/comments/7557673611` 逐字取回,以包原文为准)。
实现分支 `feat/mcp-lifecycle`(基于 463ba37/origin/main);归档目录 = archive 实查 max+1
(实查最大 REQ-25 → REQ-26),工单号 35 与归档号 26 解耦,映射记 decisions.md D0。

## What(做什么)

- **适配器增量**:`workbench/packages/opencode-adapter/src/client.ts` 的 `OpenCodeAdapter`
  接口新增只读 `listMcpServers()`(GET /api/mcp,即 @opencode/client 2.2.7 `mcp.list`
  的路由;VERIFIED_VERSION 钉定不变);严格逐条解码 @opencode/schema 2.2.7 `Mcp.Status`
  五态(connected/pending/disabled + failed/needs_auth 携宿主 error 文本);同步更新测试
  替身(mock-server.mjs 增 /api/mcp 路由 + MockOpenCode 类型)与接口内增量用例。
- **API 探测路由**:`workbench/apps/api/src/mcp-probe.ts`(新)+ app.ts 挂载。GET
  `/api/projects/:id/configuration/mcp-probe`,与既有 configuration/{artifacts,catalog,
  draft,diff,save,backups,restore} 同命名空间共存;`OpenCodeServers.mcpProbe` 只在
  本进程持有(managed/attached)该项目服务时经适配器 `mcp.list` 返回逐条目宿主状态;
  未持有返回 200 + 固定 `no_server` 状态字段(非 4xx);持有但查询失败如实返回
  `host_query_failed`;响应逐条目仅 name+status kind(不透传宿主 error 文本,不含凭据
  与本地路径),每答案携带固定 declarations(mode: read_only / hostLayer: opencode_mcp_list /
  configDerivedState: separate_surface / processEffects: none / commandExecution: none /
  credentials: none);禁自启进程/终止进程/执行条目 command/为探测启动 OpenCode 服务
  (代码层无此路径);注册项目先例 400/404;origin-guard 自动覆盖(GET 豁免 Origin,
  回归断言)。
- **Web 增量**(不新增页面路由):client.ts 探测请求函数 `getMcpProbe` + 严格 decoder
  (边界声明字段逐一校验,processEffects/commandExecution 非 none 即拒绝);config-management.ts
  扩展(PANEL_ACTIONS 增 probe-liveness;mcpRows 增 host 字段——connected/failed/…/未探测/
  未持有/查询失败固定中文映射;启停纯函数 helper:`applyMcpDisabled` 只改草稿文本中该条目
  的 disabled,受保护条目在 helper 内即拒绝,`draftDisabledOf` 供 Toggle checked 读回);
  ConfigManagementPanel.tsx:MCP 卡片标题按探测边界改写(配置派生状态 ≠ 宿主活性状态),
  非保护行增启停 Switch(checked 跟随草稿文本)、受保护行无 Switch 且保留
  PROTECTED_TAG_HINT,新增宿主状态 Tag 列、探测按钮与两态呈现、探测边界与启停生效路径
  声明;App.tsx 设置页文案如实更新(启停已开放[非保护]、探测=宿主层边界、受保护条目除外)。
  web fixture 契约同步按「契约同步非放宽」模式(REQ-34 known limit ⑥ 先例),负向断言保留。
- **回归补口用例**:api `config-draft.spec.ts` 风格一致、不重组结构——三个加强方向拒绝码
  `protected_deny_added`/`protected_shell_ask_added`/`protected_policy_modified` 路由级
  逐例断言(固定 reason + 字节级零写入快照);启停经草稿保存生效 + 留备份用例(差异仅
  `/mcp/servers/weather/disabled` 一处,写回后其余字段逐字段不变);新文件
  `mcp-probe.spec.ts`:探测两态(已持有=替身返回宿主状态 + 替身仅收到 GET /api/mcp +
  本进程子进程集合不变断言;未持有=固定状态 + 无进程启动 + OpenCode 状态面仍 held:false)、
  host_query_failed 诚实态、400/404 映射、origin-guard 用例(GET 恶意 Origin 200、
  写路由对照 403 零写入)。
- **e2e 反转**:`workbench/e2e/config-management.spec.ts` 原「启停按钮 count 0」全局断言
  反转为受保护行作用域 count 0,非保护行 Switch 可见;探测 Tag 与边界声明可见;新增
  非保护行切换→草稿改动→差异→受控保存成功呈现全流程用例;mock fixture 补探测/宿主状态
  字段。
- **规格层**:spec_sync_required=true;MODIFIED 1(Web 设置页呈现配置管理面板,3 既有
  场景全保留 + 新增 2)+ ADDED 2(非保护 MCP 条目受控启停 3 场景 / MCP 活性探测宿主层
  只读可见 3 场景)逐字合并主规格(requirementCounts 10→12,场景 32→40);Purpose 段
  CP3 锚点句替换为兑现描述并补交付注记(REQ-26/工单 #151);`test/specs.test.mjs` pin 12、
  archivedIds+REQ-26、REQ-26 组序(MODIFIED/ADDED)与需求名逐字断言;归档
  `openspec/changes/archive/REQ-26/{proposal,delta,decisions}.md`;
  `docs/SESSION_HANDOFF.md` 顶部 checkpoint 条目(union 文件)。

## Why(为什么)

CP1(只读发现)与 CP2(草稿/受控保存)已交付,工作台对 MCP 条目「看得到、改不了」:非保护
条目的启停没有任何受控入口,宿主层活性也不可见,配置派生状态是用户唯一能看到的状态——这与
真实运行状态可能不一致,如实呈现要求把两层分开。CP3 补齐第三块:启停完全复用 CP2 草稿引擎
(单写入者原则,零新写入路径),宿主探测只在已持有时经只读列表接口查询、未持有时如实呈现
而非伪造成功;受保护条目 hulane-control 本体被 CP2 拒绝矩阵锁定,对它只有探测呈现、没有任何
停用控件。权限回归补口(三个加强方向拒绝码)在不做矩阵聚合工程的前提下补齐 REQ-25 遗留的
用例缺口。宿主进程生命周期管理、自愈、配置审计表、同族 RESTRICT 子表、shell.spec 间歇
(D4)均不在本单。

## 验收标准(9 条,以 Gate A 包为准)

1. 非受保护条目行启停控件经草稿→差异→受控保存落盘留备份;受保护行无启停控件(e2e 断言
   由全局 count 0 反转为受保护行作用域 count 0)。
2. 草稿禁用 hulane-control:`protected_mcp_disabled` 固定原因拒绝、零变化;既有保护矩阵
   全绿零回退。
3. 三个加强方向拒绝码路由级逐例断言(固定 reason + 零写入)。
4. 探测(GET)已持有:逐条目宿主状态、零写入、进程集合不变。
5. 探测未持有:固定「未持有」状态(200+状态字段),不启动 OpenCode 服务、不启动任何 MCP
   进程、不执行任何条目 command。
6. 配置派生状态与宿主活性状态分开呈现并各自声明边界;config-scan.ts declarations 语义不变。
7. 新增路由 origin-guard 覆盖回归(GET 豁免语义一致,写路由 403 零写入对照在案)。
8. 规格同步:10→12R、32→40S,Purpose CP3 锚点句替换,specs pin 通过,归档三件齐。
9. 红线零改动 + workbench lint/typecheck/build/全套件 0 fail、根 npm test 基线、受影响 e2e
   `--retries=0` 零失败、CI verify 于 PR head success(编排者侧)。
