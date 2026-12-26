# Paseo Plugins 领域词典（Glossary）

本词典定义公开插件仓库内跨插件共享的核心领域概念与语义边界（不含具体实现细节），用于统一架构评审、契约设计与消费方行为。

---

## 原生子任务（Native Subtasks）

- **定义**：由 Paseo 宿主与多仓插件直接管理的会话树与任务流条目（例如用户或主控会话派生的子 Agent、研发工作区任务卡及宿主原生权限审批计数）。
- **边界**：归属于宿主与工作区视图的原生真值；任何只读助理聚合或外部任务源**不得**覆盖或篡改原生子任务计数与审批计数（`replacesNativeTaskCounts = false`、`replacesApprovalCounts = false`）。

## 余光只读事项（Yuguang Matters）

- **定义**：由 `paseo-yuguang` 在已授权、已绑定的个人助理作用域 `(hostId, userScope, assistantId, engineId, authGeneration)` 内，经统一去重、乱序裁决与分桶投影生成的只读事项视图。
- **分类**：
  - **待决定（`waiting_decision`）**：需要用户介入或确认的可行动事项，计入待办总数（`countsAsTodo = true`）。
  - **进行中（`in_progress`）**：助理或其派生子会话正在推进的可行动事项，计入待办总数（`countsAsTodo = true`）。
  - **新发现（`discovery`）**：可供查阅但不构成待办的只读提示，**绝不计入**待办总数（`countsAsTodo = false`）。
  - **普通闲聊（`ordinary_chat`）**：日常对话，投影阶段直接过滤，不进入事项列表或待办计数。

## 外部任务源（External Task Feed）

- **定义**：由独立任务系统插件按版本化契约只读发布的外部工单/事项快照流（`external-task-feed-v1`），供工作区侧栏等通用消费方按受控目录只读展示，并通过反向 `open-requests/<sourceId>/` 原子信箱向源插件请求打开详情页面。
- **边界**：公开侧栏只认标准契约与通用 `<sourceId>`，不硬编码任何特定企业系统标识或私有协议。

## 通用 SPI（Service Provider Interface）

公开仓与可选/私有业务插件之间的零耦合扩展边界，包含四类标准化接口：

1. **Optional Source Feed（可选只读来源 SPI）**：`paseo-yuguang` 面向外部只读来源提供的版本化接入协议（`SOURCE_CONTRACT_VERSION = 1`，支持 `inline`、`snapshot_file` 与内存 `rpc_push` 三种模式），严格校验来源标识、版本、TTL 与授权域。
2. **External Task Feed（外部任务流 SPI）**：面向通用侧栏的多源只读任务快照（`external-task-feed/<sourceId>.json`）与反向页面打开请求信箱（`open-requests/<sourceId>/<requestId>.json`）。
3. **Attention Bridge（通用注意/提醒事件信箱 SPI）**：跨插件分级提醒事件投递契约（`P0` / `P1` / `P2` 及 `resolve_attention` 消解事件），通过受控原子信箱实现松耦合提醒联动。
4. **LocalPluginRpcClient（本机 Daemon RPC 边界）**：消费方经 Paseo 宿主或本机受控 RPC 通道按版本化契约只读查询插件摘要（如 `yuguang.get-readonly-summary` / `yuguang.summary-stream`），替代跨插件磁盘直读与内部文件耦合。

## 可信零值（`trustworthyZero`）

- **定义**：余光只读投影与摘要中的布尔断言，表示「当前待办为 0 这一结论是否可以安全信任」。
- **不变量**：**未知、降级、未安装、错版、过期、未授权、未绑定或宿主失联状态绝不能伪装为可信零值**。仅当插件已启用、已通过可信宿主身份与绑定校验、至少存在一个健康来源、全部查询来源均无降级且待办为 0 时，`trustworthyZero` 才为 `true`（同时 `availability === "empty"`）。

## 值守态（Duty Status）

- **定义**：表达个人助理及相关只读来源当前是否处于有效看护/监听状态的派生只读语义（`listening | idle | stale | unknown`）。
- **语义规则**：
  - `listening`（`listening = true`）：仅当已授权、已绑定且至少存在一个健康来源明确回报有效监听态时成立。
  - `idle`（`listening = false`）：已授权、已绑定且来源健康，但当前无处于主动监听值守的来源。
  - `stale`（`listening = false`）：来源已过期或处于异常/降级状态且无健康值守源，严禁伪造值守中。
  - `unknown`（`listening = false`）：插件停用、未绑定、未授权、绑定失效、歧义或宿主不匹配时的默认保守状态。

## 安全跳转目标（`OpenTarget`）

- **定义**：随来源诊断或只读事项附带的结构化只读导航目标，限定三类受控跳转：`plugin_screen`（插件受控页面）、`agent_session`（宿主会话）与 `external_url`（受限外部链接）。
- **安全红线**：所有标识符均须匹配严格安全字符集；`external_url` 仅允许 `https://` 或结构校验通过的 `paseo://`，显式拒绝 `javascript:`、`data:`、`file:`、控制字符、空白换行、路径穿越及内嵌凭据，未通过校验的链接一律在契约层拒收。
