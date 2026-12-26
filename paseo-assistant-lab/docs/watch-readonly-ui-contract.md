# YG-WATCH-01 并行会话看护只读消费契约与分工接线说明

> 适用范围：仅定义 `paseo-assistant-lab` 向后续侧栏/任务流/全部会话消费方（如 `paseo-multi-repo`）提供的**受控只读消费契约**与 **SDK 0.18.1 顶部页签缺口等效方案**。
> 遵守 `ASSIST-SCOPE-01`：本增量**不修改** `paseo-multi-repo/` 任何文件；未展示的新 UI 区域仅交付脱敏原位稿（`X/rd/watch-ui-in-situ-mockup.html`），待主控展示确认后再由路由原作者原线一次接入。

## 1. 本地锁定 SDK 能力与顶部页签缺口核查（`@getpaseo/plugin@0.18.1`）

| 能力 | 实测结论 | 依据 | 处理策略 |
| :--- | :--- | :--- | :--- |
| 原生受控生命周期事件 | **支持** | `dist/server/lifecycle.d.ts` L163-254（`agent.open/create/turn/permission/close/archive`） | 已在 `index.server.ts` 接入 `server.addHook`，默认关闭，显式授权开启后标记 `ingestOrigin: "sdk_hook"`。 |
| 原生受控快照读取 | **支持** | `@getpaseo/client/dist/index.d.ts` L156-168, L366-378（`agents.list` / `workspaces.list`） | 已通过 `assistant-lab.watch.sync-host-snapshot` RPC 接入，标记 `ingestOrigin: "sdk_snapshot"`。 |
| 原生时间线卡片 | **支持** | `dist/client/contracts.d.ts` L230, L302-317（`addTimelineRenderer`） | 已注册 `assistant-lab-watch-card` v1（零 GenUI 依赖、纯 RN 跨端零 DOM）。 |
| 原会话导航 `openAgent` | **部分支持** | `PluginNavigableHostProps` 仅存在于 Screen/Settings/Notification；`PluginTimelineItemProps`（L302）未暴露 `navigation` | 客户端通过 `WatchNavigationBridge` 在支持入口直跳；纯时间线卡片无原生 `navigation` 时明确提示缺口与目标会话 ID，不伪造跳转。 |
| 顶部会话页签扩展（短标题/状态标志/悬停及键盘聚焦提示） | **不支持（SDK 缺口）** | `dist/client/contracts.d.ts` L147-153, L207-238（无原生顶部会话页签扩展 API） | 不改宿主、不伪造扩展；由本契约在**侧栏会话行**、**全部会话**与**任务流**承接同等信息（稳定短标题 + 独立动态阶段标志 + 悬停/聚焦摘要），并如实记录差距。 |

## 2. 受控只读消费通道（严禁覆盖原生任务/审批统计）

- **主通道（插件 RPC）**：
  - 拉取只读快照：`assistant-lab.watch.get-state`（返回 `WatchPublicState`）
  - 实时订阅：`assistant-lab.watch.state-stream`
- **隔离状态与降级语义**：
  - `auth.enabled === false`：默认停用，消费方渲染空态/关闭态，不得展示残留历史。
  - 宿主 RPC 不可用/断连/超时：fail-open 展示“连接受限/状态未刷新”，不得阻塞原侧栏与仓库树渲染。
  - **独立展示边界**：并行会话看护的「待定分工 / 新风险 / 其余变化」仅作为独立附属信息展示，**严禁覆盖** `paseo-multi-repo` 原生任务流计数或审批计数；「监听/等上游/已确认分工」绝不计入「已完成/已验收」。

## 3. 各未展示区域只读字段映射（供后续路由原作者原线接入）

1. **个人助理侧栏摘要（两种视图共用）**：
   - 消费 `briefing.needsDecisionConflicts.length`（待你定分工）、`briefing.newRiskOrBlockerMatters.length`（新风险/阻塞）、`briefing.watermarkKind`（`first_view_no_prior_watermark` | `since_last_view`）。
   - 首屏折叠常规变化，不挤走仓库树，窄窗（≤295px）单行截断。
2. **侧栏会话行 & 全部会话（顶部页签缺口等效承接）**：
   - 按 `hostId + sessionId` 匹配 `briefing.allMatters`：
   - 短标题固定展示 `matter.shortTitle`（手动命名优先，不随进展文案抖动）；
   - 状态标志独立展示 `matter.stage` / `matter.stageLabel`（`parentIdleChildRunning` 标明子任务执行中，`unknown_stale` 标明过期/失联）；
   - 悬停/键盘聚焦提示展示 `goal`、`blocker`、`waitingOn`、`nextStep`、`originalTitle` 与 `updatedAt`。
3. **任务流细节视图**：
   - 展示 `completedSummary`、`evidenceItems`（标明来源 `sdk_hook` / `sdk_snapshot` / `isolated_fixture`）、`titleHistory` 与「回到原会话」动作（调用消费方自身 `navigation.openAgent`）。

## 4. 与原位高保真稿的对照

- 脱敏原位高保真预览稿位于隔离证据目录：`X/rd/watch-ui-in-situ-mockup.html`（含深色 295px 侧栏、全部会话行、任务流细节及窄屏对照，未合入任何代码）。
- 仅在主控向用户展示预览并批准后，由 `ASSIST-SCOPE-01` 路由原作者在原线一次性接入 `paseo-multi-repo`。
