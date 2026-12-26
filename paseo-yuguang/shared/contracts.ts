import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  DEFAULT_ENGINE_ID,
  assistantBindingSchema,
  engineDescriptorSchema,
  resolvedAssistantIdentitySchema,
} from "./identity.ts";
import {
  sourceDiagnosticSchema,
  yuguangMatterProjectionSchema,
  yuguangReadOnlySummarySchema,
} from "./projection.ts";
import {
  DEFAULT_SOURCE_STALE_TTL_MS,
  SAFE_SOURCE_ID_REGEX,
  evidenceRefSchema,
  matterKindSchema,
  matterStateSchema,
  openTargetSchema,
  sourceAvailabilityStatusSchema,
  sourceDutyStatusSchema,
} from "./source-contract.ts";

/**
 * R09 (S12/F07): 声明式可选只读来源的显式授权归属域。
 * 允许声明完整或部分作用域字段；缺省字段仅在快照首次被有效授权作用域摄入/绑定时锁定，读取时绝不用调用者当前域覆写。
 */
export const declaredOptionalAuthDomainSchema = z.object({
  hostId: z.string().trim().min(1).max(128).optional(),
  userScope: z.string().trim().min(1).max(128).optional(),
  assistantId: z.string().trim().min(1).max(160).optional(),
  engineId: z.string().trim().min(1).max(64).optional(),
  authGeneration: z.number().int().nonnegative().optional(),
});
export type DeclaredOptionalAuthDomain = z.infer<typeof declaredOptionalAuthDomainSchema>;

/**
 * 经宿主可信设置声明的只读可选来源快照条目（仅接受纯数据字段，禁止脚本、路径读取或网络外联）。
 */
export const declaredOptionalObservationSchema = z.object({
  matterId: z.string().trim().min(1).max(160),
  actionKey: z.string().trim().min(1).max(80),
  roundKey: z.string().trim().min(1).max(120),
  sourceSeq: z.number().int().nonnegative(),
  observedAt: z.string().trim().min(1),
  kind: matterKindSchema,
  state: matterStateSchema,
  countsAsTodo: z.boolean(),
  title: z.string().trim().min(1).max(160),
  summary: z.string().max(400).default(""),
  statusLabel: z.string().trim().min(1).max(80),
  priority: z.enum(["high", "normal", "low"]).default("normal"),
  targetRef: z.string().trim().max(160).optional(),
  openTarget: openTargetSchema.optional(),
  evidenceRefs: z.array(evidenceRefSchema).default([]),
  stale: z.boolean().default(false),
  authDomain: declaredOptionalAuthDomainSchema.optional(),
});
export type DeclaredOptionalObservation = z.infer<typeof declaredOptionalObservationSchema>;

export const declaredOptionalReadOnlyFeedSchema = z.object({
  contractVersion: z.number().int().positive(),
  status: sourceAvailabilityStatusSchema.default("ready"),
  observedAt: z.string().trim().min(1),
  ttlMs: z.number().int().nonnegative().optional(),
  reason: z.string().max(300).optional(),
  duty: sourceDutyStatusSchema.optional(),
  defaultOpenTarget: openTargetSchema.optional(),
  authDomain: declaredOptionalAuthDomainSchema.optional(),
  observations: z.array(declaredOptionalObservationSchema).max(500).default([]),
});
export type DeclaredOptionalReadOnlyFeed = z.infer<typeof declaredOptionalReadOnlyFeedSchema>;

export const optionalSourceFeedModeSchema = z.enum(["inline", "snapshot_file", "rpc_push"]);
export type OptionalSourceFeedMode = z.infer<typeof optionalSourceFeedModeSchema>;

