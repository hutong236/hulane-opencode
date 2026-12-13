# Hulane OpenCode

Hulane 研发工作流控制层到 OpenCode V2 的独立移植（当前 **0.1.0 开发验证版**）。它把受控的「需求开单 → Gate A 人工批准 → 隔离 worktree 实现 → 测试/评审 → PR → 合并 → 关单」流程注入任意业务仓库，由 OpenCode 会话中的 10 个 `hulane_*` 命令与 8 个 agent 驱动。

本 README 按「安装 → 部署 → 第一次拉起使用」组织；版本边界与文档索引收敛在文末。

## 版本边界（0.1.0 开发验证版）

- 端到端研发流程与负向安全验收尚未完成，**不得宣称生产可用**。
- 原 ZCode Hooks 仅作兼容/参考与回归测试，不会安装为 OpenCode Hooks，不能据此宣称强制权限门禁已验证。
- 跨进程状态写锁、Gate B 合并审批核验、tag/镜像交付核验等安全能力，待真实 GitHub 沙盒负向验收后方可放行。

## 1. 安装

### 前置要求

| 项 | 要求 |
| --- | --- |
| Node.js | `>=20`（`package.json` engines 约束） |
| OpenCode | OpenCode V2 CLI（本仓库适配 `@opencode/plugin` 2.2.7，钉定版本并提交 npm v3 锁文件） |
| Git | 本地仓库操作与 worktree |
| GitHub CLI | `gh` 已安装并完成 `gh auth login` |

### 获取仓库并自检

```bash
git clone <url/of/hulane-opencode>
cd hulane-opencode
npm ci          # 依赖锁文件安装，CI 同样使用 npm ci
npm test        # node --test test/*.test.mjs，208 例基线
npm run check:syntax
```

## 2. 部署到业务仓库

安装器 `bin/install.mjs` 把 Hulane 适配层写入一个**已存在的业务仓库**，不修改本仓库自身。

### 安装器用法

```bash
# 先干跑预览，不写任何文件
node <path/to/hulane-opencode>/bin/install.mjs --project <path/to/business-repo> --dry-run

# 确认输出后正式安装
node <path/to/hulane-opencode>/bin/install.mjs --project <path/to/business-repo>
```

参数：`--project`（必需，业务仓库目录）、`--dry-run`（只预览不写）、`--force`（覆盖冲突条目）。

### 安装器产出

| 位置 | 内容 |
| --- | --- |
| `<business-repo>/.opencode/commands/` | 10 个 `hulane_*` 斜杠命令 |
| `<business-repo>/.opencode/agents/` | 8 个 agent 定义（orchestrator/planner/designer/design-critic/coder/tester/reviewer/build-checker） |
| `<business-repo>/.opencode/skills/` | `hulane-development` 技能 |
| `<business-repo>/opencode.json` | 合并写入：插件指向本仓库、`mcp.servers.hulane-control`（`node <path/to/hulane-opencode>/hulane/mcp/server.mjs`）以及权限规则（shell 默认 ask、`hulane-control_*` deny 追加在末尾） |

### 安全行为

- 已有的 `opencode.json`、命令与 agent 文件写前自动备份为 `<file>.hulane-opencode.bak.<时间戳>`。
- 业务仓库存在 JSONC 配置（`opencode.jsonc` 或非纯 JSON 的 `opencode.json`）时拒绝自动合并并报错退出，需手工合并。
- `mcp.servers.hulane-control` 已有冲突条目时拒绝写入，复核后加 `--force` 才覆盖。已有差异的 `.opencode` 命令、agent、技能文件同样整体拒绝写入（"Existing files differ; refusing overwrite"），不加 `--force` 不会覆盖。
- 安装器只生成/更新目标仓库的 `.opencode` 与 `opencode.json`，不触碰业务代码。

### 验证部署

```bash
cd <path/to/business-repo>
opencode mcp list   # 确认 hulane-control 已注册
```

## 3. 第一次拉起使用

在业务仓库启动 OpenCode 会话，按两步走。

### 第一步：自检

```
/hulane_check
```

