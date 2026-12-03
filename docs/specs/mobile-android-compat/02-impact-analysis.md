# 02 · 影响范围与风险分析：`paseo-multi-repo` 与 `session-dock` 移动端（Android/iOS/紧凑屏）兼容升级

> 先读 [使用与来源索引](README.md)。依据通过 Gate 1 的 [01 PRD](01-prd.md)（`v0.4`，`Approved`），分析**当前基线**（隔离 worktree `9beb913d864e62d2b71ded1f98b29e5d3a367a60`）的直接变更、只回归调用方、契约缺口与未知边界。参考 S04（IEC 60812:2018）的失效分析思路；工具、图谱或风险分值不能代替证据。`led` 核验总影响面，`fe`/`rd` 提供各服务取证，`qa` 提供风险覆盖输入，`cr` 负责正式文档只读评审。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `MOB-001` / 本地规格目录 `docs/specs/mobile-android-compat/`（无外部 Tracker ID） |
| 文档视角 / 归属服务 | 双插件协同总纲（同仓独立拆批：`multi-repo` 对应 `paseo-multi-repo`，`session-dock` 对应 `session-dock`，公共原则归 `shared`） |
| 文档 ID / 模板修订 | `IMP-MOB-001` / `v2.0` |
| 文档版本 / 内容指纹 | `v0.4` / `9beb913d864e62d2b71ded1f98b29e5d3a367a60`（Gate 2 已关闭；落盘 SHA-256 见交付记录） |
| 文档状态 | `Approved`（CR 独立核验闭环 6/8 项 P1 + `led` 核验闭环 T01/T02 最后两处收口，正式移交 Gate 3/4） |
| 作者 / 责任人 | `fe`（隔离 worktree 实地取证与 `v0.1`/`v0.2`/`v0.3` 修订）/ `led`（总影响面核验与 S01/T01/T02 拍板定案责任人） |
| 贡献人 / 各服务设计人 | `fe`（`paseo-multi-repo` & `session-dock` 客户端取证）、`qa`（`/tmp/opencode/mob001-gate1-qa-v0.4.md` 风险覆盖输入） |
| 独立评审人 / led 核验人 | `cr`（已产出 `v0.1`、`/tmp/opencode/mob001-gate2-cr-v0.2.md` `v0.2` 增量复审，本版 `v0.3` 待 `cr` 定向复核，非作者）/ `led`（待总影响面核验放行） |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [01 PRD](01-prd.md)（`v0.4`，`Approved`，获批基线 SHA-256 `44ebd8641966a64a5207968aa8ecc6b01d095290f1e3e61679a6ec3ea8b0239d`，Gate 1 QA `PASS`）、03 技术方案（待 Gate 3 创建；已选定 `S1-A`）、04 测试方案（待 Gate 4 创建） |
| 共享总纲 / 共享契约 | N/A：同仓双插件协同，共享分流与持久化契约在本总纲及后续 `03` 统一定义 |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd`（分支 `feat/mobile-compat-mr-sd`，源码基线 `9beb913d864e62d2b71ded1f98b29e5d3a367a60`） |
| 适用 / 裁剪 | 全部章节适用；无后端数据库/MQ/外部微服务，§3 对应基础设施维度按“本仓仅存在插件客户端、插件本地 RPC、Host `scope: "device"`/`"host"` 设置与浏览器 `localStorage`”逐项给出 N/A 与正向基础设施证据 |
| Gate / 审批对应版本 | `Gate 2` / `Approved v0.4 @ 9beb913d864e62d2b71ded1f98b29e5d3a367a60`（关联已批准 `01-prd.md` `v0.4`） |

同目录四文档关联：[01](01-prd.md)（已批准）、[README](README.md)、03 技术方案（待 Gate 3 创建）、04 测试方案（待 Gate 4 创建）。

## 1. 分析输入、工作区与版本

### 1.1 需求到变更假设

| IMP ID | REQ/AC | 当前行为与来源 | 期望变化 / 拟修改范围 | 可能受波及入口 | 尚未证实的假设 |
| --- | --- | --- | --- | --- | --- |
| `IMP-MOB001-shared-01` | `REQ-MOB001-shared-01` / `AC-MOB001-shared-01` | 两插件在 `web + !compact` 下正常运行，但 `paseo-multi-repo` 缺少统一 `isMobileOrCompact` 分流封装，`session-dock` 仅按 `isWebEnvironment(activePlatform)` 整体关闭胶囊；主 checkout 历史审计时点（`2026-12-01/02`）曾含未提交排序改动，当前复核主 checkout（`78da556c`）未见 `MultiRepoSidebar.tsx` 未提交修改（本 worktree 固定基线 `9beb913`） | 建立正交判定 `isMobileOrCompact`（`layout.platform !== "web" \|\| layout.compact === true`）与 `hasWebDom`（`layout.platform === "web" && typeof document !== "undefined" && typeof window !== "undefined"`），保证 `web + !compact` 零改动、零回归；Web 越过 `compact` 阈值双向平滑切换载体；**两插件各自保留桌面 Web（Playwright）与 Electron 独立回归入口** | `paseo-multi-repo` & `session-dock` 全部 Client UI 入口；Web 窗口 `resize`/宿主 `layout.compact` 变更路径 | Electron 桌面端无头环境能否拉起独立对照核验尚未实测（`UNK-MOB001-04`） |
| `IMP-MOB001-shared-02` | `REQ-MOB001-shared-02` / `AC-MOB001-shared-02` | 无插件源码修改；`01-prd.md` §1.2/§7 已锁定四文档 Gate 1–4 门禁、Batch 1（`paseo-multi-repo`）→ Batch 2（`session-dock`）强制先后交付顺序与 `@2x` 对比图前置门禁 | **纯研发交付治理与拆票边界**：① `to-tickets` 严格按 Batch 1 / Batch 2 独立建票且 Batch 2 不得以代码级依赖阻塞 Batch 1 验收与 CR；② Batch 1 必须先完成开发、QA 验收与独立 CR 交付，随后才推进 Batch 2 交付；③ 留档两份 `@2x` 对比图确认凭据（`paseo-multi-repo` 方案 A & `session-dock` `S1-A`）；④ 移交 03/04 显式检查工单边、门禁状态与先后时间戳 | `to-tickets` 工单边、Gate 1–4 门禁记录、Batch 1 / Batch 2 各自独立 QA/CR 归档 | 无（属工程流程与工单依赖门禁，不改业务源码） |
| `IMP-MOB001-multi-repo-01` | `REQ-MOB001-multi-repo-01` / `AC-MOB001-multi-repo-01` | `MultiRepoSidebar`（`9beb913` `L1674-1682`）未解构 `PluginSidebarViewProps.dismiss`，全文件 0 处调用 `dismiss`；`index.client.tsx:73-74` 亦未调用 `props.dismiss()`。**基线路径实证与 #7 拍板定案**：#7（多仓子仓行 `+`，`MultiRepoSidebar.tsx:992,2167-2170,2483-2484`）在 `9beb913` 实际经 `handleOpenCreateRepoModal` 打开 `CreateSessionModal` 并走 #6 `handleConfirmCreateSession` 提交，**`led` 已拍板定案：#7 保留现有 `CreateSessionModal` 弹窗并经 #6 提交交互（不新增未授权直建路径）**；单仓 metadata 分支 `handleCreateRepoSession`（`L2257` ← `L2307-2312` `handleCreateWorkspaceSession`）明确归属 **#8**。**三类创建后置失败差异**：① `CreateSessionModal.tsx:141-153` 创建与导航同 `try`，抛错设 `error` 保留弹窗允许重提；② 侧栏快捷 `MultiRepoSidebar.tsx:2284-2300,2333-2346` 无表单，抛错弹「创建失败」toast 并清 `creatingRepoKey`（未刷新列表且缺防重送保护）；③ `UpgradeToMultiRepoModal.tsx:345-351` 导航前先 `invalidateQueries` 并关窗再调 `onEnterNewWorkspace`（`MultiRepoSidebar.tsx:3342 openAgent` / `L3350 openWorkspace`），但 `upgrade-to-multi-repo-model.ts:943-980` 仍在同一 `try` 内调 `onEnterWorkspace` | ① 解构 `dismiss?: () => void`，按已锁定分母口径（`compact === true` 为 **11 类用户操作点 / 10 条独立导航执行路径**，其中 #7 复用 #6 弹窗提交；原生 `!compact` 为 **12 类用户操作点 / 11 条独立执行路径**，含 #11 Diff；已同步 `01-prd.md:199`）在目标打开/跳转成功后调 `dismiss?.()` 恰 1 次，无 `dismiss` 安全跳过；② **按三类创建路径分别解耦「创建落盘」与「导航跳转」后置失败与防重送**：弹窗 path（#6/#7）创建成功但 `openAgent` 失败→关窗+刷新+toast+`dismiss` 0 次+禁保留表单重提；快捷单仓 path（#8）创建成功但 `openAgent` 失败→解除进行中标记并加短防抖/禁用重复创建态（或仅提示「已创建但打开失败，请点击下方新会话进入」）、立即刷新列表、`dismiss` 0 次且断言不再触发创建 RPC；升级 path（#12）覆盖 `openAgent` 与 `openWorkspace` 双分支→关窗、失效缓存刷新列表、提示跳转失败、抽屉保持（`dismiss` 0 次）且禁重提升级提交 | `index.client.tsx:70-86`、`MultiRepoSidebar.tsx` 逐类 1–12 入口（含 `L2257,2307-2350,3338-3356`）、`CreateSessionModal.tsx:141-154`、`UpgradeToMultiRepoModal.tsx:345-351`、`upgrade-to-multi-repo-model.ts:943-980` | 旧版本 Paseo 宿主是否未注入 `dismiss`（或 `dismiss` 语义差异）需真机/旧宿主验证（`UNK-MOB001-03`） |
| `IMP-MOB001-multi-repo-02` | `REQ-MOB001-multi-repo-02` / `AC-MOB001-multi-repo-02` | `CreateMultiRepoSidebarHeaderItem`（`index.client.tsx:21-34`）与 `AiCreateMultiRepoSidebarHeaderItem`（`index.client.tsx:37-49`）无端别判断，Android/iOS 上直接渲染 `SidebarRow`；**`web + compact` 现态缺口**：`host-nav-collapse.ts:3-9,62-64,76-79,107-121` 仅依 `Platform.OS === "web"`、DOM 锚点（`[data-testid="sidebar-nav-scroll"]` / `sidebar-nav-separator`）与 `ui-store.ts:136,341` `hostHeaderNavCollapsed`（**默认 `false` 展开**）控制显隐，**未使用 `layout.compact`**；`MultiRepoSidebar.tsx:1689-1702` 跟随该偏好同步，且 `L2533/2611` 插件主建区按钮始终渲染——仅复用既有实现无法在全新配置、偏好展开或锚点缺失时满足 `web + compact` 单入口 AC | ① `layout.platform !== "web"` 时两 HeaderItem 返回 `null`；② **`web + compact` 补齐单一可见主建区入口策略**（须覆盖初次进入默认偏好展开、用户切换偏好收起/展开、宿主锚点缺失 `available === false` 与宽窄转换 4 类场景，在 Gate 3 决定隐藏冗余头部入口或强制接管逻辑）；③ **`web + !compact` 严格继续沿用用户既有 `hostHeaderNavCollapsed` 偏好不变** | `paseo-multi-repo/index.client.tsx:21-49,95-105`、`host-nav-collapse.ts:3-161`、`MultiRepoSidebar.tsx:1689-1702,2506-2640`、`ui-store.ts:136,341` | Android 宿主在 `addSidebarHeaderItem` 返回 `null` 后外层容器是否残留极小空隙（`UNK-MOB001-02`）；`web + compact` 下宿主头部 DOM 锚点存在性与折叠语义 |
| `IMP-MOB001-multi-repo-03` | `REQ-MOB001-multi-repo-03` / `AC-MOB001-multi-repo-03` | `RowTrailingStatusOrActions`（`MultiRepoSidebar.tsx:210-231`）仅在 `hovered === true` 时显示操作条，涉及 **4 个组件、5 个调用点**：`SubAgentBranch`（`L475`）、`MultiRepoWorkspaceSection`（`L761`）、`DirectWorkspaceAgentRow`（`L1162`）、`SingleWorkspaceRow` 单主会话（`L1382`）及多/空分支（`L1528`）；会话/子会话行仅暴露单个 `Archive` 按钮（直接归档，无操作菜单）；部分按钮热区未统一保证 `>=36px` | `isMobileOrCompact` 下启用方案 A 常显（`web + !compact` 保留原 `hovered` 替换状态点）：多仓顶行 `+`/`···`；单仓行 `+`/`···`（单主会话菜单区分「归档当前会话」与「安全归档工作区」）；`DirectWorkspaceAgentRow` 与 `SubAgentBranch` 常显 `···` 统一打开含「归档会话」项的操作菜单（移除无确认直归档）；全按钮中文 `accessibilityLabel`、热区 `>=36` CSS px/dp、零重叠、零横向溢出，Web/compact 菜单关闭焦点回落 | `MultiRepoSidebar.tsx` 4 个组件 5 处 `RowTrailingStatusOrActions` 调用点及 `ActionMenu` Modal（`L2859-3208`） | 无（纯插件客户端组件与 RN 样式调整；桌面 `web + !compact` 保留原 `hovered` 交互） |
| `IMP-MOB001-session-dock-01` | `REQ-MOB001-session-dock-01`, `REQ-MOB001-session-dock-03` / `AC-MOB001-session-dock-01`, `AC-MOB001-session-dock-03`, `AC-MOB001-session-dock-06` | `session-dock/index.client.tsx:88` 硬编码 `activePlatform = "web"`，仅在 `DockControllerIcon` 首次挂载（`L307-308`）更新，而 `startAgentSync()`（`L754`）回调 `reconcilePills()`（`L657,715`）**初次同步可先于 `DockControllerIcon` 挂载执行**（`isWebEnvironment` `web.ts:223-225` 要求 `document` 与 `window` 均定义，但在带部分 DOM polyfill 宿主或竞态下存在首帧误判风险推断）；`reconcilePills()`（`L513-522`）在 `!isWebEnvironment` 删除胶囊；`addComposerPill`（`L596-612`）使用 `behavior: { kind: "action" }`；**`web.ts:1428-1488,1735-1768,1829-1848` 载体重建与状态丢失双风险**：① 无 `agentId` 全局 `unmountSubagentDock` 清空 `blockedExpandedByParent`（`L1757`），`purgeSessionState: true` 也删除展开记忆（`L1747-1750`）；② `L1742-1743,1829-1848` 存在待挂载 `requestAnimationFrame`（`pendingMountFrames`）、重试/超时定时器（`pendingRetryTimers`/`pendingSlotObserverTimers`）与插槽 `MutationObserver`（`pendingSlotObservers`），而 `syncSubagentDock`（`L1764-1768`）仅检查 Web/DOM 且未校验 `!compact` 与挂载代次，宽屏切入 `web + compact` 若未同步取消并失效化旧回调，插槽就绪后旧异步任务会在窄屏重建 `.sd-card` | ① 消除 `activePlatform = "web"` 首帧竞态，首帧按 `Platform.OS` / `!hasWebDom` 保守门控；② `isMobileOrCompact` 保留 `addComposerPill` 并接入 `behavior: { kind: "popover", Content: NativeSessionDockSheet }`（`S1-A` 一体化滚动 Sheet：顶栏 10 项含 HUD 标题、主 HUD 6 项、排序子列表 12 项含 `>3` 滚动引导与 `ScrollView` 手势滚动）；全周期零自动弹窗；③ **拆分 Web 宽窄切换“纯载体清理”与“会话销毁清理”**：宽屏切入 `web + compact` 时纯载体清理仅移除 `.sd-card` 与 resize observer，**同时必须同步取消全部待挂载 rAF、重试/超时定时器与插槽 `MutationObserver`（`L1742-1743`）并递增/失效化载体挂载代次守卫（`syncSubagentDock` `L1764-1768` 校验当前非 `compact` 且代次匹配才允许挂载 `.sd-card`）**，防止旧异步任务在切窄后重建卡片，并严格保留多父会话 `blockedExpandedByParent` 与 Web `manualState`（对应压栈旧任务回归场景移交 Gate 3/4） | `session-dock/index.client.tsx:88,302-624,653,769`、`session-dock/client/web.ts:196-225,1428-1488,1735-1768,1829-1848`、新增跨端 RN 组件 `NativeSessionDockSheet` | Paseo `0.18.1` `web + compact` `popover` **已锁定可执行插件可控边界与降级定案**（`UNK-MOB001-01`：`NativeSessionDockSheet` 自行承担 `role="dialog"` / `accessibilityLabel`、初始焦点、`Escape` 调用 `props.close()` 与 `hasWebDom` 触发元素焦点回落；宿主外层 Popover 包装层是否拦截 `Escape` 或提前卸载触发节点属外部宿主边界，Gate 4 `390×844` 实测判定） |
| `IMP-MOB001-session-dock-02` | `REQ-MOB001-session-dock-02` / `AC-MOB001-session-dock-02`, `AC-MOB001-session-dock-04`, `AC-MOB001-session-dock-06` | SDK `0.17.5` `PluginButtonContentProps`（`buttons.d.ts:14-16`）与 `PluginTimelineItemProps` 无 `navigation.openAgent`；`canNavigateToSubagent`/`navigateToSubagent`（`web.ts:228-238,280-309`）在非 Web 且无 `paseo.navigation.openAgent` 时禁用/跳过，致 `SubagentTaskCard`（`timeline-cards.tsx:260,309`）与 `SubagentResultCard`（`L374,424`）原生不可点击 | 新增 `client.addScreen` 注册 `SubagentOpenScreen`（参照 `context-handoff/client/timeline-notice.tsx:174-229` `HandoffOpenScreen`），统一桥接 Sheet 子行与两类时间线卡片；显式处理 5 类异常（`openAgent` 缺失、抛错/拒绝、空 `agentId`、已确认不存在/已归档、状态查询失联/未知不误报已归档并提供重试与返回）及分端可读焦点/读屏语义 | `session-dock/index.client.tsx`、`client/web.ts:228-309`、`client/timeline-cards.tsx:260-318,374-448`、新增 `SubagentOpenScreen` | 旧宿主（`<0.18.1` 或未透传容器）在 `PluginScreenProps` 上是否注入 `navigation.openAgent` 需验证（`UNK-MOB001-03`） |
| `IMP-MOB001-session-dock-03` | `REQ-MOB001-session-dock-03` / `AC-MOB001-session-dock-06` | ① **手动 Steer 插件层缺口（已核实）**：`shared/rpc.ts:108-141` `trigger-steer` 入参仅 `{ agentId, expectedTurnId, issueKey? }`、出参无请求关联标识；`server/auto-steer.ts:529-539,841-958` 仅写 200 条有界内存 `auditLogs` **并同步写 `this.logger.info/warn`**，无 `requestId` 幂等去重与请求级终态查询；`timeline-monitor.ts:194,1018` 仅维护客户端防乱序递增 `steerRequestGen`。② **归档调用现状与未知边界**：`archiveSubagent`（`index.client.tsx:278-297`）`archivingIds` 仅防并发，调用 `client.paseo.agents.ref(id).archive()` 未传去重键且 `finally` 即清锁；`agents.list`（`L660-666,684-692`）带分页（`AGENT_PAGE_SIZE`）与过滤（`includeArchived: false, includeBackground: false`）——宿主内部归档幂等/终态查询/延迟语义属未知边界（`UNK-MOB001-05`），不得从普通列表缺席或单次活跃快照推导请求已生效或允许重发 | ① **Steer 契约扩展（Gate 3 设计具体协议）**：扩展 `shared/rpc.ts` / `server/rpc.ts` / `server/auto-steer.ts` / `server/state.ts` 补充 `requestId` 幂等去重与权威结果查询（兼顾 `state.json` `version: 1` 及仓外消费方 `personal_core_guard.py` 向后兼容）；② **已锁定 `archive()` 无宿主请求级凭据下的可执行保守锁存边界（同步收窄 `01-prd.md:233`）**：归档请求超时/断连致结果未知时，对该 `subagentId` **持续锁存禁止二次提交归档**；仅当刷新明确观测到目标状态为 `archived` 时解除待核对态并永久禁归档；在缺乏宿主权威未执行证明或经证实同键幂等保证前，**不凭普通列表缺席或单次活跃快照自动解锁重发**；**手动重载/重进会话仅触发重新核对，仍缺权威终态时必须跨重进继续保留该目标锁**；Host 失联禁用全部写按钮 | `session-dock/shared/rpc.ts:108-141`、`server/rpc.ts:131-139`、`server/auto-steer.ts:529-539,841-958`、`server/state.ts:18,42,49-50`、`client/timeline-monitor.ts:1008-1060`、`index.client.tsx:278-297,660-692` | Paseo 宿主内部 `agents.ref(id).archive()` 的幂等键支持、终态查询接口与延迟语义属于未知外部宿主边界（`UNK-MOB001-05`） |
| `IMP-MOB001-session-dock-04` | `REQ-MOB001-session-dock-04` / `AC-MOB001-session-dock-05` | `session-dock/shared/settings.ts:22-27` 仅注册 `scope: "host"` 的 `sessionDockSettings`（并在 `index.server.ts:87` 注册）；`client/ui-state.ts:122-205` 读写 `localStorage`（原生为 `null`）；`client/web.ts:164,196-220` 的 `blockedExpandedByParent` 仅内存 `Map`（上限 64） | 原生端（`android`/`ios`）新增 `scope: "device"` `deviceUiSettings`（仅客户端订阅，**严禁注册于 `index.server.ts`**），按 `hostId + parentAgentId` 复合键隔离持久化白名单全部 2 项（`dismissedIssueKeys` 活跃键全保留+非活跃上限 16；`blockedExpandedByParent` 收起即删+LRU 上限 64），`250ms` 防抖落盘、首次读 `status === "error"` 禁覆写；Web 端（`web + compact` 与 `web + !compact`）共用 `localStorage` 存 `dismissedIssueKeys` 与同进程内存态 `blockedExpandedByParent`（宽窄往返保留，冷重启清空） | `session-dock/shared/settings.ts`（或新 `shared/` schema）、`index.server.ts`（守卫不注册）、`client/ui-state.ts`、`client/web.ts:196-220,1735-1761`、新增 `NativeDeviceUiStoreSync` | 宿主原生 `scope: "device"` `AsyncStorage` 在修订号并发冲突、防抖在途强杀与首次读 `status === "error"` 时的实际宿主存储表现未实跑（`UNK-MOB001-06`） |

### 1.2 仓库与实际工作区映射

已通过 `git rev-parse --show-toplevel`、`git branch --show-current`、`git rev-parse HEAD`、`git ls-remote --heads origin main`、`git show-ref --heads`、`git -C /Users/didi/paseo-plugins status --short` 与 `ls -d */` 实测核对。

- **主仓与隔离 worktree 时点区分（关闭 P2-2）**：
  - 历史审计时点（`2026-12-01`–`2026-12-02` `SRC-02`/`SRC-03`/`SRC-04`）：当时主 checkout `/Users/didi/paseo-plugins` 处于 `a7b5a73` 且包含 `MultiRepoSidebar.tsx` 未提交排序改动（使行号偏移约 +2 行）。
  - 本次 `v0.2` 复核观测时点（`2026-12-02`）：`refs/heads/main` 为 `78da556c20437ebecf66ee9fa244dd13572a9704`，`origin/main` 为 `a7b5a7380b71f2353d49f88454600c8a93230111`，主 checkout 当前 `HEAD = 78da556c`（未提交改动位于 `paseo-control-center/*`、`context-handoff/docs/` 等，未见 `MultiRepoSidebar.tsx` 未提交修改）。本隔离 worktree 始终严格固定于基线 `9beb913d864e62d2b71ded1f98b29e5d3a367a60`。

| 服务 / 角色 | 仓库标识 / 脱敏 remote | Repo root / actual worktree 绝对路径 | branch / commit / 未提交差异指纹 | 当前观测主干引用 | 变更性质 / 入口 | 文档与证据位置 |
| --- | --- | --- | --- | --- | --- | --- |
| `paseo-multi-repo`（Batch 1，FE 客户端插件） | `davisjiahao/paseo-plugins`（`origin`） | `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd` | `feat/mobile-compat-mr-sd` / `9beb913d864e62d2b71ded1f98b29e5d3a367a60` / 仅 `?? docs/specs/mobile-android-compat/` | `refs/heads/main` `78da556c`；`origin/main` `a7b5a738`（本 worktree 固定基线 `9beb913`） | **直接修改** / `index.client.tsx`、`MultiRepoSidebar.tsx`、`CreateSessionModal.tsx`、`host-nav-collapse.ts`、`UpgradeToMultiRepoModal.tsx` | `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd/docs/specs/mobile-android-compat/` |
| `session-dock`（Batch 2，FE 客户端 + Server RPC/状态扩展） | `davisjiahao/paseo-plugins`（`origin`） | `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd` | `feat/mobile-compat-mr-sd` / `9beb913d864e62d2b71ded1f98b29e5d3a367a60` / 仅 `?? docs/specs/mobile-android-compat/` | 同上（固定基线 `9beb913`） | **直接修改** / `index.client.tsx`、`client/*`、`shared/*`、`server/*`（`trigger-steer` 幂等扩展） | 同上 |
| `context-handoff`（共享标签/事件参考边界） | `davisjiahao/paseo-plugins`（`origin`） | `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd` | `feat/mobile-compat-mr-sd` / `9beb913d864e62d2b71ded1f98b29e5d3a367a60` / 无改动 | 同上 | **不修改 / 只读参考 + 共享宿主标签只回归** / `server/handoff-engine.ts:1408` 写 `paseo.session-role`；`client/timeline-notice.tsx:174-229` | 同上 |
| `paseo-control-center`（本基线存在、独立插件） | `davisjiahao/paseo-plugins`（`origin`） | `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd` | `feat/mobile-compat-mr-sd` / `9beb913d864e62d2b71ded1f98b29e5d3a367a60` / 无改动 | 同上 | **已核实排除（不改）** / `9beb913` 确认存在目录且与两目标插件无静态引用 | 同上 |
| `token-ledger`、`beautiful-chat`（当前锁定树缺席） | 外部或历史部署插件（不在 `9beb913`） | N/A（`ls -d */` 确认当前隔离树仅含上述 4 个插件目录） | 不在 `9beb913` 源码树内 | N/A | **当前锁定树缺席 / 本范围之外**（部署共存影响按历史观察与未知边界登记） | 见 §2.3 B 排除边界表 |
| `personal_core_guard.py`（仓外消费方） | 仓外本地护栏脚本（`session-dock/server/state.ts:18,42` 与 `tests/test_personal_core_guard.py` 提及） | 仓外路径（版本未在本 worktree 核实） | N/A（仓外脚本） | N/A | **外部未知消费方 / 兼容红线**（消费 `state.json` `version: 1`） | 见 §3 与 §4.2 |
| Paseo 宿主（Android / iOS / Web / Electron） | 外部独立仓（本仓不可写） | 外部宿主运行时（本 worktree lockfile：`paseo-multi-repo` 锁 `@getpaseo/plugin@0.18.1`，`session-dock` 锁 `0.17.5`；两插件 `paseo-plugin.json` 均要求 `>=0.17.5`） | N/A（无宿主源码；仅用主 checkout 同版本 `node_modules/@getpaseo/plugin` 交叉核对 `.d.ts`） | N/A | **外部宿主边界 / 未知** / 顶部「X」、旧宿主 `dismiss`/`openAgent`、`web + compact` `popover` 容器、`archive()` 内部语义、原生 `AsyncStorage` | 见 §4.2 未知项 |

#### 索引与源码同源性核查

| 服务 / 分析时间 | 物理源码版本与 dirty 状态 | 索引工具 / 实际可用 schema | 索引 `projectPath` / 版本或生成时间 | 与物理工作区同源性核对 | 缺失/过期/不可用处置 |
| --- | --- | --- | --- | --- | --- |
| `paseo-multi-repo`、`session-dock`、`context-handoff`、`paseo-control-center`（`2026-12-02`） | `9beb913d864e62d2b71ded1f98b29e5d3a367a60`；`git status --short` 仅含未跟踪 `docs/specs/mobile-android-compat/`，插件源码 0 dirty | `codegraph__codegraph_explore` 调用实测报错：**该工作区无 `.codegraph/` 目录，未建索引**；本地可用 `quick_outline` + `batch_search` + 分段 `read_file` | 无有效 CodeGraph 索引（**严禁复用主 checkout `/Users/didi/paseo-plugins` 索引**） | 实地读取隔离 worktree `9beb913` 源码与旧 `SRC-02`/`SRC-03`/`SRC-04` 比对：`MultiRepoSidebar.tsx` 在 `9beb913` 为 `3586` 行（`RowTrailingStatusOrActions` 在 `9beb913` 为 `L210-231`；解构为 `L1674-1682`；`handleConfirmCreateSession` `openAgent` 为 `L2198,2223`），**确认旧主 checkout 排序未提交改动不进入 `9beb913` 基线** | 已降级为 `quick_outline` + `batch_search` + 分段 `read_file` 实地逐行取证，全部行号绑定 `9beb913` |

> **隔离 worktree 校验环境核查（只读观察，供 Gate 3/4 使用）**：
> - `paseo-multi-repo/package.json`（`L17-20`）定义 `typecheck: "tsc --noEmit"`、`test: "node --import tsx --test --test-concurrency=2 tests/*.test.ts"`；`session-dock/package.json`（`L17-20`）定义 `typecheck: "tsc --noEmit"`、`test: "node --import tsx --test tests/*.test.ts"`。
> - **当前隔离 worktree 现状**：`paseo-multi-repo/node_modules`、`session-dock/node_modules`、`context-handoff/node_modules` 均**不存在**，全局无 `tsx` 可执行文件，仅系统 PATH 存在 `/Users/didi/.local/bin/{node,npm,tsc}`。Gate 4 / 编码验收前须在隔离 worktree 对应插件目录就绪依赖后方可运行 `typecheck` 与 `test`。

## 2. 影响依赖视图

### 2.1 跨模块与外部宿主影响拓扑

> **图例约定（严格区分现态 vs 候选 vs 外部未知）**：
> - **实线箭头（`-->`）**：基线 `9beb913` 静态核实已存在的依赖/调用关系；
> - **虚线箭头（`-.->`）**：**拟新增/改造的候选 Gate 3 设计路径**或**外部未知契约连接**；
> - **独立圆角体育场/双框节点（`([...])`）**：**外部宿主未知边界 / 仓外消费方**（本仓不可控）。

```mermaid
flowchart LR
    HOST(["外部宿主 Paseo（Android / iOS / Web / Electron）"])
    UNK1(["外部未知 UNK-MOB001-02：顶部 X 与 HeaderItem 外层间距"])
    UNK2(["外部边界 UNK-MOB001-01：0.18.1 Popover 包装层是否拦截 Escape / 提前卸载触发节点"])
    UNK3(["外部未知 UNK-MOB001-03：旧宿主 dismiss / openAgent 注入"])
    UNK5(["外部未知 UNK-MOB001-05：宿主 agents.archive() 幂等与终态"])
    UNK6(["外部未知 UNK-MOB001-06：原生 scope:device 修订冲突与强杀"])
    GUARD(["仓外消费方：personal_core_guard.py（读 state.json v1）"])

    subgraph MR["Batch 1：paseo-multi-repo（@getpaseo/plugin 0.18.1）"]
        MR_IDX["index.client.tsx（现态：HeaderItem L21-49；SidebarView L70-86）"]
        MR_SB["MultiRepoSidebar.tsx（现态：0 处 dismiss；5 处 hovered）"]
        MR_CM["CreateSessionModal / UpgradeModal（现态：创建与跳转耦合或同 try）"]
        MR_HNC["host-nav-collapse.ts（现态：仅查 DOM 与偏好，未看 compact）"]
        MR_DM["diff-model.ts:376-378（现态：!compact 门控）"]
        MR_IDX --> MR_SB
        MR_SB --> MR_CM
        MR_SB --> MR_HNC
        MR_SB --> MR_DM
    end

    subgraph SD["Batch 2：session-dock（@getpaseo/plugin 0.17.5）"]
        SD_IDX["index.client.tsx（现态：L88 activePlatform=web；L513 删非Web胶囊）"]
        SD_ARC["index.client.tsx:278-297（现态已证实调用：archiveSubagent 无key调 agents.ref(id).archive()）"]
        SD_WEB["client/web.ts（现态：.sd-card；L1736 unmount；L1742/1829 待挂载任务；L196 blockedExpanded）"]
        SD_CARDS["timeline-cards.tsx（现态：L260/374 原生无 openAgent 禁用）"]
        SD_UI["ui-state.ts & shared/settings.ts（现态：localStorage + scope:host）"]
        SD_MON["timeline-monitor & server/auto-steer.ts（现态：无 requestId 仅内存+logger）"]
        SD_STATE["server/state.ts（现态：state.json version:1）"]
        SD_SHEET["[候选] NativeSessionDockSheet（S1-A + 插件侧 dialog/初始焦点/Escape/尽力回落）"]
        SD_SCR["[候选] SubagentOpenScreen（addScreen 5态降级）"]
        SD_DEVUI["[候选] deviceUiSettings（scope:device 仅客户端订阅）"]
        SD_IDX --> SD_ARC
        SD_IDX --> SD_WEB
        SD_IDX --> SD_UI
        SD_IDX --> SD_MON
        SD_CARDS --> SD_WEB
        SD_MON --> SD_STATE
        SD_IDX -.->|"[候选] popover Content"| SD_SHEET
        SD_SHEET -.->|"[候选] 跳子会话"| SD_SCR
        SD_CARDS -.->|"[候选] 卡片跳桥接"| SD_SCR
        SD_IDX -.->|"[候选] 原生持久化"| SD_DEVUI
        SD_SHEET -.->|"[候选] requestId 状态机"| SD_MON
    end

    subgraph CH["只回归参考：context-handoff（9beb913 现态）"]
        CH_ENG["server/handoff-engine.ts:1408（写 paseo.session-role）"]
        CH_HOOK["session-dock/server/hooks.ts:123,140-153,377（消费标签）"]
        CH_ENG -->|"现态共享宿主标签"| CH_HOOK
    end

    HOST --> MR_IDX
    HOST --> SD_IDX
    SD_STATE -->|"现态读取兼容"| GUARD
    HOST -.-> UNK1
    HOST -.-> UNK2
    HOST -.-> UNK3
    HOST -.-> UNK5
    HOST -.-> UNK6
    UNK2 -.->|"[候选] 宿主外层包装拦截判定（Gate 4 E2E）"| SD_SHEET
    UNK3 -.->|"[候选] 缺失降级"| MR_SB
    UNK3 -.->|"[候选] 缺失降级"| SD_SCR
    SD_ARC -.->|"调用外部宿主能力（内部幂等/终态/延迟未知）"| UNK5
    SD_DEVUI -.->|"[候选] 原生存储"| UNK6
