# 01 · 产品需求文档：`paseo-multi-repo` 与 `session-dock` 移动端（Android/iOS/紧凑屏）兼容升级

> 先读 [使用与来源索引](README.md) 的落点、状态、ID 和门禁约定。本文回答业务“为什么、为谁、做到什么”，实现边界、协议和部署设计分别进入后续 Gate 2/3/4 文档。参考 S01（ISO/IEC/IEEE 29148:2018）的公开需求工程范围作团队适配，不宣称为官方 PRD 模板或全面符合标准。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `MOB-001` / 本地规格目录 `docs/specs/mobile-android-compat/`（无外部 Tracker ID） |
| 文档视角 / 归属服务 | 双插件协同总纲（同仓独立拆批：`multi-repo` 对应 `paseo-multi-repo`，`session-dock` 对应 `session-dock`，公共原则归 `shared`） |
| 文档 ID / 模板修订 | `PRD-MOB-001` / `v2.0` |
| 源码基线提交 | `9beb913d864e62d2b71ded1f98b29e5d3a367a60`（隔离 worktree 分支 `feat/mobile-compat-mr-sd`；注：本地主仓 `main` 已前移，本隔离 worktree 固定于 `9beb913`） |
| 文档版本 / 内容指纹 | `v0.4` / 落盘后由 `shasum -a 256` 核算并于评审记录/交付汇报固定（不在正文内制造自指循环） |
| 文档状态 | `Approved`（已通过 `cr` 闭环、`qa` 可测性审查 `PASS` 与用户 `2026-12-02` 正式批准 `v0.4` 及选定 `session-dock` 方案 `S1-A` 一体化滚动 Sheet） |
| 作者 / 责任人 | `easy`（起草至 `v0.3`）、`led`（`v0.4` T03 最小收口与总控） |
| 贡献人 / 各服务设计人 | `paseo-multi-repo`（Batch 1）与 `session-dock`（Batch 2）后续由 `fe`、`rd`、`qa` 分别承接设计 |
| 独立评审人 / led 核验人 | `cr`（已独立核验关闭 8/9 项 P1）、`led`（核验闭合 T03 剩余两点）、`qa`（`2026-12-02` 可测性审查 `PASS`，报告 `/tmp/opencode/mob001-gate1-qa-v0.4.md`） |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [02 影响分析](02-impact-analysis.md)（`v0.2`，状态 `InReview`）、03 技术方案（待 Gate 3 创建；已选定 `session-dock` 方案 `S1-A` 一体化滚动 Sheet）、04 测试方案（待 Gate 4 创建） |
| 共享总纲 / 共享契约 | N/A：同仓双插件协同，跨端契约与公共原则在本总纲及后续 `03` 统一定义 |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd`（含 `paseo-multi-repo` 与 `session-dock`） |
| 适用 / 裁剪 | 全部核心章节适用；§2.1 权限模型按本机/已授权 Paseo Host 单用户上下文裁剪（无多租户 RBAC） |
| Gate / 审批对应版本 | `Gate 1` / `Approved v0.4 @ 9beb913d864e62d2b71ded1f98b29e5d3a367a60`（获批基线 `v0.4` SHA-256 `44ebd8641966a64a5207968aa8ecc6b01d095290f1e3e61679a6ec3ea8b0239d`；方案选型：`S1-A`） |

### 0.1 来源、假设与待决问题

| 来源 ID | 来源链接/文件、指纹与取证来源 | 证据级别与适用范围 | 可核实的业务事实 / 置信依据 | 关联 REQ/AC | 假设或未确认项 | 适用/裁剪理由 | 责任人/解决条件 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `SRC-01` | 用户实机反馈与 Q1–Q6 决策确认（`2026-12-02` 对话记录） | 一手业务决策 | Android 侧边栏无法收起、点击新建多仓库工作区无反应；用户锁定 Q1–Q6 全量业务范围、方案 A 视觉选型与 Batch 1 → Batch 2 强制交付顺序 | `REQ-MOB001-*` | （`2026-12-02` Gate 1 审批前历史取证时点备注：`session-dock` 原生 Sheet `@2x` 对比图 `S1-A` vs `S1-B` 当时待用户选定；**已于 `2026-12-02` 正式选定 `S1-A`**，详见 §8 L267/L274） | 作为本需求唯一业务基线 | `led` / Batch 2 编码前看图确认（已由 `2026-12-02` 选定 `S1-A` 落案） |
| `SRC-02` | [移动端兼容审计报告](/tmp/opencode/mobile-compat-audit-20261201.md)（`2026-12-01`，SHA-256 `e64d162773d48db7cff59cd614cbeb3809a6f9a15b1b95c4766e39f267373129`，取自当时主 checkout `/Users/didi/paseo-plugins`） | `静态核查`（注：该报告 L99–102 提示主 checkout 有未提交改动；`真机未验证`） | `MultiRepoSidebar` 未解构/调用 `PluginSidebarViewProps.dismiss()`；`host-nav-collapse.ts` 仅 Web 生效；`RowTrailingStatusOrActions` 仅 `hovered` 触发；`session-dock` 非 Web 端不挂载 `ComposerPill`；宿主顶部「搜索 + X」关闭按钮属宿主职责 | `REQ-MOB001-multi-repo-*`, `REQ-MOB001-shared-*` | 待 Gate 2 对隔离 worktree `9beb913` 补证源码等价性；宿主顶部「X」与 `addSidebarHeaderItem` 外层间距受宿主版本影响 | 明确插件与宿主责任边界 | `fe` / Gate 2 补证等价性 & 真机观察 |
| `SRC-03` | [paseo-multi-repo 改造盘点与样例图报告](/tmp/paseo-multi-repo-mobile-mockups/summary.md)（`2026-12-02`，SHA-256 `fcd847079c8f3ddc5c961ff3dfe84993a80617e3bb2238ae250c81283d4e497f`，取自当时主 checkout）及 [option-a-plus-more.png](/tmp/paseo-multi-repo-mobile-mockups/option-a-plus-more.png) | `静态核查 + 样例图 DOM 实跑`（390×844 CSS px `@2x` 渲染 `780×1688`；`真机未验证`） | 盘点全部 12 类需补齐 `dismiss()` 的导航/切屏落点与 4 处 `hovered` 独占行尾操作；用户于 `2026-12-02` 对话确认采用方案 A，DOM 审计 `overflowX: false`、`overlapCount: 0`、`minTouchSize: 36px` | `REQ-MOB001-multi-repo-01`, `REQ-MOB001-multi-repo-02`, `REQ-MOB001-multi-repo-03` | 待 Gate 2 对隔离 worktree `9beb913` 补证等价性；`addSidebarHeaderItem` 返回 `null` 后宿主外层容器是否残留极小间距需真机核验 | 直接锁定 12 类底表与方案 A 基线 | `fe` / Gate 2 补证 & 真机核验 |
| `SRC-04` | [session-dock Android 可行性调研报告](/tmp/opencode/session-dock-android-feasibility-20261201.md)（`2026-12-02`，SHA-256 `39436e5bc0f9113ed61eca4c2af6744de9400757e52a1d2fe25f061db67f4327`，取自当时主 checkout） | `静态核查`（`真机未验证`） | `@getpaseo/plugin` 的 `Modal`/`ScrollView` 与 `behavior.kind = "popover"` 可用于跨端浮层；`PluginButtonContentProps` 无 `navigation.openAgent`，`addScreen` 携带可选 `navigation.openAgent`；`activePlatform` 初始硬编码 `"web"`；`localStorage` 在 RN 下为 `null`；§2.1 列出桌面核心能力清单，§5.2 列出两插件 `typecheck`/`test` 脚本 | `REQ-MOB001-session-dock-*`, `REQ-MOB001-shared-01` | 待 Gate 2 对隔离 worktree `9beb913` 补证等价性；宿主在 `web + compact` 下 `behavior.kind = "popover"` 的具体浮层呈现留待 Gate 2 核实 | 决定方案 S1、`SubagentOpenScreen` 与 `scope: "device"` 设计 | `fe` / Gate 2 细化核实 |
| `SRC-05` | [session-dock 原生 Sheet @2x 样例对比报告](/tmp/session-dock-mobile-mockups/summary.md)（`2026-12-02`，SHA-256 `27f9a50cd1a4731f81a832d68f75cf0ce2cca03f3208488eb6b4b37165fbcceb`，基于隔离 worktree `9beb913` 只读取证） | `静态核查 + 样例图 DOM 实跑`（390×844 CSS px `@2x` 渲染 `780×1688`；`真机未验证`） | 已产出 `before-android-chat.png`、`option-s1a-unified-sheet.png`、`option-s1b-tabbed-sheet.png`（DOM 审计 `overflowX: false`、`overlapCount: 0`、触控按钮 `>= 36px` 15/15 通过）；核实 `session-dock/client/ui-state.ts` 活跃高危键全保留 + 历史非活跃键上限 `16`，`web.ts` `blockedExpandedByParent` 上限 `64` | `REQ-MOB001-session-dock-01`, `REQ-MOB001-session-dock-03`, `REQ-MOB001-session-dock-04`, `REQ-MOB001-shared-02` | （`2026-12-02` Gate 1 审批前历史取证时点备注：当时待用户看图选定 `S1-A` 或 `S1-B`；**已于 `2026-12-02` 正式选定 `S1-A`**，详见 §8 L267/L274） | 直接支撑 Gate 3 前看图确认及 Q5 语义对齐 | `led` / Batch 2 编码前确认（已由 `2026-12-02` 选定 `S1-A` 落案） |

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**：
  1. **`paseo-multi-repo`**：在 Android/iOS 原生端与窄屏 `compact` 模式下，侧边栏 `MultiRepoSidebar` 未调用 `PluginSidebarViewProps.dismiss()`，用户点击「新建工作区」「AI 建区」、工作区、会话或新建对话后页面虽在底层切换但抽屉侧边栏不收起，视觉上表现为“点新建工作区/会话没反应”；同时因 `host-nav-collapse.ts` 仅 Web 生效，原生端同时显示宿主头部与插件工具栏两份重复「新建工作区 / AI 建区」入口；行尾 `+`/归档/`···` 操作依赖鼠标 `hovered`，触屏端无法稳定触发。
  2. **`session-dock`**：在非 Web 原生端（Android/iOS），因桌面端 `.sd-card` 强依赖 Web DOM 与 CSS 注入，当前通过 `!isWebEnvironment(activePlatform)` 直接不挂载输入区底部胶囊，导致移动端用户完全失去主会话/子 Agent 实时监工 HUD、小模型摘要、手动 Steer 纠偏、归档及子 Agent 跳转能力；同时 `activePlatform` 初始硬编码 `"web"` 存在首帧同步竞态，且 `localStorage` 在原生端缺失导致偏好无法持久化。
- **业务问题**：移动端（尤其是 Android 真机）用户在 Paseo 中既无法顺畅完成“打开侧边栏 → 切换会话 / 新建多仓工作区 → 管理工作区与会话”的基础导航闭环，也无法在移动端会话内观测与纠偏长耗时主会话及直属子 Agent，严重阻塞移动办公与巡检场景。
- **期望结果**：
  1. **桌面宽屏零回归**：`layout.platform === "web" && !layout.compact` 环境下两插件既有布局、交互、快捷键/右键菜单、样式与功能保持 100% 一致，零改动、零回归。
  2. **`paseo-multi-repo` 移动端可用**：按互斥布局前置，`compact === true`（`android`/`ios` 与 `web + compact`）有效分母 = **11 类**（排除第 11 类 Diff 菜单），`platform !== "web" && compact === false`（原生宽屏/平板）有效分母 = **12 类**（包含第 11 类 Diff 菜单），纳入清单的全部有效导航/建区/切会话动作自动 `dismiss()` 收起抽屉；头部消除重复入口（唯一可见主建区入口）；行尾采用方案 A 常显触屏友好操作（多仓顶行 `+` 与 `···`、单仓行 `+` 与 `···`、会话/子会话行 `···` 统一打开含归档项的操作菜单），触控热区 `>= 36` CSS px / 逻辑 dp 且零重叠、无横向溢出。
  3. **`session-dock` 移动端完整闭环（方案 S1）**：`android`、`ios` 与 `web + compact` 端保留底部状态胶囊（默认收起、全生命周期零自动弹窗），点击胶囊通过 `addComposerPill` + `behavior: { kind: "popover", Content: NativeSessionDockSheet }` 打开宿主原生 Sheet / 紧凑浮层，呈现完整桌面级 HUD 摘要、Steer 纠偏、归档与排序子列表；Sheet 子行与两类时间线卡片（`SubagentTaskCard`、`SubagentResultCard`）经 `SubagentOpenScreen` 桥接跳转至子 Agent 会话（缺失 `navigation.openAgent`、目标异常或目标状态失联/未知时降级展示并允许返回）；原生端通过 `scope: "device"`（`deviceUiSettings`）按 `hostId + parentAgentId` 复合键持久化两项偏好，Web 端通过既有 `localStorage` 持久化 `dismissedIssueKeys` 并维持同进程内存态 `blockedExpandedByParent`（与 `web + !compact` 零回归 0 冲突）。
  4. **强制先后交付**：Gate 1–4 全部通过后，Batch 1（`paseo-multi-repo`）必须先完成开发、QA 验收与独立 CR 交付，随后再推进 Batch 2（`session-dock`）交付。

#### 端别能力矩阵（Q1 权威对齐）

> 关键概念区分：**产品布局分流** `isMobileOrCompact`（`layout.platform !== "web" || layout.compact === true`）决定交互形态与载体选择；**DOM 能力判定** `hasWebDom`（`layout.platform === "web" && typeof document !== "undefined" && typeof window !== "undefined"`）决定是否允许访问 Web DOM/CSS 注入及 `localStorage`。两者不得混用，绝不以“原生 Bottom Sheet”误概 `web + compact` 的 DOM/宿主浮层实现细节。

| 能力项 | `android` | `ios` | `web + compact` | `web + !compact`（桌面宽屏基线） |
| --- | --- | --- | --- | --- |
| 头部去重（单一可见主建区入口） | `CreateMultiRepoSidebarHeaderItem` 与 `AiCreateMultiRepoSidebarHeaderItem` 返回 `null`，仅见 `MultiRepoSidebar` 内带 `dismiss()` 工具栏 | 同 `android`（返回 `null`） | 沿用 Web `host-nav-collapse` 折叠策略，须满足「同一视口下仅存在单一可见主建区入口」判据 | 维持既有 Web/Electron `host-nav-collapse` 与头部入口逻辑不变 |
| 侧边栏 `dismiss()` 自动收起 | 全部有效导航/建区动作触发后调用 `dismiss?.()`（12 类中 `compact` 排除 Diff 为 11 类；原生宽屏 `!compact` 为 12 类） | 同 `android` | 全部 11 类有效导航/建区动作触发后调用 `dismiss?.()`（Diff 菜单由 `canOpenWorkspaceChangesPanel(true)` 排除） | 维持既有桌面常驻侧边栏交互不变 |
| 行尾方案 A 常显（不依赖 `hovered`） | 多仓顶行 `+`/`···`；单仓行 `+`/`···`；会话/子会话行 `···` 统一打开含归档项的操作菜单 | 同 `android` | 同 `android`（`compact === true` 启用方案 A 常显） | 保留既有 `hovered` 替换状态点交互（`RowTrailingStatusOrActions`） |
| `session-dock` 胶囊与弹层载体 | `addComposerPill` + `behavior: { kind: "popover", Content: NativeSessionDockSheet }` 呈宿主原生 Sheet | 同 `android` | 走 `isMobileOrCompact` 胶囊路径（`addComposerPill` + `behavior: { kind: "popover" }` 呈宿主紧凑浮层；宿主具体呈现形态证据留待 Gate 2 核实），不挂载桌面 `.sd-card` | 保留既有 `.sd-card` Web DOM 浮层渲染与对齐链路 |
| `SubagentOpenScreen` 三入口跳转桥接 | Sheet 子行、`SubagentTaskCard`、`SubagentResultCard` 一致经 `SubagentOpenScreen` 调 `navigation?.openAgent` | 同 `android` | 同 `android`（三入口一致走 `SubagentOpenScreen` 桥接） | 维持既有 Web 跳转链路不变 |
| 偏好持久化存储后端 | `scope: "device"`（`deviceUiSettings`），持久化白名单全部 2 项：`dismissedIssueKeys`（活跃高危键全保留 + 非活跃上限 `16` 按最旧淘汰）与 `blockedExpandedByParent`（收起即删，上限 `64` 按 LRU 淘汰）；键空间采用 `hostId + parentAgentId` 复合键，同设备切换不同 Paseo Host 严格隔离，不跨设备同步 | 同 `android` | 与 `web + !compact` 共用既有 `localStorage`（`session-dock:ui:v1:<agentId>`）持久化 `dismissedIssueKeys`（冷重启与宽窄切换 100% 连续）；`blockedExpandedByParent` 与 `web + !compact` 共用同进程内存态（同一次页面会话双向切换宽/窄屏 100% 连续，冷重启遵循 Web 基线不持久化，与桌面零回归 0 冲突） | 严格维持 `9beb913` 基线语义：仅 `dismissedIssueKeys` 写入 `localStorage`（`session-dock:ui:v1:<agentId>`），`blockedExpandedByParent` 维持纯内存态（页面卸载或主会话移除时清空，冷重启不保留） |
| `layout` 迟到与窗口越过阈值 | 首帧按 `Platform.OS` / `!hasWebDom` 保守门控，绝不误走 Web DOM 分支 | 同 `android` | 首帧未收到 `layout` 时按保守非 `.sd-card` 门控待 `layout` 就绪纠偏；Web 窗口越过 `compact` 阈值时平滑切换载体，清理旧 `.sd-card` 不遗留僵尸 DOM、不重复挂载、不崩溃 | 同 `web + compact` 切换边界（双向平滑切换） |

| 目标 ID | 成功指标与计算口径 | 当前基线 / 来源 | 目标值与单位 | 观察窗口与样本条件 | 关联 REQ/AC / 责任人 |
| --- | --- | --- | --- | --- | --- |
| `GOAL-01` | `paseo-multi-repo` 侧边栏导航/新建动作后自动收起覆盖率 | 0%（全文件 `dismiss` 调用为 0 处，`SRC-03`） | `100%`（`compact` 端 `11/11` 类、原生 `!compact` 端 `12/12` 类有效动作均触发 `dismiss` 恰 1 次） | 紧凑/非 Web 模式单测与模拟/真机交互验收 | `REQ-MOB001-multi-repo-01` / `AC-MOB001-multi-repo-01` / `fe` |
| `GOAL-02` | `paseo-multi-repo` 移动端重复入口数与行尾触屏可达性 | 2 份重复工具栏；4 类行尾操作依赖 `hover` 不可达 | 重复入口 `0` 个（单一可见主建区入口）；行尾热区 `>= 36` CSS px（逻辑 dp）、重叠 `0`、横向溢出 `0px` | 390 CSS px 窄屏视口（`@2x` 780×1688）渲染断言 + 方案 A 对比核验 | `REQ-MOB001-multi-repo-02`, `REQ-MOB001-multi-repo-03` / `AC-MOB001-multi-repo-02`, `AC-MOB001-multi-repo-03` / `fe` |
| `GOAL-03` | `session-dock` 移动端核心监工能力覆盖与防打扰率 | 0%（非 Web 端完全不挂载胶囊，`SRC-02`） | `100%` 桌面端核心能力清单对齐；全生命周期自动弹窗次数 `=== 0` | 非 Web / `web + compact` 单测与真机/模拟容器验收 | `REQ-MOB001-session-dock-01`, `REQ-MOB001-session-dock-03` / `AC-MOB001-session-dock-01`, `AC-MOB001-session-dock-03` / `fe` |
| `GOAL-04` | 跨端设备偏好重启保留率与桌面端回归通过率 | 原生端 `localStorage` 为 `null`（0% 保留） | 原生端 `100%` 保留 `dismissedIssueKeys`（活跃键全保留 + 非活跃上限 16）与 `blockedExpandedByParent`（上限 64，按 `hostId + parentAgentId` 复合键隔离）；Web 端 `100%` 保留 `dismissedIssueKeys`、`blockedExpandedByParent` 同会话内存连续且冷重启不保留；桌面宽屏零回归 | 冷重启/强杀/读写失败校验 + 两插件 `typecheck`/`test`（辅助）+ 桌面 Web 与 Electron 各自独立基线对照 | `REQ-MOB001-session-dock-04`, `REQ-MOB001-shared-01` / `AC-MOB001-session-dock-05`, `AC-MOB001-shared-01` / `fe` & `qa` |

### 1.2 范围与明确不做

| 范围项 | 本期包含 | 本期不包含 | 对外可见变化 / 兼容约束 | 关联 REQ / 决策来源 |
| --- | --- | --- | --- | --- |
| 平台与布局适配范围（Q1） | `android`、`ios` 原生端及 `web + compact`（`isMobileOrCompact`） | 不改变桌面宽屏 `web + !compact`（`layout.platform === "web" && !layout.compact`）任何既有交互、快捷键/右键菜单与样式 | 桌面宽屏用户无任何感知变化与回归；Web 窗口越过 `compact` 阈值时平滑切换载体 | `REQ-MOB001-shared-01` / Q1 |
| `paseo-multi-repo` 侧边栏（Q2，Batch 1） | `PluginSidebarViewProps.dismiss?.()` 12 类全导航底表补齐；`android`/`ios` 隐藏 `CreateMultiRepoSidebarHeaderItem`/`AiCreateMultiRepoSidebarHeaderItem`，`web + compact` 维持单一可见主建区入口；方案 A 行尾常显（工作区 `+` 与 `···`，会话/子会话 `···`） | **不修改 Paseo Android 宿主源码**（宿主顶部「搜索 + X」关闭按钮、抽屉手势关闭、`addSidebarHeaderItem` 外层空隙属宿主侧边界） | 移动端侧边栏成功导航后自动关闭，工具栏单一清晰，触屏可直达新建会话与更多/归档菜单 | `REQ-MOB001-multi-repo-01`, `REQ-MOB001-multi-repo-02`, `REQ-MOB001-multi-repo-03` / Q2 |
| `session-dock` 跨端胶囊与浮层（Q3–Q4，Batch 2） | 修复 `activePlatform` 首帧竞态；`isMobileOrCompact` 保留底部 `addComposerPill` 并接入 `behavior: { kind: "popover", Content: NativeSessionDockSheet }`；`SubagentOpenScreen` 统一桥接 Sheet 子行与两类时间线卡片；全量对齐桌面端核心能力清单 | **移动端/紧凑端全生命周期不自动弹出 Sheet**；不修改桌面宽屏 `.sd-card` DOM 浮层链路；子 Agent 会话本身仍不渲染 Dock 或胶囊 | 输入区底部显示状态灯胶囊，默认收起，用户主动点击弹出 Sheet/紧凑浮层 | `REQ-MOB001-session-dock-01`, `REQ-MOB001-session-dock-02`, `REQ-MOB001-session-dock-03` / Q3, Q4 |
| `session-dock` 设备级持久化（Q5，Batch 2） | 原生端（`android`/`ios`）新增 `scope: "device"` 设置通道（`deviceUiSettings`），按 `hostId + parentAgentId` 复合键隔离并持久化白名单全部 2 项；Web 端（`web + compact` 与 `web + !compact`）共用既有 `localStorage` 持久化 `dismissedIssueKeys` 及同进程内存态 `blockedExpandedByParent` | 严格白名单仅含 `dismissedIssueKeys` 与 `blockedExpandedByParent`；不跨设备云同步；不跨 Host 共享；不持久化临时 Sheet 展开态；Web 端不改变 `blockedExpandedByParent` 冷重启清空的桌面基线语义 | 原生端冷重启后保留两项偏好（同设备切换不同 Host 严格隔离）且 Sheet 默认收起；Web 端切换宽/窄屏同会话两项偏好连续、冷重启保留 `dismissedIssueKeys` 且桌面宽屏零回归 | `REQ-MOB001-session-dock-04` / Q5 |
| 交付与 Gate 节奏（Q6） | 隔离 worktree 完成四文档 Gate 1–4；拆票严格按 `paseo-multi-repo`（Batch 1）与 `session-dock`（Batch 2）解耦 | **强制先后顺序**：Batch 1 必须先完成开发、QA 验收与独立 CR 交付，随后再推进 Batch 2 交付；未完成 `session-dock` `@2x` 对比图确认前不进入 Batch 2 编码 | Batch 1 独立先行止血 Android 侧边栏问题，不等待 Batch 2 任何实现 | `REQ-MOB001-shared-02` / Q6 |

涉及端与服务：`paseo-multi-repo`（Client UI）、`session-dock`（Client UI + Device Settings Schema，复用既有 Server RPC）。外部不可控边界：Paseo Android 宿主自身顶部「搜索 + X」关闭按钮、抽屉容器手势、旧宿主是否注入 `dismiss` 或 `navigation.openAgent`、以及宿主在 `web + compact` 下 `behavior.kind = "popover"` 的具体渲染容器实现。

## 2. 用户、角色、权限与术语

### 2.1 角色及权限边界

| 角色 / 租户范围 | 允许入口与操作 | 资源可见范围 | 条件与禁止操作 | 失效/越权后的业务行为 | AC |
| --- | --- | --- | --- | --- | --- |
| 人类用户（`android`/`ios` 及 `web + compact`） | 打开侧边栏切换工作区/会话、新建单/多仓工作区、触发行尾 `+`/`···` 菜单；点击底部胶囊查看 Sheet/浮层、刷新摘要、触发主/子 Steer、归档子 Agent、点击跳转子 Agent | 当前已连接 Paseo Host 上下文内本人可见的 Project、Workspace 与合格主/子 Agent | 禁止在子 Agent 会话展示 Dock 或胶囊；禁止对权限等待中或不合格目标执行 Steer；禁止移动端/紧凑端自动弹出 Sheet | `navigation.openAgent` 缺失/失败/空 ID/目标已归档时展示可识别降级提示与返回按钮，不崩溃；Host 失联/认证失效时提示连接状态并保留当前列表上下文；RPC 拒绝时保留状态并提示原因 | `AC-MOB001-multi-repo-01`, `AC-MOB001-multi-repo-02`, `AC-MOB001-multi-repo-03`, `AC-MOB001-session-dock-01`, `AC-MOB001-session-dock-02`, `AC-MOB001-session-dock-03`, `AC-MOB001-session-dock-04`, `AC-MOB001-session-dock-06` |
| 人类用户（桌面宽屏 `web + !compact`） | 维持既有侧边栏、`CreateWorkspaceScreen`、快捷键/右键菜单与 `.sd-card` 全部操作 | 同上 | 桌面宽屏不得启用移动端常显行尾或胶囊替代 `.sd-card` 链路 | 任何现有桌面功能与样式不得发生回归 | `AC-MOB001-shared-01` |
| 插件客户端（`paseo-multi-repo` / `session-dock`） | 读取 `layout.platform`、`layout.compact` 与 `hasWebDom`；调用 `dismiss?.()`、`client.openScreen`、`navigation?.openAgent`；读写 `deviceUiSettings` 或 `localStorage` | 仅限插件自身注册的 UI Slot 与配置域 | 严禁访问宿主未暴露的私有 DOM/内部容器；`!hasWebDom` 时严禁无守卫访问 `document`/`window`/`localStorage` | 环境缺失 `localStorage` 时原生端走 `scope: "device"`，写入失败内存兜底提示，绝不抛出未捕获异常 | `AC-MOB001-session-dock-01`, `AC-MOB001-session-dock-05`, `AC-MOB001-session-dock-06` |

### 2.2 统一业务语言

| 中文术语 | 统一标识 | 定义 / 取值域 / 时间语义 | 权威业务归属 | 既有词表与差异 |
| --- | --- | --- | --- | --- |
| 移动端/紧凑态布局分流 | `isMobileOrCompact` | `layout.platform !== "web" \|\| layout.compact === true`（`platform ∈ {"android", "ios", "web"}`），决定产品交互形态 | `shared` | 沿用 `@getpaseo/plugin` `PluginHostProps.layout` 契约 |
| Web DOM 能力判定 | `hasWebDom` | `layout.platform === "web" && typeof document !== "undefined" && typeof window !== "undefined"`，决定是否允许 DOM 注入与 `localStorage` | `shared` | 与 `isMobileOrCompact` 严格正交解耦 |
| 侧边栏收起回调 | `dismiss()` | 宿主通过 `PluginSidebarViewProps` 传入的可选抽屉关闭函数，仅侧边栏导航/切屏实际成功触发后调用 | `paseo-multi-repo` | 宿主注入，旧宿主可能为 `undefined` |
| 方案 A 行尾常显模式 | `touchTrailingActions` | `isMobileOrCompact` 下不依赖 `hovered`，多仓顶行常显 `+` 与 `···`、单仓行常显 `+` 与 `···`、会话/子会话行常显 `···` 统一打开含归档项的操作菜单（热区 `>= 36` CSS px / dp） | `paseo-multi-repo` | `2026-12-02` `@2x` 样例图确认方案 A |
| 跨端底栏状态胶囊 | `NativeComposerPill` | `isMobileOrCompact` 下位于输入区底部的 `addComposerPill` 入口，展示主+子聚合状态灯与告警/运行计数 | `session-dock` | 点击走 `behavior: { kind: "popover" }` |
| 跨端紧凑监工浮层 | `NativeSessionDockSheet` | 挂载于胶囊 `behavior: { kind: "popover", Content }` 的 React 组件（原生端呈宿主原生 Sheet，紧凑 Web 呈宿主紧凑浮层），内含 `ScrollView` 手势联动 | `session-dock` | 方案 S1 核心载体 |
| 子会话跳转桥接页 | `SubagentOpenScreen` | 通过 `addScreen` 注册的中转页，接收 `agentId` 后调用 `navigation?.openAgent({ agentId })`；缺失/失败/空/已归档或目标状态失联/未知时展示对应降级信息与操作按钮 | `session-dock` | 复用 `context-handoff` `HandoffOpenScreen` 模式 |
| 设备级 UI 偏好 | `deviceUiSettings` | 原生端（`android`/`ios`）`scope: "device"` 插件设置，采用 `hostId + parentAgentId` 复合键隔离（切换不同 Host 互不串扰），严格白名单持久化 `dismissedIssueKeys`（活跃键全保留 + 非活跃上限 `16`）与 `blockedExpandedByParent`（收起即删，上限 `64` 按 LRU 淘汰） | `session-dock` | 参照 `paseo-multi-repo` `use-device-ui-store-sync.ts` |

## 3. 业务旅程与可观察状态

下图仅表达业务交互与跨端分流，不约定内部函数签名或私有实现细节。

```mermaid
flowchart LR
    U["移动端或紧凑端用户打开 Paseo"] --> S{"选择操作入口"}
    S -->|"打开多仓侧边栏"| M1["查看单一主建区入口与常显行尾操作"]
    M1 -->|"点击 11/12 类有效导航或建区"| M2{"导航或创建是否成功"}
    M2 -->|"成功触发目标打开"| M3["调用 dismiss 恰好 1 次并显露目标页面"]
    M2 -->|"打开弹窗、取消或 RPC 失败"| M4["不调用 dismiss，保留抽屉与错误提示"]
    S -->|"处于合格主会话"| D1["输入区底部展示状态胶囊，默认收起不自动弹窗"]
    D1 -->|"用户主动点击胶囊"| D2["打开 NativeSessionDockSheet 展示全量 HUD 与排序子列表"]
    D2 -->|"刷新摘要、Steer 或归档"| D3["走既有 RPC 与 SDK 完成操作或安全提示待确认"]
    D2 -->|"点击子行或时间线子卡片"| D4["打开 SubagentOpenScreen"]
    D4 -->|"navigation.openAgent 可用且目标有效"| D5["自动跳转至子 Agent 会话并支持返回"]
    D4 -->|"缺失、拒跳、空 ID、已归档或状态失联未知"| D6["展示对应降级信息及重试或返回操作"]
