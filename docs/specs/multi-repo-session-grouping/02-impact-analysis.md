# 02 · 影响分析：多仓侧边栏按子仓挂载会话（方案 A）

> 先读 [使用与来源索引](README.md) 与 [01 PRD](01-prd.md)。本文汇总基于实际代码与基线实跑的现状影响证据、风险边界与未知项；详细技术设计与契约见 [03 技术方案](03-tech-spec.md)。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / 文档 ID | `MSG-001` / `DOC-MSG001-02`（模板 `v2.0`） |
| 文档版本 / 状态 | `v1.1` / `Approved` |
| 作者 / 证据提供人 | `led`（汇总核验） / `easy`（`fast-agy-hydrogen-medium`，原始报告 `/tmp/opencode/multi-repo-session-grouping-impact-evidence.md`） |
| 关联基线 | [01 PRD](01-prd.md) `v1.0` / Git 基线 `0bcd924`（实读工作区 HEAD `e6d6a08`，`git diff 0bcd924 -- paseo-multi-repo` 为空） |
| 独立评审人 / 日期 | 待 `reviewer-codex-astra` 独立只读评审 / `2026-11-30` |

## 1. 现状调用链与变更边界图

```mermaid
flowchart TD
    subgraph Client["paseo-multi-repo Client（变更主区域）"]
        SM["sidebar-model.ts<br/>matchAgentRepoAlias / buildAgentForest / formatSubSessionCaption / buildUnifiedSidebarModel"]
        US["client/store/ui-store.ts<br/>paseo-multi-repo.ui-state.v1"]
        SB["MultiRepoSidebar.tsx<br/>MultiRepoWorkspaceSection / DirectWorkspaceAgentRow / SubAgentBranch"]
        CP["MultiRepoChangesPanel.tsx<br/>消费 focusedRepoByWorkspace（保持不变）"]
        SM --> SB
        US --> SB
        US --> CP
    end
    subgraph Server["paseo-multi-repo Server（安全协同修复）"]
        AB["server/agent-bridge.ts<br/>extractRoleMarkers / agent.open.before"]
    end
    subgraph HostCLI["本机 CLI 封装脚本（独立文件，非 git 仓）"]
        PR["/Users/didi/.agents/workflow/scripts/paseo-profile-run<br/>（软链 /Users/didi/.local/bin/paseo-profile-run）"]
        PC["Paseo CLI: paseo run --label key=value"]
        PR --> PC
    end
    PC -.启动会话携带 labels.-> AB
    AB -.元数据/标签下发快照.-> SM
```

## 2. 受影响模块与文件清单（静态核查 + 实跑基线）