```

### 2.2 模块/符号调用链（现态 `9beb913` vs 候选路径）

适用性：分别描摹 ① `paseo-multi-repo` 全量侧栏直接导航/建区/升级与失败分支，② `session-dock` 胶囊/卡片/`SubagentOpenScreen`/Steer，③ `archiveSubagent` 独立调用链。**实线为 `9beb913` 实证现态，虚线为 Gate 3 候选改造**。

```mermaid
flowchart LR
    U["用户交互入口"] --> MR_DIR["现态：直接导航（#3/#4/#5/#9/#10/#11 & #1/#2 openScreen）"]
    U --> MR_MOD["现态：打开弹窗（#6 聚合根 & #7 子仓行+ L992->L2484 均走 L2158/L2167）"]
    U --> MR_QCK["现态：单仓快捷创建（#8 L2307 -> L2257 / L2333）"]
    U --> MR_UPG["现态：升级多仓（#12 UpgradeModal:345 & model:943）"]

    MR_DIR -->|"现态：调 openProject/Workspace/Agent/Screen（0 处 dismiss）"| MR_END0["现态：抽屉仍保持打开"]
    MR_DIR -.->|"[候选] 目标打开或跳转成功"| MR_DIS["[候选] 调用 props.dismiss?.() 恰 1 次"]
    MR_DIR -.->|"[候选] openScreen 失败 / 无目标仅提示"| MR_KEEP["[候选] 保留抽屉 + 提示错误（不调 dismiss）"]
    MR_MOD -->|"现态：CreateSessionModal:146 await onConfirm -> L2176 handleConfirmCreateSession"| MR_MOD_E["现态：创建与 openAgent 同 try，失败回 L152 留弹窗重提"]
    MR_MOD -.->|"[候选] 仅打开弹窗 / 用户取消"| MR_STAY["[候选] 保持抽屉（无错误提示，dismiss 0 次）"]
    MR_MOD -.->|"[候选] 创建 RPC 失败"| MR_KEEP
    MR_MOD -.->|"[候选] 创建成功且 openAgent 成功"| MR_DIS
    MR_MOD -.->|"[候选] 创建成功但 openAgent 抛错"| MR_SAFE["[候选] 关窗 + 刷新列表 + 提示跳转失败（不调 dismiss、禁重提）"]
    MR_QCK -->|"现态：L2284/L2333 创建 -> L2290/L2336 openAgent"| MR_QCK_E["现态：抛错弹 toast 并清 creatingRepoKey（L2298/2344，未刷新列表）"]
    MR_QCK -.->|"[候选] 创建 RPC 失败"| MR_KEEP
    MR_QCK -.->|"[候选] 创建成功且 openAgent 成功"| MR_DIS
    MR_QCK -.->|"[候选] 创建成功但 openAgent 失败"| MR_QCK_SAFE["[候选] 保留抽屉 + 刷新列表显新会话 + 提示跳转失败 + 防重送锁（不调 dismiss）"]
    MR_UPG -->|"现态：L958 部分成功留弹窗；L347 刷新关窗 -> L349 openAgent/openWorkspace"| MR_UPG_E["现态：L969 同 try 捕获受代次守卫（无 dismiss）"]
    MR_UPG -.->|"[候选] 用户取消"| MR_STAY
    MR_UPG -.->|"[候选] 部分成功留弹窗 / 升级 RPC 失败"| MR_KEEP
    MR_UPG -.->|"[候选] 升级成功且 openAgent/openWorkspace 成功"| MR_DIS
    MR_UPG -.->|"[候选] 升级成功但 openAgent/openWorkspace 失败"| MR_UPG_SAFE["[候选] 关窗 + 失效缓存刷新列表 + 提示进入失败 + 保留抽屉（不调 dismiss、禁重提升级）"]

    U --> SD_SYNC["现态：startAgentSync L754 -> reconcilePills L510（L88 activePlatform=web）"]
    SD_SYNC -->|"现态：!isWebEnvironment L513 删胶囊"| SD_DROP["现态：原生端零胶囊"]
    SD_SYNC -.->|"[候选] isMobileOrCompact 保守门控"| SD_POP["[候选] addComposerPill popover -> NativeSessionDockSheet"]
    SD_CARD["现态：SubagentTaskCard:309 / ResultCard:424"] -->|"现态：web.ts:228 原生无 openAgent 禁用"| SD_DISABLED["现态：原生不可点击"]
    SD_CARD -.->|"[候选] client.openScreen"| SD_SCR["[候选] SubagentOpenScreen（5态降级）"]
    SD_POP -.->|"[候选] 子行点击"| SD_SCR
    SD_SCR -.->|"navigation?.openAgent"| SD_TARGET["跳入子会话 / 降级返回"]

    U --> SD_STEER["现态：timeline-monitor:1008（steerRequestGen:194，无requestId）"]
    SD_STEER -->|"现态：trigger-steer RPC -> server/rpc.ts:131 -> auto-steer.ts:841"| SD_AUDIT["现态：写 200 条内存 auditLogs + logger（L529-539），无请求终态"]
    SD_AUDIT -.->|"[候选 Gate 3] requestId 幂等落盘与 4 态目标锁"| SD_LOCK["[候选] 超时锁存，仅权威确认未执行或同键重放解锁"]

    U --> SD_AR["现态：archiveSubagent（index.client.tsx:278-297）"]
    SD_AR -->|"现态：archivingIds 并发锁 -> 无key调 agents.ref(id).archive()，finally 清锁"| SD_AR_CALL["现态已证实调用：SDK archive() 已发出（仅客户端并发锁）"]
    SD_AR_CALL -.->|"外部宿主能力边界（内部幂等/终态/延迟未知）"| UNK_AR(["外部未知 UNK-MOB001-05：宿主归档幂等/终态/延迟"])
    SD_AR_CALL -.->|"[候选 Gate 3] 超时无权威 archived 跨重进持续锁存"| SD_AR_LOCK["[候选] 仅确认 archived 禁重提；普通列表缺席与手动重载无权威终态均继续锁存"]
