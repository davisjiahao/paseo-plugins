# 03 · 技术方案与服务契约：`paseo-multi-repo` 一键智能体生成多仓库工作区

> 先读 [README](README.md)、[01 PRD](01-prd.md)（`Approved v1.2` / `33c7748f`，正文基线 `df3ae589`）与 [02 影响分析](02-impact-analysis.md)（`v1.2` / `InReview`）。本文锁定方案 A 分层架构、`DEC-MRA001-01..08`、`CONTRACT-MRA001-01..06`、运行时补偿边界、兼容矩阵与测试接缝；所有 SDK 签名基于 `@getpaseo/client@0.18.1`、`@getpaseo/plugin@0.18.1` 及本仓源码核实，未实跑项显式标 `未验证`；于 `v1.1` 闭环 [首轮 CR 报告](/tmp/opencode/mra001-gate234-cr.md) 中 `P1-02/03/04/05/09` 与跨文档 `P2`，并于 `v1.2` 定点闭环 [v1.1 增量 CR 报告](/tmp/opencode/mra001-gate234-cr-v1.1.md) 残余 `P1-01/06/07/08`。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / 文档 ID | `MRA-001` / `DOC-MRA001-03`（模板 `v2.0`） |
| 归属服务 / 工作区 | 单仓单插件 `paseo-multi-repo`（Client + Shared + Server）；`/Users/didi/paseo-plugins/paseo-multi-repo` |
| 版本 / 状态 / 日期 | `v1.2` / `Approved`（独立 CR 批准正文指纹 `a3858ab9`，见 `/tmp/opencode/mra001-gate234-cr-v1.2.md`） / `2026-12-01`（基线 `main @ 2872701` + 工作树 `MRW-001`/`MSG-001`；前版 `v1.0` SHA-256 `0a94cf13`、`v1.1` SHA-256 `cf16527a`） |
| 作者 / 评审 / 核验 | 作者 `fe`；责任人 `led`；`reviewer-codex-astra`（`v1.0`/`v1.1` `ChangesRequested`，[v1.2 定向复核](/tmp/opencode/mra001-gate234-cr-v1.2.md) `Approved`）；`qa` 同步修订 04 |
| 关联基线 / 裁剪 / Gate | [01 PRD](01-prd.md) `v1.2`（`33c7748f` / `df3ae589`）、[02 影响分析](02-impact-analysis.md) `v1.2`（`Approved`, `2157fb9b`）；DB DDL/MQ/多租户 RBAC 标 N/A（单主机插件）；`Gate 3` 已放行 |

## 1. 目标、边界与设计决策

| REQ/AC / IMP/RISK | 必须保持的不变量 | 响应 DEC / CONTRACT | 未决与处置 |
| --- | --- | --- | --- |
| `REQ-01, NFR5` / `IMP-01,11`, `RISK-08` | `MRW-001` 手动向导、`MSG-001` 会话分组、旧 `params`、`multiRepoContracts.length === 10` 及仅用公开 Client SDK 入口零回归 | `DEC-01,07` / `CONTRACT-01..06` | `GAP-04`（编码前锁定分支策略） |
| `REQ-02, NFR1..3` / `IMP-02`, `RISK-01..03` | `PlannerAgent` 首 turn 前 Fail-Closed 只读验证门控（无法证明隔离则切已验证只读 Profile 或拒绝规划并保留输入）；索引 `<=24KB`；全终态 `archive()` 无残留；不因 ACP 缺能力抛错 | `DEC-02` / `CONTRACT-01,04` | `GAP-01`（**阻碍 `AC-02`/`NFR3` 成立的前置实测门禁**） |
| `REQ-03,04, D-01..04` / `IMP-03,04`, `RISK-09` | 服务端水合（含 `remote_clone` 只读 `git ls-remote --symref -- <url> HEAD refs/heads/*`）为唯一事实源；`D-03` 不可被模型预选 `selected=true` 绕过；免确认仅 0 阻断（含 `remote_branch_probe_failed`/`remote_default_branch_unresolved`）且 0 外链失败且 ≥1 仓直建，否则降级停预览 0 Git 写 | `DEC-03` / `CONTRACT-02` | 无 |
| `REQ-05,08, NFR4` / `IMP-05,08`, `RISK-04,05,10` | 生产 URL 100% 拦 `file://`/`ext::`/`-`/内嵌凭据与任意 `?`/`#` query/fragment；Git 走 `execFile` + `--` + `GIT_TERMINAL_PROMPT=0`；凭据残留=0；异源不覆写 | `DEC-04` / `CONTRACT-03,06` | 无 |
| `REQ-06, NFR3` / `IMP-06`, `RISK-06` | `CreateRepoSpec.branchMode` 缺省保留旧分流、AI 显式传值；全选中仓 `clone`/`fetch` 后二次重核分支；原子排他建 ref 后才记 `ownedNewBranch`；回滚删目录/worktree/`ownedNewBranch` 保既有分支与公共仓；`repos`/`externalRefs` 上限 `.max(50)` + `AGENTS.md` v2 `1 MiB` 流式校验 | `DEC-05` / `CONTRACT-03,06` | 无 |
| `REQ-07` / `IMP-07`, `RISK-07` | 仅当 `workspaces.create` 与 `metadata` 持久化均确认成功才越过 `ProvisionCommitPoint`（窗口内异常触发本地回滚 + 宿主 `archive()` 补偿）；越过分界点绝不回滚工作区；单仓不触业务仓文件；多仓 Lead 带 `MSG-001` 主控标签且不建第二个 Lead | `DEC-06` / `CONTRACT-03,05,06` | `GAP-02`（E2E 实测单仓 `metadata` 与 `archive()` 补偿） |

### 1.1 决策记录（`DEC-MRA001-01..08`）

