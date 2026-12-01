# 03 · 技术方案与服务契约：`paseo-multi-repo` 服务动态增删、代理自动编排与单仓升级多仓

> 关联 [README](README.md)、[01 PRD](01-prd.md) 与 [02 影响分析](02-impact-analysis.md)。遵循最小够用原则，冻结插件架构边界、全部 Zod/RPC/Subscription/Agent Tool 契约、核心安全与升级算法、兼容矩阵、回滚与 Gate 4 测试接缝。下方架构 Mermaid 为**近似 C4 视图**，非正式 C4 notation。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / 文档 ID / 版本状态 | `MRS-001` / `DOC-MRS001-03`（模板 `v2.0`） / `v1.3` · `InReview` |
| 归属与工作区 / 基线 | `paseo-multi-repo`（`/Users/didi/paseo-plugins/paseo-multi-repo`）；`main@2872701`；SDK `0.18.1` |
| 作者 / 责任人 / 评审人 | `fe`（起草、`v1.1` QA 收口、`v1.2` CR 收口与 `v1.3` P1-03 定点闭环） / `led`（方案核验） / `qa-codex-sol` 已审阅；增量 CR（`/tmp/opencode/mrs001-docs-cr-v1.2.md`）已关闭 P1-01/02/04/05，仅余 P1-03 顶层校验缺口，`v1.3` 已补齐待定向复核 |
| 更新日期 / 关联基线 | `2026-11-30` / [01 PRD](01-prd.md) `v1.1`（`Approved` · `b7f1084e`）、[02 影响分析](02-impact-analysis.md) `v1.2`（`Approved` · `afe7d2b4`）、[04 独立测试方案](04-test-plan.md) `v1.2`（`Approved` · `b92b3521`） |

---

## 1. 核心架构与设计决策

### 1.1 系统与组件边界（近似 C4 视图）

```mermaid
flowchart TB
    DEV["开发者 (UI)"]
    LEAD["容器 Lead (1-repo / 多仓)"]
    WRK["Service Worker (仅只读 multi_repo_list)"]

    subgraph Client["Client (RN / Web)"]
        SB["MultiRepoSidebar + sidebar-model<br/>1-repo 归组 · 顶层 watch_topology · 移除/升级入口"]
        WZ["CreateWorkspace(1-repo) · Attach(去重)<br/>DetachConfirm(新) · UpgradeToMultiRepo(新)"]
        US["ui-store(cleanupDetachedRepoUiState) · ChangesPanel"]
    end

    SH["shared/ (schema.ts + rpc.ts · 零宿主依赖)"]

    subgraph Server["Plugin Server (Per-Host Daemon)"]
        IDX["index.server + multi-repo-index (TopologyChangedEvent)"]
        AGB["agent-bridge (Lead 3 新工具 · Worker 剥离 · 通知)"]
        PRV["provisioner (attach/detach/preDetach/preUpgrade/upgrade/inspectActive)"]
        HDB["handoff-bridge (新建 · 自包含跨工作区 Handoff)"]
        PB["project-browser (复用)"]
    end

    SDK["Paseo SDK 0.18.1 (projects/workspaces/agents/terminals/notifications)"]
    FS[("Local Git Worktrees + workspace.metadata.multiRepo & .multi-repo.json")]

    DEV --> SB
    DEV --> WZ
    SB --> WZ
    SB --> US
    LEAD -->|"3 新 + 4 既有 Tools"| AGB
    WRK -->|"multi_repo_list"| AGB
    SB --> SH
    WZ --> SH
    SH --> IDX
    IDX --> PRV
    IDX --> AGB
    AGB --> PRV
    AGB --> PB
    PRV --> PB
    PRV --> HDB
    PRV --> IDX
    PRV --> SDK
    PRV --> FS
    HDB --> SDK
    AGB --> SDK
```

### 1.2 关键设计决策（`DEC-MRS001-01..08`）

| DEC ID / 追溯 | 决策内容与取舍理由 |
| --- | --- |
| `DEC-MRS001-01` / `UNK-01`, `RISK-03,04` | **活跃资源检测器 `inspectActiveRepoResources`**：`@getpaseo/protocol/dist/messages.d.ts:1460-1475` 的 `filter.statuses` 是服务端过滤条件，传 `["running", "initializing"]` 会在取数前漏掉 `status === "idle"` 但 `activeTurn != null` 的活跃会话；改为调用 `paseo.agents.list({ filter: { includeArchived: false, includeBackground: true, includeInternal: true }, page: { limit: 100, cursor } })`（**不传 `statuses` 预筛**，翻页失败一律 fail-closed 抛 `[ACTIVE_AGENT_CHECK_UNAVAILABLE]`），在内存按 `agent.workspaceId === workspaceId && !agent.archivedAt && (agent.status === "running" || agent.status === "initializing" || Boolean(agent.activeTurn))` 过滤并执行 7 级归属判定与未绑目标子仓的 `callerAgentId` 豁免；`terminals.list({ workspaceId })` 中启动 `cwd` 等于或位于 `realpath(target.worktreePath)` 子目录内硬阻断，`meta.rootDir` 终端计数在 UI 展示非阻断提示；预检以 `detachSafeToRemove` 为条件拆分 `terminalCheckVerified`、`canDetachClean`、`canDetachWithTerminalWarning` 与 `canForceDetach`，人工写契约新增 `acknowledgeTerminalCheckWarning: z.boolean().default(false)`（锁内复查非 `ok` 且未确认时拒 `[TERMINAL_CHECK_WARNING_REQUIRED]` 并附最新状态/说明，由 UI 展示实际告警并经用户显式勾选/确认后携 `true` 重新提交），Agent 路径严禁此字段并仍对非 `ok` fail-closed 拒 `[TERMINAL_CHECK_UNAVAILABLE]`。 |
| `DEC-MRS001-02` / `REQ-04,07`, `RISK-07` | **全容器 Lead 统一注入 3 工具 + 运行时末仓 fail-closed**：`agent.open.before` 对全部容器 Lead（**含 1-repo 容器**）统一注入 `multi_repo_list_projects`、`multi_repo_attach_service`、`multi_repo_detach_service`，由卸载工具调用时实时拦截 `repos.length <= 1`（保证 1-repo Lead 不调 `reload()` 原地扩容至 2 仓后同回合仍可安全缩容）；Worker 严格剥离；增删返回最新完整拓扑且绝不调 `reload()`。 |
| `DEC-MRS001-03` / `UNK-05`, `RISK-02` | **零 Watcher 全局 `watchTopologySubscription` + 通知 + 有界审计**：`MultiRepoSidebar` 顶层挂单一 `multi_repo.watch_topology` 订阅失效 `MULTI_REPO_WORKSPACES_QUERY_KEY` 与 `gitProjectsCacheRef`；Agent 增删后在主状态已提交后调 `server.notifications.send`（`key` 使用 `crypto.randomUUID()`/nonce 防同毫秒与 60s 去重，`data <= 1024B`，发送失败仅记日志并写入返回 `notice`，绝不回滚已提交拓扑变更）；审计条目随 `withWorkspaceLock` 双写入 `meta.serviceAuditLog`（滚动上限 50）。 |
| `DEC-MRS001-04` / `REQ-07`, `UNK-02`, `RISK-01` | **1-repo 容器创建与侧栏无缝切换**：`create-workspace-model.ts` 单仓 `branch-off` 与 `checkout-branch`（远端 ref `origin/...` 拆解为 `baseBranch` + 本地短 `branch`）统一走 `createWorkspaceRpc` 并用 `suggestUniqueAlias` 生成安全 `alias`，`local` 保持 `openWorkspace`；`MultiRepoSidebar` 与 `sidebar-model.ts` 对 1-repo 改用 `meta.repos[0].worktreePath` 探 Git、`projectId` 归组、`branch` 展示。 |
| `DEC-MRS001-05` / `REQ-08..10`, `UNK-04`, `RISK-05,06` | **存量原生单仓预检/提交双权威 + 严格来源正向绑定与自包含幂等 `handoff-bridge.ts`**：打开弹窗先走只读 `preUpgradeCheckRpc`（`CONTRACT-07`）；提交 `upgradeToMultiRepoRpc` 在锁内重验 `git status`、分支占用与 `expectedHeadSha`（漂移拒 `[SOURCE_HEAD_CHANGED]`），原单仓全程只读不动；**首次 Handoff** 在调用 `timeline.refetch` 前必先 `agents.ref(sourceAgentId).refresh()` 核验 `snapshot.workspaceId === sourceWorkspaceId && !snapshot.archivedAt && !snapshot.background && !snapshot.internal`，不合法/跨工作区归入 Handoff 独立容错边界（**保留已创建的新多仓**，零 `timeline.refetch`、零 `create`/`send`，返回 `handoff: { status: "failed", error: "[UPGRADE_SOURCE_MISMATCH] ..." }`，且**不把非法 `sourceAgentId` 持久化为可重试绑定**）；**重试 `retryUpgradeHandoffRpc`** 在 `withWorkspaceLock(targetWorkspaceId)` 内**必须命中**已持久化源绑定（`meta.upgradedFrom?.sourceWorkspaceId === input.sourceWorkspaceId && Boolean(meta.upgradedFrom?.handoff?.sourceAgentId) && meta.upgradedFrom.handoff.sourceAgentId === input.sourceAgentId && (!meta.upgradedFrom?.sourceAgentId || meta.upgradedFrom.sourceAgentId === input.sourceAgentId)`；即若顶层 `upgradedFrom.sourceAgentId` 已记录则也必须等于 `input.sourceAgentId`），缺失、顶层冲突或任一不匹配一律拒 `[UPGRADE_SOURCE_MISMATCH]`（零 `timeline.refetch`/零 `create`/`send`），命中则复用 `targetAgentId`/`messageId` 幂等重发，仅明确不支持 `thinkingOptionId` 错误才降级，失败绝不回滚新多仓。 |
| `DEC-MRS001-06` / `REQ-02,03,06` | **成员卸载双维度独立安全判定、`confirmAlias`/终端告警确认逃生舱与冻结不可逆提交序**：`provisioner.ts:1173-1190` 现有 `evaluateRepoArchiveSafety` 在 `upstream` 可解析时短路，不会检测「已推送但领先 `baseBranch`」的提交；成员卸载须新增/使用 `evaluateRepoDetachSafety(target)`，在复用 `evaluateRepoArchiveSafety(target)` 基础上**独立核验**相对 `target.baseBranch` 的领先提交（`git rev-list --count <baseRef>..HEAD`，绝不因 `upstream` 可解析短路），产出 `aheadOfBaseCount`/`aheadOfBaseUnknown`/`detachSafeToRemove`（命中 `aheadOfBaseCount > 0` 或 `aheadOfBaseUnknown` 时普通移除与 Agent 移除一律拒 `[REPO_NOT_CLEAN]` 并附具体原因）；人工强删须非末仓、无活跃进程、`confirmAlias === target.alias` 且终端非 `ok` 时已确认 `acknowledgeTerminalCheckWarning === true`；Agent 工具 `multi_repo_detach_service` 用 `.strict()` 严禁 `force` 与 `acknowledgeTerminalCheckWarning`（handler 保留 `[FORCE_FORBIDDEN_FOR_AGENT]` 双保险且固定 `force: false`）。**冻结 `detachRepo` 锁内提交序（复用 `provisioner.ts:1455-1499`，严禁先删 worktree 后写元数据）**：① 锁内全量复验 → ② 构造含目标移除与新增 `serviceAuditLog` 的同一份 `nextMeta` → ③ **先原子双写** `handle.setMetadata({ multiRepo: nextMeta })` 与 `writeMetaMirrorFile(meta.rootDir, nextMeta)`（任一失败立即回滚已写侧并中止，工作树与脏文件 100% 完好、零索引/事件变更）→ ④ 再 `git worktree remove`（缺失则 prune；失败则双向补偿回滚 `prevMeta`，零索引/事件变更）→ ⑤ 更新 `MultiRepoIndex` → 发射 `TopologyChangedEvent` → 非致命发送 `notifications.send`。 |
| `DEC-MRS001-07` / `REQ-02`, `IMP-14,15` | **前端局部状态清理与图标门禁**：`ui-store.ts` 新增 `cleanupDetachedRepoUiState` 清理 `collapsedMultiRepos` 与 `focusedRepoByWorkspace`；`MultiRepoChangesPanel` 自动回退聚焦子仓；新建弹窗 `<Icon />` 严格 PascalCase Lucide 名（满足 `tests/client-icons.test.ts`）。 |
| `DEC-MRS001-08` / `IMP-01`, `RISK-08` | **向后兼容与按切片回滚**：`MultiRepoMeta` 保持 `version: 1`、新增字段全可选/带默认值，零迁移脚本；按共享 → 服务端 → 1-repo/侧栏 → 存量升级分切片交付，支持按切片回退不损既有数据。 |