```

| 旅程步骤 | 角色 / 触发条件 | 输入与可见内容 | 系统业务动作 / 用户反馈 | 中断、重入或撤销规则 | REQ/AC |
| --- | --- | --- | --- | --- | --- |
| 侧边栏单工具栏展示 | `android`/`ios` 或 `web + compact` 用户展开侧边栏 | 仅见单一可见主建区入口（绿色「新建工作区 / AI 建区」工具栏）及单/多仓列表 | 非 Web 返回 `null` 隐藏头部重复入口；`web + compact` 沿用 `host-nav-collapse` 折叠去重 | 切回 `web + !compact` 时恢复原有策略 | `REQ-MOB001-multi-repo-02` / `AC-MOB001-multi-repo-02` |
| 侧边栏导航自动收起 | 用户触发互斥布局前置对应的有效路径（`compact === true` 为 11 类，`platform !== "web" && !compact` 为 12 类） | 目标工作区、会话或向导页面 | 目标打开动作执行且传入 `dismiss` 时恰调用 `1` 次；缺 `dismiss` 时仍执行目标动作不报错 | 仅打开弹窗、取消弹窗、`client.openScreen` 打开失败或创建 RPC 失败时**不调用 `dismiss`**，保留抽屉供重试；**创建 RPC 成功但后续 `openAgent`/`openWorkspace` 跳转失败时，必须关闭创建弹窗、刷新列表展示已新建目标并提示跳转失败，抽屉保持打开供点击列表进入，严禁保留表单重复提交** | `REQ-MOB001-multi-repo-01` / `AC-MOB001-multi-repo-01` |
| 行尾触屏操作直达 | `isMobileOrCompact` 下无需悬停直接点击行尾按钮 | 多仓顶行 `+`/`···`；单仓行 `+`/`···`；会话/子会话行 `···` | 多仓顶行 `+` 聚合根新建会话、`···` 打开多仓菜单（新增服务、Diff 非 compact、移除服务、安全归档工作区）；单仓行 `+` 新建会话、`···` 打开单仓菜单（新建会话、单主会话明确区分「归档当前会话」与「安全归档工作区」、满足条件时「升级为多仓工作区」）；会话/子会话行 `···` 统一打开含「归档会话」项的操作菜单 | 不误触无确认直接归档；取消菜单返回原列表，Web/compact 支持 `Escape` 关闭且焦点回落 | `REQ-MOB001-multi-repo-03` / `AC-MOB001-multi-repo-03` |
| 状态胶囊静默提示 | `isMobileOrCompact` 处于合格主会话 | 输入区底部见红/黄/绿状态灯与告警/运行计数 | 启动、切会话、5s 告警升级、关闭后仍活跃、离开重进均保持 **Sheet 收起（自动弹窗 `=== 0`）** | 若用户已主动展开 Sheet，则原地刷新最新告警与指标；子 Agent 会话不渲染胶囊 | `REQ-MOB001-session-dock-01`, `REQ-MOB001-session-dock-03` / `AC-MOB001-session-dock-01`, `AC-MOB001-session-dock-03` |
| 浮层浏览、空态与偏好实时保存 | 用户主动点击底部状态胶囊 | 弹出 `NativeSessionDockSheet`，展示全量对齐顶栏（10 项）、主 HUD（6 项）、阻塞折叠条、排序子列表（12 项；0 子 Agent 展明确空态；超 3 条/可视区展滚动引导与滚动条） | 支持 `ScrollView` 手势滚动、主/子 Steer、刷新摘要、归档、折叠阻塞条及忽略告警 | 原生端偏好变更经 `250ms` 防抖调 `settings.save()` 成功即落盘（未落盘强杀恢复至上次成功版本），Web 端 `dismissedIssueKeys` 存 `localStorage`、`blockedExpandedByParent` 维持同进程内存态；冷重启 Sheet 仍默认收起 | `REQ-MOB001-session-dock-03`, `REQ-MOB001-session-dock-04` / `AC-MOB001-session-dock-03`, `AC-MOB001-session-dock-05` |
| 子 Agent 三入口跳转 | 用户点击 Sheet 子行、`SubagentTaskCard` 或 `SubagentResultCard` | 经 `SubagentOpenScreen` 中转 | `navigation.openAgent` 可用且目标有效时跳入子 Agent 会话并可返回主会话；缺失/拒跳/空 ID/已归档/状态失联未知时渲染对应降级提示与操作 | 状态查询失联/未知不误报已归档，提供「重试检查/跳转」与「返回主会话」；降级页保留原主会话上下文 | `REQ-MOB001-session-dock-02` / `AC-MOB001-session-dock-02`, `AC-MOB001-session-dock-04` |

### 3.1 有 UI 时的交互状态

适用性：适用于 `paseo-multi-repo` 侧边栏抽屉与 `session-dock` 移动端/紧凑端胶囊及浮层（桌面宽屏 `web + !compact` 维持既有交互状态不变）。

```mermaid
stateDiagram-v2
    state "抽屉展开（单一工具栏与常显行尾操作）" as DrawerOpen
    state "弹窗或菜单打开（新建会话或更多操作）" as ModalOpen
    state "执行导航或建区动作" as Navigating
    state "抽屉已收起（主屏幕可见）" as DrawerClosed
    [*] --> DrawerOpen
    DrawerOpen --> ModalOpen: 点击加号或更多按钮
    ModalOpen --> DrawerOpen: 取消或关闭弹窗，或 RPC 失败保留错误
    DrawerOpen --> Navigating: 点击建区、工作区或会话行
    ModalOpen --> Navigating: 弹窗确认创建或菜单选定跳转成功
    Navigating --> DrawerClosed: 传入 dismiss 时调用 1 次收起抽屉
