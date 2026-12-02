# 03 · 技术方案与服务契约：侧边栏按状态排序与未活跃会话默认折叠（SSF-001）

> 先读 [使用与来源索引](README.md)。输入为 [01 PRD](01-prd.md)（`v1.2`）与 [02 影响分析](02-impact-analysis.md)（`v1.3`）；参考 S05 C4、S06 arc42 视图裁剪。下方 Mermaid 为近似 C4 视图与运行时流程示意。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `SSF-001`（本地 Markdown 规格驱动） |
| 文档视角 / 归属服务 | 单仓 · `paseo-multi-repo` |
| 文档 ID / 模板修订 | `DOC-SSF001-03` / `v2.0` |
| 文档版本 / 源码基线 | `v1.3`（依据 Gate 1–4 复核 R3 `cr-spec-gate1-4-r3-verify.md` 仅收口 P0-02 与 P1-03）/ 源码基线 `397fe0c2967859b3940b0903b02be72375447583`（分支 `feat/sidebar-status-sort-fold`） |
| 文档状态 | `Approved`（`led` 核验 R1/R2/R3 全部阻塞闭环，绑定 `v1.3` 指纹 `508b71e1b326da719c40c8f6033a77fd708e9ed1d1173f9c1abd3fafece8c68c`） |
| 作者 / 责任人 | `fe`（`paseo-multi-repo` 技术设计）/ `led`（总方案责任人） |
| 贡献人 / 各服务设计人 | `fe`（契约与纯函数设计）、`qa`（`04-test-plan.md` 可测性复核） |
| 独立评审人 / led 核验人 | `cr`（独立 `reviewer` Agent，R1 `cr-spec-gate1-4.md`、R2 `cr-spec-gate1-4-r2.md`、R3 `cr-spec-gate1-4-r3-verify.md`，待 R4 定向复核） / `led` |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [01 PRD](01-prd.md)（`v1.2`）、[02 影响分析](02-impact-analysis.md)（`v1.3`）、[04 测试方案](04-test-plan.md)（`v1.2`） |
| 共享总纲 / 共享契约 | `N/A`（单仓单插件 `paseo-multi-repo` 变更） |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` |
| 适用 / 裁剪 | 仅客户端视图模型、本地偏好存储与设置页；无后端 HTTP/RPC、数据库或 MQ 变更（对应章节已裁剪并标明理由） |
| Gate / 审批对应版本 | `Gate 3` / 待 R4 定向复核关闭后绑定 `v1.3` 文件 SHA-256（源码基线与规格指纹分离登记） |

## 1. 目标、边界与设计决策

| REQ/AC / IMP/RISK | 必须保持的业务/技术不变量 | 方案响应 / 验证方式 | 约束来源 | 未决项 |
| --- | --- | --- | --- | --- |
| `REQ-01` / `RISK-02,07` | `ui_state` 严格保留 11 字段，`sidebarSortMode` 绝不进入 `UiDeviceSettingsSchema` / `serializeDeviceUiState`；Native 坏值读取不进入 `invalid` 锁死；双消费入口经纯辅助接缝共享同一 `sidebar_sort` 文档 | `CONTRACT-01,02` / `device-ui-store-sync.test.ts` + `sidebar-sort.test.ts` + `ui-store.test.ts` | `02` §2.3 & `ui-store.ts:768` & `contracts.d.ts:352` | 无 |
| `REQ-02,03,04` / `RISK-03` | 五档 `Bucket` 优先级 `needs_input(0) < failed(1) < running(2) < attention(3) < done(4)` 在排序与折叠绝对同源（含 `Object.hasOwn` / `hasOwnProperty` 防原型键）；含任意活跃后代（含跨仓归位后代）的父会话 `effectiveBucket` 继承最高紧急度，排序置前且永不被折 | `CONTRACT-03` + `DEC-02,03` / 单测矩阵 | `01` §4.1 & `SRC-SSF001-02` | 无 |
| `REQ-04..07` / `RISK-04,05` | 所有 5 档排序模式均默认折叠 `EffectiveBucket === "done"` 项；普通 0 会话过滤沿用决策 C，单仓项目内保留两级独立展开；非搜索态按单仓/多仓两条平级深链通过 `collectActiveSelectionExpandedKeys` 全祖先渲染期穿透（切共享祖先仅撤独占、切离全部共享祖先 4 集合均空恢复原态）；搜索态与非搜索态 `isExempt` 选中豁免完全一致，项目头强制临时展开并禁用折叠、单仓父会话树接 `tempExpandedParentKeys` | `CONTRACT-04` + `DEC-04` / 单测 + 深层路由 E2E | `01` §4.2 `DM-01..04` | 无 |
| `REQ-08` / `RISK-06` | 严守 BO-02（搜索禁用折叠）、`sidebar-icon-chevron-order`（`MultiRepoSidebar.tsx` 维持 8 处箭头）、`client-icons` 白名单、`sidebar-sort-btn` E2E 契约、4 处挂载点真实 `TreeConnectors` 零断悬 | `DEC-05,06` + `CONTRACT-05` / AST 单测 + 真 Chrome E2E | `MEMORY.md` & `02` §2.3 | 无 |

### 1.1 决策记录

| DEC ID / 关联项 | 候选方案 | 收益、成本与适用前提 | 兼容/运维/测试影响 | 选择与有证据的理由 | 已接受代价 / 责任人 |
| --- | --- | --- | --- | --- | --- |
| `DEC-SSF001-01` / `REQ-01`, `RISK-01` | A) 原样保留 `localStorage` 中的 `"default"`，仅空缓存用 `"status"`<br/>B) 在 Web `ui-store` 引入 `sidebarSortDefaultMigrated: boolean` 与内存台账 `pendingSortPreference: { mode: SidebarSortMode; migrated: true } \| null`：在 `sanitizeState(raw)` 中对未带 `migrated: true` 的历史 `"default"` 或缺失/坏值**在内存中直接归一**为 `{ sidebarSortMode: "status", sidebarSortDefaultMigrated: true }`（冷启纯读不写盘；随后首次真实状态变更通过 `toPersistedState` 自然落盘 `status/true`）；用户显式改排序写盘失败时保留 `pendingSortPreference` 并置 `storageDegraded = true`，同值重试绕开 `:1278` 早退，收到 `storage` 事件或后续普通写优先保留并尝试落盘，落盘成功清空为 `null`；并在 `updateState` 未改排序的普通写入前读盘合并另一标签页最新 `migrated: true` 排序（明确 `localStorage` 无原子 CAS，亚毫秒真读写交错遵循 last-write-wins） | 方案 A 会导致曾折叠/切 Diff 的 Web 老用户停留在 `"default"`（`ui-store.ts` 写盘总会带当前排序值，未改过排序者通常为 `"default"`）；方案 B 既免除冷读写盘、又消除写出 `status/false`、跨标签已提交排序被普通写覆盖及写失败后排序选择丢失缺陷，同时诚实界定浏览器存储并发边界 | 需在 `ui-store.test.ts` 用 `reloadUiStoreFromStorage()`、storage 订阅接缝与失败注入验证迁移、普通写回、同值重试、事件保留及「A 已提交、B 未收事件执行非排序写」合并 | **选定方案 B**。证据：`ui-store.ts:336-368,451-458,1252-1293,1740-1745,2124-2129` 证实冷读不写盘、`updateState` 直接序列化 `next` 且 `:1278` 对同引用短路，必须引入 `pendingSortPreference` 台账并在写前合并外部排序 | 极少数曾在 Web 显式手选过 `"default"` 的老用户升级后首次切至 `"status"`，可一键切回并永久保留；亚毫秒真并发交错与两标签同时显式切排序遵循 last-write-wins / `led` 核验 |
| `DEC-SSF001-02` / `REQ-02..04`, `RISK-03` | A) 在 `sidebar-model.ts` 复制一份 `Bucket` 与 `agentBucket`<br/>B) 抽离零 RN 依赖的 `client/sidebar/sidebar-status.ts`，`sidebar-model.ts`、`atrium-primitives.tsx`（重导出原符号）与 `MultiRepoSidebar.tsx` 共同引用 | 方案 A 违反 DRY，后续状态判定极易漂移；方案 B 消除重复且不让纯模型 `sidebar-model.ts` 间接引入 `react-native` 破坏 Node 单测 | `atrium-primitives.tsx` 维持原导出名，外部调用零破坏 | **选定方案 B**。证据：`atrium-primitives.tsx:2` 强依赖 `react-native`，而 `sidebar-model.test.ts` 在 Node `tsx` 无 RN 环境直接执行 | 多 1 个极轻量纯 TS 文件（~70 行）/ `fe` |
| `DEC-SSF001-03` / `REQ-02,03` | `sidebar-model.ts` 纯函数（`buildAgentForest`、`partitionMultiRepoAgents`、`buildUnifiedSidebarModel`）可选参数 `sortMode` 默认值：<br/>**A) 最小影响面：保留纯函数可选参数默认值为 `"default"`，所有 UI / Store / Schema / Label 消费入口统一默认 `"status"` 并显式透传 `sortMode`**<br/>B) 强行将纯函数默认参数也改为 `"status"` | 方案 B 会波及无参调用 `partitionMultiRepoAgents(eligible, repos)` 的生产投递模块 `review-comments-model.ts:405-419` 及省参基准用例 `tests/sidebar-sort.test.ts:279-294`、`sidebar-model.test.ts` 大量夹具；方案 A 零行为漂移保护非侧栏调用方，且 `MultiRepoSidebar.tsx:1726,2132` 与设置/存储入口 100% 显式传 `"status"` | `review-comments-model.ts` 与 `tests/sidebar-sort.test.ts:279-294` 原样绿灯，零额外回归风险 | **选定方案 A（最小影响面）**。证据：`review-comments-model.ts:411` 无参调用 `partitionMultiRepoAgents`；`MultiRepoSidebar.tsx:1725-1727,2122-2132` 始终显式传平台 `sortMode`；置顶 `chat`/`bots` 在 `sidebar-model.ts:1631` 显式传 `"default"` | 调用纯模型纯函数的消费入口须显式传 `sortMode`（已在 UI 消费边界统一兜底 `"status"`）/ `fe` |
| `DEC-SSF001-04` / `REQ-05..07`, `RISK-04,05` | 未活跃折叠条的展开态存储：<br/>A) 写入 `ui-store` + `UiDeviceSettingsSchema` 持久化<br/>B) 仅存在 `MultiRepoSidebar` 组件本地内存 `useState<Readonly<Record<string, true>>>({})`（`expandedInactiveGroups`），每次刷新/冷启默认折叠 | 若持久化“已展开”则违反“未活跃默认折叠”且触碰 `UiDeviceSettingsSchema` 11 字段红线；组件局部内存态默认 `{}` 天然实现“每次加载默认折叠 + 会话期内跨快照刷新保留手动展开 + 零污染 `ui_state`” | 重载页面后临时展开的未活跃组自动回到默认折叠；搜索态与选中穿透均为渲染期派生，绝不写入 `expandedInactiveGroups` 或 `ui-store` | **选定方案 B**。证据：`01-prd.md` 要求未活跃默认折叠且不碰 `ui_state` 11 字段契约 | 刷新浏览器会恢复未活跃默认折叠（符合设计预期）/ `fe`、`led` |
| `DEC-SSF001-05` / `REQ-08`, `RISK-06` | A) 将折叠条 JSX 直接内联写在 `MultiRepoSidebar.tsx` 各分段组件内，并修改 `sidebar-icon-chevron-order.test.ts` 的全局计数<br/>B) 抽离独立纯组件 `client/sidebar/InactiveFoldRow.tsx` | 方案 A 会直接打破 `sidebar-icon-chevron-order.test.ts:125-138,380` 守卫（每组件 1 箭头、文件内总计 8 箭头）；方案 B 零改动保留全部既有 AST 守卫 | 独立组件也更利于树线对齐参数化与独立单元测试 | **选定方案 B**。证据：`sidebar-icon-chevron-order.test.ts:125-138,376-383` | 多 1 个独立 UI 组件文件 / `fe` |
| `DEC-SSF001-06` / `REQ-08` | 工具栏 `↑↓` 按钮强调色条件 `isNonDefaultSort`：<br/>A) 保持 `sortMode !== "default"`<br/>B) 改为 `sortMode !== "status"`（处于新默认 `"status"` 时为常规 `palette.muted`，偏离新默认切换为其他 4 档时用 `palette.accent` 高亮提示） | 方案 A 会让工具栏按钮在默认态永远亮强调色；方案 B 恢复“偏离新默认排序时高亮提示”本意 | 菜单选中高亮反馈与工具栏偏离提示各自清晰，需更新/补充 `isNonDefaultSort` 断言 | **选定方案 B**。符合工具栏纯图标按钮的原始交互意图（`MultiRepoSidebar.tsx:2605`） | 切回 `"status"` 时工具栏图标恢复常态色 / `fe` |

## 2. 架构视图（仅展开 `paseo-multi-repo` 客户端容器）

> 本次不涉及外部服务或后端进程，系统上下文即「用户 ↔ Paseo 客户端内 `paseo-multi-repo` 插件 ↔ 宿主 SDK 快照与本地存储」。

```mermaid
flowchart LR
    HOST["Paseo 宿主 SDK<br/>useWorkspaces / useAgents / useProjects / useSettings"] -->|实时快照与 sidebar_sort| SB
    LS[("Web localStorage<br/>paseo-multi-repo.ui-state.v1")] <-->|读清洗直迁 + 写前跨标签合并| UIS
    subgraph PMR["容器：paseo-multi-repo 客户端"]
        SCH["shared/schema.ts<br/>严格枚举 + 读恢复 Schema"] --> SUB["sidebar-sort-submit.ts<br/>SIDEBAR_SORT_OPTIONS (5档)"]
        STAT["sidebar-status.ts<br/>Bucket权重 / EffectiveBucket"] --> MOD["sidebar-model.ts<br/>跨仓有效态 / 排序 / 分区 / 选中穿透"]
        STAT --> ATR["atrium-primitives.tsx<br/>StatusRing / TreeConnectors / 重导出"]
        UIS["ui-store.ts<br/>sidebarSortMode + 迁移标记"] --> SB["MultiRepoSidebar.tsx<br/>状态排序 + 4处折叠 + 祖先穿透"]
        SUB --> SB
        SUB --> SET["RepoSetsScreen.tsx<br/>设置页排序下拉"]
        UIS --> SET
        MOD --> SB
        FOLD["InactiveFoldRow.tsx<br/>方案 A 树枝折叠条 + TreeConnectors"] --> SB
    end
