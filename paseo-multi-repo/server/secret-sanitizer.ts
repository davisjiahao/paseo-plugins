/**
 * 改动原因：新增 MRA-001 统一服务端凭据脱敏模块（DEC-MRA001-04 / TC-MRA001-37）。
 * 业务背景：阻断 Planner 日志、水合/克隆/落盘事件、错误文案、`.multi-repo.json`、`AGENTS.md` 与 `workspace.metadata` 残留任何真实或合成凭据。
 * 影响范围：server/git-exec.ts、server/git-clone.ts、server/provisioner.ts 及后续 T2/T3 模块。
 */

export const REDACTED_PLACEHOLDER = "[REDACTED]"; // 通用凭据脱敏占位符常量

const PRIVATE_KEY_BLOCK_REGEX = // 匹配 PEM 格式私钥块（含 RSA/EC/OPENSSH/通用 PRIVATE KEY）
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g; // 跨行匹配完整私钥段落

const AUTH_HEADER_REGEX = /Authorization\s*:\s*[^\r\n]+/gi; // 匹配任意大小写 HTTP Authorization 请求头整值

const COOKIE_HEADER_REGEX = // 改动原因：新增整行 Cookie/Set-Cookie 头脱敏规则（CR-P1-03）；业务背景：修复多值 Cookie 头按分号截断导致第二及后续 Cookie 令牌泄露至 Planner/镜像/Lead 的安全漏洞；影响范围：server/secret-sanitizer.ts
  /(\b(?:Set-Cookie|Cookie)\s*:\s*)[^\r\n]+/gi; // 按行完整脱敏整条 Cookie / Set-Cookie 头值，确保后续分号分隔字段零残留

const JSON_COOKIE_FIELD_REGEX = // 改动原因：修复 JSON Cookie/Set-Cookie 字符串值正则支持转义引号（CR-P1-03）；业务背景：防止含 \" 转义引号的 Cookie 值被提前截断导致后续令牌泄露至六大出口；影响范围：server/secret-sanitizer.ts
  /("(?:Set-Cookie|Cookie)"\s*:\s*)"(?:\\.|[^"\\])*"/gi; // 完整匹配含转义引号的 JSON 字符串并保持 JSON 语法与幂等性

const JSON_COOKIE_ARRAY_FIELD_REGEX = // 改动原因：新增 JSON 字符串数组形态 Cookie/Set-Cookie 整字段脱敏规则（CR-P1-03）；业务背景：HTTP 响应头序列化后 Set-Cookie 常为多行字符串数组（可含转义引号），原字符串正则无法命中导致凭据残留；影响范围：server/secret-sanitizer.ts
  /("(?:Set-Cookie|Cookie)"\s*:\s*)\[\s*"(?:\\.|[^"\\])*"(?:\s*,\s*"(?:\\.|[^"\\])*")*\s*\]/gi; // 跨行匹配含转义引号的 JSON 字符串数组并整字段替换为脱敏占位符

const BEARER_OR_BASIC_REGEX = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi; // 匹配内联 Bearer/Basic 令牌（排除已替换的 [REDACTED] 确保幂等）

const URL_USERINFO_REGEX = /:\/\/[^/\s:@]+(?::[^/\s@]+)?@/g; // 匹配 URL 内嵌 user:pass@ 与 token-only@（替换结果 ://***@ 满足幂等）

