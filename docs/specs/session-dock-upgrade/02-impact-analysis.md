# 02 · 影响范围与风险分析：`session-dock` 统一会话状态坞升级

> 先读 [使用与来源索引](README.md)。本文依据 [01 PRD](01-prd.md)（`v1.2`）对当前源码基线（`e4a2778`）及外部联动配置/脚本进行只读取证与失效模式分析（参考 S04 IEC 60812:2018）。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `SD-001` |
| 文档视角 / 归属服务 | 单仓主分析（含跨仓外置守护脚本协同）/ `session-dock` |
| 文档 ID / 模板修订 | `IMP-SD-001` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.2` / 基线源码 commit `e4a2778926267fb76eadd60f91e016f0c1382f4d` |
| 文档状态 | `Approved` |
| 作者 / 责任人 | `fe`（起草与修订）/ `led`（总影响面核验） |
| 贡献人 / 各服务设计人 | `fe`、`rd`（统一插件范围） |
| 独立评审人 / led 核验人 | `reviewer-codex-sol`（`v1.1` 复审，待 `v1.2` 放行）/ `led` |
| 更新日期 / 来源核查日期 | `2026-11-29` / `2026-11-29` |
| 关联文档与精确版本 | [01 PRD](01-prd.md)（`v1.2`）、[03 技术方案](03-tech-spec.md)（`v1.2`）、[04 测试方案](04-test-plan.md)（索引 `v1.2`，待 QA 另行同步） |
| 共享总纲 / 共享契约 | N/A：单仓插件与已知外部引用点 |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins` |
| 适用 / 裁剪 | 适用；无独立数据库/MQ/分布式缓存，相应维度标记 `N/A` 与理由 |
| Gate / 审批对应版本 | `Gate 2` / `Approved`（`v1.2`） |

## 1. 分析输入、工作区与版本

### 1.1 需求到变更假设

| IMP ID | REQ/AC | 当前基线行为与来源 | 期望变化 / 拟修改范围 | 受波及入口 | 尚未证实假设 |
| --- | --- | --- | --- | --- | --- |
| `IMP-SD001-01` | `REQ-SD001-01,03` | `client/web.ts` 仅渲染 `.sd-header` + `.sd-list`；`index.client.tsx` L234/L244 仅在 `hasChildren` 时显示胶囊 | `.sd-card` 内新增顶部 `.sd-hud-section`；分离 `pillVisible`（合格主会话恒 `true`）与 `cardExpanded`（3 级优先级 + `pending`/`in_progress` 未完 Todo），状态存 `localStorage` `session-dock:ui:v1:<agentId>` | `client/web.ts`、`index.client.tsx` | 待真浏览器 E2E 验证 Atrium 多分屏宽度对齐 |
| `IMP-SD001-02` | `REQ-SD001-02` | 无主会话规则监控；客户端仅用 `agents.list/subscribe` | 新增纯函数 `shared/hud-rules.ts` 与客户端时间线订阅 `client/timeline-monitor.ts`（含代次防错写、数值时间戳规范化、`(turnId, callId)` 合并与重连缓冲） | `shared/hud-rules.ts`、`client/timeline-monitor.ts` | `firstSeenAt` 估算慢工具与服务端重启后的历史恢复精度 |
| `IMP-SD001-03` | `REQ-SD001-04` | 插件位于 `subagent-dock/`，ID 为 `"subagent-dock"`，`state.ts` L39-40 读 `PASEO_HOME`；`personal_core_guard.py` L138 仅用 `os.path.expanduser("~/.paseo/...")` 未读 `PASEO_HOME`；`~/.paseo/config.json` L189/L191 注册旧插件 | `git mv` 目录与 ID 改 `"session-dock"`；`state.ts` 拆无锁读防队列自锁并做正/反向唯一写者交接；同步 `paseo-plugins/README.md`、`config.json` 与 `personal_core_guard.py`（尊重 `PASEO_HOME`） | 4 处外部/根文件 + 全插件清单 | 需在隔离 `PASEO_HOME` 试跑并重启 Paseo daemon 验证插件加载 |
| `IMP-SD001-04` | `REQ-SD001-05` | 服务端 `hooks.ts` 仅写派发/汇报卡，不主动发消息；`PluginServerContext` 无 `server.paseo` 字段 | 新增 `server/auto-steer.ts`（仅合格顶层主会话、跳过子 Agent/后台/内部/权限等待中、持久化最近护栏记录、串行占位防重）+ 唯一手动 RPC `session-dock:trigger-steer` + 钩子/RPC 缓存 `PaseoApi` | `index.server.ts`、`hooks.ts`、`server/state.ts`、`client/web.ts` | 待实测服务端不传 `sourceAgentId` 调 `send` 对活跃回合的中断/插入表现 |
| `IMP-SD001-05` | `REQ-SD001-06` | 无摘要功能；`redact.ts` L27-28 缺裸 `token=` 正则；本机实测存在 `/Users/didi/.local/bin/pi` 与 `/Users/didi/.grok/bin/grok` | 新增 `server/summarizer.ts`（动态默认模型、Grok `GROK_MEMORY=0`/`GROK_SESSION_SEARCH=0` 与本次残留清理、allowlist 校验与 SHA 清洗），扩展 `server/redact.ts` 补裸 `token=` | `server/summarizer.ts`、`server/redact.ts`、`index.server.ts` | `pi` 在 `magpie/group/normal` 下的 JSON 遵循度需真实调用采样验证 |
| `IMP-SD001-06` | `REQ-SD001-07` | `client/web.ts` 无 `try-catch`；现有单测 1621 行 | 客户端渲染与解析外层 `try-catch`；迁移 1621 行单测至 `session-dock/tests/` 并增补新单测 | `tests/*.test.ts`、`client/web.ts` | 无 |

