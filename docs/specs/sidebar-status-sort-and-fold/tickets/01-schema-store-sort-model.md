# Ticket 01 · Schema、Store 迁移、状态排序模型与折叠纯函数（SSF-001）

- **归属服务 / 工作区**：`paseo-multi-repo` · `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold`（分支 `feat/sidebar-status-sort-fold`）
- **依赖 / 阻塞边**：无前置阻塞（阻塞 Ticket 02、Ticket 03）
- **追溯基线（`v1.3 Approved`）**：
  - `01-prd.md`：`REQ-01..04,07`、`AC-01..05,08,09,11`
  - `02-impact-analysis.md`：`IMP-01..03`、`RISK-01..05,07`
  - `03-tech-spec.md`：`CONTRACT-01..04`、`DEC-01..04`、§3.2、§4.2、§4.3
  - `04-test-plan.md`：`TC-01..07`、`TC-08`（纯模型部分）、`TC-10`（Store/Device 隔离部分）

## 目标文件与精确改动点（每行代码改动加中文注释）
1. **`paseo-multi-repo/shared/schema.ts`（L472-508）**：
   - `SidebarSortModeSchema` 扩为严格 5 档枚举 `z.enum(["status", "default", "recent_activity", "newest", "name"])`。
   - `SidebarSortSettingsSchema` 使用 `z.preprocess((v) => (SidebarSortModeSchema.safeParse(v).success ? v : "status"), SidebarSortModeSchema).default("status")`，确保 Native 读到未知/损坏值时恢复 `"status"` 维持 `ready` 而非进入 `invalid` 锁死。
   - **严禁**修改 `UiDeviceSettingsSchema`（保持 11 字段不变）。
2. **`paseo-multi-repo/client/settings/sidebar-sort-submit.ts`（L1-58）**：
   - `SIDEBAR_SORT_OPTIONS` 扩为 5 项且 `{ value: "status", label: "按状态", description: "按待审批 / 报错 / 运行中 / 待查看 / 空闲排序，同状态按最近活跃倒序" }` 置顶于 index 0。
   - `getSidebarSortLabel` 兜底回退 `"按状态"`。
   - 新增纯辅助接缝 `resolveNativeSortMode(settings)` 与 `syncNativeSortSettings(settings, setMode)` 供 `NativeSidebarSortSection` 与 `NativeSidebarSortSync` 共用与单测。
3. **`paseo-multi-repo/client/store/ui-store.ts`（L114,139,180-185,336-368,451-458,768-782,1252-1293,1740-1746）**：
   - `createEmptyState()` 默认 `sidebarSortMode: "status"`、`sidebarSortDefaultMigrated: true`。
   - `sanitizeState(raw)`：未带 `sidebarSortDefaultMigrated: true` 且读到 `"default"`（或缺失/非法值）时内存归一为 `status` + `true`（冷读零写盘）；历史 `"recent_activity"/"newest"/"name"` 保留并设 `true`；带 `true` 的 `"default"` 永久保留。
   - 维护内存台账 `pendingSortPreference: { mode: SidebarSortMode; migrated: true } | null`：当 `setSidebarSortMode` 写盘抛错时保留内存偏好并设 `storageDegraded = true`，同值重调绕开 `:1278` 早退强制重试落盘，期间 `storage` 事件与普通写盘优先保留并尝试落盘，落盘成功后清 `null`。
   - `updateState` 写盘前合并：若本次 updater 未修改 `sidebarSortMode` 且 `pendingSortPreference === null`，从 `localStorage` 只读核对最新已提交快照，若对方已提交 `sidebarSortDefaultMigrated === true` 且排序值不同，合并保住对方最新排序与迁移标记。
   - **严禁**修改 `serializeDeviceUiState`（仍严格 11 字段）。
