// 改动原因：落地 B2a 全站零新 RPC 纯前端智能解析器与脱敏配置片段生成器；业务背景：支持 POSIX 引号参数分词、cURL/.env/JSON 供应商智能回填、mcpServers JSON 解析标密与通用 Agent 脱敏接入片段（强制写死 ${PCC_LOCAL_TOKEN}）；影响范围：client/shell/smart-paste-parsers.ts

export const PCC_LOCAL_TOKEN_PLACEHOLDER = "${PCC_LOCAL_TOKEN}" as const; // 通用 Agent 脱敏占位符常量（严禁替换为明文密钥）

export interface PosixArgsParseResult { // POSIX 命令行参数分词结果
  readonly args: string[]; // 切分后的参数数组（遇到未闭合引号时为空数组以防误用半截参数）
  readonly unclosedQuote: "'" | '"' | null; // 未闭合引号字符；正常闭合时为 null
}

/**
 * POSIX 风格命令行参数分词器：
 * - 单引号内全部字符按字面保留（不转义）
 * - 双引号内仅对 `\"`、`\\`、`\$`、`` \` `` 与续行 `\\\n` 做转义
 * - 引号外反斜杠转义紧邻字符（含空格与续行 `\\\n`）
 * - 显式保留含空格路径与空引号参数（"" / ''）
 * - 遇到未闭合引号立即返回 unclosedQuote
 */
export function parsePosixArgs(input: string): PosixArgsParseResult {
  const args: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\" && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === "\r" && input[i + 2] === "\n") {
          i += 2;
          continue;
        }
        if (next === "\n") {
          i += 1;
          continue;
        }
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
          continue;
        }
      }
      current += ch;
      continue;
    }

    // 引号外处理空白分隔符
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }

    // 引号外反斜杠转义（含 POSIX 续行 \\\n / \\\r\n）
    if (ch === "\\") {
      if (i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === "\r" && input[i + 2] === "\n") {
          i += 2;
          continue;
        }
        if (next === "\n") {
          i += 1;
          continue;
        }
        current += next;
        hasToken = true;
        i += 1;
      } else {
        current += "\\";
        hasToken = true;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true; // 空引号 "" 或 '' 也必须生成空字符串参数
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    return { args: [], unclosedQuote: quote };
  }

  if (hasToken) {
    args.push(current);
  }

  return { args, unclosedQuote: null };
}

export type ParsedProviderFormat = "curl" | "env" | "json" | "unknown"; // 供应商粘贴识别格式
export type ParsedProviderProtocol = "openai-chat" | "openai-responses" | "anthropic" | "gemini"; // 推断协议类型

export interface ParsedProviderPasteResult { // 供应商智能粘贴解析结果
  readonly detected: boolean; // 是否成功识别并提取到至少 1 个有效字段
  readonly format: ParsedProviderFormat; // 识别出的输入格式
  readonly baseUrl?: string; // 剥离推理后缀与 query/fragment 后的安全 Base URL
  readonly apiKey?: string; // 提取出的临时密钥（由调用方决定填入表单草稿）
  readonly protocol?: ParsedProviderProtocol; // 自动推断的协议类型
  readonly models?: string[]; // 自动提取的模型列表（去重保序）
  readonly filledFields: string[]; // 本次实际解析回填的字段名列表
  readonly warnings: string[]; // 告警提示（如 URL 清理 query/fragment）
}

function unwrapMarkdownCodeFence(raw: string): string { // 容忍粘贴自文档的 Markdown 代码围栏
  const trimmed = raw.trim();
  const match = trimmed.match(/^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/);
  return match ? match[1]!.trim() : trimmed;
}

/**
 * 去除 JSON 中对象/数组闭合前的尾逗号（严格跳过字符串字面量，防止误删字符串内容）
 */
function stripTrailingJsonCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && (text[j] === " " || text[j] === "\t" || text[j] === "\n" || text[j] === "\r")) {
        j += 1;
      }
      if (text[j] === "}" || text[j] === "]") {
        continue; // 跳过闭合符号前的尾逗号
      }
    }

    out += ch;
  }

  return out;
}

