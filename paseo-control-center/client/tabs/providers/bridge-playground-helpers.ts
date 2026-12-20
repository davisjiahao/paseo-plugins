import type { providersDebugBridgeRpc, RoutingGroupViewSchema } from "../../../shared/rpc"; // 引入 P4-A 协议调试 RPC 与路由组契约类型
import type { SemanticTone, StatusBadgeMeta } from "../../shell/tokens"; // 引入全局语义色调与状态徽标类型

// 改动原因：P4-B 抽离「协议调试」弹窗纯函数工具层（6 模板 × 4 协议 JSON 构造、载荷/超时校验、单调 runOpId 并发守卫、结构化结果映射与老服务端降级分类）；影响范围：client/tabs/providers/

export type BridgeInboundProtocol = "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini";
export type BridgeRunMode = "dry_run" | "live";
export type BridgePresetId =
  | "plain_text"
  | "streaming_chat"
  | "tool_calls"
  | "multimodal_image"
  | "json_schema"
  | "redaction_test";
export type BridgeOutputTab = "canonical_ir" | "outbound_payload" | "client_response";

export type DebugBridgeRpcOutput = typeof providersDebugBridgeRpc.output["_output"];
export type DebugBridgeSuccess = Extract<DebugBridgeRpcOutput, { ok: true }>;
export type DebugBridgeFailure = Extract<DebugBridgeRpcOutput, { ok: false }>;
export type PlaygroundRoutingGroup = Pick<
  typeof RoutingGroupViewSchema["_output"],
  "groupId" | "name" | "modelAlias" | "disabled" | "strategy" | "members"
>;

export const BRIDGE_DEFAULT_TIMEOUT_SEC = 30;
export const BRIDGE_MIN_TIMEOUT_SEC = 1;
export const BRIDGE_MAX_TIMEOUT_SEC = 60;

// 1x1 透明 PNG Base64，供多模态模板零外部网络依赖演练
const SAMPLE_TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export const BRIDGE_PROTOCOL_OPTIONS: readonly {
  readonly value: BridgeInboundProtocol;
  readonly label: string;
  readonly shortLabel: string;
}[] = [
  { value: "openai_chat", label: "OpenAI Chat", shortLabel: "OpenAI Chat" },
  { value: "openai_responses", label: "OpenAI Responses", shortLabel: "Responses" },
  { value: "anthropic_messages", label: "Anthropic Messages", shortLabel: "Anthropic" },
  { value: "gemini", label: "Gemini", shortLabel: "Gemini" },
];

export const BRIDGE_PLAYGROUND_PRESETS: readonly {
  readonly id: BridgePresetId;
  readonly label: string;
  readonly description: string;
}[] = [
  { id: "plain_text", label: "纯文本", description: "基础系统提示 + 单轮文本问答" },
  { id: "streaming_chat", label: "流式对话", description: "开启 SSE 流式输出并观测 TTFT" },
  { id: "tool_calls", label: "Tool Calls", description: "函数声明与显式 tool_choice 跨协议转换" },
  { id: "multimodal_image", label: "多模态图片", description: "文本 + 1x1 PNG 内联图验证视觉路由" },
  { id: "json_schema", label: "JSON Schema", description: "结构化输出约束与字段规范映射" },
  { id: "redaction_test", label: "脱敏规则测试", description: "含合成测试令牌，演练 redact / block 策略" },
];

export interface MonotonicOpGuard { // 单调操作序号守卫，防止晚回包覆盖新请求或关闭后回写
  begin(): number;
  isCurrent(opId: number): boolean;
  invalidate(): void;
  current(): number;
}

export function createMonotonicOpGuard(): MonotonicOpGuard {
  let seq = 0;
  return {
    begin() {
      seq += 1;
      return seq;
    },
    isCurrent(opId: number) {
      return opId > 0 && opId === seq;
    },
    invalidate() {
      seq += 1;
    },
    current() {
      return seq;
    },
  };
}

