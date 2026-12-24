import crypto from "node:crypto"; // 引入随机 ID 生成器供缺少响应 ID 的协议补齐
import {
  cleanSchemaForGemini,
  fixToolUseOrdering,
  JsonStringEscapeState,
  type ParsedSseMessage,
  sanitizeToolResultId,
  type ThinkingSignatureCache,
} from "../helpers/edge-sanitizers"; // 引入边缘清洗、转义状态机与签名 LRU 缓存
import type { ProviderProtocol } from "../types"; // 引入四类协议标识
import {
  type CanonicalCacheControl,
  type CanonicalEvent,
  type CanonicalMessage,
  type CanonicalPart,
  type CanonicalRequest,
  type CanonicalResponse,
  type CanonicalResponseFormat,
  type CanonicalStopReason,
  type CanonicalSystemPart,
  type CanonicalToolDefinition,
  type CanonicalUsage,
  GatewayValidationError,
} from "./types"; // 引入 Canonical IR 类型与 400 校验异常

export { GatewayValidationError }; // 复导出供网关与测试复用

// 改动原因：实现纯 TS Canonical IR（4+4）双向请求/响应/零缓冲流式编解码器；业务背景：覆盖 OpenAI Chat、OpenAI Responses、Anthropic Messages、Gemini GenerateContent 全部 9 组跨协议与 4 组透传（03 §4.1 / TC-010）；影响范围：server/modules/providers/

function safeJsonParse(raw: string): Record<string, unknown> { // 安全解析工具参数 JSON（异常时兜底包裹原文本）
  try {
    const parsed = JSON.parse(raw); // 尝试标准 JSON 解析
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>; // 返回合法对象
    }
    return { value: parsed }; // 非对象标量包装为对象
  } catch {
    return { raw }; // 畸形片段兜底保留原值
  }
}

function asString(value: unknown): string { // 安全提取字符串字段
  return typeof value === "string" ? value : ""; // 非字符串返回空串
}

function toUsage(input: number, output: number, total?: number, extra?: Partial<CanonicalUsage>): CanonicalUsage { // 构造归一化用量对象（含缓存命中/写入与推理 token）
  const inTok = Number.isFinite(input) && input >= 0 ? Math.trunc(input) : 0; // 规范输入 token
  const outTok = Number.isFinite(output) && output >= 0 ? Math.trunc(output) : 0; // 规范输出 token
  const totTok = Number.isFinite(total) && (total as number) >= 0 ? Math.trunc(total as number) : inTok + outTok; // 规范总 token
  const optNonNegInt = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined;
  const cachedTokens = optNonNegInt(extra?.cachedTokens);
  const cacheCreationTokens = optNonNegInt(extra?.cacheCreationTokens);
  const reasoningTokens = optNonNegInt(extra?.reasoningTokens);
  return {
    inputTokens: inTok,
    outputTokens: outTok,
    totalTokens: totTok,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }; // 返回标准用量
}

function asNonNegNumber(value: unknown): number | undefined { // 提取合法非负数值字段（无值返回 undefined）
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  return undefined;
}

function decodeUsageByProtocol(protocol: ProviderProtocol, u: Record<string, unknown>): CanonicalUsage { // 从 4 协议原始 usage 对象解码完整 CanonicalUsage（含 cachedTokens/cacheCreationTokens/reasoningTokens）
  if (protocol === "openai_chat") {
    const promptDetails = (u.prompt_tokens_details ?? {}) as Record<string, unknown>;
    const compDetails = (u.completion_tokens_details ?? {}) as Record<string, unknown>;
    return toUsage(
      Number(u.prompt_tokens ?? 0),
      Number(u.completion_tokens ?? 0),
      u.total_tokens !== undefined ? Number(u.total_tokens) : undefined,
      {
        cachedTokens: asNonNegNumber(promptDetails.cached_tokens),
        reasoningTokens: asNonNegNumber(compDetails.reasoning_tokens),
      },
    );
  }
  if (protocol === "openai_responses") {
    const inDetails = (u.input_tokens_details ?? {}) as Record<string, unknown>;
    const outDetails = (u.output_tokens_details ?? {}) as Record<string, unknown>;
    return toUsage(
      Number(u.input_tokens ?? 0),
      Number(u.output_tokens ?? 0),
      u.total_tokens !== undefined ? Number(u.total_tokens) : undefined,
      {
        cachedTokens: asNonNegNumber(inDetails.cached_tokens),
        reasoningTokens: asNonNegNumber(outDetails.reasoning_tokens),
      },
    );
  }
  if (protocol === "anthropic_messages") {
    const inputTok = Number(u.input_tokens ?? 0);
    const outputTok = Number(u.output_tokens ?? 0);
    return toUsage(inputTok, outputTok, inputTok + outputTok, {
      cachedTokens: asNonNegNumber(u.cache_read_input_tokens),
      cacheCreationTokens: asNonNegNumber(u.cache_creation_input_tokens),
    });
  }
  return toUsage(
    Number(u.promptTokenCount ?? 0),
    Number(u.candidatesTokenCount ?? 0),
    u.totalTokenCount !== undefined ? Number(u.totalTokenCount) : undefined,
    {
      cachedTokens: asNonNegNumber(u.cachedContentTokenCount),
      reasoningTokens: asNonNegNumber(u.thoughtsTokenCount),
    },
  );
}

function encodeUsageByProtocol(protocol: ProviderProtocol, usage: CanonicalUsage): Record<string, unknown> { // 将 CanonicalUsage 编码为 4 协议原生 usage 对象（无详情字段时保持紧凑兼容既有契约）
  if (protocol === "openai_chat") {
    return {
      prompt_tokens: usage.inputTokens,
      completion_tokens: usage.outputTokens,
      total_tokens: usage.totalTokens,
      ...(usage.cachedTokens !== undefined ? { prompt_tokens_details: { cached_tokens: usage.cachedTokens } } : {}),
      ...(usage.reasoningTokens !== undefined
        ? { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }
        : {}),
    };
  }
  if (protocol === "openai_responses") {
    return {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      total_tokens: usage.totalTokens,
      ...(usage.cachedTokens !== undefined ? { input_tokens_details: { cached_tokens: usage.cachedTokens } } : {}),
      ...(usage.reasoningTokens !== undefined
        ? { output_tokens_details: { reasoning_tokens: usage.reasoningTokens } }
        : {}),
    };
  }
  if (protocol === "anthropic_messages") {
    return {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      ...(usage.cachedTokens !== undefined ? { cache_read_input_tokens: usage.cachedTokens } : {}),
      ...(usage.cacheCreationTokens !== undefined ? { cache_creation_input_tokens: usage.cacheCreationTokens } : {}),
    };
  }
  return {
    promptTokenCount: usage.inputTokens,
    candidatesTokenCount: usage.outputTokens,
    totalTokenCount: usage.totalTokens,
    ...(usage.cachedTokens !== undefined ? { cachedContentTokenCount: usage.cachedTokens } : {}),
    ...(usage.reasoningTokens !== undefined ? { thoughtsTokenCount: usage.reasoningTokens } : {}),
  };
}

function mapStopReasonFromOpenAI(reason: unknown): CanonicalStopReason { // 映射 OpenAI finish_reason 到 CanonicalStopReason
  if (reason === "tool_calls" || reason === "function_call") return "tool_calls";
  if (reason === "length" || reason === "max_output_tokens") return "length";
  if (reason === "content_filter") return "content_filter";
  return "stop";
}

function mapStopReasonFromAnthropic(reason: unknown): CanonicalStopReason { // 映射 Anthropic stop_reason 到 CanonicalStopReason
  if (reason === "tool_use") return "tool_calls";
  if (reason === "max_tokens") return "length";
  if (reason === "refusal") return "content_filter";
  return "stop";
}

function mapStopReasonFromGemini(reason: unknown, hasToolCalls: boolean): CanonicalStopReason { // 映射 Gemini finishReason 到 CanonicalStopReason
  if (hasToolCalls) return "tool_calls"; // Gemini 工具调用常伴随 finishReason=STOP，优先归一为 tool_calls
  if (reason === "MAX_TOKENS") return "length";
  if (reason === "SAFETY" || reason === "RECITATION" || reason === "BLOCKLIST") return "content_filter";
  return "stop";
}

function toOpenAiFinishReason(reason: CanonicalStopReason): string { // CanonicalStopReason 映射为 OpenAI finish_reason
  switch (reason) {
    case "tool_calls":
      return "tool_calls";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      return "stop";
  }
}

function toAnthropicStopReason(reason: CanonicalStopReason): string { // CanonicalStopReason 映射为 Anthropic stop_reason（与入站 refusal 对称）
  switch (reason) {
    case "tool_calls":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
}

function toGeminiFinishReason(reason: CanonicalStopReason): string { // CanonicalStopReason 映射为 Gemini finishReason
  switch (reason) {
    case "length":
      return "MAX_TOKENS";
    case "content_filter":
      return "SAFETY";
    default:
      return "STOP";
  }
}

function extractTextFromContent(content: unknown): string { // 从字符串或内容块数组提取拼接文本（纯文本摘要辅助，多模态请走协议专用解码器）
  if (typeof content === "string") return content; // 直接字符串
  if (!Array.isArray(content)) return ""; // 非数组返回空
  return content
    .map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === "string") return rec.text;
        if (typeof rec.content === "string") return rec.content;
      }
      return "";
    })
    .join(""); // 拼接全部文本片段
}

function parseCacheControl(raw: unknown): CanonicalCacheControl | undefined { // 解析 Anthropic 风格 cache_control（保留 type 与可选 ttl）
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.type !== "ephemeral") return undefined;
  return {
    type: "ephemeral",
    ...(typeof rec.ttl === "string" && rec.ttl.trim() ? { ttl: rec.ttl.trim() } : {}),
  };
}

function serializeCacheControl(cc: CanonicalCacheControl | undefined): Record<string, unknown> | undefined { // 序列化 cache_control 供 Anthropic 出站透传
  if (!cc) return undefined;
  return { type: cc.type, ...(cc.ttl ? { ttl: cc.ttl } : {}) };
}

function parseDataUri(uri: string): { mediaType: string; data: string } | null { // 解析 data:<mime>;base64,<payload> URI
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(uri.trim());
  if (!match || !match[1] || !match[2]) return null;
  return { mediaType: match[1].trim().toLowerCase(), data: match[2].trim() };
}

function toDataUri(mediaType: string, data: string): string { // 编码为标准 base64 Data URI
  return `data:${mediaType};base64,${data}`;
}

function inferMimeTypeFromFilename(filename?: string): string { // 根据文件名后缀推断常见文档/图片 MIME
  const lower = (filename ?? "").toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text/plain";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".xml")) return "application/xml";
  return "application/octet-stream";
}

function isGeminiSupportedFileUri(uri: string): boolean { // 仅放行 Gemini 原生支持的 gs:// 或 Google File API URI，阻止普通外部 HTTP URL 静默透传
  const trimmed = uri.trim();
  if (trimmed.startsWith("gs://")) return true;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return (
      host === "generativelanguage.googleapis.com" ||
      host === "aiplatform.googleapis.com" ||
      host.endsWith("-aiplatform.googleapis.com")
    );
  } catch {
    return false;
  }
}

function assertHttpMediaUrl(url: string, targetLabel: string): string { // 非 Gemini 出站编码 url 类型媒体时仅放行 http:// 与 https://，拦截 gs:// 等私有协议（400 零上游）
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return trimmed;
    }
  } catch {
    // 非法 URL 一律按不支持协议拒绝
  }
  throw new GatewayValidationError(
    "UNSUPPORTED_MULTIMODAL_TARGET",
    `${targetLabel} 仅支持 http:// 或 https:// 远程媒体 URL，无法透传: ${trimmed}`,
  );
}

function isGeminiSupportedInlineMime(mimeType: string): boolean { // 判定 Gemini inlineData 支持的 MIME 类别，拒绝不支持的压缩/可执行等二进制
  const lower = mimeType.trim().toLowerCase();
  if (lower.startsWith("image/") || lower.startsWith("text/") || lower.startsWith("audio/") || lower.startsWith("video/")) {
    return true;
  }
  return lower === "application/pdf" || lower === "application/json" || lower === "application/xml";
}

function decodeStopSequences(raw: unknown): string[] | undefined { // 归一化单串或数组形式的停止序列
  if (typeof raw === "string" && raw.length > 0) return [raw];
  if (Array.isArray(raw)) {
    const list = raw.filter((item): item is string => typeof item === "string" && item.length > 0);
    return list.length > 0 ? list : undefined;
  }
  return undefined;
}

function decodeToolChoice(protocol: ProviderProtocol, raw: unknown): CanonicalRequest["toolChoice"] { // 4 协议入站 tool_choice 解码
  if (!raw) return undefined;
  if (protocol === "openai_chat") {
    if (raw === "auto" || raw === "none" || raw === "required") return raw;
    if (typeof raw === "object" && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>;
      const fn = (rec.function ?? {}) as Record<string, unknown>;
      const name = asString(fn.name) || asString(rec.name);
      if (rec.type === "function" && name) return { type: "tool", name };
    }
    return undefined;
  }
  if (protocol === "openai_responses") {
    if (raw === "auto" || raw === "none" || raw === "required") return raw;
    if (typeof raw === "object" && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>;
      const name = asString(rec.name) || asString((rec.function as Record<string, unknown> | undefined)?.name);
      if ((rec.type === "function" || rec.type === "tool") && name) return { type: "tool", name };
    }
    return undefined;
  }
  if (protocol === "anthropic_messages") {
    if (typeof raw === "object" && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>;
      if (rec.type === "auto") return "auto";
      if (rec.type === "none") return "none";
      if (rec.type === "any") return "required";
      if (rec.type === "tool" && typeof rec.name === "string" && rec.name) {
        return { type: "tool", name: rec.name };
      }
    }
    return undefined;
  }
  // Gemini: toolConfig.functionCallingConfig
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const fcc = (rec.functionCallingConfig ?? rec) as Record<string, unknown>;
    const mode = asString(fcc.mode).toUpperCase();
    if (mode === "AUTO") return "auto";
    if (mode === "NONE") return "none";
    if (mode === "ANY") {
      const allowed = Array.isArray(fcc.allowedFunctionNames)
        ? fcc.allowedFunctionNames.filter((n): n is string => typeof n === "string" && n.length > 0)
        : [];
      if (allowed.length === 1) return { type: "tool", name: allowed[0]! };
      return "required";
    }
  }
  return undefined;
}

function encodeToolChoice(protocol: ProviderProtocol, choice: CanonicalRequest["toolChoice"]): unknown { // CanonicalRequest.toolChoice -> 目标上游协议结构
  if (!choice) return undefined;
  if (protocol === "openai_chat") {
    if (typeof choice === "string") return choice;
    return { type: "function", function: { name: choice.name } };
  }
  if (protocol === "openai_responses") {
    if (typeof choice === "string") return choice;
    return { type: "function", name: choice.name };
  }
  if (protocol === "anthropic_messages") {
    if (choice === "auto") return { type: "auto" };
    if (choice === "none") return { type: "none" };
    if (choice === "required") return { type: "any" };
    return { type: "tool", name: choice.name };
  }
  // Gemini: toolConfig
  if (choice === "auto") return { functionCallingConfig: { mode: "AUTO" } };
  if (choice === "none") return { functionCallingConfig: { mode: "NONE" } };
  if (choice === "required") return { functionCallingConfig: { mode: "ANY" } };
  return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [choice.name] } };
}