### 1.2 仓库与实际工作区映射

| 服务 / 角色 | 仓库标识 / remote | Repo root / actual worktree | branch / commit / dirty 状态 | 变更性质 / 入口 | 文档与证据位置 |
| --- | --- | --- | --- | --- | --- |
| `session-dock`（主插件） | `github.com/davisjiahao/paseo-plugins` | `/Users/didi/paseo-plugins` | `main` / `e4a2778`（存在未跟踪无关目录与 `.gitignore` 修改，改前需保留） | 直接修改 / Desktop, Web, Server Daemon | `/Users/didi/paseo-plugins/docs/specs/session-dock-upgrade/` |
| `personal-core`（跨仓协同） | 本地插件目录 | `/Users/didi/.gemini/config/plugins/personal-core` | 非独立 git 仓或本地插件目录 | 直接修改 L138 读取路径（尊重 `PASEO_HOME`） | `/Users/didi/.gemini/config/plugins/personal-core/scripts/personal_core_guard.py` |
| Paseo 宿主配置 | 宿主运行时配置 | `/Users/didi/.paseo/config.json` | 非 git 仓 | 直接修改 L189/L191 插件 ID 与路径（实施阶段授权执行） | `~/.paseo/config.json` |
| `agent-observatory` / `pi` 扩展 | 参考来源（只读） | `~/.paseo/plugins/agent-observatory/...` & `~/.pi/agent/extensions/session-hud.ts` | 只读参考 | 不修改 | `/tmp/opencode/subagent-dock-v2-tech-audit.md` |

源码与索引核对：`/Users/didi/paseo-plugins` 下无 `.codegraph/` 索引目录；阶段 0 已使用 `rg` 全量扫描确认全仓（`subagent-dock` 13 个文件 + 根 `README.md`）、`~/.paseo/config.json`、`~/.agents/` 与 `~/.gemini/config/` 中所有 `subagent-dock` 引用点，索引缺失按规则降级为全路径精确正则核查。

## 2. 影响依赖视图

### 2.1 系统与跨仓影响依赖图