---

## 2. 核心运行时交互与恢复时序

### 2.1 时序 ①：Lead 1-repo 原地扩容与 `watch_topology` 实时刷新

```mermaid
sequenceDiagram
    autonumber
    actor L as 1-repo Lead
    participant AGB as agent-bridge
    participant PRV as provisioner
    participant IDX as multi-repo-index
    participant NTF as notifications
    participant SB as MultiRepoSidebar

    L->>AGB: multi_repo_list_projects({ includeBranches: false })
    AGB-->>L: 已注册 git 项目 (含 alreadyAttached, defaultBranch)
    L->>AGB: multi_repo_attach_service({ projectId, reason, ... })
    AGB->>PRV: 验白名单 + 禁主干 + 强制新特性分支 + 同 repoRoot 去重
    PRV->>PRV: withWorkspaceLock → git worktree add → 原子双写(含 auditLog)
    PRV->>IDX: emitWorkspaceTopologyChanged({ workspaceId, action:"attached", repoCount:2 })
    IDX-->>SB: watch_topology 推送 (零额外 FS Watcher)
    SB->>SB: invalidateQueries(MULTI_REPO_WORKSPACES_QUERY_KEY) → 切多仓视图
    AGB->>NTF: notifications.send({ key:"...:<uuid>", open:workspace }) (主状态已提交后执行，失败仅记日志写 notice 不回滚)
    AGB-->>L: 返回 added + 最新全量 repos[] (严禁 reload，同回合可续操作或缩容)
```

### 2.2 时序 ②：安全删除三层护栏与 UI 强删逃生舱

```mermaid
sequenceDiagram
    autonumber
    actor U as 开发者 / Lead
    participant UI as DetachRepoConfirmModal
    participant AGB as agent-bridge
    participant PRV as provisioner

    alt 人工 UI 路径
        U->>UI: 点击成员服务「移除服务」
        UI->>PRV: multi_repo.pre_detach_check({ workspaceId, repoId })
        PRV-->>UI: PreDetachCheckOutput (isLastRepo, safety, aheadOfBaseCount, aheadOfBaseUnknown, detachSafeToRemove, blockingAgents/Terminals, rootTerminalsCount, terminalCheckStatus, terminalCheckVerified, canDetachClean, canDetachWithTerminalWarning, canForceDetach)
        alt isLastRepo 或存在 blockingAgents / blockingTerminals
            UI-->>U: 硬阻断（引导归档或列占用项，禁用移除）
        else 允许继续（canDetachClean / canDetachWithTerminalWarning 显式告警 / 根终端非阻断提示）
            opt !detachSafeToRemove（canForceDetach）
                U->>UI: 输入精确子仓 alias 解锁强删按钮
            end
            opt !terminalCheckVerified（terminalCheckStatus !== "ok"）
                U->>UI: 阅读终端能力告警并显式勾选/确认（acknowledgeTerminalCheckWarning = true）
            end
            UI->>PRV: multi_repo.detach_repo({ workspaceId, repoId, force, confirmAlias?, acknowledgeTerminalCheckWarning?, reason? })
            PRV->>PRV: withWorkspaceLock 全量复验（所有权/非末仓/活跃Agent与终端/acknowledgeTerminalCheckWarning/evaluateRepoDetachSafety 或 force+confirmAlias）
            alt 锁内复查 terminalCheckStatus !== "ok" 且 !acknowledgeTerminalCheckWarning
                PRV-->>UI: [TERMINAL_CHECK_WARNING_REQUIRED] (附最新 terminalCheckStatus & terminalCheckMessage，零文件/元数据写入)
                UI-->>U: 展示实际告警，用户显式确认后携 acknowledgeTerminalCheckWarning: true 重新提交
            else 锁内全量复验通过（冻结 provisioner.ts:1455-1499 安全序）
                PRV->>PRV: 构造含目标移除与新增 serviceAuditLog 的同一份 nextMeta
                PRV->>PRV: ① 先原子双写 handle.setMetadata(nextMeta) + writeMetaMirrorFile(nextMeta)（任一失败回滚已写侧中止，worktree 与脏文件 100% 完好，零索引/事件）
                PRV->>PRV: ② 再执行 git worktree remove（缺失则 prune；失败双向补偿回滚 prevMeta，零索引/事件）
                PRV->>PRV: ③ 均成功后更新 MultiRepoIndex → emitTopology
                PRV-->>UI: DetachRepoOutput → cleanupDetachedRepoUiState
            end
        end
    else 代理工具路径
        U->>AGB: multi_repo_detach_service({ repoAlias, reason }) (.strict() 严禁 force 与 acknowledgeTerminalCheckWarning)
        AGB->>PRV: detachRepo(..., { force:false, actor:agent, callerAgentId:agent.id })
        PRV->>PRV: 实时验末仓 + 占用(不传 statuses 预筛、豁免未绑子仓的 callerAgentId) + 终端非 ok 严拒 [TERMINAL_CHECK_UNAVAILABLE] + evaluateRepoDetachSafety
        alt 任一护栏拒绝
            PRV-->>AGB: 结构化拒绝详情 (fail-closed)
            AGB-->>U: 返回原因由 Lead 汇报用户
        else 通过
            PRV->>PRV: 同冻结安全序：先原子双写 nextMeta(含审计) → 再 worktree remove(失败回滚 prevMeta) → 更新索引/emitTopology → 非致命 notifications.send
            PRV-->>AGB: 移除成功 + 最新 repos[] + notice (禁 reload)
        end
    end
```

### 2.3 时序 ③：存量原生单仓预检/提交双权威与幂等 Handoff 容错

