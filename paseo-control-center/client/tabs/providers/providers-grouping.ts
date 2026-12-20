import type { ProviderModelMetadata, UpstreamAccountViewSchema } from "../../../shared/rpc"; // 引入脱敏账号视图与逐模型元数据契约
import { formatModelCapabilities, formatTokenLimit } from "./providerPresetHelpers"; // 复用统一 Token 单位与能力文案格式化
import { extractDomainLabel } from "./providers-helpers"; // 复用安全 URL 域名提取函数

// 改动原因：T02 新增上游账号厂商归组、分类筛选、排序与去噪元数据摘要纯函数模块；业务背景：支撑「模型与路由」默认按厂商折叠分组视图与去「未提供」噪音卡片展示；影响范围：client/tabs/providers/、tests/providers/

export type AccountView = typeof UpstreamAccountViewSchema["_output"];

export type AccountFilterCategory = "all" | "healthy" | "attention" | "oauth" | "apikey"; // 账号快捷筛选分类
export type AccountSortMode = "default" | "status" | "name" | "models"; // 账号排序策略

export interface VendorAccountGroup { // 厂商分组视图模型
  readonly vendorKey: string; // 归一化分组稳定键（优先 host，缺失回退规范化 label）
  readonly displayName: string; // 面向用户展示的厂商名
  readonly host: string; // 归一化域名（无有效 URL 时为空串）
  readonly monogram: string; // 厂商首字母微标（1-2 字符）
  readonly isInternalGateway: boolean; // 是否为内部/局域网网关（用于辅助徽标提示）
  readonly accounts: readonly AccountView[]; // 组内按原始相对顺序保留的账号列表
  readonly healthyCount: number; // 状态为正常（active 且无需补凭据）的账号数
  readonly attentionCount: number; // 待补凭据、冷却中、凭据过期或已禁用的账号数
}

interface KnownVendorProfile { // 常见主流厂商 host 归一与品牌名映射表
  readonly vendorKey: string;
  readonly displayName: string;
  readonly monogram: string;
  readonly matchHost: (host: string) => boolean;
}

const KNOWN_VENDOR_PROFILES: readonly KnownVendorProfile[] = [
  {
    vendorKey: "kimi",
    displayName: "Kimi Code",
    monogram: "K",
    matchHost: (h) => h === "api.kimi.ai" || h.endsWith(".kimi.ai") || h === "api.moonshot.cn" || h.endsWith(".moonshot.cn") || h.endsWith(".moonshot.ai"),
  },
  {
    vendorKey: "deepseek",
    displayName: "DeepSeek",
    monogram: "D",
    matchHost: (h) => h === "api.deepseek.com" || h.endsWith(".deepseek.com"),
  },
  {
    vendorKey: "openrouter",
    displayName: "OpenRouter",
    monogram: "O",
    matchHost: (h) => h === "openrouter.ai" || h.endsWith(".openrouter.ai"),
  },
  {
    vendorKey: "google-gemini",
    displayName: "Google Gemini",
    monogram: "G",
    matchHost: (h) => h === "generativelanguage.googleapis.com" || h.endsWith(".googleapis.com"),
  },
  {
    vendorKey: "anthropic",
    displayName: "Anthropic",
    monogram: "A",
    matchHost: (h) => h === "api.anthropic.com" || h.endsWith(".anthropic.com"),
  },
  {
    vendorKey: "openai",
    displayName: "OpenAI",
    monogram: "O",
    matchHost: (h) => h === "api.openai.com" || h.endsWith(".openai.com"),
  },
  {
    vendorKey: "zhipu",
    displayName: "智谱清言 / GLM",
    monogram: "Z",
    matchHost: (h) => h === "open.bigmodel.cn" || h.endsWith(".bigmodel.cn") || h.endsWith(".z.ai"),
  },
  {
    vendorKey: "minimax",
    displayName: "MiniMax",
    monogram: "M",
    matchHost: (h) => h.endsWith(".minimax.chat") || h.endsWith(".minimaxi.com") || h.endsWith(".minimax.io"),
  },
  {
    vendorKey: "aliyun-dashscope",
    displayName: "通义千问 / DashScope",
    monogram: "Q",
    matchHost: (h) => h.endsWith(".aliyuncs.com"),
  },
  {
    vendorKey: "volcengine",
    displayName: "火山方舟 / Doubao",
    monogram: "V",
    matchHost: (h) => h.endsWith(".volces.com"),
  },
  {
    vendorKey: "siliconflow",
    displayName: "SiliconFlow",
    monogram: "S",
    matchHost: (h) => h.endsWith(".siliconflow.cn") || h.endsWith(".siliconflow.com"),
  },
  {
    vendorKey: "xai",
    displayName: "xAI / Grok",
    monogram: "X",
    matchHost: (h) => h === "api.x.ai" || h.endsWith(".x.ai"),
  },
  {
    vendorKey: "groq",
    displayName: "Groq",
    monogram: "G",
    matchHost: (h) => h === "api.groq.com" || h.endsWith(".groq.com"),
  },
  {
    vendorKey: "llm-proxy",
    displayName: "llm-proxy",
    monogram: "L",
    matchHost: (h) => h.startsWith("llm-proxy.") || h === "llm-proxy",
  },
];