function sanitizeHttpUrl(
  rawUrl: string,
  warnings: string[],
  warningContext: string,
): { url: URL; cleanUrl: string; queryKey?: string } | null { // 校验并剥离 URL 中的 userinfo / ?query / #fragment
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  const queryKey = parsed.searchParams.get("key") ?? undefined;
  const hadCredentials = parsed.username.length > 0 || parsed.password.length > 0;
  const hadQueryOrHash = parsed.search.length > 0 || parsed.hash.length > 0;

  if (hadCredentials) {
    warnings.push(`${warningContext}：已自动移除 URL 中的内嵌凭据（userinfo）`);
  }
  if (hadQueryOrHash) {
    warnings.push(`${warningContext}：已自动移除 URL 中的查询参数或片段（?query / #fragment）`);
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  const cleanUrl = `${parsed.protocol}//${parsed.host}${normalizedPath}`;
  return { url: parsed, cleanUrl, queryKey };
}

function normalizeProviderUrlAndInferProtocol(
  rawUrl: string,
  warnings: string[],
): {
  baseUrl?: string;
  protocol?: ParsedProviderProtocol;
  inferredModel?: string;
  queryKey?: string;
} { // 清洗供应商 URL、剥离常见推理端点后缀并推断协议
  const sanitized = sanitizeHttpUrl(rawUrl, warnings, "URL 安全校验");
  if (!sanitized) {
    return {};
  }

  const { url, queryKey } = sanitized;
  let pathname = url.pathname.replace(/\/+$/, "");
  let protocol: ParsedProviderProtocol | undefined;
  let inferredModel: string | undefined;

  if (/\/v1\/chat\/completions$/i.test(pathname)) {
    pathname = pathname.replace(/\/v1\/chat\/completions$/i, "");
    protocol = "openai-chat";
  } else if (/\/chat\/completions$/i.test(pathname)) {
    pathname = pathname.replace(/\/chat\/completions$/i, "");
    protocol = "openai-chat";
  } else if (/\/v1\/responses$/i.test(pathname)) {
    pathname = pathname.replace(/\/v1\/responses$/i, "");
    protocol = "openai-responses";
  } else if (/\/responses$/i.test(pathname)) {
    pathname = pathname.replace(/\/responses$/i, "");
    protocol = "openai-responses";
  } else if (/\/v1\/messages$/i.test(pathname)) {
    pathname = pathname.replace(/\/v1\/messages$/i, "");
    protocol = "anthropic";
  } else if (/\/messages$/i.test(pathname)) {
    pathname = pathname.replace(/\/messages$/i, "");
    protocol = "anthropic";
  } else {
    const geminiMatch = pathname.match(/\/(?:v1beta|v1)\/models\/([^/:]+)(?::[a-zA-Z]+)?$/i);
    if (geminiMatch) {
      pathname = pathname.replace(/\/(?:v1beta|v1)\/models\/[^/:]+(?::[a-zA-Z]+)?$/i, "");
      protocol = "gemini";
      inferredModel = decodeURIComponent(geminiMatch[1]!);
    } else if (/generativelanguage\.googleapis\.com/i.test(url.hostname)) {
      protocol = "gemini";
    } else if (/anthropic\.com/i.test(url.hostname)) {
      protocol = "anthropic";
    }
  }

  const baseUrl = `${url.protocol}//${url.host}${pathname}`;
  return { baseUrl, protocol, inferredModel, queryKey };
}

function normalizeProtocolString(raw: unknown): ParsedProviderProtocol | undefined { // 归一化 JSON/配置中的协议别名
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase().replace(/_/g, "-");
  switch (key) {
    case "openai":
    case "openai-chat":
    case "chat":
    case "chat-completions":
      return "openai-chat";
    case "openai-responses":
    case "responses":
      return "openai-responses";
    case "anthropic":
    case "anthropic-messages":
    case "claude":
      return "anthropic";
    case "gemini":
    case "google":
    case "google-gemini":
      return "gemini";
    default:
      return undefined;
  }
}

function appendUniqueModels(target: string[], incoming: readonly string[]): void { // 去重保序追加模型名称
  for (const item of incoming) {
    const trimmed = item.trim();
    if (trimmed.length > 0 && !target.includes(trimmed)) {
      target.push(trimmed);
    }
  }
}

function buildProviderPasteResult(
  format: ParsedProviderFormat,
  data: {
    baseUrl?: string;
    apiKey?: string;
    protocol?: ParsedProviderProtocol;
    models: string[];
    warnings: string[];
  },
): ParsedProviderPasteResult { // 统一收口填充字段清单与 detected 标记
  const filledFields: string[] = [];
  if (data.baseUrl) filledFields.push("baseUrl");
  if (data.apiKey) filledFields.push("apiKey");
  if (data.protocol) filledFields.push("protocol");
  if (data.models.length > 0) filledFields.push("models");

  if (filledFields.length === 0) {
    return {
      detected: false,
      format: "unknown",
      filledFields: [],
      warnings: data.warnings,
    };
  }

  return {
    detected: true,
    format,
    ...(data.baseUrl ? { baseUrl: data.baseUrl } : {}),
    ...(data.apiKey ? { apiKey: data.apiKey } : {}),
    ...(data.protocol ? { protocol: data.protocol } : {}),
    ...(data.models.length > 0 ? { models: data.models } : {}),
    filledFields,
    warnings: data.warnings,
  };
}

const CURL_FLAGS_WITH_VALUE = new Set([
  "-X",
  "--request",
  "-u",
  "--user",
  "-A",
  "--user-agent",
  "-e",
  "--referer",
  "-o",
  "--output",
  "-m",
  "--max-time",
  "--connect-timeout",
  "-x",
  "--proxy",
  "-F",
  "--form",
]);

function parseProviderCurl(text: string): ParsedProviderPasteResult { // 解析多行/单行 cURL 请求命令
  const warnings: string[] = [];
  const normalizedCommand = text.replace(/^\$\s+/, "").trim();
  const tokenized = parsePosixArgs(normalizedCommand);
  if (tokenized.unclosedQuote) {
    warnings.push(`cURL 命令存在未闭合引号（${tokenized.unclosedQuote}），请检查粘贴内容`);
    return { detected: false, format: "unknown", filledFields: [], warnings };
  }

  const tokens = tokenized.args;
  if (tokens.length === 0 || tokens[0]!.toLowerCase() !== "curl") {
    return { detected: false, format: "unknown", filledFields: [], warnings };
  }

  let rawUrl: string | undefined;
  let apiKey: string | undefined;
  let headerProtocol: ParsedProviderProtocol | undefined;
  const models: string[] = [];

  const applyHeader = (headerLine: string) => {
    const colonIdx = headerLine.indexOf(":");
    if (colonIdx <= 0) return;
    const name = headerLine.slice(0, colonIdx).trim().toLowerCase();
    const value = headerLine.slice(colonIdx + 1).trim();
    if (!value) return;

    if (name === "authorization") {
      const bearer = value.match(/^Bearer\s+(.+)$/i);
      if (bearer && bearer[1]?.trim()) {
        apiKey = bearer[1].trim();
      }
    } else if (name === "x-api-key") {
      apiKey = value;
      headerProtocol ??= "anthropic";
    } else if (name === "x-goog-api-key") {
      apiKey = value;
      headerProtocol ??= "gemini";
    } else if (name === "anthropic-version") {
      headerProtocol ??= "anthropic";
    }
  };

  const applyBody = (bodyRaw: string) => {
    const trimmedBody = bodyRaw.trim();
    if (!trimmedBody.startsWith("{")) return;
    try {
      const parsed = JSON.parse(stripTrailingJsonCommas(trimmedBody)) as Record<string, unknown>;
      if (typeof parsed.model === "string") {
        appendUniqueModels(models, [parsed.model]);
      }
    } catch {
      // 忽略非 JSON 请求体，避免因占位模板导致整条解析失败
    }
  };

  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "-H" || token === "--header") {
      if (i + 1 < tokens.length) {
        applyHeader(tokens[i + 1]!);
        i += 1;
      }
      continue;
    }
    if (token.startsWith("--header=")) {
      applyHeader(token.slice("--header=".length));
      continue;
    }
    if (token.startsWith("-H") && token.length > 2) {
      applyHeader(token.slice(2));
      continue;
    }

    if (
      token === "-d" ||
      token === "--data" ||
      token === "--data-raw" ||
      token === "--data-binary" ||
      token === "--data-ascii"
    ) {
      if (i + 1 < tokens.length) {
        applyBody(tokens[i + 1]!);
        i += 1;
      }
      continue;
    }
    const dataPrefix = ["--data=", "--data-raw=", "--data-binary=", "--data-ascii="].find((p) =>
      token.startsWith(p),
    );
    if (dataPrefix) {
      applyBody(token.slice(dataPrefix.length));
      continue;
    }

    if (token === "--url") {
      if (i + 1 < tokens.length) {
        rawUrl = tokens[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (token.startsWith("--url=")) {
      rawUrl = token.slice("--url=".length);
      continue;
    }

    if (CURL_FLAGS_WITH_VALUE.has(token)) {
      i += 1;
      continue;
    }

    if (!token.startsWith("-") && /^https?:\/\//i.test(token) && !rawUrl) {
      rawUrl = token;
    }
  }

  let baseUrl: string | undefined;
  let urlProtocol: ParsedProviderProtocol | undefined;
  if (rawUrl) {
    const urlResult = normalizeProviderUrlAndInferProtocol(rawUrl, warnings);
    baseUrl = urlResult.baseUrl;
    urlProtocol = urlResult.protocol;
    if (urlResult.inferredModel) {
      appendUniqueModels(models, [urlResult.inferredModel]);
    }
    if (!apiKey && urlResult.queryKey && urlProtocol === "gemini") {
      apiKey = urlResult.queryKey;
    }
  }

  return buildProviderPasteResult("curl", {
    baseUrl,
    apiKey,
    protocol: urlProtocol ?? headerProtocol,
    models,
    warnings,
  });
}

function unquoteEnvValue(rawValue: string): string { // 解析 .env 行尾注释与单双引号包裹值
  const trimmed = rawValue.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  const inlineCommentIdx = trimmed.search(/\s+#/);
  return (inlineCommentIdx >= 0 ? trimmed.slice(0, inlineCommentIdx) : trimmed).trim();
}

function parseProviderEnv(text: string): ParsedProviderPasteResult { // 解析 .env / export 环境变量配置片段
  const warnings: string[] = [];
  const lines = text.split(/\r?\n/);

  let rawBaseUrl: string | undefined;
  let apiKey: string | undefined;
  let envProtocol: ParsedProviderProtocol | undefined;
  const models: string[] = [];
  let matchedEnvLines = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;

    matchedEnvLines += 1;
    const key = match[1]!.toUpperCase();
    const value = unquoteEnvValue(match[2]!);
    if (!value) continue;

    switch (key) {
      case "OPENAI_API_KEY":
        apiKey = value;
        envProtocol ??= "openai-chat";
        break;
      case "OPENAI_BASE_URL":
      case "OPENAI_API_BASE":
      case "OPENAI_API_BASE_URL":
        rawBaseUrl = value;
        envProtocol ??= "openai-chat";
        break;
      case "OPENAI_MODEL":
        appendUniqueModels(models, [value]);
        envProtocol ??= "openai-chat";
        break;
      case "ANTHROPIC_API_KEY":
      case "ANTHROPIC_AUTH_TOKEN":
        apiKey = value;
        envProtocol = "anthropic";
        break;
      case "ANTHROPIC_BASE_URL":
        rawBaseUrl = value;
        envProtocol = "anthropic";
        break;
      case "ANTHROPIC_MODEL":
        appendUniqueModels(models, [value]);
        envProtocol = "anthropic";
        break;
      case "GEMINI_API_KEY":
      case "GOOGLE_API_KEY":
      case "GOOGLE_GEMINI_API_KEY":
        apiKey = value;
        envProtocol = "gemini";
        break;
      case "GEMINI_BASE_URL":
      case "GOOGLE_GEMINI_BASE_URL":
        rawBaseUrl = value;
        envProtocol = "gemini";
        break;
      case "GEMINI_MODEL":
        appendUniqueModels(models, [value]);
        envProtocol = "gemini";
        break;
      case "API_KEY":
        apiKey ??= value;
        break;
      case "BASE_URL":
      case "API_BASE":
      case "API_BASE_URL":
        rawBaseUrl ??= value;
        break;
      case "MODEL":
        appendUniqueModels(models, [value]);
        break;
      case "MODELS":
        appendUniqueModels(models, value.split(","));
        break;
      default:
        break;
    }
  }

  if (matchedEnvLines === 0) {
    return { detected: false, format: "unknown", filledFields: [], warnings };
  }

  let baseUrl: string | undefined;
  let urlProtocol: ParsedProviderProtocol | undefined;
  if (rawBaseUrl) {
    const urlResult = normalizeProviderUrlAndInferProtocol(rawBaseUrl, warnings);
    baseUrl = urlResult.baseUrl;
    urlProtocol = urlResult.protocol;
    if (urlResult.inferredModel) {
      appendUniqueModels(models, [urlResult.inferredModel]);
    }
  }

  return buildProviderPasteResult("env", {
    baseUrl,
    apiKey,
    protocol: urlProtocol ?? envProtocol,
    models,
    warnings,
  });
}

function extractModelsFromUnknown(value: unknown): string[] { // 兼容字符串、逗号串、字符串数组与对象数组提取模型 ID
  const out: string[] = [];
  if (typeof value === "string") {
    appendUniqueModels(out, value.split(","));
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        appendUniqueModels(out, [item]);
      } else if (item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string") {
        appendUniqueModels(out, [(item as Record<string, unknown>).id as string]);
      }
    }
  }
  return out;
}