```

### 2.1 文件级最小修改边界

| 模块 / 文件 | 变更类型 | 精确符号与职责 | 不承担的职责 | 验收入口 |
| --- | --- | --- | --- | --- |
| `shared/schema.ts` | 修改 | `SidebarSortModeSchema` 增 `"status"`（严格枚举）；`SidebarSortSettingsSchema` 含 `z.preprocess` 读恢复为 `"status"` 防 Native `invalid` 锁死 | 绝不改 `UiDeviceSettingsSchema`（保持 11 字段） | `tests/sidebar-sort.test.ts` |
| `client/settings/sidebar-sort-submit.ts` | 修改 | `SIDEBAR_SORT_OPTIONS` 置顶 `{ value: "status", label: "按状态", description: ... }`；`getSidebarSortLabel` 兜底 `"按状态"`；保留真实 SDK `save()` 返回 `false` 与抛错恢复路径；提取可测纯辅助接缝 `resolveNativeSortMode(settings)` 与 `syncNativeSortSettings(settings, setMode)` 供 Native 双入口共享 | 不改 `submitSidebarSort` 乐观锁逻辑 | `tests/sidebar-sort.test.ts` |
| `client/settings/RepoSetsScreen.tsx` | 修改 | `NativeSidebarSortSection` 经 `resolveNativeSortMode` 兜底展示 `"status"`（替代 `"default"`） | 不改其余设置项，不绕过 `readySettings` 守卫 | `tests/sidebar-sort.test.ts` |
| `client/store/ui-store.ts` | 修改 | 默认 `"status"`；`sanitizeState` 内存直置 `status/true`（纯读不写盘）；`updateState` 未改排序写前读盘合并另一标签已提交排序（明确非原子 CAS 边界）；新增 `pendingSortPreference` 台账在写失败时保留排序偏好、同值重试绕开 `:1278` 早退并在 `storage` 事件/后续普通写优先保留落盘；清洗回退 `"status"` | 绝不把排序字段写入 `serializeDeviceUiState` | `tests/ui-store.test.ts` |
| `client/sidebar/sidebar-status.ts` | 新增 | 零 RN 依赖的状态权重、`normalizeBucket`（采用 `Object.prototype.hasOwnProperty.call(STATUS_BUCKET_RANK, bucket)` 防原型键）、`getBucketRank`、`mostUrgent`、`agentBucket`、`workspaceBucket`、`computeAgentTreeUrgentBucket`、`isInactiveBucket` | 不含 JSX 与样式常量 | `tests/sidebar-model.test.ts` |
| `client/sidebar/atrium-primitives.tsx` | 修改 | 从 `sidebar-status.ts` 导入并重导出 `Bucket`/`URGENT`/`mostUrgent`/`agentBucket`/`workspaceBucket` | 不改 `StatusRing`/`TreeConnectors` 几何 | `npm run typecheck` |
| `client/sidebar/sidebar-model.ts` | 修改 | `"status"` 全层级排序；**保留**纯函数省参 `"default"`；`buildAgentForest` 先自底向上构树算 `effectiveBucket` 再排同级节点；`partitionMultiRepoAgents` 分桶前先沿完整同 Host 断环父链算 `effectiveBucketByAgentKey` 回填各森林；保留决策 C（L1700-1705）过滤；新增 `partitionInactiveItems` 与 `collectActiveSelectionExpandedKeys`（覆盖单仓/多仓两条平级路径及共享祖先恢复）；扩展 `collectSearchExpandedKeys` 覆盖单仓父会话树 | 不排序置顶 `chat`/`bots` 与多仓 `repoGroups` 仓序；不改变平铺桶供 `review-comments-model.ts` 使用 | `tests/sidebar-model.test.ts` |
| `client/sidebar/InactiveFoldRow.tsx` | 新增 | 方案 A 树枝内联轻折叠条（`variant: "session" \| "workspace"`、可选 `treeConnector` 渲染真实 `<TreeConnectors />`、`indentLeft`、禁用态 `opacity: 0.45`、`>=36px` 热区） | 不感知存储或搜索逻辑（纯 props 驱动） | `tests/sidebar-fold-row.test.ts` + E2E |
| `client/sidebar/MultiRepoSidebar.tsx` | 修改 | 消费入口 `nativeSortMode` 默认 `"status"` 并显式传 `sortMode`；`NativeSidebarSortSync` 复用 `resolveNativeSortMode`/`syncNativeSortSettings`；`isNonDefaultSort = sortMode !== "status"`；本地 `expandedInactiveGroups`；`ProjectGroupSection` 搜索态强制临时展开并禁用头折叠按钮；接入 `collectActiveSelectionExpandedKeys` 与扩展后的 `collectSearchExpandedKeys` 覆盖 4 处既有折叠门与 4 处 `<InactiveFoldRow />`（含 `SingleWorkspaceRow` 单根 L1304/L1475 与多根 L1592 透传 `tempExpandedParentKeys` 及 `last` 联动）；保留展开父行右侧圆点既有 UI 语义（L388-390,1088-1089,1313-1318） | 不改 Chat/Bots 折叠、不改 `expandedParentAgents` 持久化机制、不在文件内直写折叠箭头破坏 8 箭头守卫 | `tests/sidebar-icon-chevron-order.test.ts` + E2E |

## 3. 运行时流程与边界

### 3.1 渲染期排序、分区与豁免数据流

```mermaid
sequenceDiagram
    autonumber
    participant SDK as Paseo Snapshot (Workspaces/Agents)
    participant MOD as sidebar-model.ts
    participant UI as MultiRepoSidebar.tsx
    participant ST as expandedInactiveGroups (State)
    participant ROW as InactiveFoldRow.tsx

    SDK->>MOD: buildUnifiedSidebarModel(..., sortMode, searchQuery, activeWorkspaceKey)
    MOD->>MOD: 分桶前沿全量 wsAgents 完整同 Host 断环父链计算 effectiveBucket
    MOD->>MOD: 自底向上构树并按 (rank, activityMs, index) 排同级/工作区/顶层
    MOD-->>UI: 返回 UnifiedSidebarModel（含 effectiveBucket 与排序结果）
    UI->>UI: 读取 hasSearchQuery、activeWorkspaceKey、activeAgentKey、ST
    alt hasSearchQuery === true
        UI->>UI: ProjectGroupSection 强制临时展开并禁用头折叠；collectSearchExpandedKeys 展开命中单仓/多仓祖先父会话与命中子仓（不拉入不匹配选中项）
    else hasSearchQuery === false
        UI->>UI: collectActiveSelectionExpandedKeys 按单仓/多仓双平级路径穿透 4 处既有折叠门
    end
    UI->>MOD: 调用 partitionInactiveItems(items, isInactive, isExempt, expanded)
    alt hasSearchQuery === true
        MOD-->>UI: expanded=true -> visibleItems=items, foldedItems=[], collapsibleCount（含一致选中豁免）
        alt collapsibleCount > 0
            UI->>ROW: 渲染 disabled=true (opacity: 0.45) 折叠条（点击/键盘均无效）
        else collapsibleCount === 0
            UI->>ROW: showFoldRow=false，不渲染折叠条
        end
    else hasSearchQuery === false 且 expanded === false
        MOD-->>UI: visibleItems=活跃项+选中豁免项, foldedItems=非豁免未活跃项, collapsibleCount
        alt showFoldRow === true
            UI->>ROW: 渲染 "▸ 未活跃会话/工作区 · {collapsibleCount}"
        end
    else hasSearchQuery === false 且 expanded === true
        MOD-->>UI: visibleItems=items（全量连续无重复）, foldedItems=[], collapsibleCount
        alt showFoldRow === true
            UI->>ROW: 渲染 "▾ 未活跃会话/工作区 · {collapsibleCount}"（允许收起）
        end
    end
