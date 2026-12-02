import { resolveMcpServerCredentials } from "../mcp/credentials"; // 扫描和建连共用环境引用解析规则
import { hasInlineMcpCredentials } from "../mcp/inline-credentials"; // 导入前拒绝 URL 与命令行内嵌凭据
import crypto from "node:crypto"; // 引入 SHA-256 用于计算规范配置语义摘要与漂移摘要
import fs from "node:fs/promises"; // 仅引入只读文件读取 API，严禁修改任何源配置文件
import path from "node:path"; // 引入路径工具提取目录与安全命令 basename
import { parse as parseToml } from "smol-toml"; // 复用 smol-toml 只读解析 Codex config.toml
import { isMagpieUrl, isPccLocalUrl } from "../../../shared/magpie-detect"; // 复用网关自引用端点判定纯函数
import type { ImportSourceId } from "../../../shared/rpc"; // 引入来源枚举类型
import { isEnvPlaceholderValue } from "../../core/redactor"; // 复用环境变量占位符识别函数
import { resolveAgyServerUrl } from "../../core/adapters/agy"; // 复用 AGY url / serverUrl 兼容解析器
import { isSensitiveKeyValue } from "../mcp/magpie-importer"; // 复用敏感 env/header 判定规则
import type { McpTransportKind } from "../mcp/types"; // 引入 MCP 传输协议类型
import type { ImportReaderContext, ParsedMcpImportCandidate, SourceReader, SourceReadResult } from "./types"; // 引入导入器接口

// 改动原因：实现 6 个外部/本机 MCP 来源的严格只读读取与安全校验；业务背景：支持 Claude Code、Codex、OpenCode (V1/V2/JSONC)、Pi、Antigravity (url/serverUrl) 与 Magpie library.json，拒绝 userinfo URL 与网关自引用，识别未解析凭据，且解析失败绝不透传原文（TC-QI-03/05/06/09）；影响范围：server/modules/imports/

export function normalizeMcpKey(raw: string): string { // 规范化 MCP 判重键（去首尾空白 + 小写）
  return raw.trim().toLowerCase(); // 对齐 03 CONTRACT2 键规范化规则
}

