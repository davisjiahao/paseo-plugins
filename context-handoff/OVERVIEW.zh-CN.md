Context Handoff 在每次 Agent 回合完成后监测上下文 token 用量，在窗口耗尽前自动创建新会话接力，并在必要时触发 `/compact` 作为压缩兜底。

## 工作方式

服务端 Hook 在 `agent.turn.after` 事件中检查 `contextWindowUsedTokens`，并结合 `parentAgentId` 与 `paseo.parent-agent-id` 标签区分主会话和子会话：

- **主 Agent**（默认 300,000 tokens）：提取原始任务目标、最近对话、最新 Todo/Plan、变更文件与命令/错误摘要，完成敏感凭据脱敏后落盘至 `~/.paseo/plugin-data/context-handoff/handoffs/`（目录 `0700`、文件 `0600`），在同一工作区创建独立顶层新会话（首条 Prompt 含旧会话 ID、标题与归档路径），并在新旧会话时间线追加可点击的双向跳转通知。
- **子 Agent**（默认 250,000 tokens）：在同一工作区以相同父 ID 嵌套创建接力子会话（同时设置 `parent` 与 `paseo.parent-agent-id`），保留角色前缀与约束块，向未归档父会话发送新 ID 与归档计划通知；开启对应归档开关时按 `archiveDelayMinutes`（默认在接力首轮完成后延迟 `30` 分钟归档，`0` 立即归档，`-1` 永不自动归档）持久化调度旧会话归档。
- **已知限制（延迟归档）**：宿主 Paseo 0.18.1 调用 `contribute()` 时不传 API 且无插件就绪事件，插件重载后若无任何会话事件，到期的待归档任务需等待下一次会话或工作区事件才会被处理（记录不丢，仅执行延迟）。宿主归档为无条件操作（`archive_agent_request` 仅带 `agentId`），即便插件在归档前紧邻重新校验，延迟到期瞬间若用户恰好在旧会话启动新回合，该回合仍可能因残留竞态窗口被归档取消。以上两项均需宿主提供启动钩子与条件归档能力后才能彻底消除。
- **`/compact` 兜底**（默认主 350,000 / 子 300,000 tokens）：未归档会话达到压缩阈值且支持 `/compact` 命令时发送 `/compact`；压缩回合本身不触发 Handoff 或二次压缩。
- **防重复触发**：通过单 Agent 内存串行锁与 `state.json` 持久化记录避免每轮重复创建；仅当后续 `/compact` 使 token 回落至 Handoff 阈值的 85% 以下后再爬升时，才允许再次 Handoff。

## 配置与要求

- 要求 Paseo 版本 `>=0.17.5`。
- 可在 **设置 > 插件 > Context Handoff** 中动态选择主/子 Agent 的目标 `provider/model`、`modeId`、`thinkingOptionId`、四个 token 阈值以及启用/归档开关。

## 数据与权限

插件仅在本地守护进程读取会话快照与时间线，脱敏 API Key、Token、Cookie、URL 密码和私钥后写入 `~/.paseo/plugin-data/context-handoff/`，不会向任何外部服务传输数据。
