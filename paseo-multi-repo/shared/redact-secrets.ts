// @generated-sync-copy source=contracts/shared-utils/redact-secrets.ts
// DO NOT EDIT DIRECTLY — edit the source template and run: node scripts/sync-shared-utils.mjs --sync
/**
 * 单文件零外部依赖凭据与本地路径脱敏微工具模板。
 * 供公开插件按 `contracts/sync-manifest.json` 同步拷贝使用，严禁跨插件 relative import。
 */

export const REDACTED_PLACEHOLDER = "[REDACTED]";
export const REDACTED_PRIVATE_KEY_PLACEHOLDER = "[REDACTED_PRIVATE_KEY]";

const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const JSON_COOKIE_ARRAY_FIELD_RE =
  /("(?:Set-Cookie|Cookie)"\s*:\s*)\[\s*"(?:\\.|[^"\\])*"(?:\s*,\s*"(?:\\.|[^"\\])*")*\s*\]/gi;

const JSON_COOKIE_FIELD_RE =
  /("(?:Set-Cookie|Cookie)"\s*:\s*)"(?:\\.|[^"\\])*"/gi;

const KNOWN_AUTH_SCHEME_RE =
  /^(?:Bearer|Basic|Token|Digest|ApiKey|HMAC|AWS4-HMAC-SHA256|Negotiate|NTLM|HOBA|Mutual|VAPID)$/i;

const QUOTED_AUTH_KV_RE =
  /((?:"\b(?:Proxy-)?Authorization\b"|'\b(?:Proxy-)?Authorization\b'|\b(?:Proxy-)?Authorization\b)\s*[:=]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)')/gi;

const ESCAPED_QUOTED_AUTH_KV_RE =
  /(\\"\b(?:Proxy-)?Authorization\b\\"\s*[:=]\s*\\")((?:\\\\|\\[^"]|[^"\\\r\n])*)(\\")/gi;

const QUOTED_AUTH_HEADER_RE =
  /(?:"(\b(?:Proxy-)?Authorization\s*[:=]\s*)((?:\\.|[^"\\\r\n])*)"|'(\b(?:Proxy-)?Authorization\s*[:=]\s*)((?:\\.|[^'\\\r\n])*)')/gi;

const UNQUOTED_AUTH_HEADER_RE =
  /(\b(?:Proxy-)?Authorization["']?\s*[:=]\s*["']?)(?:(\[REDACTED\])(?:[ \t]+((?:[A-Za-z0-9_.-]+=(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|[^\s"',}\]\r\n]+)(?:(?:[ \t]*,[ \t]*|[ \t]+)[A-Za-z0-9_.-]+=(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|[^\s"',}\]\r\n]+))*)|(?:(?![A-Za-z0-9-]+[ \t]*:)[A-Za-z0-9._~+/=-]+(?:[ \t]+(?![A-Za-z0-9-]+[ \t]*:)[A-Za-z0-9._~+/=-]+)*)))?|([A-Za-z][A-Za-z0-9._-]{1,31})[ \t]+(\[REDACTED\](?=[\r\n"',;}\]]|$)|[A-Za-z0-9_.-]+=(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|[^\s"',}\]\r\n]+)(?:(?:[ \t]*,[ \t]*|[ \t]+)[A-Za-z0-9_.-]+=(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|[^\s"',}\]\r\n]+))*|[^\s"',;}\]\r\n]+)|([^\s"',;}\]\r\n]+))/gi;

const BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{4,})/gi;

const COOKIE_HEADER_RE = /(\b(?:Set-)?Cookie\s*[:=]\s*)([^\r\n]+)/gi;

