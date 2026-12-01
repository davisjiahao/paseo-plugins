# 05 · 实施工单索引（`MRS-001`）

> **基线锁定（Gate 1–4 全部 `Approved`，严禁改动以下四文档以确保 SHA-256 指纹零漂移）**：
> - [01 · 产品需求文档](01-prd.md) `v1.1`（`Approved` · SHA-256 `b7f1084e`）
> - [02 · 影响范围与风险分析](02-impact-analysis.md) `v1.2`（`Approved` · SHA-256 `afe7d2b4`）
> - [03 · 技术方案与服务契约](03-tech-spec.md) `v1.3`（`Approved` · SHA-256 `f1967ae0`）
> - [04 · 独立测试方案与用例设计](04-test-plan.md) `v1.2`（`Approved` · SHA-256 `b92b3521`）
>
> **前置硬门禁 `P0`（`RISK-MRS001-08` · 编码准入前提，2026-12-01 更新）**：
> - `MRP2-001`（`39f3610`，+20,557 行）已合入 `origin/main`；用户已锁定 **方案 B**：**先暂缓 `T1`**，待本地未提交的 `CreateSessionModal` 改动合并提交到 `origin/main` 后，再基于最新 `origin/main` 创建独立实施 worktree；严禁在旧 `main@2872701` 干净树上盲目分叉，亦严禁改动主目录中并行的 `MRA-001` 文档（`docs/specs/multi-repo-ai-workspace/`）；
> - 全部实施工单须在独立 git worktree（`create_workspace(isolation: "worktree")`）内以 `paseo-multi-repo/` 单仓单写者按依赖拓扑顺序推进；严禁触碰 `context-handoff/`、`session-dock/`、`beautiful-chat/`、`token-ledger/` 及已批准的 `01–04` 基线文档。
> - **`MRP2-001`（`39f3610`）基线衔接约束（不改动 `01–04` 已审批指纹，由 `T1`/`T3`/`T5` 落地）**：
>   1. **行号以符号定位为准**：`05-tickets.md` 中标注的旧行区间采集自 `62dae4d`，合入 `MRP2-001`（`39f3610`）与 `CreateSessionModal` 后，各实施票一律按最新 `origin/main` 实际符号定位；
>   2. **`T1` 复用双写原语并清理 `reviewedHashes`**：复用 `provisioner.ts` 既有的 `persistWorkspaceMetaWithRollback` 与 `verifyWorkspaceOwnership(..., { requireExistingRepoIds })`；`detachRepo` 构造 `nextMeta` 时须同步清理 `meta.reviewedHashes` 中所有以 `${target.id}:` 为前缀的条目（保留兄弟仓记录）；
>   3. **`T3` 同步清理 Phase 2 行级批注并按新版 Diff 面板适配**：`cleanupDetachedRepoUiState` 须同步移除 `reviewCommentsByWorkspace[workspaceKey]` 中 `comment.repoId === removedRepoId` 的条目（清空则删键、保留兄弟仓与其他工作区并兼容 `storageDegraded` / 未落盘批注合并逻辑），并基于新版 `MultiRepoChangesPanel.tsx`（3,823+ 行）核验移除聚焦仓后的焦点回退与选区清理。
>
> **通用实施纪律（适用于 `T1–T4` 全部实现票）**：
> 1. **单票上下文硬上限 `<= 100K`**：每张票独立编译、独立单测、独立提交，严禁越界扩写或合批成巨无霸工单；
> 2. **先规划再编码**：每张实现票动手前先运行 `writing-plans` 拟定细粒度任务清单，再严格遵循 **TDD（RED → GREEN → REFACTOR）**；
> 3. **逐行中文注释**：每一行新增或修改的业务/测试代码均须附中文注释，说明改动原因、业务背景与影响范围；
> 4. **证据与门禁分离**：实现票（`T1–T4`）仅交付 L1/L2 自测与静态检查证据，严禁越权宣称独立 QA 真浏览器 E2E 或独立 CR 通过；所有真浏览器 E2E 与双轴 CR 均由 `T5` 的独立角色闭环。

---

## 依赖拓扑

```mermaid
flowchart LR
    P0["P0: 收口或隔离 main 41+ 项并行改动并创建独立 worktree (RISK-MRS001-08)"]
    T1["T1: 服务端共享契约 + provisioner 核心安全与同源去重 (fe)"]
    T2["T2: Lead 代理 3 工具 + watch_topology 实时拓扑订阅 (fe)"]
    T3["T3: 1-repo 容器向导/侧栏 + 手动移除弹窗 + UI 状态清理 (fe)"]
    T4["T4: 存量原生单仓升级 + 自包含 handoff-bridge + 升级弹窗 (fe)"]
    T5A["T5-QA: 独立 QA 真浏览器 E2E 与全量回归 (qa-codex-sol)"]
    T5B["T5-CR: 独立双轴代码审查与收口 (reviewer-codex-astra)"]

    P0 --> T1
    T1 --> T2
    T1 --> T3
    T2 --> T3
    T1 --> T4
    T3 --> T4
    T2 --> T5A
    T3 --> T5A
    T4 --> T5A
    T5A --> T5B
```

> 依赖说明：`T1 → T2 → T3 → T4` 保持 `paseo-multi-repo/` 单仓单写者无文件写冲突顺序（`T2` 先落地 `watchTopologySubscription` 与 `agent-bridge`，`T3` 消费 `watchTopologySubscription` 并改造 `MultiRepoSidebar.tsx`，`T4` 在 `T3` 稳定的 `MultiRepoSidebar.tsx` 上增量挂载原生单仓升级入口并补全 `provisioner.ts`/`index.server.ts` 升级链路）；全部实现绿灯后进入 `T5` 独立 QA 与独立 CR。

---

## 前置门禁 P0：并行改动基线收口与独立 Worktree 就绪

- **Blocked by**: 用户先将主目录内本地 `CreateSessionModal`（10 文件）合入 `origin/main`（用户已于 `2026-12-01 10:14` 确认方案 B，暂缓启动 `T1`）
- **Blocks**: `T1`（及后续 `T2–T5`）
- **责任角色**: 用户（合入 `CreateSessionModal` 至 `origin/main`）+ `led`（复核主干与创建独立 worktree）
- **关联风险**: `RISK-MRS001-08`
- **退出判据**:
  1. 确认 `origin/main` 已包含 `MRP2-001`（`39f3610`）及本次待合入的 `CreateSessionModal` 提交（主目录并行 `MRA-001` 文档不受干扰）；
  2. 基于收敛后的最新 `origin/main` 为 `MRS-001` 创建独立实施 worktree，复制 `docs/specs/multi-repo-service-lifecycle/`（含本 `05-tickets.md` `v1.1`），记录基线 `HEAD` SHA 与 `git status --short` 干净证据，并验证 `01–04` 四文档 SHA-256 指纹未变（`01:b7f1084e` / `02:afe7d2b4` / `03:f1967ae0` / `04:b92b3521`）。

---

## Ticket T1：服务端共享契约 + `provisioner` 核心安全护栏与同源去重