/** 判断账号是否处于健康可用态（active、未禁用且不缺凭据） */
export function isAccountHealthy(acct: AccountView): boolean {
  return !acct.needsCredentials && !acct.disabled && acct.state === "active";
}

/** 判断账号是否需要关注（待补凭据、冷却中、凭据过期或已禁用） */
export function isAccountNeedsAttention(acct: AccountView): boolean {
  return !isAccountHealthy(acct);
}

function normalizeHostFromBaseUrl(baseUrl: string): string { // 严格提取小写 host（无效 URL 返回空串以便回退 label）
  const trimmed = baseUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return (parsed.host || "").trim().toLowerCase();
  } catch {
    return "";
  }
}

function isInternalHost(host: string): boolean { // 识别内部网关与本机环回域名
  if (!host) return false;
  const hostname = host.replace(/^\[|\]$/g, "").split(":")[0] ?? host;
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.includes(".intra.") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.startsWith("10.") ||
    hostname.startsWith("192.168.")
  );
}

function normalizeLabelKey(label: string): string { // 规范化账号名作为无 URL 时的回退厂商键
  return label
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]/g, "");
}

function stripProtocolSuffixFromLabel(label: string): string { // 从形如 "Kimi Code (Anthropic)" 中提取清爽厂商名
  return label
    .replace(/\s*[\(\[（【](?:openai|openai\s*chat|openai\s*responses|responses|anthropic|anthropic\s*messages|claude|gemini|gemini\s*native|chat)[\)\]）】]\s*$/i, "")
    .replace(/\s*[-–·/]\s*(?:openai|openai\s*chat|openai\s*responses|responses|anthropic|anthropic\s*messages|gemini)\s*$/i, "")
    .trim();
}

function buildMonogram(name: string): string { // 取厂商显示名首字符作为微标（优先英文大写字母/数字，否则取首个中文字符）
  const trimmed = name.trim();
  if (!trimmed) return "P";
  const match = /[A-Za-z0-9\u4e00-\u9fa5]/.exec(trimmed);
  return match ? match[0]!.toUpperCase() : trimmed.charAt(0).toUpperCase();
}

function deriveDisplayNameFromHost(host: string, fallbackLabel: string): string { // 从未知域名推导可读厂商显示名
  const hostname = host.replace(/^\[|\]$/g, "").split(":")[0] ?? host;
  if (!hostname) return fallbackLabel.trim() || "自定义供应商";
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") {
    return `本机服务 (${host})`;
  }
  const segments = hostname.split(".").filter(Boolean);
  // 对 llm-proxy.intra.example.com 取首段，对 api.foo.com 取核心品牌段
  if (segments.length >= 2) {
    const first = segments[0]!;
    if (first === "api" || first === "gateway" || first === "open" || first === "www") {
      const core = segments[1]!;
      return core.charAt(0).toUpperCase() + core.slice(1);
    }
    if (hostname.includes(".intra.") || hostname.endsWith(".internal") || hostname.endsWith(".local")) {
      return first;
    }
    return first.charAt(0).toUpperCase() + first.slice(1);
  }
  const cleanedLabel = stripProtocolSuffixFromLabel(fallbackLabel);
  return cleanedLabel || hostname;
}

