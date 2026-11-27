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
});

export type HandoffNoticeData = z.infer<typeof handoffNoticeDataSchema>;