- **Blocked by**: `P0`
- **Blocks**: `T2`, `T3`, `T4`
- **派发角色**: `[fe]`（`worker-agy-neon`）
- **预计上下文预算**: `~80K`（严格 `<= 100K`）
- **追溯锚点**:
  - **REQ**: `REQ-MRS001-01`, `REQ-MRS001-02`, `REQ-MRS001-03`, `REQ-MRS001-06`（安全护栏核心）
  - **AC**: `AC-MRS001-01`, `AC-MRS001-02`（服务端）, `AC-MRS001-03`（服务端）, `AC-MRS001-06`（核心校验基础）
  - **IMP**: `IMP-MRS001-01`, `IMP-MRS001-02`, `IMP-MRS001-03`（`preDetachCheckRpc` 与 `attach`/`detach` 接线）, `IMP-MRS001-04`, `IMP-MRS001-05`（去重/安全检测/预检/卸载事务）, `IMP-MRS001-16`（`schema`/`provisioner`/`git-engine-watcher` 单测）
  - **RISK**: `RISK-MRS001-02`（事件基座）, `RISK-MRS001-03`, `RISK-MRS001-04`, `RISK-MRS001-08`
  - **CONTRACT**: `CONTRACT-MRS001-01`, `CONTRACT-MRS001-02`, `CONTRACT-MRS001-03`, `CONTRACT-MRS001-04`, `CONTRACT-MRS001-06`（`TopologyChangedEvent` 定义）；以及 `CONTRACT-MRS001-05`, `CONTRACT-MRS001-07` 的共享 Schema 与独立具名 RPC 导出定义（服务端 handler 留给 `T4` 注册，避免 `shared/` 反复改动）
  - **DEC**: `DEC-MRS001-01`, `DEC-MRS001-03`（事件载荷与滚动 50 审计）, `DEC-MRS001-06`, `DEC-MRS001-08`
  - **TC**: `TC-MRS001-01`（attach RPC）, `TC-MRS001-02`, `TC-MRS001-04`（pre-detach/detach RPC）, `TC-MRS001-05`（Git 安全/RPC）, `TC-MRS001-06`（活跃 Agent/RPC）, `TC-MRS001-07`（普通移除终端告警/RPC）, `TC-MRS001-08`（强删终端告警与锁内复验/并发互删）, `TC-MRS001-13`（`MultiRepoIndex` 结构化拓扑事件与 `multiRepoContracts` 10 项不变）, `TC-MRS001-23`（Schema 新旧兼容与 50 条滚动截断）, `TC-MRS001-24`（同源并发 attach、强删先双写后删 worktree 三故障点双向补偿与 51 次滚动）
  - **DATA / MOCK**: `DATA-MRS001-01`, `DATA-MRS001-02`, `DATA-MRS001-03`, `DATA-MRS001-07` / `MOCK-MRS001-01`, `MOCK-MRS001-02`, `MOCK-MRS001-03`
- **目标文件与精确行区间**:
  - `paseo-multi-repo/shared/schema.ts`（`L72-82`, `L182-243` 及末尾追加）
  - `paseo-multi-repo/shared/rpc.ts`（`L52-86`, `L156-170`）
  - `paseo-multi-repo/server/multi-repo-index.ts`（`L161-184`）
  - `paseo-multi-repo/server/provisioner.ts`（`L102-126`, `L712-757`, `L1173-1190`, `L1333-1507`）
  - `paseo-multi-repo/index.server.ts`（`L118-182`：仅注册 `preDetachCheckRpc` 与同步 `attach`/`detach` 接线，不注册 Handoff/Upgrade RPC 与 `watch_topology`）
  - 测试文件：`paseo-multi-repo/tests/schema.test.ts`、`paseo-multi-repo/tests/provisioner.test.ts`（`L324-350` 及新增用例）、`paseo-multi-repo/tests/git-engine-watcher.test.ts`（`L481` 附近适配结构化拓扑事件）
- **核心改动点（先 `writing-plans`，严循 TDD RED→GREEN→REFACTOR 与逐行中文注释）**:
  1. **零宿主依赖共享契约（`shared/schema.ts` & `shared/rpc.ts`）**：
     - 严禁引入 `node:`/`react`；扩展 `MultiRepoMetaSchema`（保持 `version: 1`）向后兼容新增 `serviceAuditLog`（`default([])`、`MAX_SERVICE_AUDIT_LOG_ENTRIES = 50`）与 `upgradedFrom`（含可选嵌套 `UpgradedFromHandoffSchema`）；
     - 完整定义 `AttachRepoInputSchema`（增 `reason`）、`PreDetachCheckInput/OutputSchema`（含 `aheadOfBaseCount`/`aheadOfBaseUnknown`/`detachSafeToRemove`、`terminalCheckVerified`/`canDetachClean`/`canDetachWithTerminalWarning`/`canForceDetach`、`ActiveBlockingAgentSchema.status` 含 `active_turn`）、`DetachRepoInputSchema`（增 `reason`/`confirmAlias`/`acknowledgeTerminalCheckWarning: z.boolean().default(false)`）、`PreUpgradeCheck*`、`UpgradeToMultiRepo*`（含 `expectedHeadSha`）、`RetryUpgradeHandoff*`、`TopologyChangedEventSchema`；
     - `shared/rpc.ts` 保持 `multiRepoContracts` 为原 10 项不变，新增 5 个独立具名导出：`preDetachCheckRpc`、`preUpgradeCheckRpc`、`upgradeToMultiRepoRpc`、`retryUpgradeHandoffRpc`、`watchTopologySubscription`。
  2. **结构化拓扑事件（`server/multi-repo-index.ts`）**：
     - 扩展 `emitWorkspaceTopologyChanged` 发送 `TopologyChangedEvent`（`workspaceId`、`action`、`repoCount`、`updatedAt`），同步适配 `tests/git-engine-watcher.test.ts:481`。
  3. **`provisioner.ts` 核心去重、双维度安全核验、活跃资源与冻结卸载事务**：
     - `ProvisionerPaseoApi` 增可选 `agents`/`terminals`/`projects`；
     - **`attachRepo` 同源去重**：以 `realpathSafe` + `git rev-parse --path-format=absolute --git-common-dir` 双校验拦截主仓/软链/同源 linked worktree 重复挂载，抛 `[REPO_ALREADY_ATTACHED]` 并指出已挂 `alias`；审计条目按 `.slice(-50)` 滚动写入 `serviceAuditLog`；
     - **`evaluateRepoDetachSafety(target)` 双维度独立核验**：复用 `evaluateRepoArchiveSafety(target)` 后，**独立核验**相对 `target.baseBranch` 的领先提交（依次解析 `refs/remotes/origin/${baseBranch}` → `refs/heads/${baseBranch}` → `baseBranch` 并执行 `git rev-list --count <baseRef>..HEAD`，**绝不因 `upstream` 可解析而短路**），产出 `aheadOfBaseCount`/`aheadOfBaseUnknown`/`detachSafeToRemove`；命中 `aheadOfBaseCount > 0` 或 `aheadOfBaseUnknown` 均拒 `[REPO_NOT_CLEAN]` 并附原因；
     - **`inspectActiveRepoResources`（不传 `statuses` 预筛）**：分页调用 `paseo.agents.list({ filter: { includeArchived: false, includeBackground: true, includeInternal: true }, page: { limit: 100, cursor } })`（翻页任意失败 fail-closed 抛 `[ACTIVE_AGENT_CHECK_UNAVAILABLE]`），内存过滤 `running`/`initializing`/`Boolean(activeTurn)`（映射 `active_turn`），按 7 级优先级匹配目标子仓（兼容 0.18.1 `cwd` 覆写及 `labels["multi-repo-alias"] → "label_alias"`）并豁免未绑目标子仓的 `callerAgentId`；`terminals.list({ workspaceId })` 中启动 `cwd` 等于/位于 `realpath(target.worktreePath)` 子目录内入 `blockingTerminals`，等于 `realpath(meta.rootDir)` 累计 `rootTerminalsCount`，异常区分 `unsupported`/`error` 并计算 `terminalCheckVerified`；
     - **`preDetachCheck` & `detachRepo` 冻结提交序（衔接 `MRP2-001`）**：`preDetachCheck` 以 `detachSafeToRemove` 与 `terminalCheckStatus` 拆分 `canDetachClean`/`canDetachWithTerminalWarning`/`canForceDetach`；`detachRepo` 锁内全量复验（复用 `39f3610` 已落地的 `readWorkspaceMultiRepoMeta(..., { strictRefresh: true })` 与 `verifyWorkspaceOwnership(..., { requireExistingRepoIds: [target.id] })`；末仓 `[LAST_REPO_FORBIDDEN]`、活跃 Agent/枚举失败、子仓/子目录终端 `[ACTIVE_TERMINAL_BLOCKED]`、人工终端非 `ok` 未传 `acknowledgeTerminalCheckWarning: true` 拒 `[TERMINAL_CHECK_WARNING_REQUIRED]` 并附最新状态详情、Agent 终端非 `ok` 拒 `[TERMINAL_CHECK_UNAVAILABLE]`、非强删 `evaluateRepoDetachSafety` 拒 `[REPO_NOT_CLEAN]`、强删校验 `confirmAlias === target.alias` 否则 `[CONFIRM_ALIAS_MISMATCH]`）；**冻结复用双写提交序**：构造 `nextMeta` 时除移除目标子仓与追加 `serviceAuditLog` 外，**同步清理 `meta.reviewedHashes` 中全部 `${target.id}:*` 前缀条目（保留兄弟仓记录，确保 `metaFingerprint` 无残留）** → **先原子双写** `handle.setMetadata` + `writeMetaMirrorFile`（直接复用 `39f3610` `provisioner.ts:2023` 既有的 `persistWorkspaceMetaWithRollback`，任一失败回滚已写侧中止，worktree 与脏文件 100% 完好，零索引/事件）→ 再 `git worktree remove`（缺失则 prune；失败双向补偿回滚 `prevMeta` 至远端 metadata 与 `.multi-repo.json`，零索引/事件）→ 均成功后更新 `MultiRepoIndex` + 发射 `TopologyChangedEvent`；在 `tests/provisioner.test.ts` 补齐 `detachRepo` 清理 `${target.id}:*` 已阅映射且保留兄弟仓映射的单测断言。