```

### 3.2 Web 存量持久化迁移、跨标签防覆盖与 Native 恢复边界

- **Web 迁移单一表示（`ui-store.ts:336-368,1252-1293,1740-1745,2124-2129`）**：
  1. **历史未迁移 `"default"` 或缺失/损坏值**：`sanitizeState(raw)` 在内存中读到 `raw.sidebarSortMode === "default" && raw.sidebarSortDefaultMigrated !== true`（或缺失/非法字符串）时，**直接归一为 `{ sidebarSortMode: "status", sidebarSortDefaultMigrated: true }`**。冷启动纯读（`loadStateFromStorage()` / `sanitizeUiStoreState()` / `reloadUiStoreFromStorage()`）**绝不触发写盘**；随后用户触发首次真正状态变更写入（如折叠项目、切 Diff、记批注）时，`toPersistedState(next)` 自然落盘 `sidebarSortMode: "status", sidebarSortDefaultMigrated: true`，彻底消除写出 `status/false` 的缺陷。
  2. **历史合法非 `"default"` 模式**：若 `raw.sidebarSortMode` 为 `"status"` / `"recent_activity"` / `"newest"` / `"name"`，`sanitizeState(raw)` 原样保留并置 `sidebarSortDefaultMigrated: true`。
  3. **已迁移或手选 `"default"`**：若 `raw.sidebarSortMode === "default" && raw.sidebarSortDefaultMigrated === true`，保留 `{ sidebarSortMode: "default", sidebarSortDefaultMigrated: true }`；用户点击 `↑↓` 或设置页显式选 `"default"` 时，`setSidebarSortMode("default")` 写入 `{ sidebarSortMode: "default", sidebarSortDefaultMigrated: true }`。
- **Web 跨标签页防覆盖契约与真实并发边界（`updateState` 写前合并）**：
  - 在 `updateState(updater)` 执行写盘前，若本次 `updater` 未改变排序（即 `next.sidebarSortMode === prev.sidebarSortMode && next.sidebarSortDefaultMigrated === prev.sidebarSortDefaultMigrated`）**且 `pendingSortPreference === null`**，先从 `localStorage` 只读核对最新已提交快照（`const latestOnDisk = loadStateFromStorage()`）：
    - 若 `latestOnDisk.sidebarSortDefaultMigrated === true` 且 `latestOnDisk.sidebarSortMode !== prev.sidebarSortMode`（例如**标签页 A 已完成提交写盘，标签页 B 尚未收到 `storage` 事件即点击折叠或修改批注**），则将存储中最新的 `sidebarSortMode` 与 `sidebarSortDefaultMigrated: true` 合并入本次待写 `next`（及写成功后的 `currentState`）再落盘，防止标签页 B 普通操作覆盖标签页 A 的显式排序偏好。
  - **真实并发边界声明（不夸大承诺）**：Web `localStorage` **不具备原子 CAS（Compare-And-Swap）原语**。因此上述读-合并机制严格保护「Tab A 已提交落盘，Tab B 尚未收到 `storage` 事件即执行非排序写」的场景；若发生**亚毫秒级真读写交错**（Tab B 先完成 `loadStateFromStorage()` 读取旧值 → Tab A 写盘提交 → Tab B 执行 `writeLocalJson`），或两个标签页**同时**显式切换不同排序模式，均遵循浏览器 `localStorage` 原生 **last-write-wins**。
- **`pendingSortPreference` 写失败保留与重试台账（同 `ui-store.ts:375-496,1252-1293,1740-1745` 批注降级机制）**：
  - 内存维护 `let pendingSortPreference: { mode: SidebarSortMode; migrated: true } | null = null`：
    1. **写失败保留**：当 `setSidebarSortMode(mode)` 调用 `updateState` 写入失败（如配额满导致 `writeLocalJson` 返回 `false`，或并发触发 `overflowed`）时，在内存中保留 `pendingSortPreference = { mode: safeMode, migrated: true }`，并设 `storageDegraded = true`。
    2. **同值重试绕开早退**：当用户再次以相同值调用 `setSidebarSortMode(sameMode)` 时，若 `pendingSortPreference !== null`，`setSidebarSortMode` 与 `updateState` **绕开 `next === prev`（`:1278` / `:1743`）早退短路**，强制构造新状态快照重试 `writeLocalJson`。
    3. **事件与后续普通写优先保留/落盘**：
       - 降级期间收到跨标签页 `storage` 事件（`ui-store.ts:1255-1262`）时，与 `hasPendingCommentChanges()` 对齐：若 `pendingSortPreference !== null`，在合并外部快照时**保留** `{ sidebarSortMode: pendingSortPreference.mode, sidebarSortDefaultMigrated: true }` 并维持 `storageDegraded = true`，不被外部旧快照覆盖。
       - 后续任意普通 `updateState` 写盘时，**优先保留并尝试落盘 `pendingSortPreference`**（合并入待写 `next` 一并落盘，绝不从旧盘 `loadStateFromStorage()` 覆盖掉 `pendingSortPreference`）。
    4. **成功清空与隔离复位**：仅当 `writeLocalJson` 返回 `true`（且 `!overflowed`）完整落盘成功后，才将 `pendingSortPreference` 清空为 `null`（与 `clearPendingCommentChanges()` 同步）并清零 `storageDegraded = false`；`reloadUiStoreFromStorage()` 与 `resetUiStoreForTest()` 同步清空 `pendingSortPreference = null`。
- **Native 端读取与提交恢复（`shared/schema.ts` + `sidebar-sort-submit.ts:40-54` + `contracts.d.ts:346-366`）**：
  - `SidebarSortSettingsSchema` 使用 `z.preprocess` 在读取阶段将未知/损坏持久化值恢复为 `"status"`，保证 `useSafeSettings(sidebarSortSettings)` 维持 `status: "ready"`（`contracts.d.ts:356-359`），避免进入 `status: "invalid"` 锁死设置页（`RepoSetsScreen.tsx:175-188`）与侧栏同步（`MultiRepoSidebar.tsx:1684-1706`）。
  - 既有 Native 设备若在旧版曾显式保存过 `"default"`，升级后因 `"default"` 属于合法枚举值而原样保持 `"default"`；未保存过（`{}`）的新/老设备自动生效 `"status"`。
  - 写入失败两条路径：`submitSidebarSort` 针对真实 SDK `settings.save(values, revision): Promise<boolean>`（`contracts.d.ts:363`）同时覆盖「返回 `false`（如乐观锁 revision 冲突）」与「异步拒绝抛错」，两者均走 `onSaveError()` → `await settings.reload()` → `finally` 释放 `inFlightRef` 与 `busy` 解锁控件。

## 4. 接口、模型与组件契约

### 4.1 契约清单

| CONTRACT ID / REQ | 提供方 / 消费方 | 符号 / 签名 | 兼容语义 |
| --- | --- | --- | --- |
| `CONTRACT-SSF001-01` / `REQ-01` | `shared/schema.ts`, `sidebar-sort-submit.ts` / `RepoSetsScreen`, `MultiRepoSidebar` | **严格提交枚举**：`SidebarSortModeSchema = z.enum(["status", "default", "recent_activity", "newest", "name"])`<br/>**读恢复文档 Schema**：`SidebarSortSettingsSchema = z.object({ sidebarSortMode: z.preprocess((v) => (SidebarSortModeSchema.safeParse(v).success ? v : "status"), SidebarSortModeSchema).default("status") })`<br/>`SIDEBAR_SORT_OPTIONS` 5 项，`status` 在 index 0 | 提交校验用严格枚举拒绝非法值；文档读取用 `preprocess` 安全恢复 `"status"` 不进 `invalid` 锁死；向后兼容既有 4 值 |
| `CONTRACT-SSF001-02` / `REQ-01` | `client/store/ui-store.ts` / `MultiRepoSidebar`, `RepoSetsScreen`, `use-device-ui-store-sync` | `UiStoreState.sidebarSortMode: SidebarSortMode`（默认 `"status"`）<br/>`UiStoreState.sidebarSortDefaultMigrated: boolean`（默认 `true`；`sanitizeState` 内存直置 `true`）<br/>`pendingSortPreference: { mode: SidebarSortMode; migrated: true } \\| null`（写失败保留/同值重试/事件与普通写优先落盘，见 §3.2） | `serializeDeviceUiState` 与 `UiDeviceSettingsSchema` 仍严格保持 11 字段，零字段增删；未改排序写盘前合并最新已提交排序（明确非原子 CAS 边界） |
| `CONTRACT-SSF001-03` / `REQ-02,03,04` | `client/sidebar/sidebar-status.ts`, `sidebar-model.ts` / `atrium-primitives.tsx`, `MultiRepoSidebar` | 见 §4.2（含 `Object.prototype.hasOwnProperty.call` 防原型键、`effectiveBucket` 先于分桶计算与自底向上构树再排同级；保留纯函数省参 `"default"`） | 纯 TS 零 RN 依赖；保留 `review-comments-model.ts` 省参契约与展开父行右侧圆点既有 UI 语义 |
| `CONTRACT-SSF001-04` / `REQ-04..07` | `client/sidebar/sidebar-model.ts` / `MultiRepoSidebar` | `partitionInactiveItems<T>(params)`、`collectActiveSelectionExpandedKeys(params)` 与扩展 `collectSearchExpandedKeys(params)` 见 §4.3 | 纯函数无副作用；统一 `collapsibleCount` 与搜索/非搜索一致选中豁免、单仓/多仓双路径穿透及搜索强制展开项目头 |
| `CONTRACT-SSF001-05` / `REQ-08` | `client/sidebar/InactiveFoldRow.tsx` / `MultiRepoSidebar` | `<InactiveFoldRow ... />` Props 与 4 处挂载点真实 `TreeConnectors` 规范见 §4.4 | 隔离在独立组件文件中，`MultiRepoSidebar.tsx` 保持 8 箭头守卫通过且树线零断悬 |

### 4.2 `sidebar-status.ts` 与 `status` 排序算法规范（`CONTRACT-SSF001-03`）

```ts
export type Bucket = "needs_input" | "failed" | "running" | "attention" | "done";

