# 03 · 技术方案与服务契约：`paseo-multi-repo` 与 `session-dock` 移动端（Android/iOS/紧凑屏）兼容升级

> 先读 [使用与来源索引](README.md)。输入为通过 Gate 1 的 [01 PRD](01-prd.md)（`v0.4`，`Approved`）与通过 Gate 2 的 [02 影响分析](02-impact-analysis.md)（`v0.4`，`Approved`）。本文面向 `fe`、`rd`、`qa` 与 `cr` 锁定两插件跨端技术设计、数据/RPC 契约、异常与补偿状态机、兼容矩阵及分批发布/回滚策略。参考 S05（近似 C4 视图）、S06（arc42）与 S07（OpenAPI 3.1.1 契约思想，实际前后端通过 Zod RPC Schema 表达）作团队适配；下方 Mermaid 为近似 C4 视图与运行时序列，不将容器、组件和部署混层命名为正式 C4 图。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `MOB-001` / 本地规格目录 `docs/specs/mobile-android-compat/`（无外部 Tracker ID） |
| 文档视角 / 归属服务 | 双插件协同总纲（同仓独立拆批：`multi-repo` 对应 `paseo-multi-repo`，`session-dock` 对应 `session-dock`，公共原则与分流契约归 `shared`） |
| 文档 ID / 模板修订 | `SPEC-MOB-001` / `v2.0` |
| 源码基线提交 | `9beb913d864e62d2b71ded1f98b29e5d3a367a60`（隔离 worktree 分支 `feat/mobile-compat-mr-sd`） |
| 文档版本 / 内容指纹 | `v0.4` / `9beb913d864e62d2b71ded1f98b29e5d3a367a60`（Gate 3 已关闭；落盘 SHA-256 见交付记录） |
| 文档状态 | `Approved`（CR 独立核验闭环 SP-02/03/04/05、ST-01/03，并由 `led` 逐条核验闭环 SP-01 `ledgerEpoch` 确定性代次隔离、ST-02 权威账本硬停写门禁与 ST-04 时序图分支，正式移交 Gate 4） |
| 作者 / 责任人 | `fe`（`v0.1`–`v0.3`）、`led`（`v0.4` 末 3 项收口与 Gate 3 核验放行） |
| 贡献人 / 各服务设计人 | `fe`（`paseo-multi-repo` & `session-dock` 客户端、跨端载体、UI/持久化设计）、`rd`（`session-dock` `trigger-steer` 服务端幂等协议输入）、`qa`（可测性与测试接缝输入） |
| 独立评审人 / led 核验人 | `cr`（已产出 `v0.1`、`v0.2`、`v0.3` 独立只读评审确认闭环 6/9 项）/ `led`（逐条核验闭合 SP-01/ST-02/ST-04 放行） |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [01 PRD](01-prd.md)（`v0.4`，`Approved`；Gate 1 获批前内容基线 SHA-256 `44ebd8641966a64a5207968aa8ecc6b01d095290f1e3e61679a6ec3ea8b0239d`，当前工作树批准记录回填后精确 SHA-256 `4e5c04f3eb4f925e4c30865e23995723efad69cb9a1711b98018ea258482edec`，Gate 1 QA `PASS`）、[02 影响分析](02-impact-analysis.md)（`v0.4`，`Approved`，精确 SHA-256 `0eafcb0c2766c7ac3dc125425bdcd75bc6ea6b9c4d4bff8320956556e85fb6f1`，Gate 2 已闭环）、04 测试方案（待 Gate 4 创建） |
| 共享总纲 / 共享契约 | N/A：同仓双插件协同，跨端正交判定契约（`CONTRACT-MOB001-shared-01`）与交付顺序门禁（`DEC-MOB001-shared-02`）在本总纲统一定义 |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd`（含 `paseo-multi-repo` 与 `session-dock`） |
| 适用 / 裁剪 | 全部核心章节适用；无关系型数据库、无外部 MQ、无 BFF，§3.3 与 §5.1 按“客户端局部存储（`localStorage` / `scope: "device"` / `sessionStorage`）、插件服务端本地文件 `state.json` `version: 1` 与宿主能力边界”裁剪说明；无 HTTP REST 端点，§4 以 Zod RPC / SDK 契约与 React Props Schema 严格替代 OAS 3.1.1 |
| Gate / 审批对应版本 | `Gate 3` / `Approved v0.4 @ 9beb913d864e62d2b71ded1f98b29e5d3a367a60`（关联 `01-prd.md v0.4` 与 `02-impact-analysis.md v0.4`；已确认 `@2x` 视觉基线：Batch 1 方案 A、Batch 2 方案 `S1-A`） |

同目录默认链接：[01](01-prd.md)、[02](02-impact-analysis.md)、[README](README.md)、04 测试方案（待 Gate 4 创建）。

## 1. 目标、边界与设计决策

| REQ/AC / IMP/RISK | 必须保持的业务/技术不变量 | 方案响应 / 验证方式 | 约束来源与版本 | 未决项及处置 |
| --- | --- | --- | --- | --- |
| `REQ-MOB001-shared-01` / `AC-MOB001-shared-01` / `IMP-MOB001-shared-01` / `RISK-MOB001-shared-01` | `web + !compact` 桌面宽屏零改动、零回归；Web 越过 `compact` 阈值双向平滑切换无僵尸 DOM；`blockedExpandedByParent` 与 Web `manualState` 同会话切换连续、冷重启不持久化 `blockedExpandedByParent`；两插件保留桌面 Web 与 Electron 各自独立验证入口 | `CONTRACT-MOB001-shared-01`、`DEC-MOB001-shared-01`、`CONTRACT-MOB001-session-dock-01`（纯载体清理 `detachSubagentDockCarrier` + 挂载代次守卫 `carrierMountEpoch`）；04 对应独立桌面 Web Playwright + Electron 核验 + 宽窄往返用例 | `01-prd.md` `v0.4` §1.1/§4.1/§7、`02-impact-analysis.md` `v0.4` §1.1/§5.2 | `UNK-MOB001-04`（无头环境 Electron 缺显示设备记 `未测/受限`，不以 Web 冒充） |
| `REQ-MOB001-shared-02` / `AC-MOB001-shared-02` / `IMP-MOB001-shared-02` | Gate 1–4 全通过后才进入编码；`to-tickets` 按 Batch 1 与 Batch 2 解耦；**Batch 1 必须先完成开发、QA 与独立 CR 交付，再推进 Batch 2**；已锁定 `@2x` 方案 A 与 `S1-A` | `DEC-MOB001-shared-02` 与 §7 发布/回滚编排（Batch 1 独立上线与回滚，Batch 2 严禁阻塞 Batch 1） | `01-prd.md` `v0.4` §1.2/§8、`02-impact-analysis.md` `v0.4` §1.1/§2.3 | 无 |
| `REQ-MOB001-multi-repo-01` / `AC-MOB001-multi-repo-01` / `IMP-MOB001-multi-repo-01` / `RISK-MOB001-multi-repo-01,02` | `compact` 有效分母 **11 类操作点 / 10 条独立导航路径**（#7 保留 `CreateSessionModal` 复用 #6 提交，排除 #11 Diff），原生 `!compact` **12 类 / 11 条**；仅在 `isMobileOrCompact` 或原生 `!compact` 抽屉态且目标打开/跳转成功调 `dismiss?.()` 恰 1 次（`web + !compact` 0 次）；`#1/#2` 由 `MultiRepoSidebarView` 作为单一 `dismiss` 所有者；**保留 `#12` `handoff.status === "failed"` 部分成功恢复视图与双代次守卫**；创建 RPC 成功但后置 `openAgent`/`openWorkspace` 失败必须禁重提、刷新列表、toast 提示且 `dismiss` 0 次 | `CONTRACT-MOB001-multi-repo-01`（`navigateAndDismiss` 守卫）、`CONTRACT-MOB001-multi-repo-02`（#6/#7、#8 双快捷落点 `L2257`/`L2307`、#12 三条子路径解耦「创建落盘」与「后置跳转」及防重送） | `01-prd.md` `v0.4` §4.1/§5、`02-impact-analysis.md` `v0.4` A.1/A.2（`led` 定案） | `UNK-MOB001-03`（旧宿主未注入 `dismiss` 时安全降级，由用户走宿主返回关闭） |
| `REQ-MOB001-multi-repo-02` / `AC-MOB001-multi-repo-02` / `IMP-MOB001-multi-repo-02` / `RISK-MOB001-multi-repo-03` | `android`/`ios` 与 `web + compact` 同一视口仅存在单一可见主建区入口；`web + !compact` 严格继续沿用用户既有 `hostHeaderNavCollapsed` 偏好（默认 `false`） | `CONTRACT-MOB001-multi-repo-03`、`DEC-MOB001-multi-repo-03`（经 `@getpaseo/plugin@0.18.1` `contracts.d.ts:73-79` 核证 `PluginSidebarItemProps` 携带 `layout`，在两 `HeaderItem` 对 `isMobileOrCompact(layout)` 返回 `null`，不改写 `hostHeaderNavCollapsed`） | `01-prd.md` `v0.4` §4.1、`02-impact-analysis.md` `v0.4` A.3、`@getpaseo/plugin@0.18.1` | `UNK-MOB001-02`（Android 宿主顶部 X 与 HeaderItem 空容器微距属宿主边界，真机留证） |
| `REQ-MOB001-multi-repo-03` / `AC-MOB001-multi-repo-03` / `IMP-MOB001-multi-repo-03` / `RISK-MOB001-multi-repo-04` | `isMobileOrCompact` 下禁用 `hovered` 独占操作；方案 A 常显行尾，会话/子会话行统一进含「归档会话」的操作菜单（禁单点误归档）；热区 `>= 36` CSS px/dp、零重叠、零溢出、纯图标中文 `accessibilityLabel`；Web/compact 菜单关闭焦点回落 | `CONTRACT-MOB001-multi-repo-04`、`DEC-MOB001-multi-repo-04`（改造 4 组件 5 处 `RowTrailingStatusOrActions` 与复用 `ActionMenu` Modal） | `01-prd.md` `v0.4` §4.1/§6、`02-impact-analysis.md` `v0.4` §2.3 A、`SRC-03` 方案 A | 无 |
| `REQ-MOB001-shared-01` / `AC-MOB001-shared-01` / `IMP-MOB001-multi-repo-04` / `RISK-MOB001-shared-01` | **只回归 / 模式复用（零源码修改）**：保留 `paseo-multi-repo` 既有 `canOpenWorkspaceChangesPanel(compact)`（`diff-model.ts:376-378`）、`shared/schema.ts` `deviceUiSettings` 与 `use-device-ui-store-sync.ts`（`ui-store.ts`）契约不被破坏，并作为 `session-dock` Q5 状态机复用对照基线 | `CONTRACT-MOB001-shared-01`、`CONTRACT-MOB001-multi-repo-04`（`L2915` Diff 隐藏仅回归）、`DEC-MOB001-session-dock-06`（严格复用 `use-device-ui-store-sync.ts` 模式，仅改回归 `04` 用例） | `01-prd.md` `v0.4` §1.1/§4.1、`02-impact-analysis.md` `v0.4` §2.3 A `IMP-MOB001-multi-repo-04` | 无 |
| `REQ-MOB001-session-dock-01,03` / `AC-MOB001-session-dock-01,03,06` / `IMP-MOB001-session-dock-01` / `RISK-MOB001-session-dock-01,02` | 消除 `activePlatform = "web"` 首帧竞态；子 Agent 会话不渲染胶囊；合格主会话在 `isMobileOrCompact` 渲染底部胶囊，全周期 **0 次自动弹窗**；点击通过 `popover` 呈现已选定 **`S1-A` 一体化滚动 Sheet**（10 顶栏 + 6 主 HUD + 12 子列表 + `>3` 滚动引导 + `ScrollView`）；落实插件侧 `role="dialog"`/初始焦点/`Escape`/触发元素焦点尽力回落与原生读屏语义 | `CONTRACT-MOB001-session-dock-01`、`CONTRACT-MOB001-session-dock-02`、`DEC-MOB001-session-dock-01`、`DEC-MOB001-session-dock-02` | `01-prd.md` `v0.4` §4.1/§8、`02-impact-analysis.md` `v0.4` §4.2 `UNK-MOB001-01`、`SRC-05` `S1-A` | `UNK-MOB001-01`（宿主 `0.18.1` 外层 Popover 包装是否拦截 `Escape` 或提前卸载触发节点留待 Gate 4 `390×844` E2E 实测判定） |
| `REQ-MOB001-session-dock-02` / `AC-MOB001-session-dock-02,04` / `IMP-MOB001-session-dock-02` / `RISK-MOB001-session-dock-03` | Sheet 子行、`SubagentTaskCard`、`SubagentResultCard` 三入口统一经 `SubagentOpenScreen` 桥接跳转；使用真实 `PaseoAgentHandle.current()/refresh()` 与 `archivedAt`（新 `ref()` 缓存可为空，必须先 `await handle.refresh()` 再判读）；严格对齐 `01-prd.md:256` 顺序与稳定枚举名建模 5 类异常（① `missing_navigation`、② `navigation_error`、③ `empty_agent_id`、④ `confirmed_archived_or_missing`、⑤ `status_query_unknown`）；携带 `parentAgentId` 真实返回主会话、递增 `querySeq` + 单飞防乱序与分端焦点/读屏恢复 | `CONTRACT-MOB001-session-dock-03`、`DEC-MOB001-session-dock-03` | `01-prd.md` `v0.4` §4.1/§5/§7 `AC-MOB001-session-dock-06`、`02-impact-analysis.md` `v0.4` §2.3 A、`@getpaseo/client` `index.d.ts:326-393` | `UNK-MOB001-03`（旧宿主缺失 `openAgent` 时降级展示 ID 与返回主会话指引） |
| `REQ-MOB001-session-dock-03` / `AC-MOB001-session-dock-06` / `IMP-MOB001-session-dock-03` / `RISK-MOB001-session-dock-04,05` | `trigger-steer` 采用带毫秒时间戳结构化 `requestId`（`steer_<createdAtMs>_<8位以上随机十六进制>`，取消 UUIDv4），基于真实 `stateWriteQueue` / `updateState` 原子检查过期水位（`oldestRetainedCreatedAtMs`、`ledgerInitializedAtMs`、损坏剔除标记）与 64 槽位全在途拒写（`LEDGER_FULL_IN_FLIGHT`，严禁淘汰 `reserved_pre_send`），**确定性拒绝过期/失代次/满额键**（`REQUEST_ID_EXPIRED_OR_UNKNOWN`，`executed: false`）；**预占后零 `await` 复核发送边界**；`get-steer-request-status` 与 `get-hud-state` 经 Host 权威快照 + `dispatchedChildren` 交叉验证归属（不信自报 `parentAgentId`），无法证实返回 `UNAUTHORIZED_OR_UNKNOWN`；**严格保持 `state.json` `version: 1` 与仓外 `personal_core_guard.py` 兼容**；`archive()` 跨重进保守锁存 | `CONTRACT-MOB001-session-dock-04`、`CONTRACT-MOB001-session-dock-05`、`DEC-MOB001-session-dock-04`、`DEC-MOB001-session-dock-05` | `01-prd.md` `v0.4` §5/§7、`02-impact-analysis.md` `v0.4` §3/§4.2 `UNK-MOB001-05`、`server/state.ts:497-547`、`auto-steer.ts:857-955`、`dist/server/contracts.d.ts:9-11,43-44` | `UNK-MOB001-05`（外部宿主 `archive()` 幂等/终态未知，由保守锁存完全兜底） |
| `REQ-MOB001-session-dock-04` / `AC-MOB001-session-dock-05` / `IMP-MOB001-session-dock-04` / `RISK-MOB001-session-dock-06` | `sessionDockDeviceUiSettings`（`scope: "device"`）**严禁注册于 `index.server.ts`**；严格白名单 2 字段 `dismissedIssueKeysByKey`（**活跃高危全留且豁免 128 会话淘汰** + 非活跃上限 16）与 `blockedExpandedByKey`（收起即删 + 上限 64 LRU）；`${hostId}:${parentAgentId}` 复合键隔离；**严格区分三条 SDK 分支（`contracts.d.ts:342-361`）**：① Zod 归一化后 `status === "ready"`、② 宿主 `status === "invalid"`（仅 `error + revision`，无 `values`）、③ `status === "error"`（`ErrorGuard` 永久禁写）；`reload(): Promise<void>` 后置 `awaitingReload` 等响应式新 `SettingsState` 再以新 `revision` 合并重放；**模块级按设置域单例单写队列跨卸载重挂接管**；Web 端维持 `localStorage` + 同进程内存态 | `CONTRACT-MOB001-session-dock-06`、`DEC-MOB001-session-dock-06` | `01-prd.md` `v0.4` §4.2/§5、`02-impact-analysis.md` `v0.4` §2.3 A、`paseo-multi-repo/client/store/ui-store.ts`、`@getpaseo/plugin` `contracts.d.ts:342-362` | `UNK-MOB001-06`（原生 `AsyncStorage` 并发冲突与强杀以高保真模拟单测 + Batch 2 真机冷重启闭环） |

### 1.1 决策记录（每项 DEC 单独填写）