- **本地验收命令**:
  ```bash
  cd <worktree>/paseo-multi-repo && npm run typecheck && node --import tsx --test tests/schema.test.ts tests/provisioner.test.ts tests/git-engine-watcher.test.ts
  ```
- **证据落盘路径**:
  - `/tmp/opencode/mrs001-runs/<runId>/t1-summary.md`（TDD 红绿记录、变更清单与实跑摘要）
  - `/tmp/opencode/mrs001-runs/<runId>/typecheck.log`、`node-test.tap`
  - 对应 `EVID-MRS001-{01,02,04,05,06,07,08,13,23,24}/`（L1/L2 单测证据）

---

## Ticket T2：Lead 代理 3 工具 + `watch_topology` 实时拓扑订阅

- **Blocked by**: `T1`
- **Blocks**: `T3`, `T5`
- **派发角色**: `[fe]`（`worker-agy-neon`）
- **预计上下文预算**: `~75K`（严格 `<= 100K`）
- **追溯锚点**:
  - **REQ**: `REQ-MRS001-04`, `REQ-MRS001-05`, `REQ-MRS001-06`, `REQ-MRS001-07`（1-repo Lead 工具注入与原地扩缩容服务端链路）
  - **AC**: `AC-MRS001-01`（Lead 入口）, `AC-MRS001-04`, `AC-MRS001-05`, `AC-MRS001-06`, `AC-MRS001-07`（Lead 侧）
  - **IMP**: `IMP-MRS001-03`（注册 `watchTopologySubscription` 与向 `registerAgentBridge` 注入 `notifications`/`readLatestSettings`）, `IMP-MRS001-06`, `IMP-MRS001-16`（`agent-bridge.test.ts` 与订阅单测）
  - **RISK**: `RISK-MRS001-02`, `RISK-MRS001-03`, `RISK-MRS001-04`, `RISK-MRS001-07`
  - **CONTRACT**: `CONTRACT-MRS001-06`, `CONTRACT-MRS001-T1`, `CONTRACT-MRS001-T2`, `CONTRACT-MRS001-T3`
  - **DEC**: `DEC-MRS001-01`（Agent 终端 fail-closed）, `DEC-MRS001-02`, `DEC-MRS001-03`, `DEC-MRS001-06`
  - **TC**: `TC-MRS001-01`（T2 入口）, `TC-MRS001-04`（T3 末仓）, `TC-MRS001-05`（T3 Git 安全）, `TC-MRS001-06`（T3 活跃 Agent）, `TC-MRS001-07`（T3 终端不可用）, `TC-MRS001-09`, `TC-MRS001-10`, `TC-MRS001-11`, `TC-MRS001-12`, `TC-MRS001-13`（具名 `watch_topology` 订阅与退订清理）, `TC-MRS001-24`（T2/T3 同毫秒 `randomUUID` 通知去重、发送失败写 `notice` 不回滚、Git 耗时 `< 2s` 与 `reload = 0`）
  - **DATA / MOCK**: `DATA-MRS001-01`, `DATA-MRS001-02`, `DATA-MRS001-03`, `DATA-MRS001-04` / `MOCK-MRS001-01`, `MOCK-MRS001-02`, `MOCK-MRS001-03`, `MOCK-MRS001-04`, `MOCK-MRS001-05`
- **目标文件与精确行区间**:
  - `paseo-multi-repo/server/agent-bridge.ts`（`L19-24`, `L256-271`, `L403-630`, `L769-777`）
  - `paseo-multi-repo/index.server.ts`（`L118-182`：注册 `watchTopologySubscription` 零 FS Watcher 订阅；向 `registerAgentBridge` 注入 `server.notifications` 与 `readLatestSettings`）
  - 测试文件：`paseo-multi-repo/tests/agent-bridge.test.ts`（覆盖权限矩阵、T1/T2/T3、`.strict()`、通知 nonce/失败容错、`reload = 0` 及 `watchTopologySubscription` 订阅/退订清理单测）
