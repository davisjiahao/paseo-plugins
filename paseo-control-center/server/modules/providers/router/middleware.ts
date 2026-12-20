import type { GatewayEventView } from "../../../../shared/rpc"; // 引入轻量网关流水契约类型
import type { Redactor } from "../../../core/redactor"; // 引入统一文本脱敏器（仅调 redactString，严禁调 redactStructuredConfig）
import type { CanonicalPart, CanonicalRequest } from "../ir/types"; // 引入 Canonical IR 请求与内容块类型
import type { ModelRewriteRule, OutboundPolicy, OutboundRedactionMode } from "../types"; // 引入路由组出站策略与改写规则类型

// 改动原因：实现出站 Canonical IR 文本脱敏与参数覆写中间件、安全正则校验（防 ReDoS）、确定性 Token 估算及 100 条有界内存流水环；业务背景：保障出站脱敏绝不破坏 thinking.signature/maxTokens/tool_use.id/base64，流水绝不留正文或密钥明文；影响范围：server/modules/providers/

const MAX_REGEX_LENGTH = 256; // 正则最大长度限制（防超长表达式）
const DEFAULT_EVENT_BUFFER_CAPACITY = 100; // 内存网关流水环形缓冲默认上限

/**
 * 扫描正则结构是否存在嵌套量词（如 `(a+)+`, `(.*a){2,}`）或量化反向引用，预防灾难性回溯（ReDoS）。
 */
function hasUnsafeNestedQuantifier(pattern: string): boolean {
  const stack: Array<{ hasQuantifier: boolean }> = [];
  let inCharClass = false;
  let escaped = false;

  const isQuantifierAt = (idx: number): { isQuant: boolean; isRepeating: boolean; nextIdx: number } => {
    const ch = pattern[idx];
    if (ch === "*" || ch === "+") {
      return { isQuant: true, isRepeating: true, nextIdx: idx + 1 };
    }
    if (ch === "?") {
      return { isQuant: true, isRepeating: false, nextIdx: idx + 1 };
    }
    if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(idx));
      if (m) {
        const min = Number(m[1]);
        const hasComma = m[0].includes(",");
        const max = m[2] ? Number(m[2]) : hasComma ? Number.POSITIVE_INFINITY : min;
        return { isQuant: true, isRepeating: max > 1, nextIdx: idx + m[0].length };
      }
    }
    return { isQuant: false, isRepeating: false, nextIdx: idx };
  };

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (escaped) {
      if (!inCharClass && ch >= "1" && ch <= "9") { // 反向引用带重复量词极易触发回溯爆炸
        const q = isQuantifierAt(i + 1);
        if (q.isRepeating || stack.some((f) => f.hasQuantifier)) {
          return true;
        }
      }
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasQuantifier: false });
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      const q = isQuantifierAt(i + 1);
      if (frame && frame.hasQuantifier && q.isRepeating) {
        return true; // 组内已含重复量词且组外再套重复量词 -> 拒绝
      }
      if (frame && (frame.hasQuantifier || q.isRepeating) && stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true; // 向上冒泡嵌套量词状态
      }
      if (q.isQuant) {
        i = q.nextIdx - 1;
      }
      continue;
    }
    const q = isQuantifierAt(i);
    if (q.isRepeating) {
      if (stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      i = q.nextIdx - 1;
    }
  }
  return false;
}

export function validateSafeRegexPattern( // 统一安全正则校验（rpc 保存与运行期共用）
  pattern: string,
  options?: { disallowEmptyMatch?: boolean; flags?: string },
): { ok: true; regex: RegExp } | { ok: false; reason: string } {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { ok: false, reason: "正则表达式不能为空" };
  }
  if (pattern.length > MAX_REGEX_LENGTH) {
    return { ok: false, reason: `正则表达式长度超过上限 (${MAX_REGEX_LENGTH})` };
  }
  if (hasUnsafeNestedQuantifier(pattern)) {
    return { ok: false, reason: "正则表达式包含高风险嵌套量词或回溯模式，已被安全策略拒绝" };
  }
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, options?.flags ?? "");
  } catch (err) {
    return { ok: false, reason: `无效正则表达式: ${(err as Error).message}` };
  }
  if (options?.disallowEmptyMatch) {
    regex.lastIndex = 0;
    if (regex.test("")) {
      return { ok: false, reason: "自定义脱敏规则不允许匹配空字符串" };
    }
    regex.lastIndex = 0;
  }
  return { ok: true, regex };
}