| DEC ID / 关联 | 选定方案 vs 备选 | 实证理由与取舍 | 兼容/运维影响与责任人 |
| --- | --- | --- | --- |
| `DEC-MRA001-01` / `REQ-01..08`, `RISK-08` | **方案 A**：后台只读 `PlannerAgent` + 确定性服务端 `Hydrator`/`Provisioner` + Subscription 实时流（弃单 Agent 直写/阻塞 RPC） | 推理与副作用硬隔离、全阶段流式观测与可回滚；SDK `server/contracts.d.ts:44` 原生支持 `defineSubscription`；新增 7 独立模块降低热点冲突 | 需进程内存 `AiJobRegistry`；用户已批方案 A（`SRC-05`）；`fe` / `led` 核验 |
| `DEC-MRA001-02` / `REQ-02`, `U1`, `RISK-01..03` | **默认不传 `outputSchema`/`toolPolicy` + 首 turn 前 Fail-Closed 只读验证门控** + `<=24KB` 索引 + 双轨 JSON 解析（最多 1 次修复）+ `finally` 归档清理 + `R-06` 回退 | `EVID-MRA001-STATIC-01,02` 实证 ACP `connection.js:8-62` 不声明 `prompt.output_schema`/`permission.tool_policy`，直传在 `provider.js:134` 抛错；`ToolPolicy` 仅含 `preapproved` 无禁写语义；省略 `modeId`、盲信未验证名称（如泛泛 `auto-review`）或仅凭服务名白名单放行混合能力 Server 会导致免审批写绕过 | ① 经 `providers.listModes` 核实经验证只读/受限审批模式（`read-only`/`plan`/显式确认需人工审批模式，明拒 `full-access`/`bypassPermissions`/`auto`/`yolo`/未知/省略模式）；② `agent.open.before` 剥离全部 `multi_repo_*`，外部 MCP 即使名称在 `ai.readonlyMcpServers` 白名单中，也**仅当**「(a) 当前 Planner 会话运行在经验证的强制权限拦截模式（每次写/变更工具必触发 `permission_requested` 并被全量 `deny`）**或** (b) 该 Server 经只读能力核验（所有暴露工具均声明只读/无免审批写能力）」时才允许保留；已列名混合能力 Server（同时含读工具与免审批写工具，或无法证明纯只读且无权限拦截）**必须按 Fail-Closed 剥离（或拒跑规划并保留输入）**，绝不能仅凭服务名放行；③ 空临时 `cwd` + `permission_requested` 全 `deny`；④ 无法隔离则切另一已验证只读 Profile/Provider，全部失败则 Fail-Closed 拒绝规划（`readonly_isolation_unavailable`）并保留输入；`GAP-01` 为 `AC-02`/`NFR3` 前置实测门禁；`fe` / `led` 核验 |
| `DEC-MRA001-03` / `REQ-03,04`, `D-01..04`, `RISK-09` | 确定性 `hydrateWorkspacePlan`（本地仓查本地 refs + `remote_clone` 只读零落盘 `git ls-remote --symref -- <url> HEAD refs/heads/*`）+ 共享纯函数 `evaluatePlanGate(plan, autoCreate)`（落 `shared/schema.ts`，含 `externalOnlyFailedResolvedByUser`） | 不信任 LLM 路径/分支幻觉；`EVID-MRA001-STATIC-05` 实证 `listBranches` 仅查本地 `repoRoot`，而 `--heads` 会过滤掉 `HEAD`，`remote_clone` 须以 `git ls-remote --symref -- <url> HEAD refs/heads/*` 一条命令同时获取 `HEAD` symref 与全部远端分支头（`baseBranch` 省略取 `HEAD` symref，无 `HEAD` symref/detached 且未指定 `baseBranch` 产 `remote_default_branch_unresolved`，探测失败产 `remote_branch_probe_failed`，均阻断免确认）；`D-03` 必须独立于模型预选 `selected: true`，防猜仓绕过 | 预览编辑后 250ms 防抖调 `ai_plan_hydrate`（本地仓目标 `<=3s`；远端 `ls-remote` 设 15s 超时）；`fe` / `led` 核验 |
| `DEC-MRA001-04` / `REQ-05,08`, `NFR4`, `RISK-04,05` | `validateGitUrl`（拒 `userinfo@`/`:pass@` 及任意 `?`/`#` query/fragment；生产 `allowLoopbackHttpForTest=false`）+ `sanitizeSecrets` 全脱敏 + `cloneRepoToBaseDir`（`.tmp` 原子 rename、同源复用、异源 `-<shortHash6>`）+ 复用 `registerProject` | `EVID-MRA001-STATIC-06` 实证 `git-exec.ts` 缺 `GIT_TERMINAL_PROMPT=0`、`registerProject` 已有 `PASEO_HOME` fail-closed；拒绝含凭据 query 与任意 `?`/`#` 防凭据经 URL 写入 `.git/config` 与设置 | 统一覆盖设置保存、水合预检、`git ls-remote` 与 `git clone` 调用前校验；clone 成功但注册失败保留有效目录供重水合为 `local_unregistered`；`fe` / `led` 核验 |
| `DEC-MRA001-05` / `REQ-06`, `U3`, `RISK-06` | `CreateRepoSpec.branchMode` 设为 `.optional()`（无 Zod 默认，保留旧兼容分流）+ `clone`/`fetch` 后二次重核分支 + 原子排他 `git branch` 成功后登记 `ownedNewBranch` 再 `worktree add` + `repos`/`externalRefs` `.max(50)` + `AGENTS.md` v2 `fs.createReadStream` 1 MiB 有界流式 SHA-256 校验 + 回滚后自动重水合 | `EVID-MRA001-STATIC-05` 实证：① `provisioner.ts:731-755` 缺省直接检出既有未占用本地分支，若设 Zod `.default("branch-off")` 会破坏旧行为；② `L747-755` 提前置位致同 SHA 外部创建 ref 存在被 `L826` 误删竞态；③ 无界数组会导致合法完整产物突破 256 KiB，须配 `.max(50)` 显式上限并将流式校验上限提至 1 MiB（数学上界 ≈730 KiB < 1 MiB） | AI `ProvisionJob` 始终显式传 `branchMode`；归档上限提至 `1024 * 1024`（1 MiB）`fs.createReadStream` 流式校验，永久兼容 v1 与旧 `createWorkspaceRpc`；`fe` / `led` 核验 |
| `DEC-MRA001-06` / `REQ-07`, `U2`, `RISK-07` | 严格三步解耦：步骤 1 `workspaces.create`（记 `createdWorkspaceId`）+ 核验/补写 `setMetadata` 均确认成功才置 `committed=true`（窗口内异常触发本地回滚 + 宿主 `archive()` 补偿）→ 步骤 2 `workspaces.ref(id).agents.create`（无 `prompt` + `MSG-001` 主控标签）→ 步骤 3 固定 `messageId` 调 `send` | `EVID-MRA001-STATIC-04,05` 实证 `workspaces.create({ agent })` 无法隔离分界点且 `provisioner.ts:1007-1023` 在 `setMetadata` 抛错时缺宿主撤销补偿；SDK 暴露 `handle.archive()`/`paseo.workspaces.archive()`（`index.d.ts:142, 166`） | 宿主补偿失败绝不报 `clean` 也不盲重试，返回 `orphanedWorkspaceId` 引导人工核查；增 `ai_resend_lead` 单点重发；单仓仅写 `workspace.metadata.requirementContext` 不碰业务仓文件；`fe` / `led` 核验 |
| `DEC-MRA001-07` / `REQ-01..08`, `U4`, `RISK-09` | `shared/rpc.ts` 末尾独立具名导出 5 新契约（保 `multiRepoContracts === 10`）；前端仅从公开子路径 `@getpaseo/plugin/client`（`dist/client/index.d.ts:13`，对齐 `MultiRepoSidebar.tsx:6-20`）导入 `useRpc`/`useSubscription` 按 `jobId` 挂载/卸载订阅组件、调 `openWorkspace({ workspaceId, serverId? })`（`contracts.d.ts:33`）及 `usePaseo().config.get()` + `providers.snapshot()` | `EVID-MRA001-STATIC-07,09` 实证 `@getpaseo/plugin` 根入口不导出两 Hook、`usePluginRpcContextValue` 属未导出内部符号，公开导出位于 `@getpaseo/plugin/client`（`dist/client/index.d.ts:13`，同 `MultiRepoSidebar.tsx:6-20`）；零新增 Profile RPC 且过 `tests/schema.test.ts:253,268` | `CreateWorkspaceScreen` 双通道读 `params.entry="ai"` + URL query，切换保草稿；`<Icon />` 守住 `client-icons.test.ts` 白名单；`fe` / `led` 核验 |
| `DEC-MRA001-08` / `AC-01..12`, `U5`, `RISK-10` | 全链路 DI 接缝 + 本机临时 `git http-backend` 上游（仅测试注入 `allowLoopbackHttpForTest`，同时复用测 `git ls-remote` 与 `git clone`）+ `--mra001` 隔离 Daemon E2E | 不放宽生产 `file://`/`http://` 禁令；复用 `--isolated` 与 U4 `~/.paseo` 零污染审计 | 测试辅助起本机临时 HTTP 服务；纯增量向后兼容可零损坏回退；`fe`/`qa` / `led` 核验 |

## 2. 架构视图

> 2.1 系统上下文与 2.2 容器视图按单插件边界合并呈现，避免同层重复。

### 2.1 容器视图（含系统上下文边界）

```mermaid
flowchart LR
    Dev["开发者 (Paseo Web/Desktop)"] --> Client["paseo-multi-repo Client (React Native / Web)"]
    subgraph PluginSys["paseo-multi-repo 插件边界"]
        Client -->|"Plugin RPC / Subscription (Zod)"| Server["paseo-multi-repo Server (Node/TS)"]
        Client -.->|"零宿主依赖 Schema 与门控"| Shared["shared/schema.ts & shared/rpc.ts"]
        Server -.->|"同源契约"| Shared
    end
    Client -->|"PluginPaseoApi (config/providers/nav)"| Daemon["Paseo Daemon 宿主 (0.18.1)"]
    Server -->|"PaseoApi (agents/workspaces/projects)"| Daemon
    Daemon -->|"只读 MCP 工具调用"| MCP["宿主已授权只读外部 MCP"]
    Server -->|"读写持久化"| Store[("pluginSettings / workspace.metadata / .multi-repo.json / AGENTS.md")]
    Server -->|"execFile git (GIT_TERMINAL_PROMPT=0) & paseo --home"| Git["目标主机仓库与 cloneBaseDir"]
```

### 2.2 组件视图：`paseo-multi-repo/server`

容器：`paseo-multi-repo/server`；必要性：隔离 Planner 只读护栏、确定性水合、安全克隆与提交分界点编排并暴露 DI 测试接缝。

```mermaid
flowchart LR
    Client["Client (AiWorkspacePanel)"] -->|"RPC / Subscription"| Entry
    subgraph ServerMod["paseo-multi-repo/server"]
        Entry["index.server.ts (5 新契约 + AiJobRegistry)"]
        Entry --> Planner["ai-planner.ts (PlanJob + Fail-Closed 只读门控 + 双轨解析)"]
        Entry --> Hyd["plan-hydrator.ts (四态水合 + 扫描 + 本地/ls-remote 分支预检)"]
        Entry --> AiProv["ai-provisioner.ts (ProvisionJob 三步分界点 + 宿主 archive 补偿)"]
        Planner --> Hyd
        Planner --> San["secret-sanitizer.ts (统一脱敏)"]
        AiProv --> San
        AiProv --> Clone["git-clone.ts (URL 校验 + ls-remote + clone + fetch)"]
        AiProv --> Prov["provisioner.ts (混合分支 + 排他建 ref + ownedNewBranch 回滚 + AGENTS v2)"]
        AiProv --> Hyd
        Hyd --> Clone
        Clone --> PB["project-browser.ts (复用 probe/register)"]
        Hyd --> PB
        Hyd --> Prov
        Clone --> GitExec["git-exec.ts (GIT_TERMINAL_PROMPT=0)"]
        Prov --> GitExec
        Bridge["agent-bridge.ts (ai-planner 剥离 multi_repo_* 及未验证写能力外部 MCP)"]
    end
    Planner --> Daemon["Paseo Daemon"]
    Bridge -.-> Daemon
    AiProv --> Daemon
    GitExec --> Git["本地/远端 Git"]
```

### 2.3 服务职责与最小修改边界

新增 **7** 个生产模块（Server 5 + Client 2），最小修改 **10** 个既有生产文件，只读复用 **3** 个既有模块。

