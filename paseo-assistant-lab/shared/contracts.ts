import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  labPublicStateSchema,
  normalizedSignalSchema,
  standingRuleAllowedActionSchema,
  standingRuleSchema,
  syntheticEventTypeSchema,
  v1ActionKindSchema,
  yuguangSidebarSummarySchema,
} from "./types";
import {
  watchBriefingSnapshotSchema,
  watchCoordinationRecordSchema,
  watchPublicStateSchema,
  watchSessionObservationSchema,
} from "./watch-types";

export const assistantLabSettingsSchema = z.object({
  /** 默认停用：仅在显式开启并绑定隔离测试会话后才会投递卡片与通知 */
  enabled: z.boolean().default(false),
  /** 是否在后台投递时触发 Paseo 实验通知 */
  notificationsEnabled: z.boolean().default(true),
  /** 仅用于标识当前隔离实验宿主名称（用于 host+agent+matter+evidenceVersion 持久化去重） */
  hostLabel: z.string().trim().min(1).max(64).default("isolated-lab"),
});

export type AssistantLabSettings = z.infer<typeof assistantLabSettingsSchema>;

export const assistantLabSettings = defineSettings({
  id: "paseo-assistant-lab-settings",
  scope: "host",
  version: 1,
  schema: assistantLabSettingsSchema,
});

export const getLabStateRpc = defineRpc({
  name: "assistant-lab.get-state",
  input: z.object({
    agentId: z.string().optional(),
  }),
  output: labPublicStateSchema,
});

export const setLabEnabledRpc = defineRpc({
  name: "assistant-lab.set-enabled",
  input: z.object({
    enabled: z.boolean(),
    notificationsEnabled: z.boolean().optional(),
  }),
  output: labPublicStateSchema,
});

export const bindSessionRpc = defineRpc({
  name: "assistant-lab.bind-session",
  input: z.object({
    hostId: z.string().trim().min(1).optional(),
    agentId: z.string().trim().min(1),
    workspaceId: z.string().trim().min(1),
    agentTitle: z.string().optional(),
    provider: z.string().optional(),
  }),
  output: z.object({
    state: labPublicStateSchema,
    switchedFromAgentId: z.string().nullable(),
    clearedPreviousAuthorizations: z.boolean(),
  }),
});

export const ingestSyntheticEventRpc = defineRpc({
  name: "assistant-lab.ingest-synthetic-event",
  input: z.object({
    eventType: syntheticEventTypeSchema,
    matterId: z.string().trim().min(1).optional(),
    evidenceVersion: z.number().int().positive().optional(),
    targetAgentId: z.string().trim().min(1).optional(),
  }),
  output: z.object({
    status: z.enum([
      "delivered",
      "deduplicated",
      "suppressed_dismissed",
      "suppressed_not_watching",
      "suppressed_stale_version",
      "persisted_unconfirmed",
      "append_rejected",
      "blocked_disabled",
      "blocked_unbound",
      "blocked_target_mismatch",
    ]),
    dedupKey: z.string().nullable(),
    cardId: z.string().nullable(),
    timelineSeq: z.number().int().nullable(),
    notificationStatus: z.enum([
      "sent",
      "suppressed",
      "deduplicated",
      "rate_limited",
      "skipped",
      "failed",
    ]),
    reason: z.string(),
    state: labPublicStateSchema,
  }),
});

export const updateMatterActionRpc = defineRpc({
  name: "assistant-lab.update-matter-action",
  input: z.object({
    agentId: z.string().trim().min(1),
    matterId: z.string().trim().min(1),
    action: z.enum(["watch_release", "dismiss", "reset_demo"]),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
    state: labPublicStateSchema,
  }),
});

