# 余光统一个人助理（`paseo-yuguang`）使用、契约、迁移与回退说明

## 1. 核心与接入边界

1. 独立核心拥有本地事项、备注、到期提醒和日常办理记录。默认数据目录为 `~/.yuguang`。单独运行只需 [core/](../server/core/README.md)。
2. Paseo 接入沿用个人助理主会话。一个入口接收每个事件。查询、工具、侧栏都从同一份事项投影读取。会话续办只能由宿主向原会话排队。没有独立的自动外发、审批、分工发送或跨会话委托。
3. 只有离线迁移工具会按明确指定的源目录读取旧版数据。运行时不依赖兄弟插件。自定义 PASEO_HOME 使用该目录下的 `plugin-data/paseo-yuguang/core`，独立命令传入对应的 `--home`。

## 2. 既有参考出处与相对原逻辑的增量说明

下表记录早期只读版本的设计来源。日常办理的接入与授权另见第六节。

| 逻辑域 | 参考出处（只读） | 相对原逻辑的核心增量与修复 |
| :--- | :--- | :--- |
| 个人助理准入与排他边界 | `W/paseo-multi-repo/client/sidebar/personal-assistant-model.ts`（只读参考） | 提炼纯服务端无 UI 的 `resolveAssistantIdentity`，统一 `(hostId, userScope, assistantId, engineId, authGeneration)` 作用域；引入可替换 `EngineRegistry`（默认 `hermes-acp`，可换其他引擎）；不自动猜普通会话。 |
| 公共文本脱敏与摘要契约 | `F/frozen/paseo-assistant-lab/server/summary-publisher.ts`、`docs/sidebar-summary-contract.md` | 取消跨插件文件直读与旧版双份状态合并，改为单一 `projectUnifiedMatters -> deriveReadOnlySummary` 派生；新增 `trustworthyZero` 与完整 6 类降级状态（`not_installed` / `unavailable` / `stale` / `version_mismatch` / `unauthorized` / `empty`）。 |
| Paseo 会话只读看护 | `F/frozen/paseo-assistant-lab/server/watch-service.ts`、`F/qa-core/report.md` | 仅保留只读会话/Hook 观察，彻底剔除旧版协调写盘与演示夹具；**修复旧 QA 缺陷**：① `W12-20`（后续 `agent.turn.after(completed)` 清除旧 `turn_error`）；② `W12-03`/`E-07`（Hook 状态与普通聊天计数按完整作用域键隔离）；③ `W12-08`（同时识别 `parentAgentId` 与 `handoffFromSessionId`）；④ 异步迟到回包在撤权/换助手后强制丢弃（对应 `W5-21R` 根因收敛）。 |

## 3. 锁定 SDK 能力与真实缺口说明（`@getpaseo/plugin@0.19.1`）

### 实际已接入的锁定 SDK 扩展点
- `server.registerSettings(yuguangSettings)`：宿主级可信配置（默认 `enabled: false`；支持声明 `engines` 兼容引擎与 `optionalSources` 版本化只读可选来源，冷启动 `read()` 不自动恢复读授权）。
- `server.addHook(...)`：`agent.open.before`、`agent.create.after`、`agent.turn.before`、`agent.turn.after`、`agent.permission.before`、`agent.permission.after`、`agent.close.after`、`agent.archive.after`。
- `defineAgentTool(...)`：在 `agent.open.before` 中，**仅**当打开的会话完整通过资格校验为 `bound`、非后台且交互式个人助理时，挂载绑定完整 `(hostId, userScope, assistantId, engineId, authGeneration)` 作用域的只读工具 `yuguang_query_matters`；旧工具实例跨代次或同 ID 重绑一律拒访。
- `server.handle(...)`：注册 8 个 RPC（`yuguang.get-state`、`yuguang.configure-binding`、`yuguang.switch-engine`、`yuguang.revoke-authorization`、`yuguang.sync-host-sessions`、`yuguang.query-matters`、`yuguang.get-readonly-summary`、`yuguang.list-sources`）与 1 个保持打开直至取消/释放/授权变更的长连接流式订阅（`yuguang.summary-stream`）。
- `paseo.hosts.list()`（可信 `self.serverId` 校验）、`paseo.agents.list(...)`（完整分页且超页/断游标显式报错）与 `paseo.workspaces.list(...)`（读取 `workspaceDirectory` 且缺失接口时显式降级）：内置 `paseo-session-watch` 来源的真实只读宿主数据通道。

### 明确记录的锁定 SDK 与宿主运行时边界（不伪造支持、不绕过门禁）
1. **已打开会话的工具挂载边界（`F01` / `R10` 已裁决方案 A，不改 Paseo 本体）**：
   - 绑定完成后，`yuguang.query-matters`、`yuguang.get-readonly-summary`、`yuguang.summary-stream` 等 RPC 查询与只读摘要**立即可用**；
   - Paseo 宿主仅在 `agent.open.before` 阶段挂载会话工具（`yuguang_query_matters`）。对于「先打开交互式会话、后首次绑定为个人助理」的场景，`yuguang.get-state` 的 `toolAttachmentStatus` 维持 `"pending_reopen"`（保持枚举向后兼容），**仅需用户在会话空闲时手动刷新一次当前 Agent** 即可触发真实 `agent.open.before` 挂载工具；若当前会话正处于忙碌/运行中，提示待当前任务结束后再手动刷新（插件**绝不自动中断**运行中会话、**绝不伪造**打开事件）；
   - 绑定与挂载生效后，后续的日常聊天、待办新增/变更与查询均**无需再次刷新**。
