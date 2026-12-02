# 01 · 产品需求文档：侧边栏按状态排序与未活跃会话默认折叠（SSF-001）

> 先读 [使用与来源索引](README.md) 的落点、状态、ID 和门禁约定。本文回答业务“为什么、为谁、做到什么”，实现边界、协议和部署设计分别进入 [02](02-impact-analysis.md) / [03](03-tech-spec.md)。参考 S01（ISO/IEC/IEEE 29148:2018）公开需求工程范围作团队适配，不宣称为官方 PRD 模板或全面符合标准。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `SSF-001`（本地 Markdown 规格驱动；无外部 Issue Tracker） |
| 文档视角 / 归属服务 | 单仓 · `paseo-multi-repo`（`session-dock` 已于 `397fe0c` 独立完成子 Agent 排序，不在本期改动范围） |
| 文档 ID / 模板修订 | `DOC-SSF001-01` / `v2.0` |
| 文档版本 / 源码基线 | `v1.3`（依据 R3 复核 `cr-spec-gate1-4-r3-verify.md` 消除 §3 旅程与 DM-02/AC-08 共享祖先切换表述冲突并修正检查项版本号）/ 源码基线 `397fe0c2967859b3940b0903b02be72375447583` |
| 文档状态 | `Approved`（`led` 核验 R1/R2/R3 全部阻塞闭环，绑定 `v1.3` 指纹 `6fd6c51ef9745cb44741d511c4aaae59dc87e2559ea74bfda185480432bf317c`） |
| 作者 / 责任人 | `led`（顶层主控，Antigravity） |
| 贡献人 / 各服务设计人 | `fe`（`paseo-multi-repo` 现状核验与技术方案）、`qa`（可测性复核 `/tmp/opencode/paseo-sidebar-status-sort/qa-design-review.md` 与 `04-test-plan.md`） |
| 独立评审人 / led 核验人 | `cr`（独立 `reviewer` Agent，R1 `cr-spec-gate1-4.md`、R2 `cr-spec-gate1-4-r2.md`） / `led` |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [02 影响分析](02-impact-analysis.md)（`v1.3`）、[03 技术方案](03-tech-spec.md)（`v1.3`）、[04 测试方案](04-test-plan.md)（`v1.3`） |
| 共享总纲 / 共享契约 | `N/A`（单仓单插件 `paseo-multi-repo` 变更，不涉及跨仓共享总纲） |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/sidebar-status-sort-fold`（Paseo workspace `wks_1a68110b27e8366f`，branch `feat/sidebar-status-sort-fold`） |
| 适用 / 裁剪 | 全文适用；§2.1 权限模型按本地桌面/Web 插件单用户模型裁剪，无多租户认证 |
| Gate / 审批对应版本 | `Gate 1` / 待定向复核关闭后绑定 `v1.2` 文件 SHA-256（源码基线与规格指纹分离登记） |

### 0.1 来源、假设与待决问题

| 来源 ID | 来源链接/文件及版本 | 可核实的业务事实 / 置信依据 | 关联 REQ/AC | 假设或未确认项 | 适用/裁剪理由 | 责任人/解决条件 |
| --- | --- | --- | --- | --- | --- | --- |
| `SRC-SSF001-01` | 用户原需求及现场截图（2026-12-02 会话首条消息） | 侧栏空闲多仓排在运行中多仓前；单仓工作区与多仓下大量灰点历史会话平铺占用纵向空间，导致运行中/待处理会话不易定位 | `REQ-SSF001-paseo-multi-repo-01..07` | 无 | 全量采纳 | `led`（已由用户确认） |
| `SRC-SSF001-02` | 用户 6 项业务口径确认（2026-12-02 表单提交） | 1) 状态优先级：`待审批 → 报错 → 运行中 → 已完成待查看 → 空闲`；2) 仅灰点空闲折叠；3) 「按状态」设为新默认排序；4) 所有排序模式均默认折叠未活跃；5) 覆盖工作区/多仓内会话 + 项目下纯空闲工作区；6) 全未活跃时全部收进折叠条 | `REQ-SSF001-paseo-multi-repo-01..08` | 无（老用户兼容迁移与回滚边界已在 `02`/`03` `v1.1` 锁定） | 全量采纳 | `led`、`fe` |
| `SRC-SSF001-03` | 用户视觉方案确认（2026-12-02 回复，基于 `/tmp/opencode/paseo-sidebar-status-sort/mockups/comparison-overview.png`） | 确认采用 **方案 A：树枝内联轻折叠条**（沿树连接线轻盈收拢，无重边框，文案 `未活跃会话 · N` / `未活跃工作区 · N`，与现有 `运行中的下级会话：1 · 已折叠：1` 风格一致） | `REQ-SSF001-paseo-multi-repo-04..06`, `AC-SSF001-paseo-multi-repo-05..08` | 无 | 全量采纳 | `fe` 实施、`qa` 实拍对比验收 |
| `SRC-SSF001-04` | 现状调研报告 `/tmp/opencode/paseo-sidebar-status-sort/research-as-is.md` 与 CR 首轮审查 `/tmp/opencode/paseo-sidebar-status-sort/cr-spec-gate1-4.md`（基线 `397fe0c`） | 已核实 4 档排序工具条、五档 `URGENT` 定义、`Date.parse` 时间解析、普通零会话工作区决策 C 过滤、跨仓归位后代父链、既有祖先折叠门及 BO-02 搜索禁折红线 | `REQ-SSF001-paseo-multi-repo-01..08` | 无 | 全量采纳 | `led`、`fe`、`qa` |

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**（静态核查 · 基线 `397fe0c`）：`paseo-multi-repo` 侧边栏目前支持 4 档排序（`default` 当前顺序、`recent_activity` 最近活跃、`newest` 最新创建、`name` 按名称），默认 `default`。多仓工作区、单仓项目组内工作区、以及多仓/单仓工作区内部会话均不支持按运行/紧急状态排序；且工作区/多仓下的全部历史空闲会话与项目组内的纯空闲工作区全部平铺展开，导致活跃/待处理会话被大量灰点历史项挤出首屏。
- **业务问题**：用户在多仓与多工作区并行协作多个 Agent 时，无法一眼识别哪些项目、工作区或会话处于待审批、报错、运行中或已完成待查看状态，需要频繁滚动查找并手动穿透大量空闲历史会话。
- **期望结果**：侧边栏新增「按状态」排序并作为默认排序，顶层项目/多仓、项目内工作区、工作区/多仓内会话及同级子会话统一按「状态紧急度 → 同状态最近活跃时间倒序」排列；同时在所有排序模式下，工作区/多仓内的灰点空闲会话与单仓项目下的纯空闲工作区默认折叠为轻盈内联折叠条（方案 A），既不遮挡当前正在查看的会话（含深层子会话）和搜索结果，又允许按作用域独立展开/收起。

| 目标 ID | 成功指标与计算口径 | 当前基线 / 来源 | 目标值与单位 | 观察窗口与样本条件 | 关联 REQ/AC / 责任人 |
| --- | --- | --- | --- | --- | --- |
| `GOAL-SSF001-01` | 活跃优先定位准确率：满足「高紧急度状态项始终排在低紧急度之前，同状态按最近活跃时间倒序」的测试矩阵通过率 | 基线无 `status` 排序模式（0%） | `100%`（全部单测 + E2E 矩阵通过） | 隔离 worktree 单测与真实浏览器 E2E | `REQ-SSF001-paseo-multi-repo-01..03` / `fe`, `qa` |
| `GOAL-SSF001-02` | 空闲视觉减噪与零误隐：非选中、非搜索态下灰点未活跃项默认折叠率 100%，且当前选中项（含深层子会话）/搜索命中项/含任意活跃后代（含跨仓归位后代）父会话 0% 被误折叠 | 基线未活跃项 0% 折叠（全量平铺） | 默认折叠 `100%`，误隐藏率 `0%` | 隔离 worktree 单测与真实浏览器 E2E | `REQ-SSF001-paseo-multi-repo-04..07` / `fe`, `qa` |
| `GOAL-SSF001-03` | 桌面与窄屏零布局回归：真浏览器 E2E 零水平溢出、零文本/热区交叠、树线无断悬、零新增控制台错误 | 既有 E2E 门禁（`overlap=0, overflow=0`） | `0` 交叠、`0` 溢出、`0` 控制台报错 | 真浏览器 E2E（`1280×800` 与 `390×844`） | `REQ-SSF001-paseo-multi-repo-08` / `qa` |

### 1.2 范围与明确不做

| 范围项 | 本期包含 | 本期不包含 | 对外可见变化 / 兼容约束 | 关联 REQ / 决策来源 |
| --- | --- | --- | --- | --- |
| 排序模式扩展 | `SidebarSortMode` 新增 `"status"`（「按状态」），成为新的默认排序，接入工具栏 `↑↓` 菜单、设置页与 Web/Native 双向持久化 | 不删除既有 4 档排序（`default` / `recent_activity` / `newest` / `name`） | 未配置过排序的客户端默认走 `"status"`；Web 历史未迁移自动写盘 `"default"` 一次性升级为 `"status"`，其余合法值与迁移后手选 `"default"` 永久保留；Native 既有显式 `"default"` 保持、坏值读取安全恢复 `"status"`（详见 `03` §3.2 & §6） | `REQ-SSF001-paseo-multi-repo-01`, `SRC-SSF001-02` |
| 排序作用层级 | 顶层统一列表（项目分组与多仓混排）→ 项目组内工作区 → 多仓根会话/子仓归位会话 → 单仓工作区根会话 → 同级子 Agent 树 | 1) 自由对话与 Bots 固定置顶区不参与排序重排；2) 多仓子仓行（`repoGroups`）保持 `meta.repos` 定义顺序，仅排各子仓内部会话；3) 不改变既有普通零会话单仓工作区的可见性过滤规则（决策 C，见 `sidebar-model.ts:1700-1705`） | 保持 BO-01/BO-02 与既有 `sidebar-sort` 置顶契约及工作区过滤口径不被破坏 | `REQ-SSF001-paseo-multi-repo-02..03`, `SRC-SSF001-04` |
| 未活跃默认折叠 | 所有排序模式下，将仅 `done`（灰点无提醒）的未活跃主会话（多仓聚合根区、多仓各子仓、单仓多会话工作区）及单仓项目组内可见的纯空闲工作区默认折叠为方案 A 树枝内联折叠条；两级独立展开 | 1) 不折叠自由对话区、Bots 区内会话；2) 不更改已有父会话下级子 Agent 树的手动折叠持久化机制（沿用 `expandedParentAgents`），仅在选中深层子会话时做渲染期自动展开穿透；3) 不改 `session-dock` 插件 | 全部会话/工作区均空闲时全部收进当前作用域折叠条；当前选中项（含跨层级深层子会话）与搜索命中项渲染期自动豁免展开，切走/清空后恢复各层原态 | `REQ-SSF001-paseo-multi-repo-04..07`, `SRC-SSF001-02`, `SRC-SSF001-03` |
| 视觉与跨端 | 采用方案 A 树枝内联轻折叠条与树线末端对齐，适配亮色/暗色主题与桌面/紧凑窄屏热区要求，并保留搜索期间禁用手动折叠的防延迟翻转保护 | 不重新设计顶栏按钮整体布局或重构 `MultiRepoSidebar` 无关卡片样式 | 工具栏 `↑↓` 菜单首项为「按状态」，按钮仅在偏离新默认 `"status"` 时高亮强调色；折叠条遵守现有图标白名单与 AST 守卫 | `REQ-SSF001-paseo-multi-repo-08`, `SRC-SSF001-03` |

涉及端与服务归属：`paseo-multi-repo` 前端客户端（Web / React Native Web 与 Native 共享逻辑及设置页）与插件共享 Schema（`shared/schema.ts`）；无独立后端 BFF 或数据库迁移。

## 2. 用户、角色、权限与术语

### 2.1 角色及权限边界

| 角色 / 租户范围 | 允许入口与操作 | 资源可见范围 | 条件与禁止操作 | 失效/越权后的业务行为 | AC |
| --- | --- | --- | --- | --- | --- |
| Paseo 本机桌面/Web/Native 使用者（单用户） | 侧边栏工具栏 `↑↓` 排序菜单、插件设置页排序选项、点击侧栏各层级未活跃折叠条展开/收起、输入搜索词临时展开 | 当前宿主已授权加载的所有非隐藏工作区与非后台会话（含受管 Bots 白名单，普通无 meta 非当前 0 会话工作区仍按既有决策 C 过滤） | 搜索态下禁止手动改写折叠态（防清空搜索后状态漂移）；禁止因折叠逻辑触发会话/工作区归档或删除副作用 | 持久化读取损坏/未知排序值时安全降级为默认 `"status"`（Web 清洗、Native 读 Schema 恢复不进 `invalid` 锁死），不崩溃、不丢失其他 UI 状态 | `AC-SSF001-paseo-multi-repo-01`, `AC-SSF001-paseo-multi-repo-09`, `AC-SSF001-paseo-multi-repo-11` |

### 2.2 统一业务语言

| 中文术语 | 统一标识 | 定义 / 取值域 / 时间语义 | 权威业务归属 | 既有词表与版本 / 差异 |
| --- | --- | --- | --- | --- |
| 侧栏排序模式 | `SidebarSortMode` | 枚举：`"status"`（按状态，默认）\| `"default"`（当前顺序）\| `"recent_activity"`（最近活跃）\| `"newest"`（最新创建）\| `"name"`（按名称） | `paseo-multi-repo/shared/schema.ts` | 在现有 4 档基础上新增 `"status"` 并提升为默认 |
| 状态紧急度分档 | `StatusBucket` (`Bucket`) | 5 档有序枚举：`needs_input`(0·待审批·橙) < `failed`(1·报错·红) < `running`(2·运行中·蓝) < `attention`(3·已完成待查看·绿) < `done`(4·空闲·灰) | `paseo-multi-repo/client/sidebar/sidebar-status.ts` | 复用既有 `URGENT` 顺序，与 `session-dock` 差异已由用户明确选定本顺序 |
| 节点有效状态 | `EffectiveBucket` | 用于排序与未活跃折叠的统一紧急度：会话节点沿**完整同 Host、断环父链**自底向上聚合自身 `agentBucket` 与全部后代（**包含多仓中归位至子仓的跨仓后代**）的最高紧急度；单仓/多仓工作区取 `workspace.indicator` 与其下全部会话的最高紧急度；项目组取组内全部可见工作区有效状态的最高紧急度。*注：父分支展开时原父行右侧圆点仍保持既有 UI 语义（展开时不把子孙圆点叠进父行圆点）* | `paseo-multi-repo/client/sidebar/sidebar-status.ts`, `sidebar-model.ts` | 确保含任意活跃后代（含跨仓归位后代）的父会话及工作区永不被误判为 `done` |
| 活跃项 / 未活跃项 | `ActiveItem` / `InactiveItem` | `EffectiveBucket !== "done"` 为活跃项（默认展开展示）；`EffectiveBucket === "done"` 为未活跃项（默认折叠）。项目组内仅对既有可见工作区（含多根/单根及有 `meta` 的 1-repo 容器；普通 0 会话非当前无 `meta` 工作区仍按既有决策 C 过滤）执行分组折叠 | 本 PRD (`SRC-SSF001-02`) | 已与基线 `sidebar-model.ts:1700-1705` 对齐 |
| 最近活跃时间 | `ActivityTimestampMs` | 沿用现有 `Date.parse` 可解析时间语义（非严格正则）：会话取 `parseTimestampMs(lastActivityAt) ?? parseTimestampMs(createdAt)`（`lastActivityAt` 缺失或不可解析时回退 `createdAt`）；工作区取 `max(workspace.lastPromptAt, allAgents.ActivityTimestampMs) ?? workspace.createdAt`；项目组取 `max(entries.ActivityTimestampMs)`；双缺失为 `null` 排同档末尾 | `paseo-multi-repo/client/sidebar/sidebar-model.ts` | 沿用现有 `recent_activity` 时间解析口径 |
| 未活跃折叠条 | `InactiveFoldRow` | 方案 A 树枝内联轻折叠条：会话级文案 `未活跃会话 · N`，工作区级文案 `未活跃工作区 · N`，展开/收起由左侧 `ChevronRight`/`ChevronDown` 图标切换，计数 `N` 始终等于本作用域内可折叠（非豁免）未活跃项数量 | 本 PRD (`SRC-SSF001-03`) | 新增 UI 元素 |

## 3. 业务旅程与可观察状态

```mermaid
flowchart LR
    U["使用者打开侧边栏"] --> S["按有效排序模式重排各层级<br/>默认：按状态→最近活跃倒序"]
    S --> P["划分活跃项与未活跃项<br/>仅 effectiveBucket == done 为未活跃"]
    P --> E{"命中豁免条件？<br/>当前选中 / 搜索态 / 用户手动展开"}
    E -->|未命中| F["活跃项在上方展开<br/>未活跃项收进方案 A 轻折叠条"]
    E -->|非搜索态命中选中| X["渲染期自动展开全部祖先折叠门<br/>选中项留在可见区，其余未活跃仍在折叠条"]
    E -->|搜索态或手动展开| O["渲染期临时展开或按手动展开态显示全部项<br/>搜索态禁用折叠条防漂移"]
    F --> C["点击折叠条或切换 ↑↓ 排序菜单"]
    C --> U
