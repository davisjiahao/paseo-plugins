import { z } from "zod";
import {
  standingRuleSchema,
  v1CardPayloadSchema,
  v1MatterStateSchema,
  yuguangSidebarSummarySchema,
} from "./v1-types";

export * from "./v1-types";

export const ASSISTANT_LAB_PLUGIN_ID = "paseo-assistant-lab";
export const ASSISTANT_LAB_CARD_KIND = "assistant-lab-matter-card";
export const ASSISTANT_LAB_CARD_VERSION = 1;
export const DEFAULT_MATTER_ID = "paperboat-export-blank-42";
export const DEFAULT_MISSING_EVIDENCE_MATTER_ID =
  "paperboat-missing-evidence-drill";

export const matterStatusSchema = z.enum([
  "new",
  "watching",
  "followed_up",
  "dismissed",
]);
export type MatterStatus = z.infer<typeof matterStatusSchema>;

export const evidenceItemSchema = z.object({
  id: z.string().min(1),
  source: z.enum(["synthetic_mail", "synthetic_github", "synthetic_release"]),
  sourceLabel: z.string().min(1),
  title: z.string().min(1),
  timestampLabel: z.string().min(1),
  quote: z.string().min(1),
});
export type EvidenceItem = z.infer<typeof evidenceItemSchema>;

export const timelineStepSchema = z.object({
  label: z.string().min(1),
  time: z.string().min(1),
  state: z.enum(["done", "pending", "highlight"]),
});
export type TimelineStep = z.infer<typeof timelineStepSchema>;

export const assistantLabCardDataSchema = z.object({
  cardId: z.string().min(1),
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  matterId: z.string().min(1),
  evidenceVersion: z.number().int().positive(),
  dedupKey: z.string().min(1),
  title: z.string().min(1),
  eyebrow: z.string().min(1),
  projectLabel: z.string().min(1),
  issueRef: z.string().min(1),
  demoNotice: z.string().min(1),
  analysisOrigin: z.string().min(1),
  facts: z.array(z.string().min(1)).min(1),
  suggestion: z.string().min(1),
  whyNow: z.string().min(1),
  timelineSteps: z.array(timelineStepSchema).min(1),
  evidenceItems: z.array(evidenceItemSchema),
  authorizedSummary: z.string().min(1),
  createdAt: z.string().min(1),
  provider: z.string().min(1).optional(),
  handlerKey: z.string().min(1).optional(),
  bindingGeneration: z.number().int().nonnegative().optional(),
  v1: v1CardPayloadSchema.optional(),
});
export type AssistantLabCardData = z.infer<typeof assistantLabCardDataSchema>;

export const sessionBindingSchema = z.object({
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  agentTitle: z.string().default(""),
  provider: z.string().default("unknown"),
  handlerKey: z.string().min(1).optional(),
  handlerSessionId: z.string().min(1).optional(),
  identitySource: z
    .enum(["host_verified", "hook_observed", "unverified"])
    .optional(),
  boundAt: z.string().min(1),
});
export type SessionBinding = z.infer<typeof sessionBindingSchema>;

/** 单助手对单事项的授权元数据（严格不含任何旧提示词预览、原始邮件或人名） */
export const matterAuthorizationSchema = z.object({
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  matterId: z.string().min(1),
  evidenceVersion: z.number().int().positive(),
  provider: z.string().default("unknown"),
  handlerKey: z.string().min(1).optional(),
  bindingGeneration: z.number().int().nonnegative().optional(),
  authRevision: z.number().int().nonnegative().optional(),
  authorized: z.boolean(),
  grantedAt: z.string().nullable(),
  askCount: z.number().int().nonnegative(),
});
export type MatterAuthorization = z.infer<typeof matterAuthorizationSchema>;

/** 切换 ACP 助手后仅提供给新助手的最小必要事项续办描述（不含旧助手原文、人名、授权、历史与草稿） */
export const continuableMatterSchema = z.object({
  hostId: z.string().min(1).optional(),
  matterId: z.string().min(1),
  projectLabel: z.string().min(1),
  issueRef: z.string().min(1),
  title: z.string().min(1),
  evidenceVersion: z.number().int().positive(),
  authorizedSummary: z.string().min(1),
  hasVerifiableEvidence: z.boolean(),
  status: z.enum(["new", "watching", "followed_up"]),
  requiresReauthorization: z.literal(true),
  updatedAt: z.string().min(1),
});
export type ContinuableMatter = z.infer<typeof continuableMatterSchema>;