- **核心改动点（先 `writing-plans`，严循 TDD RED→GREEN→REFACTOR 与逐行中文注释）**:
  1. **权限边界与统一注入**：
     - `MULTI_REPO_TOOL_NAMES` 与 `leadTools` 统一加入 `multi_repo_list_projects`、`multi_repo_attach_service`、`multi_repo_detach_service`，对**全部容器 Lead（含 1-repo 容器）**统一注入；
     - Service Worker 严格剥离上述 3 工具（含历史配置预载工具剥离 + Tool dispatch 兜底拒绝），仅保留只读 `multi_repo_list`；原生单仓零注入；
     - 更新 `buildLeadInstruction` 提示拓扑以实时 `multi_repo_list` 为准，**全程严禁调用 `reload()`**。
  2. **3 个 Agent Tool 契约实现**：
     - **`multi_repo_list_projects`（`CONTRACT-MRS001-T1`）**：仅列 `paseo.projects.list()` 中 `projectKind === "git"` 项，探测 `defaultBranch`（及可选 `localBranches`/`remoteBranches`）并发上限严格 `<= 4`，按 `realpathSafe` + `--git-common-dir` 标注 `alreadyAttached` 与 `attachedAlias`；
     - **`multi_repo_attach_service`（`CONTRACT-MRS001-T2`）**：校验 `projectId` 属于当前 Host 已注册 `git` 项目（拒 `[PROJECT_NOT_REGISTERED]`）、必填 `reason(1..500)`；`baseBranch` 默认 `detectDefaultBranch`；`branch` 默认对齐当前工作区需求分支名（冲突自动追加后缀），禁止受保护主干（`defaultBranch`/`main`/`master`/`develop`/`release/*` 拒 `[PROTECTED_BRANCH_FORBIDDEN]`）及已存在本地分支（`[BRANCH_ALREADY_EXISTS]`）；返回 `added` + 最新全量 `repos[]` + `notice`；
     - **`multi_repo_detach_service`（`CONTRACT-MRS001-T3`）**：入参严格采用 `z.object({ repoAlias: SafeAliasSchema, reason: z.string().trim().min(1).max(500) }).strict()`，在真实 Tool 入口直接拒收多余 `force` 与 `acknowledgeTerminalCheckWarning`（handler 层保留 `[FORCE_FORBIDDEN_FOR_AGENT]` 双保险且固定 `force: false, acknowledgeTerminalCheckWarning: false`）；实时拦截末仓、活跃会话/枚举失败、子仓/子目录终端、终端能力非 `ok`（严格返 `[TERMINAL_CHECK_UNAVAILABLE]`）与 `evaluateRepoDetachSafety` 风险，返回结构化 `details`；成功返回最新 `repos[]` + `notice`。
  3. **非致命通知与 `watch_topology` 订阅**：
     - T2/T3 仅在主状态提交成功后调用 `server.notifications.send`，`key` 含 `crypto.randomUUID()` 防同毫秒/60s 去重、`data <= 1024` UTF-8 字节；通知发送失败仅记日志并写入返回 `notice`，**绝不回滚已提交变更**；业务拒绝零通知；
     - `index.server.ts` 注册 `watchTopologySubscription`，仅订阅 `MultiRepoIndex` 内存事件，退订即时释放 listener，零额外 FS Watcher。
- **本地验收命令**:
  ```bash
  cd <worktree>/paseo-multi-repo && npm run typecheck && node --import tsx --test tests/agent-bridge.test.ts tests/git-engine-watcher.test.ts
  ```
- **证据落盘路径**:
  - `/tmp/opencode/mrs001-runs/<runId>/t2-summary.md`（含 5 次 attach/detach Git 耗时 `< 2s` 基准样本与 `reload = 0` 断言）
  - `/tmp/opencode/mrs001-runs/<runId>/typecheck.log`、`node-test.tap`
  - 对应 `EVID-MRS001-{01,04,05,06,07,09,10,11,12,13,24}/`（L2 代理与订阅单测证据）

---

## Ticket T3：1-repo 容器向导/侧栏适配 + 手动移除弹窗 + UI 状态清理

- **Blocked by**: `T1`, `T2`
- **Blocks**: `T4`, `T5`
- **派发角色**: `[fe]`（`worker-agy-neon`）
- **预计上下文预算**: `~85K`（严格 `<= 100K`）
- **追溯锚点**:
  - **REQ**: `REQ-MRS001-01`（前端去重禁用）, `REQ-MRS001-02`, `REQ-MRS001-03`（UI 强删逃生舱与终端告警确认）, `REQ-MRS001-07`
  - **AC**: `AC-MRS001-01`（前端联动）, `AC-MRS001-02`, `AC-MRS001-03`（UI 交互）, `AC-MRS001-07`（向导与侧栏）
  - **IMP**: `IMP-MRS001-08`, `IMP-MRS001-09`（1-repo 适配、顶层 `watch_topology`、子仓移除入口与弹窗挂载；原生单仓升级入口留给 `T4`）, `IMP-MRS001-10`, `IMP-MRS001-11`, `IMP-MRS001-13`, `IMP-MRS001-14`, `IMP-MRS001-15`, `IMP-MRS001-16`（`create-workspace-flow`/`sidebar-model`/`ui-store`/`client-icons` 单测）
  - **RISK**: `RISK-MRS001-01`, `RISK-MRS001-02`, `RISK-MRS001-04`, `RISK-MRS001-08`
  - **CONTRACT**: `CONTRACT-MRS001-02`, `CONTRACT-MRS001-03`, `CONTRACT-MRS001-04`, `CONTRACT-MRS001-06`
  - **DEC**: `DEC-MRS001-03`（前端单订阅失效查询）, `DEC-MRS001-04`, `DEC-MRS001-06`（UI 强删与告警确认）, `DEC-MRS001-07`
  - **TC**: `TC-MRS001-03`, `TC-MRS001-07`（UI 预检竞态与普通移除终端告警确认逻辑）, `TC-MRS001-08`（UI 强删终端告警确认逻辑）, `TC-MRS001-15`（L1 模型单测：1-repo + 远端 `origin/feat-x` 拆解 + `local` 原生）, `TC-MRS001-23`（`client-icons.test.ts` 门禁）
  - **DATA / MOCK**: `DATA-MRS001-02`, `DATA-MRS001-04` / `MOCK-MRS001-07`
- **目标文件与精确行区间**:
  - `paseo-multi-repo/client/wizard/create-workspace-model.ts`（`L325-393`, `L622-704`）& `paseo-multi-repo/client/wizard/CreateWorkspaceScreen.tsx`
  - `paseo-multi-repo/client/sidebar/sidebar-model.ts`（`L185-236`, `L1275-1388`）
  - `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx`（`L528-980`, `L1202-1579`, `L1886-2050`, `L2850-2970`）
  - `paseo-multi-repo/client/wizard/AttachRepoModal.tsx`（`L56-102`, `L167-232`, `L330-378`）
  - `paseo-multi-repo/client/wizard/DetachRepoConfirmModal.tsx`（**新建**）
  - `paseo-multi-repo/client/store/ui-store.ts`（`L26-34`, `L280-392`）
  - `paseo-multi-repo/client/changes/MultiRepoChangesPanel.tsx`（`L595-680`：联动核查移除聚焦子仓时自动回退焦点并清理失效文件选区）
  - 测试文件：`paseo-multi-repo/tests/create-workspace-flow.test.ts`（`L120-250`, `L700-790`, `L908-970` 适配 1-repo 容器与远端 ref 拆解）、`paseo-multi-repo/tests/sidebar-model.test.ts`、`paseo-multi-repo/tests/ui-store.test.ts`、`paseo-multi-repo/tests/client-icons.test.ts`