```

| 旅程步骤 | 角色 / 触发条件 | 输入与可见内容 | 系统业务动作 / 用户反馈 | 中断、重入或撤销规则 | REQ/AC |
| --- | --- | --- | --- | --- | --- |
| 1. 默认打开侧栏 | 使用者进入 Paseo 或刷新页面 | 未手动切过排序时默认处于「按状态」 | 顶层项目/多仓、项目内工作区、工作区/子仓下会话及同级子会话均按 5 档状态 + 同档最近活跃时间倒序排列；灰点未活跃项默认收进各自作用域折叠条 | 刷新页面后用户选择的排序模式持久化保留；默认未活跃折叠在冷启/刷新时重新生效 | `REQ-SSF001-paseo-multi-repo-01..05`, `AC-SSF001-paseo-multi-repo-01..05` |
| 2. 切换排序模式 | 点击工具栏 `↑↓` 或进入插件设置页 | 5 档菜单首项为「按状态」，后接「当前顺序 / 最近活跃 / 最新创建 / 按名称」 | 即时重排并同步持久化（Web `ui-store` / Native `sidebar_sort`），设置页与侧栏菜单双向一致；无论选哪档排序，未活跃默认折叠策略持续生效；工具栏 `↑↓` 仅在偏离新默认 `"status"` 时高亮强调色 | 随时可切回任一排序模式；按 Escape 或点击遮罩关闭菜单不改配置 | `REQ-SSF001-paseo-multi-repo-01`, `REQ-SSF001-paseo-multi-repo-04`, `AC-SSF001-paseo-multi-repo-01`, `AC-SSF001-paseo-multi-repo-05` |
| 3. 展开/收起未活跃折叠条 | 点击 `未活跃会话 · N` 或 `未活跃工作区 · N` | 树枝内联折叠条（方案 A） | 两级独立展开：点开项目「未活跃工作区」露出纯空闲工作区（单根工作区直接为紧凑会话卡，多根工作区露出工作区头及其内部「未活跃会话」折叠条，再点内条展开其会话）；展开后内部遵循当前排序，箭头翻为 `▾`；再点收起 | 折叠条展开态互不干扰（不同项目/工作区/子仓独立控制）；不误触发工作区打开或会话导航 | `REQ-SSF001-paseo-multi-repo-05..06`, `AC-SSF001-paseo-multi-repo-06..07` |
| 4. 查看选中未活跃会话（含深层子会话） | 用户点击打开或从外部路由/通知跳转到某条灰点未活跃会话或其深层子 Agent | 目标会话处于 `done`，可能位于多层折叠祖先（项目组/多仓/子仓/折叠父会话/未活跃折叠条）之下 | 非搜索态下，系统在渲染期自动穿透展开该目标的全部祖先折叠门并豁免对应未活跃折叠条，保证目标行真实渲染并高亮选中；同组其余未活跃项仍留在折叠条内且计数扣除豁免项（扣至 0 则隐藏折叠条） | 切至共享祖先内的另一目标时仅撤销原目标独占的临时穿透展开，共享祖先继续保持展开；切离全部共享祖先（或切至无需临时展开的顶层目标如自由对话）后，原路径全部临时展开退出、原祖先恢复各自手动态，无持久化脏状态 | `REQ-SSF001-paseo-multi-repo-07`, `AC-SSF001-paseo-multi-repo-08` |
| 5. 搜索历史未活跃会话 | 在侧栏搜索框输入关键词 | 匹配某工作区/会话（沿用既有工作区上下文搜索投影，非匹配搜索优先于非匹配当前选中） | 搜索期间，命中的工作区/分支下未活跃项渲染期临时展开可见（绝不写存储），且若存在可折叠未活跃项则折叠条呈现禁用态（`disabled` + `opacity: 0.45` + 点击/键盘无效）防延迟翻转 | 清空搜索框后严格恢复搜索前各层原折叠/原展开状态 | `REQ-SSF001-paseo-multi-repo-07`, `AC-SSF001-paseo-multi-repo-09` |
| 6. 会话状态动态变化 | 某空闲会话（或其后代）变为活跃，或运行中会话变为 `done` | 宿主推送新快照 | 变活跃时立即浮出折叠条并按新状态顺位上移；变为 `done` 且非当前选中、未被手动展开时自动归入未活跃折叠条并更新计数 | 无需手动刷新，响应式即时生效 | `REQ-SSF001-paseo-multi-repo-02`, `REQ-SSF001-paseo-multi-repo-04`, `AC-SSF001-paseo-multi-repo-10` |

### 3.1 有 UI 时的交互状态

适用性：适用于 `paseo-multi-repo` 侧边栏（Web 与 Native）及插件设置页排序选择器。

```mermaid
stateDiagram-v2
    state "默认折叠（仅露活跃项 + 选中豁免项）" as Folded
    state "手动展开（展示当前作用域全量项）" as Expanded
    state "搜索临时展开（禁用手动切换）" as SearchTemp
    [*] --> Folded
    Folded --> Expanded: 用户点击折叠条（非搜索态）
    Expanded --> Folded: 用户再次点击折叠条（非搜索态）
    Folded --> SearchTemp: 输入搜索词命中所在上下文
    Expanded --> SearchTemp: 输入搜索词命中所在上下文
    SearchTemp --> Folded: 清空搜索词（原态为折叠）
    SearchTemp --> Expanded: 清空搜索词（原态为展开）
