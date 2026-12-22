export const BETTER = "better-paseo-antigravity";

export function providerFamily(provider: string) {
  switch (provider) {
    case BETTER:
    case "antigravity": return "antigravity";
    case "codex":
    case "codex-alt": return "codex";
    default: return null;
  }
}

// 仅列举已验证的 ID，禁止按前缀或用户输入拼接别名。
export function handoffPeer(provider: string) {
  switch (provider) {
    case "antigravity": return BETTER;
    case BETTER: return "antigravity";
    case "codex": return "codex-alt";
    case "codex-alt": return "codex";
    default: return null;
  }
}

export type SafeMode = "default" | "auto" | "auto-review" | "accept-edits" | "plan" | "full-access";

const ALLOWED_SOURCE_MODES: Readonly<Record<"antigravity" | "codex", ReadonlySet<string>>> = {
  antigravity: new Set(["default", "accept-edits", "auto", "plan", "full-access"]),
  codex: new Set(["auto", "auto-review", "full-access"]),
};

export function hasPendingPermissions(...sources: unknown[]): boolean {
  return sources.some(source => {
    const perms = (source as { pendingPermissions?: unknown } | null)?.pendingPermissions;
    if (perms instanceof Map || perms instanceof Set) return perms.size > 0;
    return !!perms && Object.keys(perms).length > 0;
  });
}

/** 同族允许原样继承已知模式（含只读 plan），跨族固定使用目标保守模式且严禁将只读 plan 提权为可写模式。 */
export function resolveSafeTargetMode(
  sourceProvider: string,
  currentModeId: string | null | undefined,
  targetProvider: string,
): SafeMode | null {
  const source = providerFamily(sourceProvider);
  const target = providerFamily(targetProvider);
  if (!source || !target || !currentModeId || !ALLOWED_SOURCE_MODES[source].has(currentModeId)) return null;
  if (source === target) return currentModeId as SafeMode;
  // 安全不变量：跨族切换时，只读 plan 模式严禁回落为可写的 auto/default 造成只读提权。
  if (currentModeId === "plan") return null;
  return target === "codex" ? "auto" : "default";
}
