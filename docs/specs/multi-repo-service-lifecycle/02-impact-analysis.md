# 02 · 影响范围与风险分析：`paseo-multi-repo` 服务动态增删、代理自动编排与单仓升级多仓

> 关联 [README](README.md) 与 [01 PRD](01-prd.md)（`v1.1` / `Approved` · `b7f1084e`）。依据只读静态取证报告 `/tmp/opencode/mrs001-impact-evidence.md`、独立 QA 审阅意见 `/tmp/opencode/mrs001-qa-input.md` 及首轮独立 CR 报告 `/tmp/opencode/mrs001-docs-cr-v1.1.md`（收口 P1-01、P1-02 及 P1-03..05 影响面至 `v1.2`），收敛当前基线的 U1–U5 实证边界、文件影响面、并行改动冲突与 FMEA 风险。严格区分 `静态核查` 与 `未验证`，不将未实跑项标为已验证通过。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / 文档 ID / 版本状态 | `MRS-001` / `DOC-MRS001-02`（模板 `v2.0`） / `v1.2` · `InReview` |
| 归属与实际工作区 | 单仓单插件：`paseo-multi-repo`（`/Users/didi/paseo-plugins/paseo-multi-repo`，repo root `/Users/didi/paseo-plugins`） |
| 代码与 SDK 基线 | `main@2872701`（含工作区 42 项并行未提交改动：MSG-001/MRW-001/MRP2-001/`session-dock`）；`@getpaseo/client@0.18.1`、`@getpaseo/plugin@0.18.1` |
| 作者 / 责任人 / 评审人 | `fe`（起草、`v1.1` QA 收口与 `v1.2` CR 收口） / `led`（总影响面核验） / `qa-codex-sol` 已审阅；首轮独立 CR（`/tmp/opencode/mrs001-docs-cr-v1.1.md`）裁决 `ChangesRequested`，`v1.2` 已收口待独立增量 CR |
| 更新与核查日期 / 关联基线 | `2026-11-30` / [01 PRD](01-prd.md) `v1.1`（`Approved` · `b7f1084e`）、[03 技术方案](03-tech-spec.md) `v1.2`（`InReview`）、[04 独立测试方案](04-test-plan.md) `v1.2`（`InReview`） |

---

## 1. 分析范围与工作区映射

| 目标目录 | 变更性质 | 基线与并行状态 | 说明 |
| --- | --- | --- | --- |
| `paseo-multi-repo/`（Client + Shared + Server + Tests） | 直接修改 + 回归 | `main@2872701` + 42 项未提交并行改动 | 本需求唯一源码改动域；与 MSG-001/MRW-001/MRP2-001 热文件高度重叠（见 `RISK-MRS001-08`） |
| `server/git-watcher.ts`、`ArchiveConfirmModal.tsx`、`header-button.ts` | 只回归（已核实排除逻辑改造） | 同上 | 静态核查已证：`git-watcher` 已订阅拓扑事件；后两者已按 `meta !== null` 兼容 1-repo 容器 |
| `context-handoff/`、`session-dock/`、`beautiful-chat/`、`token-ledger/` | 已核实排除 | 同仓兄弟插件 | 严禁修改；跨工作区 Handoff 在 `paseo-multi-repo` 内自包含实现，仅兼容 `context-handoff` 标签名 |

---

## 2. 现状拓扑与变更边界

节点以文字明确标注实证级别与待验运行项（不以颜色代替证据，未实跑项不标为已验证）：