export const URGENT: readonly Bucket[] = ["needs_input", "failed", "running", "attention"];

export const STATUS_BUCKET_RANK: Readonly<Record<Bucket, number>> = {
  needs_input: 0,
  failed: 1,
  running: 2,
  attention: 3,
  done: 4,
};

/** 未知、缺失或原型链键（如 "constructor"/"toString"/"__proto__"）先统一归一为 "done"，再由单一 rank 与谓词函数消费。 */
export function normalizeBucket(bucket: Bucket | string | null | undefined): Bucket {
  return typeof bucket === "string" &&
    Object.prototype.hasOwnProperty.call(STATUS_BUCKET_RANK, bucket)
    ? (bucket as Bucket)
    : "done";
}

export function getBucketRank(bucket: Bucket | string | null | undefined): number {
  return STATUS_BUCKET_RANK[normalizeBucket(bucket)];
}

export function isInactiveBucket(bucket: Bucket | string | null | undefined): boolean {
  return normalizeBucket(bucket) === "done";
}
```

- **分桶前全量跨仓 `effectiveBucket` 聚合与自底向上构树规范**：
  1. **跨仓分桶前先算全链 `effectiveBucket`（解决 P0-01）**：
     - 对同一工作区的全量 `wsAgents`，先沿**完整、同 Host、断环父链**（复用 `buildAcyclicParentMap(wsAgents)`）自底向上一次性计算 `effectiveBucketByAgentKey: Map<AgentScopedKey, Bucket>`：
       - 每个节点 `k` 的有效状态定义为 `mostUrgent(agentBucket(agent_k), ...childrenOf(k).map(c => effectiveBucketByAgentKey.get(c)))`。
       - 若存在循环边已被 `buildAcyclicParentMap` 断开，则沿无环图记忆化遍历一次完成（每节点最多访问一次）。
     - 在 `partitionMultiRepoAgents` 中，**必须先基于全量 `wsAgents` 算完 `effectiveBucketByAgentKey`，再按归位规则将 `wsAgents` 互斥分桶到 `unassignedAgents` 与各 `agentsByAlias`**；随后构建 `unassignedForest` 与各 `repoGroups[].agentForest` 时，把预计算的 `effectiveBucketByAgentKey.get(node.key)` 附着到每个 `AgentTreeNode.effectiveBucket`（同时保留归位唯一性，每个 Agent 仍只属于一个森林）。
     - 由此：聚合区灰点父节点自身为 `done`、本地无子，但存在跨仓归位至子仓的 `running` / `needs_input` / `failed` / `attention` 后代时，其 `effectiveBucket` 自动继承全部后代的最高紧急度，在 `"status"` 排序中置前且**绝不进入未活跃折叠条**。
  2. **排序/折叠 `effectiveBucket` 与父行右侧圆点的职责分离**：
     - **排序与未活跃折叠判定**：始终以 `resolveAgentNodeEffectiveBucket(node)`（优先读取附着的 `node.effectiveBucket`，缺省时兜底 `mostUrgent(agentBucket(node.agent), computeAgentTreeUrgentBucket(node.children, true))`）为准。
     - **父分支展开时既有右侧状态圆点（`MultiRepoSidebar.tsx:388-390,1088-1089,1313-1318`）**：严格保留既有 UI 行为——展开父行时不把已展开展示的本地子孙圆点继续叠进父行右侧圆点（`const urgentBelow = !expanded ? computeTreeUrgentBucket(children, true) : "done"`），聚合区灰点父行继续通过蓝字副文案 `delegatedRepoRunning` 提示归位运行态而不重复挂双点。
  3. **自底向上构树再排同级节点（解决 P1-04）**：
     - 改变 `buildAgentForest`（`sidebar-model.ts:432-465`）原有的“先排序扁平 `A[]` 再递归 `buildNode`”方式：改为**先自底向上递归构建全部子 `AgentTreeNode<A>`（同步计算/读取 `effectiveBucket` 与 `activityMs`），再按预计算好的 `(rank, activityMs, originalIndex)` 对同级已构 `AgentTreeNode<A>[]` 数组排序**，消除递归重算子树造成的深链超线性放大。
     - `buildAgentForest`、`partitionMultiRepoAgents`、`buildUnifiedSidebarModel` 的可选参数默认值维持 `sortMode = "default"`（`DEC-03` 方案 A），所有 UI/Store/Schema 消费入口统一默认 `"status"` 并显式传透 `sortMode`。
  4. **工作区与项目分组 `EffectiveBucket`**：
     - `resolveWorkspaceEntryEffectiveBucket(entry)`：`mostUrgent(workspaceBucket(entry.workspace.indicator), ...entry.agents.map((a) => agentBucket(a)))`（覆盖工作区 `indicator`、聚合区与全部分仓会话）。
     - `resolveProjectGroupEffectiveBucket(group)`：`mostUrgent(...group.entries.map(resolveWorkspaceEntryEffectiveBucket))`。
- **逐层 `"status"` 排序比较器与时间/复杂度口径**：
  - 同级比较（`sortNodeForestLevel`、`sortWorkspaceEntries`、`sortUnifiedSidebarItems`）：
    1. 第一关键字：`getBucketRank(aBucket) - getBucketRank(bBucket)`（`0 < 1 < 2 < 3 < 4`）。
    2. 第二关键字（同档时）：`compareOptionalDesc(aActivityMs, bActivityMs, a.index, b.index)`（`sidebar-model.ts:328-339`：倒序，缺失 `null` 排同档末尾，相等保原下标序）。
  - 时间解析沿用 `sidebar-model.ts:310-316,360-362,1451-1460,1514-1521`：`parseTimestampMs` 接受一切可被 `Date.parse` 解析为有限毫秒数的时间字符串；会话取 `parseTimestampMs(lastActivityAt) ?? parseTimestampMs(createdAt)`，单字段非法自动回退另一字段，双缺失为 `null`。
  - 复杂度界定：Schwartzian transform 预先投影 `(rank, activityMs)` 使新增投影与排序增量严格控制在 `O(N log N)`；既有跨仓归位祖先父链回溯（`sidebar-model.ts:800-815`）不在本优化承诺范围内。

### 4.3 未活跃折叠、4 处作用域与深层选中全祖先穿透规范（`CONTRACT-SSF001-04`）

#### A. `partitionInactiveItems` 零歧义契约

```ts
export interface PartitionInactiveInput<T> {
  readonly items: readonly T[];
  readonly isInactive: (item: T) => boolean;
  readonly isExempt: (item: T) => boolean;
  readonly expanded: boolean;
}