```mermaid
sequenceDiagram
    autonumber
    actor U as 开发者
    participant URM as UpgradeToMultiRepoModal
    participant PRV as provisioner
    participant HDB as handoff-bridge
    participant SDK as Paseo SDK 0.18.1

    U->>URM: 原生单仓菜单 →「升级为多仓工作区」(或修改 slug)
    URM->>PRV: multi_repo.pre_upgrade_check({ sourceWorkspaceId, slug? })
    PRV->>SDK: workspaces.ref(sourceWorkspaceId).refresh() + agents.list(筛选候选活跃会话)
    PRV->>PRV: --git-common-dir 还原主仓 + git status 统计脏文件 + 读 HEAD/分支 + 算建议分支(避让冲突)
    PRV-->>URM: PreUpgradeCheckOutput (isUpgradable, isDirty, headSha, suggestedSourceBranch, candidateAgents, defaultSourceAgentId)

    U->>URM: 确认提交升级（透传 expectedHeadSha = preCheck.headSha）
    URM->>PRV: multi_repo.upgrade_to_multi_repo({ sourceWorkspaceId, title, slug, sourceBranch, expectedHeadSha?, additionalRepos, handoff })
    PRV->>PRV: 锁内重验 refresh + git status + 分支占用 + expectedHeadSha 比对
    alt 预检后变脏 / HEAD 漂移 / 分支占用
        PRV-->>URM: [SOURCE_WORKSPACE_DIRTY] / [SOURCE_HEAD_CHANGED](要求刷新再确认) / [BRANCH_ALREADY_EXISTS]
    else 复验通过
        PRV->>PRV: 基于当前 HEAD 切 sourceBranch + 建 additionalRepos + 建新多仓(落盘 upgradedFrom + 初始 handoff)
        Note over PRV: 原单仓与旧会话全程不修改/不归档/不写入；至此新多仓独立成立
        opt handoff.enabled && sourceAgentId
            PRV->>HDB: try { handoffSingleWorkspaceSessionToMultiRepo(...) }
            HDB->>SDK: agents.ref(sourceAgentId).refresh() 正向核验 workspaceId === sourceWorkspaceId && !archivedAt && !background && !internal
            alt 来源不合法 / 跨工作区
                HDB-->>PRV: 零 timeline.refetch、零 create/send，不把非法 sourceAgentId 持久化为可重试绑定 → { status:"failed", error:"[UPGRADE_SOURCE_MISMATCH] ..." }（保留已建新多仓!）
            else 来源校验通过
                HDB->>SDK: timeline.refetch(tail/before/head) → 脱敏 <=4KB
                HDB->>SDK: agents.create({ idempotencyKey }) (仅明确不支持 thinkingOptionId 错才用 -no-thinking 降级)
                HDB->>PRV: 立即持久化 upgradedFrom.handoff(含合法 sourceAgentId + targetAgentId + messageId)
                HDB->>SDK: agents.ref(targetAgentId).send(summary, { messageId }) (失败同 id 重试1次)
                alt 成功
                    HDB-->>PRV: 持久化 status:"succeeded" → { status:"succeeded", newAgentId: targetAgentId }
                else 异常 (catch)
                    HDB-->>PRV: 持久化 status:"failed", lastError (保留合法 sourceAgentId/targetAgentId/messageId，绝不回滚新多仓!)
                end
            end
        end
        PRV-->>URM: { workspaceId: newId, meta, handoff }
        opt handoff.status === "failed"
            U->>URM: 点击「重试移交」
            URM->>PRV: multi_repo.retry_upgrade_handoff({ targetWorkspaceId, sourceWorkspaceId, sourceAgentId })
            PRV->>PRV: withWorkspaceLock(targetWorkspaceId) 严验 meta.upgradedFrom?.sourceWorkspaceId === input.sourceWorkspaceId && Boolean(meta.upgradedFrom?.handoff?.sourceAgentId) && meta.upgradedFrom.handoff.sourceAgentId === input.sourceAgentId && (!meta.upgradedFrom?.sourceAgentId || meta.upgradedFrom.sourceAgentId === input.sourceAgentId)
            alt 源绑定缺失、顶层 sourceAgentId 冲突或任一字段不匹配
                PRV-->>URM: [UPGRADE_SOURCE_MISMATCH]（零 timeline.refetch、零 create/send）
            else 已 succeeded
                PRV-->>URM: 直接幂等返回已有 targetAgentId（零重复建 Lead）
            else targetAgentId 已持久化
                PRV->>HDB: 跳过 create，直接复用 targetAgentId + 持久化 messageId 重发 send
            else 未建 Lead
                PRV->>HDB: 复用稳定 idempotencyKey 执行 create + 持久化 + send
            end
        end
    end
```

---

## 3. 精确 Zod Schema、RPC、Subscription 与 Agent Tool 契约

### 3.1 契约总览

| CONTRACT ID / REQ | 类型与传输名 | 消费方 | 兼容性与边界 |
| --- | --- | --- | --- |
| `CONTRACT-MRS001-01` / `REQ-05,06,08,10` | 持久化：`MultiRepoMetaSchema` (`version: 1`) | Server & Client | 向后兼容：`serviceAuditLog` 默认 `[]`（上限 50）、`upgradedFrom`（含嵌套 `handoff` 持久化状态）可选 |
| `CONTRACT-MRS001-02` / `REQ-01,05` | 既有 RPC：`multi_repo.attach_repo` | `AttachRepoModal` | 增可选 `reason`；新增同源 `repoRoot` 去重错误码 |
| `CONTRACT-MRS001-03` / `REQ-02,03` | 新增具名 RPC：`multi_repo.pre_detach_check` | `DetachRepoConfirmModal` | 独立具名导出（不动 `multiRepoContracts` 10 项）；新增 `aheadOfBaseCount`/`aheadOfBaseUnknown`/`detachSafeToRemove` 并拆分 `terminalCheckVerified` 与可确认资格字段 |
| `CONTRACT-MRS001-04` / `REQ-02,03,06` | 既有 RPC：`multi_repo.detach_repo` | `DetachRepoConfirmModal` | 增可选 `reason`、`confirmAlias`（`force=true` 必验）及 `acknowledgeTerminalCheckWarning`（默认 `false`，终端复查非 `ok` 未确认拒 `[TERMINAL_CHECK_WARNING_REQUIRED]`） |
| `CONTRACT-MRS001-05` / `REQ-08..10` | 新增具名 RPC：`multi_repo.upgrade_to_multi_repo` & `multi_repo.retry_upgrade_handoff` | `UpgradeToMultiRepoModal` | 独立具名导出；提交含可选 `expectedHeadSha` 锁内复验与首次 Handoff `refresh` 正向源校验（不合法归容错边界且不持久化绑定）；重试严格命中持久化 `sourceWorkspaceId` 与 `handoff.sourceAgentId` |
| `CONTRACT-MRS001-06` / `REQ-05..07` | 新增具名 Sub：`multi_repo.watch_topology` | `MultiRepoSidebar` | 零 FS Watcher 全局轻量订阅 |
| `CONTRACT-MRS001-07` / `REQ-08..10` | 新增具名 RPC：`multi_repo.pre_upgrade_check` | `UpgradeToMultiRepoModal` | 独立具名导出；服务端只读权威预检（可升级性、实时脏状态、主仓、`HEAD`、建议分支、候选活跃会话） |
| `CONTRACT-MRS001-T1..T3` / `REQ-04..07` | Agent Tools：`multi_repo_list_projects` / `attach_service` / `detach_service` | 全部容器 Lead | 仅注入容器 Lead（含 1-repo），Worker 严格剥离；`detach_service` 入口 `.strict()` 严禁 `force` 与 `acknowledgeTerminalCheckWarning` |

### 3.2 Zod Schema 与 RPC / Subscription 定义（`shared/schema.ts` & `shared/rpc.ts`）

#### `CONTRACT-MRS001-01`：`MultiRepoMetaSchema` 扩展

```ts
export const MAX_SERVICE_AUDIT_LOG_ENTRIES = 50;

export const ServiceAuditEntrySchema = z.object({
  id: z.string().min(1),
  at: z.string().min(1), // ISO-8601 UTC
  action: z.enum(["attach", "detach", "upgrade"]),
  actorType: z.enum(["human", "agent"]),
  actorAgentId: z.string().min(1).optional(),
  repoId: z.string().min(1),
  alias: SafeAliasSchema,
  repoRoot: z.string().min(1),
  branch: z.string().min(1),
  reason: z.string().max(500).optional(),
  force: z.boolean().optional(),
});

export const UpgradedFromHandoffSchema = z.object({
  status: z.enum(["succeeded", "skipped", "failed"]),
  sourceAgentId: z.string().min(1).optional(),
  targetAgentId: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).optional(),
  messageId: z.string().min(1).optional(),
  lastError: z.string().max(1000).optional(),
  updatedAt: z.string().min(1),
});

export const UpgradedFromSchema = z.object({
  sourceWorkspaceId: z.string().min(1),
  sourceAgentId: z.string().min(1).optional(),
  upgradedAt: z.string().min(1),
  handoff: UpgradedFromHandoffSchema.optional(), // 持久化跨调用幂等状态；整段 upgradedFrom 保持 .optional() 兼容旧版
});

// MultiRepoMetaSchema (version: 1) 追加：
//   serviceAuditLog: z.array(ServiceAuditEntrySchema).default([]),
//   upgradedFrom: UpgradedFromSchema.optional(),
```
- 写入时强制 `[...meta.serviceAuditLog, entry].slice(-MAX_SERVICE_AUDIT_LOG_ENTRIES)` 有界滚动截断。