```

### 3.2 有业务生命周期时的状态图

适用性：适用于单个会话/工作区在侧栏中的「活跃展示 ↔ 未活跃折叠」视图生命周期；不改变 daemon 侧 Agent 自身生命周期。

```mermaid
stateDiagram-v2
    state "活跃可见（needs_input / failed / running / attention）" as ActiveVisible
    state "未活跃已折叠（done 且非选中）" as IdleFolded
    state "未活跃豁免可见（done 但当前选中或含选中后代）" as IdleExempt
    [*] --> ActiveVisible: 存在任意非 done 有效状态（含跨仓后代）
    [*] --> IdleFolded: 有效状态为 done 且未命中选中链路
    ActiveVisible --> IdleFolded: 转为 done 且未命中选中链路
    ActiveVisible --> IdleExempt: 转为 done 且命中选中链路
    IdleFolded --> ActiveVisible: 自身或任意后代变为非 done
    IdleFolded --> IdleExempt: 选中该项或其任意后代（渲染期穿透祖先）
    IdleExempt --> IdleFolded: 选中焦点移走且未手动展开
    IdleExempt --> ActiveVisible: 自身或任意后代变为非 done
```

| 当前状态 → 目标状态 | 允许角色/条件 | 禁止迁移 | 并发冲突/重复操作的业务结果 | 可逆性与人工处置 | AC |
| --- | --- | --- | --- | --- | --- |
| `IdleFolded → ActiveVisible` | 自身或任意后代（含跨仓归位后代）变为 `needs_input`/`failed`/`running`/`attention` | 无 | 幂等，总是按最新快照重算 | 完全可逆，取决于实时状态 | `AC-SSF001-paseo-multi-repo-04`, `AC-SSF001-paseo-multi-repo-10` |
| `Folded → Expanded` | 用户点击折叠条且 `!hasSearchQuery` | 搜索态下禁止写入展开态 | 重复点击按 toggle 翻转 | 随时再次点击收起 | `AC-SSF001-paseo-multi-repo-06`, `AC-SSF001-paseo-multi-repo-09` |

## 4. 功能需求与业务规则

### 4.1 需求条目

| REQ ID | 用户/调用方与业务场景 | 必须满足的业务行为 | 优先级及依据 | 约束 / 依赖 / 不做事项 | 来源 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-SSF001-paseo-multi-repo-01` | 使用者打开侧边栏或切换排序 | `SidebarSortMode` 新增 `"status"`（「按状态」），置顶于 5 档排序选项并作为新默认排序；工具栏 `↑↓` 菜单与设置页双向同步并持久化；Web 历史未迁移自动 `"default"` 一次升级、Native 读取非法值安全恢复 `"status"` 不锁死 | P0 · 核心入口 | 不删现有 4 档；不污染 `ui_state` 11 字段隔离红线 | `SRC-SSF001-01`, `SRC-SSF001-02` | `AC-SSF001-paseo-multi-repo-01` |
| `REQ-SSF001-paseo-multi-repo-02` | 使用者在「按状态」模式下浏览顶层与项目内列表 | 顶层统一列表（项目分组与多仓混排）及单仓项目组内可见工作区均按 `EffectiveBucket` 优先级（`needs_input → failed → running → attention → done`）排序；同状态按最近活跃时间倒序，时间缺失排同档末尾，完全相等保持稳定原序 | P0 · 核心排序 | 自由对话与 Bots 仍固定置顶不参与排序；多仓内子仓列表顺序沿用 `meta.repos`；不改既有普通 0 会话工作区过滤（决策 C） | `SRC-SSF001-01`, `SRC-SSF001-02` | `AC-SSF001-paseo-multi-repo-02` |
| `REQ-SSF001-paseo-multi-repo-03` | 使用者在「按状态」模式下浏览项目或多仓下的会话 | 多仓聚合根会话、多仓各子仓归位会话、单仓工作区根会话及各层同级子 Agent 均按 `EffectiveBucket`（沿完整同 Host 断环父链自底向上聚合，**包含跨仓归位后代**）排序，同状态按最近活跃时间倒序 | P0 · 核心排序 | 不破坏父子嵌套层级与归位唯一性；不改 `session-dock` | `SRC-SSF001-01`, `SRC-SSF001-02`, `SRC-SSF001-04` | `AC-SSF001-paseo-multi-repo-03`, `AC-SSF001-paseo-multi-repo-04` |
| `REQ-SSF001-paseo-multi-repo-04` | 使用者在任意排序模式下浏览侧栏 | 在所有 5 档排序模式下，仅 `EffectiveBucket === "done"` 的未活跃项默认折叠；`needs_input`/`failed`/`running`/`attention`（含因本地或跨仓归位后代而继承紧急态的父节点）均保持展开可见 | P0 · 核心减噪 | 含活跃后代的灰点父会话绝不可被判定为未活跃 | `SRC-SSF001-02`, `SRC-SSF001-04` | `AC-SSF001-paseo-multi-repo-04`, `AC-SSF001-paseo-multi-repo-05` |
| `REQ-SSF001-paseo-multi-repo-05` | 使用者展开/查看多仓、子仓、单仓多会话工作区及单仓项目组 | 折叠覆盖 4 处独立作用域：1) 单仓项目组内可见的纯空闲工作区；2) 单仓多根会话工作区内未活跃根会话；3) 多仓聚合根区未活跃根会话；4) 多仓各子仓内未活跃归位会话。保留两级独立展开（项目层与工作区层互不连带强开，单根工作区不双层套娃），每处展开后仍遵循当前排序模式 | P0 · 覆盖完整 | 自由对话与 Bots 置顶区不折叠；空多仓或 0 会话子仓不渲染 `0` 条折叠条 | `SRC-SSF001-02`, `SRC-SSF001-03` | `AC-SSF001-paseo-multi-repo-06` |
| `REQ-SSF001-paseo-multi-repo-06` | 当前作用域下全部成员均为未活跃 | 当前作用域内全部未活跃项统一收进方案 A 轻折叠条（`未活跃会话 · N` / `未活跃工作区 · N`），不强制保留最新 1 条，点击后展开当前作用域全部项（单根空闲工作区直接为紧凑会话卡，多根空闲工作区显示工作区行及其内层会话折叠条） | P0 · 全空闲兜底 | 展开后行高、树连接线与点击导航行为与活跃项一致 | `SRC-SSF001-02`, `SRC-SSF001-03` | `AC-SSF001-paseo-multi-repo-07` |
| `REQ-SSF001-paseo-multi-repo-07` | 使用者选中了某条未活跃会话/工作区（含深层子 Agent），或正在使用侧栏搜索框 | 1) **选中自动可见（非搜索态）**：渲染期沿完整祖先路径自动展开项目组/多仓/子仓/父会话既有折叠门并豁免对应未活跃折叠条，使目标行真实渲染高亮，同组其余未活跃项保持折叠且计数扣除豁免项（为 0 则隐藏折叠条），切走后恢复原态；2) **搜索态优先**：沿用工作区上下文搜索投影，非匹配搜索不因当前选中拉入无关项；命中上下文的未活跃项渲染期临时展开不写存储，若该上下文存在可折叠未活跃项则折叠条禁用（`disabled` + `opacity: 0.45` + 鼠标/键盘无效），清空搜索后恢复搜索前原态 | P0 · 防迷失与防漂移 | 绝不把临时展开写入持久存储或内存手动态 | `SRC-SSF001-02`, `SRC-SSF001-04` | `AC-SSF001-paseo-multi-repo-08`, `AC-SSF001-paseo-multi-repo-09` |
| `REQ-SSF001-paseo-multi-repo-08` | 使用者在亮/暗色主题、桌面/窄屏、Web/Native 环境操作 | 采用方案 A 树枝内联轻折叠条视觉样式与真实树连接线末端对齐：无重边框、次级文字色、清晰 hover/pressed 反馈与无障碍语义，兼容亮暗主题、窄屏 `>=36px` 触控高度、零交叠与零水平溢出；工具栏 `↑↓` 按钮仅在偏离新默认 `"status"` 时高亮强调色，处于 `"status"` 时为常规常态色 | P1 · 体验与兼容 | 遵守 `sidebar-icon-chevron-order` 8 箭头守卫及 `client-icons` 图标白名单 | `SRC-SSF001-03`, `SRC-SSF001-04` | `AC-SSF001-paseo-multi-repo-11`, `AC-SSF001-paseo-multi-repo-12` |