```

```mermaid
stateDiagram-v2
    state "胶囊可见·Sheet 收起（默认态，零自动弹窗）" as SheetClosed
    state "Sheet 展开（展示全量 HUD 与排序子列表）" as SheetOpen
    state "SubagentOpenScreen 中转" as BridgeOpen
    state "子 Agent 会话已打开" as SubagentActive
    state "降级提示（缺失、拒跳、空 ID、已归档或状态失联未知）" as BridgeFallback
    [*] --> SheetClosed
    SheetClosed --> SheetOpen: 用户主动点击底部状态胶囊
    SheetOpen --> SheetClosed: 下拉手势、关闭按钮或 Escape 收起
    SheetClosed --> BridgeOpen: 点击时间线 SubagentTaskCard 或 SubagentResultCard
    SheetOpen --> BridgeOpen: 点击 Sheet 内子 Agent 行
    BridgeOpen --> SubagentActive: openAgent 可用且目标有效
    BridgeOpen --> BridgeFallback: 缺失、拒跳、空 ID、已归档或状态失联未知
    BridgeFallback --> BridgeOpen: 状态未知时用户点击重试检查或跳转
    BridgeFallback --> SheetClosed: 用户点击返回主会话
```

### 3.2 有业务生命周期时的状态图

适用性：`N/A`——本期不新增或改变工作区、会话、HUD 规则及服务端 RPC 的业务对象生命周期状态，仅扩展移动端/紧凑端客户端展示、抽屉收起控制、跳转桥接与设备级 UI 偏好持久化。

## 4. 功能需求与业务规则

### 4.1 需求条目

| REQ ID | 用户/调用方与业务场景 | 必须满足的业务行为 | 优先级及依据 | 约束 / 依赖 / 不做事项 | 来源 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-MOB001-shared-01` | 桌面宽屏 `web + !compact` 用户 | 在 `layout.platform === "web" && !layout.compact` 下，两插件既有 UI 布局、样式、快捷键/右键菜单、`hovered` 行尾替换、`host-nav-collapse`、`.sd-card` 定位/自动展开/折叠及历史 Web 偏好语义（`dismissedIssueKeys` 存 `localStorage`，`blockedExpandedByParent` 仅内存态、冷重启清空）保持 100% 不变；Web 窗口越过 `compact` 阈值时平滑切换载体且无僵尸 DOM | P0（用户明确红线：零改动、零回归） | 不得将移动端常显操作或胶囊浮层替换逻辑泄漏到桌面宽屏 | `SRC-01` (Q1) | `AC-MOB001-shared-01` |
| `REQ-MOB001-shared-02` | 研发与交付流程（强制先后顺序） | 四文档覆盖双插件，拆票严格按 `paseo-multi-repo`（Batch 1）与 `session-dock`（Batch 2）解耦。**Gate 1–4 全部通过后，Batch 1 必须先完成开发、QA 验收与独立 CR 交付（不依赖 Batch 2 任何实现），随后再推进 Batch 2 交付**；Batch 2 编码前须已完成 `session-dock` 原生 Sheet `@2x` 对比图确认 | P0（用户锁定强制交付顺序 Q6） | 严禁反向交付或合并一次发布 | `SRC-01` (Q6), `SRC-05` | `AC-MOB001-shared-02` |
| `REQ-MOB001-multi-repo-01` | `isMobileOrCompact` 与原生 `!compact` 用户点击侧边栏导航/建区入口 | 按互斥布局前置覆盖有效底表：① `compact === true`（`android`/`ios` 与 `web + compact`）有效分母 **11 类**（排除第 11 类 Diff 菜单）；② `platform !== "web" && compact === false`（原生宽屏/平板）有效分母 **12 类**（包含第 11 类 Diff 菜单）。成功触发目标打开/跳转时联动调用 `PluginSidebarViewProps.dismiss?.()` 恰好 `1` 次；旧宿主未传 `dismiss` 时安全跳过且目标动作正常执行；仅打开弹窗、取消弹窗、`client.openScreen` 打开失败/抛错或创建 RPC 失败时不调用 `dismiss()`；**创建 RPC 已成功但后续 `openAgent`/`openWorkspace` 跳转失败时，必须关闭创建弹窗、刷新侧边栏列表展示已新建目标并提示跳转失败，抽屉保持打开（不调用 `dismiss()`）且严禁保留表单重复提交** | P0（解决“点新建工作区无反应、侧边栏无法收起”） | 不修改 Paseo 宿主顶部「搜索 + X」关闭按钮 | `SRC-01` (Q2), `SRC-02`, `SRC-03` | `AC-MOB001-multi-repo-01` |
| `REQ-MOB001-multi-repo-02` | `android`/`ios` 与 `web + compact` 用户打开侧边栏 | 当 `layout.platform !== "web"` 时，`CreateMultiRepoSidebarHeaderItem` 与 `AiCreateMultiRepoSidebarHeaderItem` 返回 `null` 隐藏上方重复入口；`web + compact` 沿用 `host-nav-collapse` 折叠去重；两类端别均满足「单一可见主建区入口」判据 | P1（消除双份重复工具栏并释放列表可视高度） | `web + !compact` 维持原有逻辑不变 | `SRC-01` (Q2), `SRC-02`, `SRC-03` | `AC-MOB001-multi-repo-02` |
| `REQ-MOB001-multi-repo-03` | `isMobileOrCompact` 用户操作工作区与会话行尾按钮 | 按已确认方案 A：不依赖 `hovered`，常显触屏友好操作并锁定各行型 `···` 精确菜单语义（移除无确认直接归档）：① 多仓工作区顶行常显 `+`（聚合根新建会话）与 `···`（多仓操作菜单：新增服务、Diff 面板非 compact、移除服务、安全归档工作区）；② 单仓工作区行（单主会话与多根/空单仓）常显 `+`（新建会话）与 `···`（单仓操作菜单：新建会话、单主会话分支明确区分「归档当前会话」与「安全归档工作区」两项独立菜单项、以及满足条件时的「升级为多仓工作区」）；③ 会话行（`DirectWorkspaceAgentRow`）与子会话行（`SubAgentBranch`）常显 `···`，**统一打开会话操作菜单（含「归档会话」项）**，不误触无确认直接归档；所有纯图标按钮含中文 `accessibilityLabel`，热区 `>= 36` CSS px（逻辑 dp）、零重叠、横向溢出 `0px` | P0（解决无悬停导致新建会话/归档/更多操作不可达） | 桌面宽屏保留 `hovered` 替换状态点交互 | `SRC-01` (Q2), `SRC-03` | `AC-MOB001-multi-repo-03` |
| `REQ-MOB001-session-dock-01` | `android`/`ios` 与 `web + compact` 合格主会话用户 | 修复 `activePlatform` 初始硬编码 `"web"` 的首帧竞态（首帧按 `Platform.OS` / `hasWebDom` 保守门控）；`isMobileOrCompact` 端在输入区底部保留 `addComposerPill` 状态胶囊，点击通过 `behavior: { kind: "popover", Content: NativeSessionDockSheet }` 打开宿主原生 Sheet（原生端）或紧凑浮层（`web + compact`） | P0（方案 S1 核心载体） | 子 Agent 会话不渲染胶囊或 Sheet；`web + !compact` 保留 `.sd-card` | `SRC-01` (Q3), `SRC-04` | `AC-MOB001-session-dock-01` |
| `REQ-MOB001-session-dock-02` | `isMobileOrCompact` 用户点击 Sheet 子行或时间线子卡片 | 新增 `SubagentOpenScreen`（`addScreen`），统一覆盖 Sheet 子行、`SubagentTaskCard`、`SubagentResultCard` 三类入口，经 `client.openScreen` 调用 `navigation?.openAgent({ agentId })` 跳转并支持返回主会话；分别处理 5 类异常：① `navigation.openAgent` 缺失、② `openAgent` 抛错/拒绝、③ 空 `agentId`、④ 目标已确认不存在/已归档、⑤ **目标状态查询失联/未知**（区别于已确认不存在/已归档→展示「暂无法确认该子 Agent 状态（连接异常或查询超时）」，提供「重试检查/跳转」与「返回主会话」两项明确操作，不误报已归档） | P0（补齐 `PluginButtonContentProps` 无 `navigation.openAgent` 闭环） | 严禁异常、误报已归档或白屏卡死 | `SRC-01` (Q3), `SRC-04`, `SRC-05` | `AC-MOB001-session-dock-02`, `AC-MOB001-session-dock-04` |
| `REQ-MOB001-session-dock-03` | `isMobileOrCompact` 用户查看全量 HUD 与执行操作 | `NativeSessionDockSheet` 逐项对齐桌面核心能力清单（顶栏 10 项含 HUD 标题、主 HUD 6 项含清洗后阻塞折叠条、排序子列表 12 项含超 3 行/可视区可见滚动引导与 `ScrollView` 手势滚动）；全生命周期（启动、切会话、5s 新高危告警、关闭后仍活跃、离开重进）**零自动弹窗**，主动展开时原地刷新；空工作区/0 子 Agent/加载/失败/权限等待/Host 失联与 4 态安全重试均有明确反馈；补齐 `web + compact` 焦点/读屏/`Escape` 恢复与原生端读屏/返回导航契约 | P0（全量功能对齐且不打扰移动端阅读/输入） | 规则状态、胶囊可见性与 Sheet 打开状态可分别观察 | `SRC-01` (Q4), `SRC-04` | `AC-MOB001-session-dock-03`, `AC-MOB001-session-dock-06` |
| `REQ-MOB001-session-dock-04` | 跨端用户跨重启/切屏保留 HUD 偏好 | 严格白名单仅含 `dismissedIssueKeys`（当前折叠周期保留全部活跃高危键，历史非活跃键去重保留最近上限 `16` 条）与 `blockedExpandedByParent`（收起即删，上限 `64` 条按 LRU 淘汰）。**三端策略**：① `android`/`ios` 走 `scope: "device"`（`deviceUiSettings`），键空间采用 **`hostId + parentAgentId` 复合键**隔离，持久化全部 2 项，经 `250ms` 防抖调 `settings.save()` 成功（更新 `lastSyncedDeviceRevision`）即视为已落盘（卸载前有未落盘补丁尽力 flush 一次）；② `web + !compact` 维持 `9beb913` 基线（仅 `dismissedIssueKeys` 存 `localStorage`，`blockedExpandedByParent` 仅内存态）；③ `web + compact` 与 `web + !compact` 共用 `localStorage` 存 `dismissedIssueKeys`（冷重启与宽窄切换 100% 连续）及同进程内存态 `blockedExpandedByParent`（同页面会话双向切换 100% 连续，冷重启遵循 Web 基线不持久化） | P1（解决 RN 偏好丢失且与 Web 零回归 0 冲突） | 重启后 Sheet 始终默认收起；不跨设备云同步；不跨 Host 共享 | `SRC-01` (Q5), `SRC-04`, `SRC-05` | `AC-MOB001-session-dock-05` |

