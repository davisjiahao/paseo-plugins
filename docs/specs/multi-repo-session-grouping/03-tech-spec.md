# 03 · 技术方案：多仓侧边栏按子仓挂载会话（方案 A）

> 先读 [使用与来源索引](README.md)、[01 PRD](01-prd.md) 与 [02 影响分析](02-impact-analysis.md)。本文锁定数据结构、函数契约、UI 拓扑与 CLI 封装改造，坚持最小够用、零过度设计。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / 文档 ID | `MSG-001` / `DOC-MSG001-03`（模板 `v2.0`） |
| 文档版本 / 状态 | `v1.2` / `Approved` |
| 作者 / 责任人 | `led`（架构与总方案） |
| 关联基线 | [01 PRD](01-prd.md) `v1.0`、[02 影响分析](02-impact-analysis.md) `v1.1` / Git 基线 `0bcd924`（实读 HEAD `e6d6a08`） |
| 独立评审人 / 日期 | 待 `reviewer-codex-astra` 独立只读评审 / `2026-11-30` |

## 1. 架构视图与核心数据流

```mermaid
flowchart LR
    RAW["Paseo Agents + MultiRepoMeta"] --> MATCH["matchAgentRepoAlias<br/>metadata -> labels -> cwd -> title前缀"]
    MATCH --> PART["partitionMultiRepoAgents<br/>父链继承 + 唯一归位 + 聚合归位计数"]
    PART --> TOP["unassignedAgentForest<br/>（含 delegatedRepoDescendantCount）"]
    PART --> REPOS["repoSessionGroups[]<br/>（按 meta.repos 顺序每仓独立 agentForest）"]
    TOP --> UI1["MultiRepoWorkspaceSection 上半区<br/>DirectWorkspaceAgentRow"]
    REPOS --> UI2["MultiRepoWorkspaceSection 下半区<br/>Repo 行（左箭头+状态点+Diff++）-> 子仓会话树（hideRepoBadge）"]
    STORE["ui-store: collapsedMultiRepos"] --> UI2
```

## 2. 关键技术决策（DEC）

| DEC ID | 决策内容 | 备选方案与放弃理由 | 关联 REQ / RISK |
| --- | --- | --- | --- |
| `DEC-MSG001-01` | **唯一归位分区算法放在 `sidebar-model.ts` 纯函数 `partitionMultiRepoAgents`**：先算直接归属，再沿无环父边继承归属，切分为 `unassigned` 桶与各 `repo.alias` 桶分别 `buildAgentForest`，并回填聚合节点上的 `delegatedRepoDescendantCount` / `delegatedRepoRunningCount` | 放弃在 React 组件渲染期递归过滤 JSX（难以测试且易导致计数与折叠状态不一致） | `REQ-MSG001-01/02`, `RISK-MSG001-03` |
| `DEC-MSG001-02` | **向后兼容扩展 `UnifiedWorkspaceEntry` 与 `AgentTreeNode`**：保留 `entry.agentForest`（全量树），新增 `unassignedAgentForest` 与 `repoSessionGroups`；`AgentTreeNode` 增加可选字段 `delegatedRepoDescendantCount?: number` 与 `delegatedRepoRunningCount?: number` | 放弃直接破坏性改写 `entry.agentForest` 语义（避免打断既有单测对 `agentForest` 的依赖） | `REQ-MSG001-01/05`, `RISK-MSG001-05` |
| `DEC-MSG001-03` | **标题前缀匹配严格限定在起始连续 `[token]` 块，且要求唯一命中 1 个已知子仓 alias**：遇到非 `[` 字符立即终止；命中 ≥2 个不同已知子仓判为跨仓歧义返回 `null` | 放弃正则全标题扫描或模糊子串匹配（防止 `[easy] 调研 uranus`、`[a][b] 联调` 误归单仓） | `REQ-MSG001-03`, `RISK-MSG001-02` |
| `DEC-MSG001-04` | **折叠态存储选黑名单式 `collapsedMultiRepos: Record<string, true>`（键 `${workspaceKey}:${repo.id}`）**：未记录即展开，天然满足“默认展开”且存储体积小；点 `+` 建会话调 `expandMultiRepo(repoKey)`；工具栏「展开子会话」同步调用 `expandAllMultiRepos()` | 放弃白名单式 `expandedMultiRepos`（新增子仓/首次加载需额外初始化逻辑且易默认收起） | `REQ-MSG001-04/05`, `RISK-MSG001-04` |
| `DEC-MSG001-05` | **CLI 与 Server 双重防提权**：`paseo-profile-run --repo <alias>` 自动注入 `--label paseo.multi-repo.repo-alias=<alias>`，并在未显式传入 `paseo.multi-repo.role=` 时同步注入 `--label paseo.multi-repo.role=service-worker`；同时 `server/agent-bridge.ts` 对携带 `repoAliasHint`/`repoIdHint` 且未显式声明 `lead` 的会话 fail-closed 视为 `service-worker` | 放弃只改脚本或只改服务端（手工 `paseo run --label paseo.multi-repo.repo-alias=x` 同样应安全防提权） | `REQ-MSG001-06`, `RISK-MSG001-01` |