export const askFollowUpRpc = defineRpc({
  name: "assistant-lab.ask-follow-up",
  input: z.object({
    agentId: z.string().trim().min(1),
    matterId: z.string().trim().min(1),
    evidenceVersion: z.number().int().positive(),
    confirmed: z.boolean(),
    userQuestion: z.string().max(500).optional(),
    expectedBindingGeneration: z.number().int().nonnegative().optional(),
    cardId: z.string().trim().min(1).optional(),
  }),
  output: z.object({
    status: z.enum([
      "sent",
      "declined",
      "blocked_disabled",
      "blocked_stale_state",
      "degraded_missing_evidence",
      "degraded_queue_unsupported",
      "blocked_unbound",
      "blocked_version_mismatch",
      "send_failed",
    ]),
    sentPrompt: z.string().nullable(),
    message: z.string(),
    state: labPublicStateSchema,
  }),
});

export const focusMatterAckRpc = defineRpc({
  name: "assistant-lab.focus-matter",
  input: z.object({
    focusId: z.string().trim().min(1).optional(),
    hostId: z.string().trim().min(1).optional(),
    agentId: z.string().trim().min(1),
    matterId: z.string().trim().min(1),
    cardId: z.string().trim().min(1),
    evidenceVersion: z.number().int().positive(),
    clientSeq: z.number().int().nonnegative().optional(),
    openedAt: z.number().int().nonnegative().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    state: labPublicStateSchema,
  }),
});

export const consumeFocusAckRpc = defineRpc({
  name: "assistant-lab.consume-focus",
  input: z.object({
    focusId: z.string().trim().min(1),
    hostId: z.string().trim().min(1).optional(),
    agentId: z.string().trim().min(1),
    matterId: z.string().trim().min(1),
    cardId: z.string().trim().min(1),
    evidenceVersion: z.number().int().positive(),
  }),
  output: z.object({
    ok: z.boolean(),
    state: labPublicStateSchema,
  }),
});

export const labStateSubscription = defineSubscription({
  name: "assistant-lab.state-stream",
  input: z.object({
    agentId: z.string().optional(),
  }),
  event: labPublicStateSchema,
});

export const ingestSignalRpc = defineRpc({
  name: "assistant-lab.ingest-signal",
  input: z.object({
    signals: z.array(normalizedSignalSchema).min(1),
  }),
  output: z.object({
    ingestedSignalCount: z.number().int().nonnegative(),
    suppressedNoiseCount: z.number().int().nonnegative(),
    deliveredCards: z.array(z.string()),
    autoPreparedMatters: z.array(z.string()),
    state: labPublicStateSchema,
  }),
});

export const executeMatterActionRpc = defineRpc({
  name: "assistant-lab.execute-matter-action",
  input: z.object({
    agentId: z.string().trim().min(1),
    matterId: z.string().trim().min(1),
    evidenceVersion: z.number().int().positive(),
    expectedBindingGeneration: z.number().int().nonnegative().optional(),
    actionKind: v1ActionKindSchema,
    target: z.string().trim().min(1),
    draftBody: z.string().max(4000).optional(),
    expiresAt: z.string().trim().min(1).optional(),
    operationId: z.string().trim().min(1).max(128),
    retestFixtureVariant: z.enum(["fixed", "still_blank"]).optional(),
    outboxReceiptMode: z
      .enum(["normal", "unknown_after_write", "unknown_without_write"])
      .optional(),
  }),
  output: z.object({
    status: z.enum([
      "waiting_feedback",
      "tested_only",
      "deferred",
      "ready",
      "failed",
      "uncertain",
      "handled_manually",
      "investigating",
      "stopped",
      "prefilled_missing_info",
      "manual_takeover",
      "mockup_ready",
      "brief_ready",
      "parked",
      "handoff_ready",
      "deduplicated",
      "blocked_disabled",
      "blocked_unbound",
      "blocked_stale_state",
      "blocked_stale_evidence",
      "blocked_expired_grant",
      "blocked_empty_draft",
      "blocked_uncertain_receipt",
    ]),
    message: z.string(),
    retestPassed: z.boolean().nullable(),
    readBackVerified: z.boolean(),
    retestArtifactPath: z.string().nullable(),
    outboxPath: z.string().nullable(),
    artifactPath: z.string().nullable(),
    singleQuestion: z.string().nullable(),
    state: labPublicStateSchema,
  }),
});