```mermaid
flowchart TB
    subgraph Client["Client (RN / Web)"]
        SB["MultiRepoSidebar + sidebar-model<br/>[静态已证 · 直接修改 IMP-08,09]"]
        CWS["CreateWorkspaceScreen + create-workspace-model<br/>[静态已证 · 直接修改 IMP-13]"]
        MOD["AttachRepoModal(改 IMP-10) · DetachRepoConfirmModal(新 IMP-11)<br/>UpgradeToMultiRepoModal(新 IMP-12)"]
        UIS["ui-store.ts [直接修改 IMP-14] · ChangesPanel [联动核查 IMP-15]"]
    end

    subgraph Shared["shared/ (零宿主依赖)"]
        SCH["schema.ts + rpc.ts [直接修改 IMP-01,02]"]
    end

    subgraph Server["Plugin Server (Per-Host Daemon)"]
        IDX["index.server + multi-repo-index [直接修改 IMP-03,04]"]
        PRV["server/provisioner.ts [直接修改 IMP-05]"]
        AGB["server/agent-bridge.ts [直接修改 IMP-06]"]
        HDB["server/handoff-bridge.ts [新建 IMP-07]"]
        GW["server/git-watcher.ts [静态已证 · 只回归]"]
    end

    subgraph Runtime["Host SDK 0.18.1 + Local Git"]
        SDK["agents.list / terminals.list / projects.list / notifications<br/>[静态已查 .d.ts/.js · 运行态能力待实测 UNK-06,07]"]
        GIT["Git Worktree + .multi-repo.json [静态已证]"]
    end

    SB --> SCH
    CWS --> SCH
    MOD --> SCH
    SB --> MOD
    SB --> UIS
    SCH --> IDX
    IDX --> PRV
    IDX --> AGB
    IDX --> GW
    PRV --> HDB
    AGB --> PRV
    PRV --> SDK
    PRV --> GIT
    HDB --> SDK
    AGB --> SDK
```

---

## 3. 未知项核查台账（U1–U5 全量实证 + 残余待验项）