export function formatBridgeProtocolLabel(protocol?: string): string {
  switch (protocol) {
    case "openai_chat":
      return "OpenAI Chat";
    case "openai_responses":
      return "OpenAI Responses";
    case "anthropic_messages":
      return "Anthropic Messages";
    case "gemini":
      return "Gemini";
    default:
      return protocol || "未知协议";
  }
}

export function formatBridgeStrategyLabel(strategy?: string): string {
  switch (strategy) {
    case "priority":
      return "顺序优先";
    case "weighted":
      return "加权分流";
    case "round_robin":
      return "轮询";
    case "lowest_latency":
      return "最低延迟";
    default:
      return "顺序优先";
  }
}

export type BridgePlaygroundOpenTransition = "initialize" | "close" | "preserve";

/**
 * 判定协议调试弹窗 open 状态跃迁动作：
 * 仅闭 -> 开时初始化重置，开 -> 闭时作废在途请求；开窗期间 props（如 groups）刷新一律保持草稿与结果不变。
 */
export function resolveBridgePlaygroundOpenTransition(
  wasOpen: boolean,
  open: boolean,
): BridgePlaygroundOpenTransition {
  if (!wasOpen && open) return "initialize";
  if (wasOpen && !open) return "close";
  return "preserve";
}

export function formatBridgeSkippedReason(reason: string): string {
  if (reason.startsWith("context_exceeded")) {
    const detail = reason.slice("context_exceeded".length);
    return detail ? `超出成员上下文上限 ${detail}` : "超出成员上下文上限";
  }
  if (reason.startsWith("rpm_limit")) {
    const detail = reason.slice("rpm_limit".length);
    return detail ? `命中 RPM 限流 ${detail}` : "命中 RPM 限流";
  }
  if (reason.startsWith("tpm_limit")) {
    const detail = reason.slice("tpm_limit".length);
    return detail ? `命中 TPM 限流 ${detail}` : "命中 TPM 限流";
  }
  if (reason.startsWith("max_concurrency")) {
    const detail = reason.slice("max_concurrency".length);
    return detail ? `达到并发上限 ${detail}` : "达到并发上限";
  }
  switch (reason) {
    case "missing_account":
      return "账号不存在";
    case "disabled":
      return "账号已禁用";
    case "cooldown":
      return "账号冷却中";
    case "auth_expired":
      return "凭据已过期";
    case "api_key_required":
      return "缺少 Vault 凭据";
    case "invalid_target":
      return "目标地址无效";
    case "vision_unsupported":
      return "成员不支持视觉输入";
    case "context_too_long":
      return "超出成员上下文上限";
    case "rate_limited":
      return "命中本地限流";
    case "concurrency_limited":
      return "达到并发上限";
    default:
      return reason;
  }
}

/**
 * 为 6 套预设模板 × 4 种入站协议生成严格合法的请求体对象。
 */