### 4.2 字段与组合规则

| REQ / 规则 ID | 业务字段/概念 | 必填条件 / 默认语义 | 合法域与边界 / 单位 | 空、缺失、重复、历史值处理 | 违反时业务结果 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `RULE-SSF001-01` | `sidebarSortMode` | 缺省默认 `"status"` | `"status" \| "default" \| "recent_activity" \| "newest" \| "name"` | 持久化读取遇 `null`/`undefined`/非法字符串回退 `"status"`（Web 清洗、Native 读 Schema 恢复）；提交校验使用严格枚举拒绝非法值 | 读取静默恢复 `"status"`，非法提交显式拒绝 | `AC-SSF001-paseo-multi-repo-01`, `AC-SSF001-paseo-multi-repo-11` |
| `RULE-SSF001-02` | `StatusBucket` 权重 | 每个节点必有确定权重 | `needs_input=0, failed=1, running=2, attention=3, done=4` | 未知或缺失状态先统一归一为 `done=4` 再由单一权重函数消费 | 安全归类为空闲，不打断排序 | `AC-SSF001-paseo-multi-repo-02`, `AC-SSF001-paseo-multi-repo-03` |
| `RULE-SSF001-03` | `ActivityTimestampMs` | 可选毫秒时间戳 | 有限整数 `number \| null`（接受一切可被 `Date.parse` 解析为有限值的时间字符串） | `lastActivityAt` 缺失或不可解析时回退 `createdAt`；仅两者均缺失/不可解析时为 `null` 并排同档末尾；完全相等保原下标序 | 不产出 `NaN` 破坏比较器传递性 | `AC-SSF001-paseo-multi-repo-02`, `AC-SSF001-paseo-multi-repo-03` |
| `RULE-SSF001-04` | 可折叠未活跃计数 `collapsibleCount` | 仅在 `collapsibleCount > 0` 时渲染 `InactiveFoldRow` | 非负整数；渲染条件 `>= 1` | 为 `0` 时完全不渲染折叠条（含所有未活跃项均被选中豁免而剩余 `0` 条的场景） | 绝不展示 `未活跃会话 · 0` 或无效空壳按钮 | `AC-SSF001-paseo-multi-repo-06`, `AC-SSF001-paseo-multi-repo-08` |