| UNK ID / 证据级别 | SDK / 源码精确证据 | 核实结论 | 转化为 `03-tech-spec` 的设计约束 |
| --- | --- | --- | --- |
| `UNK-MRS001-01`（U1 · 静态核查） | `@getpaseo/protocol/dist/messages.d.ts:655-761,1453-1499`（尤其 `1460-1475`）；`agent-bridge.ts:164-254,515,541-546`; `terminals/index.d.ts:3-64`, `index.js:10-26` | ① `agents.list` **无 `workspaceId` filter**、无 `archived` 状态枚举（靠 `archivedAt`）、默认不含 `background`，且 **`filter.statuses` 是服务端过滤条件**（传 `["running", "initializing"]` 会在取数前漏掉 `status === "idle"` 但 `activeTurn != null` 的活跃会话）；Paseo 0.18.1 会把 Worker `cwd` 覆写回聚合根；Lead 自调删仓时自身为 `running`。② `terminals.list({ workspaceId })` 存在但强校验 `features.workspaceTerminals === true`，且 `TerminalSchema` 仅记启动 `cwd` 无实时进程 cwd。 | `DEC-MRS001-01`：**不传 `statuses` 服务端预筛**，分页调用 `paseo.agents.list({ filter: { includeArchived: false, includeBackground: true, includeInternal: true }, page: { limit: 100, cursor } })`（翻页失败一律 fail-closed 抛 `[ACTIVE_AGENT_CHECK_UNAVAILABLE]`），在内存按 `agent.workspaceId === workspaceId && !agent.archivedAt && (agent.status === "running" || agent.status === "initializing" || Boolean(agent.activeTurn))` 过滤并执行 7 级归属判定与未绑目标子仓的 `callerAgentId` 豁免；启动 `cwd` 等于/位于 `realpath(target.worktreePath)` 子目录内终端硬阻断，`rootDir` 终端在 UI 非阻断提示；预检以 `detachSafeToRemove` 为条件拆分 `terminalCheckVerified`/`canDetachClean`/`canDetachWithTerminalWarning`/`canForceDetach`，人工写契约增 `acknowledgeTerminalCheckWarning`（锁内复查非 `ok` 未确认拒 `[TERMINAL_CHECK_WARNING_REQUIRED]`），能力缺失/异常时代理仍 fail-closed 拒 `[TERMINAL_CHECK_UNAVAILABLE]`。 |
| `UNK-MRS001-02`（U2 · 静态核查） | `sidebar-model.ts:185-236,890-893,1275-1388`; `MultiRepoSidebar.tsx:1247,1919-1934`; `create-workspace-model.ts:622-704` | `sidebar-model` 已拆 `hasAggregateMeta` 与 `isMultiRepo`，但有 **3 处断点**：① `currentHostSingleDirs` 探测非 Git `<rootDir>` 返 `null` 且容器 `workspace.projectId` 是伪目录 ID，致 1-repo 落伪分组；② `SingleWorkspaceRow` 读 `workspace.branch` 错显 `"HEAD"`；③ `splitMultiAndSingleWorkspaces:207` 仍按 `if (meta)` 分流。另 `create-workspace-model` 改 1-repo 直接影响 MRW-001 测试。 | `DEC-MRS001-04`：1-repo 容器改用 `meta.repos[0].worktreePath` 探测 Git、`projectId` 归组、`branch` 展示；单仓 `branch-off`/`checkout-branch`（含远端 ref 拆解）统一走 `createWorkspaceRpc`，`local` 保持 `openWorkspace`。 |
| `UNK-MRS001-03`（U3 · 静态核查） | `project-browser.ts:64-75,455-488`; `provisioner.ts:1173-1190,1203-1507` | `paseo.projects.list()` 天然按当前 Daemon Host 隔离但不含 `defaultBranch`/分支；`attachRepo` 缺同 `repoRoot` 去重与 Agent 白名单/主干禁检；**现有 `evaluateRepoArchiveSafety`（`provisioner.ts:1173-1190`）在 `upstream` 可解析时短路，不会检测「已推送但领先 `baseBranch`」的提交**；`detachRepo` 仅查 `git status`，缺双维度（`unpushed` 与领先 `baseBranch`）独立核验、`min(1)` 与活跃进程拦截（现有 `provisioner.ts:1455-1499` 已具备先双写元数据再移 worktree 失败补偿的安全序，须冻结保留）。 | `CONTRACT-02,03,04,T1..T3`、`DEC-06`：并发 `<=4` 补全 `defaultBranch`；Agent 强校验已注册 `git` 白名单 + 禁主干 + 强制新特性分支；成员卸载新增/使用 `evaluateRepoDetachSafety(target)`，在复用 `evaluateRepoArchiveSafety(target)` 基础上**独立核验**相对 `target.baseBranch` 的领先提交（`git rev-list --count <baseRef>..HEAD`，绝不因 `upstream` 可解析而短路），暴露 `aheadOfBaseCount`/`aheadOfBaseUnknown`/`detachSafeToRemove`，命中任一风险拒 `[REPO_NOT_CLEAN]`；`detachRepo` 冻结复用 `provisioner.ts:1455-1499` 先原子双写再移 worktree 失败补偿序；`multi_repo_detach_service` 用 `.strict()` 入口严禁 `force` 与 `acknowledgeTerminalCheckWarning`。 |
| `UNK-MRS001-04`（U4 · 静态核查） | `context-handoff/server/handoff-engine.ts:461-622`, `extractor.ts:164-343`; `messages.d.ts:10151-10235`; `git-exec.ts:326-343` | SDK 0.18.1 完整支持 `workspaces.ref.refresh`、`agents.ref.refresh`、`timeline.refetch`、`workspaces.ref.agents.create`、`agents.ref.send`；若原生单仓是 linked worktree，须用 `git rev-parse --path-format=absolute --git-common-dir` 还原真实主仓 `repoRoot`。 | `CONTRACT-05,07`、`DEC-05`：拆出只读 `preUpgradeCheckRpc` 与提交锁内复验（`git status` / 分支占用 / `expectedHeadSha`）；新建自包含 `server/handoff-bridge.ts`，与建仓 `try/catch` 解耦，持久化 `upgradedFrom.handoff` 状态支撑来源校验与幂等重试，仅明确不支持 `thinkingOptionId` 错误才降级。 |
| `UNK-MRS001-05`（U5 · 静态核查） | `MultiRepoSidebar.tsx:576-595,1202-1579,1886-1896`; `notifications.d.ts:1-34` | `SingleWorkspaceRow` 无 `watchSummary` 订阅且 `multiRepoQuery` 依赖不变的 `workspaceIdsKey`，导致 **1→2 原地扩容后侧栏卡在单仓不刷新**；`notifications.send` 相同 `key` 60s 去重且 `data <= 1024B`。 | `CONTRACT-06`、`DEC-03`：新增零 FS Watcher 全局 `watchTopologySubscription` 在 `MultiRepoSidebar` 顶层失效查询；通知 `key` 带 `crypto.randomUUID()`/nonce 防同毫秒去重，且在主状态已提交后执行、失败仅记日志写 `notice` 不回滚；审计写 `meta.serviceAuditLog`（滚动 50 条）。 |
| `UNK-MRS001-06`（残余 · **未验证**） | 需 isolated daemon 实跑 | 本机宿主运行态 `features.workspaceTerminals` 实测值与 `notifications.send` 展示效果未实跑。 | 非阻塞设计（已按能力存在/缺失双分支兜底），纳入 Gate 4 E2E 实测关闭。 |
| `UNK-MRS001-07`（残余 · **未验证**） | 需真浏览器 E2E 实跑 | Lead 1-repo 原地扩容至 2-repo 后，浏览器侧栏经 `watch_topology` 实时切换与焦点保持未实跑。 | 非阻塞设计，纳入 Gate 4 真浏览器 E2E 实测关闭。 |

