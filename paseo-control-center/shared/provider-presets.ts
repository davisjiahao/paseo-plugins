import { PROVIDER_PRESET_CATALOG_DATA } from "./provider-presets-data";

// 改动原因：定义 PCC 供应商预设共享类型、URL/环回校验与检索/变体下钻纯函数（仅含静态公开结构，供前端与服务端共用）；业务背景：支撑 PQS-01 同页单一供应商选择、地区/套餐/协议按需展开及环回无凭据校验；影响范围：shared/provider-presets.ts

export type ProviderPresetProtocol = "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini";
export type ProviderPathMode = "legacy" | "base-relative";
export type ProviderCredentialMode = "protocol-default" | "bearer" | "loopback-none";
export type ProviderRestrictedCategory = "oauth" | "cloud_signature" | "needs_parameters" | "adapter_required";
export type ProviderOAuthId = "codex" | "claude" | "antigravity";

export interface ProviderPresetVariant {
  id: string;
  label: string;
  region?: string;
  plan?: string;
  protocol: ProviderPresetProtocol;
  baseUrl: string;
  pathMode: ProviderPathMode;
  credentialMode: ProviderCredentialMode;
  defaultModel?: string;
  sourceRefs: string[];
}

export interface ProviderRestrictedEntry {
  id: string;
  label: string;
  category: ProviderRestrictedCategory;
  oauthProvider?: ProviderOAuthId;
  endpointTemplate?: string;
  reason: string;
  sourceRefs: string[];
}

export interface ProviderPresetEntry {
  id: string;
  name: string;
  aliases: string[];
  tags: string[];
  variants: ProviderPresetVariant[];
  restrictedEntries: ProviderRestrictedEntry[];
}

export interface ProviderPresetCatalog {
  schemaVersion: number;
  tag: string;
  commit: string;
  providers: ProviderPresetEntry[];
}

export const PROVIDER_PRESET_CATALOG: ProviderPresetCatalog = PROVIDER_PRESET_CATALOG_DATA;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** 判定 URL 主机是否为允许无凭据直连的本机环回地址 */
export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** 规范化目标 Base URL 便于比较目标是否变更（保留 scheme/host/有效端口与去尾斜杠路径） */
export function normalizeProviderBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${normalizedPath}${parsed.search}`;
}

/** 统一校验上游 Base URL 契约（仅允许 http/https，禁止 userinfo/query/fragment/port=0，保留子路径） */
export function validateProviderBaseUrl(
  rawUrl: string,
): { ok: true; url: URL; normalizedBaseUrl: string } | { ok: false; code: "INVALID_TARGET"; message: string } {
  // 改动原因：统一客户端与服务端保存/发现的 URL 校验规则，消除校验分叉与凭据注入面；影响范围：shared/、client/、server/modules/providers/
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, code: "INVALID_TARGET", message: "Base URL 不能为空" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: "INVALID_TARGET", message: "Base URL 格式无效" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, code: "INVALID_TARGET", message: "Base URL 仅支持 http 或 https 协议" };
  }
  const authority = trimmed.slice(parsed.protocol.length + 2).split(/[/?#]/, 1)[0] ?? "";
  if (parsed.username || parsed.password || authority.includes("@")) {
    return { ok: false, code: "INVALID_TARGET", message: "Base URL 不得包含内嵌用户名或密码" };
  }
  if (parsed.search || trimmed.includes("?")) {
    return { ok: false, code: "INVALID_TARGET", message: "Base URL 不得包含查询参数 (?query)" };
  }
  if (parsed.hash || trimmed.includes("#")) {
    return { ok: false, code: "INVALID_TARGET", message: "Base URL 不得包含片段标识 (#fragment)" };
  }
  if (!parsed.hostname || parsed.port === "0") {
    return { ok: false, code: "INVALID_TARGET", message: "Base URL 目标主机或端口无效" };
  }
  return {
    ok: true,
    url: parsed,
    normalizedBaseUrl: normalizeProviderBaseUrl(trimmed),
  };
}

/** 按供应商 ID 精确读取预设条目 */
export function getProviderPresetById(id: string): ProviderPresetEntry | undefined {
  return PROVIDER_PRESET_CATALOG.providers.find((p) => p.id === id);
}

/** 按中英文名、别名、标签及公开端点 URL 搜索供应商预设（纯本地零网络） */
export function searchProviderPresets(query: string): ProviderPresetEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return PROVIDER_PRESET_CATALOG.providers;
  const scored: Array<{ entry: ProviderPresetEntry; score: number }> = [];
  for (const entry of PROVIDER_PRESET_CATALOG.providers) {
    const nameLower = entry.name.toLowerCase();
    let score = 0;
    if (nameLower === q || entry.id === q) score = 100;
    else if (nameLower.startsWith(q)) score = 80;
    else if (entry.aliases.some((a) => a.toLowerCase() === q)) score = 75;
    else if (nameLower.includes(q)) score = 60;
    else if (entry.aliases.some((a) => a.toLowerCase().includes(q))) score = 50;
    else if (entry.variants.some((v) => v.baseUrl.toLowerCase().includes(q))) score = 40;
    else if (
      entry.restrictedEntries.some(
        (r) =>
          r.label.toLowerCase().includes(q) ||
          (r.endpointTemplate ? r.endpointTemplate.toLowerCase().includes(q) : false),
      )
    ) {
      score = 30;
    } else if (entry.tags.some((t) => t.toLowerCase().includes(q))) {
      score = 20;
    }
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
  return scored.map((s) => s.entry);
}

/** 提取指定供应商的可按需展开维度（地区、套餐、协议） */
export function getProviderVariantDrilldown(entry: ProviderPresetEntry): {
  regions: string[];
  plans: string[];
  protocols: ProviderPresetProtocol[];
} {
  const regions = new Set<string>();
  const plans = new Set<string>();
  const protocols = new Set<ProviderPresetProtocol>();
  for (const v of entry.variants) {
    if (v.region) regions.add(v.region);
    if (v.plan) plans.add(v.plan);
    protocols.add(v.protocol);
  }
  return {
    regions: [...regions],
    plans: [...plans],
    protocols: [...protocols],
  };
}
