# 01 · 产品需求文档：`session-dock` 统一会话状态坞升级

> 先读 [使用与来源索引](README.md)。本文依据用户已确认的 7 项核心决策及阶段 0 技术取证定义业务范围、规则口径、异常恢复与可量化验收标准（AC）。参考 S01（ISO/IEC/IEEE 29148:2018）。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `SD-001` / 会话需求对齐（无外部 Tracker ID） |
| 文档视角 / 归属服务 | 单仓主设计（含 `personal-core` 脚本同步）/ `session-dock`（原 `subagent-dock`） |
| 文档 ID / 模板修订 | `PRD-SD-001` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.3` / 基线源码 commit `e4a2778926267fb76eadd60f91e016f0c1382f4d` |
| 文档状态 | `Approved` |
| 作者 / 责任人 | `fe`（起草与修订）/ `led`（总控验收） |
| 贡献人 / 各服务设计人 | `fe`（客户端 UI 与规则引擎）、`rd`（服务端摘要器/自动 Steer/状态迁移，同插件统一设计） |
| 独立评审人 / led 核验人 | `reviewer-codex-sol`（`v1.1` 复审，待 `v1.2` 放行）/ `led` |
| 更新日期 / 来源核查日期 | `2026-11-30` / `2026-11-30` |
| 关联文档与精确版本 | [02 影响分析](02-impact-analysis.md)（`v1.2`）、[03 技术方案](03-tech-spec.md)（`v1.3`）、[04 测试方案](04-test-plan.md)（`v1.3`） |
| 共享总纲 / 共享契约 | N/A：单插件升级，对外契约在本仓 `03` 定义 |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins`（`/Users/didi/paseo-plugins/subagent-dock` → `session-dock`） |
| 适用 / 裁剪 | 适用全部章节；§2.1 权限模型精简为本地单用户同宿主 `paseo` 上下文及插件设置权限 |
| Gate / 审批对应版本 | `Gate 1` / `Approved`（`v1.2`） |

### 0.1 来源、假设与待决问题

| 来源 ID | 来源文件及版本 | 可核实的业务事实 | 关联 REQ/AC | 假设或未确认项 | 适用理由 | 责任人/解决条件 |
| --- | --- | --- | --- | --- | --- | --- |
| `SRC-01` | 用户拍板 7 项核心决策（`2026-11-29`） | 单卡片不叠层、含 Phase 2、空闲收起规则、改名不留兼容壳、手动+默认关闭（300s/2次）自动 Steer、`pi` 默认/`grok` 可选、异常隔离与测试迁移 | `REQ-SD001-01..07` | 无阻塞业务待决 | 直接作为基线契约 | 用户已拍板 |
| `SRC-02` | [技术审计报告](/tmp/opencode/subagent-dock-v2-tech-audit.md)（`2026-11-29`） | `@getpaseo/plugin` 无 `timeline.get` 与 `steer()`，支持 `timeline.refetch/subscribe` 与 `send(..., { activeTurnBehavior: "steer" })`；`AgentTimelineItem` 无 `startedAt`/`endedAt` | `REQ-SD001-02,05` | 耗时依靠实时观测 `firstSeenAt` 推导 | 决定规则引擎字段映射 | `fe` / Gate 3 核验 |
| `SRC-03` | [阶段 0 取证报告](/tmp/opencode/session-dock-stage0-evidence.md)（`2026-11-29`） | Paseo UI 按 `item.pluginId` 匹配渲染器，改 ID 后旧卡显示 `"Plugin timeline item unavailable."`；本机 `/Users/didi/.local/bin/pi` 与 `/Users/didi/.grok/bin/grok` 实存 | `REQ-SD001-04,06` | 无 | 确认迁移策略与摘要 Runner 可行性 | `led` / 已实证 |
| `SRC-04` | `/Users/didi/.pi/agent/extensions/session-hud.ts` & `agent-observatory/shared/live-issue.ts` | 零 Token 规则阈值、符号体系、4 模式循环检测与轮询/间隔豁免规则 | `REQ-SD001-02` | 无 | 直接融合并适配 Paseo timeline | `fe` / 03 明确映射 |
| `SRC-05` | 用户拍板扩展子 Agent 监工范围（`2026-11-30`） | 子 Agent 跑全部 HUD 规则与小模型摘要、允许对合格子 Agent 手动 Steer（自动 Steer 仍仅主会话）、行内与顶栏告警汇总及高危破窗展开、子会话不渲染 Dock/胶囊 | `REQ-SD001-08` | 无阻塞业务待决 | 扩展既有单卡片监工覆盖直属子 Agent | 用户已拍板 |

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**：`subagent-dock`（基线 `e4a2778`）仅在父会话拥有子 Agent 时，于输入框上方展示子 Agent 列表（`.sd-card`）及 Composer 胶囊；对主会话本身的卡顿、工具重复失败、原地打转、任务漂移及阶段性进展没有任何可观测监控与纠偏能力。
- **业务问题**：用户在 Paseo 中运行长耗时主会话时，容易遇到 Agent 静默停滞（`stuck`）、反复执行无效工具调用（`looping`）、重复失败不自拔或偏离当前 Todo，但现有界面无法第一时间暴露异常或一键纠偏；若另起独立监控卡片又会占用输入区垂直空间并造成视觉叠层。
- **期望结果**：将 `subagent-dock` 升级并重命名为 `session-dock`，在主会话输入区正上方以**唯一单卡片**融合「主会话与合格直属子 Agent 零 Token 实时监工 + 小模型阶段进度摘要 + 手动/自动 Steer 纠偏 + 子 Agent 列表（含行内告警与手动 Steer）」，空闲无告警时自动收起为底部可点击回看胶囊；子 Agent 会话不渲染 Dock 或胶囊，保证异常不拖垮主会话输入与子 Agent 管理。

