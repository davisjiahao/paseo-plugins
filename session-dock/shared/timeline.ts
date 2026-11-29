import { z } from "zod";

/** 插件在父会话时间线追加子 Agent 派发卡片时使用的 kind 与版本。 */
export const SUBAGENT_TASK_KIND = "subagent-task";
export const SUBAGENT_TASK_VERSION = 1;

/** 插件在父会话时间线追加子 Agent 结束汇报卡片时使用的 kind 与版本。 */
export const SUBAGENT_RESULT_KIND = "subagent-result";
export const SUBAGENT_RESULT_VERSION = 1;

/**
 * 子 Agent 派发卡片契约（服务端写入与客户端渲染共用）。
 */
export const subagentTaskDataSchema = z.object({
  childAgentId: z.string().min(1),
  title: z.string(),
  provider: z.string(),
  model: z.string().nullish(),
  // 思考强度（如 high / medium / low / xhigh / max），兼容历史无此字段的事件。
  thinkingOption: z.string().nullish(),
  createdAt: z.string(),
});

export type SubagentTaskData = z.infer<typeof subagentTaskDataSchema>;

/**
 * 子 Agent 结束汇报卡片契约（服务端写入与客户端渲染共用）。
 */
export const subagentResultDataSchema = z.object({
  childAgentId: z.string().min(1),
  title: z.string(),
  provider: z.string(),
  model: z.string().nullish(),
  // 思考强度与各分项 token 用量落盘，供汇报卡完整展示输入/输出/缓存命中率。
  thinkingOption: z.string().nullish(),
  status: z.enum(["completed", "failed"]),
  summary: z.string(),
  usedTokens: z.number().nonnegative().nullish(),
  inputTokens: z.number().nonnegative().nullish(),
  cachedInputTokens: z.number().nonnegative().nullish(),
  cacheWriteInputTokens: z.number().nonnegative().nullish(),
  outputTokens: z.number().nonnegative().nullish(),
  durationMs: z.number().nonnegative().nullish(),
  finishedAt: z.string(),
});

export type SubagentResultData = z.infer<typeof subagentResultDataSchema>;
