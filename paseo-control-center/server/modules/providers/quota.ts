import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { ModuleContext } from "../../core/module-context";
import { hasNonBlankSecret } from "../../core/redactor";
import type {
  ProviderQuotaAdapterKind,
  ProviderQuotaView,
  QuotaBalanceItem,
  QuotaWindowView,
} from "../../../shared/rpc";
import { redactCredentialText } from "./helpers/model-discovery";
import { resolveEffectiveCredentialMode } from "./helpers/upstream-request";
import type { ProvidersStore } from "./oauth/service";
import type { ProvidersModuleOptions, StoredUpstreamAccount } from "./types";

// 改动原因：新增上游账号剩余额度与余额只读查询服务；业务背景：按官方白名单适配器解析 Kimi Code / DeepSeek / OpenRouter / 智谱 GLM / Codex OAuth / Antigravity OAuth（Claude OAuth 明确返回需本机授权查询），严禁拼接任意用户 baseUrl 触发 SSRF，零落盘内存缓存+单飞+generation 防旧覆盖；影响范围：server/modules/providers/

export const QUOTA_MAX_TIMEOUT_MS = 8_000;
export const QUOTA_MAX_RESPONSE_BYTES = 256 * 1024;
export const QUOTA_DEFAULT_CACHE_TTL_MS = 60_000;

export type QuotaTransport = NonNullable<ProvidersModuleOptions["quotaTransport"]>;

interface OfficialQuotaTarget {
  readonly adapter: Exclude<ProviderQuotaAdapterKind, "unsupported" | "claude_oauth">;
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly authStyle: "bearer" | "raw";
  readonly extraHeaders?: Record<string, string>;
  readonly body?: string;
}

type TargetResolution =
  | { readonly kind: "http"; readonly target: OfficialQuotaTarget }
  | {
      readonly kind: "static";
      readonly adapter: ProviderQuotaAdapterKind;
      readonly status: "unsupported" | "local_auth_required";
      readonly errorCode: string;
      readonly message: string;
    };

export interface ParsedQuotaPayload {
  readonly plan?: string;
  readonly windows: QuotaWindowView[];
  readonly balances: QuotaBalanceItem[];
  readonly unsupportedMessage?: string;
}

export type ParseQuotaResult =
  | { readonly ok: true; readonly data: ParsedQuotaPayload }
  | { readonly ok: false; readonly message: string };

interface CachedQuotaSuccess {
  readonly adapter: ProviderQuotaAdapterKind;
  readonly plan?: string;
  readonly windows: QuotaWindowView[];
  readonly balances: QuotaBalanceItem[];
  readonly readAt: string;
  readonly readAtMs: number;
}

interface QuotaCacheRecord {
  lastGood?: CachedQuotaSuccess;
  lastError?: {
    readonly status: "auth_error" | "temporary_error";
    readonly errorCode: string;
    readonly message: string;
    readonly atMs: number;
  };
  lastUnsupported?: QuotaIdentityResult;
  appliedGeneration: number;
}

interface InflightQuotaEntry {
  readonly generation: number;
  readonly promise: Promise<QuotaIdentityResult>;
}

interface QuotaIdentityResult {
  readonly adapter: ProviderQuotaAdapterKind;
  readonly status: ProviderQuotaView["status"];
  readonly plan?: string;
  readonly windows: QuotaWindowView[];
  readonly balances: QuotaBalanceItem[];
  readonly readAt?: string;
  readonly asOf?: string;
  readonly errorCode?: string;
  readonly message?: string;
  readonly staleError?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function toSafeIsoString(ms: number): string | undefined {
  if (!Number.isFinite(ms)) return undefined;
  try {
    return new Date(ms).toISOString();
  } catch {
    return undefined;
  }
}

function parseIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return toSafeIsoString(Date.parse(trimmed));
}

function formatDurationLabelZh(seconds: number): string {
  if (seconds <= 0) return "套餐窗口";
  if (seconds === 7 * 86_400) return "本周";
  if (seconds % 86_400 === 0) {
    const days = Math.round(seconds / 86_400);
    return days === 7 ? "本周" : `${days} 天`;
  }
  if (seconds % 3_600 === 0) {
    return `${Math.round(seconds / 3_600)} 小时`;
  }
  if (seconds >= 60) {
    return `${Math.round(seconds / 60)} 分钟`;
  }
  return `${Math.round(seconds)} 秒`;
}

function formatCurrencyAmount(currency: string, amount: number): string {
  const upper = currency.trim().toUpperCase();
  const formattedNum = amount.toFixed(2);
  if (upper === "CNY" || upper === "RMB") return `¥ ${formattedNum}`;
  if (upper === "USD") return `$ ${formattedNum}`;
  return upper ? `${upper} ${formattedNum}` : formattedNum;
}