| 目标 ID | 成功指标与计算口径 | 当前基线 | 目标值 | 观察窗口与方法 | 关联 REQ/AC |
| --- | --- | --- | --- | --- | --- |
| `GOAL-01` | 单卡片结构约束：同会话输入区上方仅存在 1 个 `.sd-card` DOM 节点 | 1 个（仅子 Agent） | `=== 1`（HUD + 子列表合卡片） | DOM 单测与真实浏览器 E2E | `REQ-SD001-01` / `AC-SD001-01` |
| `GOAL-02` | 规则告警响应延迟：5s 刷新周期内触发慢工具/停滞/打转告警 | 无 | `<= 6s`（5s tick + 1s 渲染） | `hud-rules` 单测 + 客户端定时器测试 | `REQ-SD001-02` / `AC-SD001-02` |
| `GOAL-03` | 摘要单次生成隔离性：无会话列表/钩子/子 Agent/用户本地会话目录污染 | N/A | `0` 条新增可见会话、子 Agent 或未清理临时会话残留 | `summarizer` 单测 + Paseo `agents.list` & 本地残留核查 | `REQ-SD001-06` / `AC-SD001-06` |
| `GOAL-04` | 异常隔离与回归兼容：原有 1621 行单测 + 新增单测全部通过 | 1621 行单测全绿 | 100% 通过，HUD 抛错时 `.sd-list` 正常渲染 | `npm run typecheck && npm test` | `REQ-SD001-07` / `AC-SD001-07` |

### 1.2 范围与明确不做

| 范围项 | 本期包含 | 本期不包含 | 对外可见变化 / 兼容约束 | 关联 REQ |
| --- | --- | --- | --- | --- |
| 插件形态与重命名 | 目录 `git mv` 为 `session-dock`，`id` 改 `"session-dock"`，状态自动迁移，同步 `config.json` 与 `personal_core_guard.py`（尊重 `PASEO_HOME`） | **不保留**旧 `subagent-dock` 兼容壳插件 | 历史旧会话中 `pluginId: "subagent-dock"` 卡片降级显示 `"Plugin timeline item unavailable."`（用户已确认接受） | `REQ-SD001-04` |
| 监工范围（Phase 1 + 子 Agent） | 主会话与合格直属子 Agent（`running`/`initializing` 非后台未归档）均跑 `⏸`/`⏱`/`✗`/`◐✓✓✓✗`/`⚠` 5 类 HUD 规则 + `same/pingpong/rotation/contract` 4 模式循环检测与轮询豁免 | 不修改 Paseo 宿主客户端或协议包源码；子 Agent 会话本身不渲染 Dock 或胶囊 | 主卡片顶部 `.sd-hud-section` 与标题栏汇总子 Agent 告警数；子 Agent 行内展示告警徽标 | `REQ-SD001-02,08` |
| 进度摘要（Phase 2） | 服务端小模型为主会话与合格直属子 Agent（各自独立 30s 节流与单槽互斥）生成四态进度（`goal`/`done`/`current`/`blocked`）+ 可选 `reviewFindings`（`⚖AI`），支持 `pi`（默认 `magpie/group/normal`）与 `grok`（默认 `grok-4.7` `low`）切换与模型回退 | 模型不得输出 `code_version`，自由文本清洗/禁止展示未经服务端核验的 commit SHA 作为版本证据；不跨主会话聚合仪表盘 | 主会话 `get-hud-state` 返回 `subagentSummaries`，分别在主 HUD 区与子 Agent 行内展示 | `REQ-SD001-06,08` |
| Steer 纠偏 | 主 HUD 告警行与运行中有告警的合格子 Agent 行内手动「纠偏 Steer」按钮一律经服务端 RPC 校验按固定模板发送（不传 `sourceAgentId`，权限等待中拒绝）；服务端可配自动 Steer（默认关闭，**仅合格顶层主会话**高置信打转触发，跳过子 Agent 与权限等待中会话） | 严禁对子 Agent 执行自动 Steer；不对 `stuck` 停滞自动 Steer；不支持 Mobile 原生端重渲染扩展 | 自动纠偏仅主会话按当前活跃 `turnId` 显示「已自动纠偏 N/2」徽标；子 Agent 行内不显示自动纠偏徽标 | `REQ-SD001-05,08` |
| 显隐与折叠 | 严格分离「胶囊可见性 `pillVisible`」与「卡片展开态 `cardExpanded`」；仅合格顶层主会话始终显示底部胶囊（子 Agent 会话不渲染 Dock 或胶囊）；主会话与子 Agent 高危告警（`subagent:<id>:<key>`）共同参与破窗展开；手动覆盖态持久化至 `localStorage` 唯一键 `session-dock:ui:v1:<agentId>` | 子 Agent 会话不显示 Dock 或胶囊 | 空闲无告警无未完 Todo 时自动收起为底部胶囊，点击可展开且不被下一个 tick 收起 | `REQ-SD001-03,08` |