#### `CONTRACT-MRS001-02`：`AttachRepoInputSchema` 与同源去重

```ts
export const AttachRepoInputSchema = z.object({
  workspaceId: z.string().min(1),
  repo: CreateRepoSpecSchema,
  reason: z.string().trim().max(500).optional(),
});
```
- 服务端对 `meta.repos` 与待挂 `repo.repoRoot` 比对 `realpathSafe` 及 `git rev-parse --path-format=absolute --git-common-dir`（任一命中即同源），抛出 `[REPO_ALREADY_ATTACHED]`。

#### `CONTRACT-MRS001-03`：`preDetachCheckRpc`（`multi_repo.pre_detach_check`）

```ts
export const ActiveBlockingAgentSchema = z.object({
  agentId: z.string().min(1),
  title: z.string().nullable(),
  status: z.enum(["running", "initializing", "active_turn"]), // active_turn 覆盖仅 activeTurn 非空的边缘态
  matchReason: z.enum(["metadata_alias", "label_alias", "metadata_repo_id", "label_repo_id", "cwd", "metadata_worktree"]), // labels["multi-repo-alias"] 映射到 "label_alias"
});

export const ActiveBlockingTerminalSchema = z.object({
  terminalId: z.string().min(1),
  name: z.string(),
  cwd: z.string(),
});

export const TerminalCheckStatusSchema = z.enum(["ok", "unsupported", "error"]);

export const PreDetachCheckInputSchema = z.object({
  workspaceId: z.string().min(1),
  repoId: z.string().min(1),
});

export const PreDetachCheckOutputSchema = z.object({
  workspaceId: z.string().min(1),
  repoId: z.string().min(1),
  alias: SafeAliasSchema,
  repoCount: z.number().int().nonnegative(),
  isLastRepo: z.boolean(),
  safety: RepoArchiveCheckItemSchema, // 完整 evaluateRepoArchiveSafety 指标
  aheadOfBaseCount: z.number().int().nonnegative().nullable(), // evaluateRepoDetachSafety 独立核验 git rev-list --count <baseRef>..HEAD；基准不可解析时为 null
  aheadOfBaseUnknown: z.boolean(), // 无法解析 target.baseBranch 时为 true（绝不因 upstream 可解析而短路）
  detachSafeToRemove: z.boolean(), // safety.safeToRemove && (aheadOfBaseCount ?? 0) === 0 && !aheadOfBaseUnknown
  blockingAgents: z.array(ActiveBlockingAgentSchema),
  blockingTerminals: z.array(ActiveBlockingTerminalSchema),
  rootTerminalsCount: z.number().int().nonnegative(),
  terminalCheckStatus: TerminalCheckStatusSchema,
  terminalCheckVerified: z.boolean(), // terminalCheckStatus === "ok"
  terminalCheckMessage: z.string().optional(),
  canDetachClean: z.boolean(), // !isLastRepo && blockingAgents.length===0 && blockingTerminals.length===0 && detachSafeToRemove && terminalCheckStatus === "ok"
  canDetachWithTerminalWarning: z.boolean(), // !isLastRepo && blockingAgents.length===0 && blockingTerminals.length===0 && detachSafeToRemove && terminalCheckStatus !== "ok"（UI 展示显式能力告警并经用户确认后携 acknowledgeTerminalCheckWarning: true 提交）
  canForceDetach: z.boolean(), // !isLastRepo && blockingAgents.length===0 && blockingTerminals.length===0（terminalCheckStatus !== "ok" 时 UI 同样展示显式能力告警并要求确认 acknowledgeTerminalCheckWarning: true）
});
```
- **独立双维度安全核验**：`provisioner.ts:1173-1190` 现有 `evaluateRepoArchiveSafety` 在 `upstream` 可解析时短路，不会检测「已推送但领先 `baseBranch`」的提交。成员卸载须新增/使用 `evaluateRepoDetachSafety(target)`：在复用 `evaluateRepoArchiveSafety(target)` 基础上，**独立核验**相对 `target.baseBranch` 的领先提交（`git rev-list --count <baseRef>..HEAD`，绝不因 `upstream` 可解析而短路）；`detachSafeToRemove` 定义为 `safety.safeToRemove && (aheadOfBaseCount ?? 0) === 0 && !aheadOfBaseUnknown`，`canDetachClean` 与 `canDetachWithTerminalWarning` 均改以 `detachSafeToRemove` 为条件。命中 `aheadOfBaseCount > 0` 或 `aheadOfBaseUnknown` 时，普通移除与 Agent 移除一律拒绝 `[REPO_NOT_CLEAN]` 并附具体原因（如「领先基准分支 `<baseBranch>` 存在 N 个本地提交」或基准不可解析）。

#### `CONTRACT-MRS001-04`：`DetachRepoInputSchema`

```ts
export const DetachRepoInputSchema = z.object({
  workspaceId: z.string().min(1),
  repoId: z.string().min(1),
  force: z.boolean().default(false),
  confirmAlias: SafeAliasSchema.optional(), // force === true 时必传且须等于 target.alias
  acknowledgeTerminalCheckWarning: z.boolean().default(false), // 绑定当前目标 workspaceId/repoId；锁内复查 terminalCheckStatus !== "ok" 且为 false 时拒 [TERMINAL_CHECK_WARNING_REQUIRED]
  reason: z.string().trim().max(500).optional(),
});
```
- 人工 `detachRepo` 在 `withWorkspaceLock` 内复查终端状态：若 `terminalCheckStatus !== "ok"` 且 `!input.acknowledgeTerminalCheckWarning`，拒绝写入并返回错误码 **`[TERMINAL_CHECK_WARNING_REQUIRED]`**（附带最新 `terminalCheckStatus` 与 `terminalCheckMessage`，零文件/元数据写入）；前端弹窗向用户展示该实际告警，经用户显式勾选/确认后携 `acknowledgeTerminalCheckWarning: true` 重新提交，锁内继续校验末仓、活跃会话、已知阻断终端与安全/`confirmAlias` 全部通过后方可执行。Agent 工具 `multi_repo_detach_service` 的 `.strict()` Schema 严禁包含 `acknowledgeTerminalCheckWarning`（及 `force`），仍对 `terminalCheckStatus !== "ok"` 严格返回 `[TERMINAL_CHECK_UNAVAILABLE]`。

#### `CONTRACT-MRS001-05`：`upgradeToMultiRepoRpc` & `retryUpgradeHandoffRpc`

```ts
export const UpgradeHandoffResultSchema = z.object({
  status: z.enum(["succeeded", "skipped", "failed"]),
  sourceAgentId: z.string().min(1).optional(),
  newAgentId: z.string().min(1).optional(),
  error: z.string().optional(),
});

export const UpgradeToMultiRepoInputSchema = z.object({
  sourceWorkspaceId: z.string().min(1),
  title: z.string().trim().min(1).max(120),
  slug: SafeSlugSchema,
  sourceAlias: SafeAliasSchema.optional(),
  sourceBranch: SafeBranchNameSchema,
  expectedHeadSha: z.string().regex(/^[0-9a-f]{40}$/i).optional(), // 来自预检 headSha；传入且锁内复验已漂移时拒 [SOURCE_HEAD_CHANGED]
  additionalRepos: z.array(CreateRepoSpecSchema).min(1),
  handoff: z.object({
    enabled: z.boolean().default(true),
    sourceAgentId: z.string().min(1).optional(),
  }).default({ enabled: true }),
});

export const UpgradeToMultiRepoOutputSchema = z.object({
  workspaceId: z.string().min(1),
  meta: MultiRepoMetaSchema,
  handoff: UpgradeHandoffResultSchema,
});

export const RetryUpgradeHandoffInputSchema = z.object({
  targetWorkspaceId: z.string().min(1),
  sourceWorkspaceId: z.string().min(1),
  sourceAgentId: z.string().min(1),
});

export const RetryUpgradeHandoffOutputSchema = z.object({
  targetWorkspaceId: z.string().min(1),
  handoff: UpgradeHandoffResultSchema,
});
```
- 具名导出：`upgradeToMultiRepoRpc`（`multi_repo.upgrade_to_multi_repo`）、`retryUpgradeHandoffRpc`（`multi_repo.retry_upgrade_handoff`）。
- **Handoff 严格来源正向绑定**：
  - **首次 `upgradeToMultiRepoRpc`**：若 `handoff.enabled && handoff.sourceAgentId`，服务端在调用 `timeline.refetch` 之前**必须先** `agents.ref(sourceAgentId).refresh()` 并核验 `snapshot.workspaceId === sourceWorkspaceId && !snapshot.archivedAt && !snapshot.background && !snapshot.internal`；不合法/跨工作区归入 Handoff 独立容错边界（**保留已创建的新多仓**，零 `timeline.refetch`、零 `create`/`send`，返回 `handoff: { status: "failed", error: "[UPGRADE_SOURCE_MISMATCH] ..." }`，且**不把非法 `sourceAgentId` 持久化为可重试绑定**）。
  - **重试 `retryUpgradeHandoffRpc`**：在 `withWorkspaceLock(targetWorkspaceId)` 内**必须命中**已持久化的源绑定（`meta.upgradedFrom?.sourceWorkspaceId === input.sourceWorkspaceId && Boolean(meta.upgradedFrom?.handoff?.sourceAgentId) && meta.upgradedFrom.handoff.sourceAgentId === input.sourceAgentId && (!meta.upgradedFrom?.sourceAgentId || meta.upgradedFrom.sourceAgentId === input.sourceAgentId)`）；若顶层 `upgradedFrom.sourceAgentId` 已记录则也必须等于 `input.sourceAgentId`，源绑定缺失（如 `skipped`/无合法候选/首次选错未绑定）或顶层/嵌套任一字段冲突不匹配，一律拒 `[UPGRADE_SOURCE_MISMATCH]`（零 `timeline.refetch`、零 `create`/`send`）。