const NAMED_COOKIE_ENV_RE =
  /(\b[A-Z0-9_]*COOKIES\s*[:=]\s*)(["']?)([^\r\n]+?)\2(?=\s|$)/g;

const URL_USERINFO_RE = /:\/\/[^/\s:@]+(?::[^/\s@]+)?@/g;

const SCP_PASSWORD_RE =
  /(^|[\s"'(\[])([A-Za-z0-9._-]+):([^@\s/"']+)@([A-Za-z0-9.-]+:)/g;

const URL_CREDENTIAL_QUERY_RE =
  /([?&])(token|access_token|private_token|oauth_token|auth|password|passwd|pwd|secret|api_key|apikey|key|sig|signature|credential|jwt)=([^&#\s"'<>]+)/gi;

const KNOWN_KEY_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk)[_-](?:live_|test_|ant-|proj-|svcacct-)?[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{10,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bawt_[A-Za-z0-9._~+/=-]{4,}\b/g,
];

const GENERIC_QUOTED_SECRET_KV_RE =
  /(["']?\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?token|oauth[_-]?token|token|secret(?:[_-]?key)?|client[_-]?secret|private[_-]?key|app[_-]?secret|password|passwd|pwd|x-api-key)\b["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)')/gi;

const GENERIC_SECRET_KV_RE =
  /(["']?\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?token|oauth[_-]?token|token|secret(?:[_-]?key)?|client[_-]?secret|private[_-]?key|app[_-]?secret|password|passwd|pwd|x-api-key)\b["']?\s*[:=]\s*)([^\s"',;}\r\n]{4,})/gi;

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:authorization|password|passwd|pwd|secret|token|access_token|private_token|oauth_token|api_key|apikey|cookie|set[-_]cookie|credential)$/i;

/**
 * 脱敏 Authorization 头值：已知标准方案保留方案名 + [REDACTED]；
 * 未枚举方案、裸凭据或已被上游拆分为 `[REDACTED] <tail>` 的旧值整段收口为 `[REDACTED]`。
 */
function redactAuthHeaderValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed === REDACTED_PLACEHOLDER) return rawValue;
  const schemeMatch = /^([A-Za-z][A-Za-z0-9._-]{1,31})[ \t]+([\s\S]+)$/.exec(trimmed);
  if (!schemeMatch) return REDACTED_PLACEHOLDER;
  const scheme = schemeMatch[1]!;
  const rest = schemeMatch[2]!.trim();
  if (!KNOWN_AUTH_SCHEME_RE.test(scheme)) return REDACTED_PLACEHOLDER;
  if (!rest || rest === REDACTED_PLACEHOLDER) return rawValue;
  return `${scheme} ${REDACTED_PLACEHOLDER}`;
}

/**
 * 区分独立出现的真实 Bearer/Basic 凭据与普通英文短语（如 `Basic auth failed`、`Bearer token missing`、
 * `Basic AuthConfig`、`WWW-Authenticate: Basic realm="MRA Test"`）。
 */
function isLikelyStandaloneAuthToken(scheme: string, token: string): boolean {
  if (!token || token === REDACTED_PLACEHOLDER || token.startsWith(REDACTED_PLACEHOLDER)) {
    return false;
  }
  // 仅排除 key=value（如 WWW-Authenticate: Basic realm=example），绝不误放 Base64 尾填充（如 dXNlcjpwYXNzMTIzNA==）
  if (/^[a-z]+=[^=]/i.test(token)) {
    return false;
  }
  const isBasic = /^basic$/i.test(scheme);
  const hasDigitOrAuthSymbol = isBasic
    ? /[0-9+/]/.test(token) || /={1,2}$/.test(token)
    : /[0-9._+/=]/.test(token);
  if (hasDigitOrAuthSymbol && token.length >= (isBasic ? 8 : 4)) {
    return true;
  }
  // 兼容纯字母混合大小写的 Base64 凭据（如 dXNlcjpwYXNz / dXNlcjpzZWNyZXRwYXNz），放过普通单词与双词驼峰
  return (
    token.length >= 8 &&
    /[a-z][A-Z]/.test(token) &&
    (token.match(/[A-Z]/g)?.length ?? 0) >= 2 &&
    !/^[A-Z][a-z]+[A-Z][a-z]+$/.test(token)
  );
}

/**
 * 对任意文本执行幂等凭据脱敏（覆盖私钥、Cookie、Authorization/Bearer、URL 凭据、已知 Key 前缀与键值凭据）。
 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  let output = input;

  output = output.replace(PRIVATE_KEY_RE, REDACTED_PRIVATE_KEY_PLACEHOLDER);
  output = output.replace(JSON_COOKIE_ARRAY_FIELD_RE, `$1"${REDACTED_PLACEHOLDER}"`);
  output = output.replace(JSON_COOKIE_FIELD_RE, `$1"${REDACTED_PLACEHOLDER}"`);
  output = output.replace(
    QUOTED_AUTH_KV_RE,
    (match, prefix: string, dqVal?: string, sqVal?: string) => {
      const quote = dqVal !== undefined ? '"' : "'";
      const value = dqVal ?? sqVal ?? "";
      if (!value.trim()) return match;
      return `${prefix}${quote}${redactAuthHeaderValue(value)}${quote}`;
    },
  );
  output = output.replace(
    ESCAPED_QUOTED_AUTH_KV_RE,
    (match, prefix: string, value: string, suffix: string) => {
      if (!value.trim()) return match;
      return `${prefix}${redactAuthHeaderValue(value)}${suffix}`;
    },
  );
  output = output.replace(
    QUOTED_AUTH_HEADER_RE,
    (
      match,
      dqPrefix?: string,
      dqVal?: string,
      sqPrefix?: string,
      sqVal?: string,
    ) => {
      const quote = dqPrefix !== undefined ? '"' : "'";
      const prefix = dqPrefix ?? sqPrefix ?? "";
      const value = dqVal ?? sqVal ?? "";
      if (!value.trim()) return match;
      return `${quote}${prefix}${redactAuthHeaderValue(value)}${quote}`;
    },
  );
  output = output.replace(
    UNQUOTED_AUTH_HEADER_RE,
    (
      match,
      prefix: string,
      bareRedacted?: string,
      splitTail?: string,
      scheme?: string,
      schemeBody?: string,
      bareToken?: string,
    ) => {
      if (bareRedacted) {
        return splitTail ? `${prefix}${REDACTED_PLACEHOLDER}` : match;
      }
      if (scheme && schemeBody) {
        if (KNOWN_AUTH_SCHEME_RE.test(scheme)) {
          if (schemeBody.trim() === REDACTED_PLACEHOLDER) return match;
          return `${prefix}${scheme} ${REDACTED_PLACEHOLDER}`;
        }
        return `${prefix}${REDACTED_PLACEHOLDER}`;
      }
      if (bareToken) {
        if (bareToken === REDACTED_PLACEHOLDER) return match;
        return `${prefix}${REDACTED_PLACEHOLDER}`;
      }
      return match;
    },
  );
  output = output.replace(
    BEARER_OR_BASIC_RE,
    (match, scheme: string, token: string) => {
      if (!isLikelyStandaloneAuthToken(scheme, token)) return match;
      return `${scheme} ${REDACTED_PLACEHOLDER}`;
    },
  );
  output = output.replace(COOKIE_HEADER_RE, `$1${REDACTED_PLACEHOLDER}`);
  output = output.replace(NAMED_COOKIE_ENV_RE, `$1$2${REDACTED_PLACEHOLDER}$2`);
  output = output.replace(URL_USERINFO_RE, "://***@");
  output = output.replace(SCP_PASSWORD_RE, "$1$2:***@$4");
  output = output.replace(URL_CREDENTIAL_QUERY_RE, `$1$2=${REDACTED_PLACEHOLDER}`);

  for (const pattern of KNOWN_KEY_PATTERNS) {
    output = output.replace(pattern, REDACTED_PLACEHOLDER);
  }

  output = output.replace(
    GENERIC_QUOTED_SECRET_KV_RE,
    (match, prefix: string, dqVal?: string, sqVal?: string) => {
      const quote = dqVal !== undefined ? '"' : "'";
      const value = dqVal ?? sqVal ?? "";
      if (
        !value ||
        value === REDACTED_PLACEHOLDER ||
        value === "undefined" ||
        value === "null"
      ) {
        return match;
      }
      return `${prefix}${quote}${REDACTED_PLACEHOLDER}${quote}`;
    },
  );

  output = output.replace(
    GENERIC_SECRET_KV_RE,
    (match, prefix: string, value: string) => {
      if (
        value === REDACTED_PLACEHOLDER ||
        value === "undefined" ||
        value === "null"
      ) {
        return match;
      }
      return `${prefix}${REDACTED_PLACEHOLDER}`;
    },
  );

  return output;
}

/** 兼容封装：空串返回 `""`，非空执行完整凭据脱敏。 */
export function sanitizeSecrets(raw: string): string {
  if (!raw) return "";
  return redactSecrets(raw);
}

/** 仅脱敏 Git / HTTP URL 中的内嵌凭据与查询密钥参数。 */
export function sanitizeGitUrlCredentials(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(URL_USERINFO_RE, "://***@")
    .replace(SCP_PASSWORD_RE, "$1$2:***@$4")
    .replace(URL_CREDENTIAL_QUERY_RE, `$1$2=${REDACTED_PLACEHOLDER}`);
}

/** 剥离 macOS / Linux / Windows 本机绝对路径。 */
export function sanitizeLocalPaths(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/\/Users\/[^\s"'`]+/g, "[LOCAL_PATH]")
    .replace(/\/home\/[^\s"'`]+/g, "[LOCAL_PATH]")
    .replace(/\/private\/var\/[^\s"'`]+/g, "[LOCAL_PATH]")
    .replace(/\/var\/folders\/[^\s"'`]+/g, "[LOCAL_PATH]")
    .replace(/\/tmp\/[^\s"'`]+/g, "[TEMP_PATH]")
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, "[LOCAL_PATH]");
}

/**
 * 公共展示文本脱敏：剥离疑似凭据 Token 与本机绝对路径，折叠换行制表符并按字符数安全截断。
 */
export function sanitizePublicText(raw: string, maxLen = 200): string {
  if (!raw) return "";
  let text = sanitizeLocalPaths(redactSecrets(raw))
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  if (text.length > maxLen) {
    text = `${text.slice(0, Math.max(1, maxLen - 1))}…`;
  }
  return text;
}

/** 递归脱敏任意 JSON 兼容结构（支持循环引用防护）。 */
export function sanitizeRecord<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      return sanitizeSecrets(node);
    }
    if (node === null || typeof node !== "object") {
      return node;
    }
    if (seen.has(node)) {
      return seen.get(node);
    }
    if (Array.isArray(node)) {
      const outArr: unknown[] = [];
      seen.set(node, outArr);
      for (const item of node) {
        outArr.push(walk(item));
      }
      return outArr;
    }
    if (node instanceof Date) {
      return new Date(node.getTime());
    }
    const outObj: Record<string, unknown> = {};
    seen.set(node, outObj);
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (
        SENSITIVE_OBJECT_KEY_RE.test(k) &&
        v !== null &&
        v !== undefined &&
        !(typeof v === "string" && v.length === 0)
      ) {
        outObj[k] = REDACTED_PLACEHOLDER;
      } else {
        outObj[k] = walk(v);
      }
    }
    return outObj;
  };

  return walk(value) as T;
}