涉及端与服务：`session-dock`（Desktop/Web 客户端 + Paseo 服务端插件；Mobile 端维持现有时间线卡片渲染，不报错）、外部联动配置 `~/.paseo/config.json` 与 `/Users/didi/.gemini/config/plugins/personal-core/scripts/personal_core_guard.py`。

## 2. 用户、角色、权限与术语

### 2.1 角色及权限边界

| 角色 | 允许入口与操作 | 资源可见范围 | 禁止操作与安全边界 | AC |
| --- | --- | --- | --- | --- |
| 人类用户（Paseo Desktop/Web） | 查看单卡片 HUD 与子 Agent 列表（含子 Agent 行内告警/摘要）、点击胶囊展开/折叠、通过服务端 RPC 对合格主会话或合格直属子 Agent 触发「纠偏 Steer」或手动刷新摘要、配置 Settings | 当前同宿主 `paseo` 上下文中存在的非归档、非后台/内部合格顶层主会话（`isEligibleDockParent && resolveParentAgentId === null`）及其直属合格子 Agent | 无跨机提权；不在子 Agent 会话渲染 Dock 或胶囊；不将后台/内部/helper/归档或非合格子 Agent 作为 HUD RPC 目标；UI 不暴露原始敏感凭据 | `AC-SD001-01,03,05,08` |
| `session-dock` 服务端插件 | 监听 `agent.*` hook、读写 `$PASEO_HOME/plugin-data/session-dock/state.json`（0700/0600）、为主会话与合格子 Agent 调用 `pi`/`grok` CLI、无 `sourceAgentId` 代发 Steer | 本插件数据目录及当前同宿主 `paseo` 上下文中合格顶层主会话（`isEligibleDockParent && resolveParentAgentId === null && !isIgnoredHelperAgent`）及其合格直属子 Agent（父会话为合格主会话且自身未归档/非后台/非内部/非 helper/有工作区）快照/时间线 | 严禁传 `sourceAgentId` 伪造 Agent 身份；严禁把原始密钥传入外部 CLI；**严禁向子 Agent/后台/内部/权限等待中会话发自动 Steer**；严禁对权限等待中或不合格目标放行手动 Steer RPC；严禁将自由文本或模型输出直接拼为 Steer 指令 | `AC-SD001-04,05,06,08` |

### 2.2 统一业务语言

| 中文术语 | 统一标识 | 定义 / 取值域 / 时间语义 | 归属 |
| --- | --- | --- | --- |
| 统一会话状态坞 | `SessionDock` / `.sd-card` | 输入区上方唯一容器，合入主会话 HUD 区（`.sd-hud-section`）与子列表（`.sd-list`） | 客户端 UI |
| 高等级告警 | `highSeverityIssue` | 触发自动破窗的高等级规则异常，明确限定为 `looping`（打转）、`stuck`（停滞 `⏸`）与 `repeat_fail`（连续/累计失败 `>=2` `✗`）；慢工具 `⏱` 与 Todo 漂移 `⚠` 为提示级不破窗 | 规则引擎 |
| 原地打转 | `looping` | 当前活跃回合 `turnId` 内工具调用陷入 `same×4`、`pingpong`（12 步内唯一指纹≤2）、`rotation`（16 步内≤4）或 `contract×3`，且间隔 `< 30s`、非轮询豁免 | 规则引擎 |
| 静默停滞 | `stuck` | 主会话 `running`/`initializing` 且无任何运行中子 Agent 时，`now - lastActivityAt` 超阈值（无运行中工具 `10m`，有运行中工具 `45m`） | 规则引擎 |
| 未完成 Todo | `hasIncompleteTodo` | 最近一条 `todo` 时间线项满足 `items.some(t => !t.completed && t.status !== "completed")`（同时覆盖 `pending` 与 `in_progress`） | 规则引擎 |
| 自动纠偏 | `autoSteer` | 服务端在 `autoSteerEnabled: true` 时仅对合格顶层主会话高置信度 `looping` 自动发送固定安全模板的 `activeTurnBehavior: "steer"` 提示 | 服务端 |
| 四态摘要 | `SessionSummary` | 小模型输出经 allowlist 校验并映射 `{ goal, progressDone, progressCurrent, blocked, reviewFindings? }`，其中 `blocked` 对应独立 `⛔` 行 | 服务端/UI |

## 3. 业务旅程与可观察状态