## 3. 详细接口与行为契约（CONTRACT）

### `CONTRACT-MSG001-01`：`matchAgentRepoAlias` 与标题前导 `[alias]` 解析（`client/sidebar/sidebar-model.ts`）

- **入参扩展（保持完全向后兼容，不把 `title` 设为必选）**：
  `agentOrCwd: string | (Pick<AgentLike, "cwd" | "metadata" | "labels"> & { readonly title?: string | null }) | null | undefined`
- **解析顺序**（任一步命中 `validAliases` 立即返回；1–5 步与服务端 `CONTRACT-MSG001-06` 严格逐项同序）：
  1. `agent.metadata?.multiRepoRepoAlias`
  2. `agent.labels?.["paseo.multi-repo.repo-alias"]`
  3. `agent.labels?.["multi-repo-alias"]`（与服务端兼容旧键同序对齐）
  4. `agent.metadata?.multiRepoRepoId` → 匹配 `repos.find(r => r.id === id)?.alias`
  5. `agent.labels?.["paseo.multi-repo.repo-id"]` → 匹配 `repos.find(r => r.id === id)?.alias`
  6. `agent.cwd` 归一化最长目录边界前缀匹配 `repo.worktreePath`
  7. `matchRepoAliasFromTitlePrefix(agent.title, validAliases)`：
     - 从 `title.trimStart()` 开头循环匹配 `/^\[([^\[\]]+)\]\s*/`；
     - 收集所有 `validAliases.has(token.trim())` 的去重集合 `hits`；
     - 仅当 `hits.size === 1` 时返回该唯一 `alias`，否则返回 `null`。

### `CONTRACT-MSG001-02`：多仓会话唯一归位分区 `partitionMultiRepoAgents`（`client/sidebar/sidebar-model.ts`）

- **新增类型**：
  ```ts
  export interface AgentTreeNode<A extends AgentLike = AgentLike> {
    readonly key: string;
    readonly agent: A;
    readonly children: readonly AgentTreeNode<A>[];
    readonly descendantCount: number;
    readonly runningDescendantCount: number;
    /** 被唯一归位至各子仓下展示的后代子会话总数（仅多仓聚合树节点可能 >0）。 */
    readonly delegatedRepoDescendantCount?: number;
    /** 被唯一归位至各子仓下且处于活跃运行态的后代子会话数。 */
    readonly delegatedRepoRunningCount?: number;
  }

  export interface MultiRepoSessionGroup<A extends AgentLike = AgentLike> {
    readonly repo: RepoBinding;
    readonly agents: readonly A[];
    readonly agentForest: readonly AgentTreeNode<A>[];
  }

  export interface MultiRepoAgentPartition<A extends AgentLike = AgentLike> {
    readonly unassignedAgents: readonly A[];
    readonly unassignedForest: readonly AgentTreeNode<A>[];
    readonly repoGroups: readonly MultiRepoSessionGroup<A>[];
  }
  ```
