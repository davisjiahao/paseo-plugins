const REDACTED = "[REDACTED]";

const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const URL_PASSWORD_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/g;

const AUTH_HEADER_RE =
  /(\bAuthorization\s*[:=]\s*(?:(?:Bearer|Basic|Token)\s+)?)(["']?)([A-Za-z0-9._~+/=-]{6,})\2/gi;

const BEARER_TOKEN_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;

const COOKIE_HEADER_RE = /(\b(?:Set-)?Cookie\s*[:=]\s*)([^\r\n]+)/gi;

const NAMED_COOKIE_ENV_RE =
  /(\b(?:DIDI_COOKIES|LOGINSIGHT_COOKIES)\s*[:=]\s*)(["']?)([^\r\n]+?)\2(?=\s|$)/g;

const KNOWN_KEY_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

const GENERIC_SECRET_KV_RE =
  /(["']?\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|app[_-]?secret|password|passwd|pwd)\b["']?\s*[:=]\s*)(["']?)([^\s"',;}\r\n]{4,})(\2)/gi;

/**
 * 对上下文文本执行凭据与敏感信息脱敏。
 * 用于防止 API Key、Bearer Token、Cookie、URL 内嵌密码及私钥被写入落盘文件或转发给新会话。
 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  let output = input;

  output = output.replace(PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]");
  output = output.replace(URL_PASSWORD_RE, `$1${REDACTED}$3`);
  output = output.replace(AUTH_HEADER_RE, (_match, prefix: string, quote: string, value: string) => {
    if (value === REDACTED) return _match;
    return `${prefix}${quote}${REDACTED}${quote}`;
  });
  output = output.replace(BEARER_TOKEN_RE, (_match, prefix: string, token: string) => {
    if (token === REDACTED) return _match;
    return `${prefix}${REDACTED}`;
  });
  output = output.replace(COOKIE_HEADER_RE, `$1${REDACTED}`);
  output = output.replace(NAMED_COOKIE_ENV_RE, `$1$2${REDACTED}$2`);

  for (const pattern of KNOWN_KEY_PATTERNS) {
    output = output.replace(pattern, REDACTED);
  }

  output = output.replace(
    GENERIC_SECRET_KV_RE,
    (match, prefix: string, quote: string, value: string, endQuote: string) => {
      if (value === REDACTED || value === "[REDACTED]" || value === "undefined" || value === "null") {
        return match;
      }
      return `${prefix}${quote}${REDACTED}${endQuote}`;
    },
  );

  return output;
}
