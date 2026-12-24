import crypto from "node:crypto"; // 生成内部指纹与稳定条目标识
import { constants as fsConstants, type BigIntStats } from "node:fs"; // 改动原因：引入 O_RDONLY/O_NOFOLLOW 常量与 BigIntStats 类型以实现无 TOCTOU 句柄绑定校验（T01b）；影响范围：provider-readers.ts
import fs from "node:fs/promises"; // 只读源配置并管理私有 SQLite 副本
import os from "node:os"; // 使用系统临时根存放受限副本
import path from "node:path"; // 拼接固定的来源路径
import { parse as parseToml } from "smol-toml"; // 复用 Codex TOML 解析器
import { isMagpieUrl, isPccLocalUrl } from "../../../shared/magpie-detect"; // 拒绝上游指回本机网关
import type { ProviderCredentialMode, ProviderPathMode } from "../../../shared/provider-presets"; // 引入路径与鉴权模式类型
import type { ImportPreviewSkipCode, ProviderModelMetadata } from "../../../shared/rpc"; // 改动原因：引入结构化预览跳过原因枚举（T01b）；影响范围：provider-readers.ts
import { isEnvPlaceholderValue } from "../../core/redactor"; // 环境引用留给用户重新配置
import {
  containsCredentialValue,
  isolateAccountModelFields,
  normalizeSelectedModelMetadata,
  redactCredentialText,
} from "../providers/helpers/model-discovery"; // 复用 PQS-02/04B/05A 逐模型元数据归一化与全编码凭据隔离
import { resolveEffectiveCredentialMode, resolveEffectivePathMode } from "../providers/helpers/upstream-request"; // 复用有效路径与鉴权模式默认值解析
import type { ProviderProtocol } from "../providers/types"; // 限定现有网关四协议
import { parseJsonObjectStrict, readTextFileSafe } from "./mcp-readers"; // 两类读取复用 JSONC 与只读三态逻辑
import type {
  ImportCandidate,
  ImportReaderContext,
  MagpiePathCheckHookContext,
  ParsedProviderImportCandidate,
  ParsedRoutingGroupImportCandidate,
  ParsedRoutingGroupMemberCandidate,
  SourceReader,
} from "./types"; // 改动原因：引入路由组候选与 Magpie TOCTOU 测试接缝上下文类型（T01b）；影响范围：provider-readers.ts

type ConfigRecord = Record<string, unknown>; // 外部配置字段须先收窄
type ProviderFields = { // 保留解析后的映射字段供统一安全校验
  protocol?: ProviderProtocol; // 缺省表示协议无法映射
  pathMode?: ProviderPathMode; // 缺省表示沿用 legacy
  credentialMode?: ProviderCredentialMode; // 缺省表示沿用 protocol-default
  baseUrl?: unknown; // 统一校验上游地址
  apiKey?: unknown; // 仅接受可迁移的静态 Key
  models?: string[]; // 只采集显式模型
  modelMetadata?: ProviderModelMetadata[]; // 只采集来源明确提供的逐模型元数据
  sourceDisabled?: boolean; // 保留来源禁用态
  skipCode?: ImportPreviewSkipCode; // 改动原因：结构化跳过码（T01b）；影响范围：provider-readers.ts
  explicitItemId?: string; // 改动原因：允许 zcode 等使用确定性可读 itemId（T01b）；影响范围：provider-readers.ts
  extraRedactSecrets?: readonly (string | undefined)[]; // 改动原因：覆盖 OAuth token 等非静态密钥以防在名称中泄露（T01b）；影响范围：provider-readers.ts
  unsupportedReason?: string; // 报告固定文案
  revision?: unknown; // 纳入非静态鉴权字段或坏行内容以检查漂移
}; // 保持解析字段仅供服务端使用

const PROTOCOLS = { // Magpie、Codex 及兼容工具的端点名称
  chat: "openai_chat", // Chat Completions
  responses: "openai_responses", // Responses
  anthropic: "anthropic_messages", // Messages
  gemini: "gemini", // Gemini 原生协议
} as const; // 便于推导四种合法值
const COMPLETED_API_PATHS: Partial<Record<ProviderProtocol, string>> = { // 网关负责拼接实际请求路径
  openai_chat: "/chat/completions", openai_responses: "/responses", anthropic_messages: "/messages", // 兼容来源填写完整 /v1 端点
}; // Gemini 的 /v1beta 请求路径按具体模型构造
const UNSUPPORTED_AUTH = "上游依赖 OAuth、Bearer-only Anthropic 或自定义请求头，无法直接迁移"; // 统一非兼容鉴权提示

function record(raw: unknown): ConfigRecord { // 忽略无法解释为对象的非结构字段
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as ConfigRecord : {}; // 不采集陌生结构
}

function str(raw: unknown): string | undefined { // 只接受非空字符串
  return typeof raw === "string" ? raw.trim() || undefined : undefined; // 空 Key 进入待补凭据
}

function models(raw: unknown): string[] { // 兼容显式列表及按模型 ID 索引的配置
  const values = Array.isArray(raw) ? raw.map((item) => str(item) ?? str(record(item).id)) : Object.keys(record(raw)); // 列表使用 id，映射使用键
  return [...new Set(values.flatMap((value) => str(value) ?? []))]; // 去除空项与重复模型
}

function hasModelMetadataFields(entry: ProviderModelMetadata): boolean { // 仅含 id 的空记录与省略字段语义等价
  return (
    entry.displayName !== undefined ||
    entry.contextWindow !== undefined ||
    entry.maxInputTokens !== undefined ||
    entry.maxOutputTokens !== undefined ||
    entry.capabilities !== undefined
  );
}

/** 复用 PQS-02 校验规则归一化逐模型元数据，并丢弃仅含 id 的空记录以保持空与省略等价 */
export function normalizeProviderModelMetadata(
  modelIds: readonly string[],
  rawMetadata: readonly unknown[] | undefined,
): ProviderModelMetadata[] {
  return normalizeSelectedModelMetadata(modelIds, rawMetadata).filter(hasModelMetadataFields);
}

function deriveImageInputFromModalities(entries: ProviderModelMetadata[]): ProviderModelMetadata[] { // 源明确给出输入模态列表时才推导 imageInput（未给出则保持缺省）
  return entries.map((entry) => {
    const inputModalities = entry.capabilities?.inputModalities;
    if (!inputModalities || inputModalities.length === 0) return entry;
    return {
      ...entry,
      capabilities: {
        ...entry.capabilities,
        imageInput: inputModalities.includes("image"),
      },
    };
  });
}

function hash(value: unknown): string { // 摘要只在服务端用于判重与重验
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex"); // 固定长度避免返回源数据
}

function sha256Prefix(value: string, length = 16): string { // 不可逆短摘要用于生成公开条目标识，避免泄露源 loginId
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, length); // 仅输出十六进制哈希前缀
}

export function normalizeProviderKey(protocol: string, label: string): string { // 协议与不区分大小写的标签共同判重
  return `${protocol}:${label.trim().toLowerCase()}`; // 不影响展示大小写
}

export function computeProviderCanonicalHash(input: { // 同一函数服务于源候选和既有 Vault 账号
  protocol: string; // 四协议之一或未知候选
  baseUrl?: string; // 已校验的上游端点
  pathMode?: ProviderPathMode; // PQS-04B：有效路径模式（省略等同 legacy）
  credentialMode?: ProviderCredentialMode; // PQS-04B：有效鉴权模式（省略等同 protocol-default）
  apiKey?: string; // 只参与服务端摘要
  models: string[]; // 模型集合
  modelMetadata?: readonly unknown[]; // PQS-03：归一化逐模型元数据（省略与空等价）
  authType?: "api_key" | "oauth"; // OAuth 与 API Key 不可同义去重
}): string { // 忽略运行状态、模型及模态顺序
  // 改动原因：按有效 pathMode/credentialMode 判重，省略与默认等价而实际模式变化视为差异；影响范围：imports/provider-readers.ts 与 imports/service.ts
  const effectivePathMode = resolveEffectivePathMode({ pathMode: input.pathMode });
  const effectiveCredentialMode = resolveEffectiveCredentialMode({ credentialMode: input.credentialMode });
  const normalizedModels = [...new Set(input.models.map((m) => m.trim()).filter(Boolean))].sort();
  const normalizedMeta = normalizeProviderModelMetadata(normalizedModels, input.modelMetadata);
  const canonicalMeta = normalizedMeta.map((m) => [
    m.id,
    m.displayName ?? null,
    m.contextWindow ?? null,
    m.maxInputTokens ?? null,
    m.maxOutputTokens ?? null,
    m.capabilities
      ? [
          m.capabilities.imageInput ?? null,
          m.capabilities.reasoning ?? null,
          m.capabilities.toolCalling ?? null,
          m.capabilities.inputModalities ? [...m.capabilities.inputModalities].sort() : null,
          m.capabilities.outputModalities ? [...m.capabilities.outputModalities].sort() : null,
        ]
      : null,
  ]);
  return hash([
    input.protocol,
    input.baseUrl?.replace(/\/+$/, ""),
    effectivePathMode,
    effectiveCredentialMode,
    input.authType ?? "api_key",
    input.apiKey,
    normalizedModels,
    canonicalMeta,
  ]); // 保留协议、端点、有效路径/鉴权模式、凭据、模型及逐模型元数据的持久化语义差异
}