function parseProviderJson(text: string): ParsedProviderPasteResult { // 解析 JSON 供应商配置对象
  const warnings: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripTrailingJsonCommas(text));
  } catch {
    return { detected: false, format: "unknown", filledFields: [], warnings };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { detected: false, format: "unknown", filledFields: [], warnings };
  }

  const obj = parsed as Record<string, unknown>;
  const rawBaseUrl = [obj.baseUrl, obj.base_url, obj.apiBase, obj.api_base, obj.apiUrl, obj.api_url, obj.endpoint, obj.url].find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  const apiKey = [obj.apiKey, obj.api_key, obj.token, obj.authToken, obj.auth_token, obj.key].find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  )?.trim();

  const explicitProtocol =
    normalizeProtocolString(obj.protocol) ??
    normalizeProtocolString(obj.wireProtocol) ??
    normalizeProtocolString(obj.wire_protocol) ??
    normalizeProtocolString(obj.type);

  const models: string[] = [];
  appendUniqueModels(models, extractModelsFromUnknown(obj.model));
  appendUniqueModels(models, extractModelsFromUnknown(obj.defaultModel));
  appendUniqueModels(models, extractModelsFromUnknown(obj.default_model));
  appendUniqueModels(models, extractModelsFromUnknown(obj.models));

  let baseUrl: string | undefined;
  let urlProtocol: ParsedProviderProtocol | undefined;
  if (rawBaseUrl) {
    const urlResult = normalizeProviderUrlAndInferProtocol(rawBaseUrl, warnings);
    baseUrl = urlResult.baseUrl;
    urlProtocol = urlResult.protocol;
    if (urlResult.inferredModel) {
      appendUniqueModels(models, [urlResult.inferredModel]);
    }
  }

  return buildProviderPasteResult("json", {
    baseUrl,
    apiKey,
    protocol: explicitProtocol ?? urlProtocol,
    models,
    warnings,
  });
}