interface ResolvedVendorIdentity {
  readonly vendorKey: string;
  readonly displayName: string;
  readonly host: string;
  readonly monogram: string;
  readonly isInternalGateway: boolean;
}

function resolveVendorIdentity(acct: AccountView): ResolvedVendorIdentity { // 归一单个账号对应的厂商分组元信息
  const host = normalizeHostFromBaseUrl(acct.baseUrl);
  if (host) {
    const hostWithoutPort = host.replace(/^\[|\]$/g, "").split(":")[0] ?? host;
    const known = KNOWN_VENDOR_PROFILES.find((p) => p.matchHost(hostWithoutPort));
    if (known) {
      return {
        vendorKey: known.vendorKey,
        displayName: known.displayName,
        host,
        monogram: known.monogram,
        isInternalGateway: isInternalHost(host),
      };
    }
    const displayName = deriveDisplayNameFromHost(host, acct.label);
    return {
      vendorKey: `host:${host}`,
      displayName,
      host,
      monogram: buildMonogram(displayName),
      isInternalGateway: isInternalHost(host),
    };
  }

  // OAuth 且缺失 baseUrl 时优先按 oauthProvider 归组
  if (acct.authType === "oauth" && acct.oauthProvider) {
    const oauthName =
      acct.oauthProvider === "claude"
        ? "Claude OAuth"
        : acct.oauthProvider === "codex"
          ? "Codex OAuth"
          : "Antigravity OAuth";
    return {
      vendorKey: `oauth:${acct.oauthProvider}`,
      displayName: oauthName,
      host: "",
      monogram: buildMonogram(oauthName),
      isInternalGateway: false,
    };
  }

  const cleanedLabel = stripProtocolSuffixFromLabel(acct.label) || acct.label.trim() || acct.accountId;
  const fallbackKey = normalizeLabelKey(cleanedLabel) || acct.accountId.toLowerCase();
  const domainFallback = acct.baseUrl.trim() ? extractDomainLabel(acct.baseUrl) : "";
  return {
    vendorKey: `label:${fallbackKey}`,
    displayName: cleanedLabel,
    host: domainFallback,
    monogram: buildMonogram(cleanedLabel),
    isInternalGateway: false,
  };
}

/**
 * 按厂商/域名归组上游账号，保持首次出现顺序与组内相对顺序稳定。
 */
export function groupAccountsByVendor(accounts: readonly AccountView[]): VendorAccountGroup[] {
  const bucketOrder: string[] = [];
  const buckets = new Map<
    string,
    {
      identity: ResolvedVendorIdentity;
      accounts: AccountView[];
      healthyCount: number;
      attentionCount: number;
    }
  >();

  for (const acct of accounts) {
    const identity = resolveVendorIdentity(acct);
    let bucket = buckets.get(identity.vendorKey);
    if (!bucket) {
      bucket = {
        identity,
        accounts: [],
        healthyCount: 0,
        attentionCount: 0,
      };
      buckets.set(identity.vendorKey, bucket);
      bucketOrder.push(identity.vendorKey);
    }
    bucket.accounts.push(acct);
    if (isAccountHealthy(acct)) {
      bucket.healthyCount += 1;
    } else {
      bucket.attentionCount += 1;
    }
  }

  return bucketOrder.map((key) => {
    const bucket = buckets.get(key)!;
    return {
      vendorKey: bucket.identity.vendorKey,
      displayName: bucket.identity.displayName,
      host: bucket.identity.host,
      monogram: bucket.identity.monogram,
      isInternalGateway: bucket.identity.isInternalGateway,
      accounts: bucket.accounts,
      healthyCount: bucket.healthyCount,
      attentionCount: bucket.attentionCount,
    };
  });
}

/**
 * 按状态或认证方式筛选账号。
 */
export function filterAccountsByCategory(
  accounts: readonly AccountView[],
  category: AccountFilterCategory,
): AccountView[] {
  switch (category) {
    case "healthy":
      return accounts.filter(isAccountHealthy);
    case "attention":
      return accounts.filter(isAccountNeedsAttention);
    case "oauth":
      return accounts.filter((a) => a.authType === "oauth");
    case "apikey":
      return accounts.filter((a) => a.authType === "api_key");
    default:
      return [...accounts];
  }
}