#### `paseo-multi-repo` 12 类导航底表与抽屉收起规则（`REQ-MOB001-multi-repo-01`）

| # | 导航/操作类别 | 触发形态与目标动作 | `compact === true`（互斥前置，有效分母 11） | `platform !== "web" && !compact`（互斥前置，有效分母 12） | 抽屉 `dismiss` 预期 |
| --- | --- | --- | --- | --- | --- |
| 1 | 打开新建工作区向导 | 折叠/展开工具栏「新建工作区」→ `client.openScreen` | 可达 | 可达 | 打开成功调 `dismiss` 1 次；`client.openScreen` 失败不调用，保留抽屉与错误提示 |
| 2 | 打开 AI 建区向导 | 折叠/展开工具栏「AI 建区」→ `client.openScreen` | 可达 | 可达 | 打开成功调 `dismiss` 1 次；`client.openScreen` 失败不调用，保留抽屉与错误提示 |
| 3 | 固定「新建对话」 | `handleNewChat` → `openProject` / `openWorkspace` | 可达 | 可达 | 跳转成功调 `dismiss` 1 次 |
| 4 | 固定「Bots」 | `handleOpenBots` → `openProject` / `openWorkspace` | 可达 | 可达 | 跳转成功调 `dismiss` 1 次 |
| 5 | 项目分组头 `+` | `handleNewWorkspaceInProject` → `openProject` | 可达 | 可达 | 跳转成功调 `dismiss` 1 次 |
| 6 | 弹窗确认新建会话 | 多仓聚合根/子仓弹窗确认 → 创建并 `openAgent` | 可达 | 可达 | **仅打开弹窗/取消/创建 RPC 失败不调用**；创建成功但 `openAgent` 失败则关闭弹窗、刷新列表展示新建会话并提示跳转失败（不调用 `dismiss`、禁保留表单重提）；创建并跳转成功调 `dismiss` 1 次 |
| 7 | 子仓新建会话（复用 #6 弹窗） | #7 多仓子仓 `+` 保留现有 `CreateSessionModal` 弹窗并经 #6 提交 → 创建并 `openAgent` | 可达 | 可达 | #7 多仓子仓 `+` 保留现有 `CreateSessionModal` 弹窗并经 #6 提交：仅打开/取消/创建 RPC 失败不调用；创建成功但 `openAgent` 失败则关闭弹窗、刷新列表展示新建会话并提示跳转失败（不调用 `dismiss`、禁保留表单重提）；成功跳转调 `dismiss` 1 次 |
| 8 | 单仓新建会话 | 单仓行/菜单新建会话 → 创建并 `openAgent` | 可达 | 可达 | 创建 RPC 失败不调用；创建成功但 `openAgent` 失败则刷新列表展示新建会话并提示跳转失败（不调用 `dismiss`）；成功跳转调 `dismiss` 1 次 |
| 9 | 工作区行点击 | 单仓工作区行或子仓行 → `openWorkspace` | 可达 | 可达 | 跳转成功调 `dismiss` 1 次 |
| 10 | 会话 / 子会话行点击 | 对话、Bots、单仓、多仓或子会话行 → `openAgent` | 可达 | 可达 | 跳转成功调 `dismiss` 1 次 |
| 11 | 多仓 Diff 面板菜单项 | 操作菜单「聚焦多仓 Diff 面板」→ `openWorkspace` | **排除**（`canOpenWorkspaceChangesPanel(true)` 隐藏） | **可达**（宽屏原生菜单可见） | 打开菜单不调用；选中且跳转成功调 `dismiss` 1 次 |
| 12 | 升级为多仓后进入 | 单仓升级多仓向导完成 → `openAgent` / `openWorkspace` | 可达 | 可达 | 向导失败/取消不调用；创建成功但跳转失败则关闭向导、刷新列表展示新工作区并提示跳转失败（不调用 `dismiss`）；完成并跳转成功调 `dismiss` 1 次 |

