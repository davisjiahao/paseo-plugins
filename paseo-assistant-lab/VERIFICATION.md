# 余光 P0 验收与首轮 CR 修订核验记录（`paseo-assistant-lab`）

> **口径声明**：本文件记录**修订版（R2 候选）**的真实核验结果。首版 5 项单测与独立 QA 在首版副本上的历史结果均**不计入**本修订版实测证据。

## 一、静态检查、单测与跨端审计（修订版实测）

- 工作树：隔离工作树（本机绝对路径已脱敏；插件相对路径 `paseo-assistant-lab`）
- 分支：`feat/paseo-assistant-lab-p0`（基线 `9ff996201c246ad5c014a55ee8fd2b2ff1c5e3ee`）
- `npm run typecheck`（`tsc --noEmit`）：**PASS**（exit 0）
- `npm test`（`node --import tsx --test tests/*.test.ts`）：**PASS（13/13，0 fail，0 skip）**
  - `tests/engine.test.ts`：11 项（基线 + `QA-KIND` 客户端注册/服务端写入双契约 + CR `#1`、`#2`、`#3`、`#4`、`#5`、`#6`、`#7`、`#8`、`#10`）
  - `tests/server-entry.test.ts`：2 项（CR `#5` 移除 `/ask` + CR `#9` 冷启动未就绪/握手就绪转换与主环境 `~/.paseo` 隔离守卫）
- `client/` RN 跨端零 DOM 审计（`index.client.tsx`、`client/matter-card.tsx`、`client/lab-controls.tsx`、`client/notification-focus.ts`）：**PASS（`CLEAN_NO_DOM_VIOLATIONS`，exit 0）**

## 二、真实隔离宿主（Paseo `0.22.4`）+ 真实隔离 Hermes ACP + 本地 mock OpenAI 实测

- 实测脚本与原始脱敏回执：本地隔离验证目录内 `isolated-host-probe.json`（本机绝对路径已脱敏，未入库）
- 隔离配置：空白 `mktemp -d` 根目录下独立 `HOME`、`HERMES_HOME`、`HERMES_PROFILE=paseo-lab-p0-verify`、`PASEO_HOME`、`PASEO_ASSISTANT_LAB_DATA_DIR`、`PASEO_ASSISTANT_LAB_HOST_ID=iso-verify-host`、`PASEO_ASSISTANT_LAB_EVENT_PORT`；`relay.enabled: false`，仅挂载 `paseo-assistant-lab`（无 GenUI）。
- 实测暴露并顺带修复的真实宿主缺陷：原 `ASSISTANT_LAB_CARD_KIND = "assistant-lab.matter-card"` 在真实 Paseo `0.22.4` 上触发 `agent.timeline.append.request` 校验报错（禁止 `.`），已修正为 `"assistant-lab-matter-card"` 并全绿通过。
- 实测关键断言结果（exit 0）：
  1. **冷启动未就绪**：`GET /health` 返回 `{ ok: true, paseoReady: false, enabled: false }`。
  2. **事件桥移除 `/ask`**：`POST /ask` 返回 HTTP `404`。
  3. **握手就绪转换**：客户端连接并发起一次插件 RPC 后，`GET /health` 转为 `{ paseoReady: true }`。
  4. **后台无感投递（无 GenUI）**：对新建隔离 Hermes ACP 会话（`provider: "hermes"`）通过回环桥投递 `v1` 成功（`status: "delivered"`, `timelineSeq: 1`, `notificationStatus: "sent"`），本地 mock OpenAI 收到请求数保持 **`0`**（零伪造用户消息/零触发模型回合）。
  5. **CR #1 确认追问（空闲态）**：经 `assistant-lab.ask-follow-up` 发送确认追问，返回 `status: "sent"`；真实隔离 Hermes ACP 将请求送达本地 mock OpenAI，报文含 `#42` 授权摘要（`turn1HasIssue42: true`），不含原始邮件人名与全文（`turn1HasLinXi: false`, `turn1HasRawMail: false`）。
  6. **CR #1 确认追问（忙碌态非打断排队）**：本地 mock OpenAI 慢速流式占用回合（`3500ms`），期间调用 `assistant-lab.ask-follow-up`，Paseo `0.22.4` 注入的宿主客户端通过官方 `features.nonAgentMessageQueue` 排队（无伪造 `sourceAgentId`，无 `interrupt`），实际在慢速回合开始 `3851ms` 后进入下一回合送达模型（`queuedNotInterrupted: true`, `queuedHasIssue42: true`, `queuedHasLinXi: false`, `queuedHasRawMail: false`）。
  7. **隔离进程退出与端口释放**：仅向本轮隔离 daemon PID 发送 `SIGTERM`，结束核验 `portsReleased: { llm: true, daemon: true, bridge: true }`，未触碰主 `~/.paseo`。

## 三、首轮 CR #1–#10 修前复现与修后验证汇总