function decodeResponseFormat(protocol: ProviderProtocol, body: Record<string, unknown>): CanonicalResponseFormat | undefined { // 4 协议入站结构化输出格式解码
  if (protocol === "openai_chat") {
    const rf = body.response_format;
    if (!rf || typeof rf !== "object" || Array.isArray(rf)) return undefined;
    const rec = rf as Record<string, unknown>;
    if (rec.type === "text") return { type: "text" };
    if (rec.type === "json_object") return { type: "json_object" };
    if (rec.type === "json_schema") {
      const js = (rec.json_schema ?? rec) as Record<string, unknown>;
      const schema = (js.schema && typeof js.schema === "object" && !Array.isArray(js.schema)
        ? (js.schema as Record<string, unknown>)
        : { type: "object", properties: {} });
      return {
        type: "json_schema",
        name: asString(js.name) || "response_schema",
        schema,
        ...(typeof js.strict === "boolean" ? { strict: js.strict } : {}),
        ...(typeof js.description === "string" ? { description: js.description } : {}),
      };
    }
    return undefined;
  }
  if (protocol === "openai_responses") {
    const textObj = (body.text ?? {}) as Record<string, unknown>;
    const fmt = textObj.format;
    if (!fmt || typeof fmt !== "object" || Array.isArray(fmt)) return undefined;
    const rec = fmt as Record<string, unknown>;
    if (rec.type === "text") return { type: "text" };
    if (rec.type === "json_object") return { type: "json_object" };
    if (rec.type === "json_schema") {
      const schema = (rec.schema && typeof rec.schema === "object" && !Array.isArray(rec.schema)
        ? (rec.schema as Record<string, unknown>)
        : { type: "object", properties: {} });
      return {
        type: "json_schema",
        name: asString(rec.name) || "response_schema",
        schema,
        ...(typeof rec.strict === "boolean" ? { strict: rec.strict } : {}),
        ...(typeof rec.description === "string" ? { description: rec.description } : {}),
      };
    }
    return undefined;
  }
  if (protocol === "anthropic_messages") {
    const outCfg = (body.output_config ?? {}) as Record<string, unknown>;
    const fmt = outCfg.format ?? body.output_format; // 优先读 output_config.format，同时兼容旧版 output_format
    if (!fmt || typeof fmt !== "object" || Array.isArray(fmt)) return undefined;
    const rec = fmt as Record<string, unknown>;
    if (rec.type === "text") return { type: "text" };
    if (rec.type === "json_object") return { type: "json_object" };
    if (rec.type === "json_schema") {
      const inner = (rec.json_schema && typeof rec.json_schema === "object" ? rec.json_schema : rec) as Record<string, unknown>;
      const schema = (inner.schema && typeof inner.schema === "object" && !Array.isArray(inner.schema)
        ? (inner.schema as Record<string, unknown>)
        : { type: "object", properties: {} });
      return {
        type: "json_schema",
        name: asString(inner.name) || "response_schema",
        schema,
        ...(typeof inner.strict === "boolean" ? { strict: inner.strict } : {}),
        ...(typeof inner.description === "string" ? { description: inner.description } : {}),
      };
    }
    return undefined;
  }
  // Gemini: generationConfig.responseMimeType + responseSchema
  const genCfg = (body.generationConfig ?? {}) as Record<string, unknown>;
  const mime = asString(genCfg.responseMimeType);
  const schema = genCfg.responseSchema;
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    return {
      type: "json_schema",
      name: "response_schema",
      schema: schema as Record<string, unknown>,
    };
  }
  if (mime === "application/json") return { type: "json_object" };
  if (mime === "text/plain") return { type: "text" };
  return undefined;
}

