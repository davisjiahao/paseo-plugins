# Paseo 连续会话可行性调研

调研日期为 2026-12-02。目标是让桌面、Web、iOS 和 Android 在同一个可见聊天页中接续 Codex、Claude Code、Antigravity（AGY）、Pi 和 OpenCode。每一棒保留其 Paseo agent 和 harness 会话。跨 harness 的任务上下文通过 daemon 上的 handoff 文件传递，聊天页按需查看和打开底层会话。

## 结论

**同页跨 harness 的视觉效果可以在独立插件页实现原型。要沿用 Paseo 原生聊天页并以文件控制交接，优先复用上游原生切换，并补齐宿主扩展接口。** 最新稳定版 0.18.2 上，`addScreen` 可按 `threadId` 打开插件页，SDK 可按 agent 获取历史、订阅流、发送和处理待响应请求。方案可复用 `context-handoff` 的交接能力，并由 `paseo-multi-repo` 将多棒收为单个侧栏入口。iOS、Android 端到端与五个 harness 完整接力仍待实测。 [最新稳定版](https://github.com/getpaseo/paseo/releases/tag/v0.18.2) · [0.18.2 插件契约](https://github.com/getpaseo/paseo/blob/v0.18.2/public-docs/plugins/reference.md) · [0.18.2 SDK 契约](https://github.com/getpaseo/paseo/blob/v0.18.2/public-docs/sdk/reference.md)

如果交付范围要求在 0.18.2 的原有 `paseo/agent` 标签直接改绑、透传全部现有聊天卡片或完整复用原生 composer，公开插件接口无法做到。0.18.2 的 `useComposer().setProvider()` 会拒绝更换运行中 agent 的 provider，时间线 transformer 面向已绑定的单条 agent 时间线。较新的 `PluginWorkspaceLayout` 需要 0.18.3，并且描述的是打开、移动和摆放标签页。 [0.18.2 Composer API](https://github.com/getpaseo/paseo/blob/v0.18.2/public-docs/plugins/reference.md#composer-items) · [新版 Workspace Layout API](https://paseo.sh/docs/plugins/reference.md#workspace-layout)

现成插件 `anh-chu/switch-provider` 0.2.1 支持 Paseo 0.11.2 及以上。它在同一 workspace 新建或导入一个 Paseo agent，并把界面焦点切过去，原 agent 保留。Claude Code、Codex、Pi 和 OpenCode 之间优先走 `txcript` 会话格式转换与导入。涉及 Antigravity 等其他 provider 时，插件把历史写成 daemon 临时目录里的 Markdown，由新 agent 先读。它已提供 0.18.2 上可用的跨 harness 交接入口。原生同页体验仍由上游 `main` 的同 `agentId` 切换实现，复核的 `211416b8` 提交仍沿用原时间线并创建目标 harness session。此处依据插件发布说明和上游源码，未运行插件切换。 [Switch provider 发布说明](https://paseo.sh/zh-CN/plugins/anh-chu/switch-provider) · [上游原生切换](https://github.com/getpaseo/paseo/blob/211416b8eb0e9c58d586f7e2babf8451bb06f08e/packages/server/src/server/agent/agent-manager.ts#L2359)

针对上游 `main`（`5029998013ff968034e4264ded418ed834cf1b70`）原生切换与当前公开 SDK/hooks 的插件扩展边界复核结论如下：
1. **观察切换与后台 session 清单（部分可行 / 需原生扩展）**：公开 hooks 无 `provider_switch` 专用事件，但原生切换会经 `buildLaunchContext` 触发 `agent.open.before`（同 `agentId` 下 `provider` 变更）并在时间线写入 `provider_switch` 条目；当前 0.18.2 公开 SDK 仅暴露当前活动会话的 `runtimeInfo`，未暴露 daemon 持久化的 `previousSessions`。插件可基于 `agent.open.before` + `runtimeInfo`/时间线自建清单，但直接读取原生 `previousSessions` 或订阅专用切换 hook 需原生扩展。
2. **首轮用户消息前替换或补充 `chat_history`（确定不可做，需原生扩展）**：`switchAgentProviderUnlocked` 在单次切换事务内完成 `createSession`、`buildActiveSwitchHandoff` 生成 `chat_history` 文本附件、以及 `admitFirstTurn` 提交首轮；公开 hooks 缺少发送前/切换前消息拦截点（`agent.turn.before` 为无等待通知，`agent.open.before` 不可改 prompt/attachment 且 `appendSystemPrompt` 对 ACP 适配器无效），插件无法在首轮前替换或补充 `chat_history`。
3. **按 ID 切回旧 harness session / 逐个打开原生页（确定不可做，需原生扩展）**：原生常规切换固定 `createSession()` 并关闭源 live session，公开 SDK 未暴露按 `sessionId` 恢复或切回旧会话的接口；`navigation.openAgent` 仅按 `agentId` 打开原生页，因多段会话共享同一 `agentId`，无法将各历史 harness session 逐个打开为独立原生页。

综上，**旧版插件原型**（每棒保留独立 `agentId` + 插件连续页聚合 + `context-handoff` 写 daemon handoff 文件）与**原生切换最低扩展点**职责清晰分离：若走原生同 `agentId` 切换路线，上游至少需补齐（a）首轮交接上下文注入/替换 hook（支持 handoff 文件替换或补充 `chat_history`）、（b）公开 `previousSessions` 读取与按 `sessionId` 切回能力，以及（c）独立查看/打开历史底层会话的原生入口；在此之前，插件仅适合观测与补充展示，无法仅靠公开 API 接管原生切换的交接文件与旧会话切回。

## 新发现：Paseo 上游原生切换

对上游 `main` 的 `5029998013ff968034e4264ded418ed834cf1b70` 定点核对后，发现已经有前端暂存模型选择，以及 daemon 侧 `switchAgentProviderUnlocked`。它给目标 provider 新建独立 session，关闭源 live session，将新 session 注册到**原来的 Paseo agentId**，并在原时间线写入 `provider_switch` 记录，包含前后 provider、model、session ID。原生页和其附属插件界面可以沿用原 agent 身份。 [上游前端暂存](https://github.com/getpaseo/paseo/blob/5029998013ff968034e4264ded418ed834cf1b70/packages/app/src/composer/provider-switch/store.ts#L200) · [上游切换事务](https://github.com/getpaseo/paseo/blob/5029998013ff968034e4264ded418ed834cf1b70/packages/server/src/server/agent/agent-manager.ts#L2812) · [原 ID 与切换记录](https://github.com/getpaseo/paseo/blob/5029998013ff968034e4264ded418ed834cf1b70/packages/server/src/server/agent/agent-manager.ts#L2924)

已核对的常规切换路径使用 `targetClient.createSession()`，并向目标会话的首轮附加 `chat_history` 文本。插件可以提供一个由用户主动选入草稿的附件来源。要让 handoff 文件自动接管原生切换的上下文，需要宿主在切换事务内开放交接输入。上游原生切换尚未进入当前稳定版 0.18.2，两端移动客户端仍待实测。 [创建目标 session](https://github.com/getpaseo/paseo/blob/5029998013ff968034e4264ded418ed834cf1b70/packages/server/src/server/agent/agent-manager.ts#L2887) · [文本附件实现](https://github.com/getpaseo/paseo/blob/5029998013ff968034e4264ded418ed834cf1b70/packages/server/src/server/agent/provider-switch/handoff-context.ts#L160) · [Composer 附件来源](https://github.com/getpaseo/paseo/blob/5029998013ff968034e4264ded418ed834cf1b70/public-docs/plugins/reference.md#add-a-composer-attachment-source)

### 公开 SDK/Hooks 扩展边界与顺序核对（`5029998013ff`）

- **切换与发送/hook 顺序（内部事务闭环，无发送前可改 hook）**：`switchAgentProviderUnlocked` 按序执行：`buildLaunchContext`（触发 `agent.open.before`）→ `targetClient.createSession()` → `buildActiveSwitchHandoff()` 生成 `contextKind: "chat_history"` 文本附件 → `closeLiveSessionForSwitch()` 关闭旧会话 → `commitProviderSwitchMarker()` 写 `provider_switch` → `registerSession()` 复用原 `agentId` 并保存 `previousSessions` → `prependHandoffAttachment()` 拼接首轮 prompt → `input.admitFirstTurn()` 在同一切换事务内提交第一轮。公开 hooks（`agent.create.*`、`agent.open.before`、`agent.close.after`、`agent.turn.*`、`agent.permission.*`）中不存在 `agent.send.before` / `provider_switch.before`；`agent.open.before` 仅允许改 `env`、`appendSystemPrompt`（ACP 适配器忽略）、`tools`、`mcpServers`、`wrap`，无法改写 `handoffPrompt` 或附件。 [构建启动上下文](https://github.com/getpaseo/paseo/blob/5029998013ff968034e4264ded418ed834cf1b70/packages/server/src/server/agent/agent-manager.ts#L2862) · [openSession 触发点](https://github.com/getpaseo/paseo/blob/5029998013ff968034e4264ded418ed834cf1b70/packages/server/src/server/agent/agent-manager.ts#L8203) · [关闭旧会话](https://github.com/getpaseo/paseo/blob/5029998013ff968034e4264ded418ed834cf1b70/packages/server/src/server/agent/agent-manager.ts#L2920) · [首轮提交](https://github.com/getpaseo/paseo/blob/5029998013ff968034e4264ded418ed834cf1b70/packages/server/src/server/agent/agent-manager.ts#L2968-L2974) · [公开 Hooks 契约](https://github.com/getpaseo/paseo/blob/v0.18.2/public-docs/plugins/hooks.md)
- **可观测性与清单边界（0.18.2 公开 SDK 未暴露 `previousSessions`）**：daemon 内部 `StoredAgentRecord.previousSessions`（`agent-manager.ts#L2943-L2946`）记录历史 persistence 句柄，但 0.18.2 公开 `PaseoAgentHandle` 仅暴露当前活动会话的 `runtimeInfo`（含当前 `provider`、`sessionId` 等），未发现公开字段暴露 `previousSessions`（上游 `main` 后续发布是否投影到公开 SDK 尚未在运行态实测）。插件可通过监听 `agent.open.before`（同 `agentId` 的 `provider` 变化）与 `timeline.subscribe` / `runtimeInfo` 自行累计后台 session 清单（可用内部状态与公开 API 需严格区分）。 [previousSessions 写入](https://github.com/getpaseo/paseo/blob/5029998013ff968034e4264ded418ed834cf1b70/packages/server/src/server/agent/agent-manager.ts#L2943-L2946) · [0.18.2 SDK Agent Handle](https://github.com/getpaseo/paseo/blob/v0.18.2/public-docs/sdk/reference.md#agent-handle)
- **切回旧 session 与逐个打开原生页（当前公开契约不支持）**：公开 SDK 的 `agents.create` 与 `PaseoAgentHandle` 未提供按旧 `sessionId` 恢复或切回历史独立 harness session 的入口；`navigation.openAgent({ agentId, serverId?, focusHost? })` 仅接受 `agentId`，无法按底层 `sessionId` 打开已关闭的历史段为独立原生页。因此，**旧版插件原型**（每棒独立 `agentId` + 自建连续页）可原生逐个打开每棒，而**原生切换路线**若需同样能力，则必须增加原生扩展点（见「结论」）。 [0.18.2 导航契约](https://github.com/getpaseo/paseo/blob/v0.18.2/public-docs/plugins/reference.md#navigation)

## 版本与本机取证

- `paseo --version`、桌面 App 的 `CFBundleShortVersionString` 和 `paseo daemon status --json` 都返回 0.18.2。本机 daemon 由桌面 App 管理且连接可用。`context-handoff`、`paseo-multi-repo` 和 `session-dock` 已加载。没有改动主 daemon 配置。 [0.18.2 发布说明](https://github.com/getpaseo/paseo/releases/tag/v0.18.2)
- 对上一轮已归档的 AGY 调研 agent 做了只读检查。`paseo agent inspect` 仍能按 ID 找到会话，并报告 `Archived`、`Streaming` 和 `Persistence` 均为真。`paseo --json agent logs --tail 1` 能返回一条历史记录。这验证了 AGY 的本机归档历史读取，原生页跳转和归档后续用仍待分别验证。
- 目录显示 Codex、AGY、Pi 可用。Claude Code 和 OpenCode 在该 daemon 上已禁用。真实跨 harness 测试需要五者都在专用测试 daemon 上可用。 [Provider SDK](https://paseo.sh/docs/sdk/providers.md)
- Xcode 可调用，`simctl` 没有可用的 iOS runtime。已登记的 iPhone 16 Pro 是关闭且无可用 runtime 的模拟设备。未找到 Android `adb` 或可运行的 Android 目标。移动 App 版本、软键盘、通知点击和恢复没有本机端到端证据。
- 可取得版本一致的移动发行包。App Store 列出了 0.18.2，GitHub 发布资产含 0.18.2 Android APK。这证明存在可选测试版本，实际设备安装版本仍须进 App 核对。 [iOS 版本历史](https://apps.apple.com/us/app/paseo-remote-coding-agents/id6758887924?platform=tv) · [Android APK](https://github.com/getpaseo/paseo/releases/expanded_assets/v0.18.2)
- 当前 `e2e` 移动验收需准备兼容 Node 运行时、iOS 模拟器或真机、Android 模拟器或真机，以及可配对测试 daemon 的 Paseo App。已核对的默认 Node 是 23.10.0，Homebrew `node@22` 是 22.22.2。二者均低于当前本地 e2e 指南列出的支持条件。也可以使用项目既有的原生验收脚本，前提是覆盖下面的同等场景。

## 交互和能力边界

| 能力 | 0.18.2 的证据 | 方案与待验证项 |
| --- | --- | --- |
| 同页续聊 | `addScreen` 支持 URL 参数，`addAgentPanel`、`useTabState` 已存在 | 首版优先以 `threadId` 寻址的插件 screen，桌面可另外提供面板入口。手机上验证侧栏入口、返回手势、冷启动重入和切回同一聊天。 |
| 模型选择和草稿 | Provider SDK 可以查询可用模型、模式、推理等级；屏幕可用 React Native 控件 | 选择器只设置下一轮目标，按发送时执行交接。展示当前 agent 与下一轮目标。移动端用底部抽屉，软键盘、中文输入法、系统字号和窄屏独立验收。 |
| 历史、流与重新连接 | `refetch` 支持游标、分页和 epoch，`subscribe` 提供 live 和重连事件 | 启动时读持久化映射并订阅当前 agent。断网回来按每个 agent 的游标补取、合并和去重。遇到 replacement 重新读取受影响的一段。冷启动和连接类型切换也从持久状态恢复。 |
| 历史卡片 | 插件 UI 公共 `Markdown` 支持 iOS、Android、Web；原生 timeline renderer 按宿主的单 agent 渲染流程注册 | 首版自行渲染文本、切换记录、普通审批和经验证的问答。完整工具卡、diff、附件、GenUI 和第三方 composer 插件的同页体验各自取证。 |
| 后端会话查询和跳转 | Agent handle 提供稳定的 `{serverId, agentId}`，`runtimeInfo` 有值时可读 harness session ID；`navigation.openAgent` 支持显式跳转 | 列出真实的每个后台实例、起止轮次、最后状态、前后交接与当前接棒人。切回旧会话成功时更新同一行。新建后继实例时增加一行。原生跳转后的返回、归档可读性要实测。 |
| 等待审批和通知 | SDK 有 pending 请求与响应；0.18.2 支持 ACP 问答、插件通知和 screen 跳转 | 审批绑定请求所属 agent 与 request ID。验证 AGY 问答及 OpenCode 权限。原生提醒与插件提醒统一入口需防重，通知点开能否回到同一连续会话需实测。 |
| 停止当前轮 | 0.18.2 的公开 `PaseoAgentHandle` 有 `reload` 和 `archive`，未暴露纯停止该轮的方法；官方 CLI 有 `paseo agent stop` | 首版只在回合边界切换。若连续页要求原位停止，验证 daemon 侧官方 CLI 的可移植性，或由宿主 SDK 提供方法。打开原生页可作为用户主动操作的降级。 |

来源为 [0.18.2 插件文档](https://github.com/getpaseo/paseo/blob/v0.18.2/public-docs/plugins/reference.md)、[0.18.2 SDK events](https://github.com/getpaseo/paseo/blob/v0.18.2/public-docs/sdk/events.md)、[ACP 问答实现](https://github.com/getpaseo/paseo/pull/11135) 和 [T3 Code 便携交接](https://github.com/pingdotgg/t3code/blob/main/docs/user/portable-handoffs.md)。

移动端还有两个源码确认的导航限制。`openAgent` 没有暴露 `asTab`，已加载且有 workspace 的 agent 在窄屏默认打开无输入框的会话抽屉。独立 `addScreen` 可以带 `threadId` 直达，通知冷启动也可指向这个 screen。插件通知回调此时没有 active workspace，不能把唯一入口做成 workspace 或 agent panel。独立聊天页里应直接打开所选原生会话的查看入口，避免沿用旧 `context-handoff` 的跳转中间页叠加返回栈。 [移动导航解析](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/app/src/utils/navigate-to-agent/resolve.ts#L9) · [插件导航绑定](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/app/src/plugins/host-navigation-model.ts#L27) · [通知回调](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/app/src/plugins/notification-open.ts#L125)

源码补证。SDK 的 `respondToPermission` 原样转发 `AgentPermissionResponse`，协议允许 `selectedActionId` 和 `updatedInput`，AGY ACP 适配器从 `updatedInput.answers` 读表单答案。普通工具审批和结构化问答可以设计为同页交互。仍需实测选择项、自定义输入、取消以及另一台设备抢先响应。Pi 没有常规权限模式，但其 RPC 扩展对话框也可以变成 Paseo 的问答请求。 [SDK handle](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/client/src/index.ts#L407) · [权限响应类型](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/protocol/src/agent-types.ts#L534) · [ACP 读取答案](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/plugin/src/server/acp-internal/elicitation.ts#L588) · [0.18.2 harness 实现说明](https://github.com/getpaseo/paseo/blob/v0.18.2/docs/providers.md#L164)

上游有 Android debug emulator 和浏览器的插件断线恢复验证。该 PR 明确把冷启动、直接连接和 relay 切换、iOS 验证排除在其证据之外。另一个旧版 iOS 报告近期因无法复现而关闭。0.18.2 修过原生 composer 的键盘触控问题，自建输入框仍应在移动设备验收。 [上游重连验证](https://github.com/getpaseo/paseo/pull/8105) · [旧版 iOS 报告](https://github.com/getpaseo/paseo/issues/8633) · [原生键盘修复](https://github.com/getpaseo/paseo/pull/11276)

## daemon 侧交接语义

- 聊天页身份和每一轮的执行者分离。daemon 按连续会话持久化 `threadId`、`workspaceId`、当前 `agentId`、各棒的记录和交接游标。标题、历史与当前执行者在各设备一致。草稿可先按设备保留，跨设备草稿同步属于额外行为。
- 交接以同一个 daemon 和 worktree 为首版边界。handoff 文件在 daemon 写、由目标 harness 在同一机器读取。手机经 relay 或直连读展示摘要与状态。目标 agent 若不能读取交接文件，先验证能否使用 daemon 读取脱敏正文并以内联上下文由插件发送。输入仍须保留用户原文和清晰的角色归属。 [连接拓扑](https://paseo.sh/docs/connectivity.md) · [现有 handoff 概览](../../context-handoff/OVERVIEW.md)
- 以用户按发送为边界。准备交接、定位或创建目标 agent、确认消息被接收，再提交切换。先写持久化发送意图，复用同一个消息 ID 处理手机断线和重复点击。0.18.2 有 `queue` 及消息收据去重验证，创建另有 `idempotencyKey`。队列的运行态不应作为插件的持久发送记录，创建中途重启也可能出现结果未知。恢复时先按意图、Agent ID 和历史对账，再决定是否重试。 [SDK 创建接口](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/client/src/index.ts#L268) · [0.18.2 非 agent 排队实现](https://github.com/getpaseo/paseo/pull/11169)
- 等当前轮和待审批处理完再换棒。检测旧 agent 的未完成队列或外部自动续跑，只有一棒取得插件的发送权。切回同一 harness 时向可续用实例补上未覆盖的回合。权限、modes、model catalog 和账户身份从目标 provider 获取。创建、续用失败及宿主不支持的能力应直接反馈给用户。
- 阈值自动接力依赖 provider 是否报告上下文窗口用量，压缩依赖运行中会话是否列出相应命令。AGY ACP 的历史重载依赖会话声明的能力。自动交接与手动操作共用锁和活动 agent 指针，仍标记为可切回的会话不要走旧流程的自动归档。视觉接力的关系用插件元数据记录，保留真实父子任务关系。 [0.18.2 provider 实现说明](https://github.com/getpaseo/paseo/blob/v0.18.2/docs/providers.md) · [现有自动归档说明](../../context-handoff/OVERVIEW.md)
- 持久化历史的最终策略需要与清理行为一起验证。用 agent 作为唯一历史来源时，永久删除会让旧段变空。可保留仍被引用的会话，或在清理前保存足够的可读历史。保留期限、敏感数据和大型工具输出的范围属于实现范围决策。 [Session Janitor](https://paseo.sh/plugins/sm1ee/session-janitor)

## 五种 harness 需要跑的差异

| Harness | 必须确认 |
| --- | --- |
| Codex | 同实例续用、模式和交接后的审批归属。借作首轮基准。 |
| Claude Code | 续用、权限或问题卡，以及新会话能读取同 worktree 的交接文件。本机 provider 已禁用。 |
| AGY | `agy acp` 模式发现、原生 ACP 问答、活跃轮结束和续用。验证文件能被工具读取。 |
| Pi | Pi 原生 CLI，没有常规权限模式选择器。验证名称含斜杠的模型、会话恢复、真实的流式历史，以及启用相关扩展时的问答。 |
| OpenCode | 以 daemon 当前安装的 v1 或受支持的 v2 为准。验证 Build/Plan、自定义 primary agent 和带斜杠的模型 ID。本机 provider 已禁用。 |

来源为 [Codex](https://paseo.sh/docs/supported-providers/codex.md)、[Claude Code](https://paseo.sh/docs/supported-providers/claude-code.md)、[AGY](https://paseo.sh/docs/supported-providers/antigravity.md)、[Pi](https://paseo.sh/docs/supported-providers/pi.md) 和 [OpenCode](https://paseo.sh/docs/supported-providers/opencode.md)。

## 现有插件的集成范围

- `context-handoff` 主改，手动切换和阈值交接共享连续会话映射，旧 agent 停止接新消息时仍能查历史。 [现有概览](../../context-handoff/OVERVIEW.md)
- `paseo-multi-repo` 修改自定义侧栏的折叠、入口和状态归属。正常 agent 可以按 ID 跳原生页。使用默认原生侧栏时，公开插件面板不会接管原生列表，保留原生列表行为。 [侧栏读取逻辑](../../paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx#L1860) · [Paseo Sidebar View 契约](https://paseo.sh/docs/plugins/sidebar-views.md)
- `session-dock` 和 `goal-mode` 优先回归角色识别、子任务归属、发送权和续跑。普通 agent 带连续会话 ID 可保住现有插件识别。`background: true` 会隐藏和抑制部分原生提醒，而且 `session-dock` 会跳过这类 agent。 [Session Dock 过滤逻辑](../../session-dock/server/hooks.ts#L136) · [后台 agent SDK](https://github.com/getpaseo/paseo/blob/v0.18.2/public-docs/sdk/agents.md#run-a-helper-as-a-background-agent)
- `paseo-control-center`、`token-ledger`、`session-janitor` 与 agent 监控插件分开验收。保留各 harness 配置、角色、用量和原生诊断。清理、外部通知和续跑需要知道哪些会话仍为连续聊天所引用。与原生 composer 或 timeline 强绑定的 UI 扩展只在其明确支持的入口验收。 [Control Center 当前 hooks](../../paseo-control-center/server/modules/hooks/paseo-hooks.ts#L54) · [Agent Observatory](https://paseo.sh/plugins/zhjiang22/agent-observatory)

## 最小端到端验收

| 验收 | 通过条件 |
| --- | --- |
| Web 和桌面插件页面 | 从同一 workspace 进入真实插件页。能串联两个 agent 的历史和实时输出，点“后端会话”能打开原生页并返回同一聊天。 |
| 五种 harness | 合成任务走一圈 `Codex → Claude Code → AGY → Pi → OpenCode → Codex`。每个收到的目标 prompt 证明其读取了正确的交接内容。切回 Codex 使用原 agent ID，或明确显示新建回退。每个 harness 也能当初始会话。 |
| iOS 和 Android App | 两个原生 App 分别完成快捷切换、输入和中文输入法、滚动分页、AGY 问答或权限审批、查看后端清单和返回。保持一个聊天页和同一历史。 |
| 恢复与同时操作 | 远程连接故障期间断线、切前后台、杀进程重开和 daemon 重启。同步刷新历史，用户发出的同一轮只提交一次。两台设备并发切换时只有一方成为当前操作，另一方能恢复。 |
| 生命周期联动 | 自动阈值与用户切换相撞只创建一棒。旧 agent 的 Goal 和子任务不会错投。原生审批仍可查。模拟已归档和清理后的历史恢复。 |

首个硬门槛是 **0.18.2 的 iOS 和 Android 真实客户端各跑通同页交接、一次审批或问答与断线恢复**。若 AGY 问答只能跳原生，或特定客户端在重连后无法恢复插件 screen，需单独确认还能否满足同一聊天页的产品要求，再进入正式实施。
