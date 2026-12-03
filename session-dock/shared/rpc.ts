import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// 原因：锁定客户端结构化 requestId 与服务端代次正则及最大时钟超前阈值；业务背景：DEC-MOB001-session-dock-04 / SP-01 消除 UUIDv4 与时钟绕过重放；影响范围：shared/rpc、server/state、server/auto-steer。
export const LEDGER_EPOCH_RE = /^ep_[0-9a-f]{8,}$/;
export const STRUCTURED_REQUEST_ID_RE = /^steer_(ep_[0-9a-f]{8,})_([1-9]\d{12,})_([0-9a-f]{8,})$/;
export const MAX_CLIENT_CLOCK_SKEW_MS = 5_000;
export const MANUAL_STEER_LEDGER_VERSION = 1;
export const MANUAL_STEER_LEDGER_MAX_ENTRIES = 64;

// 原因：定义手动 Steer 账本四态枚举；业务背景：区分发前预占、唯一可解锁发前拒绝、成功发送与发后未知态；影响范围：TriggerSteerOutputSchema 与 GetSteerRequestStatusOutputSchema。
export const SteerRequestStatusSchema = z.enum([
  "reserved_pre_send",
  "rejected_pre_send",
  "sent",
  "unknown_after_send",
]);

export type SteerRequestStatus = z.infer<typeof SteerRequestStatusSchema>;

// 原因：定义前后端共用自动 Steer 状态信息 Schema；业务背景：CONTRACT-SD001-02/03 锁定字段（禁用旧 autoSteerStats）；影响范围：RPC 与客户端徽标展示。
export const AutoSteerInfoSchema = z.object({
  turnId: z.string().nullable(),
  count: z.number().int().min(0).max(2),
  maxPerTurn: z.number().int().min(1).max(2),
  lastSteerAt: z.string().nullable(),
  lastIssueKey: z.string().nullable(),
});

export type AutoSteerInfo = z.infer<typeof AutoSteerInfoSchema>;

// 原因：定义手动 Steer 账本单条记录只读 DTO Schema；业务背景：支撑 get-hud-state recentSteerRequests 与 get-steer-request-status 回查；影响范围：shared/rpc、server/state、server/rpc。
export const SteerRequestRecordDtoSchema = z.object({
  requestId: z.string(),
  hostId: z.string(),
  agentId: z.string(),
  parentAgentId: z.string().nullable(),
  expectedTurnId: z.string(),
  issueKey: z.string().nullable(),
  payloadHash: z.string(),
  status: SteerRequestStatusSchema,
  code: z.string(),
  message: z.string(),
  executed: z.boolean().nullable(),
  autoSteer: AutoSteerInfoSchema,
  createdAtMs: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export type SteerRequestRecordDto = z.infer<typeof SteerRequestRecordDtoSchema>;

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

// 原因：定义单主会话远端 HUD 聚合状态 Schema（含可选子 Agent 摘要映射与 Steer 账本元数据）；业务背景：CONTRACT-SD001-02 及 CONTRACT-MOB001-session-dock-04；影响范围：get-hud-state 与 refresh-summary。
export const SessionHudRemoteStateSchema = z.object({
  agentId: z.string(),
  summary: SessionSummaryDtoSchema.nullable(),
  summaryRunning: z.boolean(),
  autoSteer: AutoSteerInfoSchema,
  // 原因：新增可选 subagentSummaries 按子 Agent agentId 聚合摘要与运行态；业务背景：主会话统一获取各子任务摘要与运行态；影响范围：get-hud-state。
  subagentSummaries: z.record(z.string(), SubagentSummaryStateSchema).optional(),
  // 原因：新增可选服务端幂等账本能力声明、代次、水位与最近请求映射；业务背景：支撑客户端安全确认未知 Steer 并在无能力旧服务端保守锁存；影响范围：SessionHudRemoteStateSchema。
  supportsRequestLedger: z.boolean().optional(),
  ledgerVersion: z.number().int().positive().optional(),
  ledgerEpoch: z.string().regex(LEDGER_EPOCH_RE).optional(),
  ledgerInitializedAtMs: z.number().int().nonnegative().optional(),
  oldestRetainedCreatedAtMs: z.number().int().nonnegative().nullable().optional(),
  lastCorruptPrunedAtMs: z.number().int().nonnegative().nullable().optional(),
  recentSteerRequests: z.record(z.string(), SteerRequestRecordDtoSchema).optional(),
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

// 原因：定义 CONTRACT-SD001-02 session-dock:get-hud-state 的入参及 discriminatedUnion 出参 Schema；业务背景：拉取摘要、自动 Steer 与账本元数据；影响范围：前后端 RPC。
export const GetHudStateInputSchema = z.object({
  agentId: z.string().min(1),
  hostId: z.string().trim().min(1).max(128).optional(),
});

export const GetHudStateOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    code: z.literal("OK"),
    message: z.string(),
    state: SessionHudRemoteStateSchema,
    supportsRequestLedger: z.boolean().optional(),
    ledgerVersion: z.number().int().positive().optional(),
    ledgerEpoch: z.string().regex(LEDGER_EPOCH_RE).optional(),
    ledgerInitializedAtMs: z.number().int().nonnegative().optional(),
    oldestRetainedCreatedAtMs: z.number().int().nonnegative().nullable().optional(),
    lastCorruptPrunedAtMs: z.number().int().nonnegative().nullable().optional(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.literal("INVALID_TARGET"),
    message: z.string(),
    state: z.null(),
  }),
]);

// 原因：导出 GetHudStateResultSchema 别名以同时对齐 03-tech-spec 与既有测试命名；业务背景：零破坏迁移；影响范围：shared/rpc.ts。
export const GetHudStateResultSchema = GetHudStateOutputSchema;

// 原因：@getpaseo/plugin defineRpc 运行时正则 RPC_NAME=/^[a-z][a-z0-9._-]*$/ 不允许冒号 `:`，故采用与 settings.js 一致的点号命名 session-dock.<method>；业务背景：确保宿主 RPC 注册与调用合法（需在汇报中同步提示 T3/T4 与文档对齐）；影响范围：三条 RPC 契约名称。
export const getHudStateRpc = defineRpc({
  name: "session-dock.get-hud-state",
  input: GetHudStateInputSchema,
  output: GetHudStateOutputSchema,
});

// 原因：定义 CONTRACT-SD001-03 & CONTRACT-MOB001-session-dock-04 session-dock.trigger-steer 的入参及 discriminatedUnion 出参 Schema；业务背景：所有手动 Steer 唯一服务端校验通道并支持结构化 requestId 幂等账本；影响范围：前后端 RPC。
export const TriggerSteerInputSchema = z.object({
  agentId: z.string().min(1),
  expectedTurnId: z.string().min(1),
  issueKey: z.string().min(1).optional(),
  requestId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(STRUCTURED_REQUEST_ID_RE, {
      message: "requestId 必须符合 steer_<ledgerEpoch>_<createdAtMs>_<hex8+> 结构化格式",
    })
    .optional(),
  hostId: z.string().trim().min(1).max(128).optional(),
});

export const TriggerSteerOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    code: z.literal("OK"),
    message: z.string(),
    autoSteer: AutoSteerInfoSchema,
    requestId: z.string().optional(),
    replayed: z.boolean().optional(),
    executed: z.literal(true).optional(),
    outcome: SteerRequestStatusSchema.optional(),
    autoSteerSnapshot: AutoSteerInfoSchema.optional(),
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
      "SEND_IN_PROGRESS",
      "REQUEST_ID_CONFLICT",
      "REQUEST_ID_EXPIRED_OR_UNKNOWN",
      "LEDGER_FULL_IN_FLIGHT",
    ]),
    message: z.string(),
    autoSteer: AutoSteerInfoSchema.optional(),
    requestId: z.string().optional(),
    replayed: z.boolean().optional(),
    executed: z.boolean().optional(),
    outcome: SteerRequestStatusSchema.optional(),
    // 原因：服务端冷却期拦截时返回剩余毫秒数，供客户端锁定至冷却到期后自动恢复可发（Plan A 项 1）；影响范围：shared/rpc.ts、server/auto-steer.ts、client/steer-lock-store.ts。
    retryAfterMs: z.number().int().nonnegative().optional(),
    autoSteerSnapshot: AutoSteerInfoSchema.optional(),
  }),
]);