```mermaid
flowchart LR
    U["Paseo 客户端 UI (Desktop/Web)"] -->|"Composer Pill + .sd-card + RPC"| P["session-dock 客户端 (index.client.tsx)"]
    P -->|"timeline refetch/subscribe"| H["Paseo Daemon / AgentRuntime"]
    P -->|"RPC trigger-steer / get-hud-state / refresh-summary"| S["session-dock 服务端 (index.server.ts)"]
    S -->|"hooks/RPC 缓存 PaseoApi + send(steer) 无sourceAgentId"| H
    S -->|"spawn 隔离参数 (pi默认 / grok+本次清理)"| CLI["本机 pi CLI (默认) / grok CLI (可选)"]
    S -->|"无锁读+队列原子写 0600"| ST["$PASEO_HOME/plugin-data/session-dock/state.json"]
    G["personal_core_guard.py L138 (跨仓直接修改)"] -->|"按 PASEO_HOME 优先读新路径, 回退旧路径"| ST
    CFG["~/.paseo/config.json L189/L191"] -->|"注册唯一写者插件路径"| S
    OLD["历史时间线卡片 pluginId=subagent-dock"] -.->|"预期降级: unavailable"| U
```

### 2.2 影响清单与边界

| IMP ID / REQ | 影响对象 | 精确定位 | 影响类型 | 行为/契约变化及处置 | 证据级别 | 关联 RISK / DEC |
| --- | --- | --- | --- | --- | --- | --- |
| `IMP-SD001-03` | `subagent-dock` 清单与目录 | `subagent-dock/paseo-plugin.json` L2-3、`package.json` L2 | 直接修改 | `git mv` 为 `session-dock`，ID/Name 改为 `session-dock`；回滚需从基线 git ref 恢复旧包路径并同步数据 | 静态核查 | `RISK-SD001-01` / `DEC-SD001-01` |
| `IMP-SD001-03` | `personal_core_guard.py` | `/Users/didi/.gemini/config/plugins/personal-core/scripts/personal_core_guard.py` L138 | 直接修改（跨仓） | 按 `PERSONAL_CORE_SUBAGENT_DOCK_STATE`（**仅限单测覆盖**）→ `${PASEO_HOME:-~/.paseo}/plugin-data/session-dock/state.json` → `${PASEO_HOME:-~/.paseo}/plugin-data/subagent-dock/state.json` 顺序读取；生产切换/回滚前必须确认未设置指向旧备份的该变量 | 静态核查 | `RISK-SD001-02` / `DEC-SD001-01` |
| `IMP-SD001-03` | `~/.paseo/config.json` | L189 `key=subagent-dock`、L191 `path` | 直接修改 | 更新插件键与绝对路径为 `session-dock`（停写入/交接后切换；回滚时须保证唯一写者并归档新状态文件） | 静态核查 | `RISK-SD001-01` / `DEC-SD001-01` |
| `IMP-SD001-03` | `paseo-plugins/README.md` | `/Users/didi/paseo-plugins/README.md` L24-54 | 直接修改 | 更新插件名、路径与安装命令说明 | 静态核查 | 无 |
| `IMP-SD001-01` | 现有 1621 行单测 | `tests/subagents.test.ts`、`agent-store.test.ts`、`timeline-and-server.test.ts` | 只回归 + 迁移 | 保持 `SyncSubagentDockOptions` 新增字段全部 optional 且默认保留 `.sd-card` 原结构，现有 1621 行仅改导入/插件路径即全绿 | 静态核查 | `RISK-SD001-05` / `DEC-SD001-02` |
| `IMP-SD001-03` | 历史时间线已持久化卡片 | 历史会话 `PluginTimelineItem`（`pluginId: "subagent-dock"`） | 候选排除（已接受降级） | Paseo UI L83-88 硬按 `pluginId` 匹配，用户已拍板不留兼容壳，旧卡显示 `"Plugin timeline item unavailable."` | 静态核查 | `DEC-SD001-01` |
| `IMP-SD001-03` | `.agents` 归档文档/记忆 | `_home/memory/MEMORY.md` 等 3 个文件 | 只读/后续同步 | 非运行依赖，不在本次代码阻塞路径，实施收尾按记忆规范更新 `MEMORY.md` | 静态核查 | 无 |

