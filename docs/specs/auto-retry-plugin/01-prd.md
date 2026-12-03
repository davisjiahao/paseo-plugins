# 01 · 产品需求文档：Paseo 会话自动重试插件（auto-retry）与 context-handoff 断网防线

> 先读 [使用与来源索引](README.md) 的落点、状态、ID 和门禁约定。本文回答业务“为什么、为谁、做到什么”，实现边界、协议和部署设计分别进入后续 Gate 2/3 文档（`02-impact-analysis.md`、`03-tech-spec.md`，待建）。参考 S01（ISO/IEC/IEEE 29148:2018）的公开需求工程范围作团队适配，不宣称为官方 PRD 模板或全面符合标准。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `AR-001`（本地需求，无外部 Tracker 链接） |
| 文档视角 / 归属服务 | 单仓多插件模块；归属 `auto-retry`（新增插件）与 `context-handoff`（既有插件防线补齐） |
| 文档 ID / 模板修订 | `PRD-AR-001` / `v2.0` |
| 文档版本 / 代码基线 | `v1.3`（已按 CR `0acc0fd6` 报告修订余下 6 项 Spec P1 与 3 项 Standards 项，待用户确认与定向核验） / 代码基线 `origin/main@3b7137042000285b4b67213c8515324d5fe7a2a4`（未跟踪草案正文由外部 SHA-256 指纹绑定） |
| 文档状态 | `Approved` |
| 作者 / 责任人 | `led`（Antigravity 主控） |
| 贡献人 / 各服务设计人 | `easy`（只读取证子 Agent `d70f1bc7`、`5d3deb81`）；`qa`（前置可测性审查 `636b4f36`）；`fe`（后续 02/03 架构细化） |
| 独立评审人 / led 核验人 | `cr`（v1.1：`9497a967`；v1.2：`0acc0fd6`，均为独立只读 `codex/gpt-6.2-sol`, `auto-review`） / `led` |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | `02-impact-analysis.md`（Gate 2 待建）、`03-tech-spec.md`（Gate 3 待建）、`04-test-plan.md`（Gate 4 待建） |
| 共享总纲 / 共享契约 | `N/A`：单仓内 `auto-retry` 与 `context-handoff` 两个插件协作，所有文档落同一 worktree 的 `docs/specs/auto-retry-plugin/` |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/auto-retry-plugin`（分支 `feat/auto-retry-plugin`，workspaceId: `wks_1cad468e3e68caf8`） |
| 适用 / 裁剪 | 全章节适用；§2.1 多租户条款按单机本地 Paseo Daemon 角色（本地用户、主会话 Agent、子 Agent、后台/内部 Agent）裁剪 |
| Gate / 审批对应版本 | `Gate 1 Approved` / `v1.3`（SHA-256 `929497755192571a8c1159f104cf23efad7726710c87d9f0ee1bab818e169642`，基线 `origin/main@3b713704`，2026-12-03 用户签字确认三项业务边界并授权直接进入隔离 worktree TDD 实施） |

### 0.1 来源、假设与待决问题

| 来源 ID | 来源链接/文件及版本 | 可核实的业务事实与证据级别 / 宿主版本 | 关联 REQ/AC | 假设或未确认项 | 适用/裁剪理由 | 责任人/解决条件 |
| --- | --- | --- | --- | --- | --- | --- |
| `SRC-01` | 当前会话用户需求输入与 2026-12-02 23:35 表单提交记录（会话 `1e0b097b-157f-437f-bc94-7c369cd2c809`） | 〔业务确认事实〕用户明确选定：方案 ① 独立 `auto-retry` 插件；子 Agent 自动重试 + 通知父会话并补发完成唤醒；覆盖全 Provider 瞬态网络 + 含 429 限流；同步给 `context-handoff` 补跳过断网假完成防线；默认单链最大重试 `5` 次、断网探活最长等待 `300s`；重试次数/退避间隔/等待时长全可配置，且支持新瞬态错误自动识别。 | `REQ-AR-001-*`, `AC-AR-001-*` | 需用户随 Gate 1 签字确认三项业务边界口径：① 插件级防误归档保障范围（不可阻断原生先到事件）；② 裸尾行与未闭合围栏文本判定取舍；③ 429 钳制允许提前于上游冷却期重试。 | 全量采纳 | `led`（随 `v1.3` 提交用户 Gate 1 签字） |
| `SRC-02` | `/tmp/opencode/paseo-network-retry-investigation.md`（2026-12-02，宿主 Paseo `0.19.0-beta.1` / `agy 1.5.22`） | 〔静态核查〕`/Users/didi/.local/bin/agy` 偏移 `66352343` 硬编码 `There was a network issue connecting to the server, please try again.`；〔实跑观测〕`paseo.db` 与 `paseo-bots` 日志证实 `agy acp` 捕获 HTTP/2 断链后以普通 `assistant_message` + `end_turn` 结束回合，底层进程存活，手动发“继续”可恢复；本机全部主力 Profile 走内置 `antigravity` 与 `codex`。 | `REQ-AR-001-auto-retry-01`, `REQ-AR-001-auto-retry-02` | 未来 `agy` 升级可能调整报错措辞（由自动识别能力覆盖）；最低宿主版本 `>=0.17.5` 兼容性留 Gate 2 取证。 | 全量采纳 | `led` / `fe` |
| `SRC-03` | `/tmp/opencode/paseo-auto-retry-subagent-recon.md`（2026-12-02，宿主 Paseo `0.19.0-beta.1`） | 〔静态核查〕`app.asar` `agent-manager.js:4919, 5651-5654` 证实回合结束先同步 `emitState("idle")` 放行 `paseo wait`、再同步触发 `notifyOnFinish` 并销毁 watch，最后异步无 `await` 派发 `agent.turn.after`；〔实跑观测〕`paseo.db` 样本 `23c3473a`/`2626a1cf` 证实中途断网会直接拼接在同条 `assistant_message` 末尾，样本 `d70f1bc7` 证实在 Markdown 列表反引号内引用该文案；`daemon.log` 实样含 `ACP connection closed`、`ACP process exited (1)`、`503 acp-proxy circuit open (next probe +28s)`、`MODEL_NOT_ROUTABLE`、`workspace routing discovery failed`。 | `REQ-AR-001-auto-retry-01~05`, `REQ-AR-001-handoff-01` | 宿主 `0.17.5~0.18.x` 差异留 Gate 2 核验 | 全量采纳 | `led` / `cr` |
| `SRC-04` | `/tmp/opencode/ar001-gate1-qa-testability.md`（`636b4f36`）、`/tmp/opencode/ar001-gate1-cr-report.md`（`9497a967`）、`/tmp/opencode/ar001-gate1-cr-v1.2-report.md`（`0acc0fd6`，2026-12-02） | 〔静态核查〕QA 提 2 P0/5 P1/3 建议；首轮 CR（`9497a967`）对 `v1.1` 提 8 项 P1 + 4 项 Standards；增量复审 CR（`0acc0fd6`）对 `v1.2` 确认 `P1-01`/`P1-03`/`S-04` 已闭环，余 6 项 Spec P1 与 3 项 Standards 项留待修订；`v1.3` 已逐条落实修订待核验。 | `REQ-AR-001-*`, `AC-AR-001-*` | 待 `v1.3` 逐项核验与用户确认 | 全量采纳 | `led` |

### 0.2 全量可追溯 ID 与别名映射表

> 规范口径：下游 `02`/`03`/`04` 一律采用「完整主 ID」接续追溯；下表固定本文短引用及历史旧 ID 的唯一映射。

| 完整主 ID | 短别名 / 历史旧 ID | 归属模块 | 责任角色 |
| --- | --- | --- | --- |
| `REQ-AR-001-auto-retry-01` ~ `06` | `REQ-01` ~ `REQ-06` | `auto-retry` | `fe` |
| `REQ-AR-001-handoff-01` | `REQ-handoff-01` | `context-handoff` | `fe` |
| `REQ-AR-001-shared-NFR01` ~ `NFR04` | `NFR01` ~ `NFR04`（旧 ID：`REQ-NFR-01` ~ `04`） | `shared` | `fe` / `qa` / `cr` |
| `AC-AR-001-auto-retry-01` ~ `09` | `AC-01` ~ `AC-09`（旧 ID：`AC-AR-001-01` ~ `09`） | `auto-retry` | `qa` |
| `AC-AR-001-handoff-10` | `AC-10`（旧 ID：`AC-AR-001-10`） | `context-handoff` | `qa` |

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**：用户在本机 MacBook 上频繁发生 Wi-Fi/热点/VPN/代理切换。当 Paseo 中运行 `antigravity`（`agy`）、`codex`、`pi` 等会话时，遇到网络瞬断或上游 429/502/503/504 波动，会话会直接中止；尤其 `agy` 会输出 `⚠ There was a network issue connecting to the server, please try again.` 并以 `end_turn` 结束回合，Paseo 将其视为正常完成，用户必须人工逐个切回会话输入“继续”。若发生在多 Agent 协作的子 Agent 上，父会话还会提前收到假完成唤醒，可能导致误归档或任务静默停摆；若恰好触发 `context-handoff` 250K/300K 阈值，还会把半截断网报错当成正常成果做交接。
- **业务问题**：高频网络切换导致长任务（尤其是主控与子 Agent 并发协作任务）反复人工盯盘与手动续跑，甚至引发子 Agent 误归档或残缺 Handoff，显著打断研发流。
- **期望结果**：部署 `auto-retry` 插件并补齐 `context-handoff` 防线后，主会话与子 Agent 遭遇瞬态网络故障或 429 限流时自动检测网络恢复并按可配置退避策略续跑，子 Agent 具备插件级前置通知与二次唤醒闭环，未知新瞬态错误可自动识别并可观测管理，同时在可辨样本范围内避免误伤正常对话、引用报错文本的报告、人工取消或配置/鉴权/额度永久报错。

| 目标 ID | 成功指标与计算口径 | 当前基线 / 来源 | 目标值与单位 | 观察窗口与样本条件 | 关联 REQ/AC / 责任人 |
| --- | --- | --- | --- | --- | --- |
| `GOAL-01` | 可辨瞬态断网样本（含 `agy` 伪装完成、中途拼接及 `codex`/`pi` 网络与 429 失败）自动触发续跑覆盖率 | `0%`（`SRC-02` 实证） | `100%`（覆盖全部可辨正样本集，且严格不超预算、不重复投递） | 单测矩阵 + Paseo 插件宿主集成验证 | `REQ-AR-001-auto-retry-01~04`, `AC-AR-001-auto-retry-01~06` / `fe` + `qa` |
| `GOAL-02` | 可辨非瞬态样本（正常回复、正文/闭合代码块/反引号引用报错文案、非瞬态 `⚠` 业务警告、含网络词根的非瞬态业务错误、`canceled`、401/403/404/配置错/永久配额耗尽）误重试率 | N/A（新建功能） | `0%`（零误触发；客观不可辨边界见 §4.2 边界声明） | 正负样本反例矩阵（含 `d70f1bc7` 真实样本形态） | `REQ-AR-001-auto-retry-03`, `AC-AR-001-auto-retry-04~05` / `fe` + `qa` |
| `GOAL-03` | 子 Agent 插件级协同闭环率：当子 Agent 在 `agent.turn.after` 回调时尚未被父会话抢先归档时，同链首条 `[Auto-Retry 通知]` 及终态（恢复/耗尽/封禁/重载中断）向未归档父会话成功入队率；若父会话在原生事件后抢先归档子 Agent，则零续跑零抛错 | `0%`（`SRC-03` 实证，Daemon 原生 `notifyOnFinish` 在插件回调前已触发并销毁） | `100%`（插件级前置提醒与二次唤醒契约全覆盖，`[led]` 主会话 0 误发；不承诺拦截先到的 Daemon 原生事件） | 子 Agent 生命周期与先归档竞态单测矩阵 | `REQ-AR-001-auto-retry-05`, `AC-AR-001-auto-retry-07~08` / `fe` + `qa` |
| `GOAL-04` | `context-handoff` 撞上可辨断网假完成回合的误交接率 | 存在碰撞风险（`SRC-03` 实证两插件独立监听 `agent.turn.after`） | `0%`（无论 `auto-retry` 启用、禁用、关闭自动识别或未安装，`context-handoff` 独立防线均跳过可辨断网假完成回合，正常恢复后照常接力） | `context-handoff` 定向单测回归 | `REQ-AR-001-handoff-01`, `AC-AR-001-handoff-10` / `fe` + `qa` |

### 1.2 范围与明确不做

| 范围项 | 本期包含 | 本期不包含 | 对外可见变化 / 兼容约束 | 关联 REQ / 决策来源 |
| --- | --- | --- | --- | --- |
| 独立插件 `auto-retry` | 新建 `auto-retry/` 插件（服务端 Hook、三层错误分类引擎、脱敏与规则匹配统一管线、网络探活、退避调度、写前意图持久化与重载清理、子 Agent 父会话协同、Host 级可热更新设置、Settings UI、命令中心入口、Timeline 状态卡） | 不修改 Paseo Daemon 核心源码或 `/Applications/Paseo.app`；不修改 `agy`/`codex` 二进制 | Paseo 插件列表新增 `auto-retry`，设置页新增「自动重试」面板，命令中心新增快捷跳转，重试过程在会话时间线产生状态卡与续跑消息 | `REQ-AR-001-auto-retry-01~06` / `SRC-01` |
| `context-handoff` 防线 | 在 `context-handoff` 评估是否触发 Handoff / 压缩前，增加独立于 `auto-retry` 配置的「跳过断网假完成回合」守卫 | 不改动 `context-handoff` 的阈值、摘要生成格式、目标模型选择或既有接力流程 | 仅当回合末条非空回复命中独立断网假完成守卫时推迟该次 Handoff；其余正常回合行为 100% 兼容 | `REQ-AR-001-handoff-01` / `SRC-01` |
| 第三方插件与原生事件拦截 | 保持 `better-paseo-antigravity`、`~/.paseo/config.json` 与 `paseo-profile-run` 不变；通过插件级通知与二次唤醒兜底子 Agent 协作 | 不 fork/改写 `better-paseo-antigravity`；**不承诺拦截或阻断先于 `agent.turn.after` 触发的 Paseo Daemon 原生 `paseo wait` / `notifyOnFinish` 首次假完成事件** | 全量现有 Profile 无需迁移即可生效；父会话若已抢先归档子 Agent，插件安全放弃不续跑 | `SRC-01`, `SRC-03` |
| 无痕静默重试 | 通过 `session.send()` 自动注入续跑提示词恢复会话 | 不承诺“对话历史中完全不出现续跑用户消息”（受 `agy` 进程黑盒边界约束） | 续跑消息语义清晰，且在已有工具调用时明确提示防重复写操作 | `SRC-02`, `SRC-03` |

涉及端与模块归属：`paseo-plugins/auto-retry`（Node/TS 服务端 + React/RNW 客户端设置与时间线 UI）、`paseo-plugins/context-handoff`（Node/TS 服务端引擎防线）。

## 2. 用户、角色、权限与术语

### 2.1 角色及权限边界

| 角色 / 范围 | 允许入口与操作 | 资源可见范围 | 条件与禁止操作 | 失效/越权后的业务行为 | AC |
| --- | --- | --- | --- | --- | --- |
| 本地 Paseo 用户 | 通过 Paseo Settings 页及命令中心入口配置 `auto-retry` 全部参数、查看最近重试与自动识别记录、一键加白/加黑规则；运行中可用原生 Stop 取消活跃回合，空闲等待期可通过「发送任意新消息 / 关闭插件或角色开关 / 归档会话」取消待发重试 | 本机 Daemon 下所有可见会话与插件设置 | 禁止写入无效配置（非法正则、越界数值、空退避列表、空续跑文案）；插件在提交 `session.send()` 前收到有效取消信号必须保证 0 自动入队（空闲态原生 Stop 键无活跃回合可停且无插件钩子信号） | 非法配置在设置页提示校验错误并保留用户输入与原有效配置；有效取消信号到达后立即撤销挂起重试 | `AC-AR-001-auto-retry-06`, `AC-AR-001-auto-retry-09` |
| 主会话 Agent（`main`，含 `paseo.session-role=main` 的 `[led]` 交接会话） | 接收 `auto-retry` 注入的续跑提示词与时间线提示卡 | 当前会话上下文 | 严禁向任何父会话发送 `[Auto-Retry 通知]` / `[Auto-Retry 完成通知]` / `[Auto-Retry 重试耗尽]` / `[Auto-Retry 重载中断]`；若已归档、已有活跃回合或关闭 `enableMainSession` 则禁止注入 | 自动跳过重试并记录跳过原因 | `AC-AR-001-auto-retry-01`, `AC-AR-001-auto-retry-05`, `AC-AR-001-auto-retry-07`, `AC-AR-001-auto-retry-08` |
| 子 Agent（`subagent`） | 接收 `auto-retry` 续跑提示词，并由插件代为向其未归档父会话投递重试中/完成/耗尽/重载中断通知 | 自身会话及权威父会话引用 | 禁止在自身已归档、存在待批权限、已有活跃回合或关闭 `enableSubagent` 时重试；父会话已归档或关闭 `notifyParentOnSubagentRetry` 时跳过父通知 | 跳过重试或静默跳过父通知，不抛异常阻塞其他会话 | `AC-AR-001-auto-retry-05`, `AC-AR-001-auto-retry-07`, `AC-AR-001-auto-retry-08` |
| 后台/内部 Agent（`background`/`internal`） | 无（完全排除） | 不可触发 | 严禁对 `background === true` 或 `internal === true` 会话自动发送任何续跑消息 | 钩子首行直接忽略 | `AC-AR-001-auto-retry-05` |

### 2.2 统一业务语言

| 中文术语 | 统一标识 | 定义 / 取值域 / 时间语义 | 权威业务归属 | 既有词表与版本 / 差异 |
| --- | --- | --- | --- | --- |
| 伪装完成态断网 | `disguised_network_completion` | Provider CLI（如 `agy`）捕获网络异常后以 `outcome.kind === "completed"` 正常结束回合，并在末条非空 `assistant_message` 末尾独立行输出 `⚠` / `⚠️` 瞬态断网/过载错误文案的形态（可辨边界见 §4.2）。 | `auto-retry` / `context-handoff` 各自独立判定 | 新增术语；与 `SRC-03` 实证一致 |
| 回合分类四态 | `turn_classification` | `DEC-B3` 的唯一完备输出枚举：① `retryable`（命中允许重试的瞬态错误）；② `suspected_interrupt_not_retried`（识别到 `completed` 尾行疑似瞬态告警，但因策略如 `autoDetectUnknownTransient=false` 禁止重试）；③ `non_retryable_failed`（`outcome=failed` 但不属瞬态）；④ `normal_completion`（`outcome=completed` 且不含独立瞬态告警尾行的真实正常完成）。**仅 `normal_completion` 可触发 `DEC-B5` 正常恢复通知**。 | `auto-retry` | 新增术语；消除“关闭自动识别后把假完成误判为已恢复”漏洞 |
| 单条错误链 | `retry_chain` | 同一 `agentId` 针对同一中断任务发起的连续重试上下文，持久化字段固定为：`{ agentId, chainId, sentCount, autoDetectSentCount, lastHandledTurnId, pendingDispatch, parentAgentId, parentNotifiedStart, parentNotifiedReloadInterrupt, parentNotifiedFinal, status }`。**计数口径**：原始断网中断不计入次数；`sentCount` 统计整链已发起续跑次数（上限 `maxRetries`）；`autoDetectSentCount` 统计本链由 Layer 3 驱动的续跑次数（上限 `min(autoDetectMaxRetries, maxRetries)`）。 | `auto-retry` | 新增术语 |
| 写前投递意图 | `pending_dispatch` | 在实际调用 `session.send(prompt, { messageId })` **之前**预先持久化的记录 `{ messageId, attempt, isAutoDetect, turnId, dispatchedAt }`。发送成功后归账并清空；若发送回执丢失或插件在落账前重启，恢复时先查宿主核实该 `messageId` 是否已入队，避免 4→5 跨重启漏记引发第 6 次越限发送。 | `auto-retry` | 新增术语 |
| 断网探活等待窗 | `offline_probe_window` | 重试发送前对网络可达性做周期探测的窗口期（单位秒，默认 `300s`，`0` 表示关闭探活）。窗口内离线等待**不消耗** `sentCount` / `autoDetectSentCount`；超过上限仍离线则终止本链并提醒用户。 | `auto-retry` | 新增术语 |
| 脱敏规范化错误文本 | `sanitized_error_text` | 对原始错误文本先执行确定性凭据脱敏（将 `Authorization: Bearer ...`、`Cookie: ...`、`token=/api_key=/secret=/password=` 等凭据值稳定替换为 `[REDACTED]`）得到的文本。**自定义规则匹配、一键加白/加黑生成、识别历史持久化与卡片展示统一基于脱敏文本**（展示与历史存储额外截断 `<= 240` 字符）。 | `auto-retry` | 新增术语 |
| 二次唤醒 | `subagent_second_wakeup` | 因 Paseo Daemon 在子 Agent 首次假完成时已销毁 `notifyOnFinish` watch，由 `auto-retry` 在重试链到达**真实终态**（`normal_completion` 正常恢复，或 `Exhausted` 耗尽/超时/封禁/策略禁试/明确拒绝）时主动向未归档父会话投递队列通知以唤醒父会话的插件级补偿机制。受 `notifyParentOnSubagentRetry` 统一开关控制。 | `auto-retry` | 复用 `context-handoff` 既有父会话通知约定（`SRC-03`） |
| 权威会话角色 | `session_role` | 取值 `"main" \| "subagent"`。优先级：`labels["paseo.session-role"]`（`"main"` / `"subagent"`）→ `parentAgentId` / `labels["paseo.parent-agent-id"]`（存在且非自引用为 `"subagent"`，否则 `"main"`）。 | 本仓统一规范 | 与 `context-handoff/server/handoff-engine.ts:304-321` 一致 |

## 3. 业务旅程与可观察状态

> 视角与图例：本流程图描述单机 Paseo 环境下单会话从回合结束到自动续跑/收口的业务决策路径（不含底层 RPC 协议细节）；矩形表示业务处理节点，菱形表示顺序裁决条件。

```mermaid
flowchart LR
    T["会话回合结束<br/>(completed 或 failed)"] --> G{"DEC-B1 前置守卫<br/>(启用/角色开/非后台/未归档/非canceled)"}
    G -->|不满足| IGNORE["跳过处理并清挂起"]
    G -->|满足| BL{"DEC-B2 绝对黑名单<br/>或 excludePatterns?"}
    BL -->|命中| RESET["清零错误链并结束"]
    BL -->|未命中| C{"DEC-B3 四态分类<br/>retryable / suspected_not_retried /<br/>non_retryable_failed / normal_completion"}
    C -->|normal_completion| W2{"DEC-B5 曾有重试链且为<br/>开父通知的子Agent?"}
    W2 -->|是| WAKE["清零链并补发<br/>[Auto-Retry 完成通知]"]
    W2 -->|否| RESET
    C -->|suspected_interrupt_not_retried<br/>或 non_retryable_failed| STOP["若存在活跃链则转 Exhausted 通知;<br/>否则直接结束(绝不发完成通知)"]
    C -->|retryable 候选| BAN{"DEC-B4 封禁与双预算<br/>parsedSec<=3600 且 sentCount<maxRetries<br/>且(非auto-detect 或 autoDetectSentCount<autoMax)?"}
    BAN -->|不满足| EXH["进入 Exhausted 写卡<br/>(子Agent按开关发最终耗尽通知)"]
    BAN -->|允许第 k 次续跑| SUB{"子Agent本链首次且开父通知?"}
    SUB -->|是| PN["同链首发 [Auto-Retry 通知]<br/>告知勿归档"]
    SUB -->|否| PR
    PN --> PR["网络探活等待窗<br/>(离线不耗预算; 0s跳过; 满maxOfflineWaitSec放弃)"]
    PR -->|探活超时| EXH
    PR -->|网络恢复或关闭探活| BK["退避等待 ms<br/>max(backoffMs[min(k-1,len-1)], min(parsedSec,maxRetryAfterSec)*1000)"]
    BK -->|人工发言/禁用/归档/待审权限/卸载| CANCEL["提交前收到信号立即撤销定时"]
    BK -->|双检安全| SEND["先落盘 pendingDispatch<br/>再幂等投递续跑提示词"]
