import type {
  ProviderModelCapabilities,
  ProviderModelMetadata,
  ProviderModelMetadataSource,
  ProviderModelModality,
  ProviderModelReasoningEffort,
  ProviderQuotaView,
  UpstreamAccountViewSchema,
} from "../../../shared/rpc"; // 引入脱敏账号视图、逐模型元数据、模态、推理档位与额度契约
import {
  formatModelCapabilities,
  formatTokenLimit,
  normalizeReasoningEfforts,
  REASONING_EFFORT_ORDER,
} from "./providerPresetHelpers"; // 复用统一 Token 单位、推理档位规范化与能力文案格式化
import { extractDomainLabel } from "./providers-helpers"; // 复用安全 URL 域名提取函数

// 改动原因：T02 新增上游账号厂商归组、分类筛选、排序与去噪元数据摘要纯函数模块；业务背景：支撑「模型与路由」默认按厂商折叠分组视图与去「未提供」噪音卡片展示；影响范围：client/tabs/providers/、tests/providers/

export type AccountView = typeof UpstreamAccountViewSchema["_output"];

export type AccountFilterCategory = "all" | "healthy" | "attention" | "oauth" | "apikey"; // 账号快捷筛选分类
export type AccountSortMode = "default" | "status" | "name" | "models"; // 账号排序策略

export interface AggregatedAccountCard { // 组内聚合后的账号主卡（底层 accountId 与路由保持独立不变）
  readonly cardKey: string; // 聚合主卡稳定键（label + 归一化 baseUrl + authType/oauthProvider + maskedSecret）
  readonly primary: AccountView; // 首个成员账号（用于兼容单账号 testID 与默认编辑入口）
  readonly label: string; // 展示账号名称
  readonly baseUrl: string; // 主展示 Base URL
  readonly authType: AccountView["authType"];
  readonly oauthProvider?: AccountView["oauthProvider"];
  readonly maskedSecret: string;
  readonly members: readonly AccountView[]; // 聚合内的全部协议通道成员（保持原始相对顺序）
  readonly models: readonly string[]; // 去重汇总后的全部声明模型
  readonly modelMetadata: readonly ProviderModelMetadata[]; // 去重汇总后的原始配置元数据（不含目录推断）
  readonly resolvedModelMetadata: readonly ProviderModelMetadata[]; // 展示侧汇总元数据（优先使用后端 resolvedModelMetadata）
  readonly healthyCount: number;
  readonly attentionCount: number;
}

/** 读取单账号展示用元数据（严格优先 resolvedModelMetadata，不改变原始 acct.modelMetadata） */
export function getAccountDisplayMetadata(acct: AccountView): readonly ProviderModelMetadata[] {
  return acct.resolvedModelMetadata ?? acct.modelMetadata ?? [];
}