/** 待确认投递意图状态：严格区分已落盘未确认发出、已追加但落盘失败、回执不明 */
export const pendingDeliveryStatusSchema = z.enum([
  "intent_recorded",
  "appended_unconfirmed",
  "unknown_receipt",
]);
export type PendingDeliveryStatus = z.infer<typeof pendingDeliveryStatusSchema>;

/** timeline.append 已成功但持久化落盘未确认（或回执不明）的可核对记录（防盲重放与静默丢弃） */
export const unconfirmedDeliverySchema = z.object({
  dedupKey: z.string().min(1),
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  matterId: z.string().min(1),
  evidenceVersion: z.number().int().positive(),
  cardId: z.string().min(1),
  timelineSeq: z.number().int().nonnegative().nullable(),
  appendedAt: z.string().min(1),
  persistError: z.string().min(1),
  status: pendingDeliveryStatusSchema.optional(),
  reconcileGap: z.string().optional(),
});
export type UnconfirmedDelivery = z.infer<typeof unconfirmedDeliverySchema>;

export const matterRecordSchema = z.object({
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  matterId: z.string().min(1),
  handlerKey: z.string().min(1).optional(),
  status: matterStatusSchema,
  latestEvidenceVersion: z.number().int().positive(),
  latestCardId: z.string().min(1),
  latestCard: assistantLabCardDataSchema,
  deliveredCardIds: z.array(z.string().min(1)),
  watchRequestedAt: z.string().nullable(),
  followedUpAt: z.string().nullable(),
  dismissedAt: z.string().nullable(),
  suppressedFollowUps: z.number().int().nonnegative(),
  updatedAt: z.string().min(1),
});
export type MatterRecord = z.infer<typeof matterRecordSchema>;

/** 写盘前置待确认意图（在调用 timeline.append 前可靠持久化，用于重启按稳定卡 ID 核对） */
export const pendingDeliveryIntentSchema = z.object({
  dedupKey: z.string().min(1),
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  matterId: z.string().min(1),
  evidenceVersion: z.number().int().positive(),
  handlerKey: z.string().min(1),
  scopeKey: z.string().min(1),
  cardId: z.string().min(1),
  card: assistantLabCardDataSchema,
  nextStatus: z.enum(["new", "followed_up"]),
  preBindingGen: z.number().int().nonnegative(),
  status: pendingDeliveryStatusSchema,
  timelineSeq: z.number().int().nonnegative().nullable(),
  recordedAt: z.string().min(1),
  persistError: z.string().default(""),
  reconcileGap: z.string().optional(),
});
export type PendingDeliveryIntent = z.infer<typeof pendingDeliveryIntentSchema>;

export const focusedTargetSchema = z.object({
  focusId: z.string().min(1),
  focusSeq: z.number().int().positive(),
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  matterId: z.string().min(1),
  cardId: z.string().min(1),
  evidenceVersion: z.number().int().positive(),
  focusedAt: z.string().min(1),
  clientSeq: z.number().int().nonnegative().optional(),
  openedAt: z.number().int().nonnegative().optional(),
  consumed: z.boolean().optional(),
  consumedAt: z.string().nullable().optional(),
});
export type FocusedTarget = z.infer<typeof focusedTargetSchema>;

