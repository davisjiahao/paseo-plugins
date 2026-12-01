import type { IncomingHttpHeaders } from "node:http"; // 引入 Node HTTP 响应头类型
import { BASE_COOLDOWN_MS, COOLDOWN_POLICY_VERSION, MAX_COOLDOWN_MS, type OAuthProviderId } from "../types"; // 引入冷却封顶常量与厂商枚举

// 改动原因：实现互斥 5 级错误分类决策树、限流头解析与 max 合并封顶冷却策略；业务背景：确保 504/读超时绝不重放、吐出后断流协议内中止、400/AGY 假 429 不冷却、401/429/503 安全切备号（03 §3.2A / TC-012）；影响范围：server/modules/providers/router/

export type GatewayErrorDecision = // 互斥 5 级决策树裁决结果联合类型
  | {
      kind: "stream_aborted_after_output"; // ① 已发不可撤回语义输出：发协议内错误帧中止，备号=0
      code: "STREAM_ABORTED_AFTER_OUTPUT";
      shouldFailover: false;
      accountMutation: "none";
      httpStatus: number;
      message: string;
    }
  | {
      kind: "upstream_result_unknown"; // ② 已发送请求后读超时或模糊 504：结果未知禁重放，备号=0
      code: "UPSTREAM_RESULT_UNKNOWN";
      shouldFailover: false;
      accountMutation: "none";
      httpStatus: 504;
      message: string;
    }
  | {
      kind: "client_error_passthrough"; // ③ 400/403/404/422 或 AGY 假性 429：透传/映射 400，不冷却不切号
      code: string;
      shouldFailover: false;
      accountMutation: "none";
      httpStatus: number;
      message: string;
    }
  | {
      kind: "auth_expired"; // ④ 401 或 OAuth 刷新失败：标 AuthExpired 并切备号
      code: "AUTH_EXPIRED";
      shouldFailover: true;
      accountMutation: "auth_expired";
      httpStatus: 401;
      message: string;
    }
  | {
      kind: "transient_cooldown"; // ⑤ 建连前失败、真实 429、500/502/503：封顶冷却并切备号
      code: string;
      shouldFailover: true;
      accountMutation: "cooldown";
      httpStatus: number;
      cooldownMs: number;
      message: string;
    }
  | {
      kind: "unknown_non_retryable"; // ⑥ 兜底未知非重试错误，备号=0
      code: "UPSTREAM_ERROR";
      shouldFailover: false;
      accountMutation: "none";
      httpStatus: number;
      message: string;
    };

export interface ErrorClassificationInput { // 错误分类器完整输入上下文
  emittedSemantic: boolean; // 是否已向客户端发送首非空文本或首 tool_call 片段
  requestSent: boolean; // 请求报文是否已实际送达/发往上游
  connectFailedBeforeSend: boolean; // 是否在发包前即发生建连/DNS/TLS 失败（如 ECONNREFUSED）
  readTimedOut: boolean; // 是否在发包后触发上游读超时
  httpStatus?: number; // 上游返回的 HTTP 状态码（无响应时为 undefined）
  headers?: IncomingHttpHeaders; // 上游响应头（用于解析 Retry-After / x-ratelimit-*）
  bodyText?: string; // 上游错误体文本（用于识别 AGY 假性 429）
  oauthRefreshFailed?: boolean; // 是否在发包前 OAuth 刷新失败
  oauthProvider?: OAuthProviderId; // 账号所属 OAuth 厂商（辅助识别 AGY 假性 429）
  consecutiveFailures: number; // 当前连续瞬态失败次数（用于指数退避）
  nowMs: number; // 当前业务时钟毫秒时间戳
  errorMessage?: string; // 原始脱敏异常说明
}

export function getCooldownPolicyConstants(): { // 暴露冷却封顶常量及版本供测试核验（TC-012）
  version: typeof COOLDOWN_POLICY_VERSION;
  baseCooldownMs: number;
  maxCooldownMs: number;
} {
  return {
    version: COOLDOWN_POLICY_VERSION,
    baseCooldownMs: BASE_COOLDOWN_MS,
    maxCooldownMs: MAX_COOLDOWN_MS,
  };
}