| 模块路径 | 性质 | 职责与精确变更点 | 边界 / 复用约束 | IMP / DEC |
| --- | --- | --- | --- | --- |
| `server/secret-sanitizer.ts` | 新增 | `sanitizeSecrets(text)` / `sanitizeRecord(obj)`：脱敏 `Bearer`/`Basic`、URL 内嵌凭据、常见 Key/Token（`sk-`/`ghp_`/`glpat-`/`xoxb-`/`token=`/`api_key=`/`password=`）与私钥块 | 纯脱敏，不替代 `validateGitUrl` | `IMP-02,05,07` / `DEC-04` |
| `server/ai-planner.ts` | 新增 | `PlanJob` 编排：R-06 Profile 校验回退（0 可用 Provider 直接拒建 Job）；`<=24KB` 轻量索引构造（Projects/RepoSets/`localScanDirs`/`serviceCatalog`+`plannerInstructions`）；**首 turn 前 Fail-Closed 只读验证门控**（① 经 `providers.listModes` 校验经验证非全权审批/只读模式：`read-only`/`plan`/显式确认需人工审批受限模式，明拒 `full-access`/`bypassPermissions`/`auto`/`yolo` 及未在白名单的未知/省略模式，严禁把未验证名称如泛泛 `auto-review` 当只读依据；② 配合 `agent-bridge` 剥离全部 `multi_repo_*`，并对外部 MCP 执行严格保留谓词——即使在 `ai.readonlyMcpServers` 白名单中，也**仅当**「(a) 经验证强制 `permission_requested` 全 `deny` 模式 **或** (b) 该 Server 经只读能力核验无免审批写能力」时才保留，已列名混合能力 Server 必 Fail-Closed 剥离或拒跑规划并保留输入，绝不凭服务名放行；③ 绑定独立空临时 `cwd` 且订阅 `permission_requested` 全 `deny`；④ 选中 Profile/Provider 无法建立隔离时优先切另一已验证只读 Profile/Provider，全部失败则 Fail-Closed 拒绝规划返回 `readonly_isolation_unavailable` 并保留输入）；双轨 JSON 提取（直解 → 末个 fenced JSON → 最多 1 次修复）；超时 `Failed`/取消 `Cancelled`；`finally` 必 `archive()` 删临时目录 | 零 Git/工作区写入 | `IMP-02` / `DEC-02` |
| `server/plan-hydrator.ts` | 新增 | `hydrateWorkspacePlan`：扫描已注册 Projects 与有界 `localScanDirs`（深度 `<=2`、并发 `<=8`、上限 `<=200`），归类 4 态 `RepoSourceKind`，校验 `validateGitUrl`（拒凭据与 `?`/`#`）；本地仓用 `listBranches` 校验分支冲突与 worktree 占用；`remote_clone` 仓调用 `probeRemoteBranches`（只读零落盘 **`git ls-remote --symref -- <url> HEAD refs/heads/*`**，`GIT_TERMINAL_PROMPT=0`，同时返回 `ref: refs/heads/<default> HEAD` 与全部远端分支头）获取 `defaultBranch` 与 `availableRemoteBranches` 做完整分支预检：`baseBranch` 省略时以解析出的 `HEAD` symref 作为默认基线，若远端无 `HEAD` symref / detached 无法解析且未显式指定 `baseBranch` 产 `remote_default_branch_unresolved`（探测失败产 `remote_branch_probe_failed`），均阻断 `autoCreate` 并降级停预览页请用户选定基线分支；校验 `alias`/`SafeSlugSchema` 唯一性，调 `evaluatePlanGate` | 本地只读探测 + `remote_clone` 零落盘 `ls-remote`，零磁盘/Git 写入 | `IMP-03` / `DEC-03` |
| `server/git-clone.ts` | 新增 | `validateGitUrl(raw, { allowLoopbackHttpForTest? })`（生产硬编码 `false`，拒凭据与 `?`/`#` query/fragment）；`probeRemoteBranches(url, opts)`（只读 **`git ls-remote --symref -- <url> HEAD refs/heads/*`**，`GIT_TERMINAL_PROMPT=0` + 15s 超时，单次命令同时解析 `HEAD` symref `defaultBranch: string \| null` 与 `availableRemoteBranches: string[]`，测试复用 `allowLoopbackHttpForTest`）；`normalizeGitRemoteUrl`；`cloneRepoToBaseDir`（`execFile("git", ["clone", "--progress", "--", url, tempDir])` + `GIT_TERMINAL_PROMPT=0`，同源复用、异源 `<repoName>-<shortHash6>`，失败删 `tempDir`，成功原子 rename 后复用 `registerProject`，注册失败保留有效目录）；`fetchRepoOrigin` | 保留 `PASEO_HOME` fail-closed | `IMP-05` / `DEC-04` |
| `server/ai-provisioner.ts` | 新增 | `ProvisionJob` 三步解耦编排 + `resendLeadInitialPrompt`：`clone`/`fetch` 后、建 ref/worktree 前基于最新 refs 二次重核分支冲突；`workspaces.create` 返回即记 `createdWorkspaceId`，核验/补写 `setMetadata` 均确认成功才置 `committed = true`；分界点前（含 `create` 至 `setMetadata` 窗口）失败/取消执行本地回滚 + 宿主 `handle.archive()`/`paseo.workspaces.archive(createdWorkspaceId)` 补偿（补偿失败禁报 clean 返回 `orphanedWorkspaceId`）并自动重水合；单/多仓 `RequirementContext` 分落点；多仓 Lead 写 `MSG-001` 主控标签（零子仓标记，标题过冲突校验） | 不改外部 `createWorkspaceRpc` 缺省分流 | `IMP-06,07` / `DEC-05,06` |
| `client/wizard/ai-workspace-model.ts` | 新增 | 前端 6 态状态机 reducer、`1..20000` 输入校验、草稿保存、`externalOnlyFailedResolvedByUser` 人工解除标记维护与分界点后告警模型 | 零 React 依赖，可单测 | `IMP-04` / `DEC-01,03` |
| `client/wizard/AiWorkspacePanel.tsx` | 新增 | AI 需求输入、免确认开关、折叠 Profile 覆写、流式进度+取消、可编辑预览（人工手选/勾选/新增仓置 `externalOnlyFailedResolvedByUser=true`）、落盘进度、分界点后告警与重发按钮；仅从 `@getpaseo/plugin/client` 导入 `useRpc`/`useSubscription`（按活跃 `jobId` 条件挂载/卸载订阅子组件）与调用 `navigation?.openWorkspace({ workspaceId, serverId })` | 复用 `config.get()` + `providers.snapshot()` + `filterAvailableProfiles`；零内部 SDK 路径导入；`<Icon />` 全 PascalCase 且在 `client-icons.test.ts` 白名单内核验 | `IMP-04` / `DEC-01,07` |
| `shared/schema.ts` | 轻改 | 新增 `validateGitUrlBase`（拒 `userinfo@`/`:pass@` 与任意 `?`/`#`）、`evaluatePlanGate`（含 `externalOnlyFailedResolvedByUser`）与全部 MRA-001 DTO；扩展 `MultiRepoSettingsSchema.ai`（含 `readonlyMcpServers`）、`CreateRepoSpecSchema.branchMode`（设为 `.optional()`，**禁设 `.default()`**）、`MultiRepoMetaSchema.requirementContext` | 零 `node:`/`react`/`../server`/`../client` 导入 | `IMP-06,08,09` / `DEC-03,07` |
| `shared/rpc.ts` | 轻改 | 末尾独立具名导出 5 新契约（2 Subscription + 3 RPC） | **不改 `multiRepoContracts`**（10 项） | `IMP-09` / `DEC-07` |
| `index.server.ts` | 轻改 | 建 `AiJobRegistry` 注册 5 新契约，dispose 时中止所有活跃任务 | 既有 14 契约与 2 Hook 零改 | `IMP-09` / `DEC-01,07` |
| `server/agent-bridge.ts` | 轻改 | `createAgentOpenBeforeHandler` 开头识别 `metadata.multiRepoRole === "ai-planner"`，剥离全部 `multi_repo_*` 工具；对外部 MCP Server 实行严格保留谓词——即使名称出现在 `ai.readonlyMcpServers` 白名单中，也**仅当**「(a) 当前 Planner 会话运行在经验证的强制权限拦截模式（每次写/变更工具必触发 `permission_requested` 并被全量 `deny`）**或** (b) 该 Server 经只读能力核验（所有暴露工具均声明只读/无免审批写能力）」时才允许保留；凡同时含读工具与免审批写工具（或无法证明纯只读且无权限拦截）的外部 Server（含已列名 Server），**一律按 Fail-Closed 剥离（或触发规划拒跑并保留输入）**，绝不能仅凭服务名放行混合能力 Server | 零影响 `lead`/`service-worker` | `IMP-02` / `DEC-02` |
| `server/git-exec.ts` | 轻改 | `runGit` 默认注入 `GIT_TERMINAL_PROMPT: "0"` 与可选 `signal?: AbortSignal` | 既有行为与 15s 默认超时不变 | `IMP-05` / `DEC-04` |
| `server/provisioner.ts` | 轻改 | ① `createSingleWorktree` 支持可选 `branchMode`：`undefined` 保留 `L731-755` 既有分流（本地已有未占用分支直接检出），显式 `"branch-off"` 严拒本地/远端已有分支，显式 `"checkout-branch"` 检出本地或远端-only 分支；② 建新分支改为先原子排他 `git branch -- <branch> <baseCommitSha>`（或 `git branch --track -- <branch> origin/<branch>`）退出码 `0` 后才登记 `ownedNewBranch = { branch, expectedSha }`，再 `git worktree add -- <path> <branch>`；③ 回滚仅对 `ownedNewBranch` 集合核未占用且 `currentSha === expectedSha` 后执行 `git branch -D -- <branch>`，彻底消除 `L747-755` 提前置位与 `L826` 竞态；④ `createMultiRepoWorkspace` 在 `workspaces.create` 返回后即记 `createdWorkspaceId`，若 `setMetadata` 抛错同时执行本地回滚与宿主 `archive()` 补偿；⑤ `buildManagedAgentsMd`/`isUnmodifiedManagedAgentsMd` 升级 v2 至 `1 MiB`（`1024 * 1024`）`fs.createReadStream` 有界流式 SHA-256 校验兼 v1 | 100% 兼容既有 `createWorkspaceRpc` 缺省分流 | `IMP-06,07` / `DEC-05,06` |
| `index.client.tsx`、`MultiRepoSidebar.tsx` | 轻改 | 侧边栏与 Command Center 增「AI 建区」直达入口（`params: { entry: "ai" }`，用白名单 PascalCase 图标如 `"Bot"` 或核验登记 `"Sparkles"`） | 不改侧边栏主体与 `MSG-001` | `IMP-01` / `DEC-07` |
| `CreateWorkspaceScreen.tsx` | 轻改 | 顶部增「AI 需求生成 / 手动选择」切换；`params.entry="ai"` + URL query 双通道直达；切 Tab 保留双方草稿 | 零回归 `MRW-001` 与旧参数 | `IMP-01,04` / `DEC-01,07` |
| `RepoSetsScreen.tsx` | 轻改 | 增可选「AI 工作区规划」节（含可选 `readonlyMcpServers` 白名单）；复用 `config.get()` + `providers.snapshot()` + `filterAvailableProfiles`；保存拦截含凭据或 `?`/`#` 的 URL | 零新增 Profile RPC | `IMP-08` / `DEC-07` |
| `project-browser.ts`、`sidebar-model.ts`、`create-session-model.ts` | 只复用 | 复用 `probeGitRepo`、`registerProject`、`findConflictingWorkspaceRootTitleRepoAlias`、`filterAvailableProviders`/`Profiles` | 零行为改动，只回归 | `IMP-03,05,07,11` |