function decodeOpenAiChatContentParts(content: unknown): CanonicalPart[] { // 解码 OpenAI Chat 消息内容（含 text / image_url / file 与 cache_control，遇未知多模态报错）
  if (typeof content === "string") {
    return content ? [{ kind: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const parts: CanonicalPart[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item) parts.push({ kind: "text", text: item });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const type = asString(rec.type);
    const cacheControl = parseCacheControl(rec.cache_control);
    if (type === "text" || (!type && typeof rec.text === "string")) {
      parts.push({ kind: "text", text: asString(rec.text), ...(cacheControl ? { cacheControl } : {}) });
    } else if (type === "image_url") {
      const imgObj = typeof rec.image_url === "string" ? { url: rec.image_url } : ((rec.image_url ?? {}) as Record<string, unknown>);
      const url = asString(imgObj.url).trim();
      if (!url) {
        throw new GatewayValidationError("INVALID_MULTIMODAL_PART", "OpenAI Chat image_url 块缺少有效 url");
      }
      const detail = typeof imgObj.detail === "string" ? imgObj.detail : undefined;
      const parsedData = parseDataUri(url);
      parts.push({
        kind: "image",
        source: parsedData
          ? { type: "base64", mediaType: parsedData.mediaType, data: parsedData.data }
          : { type: "url", url },
        ...(detail ? { detail } : {}),
        ...(cacheControl ? { cacheControl } : {}),
      });
    } else if (type === "file") {
      const fileObj = (rec.file ?? rec) as Record<string, unknown>;
      const filename = typeof fileObj.filename === "string" ? fileObj.filename : undefined;
      const fileData = asString(fileObj.file_data).trim();
      const fileUrl = asString(fileObj.file_url).trim();
      if (fileData) {
        const parsedData = parseDataUri(fileData);
        parts.push({
          kind: "document",
          source: parsedData
            ? { type: "base64", mediaType: parsedData.mediaType, data: parsedData.data }
            : { type: "base64", mediaType: inferMimeTypeFromFilename(filename), data: fileData },
          ...(filename ? { filename } : {}),
          ...(cacheControl ? { cacheControl } : {}),
        });
      } else if (fileUrl) {
        parts.push({
          kind: "document",
          source: { type: "url", url: fileUrl, mediaType: inferMimeTypeFromFilename(filename) },
          ...(filename ? { filename } : {}),
          ...(cacheControl ? { cacheControl } : {}),
        });
      } else {
        throw new GatewayValidationError("INVALID_MULTIMODAL_PART", "OpenAI Chat file 块缺少 file_data 或 file_url");
      }
    } else {
      throw new GatewayValidationError("UNSUPPORTED_CONTENT_PART", `OpenAI Chat 不支持的内容块类型: ${type || "unknown"}`);
    }
  }
  return parts;
}

function decodeOpenAiResponsesContentParts(content: unknown): CanonicalPart[] { // 解码 OpenAI Responses 消息内容（含 input_text / output_text / input_image / input_file）
  if (typeof content === "string") {
    return content ? [{ kind: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const parts: CanonicalPart[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item) parts.push({ kind: "text", text: item });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const type = asString(rec.type);
    const cacheControl = parseCacheControl(rec.cache_control);
    if (type === "input_text" || type === "output_text" || type === "text" || (!type && typeof rec.text === "string")) {
      parts.push({ kind: "text", text: asString(rec.text), ...(cacheControl ? { cacheControl } : {}) });
    } else if (type === "input_image") {
      const url = asString(rec.image_url).trim();
      if (!url) {
        throw new GatewayValidationError("INVALID_MULTIMODAL_PART", "OpenAI Responses input_image 块缺少有效 image_url");
      }
      const detail = typeof rec.detail === "string" ? rec.detail : undefined;
      const parsedData = parseDataUri(url);
      parts.push({
        kind: "image",
        source: parsedData
          ? { type: "base64", mediaType: parsedData.mediaType, data: parsedData.data }
          : { type: "url", url },
        ...(detail ? { detail } : {}),
        ...(cacheControl ? { cacheControl } : {}),
      });
    } else if (type === "input_file") {
      const filename = typeof rec.filename === "string" ? rec.filename : undefined;
      const fileData = asString(rec.file_data).trim();
      const fileUrl = asString(rec.file_url).trim();
      if (fileData) {
        const parsedData = parseDataUri(fileData);
        parts.push({
          kind: "document",
          source: parsedData
            ? { type: "base64", mediaType: parsedData.mediaType, data: parsedData.data }
            : { type: "base64", mediaType: inferMimeTypeFromFilename(filename), data: fileData },
          ...(filename ? { filename } : {}),
          ...(cacheControl ? { cacheControl } : {}),
        });
      } else if (fileUrl) {
        parts.push({
          kind: "document",
          source: { type: "url", url: fileUrl, mediaType: inferMimeTypeFromFilename(filename) },
          ...(filename ? { filename } : {}),
          ...(cacheControl ? { cacheControl } : {}),
        });
      } else {
        throw new GatewayValidationError("INVALID_MULTIMODAL_PART", "OpenAI Responses input_file 块缺少 file_data 或 file_url");
      }
    } else {
      throw new GatewayValidationError("UNSUPPORTED_CONTENT_PART", `OpenAI Responses 不支持的内容块类型: ${type || "unknown"}`);
    }
  }
  return parts;
}

function decodeAnthropicContentBlocks(content: unknown, allowToolBlocks: boolean): CanonicalPart[] { // 解码 Anthropic Messages 内容块（复用于普通消息与 tool_result 内部多模态数组）
  if (typeof content === "string") {
    return content ? [{ kind: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const parts: CanonicalPart[] = [];
  for (let i = 0; i < content.length; i += 1) {
    const blk = content[i] as Record<string, unknown>;
    if (!blk || typeof blk !== "object") continue;
    const type = asString(blk.type);
    const cacheControl = parseCacheControl(blk.cache_control);
    if (type === "text") {
      parts.push({ kind: "text", text: asString(blk.text), ...(cacheControl ? { cacheControl } : {}) });
    } else if (type === "image") {
      const src = (blk.source ?? {}) as Record<string, unknown>;
      const srcType = asString(src.type);
      if (srcType === "base64" && typeof src.media_type === "string" && typeof src.data === "string") {
        parts.push({
          kind: "image",
          source: { type: "base64", mediaType: src.media_type, data: src.data },
          ...(cacheControl ? { cacheControl } : {}),
        });
      } else if (srcType === "url" && typeof src.url === "string" && src.url.trim()) {
        parts.push({
          kind: "image",
          source: { type: "url", url: src.url.trim() },
          ...(cacheControl ? { cacheControl } : {}),
        });
      } else {
        throw new GatewayValidationError("INVALID_MULTIMODAL_PART", `Anthropic image 块 source 无效: ${srcType || "missing"}`);
      }
    } else if (type === "document") {
      const src = (blk.source ?? {}) as Record<string, unknown>;
      const srcType = asString(src.type);
      const title = typeof blk.title === "string" ? blk.title : undefined;
      if (srcType === "base64" && typeof src.media_type === "string" && typeof src.data === "string") {
        parts.push({
          kind: "document",
          source: { type: "base64", mediaType: src.media_type, data: src.data },
          ...(title ? { title } : {}),
          ...(cacheControl ? { cacheControl } : {}),
        });
      } else if (srcType === "url" && typeof src.url === "string" && src.url.trim()) {
        parts.push({
          kind: "document",
          source: { type: "url", url: src.url.trim() },
          ...(title ? { title } : {}),
          ...(cacheControl ? { cacheControl } : {}),
        });
      } else if (srcType === "text" && typeof src.data === "string") {
        parts.push({
          kind: "document",
          source: { type: "text", mediaType: asString(src.media_type) || "text/plain", text: src.data },
          ...(title ? { title } : {}),
          ...(cacheControl ? { cacheControl } : {}),
        });
      } else {
        throw new GatewayValidationError("INVALID_MULTIMODAL_PART", `Anthropic document 块 source 无效: ${srcType || "missing"}`);
      }
    } else if (allowToolBlocks && type === "thinking") {
      parts.push({
        kind: "thinking",
        text: asString(blk.thinking),
        ...(typeof blk.signature === "string" ? { signature: blk.signature } : {}),
      });
    } else if (allowToolBlocks && type === "redacted_thinking") {
      parts.push({ kind: "sealed", data: asString(blk.data), sealedBy: "anthropic" });
    } else if (allowToolBlocks && type === "tool_use") {
      parts.push({
        kind: "tool_call",
        id: asString(blk.id) || `call_${i + 1}`,
        name: asString(blk.name),
        argumentsJson: JSON.stringify(blk.input ?? {}),
      });
    } else if (allowToolBlocks && type === "tool_result") {
      const nestedParts = Array.isArray(blk.content) ? decodeAnthropicContentBlocks(blk.content, false) : undefined;
      const hasRichNested = Boolean(
        nestedParts?.some((p) => p.kind === "image" || p.kind === "document" || ("cacheControl" in p && p.cacheControl)),
      );
      parts.push({
        kind: "tool_result",
        toolCallId: asString(blk.tool_use_id) || "call_1",
        content: extractTextFromContent(blk.content),
        ...(hasRichNested && nestedParts ? { parts: nestedParts } : {}),
        ...(blk.is_error === true ? { isError: true } : {}),
        ...(cacheControl ? { cacheControl } : {}),
      });
    } else {
      throw new GatewayValidationError("UNSUPPORTED_CONTENT_PART", `Anthropic 不支持的内容块类型: ${type || "unknown"}`);
    }
  }
  return parts;
}

function encodePartForAnthropic(p: CanonicalPart): Record<string, unknown> | null { // 将单个文本/图片/文档块编码为 Anthropic block（含 cache_control）
  if (p.kind === "text") {
    const cc = serializeCacheControl(p.cacheControl);
    return { type: "text", text: p.text, ...(cc ? { cache_control: cc } : {}) };
  }
  if (p.kind === "image") {
    const cc = serializeCacheControl(p.cacheControl);
    const source =
      p.source.type === "base64"
        ? { type: "base64", media_type: p.source.mediaType, data: p.source.data }
        : { type: "url", url: assertHttpMediaUrl(p.source.url, "Anthropic Messages") };
    return { type: "image", source, ...(cc ? { cache_control: cc } : {}) };
  }
  if (p.kind === "document") {
    const cc = serializeCacheControl(p.cacheControl);
    const title = p.title ?? p.filename;
    const source =
      p.source.type === "base64"
        ? { type: "base64", media_type: p.source.mediaType, data: p.source.data }
        : p.source.type === "url"
          ? { type: "url", url: assertHttpMediaUrl(p.source.url, "Anthropic Messages") }
          : { type: "text", media_type: p.source.mediaType || "text/plain", data: p.source.text };
    return { type: "document", source, ...(title ? { title } : {}), ...(cc ? { cache_control: cc } : {}) };
  }
  return null;
}

function hasMultimodalPart(parts: readonly CanonicalPart[] | undefined): boolean { // 检测内容块数组是否包含图片或文档多模态块
  return Boolean(parts?.some((p) => p.kind === "image" || p.kind === "document"));
}

// ==================== 一、入站请求解码：4 种线协议 -> CanonicalRequest ====================

export function decodeInboundRequest( // 按入站协议将原始 JSON 请求体解码为 CanonicalRequest
  protocol: ProviderProtocol,
  body: Record<string, unknown>,
  routeModelFromPath?: string,
  streamFromPath?: boolean,
): CanonicalRequest {
  if (protocol === "openai_chat") { // 1. OpenAI Chat Completions 入站解码
    const messages: CanonicalMessage[] = []; // 收集消息
    const systemTexts: string[] = []; // 收集 system 文本
    const systemParts: CanonicalSystemPart[] = []; // 收集带可选 cache_control 的系统块
    const rawMessages = Array.isArray(body.messages) ? body.messages : []; // 读取消息数组
    for (const raw of rawMessages) { // 逐条解码
      if (!raw || typeof raw !== "object") continue;
      const m = raw as Record<string, unknown>;
      const role = asString(m.role);
      if (role === "system" || role === "developer") { // 合并系统指令（支持文本块上的 cache_control）
        if (Array.isArray(m.content)) {
          for (const blk of m.content) {
            if (!blk || typeof blk !== "object") continue;
            const rec = blk as Record<string, unknown>;
            const txt = asString(rec.text);
            if (!txt) continue;
            const cc = parseCacheControl(rec.cache_control);
            systemTexts.push(txt);
            systemParts.push({ text: txt, ...(cc ? { cacheControl: cc } : {}) });
          }
        } else {
          const txt = extractTextFromContent(m.content);
          if (txt) {
            const cc = parseCacheControl(m.cache_control);
            systemTexts.push(txt);
            systemParts.push({ text: txt, ...(cc ? { cacheControl: cc } : {}) });
          }
        }
        continue;
      }
      if (role === "tool") { // 工具执行结果消息（保留可选多模态内容用于跨协议校验）
        const decodedToolParts = decodeOpenAiChatContentParts(m.content);
        const rich = hasMultimodalPart(decodedToolParts);
        const cc = parseCacheControl(m.cache_control);
        messages.push({
          role: "tool",
          parts: [
            {
              kind: "tool_result",
              toolCallId: asString(m.tool_call_id) || "call_1",
              ...(typeof m.name === "string" ? { name: m.name } : {}),
              content: extractTextFromContent(m.content),
              ...(rich ? { parts: decodedToolParts } : {}),
              ...(cc ? { cacheControl: cc } : {}),
            },
          ],
        });
        continue;
      }
      const parts: CanonicalPart[] = []; // 组装 user / assistant 块
      if (typeof m.reasoning_content === "string" && m.reasoning_content.length > 0) { // 兼容推理字段
        parts.push({ kind: "thinking", text: m.reasoning_content });
      }
      parts.push(...decodeOpenAiChatContentParts(m.content)); // 解码文本与多模态内容块（image_url / file）
      if (Array.isArray(m.tool_calls)) { // 提取 assistant 工具调用列表
        for (let i = 0; i < m.tool_calls.length; i += 1) {
          const tc = m.tool_calls[i] as Record<string, unknown>;
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          parts.push({
            kind: "tool_call",
            id: asString(tc.id) || `call_${i + 1}`,
            name: asString(fn.name),
            argumentsJson: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
          });
        }
      }
      messages.push({ role: role === "assistant" ? "assistant" : "user", parts });
    }
    const tools: CanonicalToolDefinition[] | undefined = Array.isArray(body.tools) // 提取函数工具声明
      ? body.tools
          .map((t) => {
            const rec = (t ?? {}) as Record<string, unknown>;
            const fn = (rec.function ?? rec) as Record<string, unknown>;
            const name = asString(fn.name);
            if (!name) return null;
            const cc = parseCacheControl(rec.cache_control ?? fn.cache_control);
            return {
              name,
              ...(typeof fn.description === "string" ? { description: fn.description } : {}),
              parameters: (fn.parameters as Record<string, unknown>) ?? { type: "object", properties: {} },
              ...(cc ? { cacheControl: cc } : {}),
            };
          })
          .filter((item): item is CanonicalToolDefinition => item !== null)
      : undefined;
    const toolChoice = decodeToolChoice("openai_chat", body.tool_choice);
    const responseFormat = decodeResponseFormat("openai_chat", body);
    const stopSequences = decodeStopSequences(body.stop);
    const hasRichSystemParts = systemParts.some((sp) => sp.cacheControl !== undefined);
    return {
      sourceProtocol: "openai_chat",
      model: asString(body.model) || routeModelFromPath || "",
      stream: body.stream === true,
      ...(systemTexts.length > 0 ? { system: systemTexts.join("\n") } : {}),
      ...(hasRichSystemParts ? { systemParts } : {}),
      messages,
      ...(tools && tools.length > 0 ? { tools } : {}),
      ...(toolChoice ? { toolChoice } : {}),
      ...(responseFormat ? { responseFormat } : {}),
      ...(typeof body.max_tokens === "number" ? { maxTokens: body.max_tokens } : {}),
      ...(typeof body.max_completion_tokens === "number" ? { maxTokens: body.max_completion_tokens } : {}),
      ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
      ...(typeof body.top_p === "number" ? { topP: body.top_p } : {}),
      ...(stopSequences ? { stopSequences } : {}),
      ...(typeof body.reasoning_effort === "string" ? { reasoningEffort: body.reasoning_effort, thinkingEnabled: true } : {}),
    };
  }

  if (protocol === "openai_responses") { // 2. OpenAI Responses API 入站解码
    const messages: CanonicalMessage[] = []; // 收集规范消息
    const system = asString(body.instructions) || undefined; // 提取顶层 instructions
    const rawInput = body.input; // 读取 input 字段（支持字符串或 item 数组）
    if (typeof rawInput === "string") {
      messages.push({ role: "user", parts: [{ kind: "text", text: rawInput }] });
    } else if (Array.isArray(rawInput)) {
      let pendingAssistantParts: CanonicalPart[] = []; // 聚合相邻 assistant 输出项
      const flushAssistant = () => {
        if (pendingAssistantParts.length > 0) {
          messages.push({ role: "assistant", parts: pendingAssistantParts });
          pendingAssistantParts = [];
        }
      };
      for (let i = 0; i < rawInput.length; i += 1) {
        const item = rawInput[i] as Record<string, unknown>;
        if (!item || typeof item !== "object") continue;
        const type = asString(item.type);
        if (type === "function_call") { // 历史工具调用项
          pendingAssistantParts.push({
            kind: "tool_call",
            id: asString(item.call_id) || asString(item.id) || `call_${i + 1}`,
            name: asString(item.name),
            argumentsJson: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
          });
          continue;
        }
        if (type === "reasoning") { // 历史推理/加密推理项
          if (typeof item.encrypted_content === "string" && item.encrypted_content.length > 0) {
            pendingAssistantParts.push({ kind: "sealed", data: item.encrypted_content, sealedBy: "responses" });
          }
          if (Array.isArray(item.summary)) {
            const sumText = extractTextFromContent(item.summary);
            if (sumText) pendingAssistantParts.push({ kind: "thinking", text: sumText });
          }
          continue;
        }
        if (type === "function_call_output") { // 历史工具输出项
          flushAssistant();
          messages.push({
            role: "tool",
            parts: [
              {
                kind: "tool_result",
                toolCallId: asString(item.call_id) || "call_1",
                content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
              },
            ],
          });
          continue;
        }
        flushAssistant();
        const role = asString(item.role) || "user"; // 普通消息项（支持 input_image / input_file）
        const parts = decodeOpenAiResponsesContentParts(item.content);
        if (role === "system" || role === "developer") {
          messages.push({ role: "system", parts });
        } else {
          messages.push({ role: role === "assistant" ? "assistant" : "user", parts });
        }
      }
      flushAssistant();
    }
    const tools: CanonicalToolDefinition[] | undefined = Array.isArray(body.tools) // 提取工具定义
      ? body.tools
          .map((t) => {
            const rec = (t ?? {}) as Record<string, unknown>;
            const name = asString(rec.name) || asString((rec.function as Record<string, unknown> | undefined)?.name);
            if (!name) return null;
            const cc = parseCacheControl(rec.cache_control);
            return {
              name,
              ...(typeof rec.description === "string" ? { description: rec.description } : {}),
              parameters: (rec.parameters as Record<string, unknown>) ?? { type: "object", properties: {} },
              ...(cc ? { cacheControl: cc } : {}),
            };
          })
          .filter((item): item is CanonicalToolDefinition => item !== null)
      : undefined;
    const reasoning = (body.reasoning ?? {}) as Record<string, unknown>; // 读取 reasoning 配置
    const toolChoice = decodeToolChoice("openai_responses", body.tool_choice);
    const responseFormat = decodeResponseFormat("openai_responses", body);
    return {
      sourceProtocol: "openai_responses",
      model: asString(body.model) || routeModelFromPath || "",
      stream: body.stream === true,
      ...(system ? { system } : {}),
      messages,
      ...(tools && tools.length > 0 ? { tools } : {}),
      ...(toolChoice ? { toolChoice } : {}),
      ...(responseFormat ? { responseFormat } : {}),
      ...(typeof body.max_output_tokens === "number" ? { maxTokens: body.max_output_tokens } : {}),
      ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
      ...(typeof body.top_p === "number" ? { topP: body.top_p } : {}),
      ...(typeof reasoning.effort === "string" ? { reasoningEffort: reasoning.effort, thinkingEnabled: true } : {}),
    };
  }

  if (protocol === "anthropic_messages") { // 3. Anthropic Messages 入站解码（完整保留多模态与 cache_control）
    let system: string | undefined;
    let systemParts: CanonicalSystemPart[] | undefined;
    if (typeof body.system === "string") {
      system = body.system || undefined;
    } else if (Array.isArray(body.system)) {
      const parsedSys: CanonicalSystemPart[] = [];
      for (const blk of body.system) {
        if (typeof blk === "string" && blk) {
          parsedSys.push({ text: blk });
        } else if (blk && typeof blk === "object") {
          const rec = blk as Record<string, unknown>;
          const txt = asString(rec.text);
          if (!txt) continue;
          const cc = parseCacheControl(rec.cache_control);
          parsedSys.push({ text: txt, ...(cc ? { cacheControl: cc } : {}) });
        }
      }
      if (parsedSys.length > 0) {
        system = parsedSys.map((s) => s.text).join("\n");
        if (parsedSys.some((s) => s.cacheControl !== undefined) || parsedSys.length > 1) {
          systemParts = parsedSys;
        }
      }
    }
    const messages: CanonicalMessage[] = []; // 收集消息
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
    for (const raw of rawMessages) {
      if (!raw || typeof raw !== "object") continue;
      const m = raw as Record<string, unknown>;
      const role = asString(m.role) === "assistant" ? "assistant" : "user";
      const parts = decodeAnthropicContentBlocks(m.content, true);
      const isAllToolResults = parts.length > 0 && parts.every((p) => p.kind === "tool_result");
      messages.push({ role: isAllToolResults ? "tool" : role, parts });
    }
    const tools: CanonicalToolDefinition[] | undefined = Array.isArray(body.tools) // 提取 Anthropic 工具定义（保留 cache_control）
      ? body.tools
          .map((t) => {
            const rec = (t ?? {}) as Record<string, unknown>;
            const name = asString(rec.name);
            if (!name) return null;
            const cc = parseCacheControl(rec.cache_control);
            return {
              name,
              ...(typeof rec.description === "string" ? { description: rec.description } : {}),
              parameters: (rec.input_schema as Record<string, unknown>) ?? { type: "object", properties: {} },
              ...(cc ? { cacheControl: cc } : {}),
            };
          })
          .filter((item): item is CanonicalToolDefinition => item !== null)
      : undefined;
    const thinking = (body.thinking ?? {}) as Record<string, unknown>; // 读取 thinking 开关
    const effort = asString((body.output_config as Record<string, unknown> | undefined)?.effort);
    const toolChoice = decodeToolChoice("anthropic_messages", body.tool_choice);
    const responseFormat = decodeResponseFormat("anthropic_messages", body);
    const stopSequences = decodeStopSequences(body.stop_sequences);
    return {
      sourceProtocol: "anthropic_messages",
      model: asString(body.model) || routeModelFromPath || "",
      stream: body.stream === true,
      ...(system ? { system } : {}),
      ...(systemParts ? { systemParts } : {}),
      messages,
      ...(tools && tools.length > 0 ? { tools } : {}),
      ...(toolChoice ? { toolChoice } : {}),
      ...(responseFormat ? { responseFormat } : {}),
      ...(typeof body.max_tokens === "number" ? { maxTokens: body.max_tokens } : {}),
      ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
      ...(typeof body.top_p === "number" ? { topP: body.top_p } : {}),
      ...(stopSequences ? { stopSequences } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(thinking.type === "adaptive" || thinking.type === "disabled" ? { anthropicThinkingMode: thinking.type } : {}),
      ...(thinking.type === "enabled" ? { thinkingEnabled: true } : {}),
      ...(typeof thinking.budget_tokens === "number" ? { thinkingBudgetTokens: thinking.budget_tokens } : {}),
    };
  }

  // 4. Gemini GenerateContent 入站解码（含 inlineData / fileData、toolConfig、responseSchema、topP、stopSequences）
  const sysObj = body.systemInstruction as Record<string, unknown> | undefined; // 提取 systemInstruction
  const system = sysObj && Array.isArray(sysObj.parts) ? extractTextFromContent(sysObj.parts) || undefined : undefined;
  const messages: CanonicalMessage[] = []; // 收集 contents
  const rawContents = Array.isArray(body.contents) ? body.contents : [];
  let syntheticCallCounter = 0; // Gemini 缺省 call id 时的确定性计数器
  const nameToLastId = new Map<string, string[]>(); // 按函数名排队关联 functionResponse 到 functionCall ID
  for (const raw of rawContents) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const role = asString(c.role) === "model" ? "assistant" : "user";
    const parts: CanonicalPart[] = [];
    const rawParts = Array.isArray(c.parts) ? c.parts : [];
    for (const rp of rawParts) {
      if (!rp || typeof rp !== "object") continue;
      const p = rp as Record<string, unknown>;
      const sig = typeof p.thoughtSignature === "string" ? p.thoughtSignature : undefined;
      if (p.thought === true && typeof p.text === "string") {
        parts.push({ kind: "thinking", text: p.text, ...(sig ? { signature: sig } : {}) });
      } else if (typeof p.text === "string") {
        parts.push({ kind: "text", text: p.text });
      } else if (p.inlineData || p.inline_data) {
        const inline = (p.inlineData ?? p.inline_data) as Record<string, unknown>;
        const mimeType = asString(inline.mimeType ?? inline.mime_type).trim();
        const data = asString(inline.data).trim();
        if (!mimeType || !data) {
          throw new GatewayValidationError("INVALID_MULTIMODAL_PART", "Gemini inlineData 缺少 mimeType 或 data");
        }
        if (mimeType.toLowerCase().startsWith("image/")) {
          parts.push({ kind: "image", source: { type: "base64", mediaType: mimeType, data } });
        } else {
          parts.push({ kind: "document", source: { type: "base64", mediaType: mimeType, data } });
        }
      } else if (p.fileData || p.file_data) {
        const file = (p.fileData ?? p.file_data) as Record<string, unknown>;
        const mimeType = asString(file.mimeType ?? file.mime_type).trim() || undefined;
        const fileUri = asString(file.fileUri ?? file.file_uri).trim();
        if (!fileUri) {
          throw new GatewayValidationError("INVALID_MULTIMODAL_PART", "Gemini fileData 缺少 fileUri");
        }
        if (mimeType?.toLowerCase().startsWith("image/")) {
          parts.push({ kind: "image", source: { type: "url", url: fileUri, mediaType: mimeType } });
        } else {
          parts.push({ kind: "document", source: { type: "url", url: fileUri, ...(mimeType ? { mediaType: mimeType } : {}) } });
        }
      } else if (p.functionCall && typeof p.functionCall === "object") {
        const fc = p.functionCall as Record<string, unknown>;
        syntheticCallCounter += 1;
        const name = asString(fc.name);
        const callId = asString(fc.id) || `call_${syntheticCallCounter}`;
        const queue = nameToLastId.get(name) ?? [];
        queue.push(callId);
        nameToLastId.set(name, queue);
        parts.push({
          kind: "tool_call",
          id: callId,
          name,
          argumentsJson: JSON.stringify(fc.args ?? {}),
          ...(sig ? { signature: sig } : {}),
        });
      } else if (p.functionResponse && typeof p.functionResponse === "object") {
        const fr = p.functionResponse as Record<string, unknown>;
        const name = asString(fr.name);
        const queue = nameToLastId.get(name);
        const matchedId = asString(fr.id) || queue?.shift() || `call_${syntheticCallCounter || 1}`;
        const resp = fr.response;
        const content =
          resp && typeof resp === "object" && typeof (resp as Record<string, unknown>).result === "string"
            ? ((resp as Record<string, unknown>).result as string)
            : typeof resp === "string"
              ? resp
              : JSON.stringify(resp ?? {});
        parts.push({ kind: "tool_result", toolCallId: matchedId, name, content });
      }
    }
    const isAllToolResults = parts.length > 0 && parts.every((p) => p.kind === "tool_result");
    messages.push({ role: isAllToolResults ? "tool" : role, parts });
  }

  const tools: CanonicalToolDefinition[] = []; // 提取 functionDeclarations
  if (Array.isArray(body.tools)) {
    for (const toolGroup of body.tools) {
      const decls = (toolGroup as Record<string, unknown>)?.functionDeclarations;
      if (!Array.isArray(decls)) continue;
      for (const d of decls) {
        const rec = (d ?? {}) as Record<string, unknown>;
        const name = asString(rec.name);
        if (!name) continue;
        tools.push({
          name,
          ...(typeof rec.description === "string" ? { description: rec.description } : {}),
          parameters: (rec.parameters as Record<string, unknown>) ?? { type: "object", properties: {} },
        });
      }
    }
  }
  const genCfg = (body.generationConfig ?? {}) as Record<string, unknown>; // 读取生成参数
  const thinkingCfg = (genCfg.thinkingConfig ?? {}) as Record<string, unknown>;
  const level = asString(thinkingCfg.thinkingLevel).toLowerCase();
  const toolChoice = decodeToolChoice("gemini", body.toolConfig);
  const responseFormat = decodeResponseFormat("gemini", body);
  const stopSequences = decodeStopSequences(genCfg.stopSequences);
  return {
    sourceProtocol: "gemini",
    model: routeModelFromPath || asString(body.model) || "",
    stream: streamFromPath === true,
    ...(system ? { system } : {}),
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...(responseFormat ? { responseFormat } : {}),
    ...(typeof genCfg.maxOutputTokens === "number" ? { maxTokens: genCfg.maxOutputTokens } : {}),
    ...(typeof genCfg.temperature === "number" ? { temperature: genCfg.temperature } : {}),
    ...(typeof genCfg.topP === "number" ? { topP: genCfg.topP } : {}),
    ...(stopSequences ? { stopSequences } : {}),
    ...(level ? { reasoningEffort: level } : {}),
    ...(typeof thinkingCfg.includeThoughts === "boolean" ? { geminiIncludeThoughts: thinkingCfg.includeThoughts } : {}),
    ...(thinkingCfg.includeThoughts === true || typeof thinkingCfg.thinkingBudget === "number"
      ? { thinkingEnabled: true }
      : {}),
    ...(typeof thinkingCfg.thinkingBudget === "number" ? { thinkingBudgetTokens: thinkingCfg.thinkingBudget } : {}),
  };
}

// ==================== 二、上游请求编码：CanonicalRequest -> 4 种线协议 ====================

export interface EncodedUpstreamRequest { // 编码后的上游路径、协议查询选项、请求头与 JSON 体
  path: string; // 相对 baseUrl 的纯目标路径（不含查询串）
  query?: Record<string, string>; // 改动原因：将协议级查询选项（如 Gemini 流式 alt=sse）与 pathname 显式分离；影响范围：codecs.ts 与 gateway.ts
  headers: Record<string, string>; // 协议特有头（不含鉴权头，由网关层统一注入）
  body: Record<string, unknown>; // 序列化前的请求 JSON 对象
}

export function encodeUpstreamRequest( // 将 CanonicalRequest 编码为目标上游线协议请求，并按签名缓存安全回填/降级（无法承载的多模态块显式抛 400）
  targetProtocol: ProviderProtocol,
  req: CanonicalRequest,
  upstreamModel: string,
  sigCache?: ThinkingSignatureCache,
): EncodedUpstreamRequest {
  const orderedMessages = fixToolUseOrdering(req.messages); // 先对所有跨协议工具调用顺序做统一规范化

  if (targetProtocol === "openai_chat") { // 1. 编码为 OpenAI Chat Completions 请求
    const outMessages: Array<Record<string, unknown>> = [];
    if (req.system) {
      outMessages.push({ role: "system", content: req.system });
    }
    for (const msg of orderedMessages) {
      if (msg.role === "tool") {
        for (const p of msg.parts) {
          if (p.kind !== "tool_result") continue;
          if (hasMultimodalPart(p.parts)) { // 严禁静默丢弃工具结果中的图片/文档块
            throw new GatewayValidationError(
              "UNSUPPORTED_MULTIMODAL_TARGET",
              "OpenAI Chat role=tool 消息不支持承载图片或文档多模态内容",
            );
          }
          outMessages.push({
            role: "tool",
            tool_call_id: p.toolCallId,
            ...(p.name ? { name: p.name } : {}),
            content: p.content,
          });
        }
        continue;
      }
      if (msg.role === "assistant") {
        if (hasMultimodalPart(msg.parts)) {
          throw new GatewayValidationError(
            "UNSUPPORTED_MULTIMODAL_TARGET",
            "OpenAI Chat assistant 历史消息不支持承载图片或文档多模态块",
          );
        }
        const text = msg.parts
          .filter((p): p is Extract<CanonicalPart, { kind: "text" }> => p.kind === "text")
          .map((p) => p.text)
          .join("");
        const toolCalls = msg.parts
          .filter((p): p is Extract<CanonicalPart, { kind: "tool_call" }> => p.kind === "tool_call")
          .map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.argumentsJson },
          }));
        outMessages.push({
          role: "assistant",
          content: text || (toolCalls.length > 0 ? null : ""),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });
        continue;
      }
      if (hasMultimodalPart(msg.parts)) {
        const blocks: Array<Record<string, unknown>> = [];
        for (const p of msg.parts) {
          if (p.kind === "text") {
            if (p.text) blocks.push({ type: "text", text: p.text });
          } else if (p.kind === "image") {
            const url =
              p.source.type === "base64"
                ? toDataUri(p.source.mediaType, p.source.data)
                : assertHttpMediaUrl(p.source.url, "OpenAI Chat");
            blocks.push({
              type: "image_url",
              image_url: { url, ...(p.detail ? { detail: p.detail } : {}) },
            });
          } else if (p.kind === "document") {
            if (p.source.type === "base64") {
              const filename = p.filename ?? p.title;
              blocks.push({
                type: "file",
                file: {
                  file_data: toDataUri(p.source.mediaType, p.source.data),
                  ...(filename ? { filename } : {}),
                },
              });
            } else if (p.source.type === "text") {
              blocks.push({
                type: "text",
                text: p.title ? `[${p.title}]\n${p.source.text}` : p.source.text,
              });
            } else {
              throw new GatewayValidationError(
                "UNSUPPORTED_MULTIMODAL_TARGET",
                "OpenAI Chat 不支持直接转发远程 URL 形式的文档块，请提供 base64 file_data",
              );
            }
          }
        }
        outMessages.push({ role: msg.role === "system" ? "system" : "user", content: blocks });
      } else {
        const text = msg.parts
          .filter((p): p is Extract<CanonicalPart, { kind: "text" }> => p.kind === "text")
          .map((p) => p.text)
          .join("");
        outMessages.push({ role: msg.role === "system" ? "system" : "user", content: text });
      }
    }

    const encodedChoice = encodeToolChoice("openai_chat", req.toolChoice);
    let encodedResponseFormat: Record<string, unknown> | undefined;
    if (req.responseFormat) {
      if (req.responseFormat.type === "text") encodedResponseFormat = { type: "text" };
      else if (req.responseFormat.type === "json_object") encodedResponseFormat = { type: "json_object" };
      else {
        encodedResponseFormat = {
          type: "json_schema",
          json_schema: {
            name: req.responseFormat.name,
            schema: req.responseFormat.schema,
            ...(req.responseFormat.strict !== undefined ? { strict: req.responseFormat.strict } : {}),
            ...(req.responseFormat.description ? { description: req.responseFormat.description } : {}),
          },
        };
      }
    }

    const body: Record<string, unknown> = {
      model: upstreamModel,
      messages: outMessages,
      stream: req.stream,
      ...(req.stream ? { stream_options: { include_usage: true } } : {}),
      ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.topP !== undefined ? { top_p: req.topP } : {}),
      ...(req.stopSequences && req.stopSequences.length > 0 ? { stop: req.stopSequences } : {}),
      ...(req.reasoningEffort ? { reasoning_effort: req.reasoningEffort } : {}),
      ...(encodedChoice !== undefined ? { tool_choice: encodedChoice } : {}),
      ...(encodedResponseFormat ? { response_format: encodedResponseFormat } : {}),
      ...(req.tools && req.tools.length > 0
        ? {
            tools: req.tools.map((t) => ({
              type: "function",
              function: {
                name: t.name,
                ...(t.description ? { description: t.description } : {}),
                parameters: t.parameters,
              },
            })),
          }
        : {}),
    };
    return { path: "/v1/chat/completions", headers: { "content-type": "application/json" }, body };
  }

  if (targetProtocol === "openai_responses") { // 2. 编码为 OpenAI Responses API 请求
    const input: Array<Record<string, unknown>> = [];
    for (const msg of orderedMessages) {
      if (msg.role === "tool") {
        for (const p of msg.parts) {
          if (p.kind !== "tool_result") continue;
          if (hasMultimodalPart(p.parts)) {
            throw new GatewayValidationError(
              "UNSUPPORTED_MULTIMODAL_TARGET",
              "OpenAI Responses function_call_output 不支持直接承载图片或文档多模态块",
            );
          }
          input.push({ type: "function_call_output", call_id: p.toolCallId, output: p.content });
        }
        continue;
      }
      if (msg.role === "assistant") {
        if (hasMultimodalPart(msg.parts)) {
          throw new GatewayValidationError(
            "UNSUPPORTED_MULTIMODAL_TARGET",
            "OpenAI Responses assistant 历史消息不支持承载图片或文档多模态块",
          );
        }
        for (const p of msg.parts) {
          if (p.kind === "sealed" && p.sealedBy === "responses") {
            input.push({ type: "reasoning", encrypted_content: p.data, summary: [] });
          } else if (p.kind === "tool_call") {
            input.push({ type: "function_call", call_id: p.id, name: p.name, arguments: p.argumentsJson });
          } else if (p.kind === "text" && p.text) {
            input.push({
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: p.text }],
            });
          }
        }
        continue;
      }
      if (hasMultimodalPart(msg.parts)) {
        const blocks: Array<Record<string, unknown>> = [];
        for (const p of msg.parts) {
          if (p.kind === "text") {
            if (p.text) blocks.push({ type: "input_text", text: p.text });
          } else if (p.kind === "image") {
            const url =
              p.source.type === "base64"
                ? toDataUri(p.source.mediaType, p.source.data)
                : assertHttpMediaUrl(p.source.url, "OpenAI Responses");
            blocks.push({
              type: "input_image",
              image_url: url,
              ...(p.detail ? { detail: p.detail } : {}),
            });
          } else if (p.kind === "document") {
            const filename = p.filename ?? p.title;
            if (p.source.type === "base64") {
              blocks.push({
                type: "input_file",
                file_data: toDataUri(p.source.mediaType, p.source.data),
                ...(filename ? { filename } : {}),
              });
            } else if (p.source.type === "url") {
              blocks.push({
                type: "input_file",
                file_url: assertHttpMediaUrl(p.source.url, "OpenAI Responses"),
                ...(filename ? { filename } : {}),
              });
            } else {
              blocks.push({
                type: "input_text",
                text: p.title ? `[${p.title}]\n${p.source.text}` : p.source.text,
              });
            }
          }
        }
        input.push({ type: "message", role: msg.role === "system" ? "developer" : "user", content: blocks });
      } else {
        const text = msg.parts
          .filter((p): p is Extract<CanonicalPart, { kind: "text" }> => p.kind === "text")
          .map((p) => p.text)
          .join("");
        input.push({ role: msg.role === "system" ? "developer" : "user", content: text });
      }
    }
    const encodedChoice = encodeToolChoice("openai_responses", req.toolChoice);
    let encodedTextFormat: Record<string, unknown> | undefined;
    if (req.responseFormat) {
      if (req.responseFormat.type === "text") encodedTextFormat = { type: "text" };
      else if (req.responseFormat.type === "json_object") encodedTextFormat = { type: "json_object" };
      else {
        encodedTextFormat = {
          type: "json_schema",
          name: req.responseFormat.name,
          schema: req.responseFormat.schema,
          ...(req.responseFormat.strict !== undefined ? { strict: req.responseFormat.strict } : {}),
          ...(req.responseFormat.description ? { description: req.responseFormat.description } : {}),
        };
      }
    }
    const body: Record<string, unknown> = {
      model: upstreamModel,
      input,
      stream: req.stream,
      ...(req.system ? { instructions: req.system } : {}),
      ...(req.maxTokens !== undefined ? { max_output_tokens: req.maxTokens } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.topP !== undefined ? { top_p: req.topP } : {}),
      ...(req.reasoningEffort ? { reasoning: { effort: req.reasoningEffort } } : {}),
      ...(encodedChoice !== undefined ? { tool_choice: encodedChoice } : {}),
      ...(encodedTextFormat ? { text: { format: encodedTextFormat } } : {}),
      ...(req.tools && req.tools.length > 0
        ? {
            tools: req.tools.map((t) => ({
              type: "function",
              name: t.name,
              ...(t.description ? { description: t.description } : {}),
              parameters: t.parameters,
            })),
          }
        : {}),
    };
    return { path: "/v1/responses", headers: { "content-type": "application/json" }, body };
  }

  if (targetProtocol === "anthropic_messages") { // 3. 编码为 Anthropic Messages 请求（严格 tool 配对、多模态、cache_control 与 thinking 签名回填）
    const outMessages: Array<Record<string, unknown>> = [];
    for (const msg of orderedMessages) {
      if (msg.role === "tool") {
        const blocks = msg.parts
          .filter((p): p is Extract<CanonicalPart, { kind: "tool_result" }> => p.kind === "tool_result")
          .map((p, idx) => {
            const cc = serializeCacheControl(p.cacheControl);
            const encodedContent =
              p.parts && p.parts.length > 0
                ? p.parts
                    .map((nested) => encodePartForAnthropic(nested))
                    .filter((item): item is Record<string, unknown> => item !== null)
                : p.content;
            return {
              type: "tool_result",
              tool_use_id: sanitizeToolResultId(p.toolCallId, idx),
              content: encodedContent,
              ...(p.isError ? { is_error: true } : {}),
              ...(cc ? { cache_control: cc } : {}),
            };
          });
        if (blocks.length > 0) {
          outMessages.push({ role: "user", content: blocks });
        }
        continue;
      }
      if (msg.role === "assistant") {
        const blocks: Array<Record<string, unknown>> = [];
        let hasSignedThinking = false;
        for (const p of msg.parts) {
          if (p.kind === "thinking") {
            const resolvedSig = p.signature ?? sigCache?.get(`anthropic:thinking:${p.text}`)?.signature; // 优先原签名，缺失时从内存 LRU 缓存按文本回填绑定签名
            if (resolvedSig) { // 仅带有效签名的 thinking 块原样回传 Anthropic（重启清空后安全降级省略）
              blocks.push({ type: "thinking", thinking: p.text, signature: resolvedSig });
              hasSignedThinking = true;
            }
          } else if (p.kind === "sealed" && p.sealedBy === "anthropic") {
            blocks.push({ type: "redacted_thinking", data: p.data });
            hasSignedThinking = true;
          }
        }
        if (!hasSignedThinking && sigCache) { // 若客户端不感知签名（如 OpenAI Chat 多轮工具调用），尝试按 tool_call ID 从缓存安全回填
          for (const p of msg.parts) {
            if (p.kind !== "tool_call") continue;
            const cached = sigCache.get(`anthropic:${p.id}`);
            if (cached) {
              blocks.unshift({
                type: "thinking",
                thinking: cached.thinkingText ?? "",
                signature: cached.signature,
              });
              hasSignedThinking = true;
              break;
            }
          }
        }
        for (let idx = 0; idx < msg.parts.length; idx += 1) {
          const p = msg.parts[idx]!;
          if (p.kind === "text" && p.text) {
            const cc = serializeCacheControl(p.cacheControl);
            blocks.push({ type: "text", text: p.text, ...(cc ? { cache_control: cc } : {}) });
          } else if (p.kind === "tool_call") {
            blocks.push({
              type: "tool_use",
              id: sanitizeToolResultId(p.id, idx),
              name: p.name,
              input: safeJsonParse(p.argumentsJson),
            });
          } else if (p.kind === "image" || p.kind === "document") {
            const encodedBlk = encodePartForAnthropic(p);
            if (encodedBlk) blocks.push(encodedBlk);
          }
        }
        if (blocks.length > 0) {
          outMessages.push({ role: "assistant", content: blocks });
        }
        continue;
      }
      const needsBlocks =
        hasMultimodalPart(msg.parts) ||
        msg.parts.some((p) => "cacheControl" in p && p.cacheControl !== undefined);
      if (needsBlocks) {
        const blocks = msg.parts
          .map((p) => encodePartForAnthropic(p))
          .filter((item): item is Record<string, unknown> => item !== null);
        outMessages.push({ role: "user", content: blocks });
      } else {
        const text = msg.parts
          .filter((p): p is Extract<CanonicalPart, { kind: "text" }> => p.kind === "text")
          .map((p) => p.text)
          .join("");
        outMessages.push({ role: "user", content: text });
      }
    }

    const systemPayload =
      req.systemParts && req.systemParts.length > 0
        ? req.systemParts.map((sp) => {
            const cc = serializeCacheControl(sp.cacheControl);
            return { type: "text", text: sp.text, ...(cc ? { cache_control: cc } : {}) };
          })
        : req.system;
    const encodedChoice = encodeToolChoice("anthropic_messages", req.toolChoice);
    let outputConfig: Record<string, unknown> | undefined;
    if (req.responseFormat) {
      if (req.responseFormat.type === "json_schema") {
        outputConfig = { format: { type: "json_schema", schema: req.responseFormat.schema } };
      } else if (req.responseFormat.type === "json_object") {
        outputConfig = { format: { type: "json_schema", schema: { type: "object", additionalProperties: true } } };
      }
    }

    // effort 与结构化输出同属 output_config。跨协议只传目标支持的档位。
    const effort = req.reasoningEffort;
    if (effort && (req.sourceProtocol === "anthropic_messages" || ["low", "medium", "high", "max"].includes(effort))) {
      outputConfig = { ...outputConfig, effort };
    }

    const body: Record<string, unknown> = {
      model: upstreamModel,
      max_tokens: req.maxTokens ?? 4096,
      stream: req.stream,
      messages: outMessages,
      ...(systemPayload !== undefined ? { system: systemPayload } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.topP !== undefined ? { top_p: req.topP } : {}),
      ...(req.stopSequences && req.stopSequences.length > 0 ? { stop_sequences: req.stopSequences } : {}),
      ...(encodedChoice !== undefined ? { tool_choice: encodedChoice } : {}),
      ...(outputConfig ? { output_config: outputConfig } : {}),
      ...(req.anthropicThinkingMode
        ? { thinking: { type: req.anthropicThinkingMode } }
        : req.thinkingEnabled
        ? { thinking: { type: "enabled", budget_tokens: req.thinkingBudgetTokens ?? 1024 } }
        : {}),
      ...(req.tools && req.tools.length > 0
        ? {
            tools: req.tools.map((t) => {
              const cc = serializeCacheControl(t.cacheControl);
              return {
                name: t.name,
                ...(t.description ? { description: t.description } : {}),
                input_schema: t.parameters,
                ...(cc ? { cache_control: cc } : {}),
              };
            }),
          }
        : {}),
    };
    return {
      path: "/v1/messages",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body,
    };
  }

  // 4. 编码为 Gemini GenerateContent 请求（含多模态严格校验、Schema 清洗、toolConfig 与 thoughtSignature 回填）
  const idToName = new Map<string, string>(); // 追踪 tool_call ID -> 函数名，供 tool_result 补全 functionResponse.name
  for (const msg of orderedMessages) {
    for (const p of msg.parts) {
      if (p.kind === "tool_call") idToName.set(p.id, p.name);
    }
  }
  const contents: Array<Record<string, unknown>> = [];
  for (const msg of orderedMessages) {
    const parts: Array<Record<string, unknown>> = [];
    for (const p of msg.parts) {
      if (p.kind === "thinking") {
        if (p.signature) {
          parts.push({ thought: true, text: p.text, thoughtSignature: p.signature });
        }
      } else if (p.kind === "text" && p.text) {
        parts.push({ text: p.text });
      } else if (p.kind === "image") {
        if (p.source.type === "base64") {
          if (!isGeminiSupportedInlineMime(p.source.mediaType)) {
            throw new GatewayValidationError(
              "UNSUPPORTED_MEDIA_TYPE",
              `Gemini inlineData 不支持的图片 MIME 类型: ${p.source.mediaType}`,
            );
          }
          parts.push({ inlineData: { mimeType: p.source.mediaType, data: p.source.data } });
        } else {
          if (!isGeminiSupportedFileUri(p.source.url)) { // 严禁静默丢弃或误发普通外部 HTTP URL 给 Gemini
            throw new GatewayValidationError(
              "UNSUPPORTED_MULTIMODAL_TARGET",
              "Gemini 不支持普通外部 HTTP(S) 图片 URL，请转换为 base64 inlineData 或使用 gs:// / Gemini File API URI",
            );
          }
          parts.push({
            fileData: {
              mimeType: p.source.mediaType ?? inferMimeTypeFromFilename(p.source.url),
              fileUri: p.source.url,
            },
          });
        }
      } else if (p.kind === "document") {
        if (p.source.type === "base64") {
          if (!isGeminiSupportedInlineMime(p.source.mediaType)) {
            throw new GatewayValidationError(
              "UNSUPPORTED_MEDIA_TYPE",
              `Gemini inlineData 不支持的文档 MIME 类型: ${p.source.mediaType}`,
            );
          }
          parts.push({ inlineData: { mimeType: p.source.mediaType, data: p.source.data } });
        } else if (p.source.type === "text") {
          parts.push({ text: p.title ? `[${p.title}]\n${p.source.text}` : p.source.text });
        } else {
          if (!isGeminiSupportedFileUri(p.source.url)) {
            throw new GatewayValidationError(
              "UNSUPPORTED_MULTIMODAL_TARGET",
              "Gemini 不支持普通外部 HTTP(S) 文档 URL，请提供 base64 inlineData 或使用 gs:// / Gemini File API URI",
            );
          }
          parts.push({
            fileData: {
              mimeType: p.source.mediaType ?? inferMimeTypeFromFilename(p.source.url),
              fileUri: p.source.url,
            },
          });
        }
      } else if (p.kind === "tool_call") {
        const cachedSig = p.signature ?? sigCache?.get(`gemini:${p.id}`)?.signature;
        parts.push({
          functionCall: { id: p.id, name: p.name, args: safeJsonParse(p.argumentsJson) },
          ...(cachedSig ? { thoughtSignature: cachedSig } : {}),
        });
      } else if (p.kind === "tool_result") {
        if (hasMultimodalPart(p.parts)) {
          throw new GatewayValidationError(
            "UNSUPPORTED_MULTIMODAL_TARGET",
            "Gemini functionResponse 不支持承载图片或文档多模态块",
          );
        }
        parts.push({
          functionResponse: {
            id: p.toolCallId,
            name: p.name ?? idToName.get(p.toolCallId) ?? "tool",
            response: { result: p.content },
          },
        });
      }
    }
    if (parts.length > 0) {
      contents.push({ role: msg.role === "assistant" ? "model" : "user", parts });
    }
  }
  const genConfig: Record<string, unknown> = {};
  if (req.maxTokens !== undefined) genConfig.maxOutputTokens = req.maxTokens;
  if (req.temperature !== undefined) genConfig.temperature = req.temperature;
  if (req.topP !== undefined) genConfig.topP = req.topP;
  if (req.stopSequences && req.stopSequences.length > 0) genConfig.stopSequences = req.stopSequences;
  if (req.responseFormat) {
    if (req.responseFormat.type === "json_schema") {
      genConfig.responseMimeType = "application/json";
      genConfig.responseSchema = cleanSchemaForGemini(req.responseFormat.schema);
    } else if (req.responseFormat.type === "json_object") {
      genConfig.responseMimeType = "application/json";
    } else if (req.responseFormat.type === "text") {
      genConfig.responseMimeType = "text/plain";
    }
  }
  // 档位和 token 预算互斥。单独传入档位不应自动请求返回思考摘要。
  const level = req.reasoningEffort?.toLowerCase();
  const useLevel = level && req.thinkingBudgetTokens === undefined &&
    (req.sourceProtocol === "gemini" || ["minimal", "low", "medium", "high"].includes(level));
  const includeThoughts = req.sourceProtocol === "gemini" ? req.geminiIncludeThoughts : req.thinkingEnabled;
  if (req.thinkingEnabled || useLevel || includeThoughts !== undefined) {
    genConfig.thinkingConfig = {
      ...(includeThoughts !== undefined ? { includeThoughts } : {}),
      ...(useLevel ? { thinkingLevel: level.toUpperCase() } : {}),
      ...(req.thinkingBudgetTokens !== undefined ? { thinkingBudget: req.thinkingBudgetTokens } : {}),
    };
  }
  const encodedToolConfig = encodeToolChoice("gemini", req.toolChoice);
  const body: Record<string, unknown> = {
    contents,
    ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
    ...(Object.keys(genConfig).length > 0 ? { generationConfig: genConfig } : {}),
    ...(encodedToolConfig ? { toolConfig: encodedToolConfig } : {}),
    ...(req.tools && req.tools.length > 0
      ? {
          tools: [
            {
              functionDeclarations: req.tools.map((t) => ({
                name: t.name,
                ...(t.description ? { description: t.description } : {}),
                parameters: cleanSchemaForGemini(t.parameters),
              })),
            },
          ],
        }
      : {}),
  };
  const actionSuffix = req.stream ? ":streamGenerateContent" : ":generateContent"; // 动作后缀仅含纯路径片段
  return {
    path: `/v1beta/models/${encodeURIComponent(upstreamModel)}${actionSuffix}`, // 纯动作 pathname，避免被拼接转义为 %3F
    ...(req.stream ? { query: { alt: "sse" } } : {}), // 改动原因：Gemini 流式查询选项 alt=sse 改由 query 字段单独传递；影响范围：codecs.ts
    headers: { "content-type": "application/json" },
    body,
  };
}