export const safeOptionalSourceIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((id) => !id.includes("..") && !id.includes("/") && !id.includes("\\"), {
    message: "sourceId 禁止包含路径穿越或路径分隔符",
  })
  .refine((id) => SAFE_SOURCE_ID_REGEX.test(id), {
    message: "sourceId 必须匹配单段安全标识符 ^[a-z0-9][a-z0-9._-]{0,63}$",
  })
  .refine((id) => id !== "paseo-session-watch", {
    message: "不允许声明覆盖内置宿主来源 paseo-session-watch",
  });

export const declaredOptionalSourceConfigSchema = z.object({
  sourceId: safeOptionalSourceIdSchema,
  displayName: z.string().trim().min(1).max(80),
  contractVersion: z.number().int().positive(),
  enabled: z.boolean().default(true),
  feedMode: optionalSourceFeedModeSchema.default("inline"),
  readonlyFeed: declaredOptionalReadOnlyFeedSchema.optional(),
});
export type DeclaredOptionalSourceConfig = z.infer<typeof declaredOptionalSourceConfigSchema>;

export const yuguangSettingsSchema = z.object({
  /** 默认关闭：显式启用并绑定个人助理后才对外返回只读事项投影。 */
  enabled: z.boolean().default(false),
  /** 可选宿主钉选标识；缺省时自动以宿主可信 hosts.list().self.serverId 为准。 */
  hostId: z.string().trim().min(1).max(128).optional(),
  userScope: z.string().trim().min(1).max(128).default("default"),
  defaultEngineId: z.string().trim().min(1).max(64).default(DEFAULT_ENGINE_ID),
  staleTtlMs: z.number().int().min(1_000).max(86_400_000).default(DEFAULT_SOURCE_STALE_TTL_MS),
  /** 可选声明式兼容引擎列表（纯描述符，禁止任意代码执行）。 */
  engines: z.array(engineDescriptorSchema).default([]),
  /** 可选声明式只读来源列表（纯只读契约声明，禁止任意路径读取/外联）。 */
  optionalSources: z.array(declaredOptionalSourceConfigSchema).default([]),
});
export type YuguangSettings = z.infer<typeof yuguangSettingsSchema>;

export const yuguangSettings = defineSettings({
  id: "paseo-yuguang-settings",
  scope: "host",
  version: 1,
  schema: yuguangSettingsSchema,
});

export const toolAttachmentStatusSchema = z.enum([
  "attached",
  "pending_reopen",
  "not_opened",
]);
export type ToolAttachmentStatus = z.infer<typeof toolAttachmentStatusSchema>;

export const yuguangServiceStateSchema = z.object({
  enabled: z.boolean(),
  hostId: z.string().min(1),
  trustedHostVerified: z.boolean().default(false),
  userScope: z.string().min(1),
  activeEngineId: z.string().min(1),
  authGeneration: z.number().int().nonnegative(),
  identity: resolvedAssistantIdentitySchema,
  toolAttachmentStatus: toolAttachmentStatusSchema.default("not_opened"),
  registeredEngines: z.array(engineDescriptorSchema),
  registeredSourceIds: z.array(z.string()),
  lateDroppedCount: z.number().int().nonnegative(),
});
export type YuguangServiceState = z.infer<typeof yuguangServiceStateSchema>;

export const getStateRpc = defineRpc({
  name: "yuguang.get-state",
  input: z.object({}),
  output: yuguangServiceStateSchema,
});

export const configureBindingRpc = defineRpc({
  name: "yuguang.configure-binding",
  input: z.object({
    enabled: z.boolean().default(true),
    hostId: z.string().trim().min(1).max(128).optional(),
    userScope: z.string().trim().min(1).max(128).optional(),
    assistantId: z.string().trim().min(1).max(160),
    workspaceId: z.string().trim().min(1).max(160).nullable().optional(),
    engineId: z.string().trim().min(1).max(64).default(DEFAULT_ENGINE_ID),
    provider: z.string().trim().min(1).max(160).default("hermes"),
  }),
  output: z.object({
    state: yuguangServiceStateSchema,
    switchedFromAssistantId: z.string().nullable(),
    clearedPriorCaches: z.boolean(),
  }),
});

