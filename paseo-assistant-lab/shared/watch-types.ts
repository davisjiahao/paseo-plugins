import { z } from "zod";

export const WATCH_CARD_KIND = "assistant-lab-watch-card";
export const WATCH_CARD_VERSION = 1;

/** 数据摄入来源：严格区分原生宿主 SDK 事件/快照与隔离合成夹具，禁止混称宿主接通 */
export const watchIngestOriginSchema = z.enum([
  "sdk_hook",
  "sdk_snapshot",
  "isolated_fixture",
]);
export type WatchIngestOrigin = z.infer<typeof watchIngestOriginSchema>;

/** 会话在并行看护中的角色：只读评审/QA 绝不按写者判定代码冲突 */
export const watchSessionRoleSchema = z.enum([
  "writer",
  "lead",
  "reviewer",
  "qa",
  "readonly",
  "ordinary_chat",
]);
export type WatchSessionRole = z.infer<typeof watchSessionRoleSchema>;

/** 事项生命周期阶段（严格区分，禁止把等待/失联/过期冒充完成或卡死） */
export const watchMatterStageSchema = z.enum([
  "queued",
  "running",
  "awaiting_permission",
  "waiting_upstream",
  "failed",
  "dev_done_pending_qa",
  "verified",
  "merged",
  "released",
  "effect_verified",
  "unknown_stale",
]);
export type WatchMatterStage = z.infer<typeof watchMatterStageSchema>;

/** 四级风险 + 证据不足未知 */
export const watchRiskLevelSchema = z.enum([
  "parallel_safe",
  "potential_overlap",
  "substantive_conflict",
  "high_risk_duplicate",
  "unknown",
]);
export type WatchRiskLevel = z.infer<typeof watchRiskLevelSchema>;

/** 隔离协调状态机（严格区分 建议 / 已请求 / 送达 / 双方确认 / 实际停止重叠 / 已验收） */
export const watchCoordinationPhaseSchema = z.enum([
  "suggested",
  "requested",
  "delivered",
  "partial_failed",
  "receipt_unknown",
  "both_confirmed",
  "overlap_stopped",
  "verified",
  "reconflicted",
]);
export type WatchCoordinationPhase = z.infer<typeof watchCoordinationPhaseSchema>;

/** 单边模拟接收端投递与确认状态 */
export const watchSideDeliveryStatusSchema = z.enum([
  "pending",
  "delivered",
  "confirmed",
  "failed",
  "receipt_unknown",
]);
export type WatchSideDeliveryStatus = z.infer<typeof watchSideDeliveryStatusSchema>;

/** 文件行段修改描述（用于区分同文件不同行 vs 同段双写） */
export const watchFileHunkSchema = z.object({
  path: z.string().min(1),
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  symbol: z.string().min(1).optional(),
});
export type WatchFileHunk = z.infer<typeof watchFileHunkSchema>;

/** 交付前动作与目标（用于识别高危重复发布/合入/外发） */
export const watchPlannedActionSchema = z.object({
  kind: z.enum(["merge", "publish", "deploy", "external_notify", "ticket"]),
  target: z.string().min(1),
  summary: z.string().min(1),
});
export type WatchPlannedAction = z.infer<typeof watchPlannedActionSchema>;

/** 单个可核验依据条目 */
export const watchEvidenceItemSchema = z.object({
  id: z.string().min(1),
  source: z.enum([
    "sdk_hook",
    "sdk_snapshot",
    "diff_evidence",
    "intent_evidence",
    "action_evidence",
    "receiver_readback",
    "isolated_fixture",
  ]),
  sessionId: z.string().min(1),
  label: z.string().min(1),
  detail: z.string().min(1),
  observedAt: z.string().min(1),
});
export type WatchEvidenceItem = z.infer<typeof watchEvidenceItemSchema>;