| DEC ID / 关联项 | 候选方案 | 收益、成本与适用前提 | 兼容/运维/测试影响 | 选择与有证据的理由 | 已接受代价 / 责任人 | 决策权限与记录 |
| --- | --- | --- | --- | --- | --- | --- |
| `DEC-MOB001-shared-01` / `REQ-MOB001-shared-01`, `IMP-MOB001-shared-01` | A：正交拆分 `isMobileOrCompact(layout)` 与 `hasWebDom(layout)`；B：沿用单一 `isWebEnvironment(platform)` | A 将“交互形态/载体”与“DOM 访问安全”彻底解耦，代码增量约 20 行；B 会把 `web + compact` 强行绑死到桌面 `.sd-card` 与 `hovered` | 零破坏桌面 `web + !compact`；测试可直接以 `(platform, compact, hasDom)` 矩阵覆盖 | **选 A**。核实 `@getpaseo/plugin@0.18.1` `contracts.d.ts:21-24` 与 `0.17.5` `contracts.d.ts:20-23` 均稳定提供 `layout: { compact: boolean; platform: "ios" \| "android" \| "web" }` | 需同时维护 `hasWebDom` 与 `isMobileOrCompact` 两类显式守卫 / `fe` | 常规技术选择（`01-prd.md` Q1 已批边界）；待 `led` 核验 |
| `DEC-MOB001-shared-02` / `REQ-MOB001-shared-02`, `IMP-MOB001-shared-02` | A：Batch 1（`paseo-multi-repo`）与 Batch 2（`session-dock`）各自独立拆票、独立验收、Batch 1 先交付；B：合并单批次交付 | A 让 Android 侧边栏止血不等待 `session-dock` 服务端/Sheet 改造，且任一批独立回滚不互相拖累 | 需分别运行两插件各自测试与独立 CR/QA 归档 | **选 A**。严格执行 `01-prd.md` §1.2 Q6 强制先后交付顺序 | 需两次独立提测与 CR 流程 / `led` | 用户已于 `2026-12-02` Q6 批准 |
| `DEC-MOB001-multi-repo-01` / `REQ-MOB001-multi-repo-01`, `IMP-MOB001-multi-repo-01` | A：抽象 `navigateAndDismiss` 统一包装 11/12 类入口，仅在 `isMobileOrCompact(layout) \|\| (layout.platform !== "web" && !layout.compact)` 抽屉态且同步导航未抛错后调用 `dismiss?.()` 1 次（`web + !compact` 0 次）；#1/#2 由 `index.client.tsx` `MultiRepoSidebarView` 作为单一 `dismiss` 所有者；#7 保留 `CreateSessionModal` 经 #6 提交；B：在各分支手写 `props.dismiss?.()` 且新增 #7 直建 | A 避免漏调、重复调用或异常分支误调 `dismiss`，且 #7 沿用既有弹窗无新增表单分叉；B 易遗漏重复调并违背 Gate 2 `led` 定案 | 极易通过单测断言 `dismiss` 调用次数（`1` vs `0`）与 `undefined` 降级 | **选 A**。基线 `MultiRepoSidebar.tsx:992,2167-2170` 实证 #7 已走弹窗，`index.client.tsx:73-74` 集中托管 `onOpenCreateScreen` / `onOpenAiCreateScreen`；SDK 导航（`contracts.d.ts:88-95`）返回 `void`，「调用成功」定义为同步调用无抛错（静默未跳转属外部宿主边界，Gate 4 E2E/真机核验） | 保留 #7 弹窗两步确认（已获 `led` 定案与用户范围确认）/ `fe` | `led` 已于 Gate 2 定案；待 `led` 核验 |
| `DEC-MOB001-multi-repo-02` / `REQ-MOB001-multi-repo-01`, `RISK-MOB001-multi-repo-01` | A：三类创建路径均在创建/升级落盘后解除表单重提能力并刷新列表，将 `openAgent`/`openWorkspace` 迁入独立 `try/catch`：**① #6/#7** 在 `agents.create` 成功后立刻关窗+刷新+独立跳转；**② #8 两个落点**（`L2257` `handleCreateRepoSession` 单仓 metadata 分支与 `L2307,2333` `handleCreateWorkspaceSession` 普通单仓分支）在 `agents.create` 成功后清 `creatingRepoKey`、设 `3000ms` 同 key 防重送锁+刷新+独立跳转；**③ #12 严格保留 `upgrade-to-multi-repo-model.ts:954-969,999-1020` 的 `handoff.status === "failed"` 部分成功恢复视图与双代次守卫**，分别隔离「完全成功」「部分成功直接进入新多仓」「仅重试移交成功」三条路径下的 `onEnterNewWorkspace` 跳转异常；B：保持创建与跳转同 `try` | A 彻底杜绝后置跳转失败引起的重复创建，同时 100% 保留 #12 部分成功手工重试移交能力且绝不把导航异常回落为“移交失败”；B 会导致重复创建或误吞 #12 部分成功恢复入口 | 弹窗路径（#6/#7/#12）后置跳转失败后保持已关窗+刷新+toast+0 次 `dismiss`；快捷路径（#8）解锁 `creatingRepoKey` 并设 3000ms 防重送锁+禁用态提示+0 次 `dismiss` | **选 A**。基线 `CreateSessionModal.tsx:146-153`、`MultiRepoSidebar.tsx:2257-2350,3338-3356`、`UpgradeToMultiRepoModal.tsx:345-351`、`upgrade-to-multi-repo-model.ts:943-1020` 实证可精确分离 | 后置跳转失败时用户需在已刷新的侧栏中点击新会话/新工作区进入 / `fe` | 常规技术实现（对齐 `01-prd.md` §5 & Gate 2 A.2）；待 `led` 核验 |
| `DEC-MOB001-multi-repo-03` / `REQ-MOB001-multi-repo-02`, `IMP-MOB001-multi-repo-02` | A：在 `CreateMultiRepoSidebarHeaderItem` 与 `AiCreateMultiRepoSidebarHeaderItem` 中判断 `isMobileOrCompact(layout)`（即 `layout.platform !== "web" \|\| layout.compact === true`）直接返回 `null`；B：保留 HeaderItem，改由 `host-nav-collapse.ts` 在 `compact` 下强制写 `COLLAPSED_ATTR` 隐藏宿主整个导航区 | A 通过阅读 `@getpaseo/plugin@0.18.1` `contracts.d.ts:70-82` 实证 **`PluginSidebarItemProps extends PluginHostProps` 原生携带 `layout: { compact, platform }`**。在 `HeaderItem` 直接返回 `null` ① 100% 解决 `web + compact` 初次进入默认 `hostHeaderNavCollapsed: false` 展开、偏好切换、`available === false` 锚点缺失与 resize 越界 4 类场景；② **完全不碰 `web + !compact` 用户既有 `hostHeaderNavCollapsed` 持久化偏好与 DOM 折叠控制器**；③ B 方案依赖宿主 DOM 选择器 `[data-testid="sidebar-nav-scroll"]` 且在锚点缺失或动态覆盖时易出现偏好冲突或误藏宿主自身非建区导航 | 仅改动 `index.client.tsx` 2 个 HeaderItem 组件签名与 `isMobileOrCompact` 守卫；`host-nav-collapse.ts` 与 `ui-store.ts` `hostHeaderNavCollapsed` 对 `web + !compact` 零改动；单测仅需传 `layout` 断言输出 `null` vs `SidebarRow` | **选 A**。精确契合 `contracts.d.ts:70-82` 实证能力与 `02-impact-analysis.md` A.3 四场景要求 | 假设宿主在 `web + compact` 下当两 `SidebarHeaderItem` 返回 `null` 时不会渲染明显异常空占位（如存在空位由 Gate 4 窄屏 Web E2E 实测确认）/ `fe` | 常规技术选型，零改变 `web + !compact` 行为；待 `led` 核验 |
| `DEC-MOB001-multi-repo-04` / `REQ-MOB001-multi-repo-03`, `IMP-MOB001-multi-repo-03` | A：方案 A 常显（`isMobileOrCompact` 下 4 组件 5 处调用点常显 `+`/`···`，会话/子会话 `···` 复用 `ActionMenu` Modal 含「归档会话」）；B：保留直归档图标加二次弹窗 | A 与 `2026-12-02` 用户确认的 `@2x` 样例图 `option-a-plus-more.png` 100% 一致，且复用已有 `ActionMenu` Modal 与单主会话「归档当前会话」/「安全归档工作区」双项语义 | 热区统一 `>= 36` CSS px/dp；Web/compact 关闭 `ActionMenu` 增加触发元素焦点回落 | **选 A**。直接落盘已批准方案 A 视觉定型 | 会话行在紧凑模式下恒占 36px 尾部宽（标题使用 `numberOfLines={1}` 截断，已实测 `390×844` 零溢出）/ `fe` | 用户已批准方案 A |
| `DEC-MOB001-session-dock-01` / `REQ-MOB001-session-dock-01`, `RISK-MOB001-shared-01,session-dock-01` | A：首帧用 `Platform.OS` 保守初始化 `activePlatform` + `activeCompact: boolean \| null = null`；拆分 `detachSubagentDockCarrier()`（递增 `carrierMountEpoch`、同步取消 rAF/定时器/`MutationObserver`、拆 `.sd-card`、保留 `blockedExpandedByParent`）与 `unmountSubagentDock(..., { purgeSessionState: true })`；B：仅在 `syncSubagentDock` 入口加 `!compact` 判断 | A 彻底根除 `activePlatform = "web"` 首帧误判与压栈异步回调在切入 `compact` 后插槽就绪时复活 `.sd-card` 的竞态（N01），同时 100% 保护多父会话 `blockedExpandedByParent`；B 无法阻止已入队的 rAF/Observer 回调重建卡片 | `DockControllerIcon` 需在所有平台运行 `listeners` 与 `SessionTimelineMonitor`（按 `isCurrentMainSession` 守卫），仅将 `syncSubagentDock` 限定于 `hasWebDom(layout) && !layout.compact` | **选 A**。直接响应 `02-impact-analysis.md` §2.3 `IMP-MOB001-session-dock-01` 与 §5.2 N01 定案 | `activeCompact === null` 期间（`DockControllerIcon` 首次渲染前）暂不挂 `.sd-card`，待首帧渲染拿到真实 `layout.compact` 后微秒级同步挂载/切胶囊 / `fe` | 常规技术实现（对齐 `01-prd.md` & `02-impact-analysis.md` N01）；待 `led` 核验 |
| `DEC-MOB001-session-dock-02` / `REQ-MOB001-session-dock-01,03` | A：已选定 **`S1-A` 一体化滚动 Sheet**（`NativeSessionDockSheet` 通过 `addComposerPill` `popover` 挂载），独立 `popover` 打开态，全周期 0 自动弹窗，实现插件侧 `role="dialog"` / 初始焦点 / `Escape` / `hasWebDom` 焦点回落；B：`S1-B` 分栏 Tab | A 为用户 `2026-12-02` 正式拍板方案，信息一屏可达且 `ScrollView` 支持 `>3` 子 Agent 平滑滚动；插件侧自行承担 `UNK-MOB001-01` 可控边界 | `web + compact` 外层 Popover 包装层仍需 Gate 4 `390×844` E2E 实测确认是否拦截 `Escape` | **选 A**。遵从用户 `S1-A` 选型与 `UNK-MOB001-01` 已定案插件边界 | 若宿主外层 Popover 强行拦截 `Escape` 或提前卸载触发节点，Gate 4 按宿主缺陷单列记录 / `fe` | 用户已选定 `S1-A`；`UNK-MOB001-01` 边界已定案 |
| `DEC-MOB001-session-dock-03` / `REQ-MOB001-session-dock-02` | A：注册 `SubagentOpenScreen`（`client.addScreen`）统一承接 Sheet 子行与两类时间线卡片；使用真实 `@getpaseo/client` **`PaseoAgentHandle.current()` / `refresh()` 与 `archivedAt`**（新 `agents.ref(id)` 缓存可为空，必须先 `await handle.refresh()` 后再读快照；含跨 Host `getPaseoClient(serverId)` 核对）；入参携带 `parentAgentId` / `parentServerId` 驱动 `navigation.openAgent` 真实返回主会话（缺失 `navigation` 时给明确回退指引）；采用**逐次递增请求序号 `querySeq` + 单飞（single-flight）在途去重守卫**（挂载、参数变化、每次点击「重试检查/跳转」均严格递增），防止同页同参重试乱序覆盖或重复触发 `openAgent`；按 `01-prd.md:256` 统一 5 态枚举名与序号并补齐分端焦点与原生读屏语义；B：在 `timeline-cards.tsx` 直接内联跳转 | A 解决 `PluginButtonContentProps` 与 `PluginTimelineItemProps` 在 SDK `0.17.5` 上均无 `navigation.openAgent` 的硬约束，且严格只采用 `@getpaseo/client/dist/index.d.ts:326-393` 真实存在的 `current()/refresh()/archivedAt` API；确保 `handle.current() === null` 的冷缓存句柄经 `refresh()` 后正常跳转，仅 `refresh()` 抛错/超时或 `refresh()` 后仍无有效快照时归入 `status_query_unknown`，杜绝误报已归档 | 可独立测 5 类固定枚举异常（`missing_navigation` / `navigation_error` / `empty_agent_id` / `confirmed_archived_or_missing` / `status_query_unknown`）、跨 Host 查询、`querySeq`+单飞反序丢弃、分端焦点/读屏（`accessibilityRole="header"` / `accessibilityLiveRegion="polite"`）与返回主会话 | **选 A**。实证 `buttons.d.ts:14-16` 无 `navigation`，`contracts.d.ts:62-65` `PluginScreenProps` 携带可选 `navigation.openAgent`，`@getpaseo/client` `index.d.ts:329-334,354-358` 证实新 `ref()` 缓存可空且提供 `archivedAt`/`current()`/`refresh()` | 非 `web + !compact` 跳转增加一次轻量 Screen 路由中转（自动校验后即调 `openAgent` 跳走，正常链路无多余点击）/ `fe` | 常规技术实现；待 `led` 核验 |
| `DEC-MOB001-session-dock-04` / `REQ-MOB001-session-dock-03`, `RISK-MOB001-session-dock-04` | A：`TriggerSteerInputSchema` 增可选结构化 `requestId`（格式 `steer_<createdAtMs>_<8位以上随机十六进制>`，取消 UUIDv4）；服务端基于 **`server/state.ts:497-547` 真实 `stateWriteQueue` / `updateState`** 原子校验格式、`createdAtMs > oldestRetainedCreatedAtMs`、`createdAtMs >= ledgerInitializedAtMs` 与账本完整性标记，过期/失代次/不可证明首次新请求直接拒绝返回 `REQUEST_ID_EXPIRED_OR_UNKNOWN`（`executed: false`）；`64` 条上限**仅淘汰最旧终态记录（严禁淘汰 `reserved_pre_send` 在途）**并单调推进 `oldestRetainedCreatedAtMs`，全 `64` 槽在途时拒写返回 `LEDGER_FULL_IN_FLIGHT`（`executed: false`）；预占 `reserved_pre_send`（绑定 `{ hostId, agentId, expectedTurnId, payloadHash }`，冲突返回 `REQUEST_ID_CONFLICT`），**退出写队列后执行最终资格复核并严格保留复核到 `handle.send()` 零 `await` 窗口**；仅发前校验失败写回 `rejected_pre_send`（**唯一可解锁重发状态，`executed: false`**）；进入 `handle.send()` 后成功写 `sent`（`executed: true`）、**抛错（`SEND_FAILED`）或 `sent` 写盘失败一律归 `unknown_after_send`（不返回 `executed: false` 而由 `outcome: "unknown_after_send"` 表达未知）**；`get-hud-state` 与只读 `get-steer-request-status` 因 SDK `PluginHandlerContext`（`dist/server/contracts.d.ts:9-11,43-44`）仅暴露 `paseo`、无调用者身份，严禁凭自报 `parentAgentId` 放行，必须经 **Host 权威快照（`paseo.agents.ref` / `paseo.parent-agent-id`）+ 本机 `dispatchedChildren`** 交叉验证归属，失败返回 `UNAUTHORIZED_OR_UNKNOWN`；客户端锁存放在**模块/Store 级**；B：沿用 UUIDv4 或仅凭自报 `parentAgentId` 放行 | **选 A**彻底堵死 4 类重复发 Steer 反例（含向写 RPC 重投已淘汰键 0 次二次调用 `handle.send()`）、64 条全在途误淘汰在途预占及跨主子会话越权回查漏洞，同时保持 `auto-steer.ts:857-925` 零 `await` 安全边界与 `state.json v1` 对 `personal_core_guard.py` 兼容；B 存在 P0 淘汰键重复发与 P1 越权回查风险 | 需同步扩展 `shared/rpc.ts`、`server/state.ts`、`server/auto-steer.ts`、`server/rpc.ts`、`client/timeline-monitor.ts` 与客户端模块级 Steer 锁模块；独立 Python 验收 `python3 -m unittest session-dock/tests/test_personal_core_guard.py` | **选 A**。严格基于基线 `server/state.ts:497-547`、`auto-steer.ts:857-955`、`rpc.ts:90-127` 与 `dist/server/contracts.d.ts:9-11,43-44` 真实实现设计 | `state.json` 最多保留 64 条 `manualSteerRequests`；一旦进入 `unknown_after_send`、回查 `UNAUTHORIZED_OR_UNKNOWN` 或查无命中，保守维持锁定；跨宿主进程重启或回滚丢账本重建后客户端模块锁清零属既定内存锁边界，换新键仍受服务端全部资格/回合/冷却核验保护 / `rd` & `fe` | 服务端可选 RPC/持久化扩展，兼容旧契约；待 `led` 核验 |
| `DEC-MOB001-session-dock-05` / `REQ-MOB001-session-dock-03`, `UNK-MOB001-05` | A：**插件模块级持久引用 `pendingArchiveTargetsByKey`（全端跨会话切换/关闭重开/手动列表重载均保留）+ `hasWebDom` 下同步写 `sessionStorage`（隔离键 `session-dock:archive-lock:v1:<hostId>`，不碰 `localStorage` Q5 键）**，严格禁止写入 Q5 `deviceUiSettings`；核对统一采用 `PaseoAgentHandle.current()/refresh()`（读取 `archivedAt`）或 `agents.list({ filter: { includeArchived: true } })`；B：把 `pendingArchiveTargets` 塞进 Q5 `deviceUiSettings`；C：仅挂在 React 组件局部 `useState` | B 违反 `01-prd.md` Q5 严格双字段白名单红线；C 无法跨切换重进保留锁；**A 在插件模块内存层按 `${hostId}:${subagentId}` 持久保留，仅正向 `archivedAt != null` 转为 `confirmed_archived`，普通分页列表缺席、`refresh()` 返回 `null`、单次活跃快照与异常均不解锁** | 明确区分「会话切换重进 / 列表重载核对」（全端 100% 跨重进持续锁存）与「原生 App 进程被 OS 强杀重启」（因 Q5 白名单禁用非偏好键且宿主 `archive()` 无幂等查询接口，进程重建后无本地旧锁）两类边界，无规范冲突 | **选 A**。兼顾 `AC-MOB001-session-dock-06` 保守锁存与 `AC-MOB001-session-dock-05` 严格双字段白名单 | 原生 App OS 强杀重启不跨进程落盘待核对归档锁（已受宿主 `UNK-MOB001-05` 边界约束且不违背 Q5 白名单）/ `fe` | 已在 Gate 2 锁定保守边界；待 `led` 核验 |
| `DEC-MOB001-session-dock-06` / `REQ-MOB001-session-dock-04`, `IMP-MOB001-session-dock-04` | A：新建 `session-dock/shared/device-ui-settings.ts` 声明 `sessionDockDeviceUiSettings`（`scope: "device"`，严禁进 `index.server.ts`），仅含 `dismissedIssueKeysByKey` 与 `blockedExpandedByKey`，键为 `${hostId}:${parentAgentId}`；严格区分 SDK `contracts.d.ts:342-361` 三条分支——① `status === "ready"`（经 Zod `z.preprocess` 归一化后的有效载荷，首水合不自动回写）、② `status === "invalid"`（宿主返回 `error + revision`，无 `values` 可入 Zod：以默认空态渲染、挂载不覆写磁盘，仅显式用户变更时以该 `settings.revision` 写全新干净文档自愈）、③ `status === "error"`（读盘 I/O 失败，无 `revision`：进入 `ErrorGuard` 永久禁写直至 `reload()` 转态）；`reload(): Promise<void>` 不返回新快照，调用后置 `awaitingReload = true` 并严禁消费旧闭包 `revision`，待 Hook/Store 响应式收到新 `SettingsState` 再合并补丁重试（最多 2 次）；**单写队列（`inFlightDeviceSave`、`pendingDevicePatch`、`pendingFlushAfterInFlight`）置于模块级按设置域单例作用域**，跨组件卸载与同设置域重挂无缝接管；`128` 会话淘汰显式**豁免含当前活跃高危告警键的会话**；B：直接扩 `sessionDockSettings`（`scope: "host"`）或把 `invalid` 视同 `ready` | A 严格对齐 SDK `contracts.d.ts:342-362` 真实类型与 `paseo-multi-repo/client/store/ui-store.ts` 并发交接模式，彻底消除 `invalid` 无 `values` 误用、`reload()` 消费旧 `revision` 与卸载重挂并发双写三类隐患；B 会导致多终端互相覆写或读取未定义字段崩溃 | Web 端（`Platform.OS === "web"`）直接短路不挂载 `useSettings`，继续使用既有 `localStorage` 与 `blockedExpandedByParent` 内存态 | **选 A**。直接对齐 SDK `contracts.d.ts:342-362` 与 `paseo-multi-repo` `ui-store.ts:1010-1290` 成熟并发交接模式 | 需在 `session-dock` 补齐客户端模块级存储同步器与 9+ 类故障单测（含 `invalid` 分支、`awaitingReload` 响应式新 `revision`、重挂接管队列、活跃高危豁免淘汰）/ `fe` | 常规技术实现（对齐 `01-prd.md` Q5）；待 `led` 核验 |

## 2. 架构视图（近似 C4 视图，分别选取）

### 2.1 系统上下文：系统与外部角色/系统

视角：MOB-001 双插件跨端兼容升级整体（外部宿主边界 `Paseo Host` 与仓外消费方 `personal_core_guard.py` 保持外部边界，不在此层展开内部模块）。

```mermaid
flowchart LR
    U_MOB["使用者：移动端或紧凑端用户（Android / iOS / Web 窄屏）"] -->|"导航工作区与会话、查看 HUD 监工与纠偏"| HOST["外部宿主：Paseo Host（Android / iOS / Web / Electron）"]
    U_DESK["使用者：桌面宽屏用户（Web 宽屏 / Electron）"] -->|"维持既有侧边栏与桌面浮动 Dock"| HOST
    HOST -->|"加载插件视图、注入 layout/navigation/dismiss/useSettings"| SYS["需求系统：paseo-plugins（paseo-multi-repo + session-dock）"]
    SYS -->|"RPC 读写、Agent 生命周期与发送指令"| HOST
    SYS -->|"state.json version: 1 本地持久化"| GUARD["外部消费方：personal_core_guard.py（只读消费）"]
```

### 2.2 容器视图：应用与数据存储边界

视角：展开 `Paseo Host` 与两插件的客户端、服务端与本地存储容器边界（无 BFF、无外部数据库、无 MQ）。

```mermaid
flowchart LR
    USER["终端用户（Android / iOS / Web / Electron）"] --> HOST_UI["宿主 UI 壳层：Paseo Client（React Native / RN-Web）"]
    subgraph MR_C["Batch 1：paseo-multi-repo（0.18.1）"]
        MR_CLI["Client UI 容器（侧边栏 / 头部入口 / 向导 / Diff）"]
        MR_DEV[("设备设置存储：ui_state（scope: device）或 Web localStorage")]
        MR_CLI -->|"原生异步 / Web 同步"| MR_DEV
    end
    subgraph SD_C["Batch 2：session-dock（0.17.5）"]
        SD_CLI["Client UI 容器（底部胶囊 / S1-A Sheet / SubagentOpenScreen / 桌面 .sd-card）"]
        SD_SRV["Server 插件容器（摘要 / AutoSteer / 手动 Steer 幂等账本）"]
        SD_DEV[("设备设置存储：session-dock-device-ui（scope: device，仅客户端）")]
        SD_WEB_ST[("Web 本地存储：localStorage（偏好）+ sessionStorage（归档锁）+ 内存 Map")]
        SD_STATE[("服务端本地状态：state.json version: 1")]
        SD_CLI -->|"Zod RPC（session-dock.*）"| SD_SRV
        SD_CLI -->|"仅原生 Android/iOS"| SD_DEV
        SD_CLI -->|"仅 Web（compact 与 !compact 共用）"| SD_WEB_ST
        SD_SRV -->|"原子写盘（tmp + rename）"| SD_STATE
    end
    HOST_UI -->|"PluginHostProps（layout, navigation, dismiss）"| MR_CLI
    HOST_UI -->|"PluginButton / PluginScreen / DOM"| SD_CLI
    SD_SRV -->|"SDK agents.send / timeline.refetch"| HOST_DAEMON["外部宿主 Daemon（Paseo Daemon）"]
    SD_STATE -->|"只读兼容 v1"| GUARD_C["仓外护栏：personal_core_guard.py"]
```

