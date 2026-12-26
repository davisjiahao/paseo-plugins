// @generated-sync-copy source=contracts/shared-utils/resolve-parent-agent-id.ts
// DO NOT EDIT DIRECTLY — edit the source template and run: node scripts/sync-shared-utils.mjs --sync
/**
 * 单文件零外部依赖父会话 ID 统一解析微工具模板。
 * 统一解析 `parentAgentId` / `parentAgent.id` / `labels["paseo.parent-agent-id"]` / `handoffFromSessionId`。
 */

export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id" as const;
export const HANDOFF_FROM_SESSION_ID_LABEL = "paseo.handoff-from-session-id" as const;
export const HANDOFF_FROM_SESSION_ID_META_KEY = "paseo.handoffFromSessionId" as const;

export interface ParentAgentIdSource {
  readonly parentAgentId?: string | null;
  readonly parentAgent?: { readonly id?: string | null } | null;
  readonly handoffFromSessionId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

export interface ResolveParentAgentIdOptions {
  /** 是否在缺失直接父会话时回退解析交接来源会话 ID（默认 true）。 */
  readonly includeHandoff?: boolean;
}

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 仅解析直接父子派生关系（`parentAgentId` / `parentAgent.id` / `labels["paseo.parent-agent-id"]`）。 */
export function resolveDirectParentAgentId(
  source: ParentAgentIdSource | null | undefined,
): string | null {
  if (!source) return null;
  return (
    readTrimmedString(source.parentAgentId) ??
    readTrimmedString(source.parentAgent?.id) ??
    readTrimmedString(source.labels?.[PARENT_AGENT_ID_LABEL]) ??
    null
  );
}

/** 仅解析会话交接/接力来源 ID（`handoffFromSessionId` / label / metadata）。 */
export function resolveHandoffFromSessionId(
  source: ParentAgentIdSource | null | undefined,
): string | null {
  if (!source) return null;
  return (
    readTrimmedString(source.handoffFromSessionId) ??
    readTrimmedString(source.labels?.[HANDOFF_FROM_SESSION_ID_LABEL]) ??
    readTrimmedString(source.metadata?.[HANDOFF_FROM_SESSION_ID_META_KEY]) ??
    null
  );
}

/**
 * 统一解析父会话 ID：优先直接父会话，按需回退至交接来源会话 ID。
 */
export function resolveParentAgentId(
  source: ParentAgentIdSource | null | undefined,
  options: ResolveParentAgentIdOptions = {},
): string | null {
  if (!source) return null;
  const direct = resolveDirectParentAgentId(source);
  if (direct) return direct;
  if (options.includeHandoff === false) {
    return null;
  }
  return resolveHandoffFromSessionId(source);
}
