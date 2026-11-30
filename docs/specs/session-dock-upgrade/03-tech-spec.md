# 03 · 技术方案与服务契约：`session-dock` 统一会话状态坞升级

> 先读 [使用与来源索引](README.md)。本文依据 [01 PRD](01-prd.md)（`v1.2`）与 [02 影响分析](02-impact-analysis.md)（`v1.2`）定义模块边界、规则融合推导、状态机、时间线合并、RPC 契约、摘要生命周期与状态迁移回滚。参考 S05 C4、S06 arc42。下方 Mermaid 为近似视图，非正式 C4 记法。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `SD-001` |
| 文档视角 / 归属服务 | 单仓主方案（含 1 项外部守护脚本同步）/ `session-dock` |
| 文档 ID / 模板修订 | `TECH-SD-001` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.3` / 基线源码 commit `e4a2778926267fb76eadd60f91e016f0c1382f4d` |
| 文档状态 | `InReview` |
| 作者 / 责任人 | `fe`（起草与修订）/ `led`（总方案核验） |
| 贡献人 / 各服务设计人 | `fe`（客户端 UI/规则）、`rd`（服务端摘要/Steer/状态迁移） |
| 独立评审人 / led 核验人 | `reviewer-codex-sol`（`v1.1` 复审，待 `v1.2` 放行）/ `led` |
| 更新日期 / 来源核查日期 | `2026-11-30` / `2026-11-30` |
| 关联文档与精确版本 | [01 PRD](01-prd.md)（`v1.3`）、[02 影响分析](02-impact-analysis.md)（`v1.2`）、[04 测试方案](04-test-plan.md)（`v1.3`） |
| 共享总纲 / 共享契约 | N/A：单插件方案；内部契约在本章 §4 定义 |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins` |
| 适用 / 裁剪 | 适用；无独立数据库表，§5 聚焦 JSON 无锁读迁移、自动 Steer 持久化护栏、内存生命周期与 `localStorage` |
| Gate / 审批对应版本 | `Gate 3` / `Approved`（`v1.2`） |

## 1. 目标、边界与设计决策

| REQ / IMP / RISK | 必须保持的不变量 | 方案响应 / 契约与决策 | 来源 |
| --- | --- | --- | --- |
| `REQ-SD001-01,03` / `RISK-SD001-05` | 单卡片唯一 `.sd-card`；合格主会话 `pillVisible` 恒 `true`；HUD 异常不阻断 `.sd-list` | `DEC-SD001-02`、`CONTRACT-SD001-04` | `01`/`02` |
| `REQ-SD001-02` / `RISK-SD001-05,06` | 规则评估零 Token、纯函数、200 条 `p50 < 5ms`、无运行中子 Agent 才报 `⏸`、代次/数值时钟/去重合并 | `DEC-SD001-03` | `01`/`02` |
| `REQ-SD001-04` / `RISK-SD001-01,02` | 历史 `state.json` 不丢且无队列自锁、损坏不盲覆写、`personal_core_guard.py` 尊重 `PASEO_HOME` | `DEC-SD001-01` | `01`/`02` |
| `REQ-SD001-05` / `RISK-SD001-03,07` | 手动一律走 RPC（主会话与合格直属子 Agent）；自动 Steer 默认关、仅合格顶层主会话+当前活跃 `turnId`+无等权限、300s/2次锁定、持久化护栏 | `DEC-SD001-04`、`CONTRACT-SD001-01..03` | `01`/`02` |
| `REQ-SD001-08` / `SRC-05` | 子 Agent 订阅槽生命周期、每子 Agent 独立摘要节流与 `subagentSummaries`、手动 Steer 准入与自动 Steer 隔离、UI 汇总与子会话禁渲染 | `DEC-SD001-02,04`、`CONTRACT-SD001-02,03,04` | `01` |
| `REQ-SD001-06` / `RISK-SD001-04` | Runner 动态默认模型、零递归/本次定向清理、单槽锁至 `close`+清理完、`45s` `SIGTERM`+`500ms` `SIGKILL`、全链路脱敏+禁未核验 SHA | `DEC-SD001-05`、`CONTRACT-SD001-01,03,05` | `01`/`02` |

### 1.1 核心决策记录（与用户 7 项拍板对齐）

| DEC ID | 候选方案与取舍 | 选择与有证据理由 | 影响与代价 | 权限 |
| --- | --- | --- | --- | --- |
| `DEC-SD001-01` | A. 留 `subagent-dock` 只读兼容壳 vs **B. 全量重命名 `session-dock` 不留兼容壳** | **选 B**：目录 `git mv`、`id="session-dock"`；`state.ts` 拆无锁读防同队列自锁，首次幂等拷贝（保留旧备份）；同步改 `config.json` 与 `personal_core_guard.py`（尊重 `PASEO_HOME`） | 历史旧卡片显示 `"Plugin timeline item unavailable."`（用户已确认接受）；需严格执行唯一写者正反向交接 | 用户已拍板 |
| `DEC-SD001-02` | A. 双卡片叠层 vs **B. 单卡片 `.sd-card` + 分离 `pillVisible`/`cardExpanded`** | **选 B**：复用 `.sd-card` 与 `--sd-*` 变量，无子 Agent 时只渲染 `.sd-hud-section`；`pillVisible` 对合格主会话始终为 `true`；`cardExpanded` 按「未确认新高等级告警 > 手动覆盖 > 4 条件自动展开」计算并存 `session-dock:ui:v1:<agentId>` | `SyncSubagentDockOptions` 新增属性全部 optional，1621 行原有单测零结构破坏 | 用户已拍板 |
| `DEC-SD001-03` | 客户端推导 vs 协议改造 | **选客户端纯函数 + 实时观测推导**：`shared/hud-rules.ts` 复用 `session-hud.ts` + `live-issue.ts` 规则；`client/timeline-monitor.ts` 用代次守卫、`refetch(tail)` + `subscribe` 缓冲合并、数值毫秒时间戳、`(turnId, callId)` 去重更新与 `firstSeenAt` Map | 不改动 `@getpaseo/protocol`；重启前端前已开始的工具不回溯 `⏱` 慢工具 | `SRC-02` 证据核验 |
| `DEC-SD001-04` | 客户端直发/双通道 vs **全部手动走服务端 RPC + 服务端 daemon 驱动自动 Steer** | **选统一服务端收敛**：取消客户端直调 `send()`，所有手动 Steer 一律经 `session-dock.trigger-steer`（独立于自动配额），`trigger-steer` 与 `refresh-summary` 使用 `assertEligibleSummaryOrManualSteerAgent` 放行合格顶层主会话及合格直属子 Agent（自动 Steer 仍仅限 `assertEligibleMainAgent` 合格顶层主会话）；服务端通过钩子/RPC 缓存 `PaseoApi`，发前调用 `handle.refresh()` 与 `timeline.refetch` 并在最后一次异步读取后复核目标资格、`status === "running"`、真实字段 `activeTurn?.turnId` 非空且 `Array.isArray(pendingPermissions) && pendingPermissions.length === 0`（禁用中断运行回合的 `handle.reload()`）；自动 Steer 锁定 `300s` 下限、`2` 次上限、按 `agentId` 串行占位，**发送前先持久化 `status: "inflight"` 占位至 `state.json` 再调 `send()`** | 明确 `@getpaseo/client` `send()` 无 `expectedTurnId` 参数的残余极短竞态窗（串行锁+发前复核+`inflight` 保守恢复最小化） | 用户已拍板 + `SRC-03` §4.2 + `SRC-05` |
| `DEC-SD001-05` | Paseo 隐藏 Agent vs **外部无工具 CLI（`pi` 默认 / `grok` 可选）** | **选外部 CLI**：按 runner 解析有效默认模型（`pi` → `"magpie/group/normal"`，`grok` → `"grok-4.7"` `--reasoning-effort low`）；`grok` 传 `GROK_MEMORY=0`、`GROK_SESSION_SEARCH=0` 并仅定向清理本次临时目录与本次会话残留；复用并扩展 `server/redact.ts`（含裸 `token=`）且强制 allowlist 校验 + 清洗自由文本未核验 SHA | 依赖本机 CLI 存在；缺失时降级保留旧摘要并记 warn，Phase 1 规则 HUD 不受影响 | 用户已拍板 + `SRC-03` §3 |

