import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CAPABILITY_SPEC_FILE,
  DELTA_SPEC_FILE,
  SPECS_DIR,
  isCapabilitySpecPath,
  isDeltaSpecPath,
  validateCapabilitySpec,
  validateDeltaSpec,
  validateSpecFile,
} from "../hulane/scripts/lib/specs.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const chineseSpec = [
  "# billing Specification",
  "",
  "## Purpose",
  "",
  "中文目的说明：账单能力的行为基线。",
  "",
  "## Requirements",
  "",
  "### Requirement: 开票",
  "",
  "系统 SHALL 按合同金额开具发票。",
  "",
  "#### Scenario: 正常开票",
  "",
  "- WHEN 合同已确认",
  "- THEN 生成等额发票",
  "",
  "#### Scenario: 金额为零",
  "",
  "- WHEN 合同金额为零",
  "- THEN 拒绝开票并提示原因",
].join("\n");

test("a Chinese capability spec with the full heading skeleton validates", () => {
  const result = validateCapabilitySpec(chineseSpec);
  assert.equal(result.capability, "billing");
  assert.deepEqual(result.requirements, [
    { name: "开票", scenarios: ["正常开票", "金额为零"] },
  ]);
});

test("capability spec heading drift is rejected", () => {
  assert.throws(() => validateCapabilitySpec("# billing\n\n## Purpose\n\n## Requirements\n"), /Specification/);
  assert.throws(() => validateCapabilitySpec(`# a Specification\n# b Specification\n\n## Purpose\n\n## Requirements\n`), /exactly one H1/);
  assert.throws(() => validateCapabilitySpec("# billing Specification\n\n## Requirements\n"), /## Purpose/);
  assert.throws(() => validateCapabilitySpec("# billing Specification\n\n## Purpose\n"), /## Requirements/);
  assert.throws(() => validateCapabilitySpec("# billing Specification\n\n## Purpose\n\n## Requirements\n"), /at least one/);
  assert.throws(
    () => validateCapabilitySpec("# billing Specification\n\n## Purpose\n\n## Requirements\n\n### Requirement: 开票\n\n系统 SHALL 开票。\n"),
    /Scenario/,
  );
  assert.throws(() => validateCapabilitySpec(""), /empty/);
});

test("every requirement needs its own scenario", () => {
  const twoRequirements = `${chineseSpec}\n\n### Requirement: 退票\n\n系统 SHALL 支持退票。\n`;
  assert.throws(() => validateCapabilitySpec(twoRequirements), /退票/);
});

test("delta specs need at least one recognized group with entries", () => {
  assert.throws(() => validateDeltaSpec("## Purpose\n\n普通文档。\n"), /ADDED\|MODIFIED\|REMOVED\|RENAMED/);
  assert.throws(() => validateDeltaSpec("## ADDED Requirements\n"), /entries/);
  assert.throws(() => validateDeltaSpec(""), /empty/);
});

test("ADDED and MODIFIED delta entries carry scenarios", () => {
  const result = validateDeltaSpec([
    "## ADDED Requirements",
    "",
    "### Requirement: 开票",
    "",
    "系统 SHALL 开票。",
    "",
    "#### Scenario: 正常开票",
    "",
    "- WHEN 已确认",
    "- THEN 开票",
    "",
    "## MODIFIED Requirements",
    "",
    "### Requirement: 退票",
    "",
    "#### Scenario: 全额退票",
    "",
    "- WHEN 申请在期限内",
    "- THEN 全额退款",
  ].join("\n"));
  assert.deepEqual(result.groups, [
    { group: "ADDED", requirements: ["开票"] },
    { group: "MODIFIED", requirements: ["退票"] },
  ]);
  assert.throws(
    () => validateDeltaSpec("## ADDED Requirements\n\n### Requirement: 开票\n\n系统 SHALL 开票。\n"),
    /Scenario/,
  );
});

test("REMOVED groups need no scenario while RENAMED groups need FROM and TO lines", () => {
  const removed = validateDeltaSpec("## REMOVED Requirements\n\n### Requirement: 作废功能\n\n整块删除。\n");
  assert.deepEqual(removed.groups, [{ group: "REMOVED", requirements: ["作废功能"] }]);

  assert.throws(
    () => validateDeltaSpec("## RENAMED Requirements\n\n### Requirement: 新名称\n\n- FROM: `### Requirement: 旧名称`\n"),
    /"TO:" line/,
  );
  assert.throws(
    () => validateDeltaSpec("## RENAMED Requirements\n\n### Requirement: 新名称\n\n- TO: `### Requirement: 新名称`\n"),
    /"FROM:" line/,
  );
  const renamed = validateDeltaSpec([
    "## RENAMED Requirements",
    "",
    "### Requirement: 账单导出",
    "",
    "- FROM: `### Requirement: 导出账单`",
    "- TO: `### Requirement: 账单导出`",
  ].join("\n"));
  assert.deepEqual(renamed.groups, [{ group: "RENAMED", requirements: ["账单导出"] }]);
});

test("path routing sends main specs and deltas to their validators", () => {
  assert.equal(isCapabilitySpecPath(`${SPECS_DIR}/billing/${CAPABILITY_SPEC_FILE}`), true);
  assert.equal(isCapabilitySpecPath(`${SPECS_DIR}/billing/notes.md`), false);
  assert.equal(isDeltaSpecPath(`openspec/changes/archive/REQ-3/${DELTA_SPEC_FILE}`), true);
  assert.equal(isDeltaSpecPath(`openspec/changes/archive/REQ-3/proposal.md`), false);
  assert.equal(validateSpecFile("README.md", "# Readme\n"), null);

  const capability = validateSpecFile(`${SPECS_DIR}/billing/${CAPABILITY_SPEC_FILE}`, chineseSpec);
  assert.equal(capability.kind, "capability");
  const delta = validateSpecFile(`openspec/changes/archive/REQ-3/${DELTA_SPEC_FILE}`, "## ADDED Requirements\n\n### Requirement: 开票\n\n#### Scenario: 开\n");
  assert.equal(delta.kind, "delta");
});

test("dogfood specs in this repository pass their own validator", () => {
  // 扫描本仓全部主规格:新增 capability 自动纳入校验
  const specsRoot = path.join(repositoryRoot, SPECS_DIR);
  const capabilities = fs.readdirSync(specsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(capabilities, ["hulane-execution-discipline", "hulane-release-workflow", "hulane-spec-layer", "hulane-work-item-lifecycle", "workbench-api-hardening", "workbench-approval-center", "workbench-code-evidence", "workbench-config-management", "workbench-crash-recovery", "workbench-cross-project-dag", "workbench-cross-project-scheduler", "workbench-execution-event-stream", "workbench-hulane-diagnostics", "workbench-integration-test-runner", "workbench-job-queue-runtime", "workbench-opencode-executor", "workbench-requirement-acceptance", "workbench-requirement-registry", "workbench-requirement-subtasks", "workbench-work-item-sync", "workbench-workflow-engine", "workbench-workspace-manager"]); // REQ-49: capabilities 字母序插 workbench-requirement-registry
  const requirementCounts = {};
  for (const capability of capabilities) {
    const spec = validateSpecFile(
      `${SPECS_DIR}/${capability}/${CAPABILITY_SPEC_FILE}`,
      fs.readFileSync(path.join(specsRoot, capability, CAPABILITY_SPEC_FILE), "utf8"),
    );
    assert.equal(spec.kind, "capability");
    assert.equal(spec.capability, capability);
    assert.ok(spec.requirements.length >= 1);
    for (const requirement of spec.requirements) assert.ok(requirement.scenarios.length >= 1);
    requirementCounts[capability] = spec.requirements.length;
  }
  assert.equal(requirementCounts["hulane-release-workflow"], 6);
  assert.equal(requirementCounts["hulane-execution-discipline"], 5);
  // REQ-1 追溯补规格:两个 workbench 能力各五个 ADDED 需求;REQ-13(GUI 验收 P1/P2 修复批)各 +1/+2
  assert.equal(requirementCounts["workbench-requirement-subtasks"], 6);
  assert.equal(requirementCounts["workbench-work-item-sync"], 7);
  // REQ-2 追溯补规格:PR #79 的 WB-011 诊断能力,五个需求(按实读路由校准)
  assert.equal(requirementCounts["workbench-hulane-diagnostics"], 5);
  // REQ-4 重落 PR #84(WB-012+013):作业队列运行时八个需求、工作流引擎七个需求(按实读代码校准);
  // REQ-13 给工作流引擎 +1(执行工作项可发现且启动入口如实呈现);
  // REQ-14 给工作流引擎 +1(委托步骤经 opencode.run 真实执行并回填结算,WB-012 CP3b);
  // REQ-31(WB-027 CP1)工作流引擎 +6(草稿隔离与发布幂等/发布期校验与环境事实/当前版本指针与
  //   历史回滚/版本化导入导出信封/草稿预览推进序/新步骤类型与发布期载荷校验),R1 MODIFIED 需求数不变;
  // REQ-36(WB-027 CP2)工作流引擎 +1(设计器画布与文档互转,ADDED),需求数 15→16
  // REQ-47(C2 执行域清理)作业删除清理 +1(3 场景,ADDED),需求数 8→9
  assert.equal(requirementCounts["workbench-job-queue-runtime"], 9);
  // REQ-37(WB-027 CP3)工作流引擎 +2(agent 步骤经已证明只读代理真实执行/mcp 步骤只读校验执行,
  //   各 2 场景,ADDED;两个 MODIFIED 需求整块替换不增需求数),需求数 16→18,场景 53→61;
  // REQ-40(draft_deleted 发布事件审计,归档 REQ-29)工作流引擎 +1(设计器发布链全程可审计,
  //   3 场景,ADDED),需求数 18→19,场景 61→64;
  // REQ-43(具名非只读 agent 工作流执行,归档 REQ-32)工作流引擎 2 MODIFIED 整块替换
  //   (agent 步骤经名册证明与授权门 4 场景 取代 只读代理 2 场景;发布期校验 6→7 场景),
  //   需求数 19 不变,场景 64→67(实测,见 archive/REQ-32/decisions.md D2)
  // REQ-47(C2 执行域清理)终态运行删除 +1(2 场景,ADDED),需求数 19→20
  // REQ-51(C4 审计/设计器/会话删除)已发布定义可删 +1(2 场景,ADDED),需求数 20→21
  assert.equal(requirementCounts["workbench-workflow-engine"], 21);
  // REQ-5(WB-012 CP3a)重落为 REQ-12 归档:opencode.run 执行器三个需求、五个场景(按实读代码校准);
  //   REQ-13 给首需求 +2 场景,REQ-16 再 +2 场景(需求数不变);REQ-43(归档 REQ-32)首需求
  //   正文展期+1 场景(7→8,实测),需求数不变
  // REQ-51(C4)会话记录可删 +1(2 场景,ADDED,purpose 展期收编),需求数 3→4
  assert.equal(requirementCounts["workbench-opencode-executor"], 4);
  // REQ-6(WB-014)执行事件流:四个需求、六个场景(采集管道/脱敏/SSE 续传/监控页,按实读代码校准)
  // REQ-47(C2 执行域清理)事件批量清理 +1(2 场景,ADDED),需求数 4→5
  assert.equal(requirementCounts["workbench-execution-event-stream"], 5);
  // REQ-8(WB-015)人工审批中心:四个需求、七个场景(队列与证据/受控决策/范围绑定/超时收割,按实读代码校准);
  //   REQ-43(归档 REQ-32)首需求正文展期+1 场景(7→8,实测),需求数不变
  // REQ-47(C2 执行域清理)已决审批行清理 +1(2 场景,ADDED),需求数 4→5
  assert.equal(requirementCounts["workbench-approval-center"], 5);
  // REQ-11(WB-016)跨项目任务 DAG:五个需求、十个场景(存在性与禁自引用/加边即环校验留审计/
  //   查询拓扑序无本地路径/坏图如实不伪报/删除保护+队列语义不变,按实读代码校准);
  //   REQ-17(WB-018)MODIFIED 末位需求(正文替换+新增派发消费场景,delta 未提及的既有场景保留)需求数不变
  // REQ-49(C3 需求域删除)执行工作项受控删除通道 +1(2 场景,ADDED),需求数 5→6;
  //   被依赖保护需求 MODIFIED 整块替换(直库语义改写+删除通道清双边边,两个既有队列场景保留)需求数不变
  assert.equal(requirementCounts["workbench-cross-project-dag"], 6);
  // REQ-49(C3 需求域删除)需求登记域新能力:两个需求、六个场景(需求整删 4 + 影响分析删除 2,
  //   按 Gate A delta 正文逐字校准,见 archive/REQ-49/decisions.md D9)
  assert.equal(requirementCounts["workbench-requirement-registry"], 2);
  // REQ-17(WB-018)跨项目调度:新能力九个需求、十八个场景(显式提交持久化/派发时依赖强制/快照唯一
  //   权威/单写者与配额/公平防饥饿/取消暂停重试/决策可审计/API 受控暴露/运行态视图,按 Gate A delta
  //   正文逐字校准——包首"ADDED 8R"计数与正文 9 需求不符,以正文为准,见 REQ-17 decisions.md D7)
  // REQ-47(C2 执行域清理)调度任务删除清理 +1(2 场景,ADDED),需求数 9→10
  assert.equal(requirementCounts["workbench-cross-project-scheduler"], 10);
  // REQ-13(WB-017)多项目工作区隔离:新能力四个需求、六个场景(映射可审计经 Hulane 创建 2/
  //   检查 fail-closed 2/清理守门 1/状态 API 无凭据 1,按实读代码校准);
  //   REQ-13 给 opencode-executor 首需求 +2 场景(绑定启动/无绑定不变),给 workflow-engine
  //   「推进经作业队列驱动」+2 场景(工作区内执行/无工作区回退),两能力需求数不变
  // REQ-47(C2 执行域清理)移除行硬删除 +1(2 场景,ADDED),需求数 4→5
  assert.equal(requirementCounts["workbench-workspace-manager"], 5);
  // REQ-17(WB-019)崩溃恢复:新能力六个需求、十五个场景(只读对账 2/分工边界 3/确定性重放与危险分级 3/
  //   操作日志与 CAS 2/人工处置受控幂等 3/轮询自链有界 2,按 Gate A delta 正文逐字校准——包首"13S"
  //   计数与正文 15 场景不符,以正文为准,见 REQ-18 decisions.md D7);
  //   workbench-workflow-engine「运行与步骤状态机受控迁移」MODIFIED(正文替换+恢复通道三场景新增,
  //   delta 未提及的既有三场景保留,该需求场景 3→6,需求数 9 不变)
  // REQ-47(C2 执行域清理)恢复发现清理 +1(2 场景,ADDED),需求数 6→7
  assert.equal(requirementCounts["workbench-crash-recovery"], 7);
  // REQ-19(WB-020)代码证据:新能力五个需求、九个场景(只读聚合 2/五态与不一致 2/PR 降级 2/
  //   时效缓存 1/API 契约与 Run 关联 2,按 Gate A delta 正文逐字校准)
  assert.equal(requirementCounts["workbench-code-evidence"], 5);
  // REQ-20(WB-023)集成测试运行器:新能力四个需求、九个场景(版本化持久化 2/真实 HTTP 与按服务归属失败 5/
  //   JUnit 与 JSON 报告 1/启动查询与并发防护 1,按 Gate A delta 正文逐字校准)
  // REQ-47(C2 执行域清理)运行行报告清理 +1(2 场景,ADDED),需求数 4→5
  assert.equal(requirementCounts["workbench-integration-test-runner"], 5);
  // REQ-21(WB-024)需求级验收:新能力四个需求、九个场景(唯一不可改决策 2/服务端硬性不变量 4/
  //   报告版本化可审计 2/驳回返工追溯 1,按 Gate A delta 正文逐字校准)
  assert.equal(requirementCounts["workbench-requirement-acceptance"], 4);
  // REQ-30(WB-026 CP1)只读配置发现:新能力六个需求、场景共十五个(3+2+3+3+2+2,按 Gate A
  //   delta 正文逐字校准——包首"13S"为计数笔误,以正文 15 场景为准,见 REQ-22 decisions.md D6;
  //   工单号 30 与归档目录号解耦:实查 archive max=REQ-21,落位 max+1=REQ-22)
  // REQ-34(WB-026 CP2)配置草稿/diff/受控保存/备份恢复:MODIFIED 3R + ADDED 4R → 6→10
  //   (场景:CP1 既有十五个中十四个保留,「无写入控件」被包正文取代(REQ-25 decisions.md D5),
  //   新增 CP2 场景十八个:MODIFIED 展期 1+1+2、ADDED 3+3+4+4,合计 14+18=32;
  //   工单号 34 与归档目录号解耦:实查 archive max=REQ-24,落位 max+1=REQ-25)
  // REQ-35(WB-026 CP3)非保护 MCP 条目受控启停/宿主层活性探测:MODIFIED 1R + ADDED 2R → 10→12
  //   (场景:CP2 既有三十二个中三十个保留,Web 面板需求正文按包 delta 展期并新增 2 场景(3→5),
  //   ADDED 受控启停 3 + 活性探测 3,合计 30+2+6=40;工单号 35 与归档目录号解耦:
  //   实查 archive max=REQ-25,落位 max+1=REQ-26)
  // REQ-41(配置写入审计表,docs/06 U6 闭合)config-management +1(配置写入全程可审计,5 场景,
  //   ADDED),需求数 12→13(工单号 41 与归档目录号解耦:实查 archive max=REQ-29,
  //   落位 max+1=REQ-30,工单号与归档号解耦的既有规则照旧,见其 decisions.md D0);
  // REQ-43(工作流执行名册及其审计,归档 REQ-32)+1(1 场景,ADDED),需求数 13→14,
  //   场景 45→46(Gate A 包首"+1R/2S"与 ADDED 正文 1 场景不符,以正文实测为准,见其 decisions.md D2)
  assert.equal(requirementCounts["workbench-config-management"], 14);
  // REQ-32(WB-028 收尾单)API 入口加固:新能力一个需求、四个场景(伪造 Origin 403 零副作用/
  //   Web 自身来源放行/无 Origin 放行/非回环 Host 403,按 Gate A delta 正文逐字校准)。
  //   requirementCounts 断言的是需求数:1R/4S → 钉 1(工单散文"requirementCounts=4"系把
  //   场景数读进 pin 名,按包正文 1R/4S 与校验器语义钉 1,见 REQ-24 decisions.md D8);
  //   (工单号 32 与归档目录号解耦:实查 archive max=REQ-23,落位 max+1=REQ-24,
  //   工单号与归档号解耦的既有规则照旧,见 REQ-24 decisions.md D0)
  assert.equal(requirementCounts["workbench-api-hardening"], 1);

  // 扫描全部决策史归档 delta:新增归档自动纳入校验
  const archiveRoot = path.join(repositoryRoot, "openspec", "changes", "archive");
  const archivedIds = fs.readdirSync(archiveRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  // REQ-47(C2 执行域清理)归档 1 包落位(工单 REQ-47 与归档目录同号),archivedIds 钉扎 +REQ-47
  // REQ-49(C3 需求域删除)归档 1 包落位(工单 REQ-49 与归档目录同号;REQ-48 已被 C2b 占用,
  //   归档号按批复修正为 REQ-49,见 archive/REQ-49/decisions.md D2),archivedIds 钉扎 +REQ-49
  // REQ-51(C4 审计/设计器/会话删除)归档 1 包落位(工单 REQ-51 与归档目录同号,高风险 Gate A
  //   经 /hulane_approve 显式批准,见 archive/REQ-51/decisions.md),archivedIds 钉扎 +REQ-51
  assert.deepEqual(archivedIds, ["REQ-1", "REQ-11", "REQ-12", "REQ-13", "REQ-14", "REQ-15", "REQ-16", "REQ-17", "REQ-18", "REQ-19", "REQ-20", "REQ-21", "REQ-22", "REQ-23", "REQ-24", "REQ-25", "REQ-26", "REQ-27", "REQ-28", "REQ-29", "REQ-3", "REQ-30", "REQ-31", "REQ-32", "REQ-4", "REQ-47", "REQ-49", "REQ-5", "REQ-51", "REQ-6", "REQ-7", "REQ-8", "REQ-9"]);
  // REQ-7 的 delta 是首个 MODIFIED 归档:两个能力各一个 MODIFIED 组;
  // REQ-11 的 delta:新能力四个 ADDED + 两个能力各展期一个 MODIFIED 条目;
  // REQ-1 的 delta 是追溯性补规格:两个 workbench 能力合并为一个 ADDED 组;
  // REQ-4 的 delta:WB-012+013 两能力 15 条 ADDED 需求合并为一个 ADDED 组(对称 REQ-1);
  // REQ-12 的 delta:WB-012 CP3a(opencode.run 执行器)一个能力 3 条 ADDED 需求
  //   (工单号为 REQ-5,归档目录因既有 REQ-5 被占用而落位 REQ-12,见其 decisions.md D1)
  // REQ-6 的 delta:WB-014 执行事件流,一个能力 4 条 ADDED 需求、场景共六个(2+1+2+1)
  // REQ-13 的 delta:GUI 验收 P1/P2 修复批,三能力 4 条 ADDED 需求合并为一个 ADDED 组
  //   (工单 BUG-8 与目录号解耦,取 archive max+1=13,见其 decisions.md D6)
  // REQ-14 的 delta:WB-012 CP3b workflow delegate,工作流引擎 1 ADDED + 2 MODIFIED(同一 MODIFIED 组)
  //   (工单 REQ-9 与目录号解耦:既有 REQ-9 被执行纪律守卫占用,落位 archive max+1=14,见其 decisions.md D1)
  // REQ-15 的 delta:WB-016 跨项目任务 DAG,新能力一个 ADDED 组(工单 REQ-11 与目录号解耦:
  //   既有 REQ-11 被离线韧性单占用,落位 archive max+1=15,见其 decisions.md D1)
  // REQ-16 的 delta:WB-017 多项目工作区隔离,一个 ADDED 组 + 两个 MODIFIED 组
  //   (工单 REQ-13 与目录号解耦:既有 REQ-13 被 GUI 验收修复批占用,落位 archive max+1=16,
  //   见其 decisions.md D1)
  // REQ-17 的 delta:WB-018 跨项目调度,一个 ADDED 组(9 需求)+ 一个 MODIFIED 组(dag 1 需求)
  //   (工单 REQ-16 与目录号解耦:既有 REQ-16 被 WB-017 占用,落位 archive max+1=17,见其 decisions.md D6)
  // REQ-32 的 delta:REQ-43 具名非只读 agent 工作流执行,四能力同包——workflow-engine 2 MODIFIED、
  //   opencode-executor 1 MODIFIED、approval-center 1 MODIFIED(三个 MODIFIED 组,按 delta 文件内
  //   出现序)+ config-management 1 ADDED(组序按 delta 文件内出现序);
  //   (工单 REQ-43 与归档目录号解耦:实查 archive max=REQ-31,落位 max+1=REQ-32,见其 decisions.md D0)
  // REQ-47 的 delta:C2 执行域清理,八能力同包——每能力 1 条 ADDED 需求(八个 ADDED 组,
  //   组序按 delta 文件内出现序:作业队列/工作流引擎/审批中心/执行事件流/集成测试运行器/
  //   跨项目调度/崩溃恢复/工作区管理;工单 REQ-47 与归档目录同号,见其 decisions.md)
  // REQ-49 的 delta:C3 需求域删除,三能力同包——registry 1 组 ADDED(2 需求)/acceptance 1 组
  //   MODIFIED(2 需求)/dag MODIFIED(1 需求)+ADDED(1 需求),组序按 delta 文件内出现序
  //   (validateDeltaSpec 实测,见 archive/REQ-49/decisions.md D9;工单 REQ-49 与归档目录同号)
  // REQ-51 的 delta:C4 审计/设计器/会话删除,三能力同包——config-management 1 组 MODIFIED(1 需求
  //   4 场景)/workflow-engine 1 组 MODIFIED(1 需求 3 场景)+1 组 ADDED(1 需求 2 场景)/
  //   opencode-executor 1 组 ADDED(1 需求 2 场景),组序按 delta 文件内出现序(validateDeltaSpec
  //   实测 ["MODIFIED","MODIFIED","ADDED","ADDED"];包首组序计数 [MODIFIED,MODIFIED,MODIFIED,ADDED]
  //   与正文组结构不符,以正文为准,见 archive/REQ-51/decisions.md D4;工单 REQ-51 与归档目录同号)
  const expectedGroups = { "REQ-1": ["ADDED"], "REQ-11": ["ADDED", "MODIFIED"], "REQ-12": ["ADDED"], "REQ-13": ["ADDED"], "REQ-14": ["ADDED", "MODIFIED"], "REQ-15": ["ADDED"], "REQ-16": ["ADDED", "MODIFIED"], "REQ-17": ["ADDED", "MODIFIED"], "REQ-18": ["ADDED", "MODIFIED"], "REQ-19": ["ADDED"], "REQ-20": ["ADDED"], "REQ-21": ["ADDED"], "REQ-22": ["ADDED"], "REQ-23": ["MODIFIED", "ADDED"], "REQ-24": ["ADDED"], "REQ-25": ["MODIFIED", "ADDED"], "REQ-26": ["MODIFIED", "ADDED"], "REQ-27": ["MODIFIED", "ADDED"], "REQ-28": ["MODIFIED", "ADDED", "MODIFIED"], "REQ-29": ["ADDED"], "REQ-3": ["ADDED"], "REQ-30": ["ADDED"], "REQ-32": ["MODIFIED", "MODIFIED", "MODIFIED", "ADDED"], "REQ-4": ["ADDED"], "REQ-47": ["ADDED", "ADDED", "ADDED", "ADDED", "ADDED", "ADDED", "ADDED", "ADDED"], "REQ-49": ["ADDED", "MODIFIED", "MODIFIED", "ADDED"], "REQ-5": ["ADDED"], "REQ-51": ["MODIFIED", "MODIFIED", "ADDED", "ADDED"], "REQ-6": ["ADDED"], "REQ-7": ["MODIFIED", "MODIFIED"], "REQ-8": ["ADDED", "MODIFIED"], "REQ-9": ["ADDED"] };
  // REQ-31 是首个 design-only 归档(REQ-42 project_task 执行通道权限链设计文档,业主 R1–R5 批准):
  //   仅 proposal.md + decisions.md,无 delta spec——设计-only 交付 specs 零改动,
  //   不参与 delta 组校验(工单号 42 与归档目录号解耦:实查 archive max=REQ-30,落位 max+1=REQ-31,
  //   见其 decisions.md D0/D-spec)
  const designOnlyArchives = new Set(["REQ-31"]);
  for (const id of archivedIds) {
    if (designOnlyArchives.has(id)) continue;
    const delta = validateSpecFile(
      `openspec/changes/archive/${id}/${DELTA_SPEC_FILE}`,
      fs.readFileSync(path.join(archiveRoot, id, DELTA_SPEC_FILE), "utf8"),
    );
    assert.equal(delta.kind, "delta");
    assert.deepEqual(delta.groups.map((group) => group.group), expectedGroups[id]);
  }
  const req7 = validateSpecFile(
    `openspec/changes/archive/REQ-7/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-7", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req7.groups.flatMap((group) => group.requirements), [
    "Gate A 预授权同轮放行",
    "预授权硬边界（状态机强制）",
    "approval_source 留痕与写入通道收口",
    "delta 全文进 Gate A 审批包",
  ]);
  // REQ-8 的 delta:WB-015 人工审批中心,一个能力 4 条 ADDED 需求 + 工作流引擎两条 MODIFIED 需求
  //   (工单号为 REQ-7,归档目录因既有 REQ-7 被 V3.7 占用而落位 REQ-8,见其 decisions.md/proposal 头注)
  const req8 = validateSpecFile(
    `openspec/changes/archive/REQ-8/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-8", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req8.groups.flatMap((group) => group.group), ["ADDED", "MODIFIED"]);
  assert.deepEqual(req8.groups[0].requirements, [
    "审批队列与证据展示",
    "决策只经受控核验通道写入",
    "范围绑定与漂移失效",
    "超时收割",
  ]);
  assert.deepEqual(req8.groups[1].requirements, [
    "步骤推进留序审计",
    "审批门挂起与恢复",
  ]);
  // REQ-9 的 delta 是执行纪律守卫新能力:五个 ADDED 需求
  const req9 = validateSpecFile(
    `openspec/changes/archive/REQ-9/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-9", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req9.groups.flatMap((group) => group.requirements), [
    "git 钩子绕过拦截",
    "lint/formatter 配置保护",
    "提交内容卫生检查",
    "全局生效、逃生口与 fail-closed",
    "接线方式与既有守卫不变",
  ]);
  // REQ-1 的 delta:两个 workbench 能力共十个 ADDED 需求(追溯性补规格)
  const req1 = validateSpecFile(
    `openspec/changes/archive/REQ-1/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-1", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req1.groups.flatMap((group) => group.requirements), [
    "子任务只能来自已批准的影响候选",
    "分派幂等且受乐观锁保护",
    "未确认的子任务对执行方不可见",
    "子任务与不可变需求版本绑定且历史可追溯",
    "同版本依赖不得成环",
    "工单创建与链接以幂等键去重",
    "离线创建与在线冲刷",
    "外部状态只读核验，revision CAS 冲突必须显式化",
    "外部状态写入只经受控通道",
    "一条需求关联多仓库工单并留审计",
  ]);
  // REQ-4 的 delta:WB-012 作业队列 + WB-013 工作流引擎共 15 条 ADDED 需求(按实读 PR #84 代码校准)
  const req4 = validateSpecFile(
    `openspec/changes/archive/REQ-4/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-4", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req4.groups.flatMap((group) => group.requirements), [
    "作业入队幂等重放",
    "领取受租约与项目互斥保护",
    "失败按预算退避重试",
    "租约回收与审计",
    "取消为请求-确认两段式",
    "审批等待挂起与恢复",
    "Worker 为独立进程",
    "作业 API 受控暴露",
    "定义按版本不可变发布",
    "运行冻结定义字节",
    "运行与步骤状态机受控迁移",
    "步骤推进依 DAG 就绪序",
    "步骤推进留序审计",
    "审批门挂起与恢复",
    "推进经作业队列驱动",
  ]);
  // REQ-12 的 delta:WB-012 CP3a 执行器三需求(场景共五个:2+2+1)
  const req12 = validateSpecFile(
    `openspec/changes/archive/REQ-12/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-12", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req12.groups.flatMap((group) => group.requirements), [
    "真实执行作业由独立 Worker 驱动真实 OpenCode 会话",
    "执行服务由 Worker 自持且密码不留痕",
    "重试重新核验外部事实",
  ]);
  // REQ-13 的 delta:GUI 验收 P1/P2 修复批,三能力共 4 条 ADDED 需求、场景十一个(3+4+2+2)
  const req13 = validateSpecFile(
    `openspec/changes/archive/REQ-13/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-13", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req13.groups.flatMap((group) => group.group), ["ADDED"]);
  assert.deepEqual(req13.groups[0].requirements, [
    "排队交接创建执行工作项",
    "执行工作项可发现且启动入口如实呈现",
    "离线建单携带完整交付策略",
    "适配器默认命令解析到仓库自带控制面",
  ]);
  // REQ-14 的 delta:WB-012 CP3b workflow delegate,一个 ADDED 需求(3 场景)+ 两条 MODIFIED 需求(3+4 场景,同一 MODIFIED 组)
  //   (工单 REQ-9 与目录号解耦,见其 decisions.md D1/D2)
  const req14 = validateSpecFile(
    `openspec/changes/archive/REQ-14/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-14", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req14.groups.flatMap((group) => group.group), ["ADDED", "MODIFIED"]);
  assert.deepEqual(req14.groups[0].requirements, ["委托步骤经 opencode.run 真实执行并回填结算"]);
  assert.deepEqual(req14.groups[1].requirements, ["步骤推进留序审计", "推进经作业队列驱动"]);
  // REQ-16 的 delta:WB-017 多项目工作区隔离,一个 ADDED 组(4 需求、场景共六个 2+2+1+1)
  //   + 一个 MODIFIED 组(opencode-executor 与 workflow-engine 各 1 需求、各展期 2 场景;
  //   校验器把相邻 MODIFIED 组并为一个组,REQ-14 先例)
  //   (工单 REQ-13 与目录号解耦,见其 decisions.md D1)
  const req16 = validateSpecFile(
    `openspec/changes/archive/REQ-16/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-16", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req16.groups.flatMap((group) => group.group), ["ADDED", "MODIFIED"]);
  assert.deepEqual(req16.groups[0].requirements, [
    "执行工作项工作区映射可审计且经 Hulane 受控能力创建",
    "工作区检查 fail-closed",
    "清理守门保留有价值的未提交变更",
    "工作区状态 API 不泄露凭据",
  ]);
  assert.deepEqual(req16.groups[1].requirements, [
    "真实执行作业由独立 Worker 驱动真实 OpenCode 会话",
    "推进经作业队列驱动",
  ]);
  // REQ-17 的 delta:WB-018 跨项目调度,一个 ADDED 组(调度能力 9 需求、场景共十八个 2+3+2+2+2+3+1+2+1)
  //   + 一个 MODIFIED 组(dag 末位需求 2 场景;主规格合并时按规则保留 delta 未提及的既有场景,见其 decisions.md D7)
  //   (工单 REQ-16 与目录号解耦:既有 REQ-16 被 WB-017 占用,落位 archive max+1=17,见其 decisions.md D6)
  const req17 = validateSpecFile(
    `openspec/changes/archive/REQ-17/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-17", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req17.groups.flatMap((group) => group.group), ["ADDED", "MODIFIED"]);
  assert.deepEqual(req17.groups[0].requirements, [
    "调度任务显式提交并持久化调度状态",
    "依赖满足在派发时强制(REQ-11 裁决 D1)",
    "执行只引用提交时快照的依赖集",
    "同项目单写者与并发配额",
    "优先级公平与防饥饿",
    "取消、暂停、继续与重试幂等",
    "调度决策与阻塞原因可审计",
    "调度状态 API 受控暴露",
    "运行态视图如实展示调度状态",
  ]);
  assert.deepEqual(req17.groups[1].requirements, ["被依赖工作项受删除保护且队列语义不变"]);
  // REQ-18 的 delta:WB-019 崩溃恢复,一个 ADDED 组(恢复能力 6 需求、场景共十五个 2+3+3+2+3+2)
  //   + 一个 MODIFIED 组(workflow-engine 状态机需求 1 个;主规格合并时按规则保留 delta 未提及的
  //   既有三场景,见其 decisions.md D7)
  //   (工单 REQ-17 与目录号解耦:既有 REQ-17 被 WB-018 占用,落位 archive max+1=18,见其 decisions.md D6)
  const req18 = validateSpecFile(
    `openspec/changes/archive/REQ-18/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-18", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req18.groups.flatMap((group) => group.group), ["ADDED", "MODIFIED"]);
  assert.deepEqual(req18.groups[0].requirements, [
    "恢复对账只读外部事实",
    "与既有租约恢复和调度器恢复的分工边界",
    "崩溃残留步骤确定性重放与危险分级",
    "操作日志与 CAS",
    "人工重试与跳过受控且幂等",
    "对账轮询自链且有界",
  ]);
  assert.deepEqual(req18.groups[1].requirements, ["运行与步骤状态机受控迁移"]);
  // REQ-19 的 delta:WB-020 多仓库代码证据聚合,一个 ADDED 组(证据能力 5 需求、场景共九个 2+2+2+1+2)
  //   (工单 REQ-19 与归档目录号恰同属巧合——实查 archive max=REQ-18,落位 max+1=REQ-19,
  //   工单号与归档号解耦的既有规则照旧,见其 decisions.md D5)
  const req19 = validateSpecFile(
    `openspec/changes/archive/REQ-19/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-19", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req19.groups.flatMap((group) => group.group), ["ADDED"]);
  assert.deepEqual(req19.groups[0].requirements, [
    "代码证据聚合只读且以 Git/GitHub 事实为准",
    "交付状态按事实区分且不一致证据如实标注",
    "PR 证据通道 fail-closed 降级",
    "证据时效与缓存失效",
    "证据 API 契约与 Run 关联",
  ]);
  // REQ-20 的 delta:WB-023 集成测试运行器,一个 ADDED 组(4 需求、场景共九个 2+5+1+1)
  //   (工单 REQ-20 与归档目录号恰同属巧合——实查 archive max=REQ-19,落位 max+1=REQ-20,
  //   工单号与归档号解耦的既有规则照旧,见其 decisions.md D5b)
  const req20 = validateSpecFile(
    `openspec/changes/archive/REQ-20/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-20", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req20.groups.flatMap((group) => group.group), ["ADDED"]);
  assert.deepEqual(req20.groups[0].requirements, [
    "集成测试运行器 SHALL 版本化持久化套件定义与运行结果",
    "集成测试运行器 SHALL 以真实 HTTP 验证 REQ-001 跨服务链路并按服务归属失败",
    "集成测试运行 SHALL 生成 JUnit 与 JSON 报告并可经 API 获取",
    "集成测试运行 API SHALL 支持启动、查询与并发防护",
  ]);
  // REQ-21 的 delta:WB-024 需求级验收,一个 ADDED 组(4 需求、场景共九个 2+4+2+1)
  //   (工单 REQ-21 与归档目录号恰同属巧合——实查 archive max=REQ-20,落位 max+1=REQ-21,
  //   工单号与归档号解耦的既有规则照旧,见其 decisions.md D5;Gate A 包首"8S"为笔误,以正文 9S 为准)
  const req21 = validateSpecFile(
    `openspec/changes/archive/REQ-21/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-21", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req21.groups.flatMap((group) => group.group), ["ADDED"]);
  assert.deepEqual(req21.groups[0].requirements, [
    "验收决策每需求版本唯一且不可改",
    "验收受服务端硬性不变量强制",
    "验收报告版本化且可审计",
    "驳回产生可追踪返工记录",
  ]);
  // REQ-22 的 delta:WB-026 CP1 只读配置发现,一个 ADDED 组(6 需求、场景共十五个 3+2+3+3+2+2)
  //   (工单 REQ-30 与归档目录号解耦:实查 archive max=REQ-21,落位 max+1=REQ-22,
  //   工单号与归档号解耦的既有规则照旧,见其 decisions.md D0;包首"13S"为笔误,以正文 15S 为准)
  const req22 = validateSpecFile(
    `openspec/changes/archive/REQ-22/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-22", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req22.groups.flatMap((group) => group.group), ["ADDED"]);
  assert.deepEqual(req22.groups[0].requirements, [
    "配置发现只读扫描多来源",
    "来源状态逐项点名且不整体失败",
    "MCP 连接状态按配置基线评估",
    "受保护策略削弱被显著标记",
    "执行权限与高危命令可见",
    "Web 设置页呈现配置管理面板",
  ]);
  // REQ-23 的 delta:WB-027 CP1 工作流设计器,工作流引擎一个 MODIFIED 需求(R1 展期 2 场景,
  //   主规格合并保留 delta 未提及的既有两场景)+ 一个 ADDED 组(6 需求;delta 场景共十四个
  //   (ADDED 12 + R1 MODIFIED 2),ADDED 逐组 2+4+1+2+1+2)
  //   (工单 REQ-31 与归档目录号解耦:实查 archive max=REQ-22,落位 max+1=REQ-23,
  //   工单号与归档号解耦的既有规则照旧,见其 decisions.md D0)
  const req23 = validateSpecFile(
    `openspec/changes/archive/REQ-23/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-23", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req23.groups.flatMap((group) => group.group), ["MODIFIED", "ADDED"]);
  assert.deepEqual(req23.groups[0].requirements, ["定义按版本不可变发布"]);
  assert.deepEqual(req23.groups[1].requirements, [
    "草稿与发布隔离且发布幂等",
    "发布期校验节点引用与环境事实",
    "当前发布版本指针与历史回滚",
    "定义可导入导出且版本化信封",
    "草稿可预览推进序",
    "新步骤类型与发布期载荷校验",
  ]);
  // REQ-24 的 delta:WB-028 收尾单 API 入口加固,新能力一个 ADDED 组(1 需求、4 场景)
  //   (工单 REQ-32 与归档目录号解耦:实查 archive max=REQ-23,落位 max+1=REQ-24,
  //   工单号与归档号解耦的既有规则照旧,见其 decisions.md D0)
  const req24 = validateSpecFile(
    `openspec/changes/archive/REQ-24/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-24", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req24.groups.flatMap((group) => group.group), ["ADDED"]);
  assert.deepEqual(req24.groups[0].requirements, ["跨站来源与主机校验"]);
  // REQ-25 的 delta:WB-026 CP2 配置草稿/diff/受控保存/备份恢复 + U5 解绑修复,
  //   config-management 一个 MODIFIED 组(3 需求)+ 一个 ADDED 组(4 需求);
  //   主规格合并时 delta 未提及的既有场景保留,「无写入控件」旧场景被包正文取代(见 REQ-25 decisions.md D5)
  //   (工单 REQ-34 与归档目录号解耦:实查 archive max=REQ-24,落位 max+1=REQ-25,见其 decisions.md D0)
  const req25 = validateSpecFile(
    `openspec/changes/archive/REQ-25/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-25", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req25.groups.flatMap((group) => group.group), ["MODIFIED", "ADDED"]);
  assert.deepEqual(req25.groups[0].requirements, [
    "来源状态逐项点名且不整体失败",
    "受保护策略削弱被显著标记",
    "Web 设置页呈现配置管理面板",
  ]);
  assert.deepEqual(req25.groups[1].requirements, [
    "配置草稿进程内管理",
    "保存前差异预览与冲突拒绝",
    "受控保存拒绝保护键改动",
    "保存前备份与受控恢复",
  ]);
  // REQ-26 的 delta:WB-026 CP3 非保护 MCP 条目受控启停/宿主层活性探测,config-management
  //   一个 MODIFIED 组(Web 设置页呈现配置管理面板,正文展期,既有三场景全保留+新增 2)
  //   + 一个 ADDED 组(受控启停 3 + 活性探测 2 合 2 需求);
  //   (工单 REQ-35 与归档目录号解耦:实查 archive max=REQ-25,落位 max+1=REQ-26,
  //   工单号与归档号解耦的既有规则照旧,见其 decisions.md D0)
  const req26 = validateSpecFile(
    `openspec/changes/archive/REQ-26/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-26", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req26.groups.flatMap((group) => group.group), ["MODIFIED", "ADDED"]);
  assert.deepEqual(req26.groups[0].requirements, ["Web 设置页呈现配置管理面板"]);
  assert.deepEqual(req26.groups[1].requirements, [
    "非保护 MCP 条目受控启停",
    "MCP 活性探测宿主层只读可见",
  ]);
  // REQ-27 的 delta:WB-027 CP2 设计器画布/指针接线/预览呈现 + TOCTOU 清偿,workflow-engine
  //   一个 MODIFIED 组(指针与回滚/草稿可预览推进序/发布期校验与环境事实,整块替换各带入
  //   新增场景)+ 一个 ADDED 组(设计器画布与文档互转,3 场景);
  //   (工单 REQ-36 与归档目录号解耦:实查 archive max=REQ-26,落位 max+1=REQ-27,
  //   工单号与归档号解耦的既有规则照旧,见其 decisions.md D0)
  const req27 = validateSpecFile(
    `openspec/changes/archive/REQ-27/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-27", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req27.groups.flatMap((group) => group.group), ["MODIFIED", "ADDED"]);
  assert.deepEqual(req27.groups[0].requirements, [
    "当前发布版本指针与历史回滚",
    "草稿可预览推进序",
    "发布期校验节点引用与环境事实",
  ]);
  assert.deepEqual(req27.groups[1].requirements, ["设计器画布与文档互转"]);
  // REQ-28 的 delta:WB-027 CP3 三类步骤执行器,两个能力同包——workflow-engine 一个 MODIFIED 组
  //   (新步骤类型 2→5 场景/发布期校验 5→6 场景,整块替换)+ crash-recovery 一个 MODIFIED 组
  //   (分工边界 3→4 场景)+ 一个 ADDED 组(只读代理执行 2 + 只读校验执行 2);
  //   (工单 REQ-37 与归档目录号解耦:实查 archive max=REQ-27,落位 max+1=REQ-28,
  //   工单号与归档号解耦的既有规则照旧,见其 decisions.md D0)
  const req28 = validateSpecFile(
    `openspec/changes/archive/REQ-28/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-28", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req28.groups.flatMap((group) => group.group), ["MODIFIED", "ADDED", "MODIFIED"]);
  assert.deepEqual(req28.groups[0].requirements, [
    "新步骤类型与发布期载荷校验",
    "发布期校验节点引用与环境事实",
  ]);
  assert.deepEqual(req28.groups[1].requirements, [
    "agent 步骤经已证明只读代理真实执行",
    "mcp 步骤只读校验执行",
  ]);
  assert.deepEqual(req28.groups[2].requirements, ["与既有租约恢复和调度器恢复的分工边界"]);
  // REQ-29 的 delta:REQ-40 draft_deleted 发布事件审计,workflow-engine 一个 ADDED 组(1 需求、3 场景)
  //   (工单 REQ-40 与归档目录号解耦:实查 archive max=REQ-28,落位 max+1=REQ-29,
  //   工单号与归档号解耦的既有规则照旧,见其 decisions.md D0;Gate A 包以裁决摘要给出增量要点,
  //   delta 正文按包内 D1–D4 裁决起草,场景数与组序与包一致,见其 delta.md 头注)
  const req29 = validateSpecFile(
    `openspec/changes/archive/REQ-29/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-29", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req29.groups.flatMap((group) => group.group), ["ADDED"]);
  assert.deepEqual(req29.groups[0].requirements, ["设计器发布链全程可审计"]);
  // REQ-30 的 delta:REQ-41 配置写入审计表(docs/06 U6 闭合),config-management 一个 ADDED 组
  //   (1 需求、5 场景;工单 REQ-41 与归档目录号解耦:实查 archive max=REQ-29,落位 max+1=REQ-30,
  //   工单号与归档号解耦的既有规则照旧,见其 decisions.md D0;Gate A 包以裁决摘要给出增量要点,
  //   delta 正文按包内验收标准 1–6 对应语义起草,场景数与组序与包一致,见其 delta.md 头注)
  const req30 = validateSpecFile(
    `openspec/changes/archive/REQ-30/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-30", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req30.groups.flatMap((group) => group.group), ["ADDED"]);
  assert.deepEqual(req30.groups[0].requirements, ["配置写入全程可审计"]);
  // REQ-32 的 delta:REQ-43 具名非只读 agent 工作流执行,三个 MODIFIED 组(workflow-engine 2 需求
  //   整块替换/展期、opencode-executor 1 需求展期、approval-center 1 需求展期)+ 一个 ADDED 组
  //   (config-management 1 需求);R16 条文被整块替换取代(业主 R1 批准,评论 7586562138)
  //   (工单 REQ-43 与归档目录号解耦:实查 archive max=REQ-31,落位 max+1=REQ-32,见其 decisions.md D0)
  const req32 = validateSpecFile(
    `openspec/changes/archive/REQ-32/${DELTA_SPEC_FILE}`,
    fs.readFileSync(path.join(archiveRoot, "REQ-32", DELTA_SPEC_FILE), "utf8"),
  );
  assert.deepEqual(req32.groups.flatMap((group) => group.group), ["MODIFIED", "MODIFIED", "MODIFIED", "ADDED"]);
  assert.deepEqual(req32.groups[0].requirements, ["agent 步骤具名执行经名册证明与授权门", "发布期校验节点引用与环境事实"]);
  assert.deepEqual(req32.groups[1].requirements, ["真实执行作业由独立 Worker 驱动真实 OpenCode 会话"]);
  assert.deepEqual(req32.groups[2].requirements, ["审批队列与证据展示"]);
  assert.deepEqual(req32.groups[3].requirements, ["工作流执行名册及其审计"]);
});
