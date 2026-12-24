import http from "node:http";
import https from "node:https";
import { collectSecretVariants, type Redactor } from "../../../core/redactor"; // 改动原因：复用统一全长度凭据编码变体枚举；影响范围：model-discovery.ts
import {
  type ProviderCredentialMode,
  type ProviderPathMode,
  validateProviderBaseUrl,
} from "../../../../shared/provider-presets"; // 改动原因：复用共享 URL 安全校验避免发现与保存校验分叉；影响范围：server/modules/providers/helpers/model-discovery.ts
import {
  type DiscoverModelsErrorCode,
  type ProviderModelCapabilities,
  type ProviderModelMetadata,
  type ProviderModelModality,
  type ProviderModelReasoningEffort,
  ProviderModelReasoningEffortSchema,
} from "../../../../shared/rpc";
import type { ProviderProtocol } from "../types";
import { buildAuthHeaders, buildUpstreamUrl } from "./upstream-request";

// 改动原因：实现 PQS-02 只读模型发现客户端、四协议/OpenRouter 解析与逐模型元数据归一化；业务背景：支撑 pcc.providers.discover_models 与 upsert_account 元数据过滤及持久化（CONTRACT-PQS-02/03）；影响范围：server/modules/providers/

const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
const DEFAULT_DISCOVERY_MAX_PAGES = 10;
const DEFAULT_DISCOVERY_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_DISCOVERY_MAX_MODELS = 500;
const ANTHROPIC_API_VERSION = "2023-06-01";
const SUPPORTED_MODALITIES = new Set<ProviderModelModality>(["text", "image", "audio", "video", "pdf"]);
const SUPPORTED_REASONING_EFFORTS = new Set<ProviderModelReasoningEffort>(
  ProviderModelReasoningEffortSchema.options,
);

export interface DiscoveryLimits {
  timeoutMs?: number;
  maxPages?: number;
  maxBytes?: number;
  maxModels?: number;
}