## 2. 架构视图

### 2.1 容器与组件边界视图（近似视角）

```mermaid
flowchart LR
    subgraph CLIENT["Paseo Desktop/Web 客户端 (session-dock)"]
        IC["index.client.tsx (入口 + pillVisible/cardExpanded + Settings 屏)"]
        TM["client/timeline-monitor.ts (代次守卫 + 合并队列 + 数值时钟 + 5s tick)"]
        HR["shared/hud-rules.ts (纯函数规则引擎)"]
        WEB["client/web.ts (单卡片 .sd-card: .sd-hud-section + .sd-list + try-catch)"]
        IC --> TM
        TM --> HR
        IC --> WEB
    end
    subgraph SERVER["Paseo Daemon 服务端 (session-dock)"]
        IS["index.server.ts (Hook/RPC 缓存 PaseoApi + 生命周期清理 + 15s巡检)"]
        ST["server/state.ts (无锁内读 + 队列写 + 自动迁移 + Steer记录)"]
        AS["server/auto-steer.ts (顶层会话/活跃turn/无等权限 + 占位锁 + 300s/2次)"]
        SM["server/summarizer.ts (水位合并 + 单槽互斥至close + 45s/500ms强杀)"]
        RD["server/redact.ts (全链路脱敏含裸token= + SHA清洗)"]
        IS --> ST
        IS --> AS
        IS --> SM
        SM --> RD
        AS --> HR
    end
    CLIENT <-->|"PluginRpcContract (唯一Steer/HUD/刷新入口) + Settings"| SERVER
    TM <-->|"agents.ref(id).timeline refetch/subscribe"| PASEO["Paseo AgentRuntime"]
    AS -->|"agents.ref(id).send(template, steer) 无sourceAgentId"| PASEO
    SM -->|"spawn 隔离子进程"| CLI["pi CLI (默认) / grok CLI (可选)"]
```

### 2.2 模块职责与最小修改清单