export interface PartitionInactiveResult<T> {
  /** expanded ? items : items.filter(i => !isInactive(i) || isExempt(i))（严格保持 items 原序，零重复）。 */
  readonly visibleItems: readonly T[];
  /** expanded ? [] : collapsibleInactiveItems（实际被隐藏折叠的项列表）。 */
  readonly foldedItems: readonly T[];
  /** 非豁免未活跃项数量（始终等于折叠态下可被收起的条目数），唯一驱动折叠条文案计数与显隐。 */
  readonly collapsibleCount: number;
  /** collapsibleCount > 0。 */
  readonly showFoldRow: boolean;
}
```

- **唯一语义规则**：
  - 设 `collapsibleInactiveItems = items.filter((item) => isInactive(item) && !isExempt(item))`，`collapsibleCount = collapsibleInactiveItems.length`，`showFoldRow = collapsibleCount > 0`。
  - **当 `expanded === false`**：`visibleItems = items.filter((item) => !isInactive(item) || isExempt(item))`，`foldedItems = collapsibleInactiveItems`。
  - **当 `expanded === true`**（手动展开或 `hasSearchQuery === true` 临时展开）：`visibleItems = items`，`foldedItems = []`。此时只要 `showFoldRow`（`collapsibleCount > 0`），就渲染 `▾ 未活跃会话/工作区 · ${collapsibleCount}`（若 `hasSearchQuery === true` 则设 `disabled={true}` + `opacity: 0.45`）；若 `collapsibleCount === 0`（如仅有 1 条未活跃会话且正被选中），`showFoldRow === false`，绝不渲染空壳 `· 0` 按钮。
  - **示例校验**：排序项 `[1, 2, 3]` 均 `done` 且 `2` 被选中：
    - 折叠态：`visibleItems = [2]`，`foldedItems = [1, 3]`，`collapsibleCount = 2`，`showFoldRow = true`（`▸ 未活跃会话 · 2`）。
    - 手动展开态：`visibleItems = [1, 2, 3]`（连续有序零重复），`foldedItems = []`，`collapsibleCount = 2`，`showFoldRow = true`（`▾ 未活跃会话 · 2`）。
    - 若仅 `[2]` 且 `2` 被选中：`collapsibleCount = 0`，`showFoldRow = false`（两态均不渲染折叠条）。
- **搜索上下文规范**：
  - 搜索沿用既有 `sidebar-model.ts:1648-1669` 工作区上下文过滤（未裁剪的完整工作区树用于排序与 `effectiveBucket`）。`hasSearchQuery === true` 时传入 `expanded = true`：命中的工作区全量上下文临时展开可见，不改写任何手动态；若 `collapsibleCount > 0` 展示禁用态折叠条，若 `collapsibleCount === 0` 隐藏折叠条；不匹配搜索词的当前选中项绝不会被强行拉入搜索结果。

#### B. 普通零会话过滤与两级独立展开（P1-01）

- **普通 0 会话工作区过滤**：继续沿用 `sidebar-model.ts:1700-1705`（决策 C）——无 `meta`、非当前 `activeWorkspaceKey`、且 `wsAgents.length === 0` 的普通单仓工作区在项目分组前过滤，不进入项目分组；有 `meta` 的 1-repo 容器与当前 `activeWorkspaceKey` 工作区保持可见。
- **单仓项目组两级独立展开**：
  - **Level 1（项目级 `project:${group.groupKey}`）**：将 `group.entries` 中 `resolveWorkspaceEntryEffectiveBucket(entry) === "done"` 的可见工作区收进项目尾部的 `未活跃工作区 · N` 折叠条。
  - **Level 2（工作区级 `workspace:${workspaceKey}`）**：点击展开项目折叠条后：
    - 单根空闲工作区 C（`agentForest.length === 1`）直接渲染为单会话紧凑卡片（无内层折叠条，绝不双层套娃）；
    - 多根空闲工作区 B（`agentForest.length > 1`）露出工作区头行及其内层 `未活跃会话 · N` 折叠条，点击内条才展开 B 的会话列表。

#### C. 深层选中全祖先穿透纯函数：`collectActiveSelectionExpandedKeys`（P0-02）

```ts
export interface ActiveSelectionExpansionResult {
  readonly projectGroupKeys: ReadonlySet<string>;   // 覆盖 collapsedProjectGroups[group.groupKey]
  readonly multiWorkspaceKeys: ReadonlySet<string>; // 覆盖 collapsedMultiWorkspaces[entry.scopedKey]
  readonly multiRepoKeys: ReadonlySet<string>;      // 覆盖 collapsedMultiRepos["${wsKey}:${repo.id}"]
  readonly parentAgentKeys: ReadonlySet<string>;    // 覆盖 expandedParentAgents[node.key]
}