#### `session-dock` 桌面核心能力逐项对齐清单（`REQ-MOB001-session-dock-03`）

| 区域 | 逐项承接能力（对齐 `SRC-04` §2.1） | 移动端/紧凑端呈现与操作要求 |
| --- | --- | --- |
| 顶栏 | ① 主+子聚合状态灯、② 子 Agent 计数徽标、③ 主会话本轮/总耗时、④ Token 用量摘要、⑤ 高危告警数徽标、⑥ 自动纠偏次数徽标、⑦ 主会话手动 Steer 按钮、⑧ 刷新小模型摘要按钮、⑨ 关闭按钮、⑩ **HUD 标题（主会话标题 / 上下文标题）** | 全部 **10 项**在 `NativeSessionDockSheet` 顶栏完整承接；所有纯图标按钮带中文 `accessibilityLabel` 与 `>= 36` CSS px/dp 热区 |
| 主 HUD 区 | ① 实时规则告警行（`liveIssues`/`evalError`，支持忽略）、② 异常子 Agent 汇总行、③ 目标 `goal`、④ 进度+Todo `progress`、⑤ `AI 复核`（`reviewFindings`）、⑥ 经 `normalizeBlockedText` 清洗的真实阻塞可折叠条（按 `parentAgentId` 记忆展开/收起） | 全部 6 项完整承接；初次加载中/无摘要/刷新失败分别展示明确加载态、空摘要占位或失败重试提示 |
| 排序子 Agent 列表 | ① `getSubagentDockList` 排序、② 状态灯与右侧状态胶囊、③ 行内告警徽标、④ 精简模型名（去首段 provider 前缀）、⑤ 思考档位、⑥ `· 摘要中` 轻标、⑦ Token 分项、⑧ 第 3 行子任务摘要/阻塞、⑨ 点击跳转子 Agent、⑩ 行内手动 Steer、⑪ 归档按钮、⑫ **超出可视区可见滚动引导**（接替桌面端“超过 3 行底部滚动提示”：子 Agent `> 3` 或超出可视区时，Sheet 列表区显式展示条数与滚动引导文案如「共 N 个子 Agent · 上下滑动查看更多」并开启 `ScrollView` 滚动条可见） | 全部 **12 项**能力与 `ScrollView` 手势滚动完整承接；0 子 Agent 时展示明确空态提示 |