export const upsertStandingRuleRpc = defineRpc({
  name: "assistant-lab.upsert-standing-rule",
  input: z.object({
    agentId: z.string().trim().min(1),
    ruleId: z.string().trim().min(1).optional(),
    scopeProject: z.string().trim().min(1).max(64),
    triggerCondition: z.enum(["ga_release_matching_issue"]).default("ga_release_matching_issue"),
    allowedActions: z.array(standingRuleAllowedActionSchema).min(1),
    stopConditions: z.array(z.string().trim().min(1)).min(1),
    status: z.enum(["draft", "active", "paused", "revoked"]),
    description: z.string().trim().min(1).max(240),
    expectedBindingGeneration: z.number().int().nonnegative().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
    rule: standingRuleSchema.nullable(),
    state: labPublicStateSchema,
  }),
});

export const runDueChecksRpc = defineRpc({
  name: "assistant-lab.run-due-checks",
  input: z.object({}),
  output: z.object({
    checkedCount: z.number().int().nonnegative(),
    remindedCount: z.number().int().nonnegative(),
    state: labPublicStateSchema,
  }),
});

/** 受控只读侧栏摘要消费 RPC（供后续同工作树 paseo-multi-repo 侧栏直连宿主消费） */
export const getSidebarSummaryRpc = defineRpc({
  name: "assistant-lab.get-sidebar-summary",
  input: z.object({
    hostId: z.string().trim().min(1).optional(),
    agentId: z.string().trim().min(1).optional(),
  }),
  output: yuguangSidebarSummarySchema,
});

// ======================== YG-WATCH-01 并行会话看护独立 RPC 契约 ========================

export const watchGetStateRpc = defineRpc({
  name: "assistant-lab.watch.get-state",
  input: z.object({}),
  output: watchPublicStateSchema,
});

export const watchConfigureAuthRpc = defineRpc({
  name: "assistant-lab.watch.configure-auth",
  input: z.object({
    enabled: z.boolean(),
    hostId: z.string().trim().min(1).optional(),
    assistantAgentId: z.string().trim().min(1),
    assistantWorkspaceId: z.string().trim().min(1).optional(),
    coordinationChannelMode: z
      .enum(["none", "isolated_mock_only"])
      .default("none"),
    authorizedSessionIds: z.array(z.string().trim().min(1)).optional(),
  }),
  output: watchPublicStateSchema,
});

export const watchRevokeAuthRpc = defineRpc({
  name: "assistant-lab.watch.revoke-auth",
  input: z.object({}),
  output: watchPublicStateSchema,
});

export const watchIngestObservationsRpc = defineRpc({
  name: "assistant-lab.watch.ingest-observations",
  input: z.object({
    observations: z.array(watchSessionObservationSchema).min(1),
  }),
  output: z.object({
    ingestedCount: z.number().int().nonnegative(),
    ignoredCount: z.number().int().nonnegative(),
    deduplicatedCount: z.number().int().nonnegative(),
    state: watchPublicStateSchema,
  }),
});

export const watchSyncHostSnapshotRpc = defineRpc({
  name: "assistant-lab.watch.sync-host-snapshot",
  input: z.object({
    snapshotId: z.string().trim().min(1).optional(),
  }),
  output: z.object({
    ingestedCount: z.number().int().nonnegative(),
    ignoredCount: z.number().int().nonnegative(),
    state: watchPublicStateSchema,
  }),
});

export const watchMarkViewedRpc = defineRpc({
  name: "assistant-lab.watch.mark-viewed",
  input: z.object({}),
  output: watchBriefingSnapshotSchema,
});

