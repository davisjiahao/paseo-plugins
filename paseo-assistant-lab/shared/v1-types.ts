import { z } from "zod";

export const v1ScenarioKindSchema = z.enum([
  "release_followup",
  "deadline_prefill",
  "gentle_insight",
]);
export type V1ScenarioKind = z.infer<typeof v1ScenarioKindSchema>;

export const signalSourceKindSchema = z.enum([
  "mail",
  "github",
  "release",
  "logistics",
  "venue",
  "feedback",
  "host_event",
]);
export type SignalSourceKind = z.infer<typeof signalSourceKindSchema>;

export const signalStatusTagSchema = z.enum([
  "reported",
  "merged",
  "beta",
  "ga_release",
  "manual_replied",
  "resolved",
  "still_failing",
  "plate_changed",
  "deadline_notice",
  "venue_confirmed",
  "workflow_friction",
]);
export type SignalStatusTag = z.infer<typeof signalStatusTagSchema>;

/** 标准化增量信号：仅承载结构化数据与证据引文，严禁携带命令、任意工具名或文件路径 */
export const normalizedSignalSchema = z.object({
  signalId: z.string().trim().min(1).max(128),
  matterId: z.string().trim().min(1).max(128),
  scenario: v1ScenarioKindSchema,
  sourceKind: signalSourceKindSchema,
  sourceLabel: z.string().trim().min(1).max(120),
  sourceRef: z.string().trim().min(1).max(120),
  projectLabel: z.string().trim().min(1).max(120),
  issueRef: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(200),
  quote: z.string().trim().min(1).max(1000),
  timestampIso: z.string().trim().min(1),
  timestampLabel: z.string().trim().min(1).max(64),
  authorLabel: z.string().trim().max(80).default(""),
  statusTag: signalStatusTagSchema,
  releaseChannel: z.enum(["none", "merged_only", "beta", "ga"]).default("none"),
  releaseVersion: z.string().trim().max(32).optional(),
  isForwardedOld: z.boolean().default(false),
  isMuted: z.boolean().default(false),
  deadlineIso: z.string().trim().min(1).optional(),
  recipientTarget: z.string().trim().max(160).optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
});
export type NormalizedSignal = z.infer<typeof normalizedSignalSchema>;

export const v1ActionStateSchema = z.enum([
  "ready",
  "deferred",
  "executing",
  "tested_only",
  "waiting_feedback",
  "uncertain",
  "failed",
  "handled_manually",
  "investigating",
  "resolved",
  "needs_next_step",
  "stopped",
  "prefilled_missing_info",
  "manual_takeover",
  "parked",
  "mockup_ready",
  "brief_ready",
]);
export type V1ActionState = z.infer<typeof v1ActionStateSchema>;

export const v1ActionKindSchema = z.enum([
  "retest_and_reply",
  "retest_only",
  "defer",
  "resume_ready",
  "investigate_readonly",
  "reconcile_outbox_receipt",
  "stop_followup",
  "prefill_deadline",
  "manual_takeover",
  "generate_mockup",
  "generate_brief",
  "park_insight",
  "prepare_handoff",
]);
export type V1ActionKind = z.infer<typeof v1ActionKindSchema>;

export const actionStepRecordSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  detail: z.string().min(1),
  status: z.enum(["done", "current", "failed", "warn"]),
  at: z.string().min(1),
  artifactPath: z.string().min(1).optional(),
});
export type ActionStepRecord = z.infer<typeof actionStepRecordSchema>;

export const artifactRefSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["retest_report", "test_outbox", "prefill_draft", "page_mockup", "dev_brief", "handoff_packet"]),
  label: z.string().min(1),
  relativePath: z.string().min(1),
  sha256: z.string().min(1),
  createdAt: z.string().min(1),
  previewText: z.string().max(1200).optional(),
});
export type ArtifactRef = z.infer<typeof artifactRefSchema>;

/** 服务端强绑定的执行授权：用户仅对看过的宿主、会话、助手代次、事项版本、动作、目标、正文摘要与有效期作一次决定 */
export const actionGrantSchema = z.object({
  grantId: z.string().min(1),
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  handlerKey: z.string().min(1),
  bindingGeneration: z.number().int().nonnegative(),
  authRevision: z.number().int().nonnegative(),
  matterId: z.string().min(1),
  evidenceVersion: z.number().int().positive(),
  actionKind: v1ActionKindSchema,
  target: z.string().min(1),
  bodySha256: z.string().min(1),
  expiresAt: z.string().min(1),
  operationId: z.string().min(1),
});
export type ActionGrant = z.infer<typeof actionGrantSchema>;