| IMP ID | 文件与精确行号 | 现状行为与引用面 | 本次变更影响 | 证据级别 |
| --- | --- | --- | --- | --- |
| `IMP-MSG001-01` | `paseo-multi-repo/client/sidebar/sidebar-model.ts:218-452, 814-983` | `buildAgentForest` 构建单一父子树；`matchAgentRepoAlias` 仅查 `metadata`/`labels`/`cwd`，不查 `title`；`formatSubSessionCaption` 仅接收 `total`/`running`/`expanded`；`buildUnifiedSidebarModel` 产出 `entry.agentForest` 与 `allParentKeys`。唯一业务调用方为 `MultiRepoSidebar.tsx`，单测在 `tests/sidebar-model.test.ts`（1165 行） | 扩展 `matchAgentRepoAlias` 支持标题前导 `[alias]` 兜底；新增多仓会话分区纯函数 `partitionMultiRepoAgents`；扩展 `AgentTreeNode` 与 `formatSubSessionCaption` 兼容支持归位子仓计数；在 `UnifiedWorkspaceEntry` 新增 `unassignedAgentForest` 与 `repoSessionGroups` 并保留旧字段向后兼容 | 静态核查（当前基线） |
| `IMP-MSG001-02` | `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx:130-145, 242-430, 437-942, 1765-1768, 1839-1884, 2070-2090, 2203-2239` | `MultiRepoWorkspaceSection` 先平铺渲染工作区全量 `agentForest`，再平级渲染 `meta.repos`（仅状态与 `+` 按钮）；`DirectWorkspaceAgentRow` 与 `SubAgentBranch` 行尾均渲染 `[repoAlias]` 徽标；工具栏批量展开/折叠仅操作 `expandedParentAgents` | 重构 `MultiRepoWorkspaceSection`：上区渲染 `unassignedAgentForest`，下区在各子仓行内增加有会话时的左折叠箭头与聚合状态点，并在未折叠时缩进渲染该子仓会话树（隐藏冗余 `[alias]` 徽标）；点 `+` 新建会话后自动展开对应子仓；工具栏「展开子会话」同步展开被折叠子仓 | 静态核查（当前基线） |
| `IMP-MSG001-03` | `paseo-multi-repo/client/store/ui-store.ts:7-92, 170-245` | 使用 `paseo-multi-repo.ui-state.v1` 存储 `collapsedMultiWorkspaces`、`expandedParentAgents`、`focusedRepoByWorkspace` 等；`sanitizeState` 白名单清洗缺失字段回退默认。引用方：`MultiRepoSidebar.tsx`、`MultiRepoChangesPanel.tsx`、`index.client.tsx`、`tests/ui-store.test.ts` | 新增 `collapsedMultiRepos: Readonly<Record<string, true>>` 与 `toggleMultiRepo` / `expandMultiRepo` / `expandAllMultiRepos`，通过 `sanitizeBooleanFlags` 向后兼容旧快照；不改动 `focusedRepoByWorkspace` 及 `MultiRepoChangesPanel` 行为 | 静态核查（当前基线） |
| `IMP-MSG001-04` | `paseo-multi-repo/server/agent-bridge.ts:158-210, 569-708` | `extractRoleMarkers` 仅在 `role === "service-worker"` 时设置 `isWorkerMarked = true`；若外部 CLI 仅传 `--label paseo.multi-repo.repo-alias=<alias>` 未传 `role` 且 `cwd === meta.rootDir`，`L669` 会误判为 Lead 并暴露 `multi_repo_spawn_service_agent`。此外 `resolveTargetRepoForWorker` (`L195-202`) 先按 `repoIdHint` 再按 `repoAliasHint` 选仓，与前端 `matchAgentRepoAlias` 的 `metadata.alias -> label.alias -> metadata.id -> label.id` 顺序不一致 | 在 `extractRoleMarkers` 增加 fail-closed 协同（携带 repo hint 且未显式声明 `lead` 时判为 `service-worker`），并统一 `resolveTargetRepoForWorker` 的显式标记优先级与前端 `CONTRACT-MSG001-01` 完全一致 | 静态核查（当前基线） |
| `IMP-MSG001-05` | `/Users/didi/.agents/workflow/scripts/paseo-profile-run`（软链 `/Users/didi/.local/bin/paseo-profile-run`，285 行） | 解析 `--profile`/`--dry-run`/`--list`/`--home`，其余参数透传 `paseo run`。不在任何 git 仓中，无既有单测。已实证本机 `paseo run` 原生支持重复 `--label <key=value>` | 新增可选 `--repo <alias>` / `--repo=<alias>` 参数，校验非空后自动注入 `--label paseo.multi-repo.repo-alias=<alias>`（且当用户未显式指定 `paseo.multi-repo.role=` 时同时注入 `--label paseo.multi-repo.role=service-worker`），并更新 `--help` 与 `--dry-run` 行为 | 静态核查 + CLI 实证 |
| `IMP-MSG001-06` | `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx:951-1324`（`SingleWorkspaceRow` / 1-repo 特例） | `buildUnifiedSidebarModel` 仅当 `repos.length > 1` 时进入 `MultiRepoWorkspaceSection`；1-repo 聚合工作区进入 `project-group` 走 `SingleWorkspaceRow` | **无渲染结构影响**（保持单仓外观与聚合操作菜单），仅需回归验证 | 静态核查（当前基线） |

## 3. 当前测试基线观测（`2026-11-30` 实跑）

| 检查项 | 命令 | 实跑结果 | 说明 |
| --- | --- | --- | --- |
| TypeScript 类型检查 | `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck` | **通过**（exit 0，0 error） | 当前基线干净 |
| 单元测试套件 | `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm test` | **86 pass / 3 fail**（共 89 项） | `sidebar-model.test.ts`、`ui-store.test.ts`、`agent-bridge.test.ts`、`client-icons.test.ts`、`host-nav-collapse.test.ts`、`provisioner.test.ts` 等均 100% 通过；3 处失败均在 `tests/git-engine-watcher.test.ts`（既有本机全局 `[CCM]` git commit hook 拦截与 `fs.watch` EMFILE 5s 超时，与本次侧边栏及 CLI 改造无关） |

## 4. 风险矩阵与控制策略

