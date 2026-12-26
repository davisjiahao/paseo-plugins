import { z } from "zod";
import { sanitizePublicText } from "./redact-secrets.ts";

export const YUGUANG_PLUGIN_ID = "paseo-yuguang" as const;
export const DEFAULT_ENGINE_ID = "hermes-acp" as const;
export const PERSONAL_ASSISTANT_OWNER = "personal-assistant" as const;

export const bindingStatusSchema = z.enum([
  "bound",
  "unbound",
  "invalid_binding",
  "ambiguous",
  "host_mismatch",
  "unavailable",
]);
export type BindingStatus = z.infer<typeof bindingStatusSchema>;

export const bindingSourceSchema = z.enum([
  "explicit_binding",
  "protocol_primary",
  "none",
]);
export type BindingSource = z.infer<typeof bindingSourceSchema>;

export const engineDescriptorSchema = z.object({
  engineId: z.string().trim().min(1).max(64),
  displayName: z.string().trim().min(1).max(80),
  protocol: z.enum(["acp", "native", "custom"]),
  providerPrefixes: z.array(z.string().trim().min(1)).min(1),
  isDefaultSelfUse: z.boolean().default(false),
});
export type EngineDescriptor = z.infer<typeof engineDescriptorSchema>;

export const assistantScopeSchema = z.object({
  hostId: z.string().trim().min(1).max(128),
  userScope: z.string().trim().min(1).max(128).default("default"),
  assistantId: z.string().trim().min(1).max(160),
  engineId: z.string().trim().min(1).max(64).default(DEFAULT_ENGINE_ID),
  authGeneration: z.number().int().nonnegative(),
});
export type AssistantScope = z.infer<typeof assistantScopeSchema>;

export const assistantBindingSchema = z.object({
  hostId: z.string().trim().min(1).max(128),
  userScope: z.string().trim().min(1).max(128).default("default"),
  assistantId: z.string().trim().min(1).max(160),
  workspaceId: z.string().trim().min(1).max(160).nullable().default(null),
  engineId: z.string().trim().min(1).max(64).default(DEFAULT_ENGINE_ID),
  provider: z.string().trim().min(1).max(160).default("hermes"),
  handlerKey: z.string().trim().min(1).max(240),
  boundAt: z.string().trim().min(1),
});
export type AssistantBinding = z.infer<typeof assistantBindingSchema>;

export const hostPendingPermissionSchema = z.object({
  id: z.string().trim().min(1),
  title: z.string().nullable().optional(),
  name: z.string().optional(),
  /** R07 (S09): 透传锁定 SDK @getpaseo/protocol 审批类型（"tool" | "plan" | "mode" 等），保证不同审批动作独立建轨。 */
  kind: z.string().optional(),
});
export type HostPendingPermission = z.infer<typeof hostPendingPermissionSchema>;

export const hostActiveTurnSchema = z.object({
  turnId: z.string().trim().min(1),
  startedAt: z.string().nullable().optional(),
});
export type HostActiveTurn = z.infer<typeof hostActiveTurnSchema>;

export const hostAgentSummarySchema = z.object({
  id: z.string().trim().min(1),
  hostId: z.string().trim().min(1),
  workspaceId: z.string().trim().min(1).nullable().optional(),
  parentAgentId: z.string().trim().min(1).nullable().optional(),
  provider: z.string().trim().min(1),
  status: z.enum(["initializing", "idle", "running", "error", "closed"]).default("idle"),
  title: z.string().nullable().optional(),
  cwd: z.string().optional(),
  background: z.boolean().optional(),
  archivedAt: z.string().nullable().optional(),
  requiresAttention: z.boolean().optional(),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable().optional(),
  pendingPermissionsCount: z.number().int().nonnegative().optional(),
  pendingPermissions: z.array(hostPendingPermissionSchema).optional(),
  activeTurn: hostActiveTurnSchema.nullable().optional(),
  lastActivityAt: z.string().optional(),
  updatedAt: z.string().optional(),
  labels: z.record(z.string(), z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type HostAgentSummary = z.infer<typeof hostAgentSummarySchema>;

export const hostWorkspaceSummarySchema = z.object({
  id: z.string().trim().min(1),
  hostId: z.string().trim().min(1),
  projectId: z.string().optional(),
  workspaceDirectory: z.string().optional(),
  directory: z.string().optional(),
  projectRootPath: z.string().optional(),
  name: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type HostWorkspaceSummary = z.infer<typeof hostWorkspaceSummarySchema>;

export const resolvedAssistantIdentitySchema = z.object({
  status: bindingStatusSchema,
  bindingSource: bindingSourceSchema,
  scope: assistantScopeSchema.nullable(),
  binding: assistantBindingSchema.nullable(),
  engine: engineDescriptorSchema.nullable(),
  reason: z.string().min(1),
  candidateAgentIds: z.array(z.string()),
});
export type ResolvedAssistantIdentity = z.infer<typeof resolvedAssistantIdentitySchema>;

/** 统一构造含宿主、用户域、助理 ID、引擎与授权代次的严格作用域键（编码分隔防拼接碰撞）。 */
export function buildScopeKey(scope: AssistantScope): string {
  return [
    encodeURIComponent(scope.hostId),
    encodeURIComponent(scope.userScope),
    encodeURIComponent(scope.assistantId),
    encodeURIComponent(scope.engineId),
    `g${scope.authGeneration}`,
  ].join("::");
}

/** 构造引擎与运行时提供方身份键（不依赖显示名）。 */
export function buildHandlerKey(input: {
  readonly engineId: string;
  readonly provider?: string | null;
}): string {
  const engine = input.engineId.trim().toLowerCase() || DEFAULT_ENGINE_ID;
  const provider = input.provider?.trim().toLowerCase() || "unknown";
  return `${engine}|${provider}`;
}

export { sanitizePublicText };
