# paseo-multi-repo 侧边栏与工作区模型现状调查

> 调查范围：`/Users/didi/paseo-plugins/paseo-multi-repo`、`/Users/didi/.paseo/plugins/atrium/61b964d9-4dda-4b78-b11d-a13e35ec6e39/checkout`、`@oliexe/paseo-bots`、`@getpaseo/plugin` & `@getpaseo/client` (0.18.1)。

## 一、第 4 点四个问题的现状与代码证据

1. **Q1：多仓下挂的 repo 行现状是否只是纯展示（不支持基于该 repo 新建会话）？**
   - **现状 = 是（纯展示 + 聚焦 Diff / 打开工作区，无新建会话入口）**。
   - **代码证据**：`client/sidebar/MultiRepoSidebar.tsx:472-561` 遍历 `meta.repos` 仅渲染别名、分支、`changedFiles` 与 `DiffStat`；`onPress`（`MultiRepoSidebar.tsx:484-487`）仅调用 `setFocusedRepo(workspaceKey, repo.id)` 和 `onOpenWorkspace(workspace.ref)`，无 `+`、菜单或 `agents.create` 调用。

2. **Q2：主 Agent 创建的、与多仓相关的子会话是否能关联到该工作区 / 对应 repo？**
   - **现状 = 部分支持（仅 `multi_repo_spawn_service_agent` 创建且同 `workspaceId` 的子会话可完整关联，原生方式受限）**。
   - **代码证据**：
     - `server/agent-bridge.ts:415-499`：`multi_repo_spawn_service_agent` 显式传入 `parent: agent.id`、`workspaceId`、`cwd: target.worktreePath`，并写入 `metadata.multiRepoRepoAlias` 与 `labels["paseo.multi-repo.repo-alias"]`。
     - `client/sidebar/MultiRepoSidebar.tsx:1149-1165` 按 `toHostScopedKey(agent.hostId, agent.workspaceId)` 分组构建 `buildAgentForest`；`client/sidebar/sidebar-model.ts:344-389` 的 `matchAgentRepoAlias` 依次按 `metadata` → `labels` → `cwd` 边界前缀匹配子仓 `alias`，目前仅在行内显示 `[alias]` 徽标（`MultiRepoSidebar.tsx:220-235, 639-654`）。
     - **已知限制**：`server/agent-bridge.ts:480` 记录 Paseo 0.18.1 绑定 `workspaceId` 创建 Agent 时可能将实际进程 `cwd` 覆写为聚合根 `meta.rootDir`；且 `@getpaseo/client/dist/index.d.ts:326-393` 中 `PaseoAgentHandle` 仅有 `setMetadata`/`setOptions`，**无修改既有 Agent `workspaceId`、`parentAgent` 或 `labels` 的 API**。

3. **Q3：主会话列表与 repo 行同级展示是否合理？**
   - **现状 = 是（当前确实同级混排）且不合理**。
   - **代码证据**：`client/sidebar/MultiRepoSidebar.tsx:470-699` 在同一缩进容器内先循环 `meta.repos.map`（472-561 行），紧接着同级渲染 `agentForest.map`（563-698 行），导致“工作区直属会话”与“repo 上下文行”处于同一视觉层级，且与单仓行结构割裂。

4. **Q4：能否重做为“工作区 → 会话 + repo 子行（含新建会话入口）”，并按 `cwd/label/workspace` 归属子会话？**
   - **现状 = 交互与层级重做可行，但存在 3 项 Paseo SDK/宿主边界需按限制设计**：
     - **repo 行新建会话**：`paseo.workspaces.ref(ws).agents.create` 入参类型为 `Omit<PaseoAgentCreateOptions, "cwd">`（`@getpaseo/client/dist/index.d.ts:115-117, 220`）不支持传 `cwd`；需调用 `paseo.agents.create`（或经服务端 RPC）传入 `workspaceId`、`cwd: repo.worktreePath`、`metadata`/`labels` 及合法 `provider/model`（参照 `server/agent-bridge.ts:455-479`）。
     - **既有子会话归属**：SDK 无法回写既有 Agent 的 `workspaceId`/`parentAgentId`；前端可按 `workspaceId` + `matchAgentRepoAlias`（`cwd`/`labels`/`metadata`）聚合归属展示；若某子会话未绑定该 `workspaceId` 但 `cwd` 落在 `meta.rootDir` 或子仓路径下，仅能前端视图归属，不可改后端实体关系。
     - **顶部菜单折叠（需求 1）**：`PluginClientContext`（`@getpaseo/plugin/dist/client/contracts.d.ts:191-224`）与 `PluginSidebarViewProps`（同文件 `86-98`）**无权折叠 Paseo 宿主顶部原生导航菜单**（Agent 观测台/Bots/搜索/计划/定时运行/设计/Playbooks/Goals）；插件仅能控制自身 `MultiRepoSidebar` 头部工具栏/搜索区的折叠持久化。