// ==================== 三、上游非流式响应解码：4 种线协议 -> CanonicalResponse ====================

export function decodeUpstreamResponse( // 将上游非流式完整响应解码为 CanonicalResponse 并写入签名缓存
  upstreamProtocol: ProviderProtocol,
  body: Record<string, unknown>,
  fallbackModel: string,
  sigCache?: ThinkingSignatureCache,
): CanonicalResponse {
  if (upstreamProtocol === "openai_chat") {
    const choice = (Array.isArray(body.choices) ? body.choices[0] : {}) as Record<string, unknown>;
    const msg = (choice?.message ?? {}) as Record<string, unknown>;
    const parts: CanonicalPart[] = [];
    if (typeof msg.reasoning_content === "string" && msg.reasoning_content) {
      parts.push({ kind: "thinking", text: msg.reasoning_content });
    }
    if (typeof msg.content === "string" && msg.content) {
      parts.push({ kind: "text", text: msg.content });
    }
    if (Array.isArray(msg.tool_calls)) {
      for (let i = 0; i < msg.tool_calls.length; i += 1) {
        const tc = msg.tool_calls[i] as Record<string, unknown>;
        const fn = (tc.function ?? {}) as Record<string, unknown>;
        parts.push({
          kind: "tool_call",
          id: asString(tc.id) || `call_${i + 1}`,
          name: asString(fn.name),
          argumentsJson: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        });
      }
    }
    const u = (body.usage ?? {}) as Record<string, unknown>;
    return {
      id: asString(body.id) || `chatcmpl_${crypto.randomBytes(6).toString("hex")}`,
      model: asString(body.model) || fallbackModel,
      parts,
      stopReason: mapStopReasonFromOpenAI(choice?.finish_reason),
      usage: decodeUsageByProtocol("openai_chat", u),
    };
  }

  if (upstreamProtocol === "openai_responses") {
    const parts: CanonicalPart[] = [];
    let hasTools = false;
    const output = Array.isArray(body.output) ? body.output : [];
    for (let i = 0; i < output.length; i += 1) {
      const item = output[i] as Record<string, unknown>;
      const type = asString(item?.type);
      if (type === "message" && Array.isArray(item.content)) {
        for (const c of item.content as Array<Record<string, unknown>>) {
          if (typeof c.text === "string" && c.text) parts.push({ kind: "text", text: c.text });
        }
      } else if (type === "function_call") {
        hasTools = true;
        parts.push({
          kind: "tool_call",
          id: asString(item.call_id) || asString(item.id) || `call_${i + 1}`,
          name: asString(item.name),
          argumentsJson: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
        });
      } else if (type === "reasoning") {
        if (typeof item.encrypted_content === "string" && item.encrypted_content) {
          parts.push({ kind: "sealed", data: item.encrypted_content, sealedBy: "responses" });
        }
        if (Array.isArray(item.summary)) {
          const sumText = extractTextFromContent(item.summary);
          if (sumText) parts.push({ kind: "thinking", text: sumText });
        }
      }
    }
    const u = (body.usage ?? {}) as Record<string, unknown>;
    const stopReason: CanonicalStopReason =
      body.status === "incomplete" ? "length" : hasTools ? "tool_calls" : "stop";
    return {
      id: asString(body.id) || `resp_${crypto.randomBytes(6).toString("hex")}`,
      model: asString(body.model) || fallbackModel,
      parts,
      stopReason,
      usage: decodeUsageByProtocol("openai_responses", u),
    };
  }

  if (upstreamProtocol === "anthropic_messages") {
    const parts: CanonicalPart[] = [];
    let lastThinkingSig: { signature: string; thinkingText: string } | undefined;
    const content = Array.isArray(body.content) ? body.content : [];
    for (let i = 0; i < content.length; i += 1) {
      const blk = content[i] as Record<string, unknown>;
      const type = asString(blk?.type);
      if (type === "thinking") {
        const text = asString(blk.thinking);
        const signature = typeof blk.signature === "string" ? blk.signature : undefined;
        parts.push({ kind: "thinking", text, ...(signature ? { signature } : {}) });
        if (signature) {
          lastThinkingSig = { signature, thinkingText: text };
          if (sigCache && text) { // 同时按 thinking 文本缓存绑定签名，支持无工具调用的多轮续传回填
            sigCache.set(`anthropic:thinking:${text}`, signature, text);
          }
        }
      } else if (type === "redacted_thinking") {
        parts.push({ kind: "sealed", data: asString(blk.data), sealedBy: "anthropic" });
      } else if (type === "text") {
        parts.push({ kind: "text", text: asString(blk.text) });
      } else if (type === "tool_use") {
        const id = asString(blk.id) || `call_${i + 1}`;
        if (lastThinkingSig && sigCache) { // 将 thinking 签名按 tool_call ID 缓存以便跨协议下一轮回填
          sigCache.set(`anthropic:${id}`, lastThinkingSig.signature, lastThinkingSig.thinkingText);
        }
        parts.push({
          kind: "tool_call",
          id,
          name: asString(blk.name),
          argumentsJson: JSON.stringify(blk.input ?? {}),
        });
      }
    }
    const u = (body.usage ?? {}) as Record<string, unknown>;
    return {
      id: asString(body.id) || `msg_${crypto.randomBytes(6).toString("hex")}`,
      model: asString(body.model) || fallbackModel,
      parts,
      stopReason: mapStopReasonFromAnthropic(body.stop_reason),
      usage: decodeUsageByProtocol("anthropic_messages", u),
    };
  }

  // Gemini GenerateContent 非流式响应解码
  const candidate = (Array.isArray(body.candidates) ? body.candidates[0] : {}) as Record<string, unknown>;
  const contentObj = (candidate?.content ?? {}) as Record<string, unknown>;
  const rawParts = Array.isArray(contentObj.parts) ? contentObj.parts : [];
  const parts: CanonicalPart[] = [];
  let toolCount = 0;
  let lastThoughtSig: string | undefined;
  for (const rp of rawParts) {
    if (!rp || typeof rp !== "object") continue;
    const p = rp as Record<string, unknown>;
    const sig = typeof p.thoughtSignature === "string" ? p.thoughtSignature : undefined;
    if (sig) lastThoughtSig = sig;
    if (p.thought === true && typeof p.text === "string") {
      parts.push({ kind: "thinking", text: p.text, ...(sig ? { signature: sig } : {}) });
    } else if (typeof p.text === "string") {
      parts.push({ kind: "text", text: p.text });
    } else if (p.functionCall && typeof p.functionCall === "object") {
      toolCount += 1;
      const fc = p.functionCall as Record<string, unknown>;
      const id = asString(fc.id) || `call_${toolCount}`;
      const callSig = sig ?? lastThoughtSig;
      if (callSig && sigCache) { // 缓存 Gemini thoughtSignature 供多轮回填
        sigCache.set(`gemini:${id}`, callSig);
      }
      parts.push({
        kind: "tool_call",
        id,
        name: asString(fc.name),
        argumentsJson: JSON.stringify(fc.args ?? {}),
        ...(callSig ? { signature: callSig } : {}),
      });
    }
  }
  const u = (body.usageMetadata ?? {}) as Record<string, unknown>;
  return {
    id: asString(body.responseId) || `gem_${crypto.randomBytes(6).toString("hex")}`,
    model: asString(body.modelVersion) || fallbackModel,
    parts,
    stopReason: mapStopReasonFromGemini(candidate?.finishReason, toolCount > 0),
    usage: decodeUsageByProtocol("gemini", u),
  };
}