export interface VendorAccountGroup { // 厂商分组视图模型
  readonly vendorKey: string; // 归一化分组稳定键（优先 host，缺失回退规范化 label）
  readonly displayName: string; // 面向用户展示的厂商名
  readonly host: string; // 归一化域名（无有效 URL 时为空串）
  readonly monogram: string; // 厂商首字母微标（1-2 字符）
  readonly isInternalGateway: boolean; // 是否为内部/局域网网关（用于辅助徽标提示）
  readonly accounts: readonly AccountView[]; // 组内按原始相对顺序保留的账号列表
  readonly aggregatedAccounts: readonly AggregatedAccountCard[]; // 组内聚合后的账号主卡列表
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

function normalizeBaseUrlForAggregation(baseUrl: string): string { // 归一化账号 Base URL：保留租户路径差异，仅剔除尾斜杠与常见协议后缀（/v1、/v1beta、/anthropic、/openai）
  const trimmed = baseUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const origin = parsed.origin.toLowerCase();
    let pathname = parsed.pathname.replace(/\/+$/, "");
    // 同厂商不同协议通道常仅在末尾附加 /v1、/v1beta、/anthropic 或 /openai，剔除后可合并为同一账号主卡，同时保留 /coding、/tenant-a 等语义路径
    pathname = pathname.replace(/\/(?:v1beta|v1|anthropic|openai)$/i, "");
    return `${origin}${pathname.toLowerCase()}`;
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

/** 计算单个账号在厂商组内的聚合主卡稳定键（相同 label + baseUrl + authType/oauthProvider + maskedSecret） */
export function buildAggregatedAccountKey(acct: AccountView): string {
  return JSON.stringify([
    acct.label.trim().toLowerCase(),
    normalizeBaseUrlForAggregation(acct.baseUrl),
    acct.authType,
    acct.oauthProvider ?? "",
    acct.maskedSecret.trim(),
  ]);
}

/**
 * 将同组（或平铺）账号按「label + baseUrl + authType/oauthProvider + maskedSecret」聚合为账号主卡，
 * 底层 accountId、协议通道与相对顺序完整保留。
 */
export function aggregateAccountsIntoCards(accounts: readonly AccountView[]): AggregatedAccountCard[] {
  const order: string[] = [];
  const buckets = new Map<string, AccountView[]>();

  for (const acct of accounts) {
    const key = buildAggregatedAccountKey(acct);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
      order.push(key);
    }
    list.push(acct);
  }

  return order.map((cardKey) => {
    const members = buckets.get(cardKey)!;
    const primary = members[0]!;
    const modelSet = new Set<string>();
    const models: string[] = [];
    const metaById = new Map<string, ProviderModelMetadata>();
    const resolvedMetaById = new Map<string, ProviderModelMetadata>();
    let healthyCount = 0;
    let attentionCount = 0;

    for (const member of members) {
      if (isAccountHealthy(member)) healthyCount += 1;
      else attentionCount += 1;
      for (const m of member.models) {
        if (!modelSet.has(m)) {
          modelSet.add(m);
          models.push(m);
        }
      }
      for (const meta of member.modelMetadata ?? []) {
        if (!metaById.has(meta.id)) {
          metaById.set(meta.id, meta);
        }
      }
      for (const resolvedMeta of getAccountDisplayMetadata(member)) {
        if (!resolvedMetaById.has(resolvedMeta.id)) {
          resolvedMetaById.set(resolvedMeta.id, resolvedMeta);
        }
      }
    }

    return {
      cardKey,
      primary,
      label: primary.label,
      baseUrl: primary.baseUrl,
      authType: primary.authType,
      ...(primary.oauthProvider ? { oauthProvider: primary.oauthProvider } : {}),
      maskedSecret: primary.maskedSecret,
      members,
      models,
      modelMetadata: [...metaById.values()],
      resolvedModelMetadata: [...resolvedMetaById.values()],
      healthyCount,
      attentionCount,
    };
  });
}

/**
 * 按厂商/域名归组上游账号，保持首次出现顺序与组内相对顺序稳定，并在组内聚合为账号主卡。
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
      aggregatedAccounts: aggregateAccountsIntoCards(bucket.accounts),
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

/** 聚合主卡额度状态优先级：auth_error 最高绝不被 ok/stale 掩盖，同时保持 ok/stale 优先于非鉴权阻断态 */
export const QUOTA_STATUS_PRIORITY: Readonly<Record<ProviderQuotaView["status"], number>> = {
  auth_error: 0,
  ok: 1,
  stale: 2,
  temporary_error: 3,
  local_auth_required: 4,
  unsupported: 5,
};

/** 聚合主卡额度视图选择：任一成员 auth_error 时必须透出（保留脱敏错误信息） */
export function resolveAggregatedCardQuota(
  card: AggregatedAccountCard,
  quotasByAccountId: Readonly<Record<string, ProviderQuotaView>>,
): ProviderQuotaView | undefined {
  let best: ProviderQuotaView | undefined;
  for (const member of card.members) {
    const q = quotasByAccountId[member.accountId];
    if (!q) continue;
    if (!best || QUOTA_STATUS_PRIORITY[q.status] < QUOTA_STATUS_PRIORITY[best.status]) {
      best = q;
    }
  }
  return best;
}

export interface SiblingUpsertPayload {
  readonly accountId: string;
  readonly label: string;
  readonly protocol: AccountView["protocol"];
  readonly baseUrl: string;
  readonly pathMode: AccountView["pathMode"];
  readonly credentialMode: AccountView["credentialMode"];
  readonly apiKey?: string;
  readonly models: string[];
  readonly modelMetadata?: ProviderModelMetadata[];
  readonly disabled: boolean;
}

/**
 * 构建聚合编辑后需同步的兄弟通道 upsert 载荷：
 * - targetChanged=true 时返回空数组，严禁向仍指向旧目标的兄弟通道写入新 apiKey/label；
 * - 未换目标时仅按 siblingIds 从最新 accounts 读取现状，仅更新 label/新 apiKey，保留并发修改的 disabled/models/元数据。
 */
export function buildSiblingSyncPayloads(params: {
  readonly siblingIds: readonly string[];
  readonly latestAccounts: readonly AccountView[];
  readonly targetChanged: boolean;
  readonly nextLabel: string;
  readonly nextApiKey?: string;
}): SiblingUpsertPayload[] {
  if (params.targetChanged || params.siblingIds.length === 0) {
    return [];
  }
  const latestById = new Map(params.latestAccounts.map((a) => [a.accountId, a]));
  const hasNewApiKey = Boolean(params.nextApiKey);
  const payloads: SiblingUpsertPayload[] = [];
  for (const siblingId of params.siblingIds) {
    const sibling = latestById.get(siblingId);
    if (!sibling || sibling.authType !== "api_key") continue;
    const labelChanged = sibling.label !== params.nextLabel;
    if (!labelChanged && !hasNewApiKey) continue;
    const rawSiblingMetadata = (sibling.modelMetadata ?? []).map((entry) => ({
      id: entry.id,
      ...(entry.displayName ? { displayName: entry.displayName } : {}),
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      ...(entry.maxInputTokens !== undefined ? { maxInputTokens: entry.maxInputTokens } : {}),
      ...(entry.maxOutputTokens !== undefined ? { maxOutputTokens: entry.maxOutputTokens } : {}),
      ...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
    }));
    payloads.push({
      accountId: sibling.accountId,
      label: params.nextLabel,
      protocol: sibling.protocol,
      baseUrl: sibling.baseUrl,
      pathMode: sibling.pathMode,
      credentialMode: sibling.credentialMode,
      ...(hasNewApiKey ? { apiKey: params.nextApiKey } : {}),
      models: [...sibling.models],
      ...(rawSiblingMetadata.length > 0 ? { modelMetadata: rawSiblingMetadata } : {}),
      disabled: sibling.disabled,
    });
  }
  return payloads;
}

export interface AggregatedDeleteOutcome {
  readonly deletedIds: string[];
  readonly remainingMembers: AccountView[];
  readonly errors: string[];
}

/** 逐通道执行聚合账号删除：记录成功与失败成员，支持部分失败后仅对剩余通道安全重试 */
export async function deleteAggregatedCardMembers(
  members: readonly AccountView[],
  deleteOne: (accountId: string) => Promise<{ ok: true } | { ok: false; code: string; message: string }>,
  onDeleted?: (accountId: string) => void,
): Promise<AggregatedDeleteOutcome> {
  const deletedIds: string[] = [];
  const remainingMembers: AccountView[] = [];
  const errors: string[] = [];

  for (const member of members) {
    try {
      const res = await deleteOne(member.accountId);
      if (res.ok) {
        deletedIds.push(member.accountId);
        onDeleted?.(member.accountId);
      } else {
        remainingMembers.push(member);
        errors.push(`${member.protocol} (${member.accountId}): [${res.code}] ${res.message}`);
      }
    } catch (err) {
      remainingMembers.push(member);
      const msg = err instanceof Error ? err.message : "删除失败";
      errors.push(`${member.protocol} (${member.accountId}): ${msg}`);
    }
  }

  return { deletedIds, remainingMembers, errors };
}

/** 按成员谓词过滤已聚合主卡：任一成员命中即保留整张主卡及其完整 members */
export function filterAggregatedCards(
  cards: readonly AggregatedAccountCard[],
  matchesMember: (acct: AccountView) => boolean,
): AggregatedAccountCard[] {
  return cards.filter((card) => card.members.some(matchesMember));
}

/** 在全量厂商分组基础上按完整主卡过滤，避免筛选态静默拆卡或缩水编辑/删除范围 */
export function filterVendorGroupsByCardPredicate(
  groups: readonly VendorAccountGroup[],
  matchesMember: (acct: AccountView) => boolean,
): VendorAccountGroup[] {
  const result: VendorAccountGroup[] = [];
  for (const group of groups) {
    const matchedCards = filterAggregatedCards(group.aggregatedAccounts, matchesMember);
    if (matchedCards.length === 0) continue;
    const matchedAccounts = matchedCards.flatMap((card) => card.members);
    let healthyCount = 0;
    let attentionCount = 0;
    for (const acct of matchedAccounts) {
      if (isAccountHealthy(acct)) healthyCount += 1;
      else attentionCount += 1;
    }
    result.push({
      ...group,
      accounts: matchedAccounts,
      aggregatedAccounts: matchedCards,
      healthyCount,
      attentionCount,
    });
  }
  return result;
}

export const MAX_QUOTA_BATCH_SIZE = 100; // 对齐 shared/rpc.ts providersGetQuotasRpc.input.accountIds.max(100)

/** 将账号 ID 列表按单批上限分片并保持顺序，避免超出 RPC Zod .max(100) */
export function chunkAccountIds(
  accountIds: readonly string[],
  maxBatchSize: number = MAX_QUOTA_BATCH_SIZE,
): string[][] {
  if (!Number.isInteger(maxBatchSize) || maxBatchSize <= 0) {
    throw new Error("maxBatchSize 必须为正整数");
  }
  const batches: string[][] = [];
  for (let i = 0; i < accountIds.length; i += maxBatchSize) {
    batches.push(accountIds.slice(i, i + maxBatchSize));
  }
  return batches;
}

export interface QuotaRequestGuardState {
  seqCounter: number;
  seqByAccount: Record<string, number>;
  inFlightForceRefreshCount: Record<string, number>;
}

/** 创建额度请求序号与在途 forceRefresh 保护状态 */
export function createQuotaRequestGuardState(): QuotaRequestGuardState {
  return {
    seqCounter: 0,
    seqByAccount: {},
    inFlightForceRefreshCount: {},
  };
}

/**
 * 发起额度请求前登记序号与在途 forceRefresh 计数：
 * 在途 forceRefresh 期间的后台 !forceRefresh 请求将排除对应账号且不推进其 seq，防止抢占丢弃新余额或 401。
 */
export function beginQuotaRequest(
  state: QuotaRequestGuardState,
  accountIds: readonly string[],
  forceRefresh: boolean,
): { reqSeq: number; targetIds: string[] } {
  const uniqueIds = [...new Set(accountIds)];
  const targetIds = forceRefresh
    ? uniqueIds
    : uniqueIds.filter((id) => (state.inFlightForceRefreshCount[id] ?? 0) === 0);
  if (targetIds.length === 0) {
    return { reqSeq: state.seqCounter, targetIds: [] };
  }
  const reqSeq = ++state.seqCounter;
  for (const id of targetIds) {
    state.seqByAccount[id] = reqSeq;
    if (forceRefresh) {
      state.inFlightForceRefreshCount[id] = (state.inFlightForceRefreshCount[id] ?? 0) + 1;
    }
  }
  return { reqSeq, targetIds };
}

/** 合入额度回包前校验序号与在途 forceRefresh 状态，拒绝旧值覆盖 */
export function canApplyQuotaResult(
  state: QuotaRequestGuardState,
  accountId: string,
  reqSeq: number,
  forceRefresh: boolean,
): boolean {
  if (!forceRefresh && (state.inFlightForceRefreshCount[accountId] ?? 0) > 0) {
    return false;
  }
  return (state.seqByAccount[accountId] ?? 0) <= reqSeq;
}

/** 请求结束时释放对应账号的在途 forceRefresh 计数 */
export function finishQuotaRequest(
  state: QuotaRequestGuardState,
  targetIds: readonly string[],
  forceRefresh: boolean,
): void {
  if (!forceRefresh || targetIds.length === 0) return;
  for (const id of targetIds) {
    const nextCount = (state.inFlightForceRefreshCount[id] ?? 0) - 1;
    if (nextCount > 0) {
      state.inFlightForceRefreshCount[id] = nextCount;
    } else {
      delete state.inFlightForceRefreshCount[id];
    }
  }
}

// ==================== 方案 A 主从双栏选态、模型密排表与推理档位展示纯函数 ====================

/**
 * 解析当前有效的选中主卡：优先匹配仍可见的稳定账号锚点 anchorAccountId（避免聚合通道单改更名拆分异步刷新时被旧 cardKey 拉回兄弟通道）；
 * 锚点不可见时回落匹配 selectedCardKey，仍无匹配则回落至当前可见首位，避免串号或空白详情。
 */
export function resolveSelectedAccountCard(
  visibleCards: readonly AggregatedAccountCard[],
  selectedCardKey: string | null,
  anchorAccountId: string | null,
): AggregatedAccountCard | null {
  if (visibleCards.length === 0) return null;
  if (anchorAccountId) {
    const byAnchor = visibleCards.find((card) =>
      card.members.some((member) => member.accountId === anchorAccountId),
    );
    if (byAnchor) return byAnchor;
  }
  if (selectedCardKey) {
    const byKey = visibleCards.find((card) => card.cardKey === selectedCardKey);
    if (byKey) return byKey;
  }
  return visibleCards[0] ?? null;
}

export type MasterDetailPaneMode = "split" | "list" | "detail";

/** 根据视口分栏能力与窄屏详情开关决定当前应渲染双栏、列表还是详情 */
export function resolveMasterDetailPaneMode(params: {
  readonly isSplitPane: boolean;
  readonly narrowDetailOpen: boolean;
  readonly selectedCard: AggregatedAccountCard | null;
}): MasterDetailPaneMode {
  if (params.isSplitPane) return "split";
  if (params.narrowDetailOpen && params.selectedCard) return "detail";
  return "list";
}

export type ModelMetadataConflictField =
  | "displayName"
  | "context"
  | "maxOutputTokens"
  | "imageInput"
  | "reasoning"
  | "toolCalling"
  | "inputModalities"
  | "outputModalities"
  | "reasoningEfforts";

export interface ModelMetadataChannelValue {
  readonly accountId: string;
  readonly protocol: AccountView["protocol"];
  readonly label: string;
}

export interface ModelMetadataFieldConflict {
  readonly field: ModelMetadataConflictField;
  readonly summary: string;
  readonly values: readonly ModelMetadataChannelValue[];
}

export interface AccountModelDisplayRow { // 详情页逐模型密排表单行视图模型（纯展示）
  readonly rowKey: string;
  readonly modelId: string;
  readonly owners: readonly AccountView[];
  readonly primaryOwner: AccountView;
  readonly channelScoped: boolean;
  readonly metadata?: ProviderModelMetadata;
  readonly contextValue?: number;
  readonly contextIsMaxInputFallback: boolean;
  readonly maxOutputTokens?: number;
  readonly conflicts: readonly ModelMetadataFieldConflict[];
  readonly ownerMetadataList: readonly ProviderModelMetadata[];
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isCatalogLikeSource(source: ProviderModelMetadataSource | undefined): boolean {
  return source === "catalog" || source === "alias";
}

function normalizeModalitiesForMerge(
  modalities: readonly ProviderModelModality[] | undefined,
): ProviderModelModality[] | undefined {
  if (!modalities || modalities.length === 0) return undefined;
  const order: readonly ProviderModelModality[] = ["text", "image", "audio", "video", "pdf"];
  const present = new Set(modalities);
  const sorted = order.filter((m) => present.has(m));
  return sorted.length > 0 ? sorted : undefined;
}

function formatModalityListZh(modalities: readonly ProviderModelModality[]): string {
  const labels: Readonly<Record<ProviderModelModality, string>> = {
    text: "文本",
    image: "图像",
    audio: "音频",
    video: "视频",
    pdf: "PDF",
  };
  return modalities.map((m) => labels[m]).join("/");
}

/**
 * 构建账号详情页逐模型密排表：
 * - 按聚合账号 + 精确模型 ID 严格一行，与导航统计一致；
 * - 跨通道缺字段互补（含保留显式 []），真冲突按保守交集处理并输出清晰差异摘要，绝不将单通道能力伪造为通用值；
 * - 展示侧合并纯只读，owners 保留全部真实归属通道以防编辑串写。
 */
export function buildAccountModelDisplayRows(card: AggregatedAccountCard): AccountModelDisplayRow[] {
  interface ChannelModelEntry {
    member: AccountView;
    modelId: string;
    meta?: ProviderModelMetadata;
  }

  const orderedModelIds: string[] = [];
  const entriesByModelId = new Map<string, ChannelModelEntry[]>();

  for (const member of card.members) {
    const metaMap = new Map<string, ProviderModelMetadata>();
    for (const item of getAccountDisplayMetadata(member)) {
      if (!metaMap.has(item.id)) metaMap.set(item.id, item);
    }
    const seenInMember = new Set<string>();
    for (const rawId of member.models) {
      const modelId = rawId.trim();
      if (!modelId || seenInMember.has(modelId)) continue;
      seenInMember.add(modelId);
      let bucket = entriesByModelId.get(modelId);
      if (!bucket) {
        bucket = [];
        entriesByModelId.set(modelId, bucket);
        orderedModelIds.push(modelId);
      }
      bucket.push({
        member,
        modelId,
        meta: metaMap.get(modelId),
      });
    }
  }

  const rows: AccountModelDisplayRow[] = [];
  const multiChannel = card.members.length > 1;

  for (const modelId of orderedModelIds) {
    const entries = entriesByModelId.get(modelId)!;
    const first = entries[0]!;
    const conflicts: ModelMetadataFieldConflict[] = [];
    const ownerMetadataList = entries.map((e) => e.meta).filter((m): m is ProviderModelMetadata => Boolean(m));
    const catalogContributors: ProviderModelMetadata[] = [];
    const recordCatalogContributor = (declared: readonly ChannelModelEntry[]) => {
      if (declared.length > 0 && declared.every((e) => isCatalogLikeSource(e.meta?.metadataSource))) {
        for (const e of declared) {
          if (e.meta) catalogContributors.push(e.meta);
        }
      }
    };

    // 1. displayName 互补 / 冲突
    const nameEntries = entries.filter((e) => Boolean(e.meta?.displayName?.trim()));
    const distinctNames = new Set(nameEntries.map((e) => e.meta!.displayName!.trim()));
    let mergedDisplayName: string | undefined;
    if (distinctNames.size === 1) {
      mergedDisplayName = [...distinctNames][0];
      recordCatalogContributor(nameEntries);
    } else if (distinctNames.size > 1) {
      const values = nameEntries.map((e) => ({
        accountId: e.member.accountId,
        protocol: e.member.protocol,
        label: `${formatShortProtocolTag(e.member.protocol)} ${e.meta!.displayName!.trim()}`,
      }));
      conflicts.push({
        field: "displayName",
        summary: `名称：${values.map((v) => v.label).join(" / ")}`,
        values,
      });
    }

    // 2. 展示上下文（contextWindow 优先，缺失回落 maxInputTokens；不同数值视为冲突不冒充通用值）
    const contextEntries = entries
      .map((e) => {
        const hasCtx = isPositiveSafeInt(e.meta?.contextWindow);
        const hasInput = isPositiveSafeInt(e.meta?.maxInputTokens);
        if (!hasCtx && !hasInput) return null;
        return {
          entry: e,
          value: hasCtx ? e.meta!.contextWindow! : e.meta!.maxInputTokens!,
          isFallback: !hasCtx && hasInput,
        };
      })
      .filter((item): item is { entry: ChannelModelEntry; value: number; isFallback: boolean } => item !== null);
    const distinctContextValues = new Set(contextEntries.map((item) => item.value));
    let contextValue: number | undefined;
    let contextIsMaxInputFallback = false;
    let mergedContextWindow: number | undefined;
    let mergedMaxInputTokens: number | undefined;
    if (distinctContextValues.size === 1) {
      contextValue = contextEntries[0]!.value;
      const anyExplicitCtx = contextEntries.some((item) => !item.isFallback);
      contextIsMaxInputFallback = !anyExplicitCtx;
      if (anyExplicitCtx) {
        mergedContextWindow = contextValue;
      }
      const rawMaxInputs = new Set(
        entries
          .map((e) => (isPositiveSafeInt(e.meta?.maxInputTokens) ? e.meta!.maxInputTokens : undefined))
          .filter((v): v is number => v !== undefined),
      );
      if (rawMaxInputs.size === 1) {
        mergedMaxInputTokens = [...rawMaxInputs][0];
      }
      recordCatalogContributor(contextEntries.map((item) => item.entry));
    } else if (distinctContextValues.size > 1) {
      const values = contextEntries.map((item) => ({
        accountId: item.entry.member.accountId,
        protocol: item.entry.member.protocol,
        label: `${formatShortProtocolTag(item.entry.member.protocol)} ${formatTokenLimit(item.value)}${item.isFallback ? "(输入)" : ""}`,
      }));
      conflicts.push({
        field: "context",
        summary: `上下文：${values.map((v) => v.label).join(" / ")}`,
        values,
      });
    }

    // 3. maxOutputTokens 互补 / 冲突
    const outputEntries = entries.filter((e) => isPositiveSafeInt(e.meta?.maxOutputTokens));
    const distinctOutputs = new Set(outputEntries.map((e) => e.meta!.maxOutputTokens!));
    let maxOutputTokens: number | undefined;
    if (distinctOutputs.size === 1) {
      maxOutputTokens = [...distinctOutputs][0];
      recordCatalogContributor(outputEntries);
    } else if (distinctOutputs.size > 1) {
      const values = outputEntries.map((e) => ({
        accountId: e.member.accountId,
        protocol: e.member.protocol,
        label: `${formatShortProtocolTag(e.member.protocol)} ${formatTokenLimit(e.meta!.maxOutputTokens!)}`,
      }));
      conflicts.push({
        field: "maxOutputTokens",
        summary: `输出：${values.map((v) => v.label).join(" / ")}`,
        values,
      });
    }

    // 4. 布尔能力（imageInput / reasoning / toolCalling）：缺失互补，true vs false 保守留空并提示差异
    const mergedCaps: ProviderModelCapabilities = {};
    const mergeBoolCap = (field: "imageInput" | "reasoning" | "toolCalling", labelZh: string) => {
      const declared = entries.filter((e) => typeof e.meta?.capabilities?.[field] === "boolean");
      if (declared.length === 0) return;
      const distinct = new Set(declared.map((e) => e.meta!.capabilities![field]!));
      if (distinct.size === 1) {
        mergedCaps[field] = [...distinct][0];
        recordCatalogContributor(declared);
        return;
      }
      const values = declared.map((e) => ({
        accountId: e.member.accountId,
        protocol: e.member.protocol,
        label: `${formatShortProtocolTag(e.member.protocol)} ${e.meta!.capabilities![field] ? "支持" : "不支持"}`,
      }));
      conflicts.push({
        field,
        summary: `${labelZh}：${values.map((v) => v.label).join(" / ")}`,
        values,
      });
    };
    mergeBoolCap("imageInput", "图像");
    mergeBoolCap("reasoning", "推理");
    mergeBoolCap("toolCalling", "工具");

    // 5. 模态数组（inputModalities / outputModalities）：缺失互补，冲突取交集并提示差异
    const mergeModalityCap = (field: "inputModalities" | "outputModalities", labelZh: string) => {
      const declared = entries
        .map((e) => ({ entry: e, list: normalizeModalitiesForMerge(e.meta?.capabilities?.[field]) }))
        .filter((item): item is { entry: ChannelModelEntry; list: ProviderModelModality[] } => Boolean(item.list));
      if (declared.length === 0) return;
      const keys = new Set(declared.map((item) => item.list.join(",")));
      if (keys.size === 1) {
        mergedCaps[field] = declared[0]!.list;
        recordCatalogContributor(declared.map((item) => item.entry));
        return;
      }
      const intersection = declared[0]!.list.filter((m) => declared.every((item) => item.list.includes(m)));
      if (intersection.length > 0) {
        mergedCaps[field] = intersection;
      }
      const values = declared.map((item) => ({
        accountId: item.entry.member.accountId,
        protocol: item.entry.member.protocol,
        label: `${formatShortProtocolTag(item.entry.member.protocol)} ${formatModalityListZh(item.list)}`,
      }));
      conflicts.push({
        field,
        summary: `${labelZh}：${values.map((v) => v.label).join(" / ")}`,
        values,
      });
    };
    mergeModalityCap("inputModalities", "输入模态");
    mergeModalityCap("outputModalities", "输出模态");

    // 6. reasoningEfforts：缺失互补（保留显式 []），冲突取保守交集；空交集绝不伪造 []
    const effortEntries = entries
      .map((e) => {
        const normalized = normalizeReasoningEfforts(e.meta?.capabilities?.reasoningEfforts);
        return normalized !== undefined ? { entry: e, levels: normalized } : null;
      })
      .filter((item): item is { entry: ChannelModelEntry; levels: ProviderModelReasoningEffort[] } => item !== null);
    if (effortEntries.length > 0) {
      const keys = new Set(effortEntries.map((item) => item.levels.join(",")));
      if (keys.size === 1) {
        mergedCaps.reasoningEfforts = [...effortEntries[0]!.levels];
        recordCatalogContributor(effortEntries.map((item) => item.entry));
      } else {
        const intersection = REASONING_EFFORT_ORDER.filter((level) =>
          effortEntries.every((item) => item.levels.includes(level)),
        );
        if (intersection.length > 0) {
          mergedCaps.reasoningEfforts = intersection;
        }
        const values = effortEntries.map((item) => ({
          accountId: item.entry.member.accountId,
          protocol: item.entry.member.protocol,
          label: `${formatShortProtocolTag(item.entry.member.protocol)} ${item.levels.length > 0 ? item.levels.join("/") : "无可选档位"}`,
        }));
        conflicts.push({
          field: "reasoningEfforts",
          summary: `推理档位：${values.map((v) => v.label).join(" / ")}`,
          values,
        });
      }
    }

    // 组装纯展示 mergedMeta；无任何有效字段时维持 undefined 避免伪造空对象
    const hasCaps = Object.keys(mergedCaps).length > 0;
    const hasAnyMergedField =
      mergedDisplayName !== undefined ||
      mergedContextWindow !== undefined ||
      mergedMaxInputTokens !== undefined ||
      maxOutputTokens !== undefined ||
      hasCaps;
    let mergedMeta: ProviderModelMetadata | undefined;
    if (hasAnyMergedField) {
      mergedMeta = { id: modelId };
      if (mergedDisplayName !== undefined) mergedMeta.displayName = mergedDisplayName;
      if (mergedContextWindow !== undefined) mergedMeta.contextWindow = mergedContextWindow;
      if (mergedMaxInputTokens !== undefined) mergedMeta.maxInputTokens = mergedMaxInputTokens;
      if (maxOutputTokens !== undefined) mergedMeta.maxOutputTokens = maxOutputTokens;
      if (hasCaps) mergedMeta.capabilities = mergedCaps;

      if (catalogContributors.length > 0) {
        const aliasContributor = catalogContributors.find((m) => m.metadataSource === "alias");
        const chosen = aliasContributor ?? catalogContributors[0]!;
        mergedMeta.metadataSource = chosen.metadataSource;
        const distinctResolvedFrom = new Set(
          catalogContributors.map((m) => m.resolvedFromModelId).filter((v): v is string => Boolean(v)),
        );
        if (distinctResolvedFrom.size === 1) {
          mergedMeta.resolvedFromModelId = [...distinctResolvedFrom][0];
        }
      }
    }

    rows.push({
      rowKey: `${first.member.accountId}::${modelId}`,
      modelId,
      owners: entries.map((e) => e.member),
      primaryOwner: first.member,
      channelScoped: multiChannel && entries.length < card.members.length,
      metadata: mergedMeta,
      contextValue,
      contextIsMaxInputFallback,
      maxOutputTokens,
      conflicts,
      ownerMetadataList,
    });
  }

  return rows;
}

/** 判断推理档位是否为全 7 档占位集合（严禁将占位 7 档宣传为已验证细分档位） */
export function isPlaceholderSevenEfforts(
  efforts: readonly ProviderModelReasoningEffort[] | undefined,
): boolean {
  const normalized = normalizeReasoningEfforts(efforts);
  return Boolean(normalized && normalized.length === REASONING_EFFORT_ORDER.length);
}

export interface FormattedReasoningEfforts {
  readonly label: string;
  readonly isPlaceholder: boolean;
  readonly detail: string;
  readonly levels: readonly ProviderModelReasoningEffort[];
}

/**
 * 格式化逐模型支持推理档位展示文案：
 * - 未知/空数组返回 null（界面渲染短横线，绝不推断）；
 * - 全 7 档显式标记为待核实占位，不冒充已验证档位；
 * - 明确声明为「支持档位」而非当前已选档位。
 */
export function formatReasoningEffortsDisplay(
  efforts: readonly ProviderModelReasoningEffort[] | undefined,
  source?: ProviderModelMetadataSource,
): FormattedReasoningEfforts | null {
  const normalized = normalizeReasoningEfforts(efforts);
  if (!normalized || normalized.length === 0) return null;
  if (normalized.length === REASONING_EFFORT_ORDER.length) {
    const hint = source === "catalog" || source === "alias" ? "全 7 档（待核实）" : "7 档（未细分）";
    return {
      label: hint,
      isPlaceholder: true,
      detail: `支持档位占位（未细分核实，非当前已选）：${normalized.join(" / ")}`,
      levels: normalized,
    };
  }
  return {
    label: normalized.join(" / "),
    isPlaceholder: false,
    detail: `支持推理档位（非当前已选）：${normalized.join(" / ")}`,
    levels: normalized,
  };
}

/** 轻量格式化目录/别名补全来源标识（仅 catalog / alias 展示，upstream 或未标记返回 null） */
export function formatMetadataSourceBadge(
  meta: Pick<ProviderModelMetadata, "metadataSource" | "resolvedFromModelId"> | undefined,
): string | null {
  if (!meta?.metadataSource) return null;
  if (meta.metadataSource === "alias") {
    return meta.resolvedFromModelId ? `按 ${meta.resolvedFromModelId} 补全` : "别名补全";
  }
  if (meta.metadataSource === "catalog") {
    return meta.resolvedFromModelId ? `目录 · ${meta.resolvedFromModelId}` : "目录补全";
  }
  return null;
}

export interface MasterNavQuotaBadge {
  readonly text: string;
  readonly tone: "success" | "warning" | "danger" | "muted";
  readonly remainingPercent?: number;
}

export function getUnsupportedQuotaTagText( // 供账号头渲染不支持/需授权时的极简小标签（替代冗长灰色占位框）
  quota: ProviderQuotaView | undefined,
  isInternalGateway?: boolean,
): string | null {
  if (!quota) return null;
  if (quota.status === "unsupported") {
    return isInternalGateway ? "内部网关 · 无官方额度接口" : "无官方额度接口";
  }
  if (quota.status === "local_auth_required") {
    return "需本机授权查询额度";
  }
  return null;
}

/** 提取左侧导航项右侧紧凑额度/余额微标（不支持时返回 null，由导航项回落显示模型数） */
export function resolveMasterNavQuotaBadge(quota: ProviderQuotaView | undefined): MasterNavQuotaBadge | null {
  if (!quota) return null;
  if (quota.status === "auth_error") {
    return { text: "鉴权失败", tone: "danger" };
  }
  if (quota.status === "ok" || quota.status === "stale") {
    if (quota.balances.length > 0) {
      return {
        text: quota.balances[0]!.formatted,
        tone: quota.status === "stale" ? "warning" : "success",
      };
    }
    if (quota.windows.length > 0) {
      const minPct = Math.min(...quota.windows.map((w) => Math.max(0, Math.min(100, w.remainingPercent))));
      const pctText = Number.isInteger(minPct) ? `${minPct}%` : `${minPct.toFixed(0)}%`;
      const tone =
        minPct <= 15 ? "danger" : minPct <= 35 || quota.status === "stale" ? "warning" : "success";
      return { text: pctText, tone, remainingPercent: minPct };
    }
  }
  return null;
}

/** 格式化短协议标签（供左侧导航紧凑胶囊使用） */
export function formatShortProtocolTag(protocol: AccountView["protocol"]): string {
  switch (protocol) {
    case "openai_chat":
      return "OpenAI";
    case "openai_responses":
      return "Responses";
    case "anthropic_messages":
      return "Anthropic";
    case "gemini":
      return "Gemini";
  }
}

/** 缩短底层内部 accountId 供折叠行预览（如 acct_148f99…f2bf） */
export function truncateInternalAccountId(accountId: string): string {
  if (accountId.length <= 16) return accountId;
  return `${accountId.slice(0, 11)}…${accountId.slice(-4)}`;
}