export function capScaledCooldownMs(consecutiveFailures: number, baseMs = BASE_COOLDOWN_MS): number { // 指数退避并严格封顶于 MAX_COOLDOWN_MS
  const exp = Math.max(0, Math.min(consecutiveFailures, 10)); // 防止位移溢出
  const scaled = baseMs * Math.pow(2, exp); // base * 2^level
  return Math.min(Math.max(1_000, scaled), MAX_COOLDOWN_MS); // 夹紧在 [1s, MAX_COOLDOWN_MS]
}

export function parseDurationTextMs(raw: string): number | null { // 解析 Go/Anthropic 风格时长串（如 "2m59.56s" / "1500ms" / "10s"）
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) { // 纯秒数
    return Math.round(Number(trimmed) * 1000);
  }
  const regex = /(\d+(?:\.\d+)?)(ms|s|m|h)/gi; // 复合单位解析
  let totalMs = 0;
  let matched = false;
  let m: RegExpExecArray | null = regex.exec(trimmed);
  while (m !== null) {
    matched = true;
    const val = Number(m[1]);
    const unit = (m[2] ?? "").toLowerCase();
    if (unit === "ms") totalMs += val;
    else if (unit === "s") totalMs += val * 1000;
    else if (unit === "m") totalMs += val * 60_000;
    else if (unit === "h") totalMs += val * 3_600_000;
    m = regex.exec(trimmed);
  }
  return matched ? Math.round(totalMs) : null;
}

export function parseResetTimeMs(headers: IncomingHttpHeaders | undefined, nowMs: number): number | null { // 按优先级解析 Retry-After > anthropic-ratelimit > x-ratelimit-* 限流重置时长并封顶
  if (!headers) return null;

  const getHeader = (name: string): string | undefined => { // 大小写无关读取首个字符串头值
    const val = headers[name.toLowerCase()];
    if (Array.isArray(val)) return val[0];
    return typeof val === "string" ? val : undefined;
  };

  // 优先级 1：标准 Retry-After（纯秒数或 HTTP-date）
  const retryAfter = getHeader("retry-after");
  if (retryAfter) {
    const trimmed = retryAfter.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const ms = Math.round(Number(trimmed) * 1000);
      return Math.min(Math.max(0, ms), MAX_COOLDOWN_MS);
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      return Math.min(Math.max(0, parsedDate - nowMs), MAX_COOLDOWN_MS);
    }
  }

  // 优先级 2：Anthropic 与通用 x-ratelimit 重置头
  const candidates = [
    getHeader("anthropic-ratelimit-requests-reset"),
    getHeader("anthropic-ratelimit-tokens-reset"),
    getHeader("x-ratelimit-reset-requests"),
    getHeader("x-ratelimit-reset-tokens"),
    getHeader("x-ratelimit-reset"),
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const trimmed = raw.trim();
    const dur = parseDurationTextMs(trimmed); // 优先解析时长表达式（如 2m59.56s 或秒数）
    if (dur !== null) {
      // 若为大于 1e9 的 Unix 秒时间戳，转为差值
      if (/^\d{10,13}$/.test(trimmed)) {
        const num = Number(trimmed);
        const epochMs = num > 1e12 ? num : num * 1000;
        return Math.min(Math.max(0, epochMs - nowMs), MAX_COOLDOWN_MS);
      }
      return Math.min(Math.max(0, dur), MAX_COOLDOWN_MS);
    }
    const iso = Date.parse(trimmed); // RFC3339 / ISO 时间戳
    if (Number.isFinite(iso)) {
      return Math.min(Math.max(0, iso - nowMs), MAX_COOLDOWN_MS);
    }
  }

  return null;
}

export function mergeCooldownUntil(existingUntil: number | null, nextUntil: number): number { // 并发限流取 max(existing, next) 避免短 Retry-After 覆盖长冷却
  if (existingUntil === null || !Number.isFinite(existingUntil)) return nextUntil;
  return Math.max(existingUntil, nextUntil);
}

export function isAntigravityFake429(status: number | undefined, bodyText: string | undefined): boolean { // 识别 Antigravity 对特定 system prompt 返回的假性 429（magpie antigravityTurnedAway）
  if (status !== 429 || !bodyText) return false;
  const lower = bodyText.toLowerCase();
  return (
    lower.includes("prompt_turned_away") ||
    lower.includes("turned away") ||
    lower.includes("system prompt not supported") ||
    lower.includes("antigravity_turned_away")
  );
}

