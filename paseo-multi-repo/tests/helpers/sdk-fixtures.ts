// 用安装的 SDK 类型约束有效回包，局部夹具补齐与断言无关的协议字段。
import type { PaseoAgent, PaseoAgentListResult } from "@getpaseo/client"; // Agent 快照及分页均取自真实 SDK
import type { FetchAgentTimelinePayload } from "@getpaseo/client/internal/daemon-client"; // 复用已安装 SDK 的时间线响应类型

export type SdkTimelineEntry = FetchAgentTimelinePayload["entries"][number]; // 分页和并发用例共用真实时间线条目

export function sdkAgent(agent: Pick<PaseoAgent, "id"> & Partial<PaseoAgent>): PaseoAgent { // 快照变化由 tsc 直接校验
  return { // 用可重用的合法默认值补齐必填项
    provider: "claude", model: "claude-sonnet-4", cwd: "/tmp/test", title: null, // 默认普通会话上下文
    status: "idle", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", lastUserMessageAt: null, // 提供可覆盖的时间与状态
    capabilities: { supportsStreaming: true, supportsSessionPersistence: true, supportsDynamicModes: true, supportsMcpServers: true, supportsReasoningStream: true, supportsToolInvocations: true }, // 对齐协议必填能力集
    currentModeId: null, availableModes: [], pendingPermissions: [], persistence: null, labels: {}, // 模拟未配置额外权限的会话
    ...agent, // 每个场景仅提供自己的变量
  }; // 返回完整 Agent 快照
} // 结束快照夹具

type AgentListEntry = PaseoAgentListResult["entries"][number]; // 锚定真实 SDK 外层嵌套条目

export function sdkAgentRow(agent: Parameters<typeof sdkAgent>[0], key: string, cwd: string): AgentListEntry { // 为分页夹具构造真实 { agent, project }
  return { // 外层字段与快照分开校验
    agent: sdkAgent({ cwd, ...agent }), // 由真实快照字段承载成员与 Git 目录
    project: { projectKey: key, projectName: key, checkout: { cwd, isGit: false, currentBranch: null, remoteUrl: null, worktreeRoot: null, isPaseoOwnedWorktree: false, mainRepoRoot: null } }, // 聚合目录不需要伪造 Git checkout
  }; // 返回 SDK 分页行
} // 结束分页条目夹具

export function sdkAgentPage(entries: AgentListEntry[], nextCursor: string | null): PaseoAgentListResult { // 校验分页协议完整性
  return { requestId: "req-sdk-agents", entries, pageInfo: { hasMore: nextCursor !== null, nextCursor, prevCursor: null } }; // 结束页用显式 null
} // 结束分页夹具