- **算法规约**：
  1. 复用与 `buildAgentForest` 一致的同 Host 父边与断环规则，构造无环 `parentOf: Map<AgentScopedKey, AgentScopedKey>`；
  2. 对每个 `agent` 计算 `directAlias = matchAgentRepoAlias(agent, repos)`，同时若无显式 metadata/labels/cwd 命中则记录 `ambiguousTitle = hasAmbiguousMultiRepoTitlePrefix(agent.title, validAliases)`（开头连续 `[token]` 命中 ≥2 个不同已知子仓 alias 时为 `true`）；
  3. 计算最终归属 `resolveRepoAlias(key)`（带记忆化与防环）：若 `directAlias !== null` 取 `directAlias`；若 `ambiguousTitle === true` 则明确返回 `null`（不继承父会话单仓归属，确保跨仓双前缀会话留在聚合区）；否则沿 `parentOf.get(key)` 递归继承父节点归属（使子仓会话派出的未打标孙会话自动留在同一子仓内）；
  4. 将 `agents` 严格互斥拆入 `unassignedAgents`（`resolved === null`）与按 `repos` 顺序建立的 `agentsByAlias` 桶；
  5. 分别构建 `unassignedForest = buildAgentForest(unassignedAgents)` 与每仓 `buildAgentForest(bucket)`；
  6. 遍历所有 `resolved !== null` 的 agent `a`：沿 `parentOf` 向上遍历其所有处于 `unassignedAgents` 的祖先键 `ancKey`，累加 `delegatedCountByKey[ancKey] += 1`，若 `isAgentActiveStatus(a.status)` 则 `delegatedRunningByKey[ancKey] += 1`；回填至 `unassignedForest` 对应树节点（仅当总数 `> 0` 时写入或默认 `0`）。
- **`UnifiedWorkspaceEntry` 集成**（`buildUnifiedSidebarModel`）：
  - 当 `isMultiRepo === true`（`repos.length > 1`）：调用 `partitionMultiRepoAgents(wsAgents, repos)`，产出 `unassignedAgentForest`、`repoSessionGroups`，并将 `allParentKeys` 按 `collectParentAgentIds(unassignedAgentForest)` + 各 `group.agentForest` 收集（避免收录“仅有子仓归位下级、本地 `children.length === 0`”的聚合主会话）。
  - 当 `isMultiRepo === false`（单仓含 1-repo）：`unassignedAgentForest = agentForest`，`repoSessionGroups = []`，行为与现网完全一致。

### `CONTRACT-MSG001-03`：父会话副文案 `formatSubSessionCaption`（`client/sidebar/sidebar-model.ts`）

- **签名**：增加可选参数 `delegatedRepoTotal = 0`、`delegatedRepoRunning = 0`。
- **真值输出表**：

| `total` | `delegatedRepoTotal` | `expanded` | `running` / `delegatedRepoRunning` | 输出文案 |
| --- | --- | --- | --- | --- |
| `<= 0` | `<= 0` | 任意 | 任意 | `""` |
| `> 0` | `<= 0` | 任意 | 任意 | 与现网 100% 一致（向后兼容） |
| `<= 0` | `> 0` | 任意 | `delegatedRepoRunning === 0` | `子仓会话：${delegatedRepoTotal}` |
| `<= 0` | `> 0` | 任意 | `delegatedRepoRunning > 0` | `子仓运行中：${delegatedRepoRunning} · 子仓会话：${delegatedRepoTotal}` |
| `> 0` | `> 0` | 任意 | `delegatedRepoRunning === 0` | `${localCaption} · 子仓：${delegatedRepoTotal}` |
| `> 0` | `> 0` | 任意 | `delegatedRepoRunning > 0` | `${localCaption} · 子仓运行中：${delegatedRepoRunning}/${delegatedRepoTotal}` |

