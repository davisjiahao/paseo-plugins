# Session Dock 顶栏主会话指标独立 QA

**验收 FAIL。** 真实 Chromium E2E 通过 6/7，560px 窄桌面 Token 未呈现可见省略。两次独立运行类型检查均通过，单测均通过 102/103，失败于 `summarizer` 孙进程回收用例。

## 版本与证据

- 工作区 `/Users/didi/paseo-plugins`，目标插件 `/Users/didi/paseo-plugins/session-dock`。
- 分支 `main`，Git HEAD `5ea2e712d279a07a2ad53893f05c432bcae6e17a`。受测版本包含工作区未提交改动。QA 前后比较 `client`、`shared`、`index.client.tsx` 与 `tests` 的 tracked diff，SHA-256 均为 `2cd55850dbc82d474f7b479e5a7320b9b16a27484f4a2cb7b0f18b809385399a`。
- 浏览器 Bundle SHA-256 `bd5ac0b2f0b701682d5cc17a741ffce61353a6c64de9df07e688537ff8927074`。实际包含的三份要求源码及其哈希记录在 [bundle-fingerprint.json](bundle-fingerprint.json)。
- E2E 运行 ID `01a230bb-0b1c-70c4-9224-5cd00abd99ad`。Chrome for Testing `145.0.7632.6` 无头，Node `24.22.3`，esbuild `0.28.2`，e2e `0.25.0`，`@e2e-dev/web` `0.17.0`，Playwright Core `1.65.1`。独立单测使用该工作区默认 Node `23.10.0`、npm `10.9.2`。
- [原始 E2E 日志](e2e.log)、[结构化运行报告](e2e-runner-report.json)、[首次完整 E2E 日志](e2e-first-complete.log)、[首次单测日志](unit-typecheck.log)、[复跑单测日志](unit-typecheck-retry.log)。两次早期 runner 配置问题分别涉及 CDP resolver 和 fixture 参数，已在可执行脚本中修正。配置日志保留为 `e2e-setup-first.log` 和 `e2e-setup-second.log`。

## 可原样复跑

先切到插件目录。两次完整单测都从这里运行。

```sh
cd /Users/didi/paseo-plugins/session-dock
npm run typecheck && npm test
```

浏览器验收使用独立目录中的固定版本依赖。首次准备依赖时保持 Node 版本符合 e2e 要求。当前宿主若已有这些依赖，可直接执行下方浏览器命令。插件工作区需要现有的 npm 依赖，其中 esbuild 来自当前依赖树。

```sh
cd /Users/didi/paseo-plugins/session-dock
export QA_RUNNER_DIR=/tmp/opencode/session-dock-e2e-runner
npm install --prefix "$QA_RUNNER_DIR" --no-audit --no-fund --save-exact e2e@0.25.0 @e2e-dev/web@0.17.0 playwright-core@1.65.1
```

```sh
cd /Users/didi/paseo-plugins/session-dock
/Users/didi/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node docs/e2e/main-header-metrics/run-e2e.mjs > docs/e2e/main-header-metrics/e2e.log 2>&1
```

默认浏览器是宿主安装的 `Google Chrome for Testing.app`。`QA_CHROME` 可指定同类独立的 Chromium 可执行文件，`QA_RUNNER_DIR` 可覆盖默认依赖目录。当前受测代码执行 E2E 的实际退出码为 `1`。脚本在退出时停止临时 HTTP 与 Chrome 进程，并重新绑定两个端口确认释放。末轮 HTTP `64195` 与 CDP `64249` 均通过重新绑定检查，随后用 `lsof` 确认两端口无监听。验收使用了 [入口脚本](run-e2e.mjs)、[e2e 配置](e2e.config.mjs)、[断言脚本](main-header.e2e.mjs) 和 [组件挂载夹具](fixture.mts)。

## 类型检查与单测

- 两轮 `npm run typecheck` 均 **PASS**，退出码 `0`。
- 两轮 `npm test` 均 **FAIL**，退出码 `1`。每轮 103 条中 102 通过、1 失败、0 跳过、0 取消。失败用例在 `tests/summarizer.test.ts:1780` 读取 `grandchild.pid` 时返回 `ENOENT`。未定位文件未生成的原因。
- 每条单测状态见下方附录。涉及回合计时、合并用量、顶栏 DOM、移动兼容与 `index.client.tsx` 生命周期接线的单测均通过。

