import { sanitizeErrorText, truncateSummary } from "./sanitize";
import type { AutoRetrySettings } from "./settings";

// 已知 agy 伪装完成态断网报错文本特征。
const KNOWN_AGY_NETWORK_RE =
  /there was a network issue connecting to the server,?\s*please try again\.?/i;

// 独立警告符号前缀：仅允许行首为 ⚠ / ⚠️ 且后随空白，天然排除列表(-/*)、引用(>)、反引号(`)与引号(")。
const STANDALONE_WARNING_PREFIX_RE = /^(\u26A0\uFE0F?\s+)(.+)$/;

// 剥离行内反引号、中文引号与成对英文引号引用片段（不含 = 后键值属性，如 region="east asia"），避免文档/诊断示例引用误触发续跑。
const INLINE_CITATION_RE =
  /`[^`\r\n]*`|\u201C[^\u201D\r\n]*\u201D|\u2018[^\u2019\r\n]*\u2019|\u300C[^\u300D\r\n]*\u300D|\u300E[^\u300F\r\n]*\u300F|(?<=^|[\s(\[:\uFF1A\uFF08\u3010\u3001])"[^"\r\n]*"(?=$|[\s.,;:!?)\]\u3002\uFF0C\uFF1B\uFF1A\uFF01\uFF1F\uFF09\u3011\u3001])|(?<=^|[\s(\[:\uFF1A\uFF08\u3010\u3001])'[^'\r\n]*'(?=$|[\s.,;:!?)\]\u3002\uFF0C\uFF1B\uFF1A\uFF01\uFF1F\uFF09\u3011\u3001])/g;

// 匹配瞬态 HTTP 状态码（429/502/503/504），排除常见度量单位后缀，防止 "504 ms" 等配置数值误判为 HTTP 504。
const TRANSIENT_HTTP_CODE_TOKEN =
  "\\b(?:429|502|503|504)\\b(?!\\s*(?:(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|bytes?|kb|mb|gb|tb|px|pt|em|rem)\\b|%))";

// 匹配超时故障语义（排除 timeout setting/config/configuration/manual review 等配置说明语境）。
const TIMEOUT_EVENT_TOKEN =
  "(?:timed?\\s+out\\b|timeout\\b(?!\\s+(?:setting|settings|config|configuration|option|options|parameter|parameters|threshold|thresholds|value|values|policy|policies)\\b))";

// 独立告警尾行在自动识别下的瞬态网络/过载语义特征（timeout/upstream/gateway 均需伴随瞬态故障或不可用上下文）。
const TRANSIENT_WARNING_TAIL_RE = new RegExp(
  `(?:network issue|connecting to the server|temporary(?: server)? overload|server overload|overloaded|temporarily unavailable|service unavailable|rate limit|too many requests|try again(?:\\s+later)?|retry later|\\b(?:network|transport|upstream|gateway|proxy|server|api|http|grpc|tls|ssl|socket|request|connection|stream|fetch|client|read|write|connect)\\b[^.\\n]{0,40}\\b${TIMEOUT_EVENT_TOKEN}|\\b${TIMEOUT_EVENT_TOKEN}[^.\\n]{0,40}\\b(?:network|transport|upstream|gateway|proxy|server|api|http|grpc|tls|ssl|socket|request|connection|stream|connecting)\\b|\\bupstream\\b[^.\\n]{0,40}\\b(?:error|failed|failure|unavailable|overload(?:ed)?|reset|closed|disconnect(?:ed)?|refused|unreachable|${TIMEOUT_EVENT_TOKEN})|\\b(?:gateway|proxy)\\b[^.\\n]{0,40}\\b(?:error|failed|failure|unavailable|overload(?:ed)?|unreachable|bad gateway|${TIMEOUT_EVENT_TOKEN})|\\bbad gateway\\b|connection (?:reset|closed|lost|dropped|aborted|refused)|socket hang up|fetch failed|stream disconnected|${TRANSIENT_HTTP_CODE_TOKEN}|\\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\\b)`,
  "i",
);

// DEC-B2 绝对硬黑名单：任何情况下均不可被 customMatchPatterns 或 auto-detect 覆盖（支持紧凑 JSON、空格及分号分隔键值对状态码，避免误伤 12:401）。
const HARD_BLACKLIST_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s(["'=;]|(?<!\d):)(?:400|401|403|404|422)(?=$|[\s:;.,)\]"'}])/,
  /\b(?:Unauthorized|Forbidden|Not Found|Bad Request|Unprocessable Entity)\b/i,
  /\bMODEL_NOT_ROUTABLE\b/i,
  /workspace routing discovery failed/i,
  /\btool call cancell?ed\b/i,
  /\bcontext_length_exceeded\b/i,
  /\bmaximum context length\b/i,
  /\bAGENT_NOT_FOUND\b/i,
  /\binsufficient_quota\b/i,
  /\bbilling_hard_limit(?:_reached)?\b/i,
  /\bACP process exited\s*\(\s*1\s*\)/i,
  /\b(?:invalid_request_error|authentication_error|permission_error)\b/i,
];

// Layer 1 已知瞬态网络故障与 429 限流白名单（failed 回合）。
const KNOWN_TRANSIENT_FAILED_PATTERNS: readonly RegExp[] = [
  /\bACP connection closed\b/i,
  /\bacp-proxy failure\b/i,
  /\bcircuit open\b/i,
  /\bnext probe\s*\+?\d+/i,
  /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH)\b/,
  /\bsocket hang up\b/i,
  /\bfetch failed\b/i,
  /\bstream disconnected\b/i,
  /\bnetwork error\b/i,
  /\bnetwork issue connecting to the server\b/i,
  /\bconnection (?:reset|closed|refused|aborted|dropped)\b/i,
  /(?:^|[\s(["'=;]|(?<!\d):)(?:429|502|503|504)(?=$|[\s:;.,)\]"'}])/,
  /\b(?:Too Many Requests|rate[_ ]limit(?:ed|ing)?|Bad Gateway|Service Unavailable|Gateway Timeout)\b/i,
];

// 代码/测试/参数校验等非传输错误豁免（优先于一切传输信号，防止 AssertionError/unit test 误重试）。
const CODE_OR_TEST_EXCLUSION_RE =
  /\b(?:ValidationError|TypeError|SyntaxError|ReferenceError|RangeError|AssertionError|Jest|Vitest|Mocha|unit test|integration test|e2e test|invalid\b.*\bformat|schema validation)\b/i;

// 配置/人工核对建议豁免（仅当未同时命中明确传输/过载故障特征时生效，避免纯配置提示误判，同时不掩盖附带调参建议的 504 故障）。
const CONFIG_HINT_EXCLUSION_RE =
  /\b(?:requires?|needs?)\s+manual\s+(?:review|check|verification|inspection|confirmation)\b|\b(?:timeout|gateway|upstream|proxy|network)\s+(?:setting|settings|config|configuration)\b|\bincrease\b.*\btimeout\b/i;

// 明确传输/过载故障特征：优先于配置提示词组生效，防止明确 504/429/断连等故障附带配置排查提示时漏判。
const EXPLICIT_TRANSPORT_FAULT_RE = new RegExp(
  `(?:${TRANSIENT_HTTP_CODE_TOKEN}|\\bbad gateway\\b|\\bgateway\\s+${TIMEOUT_EVENT_TOKEN}|\\bservice unavailable\\b|\\btemporarily unavailable\\b|\\btemporary(?: server)? overload\\b|\\bserver overload\\b|\\brate[_ ]limit(?:ed|ing)?\\b|\\btoo many requests\\b|\\bconnection (?:reset|closed|lost|dropped|aborted|refused)\\b|\\bsocket hang up\\b|\\bfetch failed\\b|\\bstream disconnected\\b|\\bbroken pipe\\b|\\bnetwork error\\b|\\b(?:GOAWAY|ENHANCE_YOUR_CALM)\\b|\\bgRPC\\s+UNAVAILABLE\\b|\\bRESOURCE_EXHAUSTED\\b|\\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH)\\b|\\b(?:upstream|gateway|proxy|server|connection|socket|network|request|tls|ssl)\\b[^.\\n]{0,40}\\b${TIMEOUT_EVENT_TOKEN})`,
  "i",
);

// Layer 3 结构化瞬态网络/网关/上游错误特征。
const LAYER3_TRANSIENT_SIGNALS: readonly RegExp[] = [
  /\b(?:GOAWAY|ENHANCE_YOUR_CALM)\b/i,
  /\bHTTP\/2\b.*\b(?:reset|error|closed|goaway|stream|protocol)\b/i,
  /\bgRPC\s+UNAVAILABLE\b/i,
  /\bRESOURCE_EXHAUSTED\b/i,
  /\b(?:TLS|SSL)\s+handshake\b/i,
  /\bupstream\b.*\b(?:error|timeout|timed out|connect|unavailable|reset|closed|disconnect)\b/i,
  /\b(?:gateway|proxy|server)\b.*\b(?:timeout|timed out|overload(?:ed)?|unavailable)\b/i,
  /\btemporarily unavailable\b/i,
  /\btemporary(?: server)? overload\b/i,
  /\b(?:connection|socket|network|request|handshake)\b.*\b(?:timed?\s*out|aborted|dropped|reset by peer)\b/i,
  /\bbroken pipe\b/i,
];

export type TurnClassificationKind =
  | "retryable"
  | "suspected_interrupt_not_retried"
  | "non_retryable_failed"
  | "normal_completion";

export type TurnMatchSource =
  | "known-agy"
  | "known-transient"
  | "custom-pattern"
  | "auto-detect"
  | "hard-blacklist"
  | "exclude-pattern"
  | "canceled"
  | "none";

export interface ClassifyTurnInput {
  outcome:
    | { kind: "completed" }
    | { kind: "failed"; error: { message: string; code?: string } }
    | { kind: "canceled"; reason?: string };
  assistantMessages?: readonly string[];
}

export interface ClassifyTurnResult {
  kind: TurnClassificationKind;
  matchedBy: TurnMatchSource;
  sanitizedSummary: string;
  fingerprint: string;
  parsedRetryAfterSec: number;
}

/**
 * 提取文本末条非空行中的独立警告正文（仅当末行直接以 ⚠/⚠️ 开头且非尾部反引号/引号引用时返回）。
 * 说明：闭合代码块围栏的末行必然是 ```，列表/引用行首为 - / * / > / ` / "，均在此处天然豁免；
 * 若模型在未闭合代码围栏中途断网导致 agy 将告警追加在文本最后一行，则可被正确识别。
 */
function extractStandaloneWarningTail(text: string): { prefix: string; rawLine: string; body: string } | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const match = trimmed.match(STANDALONE_WARNING_PREFIX_RE);
    if (!match) return null;
    const prefix = match[1]!;
    const body = match[2]!.trim();
    if (!body) return null;
    return { prefix, rawLine: trimmed, body };
  }
  return null;
}

function stripInlineCitations(text: string): string {
  return text.replace(INLINE_CITATION_RE, " ");
}

function isTransientWarningBody(effectiveBody: string): boolean {
  if (CODE_OR_TEST_EXCLUSION_RE.test(effectiveBody)) return false;
  if (EXPLICIT_TRANSPORT_FAULT_RE.test(effectiveBody)) return true;
  if (CONFIG_HINT_EXCLUSION_RE.test(effectiveBody)) return false;
  return TRANSIENT_WARNING_TAIL_RE.test(effectiveBody);
}

/**
 * 判断已完成回合的末条非空 assistant_message 是否属于伪装完成态断网（含已知 agy 文案与独立 ⚠/⚠️ 瞬态尾行）。
 */
export function isDisguisedNetworkCompletion(text: string): boolean {
  const tail = extractStandaloneWarningTail(text);
  if (!tail) return false;
  const effectiveBody = stripInlineCitations(tail.body).trim();
  if (!effectiveBody) return false;
  if (KNOWN_AGY_NETWORK_RE.test(effectiveBody)) return true;
  return isTransientWarningBody(effectiveBody);
}

/**
 * 解析 Retry-After（秒数或 RFC 7231 HTTP-date）、retry in <N>s、next probe +<N>s。
 * 无效、无法解析或 <= 0 时返回 0。
 */
export function parseRetryAfterSec(text: string, nowMs: number = Date.now()): number {
  if (!text) return 0;

  // 1) next probe +28s
  const probeMatch = text.match(/next\s+probe\s*\+?(-?\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?\b/i);
  if (probeMatch) {
    const sec = Number(probeMatch[1]);
    if (Number.isFinite(sec) && sec > 0) return Math.ceil(sec);
  }

  // 2) retry in 15s
  const retryInMatch = text.match(/retry\s+in\s+(-?\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?\b/i);
  if (retryInMatch) {
    const sec = Number(retryInMatch[1]);
    if (Number.isFinite(sec) && sec > 0) return Math.ceil(sec);
  }

  // 3) Retry-After: <N> 或 <HTTP-date>
  const headerMatch = text.match(/retry-after\s*[:=]\s*([^\r\n;)]+)/i);
  if (headerMatch) {
    const rawVal = headerMatch[1]!.trim();
    if (/^-?\d+(?:\.\d+)?$/.test(rawVal)) {
      const sec = Number(rawVal);
      return Number.isFinite(sec) && sec > 0 ? Math.ceil(sec) : 0;
    }
    const targetMs = Date.parse(rawVal);
    if (Number.isFinite(targetMs)) {
      const diffSec = Math.ceil((targetMs - nowMs) / 1000);
      return diffSec > 0 ? diffSec : 0;
    }
  }

  return 0;
}

export interface ComputeRetryDelayParams {
  attempt: number;
  backoffMs: readonly number[];
  parsedRetryAfterSec: number;
  maxRetryAfterSec: number;
  jitterFn?: (baseDelayMs: number) => number;
}

export interface ComputeRetryDelayResult {
  delayMs: number;
  longBan: boolean;
  baseBackoffMs: number;
  clampedRetryAfterMs: number;
}

/**
 * RULE-06 统一毫秒退避计算与 >3600s 长期封禁判定。
 */
export function computeRetryDelay(params: ComputeRetryDelayParams): ComputeRetryDelayResult {
  const { attempt, backoffMs, parsedRetryAfterSec, maxRetryAfterSec, jitterFn } = params;
  const idx = Math.min(Math.max(0, attempt - 1), Math.max(0, backoffMs.length - 1));
  const baseBackoffMs = backoffMs[idx] ?? 2000;

  if (parsedRetryAfterSec > 3600) {
    return {
      delayMs: 0,
      longBan: true,
      baseBackoffMs,
      clampedRetryAfterMs: 0,
    };
  }

  const clampedRetryAfterMs =
    parsedRetryAfterSec > 0 ? Math.min(parsedRetryAfterSec, maxRetryAfterSec) * 1000 : 0;
  const baseDelayMs = Math.max(baseBackoffMs, clampedRetryAfterMs);
  const rawJitter = jitterFn ? jitterFn(baseDelayMs) : 0;
  const jitterMs = Number.isFinite(rawJitter) && rawJitter > 0 ? Math.round(rawJitter) : 0;

  return {
    delayMs: baseDelayMs + jitterMs,
    longBan: false,
    baseBackoffMs,
    clampedRetryAfterMs,
  };
}

function matchesAnyPattern(text: string, patterns: readonly string[]): boolean {
  for (const rawPattern of patterns) {
    if (!rawPattern) continue;
    try {
      if (new RegExp(rawPattern, "i").test(text)) {
        return true;
      }
    } catch {
      // RULE-07: 服务端加载或匹配时安全跳过非法正则，不阻塞正常回合。
    }
  }
  return false;
}

function matchesHardBlacklist(text: string): boolean {
  return HARD_BLACKLIST_PATTERNS.some((re) => re.test(text));
}

/**
 * 生成稳定脱敏指纹（FNV-1a 32-bit hex + 归一化前缀），确保同类脱敏报错去重计数一致。
 */
export function computeErrorFingerprint(sanitizedSummary: string): string {
  const normalized = sanitizedSummary.trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized) return "empty";
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fp-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function findLastNonEmptyAssistantMessage(messages?: readonly string[]): string | null {
  if (!messages || messages.length === 0) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = messages[i];
    if (typeof text === "string" && text.trim().length > 0) {
      return text;
    }
  }
  return null;
}

/**
 * DEC-B2 / DEC-B3 四态分类核心函数：
 * 1) 先执行凭据脱敏再做规则匹配；
 * 2) 硬黑名单与 excludePatterns 优先级高于一切白名单与自动识别；
 * 3) 对 completed 严格区分 normal_completion 与 suspected_interrupt_not_retried。
 */
export function classifyTurn(
  input: ClassifyTurnInput,
  settings: AutoRetrySettings,
  nowMs: number = Date.now(),
): ClassifyTurnResult {
  if (input.outcome.kind === "canceled") {
    const summary = truncateSummary(sanitizeErrorText(input.outcome.reason ?? "canceled"), 240);
    return {
      kind: "non_retryable_failed",
      matchedBy: "canceled",
      sanitizedSummary: summary,
      fingerprint: computeErrorFingerprint(summary),
      parsedRetryAfterSec: 0,
    };
  }

  if (input.outcome.kind === "completed") {
    const lastMsg = findLastNonEmptyAssistantMessage(input.assistantMessages);
    if (!lastMsg) {
      return {
        kind: "normal_completion",
        matchedBy: "none",
        sanitizedSummary: "",
        fingerprint: "",
        parsedRetryAfterSec: 0,
      };
    }

    // 快速通道：若末条非空行不含警告符号 ⚠，直接返回 normal_completion，满足 NFR01 P95 < 10ms。
    if (!lastMsg.includes("\u26A0")) {
      return {
        kind: "normal_completion",
        matchedBy: "none",
        sanitizedSummary: "",
        fingerprint: "",
        parsedRetryAfterSec: 0,
      };
    }

    const sanitizedMsg = sanitizeErrorText(lastMsg);
    const tail = extractStandaloneWarningTail(sanitizedMsg);
    if (!tail) {
      return {
        kind: "normal_completion",
        matchedBy: "none",
        sanitizedSummary: "",
        fingerprint: "",
        parsedRetryAfterSec: 0,
      };
    }

    const summary = truncateSummary(tail.rawLine, 240);
    const fingerprint = computeErrorFingerprint(summary);
    const parsedRetryAfterSec = parseRetryAfterSec(tail.rawLine, nowMs);

    // DEC-B2 不可覆盖硬黑名单与排除规则。
    if (matchesHardBlacklist(tail.rawLine)) {
      return {
        kind: "non_retryable_failed",
        matchedBy: "hard-blacklist",
        sanitizedSummary: summary,
        fingerprint,
        parsedRetryAfterSec: 0,
      };
    }
    if (matchesAnyPattern(tail.rawLine, settings.excludePatterns)) {
      return {
        kind: "non_retryable_failed",
        matchedBy: "exclude-pattern",
        sanitizedSummary: summary,
        fingerprint,
        parsedRetryAfterSec: 0,
      };
    }

    const effectiveBody = stripInlineCitations(tail.body).trim();
    if (!effectiveBody) {
      return {
        kind: "normal_completion",
        matchedBy: "none",
        sanitizedSummary: "",
        fingerprint: "",
        parsedRetryAfterSec: 0,
      };
    }

    // DEC-B3 completed 分支：已知 agy 尾行 -> customMatchPatterns -> Layer 3 瞬态语义尾行（均基于剥离引用后的尾行文本）。
    if (KNOWN_AGY_NETWORK_RE.test(effectiveBody)) {
      return {
        kind: "retryable",
        matchedBy: "known-agy",
        sanitizedSummary: summary,
        fingerprint,
        parsedRetryAfterSec,
      };
    }
    if (matchesAnyPattern(`${tail.prefix}${effectiveBody}`, settings.customMatchPatterns)) {
      return {
        kind: "retryable",
        matchedBy: "custom-pattern",
        sanitizedSummary: summary,
        fingerprint,
        parsedRetryAfterSec,
      };
    }
    if (isTransientWarningBody(effectiveBody)) {
      if (settings.autoDetectUnknownTransient) {
        return {
          kind: "retryable",
          matchedBy: "auto-detect",
          sanitizedSummary: summary,
          fingerprint,
          parsedRetryAfterSec,
        };
      }
      return {
        kind: "suspected_interrupt_not_retried",
        matchedBy: "none",
        sanitizedSummary: summary,
        fingerprint,
        parsedRetryAfterSec,
      };
    }

    return {
      kind: "normal_completion",
      matchedBy: "none",
      sanitizedSummary: "",
      fingerprint: "",
      parsedRetryAfterSec: 0,
    };
  }

  // outcome.kind === "failed"
  const rawMessage = input.outcome.error.code
    ? `${input.outcome.error.code}: ${input.outcome.error.message}`
    : input.outcome.error.message;
  const sanitized = sanitizeErrorText(rawMessage);
  const summary = truncateSummary(sanitized, 240);
  const fingerprint = computeErrorFingerprint(summary);
  const parsedRetryAfterSec = parseRetryAfterSec(sanitized, nowMs);

  // DEC-B2 硬黑名单绝对不可被任何白名单或自动识别覆盖。
  if (matchesHardBlacklist(sanitized)) {
    return {
      kind: "non_retryable_failed",
      matchedBy: "hard-blacklist",
      sanitizedSummary: summary,
      fingerprint,
      parsedRetryAfterSec: 0,
    };
  }

  if (matchesAnyPattern(sanitized, settings.excludePatterns)) {
    return {
      kind: "non_retryable_failed",
      matchedBy: "exclude-pattern",
      sanitizedSummary: summary,
      fingerprint,
      parsedRetryAfterSec: 0,
    };
  }

  if (KNOWN_TRANSIENT_FAILED_PATTERNS.some((re) => re.test(sanitized))) {
    return {
      kind: "retryable",
      matchedBy: "known-transient",
      sanitizedSummary: summary,
      fingerprint,
      parsedRetryAfterSec,
    };
  }

  if (matchesAnyPattern(sanitized, settings.customMatchPatterns)) {
    return {
      kind: "retryable",
      matchedBy: "custom-pattern",
      sanitizedSummary: summary,
      fingerprint,
      parsedRetryAfterSec,
    };
  }

  if (
    settings.autoDetectUnknownTransient &&
    !CODE_OR_TEST_EXCLUSION_RE.test(sanitized) &&
    (EXPLICIT_TRANSPORT_FAULT_RE.test(sanitized) || !CONFIG_HINT_EXCLUSION_RE.test(sanitized)) &&
    LAYER3_TRANSIENT_SIGNALS.some((re) => re.test(sanitized))
  ) {
    return {
      kind: "retryable",
      matchedBy: "auto-detect",
      sanitizedSummary: summary,
      fingerprint,
      parsedRetryAfterSec,
    };
  }

  return {
    kind: "non_retryable_failed",
    matchedBy: "none",
    sanitizedSummary: summary,
    fingerprint,
    parsedRetryAfterSec: 0,
  };
}
