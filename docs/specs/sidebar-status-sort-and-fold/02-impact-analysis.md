# 02 · 影响范围与风险分析：侧边栏按状态排序与未活跃会话默认折叠（SSF-001）

> 先读 [使用与来源索引](README.md)。依据处于 `InReview` 的 [01 PRD](01-prd.md)（`v1.2`），分析当前基线 `397fe0c` 的直接变更、只回归调用方、测试影响面与失效风险。参考 S04（IEC 60812:2018）失效分析思路。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `SSF-001`（本地 Markdown 规格驱动；无外部 Issue Tracker） |
| 文档视角 / 归属服务 | 单仓 · `paseo-multi-repo` |
| 文档 ID / 模板修订 | `DOC-SSF001-02` / `v2.0` |
| 文档版本 / 源码基线 | `v1.3`（依据 Gate 1–4 复核 R3 `cr-spec-gate1-4-r3-verify.md` 仅收口 P1-03 Native 回滚契约与本机实查限制）/ 源码基线 `397fe0c2967859b3940b0903b02be72375447583`（分支 `feat/sidebar-status-sort-fold`） |
| 文档状态 | `Approved`（`led` 核验 R1/R2/R3 全部阻塞闭环，绑定 `v1.3` 指纹 `4243ce75731207c3138496df0fd30b83b2b728aef66b9354965262ba9ef4daf1`） |
| 作者 / 责任人 | `fe`（`paseo-multi-repo` 现状核验与影响分析）/ `led`（总影响面责任人） |
| 贡献人 / 各服务设计人 | `fe`（源码与测试盘点）、`qa`（`04-test-plan.md` 风险覆盖与可测性输入） |
| 独立评审人 / led 核验人 | `cr`（独立 `reviewer` Agent，R1 `cr-spec-gate1-4.md`、R2 `cr-spec-gate1-4-r2.md`、R3 `cr-spec-gate1-4-r3-verify.md`，待 R4 定向复核） / `led` |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [01 PRD](01-prd.md)（`v1.2`）、[03 技术方案](03-tech-spec.md)（`v1.3`）、[04 测试方案](04-test-plan.md)（`v1.2`） |
| 共享总纲 / 共享契约 | `N/A`（单仓单插件 `paseo-multi-repo` 变更，不涉及跨仓共享总纲） |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold`（分支 `feat/sidebar-status-sort-fold`） |
| 适用 / 裁剪 | 全文适用；`MQ/事件`、`数据表/DDL` 维度不适用并附核查依据 |
| Gate / 审批对应版本 | `Gate 2` / 待 R4 定向复核关闭后绑定 `v1.3` 文件 SHA-256（源码基线与规格指纹分离登记） |

## 1. 分析输入、工作区与版本

### 1.1 需求到变更假设

| IMP ID | REQ/AC | 当前行为与来源 | 期望变化 / 拟修改范围 | 可能受波及入口 | 尚未证实的假设 |
| --- | --- | --- | --- | --- | --- |
| `IMP-SSF001-paseo-multi-repo-01` | `REQ-01` / `AC-01,11` | `shared/schema.ts:499-508` 定义 4 档严格枚举 `SidebarSortModeSchema` 与 `SidebarSortSettingsSchema`，默认 `"default"`（且对未知值直接失败，令 `@getpaseo/plugin` `useSafeSettings` 进入 `invalid` 状态，`contracts.d.ts:352-355`）；`sidebar-sort-submit.ts:11-58` 维护 4 档选项与提交恢复；`ui-store.ts:126-143,336-368,451-458,1252-1293,1740-1745,2124-2129` 写盘总会带当前排序值（从未改动者通常为 `"default"`），同值再次调用在 `:1278` 早退，且无排序待提交内存台账；`RepoSetsScreen.tsx:164-189,198,588` 与 `MultiRepoSidebar.tsx:1684-1706,1726` 原生冷启动初值为 `"default"`（旧版 `invalid` 时仅禁选择器，L588 重置属于 `pluginSettings` 而非 `sidebarSortSettings`） | 新增 `"status"` 并提升为新默认；`SidebarSortModeSchema` 维持严格枚举用于提交校验，`SidebarSortSettingsSchema` 拆出持久化读恢复 `preprocess` 防原生两消费入口进 `invalid` 锁死，并抽出可测纯辅助接缝连接 `NativeSidebarSortSection` 与 `NativeSidebarSortSync`；`SIDEBAR_SORT_OPTIONS` 扩为 5 档（`按状态` 置顶）；Web 端在 `sanitizeState` 内存直迁未迁移 `"default"` 并写入 `sidebarSortDefaultMigrated: true`，`updateState` 未改排序写盘前读盘合并另一标签页已提交排序（声明 `localStorage` 无原子 CAS，亚毫秒真交错为 last-write-wins），同时新增内存 `pendingSortPreference` 台账在写失败时保留排序选择、绕开 `:1278` 支持同值重试并在 `storage` 事件/后续普通写优先保留落盘；Native 保持 `sidebar_sort` 与 `ui_state` 严格隔离并补齐事前/事后可执行回滚步骤 | 侧栏 `↑↓` 工具栏按钮与弹窗、`RepoSetsScreen` 设置页、Web `localStorage`（含双标签与失败重试）、Native `sidebar_sort`（含回滚旧版恢复） | 历史 Web 用户真实 `localStorage` 中是否存在极少数手选过 `"default"` 的存量快照（见 `RISK-01`） |
| `IMP-SSF001-paseo-multi-repo-02` | `REQ-02,03` / `AC-02,03,04,10` | `atrium-primitives.tsx:8,306-327` 定义 `Bucket` / `URGENT` / `agentBucket` / `workspaceBucket` / `mostUrgent`（依赖 `react-native`）；`sidebar-model.ts:310-466,728-851,1445-1785` 实现 4 档排序（接受 `Date.parse` 可解析有限时间），`buildAgentForest` 先排扁平 `A[]` 再构子树（L444-445,465），`partitionMultiRepoAgents` 先分桶再统计归位计数（L800-842），且 `review-comments-model.ts:405-419` 省参调用 `partitionMultiRepoAgents` | 抽离零 RN 依赖的 `client/sidebar/sidebar-status.ts`（`atrium-primitives.tsx` 重导出兼容，采用 `Object.prototype.hasOwnProperty.call` 防原型键）；`buildAgentForest` 改为先自底向上构树并按完整同 Host、断环父链预先计算 `effectiveBucket` 与 `activityMs`，再按 `(rank, activityMs, index)` 排同级节点；`partitionMultiRepoAgents` 分桶前先对全量 `wsAgents` 计算 `effectiveBucketByAgentKey` 并回填到聚合区与子仓森林节点（保留归位唯一性与既有父行右侧圆点显示语义）；保留纯函数可选 `sortMode` 默认 `"default"` 以零影响保护 `review-comments-model.ts`，消费入口统一显式传入 `"status"` 偏好 | `buildUnifiedSidebarModel`、`sortUnifiedSidebarItems`、`sortWorkspaceEntries`、`partitionMultiRepoAgents`、`buildAgentForest`、`review-comments-model.ts`（仅回归保护） | 50 个工作区合计 200 个会话在真实数据结构下的微基准耗时需编码后通过 `scripts/bench-sidebar-model.ts` 单进程实测（中位数 `< 20ms` 与 nearest-rank P95） |
| `IMP-SSF001-paseo-multi-repo-03` | `REQ-04,05,06,07` / `AC-04..10` | `sidebar-model.ts:1700-1705`（决策 C）过滤普通 0 会话非当前无 `meta` 单仓工作区；`sidebar-model.ts:1648-1669,859-901` 仅支持搜索过滤与多仓搜索临时展开 `collectSearchExpandedKeys`；`MultiRepoSidebar.tsx` 在 4 处既有折叠门（`collapsedProjectGroups` L1675-1679,2574-2583；`collapsedMultiWorkspaces` L663-676；`collapsedMultiRepos` L834-837,1009-1028；`expandedParentAgents` L367-372,1067-1072,1300-1307,1465-1478,1584-1598）之上无未活跃折叠能力，且 `ProjectGroupSection` 未在搜索态强制临时展开并禁用头折叠按钮、`SingleWorkspaceRow` 单根分支（L1304,1475）与多根分支（L1592）未接 `tempExpandedParentKeys` | 新增纯函数 `partitionInactiveItems`（输出 `visibleItems`、`foldedItems`、`collapsibleCount`、`showFoldRow`，**`isExempt(item)` 选中豁免在搜索态与非搜索态完全一致**）与 `collectActiveSelectionExpandedKeys`（按 real host-scoped `activeWorkspaceKey`/`activeAgentKey` 计算单仓/多仓两条平级深链的渲染期全祖先穿透键 `{ projectGroupKeys, multiWorkspaceKeys, multiRepoKeys, parentAgentKeys }`，切至共享祖先兄弟时仅撤销独占临时展开、切离全部共享祖先后 4 集合均空并恢复全部原手动态）；扩展 `collectSearchExpandedKeys` 覆盖单仓工作区父会话树，且 `hasSearchQuery === true` 时强制 `ProjectGroupSection` 渲染期临时展开并禁用项目头折叠按钮（同 BO-02，未命中子仓保持原折叠态）；保留决策 C 与两级独立展开；搜索优先于非匹配当前选中；渲染期临时展开绝不写 `ui-store` 或 `expandedInactiveGroups` | `MultiRepoSidebar.tsx` 的 `ProjectGroupSection`（搜索强制临时展开+禁用头折叠+项目折叠条）、`SingleWorkspaceRow`（单根/多根补接 `tempExpandedParentKeys` + 多根工作区内层折叠）、`MultiRepoWorkspaceSection`（工作区门 + 聚合区 + 各子仓门与内层折叠）、`SubAgentBranch`、`DirectWorkspaceAgentRow` | 既有单测/E2E 中大量创建 `done` 态夹具的用例在默认折叠后会被收拢（见 §2.3 测试盘点） |
| `IMP-SSF001-paseo-multi-repo-04` | `REQ-08` / `AC-09,11,12` | `MultiRepoSidebar.tsx:2603-2621` 工具栏 `↑↓` 按钮在 `sortMode !== "default"` 时高亮；`atrium-primitives.tsx:155-209` `TreeConnectors` 由 `last` 控制末端收尾（当前仅 `SubAgentBranch` L421 使用）；`tests/sidebar-icon-chevron-order.test.ts:125-138,376-383` 严格断言 `MultiRepoSidebar.tsx` 内折叠箭头 `Icon`（`ChevronRight`/`ChevronDown`）总数恰好为 `8` | 新增独立组件 `client/sidebar/InactiveFoldRow.tsx` 渲染方案 A 树枝内联轻折叠条（避免破坏 `MultiRepoSidebar.tsx` 8 处箭头 AST 守卫）；4 处挂载点按真实视觉队列调整前项 `last` 并在单仓 `SubAgentBranch` 尾行挂接真实 `TreeConnectors`（零断线/零悬线）；`isNonDefaultSort` 改为 `sortMode !== "status"`；搜索态 `disabled={hasSearchQuery}` + `opacity: 0.45` + 事件守卫 | `MultiRepoSidebar.tsx`、`InactiveFoldRow.tsx`、亮暗主题与窄屏触控几何、Web E2E | 窄屏 `390×844` 下折叠条内联点击热区 `>=36px` 与 `TreeConnectors` 像素端点对齐需真浏览器 E2E 实拍校验 |

### 1.2 仓库与实际工作区映射

| 服务 / 角色 | 仓库标识 | Repo root / actual worktree 绝对路径 | branch / commit / 未提交差异指纹 | 变更性质 / 入口 | 文档与证据位置 |
| --- | --- | --- | --- | --- | --- |
| `FE` / `paseo-multi-repo` | `paseo-plugins` | `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold` | `feat/sidebar-status-sort-fold` / `397fe0c2967859b3940b0903b02be72375447583` / 仅含 `?? docs/specs/sidebar-status-sort-and-fold/`（另为跑基线创建 `paseo-multi-repo/node_modules` 符号链接，因 `.gitignore` 写 `node_modules/` 尾部斜杠而显示 `?? paseo-multi-repo/node_modules`，收口前移除） | 直接修改 / `paseo-multi-repo` 客户端与 `shared/schema.ts` | 本工作区 `docs/specs/sidebar-status-sort-and-fold/` |
| `session-dock`（兄弟插件） | `paseo-plugins` | 同仓 `session-dock/` | `397fe0c`（已独立完成子 Agent 状态排序） | 已核实排除（不改） | `session-dock/shared/subagents.ts` |

| 服务 / 分析时间 | 物理源码版本与 dirty 状态 | 索引工具 / 实际可用 | 索引路径与同源性核对 | 限制说明 |
| --- | --- | --- | --- | --- |
| `paseo-multi-repo`（`2026-12-02`） | `397fe0c`，业务/测试源码 0 改动 | `rg` + `read_file` 分段直读源码与 AST 单测 | 直接读取当前 worktree `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold/paseo-multi-repo/` 实文件行号，100% 同源 | 不依赖外部聚合索引；动态交互与布局待 Gate 4 实测 |

## 2. 影响依赖视图

### 2.1 插件内模块影响图

```mermaid
flowchart LR
    SCH["shared/schema.ts<br/>严格枚举 + 读恢复 Schema<br/>直接修改：IMP-01"] --> SUB["client/settings/sidebar-sort-submit.ts<br/>SIDEBAR_SORT_OPTIONS (5档)<br/>直接修改：IMP-01"]
    SCH --> UIS["client/store/ui-store.ts<br/>默认 status / 迁移 / 跨标签合并<br/>直接修改：IMP-01"]
    SUB --> SET["client/settings/RepoSetsScreen.tsx<br/>设置页排序下拉<br/>直接修改：IMP-01"]
    SUB --> SB["client/sidebar/MultiRepoSidebar.tsx<br/>排序菜单 + 4处折叠 + 祖先穿透<br/>直接修改：IMP-01,03,04"]
    UIS --> SB
    UIS --> SET
    STAT["client/sidebar/sidebar-status.ts<br/>(新增) Bucket 权重与聚合<br/>直接修改：IMP-02"] --> ATR["client/sidebar/atrium-primitives.tsx<br/>重导出状态纯函数<br/>直接修改：IMP-02"]
    STAT --> MOD["client/sidebar/sidebar-model.ts<br/>跨仓有效态 / 排序 / 分区 / 选中穿透<br/>直接修改：IMP-02,03"]
    MOD --> SB
    FOLD["client/sidebar/InactiveFoldRow.tsx<br/>(新增) 方案 A 树枝折叠条 + TreeConnectors<br/>直接修改：IMP-03,04"] --> SB
    MOD -.-> REV["client/changes/review-comments-model.ts<br/>只回归保护（省参保持 default）"]
    SB -.-> DEV["client/store/use-device-ui-store-sync.ts<br/>已核实排除（11字段隔离）"]
    MOD -.-> SD["session-dock/<br/>已核实排除"]