## 真实浏览器用例

- **a · PASS · 1280×800 亮色运行中**。子元素依次为状态点、`会话状态`、`1 · 1 进行中` 和指标；运行样式类正确。实际等待 2013ms 后，`本轮 4m12s · 总 18m30s` 更新为 `本轮 4m14s · 总 18m32s`。仅注入 `contextWindowUsedTokens: 89000` 后 Store 保留原始入、出、缓存三项，顶栏显示 `ctx 89k · 入 88.8k · 出 164 · 缓存 98%`。两枚按钮均在操作区内且可命中，相关边界与溢出检测通过。
- **b · PASS · 1280×800 暗色转空闲**。样式切换为 `sd-main-elapsed-idle`，Token 明细保留。`本轮 4m15s · 总 18m33s` 在无关 `updatedAt` 推进 47 秒后变为 `本轮 4m15s · 总 19m20s`。末轮保持 `4m15s`，总耗时按当前 `updatedAt - createdAt` 口径更新。耗时文字和背景计算值分别为 `rgb(189, 201, 220)`、`rgb(25, 30, 39)`，对比度约 9.99:1，无透明异常。
- **c · PASS · 1280×800 零子 Agent**。DOM 无 `.sd-count-badge`、`.sd-list`，指标紧邻 `会话状态`，水平间隔 6px。顶栏和按钮几何断言通过。
- **d · FAIL · 560×800 窄桌面**。`2 告警`、`已自动纠偏 1/2`、三枚操作按钮均可见且互不重叠，几何未越界。顶栏 scrollWidth/clientWidth 为 536/536，标题为 329/329。指标区仅约 48.23px，耗时在截图中缩为 `本…`。Token 的边界宽度为 0px，scrollWidth/clientWidth 为 232/0，因此没有可见省略区。指标父级可命中，`title` 已实测包含完整本轮、总耗时及 Token 明细，Token 节点的 `title` 属性也完整。
- **e · PASS · 390×844 移动窄视口**。命中 `max-width: 430px`，指标跨行，卡片和顶栏的 scrollWidth/clientWidth 分别为 366/366、366/366。三枚按钮高度实测 44, 44, 44px，中心均可命中。Playwright 逐个实际点击，依次记录手动纠偏 issue key、刷新及收起，点击收起后卡片消失。
- **f1 · PASS · 纯 ctx**。存在 `ctx 82.4k` 和完整标题提示，耗时节点隐藏。
- **f2 · PASS · 无合法数据**。指标父节点以及耗时、Token 子节点均隐藏，真实浏览器未记录 JS 错误。

## 问题分级