export function applyModelRewriteRules( // 按序执行模型名改写规则（优先匹配目标模型，未命中时回退匹配请求模型别名）
  upstreamModel: string,
  requestedModel: string,
  resolvedModel: string,
  rules: readonly ModelRewriteRule[] | undefined,
): string {
  if (!rules || rules.length === 0) return upstreamModel;
  let current = upstreamModel;
  for (const rule of rules) {
    const checked = validateSafeRegexPattern(rule.pattern);
    if (!checked.ok) continue; // 运行期兜底跳过非法历史规则，避免崩溃
    const re = checked.regex;
    if (re.test(current)) {
      current = current.replace(re, rule.replacement);
      continue;
    }
    if (requestedModel !== current && re.test(requestedModel)) {
      current = requestedModel.replace(re, rule.replacement);
      continue;
    }
    if (resolvedModel !== current && resolvedModel !== requestedModel && re.test(resolvedModel)) {
      current = resolvedModel.replace(re, rule.replacement);
    }
  }
  return current || upstreamModel;
}

function hasMultimodalPart(parts: readonly CanonicalPart[]): boolean { // 递归检测消息块是否包含图片或文档多模态内容
  for (const part of parts) {
    if (part.kind === "image" || part.kind === "document") {
      return true;
    }
    if (part.kind === "tool_result" && part.parts && hasMultimodalPart(part.parts)) {
      return true;
    }
  }
  return false;
}

export function requestHasMultimodalContent(req: CanonicalRequest): boolean { // 判断请求是否含 image/document 多模态块
  return req.messages.some((msg) => hasMultimodalPart(msg.parts));
}

export function estimateTextTokens(text: string): number { // 确定性文本 Token 启发式估算（ASCII ~4 chars/tok，非 ASCII/CJK ~0.7 tok/char）
  if (!text) return 0;
  let asciiCount = 0;
  let nonAsciiCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) <= 0x7f) {
      asciiCount += 1;
    } else {
      nonAsciiCount += 1;
    }
  }
  return Math.ceil(asciiCount / 4 + nonAsciiCount * 0.7);
}

function estimatePartsTokens(parts: readonly CanonicalPart[]): number { // 估算一组内容块的输入 Token 数（含多模态基础开销，不按 base64 膨胀）
  let total = 0;
  for (const part of parts) {
    switch (part.kind) {
      case "text":
        total += estimateTextTokens(part.text);
        break;
      case "thinking":
        total += estimateTextTokens(part.text);
        break;
      case "sealed":
        total += 128; // 加密推理块固定基础开销
        break;
      case "image":
        total += 1_000; // 图片多模态固定基础估算（不计 base64 原始字节）
        break;
      case "document":
        if (part.source.type === "text") {
          total += estimateTextTokens(part.source.text);
        } else {
          total += 1_500; // 二进制/URL 文档固定基础估算
        }
        break;
      case "tool_call":
        total += 8 + estimateTextTokens(part.name) + estimateTextTokens(part.argumentsJson);
        break;
      case "tool_result":
        total += 4 + estimateTextTokens(part.content);
        if (part.parts && part.parts.length > 0) {
          total += estimatePartsTokens(part.parts);
        }
        break;
    }
  }
  return total;
}

export function estimateCanonicalInputTokens(req: CanonicalRequest): number { // 估算整条 CanonicalRequest 的输入 Token 数（供能力路由、TPM 限流与 count_tokens 本地回退共用）
  let total = 0;
  if (req.systemParts && req.systemParts.length > 0) {
    for (const sp of req.systemParts) {
      total += estimateTextTokens(sp.text);
    }
  } else if (req.system) {
    total += estimateTextTokens(req.system);
  }
  for (const msg of req.messages) {
    total += 4 + estimatePartsTokens(msg.parts); // 每条消息附加 4 token 角色帧开销
  }
  if (req.tools && req.tools.length > 0) {
    for (const tool of req.tools) {
      total += 12 + estimateTextTokens(tool.name);
      if (tool.description) total += estimateTextTokens(tool.description);
      total += estimateTextTokens(JSON.stringify(tool.parameters));
    }
  }
  return Math.max(0, Math.trunc(total));
}

export function estimateEmbeddingsInputTokens(input: unknown): number { // 估算 /v1/embeddings 请求体的输入 Token 数
  if (typeof input === "string") {
    return Math.max(1, estimateTextTokens(input));
  }
  if (Array.isArray(input)) {
    let sum = 0;
    for (const item of input) {
      if (typeof item === "string") {
        sum += estimateTextTokens(item);
      } else if (Array.isArray(item)) {
        sum += item.length; // token id 数组直接按长度计
      }
    }
    return Math.max(1, sum);
  }
  return 1;
}