| 决策行 / REQ | 条件组合 | 动作与优先顺序 | 不应发生的业务结果 | 冲突或未覆盖组合 | AC |
| --- | --- | --- | --- | --- | --- |
| `DM-SSF001-01` | `hasSearchQuery === true`（沿用既有工作区上下文搜索过滤） | 匹配的工作区/作用域及其已折叠项目组头、单仓/多仓祖先分支在渲染期临时展开（`expanded=true`），不改写任何手动态；选中豁免对 `collapsibleCount` 的扣除在搜索态同样生效；若 `collapsibleCount > 0` 则渲染禁用态折叠条（`disabled` + `opacity: 0.45`，鼠标坐标点击与键盘均无效）；若 `collapsibleCount === 0`（如无未活跃项或唯一未活跃项正被选中）则不渲染折叠条；非匹配搜索优先于非匹配当前选中 | 不可在清空搜索后把原折叠组永久留在展开态，也不可把原展开组错误收起；不可把不匹配搜索词的当前选中工作区强行塞入搜索结果；不可因项目头原已折叠而遮挡命中项 | 搜索仅命中活跃会话但所在工作区上下文含空闲会话时，按现有工作区上下文展示并禁用折叠条，清空搜索后精准还原原折叠/原展开态 | `AC-SSF001-paseo-multi-repo-09` |
| `DM-SSF001-02` | `hasSearchQuery === false` 且折叠组未手动展开，但组内某项为当前选中项或含当前选中深层子孙 | 按单仓路径（项目组→纯空闲工作区→折叠父会话→孙会话）与多仓路径（多仓→子仓→折叠父会话→孙会话）两条真实平级路径，渲染期自动展开命中路径上的祖先折叠门并豁免对应未活跃折叠条；同组其余非豁免未活跃项继续折叠且计数为 `collapsibleCount`（为 0 则隐藏折叠条）；切到共享祖先内的另一目标时仅撤销不再需要的独占临时展开，切离全部共享祖先后恢复全部原手动态 | 不可隐藏当前正在查看的任何层级会话；不可因选中而把同组无关未活跃项全摊开；不可把渲染期穿透写入持久化状态 | 若用户已手动展开该折叠组，则 `visibleItems` 为完整有序输入（零重复），折叠条显示收起态与一致计数 `collapsibleCount` | `AC-SSF001-paseo-multi-repo-08` |
| `DM-SSF001-03` | 父会话自身为 `done`，但其完整同 Host 父链下存在任意活跃后代（含多仓归位至子仓的跨仓后代） | 父会话 `EffectiveBucket` 自底向上继承全部后代最高紧急度，判定为**活跃**，参与高位排序且不进入未活跃折叠条 | 不可把正在跑/待审批/报错/待查看子 Agent（含跨仓归位子 Agent）的父会话折叠隐藏 | 展开父会话时，父行右侧圆点沿用既有 UI 语义（不叠入已展开的本地子孙圆点），但排序与防折叠始终依据 `EffectiveBucket` | `AC-SSF001-paseo-multi-repo-04` |
| `DM-SSF001-04` | 单仓项目下同时有单根空闲工作区 C 与多根空闲工作区 B | 两者均归入项目组「未活跃工作区」折叠条；展开项目折叠条后：C 直接渲染单会话紧凑卡片（无内层折叠条，禁双层套娃），B 渲染工作区头及其内部「未活跃会话」折叠条（两级独立展开） | 不可在单根工作区 C 内再套一层「未活跃会话」折叠条；不可在展开项目条时破坏普通 0 会话工作区既有过滤规则 | 若用户当前选中 B 的某条空闲会话，渲染期同时穿透项目条与 B 内部会话条，直接展示该选中会话 | `AC-SSF001-paseo-multi-repo-06`, `AC-SSF001-paseo-multi-repo-07`, `AC-SSF001-paseo-multi-repo-08` |