---

## 4. 受影响文件与测试基线清单（`IMP-MRS001-01..16`）

| IMP ID / REQ | 文件路径与精确行区间 | 变更类型 | 核心改动点与兼容性约束 | 关联 RISK / 03 |
| --- | --- | --- | --- | --- |
| `IMP-MRS001-01` / `REQ-01,03,05,06,08..10` | `paseo-multi-repo/shared/schema.ts:72-82,182-243` | 直接修改 | `MultiRepoMetaSchema` 增向后兼容 `serviceAuditLog`(default `[]`) 与 `upgradedFrom`（含 `handoff` 持久化状态对象）；新增 `PreDetachCheck*`（新增 `aheadOfBaseCount`/`aheadOfBaseUnknown`/`detachSafeToRemove`，以 `detachSafeToRemove` 拆分 `terminalCheckVerified`/`canDetachClean`/`canDetachWithTerminalWarning`/`canForceDetach`；`ActiveBlockingAgentSchema.status` 含 `active_turn`）、`PreUpgradeCheck*`、`UpgradeToMultiRepo*`（含可选 `expectedHeadSha`）、`RetryUpgradeHandoff*`、`TopologyChangedEvent`；`Attach` 增 `reason`；`DetachRepoInputSchema` 增 `reason`/`confirmAlias`/`acknowledgeTerminalCheckWarning`（default `false`）；禁引入 `node:`/`react` | `CONTRACT-01..07` |
| `IMP-MRS001-02` / `REQ-02,03,07..10` | `paseo-multi-repo/shared/rpc.ts:52-86,156-170` | 直接修改 | 新增 5 个独立具名导出：`preDetachCheckRpc`、`preUpgradeCheckRpc`、`upgradeToMultiRepoRpc`、`retryUpgradeHandoffRpc`、`watchTopologySubscription`；保持 `multiRepoContracts` 10 项不变 | `CONTRACT-03,05,06,07` |
| `IMP-MRS001-03` / `REQ-03..10` | `paseo-multi-repo/index.server.ts:118-182` | 直接修改 | 注册新增 5 个 RPC/Subscription（含 `preUpgradeCheckRpc`）；将 `server.notifications` 与 `readLatestSettings` 注入 `registerAgentBridge` | `RISK-08` / `DEC-03,05` |
| `IMP-MRS001-04` / `REQ-05..07` | `paseo-multi-repo/server/multi-repo-index.ts:161-184` | 直接修改 | 扩展 `emitWorkspaceTopologyChanged` 为结构化事件载荷，支撑全局拓扑推送 | `RISK-02` / `DEC-03` |
| `IMP-MRS001-05` / `REQ-01,03,05,06,08..10` | `paseo-multi-repo/server/provisioner.ts:102-126,712-757,1173-1190,1333-1507` | 直接修改 | `ProvisionerPaseoApi` 增可选 `agents`/`terminals`/`projects`；`attachRepo` 同 `repoRoot` 去重与 Agent 约束；新增 `evaluateRepoDetachSafety(target)`（在 `evaluateRepoArchiveSafety` 基础上独立核验相对 `target.baseBranch` 领先提交 `git rev-list --count <baseRef>..HEAD`，绝不因 `upstream` 可解析短路）；`inspectActiveRepoResources` 取消 `statuses` 预筛改内存过滤（含 `idle + activeTurn` 与 `[ACTIVE_AGENT_CHECK_UNAVAILABLE]` fail-closed）；新增 `preDetachCheck`、`preUpgradeCheck`、`upgradeSingleWorkspaceToMultiRepo`（锁内重验 `git status`/分支占用/`expectedHeadSha`；首次 Handoff 前先 `agents.ref(sourceAgentId).refresh()` 正向校验来源归属，非法不持久化为可重试绑定）、`retryUpgradeHandoff`（锁内必须命中已持久化 `sourceWorkspaceId` 与 `handoff.sourceAgentId`）；`detachRepo` 接全量安全门禁、`acknowledgeTerminalCheckWarning`（未确认拒 `[TERMINAL_CHECK_WARNING_REQUIRED]`）并冻结沿用 `provisioner.ts:1455-1499` 先原子双写（含审计日志）→ 再 `git worktree remove`（失败双向补偿回滚）→ 后更新索引/事件/通知的事务序 | `RISK-03,04,05,06,08` / `DEC-01,05,06`, `CONTRACT-03..05,07` |
| `IMP-MRS001-06` / `REQ-04..07` | `paseo-multi-repo/server/agent-bridge.ts:19-24,256-271,403-630,769-777` | 直接修改 | `MULTI_REPO_TOOL_NAMES` 与 `leadTools` 统一新增 3 工具给全部容器 Lead（含 1-repo）；`multi_repo_detach_service` 入口用 `.strict()` 直接拒收多余 `force` 与 `acknowledgeTerminalCheckWarning`（handler 保留 `[FORCE_FORBIDDEN_FOR_AGENT]` 双保险且终端非 `ok` 仍严格拒 `[TERMINAL_CHECK_UNAVAILABLE]`）；Worker 严格剥离；更新 `buildLeadInstruction`；已提交后用 nonce `key` 发通知（失败不回滚）；严禁 `reload()` | `RISK-03,07,08` / `CONTRACT-T1..T3` |
| `IMP-MRS001-07` / `REQ-10` | `paseo-multi-repo/server/handoff-bridge.ts` | 新建 | 自包含跨工作区 Handoff：首次执行 `timeline.refetch` 前必先 `agents.ref(sourceAgentId).refresh()` 校验 `workspaceId === sourceWorkspaceId && !archivedAt && !background && !internal`（不合法归容错边界、零 `timeline.refetch`/零 `create`/`send`、不持久化非法源 ID）；脱敏 `<=4KB` + 持久化 `upgradedFrom.handoff` 复用 `targetAgentId`/`messageId` + 仅明确不支持 `thinkingOptionId` 错误才降级 + 两步 `send(messageId)` + 兼容标签；失败不回滚新多仓 | `RISK-06` / `DEC-05` |
| `IMP-MRS001-08` / `REQ-07` | `paseo-multi-repo/client/sidebar/sidebar-model.ts:185-236,1275-1388` | 直接修改 | 1-repo 容器用 `meta.repos[0].worktreePath` 与 `projectId` 归入单仓项目分组；修正 `splitMultiAndSingleWorkspaces` 对 1-repo 分类 | `RISK-01,08` / `DEC-04` |
| `IMP-MRS001-09` / `REQ-02,03,07,08` | `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx:528-980,1202-1579,1886-2050,2850-2970` | 直接修改 | 顶层挂 `watchTopologySubscription`；修 1-repo `currentHostSingleDirs` 与 `SingleWorkspaceRow` 分支；子仓行增「移除服务」；原生单仓增「升级为多仓」；挂载 2 新弹窗与 `ui-store` 清理 | `RISK-01,02,08` / `DEC-03,04` |
| `IMP-MRS001-10` / `REQ-01` | `paseo-multi-repo/client/wizard/AttachRepoModal.tsx:56-102,167-232,330-378` | 直接修改 | 禁用已挂同源 `repoRoot`（归一化）候选行并阻断重复提交 | `RISK-08` / `CONTRACT-02` |
| `IMP-MRS001-11` / `REQ-02,03` | `paseo-multi-repo/client/wizard/DetachRepoConfirmModal.tsx` | 新建 | 打开调 `preDetachCheckRpc`，按 `aheadOfBaseCount`/`aheadOfBaseUnknown`/`detachSafeToRemove`、`terminalCheckVerified`/`canDetachClean`/`canDetachWithTerminalWarning`/`canForceDetach` 渲染全量安全指标、末仓/占用硬阻断、根终端非阻断提示；遇到 `terminalCheckStatus !== "ok"` 或提交返回 `[TERMINAL_CHECK_WARNING_REQUIRED]` 时展示实际告警并要求用户显式勾选/确认后携 `acknowledgeTerminalCheckWarning: true` 提交；输入 `alias` 解锁强删逃生舱；严格 PascalCase Lucide 图标 | `RISK-04` / `DEC-06,07` |
| `IMP-MRS001-12` / `REQ-08..10` | `paseo-multi-repo/client/wizard/UpgradeToMultiRepoModal.tsx` | 新建 | 打开及 `slug` 变更时调 `preUpgradeCheckRpc` 获取权威 `isDirty`/`repoRoot`/`headSha`/`suggestedSourceBranch`/`candidateAgents`/`defaultSourceAgentId`；选追加服务、编辑分支、拦截脏仓、勾选 Handoff；提交透传 `expectedHeadSha`（`[SOURCE_HEAD_CHANGED]` 引导刷新再确认）；部分失败展示「重试移交」与「直接进入新多仓」 | `RISK-05,06` / `DEC-05,07`, `CONTRACT-05,07` |
| `IMP-MRS001-13` / `REQ-07` | `paseo-multi-repo/client/wizard/create-workspace-model.ts:325-393,622-704` & `CreateWorkspaceScreen.tsx` | 直接修改 | 单仓 `branch-off`/`checkout-branch`（远端 ref 拆解）改走 `createWorkspaceRpc` 建 1-repo 容器（自动 `alias`）；`local` 保持 `openWorkspace` | `RISK-01,08` / `DEC-04` |
| `IMP-MRS001-14` / `REQ-02` | `paseo-multi-repo/client/store/ui-store.ts:26-34,280-392` | 直接修改 | 新增 `cleanupDetachedRepoUiState(workspaceKey, removedRepoId)` 清理 `collapsedMultiRepos` 与 `focusedRepoByWorkspace` | `RISK-08` / `DEC-07` |
| `IMP-MRS001-15` / `REQ-02,07` | `client/changes/MultiRepoChangesPanel.tsx:595-680` | 联动核查 | 核查并确保移除当前聚焦子仓时自动切换焦点并清理失效选区 | `DEC-07` |
| `IMP-MRS001-16` / `REQ-01..10` | 7 个必改单测 + 新建 `handoff-bridge.test.ts` + 3 个 E2E | 测试基线 | **必改**：`provisioner.test.ts:324-350`、`agent-bridge.test.ts`、`create-workspace-flow.test.ts:120-250,700-790,908-970`（与 MRW-001 强耦合）、`sidebar-model.test.ts`、`ui-store.test.ts`、`schema.test.ts`、`git-engine-watcher.test.ts:481`、`e2e/mrw001-cases.mjs`；**回归**：其余 9 个单测（含 `client-icons.test.ts`）与 `e2e/msg001-cases.mjs` | Gate 4 [04-test-plan.md](04-test-plan.md) `v1.2` |