export const switchEngineRpc = defineRpc({
  name: "yuguang.switch-engine",
  input: z.object({
    engineId: z.string().trim().min(1).max(64),
    assistantId: z.string().trim().min(1).max(160).optional(),
    provider: z.string().trim().min(1).max(160).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    reason: z.string(),
    state: yuguangServiceStateSchema,
  }),
});

export const revokeAuthorizationRpc = defineRpc({
  name: "yuguang.revoke-authorization",
  input: z.object({
    reason: z.string().trim().max(200).optional(),
  }),
  output: z.object({
    revoked: z.literal(true),
    previousGeneration: z.number().int().nonnegative(),
    currentGeneration: z.number().int().nonnegative(),
    requiresHostSettingsDisable: z.boolean().default(true),
    state: yuguangServiceStateSchema,
  }),
});

export const syncHostSessionsRpc = defineRpc({
  name: "yuguang.sync-host-sessions",
  input: z.object({
    hostId: z.string().trim().min(1).optional(),
  }),
  output: z.object({
    syncedAgentCount: z.number().int().nonnegative(),
    syncedWorkspaceCount: z.number().int().nonnegative(),
    projection: yuguangMatterProjectionSchema,
  }),
});

/** 当前个人助理会话只读查询入口（与只读摘要共用同一决策与投影链路）。 */
export const queryMattersRpc = defineRpc({
  name: "yuguang.query-matters",
  input: z.object({
    hostId: z.string().trim().min(1).optional(),
    userScope: z.string().trim().min(1).optional(),
    assistantId: z.string().trim().min(1).optional(),
  }),
  output: yuguangMatterProjectionSchema,
});

/** 主动提醒 / 未来多仓侧栏只读摘要入口（与 queryMattersRpc 严格同源）。 */
export const getReadOnlySummaryRpc = defineRpc({
  name: "yuguang.get-readonly-summary",
  input: z.object({
    hostId: z.string().trim().min(1).optional(),
    userScope: z.string().trim().min(1).optional(),
    assistantId: z.string().trim().min(1).optional(),
  }),
  output: yuguangReadOnlySummarySchema,
});

export const listSourcesRpc = defineRpc({
  name: "yuguang.list-sources",
  input: z.object({}),
  output: z.object({
    sources: z.array(sourceDiagnosticSchema),
  }),
});

/** 可选来源推送快照 RPC（仅落内存缓存、绝不写盘；严格白名单 + 授权域 + 大小/条数上限校验）。 */
export const publishSourceSnapshotInputSchema = z.object({
  sourceId: safeOptionalSourceIdSchema,
  contractVersion: z.number().int().positive(),
  status: sourceAvailabilityStatusSchema.default("ready"),
  observedAt: z.string().trim().min(1),
  ttlMs: z.number().int().nonnegative().optional(),
  reason: z.string().max(300).optional(),
  duty: sourceDutyStatusSchema.optional(),
  defaultOpenTarget: openTargetSchema.optional(),
  authDomain: declaredOptionalAuthDomainSchema,
  observations: z.array(declaredOptionalObservationSchema).max(200).default([]),
});
export type PublishSourceSnapshotInput = z.infer<typeof publishSourceSnapshotInputSchema>;

export const publishSourceSnapshotRpc = defineRpc({
  name: "yuguang.publish-source-snapshot",
  input: publishSourceSnapshotInputSchema,
  output: z.object({
    accepted: z.boolean(),
    sourceId: z.string(),
    reason: z.string(),
  }),
});

export const summaryStreamSubscription = defineSubscription({
  name: "yuguang.summary-stream",
  input: z.object({
    hostId: z.string().trim().min(1).optional(),
    userScope: z.string().trim().min(1).optional(),
    assistantId: z.string().trim().min(1).optional(),
  }),
  event: yuguangReadOnlySummarySchema,
});

export { assistantBindingSchema };