function protocolOf(value: unknown): ProviderProtocol | undefined { // 只映射有明确网关语义的值
  switch (value) { // CLI 和 CC Switch 字段可能使用不同名称
    case "openai_chat": case "chat": case "openai-completions": return "openai_chat"; // OpenAI Chat
    case "openai_responses": case "responses": case "openai-responses": return "openai_responses"; // OpenAI Responses
    case "anthropic_messages": case "anthropic": case "anthropic-messages": return "anthropic_messages"; // Anthropic Messages
    case "gemini": case "gemini_native": case "google-generative-ai": return "gemini"; // Gemini
    default: return undefined; // 拒绝推断未知线协议
  }
}

function candidate(ctx: ImportReaderContext, sourceId: SourceReader["sourceId"], id: string, rawLabel: unknown, fields: ProviderFields): ParsedProviderImportCandidate { // 将各源映射收束到同一安全边界
  const rawKey = str(fields.apiKey); // 仅接受固定文本凭据
  const isManagedPlaceholder = /^(?:oauth(?::|$)|CC_SWITCH_PROXY_MANAGED$|MAGPIE_PROXY_MANAGED$)/i.test(rawKey ?? ""); // 显式托管占位不能作为 Key 导入
  const apiKey = rawKey && !isManagedPlaceholder && !/\s/.test(rawKey) && !isEnvPlaceholderValue(rawKey) && !/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(rawKey) ? rawKey : undefined; // 环境引用不解析，鉴权头全值不作为 Key
  const allRedactSecrets = [rawKey, ...(fields.extraRedactSecrets ?? [])]; // 改动原因：同步覆盖 OAuth token 等非静态凭据变体（T01b）；影响范围：provider-readers.ts
  const redact = (value: string) => redactCredentialText(value, ctx.redactor, allRedactSecrets); // 改动原因：预览标签与端点校验需覆盖短 Key Base64 与大小写 URL 编码变体；影响范围：provider-readers.ts
  const label = redact(str(rawLabel) ?? id) || "****"; // 同一安全标签用于展示与判重（保底非空）
  const protocol = fields.protocol ?? "unknown"; // 明确显示无法映射的记录
  const normalizedKey = normalizeProviderKey(protocol, label); // 与 Providers 配置统一判重
  const rawUrl = str(fields.baseUrl); // 只接受显式地址
  let unsupportedReason = fields.unsupportedReason ?? (isManagedPlaceholder ? UNSUPPORTED_AUTH : undefined); // 首先保留源适配器的错误
  let baseUrl: string | undefined; // 仅持久化通过验证的地址
  let endpointHint: string | undefined; // 只展示经过清理的端点
  if (!unsupportedReason && protocol === "unknown") unsupportedReason = "上游协议缺失或无法映射"; // 不按 URL 猜测协议
  if (!unsupportedReason) { // 只有可映射条目需要验证端点
    try { // URL 格式错误只影响当前条目
      const url = new URL(rawUrl ?? ""); // 不猜测缺失的上游
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || redact(url.href) !== url.href) { // 拒绝不安全协议与可能内嵌鉴权的地址
        unsupportedReason = "上游必须使用无用户信息、查询参数或片段的 HTTP(S) 地址"; // 不回显 URL 原文
      } else if (isPccLocalUrl(url.href, ctx.activePort) || isMagpieUrl(url.href)) { // 复用现有回环端点识别
        unsupportedReason = "上游指向本机网关，无法直接导入"; // 防止请求循环
      } else { // 地址安全时才提供展示与存储值
        const apiPath = protocol === "unknown" ? undefined : COMPLETED_API_PATHS[protocol]; // 仅识别能够被现有网关无损重建的完整端点
        const pathname = url.pathname.replace(/\/+$/, ""); // 标准化上游路径
        url.pathname = apiPath && pathname.endsWith(`/v1${apiPath}`) ? pathname.slice(0, -apiPath.length) : pathname; // 消除完整 API 路径的重复拼接
        baseUrl = url.href.replace(/\/+$/, ""); // 兼容网关标准化基址格式
        endpointHint = redact(baseUrl); // 展示时走统一脱敏
      }
    } catch { // 解析异常不返回原始配置
      unsupportedReason = "上游地址缺失或格式不合法"; // 返回可操作的固定说明
    }
  }
  const itemId = fields.explicitItemId ?? `${sourceId}:provider:${hash(id)}`; // 改动原因：支持稳定脱敏显式 itemId（如 magpie-login:zcode:<sha256>），其余保持哈希匿名化（P1-1）；影响范围：provider-readers.ts
  const rawModelIds = fields.models ?? []; // 无显式模型时允许用户补录
  const rawModelMetadata = normalizeProviderModelMetadata(rawModelIds, fields.modelMetadata); // 统一归一化并丢弃空记录
  // 改动原因：用多编码凭据检测拦截模型 ID/显示名中的编码变体并始终隔离候选模型字段，防 preview 泄露；影响范围：imports/provider-readers.ts
  const hasPoisonedModels =
    rawModelIds.some((model) => containsCredentialValue(model, ctx.redactor, allRedactSecrets)) ||
    rawModelMetadata.some((m) => m.displayName !== undefined && containsCredentialValue(m.displayName, ctx.redactor, allRedactSecrets));
  if (!unsupportedReason && hasPoisonedModels) {
    unsupportedReason = "模型 ID 包含凭据，无法安全导入"; // 模型字段也不能将 Key 保存到普通配置
  }
  const isolated = isolateAccountModelFields({
    models: rawModelIds,
    modelMetadata: rawModelMetadata,
    redactor: ctx.redactor,
    secrets: allRedactSecrets,
  });
  const modelIds = isolated.models;
  const modelMetadata = normalizeProviderModelMetadata(modelIds, isolated.modelMetadata);
  const sourceDisabled = fields.sourceDisabled ?? false; // 保留来源禁用态
  const canonicalHash = computeProviderCanonicalHash({
    protocol,
    baseUrl,
    pathMode: fields.pathMode,
    credentialMode: fields.credentialMode,
    apiKey,
    models: modelIds,
    modelMetadata,
  }); // 比较持久化语义
  return { // 原始上游数据留在服务端内存
    itemId, sourceId, kind: "provider", safeName: label, label, normalizedKey, protocol, transportOrProtocol: protocol, // 输出统一候选身份
    ...(fields.pathMode !== undefined ? { pathMode: fields.pathMode } : {}),
    ...(fields.credentialMode !== undefined ? { credentialMode: fields.credentialMode } : {}),
    baseUrl, apiKey, models: modelIds, modelMetadata, endpointHint, sourceDisabled, hasSecrets: Boolean(apiKey), // 保留安全写入所需数据
    secretStatus: apiKey ? "present" : "missing", // 改动原因：安全标注凭据存在性（零明文、零掩码）（T01b）；影响范围：provider-readers.ts
    ...(fields.skipCode ? { skipCode: fields.skipCode } : {}), // 改动原因：透传结构化跳过原因码（T01b）；影响范围：provider-readers.ts
    needsCredentials: !apiKey && !unsupportedReason, unsupportedReason, canonicalHash, // 缺静态 Key 时仅允许禁用导入
    itemDigest: hash([itemId, label, canonicalHash, sourceDisabled, unsupportedReason, fields.skipCode, rawKey, rawUrl, fields.revision]), // 预览后必须重验原始鉴权与可导入状态
  }; // 明文 Key 只允许写 Vault
}