### `CONTRACT-MSG001-04`：`ui-store.ts` 子仓折叠态契约

- 在 `UiStoreState` 新增 `collapsedMultiRepos: Readonly<Record<string, true>>`（默认值 `{}`，经 `sanitizeBooleanFlags` 清洗，仍落 `paseo-multi-repo.ui-state.v1`）。
- 新增导出动作：
  - `toggleMultiRepo(repoKey: string): void`（有则删、无则设 `true`）
  - `expandMultiRepo(repoKey: string): void`（若存在则删并持久化；不存在则 no-op 不触发多余通知）
  - `expandAllMultiRepos(): void`（清空 `collapsedMultiRepos`；已为空则 no-op）
- `repoKey` 统一格式：`${workspaceKey}:${repo.id}`（其中 `workspaceKey = toHostScopedKey(workspace.hostId, workspace.id)`，与 `MultiRepoSidebar.tsx:665` 既有 `repoActionKey` 完全一致）。

### `CONTRACT-MSG001-05`：`MultiRepoSidebar.tsx` 渲染拓扑与交互契约

- `MultiRepoWorkspaceSection` Props 扩展：
  - 接收 `unassignedAgentForest`、`repoSessionGroups`、`collapsedMultiRepos`（或由 `entry` 传入）。
  - 顶部 L1 工作区行 `overallBucket` 聚合全量树（`unassignedAgentForest` + 所有 `repoSessionGroups[].agentForest`），保障工作区级紧急提示完整。
  - L2 上半区：遍历 `unassignedAgentForest` 渲染 `DirectWorkspaceAgentRow`（`hideRepoBadge={false}`）。
    - **`DirectWorkspaceAgentRow` 与递归 `SubAgentBranch` 统一遵循归位计数规则**：二者均读取 `node.delegatedRepoDescendantCount ?? 0` 与 `node.delegatedRepoRunningCount ?? 0` 传入 `formatSubSessionCaption`；仅当 `descendantCount > 0` 时渲染左折叠箭头且副文案可点击折叠（若 `descendantCount === 0 && delegatedRepoDescendantCount > 0`，不渲染空左箭头且副文案渲染为纯信息 `Text`，不套无作用的点击切换折叠）；副文案颜色在 `runningDescendantCount > 0 || delegatedRepoRunningCount > 0` 时使用 `palette.running`。
  - L2 下半区：遍历 `repoSessionGroups`：
    - 子仓行 `hasSessions = group.agents.length > 0`、`isRepoCollapsed = Boolean(collapsedMultiRepos[repoActionKey])`；
    - `hasSessions` 为 `true` 时，在子仓行 `FolderGit2` 图标旁（对齐全侧边栏「先图标再箭头」统一规范，位于 `FolderGit2` 右侧）渲染折叠箭头 `Pressable`（`ChevronDown` / `ChevronRight`，真实触控盒 `36×44`，`marginVertical: 0`，子仓行高 `minHeight: 44` 保障相邻行 0px 垂直交叠，`hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}`，`e.stopPropagation()` + `toggleMultiRepo(repoActionKey)`，`accessibilityLabel={isRepoCollapsed ? "展开子仓会话" : "折叠子仓会话"}`）；
    - `hasSessions` 为 `false` 时不渲染折叠箭头；
    - 子仓行整行点击保持：`setFocusedRepo(workspaceKey, repo.id); onOpenWorkspace(workspace.ref);`；
    - 子仓行尾状态点：`hasSessions` 时计算 `repoBucket = computeTreeUrgentBucket(group.agentForest, true)`，在 `+` 按钮左侧渲染 `<StatusRing bucket={repoBucket} palette={palette} />`（保持 `+` 按钮常驻与 `hitSlop={12}`）；
    - 当 `hasSessions && !effectiveRepoCollapsed` 时，在子仓行下方渲染缩进容器（`paddingLeft: 16`），遍历 `group.agentForest` 渲染 `DirectWorkspaceAgentRow` 并传 **`hideRepoBadge={true}`**（透传给内部递归 `SubAgentBranch` 隐藏冗余 `[alias]` 徽标）。
  - `handleCreateRepoSession` 创建会话成功后，调用 `expandMultiRepo(repoActionKey)`，确保新会话立刻在目标子仓下方展开可见。
  - **搜索命中临时展开（工作区 + 子仓 + 祖先父会话三级同步）**：当 `searchQuery.trim().length > 0` 时，对命中搜索展示的多仓工作区，渲染期将工作区折叠态（`effectiveWorkspaceCollapsed = false`）、命中子仓（或含命中会话的子仓）折叠态（`effectiveRepoCollapsed = false`）以及含命中后代的祖先父会话展开态（`effectiveExpanded = true`）均临时视为展开，**严禁改写 `ui-store` 持久化折叠/展开表**；清空搜索后立即自动恢复用户原持久化折叠态。
  - **工具栏展开/折叠协同**：点击「展开子会话」时同步调用 `expandAllSubAgents(sidebarModel.allParentKeys)` 与 `expandAllMultiRepos()`；点击「折叠子会话」仅调用 `collapseAllSubAgents()` 收起父子会话树（不写入 `collapsedMultiRepos` 强制折叠默认展开的子仓行）；当 `allParentKeys` 为空但 `collapsedMultiRepos` 非空时，按钮允许一键恢复全展开（`expandAllMultiRepos()`）。