```

### 2.3 影响清单与边界

#### A. 隔离 worktree `9beb913` 直接变更、共享交付与只回归清单

| IMP ID / REQ/AC | 服务 / 调用方 | 文件:行或符号（基线 `9beb913`） | 影响类型 | 行为/契约变化及处置 | 证据 ID / 级别 | 关联 RISK / 03设计 / 04用例 |
| --- | --- | --- | --- | --- | --- | --- |
| `IMP-MOB001-shared-01` / `REQ-MOB001-shared-01` | `paseo-multi-repo` & `session-dock`（双插件各自独立入口） | `paseo-multi-repo/package.json:17-20`、`MultiRepoSidebar.tsx`、`diff-model.ts:376-378`；`session-dock/package.json:17-20`、`client/web.ts:223-225,1735-1761` | **回归保护 / 共享分流契约** | 建立正交 `isMobileOrCompact` 与 `hasWebDom` 守卫，严禁移动端逻辑泄漏到 `web + !compact`；**分别对 `paseo-multi-repo` 与 `session-dock` 保留独立的桌面 Web（Playwright）与 Electron 回归验证接缝**，并覆盖 Web 宽窄阈值往返切换 | `EVID-01`, `EVID-04`, `EVID-09` / `静态核查 + 环境观测` | `RISK-MOB001-shared-01` / 03 待设计 / 04 待编写 |
| `IMP-MOB001-shared-02` / `REQ-MOB001-shared-02` | 双插件交付流程（**无业务源码变更**） | `docs/specs/mobile-android-compat/01-prd.md`（§1.2/§7/§8）、`SRC-03`（方案 A `@2x`）、`SRC-05`（`S1-A` `@2x`） | **无源码变更 / 强制交付顺序治理** | **移交 03/04 凭据**：① Gate 1–4 全数通过后才进入编码；② `to-tickets` 严格隔离 Batch 1（`paseo-multi-repo`）与 Batch 2（`session-dock`）依赖边；③ **Batch 1 必须先完成开发、QA 验收与独立 CR 交付**，随后再推进 Batch 2；④ 核验两份 `@2x` 对比图确认记录已归档 | `EVID-10` / `流程与对比图实证` | `to-tickets` / 03 & 04 门禁检查 |
| `IMP-MOB001-multi-repo-01` / `REQ-MOB001-multi-repo-01` | `paseo-multi-repo` | `index.client.tsx:70-86` (`MultiRepoSidebarView`)；`MultiRepoSidebar.tsx:1674-1682` (props 解构) 及下文 **A.1 逐类入口表（1–12）**；`CreateSessionModal.tsx:141-154`；`UpgradeToMultiRepoModal.tsx:345-351`；`upgrade-to-multi-repo-model.ts:943-980` | **直接修改** | ① 解构 `dismiss?: () => void`，按已定案分母（`compact === true` **11 类用户操作点 / 10 条独立执行路径**，#7 复用 #6 弹窗提交；原生 `!compact` **12 类用户操作点 / 11 条独立执行路径**；同步 `01-prd.md:199`）在目标打开/跳转成功后调 `dismiss?.()` 恰 1 次（缺 `dismiss` 安全跳过）；② **按弹窗 / 快捷 / 升级三类创建路径分别改造后置跳转失败防重送**（见 A.2 差异表，升级路径覆盖 `openAgent` 与 `openWorkspace` 双分支） | `EVID-01`, `EVID-02` / `静态核查（9beb913）` | `RISK-MOB001-multi-repo-01`, `RISK-MOB001-multi-repo-02` / 03 待设计 / 04 待编写 |
| `IMP-MOB001-multi-repo-02` / `REQ-MOB001-multi-repo-02` | `paseo-multi-repo` | `index.client.tsx:21-34` (`CreateMultiRepoSidebarHeaderItem`)、`L37-49` (`AiCreateMultiRepoSidebarHeaderItem`)、`L95-105`；`host-nav-collapse.ts:3-9,62-64,76-79,107-121`；`ui-store.ts:136,341` (`hostHeaderNavCollapsed: false`)；`MultiRepoSidebar.tsx:1689-1702,2506-2640` | **直接修改**（HeaderItem + `web + compact` 单入口适配）+ **只回归**（`web + !compact`） | ① `layout.platform !== "web"` 时两 HeaderItem 返回 `null`；② **补齐 `web + compact` 4 场景改造影响**（`host-nav-collapse.ts` 当前未读取 `layout.compact` 且默认 `false` 展开：须在 Gate 3 确定初次进入、偏好收起/展开、宿主锚点缺失 `available === false` 与宽窄转换下的单一可见主建区入口方案）；③ **`web + !compact` 严格继续沿用用户既有折叠偏好不变** | `EVID-01`, `EVID-02` / `静态核查（9beb913）` | `RISK-MOB001-multi-repo-03` / 03 待设计 / 04 待编写 |
| `IMP-MOB001-multi-repo-03` / `REQ-MOB001-multi-repo-03` | `paseo-multi-repo` | `MultiRepoSidebar.tsx:210-231` (`RowTrailingStatusOrActions`)；**4 个组件、5 个 `hovered` 调用点**：`SubAgentBranch` (`L475`, `hovered` `L354`)、`MultiRepoWorkspaceSection` (`L761`, `headerHovered`)、`DirectWorkspaceAgentRow` (`L1162`, `hovered` `L1051`)、`SingleWorkspaceRow` 单主会话 (`L1382`, `hovered` `L1274`) & 多/空分支 (`L1528`)；已常显无悬停行：子仓行 (`L974-993`)、Bots (`L2800-2833`)、项目头 (`L1592-1666`)；`ActionMenu` (`L2859-3208`) | **直接修改**（`isMobileOrCompact` 分支 & 会话操作菜单）+ **只回归**（桌面 `web + !compact`） | `isMobileOrCompact` 下启用方案 A 常显（`web + !compact` 保持 `hovered` 替换状态点）：多仓顶行 `+`/`···`；单仓行 `+`/`···`（单主会话菜单区分「归档当前会话」与「安全归档工作区」）；`DirectWorkspaceAgentRow` 与 `SubAgentBranch` 常显 `···` 统一打开含「归档会话」项的操作菜单；全按钮中文 `accessibilityLabel`、热区 `>=36` CSS px/dp、零重叠、零横向溢出，Web/compact 关闭菜单焦点回落 | `EVID-02` / `静态核查（9beb913）` | `RISK-MOB001-multi-repo-04`, `RISK-MOB001-shared-01` / 03 待设计 / 04 待编写 |
| `IMP-MOB001-multi-repo-04` / `REQ-MOB001-shared-01` | `paseo-multi-repo` | `diff-model.ts:376-378` (`canOpenWorkspaceChangesPanel`)；`client/store/use-device-ui-store-sync.ts:37-90`；`client/store/ui-store.ts:755-774,1178-1210`；`shared/schema.ts:472-497` (`deviceUiSettings`) | **只回归 / 模式复用** | 不修改上述持久化与 Diff 隐藏契约；移动端沿用 `canOpenWorkspaceChangesPanel(layout.compact)` 在 `L2915` 隐藏 Diff 菜单（原生 `!compact` 可见）；`session-dock` 参照 `use-device-ui-store-sync.ts` 设计 `scope: "device"` | `EVID-01`, `EVID-03` / `静态核查（9beb913）` | `RISK-MOB001-shared-01` / 03 复用对照 / 04 回归用例 |
| `IMP-MOB001-session-dock-01` / `REQ-MOB001-session-dock-01`, `REQ-MOB001-session-dock-03` | `session-dock` | `index.client.tsx:88` (`activePlatform = "web"`)、`L302-508` (`DockControllerIcon`, `L307-310`)、`L510-624` (`reconcilePills`, `addComposerPill` `L596-612`)、`L626-723` (`startAgentSync`, `L653,657,715`)、`L754`、`L769`；`client/web.ts:196-225`、`L1428-1488`、`L1735-1768` (`unmountSubagentDock` & `syncSubagentDock`)、`L1829-1848` | **直接修改** | ① 消除 `activePlatform = "web"` 首帧竞态，首帧按 `Platform.OS` / `!hasWebDom` 保守门控；② `isMobileOrCompact` 保留 `addComposerPill` 改用 `behavior: { kind: "popover", Content: NativeSessionDockSheet }`（`S1-A` 顶栏 10 项/主 HUD 6 项/子列表 12 项 + `>3` 滚动引导 + `ScrollView` + 插件侧 `role="dialog"`/初始焦点/`Escape`/`hasWebDom` 尽力回落），全周期零自动弹窗；③ **Web 宽窄双向切换拆分“纯载体清理”与 `purgeSessionState: true` 会话销毁**：纯载体清理除移除 `.sd-card` 与 resize observer 外，**必须同步取消全部待挂载 rAF、定时器与插槽观察器（`L1742-1743`）并递增/失效化载体挂载代次守卫（`syncSubagentDock` `L1764-1768` 校验当前非 `compact` 且代次匹配才允许挂载）**，严格保留多父会话 `blockedExpandedByParent` 与 Web `manualState`（压栈旧任务回归场景移交 Gate 3/4） | `EVID-04`, `EVID-05` / `静态核查（9beb913）` | `RISK-MOB001-session-dock-01`, `RISK-MOB001-session-dock-02`, `RISK-MOB001-shared-01` / 03 待设计 / 04 待编写 |
| `IMP-MOB001-session-dock-02` / `REQ-MOB001-session-dock-02` | `session-dock` | `index.client.tsx:736-752` (`addTimelineRenderer`)；`client/timeline-cards.tsx:243-319` (`SubagentTaskCard`, `L260,309`)、`L325-450` (`SubagentResultCard`, `L374,424`)；`client/web.ts:228-238` (`canNavigateToSubagent`)、`L280-309` (`navigateToSubagent`)；参考 `context-handoff/client/timeline-notice.tsx:174-229` | **直接修改** | 注册 `client.addScreen` `SubagentOpenScreen`（参照 `HandoffOpenScreen`），由 Sheet 子行、`SubagentTaskCard`、`SubagentResultCard` 统一桥接跳转（`web + !compact` 维持既有 Web 路由不变）；覆盖 5 类异常及分端可读焦点/读屏语义 | `EVID-04`, `EVID-05`, `EVID-06` / `静态核查（9beb913）` | `RISK-MOB001-session-dock-03` / 03 待设计 / 04 待编写 |
| `IMP-MOB001-session-dock-03` / `REQ-MOB001-session-dock-03` | `session-dock` | `shared/rpc.ts:108-141` (`trigger-steer`)；`server/rpc.ts:131-139`；`server/auto-steer.ts:529-539,841-958`；`server/state.ts:18,42,49-50`；`client/timeline-monitor.ts:194,1008-1060`；`index.client.tsx:278-297` (`archiveSubagent`)、`L660-666,684-692` (`agents.list` 分页与过滤) | **直接修改（Steer 契约 + 客户端安全边界）** | ① **Steer**：Gate 3 扩展 `requestId` 幂等键、服务端去重与请求级权威终态查询（兼容 `state.json` `version: 1` 与仓外 `personal_core_guard.py`）；② **Archive 已锁定保守锁存边界**：超时/断连致结果未知时持续锁存 `subagentId` 禁重归档，仅明确观测 `archived` 时解除待核对态并永久禁归档，**不凭普通列表缺席或单次活跃快照自动解锁重发；手动重载/重进会话仅触发重新核对，仍缺权威终态时跨重进继续保留该目标锁**，Host 失联禁用全部写按钮 | `EVID-07`, `EVID-08` / `静态核查（9beb913）` | `RISK-MOB001-session-dock-04`, `RISK-MOB001-session-dock-05` / 03 待设计 / 04 待编写 |
| `IMP-MOB001-session-dock-04` / `REQ-MOB001-session-dock-04` | `session-dock` | `shared/settings.ts:22-27` (`scope: "host"`)；`index.server.ts:87`；`client/ui-state.ts:9-10,122-205` (`localStorage` & 上限 16)；`client/web.ts:164,196-220,1749,1757` (`blockedExpandedByParent` 上限 64) | **直接修改** | 原生端新增 `scope: "device"` `deviceUiSettings`（仅客户端订阅，**严禁在 `index.server.ts` 注册**），`hostId + parentAgentId` 复合键隔离持久化白名单 2 项，`250ms` 防抖落盘、首次读 `status === "error"` 禁覆写；Web 端共用 `localStorage` + 内存态（宽窄双向连续、冷重启清空） | `EVID-04`, `EVID-05`, `EVID-07` / `静态核查（9beb913）` | `RISK-MOB001-session-dock-06`, `RISK-MOB001-shared-01` / 03 待设计 / 04 待编写 |

##### A.1 `paseo-multi-repo` 12 类侧栏导航入口逐类取证表（基线 `9beb913`，关闭 P1 S01）

> 除标明文件外，行号均位于 `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx`（共 3586 行）。

| # | 导航/操作类别 | 入口组件与精确行号（`9beb913`） | 当前调用方向与参数 | 失败 / 取消 / 缺 `dismiss` 现态观察 | 两端适用性（`compact` vs 原生 `!compact`） | 改造与交接要求 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 打开新建工作区向导 | `MultiRepoSidebar.tsx:2533`（折叠态）、`L2611`（展开态）→ `index.client.tsx:73` | `onOpenCreateScreen()` → `client.openScreen({ screenId })` | `index.client.tsx:72` 已透传 `{...props}` 但 `L73` 未调用 `props.dismiss()`；`L1674-1682` 未解构 `dismiss` | 均适用 | 仅 `openScreen` 打开成功调 `dismiss?.()` 恰 1 次；`openScreen` 抛错保留抽屉并提示 |
| 2 | 打开 AI 建区向导 | `MultiRepoSidebar.tsx:2551`（折叠态）、`L2629`（展开态）→ `index.client.tsx:74` | `onOpenAiCreateScreen()` → `client.openScreen({ screenId, params: { entry: "ai" } })` | 同 #1，`L74` 未调用 `props.dismiss()` | 均适用 | 同 #1，仅 `openScreen` 成功调 `dismiss?.()` 1 次 |
| 3 | 固定「新建对话」 | `MultiRepoSidebar.tsx:2086-2129` (`handleNewChat`) | 有项目/工作区走 `L2093/L2107 openProject` 或 `L2099/L2114 openWorkspace`；无 Host 新开目录 `L2120-2122` 仅 `toast` | 异常走 `L2123-2125` toast；无 Host `L2121` 仅提示未执行导航 | 均适用 | 仅实际执行 `openProject`/`openWorkspace` 且未抛错后调 `dismiss?.()`；`L2121` 仅提示或报错分支不调 |
| 4 | 固定「Bots」 | `MultiRepoSidebar.tsx:2132-2147` (`handleOpenBots`) | `L2138 openProject` / `L2143 openWorkspace`；无目标 `L2146` 仅 `toast` | 无 Bots 目标仅提示不跳转 | 均适用 | 仅 `L2138`/`L2143` 跳转成功后调 `dismiss?.()`；`L2146` 不调 |
| 5 | 项目分组头 `+` | `MultiRepoSidebar.tsx:2399-2413` (`handleNewWorkspaceInProject`，传 `L2500`) | `L2410 navigation.openProject(targetRef)` | 无 `dismiss` 调用 | 均适用 | `L2410` 成功后调 `dismiss?.()` |
| 6 | 弹窗确认新建会话 | 触发 `L773,2483` (`handleOpenCreateWorkspaceRootModal` `L2158`) & `L992,2484` (`handleOpenCreateRepoModal` `L2167`) → `CreateSessionModal.tsx:141-154` → `handleConfirmCreateSession` (`L2176-2238`) | `L2185`/`L2216` `agents.create` → `L2198`/`L2223` `navigation.openAgent` | 打开/取消弹窗不创建；创建与 `openAgent` 同 `try`，抛错回 `CreateSessionModal.tsx:152` 保留弹窗允许重提（见 A.2 ①） | 均适用 | 打开/取消/创建失败不调 `dismiss`；创建成功但 `openAgent` 失败须关窗、刷新、toast 且不调 `dismiss`、禁重提；全成功调 `dismiss?.()` 1 次 |
| 7 | 多仓子仓行 `+`（**`led` 已拍板定案**） | `MultiRepoSidebar.tsx:992,2167-2170` → 装配 `L2483-2484` `onCreateRepoSession={handleOpenCreateRepoModal}` | **基线现状与定案**：`L992` 打开 `CreateSessionModal` 弹窗并由 #6 `handleConfirmCreateSession` 提交，**坚持最小改动与既有交互兼容，保留现有弹窗提交路径**（不新增未授权直建路径；`L2257` `handleCreateRepoSession` 由 #8 `L2311` 调用） | 与 #6 完全同路径 | 均适用（计入 `compact` **11 类用户操作点 / 10 条独立执行路径**，原生 `!compact` **12 类用户操作点 / 11 条独立执行路径**） | **定案口径（已同步 `01-prd.md:199`）**：保留现有 `CreateSessionModal` 弹窗并经 #6 提交；全部失败/成功与防重送断言严格同 #6（见 A.2 ①） |
| 8 | 单仓新建会话 | `MultiRepoSidebar.tsx:1393,1539` → 装配 `L2437` `handleCreateWorkspaceSession` (`L2307-2350`) | 若含 1-repo 元数据：`L2311` 调 `handleCreateRepoSession` (`L2257-2304` -> `L2290 openAgent`)；否则 `L2333` 创建 -> `L2336 openAgent` | 无表单，失败走 `L2296-2299` / `L2342-2345` toast 并清 `creatingRepoKey`（见 A.2 ②） | 均适用 | 分离创建与 `openAgent` 错误处理；创建成功但跳转失败时解除进行中标记并加短防抖/禁用重复创建态（或仅提示点击新会话进入）、立即刷新列表、不调 `dismiss` 并断言不再触发创建 RPC；全成功调 `dismiss?.()` |
| 9 | 工作区行点击 | `L673`（多仓头）、`L842`（子仓行，含 `setFocusedRepo`）、`L1482`（空/多会话单仓）← 装配 `L2435,2481` | `navigation.openWorkspace(workspace.ref)` | 无 `dismiss` 调用 | 均适用 | 目标跳转成功调 `dismiss?.()` |
| 10 | 会话 / 子会话行点击 | `L386`（`SubAgentBranch`）、`L1080`（`DirectWorkspaceAgentRow`）、`L1310`（单主 `SingleWorkspaceRow`）← 装配 `L2436,2482,2785,2844` | `navigation.openAgent(agent.ref)` | 无 `dismiss` 调用 | 均适用 | 目标跳转成功调 `dismiss?.()` |
| 11 | 多仓 Diff 面板菜单项 | `L2915,2928,2935`（`diff-model.ts:376-378` `canOpenWorkspaceChangesPanel(layout.compact)`） | `L2928 openWorkspace`；若同 Host 且有 `onOpenChangesPanel` 则 `L2935` 调 `index.client.tsx:75-83` `client.openPanel`（异常被 `L81` 吞掉），否则 `L2937` 仅 `toast` | 打开操作菜单不导航；跨 Host 仅聚焦工作区 toast | **`compact === true` 隐藏排除**；仅原生 `!compact` 可达 | 仅菜单项选中且 `openWorkspace` 成功执行时调 `dismiss?.()` |
| 12 | 升级为多仓后进入 | `UpgradeToMultiRepoModal.tsx:345-351` (`handleEnterWorkspace`) → `MultiRepoSidebar.tsx:3338-3356` (`onEnterNewWorkspace`) | `L3342 openAgent`（有 `newAgentId`）或 `L3350 openWorkspace` | 见 A.2 ③ 差异说明 | 均适用 | 仅实际完成跳转后调 `dismiss?.()`；升级或 `openAgent`/`openWorkspace` 任一跳转分支失败保留抽屉（`dismiss` 0 次）并禁止重复提交（见 A.2 ③） |

##### A.2 三类创建后置失败现状差异与 Gate 3/4 移交要点（关闭 P1 S01）

| 创建路径类型 | 源码位置（`9beb913`） | 现态失败/抛错行为实证 | 移交 Gate 3（防重送/恢复设计）与 Gate 4（断言重点） |
| --- | --- | --- | --- |
| ① 弹窗提交（多仓聚合根 / 子仓 `#6/#7`） | `CreateSessionModal.tsx:141-153` + `MultiRepoSidebar.tsx:2176-2238` | `CreateSessionModal` 在 `L146` `await onConfirm(...)`；`MultiRepoSidebar` 将 `agents.create`（`L2185/2216`）与 `navigation.openAgent`（`L2198/2223`）置于同一 `try`，跳转抛错经 `L2232` 重抛回弹窗 `L150-152` `setError("创建失败：...")` 并保持弹窗打开，可重复点击提交 | Gate 3 拆离「创建落盘」与「跳转尝试」：一旦 `agents.create` 成功即落偏好、关闭弹窗、刷新列表展示新建会话并彻底解除重提，`openAgent` 抛错单独 toast 提示跳转失败且不调 `dismiss`；**Gate 4 断言：弹窗关闭、刷新列表展示新建会话、toast 提示跳转失败、`dismiss` 0 次、禁止保留表单重提（重提次数 `=== 0`）** |
| ② 侧栏快捷创建（单仓 `#8`） | `MultiRepoSidebar.tsx:2284-2300`（`handleCreateRepoSession`）、`L2333-2346`（`handleCreateWorkspaceSession`） | **无表单弹窗**；`agents.create` 与 `navigation.openAgent` 同在 `try`，若 `openAgent` 抛错则进入 `catch` 弹「创建子仓会话失败 / 新建会话失败」toast，并在 `finally` 解除 `creatingRepoKey` 进行中锁，未显式刷新列表且缺防重送保护 | Gate 3 把 `openAgent` 包入独立 `try/catch`：创建成功后无论跳转成败均立即刷新列表（并保持展开态），跳转失败时解除进行中标记并加短防抖/禁用重复创建态（或仅展示「已创建但打开失败，请点击下方新会话进入」提示），不调 `dismiss`；**Gate 4 断言：解除进行中标记并触发防重送保护、立即刷新列表使新建会话可见、提示跳转失败、`dismiss` 0 次、且明确断言不会再次触发创建 RPC** |
| ③ 单仓升级多仓（`#12`） | `UpgradeToMultiRepoModal.tsx:345-351` + `upgrade-to-multi-repo-model.ts:943-980` | `executeGuardedUpgradeSubmit` 受 `submitEpoch` 与 `submitToken` 双代次守卫，含 `handoff.status === "failed"` 部分成功（`L958-961` 留弹窗允许重试移交或直接进入）分支；完全成功时调 `handleEnterWorkspace`（`UpgradeToMultiRepoModal.tsx:345-351`）已先 `invalidateQueries` 并 `onOpenChange(false)` 关窗再调 `onEnterNewWorkspace`（`MultiRepoSidebar.tsx:3342 openAgent` / `L3350 openWorkspace`）；但因 `onEnterWorkspace` 仍位于 `L943-970` 同一个 `try` 内，若 `onEnterNewWorkspace` 同步抛错会被 `L971` `catch` 捕获 | Gate 3 确保 `onEnterWorkspace` 跳转阶段抛错与升级 RPC 失败隔离（升级已落盘、关窗、失效缓存并刷新列表展示新工作区/会话，跳转抛错仅提示进入失败并保持抽屉打开，绝不回写成升级失败或再次提交升级）；**Gate 4 明确覆盖升级成功后 `openAgent` 与 `openWorkspace` 两条分支**：均验证关窗、失效缓存并刷新列表展示新工作区/会话、提示跳转失败、抽屉保持打开（`dismiss` 0 次）且禁止重复触发升级提交（同时保留部分成功与代次守卫断言） |

