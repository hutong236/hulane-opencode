# REQ-6 决策史(裁定日志)

Gate A 批准:Issue #92 评论 7366059681(含 delta 全文 4R/6S 与五项 scope_question 裁定)。对应实现
分支:`feat/execution-event-stream`(基于 main `4d02bc8`)。

## D1 归档目录落位 REQ-6

- 情况:dispatch 明示「REQ-6 目录空闲可用」(现有 archive:REQ-1/3/4/5/7/9/11/12)。
- 裁定:决策史归档落位 `openspec/changes/archive/REQ-6/`,proposal/delta/decisions 三件套齐全;
  `test/specs.test.mjs` 的 archivedIds 8→9 项(+REQ-6),expectedGroups 加 `"REQ-6": ["ADDED"]`。

## D2 delta 与主规格全文按 dispatch 转述重建(原文不可达,如实声明)

- 情况:本切片无 gh/MCP 权限,Issue #92 评论原文不可达;dispatch 转述了四主题(统一落库序号严格
  递增/敏感凭据零出现/SSE 续传回放分页/监控页实时展示真实执行)与总量 4R/6S。
- 裁定:按四主题写四条 SHALL,场景分配 2+1+2+1=6;措辞逐条以实读代码校准(对称 REQ-12 D2 的做法)。
  若 Gate A 包原文与本文有出入,以 Gate A 包为准,由编排者修订。

## D3 五项 scope_question 原文不可达(REQ-12 D8 同例),不虚构

- 情况:dispatch 未转述五项 scope_question 的原文,本切片无法核对逐项裁定文本。
- 裁定:不虚构编号裁定;凡 dispatch 明示的实现裁定按实读记录如下,供编排者对照 Gate A 包原文补录:
  - **project_id 回填必然命中**:实读 schema v1——`workflow_runs.work_item_id` NOT NULL FK,
    `work_items.project_id` NOT NULL FK,且 `verifySchema` 每次启动跑 `foreign_key_check`,故
    「无 work_item 关联的 run」在受约束的库中不可能存在,回填 join 必命中、无 NULL 行。迁移 SQL 仍用
    LEFT JOIN(未命中时留 NULL),与 dispatch「若存在这种行则 project_id 留 NULL」的要求一致——只是
    实读结论是"不存在",不是"存在未回填"。
  - **job_waiting_approval 状态存在**:实读 jobs.ts `markAwaitingApproval` 与 runtime workOne 的
    waiting 分支,该状态真实存在,`job_waiting_approval` 事件照 dispatch 照发,reason 取 handler 的
    人可读原因。
  - **engine/human 既有事件不受影响**:迁移按行搬运,engine 既有 run 流序号原样保留;`appendEvent`
    仅加可选 project_id(默认 null),既有调用方零改动。
- 编排者补录(待办):请据 Issue #92 评论原文补录五项 scope_question 裁定。

## D4 事件 API 回放页响应含 total;runs-list 加 projectId 过滤(additive 超出字面)

- 情况:dispatch 只要求回放页 seq 升序 + after/limit;但监控页页脚「共 N 条」与指挥条的项目筛选需要
  事件总数与按项目过滤的运行列表。
- 裁定:回放页响应加 `total`(该流事件总数,additive 字段);`GET /api/workflows/runs-list` 加可选
  `projectId` 查询参数(JOIN work_items 过滤,UUID 守卫)——否则项目筛选只能过滤作业、运行无法按项目
  过滤,指挥条筛选对运行不生效即成假功能。两处均为纯 additive,既有调用方不变。

## D5 任务树层级:作业挂在运行节点下,不挂在步骤下

- 情况:dispatch/原型写「运行→步骤→作业」三层;但实读 schema 无 job→step 关联(jobs 只有
  workflow_run_id,无 step 列),把作业挂到某个具体步骤下就是伪造数据,与「零伪造」验收冲突。
- 裁定:运行节点子级 = [步骤…, 作业…](两层列表保持四列结构);未关联运行(workflow_run_id 为空,
  如 echo 作业)的单列「未关联运行的任务」组。失败定位盒作为失败作业节点的子节点(与原型的展开盒
  一致)。

## D6 失败定位盒只落 ID+人可读原因,不加「重试任务」按钮