export function collectActiveSelectionExpandedKeys<W extends WorkspaceLike, A extends AgentLike>({
  model,
  activeWorkspaceKey,
  activeAgentKey,
}: {
  readonly model: UnifiedSidebarModel<W, A>;
  readonly activeWorkspaceKey: string | null;
  readonly activeAgentKey: string | null;
}): ActiveSelectionExpansionResult;
```

- **双平级路径、算法与共享祖先切换恢复**：
  1. 当 `activeAgentKey` 与 `activeWorkspaceKey` 均为空时返回 4 个全空集合。
  2. **两条平级深链路径**：
     - **单仓路径**（`item.kind === "project-group"`）：`项目组 (projectGroupKeys)` → `纯空闲多根工作区 (entry.scopedKey 命中或 entry.agentForest 命中 activeAgentKey，豁免项目内未活跃工作区折叠条与工作区内层未活跃会话折叠条)` → `折叠父会话 (沿 walk(node) 收集全部命中后代的祖先 node.key 写入 parentAgentKeys)` → `孙会话 (activeAgentKey)`；单根工作区则为 `项目组 → 单根工作区 → 折叠父会话 → 孙会话`。只要该工作区命中，即将 `group.groupKey` 加入 `projectGroupKeys`。
     - **多仓路径**（`item.kind === "multi-repo"`）：`多仓 (multiWorkspaceKeys)` → `子仓 (若该 repoGroup.agentForest 命中 activeAgentKey，则仅收集其祖先父键入 parentAgentKeys 并将 "${entry.scopedKey}:${repoGroup.repo.id}" 加入 multiRepoKeys)` → `折叠父会话 (parentAgentKeys)` → `孙会话 (activeAgentKey)`（若命中聚合根 `unassignedAgentForest`，仅收祖先父键入 `parentAgentKeys` 并加 `multiWorkspaceKeys`，不误开未命中子仓）。
  3. **共享祖先切换恢复语义（P0-02）**：
     - `collectActiveSelectionExpandedKeys` 为无状态全量重算纯函数，严格区分「**旧路径独占键全部退出**」与「**四集合全局为空**」：
     - **旧路径独占键全部退出（切至任意其他分支）**：当从旧目标切换到任意其他分支时（哪怕新目标是另一折叠项目或另一多仓下的深链），原目标路径独占的祖先键（`projectGroupKeys` / `multiWorkspaceKeys` / `multiRepoKeys` / `parentAgentKeys` 中不再服务于新目标的键）**全部退出**、原作用域临时展开与未活跃折叠条豁免同步解除并恢复原手动态；若新旧目标存在共享祖先（例如同项目组内另一工作区、同工作区另一父分支、或同多仓下另一子仓），共享祖先键继续保留在对应集合中维持展开；若新目标位于另一折叠项目/多仓深链，则仅加入新目标路径所需的祖先键。
     - **四集合全局为空（仅当新目标无需任何临时展开）**：**仅当**新目标本身无需任何渲染期祖先穿透展开时（例如切至自由对话、Bots、未折叠顶层工作区/未折叠项目组/未折叠多仓、或清空选中），`projectGroupKeys`、`multiWorkspaceKeys`、`multiRepoKeys`、`parentAgentKeys` **4 个集合才全局为空**，全部渲染期临时展开同步解除并完全恢复各自原手动态（含 4 处既有折叠门与 4 处未活跃折叠条）。
  4. **优先级与渲染期合并（绝不写存储）**：
     - **`hasSearchQuery === true`（搜索展开门锁定，消除备选措辞）**：仅由搜索控制展开与可见性，**不应用** `collectActiveSelectionExpandedKeys`（绝不把不匹配搜索词的当前选中工作区拉入结果）。同时锁定：
       - **项目头（`ProjectGroupSection` L1631-1679,2574-2583）**：`hasSearchQuery === true` 时，凡经工作区上下文搜索留下的可见项目组**强制渲染期临时展开**（`effectiveProjectCollapsed = hasSearchQuery ? false : Boolean(uiState.collapsedProjectGroups[item.groupKey])`），且项目头折叠按钮呈现并执行禁用态（`disabled={hasSearchQuery}` + `opacity: 0.45` + 点击首行早退守卫，同 BO-02），绝不写 `uiState.collapsedProjectGroups`。
       - **单仓/多仓父会话树（扩展 `collectSearchExpandedKeys`）**：将 `collectSearchExpandedKeys`（`sidebar-model.ts:859-901`）扩展覆盖单仓工作区（`project-group` 下各 `entry.agentForest`），收集命中后代的单仓祖先父会话键入 `parentAgentKeys`，并由 `SingleWorkspaceRow`（单根 L1304/L1475 与多根 L1592）统一透传 `tempExpandedParentKeys`；**未命中的子仓与未命中分支保持原折叠态**，绝不写 `ui-store`。
     - **`hasSearchQuery === false`**：渲染期临时展开各层折叠门，**绝不写入 `ui-store` 或 `expandedInactiveGroups`**：
       - 项目头：`effectiveProjectCollapsed = Boolean(uiState.collapsedProjectGroups[item.groupKey]) && !activeSelectionExpanded.projectGroupKeys.has(item.groupKey)`。
       - 多仓工作区（`MultiRepoSidebar.tsx:2553,663-676`）：`effectiveWorkspaceCollapsed = hasSearchQuery ? false : Boolean(collapsed) && !activeSelectionExpanded.multiWorkspaceKeys.has(workspaceKey)`。
       - 多仓子仓（`MultiRepoSidebar.tsx:834-837,1009-1028`）：`effectiveRepoCollapsed = hasSearchQuery ? (tempExpandedRepoIds.has(repo.id) ? false : isRepoCollapsed) : isRepoCollapsed && !activeSelectionExpanded.multiRepoKeys.has(repoActionKey)`。
       - 全部父会话行（`SubAgentBranch` L367-372、`DirectWorkspaceAgentRow` L1067-1072、`SingleWorkspaceRow` 单根 L1300-1307 & L1465-1478、多根 L1584-1598）：将 `tempExpandedParentKeys`（搜索态用扩展后的 `searchTempExpansion.parentAgentKeys`，非搜索态用 `activeSelectionExpanded.parentAgentKeys`）统一透传并合并为 `expanded = Boolean(expandedParentAgents[node.key]) || Boolean(tempExpandedParentKeys?.has(node.key))`！

#### D. 4 处折叠作用域与豁免表（搜索态与非搜索态选中豁免完全一致）

| 作用域 | 组件位置 | 稳定 `groupKey` 格式 | 折叠粒度 (`items`) | 选中豁免判定 `isExempt(item)`（搜索态与非搜索态完全一致） |
| --- | --- | --- | --- | --- |
| 1. 单仓项目组内纯空闲工作区 | `ProjectGroupSection`（L1675-1679） | `project:${group.groupKey}` | `group.entries`（`isInactive`: `resolveWorkspaceEntryEffectiveBucket(entry) === "done"`） | `entry.scopedKey === activeWorkspaceKey` OR `entry.agents.some(a => toHostScopedKey(a.hostId, a.id) === activeAgentKey)` |
| 2. 单仓多会话工作区内未活跃根会话 | `SingleWorkspaceRow`（仅 `agentForest.length > 1` 分支，L1584-1599；`agentForest.length === 1` 不套娃） | `workspace:${workspaceKey}` | `agentForest`（`isInactive`: `resolveAgentNodeEffectiveBucket(node) === "done"`） | `nodeContainsAgentKey(node, activeAgentKey)` |
| 3. 多仓聚合根区未活跃根会话 | `MultiRepoWorkspaceSection` 上半区（L807-822） | `multi-unassigned:${workspaceKey}` | `unassignedAgentForest`（`isInactive`: `resolveAgentNodeEffectiveBucket(node) === "done"`） | `nodeContainsAgentKey(node, activeAgentKey)` |
| 4. 多仓各子仓内未活跃归位会话 | `MultiRepoWorkspaceSection` 下半区子仓遍历（L1010-1028） | `multi-repo:${workspaceKey}:${repo.id}` | `group.agentForest`（空子仓 `group.agents.length === 0` 不渲染） | `nodeContainsAgentKey(node, activeAgentKey)` |

> 注：由上表，`isExempt(item)` 对 `collapsibleCount` 的选中豁免在搜索态与非搜索态完全一致——例如搜索命中唯一已选空闲项时，`collapsibleCount === 0` 且 `showFoldRow === false`（绝不渲染无效 `· 1` 或 `· 0` 禁用条），同时非匹配搜索结果仍由 `sidebar-model.ts:1649-1664` 过滤，绝不将不匹配搜索词的当前选中工作区拉入搜索结果。

### 4.4 方案 A UI 组件与 4 处挂载点真实树连接线规范：`client/sidebar/InactiveFoldRow.tsx`（`CONTRACT-SSF001-05`）

```tsx
export interface InactiveFoldRowTreeConnector {
  readonly depth: number;
  readonly continues: readonly boolean[];
}