##### A.3 `web + compact` 单一可见主建区入口 4 类场景影响矩阵（关闭 P1 S03）

- **现状缺口实证**：`host-nav-collapse.ts:3-9,76-79,107-121` 仅依 `Platform.OS === "web"`、宿主 DOM 锚点（`[data-testid="sidebar-nav-scroll"]` / `[data-testid="sidebar-nav-separator"]`）与 `ui-store.ts:136,341` `hostHeaderNavCollapsed`（**默认 `false` 展开**）生效，**未使用 `layout.compact`**；`MultiRepoSidebar.tsx:1689-1702` 跟随该偏好同步，而 `L2533/2611` 插件主建区入口始终渲染。

| `web + compact` 场景 | 当前基线行为（`9beb913`） | 拟改造/Gate 3 处置方向 | Gate 4 验证入口与约束 |
| --- | --- | --- | --- |
| ① 初次进入（全新配置 `hostHeaderNavCollapsed === false`） | 宿主导航栏与插件工具栏（`L2533/2611`）**同时可见**（2 个主建区入口），违反单一入口 AC | `web + compact` 下不可直接沿用默认展开，须在 Gate 3 选定单一可见入口策略（如 `compact` 下折叠/隐藏重复头部建区入口，或强制折叠宿主导航） | 窄屏 Web E2E 首屏全新 storage 断言可见主建区入口数 `=== 1` |
| ② 用户偏好切换（`hostHeaderNavCollapsed` 已存为 `true`/`false`） | 跟随 `uiState.hostHeaderNavCollapsed` 同步显隐（`L1700-1702`） | `web + compact` 下须保证无论用户宽屏历史偏好为 `true` 或 `false`，窄屏视口始终保持单入口；不得污染用户在 **`web + !compact`** 下的持久化偏好 | 单测 + 窄宽交替验证：`web + compact` 恒为 1 入口，切回 `web + !compact` **严格沿用用户既有偏好** |
| ③ 宿主锚点缺失（`available === false`） | `host-nav-collapse.ts:127-128` 找不到 `NAV_SELECTOR` 即隐藏插件切换按钮，对宿主入口是否已由宿主自身收进抽屉外无感知 | Gate 3 须结合 `web + compact` 宿主实际 DOM 结构核实：若宿主未渲染或以不同容器渲染头部建区入口，插件侧须确保不叠出第二份可见主建区入口 | 缺失锚点测试替身 + 真实窄屏浏览器 DOM 检查 |
| ④ 宽窄窗口跨越 `compact` 阈值转换 | `host-nav-collapse.ts` 不监听 `layout.compact` 变更 | `layout.compact` 变为 `true`/`false` 时实时重算单一入口/偏好同步，不留残留 CSS/属性污染宽屏 | Playwright 真实浏览器 `1280×800` ↔ `390×844` 往返 resize 核验 |