function claudeFields(doc: ConfigRecord, meta: ConfigRecord = {}): ProviderFields { // Claude Code 和 CC Switch 共享 env 映射
  const env = record(doc.env); // 仅读显式 API 字段
  const protocol = protocolOf(meta.apiFormat ?? doc.api_format ?? (doc.openrouter_compat_mode === true ? "chat" : "anthropic")); // 兼容 CC Switch 新旧协议标记
  return { // Claude 协议可能经 CC Switch 显式切换
    protocol, baseUrl: env.ANTHROPIC_BASE_URL, models: models([env.ANTHROPIC_MODEL]), // 只导入显式上游与模型
    apiKey: protocol === "anthropic_messages" ? env.ANTHROPIC_API_KEY : env.ANTHROPIC_AUTH_TOKEN ?? env.ANTHROPIC_API_KEY, // Messages 固定使用 x-api-key
    unsupportedReason: protocol === "anthropic_messages" && !str(env.ANTHROPIC_API_KEY) && str(env.ANTHROPIC_AUTH_TOKEN) ? UNSUPPORTED_AUTH : undefined, // Bearer-only 不可无损映射
  }; // 不读取 Claude 登录文件
}

function codexFields(doc: ConfigRecord, config: ConfigRecord, apiKey?: unknown): ProviderFields { // Codex CLI 与 CC Switch 嵌入式 TOML 同构
  const wire = config.wire_api ?? doc.wire_api ?? "responses"; // 保持 Codex 默认 Responses
  const authHeaders = record(config.http_headers); // 检查显式固定请求头
  const unsupported = config.requires_openai_auth === true || Object.keys(record(config.env_http_headers)).length > 0 // OAuth 或动态请求头不能迁移
    || Object.entries(authHeaders).some(([name, value]) => name.toLowerCase() !== "authorization" || !/^Bearer\s+\S+$/i.test(str(value) ?? "")); // 只允许可等价迁移的 Bearer Header
  const bearer = Object.entries(authHeaders).find(([name]) => name.toLowerCase() === "authorization"); // 从已配置的固定授权头提取 Key
  return { // 不访问 Codex auth.json 或环境变量值
    protocol: wire === "chat" || wire === "responses" ? protocolOf(wire) : undefined, // 仅支持 Codex 显式 Chat / Responses
    baseUrl: config.base_url ?? doc.base_url, apiKey: config.experimental_bearer_token ?? str(bearer?.[1])?.replace(/^Bearer\s+/i, "") ?? apiKey, // 已声明的静态 Key 优先
    models: models([config.model, doc.model]), revision: config.env_key, // 环境变量名只参与漂移核对
    unsupportedReason: unsupported ? UNSUPPORTED_AUTH : undefined, // 依赖 OAuth 的端点不可自动迁移
  }; // 返回明确协议与安全鉴权状态
}

function openCodeFields(config: ConfigRecord): ProviderFields { // OpenCode 与 CC Switch 共用适配器映射
  const options = record(config.options); // 读取适配器上游配置
  const protocols: Readonly<Record<string, ProviderProtocol>> = { // 只列已知适配器
    "@ai-sdk/openai-compatible": "openai_chat", "@ai-sdk/openai": "openai_responses", // OpenAI 兼容与原生适配器
    "@ai-sdk/anthropic": "anthropic_messages", "@ai-sdk/google": "gemini", // 原生 Messages 与 Gemini
  }; // 未知适配器标为不支持
  const modelIds = models(config.models); // 字符串列表与对象键均保留模型 ID
  const rawModels = config.models && typeof config.models === "object" && !Array.isArray(config.models)
    ? (config.models as ConfigRecord)
    : undefined; // 只从 models[id] 对象采集元数据（字符串列表沿用仅 ID）
  const rawMetadata = rawModels
    ? Object.entries(rawModels).flatMap(([rawId, rawModel]) => {
        const id = str(rawId);
        if (!id || !rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) return [];
        const m = rawModel as ConfigRecord;
        const limit = record(m.limit);
        const mods = record(m.modalities);
        const caps: Record<string, unknown> = {}; // 仅采纳明确布尔、实际变体与模态列表，绝不映射 attachment
        if (typeof m.reasoning === "boolean") caps.reasoning = m.reasoning;
        const variants = record(m.variants);
        if (Object.keys(variants).length > 0) { // Magpie/OpenCode variants 是 reasoningEffort 的来源；空 variants 不可推断为不支持推理
          caps.reasoningEfforts = Object.entries(variants).flatMap(([level, config]) => {
            const effort = record(config).reasoningEffort;
            return typeof effort === "string" && effort === level ? [level] : [];
          });
        }
        if (typeof m.tool_call === "boolean") caps.toolCalling = m.tool_call;
        if (Array.isArray(mods.input)) caps.inputModalities = mods.input;
        if (Array.isArray(mods.output)) caps.outputModalities = mods.output;
        return [{
          id,
          displayName: m.name,
          contextWindow: limit.context,
          maxInputTokens: limit.input,
          maxOutputTokens: limit.output,
          capabilities: caps,
        }];
      })
    : undefined;
  return { // 保留明确模型 ID 与逐模型元数据
    protocol: protocols[str(config.npm) ?? ""], baseUrl: options.baseURL, apiKey: options.apiKey, models: modelIds, // 使用适配器声明的字段
    modelMetadata: deriveImageInputFromModalities(normalizeProviderModelMetadata(modelIds, rawMetadata)),
    unsupportedReason: Object.keys(record(options.headers)).length ? UNSUPPORTED_AUTH : undefined, // 自定义请求头需要手工配置
  }; // 不访问 OpenCode 账号授权文件
}

function textReader(sourceId: SourceReader["sourceId"], displayName: string, fileDisplayHint: string, resolve: (ctx: ImportReaderContext) => string[], parse: (ctx: ImportReaderContext, text: string, filename: string) => ParsedProviderImportCandidate[]): SourceReader { // 复用固定路径、失败隔离与多文件优先级
  return { // 每个 Provider 来源独立于 MCP 同名来源
    sourceId, displayName, fileDisplayHint, kind: "provider", // 向预览报告独立种类
    async read(ctx) { // 不触发源文件创建或迁移
      for (const filename of resolve(ctx)) { // 仅在优先路径不存在时尝试下一个路径
        const file = await readTextFileSafe(filename); // 复用严格只读读取
        if (file.kind === "missing") continue; // 未安装工具属于正常状态
        if (file.kind === "error") return { status: "error", errorMessage: file.errorMessage, candidates: [] }; // 错误限于当前 reader
        return { status: "ready", candidates: parse(ctx, file.text, filename) }; // 解析异常由服务统一脱敏
      }
      return { status: "missing", candidates: [] }; // 固定路径均不存在
    }, // 不访问其他目录
  }; // 返回可独立注册的来源
}

function jsonObject(text: string, jsonc = false): ConfigRecord { // 把结构错误限制在来源内
  const parsed = parseJsonObjectStrict(text, jsonc); // 复用 JSONC 注释与尾逗号支持
  if (!parsed) throw new Error("Provider 配置格式无效"); // 错误不包含文件字段
  return parsed; // 交由各来源映射
}

export const claudeProviderReader = textReader("claude", "Claude Code", "settings.json", (ctx) => [ctx.paths.claudeSettingsPath()], (ctx, text) => { // 仅读 Claude 用户级设置
  const doc = jsonObject(text); // 从 env 提取上游模型
  const fields = claudeFields(doc); // 与 CC Switch 共用协议映射
  return fields.baseUrl ? [candidate(ctx, "claude", "settings", "Claude Code", fields)] : []; // 普通内建账户无自定义端点
}); // 不读取 OAuth 文件

export const codexProviderReader = textReader("codex", "Codex", "config.toml", (ctx) => [ctx.paths.codexConfigPath()], (ctx, text) => { // 仅读 Codex 静态用户配置
  const doc = parseToml(text); // 标准 TOML 解析
  return Object.entries(record(doc.model_providers)).map(([id, value]) => { // 每个显式配置的上游独立预览
    const config = record(value); // 读取单上游配置
    const active = id === doc.model_provider; // 顶层默认模型只属于活动上游
    return candidate(ctx, "codex", id, config.name ?? id, codexFields(active ? doc : {}, config)); // 不依赖真实 env_key 或 auth.json
  }); // 返回所有已声明上游
}); // 不读取 OAuth 文件