### 4.2 字段与组合规则

| REQ / 规则 ID | 业务字段/概念 | 必填条件 / 默认语义 | 合法域与边界 / 单位 | 空、缺失、重复、历史值处理 | 违反时业务结果 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-MOB001-shared-01` | `isMobileOrCompact` 与 `hasWebDom` | `layout` 实时推导；桌面宽屏须显式满足 `platform === "web" && !compact` | `platform ∈ {"android", "ios", "web"}`，`compact ∈ boolean` | `layout` 缺省或首帧迟到时按保守门控（`!hasWebDom` 不得访问 `document`/`window`/`localStorage`） | 误判会导致桌面样式变异或原生端访问 DOM 崩溃 | `AC-MOB001-shared-01`, `AC-MOB001-session-dock-01` |
| `REQ-MOB001-multi-repo-03` | 行尾触屏按钮布局、热区与可访问性 | `isMobileOrCompact` 下常显 | 热区宽/高 `>= 36` CSS px（RN 逻辑 dp），元素重叠 `0`，横向溢出 `0px`；纯图标按钮必带中文 `accessibilityLabel` | 标题过长时文本区截断（`ellipsis`），不得挤压右侧按钮；Web/compact 菜单或弹窗关闭后焦点安全回落 | 重叠、溢出或缺失无障碍标签视作布局/质量失败 | `AC-MOB001-multi-repo-03` |
| `REQ-MOB001-session-dock-04` | `deviceUiSettings` 与 `localStorage` 持久化字段 | 严格白名单：`dismissedIssueKeys`（默认 `[]`）与 `blockedExpandedByParent`（默认 `{}`） | 原生端（`android`/`ios`）键空间为 `hostId + parentAgentId` 复合键，持久化全部 2 项；Web 端仅 `dismissedIssueKeys` 写入 `localStorage`（`session-dock:ui:v1:<agentId>`），`blockedExpandedByParent` 维持同进程内存态（冷重启清空）；`dismissedIssueKeys` 活跃高危键全保留、非活跃键去重上限 `16`；`blockedExpandedByParent` 收起即删、上限 `64` LRU 淘汰；保存成功点为 `250ms` 防抖后 `settings.save()` 成功（更新 `lastSyncedDeviceRevision`） | 内容损坏（非数组/坏 JSON）静默规范化为空态不抛错；**首次读取失败（`status === "error"` / I/O 异常）**以默认空态启动、不阻塞渲染、**禁止立即以空态覆写磁盘已有数据**，待 `reload` 恢复 `ready` 或后续显式变更按修订号安全合并；防抖/在途未完成即强杀或写失败时，当次内存兜底并提示，冷重启恢复至**上一次成功落盘版本**（无历史值则默认空态），且 Sheet 仍默认收起 | 历史脏数据、首次读失败或写入失败不得阻断 Sheet 渲染，亦不得误覆写磁盘已有数据 | `AC-MOB001-session-dock-05` |

| 决策行 / REQ | 条件组合 | 动作与优先顺序 | 不应发生的业务结果 | 冲突或未覆盖组合 | AC |
| --- | --- | --- | --- | --- | --- |
| `RULE-MOB001-01` / `REQ-MOB001-session-dock-03` | `isMobileOrCompact` + 启动/切会话/5s 新高危告警/关闭后仍活跃/离开重进 | 仅更新底部胶囊状态灯与计数；**保持 Sheet 收起（自动弹窗次数 `= 0`）** | 不得自动拉起 Sheet 打断用户 | 若用户已主动展开 Sheet，原地刷新最新告警与指标 | `AC-MOB001-session-dock-03` |
| `RULE-MOB001-02` / `REQ-MOB001-session-dock-02` | Sheet 子行 / `SubagentTaskCard` / `SubagentResultCard` → `SubagentOpenScreen` | 1) `agentId` 空或目标已确认不存在/已归档 → 展示明确提示与返回按钮；2) **目标状态查询失联/未知** → 展示「暂无法确认该子 Agent 状态（连接异常或查询超时）」，提供「重试检查/跳转」与「返回主会话」；3) `navigation?.openAgent` 存在且调用成功 → 跳转目标子 Agent 并支持返回；4) `openAgent` 缺失或抛错/拒绝 → 渲染降级视图展示 `agentId`、状态与返回按钮 | 不得抛出未捕获异常、卡在空白屏或将状态失联误报为已归档 | 无 `client.openScreen` 时时间线卡片安全降级不可点击 | `AC-MOB001-session-dock-02`, `AC-MOB001-session-dock-04` |

## 5. 异常与恢复口径

| 场景 / REQ | 业务触发条件 | 已确定结果还是结果未知 | 用户/调用方反馈与文案 | 输入/结果保留、重试与补救规则 | 权限/审计要求 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-MOB001-multi-repo-01` | 旧宿主未注入 `dismiss`；弹窗取消/创建 RPC 失败；`client.openScreen` 打开失败/抛错；或**创建 RPC 已成功但后续 `openAgent`/`openWorkspace` 跳转失败** | 缺 `dismiss` 时动作已执行；取消/创建失败/`openScreen` 失败时创建未发生；创建成功但跳转失败时**目标已创建、仅跳转未完成** | 缺 `dismiss` 不弹窗报错；`openScreen`/创建失败保留抽屉并展示错误提示；**创建成功但跳转失败时关闭创建弹窗、提示跳转失败** | 缺 `dismiss` 可通过宿主「X」/系统返回键/手势关闭；取消/`openScreen` 失败/创建失败**不调用 `dismiss()`**，保留抽屉供重试；**创建成功但跳转失败时严禁保留表单允许重复提交——必须关闭创建弹窗、刷新侧边栏列表展示已新建目标，抽屉保持打开供用户直接点击进入** | 无额外权限要求 | `AC-MOB001-multi-repo-01` |
| `REQ-MOB001-session-dock-02` | `navigation.openAgent` 缺失、调用抛错/拒绝、空 `agentId`、目标已确认不存在/已归档，或**目标状态查询失联/未知** | 前 4 类确定无法跳转或目标失效；第 5 类目标真实状态未知 | 前 4 类展示对应降级提示与「返回」；第 5 类展示「暂无法确认该子 Agent 状态（连接异常或查询超时）」，**不误报已归档** | 第 5 类提供「重试检查/跳转」与「返回主会话」两项明确操作；全部 5 类均保留原主会话上下文 | 不暴露敏感凭据 | `AC-MOB001-session-dock-04` |
| `REQ-MOB001-session-dock-03` | `refresh-summary` 失败（幂等读型）；有副作用操作（`trigger-steer`/`archive`）4 态（**明确拒绝**、**超时/断连致结果未知**、**刷新后权威确认已生效**、**刷新后权威确认未执行**）；或**延迟可见/仍未知 / 刷新失败 / Host 失联** | **严格 4 态区分**：读型失败/明确拒绝/权威确认未执行为确定未生效；超时未知、时间线延迟可见或刷新无权威终态均为结果未知；权威确认已生效为确定已生效 | ① 明确拒绝（权限等待/目标不合格）提示原因；② 超时未知提示「操作结果待确认，请先刷新核对状态」；③ 权威确认已生效更新列表；④ 权威确认未执行明确提示未生效；⑤ 延迟可见/仍未知/刷新失败/Host 失联提示失联或待核对 | 读型 `refresh-summary` 直接重试（30s 节流）；**有副作用安全重试契约**：每次 `trigger-steer`/`archive` 关联请求标识或等价服务端幂等去重键（具体协议落 Gate 3）；① 明确拒绝条件未改善前禁盲目重发；② 超时未知**锁定当前目标的 Steer/归档**，仅保留「刷新核对」；③ 刷新返回权威终态确认已生效（`archived`（普通列表缺席不单独作为权威终态）或关联该次请求的 Steer 已落盘）解除待核对态并更新列表，禁重复提交；④ 仅当服务端/权威终态确认该关联请求未执行（或走同去重键幂等重放）才解锁允许二次提交；**若仅因时间线延迟到达、在途未决而暂无可见记录，或 Host 恢复刷新后仍缺权威终态，必须继续保留该目标锁**；⑤ Host 失联/刷新失败禁用全部写操作，保留只读列表与「刷新/重连」入口 | 权限等待中拒绝 Steer 沿用服务端校验 | `AC-MOB001-session-dock-06` |
| `REQ-MOB001-session-dock-04` | ① 内容损坏（非数组/坏 JSON）；② **首次读取失败（`status === "error"` / I/O 异常）**；③ 写入失败或 `250ms` 防抖/在途写入未完成即被 OS 强杀 | ① 内容损坏已降级空态；② 首次读失败未就绪（磁盘可能仍有有效数据）；③ 写失败/未落盘强杀本次内存有效、磁盘为上次成功版本 | ① 内容损坏静默恢复空态；② 首次读失败不阻塞渲染（可静默或轻量提示）；③ 写入失败展示轻量非阻断提示 | 首次读失败**禁止立即以空态覆写磁盘已有数据**，待 `reload` 恢复 `ready` 或用户后续显式变更按修订号安全合并；组件卸载前若有未落盘补丁尽力 flush 一次；写失败或未落盘强杀后，冷重启恢复至**上一次成功落盘版本**（无历史值则默认空态）且 Sheet 默认收起；当次会话内内存态继续可用 | 仅本地设备存储 | `AC-MOB001-session-dock-05` |