/** 持久化操作防重记录（与提醒防重严格分开） */
export const operationIdempotencyRecordSchema = z.object({
  operationKey: z.string().min(1),
  operationId: z.string().min(1),
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  handlerKey: z.string().min(1),
  matterId: z.string().min(1),
  evidenceVersion: z.number().int().positive(),
  actionKind: v1ActionKindSchema,
  target: z.string().min(1),
  bodySha256: z.string().min(1),
  outcome: z.enum([
    "completed",
    "failed",
    "uncertain",
    "preempted_by_user",
    "reconciled",
  ]),
  outboxPath: z.string().nullable().default(null),
  artifactPath: z.string().nullable().default(null),
  recordedAt: z.string().min(1),
});
export type OperationIdempotencyRecord = z.infer<typeof operationIdempotencyRecordSchema>;

/** 持久化提醒防重记录（独立于操作防重，确保单窗口仅提醒本人一次） */
export const reminderIdempotencyRecordSchema = z.object({
  reminderKey: z.string().min(1),
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  matterId: z.string().min(1),
  reminderKind: z.enum(["followup_timeout", "deadline_warning"]),
  dueAt: z.string().min(1),
  notifiedAt: z.string().min(1),
  recipientScope: z.literal("self_only"),
});
export type ReminderIdempotencyRecord = z.infer<typeof reminderIdempotencyRecordSchema>;

/** 可撤销的长期委托规则：默认不开，严格限定触发、对象、允许动作（绝不继承一次性投递权）与停止条件 */
export const standingRuleAllowedActionSchema = z.enum([
  "pdf_blank_page_retest",
  "prepare_reply_draft",
]);
export type StandingRuleAllowedAction = z.infer<typeof standingRuleAllowedActionSchema>;

export const standingRuleSchema = z.object({
  ruleId: z.string().min(1),
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  handlerKey: z.string().min(1),
  bindingGeneration: z.number().int().nonnegative(),
  scopeProject: z.string().trim().min(1).max(64),
  triggerCondition: z.enum(["ga_release_matching_issue"]),
  allowedActions: z.array(standingRuleAllowedActionSchema).min(1),
  forbidsAutoDelivery: z.literal(true),
  stopConditions: z.array(z.string().min(1)).min(1),
  status: z.enum(["draft", "active", "paused", "revoked"]),
  description: z.string().trim().min(1).max(240),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  lastTriggeredAt: z.string().nullable().default(null),
  triggerCount: z.number().int().nonnegative().default(0),
});
export type StandingRule = z.infer<typeof standingRuleSchema>;

/** 单事项 V1 行动态与实物产出记录 */
export const v1MatterStateSchema = z.object({
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  handlerKey: z.string().min(1),
  bindingGeneration: z.number().int().nonnegative(),
  matterId: z.string().min(1),
  scenario: v1ScenarioKindSchema,
  projectLabel: z.string().min(1),
  issueRef: z.string().min(1),
  title: z.string().min(1),
  changeSummary: z.string().min(1),
  impactSummary: z.string().min(1),
  preparedSummary: z.string().min(1),
  targetLabel: z.string().min(1),
  conditionSummary: z.string().min(1),
  primaryActionLabel: z.string().min(1),
  primaryActionKind: v1ActionKindSchema,
  evidenceVersion: z.number().int().positive(),
  baselineReleaseVersion: z.string().nullable().default(null),
  targetReleaseVersion: z.string().nullable().default(null),
  analysisOrigin: z.string().min(1),
  degradedReason: z.string().nullable().default(null),
  actionState: v1ActionStateSchema,
  preparedDraft: z.string().default(""),
  deliveredBodyPreview: z.string().default(""),
  singleQuestion: z.string().nullable().default(null),
  followUpDueAt: z.string().nullable().default(null),
  deadlineAt: z.string().nullable().default(null),
  pendingOperationId: z.string().nullable().default(null),
  pendingOutboxPath: z.string().nullable().default(null),
  pendingOutboxBodySha256: z.string().nullable().default(null),
  lastStatusMessage: z.string().default(""),
  autoPreparedByRuleId: z.string().nullable().default(null),
  isTodoCounted: z.boolean().default(true),
  steps: z.array(actionStepRecordSchema).default([]),
  artifacts: z.array(artifactRefSchema).default([]),
  evidenceSignalIds: z.array(z.string()).default([]),
  updatedAt: z.string().min(1),
});
export type V1MatterState = z.infer<typeof v1MatterStateSchema>;

