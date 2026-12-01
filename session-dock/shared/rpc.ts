import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// 原因：定义前后端共用自动 Steer 状态信息 Schema；业务背景：CONTRACT-SD001-02/03 锁定字段（禁用旧 autoSteerStats）；影响范围：RPC 与客户端徽标展示。
export const AutoSteerInfoSchema = z.object({
  turnId: z.string().nullable(),
  count: z.number().int().min(0).max(2),
  maxPerTurn: z.number().int().min(1).max(2),
  lastSteerAt: z.string().nullable(),
  lastIssueKey: z.string().nullable(),
});

export type AutoSteerInfo = z.infer<typeof AutoSteerInfoSchema>;

// 原因：定义摘要 Review Finding 条目 Schema；业务背景：前端 ⚖AI 行展示；影响范围：DTO 与摘要输出映射。
export const ReviewFindingDtoSchema = z.object({
  issue: z.string(),
  severity: z.enum(["high", "medium", "low"]),
  fixed: z.boolean(),
});

// 原因：定义服务端返回给客户端的四态进度摘要 DTO Schema；业务背景：CONTRACT-SD001-02；影响范围：get-hud-state 与 refresh-summary。
export const SessionSummaryDtoSchema = z.object({
  goal: z.string().optional(),
  progressDone: z.string().optional(),
  progressCurrent: z.string().optional(),
  blocked: z.string().optional(),
  reviewFindings: z.array(ReviewFindingDtoSchema),
  runner: z.enum(["pi", "grok"]),
  model: z.string(),
  updatedAt: z.string(),
});

export type SessionSummaryDto = z.infer<typeof SessionSummaryDtoSchema>;

// 原因：定义子 Agent 聚合进度摘要与运行态 Schema；业务背景：主会话 get-hud-state 聚合返回各子任务摘要状态；影响范围：shared/rpc.ts、server/rpc.ts 与客户端阶段 B。
export const SubagentSummaryStateSchema = z.object({
  agentId: z.string(),
  summary: SessionSummaryDtoSchema.nullable(),
  summaryRunning: z.boolean(),
});

export type SubagentSummaryState = z.infer<typeof SubagentSummaryStateSchema>;

// 原因：定义单主会话远端 HUD 聚合状态 Schema（含可选子 Agent 摘要映射）；业务背景：CONTRACT-SD001-02 及子 Agent 监工聚合需求；影响范围：get-hud-state 与 refresh-summary。
export const SessionHudRemoteStateSchema = z.object({
  agentId: z.string(),
  summary: SessionSummaryDtoSchema.nullable(),
  summaryRunning: z.boolean(),
  autoSteer: AutoSteerInfoSchema,
  // 原因：新增可选 subagentSummaries 按子 Agent agentId 聚合摘要与运行态；业务背景：主会话统一获取各子任务摘要与运行态；影响范围：get-hud-state。
  subagentSummaries: z.record(z.string(), SubagentSummaryStateSchema).optional(),
});

export type SessionHudRemoteState = z.infer<typeof SessionHudRemoteStateSchema>;

// 原因：定义外部 CLI 摘要输出严格 Allowlist Schema 并强制 strip 剥离 code_version 等未列键；业务背景：CONTRACT-SD001-05；影响范围：summarizer.ts。
export const SummaryModelOutputSchema = z
  .object({
    goal: z.string().max(300).optional(),
    progress_done: z.string().max(400).optional(),
    progress_current: z.string().max(400).optional(),
    // 原因：允许小模型在无真实阻塞时按提示词要求直接输出 blocked: null；业务背景：配合假阻塞清洗消除「未观察到明确阻塞」类假红字；影响范围：SummaryModelOutputSchema。
    blocked: z.string().max(300).nullable().optional(),
    review_findings: z
      .array(
        z.object({
          issue: z.string().max(240),
          severity: z.enum(["high", "medium", "low"]),
          fixed: z.boolean(),
        }),
      )
      .max(8)
      .optional(),
  })
  .strip();

export type SummaryModelOutput = z.infer<typeof SummaryModelOutputSchema>;

// 原因：定义 CONTRACT-SD001-02 session-dock:get-hud-state 的入参及 discriminatedUnion 出参 Schema；业务背景：拉取摘要与自动 Steer 状态；影响范围：前后端 RPC。
export const GetHudStateInputSchema = z.object({
  agentId: z.string().min(1),
});

export const GetHudStateOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    code: z.literal("OK"),
    message: z.string(),
    state: SessionHudRemoteStateSchema,
  }),
  z.object({
    ok: z.literal(false),
    code: z.literal("INVALID_TARGET"),
    message: z.string(),
    state: z.null(),
  }),
]);

// 原因：@getpaseo/plugin defineRpc 运行时正则 RPC_NAME=/^[a-z][a-z0-9._-]*$/ 不允许冒号 `:`，故采用与 settings.js 一致的点号命名 session-dock.<method>；业务背景：确保宿主 RPC 注册与调用合法（需在汇报中同步提示 T3/T4 与文档对齐）；影响范围：三条 RPC 契约名称。
export const getHudStateRpc = defineRpc({
  name: "session-dock.get-hud-state",
  input: GetHudStateInputSchema,
  output: GetHudStateOutputSchema,
});