export type DiscoverModelsResult =
  | { ok: true; models: ProviderModelMetadata[]; truncated: boolean }
  | { ok: false; code: DiscoverModelsErrorCode; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toPositiveSafeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function toNonEmptyTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeModalities(raw: unknown): ProviderModelModality[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: ProviderModelModality[] = [];
  const seen = new Set<ProviderModelModality>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase() as ProviderModelModality;
    if (SUPPORTED_MODALITIES.has(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result.length > 0 ? result : undefined;
}

export function normalizeReasoningEfforts(raw: unknown): ProviderModelReasoningEffort[] | undefined { // 保留显式 []（已知无可选档位）与 undefined（未知）；纯非法非空数组按未知处理不伪造 []
  if (!Array.isArray(raw)) return undefined;
  const result: ProviderModelReasoningEffort[] = [];
  const seen = new Set<ProviderModelReasoningEffort>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase() as ProviderModelReasoningEffort;
    if (SUPPORTED_REASONING_EFFORTS.has(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  if (raw.length === 0) return [];
  return result.length > 0 ? result : undefined;
}

function sanitizeCapabilities(raw: unknown): ProviderModelCapabilities | undefined {
  if (!isRecord(raw)) return undefined;
  const caps: ProviderModelCapabilities = {};
  if (typeof raw.imageInput === "boolean") caps.imageInput = raw.imageInput;
  if (typeof raw.reasoning === "boolean") caps.reasoning = raw.reasoning;
  const reasoningEfforts = normalizeReasoningEfforts(raw.reasoningEfforts);
  if (reasoningEfforts !== undefined) caps.reasoningEfforts = reasoningEfforts;
  if (typeof raw.toolCalling === "boolean") caps.toolCalling = raw.toolCalling;
  const inputModalities = normalizeModalities(raw.inputModalities);
  if (inputModalities) caps.inputModalities = inputModalities;
  const outputModalities = normalizeModalities(raw.outputModalities);
  if (outputModalities) caps.outputModalities = outputModalities;
  return Object.keys(caps).length > 0 ? caps : undefined;
}

function sanitizeSingleMetadata(raw: unknown): ProviderModelMetadata | undefined {
  if (!isRecord(raw)) return undefined;
  const id = toNonEmptyTrimmedString(raw.id);
  if (!id) return undefined;
  const out: ProviderModelMetadata = { id };
  const displayName = toNonEmptyTrimmedString(raw.displayName);
  if (displayName) out.displayName = displayName;
  const contextWindow = toPositiveSafeInt(raw.contextWindow);
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  const maxInputTokens = toPositiveSafeInt(raw.maxInputTokens);
  if (maxInputTokens !== undefined) out.maxInputTokens = maxInputTokens;
  const maxOutputTokens = toPositiveSafeInt(raw.maxOutputTokens);
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens;
  const capabilities = sanitizeCapabilities(raw.capabilities);
  if (capabilities) out.capabilities = capabilities;
  return out;
}

/** 按已选 models 列表过滤并归一化逐模型元数据，严格保留显式 false 与缺省字段 */
export function normalizeSelectedModelMetadata(
  models: readonly string[],
  rawMetadata: readonly unknown[] | undefined,
): ProviderModelMetadata[] {
  if (!Array.isArray(rawMetadata) || rawMetadata.length === 0 || models.length === 0) {
    return [];
  }
  const byId = new Map<string, ProviderModelMetadata>();
  for (const item of rawMetadata) {
    const cleaned = sanitizeSingleMetadata(item);
    if (cleaned) {
      byId.set(cleaned.id, cleaned);
    }
  }
  const result: ProviderModelMetadata[] = [];
  const emitted = new Set<string>();
  for (const modelId of models) {
    const trimmedId = modelId.trim();
    if (!trimmedId || emitted.has(trimmedId)) continue;
    const matched = byId.get(trimmedId);
    if (matched) {
      emitted.add(trimmedId);
      result.push(matched);
    }
  }
  return result;
}

/** 校验发现请求目标 Base URL 是否合法（委托共享 validateProviderBaseUrl：仅 http/https，禁 userinfo/query/fragment/port=0） */
export function validateDiscoveryBaseUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; code: "INVALID_TARGET"; message: string } {
  // 改动原因：发现与保存统一走共享 validateProviderBaseUrl 契约，拦截含 query 等不安全地址；影响范围：server/modules/providers/helpers/model-discovery.ts
  const checked = validateProviderBaseUrl(rawUrl);
  if (!checked.ok) {
    return checked;
  }
  return { ok: true, url: checked.url };
}

/** 使用全局脱敏器与给定临时/账号密钥全部编码变体清洗文本 */
export function redactCredentialText(
  value: string,
  redactor: Redactor,
  extraSecrets: readonly (string | undefined)[] = [],
): string {
  // 改动原因：在预览、持久化与账号视图边界统一清洗短 Key 与大小写 URL/Base64 凭据变体；影响范围：providers 与 imports
  if (!value) return value; // 空串直接返回
  const extraVariants = extraSecrets
    .flatMap((secret) => (secret ? collectSecretVariants(secret) : []))
    .sort((a, b) => b.length - a.length); // 先替换最长变体防止截断残留
  let sanitized = value;
  for (const variant of extraVariants) {
    if (variant && sanitized.includes(variant)) {
      sanitized = sanitized.split(variant).join("****"); // 全掩码未入库或临时凭据编码变体
    }
  }
  return redactor.redactString(sanitized); // 叠加全局 Redactor 脱敏已登记凭据与常见令牌模式
}

/** 判定文本是否包含已登记凭据、通用密钥模式或给定临时/账号密钥的明文与编码变体 */
export function containsCredentialValue(
  value: string,
  redactor: Redactor,
  extraSecrets: readonly (string | undefined)[] = [],
): boolean {
  // 改动原因：模型字段与 URL/标签检测复用统一变体枚举覆盖短 Key 与小写 URL 编码；业务背景：PQS-05A 凭据隔离；影响范围：providers 与 imports
  if (!value) return false;
  if (redactor.redactString(value) !== value) return true;
  for (const secret of extraSecrets) {
    if (!secret) continue;
    for (const variant of collectSecretVariants(secret)) {
      if (value.includes(variant)) return true;
    }
  }
  return false;
}

/** 过滤含凭据的模型 ID 并剥离含凭据的 displayName，同时保留其余有效模型与安全元数据 */
export function isolateAccountModelFields(params: {
  models: readonly string[];
  modelMetadata?: readonly unknown[];
  redactor: Redactor;
  secrets?: readonly (string | undefined)[];
}): { models: string[]; modelMetadata: ProviderModelMetadata[] } {
  // 改动原因：在持久化边界与账号只读视图统一隔离模型字段中的认证凭据；影响范围：providers/rpc.ts、oauth/service.ts、imports
  const secrets = params.secrets ?? [];
  const safeModels: string[] = [];
  const seen = new Set<string>();
  for (const rawId of params.models) {
    const trimmed = rawId.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (containsCredentialValue(trimmed, params.redactor, secrets)) continue;
    seen.add(trimmed);
    safeModels.push(trimmed);
  }
  const normalizedMeta = normalizeSelectedModelMetadata(safeModels, params.modelMetadata);
  const safeMetadata = normalizedMeta.map((entry) => {
    if (entry.displayName !== undefined && containsCredentialValue(entry.displayName, params.redactor, secrets)) {
      const { displayName: _dropped, ...rest } = entry;
      return rest;
    }
    return entry;
  });
  return { models: safeModels, modelMetadata: safeMetadata };
}

function redactTemporarySecret(message: string, redactor: Redactor, secret: string): string {
  let sanitized = redactor.redactString(message);
  if (secret) {
    for (const v of collectSecretVariants(secret)) {
      if (v && sanitized.includes(v)) {
        sanitized = sanitized.split(v).join("****");
      }
    }
  }
  return sanitized;
}

type FetchPageOutcome =
  | { ok: true; bodyText: string; bytesRead: number }
  | { ok: false; code: DiscoverModelsErrorCode; message: string };

async function fetchDiscoveryPage(
  url: URL,
  headers: Record<string, string>,
  remainingTimeoutMs: number,
  remainingBytes: number,
): Promise<FetchPageOutcome> {
  if (remainingTimeoutMs <= 0) {
    return { ok: false, code: "UPSTREAM_TIMEOUT", message: "拉取模型列表超时" };
  }
  const client = url.protocol === "https:" ? https : http;

  return new Promise<FetchPageOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: FetchPageOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const req = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          res.resume();
          finish({
            ok: false,
            code: "INVALID_TARGET",
            message: `上游返回重定向 (HTTP ${statusCode})，已拒绝跟随`,
          });
          return;
        }
        if (statusCode === 401 || statusCode === 403) {
          res.resume();
          finish({
            ok: false,
            code: "UPSTREAM_AUTH",
            message: `上游鉴权失败 (HTTP ${statusCode})，请检查 API Key 或鉴权模式`,
          });
          return;
        }
        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          finish({
            ok: false,
            code: "UPSTREAM_UNAVAILABLE",
            message: `上游服务返回 HTTP ${statusCode}`,
          });
          return;
        }

        const chunks: Buffer[] = [];
        let bytesRead = 0;
        res.on("data", (chunk: Buffer) => {
          bytesRead += chunk.byteLength;
          if (bytesRead > remainingBytes) {
            finish({
              ok: false,
              code: "INVALID_RESPONSE",
              message: "上游模型列表响应体积超出限制",
            });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          finish({
            ok: true,
            bodyText: Buffer.concat(chunks).toString("utf8"),
            bytesRead,
          });
        });
        res.on("error", (err) => {
          finish({
            ok: false,
            code: "UPSTREAM_UNAVAILABLE",
            message: `读取上游响应失败 (${(err as NodeJS.ErrnoException).code ?? "STREAM_ERROR"})`,
          });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error("DISCOVERY_TIMEOUT"));
      finish({ ok: false, code: "UPSTREAM_TIMEOUT", message: "拉取模型列表超时" });
    }, remainingTimeoutMs);

    req.on("error", (err) => {
      if (err.message === "DISCOVERY_TIMEOUT") {
        finish({ ok: false, code: "UPSTREAM_TIMEOUT", message: "拉取模型列表超时" });
        return;
      }
      const errCode = (err as NodeJS.ErrnoException).code ?? "NETWORK_ERROR";
      finish({
        ok: false,
        code: "UPSTREAM_UNAVAILABLE",
        message: `无法连接上游服务 (${errCode})`,
      });
    });

    req.end();
  });
}