```

| 旅程步骤 | 角色 / 触发条件 | 输入与可见内容 | 系统业务动作 / 用户反馈 | 中断、重入或撤销规则 | REQ/AC |
| --- | --- | --- | --- | --- | --- |
| 1. 断网触发与四态分类 | 任意启用范围内的会话回合结束 | 回合 `outcome` + 本回合完整时间线（末条非空 `assistant_message` / `tool_call`） | 先执行 `sanitizeErrorText` 脱敏，再按 `DEC-B1 → B2 → B3` 输出四态之一；`context-handoff` 以独立守卫跳过可辨断网假完成回合 | 同一 `(agentId, turnId)` 幂等去重；多会话按 `agentId` 独立互斥锁互不干扰；`suspected_interrupt_not_retried` 绝不误发完成通知 | `REQ-AR-001-auto-retry-01~03`, `REQ-AR-001-handoff-01` / `AC-AR-001-auto-retry-01~05`, `AC-AR-001-handoff-10` |
| 2. 双预算检查与子 Agent 首通知 | 候选错误进入 `DEC-B4` | `sentCount`、`autoDetectSentCount`、原始 `parsedSec`、`chainId` | `parsedSec > 3600` 或双预算任一不满足直接进 `Exhausted`；允许重试且为子 Agent 本链首次（`!parentNotifiedStart`）并开启父通知时，向未归档父会话入队 `[Auto-Retry 通知]` | 若父会话在原生假完成后已先归档子 Agent，前置守卫退出 0 续跑 0 通知；`paseo.session-role=main` 豁免 | `REQ-AR-001-auto-retry-02, 05` / `AC-AR-001-auto-retry-02, 07` |
| 3. 网络探活与退避 | 即将执行第 `k = sentCount + 1` 次续跑 | `maxOfflineWaitSec`（默认 300s）、`probeIntervalSec`（默认 5s）、`backoffMs`、`parsedSec`、`maxRetryAfterSec` | 离线期每 `probeIntervalSec` 探活（不消耗预算）；`maxOfflineWaitSec=0` 直入退避；在线后等待统一毫秒公式计算出的基准延时 | 等待期收到人工发言、归档、待审权限或关闭开关立即撤销定时转 `Idle`；热更新调低上限至当前已达立即撤销定时转 `Exhausted` 并按开关通知父会话 | `REQ-AR-001-auto-retry-04` / `AC-AR-001-auto-retry-02, 06, 09` |
| 4. 写前落盘与投递裁决 | 退避结束且提交前双检安全 | 失败回合是否含 `tool_call`、确定性 `messageId` | **先持久化 `pendingDispatch`**，再调用 `session.send`；① 明确成功则归账 `sentCount+1`（及 `autoDetectSentCount+1`）并清 `pendingDispatch`；② 会话失效静默转 `Idle`；③ 宿主明确拒绝立即转 `Exhausted`（0 死循环）；④ IPC 回执丢失查宿主核实：已入队则归账 1 次绝不补发，无法核实则保守归账并转 `Exhausted` | 提交前收到有效取消信号经 `generation` 令牌保证 0 自动入队；绝不使用 `interrupt` | `REQ-AR-001-auto-retry-04` / `AC-AR-001-auto-retry-01, 06` |
| 5. 恢复、耗尽或重载收口 | 正常完成、进 `Exhausted`、或插件重载/Daemon 重启 | 终态结果、持久化链状态与脱敏识别记录 | `normal_completion` 清零链并向满足条件的子 Agent 父会话补发 1 次 `[Auto-Retry 完成通知]`（`parentNotifiedFinal=true`）；`Exhausted` 写提醒卡并补发 1 次 `[Auto-Retry 重试耗尽]`（`parentNotifiedFinal=true`）；重载中断活跃等待链时清定时器、发 1 次去重的 `[Auto-Retry 重载中断]`（独立标记 `parentNotifiedReloadInterrupt=true`，**不阻塞后续同链继续重试后的真实终态通知**） | 识别记录统一脱敏存储，Settings 页支持一键转义固化白名单或加黑名单并立即热生效 | `REQ-AR-001-auto-retry-05~06` / `AC-AR-001-auto-retry-06, 08, 09` |

### 3.1 有 UI 时的交互状态

适用性：适用于 Paseo 插件 Settings 页面（`auto-retry` 配置与识别记录面板）、命令中心快捷入口及会话时间线状态卡片。

```mermaid
stateDiagram-v2
    state "查看已加载配置" as Loaded
    state "编辑中(未保存)" as Editing
    state "校验失败(保留输入)" as Invalid
    state "保存中" as Saving
    state "已热更新生效" as Saved
    [*] --> Loaded
    Loaded --> Editing: 修改开关/数值/正则/文案 或 点击一键加白加黑
    Editing --> Invalid: 提交前本地校验发现非法正则/越界数值/空文案
    Invalid --> Editing: 定位报错字段并修正
    Editing --> Saving: 校验通过并保存
    Saving --> Saved: 持久化成功并热推送服务端
    Saving --> Invalid: 持久化失败(提示错误并保留表单值)
    Saved --> Editing: 继续调整