## 5. 异常与恢复口径

| 场景 / REQ | 业务触发条件 | 已确定结果还是结果未知 | 用户/调用方反馈与文案 | 输入/结果保留、重试与补救规则 | 权限/审计要求 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| 本地存储含无效/损坏排序值（`REQ-01`） | Web `localStorage` 或 Native `sidebar_sort` 文档含未知/非枚举值 | 已确定（读取恢复为 `"status"`） | 无打扰弹窗，自动按「按状态」渲染且保持控件可操作（不进入 `invalid` 锁死） | Web 清洗回退 `"status"`；Native 读 Schema 恢复 `"status"`；不丢其余折叠字段 | N/A | `AC-SSF001-paseo-multi-repo-11` |
| Native 排序保存返回 `false` 或抛错（`REQ-01`） | `sidebar_sort` 设备文档 `settings.save` 乐观锁冲突返回 `false` 或拒绝抛错 | 结果未知/保存失败 | 复用既有 `submitSidebarSort` 提示与错误回调 | 调用 `reload()` 恢复最新配置并解锁按钮，不静默吞错 | N/A | `AC-SSF001-paseo-multi-repo-01` |
| 时间戳字段缺失或不可解析（`REQ-02/03`） | 快照中 `lastActivityAt` 不可解析但 `createdAt` 有效，或两者均缺失 | 已确定（单字段降级/双缺失置尾） | 列表正常渲染，无报错 | 单字段非法回退另一有效字段；双缺失按 `null` 排同档末尾并保稳定顺序 | N/A | `AC-SSF001-paseo-multi-repo-02` |
| 搜索期间点击或键盘触发折叠条（`REQ-07`） | `hasSearchQuery === true` 时鼠标坐标点击或 Enter/Space 触发折叠条 | 已确定（安全忽略） | 折叠条呈现禁用态（`opacity: 0.45`） | 不变更任何折叠状态，清空搜索后恢复搜索前原折叠/原展开态 | N/A | `AC-SSF001-paseo-multi-repo-09` |

## 6. 可量化非功能需求