| CR | 优先级 | 修前复现结论 | 修订要点 | 修订后验证层级与结果 |
| --- | --- | --- | --- | --- |
| QA-KIND | P0 | `ASSISTANT_LAB_CARD_KIND="assistant-lab.matter-card"` 含点；Paseo 0.22.4 客户端 `addTimelineRenderer` 抛错中止注册，服务端 `timeline.append` 报 400（时间线 0） | 最小改为 `"assistant-lab-matter-card"`（符合 `^[a-z][a-z0-9-]*$`），不误改 `assistant-lab.*` RPC 命名 | 客户端注册 + 服务端写入双契约单测 PASS + 真实 Paseo 0.22.4 `timeline.append` 实测 PASS（`seq=1`） |
| #1 | P0 | 原 `before-repro.json` 中 `cr1` 误报 `clientId` 构造错（保留原件不删）；已以有效隔离客户端补录 `cr1-queue-repro.json` 精确命中 `activeTurnBehavior "queue" needs an agent sender (sourceAgentId).` | 区分三层：**① 客户端安装包层（0.18.1）**拒绝无 `sourceAgentId` 的 `queue`，插件安全降级 `degraded_queue_unsupported`（禁伪造来源/禁 `interrupt`）；**② 宿主注入层（0.22.4）**注入自有客户端并启用 `v0.18.2+` 官方 `nonAgentMessageQueue`，清单升至 `>=0.18.2`；**③ 模型实收层**经隔离 Hermes ACP 实测空闲/忙碌排队；实机 UI 按钮点击留待 QA | 三层分层验真：0.18.1 精确目标错降级单测 PASS + 真实隔离 Paseo 0.22.4/Hermes ACP 空闲与忙碌排队模型实收 PASS；UI 点击待 QA |
| #2 | P1 | 延迟 `append` 并发重放触发 `appendCount=2`；在途 `dismiss` 会被 `followed_up` 覆盖并发通知 | 增 per-`dedupKey` 在途去重锁；`append` 返回后复核最新用户状态，`dismissed` 优先且不发通知 | 延迟 `append` 单测回归 PASS |
| #3 | P1 | 损坏 JSON 静默返回空状态；写盘失败前已替换内存状态 | 先原子写盘成功再更新内存；损坏/解析失败显式抛 `StoreCorruptionError`；`append` 后写盘失败登记 `unconfirmedDeliveries` 阻断盲重放并支持恢复后对账 | 损坏文件/只读目录写失败/未确认对账/重启单测回归 PASS |
| #4 | P1 | `/yuguang-bind` 与胶囊传不同 `hostId` 导致去重键分裂与双投 | 统一由服务端权威 `hostId` 决定绑定作用域，客户端两入口不再覆写分裂 `hostId` | 两入口交替绑定、重放去重与仅一次跟进单测 PASS |
| #5 | P1 | 回环桥暴露 `/ask`；停用态可发追问；在途发送返回可复活旧授权 | 移除回环桥 `/ask`；增 `bindingGeneration`/`authRevision`，发送前后双校验 `enabled`/绑定/代次/版本；失败或拒绝绝不恢复旧授权 | 停用/撤权/换助手在途竞态、旧卡阻断与回环 `/ask` 404 单测 PASS + 真实桥 404 实测 PASS |
| #6 | P1 | 无事项记录直接 `v1.9` 返回 `delivered`；乱序旧版本可覆盖回退 | 仅 `watching` 且 `evidenceVersion > latestEvidenceVersion` 才放行；无记录/未订阅拦截且乱序旧版本返回 `suppressed_stale_version` 不污染后续 | 无记录/未订阅/订阅/乱序旧版/后续新版单测 PASS |
| #7 | P1 | `|| matterId` 命中同事项 v1/v2 双卡；`card` 每次渲染重建致重复滚动 | `matchesFocusTarget` 严格校验 `hostId + agentId + cardId`；`useMemo` 稳定卡片；引入 `focusId` 一次性消费滚动 `tryConsumeScroll` | 同事项双卡互斥匹配与单次滚动消费单测 PASS |
| #8 | P1 | 换至 B 后状态泄露 `林溪` 与 `lastAskPromptPreview`，且不重放 v1 无法续办 | 严格按当前会话隔离状态并移除 `lastAskPromptPreview`；切换时提炼最小脱敏 `continuableMatters` 供 B 无需重放 v1 直接重新授权续办 | B 客户端响应零泄露断言 + B 模型实收零泄露续办单测 PASS |
| #9 | P1 | `README.md` 缺隔离变量/本地模型/监听与就绪判据；测试提前握手掩盖冷启动 503 | `/health` 返回 `paseoReady`；增主环境 `~/.paseo` 隔离守卫；重修 `README.md` 空白隔离全链路指引；测试覆盖冷启动 `false -> 503 -> true -> 200` | 冷启动单测 + 隔离守卫单测 PASS + 真实隔离 Paseo 0.22.4 冷启动/就绪实测 PASS |
| #10 | P2 | `v1` 后默认 `missing` 同 `matterId` 与版本被去重 | 分配独立默认 `DEFAULT_MISSING_EVIDENCE_MATTER_ID = "paperboat-missing-evidence-drill"` | `v1` 后串行 `missing` 无冲突及安全降级单测 PASS |

## 四、仍待后续独立 QA 完整无头浏览器验收的边界说明

- 本轮修订已完成静态检查、13 项全量单元/集成回归、RN 零 DOM 审计，以及真实隔离 Paseo `0.22.4` + 隔离 Hermes ACP + 本地 mock OpenAI 的冷启动/后台投卡/空闲追问/忙碌排队实测。
- 无头 Chromium UI 级视觉截图（主聊天输入框草稿/滚动条/选区保持、系统通知真实点击 DOM 联动、真实双 ACP Provider 端到端 UI 切换）按分工交由后续独立 QA 增量验收，不在本记录中冒充已测。