/**
 * 供应商智能粘贴统一入口：依次探测 cURL、JSON 对象、.env 环境变量三类格式，
 * 全部走 URL 安全校验（自动剥离 ?query 与 #fragment 并记录告警）。
 */
export function parseProviderPaste(raw: string): ParsedProviderPasteResult {
  const cleaned = unwrapMarkdownCodeFence(raw);
  if (!cleaned) {
    return { detected: false, format: "unknown", filledFields: [], warnings: [] };
  }

  if (/^(?:\$\s+)?curl(?:\s|$)/i.test(cleaned)) {
    return parseProviderCurl(cleaned);
  }

  if (cleaned.startsWith("{")) {
    const jsonResult = parseProviderJson(cleaned);
    if (jsonResult.detected) {
      return jsonResult;
    }
  }

  const envResult = parseProviderEnv(cleaned);
  if (envResult.detected) {
    return envResult;
  }

  return { detected: false, format: "unknown", filledFields: [], warnings: [] };
}

export type ParsedMcpTransport = "stdio" | "http" | "sse"; // MCP 传输模式枚举

export interface ParsedMcpSecretEntry { // 单条 env/header 键值对及建议入保险库标记
  readonly key: string; // 键名
  readonly value: string; // 原始值
  readonly suggestVault: boolean; // 是否疑似敏感凭据（建议默认勾选「入保险库」）
}