### `CONTRACT-MSG001-06`：`server/agent-bridge.ts` 防提权补强与前后端选仓优先级统一契约

- **角色防提权（`extractRoleMarkers`, `server/agent-bridge.ts:158-188`）**：
  - 提取 `isExplicitLead = metaRole === "lead" || labelRole === "lead" || envRole === "lead"`；
  - 保留分源字段（`metaRepoAlias`、`labelRepoAlias`、`metaRepoId`、`labelRepoId`）用于精确按优先级选仓；
  - `hasRepoHint = Boolean(metaRepoAlias || labelRepoAlias || metaRepoId || labelRepoId)`；
  - `isWorkerMarked = metaRole === "service-worker" || labelRole === "service-worker" || (!isExplicitLead && hasRepoHint)`；
  - `hasNonLeadRoleMarker` 随之覆盖 `isWorkerMarked`（原表达式首项即 `isWorkerMarked || ...`）。
- **前后端一致的显式仓位优先级（`resolveTargetRepoForWorker`, `server/agent-bridge.ts:190-210`）**：
  - 严格对齐 `CONTRACT-MSG001-01` 第 1–5 步逐项校验，命中 `meta.repos` 中有效子仓即返回：
    1. `metadata.multiRepoRepoAlias`（匹配 `repo.alias`）
    2. `labels["paseo.multi-repo.repo-alias"]`（匹配 `repo.alias`）
    3. `labels["multi-repo-alias"]`（兼容旧键，匹配 `repo.alias`，与前端同序）
    4. `metadata.multiRepoRepoId`（匹配 `repo.id`）
    5. `labels["paseo.multi-repo.repo-id"]`（匹配 `repo.id`）
    6. `request.cwd`（目录边界匹配 `repo.worktreePath`）
    7. `metadata.multiRepoWorktreePath`（目录边界匹配 `repo.worktreePath`）
  - 任一步的值不在当前 `meta.repos` 中时视为无效并继续顺延；全部未命中时沿用既有 fail-closed Worker 指令，保持服务端受信目录与角色边界。