---

## 5. 契约、数据与基础设施影响摘要

- **持久化与存量兼容**：`workspace.metadata.multiRepo` 与 `.multi-repo.json` 保持 `version: 1`，新增 `serviceAuditLog`（default `[]`，上限 50）与可选 `upgradedFrom`（含嵌套可选 `handoff` 持久化状态对象），零迁移脚本，旧版元数据无损读取；**已知回滚限制**：旧版代码只读新 `MultiRepoMeta` 安全剥离未知键，但若回滚后旧版再次写回 `MultiRepoMeta`，新字段 `serviceAuditLog` 与 `upgradedFrom` 将被剥离丢失。
- **RPC / 权限 / 审计**：`multiRepoContracts` 保持 10 项不变；新增 5 项能力（含 `preUpgradeCheckRpc`）均独立具名导出；Agent 仅限容器 Lead 且绑定当前 Host 已注册 `git` 白名单，`multi_repo_detach_service` 采用 `.strict()` Schema 直接拒收多余 `force`；Handoff 摘要强脱敏且 `<= 4KB`。
- **DB / MQ / 外部配置**：N/A（本插件无关系型数据库、MQ 或外部密钥配置）。

---

## 6. FMEA 风险表（`RISK-MRS001-01..08`）

采用定性优先级（`P0` 阻断发布/数据安全或核心主链路；`P1` 重要体验边界或工程冲突），不编造无统计分母的 RPN 数值。