只读预检当前工作区（Git、origin、PR-checks 工作流、gh 认证等），按 `local` / `online_required` 分组给出 READY、READY_WITH_WARNINGS 或 NOT_READY 结论及证据。本地项全部通过即支持离线开单；在线项失败只降级为带警告。该命令不调用任何写操作。

### 第二步：提交第一个需求

```
/hulane_dev <需求描述>
```

编排 agent 分析请求并建工单（REQ/BUG）。开单同轮默认自动放行（auto_intake）进入实现；仅高风险、需求歧义或用户显式暂停时停等，此时用 `/hulane_approve <ID>` 人工批准。批准后进入隔离 worktree 实现，经 Tester、Reviewer（同轮并行）通过后走 PR → 合并 → 关单。全程以 `hulane-control` MCP 工具为唯一状态权威，不虚构证据。

### 命令一览

| 命令 | 用途 |
| --- | --- |
| `/hulane_check` | 只读预检工作区就绪状态 |
| `/hulane_dev` | 提需求/缺陷建工单并驱动整条流水线 |
| `/hulane_status` | 只读对账 GitHub、Git、本地投影、PR checks 与镜像构建 |
| `/hulane_approve` | 批准工单并自动跑完流水线直至 Done |
| `/hulane_flush` | 为离线开单的工单补建 GitHub Issue 并回填状态 |
| `/hulane_merge_approve` | 显式批准高风险 PR 合并（Gate B） |
| `/hulane_tag_approve` | 合并后显式确认 tag/镜像交付（Gate C） |
| `/hulane_release` | 不建工单的轻量批量发版（对默认分支 HEAD 打 tag 并推送） |
| `/hulane_resume` | 基于已核验的 Git/GitHub 状态恢复被中断的工单 |
| `/hulane_init` | 初始化本地只读 Obsidian 投影与镜像构建工作流 |

## 本地 Workbench（可选）

`workbench/` 是独立的本地 Web 工作台（npm workspaces monorepo：apps/api、apps/web、apps/worker，packages/database、domain、opencode-adapter、hulane-adapter），与根目录插件互不影响。Workbench 提供全部数据的删除与清理通道（终态作业/运行/需求/审计等，含批量清理）。

```bash
cd workbench
npm ci

npm run dev      # 并行拉起 API(Fastify, 127.0.0.1:4000) 与 Web(Vite, http://localhost:3000, /api 代理到 4000)
```

Worker 是真实执行组件，**不随 `npm run dev` 拉起**，需单独启动：

```bash
npm run build                      # 按包构建顺序编译
npx tsx apps/worker/src/index.ts   # 独立进程启动 Worker
```

## 源码结构

| 目录 | 说明 |
| --- | --- |
| `hulane/` | 上游 Hulane 业务控制层快照（相对路径保留，渐进解耦） |
| `opencode/` | OpenCode V2 适配：agents、commands、skills、plugin |
| `bin/install.mjs` | 目标业务仓库安全安装器 |
| `test/` | 上游行为回归测试与适配测试（208 例基线） |
| `workbench/` | 本地 Web 工作台 |
| `docs/` | 设计、实施手册与验收记录 |

## 文档索引

- [总体技术设计](docs/01-Hulane-OpenCode-总体设计.md)
- [开发实施手册](docs/02-Hulane-OpenCode-开发实施手册.md)
- [当前集成验收与未完成项](docs/03-OpenCode-集成验收与缺口.md)
- [真实 GitHub 沙盒验收手册（管理员步骤与负向测试）](docs/04-真实GitHub沙盒验收手册.md)
- [测试基线与固定测试项目](docs/05-测试基线与测试项目.md)
- [安全威胁清单与生产验收边界](docs/06-安全威胁清单与生产验收边界.md)
- [会话断点续作与逐步提交记录](docs/SESSION_HANDOFF.md)

## 开发协作契约

对本仓库的开发必须遵循根目录 [AGENTS.md](AGENTS.md)：每完成一个独立步骤立即 commit + push，同步更新交接记录并核对 CI，不积攒大批未提交变更。

## 上游来源与许可

源自 [hutong236/hutong-zcode-marketplace](https://github.com/hutong236/hutong-zcode-marketplace/tree/main/hulane) 的 hulane，版本与 SHA 记录见 [UPSTREAM_SOURCE.md](UPSTREAM_SOURCE.md)。MIT License。