function parseOpenAiModelItem(raw: unknown): ProviderModelMetadata | undefined {
  if (!isRecord(raw)) return undefined;
  const id = toNonEmptyTrimmedString(raw.id);
  if (!id) return undefined;
  const out: ProviderModelMetadata = { id };
  const displayName = toNonEmptyTrimmedString(raw.name);
  if (displayName) out.displayName = displayName;

  const topProvider = isRecord(raw.top_provider) ? raw.top_provider : undefined;
  // 改动原因：兼容 DeepSeek/OpenAI 扩展返回的 context_window 与 max_output_tokens；影响范围：parseOpenAiModelItem
  const contextWindow = toPositiveSafeInt(raw.context_length ?? raw.context_window ?? topProvider?.context_length);
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  const maxOutputTokens = toPositiveSafeInt(
    raw.max_output_tokens ?? raw.max_completion_tokens ?? topProvider?.max_completion_tokens,
  );
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens;

  const caps: ProviderModelCapabilities = {};
  const arch = isRecord(raw.architecture) ? raw.architecture : undefined;
  // 改动原因：支持顶层与 architecture 下的 input_modalities/output_modalities，保留 false 与缺省差异；影响范围：parseOpenAiModelItem
  const rawInputModalities = Array.isArray(raw.input_modalities)
    ? raw.input_modalities
    : arch && Array.isArray(arch.input_modalities)
      ? arch.input_modalities
      : undefined;
  if (rawInputModalities) {
    const inputModalities = normalizeModalities(rawInputModalities);
    if (inputModalities) {
      caps.inputModalities = inputModalities;
      caps.imageInput = inputModalities.includes("image");
    } else {
      caps.imageInput = false;
    }
  }
  const rawOutputModalities = Array.isArray(raw.output_modalities)
    ? raw.output_modalities
    : arch && Array.isArray(arch.output_modalities)
      ? arch.output_modalities
      : undefined;
  if (rawOutputModalities) {
    const outputModalities = normalizeModalities(rawOutputModalities);
    if (outputModalities) caps.outputModalities = outputModalities;
  }
  if (Array.isArray(raw.supported_parameters)) {
    const params = new Set(
      raw.supported_parameters.filter((v): v is string => typeof v === "string").map((v) => v.trim().toLowerCase()),
    );
    if (params.has("tools") || params.has("tool_choice")) caps.toolCalling = true;
    if (params.has("reasoning") || params.has("include_reasoning")) caps.reasoning = true;
  }
  if (Object.keys(caps).length > 0) out.capabilities = caps;
  return out;
}

