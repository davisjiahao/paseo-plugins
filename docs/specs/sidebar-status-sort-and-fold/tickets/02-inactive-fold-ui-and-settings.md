# Ticket 02 · 方案 A 树枝折叠组件、侧栏四作用域接线与设置页联动（SSF-001）

- **归属服务 / 工作区**：`paseo-multi-repo` · `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold`（分支 `feat/sidebar-status-sort-fold`）
- **依赖 / 阻塞边**：Blocked by `01-schema-store-sort-model.md`（阻塞 `03-e2e-and-benchmark.md`）
- **追溯基线（`v1.3 Approved`）**：
  - `01-prd.md`：`REQ-04..08`、`AC-01,04..09,11,12`
  - `02-impact-analysis.md`：`IMP-01,03,04`、`RISK-03..06`
  - `03-tech-spec.md`：`CONTRACT-04,05`、`DEC-04..06`、§4.3、§4.4
  - `04-test-plan.md`：`TC-08`、`TC-09`（纯 helper 与 AST 部分）、`TC-10`（8 箭头 & 图标白名单守卫）

## 目标文件与精确改动点（每行代码改动加中文注释）
1. **`paseo-multi-repo/client/sidebar/InactiveFoldRow.tsx`（新增独立文件，保 `MultiRepoSidebar.tsx` 严格 8 处箭头守卫）**：
   - 导出纯辅助函数 `resolveInactiveFoldRowModel`（计算文案 `未活跃会话 · N` / `未活跃工作区 · N`、`accessibilityLabel`、`testID="inactive-fold-${groupKey}"`、`TreeConnectors` 端点配置）供 Node 单测直接断言。
   - 渲染方案 A 树枝内联轻折叠条：无重边框、统一 `minHeight: 36`（满足桌面 `>=32px` & 窄屏 `>=36px`）、白名单图标 `ChevronRight`/`ChevronDown`、`fontSize: 12` `palette.muted` `tabular-nums`、hover/pressed 浅底、可选 `<TreeConnectors depth={...} continues={...} last={true} palette={palette} />` 真实接续树线末端。
   - 禁用与事件守卫：`disabled={disabled}`、`accessibilityState={{ expanded, disabled }}`、`opacity: disabled ? 0.45 : 1`、`onPress={(e) => { e.stopPropagation(); if (disabled) return; onToggle(groupKey); }}`。
2. **`paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx`**：
   - `nativeSortMode` 初值与 `NativeSidebarSortSync` 复用 `resolveNativeSortMode`/`syncNativeSortSettings`（默认 `"status"`）；`isNonDefaultSort` 改为 `sortMode !== "status"`（`"status"` 为常规色，其余 4 档强调色）。
   - 移除本地重复 `computeTreeUrgentBucket`，统一消费 `sidebar-status.ts`（展开父分支时保留既有父行右侧圆点语义不变）。
   - 新增局部内存态 `expandedInactiveGroups`（`useState<Readonly<Record<string, true>>>({})`），绝不写 `ui-store` / `localStorage` / `ui_state`。
   - 调用 `collectActiveSelectionExpandedKeys`（仅在 `!hasSearchQuery` 时生效）与扩展后的 `collectSearchExpandedKeys`（`hasSearchQuery` 时生效）：
     - `ProjectGroupSection`：`effectiveProjectCollapsed = hasSearchQuery ? false : (activeExpanded.projectGroupKeys.has(group.groupKey) ? false : isProjectCollapsed)`；搜索态禁用项目头折叠按钮（同 BO-02：`disabled={hasSearchQuery}` + `opacity: 0.45` + `onPress` 首行守卫）。
     - `MultiRepoWorkspaceSection`（L1 多仓头与 L2 子仓）及 `SingleWorkspaceRow`（单/多根 `expandedParentAgents`）：均叠加 `activeExpanded`（非搜索）与 `searchExpanded`（搜索），不写存储。
   - 接入 4 处折叠作用域 + `<InactiveFoldRow />`（`isExempt` 搜索与非搜索态一致）：
     1. `ProjectGroupSection`（`project:${group.groupKey}`，`variant="workspace"`，无 `TreeConnectors`）
     2. `SingleWorkspaceRow`（仅 `agentForest.length > 1` 分支：`workspace:${workspaceKey}`，`variant="session"`，带 `TreeConnectors depth=0 continues=[]`，末项可见 `SubAgentBranch` 传 `last={!showFoldRow}`；`agentForest.length === 1` 绝不双层套娃）
     3. `MultiRepoWorkspaceSection` 聚合根区（`multi-unassigned:${workspaceKey}`，`variant="session"`，严格对齐 `DirectWorkspaceAgentRow` 缩进与 `last`）
     4. `MultiRepoWorkspaceSection` 各非空子仓（`multi-repo:${workspaceKey}:${repo.id}`，`variant="session"`，严格对齐子仓内 `SubAgentBranch` 缩进与 `last`，空子仓不渲染）
   - 自由对话与 Bots 置顶区不新增未活跃折叠条。
3. **`paseo-multi-repo/client/settings/RepoSetsScreen.tsx`（L175-191）**：
   - `NativeSidebarSortSection` 复用 `resolveNativeSortMode`，loading 期兜底 `"status"`。

## TDD 验收命令与产物路径
1. **RED**：先新增 `tests/sidebar-fold-row.test.ts`（覆盖 `TC-08`/`TC-09` 纯 helper、4 处 TreeConnectors 端点与静态契约）并更新 `tests/sidebar-sort.test.ts`（`isNonDefaultSort` 为 `sortMode !== "status"`）实跑失败，落盘 `/tmp/opencode/paseo-sidebar-status-sort/t02-red.log`。
2. **GREEN**：实现生产代码后执行（**严禁修改** `sidebar-icon-chevron-order.test.ts`、`client-icons.test.ts`、`device-ui-store-sync.test.ts`）：
   ```bash
   cd /Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold/paseo-multi-repo && \
   npm run typecheck && \
   node --import tsx --test tests/sidebar-fold-row.test.ts tests/sidebar-sort.test.ts tests/sidebar-model.test.ts tests/ui-store.test.ts tests/sidebar-icon-chevron-order.test.ts tests/client-icons.test.ts tests/device-ui-store-sync.test.ts 2>&1 | tee /tmp/opencode/paseo-sidebar-status-sort/t02-green.log
   ```
3. **保护提交**：仅显式暂存本票文件并提交至 `feat/sidebar-status-sort-fold`，记录 commit SHA。