export const opencodeProviderReader = textReader("opencode", "OpenCode", "opencode.jsonc / opencode.json", (ctx) => [ // OpenCode JSONC 优先于 JSON
  path.join(path.dirname(ctx.paths.opencodeConfigPath()), "opencode.jsonc"), ctx.paths.opencodeConfigPath(), // 复用同一用户级配置根
], (ctx, text, filename) => Object.entries(record(jsonObject(text, filename.endsWith(".jsonc")).provider)).map(([id, value]) => { // 按 provider 映射解析静态适配器
  const config = record(value); // 读取单适配器配置
  return candidate(ctx, "opencode", id, config.name ?? id, openCodeFields(config)); // 未知 npm 包仅显示为不支持
})); // 缺凭据可禁用导入

export const piProviderReader = textReader("pi", "Pi", "models.json", (ctx) => [ctx.paths.piModelsPath()], (ctx, text) => // Pi 自定义模型提供方来自 models.json
  Object.entries(record(jsonObject(text).providers)).map(([id, value]) => { // 按提供方标识拆分条目
    const config = record(value); // 提取 Pi 声明字段
    const apiKey = str(config.apiKey); // 不解析 Pi 变量名及命令引用
    const modelIds = models(config.models); // 提取模型 ID 列表
    const rawMetadata = Array.isArray(config.models)
      ? config.models.flatMap((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return [];
          const m = item as ConfigRecord;
          const modelId = str(m.id);
          if (!modelId) return [];
          const caps: Record<string, unknown> = {}; // Pi 显式声明 reasoning、实际档位映射与 input 模态
          if (typeof m.reasoning === "boolean") caps.reasoning = m.reasoning;
          const levels = record(m.thinkingLevelMap);
          if (Object.keys(levels).length > 0) {
            caps.reasoningEfforts = Object.entries(levels).flatMap(([level, effort]) => {
              if (level === "off") return effort === "none" ? ["none"] : [];
              return typeof effort === "string" && effort === level ? [level] : [];
            });
          }
          if (Array.isArray(m.input)) caps.inputModalities = m.input;
          return [{
            id: modelId,
            displayName: m.name,
            contextWindow: m.contextWindow,
            maxOutputTokens: m.maxTokens,
            capabilities: caps,
          }];
        })
      : undefined;
    return candidate(ctx, "pi", id, id, { // 使用已知 api 值匹配线协议
      protocol: protocolOf(config.api), baseUrl: config.baseUrl, models: modelIds, // 保留显式模型 ID
      modelMetadata: deriveImageInputFromModalities(normalizeProviderModelMetadata(modelIds, rawMetadata)),
      apiKey: apiKey && !/^[A-Z_][A-Z0-9_]*$/.test(apiKey) && !apiKey.startsWith("!") ? apiKey : undefined, revision: apiKey, // 仅静态值可迁移
      unsupportedReason: Object.keys(record(config.headers)).length || config.authHeader === true ? UNSUPPORTED_AUTH : undefined, // 需自定义鉴权的配置留手动处理
    }); // 不执行命令或读取进程环境
  })); // 坏配置不阻塞其他工具

export const paseoProviderReader = textReader("paseo", "Paseo", "config.json", (ctx) => [ctx.paths.paseoConfigPath()], (ctx, text) => { // 仅检查 metadataGeneration 显式自定义端点
  const providers = record(record(jsonObject(text).agents).metadataGeneration).providers; // 固定配置入口
  return Array.isArray(providers) ? providers.flatMap((value) => { // 常规内建配置无地址，不显示为上游账号
    const config = record(value); // 只解析当前条目
    if (!str(config.baseUrl)) return []; // 跳过普通内建项
    const label = str(config.name) ?? str(config.provider) ?? "Paseo"; // 无标签时使用工具协议名
    const id = JSON.stringify([config.id ?? label, config.provider, config.baseUrl, config.model]); // 不依赖数组位置，保留多个自定义端点
    return [candidate(ctx, "paseo", id, label, { // 通过统一安全边界创建候选
      protocol: protocolOf(config.provider), baseUrl: config.baseUrl, apiKey: config.apiKey, models: models([config.model]), // 仅明确协议可导入
      unsupportedReason: config.authType === "oauth" || Object.keys(record(config.headers)).length ? UNSUPPORTED_AUTH : undefined, // OAuth 与自定义头不迁移
    })]; // 条目 ID 已做不可逆摘要
  }) : []; // 配置未声明该列表
}); // 不读取 Paseo 登录状态

type MagpieSafeFileResult =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly errorCode: "INVALID_SOURCE_PATH"; readonly errorMessage: string };

const TRUSTED_MAGPIE_ZCODE_URLS = new Set<string>([ // 改动原因：锁定 ZCode 唯一受信任的生产 HTTPS 端点白名单（严禁放入回环地址）（T01b）；影响范围：provider-readers.ts
  "https://open.bigmodel.cn/api/anthropic/v1",
  "https://api.z.ai/api/anthropic/v1",
]);

const MAGPIE_EFFORT_SUFFIX_PATTERN = /:(max|high|medium|low|minimal|xhigh|default|auto)$/i; // 改动原因：识别 Magpie 路由成员末尾推理档位后缀（T01b）；影响范围：provider-readers.ts

async function readMagpieFileSafe( // 改动原因：实现 O_NOFOLLOW + fstat(dev,ino) 句柄绑定安全读盘，彻底消除 TOCTOU 与符号链接逃逸（T01b）；影响范围：provider-readers.ts
  magpieDirRaw: string,
  fileName: string,
  onAfterMagpiePathCheck?: (ctx: MagpiePathCheckHookContext) => Promise<void> | void,
): Promise<MagpieSafeFileResult> {
  let root: string;
  try {
    root = await fs.realpath(magpieDirRaw); // 先解析并固定 Magpie 配置根目录真实物理路径
    const rootStat = await fs.lstat(root);
    if (!rootStat.isDirectory()) {
      return { kind: "error", errorCode: "INVALID_SOURCE_PATH", errorMessage: "INVALID_SOURCE_PATH: Magpie 配置目录不是有效文件夹" };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    return { kind: "error", errorCode: "INVALID_SOURCE_PATH", errorMessage: "INVALID_SOURCE_PATH: Magpie 配置目录不可访问" };
  }

  const candidatePath = path.join(root, fileName);
  let preLstat: BigIntStats;
  try {
    preLstat = await fs.lstat(candidatePath, { bigint: true }); // 获取预检阶段符号链接与 (dev, ino) 基线
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    return { kind: "error", errorCode: "INVALID_SOURCE_PATH", errorMessage: "INVALID_SOURCE_PATH: Magpie 配置文件状态检查失败" };
  }

  if (preLstat.isSymbolicLink() || !preLstat.isFile()) {
    return { kind: "error", errorCode: "INVALID_SOURCE_PATH", errorMessage: "INVALID_SOURCE_PATH: 拒绝读取符号链接或非常规 Magpie 配置文件" };
  }

  try {
    const preReal = await fs.realpath(candidatePath);
    const preParentReal = await fs.realpath(path.dirname(preReal));
    if (preParentReal !== root || path.basename(preReal) !== fileName) {
      return { kind: "error", errorCode: "INVALID_SOURCE_PATH", errorMessage: "INVALID_SOURCE_PATH: Magpie 配置文件路径超出受控目录" };
    }
  } catch {
    return { kind: "error", errorCode: "INVALID_SOURCE_PATH", errorMessage: "INVALID_SOURCE_PATH: Magpie 配置文件路径解析失败" };
  }

  if (onAfterMagpiePathCheck) { // 仅测试注入的窗口接缝，验证句柄打开前的并发替换拦截
    await onAfterMagpiePathCheck({ fileName, filePath: candidatePath });
  }

  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(candidatePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); // 禁止内核跟随符号链接打开文件
    const fhStat = await fh.stat({ bigint: true });
    if (!fhStat.isFile()) {
      return { kind: "error", errorCode: "INVALID_SOURCE_PATH", errorMessage: "INVALID_SOURCE_PATH: 打开的 Magpie 句柄不是常规文件" };
    }
    const postParentReal = await fs.realpath(path.dirname(candidatePath));
    const postReal = await fs.realpath(candidatePath);
    const postLstat = await fs.lstat(postReal, { bigint: true });
    if (
      postParentReal !== root ||
      postReal !== candidatePath ||
      fhStat.dev !== preLstat.dev ||
      fhStat.ino !== preLstat.ino ||
      fhStat.dev !== postLstat.dev ||
      fhStat.ino !== postLstat.ino
    ) { // (dev, ino) 或父目录真实路径变化即判定校验窗口发生替换，绝不读取内容
      return { kind: "error", errorCode: "INVALID_SOURCE_PATH", errorMessage: "INVALID_SOURCE_PATH: Magpie 配置文件在校验窗口发生替换" };
    }
    const text = await fh.readFile("utf8"); // 仅从同一个已验证的文件句柄读取，严禁二次按路径读盘
    return { kind: "ok", text };
  } catch {
    return { kind: "error", errorCode: "INVALID_SOURCE_PATH", errorMessage: "INVALID_SOURCE_PATH: Magpie 配置文件受控打开失败" };
  } finally {
    await fh?.close().catch(() => undefined); // 异常或拦截路径均确保立即释放句柄
  }
}