export function stripJsonCommentsAndTrailingCommas(raw: string): string { // 安全剥离 JSONC 行内/块级注释与尾逗号（不破坏字符串内部 //）
  let out = ""; // 累积合法 JSON 字符
  let i = 0; // 当前扫描游标
  let inString = false; // 是否处于双引号字符串字面量内
  let escaped = false; // 前一字符是否为反斜杠转义符

  while (i < raw.length) { // 线性扫描字符流保留字符串原貌
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inString) { // 字符串字面量内原样保留（含 http:// 与注释样文本）
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === "\"") { // 进入字符串字面量
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") { // 跳过 // 单行注释至换行前
      i += 2;
      while (i < raw.length && raw[i] !== "\n" && raw[i] !== "\r") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") { // 跳过 /* ... */ 多行注释
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch; // 保留正常 JSON 语法字符
    i += 1;
  }

  // 二次扫描移除对象/数组末尾允许的尾逗号（依然保护字符串内部逗号）
  let cleaned = ""; // 存储去尾逗号结果
  inString = false;
  escaped = false;
  for (let idx = 0; idx < out.length; idx += 1) {
    const ch = out[idx]!;
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") { // 若逗号后仅隔空白紧跟 } 或 ] 则剔除
      let look = idx + 1;
      while (look < out.length && /\s/.test(out[look]!)) {
        look += 1;
      }
      if (out[look] === "}" || out[look] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned; // 返回可供 JSON.parse 解析的纯 JSON 文本
}

function sha256Json(payload: unknown): string { // 确定性计算结构化对象 SHA-256 摘要
  return crypto.createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

function sortedPairs(record?: Record<string, string>): Array<[string, string]> { // 按键名升序归一化字符串键值表
  if (!record) return [];
  return Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
}

export function computeMcpCanonicalHash(params: { // 计算 MCP 语义等价指纹（忽略运行态 enabled/revision 等字段）
  transport: McpTransportKind | "unknown";
  command?: string;
  args?: readonly string[];
  cwd?: string;
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}): string {
  return sha256Json({
    transport: params.transport,
    command: params.command ?? "",
    args: params.args ?? [],
    cwd: params.cwd ?? "",
    url: params.url ?? "",
    env: sortedPairs(params.env),
    headers: sortedPairs(params.headers),
  });
}

function extractStringMap(raw: unknown): Record<string, string> | undefined { // 安全提取纯字符串键值对象
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function detectSecrets(envMap?: Record<string, string>, headerMap?: Record<string, string>): boolean { // 判断是否包含需隔离存入 SecretsVault 的敏感键或值
  for (const map of [envMap, headerMap]) {
    if (!map) continue;
    for (const [k, v] of Object.entries(map)) {
      if (isSensitiveKeyValue(k, v) && !isEnvPlaceholderValue(v)) return true;
    }
  }
  return false;
}

function buildSafeEndpointHint(transport: McpTransportKind | "unknown", command?: string, url?: string): string | undefined { // 构造严格脱敏的预览摘要（绝不含 args/query/userinfo）
  if (transport === "stdio") {
    const cleanCmd = command?.trim();
    if (!cleanCmd) return undefined;
    return `stdio · ${path.basename(cleanCmd)}`; // 仅暴露可执行文件基名，绝不暴露 args
  }
  if ((transport === "http" || transport === "sse") && url) {
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) {
        return `${parsed.protocol}//****@${parsed.host}${parsed.pathname}`; // 掩码 userinfo 避免回传
      }
      return `${parsed.origin}${parsed.pathname}`; // 剥离 query 与 hash，杜绝 URL 敏感查询参数泄露
    } catch {
      return undefined;
    }
  }
  return undefined;
}

interface RawMcpEntryInput { // 各来源解析器规整后的中间 MCP 输入结构
  readonly index: number;
  readonly rawId: string;
  readonly rawName: string;
  readonly explicitTransport?: string;
  readonly command?: string;
  readonly args?: string[];
  readonly cwd?: string;
  readonly url?: string;
  readonly env?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly sourceDisabled: boolean;
  readonly invalidReason?: string;
}

function finalizeMcpCandidate(
  sourceId: ImportSourceId,
  input: RawMcpEntryInput,
  ctx: ImportReaderContext,
): ParsedMcpImportCandidate { // 统一完成传输推断、安全校验、脱敏名称与摘要计算
  const trimmedId = input.rawId.trim() || input.rawName.trim() || `invalid-${input.index}`;
  const trimmedName = input.rawName.trim() || trimmedId;
  const normalizedKey = normalizeMcpKey(trimmedId);
  const safeName = ctx.redactor.redactString(trimmedName);

  let transport: McpTransportKind | "unknown" = "unknown";
  let unsupportedReason = input.invalidReason;
  const explicit = (input.explicitTransport ?? "").trim().toLowerCase();

  if (!unsupportedReason) {
    if (explicit === "stdio" || explicit === "local" || (!explicit && input.command)) {
      transport = "stdio";
      if (!input.command || !input.command.trim()) {
        unsupportedReason = "stdio 类型缺少可执行 command";
      }
    } else if (
      explicit === "http" ||
      explicit === "streamable-http" ||
      explicit === "remote" ||
      (!explicit && input.url)
    ) {
      transport = "http";
    } else if (explicit === "sse") {
      transport = "sse";
    } else {
      unsupportedReason = explicit ? "不支持的 MCP 传输类型" : "无法判定 MCP 传输类型"; // 不回显未知传输的源文本
    }
  }

  let validatedUrl = input.url?.trim();
  if (!unsupportedReason && (transport === "http" || transport === "sse")) {
    if (!validatedUrl) {
      unsupportedReason = `${transport} 类型缺少 URL`;
    } else {
      try {
        const parsed = new URL(validatedUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          unsupportedReason = "仅支持 HTTP(S) 协议的远程 MCP 端点";
        } else if (parsed.username || parsed.password) {
          unsupportedReason = "URL 包含明文 userinfo 凭据，出于安全策略拒绝持久化";
        } else if (isMagpieUrl(validatedUrl) || isPccLocalUrl(validatedUrl, ctx.activePort)) {
          unsupportedReason = "指向本机网关端口（自引用），无需重复导入";
        }
      } catch {
        unsupportedReason = "URL 格式不合法";
      }
    }
  }

  if (!unsupportedReason && hasInlineMcpCredentials(validatedUrl, input.args, input.command)) { // 预览同时拒绝 URL 与 shell 命令体内嵌凭据
    unsupportedReason = "URL 或命令参数含内联凭据，请改用环境变量或请求头"; // 固定提示不包含来源值
  }

  const cleanCommand = input.command?.trim();
  const cleanArgs = input.args ? [...input.args] : undefined;
  const cleanCwd = input.cwd?.trim() || undefined;
  const cleanUrl = transport === "http" || transport === "sse" ? validatedUrl : undefined;
  const needsCredentials =
    !unsupportedReason &&
    resolveMcpServerCredentials(input, { get: () => undefined }, ctx.env).missing.length > 0; // 扫描不读取 Vault，只检测源中的环境引用
  const hasSecrets = detectSecrets(input.env, input.headers);

  const canonicalHash = computeMcpCanonicalHash({
    transport,
    command: cleanCommand,
    args: cleanArgs,
    cwd: cleanCwd,
    url: cleanUrl,
    env: input.env,
    headers: input.headers,
  });

  const itemDigest = sha256Json({
    sourceId,
    kind: "mcp",
    normalizedKey,
    serverId: trimmedId,
    transport,
    canonicalHash,
    sourceDisabled: input.sourceDisabled,
    needsCredentials,
    unsupportedReason: unsupportedReason ?? "",
  });

  return {
    itemId: `${sourceId}:mcp:${input.index}:${normalizedKey}`, // 索引+规范键确保同源重名也可独立寻址
    sourceId,
    kind: "mcp",
    safeName,
    serverId: trimmedId,
    normalizedKey,
    transport,
    ...(cleanCommand ? { command: cleanCommand } : {}),
    ...(cleanArgs ? { args: cleanArgs } : {}),
    ...(cleanCwd ? { cwd: cleanCwd } : {}),
    ...(cleanUrl ? { url: cleanUrl } : {}),
    ...(input.env ? { env: input.env } : {}),
    ...(input.headers ? { headers: input.headers } : {}),
    endpointHint: unsupportedReason ? undefined : buildSafeEndpointHint(transport, cleanCommand, cleanUrl), // 拒绝项不展示可能含敏感信息的地址
    sourceDisabled: input.sourceDisabled,
    hasSecrets,
    needsCredentials,
    ...(unsupportedReason ? { unsupportedReason } : {}),
    canonicalHash,
    itemDigest,
  };
}

export async function readTextFileSafe( // MCP 与 Provider 共用只读文件入口
  filePath: string, // 由各来源提供固定配置路径
): Promise< // 保持原有三态结果
  | { kind: "ok"; text: string }
  | { kind: "missing" }
  | { kind: "error"; errorMessage: string }
> { // 严格只读读取文本文件，不泄漏系统/文件敏感内容
  try {
    const text = await fs.readFile(filePath, "utf8");
    return { kind: "ok", text };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    return { kind: "error", errorMessage: "读取配置文件失败，请检查文件权限" };
  }
}

export function parseJsonObjectStrict(rawText: string, jsonc: boolean): Record<string, unknown> | null { // 解析顶层 JSON/JSONC 对象（失败返回 null，不透传报错细节）
  try {
    const targetText = jsonc ? stripJsonCommentsAndTrailingCommas(rawText) : rawText;
    const parsed = JSON.parse(targetText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseStandardMcpRecordMap(
  sourceId: ImportSourceId,
  rawMap: unknown,
  ctx: ImportReaderContext,
  options?: { allowAgyServerUrl?: boolean },
): ParsedMcpImportCandidate[] { // 共用解析标准 Record<string, McpConfig> 字典（覆盖 Claude / Pi / AGY）
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return [];
  const out: ParsedMcpImportCandidate[] = [];
  const entries = Object.entries(rawMap as Record<string, unknown>);

  for (let idx = 0; idx < entries.length; idx += 1) {
    const [key, val] = entries[idx]!;
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      out.push(
        finalizeMcpCandidate(
          sourceId,
          { index: idx, rawId: key, rawName: key, sourceDisabled: false, invalidReason: "MCP 条目结构不合法" },
          ctx,
        ),
      );
      continue;
    }

    const rec = val as Record<string, unknown>;
    const agyUrl = options?.allowAgyServerUrl ? resolveAgyServerUrl(rec)?.url : undefined;
    const url = agyUrl ?? (typeof rec.url === "string" ? rec.url : undefined);
    const command = typeof rec.command === "string" ? rec.command : undefined;
    const args = Array.isArray(rec.args) ? rec.args.filter((v): v is string => typeof v === "string") : undefined;
    const cwd = typeof rec.cwd === "string" ? rec.cwd : undefined;
    const env = extractStringMap(rec.env);
    const headers = extractStringMap(rec.headers);
    const explicitTransport =
      typeof rec.transport === "string"
        ? rec.transport
        : typeof rec.type === "string"
          ? rec.type
          : undefined;
    const sourceDisabled = rec.disabled === true || rec.enabled === false;
    const invalidReason = rec.args !== undefined && !Array.isArray(rec.args) ? "args 字段必须为字符串数组" : undefined;

    out.push(
      finalizeMcpCandidate(
        sourceId,
        {
          index: idx,
          rawId: key,
          rawName: key,
          explicitTransport,
          command,
          args,
          cwd,
          url,
          env,
          headers,
          sourceDisabled,
          invalidReason,
        },
        ctx,
      ),
    );
  }
  return out;
}

export const claudeMcpReader: SourceReader = { // 1. Claude Code (~/.claude.json mcpServers) 只读读取器
  sourceId: "claude",
  displayName: "Claude Code",
  kind: "mcp",
  fileDisplayHint: "~/.claude.json",
  async read(ctx): Promise<SourceReadResult> {
    const fileRes = await readTextFileSafe(ctx.paths.claudeJsonPath());
    if (fileRes.kind === "missing") return { status: "missing", candidates: [] };
    if (fileRes.kind === "error") return { status: "error", errorMessage: fileRes.errorMessage, candidates: [] };
    const doc = parseJsonObjectStrict(fileRes.text, false);
    if (!doc) return { status: "error", errorMessage: "Claude 配置文件 JSON 格式无效，已跳过该来源", candidates: [] };
    return { status: "ready", candidates: parseStandardMcpRecordMap("claude", doc.mcpServers, ctx) };
  },
};

export const codexMcpReader: SourceReader = { // 2. Codex (~/.codex/config.toml [mcp_servers.*]) 只读读取器
  sourceId: "codex",
  displayName: "Codex CLI",
  kind: "mcp",
  fileDisplayHint: "~/.codex/config.toml",
  async read(ctx): Promise<SourceReadResult> {
    const fileRes = await readTextFileSafe(ctx.paths.codexConfigPath());
    if (fileRes.kind === "missing") return { status: "missing", candidates: [] };
    if (fileRes.kind === "error") return { status: "error", errorMessage: fileRes.errorMessage, candidates: [] };
    let doc: Record<string, unknown>;
    try {
      doc = parseToml(fileRes.text) as Record<string, unknown>;
    } catch {
      return { status: "error", errorMessage: "Codex config.toml 语法无效，已跳过该来源", candidates: [] };
    }

    const rawServers = doc.mcp_servers;
    if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) {
      return { status: "ready", candidates: [] };
    }

    const candidates: ParsedMcpImportCandidate[] = [];
    const entries = Object.entries(rawServers as Record<string, unknown>);
    for (let idx = 0; idx < entries.length; idx += 1) {
      const [key, val] = entries[idx]!;
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        candidates.push(
          finalizeMcpCandidate(
            "codex",
            { index: idx, rawId: key, rawName: key, sourceDisabled: false, invalidReason: "MCP 条目结构不合法" },
            ctx,
          ),
        );
        continue;
      }
      const rec = val as Record<string, unknown>;
      const command = typeof rec.command === "string" ? rec.command : undefined;
      const args = Array.isArray(rec.args) ? rec.args.filter((v): v is string => typeof v === "string") : undefined;
      const cwd = typeof rec.cwd === "string" ? rec.cwd : undefined;
      const url = typeof rec.url === "string" ? rec.url : undefined;
      const env = extractStringMap(rec.env);
      const httpHeaders = extractStringMap(rec.http_headers) ?? extractStringMap(rec.headers);
      const envHttpHeaders = extractStringMap(rec.env_http_headers);
      const bearerEnvVar = typeof rec.bearer_token_env_var === "string" ? rec.bearer_token_env_var.trim() : "";

      let invalidEnvReference = false; // 不将格式错误的源指针当作真实凭据发出
      const envName = /^[A-Za-z_][A-Za-z0-9_]*$/; // 支持两种占位符共有的变量名语法
      const mergedHeaders: Record<string, string> = { ...(httpHeaders ?? {}) };
      if (bearerEnvVar && !mergedHeaders.Authorization) { // 直接请求头优先于环境来源
        if (envName.test(bearerEnvVar)) mergedHeaders.Authorization = `Bearer \${${bearerEnvVar}}`; // 映射为标准占位符
        else invalidEnvReference = true; // 拒绝不能在运行态解释的指针
      }
      for (const [header, raw] of Object.entries(envHttpHeaders ?? {})) { // Codex 环境请求头也映射为标准引用
        if (mergedHeaders[header]) continue; // 显式已有请求头保持原优先级
        const variable = raw.trim(); // 清理变量名分隔空白
        if (envName.test(variable)) mergedHeaders[header] = `\${${variable}}`; // 只保存合法变量名
        else invalidEnvReference = true; // 无有效指针则不能导入
      }

      candidates.push(
        finalizeMcpCandidate(
          "codex",
          {
            index: idx,
            rawId: key,
            rawName: key,
            explicitTransport: typeof rec.type === "string" ? rec.type : typeof rec.transport === "string" ? rec.transport : undefined,
            command,
            args,
            cwd,
            url,
            env,
            headers: Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined,
            ...(invalidEnvReference ? { invalidReason: "环境变量引用格式不合法" } : {}), // 固定错误提示不包含源值
            sourceDisabled: rec.enabled === false || rec.disabled === true,
          },
          ctx,
        ),
      );
    }

    return { status: "ready", candidates };
  },
};

function parseOpenCodeEntry(
  index: number,
  key: string,
  val: unknown,
  ctx: ImportReaderContext,
): ParsedMcpImportCandidate { // 解析单条 OpenCode V1/V2 MCP 条目
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    return finalizeMcpCandidate(
      "opencode",
      { index, rawId: key, rawName: key, sourceDisabled: false, invalidReason: "MCP 条目结构不合法" },
      ctx,
    );
  }
  const rec = val as Record<string, unknown>;
  const rawType = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
  let command: string | undefined;
  let args: string[] | undefined;

  if (Array.isArray(rec.command)) { // OpenCode local 格式 command: ["node", "srv.mjs"]
    const arr = rec.command.filter((v): v is string => typeof v === "string");
    command = arr[0];
    args = arr.slice(1);
  } else if (typeof rec.command === "string") {
    command = rec.command;
    args = Array.isArray(rec.args) ? rec.args.filter((v): v is string => typeof v === "string") : undefined;
  }

  const env = extractStringMap(rec.environment) ?? extractStringMap(rec.env);
  const headers = extractStringMap(rec.headers);
  const url = typeof rec.url === "string" ? rec.url : undefined;
  const explicitTransport =
    rawType === "local"
      ? "stdio"
      : rawType === "remote"
        ? typeof rec.transport === "string"
          ? rec.transport
          : "http"
        : rawType || (typeof rec.transport === "string" ? rec.transport : undefined);

  return finalizeMcpCandidate(
    "opencode",
    {
      index,
      rawId: key,
      rawName: key,
      explicitTransport,
      command,
      args,
      cwd: typeof rec.cwd === "string" ? rec.cwd : undefined,
      url,
      env,
      headers,
      sourceDisabled: rec.enabled === false || rec.disabled === true,
    },
    ctx,
  );
}

export const opencodeMcpReader: SourceReader = { // 3. OpenCode (优先 opencode.jsonc，回退 opencode.json；兼容 V1 mcp[name] 与 V2 mcp.servers[name])
  sourceId: "opencode",
  displayName: "OpenCode",
  kind: "mcp",
  fileDisplayHint: "opencode.json / .jsonc",
  async read(ctx): Promise<SourceReadResult> {
    const jsonPath = ctx.paths.opencodeConfigPath();
    const jsoncPath = path.join(path.dirname(jsonPath), "opencode.jsonc");

    // 按官方优先级：opencode.jsonc 优先于同级 opencode.json
    let chosenPath = jsonPath;
    let isJsonc = false;
    let fileRes = await readTextFileSafe(jsoncPath);
    if (fileRes.kind !== "missing") {
      chosenPath = jsoncPath;
      isJsonc = true;
    } else {
      fileRes = await readTextFileSafe(jsonPath);
    }

    if (fileRes.kind === "missing") return { status: "missing", candidates: [] };
    if (fileRes.kind === "error") return { status: "error", errorMessage: fileRes.errorMessage, candidates: [] };

    const doc = parseJsonObjectStrict(fileRes.text, isJsonc);
    if (!doc) {
      const fileLabel = path.basename(chosenPath);
      return { status: "error", errorMessage: `OpenCode ${fileLabel} 格式解析失败，已跳过该来源`, candidates: [] };
    }

    const rawMcp = doc.mcp;
    if (!rawMcp || typeof rawMcp !== "object" || Array.isArray(rawMcp)) {
      return { status: "ready", candidates: [] };
    }

    const candidates: ParsedMcpImportCandidate[] = [];
    let idx = 0;
    for (const [key, val] of Object.entries(rawMcp as Record<string, unknown>)) {
      if (key === "servers" && val && typeof val === "object" && !Array.isArray(val)) { // OpenCode V2 mcp.servers[name]
        for (const [srvKey, srvVal] of Object.entries(val as Record<string, unknown>)) {
          candidates.push(parseOpenCodeEntry(idx, srvKey, srvVal, ctx));
          idx += 1;
        }
        continue;
      }
      candidates.push(parseOpenCodeEntry(idx, key, val, ctx)); // OpenCode V1 mcp[name]
      idx += 1;
    }

    return { status: "ready", candidates };
  },
};

export const piMcpReader: SourceReader = { // 4. Pi (~/.pi/agent/mcp.json mcpServers) 只读读取器
  sourceId: "pi",
  displayName: "Pi Agent",
  kind: "mcp",
  fileDisplayHint: "~/.pi/agent/mcp.json",
  async read(ctx): Promise<SourceReadResult> {
    const fileRes = await readTextFileSafe(ctx.paths.piMcpPath());
    if (fileRes.kind === "missing") return { status: "missing", candidates: [] };
    if (fileRes.kind === "error") return { status: "error", errorMessage: fileRes.errorMessage, candidates: [] };
    const doc = parseJsonObjectStrict(fileRes.text, false);
    if (!doc) return { status: "error", errorMessage: "Pi mcp.json 格式无效，已跳过该来源", candidates: [] };
    return { status: "ready", candidates: parseStandardMcpRecordMap("pi", doc.mcpServers, ctx) };
  },
};

export const agyMcpReader: SourceReader = { // 5. Antigravity (~/.gemini/config/mcp_config.json，兼容 url 与 serverUrl) 只读读取器
  sourceId: "agy",
  displayName: "Antigravity (AGY)",
  kind: "mcp",
  fileDisplayHint: "~/.gemini/config/mcp_config.json",
  async read(ctx): Promise<SourceReadResult> {
    const fileRes = await readTextFileSafe(ctx.paths.agyMcpConfigPath());
    if (fileRes.kind === "missing") return { status: "missing", candidates: [] };
    if (fileRes.kind === "error") return { status: "error", errorMessage: fileRes.errorMessage, candidates: [] };
    const doc = parseJsonObjectStrict(fileRes.text, false);
    if (!doc) return { status: "error", errorMessage: "Antigravity mcp_config.json 格式无效，已跳过该来源", candidates: [] };
    return {
      status: "ready",
      candidates: parseStandardMcpRecordMap("agy", doc.mcpServers, ctx, { allowAgyServerUrl: true }),
    };
  },
};

export const magpieMcpReader: SourceReader = { // 6. Magpie (library.json) 只读读取器（独立于未来 QI-02 providers.json 读取）
  sourceId: "magpie",
  displayName: "Magpie",
  kind: "mcp",
  fileDisplayHint: "library.json",
  async read(ctx): Promise<SourceReadResult> {
    const libPath = path.join(ctx.paths.magpieDir(), "library.json");
    const fileRes = await readTextFileSafe(libPath);
    if (fileRes.kind === "missing") return { status: "missing", candidates: [] };
    if (fileRes.kind === "error") return { status: "error", errorMessage: fileRes.errorMessage, candidates: [] };
    const doc = parseJsonObjectStrict(fileRes.text, false);
    if (!doc) return { status: "error", errorMessage: "Magpie library.json 格式无效，已跳过该来源", candidates: [] };

    const rawList: unknown[] = Array.isArray(doc.mcp)
      ? doc.mcp
      : doc.mcp && typeof doc.mcp === "object"
        ? Object.entries(doc.mcp as Record<string, unknown>).map(([k, v]) =>
            v && typeof v === "object" ? { name: k, ...(v as Record<string, unknown>) } : v,
          )
        : [];

    const candidates: ParsedMcpImportCandidate[] = [];
    for (let idx = 0; idx < rawList.length; idx += 1) {
      const entry = rawList[idx];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        candidates.push(
          finalizeMcpCandidate(
            "magpie",
            { index: idx, rawId: `invalid-${idx}`, rawName: `invalid-${idx}`, sourceDisabled: false, invalidReason: "MCP 条目不是对象" },
            ctx,
          ),
        );
        continue;
      }
      const rec = entry as Record<string, unknown>;
      const rawName = typeof rec.name === "string" ? rec.name : "";
      const rawId =
        typeof rec.id === "string" && rec.id.trim()
          ? rec.id
          : typeof rec.serverId === "string" && rec.serverId.trim()
            ? rec.serverId
            : rawName;

      candidates.push(
        finalizeMcpCandidate(
          "magpie",
          {
            index: idx,
            rawId,
            rawName: rawName || rawId,
            explicitTransport: typeof rec.transport === "string" ? rec.transport : typeof rec.type === "string" ? rec.type : undefined,
            command: typeof rec.command === "string" ? rec.command : undefined,
            args: Array.isArray(rec.args) ? rec.args.filter((v): v is string => typeof v === "string") : undefined,
            cwd: typeof rec.cwd === "string" ? rec.cwd : undefined,
            url: typeof rec.url === "string" ? rec.url : undefined,
            env: extractStringMap(rec.env),
            headers: extractStringMap(rec.headers),
            sourceDisabled: rec.disabled === true || rec.enabled === false || rec.hidden === true,
            invalidReason: rec.args !== undefined && !Array.isArray(rec.args) ? "args 字段必须为字符串数组" : undefined,
          },
          ctx,
        ),
      );
    }

    return { status: "ready", candidates };
  },
};

export const DEFAULT_MCP_SOURCE_READERS: readonly SourceReader[] = [ // QI-01 默认挂载的 6 个 MCP 只读来源
  claudeMcpReader,
  codexMcpReader,
  opencodeMcpReader,
  piMcpReader,
  agyMcpReader,
  magpieMcpReader,
];