| 模块路径 | 变更性质 | 核心职责 | 复用与隔离边界 |
| --- | --- | --- | --- |
| `session-dock/shared/hud-rules.ts` | 新增（纯函数） | 融合 `session-hud.ts`（`⏸`/`⏱`/`✗`/`◐✓✓✓✗`/`⚠`）与 `live-issue.ts`（4 模式 `looping`、`PACED_MS=30s`、轮询豁免、`STUCK_TOOL_MS=45m`、运行中子 Agent 抑停）；导出 `hasIncompleteTodo(items)` 与高等级告警判断 `isHighSeverityIssue(issue)` | **前后端共用**，无 DOM/React/Node 依赖；200 条评估 `p50 < 5ms` |
| `session-dock/shared/settings.ts` | 新增 | `defineSettings`（`id: "session-dock"`, `scope: "host"`, `version: 1`）、`resolveEffectiveSummaryModel(runner, rawModel)` 与 3 条 `PluginRpcContract`（`session-dock.get-hud-state`、`session-dock.trigger-steer`、`session-dock.refresh-summary`） | 客户端与服务端共用 Zod Schema；`autoSteer` 字段名全局统一 |
| `session-dock/client/timeline-monitor.ts` | 新增/扩展 | 维护主会话 `sessionGeneration`/`subscriptionGeneration` 与子 Agent 订阅槽 `subMonitors: Map<string, SubagentSlot>`（含 `slotGeneration`）；入口规范化毫秒时间戳为 `number \| null`；按 `(turnId, callId)` 原地合并状态并强制终态严格高于 `running`；`replacement`/`subscription_restored` 裁剪至最新 `200` 条；仅对 `meta.activeSubagents` 中 `running`/`initializing` 且非后台未归档子 Agent 建 `timeline.subscribe` + `refetch` 并随 5s `ruleTimer` 重算（传 `activeSubagents: []` 不抑停），结束/归档/移除即递增 `slotGeneration` 释放订阅、保留末次 `evaluation` 并丢弃迟到事件；切主会话或 `dispose()` 清空 `subMonitors`；`triggerSteer`/`refreshSummary` 放行活跃或已跟踪子 Agent | 抽取共享合并/归一化逻辑避免主/子重复；不直接调用 `send()` |
| `session-dock/client/ui-state.ts` | 扩展 | 导出 `isMainDockAgent(agent)`（`isEligibleDockParent(agent) && resolveParentAgentId(agent) === null`）与 `aggregateDockAlertState`（汇总主与子告警计数，子高危告警键前缀 `subagent:${sub.id}:${issue.key}` 参与破窗展开与命名空间隔离） | 保证子 Agent 会话不渲染 Dock/胶囊 |
| `session-dock/client/web.ts` | 扩展 | 在 `.sd-card` 内位于 `.sd-header` 与 `.sd-list` 之间插入 `.sd-hud-section`；`.sd-header` 与 `.sd-hud-section` 汇总子 Agent 告警数；`.sd-row` 行内渲染 `.sd-row-alert-badge`、`.sd-row-summary`（取 `subagentSummaries[child.id]`）及仅 `child.status === "running"` 且有告警时的 `.sd-row-steer-btn`（`stopPropagation` 防导航，不渲染自动 Steer 徽标）；无子 Agent 时隐藏 `.sd-list`；外层 `try-catch` 降级 | `SyncSubagentDockOptions` 新增字段（`subagentEvaluations?`、`onSteerSubagent?` 等）全 optional；复用 `--sd-*` CSS 变量 |
| `session-dock/client/settings-screen.tsx` | 新增 | `client.addSettingsScreen` 渲染配置表单；切换 `summaryRunner` 时同步重置/提示对应默认模型；锁定 `autoSteerCooldownSec`（`300..3600`）与 `autoSteerMaxPerTurn`（`1..2`）输入校验 | 复用 `@getpaseo/plugin/client/ui` 与 `useSettings` |
| `session-dock/index.client.tsx` | 扩展 | 扩展 `COMPOSER_PILL_ID = "session-dock"`；使用 `isMainDockAgent` 门禁（子 Agent 会话直接 `unmountSubagentDock` 且不显示胶囊）；以 `aggregateDockAlertState` 驱动 `cardExpanded`、折叠记录与胶囊状态；读写 `localStorage` 唯一键 `session-dock:ui:v1:<agentId>`（含 `dismissedIssueKeys: string[]`，上限 `16`）；向 `syncSubagentDock` 透传 `subagentEvaluations` 与 `onSteerSubagent`；旧 `turnId` 的 `autoSteer` 计数不渲染到当前回合 | 保留现有 `agent-store.ts` 与 `timeline-cards.tsx` 逻辑不变 |
| `session-dock/server/state.ts` | 扩展 | 路径改 `session-dock/state.json`；拆分无锁 `readStateFileUnlocked()` 与队列化 `readState()`/`updateState()` 彻底防自锁；新增可选 `autoSteerRecords` 持久化（支持 `inflight`/`sent`/`failed`）；损坏/无权限告警且绝不将未知历史当空状态盲覆写 | 保留 `withChildLock` 与 `0700/0600` 原子写入 |
| `session-dock/server/redact.ts` | 扩展 | 在原有 `redactSecrets` 基础上补齐裸 `token=` 正则，新增 `sanitizeSummaryInput(text, maxBytes=8192)` 及自由文本 SHA 清洗 `stripUnverifiedCommitSha(text)` | 同时服务于 `hooks.ts` 汇报卡、`summarizer.ts` 输入输出与服务端日志 |
| `session-dock/server/summarizer.ts` | 新增 | 按 `agentId` 维护单槽互斥锁、活动水位（`latestActivitySeq` / `sampledActivitySeq` / `lastSummarizedSeq` / `pendingRerun` / `runGeneration`）；`turn.after` 仅传 `entry.turnId === endedTurnId` 条目；动态解析 `pi`/`grok` 默认模型；`grok` 传 `GROK_MEMORY=0`、`GROK_SESSION_SEARCH=0` 并定向清理本次临时目录/会话残留；allowlist Zod 校验并映射 DTO；`45s` `SIGTERM` → `500ms` `SIGKILL`，严格至 `close`+清理完才释放锁并按 `Math.max(0, nextAllowedAt - Date.now())` 至多合并重跑 1 次 | 异常记脱敏 warn 不抛外层；失败保留最近有效摘要；关闭/切换/归档/卸载取消并丢弃迟到结果 |
| `session-dock/server/auto-steer.ts` | 新增 | 复用 `shared/subagents.ts`（`isEligibleDockParent` & `resolveParentAgentId === null`）与 `isIgnoredHelperAgent` 过滤仅合格顶层主会话；发前调 `handle.refresh()` + `timeline.refetch`，按真实 `Array.isArray(pendingPermissions) && pendingPermissions.length === 0` 与 `activeTurn?.turnId` 校验且仅对该 `turnId` 去重尾窗判定打转；按 `agentId` 串行占位并**先写 `status: "inflight"` 占位到 `state.json` 再调 `send()`**（明确拒绝回滚 `turnCount - 1` + 30s 短退避；成功写 `"sent"`；结果未知或重载见 `"inflight"` 保守视为已占配额与 300s 冷却绝不重发）；使用固定安全模板发送无 `sourceAgentId` Steer | 读/写 `state.ts` 持久化 `autoSteerRecords`；重启未确认安全边界时跳过当前旧活动回合且保留冷却下限 |
| `session-dock/index.server.ts` | 扩展 | 在 `server.addHook` / `server.handle` 入口缓存 `PaseoApi`（因 `PluginServerContext` 无 `server.paseo`）；注册 `settings` 与 3 条 RPC handler（共用同宿主 `paseo` 合格顶层主会话校验）；监听 `agent.turn.before/after`、`agent.permission.before/after`、`agent.archive/close.after`；15s 巡检使用缓存 `PaseoApi`；cleanup 清定时器、锁、abort 信号与状态 | 保留原有 `hooks.ts` 派发/汇报卡逻辑 |
| `personal_core_guard.py` L138 | 外部同步 | 路径解析依次检查 `PERSONAL_CORE_SUBAGENT_DOCK_STATE`（**仅用于单测覆盖**）→ `${PASEO_HOME:-~/.paseo}/plugin-data/session-dock/state.json` → `${PASEO_HOME:-~/.paseo}/plugin-data/subagent-dock/state.json` | 仅改路径解析，不改变识别与拦截语义；生产切换前必核未设覆盖变量 |

## 3. 运行时、规则推导与失败恢复

### 3.1 客户端规则监控、时间线合并与手动/自动 Steer 协同路径

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户/Composer
    participant C as 客户端 (timeline-monitor + web.ts)
    participant S as 服务端 (RPC + auto-steer)
    participant R as Paseo AgentRuntime

    C->>C: 递增 sessionGeneration / subscriptionGeneration
    C->>R: timeline.refetch(tail, 120) + subscribe
    Note over C: subscription_restored/replacement 缓冲实时事件后合并快照, 裁剪<=200条
    loop 每 5s 或新 timeline 事件
        C->>C: 校验 generation 匹配, 按 (turnId, callId) 合并并规范化数值毫秒时间戳
        C->>C: evaluateSessionHud(items, firstSeenAt, activeSubagents, nowMs)
        alt 解析或渲染异常
            C->>C: try-catch 捕获 -> HUD 降级文案, .sd-list 保持正常
        else 正常渲染
            C->>U: 更新唯一 .sd-card 与 pillVisible/cardExpanded
        end
    end
    opt 用户点击「纠偏 Steer」
        C->>S: RPC session-dock.trigger-steer { agentId, expectedTurnId, issueKey? }
        S->>S: 异步 refresh + timeline.refetch(tail) -> 读取后复核合格顶层主会话/running/activeTurn?.turnId===expectedTurnId/pendingPermissions.length===0
        S->>R: send(safeTemplatePrompt, { activeTurnBehavior: "steer" }) [无 sourceAgentId]
        S-->>C: { ok, code, message, autoSteer } (手动不消耗自动配额)
    end
    opt 服务端 Hook / 15s 巡检命中合格顶层主会话当前活跃 activeTurn?.turnId 高置信 looping
        S->>S: 按 agentId 串行占位 -> 异步 refresh+refetch 后复核 running/activeTurn?.turnId/pendingPermissions.length===0/冷却>=300s/count<2
        S->>S: 先写 state.json 占位 { status:"inflight", turnId, lastAttemptAt, turnCount+1 }
        S->>R: send(safeTemplatePrompt, { activeTurnBehavior: "steer" }) [无 sourceAgentId]
        S->>S: 成功改写 "sent"; 明确拒绝回滚 turnCount-1 + 30s退避; 未知/重载见 "inflight" 保守占配额+300s冷却
        S-->>C: get-hud-state 返回匹配当前 turnId 的 autoSteer 展示「已自动纠偏 N/2」
    end