function parseMagpiePluginProvidersDoc(text: string): ConfigRecord { // 兼容对象映射与数组列表两种 Magpie plugin-providers.json 格式
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Provider 配置格式无效");
  }
  if (Array.isArray(parsed)) {
    const out: ConfigRecord = {};
    for (const item of parsed) {
      const rec = record(item);
      const id = str(rec.id);
      if (id) out[id] = rec;
    }
    return out;
  }
  if (parsed && typeof parsed === "object") {
    return parsed as ConfigRecord;
  }
  throw new Error("Provider 配置格式无效");
}

function parseMagpieLoginsDoc(text: string): ConfigRecord { // 兼容对象映射与数组列表两种 Magpie logins.json 格式
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Provider 配置格式无效");
  }
  if (Array.isArray(parsed)) {
    const grouped: Record<string, unknown[]> = {};
    for (const item of parsed) {
      const rec = record(item);
      const agent = str(rec.agent);
      if (!agent) continue;
      if (!grouped[agent]) grouped[agent] = [];
      grouped[agent]!.push(rec);
    }
    return grouped;
  }
  if (parsed && typeof parsed === "object") {
    return parsed as ConfigRecord;
  }
  throw new Error("Provider 配置格式无效");
}

function resolveMagpieZcodeTarget( // 改动原因：解析并锁定 ZCode 受信 HTTPS 端点白名单与模型集合（T01b）；影响范围：provider-readers.ts
  pluginZcode: ConfigRecord,
  providersZcode: ConfigRecord | undefined,
): { readonly ok: boolean; readonly baseUrl?: string; readonly models: string[] } {
  const modelIds = [...new Set([...models(pluginZcode.models), ...models(providersZcode?.models)])];
  const defaultUrl = (str(record(pluginZcode.options).baseURL) ?? str(pluginZcode.baseURL) ?? str(pluginZcode.api))?.replace(/\/+$/, "");
  let modelMap: ConfigRecord | undefined;
  if (Array.isArray(pluginZcode.models)) {
    modelMap = {};
    for (const item of pluginZcode.models) {
      const rec = record(item);
      const id = str(rec.id);
      if (id) modelMap[id] = rec;
    }
  } else if (pluginZcode.models && typeof pluginZcode.models === "object") {
    modelMap = pluginZcode.models as ConfigRecord;
  }

  const effectiveUrls: string[] = [];
  if (modelIds.length > 0) {
    for (const modelId of modelIds) {
      const m = record(modelMap?.[modelId]);
      const overrideUrl = (str(record(m.options).baseURL) ?? str(m.baseURL) ?? str(m.url))?.replace(/\/+$/, "");
      const resolved = overrideUrl ?? defaultUrl;
      if (!resolved || !TRUSTED_MAGPIE_ZCODE_URLS.has(resolved)) {
        return { ok: false, models: modelIds };
      }
      effectiveUrls.push(resolved);
    }
  } else if (defaultUrl) {
    if (!TRUSTED_MAGPIE_ZCODE_URLS.has(defaultUrl)) {
      return { ok: false, models: modelIds };
    }
    effectiveUrls.push(defaultUrl);
  }

  const distinct = new Set(effectiveUrls);
  if (distinct.size !== 1) {
    return { ok: false, models: modelIds };
  }
  return { ok: true, baseUrl: [...distinct][0], models: modelIds };
}

function parseMagpieZcodeCandidates( // 改动原因：解析 logins.json["plugin:zcode"] 三态筛选、稳定排序与静态 Key 绑定（T01b）；影响范围：provider-readers.ts
  ctx: ImportReaderContext,
  loginsDoc: ConfigRecord,
  pluginProvidersDoc: ConfigRecord,
  providersZcode: ConfigRecord | undefined,
  pluginAuthDoc: ConfigRecord = {},
): ParsedProviderImportCandidate[] {
  const rawEntries = loginsDoc["plugin:zcode"];
  if (!Array.isArray(rawEntries)) return [];

  const target = resolveMagpieZcodeTarget(record(pluginProvidersDoc.zcode), providersZcode);
  const sorted = [...rawEntries].sort((rawA, rawB) => { // 严格按 order 升序 + loginId 字典序确定稳定展示顺序
    const a = record(rawA);
    const b = record(rawB);
    const orderA = typeof a.order === "number" && Number.isFinite(a.order) ? a.order : Number.MAX_SAFE_INTEGER;
    const orderB = typeof b.order === "number" && Number.isFinite(b.order) ? b.order : Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return (str(a.loginId) ?? str(a.id) ?? "").localeCompare(str(b.loginId) ?? str(b.id) ?? "");
  });

  const seenLoginIds = new Set<string>();
  let dupSeq = 0;

  return sorted.map((rawEntry) => {
    const rec = record(rawEntry);
    const loginId = str(rec.loginId) ?? str(rec.id) ?? "";
    const loginIdHash = loginId ? sha256Prefix(loginId) : ""; // 绝不将原始 loginId 拼接进公开 itemId/dependencyIds，防止凭据泄露（P1-1）
    const homeKey = str(rec.home);
    const pluginAuth = homeKey ? record(pluginAuthDoc[homeKey]) : {};
    const pluginAuthType = str(pluginAuth.type)?.toLowerCase();
    const rawApiKey = str(rec.apiKey) ?? (pluginAuthType === "api" ? str(pluginAuth.key) : undefined);
    const rawAccessToken = str(rec.access_token) ?? str(rec.token) ?? str(pluginAuth.access);
    const rawLabel = str(rec.name) ?? str(rec.user) ?? (loginId || "ZCode");

    let explicitItemId = loginId ? `magpie-login:zcode:${loginIdHash}` : `magpie-login:zcode:missing:${dupSeq + 1}`;
    let skipCode: ImportPreviewSkipCode | undefined;
    let unsupportedReason: string | undefined;

    if (!loginId) {
      dupSeq += 1;
      skipCode = "NON_STATIC_CREDENTIAL";
      unsupportedReason = "ZCode 登录记录缺少 loginId，已跳过";
    } else if (seenLoginIds.has(loginId)) {
      dupSeq += 1;
      explicitItemId = `magpie-login:zcode:${loginIdHash}:dup:${dupSeq}`;
      skipCode = "DUPLICATE_LOGIN_ID";
      unsupportedReason = "ZCode 登录记录存在重复 loginId，已拒绝冲突项";
    } else {
      seenLoginIds.add(loginId);
    }

    const isHidden = rec.hidden === true || str(rec.hidden)?.toLowerCase() === "hidden";
    if (!skipCode && (rec.on !== true || isHidden || rec.disabled === true || rec.off === true)) {
      skipCode = "SKIP_DISABLED_OR_UNENABLED";
      unsupportedReason = "ZCode 凭据未启用（on !== true 或已隐藏/禁用）";
    }

    const isManagedPlaceholder = /^(?:oauth(?::|$)|CC_SWITCH_PROXY_MANAGED$|MAGPIE_PROXY_MANAGED$)/i.test(rawApiKey ?? "");
    const isStaticKey =
      Boolean(rawApiKey) &&
      !isManagedPlaceholder &&
      !/\s/.test(rawApiKey!) &&
      !isEnvPlaceholderValue(rawApiKey!) &&
      !/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(rawApiKey!);
    const isOAuth = str(rec.authType)?.toLowerCase() === "oauth" || pluginAuthType === "oauth" || (Boolean(rawAccessToken) && !rawApiKey);

    if (!skipCode && (isOAuth || !isStaticKey)) {
      skipCode = "NON_STATIC_CREDENTIAL";
      unsupportedReason = "ZCode 仅支持显式静态 API Key，不支持 OAuth 或环境变量占位符";
    }

    if (!skipCode && !target.ok) {
      skipCode = "UNTRUSTED_TARGET";
      unsupportedReason = "ZCode 目标地址不在受信任 HTTPS 白名单中";
    }

    if (skipCode) {
      return candidate(ctx, "magpie", explicitItemId, rawLabel, {
        explicitItemId,
        skipCode,
        unsupportedReason,
        models: target.models,
        extraRedactSecrets: [rawApiKey, rawAccessToken],
        revision: { loginId, order: rec.order, on: rec.on, hidden: rec.hidden, authType: rec.authType ?? pluginAuthType },
      });
    }

    return candidate(ctx, "magpie", explicitItemId, rawLabel, {
      explicitItemId,
      protocol: "anthropic_messages",
      pathMode: "base-relative",
      credentialMode: "protocol-default",
      baseUrl: target.baseUrl,
      apiKey: rawApiKey,
      models: target.models,
      sourceDisabled: false,
      revision: { loginId, order: rec.order, on: rec.on, hidden: rec.hidden, target: target.baseUrl },
    });
  });
}