/** 嵌入原生时间线卡片 data.v1 的可选 V1 扩展（保持 P0 卡片 100% 向后兼容） */
export const v1CardPayloadSchema = z.object({
  scenario: v1ScenarioKindSchema,
  changeSummary: z.string().min(1),
  impactSummary: z.string().min(1),
  preparedSummary: z.string().min(1),
  targetLabel: z.string().min(1),
  conditionSummary: z.string().min(1),
  primaryActionLabel: z.string().min(1),
  primaryActionKind: v1ActionKindSchema,
  initialDraft: z.string().default(""),
  testOutboxNotice: z.string().min(1),
  degradedReason: z.string().nullable().default(null),
  isTodoCounted: z.boolean().default(true),
  deadlineLabel: z.string().nullable().default(null),
  baselineReleaseVersion: z.string().nullable().optional(),
  targetReleaseVersion: z.string().nullable().optional(),
});
export type V1CardPayload = z.infer<typeof v1CardPayloadSchema>;

/** 面向未来侧栏消费的受控只读去重摘要单条（严格脱敏，不含邮件原文、凭据、私有绝对路径） */
export const sidebarSummaryBucketSchema = z.enum([
  "waiting_decision",
  "in_progress",
  "new_discovery",
]);
export type SidebarSummaryBucket = z.infer<typeof sidebarSummaryBucketSchema>;

export const sidebarSummaryItemSchema = z.object({
  matterId: z.string().min(1),
  scenario: v1ScenarioKindSchema,
  bucket: sidebarSummaryBucketSchema,
  title: z.string().min(1).max(160),
  projectLabel: z.string().min(1).max(80),
  issueRef: z.string().min(1).max(40),
  actionState: v1ActionStateSchema,
  statusLabel: z.string().min(1).max(60),
  evidenceVersion: z.number().int().positive(),
  isDeadlineUrgent: z.boolean(),
  updatedAt: z.string().min(1),
});
export type SidebarSummaryItem = z.infer<typeof sidebarSummaryItemSchema>;

/** 受控只读侧栏消费契约：区分宿主切换/失联/停用/未绑定/空数据，严禁覆盖原任务与审批统计 */
export const yuguangSidebarSummarySchema = z.object({
  contractVersion: z.literal(1),
  pluginId: z.literal("paseo-assistant-lab"),
  hostId: z.string().min(1),
  agentId: z.string().nullable(),
  availability: z.enum([
    "ready",
    "disabled",
    "unbound",
    "host_mismatch",
    "disconnected",
    "empty",
  ]),
  stale: z.boolean().default(false),
  isolatedOnly: z.literal(true),
  replacesNativeTaskCounts: z.literal(false),
  replacesApprovalCounts: z.literal(false),
  listeningCountsAsHandled: z.literal(false),
  updatedAt: z.string().min(1),
  counts: z.object({
    waitingDecision: z.number().int().nonnegative(),
    inProgress: z.number().int().nonnegative(),
    newDiscovery: z.number().int().nonnegative(),
  }),
  waitingDecision: z.array(sidebarSummaryItemSchema),
  inProgress: z.array(sidebarSummaryItemSchema),
  newDiscovery: z.array(sidebarSummaryItemSchema),
});
export type YuguangSidebarSummary = z.infer<typeof yuguangSidebarSummarySchema>;

export function buildOperationIdempotencyKey(input: {
  readonly hostId: string;
  readonly agentId: string;
  readonly matterId: string;
  readonly evidenceVersion: number;
  readonly actionKind: V1ActionKind;
  readonly operationId: string;
}): string {
  return [
    encodeURIComponent(input.hostId),
    encodeURIComponent(input.agentId),
    encodeURIComponent(input.matterId),
    `v${input.evidenceVersion}`,
    input.actionKind,
    encodeURIComponent(input.operationId),
  ].join("::");
}

export function buildReminderIdempotencyKey(input: {
  readonly hostId: string;
  readonly agentId: string;
  readonly matterId: string;
  readonly reminderKind: "followup_timeout" | "deadline_warning";
  readonly dueAt: string;
}): string {
  return [
    encodeURIComponent(input.hostId),
    encodeURIComponent(input.agentId),
    encodeURIComponent(input.matterId),
    input.reminderKind,
    encodeURIComponent(input.dueAt),
  ].join("::");
}