### 2.3 组件视图：只展开指定容器

按模板约定，每次仅展开一个容器，此处分别以两个独立组件图展开 `paseo-multi-repo` 客户端容器与 `session-dock` 客户端容器（服务端 RPC 与持久化边界作为外部依赖在图外标注，与 §2.2 容器粒度保持严格一致）。

#### 2.3.1 组件视图 A：`paseo-multi-repo` 客户端容器（Batch 1）

必要性：`paseo-multi-repo` 改造集中于侧边栏 11/12 类导航守卫、三类创建失败分离、头部去重与方案 A 常显菜单四条交织路径。

```mermaid
flowchart LR
    HOST_P["外部宿主注入：PluginHostProps + dismiss + navigation"] --> IDX["入口层：index.client.tsx（HeaderItem 去重 / SidebarView 单一 #1/#2 dismiss 所有者）"]
    subgraph MR_APP["容器：paseo-multi-repo Client"]
        IDX -->|"layout 传递"| HDR["头部入口：Create & Ai HeaderItem（isMobileOrCompact 返回 null）"]
        IDX -->|"透传 dismiss 与异常守卫"| SB["侧边栏：MultiRepoSidebar.tsx"]
        SB -->|"11/12 类入口包装"| NAV["导航守卫：navigateAndDismiss"]
        SB -->|"方案 A 行尾常显"| ROWS["行组件：MultiRepo / Single / Direct / SubAgent 行"]
        ROWS -->|"点击 更多"| MENU["操作菜单：ActionMenu Modal（含 Web 焦点回落）"]
        SB -->|"弹窗路径 #6/#7"| MOD_C["弹窗：CreateSessionModal.tsx（创建成功即关窗禁重提）"]
        SB -->|"快捷路径 #8 双落点"| QCK["快捷创建：handleCreateRepo/WorkspaceSession（3000ms 防重送锁）"]
        SB -->|"升级路径 #12"| UPG["向导：UpgradeToMultiRepoModal & model（保留部分成功视图与双代次守卫）"]
    end
    NAV -->|"仅抽屉态且同步导航未抛错"| HOST_P
```

#### 2.3.2 组件视图 B：`session-dock` 客户端容器（Batch 2）

必要性：仅展开 `session-dock` 客户端容器内部组件与模块边界，覆盖首帧/宽窄载体双路径分流、`S1-A` 浮层、三入口跳转桥接、模块级 Steer 锁、归档保守锁存与 `scope: "device"` 客户端状态机；服务端 RPC 与外部宿主能力均作为容器外依赖呈现。

```mermaid
flowchart LR
    HOST_S["外部宿主：Paseo Client & Daemon（layout / navigation / PaseoAgentHandle / useSettings）"] -->|"layout / agents / timeline"| SD_IDX["入口层：session-dock/index.client.tsx"]
    subgraph SD_APP["容器：session-dock Client"]
        SD_IDX -->|"isMobileOrCompact 判定"| GATE["分流守卫：Platform.OS + hasWebDom + compact"]
        GATE -->|"web + !compact"| WEB_DOCK["桌面载体：client/web.ts（.sd-card + detachSubagentDockCarrier）"]
        GATE -->|"isMobileOrCompact"| PILL["底部胶囊：addComposerPill popover"]
        PILL -->|"用户点击打开"| SHEET["原生/紧凑弹层：NativeSessionDockSheet（S1-A）"]
        SHEET -->|"触发纠偏 / 刷新状态"| MON["客户端监控：timeline-monitor.ts（steerRequestGen 守卫）"]
        MON -->|"模块级持久状态"| STEER_LOCK["Steer 锁存储：steer-lock-store.ts（跨重挂/切会话锁定）"]
        SHEET -->|"归档子会话"| ARCH["归档锁存：pendingArchiveTargetsByKey（含 sessionStorage）"]
        SHEET -->|"子行点击"| SCR["跳转桥接：SubagentOpenScreen（5 态 + querySeq 单飞守卫）"]
        CARDS["时间线卡片：SubagentTaskCard & ResultCard"] -->|"isMobileOrCompact"| SCR
        GATE -->|"仅 Android/iOS"| SYNC["设备同步：device-ui-store-sync.ts（3 分支 + 模块级单写队列）"]
    end
    MON -->|"外部依赖：session-dock Server RPC（trigger-steer / get-hud-state / get-steer-request-status）"| SRV_EXT["外部服务容器：session-dock Server（state.json v1）"]
    SYNC -->|"scope: device（save Promise boolean）"| HOST_S
    SCR -->|"handle.current/refresh + openAgent"| HOST_S
    ARCH -->|"handle.refresh + archivedAt"| HOST_S
```

### 2.4 服务职责与最小修改边界

| 服务 / 角色 / actual worktree | 直接修改或只回归 | 入口与职责 / 权威数据归属 | 文件/符号/配置与必要变化 | 不承担的相邻职责 / 复用机制 | IMP / DEC / 单独验收入口 |
| --- | --- | --- | --- | --- | --- |
| `paseo-multi-repo`（Batch 1 FE）/ `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd` | **直接修改**（Client UI）+ **只回归**（Server / `ui-store` / `diff-model` / `host-nav-collapse`） | 侧边栏视图与头部入口；UI 偏好归既有 `ui-store.ts`（Web `localStorage` + 原生 `deviceUiSettings`） | `shared/layout.ts`（导出 `isMobileOrCompact`/`hasWebDom`）；`index.client.tsx`（HeaderItem `isMobileOrCompact` 返回 `null`；`MultiRepoSidebarView` 作为 #1/#2 单一 `dismiss` 所有者，包装 `openScreen` 成功且非 `web + !compact` 时调 `props.dismiss?.()`）；`MultiRepoSidebar.tsx`（解构 `dismiss`、`navigateAndDismiss`、#6/#7 与 #8 双快捷落点 `L2257`/`L2307` 与 #12 三类创建失败分离防重送、4 组件 5 处方案 A 行尾常显、`DirectWorkspaceAgentRow` & `SubAgentBranch` 进 `ActionMenu` 含「归档会话」、单主会话区分「归档当前会话」与「安全归档工作区」、Web/compact 焦点回落）；`CreateSessionModal.tsx`（配合创建与导航分离）；`UpgradeToMultiRepoModal.tsx` & `upgrade-to-multi-repo-model.ts`（保留 `handoff.status === "failed"` 部分成功视图与双代次守卫，仅隔离 `onEnterNewWorkspace` 跳转异常） | 不修改 Paseo Android 宿主顶部「搜索+X」按钮；不修改 `host-nav-collapse.ts`（`web + !compact` 原样复用）；不修改 `paseo-multi-repo/server/*`、`diff-model.ts`、`ui-store.ts`；复用已有 `Modal`、`ActionMenu`、`use-device-ui-store-sync.ts` | `IMP-MOB001-multi-repo-01..04`、`DEC-MOB001-multi-repo-01..04`；验收：`cd paseo-multi-repo && npm run typecheck && npm test` + 桌面 Web Playwright + Electron 独立核验 + Android 真机 |
| `session-dock`（Batch 2 FE + Server）/ `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd` | **直接修改**（Client + `shared/rpc.ts` + `shared/device-ui-settings.ts` + `server/{rpc,auto-steer,state}.ts`）+ **只回归**（`summarizer.ts` / `hooks.ts` / `settings.ts`） | 跨端胶囊与 `S1-A` Sheet、桥接屏、Steer 幂等、归档锁存、设备偏好持久化；服务端负责 `trigger-steer` 幂等账本与 `state.json v1` | 新增 `shared/layout.ts`、`shared/device-ui-settings.ts`、`client/NativeSessionDockSheet.tsx`、`client/SubagentOpenScreen.tsx`、`client/steer-lock-store.ts`、`client/device-ui-store-sync.ts`；修改 `index.client.tsx`（消除 `activePlatform="web"` 竞态、保留 `isMobileOrCompact` `popover` 胶囊、注册 `SubagentOpenScreen`、归档改用 `handle.current()/refresh()` 跨重进保守锁存、`DockControllerIcon` 全平台活跃）、`client/web.ts`（拆分 `detachSubagentDockCarrier` + `carrierMountEpoch` + `unmountSubagentDock`）、`client/timeline-cards.tsx`（三入口走 `SubagentOpenScreen` 传 `parentAgentId`）、`client/timeline-monitor.ts`（对接模块级 `steer-lock-store.ts` 与回查）、`shared/rpc.ts` & `server/{rpc,auto-steer,state}.ts`（结构化 `requestId` 过期/失代次/满额原子拒写、基于 `stateWriteQueue` / `updateState` 预占与零 `await` 复核发送、`autoSteerSnapshot`、元数据 `ledgerVersion`/`ledgerInitializedAtMs`/`oldestRetainedCreatedAtMs`/`supportsRequestLedger` 与基于 Host 快照 + `dispatchedChildren` 权威归属验证的 `get-steer-request-status`） | 严禁在 `index.server.ts` 注册 `deviceUiSettings`；不改变 `web + !compact` `.sd-card` 渲染与 `localStorage` + 内存 `blockedExpandedByParent` 语义；不改变 `state.json` `version: 1` 对 `personal_core_guard.py` 兼容；不修改 `context-handoff` 共享标签 | `IMP-MOB001-session-dock-01..04`、`DEC-MOB001-session-dock-01..06`；验收：`cd session-dock && npm run typecheck && npm test` + 独立 Python `python3 -m unittest session-dock/tests/test_personal_core_guard.py` + 桌面 Web Playwright + Electron 独立核验 + Android 真机 |
| `context-handoff` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd` | **只回归 / 不修改** | 写 `paseo.session-role` 标签供 `session-dock/server/hooks.ts` 消费；`timeline-notice.tsx` 供参考 | 零代码修改 | 不得破坏 `paseo.session-role` 标签消费契约 | `IMP-MOB001-shared-01`（`hooks.ts` 单测回归） |

## 3. 运行时、失败与补偿

### 3.1 正常路径

#### 3.1.1 Batch 1（`paseo-multi-repo`）：导航收起与建区正常闭环

```mermaid
sequenceDiagram
    autonumber
    actor U as 移动端或紧凑端用户
    participant SB as MultiRepoSidebar
    participant IDX as MultiRepoSidebarView
    participant H as Paseo 宿主
    participant D as Agents 或 Workspaces API
    U->>SB: 展开侧边栏（HeaderItem 在 isMobileOrCompact 返回 null）
    alt 路径 A：向导入口 #1/#2 或直接导航 #3-#5, #9-#11
        U->>SB: 点击工作区、会话或新建工作区按钮
        SB->>IDX: #1/#2 回调 onOpenCreateScreen；直导调 navigation.openAgent/openWorkspace/openProject
        IDX->>H: MultiRepoSidebarView 作为 #1/#2 单一所有者调用 client.openScreen
        H-->>IDX: 同步返回 void（未抛异常）
        IDX->>H: 非 web+!compact 时调用 props.dismiss?.() 恰好 1 次
    else 路径 B：弹窗创建会话（#6/#7）
        U->>SB: 点击多仓或子仓加号打开 CreateSessionModal
        U->>SB: 选定智能体并确认提交
        SB->>D: agents.create 落盘新会话
        D-->>SB: 返回 created.id
        SB->>SB: 保存偏好、关闭弹窗并刷新列表
        SB->>H: navigation.openAgent 同步无抛错打开新会话
        SB->>H: 非 web+!compact 时调用 props.dismiss?.() 恰好 1 次
    end
```

#### 3.1.2 Batch 2（`session-dock`）：首帧门控、主动打开 `S1-A` Sheet 与三入口跳子会话

```mermaid
sequenceDiagram
    autonumber
    actor U as 移动端或紧凑端用户
    participant IDX as session-dock 客户端
    participant MON as SessionTimelineMonitor
    participant SH as NativeSessionDockSheet
    participant SCR as SubagentOpenScreen
    participant H as Paseo 宿主
    IDX->>IDX: 启动初始化 activePlatform 按 Platform.OS 且 activeCompact=null
    IDX->>H: startAgentSync 订阅主与子 Agent（isMainDockAgent 过滤）
    IDX->>IDX: isMobileOrCompact 成立时注册 addComposerPill popover
    Note over IDX,SH: 启动、切会话与 5s 新高危告警均只更新胶囊计数，0 自动弹窗
    U->>IDX: 主动点击底部状态胶囊
    IDX->>SH: 宿主展开 popover 挂载 NativeSessionDockSheet
    SH->>MON: 读取主与子实时状态、remoteState、模块级 Steer 锁与归档锁
    U->>SH: 点击子 Agent 行或时间线 SubagentTaskCard/ResultCard（携带 parentAgentId）
    SH->>H: client.openScreen 打开 SubagentOpenScreen
    SCR->>H: 递增 querySeq（单飞守卫），先 await handle.refresh() 再读取快照 archivedAt 并校验未归档
    SCR->>H: 调用 navigation.openAgent 进入目标子 Agent 会话（提供返回主会话）
```

### 3.2 超时、失败与补偿路径

#### 3.2.1 Batch 1（`paseo-multi-repo`）：三类创建（含 #8 双落点与 #12 三子路径）后置失败防重送

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant SB as MultiRepoSidebar
    participant MOD as Create或Upgrade弹窗
    participant RPC as Agents或Upgrade RPC
    participant H as Paseo 宿主
    alt 分支 1：#6/#7 创建成功但后置 openAgent 失败
        U->>MOD: 提交 CreateSessionModal
        MOD->>RPC: agents.create
        RPC-->>MOD: 成功返回 created.id
        MOD->>MOD: 立刻落盘偏好、关闭弹窗并刷新侧栏列表
        SB->>H: 尝试 navigation.openAgent
        H--xSB: 抛出导航异常
        SB-->>U: 提示 已创建但跳转失败 请点击列表新会话，0 次 dismiss，严禁保留表单重提
    else 分支 2：#8 双快捷落点（L2257 metadata 分支 / L2307 普通单仓）成功但 openAgent 失败
        U->>SB: 点击单仓或子仓快捷加号
        SB->>RPC: agents.create
        RPC-->>SB: 成功返回 created.id
        SB->>SB: 释放 creatingRepoKey、设 3000ms 同 key 防重送锁并立即刷新列表
        SB->>H: 尝试 navigation.openAgent
        H--xSB: 抛出导航异常
        SB-->>U: 提示 已创建但打开失败，0 次 dismiss；再次误触加号被 3000ms 防重送锁拦截
    else 分支 3a：#12 升级完全成功或重试移交成功（handoff.status != failed）后跳转失败
        U->>MOD: 提交 upgradeToMultiRepo 或 retryUpgradeHandoff（双代次守卫有效）
        MOD->>RPC: upgradeToMultiRepo / retryUpgradeHandoff
        RPC-->>MOD: 返回 workspaceId 与可选 newAgentId（且 handoff.status != failed）
        MOD->>MOD: 清理缓存、刷新列表并关闭弹窗（handleEnterWorkspace）
        SB->>H: 独立 try/catch 调 openAgent 或 openWorkspace
        H--xSB: 抛出导航异常
        SB-->>U: 提示 新多仓已就绪但自动进入失败，0 次 dismiss，禁重提升级或回落为移交失败
    else 分支 3b：#12 升级创建成功但 handoff.status === failed（部分成功视图）
        RPC-->>MOD: 返回 workspaceId 且 handoff.status === failed
        MOD->>MOD: 刷新全局缓存，保留部分成功恢复视图与双代次守卫（禁重提升级）
        U->>MOD: 点击 直接进入新多仓 或 重试移交
        Note over MOD,H: 走 handleEnterWorkspace 独立 try/catch；若 openWorkspace/openAgent 抛错则关窗+刷新+提示+0 次 dismiss
    end
```

#### 3.2.2 Batch 2（`session-dock`）：Steer 严格保守锁存、归档锁与 `SubagentOpenScreen` 5 态恢复

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant UI as NativeSessionDockSheet
    participant LOCK as 模块级 steer-lock-store
    participant SRV as session-dock Server
    participant H as Paseo 宿主
    alt 场景 A：trigger-steer 超时、断连、SEND_FAILED 或 SEND_IN_PROGRESS
        U->>UI: 点击发送手动 Steer（生成带服务端代次的结构化 steer_ledgerEpoch_createdAtMs_hex 与 payloadHash）
        UI->>LOCK: 置 submitting 并按 targetKey 写入当前 requestId
        UI->>SRV: 调用 session-dock.trigger-steer（携带 requestId）
        alt 服务端发前资格复核被拒（不调用 handle.send）
            SRV-->>UI: ok=false（PERMISSION_PENDING/STALE_TURN/NO_ACTIVE_ISSUE 等，outcome=rejected_pre_send，executed=false）
            UI->>LOCK: 置 rejected_hold（按拒绝码提示；条件改善后允许以新 requestId 发起）
        else 服务端原子拒写过期/失代次/满额/绑定冲突（不调用 handle.send）
            SRV-->>UI: ok=false（REQUEST_ID_EXPIRED_OR_UNKNOWN / LEDGER_FULL_IN_FLIGHT / REQUEST_ID_CONFLICT，executed=false）
            UI->>LOCK: 置 locked_unknown（严禁自动解锁或换键重发，仅允许刷新核对）
        else 超时、断连、5xx、SEND_IN_PROGRESS 或 SEND_FAILED（unknown_after_send）
            SRV--xUI: 异常或返回 outcome=unknown_after_send / SEND_IN_PROGRESS（不返回 executed=false）
            UI->>LOCK: 置 locked_unknown 跨 Sheet 重挂与切会话持久化锁存
            UI-->>U: 提示 操作结果待确认，请先刷新核对状态，仅保留 刷新核对
            U->>UI: 点击刷新核对（调 get-hud-state 或只读 get-steer-request-status）
            alt supportsRequestLedger=true 且权威归属验证通过并命中 sent
                SRV-->>UI: 返回 status=sent + executed=true + 完整 autoSteer DTO
                UI->>LOCK: 置 confirmed_terminal 并更新 autoSteer，禁本回合重复发送
            else supportsRequestLedger=true 且权威归属验证通过并明确命中 rejected_pre_send
                SRV-->>UI: 返回 status=rejected_pre_send（唯一权威未执行状态，executed=false）
                UI->>LOCK: 解锁允许按最新条件以新 requestId 重新发起
            else 命中 unknown_after_send / reserved_pre_send / 查无记录 / UNAUTHORIZED_OR_UNKNOWN / supportsRequestLedger!=true / 失联
                UI->>LOCK: 严禁自动解锁或同键/换键重投！持续保留 locked_unknown 锁存
            end
        end
    else 场景 B：archiveSubagent 超时或断连致结果未知
        U->>UI: 点击子 Agent 归档
        UI->>H: 调用 agents.ref(id).archive()（无宿主请求凭据）
        H--xUI: 超时或断连
        UI->>LOCK: 写入 pendingArchiveTargetsByKey（模块级 Map + Web sessionStorage）
        U->>UI: 刷新或离开重进会话触发核对（handle.current/refresh 或 includeArchived 列表）
        alt 正向观测到 archivedAt != null
            UI->>LOCK: 转为 confirmed_archived，永久禁用归档并移除活跃子项
        else 普通列表缺席、refresh 返回 null、单次活跃快照或查询异常
            UI->>LOCK: 继续保留 pendingArchiveTargetsByKey 锁存，禁止重发归档
        end
    end