const SCP_PASSWORD_REGEX = // 匹配 SCP 风格 SSH 地址中携带密码的形式（如 git:secret@host:org/repo.git）
  /(^|[\s"'(\[])([A-Za-z0-9._-]+):([^@\s/"']+)@([A-Za-z0-9.-]+:)/g; // 仅脱敏冒号后的密码片段，保留用户名与主机可读性

const URL_CREDENTIAL_QUERY_REGEX = // 匹配 Git/HTTP URL 中 16 个凭据查询参数键（大小写不敏感）
  /([?&])(token|access_token|private_token|oauth_token|auth|password|passwd|pwd|secret|api_key|apikey|key|sig|signature|credential|jwt)=([^&#\s"'<>]+)/gi; // 替换查询值为 [REDACTED]

const KNOWN_TOKEN_PREFIX_REGEX = // 匹配常见云服务/代码托管/AI 平台令牌前缀
  /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g; // 整段替换为 [REDACTED]

const KV_CREDENTIAL_REGEX = // 匹配日志或错误信息中常见的凭据键值对（含 cookie / x-api-key / password / token）
  /(\b(?:access_token|private_token|oauth_token|api_key|apikey|token|password|passwd|secret|set-cookie|cookie|x-api-key)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&\r\n"']+)/gi; // 仅替换值部分保留键名可读

const SENSITIVE_OBJECT_KEY_REGEX = // 判定结构化对象键名本身是否属于显式凭据字段（兼容 set-cookie 连字符形式，CR-P1-03）
  /^(?:authorization|password|passwd|pwd|secret|token|access_token|private_token|oauth_token|api_key|apikey|cookie|set[-_]cookie|credential)$/i; // 大小写不敏感精确匹配

/**
 * 改动原因：提供幂等字符串凭据脱敏入口 `sanitizeSecrets`（DEC-MRA001-04）。
 * 业务背景：所有落盘文本、流式事件、异常消息与审计日志在出口前均需经过本函数，确保真实与合成凭据零残留且不破坏业务可读性。
 * 影响范围：server/secret-sanitizer.ts、server/git-exec.ts、server/git-clone.ts、server/provisioner.ts。
 */
export function sanitizeSecrets(raw: string): string { // 对任意文本执行多模式幂等凭据脱敏
  if (!raw) return ""; // 空串直接返回避免无意义正则开销
  return raw // 按从宽块/完整结构化 JSON 敏感字段到按行 HTTP 头及细粒度键值对顺序执行脱敏（CR-P1-03）
    .replace(PRIVATE_KEY_BLOCK_REGEX, "[REDACTED_PRIVATE_KEY]") // 1. 整块替换私钥内容
    .replace(JSON_COOKIE_ARRAY_FIELD_REGEX, `$1"${REDACTED_PLACEHOLDER}"`) // 2. 前置整字段替换多行 JSON 数组形态的 Cookie/Set-Cookie，防止数组元素以 Cookie:/Authorization: 开头时被按行头规则吃掉引号和逗号致下一行裸露（CR-P1-03）
    .replace(JSON_COOKIE_FIELD_REGEX, `$1"${REDACTED_PLACEHOLDER}"`) // 2.1 前置完整替换含转义引号的 JSON 字符串形态 Cookie/Set-Cookie，避免行规则破坏 JSON 边界（CR-P1-03）
    .replace(AUTH_HEADER_REGEX, `Authorization: ${REDACTED_PLACEHOLDER}`) // 2.5 替换按行 HTTP Authorization 头
    .replace(COOKIE_HEADER_REGEX, `$1${REDACTED_PLACEHOLDER}`) // 2.6 按行完整替换独立 HTTP Cookie/Set-Cookie 头全值，消除多值泄露（CR-P1-03）
    .replace(BEARER_OR_BASIC_REGEX, `$1 ${REDACTED_PLACEHOLDER}`) // 3. 替换独立 Bearer/Basic 令牌
    .replace(URL_USERINFO_REGEX, "://***@") // 4. 替换 URL userinfo@（与 git-exec 既有约定一致）
    .replace(SCP_PASSWORD_REGEX, "$1$2:***@$4") // 5. 替换 SCP 风格 SSH 密码
    .replace(URL_CREDENTIAL_QUERY_REGEX, `$1$2=${REDACTED_PLACEHOLDER}`) // 6. 替换 URL 凭据查询参数值
    .replace(KNOWN_TOKEN_PREFIX_REGEX, REDACTED_PLACEHOLDER) // 7. 替换常见平台令牌前缀
    .replace(KV_CREDENTIAL_REGEX, `$1${REDACTED_PLACEHOLDER}`); // 8. 替换键值对形式凭据
} // 结束 sanitizeSecrets

/**
 * 改动原因：提供递归结构化对象脱敏入口 `sanitizeRecord`（DEC-MRA001-04）。
 * 业务背景：对 `RequirementContext`、RPC/Subscription 载荷与诊断对象执行深拷贝脱敏，保留非字符串类型并防循环引用崩溃。
 * 影响范围：server/provisioner.ts 及后续 T2/T3 事件与上下文落盘入口。
 */
export function sanitizeGitUrlCredentials(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(URL_USERINFO_REGEX, "://***@")
    .replace(SCP_PASSWORD_REGEX, "$1$2:***@$4")
    .replace(URL_CREDENTIAL_QUERY_REGEX, `$1$2=${REDACTED_PLACEHOLDER}`);
}

export function sanitizeSeedContext<
  T extends {
    readonly reworkRepos?: readonly {
      readonly repo: string;
      readonly featureBranch: string;
      readonly baseBranch?: string | null;
      readonly commitSha?: string | null;
      readonly status?: string | null;
      readonly isFailed?: boolean;
    }[];
  },
>(seedContext: T): T {
  const sanitized = sanitizeRecord(seedContext);
  if (!seedContext.reworkRepos) {
    return sanitized;
  }
  return {
    ...sanitized,
    reworkRepos: seedContext.reworkRepos.map((item) => ({
      repo: sanitizeGitUrlCredentials(item.repo),
      featureBranch: item.featureBranch,
      ...(item.baseBranch !== undefined ? { baseBranch: item.baseBranch } : {}),
      ...(item.commitSha !== undefined ? { commitSha: item.commitSha } : {}),
      ...(item.status !== undefined ? { status: item.status ? sanitizeSecrets(item.status) : item.status } : {}),
      ...(item.isFailed !== undefined ? { isFailed: item.isFailed } : {}),
    })),
  };
}

export function sanitizeRecord<T>(value: T): T { // 递归脱敏任意 JSON 兼容结构
  const seen = new WeakMap<object, unknown>(); // 记录已访问对象避免循环引用死循环

  const walk = (node: unknown): unknown => { // 内部递归遍历函数
    if (typeof node === "string") { // 字符串直接执行文本脱敏
      return sanitizeSecrets(node); // 返回脱敏字符串
    } // 结束字符串分支
    if (node === null || typeof node !== "object") { // number/boolean/undefined/null 原样透传
      return node; // 保持原始值类型
    } // 结束基础类型分支
    if (seen.has(node)) { // 已访问对象直接返回映射副本
      return seen.get(node); // 避免循环引用爆栈
    } // 结束循环检查
    if (Array.isArray(node)) { // 数组逐元素递归脱敏
      const outArr: unknown[] = []; // 分配结果数组
      seen.set(node, outArr); // 先登记映射防自引用
      for (const item of node) { // 遍历数组元素
        outArr.push(walk(item)); // 脱敏并追加
      } // 结束数组遍历
      return outArr; // 返回脱敏数组
    } // 结束数组分支
    if (node instanceof Date) { // Date 实例复制保留原值
      return new Date(node.getTime()); // 返回独立 Date 副本
    } // 结束 Date 分支
    const outObj: Record<string, unknown> = {}; // 普通对象按属性逐一脱敏
    seen.set(node, outObj); // 先登记映射防自引用
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) { // 遍历自有可枚举属性
      if (SENSITIVE_OBJECT_KEY_REGEX.test(k) && v !== null && v !== undefined && !(typeof v === "string" && v.length === 0)) { // 改动原因：对敏感键（含 cookie/set-cookie）的任意非空值类型（字符串、数组、嵌套对象等）均整值脱敏（CR-P1-03）；业务背景：防止对象数组或嵌套结构下的 Set-Cookie 绕过仅限字符串的分支；影响范围：server/secret-sanitizer.ts
        outObj[k] = REDACTED_PLACEHOLDER; // 无论值为字符串、数组还是嵌套对象均整值替换为统一脱敏占位符
      } else { // 常规字段或空值继续递归脱敏
        outObj[k] = walk(v); // 递归处理子值
      } // 结束字段分支
    } // 结束对象遍历
    return outObj; // 返回脱敏对象副本
  }; // 结束 walk

  return walk(value) as T; // 返回与入参同型的脱敏结果
} // 结束 sanitizeRecord