function joinSystemText(prefix: string | undefined, base: string | undefined, suffix: string | undefined): string | undefined { // 拼接系统提示前缀/后缀（仅当实际有值时生效）
  const chunks: string[] = [];
  if (prefix && prefix.length > 0) chunks.push(prefix);
  if (base && base.length > 0) chunks.push(base);
  if (suffix && suffix.length > 0) chunks.push(suffix);
  if (chunks.length === 0) return base;
  return chunks.join("\n");
}

function compileCustomRedactionRegexes(patterns: readonly string[] | undefined): RegExp[] { // 预编译已校验的自定义脱敏正则列表
  if (!patterns || patterns.length === 0) return [];
  const compiled: RegExp[] = [];
  for (const pattern of patterns) {
    const checked = validateSafeRegexPattern(pattern, { disallowEmptyMatch: true, flags: "g" });
    if (checked.ok) {
      compiled.push(checked.regex);
    }
  }
  return compiled;
}

function redactSingleText( // 仅对单段纯文本执行 redactString + 自定义正则脱敏并返回命中计数
  text: string,
  redactor: Redactor,
  customRegexes: readonly RegExp[],
): { text: string; hits: number } {
  if (!text) return { text, hits: 0 };
  let hits = 0;
  let next = redactor.redactString(text);
  if (next !== text) {
    hits += 1; // 内置敏感密钥/模式命中
  }
  for (const re of customRegexes) {
    re.lastIndex = 0;
    next = next.replace(re, () => {
      hits += 1;
      return "[REDACTED]";
    });
  }
  return { text: next, hits };
}

function redactCanonicalParts( // 严格仅遍历 text 块、纯文本 document 块与 tool_result 文本部分；绝不触碰 thinking.signature/tool_call/sealed/image/document base64 或 url
  parts: readonly CanonicalPart[],
  redactor: Redactor,
  customRegexes: readonly RegExp[],
): { parts: CanonicalPart[]; hits: number } {
  let totalHits = 0;
  let changed = false;
  const nextParts = parts.map((part): CanonicalPart => {
    if (part.kind === "text") {
      const res = redactSingleText(part.text, redactor, customRegexes);
      if (res.hits > 0) {
        totalHits += res.hits;
        changed = true;
        return { ...part, text: res.text };
      }
      return part;
    }
    if (part.kind === "document" && part.source.type === "text") { // 覆盖纯文本文档块脱敏（不触碰 base64/url 源）
      const res = redactSingleText(part.source.text, redactor, customRegexes);
      if (res.hits > 0) {
        totalHits += res.hits;
        changed = true;
        return { ...part, source: { ...part.source, text: res.text } };
      }
      return part;
    }
    if (part.kind === "tool_result") {
      const contentRes = redactSingleText(part.content, redactor, customRegexes);
      let nestedHits = 0;
      let nextNestedParts = part.parts;
      if (part.parts && part.parts.length > 0) {
        const nested = redactCanonicalParts(part.parts, redactor, customRegexes);
        nestedHits = nested.hits;
        if (nested.hits > 0) {
          nextNestedParts = nested.parts;
        }
      }
      if (contentRes.hits > 0 || nestedHits > 0) {
        totalHits += contentRes.hits + nestedHits;
        changed = true;
        return {
          ...part,
          content: contentRes.text,
          ...(nextNestedParts !== undefined ? { parts: nextNestedParts } : {}),
        };
      }
      return part;
    }
    // 严格跳过 thinking（含 signature）、sealed、tool_call（含 id 与 argumentsJson 结构键）、image、document base64/url
    return part;
  });
  return { parts: changed ? nextParts : (parts as CanonicalPart[]), hits: totalHits };
}

export type OutboundMiddlewareResult =
  | {
      ok: true;
      request: CanonicalRequest;
      redactionAction: OutboundRedactionMode;
      redactionHits: number;
    }
  | {
      ok: false;
      statusCode: 400;
      code: "OUTBOUND_REDACTION_BLOCKED";
      message: string;
      redactionAction: "block";
      redactionHits: number;
    };

