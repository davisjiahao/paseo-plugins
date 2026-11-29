import { z } from "zod";

/** 插件在旧主 Agent 时间线追加 Handoff 提示行时使用的 kind 与版本。 */
export const HANDOFF_NOTICE_KIND = "context-handoff-notice";
export const HANDOFF_NOTICE_VERSION = 1;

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
});

export type HandoffNoticeData = z.infer<typeof handoffNoticeDataSchema>;