/** 隔离或原生观察到的单条会话事实输入 */
export const watchSessionObservationSchema = z.object({
  eventId: z.string().min(1),
  ingestOrigin: watchIngestOriginSchema,
  hostId: z.string().min(1),
  sessionId: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  parentAgentId: z.string().min(1).nullable().optional(),
  handoffFromSessionId: z.string().min(1).nullable().optional(),
  /** 显式事项键（同根多事或跨会话归并时优先使用） */
  matterKey: z.string().min(1).optional(),
  /** 仓库根路径或项目唯一标识（用于区分同名异仓与同仓多 worktree） */
  repoRoot: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  worktreePath: z.string().min(1).optional(),
  baseRef: z.string().min(1).optional(),
  baseSha: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  role: watchSessionRoleSchema.default("writer"),
  isOrdinaryChat: z.boolean().default(false),
  /** 原始会话标题 */
  title: z.string().default(""),
  /** 用户手工命名（最高优先级，稳定短标题优先采用） */
  manualTitle: z.string().trim().min(1).optional(),
  goal: z.string().optional(),
  completedSummary: z.string().optional(),
  /** 会话原始运行状态 */
  sessionStatus: z
    .enum(["queued", "initializing", "running", "idle", "error", "closed"])
    .default("idle"),
  /** 细粒度生命周期阶段（若宿主/观测已知） */
  lifecycleStage: watchMatterStageSchema.optional(),
  requiresAttention: z.boolean().default(false),
  attentionReason: z
    .enum(["finished", "error", "permission", "upstream", "none"])
    .nullable()
    .optional(),
  blocker: z.string().nullable().optional(),
  waitingOn: z.string().nullable().optional(),
  nextStep: z.string().optional(),
  turnId: z.string().min(1).nullable().optional(),
  sourceSeq: z.number().int().nonnegative().default(0),
  observedAt: z.string().min(1),
  lastActivityAt: z.string().min(1).optional(),
  connectivity: z.enum(["online", "stale", "disconnected"]).default("online"),
  evidenceSufficient: z.boolean().default(true),
  missingEvidenceReasons: z.array(z.string().min(1)).default([]),
  /** 开工前意图与计划范围 */
  plannedFiles: z.array(z.string().min(1)).default([]),
  plannedEntrypoints: z.array(z.string().min(1)).default([]),
  plannedInterfaces: z.array(z.string().min(1)).default([]),
  dependencies: z.array(z.string().min(1)).default([]),
  intentSummary: z.string().optional(),
  /** 开发中真实差异：区分同基线继承差异与本会话自身新增修改 */
  inheritedFiles: z.array(z.string().min(1)).default([]),
  ownModifiedHunks: z.array(watchFileHunkSchema).default([]),
  untrackedFiles: z.array(z.string().min(1)).default([]),
  touchedEntrypoints: z.array(z.string().min(1)).default([]),
  touchedInterfaces: z.array(z.string().min(1)).default([]),
  /** 交付前动作与目标 */
  plannedActions: z.array(watchPlannedActionSchema).default([]),
  /** 可选附加证据条目 */
  extraEvidence: z.array(watchEvidenceItemSchema).default([]),
});
export type WatchSessionObservation = z.infer<typeof watchSessionObservationSchema>;
export type WatchSessionObservationInput = z.input<typeof watchSessionObservationSchema>;

/** 独立授权状态（严禁与旧 V1 自动办理授权混用） */
export const watchAuthorizationStateSchema = z.object({
  enabled: z.boolean().default(false),
  watchGeneration: z.number().int().nonnegative().default(0),
  hostId: z.string().min(1).nullable().default(null),
  assistantAgentId: z.string().min(1).nullable().default(null),
  assistantWorkspaceId: z.string().min(1).nullable().default(null),
  /** 协调通道权限：默认 none（仅建议）；仅隔离实验显式授予 isolated_mock_only */
  coordinationChannelMode: z
    .enum(["none", "isolated_mock_only"])
    .default("none"),
  authorizedSessionIds: z.array(z.string().min(1)).default([]),
  authorizedAt: z.string().nullable().default(null),
  revokedAt: z.string().nullable().default(null),
});
export type WatchAuthorizationState = z.infer<typeof watchAuthorizationStateSchema>;