function formatCompactNumber(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  if (Number.isInteger(rounded)) return String(rounded);
  return rounded.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function parseSafeJson(bodyText: string): unknown | null {
  try {
    return JSON.parse(bodyText);
  } catch {
    return null;
  }
}

/** 仅按官方白名单域名与路径前缀解析配额目标，绝不将任意用户 baseUrl 拼接为请求 URL */
export function resolveOfficialQuotaTarget(account: StoredUpstreamAccount): TargetResolution {
  if (account.authType === "oauth") {
    if (account.oauthProvider === "claude") {
      return {
        kind: "static",
        adapter: "claude_oauth",
        status: "local_auth_required",
        errorCode: "LOCAL_AUTH_REQUIRED",
        message: "Claude OAuth 暂无稳定官方 HTTP 额度接口，未调用本机 CLI",
      };
    }
    if (account.oauthProvider === "codex") {
      const chatgptAccountId = account.oauthMetadata?.chatgptAccountId?.trim();
      return {
        kind: "http",
        target: {
          adapter: "codex_oauth",
          url: "https://chatgpt.com/backend-api/wham/usage",
          method: "GET",
          authStyle: "bearer",
          ...(chatgptAccountId ? { extraHeaders: { "chatgpt-account-id": chatgptAccountId } } : {}),
        },
      };
    }
    if (account.oauthProvider === "antigravity") {
      const projectId = account.oauthMetadata?.projectId?.trim();
      if (!projectId) {
        return {
          kind: "static",
          adapter: "antigravity_oauth",
          status: "unsupported",
          errorCode: "MISSING_PROJECT_ID",
          message: "缺少关联 Google Cloud projectId，请重新完成 Antigravity OAuth 授权后再查额度",
        };
      }
      return {
        kind: "http",
        target: {
          adapter: "antigravity_oauth",
          url: "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary",
          method: "POST",
          authStyle: "bearer",
          extraHeaders: {
            "content-type": "application/json",
            "user-agent": `antigravity/hub/2.9.1 ${process.platform}/${process.arch}`,
          },
          body: JSON.stringify({ project: projectId }),
        },
      };
    }
    return {
      kind: "static",
      adapter: "unsupported",
      status: "unsupported",
      errorCode: "UNSUPPORTED",
      message: "当前 OAuth 厂商暂不支持剩余额度查询",
    };
  }

  if (resolveEffectiveCredentialMode(account) === "loopback-none") {
    return {
      kind: "static",
      adapter: "unsupported",
      status: "unsupported",
      errorCode: "UNSUPPORTED",
      message: "本地无凭据环回服务不提供账户额度接口",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(account.baseUrl.trim());
  } catch {
    return {
      kind: "static",
      adapter: "unsupported",
      status: "unsupported",
      errorCode: "UNSUPPORTED",
      message: "自定义或无效上游地址暂不支持额度查询，不显示推测值",
    };
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();

  if (host === "api.kimi.ai" && (pathname === "/coding" || pathname.startsWith("/coding/"))) {
    return {
      kind: "http",
      target: {
        adapter: "kimi_code",
        url: "https://api.kimi.ai/coding/v1/usages",
        method: "GET",
        authStyle: "bearer",
      },
    };
  }
  if (host === "api.kimi.com" && (pathname === "/coding" || pathname.startsWith("/coding/"))) {
    return {
      kind: "http",
      target: {
        adapter: "kimi_code",
        url: "https://api.kimi.com/coding/v1/usages",
        method: "GET",
        authStyle: "bearer",
      },
    };
  }
  if (host === "api.deepseek.com") {
    return {
      kind: "http",
      target: {
        adapter: "deepseek",
        url: "https://api.deepseek.com/user/balance",
        method: "GET",
        authStyle: "bearer",
      },
    };
  }
  if (host === "openrouter.ai") {
    return {
      kind: "http",
      target: {
        adapter: "openrouter",
        url: "https://openrouter.ai/api/v1/credits",
        method: "GET",
        authStyle: "bearer",
      },
    };
  }
  if (host === "open.bigmodel.cn") {
    return {
      kind: "http",
      target: {
        adapter: "zhipu",
        url: "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
        method: "GET",
        authStyle: "raw",
        extraHeaders: { "accept-language": "en-US,en" },
      },
    };
  }
  if (host === "api.z.ai") {
    return {
      kind: "http",
      target: {
        adapter: "zhipu",
        url: "https://api.z.ai/api/monitor/usage/quota/limit",
        method: "GET",
        authStyle: "raw",
        extraHeaders: { "accept-language": "en-US,en" },
      },
    };
  }

  return {
    kind: "static",
    adapter: "unsupported",
    status: "unsupported",
    errorCode: "UNSUPPORTED",
    message: "自定义中转网关或该厂商未提供官方额度接口，不显示推测值",
  };
}

/** 解析 Kimi Code /coding/v1/usages（limits 短窗 + usage 周窗） */
export function parseKimiCodeQuota(bodyText: string): ParseQuotaResult {
  const raw = parseSafeJson(bodyText);
  if (!isRecord(raw)) return { ok: false, message: "Kimi Code 额度响应非合法 JSON 对象" };

  const parseWindowRow = (
    detail: unknown,
    id: string,
    label: string,
    windowSeconds?: number,
  ): QuotaWindowView | null => {
    if (!isRecord(detail)) return null;
    const limit = parseNumber(detail.limit);
    if (limit === null || limit <= 0) return null;
    let used = parseNumber(detail.used);
    if (used === null) {
      const remaining = parseNumber(detail.remaining);
      if (remaining === null) return null;
      used = limit - remaining;
    }
    const usedPercent = clampPercent((used / limit) * 100);
    const remainingPercent = clampPercent(100 - usedPercent);
    const resetAt =
      parseIsoTimestamp(detail.resetTime) ??
      parseIsoTimestamp(detail.resetAt) ??
      parseIsoTimestamp(detail.reset_at) ??
      parseIsoTimestamp(detail.reset_time);
    return {
      id,
      label,
      remainingPercent,
      usedPercent,
      ...(resetAt ? { resetAt } : {}),
      ...(windowSeconds && windowSeconds > 0 ? { windowSeconds } : {}),
    };
  };

  const windows: QuotaWindowView[] = [];
  if (Array.isArray(raw.limits)) {
    for (let i = 0; i < raw.limits.length; i += 1) {
      const item = raw.limits[i];
      if (!isRecord(item)) continue;
      const winObj = isRecord(item.window) ? item.window : {};
      const detailObj = isRecord(item.detail) ? item.detail : winObj;
      const duration = parseNumber(winObj.duration) ?? 0;
      const unit = typeof winObj.timeUnit === "string" ? winObj.timeUnit.toUpperCase() : "";
      let windowSeconds = 0;
      if (unit.includes("MINUTE")) windowSeconds = Math.round(duration * 60);
      else if (unit.includes("HOUR")) windowSeconds = Math.round(duration * 3_600);
      else if (unit.includes("DAY")) windowSeconds = Math.round(duration * 86_400);
      const label = windowSeconds > 0 ? formatDurationLabelZh(windowSeconds) : "短期窗口";
      const parsed = parseWindowRow(detailObj, `kimi_limit_${i}`, label, windowSeconds || undefined);
      if (parsed) windows.push(parsed);
    }
  }

  const weekly = parseWindowRow(raw.usage, "kimi_weekly", "本周", 7 * 86_400);
  if (weekly) windows.push(weekly);

  if (windows.length === 0) {
    return { ok: false, message: "Kimi Code 响应中未包含有效额度窗口" };
  }
  return { ok: true, data: { windows, balances: [] } };
}

/** 解析 DeepSeek /user/balance（多币种独立展示，绝不跨币种求和） */
export function parseDeepSeekQuota(bodyText: string): ParseQuotaResult {
  const raw = parseSafeJson(bodyText);
  if (!isRecord(raw) || !Array.isArray(raw.balance_infos)) {
    return { ok: false, message: "DeepSeek 余额响应缺少 balance_infos 字段" };
  }
  const items: Array<{ currency: string; amount: number }> = [];
  for (const entry of raw.balance_infos) {
    if (!isRecord(entry)) continue;
    const amount = parseNumber(entry.total_balance);
    if (amount === null) continue;
    const currency = typeof entry.currency === "string" && entry.currency.trim() ? entry.currency.trim().toUpperCase() : "UNKNOWN";
    items.push({ currency, amount });
  }
  if (items.length === 0) {
    return { ok: false, message: "DeepSeek 余额响应未包含有效币种金额" };
  }
  // 稳定排序：有余额币种优先，其次按币种代码升序，保持多币种独立条目不求和
  items.sort((a, b) => {
    const aPos = a.amount > 0 ? 1 : 0;
    const bPos = b.amount > 0 ? 1 : 0;
    if (aPos !== bPos) return bPos - aPos;
    return a.currency.localeCompare(b.currency);
  });
  const balances: QuotaBalanceItem[] = items.map((item) => ({
    currency: item.currency,
    amount: Math.round(item.amount * 100) / 100,
    formatted: formatCurrencyAmount(item.currency, item.amount),
    caption: "可用余额 · 非 Token 用量",
  }));
  return { ok: true, data: { windows: [], balances } };
}

/** 解析 OpenRouter /api/v1/credits（total_credits - total_usage USD） */
export function parseOpenRouterQuota(bodyText: string): ParseQuotaResult {
  const raw = parseSafeJson(bodyText);
  if (!isRecord(raw) || !isRecord(raw.data)) {
    return { ok: false, message: "OpenRouter 额度响应缺少 data 字段" };
  }
  const totalCredits = parseNumber(raw.data.total_credits);
  if (totalCredits === null) {
    return { ok: false, message: "OpenRouter 额度响应缺少 total_credits" };
  }
  const totalUsage = parseNumber(raw.data.total_usage) ?? 0;
  const remaining = Math.round((totalCredits - totalUsage) * 100) / 100;
  return {
    ok: true,
    data: {
      windows: [],
      balances: [
        {
          currency: "USD",
          amount: remaining,
          formatted: formatCurrencyAmount("USD", remaining),
          caption: "已购额度减去已用量",
          note: "不含 Grants",
        },
      ],
    },
  };
}

/** 解析智谱 / Z.ai /api/monitor/usage/quota/limit（percentage 为已用百分比） */
export function parseZhipuQuota(bodyText: string): ParseQuotaResult {
  const raw = parseSafeJson(bodyText);
  if (!isRecord(raw)) return { ok: false, message: "智谱额度响应非合法 JSON 对象" };
  if (raw.success === false) {
    const msg = typeof raw.msg === "string" && raw.msg.trim() ? raw.msg.trim() : "上游拒绝返回额度";
    return { ok: false, message: msg };
  }
  if (!isRecord(raw.data)) {
    return { ok: false, message: "智谱额度响应缺少 data 字段" };
  }
  const plan = typeof raw.data.level === "string" && raw.data.level.trim() ? raw.data.level.trim() : undefined;
  const rawLimits = Array.isArray(raw.data.limits) ? raw.data.limits : [];
  if (rawLimits.length === 0) {
    return {
      ok: true,
      data: {
        ...(plan ? { plan } : {}),
        windows: [],
        balances: [],
        unsupportedMessage: "该智谱账号未返回套餐额度窗口（按量付费 Key 暂不提供窗口额度）",
      },
    };
  }
  const windows: QuotaWindowView[] = [];
  for (let i = 0; i < rawLimits.length; i += 1) {
    const entry = rawLimits[i];
    if (!isRecord(entry)) continue;
    const rawUsedPercent = parseNumber(entry.percentage);
    if (rawUsedPercent === null) continue;
    const usedPercent = clampPercent(rawUsedPercent);
    const remainingPercent = clampPercent(100 - usedPercent);
    const nextResetMs = parseNumber(entry.nextResetTime);
    const resetAt = nextResetMs !== null && nextResetMs > 0 ? toSafeIsoString(nextResetMs) : undefined;
    const type = typeof entry.type === "string" ? entry.type.toUpperCase() : "";
    const unit = parseNumber(entry.unit) ?? 0;
    const num = parseNumber(entry.number) ?? 0;
    let label = "套餐额度";
    let windowSeconds: number | undefined;
    let aside = false;
    if (type === "TIME_LIMIT") {
      label = "MCP · 本月";
      aside = true;
    } else if (unit === 3) {
      const hours = num > 0 ? Math.round(num) : 5;
      label = `${hours} 小时`;
      windowSeconds = hours * 3_600;
    } else if (unit === 6) {
      label = "本周";
      windowSeconds = 7 * 86_400;
    }
    windows.push({
      id: `zhipu_${i}_${type || unit}`,
      label,
      remainingPercent,
      usedPercent,
      ...(resetAt ? { resetAt } : {}),
      ...(windowSeconds ? { windowSeconds } : {}),
      ...(aside ? { aside: true } : {}),
    });
  }
  if (windows.length === 0) {
    return { ok: false, message: "智谱额度响应未解析出有效窗口" };
  }
  return { ok: true, data: { ...(plan ? { plan } : {}), windows, balances: [] } };
}

/** 解析 Codex OAuth /backend-api/wham/usage（primary/secondary 窗口 + 独立 credits） */
export function parseCodexOAuthQuota(bodyText: string, nowMs: number): ParseQuotaResult {
  const raw = parseSafeJson(bodyText);
  if (!isRecord(raw)) return { ok: false, message: "Codex 额度响应非合法 JSON 对象" };

  const plan = typeof raw.plan_type === "string" && raw.plan_type.trim() ? raw.plan_type.trim() : undefined;
  const windows: QuotaWindowView[] = [];
  const rateLimit = isRecord(raw.rate_limit) ? raw.rate_limit : null;

  const readCodexWindow = (win: unknown, id: string): QuotaWindowView | null => {
    if (!isRecord(win)) return null;
    const usedRaw = parseNumber(win.used_percent);
    if (usedRaw === null) return null;
    const usedPercent = clampPercent(usedRaw);
    const remainingPercent = clampPercent(100 - usedPercent);
    const windowSeconds = Math.max(0, Math.round(parseNumber(win.limit_window_seconds) ?? 0));
    const resetAtSec = parseNumber(win.reset_at);
    const resetAfterSec = parseNumber(win.reset_after_seconds);
    let resetAt: string | undefined;
    if (resetAtSec !== null && resetAtSec > 0) {
      resetAt = toSafeIsoString(resetAtSec * 1000);
    } else if (resetAfterSec !== null && resetAfterSec > 0) {
      resetAt = toSafeIsoString(nowMs + resetAfterSec * 1000);
    }
    return {
      id,
      label: formatDurationLabelZh(windowSeconds),
      remainingPercent,
      usedPercent,
      ...(resetAt ? { resetAt } : {}),
      ...(windowSeconds > 0 ? { windowSeconds } : {}),
    };
  };

  if (rateLimit) {
    const primary = readCodexWindow(rateLimit.primary_window, "codex_primary");
    if (primary) windows.push(primary);
    const secondary = readCodexWindow(rateLimit.secondary_window, "codex_secondary");
    if (secondary) windows.push(secondary);
  }

  const balances: QuotaBalanceItem[] = [];
  if (isRecord(raw.credits) && raw.credits.has_credits === true && raw.credits.unlimited !== true) {
    const balanceNum = parseNumber(raw.credits.balance);
    if (balanceNum !== null && balanceNum > 0) {
      balances.push({
        currency: "CREDITS",
        amount: Math.round(balanceNum * 100) / 100,
        formatted: `${formatCompactNumber(balanceNum)} credits`,
        caption: "额外 Credits 余额",
      });
    }
  }

  if (windows.length === 0 && balances.length === 0) {
    return { ok: false, message: "Codex 响应中未包含速率窗口或 Credits 信息" };
  }
  return { ok: true, data: { ...(plan ? { plan } : {}), windows, balances } };
}

function normalizeAntigravityPoolName(rawName: string): string {
  let name = rawName.trim();
  if (name.toLowerCase().endsWith(" models")) {
    name = name.slice(0, -" models".length).trim();
  }
  return name.replace(/\s+and\s+/gi, " & ");
}

/** 解析 Antigravity /v1internal:retrieveUserQuotaSummary（groups[].buckets[]） */
export function parseAntigravityQuota(bodyText: string): ParseQuotaResult {
  const raw = parseSafeJson(bodyText);
  if (!isRecord(raw) || !Array.isArray(raw.groups)) {
    return { ok: false, message: "Antigravity 额度响应缺少 groups 字段" };
  }
  const windows: QuotaWindowView[] = [];
  for (let gi = 0; gi < raw.groups.length; gi += 1) {
    const group = raw.groups[gi];
    if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
    const pool = typeof group.displayName === "string" ? normalizeAntigravityPoolName(group.displayName) : "";
    for (let bi = 0; bi < group.buckets.length; bi += 1) {
      const bucket = group.buckets[bi];
      if (!isRecord(bucket) || bucket.disabled === true) continue;
      const winRaw = typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : "";
      let winLabel = "";
      let windowSeconds: number | undefined;
      if (winRaw === "5h") {
        winLabel = "5 小时";
        windowSeconds = 5 * 3_600;
      } else if (winRaw === "weekly") {
        winLabel = "本周";
        windowSeconds = 7 * 86_400;
      } else {
        winLabel =
          (typeof bucket.displayName === "string" && bucket.displayName.trim()) ||
          (typeof bucket.window === "string" && bucket.window.trim()) ||
          (typeof bucket.bucketId === "string" && bucket.bucketId.trim()) ||
          "";
      }
      if (!winLabel) continue;
      const remFrac = parseNumber(bucket.remainingFraction);
      // 与 Magpie google.go 一致：耗尽时上游可能省略 remainingFraction，记作 0% 剩余
      const remainingPercent = remFrac === null ? 0 : clampPercent(remFrac * 100);
      const usedPercent = clampPercent(100 - remainingPercent);
      const resetAt = parseIsoTimestamp(bucket.resetTime);
      const label = pool ? `${pool} · ${winLabel}` : winLabel;
      windows.push({
        id: `ag_${gi}_${bi}_${winRaw || "bucket"}`,
        label,
        remainingPercent,
        usedPercent,
        ...(resetAt ? { resetAt } : {}),
        ...(windowSeconds ? { windowSeconds } : {}),
      });
    }
  }
  if (windows.length === 0) {
    return { ok: false, message: "Antigravity 额度响应未包含可用配额桶" };
  }
  return { ok: true, data: { windows, balances: [] } };
}

function parseByAdapter(
  adapter: OfficialQuotaTarget["adapter"],
  bodyText: string,
  nowMs: number,
): ParseQuotaResult {
  switch (adapter) {
    case "kimi_code":
      return parseKimiCodeQuota(bodyText);
    case "deepseek":
      return parseDeepSeekQuota(bodyText);
    case "openrouter":
      return parseOpenRouterQuota(bodyText);
    case "zhipu":
      return parseZhipuQuota(bodyText);
    case "codex_oauth":
      return parseCodexOAuthQuota(bodyText, nowMs);
    case "antigravity_oauth":
      return parseAntigravityQuota(bodyText);
  }
}

function extractVendorErrorText(bodyText: string): string {
  const raw = parseSafeJson(bodyText);
  if (!isRecord(raw)) return "";
  let msg = "";
  if (typeof raw.message === "string") msg = raw.message;
  else if (typeof raw.msg === "string") msg = raw.msg;
  else if (isRecord(raw.error) && typeof raw.error.message === "string") msg = raw.error.message;
  else if (typeof raw.error === "string") msg = raw.error;
  return msg.trim();
}

export function defaultQuotaTransport(req: Parameters<QuotaTransport>[0]): Promise<{ statusCode: number; bodyText: string }> {
  const url = new URL(req.url);
  const client = url.protocol === "https:" ? https : http;
  const payload = req.body ? Buffer.from(req.body, "utf8") : undefined;
  const headers: Record<string, string> = {
    ...req.headers,
    ...(payload ? { "content-length": String(payload.byteLength) } : {}),
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const succeed = (result: { statusCode: number; bodyText: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const httpReq = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: req.method,
        headers,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          res.resume();
          fail(new Error(`QUOTA_REDIRECT:${statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        let bytesRead = 0;
        res.on("data", (chunk: Buffer) => {
          bytesRead += chunk.byteLength;
          if (bytesRead > req.maxBytes) {
            httpReq.destroy();
            fail(new Error("QUOTA_RESPONSE_TOO_LARGE"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          succeed({ statusCode, bodyText: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", (err) => fail(err));
      },
    );

    const timer = setTimeout(() => {
      httpReq.destroy();
      fail(new Error("QUOTA_TIMEOUT"));
    }, req.timeoutMs);

    httpReq.on("error", (err) => fail(err));
    if (payload) httpReq.write(payload);
    httpReq.end();
  });
}

function stableMetadataDigest(meta: Record<string, string> | undefined): string {
  if (!meta) return "";
  const entries = Object.keys(meta)
    .sort()
    .map((key) => [key, meta[key] ?? ""]);
  return JSON.stringify(entries);
}

function collectSensitiveMetadataValues(meta: Record<string, string> | undefined): string[] {
  if (!meta) return [];
  const values: string[] = [];
  for (const rawValue of Object.values(meta)) {
    if (typeof rawValue !== "string") continue;
    const trimmed = rawValue.trim();
    if (trimmed.length >= 4) {
      values.push(rawValue);
    }
  }
  return values;
}

export class ProviderQuotaService { // 上游账号剩余额度与余额内存查询服务（严禁落盘、单飞并发、generation 防旧覆盖）
  private readonly ctx: ModuleContext;
  private readonly store: ProvidersStore;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly transport: QuotaTransport;
  private readonly cache = new Map<string, QuotaCacheRecord>();
  private readonly inflight = new Map<string, InflightQuotaEntry>();
  private generationSeq = 0;

  constructor(ctx: ModuleContext, store: ProvidersStore, options: ProvidersModuleOptions = {}) {
    this.ctx = ctx;
    this.store = store;
    this.timeoutMs = Math.max(100, Math.min(options.quotaTimeoutMs ?? QUOTA_MAX_TIMEOUT_MS, QUOTA_MAX_TIMEOUT_MS));
    this.cacheTtlMs = Math.max(0, options.quotaCacheTtlMs ?? QUOTA_DEFAULT_CACHE_TTL_MS);
    this.transport = options.quotaTransport ?? defaultQuotaTransport;

    this.ctx.lifecycle.register("providers-quota-cache", async () => {
      this.cache.clear();
      this.inflight.clear();
    });
  }

  /** 按适配目标 + 明文密钥不可逆 SHA-256 摘要（缺密钥时回退 secretRef）+ oauthMetadata 计算安全身份摘要 */
  private computeIdentityDigest(
    account: StoredUpstreamAccount,
    target: OfficialQuotaTarget,
    secret: string,
  ): string {
    const credentialIdentity = hasNonBlankSecret(secret)
      ? `sha256:${crypto.createHash("sha256").update(secret, "utf8").digest("hex")}`
      : `ref:${account.secretRef}`;
    return crypto
      .createHash("sha256")
      .update(
        JSON.stringify([
          target.adapter,
          target.url,
          account.authType,
          account.oauthProvider ?? "",
          credentialIdentity,
          stableMetadataDigest(account.oauthMetadata),
        ]),
        "utf8",
      )
      .digest("hex");
  }

  private buildCachedResult(
    record: QuotaCacheRecord,
    fallbackAdapter: ProviderQuotaAdapterKind,
  ): QuotaIdentityResult | null {
    if (record.lastGood && record.lastError?.status !== "auth_error") {
      if (record.lastError?.status === "temporary_error") {
        return {
          adapter: record.lastGood.adapter,
          status: "stale",
          ...(record.lastGood.plan ? { plan: record.lastGood.plan } : {}),
          windows: record.lastGood.windows,
          balances: record.lastGood.balances,
          readAt: record.lastGood.readAt,
          asOf: record.lastGood.readAt,
          errorCode: record.lastError.errorCode,
          staleError: record.lastError.message,
        };
      }
      return {
        adapter: record.lastGood.adapter,
        status: "ok",
        ...(record.lastGood.plan ? { plan: record.lastGood.plan } : {}),
        windows: record.lastGood.windows,
        balances: record.lastGood.balances,
        readAt: record.lastGood.readAt,
      };
    }
    if (record.lastError) {
      return {
        adapter: fallbackAdapter,
        status: record.lastError.status,
        windows: [],
        balances: [],
        errorCode: record.lastError.errorCode,
        message: record.lastError.message,
      };
    }
    if (record.lastUnsupported) {
      return record.lastUnsupported;
    }
    return null;
  }

  async getQuotas(input: { accountIds?: readonly string[]; forceRefresh?: boolean } = {}): Promise<{
    fetchedAt: string;
    quotas: Record<string, ProviderQuotaView>;
  }> {
    const section = this.store.getHotSection();
    const filterSet =
      input.accountIds && input.accountIds.length > 0 ? new Set(input.accountIds) : null;
    const targets = filterSet
      ? section.accounts.filter((a) => filterSet.has(a.accountId))
      : section.accounts;

    // 同批 forceRefresh 共享本批新建的单飞 promise 与 generation，防同 Key 多协议分叉
    const batchInflight = new Map<string, Promise<QuotaIdentityResult>>();
    const results = await Promise.all(
      targets.map(
        async (acct) =>
          [acct.accountId, await this.getAccountQuota(acct, Boolean(input.forceRefresh), batchInflight)] as const,
      ),
    );
    const quotas: Record<string, ProviderQuotaView> = {};
    for (const [accountId, view] of results) {
      quotas[accountId] = view;
    }
    return {
      fetchedAt: new Date(this.ctx.clock.now()).toISOString(),
      quotas,
    };
  }

  private async getAccountQuota(
    account: StoredUpstreamAccount,
    forceRefresh: boolean,
    batchInflight: Map<string, Promise<QuotaIdentityResult>>,
  ): Promise<ProviderQuotaView> {
    const resolved = resolveOfficialQuotaTarget(account);
    if (resolved.kind === "static") {
      return {
        accountId: account.accountId,
        adapter: resolved.adapter,
        status: resolved.status,
        windows: [],
        balances: [],
        errorCode: resolved.errorCode,
        message: resolved.message,
      };
    }

    const secret = this.ctx.secrets.get(account.secretRef);
    if (!hasNonBlankSecret(secret)) {
      return {
        accountId: account.accountId,
        adapter: resolved.target.adapter,
        status: "auth_error",
        windows: [],
        balances: [],
        errorCode: "MISSING_CREDENTIAL",
        message: "凭据库中缺少有效密钥或 OAuth 令牌，请先补全凭据后再查询额度",
      };
    }
    if (account.state === "auth_expired") {
      return {
        accountId: account.accountId,
        adapter: resolved.target.adapter,
        status: "auth_error",
        windows: [],
        balances: [],
        errorCode: "UPSTREAM_AUTH",
        message: "账号凭据已过期，请重新授权或更新密钥后再查询额度",
      };
    }

    const identityDigest = this.computeIdentityDigest(account, resolved.target, secret);
    const sameBatchPromise = batchInflight.get(identityDigest);
    if (sameBatchPromise) {
      const shared = await sameBatchPromise;
      return { accountId: account.accountId, ...shared };
    }

    // !forceRefresh 优先等待已有在途请求（如在途 forceRefresh），避免用旧 TTL 缓存抢跑
    const existingInflight = this.inflight.get(identityDigest);
    if (!forceRefresh && existingInflight) {
      const shared = await existingInflight.promise;
      return { accountId: account.accountId, ...shared };
    }

    const nowMs = this.ctx.clock.now();
    const cached = this.cache.get(identityDigest);
    if (!forceRefresh && cached?.lastGood && nowMs - cached.lastGood.readAtMs < this.cacheTtlMs) {
      const cachedView = this.buildCachedResult(cached, resolved.target.adapter);
      if (cachedView) {
        return { accountId: account.accountId, ...cachedView };
      }
    }

    const generation = ++this.generationSeq;
    const promise = this.fetchAndCache(
      identityDigest,
      generation,
      resolved.target,
      secret,
      account.oauthMetadata,
    ).finally(() => {
      const cur = this.inflight.get(identityDigest);
      if (cur && cur.generation === generation) {
        this.inflight.delete(identityDigest);
      }
    });
    this.inflight.set(identityDigest, { generation, promise });
    batchInflight.set(identityDigest, promise);
    const outcome = await promise;
    return { accountId: account.accountId, ...outcome };
  }

  private async fetchAndCache(
    identityDigest: string,
    generation: number,
    target: OfficialQuotaTarget,
    secret: string,
    oauthMetadata?: Record<string, string>,
  ): Promise<QuotaIdentityResult> {
    const headers: Record<string, string> = {
      accept: "application/json",
      authorization: target.authStyle === "bearer" ? `Bearer ${secret}` : secret,
      ...(target.extraHeaders ?? {}),
    };

    // 先按明文与编码变体清洗密钥及 oauthMetadata 敏感字段，再叠加全局脱敏，最后截断避免半截泄漏
    const sensitiveValues = [secret, ...collectSensitiveMetadataValues(oauthMetadata)];
    const sanitize = (raw: string): string =>
      redactCredentialText(raw, this.ctx.redactor, sensitiveValues);
    const sanitizeVendorSnippet = (bodyText: string): string => {
      const cleaned = sanitize(extractVendorErrorText(bodyText));
      return cleaned.length > 160 ? `${cleaned.slice(0, 160)}…` : cleaned;
    };

    const applyLatestOrReturnNewer = (
      updater: (record: QuotaCacheRecord) => QuotaIdentityResult,
    ): QuotaIdentityResult => {
      let record = this.cache.get(identityDigest);
      if (!record) {
        record = { appliedGeneration: 0 };
        this.cache.set(identityDigest, record);
      }
      // 防旧异步响应覆盖新读数（含 ok / auth_error / unsupported）：严格保持 appliedGeneration 单调递增
      if (generation < record.appliedGeneration) {
        return (
          this.buildCachedResult(record, target.adapter) ?? {
            adapter: target.adapter,
            status: "temporary_error",
            windows: [],
            balances: [],
            errorCode: "STALE_RESPONSE",
            message: "已忽略过期的额度响应",
          }
        );
      }
      record.appliedGeneration = generation;
      return updater(record);
    };

    const buildTemporaryFailure = (errorCode: string, rawMsg: string): QuotaIdentityResult => {
      const message = sanitize(rawMsg);
      const atMs = this.ctx.clock.now();
      return applyLatestOrReturnNewer((record) => {
        record.lastError = { status: "temporary_error", errorCode, message, atMs };
        record.lastUnsupported = undefined;
        if (record.lastGood) {
          return {
            adapter: record.lastGood.adapter,
            status: "stale",
            ...(record.lastGood.plan ? { plan: record.lastGood.plan } : {}),
            windows: record.lastGood.windows,
            balances: record.lastGood.balances,
            readAt: record.lastGood.readAt,
            asOf: record.lastGood.readAt,
            errorCode,
            staleError: message,
          };
        }
        return {
          adapter: target.adapter,
          status: "temporary_error",
          windows: [],
          balances: [],
          errorCode,
          message,
        };
      });
    };

    let response: { statusCode: number; bodyText: string };
    try {
      response = await this.transport({
        url: target.url,
        method: target.method,
        headers,
        ...(target.body !== undefined ? { body: target.body } : {}),
        timeoutMs: this.timeoutMs,
        maxBytes: QUOTA_MAX_RESPONSE_BYTES,
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : "NETWORK_ERROR";
      if (code === "QUOTA_TIMEOUT") {
        return buildTemporaryFailure("UPSTREAM_TIMEOUT", "额度接口请求超时，请稍后重试");
      }
      if (code.startsWith("QUOTA_REDIRECT:")) {
        return buildTemporaryFailure("INVALID_RESPONSE", "上游额度接口返回重定向，已按安全策略拒绝跟随");
      }
      if (code === "QUOTA_RESPONSE_TOO_LARGE") {
        return buildTemporaryFailure("INVALID_RESPONSE", "上游额度响应体积超出 256KB 安全限制");
      }
      return buildTemporaryFailure("UPSTREAM_UNAVAILABLE", `额度接口网络异常：${code}`);
    }

    if (response.statusCode === 401 || response.statusCode === 403) {
      // 安全红线：401/403 鉴权失败绝不回退旧值掩盖，必须清空 lastGood 并显式报错
      const snippet = sanitizeVendorSnippet(response.bodyText);
      const message = snippet
        ? sanitize(`凭据鉴权失败 (HTTP ${response.statusCode})：${snippet}`)
        : `凭据鉴权失败 (HTTP ${response.statusCode})，请检查 API Key 或 OAuth 登录态`;
      const atMs = this.ctx.clock.now();
      return applyLatestOrReturnNewer((record) => {
        record.lastGood = undefined;
        record.lastUnsupported = undefined;
        record.lastError = { status: "auth_error", errorCode: "UPSTREAM_AUTH", message, atMs };
        return {
          adapter: target.adapter,
          status: "auth_error",
          windows: [],
          balances: [],
          errorCode: "UPSTREAM_AUTH",
          message,
        };
      });
    }

    if (response.statusCode >= 300 && response.statusCode < 400) {
      return buildTemporaryFailure("INVALID_RESPONSE", `上游额度接口返回重定向 (HTTP ${response.statusCode})，已拒绝跟随`);
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const snippet = sanitizeVendorSnippet(response.bodyText);
      return buildTemporaryFailure(
        response.statusCode === 429 ? "UPSTREAM_RATE_LIMITED" : "UPSTREAM_UNAVAILABLE",
        snippet ? `上游返回 HTTP ${response.statusCode}：${snippet}` : `上游额度接口返回 HTTP ${response.statusCode}`,
      );
    }

    if (Buffer.byteLength(response.bodyText, "utf8") > QUOTA_MAX_RESPONSE_BYTES) {
      return buildTemporaryFailure("INVALID_RESPONSE", "上游额度响应体积超出 256KB 安全限制");
    }

    const nowMs = this.ctx.clock.now();
    const parsed = parseByAdapter(target.adapter, response.bodyText, nowMs);
    if (!parsed.ok) {
      return buildTemporaryFailure("INVALID_RESPONSE", parsed.message);
    }

    if (parsed.data.unsupportedMessage) {
      const result: QuotaIdentityResult = {
        adapter: target.adapter,
        status: "unsupported",
        ...(parsed.data.plan ? { plan: parsed.data.plan } : {}),
        windows: [],
        balances: [],
        errorCode: "UNSUPPORTED",
        message: sanitize(parsed.data.unsupportedMessage),
      };
      return applyLatestOrReturnNewer((record) => {
        record.lastGood = undefined;
        record.lastError = undefined;
        record.lastUnsupported = result;
        return result;
      });
    }

    const readAt = new Date(nowMs).toISOString();
    return applyLatestOrReturnNewer((record) => {
      record.lastGood = {
        adapter: target.adapter,
        ...(parsed.data.plan ? { plan: parsed.data.plan } : {}),
        windows: parsed.data.windows,
        balances: parsed.data.balances,
        readAt,
        readAtMs: nowMs,
      };
      record.lastError = undefined;
      record.lastUnsupported = undefined;
      return {
        adapter: target.adapter,
        status: "ok",
        ...(parsed.data.plan ? { plan: parsed.data.plan } : {}),
        windows: parsed.data.windows,
        balances: parsed.data.balances,
        readAt,
      };
    });
  }
}