```mermaid
flowchart LR
    M["合格主会话激活 (pillVisible 恒为 true)"] --> E{"计算 cardExpanded 优先级"}
    E -->|"1. 未确认的新高等级告警 (存在任一活跃键不在 dismissedIssueKeys 中)"| D["强制展开唯一 .sd-card"]
    E -->|"2. 无新高等级告警且存在手动覆盖"| MAN{"manualState"}
    MAN -->|"expanded"| D
    MAN -->|"collapsed"| P["保持收起为 Composer 底部胶囊"]
    E -->|"3. manualState == auto"| AUTO{"hasChildren || isMainRunning || hasActiveAlert || hasIncompleteTodo"}
    AUTO -->|"是"| D
    AUTO -->|"否 (空闲且无告警无未完Todo)"| P
    P -->|"用户点击胶囊"| D
    D --> R["零Token规则5s评估 + 服务端定时摘要"]
    R -->|"命中 looping/stuck/repeat_fail"| A["HUD 高亮告警 + 显示手动纠偏按钮"]
    A -->|"用户点击 Steer"| S1["走 RPC session-dock:trigger-steer 校验发送"]
    R -->|"合格主会话当前 turnId 命中高置信 looping 且开启自动Steer"| G{"非子Agent/非等权限 且 冷却>=300s & 次数<2?"}
    G -->|"是"| S2["服务端按固定模板代发 Steer 并展示 N/2 徽标"]
    G -->|"否"| A
```

### 3.1 UI 交互与可观察状态

适用入口：Paseo Desktop / Web 客户端 Composer 上方与底部胶囊，以及 `Settings -> Plugins -> Session Dock`。

1. **胶囊可见性（`pillVisible`）**：仅当当前会话通过 `isMainDockAgent(agent)`（即 `isEligibleDockParent(agent) && resolveParentAgentId(agent) === null`，非归档、非后台、非内部、有工作区且非子 Agent）时，`pillVisible` 始终为 `true`；即使主会话空闲且无子 Agent、无告警、无未完 Todo，底部胶囊仍保留可见作为历史摘要与监工状态回看入口。**子 Agent 会话不渲染 Dock 或胶囊**。
2. **卡片展开状态机（`cardExpanded`）**：按严格优先级判定（状态持久化于 `localStorage` 键 `session-dock:ui:v1:<agentId>`，JSON 结构 `{ manualState: "auto" | "collapsed" | "expanded", dismissedIssueKeys: string[], updatedAt: number }`，去重并保留最近上限 `16` 个；缺失或非数组字段安全规范化为 `[]`）：
   - **优先级 1（新高等级告警破窗）**：设当前活跃高等级告警集合为 `activeHighIssues`（`looping` / `stuck` / `repeat_fail`）；**仅当 `activeHighIssues` 中存在任一不在 `dismissedIssueKeys` 中的键**（`activeHighIssues.some(i => !dismissedIssueKeys.includes(i.key))`）时，强制 `cardExpanded = true`。若用户手动折叠前多个高等级告警（如 A 与 B）已同时存在并一并记入 `dismissedIssueKeys`，页面刷新或后续 tick 重算后均因已在 `dismissedIssueKeys` 内而保持收起；仅当出现**不在 `dismissedIssueKeys` 中的真正新告警**（如 C）时才重新破窗展开。
   - **优先级 2（尊重用户手动覆盖）**：在无新高等级告警的前提下，若 `manualState === "collapsed"` 则保持收起；若 `manualState === "expanded"` 则保持展开（例如在空闲态点击底部胶囊展开查看历史摘要后，不会因下一次 `1s`/`5s` tick 自动收起）。
   - **优先级 3（自动展开规则）**：当 `manualState === "auto"` 时，计算 `hasChildren || isMainRunning || hasActiveAlert || hasIncompleteTodo`（其中 `hasIncompleteTodo` 包含 `pending` 与 `in_progress`）；全为 `false` 时自动收起为胶囊。
   - **用户动作状态迁移**：
     - 用户手动点击**收起**（卡片折叠按钮或展开态点击胶囊）：写入 `manualState = "collapsed"`，并将折叠那一刻**所有当前活跃的高等级告警键集合**（`activeHighIssues.map(i => i.key)`，去重并保留最近上限 `16` 个）一并记入 `dismissedIssueKeys`（无活跃高等级告警时记为 `[]`）。
     - 用户在收起态点击**底部胶囊展开**：若当前有未确认高等级告警则清空 `dismissedIssueKeys = []`；在空闲无自动展开条件时写入 `manualState = "expanded"` 固定展开供回看，直至用户再次点击收起（回到 `"auto"` / `"collapsed"`）或新会话活动接管；若处于运行/自动展开态被手动折叠后再点击胶囊恢复，则切回 `manualState = "auto"`。

```mermaid
stateDiagram-v2
    state "胶囊可见·卡片收起 (pillVisible=true, cardExpanded=false)" as Pill
    state "胶囊可见·卡片展开 (pillVisible=true, cardExpanded=true)" as Card
    state "仅主会话 HUD" as HudOnly
    state "HUD + 子Agent列表" as HudAndSub
    [*] --> Pill: "合格主会话挂载即 pillVisible=true"
    Pill --> Card: "① 新高等级告警(存在键不在 dismissedIssueKeys) ② 用户点击胶囊(manualState=expanded/auto) ③ auto且4条件任一为真"
    Card --> Pill: "① 用户手动收起(记入 collapsed + 全部活跃高等级键至 dismissedIssueKeys) ② auto且4条件全假"
    Card --> HudOnly: "subagents.length == 0"
    Card --> HudAndSub: "subagents.length > 0"
```

