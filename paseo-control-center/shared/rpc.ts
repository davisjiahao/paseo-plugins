import { defineRpc, defineSubscription } from "@getpaseo/plugin"; // 引入 Paseo 强类型 RPC 与 Subscription 构造器
import { z } from "zod"; // 引入 Zod 定义全部管理面输入输出契约
import { validateProviderBaseUrl } from "./provider-presets"; // 改动原因：保存 RPC 与发现/前端共用统一 Base URL 安全校验；影响范围：shared/rpc.ts
import {
  FileVersionAnchorSchema,
  ManagedTargetIdSchema,
  PreviewFileDiffSchema, // 改动原因：引入单文件结构化 Diff Schema 供 pcc.hooks.preview_cli_group 返回（T02b-2）；影响范围：shared/rpc.ts
  PreviewTakeoverResultSchema,
  RuntimeStatusViewSchema,
  SnapshotSummarySchema,
  TakeoverDimensionSchema,
  TakeoverSettingsSchema,
  TargetInspectionSchema,
  TxJournalEntrySchema,
} from "./types"; // 引入 T0 核心共享领域 Schema

// 改动原因：冻结 CONTRACT-PCC-pcc-002 全部管理面 RPC 与事件流契约；业务背景：使 T0 与 M1–M4 零冲突对接且确保所有管理操作仅走 Paseo 认证通道；影响范围：index.server.ts、M1–M4 modules、client/

// ==================== 1. CLI 探测、接管、还原与事务对账（T0 Core） ====================

export const CliBinaryStatusSchema = z.object({ // B1b：单目标本机 CLI 二进制只读探测结果
  target: ManagedTargetIdSchema,
  installed: z.boolean(),
  binaryName: z.string().min(1),
  resolvedPath: z.string().min(1).optional(),
  version: z.string().optional(),
  installHint: z.string().min(1),
});
export type CliBinaryStatus = z.infer<typeof CliBinaryStatusSchema>;

export const cliDetectBinariesRpc = defineRpc({ // B1b：纯只读白名单本机 CLI 二进制探测（零写盘、禁 shell 拼接）
  name: "pcc.cli.detect_binaries",
  input: z.object({
    targets: z.array(ManagedTargetIdSchema).optional(), // 缺省探测全部 7 个受管 CLI
  }),
  output: z.object({
    binaries: z.record(z.string(), CliBinaryStatusSchema),
  }),
});

export const cliScanRpc = defineRpc({ // 只读扫描 7 个（或单个）受管目标状态，零写入
  name: "pcc.cli.scan", // 合规 RPC 传输名
  input: z.object({
    targetId: ManagedTargetIdSchema.optional(), // 省略时扫描全部 7 目标
  }),
  output: z.object({
    ok: z.literal(true), // 扫描成功标记
    activePort: z.number().int(), // 参照的活跃端口
    gatewayTokenEpoch: z.number().int().nonnegative(), // 参照的本地 Token 纪元
    targets: z.array(TargetInspectionSchema), // 探测结果列表
  }),
});

export const cliPreviewTakeoverRpc = defineRpc({ // 预览接管差异并返回锁内校验锚点 expectedFiles
  name: "pcc.cli.preview_takeover", // 严格匹配 03 §4.2.2
  input: z.object({
    targetId: ManagedTargetIdSchema, // 目标 CLI
    settings: TakeoverSettingsSchema.optional(),
    dimensions: z.array(TakeoverDimensionSchema).min(1), // 选中的接管维度（非空）
  }),
  output: PreviewTakeoverResultSchema, // 允许返回锚点与脱敏 Diff，否则返回结构化拒绝码
});

export const TakeoverOutputSchema = z.discriminatedUnion("status", [ // 接管事务全部确定态与未知态出参（§4.2.2）
  z.object({ // 成功提交态
    status: z.literal("committed"),
    opId: z.string().min(1),
    snapshotId: z.string().min(1),
    targetStatus: z.literal("TakenOver"),
  }),
  z.object({ // 写前拒绝态（零目标写）
    status: z.literal("rejected"),
    opId: z.string().min(1),
    code: z.enum([
      "PREVIEW_STALE",
      "CONCURRENT_OP",
      "SNAPSHOT_FAILED",
      "JOURNAL_INIT_FAILED",
      "GATEWAY_NOT_READY",
      "PARSE_ERROR",
      "DIMENSION_NOT_APPLICABLE",
    ]),
    message: z.string().min(1),
  }),
  z.object({ // 写入或读回失败并已自动回滚至原前像
    status: z.literal("rolled_back"),
    opId: z.string().min(1),
    snapshotId: z.string().min(1),
    error: z.string().min(1),
  }),
  z.object({ // 写入失败且自动回滚亦失败（需人工按 snapshotPath 恢复）
    status: z.literal("rollback_failed"),
    opId: z.string().min(1),
    snapshotId: z.string().min(1),
    snapshotPath: z.string().min(1),
    error: z.string().min(1),
  }),
  z.object({ // 终态 journal 重试仍失败，需 UI 对账
    status: z.literal("unknown_journal_persist_failed"),
    opId: z.string().min(1),
    attemptedFinalState: z.enum(["committed", "rolled_back", "rollback_failed"]),
    snapshotId: z.string().min(1),
    snapshotPath: z.string().min(1),
    error: z.string().min(1),
  }),
]);
export type TakeoverOutput = z.infer<typeof TakeoverOutputSchema>; // 接管出参类型

export const cliTakeoverRpc = defineRpc({ // 显式确认接管目标配置（强制锁内校验 expectedFiles）
  name: "pcc.cli.takeover", // 严格匹配 03 §4.2.2
  input: z.object({
    opId: z.string().min(1), // 客户端生成的唯一操作 ID
    targetId: ManagedTargetIdSchema, // 目标 CLI
    settings: TakeoverSettingsSchema.optional(),
    dimensions: z.array(TakeoverDimensionSchema).min(1), // 接管维度
    expectedFiles: z.array(FileVersionAnchorSchema), // 预览阶段获取的文件版本锚点
    planFingerprint: z.string().min(1).optional(), // 改动原因：可选携带预览计划指纹供锁内防漂移校验，省略时仅校验 expectedFiles 保持向后兼容；影响范围：cliTakeoverRpc
  }),
  output: TakeoverOutputSchema, // 完整接管结果判别联合
});

export const RestoreOutputSchema = z.discriminatedUnion("status", [ // 双前像还原事务全部状态出参（§4.2.2）
  z.object({ // 正常还原完成
    status: z.literal("restored"),
    opId: z.string().min(1),
    sourceSnapshotId: z.string().min(1),
    preRestoreImageId: z.string().min(1),
  }),
  z.object({ // 磁盘已与源快照 100% 一致，幂等跳过零写
    status: z.literal("idempotent"),
    opId: z.string().min(1),
    sourceSnapshotId: z.string().min(1),
  }),
  z.object({ // 写前预检拒绝（零目标写）
    status: z.literal("rejected"),
    opId: z.string().min(1),
    code: z.enum(["SNAPSHOT_CORRUPT", "CONCURRENT_OP", "PRE_IMAGE_FAILED", "JOURNAL_INIT_FAILED"]),
    message: z.string().min(1),
  }),
  z.object({ // 还原中途失败并已回滚至还原开始前像 preRestoreImageId
    status: z.literal("rolled_back_to_pre_restore"),
    opId: z.string().min(1),
    sourceSnapshotId: z.string().min(1),
    preRestoreImageId: z.string().min(1),
    error: z.string().min(1),
  }),
  z.object({ // 还原失败且二次回滚亦失败（返回双快照路径供人工恢复）
    status: z.literal("rollback_failed"),
    opId: z.string().min(1),
    sourceSnapshotId: z.string().min(1),
    sourceSnapshotPath: z.string().min(1),
    preRestoreImageId: z.string().min(1),
    preRestoreImagePath: z.string().min(1),
    error: z.string().min(1),
  }),
  z.object({ // 终态 journal 重试耗尽
    status: z.literal("unknown_journal_persist_failed"),
    opId: z.string().min(1),
    attemptedFinalState: z.enum(["committed", "rolled_back", "rollback_failed"]),
    sourceSnapshotId: z.string().min(1),
    sourceSnapshotPath: z.string().min(1),
    preRestoreImageId: z.string().min(1),
    preRestoreImagePath: z.string().min(1),
    error: z.string().min(1),
  }),
]);
export type RestoreOutput = z.infer<typeof RestoreOutputSchema>; // 还原出参类型

export const cliRestoreRpc = defineRpc({ // 按指定 sourceSnapshotId 执行一键双前像还原
  name: "pcc.cli.restore", // 严格匹配 03 §4.2.2
  input: z.object({
    opId: z.string().min(1), // 还原操作独立 opId
    snapshotId: z.string().min(1), // 目标源快照 ID
  }),
  output: RestoreOutputSchema, // 还原结果判别联合
});