/** 归并后的事项记录 */
export const watchMatterRecordSchema = z.object({
  matterId: z.string().min(1),
  hostId: z.string().min(1),
  matterKey: z.string().min(1),
  primarySessionId: z.string().min(1),
  workspaceId: z.string().nullable(),
  repoRoot: z.string().nullable(),
  projectId: z.string().nullable(),
  baseSha: z.string().nullable(),
  /** 稳定短标题（手动命名优先，不随进展文案抖动） */
  shortTitle: z.string().min(1),
  manualTitle: z.string().nullable(),
  originalTitle: z.string(),
  titleHistory: z.array(z.string()),
  goal: z.string(),
  completedSummary: z.string(),
  stage: watchMatterStageSchema,
  stageLabel: z.string().min(1),
  parentIdleChildRunning: z.boolean(),
  blocker: z.string().nullable(),
  waitingOn: z.string().nullable(),
  nextStep: z.string(),
  connectivity: z.enum(["online", "stale", "disconnected"]),
  stale: z.boolean(),
  evidenceVersion: z.number().int().positive(),
  evidenceSufficient: z.boolean(),
  missingEvidenceReasons: z.array(z.string()),
  sessionIds: z.array(z.string().min(1)),
  activeSubagentIds: z.array(z.string().min(1)),
  reviewerSessionIds: z.array(z.string().min(1)),
  ingestOrigins: z.array(watchIngestOriginSchema),
  evidenceItems: z.array(watchEvidenceItemSchema),
  firstSeenSeq: z.number().int().nonnegative(),
  lastChangeSeq: z.number().int().nonnegative(),
  updatedAt: z.string().min(1),
});
export type WatchMatterRecord = z.infer<typeof watchMatterRecordSchema>;

/** 冲突双方摘要 */
export const watchConflictSideSchema = z.object({
  sessionId: z.string().min(1),
  matterId: z.string().min(1),
  shortTitle: z.string().min(1),
  originalTitle: z.string(),
  workspaceId: z.string().nullable(),
  repoRoot: z.string().nullable(),
  worktreePath: z.string().nullable(),
  baseSha: z.string().nullable(),
  role: watchSessionRoleSchema,
});
export type WatchConflictSide = z.infer<typeof watchConflictSideSchema>;

/** 建议分工方案 */
export const watchDivisionSuggestionSchema = z.object({
  scopeKey: z.string().min(1),
  scopeLabel: z.string().min(1),
  ownerSessionId: z.string().min(1),
  ownerShortTitle: z.string().min(1),
  ownerDuty: z.string().min(1),
  otherSessionId: z.string().min(1),
  otherShortTitle: z.string().min(1),
  otherKeepDuty: z.string().min(1),
  stopCondition: z.string().min(1),
  nonGoals: z.string().min(1),
});
export type WatchDivisionSuggestion = z.infer<typeof watchDivisionSuggestionSchema>;