export interface ParsedMcpDraftItem { // 单条解析后的 MCP 草稿配置
  readonly id: string; // 服务唯一标识
  readonly name: string; // 服务展示名称
  readonly transport: ParsedMcpTransport; // 自动识别的传输类型
  readonly command?: string; // stdio 可执行命令
  readonly args: string[]; // stdio 参数数组
  readonly cwd?: string; // stdio 工作目录
  readonly url?: string; // http/sse 远程端点 URL
  readonly env: Record<string, string>; // 完整环境变量键值表
  readonly headers: Record<string, string>; // 完整请求头键值表
  readonly envEntries: ParsedMcpSecretEntry[]; // 带标密建议的 env 列表
  readonly headerEntries: ParsedMcpSecretEntry[]; // 带标密建议的 headers 列表
  readonly sensitiveEnvKeys: string[]; // 疑似敏感 env 键名列表
  readonly sensitiveHeaderKeys: string[]; // 疑似敏感 header 键名列表
  readonly enabled: boolean; // 是否启用（默认 true）
}

export interface ParsedMcpJsonResult { // MCP JSON 粘贴解析结果
  readonly ok: boolean; // 是否至少解析出 1 条合法 MCP 配置
  readonly items: ParsedMcpDraftItem[]; // 解析后的 MCP 草稿列表
  readonly warnings: string[]; // 容错或局部跳过告警
  readonly error?: string; // 失败时的显性中文错误说明
}

const SENSITIVE_KEY_PATTERN = /(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|BEARER)/i; // 疑似敏感键名匹配规则

function isSensitiveKeyName(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

function extractStringRecord(raw: unknown): Record<string, string> { // 将 JSON 对象转为纯字符串 Record
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return out;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === "string" ? v : String(v);
  }
  return out;
}

function buildSecretEntries(record: Record<string, string>): {
  entries: ParsedMcpSecretEntry[];
  sensitiveKeys: string[];
} {
  const entries: ParsedMcpSecretEntry[] = [];
  const sensitiveKeys: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    const suggestVault = isSensitiveKeyName(key);
    entries.push({ key, value, suggestVault });
    if (suggestVault) {
      sensitiveKeys.push(key);
    }
  }
  return { entries, sensitiveKeys };
}

function resolveMcpTransport(
  rawTransport: unknown,
  command: string | undefined,
  url: string | undefined,
): ParsedMcpTransport | null { // 识别显式或隐式 MCP 传输类型
  if (typeof rawTransport === "string" && rawTransport.trim().length > 0) {
    const normalized = rawTransport.trim().toLowerCase().replace(/_/g, "-");
    if (normalized === "stdio") return "stdio";
    if (normalized === "sse") return "sse";
    if (normalized === "http" || normalized === "streamable-http" || normalized === "streamablehttp") {
      return "http";
    }
  }
  if (command) return "stdio";
  if (url) {
    try {
      const parsed = new URL(url);
      return /(?:^|\/)sse(?:\/|$)/i.test(parsed.pathname) ? "sse" : "http";
    } catch {
      return /\/sse(?:\?|$)/i.test(url) ? "sse" : "http";
    }
  }
  return null;
}