- **核心改动点（先 `writing-plans`，严循 TDD RED→GREEN→REFACTOR 与逐行中文注释）**:
  1. **1-repo 容器向导（`create-workspace-model.ts` & `CreateWorkspaceScreen.tsx`）**：
     - 单仓 `local` 保持 `openWorkspace` 原生单仓不变；
     - 单仓 `branch-off` 与 `checkout-branch` 统一用 `suggestUniqueAlias(basename(repoRoot) || displayName, [])` 避开 `RESERVED_ROOT_FILENAMES` 走 `createWorkspaceRpc` 建 1-repo 容器；
     - 选中远端跟踪分支（如 `origin/feat-x`，不在 `localBranches`）时拆解为 `baseBranch: "origin/feat-x"` + 本地短 `branch: "feat-x"`；保留 MRW-001 极简表单体验。
  2. **侧栏 1-repo 归组与顶层实时拓扑订阅（`sidebar-model.ts` & `MultiRepoSidebar.tsx`）**：
     - `currentHostSingleDirs` 对 1-repo 容器传 `meta.repos[0].worktreePath`（回退 `repoRoot`）探测 Git；
     - `buildUnifiedSidebarModel` 用 `meta.repos[0].worktreePath` 查 `gitProjectByScopedDir` 并用 `meta.repos[0].projectId` 匹配项目分组；`splitMultiAndSingleWorkspaces` 按 `meta.repos.length >= 2` 分流；
     - `SingleWorkspaceRow` 分支读 `meta?.repos[0]?.branch ?? workspace.branch ?? "HEAD"`；1-repo 菜单提供「新增服务」；多仓子仓行与工作区菜单均提供「移除服务」入口；
     - 顶层挂载单一 `useSubscription(watchTopologySubscription, {})`，收到事件立即失效 `MULTI_REPO_WORKSPACES_QUERY_KEY` 并清除对应 `gitProjectsCacheRef`。
  3. **前端去重与移除确认弹窗（`AttachRepoModal.tsx` & `DetachRepoConfirmModal.tsx`）**：
     - `AttachRepoModal` 对归一化同源 `repoRoot` 禁用候选行并阻断重复提交；
     - 新建 `DetachRepoConfirmModal`：打开即调 `preDetachCheckRpc` 并做过期回包竞态校验（切换目标后旧预检响应不得覆盖新弹窗状态）；按 `aheadOfBaseCount`/`aheadOfBaseUnknown`/`detachSafeToRemove`、`terminalCheckVerified`/`canDetachClean`/`canDetachWithTerminalWarning`/`canForceDetach` 渲染全量安全指标、末仓引导「安全归档工作区」、活跃会话/子仓终端硬阻断与聚合根终端非阻断提醒；遇 `terminalCheckStatus !== "ok"` 或提交返回 `[TERMINAL_CHECK_WARNING_REQUIRED]` 时展示实际告警并要求显式勾选/确认后携 `acknowledgeTerminalCheckWarning: true` 提交；命中 `!detachSafeToRemove` 时须输入精确子仓 `alias` 解锁强删逃生舱；仅使用 RN 原语、`theme.colors.*` 与 PascalCase Lucide `<Icon />`。
  4. **局部 UI 状态清理（`ui-store.ts` & `MultiRepoChangesPanel.tsx`，衔接 `MRP2-001`）**：
     - 新增 `cleanupDetachedRepoUiState(workspaceKey, removedRepoId, remainingRepoIds?)`，除删除 `collapsedMultiRepos["${workspaceKey}:${removedRepoId}"]` 并将 `focusedRepoByWorkspace[workspaceKey]` 回退至首剩余仓或删键外，**同步清理 `reviewCommentsByWorkspace[workspaceKey]` 中所有 `comment.repoId === removedRepoId` 的行级 Review 批注条目**（若该工作区已无剩余批注则删除 `workspaceKey` 键；完整保留兄弟仓批注与其他工作区状态，并与 `39f3610` 的 `updateState` / `pendingCommentChanges` 降级写机制保持一致），严禁误伤其他工作区键；
     - 基于 `39f3610` 新版 `MultiRepoChangesPanel.tsx`（3,823+ 行，含 Phase 2 提交区与行级批注交互）核验移除聚焦子仓时自动切焦点、清空失效文件选区且不因已删仓批注/提交框残留抛错；在 `tests/ui-store.test.ts` 补齐已删仓批注清理与兄弟仓保留单测。
- **本地验收命令**:
  ```bash
  cd <worktree>/paseo-multi-repo && npm run typecheck && node --import tsx --test tests/create-workspace-flow.test.ts tests/sidebar-model.test.ts tests/ui-store.test.ts tests/client-icons.test.ts
  ```
- **证据落盘路径**:
  - `/tmp/opencode/mrs001-runs/<runId>/t3-summary.md`
  - `/tmp/opencode/mrs001-runs/<runId>/typecheck.log`、`node-test.tap`
  - 对应 `EVID-MRS001-{03,07,08,15,23}/`（L1 模型/状态/图标证据）

---

## Ticket T4：存量原生单仓升级 + 自包含 `handoff-bridge.ts` + 升级弹窗

- **Blocked by**: `T1`, `T3`
- **Blocks**: `T5`
- **派发角色**: `[fe]`（`worker-agy-neon`）
- **预计上下文预算**: `~90K`（严格 `<= 100K`）
- **追溯锚点**:
  - **REQ**: `REQ-MRS001-08`, `REQ-MRS001-09`, `REQ-MRS001-10`
  - **AC**: `AC-MRS001-08`, `AC-MRS001-09`, `AC-MRS001-10`
  - **IMP**: `IMP-MRS001-03`（注册 `preUpgradeCheckRpc`/`upgradeToMultiRepoRpc`/`retryUpgradeHandoffRpc`）, `IMP-MRS001-05`（升级三方法）, `IMP-MRS001-07`, `IMP-MRS001-09`（原生单仓升级入口与弹窗挂载）, `IMP-MRS001-12`, `IMP-MRS001-16`（新建 `handoff-bridge.test.ts` + 扩展 `provisioner.test.ts` + `client-icons.test.ts`）
  - **RISK**: `RISK-MRS001-05`, `RISK-MRS001-06`
  - **CONTRACT**: `CONTRACT-MRS001-01`（`upgradedFrom` & `handoff` 持久化读写）, `CONTRACT-MRS001-05`, `CONTRACT-MRS001-07`
  - **DEC**: `DEC-MRS001-05`, `DEC-MRS001-07`（图标门禁）
  - **TC**: `TC-MRS001-17`, `TC-MRS001-18`, `TC-MRS001-19`, `TC-MRS001-21`（L2 部分成功、严格源绑定与重建实例幂等并发重试）, `TC-MRS001-23`（图标静态门禁与 L1/L2 全量回归）
  - **DATA / MOCK**: `DATA-MRS001-05`, `DATA-MRS001-06` / `MOCK-MRS001-01`, `MOCK-MRS001-02`, `MOCK-MRS001-06`, `MOCK-MRS001-07`
- **目标文件与精确行区间**:
  - `paseo-multi-repo/server/handoff-bridge.ts`（**新建**）
  - `paseo-multi-repo/server/provisioner.ts`（追加 `preUpgradeCheck`、`upgradeSingleWorkspaceToMultiRepo`、`retryUpgradeHandoff`）
  - `paseo-multi-repo/index.server.ts`（`L118-182`：注册 `preUpgradeCheckRpc`、`upgradeToMultiRepoRpc`、`retryUpgradeHandoffRpc`）
  - `paseo-multi-repo/client/wizard/UpgradeToMultiRepoModal.tsx`（**新建**）
  - `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx`（在 `T3` 稳定基线上增量挂载原生单仓 `meta === null && projectKind === "git"` 菜单项「升级为多仓工作区」与 `UpgradeToMultiRepoModal`）
  - 测试文件：`paseo-multi-repo/tests/handoff-bridge.test.ts`（**新建**）、`paseo-multi-repo/tests/provisioner.test.ts`（追加升级预检/linked worktree/脏仓/`HEAD` 漂移/重试源校验用例）、`paseo-multi-repo/tests/client-icons.test.ts`