- **P0** 无。
- **P1** 无。
- **P2 · 560px Token 压为零宽**。验收要求 Token 保留可见省略；实测指标容器和耗时仍可悬停，辅助操作不受影响。证据见 [560px DOM 与几何数据](d-narrow-alerts.json)、[截图](d-narrow-alerts.png)、[失败断言](main-header.e2e.mjs#L218)。
- **P2 · summarizer 单测失败**。两次同处返回 `ENOENT`，影响插件全量单测门禁。`tests/summarizer.test.ts` 与 `server/` 对比 HEAD 无改动。本次未验证干净 HEAD 的完整复现，根因与运行环境关联尚未确认。证据见 [复跑日志](unit-typecheck-retry.log)。

## 截图绝对路径

- [a-desktop-light-running.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/a-desktop-light-running.png)
- [b-desktop-dark-idle-metadata.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/b-desktop-dark-idle-metadata.png)
- [b-desktop-dark-idle.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/b-desktop-dark-idle.png)
- [c-desktop-zero-children.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/c-desktop-zero-children.png)
- [d-narrow-alerts.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/d-narrow-alerts.png)
- [e-mobile-alerts.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/e-mobile-alerts.png)
- [f1-context-only.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/f1-context-only.png)
- [f2-no-metrics.png](/Users/didi/paseo-plugins/session-dock/docs/e2e/main-header-metrics/f2-no-metrics.png)

## 覆盖边界与隔离

本地 HTTP fixture 将实际 `client/web.ts`、`client/agent-store.ts` 和经真实导入的 `shared/subagents.ts` 打成浏览器 ESM。真实 `syncSubagentDock` 挂载、生成卡片 DOM 并注入产品 CSS。夹具仅提供 Composer 插槽、两套主题、快照及点击回调。运行用例的真实秒跳由夹具每秒调用源码同步入口触发，浏览器实时计算时长。`index.client.tsx` 的宿主接线由现有生命周期单测覆盖，宿主自身定时器、Paseo daemon 通知链和活跃客户端热重载后的进程未纳入本次浏览器验收。Paseo daemon 未重启。

覆盖完整 tooltip 的 DOM 属性和 hover 命中点。Chrome 原生 tooltip 气泡未纳入 PNG 截图，RPC 纠偏、摘要后端和原生移动设备均在覆盖范围之外。QA 只在固定证据目录内新增文件，业务源码、既有单测和工作区数据保留原样。

## 附录 · 103 条单测逐项状态

<details>
<summary>展开独立复跑单测结果</summary>

- **PASS** · TrackedAgentStore stores full snapshots and notifies per-agentId subscribers cleanly
- **PASS** · fetchAgentSnapshotFromRef refreshes archived or cold-start snapshot and handles errors gracefully
- **PASS** · resolveSubagentTaskCardMeta merges live useAgent with tracked full snapshot and omits fake zeros
- **PASS** · resolveSubagentResultCardMeta prefers persisted fields and falls back to trackedAgent for legacy cards
- **PASS** · 归档 remove 后保留 lastKnownUsage 且派发卡仍展示 Token 明细与已归档状态，并支持多轮合并与 LRU 裁剪
- **PASS** · recordUsage 完成卡回填即时触发订阅更新、去重同值，且活跃实时 lastUsage 优先于旧缓存
- **PASS** · fetchPersistedUsageOnce 与 createPersistedUsageRpcFetcher 支持回填、并发去重与异常静默降级不重试风暴
- **PASS** · P1-2 回归：历史旧完成卡、迟到 RPC 回包与过期 ref 快照均不得覆盖较新实时或更新完成卡 Token
- **PASS** · P1-3 回归：流式仅更新 ctx 时，活跃派发卡保留已有 I/O 明细并展示最新 ctx
- **PASS** · P1-2 边界 1 回归：真实 useTrackedSubagent 链路下，延迟 ref.refresh 与 ref.current 旧快照均不得覆盖已有实时 Token
- **PASS** · P1-2 边界 2 回归：result-card -> ref -> 旧 result-card 顺序下不得降级来源或被旧完成卡覆盖
- **PASS** · TrackedAgentStore 追踪主会话回合计时与流式 Token 合并，并在 remove/clear/LRU 上限时正确清理避免泄漏
- **PASS** · TC-SD001-04: 自动 Steer 默认关闭、仅合格顶层主会话当前活跃回合高置信 looping 触发且禁调 reload() 与禁传 sourceAgentId
- **PASS** · TC-SD001-05 (1/2): 并发挂起占位、单回合 2 次上限、跨回合 300s 冷却与异步期间换回合放弃
- **PASS** · TC-SD001-05 (2/2): inflight 占位未回写即进程重载保守占配额、sent 重载跳过旧回合、明确拒绝 vs 结果未知超时
- **PASS** · CR P1-01: 阻塞状态读写期间换回合、新增待审批权限或关闭开关，自动与手动 Steer 均不调用 send()
- **PASS** · CR P1-02: SDK 断线错误 DAEMON_CONNECTION_LOST/Connection lost 保留配额与 300s 冷却；send 后回写 sent 抛错不误入拒绝回滚
- **PASS** · CR P1-02 (收口): SDK DAEMON_REQUEST_TIMEOUT 及未知错误保守归入 unknown_error、保留 inflight 配额与 300s 冷却
- **PASS** · 子 Agent 准入与手动 Steer 放行：自动 Steer 仍拒绝、权限等待拒绝、不合格父会话与 helper/background/internal 拒绝
- **PASS** · CR P1-3: 父会话 refresh 期间子会话变权限等待 / 切回合 / 归档 / 改挂父会话，手动 Steer 均拦截拒绝发送
- **PASS** · CR P1-2: 手动 Steer 对齐慢工具时间戳/观测起点、跨回合 Todo 漂移与 lastActivityAt stuck，并隔离旧回合失败
- **PASS** · TC-SD001-12: 唯一 .sd-card 零叠层、0 子 Agent 无 .sd-list、N/2 徽标隔离与手动 Steer 回调
- **PASS** · TC-SD001-15: 畸形 Timeline 条目与异常 HUD 触发外层 try-catch 降级且不影响 .sd-list 与后续恢复
- **PASS** · TC-SD001-21: 子 Agent 行内告警徽标、小模型摘要、主 HUD 汇总与行内 Steer 按钮条件
- **PASS** · CR P1-2: 仅 testStatus=failed 且无 liveIssues 时不渲染 Steer 按钮；多告警优先传 activeHighIssues[0].key
- **PASS** · CR P1-2 残留: hud.timelineItems 含旧回合重复失败且当前活跃回合 turn-new 无失败时不渲染 Steer 按钮，跨回合 todo_drift 仍可触发
- **PASS** · 顶栏 .sd-main-metrics 在有/无子 Agent 场景准确占位、区分运行/空闲态样式、保留完整 tooltip 且不挤压告警与操作按钮
- **PASS** · TC-SD001-01: toEpochMs 与 5 类 HUD 规则阈值、运行中子 Agent 抑停与无工具不报漂移
- **PASS** · TC-SD001-02: 4 模式打转检测（含 ACP name=other）与 30s/轮询豁免及兜底
- **PASS** · TC-SD001-03: 200 条固定 timeline 样本单次评估 p50 < 5ms
- **PASS** · CR P1-04: 重复失败告警与打转证据对含空格引号凭据与裸 token= 彻底脱敏
- **PASS** · CR P1-1 (1): 打开子会话或离开 Composer 卸载图标时按 owner 清理订阅与定时器，且不误清已接管新主会话
- **PASS** · CR P1-1 (2): Agent 列表 remove 与本地归档删除子 Agent 后立即同步监控槽释放订阅
- **PASS** · index.client 透传主会话耗时与合并后 Token 至顶栏 .sd-main-metrics，并在 remove 与 dispose 时清理回合计时状态
- **PASS** · isWebEnvironment 仅在 web 且存在 document/window 时返回 true，原生 ios/android 返回 false
- **PASS** · canNavigateToSubagent 与 navigateToSubagent 在原生端无宿主导航 API 时安全禁用，在有 API 或 Web 端正常导航
- **PASS** · DOCK_STYLES_CSS 保留桌面样式并在 @media (max-width: 430px) 下放开换行与 >=44px 触控区
- **PASS** · resolveTimelineCardActionMetrics 在 compact=true 时启用换行与 >=44px 触控区并保持桌面紧凑样式
- **PASS** · TC-SD001-07: redactSecrets 覆盖 sk-/Bearer/裸 token=/password=/Cookie/私钥
- **PASS** · TC-SD001-06: stripUnverifiedCommitSha 清洗自由文本未经核验的 commit SHA 且不误伤语义版本号
- **PASS** · TC-SD001-07: sanitizeSummaryInput 先全链路脱敏再按 8192 UTF-8 字节安全截断
- **PASS** · CR P1-04: redactSecrets 覆盖含空格引号凭据，stripUnverifiedCommitSha 清洗 Markdown 反引号短 SHA
- **PASS** · TC-SD001-10: 3 条注册 RPC handler 合法/非法/子 Agent/异步切回合拒绝与 refresh-summary 五分支全覆盖
- **PASS** · CR P1-01 & P1-05: 手动 trigger-steer 在阻塞读状态期间换回合/增权限必拒发；单会话摘要挂起不阻塞巡检他会话 Steer
- **PASS** · 主会话 getHudState 返回 subagentSummaries 且 Hook 与 15s 巡检仅对合格子 Agent 触发摘要（不触发自动 Steer）
- **PASS** · CR P1-2 & P1-3 RPC: trigger-steer 端到端对齐慢工具时间戳/跨回合 Todo/lastActivityAt stuck 且父刷新期间子变更拒绝发送
- **PASS** · session-dock.get-subagent-usage 只读 RPC 命中与未命中返回校验
- **PASS** · TC-SD001-10 (Contract): Settings 默认值、锁定边界与 resolveEffectiveSummaryModel
- **PASS** · TC-SD001-10 & CONTRACT-SD001-02/03/05: 3 条 RPC Schema 与 SummaryModelOutputSchema strip
- **PASS** · TC-SD001-08: 首次直接调用 updateState 无自锁完成幂等迁移并保留旧备份
- **PASS** · TC-SD001-08: 并发读写与目标已存在时不覆盖，autoSteerRecords 向后兼容持久化
- **PASS** · TC-SD001-08: 损坏 JSON 与无权限 EACCES 禁止盲覆写且恢复后可重试成功
- **PASS** · TC-SD001-08: 前置环境变量拦截、写入校验失败不归档及升级-回滚-再升级生命周期
- **PASS** · CR P1-06: JSON 语法合法但内部字段结构损坏时，旧路径迁移与新路径写入均保留原始字节不覆写
- **PASS** · DispatchedChildRecord.lastUsage 读写闭环、旧版无 lastUsage 兼容读取与损坏字段严格隔离
- **PASS** · filterSubagents matches parentAgentId or label and excludes archived/background/self
- **PASS** · getSubagentDockList sorts running/initializing/attention -> error -> idle, each by updatedAt desc
- **PASS** · formatContextTokens prefers contextWindowUsedTokens and falls back to input/cached/output sum
- **PASS** · helpers format model, display title, status tone, eligibility, and archive availability
- **PASS** · elapsedText and status+elapsed formatters produce compact duration and Chinese status labels
- **PASS** · getSubagentThinkingOption and formatModelWithThinking resolve effort priority and fallback
- **PASS** · getSubagentTokenDetails distinguishes separate vs inclusive cache accounting and omits missing fields
- **PASS** · updateAgentTurnTiming 与 getMainSessionTurnElapsedText 覆盖活跃推进、回退优先级、空闲冻结防漂移、冷启动与新回合重置
- **PASS** · getMainSessionMetrics 合并流式 ctx 更新保留 I/O 明细、回退纯 ctx、无用量隐藏并正确拼接单/双边耗时
- **PASS** · P1-4: 15s 巡检过滤非活跃与不合格会话，且 8 个活跃主/子 Agent 并发上限为 2
- **PASS** · TC-SD001-06: 模型解析、精确 pi/grok spawn argv、Grok 隔离清理与伪造 SHA/code_version 清洗
- **PASS** · TC-SD001-07 (1/2): 全链路脱敏、A/B 回合隔离、水位采样与单次延后重跑、runGeneration 取消与假进程超时回收
- **PASS** · TC-SD001-07 (2/2): 真实 Node 子进程忽略 SIGTERM 时触发 SIGTERM -> SIGKILL 强杀并完整退出回收后才释放锁
- **PASS** · CR P1-04 & P1-07: 摘要输入脱敏含空格引号凭据、清洗 DTO 反引号短 SHA，并兼容 grok structuredOutput+text
- **PASS** · CR P1-05: 单长回合工具进展跨多周期自动推进水位，且运行中手动刷新在零增量下放锁重跑 2 次
- **PASS** · 子 Agent 摘要准入：合格子 Agent 支持周期/手动摘要，不合格父会话及 helper/background/internal 被拒绝
- **PASS** · P1-4 (1/3): 8 个活跃主/子 Agent 同时触发摘要时受默认全局并发上限 2 约束并依次出队执行
- **PASS** · P1-4 (2/3): 同 Agent 排队期间多次触发合并为单次并保留高优先级原因，取消后清理排队占位
- **PASS** · P1-4 (3/3): idle 子 Agent 有 pendingActivity 不触发周期摘要，且 handleTurnEnded 按回合去重及无 turnId 退化节流
- **PASS** · CR P1-4 残留: 同一 Agent 依次完成 turn-A、turn-B 结束摘要后乱序重投 turn-A 与重复投递 turn-B 均跳过，不覆盖 turn-B 摘要
- **PASS** · 故障修复 (1/2): 连续超时/失败触发 1m->10m 指数退避，退避期拦截自动重跑，手动刷新按节流放行并成功清零
- **FAIL** · 故障修复 (2/2): 非 Windows 进程组强杀回退、close 挂死兜底释放并发槽与 Grok 清理及真实孙子进程回收
- **PASS** · shared/timeline schemas validate subagent-task and subagent-result payloads
- **PASS** · agent.create.after appends subagent-task once per childAgentId with 0700/0600 state persistence
- **PASS** · agent.create.after skips background, insight, [Handoff writer], and root agents
- **PASS** · agent.create.after skips main lead/handoff sessions while keeping [Handoff] [rd], unprefixed subagent handoffs, refreshed titles, and normal subagents
- **PASS** · agent.turn.after appends redacted & truncated subagent-result and deduplicates by childAgentId:turnId
- **PASS** · agent.turn.after filters /compact turns, non-subagents, and reports failed turns
- **PASS** · web dock mounts per parentAgentId and unmounts independently for Atrium multi-pane
- **PASS** · wide screen aligns dock to centered LCA composer card rather than full-width wrapper
- **PASS** · pinPillFirstInComposerTrack marks OurPill in ScrollView TrackRow without mutating TrackRow order
- **PASS** · handleAgentTurnAfter 与 handleAgentArchiveAfter 持久化子 Agent lastUsage 至 dispatchedChildren
- **PASS** · P1-1 回归：主控交接首轮完成与未登记会话归档绝不写入 dispatchedChildren，已登记子会话正常更新并保留元数据
- **PASS** · TC-SD001-14 (1/3): 同 (turnId, callId) 合并去重、无效时间戳容错与 5s 定时 <= 6s 呈现慢工具告警
- **PASS** · TC-SD001-14 (2/3): replacement 清空旧代次与缓冲仅叠加新 epoch；subscription_restored 叠加缓冲且终态不被滞后 running 倒退
- **PASS** · TC-SD001-14 (3/3): A 切 B 丢弃 agent-A 迟到成功/失败回包，旧回合 autoSteer 计数隔离且 RPC 通道唯一
- **PASS** · CR P1-03: 回合 A 切 B 不滞留旧 turnId、初始 null 不压流，且 replacement 清 pending 并丢弃旧 subGen 迟到回包
- **PASS** · CR P1-03 (收口): 初始空元数据启动并流式进入回合 B 后，迟到未结束旧回合 A 快照不得覆盖 B
- **PASS** · TC-SD001-20 (1/2): 子 Agent 规则命中(停滞/重复失败/打转/5s定时重算)与触发子 Agent trigger-steer
- **PASS** · TC-SD001-20 (2/2): 子 Agent 结束释放订阅保留结果，切换主会话清空且丢弃旧子订阅迟到回包
- **PASS** · CR P1-1 (3): 子槽收到权威 turn_completed 时先释放订阅并保留最后一次 stuck 评估结果
- **PASS** · CR P1-1/P2 (4): 子槽停/重启后 triggerSteer 迟到回包被代次守卫丢弃且主摘要刷新保留 subagentSummaries
- **PASS** · CR P1-1 残留: 子槽 turn_completed(A) 后列表仍携带旧 running/A 快照不得二次订阅，idle 保留末次 stuck，新回合 B 正常重启订阅
- **PASS** · CR P1-2 残留: 子槽旧回合 turn-old 两次失败、当前活跃回合 turn-new 无失败时不生成 repeat_fail，跨回合 todo 漂移仍检出
- **PASS** · TC-SD001-13 (1/3): 空闲恒显胶囊、四展开条件各自为真与 pending/in_progress Todo 展开
- **PASS** · TC-SD001-13 (2/3): 点击空闲胶囊展开跨 tick 保持展开，多告警 A+B 折叠后刷新/重算不抖动弹开，新告警 C 破窗
- **PASS** · TC-SD001-13 (3/3): dismissedIssueKeys 去重上限 16 键与坏 JSON/配额异常容错
- **PASS** · TC-SD001-22: 子 Agent 会话不显示 Dock/胶囊，子 Agent 告警触发主卡片展开与汇总

</details>