export function applyOutboundMiddleware( // 执行出站脱敏与路由组参数覆写（默认 redactionMode="off" 零开销直通）
  req: CanonicalRequest,
  policy: OutboundPolicy | undefined,
  redactor: Redactor,
): OutboundMiddlewareResult {
  if (!policy) {
    return { ok: true, request: req, redactionAction: "off", redactionHits: 0 };
  }

  const redactionMode: OutboundRedactionMode = policy.redactionMode ?? "off";
  let workingReq: CanonicalRequest = req;
  let totalHits = 0;

  // 1. 出站文本脱敏（严格仅遍历 Canonical IR 文本块，绝不调用 redactStructuredConfig）
  if (redactionMode === "redact" || redactionMode === "block") {
    const customRegexes = compileCustomRedactionRegexes(policy.customPatterns);
    let nextSystem = req.system;
    let nextSystemParts = req.systemParts;

    if (req.systemParts && req.systemParts.length > 0) {
      let sysPartsChanged = false;
      const mappedSysParts = req.systemParts.map((sp) => {
        const res = redactSingleText(sp.text, redactor, customRegexes);
        if (res.hits > 0) {
          totalHits += res.hits;
          sysPartsChanged = true;
          return { ...sp, text: res.text };
        }
        return sp;
      });
      if (sysPartsChanged) {
        nextSystemParts = mappedSysParts;
        nextSystem = mappedSysParts.map((sp) => sp.text).join("\n");
      }
    } else if (req.system) {
      const res = redactSingleText(req.system, redactor, customRegexes);
      if (res.hits > 0) {
        totalHits += res.hits;
        nextSystem = res.text;
      }
    }

    let messagesChanged = false;
    const nextMessages = req.messages.map((msg) => {
      const res = redactCanonicalParts(msg.parts, redactor, customRegexes);
      if (res.hits > 0) {
        totalHits += res.hits;
        messagesChanged = true;
        return { ...msg, parts: res.parts };
      }
      return msg;
    });

    if (redactionMode === "block" && totalHits > 0) {
      return {
        ok: false,
        statusCode: 400,
        code: "OUTBOUND_REDACTION_BLOCKED",
        message: `请求正文命中出站脱敏拦截策略（命中 ${totalHits} 处敏感规则），已拒绝发往上游`,
        redactionAction: "block",
        redactionHits: totalHits,
      };
    }

    if (totalHits > 0 && (nextSystem !== req.system || nextSystemParts !== req.systemParts || messagesChanged)) {
      workingReq = {
        ...req,
        ...(nextSystem !== undefined ? { system: nextSystem } : {}),
        ...(nextSystemParts !== undefined ? { systemParts: nextSystemParts } : {}),
        messages: nextMessages,
      };
    }
  }

  // 2. 路由组参数覆写（systemPromptPrefix / systemPromptSuffix / defaultTemperature / defaultReasoningEffort）
  const hasPrefix = typeof policy.systemPromptPrefix === "string" && policy.systemPromptPrefix.length > 0;
  const hasSuffix = typeof policy.systemPromptSuffix === "string" && policy.systemPromptSuffix.length > 0;
  const needTemp = policy.defaultTemperature !== undefined && workingReq.temperature === undefined;
  const needEffort = policy.defaultReasoningEffort !== undefined && workingReq.reasoningEffort === undefined;

  if (hasPrefix || hasSuffix || needTemp || needEffort) {
    const nextSystem =
      hasPrefix || hasSuffix
        ? joinSystemText(policy.systemPromptPrefix, workingReq.system, policy.systemPromptSuffix)
        : workingReq.system;
    let nextSystemParts = workingReq.systemParts;
    if ((hasPrefix || hasSuffix) && workingReq.systemParts && workingReq.systemParts.length > 0) {
      nextSystemParts = [
        ...(hasPrefix ? [{ text: policy.systemPromptPrefix! }] : []),
        ...workingReq.systemParts,
        ...(hasSuffix ? [{ text: policy.systemPromptSuffix! }] : []),
      ];
    }
    workingReq = {
      ...workingReq,
      ...(nextSystem !== undefined ? { system: nextSystem } : {}),
      ...(nextSystemParts !== undefined ? { systemParts: nextSystemParts } : {}),
      ...(needTemp ? { temperature: policy.defaultTemperature } : {}),
      ...(needEffort ? { reasoningEffort: policy.defaultReasoningEffort } : {}),
    };
  }

  return {
    ok: true,
    request: workingReq,
    redactionAction: totalHits > 0 ? redactionMode : "off", // 洁净请求无命中时记 off，避免诊断抽屉误显红/黄标
    redactionHits: totalHits,
  };
}

