# 余光 V1 受控只读侧栏摘要消费契约（`paseo-assistant-lab` → 后续侧栏消费方）

> 本文档定义 `paseo-assistant-lab` 对外暴露的**受控只读摘要消费契约**，供后续在同一工作树串行接入 `paseo-multi-repo` 个人助理侧栏时直接消费。本阶段不修改 `paseo-multi-repo/`。

## 1. 实际宿主可达方式（主通道 + 只读快照降级通道）

### 通道 A（首选）：宿主插件 RPC（`assistant-lab.get-sidebar-summary`）
- **插件 ID**：`paseo-assistant-lab`
- **RPC 名称**：`assistant-lab.get-sidebar-summary`（定义于 `shared/contracts.ts` 的 `getSidebarSummaryRpc`）
- **消费方调用方式**：在 `paseo-multi-repo` 服务端经现有 `paseo-rpc-client`（与 `bots-rpc-client.ts` 同路径）调用：
  ```ts
  invokePluginRpc("paseo-assistant-lab", "assistant-lab.get-sidebar-summary", {
    hostId: currentHostId,   // 可选；若与插件当前权威 hostId 不一致，服务端返回 availability="host_mismatch"
    agentId: activeAgentId,  // 可选；缺省时返回当前绑定助手视图
  })
  ```
- **失联/未安装降级**：当宿主返回 `Plugin is not available: paseo-assistant-lab`、`Unknown RPC method`、连接超时或断连时，消费方严禁抛错阻断侧栏渲染，须降级为 `availability: "disconnected"`（或回落通道 B）。

### 通道 B（只读文件快照兜底）：隔离目录原子快照 `sidebar-summary.json`
- **文件路径解析**（见 `server/summary-publisher.ts` 的 `resolveSidebarSummaryFilePath`）：
  1. 环境变量 `PASEO_ASSISTANT_LAB_SUMMARY_FILE`
  2. `<PASEO_ASSISTANT_LAB_DATA_DIR>/sidebar-summary.json`
  3. 非主环境的 `<PASEO_HOME>/plugin-data/paseo-assistant-lab/sidebar-summary.json`
- **安全与隔离约束**：
  - 严格拒绝写入或读取用户主环境 `~/.paseo`（防止隔离实验污染主环境）。
  - 写入侧采用 `0o600` + `tmp -> rename` 原子落盘，严格限制 `<= 64KB`。
  - 读取侧参考 `readYuguangSidebarSummarySnapshot`（`lstatSync` + `O_NOFOLLOW` + `fstatSync` + 64KB 有界读取 + Zod 校验 + TTL 过期 `stale: true` 标记），文件缺失、符号链接、损坏、超限一律 fail-open 返回 `availability: "disconnected"`。

## 2. 摘要数据结构（`YuguangSidebarSummary`, `contractVersion: 1`）

```ts
{
  contractVersion: 1,
  pluginId: "paseo-assistant-lab",
  hostId: string,
  agentId: string | null,
  availability: "ready" | "disabled" | "unbound" | "host_mismatch" | "disconnected" | "empty",
  stale: boolean,
  isolatedOnly: true,
  replacesNativeTaskCounts: false,
  replacesApprovalCounts: false,
  listeningCountsAsHandled: false,
  updatedAt: string, // ISO-8601
  counts: {
    waitingDecision: number, // 等你决定（不含普通静默启发）
    inProgress: number,      // 正在办理（含等发布/等对方反馈/只读排查/本人办理）
    newDiscovery: number,    // 新发现（非紧急启发、样稿/简报，不计待办）
  },
  waitingDecision: SidebarSummaryItem[],
  inProgress: SidebarSummaryItem[],
  newDiscovery: SidebarSummaryItem[],
}
```

## 3. 语义不变量与安全护栏

1. **按事项严格去重**：同一 `matterId` 在三个分桶中最多出现 1 次（即使时间线存在 v1/v2 多张卡片，也不重复计数）。
2. **明确区分五类边界状态**：
   - `host_mismatch`：请求宿主与插件权威 `hostId` 不一致，列表强制清空，绝不跨宿主串显。
   - `disabled` / `unbound`：插件默认关闭或未绑定当前会话，列表清空。
   - `disconnected`：插件未安装/失联/快照缺失或损坏，fail-open 返回空桶并标记 `stale: true`。
   - `empty`：插件在线且已绑定，但当前无待展示事项。
   - `ready`：有效去重事项列表。
3. **禁止覆盖原生统计与混淆状态**：
   - `replacesNativeTaskCounts: false`、`replacesApprovalCounts: false`：侧栏只能作为独立附属区块展示，不得覆盖原任务流或审批计数。
   - `listeningCountsAsHandled: false`：监听/等发布/等反馈状态归入 `inProgress`，绝不视为已处理成功。
   - 普通启发（`gentle_insight`）归入 `newDiscovery`，不进入 `waitingDecision`（不计待办）。
4. **严格脱敏与身份隔离**：
   - 仅返回按当前绑定 `hostId + agentId + handlerKey` 过滤后的脱敏元数据（不含原始邮件正文、草稿、凭据、私有绝对路径或旧助手标识）。