```

#### 3.1.1 时间线合并、代次防错写与状态机细节（闭合 P1-01 / P1-04）

1. **双代次防错写**：切换 `agentId` 时递增 `sessionGeneration` 并立即清理上一会话订阅；每次重拉/重订阅递增 `subscriptionGeneration`。任何异步 `refetch`、`get-hud-state` 或 `refresh-summary` 返回时，若 `respAgentId !== activeAgentId` 或代次不匹配，直接丢弃。
2. **时钟规范化、去重合并与终态单调性**：所有输入时间戳（`entry.timestamp`、`event.timestamp`、`agent.updatedAt`）在进入规则与监控器前统一经 `toEpochMs(raw)` 解析为 `number | null`（非法/空/`NaN` 字符串一律转为 `null`）；`firstSeenAt` 仅存有效 `number`（`eventTsNum ?? Date.now()`）。工具调用以 `(turnId ?? "__unknown__", callId)` 为唯一键原地合并状态（保留原 `firstSeenAt`），绝不将同一次调用的多次流事件累加为多步失败或打转。**状态机单调性约束**：实时流事件无 `seq` 字段，终态集合（`"completed"` / `"failed"` / `"canceled"`）严格高于 `"running"`；合并时若目标键在快照或本地已处于终态，而新到或缓冲实时事件为 `"running"`，**禁止覆盖倒退回 `"running"`**。
3. **重连与重置顺序（严格区分双分支）**：
   - **`replacement` 分支**（收到新 `epoch`）：立即记录新 `epoch`、递增 `subscriptionGeneration`、**彻底丢弃旧代次全部条目与旧 `bufferedEvents`**、置 `resyncing = true`，并仅暂存此后属于该新 `epoch` 期间到达的实时事件至 `bufferedEvents`；待 `refetch({ direction: "tail", limit: 120, wholeTurns: true })` 返回且代次及 `epoch` 均匹配时，**以新 `refetch` 快照作为唯一基线写入**，再按 `(turnId, callId)` 与上述终态单调性约束叠加**仅属于新 `epoch` 期间缓存的 `bufferedEvents`**，最后置 `resyncing = false` 并裁剪至最新 `200` 条。
   - **`subscription_restored` 分支**：保留当前 `epoch`、置 `resyncing = true`（递增 `subscriptionGeneration`），先将补拉期间到达的实时事件暂存 `bufferedEvents`；待 `refetch({ direction: "tail", limit: 120, wholeTurns: true })` 返回且代次有效时，**以 `refetch` 快照覆盖基线**，再按 `(turnId, callId)` 与终态单调性约束幂等叠加 `bufferedEvents`（快照已为终态而缓冲事件为 `running` 时不倒退），最后置 `resyncing = false` 并裁剪至最新 `200` 条。
4. **双源独立与回合隔离**：客户端本地规则引擎（`LiveIssue`）与服务端 `get-hud-state`（`summary`、`autoSteer`）各自定源；当 `remoteState.autoSteer.turnId !== activeTurnId` 时，客户端不展示旧回合的「已自动纠偏 N/2」徽标。
5. **多告警折叠集合（`dismissedIssueKeys`）**：`localStorage` 存储 `{ manualState, dismissedIssueKeys: string[], updatedAt }`（上限 `16` 个去重键）。用户手动收起时把当前活跃高等级告警集合 `activeHighIssues.map(i => i.key)` 一并写入 `dismissedIssueKeys`；仅当 `activeHighIssues.some(i => !dismissedIssueKeys.includes(i.key))` 时破窗强制展开，折叠前并存的多条旧告警在刷新与重算后保持收起。

### 3.2 服务端小模型摘要器并发互斥、生命周期取消与超时强杀（闭合 P1-06 / P1-07）

```mermaid
sequenceDiagram
    autonumber
    participant H as 周期(180s) / turn.after(10s防抖) / 手动RPC(30s节流)
    participant M as Summarizer (按agentId单槽状态 & 水位)
    participant D as redact.ts
    participant P as 子进程 (pi / grok)

    H->>M: scheduleSummary(agentId, trigger, endedTurnId?)
    alt trigger=="turn_after" 且尾窗过滤 entry.turnId===endedTurnId 为空
        M-->>H: 放弃本次结束触发 (绝不把新回合 B 混入 A)
    else 活动水位无新增 (latestActivitySeq <= lastSummarizedSeq) 且非手动
        M-->>H: 跳过本次
    else 该 agentId 互斥锁占用 (running == true)
        M-->>H: 置 pendingRerun = true (待锁释放后合并调度 1 次)
    else 可执行 (running = true, runGeneration = ++gen, sampledActivitySeq = latestActivitySeq, pendingRerun = false)
        M->>D: sanitizeSummaryInput(仅匹配回合或最新窗口, 8192) [含裸token=]
        D-->>M: 脱敏且截断文本
        M->>P: spawn(pi或grok, 隔离参数/环境变量)
        alt 45s 内正常退出且输出通过 allowlist Zod 校验且 runGeneration 未失效
            P-->>M: stdout JSON
            M->>M: strip code_version + 清洗SHA -> 更新缓存并置 lastSummarizedSeq = sampledActivitySeq
        else 45s 超时或异常或 runGeneration 被取消
            M->>P: 45s 发 SIGTERM -> 宽限 500ms -> 未退则 SIGKILL
            M->>M: 保留上一份有效摘要 (不推进 lastSummarizedSeq)
        end
        M->>M: 等 close + 清理临时目录/本次 Grok 残留 -> running = false 放锁
        opt pendingRerun == true 且 latestActivitySeq > lastSummarizedSeq 且未归档启用
            M->>M: 仅合并调度 1 次延后重跑, delay = Math.max(0, nextAllowedAt - Date.now())
        end
    end