function parseMagpieGroupMemberSpec( // 改动原因：解析 Magpie 路由组成员格式（provider/model[:effort]）（T01b）；影响范围：provider-readers.ts
  rawSpec: unknown,
  declaredModelsByProvider: ReadonlyMap<string, ReadonlySet<string>>,
): { readonly providerId: string; readonly upstreamModel: string } | null {
  const text = str(rawSpec);
  if (!text) return null;
  const slashIdx = text.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= text.length - 1) return null;
  const providerId = text.slice(0, slashIdx).trim();
  const modelPart = text.slice(slashIdx + 1).trim();
  if (!providerId || !modelPart) return null;
  const declared = declaredModelsByProvider.get(providerId);
  const upstreamModel =
    declared && declared.has(modelPart)
      ? modelPart
      : modelPart.replace(MAGPIE_EFFORT_SUFFIX_PATTERN, "").trim() || modelPart;
  return { providerId, upstreamModel };
}

function collectMagpieScanSecrets(
  providersList: readonly unknown[],
  pluginProvidersDoc: ConfigRecord,
  loginsDoc: ConfigRecord,
  pluginAuthDoc: ConfigRecord = {},
): string[] { // 聚合本次 Magpie 扫描涉及的全部明文凭据，构建隔离 scanRedactor 防止跨条目凭据泄露到路由组名称/别名/模型中
  const collected: string[] = [];
  const pushSecret = (value: unknown) => {
    const text = str(value);
    if (text) collected.push(text);
  };
  for (const rawProvider of providersList) {
    const cfg = record(rawProvider);
    pushSecret(cfg.key);
    if (Array.isArray(cfg.keys)) {
      for (const rawKeyEntry of cfg.keys) {
        pushSecret(record(rawKeyEntry).key);
      }
    }
    for (const headerVal of Object.values(record(cfg.headers))) {
      pushSecret(headerVal);
    }
  }
  for (const rawPluginProvider of Object.values(pluginProvidersDoc)) {
    const cfg = record(rawPluginProvider);
    pushSecret(cfg.key);
    pushSecret(cfg.apiKey);
    pushSecret(cfg.token);
    pushSecret(cfg.access_token);
    pushSecret(cfg.refresh_token);
    for (const headerVal of Object.values(record(cfg.headers))) {
      pushSecret(headerVal);
    }
    const opts = record(cfg.options);
    pushSecret(opts.apiKey);
    for (const headerVal of Object.values(record(opts.headers))) {
      pushSecret(headerVal);
    }
  }
  const zcodeLogins = loginsDoc["plugin:zcode"];
  if (Array.isArray(zcodeLogins)) {
    for (const rawEntry of zcodeLogins) {
      const rec = record(rawEntry);
      pushSecret(rec.apiKey);
      pushSecret(rec.access_token);
      pushSecret(rec.token);
      pushSecret(rec.refresh_token);
    }
  }
  for (const rawAuth of Object.values(pluginAuthDoc)) {
    const rec = record(rawAuth);
    pushSecret(rec.key);
    pushSecret(rec.access);
    pushSecret(rec.refresh);
    pushSecret(rec.token);
  }
  return [...new Set(collected)];
}

function parseMagpieRoutingGroups( // 改动原因：解析 Magpie providers.json.groups 为 routing_group 候选（T01b）；影响范围：provider-readers.ts
  ctx: ImportReaderContext,
  providersDoc: ConfigRecord,
  candidatesByProviderId: ReadonlyMap<string, readonly ParsedProviderImportCandidate[]>,
  declaredModelsByProvider: ReadonlyMap<string, ReadonlySet<string>>,
  scanSecrets: readonly string[] = [],
): ParsedRoutingGroupImportCandidate[] {
  const rawGroups = providersDoc.groups;
  if (!Array.isArray(rawGroups)) return [];

  return rawGroups.map((rawGroup, index) => {
    const g = record(rawGroup);
    const rawId = str(g.id) ?? str(g.name) ?? `group-${index}`;
    const rawGroupName = str(g.name) ?? rawId;
    const groupName = redactCredentialText(rawGroupName, ctx.redactor, scanSecrets) || "****"; // 绝不回退未脱敏 rawId
    const rawExplicitAlias = str(g.modelAlias);
    const rawModelAlias = rawExplicitAlias ?? `group/${groupName}`;
    const modelAlias = redactCredentialText(rawModelAlias, ctx.redactor, scanSecrets) || "group/****";
    const rawMembers = Array.isArray(g.members) ? g.members : [];

    let hasCredentialLeak =
      containsCredentialValue(rawId, ctx.redactor, scanSecrets) ||
      containsCredentialValue(rawGroupName, ctx.redactor, scanSecrets) ||
      (rawExplicitAlias !== undefined && containsCredentialValue(rawExplicitAlias, ctx.redactor, scanSecrets));

    const parsedMembers: ParsedRoutingGroupMemberCandidate[] = [];
    let invalidMember = false;
    for (const rawMember of rawMembers) {
      if (typeof rawMember === "string" && containsCredentialValue(rawMember, ctx.redactor, scanSecrets)) {
        hasCredentialLeak = true;
      }
      const spec = parseMagpieGroupMemberSpec(rawMember, declaredModelsByProvider);
      if (!spec) {
        invalidMember = true;
        continue;
      }
      if (
        containsCredentialValue(spec.providerId, ctx.redactor, scanSecrets) ||
        containsCredentialValue(spec.upstreamModel, ctx.redactor, scanSecrets)
      ) {
        hasCredentialLeak = true;
      }
      const safeUpstreamModel = redactCredentialText(spec.upstreamModel, ctx.redactor, scanSecrets) || "****";
      const matched = (candidatesByProviderId.get(spec.providerId) ?? []).filter(
        (c) => !c.unsupportedReason && !c.needsCredentials,
      );
      parsedMembers.push({
        providerId: spec.providerId,
        upstreamModel: safeUpstreamModel,
        targetDependencyIds: matched.map((c) => c.itemId),
        targetNormalizedKeys: matched.map((c) => c.normalizedKey),
      });
    }

    const dependencyIds = [...new Set(parsedMembers.flatMap((m) => m.targetDependencyIds))];
    const sourceDisabled = g.disabled === true;
    const unsupportedReason = hasCredentialLeak
      ? "路由组名称、别名或成员模型包含凭据，无法安全导入"
      : invalidMember || parsedMembers.length === 0
        ? "路由组成员列表为空或格式不合法，无法导入"
        : undefined;
    const itemId = `magpie:routing_group:${hash(rawId)}`;
    const normalizedKey = modelAlias.trim().toLowerCase();
    const canonicalHash = hash([
      groupName,
      modelAlias,
      sourceDisabled,
      parsedMembers.map((m) => [m.providerId, m.upstreamModel]),
    ]);
    return {
      itemId,
      sourceId: "magpie",
      kind: "routing_group",
      safeName: groupName,
      groupName,
      modelAlias,
      normalizedKey,
      transportOrProtocol: "routing_group",
      disabled: sourceDisabled,
      members: parsedMembers,
      dependencyIds,
      endpointHint: `${parsedMembers.length} 个成员 · ${modelAlias}`,
      sourceDisabled,
      hasSecrets: false,
      needsCredentials: false,
      ...(unsupportedReason ? { unsupportedReason } : {}),
      canonicalHash,
      itemDigest: hash([itemId, canonicalHash, dependencyIds, rawMembers]),
    };
  });
}