#### B. 候选排除 / 已核实排除边界（关闭 P1 T03）

| 插件 / 边界 | 当前锁定树状态（`9beb913`） | 排除或只回归依据 / 共享运行时触点 | 适用范围与限制 | 结论与责任人 |
| --- | --- | --- | --- | --- |
| `paseo-control-center` | **存在于 `9beb913`**（`ls -d */` 核实） | `01-prd.md` §1.2 范围外；`grep` 确认 `paseo-multi-repo` 与 `session-dock` 源码零引用 `paseo-control-center`，属独立插件包 | `9beb913` 隔离树静态核实 | **已核实排除（不改）** / `fe` |
| `context-handoff` | **存在于 `9beb913`**（`ls -d */` 核实） | **存在共享运行时触点（不可宣称零运行时关联）**：`context-handoff/server/handoff-engine.ts:1408` 写入 `paseo.session-role` 与 `context-handoff.from-agent` 标签，`session-dock/server/hooks.ts:123,140-153,377` 消费该权威角色标签（`MAIN_SESSION_ROLE_LABEL`）以区分主控 Handoff 与子 Agent 自动接力；`context-handoff/index.client.tsx:31-34` 与 `timeline-notice.tsx:174-229` 仅作 `HandoffOpenScreen` 模式只读参考；`paseo-multi-repo/server/handoff-bridge.ts:841-842` 自包含写入兼容标签无代码依赖 | 不修改 `context-handoff` 代码；纳入 `session-dock` 共享宿主事件/标签只回归范围（若 `session-dock` `hooks.ts` 后续微调不得破坏 `paseo.session-role` 消费契约） | **不修改 / 只读参考 + 共享标签只回归边界** / `fe` & `rd` |
| `token-ledger`、`beautiful-chat` | **当前锁定树缺席**（`9beb913` 目录中不存在） | 历史 `SRC-02` 报告曾盘点其与本期无关；因两插件不在 `9beb913` 源码树中，无法在当前工作区做静态复核 | **当前范围之外**；部署共存影响（如共享 `ComposerPill` 位宽或样式隔离）按历史观察与外部未知共存边界登记 | **当前锁定树缺席 / 本范围之外**（非本基线源码已核排除） / `led` |
| `paseo-multi-repo/server/*` | **存在于 `9beb913`** | Batch 1 仅改客户端侧栏 `dismiss()`、HeaderItem 非 Web 隐藏、方案 A 行尾常显与建区跳转失败防重提，不修改服务端 RPC 与 Git 引擎 | `9beb913`（Gate 4 仍需运行既有 `paseo-multi-repo` 全量单测回归） | **已核实排除（只回归）** / `fe` |
| `session-dock/server/summarizer.ts` 等只读摘要逻辑 | **存在于 `9beb913`** | 不改变摘要模型、15s 巡检节奏与自动 Steer 阈值（`trigger-steer` 幂等扩展除外） | `9beb913`（Gate 4 运行既有 `session-dock` 全量单测回归） | **候选排除（除 `trigger-steer` 幂等与共享标签回归外）** / `rd` & `fe` |
| 桌面宽屏 `web + !compact` 既有交互与样式 | `9beb913` 桌面 Web & Electron | `REQ-MOB001-shared-01` 强制全部移动端分流受 `isMobileOrCompact` / `!hasWebDom` 隔离；Web `blockedExpandedByParent` 冷重启清空语义不变 | 桌面 Web（Playwright）与 Electron 各自独立基线对照 | **回归保护边界（非零成本排除）** / `qa` Gate 4 |

## 3. 契约、数据与基础设施影响

