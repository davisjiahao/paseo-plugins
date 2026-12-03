const REDACTED = "[REDACTED]";

// 匹配 PEM 私钥块，避免多行私钥泄露到摘要或规则中。
const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

// 匹配 URL 内嵌账号密码（scheme://user:password@host）。
const URL_PASSWORD_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/g;

// 支持常规双引号/单引号内转义字符（如 \"、\'、\\）以及 JSON 字符串内转义双引号（\"...\"）的值模式。
const QUOTED_OR_BARE_VALUE =
  `(?:"((?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])+)"|'((?:\\\\[^\\r\\n]|[^'\\\\\\r\\n])+)'|\\\\"((?:\\\\\\\\(?:\\\\"|[^\\r\\n])|[^"\\\\\\r\\n])+)\\\\"|([^\\s"',;}\\r\\n]+))`;

// 匹配 Authorization 请求头中的 Bearer/Basic/Token 凭据值（支持带空格及转义引号的引号值并保留外围引号）。
const AUTH_HEADER_RE = new RegExp(
  `(\\bAuthorization\\s*[:=]\\s*(?:(?:Bearer|Basic|Token)\\s+)?)${QUOTED_OR_BARE_VALUE}`,
  "gi",
);

// 匹配独立出现的 Bearer 凭据（支持带空格及转义引号的引号值并保留外围引号）。
const BEARER_TOKEN_RE = new RegExp(`(\\bBearer\\s+)${QUOTED_OR_BARE_VALUE}`, "gi");

// RFC 9110 §5.6.2 token 字符集，覆盖含 + 等合法字符的 Cookie 名称。
const COOKIE_TOKEN_NAME = `[!#$%&'*+\\-.^_\`|~0-9A-Za-z]+`;

// 匹配单个 Cookie 段值：支持可选 name= 前缀后跟双引号、单引号、转义双引号（含内部空格与转义字符）或无空格原子。
const COOKIE_VALUE_ATOM =
  `(?:(?:${COOKIE_TOKEN_NAME}=)?(?:"(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])*"|'(?:\\\\[^\\r\\n]|[^'\\\\\\r\\n])*'|\\\\"(?:\\\\\\\\(?:\\\\"|[^\\r\\n])|[^"\\\\\\r\\n])*\\\\"|[^\\s;\\r\\n]+))`;

// 匹配 Cookie / Set-Cookie 头值，支持 JSON 键值对键名引号、引号包裹含空格与转义引号的 cookie 值与连续 k=v; 段而不误吞同行后续空格分隔的字段。
const COOKIE_HEADER_RE = new RegExp(
  `((?:\\\\?["'])?\\b(?:Set-)?Cookie\\b(?:\\\\?["'])?\\s*[:=]\\s*)(?:"((?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])+)"|'((?:\\\\[^\\r\\n]|[^'\\\\\\r\\n])+)'|\\\\"((?:\\\\\\\\(?:\\\\"|[^\\r\\n])|[^"\\\\\\r\\n])+)\\\\"|(${COOKIE_VALUE_ATOM}(?:\\s*;\\s*${COOKIE_TOKEN_NAME}=${COOKIE_VALUE_ATOM})*))`,
  "gi",
);

// 匹配常见第三方 API Key / Token 前缀。
const KNOWN_KEY_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:ant-|proj-|svcacct-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

// 匹配通用凭据键值对（token、api_key、secret、password 等），支持带空格及转义引号的值并归一化为固定占位符 [REDACTED]。
const GENERIC_SECRET_KV_RE = new RegExp(
  `((?:\\\\?["'])?\\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret[_-]?key|secret|client[_-]?secret|private[_-]?key|app[_-]?secret|password|passwd|pwd)\\b(?:\\\\?["'])?\\s*[:=]\\s*)${QUOTED_OR_BARE_VALUE}`,
  "gi",
);

function formatRedactedMatch(
  rawMatch: string,
  prefix: string,
  dq: string | undefined,
  sq: string | undefined,
  edq: string | undefined,
  bare: string | undefined,
  skipValues: readonly string[] = [REDACTED],
): string {
  const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : edq !== undefined ? '\\"' : "";
  const value = dq ?? sq ?? edq ?? bare ?? "";
  if (skipValues.includes(value)) return rawMatch;
  return `${prefix}${quote}${REDACTED}${quote}`;
}

/**
 * 对错误与告警文本执行确定性凭据脱敏：将 Bearer、Cookie、token、api_key、secret、password、sk- 等替换为 [REDACTED]。
 * 业务规则：规则匹配、一键加白/加黑、识别历史持久化与卡片展示统一基于脱敏后文本。
 */
export function sanitizeErrorText(input: string): string {
  if (!input) return input;
  let output = input;

  output = output.replace(PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]");
  output = output.replace(URL_PASSWORD_RE, `$1${REDACTED}$3`);
  output = output.replace(
    AUTH_HEADER_RE,
    (match, prefix: string, dq?: string, sq?: string, edq?: string, bare?: string) =>
      formatRedactedMatch(match, prefix, dq, sq, edq, bare),
  );
  output = output.replace(
    BEARER_TOKEN_RE,
    (match, prefix: string, dq?: string, sq?: string, edq?: string, bare?: string) =>
      formatRedactedMatch(match, prefix, dq, sq, edq, bare),
  );
  output = output.replace(
    COOKIE_HEADER_RE,
    (match, prefix: string, dq?: string, sq?: string, edq?: string, bare?: string) =>
      formatRedactedMatch(match, prefix, dq, sq, edq, bare),
  );

  for (const pattern of KNOWN_KEY_PATTERNS) {
    output = output.replace(pattern, REDACTED);
  }

  output = output.replace(
    GENERIC_SECRET_KV_RE,
    (match, prefix: string, dq?: string, sq?: string, edq?: string, bare?: string) =>
      formatRedactedMatch(match, prefix, dq, sq, edq, bare, [REDACTED, "undefined", "null"]),
  );

  return output;
}

/**
 * 截断脱敏摘要至 <= maxLen 字符（默认 240），严禁追加合成省略号以免破坏正则前缀匹配与一键固化规则。
 */
export function truncateSummary(text: string, maxLen = 240): string {
  if (maxLen <= 0) return "";
  const normalized = text.trim();
  if (normalized.length <= maxLen) return normalized;
  return normalized.slice(0, maxLen);
}

/**
 * 转义全部正则元字符（.*+?^${}()|[]\），用于将脱敏稳定摘要固化为字面量匹配规则。
 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