export function buildBridgePresetPayload(
  presetId: BridgePresetId,
  protocol: BridgeInboundProtocol,
  modelAlias: string,
): Record<string, unknown> {
  const model = modelAlias.trim() || "group/default";
  const weatherSchema = {
    type: "object",
    properties: {
      city: { type: "string" },
      summary: { type: "string" },
      confidence: { type: "number" },
    },
    required: ["city", "summary"],
    additionalProperties: false,
  };
  const weatherToolParams = {
    type: "object",
    properties: {
      city: { type: "string", description: "需要查询的城市名称" },
      unit: { type: "string", enum: ["celsius", "fahrenheit"] },
    },
    required: ["city"],
  };
  // 合成测试脱敏样本（非真实凭据，仅用于触发出站 redact / block 规则验证）
  const redactionProbePrompt =
    "请检查以下测试占位令牌是否会被脱敏规则处理：sk-test-redaction-sample-1234567890abcd 与工号 EMP-123456。";

  if (protocol === "openai_chat") {
    switch (presetId) {
      case "plain_text":
        return {
          model,
          messages: [
            { role: "system", content: "请使用简洁中文回复。" },
            { role: "user", content: "用一句话说明当前模型与协议调试是否连通。" },
          ],
          temperature: 0.2,
          max_tokens: 128,
        };
      case "streaming_chat":
        return {
          model,
          stream: true,
          messages: [
            { role: "system", content: "请使用简洁中文分句回复。" },
            { role: "user", content: "请流式输出 3 条本地代理排障检查建议。" },
          ],
          max_tokens: 160,
        };
      case "tool_calls":
        return {
          model,
          messages: [{ role: "user", content: "请调用天气查询工具获取北京当前天气。" }],
          tools: [
            {
              type: "function",
              function: {
                name: "lookup_weather",
                description: "按城市名称查询实时天气",
                parameters: weatherToolParams,
              },
            },
          ],
          tool_choice: { type: "function", function: { name: "lookup_weather" } },
        };
      case "multimodal_image":
        return {
          model,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "请描述这张测试图片的内容与尺寸特征。" },
                { type: "image_url", image_url: { url: `data:image/png;base64,${SAMPLE_TINY_PNG_BASE64}` } },
              ],
            },
          ],
          max_tokens: 128,
        };
      case "json_schema":
        return {
          model,
          messages: [{ role: "user", content: "返回上海天气的结构化 JSON 摘要。" }],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "weather_report",
              strict: true,
              schema: weatherSchema,
            },
          },
        };
      case "redaction_test":
        return {
          model,
          messages: [{ role: "user", content: redactionProbePrompt }],
          max_tokens: 128,
        };
    }
  }

  if (protocol === "openai_responses") {
    switch (presetId) {
      case "plain_text":
        return {
          model,
          instructions: "请使用简洁中文回复。",
          input: [{ role: "user", content: [{ type: "input_text", text: "用一句话说明协议调试连通状态。" }] }],
          max_output_tokens: 128,
        };
      case "streaming_chat":
        return {
          model,
          stream: true,
          instructions: "请使用简洁中文分句回复。",
          input: [{ role: "user", content: [{ type: "input_text", text: "请流式输出 3 条代理调试建议。" }] }],
          max_output_tokens: 160,
        };
      case "tool_calls":
        return {
          model,
          input: [{ role: "user", content: [{ type: "input_text", text: "请查询北京天气。" }] }],
          tools: [
            {
              type: "function",
              name: "lookup_weather",
              description: "按城市名称查询实时天气",
              parameters: weatherToolParams,
            },
          ],
          tool_choice: { type: "function", name: "lookup_weather" },
        };
      case "multimodal_image":
        return {
          model,
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: "请识别这张 1x1 PNG 测试图片。" },
                { type: "input_image", image_url: `data:image/png;base64,${SAMPLE_TINY_PNG_BASE64}` },
              ],
            },
          ],
          max_output_tokens: 128,
        };
      case "json_schema":
        return {
          model,
          input: [{ role: "user", content: [{ type: "input_text", text: "返回上海天气的结构化 JSON 摘要。" }] }],
          text: {
            format: {
              type: "json_schema",
              name: "weather_report",
              strict: true,
              schema: weatherSchema,
            },
          },
        };
      case "redaction_test":
        return {
          model,
          input: [{ role: "user", content: [{ type: "input_text", text: redactionProbePrompt }] }],
          max_output_tokens: 128,
        };
    }
  }

  if (protocol === "anthropic_messages") {
    switch (presetId) {
      case "plain_text":
        return {
          model,
          system: "请使用简洁中文回复。",
          max_tokens: 128,
          messages: [{ role: "user", content: "用一句话说明当前 Anthropic 协议调试连通状态。" }],
        };
      case "streaming_chat":
        return {
          model,
          stream: true,
          system: "请使用简洁中文分句回复。",
          max_tokens: 160,
          messages: [{ role: "user", content: "请流式输出 3 条跨协议转换排障要点。" }],
        };
      case "tool_calls":
        return {
          model,
          max_tokens: 256,
          messages: [{ role: "user", content: "请调用工具查询北京当前天气。" }],
          tools: [
            {
              name: "lookup_weather",
              description: "按城市名称查询实时天气",
              input_schema: weatherToolParams,
            },
          ],
          tool_choice: { type: "tool", name: "lookup_weather" },
        };
      case "multimodal_image":
        return {
          model,
          max_tokens: 128,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "请描述这张测试图片的内容。" },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: SAMPLE_TINY_PNG_BASE64,
                  },
                },
              ],
            },
          ],
        };
      case "json_schema":
        return {
          model,
          max_tokens: 256,
          system: "请严格输出符合 JSON Schema 的 JSON 对象，不要包含 Markdown 代码块。",
          messages: [
            {
              role: "user",
              content: `按以下 schema 返回上海天气 JSON：${JSON.stringify(weatherSchema)}`,
            },
          ],
          output_config: {
            format: {
              type: "json_schema",
              schema: weatherSchema,
            },
          },
        };
      case "redaction_test":
        return {
          model,
          max_tokens: 128,
          messages: [{ role: "user", content: redactionProbePrompt }],
        };
    }
  }

  // gemini
  switch (presetId) {
    case "plain_text":
      return {
        systemInstruction: { parts: [{ text: "请使用简洁中文回复。" }] },
        contents: [{ role: "user", parts: [{ text: "用一句话说明当前 Gemini 协议调试连通状态。" }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 128 },
      };
    case "streaming_chat":
      return {
        stream: true,
        systemInstruction: { parts: [{ text: "请使用简洁中文分句回复。" }] },
        contents: [{ role: "user", parts: [{ text: "请流式输出 3 条网关路由演练建议。" }] }],
        generationConfig: { maxOutputTokens: 160 },
      };
    case "tool_calls":
      return {
        contents: [{ role: "user", parts: [{ text: "请调用工具查询北京当前天气。" }] }],
        tools: [
          {
            functionDeclarations: [
              {
                name: "lookup_weather",
                description: "按城市名称查询实时天气",
                parameters: weatherToolParams,
              },
            ],
          },
        ],
        toolConfig: {
          functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup_weather"] },
        },
      };
    case "multimodal_image":
      return {
        contents: [
          {
            role: "user",
            parts: [
              { text: "请识别这张 1x1 PNG 测试图片。" },
              { inlineData: { mimeType: "image/png", data: SAMPLE_TINY_PNG_BASE64 } },
            ],
          },
        ],
        generationConfig: { maxOutputTokens: 128 },
      };
    case "json_schema":
      return {
        contents: [{ role: "user", parts: [{ text: "返回上海天气的结构化 JSON 摘要。" }] }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: weatherSchema,
        },
      };
    case "redaction_test":
      return {
        contents: [{ role: "user", parts: [{ text: redactionProbePrompt }] }],
        generationConfig: { maxOutputTokens: 128 },
      };
  }
}

export function formatBridgePresetJson(
  presetId: BridgePresetId,
  protocol: BridgeInboundProtocol,
  modelAlias: string,
): string {
  return JSON.stringify(buildBridgePresetPayload(presetId, protocol, modelAlias), null, 2);
}

export function parseBridgePayloadJson(
  raw: string,
): { ok: true; payload: Record<string, unknown> } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: "请求体 JSON 不能为空，请填写或点选上方模板生成。" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "语法错误";
    return { ok: false, message: `请求体 JSON 解析失败：${detail}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, message: "请求体根节点必须为 JSON 对象（例如 {\"messages\": [...] }）。" };
  }
  return { ok: true, payload: parsed as Record<string, unknown> };
}

export function parseDebugTimeoutSecToMs(
  raw: string,
  defaultSec: number = BRIDGE_DEFAULT_TIMEOUT_SEC,
): { ok: true; timeoutMs: number } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, timeoutMs: defaultSec * 1000 };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return { ok: false, message: "超时秒数必须为 1 到 60 之间的整数。" };
  }
  if (num < BRIDGE_MIN_TIMEOUT_SEC || num > BRIDGE_MAX_TIMEOUT_SEC) {
    return { ok: false, message: `超时秒数需在 ${BRIDGE_MIN_TIMEOUT_SEC}–${BRIDGE_MAX_TIMEOUT_SEC} 秒之间。` };
  }
  return { ok: true, timeoutMs: num * 1000 };
}

export function resolveInitialPlaygroundGroupId(
  groups: readonly PlaygroundRoutingGroup[],
  preferredGroupId?: string | null,
): string {
  if (preferredGroupId && groups.some((g) => g.groupId === preferredGroupId)) {
    return preferredGroupId;
  }
  const firstEnabled = groups.find((g) => !g.disabled);
  return firstEnabled?.groupId ?? groups[0]?.groupId ?? "";
}

export interface BridgeErrorClassification { // 协议调试 RPC 异常分类（区分老服务端缺接口降级与常规错误）
  readonly unsupported: boolean;
  readonly tone: SemanticTone;
  readonly message: string;
}

export function classifyBridgeDebugError(err: unknown): BridgeErrorClassification {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string"
          ? (err as { message: string }).message
          : "";
  const lower = raw.toLowerCase();
  const isMissingRpc =
    lower.includes("method_not_found") ||
    lower.includes("unknown rpc") ||
    lower.includes("unknown method") ||
    lower.includes("unhandled rpc") ||
    lower.includes("no handler") ||
    lower.includes("not registered") ||
    lower.includes("not implemented") ||
    (lower.includes("not found") && lower.includes("debug_bridge"));
  if (isMissingRpc) {
    return {
      unsupported: true,
      tone: "muted",
      message: "当前服务端版本尚未提供协议调试接口（pcc.providers.debug_bridge），请重启或升级服务端后重试。",
    };
  }
  return {
    unsupported: false,
    tone: "danger",
    message: raw ? `协议调试执行异常：${raw}` : "协议调试执行异常，请检查网络或服务端日志。",
  };
}

export function formatBridgeFailureMessage(res: DebugBridgeFailure): string {
  switch (res.code) {
    case "GROUP_NOT_FOUND":
      return "目标路由组不存在，请刷新列表后重新选择。";
    case "GROUP_DISABLED":
      return "目标路由组当前已停用，请先启用该路由组后再试调。";
    case "PAYLOAD_TOO_LARGE":
      return "请求体超过服务端 2MB 体积上限，请精简后再试。";
    default:
      return `[${res.code}] ${res.message}`;
  }
}

export function formatBridgeRedactionStatus(redaction: DebugBridgeSuccess["redaction"]): StatusBadgeMeta {
  if (redaction.mode === "off") {
    return { label: "出站脱敏：关闭", tone: "muted" };
  }
  if (redaction.action === "block" && redaction.hits > 0) {
    return { label: `脱敏拦截 · 命中 ${redaction.hits} 处`, tone: "danger" };
  }
  if (redaction.hits > 0) {
    return { label: `已自动脱敏 · 命中 ${redaction.hits} 处`, tone: "warning" };
  }
  return {
    label: redaction.mode === "block" ? "脱敏扫描：未命中（放行）" : "脱敏扫描：未命中",
    tone: "success",
  };
}

export interface BridgeResultSummaryView { // 供 UI 渲染的结构化调试结果摘要
  readonly statusBadge: StatusBadgeMeta;
  readonly redactionBadge: StatusBadgeMeta;
  readonly routeText: string;
  readonly protocolPairText: string;
  readonly liveLatencyText: string | null;
  readonly liveFailoverText: string | null;
  readonly usageText: string | null;
  readonly errorSummary: string | null;
}

export function buildBridgeResultSummary(res: DebugBridgeSuccess): BridgeResultSummaryView {
  let statusBadge: StatusBadgeMeta;
  if (res.blockedByRedaction) {
    statusBadge = { label: "已被脱敏规则拦截", tone: "danger" };
  } else if (res.validationError) {
    statusBadge = { label: `协议转换校验失败 (${res.validationError.code})`, tone: "warning" };
  } else if (res.mode === "dry_run") {
    statusBadge = res.selectedCandidate
      ? { label: "Dry-Run 预演通过（零网络）", tone: "success" }
      : { label: "Dry-Run 无可用候选", tone: "warning" };
  } else {
    const code = res.statusCode ?? 0;
    if (code >= 200 && code < 300 && !res.errorCode) {
      statusBadge = { label: `Live 成功 · HTTP ${code}`, tone: "success" };
    } else if (res.errorCode === "DEBUG_TIMEOUT" || code === 504) {
      statusBadge = { label: `Live 超时 · HTTP ${code || 504}`, tone: "warning" };
    } else {
      statusBadge = {
        label: code > 0 ? `Live 失败 · HTTP ${code}` : "Live 请求失败",
        tone: "danger",
      };
    }
  }

  const routeText = res.selectedCandidate
    ? `${res.selectedCandidate.label} · ${res.outboundModel ?? res.selectedCandidate.upstreamModel}`
    : "未命中可用候选账号";

  const protocolPairText = res.outboundProtocol
    ? `${formatBridgeProtocolLabel(res.inboundProtocol)} → ${formatBridgeProtocolLabel(res.outboundProtocol)}`
    : formatBridgeProtocolLabel(res.inboundProtocol);

  const liveLatencyText =
    res.mode === "live" && (typeof res.durationMs === "number" || typeof res.ttftMs === "number")
      ? [
          typeof res.ttftMs === "number" ? `TTFT ${Math.round(res.ttftMs)}ms` : null,
          typeof res.durationMs === "number" ? `总耗时 ${Math.round(res.durationMs)}ms` : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : null;

  const liveFailoverText =
    res.mode === "live" && typeof res.attempts === "number"
      ? `尝试 ${res.attempts} 次 · Failover ${res.failoverCount ?? 0} 次`
      : null;

  let usageText: string | null = null;
  if (res.usage) {
    const parts = [
      `输入 ${res.usage.inputTokens}`,
      `输出 ${res.usage.outputTokens}`,
      `总计 ${res.usage.totalTokens}`,
    ];
    if (typeof res.usage.cachedTokens === "number" && res.usage.cachedTokens > 0) {
      parts.push(`缓存命中 ${res.usage.cachedTokens}`);
    }
    if (typeof res.usage.cacheCreationTokens === "number" && res.usage.cacheCreationTokens > 0) {
      parts.push(`缓存写入 ${res.usage.cacheCreationTokens}`);
    }
    if (typeof res.usage.reasoningTokens === "number" && res.usage.reasoningTokens > 0) {
      parts.push(`推理 ${res.usage.reasoningTokens}`);
    }
    usageText = parts.join(" · ");
  }

  let errorSummary: string | null = null;
  if (res.blockedByRedaction) {
    errorSummary = `命中出站脱敏阻断策略（共 ${res.redaction.hits} 处），已省略 Canonical IR 与出站请求体且未向任何上游发送请求。`;
  } else if (res.validationError) {
    errorSummary = `[${res.validationError.code}] ${res.validationError.message}`;
  } else if (res.errorCode || res.errorMessage) {
    errorSummary = res.errorCode
      ? `[${res.errorCode}] ${res.errorMessage ?? "上游调用失败"}`
      : (res.errorMessage ?? null);
  }

  return {
    statusBadge,
    redactionBadge: formatBridgeRedactionStatus(res.redaction),
    routeText,
    protocolPairText,
    liveLatencyText,
    liveFailoverText,
    usageText,
    errorSummary,
  };
}

export function formatBridgeOutputJson(value: unknown, emptyHint: string): string {
  if (value === undefined) {
    return emptyHint;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