function parseAnthropicModelItem(raw: unknown): ProviderModelMetadata | undefined {
  if (!isRecord(raw)) return undefined;
  const id = toNonEmptyTrimmedString(raw.id);
  if (!id) return undefined;
  const out: ProviderModelMetadata = { id };
  const displayName = toNonEmptyTrimmedString(raw.display_name);
  if (displayName) out.displayName = displayName;
  const maxInputTokens = toPositiveSafeInt(raw.max_input_tokens);
  if (maxInputTokens !== undefined) out.maxInputTokens = maxInputTokens;
  const maxOutputTokens = toPositiveSafeInt(raw.max_tokens);
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens;
  const contextWindow = toPositiveSafeInt(raw.context_window);
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  // 改动原因：按 Claude Models API 文档映射 capabilities.image_input.supported 与 thinking.supported，保留 false 与缺省；影响范围：parseAnthropicModelItem
  if (isRecord(raw.capabilities)) {
    const caps: ProviderModelCapabilities = {};
    const imageInputCap = isRecord(raw.capabilities.image_input) ? raw.capabilities.image_input : undefined;
    if (imageInputCap && typeof imageInputCap.supported === "boolean") {
      caps.imageInput = imageInputCap.supported;
    }
    const thinkingCap = isRecord(raw.capabilities.thinking) ? raw.capabilities.thinking : undefined;
    if (thinkingCap && typeof thinkingCap.supported === "boolean") {
      caps.reasoning = thinkingCap.supported;
    }
    if (Object.keys(caps).length > 0) {
      out.capabilities = caps;
    }
  }
  return out;
}

function parseGeminiModelItem(raw: unknown): ProviderModelMetadata | undefined {
  if (!isRecord(raw)) return undefined;
  const methods = raw.supportedGenerationMethods;
  if (!Array.isArray(methods)) return undefined;
  const supportsGeneration = methods.some(
    (m) => m === "generateContent" || m === "streamGenerateContent",
  );
  if (!supportsGeneration) return undefined;

  const rawName = toNonEmptyTrimmedString(raw.name);
  if (!rawName) return undefined;
  const id = (rawName.startsWith("models/") ? rawName.slice("models/".length) : rawName).trim();
  if (!id) return undefined;

  const out: ProviderModelMetadata = { id };
  const displayName = toNonEmptyTrimmedString(raw.displayName);
  if (displayName) out.displayName = displayName;
  const maxInputTokens = toPositiveSafeInt(raw.inputTokenLimit);
  if (maxInputTokens !== undefined) out.maxInputTokens = maxInputTokens;
  const maxOutputTokens = toPositiveSafeInt(raw.outputTokenLimit);
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens;
  return out;
}