| 维度 | IMP / 服务与归属资源 | 变化或 N/A 理由 | 消费方/存量/新老版本并存风险 | 必要核查与正向基础设施证据 | 03处置 / 04验证接缝 |
| --- | --- | --- | --- | --- | --- |
| UI / 共享组件 / 状态 / 客户端 | `IMP-MOB001-multi-repo-01..03`, `IMP-MOB001-session-dock-01..02` / 两插件 Client | 新增 `isMobileOrCompact`、`hasWebDom`、三类创建失败分离、`web + compact` 单入口适配、方案 A 常显、`NativeSessionDockSheet`（`S1-A`）、`SubagentOpenScreen`；**拆分 Web 宽窄切换“纯载体清理”与 `purgeSessionState` 会话销毁**：纯载体清理除移除 `.sd-card` 与 resize observer 外，**必须同步取消待挂载 rAF、重试/超时定时器与插槽 `MutationObserver`（`web.ts:1742-1743,1829-1848`）并递增/失效化载体挂载代次守卫（`syncSubagentDock` `L1764-1768` 校验当前非 `compact` 且代次匹配）**，同时严格保留多父会话 `blockedExpandedByParent` 与 Web `manualState` | 窗口越过 `compact` 阈值切窄时，若遗漏取消待挂载 rAF/定时器/插槽观察或未失效旧代次，旧异步回调会在插槽就绪后重建 `.sd-card`；若误调全局 `unmountSubagentDock(platform)`（`web.ts:1757`）会清空 `blockedExpandedByParent`；`@getpaseo/plugin` 未导出 `Pressable` 须从 `react-native` 导入 | `MultiRepoSidebar.tsx`、`session-dock/index.client.tsx`、`client/web.ts:1428-1488,1735-1768,1829-1848`、`client/timeline-cards.tsx`（`EVID-02`, `EVID-04`, `EVID-05`） | 03 定义纯载体清理函数、挂载代次守卫与 `compact` 切换 hook；04 覆盖多父会话、宽屏调度延迟挂载→切入 `compact` 插槽出现不重建 `.sd-card`→切回宽屏保留 `blockedExpandedByParent`/`manualState` 及冷重启清空差异 |
| HTTP / RPC / SDK / IDL | `IMP-MOB001-session-dock-03` / `shared/rpc.ts`, `server/rpc.ts`, `server/auto-steer.ts`, 锁定版本 SDK | **锁定 SDK 声明实证**：① `paseo-multi-repo` 锁 `0.18.1`（`contracts.d.ts:86-98` 声明 `dismiss(): void` 与同步 `navigation.*`——同步返回仅证明调用返回，不保证目标已渲染可见或异步成功）；② `session-dock` 锁 `0.17.5`（`buttons.d.ts:14-27` 定义 `popover`/`Content`/`close()`，**未承诺 ComposerPill 容器形态、初始焦点或关闭焦点回落**；`contracts.d.ts:70-75` bottom sheet 注释仅归 `SidebarItem.openPopover`）。**RPC 扩展**：Gate 3 评估 `trigger-steer` 增 `requestId` 幂等键与终态查询 | ① 旧宿主（`<0.18.1` 或未透传）不注入 `dismiss`/`openAgent` 属兼容风险；② 旧客户端不传 `requestId` 或新客户端连未升级服务端；③ `archive()` 属外部宿主 SDK 能力（`UNK-MOB001-05`），超时尚无权威终态须保守持续锁存 | `paseo-multi-repo/package-lock.json:12`、`session-dock/package-lock.json:11`、`paseo-plugin.json`（`>=0.17.5`）、`shared/rpc.ts:108-141`、`server/auto-steer.ts:529-539,841-958`（`EVID-07`, `EVID-08`, `EVID-11`） | 03 定义 `TriggerSteerInputSchema` 扩展协议与 4 态锁存状态机；04 覆盖超时后仍活跃、分页缺席、延迟落地与缺 `dismiss`/`openAgent` 降级 |
| 数据表 / 索引 / 约束 | N/A（两插件无关系型或 NoSQL 数据库） | 仅 Paseo 客户端/服务端插件包，无 SQL 表或索引 | N/A | **正向证据**：`paseo-plugin.json`、`package.json`、`index.server.ts` 无 DB 驱动或 SQL（`EVID-01`, `EVID-07`） | N/A |
| 存量数据 / 历史版本 & 仓外消费方 | `IMP-MOB001-session-dock-03,04` / `state.json`、`localStorage`、原生 `AsyncStorage`、`personal_core_guard.py` | **仓外消费方兼容红线**：`session-dock/server/state.ts:18,42,49-50` 明确注释 `state.json`（`version: 1`）由仓外 `personal_core_guard.py` 读取（且 `tests/test_personal_core_guard.py` 验证其契约，脚本真实版本未在本 worktree 核实）。若 Gate 3 在 `state.json` 增加 `trigger-steer` 请求幂等映射，**必须保持 `version: 1` 与既有字段（`dispatchedChildren`/`reportedTurns`/`autoSteerRecords`）100% 向后兼容**，兼容旧文件与旧客户端；`deviceUiSettings` 与 `localStorage` 须全字段 `.default(...)` 兼容损坏/旧版数据 | 破坏 `state.json` `version: 1` 结构会导致 `personal_core_guard.py` 解析异常或误判；旧客户端/旧测试缺少新可选字段时需零迁移读取 | `session-dock/server/state.ts:15-60`、`tests/test_personal_core_guard.py`、`client/ui-state.ts:142-177`、`paseo-multi-repo/shared/schema.ts:468-497`（`EVID-03`, `EVID-04`, `EVID-07`） | 03 锁定 `state.json` 可选字段向后兼容与 Zod 全默认值 Schema；04 构造旧版 `state.json`/损坏/空盘测试向量 |
| MQ / 事件 / 异步任务 | `IMP-MOB001-session-dock-01,03` / 宿主事件订阅（无外部 MQ） | 无外部 MQ；客户端复用 `agents.list` + `agents.subscribe`（`index.client.tsx:660-692` 分页与 `includeArchived: false` 过滤）与 `SessionTimelineMonitor` 5s 轮询；服务端复用 `context-handoff` 共享 `paseo.session-role` 标签订阅链路（`hooks.ts:123,140-153,377`） | `agents.list` 含分页与过滤，漏出普通列表不能证明归档已生效；切走主会话或销毁时须正确 `unpinTrackedAgent` 与释放 `monitor` | **正向证据**：`index.client.tsx:330-345,650-723`、`server/hooks.ts:123,140-153,377`、`context-handoff/server/handoff-engine.ts:1408`（`EVID-05`, `EVID-11`） | 03 定义 `SessionTimelineMonitor` 生命周期与分页过滤不作归档终态依据；04 验证切会话/销毁不泄漏 |
| 缓存 / 本地状态 | `IMP-MOB001-session-dock-04` / `deviceUiSettings`（`scope: "device"`）、`localStorage`、内存 `Map` | 新增 `scope: "device"` `deviceUiSettings`（`hostId + parentAgentId` 复合键，仅客户端订阅，严禁进 `index.server.ts`）；Web 端保持 `localStorage`（`dismissedIssueKeys`）+ 同进程内存 `Map`（`blockedExpandedByParent`） | ① 原生 `AsyncStorage` 修订号并发冲突、防抖在途强杀、首次读 `status === "error"` 误覆写风险（`UNK-MOB001-06`）；② 多 Host 串键风险；③ Web 宽窄切换误清内存 `Map` | `use-device-ui-store-sync.ts:37-90`、`ui-store.ts:755-1210`、`ui-state.ts:122-205`、`web.ts:196-220,1735-1761`（`EVID-03`, `EVID-04`） | 03 定义复合键结构、修订号防覆写状态机与卸载 `flush`；04 覆盖强杀/写失败/首次读 `error`/修订冲突模拟/多 Host 隔离 |
| 配置 / 密钥引用 / 路由 | `IMP-MOB001-session-dock-02,04` | 保留 `scope: "host"` `sessionDockSettings`（`shared/settings.ts:22-27`，`index.server.ts:87`）；客户端 `SubagentOpenScreen` 注册新 `screenId`；无密钥写入 | 未注册 `screenId` 或缺 `navigation.openAgent` 的降级 | `shared/settings.ts:22-27`、`index.server.ts:87`、`client/web.ts:228-309`（`EVID-04`, `EVID-07`） | 03 定义 `screenId` 与 5 态降级视图；04 覆盖 5 类路由异常 |
| 鉴权 / 租户 / 审计 / 隐私 | `IMP-MOB001-session-dock-03` | 单用户授权上下文；手动 Steer 审计同时写 200 条有界 `auditLogs` 与 `this.logger.info/warn`（`auto-steer.ts:529-539`），延续 `L942` `redactSecrets` | 降级提示、审计日志与本地偏好不得暴露 token/密钥 | `session-dock/server/auto-steer.ts:529-539,942`（`EVID-08`） | 03 延续 `redactSecrets`；04 验证无敏感泄漏 |
| 其他入口与运维任务 | `IMP-MOB001-multi-repo-04` | `paseo-multi-repo/index.client.tsx:107-128` 两个 `addCommandCenterItem` 保持不变；`MultiRepoChangesPanel` 仅 `!compact` 可达 | 无 | `paseo-multi-repo/index.client.tsx:107-128`、`diff-model.ts:376-378`（`EVID-01`） | 04 纳入 `paseo-multi-repo` 全量单测回归 |

## 4. 证据分级与验证缺口

### 4.1 证据登记

| EVID ID | 要支持/推翻的判断 | 类型 | 基线 / 版本 / 环境 | 方法或命令、输入与观察时间 | 观察结果 / 证据绝对路径 | 能证明什么 / 不能证明什么 |
| --- | --- | --- | --- | --- | --- | --- |
| `EVID-01` | 隔离 worktree `9beb913` 中 `paseo-multi-repo` 入口、HeaderItem、`host-nav-collapse`、Diff 门控及 `scope: "device"` 参照模型 | `静态核查（隔离 worktree 9beb913）` | `feat/mobile-compat-mr-sd` @ `9beb913` | `read_file` & `quick_outline`（`2026-12-02`） | `index.client.tsx:21-49,70-105`；`host-nav-collapse.ts:3-9,62-64,76-79,107-121`；`ui-store.ts:136,341`；`diff-model.ts:376-378` | 证明 `host-nav-collapse` 未读 `layout.compact` 且默认展开的事实；不能证明运行时宿主容器表现 |
| `EVID-02` | `MultiRepoSidebar.tsx` 逐类 1–12 入口、#7 复用 #6 现状、4 组件 5 处 `hovered` 及三类创建失败路径 | `静态核查（隔离 worktree 9beb913）` | `9beb913` | 分段 `read_file` `MultiRepoSidebar.tsx`、`CreateSessionModal.tsx`、`UpgradeToMultiRepoModal.tsx`、`upgrade-to-multi-repo-model.ts`（`2026-12-02`） | 全文件 0 处 `dismiss`；#7 `L992->L2484` 走 #6 弹窗，`L2257` 属 #8 `L2311`；5 处 `hovered` 在 `L475,761,1162,1382,1528`；三类创建后置失败分支见 A.2 | 精确锁定全部改造点与三类失败差异；不能证明旧宿主 `dismiss` 注入状态 |
| `EVID-03` | `paseo-multi-repo` `scope: "device"` 与 `index.server.ts` 隔离模式可复用 | `静态核查（隔离 worktree 9beb913）` | `9beb913` | `read_file` `paseo-multi-repo/index.server.ts`, `schema.ts:466-497`, `use-device-ui-store-sync.ts:1-90`（`2026-12-02`） | `index.server.ts:93` 未注册 `deviceUiSettings`；`DeviceUiStoreSync` 在 Web 返回 `null` | 证明 Q5 的原生同步与 Web 零开销模式；不能证明宿主 `AsyncStorage` 冲突/强杀行为 |
| `EVID-04` | `session-dock` Web/原生分流、`ui-state.ts` 持久化、`web.ts` 载体清理/待挂载异步任务 vs 状态销毁、`timeline-cards.tsx` 限制 | `静态核查（隔离 worktree 9beb913）` | `9beb913` | `read_file` `ui-state.ts:122-205`、`web.ts:164,196-238,280-309,1428-1488,1735-1768,1829-1848`、`timeline-cards.tsx:243-450`（`2026-12-02`） | `web.ts:1756-1757` 无 `agentId` 全局卸载清空 `blockedExpandedByParent`；`L1747-1750` `purgeSessionState` 删单父态；`L1428-1488,1742-1743,1829-1848` 存在待挂载 rAF/定时器/插槽 `MutationObserver`，而 `syncSubagentDock` `L1764-1768` 仅查 `!isWebEnvironment`；`isWebEnvironment` `L223-225` 要求 `document` 与 `window` | 证明必须拆分纯载体清理与状态销毁、且纯载体清理必须同步取消待挂载任务并设 `!compact` 与代次守卫；不能证明 `web + compact` 宿主容器行为 |
| `EVID-05` | `session-dock/index.client.tsx` `activePlatform` 首帧竞态、`reconcilePills`、`addComposerPill` 与 `agents.list` 分页过滤 | `静态核查（隔离 worktree 9beb913）` | `9beb913` | `read_file` `session-dock/index.client.tsx:88,278-345,510-769`（`2026-12-02`） | `L88` 硬编码 `"web"`，`startAgentSync()`（`L754`）回调 `reconcilePills()`（`L657,715`）初次同步可先于挂载执行；`L660-692` 含分页与 `includeArchived: false` 过滤 | 证明首帧竞态与普通列表不可作归档终态依据；不能证明宿主内部 `archive()` 行为 |
| `EVID-06` | `context-handoff` `HandoffOpenScreen` 模式与共享 `paseo.session-role` 运行时触点 | `静态核查（隔离 worktree 9beb913）` | `9beb913` | `read_file` `context-handoff/client/timeline-notice.tsx:174-229`、`handoff-engine.ts:1408`、`session-dock/server/hooks.ts:123,140-153,377`（`2026-12-02`） | `handoff-engine.ts:1408` 写 `paseo.session-role`，`hooks.ts` 消费该标签过滤主控；两插件有共享宿主标签边界 | 证明 `addScreen` 桥接可行性及 `context-handoff` 共享标签只回归边界 |
| `EVID-07` | `session-dock` 服务端设置、`trigger-steer` RPC、`state.json` `version: 1` 与仓外 `personal_core_guard.py` 约束 | `静态核查（隔离 worktree 9beb913）` | `9beb913` | `read_file` `shared/settings.ts:22-27`、`shared/rpc.ts:108-141`、`server/rpc.ts:131-139`、`server/state.ts:15-60`、`index.server.ts:87`（`2026-12-02`） | `TriggerSteerInputSchema` 无 `requestId`；`state.ts:18,42,49-50` 明确注释兼容仓外 `personal_core_guard.py` | 证明 Steer 缺服务端去重及 `state.json` 必须保持 `version: 1` 向后兼容 |
| `EVID-08` | `session-dock` 手动 Steer 审计（内存+logger）与 `archiveSubagent` 现状 | `静态核查（隔离 worktree 9beb913）` | `9beb913` | `read_file` `timeline-monitor.ts:194,1008-1060`、`server/auto-steer.ts:529-539,841-958`、`index.client.tsx:278-297`（`2026-12-02`） | `auto-steer.ts:529-539` 同时写 200 条内存 `auditLogs` 与 `this.logger`；`archiveSubagent`（`L286`）直调 `archive()` 无 key 且 `finally` 清锁 | 证明 Steer 插件层缺请求终态，宿主 `archive()` 属外部未知边界 |
| `EVID-09` | 隔离 worktree 源码/测试环境、插件目录清单、主仓分支引用与 CodeGraph 未索引状态 | `实跑观测`（只读环境检查） | `9beb913` worktree & 主 checkout `78da556c` | `git rev-parse`、`git show-ref`、`git ls-remote`、`ls -d */`、`codegraph__codegraph_explore`（`2026-12-02`） | 工作区含 4 个插件目录（无 `token-ledger`/`beautiful-chat`）；无 `node_modules`/`tsx`；`refs/heads/main=78da556c`，`origin/main=a7b5a738` | 证明环境现状与插件清单同源性；不能替代测试通过 |
| `EVID-10` | `session-dock` `S1-A` 与 `paseo-multi-repo` 方案 A `@2x` 视觉/触控原型自检及用户选型 | `静态核查 + 样例图 DOM 实跑`（原型模拟，非真机） | `SRC-03` & `SRC-05`（390×844 `@2x` Chromium） | 读取 `/tmp/paseo-multi-repo-mobile-mockups/summary.md` 与 `/tmp/session-dock-mobile-mockups/summary.md`（`2026-12-02`） | 方案 A 与 `S1-A` 均 `overflowX: false`、`overlapCount: 0`、触控 `>=36px`；用户已选定 `S1-A` | 证明选型与 `IMP-MOB001-shared-02` 图审凭据；不能替代真实宿主运行时 |
| `EVID-11` | 锁定版本 SDK 契约（`0.18.1` / `0.17.5`）与 `paseo-plugin.json` 最低宿主声明 | `静态核查`（lockfile + 同版本安装件 `.d.ts` 对照） | `9beb913` lockfile + 主 checkout 同版本 `node_modules/@getpaseo/plugin` | 读取 `package-lock.json`、`paseo-plugin.json`、`dist/client/{contracts,buttons}.d.ts`（`2026-12-02`） | `paseo-multi-repo` 锁 `0.18.1`（`contracts.d.ts:86-98`）；`session-dock` 锁 `0.17.5`（`buttons.d.ts:14-27` `popover` 无焦点回落承诺；`contracts.d.ts:70-75` bottom sheet 归 `openPopover`） | 区分 SDK 静态类型承诺与宿主实际行为未知边界 |