## 3. 运行时、失败与补偿

### 3.1 正常路径

```mermaid
sequenceDiagram
    autonumber
    actor Dev as 开发者
    participant UI as AiWorkspacePanel
    participant SRV as Server (Planner/Hydrator/Provisioner)
    participant HOST as Paseo Daemon / Git

    Dev->>UI: 输入需求并提交
    UI->>SRV: useSubscription multi_repo.ai_plan_watch(jobId, requirementText, autoCreate)
    SRV-->>UI: push(progress: validating/indexing, <=1s)
    SRV->>HOST: Fail-Closed 门控: providers.listModes 核验白名单只读 modeId (不满足则切已验证只读 Profile 或拒跑)
    SRV->>HOST: agents.create(background:true, cwd:emptyTmp, modeId:verifiedReadOnly, 无outputSchema/toolPolicy)
    HOST-->>SRV: agent.open.before 剥离 multi_repo_* 与未验证写能力外部 MCP; 权限全 deny; timeline 流式推送
    SRV->>SRV: 双轨 JSON 提取 + Zod 校验(失败最多 1 次修复)
    SRV->>HOST: finally: handle.archive() + 删除 emptyTmp
    SRV->>HOST: hydrateWorkspacePlan (本地扫描/listBranches + remote_clone git ls-remote + evaluatePlanGate)
    SRV-->>UI: push(plan_ready: plan, gate) 并关流
    alt PreviewReady (默认或降级)
        Dev->>UI: 可选微调(ai_plan_hydrate; 手选仓置 externalOnlyFailedResolvedByUser=true) -> 确认创建
    else Provisioning (免确认且 0 阻断且 0 外链失败且 >=1 仓)
        UI->>UI: 自动进入落盘
    end
    UI->>SRV: useSubscription multi_repo.ai_provision_watch(jobId, plan, startLead, leadProfileId)
    SRV-->>UI: push(progress: preflight/cloning/fetching/worktrees, <=1s)
    SRV->>HOST: 步骤1: clone/register -> 全仓 git fetch -> 最新 refs 二次重核分支 -> 原子排他建 ref + worktree -> workspaces.create(记 createdWorkspaceId) + 核验/补写 setMetadata
    SRV-->>UI: push(committed: workspaceId, workspaceKind) [两者均确认成功才越过 ProvisionCommitPoint]
    opt startLead == true
        SRV->>HOST: 步骤2: workspaces.ref(id).agents.create(无prompt, MSG-001主控标签, 标题防冲突)
        SRV-->>UI: push(lead_created: leadAgentId)
        SRV->>HOST: 步骤3: leadHandle.send(脱敏Prompt, { messageId: "mra-lead-" + jobId })
    end
    SRV-->>UI: push(completed: workspaceId, leadStatus, leadAgentId) 并关流
    UI->>HOST: navigation.openWorkspace({ workspaceId, serverId })
```

### 3.2 超时、失败、取消与补偿路径

```mermaid
sequenceDiagram
    autonumber
    participant UI as AiWorkspacePanel
    participant SRV as Server
    participant HOST as Paseo Daemon / Git

    alt A. PlanJob 无法建立只读隔离 / 硬超时 / 格式修复失败 / 取消
        UI->>SRV: ai_cancel_job(jobId) 或 signal abort / Fail-Closed 拒跑 / 90s 硬超时
        SRV->>HOST: 若已建 Planner 则 finally: handle.archive() + rm(emptyTmp)
        SRV-->>UI: push(failed | cancelled) [0 业务写入, 保留输入]
    else B. ProvisionJob 分界点前失败或取消 (含 create 成功至 setMetadata 窗口)
        UI->>SRV: ai_cancel_job(jobId) 或 clone/register/fetch/重核/ref/worktree/create/setMetadata 抛错
        SRV->>HOST: clone 未完删 tempDir; 已成功 clone 公共仓保留
        SRV->>HOST: rollbackWorktrees(清 worktree/rootDir/仅删 ownedNewBranch 且 SHA==expectedSha 分支)
        opt createdWorkspaceId 已存在 (setMetadata 抛错或窗口取消)
            SRV->>HOST: handle.archive() / paseo.workspaces.archive(createdWorkspaceId) 宿主补偿
        end
        SRV->>HOST: 自动 hydrateWorkspacePlan 重新水合原方案
        SRV-->>UI: push(rolled_back: reason, rollbackClean, orphanedWorkspaceId, rehydratedPlan, rehydratedGate)
        UI->>UI: 补偿失败禁报 clean 且展示 orphanedWorkspaceId 引导人工核查; 否则退回预览页
    else C. 分界点后 Lead 建/发失败或取消 (committed=true 绝不回滚)
        alt 建 Lead 失败
            SRV-->>UI: push(completed: workspaceId, leadStatus: "create_failed", leadWarning)
        else 发首条消息失败或取消
            SRV-->>UI: push(completed: workspaceId, leadStatus: "send_failed"|"send_cancelled", leadAgentId, leadMessageId)
            UI->>UI: 切入新工作区弹非阻断告警 + 重试发送
            UI->>SRV: ai_resend_lead(workspaceId, leadAgentId, messageId)
            SRV->>HOST: agents.ref(leadAgentId).send(prompt, { messageId }) [绝不建第二个 Lead]
        end
    else D. 落盘期客户端断连
        UI--xSRV: 订阅异常关闭且未收终态
        UI->>UI: 提示刷新侧边栏核实工作区，禁止自动盲重提
    end
```

### 3.3 本地事务与跨服务恢复边界

| DEC / RISK | 分界点前可回滚操作 | 不可随本地回滚撤销的副作用 | 结果未知确认与补偿 |
| --- | --- | --- | --- |
| `DEC-02` / `RISK-01,02` | 临时空目录与后台 `PlannerAgent`（Fail-Closed 拒跑时 0 资源创建） | 已归档会话宿主审计痕迹 | `signal` 触发 `finally` 归档删目录；零业务写可保留输入重跑 |
| `DEC-04` / `RISK-05` | clone 临时目录 `.tmp-<rand>` | 已 rename 公共仓与已注册 Project | 重水合识别 `registered`/`local_unregistered`；同源复用、异源 `-<shortHash6>`；失败删 `.tmp-*` |
| `DEC-05` / `RISK-06` | `rootDir`、worktree、仅 `ownedNewBranch` 集合内分支、`.multi-repo.json`、`AGENTS.md` v2 | 越过 `ProvisionCommitPoint` 后的工作区 | 逆序删 worktree → prune admin → 仅删 `ownedNewBranch` 内未占用且 `SHA===expectedSha` 分支 → 删根文件 → `rmdir`；自动重水合核实真实状态 |
| `DEC-06` / `RISK-07` | `workspaces.create` 成功至 `setMetadata` 完成窗口内已建 `createdWorkspaceId`（经宿主 `archive()` 撤销）；越过分界点后无回滚 | 宿主 `archive()` 补偿本身失败时的 `orphanedWorkspaceId`；越过分界点后的工作区与唯一 `leadAgentId` | 窗口内补偿失败严禁报 `rollbackClean: true` 且禁止自动/盲重试，返回 `orphanedWorkspaceId` 引导人工核查；分界点后 `send_*` 重发复用 `leadAgentId`+固定 `messageId`，严禁建第二个 Lead |

## 4. 接口、DTO 与事件契约

### 4.1 契约清单（`shared/rpc.ts` 独立具名导出，保 `multiRepoContracts === 10`）

