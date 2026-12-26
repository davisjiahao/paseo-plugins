# 余光统一个人助理（`paseo-yuguang`）使用、契约、迁移与回退说明

## 1. 定位与本轮边界

本包为余光统一个人助理重构的首批**公开独立只读核心插件**，遵守以下红线：

1. **单一身份与会话入口**：复用现有个人助理主会话，不改版 UI、不新增独立主页、不复制侧栏、不开第二套配置、不新建平行 Bot。
2. **仅本地只读**：本轮不执行真实主动投递（不调用 `timeline.append` / `notifications.send`）、不执行自动办理/外发/沙箱写盘/长期委托动作链。
3. **严格公开解耦**：不依赖同仓兄弟目录（不 import `paseo-multi-repo` 等）、不读写其他插件内部文件、不含公司域名/个人绝对路径/账号/企业私有逻辑。

## 2. 既有参考出处与相对原逻辑的增量说明

本包未全量移植旧版实验代码，也未继承或绕过旧版审批；仅提炼通用、无副作用、可测的身份/事项/只读摘要逻辑，并修复了历史独立 QA 与评审暴露的关键缺陷：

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
2. **可信宿主身份与撤权持久化边界（`F02`/`F05`）**：插件不接受 RPC 自证 `hostId` 或越域 `userScope`，强依赖 `paseo.hosts.list().self.serverId` 与宿主设置 `userScope`（缺可信宿主接口即 fail-closed 拒绝绑定）。此外，锁定 SDK `registerSettings` 仅提供只读 `read()` / `subscribe()` 而无插件侧写回设置 API，因此 `yuguang.revoke-authorization` 立即清空内存授权、停止宿主读取并返回 `requiresHostSettingsDisable: true`，同时插件在冷启动 `settings.read()` 绝不自动恢复读授权（撤权后重启仍保持未授权，直至宿主侧显式重授或停用配置）。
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

## 5. 本轮明确未接线项（不把待接入说成完成）

1. **`paseo-multi-repo` 侧栏接线**：本轮严禁修改 `paseo-multi-repo/`，只读摘要消费接线留待后续独立阶段由主会话统筹。
2. **私有/企业数据源适配**：企业 IM、工单、邮件、发布流等私有来源不在公开包中实现，留待后续私有适配包按 `SourceAdapter v1` 接入。
3. **真实主动投递与通知**：本轮仅本地只读，不接入 `timeline.append` 卡片投递与 `server.notifications.send`。
4. **动作执行与授权办理链**：任何写操作、代发、审批、自动办理均不在本轮范围内。
5. **持久化落盘配置迁移**：本轮核心状态以宿主 `registerSettings` 与运行时只读缓存为主，不含旧实验盘文件自动迁移。

## 6. 迁移与回退步骤

### 从旧版实验插件迁移（人工分阶段）
1. 停用旧版实验插件（确保不会并行投递卡片或持有旧权限），核对原生个人助理主会话在 `paseo-multi-repo` 中的绑定状态。
2. 待主会话批准并完成审核后，安装 `paseo-yuguang` 并保持默认 `enabled: false`。
3. 显式调用 `yuguang.configure-binding` 绑定目标个人助理会话，验证 `yuguang.query-matters` 与 `yuguang.get-readonly-summary` 一致。

### 回退方案（零残留）
1. 调用 `yuguang.revoke-authorization`（立即停用并清空全部内存作用域缓存与授权代次）。
2. 在宿主停用或卸载 `paseo-yuguang` 插件即可完全回退；本插件不改写宿主会话元数据、不修改其他插件文件、不在日常目录留存业务待办文件。