### 4.2 未知项、阻塞与验证计划

> **纪律**：所有外部宿主与环境未知边界均独立单列如下，绝不伪装成已排除；明确区分可在 Gate 3 定案前关闭的前置调查项与留待 Gate 4/真机验证的残余项。

| 未知项 ID / IMP/RISK | 缺失证据及对设计的影响 | 是否阻碍方案正确性 / 理由 | 可执行验证方案、目标版本与所需环境 | 责任人 / 完成节点 | 失败时最小处置 / 阻塞或关闭条件 |
| --- | --- | --- | --- | --- | --- |
| `UNK-MOB001-01` / `IMP-MOB001-session-dock-01`, `RISK-MOB001-session-dock-02` | **`web + compact` 下宿主 Paseo `0.18.1` `addComposerPill` `popover` 外层包装的 `Escape` 拦截与触发节点卸载边界**：`0.17.5` `buttons.d.ts:14-27` 定义 `Content` 与 `close()`，未在类型中承诺宿主外层包装如何托管 `Escape` 或保留触发节点 | **已定案可执行降级与插件可控边界（不推迟至 Gate 3 定案）**：插件侧已锁定自有可控能力，外部宿主包装层行为显式归为 Gate 4 E2E 实测判据，不靠猜测关闭 | **目标宿主**：Paseo `0.18.1` Web 端（`390×844` `web + compact`）。**已定案插件可控边界**：`NativeSessionDockSheet` 自行承担内容层 ARIA `role="dialog"` / `accessibilityLabel="会话监控面板"`、挂载时初始焦点移入 Sheet 标题/关闭控件、内容层监听 `Escape` 调用 `props.close()`、并在 `hasWebDom` 守卫下记录打开前触发元素以在关闭时尽力回落焦点；**外部宿主边界判定**：宿主外层 Popover 包装层是否拦截 `Escape` 或提前卸载触发节点，由 Gate 4 真实浏览器 E2E（`390×844` Paseo `0.18.1`）直接实测判定 | `fe`（Gate 3 按已定案插件契约实现）& `qa`（Gate 4 `390×844` Paseo `0.18.1` 真实浏览器 E2E 直接判定） | 若 Gate 4 实测插件层 ARIA/初始焦点/`Escape`/焦点回落正常生效 → 通过 `AC-MOB001-session-dock-06`；**若实测宿主外层 Popover 包装拦截 `Escape` 或提前卸载触发节点致焦点回落被阻断 → 单列宿主缺陷阻塞或正式豁免记录上报 `led`/用户，严禁靠猜测关闭** |
| `UNK-MOB001-02` / `IMP-MOB001-multi-repo-02`, `RISK-MOB001-multi-repo-03` | **Android 宿主顶部「搜索 + X」关闭按钮修复状态 & `addSidebarHeaderItem` 返回 `null` 后外层间距** | **非阻塞**：`01-prd.md` §1.2 已明确不修改 Paseo Android 宿主源码，不影响插件内去重与 `dismiss()` | Batch 1 部署至目标 Android 宿主（`>=0.17.5` / `0.18.1`）后真机观察抽屉顶部并截图留档 | `qa` & 用户（Batch 1 真机验收） | 确认抽屉内导航 100% 自动 `dismiss()` 且无重复建区工具栏；宿主顶部问题另提单宿主仓 |
| `UNK-MOB001-03` / `IMP-MOB001-multi-repo-01`, `IMP-MOB001-session-dock-02` | **旧版本 Paseo 宿主（`<0.18.1`）是否注入 `PluginSidebarViewProps.dismiss` 与 `PluginScreenProps.navigation.openAgent`** | **非阻塞（已要求降级）**：缺失 `dismiss` 静默跳过，缺失 `openAgent` 进降级视图 | Gate 4 注入 `dismiss === undefined` 与 `openAgent === undefined` 单测，并在目标真机核验 | `fe`（Gate 3）& `qa`（Gate 4 + 真机） | 缺 `dismiss` 仍正常导航不报错；缺 `openAgent` `SubagentOpenScreen` 展示 ID、状态与返回按钮 |
| `UNK-MOB001-04` / `IMP-MOB001-shared-01`, `RISK-MOB001-shared-01` | **无头环境下 Electron 桌面宿主受限口径** | **非阻塞（Gate 4 须单列受限口径）**：严禁以 Web Playwright 冒充 Electron 通过 | Gate 4 对两插件分别列出 ① 桌面 Web Playwright E2E 与 ② Electron 桌面宿主核验 runner/fixture | `qa`（Gate 4）& 交付核验人 | 无头缺显示环境记 `未测/受限（缺 Electron 桌面显示环境）` 并在桌面环境补跑 |
| `UNK-MOB001-05` / `IMP-MOB001-session-dock-03`, `RISK-MOB001-session-dock-05` | **Paseo 宿主内部 `agents.ref(id).archive()` 幂等语义、终态查询接口与延迟行为**（区别于插件自身 `trigger-steer` 缺口） | **已锁定可执行保守边界（不阻塞 Gate 2）**：无宿主归档请求级凭据时的跨重进持续锁存规则已在 Gate 2 定案（同步 `01-prd.md:233`），`trigger-steer` 具体 `requestId` 协议在 Gate 3 落地 | Gate 3 实现 `trigger-steer` `requestId` 协议与 `archive` 跨重进保守锁存状态机；Gate 4 编写状态机单测覆盖超时后仍活跃、普通分页/过滤列表缺席、延迟落地、明确 `archived` 确认、**手动重载/重进后仍无权威结果继续锁存反例**与 Host 失联 | `rd` & `fe`（Gate 3 落地）、`qa`（Gate 4 状态机覆盖） | **已锁定保守安全边界**：归档请求超时/断连致结果未知时，对该 `subagentId` 持续锁存禁二次提交归档；仅刷新明确观测 `archived` 时解除待核对态并永久禁归档；缺权威未执行证明或同键幂等保证前不凭普通列表缺席或单次活跃快照自动解锁重发；**手动重载/重进会话仅触发重新核对，仍无权威终态时必须跨重进继续保留该目标锁** |
| `UNK-MOB001-06` / `IMP-MOB001-session-dock-04`, `RISK-MOB001-session-dock-06` | **原生 `scope: "device"` 宿主 `AsyncStorage` 在修订号并发冲突、防抖在途 OS 强杀与首次读 `status === "error"` 时的实际宿主表现**（目标宿主 `0.18.1` / `>=0.17.5`） | **非阻塞（Gate 3/4 须建模防御接缝）**：可参照 `paseo-multi-repo/ui-store.ts:1186-1210` 修订号守卫并在 Gate 4 做高保真模拟观测 | Gate 3 锁定 `lastSyncedDeviceRevision` 合并、`status === "error"` 禁覆写与 `250ms` 防抖+卸载 `flush`；Gate 4 构造并发修订冲突、`save()` reject、在途强杀与首次读 `error` 高保真单测桩 + 真机冷重启核验 | `fe`（Gate 3）、`qa`（Gate 4 模拟 + Batch 2 真机） | 首次读 `error` 以内存空态渲染绝不覆写磁盘；写失败/强杀冷重启恢复上次成功版本且 Sheet 默认收起 |

## 5. 失效模式与风险处置

### 5.1 本次风险方法与量表

| 项目 | 本次约定 / 依据 |
| --- | --- |
| 定性优先级 | 采用团队评审分级：`P0`（阻塞核心闭环/数据损坏/桌面回归/重复副作用）、`P1`（功能降级/异常提示不清/无障碍缺口）、`P2`（视觉微瑕/次要体验） |
| 是否使用数值 S/O/D | **否**——当前无真机发生率与探测度统计样本，按模板要求仅做定性优先级与完整失效链记录，不填推测数值 |
| 严重度 S / 发生度 O / 可探测度 D | N/A（定性记录于 FMEA 表；聚焦失效链、现有控制缺口与验收用例） |
| 聚合/优先处理规则 | N/A；所有 `P0` 风险必须有明确 Gate 3 `CONTRACT`/`DEC` 处置与 Gate 4 强制用例覆盖 |
| 残余风险接受人 | 业务/外部宿主边界取舍交用户；技术与插件内控制由 `led` 核验、独立 `cr` 评审确认 |

### 5.2 FMEA / 风险表