// 原因：导出 TriggerSteerResultSchema 别名以同时对齐 03-tech-spec 与既有命名；业务背景：零破坏迁移；影响范围：shared/rpc.ts。
export const TriggerSteerResultSchema = TriggerSteerOutputSchema;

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

// 原因：定义只读权威回查手动 Steer 请求状态入参 Schema；业务背景：CONTRACT-MOB001-session-dock-04 支撑未知态保守锁存刷新核对；影响范围：session-dock.get-steer-request-status RPC。
export const GetSteerRequestStatusInputSchema = z.object({
  requestId: z.string().trim().min(1).max(128),
  agentId: z.string().trim().min(1),
  parentAgentId: z.string().trim().min(1).optional(),
  hostId: z.string().trim().min(1).max(128).optional(),
});

// 原因：定义只读权威回查手动 Steer 请求状态出参 Schema（含 UNAUTHORIZED_OR_UNKNOWN）；业务背景：绝不轻信自报 parentAgentId 并暴露账本元数据；影响范围：session-dock.get-steer-request-status RPC。
export const GetSteerRequestStatusOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    code: z.literal("OK"),
    supportsRequestLedger: z.boolean(),
    ledgerVersion: z.number().int().positive(),
    ledgerEpoch: z.string().regex(LEDGER_EPOCH_RE),
    ledgerInitializedAtMs: z.number().int().nonnegative(),
    oldestRetainedCreatedAtMs: z.number().int().nonnegative().nullable(),
    record: SteerRequestRecordDtoSchema,
    message: z.string().optional(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(["UNAUTHORIZED_OR_UNKNOWN", "INVALID_TARGET", "REQUEST_ID_EXPIRED_OR_UNKNOWN"]),
    supportsRequestLedger: z.boolean(),
    ledgerVersion: z.number().int().positive(),
    ledgerEpoch: z.string().regex(LEDGER_EPOCH_RE),
    ledgerInitializedAtMs: z.number().int().nonnegative(),
    oldestRetainedCreatedAtMs: z.number().int().nonnegative().nullable(),
    record: z.null(),
    message: z.string().optional(),
  }),
]);

// 原因：导出 GetSteerRequestStatusResultSchema 别名对齐 03-tech-spec 与测试引用；业务背景：零歧义导入；影响范围：shared/rpc.ts。
export const GetSteerRequestStatusResultSchema = GetSteerRequestStatusOutputSchema;

// 原因：注册 session-dock.get-steer-request-status 只读 RPC 契约；业务背景：供客户端刷新核对未知/在途 Steer 状态；影响范围：前后端 RPC。
export const getSteerRequestStatusRpc = defineRpc({
  name: "session-dock.get-steer-request-status",
  input: GetSteerRequestStatusInputSchema,
  output: GetSteerRequestStatusOutputSchema,
});