/** 单边隔离协调回执记录 */
export const watchSideReceiptSchema = z.object({
  sessionId: z.string().min(1),
  shortTitle: z.string().min(1),
  status: watchSideDeliveryStatusSchema,
  writeCount: z.number().int().nonnegative(),
  readBackVerified: z.boolean(),
  receiverFilePath: z.string().nullable(),
  deliveredAt: z.string().nullable(),
  confirmedAt: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type WatchSideReceipt = z.infer<typeof watchSideReceiptSchema>;

/** 隔离协调记录 */
export const watchCoordinationRecordSchema = z.object({
  coordinationKey: z.string().min(1),
  conflictId: z.string().min(1),
  hostId: z.string().min(1),
  assistantAgentId: z.string().min(1),
  watchGeneration: z.number().int().nonnegative(),
  scopeKey: z.string().min(1),
  evidenceVersion: z.number().int().positive(),
  phase: watchCoordinationPhaseSchema,
  ownerSessionId: z.string().min(1),
  otherSessionId: z.string().min(1),
  sides: z.record(z.string(), watchSideReceiptSchema),
  overlapStoppedObservedAt: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  channelGapReason: z.string().nullable(),
  requestIds: z.array(z.string().min(1)),
  updatedAt: z.string().min(1),
});
export type WatchCoordinationRecord = z.infer<typeof watchCoordinationRecordSchema>;

/** 已确认分工的受保护交付动作目标 */
export const watchSettledActionSchema = z.object({
  kind: watchPlannedActionSchema.shape.kind,
  target: z.string().min(1),
});
export type WatchSettledAction = z.infer<typeof watchSettledActionSchema>;

/** 冲突分析/预览阶段按 conflictId+evidenceVersion 锁定的分类目标（确认分工时仅用此集合截取基线） */
export const watchPreviewTargetsSchema = z.object({
  scopeKind: z.enum(["action", "code", "plan"]),
  repoRoot: z.string().nullable().default(null),
  files: z.array(z.string()).default([]),
  entrypoints: z.array(z.string()).default([]),
  interfaces: z.array(z.string()).default([]),
  dependencies: z.array(z.string()).default([]),
  actions: z.array(watchSettledActionSchema).default([]),
});
export type WatchPreviewTargets = z.infer<typeof watchPreviewTargetsSchema>;

/** 风险与冲突条目 */
export const watchConflictRecordSchema = z.object({
  conflictId: z.string().min(1),
  hostId: z.string().min(1),
  scopeKey: z.string().min(1),
  riskLevel: watchRiskLevelSchema,
  /** 高亮标题与摘要 */
  headline: z.string().min(1),
  impact: z.string().min(1),
  /** 明确区分事实依据与推断 */
  facts: z.array(z.string().min(1)),
  inference: z.string().min(1),
  missingEvidence: z.array(z.string()).default([]),
  sides: z.tuple([watchConflictSideSchema, watchConflictSideSchema]),
  suggestion: watchDivisionSuggestionSchema,
  /** 本次预览实际选中的分类目标（确认分工时仅用此锁定集合，禁止事后重算双方全量交集） */
  previewTargets: watchPreviewTargetsSchema.optional(),
  evidenceVersion: z.number().int().positive(),
  /** 本次冲突快照指纹（任何变动都会触发证据版本升级并阻断旧确认） */
  evidenceFingerprint: z.string().min(1),
  reconflictAfterSettlement: z.boolean().default(false),
  snoozedAtVersion: z.number().int().positive().nullable().default(null),
  snoozedRiskLevel: watchRiskLevelSchema.nullable().default(null),
  coordinationPhase: watchCoordinationPhaseSchema.default("suggested"),
  activeCoordinationKey: z.string().nullable().default(null),
  lastChangeSeq: z.number().int().nonnegative(),
  updatedAt: z.string().min(1),
});
export type WatchConflictRecord = z.infer<typeof watchConflictRecordSchema>;

/** 离开后增量简报快照 */
export const watchBriefingSnapshotSchema = z.object({
  briefingId: z.string().min(1),
  hostId: z.string().min(1),
  assistantAgentId: z.string().nullable(),
  watermarkKind: z.enum(["first_view_no_prior_watermark", "since_last_view"]),
  lastViewedAt: z.string().nullable(),
  lastViewedSeq: z.number().int().nonnegative(),
  currentSeq: z.number().int().nonnegative(),
  generatedAt: z.string().min(1),
  isolatedNotice: z.string().min(1),
  channelAvailable: z.boolean(),
  channelGapReason: z.string().nullable(),
  needsDecisionConflicts: z.array(watchConflictRecordSchema),
  snoozedConflicts: z.array(watchConflictRecordSchema),
  settledConflicts: z.array(watchConflictRecordSchema),
  newRiskOrBlockerMatters: z.array(watchMatterRecordSchema),
  normalChangedMatters: z.array(watchMatterRecordSchema),
  allMatters: z.array(watchMatterRecordSchema),
  ignoredOrdinaryChatCount: z.number().int().nonnegative(),
});
export type WatchBriefingSnapshot = z.infer<typeof watchBriefingSnapshotSchema>;

/** 原生时间线卡片载荷（assistant-lab-watch-card v1） */
export const watchTimelineCardDataSchema = z.object({
  cardId: z.string().min(1),
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  watchGeneration: z.number().int().nonnegative(),
  briefing: watchBriefingSnapshotSchema,
  createdAt: z.string().min(1),
});
export type WatchTimelineCardData = z.infer<typeof watchTimelineCardDataSchema>;

/** 单写者维度（会话 + 规范化工作树）确认时刻基线桶，防止同事项新写者借用队友旧基线 */
export const watchSettledWriterBaselineSchema = z.object({
  sessionId: z.string().min(1),
  worktreePath: z.string().nullable().default(null),
  hunks: z.array(watchFileHunkSchema).default([]),
  untrackedFiles: z.array(z.string()).default([]),
  touchedEntrypoints: z.array(z.string()).default([]),
  touchedInterfaces: z.array(z.string()).default([]),
  plannedActions: z.array(watchPlannedActionSchema).default([]),
});
export type WatchSettledWriterBaseline = z.infer<typeof watchSettledWriterBaselineSchema>;

/** 确认分工时刻单侧在受保护范围内的差异基线快照 */
export const watchSettledSideBaselineSchema = z.object({
  hunks: z.array(watchFileHunkSchema).default([]),
  untrackedFiles: z.array(z.string()).default([]),
  touchedEntrypoints: z.array(z.string()).default([]),
  touchedInterfaces: z.array(z.string()).default([]),
  plannedActions: z.array(watchPlannedActionSchema).default([]),
  /** 按写者 (sessionId, worktreePath) 分桶保存的基线快照 */
  writers: z.array(watchSettledWriterBaselineSchema).optional(),
});
export type WatchSettledSideBaseline = z.infer<typeof watchSettledSideBaselineSchema>;

/** 已确认分工范围及确认基线记录（精确绑定本次确认的 scopeKey，不涵盖范围外改动） */
export const watchSettledScopeSchema = z.object({
  conflictId: z.string().min(1),
  hostId: z.string().min(1).optional(),
  scopeKey: z.string().min(1),
  scopeKind: z.enum(["action", "code", "plan"]).optional(),
  /** code/plan 类型的规范化仓库根（用于跨仓同名路径隔离）；action 类型为 null */
  repoRoot: z.string().nullable().optional(),
  ownerSessionId: z.string().min(1),
  otherSessionId: z.string().min(1),
  ownerMatterId: z.string().min(1).optional(),
  otherMatterId: z.string().min(1).optional(),
  coordinationKey: z.string().min(1).optional(),
  reservedFiles: z.array(z.string()),
  reservedEntrypoints: z.array(z.string()),
  reservedInterfaces: z.array(z.string()),
  reservedDependencies: z.array(z.string()).default([]),
  reservedActions: z.array(watchSettledActionSchema).default([]),
  nonOwnerBaseline: watchSettledSideBaselineSchema.optional(),
  ownerBaseline: watchSettledSideBaselineSchema.optional(),
  settledAtVersion: z.number().int().positive(),
  /** 原槽已使用过的最高冲突版本号（违约回退/清空后再单写重开时保证严格升版） */
  lastConflictVersion: z.number().int().positive().optional(),
  settledAt: z.string().min(1),
  /** 原协调键是否处于未违约活跃态（首次违约后置 false 且旧协调键永久失效） */
  active: z.boolean(),
  /** 保护范围与确认基线是否继续生效（与旧协调键有效性解耦，回退至基线后仍保原槽与覆盖） */
  protectionActive: z.boolean().default(true),
});
export type WatchSettledScope = z.infer<typeof watchSettledScopeSchema>;

/** 持久化在 store 中的 watch 状态切片 */
export const persistedWatchStateSchema = z.object({
  auth: watchAuthorizationStateSchema.default({
    enabled: false,
    watchGeneration: 0,
    hostId: null,
    assistantAgentId: null,
    assistantWorkspaceId: null,
    coordinationChannelMode: "none",
    authorizedSessionIds: [],
    authorizedAt: null,
    revokedAt: null,
  }),
  changeSeq: z.number().int().nonnegative().default(0),
  lastViewedSeq: z.number().int().nonnegative().default(0),
  lastViewedAt: z.string().nullable().default(null),
  processedEventIds: z.array(z.string()).default([]),
  sessions: z.record(z.string(), watchSessionObservationSchema).default({}),
  matters: z.record(z.string(), watchMatterRecordSchema).default({}),
  conflicts: z.record(z.string(), watchConflictRecordSchema).default({}),
  coordinations: z.record(z.string(), watchCoordinationRecordSchema).default({}),
  ignoredOrdinaryChatIds: z.array(z.string()).default([]),
  settledScopes: z.record(z.string(), watchSettledScopeSchema).default({}),
});
export type PersistedWatchState = z.infer<typeof persistedWatchStateSchema>;

export function createEmptyPersistedWatchState(): PersistedWatchState {
  return persistedWatchStateSchema.parse({});
}

/** 面向客户端/只读侧栏消费方的公开只读状态 */
export const watchPublicStateSchema = z.object({
  auth: watchAuthorizationStateSchema,
  briefing: watchBriefingSnapshotSchema,
  coordinations: z.array(watchCoordinationRecordSchema),
  sdkCapabilities: z.object({
    nativeHooksSupported: z.literal(true),
    nativeSnapshotsSupported: z.literal(true),
    timelineNavigationSupported: z.literal(false),
    topTabExtensionSupported: z.literal(false),
    topTabGapReason: z.string().min(1),
  }),
});
export type WatchPublicState = z.infer<typeof watchPublicStateSchema>;