```

1. **结束防抖严格按回合过滤（`turn.after` `10s`）**：触发 `turn.after` 防抖时，拉取尾窗并**严格过滤 `entry.turnId === endedTurnId` 的条目**传给 `sanitizeSummaryInput`；当尾窗同时包含刚结束回合 A 与新回合 B 时，仅消费 A 的条目，绝不把 B 混入 A；过滤结果为空则放弃本次结束触发。
2. **水位采样、提交与合并延后重跑**：
   - 任何新活动均递增 `latestActivitySeq`；启动摘要任务时置 `running = true`、`pendingRerun = false` 并采样 `sampledActivitySeq = latestActivitySeq`；
   - 运行期间若收到新活动使 `latestActivitySeq > sampledActivitySeq`（或新的有效触发），置 `pendingRerun = true`；
   - **仅当正常提交且 `runGeneration` 未失效时**才推进 `lastSummarizedSeq = sampledActivitySeq`（超时、失败或被新代次取消均不推进）；
   - 等待子进程 `close` 事件与临时资源清理完毕后释放互斥锁（`running = false`）；放锁时若 `pendingRerun === true` 且尚未挂起 `rerunTimer`，仅合并调度 **1 次**延后重跑，延迟为 `Math.max(0, nextAllowedAt - Date.now())`。

1. **动态模型解析与 Grok 隔离清理**：
   - `resolveEffectiveSummaryModel(runner, rawModel)`：`pi` 默认 `"magpie/group/normal"`，`grok` 默认 `"grok-4.7"`（锁定 `--reasoning-effort low`）；当 `rawModel` 为空或等于另一 runner 默认值时自动回退至当前 runner 默认值。
   - `grok` 调用传 `GROK_MEMORY=0`、`GROK_SESSION_SEARCH=0`，在独立临时目录 `<tmp>/session-dock-sum-XXXXXX` 运行；通过独立临时标识或在 `finally` 中仅删除本次临时目录及本次新建的 Grok 本地会话目录/索引条目（参考 `agent-observatory/server/grok-runner.ts` 按本次 session 精确比对清理），严禁触碰用户既有 `~/.grok/sessions` 记录。
2. **输出信任边界与取消语义**：
   - 模型输出先经固定 allowlist Zod Schema 校验并映射 `snake_case → camelCase DTO`，强制剥离 `code_version` 等多余键；`goal`/`progressDone`/`progressCurrent`/`blocked`/`reviewFindings[].issue` 经过 `redactSecrets` 与 `stripUnverifiedCommitSha`（剔除/脱敏未经服务端核验的 SHA 证据声明）。
   - 当 `summaryEnabled` 关闭、切换 runner/model、`agent.archive.after`、`agent.close.after` 或插件卸载时，立即清除定时器、递增 `runGeneration`、终止在途子进程并丢弃任何迟到回调。

### 3.3 规则融合精确字段映射（弥补 SDK 无工具级时间戳）

1. **工具输入与输出标准化（复用 `live-issue.ts` `toolStepOf`）**：
   - 从 `AgentTimelineItem`（`type === "tool_call"`）读取 `name`、`detail`、`metadata`、`status`、`error`。若 `name === "other"`，取 `metadata.kind || detail.label || "tool"` 并用 `metadata.title` 参与输入指纹拼接。
   - **慢工具 `⏱` 与 `PACED_MS = 30_000ms`**：在 `subscribe` 流首次看到 `(turnId, callId)` 处于 `status === "running"` 时记录数值毫秒 `firstSeenAt.set(key, eventTsNum ?? Date.now())`；仍在运行且 `nowMs - firstSeenAt >= 20_000` 显示 `⏱ <tool> Xs`；历史 `refetch` 条目用规范化后的 `entryTsNum` 供 `PACED_MS` 判定（优先读 `detail.durationMs`），不反推 `⏱` 慢工具告警以防误报。
2. **重复失败 `✗` & 测试三态 `◐/✓✓/✓✗`**：
   - 取最新窗口（`<=200` 条）中去重合并后的最近 20 条终态 `tool_call`，按 `(name, shortLabel)` 统计连续/累计失败（遇同 key `completed` 清零）；`>=2` 展示 `✗ <tool>×N <short>`，归为高等级告警 `repeat_fail`。
   - 匹配 `TEST_COMMAND_RE`（`/\b(test|pytest|jest|vitest|gradle\w*|mvn|npm\s+(run\s+)?test|compileJava|go\s+test|cargo\s+test)\b/`）的 `shell` 调用取最新一条：`running`→`◐`，`completed`→`✓✓`，`failed`→`✓✗`，命令串先过 `redactSecrets`（含裸 `token=`）后取首行截断展示。
3. **停滞 `⏸` 与 Todo 漂移 `⚠`**：
   - 若存在任意 `status === "running" || "initializing"` 的子 Agent，**直接抑制 `⏸` 停滞告警**；否则主会话处于 `running`/`initializing` 时，取 `lastActivityAt = max(有效 timeline 毫秒时间戳, toEpochMs(agent.updatedAt) ?? 0)`，存在 `running` 工具用 `45m`（`2_700_000ms`），无 `running` 工具用 `10m`（`600_000ms`）。
   - 取时间线最后一条 `item.type === "todo"`：使用 `items.some(t => !t.completed && t.status !== "completed")` 计算 `hasIncompleteTodo` 决定自动展开；同时提取 `in_progress` 条目分词与最近 12 条 `tool_call` 标签做关键词重合检查，无重合则行尾标 `⚠`（若最近无任何工具调用记录则不误报漂移）。

## 4. 接口、DTO 与设置契约

### 4.1 契约清单

| CONTRACT ID | 提供方 / 消费方 | 协议与名称 | 兼容与版本 | 安全与边界 |
| --- | --- | --- | --- | --- |
| `CONTRACT-SD001-01` | 服务端 ↔ 客户端 | `defineSettings("session-dock", scope: "host", version: 1)` | v1 新增 | `cooldownSec >= 300`、`maxPerTurn <= 2`、无凭据 |
| `CONTRACT-SD001-02` | 服务端 → 客户端 | RPC `session-dock.get-hud-state` | v1.3 扩展 | 基于同宿主 `paseo` 校验统一合格主会话（`assertEligibleMainAgent`，或合格子 Agent 查询自身时 `subagentSummaries` 为 `undefined`）；主会话返回 `autoSteer`、脱敏摘要与 `subagentSummaries` |
| `CONTRACT-SD001-03` | 客户端 → 服务端 | RPC `session-dock.trigger-steer` & `session-dock.refresh-summary` | v1.3 扩展 | 共用 `assertEligibleSummaryOrManualSteerAgent` 校验合格主会话或合格直属子 Agent；每子 Agent 独立 30s 摘要节流；手动 Steer 异步读取后复核 `running`/`activeTurn?.turnId`/`pendingPermissions.length===0`，固定模板发送；独立于自动配额 |
| `CONTRACT-SD001-04` | 客户端内部 | `SyncSubagentDockOptions`（`client/web.ts`） | v1 向后兼容扩展 | 新增 `hud?` / `onSteer?` / `onRefreshSummary?` 全 optional |
| `CONTRACT-SD001-05` | 服务端摘要器 ↔ CLI | `SummaryModelOutputSchema` + `stripUnverifiedCommitSha` | v1 新增 | 固定 allowlist 校验、strip `code_version`、自由文本清洗未核验 SHA |

### 4.2 关键 Schema 定义（Zod 精确字段）

- **`CONTRACT-SD001-01` 设置 Schema**：
  ```ts
  summaryEnabled: z.boolean().default(true)
  summaryRunner: z.enum(["pi", "grok"]).default("pi")
  summaryModel: z.string().default("magpie/group/normal") // resolveEffectiveSummaryModel 按 runner 回退 "magpie/group/normal" / "grok-4.7"
  summaryIntervalSec: z.number().int().min(60).max(900).default(180)
  autoSteerEnabled: z.boolean().default(false)
  autoSteerCooldownSec: z.number().int().min(300).max(3600).default(300) // 锁定下限 300s
  autoSteerMaxPerTurn: z.number().int().min(1).max(2).default(2)        // 锁定上限 2 次
  ```
- **SDK 入参校验与 Handler 业务错误边界（三条 RPC 统一约定）**：
  - **SDK/路由层输入拒绝**：三条 RPC 的 `input` 均经 `PluginRpcContract.input`（Zod）校验；对空串/缺参/非法类型等不满足 `input` Schema 的畸形请求，SDK/RPC 路由层在进入 handler 前直接抛 Zod 校验拒绝（RPC reject）。
  - **Handler 业务错误结构与双层准入**：进入 handler 的请求基于 `context.paseo`（`PluginHandlerContext.paseo`）区分两类准入：
    - `assertEligibleMainAgent(paseo, agentId)`（用于自动 Steer 及主会话 HUD 聚合判定）：要求目标存在且 `isEligibleDockParent(agent) && resolveParentAgentId(agent) === null && !isIgnoredHelperAgent(agent)`。
    - `assertEligibleSummaryOrManualSteerAgent(paseo, agentId)`（用于 `trigger-steer` 与 `refresh-summary`）：若目标为合格顶层主会话直接放行；若为子 Agent，须同时满足自身未归档（`!agent.archivedAt`）、非后台（`!agent.background`）、非内部（`!agent.internal`）、非 helper（`!isIgnoredHelperAgent(agent)`）、有工作区（`isEligibleDockParent` 对应工作区条件）且其 `resolveParentAgentId(agent)` 指向的父会话通过 `assertEligibleMainAgent`（即父会话为合格主会话）。不满足时业务失败一律返回 `{ ok: false, code, message, ... }`，不抛未捕获异常。
  - **SDK 真实字段与快照刷新方法**：`@getpaseo/protocol` `AgentSnapshotPayload` 与 `@getpaseo/client` `PaseoAgentHandle` 中，权限请求字段为数组 `pendingPermissions: AgentPermissionRequest[]`（以 `Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length === 0` 判定无待审批权限），活跃回合字段为 `activeTurn?: { turnId: string; startedAt: string | null } | null`（以 `agent.activeTurn?.turnId` 校验）；刷新快照使用非中断方法 `await handle.refresh()`（**严禁调 `handle.reload()`**，因 SDK 文档注明 `reload()` 会重开会话并中断运行中回合）。
- **共用 DTO Schema**：
  ```ts
  const AutoSteerInfoSchema = z.object({
    turnId: z.string().nullable(),
    count: z.number().int().min(0).max(2),
    maxPerTurn: z.number().int().min(1).max(2),
    lastSteerAt: z.string().nullable(),
    lastIssueKey: z.string().nullable(),
  });
  const SessionSummaryDtoSchema = z.object({
    goal: z.string().optional(),
    progressDone: z.string().optional(),
    progressCurrent: z.string().optional(),
    blocked: z.string().optional(),
    reviewFindings: z.array(z.object({
      issue: z.string(),
      severity: z.enum(["high", "medium", "low"]),
      fixed: z.boolean(),
    })),
    runner: z.enum(["pi", "grok"]),
    model: z.string(),
    updatedAt: z.string(),
  });
  const SubagentSummaryStateSchema = z.object({
    agentId: z.string(),
    summary: SessionSummaryDtoSchema.nullable(),
    summaryRunning: z.boolean(),
  });
  const SessionHudRemoteStateSchema = z.object({
    agentId: z.string(),
    summary: SessionSummaryDtoSchema.nullable(),
    summaryRunning: z.boolean(),
    autoSteer: AutoSteerInfoSchema,
    // 仅当 get-hud-state 目标为合格顶层主会话时返回；键为直属合格未归档子 Agent 的 agentId
    subagentSummaries: z.record(z.string(), SubagentSummaryStateSchema).optional(),
  });
  ```
- **`CONTRACT-SD001-02` `session-dock.get-hud-state` 契约**：
  - `input`：`z.object({ agentId: z.string().min(1) })`
  - `output`：
    ```ts
    z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), code: z.literal("OK"), message: z.string(), state: SessionHudRemoteStateSchema }),
      z.object({ ok: z.literal(false), code: z.literal("INVALID_TARGET"), message: z.string(), state: z.null() }),
    ])
    ```
- **`CONTRACT-SD001-03` 手动 Steer 与刷新摘要 RPC 契约**：
  - `session-dock.trigger-steer`（**所有手动 Steer 唯一通道**）：
    - `input`：`z.object({ agentId: z.string().min(1), expectedTurnId: z.string().min(1), issueKey: z.string().min(1).optional() })`
    - `output`：
      ```ts
      z.discriminatedUnion("ok", [
        z.object({ ok: z.literal(true), code: z.literal("OK"), message: z.string(), autoSteer: AutoSteerInfoSchema }),
        z.object({
          ok: z.literal(false),
          code: z.enum(["INVALID_TARGET", "AGENT_NOT_RUNNING", "STALE_TURN", "PERMISSION_PENDING", "NO_ACTIVE_ISSUE", "SEND_FAILED"]),
          message: z.string(),
          autoSteer: AutoSteerInfoSchema.optional(),
        }),
      ])
      ```
    - **严格执行顺序**：① 通过 `context.paseo.agents.ref(input.agentId)` 调 `await handle.refresh()` 并以 `assertEligibleSummaryOrManualSteerAgent` 核查目标为同宿主合格顶层主会话或合格直属子 Agent（否则 `INVALID_TARGET`）；② 异步拉取当前回合尾窗 `const page = await handle.timeline.refetch({ direction: "tail", limit: 120, wholeTurns: true })`；③ **在最后一次异步读取返回之后**再次调用 `const refetched = await handle.refresh()` 获取最新快照，并同步复核 `agent.status === "running"`（否则 `AGENT_NOT_RUNNING`）、`agent.activeTurn?.turnId === input.expectedTurnId`（否则 `STALE_TURN`）与 `Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length === 0`（否则 `PERMISSION_PENDING`）；④ 仅取 `page.entries` 中 `entry.turnId === input.expectedTurnId` 的去重条目运行 `evaluateSessionHud` 确认命中当前活跃告警（若传 `issueKey` 须匹配，否则 `NO_ACTIVE_ISSUE`；严禁透传时间线/模型自由文本）；⑤ 以**固定安全模板**调用 `await handle.send(FIXED_MANUAL_STEER_TEMPLATE, { activeTurnBehavior: "steer" })`（不传 `sourceAgentId`；独立于 `autoSteer.count` 与 `300s` 冷却；失败返回 `SEND_FAILED`）。
  - `session-dock.refresh-summary`：
    - `input`：`z.object({ agentId: z.string().min(1) })`
    - `output`：
      ```ts
      z.discriminatedUnion("ok", [
        z.object({ ok: z.literal(true), code: z.literal("OK"), message: z.string(), state: SessionHudRemoteStateSchema }),
        z.object({
          ok: z.literal(false),
          code: z.enum(["INVALID_TARGET", "SUMMARY_DISABLED", "THROTTLED", "ALREADY_RUNNING"]),
          message: z.string(),
          retryAfterMs: z.number().int().nonnegative().optional(),
          state: SessionHudRemoteStateSchema.nullable(),
        }),
      ])
      ```
    - 校验顺序：① `assertEligibleSummaryOrManualSteerAgent`（否则 `INVALID_TARGET` + `state: null`）；② `summaryEnabled === true`（否则 `SUMMARY_DISABLED` + 当前 `state`）；③ 按目标 `agentId` 独立节流：距上次手动刷新 `< 30s` 返回 `THROTTLED` + `retryAfterMs` + 当前 `state`；④ 单槽运行中置 `pendingRerun = true` 并返回 `ALREADY_RUNNING` + 当前 `state`；⑤ 立即触发本次摘要并返回 `{ ok: true, code: "OK", message, state }`（主会话下次 `get-hud-state` 可在 `subagentSummaries[childId]` 读取最新状态）。
- **`CONTRACT-SD001-05` 摘要输出 Allowlist Schema**：
  ```ts
  SummaryModelOutputSchema = z.object({
    goal: z.string().max(300).optional(),
    progress_done: z.string().max(400).optional(),
    progress_current: z.string().max(400).optional(),
    blocked: z.string().max(300).optional(),
    review_findings: z.array(z.object({
      issue: z.string().max(240),
      severity: z.enum(["high", "medium", "low"]),
      fixed: z.boolean(),
    })).max(8).optional(),
  }).strip(); // 强制剥离 code_version 等未列字段，映射字段后再执行 redactSecrets + stripUnverifiedCommitSha
  ```
- **错误与超时契约**：后台轮询（10s–15s）超时静默保留上次状态；仅在用户主动点击手动按钮且返回 `ok: false` 时展示 Toast；`pi`/`grok` `45s` `SIGTERM` + `500ms` `SIGKILL` 由服务端内部处理，不向前端抛未捕获异常。

## 5. 数据、状态与迁移设计

- **ER 视图**：N/A（无关系型数据库；持久化仅为单个 JSON 文件 `$PASEO_HOME/plugin-data/session-dock/state.json`）。
- **状态文件结构与发前占位持久化（`server/state.ts`）**：沿用 `PersistedSubagentDockState`（`version: 1`、`dispatchedChildren`、`reportedTurns`，上限 5000 条）不破坏 `personal_core_guard.py` 对 `dispatchedChildren` 的读取契约；新增可选字段 `autoSteerRecords?: Record<string, { status: "inflight" | "sent" | "failed"; lastSteerAt: number; lastAttemptAt: number; backoffUntil?: number; turnId: string; turnCount: number; lastIssueKey: string | null }>`（上限裁剪）。自动 Steer 在最后一次异步读取复核通过后、**调用 `send()` 前先原子持久化占位记录 `{ status: "inflight", turnId, lastAttemptAt: now, lastSteerAt: now, turnCount: prevCount + 1, lastIssueKey }` 到 `state.json`**；`send()` 返回明确同步/协议拒绝错误时回滚 `turnCount - 1` 并写 `status: "failed"` + `backoffUntil: now + 30_000`；`send()` 成功更新 `status: "sent"`；若投递后回写前进程重载，启动恢复看到 `status === "inflight"` 按保守策略视为已占用本次配额与自 `lastAttemptAt` 起算的 `300s` 冷却（绝不重发）。`SessionSummary` 缓存存服务端内存（按 `agentId` Map 管理）。
- **无自锁读取与安全迁移流程**：
  - `SessionDockStateStore` 明确拆分底层无锁 `readStateFileUnlocked(filePath)` 与排队 `readState()` / `updateState()`。`updateState` 内部直接调用 `readStateFileUnlocked()`，**绝对禁止在 `stateWriteQueue` 内部再次调用入队方法**，彻底消除首次直接写入且目标不存在时的自锁风险。
  - `ensureMigratedUnlocked()` 在 `stateWriteQueue` 锁内（仅当目标 `session-dock/state.json` 不存在且旧 `subagent-dock/state.json` 存在时）二次复查目标仍不存在 → 调 `readStateFileUnlocked(legacyPath)` 读取并验证合法 JSON 对象结构 → 创建 `0700` 目录并原子写临时文件 `rename` 至 `session-dock/state.json`（`0600`），**保留旧文件作只读备份**。
  - 若读取时发现目标或旧文件损坏（非法 JSON）或权限异常（`EACCES`/`EPERM`），记录 error/warn 日志并标志状态异常；**严禁将未知/损坏历史当作全新空状态盲写覆盖原 `state.json`**，防止丢失既有 `dispatchedChildren`/`reportedTurns`/`autoSteerRecords`。
- **`localStorage` 折叠与忽略告警状态**：唯一键格式 `session-dock:ui:v1:<agentId>`，JSON 结构 `{ manualState: "auto" | "collapsed" | "expanded", dismissedIssueKeys: string[], updatedAt: number }`（去重保留最近上限 `16` 个；读写包裹 `try-catch`，缺失或非数组字段规范化为 `[]`，解析异常回退 `{ manualState: "auto", dismissedIssueKeys: [], updatedAt: 0 }`）。仅当当前活跃高等级告警集合存在任一键不在 `dismissedIssueKeys` 时触发破窗展开。

## 6. 兼容性与发布/回退顺序

| 组合 | 状态与行为 | 要求 |
| --- | --- | --- |
| 新插件（`session-dock`） + 旧 `state.json` | 无自锁幂等迁移，保留旧文件备份 | 迁移单测覆盖首次直接写、并发读写、目标已存在不覆盖、损坏/无权限不盲覆写 |
| 新插件（`session-dock`） + 历史时间线卡片 | 历史 `pluginId: "subagent-dock"` 卡降级显示 `"Plugin timeline item unavailable."` | 用户已确认接受，UI 不报错、不影响新卡片 |
| 同步外置脚本 `personal_core_guard.py` | 按 `PASEO_HOME` 优先读 `session-dock/state.json`，回退读 `subagent-dock/state.json` | `PERSONAL_CORE_SUBAGENT_DOCK_STATE` 仅限单测覆盖；生产环境禁止指向旧备份 |

- **前置环境核查（正反向切换共用）**：切换/回滚前必须确认生产与 daemon 运行环境中**未设置指向旧文件或旧备份的 `PERSONAL_CORE_SUBAGENT_DOCK_STATE`**（该变量仅用于单测隔离覆盖）。
- **唯一写者正向切换失败安全顺序**：① **停写**：停 Paseo daemon 或卸载旧 `subagent-dock` 冻结写入；② **原子写入目标并校验可读**：若新旧 `state.json` 均已存在，按并集去重合并 `dispatchedChildren` 与 `reportedTurns` 原子写入目标 `session-dock/state.json`（`0700/0600`），并**立即读取校验目标 JSON 完整可读**；③ **保留/归档来源旧文件**：确认目标可读后保留或只读归档旧来源文件；④ **最后切换配置与脚本并启动**：更新 `personal_core_guard.py` L138（尊重 `PASEO_HOME`）、`~/.paseo/config.json` 与 `paseo-plugins/README.md`，再启动 Paseo daemon 验证加载与隔离 E2E（任意一步失败可安全重试而不丢失双写者数据）。
- **一致回滚与二次升级失败安全顺序**：① **前置检查并停写**：确认未设置指向备份的 `PERSONAL_CORE_SUBAGENT_DOCK_STATE`，停 Paseo daemon 冻结唯一写者；② **原子写回目标旧文件并校验可读**：将 `session-dock/state.json` 中新写入的 `dispatchedChildren` 与 `reportedTurns` **反向并集合并**至临时文件，原子 `rename` 写回旧 `subagent-dock/state.json`（`0600`），并**立即读取校验该旧文件 JSON 完整可读**；③ **再归档来源新文件**：确认目标旧文件完整可读后，再将激活态 `session-dock/state.json` 重命名归档（如 `.rollback-<ts>.bak`）；④ **最后切回包/配置并启动**：从基线 git ref（`e4a2778`）恢复旧 `subagent-dock` 包目录、`~/.paseo/config.json` 与 `personal_core_guard.py` 后启动 daemon（任意一步失败可安全重试而不丢失双写者数据；二次升级时由完整旧文件平滑重迁）。

### 6.1 已知限制与已闭合项说明

服务端 `triggerManualSteer`（`session-dock/server/auto-steer.ts`）与客户端（`session-dock/client/web.ts`）已完成 CR P1-2 规则与取证窗口对齐，历史 3 项已知边界处置如下：

1. **已闭合 · `slow_tool` 慢工具起点对齐**：服务端通过 `resolveRunningToolFirstSeenAt` 对无原生 `detail.durationMs` / `detail.durationSeconds` 的运行中工具，优先采信 Paseo 时间线条目自身可信时间戳（`startedAt` / `createdAt` / `timestamp`），并在无时间戳时回退到服务端轻量 `toolFirstSeenAt` 观测缓存（不采信外部 RPC 入参伪造时间）。剩余边界：若工具既无协议原生耗时也无条目时间戳，仍需自服务端首次观测起满 `20s` 后方可通过服务端 `slow_tool` 复核。
2. **已闭合 · 跨回合 `todo_drift` 对齐**：服务端 `buildEvaluationEntries` 在保持当前 `expectedTurnId` 工具调用严格隔离（不引入旧回合失败或打转）的同时，从 `page.entries` 保留最近一条有效 `todo` 状态并入评估窗口，使跨回合 Todo 漂移与客户端 `evaluateSessionHud` 一致。
3. **已闭合 · `lastActivityAt` 与 UI 按钮对齐**：服务端已向 `evaluateSessionHud` 透传 `agent.lastActivityAt ?? null`；客户端主顶栏 `.sd-steer-btn` 与子行 `.sd-row-steer-btn` 均仅在存在可被服务端复核的 `liveIssues`（`liveIssues.length > 0`）时渲染，并优先传递 `activeHighIssues[0]?.key ?? liveIssues[0]?.key`（单纯 `testStatus === "failed"` 仅展示告警徽标而不渲染无效 Steer 按钮）。

## 7. 测试接缝与可观测性

| 目标模块 | 既有可控接缝 | 04 拟采用测试手段（供 QA 参考） | 日志与脱敏 |
| --- | --- | --- | --- |
| `shared/hud-rules.ts` | 纯函数无副作用 | 构造 `AgentTimelineItem` 数组、规范化时间戳与伪造 `nowMs` 测 5 类规则、4 模式打转、`hasIncompleteTodo`、子 Agent 抑停与固定 200 条样本 `p50 < 5ms` | 无密钥打印 |
| `server/state.ts` | 构造函数支持 `customBaseDir` / `legacyBaseDir` 注入 | 临时目录测试首次直接写无自锁、并发读写、损坏/无权限不盲覆写、`autoSteerRecords` 持久化与正/反向合并回滚 | 路径脱敏 |
| `server/summarizer.ts` | 依赖注入 `spawnRunner`、`timeoutMs` 与 `cleanupGrokSession` | Mock `spawn` 验证 runner 切默认模型、`GROK_MEMORY=0`/`GROK_SESSION_SEARCH=0` 与定向清理、互斥跳过+水位重跑、换回合放弃、`runGeneration` 取消、`45s` `SIGTERM`+`500ms` `SIGKILL`、`redactSecrets`（含裸 `token=`）与伪造 SHA 清洗 | 失败仅脱敏 warn 摘要 |
| `server/auto-steer.ts` & RPC | 依赖注入 `PaseoApi` 缓存、`now` 与模板 | Mock 验证 3 条 RPC 校验/错码、仅合格顶层主会话触发、跳过子 Agent/等权限/旧或空 `turnId`、失败 vs 结果未知、重启恢复护栏、`300s`/`2` 次锁定 | 记录 `[session-dock]` 审计日志 |
| `client/timeline-monitor.ts` & `client/web.ts` | 轻量 Mock DOM、`localStorage` 桩与 Mock `PluginPaseoApi` | 验证双代次防错写、`(turnId, callId)` 合并、`replacement`/`subscription_restored` 缓冲与终态单调不倒退、唯一 `.sd-card`、`pillVisible` 恒显与 `dismissedIssueKeys` 3 级 `cardExpanded`、`try-catch` 降级 | 异常 warn 不崩溃 |

## 8. Gate 3 与评审记录

- [x] `01`/`02` 的 REQ/AC、IMP/RISK 已全部映射到 `DEC`/`CONTRACT` 或明确 N/A。
- [x] 状态机、唯一 RPC 契约、时间线合并、无锁状态迁移与回滚、自动 Steer 作用域/原子性/重启语义、摘要动态模型与生命周期均已锁定。
- [ ] 待独立 CR（`reviewer-codex-sol`）复审收口并经 `led` 核验放行 Gate 3；同时待独立 QA 同步 `04-test-plan.md` 至 `v1.2`。

| 评审版本 / 01/02基线 | 作者 | 评审人/独立性 | led核验 / 必要用户决策 | 日期 | 结论及处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01/02 v1.0` | `fe` | `reviewer-codex-sol`（独立非作者） | 7 项决策已由用户拍板；待 `led` 核验 | `2026-11-29` | `ChangesRequested`（[CR 报告](/tmp/opencode/session-dock-docs-cr.md)：`P1-01..P1-07`、`P2`） | 未审批（被 `v1.1` 替代） |
| `v1.1` / `01/02 v1.1` | `fe` | `reviewer-codex-sol`（独立非作者） | 7 项决策不变 | `2026-11-29` | `ChangesRequested`（[增量 CR 报告](/tmp/opencode/session-dock-docs-cr-v1.1.md)：`P1-01..P1-05`、`P1-07`） | 未审批（被 `v1.2` 替代） |
| `v1.2` / `01/02 v1.2` | `fe` | `led (主控核验，基于 reviewer-codex-sol 首轮+v1.1 增量复审报告逐条关闭 P1-01..P1-08)` | 7 项决策不变；完成定向收口 | `2026-11-29` | `Approved`（闭合 `P1-01..P1-05`、`P1-07`） | `2885d4c78a290ab44f293f7e6cdb97952f3f31ba6a020686bcd598c84897aa69` |
| `v1.3` / `01 v1.3` | `rd` | 待主控核验 | 扩展子 Agent 监工/摘要/手动 Steer（`2026-11-30`） | `2026-11-30` | `InReview`（补充 `subMonitors`、`subagentSummaries`、`assertEligibleSummaryOrManualSteerAgent`、UI 汇总与已知限制） | 待核验 |