```

### 3.3 本地事务与跨服务恢复边界

| DEC / RISK | 本地事务覆盖的存储/操作 | 事务外远端/消息副作用 | 结果未知时的确认机制 | 幂等/重试/补偿与顺序 | 恢复持久性、失败告警与人工兜底 | TC |
| --- | --- | --- | --- | --- | --- | --- |
| `DEC-MOB001-session-dock-04` / `RISK-MOB001-session-dock-04` | `server/state.ts:497-547` 真实 **`stateWriteQueue` / `updateState`**（内调 `ensureMigratedUnlocked` + `readStateFileUnlocked` + `atomicWriteAndVerifyState` 写入临时文件 `chmod 0600` 后 `rename` 覆盖 `state.json` `version: 1`；禁止自调 `readState()`）。① 队列内原子校验：`requestId` 匹配 `steer_<createdAtMs>_<8位以上随机十六进制>`（取消 UUIDv4），未命中已有记录时若格式/时间戳非法、`createdAtMs <= oldestRetainedCreatedAtMs`、`createdAtMs < ledgerInitializedAtMs` 或存在未愈损坏剔除标记且无法证明为首次新请求，直接拒绝返回 `REQUEST_ID_EXPIRED_OR_UNKNOWN`（`executed: false`）；若 64 槽位全为 `reserved_pre_send` 无法淘汰任何终态记录，直接拒绝返回 `LEDGER_FULL_IN_FLIGHT`（`executed: false`）；否则仅淘汰最旧终态记录（单调递增 `oldestRetainedCreatedAtMs = max(oldestRetainedCreatedAtMs, evicted.createdAtMs)`，严禁淘汰在途）后原子预占 `reserved_pre_send`（绑定 `{ hostId, agentId, expectedTurnId, payloadHash }`）；② 退出写队列后拉取最新快照执行最终资格复核，**复核返回到 `handle.send()` 之间严格零 `await`**；③ 发前复核失败写回 `rejected_pre_send`（`executed: false`），`send()` 成功写 `sent`（`executed: true`），`send()` 抛错写 `unknown_after_send`（响应不返回 `executed: false`，由 `outcome: "unknown_after_send"` 表达未知） | `postRead.handle.send(..., { activeTurnBehavior: "steer" })` 向宿主 Agent 发送真实 Steer 指令（不可撤销） | 客户端仅通过 `get-hud-state`（主会话含经 Host 权威快照与 `dispatchedChildren` 交叉确认归属的直属子 Agent `recentSteerRequests`）或只读 `get-steer-request-status` 查询账本；**查询必须同时满足 `supportsRequestLedger === true`、服务端权威归属验证通过（不信自报 `parentAgentId`）且命中该 `requestId` 才认账** | 同 `requestId` + 一致 4 元组绑定重放既有记录（`reserved_pre_send` 回 `SEND_IN_PROGRESS`；`sent` `executed: true`；`rejected_pre_send` `executed: false`；`unknown_after_send` 传 `outcome: "unknown_after_send"`）；绑定不一致回 `REQUEST_ID_CONFLICT`（`executed: false`）；**唯一可解锁状态为 `rejected_pre_send`（`executed: false`）**；`unknown_after_send`、`reserved_pre_send`、过期/满额拒写、授权失败 `UNAUTHORIZED_OR_UNKNOWN`、查询未命中与 `supportsRequestLedger !== true` 一律保持保守锁存，**严禁自动同键重投或换新键重发**；客户端锁存放在模块/Store 级作用域跨 Sheet 重挂留存 | `state.json` 保留最近 `64` 条 `manualSteerRequests`（附 `ledgerVersion: 1`、`ledgerInitializedAtMs`、`oldestRetainedCreatedAtMs`、`lastCorruptPrunedAtMs`）并维持 `version: 1` 兼容 `personal_core_guard.py`；若 `send()` 成功但写 `sent` 失败，记录脱敏 `logger.error`，磁盘保留 `reserved_pre_send`（重启后按 `unknown` 保守锁存绝不重发）；普通 `readState()` 失败返回的空视图绝不作为“账本空/未执行”依据 | `TC-MOB001-SD-08`（待 04 分配） |
| `DEC-MOB001-session-dock-05` / `RISK-MOB001-session-dock-05` | 客户端 `pendingArchiveTargetsByKey`（插件模块级 `Map`，`hasWebDom` 下同步双写 `sessionStorage` `session-dock:archive-lock:v1:<hostId>`） | 宿主 `client.paseo.agents.ref(id).archive()`（无幂等键、外部宿主边界 `UNK-MOB001-05`） | 使用真实 SDK `PaseoAgentHandle.current()` / `await handle.refresh()` 检查 `archivedAt != null`，或 `agents.list({ filter: { includeArchived: true } })` / 订阅事件确认 `archivedAt != null` | **不可自动重试**：普通 `includeArchived: false` 分页列表缺席、`handle.refresh()` 返回 `null`、单次活跃快照或请求异常绝不解锁；手动重载/重进会话仅触发再核对，仍缺正向 `archivedAt != null` 证据时继续跨重进锁存 | 原生端因 Q5 白名单禁入 `deviceUiSettings`，同进程跨会话切换/重载 100% 锁存；若进程冷重启由用户从新列表手动观察决定 | `TC-MOB001-SD-09`（待 04 分配） |
| `DEC-MOB001-session-dock-06` / `RISK-MOB001-session-dock-06` | `sessionDockDeviceUiSettings`（`scope: "device"`）**模块级按设置域单例写盘队列**（`inFlightDeviceSave` + `pendingDevicePatch` + `pendingFlushAfterInFlight` + `awaitingReload` + `lastSyncedDeviceRevision`） | 宿主 `AsyncStorage` 异步写盘：`settings.save(nextDoc, revision): Promise<boolean>`（永不抛错，以返回值 `false` + `saveError` 判失败） | 严格区分 SDK `contracts.d.ts:342-361` 三分支：① `status === "ready"`（经 Zod `z.preprocess` 归一化，保留有效子字段、损坏字段归空，首水合不自动回写）；② `status === "invalid"`（宿主返回 `error + revision`，无 `values`：以默认空态渲染、挂载不覆写，仅显式用户变更时以该 `revision` 写全新干净文档自愈）；③ `status === "error"`（读盘 I/O 失败，无 `revision`：`ErrorGuard` 永久禁写） | `250ms` 防抖合批；**模块级队列跨卸载与同设置域重挂无缝接管**（卸载 `flush()` 若遇 `inFlightDeviceSave === true` 绝不并发第二个 `save()`，重挂后亦复用同一队列）；`save()` 返回 `false` 后合回 `inFlightDevicePatch`、调 `await settings.reload()`（`Promise<void>` 不返回新快照）并置 **`awaitingReload = true`**（严禁继续消费旧闭包 `revision`），待 Hook/Store 响应式收到新 `SettingsState`（携带更新 `revision`）后按补丁覆盖顺序合并重放，上限 `2` 次 | 128 会话淘汰**豁免含当前周期活跃高危告警键的会话**；未落盘强杀或写失败时内存兜底并轻量提示，冷重启恢复至上一次成功落盘版本，且 Sheet 默认收起 | `TC-MOB001-SD-10`（待 04 分配） |
| `DEC-MOB001-multi-repo-02` / `RISK-MOB001-multi-repo-01` | UI 列表缓存刷新 + `setLastSessionSelection` + 弹窗关闭态 / `#8` `3000ms` 同 key 防重送锁 | `agents.create` / `upgradeToMultiRepo` / `retryUpgradeHandoff` 远端创建与移交副作用（不可因后续导航失败撤销） | 刷新工作区/会话列表即可在侧栏直接观测到已新建的会话/工作区 | 创建/升级落盘后即解除重提入口：#6/#7 直接关窗，#8 双快捷落点设 `3000ms` 同 key 防重送锁，#12 保留 `handoff.status === "failed"` 部分成功视图与双代次守卫且仅隔离 `onEnterNewWorkspace` 跳转异常 | Toast 明确提示「已创建/升级但打开失败，请在侧栏点击进入」，`dismiss` 0 次保持抽屉可见 | `TC-MOB001-MR-03`（待 04 分配） |

## 4. 接口、DTO 与事件契约

### 4.1 契约清单