// ==================== 四、客户端非流式响应编码：CanonicalResponse -> 4 种线协议 ====================

export function encodeClientResponse( // 将 CanonicalResponse 编码为入站客户端期望的非流式协议 JSON
  clientProtocol: ProviderProtocol,
  resp: CanonicalResponse,
  requestedModel: string,
): Record<string, unknown> {
  const model = requestedModel || resp.model; // 对客户端回显其请求的路由模型别名
  const text = resp.parts
    .filter((p): p is Extract<CanonicalPart, { kind: "text" }> => p.kind === "text")
    .map((p) => p.text)
    .join("");
  const thinkingParts = resp.parts.filter(
    (p): p is Extract<CanonicalPart, { kind: "thinking" }> => p.kind === "thinking",
  );
  const toolCalls = resp.parts.filter(
    (p): p is Extract<CanonicalPart, { kind: "tool_call" }> => p.kind === "tool_call",
  );

  if (clientProtocol === "openai_chat") { // OpenAI Chat 非流式编码（不向不支持签名的客户端泄漏签名）
    const message: Record<string, unknown> = {
      role: "assistant",
      content: text || (toolCalls.length > 0 ? null : ""),
      ...(thinkingParts.length > 0 ? { reasoning_content: thinkingParts.map((t) => t.text).join("") } : {}),
      ...(toolCalls.length > 0
        ? {
            tool_calls: toolCalls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: { name: tc.name, arguments: tc.argumentsJson },
            })),
          }
        : {}),
    };
    return {
      id: resp.id,
      object: "chat.completion",
      model,
      choices: [{ index: 0, message, finish_reason: toOpenAiFinishReason(resp.stopReason) }],
      usage: encodeUsageByProtocol("openai_chat", resp.usage),
    };
  }

  if (clientProtocol === "openai_responses") { // OpenAI Responses 非流式编码
    const output: Array<Record<string, unknown>> = [];
    for (const p of resp.parts) {
      if (p.kind === "sealed" && p.sealedBy === "responses") {
        output.push({ type: "reasoning", id: `rs_${crypto.randomBytes(4).toString("hex")}`, encrypted_content: p.data, summary: [] });
      } else if (p.kind === "thinking" && p.text) {
        output.push({ type: "reasoning", id: `rs_${crypto.randomBytes(4).toString("hex")}`, summary: [{ type: "summary_text", text: p.text }] });
      }
    }
    if (text) {
      output.push({
        type: "message",
        id: `msg_${crypto.randomBytes(4).toString("hex")}`,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text }],
      });
    }
    for (const tc of toolCalls) {
      output.push({
        type: "function_call",
        id: `fc_${tc.id}`,
        call_id: tc.id,
        name: tc.name,
        arguments: tc.argumentsJson,
        status: "completed",
      });
    }
    return {
      id: resp.id,
      object: "response",
      model,
      status: resp.stopReason === "length" ? "incomplete" : "completed",
      output,
      output_text: text,
      usage: encodeUsageByProtocol("openai_responses", resp.usage),
    };
  }

  if (clientProtocol === "anthropic_messages") { // Anthropic Messages 非流式编码（保留合法 thinking/signature 与 sealed）
    const content: Array<Record<string, unknown>> = [];
    for (const p of resp.parts) {
      if (p.kind === "thinking") {
        content.push({
          type: "thinking",
          thinking: p.text,
          ...(p.signature ? { signature: p.signature } : {}),
        });
      } else if (p.kind === "sealed" && p.sealedBy === "anthropic") {
        content.push({ type: "redacted_thinking", data: p.data });
      } else if (p.kind === "text" && p.text) {
        content.push({ type: "text", text: p.text });
      } else if (p.kind === "tool_call") {
        content.push({
          type: "tool_use",
          id: p.id,
          name: p.name,
          input: safeJsonParse(p.argumentsJson),
        });
      }
    }
    return {
      id: resp.id,
      type: "message",
      role: "assistant",
      model,
      content,
      stop_reason: toAnthropicStopReason(resp.stopReason),
      usage: encodeUsageByProtocol("anthropic_messages", resp.usage),
    };
  }

  // Gemini GenerateContent 非流式编码
  const parts: Array<Record<string, unknown>> = [];
  for (const p of resp.parts) {
    if (p.kind === "thinking") {
      parts.push({
        thought: true,
        text: p.text,
        ...(p.signature ? { thoughtSignature: p.signature } : {}),
      });
    } else if (p.kind === "text" && p.text) {
      parts.push({ text: p.text });
    } else if (p.kind === "tool_call") {
      parts.push({
        functionCall: { id: p.id, name: p.name, args: safeJsonParse(p.argumentsJson) },
        ...(p.signature ? { thoughtSignature: p.signature } : {}),
      });
    }
  }
  return {
    responseId: resp.id,
    modelVersion: model,
    candidates: [
      {
        index: 0,
        content: { role: "model", parts },
        finishReason: toGeminiFinishReason(resp.stopReason),
      },
    ],
    usageMetadata: encodeUsageByProtocol("gemini", resp.usage),
  };
}