// 原因：定义 CONTRACT-SD001-03 session-dock:trigger-steer 的入参及 discriminatedUnion 出参 Schema；业务背景：所有手动 Steer 唯一服务端校验通道；影响范围：前后端 RPC。
export const TriggerSteerInputSchema = z.object({
  agentId: z.string().min(1),
  expectedTurnId: z.string().min(1),
  issueKey: z.string().min(1).optional(),
});

export const TriggerSteerOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    code: z.literal("OK"),
    message: z.string(),
    autoSteer: AutoSteerInfoSchema,
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      "INVALID_TARGET",
      "AGENT_NOT_RUNNING",
      "STALE_TURN",
      "PERMISSION_PENDING",
      "NO_ACTIVE_ISSUE",
      "SEND_FAILED",
    ]),
    message: z.string(),
    autoSteer: AutoSteerInfoSchema.optional(),
  }),
]);

// 原因：沿用点号命名满足 @getpaseo/plugin defineRpc 校验；业务背景：所有手动 Steer 唯一服务端校验通道；影响范围：前后端 RPC。
export const triggerSteerRpc = defineRpc({
  name: "session-dock.trigger-steer",
  input: TriggerSteerInputSchema,
  output: TriggerSteerOutputSchema,
});

// 原因：定义 CONTRACT-SD001-03 session-dock:refresh-summary 的入参及 discriminatedUnion 出参 Schema；业务背景：手动触发小模型进度摘要并含 30s 节流码；影响范围：前后端 RPC。
export const RefreshSummaryInputSchema = z.object({
  agentId: z.string().min(1),
});

export const RefreshSummaryOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    code: z.literal("OK"),
    message: z.string(),
    state: SessionHudRemoteStateSchema,
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(["INVALID_TARGET", "SUMMARY_DISABLED", "THROTTLED", "ALREADY_RUNNING"]),
    message: z.string(),
    retryAfterMs: z.number().int().nonnegative().optional(),
    state: SessionHudRemoteStateSchema.nullable(),
  }),
]);

// 原因：沿用点号命名满足 @getpaseo/plugin defineRpc 校验；业务背景：手动触发小模型进度摘要并含 30s 节流码；影响范围：前后端 RPC。
export const refreshSummaryRpc = defineRpc({
  name: "session-dock.refresh-summary",
  input: RefreshSummaryInputSchema,
  output: RefreshSummaryOutputSchema,
});

// 原因：定义单字段有限非负数值校验 Schema；业务背景：确保 RPC 传输的子 Agent Token 计数严格合法；影响范围：PersistedTokenUsageDtoSchema。
const FiniteNonNegativeTokenSchema = z
  .number()
  .nonnegative()
  .refine((value) => Number.isFinite(value), { message: "Token 数值必须为有限非负数" });

// 原因：定义服务端持久化子 Agent Token 用量只读 DTO Schema；业务背景：跨刷新/重启后供顶部派发卡兜底恢复完整 Token 明细；影响范围：session-dock.get-subagent-usage RPC。
export const PersistedTokenUsageDtoSchema = z.object({
  contextWindowUsedTokens: FiniteNonNegativeTokenSchema.optional(),
  inputTokens: FiniteNonNegativeTokenSchema.optional(),
  cachedInputTokens: FiniteNonNegativeTokenSchema.optional(),
  cacheWriteInputTokens: FiniteNonNegativeTokenSchema.optional(),
  outputTokens: FiniteNonNegativeTokenSchema.optional(),
});

// 原因：导出只读 RPC 返回的持久化 Token 用量类型；业务背景：前后端类型对齐；影响范围：shared/rpc 与 client/agent-store。
export type PersistedTokenUsageDto = z.infer<typeof PersistedTokenUsageDtoSchema>;

// 原因：定义只读查询单个子 Agent 持久化 Token 用量的入参 Schema；业务背景：支持归档派发卡按 childAgentId 兜底查盘；影响范围：session-dock.get-subagent-usage RPC。
export const GetSubagentUsageInputSchema = z.object({
  childAgentId: z.string().trim().min(1),
});

// 原因：定义只读查询单个子 Agent 持久化 Token 用量的 discriminatedUnion 出参 Schema；业务背景：遵循既有 RPC 契约风格区分正常命中/未命中与非法目标；影响范围：session-dock.get-subagent-usage RPC。
export const GetSubagentUsageOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    code: z.literal("OK"),
    childAgentId: z.string(),
    lastUsage: PersistedTokenUsageDtoSchema.nullable(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.literal("INVALID_TARGET"),
    message: z.string(),
    lastUsage: z.null(),
  }),
]);

// 原因：注册点号命名的只读 RPC 契约以满足 @getpaseo/plugin defineRpc 字符集要求；业务背景：跨刷新与虚拟列表下为顶部派发卡提供服务端持久化 Token 兜底查询；影响范围：前后端 RPC。
export const getSubagentUsageRpc = defineRpc({
  name: "session-dock.get-subagent-usage",
  input: GetSubagentUsageInputSchema,
  output: GetSubagentUsageOutputSchema,
});