- **核心改动点（先 `writing-plans`，严循 TDD RED→GREEN→REFACTOR 与逐行中文注释）**:
  1. **自包含跨工作区 Handoff（`server/handoff-bridge.ts`，严禁强依赖或修改 `context-handoff/`）**：
     - **首次来源正向校验**：调用 `timeline.refetch` 前必先 `agents.ref(sourceAgentId).refresh()` 核验 `snapshot.workspaceId === sourceWorkspaceId && !snapshot.archivedAt && !snapshot.background && !snapshot.internal`；不合法/跨工作区归入独立容错边界（**保留已建新多仓**，零 `timeline.refetch`、零 `create`/`send`，返回 `{ status: "failed", error: "[UPGRADE_SOURCE_MISMATCH] ..." }`，且**严禁将非法 ID 写入 `meta.upgradedFrom.sourceAgentId` 或 `meta.upgradedFrom.handoff.sourceAgentId`**）；
     - **摘要抽取与脱敏**：分页拉取 `timeline.refetch`（尾部最多 500 条 + 截断时补头部 15 条，处理页边界重叠），经 `redactSecrets` 脱敏并截断至 `<= 4096` UTF-8 字节；
     - **持久化幂等与精确降级**：首次校验通过后持久化合法 `sourceAgentId`、稳定 `idempotencyKey = upgrade-handoff:${targetWorkspaceId}:${sourceAgentId}` 与 `messageId = crypto.randomUUID()`；`workspaces.ref(newId).agents.create` 写入兼容标签 `"context-handoff.from-agent"`、`"paseo.session-role": "main"`、`"paseo.multi-repo.upgraded-from-workspace"`；**仅当报错明确指明不支持 `thinkingOptionId` 时**才剥离并以 `${idempotencyKey}-no-thinking` 降级，一般超时/连接错误绝不触发第二条 `create`；`create` 成功后立即持久化 `targetAgentId`，再两步投递 `agents.ref(targetAgentId).send(summary, { messageId })`（失败同 `messageId` 重试 1 次）；成功写 `status: "succeeded"`，失败写 `status: "failed"` + `lastError`；不归档、不写入旧会话。
  2. **升级预检、两阶段提交与幂等重试（`server/provisioner.ts` & `index.server.ts`）**：
     - **`preUpgradeCheck`**：非 `projectKind === "git"` 或已含 `multiRepo` 返 `isUpgradable: false`；以 `git rev-parse --path-format=absolute --git-common-dir` 还原真实主仓 `repoRoot`；`git status --porcelain=v1 -z -uall` 统计 `isDirty`/`stagedCount`/`unstagedCount`/`untrackedCount`；非主干非 detached 建议 `<branch>-multi`，主干或 detached 建议 `feat/<slug>`（省略 `slug` 按目录名推导），遇已有分支自动追加 `-2`..；分页拉取 `agents.list` 按 `sourceWorkspaceId && !archivedAt && !background && !internal` 筛选、无 `parentAgentId` 主会话优先次按 `updatedAt` 降序排序，`defaultSourceAgentId` 取首项；
     - **`upgradeSingleWorkspaceToMultiRepo`**：锁内重新执行 `workspaces.ref(sourceWorkspaceId).refresh()`、`git status`（脏仓拒 `[SOURCE_WORKSPACE_DIRTY]`，含仅 `git add`）、目标分支占用（`[BRANCH_ALREADY_EXISTS]`）与 `expectedHeadSha` 比对（漂移拒 `[SOURCE_HEAD_CHANGED]`）；基于当前 `HEAD` 建 `<sourceBranch>`（保留未推送 commit）与 `additionalRepos` 新多仓并写入 `upgradedFrom`（原单仓与旧会话全程只读保留）；在独立 `try/catch` 内执行 Handoff 绝不回滚新多仓；
     - **`retryUpgradeHandoff`**：在 `withWorkspaceLock(targetWorkspaceId)` 内强制校验顶层/嵌套双一致谓词：`meta.upgradedFrom?.sourceWorkspaceId === input.sourceWorkspaceId && Boolean(meta.upgradedFrom?.handoff?.sourceAgentId) && meta.upgradedFrom.handoff.sourceAgentId === input.sourceAgentId && (!meta.upgradedFrom?.sourceAgentId || meta.upgradedFrom.sourceAgentId === input.sourceAgentId)`（缺失、顶层冲突或任一不匹配一律拒 `[UPGRADE_SOURCE_MISMATCH]` 且零 `timeline.refetch`/零 `create`/`send`）；已 `succeeded` 直接幂等返回原 `targetAgentId`；已有 `targetAgentId` 跳过 `create` 复用持久化 `messageId` 重发 `send`；无 `targetAgentId` 复用稳定 `idempotencyKey`。
  3. **升级弹窗与原生单仓菜单入口（`UpgradeToMultiRepoModal.tsx` & `MultiRepoSidebar.tsx`）**：
     - 打开及 `slug` 变更调用 `preUpgradeCheckRpc`（含过期请求竞态防护）；脏仓阻断并提示先提交或 `git stash` 暂存；支持选择追加服务、编辑分支、勾选/选择候选活跃会话；提交透传 `expectedHeadSha`（`[SOURCE_HEAD_CHANGED]` 提示刷新再确认）；Handoff 失败时保留新多仓并展示「重试移交」与「直接进入新多仓」按钮；仅使用 RN 原语、`theme.colors.*` 与 PascalCase Lucide `<Icon />`。
- **本地验收命令**:
  ```bash
  cd <worktree>/paseo-multi-repo && npm run typecheck && node --import tsx --test tests/handoff-bridge.test.ts tests/provisioner.test.ts tests/client-icons.test.ts && npm test
  ```
- **证据落盘路径**:
  - `/tmp/opencode/mrs001-runs/<runId>/t4-summary.md`
  - `/tmp/opencode/mrs001-runs/<runId>/typecheck.log`、`node-test.tap`
  - 对应 `EVID-MRS001-{17,18,19,21,23}/`（L1/L2 升级与 Handoff 证据）

---

## Ticket T5：独立 QA 真浏览器 E2E + 全量回归 + 独立双轴 CR 收口

- **Blocked by**: `T1`, `T2`, `T3`, `T4`
- **Blocks**: None（最终发布与合入准出）
- **派发角色（严格角色独立，拆两段顺序执行）**:
  - **Phase A · 独立 QA 验收**：`[qa]`（`qa-codex-sol`，`--mode full-access`，严禁改动生产源码，严禁删除 worktree/宿主工作区或未提交代码）
  - **Phase B · 独立代码双轴 CR**：`[cr]`（`reviewer-codex-astra`，`--mode auto-review`，只读，独立于 `T1–T4` 实现与 Phase A QA）