export function classifyGatewayError(input: ErrorClassificationInput): GatewayErrorDecision { // 严格自上而下执行 03 §3.2A 互斥 5 级分类
  // 第 1 级：已发送不可撤回语义输出 -> 协议内错误帧中止，备号请求 = 0
  if (input.emittedSemantic) {
    return {
      kind: "stream_aborted_after_output",
      code: "STREAM_ABORTED_AFTER_OUTPUT",
      shouldFailover: false,
      accountMutation: "none",
      httpStatus: 502,
      message: input.errorMessage || "上游在输出语义片段后中断流连接",
    };
  }

  // 第 2 级：已发包且上游读超时或模糊 HTTP 504 -> 立即 504 UPSTREAM_RESULT_UNKNOWN，备号请求 = 0
  if (input.requestSent && (input.readTimedOut || input.httpStatus === 504)) {
    return {
      kind: "upstream_result_unknown",
      code: "UPSTREAM_RESULT_UNKNOWN",
      shouldFailover: false,
      accountMutation: "none",
      httpStatus: 504,
      message: input.errorMessage || "上游请求已送达但响应超时或返回模糊 504，禁止自动重放",
    };
  }

  // 第 3 级：业务/客户端 4xx（400/403/404/422）或 AGY 假性 429 -> 透传/映射 400，不冷却不切号
  if (isAntigravityFake429(input.httpStatus, input.bodyText)) {
    return {
      kind: "client_error_passthrough",
      code: "prompt_turned_away",
      shouldFailover: false,
      accountMutation: "none",
      httpStatus: 400, // 假性 429 映射为 400，防止误冷却健康账号
      message: "上游拒绝了当前系统提示（prompt_turned_away），账号保持可用未冷却",
    };
  }
  if (input.httpStatus === 400 || input.httpStatus === 403 || input.httpStatus === 404 || input.httpStatus === 422) {
    return {
      kind: "client_error_passthrough",
      code: `UPSTREAM_HTTP_${input.httpStatus}`,
      shouldFailover: false,
      accountMutation: "none",
      httpStatus: input.httpStatus,
      message: input.errorMessage || input.bodyText || `上游业务拒绝 (${input.httpStatus})`,
    };
  }

  // 第 4 级：鉴权失败（401 或 OAuth 刷新失败）-> 经 AccountCommitMutex+Epoch 标 AuthExpired 并切备号
  if (input.httpStatus === 401 || input.oauthRefreshFailed) {
    return {
      kind: "auth_expired",
      code: "AUTH_EXPIRED",
      shouldFailover: true,
      accountMutation: "auth_expired",
      httpStatus: 401,
      message: input.errorMessage || "上游鉴权失效或 OAuth 刷新失败",
    };
  }

  // 第 5 级：明确可安全重试前置失败（发包前建连失败、真实 429、500/502/503）-> 冷却并切备号
  if (
    input.connectFailedBeforeSend ||
    input.httpStatus === 429 ||
    input.httpStatus === 500 ||
    input.httpStatus === 502 ||
    input.httpStatus === 503
  ) {
    const headerResetMs = parseResetTimeMs(input.headers, input.nowMs); // 优先遵守限流头并封顶
    const cooldownMs = headerResetMs !== null ? headerResetMs : capScaledCooldownMs(input.consecutiveFailures);
    return {
      kind: "transient_cooldown",
      code: input.connectFailedBeforeSend ? "UPSTREAM_CONNECT_FAILED" : `UPSTREAM_HTTP_${input.httpStatus}`,
      shouldFailover: true,
      accountMutation: "cooldown",
      httpStatus: input.httpStatus ?? 503,
      cooldownMs,
      message: input.errorMessage || `上游瞬态不可用 (${input.httpStatus ?? "CONNECT_FAILED"})`,
    };
  }

  // 第 6 级：兜底未知非重试错误，备号 = 0
  return {
    kind: "unknown_non_retryable",
    code: "UPSTREAM_ERROR",
    shouldFailover: false,
    accountMutation: "none",
    httpStatus: input.httpStatus ?? 502,
    message: input.errorMessage || "未知上游非重试错误",
  };
}
