import http, { type IncomingHttpHeaders, type Server as HttpServer } from "node:http"; // 引入原生 HTTP 服务构建本地确定性上游与 OAuth 桩
import { performance } from "node:perf_hooks"; // 引入单调高精度时钟供 TC-011 直连基线采样
import type { ProviderProtocol } from "../../../server/modules/providers/types"; // 引入四类线协议枚举类型

// 改动原因：实现 M1 专属本地确定性四协议 LLM 上游桩与三厂商 OAuth 桩；业务背景：支撑 TC-010..015 的半包/合包 UTF-8 流、门闩、故障注入、NFR-01 直连基线与 OAuth 双 epoch 屏障（04 §4 / MOCK-001/002）；影响范围：tests/providers/

export const ORACLE_TEXT = "你好🙂"; // TC-010 统一多字节 UTF-8 中文 + 4 字节 Emoji 文本基线
export const ORACLE_TOOL_1 = { // TC-010 工具 1：含引号、反斜杠与换行转义的参数对象
  id: "call_1",
  name: "qa_echo",
  argumentsObj: { text: 'hello "quoted" \\ line1\nline2' },
};
export const ORACLE_TOOL_2 = { // TC-010 工具 2：简单双字段整型对象
  id: "call_2",
  name: "qa_sum",
  argumentsObj: { a: 1, b: 2 },
};
export const ORACLE_USAGE = { inputTokens: 11, outputTokens: 7, totalTokens: 18 }; // TC-010 统一 Token 用量基线
export const ORACLE_THINKING = { text: "reasoning-trace-ok", signature: "sig_qa_bound_001" }; // TC-010 Thinking 签名绑定基线

export interface CapturedUpstreamRequest { // 上游桩捕获的单次请求明细
  method: string; // HTTP 方法
  url: string; // 原始路径与查询串
  pathname: string; // 去除查询串后的路径
  headers: IncomingHttpHeaders; // 原始请求头
  body: Record<string, unknown>; // 已解析 JSON 请求体
  monotonicStartMs: number; // handler 入口高精度单调时间戳（毫秒）
  aborted: boolean; // 是否由客户端（网关）中途取消
}

export interface UpstreamBehavior { // 单次上游请求的可控响应剧本
  mode?:
    | "ok_oracle" // 正常返回 TC-010 完整 oracle（非流式或流式）
    | "fast_text" // 快速返回简短文本（用于 NFR-01 吞吐与首语义基准）
    | "mid_stream_error" // 流式发出协议内结构化错误事件
    | "eof_after_text" // 发出首个非空文本后直接 EOF 不发终结帧
    | "eof_after_tool" // 发出首个工具片段后直接 EOF 不发终结帧
    | "hang_after_role" // 发送 HTTP 200 SSE 头与纯 role/ping 帧后挂起
    | "hang_before_headers" // 接收请求体后不发任何响应头直接挂起
    | "abort_wait" // 发送首个文本后等待网关取消上游连接
    | "http_error"; // 返回指定非 2xx HTTP 错误状态码与头/体
  streamChunking?: "normal" | "half_packet" | "coalesced" | "gated_tail"; // SSE 切片与门闩模式
  includeThinking?: boolean; // 是否附带 Thinking 思维链与签名
  includeTools?: boolean; // 是否附带 qa_echo 与 qa_sum 两个工具调用（默认 ok_oracle 为 true）
  httpStatus?: number; // http_error 时的状态码
  httpHeaders?: Record<string, string>; // http_error 时的附加响应头（如 Retry-After）
  httpBody?: unknown; // http_error 时的 JSON 或文本响应体
  holdBeforeRespond?: Promise<void>; // 发送响应前的可控门闩（用于并发排序/禁用竞态）
  tailLatch?: Promise<void>; // gated_tail 模式下发送完首语义后等待释放的门闩
  onFirstSemanticSent?: () => void; // 发送首个语义片段后的观测回调
  onAborted?: () => void; // 上游感知连接被取消时的观测回调
}

