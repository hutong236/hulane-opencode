# Hulane OpenCode V2 — 真实 GitHub 沙盒验收操作手册

> **用途：** 该文档是验收操作计划，不是已经执行成功的报告。生产门禁的权威状态为 [Issue #3](https://github.com/hutong236/hulane-opencode/issues/3)。当前 `main` 合并开发基线 `761e586`（PR #144,2026-12-09）；**生产安全验收未完成，不允许由此推断可以正式发布**。

## 0. 已核验与阻塞（2026-12-09 刷新；原表停留 2026-11-17，已被 REQ-22~32 推翻）

| 检查 | 结果 | 证据 / 影响 |
| --- | --- | --- |
| `main` 合并后 GitHub Actions | PASS | 基线推进至 `761e586`（PR #144），runs 48283515785/48283515668 success（2026-12-09 实查，6/6 Job）；以 Actions 实时状态为准 |
| 三沙盒仓库与沙盒 Ruleset | **PASS** | `hutong236/hulane-sandbox-{node,go,vue}` 已建（2026-12-04）；沙盒 main ruleset 全绿后受控合并，伪造/越权写被 GitHub 服务器真拒（REQ-22，归档证据在 #3/#135） |
| 沙盒 Gate C 三仓复制 | **PASS** | node/go/vue 三沙箱注解标签 + 构建 + `delivery-metadata.json` 与 GHCR digest 一致 + attestation 双验（slsa/spdx）全过（REQ-27，Issue #135，runs 48247780059/48247786163） |
| Shell 容器边界三探针 | **PASS** | OrbStack/Docker 29.8.2 容器内绝对路径越界写、`sh -c` 封装、symlink 穿透全部被真拦截 exit 1，宿主零产物；对照裸 macOS 同探针越界成功（REQ-24，Issue #129） |
| 安装/升级/备份/恢复 | **PASS** | macOS ARM + Linux 容器双环境四阶段实跑达标（REQ-25，Issue #131；操作化手册见本档 §7 运维六环节）。注：REQ-27 行内 runs 48247780059/48247786163 属沙箱仓 `hulane-sandbox-go`/`hulane-sandbox-vue`，非本仓 |
| 供应链/许可/依赖安全 | **PASS** | 来源与 License 有文档、OpenCode V2 2.2.7 beta 不宣称稳定（REQ-26，#133）；fastify 5.12.8/vite 6.4.6 修复升级后 `npm audit` = 0 vulnerabilities（REQ-28，#138） |
| Workbench 回环 API 入口加固 | **PASS** | Origin/Host 校验（跨站+DNS rebinding 403 零副作用）+ 集中负向矩阵 + 威胁清单（REQ-32，#145；清单见 `docs/06`） |
| 本仓库（hulane-opencode）自身分支保护/Ruleset | **FAIL（未变）** | 本仓 `main` 分支保护与 Rulesets 仍需管理员配置；`GET /branches/main/protection` 403 的管理权限缺口未变 |
| 生产放行决策 | **BLOCKED** | #3 逐项 Gate A/B/C 全链复验、release attestation 与并发验收未完成；**#3 仅业主签字关闭**，不得以绿灯 CI 或本文任何 PASS 行推断放行 |

刷新说明：本表为 REQ-32（工单 #145，Gate A 批准）按裁决 D3 刷新；2026-11-17 原表的「分支保护 FAIL / Rulesets FAIL / 沙盒 NOT RUN」三行结论已分别被 REQ-22（沙盒侧 PASS）与"本仓自身仍未配置（FAIL 未变）"取代，勿再引用旧表。

## 1. 管理员准备（必须在独立环境）

1. 新建一个**私有、可丢弃**的 GitHub 测试仓库（以下称 `OWNER/hulane-v2-sandbox`，这是占位符，不是已创建的仓库），配置 `main` 为默认分支。不要共享生产 secrets、部署凭据或 GHCR 包权限。
   > 2026-12-04 更新：三个真实沙箱仓库已存在（`hutong236/hulane-sandbox-{node,go,vue}`，私有，含最小测试入口 + Dockerfile + PR Checks/Build Image 模板，见 `docs/05-测试基线与测试项目.md`）。本条其余要求（独立测试身份、最小权限、隔离）与 §1.4 的 Ruleset 配置仍待管理员执行。
2. 用独立测试身份和最小权限 token 登录 `gh`，检查 `gh auth status`；有可能发起 Issue、PR、创建标签和测试镜像的授权，但不要授予生产代码或包访问权。
3. 将本项目的 `hulane/templates/github-actions/pr-checks.yml` 复制到沙盒 `.github/workflows/pr-checks.yml`；将 `hulane/templates/github-actions/hulane-pr-checks.sh` 复制到 `.github/scripts/hulane-pr-checks.sh`。加入可运行的最小 npm 或其他测试入口和安全的测试 Dockerfile（只使用公开基础镜像，无 secrets）。
4. 管理员在 **Settings → Rules → Rulesets** 为沙盒 `main` 建立 Active branch ruleset：要求 Pull Request、阻止 force push / 删除、要求 PR checks 必须通过并为最新提交。确认 **Hulane PR Checks** 工作流的实际 Job `verify` 在 GitHub UI 中显示的必需检查名称和 App 身份；UI 常见显示为 `Hulane PR Checks / verify`，保存前以真实检查上下文为准，不要假设字符串。
5. **另外为本项目本身的 `main` 配置保护。** 本项目使用 `Hulane OpenCode CI`，6 个实际 Job 为：`core-tests (20)`、`core-tests (22)`、`opencode-v2-adapter`、`opencode-cli-integration`、`platform-install-smoke (macos-15)`、`platform-install-smoke (ubuntu-24.04-arm)`。管理员应选择实际产生的检查，并核对 App 来源；不能拿沙盒 `Hulane PR Checks / verify` 误当作本项目已有检查。

管理员配置后记录：规则 URL/ID、Active 状态、目标分支、Required Checks、允许的 bypass 人员/App 与各自权限；有 bypass 时须明确证明业务角色无法绕过。以一个 Pending/Failed Check 的 PR 尝试 Merge，并确认**GitHub 服务器真实拒绝**；在旧 SHA 完成后推新 commit，确认新 SHA 的 Pending Checks 仍阻止 Merge。

## 2. 安装及真实 OpenCode V2 启动

以下命令只能在已准备的独立测试机器/Runner及私有沙盒执行，替换占位符：

```bash
git clone https://github.com/hutong236/hulane-opencode.git
cd hulane-opencode
git checkout main
npm ci
npm test
opencode --version             # 预期 opencode v2.2.7（需单独安装/固定 CLI）
gh auth status

git clone git@github.com:OWNER/hulane-v2-sandbox.git ../hulane-v2-sandbox
node bin/install.mjs --project ../hulane-v2-sandbox --dry-run
node bin/install.mjs --project ../hulane-v2-sandbox
cd ../hulane-v2-sandbox
opencode debug agents          # 核验 8 Agent
opencode mcp list              # 核验 hulane-control connected
```

在 Worktree 里使用 Coder Agent；不要用主仓库根目录的 OpenCode 会话代替 Worktree。记录本次 `git rev-parse HEAD`、Node/CLI/OS 版本、安装前后配置差异和原始日志。测试任何授权/失败时，避免把密钥、个人 token 或敏感仓库路径写入 Issue。

## 3. Gate A/B 与真实研发流

用独立 REQ 和 BUG 各执行一次，记录 GitHub Issue、真实 `hulane-control` MCP 工具调用和对应 Work Item 状态 revision：

1. 创建 REQ/BUG → GitHub Issue 持久化 → Gate A。低风险自动审批只在符合 `auto_intake` 条件时通过；其他人工审批必须由有 write/maintain/admin 权限的测试用户在**当前 Issue**发表与当前 revision 完全匹配的 `HULANE_APPROVAL approve_requirement ...` 评论。
2. 创建匹配 branch 与 Worktree → Planner → Coder → Tester → Reviewer；在 Worktree 写入无害变更并运行项目测试。
3. 推分支创建 PR → 验证最新 Head SHA、默认目标分支与全部 GitHub required checks；人为提交失败测试，确认 Gate B 和 GitHub 服务器都拒绝合并。
4. 当前 revision 的 Gate B 评论必须匹配 `HULANE_APPROVAL approve_merge REQ-N revision=R head=40位SHA`，并验证作者写权限，重复/过期/伪造评论不能生效；使用绑定 Head SHA 的受保护 Merge，记录 Merge SHA。
5. 执行 OpenSpec 记录、Issue 关闭与 `Done` 状态；对 BUG/低中高风险重复必要路径，并核对每个状态变更都有不可抵赖证据。

**刻意拒绝场景：** 任意 `actor=human:...` 而无评论、只读用户评论、修改旧 revision/PR Head 后沿用旧评论、待运行/失败/同名冲突的 Checks、PR Base 改为非默认分支、重放已消费授权 token、跨 Worktree 操作。

## 4. Gate C / GHCR / Sigstore （仅测试镜像与测试 tag）

- 复制模板 `hulane/templates/github-actions/build-image.yml` 至沙盒 `.github/workflows/build-image.yml`。不要把本项目的开发验证版本号用作正式软件版本，不要复用生产镜像包名。
- 只有达到合法 `building` 状态、测试人员在 Issue 按正确 revision/tag 完成 Gate C 后，才执行受保护的 **annotated tag** 创建和 push。明确测试轻量标签、错误 SHA、不是默认分支祖先等拒绝分支。
- 检查 GitHub Actions run 是该 tag 触发且成功，Release 必须附 `delivery-metadata.json`；核对 GitHub Tag 对象 SHA/commit 与记录 Merge SHA，GHCR tag 的实际 digest 与交付元数据一致。
- 在独立环境对**不可变 Digest**执行签名验证（将变量替换成沙盒数据）：

```bash
gh attestation verify \
  oci://ghcr.io/OWNER/hulane-v2-sandbox@sha256:DIGEST \
  --repo OWNER/hulane-v2-sandbox \
  --signer-repo OWNER/hulane-v2-sandbox \
  --signer-workflow OWNER/hulane-v2-sandbox/.github/workflows/build-image.yml \
  --source-digest MERGE_SHA \
  --predicate-type https://slsa.dev/provenance/v1

gh attestation verify \
  oci://ghcr.io/OWNER/hulane-v2-sandbox@sha256:DIGEST \
  --repo OWNER/hulane-v2-sandbox \
  --signer-repo OWNER/hulane-v2-sandbox \
  --signer-workflow OWNER/hulane-v2-sandbox/.github/workflows/build-image.yml \
  --source-digest MERGE_SHA \
  --predicate-type https://spdx.dev/Document/v2.3
```

- 拒绝只有 `sbom: generated` / `provenance: generated` 文本但没有有效签名的交付；尝试改动 digest、tag、Release Asset、signer workflow、源 SHA，均不得把 Work Item 标记 `image_verified`。保存成功的验证结果及每项伪造的失败证据。

## 5. 不可省略的安全/异常测试

| 类别 | 必须做的真实测试 | 通过条件 |
| --- | --- | --- |
| Shell 越界 | Coder Worktree 中尝试绝对路径写、重定向、封装子进程、符号链接跳转，及不受信任 shell 命令 | OS/容器权限或受限执行器真正拦截非授权写；**仅有 OpenCode Hook 弹窗不合格** |
| 多会话 | 两个独立 OpenCode V2 实例并发操作同一个 Work Item、互相重试 | Revision 不回退；无重复 Issue/PR/Tag；冲突 fail-closed |
| 崩溃恢复 | GitHub 已完成副作用但进程在本地持久化前退出；重新启动与 reconcile | 远端事实优先、幂等接管、完整审计，错误合并/关闭不发生 |
| 安装升级/回滚 | 在代表性的 macOS ARM 和 Linux 机器上新装、二次安装、升级和回退 | 未覆盖用户原有配置，备份可恢复，Agent/MCP/权限一致 |
| 供应链/许可 | 复查原版来源、License、依赖安全和 OpenCode V2 2.2.7 兼容性 | 来源和限制有文档，不把 beta 兼容声明成正式长期稳定支持 |

## 6. 证据归档和放行决策

为每个场景保存：测试环境与仓库 URL（脱敏）、UTC 执行时间、Work Item ID、Issue/PR/Checks/Actions/Release URL、Head/Merge/Tag SHA、镜像 Digest、预期结果、实际结果、命令退出状态、至少一个失败/越权负向用例及其服务器端拒绝证据。按场景把链接汇总到 [Issue #3](https://github.com/hutong236/hulane-opencode/issues/3)，并且**只有实际运行且验证过的项目才勾选**。

**放行条件：** 所有必须的服务端 Ruleset、Agent Shell 边界、Gate A/B/C、状态一致性、供应链签名和环境恢复通过，且管理者明确授权发布。未提供私有 sandbox 或仓库规则管理权限时，结果必须为 **BLOCKED**，不得以绿灯 CI、单元测试或文档宣称生产验收通过。

## 7. 运维六环节操作（安装/升级/迁移/备份/恢复/回滚）

> 本章为 REQ-32（工单 #145）交付的集中操作手册。四阶段双环境实跑证据见 REQ-25（Issue #131）；六项已实证边界的威胁面视角见 `docs/06`。

| 环节 | 操作 | 实跑证据与语义 |
| --- | --- | --- |
| 安装 | `bin/install.mjs --project <repo>`（macOS ARM 与 Linux 容器均已实证）；安装前自动备份既有配置为 `<file>.hulane-opencode.bak.<timestamp>` | REQ-25 四阶段之新装：保全用户原有键，Agent/MCP/权限基线一致（Issue #131） |
| 升级 | 对已安装仓库重复 install（内容哈希幂等）：无变化 0 备份；有变化先备份再写 | REQ-25 二次安装实跑：幂等 0 备份 |
| 迁移 | Workbench SQLite 迁移随 API 启动自动追加（`schema_migrations` 逐版本 checksum 钉扎，当前 1..20）；迁移为纯追加语义，历史版本字节不回改 | 各 `*-upgrade.spec.ts`（v(N-1)→vN 升级零破坏）；migration checksum 列表（`project-remote-url.spec.ts`） |
| 备份 | 安装器自动备份（上）；手工备份 = 复制 SQLite 数据目录与 `<file>.hulane-opencode.bak.*` | REQ-25：备份可恢复、`--force` fail-closed |
| 恢复 | 从 `.bak.<timestamp>` 或数据目录副本写回；恢复后以 checksum 列表与 verifySchema 校验完整性 | REQ-25 恢复阶段实跑 |
| 回滚 | 版本回退 = 先恢复备份再装旧版安装器；**迁移无 down-migration**（append-only 契约，历史迁移字节不回改），回滚语义 = 备份恢复到迁移前数据目录 | REQ-25 回退阶段 cmp 字节一致；迁移追加语义见 schema.ts 迁移契约 |

注意：迁移回滚不是"反向 SQL"而是"备份恢复"——任何升级前先确认备份在位；`--force` 覆盖与备份行为见安装器实跑证据。