## 4. 功能需求与业务规则

### 4.1 需求条目

| REQ ID | 场景与对象 | 必须满足的业务行为 | 优先级 | 来源 | AC |
| --- | --- | --- | --- | --- | --- |
| `REQ-SD001-01` | 单卡片零叠层布局 | 输入区正上方仅渲染一张 `.sd-card`；顶部 `.sd-hud-section` 展示主会话监工信息，下方 `.sd-list` 展示子 Agent；无子 Agent 时仅渲染 `.sd-hud-section`；绝不叠两层卡片 | P0 | `SRC-01` | `AC-SD001-01` |
| `REQ-SD001-02` | 零 Token 规则监工 | 融合 `session-hud.ts`（`⏸` `10m` 停滞、`⏱` `>=20s` 慢工具、`✗` 重复失败`>=2` 成功清零、`◐/✓✓/✓✗` 测试/构建三态+脱敏首行、`⚠` Todo 漂移）与 `live-issue.ts` 4 模式打转（`same×4` / `pingpong` 12内≤2 / `rotation` 16内≤4 / `contract×3`），叠加 `30s` 慢调用豁免、轮询豁免、运行中工具停滞放宽 `45m`、有运行中子 Agent 不误报停滞 | P0 | `SRC-01,02,04` | `AC-SD001-02` |
| `REQ-SD001-03` | 胶囊可见性与折叠状态机 | 合格主会话 `pillVisible` 始终为 `true`；`cardExpanded` 按「未确认新高等级告警 > 手动覆盖 > 4 条件自动展开（含 `pending`/`in_progress` 未完 Todo）」计算；持久化至 `session-dock:ui:v1:<agentId>` | P0 | `SRC-01` | `AC-SD001-03` |
| `REQ-SD001-04` | 重命名与全量迁移 | 目录 `git mv` 为 `session-dock`，插件 ID 改为 `"session-dock"`，不留旧兼容壳；`state.json` 迁移在单队列无自锁条件下幂等完成并保留旧文件备份；同步 `~/.paseo/config.json` 与 `personal_core_guard.py`（尊重 `PASEO_HOME`） | P0 | `SRC-01,03` | `AC-SD001-04` |
| `REQ-SD001-05` | 手动与自动 Steer | 主 HUD 告警行与运行中有告警的合格子 Agent 行内提供「纠偏 Steer」按钮，一律通过服务端 RPC `session-dock:trigger-steer` 校验（主会话或合格直属子 Agent，权限等待中拒绝）并按固定安全模板发送（不传 `sourceAgentId`，独立于自动配额）；Settings 提供 `autoSteerEnabled`（默认 `false`），开启后**仅对合格顶层主会话**在**当前真实活跃 `turnId`** 内的高置信打转自动纠偏（严禁对子 Agent、后台/内部及权限等待中会话自动 Steer），遵守 `300s`（下限 `300s`）跨回合冷却 + 同 `issue.key` 去重 + 单回合上限 `2`（上限 `2`）+ 无 `sourceAgentId` 调用 + 「已自动纠偏 N/2」徽标；护栏最近记录持久化至 `state.json` | P0 | `SRC-01,03,05` | `AC-SD001-05,08` |
| `REQ-SD001-06` | Phase 2 小模型进度摘要 | 服务端支持默认 `pi` CLI（默认 `"magpie/group/normal"`）与可选 `grok` CLI（默认 `"grok-4.7"`、`--reasoning-effort low` + `GROK_MEMORY=0`/`GROK_SESSION_SEARCH=0` + 定向清理本次会话残留），切 runner 时空值或另一 runner 默认值自动回退当前 runner 默认值；输出 allowlist 校验四态进度与 `reviewFindings`（剔除 `code_version` 且自由文本禁止未核验 SHA）；间隔 `180s` 或回合结束防抖 `10s`，单会话互斥锁 + 活动水位合并重跑 + `45s` `SIGTERM` / `500ms` `SIGKILL` + 全链路脱敏（含裸 `token=`） | P0 | `SRC-01,03` | `AC-SD001-06` |
| `REQ-SD001-07` | 异常隔离与测试兼容 | `syncSessionDock` 与 timeline 解析外层 `try-catch` 保护；原有 1621 行单测迁移至 `session-dock/tests/` 并全绿，新增规则、摘要、自动 Steer、迁移与单卡片渲染单测 | P0 | `SRC-01,02` | `AC-SD001-07` |
| `REQ-SD001-08` | 子 Agent 监工、摘要与手动 Steer | 仅合格顶层主会话渲染 Dock/胶囊（子 Agent 会话不渲染）；客户端仅订阅当前主会话下 `running`/`initializing` 非后台未归档子 Agent 跑全套 HUD 规则（`activeSubagents: []` 不抑停），结束即停订并保留末次结果；服务端为合格直属子 Agent 运行小模型摘要（各自 30s 节流/单槽互斥）并通过主会话 `get-hud-state` 返回 `subagentSummaries`；允许对合格直属子 Agent 发送手动 Steer（自动 Steer 仍仅限主会话）；子 Agent 行内展示告警徽标、摘要与运行中 Steer 按钮，主卡片 `.sd-hud-section` 与标题栏汇总子告警数，高危告警（`subagent:<id>:<key>`）驱动主卡片破窗展开 | P0 | `SRC-05` | `AC-SD001-08` |