| CONTRACT ID / REQ | 协议 / 注册名 | 导出符号 | 兼容与安全要点 | DEC |
| --- | --- | --- | --- | --- |
| `CONTRACT-MRA001-01` / `REQ-02,03` | `defineSubscription` / `multi_repo.ai_plan_watch` | `aiPlanWatchSubscription` | 新增 v1；输入 `1..20000` 字；全事件脱敏 | `DEC-02,07` |
| `CONTRACT-MRA001-02` / `REQ-03,04` | `defineRpc` / `multi_repo.ai_plan_hydrate` | `aiPlanHydrateRpc` | 新增 v1；本地只读探测 + `remote_clone` 零落盘 `git ls-remote` + URL/分支校验 | `DEC-03,07` |
| `CONTRACT-MRA001-03` / `REQ-05..07` | `defineSubscription` / `multi_repo.ai_provision_watch` | `aiProvisionWatchSubscription` | 新增 v1；全 Git `execFile` + 脱敏落盘 | `DEC-04..07` |
| `CONTRACT-MRA001-04` / `REQ-02,06,07` | `defineRpc` / `multi_repo.ai_cancel_job` | `aiCancelJobRpc` | 新增 v1；按 `jobId` 幂等取消活跃任务 | `DEC-02,05,07` |
| `CONTRACT-MRA001-05` / `REQ-07` | `defineRpc` / `multi_repo.ai_resend_lead` | `aiResendLeadRpc` | 新增 v1；仅对已有 `leadAgentId` 幂等重发 | `DEC-06,07` |
| `CONTRACT-MRA001-06` / `REQ-06..08` | Zod Schema 持久化扩展 | `MultiRepoSettingsSchema` / `CreateRepoSpecSchema` / `MultiRepoMetaSchema` | 全可选或带默认向后兼容；URL 拦截内嵌凭据 | `DEC-05..07` |

### 4.2 DTO、事件与 Schema 精确定义（`shared/schema.ts`）

#### 4.2.1 公共核心 Schema、`validateGitUrlBase` 与 `evaluatePlanGate`

```ts
export const RepoSourceKindSchema = z.enum(["registered", "local_unregistered", "remote_clone", "unresolved"]);
export const RepoBranchModeSchema = z.enum(["branch-off", "checkout-branch"]);
export const ExternalRefSchema = z.object({
  raw: z.string().min(1).max(1024), kind: z.enum(["issue", "doc", "url", "other"]).default("other"),
  status: z.enum(["fetched", "failed"]), title: z.string().max(240).optional(), error: z.string().max(500).optional(),
});
export const PlanBlockingCodeSchema = z.enum([
  "no_repos_selected", "external_only_fetch_failed", "invalid_slug", "unresolved_repo",
  "invalid_git_url", "credential_in_git_url", "remote_branch_probe_failed", "remote_default_branch_unresolved",
  "invalid_alias", "duplicate_alias",
  "invalid_branch_name", "base_branch_missing", "target_branch_exists_local",
  "target_branch_exists_remote", "checkout_branch_missing", "branch_occupied_by_worktree",
  "clone_base_dir_not_directory",
]);
export const PlanBlockingIssueSchema = z.object({
  code: PlanBlockingCodeSchema, message: z.string().min(1), repoKey: z.string().optional(),
});
export const WorkspacePlanRepoSchema = z.object({
  key: z.string().min(1).max(128), selected: z.boolean().default(true), serviceName: z.string().min(1).max(120),
  alias: z.string().max(64), sourceKind: RepoSourceKindSchema, projectId: z.string().min(1).nullable().default(null),
  repoRoot: z.string().min(1).nullable().default(null), gitUrl: z.string().max(2048).nullable().default(null),
  branchMode: RepoBranchModeSchema.default("branch-off"), baseBranch: z.string().max(200).nullable().default(null),
  branch: z.string().max(200), reason: z.string().max(600).default(""),
  availableLocalBranches: z.array(z.string()).default([]), availableRemoteBranches: z.array(z.string()).default([]),
  occupiedByWorktrees: z.record(z.string(), z.string()).default({}), blockingIssues: z.array(PlanBlockingIssueSchema).default([]),
});
export const WorkspacePlanSchema = z.object({
  requirementText: z.string().max(20_000), requirementSummary: z.string().max(4000), hasSubstantiveText: z.boolean(),
  externalOnlyFailedResolvedByUser: z.boolean().default(false),
  externalRefs: z.array(ExternalRefSchema).max(50).default([]), title: z.string().trim().min(1).max(120),
  slug: z.string().trim().min(1).max(64), workspaceKind: z.enum(["single", "multi"]),
  workspaceKindLockedMulti: z.boolean().default(false), repos: z.array(WorkspacePlanRepoSchema).max(50),
  globalBlockingIssues: z.array(PlanBlockingIssueSchema).default([]), warnings: z.array(z.string()).default([]),
});
export const PlanGateDecisionSchema = z.object({
  targetState: z.enum(["PreviewReady", "PreviewBlocked", "Provisioning"]), canConfirm: z.boolean(),
  downgradedFromAutoCreate: z.boolean(), hasFailedExternalRefs: z.boolean(),
  totalBlockingCount: z.number().int().nonnegative(), downgradeReason: z.string().nullable(),
});
```

- **`validateGitUrlBase(raw)`**（`git-clone.ts` 包装 `validateGitUrl(raw, { allowLoopbackHttpForTest? })`，生产硬编码 `false`）：拒空白/控制字符、`-` 开头、`file://`、`ext::`、`http://`（生产）、HTTPS `userinfo@`、SSH `:password@`；**并显式拒绝携带任意查询参数或片段（`?` / `#`）的 Git Clone URL**——当 query 键（大小写不敏感）命中凭据键（`token`/`access_token`/`private_token`/`oauth_token`/`auth`/`password`/`passwd`/`pwd`/`secret`/`api_key`/`apikey`/`key`/`sig`/`signature`/`credential`/`jwt`）时返回 `credential_in_git_url`，其他 query 或 fragment 返回 `invalid_git_url`；仅放行无内嵌凭据且无 `?`/`#` 的 `https://<host>/<path>`、`ssh://[git@]<host>/<path>`、`git@<host>:<path>`。统一覆盖设置保存、水合预检、`git ls-remote` 与 `git clone` 调用前校验。
- **`evaluatePlanGate(plan, autoCreate)`**（严格落实 `D-01..D-04`）：① 汇总全局阻断 + 已选仓阻断（0 选中仓记 `no_repos_selected`；**只要 `!plan.hasSubstantiveText && hasFailedExternalRefs && !plan.externalOnlyFailedResolvedByUser`，无论模型是否已将某仓设为 `selected: true`，一律强制追加 `external_only_fetch_failed` 阻断并落入 `PreviewBlocked`**；仅当用户在预览页主动手选/勾选/新增仓库由前端显式置 `externalOnlyFailedResolvedByUser = true`，或补充实质需求正文重跑规划使 `hasSubstantiveText = true` 后方可解除）；② `totalBlockingCount > 0`（含任一仓 `remote_branch_probe_failed` 或 `remote_default_branch_unresolved`）→ `PreviewBlocked`（`canConfirm: false`，`D-03`）；③ 0 阻断且存在失败外链（此时已满足 `hasSubstantiveText || externalOnlyFailedResolvedByUser`）→ `PreviewReady`（`canConfirm: true`, `downgradedFromAutoCreate: autoCreate`，高亮外链告警，`D-04`）；④ 0 阻断且 0 外链失败且 ≥1 选中仓 → `autoCreate ? "Provisioning" : "PreviewReady"`（`D-02`/`D-01`）。

#### 4.2.2 `CONTRACT-MRA001-01..05`：订阅与 RPC 契约

```ts
// CONTRACT-MRA001-01: multi_repo.ai_plan_watch (Subscription)
export const AiPlanWatchInputSchema = z.object({
  jobId: z.string().trim().min(1).max(64), requirementText: z.string().trim().min(1).max(20_000),
  autoCreate: z.boolean().default(false), plannerProfileIdOverride: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(10_000).max(300_000).optional(), // 默认 90_000
});
export const AiPlanEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("progress"), jobId: z.string(), stage: z.enum(["validating", "indexing", "spawning_planner", "planning", "mcp_reading", "parsing", "repairing", "hydrating"]), message: z.string(), timestamp: z.string() }),
  z.object({ type: z.literal("warning"), jobId: z.string(), code: z.enum(["profile_fallback", "readonly_profile_fallback", "mcp_server_stripped", "index_truncated", "permission_denied", "write_tool_observed"]), message: z.string() }),
  z.object({ type: z.literal("plan_ready"), jobId: z.string(), plan: WorkspacePlanSchema, gate: PlanGateDecisionSchema, usedProvider: z.string(), usedModeId: z.string().min(1) }),
  z.object({ type: z.literal("cancelled"), jobId: z.string(), message: z.string() }),
  z.object({ type: z.literal("failed"), jobId: z.string(), code: z.enum(["no_available_provider", "readonly_isolation_unavailable", "timeout", "invalid_plan_output", "planner_error", "internal_error"]), message: z.string() }),
]);

// CONTRACT-MRA001-02: multi_repo.ai_plan_hydrate (RPC)
export const AiPlanHydrateInputSchema = z.object({ plan: WorkspacePlanSchema, autoCreate: z.boolean().default(false) });
export const AiPlanHydrateOutputSchema = z.object({ plan: WorkspacePlanSchema, gate: PlanGateDecisionSchema });

// CONTRACT-MRA001-03: multi_repo.ai_provision_watch (Subscription)
export const AiProvisionWatchInputSchema = z.object({
  jobId: z.string().trim().min(1).max(64), plan: WorkspacePlanSchema,
  startLead: z.boolean().default(true), leadProfileIdOverride: z.string().min(1).optional(),
});
export const LeadDeliveryStatusSchema = z.enum(["skipped", "sent", "create_failed", "send_failed", "send_cancelled"]);
export const AiProvisionEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("progress"), jobId: z.string(), stage: z.enum(["preflight", "cloning", "registering", "fetching", "creating_worktrees", "creating_workspace", "creating_lead", "sending_lead_prompt"]), repoKey: z.string().optional(), message: z.string(), completedRepos: z.number().int().nonnegative(), totalRepos: z.number().int().nonnegative(), timestamp: z.string() }),
  z.object({ type: z.literal("warning"), jobId: z.string(), code: z.enum(["lead_profile_fallback", "metadata_fallback_applied"]), message: z.string() }),
  z.object({ type: z.literal("committed"), jobId: z.string(), workspaceId: z.string().min(1), workspaceKind: z.enum(["single", "multi"]), rootDir: z.string().min(1) }),
  z.object({ type: z.literal("lead_created"), jobId: z.string(), workspaceId: z.string().min(1), leadAgentId: z.string().min(1) }),
  z.object({ type: z.literal("completed"), jobId: z.string(), workspaceId: z.string().min(1), workspaceKind: z.enum(["single", "multi"]), rootDir: z.string().min(1), leadStatus: LeadDeliveryStatusSchema, leadAgentId: z.string().nullable(), leadMessageId: z.string().nullable(), leadWarning: z.string().nullable() }),
  z.object({ type: z.literal("rolled_back"), jobId: z.string(), reason: z.enum(["cancelled", "clone_failed", "register_failed", "fetch_failed", "post_fetch_branch_conflict", "worktree_failed", "workspace_create_failed", "metadata_persist_failed", "preflight_blocked"]), failedRepoKey: z.string().nullable(), message: z.string(), rollbackClean: z.boolean(), orphanedWorkspaceId: z.string().nullable().default(null), cleanupErrors: z.array(z.string()), preservedClonedPaths: z.array(z.string()), rehydratedPlan: WorkspacePlanSchema, rehydratedGate: PlanGateDecisionSchema }),
]);

// CONTRACT-MRA001-04 & 05: multi_repo.ai_cancel_job & multi_repo.ai_resend_lead (RPC)
export const AiCancelJobInputSchema = z.object({ jobId: z.string().trim().min(1).max(64) });
export const AiCancelJobOutputSchema = z.object({ jobId: z.string(), accepted: z.boolean(), state: z.enum(["cancelling", "post_commit_lead_only", "not_found_or_finished"]) });
export const AiResendLeadInputSchema = z.object({ workspaceId: z.string().min(1), leadAgentId: z.string().min(1), messageId: z.string().min(1).max(128) });
export const AiResendLeadOutputSchema = z.object({ sent: z.boolean(), leadAgentId: z.string(), messageId: z.string(), error: z.string().nullable() });
```