export const auditEntrySchema = z.object({
  id: z.string().min(1),
  at: z.string().min(1),
  kind: z.enum([
    "enabled_changed",
    "session_bound",
    "event_delivered",
    "event_deduplicated",
    "event_suppressed_dismissed",
    "event_suppressed_not_watching",
    "event_suppressed_stale_version",
    "event_persisted_unconfirmed",
    "event_unconfirmed_reconciled",
    "event_append_rejected",
    "event_append_unknown",
    "event_blocked_disabled",
    "action_watch_release",
    "action_dismiss",
    "ask_sent",
    "ask_declined",
    "ask_blocked_disabled",
    "ask_degraded_missing_evidence",
    "ask_degraded_queue_unsupported",
    "ask_send_failed",
    "ask_stale_after_send",
    "ask_blocked_unbound",
    "notification_sent",
    "notification_suppressed",
    "notification_deduplicated",
    "notification_rate_limited",
    "notification_failed",
    "demo_reset",
    "v1_signal_ingested",
    "v1_signal_suppressed",
    "v1_action_executed",
    "v1_action_deduplicated",
    "v1_action_blocked",
    "v1_action_failed",
    "v1_action_uncertain",
    "v1_action_reconciled",
    "v1_action_preempted",
    "v1_reminder_sent",
    "v1_reminder_deduplicated",
    "v1_rule_updated",
    "v1_rule_triggered",
    "v1_rule_blocked",
    "v1_artifact_created",
  ]),
  hostId: z.string(),
  agentId: z.string(),
  handlerKey: z.string().min(1).optional(),
  matterId: z.string(),
  evidenceVersion: z.number().int().nonnegative(),
  detail: z.string(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;

export const labPublicStateSchema = z.object({
  enabled: z.boolean(),
  notificationsEnabled: z.boolean(),
  hostId: z.string(),
  bindingGeneration: z.number().int().nonnegative(),
  binding: sessionBindingSchema.nullable(),
  matters: z.array(matterRecordSchema),
  continuableMatters: z.array(continuableMatterSchema),
  authorizations: z.array(matterAuthorizationSchema),
  deliveredKeys: z.array(z.string()),
  unconfirmedDeliveries: z.array(unconfirmedDeliverySchema),
  focusedTarget: focusedTargetSchema.nullable(),
  recentAudit: z.array(auditEntrySchema),
  v1Matters: z.array(v1MatterStateSchema).optional(),
  standingRules: z.array(standingRuleSchema).optional(),
  sidebarSummary: yuguangSidebarSummarySchema.optional(),
});
export type LabPublicState = z.infer<typeof labPublicStateSchema>;

export const syntheticEventTypeSchema = z.enum([
  "initial_feedback_mismatch",
  "release_v1_9_includes_42",
  "missing_evidence_sample",
]);
export type SyntheticEventType = z.infer<typeof syntheticEventTypeSchema>;

/** 构造持久化去重键：host + agent + matter + evidenceVersion */
export function buildDeliveryDedupKey(input: {
  readonly hostId: string;
  readonly agentId: string;
  readonly matterId: string;
  readonly evidenceVersion: number;
}): string {
  return `${input.hostId}::${input.agentId}::${input.matterId}::v${input.evidenceVersion}`;
}

/** 构造处理者身份键：严格基于 provider 与宿主运行时/持久化 provider，绝不使用显示名或单独 agentId */
export function buildHandlerKey(input: {
  readonly provider?: string | null;
  readonly runtimeProvider?: string | null;
  readonly persistenceProvider?: string | null;
}): string {
  const base = input.provider?.trim() || "unknown";
  const parts = [base];
  const runtimeProvider = input.runtimeProvider?.trim();
  if (runtimeProvider && runtimeProvider !== base) {
    parts.push(`rt:${runtimeProvider}`);
  }
  const persistenceProvider = input.persistenceProvider?.trim();
  if (persistenceProvider && persistenceProvider !== base) {
    parts.push(`ps:${persistenceProvider}`);
  }
  return parts.join("|");
}

/** 从绑定记录提取规范化处理者身份键（兼容旧记录回落至 provider） */
export function resolveBindingHandlerKey(
  binding: Pick<SessionBinding, "provider" | "handlerKey">,
): string {
  return binding.handlerKey?.trim() || buildHandlerKey({ provider: binding.provider });
}

/** 构造事项作用域键：host + agent + matter（确保切换助手绝不复用旧状态或授权） */
export function buildMatterScopeKey(input: {
  readonly hostId: string;
  readonly agentId: string;
  readonly matterId: string;
}): string {
  return `${input.hostId}::${input.agentId}::${input.matterId}`;
}

/** 构造按宿主、会话、处理者身份与事项四维隔离的作用域键（编码分隔符防碰撞） */
export function buildHandlerMatterScopeKey(input: {
  readonly hostId: string;
  readonly agentId: string;
  readonly handlerKey: string;
  readonly matterId: string;
}): string {
  return [
    encodeURIComponent(input.hostId),
    encodeURIComponent(input.agentId),
    encodeURIComponent(input.handlerKey),
    encodeURIComponent(input.matterId),
  ].join("::");
}

/** 构造绑定代次作用域键：host + agent + handlerKey + bindingGeneration */
export function buildBindingScopeKey(
  state: Pick<LabPublicState, "hostId" | "bindingGeneration" | "binding"> | null | undefined,
): string {
  if (!state?.binding) return "unbound";
  return [
    encodeURIComponent(state.hostId),
    encodeURIComponent(state.binding.agentId),
    encodeURIComponent(resolveBindingHandlerKey(state.binding)),
    `g${state.bindingGeneration}`,
  ].join("::");
}

/** 构造续办入口单事项草稿键：按绑定代次与事项严格隔离 */
export function buildContinuationDraftKey(
  bindingScopeKey: string,
  matterId: string,
): string {
  return `${bindingScopeKey}::cont::${encodeURIComponent(matterId)}`;
}

/** 构造时间线卡片追问草稿键：按绑定代次、事项、卡片 ID 与证据版本严格隔离 */
export function buildCardInputDraftKey(
  bindingScopeKey: string,
  card: Pick<AssistantLabCardData, "matterId" | "cardId" | "evidenceVersion">,
): string {
  return `${bindingScopeKey}::card::${encodeURIComponent(card.matterId)}::${encodeURIComponent(card.cardId)}::v${card.evidenceVersion}`;
}

/** 删除单个草稿键，不影响其他事项的并发未发送草稿 */
export function omitDraftKey(
  drafts: Readonly<Record<string, string>>,
  targetKey: string,
): Record<string, string> {
  if (!(targetKey in drafts)) return { ...drafts };
  const next = { ...drafts };
  delete next[targetKey];
  return next;
}

/** 判断卡片是否属于当前活跃绑定与处理者代次（防止旧绑定/旧处理者卡片直接提交） */
export function isCardBoundToCurrentBinding(
  card: Pick<
    AssistantLabCardData,
    "hostId" | "agentId" | "handlerKey" | "provider" | "bindingGeneration"
  >,
  state: Pick<LabPublicState, "hostId" | "bindingGeneration" | "binding"> | null | undefined,
): boolean {
  if (!state?.binding) return false;
  if (state.binding.hostId !== card.hostId || state.binding.agentId !== card.agentId) {
    return false;
  }
  const activeHandlerKey = resolveBindingHandlerKey(state.binding);
  const cardHandlerKey =
    card.handlerKey?.trim() ||
    (card.provider?.trim() ? buildHandlerKey({ provider: card.provider }) : "");
  if (cardHandlerKey && cardHandlerKey !== activeHandlerKey) {
    return false;
  }
  if (
    card.bindingGeneration !== undefined &&
    card.bindingGeneration !== state.bindingGeneration
  ) {
    return false;
  }
  return true;
}

/** 计算当前会话可见事项的最新有效证据版本（综合本地记录与跨助手脱敏续办记录） */
export function getEffectiveMatterLatestVersion(
  matterRecord: Pick<MatterRecord, "latestEvidenceVersion"> | null | undefined,
  continuableRecord: Pick<ContinuableMatter, "evidenceVersion"> | null | undefined,
): number {
  return Math.max(
    matterRecord?.latestEvidenceVersion ?? 0,
    continuableRecord?.evidenceVersion ?? 0,
  );
}

/** 构造严格最小化的追问 Prompt：仅含当前事项经授权摘要与显式追问内容，绝不夹带原始邮件全文或人名 */
export function buildAuthorizedFollowUpPrompt(input: {
  readonly matterId: string;
  readonly issueRef: string;
  readonly evidenceVersion: number;
  readonly authorizedSummary: string;
  readonly userQuestion: string;
}): string {
  const question =
    input.userQuestion.trim() ||
    "请基于上述经授权摘要说明当前处理建议与下一步注意事项。";
  return [
    "【余光 P0 实验 · 单事项经用户显式授权摘要】",
    `事项标识：${input.matterId}（关联 ${input.issueRef}，证据版本 v${input.evidenceVersion}）`,
    `授权摘要：${input.authorizedSummary}`,
    "约束：仅基于上述经授权摘要回答，不假设存在未授权原始邮件或外部历史上下文，不代发邮件或执行外部写操作。",
    `用户追问：${question}`,
  ].join("\n");
}