| CONTRACT ID / REQ/IMP | 提供方 / 全部已知消费方 | 协议 / 方法 / 路径或 IDL | 当前→候选版本与兼容语义 | 权威 Schema/类型定义与位置 | 安全与上下文 / 数据归属 | DEC / TC |
| --- | --- | --- | --- | --- | --- | --- |
| `CONTRACT-MOB001-shared-01` / `REQ-MOB001-shared-01` / `IMP-MOB001-shared-01,04` | 两插件共享纯函数 / `paseo-multi-repo` 全部 Client 组件（含 `diff-model.ts` 只回归）& `session-dock` 全部 Client 组件 | TS 纯函数：`isMobileOrCompact(layout)`、`hasWebDom(layout)` | 新增纯函数，向后兼容 `PluginHostProps["layout"]`（`0.17.5` & `0.18.1`） | `paseo-multi-repo/shared/layout.ts` & `session-dock/shared/layout.ts` | 纯无状态判定；`!hasWebDom` 严禁触达 `document`/`window`/`localStorage` | `DEC-MOB001-shared-01` |
| `CONTRACT-MOB001-multi-repo-01` / `REQ-MOB001-multi-repo-01` / `IMP-MOB001-multi-repo-01` | Paseo 宿主（提供 `dismiss?`） / `MultiRepoSidebarView`（#1/#2 单一所有者）, `MultiRepoSidebar` | React Props + 纯函数包装：`navigateAndDismiss(action, dismiss?, layout?)` | `dismiss?: () => void`（兼容 `<0.18.1` 缺失为 `undefined`）；`web + !compact` 不触发；SDK `void` 导航以同步无抛错判成功 | `paseo-multi-repo/index.client.tsx`、`MultiRepoSidebar.tsx` | 仅宿主显式注入 `dismiss`，无敏感数据 | `DEC-MOB001-multi-repo-01` |
| `CONTRACT-MOB001-multi-repo-02` / `REQ-MOB001-multi-repo-01` / `IMP-MOB001-multi-repo-01` | `MultiRepoSidebar` / `CreateSessionModal` (#6/#7), `handleCreateRepoSession` (`L2257`) & `handleCreateWorkspaceSession` (`L2307`) (#8), `UpgradeToMultiRepoModal` & `upgrade-to-multi-repo-model.ts` (#12 三条路径) | React 回调 + 状态机编排契约 | 隔离创建/移交落盘与后置 `openAgent`/`openWorkspace`；保留 #12 `handoff.status === "failed"` 部分成功与双代次守卫 | `CreateSessionModal.tsx`、`MultiRepoSidebar.tsx`、`UpgradeToMultiRepoModal.tsx`、`upgrade-to-multi-repo-model.ts:943-1032` | 单用户当前 Host 上下文 | `DEC-MOB001-multi-repo-02` |
| `CONTRACT-MOB001-multi-repo-03` / `REQ-MOB001-multi-repo-02` / `IMP-MOB001-multi-repo-02` | `paseo-multi-repo` / `CreateMultiRepoSidebarHeaderItem`, `AiCreateMultiRepoSidebarHeaderItem` | React 组件 Props：`PluginSidebarItemProps`（含 `layout`） | `isMobileOrCompact(layout)` 返回 `null`；`web + !compact` 不变 | `paseo-multi-repo/index.client.tsx:21-49`（对齐 `contracts.d.ts:70-82`） | 无存储读写，不修改 `hostHeaderNavCollapsed` | `DEC-MOB001-multi-repo-03` |
| `CONTRACT-MOB001-multi-repo-04` / `REQ-MOB001-multi-repo-03` / `IMP-MOB001-multi-repo-03,04` | `MultiRepoSidebar` / `SubAgentBranch`, `MultiRepoWorkspaceSection`, `DirectWorkspaceAgentRow`, `SingleWorkspaceRow`, `ActionMenu`（`diff-model.ts` `L2915` 只回归） | React 组件 Props + `ActionMenu` 菜单目标联合类型扩展（新增会话/子会话分支） | `isMobileOrCompact` 启用方案 A 常显与会话 `ActionMenu`；`web + !compact` 保留 `hovered` | `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx` | 全部按钮中文 `accessibilityLabel`、`>=36px` 热区、Web 焦点回落 | `DEC-MOB001-multi-repo-04` |
| `CONTRACT-MOB001-session-dock-01` / `REQ-MOB001-session-dock-01`, `REQ-MOB001-shared-01` / `IMP-MOB001-session-dock-01` | `session-dock/client/web.ts` / `session-dock/index.client.tsx` | TS 模块导出：`detachSubagentDockCarrier(platform, agentId?)`, `unmountSubagentDock(platform, agentId?, opts?)`, `syncSubagentDock(options, allowRetry?)` | 保持既有 `unmountSubagentDock` 签名向后兼容，新增 `detachSubagentDockCarrier` 与 `options.compact` + `carrierMountEpoch` 守卫 | `session-dock/client/web.ts`、`session-dock/index.client.tsx` | 仅 `hasWebDom && !compact` 操作 DOM | `DEC-MOB001-session-dock-01` |
| `CONTRACT-MOB001-session-dock-02` / `REQ-MOB001-session-dock-01,03` / `IMP-MOB001-session-dock-01` | `session-dock/index.client.tsx` / `NativeSessionDockSheet`（挂载于 `addComposerPill` `popover`） | `PluginButtonContentProps` + 内部 Props / 回调契约（10 顶栏 + 6 主 HUD + 12 子列表） | 新增 `NativeSessionDockSheet` 组件与 `S1-A` 数据快照接口 | `session-dock/client/NativeSessionDockSheet.tsx`、`session-dock/index.client.tsx` | 插件侧 `role="dialog"` / 初始焦点 / `Escape` / `hasWebDom` 回落；原生读屏标签 | `DEC-MOB001-session-dock-02` |
| `CONTRACT-MOB001-session-dock-03` / `REQ-MOB001-session-dock-02` / `IMP-MOB001-session-dock-02` | `session-dock/index.client.tsx` / `NativeSessionDockSheet`, `SubagentTaskCard`, `SubagentResultCard`, `SubagentOpenScreen` | `client.addScreen` 注册 `"session-dock-open-subagent"`，参数 `SubagentOpenParams`（含 `parentAgentId`） | 新增路由页，仅 `isMobileOrCompact` 由三入口统一调用（`web + !compact` 不变）；先 `await handle.refresh()` 再判读快照与 `archivedAt`，统一 5 态枚举（`missing_navigation`/`navigation_error`/`empty_agent_id`/`confirmed_archived_or_missing`/`status_query_unknown`）与 `querySeq` + 单飞守卫 | `session-dock/client/SubagentOpenScreen.tsx`、`client/timeline-cards.tsx`、`index.client.tsx` | 仅传非敏感 ID；5 态顺序对齐 `01-prd.md:256` 与分端无障碍（Web 焦点 + 原生 `header`/`liveRegion`） | `DEC-MOB001-session-dock-03` |
| `CONTRACT-MOB001-session-dock-04` / `REQ-MOB001-session-dock-03` / `IMP-MOB001-session-dock-03` | `session-dock/server/rpc.ts` & `auto-steer.ts` & `state.ts` / `timeline-monitor.ts`, `steer-lock-store.ts`, 旧客户端 | Zod RPC：`session-dock.trigger-steer`、`session-dock.get-hud-state`、新增只读 **`session-dock.get-steer-request-status`** | **向后兼容扩展**：`trigger-steer` 增结构化 `requestId`（`steer_<createdAtMs>_<hex8+>`）、`hostId`、`executed`/`outcome` 与 `REQUEST_ID_EXPIRED_OR_UNKNOWN`/`LEDGER_FULL_IN_FLIGHT` 拒写码；`get-hud-state` 增 `supportsRequestLedger`、`ledgerVersion`、`ledgerInitializedAtMs`、`oldestRetainedCreatedAtMs`、`recentSteerRequests`；只读回查经 Host 快照 + `dispatchedChildren` 权威归属核验；`state.json` 保持 `version: 1` | `session-dock/shared/rpc.ts`、`server/{rpc,auto-steer,state}.ts`、`client/steer-lock-store.ts` | 沿用 `redactSecrets` 脱敏；不信任自报 `parentAgentId`，无法证实归属返回 `UNAUTHORIZED_OR_UNKNOWN`；严守 `personal_core_guard.py` `v1` 兼容 | `DEC-MOB001-session-dock-04` |
| `CONTRACT-MOB001-session-dock-05` / `REQ-MOB001-session-dock-03` / `IMP-MOB001-session-dock-03` | `session-dock` 客户端归档协调器 / `NativeSessionDockSheet` | 客户端内部状态机：`ArchiveLockManager`（`pendingArchiveTargetsByKey`） | 新增跨切换重进与重载保守锁存契约（核对基于 `PaseoAgentHandle.current()/refresh()` + `archivedAt`） | `session-dock/client/archive-lock.ts`（或并入 `index.client.tsx` 导出纯模块） | 严格隔离于 Q5 `deviceUiSettings`；`sessionStorage` 仅存 `{ agentId, hostId, lockedAt, status }` | `DEC-MOB001-session-dock-05` |
| `CONTRACT-MOB001-session-dock-06` / `REQ-MOB001-session-dock-04` / `IMP-MOB001-session-dock-04` | `session-dock/shared/device-ui-settings.ts` / `NativeDeviceUiStoreSync`（**禁服务端注册**） | `defineSettings({ id: "session-dock-device-ui", scope: "device", version: 1 })` | 新增 `scope: "device"` 设置契约；严格区分 `ready`（Zod 归一化）/`invalid`（无 `values`，空态不覆写，显式变更按 `revision` 自愈）/`error`（`ErrorGuard`）；`reload()` 置 `awaitingReload` 等响应式新 `revision`；模块级按设置域单例单写队列；Web 端零变更沿用 `localStorage` + 内存 `Map` | `session-dock/shared/device-ui-settings.ts`、`client/device-ui-store-sync.ts`、`client/ui-state.ts` | 单设备本地存储，`${hostId}:${parentAgentId}` 严格隔离，活跃高危豁免淘汰，无密钥 | `DEC-MOB001-session-dock-06` |

### 4.2 每个 DTO / 消息 / Schema 的精确字段定义

#### 4.2.1 共享布局判定契约（`CONTRACT-MOB001-shared-01`）

```ts
export interface HostLayoutLike {
  readonly platform: "ios" | "android" | "web";
  readonly compact: boolean;
}

export function isMobileOrCompact(layout?: Partial<HostLayoutLike> | null): boolean {
  if (!layout) return true; // 保守门控：layout 未就绪或迟到时禁止当桌面宽屏挂载 DOM
  return layout.platform !== "web" || layout.compact === true;
}

export function hasWebDom(layout?: Partial<HostLayoutLike> | null): boolean {
  return (
    layout?.platform === "web" &&
    typeof document !== "undefined" &&
    typeof window !== "undefined"
  );
}
```

#### 4.2.2 `SubagentOpenScreen` 路由参数与 SDK 核对契约（`CONTRACT-MOB001-session-dock-03`）

```ts
export const SubagentOpenStatusSchema = z.enum([
  "missing_navigation",            // ① 缺失 navigation.openAgent（优先检查宿主导航注入能力）
  "navigation_error",              // ② openAgent 抛错/拒绝
  "empty_agent_id",                // ③ 空 agentId（缺失/全空白）
  "confirmed_archived_or_missing", // ④ 已确认不存在/已归档（refresh 后正向 archivedAt != null）
  "status_query_unknown",          // ⑤ 目标状态查询失联/未知（refresh 抛错/超时或刷新后仍无快照）
]);
```

| CONTRACT / 方向 / 字段路径 | 类型 / 格式 | 必填与缺失/null/空值区别 | 范围 / 枚举 / 默认语义 | 权威来源与敏感性 | 新旧版本读写行为 |
| --- | --- | --- | --- | --- | --- |
| `CONTRACT-MOB001-session-dock-03` / 入参 / `params.agentId` | `string` | 必填；缺失/空字符串/全空白触发异常态 ③ `empty_agent_id`（「未提供有效的子 Agent 标识」） | 非空字符串 | 列表快照或时间线卡片 `childAgentId`；非敏感 | `PluginScreenParams` 恒为字符串映射 |
| `CONTRACT-MOB001-session-dock-03` / 入参 / `params.parentAgentId` | `string`（推荐必传） | 缺失或空字符串时「返回主会话」不自动跨路由猜跳，展示明确回退指引（左上返回按钮/系统返回键） | 非空父会话 ID | 调用方主会话 `agentId`；非敏感 | 三入口（Sheet 子行、`SubagentTaskCard`、`SubagentResultCard`）均透传 `parentAgentId` |
| `CONTRACT-MOB001-session-dock-03` / 入参 / `params.parentServerId` | `string`（可选） | 缺省时回退 `params.serverId` 或当前 `props.host.id` | 非空 Host ID | 原主会话所在 Host ID；非敏感 | 支持跨 Host 返回原主会话 |
| `CONTRACT-MOB001-session-dock-03` / 入参 / `params.serverId` | `string`（可选） | 缺失或空字符串时使用当前 `props.host.id` | 非空 Host ID | 目标子会话所在 Host ID；非敏感 | 用于 `getPaseoClient(serverId)` 核对与 `navigation.openAgent({ agentId, serverId })` |
| `CONTRACT-MOB001-session-dock-03` / 入参 / `params.workspaceId` | `string`（可选） | 缺失或空字符串时忽略 | 非空工作区 ID | 来源工作区上下文；非敏感 | 辅助核对目标归属，不阻断 `openAgent` |

> **5 态稳定枚举名与序号对齐表（严格对齐 `01-prd.md:256` 顺序，全篇统一无交叉）**：
> - **① `missing_navigation`**：缺失 `navigation.openAgent` → 渲染降级视图展示 `agentId`、状态与返回指引/按钮；
> - **② `navigation_error`**：`navigation.openAgent` 同步抛错或返回被拒 Promise → 捕获异常不白屏，渲染降级视图展示 `agentId`、失败原因与返回按钮；
> - **③ `empty_agent_id`**：`params.agentId` 缺失/空串/全空白 → 展示「未提供有效的子 Agent 标识」与返回主会话入口；
> - **④ `confirmed_archived_or_missing`**：经 `await handle.refresh()` 后确认 `refreshed?.agent.archivedAt != null || handle.archivedAt != null` → 展示「该子 Agent 已归档或不存在」与返回主会话按钮；
> - **⑤ `status_query_unknown`**：`refresh()` 抛错/超时、或 `refresh()` 完成后仍无法取得有效快照 → 展示「暂无法确认该子 Agent 状态（连接异常或查询超时）」，**严禁误报已归档**，提供「重试检查/跳转」与「返回主会话」。
>
> **真实 SDK 状态鉴别、冷缓存 `refresh()` 与 `querySeq` 单飞守卫（`@getpaseo/client/dist/index.d.ts:326-393` & `@getpaseo/plugin/dist/client/contracts.d.ts:27-65`）**：
> 1. **冷缓存必须先 `refresh()`**：新建的 `api.agents.ref(params.agentId)` 句柄本地缓存 `handle.current()` 本就可为 `null`（`index.d.ts:329-334`），**严禁将 `handle.current() === null` 直接判为 `status_query_unknown`**。必须先获取 `const api = params.serverId ? getPaseoClient(params.serverId) : client.paseo` 与 `const handle = api.agents.ref(params.agentId)`，随后执行 **`const refreshed = await handle.refresh()`**，再以 `refresh()` 成功后的快照（`refreshed?.agent ?? handle.current()`）为准。
> 2. **唯一确认态 ④ `confirmed_archived_or_missing` 判据**：仅当 `refresh()` 后观测到正向非空时间戳 `refreshed?.agent.archivedAt != null || handle.archivedAt != null` 时判定为状态 ④。若 `refresh()` 返回活跃非归档快照，则正常调用 `navigation.openAgent(...)` 完成跳转。
> 3. **未知态 ⑤ `status_query_unknown` 判据**：仅当 `getPaseoClient`/`handle.refresh()` 抛错或超时、**或 `await handle.refresh()` 完成之后 `refreshed == null && handle.current() == null`（仍无法取得有效快照）**、或普通分页 `agents.list({ filter: { includeArchived: false } })` 缺席时，才归入状态 ⑤，**严禁误报已归档**。
> 4. **逐次递增请求序号 `querySeq` + 单飞（single-flight）在途去重守卫**：维护 `querySeqRef = useRef(0)` 与 `inFlightQueryRef = useRef<number | null>(null)`；**每次挂载、`params` 变化以及每次用户点击「重试检查/跳转」均严格递增 `const seq = ++querySeqRef.current`**。同时启用单飞守卫（前次查询在途时屏蔽重复点击，或若重触发则递增 `seq` 作废旧请求），任意 `await handle.refresh()` 恢复后若 `seq !== querySeqRef.current || !mountedRef.current` 立即丢弃结果（`inFlightQueryRef.current` 仅由匹配 `seq` 清空），确保同参数两次查询绝不反序覆盖状态或重复调用 `navigation.openAgent()`。
> 5. **返回主会话真实入口**：点击「返回主会话」时，若 `navigation?.openAgent` 可用且 `params.parentAgentId` 非空，则调用 `navigation.openAgent({ agentId: params.parentAgentId, ...(returnServerId ? { serverId: returnServerId } : {}) })`；若 `navigation?.openAgent` 缺失或 `parentAgentId` 缺失，则展示明确回退指引（「请使用左上角返回按钮或系统返回键返回主会话」），确保不崩溃。

#### 4.2.3 `session-dock.trigger-steer`、`get-hud-state` 与 `get-steer-request-status` 扩展 DTO（`CONTRACT-MOB001-session-dock-04`）

```ts
// 客户端生成带服务端代次与毫秒时间戳的结构化 requestId（取消无代次/无时间的 UUIDv4）：steer_<ledgerEpoch>_<createdAtMs>_<8位以上随机十六进制>
export const LEDGER_EPOCH_RE = /^ep_[0-9a-f]{8,}$/;
export const STRUCTURED_REQUEST_ID_RE = /^steer_(ep_[0-9a-f]{8,})_([1-9]\d{12,})_([0-9a-f]{8,})$/;
export const MAX_CLIENT_CLOCK_SKEW_MS = 5_000;

export const SteerRequestStatusSchema = z.enum([
  "reserved_pre_send", // 已在 stateWriteQueue 原子预占，尚未进或刚进 handle.send()；并发同键返回 SEND_IN_PROGRESS
  "rejected_pre_send", // 发前资格复核失败（INVALID_TARGET/AGENT_NOT_RUNNING/STALE_TURN/PERMISSION_PENDING/NO_ACTIVE_ISSUE），executed=false，唯一可解锁重发状态
  "sent",              // handle.send() 已成功返回，executed=true，附完整 autoSteerSnapshot
  "unknown_after_send" // 已进入 handle.send() 但抛错（SEND_FAILED）或 sent 终态写盘失败，不可自动解锁；线协议不返回 executed=false 而由 outcome="unknown_after_send" 表达未知
]);
```

| CONTRACT / 方向 / 字段路径 | 类型 / 格式 / 单位 | 必填与缺失/null/空值区别 | 范围 / 枚举 / 默认语义 | 权威来源与敏感性 | 新旧版本读写行为 |
| --- | --- | --- | --- | --- | --- |
| `CONTRACT-MOB001-session-dock-04` / 请求 / `TriggerSteerInputSchema.requestId` | `string`（trim min 1, max 128） | 可选；缺失/`undefined` 时服务端按旧无去重逻辑执行；空字符串被 Zod 拒绝；**带 `requestId` 时严禁使用 UUIDv4** | 唯一合法格式：`steer_<ledgerEpoch>_<createdAtMs>_<8位以上随机十六进制>`（正则 `/^steer_(ep_[0-9a-f]{8,})_([1-9]\d{12,})_([0-9a-f]{8,})$/`，如 `steer_ep_9a1b2c3d4e5f_1764652800000_a1b2c3d4e5f6`）；服务端强制校验 `embeddedEpoch === current.ledgerEpoch` 且 `createdAtMs` 为安全正整数（拒绝 `<= ledgerInitializedAtMs` 与超过 `serverNowMs + 5_000` 的未来时钟超前键） | 客户端嵌入服务端 `ledgerEpoch` 生成；非敏感 | 旧客户端不传可正常调用；新客户端必传带当前 `ledgerEpoch` 的结构化 `requestId` |
| `CONTRACT-MOB001-session-dock-04` / 请求 / `TriggerSteerInputSchema.hostId` | `string`（trim min 1, optional） | 可选；新客户端必传当前 Host ID 参与绑定哈希 | 非空字符串（缺省默认 `"local"` 兼容旧调用） | 客户端当前 `host.id`；非敏感 | 服务端绑定 `{ hostId, agentId, expectedTurnId, payloadHash }` |
| `CONTRACT-MOB001-session-dock-04` / 响应 / `TriggerSteerOutputSchema.requestId` & `replayed` | `requestId?: string`, `replayed?: boolean` | 请求带 `requestId` 时必回显；命中既有终态记录重放为 `true`，首次或拒写为 `false` | `boolean` | 服务端 `auto-steer.ts` | 旧客户端安全忽略未知字段 |
| `CONTRACT-MOB001-session-dock-04` / 响应 / `TriggerSteerOutputSchema.executed` & `outcome` | `executed?: boolean`, `outcome?: SteerRequestStatus` | 带 `requestId` 的扩展响应显式对齐执行语义：**① `sent` 必返 `executed: true, outcome: "sent"`；② `rejected_pre_send`、`REQUEST_ID_EXPIRED_OR_UNKNOWN`、`LEDGER_FULL_IN_FLIGHT`、`REQUEST_ID_CONFLICT` 必返 `executed: false`（`rejected_pre_send` 另带 `outcome: "rejected_pre_send"`）；③ `unknown_after_send`（`SEND_FAILED`）与 `reserved_pre_send`（`SEND_IN_PROGRESS`）严禁返回 `executed: false`，而是省略 `executed` 并由 `outcome: "unknown_after_send"` / `"reserved_pre_send"` 表达未知/在途** | `executed: boolean`；`outcome: SteerRequestStatus` | 服务端 `auto-steer.ts` | 彻底消除线协议与账本字段口径冲突；旧客户端安全忽略未知字段 |
| `CONTRACT-MOB001-session-dock-04` / 响应 / `TriggerSteerOutputSchema.code`（`ok: false` 分支） | `enum` | 必填 | 原 6 值 `"INVALID_TARGET" \| "AGENT_NOT_RUNNING" \| "STALE_TURN" \| "PERMISSION_PENDING" \| "NO_ACTIVE_ISSUE" \| "SEND_FAILED"` + **`"SEND_IN_PROGRESS"`**（`reserved_pre_send` 并发重入）+ **`"REQUEST_ID_CONFLICT"`**（同 `requestId` 但 4 元组不一致，`executed: false`）+ **`"REQUEST_ID_EXPIRED_OR_UNKNOWN"`**（未命中账本且格式/时间戳非法、`createdAtMs <= oldestRetainedCreatedAtMs`、`createdAtMs < ledgerInitializedAtMs`、或账本存在残缺/损坏剔除标记且无法证明为首次新请求，直接拒绝并 `executed: false`）+ **`"LEDGER_FULL_IN_FLIGHT"`**（64 条槽位全为 `reserved_pre_send` 在途记录且无可淘汰终态记录，直接拒绝并 `executed: false`） | 服务端裁决 | 拒写分支（`REQUEST_ID_EXPIRED_OR_UNKNOWN` / `LEDGER_FULL_IN_FLIGHT` / `REQUEST_ID_CONFLICT`）在 `stateWriteQueue` 内原子拦截，0 次调用 `handle.send()`；`SEND_FAILED` / `SEND_IN_PROGRESS` / `REQUEST_ID_EXPIRED_OR_UNKNOWN` / `LEDGER_FULL_IN_FLIGHT` 客户端均置/保 `locked_unknown` |
| `CONTRACT-MOB001-session-dock-04` / `get-hud-state` 响应 / 账本元数据 | `supportsRequestLedger?: boolean`, `ledgerVersion?: number`, `ledgerEpoch?: string`, `ledgerInitializedAtMs?: number`, `oldestRetainedCreatedAtMs?: number \| null` | 升级后服务端必返回 `supportsRequestLedger: true`、`ledgerVersion: 1`、`ledgerEpoch: string`（建账/重建时由服务端用密码学随机字节全新生成 `/^ep_[0-9a-f]{8,}$/`）、`ledgerInitializedAtMs: number`、`oldestRetainedCreatedAtMs: number \| null`（每次淘汰终态记录单调递增）；旧服务端省略（`undefined`） | `ledgerVersion = 1`；容量上限 `64` 条 | 服务端 `state.ts` | 新客户端发现 `supportsRequestLedger !== true` 或缺 `ledgerEpoch` 一律保守按 `unknown` 持续锁定 |
| `CONTRACT-MOB001-session-dock-04` / `get-hud-state` 响应 / `SessionHudRemoteStateSchema.recentSteerRequests` | `Record<string, SteerRequestRecordDto>`（可选） | 升级后返回（空为 `{}`）；**仅主会话合法调用返回自身及经 Host 权威快照（`paseo.agents.ref` / `paseo.parent-agent-id`）与 `state.json` `dispatchedChildren` 交叉证实归属该主会话的直属子 Agent 最近请求**；旧服务端省略 | 键 `requestId`；值 `{ requestId, hostId, agentId, parentAgentId: string \| null, expectedTurnId, issueKey: string \| null, payloadHash, status: SteerRequestStatus, code, message, executed: boolean \| null, autoSteer: AutoSteerInfo, createdAtMs: number, updatedAt: number }`（`executed`：`sent` 为 `true`，`rejected_pre_send` 为 `false`，`reserved_pre_send`/`unknown_after_send` 为 `null`）；上限 `64` 条 | 服务端 `state.json` `manualSteerRequests`；`message` 经 `redactSecrets` 脱敏 | 包含完整 `autoSteer` 必填 DTO 字段，可直接还原主会话纠偏徽标 |
| `CONTRACT-MOB001-session-dock-04` / 新增只读 RPC / `session-dock.get-steer-request-status` | 入参 `{ requestId: string, agentId: string, parentAgentId?: string }`；出参 `{ ok, code, supportsRequestLedger, ledgerVersion, ledgerInitializedAtMs, oldestRetainedCreatedAtMs, record }` | 专供 `NativeSessionDockSheet` 刷新核对（含**子目标中途失去资格或主/子切换后授权回查**） | **真实权威归属验证（禁止仅信客户端自报 `parentAgentId`）**：因 SDK `dist/server/contracts.d.ts:9-11,43-44` 的 `PluginHandlerContext` 仅暴露 `paseo`（无调用者会话身份），服务端必须交叉核验 ① **Paseo Host 权威快照**（`paseo.agents.ref(agentId)` 与宿主标签 `paseo.parent-agent-id` / 父主会话资格）及 ② **本机 `server/state.ts` 持久化 `dispatchedChildren[agentId]?.parentAgentId` + Host 匹配（`record.hostId`）**，确认目标本身仍具权限或确属权威父主会话的直属子 Agent 且与账本四元组一致（若传入 `input.parentAgentId` 亦须与权威父一致，不得替代权威源）；**若目标已失资格且权威快照与 `dispatchedChildren` 均无法证实归属，一律返回 `ok: false, code: "UNAUTHORIZED_OR_UNKNOWN", record: null`** | 服务端 `server/rpc.ts` & `state.ts` | 客户端仅当 `ok === true && supportsRequestLedger === true && record` 命中时按终态处置；`UNAUTHORIZED_OR_UNKNOWN`、查无记录或残缺账本**一律保持 `locked_unknown` 不解锁** |

> **写入口（`trigger-steer`）原子校验与 64 条淘汰保护规则（`stateWriteQueue` / `updateState` 内原子执行）**：
> 1. **命中已有 `requestId`**：比对 `{ hostId, agentId, expectedTurnId, payloadHash }` 四元组——一致则幂等重放既有记录（`reserved_pre_send` 返回 `SEND_IN_PROGRESS`、`sent` 返回 `executed: true`、`rejected_pre_send` 返回 `executed: false`、`unknown_after_send` 返回 `SEND_FAILED` + `outcome: "unknown_after_send"`，均 0 次再次调用 `handle.send()`）；不一致直接返回 `REQUEST_ID_CONFLICT`（`executed: false`）。
> 2. **未命中已有 `requestId`（代次隔离/过期/未来时钟超前/损坏残缺拦截）**：在写入预占前校验——若 `requestId` 不匹配 `STRUCTURED_REQUEST_ID_RE`、或 **`embeddedEpoch !== state.ledgerEpoch`**（彻底隔离账本重建前后全部旧键，不受同毫秒 `0ms` 或 `+30s` 客户端时钟超前影响）、或 `createdAtMs <= ledgerInitializedAtMs`、或 `createdAtMs > serverNowMs + 5_000`（拦截未来时钟超前键）、或 `oldestRetainedCreatedAtMs !== null && createdAtMs <= oldestRetainedCreatedAtMs`、或 `lastCorruptPrunedAtMs !== null && createdAtMs <= lastCorruptPrunedAtMs` → **直接拒绝发送**，返回 `ok: false, code: "REQUEST_ID_EXPIRED_OR_UNKNOWN", replayed: false, executed: false`（`0` 次调用 `handle.send()`，确保已淘汰或丢账本后的旧键重投写 RPC 时新增 `handle.send()` 次数 `=== 0`）。
> 3. **64 条上限与在途保护**：若 `manualSteerRequests` 已有 `64` 条记录，淘汰策略**仅淘汰最旧的已终态记录**（`sent` / `rejected_pre_send` / `unknown_after_send`，按 `updatedAt` 升序、`createdAtMs` 升序），**严禁淘汰 `reserved_pre_send` 在途记录**；每次淘汰终态记录时同步单调推进 `oldestRetainedCreatedAtMs = Math.max(oldestRetainedCreatedAtMs ?? 0, evicted.createdAtMs)`。若 64 条槽位全为 `reserved_pre_send`（无任何终态记录可淘汰），直接拒绝新写入并返回 `ok: false, code: "LEDGER_FULL_IN_FLIGHT", replayed: false, executed: false`（`0` 次调用 `handle.send()`）。
>
> **候选 JSON 报文示例（已完成 JSON 语法与既有必填 DTO 字段核对；新增扩展字段随 Batch 2 实现补齐对应 Zod Schema 单测验证）**：
> - **1) `trigger-steer` 正常请求**：
>   ```json
>   { "agentId": "agt_sub_1", "hostId": "host_local", "expectedTurnId": "turn_9", "issueKey": "stall:tool", "requestId": "steer_1764652800000_a1b2c3d4e5f6" }
>   ```
> - **2) `trigger-steer` 首次成功响应（`sent`）**：
>   ```json
>   { "ok": true, "code": "OK", "message": "已发送手动纠偏指令", "requestId": "steer_1764652800000_a1b2c3d4e5f6", "replayed": false, "executed": true, "outcome": "sent", "autoSteer": { "turnId": "turn_9", "count": 0, "maxPerTurn": 2, "lastSteerAt": null, "lastIssueKey": null } }
>   ```
> - **3) `trigger-steer` 同键幂等重放成功响应（`sent`）**：
>   ```json
>   { "ok": true, "code": "OK", "message": "已发送手动纠偏指令", "requestId": "steer_1764652800000_a1b2c3d4e5f6", "replayed": true, "executed": true, "outcome": "sent", "autoSteer": { "turnId": "turn_9", "count": 0, "maxPerTurn": 2, "lastSteerAt": null, "lastIssueKey": null } }
>   ```
> - **4) `trigger-steer` 发前复核拒绝响应（`rejected_pre_send`，唯一可解锁态，`executed: false`）**：
>   ```json
>   { "ok": false, "code": "PERMISSION_PENDING", "message": "目标会话存在待审批权限请求，暂不允许发送 Steer", "requestId": "steer_1764652800000_a1b2c3d4e5f6", "replayed": false, "executed": false, "outcome": "rejected_pre_send", "autoSteer": { "turnId": "turn_9", "count": 0, "maxPerTurn": 2, "lastSteerAt": null, "lastIssueKey": null } }
>   ```
> - **5) `trigger-steer` 已调 `handle.send()` 后抛错响应（`unknown_after_send`，不返回 `executed: false`，严禁自动解锁）**：
>   ```json
>   { "ok": false, "code": "SEND_FAILED", "message": "发送手动纠偏失败: daemon_connection_lost", "requestId": "steer_1764652800000_a1b2c3d4e5f6", "replayed": false, "outcome": "unknown_after_send", "autoSteer": { "turnId": "turn_9", "count": 0, "maxPerTurn": 2, "lastSteerAt": null, "lastIssueKey": null } }
>   ```
> - **6) `trigger-steer` 并发在途、绑定冲突、过期/失代次拒写与 64 槽全在途满额拒写响应**：
>   ```json
>   { "ok": false, "code": "SEND_IN_PROGRESS", "message": "该纠偏请求正在处理中，请稍后刷新核对状态", "requestId": "steer_1764652800000_a1b2c3d4e5f6", "outcome": "reserved_pre_send" }
>   ```
>   ```json
>   { "ok": false, "code": "REQUEST_ID_CONFLICT", "message": "requestId 已被另一组目标或回合载荷占用", "requestId": "steer_1764652800000_a1b2c3d4e5f6", "replayed": false, "executed": false }
>   ```
>   ```json
>   { "ok": false, "code": "REQUEST_ID_EXPIRED_OR_UNKNOWN", "message": "requestId 格式非法、早于账本代次或已淘汰，拒绝执行发送", "requestId": "steer_1764652700000_deadbeef01", "replayed": false, "executed": false }
>   ```
>   ```json
>   { "ok": false, "code": "LEDGER_FULL_IN_FLIGHT", "message": "服务端在途 Steer 账本已满（64 条全在途），暂拒绝新写入", "requestId": "steer_1764652805000_cafe12345678", "replayed": false, "executed": false }
>   ```
> - **7) `session-dock.get-steer-request-status` 权威回查响应（命中 `sent` 与鉴权失败 `UNAUTHORIZED_OR_UNKNOWN`）**：
>   ```json
>   { "ok": true, "code": "OK", "supportsRequestLedger": true, "ledgerVersion": 1, "ledgerInitializedAtMs": 1764650000000, "oldestRetainedCreatedAtMs": 1764652750000, "record": { "requestId": "steer_1764652800000_a1b2c3d4e5f6", "hostId": "host_local", "agentId": "agt_sub_1", "parentAgentId": "agt_main_1", "expectedTurnId": "turn_9", "issueKey": "stall:tool", "payloadHash": "f4c89b1e20a7", "status": "sent", "code": "OK", "message": "已发送手动纠偏指令", "executed": true, "autoSteer": { "turnId": "turn_9", "count": 0, "maxPerTurn": 2, "lastSteerAt": null, "lastIssueKey": null }, "createdAtMs": 1764652800000, "updatedAt": 1764652800700 } }
>   ```
>   ```json
>   { "ok": false, "code": "UNAUTHORIZED_OR_UNKNOWN", "supportsRequestLedger": true, "ledgerVersion": 1, "ledgerInitializedAtMs": 1764650000000, "oldestRetainedCreatedAtMs": 1764652750000, "record": null }
>   ```