```

### 3.2 有业务生命周期时的状态图

适用性：适用于单会话 `retry_chain` 持久化与调度状态机。

```mermaid
stateDiagram-v2
    state "空闲(无活跃链)" as Idle
    state "等待网络探活" as Probing
    state "退避倒计时" as BackingOff
    state "续跑执行中" as Retrying
    state "重载中断待续" as ReloadInterrupted
    state "已耗尽/终止待人工" as Exhausted
    [*] --> Idle
    Idle --> Probing: 命中 retryable 且 maxOfflineWaitSec > 0
    Idle --> BackingOff: 命中 retryable 且 maxOfflineWaitSec == 0
    Probing --> BackingOff: 网络恢复
    Probing --> Exhausted: 超过 maxOfflineWaitSec 或 热更新调低上限至已达
    Probing --> Idle: 人工发言 / 归档 / 待审权限 / 关闭插件或角色开关
    Probing --> ReloadInterrupted: 插件卸载重载 / Daemon重启(清零内存定时,保留链状态)
    BackingOff --> Retrying: 写前落盘 pendingDispatch 并投递成功(归账+1)
    BackingOff --> Exhausted: 宿主明确拒绝 / 投递结果未知无法核实 / 热更新调低上限至已达
    BackingOff --> Idle: 人工发言 / 归档 / 待审权限 / 关闭插件或角色开关 / 会话失效
    BackingOff --> ReloadInterrupted: 插件卸载重载 / Daemon重启(清零内存定时,保留链状态)
    Retrying --> Idle: normal_completion(子Agent按开关补发最终完成通知) 或 人工取消
    Retrying --> Probing: 新turnId命中 retryable 且双预算未满(探活开)
    Retrying --> BackingOff: 新turnId命中 retryable 且双预算未满(探活关)
    Retrying --> Exhausted: 新turnId双预算已满 / Retry-After>3600s / suspected_interrupt_not_retried / non_retryable_failed
    ReloadInterrupted --> Probing: 新turnId命中 retryable 且沿用双预算未满(探活开,清重载通知位)
    ReloadInterrupted --> BackingOff: 新turnId命中 retryable 且沿用双预算未满(探活关,清重载通知位)
    ReloadInterrupted --> Exhausted: 新turnId沿用双预算已满 / 未决 pendingDispatch 无法核实
    ReloadInterrupted --> Idle: 人工发言 / normal_completion(发最终完成通知)
    Exhausted --> Idle: 人工发言
