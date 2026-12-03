import type { PluginAttachmentItem } from "@getpaseo/plugin";
import { z } from "zod";

/** L2 三入口共用的唯一附件源 ID，保证从 + 号、时间线卡片、Composer Pill 挂载/移除的是同一份附件。 */
export const EARLY_CONSTRAINTS_SOURCE_ID = "early-constraints";

/** 时间线裁剪替换卡片的插件条目 kind 与契约版本。 */
export const PROVIDER_SWITCH_LEDGER_KIND = "context-handoff-provider-switch-ledger";
export const PROVIDER_SWITCH_LEDGER_VERSION = 1;

/** 滚动约束账本只读快照契约（服务端 RPC 返回，客户端纯展示与附件构造共用）。 */
export const constraintLedgerSnapshotSchema = z.object({
  exists: z.boolean(),
  agentId: z.string(),
  summary: z.string(),
  bytes: z.number().int().nonnegative(),
  updatedAt: z.string().nullable(),
});

export type ConstraintLedgerSnapshot = z.infer<typeof constraintLedgerSnapshotSchema>;

/** 保留原 provider_switch 上下文并附带裁剪明细的插件时间线卡片数据结构。 */
export const providerSwitchLedgerDataSchema = z.object({
  fromProvider: z.string(),
  toProvider: z.string(),
  fromModel: z.string().nullable().optional(),
  toModel: z.string().nullable().optional(),
  fromSessionId: z.string().nullable().optional(),
  toSessionId: z.string().nullable().optional(),
  context: z.object({
    includedItems: z.number(),
    truncated: z.boolean(),
    charCount: z.number(),
    budgetChars: z.number(),
    omittedReasons: z.array(z.string()).optional(),
  }),
});

export type ProviderSwitchLedgerData = z.infer<typeof providerSwitchLedgerDataSchema>;

/** 按 agentId 生成稳定的附件条目 ID，供 addAttachment / removeAttachment 跨入口幂等匹配。 */
export function getConstraintAttachmentId(agentId: string): string {
  return `${EARLY_CONSTRAINTS_SOURCE_ID}:${agentId}`;
}

/** 将 UTF-8 字节数格式化为紧凑可读体积文案（供 Pill 与卡片展示）。 */
export function formatLedgerByteSize(bytes: number): string {
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`;
  }
  return `${Math.max(0, Math.round(bytes))}B`;
}

function truncateDisplayChars(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = [...normalized];
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

function shortHash4(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 4);
}

function formatShortAgentId(agentId: string): string {
  if (agentId.length <= 16) return agentId;
  return `${agentId.slice(0, 8)}…${shortHash4(agentId)}`;
}

function extractGoalPreviewFromSummary(summary: string): string {
  for (const rawLine of summary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("##")) continue;
    if (line.startsWith("- 初始目标:")) {
      return truncateDisplayChars(line.slice("- 初始目标:".length), 28);
    }
    return truncateDisplayChars(line.replace(/^[-*]\s+/, ""), 28);
  }
  return "";
}

/** 构造符合 Paseo 0.19 PluginAttachmentItemSchema（含合法 HTTPS URL）的标准约束账本附件对象。 */
export function buildConstraintAttachmentItem(
  snapshot: ConstraintLedgerSnapshot,
  options?: { goalPreview?: string | null },
): PluginAttachmentItem {
  const safeId = encodeURIComponent(snapshot.agentId);
  const shortAgent = formatShortAgentId(snapshot.agentId);
  const sizeLabel = formatLedgerByteSize(snapshot.bytes);
  const rawGoal = options?.goalPreview !== undefined ? (options.goalPreview ?? "") : "";
  const goalPreview = rawGoal
    ? truncateDisplayChars(rawGoal, 28)
    : extractGoalPreviewFromSummary(snapshot.summary);
  const title = goalPreview ? `早期目标与约束 · ${goalPreview}` : `早期目标与约束 (${shortAgent})`;
  const subtitle = snapshot.updatedAt
    ? `${shortAgent} · ${sizeLabel} · ${snapshot.updatedAt}`
    : `${shortAgent} · ${sizeLabel}`;

  return {
    id: getConstraintAttachmentId(snapshot.agentId),
    identifier: `constraints-${shortAgent}`,
    title,
    subtitle,
    url: `https://paseo.local/plugins/context-handoff/ledgers/${safeId}`,
    text: snapshot.summary,
    resourceType: "context-handoff-constraint-ledger",
  };
}