| RISK ID / REQ/AC/IMP | 服务/功能与失效模式 | 触发原因 | 局部影响 → 最终业务影响 | 现有预防/检测控制与证据 | 定性优先级及依据 | 设计处置 / 验证用例 | 残余风险、责任人及接受依据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `RISK-MOB001-shared-01` / `REQ-MOB001-shared-01` / `IMP-MOB001-shared-01`, `IMP-MOB001-session-dock-01,04` | 桌面宽屏（`web + !compact`）回归，或 Web 宽窄往返切换遗留僵尸 `.sd-card`、压栈旧异步任务在切窄后重建卡片，或误清空 `blockedExpandedByParent`/`manualState` | 分流误判泄漏移动端逻辑；或纯载体清理漏取消 `web.ts:1742-1743,1829-1848` 待挂载 rAF/定时器/插槽观察器且 `L1764-1768` 未检 `!compact`/代次；或误调全局 `unmountSubagentDock` 清空 `L1757` | 桌面端异常浮层、窄屏延迟重建 `.sd-card` 遮挡；或窄屏切回宽屏丢失多父会话阻塞条展开记忆与 Web `manualState` | `web.ts:1428-1488,1735-1768,1829-1848` 未拆分纯载体清理与状态销毁，`syncSubagentDock` 未检 `!compact` 与代次守卫（`EVID-04`） | **P0**（桌面零回归红线 & 状态连续性） | Gate 3 拆分纯载体清理（移除 `.sd-card` 与 resize observer，**同步取消全部待挂载 rAF/定时器/插槽观察器并递增/失效化载体挂载代次守卫**，`syncSubagentDock` 校验 `!compact` 且代次匹配）与 `purgeSessionState` 销毁；Gate 4 设两插件桌面 Web E2E + Electron 独立对照 + **宽屏安排延迟挂载→切入 `compact` 并令插槽出现验证旧任务无法重建→切回宽屏保留多父会话 `blockedExpandedByParent` 与 `manualState` + 冷重启清空差异用例** | 若无头 Electron 受限记 `未测/受限`；`fe` / `qa` / `led` |
| `RISK-MOB001-multi-repo-01` / `REQ-MOB001-multi-repo-01` / `IMP-MOB001-multi-repo-01` | 弹窗（#6/#7）、快捷（#8）或升级（#12 `openAgent` 与 `openWorkspace` 双分支）创建 RPC 已成功，但后续跳转抛错导致重复创建、误报失败或未刷新列表 | 三类路径创建与跳转处于同 `try` 链（`CreateSessionModal.tsx:146-153`、`MultiRepoSidebar.tsx:2284-2346`、`upgrade-to-multi-repo-model.ts:969-980`） | 弹窗留窗重提产幽灵会话、快捷误报「创建失败」且未防重送致再点 `+`、升级后 `openAgent`/`openWorkspace` 抛错误回退错误态或重提 | 当前三类路径均未隔离“创建落盘”与“导航跳转”后置失败与防重送（`EVID-02`） | **P0**（已确定副作用重复执行） | Gate 3 按 A.2 改造三类路径（#6/#7 关窗刷新禁重提；#8 解除进行中标记并加短防抖/禁用重复创建态+立即刷新+防重送；#12 覆盖 `openAgent` 与 `openWorkspace` 双分支关窗刷新禁重提）；Gate 4 覆盖三类注入 `openAgent`/`openWorkspace` 抛错、部分成功、toast、刷新、不再触发创建/升级 RPC 与 `dismiss` 0 次断言 | 无残余阻塞；`fe` / Batch 1 |
| `RISK-MOB001-multi-repo-02` / `REQ-MOB001-multi-repo-01` / `IMP-MOB001-multi-repo-01` | 仅打开弹窗/取消/`openScreen` 失败/创建 RPC 失败误调 `dismiss()`，或缺 `dismiss` 抛错，或 #7 分母口径混淆 | 未区分触发弹窗与实际导航；未判空；误将 #7 基线复用 #6 弹窗视作独立直建入口 | 抽屉早关打断操作、旧宿主崩溃、或验收分母虚计数 | 当前 `MultiRepoSidebar.tsx` 0 处 `dismiss`（`EVID-02`） | **P0**（阻塞核心导航流程） | Gate 3 封装跳转收起守卫（`dismiss?.()`）；**已按 `led` 拍板定案保留 #7 现有弹窗经 #6 提交（`compact` 11 类用户操作点 / 10 条独立执行路径，原生 `!compact` 12 类 / 11 条独立执行路径，已同步 `01-prd.md:199`）**；Gate 4 逐类断言 `1` vs `0` 及 `undefined` 降级 | 旧宿主无 `dismiss` 依赖宿主返回（`UNK-MOB001-03`）；`fe` & `led` |
| `RISK-MOB001-multi-repo-03` / `REQ-MOB001-multi-repo-02` / `IMP-MOB001-multi-repo-02` | 原生端重复工具栏，或 `web + compact` 在默认展开/锚点缺失/resize 下现双主建区入口 | HeaderItem 未判 `platform !== "web"`；`host-nav-collapse.ts` 未看 `layout.compact` 且 `ui-store.ts:136` 默认 `false` 展开 | 移动端与窄屏出现双份「新建工作区 / AI 建区」挤压高度 | `host-nav-collapse.ts:3-121` 仅依 Web DOM 锚点与偏好（`EVID-01`） | **P1**（体验与 AC-02 单入口阻塞） | Gate 3 两头部组件非 Web 返回 `null`，并按 A.3 补齐 `web + compact` 4 场景单入口策略（`web + !compact` 严格沿用用户偏好）；Gate 4 组件单测 + 窄宽 E2E + 真机间距 | 宿主外层间距属外部边界（`UNK-MOB001-02`）；`fe` & `qa` |
| `RISK-MOB001-multi-repo-04` / `REQ-MOB001-multi-repo-03` / `IMP-MOB001-multi-repo-03` | 触屏下会话行误触直归档、热区 `<36px` 或重叠 | 4 个组件 5 处 `hovered` 行尾（`L475,761,1162,1382,1528`）；会话行仅放直归档按钮 | 轻触即归档活跃会话或不可达/溢出 | 当前行尾仅 `hovered` 触发（`EVID-02`） | **P0**（防误归档数据操作） | 落实方案 A：会话/子会话常显 `···` 进含「归档会话」菜单；单主会话菜单区分「归档当前会话」与「安全归档工作区」；热区 `>=36px`、中文 label、Web/compact 焦点回落 | Gate 4 单测 + `390×844` 渲染校验；`fe` / Batch 1 |
| `RISK-MOB001-session-dock-01` / `REQ-MOB001-session-dock-01,03` / `IMP-MOB001-session-dock-01` | `activePlatform` 初次同步竞态误判 Web，或移动端自动弹出 Sheet | `L88` 硬编码 `"web"` 且 `startAgentSync` 初次同步可先于 `DockControllerIcon` 挂载触发 `reconcilePills`；若复用 `cardExpanded` 会自动弹窗 | 原生或 polyfill 环境首帧误走 DOM 分支（风险推断）；自动弹 Sheet 打断输入 | 当前靠 `!isWebEnvironment`（要求 `document`+`window`）拦截 `reconcilePills`（`EVID-04`, `EVID-05`） | **P0**（首帧竞态与强打扰） | Gate 3 绑定 `Platform.OS`/`hasWebDom` 消除 `"web"` 假定；`popover` 打开态与 `cardExpanded` 解耦，全周期 `0` 自动弹窗；Gate 4 首帧并发与 5 态 0 弹窗单测 | 无；`fe` / Batch 2 |
| `RISK-MOB001-session-dock-02` / `REQ-MOB001-session-dock-01,03` / `IMP-MOB001-session-dock-01` | `web + compact` `popover` 焦点迷失 / 缺 `Escape` 回落胶囊，或超 3 子 Agent 不可滚动 | `0.17.5` `buttons.d.ts:14-27` 未承诺 `popover` 宿主外层包装焦点回落（`UNK-MOB001-01`）；未设 `ScrollView` | 键盘/读屏用户焦点丢失；长列表截断 | `ui.d.ts` `ScrollView` 支持（`EVID-11`） | **P1**（已定案插件可控边界，Gate 4 实测外部宿主包装） | Gate 3 按 `UNK-MOB001-01` 已定案契约实现 `NativeSessionDockSheet`（`role="dialog"` / `accessibilityLabel="会话监控面板"`、初始焦点移入标题/关闭控件、内容层 `Escape` 调 `props.close()`、`hasWebDom` 记录打开前触发元素尽力回落焦点、`S1-A` 10/6/12 项与 `>3` 滚动引导）；Gate 4 在 `390×844` Paseo `0.18.1` 真实浏览器 E2E 直接判定外层 Popover 包装是否拦截 `Escape` 或提前卸载触发节点 | 若宿主阻断焦点回落则单列宿主缺陷阻塞/豁免记录，不靠猜测关闭；`fe` & `qa` |
| `RISK-MOB001-session-dock-03` / `REQ-MOB001-session-dock-02` / `IMP-MOB001-session-dock-02` | `SubagentOpenScreen` 误将失联/未知报成已归档，或缺 `openAgent` 卡死 | 未区分 `agent === null` 与查询超时/异常；未判 `navigation?.openAgent` | 误以为子 Agent 已丢弃而重复派发，或白屏无法返回 | 当前原生隐藏跳转入口（`EVID-04`） | **P1**（错误引导与死胡同） | Gate 3 建模 5 类异常（第 5 类提示「暂无法确认该子 Agent 状态（连接异常或查询超时）」+ 重试 + 返回）；Gate 4 逐类单测 | 依赖旧宿主注入（`UNK-MOB001-03`）；`fe` / Batch 2 |
| `RISK-MOB001-session-dock-04` / `REQ-MOB001-session-dock-03` / `IMP-MOB001-session-dock-03` | `trigger-steer` 超时未知重发或过早解锁，或破坏 `state.json` `personal_core_guard.py` 兼容 | `shared/rpc.ts:108-141` 与 `auto-steer.ts:841-958` 无 `requestId` 去重与请求终态；仓外 `personal_core_guard.py` 消费 `state.json` `v1` | 重复发送 Steer 纠偏指令；或改坏 `state.json` 破坏护栏脚本 | 插件层缺 `requestId`；`state.ts:18,42,49-50` 有 `v1` 兼容注释（`EVID-07`, `EVID-08`） | **P0**（重复副作用 & 外部兼容红线） | Gate 3 扩展 `requestId` 幂等与查询且严格维持 `state.json` `version: 1` 向后兼容；客户端建 4 态锁（仅权威确认未执行或同键重放解锁，延迟缺终态继续锁存）；Gate 4 状态机与旧版 `state.json` 兼容单测 | 仓外脚本版本未核实（按 `v1` 兼容红线守护）；`rd` & `fe` |
| `RISK-MOB001-session-dock-05` / `REQ-MOB001-session-dock-03` / `IMP-MOB001-session-dock-03` | `archiveSubagent` 超时后凭普通列表缺席、活跃快照或手动重载误解锁重发，或 Host 失联误操作 | `index.client.tsx:278-297` `archivingIds` `finally` 清锁且 `archive()` 无键；`L660-692` 列表有分页与 `includeArchived: false` 过滤；宿主 `archive()` 语义未知（`UNK-MOB001-05`） | 超时在途期间重复发起归档或因分页缺席/重载误判未生效 | 当前 `finally` 即删锁，`archivingIds` 仅防并发（`EVID-05`, `EVID-08`） | **P1**（宿主未知边界安全保守处置） | 已在 Gate 2 锁定可执行保守边界（同步 `01-prd.md:233`）并交 Gate 3/4 落地：**超时/断连致结果未知时持续锁存 `subagentId` 禁二次归档；仅刷新明确观测为 `archived` 时解除待核对态并永久禁归档；缺宿主权威未执行证明或同键幂等保证前不凭普通分页列表缺席或单次活跃快照自动解锁重发；手动重载/重进会话仅触发重新核对，仍无权威终态时必须跨重进继续保留该目标锁**；Host 失联禁全部写操作；Gate 4 覆盖超时仍活跃、分页缺席、延迟落地及**手动重载/重进后仍无权威结果继续锁存反例** | `UNK-MOB001-05` 属外部宿主能力；`fe` / Batch 2 |
| `RISK-MOB001-session-dock-06` / `REQ-MOB001-session-dock-04` / `IMP-MOB001-session-dock-04` | 原生端首次读 `error` 误覆写磁盘、强杀/并发修订号冲突丢状态、多 Host 串键，或 `deviceUiSettings` 误注册服务端 | 异步未就绪前写回；未用 `hostId + parentAgentId`；原生 `AsyncStorage` 冲突/强杀行为未实测（`UNK-MOB001-06`） | 磁盘已有偏好被擦除或串扰 | 已有 `paseo-multi-repo` `ui-store.ts:1186-1210` 参考模型（`EVID-03`） | **P0**（持久状态丢失与串扰） | Gate 3 强制修订号守卫、`hostId + parentAgentId` 复合键、`status === "error"` 禁覆写、`250ms` 防抖+卸载 `flush`，禁 `index.server.ts` 注册；Gate 4 覆盖 7 类模拟与真机冷重启 | `UNK-MOB001-06` 需真机/高保真模拟闭环；`fe` / Batch 2 |

## 6. Gate 2 与交接

- [x] 每个 REQ/AC 均有对应 `IMP`（含 `IMP-MOB001-shared-02` 交付治理项）与精确到 `9beb913` 文件:行的基线证据，直接修改、只回归调用方、`context-handoff` 共享标签边界、缺席插件外部边界及仓外消费方均已如实登记。
- [x] 所有相关客户端、RPC、锁定版本 SDK、设置、缓存、存量数据（含 `personal_core_guard.py`）与外部宿主维度均有结论或显式未知项，源码基线（`9beb913`）与 CodeGraph 未索引/降级核查可追溯。
- [x] 静态核查、实跑环境观测与样例图原型验证已严格区分；未将缺少 `node_modules` 或 CodeGraph 未索引误判为零影响。
- [x] **前置边界已全部定案（无推迟至 Gate 3 的定案待决项）**：
  - `S01`：`led` 已拍板 #7 保留现有 `CreateSessionModal` 弹窗并经 #6 提交（`compact` 11 类用户操作点 / 10 条独立执行路径；原生 `!compact` 12 类 / 11 条独立执行路径；已同步 `01-prd.md:199`），三类创建后置失败与防重送（含 #12 `openAgent`/`openWorkspace` 双分支）断言已落入 A.2 与 FMEA。
  - `N01`：已补齐 `session-dock/client/web.ts:1742-1743,1764-1768,1829-1848` 待挂载 rAF/定时器/插槽 `MutationObserver` 取消与载体挂载代次守卫，严格保留多父会话 `blockedExpandedByParent` 与 Web `manualState`，压栈旧任务回归场景已移交 Gate 3/4。
  - `T01`：已拆开 Mermaid 弹窗「仅打开/取消 → 保持抽屉（无错误提示，dismiss 0 次）」与「创建 RPC 失败 → 保持抽屉 + 提示错误」独立分支，修正全部 3 处图边语义；`UNK-MOB001-01` 已锁定 Paseo `0.18.1` 下插件侧 `role="dialog"` / `accessibilityLabel` / 初始焦点 / `Escape` / `hasWebDom` 触发元素焦点尽力回落边界，宿主外层 Popover 包装层由 Gate 4 `390×844` 真实浏览器 E2E 实测判定。
  - `T02`：已锁定 `archive()` 无宿主请求凭据下的跨重进持续锁存边界（手动重载/重进仅触发重新核对，仍无权威结果继续锁存并纳入 Gate 4 反例断言），并同步收窄 `01-prd.md:233`；`trigger-steer` 具体 `requestId` 协议与非阻塞残余项（`UNK-MOB001-02/03/04/06`）已明确移交 Gate 3 设计与 Gate 4 验证。
- [x] **Gate 2 已通过并移交 Gate 3/4**：独立 `cr`（Codex）经 `v0.1`→`v0.2`→`v0.3` 确认关闭 6/8 项 P1，`led` 已逐条核验闭合最后两处文档收口（T01 弹窗图分支与 T02 跨重进锁存契约，升级 `v0.4`），Gate 2 状态置为 `Approved` 并正式移交 Gate 3（`03-tech-spec.md`）与 Gate 4（`04-test-plan.md`）。

| 评审版本 / 01基线 | 作者 | 评审人/独立性 | led核验 | 日期 | 结论/问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v0.1` / `01-prd.md v0.4`（SHA-256 `44ebd8641966a64a5207968aa8ecc6b01d095290f1e3e61679a6ec3ea8b0239d`） | `fe` | `cr`（非作者独立只读双轴评审，报告 `/tmp/opencode/mob001-gate2-cr-v0.1.md`） | 待核验 | `2026-12-02` | `CHANGES_REQUESTED`：P0 0 项，P1 7 项（S01–S04、T01–T03），P2 3 项 | `v0.1` SHA-256 `f32925dc573210cc793fd67b9deb76cd99be085b894f9be2c610d6d78bb608a6`（基线 `9beb913`） |
| `v0.2` / `01-prd.md v0.4`（含 P2-1 历史来源标注同步） | `fe` | `cr`（非作者独立只读增量复审，报告 `/tmp/opencode/mob001-gate2-cr-v0.2.md`） | 已反馈待 `v0.3` 收口后放行 | `2026-12-02` | `CHANGES_REQUESTED`：P1 S02/S03/S04/T03 与 3 项 P2 已关闭；余 3 项 P1（S01、T01、T02）与新增 1 项 P1（N01） | `v0.2` SHA-256 `57d901005a9dfe2f71449e1c1d7a229024c5ddb9708dee3cffd996c11d763ca4`（基线 `9beb913`） |
| `v0.3` / `01-prd.md v0.4`（同步 `L199/L233` 极小对齐注释） | `fe` | `cr`（非作者独立只读定向复核，报告 `/tmp/opencode/mob001-gate2-cr-v0.3-targeted.md`） | 已收口余 2 处至 `v0.4` | `2026-12-02` | `CHANGES_REQUESTED`：S01、N01 关闭（累计 6/8 项 P1 由 CR 确认关闭），仅余 T01 弹窗图分支与 T02 跨重进锁存表述 | `v0.3` SHA-256 `262f9073e80de9d7ad74e7116152bc0b51c4861a288b99e3edab6dd0211ece42`（基线 `9beb913`） |
| `v0.4` / `01-prd.md v0.4`（SHA-256 `4e5c04f3…`） | `led`（2 处最小 review 收口） | `cr` 累计确认关闭 6/8 P1 + `led` 逐条核验闭环 T01/T02 末 2 处 | `led` 已核验放行 | `2026-12-02` | `Approved`：全部 8 项 P1 与 3 项 P2 闭环，正式移交 Gate 3（`03-tech-spec.md`）与 Gate 4（`04-test-plan.md`） | `Approved v0.4 @ 9beb913` |