#### 4.2.4 `sessionDockDeviceUiSettings` 设备级白名单 Schema（`CONTRACT-MOB001-session-dock-06`）

```ts
// 原因：使用 z.preprocess 安全归一化损坏载荷（根 null/非对象、非数组告警、false 阻塞值均剥离坏值保留有效键），绝不将可归一化坏数据误锁入 ErrorGuard；
// 仅当宿主 settings.status === "error"（读盘 I/O 失败）时进入 ErrorGuard 禁覆写磁盘。
function normalizeDeviceUiPayload(raw: unknown): {
  dismissedIssueKeysByKey: Record<string, string[]>;
  blockedExpandedByKey: Record<string, true>;
} {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const dismissedOut: Record<string, string[]> = {};
  if (obj.dismissedIssueKeysByKey && typeof obj.dismissedIssueKeysByKey === "object" && !Array.isArray(obj.dismissedIssueKeysByKey)) {
    for (const [k, v] of Object.entries(obj.dismissedIssueKeysByKey)) {
      if (Array.isArray(v)) {
        const clean = v.filter((item): item is string => typeof item === "string" && item.length > 0);
        if (clean.length > 0) dismissedOut[k] = clean;
      }
    }
  }
  const blockedOut: Record<string, true> = {};
  if (obj.blockedExpandedByKey && typeof obj.blockedExpandedByKey === "object" && !Array.isArray(obj.blockedExpandedByKey)) {
    for (const [k, v] of Object.entries(obj.blockedExpandedByKey)) {
      if (v === true) blockedOut[k] = true; // 坏值 false 或非布尔直接丢弃
    }
  }
  return { dismissedIssueKeysByKey: dismissedOut, blockedExpandedByKey: blockedOut };
}

export const SessionDockDeviceUiSchema = z.preprocess(
  normalizeDeviceUiPayload,
  z.object({
    dismissedIssueKeysByKey: z.record(z.string(), z.array(z.string())).default(() => ({})),
    blockedExpandedByKey: z.record(z.string(), z.literal(true)).default(() => ({})),
  }),
);

export const sessionDockDeviceUiSettings = defineSettings({
  id: "session-dock-device-ui",
  scope: "device",
  version: 1,
  schema: SessionDockDeviceUiSchema,
});
```

| `CONTRACT / 字段路径` | 类型与默认 | 严格配额与淘汰规则 | 隔离键空间与约束 |
| --- | --- | --- | --- |
| `dismissedIssueKeysByKey` | `Record<string, string[]>`，经 `normalizeDeviceUiPayload` 归一化 | 同一 `scopedKey` 内：当前折叠周期活跃高危键**全保留**，历史非活跃键去重保留最新上限 `16` 条；跨会话键空间总数上限 `128`，**仅从无当前活跃高危告警键的最旧非活跃会话开始淘汰（含活跃高危键的会话严格豁免淘汰）** | `scopedKey = toHostScopedParentKey(hostId, parentAgentId)`，其中 `hostId` 与 `parentAgentId` 先 `trim()` 且用 `${encodeURIComponent(hostId)}:${encodeURIComponent(parentAgentId)}` 防分隔符碰撞 |
| `blockedExpandedByKey` | `Record<string, true>`，经 `normalizeDeviceUiPayload` 归一化 | **收起即删除键**（坏值 `false` 归一化时直接剥离）；展开时先删后插维持 LRU 最新位，总键数严格上限 `64`（超限从最老插入键起淘汰） | 同上，保证同设备切换不同 Paseo Host 互不串键；**严禁添加第 3 个偏好字段，严禁写入临时 Sheet 展开态或 `pendingArchiveTargets`** |

> **SDK 三分支区分、响应式 `reload()` 与模块级单写队列（对齐 `@getpaseo/plugin/dist/client/contracts.d.ts:342-361`）**：
> 1. **`status === "ready"`（经 Zod `z.preprocess`/`.catch` 归一化后的有效载荷）**：保留有效子字段、损坏字段归空值，首次单次水合不自动回写磁盘，下次用户显式变更时自然自愈写盘。
> 2. **`status === "invalid"`（宿主返回 `error + revision`，无 `values` 可交 Zod）**：`contracts.d.ts` 下 `invalid` 不携带 `values`；客户端以默认空内存态渲染、**挂载时不自动覆写磁盘**；仅当用户显式触发新偏好变更时，以该 `settings.revision` 为基线写入全新干净文档自愈。
> 3. **`status === "error"`（读盘 I/O 失败，无 `revision`）**：严格进入 `ErrorGuard` 永久禁写，直至 `reload()` 促发新 `SettingsState` 转为 `"ready"` 或 `"invalid"`。
> 4. **响应式 `reload(): Promise<void>` 修订号闭环**：`reload()` 不返回新快照；`save()` 返回 `false` 后将 `inFlightDevicePatch` 合回 `pendingDevicePatch`、调用 `await settings.reload()` 并置 **`awaitingReload = true`**（**严禁继续消费旧闭包的 `revision`**），待 Hook/Store 响应式收到新 `SettingsState`（携带更新后的 `revision` 且 `status` 为 `"ready"` 或 `"invalid"`）后再按「新磁盘基线（`invalid` 取空基线）+ `pendingDevicePatch`」补丁覆盖顺序合并重放 `save()`（保留最多 `2` 次冲突重试上限）。
> 5. **模块级按设置域单例单写队列**：`inFlightDeviceSave`、`inFlightDevicePatch`、`pendingDevicePatch`、`pendingFlushAfterInFlight`、`awaitingReload`、`retryCount`、`lastSyncedDeviceRevision` 与 `debounceTimer` 全部置于**模块级按设置域（`session-dock-device-ui`）单例作用域**；组件卸载后同设置域重新挂载时直接绑定并接管同一在途写队列，杜绝旧实例卸载延续写与新实例并发 `save()`。

### 4.3 错误、超时预算、代次守卫与补偿契约

> **调用超时、迟到响应丢弃与重试预算统一说明（按模板 §4.3 补齐来源与裁剪依据）**：
> - **底层通信与超时口径**：`@getpaseo/plugin@0.17.5` / `0.18.1` 的 `client.rpc`、`navigation.openAgent` 及 `PaseoAgentHandle.refresh()/archive()` 均复用宿主 Daemon 既有连接通道与内部超时（插件 SDK 未暴露独立 per-call `timeoutMs` 配置，对应 `client/index.d.ts:358,388`）；因此客户端在 RPC Promise 抛错/超时/断连时立即进入保守锁存或降级分支，不叠加私有硬超时覆盖宿主通道。
> - **迟到响应丢弃（代次守卫）**：① `UpgradeToMultiRepoModal` 双代次守卫（`shouldApplyUpgradeSubmitResult` + `isPreUpgradeTokenActive`，来源基线 `upgrade-to-multi-repo-model.ts:947-950`）；② `timeline-monitor.ts` `sessionGeneration` + `subEpochGen` + `steerRequestGen` 三层守卫（来源基线 `timeline-monitor.ts:1015-1035`）；③ `client/web.ts` `carrierMountEpoch` 守卫（关闭 N01）；④ `SubagentOpenScreen` **逐次递增 `querySeq` + 单飞在途守卫**（挂载、参数变化、每次点击「重试检查/跳转」均严格递增，防同页重试 `handle.refresh()` 乱序覆盖或重复触发 `openAgent`）。
> - **重试与防重放预算**：① `refresh-summary` `30s` 节流（来源 `shared/rpc.ts:143`）；② `#8` 快捷创建跳转失败 `3000ms` 同 key 防重送锁（来源 `02` A.2）；③ Q5 `deviceUiSettings` `250ms` 防抖合批 + 最多 **`2` 次**修订冲突/写失败重试（来源 `01-prd.md:220` & `ui-store.ts`）；④ `trigger-steer` 与 `archive()` 在结果未知态下**自动重试预算 = `0`**（严禁自动同键或换新键重发，仅允许只读刷新核对）。

| CONTRACT / 错误标识 | 触发层与条件 | 传输状态 / 业务码 | 远端结果是否确定 | 消费方 / UI 行为 | 重试、幂等与副作用约束 | TC |
| --- | --- | --- | --- | --- | --- | --- |
| `CONTRACT-MOB001-session-dock-04` / 传输失败、读超时或 `SEND_FAILED` | 客户端调用 `session-dock.trigger-steer` 抛错、断连、超时，或服务端返回 `SEND_FAILED`（已调 `handle.send()` 后抛错，记账为 `unknown_after_send`） | 无业务响应，或 `ok: false, code: "SEND_FAILED", outcome: "unknown_after_send"`（**不返回 `executed: false`**） | **结果未知**（宿主可能已接收并开始处理 Steer） | 模块级 `steer-lock-store.ts` 置目标锁为 `locked_unknown`（跨 Sheet 重挂/切会话留存），禁用 Steer 按钮，文案「操作结果待确认，请先刷新核对状态」，仅保留「刷新核对」 | **严禁自动同键重投或换新键重发**；刷新核对仅调只读查询 | `TC-MOB001-SD-08` |
| `CONTRACT-MOB001-session-dock-04` / 发前资格复核拒绝（唯一可解锁） | 服务端在零 `await` 复核后、`handle.send()` 前校验失败并写回 `rejected_pre_send`（`INVALID_TARGET` / `AGENT_NOT_RUNNING` / `STALE_TURN` / `PERMISSION_PENDING` / `NO_ACTIVE_ISSUE`） | `ok: false` + 精确业务 `code` + `executed: false, outcome: "rejected_pre_send"` | **确定未执行 `send`** | 提示具体拒绝原因；前置条件未改善前按钮保持禁用或提示不可发 | 禁止原地盲目重试；回合切换或权限解除后允许以**新结构化 `requestId`** 发起 | `TC-MOB001-SD-08` |
| `CONTRACT-MOB001-session-dock-04` / 在途并发、冲突、过期或满额拒写 | 同 `requestId` 在 `reserved_pre_send` 期间重入；绑定 4 元组不一致；未命中但格式/时间戳非法或 `<= oldestRetainedCreatedAtMs` / `< ledgerInitializedAtMs` / 损坏剔除不可证；或 64 槽全 `reserved_pre_send` | `SEND_IN_PROGRESS`（`outcome: "reserved_pre_send"`）或 `REQUEST_ID_CONFLICT` / `REQUEST_ID_EXPIRED_OR_UNKNOWN` / `LEDGER_FULL_IN_FLIGHT`（均为 `executed: false`） | `SEND_IN_PROGRESS` **未知**；后三者 **确定未执行 `send` 且未污染原账本** | `SEND_IN_PROGRESS` / `REQUEST_ID_EXPIRED_OR_UNKNOWN` / `LEDGER_FULL_IN_FLIGHT` 均保持 `locked_unknown` 提示等待或人工刷新核对；`REQUEST_ID_CONFLICT` 报错且不改写原锁 | 服务端严禁二次调用 `handle.send()`、严禁淘汰 `reserved_pre_send` 在途槽位或覆写原 `requestId` 记录 | `TC-MOB001-SD-08` |
| `CONTRACT-MOB001-session-dock-04` / 查询未命中、延迟可见、越权或旧服务端 | 刷新 `get-hud-state` 或 `get-steer-request-status` 时：① 状态仍为 `reserved_pre_send`/`unknown_after_send`；② 记录被 64 条上限淘汰或回滚写盘丢失致查无记录；③ 账本读写异常或残缺；④ `supportsRequestLedger !== true`（旧服务端）；⑤ 权威快照与 `dispatchedChildren` 均无法证实归属返回 `UNAUTHORIZED_OR_UNKNOWN` | 均不具备权威 `sent` 或权威 `rejected_pre_send` 证明 | **仍未确定（统一归 `unknown`）** | **继续保留模块级 `locked_unknown` 锁存**，绝不因时间线暂无新消息、查无记录或 `UNAUTHORIZED_OR_UNKNOWN` 而提前解锁 | **0 次自动同键重投 / 0 次换新键重发**；覆盖 ① 宿主接收后抛错、② 终态写盘失败重启、③ 直接重投淘汰键至写 RPC（`handle.send()` 仍 `=== 1`）、④ 新客户端连旧服务端、⑤ 自报 `parentAgentId` 越权回查 | `TC-MOB001-SD-08` |
| `CONTRACT-MOB001-session-dock-05` / 归档超时或失联 | 调用 `client.paseo.agents.ref(id).archive()` 抛错、超时或断连 | 宿主异常 / 超时 | **结果未知** | 记录 `pendingArchiveTargetsByKey`（含 `sessionStorage` 备份），锁定该子 Agent 归档按钮为「归档结果待确认」 | 普通分页列表缺席、`handle.refresh()` 返回 `null` 或单次活跃快照绝不解锁；仅正向 `archivedAt != null` 转为 `confirmed_archived`；Host 失联禁用全部写按钮 | `TC-MOB001-SD-09` |
| `CONTRACT-MOB001-session-dock-03` / 跳转桥接 5 态异常（对齐 `01:256`） | ① `missing_navigation`（缺失 `navigation.openAgent`）、② `navigation_error`（`openAgent` 抛错/拒绝）、③ `empty_agent_id`（空 `agentId`）、④ `confirmed_archived_or_missing`（先 `await handle.refresh()` 后正向 `archivedAt != null`）、⑤ `status_query_unknown`（`refresh()` 抛错/超时，或 `refresh()` 后仍无有效快照） | 路由/查询状态判别 | 前 4 类确定；第 5 类 **未知** | 前 4 类展对应降级信息 + 「返回主会话」（调用 `openAgent({ agentId: parentAgentId })` 或缺失 `navigation` 时展示返回操作指引）；第 5 类展「暂无法确认该子 Agent 状态（连接异常或查询超时）」，**禁误报已归档**，提供「重试检查/跳转」（递增 `querySeq` + 单飞守卫）与「返回主会话」 | 保留原主会话上下文；`handle.current() === null` 绝不直接判 ⑤ 而必须先 `await handle.refresh()`；全部 5 态落实 `web + compact` 初始焦点/回落与原生 `accessibilityRole="header"` / `accessibilityLiveRegion="polite"` | `TC-MOB001-SD-06` |
| `CONTRACT-MOB001-multi-repo-02` / 创建或升级成功但跳转失败 | #6/#7、#8 双快捷落点（`L2257`/`L2307`）、#12 三路径在创建/移交成功后，`openAgent`/`openWorkspace` 抛错 | 同步异常 | **创建/升级确定已生效，仅跳转未完成** | #6/#7/#12 立刻关弹窗+刷新列表+toast；#8 解锁 `creatingRepoKey`+设 3000ms 防重送锁+刷新列表+toast；均 0 次 `dismiss` | **严禁保留弹窗表单、允许连击重复创建或把 #12 跳转异常回落成移交失败** | `TC-MOB001-MR-03` |

## 5. 数据、状态、缓存与消息设计

### 5.1 ER 与数据结构视图

适用性：无关系型数据库表或跨服务外键；数据存储分为两处：① 服务端本地单文件 `state.json`（`version: 1`）追加向后兼容可选字段 `manualSteerRequests`；② 原生客户端本地设备设置 `session-dock-device-ui`（`scope: "device"`，`version: 1`）。

```mermaid
erDiagram
    STATE_JSON_V1 ||--o{ MANUAL_STEER_REQUEST : "可选记录最近64条请求幂等状态"
    STATE_JSON_V1 {
        number version "固定保持 1 兼容 personal_core_guard.py"
        object dispatchedChildren "既有字段不动"
        object reportedTurns "既有字段不动"
        object autoSteerRecords "既有可选字段不动"
        number ledgerInitializedAtMs "账本首次建立或重建重置时间戳"
        number oldestRetainedCreatedAtMs "可选，淘汰终态记录单调递增水位线"
        number lastCorruptPrunedAtMs "可选，残缺损坏剔除水位线"
        object manualSteerRequests "新增可选 requestId 到请求记录映射"
    }
    MANUAL_STEER_REQUEST {
        string requestId PK "格式 steer_createdAtMs_hex8plus"
        string hostId "绑定 Host ID"
        string agentId "目标主会话或子会话 ID"
        string parentAgentId "若为子目标记录所属主会话 ID"
        string expectedTurnId "触发时锁定回合 ID"
        string payloadHash "绑定原始载荷哈希"
        string status "reserved_pre_send 或 rejected_pre_send 或 sent 或 unknown_after_send"
        string code "终态业务码"
        boolean executed "sent 为 true，rejected_pre_send 为 false，其余为 null"
        object autoSteer "完整 AutoSteerInfo 快照"
        number createdAtMs "从 requestId 解析的创建毫秒时间戳"
        number updatedAt "更新毫秒时间戳用于终态有界淘汰"
    }
    DEVICE_UI_SETTINGS_V1 {
        string scopedKey PK "encodeURIComponent(hostId):encodeURIComponent(parentAgentId)"
        array dismissedIssueKeysByKey "活跃高危全留豁免淘汰且非活跃上限16"
        boolean blockedExpandedByKey "仅展开态置 true 收起即删上限64 LRU"
    }
```

| 数据对象 / DEC / IMP | 存储变化与兼容方式 | 容量与锁/并发控制 | 存量迁移与异常校验 | 回退限制与恢复验证 | TC |
| --- | --- | --- | --- | --- | --- |
| `PersistedSessionDockState`（`state.json` `version: 1`）/ `DEC-MOB001-session-dock-04` / `IMP-MOB001-session-dock-03` | 在 `server/state.ts` 新增可选字段 `manualSteerRequests?: Record<string, ManualSteerRequestRecord>`、`ledgerEpoch?: string`（建账/重建全新随机 `ep_<hex>`）、`ledgerInitializedAtMs?: number`、`oldestRetainedCreatedAtMs?: number \| null`、`lastCorruptPrunedAtMs?: number \| null`，不修改 `version: 1` 及任何既有字段名/语义 | 严格复用 `server/state.ts:497-547` **`stateWriteQueue` / `updateState`**（`ensureMigratedUnlocked` + `readStateFileUnlocked` + `atomicWriteAndVerifyState` `tmp + chmod 0600 + rename`）；最多保留 `64` 条记录（**仅淘汰最旧终态记录，严禁淘汰 `reserved_pre_send` 在途记录**；全 64 槽在途返回 `LEDGER_FULL_IN_FLIGHT`），每次淘汰单调推进 `oldestRetainedCreatedAtMs = max(oldestRetainedCreatedAtMs ?? 0, evicted.createdAtMs)` | 旧版无 `manualSteerRequests` 的 `state.json` 零迁移读取并在首次建账/重建时全新生成 `ledgerEpoch`（`ep_<hex>`）与 `ledgerInitializedAtMs = now()`；损坏条目单条丢弃并同步更新 `lastCorruptPrunedAtMs = now()`；凡 `embeddedEpoch !== ledgerEpoch`、同毫秒 `createdAtMs <= ledgerInitializedAtMs`、未来超前 `> now() + 5_000` 或 `<= oldestRetainedCreatedAtMs`/`lastCorruptPrunedAtMs` 的未命中键均拒绝为 `REQUEST_ID_EXPIRED_OR_UNKNOWN`（`executed: false`）；**普通 `readState()` 失败返回的空态绝不作为“账本空/未执行”依据** | Batch 2 回滚至 `9beb913` 后，旧写盘器（`server/state.ts:298-305`）写盘会丢弃 `manualSteerRequests` 与 `ledgerEpoch`；再升级重建账本生成全新 `ledgerEpoch`，任何旧代次 `requestId`（含 `0ms` 同毫秒及 `+30s` 未来时钟超前）写请求均被确定性拒绝；`personal_core_guard.py`（`L400-437`）无障碍兼容 `version: 1` | `TC-MOB001-SD-08` |
| `SessionDockDeviceUiSchema`（`scope: "device"`）/ `DEC-MOB001-session-dock-06` / `IMP-MOB001-session-dock-04` | 客户端新增 `session-dock-device-ui` 设置域；**不修改 `sessionDockSettings`（`scope: "host"`），不修改 Web `localStorage` 格式 `session-dock:ui:v1:<agentId>`** | **模块级按设置域单例单写队列**（`inFlightDeviceSave` 互斥 + `pendingFlushAfterInFlight` 卸载交接 + `awaitingReload` 响应式等待 + `250ms` 防抖 + `lastSyncedDeviceRevision`）；`SettingsState.save(): Promise<boolean>` 判失败并最多重试 `2` 次 | 严格区分三条 SDK 分支：① `status === "ready"`（经 `z.preprocess(normalizeDeviceUiPayload, ...)` 归一化保留有效子字段、损坏字段归空，首水合不自动回写）；② `status === "invalid"`（无 `values`：以默认空态渲染、挂载不覆写，仅显式用户变更时以 `settings.revision` 写全新干净文档自愈）；③ `status === "error"`（读盘 I/O 失败，无 `revision`：`ErrorGuard` 永久禁写） | 仅客户端可读写（`index.server.ts` 禁止注册）；回滚时该设置域闲置不读不影响任何功能 | `TC-MOB001-SD-10` |