function getAccountStatusRank(acct: AccountView): number { // 状态排序权重：待补凭据/过期/冷却优先关注，正常其次，禁用靠后
  if (acct.needsCredentials) return 0;
  if (acct.state === "auth_expired") return 1;
  if (acct.state === "cooldown") return 2;
  if (acct.state === "active" && !acct.disabled) return 3;
  return 4;
}

/**
 * 稳定排序上游账号（不修改入参数组）。
 */
export function sortAccounts(
  accounts: readonly AccountView[],
  sortBy: AccountSortMode,
): AccountView[] {
  if (sortBy === "default") return [...accounts];
  const indexed = accounts.map((acct, index) => ({ acct, index }));
  indexed.sort((a, b) => {
    if (sortBy === "status") {
      const diff = getAccountStatusRank(a.acct) - getAccountStatusRank(b.acct);
      if (diff !== 0) return diff;
      const nameDiff = a.acct.label.localeCompare(b.acct.label, "zh-Hans-CN");
      return nameDiff !== 0 ? nameDiff : a.index - b.index;
    }
    if (sortBy === "name") {
      const nameDiff = a.acct.label.localeCompare(b.acct.label, "zh-Hans-CN");
      return nameDiff !== 0 ? nameDiff : a.index - b.index;
    }
    // models：显式模型数降序
    const modelDiff = b.acct.models.length - a.acct.models.length;
    if (modelDiff !== 0) return modelDiff;
    const nameDiff = a.acct.label.localeCompare(b.acct.label, "zh-Hans-CN");
    return nameDiff !== 0 ? nameDiff : a.index - b.index;
  });
  return indexed.map((item) => item.acct);
}

function formatSingleCompactMetadata(meta: ProviderModelMetadata): string | null { // 仅拼装单条模型真实有效字段，彻底剔除「未提供」噪音
  const parts: string[] = [];

  if (typeof meta.contextWindow === "number" && Number.isSafeInteger(meta.contextWindow) && meta.contextWindow > 0) {
    parts.push(`上下文 ${formatTokenLimit(meta.contextWindow)}`);
  }
  if (typeof meta.maxInputTokens === "number" && Number.isSafeInteger(meta.maxInputTokens) && meta.maxInputTokens > 0) {
    parts.push(`输入 ${formatTokenLimit(meta.maxInputTokens)}`);
  }
  if (typeof meta.maxOutputTokens === "number" && Number.isSafeInteger(meta.maxOutputTokens) && meta.maxOutputTokens > 0) {
    parts.push(`输出 ${formatTokenLimit(meta.maxOutputTokens)}`);
  }

  const capLabel = formatModelCapabilities(meta.capabilities);
  if (capLabel && capLabel !== "未提供") {
    parts.push(capLabel);
  }

  if (parts.length === 0) return null;
  return parts.join(" · ");
}

/**
 * 格式化去噪后的逐模型元数据紧凑摘要：仅保留真实有效的 Token 限制与能力字段，
 * 彻底过滤所有「未提供」噪音；若所有模型均无有效字段则返回 null。
 */
export function formatCompactModelMetadata(
  entries: readonly ProviderModelMetadata[] | undefined | null,
): string | null {
  if (!entries || entries.length === 0) return null;

  const formattedItems: Array<{ id: string; summary: string }> = [];
  for (const item of entries) {
    const summary = formatSingleCompactMetadata(item);
    if (summary) {
      formattedItems.push({ id: item.id, summary });
    }
  }

  if (formattedItems.length === 0) return null;

  // 若仅 1 条有效元数据，或所有有效条目的限制摘要完全一致，则直接去重输出单条清爽摘要（对齐原型「输入 256K」）
  const uniqueSummaries = new Set(formattedItems.map((item) => item.summary));
  if (uniqueSummaries.size === 1) {
    return formattedItems[0]!.summary;
  }

  // 多模型各具差异限制时，最多并列前 2 条并在必要时追加剩余计数
  const shown = formattedItems.slice(0, 2).map((item) => `${item.id}: ${item.summary}`);
  const restCount = formattedItems.length - shown.length;
  return restCount > 0 ? `${shown.join(" · ")} · +${restCount}` : shown.join(" · ");
}