## 3. 契约、数据与基础设施影响

| 维度 | 涉及资源 | 变化或 N/A 理由 | 存量/新老并存风险 | 03 处置 / 04 验证接缝 |
| --- | --- | --- | --- | --- |
| UI/共享组件/状态 | `client/web.ts`、`.sd-card`、`localStorage` | 新增 `.sd-hud-section`、分离 `pillVisible`/`cardExpanded`、Settings 屏 | 需保证 `SyncSubagentDockOptions` 向后兼容、CSS 隔离及外层 `try-catch` | `CONTRACT-SD001-04` + DOM/E2E 用例 |
| HTTP/RPC/SDK/IDL | `PluginRpcContract`、`defineSettings` | 锁定 3 条 RPC（`get-hud-state`、`trigger-steer`、`refresh-summary`）与宿主校验边界 | 无外部 HTTP 调用方；手动 Steer 一律走服务端 RPC，取消客户端直调 | `CONTRACT-SD001-01..03` |
| 数据表/索引/约束 | N/A | 无数据库表；所有持久化使用 JSON 文件 | N/A | N/A |
| 存量数据/历史版本 | `$PASEO_HOME/plugin-data/session-dock/state.json` | 沿用 `version/dispatchedChildren/reportedTurns` 并新增可选 `autoSteerRecords` 持久化护栏；拆分无锁读防同队列迁移自锁；定义正向迁移与回滚反向合并 | 回滚写入分叉、二次升级跳过已存在目标文件、损坏文件被误覆写 | `DEC-SD001-01` + `RISK-SD001-01,02` + 迁移/回滚单测 |
| MQ/事件/异步任务 | Paseo Hooks + 客户端订阅 + 服务端定时器 | 新增 `agent.turn.before/after`、`agent.permission.before/after`、`agent.archive/close.after` 与 15s 巡检；由钩子/RPC 缓存 `PaseoApi` | 必须过滤子 Agent、`background`/`internal`、summarizer 及权限等待中会话（`pendingPermissions.length > 0`），按 `agentId` 串行占位并在发前落盘 `inflight` | `DEC-SD001-04,05` + hooks/并发单测 |
| 缓存/本地状态 | `localStorage`（折叠与告警忽略态） | 统一唯一键 `session-dock:ui:v1:<agentId>`，JSON 存 `manualState` + `dismissedIssueKeys`（上限 `16` 个） | 解析失败时安全回退 `{ manualState: "auto", dismissedIssueKeys: [], updatedAt: 0 }` | `DEC-SD001-02` |
| 配置/密钥引用 | `defineSettings`（host scope）+ `redactSecrets` | 新增 7 项设置，`autoSteerCooldownSec` 下限 `300`、`autoSteerMaxPerTurn` 上限 `2`；`redact.ts` 补齐裸 `token=` | 禁止将任何凭据或未经核验 SHA 写入摘要输入、DTO 或日志 | `CONTRACT-SD001-01` + `server/redact.ts` 单测 |

## 4. 证据分级与验证缺口

### 4.1 证据登记（阶段 0 只读核查与基线实跑取证）

> 注：本节编号 `EVID-SD001-01..04` 为设计前基线与阶段 0 取证编号，仅用于支撑影响与方案决策；实施后的测试执行证据在 `04-test-plan.md` 与执行报告中以 `EXEC-EVID-*`（或测试报告路径）独立登记，不与基线证据混用。