### 5.2 实现状态与持久恢复

#### 5.2.1 `trigger-steer` 严格保守锁存与 `archive` 锁存状态机

```mermaid
stateDiagram-v2
    state "空闲可发送（idle）" as Idle
    state "发送中（submitting）" as Submitting
    state "结果未知锁定（locked_unknown）" as LockedUnknown
    state "发前业务拒绝保持（rejected_hold）" as RejectedHold
    state "权威确认已生效（confirmed_terminal）" as Confirmed
    [*] --> Idle
    Idle --> Submitting: 用户点击 Steer（生成 steer_createdAtMs_hex）或归档
    Submitting --> Confirmed: 收到 ok=true（sent, executed=true）或正向 archivedAt（Archive）
    Submitting --> RejectedHold: 仅发前复核被拒（rejected_pre_send, executed=false）
    Submitting --> LockedUnknown: 超时、断连、5xx、SEND_IN_PROGRESS、SEND_FAILED（outcome=unknown_after_send）、REQUEST_ID_EXPIRED_OR_UNKNOWN 或 LEDGER_FULL_IN_FLIGHT
    RejectedHold --> Idle: 回合切换、权限清除或条件改善（以新结构化 requestId 发起）
    LockedUnknown --> LockedUnknown: unknown_after_send/reserved_pre_send/UNAUTHORIZED_OR_UNKNOWN/查无记录/旧服务端/失联
    LockedUnknown --> Confirmed: 刷新权威验证通过且命中 status=sent 或观测 archivedAt
    LockedUnknown --> Idle: 仅当 Steer 刷新权威验证通过且明确命中 status=rejected_pre_send（executed=false）
```

#### 5.2.2 Q5 `scope: "device"` 修订号持久恢复状态机（参考 `paseo-multi-repo/client/store/ui-store.ts`）

```mermaid
stateDiagram-v2
    state "启动默认内存空态（Unloaded）" as Unloaded
    state "读盘 I/O 失败禁止覆写（ErrorGuard）" as ErrorGuard
    state "已水合并同步基线（Hydrated）" as Hydrated
    state "防抖待写盘（Debounce250ms）" as Pending
    state "在途写盘中（InFlight）" as InFlight
    state "冲突重试等新快照（ConflictRetry）" as Retry
    state "重试耗尽暂停待新版本（Paused）" as Paused
    [*] --> Unloaded: 初始化空态不阻塞渲染
    Unloaded --> ErrorGuard: status=error（读盘 I/O 失败无 revision，严禁写盘）
    Unloaded --> Hydrated: status=ready（Zod 归一化有效子字段，首水合不回写）或 status=invalid（无 values，空态渲染不自动覆写）
    ErrorGuard --> Hydrated: reload 响应式恢复 ready 或 invalid 后按规则进入安全基线
    Hydrated --> Pending: 用户显式变更（250ms 防抖；invalid 以其 settings.revision 写干净文档自愈）
    Pending --> InFlight: 到期或卸载 flush 走模块级单写队列调 settings.save(doc, rev)
    InFlight --> Hydrated: save 返回 true 且无 pendingFlushAfterInFlight
    InFlight --> Pending: save 返回 true 但卸载或重挂产生新补丁（串行立即补写）
    InFlight --> Retry: save 返回 false（合回 inFlightPatch，调 reload() 置 awaitingReload=true）
    Retry --> Pending: Hook/Store 响应式收到新 SettingsState（携带新 revision）且 retryCount <= 2
    Retry --> Paused: retryCount 超过 2 或新状态仍为 error（内存兜底并轻量提示）
    Paused --> Pending: 新 revision 到达或用户再次显式操作
```

| 状态迁移 / DEC | 对应业务状态 | 原子更新与并发条件 | 崩溃/重复/乱序恢复 | 审计与 TC |
| --- | --- | --- | --- | --- |
| `Unloaded -> ErrorGuard / Hydrated` / `DEC-MOB001-session-dock-06` | `01-prd.md` §5 首次读取失败保护与坏值归一化 | 严格区分三条 SDK 分支（`contracts.d.ts:342-361`）：① `status === "ready"`（经 `normalizeDeviceUiPayload` 归一化，保留有效子字段、损坏字段归空，首水合不自动回写）；② `status === "invalid"`（仅 `error + revision`，无 `values`：以默认空态渲染、挂载不覆写，仅显式变更时以该 `revision` 写全新干净文档自愈）；③ `status === "error"`（读盘 I/O 失败，无 `revision`：`ErrorGuard` 永久禁写） | 处于 `ErrorGuard` 时禁止一切写操作，待 `reload()` 促发响应式新 `SettingsState` 转为 `"ready"` 或 `"invalid"` 后再安全恢复 | `TC-MOB001-SD-10` |
| `Pending -> InFlight -> Hydrated` / `DEC-MOB001-session-dock-06` | `GOAL-04` 原生偏好成功落盘与跨卸载重挂交接 | **模块级按设置域单例单写队列**（`inFlightDeviceSave` 互斥 + `lastSyncedDeviceRevision` + `awaitingReload`）；以 `await settings.save(nextDoc, rev)` 返回 `boolean` 判成败（绝不依赖 `try/catch`）；128 会话淘汰**豁免含活跃高危键的会话** | 组件卸载 `flush()` 若遇 `inFlightDeviceSave === true`，置 `pendingFlushAfterInFlight = true`；**同设置域重新挂载时直接接管同一模块级在途队列**，严禁并发第二个 `save()`；`save()` 返回 `false` 后调 `await settings.reload()`（`Promise<void>`）并置 `awaitingReload = true`（严禁消费旧闭包 `revision`），待响应式收到新 `SettingsState` 携带新 `revision` 后合并补丁重放；OS 强杀恢复上次成功版本且 Sheet 收起 | `TC-MOB001-SD-10` |
| `Pending -> Hydrated`（Web 端分支） | `01-prd.md` Q5 Web 共用策略 | `Platform.OS === "web"` 短路不挂载 `NativeDeviceUiStoreSync` | `dismissedIssueKeys` 同步写 `localStorage`（`session-dock:ui:v1:<agentId>`），`blockedExpandedByParent` 沿用内存 `Map`（宽窄往返连续，冷重启清空） | `TC-MOB001-SD-11` |

#### 5.2.3 Web 宽窄切换“纯载体清理”与 `S1-A` 一体化滚动 Sheet 布局设计

1. **`client/web.ts` 纯载体清理 vs 会话销毁**：
   - 维护模块级 `carrierMountEpochByParent = new Map<string, number>()`（及全局递增函数 `bumpCarrierMountEpoch(agentId?: string)`）。
   - `detachSubagentDockCarrier(platform, agentId?)`：在 `web + !compact` 切入 `web + compact` 时调用。执行顺序：① 递增 `carrierMountEpoch`；② 调用 `clearPendingMountFrame(agentId)` 同步取消 `pendingMountFrames`（`cancelAnimationFrame`）、`pendingRetryTimers`（`clearTimeout`）、`pendingSlotObserverTimers`（`clearTimeout`）与 `pendingSlotObservers`（`observer.disconnect()`），并清除 `latestRetryOptionsByParent`；③ 调用 `disconnectDockObserver(agentId)` 解除 `ResizeObserver`；④ 移除 `.sd-card` DOM 节点与 `mountedCardsByParent`；**⑤ 绝对不触碰 `blockedExpandedByParent` 与 Web `localStorage` `manualState`**。
   - `unmountSubagentDock(platform, agentId?, { purgeSessionState })`：先调用 `detachSubagentDockCarrier(platform, agentId)`；仅当 `purgeSessionState === true` 时才删除 `blockedExpandedByParent` 对应条目（归档或移除父会话时传入 `{ purgeSessionState: true }`）。
   - `syncSubagentDock(options, allowRetry)`：入口校验 `hasWebDom(options) && !options.compact`（未满足直接返回）；每次发起延迟等待时捕获当前 `epoch = getCarrierMountEpoch(parentId)`，rAF / 定时器 / `MutationObserver` 回调触发时先校验 `!isLatestCompact(parentId) && epoch === getCarrierMountEpoch(parentId)`，不匹配立即静默丢弃。
2. **`NativeSessionDockSheet`（`S1-A` 一体化滚动 Sheet）结构**：
   - 外层容器：`web + compact` 渲染 `<View accessibilityRole="dialog" accessibilityLabel="会话监控面板" ...>`（Web 端映射 `role="dialog"`、`aria-modal="true"`，绑定 `onKeyDown` 处理 `Escape` 调用 `props.close()`；挂载 `useEffect` 在 `hasWebDom` 下保存打开前 `document.activeElement` 并聚焦标题/关闭按钮，卸载时若保存节点 `isConnected` 则 `focus()` 尽力回落）。
   - **顶栏（10 项，固定或置于 ScrollView 顶部紧凑两行布局，零重叠）**：① 主+子聚合状态灯、② 子 Agent 计数徽标、③ 主会话本轮/总耗时、④ Token 用量摘要、⑤ 高危告警数徽标、⑥ 自动纠偏次数徽标、⑦ 主会话手动 Steer 按钮（接入模块级 `steer-lock-store.ts`）、⑧ 刷新摘要按钮（30s 节流提示）、⑨ 关闭按钮（调 `props.close()`，`minWidth: 36, minHeight: 36`）、⑩ HUD 标题（主会话标题 / 上下文标题，`accessibilityRole="header"`）。
   - **主 HUD 区（6 项）**：① 实时规则告警行（`liveIssues` / `evalError`，每条支持「忽略」写入偏好）、② 异常子 Agent 汇总行、③ 目标 `goal`、④ 进度 + Todo `progress`、⑤ `AI 复核`（`reviewFindings`）、⑥ 经 `normalizeBlockedText` 清洗的真实阻塞可折叠条（按 `${hostId}:${parentAgentId}` 读写记忆，全长完整展示且收起即删）。无摘要/加载中/刷新失败分别渲染对应反馈与「刷新重试」按钮。
   - **排序子列表（12 项）**：由单层 `ScrollView`（`showsVerticalScrollIndicator={true}`）承载；当 `subagents.length > 3` 或超过可视高度时，列表顶部/中部显式渲染滚动引导文案「`共 ${subagents.length} 个子 Agent · 上下滑动查看更多`」；`subagents.length === 0` 渲染明确空态「当前主会话暂无直属子 Agent」。每行完整承接 `getSubagentDockList` 排序、状态灯+右侧胶囊、行内告警徽标、去前缀模型名、思考档位、`· 摘要中` 轻标、Token 分项、第 3 行任务摘要/阻塞、点击跳转 `SubagentOpenScreen`（透传 `parentAgentId`）、行内 Steer（接模块级锁）、归档按钮（带跨重进保守锁）。所有纯图标按钮含中文 `accessibilityLabel`、`accessibilityRole="button"` 且最小命中区 `>= 36` CSS px / RN dp。

## 6. 消费者 / 提供方兼容矩阵

| CONTRACT | 消费者版本 / 提供方版本 | 组合行为与边界 | 必须保持的 AC | 验证方法 / TC | 当前证据状态及限制 | 不兼容时的处置 |
| --- | --- | --- | --- | --- | --- | --- |
| `CONTRACT-MOB001-shared-01` | 两插件新版 Client / 宿主 `0.17.5`、`0.18.1` 及无 DOM 宿主 | `isMobileOrCompact(layout)` 与 `hasWebDom(layout)` 正交运行；`layout` 缺失时保守返回 `isMobileOrCompact=true`、`hasWebDom=false` | `AC-MOB001-shared-01`, `AC-MOB001-session-dock-01` | `(platform, compact, hasDom)` 矩阵单测 + Web 宽窄切换 E2E | `静态核查`（`contracts.d.ts:20-23` 确认字段） | 缺 `layout` 严禁触碰 DOM 或挂载 `.sd-card` |
| `CONTRACT-MOB001-multi-repo-01` | 旧宿主（`<0.18.1`，无 `dismiss`） / 新 `paseo-multi-repo` | `dismiss` 为 `undefined`，`navigateAndDismiss` 执行目标动作后安全跳过 `dismiss?.()` 不报错；`web + !compact` 0 次调用 | `AC-MOB001-multi-repo-01` | 单测注入 `dismiss: undefined` 与 `web + !compact` 0 次断言 | `未验证`（待 Gate 4 编写并实跑单测） | 用户通过宿主顶部「X」或系统返回键关闭抽屉 |
| `CONTRACT-MOB001-multi-repo-02` | `MultiRepoSidebar` / #6/#7、#8 双落点（`L2257`/`L2307`）、#12 三路径 | 创建或升级落盘后解除重提入口并刷新列表；后置 `openAgent`/`openWorkspace` 抛错走独立 `try/catch`（0 次 `dismiss` + toast）；#12 保留 `handoff.status === "failed"` 部分成功视图 | `AC-MOB001-multi-repo-01` | 注入 `openAgent`/`openWorkspace` 抛错桩 + 部分成功视图单测 | `静态核查`（`upgrade-to-multi-repo-model.ts:954-1020`、`MultiRepoSidebar.tsx:2257-2350`） | 保持侧栏抽屉可见，用户在刷新后列表中手动进入 |
| `CONTRACT-MOB001-multi-repo-03` | 新 `paseo-multi-repo` / 宿主 `0.18.1`（含 `layout.compact`） | `android`/`ios`/`web + compact` 两头部组件返回 `null`；`web + !compact` 完整沿用 `hostHeaderNavCollapsed` | `AC-MOB001-multi-repo-02`, `AC-MOB001-shared-01` | 组件单测 + 窄宽 E2E 往返切换 | `静态核查`（`contracts.d.ts:70-82` 确认 `layout` 存在；运行时待 Gate 4 E2E） | 若旧宿主未注入 `layout`，`isMobileOrCompact(undefined)` 保守隐藏重复头部入口 |
| `CONTRACT-MOB001-multi-repo-04` | `MultiRepoSidebar` 方案 A 行尾与 `ActionMenu` / `diff-model.ts` 只回归 | `isMobileOrCompact` 下 4 组件 5 处常显 `+`/`···` 且会话走 `ActionMenu`；`compact` 下 `canOpenWorkspaceChangesPanel(true)` 隐藏 Diff 菜单；`web + !compact` 保留 `hovered` | `AC-MOB001-multi-repo-03`, `AC-MOB001-shared-01` | 组件/DOM 几何尺寸与焦点回落单测 + `390×844` E2E | `静态核查`（`MultiRepoSidebar.tsx:210-231` & `diff-model.ts:376-378`） | 菜单关闭失效时保底允许点击遮罩与返回键退出 |
| `CONTRACT-MOB001-session-dock-01` | `session-dock/index.client.tsx` / `client/web.ts` | `web + !compact` 切入 `web + compact` 时 `detachSubagentDockCarrier` 取消全部 rAF/定时器/`MutationObserver` 并递增 `carrierMountEpoch`，保留 `blockedExpandedByParent` 与 `localStorage` | `AC-MOB001-shared-01`, `AC-MOB001-session-dock-01` | fake DOM/rAF 竞态压栈切窄单测 + 宽窄 E2E | `静态核查`（`web.ts:1461,1736,1764`） | 任一未匹配代次回调立即静默丢弃 |
| `CONTRACT-MOB001-session-dock-02` | `session-dock/index.client.tsx` / `NativeSessionDockSheet`（`0.18.1` `popover`） | `isMobileOrCompact` 点击胶囊挂载 `S1-A` 浮层，全周期 0 自动弹窗；插件侧实现 `role="dialog"` / 初始焦点 / `Escape` / 尽力回落 | `AC-MOB001-session-dock-01,03,06` | Sheet 10/6/12 项与 `>3` 滚动引导单测 + `390×844` E2E（核实 `UNK-MOB001-01`） | `静态核查`（`UNK-MOB001-01` 待 Gate 4 E2E） | 若外层宿主 Popover 拦截 `Escape` 或提前卸载触发节点，按宿主边界记录并保留关闭按钮 |
| `CONTRACT-MOB001-session-dock-03` | 新 `session-dock` / 旧宿主（缺 `navigation.openAgent`）或失联 Host | `SubagentOpenScreen` 5 态分流（对齐 `01:256`）：① `missing_navigation`、② `navigation_error`、③ `empty_agent_id`、④ `confirmed_archived_or_missing`、⑤ `status_query_unknown`；`handle.current() === null` 时先 `await handle.refresh()` 再判读，且递增 `querySeq` + 单飞守卫防同页重试乱序 | `AC-MOB001-session-dock-02,04,06` | `PaseoAgentHandle` 5 态 mock 单测 + `querySeq` 反序回包单测 + 无障碍/焦点单测 | `静态核查`（`@getpaseo/client` `index.d.ts:326-393`；`contracts.d.ts:27`） | 缺 `navigation` 或 `parentAgentId` 时展示 ID 与返回主会话操作指引，不崩溃 |
| `CONTRACT-MOB001-session-dock-04` | 旧客户端（无 `requestId`） / 新 `session-dock` 服务端 | 服务端见 `input.requestId === undefined` 跳过账本去重直接执行既有逻辑，返回不破旧 Schema | `AC-MOB001-shared-01`, `AC-MOB001-session-dock-06` | 服务端 RPC 兼容单测 | `未验证`（待 Gate 4 实现后验证） | 无破坏 |
| `CONTRACT-MOB001-session-dock-04` | 新客户端（带 `requestId`） / 未升级旧 `session-dock` 服务端 | 旧服务端忽略未知字段且不返回 `supportsRequestLedger: true`；新客户端检测到 `supportsRequestLedger !== true` 时超时尚未确认一律按 `unknown` 保守锁存，绝不自动重发；升级后服务端强制校验结构化 `steer_<createdAtMs>_<hex>` 与水位、拒写 `REQUEST_ID_EXPIRED_OR_UNKNOWN`/`LEDGER_FULL_IN_FLIGHT` 并用 Host 快照 + `dispatchedChildren` 授权验证 | `AC-MOB001-session-dock-06` | 模拟旧服务端 + 直接向写 RPC 重投淘汰键 + 64 槽全在途满额 + 自报 `parentAgentId` 越权回查单测 | `未验证` | 保持模块级 `locked_unknown`，禁止同键或换新键重发 |
| `CONTRACT-MOB001-session-dock-04`（存储与 Python 护栏兼容） | 仓外 `personal_core_guard.py` / 新服务端写出的 `state.json` | 新服务端维持 `version: 1` 及 `dispatchedChildren`/`reportedTurns`/`autoSteerRecords` 结构；新字段 `manualSteerRequests`/`ledgerInitializedAtMs`/`oldestRetainedCreatedAtMs`/`lastCorruptPrunedAtMs` 均为可选顶层字段 | `AC-MOB001-shared-01` | `tests/*.test.ts` 旧格式向量 + 独立执行 `python3 -m unittest session-dock/tests/test_personal_core_guard.py` | `静态核查`（可读 guard SHA-256 `c0707b1eb57eec0f01f76fcd52285c8224af2cdd7728981920e7281d74f92295`，`L400-437` 按 `dispatchedChildren` 读取） | 外部脚本缺失时显式记 `未测/外部脚本缺失`；若发现字段冲突立即回滚服务端包 |
| `CONTRACT-MOB001-session-dock-05` | 新 `session-dock` 客户端 / 宿主 `agents.ref(id).archive()` | 超时/失联后写 `pendingArchiveTargetsByKey`（+ Web `sessionStorage`）；刷新仅观测正向 `archivedAt != null` 解锁为 `confirmed_archived` | `AC-MOB001-session-dock-06` | 归档超时 + 列表缺席 + `refresh()===null` + 跨重进持续锁存单测 | `静态核查`（`UNK-MOB001-05` 外部宿主归档边界） | 始终保持锁存禁止重复调用 `archive()`，Host 失联禁用全部写按钮 |
| `CONTRACT-MOB001-session-dock-06` | 新 `session-dock` 客户端 / 宿主 `AsyncStorage`（`android`/`ios`）与 Web `localStorage` | 原生走 `scope: "device"`（区分 `ready`/`invalid`/`error` 三分支 + `awaitingReload` 响应式新 `revision` + 模块级跨重挂单写队列 + 活跃高危豁免淘汰）；Web 与桌面宽屏共用 `localStorage` + 内存态 | `AC-MOB001-session-dock-05`, `AC-MOB001-shared-01` | 10+ 类异常/三分支/响应式 `reload()`/跨重挂接管/活跃高危豁免单测 + Web 宽窄往返 + 真机冷重启 | `静态核查`（`UNK-MOB001-06` 待 Gate 4 模拟与真机闭环） | `status === "error"` 禁覆写磁盘，`invalid` 仅显式变更自愈，写失败内存兜底并轻量提示 |