## 6. 可量化非功能需求

| REQ ID / 类别 | 场景与负载 | 指标 / 单位 / 分位或统计定义 | 目标与容差 | 测量环境/窗口/样本与方法 | 来源/约束 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-MOB001-multi-repo-03` / 可用性与可访问性 | `390×844` CSS px 窄屏视口（`@2x` 物理像素 `780×1688`）侧边栏单/多仓长标题渲染 | 行尾热区尺寸（CSS px / RN dp）、重叠数、横向溢出像素、纯图标按钮 `accessibilityLabel` 覆盖率 | 热区 `>= 36` CSS px（dp）；重叠数 `= 0`；横向溢出 `= 0px`；无障碍标签 `100%` | Headless Chromium / React Native 布局单测与 `@2x` 渲染核验 | `SRC-03` 方案 A | `AC-MOB001-multi-repo-03` |
| `REQ-MOB001-session-dock-01` / 性能与首帧竞态 | 非 Web 端与 `layout` 迟到场景下插件启动与首批 Agent 同步并发到达 | `activePlatform` 首帧误判为 `"web"` 导致误挂载 DOM 浮层次数 | `0` 次误判与崩溃；越过 `compact` 阈值切换无僵尸 DOM | 无 `document`/`window` 环境首帧同步单测 + Web 视口切换测试 | `SRC-04` §3 | `AC-MOB001-session-dock-01` |
| `REQ-MOB001-shared-01` / 桌面零回归与兼容 | `web + !compact`（视口 `>= 1280×800`）桌面 Web 与 Electron 各自独立对照基线 `9beb913` | 同宿主版本、同主题（暗/亮色）、同数据样本下 `typecheck`/`test` 通过率与**桌面 Web / Electron 各自独立基线对照** | `typecheck` & `test` `100%` 通过（辅助证据）；桌面 Web 与 Electron 宿主各自独立对照零行为/视觉回归（无头环境无法拉起 Electron 时，Electron 观察项须显式记为 `未测/受限`，严禁以浏览器 E2E 冒充） | `paseo-multi-repo/package.json` 与 `session-dock/package.json` 脚本 + ① 桌面 Web Playwright 真实浏览器对照 E2E + ② Electron 桌面端宿主独立核验（runner/fixture 移交 Gate 4） | `SRC-01` (Q1), `SRC-04` §5.2 | `AC-MOB001-shared-01` |

## 7. 验收标准与追溯

| AC ID / REQ | Given：角色、数据、状态与环境 | When：精确业务动作 | Then：可观察结果与禁止结果 | 度量与容差 / 观察入口 | 来源 / 待决 |
| --- | --- | --- | --- | --- | --- |
| `AC-MOB001-shared-01` / `REQ-MOB001-shared-01` | 桌面宽屏（`web + !compact`，`>= 1280×800`，同宿主版本与暗/亮主题，对照基线 `9beb913`）分别在 ① **桌面 Web** 与 ② **Electron 桌面端**运行两插件 | 执行既有侧边栏 `hovered` 替换状态点、快捷键与右键菜单、`host-nav-collapse` 头部入口、`.sd-card` 定位/自动展开/折叠、历史 Web 偏好（`dismissedIssueKeys` 存 `localStorage`，`blockedExpandedByParent` 仅内存态）；并测试 Web 窗口宽度双向越过 `compact` 阈值 | 桌面 Web 与 Electron 两宿主既有行为、视觉与样式均 100% 一致，无移动端逻辑泄漏；越过阈值平滑切换载体、无僵尸 DOM 浮层 | 辅助：`npm run typecheck && npm test` 100% 通过；主证拆分为两项独立留档观察入口：① 桌面 Web 入口（Playwright 真实浏览器对照验收，独立记录）；② Electron 桌面端入口（Electron 宿主独立核验快捷键、右键菜单、hover 替换、头部折叠、`.sd-card` 定位与历史偏好，独立记录；若无头环境无法拉起 Electron，对应观察项须显式记为 `未测/受限`，**严禁仅以浏览器 E2E 冒充 Electron 通过**；runner/fixture 移交 Gate 4） | Q1 / 已确认 |
| `AC-MOB001-shared-02` / `REQ-MOB001-shared-02` | Gate 1–4 全部通过，拆票已按 Batch 1（`paseo-multi-repo`）与 Batch 2（`session-dock`）独立建票 | 推进两批次开发、QA 与独立 CR 交付；进入 Batch 2 编码前核查 `session-dock` 对比图确认 | **Batch 1 必须先于 Batch 2 完成开发、QA 验收与独立 CR 交付**（不依赖 Batch 2 任何实现）；Batch 2 编码前已有 `session-dock` `@2x` 对比图选型确认 | 核对拆票工单、QA 验收归档与独立 CR 交付记录的时间戳先后顺序与图选型记录 | Q6 / 已确认 |
| `AC-MOB001-multi-repo-01` / `REQ-MOB001-multi-repo-01` | 互斥布局前置：① `compact === true`（`android`/`ios` 与 `web + compact`，有效分母 **11 类**，排除第 11 类 Diff 菜单）；② `platform !== "web" && compact === false`（原生宽屏/平板，有效分母 **12 类**，包含第 11 类 Diff 菜单），打开 `MultiRepoSidebar` 并分别覆盖传入 `dismiss` 与 `undefined` | 依次执行 11/12 类成功导航与建区；并分别执行 ① 仅打开弹窗/取消弹窗、② `client.openScreen` 打开失败/抛错、③ 创建 RPC 失败、④ **创建会话/工作区 RPC 已成功但后续 `openAgent`/`openWorkspace` 跳转失败** | ① 传入 `dismiss` 时目标动作执行且 `dismiss` 恰调 `1` 次；② 缺 `dismiss` 时目标动作正常执行不报错且可通过宿主返回路径关闭；③ 仅开弹窗/取消/`client.openScreen` 失败/创建 RPC 失败时 **`dismiss` 调用 `0` 次**且保留抽屉与错误重试；④ **创建成功但跳转失败时必须关闭创建弹窗、刷新侧边栏列表展示已新建目标并提示跳转失败，抽屉保持打开（`dismiss` 调用 `0` 次），严禁保留表单重复提交** | 单测逐类断言 `dismiss` 调用次数（`1` vs `0`）+ 4 类失败恢复单测（含防重复创建）+ 无 `dismiss` 降级单测 + Android 真机抽屉收起核验 | Q2 / 已确认 |
| `AC-MOB001-multi-repo-02` / `REQ-MOB001-multi-repo-02` | 分别在 `android`/`ios` 与 `web + compact` 渲染侧边栏 | 渲染 `CreateMultiRepoSidebarHeaderItem`、`AiCreateMultiRepoSidebarHeaderItem` 与 `MultiRepoSidebar` | `android`/`ios` 两头部组件返回 `null`；`web + compact` 沿用 `host-nav-collapse` 折叠去重；两类端别均满足「单一可见主建区入口」 | 组件单测断言非 Web 返回 `null`、`web + compact` 可见主建区入口数 `=== 1` | Q2 / 已确认 |
| `AC-MOB001-multi-repo-03` / `REQ-MOB001-multi-repo-03` | `isMobileOrCompact`（`390×844` CSS px 窄屏视口，`@2x` 780×1688，无 hover）渲染含长标题的多仓、单仓、会话及子会话行 | 不触发悬停直接检查并点击各行型 `+` 与 `···`，同时测试 `Escape`/关闭按钮焦点回落 | ① 多仓顶行常显 `+`（聚合根新建会话）与 `···`（多仓操作菜单：新增服务、Diff 非 compact、移除服务、安全归档工作区）；② 单仓行常显 `+`（新建会话）与 `···`（单仓操作菜单：新建会话、单主会话明确区分「归档当前会话」与「安全归档工作区」两项独立菜单项、满足条件时「升级为多仓工作区」）；③ 会话行（`DirectWorkspaceAgentRow`）与子会话行（`SubAgentBranch`）常显 `···`，**统一打开含「归档会话」项的操作菜单**（不误触无确认直接归档）；④ 热区 `>= 36` CSS px（dp）、重叠 `0`、溢出 `0px`、纯图标均有中文 `accessibilityLabel`；关闭菜单焦点安全回落 | 单测锁定各行型 `···` 菜单项与入口结果 + `@2x` 布局边界校验（对齐 `option-a-plus-more.png`）+ 无障碍与焦点单测 | Q2 / 已确认 |
| `AC-MOB001-session-dock-01` / `REQ-MOB001-session-dock-01` | `android`/`ios`（无 `document`/`window`）及 `web + compact` 合格主会话与子 Agent 会话，含 `layout` 首帧迟到场景 | 同步触发 `reconcilePills()`，随后点击合格主会话底部胶囊 | 首帧按 `Platform.OS` / `!hasWebDom` 保守门控，`0` 次误走 DOM 分支或崩溃；合格主会话渲染底部胶囊，点击打开 `NativeSessionDockSheet`（`popover`）；子 Agent 会话不渲染胶囊 | 无 DOM 首帧竞态单测 + 胶囊注册与点击弹出 Sheet 单测（`web + compact` 宿主容器实态待 Gate 2 补证） | Q3 / 已确认 |
| `AC-MOB001-session-dock-02` / `REQ-MOB001-session-dock-02` | `isMobileOrCompact` 且宿主注入有效 `navigation.openAgent` | 分别从 ① Sheet 子行、② `SubagentTaskCard`、③ `SubagentResultCard` 点击有效子 Agent | 三入口均经 `SubagentOpenScreen` 调用 `navigation.openAgent({ agentId })` 1 次，目标子 Agent 会话可见且支持返回主会话 | 单测覆盖三类入口参数、跳转成功可见结果与返回主会话路径 | Q3 / 已确认 |
| `AC-MOB001-session-dock-03` / `REQ-MOB001-session-dock-03` | `isMobileOrCompact` 合格主会话（含 0 子 Agent、`<= 3` 子 Agent 与 `> 3` 子 Agent/超出可视区样本） | 依次经历：① 启动加载、② 切换主会话、③ 5s 周期产生新高危告警、④ 主动关闭 Sheet 后告警仍活跃、⑤ 离开重进该主会话；随后主动点击胶囊展开 Sheet | 5 种状态迁移中 **Sheet 均保持收起（自动弹窗次数 `=== 0`）**，胶囊灯与计数实时更新；主动展开时原地刷新告警，完整展示对齐清单（顶栏 **10 项**含 HUD 标题、主 HUD 6 项、排序子列表 **12 项**与 `ScrollView` 手势滚动）；当子 Agent `> 3` 或超出可视区时，显式展示条数与滚动引导文案（如「共 N 个子 Agent · 上下滑动查看更多」）且 `ScrollView` 滚动条可见 | 全周期状态机单测（分别观察规则状态、胶囊可见性与 Sheet 状态）+ Sheet 10/6/12 项全量清单及 `> 3` 可见滚动引导单测 | Q4 / 已确认 |
| `AC-MOB001-session-dock-04` / `REQ-MOB001-session-dock-02` | `isMobileOrCompact` 下从三类入口进入 `SubagentOpenScreen` | 分别模拟：① `navigation.openAgent` 缺失、② `openAgent` 抛错/拒绝、③ 空 `agentId`、④ 目标已确认不存在/已归档、⑤ **目标状态查询失联/未知** | 前 4 类不抛未捕获异常、不白屏，展示对应降级提示与「返回」并保留原主会话上下文；第 5 类**不误报已归档**，展示「暂无法确认该子 Agent 状态（连接异常或查询超时）」，并提供「重试检查/跳转」与「返回主会话」两项明确操作 | 单测分别覆盖 5 类异常分支并断言降级文案、不误报已归档及重试/返回交互 | Q3 / 已确认 |
| `AC-MOB001-session-dock-05` / `REQ-MOB001-session-dock-04` | 原生端（`android`/`ios`，`scope: "device"`，`hostId + parentAgentId` 复合键）与 Web 端（`web + compact` ↔ `web + !compact` 共用 `localStorage` 存 `dismissedIssueKeys` + 同进程内存态 `blockedExpandedByParent`） | ① 原生端展开 Sheet 忽略告警并展开阻塞条，待 `250ms` 防抖 `settings.save()` 成功（`lastSyncedDeviceRevision` 更新）后不关 Sheet 即冷重启；② 模拟防抖/在途未完成强杀或 `settings.save()` 写失败后冷重启；③ 模拟首次读取失败（`status === "error"` / I/O 异常）后检查磁盘并执行 `reload`/显式变更；④ 验证同设备切换不同 `hostId`、`parentAgentId`、第二设备隔离；⑤ 写入超 16 条非活跃键与超 64 条 `blockedExpandedByParent`；⑥ 注入损坏数据；⑦ Web 端测试同会话宽窄切换与冷重启 | ① 原生端保存成功后冷重启，胶囊可见、Sheet 默认收起且两项偏好完整保留；② 未完成强杀或写失败后冷重启恢复至**上一次成功落盘版本**（无历史值则默认空态），写失败当次内存兜底并给非阻断提示；③ 首次读失败以默认空态渲染、**不以空态覆写磁盘已有数据**，待 `reload` 恢复 `ready` 或显式变更按修订号合并；④ 不同 `hostId`、`parentAgentId` 与设备严格隔离；⑤ 活跃高危键全保留、非活跃超 16 淘汰最旧、阻塞超 64 LRU 淘汰；⑥ 损坏数据静默回退默认态；⑦ Web 端同会话宽/窄屏双向切换两项偏好 100% 连续，冷重启保留 `dismissedIssueKeys`、不保留 `blockedExpandedByParent` | 原生保存分界/强杀恢复/写失败/首次读失败防覆写/`hostId + parentAgentId` 隔离/超限裁剪/坏数据/Web 宽窄连续性与冷重启单测 | Q5 / 已确认 |
| `AC-MOB001-session-dock-06` / `REQ-MOB001-session-dock-03` | `isMobileOrCompact` 下操作 `NativeSessionDockSheet` 与 `SubagentOpenScreen` | 依次模拟：① 空工作区/0 子 Agent、② HUD 加载中/无摘要/刷新失败（直接重试，30s 节流）、③ **明确拒绝**（权限等待/目标不合格）、④ **超时/断连致结果未知**、⑤ **刷新返回关联请求权威终态确认已生效**、⑥ **刷新返回权威终态确认未执行（或同去重键幂等重放）**、⑦ **在先请求延迟可见/仍缺权威终态 / 刷新失败 / Host 失联后重连刷新**；⑧ 分别在 `web + compact` 与 `android`/`ios` 测试 Sheet 与 `SubagentOpenScreen`（含降级态）读屏/键盘/焦点恢复 | ①–② 展示明确空态/加载/失败重试；③ 明确拒绝提示原因，条件未改善前禁盲目重发；④ 超时未知提示「操作结果待确认，请先刷新核对状态」，**锁定当前目标的 Steer/归档**，仅保留「刷新核对」；⑤ 权威确认已生效解除待核对态并更新列表，禁重复提交；⑥ 仅当权威确认该关联请求未执行（或走同去重键幂等重放）才解锁二次提交；⑦ **延迟可见（时间线暂无记录但缺权威终态）或 Host 恢复刷新后仍未确认时，必须继续保留该目标锁**；Host 失联/刷新失败禁用全部写操作并保留只读列表与重连入口；⑧ `web + compact`：打开 Sheet 具 `accessibilityLabel="会话监控面板"` 与 dialog 语义、焦点移入，`Escape`/关闭后焦点回落触发胶囊；进入 `SubagentOpenScreen`（含降级态）初始焦点移入可读标题/状态区（`accessibilityRole="header"` 与可读降级文本），返回后焦点恢复主会话安全区；`android`/`ios`：全部按钮具中文 `accessibilityLabel` + `accessibilityRole="button"`，Sheet 标题、桥接页标题与降级反馈区均具读屏可识别语义（`accessibilityRole="header"` / `accessibilityLiveRegion="polite"`），系统返回键/下拉关闭恢复主会话交互（物理键盘 Tab 焦点环在纯触屏原生端记 `N/A：以系统读屏与原生返回导航为准`） | 关联请求/去重键 4 态安全重试与延迟锁存状态机单测 + 分端别（Web 紧凑焦点与原生读屏语义）无障碍单测 | Q4 / 已确认 |

需求至测试的逐步追溯：`REQ/AC → 02 IMP/RISK → 03 CONTRACT/DEC → 04 TC → DATA/MOCK → 各服务EVID`。后续文档补充关联，不在 PRD 预填“验证通过”。

## 8. Gate 1 与评审记录

- [x] 业务来源、范围、非目标、角色及权限已明确，无阻塞业务待决（Q1–Q6 与方案 A 已于 `2026-12-02` 获用户确认）。
- [x] 规则、异常、结果未知时的处置和可量化 NFR 均有 AC。
- [x] `qa` 已审查需求可测性；适用图已填写，N/A 有理由（`2026-12-02` `qa` 可测性审查 `PASS`，报告 `/tmp/opencode/mob001-gate1-qa-v0.4.md`）。
- [x] 用户已确认修订版业务含义及 AC，审批绑定本次 `v0.4` 内容指纹和关联基线 `9beb913`（`2026-12-02` 用户正式批准 `v0.4` SHA-256 `44ebd8641966a64a5207968aa8ecc6b01d095290f1e3e61679a6ec3ea8b0239d`，并选定 `session-dock` 方案 `S1-A` 一体化滚动 Sheet）。

| 评审版本 | 作者 | 评审人/独立性 | 用户确认记录 | 日期 | 结论与问题处置 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v0.1` | `easy` | `cr`（非作者独立只读评审，报告 `/tmp/opencode/mob001-gate1-cr-v0.1.md`） | 用户已于 `2026-12-02` 确认 Q1–Q6 与方案 A 样例图 | `2026-12-02` | `CHANGES_REQUESTED`：P0 0 项、P1 8 项（S01–S05、T01–T03）、P2 2 项 | `v0.1` SHA-256 `826dab93d80daf4a7f94e544d9ed663b3a1bfa8f51355bce94ac1a3a6962dc3b`（基线 `9beb913`） |
| `v0.2` | `easy` | `cr`（非作者独立只读增量复审，报告 `/tmp/opencode/mob001-gate1-cr-v0.2.md`） | 继承 `2026-12-02` Q1–Q6 与方案 A 确认 | `2026-12-02` | `CHANGES_REQUESTED`：P1 S01/S05/T02 已关闭，余 6 项 P1（S02、S03、S04、T01、T03、N01）与 1 项 P2（N02） | `v0.2` SHA-256 `0911dea1d59ef70ebe7b8d7a1faa902460a6f86d5bc77e7bc2cabcde3e9df084`（基线 `9beb913`） |
| `v0.3` | `easy` | `cr`（非作者独立只读定向复核，报告 `/tmp/opencode/mob001-gate1-cr-v0.3-targeted.md`） | 继承 `2026-12-02` Q1–Q6 与方案 A 确认 | `2026-12-02` | `CHANGES_REQUESTED`：N01/S04/S02/S03/T01 全部关闭（5/6），仅余 T03 两点细节（延迟可见锁存 + 分端桥接页降级焦点/读屏） | `v0.3` SHA-256 `920fe09015ab5588b17780be997fe774c9612e6004371a56462048ccd6de34a2`（基线 `9beb913`） |
| `v0.4` | `led`（最小 review 收口） | `led` 核验闭合 T03 最后两点；`qa` 可测性审查 `PASS`（报告 `/tmp/opencode/mob001-gate1-qa-v0.4.md`，全部 11 条 AC 通过） | 用户于 `2026-12-02` 正式批准 `v0.4` 并选定 `session-dock` 方案 `S1-A` 一体化滚动 Sheet | `2026-12-02` | `Approved`：CR 累计 9 项 P1 全部闭环，`qa` 可测性 `PASS`，用户批准移交 Gate 2 | `Approved v0.4` SHA-256 `44ebd8641966a64a5207968aa8ecc6b01d095290f1e3e61679a6ec3ea8b0239d`（基线 `9beb913`；本行系批准后登记元数据与评审记录，登记后 SHA-256 见 Gate 2 交付记录） |
