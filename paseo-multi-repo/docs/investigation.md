# paseo-multi-repo 侧边栏与工作区模型现状调查

> 调查范围：`~/paseo-plugins/paseo-multi-repo`、`~/.paseo/plugins/atrium`、`@getpaseo/plugin` & `@getpaseo/client` (0.18.1)。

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
     - **repo 行新建会话**：`paseo.workspaces.ref(ws).agents.create` 入参类型为 `Omit<PaseoAgentCreateOptions, "cwd">`（`@getpaseo/client/dist/index.d.ts:115-117, 220`）不支持传 `cwd`；需复用 `server/agent-bridge.ts:455-479` 做法（传 `workspaceId`、`cwd: repo.worktreePath`、`metadata`/`labels` 及合法 `provider/model`）经客户端或服务端 RPC 创建。
     - **既有子会话归属**：SDK 无法回写既有 Agent 的 `workspaceId`/`parentAgentId`；前端可基于 `workspaceId` + `matchAgentRepoAlias`（`cwd`/`labels`/`metadata`）做归属展示，对于未绑定该 `workspaceId` 但 `cwd` 落在 `meta.rootDir` 或子仓路径下的会话，仅能在前端聚合展示为关联会话（不可改后端归属）。
     - **顶部菜单折叠（需求 1）**：`PluginClientContext`（`@getpaseo/plugin/dist/client/contracts.d.ts:191-224`）与 `PluginSidebarViewProps`（同文件 `86-98`）**无权控制 Paseo 宿主顶部原生导航菜单**（观测台/Bots/搜索/Playbooks/Goals）；`index.client.tsx:76-80` 通过 `addSidebarHeaderItem` 注册到宿主顶部区，插件仅能控制自身 `MultiRepoSidebar` 内工具栏/搜索区的折叠持久化。

## 二、需求 2 & 3 关键对照

- **需求 2（单/多仓统一）**：`client/sidebar/sidebar-model.ts:125-176` (`splitMultiAndSingleWorkspaces`) 与 `MultiRepoSidebar.tsx:1319-1476` 目前将列表硬拆为「多项目工作区」与「单仓项目」两块；`index.client.tsx:19-32, 46-50, 76-92` 与 `MultiRepoSidebar.tsx:1229-1244` 命名为“新建多仓”。
- **需求 3（Atrium 置顶/无目录工作区与 Bots）**：Atrium（`atrium/checkout/client/nested-sidebar.tsx:188-213, 784`、`shared/chat/folder.ts:6-15`、`client/chat.tsx:1-395`）通过 `ensureChatDir` + `isChatFolder` 识别 `~/.paseo-chat`，将其从主项目树过滤出并在底部/独立区以 `ChatSection` 渲染（带 `+` 新建聊天）；`paseo-bots` 通过 `index.server.ts:82` (`ensureBotsHome`) 建有 Bots 目录项目。`MultiRepoSidebar.tsx` 目前未区分 `.paseo-chat`，将其混入 `singleGroups` 普通项目中。