/** 对目标上游执行只读 GET 模型列表拉取与分页合并（严禁跟随重定向或落盘） */
export async function discoverUpstreamModels(params: {
  protocol: ProviderProtocol;
  baseUrl: string;
  pathMode: ProviderPathMode;
  credentialMode: ProviderCredentialMode;
  authType: "api_key" | "oauth";
  token: string;
  redactor: Redactor;
  limits?: DiscoveryLimits;
}): Promise<DiscoverModelsResult> {
  const timeoutMs = params.limits?.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const maxPages = params.limits?.maxPages ?? DEFAULT_DISCOVERY_MAX_PAGES;
  const maxBytes = params.limits?.maxBytes ?? DEFAULT_DISCOVERY_MAX_BYTES;
  const maxModels = params.limits?.maxModels ?? DEFAULT_DISCOVERY_MAX_MODELS;

  const encodedPath = params.protocol === "gemini" ? "/v1beta/models" : "/v1/models";
  const baseEndpointUrl = buildUpstreamUrl(params.baseUrl.trim(), encodedPath, params.pathMode);

  const headers: Record<string, string> = {
    accept: "application/json",
    ...buildAuthHeaders(
      {
        protocol: params.protocol,
        authType: params.authType,
        credentialMode: params.credentialMode,
      },
      params.token,
    ),
  };
  if (params.protocol === "anthropic_messages") {
    headers["anthropic-version"] = ANTHROPIC_API_VERSION;
  }

  const deadlineMs = Date.now() + timeoutMs;
  let remainingBytes = maxBytes;
  const collected: ProviderModelMetadata[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let nextCursor: string | undefined;

  for (let page = 1; page <= maxPages; page += 1) {
    const pageUrl = new URL(baseEndpointUrl.toString());
    if (nextCursor !== undefined) {
      if (params.protocol === "anthropic_messages") {
        pageUrl.searchParams.set("after_id", nextCursor);
      } else if (params.protocol === "gemini") {
        pageUrl.searchParams.set("pageToken", nextCursor);
      }
    }

    const res = await fetchDiscoveryPage(pageUrl, headers, deadlineMs - Date.now(), remainingBytes);
    if (!res.ok) {
      return {
        ok: false,
        code: res.code,
        message: redactTemporarySecret(res.message, params.redactor, params.token),
      };
    }
    remainingBytes -= res.bytesRead;

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.bodyText);
    } catch {
      return { ok: false, code: "INVALID_RESPONSE", message: "上游返回的模型列表不是合法 JSON" };
    }
    if (!isRecord(parsed)) {
      return { ok: false, code: "INVALID_RESPONSE", message: "上游返回的模型列表格式无效" };
    }

    const rawItems = params.protocol === "gemini" ? parsed.models : parsed.data;
    if (!Array.isArray(rawItems)) {
      return { ok: false, code: "INVALID_RESPONSE", message: "上游返回的模型列表缺少有效模型数组" };
    }

    for (const rawItem of rawItems) {
      const model =
        params.protocol === "gemini"
          ? parseGeminiModelItem(rawItem)
          : params.protocol === "anthropic_messages"
            ? parseAnthropicModelItem(rawItem)
            : parseOpenAiModelItem(rawItem);
      if (!model) continue;
      // 改动原因：模型发现成功回包隔离凭据，剔除含凭据的模型 ID 并剥离含凭据的 displayName；影响范围：discoverUpstreamModels
      if (containsCredentialValue(model.id, params.redactor, [params.token])) continue;
      if (model.displayName !== undefined && containsCredentialValue(model.displayName, params.redactor, [params.token])) {
        delete model.displayName;
      }
      if (seenIds.has(model.id)) continue;
      if (collected.length >= maxModels) {
        return { ok: true, models: collected, truncated: true };
      }
      seenIds.add(model.id);
      collected.push(model);
    }

    let candidateCursor: string | undefined;
    if (params.protocol === "anthropic_messages" && parsed.has_more === true) {
      candidateCursor = toNonEmptyTrimmedString(parsed.last_id);
      if (!candidateCursor) {
        return { ok: false, code: "INVALID_RESPONSE", message: "上游分页响应缺少有效的 last_id 游标" };
      }
    } else if (params.protocol === "gemini") {
      candidateCursor = toNonEmptyTrimmedString(parsed.nextPageToken);
    }

    if (!candidateCursor) {
      return { ok: true, models: collected, truncated: false };
    }
    if (seenCursors.has(candidateCursor)) {
      return { ok: false, code: "INVALID_RESPONSE", message: "上游返回重复分页游标，已终止拉取" };
    }
    if (page >= maxPages) {
      return {
        ok: false,
        code: "INVALID_RESPONSE",
        message: `上游模型列表分页超出上限 (${maxPages} 页)`,
      };
    }
    seenCursors.add(candidateCursor);
    nextCursor = candidateCursor;
  }

  return { ok: true, models: collected, truncated: false };
}
