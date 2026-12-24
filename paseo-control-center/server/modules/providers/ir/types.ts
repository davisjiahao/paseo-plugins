import type { ProviderProtocol } from "../types"; // 引入四类线协议枚举

// 改动原因：定义纯 TS Canonical IR（4+4）请求、响应与零全流缓冲流式事件模型，并扩展多模态、结构化输出、缓存控制与用量详情；业务背景：解耦四线协议双向转换并支持多模态/Thinking 签名/Sealed 推理保真（03 §4.1 / DEC-005 / Phase 1）；影响范围：server/modules/providers/ir/

export type CanonicalRole = "system" | "user" | "assistant" | "tool"; // 统一消息角色

export interface CanonicalCacheControl { // 跨协议提示缓存控制（主要映射 Anthropic cache_control）
  type: "ephemeral"; // 缓存类型
  ttl?: string; // 可选 TTL（如 "5m" / "1h"）
}

export interface CanonicalSystemPart { // 系统指令分段（保留多段文本及 cacheControl）
  text: string;
  cacheControl?: CanonicalCacheControl;
}

export type CanonicalImageSource =
  | { type: "base64"; mediaType: string; data: string } // 内联 base64 图片
  | { type: "url"; url: string; mediaType?: string }; // 远程 URL 或 File URI 图片

export type CanonicalDocumentSource =
  | { type: "base64"; mediaType: string; data: string } // 内联 base64 文档（如 PDF）
  | { type: "url"; url: string; mediaType?: string } // 远程 URL 或 File URI 文档
  | { type: "text"; mediaType: string; text: string }; // 纯文本源文档

export type CanonicalResponseFormat = // 统一结构化输出格式声明
  | { type: "text" }
  | { type: "json_object" }
  | {
      type: "json_schema";
      name: string;
      schema: Record<string, unknown>;
      strict?: boolean;
      description?: string;
    };

export class GatewayValidationError extends Error { // 协议转换或入参校验失败（网关原样返回 400，不触发上游调用与冷却）
  readonly statusCode = 400 as const;
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "GatewayValidationError";
    this.code = code;
  }
}

export type CanonicalPart = // 块级内容联合类型（对齐 magpie IR 设计并补全多模态与缓存控制）
  | { kind: "text"; text: string; cacheControl?: CanonicalCacheControl } // 纯文本片段
  | { kind: "thinking"; text: string; signature?: string } // 明文推理及可选签名（Anthropic signature / Gemini thoughtSignature）
  | { kind: "sealed"; data: string; sealedBy: "anthropic" | "responses" } // 加密推理块原样透传
  | { kind: "image"; source: CanonicalImageSource; detail?: string; cacheControl?: CanonicalCacheControl } // 图片多模态块
  | { kind: "document"; source: CanonicalDocumentSource; title?: string; filename?: string; cacheControl?: CanonicalCacheControl } // 文档多模态块
  | { kind: "tool_call"; id: string; name: string; argumentsJson: string; signature?: string } // 工具调用请求块
  | {
      kind: "tool_result";
      toolCallId: string;
      name?: string;
      content: string;
      parts?: CanonicalPart[]; // 可选多模态工具结果块（如 Anthropic tool_result 含 image/document）
      isError?: boolean;
      cacheControl?: CanonicalCacheControl;
    }; // 工具执行结果块

export interface CanonicalMessage { // 统一单条对话消息
  role: CanonicalRole; // 消息角色
  parts: CanonicalPart[]; // 有序内容块数组
}

export interface CanonicalToolDefinition { // 统一函数工具定义
  name: string; // 工具名
  description?: string; // 工具说明
  parameters: Record<string, unknown>; // JSON Schema 参数定义
  cacheControl?: CanonicalCacheControl; // 可选工具级缓存控制（Anthropic 透传）
}