// ==================== 五、上游流式增量解码器：SSE 消息 -> CanonicalEvent[] ====================

export class UpstreamStreamDecoder { // 状态化增量流解码器（支持 4 种上游协议，零全流缓冲逐事件产出）
  private readonly protocol: ProviderProtocol; // 上游协议
  private readonly sigCache?: ThinkingSignatureCache; // 签名缓存（用于跨协议回填）
  private started = false; // 是否已发 start 事件
  private hasToolCalls = false; // 是否出现过工具调用
  private toolCounter = 0; // 工具局部序号计数器
  private readonly indexToToolId = new Map<number, string>(); // 流块序号 -> tool_call ID
  private readonly itemIdToIndex = new Map<string, number>(); // Responses output item id -> 工具序号
  private readonly escapeStates = new Map<number, JsonStringEscapeState>(); // Responses 拆分参数控制字符转义状态机
  private anthropicInputTokens = 0; // Anthropic message_start 携带的输入 token 数
  private anthropicOutputTokens = 0; // Anthropic message_delta 携带的输出 token 数
  private anthropicCachedTokens: number | undefined; // Anthropic 缓存读取 token 数
  private anthropicCacheCreationTokens: number | undefined; // Anthropic 缓存创建 token 数
  private latestThinkingText = ""; // 当前轮累积的思考正文（配合签名缓存）
  private latestSignature: string | undefined; // 最近收到的签名
  private pendingOpenAiStopReason: CanonicalStopReason | null = null; // 暂存 OpenAI Chat finish_reason，等待后续 usage 尾帧到达后再于 [DONE] 或 flush() 发射 stop
  private terminated = false; // 是否已收到正常终结或错误事件

  constructor(protocol: ProviderProtocol, sigCache?: ThinkingSignatureCache) { // 初始化对应上游协议的流式解码器
    this.protocol = protocol;
    this.sigCache = sigCache;
  }

  isTerminated(): boolean { // 告知网关该流是否已收到协议层正常结束或显式错误（用于识别中途提前 EOF）
    return this.terminated;
  }

  flush(): CanonicalEvent[] { // 流 EOF 兜底：若 OpenAI Chat 上游已发 finish_reason 但省略 [DONE]，发射唯一一次延迟的 stop 事件
    if (this.terminated || this.pendingOpenAiStopReason === null) return [];
    const reason = this.pendingOpenAiStopReason;
    this.pendingOpenAiStopReason = null;
    this.terminated = true;
    return [{ kind: "stop", reason }];
  }

  decodeSseMessage(msg: ParsedSseMessage): CanonicalEvent[] { // 增量处理单条上游 SSE 事件并立即产出零或多个 CanonicalEvent
    const data = msg.data.trim();
    if (!data) return [];
    if (data === "[DONE]") { // OpenAI Chat 流正常终结标记（先消费暂存的 finish_reason，保证 stop 绝不丢也不重复）
      if (this.terminated) return [];
      const reason = this.pendingOpenAiStopReason ?? (this.hasToolCalls ? "tool_calls" : "stop");
      this.pendingOpenAiStopReason = null;
      this.terminated = true;
      return [{ kind: "stop", reason }];
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return []; // 忽略非 JSON 心跳数据
    }

    if (parsed.error && typeof parsed.error === "object") { // 通用协议内结构化错误识别
      const err = parsed.error as Record<string, unknown>;
      this.pendingOpenAiStopReason = null;
      this.terminated = true;
      return [
        {
          kind: "error",
          code: asString(err.code) || asString(err.type) || asString(err.status) || "UPSTREAM_STREAM_ERROR",
          message: asString(err.message) || "Upstream stream error",
        },
      ];
    }

    if (this.protocol === "openai_chat") return this.decodeOpenAiChat(parsed);
    if (this.protocol === "openai_responses") return this.decodeOpenAiResponses(msg.event, parsed);
    if (this.protocol === "anthropic_messages") return this.decodeAnthropic(msg.event, parsed);
    return this.decodeGemini(parsed);
  }