export const cliSnapshotsRpc = defineRpc({ // 查询历史快照清单（支持按 targetId 过滤）
  name: "pcc.cli.snapshots", // 对应 T0 快照管理入口
  input: z.object({
    targetId: ManagedTargetIdSchema.optional(), // 可选目标过滤
  }),
  output: z.object({
    ok: z.literal(true), // 查询成功
    snapshots: z.array(SnapshotSummarySchema), // 按时间倒序排列的快照摘要列表
  }),
});

export const txGetRpc = defineRpc({ // 查询指定 opId 的事务日志与当前进程内活跃状态（UI Unknown 对账）
  name: "pcc.tx.get", // 严格匹配 03 §4.2.2
  input: z.object({
    opId: z.string().min(1), // 待对账操作 ID
  }),
  output: z.object({
    found: z.boolean(), // tx-journal.json 中是否找到该记录
    activeInProcess: z.boolean(), // 该 opId 是否仍在当前进程互斥锁内执行
    tx: TxJournalEntrySchema.optional(), // 命中时的事务详情
  }),
});

// ==================== 2. Runtime 管理 RPC（T0 Core） ====================

export const runtimeStatusRpc = defineRpc({ // 查询本地数据面运行态、端口冲突与脱敏 Token 纪元
  name: "pcc.runtime.status",
  input: z.object({}),
  output: RuntimeStatusViewSchema,
});

export const runtimeRestartRpc = defineRpc({ // 应用最新端口或重新尝试绑定数据面监听
  name: "pcc.runtime.restart",
  input: z.object({
    port: z.number().int().min(1024).max(65535).optional(), // 可选指定重启端口（省略时读取当前设置）
  }),
  output: RuntimeStatusViewSchema,
});

export const runtimeRotateTokenRpc = defineRpc({ // 轮换本地数据面 Bearer Token 并递增纪元
  name: "pcc.runtime.rotate_token",
  input: z.object({}),
  output: z.object({
    ok: z.literal(true),
    epoch: z.number().int().positive(), // 新 Token 纪元
    masked: z.string().min(1), // 脱敏后的新 Token 掩码
  }),
});

// ==================== 3. Providers & OAuth 契约（M1 接管实现，T0 冻结签名） ====================

export const OAuthProviderSchema = z.enum(["codex", "claude", "antigravity"]); // 支持 OAuth 登录的 3 个厂商

export const oauthStartRpc = defineRpc({ // 启动厂商 OAuth 授权会话（§4.2.2）
  name: "pcc.oauth.start",
  input: z.object({
    provider: OAuthProviderSchema,
    accountLabel: z.string().trim().min(1),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      sessionId: z.string().min(1),
      state: z.string().min(1),
      authorizeUrl: z.string().url(),
      callbackMode: z.enum(["local", "paste"]),
      expiresAt: z.number().int(),
    }),
    z.object({
      ok: z.literal(false),
      code: z.literal("OAUTH_CONFIG_INVALID"),
      message: z.string().min(1),
    }),
  ]),
});

export const oauthSubmitCallbackRpc = defineRpc({ // 提交回调 URL 或授权码完成令牌交换（§4.2.2）
  name: "pcc.oauth.submit_callback",
  input: z.object({
    sessionId: z.string().min(1),
    callbackUrlOrCode: z.string().min(1),
    state: z.string().optional(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      accountId: z.string().min(1),
      credentialEpoch: z.number().int().positive(),
    }),
    z.object({
      ok: z.literal(false),
      code: z.enum(["STATE_MISMATCH", "SESSION_EXPIRED", "SESSION_ALREADY_CONSUMED", "EXCHANGE_FAILED"]),
      message: z.string().min(1),
    }),
  ]),
});

export const oauthStatusRpc = defineRpc({ // 查询 OAuth 会话状态（§4.2.2）
  name: "pcc.oauth.status",
  input: z.object({ sessionId: z.string().min(1) }),
  output: z.object({
    sessionId: z.string().min(1),
    status: z.enum(["pending", "completed", "cancelled", "expired", "failed"]),
    accountId: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const oauthCancelRpc = defineRpc({ // 取消在途 OAuth 会话（§4.2.2）
  name: "pcc.oauth.cancel",
  input: z.object({ sessionId: z.string().min(1) }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), status: z.literal("cancelled") }),
    z.object({ ok: z.literal(false), code: z.enum(["SESSION_NOT_FOUND", "ALREADY_COMPLETED"]) }),
  ]),
});