2. **可信宿主身份与撤权持久化边界（`F02`/`F05`）**：插件不接受 RPC 自证 `hostId` 或越域 `userScope`，强依赖 `paseo.hosts.list().self.serverId` 与宿主设置 `userScope`（缺可信宿主接口即 fail-closed 拒绝绑定）。此外，锁定 SDK `registerSettings` 仅提供只读 `read()` / `subscribe()` 而无插件侧写回设置 API，因此 `yuguang.revoke-authorization` 立即清空内存授权、停止宿主读取并返回 `requiresHostSettingsDisable: true`，单独启用设置不会恢复读授权。迁移后的身份恢复要求本机凭据和宿主身份匹配，撤权标记会阻止恢复。
3. **宿主运行时注入与离线无依赖边界（`DEP-01`–`DEP-03`）**：Paseo `0.22.4` 宿主在加载插件时自动注入 `@getpaseo/plugin`、`@getpaseo/plugin/server` 与 `zod`（可零 `node_modules` 启动），但脱离宿主直接跑 `npm run typecheck` / `npm test` 需在隔离环境安装依赖（且需留意编译锁定 SDK `0.19.1` 与宿主运行时 `0.22.4` 的次版本差异）。
4. **宿主插件工具权限策略提示（`A04`）**：Paseo `0.22.4` 宿主将插件挂载工具在策略层统一归类为 `workspace.write`；本插件 `yuguang_query_matters` 在实现上严格只读，接入更严只读策略时需以宿主版本演进为准。
5. **`@getpaseo/plugin@0.19.1` 其余限制**：`PluginSessionOpenRequest` 不含新版 `request.capabilities`；锁定 SDK 无插件间进程内服务注册表（跨插件只读消费走 `yuguang.get-readonly-summary` / `yuguang.summary-stream`）；`paseo.agents.list()` 不提供 git diff hunk 或发布流元信息，此类数据须由版本化可选来源适配提供。

## 4. 面向后续消费方与私有提供方的最小版本化契约

### 4.1 未来 `paseo-multi-repo` 只读侧栏消费契约（`PROJECTION_CONTRACT_VERSION = 1`）
- 调用入口：经 Paseo 宿主 RPC 调用插件 `paseo-yuguang` 的 `yuguang.get-readonly-summary`（或订阅 `yuguang.summary-stream`）。
- 消费守则：
  1. 校验 `contractVersion === 1`；不匹配或插件未安装/失联时降级显示不可用，绝不阻断原生侧栏渲染。
  2. 遵守 `replacesNativeTaskCounts === false` 与 `replacesApprovalCounts === false`，绝不覆盖原生任务流与审批计数。
  3. 只有当 `availability === "empty" && trustworthyZero === true` 时才可展示“当前无待办”；若 `trustworthyZero === false`，必须按 `availability` 与 `degradedReasons` 明确提示未知/降级状态。
- 离线契约样例：[docs/contracts/readonly-summary-v1.sample.json](./contracts/readonly-summary-v1.sample.json)。

### 4.2 未来私有/可选只读来源提供方契约（`SOURCE_CONTRACT_VERSION = 1`）
- 实现 `shared/source-contract.ts` 中的 `SourceAdapter` 接口，固定声明 `contractVersion: 1`，并在返回载荷中填写 `sourceId`、`contractVersion`、`status`、`observedAt` 与标准化 `observations`。
- 去重与状态推进必须提供稳定的 `(sourceId, matterId, actionKey, roundKey, sourceSeq)`，并将调用上下文传入的 `context.scope` 原样填入 `authDomain`。
- 离线契约样例：[docs/contracts/optional-source-v1.sample.json](./contracts/optional-source-v1.sample.json)。

## 5. 数据与权限

本地任务只在核心中保存一次。摘要只使用脱敏字段。宿主原生审批保持独立。日常开关是办理上限，不代表已经绑定，也不能替代逐次授权。旧实验通知、演示投递、旧分工发送、外部业务系统及其凭据均不迁移。

<a id="cutover"></a>
## 6. 切换与回退

1. 确认唯一、未归档、来自可信宿主的个人助理主会话。比较 `yuguang.get-state`、宿主设置与实际会话。缺少绑定、绑定歧义或已撤权时停止，禁止改用最近聊天或普通分支。
2. 在隔离宿主验证候选，保留旧插件目录、已核对的配置、办理记录和可恢复副本。等既有办理与续办队列结清。确认只有一个写入者。在切换窗口暂停旧办理，保留暂停前的配置与最后一致快照。
3. 按 [核心说明](../server/core/README.md) 从离线快照导入全新目标。身份文件只包含 version、hostId、userScope、assistantId、engineId。核对会话、冲突、决策键和续办记录逐字节一致，禁止补发任何状态不明的请求。导入后保留备份。不要把真实数据提交到仓库。
4. 核对类型检查和插件加载结果。确认已绑定、主机可信、作用域未变。用专门的会话核验办理与冲突，检查事项查询和侧栏摘要一致，确认无外发、无重复续办。在确认替代能力通过后停用 `paseo-assistant-lab`，保留旧安装和数据以便回退。重载后再核对实际运行插件及去重记录。
5. 回退时先关闭新版日常办理，冻结最新账本，复核在途请求。在尚未产生新办理时可恢复切换前快照。若有新处理，须先对账并保留新决策及续办键，未经复核不能用旧备份覆盖。恢复旧写入者前确保新版不再处理，保留独立本地事项与撤权记录。