function normalizeSingleMcpEntry(
  fallbackId: string,
  rawObj: unknown,
  warnings: string[],
): ParsedMcpDraftItem | null { // 归一化单条 MCP 对象并标注敏感键
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    warnings.push(`跳过无效条目「${fallbackId}」：配置必须是 JSON 对象`);
    return null;
  }

  const obj = rawObj as Record<string, unknown>;
  const id =
    typeof obj.id === "string" && obj.id.trim().length > 0
      ? obj.id.trim()
      : fallbackId.trim() || (typeof obj.name === "string" ? obj.name.trim() : "") || "mcp-server";
  const name = typeof obj.name === "string" && obj.name.trim().length > 0 ? obj.name.trim() : id;

  const command = typeof obj.command === "string" && obj.command.trim().length > 0 ? obj.command.trim() : undefined;
  const rawUrlCandidate =
    typeof obj.url === "string" && obj.url.trim().length > 0
      ? obj.url.trim()
      : typeof obj.serverUrl === "string" && obj.serverUrl.trim().length > 0
        ? obj.serverUrl.trim()
        : undefined;

  const transport = resolveMcpTransport(obj.transport ?? obj.type, command, rawUrlCandidate);
  if (!transport) {
    warnings.push(`跳过条目「${id}」：缺少 command 或 url 字段，无法判定传输类型`);
    return null;
  }

  if (transport === "stdio" && !command) {
    warnings.push(`跳过条目「${id}」：stdio 类型缺少 command 字段`);
    return null;
  }
  if ((transport === "http" || transport === "sse") && !rawUrlCandidate) {
    warnings.push(`跳过条目「${id}」：${transport} 类型缺少 url 字段`);
    return null;
  }

  let args: string[] = [];
  if (Array.isArray(obj.args)) {
    args = obj.args.map((item) => (typeof item === "string" ? item : String(item)));
  } else if (typeof obj.args === "string" && obj.args.trim().length > 0) {
    const parsedArgs = parsePosixArgs(obj.args);
    if (parsedArgs.unclosedQuote) {
      warnings.push(`条目「${id}」的 args 字符串存在未闭合引号（${parsedArgs.unclosedQuote}）`);
    } else {
      args = parsedArgs.args;
      warnings.push(`条目「${id}」的 args 为字符串格式，已按 POSIX 规则自动拆分为数组`);
    }
  }

  const cwd = typeof obj.cwd === "string" && obj.cwd.trim().length > 0 ? obj.cwd.trim() : undefined;
  const env = extractStringRecord(obj.env);
  const headers = extractStringRecord(obj.headers);
  const envMeta = buildSecretEntries(env);
  const headerMeta = buildSecretEntries(headers);

  let enabled = true;
  if (typeof obj.enabled === "boolean") {
    enabled = obj.enabled;
  } else if (typeof obj.disabled === "boolean") {
    enabled = !obj.disabled;
  }

  return {
    id,
    name,
    transport,
    ...(command ? { command } : {}),
    args,
    ...(cwd ? { cwd } : {}),
    ...(rawUrlCandidate ? { url: rawUrlCandidate } : {}),
    env,
    headers,
    envEntries: envMeta.entries,
    headerEntries: headerMeta.entries,
    sensitiveEnvKeys: envMeta.sensitiveKeys,
    sensitiveHeaderKeys: headerMeta.sensitiveKeys,
    enabled,
  };
}

/**
 * 解析粘贴的 MCP JSON 配置：
 * - 兼容 `{ mcpServers: { [id]: ... } }`、`{ servers: { [id]: ... } }` 与单条配置对象
 * - 容忍 Markdown 代码块围栏与尾逗号
 * - 自动标出疑似敏感 env/headers 键建议勾选「入保险库」
 */
export function parseMcpJsonPaste(raw: string): ParsedMcpJsonResult {
  const unwrapped = unwrapMarkdownCodeFence(raw);
  if (!unwrapped) {
    return {
      ok: false,
      items: [],
      warnings: [],
      error: "粘贴内容为空，请粘贴 mcpServers 或单条 MCP JSON 配置",
    };
  }

  const withoutTrailingCommas = stripTrailingJsonCommas(unwrapped);
  let parsed: unknown;
  try {
    parsed = JSON.parse(withoutTrailingCommas);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "语法无效";
    return {
      ok: false,
      items: [],
      warnings: [],
      error: `JSON 解析失败：${detail}`,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      items: [],
      warnings: [],
      error: "MCP 配置顶层必须是 JSON 对象",
    };
  }

  const warnings: string[] = [];
  if (withoutTrailingCommas !== unwrapped) {
    warnings.push("已自动容错清理 JSON 尾逗号");
  }

  const root = parsed as Record<string, unknown>;
  const mapSource =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : root.servers && typeof root.servers === "object" && !Array.isArray(root.servers)
        ? (root.servers as Record<string, unknown>)
        : null;

  const items: ParsedMcpDraftItem[] = [];
  if (mapSource) {
    for (const [serverId, serverConfig] of Object.entries(mapSource)) {
      const normalized = normalizeSingleMcpEntry(serverId, serverConfig, warnings);
      if (normalized) {
        items.push(normalized);
      }
    }
  } else {
    const single = normalizeSingleMcpEntry(
      typeof root.id === "string" ? root.id : typeof root.name === "string" ? root.name : "custom-mcp",
      root,
      warnings,
    );
    if (single) {
      items.push(single);
    }
  }

  if (items.length === 0) {
    return {
      ok: false,
      items: [],
      warnings,
      error: "未识别到有效的 MCP 服务配置（请检查 command 或 url 字段）",
    };
  }

  return {
    ok: true,
    items,
    warnings,
  };
}

export type GenericAgentPreset = "cursor" | "windsurf" | "cline" | "zed" | "custom"; // 通用 Agent 预设枚举
export type GenericAgentProtocol = "openai" | "anthropic" | "gemini"; // 通用 Agent 协议枚举

export interface GenerateGenericAgentSnippetInput { // 通用 Agent 脱敏配置生成器入参（严禁接收明文密钥）
  readonly agentPreset: GenericAgentPreset; // 目标 Agent 预设
  readonly protocol: GenericAgentProtocol; // 对接协议
  readonly gatewayBaseUrl: string; // PCC 本地网关地址
  readonly modelAlias?: string; // 可选路由模型别名
  readonly mcpEndpointUrl?: string; // 可选 PCC MCP 聚合端点地址
}