#### `CONTRACT-MRS001-06`：`watchTopologySubscription`（`multi_repo.watch_topology`）

```ts
export const TopologyChangedEventSchema = z.object({
  workspaceId: z.string().min(1),
  action: z.enum(["created", "attached", "detached", "archived", "upgraded"]),
  repoCount: z.number().int().nonnegative(),
  updatedAt: z.string().min(1),
});
// defineSubscription({ name: "multi_repo.watch_topology", input: z.object({}), event: TopologyChangedEventSchema })
```

#### `CONTRACT-MRS001-07`：`preUpgradeCheckRpc`（`multi_repo.pre_upgrade_check`）

```ts
export const UpgradeCandidateAgentSchema = z.object({
  agentId: z.string().min(1),
  title: z.string().nullable(),
  status: z.string().min(1),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  parentAgentId: z.string().min(1).nullable().optional(),
  updatedAt: z.string().min(1),
});

export const PreUpgradeCheckInputSchema = z.object({
  sourceWorkspaceId: z.string().min(1),
  slug: SafeSlugSchema.optional(),
});

export const PreUpgradeCheckOutputSchema = z.object({
  isUpgradable: z.boolean(),
  reason: z.string().optional(),
  sourceWorkspaceId: z.string().min(1),
  projectId: z.string().min(1).optional(),
  repoRoot: z.string().min(1).optional(), // 经 --git-common-dir 还原的真实主仓根
  currentBranch: z.string().min(1).nullable().optional(), // detached HEAD 为 null
  headSha: z.string().min(1).optional(),
  defaultBranch: z.string().min(1).optional(),
  isDirty: z.boolean(),
  stagedCount: z.number().int().nonnegative(),
  unstagedCount: z.number().int().nonnegative(),
  untrackedCount: z.number().int().nonnegative(),
  suggestedSourceBranch: SafeBranchNameSchema.optional(),
  candidateAgents: z.array(UpgradeCandidateAgentSchema),
  defaultSourceAgentId: z.string().min(1).optional(),
});
// 具名导出：preUpgradeCheckRpc（name: "multi_repo.pre_upgrade_check"）
```
- 服务端只读权威规则：① 非原生 Git 工作区（非 `projectKind === "git"` 或已含 `multiRepo` 元数据）返回 `isUpgradable: false` 与 `reason`；② `repoRoot` 经 `git rev-parse --path-format=absolute --git-common-dir` 还原；③ `isDirty` 及 `stagedCount`/`unstagedCount`/`untrackedCount` 由 `git status --porcelain=v1 -z -uall` 实时计算；④ `suggestedSourceBranch`：非受保护主干且非 detached 默认 `<branch>-multi`，主干或 detached 默认 `feat/<slug>`（未传 `slug` 时按目录名推导），并检测本地已存在分支自动追加 `-2`.. 避让；⑤ `candidateAgents[]` 按 `agent.workspaceId === sourceWorkspaceId && !agent.archivedAt && !agent.background && !agent.internal` 过滤，按无 `parentAgentId` 主会话优先、其次 `updatedAt` 降序排序，`defaultSourceAgentId` 取首项（无候选时为 `undefined`）。

### 3.3 Agent Tools 精确契约（`CONTRACT-MRS001-T1..T3`）

全部容器 Lead（含 1-repo 容器）统一注入以下 3 个工具；`MULTI_REPO_TOOL_NAMES` 同步加入 3 个工具名，确保 Service Worker 严格只保留 `multi_repo_list`、原生单仓零注入。

1. **`CONTRACT-MRS001-T1`：`multi_repo_list_projects`**
   - Input：`{ includeBranches?: boolean }`（默认 `false`）。
   - Output：`{ projects: Array<{ projectId, displayName, repoRoot, defaultBranch, alreadyAttached, attachedAlias?, localBranches?, remoteBranches? }> }`。
   - 行为：仅列 `paseo.projects.list()` 中 `projectKind === "git"` 项，并发度 `<= 4` 补全 `defaultBranch`（或分支列表），按 `realpathSafe` + `--git-common-dir` 标注 `alreadyAttached`。
2. **`CONTRACT-MRS001-T2`：`multi_repo_attach_service`**
   - Input：`{ projectId: string, reason: string(1..500), alias?: SafeAlias, baseBranch?: SafeBranchName, branch?: SafeBranchName }`。
   - Output：`{ workspaceId, added: RepoBinding, repos: RepoBinding[], notice: string }`。
   - 行为：校验 `projectId` 属于当前 Host 已注册 `git` 项目（取服务端权威 `projectRootPath`，拒未注册项目）；`baseBranch` 默认 `detectDefaultBranch`；`branch` 默认对齐当前工作区需求分支名（冲突自动追后缀），严禁等于受保护主干（`defaultBranch`/`main`/`master`/`develop`/`release/*`）或已存在本地分支（强制新建特性分支）；执行后**不调 `reload()`**，返回最新完整 `repos[]`；在主状态已提交后发送 `server.notifications.send`（`key` 使用 `crypto.randomUUID()`/nonce 防同毫秒去重，通知失败仅记日志并体现在返回 `notice` 中，绝不回滚已提交拓扑变更）。
3. **`CONTRACT-MRS001-T3`：`multi_repo_detach_service`**
   - Input：`z.object({ repoAlias: SafeAliasSchema, reason: z.string().trim().min(1).max(500) }).strict()`（**严格模式 `.strict()` 严禁包含 `force` 与 `acknowledgeTerminalCheckWarning`，在真实 Tool 入口 Schema 校验阶段即直接拒收多余字段，绝不静默剥离后继续执行；handler 层仍保留 `[FORCE_FORBIDDEN_FOR_AGENT]` 作为防绕过双保险**）。
   - Output：`{ ok: true, workspaceId, removedAlias, removedRepoId, repos: RepoBinding[], notice }` 或 `{ ok: false, code, message, details: PreDetachCheckOutput }`。
   - 行为：调用 `detachRepo(..., { force: false, acknowledgeTerminalCheckWarning: false, actor: { type: "agent", agentId: ctx.agent.id }, callerAgentId: ctx.agent.id, reason })`；实时拦截 `repos.length <= 1`、活跃子会话（不传 `statuses` 预筛，含会话枚举失败 `[ACTIVE_AGENT_CHECK_UNAVAILABLE]`）、启动 `cwd` 等于/位于 `realpath(target.worktreePath)` 子目录内的活跃终端、终端能力不可用（严格返 `[TERMINAL_CHECK_UNAVAILABLE]`）及 `evaluateRepoDetachSafety` 任一风险（含 `aheadOfBaseCount > 0` 或 `aheadOfBaseUnknown`，拒 `[REPO_NOT_CLEAN]` 并附具体原因）；成功按冻结事务序落盘、**不调 `reload()`**，并在主状态已提交后以 nonce `key` 发送通知（失败仅记日志并体现在返回 `notice` 中，绝不回滚）。

### 3.4 错误码分类