export function applyEmbeddingsRedaction( // 为 /v1/embeddings 文本输入执行同等出站脱敏策略
  input: unknown,
  policy: OutboundPolicy | undefined,
  redactor: Redactor,
):
  | { ok: true; input: unknown; redactionAction: OutboundRedactionMode; redactionHits: number }
  | { ok: false; statusCode: 400; code: "OUTBOUND_REDACTION_BLOCKED"; message: string; redactionAction: "block"; redactionHits: number } {
  const mode: OutboundRedactionMode = policy?.redactionMode ?? "off";
  if (mode === "off") {
    return { ok: true, input, redactionAction: "off", redactionHits: 0 };
  }
  const customRegexes = compileCustomRedactionRegexes(policy?.customPatterns);
  let totalHits = 0;
  let nextInput: unknown = input;

  if (typeof input === "string") {
    const res = redactSingleText(input, redactor, customRegexes);
    totalHits += res.hits;
    nextInput = res.text;
  } else if (Array.isArray(input)) {
    nextInput = input.map((item) => {
      if (typeof item === "string") {
        const res = redactSingleText(item, redactor, customRegexes);
        totalHits += res.hits;
        return res.text;
      }
      return item;
    });
  }

  if (mode === "block" && totalHits > 0) {
    return {
      ok: false,
      statusCode: 400,
      code: "OUTBOUND_REDACTION_BLOCKED",
      message: `Embeddings 输入命中出站脱敏拦截策略（命中 ${totalHits} 处敏感规则），已拒绝发往上游`,
      redactionAction: "block",
      redactionHits: totalHits,
    };
  }

  return { ok: true, input: nextInput, redactionAction: totalHits > 0 ? mode : "off", redactionHits: totalHits }; // 洁净请求无命中时记 off
}

export class GatewayEventBuffer { // 极轻量内存环形网关流水缓冲（上限 100 条，绝不存正文/Prompt/密钥明文）
  readonly capacity: number;
  private readonly redactor: Redactor;
  private readonly events: GatewayEventView[] = [];
  private seq = 0;

  constructor(redactor: Redactor, capacity = DEFAULT_EVENT_BUFFER_CAPACITY) {
    this.redactor = redactor;
    this.capacity = Math.max(1, Math.min(100, Math.trunc(capacity)));
  }

  record(entry: Omit<GatewayEventView, "id">): GatewayEventView { // 记录单条网关路由摘要，超容自动淘汰最旧项
    this.seq += 1;
    const sanitized: GatewayEventView = {
      id: `gw_${this.seq}`,
      timestamp: entry.timestamp,
      path: this.redactor.redactString(entry.path),
      inboundProtocol: entry.inboundProtocol,
      ...(entry.outboundProtocol !== undefined ? { outboundProtocol: entry.outboundProtocol } : {}),
      ...(entry.groupId !== undefined ? { groupId: entry.groupId } : {}),
      model: this.redactor.redactString(entry.model),
      ...(entry.accountId !== undefined ? { accountId: entry.accountId } : {}),
      ...(entry.strategy !== undefined ? { strategy: entry.strategy } : {}),
      attempts: Math.max(0, Math.trunc(entry.attempts)),
      failoverCount: Math.max(0, Math.trunc(entry.failoverCount)),
      statusCode: Math.max(0, Math.trunc(entry.statusCode)),
      ...(entry.ttftMs !== undefined && Number.isFinite(entry.ttftMs) ? { ttftMs: Math.max(0, Math.round(entry.ttftMs)) } : {}),
      durationMs: Math.max(0, Math.round(Number.isFinite(entry.durationMs) ? entry.durationMs : 0)),
      ...(entry.redactionAction !== undefined ? { redactionAction: entry.redactionAction } : {}),
      ...(entry.redactionHits !== undefined ? { redactionHits: Math.max(0, Math.trunc(entry.redactionHits)) } : {}),
      ...(entry.errorCode !== undefined ? { errorCode: this.redactor.redactString(entry.errorCode) } : {}),
    };
    this.events.push(sanitized);
    if (this.events.length > this.capacity) {
      this.events.splice(0, this.events.length - this.capacity);
    }
    return sanitized;
  }

  list(options?: { limit?: number; groupId?: string }): GatewayEventView[] { // 返回按时间倒序排列的最近网关事件摘要
    const limit = Math.max(1, Math.min(this.capacity, Math.trunc(options?.limit ?? this.capacity)));
    const result: GatewayEventView[] = [];
    for (let i = this.events.length - 1; i >= 0 && result.length < limit; i -= 1) {
      const ev = this.events[i]!;
      if (options?.groupId && ev.groupId !== options.groupId) continue;
      result.push(ev);
    }
    return result;
  }

  clear(): void {
    this.events.length = 0;
  }
}