### 4.2 核心规则与阈值组合

| 规则 ID | 规则/字段 | 默认值与合法域 | 优先级与组合裁决 | AC |
| --- | --- | --- | --- | --- |
| `RULE-01` | 停滞阈值 `stuckMs` | 无运行中工具 `600_000ms`（10m）；有运行中工具 `2_700_000ms`（45m） | 若当前存在 `running`/`initializing` 子 Agent，直接抑制 `⏸` 停滞告警 | `AC-SD001-02` |
| `RULE-02` | 打转豁免条件 | `PACED_MS = 30_000ms`；`POLLING_TOOLS` + `sleep`/`tail` 正则 | 连续步间隔 `>=30s`（除非达 `LOOP_FINAL_SAME=30` 或 `LOOP_FINAL_MS=60m`）或命中轮询命令，不计入打转 | `AC-SD001-02` |
| `RULE-03` | 自动 Steer 护栏 | `autoSteerEnabled=false`，`cooldownSec=300`（`300..3600`），`maxPerTurn=2`（`1..2`） | 仅合格顶层主会话（非子 Agent/非后台内部/非权限等待中 `pendingPermissions.length === 0`）在当前真实活跃 `activeTurn.turnId` 内生效；`stuck` 永不自动 Steer；仅 `looping` 触发；跨回合保留 `300s` 冷却，单回合累计达 `maxPerTurn` 必拒；按 `agentId` 串行占位并在发前持久化 `inflight` 记录至 `state.json` | `AC-SD001-05` |
| `RULE-04` | 摘要器 Runner 与防抖 | `summaryEnabled=true`，`runner="pi"|"grok"`（默认 `"pi"`；`pi` 默认 `"magpie/group/normal"`，`grok` 默认 `"grok-4.7"`），`intervalSec=180`（`60..900`），回合结束防抖 `10s`，超时 `45s` `SIGTERM` + `500ms` `SIGKILL` | 按 `agentId` 单槽互斥锁（保持到 `close` 与临时资源清理完毕）与活动水位合并重跑；关闭/切 runner/归档/卸载时按 `runGeneration` 取消在途任务并丢弃迟到结果 | `AC-SD001-06` |

## 5. 异常与恢复口径

| 场景 | 触发条件 | 结果确定性 | 用户可见反馈 | 恢复与隔离规则 | AC |
| --- | --- | --- | --- | --- | --- |
| HUD 规则计算或渲染异常 | 非法 `AgentTimelineItem` 或 DOM 异常 | 仅 HUD 降级 | HUD 区显示简洁降级提示 `"状态监控暂不可用"`，**不显示堆栈** | 外层 `try-catch` 兜底，保证 `.sd-list` 与输入框 100% 正常工作 | `AC-SD001-07` |
| 手动 Steer RPC 发送失败或回合过期 | 目标非法/已停止、`expectedTurnId` 与活跃回合不一致、或宿主机断连 | 发送结果已知（未触发或失败） | Toast / HUD 提示错误码或原因 | 服务端返回 `{ ok: false, code, message }`；允许用户刷新后重试；**不改变自动 Steer 配额计数** | `AC-SD001-05` |
| 自动 Steer 发送失败 vs 结果未知 | ① 同步/协议明确拒绝（如已停止/参数拒收）；② 调用超时或连接断开结果未知 | ① 已知未发送；② 结果未知 | 服务端记录 `[session-dock]` warn 日志 | ① 已知失败**不扣**当前 `turnCount`，写入短退避（30s）防瞬时重打；② 结果未知**扣 1 次 `turnCount` 并触发完整 `300s` 冷却**，防止盲目重发；重启时若未能确认安全边界则跳过已有活动回合并保留冷却下限 | `AC-SD001-05` |
| 摘要 CLI 超时、配置关闭或返回非法 JSON | `pi`/`grok` 超 `45s`、输出不可解析、或中途切换 runner/关闭摘要/归档 | 本轮摘要丢弃或失败 | 保留最近一次有效摘要，静默记录 warn 日志；不弹出阻塞错误框 | `45s` 发 `SIGTERM`、`500ms` 后未退则 `SIGKILL`，清理临时目录及本次 Grok 会话残留后才释放互斥锁；若被新代次取消则丢弃迟到结果 | `AC-SD001-06` |
| 状态文件损坏、迁移失败或无权限 | 目标目录无权限、或既有/旧 `state.json` 为非法 JSON | 禁止盲覆写已知/未知历史 | 控制台 warn/error 日志，不影响主会话使用 | 读侧安全降级；**写侧发现既有 `state.json` 损坏或无权限时严禁把未知历史当作全新空状态覆盖写入**，保留原文件/旧文件备份 | `AC-SD001-04` |