export interface CanonicalRequest { // 统一入站/出站推理请求 IR
  sourceProtocol: ProviderProtocol; // 原始客户端协议
  model: string; // 请求的模型别名或目标上游模型名
  stream: boolean; // 是否请求流式输出
  system?: string; // 合并后的系统提示文本
  systemParts?: CanonicalSystemPart[]; // 可选结构化系统提示块（保真 cacheControl）
  messages: CanonicalMessage[]; // 规范化后的对话历史
  tools?: CanonicalToolDefinition[]; // 可选工具声明列表
  toolChoice?: "auto" | "none" | "required" | { type: "tool"; name: string }; // 工具选择策略
  responseFormat?: CanonicalResponseFormat; // 结构化输出格式声明
  maxTokens?: number; // 最大生成 token 数
  temperature?: number; // 采样温度
  topP?: number; // 核采样 top_p
  stopSequences?: string[]; // 停止序列列表
  thinkingEnabled?: boolean; // 是否请求开启推理思考
  thinkingBudgetTokens?: number; // 思考 token 预算
  reasoningEffort?: string; // 跨协议推理强度，用小写表达
  anthropicThinkingMode?: "adaptive" | "disabled"; // 保留自适应或明确关闭，不能擅自改为定额思考
  geminiIncludeThoughts?: boolean; // 返回思考摘要与模型思考档位相互独立
}

export interface CanonicalUsage { // 归一化 Token 用量统计（对齐 04 TC-010 并扩展缓存/推理详情）
  inputTokens: number; // 输入 token 数
  outputTokens: number; // 输出 token 数
  totalTokens: number; // 总 token 数
  cachedTokens?: number; // 缓存命中读取 token 数
  cacheCreationTokens?: number; // 缓存创建写入 token 数（Anthropic 可选）
  reasoningTokens?: number; // 推理/思考 token 数
}

export type CanonicalStopReason = "stop" | "length" | "tool_calls" | "content_filter" | "error"; // 归一化停止原因

export interface CanonicalResponse { // 统一非流式完整响应 IR
  id: string; // 响应唯一标识
  model: string; // 实际响应模型名
  parts: CanonicalPart[]; // 响应内容块列表
  stopReason: CanonicalStopReason; // 归一化结束原因
  usage: CanonicalUsage; // 归一化用量统计
}

export type CanonicalEvent = // 零全流缓冲流式增量事件 IR
  | { kind: "start"; id: string; model: string } // 响应起始元信息（不触发不可撤回语义边界）
  | { kind: "ping" } // 心跳保活事件（不触发不可撤回语义边界）
  | { kind: "text"; delta: string } // 非空正文文本增量（触发 emittedSemantic）
  | { kind: "think"; delta: string } // 推理文本增量
  | { kind: "signature"; signature: string; toolCallId?: string } // 推理或工具调用签名事件
  | { kind: "sealed"; data: string; sealedBy: "anthropic" | "responses" } // 加密推理透传事件
  | { kind: "tool_start"; index: number; id: string; name: string; signature?: string } // 工具调用开始（触发 emittedSemantic）
  | { kind: "tool_args"; index: number; id?: string; delta: string } // 工具调用参数增量（触发 emittedSemantic）
  | { kind: "usage"; usage: CanonicalUsage } // 用量统计事件
  | { kind: "stop"; reason: CanonicalStopReason } // 正常流终止事件
  | { kind: "error"; code: string; message: string; statusCode?: number }; // 协议内结构化错误事件

export function isIrrevocableSemanticEvent(event: CanonicalEvent): boolean { // 严格判定是否越过不可撤回语义输出边界（03 §3.2A）
  if (event.kind === "text") return event.delta.length > 0; // 仅非空正文增量触发
  if (event.kind === "tool_start") return true; // 首个工具调用开始/名称片段立即触发
  if (event.kind === "tool_args") return event.delta.length > 0; // 首个非空工具参数片段立即触发
  return false; // start/ping/usage/空增量/纯角色声明均不触发
}