| 错误码前缀 | 触发条件 | 消费方动作 |
| --- | --- | --- |
| `[REPO_ALREADY_ATTACHED]` | 同源 `realpath`/`--git-common-dir` 已挂载（含软链与 linked worktree） | UI 提示已有别名；Agent 跳过挂载直接复用 |
| `[PROJECT_NOT_REGISTERED]` | Agent 传未注册 `projectId` 或非 `git` 项目 | Agent 汇报用户先在 Paseo 注册 |
| `[PROTECTED_BRANCH_FORBIDDEN]` / `[BRANCH_ALREADY_EXISTS]` | Agent 试图直检主干或已存在本地分支；升级目标分支已被占用 | Agent 更换新特性分支名重试；UI 提示调整分支 |
| `[LAST_REPO_FORBIDDEN]` | `meta.repos.length <= 1` 时删仓 | UI 引导「安全归档工作区」；Agent 汇报用户 |
| `[ACTIVE_AGENT_BLOCKED]` / `[ACTIVE_TERMINAL_BLOCKED]` | 子仓有活跃会话，或终端启动 `cwd` 等于/位于 `realpath(target.worktreePath)` 子目录内 | 列出占用项，不终止进程 |
| `[ACTIVE_AGENT_CHECK_UNAVAILABLE]` | `agents.list` 翻页查询失败（fail-closed 阻断 UI 与 Agent） | 阻断删除并提示会话检查失败，待恢复后重试 |
| `[TERMINAL_CHECK_WARNING_REQUIRED]` | 人工 `detachRepo` 锁内复查 `terminalCheckStatus !== "ok"` 且 `!input.acknowledgeTerminalCheckWarning`（含预检 `ok` 后提交时才异常） | 附带最新 `terminalCheckStatus` 与 `terminalCheckMessage`，零文件/元数据写入；UI 展示实际告警，经用户显式勾选/确认后携 `acknowledgeTerminalCheckWarning: true` 重提 |
| `[TERMINAL_CHECK_UNAVAILABLE]` | 宿主缺 `workspaceTerminals` 或终端查询异常（仅阻断 Agent，`.strict()` 严禁 `acknowledgeTerminalCheckWarning`） | Agent fail-closed 拒；人工路径走 `canDetachWithTerminalWarning` / `[TERMINAL_CHECK_WARNING_REQUIRED]` 显式确认 |
| `[REPO_NOT_CLEAN]` / `[CONFIRM_ALIAS_MISMATCH]` | 非强删命中 `evaluateRepoDetachSafety` 任一风险（含 `safety` 风险、`aheadOfBaseCount > 0` 领先基准分支提交或 `aheadOfBaseUnknown` 基准不可解析），或人工强删 `confirmAlias` 不匹配 | 附具体原因（如「领先基准分支 `<baseBranch>` 存在 N 个本地提交」或基准不可解析）；UI 解锁/校验别名强删；Agent 汇报详情 |
| `[FORCE_FORBIDDEN_FOR_AGENT]` | Agent Tool 入口 `.strict()` Schema 先行拒收多余 `force`（及 `acknowledgeTerminalCheckWarning`）；handler 层保底拦截任何携带 `force: true` 的代理调用 | 直接拒绝且无副作用 |
| `[SOURCE_WORKSPACE_DIRTY]` / `[SOURCE_HEAD_CHANGED]` | 存量升级预检或提交锁内发现未提交改动（含仅 `git add`）；或提交时 `HEAD` 相对 `expectedHeadSha` 已漂移 | 脏仓提示先提交或 `git stash`；`HEAD` 漂移要求用户刷新弹窗预览再确认 |
| `[UPGRADE_SOURCE_MISMATCH]` | ① 首次 `upgradeToMultiRepoRpc` 校验 `handoff.sourceAgentId` 归属/资格失败（保留新多仓、零 `timeline.refetch`/零 `create`/`send`、不持久化为可重试绑定）；② `retryUpgradeHandoffRpc` 锁内未命中已持久化 `meta.upgradedFrom.sourceWorkspaceId` 与 `meta.upgradedFrom.handoff.sourceAgentId`，或已记录的顶层 `meta.upgradedFrom.sourceAgentId` 与 `input.sourceAgentId` 冲突 | 首次保留新多仓并呈失败态；重试直接拒绝且零 `timeline.refetch`/零 `create`/`send` |

---

## 4. 核心算法与前端实现细节

### 4.1 `inspectActiveRepoResources`、成员卸载安全判定与 `detachRepo` 不可逆提交序（`server/provisioner.ts`）

1. **活跃 Agent（不传 `statuses` 服务端预筛）**：`@getpaseo/protocol/dist/messages.d.ts:1460-1475` 的 `filter.statuses` 是服务端过滤条件，传 `["running", "initializing"]` 会在取数前漏掉 `status === "idle"` 但 `activeTurn != null` 的活跃会话。改为循环分页调用 `paseo.agents.list({ filter: { includeArchived: false, includeBackground: true, includeInternal: true }, page: { limit: 100, cursor } })`（**不传 `statuses` 预筛**）；**翻页任意请求失败一律 fail-closed 抛 `[ACTIVE_AGENT_CHECK_UNAVAILABLE]`**（UI 与 Agent 均阻断）。在内存按 `agent.workspaceId === workspaceId && !agent.archivedAt && (agent.status === "running" || agent.status === "initializing" || Boolean(agent.activeTurn))` 过滤（映射至 `ActiveBlockingAgentSchema.status`：`running` / `initializing` / 仅 `activeTurn` 非空边缘态映射为 `active_turn`）。按 7 级优先级匹配目标子仓（兼容 0.18.1 Worker `cwd` 覆写）：`metadata.multiRepoRepoAlias`（`metadata_alias`）→ `labels["paseo.multi-repo.repo-alias"]`（`label_alias`）→ `labels["multi-repo-alias"]`（legacy alias，映射至 `label_alias`）→ `metadata.multiRepoRepoId`（`metadata_repo_id`）→ `labels["paseo.multi-repo.repo-id"]`（`label_repo_id`）→ `realpath(agent.cwd)` 位于 `realpath(target.worktreePath)` 内（`cwd`）→ `realpath(metadata.multiRepoWorktreePath)` 位于 `realpath(target.worktreePath)` 内（`metadata_worktree`）。未绑定目标子仓的 `callerAgentId`（Lead 自身位于聚合根）自动豁免，避免自锁。
2. **活跃 Terminal 与人工确认语义**：调用 `paseo.terminals.list({ workspaceId })`，用 `realpathSafe` 归一化比对：终端启动 `cwd` **等于或位于 `realpath(target.worktreePath)` 子目录内**记入 `blockingTerminals`（一律硬阻断）；等于 `realpath(meta.rootDir)` 累计 `rootTerminalsCount`（UI 非阻断提醒）；若抛错则区分 `unsupported`（缺少 `workspaceTerminals`）与 `error`，设置 `terminalCheckVerified = (terminalCheckStatus === "ok")`，据此以 `detachSafeToRemove` 为条件分别计算 `canDetachClean` 与 `canDetachWithTerminalWarning`。人工 `detachRepo` 在 `withWorkspaceLock` 内复查终端状态：若 `terminalCheckStatus !== "ok"` 且 `!input.acknowledgeTerminalCheckWarning`，拒绝写入并返回错误码 **`[TERMINAL_CHECK_WARNING_REQUIRED]`**（附带最新 `terminalCheckStatus` 与 `terminalCheckMessage`，零文件/元数据写入）；前端弹窗展示该实际告警，经用户显式勾选/确认后携 `acknowledgeTerminalCheckWarning: true` 重新提交，锁内继续校验末仓、活跃会话、已知阻断终端与安全/`confirmAlias` 全部通过后方可执行。Agent 路径严禁接收 `acknowledgeTerminalCheckWarning`，遇到非 `ok` 一律 fail-closed 抛 `[TERMINAL_CHECK_UNAVAILABLE]`。
3. **双维度独立安全判定 `evaluateRepoDetachSafety(target)`**：`provisioner.ts:1173-1190` 现有 `evaluateRepoArchiveSafety` 在 `upstream` 可解析时短路，不会检测「已推送但领先 `baseBranch`」的提交。成员卸载新增/使用 `evaluateRepoDetachSafety(target)`：在复用 `evaluateRepoArchiveSafety(target)` 基础上，**独立核验**相对 `target.baseBranch` 的领先提交（依次校验 `refs/remotes/origin/${baseBranch}`、`refs/heads/${baseBranch}`、`baseBranch`，解析成功后执行 `git rev-list --count <baseRef>..HEAD` 记入 `aheadOfBaseCount`、`aheadOfBaseUnknown = false`；全部不可解析时 `aheadOfBaseCount = null`、`aheadOfBaseUnknown = true`；绝不因 `upstream` 可解析而短路）。计算 `detachSafeToRemove = safety.safeToRemove && (aheadOfBaseCount ?? 0) === 0 && !aheadOfBaseUnknown`。命中 `aheadOfBaseCount > 0` 或 `aheadOfBaseUnknown` 时，普通移除与 Agent 移除一律拒绝 `[REPO_NOT_CLEAN]` 并附具体原因（如「领先基准分支 `<baseBranch>` 存在 N 个本地提交」或基准不可解析）。
4. **冻结 `detachRepo` 锁内不可逆提交顺序（复用 `provisioner.ts:1455-1499` 安全序，严禁先删 worktree 后写元数据）**：
   1. 锁内全量复验（所有权、非末仓、活跃 Agent/终端与 `acknowledgeTerminalCheckWarning`、`evaluateRepoDetachSafety` / `force + confirmAlias`）；
   2. 构造含目标移除与新增 `serviceAuditLog` 条目的同一份 `nextMeta`；
   3. **先原子双写** `handle.setMetadata({ multiRepo: nextMeta })` 与 `writeMetaMirrorFile(meta.rootDir, nextMeta)`（任一失败立即回滚已写侧并中止，此时工作树与脏文件 100% 完好，零索引/事件变更）；
   4. 再执行 `git worktree remove`（强删带 `--force`，缺失则 prune）；若 `git worktree remove` 失败，**双向补偿回滚** `handle.setMetadata({ multiRepo: prevMeta })` 与 `writeMetaMirrorFile(meta.rootDir, prevMeta)`（零索引/事件变更）；
   5. 仅在前两步均成功后，更新 `MultiRepoIndex` → 发射 `TopologyChangedEvent` → 非致命发送 `notifications.send`。

### 4.2 1-repo 容器创建与侧栏适配（`DEC-MRS001-04`）