| RISK ID | 失效模式与原因 | 影响面 | 严重度 | 控制措施与验证计划 | 责任人 |
| --- | --- | --- | --- | --- | --- |
| `RISK-MSG001-01` | 外部 CLI 仅传 `paseo.multi-repo.repo-alias` 未传 `role`，且 Paseo 0.18.1 绑定 `--workspace` 时把进程 `cwd` 锁在聚合根目录，导致 `agent.open.before` 误判为 Lead 暴露 `multi_repo_spawn_service_agent` | 服务端安全边界（Worker 越权提权） | **高（P0）** | 双重防线：① `paseo-profile-run --repo` 同时注入 `repo-alias` 与 `role=service-worker`；② `agent-bridge.ts` 将携带 `repoAliasHint`/`repoIdHint` 且未显式声明 `lead` 的请求 fail-closed 判为 `service-worker`。补 `agent-bridge.test.ts` 单测验证 | `fe` 实施 / `qa` 验证 |
| `RISK-MSG001-02` | 标题兜底匹配过宽（如扫描正文子串或仅取首个 `[...]`），导致 `[rd] [uranus]` 失配、或 `[easy] 调研 uranus` / `[ins-matrix-public][uranus]` 跨仓任务被误归单仓 | 侧边栏会话错分 | **中（P1）** | 严格仅扫描标题起始连续 `[token]` 序列；精确匹配 `validAliases`；唯一命中 1 个子仓才归位，命中 0 个或 ≥2 个不同子仓一律返回 `null`。补全边界单测 | `fe` 实施 / `qa` 验证 |
| `RISK-MSG001-03` | 会话按子仓归位后与 `buildAgentForest` 嵌套/唯一性冲突（例如重复渲染同一 agent、丢弃同仓孙会话、或 `allParentKeys` 包含已无直属跨仓子节点的聚合主会话） | 侧边栏重复条目、丢会话或无效空箭头 | **高（P0）** | 纯函数 `partitionMultiRepoAgents` 保证数学划分不变量（`unassigned + sum(repoGroups) === total`、无重复 key）；孙会话沿父链继承归属；`allParentKeys` 仅收集真实可展开节点；补多层级单测 | `fe` 实施 / `qa` 验证 |
| `RISK-MSG001-04` | 子仓新增左折叠箭头与行尾状态点，可能挤占移动端 `+` 按钮的 44x44px 触控热区或点击箭头误触整行 `setFocusedRepo + onOpenWorkspace` | 桌面/移动端交互误触 | **中（P1）** | 折叠箭头复用既有 `hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}` 与 `e.stopPropagation()`；行尾状态点放 `+` 左侧且 `+` 保持独立常驻与 `hitSlop={12}`；经真实浏览器 E2E 验证点击隔离 | `fe` 实施 / `qa` E2E |
| `RISK-MSG001-05` | 改动 `UnifiedWorkspaceEntry` 或 `formatSubSessionCaption` 破坏既有 `tests/sidebar-model.test.ts` 或 `MultiRepoChangesPanel.tsx` | 回归失败 | **中（P1）** | 对 `AgentTreeNode`、`UnifiedWorkspaceEntry`、`formatSubSessionCaption`、`ui-store` 全部采用向后兼容新增可选字段/默认参数；保留 `entry.agentForest` 兼容；全量跑相关单测套件与 `tsc --noEmit` | `fe` 实施 / `qa` 回归 |
| `RISK-MSG001-06` | `server/agent-bridge.ts` 原先按 `repoId` 优先于 `repoAlias` 选仓，而前端按 `metadata.alias -> label.alias -> metadata.id -> label.id` 选仓；当同一请求同时携带指向 A 的 `label.alias` 与指向 B 的 `metadata.id` 时，侧边栏展示在 A、服务端却绑定到 B 造成操作归属失真 | 前后端目标子仓错配 | **中（P1）** | 在 `CONTRACT-MSG001-06` 锁定 `resolveTargetRepoForWorker` 按与 `CONTRACT-MSG001-01` 完全一致的显式字段逐项校验；在 `TC-MSG001-01` 与 `TC-MSG001-07` 复用同一冲突输入验证展示仓与服务端目标仓一致 | `fe` 实施 / `qa` 验证 |

## 5. 未知项与未确认边界

| 编号 | 未知项 | 当前状态 | 处置方式 |
| --- | --- | --- | --- |
| `UNK-MSG001-01` | 既有 E2E 脚本 `tests/e2e/paseo-multi-repo.e2e.mjs` 在本机 `--isolated` 模式下是否可直接构造带多仓子会话（含 `labels` / 标题前缀）的真实浏览器场景 | 尚未实跑（待 `qa` 设计 `04-test-plan.md` 与执行 E2E 时确认） | `qa-codex-sol` 在 Gate 4 读 `tests/e2e/paseo-multi-repo.e2e.mjs` 确认可用接缝，复用 `--isolated` 临时 Daemon 与真实 Chrome 完成端到端验证 |

## 6. 评审记录

| 评审版本 | 关联版本基线 | 作者 | 评审人/角色与独立性 | 日期 | 结论 | 问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `01-prd.md v1.0` / `0bcd924` | `led`（基于 `easy` 取证） | `reviewer-codex-astra`（独立只读 CR） | `2026-11-30` | ChangesRequested | `/tmp/opencode/msg001-docs-cr-report.md`（P1-1：补 `RISK-MSG001-06` 前后端目标仓选仓顺序不一致） | `v1.0` |
| `v1.1` | `01-prd.md v1.0` / `e6d6a08` | `led` | 待独立 `reviewer-codex-astra` 增量复核 | `2026-11-30` | 待复核 | 已补 `IMP-MSG001-04` 与 `RISK-MSG001-06` | 待审批 |