export interface InactiveFoldRowProps {
  readonly groupKey: string;
  readonly variant: "session" | "workspace";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean; // hasSearchQuery === true 时为 true
  readonly treeConnector?: InactiveFoldRowTreeConnector; // 仅挂载在 TreeConnectors 树分支末端时传入
  readonly indentLeft?: number; // 无 TreeConnectors 时与同级行首对齐的 paddingLeft
  readonly palette: AtriumPalette;
  readonly onToggle: (groupKey: string) => void;
}
```

- **4 处挂载点真实队列、`last` 布尔与 `TreeConnectors` 端点对照表**（核实自 `MultiRepoSidebar.tsx:421,807-822,1010-1028,1584-1599,1675-1679,3773-3776` 与 `atrium-primitives.tsx:155-209`）：

| 挂载点 | 父容器与同级节点渲染方式 | 最终视觉队列（当 `showFoldRow === true`） | 上一个可见行 `last` 实参 | `InactiveFoldRow` 树线/缩进参数与端点规则 |
| --- | --- | --- | --- | --- |
| 1. 单仓项目组（`ProjectGroupSection` L1675-1679） | `<View style={styles.projectGroupChildren}>`（`paddingLeft: 10, paddingTop: 2`）；同级为 `SingleWorkspaceRow`（**无** `TreeConnectors`） | `[...visibleEntries, InactiveFoldRow]`（全未活跃时仅 `[InactiveFoldRow]`） | `N/A`（`SingleWorkspaceRow` 不使用 `TreeConnectors`） | 不传 `treeConnector`；`indentLeft={10}`（与 `SingleWorkspaceRow` L1332/L1504 `paddingLeft: 10` 平齐）；零断悬线 |
| 2. 单仓多根工作区（`SingleWorkspaceRow` L1584-1599） | 外层 `<View style={{ marginBottom: 2 }}>` 下直接渲染 `SubAgentBranch`（`depth={0}, continues={[]}`，内部 L421 渲染 `<TreeConnectors />`，`paddingLeft: slotX(0) = 32`） | `[...visibleRoots, InactiveFoldRow]`（全未活跃时仅 `[InactiveFoldRow]`；手动展开后 `visibleRoots` 含全部有序项，`InactiveFoldRow` 仍在末尾作收起手柄） | `last={index === visibleRoots.length - 1 && !showFoldRow}`（有折叠条时最后一个 `SubAgentBranch` 的 `last=false`，其下展开子代 `childContinues` L390 自动延续 `column=0` 竖线穿底进入折叠条！） | **`treeConnector={{ depth: 0, continues: [] }}`**：内部设 `paddingLeft: slotX(0)` 并渲染 `<TreeConnectors continues={[]} last={true} color={palette.guide} />`。竖线从 `top: -2` 接续上方工作区/最后兄弟（或子代）直达 `CONNECT.elbowY` 止步并向右画弯头横线指向箭头，绝不断线、绝不悬垂！ |
| 3. 多仓聚合根区（`MultiRepoWorkspaceSection` L807-822） | `<View style={{ paddingLeft: 6, overflow: "visible" }}>` 下先渲染 `DirectWorkspaceAgentRow`（`paddingLeft: 18`，**自身无** `TreeConnectors`，其子代 L1234 固定 `continues={[false]}`），随后接 `repoSessionGroups` | `[...visibleUnassigned, InactiveFoldRow, ...repoSessionGroups]`（全未活跃时 `InactiveFoldRow` 紧贴工作区头下方、位于首个子仓之上） | `DirectWorkspaceAgentRow` 传入 `last={index === visibleUnassigned.length - 1 && !showUnassignedFoldRow}`（保持契约一致） | 不传 `treeConnector`；`indentLeft={18}`（与 `DirectWorkspaceAgentRow` L1102 与子仓行 L862 `paddingLeft: 18` 严格平齐）；零断悬线 |
| 4. 多仓子仓内会话（`MultiRepoWorkspaceSection` L1010-1028） | `<View style={{ paddingLeft: 16 }}>` 内渲染 `DirectWorkspaceAgentRow`（`paddingLeft: 18`，**自身无** `TreeConnectors`，`hideRepoBadge={true}`） | `[...visibleRepoRoots, InactiveFoldRow]`（全未活跃时仅 `[InactiveFoldRow]`；`group.agents.length === 0` 时 `hasSessions=false` 不渲染） | `DirectWorkspaceAgentRow` 传入 `last={index === visibleRepoRoots.length - 1 && !showRepoFoldRow}` | 不传 `treeConnector`；`indentLeft={18}`（叠加容器 `paddingLeft: 16`，与归位子会话行 `16 + 18` 严格平齐）；零断悬线 |

- **视觉、排版与事件守卫**：
  - 容器：`<Pressable>`，无重外边框、无卡片阴影；当传入 `treeConnector` 时设 `position: "relative"`, `paddingLeft: slotX(treeConnector.depth)` 并挂 `<TreeConnectors continues={treeConnector.continues} last={true} color={palette.guide} />`；否则设 `paddingLeft: indentLeft ?? 10`。
  - 高度与触控热区：统一 `minHeight: ROW.minHeight`（`36px`）、`paddingVertical: ROW.paddingVertical`（`8px`）、`marginBottom: ROW.gap`（`2px`），与 `SubAgentBranch`/`DirectWorkspaceAgentRow` 共享完全一致的 `CONNECT.elbowY = ROW.paddingVertical + TITLE_LINE / 2`（`18px`）弯头纵坐标，满足桌面 `>=32px` 与窄屏 `>=36px` 触控指标且树线弯头严丝合缝居中对齐图标。
  - 内联内容（`flexDirection: "row", alignItems: "center", gap: 6`）：
    - 折叠图标：`<Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={palette.muted} />`（均为白名单图标，隔离在独立文件，零影响 `MultiRepoSidebar.tsx` 8 箭头守卫）。
    - 文案：`<Text numberOfLines={1} style={{ fontSize: 12, lineHeight: TITLE_LINE, color: palette.muted, opacity: 0.85, fontVariant: ["tabular-nums"] }}>`：`未活跃会话 · ${count}` 或 `未活跃工作区 · ${count}`。
  - 交互态与防冒泡守卫：
    - `opacity: disabled ? 0.45 : 1`；`hover` 浅底 `palette.hover`（`borderRadius: 6`），`pressed` `palette.pressed`。
    - `disabled={disabled}` + `onPress={(e) => { e.stopPropagation(); if (disabled) return; onToggle(groupKey); }}` + `accessibilityState={{ expanded, disabled }}` + `testID={`inactive-fold-${groupKey}`}`，绝不触发父级工作区/项目组导航，搜索禁用态鼠标/键盘均无效。

## 5. 数据、状态、缓存与兼容

### 5.1 持久化与内存状态边界

```mermaid
stateDiagram-v2
    state "默认值 status (migrated: true)" as S_STATUS
    state "手选 default/recent_activity/newest/name (migrated: true)" as S_CUSTOM
    state "历史自动写盘 default (无 migrated 标记)" as S_LEGACY
    [*] --> S_STATUS: 全新存储 / 坏值回退
    S_LEGACY --> S_STATUS: sanitizeState 内存直迁为 status + true (纯读不写盘，下次真实写入落盘)
    S_STATUS --> S_CUSTOM: 用户点击 ↑↓ 菜单或设置页选择
    S_CUSTOM --> S_STATUS: 用户切回按状态