```

| 当前状态 → 目标状态 | 允许角色/条件 | 禁止迁移 | 并发冲突/重复操作的业务结果 | 可逆性与人工处置 | AC |
| --- | --- | --- | --- | --- | --- |
| `Idle → Probing/BackingOff` | 服务端 `agent.turn.after` 命中 `retryable` 且双预算均未满 | 禁止对同 `(agentId, turnId)` 重复建定时；禁止对 `background`/`internal`/`archived`/`canceled` 迁移 | 按 `agentId` 独立互斥锁串行处理，多会话互不干扰 | 人工发言/关闭开关立即回退 `Idle` | `AC-AR-001-auto-retry-01, 05, 06` |
| `Probing/BackingOff → Idle` | 收到非本插件发起的 `agent.turn.before`、会话归档、待审权限、或热更新关闭 `enabled` / 对应角色开关 | 禁止在提交 `session.send()` 前收到有效取消信号后仍自动入队 | 递增 `generation` 令牌作废旧回调并清零链状态 | 随时可由用户人工接管 | `AC-AR-001-auto-retry-06, 09` |
| `Probing/BackingOff → Exhausted` | 探活超时、宿主明确拒绝、IPC 结果未知无法核实、或**热更新调低 `maxRetries` / `autoDetectMaxRetries` 至当前已达** | 禁止因调低上限与 `Idle` 产生双义，也禁止对明确拒绝原地死循环 | 取消挂起定时、写终止提醒卡，若为开父通知的子 Agent 且 `!parentNotifiedFinal` 则发 1 次 `[Auto-Retry 重试耗尽]`（标明具体原因） | 用户下次手动发言重置计数 | `AC-AR-001-auto-retry-06, 08, 09` |
| `Probing/BackingOff → ReloadInterrupted` | 插件卸载重载或 Daemon 重启（含 `pendingDispatch != null` 崩溃恢复） | 禁止卸载后触发孤儿定时；禁止重启重放 `lastHandledTurnId`；禁止跨重启二次重发 `[Auto-Retry 重载中断]` | 卸载 `clearTimeout`；重启先核实 `pendingDispatch`（已入队则归账 `+1` 清空，无法证实则保守归账并转 `Exhausted`）；若曾发首通知且 `!parentNotifiedReloadInterrupt` 且 `!parentNotifiedFinal`，补发 1 次 `[Auto-Retry 重载中断]` 并置 `parentNotifiedReloadInterrupt=true`（不置 `parentNotifiedFinal`）；再次重载不重复发；后续新 `turnId` 断网沿用同链预算、不重复发首通知，到达真实终态时照常发 1 次最终完成或耗尽通知 | 人工发言或真实正常完成清零转 `Idle` | `AC-AR-001-auto-retry-06` |
| `Retrying/ReloadInterrupted → Idle` | 续跑后回合经 `DEC-B3` 判定为 **`normal_completion`**（严格排除 `suspected_interrupt_not_retried`） | 禁止对普通未重试子 Agent、`paseo.session-role=main` 会话、人工接管清零后的子 Agent 或策略禁试的疑似断网回合发 `[Auto-Retry 完成通知]` | 仅当 `sentCount > 0`、`notifyParentOnSubagentRetry=true`、权威角色为 `subagent`、父未归档且 `!parentNotifiedFinal` 时补发 1 次幂等 `[Auto-Retry 完成通知]` 并置 `parentNotifiedFinal=true` 后清零链 | 正常完成自动清理持久化链 | `AC-AR-001-auto-retry-08` |
| `Retrying/ReloadInterrupted → Exhausted` | 新 `turnId` 双预算耗尽、`Retry-After > 3600s`、或活跃重试链中出现 `suspected_interrupt_not_retried` / `non_retryable_failed` | 禁止突破预算继续发送；禁止把 `suspected_interrupt_not_retried` 当正常完成 | 写终止提醒卡；子 Agent 满足父通知条件且 `!parentNotifiedFinal` 时发 1 次 `[Auto-Retry 重试耗尽]`（含原因）并置 `parentNotifiedFinal=true` | 用户下次手动发言清零恢复保护 | `AC-AR-001-auto-retry-02, 06, 08` |

## 4. 功能需求与业务规则

### 4.1 需求条目

| REQ ID | 用户/调用方与业务场景 | 必须满足的业务行为 | 优先级及依据 | 约束 / 依赖 / 不做事项 | 责任人 / 来源 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-AR-001-auto-retry-01` | 使用 `antigravity` / `better-paseo-antigravity` 在网络切换时遇到 `agy` 伪装完成报错 | 识别 `outcome.kind === "completed"` 回合中末条**非空** `assistant_message`（忽略尾随空文本块）末尾独立行的 `⚠` / `⚠️` `There was a network issue connecting to the server, please try again.`（含前导已有正文/工具调用/未闭合代码围栏后直接追加、末尾空白换行或连续追加两次的形态），输出 `retryable` 并触发自动重试。 | P0（核心直接痛点） | 严禁 `.includes()` 全文子串匹配；不改 `agy` 二进制；客观不可辨边界见 §4.2 | `fe` / `SRC-01~04` | `AC-AR-001-auto-retry-01`, `AC-AR-001-auto-retry-04` |
| `REQ-AR-001-auto-retry-02` | 使用任意 Provider（`antigravity` / `codex` / `pi` 等）遇到 `turn_failed` 瞬态网络故障或 `429` 限流 | 识别标准 `outcome.kind === "failed"` 中的已知瞬态网络/网关故障（`ACP connection closed`、`acp-proxy failure` / `circuit open`、`ECONNRESET`、`ETIMEDOUT`、`ECONNREFUSED`、`ENOTFOUND`、`EAI_AGAIN`、`socket hang up`、`fetch failed`、`stream disconnected`、`502/503/504`）及瞬态 `429` 限流；解析 `Retry-After`（秒数与 RFC 7231 HTTP-date）/`retry in Ns`/`next probe +Ns` 并按 `RULE-06` 统一毫秒公式计算延时或触发长期封禁终止。 | P0（用户明确要求全 Provider + 含 429） | 硬黑名单绝对不可被自定义白名单或自动识别覆盖：`insufficient_quota`/`billing_hard_limit` 及 `ACP process exited (1)` 恒归硬黑名单排除 | `fe` / `SRC-01, 03, 04` | `AC-AR-001-auto-retry-02`, `AC-AR-001-auto-retry-05` |
| `REQ-AR-001-auto-retry-03` | Provider 升级或出现未收录的新瞬态报错文案 | 实现统一脱敏前置的三层分类引擎（`DEC-B1` 前置守卫 → `DEC-B2` 绝对黑名单与 `excludePatterns` → `DEC-B3` 四态分类器），覆盖未收录 `failed` 瞬态错误与 `completed` 末尾独立 `⚠`/`⚠️` 新瞬态告警行；明确区分 `suspected_interrupt_not_retried` 与 `normal_completion`；整链混合预算采用双计数器（`sentCount < maxRetries` 且 Layer 3 满足 `autoDetectSentCount < min(autoDetectMaxRetries, maxRetries)`），并按脱敏指纹去重计数。 | P0（用户明确要求新瞬态错误自动识别） | 含 `timeout`/`connection` 词根但无传输/上游/网关/限流上下文的普通业务错误绝不误判；闭合代码块/反引号引用及普通 `⚠` 业务警告绝不误判 | `fe` / `SRC-01, 03, 04` | `AC-AR-001-auto-retry-03`, `AC-AR-001-auto-retry-04`, `AC-AR-001-auto-retry-05` |
| `REQ-AR-001-auto-retry-04` | 断网/VPN 切换持续数秒至数分钟、多会话并发、IPC 丢回执或插件重载期间的自动恢复调度 | 全部调度参数可配置且热更新生效：默认 `maxRetries=5`、`backoffMs=[2000,5000,15000,30000,60000]`、`maxOfflineWaitSec=300`、`probeIntervalSec=5`；离线探活不消耗预算；提交 `session.send()` 前写前持久化 `pendingDispatch` 并做双检与 `generation` 令牌防取消竞态；明确区分会话失效（静默清零）、宿主明确拒绝（立进 `Exhausted` 0 死循环）与 IPC 回执丢失（核查宿主再收敛，0 重复入队）；插件卸载清理定时器并跨重载/重启核实 `pendingDispatch` 防止 4→5→6 越限；按本回合是否含 `tool_call` 自动切换防重复副作用续跑文案。 | P0（核心可靠性与可配置需求） | 不阻塞 Paseo Daemon 事件循环；空闲等待期原生 Stop 键无插件信号，明确以“发送任意消息 / 关闭开关 / 归档会话”为有效取消入口；零入队承诺精确对齐到插件提交 `session.send()` 前收到有效取消信号 | `fe` / `SRC-01, 04` | `AC-AR-001-auto-retry-06` |
| `REQ-AR-001-auto-retry-05` | 多 Agent 编排中子 Agent 遇到网络报错 | 复用权威角色口径识别子 Agent（忽略 `background`/`internal`；`paseo.session-role=main` 即使含 `parentAgentId` 在重试与终态全阶段均豁免父通知）；在 `notifyParentOnSubagentRetry=true` 且插件回调时子 Agent 尚未被抢先归档的前提下：同链首次进入重试发 1 次 `[Auto-Retry 通知]`，重载中断活跃等待链发 1 次去重 `[Auto-Retry 重载中断]`（独立去重位，不阻塞后续真实终态通知），真实正常恢复（`normal_completion`）发 1 次 `[Auto-Retry 完成通知]`，进入 `Exhausted` 发 1 次 `[Auto-Retry 重试耗尽]`。 | P0（用户明确选定子 Agent 协同与二次唤醒） | 跨 Agent 发送必带 `sourceAgentId`、`activeTurnBehavior: "queue"` 与幂等 `messageId`；明确属插件级补偿，不承诺拦截先到原生事件；父已归档或开关关闭静默跳过 | `fe` / `SRC-01, 03, 04` | `AC-AR-001-auto-retry-07`, `AC-AR-001-auto-retry-08` |
| `REQ-AR-001-auto-retry-06` | 用户调整策略、审计自动识别历史与观察重试状态 | 提供 Paseo Settings 配置页（全参数可编辑、表单逐项校验并保留非法输入、热更新生效并按统一规则处置挂起链）、命令中心入口（`openSettings("auto-retry")`）、会话时间线状态卡片，以及脱敏后的最近重试与自动识别历史列表（一键加白/加黑对脱敏稳定摘要自动转义正则元字符并去重写入，与分类器统一匹配脱敏输入）。 | P1（可配置与可观测必备入口） | 需提供 E2E 可测识别记录注入/读取契约；脱敏强制前置杜绝凭据落入配置或展示 | `fe` / `SRC-01, 03, 04` | `AC-AR-001-auto-retry-09` |
| `REQ-AR-001-handoff-01` | 会话同时触达 `context-handoff` 250K/300K 阈值与 `agy` 断网假完成 | 在 `context-handoff` 服务端评估 `agent.turn.after` 触发 Handoff 或自动压缩前，通过**独立内置守卫**（不读取也不依赖 `auto-retry` 配置开关）检测本回合末条**非空** `assistant_message` 是否命中已知 `agy` 断网假完成尾行或独立 `⚠`/`⚠️` 瞬态断网告警尾行；命中则无论 `auto-retry` 启用、禁用、关闭自动识别、耗尽或未安装，均跳过该轮 Handoff/压缩，待后续正常回复回合再照常触发。 | P0（用户明确要求同步补齐防线） | 不改变非断网回合的任何 Handoff 逻辑与既有测试契约 | `fe` / `SRC-01, 03, 04` | `AC-AR-001-handoff-10` |