- **`create-workspace-model.ts`**：`single + local` 保持 `openWorkspace`；`single + branch-off` 与 `checkout-branch` 统一用 `suggestUniqueAlias(basename(repoRoot) || displayName, [])` 避开 `RESERVED_ROOT_FILENAMES` 后调 `createWorkspaceRpc` 建 1-repo 容器。选远端跟踪分支（如 `origin/feat-x`，不在 `localBranches`）时，拆解为 `baseBranch: "origin/feat-x"` + `branch: "feat-x"`，由 `createSingleWorktree` 自动执行 `git worktree add -b feat-x <path> refs/remotes/origin/feat-x`。
- **`MultiRepoSidebar.tsx` & `sidebar-model.ts`**：
  - `currentHostSingleDirs` 对 1-repo 容器传 `meta.repos[0].worktreePath`（回退 `repoRoot`）探测 Git；
  - `buildUnifiedSidebarModel` 对 1-repo 用 `meta.repos[0].worktreePath` 查 `gitProjectByScopedDir`、用 `meta.repos[0].projectId` 匹配项目分组；`splitMultiAndSingleWorkspaces` 同步按 `meta.repos.length >= 2` 分流；
  - `SingleWorkspaceRow` 分支读 `meta?.repos[0]?.branch ?? workspace.branch ?? "HEAD"`；1-repo 菜单提供「新增服务」，原生 Git 单仓（`meta === null && projectKind === "git"`）菜单提供「升级为多仓工作区」；
  - 顶层单一 `useSubscription(watchTopologySubscription, {})` 收到事件即失效 `MULTI_REPO_WORKSPACES_QUERY_KEY` 并清除对应 `gitProjectsCacheRef`。

### 4.3 存量单仓升级与自包含幂等 `server/handoff-bridge.ts`（`DEC-MRS001-05`）

1. **只读预检（`preUpgradeCheck` / `CONTRACT-MRS001-07`）**：弹窗打开及 `slug` 变更时调用。执行 `workspaces.ref(sourceWorkspaceId).refresh()`，非 `projectKind === "git"` 或已含 `multiRepo` 返回 `isUpgradable: false`；对原生 Git 单仓用 `git rev-parse --path-format=absolute --git-common-dir` 还原真实主仓 `repoRoot`、`git status --porcelain=v1 -z -uall` 统计 `isDirty`/`stagedCount`/`unstagedCount`/`untrackedCount`、读取当前 `HEAD` 与分支名，按非主干 `<branch>-multi` / 主干或 detached `feat/<slug>` 自动避让已有分支（`-2`..）生成 `suggestedSourceBranch`；分页拉取 `agents.list` 并按 `sourceWorkspaceId && !archivedAt && !background && !internal` 过滤，按无 `parentAgentId` 主会话优先、其次 `updatedAt` 降序返回 `candidateAgents[]` 与 `defaultSourceAgentId`。
2. **提交期锁内双权威复验（`upgradeSingleWorkspaceToMultiRepo`）**：在提交锁内**重新执行** `workspaces.ref(sourceWorkspaceId).refresh()`、`git status --porcelain=v1 -z -uall`（拦截预检后变脏 `[SOURCE_WORKSPACE_DIRTY]`，`git add` 仍属 staged 未提交改动继续拦截）、目标分支占用校验（`[BRANCH_ALREADY_EXISTS]`）及 `HEAD` 比对（若传入 `expectedHeadSha` 且与当前 `HEAD` 不一致，抛出 `[SOURCE_HEAD_CHANGED]` 要求用户刷新弹窗预览后再确认）。复验通过后基于当前 `HEAD` 执行 `git worktree add -b <sourceBranch> <path> <headSha>` 保留未推送 commit，建 `additionalRepos` 与新多仓工作区并写入 `meta.upgradedFrom`（含初始 `handoff` 对象；未启用或无候选会话记 `status: "skipped"`）。原单仓与旧会话全程只读保留（升级动作本身不修改、不归档、不写入原对象，不加应用级写锁）。
3. **自包含 Handoff、严格来源正向绑定与持久化幂等重试（`handoff-bridge.ts` & `retryUpgradeHandoff`）**：
   - 在独立 `try/catch` 内执行，绝不回滚新多仓；所有对 `meta.upgradedFrom.handoff` 的读写与重试均在 `withWorkspaceLock(targetWorkspaceId)` 保护下进行（长耗时网络调用可在持锁检视/写入状态后释放或序列化同一目标工作区重试，防并发双建 Lead）：
   - **首次提交来源正向绑定（`upgradeToMultiRepoRpc`）**：若 `handoff.enabled && handoff.sourceAgentId`，服务端在调用 `timeline.refetch` 之前**必须先** `agents.ref(sourceAgentId).refresh()` 并核验 `snapshot.workspaceId === sourceWorkspaceId && !snapshot.archivedAt && !snapshot.background && !snapshot.internal`；不合法/跨工作区归入 Handoff 独立容错边界（**保留已创建的新多仓**，零 `timeline.refetch`、零 `create`/`send`，返回 `handoff: { status: "failed", error: "[UPGRADE_SOURCE_MISMATCH] ..." }`，且**不把非法 `sourceAgentId` 持久化为可重试绑定**——`meta.upgradedFrom.sourceAgentId` 与 `meta.upgradedFrom.handoff.sourceAgentId` 均不写入该非法 ID）；
   - **重试来源严格命中（`retryUpgradeHandoffRpc`）**：在 `withWorkspaceLock(targetWorkspaceId)` 内**必须命中**已持久化的源绑定（`meta.upgradedFrom?.sourceWorkspaceId === input.sourceWorkspaceId && Boolean(meta.upgradedFrom?.handoff?.sourceAgentId) && meta.upgradedFrom.handoff.sourceAgentId === input.sourceAgentId && (!meta.upgradedFrom?.sourceAgentId || meta.upgradedFrom.sourceAgentId === input.sourceAgentId)`）；若顶层 `upgradedFrom.sourceAgentId` 已记录则也必须等于 `input.sourceAgentId`，源绑定缺失（如 `skipped`/无合法候选/首次选错未绑定）或顶层/嵌套任一字段冲突不匹配，一律拒 `[UPGRADE_SOURCE_MISMATCH]`（零 `timeline.refetch`、零 `create`/`send`）；
   - **已完成幂等**：若 `meta.upgradedFrom.handoff?.status === "succeeded"` 且 `targetAgentId` 存在，直接幂等返回已有 `targetAgentId`（零重复建 Lead、零重复投递）；
   - **半完成续传（`create` 成功但 `send` 失败/响应丢失）**：首次来源校验通过并准备发起前，持久化合法 `sourceAgentId`、稳定 `idempotencyKey`（`upgrade-handoff:${targetWorkspaceId}:${sourceAgentId}`）与 `messageId`（`crypto.randomUUID()`）；`agents.create` 返回 `targetAgentId` 后立即持久化写入 `meta.upgradedFrom.handoff.targetAgentId`。后续重试检测到 `handoff.targetAgentId` 已持久化时，**跳过 `agents.create`**，直接复用原 `targetAgentId` 与持久化 `messageId` 重发 `agents.ref(targetAgentId).send(summary, { messageId })`；
   - **精确 `thinkingOptionId` 降级**：① 复用已通过来源校验的 `agents.ref(sourceAgentId).refresh()` 快照继承 `provider/model/currentModeId/thinkingOptionId/options/title`；② 分页 `timeline.refetch`（尾部最多 500 条 + 截断时补头部 15 条）抽取消息/工具/todo，经 `redactSecrets` 脱敏并截断至 `<= 4096` UTF-8 字节；③ `workspaces.ref(newId).agents.create({ idempotencyKey, config, title, labels })` 写入兼容标签 `"context-handoff.from-agent"`、`"paseo.session-role": "main"`、`"paseo.multi-repo.upgraded-from-workspace"`，**仅当错误特征明确属于不支持 `thinkingOptionId`（如错误码/报错明确指明 `thinkingOptionId` 或 thinking 选项不被支持）时**，才剥离 `thinkingOptionId` 并用 `${idempotencyKey}-no-thinking` 降级重试，一般网络超时/连接错误绝不触发第二条 `create` 轨迹；④ 两步投递 `agents.ref(targetAgentId).send(summary, { messageId })`（失败同 `messageId` 重试 1 次），成功持久化 `status: "succeeded"`，失败持久化 `status: "failed"` + `lastError`；不归档、不写入旧会话。

### 4.4 前端状态清理与图标门禁（`DEC-MRS001-07`）

- `ui-store.ts` 新增 `cleanupDetachedRepoUiState(workspaceKey, removedRepoId, remainingRepoIds?)`：删 `collapsedMultiRepos["${workspaceKey}:${removedRepoId}"]`，若 `focusedRepoByWorkspace[workspaceKey] === removedRepoId` 则切至首剩余仓或删除键。
- `MultiRepoChangesPanel` 随 `summary.repos` 自动回退聚焦子仓并清空失效文件选区。
- `DetachRepoConfirmModal`、`UpgradeToMultiRepoModal` 仅使用 RN 基础组件、`theme.colors.*` 与 PascalCase Lucide `<Icon name="..." />`（如 `Trash2`、`AlertTriangle`、`ArrowUpRight`、`RefreshCw`、`Terminal`、`Bot`、`GitBranch`），严格通过 `tests/client-icons.test.ts`。

---

## 5. 兼容性矩阵、发布切片与回滚