```

- **缓存与状态归属**：
  - `sidebarSortMode`：Web 存 `localStorage["paseo-multi-repo.ui-state.v1"]`（含 `sidebarSortDefaultMigrated: boolean`），Native 存 SDK `sidebar_sort`（`scope: "device"`）；严禁写入 `ui_state`。
  - `expandedInactiveGroups`：仅存在于 `MultiRepoSidebar` 局部 `useState`，不写 `localStorage`、不写 `ui_state`。

## 6. 消费者/提供方兼容矩阵（分 Web 与 Native）

| CONTRACT | 历史数据 / 代码组合 | 组合行为 | 必须保持的 AC | 验证方法 | 不兼容时处置 |
| --- | --- | --- | --- | --- | --- |
| `CONTRACT-01/02` | 新版 Web + 空存储 / 损坏排序值 | `sanitizeState` 归一 `"status"` + `migrated: true`，不丢其余折叠字段 | `AC-01,11` | `ui-store.test.ts` | 无 |
| `CONTRACT-01/02` | 新版 Web + 历史未迁移 `{ sidebarSortMode: "default" }` | `sanitizeState` 内存直迁 `"status"` + `migrated: true`（不写盘）；首次正常折叠/写盘自然落盘 `status/true` | `AC-01,11` | `ui-store.test.ts` | 允许用户通过 `↑↓` 手动切回 `"default"` |
| `CONTRACT-01/02` | 新版 Web + 双标签页并发或写盘失败重试 | 「A 已提交落盘、B 未收 `storage` 事件先切折叠」时，B 写盘前合并最新 `default/true`；排序写失败保留 `pendingSortPreference` 并支持同值重试/事件与普通写优先落盘 | `AC-11` | `ui-store.test.ts`（双标签 + 失败注入） | `localStorage` 无原子 CAS，亚毫秒真读写交错或同时显式切排序遵循 last-write-wins |
| `CONTRACT-01` | 新版 Native + 空文档 `{}` / 历史显式 `"default"` / 坏值 `{ sidebarSortMode: "corrupted" }` | 空文档默认 `"status"`；历史显式 `"default"` **原样保持 `"default"`**；坏值经读恢复 `preprocess` 变为 `"status"`，两入口维持 `ready` 不锁死 | `AC-01,11` | `sidebar-sort.test.ts` | 提交接口仍用严格 `SidebarSortModeSchema` 拒绝非法参数 |
| `CONTRACT-02` | **Web 回滚**至旧插件代码 + `localStorage` 已写入 `"status"` | 旧版 `sanitizeSidebarSortMode` 不认 `"status"`，静默回退 `"default"`，不崩溃 | `AC-11` | 回滚静态核查 | 旧版安全降级，可接受 |
| `CONTRACT-01` | **Native 回滚**至旧插件代码 + `sidebar_sort` 已写入 `"status"` | 旧版 `SidebarSortSettingsSchema` 不含读恢复 `preprocess`，`useSafeSettings` 会返回 `status: "invalid"`（`contracts.d.ts:352-355`），导致旧 `RepoSetsScreen.tsx:164-189` 选择器禁用（注：L588 重置属于 L198 `pluginSettings` 而非 `sidebarSortSettings`）且 `NativeSidebarSortSync`（L1695-1696）停止更新；且本机实查 `~/.paseo/plugin-settings/paseo-multi-repo/` 仅存 daemon 级 `settings.json`，不含客户端设备级 `scope: "device"` `sidebar_sort` 文档 | `AC-11` | 旧版 Schema 回滚复核 | **Native 回滚契约（如实锁定）**：<br/>• **路径 A（唯一受支持的无损回滚路径）**：回滚插件版本**之前**先在侧栏 `↑↓` 或设置页将排序切回旧合法值（`"default"` / `"recent_activity"` / `"newest"` / `"name"`），随后再回滚插件并执行 `paseo plugin reload paseo-multi-repo`。<br/>• **路径 B（未按前置步骤的意外回滚 · 明确已知限制）**：因 `scope: "device"` 的 `sidebar_sort` 存于客户端设备本地存储且旧版 `RepoSetsScreen.tsx:164-189` 无单文档重置按钮（`:588` 仅重置 `pluginSettings`），意外回滚后旧端读 `"status"` 会进入 `invalid` 且**无法通过改 `~/.paseo/` 恢复**，须通过「向前升级至含 `preprocess` 恢复逻辑的新版插件」或「清理客户端设备本地存储/重装客户端」恢复 |

## 7. 发布、门禁与回滚步骤

1. **发布与验收门禁（统一口径）**：
   - 经 Gate 1–4 审批 → 按 `to-tickets` 拆票并执行 TDD（RED → GREEN）→ `cd paseo-multi-repo && npm run check`：
     - `tsc --noEmit` 0 错、`tests/e2e/*.mjs` 语法 0 错、全部非基线隔离单测 **100% 通过（0 新增失败）**；
     - 基线 `397fe0c` 既有的 `tests/provisioner.test.ts` 精确失败树——**3 个叶断言**（`tracked` / `untracked` / `unpushed`，均带 `AssertionError [ERR_ASSERTION]: Missing expected rejection.` + `expected: /ROLLBACK_INCOMPLETE/` + `operator: 'rejects'`）及其**导出的 2 个父汇总**（`创建失败补偿保留已改变的 worktree`、`provisioner 真实 Git 仓全链路集成测试`，合计 5 失败）按叶路径+签名及导出关系隔离登记；**任何新增叶失败（含同父 `创建失败补偿保留已改变的 worktree` 或 `provisioner 真实 Git 仓全链路集成测试` 下新增失败）即阻断**，且如实记录原始退出码不冒充全绿；
   - 性能微基准：锁定唯一执行入口 **`paseo-multi-repo/scripts/bench-sidebar-model.ts`**（单进程 `cd paseo-multi-repo && node --import tsx scripts/bench-sidebar-model.ts`，50 个工作区合计 200 个会话，平均每工作区 4 会话含嵌套子 Agent；10 次预热 + 50 次实测，中位数 `< 20ms`，P95 采用 nearest-rank 算法 `sorted[Math.ceil(0.95 * n) - 1]`）；
   - 新建 `--ssf001` 真 Chrome 隔离 E2E（含安全隔离 MSG 回归）全绿 + 改造前后 `@2x` 实拍对比图 → 独立 CR + QA 收口 → 合并主干并执行 `paseo plugin reload paseo-multi-repo && paseo plugin ls`。
2. **分端回滚方案**：
   - 本次无 DB DDL、无服务端 RPC 变更。发现异常时 `git revert` 合并提交并重跑 `paseo plugin reload paseo-multi-repo`：
     - **Web 端**：残留 `"status"` 由旧版 `sanitizeSidebarSortMode` 自动清洗回 `"default"`，无需人工干预。
     - **Native 端**：
       - **路径 A（唯一受支持的无损回滚路径）**：执行 `git revert` / 回滚插件版本**之前**，先在侧边栏 `↑↓` 菜单或设置页将排序切回旧合法值（`"default"`/`"recent_activity"`/`"newest"`/`"name"`），随后再回滚插件并执行 `paseo plugin reload paseo-multi-repo`。
       - **路径 B（未按前置步骤的意外回滚 · 明确已知限制）**：因 `scope: "device"` 的 `sidebar_sort` 存于客户端设备本地存储（2026-12-02 本机实查 `~/.paseo/plugin-settings/paseo-multi-repo/` 仅存 daemon 级 `settings.json`，不含 `sidebar_sort` 文档），且旧版 `RepoSetsScreen.tsx:164-189` 无单文档重置按钮（`:588` 仅重置 `pluginSettings`），未按路径 A 事前切回而意外回滚后，旧端读 `"status"` 会进入 `invalid` 且无法通过改 `~/.paseo/` 恢复，须通过「向前升级至含 `preprocess` 恢复逻辑的新版插件」或「清理客户端设备本地存储/重装客户端」恢复。

## 8. 测试接缝与可观测性

| 模块 / DEC | 既有或锁定可控接缝 | 04 拟采用 DATA / MOCK | 能测 / 不能测 |
| --- | --- | --- | --- |
| `sidebar-status.ts` & `sidebar-model.ts` | 纯 TS 输入/输出，无 React/RN/IO 依赖；**唯一微基准入口 `paseo-multi-repo/scripts/bench-sidebar-model.ts`**（`node --import tsx scripts/bench-sidebar-model.ts`，nearest-rank P95 `sorted[Math.ceil(0.95 * n) - 1]`） | 构造 5 档状态 + 原型键（`constructor`/`toString`/`__proto__`）+ 跨仓归位后代 + 单仓/多仓双路径深嵌套选中（含切共享祖先与切离恢复）+ 折叠项目头/单仓父会话搜索 + 时间边界 + 50 工作区合计 200 会话性能夹具 | 100% 确定性覆盖排序、跨仓 `effectiveBucket`、选中穿透、搜索展开与中位数/P95 耗时 |
| `ui-store.ts` & `sidebar-sort-submit.ts` & Native 双消费入口 | 1) Web：`tests/ui-store.test.ts:30-60,300-325`（`installFakeWindow()` + `try/finally` 恢复 + storage 订阅接缝 + `reloadUiStoreFromStorage()` + `pendingSortPreference` 失败重试台账）；<br/>2) Native 双消费入口纯辅助接缝：在 `client/settings/sidebar-sort-submit.ts` 提取 `resolveNativeSortMode(settings)` 与 `syncNativeSortSettings(settings, setMode)`（或等效纯函数）供 `NativeSidebarSortSection`（`RepoSetsScreen.tsx:164-191`）与 `NativeSidebarSortSync`（`MultiRepoSidebar.tsx:1684-1707`）共同消费，单测以**共享可变 `SettingsState` 桩**同时驱动两入口 | 伪造新旧 `localStorage` 快照（未迁移 `"default"`、手选 `"default"`、坏值、双标签「A 提交后 B 未收事件写」、配额写失败后同值重试与 `storage` 事件保留）及共享可变 `SettingsState` 桩（含 `revision` 递增、`save=false`/抛错触发提示 + `reload()` + 解锁及与 `ui_state` 11 字段隔离） | 覆盖冷读迁移、普通写回、失败重试、跨标签非原子并发边界、Native 双入口同文档同步与错误恢复；单测桩不代替真实 Native 真机渲染 |
| `InactiveFoldRow.tsx` & `MultiRepoSidebar.tsx` | AST 静态扫描（`typescript` compiler API）+ 真实 Chrome E2E（新建 `--ssf001` 专项 + 隔离 daemon） | `DATA-06` 通过宿主真实创建多仓 + 单仓 B/C 工作区与各状态会话，真实点击 `sidebar-sort-btn`、设置页、折叠条、禁用态坐标/键盘、双路径深层路由选中跳转与切走恢复 | 真浏览器 E2E 实测桌面/窄屏、亮/暗色几何零交叠、`TreeConnectors` 端点无断悬、零 console 报错及 `page.reload()` |

## 9. Gate 3 与评审记录

- [x] `01`/`02` 的全部 `REQ/AC`、`IMP/RISK` 均已映射至 `CONTRACT-SSF001-01..05` 与 `DEC-SSF001-01..06`。
- [x] `v1.3` 已完整关闭 CR R3 报告 `cr-spec-gate1-4-r3-verify.md` 中归属 Gate 3 的全部剩余阻塞项（P0-02、P1-03）。
- [x] 兼容矩阵与回滚方案已如实锁定 Native 路径 A 唯一无损回滚与路径 B 已知限制（移除未证实 `~/.paseo/` 文件改写），并严格区分 P0-02 旧路径独占键全部退出与四集合全局为空边界。
- [ ] 待独立 `cr` R4 定向复核关闭全部 P0/P1 后，由 `qa` 对齐 `04-test-plan.md` 并由 `led` 核验绑定 `v1.3` 文件 SHA-256 为 `Approved`（源码基线与规格指纹分离登记）。

| 评审版本 / 基线 | 作者 | 评审人/独立性 | led核验 / 用户决策 | 日期 | 结论及处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01 v1.0, 02 v1.0` | `fe` | `cr`（独立 `reviewer`，Codex `9f4b94c7`） | 用户已确认 6 项口径及方案 A；`led` 已复核问题清单 | `2026-12-02` | `CHANGES_REQUESTED`（Gate 3：P0-01/02、P1-01..06、P1-09、P2-01..03；见 `/tmp/opencode/paseo-sidebar-status-sort/cr-spec-gate1-4.md`） | `b603c92a182e4c5677fcfc9e4276f9e22d1becde22b6901aeaee9977b34e0cc2` |
| `v1.1` / `01 v1.1, 02 v1.1` | `fe` | `cr`（独立 `reviewer`，Codex `0a98e8a1`） | 沿用同一已授权 6 项口径及方案 A；`led` 已复核 R2 问题清单 | `2026-12-02` | `CHANGES_REQUESTED`（R2 报告 `cr-spec-gate1-4-r2.md`：P0-02、P1-02/03/05/09、P2-01/03） | `0b1cecb1d30f66c0b2a3628c04f8382131dfdd0f2056fe1d24d0b780e1439b10` |
| `v1.2` / `01 v1.2, 02 v1.2` | `fe` | `cr`（独立 `reviewer`，R3 `cr-spec-gate1-4-r3-verify.md`） | 沿用同一已授权 6 项口径及方案 A；`led` 已复核 R3 剩余阻塞项 | `2026-12-02` | `CHANGES_REQUESTED`（Gate 3：P0-02 四集合全空示例含无关顶层项目/多仓、P1-03 虚列 `~/.paseo/` 事后文件改写路径 B） | `75279e18f7ae35405b55bdbedba3ca4f7e58b784158bd2386c093bcbb5d3a4bd` |
| `v1.3` / `01 v1.2, 02 v1.3` | `fe` | 待独立 `cr` R4 定向复核 | 沿用同一已授权 6 项口径及方案 A；待 `led` 核验 | `2026-12-02` | `InReview`（已收口 R3 归属 Gate 3 的 P0-02 与 P1-03，待定向复核确认） | 待复核锁定 |