## 二、需求 2 / 3 / 5 对照：Atrium 与 Bots 机制

1. **需求 2（单/多仓统一）**：`client/sidebar/sidebar-model.ts:125-176` (`splitMultiAndSingleWorkspaces`) 与 `MultiRepoSidebar.tsx:1319-1476` 硬拆为「多项目工作区」与「单仓项目」两块；`index.client.tsx:27, 48, 78, 85` 与 `MultiRepoSidebar.tsx:1229-1244` 命名为“新建多仓”。
2. **需求 3（无目录工作区与 Bots 固定项）**：
   - Atrium `nested-sidebar.tsx:188-213, 784` + `shared/chat/folder.ts:6-15` + `client/chat.tsx:36-45, 70-133`：通过 `ensureChatDir` + `isChatFolder` 识别 `~/.paseo-chat`，将其从主项目树过滤，在独立 `ChatSection` 中固定渲染（带 `+` / `SquarePen` 新建对话）。
   - `paseo-bots` `index.server.ts:82` + `server/bot-home.ts:45-48, 96-103`：创建 `~/.paseo/plugin-data/paseo-bots/shared/Bots`（带 `icon.svg`），在 Paseo 中作为普通 `directory` 项目 `"Bots"` 出现。
3. **需求 5（空工作区隐藏与行内操作区）**：
   - **Atrium 对空工作区的处理**：
     - 普通项目树（`shared/tree.ts:88-98, 151-164`）：`buildTree` 保留无 agent 的普通工作区（若有创建者挂在创建者下，否则挂项目顶层），**无“显示空工作区”开关**（仅有 `EyeOff` 隐藏整个项目：`nested-sidebar.tsx:1809-1829`、`sidebar-visibility.ts:17-26`）。
     - **`.paseo-chat`（无目录工作区）**：`client/chat.tsx:90-93` 仅查询**可见根会话**（`!a.background && !a.parentAgent`），**从不渲染无会话的空 `.paseo-chat` 工作区**；且归档最后一个会话时连同空工作区一起归档（`chat.tsx:318-324`、`archive.tsx:53-57`）。
   - **Atrium 行内操作按钮**：`nested-sidebar.tsx:1433-1444` (`WorkspaceRow`) 与 `1569-1577` (`AgentRow`)、`chat.tsx:384-391` (`ChatRow`)：平时右侧展示 `StatusMark`，桌面 hover 时原地替换为紧凑操作条（`PanesButton`、`RenameButton`、`ArchiveButton`），**无空白占位**；项目头（`nested-sidebar.tsx:1783-1830`）右侧提供 `+` 新建工作区与 hover `EyeOff`。
   - **paseo-multi-repo 现状问题**：未隔离 `.paseo-chat`，且 `SingleWorkspaceRow`（`MultiRepoSidebar.tsx:882-969`）对 `agentForest.length === 0` 的空工作区全部渲染，且无任何行内归档/新建按钮，导致 `.paseo-chat` 下堆满空工作区且行尾操作区空白。

## 三、需求 6 整体简化 / 优化项与待用户拍板取舍

1. **可直接简化/合并（无破坏性）**：
   - **合并侧边栏分区**：移除 `MultiRepoSidebar.tsx:1319-1476` 的「多项目工作区 / 单仓项目」双块割裂与空态卡片，统一为单一列表（保留 `.paseo-chat` 与 `Bots` 固定区/置顶项，默认隐藏无可用会话工作区，可选轻开关或显式保留置顶固定项）。
   - **收口重复新建入口**：`index.client.tsx:27, 48, 78, 85` 与 `MultiRepoSidebar.tsx:1229-1244` 统一为「新建工作区」；工具栏可折叠持久化，减少占位。
   - **补齐行内轻量操作**：`SingleWorkspaceRow` / 统一工作区行在右侧对齐 Atrium（平时仅 `StatusRing`，hover 替换为归档/新建会话，不留空白占位）；多仓归档沿用 `ArchiveConfirmModal`，单仓沿用 `paseo.workspaces.ref(ws).archive()`。
   - **注**：`MultiRepoChangesPanel.tsx` 本轮仅读前 120 行，其余流程待后续实施轮按需复核。
