import type { TakeoverWriteContext } from "./types";

// 改动原因：提供 Codex/Claude/Pi/OpenCode 四端共享的原生设置规范化、前缀处理与类型兼容辅助函数；
// 业务背景：在并发开发期间保持与共同接口 TakeoverSettings 100% 结构一致，不触碰 core 独占的 shared/types.ts 与 adapters/types.ts；
// 影响范围：server/core/adapters/{codex,claude,pi,opencode,toml-patcher}.ts

export type NativeEffortLevel = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type NativeProtocol = "openai_chat" | "openai_responses" | "anthropic_messages";

export interface NativeRoleSetting {
  model: string;
  effort?: string;
}

export interface NativeTakeoverSettings {
  primaryModel?: string;
  primaryEffort?: string;
  protocol?: string;
  roles?: Record<string, NativeRoleSetting>;
  profile?: string;
  isolatedLaunch?: boolean;
  selectedMcpIds?: string[];
}

export type FieldPatchAction<T> =
  | { action: "keep" }
  | { action: "clear" }
  | { action: "set"; value: T };

const ALL_EFFORTS = new Set<NativeEffortLevel>(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function extractTakeoverSettings(ctx?: TakeoverWriteContext): NativeTakeoverSettings | undefined {
  // 兼容 core 尚未接线前与接线后的 TakeoverWriteContext.settings
  const maybe = (ctx as (TakeoverWriteContext & { settings?: NativeTakeoverSettings }) | undefined)?.settings;
  if (!maybe || typeof maybe !== "object") return undefined;
  return maybe;
}

export function normalizeModelInput(raw: string | undefined): FieldPatchAction<string> {
  if (raw === undefined) return { action: "keep" };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { action: "clear" };
  return { action: "set", value: trimmed };
}

export function normalizeEffortInput(
  raw: string | undefined,
  allowed: readonly NativeEffortLevel[],
  fieldLabel: string,
): FieldPatchAction<NativeEffortLevel> {
  if (raw === undefined) return { action: "keep" };
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return { action: "clear" };
  if (!ALL_EFFORTS.has(trimmed as NativeEffortLevel) || !allowed.includes(trimmed as NativeEffortLevel)) {
    throw new Error(`INVALID_SETTINGS: ${fieldLabel} 不支持推理强度 "${raw}"（允许值：${allowed.join("/")} 或空串清除）`);
  }
  return { action: "set", value: trimmed as NativeEffortLevel };
}

export function normalizeProtocolInput(
  raw: string | undefined,
  allowed: readonly NativeProtocol[],
  targetLabel: string,
): NativeProtocol | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return undefined;
  if (!allowed.includes(trimmed as NativeProtocol)) {
    throw new Error(`INVALID_SETTINGS: ${targetLabel} 不支持接入协议 "${raw}"（允许值：${allowed.join("/")}）`);
  }
  return trimmed as NativeProtocol;
}

export function stripPccPrefix(modelRef: string): string {
  const trimmed = modelRef.trim();
  return trimmed.startsWith("pcc/") ? trimmed.slice(4) : trimmed;
}

export function ensurePccModelRef(modelId: string): string {
  const trimmed = modelId.trim();
  return trimmed.startsWith("pcc/") ? trimmed : `pcc/${trimmed}`;
}

export function normalizeDetectedEffort(raw: unknown): NativeEffortLevel | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  return ALL_EFFORTS.has(lower as NativeEffortLevel) ? (lower as NativeEffortLevel) : undefined;
}

export function hasAnyDetectedSettings(settings: NativeTakeoverSettings): boolean {
  return Boolean(
    settings.primaryModel !== undefined ||
      settings.primaryEffort !== undefined ||
      settings.protocol !== undefined ||
      (settings.roles && Object.keys(settings.roles).length > 0),
  );
}