export const ProviderProtocolSchema = z.enum(["openai_chat", "openai_responses", "anthropic_messages", "gemini"]); // 四类上游协议
export const ProviderPathModeSchema = z.enum(["legacy", "base-relative"]); // PQS-01：上游路径拼接约定
export const ProviderCredentialModeSchema = z.enum(["protocol-default", "bearer", "loopback-none"]); // PQS-01：上游鉴权约定
export const ProviderModelModalitySchema = z.enum(["text", "image", "audio", "video", "pdf"]); // PQS-02：明确支持的输入输出模态白名单
export const ProviderModelReasoningEffortSchema = z.enum([ // 逐模型支持的思考强度档位枚举（与上游/Magpie 7 档对齐）
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export const ProviderModelMetadataSourceSchema = z.enum(["upstream", "catalog", "alias"]); // 逐模型元数据来源标记（只读增强区分上游/精确目录/别名去后缀补全）
export const PositiveSafeIntSchema = z.number().refine( // PQS-02：Token 限制仅允许正安全整数
  (value) => Number.isSafeInteger(value) && value > 0,
  "Token 限制必须为正安全整数",
);

export const ProviderModelCapabilitiesSchema = z.object({ // PQS-02：明确可映射的逐模型能力标记（缺省与 false 各自保留）
  imageInput: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  reasoningEfforts: z.array(ProviderModelReasoningEffortSchema).optional(), // 模型实际支持的推理强度；缺省为未知，[] 为无可选档位
  toolCalling: z.boolean().optional(),
  inputModalities: z.array(ProviderModelModalitySchema).optional(),
  outputModalities: z.array(ProviderModelModalitySchema).optional(),
});

export const ProviderModelMetadataSchema = z.object({ // PQS-02：逐模型元数据契约（按实际模型 ID 匹配）
  id: z.string().trim().min(1),
  displayName: z.string().trim().min(1).optional(),
  contextWindow: PositiveSafeIntSchema.optional(),
  maxInputTokens: PositiveSafeIntSchema.optional(),
  maxOutputTokens: PositiveSafeIntSchema.optional(),
  capabilities: ProviderModelCapabilitiesSchema.optional(),
  metadataSource: ProviderModelMetadataSourceSchema.optional(),
  resolvedFromModelId: z.string().trim().min(1).optional(),
});

export type ProviderModelModality = z.infer<typeof ProviderModelModalitySchema>;
export type ProviderModelReasoningEffort = z.infer<typeof ProviderModelReasoningEffortSchema>;
export type ProviderModelMetadataSource = z.infer<typeof ProviderModelMetadataSourceSchema>;
export type ProviderModelCapabilities = z.infer<typeof ProviderModelCapabilitiesSchema>;
export type ProviderModelMetadata = z.infer<typeof ProviderModelMetadataSchema>;

export const DiscoverModelsErrorCodeSchema = z.enum([ // PQS-02：只读模型发现结构化脱敏错误码
  "INVALID_TARGET",
  "API_KEY_REQUIRED",
  "UNSUPPORTED",
  "UPSTREAM_AUTH",
  "UPSTREAM_TIMEOUT",
  "UPSTREAM_UNAVAILABLE",
  "INVALID_RESPONSE",
]);
export type DiscoverModelsErrorCode = z.infer<typeof DiscoverModelsErrorCodeSchema>;

export const UpstreamAccountViewSchema = z.object({ // 脱敏后的上游账号只读视图（绝不含明文密钥/Token）
  accountId: z.string().min(1),
  label: z.string().min(1),
  protocol: ProviderProtocolSchema,
  authType: z.enum(["api_key", "oauth"]),
  oauthProvider: OAuthProviderSchema.optional(),
  baseUrl: z.string().min(1),
  pathMode: ProviderPathModeSchema.default("legacy"), // 缺省兼容老账号 legacy 路径拼接
  credentialMode: ProviderCredentialModeSchema.default("protocol-default"), // 缺省兼容老账号协议默认鉴权
  maskedSecret: z.string(),
  disabled: z.boolean(),
  needsCredentials: z.boolean().optional(), // QI-02 新增：导入缺少有效凭据时标记为待补凭据禁用态
  state: z.enum(["active", "cooldown", "auth_expired", "disabled"]),
  cooldownUntil: z.number().int().nullable(),
  credentialEpoch: z.number().int().nonnegative(),
  models: z.array(z.string()).default([]),
  modelMetadata: z.array(ProviderModelMetadataSchema).default([]), // 账号编辑草稿只读取已配置的元数据
  resolvedModelMetadata: z.array(ProviderModelMetadataSchema).optional(), // 含目录补全的展示值，不参与保存
  takeoverEligible: z.boolean().optional(), // 仅 providers.list 返回，与接管预览使用同一凭据检查
  takeoverModelMetadata: z.array(ProviderModelMetadataSchema).optional(), // 仅官方端点补全时返回，不含本机展示推断
});

export const RoutingStrategySchema = z.enum(["priority", "weighted", "round_robin", "lowest_latency"]); // 路由组选路策略
export const OutboundRedactionModeSchema = z.enum(["off", "redact", "block"]); // 出站脱敏模式（默认 off）
export const ReasoningEffortLevelSchema = z.enum(["low", "medium", "high", "xhigh"]); // 默认推理强度枚举

export const ModelRewriteRuleSchema = z.object({ // 模型名改写规则（长度受限，正则语法与 ReDoS 由服务端进一步校验）
  pattern: z.string().min(1).max(256),
  replacement: z.string().max(256),
});

export const OutboundPolicySchema = z.object({ // 路由组出站脱敏与覆写策略（全部字段可选）
  redactionMode: OutboundRedactionModeSchema.optional(),
  customPatterns: z.array(z.string().min(1).max(256)).max(32).optional(),
  systemPromptPrefix: z.string().max(16_384).optional(),
  systemPromptSuffix: z.string().max(16_384).optional(),
  defaultTemperature: z.number().finite().min(0).max(2).optional(),
  defaultReasoningEffort: ReasoningEffortLevelSchema.optional(),
});

export const RoutingGroupMemberCapabilitiesSchema = z.object({ // 成员多模态与上下文能力声明
  vision: z.boolean().optional(),
  maxContextTokens: PositiveSafeIntSchema.optional(),
});

export const RoutingGroupMemberSchema = z.object({ // 路由组成员（新增限流、权重与能力字段全部可选）
  accountId: z.string().min(1),
  upstreamModel: z.string().min(1),
  weight: z.number().int().min(1).max(100).optional(),
  rpmLimit: PositiveSafeIntSchema.optional(),
  tpmLimit: PositiveSafeIntSchema.optional(),
  maxConcurrency: PositiveSafeIntSchema.optional(),
  capabilities: RoutingGroupMemberCapabilitiesSchema.optional(),
});

export const RoutingGroupViewSchema = z.object({ // 路由组只读视图
  groupId: z.string().min(1),
  name: z.string().min(1),
  modelAlias: z.string().min(1),
  disabled: z.boolean().optional().default(false), // 改动原因：补充路由组停用状态只读字段并默认 false 兼容历史数据；影响范围：shared/rpc.ts
  strategy: RoutingStrategySchema.optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
  modelRewriteRules: z.array(ModelRewriteRuleSchema).max(32).optional(),
  outboundPolicy: OutboundPolicySchema.optional(),
  members: z.array(RoutingGroupMemberSchema),
});

export const GatewayEventProtocolSchema = z.enum([ // 网关内存流水协议标签
  "openai_chat",
  "openai_responses",
  "anthropic_messages",
  "gemini",
  "openai_embeddings",
  "anthropic_count_tokens",
]);

export const GatewayEventOutboundProtocolSchema = z.enum([ // 网关出站协议标签（含本地估算回退）
  "openai_chat",
  "openai_responses",
  "anthropic_messages",
  "gemini",
  "openai_embeddings",
  "anthropic_count_tokens",
  "local_fallback",
]);

export const GatewayEventViewSchema = z.object({ // 轻量内存态网关流水条目（严禁存正文/Prompt/密钥明文）
  id: z.string().min(1),
  timestamp: z.string().min(1),
  path: z.string().min(1),
  inboundProtocol: GatewayEventProtocolSchema,
  outboundProtocol: GatewayEventOutboundProtocolSchema.optional(),
  groupId: z.string().optional(),
  model: z.string(),
  accountId: z.string().optional(),
  strategy: RoutingStrategySchema.optional(),
  attempts: z.number().int().nonnegative(),
  failoverCount: z.number().int().nonnegative(),
  statusCode: z.number().int().nonnegative(),
  ttftMs: z.number().nonnegative().optional(),
  durationMs: z.number().nonnegative(),
  redactionAction: OutboundRedactionModeSchema.optional(),
  redactionHits: z.number().int().nonnegative().optional(),
  errorCode: z.string().optional(),
});
export type GatewayEventView = z.infer<typeof GatewayEventViewSchema>;

export const QuotaWindowViewSchema = z.object({ // 单条配额窗口脱敏视图（剩余百分比、重置时间与窗口时长）
  id: z.string().min(1),
  label: z.string().min(1),
  remainingPercent: z.number().min(0).max(100),
  usedPercent: z.number().min(0).max(100),
  resetAt: z.string().min(1).optional(),
  windowSeconds: z.number().int().positive().optional(),
  aside: z.boolean().optional(),
});
export type QuotaWindowView = z.infer<typeof QuotaWindowViewSchema>;

export const QuotaBalanceItemSchema = z.object({ // 单币种余额视图（多币种分项返回，严禁求和）
  currency: z.string().min(1),
  amount: z.number().finite(),
  formatted: z.string().min(1),
  caption: z.string().optional(),
  note: z.string().optional(),
});
export type QuotaBalanceItem = z.infer<typeof QuotaBalanceItemSchema>;

export const ProviderQuotaStatusSchema = z.enum([ // 额度查询六态：成功/过期旧值/不支持/需本机授权/鉴权失败/临时故障
  "ok",
  "stale",
  "unsupported",
  "local_auth_required",
  "auth_error",
  "temporary_error",
]);
export type ProviderQuotaStatus = z.infer<typeof ProviderQuotaStatusSchema>;

export const ProviderQuotaAdapterKindSchema = z.enum([ // 服务端官方白名单额度适配器标识
  "kimi_code",
  "deepseek",
  "openrouter",
  "zhipu",
  "codex_oauth",
  "antigravity_oauth",
  "claude_oauth",
  "unsupported",
]);
export type ProviderQuotaAdapterKind = z.infer<typeof ProviderQuotaAdapterKindSchema>;

export const ProviderQuotaViewSchema = z.object({ // 单账号脱敏剩余额度/余额视图（绝不含凭据、secretRef 或 oauthMetadata）
  accountId: z.string().min(1),
  adapter: ProviderQuotaAdapterKindSchema,
  status: ProviderQuotaStatusSchema,
  plan: z.string().optional(),
  windows: z.array(QuotaWindowViewSchema).default([]),
  balances: z.array(QuotaBalanceItemSchema).default([]),
  readAt: z.string().optional(),
  asOf: z.string().optional(),
  errorCode: z.string().optional(),
  message: z.string().optional(),
  staleError: z.string().optional(),
});
export type ProviderQuotaView = z.infer<typeof ProviderQuotaViewSchema>;

export const providersGetQuotasRpc = defineRpc({ // 只读查询脱敏剩余额度与账户余额（官方白名单、单飞缓存、防旧覆盖、零落盘）
  name: "pcc.providers.get_quotas",
  input: z.object({
    accountIds: z.array(z.string().min(1)).max(100).optional(),
    forceRefresh: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    fetchedAt: z.string().min(1),
    quotas: z.record(z.string(), ProviderQuotaViewSchema),
  }),
});

export const providersListRpc = defineRpc({ // 列出全部脱敏上游账号与路由组
  name: "pcc.providers.list",
  input: z.object({}),
  output: z.object({
    ok: z.literal(true),
    accounts: z.array(UpstreamAccountViewSchema),
    groups: z.array(RoutingGroupViewSchema),
  }),
});

export const providersDiscoverModelsRpc = defineRpc({ // PQS-02：只读拉取目标上游模型列表与可用元数据（零落盘、不跟重定向）
  name: "pcc.providers.discover_models",
  input: z.object({
    protocol: ProviderProtocolSchema,
    baseUrl: z.string().trim().min(1),
    pathMode: ProviderPathModeSchema.optional(),
    credentialMode: ProviderCredentialModeSchema.optional(),
    accountId: z.string().trim().min(1).optional(),
    apiKey: z.string().optional(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      models: z.array(ProviderModelMetadataSchema),
      resolvedModelMetadata: z.array(ProviderModelMetadataSchema).optional(), // 展示与勾选分开，models 保持上游原值
      truncated: z.boolean(),
    }),
    z.object({
      ok: z.literal(false),
      code: DiscoverModelsErrorCodeSchema,
      message: z.string().min(1),
    }),
  ]),
});

export const providersProbeDraftRpc = defineRpc({ // B1a：未落盘供应商草稿连通性探测（严格零落盘、沿用 discover_models 同源安全校验与防凭据偷渡）
  name: "pcc.providers.probe_draft",
  input: z.object({
    protocol: ProviderProtocolSchema,
    baseUrl: z.string().trim().min(1),
    apiKey: z.string().optional(),
    accountId: z.string().trim().min(1).optional(),
    pathMode: ProviderPathModeSchema.optional(),
    credentialMode: ProviderCredentialModeSchema.optional(),
    models: z.array(z.string()).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    latencyMs: z.number().nonnegative(),
    discoveredCount: z.number().int().nonnegative(),
    sampleModels: z.array(z.string()),
    errorCode: z.string().optional(),
    message: z.string().optional(),
  }),
});

export const providersUpsertAccountRpc = defineRpc({ // 新增或更新 API Key / 中转上游账号
  name: "pcc.providers.upsert_account",
  input: z.object({
    accountId: z.string().min(1).optional(),
    label: z.string().trim().min(1),
    protocol: ProviderProtocolSchema,
    baseUrl: z
      .string()
      .trim()
      .min(1)
      .superRefine((value, ctx) => {
        // 改动原因：保存 RPC 在契约层与发现共用 validateProviderBaseUrl，拒绝 userinfo/query/fragment/port=0；影响范围：shared/rpc.ts
        const checked = validateProviderBaseUrl(value);
        if (!checked.ok) {
          ctx.addIssue({ code: "custom", message: checked.message });
        }
      }),
    pathMode: ProviderPathModeSchema.optional(), // PQS-01：显式路径模式，编辑省略时继承既有值
    credentialMode: ProviderCredentialModeSchema.optional(), // PQS-01：显式鉴权模式，编辑省略时继承既有值
    apiKey: z.string().min(1).refine((value) => value.trim().length > 0).optional(), // 拒绝纯空白且保留有效 Key 原值
    models: z.array(z.string()).optional(),
    modelMetadata: z.array(ProviderModelMetadataSchema).optional(), // PQS-02：可选逐模型元数据（省略时同目标保留并清理已删模型）
    disabled: z.boolean().optional(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), account: UpstreamAccountViewSchema }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const providersDeleteAccountRpc = defineRpc({ // 删除上游账号及其 Vault 凭据
  name: "pcc.providers.delete_account",
  input: z.object({ accountId: z.string().min(1) }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), accountId: z.string() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const providersToggleAccountRpc = defineRpc({ // 启停上游账号（走 AccountCommitMutex）
  name: "pcc.providers.toggle_account",
  input: z.object({ accountId: z.string().min(1), disabled: z.boolean() }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), account: UpstreamAccountViewSchema }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const providersTestAccountRpc = defineRpc({ // 探测上游账号连通性（不偷偷修改启停态）
  name: "pcc.providers.test_account",
  input: z.object({ accountId: z.string().min(1), model: z.string().optional() }),
  output: z.object({
    ok: z.boolean(),
    latencyMs: z.number().nonnegative(),
    statusCode: z.number().int().optional(),
    message: z.string(),
  }),
});

export const providersUpsertGroupRpc = defineRpc({ // 新增或更新路由组（重名/别名冲突/成员/非空/安全正则校验）
  name: "pcc.providers.upsert_group",
  input: z.object({
    groupId: z.string().min(1).optional(),
    name: z.string().trim().min(1),
    modelAlias: z.string().trim().min(1),
    disabled: z.boolean().optional(), // 改动原因：支持新建默认 false 与编辑省略保留原 disabled；影响范围：shared/rpc.ts
    strategy: RoutingStrategySchema.optional(),
    maxAttempts: z.number().int().min(1).max(10).optional(),
    modelRewriteRules: z.array(ModelRewriteRuleSchema).max(32).optional(),
    outboundPolicy: OutboundPolicySchema.optional(),
    members: z.array(RoutingGroupMemberSchema),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), group: RoutingGroupViewSchema }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const providersTestGroupRpc = defineRpc({ // 改动原因：新增路由组试跑 RPC（dry_run 仅解析候选，probe 仅探测首位可用候选且不改账号状态）；影响范围：shared/rpc.ts
  name: "pcc.providers.test_group",
  input: z.object({
    groupId: z.string().min(1),
    mode: z.enum(["dry_run", "probe"]).default("dry_run"),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true), // 外层 ok 仅表示 RPC 查组与校验执行成功
      groupId: z.string(),
      modelAlias: z.string(),
      disabled: z.boolean(),
      statusReason: z.enum(["ready", "group_disabled", "empty_group", "no_available_candidates"]),
      candidates: z.array(
        z.object({
          accountId: z.string(),
          label: z.string(),
          protocol: ProviderProtocolSchema,
          upstreamModel: z.string(),
        }),
      ),
      skipped: z.array(
        z.object({
          accountId: z.string(),
          label: z.string().optional(),
          reason: z.string(),
        }),
      ),
      probe: z
        .object({
          attemptedAccountId: z.string(),
          upstreamModel: z.string(),
          ok: z.boolean(),
          latencyMs: z.number().nonnegative(),
          statusCode: z.number().int().optional(),
          message: z.string(),
        })
        .optional(),
    }),
    z.object({ ok: z.literal(false), code: z.enum(["GROUP_NOT_FOUND"]), message: z.string() }),
  ]),
});

export const providersDeleteGroupRpc = defineRpc({ // 删除路由组
  name: "pcc.providers.delete_group",
  input: z.object({ groupId: z.string().min(1) }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), groupId: z.string() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const providersToggleGroupRpc = defineRpc({ // B1a：轻量启停路由组（仅改 disabled 与 updatedAt，跳过成员全量校验以修复坏组/空组停用）
  name: "pcc.providers.toggle_group",
  input: z.object({
    name: z.string().trim().min(1),
    disabled: z.boolean(),
  }),
  output: z.object({
    ok: z.literal(true),
    name: z.string().min(1),
    disabled: z.boolean(),
  }),
});

export const PreviewGroupMemberStatusSchema = z.enum(["ready", "cooldown", "disabled", "missing_cred", "not_found"]); // 路由组干跑成员五态枚举

export const providersPreviewGroupRpc = defineRpc({ // B1a：纯只读未落盘路由组干跑预览（复用网关同源成员状态与冷却判定）
  name: "pcc.providers.preview_group",
  input: z.object({
    groupId: z.string().min(1).optional(), // 可选：编辑已有路由组时排除自身别名冲突
    name: z.string().optional(),
    modelAlias: z.string().optional(),
    members: z.array(z.object({ accountId: z.string().min(1), upstreamModel: z.string().min(1) })),
  }),
  output: z.object({
    resolvedChain: z.array(
      z.object({
        index: z.number().int().nonnegative(),
        accountId: z.string().min(1),
        accountLabel: z.string().optional(),
        upstreamModel: z.string().min(1),
        status: PreviewGroupMemberStatusSchema,
        cooldownSec: z.number().int().nonnegative().optional(),
        willSkip: z.boolean(),
        reason: z.string().optional(),
      }),
    ),
    usableCount: z.number().int().nonnegative(),
    hasAliasCollision: z.boolean(),
    collisionModel: z.string().optional(),
    duplicateIndices: z.array(z.number().int().nonnegative()),
  }),
});

export const providersGatewayEventsRpc = defineRpc({ // 读取轻量内存态网关路由/Failover/脱敏流水摘要（最多最近 100 条）
  name: "pcc.providers.gateway_events",
  input: z.object({
    limit: z.number().int().min(1).max(100).optional(),
    groupId: z.string().min(1).optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    capacity: z.number().int().positive(),
    events: z.array(GatewayEventViewSchema),
  }),
});

export const DebugBridgeCandidateSchema = z.object({ // P4-A：调试台选中的候选账号与上游模型摘要
  accountId: z.string(),
  label: z.string(),
  protocol: ProviderProtocolSchema,
  upstreamModel: z.string(),
});

export const DebugBridgeSkippedCandidateSchema = z.object({ // P4-A：调试台跳过的候选账号及原因摘要
  accountId: z.string(),
  label: z.string().optional(),
  reason: z.string(),
});

export const DebugBridgeUsageSchema = z.object({ // P4-A：调试台 Live 归一化 Token 用量（含缓存与推理细分）
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative().optional(),
  cacheCreationTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
});

export const providersDebugBridgeRpc = defineRpc({ // P4-A：协议转换调试台（Dry-Run 零副作用全链路演练 + Live Run 受控真实试跑）
  name: "pcc.providers.debug_bridge",
  input: z.object({
    inboundProtocol: ProviderProtocolSchema,
    groupId: z.string().trim().min(1),
    mode: z.enum(["dry_run", "live"]).default("dry_run"),
    payload: z.record(z.string(), z.unknown()),
    timeoutMs: z.number().finite().optional(), // Live 模式超时预算（服务端默认 30_000，钳制在 1_000..60_000）
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      mode: z.enum(["dry_run", "live"]),
      groupId: z.string(),
      modelAlias: z.string(),
      inboundProtocol: ProviderProtocolSchema,
      strategy: RoutingStrategySchema.optional(),
      blockedByRedaction: z.boolean(),
      redaction: z.object({
        mode: OutboundRedactionModeSchema,
        action: OutboundRedactionModeSchema,
        hits: z.number().int().nonnegative(),
      }),
      canonicalIr: z.unknown().optional(),
      outboundProtocol: ProviderProtocolSchema.optional(),
      outboundModel: z.string().optional(),
      selectedCandidate: DebugBridgeCandidateSchema.optional(),
      skippedCandidates: z.array(DebugBridgeSkippedCandidateSchema),
      outboundPayload: z.unknown().optional(),
      validationError: z
        .object({
          code: z.string(),
          message: z.string(),
        })
        .optional(),
      truncated: z.boolean(),
      statusCode: z.number().int().nonnegative().optional(),
      ttftMs: z.number().nonnegative().optional(),
      durationMs: z.number().nonnegative().optional(),
      attempts: z.number().int().nonnegative().optional(),
      failoverCount: z.number().int().nonnegative().optional(),
      clientResponse: z.unknown().optional(),
      usage: DebugBridgeUsageSchema.optional(),
      errorCode: z.string().optional(),
      errorMessage: z.string().optional(),
    }),
    z.object({
      ok: z.literal(false),
      code: z.string(),
      message: z.string(),
    }),
  ]),
});

// ==================== 4. MCP Hub 与 Magpie 导入契约（M2 接管实现，T0 冻结签名） ====================

export const McpServerInputSchema = z.object({ // MCP 上游服务定义入参
  serverId: z.string().trim().min(1),
  name: z.string().trim().min(1),
  transport: z.enum(["stdio", "http", "sse"]),
  enabled: z.boolean().default(true),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  preserveVaultEnvKeys: z.array(z.string().trim().min(1)).optional(), // P3：编辑态显式保留既有 env Vault 引用键名（仅同目标允许）
  preserveVaultHeaderKeys: z.array(z.string().trim().min(1)).optional(), // P3：编辑态显式保留既有 headers Vault 引用键名（仅同目标允许）
  vaultEnvKeys: z.array(z.string().trim().min(1)).optional(), // P1-1：用户显式勾选入保险库或 JSON 自动标密的 env 键名（非占位符强制落 Vault）
  vaultHeaderKeys: z.array(z.string().trim().min(1)).optional(), // P1-1：用户显式勾选入保险库或 JSON 自动标密的 headers 键名（非占位符强制落 Vault）
});
export type McpServerInput = z.infer<typeof McpServerInputSchema>; // MCP 服务入参类型

const McpCredentialValueSchema = z.string().refine((value) => value.trim().length > 0); // 仅以裁剪结果判断空白，保留补配凭据每个字符
const McpCredentialPatchSchema = z.object({ // 复用 upsert 的局部凭据编辑入参
  serverId: z.string().trim().min(1), // 只允许补配已有上游
  credentials: z.object({ // 只发送本次人工填写的值
    env: z.record(z.string(), McpCredentialValueSchema).optional(), // stdio 环境凭据按原值保存
    headers: z.record(z.string(), McpCredentialValueSchema).optional(), // 远程请求头凭据按原值保存
  }), // 不要求客户端重传脱敏的原配置
});
const MissingMcpCredentialSchema = z.object({ scope: z.enum(["env", "header"]), key: z.string() }); // 列表只公开凭据位置与键名

export const McpServerViewSchema = z.object({ // 脱敏后的 MCP 上游视图
  serverId: z.string().min(1),
  name: z.string().min(1),
  transport: z.enum(["stdio", "http", "sse"]),
  enabled: z.boolean(),
  needsCredentials: z.boolean().optional(), // 未补齐时显示提示
  missingCredentials: z.array(MissingMcpCredentialSchema).optional(), // 仅暴露需补齐的字段名
  url: z.string().optional(),
  command: z.string().optional(),
  status: z.enum(["ready", "connecting", "degraded", "offline", "disabled"]),
  lazyStandby: z.boolean().optional(), // 冷启动尚未尝试建连且无故障/缓存时的向后兼容待连接标记
  configRevision: z.number().int().nonnegative(),
  toolCount: z.number().int().nonnegative(),
  toolNames: z.array(z.string()).optional(), // 改动原因：仅在 configRevision 匹配缓存命中时暴露只读工具名列表，不含 description；影响范围：shared/rpc.ts
  dependsOnMagpie: z.boolean(),
  lastError: z.string().nullable(),
});

export const McpEndpointViewSchema = z.object({ // 按 agent 隔离的 MCP 端点视图
  agentId: z.string().min(1),
  mode: z.enum(["transparent", "meta-tool"]),
  toolCount: z.number().int().nonnegative(),
  utf8Bytes: z.number().int().nonnegative(),
  overBudget: z.boolean(),
  serverPolicies: z.array(
    z.object({
      serverId: z.string().min(1),
      enabled: z.boolean(),
      disabledTools: z.array(z.string()),
    }),
  ),
});

export const mcpListRpc = defineRpc({ // 列出全部 MCP 上游服务、缓存工具与各端点预算策略
  name: "pcc.mcp.list",
  input: z.object({}),
  output: z.object({
    ok: z.literal(true),
    servers: z.array(McpServerViewSchema),
    endpoints: z.array(McpEndpointViewSchema),
  }),
});

export const mcpUpsertServerRpc = defineRpc({ // 新增或替换 MCP 上游（递增 configRevision 并淘汰旧连接/缓存）
  name: "pcc.mcp.upsert_server",
  input: z.union([McpCredentialPatchSchema, McpServerInputSchema]), // 原有全量保存和局部补配使用同一 RPC
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), serverId: z.string(), configRevision: z.number().int().positive() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const mcpSetServerEnabledRpc = defineRpc({ // 仅切换单个 MCP 上游全局启停态（保留 args/cwd/env/headers 与 Vault 引用，递增 configRevision，修复 S01）
  name: "pcc.mcp.set_server_enabled",
  input: z.object({
    serverId: z.string().min(1),
    enabled: z.boolean(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      serverId: z.string(),
      enabled: z.boolean(),
      configRevision: z.number().int().positive(),
    }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const McpSecretEntryViewSchema = z.object({ // B1a：脱敏 env/header 条目视图（Vault 托管或敏感键严禁返回明文 value）
  key: z.string().min(1),
  value: z.string().optional(),
  inVault: z.boolean(),
  maskedHint: z.string().optional(),
});

export const mcpGetServerRpc = defineRpc({ // B1a：只读获取单个 MCP 上游完整脱敏配置供编辑回填
  name: "pcc.mcp.get_server",
  input: z.object({
    serverId: z.string().trim().min(1),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      serverId: z.string().min(1),
      name: z.string().min(1),
      transport: z.enum(["stdio", "http", "sse"]),
      enabled: z.boolean(),
      url: z.string().optional(),
      command: z.string().optional(),
      args: z.array(z.string()).optional(),
      cwd: z.string().optional(),
      envEntries: z.array(McpSecretEntryViewSchema),
      headerEntries: z.array(McpSecretEntryViewSchema),
    }),
    z.object({
      ok: z.literal(false),
      code: z.enum(["SERVER_NOT_FOUND"]),
      message: z.string().min(1),
    }),
  ]),
});

export const mcpProbeDraftRpc = defineRpc({ // B1a：零落盘临时 MCP 握手探测与工具 UTF-8 字节预算预估
  name: "pcc.mcp.probe_draft",
  input: McpServerInputSchema.extend({
    existingServerId: z.string().trim().min(1).optional(), // 编辑态留空敏感字段时按同目标安全复用既有 Vault 引用
  }),
  output: z.object({
    ok: z.boolean(),
    latencyMs: z.number().nonnegative(),
    toolCount: z.number().int().nonnegative(),
    toolNames: z.array(z.string()),
    estimatedUtf8Bytes: z.number().int().nonnegative(),
    errorCode: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const McpToolSchemaViewSchema = z.object({ // P4-A：单条脱敏 MCP 工具元数据（含完整 inputSchema 供调试台动态表单渲染）
  name: z.string().min(1),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
});
export type McpToolSchemaView = z.infer<typeof McpToolSchemaViewSchema>;

export const mcpListToolSchemasRpc = defineRpc({ // P4-A：读取已启用 MCP 上游的完整工具元数据列表（绝不绕过 disabled）
  name: "pcc.mcp.list_tool_schemas",
  input: z.object({
    serverId: z.string().trim().min(1),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      serverId: z.string().min(1),
      enabled: z.boolean(),
      status: z.enum(["ready", "connecting", "degraded", "offline", "disabled"]),
      configRevision: z.number().int().nonnegative(),
      tools: z.array(McpToolSchemaViewSchema),
    }),
    z.object({
      ok: z.literal(false),
      code: z.enum(["SERVER_NOT_FOUND", "SERVER_DISABLED", "MCP_CREDENTIALS_REQUIRED", "DISCOVERY_FAILED"]),
      message: z.string().min(1),
    }),
  ]),
});

export const mcpCallToolRpc = defineRpc({ // P4-A：通过管理面受控试调已注册且已启用的 MCP 工具（超时上限+脱敏+64KB截断）
  name: "pcc.mcp.call_tool",
  input: z.object({
    serverId: z.string().trim().min(1),
    toolName: z.string().trim().min(1),
    args: z.record(z.string(), z.unknown()).optional(),
    timeoutMs: z.number().finite().optional(), // 默认 30_000，服务端钳制在 1_000..60_000
  }),
  output: z.object({
    ok: z.boolean(),
    durationMs: z.number().nonnegative(),
    isError: z.boolean(),
    content: z.array(z.unknown()),
    rawText: z.string(),
    truncated: z.boolean(),
    errorCode: z.string().optional(),
    errorMessage: z.string().optional(),
  }),
});

export const mcpDeleteServerRpc = defineRpc({ // 删除 MCP 上游并淘汰连接/缓存
  name: "pcc.mcp.delete_server",
  input: z.object({ serverId: z.string().min(1) }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), serverId: z.string(), configRevision: z.number().int().positive() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const mcpRestartServerRpc = defineRpc({ // 重启 MCP 上游服务并刷新工具列表
  name: "pcc.mcp.restart_server",
  input: z.object({ serverId: z.string().min(1) }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), serverId: z.string(), configRevision: z.number().int().positive() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const mcpSetEndpointModeRpc = defineRpc({ // 切换单端点透明/元工具模式并下发 list_changed
  name: "pcc.mcp.set_endpoint_mode",
  input: z.object({
    agentId: z.string().min(1),
    mode: z.enum(["transparent", "meta-tool"]),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      agentId: z.string(),
      toolCount: z.number().int().nonnegative(),
      utf8Bytes: z.number().int().nonnegative(),
      overBudget: z.boolean(),
    }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const mcpSetToolPolicyRpc = defineRpc({ // 设置单端点下某上游服务与细粒度工具权限
  name: "pcc.mcp.set_tool_policy",
  input: z.object({
    agentId: z.string().min(1),
    serverId: z.string().min(1),
    enabled: z.boolean(),
    disabledTools: z.array(z.string()),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      agentId: z.string(),
      toolCount: z.number().int().nonnegative(),
      utf8Bytes: z.number().int().nonnegative(),
      overBudget: z.boolean(),
    }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const mcpImportMagpiePreviewRpc = defineRpc({ // 只读扫描 ~/.config/magpie/library.json 预览导入项
  name: "pcc.mcp.import_magpie_preview",
  input: z.object({ sourceDir: z.string().optional() }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      totalCount: z.number().int().nonnegative(),
      items: z.array(
        z.object({
          serverId: z.string(),
          name: z.string(),
          transport: z.enum(["stdio", "http", "sse"]).optional(),
          valid: z.boolean(),
          conflict: z.boolean(),
          dependsOnMagpie: z.boolean(),
          warning: z.string().optional(),
        }),
      ),
      unmanagedClients: z.array(z.string()),
    }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const mcpImportMagpieApplyRpc = defineRpc({ // 应用 Magpie 只读导入（冲突默认 skip，可选 overwrite）
  name: "pcc.mcp.import_magpie_apply",
  input: z.object({
    sourceDir: z.string().optional(),
    conflictStrategy: z.enum(["skip", "overwrite"]).default("skip"),
    selectedServerIds: z.array(z.string()).optional(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      imported: z.array(z.string()),
      skipped: z.array(z.string()),
      invalid: z.array(z.object({ serverId: z.string(), reason: z.string() })),
    }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

// ==================== 5. Skills 治理契约（M3 接管实现，T0 冻结签名） ====================

export const skillsListRpc = defineRpc({ // 扫描权威源 ~/.agents/skills/ 及 5-CLI 软链状态矩阵
  name: "pcc.skills.list",
  input: z.object({}),
  output: z.object({
    ok: z.literal(true),
    authorityDir: z.string(),
    skills: z.array(
      z.object({
        slug: z.string(),
        name: z.string(),
        description: z.string().optional(),
        skillFilePath: z.string(),
        links: z.record(
          z.string(),
          z.object({
            state: z.enum(["linked", "unlinked", "broken", "drifted", "conflict_dir", "conflict_file"]),
            linkPath: z.string(),
            actualTarget: z.string().nullable(),
          }),
        ),
      }),
    ),
  }),
});

export const skillsToggleLinkRpc = defineRpc({ // 排他创建或移除单个 CLI 的 Skill 软链
  name: "pcc.skills.toggle_link",
  input: z.object({
    slug: z.string().min(1),
    targetId: z.enum(["agy", "codex", "claude", "pi", "opencode"]),
    enabled: z.boolean(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), slug: z.string(), targetId: z.string(), state: z.string() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const skillsReadDocRpc = defineRpc({ // 读取指定 Skill 的 SKILL.md 正文与元数据
  name: "pcc.skills.read_doc",
  input: z.object({ slug: z.string().min(1) }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), slug: z.string(), rawContent: z.string(), body: z.string() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const skillsSaveDocRpc = defineRpc({ // 校验并保存 SKILL.md（保留原 front matter 未知字段）
  name: "pcc.skills.save_doc",
  input: z.object({ slug: z.string().min(1), body: z.string(), name: z.string().optional(), description: z.string().optional() }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), slug: z.string() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const SkillTargetIdSchema = z.enum(["agy", "codex", "claude", "pi", "opencode"]); // Skills 5-CLI 目标枚举
export type SkillTargetId = z.infer<typeof SkillTargetIdSchema>;

export const skillsCreateDocRpc = defineRpc({ // B1b：安全新建 Skill 文档模板与可选软链（严禁覆盖已有目录，只读 agy 拒绝建链）
  name: "pcc.skills.create_doc",
  input: z.object({
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    body: z.string(),
    linkTargets: z.array(SkillTargetIdSchema).optional(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      skillId: z.string().min(1),
      path: z.string().min(1),
      linkResults: z.array(
        z.object({
          target: SkillTargetIdSchema,
          ok: z.boolean(),
          error: z.string().optional(),
        }),
      ),
    }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

// ==================== 6. Hooks 与 Magpie 退场清单契约（M4 接管实现，T0 冻结签名） ====================

export const hooksListRpc = defineRpc({ // 列出 5 CLI 本地 Hooks（含受保护锁标记）与 Paseo 生命周期规则
  name: "pcc.hooks.list",
  input: z.object({}),
  output: z.object({
    ok: z.literal(true),
    cliGroups: z.array(
      z.object({
        groupId: z.string(),
        targetId: z.enum(["agy", "codex", "claude", "pi", "opencode"]),
        filePath: z.string(),
        owner: z.enum(["user", "herdr", "external-unknown"]),
        locked: z.boolean(),
        reason: z.string().optional(),
        entries: z.array(z.record(z.string(), z.unknown())),
      }),
    ),
    paseoRules: z.array(
      z.object({
        ruleId: z.string(),
        event: z.string(),
        enabled: z.boolean(),
        description: z.string(),
      }),
    ),
    recentLogs: z.array(
      z.object({
        ts: z.string(),
        ruleId: z.string(),
        event: z.string(),
        durationMs: z.number(),
        status: z.enum(["ok", "error"]),
        detail: z.string().optional(),
      }),
    ),
  }),
});

export const hooksPreviewCliGroupRpc = defineRpc({ // 改动原因：新增保存前结构化 Diff 预览 RPC，返回文件 SHA-256 与载荷摘要防漂移/防篡改（T02b-2 / CONTRACT-006），B1b 平滑扩展支持 create 动作；影响范围：shared/rpc.ts、hooks/
  name: "pcc.hooks.preview_cli_group",
  input: z.object({
    groupId: z.string().min(1),
    targetId: z.enum(["agy", "codex", "claude", "pi", "opencode"]),
    action: z.enum(["update", "delete", "create"]).optional(),
    entries: z.array(z.record(z.string(), z.unknown())).default([]),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      allowed: z.literal(true),
      file: PreviewFileDiffSchema,
      expectedFileSha256: z.string(), // 已存在文件返回 64 位 SHA-256；create 缺失文件时返回空串 ""（保持 string 类型兼容客户端）
      previewDigest: z.string().min(1),
    }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const hooksCreateCliGroupRpc = defineRpc({ // B1b：安全新建空白/无用户组 CLI 的受管 user Hook 组（强制校验 previewDigest 与 expectedFileSha256，受保护组硬拒）
  name: "pcc.hooks.create_cli_group",
  input: z.object({
    targetId: z.enum(["agy", "codex", "claude", "pi", "opencode"]),
    groupId: z.string().min(1),
    entries: z.array(z.record(z.string(), z.unknown())).default([]),
    expectedFileSha256: z.string().nullable().optional(), // 既有文件传 64 位 SHA-256，原文件不存在传 null 或 ""（锁内防竞态校验）
    previewDigest: z.string().min(1),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), snapshotId: z.string() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const hooksValidateEntryRpc = defineRpc({ // B1b：纯只读 Hook 规则校验（事件白名单 + ReDoS 防护正则 + 只读 fs.stat/fs.access 可执行路径校验，严禁执行 command）
  name: "pcc.hooks.validate_entry",
  input: z.object({
    target: z.enum(["agy", "codex", "claude", "pi", "opencode"]),
    event: z.string(),
    matcher: z.string().optional(),
    command: z.string(),
  }),
  output: z.object({
    valid: z.boolean(),
    eventValid: z.boolean(),
    supportedEvents: z.array(z.string()),
    regexValid: z.boolean(),
    regexError: z.string().optional(),
    commandExecutable: z.string().optional(),
    commandExists: z.boolean(),
    executable: z.boolean(),
    warnings: z.array(z.string()),
  }),
});

export const hooksUpdateCliGroupRpc = defineRpc({ // 编辑用户组本地 CLI Hooks（对 herdr/external-unknown 硬拒绝）
  name: "pcc.hooks.update_cli_group",
  input: z.object({
    groupId: z.string().min(1),
    targetId: z.enum(["agy", "codex", "claude", "pi", "opencode"]),
    action: z.enum(["update", "delete"]).optional(), // 改动原因：支持显式 delete/update 动作与预览摘要对齐（T02b-2）；影响范围：shared/rpc.ts
    entries: z.array(z.record(z.string(), z.unknown())).default([]),
    expectedFileSha256: z.string().min(1).optional(), // 改动原因：可选文件 SHA-256 锚点，锁内不匹配返 PREVIEW_STALE，省略保持兼容（T02b-2）；影响范围：shared/rpc.ts
    expectedPreviewDigest: z.string().min(1).optional(), // 改动原因：可选预览载荷摘要，同 SHA-256 下载荷不一致返 PREVIEW_PAYLOAD_MISMATCH（T02b-2）；影响范围：shared/rpc.ts
  }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), snapshotId: z.string() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const hooksTogglePaseoRuleRpc = defineRpc({ // 启停 Paseo 生命周期钩子规则
  name: "pcc.hooks.toggle_paseo_rule",
  input: z.object({ ruleId: z.string().min(1), enabled: z.boolean() }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), ruleId: z.string(), enabled: z.boolean() }),
    z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
  ]),
});

export const retirementSelfCheckRpc = defineRpc({ // 对已接管目标执行绑定有效配置指纹/端口/Token 纪元的连通自检（§4.2.2）
  name: "pcc.retirement.self_check",
  input: z.object({ targetId: ManagedTargetIdSchema.optional() }),
  output: z.object({
    checkedAt: z.string(),
    activePort: z.number().int(),
    gatewayTokenEpoch: z.number().int().nonnegative(),
    results: z.array(
      z.object({
        targetId: ManagedTargetIdSchema,
        ok: z.boolean(),
        effectiveConfigFingerprint: z.string(),
        error: z.string().optional(),
      }),
    ),
  }),
});

export const retirementStatusRpc = defineRpc({ // 计算 Magpie 安全退场实时清单（§4.2.2/§4.4）
  name: "pcc.retirement.status",
  input: z.object({}),
  output: z.object({
    safeToRetire: z.boolean(),
    activePort: z.number().int(),
    blockers: z.array(
      z.object({
        kind: z.enum([
          "target_magpie_ref",
          "target_drift_or_unverified",
          "target_parse_error",
          "enabled_magpie_mcp",
        ]),
        targetOrServerId: z.string(),
        detail: z.string(),
      }),
    ),
    targets: z.array(TargetInspectionSchema),
    unmanagedMagpieClients: z.array(z.string()),
  }),
});

// ==================== 7. 跨工具快速导入契约（QI-01 / QI-02 共享可扩展结构） ====================

export const ImportSourceIdSchema = z.enum([ // 受支持的外部工具与本机来源枚举（含 QI-02 预留的 paseo 与 cc_switch）
  "claude",
  "codex",
  "opencode",
  "pi",
  "agy",
  "magpie",
  "paseo",
  "cc_switch",
]);
export type ImportSourceId = z.infer<typeof ImportSourceIdSchema>; // 导入来源 ID 类型

export const ImportItemKindSchema = z.enum(["mcp", "provider", "routing_group"]); // 改动原因：扩展导入条目类别支持路由组；业务背景：支持 Magpie 路由组与 zcode 统一预览与提交（T01b）；影响范围：shared/rpc.ts、imports/、QuickImportModal.tsx
export type ImportItemKind = z.infer<typeof ImportItemKindSchema>; // 导入条目类别类型

export const ImportPreviewStatusSchema = z.enum([ // 预览条目五态判定枚举（CONTRACT1/2）
  "new",
  "existing",
  "conflict",
  "needs_credentials",
  "unsupported",
]);
export type ImportPreviewStatus = z.infer<typeof ImportPreviewStatusSchema>; // 预览条目状态类型

export const ImportSourceStatusSchema = z.enum(["ready", "missing", "error"]); // 来源级扫描状态（就绪/未检测到/读取失败）
export type ImportSourceStatus = z.infer<typeof ImportSourceStatusSchema>; // 来源级状态类型

export const ImportPreviewSkipCodeSchema = z.enum([ // 改动原因：结构化预览跳过原因枚举；业务背景：精确区分 zcode on 三态、重复 loginId、路径越界、非白名单目标与非静态凭据（T01b）；影响范围：shared/rpc.ts、imports/
  "SKIP_DISABLED_OR_UNENABLED",
  "DUPLICATE_LOGIN_ID",
  "INVALID_SOURCE_PATH",
  "UNTRUSTED_TARGET",
  "NON_STATIC_CREDENTIAL",
]);
export type ImportPreviewSkipCode = z.infer<typeof ImportPreviewSkipCodeSchema>; // 预览跳过原因枚举类型

export const ImportApplyItemCodeSchema = z.enum([ // 改动原因：结构化单条目提交错误/跳过码枚举；业务背景：标识冲突跳过、依赖缺失、源漂移及 Vault/Config 写入失败（T01b）；影响范围：shared/rpc.ts、imports/
  "CONFLICT_SKIPPED",
  "DEPENDENCY_MISSING",
  "SOURCE_DRIFT",
  "VAULT_WRITE_FAILED",
  "CONFIG_WRITE_FAILED",
]);
export type ImportApplyItemCode = z.infer<typeof ImportApplyItemCodeSchema>; // 单条目提交结果码类型

export const ImportPreviewItemSchema = z.object({ // 单条脱敏预览条目契约（绝不含命令参数/env/header/query 原文，严禁 maskedSecret）
  itemId: z.string().min(1), // 预览会期内稳定唯一条目标识
  sourceId: ImportSourceIdSchema, // 所属工具来源 ID
  kind: ImportItemKindSchema, // 条目类别（mcp / provider / routing_group）
  safeName: z.string().min(1), // 脱敏后的展示名称
  normalizedKey: z.string().min(1), // 规范化去重键（MCP 为小写 serverId，路由组为小写 modelAlias）
  transportOrProtocol: z.string().min(1), // 传输或协议标签（stdio/http/sse、provider 协议或 routing_group）
  status: ImportPreviewStatusSchema, // 预览判定状态
  selectable: z.boolean(), // UI 是否允许用户勾选
  defaultSelected: z.boolean(), // UI 打开预览时是否默认勾选
  endpointHint: z.string().optional(), // 脱敏端点或命令名提示（不含 query/userinfo/args/secrets）
  detailNote: z.string().optional(), // 脱敏中文状态说明
  needsCredentials: z.boolean(), // 是否存在未解析环境变量或待补齐凭据
  hasSecrets: z.boolean(), // 是否含需写入 SecretsVault 的敏感字段
  sourceDisabled: z.boolean(), // 源工具中是否处于禁用状态
  modelMetadata: z.array(ProviderModelMetadataSchema).optional(), // PQS-04B：安全规范化后的逐模型元数据摘要（仅合法 Provider 条目回显）
  dependencyIds: z.array(z.string().min(1)).optional(), // 改动原因：路由组依赖的候选账号 itemId 列表；业务背景：前端与服务端据此识别依赖完整性（T01b）；影响范围：shared/rpc.ts、imports/
  dependencyGroups: z
    .array(
      z.object({
        memberLabel: z.string().optional(),
        candidateIds: z.array(z.string().min(1)),
      }),
    )
    .optional(), // 改动原因：按源成员顺序直出各成员独立候选集，供前端精准消歧（P1-7）；影响范围：shared/rpc.ts、imports/service.ts、quick-import-helpers.ts
  secretStatus: z.enum(["present", "missing"]).optional(), // 改动原因：零明文/零掩码凭据存在性指示；业务背景：替代 maskedSecret 安全标示凭据就绪态（T01b）；影响范围：shared/rpc.ts、imports/
  skipCode: ImportPreviewSkipCodeSchema.optional(), // 改动原因：结构化跳过原因码；业务背景：供单测与前端精准判定跳过原因（T01b）；影响范围：shared/rpc.ts、imports/
});
export type ImportPreviewItem = z.infer<typeof ImportPreviewItemSchema>; // 预览条目类型

export const ImportSourcePreviewSchema = z.object({ // 单个来源工具的扫描预览分组
  sourceId: ImportSourceIdSchema, // 来源工具 ID
  displayName: z.string().min(1), // 面向用户的工具展示名称
  status: ImportSourceStatusSchema, // 来源状态（单源失败仅标记自身 error）
  fileDisplayHint: z.string().min(1), // 脱敏配置文件路径提示
  errorCode: z.enum(["INVALID_SOURCE_PATH"]).optional(), // 改动原因：来源级结构化路径校验错误码；业务背景：标识 Magpie 符号链接或 TOCTOU 路径拒绝（T01b）；影响范围：shared/rpc.ts、imports/
  errorMessage: z.string().optional(), // 脱敏后的来源读取/解析错误提示（绝不含原文）
  items: z.array(ImportPreviewItemSchema), // 该来源检出的条目清单
});
export type ImportSourcePreview = z.infer<typeof ImportSourcePreviewSchema>; // 来源预览分组类型

export const importPreviewRpc = defineRpc({ // 严格只读发现与预览多工具可导入配置（零写盘、零敏感原文回传）
  name: "pcc.import.preview",
  input: z
    .object({
      sourceIds: z.array(ImportSourceIdSchema).optional(), // 可选筛选来源列表（省略则扫描全部已注册来源）
      kinds: z.array(ImportItemKindSchema).optional(), // 可选筛选条目类别（供 QI-02/T01b 扩展）
    })
    .strict(), // 改动原因：启用 strict 严格拒绝未声明键（如 sourceDir）；业务背景：锁死物理路径边界，禁止客户端覆盖扫描目录（T01b）；影响范围：shared/rpc.ts
  output: z.object({
    ok: z.literal(true), // 只读扫描本身始终结构化返回各源独立状态
    previewToken: z.string().min(1), // 5 分钟 TTL、进程内限容淘汰的预览令牌
    expiresAt: z.string().min(1), // 预览过期 ISO 时间戳
    sources: z.array(ImportSourcePreviewSchema), // 各来源工具扫描分组
  }),
});

export const ImportApplyOutcomeSchema = z.enum([ // 单条目提交结果枚举
  "imported",
  "existing",
  "conflict",
  "stale",
  "unsupported",
  "failed",
]);
export type ImportApplyOutcome = z.infer<typeof ImportApplyOutcomeSchema>; // 单条目提交结果类型

export const importApplyRpc = defineRpc({ // 显式确认批量写入所选配置（写锁内二次判重、校验漂移与失败清理孤立 SecretRef）
  name: "pcc.import.apply",
  input: z.object({
    previewToken: z.string().min(1), // 必须关联有效预览令牌
    itemIds: z.array(z.string().min(1)).min(1), // 用户勾选提交的条目 ID 列表
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      summary: z.object({
        imported: z.number().int().nonnegative(),
        existing: z.number().int().nonnegative(),
        conflict: z.number().int().nonnegative(),
        stale: z.number().int().nonnegative(),
        unsupported: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
      }),
      results: z.array(
        z.object({
          itemId: z.string().min(1),
          sourceId: ImportSourceIdSchema,
          kind: ImportItemKindSchema,
          safeName: z.string().min(1),
          outcome: ImportApplyOutcomeSchema,
          code: ImportApplyItemCodeSchema.optional(), // 改动原因：单条目结构化错误/跳过码；业务背景：区分 CONFLICT_SKIPPED、DEPENDENCY_MISSING、VAULT_WRITE_FAILED 等结果（T01b）；影响范围：shared/rpc.ts、imports/
          message: z.string().optional(),
        }),
      ),
      bySource: z.array(
        z.object({
          sourceId: ImportSourceIdSchema,
          displayName: z.string().min(1),
          imported: z.number().int().nonnegative(),
          existing: z.number().int().nonnegative(),
          conflict: z.number().int().nonnegative(),
          stale: z.number().int().nonnegative(),
          unsupported: z.number().int().nonnegative(),
          failed: z.number().int().nonnegative(),
        }),
      ),
      rollbackWarnings: z.array(z.string()).optional(), // 改动原因：预留成功态可选补偿告警列表（T01b）；影响范围：shared/rpc.ts
    }),
    z.object({
      ok: z.literal(false),
      code: z.enum([ // 改动原因：扩展批级失败码支持未知 itemId、三文件源漂移与路径越界（T01b）；影响范围：shared/rpc.ts、imports/
        "PREVIEW_EXPIRED",
        "PREVIEW_NOT_FOUND",
        "SOURCE_DRIFT",
        "INVALID_SELECTION",
        "UNKNOWN_ITEM_ID",
        "INVALID_SOURCE_PATH",
        "APPLY_WRITE_FAILED",
      ]),
      invalidItemIds: z.array(z.string().min(1)).optional(), // 改动原因：当 code === UNKNOWN_ITEM_ID 时回传非法或篡改条目 ID 列表（T01b）；影响范围：shared/rpc.ts、imports/
      rollbackWarnings: z.array(z.string()).optional(), // 改动原因：当 Config 写入失败触发 Vault 补偿时回传残余告警（分支 A 为 []，分支 B 含 vault_cleanup_failed:provider:<accountId>）（T01b）；影响范围：shared/rpc.ts、imports/
      message: z.string().min(1),
    }),
  ]),
});

// ==================== 8. 实时事件推送订阅（T0 Core） ====================

export const eventsStreamSubscription = defineSubscription({ // 统一运行态与状态变更推送流（无明文凭据）
  name: "pcc.events.stream",
  input: z.object({}),
  event: z.object({
    kind: z.enum(["runtime_changed", "target_changed", "tx_updated", "mcp_changed", "providers_changed", "hooks_changed"]),
    ts: z.string(),
    summary: z.string(),
  }),
});

export const pccContracts = { // 聚合导出全部 T0+M1..M4+Imports RPC 契约供前后端统一引用
  cliScan: cliScanRpc,
  cliDetectBinaries: cliDetectBinariesRpc, // B1b：导出本机 CLI 二进制只读探测 RPC
  cliPreviewTakeover: cliPreviewTakeoverRpc,
  cliTakeover: cliTakeoverRpc,
  cliRestore: cliRestoreRpc,
  cliSnapshots: cliSnapshotsRpc,
  txGet: txGetRpc,
  runtimeStatus: runtimeStatusRpc,
  runtimeRestart: runtimeRestartRpc,
  runtimeRotateToken: runtimeRotateTokenRpc,
  oauthStart: oauthStartRpc,
  oauthSubmitCallback: oauthSubmitCallbackRpc,
  oauthStatus: oauthStatusRpc,
  oauthCancel: oauthCancelRpc,
  providersList: providersListRpc,
  providersGetQuotas: providersGetQuotasRpc, // 新增只读脱敏剩余额度查询 RPC
  providersDiscoverModels: providersDiscoverModelsRpc,
  providersProbeDraft: providersProbeDraftRpc, // B1a：导出未落盘供应商草稿连通探测 RPC
  providersUpsertAccount: providersUpsertAccountRpc,
  providersDeleteAccount: providersDeleteAccountRpc,
  providersToggleAccount: providersToggleAccountRpc,
  providersTestAccount: providersTestAccountRpc,
  providersUpsertGroup: providersUpsertGroupRpc,
  providersTestGroup: providersTestGroupRpc, // 改动原因：导出新增路由组试跑 RPC 契约；影响范围：shared/rpc.ts
  providersDeleteGroup: providersDeleteGroupRpc,
  providersToggleGroup: providersToggleGroupRpc, // B1a：导出轻量启停路由组 RPC
  providersPreviewGroup: providersPreviewGroupRpc, // B1a：导出只读路由组干跑预览 RPC
  providersGatewayEvents: providersGatewayEventsRpc,
  providersDebugBridge: providersDebugBridgeRpc, // P4-A：导出协议转换调试台 RPC
  mcpList: mcpListRpc,
  mcpGetServer: mcpGetServerRpc, // B1a：导出脱敏 MCP 单服务配置读取 RPC
  mcpProbeDraft: mcpProbeDraftRpc, // B1a：导出零落盘 MCP 草稿探测 RPC
  mcpListToolSchemas: mcpListToolSchemasRpc, // P4-A：导出 MCP 工具元数据列表 RPC
  mcpCallTool: mcpCallToolRpc, // P4-A：导出受控 MCP 工具调试调用 RPC
  mcpUpsertServer: mcpUpsertServerRpc,
  mcpSetServerEnabled: mcpSetServerEnabledRpc, // B1a：收敛既有启停 RPC 至 pccContracts（保留独立导出向后兼容）
  mcpDeleteServer: mcpDeleteServerRpc,
  mcpRestartServer: mcpRestartServerRpc,
  mcpSetEndpointMode: mcpSetEndpointModeRpc,
  mcpSetToolPolicy: mcpSetToolPolicyRpc,
  mcpImportMagpiePreview: mcpImportMagpiePreviewRpc,
  mcpImportMagpieApply: mcpImportMagpieApplyRpc,
  skillsList: skillsListRpc,
  skillsToggleLink: skillsToggleLinkRpc,
  skillsReadDoc: skillsReadDocRpc,
  skillsSaveDoc: skillsSaveDocRpc,
  skillsCreateDoc: skillsCreateDocRpc, // B1b：导出安全新建 Skill 文档模板与可选软链 RPC
  hooksList: hooksListRpc,
  hooksPreviewCliGroup: hooksPreviewCliGroupRpc, // 改动原因：导出 Hooks 保存前预览 RPC 契约（T02b-2）；影响范围：shared/rpc.ts
  hooksCreateCliGroup: hooksCreateCliGroupRpc, // B1b：导出新建受管 user Hook 组 RPC
  hooksUpdateCliGroup: hooksUpdateCliGroupRpc,
  hooksValidateEntry: hooksValidateEntryRpc, // B1b：导出纯只读 Hook 规则校验 RPC
  hooksTogglePaseoRule: hooksTogglePaseoRuleRpc,
  retirementSelfCheck: retirementSelfCheckRpc,
  retirementStatus: retirementStatusRpc,
  importPreview: importPreviewRpc,
  importApply: importApplyRpc,
  eventsStream: eventsStreamSubscription,
} as const;