- 订阅与导航约定（仅用公开 SDK 入口）：客户端**严禁导入内部 `rpc-context` 路径或 `usePluginRpcContextValue`**，统一从 **`@getpaseo/plugin/client`** 公开子路径（`dist/client/index.d.ts:13`，对齐 `MultiRepoSidebar.tsx:6-20` 精确导入：`import { useRpc, useSubscription } from "@getpaseo/plugin/client"`）导入 `useRpc` 与 `useSubscription`，通过按活跃 `jobId` 条件挂载/卸载独立订阅子组件（`<AiPlanWatcher />` / `<AiProvisionWatcher />`）启停订阅；服务端立即推首条 `progress`（`<=1s`），推完终态后返回 `Promise<void>` 关流（`server/contracts.d.ts:44`）；点「取消」先调 `useRpc(aiCancelJobRpc)` 以便接收回滚后的 `rolled_back` 重水合载荷，断连触发 `context.signal` 同样执行 `finally` 清理；跳转工作区严格调用 `navigation?.openWorkspace({ workspaceId, serverId })`（`dist/client/contracts.d.ts:33-38`）。

#### 4.2.3 `CONTRACT-MRA001-06`：持久化与设置 Schema 扩展

```ts
export const DEFAULT_CLONE_BASE_DIR = "~/paseo-repos";
export const RequirementContextSchema = z.object({
  version: z.literal(1).default(1), createdAt: z.string().min(1),
  requirementText: z.string().max(20_000), requirementSummary: z.string().max(4000),
  externalRefs: z.array(ExternalRefSchema).max(50).default([]),
  repos: z.array(z.object({ alias: z.string().min(1).max(64), serviceName: z.string().min(1).max(120), branchMode: RepoBranchModeSchema, baseBranch: z.string().max(200).nullable(), branch: z.string().min(1).max(200), reason: z.string().max(600) })).max(50),
});
export const ServiceCatalogEntrySchema = z.object({
  alias: SafeAliasSchema, name: z.string().trim().min(1).max(120), description: z.string().trim().max(600).default(""),
  gitUrl: z.string().trim().max(2048).refine((v) => v === "" || validateGitUrlBase(v).ok, "仅支持无内嵌凭据且无查询参数/片段的 https://、ssh:// 或 git@ 地址").optional(),
  defaultBaseBranch: SafeBranchNameSchema.optional(),
  localPath: z.string().trim().max(4096).refine(hasNoNullByte, "路径不能包含 NUL 字符").optional(),
});
export const AiWorkspaceSettingsSchema = z.object({
  cloneBaseDir: z.string().trim().min(1).max(4096).default(DEFAULT_CLONE_BASE_DIR),
  localScanDirs: z.array(z.string().trim().min(1).max(4096)).max(20).default([]),
  plannerProfileId: z.string().trim().min(1).max(128).nullable().default(null),
  leadProfileId: z.string().trim().min(1).max(128).nullable().default(null),
  readonlyMcpServers: z.array(z.string().trim().min(1).max(128)).max(50).default([]), // 仅作候选服务名白名单，绝不单独放行；须同时满足强制 permission_requested 全 deny 或纯只读能力核验，否则 Fail-Closed 剥离/拒跑
  serviceCatalog: z.array(ServiceCatalogEntrySchema).max(200).default([]),
  plannerInstructions: z.string().max(4000).default(""),
});
// MultiRepoSettingsSchema += ai: AiWorkspaceSettingsSchema.default(() => AiWorkspaceSettingsSchema.parse({}))
// CreateRepoSpecSchema    += branchMode: RepoBranchModeSchema.optional() // 严禁 .default("branch-off")，undefined 保持 provisioner.ts:731-755 既有兼容分流
// MultiRepoMetaSchema     += requirementContext: RequirementContextSchema.optional()
```

**关键脱敏事件示例**：
- **免确认降级（`D-04`）**：`{"type":"plan_ready","jobId":"p1","plan":{"hasSubstantiveText":true,"externalRefs":[{"raw":"REQ-404","status":"failed","error":"MCP auth expired"}],"workspaceKind":"multi","repos":[{"key":"r1","selected":true,"alias":"order-svc","sourceKind":"registered","blockingIssues":[]}]},"gate":{"targetState":"PreviewReady","canConfirm":true,"downgradedFromAutoCreate":true,"hasFailedExternalRefs":true,"totalBlockingCount":0}}`
- **分界点前回滚**：`{"type":"rolled_back","jobId":"j1","reason":"worktree_failed","failedRepoKey":"r2","message":"分支 feat/x 已被占用","rollbackClean":true,"cleanupErrors":[],"preservedClonedPaths":["/Users/dev/paseo-repos/order-svc"],"rehydratedGate":{"targetState":"PreviewBlocked","canConfirm":false,"totalBlockingCount":1}}`
- **分界点后投递失败**：`{"type":"completed","jobId":"j2","workspaceId":"ws_1","workspaceKind":"single","rootDir":"/Users/dev/wt/ws-1201-ab12","leadStatus":"send_failed","leadAgentId":"ag_1","leadMessageId":"mra-lead-j2","leadWarning":"工作区与 Lead 已就绪，首条消息未送达"}`

### 4.3 错误、超时与预算契约

| 场景 | 触发条件 | 事件 / 阻断码 | 副作用与 UI / 重试规则 |
| --- | --- | --- | --- |
| 0 可用 Provider | `providers.listAvailable()` 空 | `failed(no_available_provider)` | 0 副作用（不建 Job/临时目录）；留输入引导配置 |
| 无法建立只读隔离 | 选中及全部备选 Profile/Provider 均无白名单只读/强制权限拦截模式，或已列名/未列名外部 MCP 含混合写能力且无法满足「(a) 强制 `permission_requested` 全 `deny` ∨ (b) 纯只读能力核验」并无法安全剥离 | `failed(readonly_isolation_unavailable)` | Fail-Closed 剥离混合能力 Server 或拒绝规划（0 副作用、不启动 Planner）；保留输入并提示配置经验证只读/强制审批 Profile 或纯只读 MCP Server |
| 规划超时 / 格式错 | 超 `timeoutMs` / 1 次修复仍不合法 | `failed(timeout \| invalid_plan_output)` | 0 业务写，`finally` 必 `archive()`；超时禁标 `cancelled` |
| 非法/含凭据 URL | 命禁协议、`-`、`userinfo@`、`:pass@` 或任意 `?`/`#`（凭据 query 报 `credential_in_git_url`，其他报 `invalid_git_url`） | `invalid_git_url` / `credential_in_git_url` | 0 Git 调用（含 `ls-remote`/`clone`）；预览/设置标红禁提交保存 |
| `remote_clone` 远端探测失败 | 水合期 `git ls-remote --symref -- <url> HEAD refs/heads/*` 离线/鉴权/超时 | `remote_branch_probe_failed` | 阻断免确认直建（绝不把未知当可直建），降级停在预览页提示重试或修正 URL |
| `remote_clone` 默认分支无法解析 | 远端无 `HEAD` symref 或 detached 无法解析，且方案未显式指定 `baseBranch` | `remote_default_branch_unresolved` | 阻断 `autoCreate` 免确认直建（0 写入），降级停在预览页请用户手动选定基线分支 |
| `clone`/`fetch`/重核失败 | 鉴权错（`GIT_TERMINAL_PROMPT=0`）、超时、`fetch` 后远端 refs 漂移冲突 | `rolled_back(clone_failed \| fetch_failed \| post_fetch_branch_conflict)` | clone 删 `.tmp-*`；fetch/重核失败触发回滚；回重水合预览可重试 |
| 建区后 `setMetadata` 失败/取消 | `workspaces.create` 返回 `createdWorkspaceId` 后至 `setMetadata` 完成前抛错或用户取消 | `rolled_back(metadata_persist_failed \| cancelled)` | 清理本地目录/worktree/`ownedNewBranch` + 调宿主 `archive()` 补偿；补偿失败强制 `rollbackClean: false` 并回传 `orphanedWorkspaceId`（禁报 clean、禁盲重试） |
| 分界点后 Lead 异常 | `committed=true` 后建/发失败或取消 | `completed(create_failed \| send_failed \| send_cancelled)` | 绝不回滚工作区；`send_*` 仅经 `ai_resend_lead` 复用 `leadAgentId`+`messageId` |
| 客户端断连 | 未达终态订阅异常关闭 | `SubscriptionState.error` | 结果未知；提示刷新侧边栏核实，禁自动盲重提 |

