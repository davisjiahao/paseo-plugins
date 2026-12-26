import { z } from "zod";

/**
 * 通用提醒/注意事件信箱契约（v1，零内网词）。
 * - 磁盘约定：`<attentionBridgeRoot>/events/evt-<eventId>.json`（目录 0700、文件 0600，原子 tmp->rename）
 * - 仅允许 P0 / P1 / P2 提醒与 `resolve_attention` 消解事件，严禁过程日志进入信箱。
 */

export const ATTENTION_EVENT_PROTOCOL_VERSION = 1 as const;
export const ATTENTION_EVENT_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
export const ATTENTION_CALLER_PLUGIN_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ATTENTION_EVENT_MAX_BYTES = 32_768;
export const DEFAULT_P1_ESCALATE_AFTER_SECONDS = 180;

export const ATTENTION_PRIORITIES = ["P0", "P1", "P2"] as const;
export const attentionPrioritySchema = z.enum(ATTENTION_PRIORITIES);
export type AttentionPriority = z.infer<typeof attentionPrioritySchema>;

export const DESKTOP_NOTIFY_STATUSES = [
  "sent",
  "suppressed",
  "deduplicated",
  "rate_limited",
  "unsupported",
] as const;
export const desktopNotifyStatusSchema = z.enum(DESKTOP_NOTIFY_STATUSES);
export type DesktopNotifyStatus = z.infer<typeof desktopNotifyStatusSchema>;

export const attentionActionButtonSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(48),
    style: z.enum(["primary", "default", "danger"]).optional(),
    actionType: z.enum([
      "send_agent_prompt",
      "approve_kickoff",
      "open_paseo",
      "dismiss",
    ]),
    payload: z.record(z.string(), z.union([z.string().max(256), z.number(), z.boolean()])),
  })
  .strict();
export type AttentionActionButton = z.infer<typeof attentionActionButtonSchema>;

export const attentionEventSchema = z
  .object({
    version: z.literal(ATTENTION_EVENT_PROTOCOL_VERSION),
    eventId: z.string().regex(ATTENTION_EVENT_ID_REGEX, "eventId 必须匹配安全标识格式"),
    createdAt: z.string().trim().min(1),
    callerPlugin: z
      .string()
      .regex(ATTENTION_CALLER_PLUGIN_REGEX, "callerPlugin 必须为合法插件标识"),
    priority: attentionPrioritySchema,
    kind: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(160),
    summary: z.string().max(1000),
    agentId: z.string().trim().min(1).max(128).optional(),
    workspaceId: z.string().trim().min(1).max(128).optional(),
    issueId: z.string().trim().min(1).max(128).optional(),
    issueIdentifier: z.string().trim().min(1).max(64).optional(),
    desktopStatus: desktopNotifyStatusSchema.optional(),
    escalateAfterSeconds: z.number().int().min(0).max(86_400).optional(),
    dedupKey: z.string().trim().min(1).max(160),
    resolveDedupKey: z.string().trim().min(1).max(160).optional(),
    actions: z.array(attentionActionButtonSchema).max(6).optional(),
  })
  .strict();
export type AttentionEventV1 = z.infer<typeof attentionEventSchema>;

export type ParseAttentionEventResult =
  | { readonly ok: true; readonly data: AttentionEventV1 }
  | { readonly ok: false; readonly error: string };

export function parseAttentionEvent(input: unknown): ParseAttentionEventResult {
  const parsed = attentionEventSchema.safeParse(input);
  if (parsed.success) {
    return { ok: true, data: parsed.data };
  }
  const summary = parsed.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ");
  return { ok: false, error: summary || "invalid attention event" };
}