export interface Deferred<T = void> { // 轻量可控门闩工具
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (err: unknown) => void;
}

export function createDeferred<T = void>(): Deferred<T> { // 构造可控门闩（用于测试精准编排时序，禁用 sleep）
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function detectProtocolFromPath(pathname: string, fallback: ProviderProtocol): ProviderProtocol { // 按请求路径识别上游期望协议
  if (pathname.includes("/chat/completions")) return "openai_chat";
  if (pathname.includes("/responses")) return "openai_responses";
  if (pathname.includes("/messages")) return "anthropic_messages";
  if (pathname.includes("/v1beta/models")) return "gemini";
  return fallback;
}

function extractRequestedModel(protocol: ProviderProtocol, pathname: string, body: Record<string, unknown>): string { // 提取上游实际收到的模型名
  if (protocol === "gemini") {
    const match = /\/models\/([^/:]+):/.exec(pathname);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  return typeof body.model === "string" && body.model ? body.model : "qa-model";
}

function buildNonStreamOracleBody( // 按指定上游协议构造非流式 TC-010 完整响应体
  protocol: ProviderProtocol,
  model: string,
  opts: { includeTools: boolean; includeThinking: boolean; fastText?: boolean },
): Record<string, unknown> {
  const text = opts.fastText ? "ok" : ORACLE_TEXT;
  const arg1Str = JSON.stringify(ORACLE_TOOL_1.argumentsObj);
  const arg2Str = JSON.stringify(ORACLE_TOOL_2.argumentsObj);

  if (protocol === "openai_chat") {
    return {
      id: "chatcmpl_mock_1",
      object: "chat.completion",
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: text,
            ...(opts.includeThinking ? { reasoning_content: ORACLE_THINKING.text } : {}),
            ...(opts.includeTools
              ? {
                  tool_calls: [
                    { id: ORACLE_TOOL_1.id, type: "function", function: { name: ORACLE_TOOL_1.name, arguments: arg1Str } },
                    { id: ORACLE_TOOL_2.id, type: "function", function: { name: ORACLE_TOOL_2.name, arguments: arg2Str } },
                  ],
                }
              : {}),
          },
          finish_reason: opts.includeTools ? "tool_calls" : "stop",
        },
      ],
      usage: {
        prompt_tokens: ORACLE_USAGE.inputTokens,
        completion_tokens: ORACLE_USAGE.outputTokens,
        total_tokens: ORACLE_USAGE.totalTokens,
      },
    };
  }

  if (protocol === "openai_responses") {
    const output: Record<string, unknown>[] = [];
    if (opts.includeThinking) {
      output.push({
        type: "reasoning",
        summary: [{ type: "summary_text", text: ORACLE_THINKING.text }],
        encrypted_content: ORACLE_THINKING.signature,
      });
    }
    output.push({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text }],
    });
    if (opts.includeTools) {
      output.push(
        { type: "function_call", call_id: ORACLE_TOOL_1.id, name: ORACLE_TOOL_1.name, arguments: arg1Str },
        { type: "function_call", call_id: ORACLE_TOOL_2.id, name: ORACLE_TOOL_2.name, arguments: arg2Str },
      );
    }
    return {
      id: "resp_mock_1",
      object: "response",
      model,
      status: "completed",
      output,
      usage: {
        input_tokens: ORACLE_USAGE.inputTokens,
        output_tokens: ORACLE_USAGE.outputTokens,
        total_tokens: ORACLE_USAGE.totalTokens,
      },
    };
  }

  if (protocol === "anthropic_messages") {
    const content: Record<string, unknown>[] = [];
    if (opts.includeThinking) {
      content.push({ type: "thinking", thinking: ORACLE_THINKING.text, signature: ORACLE_THINKING.signature });
    }
    content.push({ type: "text", text });
    if (opts.includeTools) {
      content.push(
        { type: "tool_use", id: ORACLE_TOOL_1.id, name: ORACLE_TOOL_1.name, input: ORACLE_TOOL_1.argumentsObj },
        { type: "tool_use", id: ORACLE_TOOL_2.id, name: ORACLE_TOOL_2.name, input: ORACLE_TOOL_2.argumentsObj },
      );
    }
    return {
      id: "msg_mock_1",
      type: "message",
      role: "assistant",
      model,
      content,
      stop_reason: opts.includeTools ? "tool_use" : "end_turn",
      usage: { input_tokens: ORACLE_USAGE.inputTokens, output_tokens: ORACLE_USAGE.outputTokens },
    };
  }

  // Gemini GenerateContent 非流式响应体
  const parts: Record<string, unknown>[] = [];
  if (opts.includeThinking) {
    parts.push({ thought: true, text: ORACLE_THINKING.text, thoughtSignature: ORACLE_THINKING.signature });
  }
  parts.push({ text });
  if (opts.includeTools) {
    parts.push(
      { functionCall: { id: ORACLE_TOOL_1.id, name: ORACLE_TOOL_1.name, args: ORACLE_TOOL_1.argumentsObj } },
      { functionCall: { id: ORACLE_TOOL_2.id, name: ORACLE_TOOL_2.name, args: ORACLE_TOOL_2.argumentsObj } },
    );
  }
  return {
    candidates: [
      {
        index: 0,
        content: { role: "model", parts },
        finishReason: "STOP",
      },
    ],
    usageMetadata: {
      promptTokenCount: ORACLE_USAGE.inputTokens,
      candidatesTokenCount: ORACLE_USAGE.outputTokens,
      totalTokenCount: ORACLE_USAGE.totalTokens,
    },
  };
}