export const magpieProviderReader: SourceReader = { // 改动原因：升级为三文件受控句柄绑定读取，统一输出静态 Provider、zcode 登录凭据与路由组候选（T01b）；影响范围：provider-readers.ts
  sourceId: "magpie",
  displayName: "Magpie",
  kind: "provider",
  fileDisplayHint: "providers.json / plugin-providers.json / logins.json",
  async read(ctx) {
    const magpieDir = ctx.paths.magpieDir();
    const providersRes = await readMagpieFileSafe(magpieDir, "providers.json", ctx.onAfterMagpiePathCheck);
    if (providersRes.kind === "error") {
      return { status: "error", errorCode: providersRes.errorCode, errorMessage: providersRes.errorMessage, candidates: [] };
    }
    const pluginProvidersRes = await readMagpieFileSafe(magpieDir, "plugin-providers.json", ctx.onAfterMagpiePathCheck);
    if (pluginProvidersRes.kind === "error") {
      return { status: "error", errorCode: pluginProvidersRes.errorCode, errorMessage: pluginProvidersRes.errorMessage, candidates: [] };
    }
    const loginsRes = await readMagpieFileSafe(magpieDir, "logins.json", ctx.onAfterMagpiePathCheck);
    if (loginsRes.kind === "error") {
      return { status: "error", errorCode: loginsRes.errorCode, errorMessage: loginsRes.errorMessage, candidates: [] };
    }
    const pluginAuthRes = await readMagpieFileSafe(magpieDir, "plugin-auth.json", ctx.onAfterMagpiePathCheck);
    if (pluginAuthRes.kind === "error") {
      return { status: "error", errorCode: pluginAuthRes.errorCode, errorMessage: pluginAuthRes.errorMessage, candidates: [] };
    }

    if (providersRes.kind === "missing" && pluginProvidersRes.kind === "missing" && loginsRes.kind === "missing") {
      return { status: "missing", candidates: [] };
    }

    const providersDoc = providersRes.kind === "ok" ? jsonObject(providersRes.text) : {};
    const pluginProvidersDoc = pluginProvidersRes.kind === "ok" ? parseMagpiePluginProvidersDoc(pluginProvidersRes.text) : {};
    const loginsDoc = loginsRes.kind === "ok" ? parseMagpieLoginsDoc(loginsRes.text) : {};
    const pluginAuthDoc = pluginAuthRes.kind === "ok" ? jsonObject(pluginAuthRes.text) : {};

    if (providersRes.kind === "ok" && !Array.isArray(providersDoc.providers)) {
      throw new Error("Magpie Provider 列表格式无效");
    }

    const magpieFilesDigest = hash([
      providersRes.kind === "ok" ? providersRes.text : null,
      pluginProvidersRes.kind === "ok" ? pluginProvidersRes.text : null,
      loginsRes.kind === "ok" ? loginsRes.text : null,
      pluginAuthRes.kind === "ok" ? pluginAuthRes.text : null,
    ]); // 纳入四文件整源摘要用于 apply 阶段精确拦截 SOURCE_DRIFT

    const providersList = Array.isArray(providersDoc.providers) ? providersDoc.providers : [];
    const scanSecrets = collectMagpieScanSecrets(providersList, pluginProvidersDoc, loginsDoc, pluginAuthDoc);
    const scanRedactor = ctx.redactor.clone();
    for (const secret of scanSecrets) {
      scanRedactor.registerSecret(secret);
    }
    const scanCtx: ImportReaderContext = { ...ctx, redactor: scanRedactor }; // 使用含本次全部扫描明文凭据的私有 Redactor 拦截跨条目凭据回显
    const candidatesByProviderId = new Map<string, ParsedProviderImportCandidate[]>();
    const declaredModelsByProvider = new Map<string, ReadonlySet<string>>();
    let providersZcode: ConfigRecord | undefined;

    const hasZcodePluginSource = Boolean(pluginProvidersDoc.zcode) || Array.isArray(loginsDoc["plugin:zcode"]);
    const staticCandidates: ParsedProviderImportCandidate[] = providersList.flatMap((value, index) => {
      const config = record(value);
      const id = str(config.id) ?? String(index);
      const label = str(config.name) ?? id;
      const modelIds = models(config.models);
      declaredModelsByProvider.set(id, new Set(modelIds));
      if (id === "zcode") {
        providersZcode = config;
      }

      const hasAnyEndpoint = Object.keys(PROTOCOLS).some((field) => Boolean(str(config[field])));
      if (id === "zcode" && !hasAnyEndpoint && hasZcodePluginSource) {
        return []; // zcode 凭据与端点由 plugin-providers.json 与 logins.json["plugin:zcode"] 统一解析
      }

      const contexts = config.contexts && typeof config.contexts === "object" && !Array.isArray(config.contexts)
        ? (config.contexts as ConfigRecord)
        : undefined;
      const wildcardBudget = contexts && Object.prototype.hasOwnProperty.call(contexts, "*") ? contexts["*"] : undefined;
      const modelMetadata = contexts && modelIds.length > 0
        ? normalizeProviderModelMetadata(
            modelIds,
            modelIds.map((modelId) => {
              const explicitBudget = Object.prototype.hasOwnProperty.call(contexts, modelId) ? contexts[modelId] : undefined;
              const budget = explicitBudget !== undefined && explicitBudget !== null ? explicitBudget : wildcardBudget;
              return { id: modelId, maxInputTokens: budget };
            }),
          )
        : [];
      const keyList = Array.isArray(config.keys) && config.keys.length
        ? config.keys.map(record)
        : [{ id: "legacy", key: config.key, protocol: config.keyProtocol }];

      const produced = keyList.flatMap((key, keyIndex) => {
        const keyId = str(key.id) ?? String(keyIndex + 1);
        const mode = str(key.protocol);
        const sourceDisabled = mode === "off" || config.disabled === true;
        const scopedProtocol = protocolOf(mode);
        const selectedLabel = keyList.length > 1 ? `${label} · ${str(key.name) ?? "Key"} [${keyId}]` : label;
        const endpoints = Object.entries(PROTOCOLS).filter(([field, protocol]) => str(config[field]) && (!scopedProtocol || protocol === scopedProtocol));
        const incompatibleAuth = (mode && mode !== "off" && mode !== "auto" && !scopedProtocol) || config.authType === "oauth" || key.authType === "oauth" || Object.keys(record(config.headers)).length;
        if (!endpoints.length) {
          return [candidate(scanCtx, "magpie", JSON.stringify([id, mode, keyId]), selectedLabel, { unsupportedReason: "未找到与凭据匹配的协议端点" })];
        }
        return endpoints.map(([field, protocol]) => candidate(scanCtx, "magpie", JSON.stringify([id, protocol, keyId]), selectedLabel, {
          protocol,
          baseUrl: config[field],
          apiKey: key.key,
          models: modelIds,
          modelMetadata,
          sourceDisabled,
          revision: mode,
          unsupportedReason: incompatibleAuth || (protocol === "anthropic_messages" && config.authHeader === "bearer") ? UNSUPPORTED_AUTH : undefined,
        }));
      });

      const list = candidatesByProviderId.get(id) ?? [];
      list.push(...produced);
      candidatesByProviderId.set(id, list);
      return produced;
    });

    const zcodeCandidates = parseMagpieZcodeCandidates(scanCtx, loginsDoc, pluginProvidersDoc, providersZcode, pluginAuthDoc);
    if (zcodeCandidates.length > 0) {
      const existingZcode = candidatesByProviderId.get("zcode") ?? [];
      candidatesByProviderId.set("zcode", [...existingZcode, ...zcodeCandidates]);
      const zcodeModels = new Set<string>([
        ...(declaredModelsByProvider.get("zcode") ?? []),
        ...zcodeCandidates.flatMap((c) => c.models),
      ]);
      declaredModelsByProvider.set("zcode", zcodeModels);
    }

    const groupCandidates = parseMagpieRoutingGroups(scanCtx, providersDoc, candidatesByProviderId, declaredModelsByProvider, scanSecrets);
    const allCandidates: ImportCandidate[] = [...staticCandidates, ...zcodeCandidates, ...groupCandidates];

    return {
      status: "ready",
      magpieFilesDigest,
      candidates: allCandidates,
    };
  },
};