## 6. 可量化非功能需求

| REQ ID / 类别 | 场景与负载 | 指标 / 单位 | 目标与容差 | 测量方法 | AC |
| --- | --- | --- | --- | --- | --- |
| `REQ-SD001-02` / 性能 | 固定 200 条 timeline 样本，5s 定时评估 | 规则评估耗时（ms） | `p50 < 5ms`（主线程不掉帧） | `node:test` 固定 200 条样本基准断言（`p50`） | `AC-SD001-02` |
| `REQ-SD001-06` / 资源隔离 | 服务端定时摘要器（`pi`/`grok`） | 单会话并发数 & 超时上限 | 并发 `<=1`（`close` + 清理完才释放）；`45s` 发 `SIGTERM` + `500ms` `SIGKILL`（总上限 `<=45.5s`）；输入 `<=8KB` | 单测 Mock `spawn` 验证互斥、信号时序、取消及临时残留清理 | `AC-SD001-06` |
| `REQ-SD001-06` / 安全隐私 | 摘要输入、模型返回与日志输出 | 凭据脱敏与信任边界覆盖率 | 100% 过滤 `sk-`/`Bearer`/裸 `token=`/`password=`/私钥/Cookie；模型零工具只读；剔除 `code_version` 且自由文本禁未核验 SHA | `redactSecrets` 单测 + allowlist Schema + CLI 参数断言 | `AC-SD001-06` |
| `REQ-SD001-07` / 兼容 | 现有 1621 行单测 + 历史旧卡降级 | 测试通过率 | 100% 通过；旧 `subagent-dock` 卡片不引发前端崩溃 | `npm run typecheck && npm test` | `AC-SD001-07` |

## 7. 验收标准与追溯

| AC ID / REQ | Given（前置条件） | When（触发动作） | Then（可观察结果与禁止结果） | 度量与观察入口 |
| --- | --- | --- | --- | --- |
| `AC-SD001-01` / `REQ-SD001-01` | 会话处于激活态，有或无子 Agent | 渲染 Composer 上方区域 | DOM 中有且仅有一张 `.sd-card`；有子 Agent 时同时含 `.sd-hud-section` 与 `.sd-list`；无子 Agent 时仅含 `.sd-hud-section`；禁止出现第二张叠层卡片 | `client/web.ts` DOM 单测 & 真浏览器 E2E |
| `AC-SD001-02` / `REQ-SD001-02` | 传入模拟 timeline 序列与规范化毫秒时间戳 | 依次触发 5 类 HUD 规则、4 模式打转、轮询豁免、运行中子 Agent 及固定 200 条基准 | 正确输出对应符号（`⏸`/`⏱`/`✗`/`◐✓✓✓✗`/`⚠`）与 `LiveIssue`；同 `(turnId, callId)` 合并更新不重复计数；`sleep`/`tail` 或 `>=30s` 间隔不误报打转；有运行中子 Agent 不报 `⏸`；200 条评估 `p50 < 5ms` | `tests/hud-rules.test.ts` |
| `AC-SD001-03` / `REQ-SD001-03` | 合格主会话初始无子 Agent 且 `idle` | 分别模拟：① 无告警无未完 Todo；② 点击底部胶囊展开并跨过下一次 5s tick；③ 存在 `pending` 或 `in_progress` Todo；④ 告警 A 与 B 同时存在时手动收起并刷新/重算，再注入不在 `dismissedIssueKeys` 中的新告警 C | ① `pillVisible === true`、`cardExpanded === false`；② 点击胶囊后保持展开不被 tick 收起；③ 任一未完 Todo 自动展开；④ A 与 B 一并记入 `dismissedIssueKeys`（上限 `16`），刷新与重算后均保持收起，仅新键 C 穿透手动折叠展开，状态存入 `session-dock:ui:v1:<agentId>` | `index.client.tsx` & DOM 单测 |
| `AC-SD001-04` / `REQ-SD001-04` | 存在 `$PASEO_HOME/plugin-data/subagent-dock/state.json`，目标 `session-dock/state.json` 不存在 | 首次直接写入或读取 `session-dock` 服务端、检查 `config.json` 与 `personal_core_guard.py` | 无队列自锁完成幂等迁移（`0600`）并保留旧备份；损坏/无权限时不盲覆写旧文件；`personal_core_guard.py` 按 `PASEO_HOME` 优先读新路径、回退读旧路径并正确识别 `dispatchedChildren` | `tests/state-migration.test.ts` & Python 单测 |
| `AC-SD001-05` / `REQ-SD001-05` | 检测到高置信 `looping`；Settings 默认 `autoSteerEnabled=false`（`cooldownSec` 下限 `300`，`maxPerTurn` 上限 `2`） | ① 点击手动 Steer 按钮；② 开启自动 Steer，分别对子 Agent/等权限中会话/旧或空 `turnId`/并发抢占/连续触发/失败与结果未知/服务重启后活动会话运行 | ① 一律走 RPC `session-dock:trigger-steer` 校验 `expectedTurnId` 后按固定模板发送且不扣自动计数；② 仅合格顶层主会话当前活跃 `turnId` 触发；跨回合保留 `300s` 冷却，单回合最多 `2` 次并显示「已自动纠偏 N/2」；失败不扣次数、结果未知扣 1 次进冷却；重启保留持久化护栏或安全跳过旧活动回合 | `tests/auto-steer.test.ts`、RPC 单测 & HUD UI 单测 |
| `AC-SD001-06` / `REQ-SD001-06` | `summaryEnabled=true`，分别切至 `pi`（空 model）与 `grok`（空或保留 pi 默认 model） | 主会话产生含 `sk-test...` 与裸 `token=secret` 的新工具活动，触发周期/防抖结束（含期间换回合）/手动刷新/取消或 `45s` 超时 | 自动选用对应 runner 默认模型（`magpie/group/normal` / `grok-4.7` `--reasoning-effort low`）；`grok` 带 `GROK_MEMORY=0`、`GROK_SESSION_SEARCH=0` 且仅清理本次临时资源/会话；输入、返回与日志 100% 脱敏且自由文本清洗未核验 SHA；防抖换回合不混入新回合；`45s` `SIGTERM` → `500ms` `SIGKILL` 并在 `close` + 清理完后释放锁 | `tests/summarizer.test.ts` & `tests/redact.test.ts` |
| `AC-SD001-07` / `REQ-SD001-07` | 原有 1621 行测试已迁移至 `session-dock/tests/`；构造抛出异常的畸形 timeline | 执行全量 `typecheck`、`test` 及畸形数据渲染 | 原有与新增单测全部通过；畸形 timeline 下 HUD 降级，`.sd-list` 与 Composer 正常可用 | `npm run typecheck && npm test` |
| `AC-SD001-08` / `REQ-SD001-08` | 合格主会话挂载且存在直属子 Agent（含 `running`/`initializing`/已结束及子 Agent 自身会话） | ① 在子 Agent 会话打开页面；② 主会话内子 Agent 触发 HUD 告警与小模型摘要、结束或切主会话；③ 点击子 Agent 行内 Steer 按钮 | ① 子 Agent 会话不渲染 `.sd-card` 与胶囊；② 客户端仅订阅 `running`/`initializing` 非后台未归档子 Agent 跑全套 HUD 规则，结束即释放订阅保留末次结果并丢弃迟到事件；③ 主卡片标题栏与 `.sd-hud-section` 汇总子告警，行内展示徽标、`subagentSummaries` 摘要及仅 `running`+有告警时的 Steer 按钮（无自动纠偏徽标），子高危告警（`subagent:<id>:<key>`）触发主卡片破窗展开；④ `trigger-steer` 放行合格子 Agent（权限等待中拒绝）且自动 Steer 仍跳过子 Agent | `tests/timeline-monitor.test.ts`、`tests/client-hud-web.test.ts`、`tests/ui-state.test.ts`、`tests/auto-steer.test.ts`、`tests/server-rpc.test.ts` |