## 7. 发布、回滚与 Contract 阶段

### 7.1 从真实依赖推导顺序

```mermaid
flowchart LR
    G["前置门禁：Gate 3 & Gate 4 批准 + @2x 样例图确认"] --> B1["Batch 1：paseo-multi-repo（纯客户端单插件包）"]
    B1 --> B1V["Batch 1 独立验收：npm run typecheck/test + Web E2E + Electron + Android 真机 + 独立 CR"]
    B1V -->|"Batch 1 交付完成"| B2["Batch 2：session-dock 单插件包同步更新（Server 幂等账本与 Client Sheet/持久化随同包同步加载）"]
    B2 --> B2V["Batch 2 独立验收：npm run typecheck/test + 独立 Python guard + Web E2E + Electron + Android 真机 + 独立 CR"]
    B2V -->|"满足全部 AC 退出条件"| DONE["MOB-001 双批交付闭环"]
    B1V -->|"Batch 1 异常"| RB1["Batch 1 独立回滚：回退 paseo-multi-repo 至基线 9beb913 并 reload"]
    B2V -->|"Batch 2 异常"| RB2["Batch 2 独立回滚：停写并待全部在途 Steer 落定终态后将 session-dock 单包回退至 9beb913 并 reload，保留 Batch 1"]
```

| 依赖边 / CONTRACT/DEC | 先决能力与兼容证据 | 实际部署包与加载顺序 | 回退顺序与混合/再升级安全条件 | 验证与阻塞条件 |
| --- | --- | --- | --- | --- |
| `DEC-MOB001-shared-02`（Batch 1 → Batch 2） | Gate 1–4 批准 + 方案 A & `S1-A` `@2x` 确认 | 先完整交付 **Batch 1（`paseo-multi-repo`）**；Batch 1 通过 QA 与独立 CR 后再推进 **Batch 2（`session-dock`）** | Batch 2 发生任何阻塞或回滚**绝不回退已上线的 Batch 1 `paseo-multi-repo`** | 核对拆票阻塞边与 QA/CR 归档时间顺序 |
| `CONTRACT-MOB001-session-dock-04`（Batch 2 `session-dock` 单插件包同步加载与回滚） | `state.json` `version: 1` 向后兼容、旧客户端不传 `requestId` 兼容、`supportsRequestLedger` 能力声明 | **`session-dock` 为单插件包同步加载**（`index.server.ts` 与 `index.client.tsx` 同属 `session-dock` 目录，执行 `paseo plugin reload session-dock` 或重启宿主同步切换同一版本）；若存在跨端混合连接场景（如多端连接旧服务端），新客户端见 `supportsRequestLedger !== true` 自动按 `unknown` 保守锁存 | **硬停写回滚门禁与极端重启交接**：① **停写后必须等待权威账本（`state.json` `manualSteerRequests`）中所有 `reserved_pre_send` 在途 Steer 均落定终态、确认权威账本无任何残留在途项后，才允许执行整包回滚（严禁凭延迟时间线替代权威账本放行或带未决在途项结束切换）**；② **单步直接将 `session-dock` 插件包整包回退至基线 `9beb913` 并执行 `paseo plugin reload session-dock`**（保留 Batch 1 `paseo-multi-repo` 版本不变）；③ **极端场景（宿主非预期重启或回滚期间旧写盘器 `server/state.ts:298-305` 清除 `manualSteerRequests` 且客户端模块锁重建）**：再升级时服务端全新生成随机 `ledgerEpoch` 并重置 `ledgerInitializedAtMs`，任何旧代次 `requestId`（含同毫秒 `0ms` 与 `+30s` 未来时钟超前）写请求均被确定性拒绝（`REQUEST_ID_EXPIRED_OR_UNKNOWN`）；当客户端进程重建后不再持有旧内存锁、用户换新键发起 Steer 时，服务端仍强制执行既有权限等待/回合号/冷却期核验（明确声明跨进程极端重建后客户端不再持有旧锁属内存锁既定边界） | `session-dock` `npm run typecheck && npm test` + 独立执行 `python3 -m unittest session-dock/tests/test_personal_core_guard.py` |
| `CONTRACT-MOB001-session-dock-06`（`scope: "device"` 仅客户端） | `index.server.ts` 零注册 `sessionDockDeviceUiSettings` | 随 `session-dock` 单插件包同步加载，服务端零变更 | 回滚至 `9beb913` 后客户端停止读取 `session-dock-device-ui`，不触及桌面 `localStorage` | `tests` 验证 `index.server.ts` 不含设备级设置 |

### 7.2 分阶段执行与恢复方案

| 阶段 | 版本/包/来源 | 前置证据与操作计划 | 观察指标、窗口和判定 | 失败后的恢复 / 负责人 | 需授权动作及对应授权 |
| --- | --- | --- | --- | --- | --- |
| Batch 1（Expand & 交付 `paseo-multi-repo`） | `feat/mobile-compat-mr-sd` 基于 `9beb913` 的 Batch 1 提交 | 1. 隔离 worktree 安装依赖后跑 `cd paseo-multi-repo && npm run typecheck && npm test`；2. 跑桌面 Web Playwright（含 `1280×800` ↔ `390×844`）与 Electron 独立核验；3. 交付后按 `MEMORY.md` 执行 `paseo plugin reload paseo-multi-repo && paseo plugin ls`；4. Android 真机验证 11/12 类 `dismiss`、单工具栏与方案 A 行尾 | 11/12 类 `dismiss` 覆盖率 100%；重复主建区入口 = 0；触控热区 >= 36px、溢出 = 0px；桌面宽屏 0 回归 | 若真机或 E2E 出现阻塞缺陷，在未合并前直接切回 `9beb913` 版本并执行 `paseo plugin reload paseo-multi-repo` 恢复桌面/旧行为 / `fe` | 合并主干/push/真实插件重载需用户或对应阶段授权 |
| Batch 2（Expand & 交付 `session-dock`） | `feat/mobile-compat-mr-sd` Batch 1 完成后的 Batch 2 提交 | 1. 核对 Batch 1 QA & CR 已闭环；2. `cd session-dock && npm run typecheck && npm test`（覆盖 `tests/*.test.ts` 与旧 `state.json` 向量）；3. **独立 Python 护栏验收**：`python3 -m unittest session-dock/tests/test_personal_core_guard.py`（依据 `session-dock/package.json:18-19`，`npm test` 不执行 Python 用例；若执行环境缺仓外 `/Users/didi/.gemini/config/plugins/personal-core/scripts/personal_core_guard.py`，本项必须显式记为 `未测/外部脚本缺失`）；4. 跑桌面 Web Playwright（含 `390×844` `UNK-MOB001-01` 实测、宽窄切载体旧任务压栈验证）与 Electron 独立核验；5. `paseo plugin reload session-dock && paseo plugin ls` + Android 真机验证 `S1-A` 0 自动弹窗、5 态跳转、4 态 Steer/归档锁与 `deviceUiSettings` 冷重启 | 0 自动弹窗；0 首帧竞态崩溃；桌面宽屏 0 回归；Steer/归档异常下 `0` 重复写副作用；原生偏好跨重启 100% 保留；Python guard `PASS`（或如实记录 `未测/外部脚本缺失`） | **硬停写门禁**：停写并确认权威账本（`state.json` `manualSteerRequests`）中不存在任何 `reserved_pre_send` 在途 Steer（严禁凭延迟时间线替代权威账本放行）后，方可将 `session-dock` 单包回退至 `9beb913` 并 `paseo plugin reload session-dock`；`state.json` 维持 `version: 1` 零迁移回退，已部署 Batch 1 保持在线不受影响 / `fe` & `rd` | 同上 |
| Contract（收尾观察） | 双批稳定运行后 | 确认 `UNK-MOB001-01`、`UNK-MOB001-02`、`UNK-MOB001-04` 实测记录完整落盘 | 所有 `AC-MOB001-*` 均闭环或有明确核验记录 | 本期无废弃旧字段需删（向后兼容保留 `state.json v1` 与 `requestId` 可选兼容） / `led` | 归档与合入由用户授权 |

## 8. 测试接缝与可观测性

| 服务 / DEC/RISK | 既有可控接缝及证据 | 04 拟采用的测试桩与接缝 | 能测 / 不能测边界 | trace/日志与脱敏 | 没有接缝时的处置 |
| --- | --- | --- | --- | --- | --- |
| `paseo-multi-repo` / `DEC-MOB001-multi-repo-01..04` | `MultiRepoSidebar` 接受外部注入 `dismiss`、`layout`、`navigation`、`paseo`；`ActionMenu` & `CreateSessionModal` & `UpgradeToMultiRepoModal` 可由 React 测试树与 `upgrade-to-multi-repo-model.ts` 直接触发；`tests/e2e` 真实浏览器入口 | Mock `dismiss` 间谍函数断言 `1` vs `0`（含 #1/#2 单一所有者与 `web + !compact` 0 次）；注入 `openAgent`/`openWorkspace` 抛错桩测 #6/#7、#8 双落点（`L2257`/`L2307`）与 #12 三条路径（含 `handoff.status === "failed"` 部分成功）；`390×844` 布局 DOM 几何尺寸/重叠/溢出断言；桌面 Web Playwright + Electron 独立核验 | 单测/Web E2E 能测除 Android 宿主顶部「X」外全部逻辑；不能在无真机时断言 Android 原生 Drawer 手势与顶栏微距（`UNK-MOB001-02`） | 失败 toast 仅提示业务原因，不暴露内部凭据 | 已全部具备 props/DOM 接缝，无需暗加生产开关 |
| `session-dock` 跨端载体与 `S1-A` Sheet / `DEC-MOB001-session-dock-01,02` | `client/web.ts` 允许通过 `layout.platform`、`layout.compact` 与 fake DOM/rAF/MutationObserver 驱动 `syncSubagentDock` 与 `detachSubagentDockCarrier` | 1. 构造 `typeof document === "undefined"` 且 `Platform.OS = "android"` 并发同步 `startAgentSync()` 测首帧竞态；2. 宽屏安排待挂载 rAF/定时器/插槽 Observer 后立刻切入 `compact: true` 再触发旧插槽出现，断言 0 重建 `.sd-card` 且多父会话 `blockedExpandedByParent` 与 Web `manualState` 留存；3. `390×844` Paseo `0.18.1` 真实浏览器实测 `UNK-MOB001-01` Popover 焦点与 `Escape` | 单测能精确定位代次守卫与 rAF 竞态；宿主 `0.18.1` 外层 Popover 包装层实际行为必须由 Gate 4 `390×844` 真浏览器 E2E 实测，严禁以单测冒充 | 沿用 `console.warn` / 节点标记 `[data-session-dock-parent]` | 无需额外测试开关；`UNK-MOB001-01` 若宿主阻断外层焦点由 Gate 4 如实阻塞或申请豁免 |
| `session-dock` `SubagentOpenScreen` & `trigger-steer` & `archive` / `DEC-MOB001-session-dock-03..05` | `client.rpc` 与 `PaseoAgentHandle.current()/refresh()` 可注入延迟/超时/断连/错误桩；`server/auto-steer.ts` 支持注入 `store`、`now` 与 mock `handle.send`；`server/state.ts` 支持 `customBaseDir` 临时目录 | 1. 5 态异常桩测 `SubagentOpenScreen`（对齐 `01:256` 顺序与稳定枚举名；**`handle.current() === null` 先 `await handle.refresh()` 命中活跃快照正常跳转**、仅 `refresh()` 异常或刷新后仍无快照才入 `status_query_unknown`；同页点击「重试检查/跳转」递增 `querySeq` + 单飞守卫模拟**首次 `refresh()` 反序迟到回包**不覆盖状态且不重复调用 `navigation.openAgent()`；跨 Host 与分端无障碍）；2. Steer 原子账本与权威鉴权全量用例（**① 直接向 `trigger-steer` 写 RPC 重投已淘汰 `requestId` 断言返回 `REQUEST_ID_EXPIRED_OR_UNKNOWN` (`executed: false`) 且 `handle.send()` 调用次数 `=== 1`；② 64 条全 `reserved_pre_send` 满额拒绝返回 `LEDGER_FULL_IN_FLIGHT` (`executed: false`, `handle.send()` 0 次) 且不淘汰在途槽位；③ **丢账本/重建后直接重投旧代次键（覆盖同毫秒 `0ms` 与客户端时钟超前 `+30s` 样本）、`createdAtMs <= ledgerInitializedAtMs`、未来超前 `> serverNowMs + 5_000`、UUIDv4 非结构化键及损坏剔除键均拒写为 `REQUEST_ID_EXPIRED_OR_UNKNOWN` (`executed: false`) 且新增 `handle.send()` 调用次数 `=== 0`**；④ 客户端自报 `parentAgentId === record.parentAgentId` 但缺 Host 权威快照与 `dispatchedChildren` 归属时返回 `UNAUTHORIZED_OR_UNKNOWN`；⑤ 客户端锁因进程重建消失后换新 `requestId` 提交仍受服务端权限/回合/冷却期核验约束**；⑥ `executed`/`outcome` 与 4 类反例 + 独立 Python `test_personal_core_guard.py`）；3. 归档超时后注入分页缺席、`refresh()` 返回 `null`、单次活跃快照、手动重载重进无 `archivedAt`、Host 失联与正向 `archivedAt` 确认 | 宿主内部 `agents.ref(id).archive()` 真实幂等实现不可控（`UNK-MOB001-05`），通过保守锁存状态机将外部未知风险收敛至 0 误重发；跨进程重建后客户端模块锁清零属内存锁既定边界 | 沿用 `auto-steer.ts:942` `redactSecrets(errorText(error))`，所有 RPC 错误消息与审计日志禁止泄漏 token/cookie/密钥 | 外部 Python 脚本缺失时如实记 `未测/外部脚本缺失` |
| `session-dock` Q5 `scope: "device"` / `DEC-MOB001-session-dock-06` | 参照 `paseo-multi-repo/tests/device-ui-store-sync.test.ts` 注入可控 `SettingsState`（支持模拟 `loading`、`ready`、`error`、`invalid`（仅 `error + revision`，无 `values`）、根 `null`/非数组/`false` 坏载荷、`save(): Promise<boolean>` 返回 `false`、`saveError`、修订冲突 `revision`、`reload(): Promise<void>` 响应式新快照、卸载后同设置域重挂、`inFlightDeviceSave` 在途 + 晚到补丁、强杀丢弃未 flush 定时器） | 11 类验证：① 防抖 `250ms` 成功落盘后冷重启；② 在途未完成强杀或 `save()` 返回 `false`；③ 首次读 `status === "error"`（`ErrorGuard`）不覆写磁盘；④ `status === "ready"` 经 Zod `z.preprocess` 归一化坏载荷保留有效字段并自愈；⑤ **`status === "invalid"`（无 `values`）空态渲染不自动覆写，仅显式用户变更以 `settings.revision` 写干净文档自愈**；⑥ **`reload(): Promise<void>` 置 `awaitingReload = true` 不消费旧闭包 `revision`，待 Hook/Store 响应式收到新 `SettingsState` 后合并补丁重试**；⑦ **卸载在途期间同设置域重挂共享同一模块级单写队列不并发双写**；⑧ `hostId + parentAgentId` 多 Host 隔离；⑨ 非活跃 16 & **活跃高危键豁免 128 会话淘汰** & 阻塞 64 LRU；⑩ `index.server.ts` 零注册断言；⑪ Web 端同会话宽窄切换与冷重启差异 | 高保真单测验证修订号状态机全分支；真实 Android `AsyncStorage` 持久化需 Batch 2 真机冷重启补证（`UNK-MOB001-06`） | 同步失败仅轻量非阻断提示，不打印完整设置值到控制台 | 无 |

## 9. Gate 3 与评审记录

- [x] `01-prd.md`（`v0.4`）与 `02-impact-analysis.md`（`v0.4`）的全部 `REQ`/`AC` 与 `IMP`/`RISK`（含 `IMP-MOB001-multi-repo-04`）均已映射到精确 `CONTRACT-MOB001-*` 与 `DEC-MOB001-*`（无悬空或遗漏项）。
- [x] 近似 C4 视图（组件视图 B 仅展开客户端容器并将服务端 RPC 标为外部依赖）、运行时正常路径与超时/失败/补偿路径与 `CONTRACT` 严格一致；7 项核心技术设计全部基于 `9beb913` 真实源码与 `@getpaseo/plugin`/`@getpaseo/client` 真实类型闭环落案。
- [x] DTO、Zod Schema（含 `z.preprocess` 坏载荷归一化与完整候选 JSON 示例）、错误码、§4.3 超时/代次/重试预算、版本兼容（含 `state.json` `version: 1` 与独立 Python `test_personal_core_guard.py` 验收项）、§6 全 11 项 CONTRACT 兼容矩阵及硬停写单包回滚安全条件完整。
- [x] 独立 `cr`（Codex）经 `v0.1`→`v0.2`→`v0.3` 确认关闭 SP-02/03/04/05、ST-01/03（6/9），`led` 已逐条核验闭合最后 3 项收口（SP-01 `ledgerEpoch` 确定性代次与时钟偏移隔离、ST-02 权威账本无残留 `reserved_pre_send` 硬门禁、ST-04 时序图拒写分支对齐 `locked_unknown`，升级 `v0.4`），Gate 3 正式置为 `Approved` 并移交独立 `qa` 编写 `04-test-plan.md`（Gate 4）。

| 评审版本 / 01/02基线 | 作者 | 评审人/独立性 | led核验 / 必要用户决策 | 日期 | 结论及处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v0.1` / `01-prd.md v0.4` + `02-impact-analysis.md v0.4` @ `9beb913` | `fe` | `cr`（非作者独立只读评审，报告 `/tmp/opencode/mob001-gate3-cr-v0.1.md`） | 用户已于 `2026-12-02` 确认方案 A 与 `S1-A` | `2026-12-02` | `CHANGES_REQUESTED`：P0 1 项（SP-01）、P1 6 项（SP-02..05、ST-01..02）、P2 2 项（ST-03..04） | `v0.1` SHA-256 `96ccb2a15ebf14fb3355ec546fabe6a9eadb564cba1c4cb2d917e659230275e5` |
| `v0.2` / `01-prd.md v0.4`（SHA `4e5c04f3...` / 基线 `44ebd864...`）+ `02-impact-analysis.md v0.4`（SHA `0eafcb0c...`）@ `9beb913` | `fe` | `cr`（非作者独立只读增量复审，报告 `/tmp/opencode/mob001-gate3-cr-v0.2.md`） | 沿用 `2026-12-02` 方案 A 与 `S1-A` 确认 | `2026-12-02` | `CHANGES_REQUESTED`：SP-03、ST-01、ST-03 已关闭；余 1 项 P0（SP-01）、4 项 P1（SP-02、SP-04、SP-05、ST-02）与 1 项 P2（ST-04） | `v0.2` SHA-256 `7156283bf149a1a75788102c7a9bf1ce6bc68cc12c6edea0433228d979e89d6b` |
| `v0.3` / `01-prd.md v0.4` + `02-impact-analysis.md v0.4` @ `9beb913` | `fe` | `cr`（非作者独立只读定向复核，报告 `/tmp/opencode/mob001-gate3-cr-v0.3-targeted.md`） | 已收口余 3 项至 `v0.4` | `2026-12-02` | `CHANGES_REQUESTED`：SP-02、SP-04、SP-05 关闭（累计 6/9 项由 CR 确认关闭），仅余 SP-01 代次/时钟偏移、ST-02 权威账本硬门禁与 ST-04 时序图分支 | `v0.3` SHA-256 `dba00d531242c3a517b51e3d6ef6bfe9c6ec8a2635adf3f75c29cd25e7919a74` |
| `v0.4` / `01-prd.md v0.4` + `02-impact-analysis.md v0.4` @ `9beb913` | `led`（3 处最小 review 收口） | `cr` 累计确认关闭 6/9 项 + `led` 逐条核验闭环 SP-01/ST-02/ST-04 末 3 项 | `led` 已核验放行 | `2026-12-02` | `Approved`：全部 P0/P1/P2 闭环，正式移交独立 `qa` 撰写 Gate 4 `04-test-plan.md` | `Approved v0.4 @ 9beb913` |