| EVID ID | 验证判断 | 类型 | 基线/环境 | 方法与观察时间 | 观察结果 / 证据位置 | 能证明 / 不能证明 |
| --- | --- | --- | --- | --- | --- | --- |
| `EVID-SD001-01` | `@getpaseo/plugin` 无 `timeline.get`/`steer()`，可用 `refetch` + `send({ activeTurnBehavior: "steer" })`；`PluginServerContext` 无 `server.paseo`，`send()` 无 `expectedTurnId` | 静态核查 | `0.17.5` d.ts | 读取 SDK `.d.ts`（`2026-11-29`） | 已确认签名与 `sourceAgentId` 差异（[技术审计](/tmp/opencode/subagent-dock-v2-tech-audit.md) §1） | 证明 API 形态与残余竞态窗口；不能证明运行时宿主版本差异 |
| `EVID-SD001-02` | `subagent-dock` 重命名会导致旧历史卡片降级为 `"Plugin timeline item unavailable."` | 静态核查 | `/Applications/Paseo.app` bundle | 读取 `PluginTimelineItemView`（`2026-11-29`） | 确认按 `y.pluginId` 精确查找（[阶段0取证](/tmp/opencode/session-dock-stage0-evidence.md) §2.2） | 证明降级机理；用户已明确接受此结果 |
| `EVID-SD001-03` | 本机存在可用 `/Users/didi/.local/bin/pi` 与 `/Users/didi/.grok/bin/grok` | 实跑观测 | macOS 本机 | `ls -la` 与 `recaps.json` 核查（`2026-11-29`） | 二进制可执行，且 `grok` 已在本机产出 11 条 recap（[阶段0取证](/tmp/opencode/session-dock-stage0-evidence.md) §3.2） | 证明本机 Runner 存在；`pi` 在本需求 prompt 下真实响应需实施后实测 |
| `EVID-SD001-04` | `personal_core_guard.py` 依赖 `subagent-dock/state.json` 区分主控与子 Agent，且未读取 `PASEO_HOME` | 静态核查 | `personal-core` 脚本 L138 | 直接 `read_file` L125-155（`2026-11-29`） | 确认硬编码 `os.path.expanduser("~/.paseo/plugin-data/subagent-dock/state.json")` | 证明必须同步改为尊重 `PASEO_HOME` 并优先读新路径 |

### 4.2 未知项与验证计划

| 未知项 ID / IMP | 缺失证据 | 是否阻塞方案 | 验证方法 | 责任人 / 节点 |
| --- | --- | --- | --- | --- |
| `UNK-01` / `IMP-SD001-05` | `pi -p --model magpie/group/normal ...` 在高噪声会话片段下输出严格 JSON 的稳定率 | 非阻塞（03 已设计 allowlist 校验 + JSON 提取容错） | 实施阶段实跑样本并校验解析率与无残留 | `rd` / 编码验证阶段 |
| `UNK-02` / `IMP-SD001-04` | 服务端不传 `sourceAgentId` 调 `send(..., { activeTurnBehavior: "steer" })` 在 Paseo `>=0.17.5` 运行中回合的真实中断注入效果 | 非阻塞（已有 `daemon-client.js` 源码路径佐证） | 实施后在隔离宿主运行会话触发手动 RPC 与自动巡检观察时间线 | `rd` + `qa` / 隔离 E2E 阶段 |

## 5. 失效模式与风险处置

本需求采用定性优先级（`P0/P1/P2`），按 IEC 60812:2018 失效链分析（不编造无数据的数值 S/O/D 评分）。