| 调用边 | 默认超时 | 并发 / 容量上限 | 重试与取消 |
| --- | --- | --- | --- |
| `ai_plan_watch` → `PlannerAgent` | `90_000ms`（可配 `10s..300s`） | 索引 `<=24KB`；单 UI 1 活跃 Job | JSON 错修 1 次；无法隔离直接 Fail-Closed；取消必 `archive()` + 删空 `cwd` |
| `plan-hydrator` → 本地扫描 & `ls-remote` | 单仓 `15_000ms`；本地仓整体 `<=3_000ms` | 深度 `<=2`、扫描并发 `<=8`、上限 `<=200`；分支/`ls-remote` 并发 `<=4` | 只读不重试；`ls-remote` 失败产 `remote_branch_probe_failed` |
| `git-clone` → `clone`/`fetch`/`register` | `120s` / `30s` / `15s` | 克隆串行报进度；`fetch` 并发 `<=4` | 不静默重试；取消 `SIGTERM` 并删 `.tmp-*` |
| `ai_provision_watch` → Lead 建/发 | `30s` / `20s` | 同 `jobId` 互斥去重 | 仅手动点重发走固定 `messageId` |

## 5. 数据、状态、缓存与消息设计

### 5.1 存储落点与受管 `AGENTS.md` v2

无独立 DB 或 MQ；全部落盘文本必先过 `sanitizeSecrets`：

| 存储对象 | 物理落点 | 读写边界与安全规则 |
| --- | --- | --- |
| Host 插件设置 | `pluginSettings`（`id: "settings"`, `scope: "host"`） | 增可选 `ai`（含 `readonlyMcpServers` 白名单）；旧 JSON 自动补默认；保存拦截含凭据或 `?`/`#` 的 `gitUrl` |
| 多仓需求上下文 | `workspace.metadata.multiRepo.requirementContext` + `<rootDir>/.multi-repo.json` + `<rootDir>/AGENTS.md` | 仅 `workspaceKind === "multi"`（含 1 仓手切 `multi`）写入；`workspaces.create` 返回即记 `createdWorkspaceId`，`setMetadata` 失败触发本地回滚 + 宿主 `archive()` 补偿；**绝不触碰子仓受 Git 追踪文件** |
| 单仓需求上下文 | 原生 `workspace.metadata.requirementContext` | 仅 `workspaceKind === "single"`：`workspaces.create({ metadata })`（不传 `agent`，返回即记 `createdWorkspaceId`），缺则补 `handle.setMetadata`（`index.d.ts:127`），失败/取消触发本地回滚 + 宿主 `archive()` 补偿（`index.d.ts:142, 166`）；**严禁触碰业务仓任何文件** |
| 受管 `AGENTS.md` v2 | `<rootDir>/AGENTS.md`（仅 `multi` 聚合根） | 首行写 `<!-- paseo-multi-repo-managed:v2 sha256=<64位小写hex> -->`（首行后 LF 正文 SHA-256），含 v1 四规则 + 脱敏需求上下文；配合 `WorkspacePlanSchema`/`RequirementContextSchema` 对 `repos` 与 `externalRefs` 的显式 `.max(50)` 合法上限，归档校验采用**基于 `fs.createReadStream` 的有界流式 SHA-256 哈希校验（上限 `1024 * 1024` = 1 MiB = 1,048,576 B）**（逐块流式读取计算，累计超 1 MiB 立即销毁流判定非受管并原样保留）。**数学上界证明**：最大 20,000 字正文（×4B ≤ 80 KiB）+ 4,000 字摘要（×4B ≤ 16 KiB）+ 50 仓完整元数据（单仓 `alias`/`serviceName`/`branchMode`/`baseBranch`/`branch`/`reason` + 排版 ≤ 5.2 KiB，50 仓 ≤ 260 KiB）+ 50 外链完整元数据（单条 `raw`/`title`/`error`/`kind`/`status` + 排版 ≤ 7.3 KiB，50 条 ≤ 365 KiB）+ 头部与 v1 规则模板（≤ 8 KiB）≈ **730 KiB < 1 MiB**；100% 合法完整产物均可原样流式校验并在归档时清理，任意手改文件原样保留；`isUnmodifiedManagedAgentsMd` 同步兼容 v1 精确比对与防多 MB 异常文件 OOM |
| 公共克隆目录 / 内存表 | `ai.cloneBaseDir`（默认 `~/paseo-repos`）；`AiJobRegistry` | 同源复用、异源 `-<shortHash6>`；回滚绝不删已成功公共仓；`AiJobRegistry` 存活跃取消句柄与 10 分钟重发缓存（上限 50） |

### 5.2 实现状态与持久恢复

```mermaid
stateDiagram-v2
    state "PlanJob: Running" as P_RUN
    state "PlanJob: Succeeded" as P_OK
    state "PlanJob: Cancelled" as P_CAN
    state "PlanJob: Failed" as P_FAIL
    state "ProvisionJob: PreCommit" as R_PRE
    state "ProvisionJob: RolledBack" as R_RB
    state "ProvisionJob: PostCommit" as R_POST
    state "ProvisionJob: Completed" as R_DONE

    [*] --> P_RUN: ai_plan_watch
    P_RUN --> P_OK: 解析+水合完成 (finally归档)
    P_RUN --> P_CAN: 主动取消/断连 (finally归档)
    P_RUN --> P_FAIL: 超时/格式错/0Provider/Fail-Closed拒跑 (finally归档)
    P_OK --> R_PRE: ai_provision_watch
    R_PRE --> R_RB: 分界点前失败/取消 (本地回滚+宿主archive补偿+重水合)
    R_PRE --> R_POST: 建区+metadata均确认成功 (committed=true)
    R_POST --> R_DONE: Lead成功/跳过/create_failed/send_failed/send_cancelled
```

| 迁移 / DEC | 对应 01 状态 | 原子守卫与并发 | 崩溃/断连恢复 |
| --- | --- | --- | --- |
| `P_RUN -> 终态` (`DEC-02`) | `Planning -> Preview*/Provisioning/InputReady` | `jobId` 去重；首 turn 前 Fail-Closed 门控；`finally` 幂等 `archive()` + 删空 `cwd` | 无业务写，保留输入重跑 |
| `R_PRE -> R_RB` (`DEC-05,06`) | `Provisioning -> PreviewReady/Blocked` | 原子排他 `git branch` 退出码 `0` 后才登记 `ownedNewBranch = { branch, expectedSha }`；回滚仅删 `ownedNewBranch` 内未占用且 `SHA===expectedSha` 分支；若 `createdWorkspaceId` 已产生但 `setMetadata` 失败/取消，同步调宿主 `archive()` 补偿（补偿失败记 `orphanedWorkspaceId` 与 `rollbackClean: false`，禁报 clean、禁盲重试）；保公共仓 | 重水合核对磁盘/分支实时落态；`orphanedWorkspaceId` 非空时引导人工核查 |
| `R_PRE -> R_POST -> R_DONE` (`DEC-06`) | `Provisioning -> Done` | `workspaces.create` 与 `setMetadata` 均确认成功才置 `committed=true`；分界点后取消仅停 `send`；多仓 Lead 写 `MSG-001` 主控标签零子仓标记 | `send_*` 重发复用 `leadAgentId`+`messageId`；断连查侧边栏 |

## 6. 消费者/提供方兼容矩阵

| 契约 / 存储 | 组合版本 | 预期行为 | AC | 验证与状态 | 约束 |
| --- | --- | --- | --- | --- | --- |
| `createWorkspaceRpc` | 旧调用（缺 `branchMode`）/ 新服务端 | `branchMode` 设为 `RepoBranchModeSchema.optional()`，缺字段保持 `provisioner.ts:731-755` 既有分流（本地已有未占用分支直接检出）；AI 显式传值（`branch-off` 严拒已有本地/远端分支） | `AC-01,07,12` | `schema/provisioner.test.ts`（缺字段 vs 显式 `branch-off` 对照）+ `--mrw001`（`未验证`） | **严禁在 Zod 层加 `.default("branch-off")` 覆盖旧行为** |
| `CONTRACT-MRA001-01..05` | 新 Client / 新 Server | 独立具名导出，`multiRepoContracts === 10` | `AC-01..10,12` | `schema.test.ts` + `ai-*.test.ts` + `--mra001`（`未验证`） | 不兼容阻断合入 |
| `pluginSettings` | 新读旧（缺 `ai`） / 回滚旧读新（含 `ai`） | 新读自动补默认零配置可用；旧读 Zod strip 未知键无损 | `AC-11`, `NFR5` | 新旧 JSON 双向单测（`未验证`） | `ai` 全可选；顶层禁 `.strict()` |
| `MultiRepoMeta` & `AGENTS.md` | 新读旧（v1） / 回滚旧读新（v2） | 新读兼容 v1 归档清理；旧读忽略未知 `requirementContext` 正常打开，归档保守保留 v2 不误删 | `AC-07`, `NFR5` | `provisioner.test.ts` 归档单测（`未验证`） | 永久保留 v1 识别分支 |