2. **需用户/主控拍板的取舍（不擅自做破坏性变更）**：
   - **取舍 A（需求 1 宿主菜单边界）**：Paseo 宿主顶部原生菜单（Agent 观测台/Bots/Goals 等）插件 SDK 无权折叠，是否接受“仅折叠插件自身工具栏 + 搜索区”，还是需要改 Paseo 宿主本身？
   - **取舍 B（需求 2 创建流程中“单仓库”的数据模型）**：统一「新建工作区」向导选中“单仓库”时，是直接调用 Paseo 原生 `paseo.projects.ref(project).createWorkspace(...)`（创建标准单仓工作区，无 `~/.paseo/multi-workspaces/<slug>` 包装目录与 `.multi-repo.json`），还是也走 `createWorkspaceRpc` 建 1 个 repo 的 `.multi-repo.json`（便于日后 `AttachRepoModal` 追加兄弟仓）？
   - **取舍 C（需求 5 “空工作区默认隐藏”的开关与多仓例外）**：除固定置顶项（`.paseo-chat` 新对话入口 / `Bots`）外，刚创建尚未启动会话的**新建工作区**或普通空工作区是否一并默认隐藏并提供“显示空工作区”开关（或对刚新建/多仓工作区保留可见、对历史空工作区默认隐藏）？
   - **取舍 D（兼容旧数据）**：`settings.json` 已有 `repositorySets`、现有 `~/.paseo/multi-workspaces/*/.multi-repo.json` 及 `ui-store` (`paseo-multi-repo.ui-state.v1`) 建议均向后兼容保留（纯 UI store 新增字段给默认值即可），是否确认不清理旧存储键？

## 四、最终决策与未解限制

### 1. repo 子行 `+` 新建会话无法同时保证子仓 `cwd` 与多仓 `workspaceId` 归属（Paseo 0.18.1 平台限制）
- **SDK 路由核验（`@getpaseo/client@0.18.1`）**：
  - `paseo.workspaces.ref(ws).agents.create`（`node_modules/@getpaseo/client/dist/index.d.ts:220`、`dist/index.js:279`）入参类型为 `Omit<PaseoAgentCreateOptions, "cwd">`，运行时强制写死 `cwd: snapshot.workspaceDirectory` 与 `{ workspaceId: id, cwd: snapshot.workspaceDirectory }`，无法传子仓 `cwd`。
  - `paseo.agents.create`（`node_modules/@getpaseo/client/dist/index.js:33-59, 94-101, 215`）经 `toDaemonAgentCreateOptions` 可同时将 `config.cwd` 与 `workspaceId` 发送给 Daemon，但 Paseo 0.18.1 服务端在请求绑定 `workspaceId` 时会由宿主强制将新建 Agent 的实际进程 `cwd` 覆写为所属工作区根目录 `meta.rootDir`（已在 `server/agent-bridge.ts:480` 与真机 E2E 复验 `progress-fix.md:19` 实证）。
  - 若省略 `workspaceId` 仅传子仓 `cwd: repo.worktreePath`，Daemon 会将新建会话归入该子仓目录对应的独立单仓工作区（改变 `agent.workspaceId`），破坏多仓工作区原生归属，且 `PaseoAgentHandle` 不提供创建后改绑 `workspaceId` 的 API。
- **最终决策**：保持 `buildRepoSessionCreateOptions` + `paseo.agents.create` 现状（传入 `workspaceId` 与 `paseo.multi-repo.repo-alias` 等 `labels`/`metadata` 维持侧栏按子仓归属展示），**不承诺子仓进程 `cwd`**；在按钮无障碍文案与代码注释中如实说明宿主约束。若需确保命令在目标子仓目录下执行，可使用已注册的服务端工具 `multi_repo_open_terminal` 打开该子仓的终端。