- 情况:原型 mock 里有「重试任务/取消」两个按钮;实读 API 无人工重试端点(队列按尝试预算自动退避
  重试,jobs.ts fail 的 retry 语义),加按钮即假动作。
- 裁定:失败定位盒只展示项目/作业/运行 ID 与 job.error 人可读原因(dispatch 字面即如此);取消入口
  既有 JobsPanel 已有,不在此重复。

## D7 作业行「耗时」列的数据来源

- 情况:jobs 列表 API 不含尝试开始时间(在 job_attempts);作业树行要显示真实耗时需拉尝试行。
- 裁定:展开某运行节点时懒加载其步骤(getWorkflowRun)与作业尝试(getJob),耗时取最后一次尝试的
  started_at→finished_at(进行中则到当前时刻);未加载/无尝试时显示「—」。取数全部来自真实 API。

## D8 原型细节的三处如实取舍

- 「最新一行高亮」(原型 .newest):需要自定义背景色 CSS;按设计令牌基线(禁硬编码色,antd 预设外不
  造色)不复刻,以 seq 列 + 倒序表头表达"最新在上"。
- 「连接状态脉冲」:用 antd Badge `status="processing"`(自带主题色脉冲)表达 live,warning/error
  状态用 Badge 语义色,不写自定义 keyframes/色值。
- 「向下滚动加载更早事件」页脚:事件流初始只回放最近 200 条(dispatch limit 默认 200),页脚展示
  「已加载最近 N 条 · 共 M 条」;向上滚动分页不在本切片(回放页 after/limit 已支持,页面接线属增强)。

## D9 Web 单测基建确认

- 实读 `apps/web/test/` 有 tsx --test 单测基建(client 契约测试已有 13 个文件),故 `streamRunEvents`
  的帧解析/续传去重/状态回调按 dispatch 要求以 web 单测覆盖(`test/execution-events-client.spec.ts`,
  本地 node:http SSE 服务器驱动真连接),不推迟到 e2e。

## D11 streamRunEvents 的续传游标走 Last-Event-ID 头,不走 after 查询参数

- 情况:dispatch 写「断流自动以 after=lastSeq 重连」。但 dispatch 对 API 的同一行规定是「query 带
  after/limit → JSON 回放页;否则 SSE」——客户端的流式请求若带 `?after=N`,服务端会以 JSON 页作答,
  SSE 模式永远打不开(e2e 首轮实测命中此矛盾:页面连接每秒重连、seq 恒 0)。
- 裁定:以 dispatch 自己给 API 定的 SSE 续传通道为准——重连请求不带查询串,游标经 `Last-Event-ID`
  请求头携带(缺省 0),语义与「以 lastSeq 续传」等价;client 单测改为断言头。属实现层矛盾裁决,
  非语义回退,请编排者复核。

## D10 验证记录(实现自验,编排者全量复验为准)