export interface GenericAgentSnippetResult { // 通用 Agent 脱敏配置片段输出
  readonly agentPreset: GenericAgentPreset; // 目标预设
  readonly presetLabel: string; // 预设中文/规范名称
  readonly protocol: GenericAgentProtocol; // 协议标识
  readonly tokenPlaceholder: typeof PCC_LOCAL_TOKEN_PLACEHOLDER; // 恒为 ${PCC_LOCAL_TOKEN}
  readonly sanitizedGatewayBaseUrl: string; // 已剥离凭据/query/fragment 的网关地址
  readonly sanitizedMcpEndpointUrl?: string; // 已剥离凭据/query/fragment 的 MCP 地址
  readonly envSnippet: string; // 可直接复制的脱敏 .env 片段
  readonly jsonSnippet: string; // 可直接复制的脱敏 JSON 配置片段
  readonly instructions: string[]; // 分步接入说明
  readonly warnings: string[]; // URL 清洗等安全告警
}

const PRESET_LABELS: Readonly<Record<GenericAgentPreset, string>> = {
  cursor: "Cursor",
  windsurf: "Windsurf",
  cline: "Cline",
  zed: "Zed",
  custom: "自定义 Agent / CLI",
};

function buildProtocolEnvLines(
  protocol: GenericAgentProtocol,
  gatewayBaseUrl: string,
  modelAlias: string | undefined,
  mcpEndpointUrl: string | undefined,
): string[] { // 生成按协议对齐且 100% 脱敏的 .env 配置行
  const lines: string[] = [
    "# 请先在终端设置本地网关占位令牌：export PCC_LOCAL_TOKEN=\"<你的本地网关令牌>\"",
  ];

  if (protocol === "openai") {
    lines.push(`OPENAI_BASE_URL=${gatewayBaseUrl}`);
    lines.push(`OPENAI_API_KEY=${PCC_LOCAL_TOKEN_PLACEHOLDER}`);
    if (modelAlias) {
      lines.push(`OPENAI_MODEL=${modelAlias}`);
    }
  } else if (protocol === "anthropic") {
    lines.push(`ANTHROPIC_BASE_URL=${gatewayBaseUrl}`);
    lines.push(`ANTHROPIC_AUTH_TOKEN=${PCC_LOCAL_TOKEN_PLACEHOLDER}`);
    lines.push(`ANTHROPIC_API_KEY=${PCC_LOCAL_TOKEN_PLACEHOLDER}`);
    if (modelAlias) {
      lines.push(`ANTHROPIC_MODEL=${modelAlias}`);
    }
  } else {
    lines.push(`GOOGLE_GEMINI_BASE_URL=${gatewayBaseUrl}`);
    lines.push(`GEMINI_API_KEY=${PCC_LOCAL_TOKEN_PLACEHOLDER}`);
    if (modelAlias) {
      lines.push(`GEMINI_MODEL=${modelAlias}`);
    }
  }

  if (mcpEndpointUrl) {
    lines.push(`PCC_MCP_ENDPOINT=${mcpEndpointUrl}`);
  }
  return lines;
}

function buildPresetJsonConfig(
  preset: GenericAgentPreset,
  protocol: GenericAgentProtocol,
  gatewayBaseUrl: string,
  modelAlias: string | undefined,
  mcpEndpointUrl: string | undefined,
): Record<string, unknown> { // 按 5 种预设 × 3 种协议生成脱敏 JSON 配置对象
  const model = modelAlias ?? (protocol === "anthropic" ? "claude-sonnet" : protocol === "gemini" ? "gemini-pro" : "default-model");
  const mcpBlock = mcpEndpointUrl
    ? {
        "paseo-control-center": {
          url: mcpEndpointUrl,
          headers: {
            Authorization: `Bearer ${PCC_LOCAL_TOKEN_PLACEHOLDER}`,
          },
        },
      }
    : undefined;

  switch (preset) {
    case "cursor":
      return {
        ...(protocol === "openai"
          ? {
              "cursor.openaiBaseUrl": gatewayBaseUrl,
              "cursor.openaiApiKey": PCC_LOCAL_TOKEN_PLACEHOLDER,
            }
          : {
              "cursor.provider": protocol,
              "cursor.baseUrl": gatewayBaseUrl,
              "cursor.apiKey": PCC_LOCAL_TOKEN_PLACEHOLDER,
            }),
        "cursor.defaultModel": model,
        ...(mcpBlock ? { mcpServers: mcpBlock } : {}),
      };

    case "windsurf":
      return {
        windsurf: {
          provider: protocol,
          baseUrl: gatewayBaseUrl,
          apiKey: PCC_LOCAL_TOKEN_PLACEHOLDER,
          model,
        },
        ...(mcpBlock ? { mcpServers: mcpBlock } : {}),
      };

    case "cline":
      return {
        apiProvider: protocol === "openai" ? "openai-compatible" : protocol,
        baseUrl: gatewayBaseUrl,
        apiKey: PCC_LOCAL_TOKEN_PLACEHOLDER,
        modelId: model,
        ...(mcpBlock ? { mcpServers: mcpBlock } : {}),
      };

    case "zed": {
      const zedProviderKey = protocol === "gemini" ? "google" : protocol;
      return {
        language_models: {
          [zedProviderKey]: {
            api_url: gatewayBaseUrl,
            api_key: PCC_LOCAL_TOKEN_PLACEHOLDER,
            available_models: [{ name: model }],
          },
        },
        ...(mcpEndpointUrl
          ? {
              context_servers: {
                "paseo-control-center": {
                  url: mcpEndpointUrl,
                  headers: {
                    Authorization: `Bearer ${PCC_LOCAL_TOKEN_PLACEHOLDER}`,
                  },
                },
              },
            }
          : {}),
      };
    }

    default:
      return {
        provider: {
          protocol,
          baseUrl: gatewayBaseUrl,
          apiKey: PCC_LOCAL_TOKEN_PLACEHOLDER,
          model,
        },
        ...(mcpBlock ? { mcpServers: mcpBlock } : {}),
      };
  }
}