| REQ ID / 类别 | 场景与负载 | 指标 / 单位 / 分位或统计定义 | 目标与容差 | 测量环境/窗口/样本与方法 | 来源/约束 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-SSF001-paseo-multi-repo-08` / 性能容量 | **50 个工作区（合计 200 个会话，平均每工作区 4 个会话，含嵌套子 Agent）** | `buildUnifiedSidebarModel` + 全作用域 `partitionInactiveItems` 单次纯计算中位数耗时（同步记录 P95） | **中位数 `< 20ms`**（零额外网络/IO 请求） | 独立单进程 Node `tsx` 微基准（非并行全量测试噪声环境），预热 10 次 + 实测 50 次取中位数与 P95 | 本机交互流畅要求 | `AC-SSF001-paseo-multi-repo-12` |
| `REQ-SSF001-paseo-multi-repo-08` / 可用性与兼容 | 桌面宽屏（`1280×800`）与移动窄屏（`390×844`）Web 真实浏览器；亮/暗色主题 | 水平溢出、文本/按钮矩形交叠、树线端点对齐、折叠条最小触控高度、控制台错误数 | 溢出 `= 0`、交叠 `= 0`、树线无断悬、桌面高度 `>= 32px` / 窄屏高度 `>= 36px`、新增 console/page error `= 0` | 真实 Google Chrome + 隔离 Paseo daemon E2E | `MEMORY.md` MOB001/BO-02 红线 | `AC-SSF001-paseo-multi-repo-12` |
| `REQ-SSF001-paseo-multi-repo-01` / 兼容与无损回归 | 隔离 worktree `paseo-multi-repo` 全量回归（`npm run check`） | `tsc --noEmit`、E2E 语法检查、全部非基线隔离单测通过率 | `tsc` 0 错、E2E 语法 0 错、全部非隔离单测 **100% 通过（0 新增失败）**；基线 `397fe0c` 既有的 `tests/provisioner.test.ts` 失败树（3 个叶用例 `tracked`/`untracked`/`unpushed` 均带 `Missing expected rejection /ROLLBACK_INCOMPLETE/ rejects` 签名，及其导出的 2 个父汇总 `创建失败补偿保留已改变的 worktree`、`provisioner 真实 Git 仓全链路集成测试`，合计 5 失败）严格按叶路径+签名与父导出关系隔离，**严禁新增任何失败叶用例（含同父下新增失败）**，且如实记录原始退出码不冒充全绿 | 隔离 worktree 内 `cd paseo-multi-repo && npm run check` 与定向全套侧栏单测 | `MEMORY.md` & 基线实测 `EVID-SSF001-05` | `AC-SSF001-paseo-multi-repo-11` |

## 7. 验收标准与追溯

| AC ID / REQ | Given：角色、数据、状态与环境 | When：精确业务动作 | Then：可观察结果与禁止结果 | 度量与容差 / 观察入口 | 来源 / 待决 |
| --- | --- | --- | --- | --- | --- |
| `AC-SSF001-paseo-multi-repo-01` / `REQ-01` | 全新未配置排序偏好的 Web/Native 客户端，及双向入口测试 | 打开侧边栏点击 `↑↓` 按钮，再分别从工具栏与插件设置页切换排序并刷新 | 1) 默认选中「按状态（当前）」，处于 `"status"` 时 `↑↓` 为常规色，切换其他 4 档时高亮强调色；2) 菜单共 5 档，顺序为「按状态 / 当前顺序 / 最近活跃 / 最新创建 / 按名称」；3) 两入口双向修改与 `page.reload()` 后读到一致模式；4) Native `save=false` 或抛错触发错误通知、`reload()` 与解锁；5) 不把 `sidebarSortMode` 写入 `ui_state` | 单测 + 真浏览器 E2E（含双向切换与 `page.reload()`） | `SRC-SSF001-02` |
| `AC-SSF001-paseo-multi-repo-02` / `REQ-02` | 侧栏含 5 档状态混合、同档反插序时间对、单字段非法时间回退、双缺失时间的多仓工作区、单仓项目组及自由对话/Bots | 处于「按状态」排序 | 1) 自由对话与 Bots 仍置顶不变；2) 顶层项目组与多仓严格按 `needs_input → failed → running → attention → done` 排列；3) 同状态按最新活跃时间倒序，非法 `lastActivityAt` 回退 `createdAt`，双缺失排同档末尾，同值保原序；4) 项目组内工作区遵循同样状态→时间排序；5) 多仓内子仓分组顺序保持非字典序的 `meta.repos` 原序 | `sidebar-model` 单测矩阵 + 真浏览器 E2E 全列表 ID 顺序断言 | `SRC-SSF001-02` |
| `AC-SSF001-paseo-multi-repo-03` / `REQ-03` | 多仓聚合根区、多仓子仓、单仓多会话工作区及展开的深层父会话下均含混合状态与反插序时间对的会话 | 处于「按状态」排序 | 每处同级会话严格按 `needs_input → failed → running → attention → done` 排列，同状态按 `parseTimestampMs(lastActivityAt) ?? parseTimestampMs(createdAt)` 倒序；父子嵌套层级保持不变 | `sidebar-model` 单测 + 真浏览器 E2E | `SRC-SSF001-02` |
| `AC-SSF001-paseo-multi-repo-04` / `REQ-03,04` | 1) 单仓/多仓本地子树：`done` 父会话下有 `running`/`needs_input`/`failed`/`attention` 后代；2) 多仓跨仓归位：聚合区 `done` 父会话本地无子，但归位至子仓的后代处于 `running` 或 `needs_input`/`failed`/`attention`；3) 同级纯 `done` 兄弟 | 渲染侧边栏（任意排序模式） | 1) 上述两类含活跃后代的父会话 `EffectiveBucket` 继承全父链后代最高紧急度，**不得**被折进未活跃折叠条，且在「按状态」模式按继承状态排前列；2) 纯 `done` 兄弟正常折叠；3) 展开父分支时既有父行圆点显示语义不变 | `sidebar-model` 单测 + 真浏览器 E2E | `SRC-SSF001-02`, `SRC-SSF001-04` |
| `AC-SSF001-paseo-multi-repo-05` / `REQ-04` | 工作区/项目下同时包含全部 5 档状态的会话及工作区 | 在单测与真浏览器 E2E 中逐一遍历切换全部 5 档排序（`status` / `default` / `recent_activity` / `newest` / `name`） | 全部 5 档下，前 4 种状态均保持可见，仅灰点 `done` 项默认折叠；禁止任何排序模式下把 `needs_input`/`failed`/`running`/`attention` 折进未活跃条 | 单测 + 真浏览器 E2E 逐档验证 | `SRC-SSF001-02` |
| `AC-SSF001-paseo-multi-repo-06` / `REQ-05` | 同时存在：单仓多根工作区、单仓单根空闲工作区 C、多仓聚合根区、多仓子仓、单仓项目组及自由对话/Bots 空闲会话 | 默认加载侧栏并逐一点击各处折叠条展开再收起 | 1) 4 处作用域均渲染方案 A 折叠条（`未活跃会话 · N` / `未活跃工作区 · N`），初始隐藏未活跃项，点击后按当前作用域独立展开（遵循当前排序），再点收起；2) 单根空闲工作区 C 展开项目条后直接显示紧凑会话卡，绝无嵌套会话折叠条；3) 自由对话与 Bots 维持既有行为不新增未活跃折叠条；4) 点击折叠条不误触发工作区/会话导航 | 单测 + 真浏览器 E2E 点击与防导航断言 | `SRC-SSF001-02`, `SRC-SSF001-03` |
| `AC-SSF001-paseo-multi-repo-07` / `REQ-06` | 某工作区/子仓下全部会话为 `done`，或某单仓项目下全部可见工作区（含多根空闲 B 与单根空闲 C）为 `done`，且均非选中 | 默认加载侧栏并逐级展开 | 1) 当前作用域全部收进对应折叠条（不留空列表、不强留 1 条）；2) 项目组展开后 C 直接可点进会话，B 展示工作区行及其内层「未活跃会话」折叠条，点内条后可进入 B 的全部历史会话；3) 遵循两级独立展开 | 单测 + 真浏览器 E2E（覆盖 B/C 对照） | `SRC-SSF001-02`, `SRC-SSF001-04` |
| `AC-SSF001-paseo-multi-repo-08` / `REQ-07` | 1) 同组多条未活跃会话选中其一；2) 唯一未活跃会话被选中；3) 外部路由分别直选两条真实平级深链：单仓路径（已折叠项目组 → 纯空闲多根工作区 → 已折叠 `done` 父会话 → `done` 孙会话）与多仓路径（已折叠纯空闲多仓 → 已折叠子仓 → 已折叠 `done` 父会话 → `done` 孙会话） | 加载侧栏、直接路由选中目标、再分别切至同祖先兄弟会话与无关顶层工作区 | 1) 非搜索态下目标行真实渲染并高亮选中（按真实 scoped Agent ID 核对）；2) 同组其余未活跃项保持折叠且计数为 `collapsibleCount`（为 0 则隐藏折叠条）；3) 手动展开态全部项连续有序、零重复；4) 切至共享祖先兄弟时仅撤销不再需要的独占临时展开，切离全部共享祖先后所有祖先折叠门与未活跃折叠条完全恢复各自原手动态 | 单测 + 真浏览器 E2E 双路径深层跳转与两类切走恢复验证 | `SRC-SSF001-02`, `SRC-SSF001-04` |
| `AC-SSF001-paseo-multi-repo-09` / `REQ-07` | 分别准备原折叠组与原手动展开组、混合活跃与未活跃项、唯一选中空闲项及非匹配当前选中项 | 输入匹配词（活跃+空闲混合 / 仅活跃 / 唯一选中空闲 / 工作区名）→ 鼠标坐标点击与键盘尝试触发禁用折叠条 → 清空搜索框 | 1) 搜索期间匹配上下文临时展开，非匹配当前选中不被强行塞入结果；2) `collapsibleCount > 0` 时折叠条禁用（`opacity: 0.45`，坐标点击与 Enter/Space 均无效），`collapsibleCount === 0` 时隐藏；3) 清空搜索后原折叠组恢复折叠、原展开组保持展开，零状态漂移 | 单测 + 真浏览器 E2E 坐标点击/键盘与双态恢复断言 | `SRC-SSF001-04` |
| `AC-SSF001-paseo-multi-repo-10` / `REQ-02,04` | 同一工作区内有空闲会话 `A`（在折叠条内）与运行中会话 `B`（在可见区顶部），当前选中在另一会话 `C` | 实时快照变更：`A` 变为 `running`（或 `needs_input`），同时 `B` 变为 `done` | `A` 立即浮出折叠条并按状态排到前列，`B` 自动归入折叠条且折叠条计数与顺序同步更新（无需刷新） | 单测 + 真浏览器 E2E 双会话对照（环境受限时依 `04` 如实标注） | `SRC-SSF001-02` |
| `AC-SSF001-paseo-multi-repo-11` / `REQ-01,08` | Web 坏值/历史未迁移 `"default"`/配额写失败/事件延迟双标签页写、Native 坏值读取，以及全量回归套件 | 执行存储迁移与失败重试测试、AST 守卫与 `npm run check` | 1) Web 坏值与历史未迁移 `"default"` 安全升级 `"status"`，普通写回落盘 `migrated: true`；在 A 已提交、B 未收事件触发非排序写时写前合并保住 A 的排序偏好（明确真实并发交错受 `localStorage` 无 CAS 边界约束为 last-write-wins）；显式排序写失败保留待提交内存偏好并支持同值重试；2) Native 读 Schema 将坏值恢复为 `"status"` 不锁死，严格枚举拒绝非法提交；3) `tsc`、E2E 语法及全部非基线隔离单测 100% 通过（严格按 `provisioner.test.ts` 3 叶路径+签名及 2 父导出汇总隔离，0 新增叶失败，如实记录原始退出码） | `ui-store`/`sidebar-sort`/AST 单测 + `npm run check` | `SRC-SSF001-04` |
| `AC-SSF001-paseo-multi-repo-12` / `REQ-08` | 真浏览器 `1280×800` 与 `390×844` × 亮/暗色主题；50 工作区合计 200 会话单进程微基准 | 运行真浏览器 E2E 几何/树线验收 + 采集前后 `@2x` 实拍图 + 运行微基准 | 1) 方案 A 样式与树连接线端点连续无断悬，零交叠、零溢出、桌面 `>=32px`/窄屏 `>=36px`、零 console/pageerror；2) 50 工作区合计 200 会话中位数 `< 20ms`（同步记录 P95）；3) 归档改造前后 `@2x` 实拍图 | 真浏览器 E2E + DOM 几何/树线断言 + 独立微基准 | `SRC-SSF001-03`, `SRC-SSF001-04` |

## 8. Gate 1 与评审记录

- [x] 业务来源、范围、非目标、角色及权限已明确，无阻塞业务待决（用户已确认 6 项口径及方案 A 视觉选型）。
- [x] 规则、异常、跨仓归位后代、深层选中祖先穿透、两级折叠边界与统一性能/回归门禁均有 AC（`AC-SSF001-paseo-multi-repo-01..12`）。
- [x] `qa` 已完成可测性复核（`/tmp/opencode/paseo-sidebar-status-sort/qa-design-review.md`）；适用图已填写，N/A 有理由。
- [ ] 待收口确认后绑定 `v1.3` 及文件 SHA-256 为 `Approved`。

| 评审版本 | 作者 | 评审人/独立性 | 用户确认记录 | 日期 | 结论与问题处置 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `led` | `cr`（独立 `reviewer`，Codex `9f4b94c7`） | 用户已于 2026-12-02 确认 6 项口径及方案 A | `2026-12-02` | `CHANGES_REQUESTED`（P0-01/02、P1-01/05/09、P2-01/02，报告 `cr-spec-gate1-4.md`） | `38ba8f2d84664a55afcc7baf23c1597ce6e69032e359ab63bc96581129dfe680` |
| `v1.1` | `led` | `cr`（独立 `reviewer`，Codex `0a98e8a1`） | 沿用同一已授权 6 项口径及方案 A | `2026-12-02` | `CHANGES_REQUESTED`（R2 报告 `cr-spec-gate1-4-r2.md`：P0-02、P1-02/05/09、P2-01） | `031deaa0e35c913f02130ee11bd798aedd129a50a28f9f611273a66388589cae` |
| `v1.2` | `led` | `cr`（独立 `reviewer`，Codex `35255746`） | 沿用同一已授权 6 项口径及方案 A | `2026-12-02` | `CHANGES_REQUESTED`（R3 报告 `cr-spec-gate1-4-r3-verify.md`：仅余 §3 L96 共享祖先表述与 L212 版本号残留） | `a967f3f679cf51223e3f0b7945583e23d5afc4fa64dc5c5f6596ab42d7a7c849` |
| `v1.3` | `led` | `led` 核验闭环 | 沿用同一已授权 6 项口径及方案 A | `2026-12-02` | `InReview`（已修正 L96 共享祖先恢复语义及 L212 版本号，待同批绑定 SHA-256 审批） | 待绑定 |
