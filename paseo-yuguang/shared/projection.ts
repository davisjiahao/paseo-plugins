import { z } from "zod";
import {
  YUGUANG_PLUGIN_ID,
  assistantScopeSchema,
} from "./identity.ts";
import {
  evidenceRefSchema,
  matterStateSchema,
  openTargetSchema,
  sourceAvailabilityStatusSchema,
  sourceDutyStatusSchema,
} from "./source-contract.ts";

/** 公开只读投影与摘要消费契约主版本（供未来只读侧栏与外部消费方校验）。 */
export const PROJECTION_CONTRACT_VERSION = 1 as const;
/** v1.1 向后兼容次版本（保持 contractVersion=1 不变，新增可选 duty / defaultOpenTarget / openTarget）。 */
export const PROJECTION_CONTRACT_MINOR = 1 as const;

export const projectionAvailabilitySchema = z.enum([
  "ready",
  "empty",
  "disabled",
  "unbound",
  "invalid_binding",
  "ambiguous",
  "host_mismatch",
  "unauthorized",
  "unavailable",
  "stale",
  "version_mismatch",
  "not_installed",
]);
export type ProjectionAvailability = z.infer<typeof projectionAvailabilitySchema>;

export const sourceDiagnosticSchema = z.object({
  sourceId: z.string().trim().min(1),
  displayName: z.string().trim().min(1),
  kind: z.enum(["builtin_host", "optional_provider"]),
  contractVersion: z.number().int().nonnegative(),
  expectedContractVersion: z.number().int().positive(),
  status: sourceAvailabilityStatusSchema,
  stale: z.boolean(),
  itemCount: z.number().int().nonnegative(),
  observedAt: z.string().nullable(),
  reason: z.string().nullable(),
  duty: sourceDutyStatusSchema.optional(),
  defaultOpenTarget: openTargetSchema.optional(),
});
export type SourceDiagnostic = z.infer<typeof sourceDiagnosticSchema>;

export const projectedMatterSchema = z.object({
  trackKey: z.string().min(1),
  dedupKey: z.string().min(1),
  sourceId: z.string().min(1),
  matterId: z.string().min(1),
  actionKey: z.string().min(1),
  latestRoundKey: z.string().min(1),
  latestSeq: z.number().int().nonnegative(),
  state: matterStateSchema,
  bucket: z.enum(["waiting_decision", "in_progress"]),
  countsAsTodo: z.literal(true),
  title: z.string().min(1).max(160),
  summary: z.string().max(400),
  statusLabel: z.string().min(1).max(80),
  priority: z.enum(["high", "normal", "low"]),
  reopenCount: z.number().int().nonnegative(),
  targetRef: z.string().max(160).optional(),
  openTarget: openTargetSchema.optional(),
  evidenceRefs: z.array(evidenceRefSchema),
  updatedAt: z.string().min(1),
});
export type ProjectedMatter = z.infer<typeof projectedMatterSchema>;

export const projectedDiscoverySchema = z.object({
  trackKey: z.string().min(1),
  dedupKey: z.string().min(1),
  sourceId: z.string().min(1),
  matterId: z.string().min(1),
  actionKey: z.string().min(1),
  latestRoundKey: z.string().min(1),
  latestSeq: z.number().int().nonnegative(),
  countsAsTodo: z.literal(false),
  title: z.string().min(1).max(160),
  summary: z.string().max(400),
  statusLabel: z.string().min(1).max(80),
  targetRef: z.string().max(160).optional(),
  openTarget: openTargetSchema.optional(),
  evidenceRefs: z.array(evidenceRefSchema),
  updatedAt: z.string().min(1),
});
export type ProjectedDiscovery = z.infer<typeof projectedDiscoverySchema>;

export const projectionCountsSchema = z.object({
  waitingDecision: z.number().int().nonnegative(),
  inProgress: z.number().int().nonnegative(),
  todoTotal: z.number().int().nonnegative(),
  discoveryCount: z.number().int().nonnegative(),
  doneCount: z.number().int().nonnegative(),
});
export type ProjectionCounts = z.infer<typeof projectionCountsSchema>;