- **预计上下文预算**: Phase A `~90K`（`<= 100K`）；Phase B `~60K`（`<= 100K`）
- **追溯锚点**:
  - **REQ**: `REQ-MRS001-01..10`（全量端到端验收）
  - **AC**: `AC-MRS001-01..10`（全量端到端验收）
  - **IMP**: `IMP-MRS001-16`（新增/更新 E2E 与全量回归）
  - **RISK / UNK**: `RISK-MRS001-01..08`；**实跑关闭残余未验项 `UNK-MRS001-06`（真实宿主 `features.workspaceTerminals` + 桌面通知展示）与 `UNK-MRS001-07`（真浏览器 1-repo→2-repo `watch_topology` 实时切视图与焦点保持）**
  - **CONTRACT / DEC**: `CONTRACT-MRS001-01..07`, `CONTRACT-MRS001-T1..T3` / `DEC-MRS001-01..08`
  - **TC**: `TC-MRS001-14`, `TC-MRS001-15`（L3）, `TC-MRS001-16`, `TC-MRS001-20`, `TC-MRS001-21`（L3）, `TC-MRS001-22`, `TC-MRS001-23`（旧资产隔离读态/写回回滚限制 + MRW/MSG/一期 Case 1–5 回归）, `TC-MRS001-25`（runner 中断与按 manifest 恢复清理）+ 全量复核 `TC-MRS001-01..25`
  - **DATA / MOCK**: `DATA-MRS001-01..07` / `MOCK-MRS001-08`（仅用于 TC-16/21 受控 provider 驱动并保留真实无故障对照）
- **目标文件与审查范围**:
  - `paseo-multi-repo/tests/e2e/mrs001-cases.mjs`（**新建**：实现并执行 `TC-MRS001-14, 15, 16, 20, 21, 22, 23, 25`，支持 `MRS_RUN_ID`/`MRS_CASE`/`MRS_EVIDENCE_DIR` 与 manifest 断点清理恢复）
  - `paseo-multi-repo/tests/e2e/mrw001-cases.mjs`（更新隔离 worktree 单仓走 1-repo 容器的断言差异，保持 `local` 原生单仓回归）
  - `paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs`（接入 `mrs001-cases.mjs`，并全量回归 `msg001-cases.mjs`、`mrp2001-cases.mjs` 及一期 Case 1–5；`npm test` 须覆盖 `MRP2-001` 既有单测无回归）
  - **Phase B（独立双轴 CR）**：对照已批准 `01–04` 基线与全量 `git diff`，沿 **Standards + Spec** 双轴独立审查；仅收敛真正阻塞的 P0/P1，发现问题回派 `[fe]` 修复后最多执行 1 次**增量 CR**（严禁多轮全量重复 CR）。
- **验收命令（Phase A 须循 `e2e` 技能 + 真实 Chrome/Playwright + `--isolated` daemon，单执行者）**:
  ```bash
  cd <worktree>/paseo-multi-repo && npm run typecheck && npm test && node --import tsx --test tests/client-icons.test.ts && MRS_RUN_ID=<runId> MRS_EVIDENCE_DIR=/tmp/opencode/mrs001-runs/<runId> node tests/e2e/paseo-multi-repo.e2e.mjs --isolated
  ```
- **证据落盘路径**:
  - 运行总账：`/tmp/opencode/mrs001-runs/<runId>/{run.json,manifest.json,typecheck.log,node-test.tap,cleanup.json}`
  - 逐例证据：`/tmp/opencode/mrs001-runs/<runId>/EVID-MRS001-01..25/{case.json,git-before.txt,git-after.txt,calls.json}` 及 L3 专属 `{browser.json,trace.zip,ws.ndjson,desktop.png}`（含 `UNK-MRS001-06`/`07` 实测关闭结论）
  - 独立 CR 报告：`/tmp/opencode/mrs001-code-cr.md`（若触发增量复审，另记 `/tmp/opencode/mrs001-code-cr-inc.md`）

---

## 全量 25 TC（`TC-MRS001-01..25`）覆盖对账表

> 对账口径：每个 `TC-MRS001-01..25`、`REQ-MRS001-01..10`、`AC-MRS001-01..10` 与 `CONTRACT-MRS001-01..07,T1..T3` 均至少归属 1 张实施/验收工单，**0 遗漏**；当前全量 TC 执行态均为 `未执行`。