- **验证边界**：
  - 仅传 `labels: { "paseo.multi-repo.repo-alias": "uranus" }` 且 `cwd === meta.rootDir` → 命中 `isWorkerMarked === true` → 锁定为 `uranus` Service Worker（只暴露 `multi_repo_list`，绝不暴露 `multi_repo_spawn_service_agent`）；
  - 冲突输入 1（标准键）：同时传指向 A 的 `labels["paseo.multi-repo.repo-alias"]` 与指向 B 的 `metadata.multiRepoRepoId` → 服务端与前端 `matchAgentRepoAlias` 均一致绑定到 A；
  - 冲突输入 2（兼容旧键）：同时传指向 A 的 `labels["multi-repo-alias"]` 与指向 B 的 `metadata.multiRepoRepoId` → 服务端与前端 `matchAgentRepoAlias` 均一致绑定到 A，绝不出现展示在 A、绑定在 B 的失真；
  - 未传任何 role/repo 标签且 `cwd === meta.rootDir` → 仍判定为 Lead（无回归）。

### `CONTRACT-MSG001-07`：本机 `paseo-profile-run` `--repo` 参数契约

- 目标文件：`/Users/didi/.agents/workflow/scripts/paseo-profile-run`（软链 `/Users/didi/.local/bin/paseo-profile-run` 保持不变）。
- 参数语法：支持 `--repo <alias>` 与 `--repo=<alias>`（出现在 `--` 之前）。
- 校验规则：
  - 缺失值、空字符串/纯空白、或紧随其后的 token 以 `-` 开头 → 向 stderr 输出清晰中文错误并 `sys.exit(2)`；
  - 重复传 `--repo` 且值不同 → 报错 `sys.exit(2)`（相同值幂等或报错均清晰，统一拒绝对同一命令传多次 `--repo` 避免歧义）。
- 注入规则（`build_paseo_command`）：
  - 若指定 `repo_alias`，检查 `passthrough` 中是否已存在 `paseo.multi-repo.repo-alias=` 与 `paseo.multi-repo.role=`（同时兼容 `--label k=v` 与 `--label=k=v` 形式）：
    - 未显式传 `paseo.multi-repo.repo-alias=` 时追加 `["--label", f"paseo.multi-repo.repo-alias={repo_alias}"]`；
    - 未显式传 `paseo.multi-repo.role=` 时追加 `["--label", "paseo.multi-repo.role=service-worker"]`；
  - 追加位置放在 `passthrough` 之前（`paseo run` 选项区，位于 `--` 之前），确保不影响 `--` 后的位置 prompt 参数；
  - 不传 `--repo` 时命令数组与现网完全一致。

## 4. 发布、回滚与兼容性

- **发布与生效**：`paseo-multi-repo` 修改后跑 `npm run typecheck && npm test` 及真实浏览器 E2E；本机 `paseo-profile-run` 生效即时且向后兼容。
- **回滚**：`paseo-multi-repo` 通过 `git checkout` / 回退对应 commit 即可无损恢复；`ui-store` 的 `sanitizeState` 自动忽略新旧差异字段，旧版客户端读取含 `collapsedMultiRepos` 的本地存储不会报错；`paseo-profile-run` 改动前可留备份副本于 `/tmp/opencode/paseo-profile-run.bak`。

## 5. 评审记录

| 评审版本 | 关联版本基线 | 作者 | 评审人/角色与独立性 | 日期 | 结论 | 问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `01-prd.md v1.0`, `02-impact-analysis.md v1.0` | `led` | `reviewer-codex-astra`（独立只读 CR） | `2026-11-30` | ChangesRequested | `/tmp/opencode/msg001-docs-cr-report.md`（4 项 P1：选仓顺序统一、`title?` 可选兼容、搜索临时展开工作区、`SubAgentBranch` 归位计数） | `v1.0` |
| `v1.1` | `01-prd.md v1.0`, `02-impact-analysis.md v1.1` | `led` | 待独立 `reviewer-codex-astra` 增量复核 | `2026-11-30` | 待复核 | 已全部修订 4 项 P1 | 待审批 |
