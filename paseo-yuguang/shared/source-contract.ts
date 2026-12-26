import { z } from "zod";
import { assistantScopeSchema, sanitizePublicText, type AssistantScope } from "./identity.ts";

/** 当前支持的来源适配契约主版本（不兼容版本一律返回 version_mismatch，绝不静默降级为零值）。 */
export const SOURCE_CONTRACT_VERSION = 1 as const;
/** v1.1 向后兼容次版本：新增可选 `duty`、`openTarget` 与受控可选源只读 SPI。 */
export const SOURCE_CONTRACT_MINOR = 1 as const;

export const DEFAULT_SOURCE_STALE_TTL_MS = 30 * 60 * 1000;

/** 严格单段安全来源标识（禁止 `/`、`\`、`..`、空白与大写）。 */
export const SAFE_SOURCE_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** 插件或页面安全标识符。 */
export const SAFE_PLUGIN_OR_SCREEN_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** 会话或事项安全标识符。 */
export const SAFE_TARGET_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u001f\u007f\s]/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const URL_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e/i;

/**
 * 禁止出现在 `OpenTarget.url` 的 query/fragment 凭据参数键（小写，`-` 归一化为 `_`）。
 * 与 `contracts/shared-utils/redact-secrets.ts`（`URL_CREDENTIAL_QUERY_RE` /
 * `GENERIC_SECRET_KV_RE` / `SENSITIVE_OBJECT_KEY_RE`）语义对齐；
 * 与 `contracts/source-adapter-v1.ts` 保持同构零兄弟依赖校验逻辑。
 */
const FORBIDDEN_URL_CREDENTIAL_KEYS = new Set<string>([
  "token",
  "access_token",
  "refresh_token",
  "auth_token",
  "private_token",
  "oauth_token",
  "auth",
  "authorization",
  "password",
  "passwd",
  "pwd",
  "secret",
  "secret_key",
  "client_secret",
  "app_secret",
  "private_key",
  "api_key",
  "apikey",
  "x_api_key",
  "key",
  "sig",
  "signature",
  "credential",
  "jwt",
  "cookie",
  "set_cookie",
]);

function decodeUrlComponentSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    // 仅解码合法 %XX 序列，避免其他孤立 `%` 阻断后续凭据键检测
    return raw.replace(/%[0-9a-fA-F]{2}/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

function decodePercentIterative(raw: string, maxRounds = 4): string {
  let current = raw;
  for (let i = 0; i < maxRounds; i += 1) {
    const next = decodeUrlComponentSafe(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

function isForbiddenCredentialKey(rawKey: string): boolean {
  const normalized = decodePercentIterative(rawKey)
    .replace(/\+/g, " ")
    .replace(URL_CONTROL_CHAR_RE, "")
    .trim()
    .toLowerCase()
    .replace(/-/g, "_");
  return FORBIDDEN_URL_CREDENTIAL_KEYS.has(normalized);
}

function hasForbiddenCredentialInParams(rawComponent: string, allowBareKeys: boolean): boolean {
  if (!rawComponent) return false;
  if (allowBareKeys) {
    const searchParams = new URLSearchParams(rawComponent);
    for (const key of searchParams.keys()) {
      if (isForbiddenCredentialKey(key)) return true;
    }
  }
  const decoded = decodePercentIterative(rawComponent);
  for (const part of decoded.split(/[?&;#]/)) {
    const eqIdx = part.indexOf("=");
    if (eqIdx < 0) continue;
    if (isForbiddenCredentialKey(part.slice(0, eqIdx))) return true;
  }
  return false;
}

function hasForbiddenUrlCredential(parsed: URL): boolean {
  if (hasForbiddenCredentialInParams(parsed.search, true)) return true;
  if (!parsed.hash) return false;
  const rawHash = parsed.hash.slice(1);
  if (hasForbiddenCredentialInParams(rawHash, false)) return true;
  // SPA hash 路由（如 #/cb?access_token）同时检查 `?` 后的裸键
  const decodedHash = decodePercentIterative(rawHash);
  const hashQueryIdx = decodedHash.indexOf("?");
  return (
    hashQueryIdx >= 0 &&
    hasForbiddenCredentialInParams(decodedHash.slice(hashQueryIdx + 1), true)
  );
}

/**
 * 严格校验 `OpenTarget.url`：仅允许 `https://` 或结构校验通过的 `paseo://`，
 * 显式拒绝 `javascript:`、`data:`、`file:`、`http:`、控制字符、空白换行、路径穿越 `..`、内嵌凭据及 query/fragment 凭据参数（含常见编码与大小写）。
 */
export function isSafeOpenTargetUrl(raw: string): boolean {
  if (typeof raw !== "string") return false;
  if (raw.length === 0 || raw.length > 512) return false;
  if (CONTROL_OR_WHITESPACE_RE.test(raw)) return false;
  if (raw.includes("\\") || raw.includes("..") || PATH_TRAVERSAL_RE.test(raw)) return false;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }

  if (parsed.username || parsed.password) {
    return false;
  }

  if (hasForbiddenUrlCredential(parsed)) {
    return false;
  }

  if (parsed.protocol === "https:") {
    if (!parsed.hostname || parsed.hostname.length > 253) return false;
    if (PATH_TRAVERSAL_RE.test(parsed.pathname)) return false;
    return true;
  }

  if (parsed.protocol === "paseo:") {
    if (!parsed.hostname || !SAFE_PLUGIN_OR_SCREEN_ID_REGEX.test(parsed.hostname)) {
      return false;
    }
    if (PATH_TRAVERSAL_RE.test(parsed.pathname)) return false;
    const segments = parsed.pathname.split("/").filter(Boolean);
    for (const seg of segments) {
      if (!SAFE_TARGET_ID_REGEX.test(seg)) return false;
    }
    return true;
  }

  return false;
}

/** 来源值守态契约（v1.1 增量，向后兼容）。 */
export const sourceDutyStatusSchema = z.object({
  state: z.enum(["listening", "idle", "stale", "unknown"]),
  listening: z.boolean(),
  verified: z.boolean().optional(),
  lastReceiveAt: z.string().trim().min(1).nullable().optional(),
  lastApprovalAt: z.string().trim().min(1).nullable().optional(),
  scopeLabel: z.string().max(120).nullable().optional(),
});
export type SourceDutyStatus = z.infer<typeof sourceDutyStatusSchema>;

/** 受控安全跳转目标契约（v1.1 增量，Zod 校验阶段显式拒绝非法链接与注入 ID）。 */
export const openTargetSchema = z
  .object({
    kind: z.enum(["plugin_screen", "agent_session", "external_url"]),
    pluginId: z.string().regex(SAFE_PLUGIN_OR_SCREEN_ID_REGEX, "pluginId 必须为安全标识符").optional(),
    screenId: z.string().regex(SAFE_PLUGIN_OR_SCREEN_ID_REGEX, "screenId 必须为安全标识符").optional(),
    agentId: z.string().regex(SAFE_TARGET_ID_REGEX, "agentId 必须为安全标识符").optional(),
    itemId: z.string().regex(SAFE_TARGET_ID_REGEX, "itemId 必须为安全标识符").optional(),
    label: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine((v) => !CONTROL_CHAR_RE.test(v), "label 不允许包含控制字符")
      .optional(),
    url: z
      .string()
      .max(512)
      .refine(isSafeOpenTargetUrl, "仅允许安全的 https:// 或结构化 paseo:// 链接")
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.kind === "plugin_screen") {
      if (!val.pluginId || !val.screenId) {
        ctx.addIssue({
          code: "custom",
          message: "plugin_screen 必须提供 pluginId 与 screenId",
        });
      }
      if (val.url !== undefined) {
        ctx.addIssue({ code: "custom", message: "plugin_screen 不允许携带 url" });
      }
    } else if (val.kind === "agent_session") {
      if (!val.agentId) {
        ctx.addIssue({
          code: "custom",
          message: "agent_session 必须提供 agentId",
        });
      }
      if (val.url !== undefined) {
        ctx.addIssue({ code: "custom", message: "agent_session 不允许携带 url" });
      }
    } else if (val.kind === "external_url") {
      if (!val.url) {
        ctx.addIssue({
          code: "custom",
          message: "external_url 必须提供合法 url",
        });
      }
    }
  });
export type OpenTarget = z.infer<typeof openTargetSchema>;

/** 对已校验或待输出的值守态文本字段执行脱敏。 */
export function sanitizeDutyStatus(duty: SourceDutyStatus | undefined): SourceDutyStatus | undefined {
  if (!duty) return undefined;
  const parsed = sourceDutyStatusSchema.safeParse(duty);
  if (!parsed.success) return undefined;
  const d = parsed.data;
  const cleanLabel =
    typeof d.scopeLabel === "string"
      ? sanitizePublicText(d.scopeLabel, 120) || null
      : d.scopeLabel ?? null;
  return {
    state: d.state,
    listening: d.state === "listening" && d.listening === true,
    ...(d.verified !== undefined ? { verified: d.verified } : {}),
    ...(d.lastReceiveAt !== undefined ? { lastReceiveAt: d.lastReceiveAt } : {}),
    ...(d.lastApprovalAt !== undefined ? { lastApprovalAt: d.lastApprovalAt } : {}),
    ...(d.scopeLabel !== undefined ? { scopeLabel: cleanLabel } : {}),
  };
}

/** 校验并脱敏安全跳转目标；非法目标一律丢弃返回 undefined，绝不透传原始未校验链接。 */
export function sanitizeOpenTarget(target: OpenTarget | undefined): OpenTarget | undefined {
  if (!target) return undefined;
  const parsed = openTargetSchema.safeParse(target);
  if (!parsed.success) return undefined;
  const t = parsed.data;
  const cleanLabel = t.label ? sanitizePublicText(t.label, 80) : undefined;
  const candidate: OpenTarget = {
    ...t,
    ...(cleanLabel ? { label: cleanLabel } : {}),
  };
  const rechecked = openTargetSchema.safeParse(candidate);
  return rechecked.success ? rechecked.data : undefined;
}

export const sourceAvailabilityStatusSchema = z.enum([
  "ready",
  "empty",
  "not_installed",
  "unavailable",
  "stale",
  "version_mismatch",
  "unauthorized",
]);
export type SourceAvailabilityStatus = z.infer<typeof sourceAvailabilityStatusSchema>;

export const matterKindSchema = z.enum([
  "actionable",
  "discovery",
  "ordinary_chat",
]);
export type MatterKind = z.infer<typeof matterKindSchema>;

export const matterStateSchema = z.enum([
  "waiting_decision",
  "in_progress",
  "done",
  "dismissed",
]);
export type MatterState = z.infer<typeof matterStateSchema>;

export const evidenceRefSchema = z.object({
  refId: z.string().trim().min(1).max(160),
  label: z.string().trim().min(1).max(120),
  observedAt: z.string().trim().min(1),
});
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;

/**
 * 来源适配层产出的标准化只读事项观测。
 * 去重与乱序裁决严格基于：来源 + 事项 + 动作 + 轮次 + 授权域。
 */
export const sourceMatterObservationSchema = z.object({
  sourceId: z.string().trim().min(1).max(80),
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
  authDomain: assistantScopeSchema,
});
export type SourceMatterObservation = z.infer<typeof sourceMatterObservationSchema>;
export type SourceMatterObservationInput = z.input<typeof sourceMatterObservationSchema>;

export const sourceReadResultSchema = z.object({
  sourceId: z.string().trim().min(1).max(80),
  contractVersion: z.number().int().positive(),
  status: sourceAvailabilityStatusSchema,
  observedAt: z.string().trim().min(1),
  ttlMs: z.number().int().nonnegative().optional(),
  reason: z.string().max(300).optional(),
  duty: sourceDutyStatusSchema.optional(),
  defaultOpenTarget: openTargetSchema.optional(),
  observations: z.array(sourceMatterObservationSchema).default([]),
});
export type SourceReadResult = z.infer<typeof sourceReadResultSchema>;

export interface SourceReadContext {
  readonly scope: AssistantScope;
  readonly nowMs: number;
  readonly staleTtlMs: number;
  readonly signal?: AbortSignal;
}

/**
 * 版本化可选来源适配接口（供内置宿主源与未来私有/扩展只读提供方共同遵守）。
 * 公开核心绝不直接读写其他插件内部文件或绑定私有协议。
 */
export interface SourceAdapter {
  readonly sourceId: string;
  readonly displayName: string;
  readonly contractVersion: number;
  readonly kind: "builtin_host" | "optional_provider";
  readonly required?: boolean;
  readSnapshot(context: SourceReadContext): Promise<SourceReadResult> | SourceReadResult;
}

/** 构造严格去重键：授权域（宿主/用户/助理/引擎/代次）+ 来源 + 事项 + 动作 + 轮次。 */
export function buildObservationDedupKey(
  obs: Pick<
    SourceMatterObservation,
    "authDomain" | "sourceId" | "matterId" | "actionKey" | "roundKey"
  >,
): string {
  return [
    encodeURIComponent(obs.authDomain.hostId),
    encodeURIComponent(obs.authDomain.userScope),
    encodeURIComponent(obs.authDomain.assistantId),
    encodeURIComponent(obs.authDomain.engineId),
    `g${obs.authDomain.authGeneration}`,
    encodeURIComponent(obs.sourceId),
    encodeURIComponent(obs.matterId),
    encodeURIComponent(obs.actionKey),
    encodeURIComponent(obs.roundKey),
  ].join("::");
}

/** 构造动作级状态轨键（用于跨轮次乱序拦截、已办消解与重开追踪）。 */
export function buildActionTrackKey(
  obs: Pick<
    SourceMatterObservation,
    "authDomain" | "sourceId" | "matterId" | "actionKey"
  >,
): string {
  return [
    encodeURIComponent(obs.authDomain.hostId),
    encodeURIComponent(obs.authDomain.userScope),
    encodeURIComponent(obs.authDomain.assistantId),
    encodeURIComponent(obs.authDomain.engineId),
    `g${obs.authDomain.authGeneration}`,
    encodeURIComponent(obs.sourceId),
    encodeURIComponent(obs.matterId),
    encodeURIComponent(obs.actionKey),
  ].join("::");
}