## 7. 发布、回滚与 Contract 阶段

```mermaid
flowchart LR
    G0["编码前门禁: 确认 GAP-04 在途分支策略"] --> P1["1. Shared (schema/rpc)"]
    P1 --> P2["2. Server (sanitizer/git-clone/provisioner/bridge/hydrator/planner/ai-provisioner)"]
    P2 --> P3["3. Client (model/AiWorkspacePanel/CreateWorkspace/RepoSets/Sidebar)"]
    P3 --> V1["4. 验证: typecheck + npm test + 隔离 E2E (mrw001+msg001+mra001) + U4"]
    V1 --> G1{"全绿?"}
    G1 -->|否| RB["git 回退提交, 零数据损坏恢复"]
    G1 -->|是| REL["重载插件生效并观察"]
```

| 阶段 | 来源与操作 | 判定与恢复限制 |
| --- | --- | --- |
| Expand（开发单测） | 关闭 `GAP-04` 后按 Shared → Server → Client 实施 | `npm run typecheck && npm test`（含 `schema.test.ts`/`client-icons.test.ts`）退出码 0；失败回退分支 |
| Verify（隔离 E2E） | 跑 `--isolated --mrw001 --msg001 --mra001` + U4 零污染；补验 `GAP-01..03` | `AC-01..12` 全绿、合成凭据残留=0；不通过不放行（`qa`） |
| Release & Rollback | 指向已验证 commit 重载生效；纯增量无不可逆迁移，随时可 `git checkout` 回退 | 观察首事件 `<=1s`/水合 `<=3s`/0 僵尸 Planner；回滚限制：旧版归档保守保留 v2 `AGENTS.md`、已克隆公共仓保留；无 Contract 退役项 |

## 8. 测试接缝与可观测性

| 模块 / DEC | DI 接缝与离线桩（零生产后门） | 覆盖范围与缺口处置 | 日志与脱敏 |
| --- | --- | --- | --- |
| `ai-planner.ts` (`DEC-02`) | `AiPlannerDeps` 注入 mock `paseo`、含**无权限事件合成写能力（含已列入 `ai.readonlyMcpServers` 白名单的混合能力 Server 对照）**探针桩（计读写次数）、`clock`/`timeoutMs` | 测 100 仓索引 `<=24KB`、首 turn 前 Fail-Closed 只读门控（无只读 mode 或已列名混合能力 Server 不满足强制权限拦截/纯只读核验时必剥离/切已验证只读 Profile/返回 `readonly_isolation_unavailable`，合成写调用=0 且合规只读可用）、fenced JSON/1 次修复/超时/取消/`archive()`、失效 Profile/0 Provider；`GAP-MRA001-01` 作为 `AC-02`/`NFR3` 前置实测门禁补测真实 Provider | `[mra-plan:<jobId>]` 全经 `sanitizeSecrets`；审记 `timeline` 异常写工具 |
| `git-clone.ts` & `plan-hydrator.ts` (`DEC-03,04`) | `GitCloneDeps` 仅测试注入 `allowLoopbackHttpForTest: true`（生产硬编码 `false`）+ 本机临时 `http.createServer` 托管 `git http-backend` | 测 `remote_clone` 只读 `git ls-remote --symref -- <url> HEAD refs/heads/*`（省略 `baseBranch` 取 `HEAD` symref、远端无 `HEAD` symref/detached 产 `remote_default_branch_unresolved` 阻断免确认、基线缺失/目标重名/探测失败产 `remote_branch_probe_failed` 阻断免确认）、真实 `git clone`、同源复用、异源 `-<shortHash6>`、半成品清理、`GIT_TERMINAL_PROMPT=0` 及生产校验 100% 拦 `file://`/`ext::`/`-`/内嵌凭据/合成 query marker（`?access_token=...`、`#frag`）零调用与 `.git/config` 零残留 | `[mra-clone]` / `[mra-hyd]` 全经 `sanitizeSecrets` |
| `ai-provisioner.ts` & `provisioner.ts` (`DEC-05,06`) | `AiProvisionerDeps` + `os.tmpdir()` 真实 Git 仓 + `createMockPaseoApi` 单点故障与并发屏障注入 | 测缺字段旧分流 vs 显式 `branch-off` 对照、`clone`/`fetch` 后远端 refs 漂移二次重核、预检后建 ref 前同 SHA 外部创建屏障（验证外部 ref 保留、自建后 worktree 失败清理）、单仓 vs 1 仓切 `multi`（不动业务仓 `AGENTS.md`）、`workspaces.create` 成功后 `setMetadata` 抛错/窗口取消宿主 `archive()` 补偿与补偿失败 `orphanedWorkspaceId`、50 仓满载 + 50 外链满载最大合法多字节 `AGENTS.md` v2（`fs.createReadStream` 1 MiB 流式校验，≈730 KiB < 1 MiB）原样清理与手改保留、分界点后 Lead 故障矩阵、合成凭据零残留 | `[mra-prov:<jobId>]` 记 `createdWorkspaceId`/`committed`/`leadAgentId`/`messageId` 全脱敏 |
| Client & E2E (`DEC-03,07,08`) | `ai-workspace-model.ts` 纯函数单测 + `tests/e2e/mra001-cases.mjs`（`--mra001`，强制 `--isolated` + U4 审计） | 测仅从 `@getpaseo/plugin/client` 导入 `useRpc`/`useSubscription` 与 `openWorkspace({ workspaceId, serverId? })` 的 `typecheck` 与真实订阅收尾、`D-01..D-04`（含仅外链失败模型预选 `selected=true` 仍阻断 → 人工操作置 `externalOnlyFailedResolvedByUser=true` 解除对照）、`0/20000/20001` 输入、草稿保持、设置校验、`params.entry="ai"` + URL query（`GAP-03`）、单仓 `metadata` 与 `archive()` 补偿（`GAP-02`）及 `mrw001`/`msg001` 回归 | 结构化 E2E 报告 + `~/.paseo` 前后 SHA-256 对比 |

## 9. Gate 3 与评审记录

- [x] `01-prd.md`（`v1.2`）与 `02-impact-analysis.md`（`v1.2`）全部 REQ/AC/IMP/RISK/U1–U5 已映射到 `DEC-MRA001-01..08` 与 `CONTRACT-MRA001-01..06`。
- [x] 架构视图、正常/超时/取消/分界点前后补偿（含 `workspaces.create` 至 `setMetadata` 宿主 `archive()` 补偿）、Zod 契约、公开 Client SDK 订阅/导航入口、错误与预算、兼容矩阵及测试接缝均基于 SDK 实证，未实跑项（`GAP-01..04`，其中 `GAP-01` 为 `AC-02`/`NFR3` 前置实测门禁）显式登记。
- [ ] 待 `led` 核验与 `reviewer-codex-astra` 独立增量复审通过后放行 Gate 3；`qa` 同步闭环 `04-test-plan.md`。

| 评审版本 / 基线 | 作者 | 评审人 / 独立性 | led 核验 | 日期 | 结论与处置 | 审批版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01 v1.2 (33c7748f)` + `02 v1.0 (ecfb4e63)` | `fe`（`worker-agy-neon`） | `reviewer-codex-astra`（独立只读 CR） | `led` 已复核 | `2026-12-01` | `ChangesRequested`：见 [首轮 CR 报告](/tmp/opencode/mra001-gate234-cr.md)，提出 `P1-01..P1-09` 与跨文档 `P2` | 未批准（`0a94cf13`） |
| `v1.1` / `01 v1.2 (33c7748f)` + `02 v1.1 (6b59587e)` | `fe`（`worker-agy-neon`） | `reviewer-codex-astra`（独立增量复审） | `led` 已复核 | `2026-12-01` | `ChangesRequested`：见 [v1.1 增量 CR 报告](/tmp/opencode/mra001-gate234-cr-v1.1.md)，`P1-02/03/04/05/09` 与跨文档 `P2` 已 Closed，残余 `P1-01/06/07/08` 待收口 | 未批准（`cf16527a`） |
| `v1.2` / `01 v1.2 (33c7748f)` + `02 v1.2` | `fe`（`worker-agy-neon`） | 待 `reviewer-codex-astra`（独立增量复审） | 待 `led` 核验 | `2026-12-01` | `InReview`：定点闭环残余 `P1-01`（收紧 `agent.open.before` 外部 MCP 保留谓词，禁凭白名单服务名放行混合能力 Server）、`P1-06`（`repos`/`externalRefs` 显式加 `.max(50)` + 受管 `AGENTS.md` v2 `fs.createReadStream` 1 MiB 有界流式 SHA-256 校验与数学上界证明 ≈730 KiB < 1 MiB）、`P1-07`（`git ls-remote --symref -- <url> HEAD refs/heads/*` + `baseBranch` 省略取 `HEAD` symref + `remote_default_branch_unresolved` 阻断）与 `P1-08`（Client 导入更正为 `@getpaseo/plugin/client`，对齐 `MultiRepoSidebar.tsx:6-20`） | 待增量复审批准 |