4. **`paseo-multi-repo/client/sidebar/sidebar-status.ts`（新增，零 RN 依赖）**：
   - 导出 `Bucket`、`URGENT`、`STATUS_BUCKET_RANK`、`normalizeBucket`（用 `Object.prototype.hasOwnProperty.call(STATUS_BUCKET_RANK, v)` 防原型键）、`getBucketRank`、`isInactiveBucket`、`mostUrgent`、`agentBucket`、`workspaceBucket`、`computeAgentTreeUrgentBucket`。
5. **`paseo-multi-repo/client/sidebar/atrium-primitives.tsx`（L8,306-327）**：
   - 改为从 `./sidebar-status` 导入并原样重导出 `Bucket`/`URGENT`/`mostUrgent`/`agentBucket`/`workspaceBucket`，保持外部引用零破坏。
6. **`paseo-multi-repo/client/sidebar/sidebar-model.ts`（L5,320-466,728-905,1445-1785）**：
   - 扩展 `SidebarSortMode` 包含 `"status"`；**保持**纯函数可选参数默认 `"default"`（保护 `review-comments-model.ts` 及省参测试）。
   - `partitionMultiRepoAgents` 分桶**之前**沿完整同 Host、断环父链自底向上计算 `effectiveBucketByAgentKey: Map<string, Bucket>`，附着至每个 `AgentTreeNode.effectiveBucket`（覆盖跨仓归位后代 `running`/`needs_input`/`failed`/`attention`）。
   - `buildAgentForest` 改为先自底向上构树计算 `effectiveBucket` 与 `activityMs`，再按预计算 `(rank, activityMs)` 对同级已构节点排序（O(N log N)）。
   - 实现 `status` 比较器覆盖 `sortUnifiedSidebarItems`、`sortWorkspaceEntries`、`sortAgentsAtSiblingLevel`（同状态按 `parseTimestampMs(lastActivityAt) ?? parseTimestampMs(createdAt)` 倒序，双缺失置尾，等值保原下标；`chatEntries`/`botsEntries` 与 `repoGroups` 仓序不变）。
   - 导出 `resolveAgentNodeEffectiveBucket`、`resolveWorkspaceEntryEffectiveBucket`、`resolveProjectGroupEffectiveBucket`、`nodeContainsAgentKey`。
   - 导出纯函数 `partitionInactiveItems<T>({ items, isInactive, isExempt, expanded })` 返回 `{ visibleItems, foldedItems, collapsibleCount, showFoldRow }`（`isExempt` 在搜索与非搜索态一致；`showFoldRow = collapsibleCount > 0`）。
   - 导出 `collectActiveSelectionExpandedKeys({ model, activeWorkspaceKey, activeAgentKey })` 返回 `{ projectGroupKeys, multiWorkspaceKeys, multiRepoKeys, parentAgentKeys }`（支持单/多仓双平级深链，切共享祖先仅撤独占，切无需临时展开目标全空）。
   - 扩展 `collectSearchExpandedKeys` 支持单仓工作区父会话树搜索临时展开。

## TDD 验收命令与产物路径
1. **RED**：先在 `tests/sidebar-sort.test.ts`、`tests/ui-store.test.ts`、`tests/sidebar-model.test.ts` 补齐 `TC-01..07` 反例并实跑失败，落盘 `/tmp/opencode/paseo-sidebar-status-sort/t01-red.log`。
2. **GREEN**：实现生产代码后执行：
   ```bash
   cd /Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold/paseo-multi-repo && \
   npm run typecheck && \
   node --import tsx --test tests/sidebar-sort.test.ts tests/ui-store.test.ts tests/sidebar-model.test.ts tests/device-ui-store-sync.test.ts tests/review-comments.test.ts 2>&1 | tee /tmp/opencode/paseo-sidebar-status-sort/t01-green.log
   ```
   （如 `tests/review-comments.test.ts` 路径有差异，先确认实际测试文件名并运行覆盖 `review-comments-model.ts` 的测试）
3. **保护提交**：`git add` 仅显式添加本票目标源码、单测与规格文件（**绝不添加 `node_modules` 软链**），提交到本地分支 `feat/sidebar-status-sort-fold`，记录 commit SHA。
