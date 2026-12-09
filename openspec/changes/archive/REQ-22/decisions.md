# REQ-30 决策史(裁定日志)

按裁定时间排序;每条含依据与代码证据。Gate A 批准:GitHub Issue #141 评论 7546135899
(切片裁决 CP1/CP2/CP3 + 范围裁决 D1–D5 + spec delta 全文 6R/13S,全文经
`gh api repos/hutong236/hulane-opencode/issues/comments/7546135899` 逐字取回并以包原文为准)。
实现分支:`feat/config-scan`(基于 origin/main `131c6ec`,workbench 依赖已 npm ci)。
工作单号为 REQ-30(GitHub Issue #141)。

## D0 归档目录 = archive 实查 max+1(解耦先例)

- 裁决:归档目录号与工单号解耦,取 `openspec/changes/archive/` 下最大编号+1。
- 实查:归档目录既有最大为 REQ-21(REQ-1…REQ-21 共 19 个),故本单落位 **REQ-22**;
  工单号 30(GitHub Issue #141)与归档号 22 的映射记于本条。REQ-13(D6)/REQ-14(D1)/
  REQ-15(D1)/REQ-16(D1)/REQ-17(D6)/REQ-18(D6) 同款先例。

## D1 无前端指南,按通用基线执行(Gate A 裁决,逐字采纳)

- 裁决:无 `docs/frontend-ui-guidelines.md`,CP1 按 design tokens、暗色 token 翻转、aria-label
  通用基线执行,以 `ModelCatalogPanel.tsx` 为对照样板。
- 实现:`ConfigManagementPanel.tsx` 与 ModelCatalogPanel 同骨架(Card + Select + checks→Alert +
  Table/Tag/Empty);颜色只用 antd 主题色名(green/orange/red/purple),无硬编码 hex/rgb;
  交互控件全部带 aria-label;不新增路由,直接挂 /settings 页既有骨架 ModelCatalogPanel 之下。

## D2 全局布局真实样例校准(Gate A 裁决,采纳;校准步已执行,结论如下)

- 裁决:编码前以真实安装样例校准全局 OpenCode 配置目录;拿不到则全局扫描容错降级并在响应中声明。
- **校准结论(2026-12-09,本机真实安装样例,macOS arm64)**:全局根为 `~/.config/opencode/`
  (本机 `XDG_CONFIG_HOME` 未设置,取 `homedir()/.config/opencode`),实测布局:
  `opencode.json`(JSON 对象,顶层键 `$schema/disabled_providers/mcp/model/provider`,无 jsonc)、
  `commands/`(扁平 .md 文件,3 个)、`skills/`(每技能一目录,5 个)、`agents/` 不存在、
  另有 `plugins/`、`node_modules/`、`package.json`、`package-lock.json`、`cli.json`(0600)、
  `service.json`(0600)等插件/服务状态文件(不属于本扫描来源)。凭据存储
  `~/.local/share/opencode/auth.json` 存在(`XDG_DATA_HOME` 未设置,取默认),与
  model-catalog.ts:147-150 的默认推导一致。校准只读文件名与顶层键,不读取任何值。
- 实现:`defaultGlobalRoot()` = `XDG_CONFIG_HOME || ~/.config` 下 `opencode`;全局根可经
  `ConfigScanOptions.globalRoot` 注入(仅测试),路由不接受请求提供的任意路径;目录不存在时
  全部全局来源以 absent 返回,响应声明 `declarations.globalScope: 'unverified'`(存在时
  `'calibrated'`),`cfg.global.absent` warning 点名。检查码命名空间定稿为 `cfg.*`,
  与 model-catalog 的 `config.*`/`provider.*` 区分。

## D3 MCP 连接状态=配置派生,CP1 不做活体探测(Gate A 裁决,逐字采纳)

- 裁决:CP1 不做活体探测(不启动服务器、不伪造在线);活性探测如需要放 CP3 单独裁决。
- 实现:`buildConfigScan` 全程只有 existsSync/readdirSync/readFileSync,无 exec/spawn;
  `mcp.servers` 条目只给 type/disabled/命令形状(argv 只出首元素 basename 与个数,不出完整
  argv 值,避免本地路径外泄),remote 条目只报 url 存在性不报 URL 值;
  `declarations.mcpConnection: 'config_derived'` + 面板标题"MCP 连接状态(N,配置派生,
  非在线探测)"如实声明。

## D4 CP2 草稿/备份/审计为 CP2 事项(Gate A 裁决,采纳)

- 裁决:CP2 草稿进程内+文件级备份+内容哈希 CAS;保存审计事件表(迁移 20)由人裁后再启用。
- 本片响应:CP1 零写入零迁移,database 包零改动、无迁移;不做任何草稿/备份/保存审计;
  面板零写入控件并可见只读声明,e2e 断言无保存/启停/删除/恢复按钮。

## D5 受保护键清单三项,CP1 只读侧只做标记不做拒绝(Gate A 裁决,逐字采纳)

- 裁决:受保护键清单 = permissions 中 `hulane-control_*` 最终 deny、shell-ask 基线、
  `mcp.servers.hulane-control` 条目本体(含 disabled),与 `bin/install.mjs:85-97` 基线一致,
  owner 可随后修订;CP1 只读侧只做标记不做拒绝。
- 实现:保护评估经 `inspectHulane` 组合读取(同 hulane-diagnostics.ts:171-181 语义,不改该模块),
  deny 缺失(`cfg.protection.deny_missing`)、deny 后 allow/ask 削弱
  (`cfg.protection.deny_weakened`)、shell-ask 缺失(`cfg.protection.shell_ask_missing`)、
  hulane-control 被禁用(`cfg.mcp.protected_disabled`)均 error;基线齐备 → `cfg.protection.ok`;
  hulane-control 条目对照安装器基线给 ok/conflict/disabled/missing 四态并携带受保护标记;
  只标记不拒绝——扫描不修改配置,后续 CP2 保存引擎遇保护键 diff 必须拒绝的红线留待 CP2
  Gate A 包先批规格。

## D6 实现层补充裁定(coder 单写入者,依据 Gate A 包内授权范围)

- **checks 只含 cfg.\* 一层**:响应 `checks` 统一为本片自有 `cfg.*` 检查码;WB-025/WB-011
  的模块检查不重复拼接,其事实经组合段(catalog/hulane 摘要)如实呈现,避免三套检查码重复
  点名同一损坏。shell-ask 缺失在本片为 error(delta R4 明文),WB-011 内同名检查仍为 warning,
  两处语义各自成立、互不修改。
- **全局来源只做存在性**:delta R1 明文"对应来源存在性",全局 agents/commands/skills 只给
  state(absent/listed/unreadable)+count(名称不展开、权限不解析);全局 config 给状态与
  mcp.servers 条目计数,不深解析。深度清单留 CP2/CP3 按需扩展。
- **高危标记级别=warning**:`effect=allow` 的 shell 通配规则标记为"高危"Tag + warning 检查码,
  不用 error——它是项目自有 agent/command 的合法声明(对照样板 hulane-coder 的 shell-ask
  即非高危),保护性削弱(deny 被覆盖)才属 error;显著标记由 UI 高危 Tag + 检查项说明达成。
- **specs pin 文件实况**:工单转述"specs.test.mjs 在 hulane/scripts/test/ 下"与实况不符,
  实际 pin 文件为仓库根 `test/specs.test.mjs`(其导入 `hulane/scripts/lib/specs.mjs` 校验器);
  按实况更新。工单转述"capabilities 14→15"为陈旧口径,实查现值为 19(REQ-17…REQ-21 已累计
  增至 19),本片更新为 20。以文件实况为准,REQ-21 先例(pin 注释逐单累计)一致。
- **归档 delta 场景数**:Gate A 包首与工单均记 13S,实数 delta 正文 3+2+3+3+2+2=15 场景;
  按先例(REQ-17 D7/REQ-18 D7/REQ-21 包首勘误)以 delta 正文为准,主规格与 pin 均按 15 场景
  落盘,requirementCounts 钉 6(需求数 6 无争议)。

## R 验证收口(编排者,2026-12-09)

- Tester#1 VERDICT=passed(独立实跑):lint/typecheck/build exit 0;api 168/168、web 97/97、worker 95/95、database 189/189、workbench 根 7/7、hulane-adapter 11/11、opencode-adapter 40+2 门禁 skip;根 npm test 208/208、check:syntax exit 0;全套 e2e --retries=0 **29 文件/104 用例:100 passed/4 双门禁 skip/0 failed**;config-scan 单套件 9/9。零写入红线三层确认(测试断言源码实读 + 独立端到端探针复核 fixture 仓与全局目录 sha256+mtime 逐字节不变 + 路由级覆盖);凭据零返回三层确认(源码实读/断言在跑/独立探针注入假 key 响应零值);9/9 验收 PASS。
- Reviewer#1 VERDICT=approve,零 blocker。非阻塞发现记录(随 CP2 Gate A 包处理,不阻塞本片):
  - **C1**:agents/commands 清单静默过滤——文件名不匹配 `/^[\w:-]{1,64}$/` 或子目录 .md 被跳过且无检查码点名(config-scan.ts:302),建议补 `cfg.artifacts.skipped` 类检查码。
  - **C2**:R4"提示后续维护不得经普通 UI 覆盖"仅覆盖 protected_disabled 一条检查消息,ok/conflict/missing 态与面板 Tag 未携带——CP2 前补齐。
  - **O4**:parseFrontmatter 为宽容行级子集(畸形 frontmatter 按部分字段返回不点名降级)、全局根软链接被跟随无说明——随 CP2 补记 limits。
  - O1(handoff client 测试计数 5→6 笔误)、O3(错误态重试按钮无 aria-label,按钮文本可作可访问名)、O5(parsed 无对称 ok 检查码)、C3(空项目 protection=error 与 R1"不视为错误"的字面张力,按 R4 强制点名理解判定正确)、O6(e2e 由 Coder 实跑,验证员未复跑 playwright——Tester#1 已独立复跑全套 e2e 29 文件 0 failed,该观察闭环)。
- 结论:Tester#1 passed × Reviewer#1 approve → 编排者分块提交、授权推送、建 PR,进入 verify/合并流程。