export const watchSnoozeConflictRpc = defineRpc({
  name: "assistant-lab.watch.snooze-conflict",
  input: z.object({
    conflictId: z.string().trim().min(1),
  }),
  output: watchPublicStateSchema,
});

export const watchReopenConflictRpc = defineRpc({
  name: "assistant-lab.watch.reopen-conflict",
  input: z.object({
    conflictId: z.string().trim().min(1),
  }),
  output: watchPublicStateSchema,
});

const watchCoordinationResultStatusSchema = z.enum([
  "delivered",
  "deduplicated",
  "partial_failed",
  "receipt_unknown",
  "blocked_disabled",
  "blocked_revoked",
  "blocked_generation_mismatch",
  "blocked_host_mismatch",
  "blocked_stale_evidence",
  "blocked_scope_mismatch",
  "blocked_no_channel",
  "blocked_not_found",
]);

export const watchConfirmCoordinationRpc = defineRpc({
  name: "assistant-lab.watch.confirm-coordination",
  input: z.object({
    hostId: z.string().trim().min(1),
    assistantAgentId: z.string().trim().min(1),
    conflictId: z.string().trim().min(1),
    scopeKey: z.string().trim().min(1),
    evidenceVersion: z.number().int().positive(),
    expectedWatchGeneration: z.number().int().nonnegative(),
    requestId: z.string().trim().min(1).max(128),
    simulateReceiverBehavior: z
      .record(
        z.string(),
        z.enum(["ok", "fail", "unknown_after_write", "unknown_without_write"]),
      )
      .optional(),
  }),
  output: z.object({
    status: watchCoordinationResultStatusSchema,
    message: z.string(),
    coordination: watchCoordinationRecordSchema.nullable(),
    state: watchPublicStateSchema,
  }),
});

export const watchReconcileCoordinationRpc = defineRpc({
  name: "assistant-lab.watch.reconcile-coordination",
  input: z.object({
    coordinationKey: z.string().trim().min(1),
    /** 兼容旧调用方入参；单边失败与未知回执仅执行只读核对，服务端严禁触发任何补发写入 */
    retryFailedSidesOnly: z.boolean().default(false),
  }),
  output: z.object({
    status: watchCoordinationResultStatusSchema,
    message: z.string(),
    coordination: watchCoordinationRecordSchema.nullable(),
    state: watchPublicStateSchema,
  }),
});

export const watchConfirmReceiverRpc = defineRpc({
  name: "assistant-lab.watch.confirm-receiver",
  input: z.object({
    sessionId: z.string().trim().min(1),
    coordinationKey: z.string().trim().min(1),
  }),
  output: watchPublicStateSchema,
});

export const watchMarkOverlapStoppedRpc = defineRpc({
  name: "assistant-lab.watch.mark-overlap-stopped",
  input: z.object({
    coordinationKey: z.string().trim().min(1),
  }),
  output: watchPublicStateSchema,
});

export const watchMarkVerifiedRpc = defineRpc({
  name: "assistant-lab.watch.mark-verified",
  input: z.object({
    coordinationKey: z.string().trim().min(1),
  }),
  output: watchPublicStateSchema,
});

export const watchDeliverBriefingCardRpc = defineRpc({
  name: "assistant-lab.watch.deliver-briefing-card",
  input: z.object({
    agentId: z.string().trim().min(1).optional(),
    workspaceId: z.string().trim().min(1).optional(),
  }),
  output: z.object({
    status: z.enum(["delivered", "blocked_disabled", "blocked_unbound", "append_failed"]),
    cardId: z.string().nullable(),
    timelineSeq: z.number().int().nullable(),
    message: z.string(),
    state: watchPublicStateSchema,
  }),
});

export const watchStateSubscription = defineSubscription({
  name: "assistant-lab.watch.state-stream",
  input: z.object({}),
  event: watchPublicStateSchema,
});