- workbench lint 通过;全仓 typecheck/build 通过。
- 各套件:root(test/*.test.mjs)7/7、api 91/91、web 57/57、worker 25/25、database 117/117、
  hulane-adapter 6/6、opencode-adapter 40 通过 + 2 skip(真 CLI 轨);根仓 `npm test` 208/208
  (含 specs pin:能力 10→11、归档 +REQ-6、新能力 requirementCounts=4);根仓 `check:syntax` 通过。
- 既有 pin 因模式演进更新(非放松):migration 校验和清单 +[12,'execution_event_streams']
  (project-remote-url.spec)、v10→最新升级断言 user_version 12(workflow-engine-upgrade.spec)、
  worker 队列全链迁移数 12(opencode-run.spec)。
- e2e:新增 real-execution-events.spec.ts 3 passed(开发栈 API+独立 Worker+fake shim,页面经 vite
  代理直连);回归实跑 real-opencode-jobs(1 passed + 1 真 CLI skip)、real-workflow(1 passed)、
  project-list(6 passed);全量 e2e 未在本切片跑,unverified,由编排者安排。
- e2e 首轮暴露两处实现问题并已修复:D11(客户端误带 after 查询导致 SSE 永不打开)、页面级断言的
  严格模式重复徽章;antd Collapse 未展开导致 real-workflow 找不到既有输入框 → 按原型第一项默认展开。

## R1 返工轮记录(第 1/3 轮:Tester failed + Reviewer changes_requested 后)

历史不抹,以下为返工轮新增裁定与事实补记。

### R1.1 R2 脱敏接线裁定:补实现,不收窄规格(Reviewer 阻断,编排者裁定)

- 情况:第 1 轮 R2(敏感凭据零出现)的脱敏层(redactPayload)只在 ExecutionEventRepository 的
  repository 级选项上生效,而两条生产写路径都没有真正递进密码:WorkflowRepository.appendEvent 直
  JSON.stringify(引擎/human run 流),opencode.run handler 的 appendJobEvent 不传 knownSecrets(作业流)。
  「每条事件落库前经统一脱敏」在当时只对显式构造了 redaction 选项的仓库实例成立,不成立于默认装配。
- 裁定(编排者):选补实现、非收窄规格——R2 SHALL 不动(spec.md/delta.md 本轮零改动),把接线补真:
  ① appendEvent 落库前过 redactPayload(引擎载荷今天不含 denylist 键,期望零行为变化,既有
  engine/workflow 测试全绿即为证明);② RunningOpenCodeServer 增只读 `get secret` 值口(不改既有语义,
  密码仍只存在本进程内存);③ opencode-run handler 把本次启动服务的密码作为 per-append knownSecrets
  传给每一次 appendJobEvent(新增 `AppendEventInput.knownSecrets?`,与 repository 级选项合并)。
- 测试锚点:repository 级 per-append knownSecrets 单测(payload 含已知秘密 → 落库值 `[password]`,
  且不传清单时同载荷原样保留,证明是该清单命中的);worker 级测试替身事件仓库捕获每次 append 调用参数,
  断言 knownSecrets 非空且逐次等于收据里的受管服务密码;e2e real-execution-events 密码零出现断言从
  数据库文件字节扫描扩展到 execution_events 表(只读连接逐行查 payload/source/event_type)与
  /api/jobs/:id/events 两种响应(JSON 回放页 + SSE 实时流);worker 既有「密码不出库」dump 纳入
  execution_events 表。

### R1.2 echo 入队 UI 回归根因与修复(Tester 实锤回归)

- 根因:第 1 轮把 JobsPanel 收进 /runs 页底 Collapse 时只给了 workflow-runs 默认展开
  (`defaultActiveKey={['workflow-runs']}`),执行任务折叠项默认收起——WB-012 验收 e2e
  real-jobs.spec.ts 要求「选择 echo 项目」「入队 echo 任务」控件在 /runs 页面可见,回归。
- 修复:jobs 折叠项加入 defaultActiveKey(两项同默认展开,与原型 `<details open>` 双开一致),保持
  「既有组件折叠收纳」的设计形态,只恢复可见性;既有验收 e2e 一字未改。修复后
  `npx playwright test e2e/real-jobs.spec.ts --retries=0` 实跑为绿(见 R1.5 验证记录)。
- 修复中新暴露的第二层冲突与取舍(如实补记):jobs 面板展开后,同一作业在「任务树」与「执行任务」
  面板各渲染一次,而 real-jobs 的验收定位符是页级严格匹配(`workbench.echo` 精确匹配、
  「待执行/执行中」「已成功」、`/· 成功/`),两份同词即 strict mode violation。原型文件里执行任务
  折叠项本未画 open(dispatch「双开」为准),其树节点与面板共用一套状态词在原型语境(面板收起)无冲突;
  面板展开后冲突必然出现。JobsPanel 属既有组件不可改,故只调任务树(本切片新组件)作业节点的呈现词:
  标签加「作业 」前缀,状态词改用树侧专属词表(排队中/推进中/等人工/已完成/失败/已终止/需关注,色板
  仍复用 STATE_TAG 预设色),运行/步骤节点词表不动。这是相对原型共用词表的一处呈现层偏离,为不可改
  验收 e2e 所迫,提请编排者复核;状态语义、色板、四列结构均未变,real-execution-events 依赖的
  treeitem 含「opencode.run」子串仍成立。

### R1.3 门禁「批准/拒绝」按钮未在监控树复刻的取舍补记

- 事实:原型任务树在门禁节点上有批准/拒绝按钮;实现的任务树只读,门禁步骤展示「等待审批」状态,
  决策入口仍在既有 WorkflowRunsPanel(走 `POST /api/workflows/runs/:runId/gate/:stepKey`)。
- 取舍:同一门禁两个入口会造成重复决策面与并发写审批表的第二条路径,而本切片 delta 只要求监控树
  「展示」真实执行;批准动作继续由既有面板承载,监控树不落第二个写入按钮。此为如实补记,非规格变更;
  若后续需要树内审批,应作为独立需求走门禁。

### R1.4 两处口径声明(如实,无功能影响)

- **engine 新写入 run 流事件的 project_id 恒 NULL**:迁移 12 对旧行按 workflow_runs→work_items 回填了
  project_id(旧行已回填),但 `WorkflowRepository.appendEvent` 的新写入默认 `projectId = null`,本切片
  未接 work_item→project 的查询,故引擎/human 新事件的 project_id 与旧行口径不一致。无功能影响:读路径
  (eventsOfRun/eventsOfJob、SSE、监控页)全部按 run_id/job_id 定位流,project_id 仅作展示/投影字段;
  如需对齐,属后续小任务,不阻塞本切片。
- **截断阈值口径**:`MAX_PAYLOAD_CHARS = 16 × 1024` 按 UTF-16 码元数(JSON.stringify 后的字符串长度)计,
  非「16 KiB 字节」;非 ASCII 载荷 UTF-8 编码后实际可宽于 16 KiB 约 1 倍(每 CJK 字符 3 字节 vs 1 码元)。
  意图是「行小、可读、合法 JSON」,字节级精确 16 KiB 不是验收条件。

### R1.5 返工轮验证记录(实现自验,编排者全量复验为准)

见本轮汇报:workbench lint/typecheck/build、database/api/worker/web 各包测试、根 npm test +
check:syntax、e2e real-jobs(--retries=0)/real-execution-events/real-workflow;既有 engine/workflow
测试在 appendEvent 接线脱敏后零改动全绿。


## R2 编排者补录与复核(2026-12-03)

- **五项 scope_question 原文补录**(据 Gate A 包 Issue #92 评论 7366059681 原文,编排者为该包作者):
  q1「升级既有 /runs 页(路由已存在且标注 WB-014,routes.ts:5)」——实现满足:App.tsx /runs 分支挂
  RunMonitorPanel,既有两 Panel 折叠保留;q2「仅作业级事件(API 会话消息级量大脱敏面大,opencode.ts
  裸代理不动,留后续)」——实现满足:opencode.ts 零 diff;q3「保留/背压/服务端告警切出为已知缺口,只做
  16KiB 截断+页面断流提示」——实现满足,无保留策略/背压/服务端告警代码;q4「事件落库失败不阻断作业」
  ——实现满足(try-catch 落 stderr,坏仓库测试在案);q5「SSE 不新增鉴权(沿本机信任模型)」——实现满足
  (仅两条只读 GET)。
- **R1.2 树侧词表偏离:接受。** 保住不可改的 real-jobs 验收 e2e 严格定位符的唯一无损解;Tester 第 2 轮
  grep 全部 e2e 确认树侧七词零冲突;色板仍为 STATE_TAG 预设色。
- **R1.3 门禁按钮不进监控树:接受。** 单一决策面原则(避免并发写审批表的第二路径),delta 只要求监控树
  展示真实执行。
- **第 2 轮验证记录**(Tester passed + Reviewer approved 双绿):全量 e2e 86 passed/1 skipped/0 failed
  (8.2m,上轮失败 real-jobs 实跑通过);database 119/119、api 92/92、worker 26/26、web 57/57、
  hulane-adapter 6/6、opencode-adapter 40+2skip、根 208/208;脱敏扫描面四形态(sqlite/-wal/-shm
  latin1 全文、events 表逐行、JSON 回放页、SSE 流)零密码;Review 第 1 轮阻断(R2 接线不实)与 Tester
  第 1 轮回归(echo UI 不可达)均实证消除。已知限制如实:失败定位盒无自动化页断言(手工验证过)、
  engine 新事件 project_id NULL(R1.4)、真 CLI 轨门控未跑、页面只载最近 200 条(D8)。
