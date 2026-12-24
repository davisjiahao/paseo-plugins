Context Handoff 在每次 Agent 回合完成后监测上下文 token 用量，支持在原会话内自动原地交接或创建新会话接力，并在必要时触发 `/compact` 作为压缩兜底。

## 工作方式

服务端 Hook 在 `agent.turn.after` 事件中检查 `contextWindowUsedTokens`，并结合 `paseo.session-role`、`parentAgentId` 与 `paseo.parent-agent-id` 标签区分主会话和子会话；主/子会话拥有独立的自动 Handoff 策略（默认主 `auto`、子 `new-session`，手动 Fork 行为不变）：

- **自动 Handoff 策略**：
  - `auto`（主会话默认）优先保留原 Agent。双 ID 路径仅在确认尚未发出切换请求且源会话安全时才允许回退新建。
  - `new-session`（子会话默认）：始终沿用既有方式创建新接力会话。
  - `in-place`：仅在原会话内交接，禁止新建接力会话；原地不可用或失败时显式发通知。
- **原会话原地交接路径**（复用脱敏上下文快照与 L2 约束账本）：
  - **双 ID** 通过本地 `switchAgentProvider` 在 `codex` 与 `codex-alt`、原生 `antigravity` 与 `better-paseo-antigravity` 间分别双向轮换。Agent ID 与时间线保留，底层 Session 更新，宿主仍可能携带近期对话。
  - **路由** 顶层主控跨模型切换仅限 `antigravity/gemini-4-neon`（`xhigh`）与 `codex/gpt-6.3-astra`（`high`）；评审/顾问（`Astra xhigh`，`auto-review`）及所有受派子会话（含普通开发和 QA 的 `Neon high`、重度开发的 `Astra high` + `full-access`）不参与主控自动路由。仅符合条件的顶层主控通过 `route=heavy` 切到原生 Codex 时使用 `full-access`，包括从日常 `default` 模式升档。回切日常和 Astra 故障降级均转到原生 `antigravity/gemini-4-neon`（`xhigh`，`default`）。目标主 ID 明确不可用时停止切换。
  - **交接与续问** `better-paseo-antigravity` 和 `codex-alt` 只用于同族原地交接。同档续问保留当前 ID，同族交接沿用受支持的权限模式。
- **新建接力会话路径**：
  - **主 Agent**（默认 250,000 tokens）：提取原始任务目标、最近对话、最新 Todo/Plan、变更文件与命令/错误摘要，完成敏感凭据脱敏后落盘至 `~/.paseo/plugin-data/context-handoff/handoffs/`（目录 `0700`、文件 `0600`），在同一工作区创建独立顶层新会话（首条 Prompt 含旧会话 ID、标题与归档路径），并在新旧会话时间线追加可点击的双向跳转通知。
  - **子 Agent**（默认 200,000 tokens）：在同一工作区以相同父 ID 嵌套创建接力子会话（同时设置 `parent` 与 `paseo.parent-agent-id`），保留角色前缀与约束块，向未归档父会话发送新 ID 与归档计划通知；开启对应归档开关时按 `archiveDelayMinutes`（默认在接力首轮完成后延迟 `30` 分钟归档，`0` 立即归档，`-1` 永不自动归档）持久化调度旧会话归档。
- **已知限制（延迟归档）**：宿主 Paseo 0.18.1 调用 `contribute()` 时不传 API 且无插件就绪事件，插件重载后若无任何会话事件，到期的待归档任务需等待下一次会话或工作区事件才会被处理（记录不丢，仅执行延迟）。宿主归档为无条件操作（`archive_agent_request` 仅带 `agentId`），即便插件在归档前紧邻重新校验，延迟到期瞬间若用户恰好在旧会话启动新回合，该回合仍可能因残留竞态窗口被归档取消。以上两项均需宿主提供启动钩子与条件归档能力后才能彻底消除。
- **其他 Provider** 保留原有的 `/compact` 兼容路径。双 ID 路径不发送 `/clear` 或 `/compact`。
- **AGY 冷缓存原地交接**：主会话完成回合后达到 `120,000` tokens，即准备同族原生切换待办；闲置超过 `300` 秒后，下一次人工纯文本输入或 `subscribe: true` 子 Agent 的 `agent-notification` 推送由 AGY `PreInvocation` Hook 零 Token 刹停，再复用静默回执在原窗口续传摘要与原消息。独立于 `300K` 的 `auto` / `silent` 策略，保持原模型与权限；`AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS=0` 可关闭，`AGENT_CTX_COLD_GAP_SECONDS` 可覆盖闲置秒数。带图/附件、斜杠命令、待审权限及非通知类 `<paseo-message>` 均安全绕过；`paseo-wait-batch` 的后台 `[Message]` 唤醒不拦截。
- **确认与恢复** 发请求前持久化待办。目标配置匹配、底层 Session ID 已变更且续接消息对应的首轮正常完成后才确认。超时保留待办，后续事件继续核对，不重投。首轮明确失败或取消时保留快照，后续新回合可再次交接。

## 配置与要求

- 要求 Paseo 版本 `>=0.19.1`。双 ID 配置示例见 [README](README.md)。Codex 需在守护进程的 `agents.providers` 中为 `codex-alt` 设置 `extends: "codex"`。Antigravity 需同时保留原生 `antigravity` 并安装 Fan Kai 的 Better Paseo Antigravity（`better-paseo-antigravity`），无需额外配置 relay 项。更新配置后重启守护进程。插件不会自动改写配置。
- 可在 **设置 > 插件 > Context Handoff** 中独立配置主/子 Agent 的自动 Handoff 策略（`auto` / `new-session` / `in-place`）、目标 `provider/model`、`modeId`、`thinkingOptionId`、四个 token 阈值以及启用/归档开关。

## 数据与权限

插件仅在本地守护进程读取会话快照与时间线，脱敏 API Key、Token、Cookie、URL 密码和私钥后写入 `~/.paseo/plugin-data/context-handoff/`，不会向任何外部服务传输数据。

## 输入建议（第一期）

- 仅在普通顶层空闲会话且插件总开关开启时生效；草稿在本地按规则判断，不调用模型、不上传、不落盘或写日志，空/斜杠/模糊/冲突输入默认静默。
- 明确新话题建议「新建草稿」（仅当前工作区创建同模型、保留权限模式的空白草稿，不带旧历史），相关分支建议「分支草稿」，`>= 100,000` tokens 且闲置估算 `>= 30` 分钟的明确续问建议「接力草稿」（复用 `focused` 精简摘要附件，不触发自动接管状态机）。
- 仅在用户明确点击后准备目标草稿，可随时忽略当前草稿；不拦截 Enter、不自动发送或归档，保留源会话与原稿、不覆盖目标已有文字，原附件无法移交时会明示提示。