| TC ID | 分层 / 核心场景 | 归属工单（实现 / 验收） | 覆盖 REQ / AC | 覆盖 CONTRACT / DEC | DATA / MOCK | 证据目录 |
| --- | --- | --- | --- | --- | --- | --- |
| `TC-MRS001-01` | L2 同源 `repoRoot`（实路径/软链/linked）attach 去重（人工 + Lead） | `T1`（RPC）+ `T2`（T2）→ `T5` 复核 | `REQ-01,05` / `AC-01,05` | `CONTRACT-02,T2` / `DEC-06` | `D01` / `M01,04` | `EVID-MRS001-01` |
| `TC-MRS001-02` | L2 `attachRepo` 合法分支/冲突分支/非法与重复 alias/写失败回滚 | `T1` → `T5` 复核 | `REQ-01` / `AC-01` | `CONTRACT-02` / `DEC-06` | `D01` / `M01` | `EVID-MRS001-02` |
| `TC-MRS001-03` | L1 UI Store 清理聚焦/折叠/选区与旧预检响应竞态防护 | `T3` → `T5` 复核 | `REQ-02,07` / `AC-02,07` | `CONTRACT-03,04,06` / `DEC-07` | `D02,04` / `M07` | `EVID-MRS001-03` |
| `TC-MRS001-04` | L2 仅剩末仓预检/普通删/强删/Lead 卸载一律 `LAST_REPO_FORBIDDEN` | `T1`（RPC）+ `T2`（T3）→ `T5` 复核 | `REQ-02,03,06` / `AC-02,03,06` | `CONTRACT-03,04,T3` / `DEC-06` | `D02` / `M01–03` | `EVID-MRS001-04` |
| `TC-MRS001-05` | L2 `evaluateRepoDetachSafety` 全变体（含已推送领先 `baseBranch`）与强删 `confirmAlias` | `T1`（RPC）+ `T2`（T3）→ `T5` 复核 | `REQ-03,06` / `AC-03,06` | `CONTRACT-03,04,T3` / `DEC-06` | `D02` / `M01–03` | `EVID-MRS001-05` |
| `TC-MRS001-06` | L2 `inspectActiveRepoResources` 不传 `statuses`、7 级归属、`idle+activeTurn` 与翻页失败 | `T1`（RPC）+ `T2`（T3）→ `T5` 复核 | `REQ-03,06` / `AC-03,06` | `CONTRACT-03,04,T3` / `DEC-01` | `D03` / `M01–03` | `EVID-MRS001-06` |
| `TC-MRS001-07` | L1/L2 子仓/子目录/根终端判定、普通移除 `[TERMINAL_CHECK_WARNING_REQUIRED]` 与 T3 `[TERMINAL_CHECK_UNAVAILABLE]` | `T1`（RPC）+ `T2`（T3）+ `T3`（UI 确认）→ `T5` 复核 | `REQ-03,06` / `AC-03,06` | `CONTRACT-03,04,T3` / `DEC-01` | `D02,03` / `M01–03,07` | `EVID-MRS001-07` |
| `TC-MRS001-08` | L1/L2 强删终端告警确认、预检后变脏/启 Worker 锁内复验与并发互删 | `T1`（RPC）+ `T3`（UI 确认）→ `T5` 复核 | `REQ-02,03` / `AC-02,03` | `CONTRACT-03,04` / `DEC-01,06` | `D02,03` / `M01–03,07` | `EVID-MRS001-08` |
| `TC-MRS001-09` | L1/L2 Agent 工具权限隔离（1-repo/多仓 Lead、Worker 剥离、原生单仓零注入） | `T2` → `T5` 复核 | `REQ-04,07,08` / `AC-04,07,08` | `CONTRACT-T1..T3` / `DEC-02` | `D01,03` / `M01,04` | `EVID-MRS001-09` |
| `TC-MRS001-10` | L2 `multi_repo_list_projects` 已注册 Git 发现、同源标注与并发 `<= 4` | `T2` → `T5` 复核 | `REQ-05` / `AC-05` | `CONTRACT-T1` / `DEC-02` | `D01` / `M04` | `EVID-MRS001-10` |
| `TC-MRS001-11` | L2 `multi_repo_attach_service` 白名单/主干禁检/分支对齐/索引同步/审计通知 | `T2` → `T5` 复核 | `REQ-05` / `AC-05` | `CONTRACT-01,02,06,T2` / `DEC-02,03` | `D01` / `M01,04,05` | `EVID-MRS001-11` |
| `TC-MRS001-12` | L1/L2 `multi_repo_detach_service` `.strict()` 拒 `force`/告警字段、handler 双保险与 `reload = 0` | `T2` → `T5` 复核 | `REQ-04,06` / `AC-04,06` | `CONTRACT-01,04,06,T3` / `DEC-02,06` | `D02,03` / `M01–03,05` | `EVID-MRS001-12` |
| `TC-MRS001-13` | L1/L2 `watch_topology` 全动作推送、`multiRepoContracts` 10 项不变、退订清理与零额外 Watcher | `T1`（Index）+ `T2`（Sub）→ `T5` 复核 | `REQ-05,06,07` / `AC-05,06,07` | `CONTRACT-06` / `DEC-03` | `D01,04` / `M01` | `EVID-MRS001-13` |
| `TC-MRS001-14` | L3 真浏览器 1-repo 手动新增服务与双仓手动移除（干净/强删/活跃 Worker/末仓） | `T5`（依赖 `T1,T2,T3`） | `REQ-02,03` / `AC-02,03` | `CONTRACT-02,03,04` / `DEC-06,07` | `D02–04` / 真实 | `EVID-MRS001-14` |
| `TC-MRS001-15` | L1/L3 新建向导 1-repo 容器、远端 `origin/feat-x` 拆解、归组/分支显示与 `local` 原生对照 | `T3`（L1）+ `T5`（L3） | `REQ-07` / `AC-07` | `DEC-04` | `D04` / 真实 | `EVID-MRS001-15` |
| `TC-MRS001-16` | L3 真浏览器 Lead 同回合 1→2→1（末仓拒→扩容切多仓→缩容回单仓，关闭 `UNK-07`） | `T5`（依赖 `T1,T2,T3`） | `REQ-04..07` / `AC-04..07` | `CONTRACT-06,T1..T3` / `DEC-02,03,04` | `D04` / `M08` | `EVID-MRS001-16` |
| `TC-MRS001-17` | L2 升级预检、脏仓/`HEAD` 漂移、候选排序与首次 Handoff `refresh` 正向校验不绑定非法 ID | `T4` → `T5` 复核 | `REQ-08,10` / `AC-08,10` | `CONTRACT-05,07` / `DEC-05` | `D05,06` / `M01,02,06` | `EVID-MRS001-17` |
| `TC-MRS001-18` | L2 linked worktree `--git-common-dir` 还原、建议分支避让、分支占用锁内复验与保留未推送提交 | `T4` → `T5` 复核 | `REQ-08,09` / `AC-08,09` | `CONTRACT-01,05,07` / `DEC-05` | `D05` / `M01` | `EVID-MRS001-18` |
| `TC-MRS001-19` | L2 Handoff `thinkingOptionId` 精确降级、500/15 脱敏 `<= 4KB`、两步 `send(messageId)` 与兼容标签 | `T4` → `T5` 复核 | `REQ-10` / `AC-10` | `CONTRACT-01,05` / `DEC-05` | `D05,06` / `M01,06` | `EVID-MRS001-19` |
| `TC-MRS001-20` | L3 真浏览器禁用 `context-handoff` 完整存量升级、预检/漂移刷新与独立 Handoff | `T5`（依赖 `T4`） | `REQ-08..10` / `AC-08..10` | `CONTRACT-01,05,07` / `DEC-05` | `D05,06` / 真实 | `EVID-MRS001-20` |
| `TC-MRS001-21` | L2/L3 升级部分成功、重试顶层/嵌套双校验 `[UPGRADE_SOURCE_MISMATCH]` 与重建实例幂等并发重试 | `T4`（L2）+ `T5`（L3） | `REQ-10` / `AC-10` | `CONTRACT-01,05` / `DEC-05` | `D05,06` / `M01,06,08` | `EVID-MRS001-21` |
| `TC-MRS001-22` | L3 真实宿主 `workspaceTerminals` 特性与桌面通知展示/点击跳转（关闭 `UNK-06`） | `T5`（依赖 `T1,T2,T3`） | `REQ-03,05,06` / `AC-03,05,06` | `CONTRACT-03,04,T2,T3` / `DEC-01,03` | `D02–04` / `M08` 仅驱动 | `EVID-MRS001-22` |
| `TC-MRS001-23` | L1/L3 `Meta v1` 新旧兼容、旧版写回回滚限制、MRW/MSG/一期 Case 1–5 与图标门禁回归 | `T1`（Schema）+ `T3`/`T4`（图标）+ `T5`（L3 回归） | `REQ-07,10` + 兼容/回滚 | `CONTRACT-01` / `DEC-07,08` | `D04,07` / 真实 | `EVID-MRS001-23` |
| `TC-MRS001-24` | L2 并发 attach、强删先双写后删 worktree 双向补偿、51 次滚动截断、同毫秒通知 nonce/容错与 `< 2s` | `T1`（事务/滚动）+ `T2`（通知/性能）→ `T5` 复核 | `REQ-01,05,06` / `AC-01,05,06` | `CONTRACT-01,02,04,06,T2,T3` / `DEC-03,06` | `D01,02,07` / `M01–03,05` | `EVID-MRS001-24` |
| `TC-MRS001-25` | L3 E2E runner 中断按 manifest 恢复清理、停 daemon 回环拒连与端口/路径核销 | `T5` | 跨条件环境与清理门禁 | — | `D04` / 真实 | `EVID-MRS001-25` |

### 维度覆盖完备性核对

| 核对维度 | 规格全集 | 覆盖情况 |
| --- | --- | --- |
| 需求条目 | `REQ-MRS001-01..10`（10/10） | 100% 覆盖：`T1(01,02,03,06)`、`T2(04,05,06,07)`、`T3(01,02,03,07)`、`T4(08,09,10)`、`T5(01..10)` |
| 验收标准 | `AC-MRS001-01..10`（10/10） | 100% 覆盖：每条 AC 均绑定 L1/L2 单测与/或 L3 真浏览器 E2E |
| 服务与工具契约 | `CONTRACT-MRS001-01..07` + `T1..T3`（10/10） | 100% 覆盖：`01..07` 共享定义在 `T1`，`06/T1..T3` 服务端在 `T2`，`02/03/04/06` 前端在 `T3`，`01/05/07` 升级与 Handoff 在 `T4` |
| 测试用例 | `TC-MRS001-01..25`（25/25） | 100% 覆盖，0 遗漏，每例绑定精确 `DATA`/`MOCK` 与 `EVID-MRS001-nn` |
| 风险与未验项 | `RISK-MRS001-01..08` + `UNK-MRS001-06,07` | `RISK-08` 绑定 `P0`；`RISK-01..07` 绑定 `T1–T4` 实施与单测；`UNK-06,07` 由 `T5` 实跑关闭 |