```

### 2.2 符号与数据流调用链

```mermaid
flowchart LR
    S1["useWorkspaces / useAgents<br/>MultiRepoSidebar.tsx:1816-1882"] -->|"透传 sortMode (消费边界默认 status)"| S2["buildUnifiedSidebarModel<br/>sidebar-model.ts:1568-1785 (省参保 default)"]
    S2 -->|"全量 wsAgents 自底向上"| S4["computeEffectiveBuckets + buildAgentForest / partitionMultiRepoAgents<br/>sidebar-model.ts:406-466,728-851"]
    S4 -->|"status 排序"| S3["sortUnifiedSidebarItems & sortWorkspaceEntries<br/>sidebar-model.ts:1472-1563"]
    S2 -->|"Model + activeKeys"| S5["collectActiveSelectionExpandedKeys + collectSearchExpandedKeys<br/>sidebar-model.ts"]
    S5 -->|"4 处作用域列表"| S6["partitionInactiveItems<br/>sidebar-model.ts (新增)"]
    S6 -->|"渲染折叠条 + 真实 TreeConnectors"| S7["InactiveFoldRow<br/>InactiveFoldRow.tsx (新增)"]
```

### 2.3 影响清单与边界

#### A. 生产源码直接修改与只回归清单

| IMP ID / REQ | 服务 / 模块 | 文件:行或符号 | 影响类型 | 行为/契约变化及处置 | 证据 ID / 级别 | 关联 RISK / 03设计 |
| --- | --- | --- | --- | --- | --- | --- |
| `IMP-01` / `REQ-01` | `shared` | `shared/schema.ts:499-508`（`SidebarSortModeSchema`、`SidebarSortSettingsSchema`） | 直接修改 | `SidebarSortModeSchema` 增 `"status"` 保持严格枚举用于提交校验；`SidebarSortSettingsSchema` 用 `z.preprocess` 将损坏/未知 persisted 值安全恢复为 `"status"`，防 Native `useSafeSettings` 进 `invalid` 锁死；`UiDeviceSettingsSchema`（L472-485）保持 11 字段不变 | `EVID-01` 静态核查 | `RISK-02,07`, `CONTRACT-01` |
| `IMP-01` / `REQ-01` | `settings` | `client/settings/sidebar-sort-submit.ts:11-58`（`SIDEBAR_SORT_OPTIONS`、`getSidebarSortLabel`、`submitSidebarSort`） | 直接修改/核验 | 新增 `{ value: "status", label: "按状态", description: "按紧急状态优先级与最近活跃时间排序" }` 置顶；`getSidebarSortLabel` 兜底 `"按状态"`；保留 `submitSidebarSort` 针对真实 SDK `save(): Promise<boolean>` 返回 `false` 与抛错两条恢复路径 | `EVID-01` 静态核查 | `CONTRACT-01` |
| `IMP-01` / `REQ-01` | `settings` | `client/settings/RepoSetsScreen.tsx:164-191,198,588`（`NativeSidebarSortSection`） | 直接修改 | 原生文档 loading/未就绪兜底展示值由 `"default"` 改为 `"status"`；保持 `!readySettings` 时选择器禁用防并发写；提取可测纯辅助接缝（`resolveNativeSortMode` / `syncNativeSortSettings`）与 `NativeSidebarSortSync` 共享同一 `SettingsState` 消费口径（另核实 L588 重置按钮归属 L198 `pluginSettings` 而非 `sidebarSortSettings`，旧版 `invalid` 时选择器锁定需走 §3/03 §6-7 恢复步骤） | `EVID-01` 静态核查 | `RISK-07`, `CONTRACT-01` |
| `IMP-01` / `REQ-01` | `store` | `client/store/ui-store.ts:114,139,180-185,336-368,375-496,1252-1293,1740-1745,2124-2149` | 直接修改 | `createEmptyState()` 默认 `"status"`；`sanitizeState` 在内存读到未迁移 `"default"` 或坏值时直接归一 `{ sidebarSortMode: "status", sidebarSortDefaultMigrated: true }`（纯读不写盘，后续正常写盘自然写回 `true`）；`updateState` 未改排序的普通写入前读盘合并另一标签页最新已提交 `sidebarSortDefaultMigrated: true` 排序（明确声明 `localStorage` 无原子 CAS，仅保护「Tab A 已提交、Tab B 未收 `storage` 事件执行非排序写」，亚毫秒真读写交错为 last-write-wins）；新增内存 `pendingSortPreference: { mode: SidebarSortMode; migrated: true } \| null` 台账：写失败保留并置 `storageDegraded = true`，同值重调 `setSidebarSortMode(sameMode)` 绕开 `:1278` 早退强制重试，`storage` 事件（`:1255-1262`）与后续普通写优先保留并尝试落盘，落盘成功即清空为 `null`；`serializeDeviceUiState`（L768-782）仍禁写排序字段 | `EVID-02` 静态核查 | `RISK-01,02`, `DEC-01`, `CONTRACT-02` |
| `IMP-02` / `REQ-02,03` | `sidebar` | `client/sidebar/sidebar-status.ts`（新增）、`client/sidebar/atrium-primitives.tsx:8,155-209,306-327` | 直接修改 | 抽离零 RN 依赖的 `Bucket`、`URGENT`、`STATUS_BUCKET_RANK`、`normalizeBucket`（使用 `Object.prototype.hasOwnProperty.call(STATUS_BUCKET_RANK, bucket)` 防原型键）、`getBucketRank`、`mostUrgent`、`agentBucket`、`workspaceBucket`、`computeAgentTreeUrgentBucket`、`isInactiveBucket`；`atrium-primitives.tsx` 重导出状态函数且不改 `TreeConnectors` 几何 | `EVID-03` 静态核查 | `RISK-03`, `DEC-02`, `CONTRACT-03` |
| `IMP-02,03` / `REQ-02..07` | `sidebar` | `client/sidebar/sidebar-model.ts:5,310-466,728-901,1445-1785` | 直接修改 | 1) `SidebarSortMode` 增 `"status"`，**保留** `buildAgentForest` / `partitionMultiRepoAgents` / `buildUnifiedSidebarModel` 省参默认 `"default"`（保护调用方）；2) `buildAgentForest` 先自底向上构树算 `effectiveBucket` 与 `activityMs` 再排同级已构节点；3) `partitionMultiRepoAgents` 分桶前先沿全量 `wsAgents` 完整同 Host 断环父链计算 `effectiveBucketByAgentKey` 并回填到聚合区与各子仓森林；4) 保留 L1700-1705 普通 0 会话过滤（决策 C）；5) 新增 `partitionInactiveItems` 与 `collectActiveSelectionExpandedKeys`（覆盖单仓/多仓两条平级深链及共享祖先切离恢复），并扩展 `collectSearchExpandedKeys` 覆盖单仓工作区父会话树；`chatEntries`/`botsEntries`/`repoGroups` 序不变 | `EVID-04` 静态核查 | `RISK-03,04,05`, `DEC-03`, `CONTRACT-03,04` |
| `IMP-03,04` / `REQ-05..08` | `sidebar` | `client/sidebar/InactiveFoldRow.tsx`（新增）、`client/sidebar/MultiRepoSidebar.tsx:181-196,367-422,537-556,663-676,807-842,1009-1028,1067-1102,1228-1247,1300-1318,1465-1482,1584-1599,1630-1680,1684-1707,1725-1727,2122-2132,2540-2585,2603-2621` | 直接修改 | `nativeSortMode` 初值改为 `"status"` 并显式传 `sortMode`；`NativeSidebarSortSync` 与 `NativeSidebarSortSection` 共同消费纯辅助接缝；在 4 处作用域接入 `partitionInactiveItems` + `<InactiveFoldRow />`（含单仓 `SubAgentBranch` 真实 `TreeConnectors` 与 `last` 联动）；`ProjectGroupSection` 在 `hasSearchQuery === true` 时强制渲染期临时展开并禁用头折叠按钮（同 BO-02）；接入 `collectActiveSelectionExpandedKeys` 同时覆盖 4 处既有折叠门与 4 处新折叠条（含 `SingleWorkspaceRow` 单根 L1304/L1475 与多根 L1592 透传 `tempExpandedParentKeys`）；保留展开父行右侧圆点既有 UI 语义（L388-390,1088-1089,1313-1318）；`isNonDefaultSort` 改为 `sortMode !== "status"` | `EVID-04,05` 静态核查 | `RISK-04,05,06,07,08`, `DEC-04..06`, `CONTRACT-04,05` |
| `只回归` / `REQ-02` | `changes` | `client/changes/review-comments-model.ts:405-419`（`resolveDefaultFixRoute`） | 只回归 | 无参调用 `partitionMultiRepoAgents(eligible, repos)` 读平铺桶再按 `updatedAt` 排序；因 `DEC-03` 保留 `"default"` 省参且不重排平铺桶，行为 100% 零漂移 | `EVID-06` 静态核查 | `DEC-03` |
| `只回归` / `REQ-01` | `store` | `client/store/use-device-ui-store-sync.ts:37-90` | 只回归 | `ui_state` 11 字段异步水合与写盘逻辑不改，仅回归验证与 `sidebar_sort` 隔离 | `EVID-02` 静态核查 | `CONTRACT-02` |

#### B. 既有单测与 E2E 测试影响全量盘点（关键）

| 测试文件 | 涉及行号与现有断言 | 影响分类 | 处置方式与守卫红线 |
| --- | --- | --- | --- |
| `tests/sidebar-sort.test.ts` | L25-26：`SidebarSortSettingsSchema.parse({})` 断言 `"default"` 且 `"invalid"` 失败；L279-294：省参 `buildUnifiedSidebarModel` 等价于显式 `"default"`；L791-808：断言 `SIDEBAR_SORT_OPTIONS` 4 档且 `getLabel("unknown") === "当前顺序"`；L46,73,200：`"default"` 排序不重排；L817-900：AST 校验 `sidebar-sort-btn` | **同步更新 + 守卫保留** | 同步更新 L25 默认期望为 `"status"`、明确区分“严格枚举 `SidebarSortModeSchema` 拒绝 `"invalid"`（用于提交）”与“读持久化 `SidebarSortSettingsSchema` 恢复 `"status"`（防锁死）”；**保留** L279-294 省参等于显式 `"default"` 回归（与 `DEC-03` 方案 A 一致）；更新 L791-808 为 5 档与 `"按状态"`；新增 `"status"` 全层级排序、跨仓归位后代提升、`submitSidebarSort` 真实 `save=false`/抛错用例，以及通过纯辅助接缝以共享可变 `SettingsState` 桩驱动 Native 双消费入口（核对同文档、`revision` 递增、`reload()` 解锁与 `ui_state` 隔离） |
| `tests/ui-store.test.ts` | L30-60,300-325：fake window（`try/finally` 恢复）与 storage 订阅接缝；L1537-1581：`sidebarSortMode === "default"` 及坏值回退 `"default"` | **同步更新 + 新增用例** | 同步更新默认与坏值回退断言为 `"status"`；沿用真实 `reloadUiStoreFromStorage()` 与 storage 订阅接缝，**新增**未迁移 `"default"` 冷读升级 `"status"` + 首次普通写盘后落盘 `status/true` + `pendingSortPreference` 写失败保留/同值重试/`storage` 事件保留/后续普通写优先落盘 + 「A 已提交、B 未收事件执行非排序写」跨标签防覆盖 + 手选 `"default"` 重启保留测试 |
| `tests/sidebar-model.test.ts` | 省参调用 `buildUnifiedSidebarModel` / `buildAgentForest` / `partitionMultiRepoAgents` 的既有夹具 | **零破坏兼容 + 增补新矩阵** | 因 `DEC-03` 保留纯函数省参 `"default"`，既有夹具无需大规模改参即可保持绿灯（BO-01/BO-02/MSG-001/MRS-001 零削弱）；增补 `sortMode: "status"`、原型键防御（`constructor`/`toString`/`__proto__`）、跨仓归位紧急态继承、非法 `lastActivityAt` 回退 `createdAt`、决策 C 过滤验证、B/C 两级折叠边界、`partitionInactiveItems`、单仓/多仓双路径 `collectActiveSelectionExpandedKeys`（含切共享祖先与切离全祖先恢复）及扩展 `collectSearchExpandedKeys` 矩阵 |
| `tests/sidebar-icon-chevron-order.test.ts` | L125-138：每个待测组件恰好 1 处折叠箭头；L376-383：**全局扫描 `MultiRepoSidebar.tsx` 断言恰好存在 `8` 处折叠箭头（`ChevronRight`/`ChevronDown`）** | **不可削弱的回归守卫** | 将 `InactiveFoldRow` 实现在独立文件 `client/sidebar/InactiveFoldRow.tsx` 中，`MultiRepoSidebar.tsx` 内折叠箭头数严格维持 `8` 处（`3/3` 守卫零修改通过）；另建单测覆盖 `InactiveFoldRow` |
| `tests/client-icons.test.ts` | L18-67, 78-99：递归扫描 `client/` 下全部 `.ts`/`.tsx`，校验图标名在 Paseo 0.18.1 白名单 | **不可削弱的回归守卫** | `InactiveFoldRow` 仅使用白名单（L28-29）的 `ChevronRight`/`ChevronDown`，守卫原样通过 |
| `tests/device-ui-store-sync.test.ts` | L123, 158, 175, 181：验证 `ui_state` 11 字段隔离、不写入 `sidebarSortMode` | **不可削弱的回归守卫** | 原样全通过，不改一字 |
| `tests/provisioner.test.ts` | 基线 `397fe0c` 下既有精确失败树（3 个叶用例 `tracked`/`untracked`/`unpushed` 均带 `AssertionError [ERR_ASSERTION]: Missing expected rejection.` + `expected: /ROLLBACK_INCOMPLETE/` + `operator: 'rejects'`，及其导出的 2 个父汇总 `创建失败补偿保留已改变的 worktree`、`provisioner 真实 Git 仓全链路集成测试`，合计 5 失败，见 `EVID-05`） | **基线隔离边界** | 严格按**3 个叶路径+精确错误签名**及其**2 个导出父汇总**隔离；**任何新增叶失败（含同父 `创建失败补偿保留已改变的 worktree` 或 `provisioner 真实 Git 仓全链路集成测试` 下新增失败）即阻断**，且回归报告必须如实记录 `npm run check` 原始退出码 |
| `tests/e2e/paseo-multi-repo.e2e.mjs`、`msg001-cases.mjs`、`mrs001-cases.mjs` | 1) 现有 runner L41-76,2092-2094 实况：**尚无 `--ssf001` 与 `PASEO_E2E_PLUGIN_DIR`**（`PLUGIN_ROOT_DIR` 固定 L74）；**裸 `--msg001`（或 `PASEO_E2E_MSG001=1`）不在 `IS_ISOLATED`（L69-70）中，默认 `DAEMON_PORT="6767"` 直连主 daemon 不隔离，且唯一 `verifyMsg001` 调用点（L2092-2094）受 `RUN_COMBINED_MSG001 = RUN_MRA001 && argv.includes("--msg001")`（L50）门控，单传 `--isolated --msg001` 不会执行 `verifyMsg001`**；`--isolated`（L70-73）默认走 `RUN_MRW001` 不跑 `--mrs001`（L45）；2) 既有测试创建空闲（`done`）单仓/多仓夹具默认期待立即可见 | **现状缺口 + 安全隔离修复 + 受默认折叠影响** | 明确记录 `--ssf001` runner、`PASEO_E2E_PLUGIN_DIR`、`DATA-06` 造数与**隔离 MSG 安全入口**均归**编码实施阶段同步补齐**：禁止无 `--isolated` 运行 `--msg001` 并强制隔离 home 校验，为 `--isolated --ssf001` 与隔离 MSG 回归提供真实接线（不依赖误导性的 `--isolated --msg001`）；既有 E2E 若因默认折叠影响可见性，需在对应步骤先断言折叠条或点击展开 |

#### C. 候选排除边界

| 候选排除边界 | 排除依据 / 可观察反证 | 源码适用范围 | 结论 |
| --- | --- | --- | --- |
| `session-dock/` 插件 | `session-dock` 负责单会话底部子 Agent Dock，已于 `397fe0c` 完成排序，不渲染左侧栏工作区/项目组 | `397fe0c` | 已核实排除 |
| `paseo-multi-repo/server/` 服务端 | 排序与折叠全为纯客户端视图与本地设备设置，服务端仅提供工作区/Agent 快照及 `multi_repo` 元数据 | `397fe0c` | 已核实排除 |
| 自由对话（`.paseo-chat`）与 Bots 固定区 | `sidebar-model.ts:1629-1631` 显式传入 `"default"` 不参与排序；`01-prd.md` §1.2 明确固定置顶区不折叠未活跃会话 | `sidebar-model.ts:1629-1631` | 已核实排除 |
| 普通无 `meta` 非当前 `0` 会话单仓工作区 | `sidebar-model.ts:1700-1705`（决策 C）在项目分组前已过滤，不扩入侧栏展示与项目组折叠 | `sidebar-model.ts:1700-1705` | 已核实排除 |

## 3. 契约、数据与基础设施影响

| 维度 | 变化或 N/A 理由 | 存量/新老并存风险 | 必要核查与证据 | 03 处置 / 04 验证接缝 |
| --- | --- | --- | --- | --- |
| UI/共享组件/状态/客户端 | 扩展 `SidebarSortMode`、`SIDEBAR_SORT_OPTIONS`、新增 `sidebar-status.ts` 与 `InactiveFoldRow.tsx`、`MultiRepoSidebar.tsx` 接入排序、4 处折叠与 `collectActiveSelectionExpandedKeys` | Web 旧缓存 `"default"`；Native 旧设备或回滚读取 `"status"` 进 `invalid`；双标签同时改折叠覆盖排序；AST `8` 处箭头与 `TreeConnectors` 端点 | `MultiRepoSidebar.tsx`、`atrium-primitives.tsx`、`ui-store.ts`、`sidebar-icon-chevron-order.test.ts` | `DEC-01..06`、`CONTRACT-01..05` |
| HTTP/RPC/SDK/IDL | 无服务端 RPC/HTTP 契约变更；沿用 SDK `PluginWorkspaceSnapshot.indicator`、`PluginAgentSnapshot.{status,requiresAttention,attentionReason,lastActivityAt,createdAt}` 及 `SettingsState`（`contracts.d.ts:346-366`） | 宿主旧版本（`>=0.17.5`）某些字段可能缺省；`SettingsState.save()` 返回 `false` 或抛错需触发 `reload()` | `@getpaseo/plugin/dist/client/contracts.d.ts:346-366` | `RULE-02/03` 缺失回退 `done`/`null`；`submitSidebarSort` 两条失败分支单测 |
| 数据表/索引/约束 | `N/A`：本插件无数据库或服务端持久化表结构 | 无 | `paseo-multi-repo` 无 SQL/ORM 文件 | `N/A` |
| 存量数据/历史版本 | Web `localStorage["paseo-multi-repo.ui-state.v1"]` 存量含未迁移 `"default"`；Native `sidebar_sort` 未写过为 `{}`，已手选 `"default"` 保持不变 | 升级时 Web 需一次升级未迁移 `"default"`；**回滚时 Web 降级 `"default"`，Native 旧 Schema 会将 `"status"` 判为 `invalid` 锁死两个入口** | `ui-store.ts:336-368,1252-1293`、`shared/schema.ts:499-508`、`RepoSetsScreen.tsx:175-188`、`MultiRepoSidebar.tsx:1693-1702` | `DEC-01`、`CONTRACT-01`、03 §6 分列回滚矩阵 |
| MQ/事件/异步任务 | `N/A`：无 MQ 或后台批处理任务 | 无 | `shared/schema.ts`、`client/` 静态核查 | `N/A` |
| 缓存/本地状态 | 新增内存态 `expandedInactiveGroups`（`useState`，绝不写存储）与 `pendingSortPreference`（写失败临时内存台账）；Web `ui-store` 新增 `sidebarSortDefaultMigrated: boolean`（内存直迁 `true`） | 搜索态与选中穿透均仅在渲染期生效，绝不污染 `ui_state` 或 `expandedInactiveGroups` | `ui-store.ts:375-496,768-782`、`MultiRepoSidebar.tsx:2475-2477` | `DEC-01,04` |
| 配置/密钥/路由 | 无密钥与路由配置变更；`sidebar_sort` 设备文档 `version` 保持 `1` | Native 回滚旧版后若 `sidebar_sort` 已落盘 `"status"`，旧版进入 `invalid` 且旧设置页选择器禁用（L588 重置按钮属于 `pluginSettings`）；因 `~/.paseo/plugin-settings/paseo-multi-repo/` 仅存 daemon 级 `settings.json`（不含客户端 `scope: "device"` `sidebar_sort` 文档），无文件级恢复入口，须严格按 `03` §6/§7 路径 A 事前切回，未按前置步骤意外回滚属已知限制（路径 B） | `shared/schema.ts:499-508`、`RepoSetsScreen.tsx:164-189,198,588`、`contracts.d.ts:346-365` | 03 §6 & §7 锁定路径 A 唯一无损回滚与路径 B 已知限制 |
| 鉴权/租户/审计/隐私 | `N/A`：本地单用户客户端视角裁剪 | 无 | `01-prd.md` §2.1 | `N/A` |

## 4. 证据分级与验证缺口

### 4.1 证据登记

| EVID ID | 要支持/推翻的判断 | 类型 | 基线 / 版本 / 环境 | 方法或命令、输入与观察时间 | 观察结果 / 证据绝对路径 | 能证明什么 / 不能证明什么 |
| --- | --- | --- | --- | --- | --- | --- |
| `EVID-SSF001-01` | `shared/schema.ts`、`sidebar-sort-submit.ts`、`RepoSetsScreen.tsx`、`MultiRepoSidebar.tsx`、SDK `SettingsState` 边界及本机 `~/.paseo/plugin-settings/paseo-multi-repo/` 实查 | 静态核查 + 本机目录实查 | `397fe0c` worktree + 本机 `~/.paseo/` | `read_file` 读取 `shared/schema.ts:470-515`、`sidebar-sort-submit.ts:1-58`、`RepoSetsScreen.tsx:160-210,575-605`、`MultiRepoSidebar.tsx:1684-1707`、`contracts.d.ts:340-368`，并核查本机 `~/.paseo/plugin-settings/paseo-multi-repo/`（2026-12-02） | 精确确认严格枚举会使坏值/回滚后 `"status"` 进入 `status: "invalid"`；旧版 `RepoSetsScreen.tsx:164-189` 仅渲染禁用选择器且 L588 重置归属 L198 `pluginSettings` 而非 `sidebarSortSettings`；确认 `save(): Promise<boolean>`、`reset(): Promise<boolean>`、`reload(): Promise<void>` 签名；实查 `~/.paseo/plugin-settings/paseo-multi-repo/` 仅存 daemon 级 `settings.json`，不含客户端设备级 `scope: "device"` 的 `sidebar_sort` 文档 | 能证明 Native 读恢复 `preprocess`、双消费入口纯辅助接缝的必要性，以及路径 A 为唯一受支持无损回滚路径、不存在改写 `~/.paseo/` 恢复 `sidebar_sort` 的路径 B；不能证明运行时宿主行为 |
| `EVID-SSF001-02` | Web `localStorage` 写盘、订阅合并、早退短路与批注待写台账机制 | 静态核查 | `397fe0c` worktree | `read_file` 读取 `ui-store.ts:126-185,330-375,445-470,768-782,1245-1310,1710-1745,2100-2149`（2026-12-02） | 确认写盘总会带当前 `sidebarSortMode`；`updateState` 在 `next === prev`（`:1278`）短路，且 `loadStateFromStorage()` 与 `writeLocalJson` 无原子 CAS；`ensureStorageSubscription`（`:1252-1266`）在降级期间用 `mergeExternalStateWithPendingComments`（`:451-458`）保留本地待写批注 | 能证明 `sanitizeState` 内存直置 `true`、`updateState` 写前合并的真实并发边界及 `pendingSortPreference` 失败重试台账依据；不能证明并发浏览器运行结果 |
| `EVID-SSF001-03` | `atrium-primitives.tsx` 的 `Bucket` 依赖 RN 且 `TreeConnectors` 仅用于 `SubAgentBranch` | 静态核查 | `397fe0c` worktree | `read_file` 读取 `atrium-primitives.tsx:1-327` 及 `rg -n "TreeConnectors" MultiRepoSidebar.tsx`（2026-12-02） | `atrium-primitives.tsx:2` 导入 `react-native`；`TreeConnectors`（L155-209）仅在 `SubAgentBranch`（L421）调用，按 `last` 决定竖线止于 `CONNECT.elbowY` 或穿底 | 能证明状态纯函数抽离必要性与 4 处挂载点真实树线规则；不能证明未来 DOM 像素 |
| `EVID-SSF001-04` | `sidebar-model.ts` 排序/过滤/搜索、`MultiRepoSidebar.tsx` 折叠门、8 处箭头守卫与 E2E runner 现状 | 静态核查 | `397fe0c` worktree | `read_file` 读取 `sidebar-model.ts:310-480,725-910,1440-1785`、`MultiRepoSidebar.tsx:350-450,530-690,785-1680,1684-1735,2110-2145,2470-2625,3740-3777`、`paseo-multi-repo.e2e.mjs:35-90,2085-2105`（2026-12-02） | 精确锁定：跨仓归位先算计数后建独立森林（L800-842）；4 处既有折叠门（项目头 L1675-1679 搜索未临时展开、单根 L1304/1475 与多根 L1592 未传 `tempExpandedParentKeys`）；普通 0 会话决策 C（L1700-1705）；`--ssf001`/`PASEO_E2E_PLUGIN_DIR` 尚未实现，且裸 `--msg001` 不在 `IS_ISOLATED`（L69-70）默认直连 `6767`、唯一 `verifyMsg001`（L2092-2094）受 `RUN_MRA001 && --msg001`（L50）门控 | 能证明全部改动落点、行号与 E2E/MSG 安全隔离缺口；不能证明新实现已通过测试 |
| `EVID-SSF001-05` | 基线 `npm run check` 与只读守卫执行实测 | 实跑观测 | `397fe0c` + `node_modules` 软链 | `cd paseo-multi-repo && npm run check > /tmp/opencode/paseo-sidebar-status-sort/baseline-check.log 2>&1` 及 `node --import tsx --test tests/sidebar-icon-chevron-order.test.ts tests/client-icons.test.ts`（2026-12-02） | `npm run check` 退出码 `1`：`tsc --noEmit` 与 `tests/e2e/*.mjs` 语法 0 错；单测 `402` 项中 `397` 通过、`5` 失败、`0` 跳过；失败全为 `tests/provisioner.test.ts` 精确失败树（3 个叶用例 `tracked`/`untracked`/`unpushed` 均带 `AssertionError [ERR_ASSERTION]: Missing expected rejection.` + `expected: /ROLLBACK_INCOMPLETE/` + `operator: 'rejects'`，及其导出的 2 个父汇总 `创建失败补偿保留已改变的 worktree`、`provisioner 真实 Git 仓全链路集成测试`）；两份只读守卫（`/tmp/opencode/paseo-sidebar-status-sort/cr-baseline-guards.tap`）`3/3` 通过 | 能证明基线可编译、侧栏守卫全绿及 `provisioner.test.ts` 精确基线失败树归因；不代表新功能已实现 |
| `EVID-SSF001-06` | `review-comments-model.ts` 与 `sidebar-sort.test.ts` 省参契约 | 静态核查 | `397fe0c` worktree | `read_file` 读取 `client/changes/review-comments-model.ts:395-430`、`tests/sidebar-sort.test.ts:15-40,270-305`（2026-12-02） | `resolveDefaultFixRoute`（L411）无参调用 `partitionMultiRepoAgents(eligible, repos)` 读平铺桶；`sidebar-sort.test.ts:279-294` 显式断言省参等于 `"default"` | 能证明 `DEC-03` 采用方案 A（保留纯函数省参 `"default"`、消费边界传 `"status"`）可将影响面降到最低 |

### 4.2 未知项、阻塞与验证计划

| 未知项 ID / IMP | 缺失证据及对设计的影响 | 是否阻碍方案正确性 / 理由 | 验证方法与所需环境/数据 | 责任人 / 完成节点 | 关闭依据 |
| --- | --- | --- | --- | --- | --- |
| `UNK-01` / `IMP-02` | `sidebar-model.test.ts` 中既有夹具是否全部通过且 50 工作区合计 200 会话微基准实际耗时 | 非阻塞（`DEC-03` 保留省参 `"default"` 后既有夹具零漂移；投影+Schwartzian 增量复杂度 `O(N log N)`） | 独立单进程运行唯一微基准入口 `node --import tsx scripts/bench-sidebar-model.ts`（50 工作区合计 200 会话，10 次预热 + 50 次实测，nearest-rank P95 `sorted[Math.ceil(0.95 * n) - 1]`，中位数 `< 20ms`） | `fe` / 编码票 1 | 单测绿灯 + 微基准报告 |
| `UNK-02` / `IMP-03,04` | 真实浏览器桌面（`1280×800`）与窄屏（`390×844`）下 `InactiveFoldRow` 触控高度、4 处挂载点 `TreeConnectors` 端点对齐及 `--ssf001` 新建 E2E | 非阻塞（4 处树线与坐标已在 `03` §4.4 精确锁定，真机像素与交互需编码后 E2E 实测） | 新建 `--ssf001` 专项与 `DATA-06` 夹具在真 Chrome + 隔离 daemon 运行 | `qa` / Gate 4 验收 | 真实浏览器 E2E 报告 + 实拍对比图 |

## 5. 失效模式与风险处置

### 5.1 本次风险方法与量表

- 采用定性优先级（`P0 / P1 / P2`），不使用数值 `S/O/D` 乘积评分（无历史线上量化发生率分母，不伪造分数）。
- `P0`：核心排序错乱、含跨仓活跃后代父会话误折、深层选中子会话不可见、破坏既有 AST/图标/设备隔离契约。
- `P1`：老用户升级无效或双标签覆盖排序/写失败丢选择、Native 读坏值或回滚锁死、搜索态遮挡折叠项目组或点击污染折叠态、树连接线断悬、门禁基线混淆或 E2E 直连主 daemon。
- `P2`：样式轻微违和或非阻塞文案细节。
- 残余风险接受人：常规技术由 `led` 核验，涉及兼容性体验取舍由 `03` 锁定并呈用户/CR 审查。

### 5.2 FMEA / 风险表

| RISK ID / REQ / IMP | 功能与失效模式 | 触发原因 | 局部影响 → 最终业务影响 | 现有预防/检测控制 | 定性优先级 | 设计处置 / 04 验证 | 残余风险与责任人 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `RISK-SSF001-paseo-multi-repo-01` / `REQ-01` / `IMP-01` | 老用户升级后未切到新默认 `"status"`，或普通操作写回 `status/false`、双标签折叠覆盖另一标签已提交 `"default"`，或排序写失败后重试短路/被 `storage` 事件与普通写覆盖 | `ui-store.ts` 写盘总会带当前 `sidebarSortMode`（L1283）、`:1278` 对同引用短路，且 `loadStateFromStorage()` 与 `writeLocalJson` 无原子 CAS | 老用户停留在 `"default"`、B 标签常规写覆盖 A 标签排序，或配额满后内存排序丢失 | `tests/ui-store.test.ts` + storage 订阅与 `pendingComment` 台账范式（`:451-458,1252-1293`） | `P1` | `DEC-01`：内存 `sanitizeState` 直接归一 `status/true`（冷读不写盘）；`updateState` 未改排序写前读-合并保护「A 已提交、B 未收事件执行非排序写」（明示无原子 CAS，亚毫秒真交错为 last-write-wins）；新增 `pendingSortPreference` 内存台账在写失败保留并置 `storageDegraded = true`，同值重调绕开 `:1278` 强制重试，并在 `storage` 事件/后续普通写优先保留落盘后清 `null`。验证：`ui-store.test.ts` | 极少数历史真手选 `"default"` 的 Web 老用户首次升级变为 `"status"`，可一键切回；亚毫秒真交错为 last-write-wins；`led` 核验 |
| `RISK-SSF001-paseo-multi-repo-02` / `REQ-01` / `IMP-01` | 排序字段误入 `ui_state` 或与移动端异步水合冲突 | 误修改 `UiDeviceSettingsSchema` 或 `serializeDeviceUiState` | 原生端排序状态被 11 字段水合覆盖或丢失 | `tests/device-ui-store-sync.test.ts` 与 `tests/sidebar-sort.test.ts` | `P0` | `CONTRACT-01,02`：严禁触碰 `UiDeviceSettingsSchema` 与 `serializeDeviceUiState`，保持 `sidebar_sort` 独立文档。验证：既有隔离单测全绿 | 零残余风险；`fe`/`cr` |
| `RISK-SSF001-paseo-multi-repo-03` / `REQ-03,04` / `IMP-02` | 含活跃后代（含多仓跨仓归位至子仓的活跃后代）的灰点父会话被误判为 `done` 并折叠隐藏 | 仅判 `agentBucket(node.agent)` 或仅聚合同森林本地 `children`，忽略跨仓归位后代 | 子仓 running/待审批/报错的子 Agent 的聚合区父节点被折进未活跃条 | `sidebar-model.ts:800-842` 已有完整父链但只算 count | `P0` | `CONTRACT-03`：分桶前对全量 `wsAgents` 沿完整同 Host 断环父链自底向上计算 `effectiveBucketByAgentKey`，附着到 `AgentTreeNode.effectiveBucket`，排序与折叠一律消费 `effectiveBucket`（保留父行展开时右侧圆点既有语义）。验证：单测 + E2E `AC-04` | 零残余风险；`fe`/`qa` |
| `RISK-SSF001-paseo-multi-repo-04` / `REQ-07` / `IMP-03` | 当前选中的深层未活跃子会话被祖先折叠门或新折叠条遮挡，或切至共享祖先/切离后临时展开恢复失准、泄露到持久状态 | 仅豁免新折叠条未穿透 4 处既有折叠门（项目/多仓/子仓/父会话），或把穿透写进 `ui-store` | 外部路由跳转到孙会话后找不到高亮行，或切走后原折叠门无法恢复 | `collectSearchExpandedKeys` 有现成渲染期穿透范式 | `P0` | `CONTRACT-04`：新增 `collectActiveSelectionExpandedKeys`，覆盖单仓路径（项目组→纯空闲工作区→折叠父会话→孙会话）与多仓路径（多仓→子仓→折叠父会话→孙会话）两条平级路径；切至共享祖先兄弟时仅撤销不再需要的独占临时展开，切离全部共享祖先后 4 个集合均空并恢复全部原手动态；绝不写 `ui-store`/`expandedInactiveGroups`。验证：`AC-08` 单测 + 双路径深层路由 E2E | 零残余风险；`fe`/`qa` |
| `RISK-SSF001-paseo-multi-repo-05` / `REQ-07` / `IMP-03,04` | 搜索态遮挡原折叠项目组/单仓深层会话、计数豁免与非搜索态不一致，或点击折叠条延迟翻转 | 未在搜索态强制展开 `ProjectGroupSection`、未扩展 `collectSearchExpandedKeys` 到单仓树，或 `isExempt` 在搜索态不扣减 `collapsibleCount` | 命中项被折叠项目头/单仓父会话挡住、唯一已选空闲项仍出 `· 1` 按钮，或清空搜索后折叠态漂移 | BO-02 仅保护了 Chat/Bots 按钮；`collectSearchExpandedKeys` 原仅扫多仓 | `P0` | `DEC-04` / `CONTRACT-04,05`：统一 `isExempt(item)` 在搜索态与非搜索态完全一致；`hasSearchQuery === true` 时强制 `ProjectGroupSection` 渲染期临时展开并禁用头折叠按钮（同 BO-02），扩展 `collectSearchExpandedKeys` 覆盖单仓工作区父会话树（未命中子仓保持原态），且折叠条 `collapsibleCount > 0` 时禁用（`opacity: 0.45`）。验证：`AC-09` 单测与 E2E | 零残余风险；`fe`/`qa` |
| `RISK-SSF001-paseo-multi-repo-06` / `REQ-08` / `IMP-04` | 新增折叠条内嵌箭头打破 `8` 处箭头守卫，或单仓根会话尾行 `TreeConnectors` 出现断线/悬线 | 在 `MultiRepoSidebar.tsx` 内直写箭头，或未同步下调前项 `last` 及未向 `InactiveFoldRow` 传 `TreeConnectors` | AST 单测失败或树枝竖线断悬 | `tests/sidebar-icon-chevron-order.test.ts:376-383`、`atrium-primitives.tsx:155-209` | `P0` | `DEC-05` / `CONTRACT-05`：独立组件 `InactiveFoldRow.tsx`；4 处挂载点分别锁定 `last` 传导与单仓 `depth=0` `TreeConnectors` 端点规则。验证：AST 守卫 + `AC-12` 树线几何 E2E | 零残余风险；`fe`/`qa` |
| `RISK-SSF001-paseo-multi-repo-07` / `REQ-01` / `IMP-01` | Native 读取异常值或回滚至旧版时 `useSafeSettings` 进入 `invalid`，导致设置页与侧栏同步双双锁死（旧设置页选择器禁用且无单文档重置按钮） | `SidebarSortSettingsSchema` 对未知枚举直接报错，触发 SDK `status: "invalid"`（`contracts.d.ts:352-355`）；旧 `RepoSetsScreen.tsx:164-189` 无 `sidebarSortSettings` 单文档重置按钮（L588 属 L198 `pluginSettings`）；`scope: "device"` 的 `sidebar_sort` 存于客户端设备本地存储（2026-12-02 实查 `~/.paseo/plugin-settings/paseo-multi-repo/` 仅存 daemon 级 `settings.json`） | Native 排序选择器禁用且侧栏同步失效，且意外回滚后无法通过改 `~/.paseo/` 恢复 | `RepoSetsScreen.tsx:164-189,198,588`、`MultiRepoSidebar.tsx:1684-1707`、`EVID-SSF001-01` | `P1` | `CONTRACT-01`：新版拆分“严格提交枚举”与“读恢复 `preprocess` Schema”并抽出双消费入口纯辅助接缝；`03` §6/§7 如实锁定 Native 回滚契约：**唯一受支持的无损回滚路径（路径 A）**为回滚插件前先在侧栏 `↑↓` 或设置页切回旧合法值（`"default"`/`"recent_activity"`/`"newest"`/`"name"`），再回滚插件并 `paseo plugin reload paseo-multi-repo`；**未按前置步骤的意外回滚限制（路径 B · 明确已知限制）**为旧端读 `"status"` 进入 `invalid` 且无法通过改 `~/.paseo/` 恢复，须通过「向前升级至含 `preprocess` 恢复逻辑的新版插件」或「清理客户端设备本地存储/重装客户端」恢复 | 未按路径 A 前置切回而意外回滚至旧版 Native 时，旧端将锁死于 `invalid`，需向前升级新版插件或清理客户端设备本地存储/重装客户端恢复；`fe`/`cr` |

## 6. Gate 2 与交接

- [x] 每个 REQ/AC 均已映射到 `IMP-SSF001-paseo-multi-repo-01..04`，只回归与已核实排除边界已登记（含 `review-comments-model.ts` 与普通 0 会话决策 C 过滤）。
- [x] 所有相关契约、缓存/本地存储、Web `localStorage` 非原子 CAS 边界与 `pendingSortPreference` 重试台账、Native 唯一无损回滚路径（路径 A）与意外回滚已知限制（路径 B）、双消费入口接缝、8 箭头 AST 守卫、4 处挂载点及 E2E/MSG runner 实况均已按源码行号与本机实查核实。
- [x] 静态核查与实跑观测区分清楚；`baseline-check.log` 精确口径（`tsc`/语法 `0` 错、`402` 项中 `397` 通过 / `5` 失败 [3 叶用例+2 导出父汇总]、原始退出码 `1`）已登记于 `EVID-SSF001-05`。
- [x] `v1.3` 已关闭 CR R3 报告 `cr-spec-gate1-4-r3-verify.md` 中归属 Gate 2 的 P1-03 阻塞项。
- [ ] 待独立 `cr` R4 定向复核关闭全部 P0/P1 后，由 `led` 核验并绑定 `v1.3` 文件 SHA-256 为 `Approved`（源码基线与规格指纹分离登记）。

| 评审版本 / 01基线 | 作者 | 评审人/独立性 | led核验 | 日期 | 结论/问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01 v1.0` | `fe` | `cr`（独立 `reviewer`，Codex `9f4b94c7`） | `led` 已复核问题清单 | `2026-12-02` | `CHANGES_REQUESTED`（Gate 2：P0-02、P1-01..05、P1-07；见 `/tmp/opencode/paseo-sidebar-status-sort/cr-spec-gate1-4.md`） | `e54922633d6c9ea7651b70fe531674822dedd56f756502e185770d8b43ca608f` |
| `v1.1` / `01 v1.1` | `fe` | `cr`（独立 `reviewer`，Codex `0a98e8a1`） | `led` 已复核 R2 问题清单 | `2026-12-02` | `CHANGES_REQUESTED`（R2 报告 `cr-spec-gate1-4-r2.md`：RISK-01/05/07 缺真实并发/搜索门/Native 可执行回滚路径及 R2-NEW-01 现有 MSG 入口实况） | `2bad625d030cb12abe8056f64a69c750f4306a8f72dd61f8e70eeb3b508096ae` |
| `v1.2` / `01 v1.2` | `fe` | `cr`（独立 `reviewer`，R3 `cr-spec-gate1-4-r3-verify.md`） | `led` 已复核 R3 剩余阻塞项 | `2026-12-02` | `CHANGES_REQUESTED`（Gate 2：P1-03 虚列 `~/.paseo/` 事后文件改写路径 B，其余 R2 Gate 2 项已关闭） | `a167932c098d343700b567e4599f5c3610a3f9a8cb8e3df70ba55654afdd015d` |
| `v1.3` / `01 v1.2` | `fe` | 待独立 `cr` R4 定向复核 | 待 `led` 核验 | `2026-12-02` | `InReview`（已依据本机 `~/.paseo/plugin-settings/paseo-multi-repo/` 实查移除虚假 `~/.paseo/` 路径 B，锁定路径 A 唯一无损回滚与路径 B 已知限制，关闭 P1-03） | 待复核锁定 |