| 维度 / 组合 | 行为与保障 | 验证方式（当前均为未验证） |
| --- | --- | --- |
| 旧 `MultiRepoMeta` → 新代码 | 缺 `serviceAuditLog` 自动补 `[]`，缺 `upgradedFrom`（及嵌套 `handoff`）为 `undefined`，零迁移无损读 | `tests/schema.test.ts` |
| 新 `MultiRepoMeta` → 旧代码回滚 | 旧版代码**只读**新 `MultiRepoMeta` 时 Zod 默认安全剥离未知键不报错；**已知回滚限制**：若回滚后旧版再次**写回** `MultiRepoMeta`，新字段 `serviceAuditLog` 与 `upgradedFrom`（含 `handoff` 溯源与幂等状态）将被剥离丢失 | `tests/schema.test.ts` 兼容用例 + 回滚限制登记 |
| 禁用 `context-handoff` 插件 | 自包含 `handoff-bridge.ts` 100% 独立运行；启用时标签天然互通 | `tests/handoff-bridge.test.ts` + E2E |
| 低版宿主（无 `workspaceTerminals`） | Agent fail-closed 拒 `[TERMINAL_CHECK_UNAVAILABLE]`；UI `terminalCheckVerified=false`、走 `canDetachWithTerminalWarning` 与 `[TERMINAL_CHECK_WARNING_REQUIRED]` 显式告警确认后携 `acknowledgeTerminalCheckWarning: true` 提交 | `tests/provisioner.test.ts` |

```mermaid
flowchart LR
    P0["前置门禁：收口 MSG-001/MRW-001 基线 (RISK-08)"] --> S1["切片1：shared 契约 + provisioner 安全/去重"]
    S1 --> S2["切片2：agent-bridge 3 工具 + watch_topology"]
    S2 --> S3["切片3：1-repo 向导/侧栏 + DetachModal + ui-store"]
    S3 --> S4["切片4：存量升级 + handoff-bridge + UpgradeModal"]
    S4 --> V["typecheck + 全量单测 + isolated 真浏览器 E2E"]
    V -->|异常| RB["按切片 git revert 回退（Meta v1 零破坏，原单仓只读完好）"]
```

---

## 6. Gate 4 可测性接缝与可观测性

| 模块 / 接缝 | 依赖注入 / 纯函数测试接缝 | 须靠真浏览器 E2E 补齐 |
| --- | --- | --- |
| `provisioner.ts` | `ProvisionerPaseoApi` mock `agents.list`（**不传 `statuses` 预筛**，严格执行入参过滤；分页/background/0.18.1 `cwd` 覆写/Lead 自调/`idle + activeTurn` vs `idle + null` 成对验证/翻页抛错 `[ACTIVE_AGENT_CHECK_UNAVAILABLE]`）、`terminals.list`（子仓/子目录/根/抛 unsupported/error/预检 `ok`→提交 `error` 触发 `[TERMINAL_CHECK_WARNING_REQUIRED]` 与 `acknowledgeTerminalCheckWarning: true` 确认重提）、`projects.list`、`workspaces.ref.refresh`；真实 tmp git + bare origin（已推送但领先 `baseBranch` 验证 `evaluateRepoDetachSafety` 独立核验 `aheadOfBaseCount`/`aheadOfBaseUnknown`/`detachSafeToRemove`）+ 软链 + linked worktree 夹具；强删事务分别注入 `setMetadata`/`writeMetaMirrorFile`/`git worktree remove` 失败验证脏文件完好与双向补偿回滚；覆盖 `preUpgradeCheck`、`expectedHeadSha` 漂移与 `retryUpgradeHandoff` 严格源绑定校验 | 宿主真实 `workspaceTerminals` 特性（`UNK-06`） |
| `agent-bridge.ts` | 注入 mock `notifications.send`（断言 nonce `key` 与失败不回滚）、`getSettings`、`paseo`，断言 `reload` 零调用、Worker 剥离、1-repo 扩容再缩容及 `detach` `.strict()` Schema 直接拒收多余 `force` 与 `acknowledgeTerminalCheckWarning` | 真实桌面通知展示（`UNK-06`） |
| `handoff-bridge.ts` | 注入 mock `refresh`（首次选错跨工作区/不合法会话拒 `[UPGRADE_SOURCE_MISMATCH]`、保留新多仓、零 `timeline.refetch`/零 `create`/`send` 且不持久化为可重试绑定；未绑定/冲突重试同拒且零副作用）、`timeline.refetch`（多页+敏感 token）、`create`（明确不支持 `thinkingOptionId` 降级 vs 一般网络错误不降级）、`send`（首调失败/丢响应后重试跳过 `create` 复用 `targetAgentId`/`messageId`，已成功直接幂等返回） | 禁用 `context-handoff` 完整跨工作区真链路 |
| `sidebar-model` / `create-workspace-model` / `ui-store` | 纯函数单测覆盖 1-repo 归组、远端分支拆解、`cleanupDetachedRepoUiState`；`client-icons.test.ts` 静态门禁 | 1→2 经 `watch_topology` 实时切视图（`UNK-07`）、强删别名弹窗与升级弹窗真浏览器交互 |

---

## 7. Gate 3 核查与评审记录

- [x] `01`/`02` 全部 `REQ-01..10`、`AC-01..10`、`IMP-01..16`、`RISK-01..08` 均已闭环映射至 `CONTRACT-MRS001-01..07,T1..T3` 与 `DEC-MRS001-01..08`。
- [x] 近似 C4 架构图、3 条核心时序图、精确 Schema/RPC/Tool 契约、核心算法、兼容矩阵、回滚限制与 Gate 4 测试接缝齐备。
- [x] `qa` 可测性审阅完成（`/tmp/opencode/mrs001-qa-input.md`；B1–B3 与建议级微调已全部闭环至 `v1.1`）。
- [x] 首轮独立只读 CR 阻塞项（`/tmp/opencode/mrs001-docs-cr-v1.1.md`：P1-01..05）与 `v1.2` 增量 CR（`/tmp/opencode/mrs001-docs-cr-v1.2.md`：P1-01/02/04/05 已关闭，仅余 P1-03 重试顶层 `upgradedFrom.sourceAgentId` 冲突校验缺口）已在 `v1.3` 定点闭环，与已批准的 [04-test-plan.md](04-test-plan.md) `v1.2`（`b92b3521` · TC-21）逐字对齐。
- [ ] 独立只读定向复核（`v1.3` P1-03）与 `led` 核验。

| 评审版本 / 基线 | 作者 | 评审人/独立性 | led 核验 | 日期 | 结论 | 审批指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01&02 v1.0` | `fe` | 待独立只读 CR | 待 `led` 核验 | `2026-11-30` | `Draft` | 待审批 |
| `v1.1` / `01&02 v1.1` | `fe` | `qa-codex-sol` 可测性审阅已闭环，待独立只读 CR | 待 `led` 核验 | `2026-11-30` | `InReview`（新增 `CONTRACT-07` `preUpgradeCheckRpc` + `expectedHeadSha`、拆分 `PreDetachCheckOutputSchema` 资格字段 + `.strict()` 拒 `force` + `[ACTIVE_AGENT_CHECK_UNAVAILABLE]`、持久化 `upgradedFrom.handoff` 幂等与 `[UPGRADE_SOURCE_MISMATCH]` + 精确 `thinkingOptionId` 降级、通知 nonce 与回滚限制） | `564cbae0` |
| `v1.1` 首轮 CR / `01 v1.1 (b7f1084e)` | `fe` | 独立只读 CR（非起草人/非 QA） | `led` 接收阻塞清单 | `2026-11-30` | `ChangesRequested`（`/tmp/opencode/mrs001-docs-cr-v1.1.md`：P1-01 领先 `baseBranch` 独立核验；P1-02 取消 `agents.list` `statuses` 预筛；P1-03 Handoff 首次与重试严格正向源绑定；P1-04 人工删除终端告警确认语义；P1-05 冻结强删先双写后移 worktree 事务序） | `564cbae0` |
| `v1.2` / `01 v1.1 (Approved · b7f1084e) & 02 v1.2 (Approved · afe7d2b4)` | `fe` | 独立增量 CR（非起草人/非 QA） | `led` 接收剩余缺口 | `2026-11-30` | `ChangesRequested`（`/tmp/opencode/mrs001-docs-cr-v1.2.md`：P1-01/02/04/05 均 `Closed`；仅余 `P1-03` 剩余缺口：`retryUpgradeHandoffRpc` 持锁来源校验谓词漏检已记录顶层 `meta.upgradedFrom.sourceAgentId` 冲突） | `433efc7b` |
| `v1.3` / `01 v1.1 (b7f1084e) & 02 v1.2 (afe7d2b4) & 04 v1.2 (b92b3521)` | `fe` | 待独立只读定向复核 | 待 `led` 核验 | `2026-11-30` | `InReview`（定点闭环 `P1-03` 剩余缺口：在 `DEC-MRS001-05`、时序 ③、`CONTRACT-MRS001-05`、错误码表与 `§4.3` 同步补齐顶层冲突校验 `&& (!meta.upgradedFrom?.sourceAgentId || meta.upgradedFrom.sourceAgentId === input.sourceAgentId)`，冲突一律拒 `[UPGRADE_SOURCE_MISMATCH]` 且零 `timeline.refetch`、零 `create`/`send`） | 待审批 |
