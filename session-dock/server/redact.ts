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

// 原因：优先匹配成对双/单引号包裹且允许含空格与转义引号的敏感键值（如 password="foo\"bar secret"）；业务背景：闭合含转义引号凭据漏出后半段明文缺口；影响范围：redactSecrets。
const GENERIC_QUOTED_SECRET_KV_RE =
  /(["']?\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret[_-]?key|client[_-]?secret|private[_-]?key|app[_-]?secret|password|passwd|pwd)\b["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)')/gi;

// 原因：在通用敏感键值正则中补齐裸 token（如 token=xxx / --token=xxx / token: xxx），同时不误匹配复数 tokens 统计字段；业务背景：闭合 P1-06 裸 token= 脱敏缺口；影响范围：redactSecrets、HUD 测试命令行及摘要输入输出。
const GENERIC_SECRET_KV_RE =
  /(["']?\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret[_-]?key|client[_-]?secret|private[_-]?key|app[_-]?secret|password|passwd|pwd)\b["']?\s*[:=]\s*)([^\s"',;}\r\n]{4,})/gi;

// 原因：匹配自由文本中带 commit/sha/rev/提交 上下文及反引号/引号包裹的 7-40 位十六进制 SHA 声明（如 commit `e4a2778`、SHA `a1b2c3d`）；业务背景：禁止摘要模型编造未经服务端核验的 commit SHA 证据；影响范围：stripUnverifiedCommitSha。
const CONTEXTUAL_COMMIT_SHA_RE =
  /(?:基于\s*)?(?:\bcommit\b|\bsha\b|\brev(?:ision)?\b|提交)\s*[:=#]?\s*(?:`[0-9a-f]{7,40}`|'[0-9a-f]{7,40}'|"[0-9a-f]{7,40}"|[0-9a-f]{7,40}\b)/gi;

// 原因：匹配反引号包裹且同时含数字与 a-f 字母的 7-40 位短 SHA（如 `e4a2778`）；业务背景：防止模型回显孤立反引号短 SHA 逃逸清洗且不误伤版本号或纯数字；影响范围：stripUnverifiedCommitSha。
const BACKTICK_HEX_SHA_RE = /`(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])[0-9a-f]{7,40}`/gi;

// 原因：匹配独立出现的 12-40 位十六进制 SHA（要求同时含数字与 a-f 字母，避免误伤纯数字毫秒时间戳如 1796000000000）；业务背景：防止未核验 SHA 泄漏到摘要展示；影响范围：stripUnverifiedCommitSha。
const STANDALONE_HEX_SHA_RE = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])[0-9a-f]{12,40}\b/gi;

const UNVERIFIED_SHA_PLACEHOLDER = "[UNVERIFIED_SHA_REMOVED]";

/**
 * 对子 Agent 回合结果摘要执行凭据与敏感信息脱敏，避免 API Key、Bearer Token、Cookie、URL 密码或私钥写入父会话时间线。
 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  let output = input;

  output = output.replace(PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]");
  output = output.replace(URL_PASSWORD_RE, `$1${REDACTED}$3`);
  output = output.replace(AUTH_HEADER_RE, (match, prefix: string, quote: string, value: string) => {
    if (value === REDACTED) return match;
    return `${prefix}${quote}${REDACTED}${quote}`;
  });
  output = output.replace(BEARER_TOKEN_RE, (match, prefix: string, token: string) => {
    if (token === REDACTED) return match;
    return `${prefix}${REDACTED}`;
  });
  output = output.replace(COOKIE_HEADER_RE, `$1${REDACTED}`);
  output = output.replace(NAMED_COOKIE_ENV_RE, `$1$2${REDACTED}$2`);

  for (const pattern of KNOWN_KEY_PATTERNS) {
    output = output.replace(pattern, REDACTED);
  }

  // 原因：先脱敏成对引号含空格凭据，再脱敏裸键值凭据；业务背景：防止含空格凭据绕过脱敏；影响范围：redactSecrets。
  output = output.replace(
    GENERIC_QUOTED_SECRET_KV_RE,
    (match, prefix: string, dqVal?: string, sqVal?: string) => {
      const quote = dqVal !== undefined ? '"' : "'";
      const value = dqVal ?? sqVal ?? "";
      if (!value || value === REDACTED || value === "[REDACTED]" || value === "undefined" || value === "null") {
        return match;
      }
      return `${prefix}${quote}${REDACTED}${quote}`;
    },
  );

  output = output.replace(
    GENERIC_SECRET_KV_RE,
    (match, prefix: string, value: string) => {
      if (value === REDACTED || value === "[REDACTED]" || value === "undefined" || value === "null") {
        return match;
      }
      return `${prefix}${REDACTED}`;
    },
  );

  return output;
}

// 原因：清洗模型摘要自由文本中未经服务端核验的 commit SHA 声明（含反引号短 SHA）；业务背景：落实 DEC-SD001-05 与 CONTRACT-SD001-05 输出信任边界；影响范围：summarizer.ts 输出 DTO。
export function stripUnverifiedCommitSha(text: string): string {
  if (!text) return text;
  return text
    .replace(CONTEXTUAL_COMMIT_SHA_RE, UNVERIFIED_SHA_PLACEHOLDER)
    .replace(BACKTICK_HEX_SHA_RE, UNVERIFIED_SHA_PLACEHOLDER)
    .replace(STANDALONE_HEX_SHA_RE, UNVERIFIED_SHA_PLACEHOLDER);
}

// 原因：对传入小模型摘要器的会话片段先执行全链路凭据脱敏，再按 UTF-8 字节上限安全截断；业务背景：防止密钥外泄到外部 CLI 并控制单次调用 <= 8KB；影响范围：summarizer.ts 输入构造。
export function sanitizeSummaryInput(text: string, maxBytes = 8192): string {
  if (!text) return text;
  const redacted = redactSecrets(text);
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(redacted, "utf8") <= maxBytes) {
    return redacted;
  }
  // 原因：逐字符累积确保不劈断多字节 UTF-8 字符（如中文）；业务背景：安全字节截断；影响范围：sanitizeSummaryInput。
  let result = "";
  let usedBytes = 0;
  for (const ch of redacted) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (usedBytes + chBytes > maxBytes) break;
    result += ch;
    usedBytes += chBytes;
  }
  return result;
}