interface StreamEventSegments { // 将流式事件按门闩边界拆分为前导、首语义、尾帧三段
  preSemantic: string[]; // 仅 role/start/ping（不可触发首语义计时或不可撤回边界）
  firstSemantic: string[]; // 首个非空文本或工具片段
  tail: string[]; // 其余工具、usage 与正常终结帧
}

function buildStreamSegments( // 按指定上游协议构造原生 SSE 事件帧序列
  protocol: ProviderProtocol,
  model: string,
  opts: { includeTools: boolean; includeThinking: boolean; fastText?: boolean; mode: UpstreamBehavior["mode"] },
): StreamEventSegments {
  const arg1Str = JSON.stringify(ORACLE_TOOL_1.argumentsObj);
  const arg1PartA = arg1Str.slice(0, 18); // 刻意切在转义字符附近验证流式 JSON 重组
  const arg1PartB = arg1Str.slice(18);
  const arg2Str = JSON.stringify(ORACLE_TOOL_2.argumentsObj);

  if (opts.mode === "mid_stream_error") {
    if (protocol === "openai_chat") {
      return {
        preSemantic: [`data: ${JSON.stringify({ id: "cmpl_err", choices: [{ index: 0, delta: { role: "assistant" } }] })}\n\n`],
        firstSemantic: [`data: ${JSON.stringify({ error: { code: "UPSTREAM_FAIL", message: "mock stream error" } })}\n\n`],
        tail: [],
      };
    }
    if (protocol === "openai_responses") {
      return {
        preSemantic: [`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_err", model } })}\n\n`],
        firstSemantic: [`event: error\ndata: ${JSON.stringify({ type: "error", error: { code: "UPSTREAM_FAIL", message: "mock stream error" } })}\n\n`],
        tail: [],
      };
    }
    if (protocol === "anthropic_messages") {
      return {
        preSemantic: [`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_err", model, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`],
        firstSemantic: [`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "UPSTREAM_FAIL", message: "mock stream error" } })}\n\n`],
        tail: [],
      };
    }
    return {
      preSemantic: [],
      firstSemantic: [`data: ${JSON.stringify({ error: { code: 500, status: "UPSTREAM_FAIL", message: "mock stream error" } })}\n\n`],
      tail: [],
    };
  }

  if (protocol === "openai_chat") {
    const preSemantic = [
      `data: ${JSON.stringify({ id: "chatcmpl_s1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
    ];
    if (opts.mode === "eof_after_tool") {
      return {
        preSemantic,
        firstSemantic: [
          `data: ${JSON.stringify({ id: "chatcmpl_s1", model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: ORACLE_TOOL_1.id, type: "function", function: { name: ORACLE_TOOL_1.name, arguments: arg1PartA } }] }, finish_reason: null }] })}\n\n`,
        ],
        tail: [],
      };
    }
    const firstSemantic = [
      `data: ${JSON.stringify({ id: "chatcmpl_s1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: opts.fastText ? "ok" : ORACLE_TEXT }, finish_reason: null }] })}\n\n`,
    ];
    const tail: string[] = [];
    if (opts.includeThinking) {
      tail.push(
        `data: ${JSON.stringify({ id: "chatcmpl_s1", model, choices: [{ index: 0, delta: { reasoning_content: ORACLE_THINKING.text }, finish_reason: null }] })}\n\n`,
      );
    }
    if (opts.includeTools) {
      tail.push(
        `data: ${JSON.stringify({ id: "chatcmpl_s1", model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: ORACLE_TOOL_1.id, type: "function", function: { name: ORACLE_TOOL_1.name, arguments: arg1PartA } }] }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: "chatcmpl_s1", model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: arg1PartB } }] }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: "chatcmpl_s1", model, choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: ORACLE_TOOL_2.id, type: "function", function: { name: ORACLE_TOOL_2.name, arguments: arg2Str } }] }, finish_reason: null }] })}\n\n`,
      );
    }
    tail.push(
      `data: ${JSON.stringify({ id: "chatcmpl_s1", model, choices: [{ index: 0, delta: {}, finish_reason: opts.includeTools ? "tool_calls" : "stop" }], usage: { prompt_tokens: ORACLE_USAGE.inputTokens, completion_tokens: ORACLE_USAGE.outputTokens, total_tokens: ORACLE_USAGE.totalTokens } })}\n\n`,
      "data: [DONE]\n\n",
    );
    return { preSemantic, firstSemantic, tail };
  }

  if (protocol === "openai_responses") {
    const preSemantic = [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_s1", model, status: "in_progress" } })}\n\n`,
    ];
    if (opts.mode === "eof_after_tool") {
      return {
        preSemantic,
        firstSemantic: [
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: ORACLE_TOOL_1.id, name: ORACLE_TOOL_1.name } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: arg1PartA })}\n\n`,
        ],
        tail: [],
      };
    }
    const firstSemantic = [
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: opts.fastText ? "ok" : ORACLE_TEXT })}\n\n`,
    ];
    const tail: string[] = [];
    if (opts.includeThinking) {
      tail.push(
        `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: ORACLE_THINKING.text })}\n\n`,
      );
    }
    if (opts.includeTools) {
      tail.push(
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: ORACLE_TOOL_1.id, name: ORACLE_TOOL_1.name } })}\n\n`,
        `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 1, delta: arg1PartA })}\n\n`,
        `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 1, delta: arg1PartB })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", call_id: ORACLE_TOOL_1.id, name: ORACLE_TOOL_1.name } })}\n\n`,
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 2, item: { type: "function_call", call_id: ORACLE_TOOL_2.id, name: ORACLE_TOOL_2.name } })}\n\n`,
        `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 2, delta: arg2Str })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 2, item: { type: "function_call", call_id: ORACLE_TOOL_2.id, name: ORACLE_TOOL_2.name } })}\n\n`,
      );
    }
    tail.push(
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_s1", status: "completed", usage: { input_tokens: ORACLE_USAGE.inputTokens, output_tokens: ORACLE_USAGE.outputTokens, total_tokens: ORACLE_USAGE.totalTokens } } })}\n\n`,
    );
    return { preSemantic, firstSemantic, tail };
  }

  if (protocol === "anthropic_messages") {
    const preSemantic = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_s1", role: "assistant", model, usage: { input_tokens: ORACLE_USAGE.inputTokens, output_tokens: 0 } } })}\n\n`,
      `event: ping\ndata: ${JSON.stringify({ type: "ping" })}\n\n`,
    ];
    if (opts.mode === "eof_after_tool") {
      return {
        preSemantic,
        firstSemantic: [
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: ORACLE_TOOL_1.id, name: ORACLE_TOOL_1.name, input: {} } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: arg1PartA } })}\n\n`,
        ],
        tail: [],
      };
    }
    const firstSemantic = [
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: opts.fastText ? "ok" : ORACLE_TEXT } })}\n\n`,
    ];
    const tail: string[] = [
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    ];
    let idx = 1;
    if (opts.includeThinking) {
      tail.push(
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "thinking", thinking: "" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "thinking_delta", thinking: ORACLE_THINKING.text } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "signature_delta", signature: ORACLE_THINKING.signature } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`,
      );
      idx += 1;
    }
    if (opts.includeTools) {
      tail.push(
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "tool_use", id: ORACLE_TOOL_1.id, name: ORACLE_TOOL_1.name, input: {} } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: arg1PartA } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: arg1PartB } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`,
      );
      idx += 1;
      tail.push(
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "tool_use", id: ORACLE_TOOL_2.id, name: ORACLE_TOOL_2.name, input: {} } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: arg2Str } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`,
      );
    }
    tail.push(
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: opts.includeTools ? "tool_use" : "end_turn" }, usage: { output_tokens: ORACLE_USAGE.outputTokens } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    );
    return { preSemantic, firstSemantic, tail };
  }

  // Gemini SSE 流式事件序列
  const preSemantic = [`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "" }] } }] })}\n\n`];
  if (opts.mode === "eof_after_tool") {
    return {
      preSemantic,
      firstSemantic: [
        `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ functionCall: { id: ORACLE_TOOL_1.id, name: ORACLE_TOOL_1.name, args: ORACLE_TOOL_1.argumentsObj } }] } }] })}\n\n`,
      ],
      tail: [],
    };
  }
  const firstSemantic = [
    `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: opts.fastText ? "ok" : ORACLE_TEXT }] } }] })}\n\n`,
  ];
  const tail: string[] = [];
  if (opts.includeThinking) {
    tail.push(
      `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ thought: true, text: ORACLE_THINKING.text, thoughtSignature: ORACLE_THINKING.signature }] } }] })}\n\n`,
    );
  }
  if (opts.includeTools) {
    tail.push(
      `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ functionCall: { id: ORACLE_TOOL_1.id, name: ORACLE_TOOL_1.name, args: ORACLE_TOOL_1.argumentsObj } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ functionCall: { id: ORACLE_TOOL_2.id, name: ORACLE_TOOL_2.name, args: ORACLE_TOOL_2.argumentsObj } }] } }] })}\n\n`,
    );
  }
  tail.push(
    `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: ORACLE_USAGE.inputTokens, candidatesTokenCount: ORACLE_USAGE.outputTokens, totalTokenCount: ORACLE_USAGE.totalTokens } })}\n\n`,
  );
  return { preSemantic, firstSemantic, tail };
}

function splitHalfPacketBuffers(rawUtf8: Buffer): Buffer[] { // 刻意在多字节 UTF-8 首字节后、JSON 转义反斜杠后与 \n\n SSE 分隔符中切分 TCP 写入包
  const cuts = new Set<number>();
  const niFirstByte = Buffer.from("你", "utf8")[0]!; // 0xE4
  const emojiFirstByte = Buffer.from("🙂", "utf8")[0]!; // 0xF0

  for (let i = 0; i < rawUtf8.length - 1; i += 1) {
    const b = rawUtf8[i]!;
    const next = rawUtf8[i + 1]!;
    if (b === niFirstByte || b === emojiFirstByte) { // 中文 3 字节与 Emoji 4 字节 UTF-8 首字节后立即切包
      cuts.add(i + 1);
    }
    if (b === 0x5c && (next === 0x22 || next === 0x5c || next === 0x6e)) { // JSON 转义符后立即切包
      cuts.add(i + 1);
    }
    if (b === 0x0a && next === 0x0a) { // SSE 双换行分隔符中间切包
      cuts.add(i + 1);
    }
  }

  const sorted = [...cuts].filter((pos) => pos > 0 && pos < rawUtf8.length).sort((a, b) => a - b);
  if (sorted.length === 0) return [rawUtf8];
  const parts: Buffer[] = [];
  let prev = 0;
  for (const cut of sorted) {
    parts.push(rawUtf8.subarray(prev, cut));
    prev = cut;
  }
  if (prev < rawUtf8.length) parts.push(rawUtf8.subarray(prev));
  return parts;
}

export class MockLlmUpstream { // 本地回环四协议可控上游桩（支持 TCP 切片、门闩、故障注入与取消观测）
  private readonly defaultProtocol: ProviderProtocol;
  private readonly server: HttpServer;
  private readonly sockets = new Set<import("node:net").Socket>();
  private readonly queue: UpstreamBehavior[] = [];
  private defaultBehavior: UpstreamBehavior = { mode: "ok_oracle", streamChunking: "normal", includeTools: true };
  readonly requests: CapturedUpstreamRequest[] = [];
  onRequestStart?: (info: { pathname: string; monotonicStartMs: number }) => void; // 供 TC-011 采集直连入口单调时间
  port = 0;

  constructor(defaultProtocol: ProviderProtocol = "openai_chat") { // 初始化原生 HTTP 服务（开启 TCP_NODELAY 保证真切片）
    this.defaultProtocol = defaultProtocol;
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server.on("connection", (socket) => {
      socket.setNoDelay(true);
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  get baseUrl(): string { // 返回可供账号配置使用的本地回环 Base URL
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> { // 监听 127.0.0.1 随机空闲端口
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        this.port = addr && typeof addr === "object" ? addr.port : 0;
        resolve();
      });
    });
  }

  async close(): Promise<void> { // 彻底销毁所有连接并关闭监听端口
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  setDefaultBehavior(behavior: UpstreamBehavior): void { // 覆盖默认上游响应剧本
    this.defaultBehavior = behavior;
  }

  enqueueBehavior(...behaviors: UpstreamBehavior[]): void { // 追加一次性 FIFO 剧本队列
    this.queue.push(...behaviors);
  }

  reset(): void { // 清空历史请求记录与一次性队列
    this.requests.length = 0;
    this.queue.length = 0;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const monotonicStartMs = performance.now(); // 立即采集 handler 入口单调时间戳
    const urlObj = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
    this.onRequestStart?.({ pathname: urlObj.pathname, monotonicStartMs });

    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : (c as Buffer));
    }
    let body: Record<string, unknown> = {};
    try {
      const txt = Buffer.concat(chunks).toString("utf8").trim();
      if (txt) body = JSON.parse(txt) as Record<string, unknown>;
    } catch {
      body = {};
    }

    const record: CapturedUpstreamRequest = {
      method: req.method ?? "POST",
      url: req.url ?? "/",
      pathname: urlObj.pathname,
      headers: { ...req.headers },
      body,
      monotonicStartMs,
      aborted: false,
    };
    this.requests.push(record);

    const behavior = this.queue.shift() ?? this.defaultBehavior;
    const mode = behavior.mode ?? "ok_oracle";
    const protocol = detectProtocolFromPath(urlObj.pathname, this.defaultProtocol);
    const model = extractRequestedModel(protocol, urlObj.pathname, body);
    const isStream =
      protocol === "gemini"
        ? urlObj.pathname.includes(":streamGenerateContent")
        : body.stream === true;

    let closedEarly = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        closedEarly = true;
        record.aborted = true;
        behavior.onAborted?.();
      }
    });

    if (behavior.holdBeforeRespond) {
      await behavior.holdBeforeRespond;
      if (closedEarly) return;
    }

    if (mode === "hang_before_headers") { // 已收包但永久挂起，等待网关读超时或取消
      return;
    }

    if (mode === "http_error") {
      const status = behavior.httpStatus ?? 503;
      const bodyStr =
        typeof behavior.httpBody === "string"
          ? behavior.httpBody
          : JSON.stringify(behavior.httpBody ?? { error: { code: `HTTP_${status}`, message: `Mock error ${status}` } });
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      for (const [k, v] of Object.entries(behavior.httpHeaders ?? {})) {
        res.setHeader(k, v);
      }
      res.end(bodyStr);
      return;
    }

    if (!isStream && mode !== "hang_after_role") {
      const payload = buildNonStreamOracleBody(protocol, model, {
        includeTools: behavior.includeTools ?? mode === "ok_oracle",
        includeThinking: Boolean(behavior.includeThinking),
        fastText: mode === "fast_text",
      });
      res.statusCode = 200;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify(payload));
      return;
    }

    // 流式 SSE 响应分支
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.setHeader("cache-control", "no-cache");
    res.setHeader("connection", "keep-alive");
    res.flushHeaders();

    const segments = buildStreamSegments(protocol, model, {
      includeTools: behavior.includeTools ?? mode === "ok_oracle",
      includeThinking: Boolean(behavior.includeThinking),
      fastText: mode === "fast_text",
      mode,
    });

    const writeChunkList = async (frames: string[], chunking: UpstreamBehavior["streamChunking"]): Promise<void> => {
      if (frames.length === 0 || closedEarly) return;
      if (chunking === "coalesced") { // 单次 TCP 写入合并全部事件
        res.write(Buffer.from(frames.join(""), "utf8"));
        return;
      }
      if (chunking === "half_packet") { // 拆成半包多字节 UTF-8 与 JSON 转义碎片，经事件循环分次写入
        const pieces = splitHalfPacketBuffers(Buffer.from(frames.join(""), "utf8"));
        for (const piece of pieces) {
          if (closedEarly) return;
          res.write(piece);
          await new Promise<void>((r) => setImmediate(r));
        }
        return;
      }
      for (const frame of frames) {
        if (closedEarly) return;
        res.write(frame);
      }
    };

    if (mode === "hang_after_role") { // 仅发 HTTP 200 头与纯 role/ping 帧，随后挂起测试 UPSTREAM_RESULT_UNKNOWN
      await writeChunkList(segments.preSemantic, "normal");
      return;
    }

    if (behavior.streamChunking === "gated_tail") { // 门闩模式：先发前导+首语义，等测试解码后再发尾帧
      await writeChunkList(segments.preSemantic, "normal");
      await writeChunkList(segments.firstSemantic, "normal");
      behavior.onFirstSemanticSent?.();
      if (behavior.tailLatch) {
        await behavior.tailLatch;
      }
      if (closedEarly) return;
      await writeChunkList(segments.tail, "normal");
      if (!closedEarly) res.end();
      return;
    }

    if (mode === "eof_after_text" || mode === "eof_after_tool") { // 发完首语义后立即断开不发终结帧
      await writeChunkList(segments.preSemantic, "normal");
      await writeChunkList(segments.firstSemantic, "normal");
      behavior.onFirstSemanticSent?.();
      res.end();
      return;
    }

    if (mode === "abort_wait") { // 发完首语义后等待客户端中止
      await writeChunkList(segments.preSemantic, "normal");
      await writeChunkList(segments.firstSemantic, "normal");
      behavior.onFirstSemanticSent?.();
      return;
    }

    const allFrames = [...segments.preSemantic, ...segments.firstSemantic, ...segments.tail];
    await writeChunkList(allFrames, behavior.streamChunking ?? "normal");
    if (!closedEarly) res.end();
  }
}

export interface CapturedTokenExchange { // 捕获的 OAuth token 端点请求详情
  grantType: string;
  contentType: string;
  params: Record<string, string>;
  headers: IncomingHttpHeaders;
  rawBody: string;
}

export class MockOAuthServer { // 三厂商 OAuth 本地确定性 Mock 服务端（支持双 epoch 刷新屏障与 AGY 项目发现）
  private readonly server: HttpServer;
  private readonly sockets = new Set<import("node:net").Socket>();
  private tokenCounter = 0;
  readonly tokenRequests: CapturedTokenExchange[] = [];
  readonly codeAssistCalls: Array<{ path: string; authHeader: string | undefined }> = [];
  readonly bootstrapCalls: Array<{ authHeader: string | undefined }> = [];
  onRefreshToken?: (req: CapturedTokenExchange) => Promise<{ status: number; body: Record<string, unknown> }>; // 可控刷新处理钩子
  port = 0;

  constructor() {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        this.port = addr && typeof addr === "object" ? addr.port : 0;
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  reset(): void {
    this.tokenRequests.length = 0;
    this.codeAssistCalls.length = 0;
    this.bootstrapCalls.length = 0;
    this.onRefreshToken = undefined;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const urlObj = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : (c as Buffer));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");

    if (urlObj.pathname === "/v1internal:loadCodeAssist") {
      this.codeAssistCalls.push({ path: urlObj.pathname, authHeader: req.headers.authorization });
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ cloudaicompanionProject: "" })); // 返回空促使后续调用 onboardUser，覆盖两条 AGY 请求
      return;
    }

    if (urlObj.pathname === "/v1internal:onboardUser") {
      this.codeAssistCalls.push({ path: urlObj.pathname, authHeader: req.headers.authorization });
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ response: { cloudaicompanionProject: "qa-agy-project-01" } }));
      return;
    }

    if (urlObj.pathname === "/bootstrap") {
      this.bootstrapCalls.push({ authHeader: req.headers.authorization });
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (urlObj.pathname === "/oauth/token") {
      const contentType = String(req.headers["content-type"] ?? "");
      const params: Record<string, string> = {};
      if (contentType.includes("application/json")) {
        const parsed = JSON.parse(rawBody || "{}") as Record<string, unknown>;
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") params[k] = v;
        }
      } else {
        const form = new URLSearchParams(rawBody);
        for (const [k, v] of form.entries()) {
          params[k] = v;
        }
      }

      const grantType = params.grant_type ?? "";
      const captured: CapturedTokenExchange = {
        grantType,
        contentType,
        params,
        headers: { ...req.headers },
        rawBody,
      };
      this.tokenRequests.push(captured);

      if (grantType === "refresh_token" && this.onRefreshToken) {
        const result = await this.onRefreshToken(captured);
        res.statusCode = result.status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(result.body));
        return;
      }

      this.tokenCounter += 1;
      const seq = this.tokenCounter;
      const jwtPayload = Buffer.from(JSON.stringify({ sub: `user_${seq}`, email: `qa${seq}@example.test` }), "utf8").toString("base64url");
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          access_token: `mock_access_tok_${seq}`,
          refresh_token: `mock_refresh_tok_${seq}`,
          id_token: `hdr.${jwtPayload}.sig`,
          expires_in: 3600,
          token_type: "Bearer",
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.end("Not Found");
  }
}