/** 唯一事项投影模型（供当前个人助理会话查询直接消费）。 */
export const yuguangMatterProjectionSchema = z.object({
  contractVersion: z.literal(PROJECTION_CONTRACT_VERSION),
  contractMinor: z.literal(PROJECTION_CONTRACT_MINOR).optional(),
  pluginId: z.literal(YUGUANG_PLUGIN_ID),
  readOnlyMode: z.literal(true),
  availability: projectionAvailabilitySchema,
  /**
   * 未知不能充当可信零值：仅当已授权、已绑定、至少有一个健康来源且所有查询源均无降级/过期/错版/未安装/未授权且待办为 0 时为 true。
   */
  trustworthyZero: z.boolean(),
  degradedReasons: z.array(z.string()),
  scope: assistantScopeSchema.nullable(),
  engineId: z.string().nullable(),
  updatedAt: z.string().min(1),
  duty: sourceDutyStatusSchema.optional(),
  defaultOpenTarget: openTargetSchema.optional(),
  counts: projectionCountsSchema,
  waitingDecision: z.array(projectedMatterSchema),
  inProgress: z.array(projectedMatterSchema),
  discoveries: z.array(projectedDiscoverySchema),
  sources: z.array(sourceDiagnosticSchema),
  ignoredOrdinaryChatCount: z.number().int().nonnegative(),
  deduplicatedEventCount: z.number().int().nonnegative(),
  outOfOrderDroppedCount: z.number().int().nonnegative(),
  replacesNativeTaskCounts: z.literal(false),
  replacesApprovalCounts: z.literal(false),
});
export type YuguangMatterProjection = z.infer<typeof yuguangMatterProjectionSchema>;

export const summaryItemSchema = z.object({
  sourceId: z.string().min(1),
  matterId: z.string().min(1),
  actionKey: z.string().min(1),
  latestRoundKey: z.string().min(1),
  bucket: z.enum(["waiting_decision", "in_progress", "discovery"]),
  countsAsTodo: z.boolean(),
  title: z.string().min(1).max(160),
  statusLabel: z.string().min(1).max(80),
  priority: z.enum(["high", "normal", "low"]),
  reopenCount: z.number().int().nonnegative(),
  openTarget: openTargetSchema.optional(),
  updatedAt: z.string().min(1),
});
export type SummaryItem = z.infer<typeof summaryItemSchema>;

/**
 * 主动提醒 / 未来多仓侧栏只读摘要模型（严格由 YuguangMatterProjection 单点派生，禁止再造第二份待办存储）。
 */
export const yuguangReadOnlySummarySchema = z.object({
  contractVersion: z.literal(PROJECTION_CONTRACT_VERSION),
  contractMinor: z.literal(PROJECTION_CONTRACT_MINOR).optional(),
  pluginId: z.literal(YUGUANG_PLUGIN_ID),
  readOnlyMode: z.literal(true),
  availability: projectionAvailabilitySchema,
  trustworthyZero: z.boolean(),
  degradedReasons: z.array(z.string()),
  scope: assistantScopeSchema.nullable(),
  engineId: z.string().nullable(),
  updatedAt: z.string().min(1),
  duty: sourceDutyStatusSchema.optional(),
  defaultOpenTarget: openTargetSchema.optional(),
  counts: projectionCountsSchema,
  waitingDecision: z.array(summaryItemSchema),
  inProgress: z.array(summaryItemSchema),
  discoveries: z.array(summaryItemSchema),
  sources: z.array(sourceDiagnosticSchema),
  replacesNativeTaskCounts: z.literal(false),
  replacesApprovalCounts: z.literal(false),
});
export type YuguangReadOnlySummary = z.infer<typeof yuguangReadOnlySummarySchema>;
