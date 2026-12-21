import { z } from "zod";

/** 插件在旧主 Agent 时间线追加 Handoff 提示行时使用的 kind 与版本。 */
export const HANDOFF_NOTICE_KIND = "context-handoff-notice";
export const HANDOFF_NOTICE_VERSION = 1;

/** 消息级「从此节点 Handoff」动作卡时间线条目 kind 与版本。 */
export const MESSAGE_HANDOFF_ACTION_KIND = "context-handoff-message-action";
export const MESSAGE_HANDOFF_ACTION_VERSION = 1;

/** 额度触顶恢复卡片时间线条目 kind 与版本。 */
export const USAGE_LIMIT_NOTICE_KIND = "context-handoff-usage-limit";
export const USAGE_LIMIT_NOTICE_VERSION = 1;

/** 原会话原地自动交接状态卡片（就绪/完成/未确认/失败）时间线条目 kind 与版本。 */
export const IN_PLACE_HANDOFF_NOTICE_KIND = "context-handoff-in-place-notice";
export const IN_PLACE_HANDOFF_NOTICE_VERSION = 1;

/** 主会话静默新建交接时粘贴到新会话时间线的「上一轮回复」卡片 kind、版本与安全字节上限（预留充足余量远低于 Paseo 64KB 硬上限）。 */
export const HANDOFF_PREVIOUS_REPLY_KIND = "context-handoff-previous-reply";
export const HANDOFF_PREVIOUS_REPLY_VERSION = 1;
export const HANDOFF_PREVIOUS_REPLY_MAX_BYTES = 44 * 1024;
/** 上一轮回复卡片 JSON 序列化后的 UTF-8 硬上限（56KB，严格低于 Paseo 64KB 硬上限并为外层时间线 envelope 预留 8KB 余量）。 */
export const HANDOFF_PREVIOUS_REPLY_MAX_JSON_BYTES = 56 * 1024;

/**
 * 写入旧主 Agent 时间线的数据载荷契约，服务端写入与客户端渲染共用。
 */
export const handoffNoticeDataSchema = z.object({
  sourceAgentId: z.string(),
  targetAgentId: z.string(),
  targetProviderModel: z.string(),
  usedTokens: z.number(),
  handoffFilePath: z.string(),
  archivedOld: z.boolean(),
  createdAt: z.string(),
  /** 通知方向：outgoing（旧会话指向新会话）或 incoming（接力会话指向旧会话）；业务背景：支持双向时间线跳转且兼容既有 v1 数据；影响范围：时间线通知写入与渲染。 */
  direction: z.enum(["outgoing", "incoming"]).optional(),
  /** 上一会话标题（脱敏后），供接力会话反向通知行展示；影响范围：timeline-notice 反向渲染。 */
  sourceTitle: z.string().optional(),
  /** 生效的归档延迟分钟数（0=立即，>0=延迟分钟，-1=不自动归档）；影响范围：timeline-notice 归档状态提示。 */
  archiveDelayMinutes: z.number().int().optional(),
  /** 是否处于主会话静默新建就绪态（不自动续跑，等待用户输入或点击「立即自动继续」）；兼容既有 v1 数据。 */
  silentReady: z.boolean().optional(),
});

export type HandoffNoticeData = z.infer<typeof handoffNoticeDataSchema>;

/** 消息级「从此节点 Handoff」动作卡数据载荷（由服务端在正常完成回合后通过 session.timeline.append 写入）。 */
export const messageHandoffActionDataSchema = z.object({
  sourceAgentId: z.string().min(1),
  upToSeq: z.number().int().nonnegative(),
  turnId: z.string().min(1),
  preview: z.string().optional(),
});

export type MessageHandoffActionData = z.infer<typeof messageHandoffActionDataSchema>;

/** 额度触顶恢复卡片数据载荷（由服务端在检测到 usage_limit 时通过 timeline.append 写入）。 */
export const usageLimitNoticeDataSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  model: z.string().nullable().optional(),
  usedTokens: z.number().nonnegative(),
  reason: z.string(),
  controlCenterAvailable: z.boolean(),
  createdAt: z.string(),
});