| RISK ID / 来源 | 失效模式与实证根因 | 影响链 | 优先级 | 03 设计处置与验证接缝 | 残余风险 / 责任人 |
| --- | --- | --- | :---: | --- | --- |
| `RISK-MRS001-01` / `FMEA-MRS-01`, `REQ-07` | 1-repo 容器落入无 Git 伪分组或分支错显 `"HEAD"`（`MultiRepoSidebar:1930`, `SingleWorkspaceRow:1247`） | 新建单仓侧栏体验退化，破坏项目分组 | **P0** | `DEC-04`：1-repo 用 `meta.repos[0].worktreePath`/`projectId`/`branch`；`sidebar-model.test.ts` + E2E | 低 / `fe`, `qa` |
| `RISK-MRS001-02` / `FMEA-MRS-02`, `REQ-05,07` | Lead 1→2 原地扩容后侧栏卡在单仓不刷新（`SingleWorkspaceRow` 无拓扑订阅，`workspaceIdsKey` 不变） | 扩容后 UI 不可见新服务 | **P0** | `CONTRACT-06`, `DEC-03`：顶层挂全局零 Watcher `watchTopologySubscription`；E2E 实测 | 低 / `fe`, `qa` |
| `RISK-MRS001-03` / `FMEA-MRS-03`, `REQ-03,06` | 删仓被 Lead 自身 `running` 误阻断，或因 `statuses` 服务端预筛漏拦 `idle + activeTurn` / 被 Paseo 0.18.1 覆写 `cwd` 的活跃 Worker | 合法删仓死锁，或误删活跃 Worker 目录 | **P0** | `DEC-01`：不传 `statuses` 预筛（`includeArchived:false, includeBackground:true, includeInternal:true`），内存过滤 `running`/`initializing`/`Boolean(activeTurn)` + 7 级标记/cwd 匹配 + 豁免未绑目标子仓的 `callerAgentId`；单测覆盖 | 低 / `fe`, `qa` |
| `RISK-MRS001-04` / `FMEA-MRS-04`, `REQ-03,06` | 聚合根终端手动 `cd` 入子仓（`TerminalSchema` 仅记启动 `cwd`）、预检正常但提交锁内终端查询才异常、或 `evaluateRepoArchiveSafety` 在 `upstream` 可解析时短路放行已推送但领先 `baseBranch` 的提交 | 删目录后根终端失效、未经用户确认告警即删除、或误删未合入基准分支代码 | **P1** | `DEC-01,06`：子仓 `cwd` 硬阻断；人工删除增 `acknowledgeTerminalCheckWarning`（锁内非 `ok` 未确认拒 `[TERMINAL_CHECK_WARNING_REQUIRED]`）；代理严禁绕过且 fail-closed；新增 `evaluateRepoDetachSafety` 独立核验 `aheadOfBaseCount`/`aheadOfBaseUnknown` 并冻结先双写后删 worktree 失败补偿序 | 已接受 SDK 边界 / `led` |
| `RISK-MRS001-05` / `FMEA-MRS-05`, `REQ-08,09` | 原生单仓本身为 linked worktree，误将 `workspaceDirectory` 当 `repoRoot` 建嵌套 worktree，或预检后源仓变脏/`HEAD` 漂移 | 升级建仓损坏、git 报错或基于过时快照建仓 | **P0** | `CONTRACT-05,07`, `DEC-05`：只读 `preUpgradeCheckRpc` 用 `--git-common-dir` 还原真实主仓 `repoRoot`，提交锁内重验 `git status`/分支占用/`expectedHeadSha`；`provisioner.test.ts` linked-worktree 与漂移夹具 | 低 / `fe`, `qa` |
| `RISK-MRS001-06` / `FMEA-MRS-06`, `REQ-10` | Handoff 失败误回滚新多仓，首次选错跨工作区会话未校验，或重试缺失源绑定/响应丢失/一般传输错降级导致跨源投递或重复建 Lead | 误删新建多仓、跨工作区泄露上下文或重复建 Lead | **P1** | `CONTRACT-01,05`, `DEC-05`：建仓与 Handoff `try/catch` 解耦 + 首次 `timeline.refetch` 前必先 `refresh` 校验归属/资格（非法归容错边界且不持久化为可重试绑定）+ 重试严格命中已持久化 `sourceWorkspaceId` 与 `handoff.sourceAgentId`（`[UPGRADE_SOURCE_MISMATCH]`）+ 复用 `targetAgentId`/`messageId` + 仅明确不支持 `thinkingOptionId` 错误才降级 | 低 / `fe`, `qa` |
| `RISK-MRS001-07` / `FMEA-MRS-07`, `REQ-04..07` | 不调 `reload()` 致 Lead 静态 prompt 拓扑过时，或 1-repo 扩容后同回合缺卸载工具 | Lead 误判服务列表或无法同回合缩容 | **P1** | `DEC-02`：3 工具统一注入全部容器 Lead（运行时拦末仓）；增删返回最新完整拓扑并提示以 `multi_repo_list` 为准 | 低 / `fe`, `qa` |
| `RISK-MRS001-08` / `FMEA-MRS-08`, `REQ-01..10` | **并行改动热文件冲突**：工作区当前 42 项未提交改动（MSG-001/MRW-001/MRP2-001）与本需求全部核心热文件重叠（`MultiRepoSidebar`、`sidebar-model`、`ui-store`、`AttachRepoModal`、`CreateWorkspaceScreen`、`create-workspace-model`、`index.server`、`agent-bridge`、`provisioner`、`rpc`、`schema`） | 基于旧 HEAD 分叉将引发大面积冲突或回退既有修复 | **P1** | **编码准入硬前提**：开写代码前须由 `led` 拍板先收口/提交当前并行改动基线（或明确基于当前已落地工作区串行推进），严禁在旧 `2872701` 干净树上盲目分叉 | 需 `led` 编码前确认基线 |