function buildPresetInstructions(
  preset: GenericAgentPreset,
  protocol: GenericAgentProtocol,
  hasMcp: boolean,
): string[] { // 生成面向用户的安全分步指引
  const baseSteps: Record<GenericAgentPreset, string[]> = {
    cursor: [
      `打开 Cursor Settings → Models，启用自定义 ${protocol.toUpperCase()} Base URL 并填入上方脱敏地址。`,
      `在 API Key 栏填写环境变量占位 ${PCC_LOCAL_TOKEN_PLACEHOLDER}（或从 PCC 诊断面板手动复制本地网关令牌）。`,
    ],
    windsurf: [
      `打开 Windsurf 设置，将自定义模型端点切换为 ${protocol.toUpperCase()} 兼容模式并粘贴 JSON 配置。`,
      `在启动环境注入 ${PCC_LOCAL_TOKEN_PLACEHOLDER} 后重启 Windsurf 生效。`,
    ],
    cline: [
      `打开 VS Code Cline 扩展设置，选择对应协议并填入上方 Base URL 与模型别名。`,
      `使用 ${PCC_LOCAL_TOKEN_PLACEHOLDER} 替换真实密钥后保存并测试对话。`,
    ],
    zed: [
      `打开 Zed settings.json，将上方 language_models 片段合并至配置中。`,
      `在 shell 环境变量中导出 ${PCC_LOCAL_TOKEN_PLACEHOLDER} 后重新加载 Zed。`,
    ],
    custom: [
      `将上方 .env 片段写入目标 CLI / Agent 的环境变量文件或合并 JSON 配置。`,
      `确保运行环境已注入 ${PCC_LOCAL_TOKEN_PLACEHOLDER}，严禁将真实令牌提交至 Git 仓库。`,
    ],
  };

  const steps = [...baseSteps[preset]];
  if (hasMcp) {
    steps.push("如需复用 PCC 聚合 MCP 工具，请同步复制配置中的 MCP 端点段并重连工具列表。");
  }
  return steps;
}

/**
 * 通用 Agent 脱敏接入配置生成器：
 * - 严禁接收或输出任何明文 API Key / Vault Token，全部写死 ${PCC_LOCAL_TOKEN}
 * - 强制剥离输入 gatewayBaseUrl 与 mcpEndpointUrl 中可能误带入的 userinfo、?query 与 #fragment
 */
export function generateGenericAgentSnippet(
  input: GenerateGenericAgentSnippetInput,
): GenericAgentSnippetResult {
  const warnings: string[] = [];

  const gatewaySanitized = sanitizeHttpUrl(input.gatewayBaseUrl, warnings, "网关地址安全校验");
  if (!gatewaySanitized) {
    throw new Error("gatewayBaseUrl 必须是有效的 http:// 或 https:// 地址");
  }

  let sanitizedMcpEndpointUrl: string | undefined;
  if (input.mcpEndpointUrl !== undefined && input.mcpEndpointUrl.trim().length > 0) {
    const mcpSanitized = sanitizeHttpUrl(input.mcpEndpointUrl, warnings, "MCP 端点安全校验");
    if (!mcpSanitized) {
      throw new Error("mcpEndpointUrl 必须是有效的 http:// 或 https:// 地址");
    }
    sanitizedMcpEndpointUrl = mcpSanitized.cleanUrl;
  }

  const trimmedModel = input.modelAlias?.trim() || undefined;
  const envSnippet = buildProtocolEnvLines(
    input.protocol,
    gatewaySanitized.cleanUrl,
    trimmedModel,
    sanitizedMcpEndpointUrl,
  ).join("\n");

  const jsonObject = buildPresetJsonConfig(
    input.agentPreset,
    input.protocol,
    gatewaySanitized.cleanUrl,
    trimmedModel,
    sanitizedMcpEndpointUrl,
  );
  const jsonSnippet = JSON.stringify(jsonObject, null, 2);

  return {
    agentPreset: input.agentPreset,
    presetLabel: PRESET_LABELS[input.agentPreset],
    protocol: input.protocol,
    tokenPlaceholder: PCC_LOCAL_TOKEN_PLACEHOLDER,
    sanitizedGatewayBaseUrl: gatewaySanitized.cleanUrl,
    ...(sanitizedMcpEndpointUrl ? { sanitizedMcpEndpointUrl } : {}),
    envSnippet,
    jsonSnippet,
    instructions: buildPresetInstructions(input.agentPreset, input.protocol, Boolean(sanitizedMcpEndpointUrl)),
    warnings,
  };
}