export type UsageLimitNoticeData = z.infer<typeof usageLimitNoticeDataSchema>;

/** 原会话原地自动交接状态卡片数据载荷（由服务端写入原会话时间线，不归档原会话）。 */
export const inPlaceHandoffNoticeDataSchema = z.object({
  agentId: z.string(),
  role: z.enum(["main", "subagent"]),
  strategy: z.enum(["auto", "in-place"]),
  mode: z.enum(["native_switch", "compact_resume", "none"]),
  status: z.enum(["ready", "completed", "unconfirmed", "failed"]),
  targetProviderModel: z.string(),
  usedTokens: z.number().nonnegative(),
  postCompactTokens: z.number().nonnegative().optional(),
  handoffFilePath: z.string(),
  reason: z.string(),
  createdAt: z.string(),
});

export type InPlaceHandoffNoticeData = z.infer<typeof inPlaceHandoffNoticeDataSchema>;

/** 新会话时间线「上一轮回复（承接自原会话）」Markdown 卡片载荷契约（replyText 已脱敏且 <= 44KB UTF-8）。 */
export const handoffPreviousReplyDataSchema = z.object({
  sourceAgentId: z.string(),
  sourceTitle: z.string().optional(),
  replyText: z.string(),
  replyTimestamp: z.string().optional(),
  truncated: z.boolean(),
  fullTranscriptPath: z.string().nullable().optional(),
  createdAt: z.string(),
});

export type HandoffPreviousReplyData = z.infer<typeof handoffPreviousReplyDataSchema>;

/** 自动/手动 Handoff 与 Context Route 注入 Prompt 折叠/隐藏时间线条目 kind、版本与安全上限（低于 Paseo 64 KiB 限制，正常 4KB 完整保留）。 */
export const HANDOFF_PROMPT_KIND = "context-handoff-prompt";
export const HANDOFF_PROMPT_VERSION = 1;
export const HANDOFF_PROMPT_MAX_RAW_BYTES = 48 * 1024;

export const handoffPromptVariantSchema = z.enum([
  "in_place",
  "in_place_merged",
  "in_place_hook_merged",
  "new_session",
  "manual_handoff",
  "context_route",
  "context_route_fallback",
]);
export type HandoffPromptVariant = z.infer<typeof handoffPromptVariantSchema>;

/** 自动 Handoff / Context Route 折叠条时间线载荷契约（纯 JSON 兼容，transformer 与 renderer 共用）。 */
export const handoffPromptDataSchema = z.object({
  variant: handoffPromptVariantSchema,
  rolePrefix: z.string().optional(),
  byteLength: z.number().int().nonnegative(),
  handoffFilePath: z.string().optional(),
  routeFrom: z.string().optional(),
  routeTo: z.string().optional(),
  userNextMessage: z.string().optional(),
  rawText: z.string(),
});

export type HandoffPromptData = z.infer<typeof handoffPromptDataSchema>;

/** AGY PreInvocation Hook 拦截空回合误报告警时间线条目 kind 与版本。 */
export const HOOK_EMPTY_TURN_NOTICE_KIND = "context-handoff-hook-empty-turn-notice";
export const HOOK_EMPTY_TURN_NOTICE_VERSION = 1;

/** AGY（better-paseo-antigravity）PreInvocation Hook 终止空回合时发出的精确告警文案（单一事实源，供服务端与客户端共享）。 */
export const AGY_EMPTY_TURN_WARNING_MESSAGE =
  "Turn ended without returning text or tool results. Check the official CLI for errors; the message was not resent.";

/** AGY Hook 空回合误报过滤后的 notification 载荷契约（匹配抑制时返回 null，否则原样渲染告警）。 */
export const hookEmptyTurnNoticeDataSchema = z.object({
  level: z.enum(["info", "warning", "error"]),
  message: z.string(),
});

export type HookEmptyTurnNoticeData = z.infer<typeof hookEmptyTurnNoticeDataSchema>;