### 4.2 字段、规则与边界声明

| REQ / 规则 ID | 业务字段/概念 | 必填条件 / 默认语义 | 合法域与边界 / 单位 | 空、缺失、重复、历史值处理 | 违反时业务结果 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `RULE-01` (`REQ-AR-001-auto-retry-04, 05`) | `enabled` / `enableMainSession` / `enableSubagent` / `notifyParentOnSubagentRetry` | 必填，默认全 `true` | `boolean`（`notifyParentOnSubagentRetry=false` 统一关闭重试中、完成、耗尽、重载中断全部父通知） | 缺失回退默认值；热更新将 `enabled` 或对应角色开关置 `false` 时，立即取消受影响挂起定时器并转 `Idle`（不发耗尽通知） | 类型非法拒绝保存 | `AC-AR-001-auto-retry-05, 07, 08, 09` |
| `RULE-02` (`REQ-AR-001-auto-retry-04`) | `maxRetries` | 必填，默认 `5`（用户确认） | 整数 `1..20`（单链最大续跑发送次数，原始中断不计入） | 缺失回退 `5`；热更新调低后若某挂起链已有 `sentCount >= 新上限`，立即取消挂起定时并转 `Exhausted`（写终止卡，子 Agent 按开关发 1 次 `[Auto-Retry 重试耗尽]`） | `<1` 或 `>20` 或非整数在设置页行内报错并保留原表单输入，阻止保存 | `AC-AR-001-auto-retry-06, 09` |
| `RULE-03` (`REQ-AR-001-auto-retry-04`) | `backoffMs` | 必填，默认 `[2000, 5000, 15000, 30000, 60000]` | 非空整数数组（1..20 项），每项 `500..600000` ms；第 `k` 次（`k >= 1`）续跑取 `backoffMs[Math.min(k - 1, backoffMs.length - 1)]` | 缺失回退默认数组；单元素数组（如 `[2000]`）后续轮次稳定复用末项；空数组非法 | 校验失败行内报错并保留原输入与服务端原有效配置 | `AC-AR-001-auto-retry-02, 06, 09` |
| `RULE-04` (`REQ-AR-001-auto-retry-04`) | `maxOfflineWaitSec` / `probeIntervalSec` | 必填，默认 `300` s（用户确认） / `5` s | `maxOfflineWaitSec`: 整数 `0..1800` s（`0`=关闭探活直入退避）；`probeIntervalSec`: 整数 `2..60` s | 缺失回退默认值；`maxOfflineWaitSec === 0` 时跳过探活忽略 `probeIntervalSec` | 超界在设置页报错并阻止保存，保留原输入 | `AC-AR-001-auto-retry-06, 09` |
| `RULE-05` (`REQ-AR-001-auto-retry-03`) | `autoDetectUnknownTransient` / `autoDetectMaxRetries` | 默认 `true` / `3`（单链 Layer 3 有效上限为 `min(autoDetectMaxRetries, maxRetries)`） | `boolean` / 整数 `1..10` | 缺失回退默认值；`autoDetectUnknownTransient=false` 时对 `completed` 与 `failed` 统一关闭 Layer 3；热更新调低后若某正在等待 `auto-detect` 重试的挂起链满足 `autoDetectSentCount >= 新有效上限`，立即转 `Exhausted` | 超界报错拦截 | `AC-AR-001-auto-retry-03, 09` |
| `RULE-06` (`REQ-AR-001-auto-retry-02`) | `maxRetryAfterSec` 与统一毫秒退避公式 | `maxRetryAfterSec` 默认 `120` s（整数 `5..600` s）；长期封禁硬阈值固定 `3600` s | 设第 `k` 次发送（`k >= 1`），`baseBackoffMs = backoffMs[Math.min(k - 1, backoffMs.length - 1)]`；解析建议秒数 `parsedSec`（支持 `Retry-After: <N>`、RFC 7231 HTTP-date 换算剩余秒数、`retry in <N>s`、`next probe +<N>s`）：① 无法解析或 `<= 0` → `parsedSec = 0`；② `parsedSec > 3600` → 判长期封禁，直接终止进 `Exhausted`（0 发送）；③ `0 < parsedSec <= 3600` → `clampedRetryAfterMs = Math.min(parsedSec, maxRetryAfterSec) * 1000`；最终基准延时 `scheduledDelayMs = Math.max(baseBackoffMs, clampedRetryAfterMs)`（可叠加非负抖动，测试态支持 0 抖动精确断言）。 | **业务取舍确认项**：当上游 429 返回如 `Retry-After: 300` 而用户配置 `maxRetryAfterSec=120` 时，按 120s 钳制允许提前重试（用户可调高至 600s 以完全遵守较长冷却期）。 | 单位统一为毫秒，数学单调无矛盾 | `AC-AR-001-auto-retry-02` |
| `RULE-07` (`REQ-AR-001-auto-retry-03, 06`) | `customMatchPatterns` / `excludePatterns` | 默认 `[]` | 字符串数组（每项长度 `1..300`，合法 JS RegExp，上限 50 条） | **脱敏前置统一口径**：所有错误先经 `sanitizeErrorText` 替换凭据为 `[REDACTED]`，再用于匹配及历史记录；一键加白/加黑对脱敏稳定摘要转义全部正则元字符（点、星、加、问、尖、美元、括号、方括号、花括号、反斜杠与竖线）后去重写入对应数组并立即持久化热更新。 | 非法正则设置页行内报错阻止保存并保留输入；服务端加载逐条安全编译跳过坏正则并记告警 | `AC-AR-001-auto-retry-03, 09` |
| `RULE-08` (`REQ-AR-001-auto-retry-04, 06`) | `retryPrompt` / `toolAwareRetryPrompt` | 默认内置中文续跑模板（空断网精简版 + 工具防重复副作用版） | 非空字符串，长度 `1..1000` | 空白串非法 | 设置页行内报错并阻止保存、保留原有效配置 | `AC-AR-001-auto-retry-01, 09` |

#### 文本判定客观边界声明（Gate 1 用户确认项）

1. **可辨样本范围**：真实 `agy` 断网在末条非空 `assistant_message` 末尾独立行追加 `⚠ ...`；常见引用位于正文中间、被反引号/引号包裹、或位于闭合 Markdown 代码块（告警行后存在闭合围栏）内。
2. **两类客观边界取舍**：
   - **未闭合代码块中途断网**：若模型输出代码到一半（尚无闭合围栏）发生 `agy` 断网，`agy` 追加的精确已知文案仍位于整条文本最后一行，本插件**识别为真实断网并重试**；而被闭合围栏包裹（告警行后存在闭合围栏）或行首含反引号/引号/列表符的引用则**严格豁免**。
   - **裸尾行完全一致的客观不可辨极限**：因 `agy` 与正常回复共用 `assistant_message` 通道且无独立来源字段，若模型正文刻意在最后一行原样裸写且不带任何引用标记的 `⚠ There was a network issue connecting to the server, please try again.`，纯文本层客观不可区分，接受按断网处理并由单链预算兜底。

#### 核心分类与调度决策表（`auto-retry` 与 `context-handoff` 权责分立）