---

## 7. Gate 2 核查与评审记录

- [x] `REQ-MRS001-01..10` 与 `AC-MRS001-01..10` 全部映射至 `IMP-MRS001-01..16`；排除边界已列证据。
- [x] `UNK-MRS001-01..05`（U1–U5）全量附 SDK/源码行号证据；`UNK-MRS001-06..07` 显式标为 `未验证` 并交 Gate 4 闭环。
- [x] `RISK-MRS001-01..08`（含并行热文件治理前提）均已映射到 `03-tech-spec.md`。
- [x] `qa`（`qa-codex-sol`）已完成风险与可测性审阅（`/tmp/opencode/mrs001-qa-input.md`），`preUpgradeCheckRpc` 等 B1–B3 影响面已回填至 `v1.1`。
- [x] 首轮独立只读 CR 阻塞项（`/tmp/opencode/mrs001-docs-cr-v1.1.md`：P1-01 领先 `baseBranch` 独立核验与 `evaluateRepoDetachSafety`、P1-02 取消 `agents.list` `statuses` 预筛改内存过滤，及 P1-03..05 关联影响面）已收口至 `v1.2`。
- [ ] 独立只读增量 CR 复审与 `led` 核验。

| 评审版本 / 01 基线 | 作者 | 评审人/独立性 | led 核验 | 日期 | 结论 | 审批指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01-prd.md v1.0` | `fe` | 待独立只读 CR | 待 `led` 核验 | `2026-11-30` | `Draft` | 待审批 |
| `v1.1` / `01-prd.md v1.1` | `fe` | `qa-codex-sol` 审阅已闭环，待独立只读 CR | 待 `led` 核验 | `2026-11-30` | `InReview`（补充 `preUpgradeCheckRpc` 影响面 `IMP-01,02,03,05,12`、B2/B3 契约影响及回滚限制） | `1716ac1c` |
| `v1.1` 首轮 CR / `01-prd.md v1.1 (b7f1084e)` | `fe` | 独立只读 CR（非起草人/非 QA） | `led` 接收阻塞清单 | `2026-11-30` | `ChangesRequested`（`/tmp/opencode/mrs001-docs-cr-v1.1.md`：P1-01 `evaluateRepoArchiveSafety` 短路未查领先 `baseBranch`；P1-02 `agents.list` `statuses` 预筛漏掉仅 `activeTurn`） | `1716ac1c` |
| `v1.2` / `01-prd.md v1.1 (Approved · b7f1084e)` | `fe` | 待独立增量 CR 复核 | 待 `led` 核验 | `2026-11-30` | `InReview`（关闭 P1-01 独立核验 `evaluateRepoDetachSafety`/`aheadOfBaseCount`/`detachSafeToRemove`、P1-02 取消 `statuses` 预筛改内存过滤，同步 P1-03..05 影响面） | 待审批 |