  private decodeOpenAiChat(parsed: Record<string, unknown>): CanonicalEvent[] { // 解码 OpenAI Chat SSE 分片
    const events: CanonicalEvent[] = [];
    if (!this.started) {
      this.started = true;
      events.push({
        kind: "start",
        id: asString(parsed.id) || `chatcmpl_${crypto.randomBytes(6).toString("hex")}`,
        model: asString(parsed.model),
      });
    }
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const choice = choices[0] as Record<string, unknown> | undefined;
    if (choice) {
      const delta = (choice.delta ?? {}) as Record<string, unknown>;
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
        events.push({ kind: "think", delta: delta.reasoning_content });
      }
      if (typeof delta.content === "string" && delta.content.length > 0) {
        events.push({ kind: "text", delta: delta.content });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const rawTc of delta.tool_calls) {
          const tc = rawTc as Record<string, unknown>;
          const idx = typeof tc.index === "number" ? tc.index : this.toolCounter;
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          if (!this.indexToToolId.has(idx) && (typeof tc.id === "string" || typeof fn.name === "string")) {
            const id = asString(tc.id) || `call_${idx + 1}`;
            this.indexToToolId.set(idx, id);
            this.hasToolCalls = true;
            events.push({ kind: "tool_start", index: idx, id, name: asString(fn.name) });
          }
          if (typeof fn.arguments === "string" && fn.arguments.length > 0) {
            events.push({ kind: "tool_args", index: idx, id: this.indexToToolId.get(idx), delta: fn.arguments });
          }
        }
      }
      if (parsed.usage && typeof parsed.usage === "object") { // 若 usage 与 finish_reason 同帧到达，必须先发射 usage 再发射 stop 供下游终结帧携带
        const u = parsed.usage as Record<string, unknown>;
        events.push({
          kind: "usage",
          usage: decodeUsageByProtocol("openai_chat", u),
        });
      }
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        // 标准 OpenAI Chat 流在 finish_reason 帧后还会发送 choices:[], usage 尾帧与 [DONE]，此处仅暂存 stop 原因，延后至 [DONE]/flush 发射
        this.pendingOpenAiStopReason = mapStopReasonFromOpenAI(choice.finish_reason);
      }
    } else if (parsed.usage && typeof parsed.usage === "object") { // 纯 usage 尾帧（choices 为空数组）
      const u = parsed.usage as Record<string, unknown>;
      events.push({
        kind: "usage",
        usage: decodeUsageByProtocol("openai_chat", u),
      });
    }
    return events;
  }

  private decodeOpenAiResponses(eventName: string | undefined, parsed: Record<string, unknown>): CanonicalEvent[] { // 解码 OpenAI Responses SSE 分片（含 JsonStringEscapeState）
    const type = eventName || asString(parsed.type);
    const events: CanonicalEvent[] = [];

    if (type === "response.created" || type === "response.in_progress") {
      if (!this.started) {
        this.started = true;
        const resp = (parsed.response ?? parsed) as Record<string, unknown>;
        events.push({
          kind: "start",
          id: asString(resp.id) || `resp_${crypto.randomBytes(6).toString("hex")}`,
          model: asString(resp.model),
        });
      }
      return events;
    }

    if (type === "response.output_text.delta") {
      const delta = asString(parsed.delta);
      if (delta) events.push({ kind: "text", delta });
      return events;
    }

    if (type === "response.reasoning_summary_text.delta") {
      const delta = asString(parsed.delta);
      if (delta) events.push({ kind: "think", delta });
      return events;
    }

    if (type === "response.output_item.added") {
      const item = (parsed.item ?? {}) as Record<string, unknown>;
      if (item.type === "function_call") {
        const idx = typeof parsed.output_index === "number" ? parsed.output_index : this.toolCounter;
        this.toolCounter = Math.max(this.toolCounter, idx + 1);
        const callId = asString(item.call_id) || asString(item.id) || `call_${idx + 1}`;
        const itemId = asString(item.id) || callId;
        this.indexToToolId.set(idx, callId);
        this.itemIdToIndex.set(itemId, idx);
        this.escapeStates.set(idx, new JsonStringEscapeState());
        this.hasToolCalls = true;
        events.push({ kind: "tool_start", index: idx, id: callId, name: asString(item.name) });
        if (typeof item.arguments === "string" && item.arguments.length > 0) {
          const esc = this.escapeStates.get(idx)!.processChunk(item.arguments);
          if (esc) events.push({ kind: "tool_args", index: idx, id: callId, delta: esc });
        }
      }
      return events;
    }

    if (type === "response.function_call_arguments.delta") {
      const itemId = asString(parsed.item_id);
      const idx =
        typeof parsed.output_index === "number"
          ? parsed.output_index
          : (this.itemIdToIndex.get(itemId) ?? 0);
      let state = this.escapeStates.get(idx);
      if (!state) {
        state = new JsonStringEscapeState();
        this.escapeStates.set(idx, state);
      }
      const rawDelta = asString(parsed.delta);
      const safeDelta = state.processChunk(rawDelta); // 经转义状态机修复跨 chunk 裸控制字符
      if (safeDelta) {
        events.push({ kind: "tool_args", index: idx, id: this.indexToToolId.get(idx), delta: safeDelta });
      }
      return events;
    }

    if (type === "response.output_item.done") {
      const item = (parsed.item ?? {}) as Record<string, unknown>;
      if (item.type === "reasoning" && typeof item.encrypted_content === "string" && item.encrypted_content) {
        events.push({ kind: "sealed", data: item.encrypted_content, sealedBy: "responses" });
      }
      return events;
    }

    if (type === "response.completed" || type === "response.incomplete") {
      const resp = (parsed.response ?? parsed) as Record<string, unknown>;
      if (resp.usage && typeof resp.usage === "object") {
        const u = resp.usage as Record<string, unknown>;
        events.push({
          kind: "usage",
          usage: decodeUsageByProtocol("openai_responses", u),
        });
      }
      this.terminated = true;
      events.push({
        kind: "stop",
        reason: type === "response.incomplete" ? "length" : this.hasToolCalls ? "tool_calls" : "stop",
      });
      return events;
    }

    if (type === "response.failed" || type === "error") {
      const err = (parsed.error ?? (parsed.response as Record<string, unknown> | undefined)?.error ?? {}) as Record<string, unknown>;
      this.terminated = true;
      events.push({
        kind: "error",
        code: asString(err.code) || "RESPONSES_STREAM_ERROR",
        message: asString(err.message) || "Responses stream failed",
      });
    }
    return events;
  }

  private decodeAnthropic(eventName: string | undefined, parsed: Record<string, unknown>): CanonicalEvent[] { // 解码 Anthropic Messages SSE 分片
    const type = eventName || asString(parsed.type);
    const events: CanonicalEvent[] = [];

    if (type === "ping") {
      return [{ kind: "ping" }];
    }
    if (type === "message_start") {
      const msgObj = (parsed.message ?? {}) as Record<string, unknown>;
      this.started = true;
      events.push({
        kind: "start",
        id: asString(msgObj.id) || `msg_${crypto.randomBytes(6).toString("hex")}`,
        model: asString(msgObj.model),
      });
      const u = (msgObj.usage ?? {}) as Record<string, unknown>;
      if (typeof u.input_tokens === "number") {
        this.anthropicInputTokens = u.input_tokens;
      }
      const cacheRead = asNonNegNumber(u.cache_read_input_tokens);
      const cacheCreate = asNonNegNumber(u.cache_creation_input_tokens);
      if (cacheRead !== undefined) this.anthropicCachedTokens = cacheRead;
      if (cacheCreate !== undefined) this.anthropicCacheCreationTokens = cacheCreate;
      return events;
    }
    if (type === "content_block_start") {
      const idx = typeof parsed.index === "number" ? parsed.index : this.toolCounter;
      const blk = (parsed.content_block ?? {}) as Record<string, unknown>;
      const blkType = asString(blk.type);
      if (blkType === "tool_use") {
        const id = asString(blk.id) || `call_${this.toolCounter + 1}`;
        const toolIdx = this.toolCounter;
        this.toolCounter += 1;
        this.indexToToolId.set(idx, id);
        this.itemIdToIndex.set(String(idx), toolIdx);
        this.hasToolCalls = true;
        if (this.latestSignature && this.sigCache) { // 将本轮思考签名绑定到工具调用 ID
          this.sigCache.set(`anthropic:${id}`, this.latestSignature, this.latestThinkingText);
        }
        events.push({ kind: "tool_start", index: toolIdx, id, name: asString(blk.name) });
      } else if (blkType === "redacted_thinking" && typeof blk.data === "string") {
        events.push({ kind: "sealed", data: blk.data, sealedBy: "anthropic" });
      }
      return events;
    }
    if (type === "content_block_delta") {
      const idx = typeof parsed.index === "number" ? parsed.index : 0;
      const delta = (parsed.delta ?? {}) as Record<string, unknown>;
      const dt = asString(delta.type);
      if (dt === "text_delta") {
        const text = asString(delta.text);
        if (text) events.push({ kind: "text", delta: text });
      } else if (dt === "thinking_delta") {
        const think = asString(delta.thinking);
        if (think) {
          this.latestThinkingText += think;
          events.push({ kind: "think", delta: think });
        }
      } else if (dt === "signature_delta") {
        const sig = asString(delta.signature);
        if (sig) {
          this.latestSignature = (this.latestSignature ?? "") + sig;
          events.push({ kind: "signature", signature: sig });
        }
      } else if (dt === "input_json_delta") {
        const pj = asString(delta.partial_json);
        const toolIdx = this.itemIdToIndex.get(String(idx)) ?? 0;
        if (pj) events.push({ kind: "tool_args", index: toolIdx, id: this.indexToToolId.get(idx), delta: pj });
      }
      return events;
    }
    if (type === "message_delta") {
      const delta = (parsed.delta ?? {}) as Record<string, unknown>;
      const u = (parsed.usage ?? {}) as Record<string, unknown>;
      if (typeof u.input_tokens === "number" && u.input_tokens > 0) { // 跨协议流在尾帧补发 input_tokens 时同步更新输入用量
        this.anthropicInputTokens = u.input_tokens;
      }
      const cacheRead = asNonNegNumber(u.cache_read_input_tokens);
      const cacheCreate = asNonNegNumber(u.cache_creation_input_tokens);
      if (cacheRead !== undefined) this.anthropicCachedTokens = cacheRead;
      if (cacheCreate !== undefined) this.anthropicCacheCreationTokens = cacheCreate;
      if (typeof u.output_tokens === "number") {
        this.anthropicOutputTokens = u.output_tokens;
        events.push({
          kind: "usage",
          usage: toUsage(
            this.anthropicInputTokens,
            this.anthropicOutputTokens,
            this.anthropicInputTokens + this.anthropicOutputTokens,
            {
              cachedTokens: this.anthropicCachedTokens,
              cacheCreationTokens: this.anthropicCacheCreationTokens,
            },
          ),
        });
      }
      if (delta.stop_reason !== undefined && delta.stop_reason !== null) {
        this.terminated = true;
        events.push({ kind: "stop", reason: mapStopReasonFromAnthropic(delta.stop_reason) });
      }
      return events;
    }
    if (type === "message_stop") {
      if (!this.terminated) {
        this.terminated = true;
        events.push({ kind: "stop", reason: this.hasToolCalls ? "tool_calls" : "stop" });
      }
      return events;
    }
    if (type === "error") {
      const err = (parsed.error ?? {}) as Record<string, unknown>;
      this.terminated = true;
      events.push({
        kind: "error",
        code: asString(err.type) || asString(err.code) || "ANTHROPIC_STREAM_ERROR",
        message: asString(err.message) || "Anthropic stream error",
      });
    }
    return events;
  }

  private decodeGemini(parsed: Record<string, unknown>): CanonicalEvent[] { // 解码 Gemini streamGenerateContent SSE 分片
    const events: CanonicalEvent[] = [];
    if (!this.started) {
      this.started = true;
      events.push({
        kind: "start",
        id: asString(parsed.responseId) || `gem_${crypto.randomBytes(6).toString("hex")}`,
        model: asString(parsed.modelVersion),
      });
    }
    const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
    const cand = candidates[0] as Record<string, unknown> | undefined;
    if (cand) {
      const content = (cand.content ?? {}) as Record<string, unknown>;
      const rawParts = Array.isArray(content.parts) ? content.parts : [];
      for (const rp of rawParts) {
        if (!rp || typeof rp !== "object") continue;
        const p = rp as Record<string, unknown>;
        const sig = typeof p.thoughtSignature === "string" ? p.thoughtSignature : undefined;
        if (sig) {
          this.latestSignature = sig;
          events.push({ kind: "signature", signature: sig });
        }
        if (p.thought === true && typeof p.text === "string" && p.text.length > 0) {
          events.push({ kind: "think", delta: p.text });
        } else if (typeof p.text === "string" && p.text.length > 0) {
          events.push({ kind: "text", delta: p.text });
        } else if (p.functionCall && typeof p.functionCall === "object") {
          const fc = p.functionCall as Record<string, unknown>;
          const toolIdx = this.toolCounter;
          this.toolCounter += 1;
          const id = asString(fc.id) || `call_${toolIdx + 1}`;
          const callSig = sig ?? this.latestSignature;
          if (callSig && this.sigCache) { // 缓存 Gemini thoughtSignature
            this.sigCache.set(`gemini:${id}`, callSig);
          }
          this.hasToolCalls = true;
          this.indexToToolId.set(toolIdx, id);
          events.push({
            kind: "tool_start",
            index: toolIdx,
            id,
            name: asString(fc.name),
            ...(callSig ? { signature: callSig } : {}),
          });
          const argsStr = JSON.stringify(fc.args ?? {});
          events.push({ kind: "tool_args", index: toolIdx, id, delta: argsStr });
        }
      }
    }
    if (parsed.usageMetadata && typeof parsed.usageMetadata === "object") {
      const u = parsed.usageMetadata as Record<string, unknown>;
      events.push({
        kind: "usage",
        usage: decodeUsageByProtocol("gemini", u),
      });
    }
    if (cand && cand.finishReason !== undefined && cand.finishReason !== null) {
      this.terminated = true;
      events.push({ kind: "stop", reason: mapStopReasonFromGemini(cand.finishReason, this.hasToolCalls) });
    }
    return events;
  }
}

// ==================== 六、客户端流式增量编码器：CanonicalEvent -> 4 种 SSE 线帧 ====================

export class ClientStreamEncoder { // 状态化客户端 SSE 编码器：零全流缓冲逐事件编码并严格遵守协议内错误中止语义
  private readonly protocol: ProviderProtocol; // 客户端入站协议
  private readonly requestedModel: string; // 客户端请求的模型别名
  private responseId = `pcc_${crypto.randomBytes(6).toString("hex")}`; // 响应 ID
  private started = false; // 是否已发送首帧
  private finished = false; // 是否已终结
  private lastUsage: CanonicalUsage | null = null; // 缓存最近 usage 供终结帧携带
  private activeAnthropicBlockIdx = -1; // Anthropic 当前开启的 content_block 序号
  private activeAnthropicBlockType: "text" | "thinking" | "tool_use" | null = null; // Anthropic 当前块类型
  private responsesTextOpen = false; // Responses 当前文本输出项是否处于开放中（未发射 done）
  private responsesTextItemId: string | null = null; // Responses 当前活动文本项 item_id
  private responsesTextOutputIndex: number | null = null; // Responses 当前活动文本项 output_index
  private responsesTextAcc = ""; // Responses 当前活动文本项累积正文
  private responsesAllTextAcc = ""; // Responses 全部文本输出项拼接（供 response.completed.output_text 使用）
  private readonly completedOutputItems: Array<{ order: number; item: Record<string, unknown> }> = []; // Responses 已闭合归档的文本输出项列表
  private readonly responsesSealedItems: Array<{ outputIndex: number; id: string; data: string }> = []; // Responses 加密推理输出项列表
  private readonly responsesTools = new Map<number, { id: string; itemId: string; name: string; args: string; outputIndex: number }>(); // Responses 工具状态
  private responsesNextOutputIndex = 0; // Responses output_index 分配器
  private readonly geminiPendingTools = new Map<number, { id: string; name: string; args: string; signature?: string }>(); // Gemini 工具调用参数重组缓冲（Gemini functionCall 需要完整 JSON 对象）
  private latestSignature: string | undefined; // 缓存当前签名

  constructor(protocol: ProviderProtocol, requestedModel: string) { // 初始化目标客户端协议编码器
    this.protocol = protocol;
    this.requestedModel = requestedModel;
  }