| RISK ID / IMP | 功能与失效模式 | 触发原因 | 影响链（局部 → 最终） | 现有控制缺口 | 定性优先级 | 03 设计处置 / 04 关联验证 | 残余风险与责任人 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `RISK-SD001-01` / `IMP-SD001-03` | 状态迁移自锁、损坏盲覆写或回滚/再升级分叉 | ① `updateState` 在 `stateWriteQueue` 内调同队列触发自锁；② 损坏 JSON 被当作空态覆写；③ 回滚后旧插件写旧文件而新 `state.json` 仍存，或未核验目标已落盘即归档、或生产残留 `PERSONAL_CORE_SUBAGENT_DOCK_STATE` 指向旧备份 | 首次写死锁挂死；回滚后新子 Agent 绕过 guard 识别；交接中断丢映射或二次升级丢回滚期数据 | 原 `state.ts` 单路径直读直写，缺无锁内读与唯一写者交接顺序 | `P0` | `state.ts` 拆分 `readStateFileUnlocked()` 杜绝自锁；损坏/无权限禁止盲覆写；正反向交接先确认生产未设置指向旧备份的 `PERSONAL_CORE_SUBAGENT_DOCK_STATE`，严格按「停写 → 原子写入目标 `state.json` 并读取校验 JSON 完整可读 → 再归档来源旧文件 → 最后切换 `config.json` 与脚本并启动唯一写者」失败安全顺序执行（关联 `TC-SD001-08,09`） | 极低；`rd` |
| `RISK-SD001-02` / `IMP-SD001-03` | 隔离环境下主控/子 Agent 身份误判 | `personal_core_guard.py` 未读 `PASEO_HOME`，硬编码读旧路径 `subagent-dock/state.json`，或生产环境误设 `PERSONAL_CORE_SUBAGENT_DOCK_STATE` | 新派发子 Agent 或独立 `PASEO_HOME` 验收环境无法识别主从，或生产仍读旧备份 → 误放行二次派发或漏拦截 | L138 硬编码 `~/.paseo/...` | `P0` | L138 改为尊重 `PASEO_HOME` 优先读 `session-dock/state.json` 并回退旧路径，明确 `PERSONAL_CORE_SUBAGENT_DOCK_STATE` 仅用于单测覆盖（切换/回滚前必核生产未设）；补充 Python 单测（关联 `TC-SD001-09`） | 极低；`rd` |
| `RISK-SD001-03` / `IMP-SD001-04` | 自动 Steer 死循环、跨进程重载丢护栏、已投递未回写重载、并发竞态或误打断 | ① Hook 与 15s 巡检并发通过同一检查；② 进程重载后内存归零对仍活动回合再次连发；③ 误向子 Agent、权限等待中或旧/空 `turnId` 发送；④ `send()` 无 `expectedTurnId` 参数；⑤ **已调用 `send()` 投递但状态终态尚未回写 `state.json` 即发生进程重载** | 重复打断长任务、污染子 Agent 或在审批弹窗期间强行插话；已投递未落盘重载后读取旧记录误判为未发送并绕过配额/冷却重发 | 目前无服务端 Steer 护栏、作用域过滤与发前 `inflight` 占位持久化 | `P0` | 默认关；发前调用 `handle.refresh()` 与尾窗拉取，在最后异步读取后校验同宿主合格顶层主会话+`status==="running"`+`activeTurn?.turnId`+`pendingPermissions.length === 0`，仅匹配该 `turnId` 去重尾窗；`300s` 跨回合冷却+`2` 次上限；按 `agentId` 串行占位并**先持久化 `status: "inflight"` + `turnId` + `lastAttemptAt` + `turnCount + 1` 至 `state.json` 再调 `send()`**；明确拒绝回滚 `turnCount - 1` + `30s` 短退避；成功更新 `"sent"`；结果未知或重载恢复见 `"inflight"` 保守视为已占配额与 `300s` 冷却绝不重发（关联 `TC-SD001-04,05,10,19`） | 低（残余 `send` 无 `expectedTurnId` 的极短投递竞态窗）；`rd` |
| `RISK-SD001-04` / `IMP-SD001-05` | 摘要子进程泄漏、Grok 本地残留或凭据/伪造 SHA 外泄 | ① 超时或中途切换/卸载未等退出清理就重入；② `grok` 默认写本地记忆/会话索引或误删用户既有会话；③ 裸 `token=` 漏脱敏或自由文本夹带虚假 SHA | 僵尸进程堆积、污染/误删用户 Grok 会话、敏感凭据外泄或误导评审结论 | 现有 `redact.ts` 缺裸 `token=` 且未建 runner 生命周期与输出边界 | `P0` | `pi`/`grok` 按 runner 回退默认模型；`GROK_MEMORY=0`/`GROK_SESSION_SEARCH=0` 且仅清理本次临时目录与本次会话；`45s` `SIGTERM`+`500ms` `SIGKILL` 到 `close`+清理完才释放互斥锁；`runGeneration` 取消丢弃迟到结果；`redact.ts` 补裸 `token=`；allowlist 校验+自由文本清洗未核验 SHA（关联 `TC-SD001-06,07,16`） | 低；`rd` |
| `RISK-SD001-05` / `IMP-SD001-01,06` | 畸形时间线数据或旧回包拖垮输入区/误覆写 | `AgentTimelineItem` 缺字段、非数值字符串时间戳、切会话后迟到回包或重连重复项 | `.sd-card` 异常、阈值失效、A 会话数据被 B 会话旧回包覆盖或同调用重复计步 | `client/web.ts` 无 `try-catch` | `P1` | 全链路外层 `try-catch` 降级保护；`sessionGeneration`/`subscriptionGeneration` 丢弃迟到回包；毫秒时间戳规范化与 `(turnId, callId)` 去重合并（关联 `TC-SD001-11,14,15`） | 极低；`fe` |
| `RISK-SD001-06` / `IMP-SD001-02` | 慢工具计时与停滞误报 | `AgentTimelineItem` 无原生 `startedAt/endedAt`；或父会话在等运行中子 Agent | 把正常等待子 Agent 或历史耗时误标为 `⏸`/`⏱` | 协议字段限制 | `P1` | 仅对 `subscribe` 实时观测到的 `running` 工具用 `firstSeenAt` 计时；存在运行中子 Agent 直接抑制 `⏸`；规则引擎加轮询与 30s 豁免（关联 `TC-SD001-01,02,03`） | 低；`fe` |
| `RISK-SD001-07` / `IMP-SD001-04` | 真入口 E2E 开启全局 Steer 外溢污染宿主业务会话 | `session-dock` 设置为 `scope: "host"`，若在日常宿主开启 `autoSteerEnabled=true`，15s 巡检会扫描同宿主全部运行中主会话 | 真实日常开发会话被测试插件自动发送 Steer 纠偏消息 | 共享宿主无测试隔离边界 | `P0` | 真入口 E2E 必须使用独立 `PASEO_HOME`、独立端口与测试工作区；严禁在日常共享宿主开启全局 `autoSteerEnabled`（关联 `TC-SD001-18,19`） | 极低（隔离后消除）；`qa` |