async function fileStat(filename: string) { // 区分文件缺失、权限错误与轮转
  try { // 只读元数据且保留高精度时间戳
    const info = await fs.stat(filename, { bigint: true }); // 同时检查文件类型与身份
    if (!info.isFile() || !(info.mode & 0o444n)) throw new Error("SQLite 文件不可读取"); // 即使运行身份可绕过权限也不读取禁读文件
    return info; // 供复制前后核对
  } catch (err) { // 只有明确缺失可以视为可选 sidecar
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; // 缺失状态也纳入漂移对比
    throw err; // 让本来源返回固定错误
  }
}

function fileFingerprint(info: Awaited<ReturnType<typeof fileStat>>): string { // 检查同路径 inode 轮转、时间与长度
  return info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":") : "missing"; // 不将路径放进指纹
}

function bytesHash(bytes: Buffer): string { // 核对 DB/WAL 原始字节未变化
  return crypto.createHash("sha256").update(bytes).digest("hex"); // 防止等长写入被忽略
}

function ccSwitchFields(app: string, doc: ConfigRecord, meta: ConfigRecord): ProviderFields { // 仅支持已核准的四类 CC Switch 条目
  switch (app) { // 其他应用记录作为不支持候选展示
    case "claude": return claudeFields(doc, meta); // 提取 Claude env 与兼容协议
    case "codex": { // 解析行内 Codex 配置，完全不访问授权文件
      if (meta.authType === "oauth" || doc.authType === "oauth") return { unsupportedReason: UNSUPPORTED_AUTH }; // 托管授权不可作为 API Key 保存
      const config = parseToml(str(doc.config) ?? ""); // 读取内嵌 TOML
      const active = record(record(config.model_providers)[str(config.model_provider) ?? ""]); // 只提取在 CC Switch 内选中的上游
      return codexFields(config, active, record(doc.env).OPENAI_API_KEY ?? record(doc.auth).OPENAI_API_KEY); // 只使用明确嵌入的 Key 字段
    }
    case "gemini": { // Gemini 模型与静态 Key 来自 settings_config.env
      const env = record(doc.env); // 提取已知字段
      return { protocol: "gemini", baseUrl: env.GOOGLE_GEMINI_BASE_URL, apiKey: env.GEMINI_API_KEY, models: models([env.GEMINI_MODEL]) }; // 不读取 Gemini 登录信息
    }
    case "opencode": return openCodeFields(doc); // 复用现有适配器映射
    default: return { unsupportedReason: "CC Switch 应用类型无法映射" }; // 保留清晰的跳过状态
  }
}

export const ccSwitchProviderReader: SourceReader = { // SQLite 源独立于其他六个来源
  sourceId: "cc_switch", displayName: "CC Switch", kind: "provider", fileDisplayHint: "cc-switch.db", // 只展示固定文件提示
  async read(ctx) { // 全程不在源目录打开 SQLite 连接
    const filename = ctx.paths.ccSwitchDbPath(); // 仅使用固定默认库路径
    const originals = [filename, `${filename}-wal`]; // WAL 与主库共同组成一致视图
    const dbStat = await fileStat(filename); // 在创建副本前判断工具是否安装
    if (!dbStat) return { status: "missing", candidates: [] }; // 不存在时无临时副作用
    const before = [dbStat, await fileStat(originals[1]!)]; // 先获取整组源的快照指纹
    const shm = await fileStat(`${filename}-shm`); // 不复制 SHM，仅检查是否缺少与其匹配的 WAL
    if (shm && !before[1]) throw new Error("SQLite WAL 缺失"); // 源库可能处于轮转状态
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pcc-cc-switch-")); // mkdtemp 创建 0700 私有临时目录
    try { // 任何失败均清理临时凭据载体
      const snapshot = path.join(dir, "snapshot.db"); // SQLite 只打开临时副本
      const digests: Array<string | undefined> = []; // 记录所复制的 DB/WAL 内容指纹
      for (const [index, original] of originals.entries()) { // 主库与现有 WAL 都必须完整复制
        if (!before[index]) continue; // WAL 不存在时核对后续仍不存在
        const bytes = await fs.readFile(original); // 只读读取，无源文件写入
        if (index === 1 && bytes.length && (bytes.length < 32 || (bytes.readUInt32BE(0) & 0xfffffffe) !== 0x377f0682)) { // WAL 可为空，非空文件必须有合法 SQLite WAL 文件头
          throw new Error("SQLite WAL 文件头无效"); // 避免 SQLite 忽略坏 WAL 后展示旧主库数据
        } // 坏 sidecar 只影响 CC Switch
        digests[index] = bytesHash(bytes); // 保留用于复制结束后的再次校验
        await fs.writeFile(index === 0 ? snapshot : `${snapshot}-wal`, bytes, { mode: 0o600, flag: "wx" }); // 私有目录下独占写入副本
      }
      for (const [index, original] of originals.entries()) { // 复制全组完成后才重新核对
        const info = await fileStat(original); // 检查文件身份与长度、时间
        const digest = info ? bytesHash(await fs.readFile(original)) : undefined; // 检查同大小内容变化
        if (fileFingerprint(info) !== fileFingerprint(before[index]) || digest !== digests[index]) throw new Error("SQLite 快照发生变化"); // 轮转或 checkpoint 后要求重扫
      }
      const after = await Promise.all(originals.map(fileStat)); // 二次读取期间也不得发生轮转
      if (after.some((info, index) => fileFingerprint(info) !== fileFingerprint(before[index]))) throw new Error("SQLite 快照发生变化"); // 避免验证窗口内的并发写入
      const { DatabaseSync } = await import("node:sqlite"); // SQLite 能力缺失只影响 CC Switch
      const db = new DatabaseSync(snapshot, { readOnly: true }); // SQLite 可在私有目录重建 SHM 并读取副本 WAL
      try { // 先关闭数据库再清理目录
        const columns = db.prepare("PRAGMA table_info(providers)").all(); // 老版本无 meta 字段
        const metaColumn = columns.some((column) => column.name === "meta") ? "meta" : "NULL AS meta"; // SQL 只选固定列
        const rows = db.prepare(`SELECT id, app_type, name, settings_config, ${metaColumn} FROM providers ORDER BY app_type, id`).all(); // 只读查询无凭据日志
        const candidates = rows.map((row) => { // 单行损坏不影响其他记录
          const app = str(row.app_type) ?? ""; // 未知 app 无法映射
          const id = JSON.stringify([app, row.id]); // SQLite 主键由应用类型和 ID 组成
          try { // 独立解析两列 JSON 与内嵌 TOML
            const doc = jsonObject(str(row.settings_config) ?? ""); // settings_config 为必填
            const meta = row.meta == null ? {} : jsonObject(str(row.meta) ?? ""); // 老库可缺 meta
            return candidate(ctx, "cc_switch", id, row.name, ccSwitchFields(app, doc, meta)); // 执行该应用的安全字段映射
          } catch { // 仅返回固定说明，不暴露解析失败原文
            return candidate(ctx, "cc_switch", id, row.name, { unsupportedReason: "Provider 配置行格式无效", revision: [row.settings_config, row.meta] }); // 原文只参与内部摘要
          }
        }); // 不写回 SQLite 状态
        return { status: "ready", candidates }; // 仅输出解析后的条目
      } finally { // 先释放 SQLite 对临时文件的句柄
        db.close(); // 不触碰源库
      }
    } finally { // 成功、解析失败与 SQLite 异常均执行清理
      await fs.rm(dir, { recursive: true, force: true }); // 只删除本次创建的私有副本目录
    }
  }, // 错误由导入服务用固定文案反馈
}; // 不读取 CC Switch 其他文件

export const DEFAULT_PROVIDER_SOURCE_READERS = [ // 注册工单中批准的七个来源
  claudeProviderReader, codexProviderReader, opencodeProviderReader, piProviderReader, // CLI 自定义模型配置
  paseoProviderReader, ccSwitchProviderReader, magpieProviderReader, // 宿主与跨工具数据源
] as const; // 按固定顺序枚举