  encodeEvent(event: CanonicalEvent): string[] { // 将单条 CanonicalEvent 立即编码为 0..N 条 SSE 文本帧
    if (this.finished) return [];
    if (event.kind === "start") {
      if (event.id) this.responseId = event.id;
      return this.ensureStarted();
    }
    if (event.kind === "ping") {
      if (this.protocol === "anthropic_messages") {
        return ['event: ping\ndata: {"type":"ping"}\n\n'];
      }
      return [": ping\n\n"];
    }
    if (event.kind === "usage") {
      this.lastUsage = event.usage;
      if (this.protocol === "openai_chat") {
        return [
          `data: ${JSON.stringify({
            id: this.responseId,
            object: "chat.completion.chunk",
            model: this.requestedModel,
            choices: [],
            usage: encodeUsageByProtocol("openai_chat", event.usage),
          })}\n\n`,
        ];
      }
      return [];
    }
    if (event.kind === "error") {
      return this.encodeProtocolError(event.code, event.message);
    }
    if (event.kind === "stop") {
      return this.encodeStop(event.reason);
    }

    const frames: string[] = [];
    if (!this.started) {
      frames.push(...this.ensureStarted());
    }

    if (this.protocol === "openai_chat") { // 1. OpenAI Chat 客户端流编码
      if (event.kind === "text") {
        frames.push(
          `data: ${JSON.stringify({
            id: this.responseId,
            object: "chat.completion.chunk",
            model: this.requestedModel,
            choices: [{ index: 0, delta: { content: event.delta }, finish_reason: null }],
          })}\n\n`,
        );
      } else if (event.kind === "think") {
        frames.push(
          `data: ${JSON.stringify({
            id: this.responseId,
            object: "chat.completion.chunk",
            model: this.requestedModel,
            choices: [{ index: 0, delta: { reasoning_content: event.delta }, finish_reason: null }],
          })}\n\n`,
        );
      } else if (event.kind === "tool_start") {
        frames.push(
          `data: ${JSON.stringify({
            id: this.responseId,
            object: "chat.completion.chunk",
            model: this.requestedModel,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: event.index, id: event.id, type: "function", function: { name: event.name, arguments: "" } }],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
      } else if (event.kind === "tool_args") {
        frames.push(
          `data: ${JSON.stringify({
            id: this.responseId,
            object: "chat.completion.chunk",
            model: this.requestedModel,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: event.index, function: { arguments: event.delta } }],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
      }
      return frames;
    }

    if (this.protocol === "openai_responses") { // 2. OpenAI Responses 客户端流编码（补齐标准生命周期事件与 sealed 分支）
      if (event.kind === "text") {
        if (!this.responsesTextOpen) {
          this.responsesTextOpen = true;
          const outIdx = this.responsesNextOutputIndex;
          this.responsesNextOutputIndex += 1;
          const itemId = `msg_${outIdx}`;
          this.responsesTextItemId = itemId;
          this.responsesTextOutputIndex = outIdx;
          this.responsesTextAcc = "";
          frames.push(
            `event: response.output_item.added\ndata: ${JSON.stringify({
              type: "response.output_item.added",
              output_index: outIdx,
              item: { type: "message", id: itemId, role: "assistant", status: "in_progress", content: [] },
            })}\n\n`,
          );
          frames.push(
            `event: response.content_part.added\ndata: ${JSON.stringify({
              type: "response.content_part.added",
              item_id: itemId,
              output_index: outIdx,
              content_index: 0,
              part: { type: "output_text", text: "", annotations: [] },
            })}\n\n`,
          );
        }
        this.responsesTextAcc += event.delta;
        this.responsesAllTextAcc += event.delta;
        frames.push(
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: "response.output_text.delta",
            item_id: this.responsesTextItemId!,
            output_index: this.responsesTextOutputIndex!,
            content_index: 0,
            delta: event.delta,
          })}\n\n`,
        );
      } else if (event.kind === "think") {
        frames.push(
          `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({
            type: "response.reasoning_summary_text.delta",
            delta: event.delta,
          })}\n\n`,
        );
      } else if (event.kind === "sealed" && event.sealedBy === "responses") {
        this.closeResponsesTextItem(frames);
        const outIdx = this.responsesNextOutputIndex;
        this.responsesNextOutputIndex += 1;
        const itemId = `rs_${outIdx}`;
        this.responsesSealedItems.push({ outputIndex: outIdx, id: itemId, data: event.data });
        const item = {
          type: "reasoning",
          id: itemId,
          encrypted_content: event.data,
          summary: [],
          status: "completed",
        };
        frames.push(
          `event: response.output_item.added\ndata: ${JSON.stringify({
            type: "response.output_item.added",
            output_index: outIdx,
            item: { ...item, status: "in_progress" },
          })}\n\n`,
        );
        frames.push(
          `event: response.output_item.done\ndata: ${JSON.stringify({
            type: "response.output_item.done",
            output_index: outIdx,
            item,
          })}\n\n`,
        );
      } else if (event.kind === "tool_start") {
        this.closeResponsesTextItem(frames); // 进入工具调用前先按规范闭合开放中的文本输出项
        const outIdx = this.responsesNextOutputIndex;
        this.responsesNextOutputIndex += 1;
        const itemId = `fc_${event.id}`;
        this.responsesTools.set(event.index, { id: event.id, itemId, name: event.name, args: "", outputIndex: outIdx });
        frames.push(
          `event: response.output_item.added\ndata: ${JSON.stringify({
            type: "response.output_item.added",
            output_index: outIdx,
            item: {
              type: "function_call",
              id: itemId,
              call_id: event.id,
              name: event.name,
              arguments: "",
              status: "in_progress",
            },
          })}\n\n`,
        );
      } else if (event.kind === "tool_args") {
        const info = this.responsesTools.get(event.index);
        if (info) {
          info.args += event.delta;
          frames.push(
            `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
              type: "response.function_call_arguments.delta",
              item_id: info.itemId,
              output_index: info.outputIndex,
              delta: event.delta,
            })}\n\n`,
          );
        }
      }
      return frames;
    }

    if (this.protocol === "anthropic_messages") { // 3. Anthropic Messages 客户端流编码
      const closeCurrentBlock = () => {
        if (this.activeAnthropicBlockType !== null) {
          frames.push(
            `event: content_block_stop\ndata: ${JSON.stringify({
              type: "content_block_stop",
              index: this.activeAnthropicBlockIdx,
            })}\n\n`,
          );
          this.activeAnthropicBlockType = null;
        }
      };
      if (event.kind === "think") {
        if (this.activeAnthropicBlockType !== "thinking") {
          closeCurrentBlock();
          this.activeAnthropicBlockIdx += 1;
          this.activeAnthropicBlockType = "thinking";
          frames.push(
            `event: content_block_start\ndata: ${JSON.stringify({
              type: "content_block_start",
              index: this.activeAnthropicBlockIdx,
              content_block: { type: "thinking", thinking: "" },
            })}\n\n`,
          );
        }
        frames.push(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: this.activeAnthropicBlockIdx,
            delta: { type: "thinking_delta", thinking: event.delta },
          })}\n\n`,
        );
      } else if (event.kind === "signature") {
        if (this.activeAnthropicBlockType === "thinking") {
          frames.push(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: this.activeAnthropicBlockIdx,
              delta: { type: "signature_delta", signature: event.signature },
            })}\n\n`,
          );
        }
      } else if (event.kind === "sealed" && event.sealedBy === "anthropic") { // 补齐 Anthropic redacted_thinking 流式块并立即闭合保证状态机干净收口
        closeCurrentBlock();
        this.activeAnthropicBlockIdx += 1;
        frames.push(
          `event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start",
            index: this.activeAnthropicBlockIdx,
            content_block: { type: "redacted_thinking", data: event.data },
          })}\n\n`,
        );
        frames.push(
          `event: content_block_stop\ndata: ${JSON.stringify({
            type: "content_block_stop",
            index: this.activeAnthropicBlockIdx,
          })}\n\n`,
        );
      } else if (event.kind === "text") {
        if (this.activeAnthropicBlockType !== "text") {
          closeCurrentBlock();
          this.activeAnthropicBlockIdx += 1;
          this.activeAnthropicBlockType = "text";
          frames.push(
            `event: content_block_start\ndata: ${JSON.stringify({
              type: "content_block_start",
              index: this.activeAnthropicBlockIdx,
              content_block: { type: "text", text: "" },
            })}\n\n`,
          );
        }
        frames.push(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: this.activeAnthropicBlockIdx,
            delta: { type: "text_delta", text: event.delta },
          })}\n\n`,
        );
      } else if (event.kind === "tool_start") {
        closeCurrentBlock();
        this.activeAnthropicBlockIdx += 1;
        this.activeAnthropicBlockType = "tool_use";
        frames.push(
          `event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start",
            index: this.activeAnthropicBlockIdx,
            content_block: { type: "tool_use", id: event.id, name: event.name, input: {} },
          })}\n\n`,
        );
      } else if (event.kind === "tool_args") {
        frames.push(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: this.activeAnthropicBlockIdx,
            delta: { type: "input_json_delta", partial_json: event.delta },
          })}\n\n`,
        );
      }
      return frames;
    }

    // 4. Gemini StreamGenerateContent 客户端流编码
    if (event.kind === "signature") {
      this.latestSignature = event.signature;
    } else if (event.kind === "think") {
      frames.push(
        `data: ${JSON.stringify({
          responseId: this.responseId,
          modelVersion: this.requestedModel,
          candidates: [
            {
              index: 0,
              content: {
                role: "model",
                parts: [{ thought: true, text: event.delta, ...(this.latestSignature ? { thoughtSignature: this.latestSignature } : {}) }],
              },
            },
          ],
        })}\n\n`,
      );
    } else if (event.kind === "text") {
      frames.push(
        `data: ${JSON.stringify({
          responseId: this.responseId,
          modelVersion: this.requestedModel,
          candidates: [{ index: 0, content: { role: "model", parts: [{ text: event.delta }] } }],
        })}\n\n`,
      );
    } else if (event.kind === "tool_start") {
      this.geminiPendingTools.set(event.index, {
        id: event.id,
        name: event.name,
        args: "",
        signature: event.signature ?? this.latestSignature,
      });
    } else if (event.kind === "tool_args") {
      const pending = this.geminiPendingTools.get(event.index);
      if (pending) {
        pending.args += event.delta;
        try { // 一旦拼出合法完整 JSON 对象即刻 flush，保持低延迟零全流缓冲
          const parsedArgs = JSON.parse(pending.args);
          if (parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)) {
            this.geminiPendingTools.delete(event.index);
            frames.push(
              `data: ${JSON.stringify({
                responseId: this.responseId,
                modelVersion: this.requestedModel,
                candidates: [
                  {
                    index: 0,
                    content: {
                      role: "model",
                      parts: [
                        {
                          functionCall: { id: pending.id, name: pending.name, args: parsedArgs },
                          ...(pending.signature ? { thoughtSignature: pending.signature } : {}),
                        },
                      ],
                    },
                  },
                ],
              })}\n\n`,
            );
          }
        } catch {
          // 尚未拼齐完整 JSON 参数，等待下一分片
        }
      }
    }
    return frames;
  }

  encodeProtocolError(code: string, message: string): string[] { // 严格按 03 §3.2A 生成协议内中止错误帧（严禁伪造正常结束）
    if (this.finished) return [];
    this.finished = true;
    if (this.protocol === "openai_chat") { // 含 error 字段，绝不发 [DONE]
      return [`data: ${JSON.stringify({ error: { code, message, type: "server_error" } })}\n\n`];
    }
    if (this.protocol === "openai_responses") { // event: error，绝不发 response.completed
      return [`event: error\ndata: ${JSON.stringify({ type: "error", error: { code, message } })}\n\n`];
    }
    if (this.protocol === "anthropic_messages") { // event: error，绝不发 message_stop
      return [`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", code, message } })}\n\n`];
    }
    // Gemini：含 error 对象分片，绝不带 finishReason: "STOP"
    return [`data: ${JSON.stringify({ error: { code: 500, status: code, message } })}\n\n`];
  }

  private ensureStarted(): string[] { // 按需发射各协议的初始角色/信封事件
    if (this.started) return [];
    this.started = true;
    if (this.protocol === "openai_chat") {
      return [
        `data: ${JSON.stringify({
          id: this.responseId,
          object: "chat.completion.chunk",
          model: this.requestedModel,
          choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
        })}\n\n`,
      ];
    }
    if (this.protocol === "openai_responses") {
      return [
        `event: response.created\ndata: ${JSON.stringify({
          type: "response.created",
          response: { id: this.responseId, object: "response", model: this.requestedModel, status: "in_progress", output: [] },
        })}\n\n`,
      ];
    }
    if (this.protocol === "anthropic_messages") {
      return [
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: this.responseId,
            type: "message",
            role: "assistant",
            model: this.requestedModel,
            content: [],
            stop_reason: null,
            usage: { input_tokens: this.lastUsage?.inputTokens ?? 0, output_tokens: 0 },
          },
        })}\n\n`,
      ];
    }
    return []; // Gemini 无需空首帧
  }

  private closeResponsesTextItem(frames: string[]): void { // 闭合开放中的 Responses 文本输出项，归档已完成项并清空当前活动状态
    if (!this.responsesTextOpen || this.responsesTextItemId === null || this.responsesTextOutputIndex === null) return;
    const itemId = this.responsesTextItemId;
    const outIdx = this.responsesTextOutputIndex;
    const text = this.responsesTextAcc;
    const completedItem: Record<string, unknown> = {
      type: "message",
      id: itemId,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    };
    this.completedOutputItems.push({ order: outIdx, item: completedItem });
    this.responsesTextOpen = false;
    this.responsesTextItemId = null;
    this.responsesTextOutputIndex = null;
    this.responsesTextAcc = "";
    frames.push(
      `event: response.output_text.done\ndata: ${JSON.stringify({
        type: "response.output_text.done",
        item_id: itemId,
        output_index: outIdx,
        content_index: 0,
        text,
      })}\n\n`,
    );
    frames.push(
      `event: response.content_part.done\ndata: ${JSON.stringify({
        type: "response.content_part.done",
        item_id: itemId,
        output_index: outIdx,
        content_index: 0,
        part: { type: "output_text", text, annotations: [] },
      })}\n\n`,
    );
    frames.push(
      `event: response.output_item.done\ndata: ${JSON.stringify({
        type: "response.output_item.done",
        output_index: outIdx,
        item: completedItem,
      })}\n\n`,
    );
  }

  private encodeStop(reason: CanonicalStopReason): string[] { // 编码正常流终止帧及最终 usage
    if (this.finished) return [];
    this.finished = true;
    const frames: string[] = [];

    if (this.protocol === "openai_chat") {
      frames.push(
        `data: ${JSON.stringify({
          id: this.responseId,
          object: "chat.completion.chunk",
          model: this.requestedModel,
          choices: [{ index: 0, delta: {}, finish_reason: toOpenAiFinishReason(reason) }],
          ...(this.lastUsage ? { usage: encodeUsageByProtocol("openai_chat", this.lastUsage) } : {}),
        })}\n\n`,
      );
      frames.push("data: [DONE]\n\n");
      return frames;
    }

    if (this.protocol === "openai_responses") {
      this.closeResponsesTextItem(frames); // 确保正文项在 completed 前完整闭合并归档
      const orderedOutput: Array<{ order: number; item: Record<string, unknown> }> = [
        ...this.completedOutputItems,
      ];
      for (const sealed of this.responsesSealedItems) {
        orderedOutput.push({
          order: sealed.outputIndex,
          item: {
            type: "reasoning",
            id: sealed.id,
            encrypted_content: sealed.data,
            summary: [],
            status: "completed",
          },
        });
      }
      for (const tool of this.responsesTools.values()) {
        frames.push(
          `event: response.function_call_arguments.done\ndata: ${JSON.stringify({
            type: "response.function_call_arguments.done",
            item_id: tool.itemId,
            output_index: tool.outputIndex,
            arguments: tool.args,
          })}\n\n`,
        );
        const toolItem = {
          type: "function_call",
          id: tool.itemId,
          call_id: tool.id,
          name: tool.name,
          arguments: tool.args,
          status: "completed",
        };
        frames.push(
          `event: response.output_item.done\ndata: ${JSON.stringify({
            type: "response.output_item.done",
            output_index: tool.outputIndex,
            item: toolItem,
          })}\n\n`,
        );
        orderedOutput.push({ order: tool.outputIndex, item: toolItem });
      }
      orderedOutput.sort((a, b) => a.order - b.order);
      frames.push(
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: this.responseId,
            object: "response",
            model: this.requestedModel,
            status: reason === "length" ? "incomplete" : "completed",
            output: orderedOutput.map((e) => e.item),
            ...(this.responsesAllTextAcc ? { output_text: this.responsesAllTextAcc } : {}),
            ...(this.lastUsage ? { usage: encodeUsageByProtocol("openai_responses", this.lastUsage) } : {}),
          },
        })}\n\n`,
      );
      return frames;
    }

    if (this.protocol === "anthropic_messages") {
      if (this.activeAnthropicBlockType !== null) {
        frames.push(
          `event: content_block_stop\ndata: ${JSON.stringify({
            type: "content_block_stop",
            index: this.activeAnthropicBlockIdx,
          })}\n\n`,
        );
        this.activeAnthropicBlockType = null;
      }
      frames.push(
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: toAnthropicStopReason(reason), stop_sequence: null },
          usage: encodeUsageByProtocol(
            "anthropic_messages",
            this.lastUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          ),
        })}\n\n`,
      );
      frames.push('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      return frames;
    }

    // Gemini：冲刷未发出的工具调用并发送终结分片 + usageMetadata
    const pendingParts: Array<Record<string, unknown>> = [];
    for (const pending of this.geminiPendingTools.values()) {
      pendingParts.push({
        functionCall: { id: pending.id, name: pending.name, args: safeJsonParse(pending.args) },
        ...(pending.signature ? { thoughtSignature: pending.signature } : {}),
      });
    }
    this.geminiPendingTools.clear();
    frames.push(
      `data: ${JSON.stringify({
        responseId: this.responseId,
        modelVersion: this.requestedModel,
        candidates: [
          {
            index: 0,
            content: { role: "model", parts: pendingParts },
            finishReason: toGeminiFinishReason(reason),
          },
        ],
        ...(this.lastUsage ? { usageMetadata: encodeUsageByProtocol("gemini", this.lastUsage) } : {}),
      })}\n\n`,
    );
    return frames;
  }
}

export function encodeClientHttpError( // 编码非流式 HTTP 错误体以贴合不同客户端协议习惯
  protocol: ProviderProtocol,
  statusCode: number,
  code: string,
  message: string,
): Record<string, unknown> {
  if (protocol === "anthropic_messages") {
    return { type: "error", error: { type: code, code, message } };
  }
  if (protocol === "gemini") {
    return { error: { code: statusCode, status: code, message } };
  }
  return { error: { code, message, type: statusCode >= 500 ? "server_error" : "invalid_request_error" } };
}