## 6. Gate 2 与交接

- [x] 每个 REQ/AC 均已映射到 IMP 与具体文件路径/行号，无索引命中未被当成零影响。
- [x] 静态核查、实跑观测与未知验证项已严格区分，跨仓 `personal_core_guard.py`（含 `PASEO_HOME`）协同项已锁定。
- [x] 自锁、回滚分叉、环境变量覆盖、已投递未回写即重载、Grok 本地残留与全局 Steer 污染等失效链已补齐并关联 TC。
- [ ] 待主控核验放行并经独立 CR（`reviewer-codex-sol`）复审收口 Gate 2。

| 评审版本 / 01基线 | 作者 | 评审人/独立性 | led核验 | 日期 | 结论/问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01 v1.0` | `fe` | `reviewer-codex-sol`（独立非作者） | 待核验 | `2026-11-29` | `ChangesRequested`（[CR 报告](/tmp/opencode/session-dock-docs-cr.md)：`P1-02`、`P1-05`、`P1-06`、`P2`） | 未审批（被 `v1.1` 替代） |
| `v1.1` / `01 v1.1` | `fe` | `reviewer-codex-sol`（独立非作者） | 待核验 | `2026-11-29` | `ChangesRequested`（[增量 CR 报告](/tmp/opencode/session-dock-docs-cr-v1.1.md)：`P1-02`、`P1-05`） | 未审批（被 `v1.2` 替代） |
| `v1.2` / `01 v1.2` | `fe` | `led (主控核验，基于 reviewer-codex-sol 首轮+v1.1 增量复审报告逐条关闭 P1-01..P1-08)` | `led` 已核验 | `2026-11-29` | `Approved`（闭合 `P1-02`、`P1-05`） | `b1f6575e5490063abddf32750a22df2abdbd3121b5c29ece4d2cdf3937e38b94` |