## 8. Gate 1 与评审记录

- [x] 业务来源、范围、非目标、角色及权限已明确，7 项核心决策无阻塞业务待决。
- [x] 胶囊可见性、折叠优先级、自动 Steer 300s/2 次锁定边界、摘要安全与超时口径均有对应 AC。
- [ ] 待 `qa` 同步 `04-test-plan.md` 至 `v1.2`。
- [ ] 待主控核验放行并经独立 CR（`reviewer-codex-sol`）复审收口。

| 评审版本 | 作者 | 评审人/独立性 | 用户确认记录 | 日期 | 结论与问题处置 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `fe` | `reviewer-codex-sol`（独立非作者） | 7 项核心决策已于会话中拍板确认 | `2026-11-29` | `ChangesRequested`（[CR 报告](/tmp/opencode/session-dock-docs-cr.md)：`P1-01`、`P1-02`、`P1-06`、`P1-07`、`P2`） | 未审批（被 `v1.1` 替代） |
| `v1.1` | `fe` | `reviewer-codex-sol`（独立非作者） | 7 项核心决策不变 | `2026-11-29` | `ChangesRequested`（[增量 CR 报告](/tmp/opencode/session-dock-docs-cr-v1.1.md)：`P1-01`、`P1-03`） | 未审批（被 `v1.2` 替代） |
| `v1.2` | `fe` | `led (主控核验，基于 reviewer-codex-sol 首轮+v1.1 增量复审报告逐条关闭 P1-01..P1-08)` | 7 项核心决策不变；完成定向收口 | `2026-11-29` | `Approved`（闭合 `P1-01`、`P1-03` 权限口径） | `30a9212005ae5c6d73f55711419ca81556b3be9f000b6121c711ca7dcf2edc8e` |
| `v1.3` | `rd` | 待主控核验 | 用户拍板扩展子 Agent 监工/摘要/手动 Steer（`2026-11-30`） | `2026-11-30` | `InReview`（扩展 `REQ-SD001-08`、`AC-SD001-08` 与子 Agent 范围同步） | 待核验 |