| 决策行 | 关联完整 REQ / 归属插件 / 责任人 | 条件组合 | 动作与优先顺序 | 不应发生的业务结果 | 冲突或未覆盖组合 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `DEC-B1` | `REQ-AR-001-auto-retry-04, 05` / `auto-retry` / `fe` | `enabled === false` 或对应角色开关关闭 或 `background === true` 或 `internal === true` 或 `archivedAt != null` 或 `outcome.kind === "canceled"` | 最高优先立即退出，撤销该会话任何挂起定时并清零活跃链 | 不得向禁用/后台/内部/已归档/取消会话发任何续跑或父通知 | 即使文本含网络报错也绝不重试 | `AC-AR-001-auto-retry-05, 07` |
| `DEC-B2` | `REQ-AR-001-auto-retry-02, 03` / `auto-retry` / `fe` | 脱敏文本命中**绝对硬黑名单**（`401/403`、`400/404/422`、`MODEL_NOT_ROUTABLE`、`workspace routing discovery failed`、`tool call cancelled`、`context_length_exceeded`、`insufficient_quota`/`billing_hard_limit`、`ACP process exited (1)`）或用户 `excludePatterns` | 立即判定不可重试，清零错误链（**绝对不可被 `customMatchPatterns` 或 `auto-detect` 覆盖**） | 即使同时命中 `429`/自定义白名单或网络词根，也绝不重试 | `ACP process exited (1)` 即使被加入自定义白名单也恒受硬黑名单拦截 | `AC-AR-001-auto-retry-02, 05` |
| `DEC-B3` | `REQ-AR-001-auto-retry-01, 02, 03` / `auto-retry` / `fe` | 按 `outcome.kind` 分支对脱敏文本输出四态：① `completed`：末条非空 `assistant_message` 先检已知 `agy` 尾行与 `customMatchPatterns`（限独立尾行告警）→ 命中输出 `retryable`；否则检独立 `⚠`/`⚠️` 瞬态告警尾行：若命中瞬态语义特征，开启 `autoDetectUnknownTransient` 输出 `retryable(matchedBy="auto-detect")`，关闭则输出 **`suspected_interrupt_not_retried`**；其余输出 `normal_completion`。② `failed`：先过已知瞬态网络与 429 白名单 → `customMatchPatterns` → 若 `autoDetectUnknownTransient=true` 过结构化瞬态语义与错误码族引擎；命中输出 `retryable`，未命中输出 `non_retryable_failed`。 | 四态完备互斥，交由 `DEC-B4` 或 `DEC-B5` 收口 | 关闭 `autoDetectUnknownTransient` 时 `completed` 与 `failed` 均不得走 Layer 3，且 `suspected_interrupt_not_retried` **绝不得冒充 `normal_completion` 触发父恢复通知**；若存在活跃重试链，命中 `suspected_interrupt_not_retried` 或 `non_retryable_failed` 时转 `Exhausted`（子 Agent 发 `[Auto-Retry 重试耗尽]` 标明原因） | 统一无旁路 | `AC-AR-001-auto-retry-01~04, 08`, `AC-AR-001-handoff-10` |
| `DEC-B4` | `REQ-AR-001-auto-retry-02, 03, 04` / `auto-retry` / `fe` | 对 `DEC-B3` 全部 `retryable` 候选（无论 `completed` 还是 `failed`）统一裁决 | ① `parsedRetryAfterSec > 3600` 直接进 `Exhausted`；② 检查双预算：`sentCount < maxRetries` 且（若 `matchedBy === "auto-detect"`）`autoDetectSentCount < min(autoDetectMaxRetries, maxRetries)`；③ 通过则进入探活与 `RULE-06` 毫秒退避；预算不足进 `Exhausted` | 混合链中已知与交替未知指纹严格分计：总发送 `<= maxRetries`，Layer 3 发送 `<= min(autoDetectMaxRetries, maxRetries)` | 原始中断不计入次数；成功归账后 `sentCount+1`（若为 `auto-detect` 同步 `autoDetectSentCount+1`） | `AC-AR-001-auto-retry-02, 03, 06` |
| `DEC-B5` | `REQ-AR-001-auto-retry-05` / `auto-retry` / `fe` | `DEC-B3` 输出 **`normal_completion`** 且持久化链 `sentCount > 0`（未被人工接管清零） | 清零错误链、记恢复日志；若权威角色为 `subagent`、`notifyParentOnSubagentRetry=true`、父未归档且 `!parentNotifiedFinal`，补发 1 次 `[Auto-Retry 完成通知]` | 绝不对未重试普通子 Agent、`paseo.session-role=main`、人工接管清零后的子 Agent 或 `suspected_interrupt_not_retried` 回合发完成通知 | 父会话已归档静默跳过不抛错 | `AC-AR-001-auto-retry-08` |
| `DEC-H1` | `REQ-AR-001-handoff-01` / `context-handoff` / `fe` | `context-handoff` 收到高水位回合 `agent.turn.after`（`outcome.kind === "completed"`） | 使用内置**独立无配置依赖**的断网假完成守卫检测末条非空 `assistant_message`（覆盖已知 `agy` 断网尾行与独立 `⚠`/`⚠️` 瞬态断网尾行），命中则跳过本轮 Handoff/压缩 | 绝不受 `auto-retry` 是否安装、启用或 `autoDetectUnknownTransient` 开关影响 | 即使 `auto-retry` 关闭了自动识别，高水位新断网假完成尾行仍被 `context-handoff` 独立保护不误交接，且 `auto-retry` 亦不会误发完成通知 | `AC-AR-001-handoff-10` |

## 5. 异常与恢复口径

| 场景 / REQ | 业务触发条件 | 已确定结果还是结果未知 | 用户/调用方反馈与文案 | 输入/结果保留、重试与补救规则 | 权限/审计要求 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| 设置项校验失败（`REQ-AR-001-auto-retry-06`） | 用户输入非法正则、数值越界、空退避列表或空续跑文案 | 明确拒绝保存 | 设置页行内标出错误字段与原因 | 保留当前表单输入供修正；服务端继续运行旧有效配置 | 本地持久化前校验 | `AC-AR-001-auto-retry-09` |
| 等待期有效取消与提交分界（`REQ-AR-001-auto-retry-04`） | 空闲等待期收到有效取消信号（用户发任意消息、关闭插件/角色开关、归档会话、出现待审权限），或 `refresh()` 后至提交 `session.send()` 前瞬间收到人工接管 | 插件提交前收到信号已确定取消；提交在途后取消超出插件撤回边界 | 静默取消挂起定时器转 `Idle`（不弹干扰报错卡）；空闲态原生 Stop 键无活跃回合可停，不产生插件信号 | 递增 `generation` 令牌保证**提交 `session.send()` 前收到有效信号 0 自动入队**并清零链；绝不使用 `interrupt`；若在途调用已发出则不再进行后续轮次 | 二次 `refresh()` 核对 + 令牌防护 | `AC-AR-001-auto-retry-06, 08` |
| `session.send` 明确拒绝 vs IPC 丢回执与跨重启未决（`REQ-AR-001-auto-retry-04`） | 调用 `session.send` 抛异常，或在写前落盘 `pendingDispatch` 后尚未落账即发生重载/重启 | 分三类：① 会话失效（已确定终止）；② 宿主明确拒绝（确定未入队）；③ IPC 超时/断连或崩溃前未落账（结果未知，宿主可能已入队） | ① 会话失效静默清零进 `Idle`；② **宿主明确拒绝立即终止进 `Exhausted`（写拒绝原因提醒卡、子 Agent 发耗尽通知、0 死循环重试）**；③ 结果未知（含崩溃重启发现 `pendingDispatch != null`）：先核实宿主 `refresh()` + 尾回合是否已包含该 `messageId`/已激活回合——若已接受则归账 `sentCount+1`（防 4→5→6 越限）且 0 补发；无法证实则保守归账并立即转 `Exhausted` 写「投递结果未知，已停止自动重发」卡片 | 严禁明确拒绝原地死循环；严禁结果未知时换新 `messageId` 盲目重发；严禁跨重启漏记导致突破 `maxRetries` | 异常脱敏落日志 | `AC-AR-001-auto-retry-06` |
| 插件卸载重载或 Daemon 重启（`REQ-AR-001-auto-retry-04, 05`） | `Probing`/`BackingOff` 或活跃链期间发生插件重载或 Daemon 重启 | 内存定时器已清，进入 `ReloadInterrupted` | 卸载立即 `clearTimeout`（0 孤儿定时）；持久化保留全量链字段；重启不重放 `lastHandledTurnId`、不自动恢复旧定时；若子 Agent 曾发首通知且 `!parentNotifiedReloadInterrupt` 且 `!parentNotifiedFinal`，补发 1 次 `[Auto-Retry 重载中断]` 并置 `parentNotifiedReloadInterrupt=true`（再次重载 0 重复）；后续新 `turnId` 沿用链预算且不重复首通知，到达真实终态仍发 1 次最终完成或耗尽通知 | 人工发言或真实正常完成清零持久化状态 | 持久化状态文件仅存于 Host 插件数据目录且 0 凭据 | `AC-AR-001-auto-retry-06` |
| 断网前已执行部分工具调用（`REQ-AR-001-auto-retry-04`） | 失败回合内存在 `tool_call` 记录 | 结果未知（部分步骤可能已完成） | 使用 `toolAwareRetryPrompt` 提示先核对已有工具结果，切勿重复已成功的写/命令操作 | 保留原回合全部历史与工具输出 | 不删改原时间线 | `AC-AR-001-auto-retry-01, 06` |
| 探活超时、双预算耗尽、长期封禁或热更新降限止损（`REQ-AR-001-auto-retry-02, 04, 05, 06`） | 离线超 `maxOfflineWaitSec`、双预算任一耗尽、`Retry-After > 3600s`、热更新调低上限至已达、或活跃链命中 `suspected_interrupt_not_retried` | 明确进入 `Exhausted` 停止自动重试 | 写入「自动重试已停止（具体原因与次数）」时间线卡片；子 Agent 按开关向未归档父会话发 1 次 `[Auto-Retry 重试耗尽]`（置 `parentNotifiedFinal=true`） | 不再自动重发；用户后续手动发新消息时自动重置计数恢复保护 | 记录脱敏摘要，0 凭据泄露 | `AC-AR-001-auto-retry-02, 06, 08, 09` |
| 父会话在原生假完成后抢先归档子 Agent（`REQ-AR-001-auto-retry-05`） | 原生 `paseo wait` / `notifyOnFinish` 先于 `agent.turn.after` 触发，父会话直接归档该子 Agent | 明确已归档 | 插件回调检出 `archivedAt != null` 直接退出，0 续跑、0 父通知、不抛错 | 不复活已归档子 Agent | 尊重父会话控制权 | `AC-AR-001-auto-retry-07` |
| 跨插件并发竞态（`REQ-AR-001-handoff-01`） | 会话达 250K/300K 同时断网假完成 | 由独立防线跳过本轮 Handoff | `context-handoff` 独立判定并记日志跳过本轮（不受 `auto-retry` 任何开关或安装状态影响） | 后续正常完成回合照常触发 Handoff/压缩 | 两端各自幂等复核 | `AC-AR-001-handoff-10` |

## 6. 可量化非功能需求

| REQ ID / 类别 | 场景与负载 | 指标 / 单位 / 分位或统计定义 | 目标与容差 | 测量环境/窗口/样本与方法 | 责任人 / 来源 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-AR-001-shared-NFR01` / 性能与开销 | 正常非断网回合结束（1000 次典型回合样本分类基准） | `classifyTurn` 纯分类判定耗时与内存有界 | `P95 < 10ms`（不含 Daemon RPC）；活跃定时器随会话结束/卸载清零；识别与重试历史环形缓冲上限 `50` 条 | 单测 1000 样本基准计时 + 多会话状态机压测 | `fe` + `qa` / `SRC-01, 04` | `AC-AR-001-auto-retry-06` |
| `REQ-AR-001-shared-NFR02` / 可靠性与防死循环 | 持续断网、多会话并发、IPC 丢回执、写前落盘跨重启、插件重载与 Daemon 重启、同回合重复事件 | 重复发送率 / 越限发送率 / 孤儿定时器数 | 同一逻辑续跑重复入队 `= 0`；跨重载/重启任意错误链总发送 `<= maxRetries` 且 Layer 3 发送 `<= min(autoDetectMaxRetries, maxRetries)`；插件卸载后活跃定时器 `= 0`；多会话隔离 `0` 串扰 | Fake Timers 状态机单测矩阵 | `fe` + `qa` / `SRC-01, 04` | `AC-AR-001-auto-retry-06` |
| `REQ-AR-001-shared-NFR03` / 安全与隐私 | 错误摘要持久化、一键固化规则、时间线卡片与设置页历史展示 | 敏感凭据泄露条数与脱敏格式 | `0` 条泄露：对 `Authorization: Bearer ...`、`Cookie: ...`、`token=/api_key=/secret=/password=` 前置脱敏为 `[REDACTED]`，展示与历史截断 `<= 240` 字符；仅本地 Host 存储，0 外发遥测 | 脱敏与一键固化联动单测 + CR 静态检查 | `fe` + `cr` / 个人安全红线 | `AC-AR-001-auto-retry-09` |
| `REQ-AR-001-shared-NFR04` / 可用性与兼容 | Paseo Desktop / Web（目标清单 `paseo >= 0.17.5`，最低版本兼容性于 Gate 2 核证，本机实测 `0.19.0-beta.1`） | Settings 页面、命令中心入口、时间线卡渲染与既有插件回归 | Settings 页、命令中心入口与时间线状态卡真实浏览器 E2E 全流程通过；`context-handoff` 原有全量单测与 typecheck 零回归 | Playwright 真实浏览器 E2E + `npm run typecheck` + `npm test` | `fe` + `qa` / `SRC-03, 04` | `AC-AR-001-auto-retry-09`, `AC-AR-001-handoff-10` |

## 7. 验收标准与追溯

| AC ID（短别名） / 关联完整 REQ / 责任人 | Given：角色、数据、状态与环境 | When：精确业务动作 | Then：可观察结果与禁止结果 | 度量与容差 / 观察入口 | 来源 / 待决 |
| --- | --- | --- | --- | --- | --- |
| `AC-AR-001-auto-retry-01` (`AC-01`) / `REQ-AR-001-auto-retry-01, 04` / `qa` | 主会话（`antigravity` 或 `better-paseo-antigravity`），`enabled=true`，网络探活通过 | 回合以 `outcome=completed` 结束，测试 5 组正样本：① 独立 `\n⚠ There was a network issue connecting to the server, please try again.\n`（含 `⚠️` 与尾部空白）；② 前缀已有正文末尾拼接该句；③ 含 `tool_call` 后末尾拼接该句；④ 末尾连续拼接两次；⑤ 有效 `assistant_message` 后再跟一条空文本 `assistant_message` 块，以及未闭合代码块围栏末尾直接追加该句 | 5 组正样本全部识别为 `retryable`（`disguised_network_completion`），退避后自动调用 `session.send`（样本 ③ 必用 `toolAwareRetryPrompt`），时间线写入重试状态卡；禁止漏判中途拼接、未闭合围栏拼接或尾部空块 | 单测 5 组正样本 100% 命中并精确断言提示词模板 | `SRC-01~04` |
| `AC-AR-001-auto-retry-02` (`AC-02`) / `REQ-AR-001-auto-retry-02` / `qa` | 任意 Provider（`codex`/`pi`/`antigravity`）会话，`enabled=true`，测试态确定性 0 抖动 | 回合 `outcome=failed`，测试 8 组场景：① `ACP connection closed`；② `503 acp-proxy (circuit open, next probe +28s)`；③ `429 (Retry-After: 300)` 配 `maxRetryAfterSec=120, backoffMs=[2000]`（验证真实钳制）；④ 短数组 `backoffMs=[2000]` 第 `k=2` 次续跑遇 `Retry-After: 30`；⑤ HTTP-date `Retry-After`（距今 +45s）；⑥ `Retry-After: 0` / `-5` / 非法串；⑦ 边界 `Retry-After: 3600` vs `3601`；⑧ `429` 含 `insufficient_quota` | ①②③④⑤ 触发重试且按公式 `max(backoffMs[min(k-1,len-1)], min(parsedSec,maxRetryAfterSec)*1000)` 精确延时（③ 精确等于 `120000ms`；④ 精确 `30000ms`；⑤ 精确 `45000ms`）；⑥ 回退 `baseBackoffMs`；⑦ `3600` 钳制重试、`3601` 判长期封禁进 `Exhausted`（0 发送）；⑧ 命中黑名单 0 发送 | Fake Timers 确定性时钟单测精确匹配毫秒值 | `SRC-01, 03, 04`（含 429 钳制提前重试口径待 Gate 1 确认） |
| `AC-AR-001-auto-retry-03` (`AC-03`) / `REQ-AR-001-auto-retry-03` / `qa` | `maxRetries=5`，`autoDetectMaxRetries=3`，分别在 `autoDetectUnknownTransient=true` 与 `false` 下测试 | ① `failed` 未知瞬态（`HTTP/2 GOAWAY: ENHANCE_YOUR_CALM` / `upstream TLS handshake timed out` / `gRPC UNAVAILABLE`）；② `completed` 尾行独立输出 `⚠ Temporary server overload, please retry later.`；③ 纯未知链：原始失败 → 发送 1、2、3 次均以同指纹失败；④ 同链两种未知指纹交替；⑤ **混合预算序列**：已知 `agy` 断网（发第 1 次：`sent=1, ad=0`）→ 未知指纹 A（发第 2 次：`sent=2, ad=1`）→ 未知指纹 B（发第 3 次：`sent=3, ad=2`）→ 未知指纹 A（发第 4 次：`sent=4, ad=3`）→ 分支 5a 再遇未知指纹 C，分支 5b 改遇已知 `agy` 断网（发第 5 次：`sent=5, ad=3`）后再遇已知断网；⑥ `autoDetectUnknownTransient=false` 时出现 ① 与 ② | ①② 命中 `matchedBy="auto-detect"` 并记录信号；③④ 恰好发送 3 次即进 `Exhausted` 无第 4 次，历史按脱敏指纹去重计数；⑤ 分支 5a 在 `ad=3` 被拦截进 `Exhausted`（无第 5 次），分支 5b 允许发第 5 次已知错误续跑后于 `sent=5` 进入 `Exhausted`（无第 6 次）；⑥ 关闭开关时 ① 输出 `non_retryable_failed`、② 输出 `suspected_interrupt_not_retried`，均 0 重试且绝不误判为 `normal_completion` | 单测精准断言双计数器、混合链两分支、指纹去重与开关隔离 | `SRC-01, 04` |
| `AC-AR-001-auto-retry-04` (`AC-04`) / `REQ-AR-001-auto-retry-01, 03` / `qa` | 主会话或子 Agent，`enabled=true`，`autoDetectUnknownTransient=true` | 覆盖 5 类高危负样本：① `completed` 正文列表/反引号中引用 `⚠ There was a network issue...` 后接正文（`d70f1bc7` 形态）；② `completed` 末行位于闭合 Markdown 代码块围栏内或行首为反引号/引号/列表符的 `⚠ ...`；③ `completed` 末行普通非瞬态业务警告 `⚠ 注意：以下配置项需手动核对`；④ `failed` 含 `timeout`/`connection` 词根但属业务/参数错误（`ValidationError: invalid connection string format`、`Jest test timeout in user unit test`）；⑤ 普通正常结论回复 | 5 类负样本全部不触发重试（①②③⑤ 为 `normal_completion`，④ 为 `non_retryable_failed`），**绝对禁止**发送续跑或写重试卡 | 负样本反例矩阵 0 误触发 | `SRC-03, 04` |
| `AC-AR-001-auto-retry-05` (`AC-05`) / `REQ-AR-001-auto-retry-02, 03` / `qa` | 任意会话，分别构造守卫与绝对黑名单条件 | ① `outcome=canceled`；② `background=true` / `internal=true` / `archivedAt != null`；③ `enabled=false` / `enableMainSession=false`（主会话） / `enableSubagent=false`（子 Agent）；④ 绝对硬黑名单：`401/403/404`、`MODEL_NOT_ROUTABLE`、`workspace routing discovery failed`、`tool call cancelled`、`context_length_exceeded`、`insufficient_quota`/`billing_hard_limit`、`ACP process exited (1)`（含同时将 `ACP process exited` 加入 `customMatchPatterns` 的对抗用例）；⑤ 命中 `excludePatterns` | 全部立即判定不可重试，**绝对禁止**触发重试（硬黑名单绝对覆盖自定义白名单） | 黑名单与开关守卫矩阵 0 误触发 | `SRC-01, 03, 04` |
| `AC-AR-001-auto-retry-06` (`AC-06`) / `REQ-AR-001-auto-retry-04`, `REQ-AR-001-shared-NFR01, NFR02` / `qa` | `maxRetries=5`、`backoffMs=[2000,5000,15000,30000,60000]`、`maxOfflineWaitSec=300`、`probeIntervalSec=5` | 覆盖 9 组场景：A) 离线 20s 后恢复；B) 离线超 300s；C) 原始失败后连续发 1..5 次均失败；D) 空闲等待期人工发消息 / 关闭插件开关 / 归档会话 / 出现待审权限 / `refresh()` 返回后至提交 `session.send()` 前瞬间收到 `agent.turn.before` 人工接管；E) 分别模拟**插件卸载重载**与**Daemon 重启**（子 Agent 已发 4 次且发过首通知，正处退避期；含连续二次重载，随后新 `turnId` 断网用掉第 5 次并分别验证最终成功与失败）；F) 会话 A 与 B 并发重试时取消/归档 A；G) `maxOfflineWaitSec=0` 直入退避；H) 重复同 `(agentId, turnId)` 事件、**宿主明确拒绝**、以及「Daemon 已接收续跑但 IPC 回执丢失」；I) **写前落盘跨重启越限防线**：`sentCount=4` 写入 `pendingDispatch` 发出第 5 次续跑、宿主已接受但插件在收到回执前退出重启，随后第 5 次回合失败产生新 `turnId` | A) 离线不耗次数，恢复发第 1 次；B) 超时写卡进 `Exhausted`；C) 精确发送 5 次，第 5 次仍失败进 `Exhausted` 无第 6 次；D) 提交前收到有效取消信号均 0 自动入队并清零链；E) 卸载 0 孤儿定时、重启不重放旧 `turnId`、补发恰好 1 次 `[Auto-Retry 重载中断]`（二次重载 0 重复）、新 `turnId` 沿用 `sentCount=4` 仅再发 1 次且 0 重复首通知、最终成功发 1 次 `[Auto-Retry 完成通知]` 或失败发 1 次 `[Auto-Retry 重试耗尽]`；F) A 终止不影响 B；G) 0 探活直入退避；H) 重复事件 0 重发、**明确拒绝立进 `Exhausted`（0 死循环）**、IPC 丢回执核查宿主已入队后 0 二次补发且 `sentCount=1`（无法核实则进 `Exhausted`）；I) 重启核实 `pendingDispatch` 归账为 `sentCount=5`，新失败 `turnId` 立进 `Exhausted`，**0 第 6 次越限发送** | Fake Timers 状态机单测 + 1000 样本 `classifyTurn` P95 `< 10ms` 基准全绿 | `SRC-01, 04` |
| `AC-AR-001-auto-retry-07` (`AC-07`) / `REQ-AR-001-auto-retry-05` / `qa` | 4 组场景：① 权威子 Agent（父未归档且 `activeTurn != null` 运行中）；② 原生假完成先触发 → 父会话在 `agent.turn.after` 回调前已抢先归档子 Agent；③ 带 `parentAgentId` 但 `paseo.session-role=main` 的 `[led]` 交接会话；④ `notifyParentOnSubagentRetry=false` 或父会话已归档 | 子 Agent 连续两次断网进入同一错误链第 1 次与第 2 次重试 | ① 仅第 1 次向父会话以 `sourceAgentId` + `activeTurnBehavior: "queue"` + 幂等 `messageId` 发 `[Auto-Retry 通知]`，第 2 次不刷屏；② 检出 `archivedAt != null`，0 续跑、0 父通知、不抛错；③④ 0 父通知且不抛错 | 单测断言投递次数、参数、先归档竞态与角色豁免 | `SRC-01, 03, 04` |
| `AC-AR-001-auto-retry-08` (`AC-08`) / `REQ-AR-001-auto-retry-05` / `qa` | `notifyParentOnSubagentRetry=true`（及 `false` 对照） | 8 组终态分支：A) 曾重试子 Agent 经 `normal_completion` 正常完成；B) 子 Agent 预算耗尽/探活超时/长期封禁（`Retry-After: 7200`）/宿主明确拒绝进 `Exhausted`；C) 从未重试的普通子 Agent 正常完成；D) 重试期间父会话被归档后子 Agent 完成/耗尽；E) 退避期被人工消息接管清空错误链后正常完成；F) `paseo.session-role=main`（含 `parentAgentId`）重试后完成或耗尽；G) `notifyParentOnSubagentRetry=false` 时完成或耗尽；H) **活跃链子 Agent 在关闭 `autoDetectUnknownTransient=false` 后收到新过载独立尾行（`suspected_interrupt_not_retried`）** | A) 补发 1 次 `[Auto-Retry 完成通知]` 并清零链；B) 发 1 次 `[Auto-Retry 重试耗尽]`（含原因）；C/E/F/G) 0 父通知；D) 静默跳过不抛错；**H) 绝对禁止发 `[Auto-Retry 完成通知]`，必须转 `Exhausted` 并发 1 次 `[Auto-Retry 重试耗尽]` 提示策略禁试待人工介入** | 单测覆盖 A–H 全 8 分支精准断言 | `SRC-01, 03, 04` |
| `AC-AR-001-auto-retry-09` (`AC-09`) / `REQ-AR-001-auto-retry-06`, `REQ-AR-001-shared-NFR03, NFR04` / `qa` | Paseo 客户端加载 `auto-retry` 插件（含命令中心入口、Settings 面板、时间线状态卡与 E2E 识别记录测试种子） | ① 验证命令中心入口打开 Settings 与会话时间线重试状态卡渲染；② 修改参数保存并验证热更新：子 Agent 已发 2 次正处退避时，分支 2a 将 `maxRetries` 调低为 `2`，分支 2b 将 `enabled` 置 `false`；③ 分别输入非法正则、越界数值（`maxRetries=0/21`）、空退避数组、空提示词提交；④ **真实 Layer 3 自动识别联动脱敏与一键加黑**：先向分类器投喂真实 Layer 3 样本 `HTTP/2 GOAWAY: ENHANCE_YOUR_CALM token=abc123 (edge-node-1).`（并验证 `Authorization: Bearer ...`、`Cookie: ...`、`api_key=...` 脱敏与截断 `<= 240`），确认产出 `matchedBy="auto-detect"` 记录后点「一键加黑」（含重复点击），再投喂换新凭据的同类错误 `HTTP/2 GOAWAY: ENHANCE_YOUR_CALM token=xyz999 (edge-node-1).` | ① 命令中心与时间线卡正常渲染交互；② 合法保存免重启热生效；分支 2a 立即取消挂起定时、转 `Exhausted` 写卡并向未归档父会话发 1 次 `[Auto-Retry 重试耗尽]`，分支 2b 立即取消挂起定时转 `Idle` 且 0 耗尽通知；③ 全部非法项行内报错、阻止保存并保留输入与原有效配置；④ 首次断言 `matchedBy="auto-detect"`，点击后历史与持久化配置 0 原凭据（含 `[REDACTED]`）、仅生成 1 条去重转义规则，且换新凭据的同类新回合 100% 被 `excludePatterns` 拦截（0 重试）；Playwright 真实浏览器 E2E 全通过 | 服务端单测 + 真实分类联动脱敏单测 + Playwright 真实浏览器 E2E 证据 | `SRC-01, 04` |
| `AC-AR-001-handoff-10` (`AC-10`) / `REQ-AR-001-handoff-01`, `REQ-AR-001-shared-NFR04` / `qa` | `context-handoff` 监听达 250K/300K 阈值的会话 | 4 组分支：A) `auto-retry` 启用，回合 `completed` 末条非空 `assistant_message` 命中已知 `agy` 断网尾行；B) 下一回合恢复正常完成仍超阈值；C) `auto-retry` 未启用/未安装/已耗尽时命中已知 `agy` 断网尾行，随后人工回复正常完成；D) **已有活跃重试链的高水位子 Agent**，在 `auto-retry` 关闭 `autoDetectUnknownTransient=false` 时收到新 `⚠ Temporary server overload, please retry later.` 独立尾行 | A/C/D（断网假完成回合）：`context-handoff` 均独立跳过该轮 Handoff/压缩（D 中同时断言：`context-handoff` 跳过交接、`auto-retry` 判定 `suspected_interrupt_not_retried` 0 续跑且绝不发 `[Auto-Retry 完成通知]`）；B 与 C（正常恢复回合）：照常触发 Handoff/压缩；`context-handoff` 原有全量单测零回归 | `context-handoff` 新增定向单测 + 双插件联动断言 + 全量 `npm test` & `npm run typecheck` 通过 | `SRC-01, 03, 04` |

需求至测试的逐步追溯：`REQ/AC → 02 IMP/RISK → 03 CONTRACT/DEC → 04 TC → DATA/MOCK → 各服务EVID`。

## 8. Gate 1 与评审记录

- [x] 业务来源、范围、非目标、角色及权限已明确。
- [x] 规则、异常、结果未知时的处置和可量化 NFR 均有完整命名空间 ID、别名映射与 AC。
- [x] `qa` 前置可测性审查（`636b4f36`）与两轮独立 `cr`（`9497a967`、`0acc0fd6`）全部发现已于 `v1.3` 逐条落文修订。
- [x] `v1.3` 剩余 6 项 Spec P1 与 3 项 Standards 项已完成修订与脚本核验（0 断链、0 错列）。
- [x] 用户已于 2026-12-03 确认 `01-prd.md` `v1.3`（SHA-256 `929497755192571a8c1159f104cf23efad7726710c87d9f0ee1bab818e169642`）、三项业务边界口径及 AC，并授权直接进入隔离 worktree TDD 实施与 QA/CR 验收。

| 评审版本 | 关联版本基线 | 作者 | 评审人/角色与独立性 | 日期 | 结论 | 问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | 代码基线 `origin/main@3b713704` | `led` | `qa`（`636b4f36`，前置可测性审查，非正式 CR） | `2026-12-02` | `ChangesRequested` | `/tmp/opencode/ar001-gate1-qa-testability.md`（2 P0 + 5 P1 + 3 建议） | 未审批 |
| `v1.1` | 代码基线 `origin/main@3b713704`；正文 SHA-256 `c72d49fb4353ef85d6a06dad8da956b602d51365b0a91bd9fc4ed0f9c67e5b98` | `led` | `cr`（`9497a967`，`codex/gpt-6.2-sol`, `auto-review`，独立只读评审） | `2026-12-02` | `ChangesRequested` | `/tmp/opencode/ar001-gate1-cr-report.md`（8 项 Spec P1 + 4 项 Standards 建议） | 未审批 |
| `v1.2` | 代码基线 `origin/main@3b713704`；正文 SHA-256 `291d02b0201b82c6fadb0b8f20001744de2d84ec8048b78f00a6e76c589ba3e8` | `led` | `cr`（`0acc0fd6`，`codex/gpt-6.2-sol`, `auto-review`，独立增量复审） | `2026-12-02` | `ChangesRequested` | `/tmp/opencode/ar001-gate1-cr-v1.2-report.md`（`P1-01`/`P1-03`/`S-04` 闭环；余 6 项 Spec P1 与 3 项 Standards 建议待修） | 未审批 |
| `v1.3` | 代码基线 `origin/main@3b713704`；正文 SHA-256 `929497755192571a8c1159f104cf23efad7726710c87d9f0ee1bab818e169642` | `led` | 用户签字确认 + 脚本零断链核验 | `2026-12-03` | `Approved` | 已逐条修订 `P1-02`/`04`/`05`/`06`/`07`/`08` 及 `S-01`/`02`/`03`，用户已确认 v1.3 边界直接进入 TDD 编码 | `v1.3` / `929497755192571a8c1159f104cf23efad7726710c87d9f0ee1bab818e169642` |
