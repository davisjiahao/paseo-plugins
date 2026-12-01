import { StringDecoder } from "node:string_decoder"; // 引入增量 UTF-8 解码器以正确处理跨 TCP chunk 拆分的多字节字符
import type { Clock } from "../../../core/clock"; // 引入可注入时钟供签名 LRU TTL 判定
import type { CanonicalMessage, CanonicalPart } from "../ir/types"; // 引入统一消息与内容块类型

// 改动原因：移植并精简 OmniRoute 边缘清洗 helper、SSE 增量解码器与 Thinking 签名 LRU 缓存；业务背景：确保四协议工具历史、Schema、UTF-8 拆包与跨轮 Thinking 签名稳定转换（03 §4.1/§5.1 / TC-010）；影响范围：server/modules/providers/

// ==================== 1. Anthropic 工具调用配对与 ID 清洗（源自 OmniRoute claudeHelper） ====================

export function sanitizeToolResultId(rawId: string, fallbackIndex = 0): string { // 将任意工具调用 ID 清洗为 Anthropic 合法字符集 [A-Za-z0-9_-]
  const cleaned = (rawId || "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64); // 替换非法字符并限制长度
  return cleaned.length > 0 ? cleaned : `toolu_pcc_${fallbackIndex}`; // 空值兜底确定性 ID
}

export function splitMisplacedToolResults(messages: CanonicalMessage[]): CanonicalMessage[] { // 将混杂在普通文本中的 tool_result 拆分为独立消息以便严格配对
  const out: CanonicalMessage[] = []; // 收集规范化消息序列
  for (const msg of messages) { // 遍历原始消息
    const toolResults = msg.parts.filter((p) => p.kind === "tool_result"); // 提取所有 tool_result 块
    const others = msg.parts.filter((p) => p.kind !== "tool_result"); // 提取非 tool_result 块
    if (toolResults.length > 0 && others.length > 0) { // 同时包含两类块时拆分顺序（先 tool_result 后文本）
      out.push({ role: "tool", parts: toolResults }); // tool_result 紧贴上一轮 assistant tool_call
      out.push({ role: msg.role === "tool" ? "user" : msg.role, parts: others }); // 其余内容置后
    } else {
      out.push(msg); // 纯净消息原样保留
    }
  }
  return out; // 返回拆分后的消息列表
}

export function fixToolUseOrdering(messages: CanonicalMessage[]): CanonicalMessage[] { // 确保每组 assistant tool_call 后紧跟对应的 tool_result 且无悬空结果
  const split = splitMisplacedToolResults(messages); // 先拆分混杂块
  const result: CanonicalMessage[] = []; // 收集严格有序消息
  const pendingToolIds = new Set<string>(); // 追踪前一条 assistant 发出的待匹配 tool_call ID

  for (let i = 0; i < split.length; i += 1) { // 顺序扫描所有消息
    const msg = split[i]!; // 读取当前消息
    if (msg.role === "assistant") { // 处理 assistant 消息
      if (pendingToolIds.size > 0) { // 若上一轮存在未闭合的 tool_call，先补齐占位 tool_result 避免上游 400
        const synthetic: CanonicalPart[] = [...pendingToolIds].map((id) => ({
          kind: "tool_result",
          toolCallId: id,
          content: "",
        })); // 构造空占位结果
        result.push({ role: "tool", parts: synthetic }); // 插入配对结果
        pendingToolIds.clear(); // 清空待匹配集
      }
      const nextParts: CanonicalPart[] = msg.parts.map((p, idx) => { // 统一清洗 tool_call ID 并登记待匹配表
        if (p.kind !== "tool_call") return p; // 非工具调用块直接透传
        const safeId = sanitizeToolResultId(p.id, idx); // 清洗 ID
        pendingToolIds.add(safeId); // 登记为待匹配工具调用
        return { ...p, id: safeId }; // 写回安全 ID
      });
      result.push({ role: "assistant", parts: nextParts }); // 追加处理后的 assistant 消息
      continue; // 继续下一条
    }

    const isToolResultMsg = msg.parts.length > 0 && msg.parts.every((p) => p.kind === "tool_result"); // 判断是否为纯 tool_result 消息
    if (isToolResultMsg) { // 按 pendingToolIds 过滤并保序
      const matched: CanonicalPart[] = []; // 收集有效配对结果
      for (let idx = 0; idx < msg.parts.length; idx += 1) { // 遍历每个 tool_result
        const part = msg.parts[idx]!; // 取当前块
        if (part.kind !== "tool_result") continue; // 类型守卫
        const safeId = sanitizeToolResultId(part.toolCallId, idx); // 清洗引用 ID
        if (pendingToolIds.size === 0 || pendingToolIds.has(safeId)) { // 命中待匹配或首轮回放时保留
          pendingToolIds.delete(safeId); // 标记已闭合
          matched.push({ ...part, toolCallId: safeId }); // 写入清洗后结果
        }
      }
      if (matched.length > 0) { // 合并相邻的 tool_result 块到单条消息
        const prev = result[result.length - 1]; // 检查上一条是否已为 tool_result 消息
        if (prev && prev.role === "tool") {
          prev.parts = [...prev.parts, ...matched]; // 合并到同一 user/tool 回合
        } else {
          result.push({ role: "tool", parts: matched }); // 新增 tool 回合
        }
      }
      continue; // 继续下一条
    }

    if (pendingToolIds.size > 0) { // 普通 user 消息前若仍有未闭合 tool_call，先补齐空结果
      result.push({
        role: "tool",
        parts: [...pendingToolIds].map((id) => ({ kind: "tool_result", toolCallId: id, content: "" })),
      });
      pendingToolIds.clear(); // 清空集合
    }
    result.push(msg); // 追加普通消息
  }

  return result; // 返回严格合规的消息序列
}

// ==================== 2. Gemini Schema 清洗与展开预算守卫（源自 OmniRoute geminiHelper + schemaBudget） ====================

export const GEMINI_UNSUPPORTED_SCHEMA_KEYS: ReadonlySet<string> = new Set([ // Gemini API 不支持的 JSON Schema 关键字清单
  "$schema",
  "$id",
  "$defs",
  "definitions",
  "additionalProperties",
  "patternProperties",
  "dependentSchemas",
  "dependentRequired",
  "unevaluatedProperties",
  "propertyNames",
  "const",
  "examples",
  "default",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "strict",
]);

export interface SchemaBudgetOptions { // 本地 $ref 展开与递归清洗预算上限
  maxDepth: number; // 最大递归深度（默认 64）
  maxNodes: number; // 最大处理节点数（默认 10000）
  maxBytes: number; // 输出序列化字节预算（默认 256KB）
}

const DEFAULT_SCHEMA_BUDGET: SchemaBudgetOptions = { // 对齐调研报告中的安全阈值
  maxDepth: 64,
  maxNodes: 10_000,
  maxBytes: 256 * 1024,
};

export function cleanSchemaForGemini( // 递归清洗 JSON Schema、按预算展开局部 $ref 并移除不受支持字段
  rawSchema: unknown,
  budget: SchemaBudgetOptions = DEFAULT_SCHEMA_BUDGET,
): Record<string, unknown> {
  if (!rawSchema || typeof rawSchema !== "object" || Array.isArray(rawSchema)) { // 非对象兜底为空 object schema
    return { type: "object", properties: {} };
  }
  const root = rawSchema as Record<string, unknown>; // 根文档用于解析本地 #/$defs/ 引用
  const defs = (root.$defs ?? root.definitions ?? {}) as Record<string, unknown>; // 提取局部定义字典
  let visitedNodes = 0; // 节点计数守卫

  const resolveRef = (ref: string): Record<string, unknown> | null => { // 解析本地 #/$defs/<name> 或 #/definitions/<name>
    const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref); // 仅支持安全局部引用
    if (!match || !match[1]) return null; // 非局部引用忽略
    const target = defs[match[1]]; // 查定义表
    return target && typeof target === "object" && !Array.isArray(target)
      ? (target as Record<string, unknown>)
      : null; // 返回对象定义
  };

  const walk = (node: unknown, depth: number, activeRefs: Set<string>): unknown => { // 受预算约束的递归清洗器
    visitedNodes += 1; // 递增节点访问数
    if (depth > budget.maxDepth || visitedNodes > budget.maxNodes) { // 触达深度或节点上限时安全截断
      return { type: "object" };
    }
    if (Array.isArray(node)) { // 数组逐项递归
      return node.map((item) => walk(item, depth + 1, activeRefs));
    }
    if (!node || typeof node !== "object") { // 基础标量原样返回
      return node;
    }
    const obj = node as Record<string, unknown>; // 窄化为键值对象
    if (typeof obj.$ref === "string") { // 遇到本地 $ref 且未成环时展开
      if (activeRefs.has(obj.$ref)) return { type: "object" }; // 检测循环引用立即收敛
      const target = resolveRef(obj.$ref); // 解析定义
      if (target) {
        const nextRefs = new Set(activeRefs); // 复制当前调用栈引用集合
        nextRefs.add(obj.$ref); // 标记进入该引用
        return walk(target, depth + 1, nextRefs); // 展开并清洗目标定义
      }
      return { type: "object" }; // 未知引用安全降级
    }

    const cleaned: Record<string, unknown> = {}; // 构建清洗后对象
    for (const [key, value] of Object.entries(obj)) { // 遍历所有字段
      if (GEMINI_UNSUPPORTED_SCHEMA_KEYS.has(key)) continue; // 剥离 Gemini 不支持的关键字
      if (key === "type" && Array.isArray(value)) { // 将 JSON Schema 联合类型 ["string", "null"] 降级为单类型 + nullable
        const nonNull = value.find((t) => t !== "null"); // 取首个非 null 类型
        if (typeof nonNull === "string") cleaned.type = nonNull; // 写入主类型
        if (value.includes("null")) cleaned.nullable = true; // 写入 nullable 标记
        continue;
      }
      cleaned[key] = walk(value, depth + 1, activeRefs); // 递归清洗子属性
    }
    return cleaned; // 返回清洗结果
  };

  const result = walk(root, 0, new Set()) as Record<string, unknown>; // 执行清洗
  const serialized = JSON.stringify(result); // 估算清洗后体积
  if (Buffer.byteLength(serialized, "utf8") > budget.maxBytes) { // 超出 256KB 预算时降级为最小安全 object Schema
    return { type: "object", properties: {} };
  }
  return result; // 返回合规 Schema
}

// ==================== 3. Responses 流式 JSON 字符串控制字符转义状态机（源自 OmniRoute openai-responses） ====================

export class JsonStringEscapeState { // 追踪跨 chunk 拆分的 JSON 字符串字面量转义态，修复裸换行/控制字符
  private inString = false; // 当前是否处于 JSON 字符串引号内部
  private escaped = false; // 上一字符是否为反斜杠转义符

  processChunk(chunk: string): string { // 逐字符扫描增量片段并修复非法裸控制字符
    if (!chunk) return ""; // 空片段直接返回
    let out = ""; // 累积输出片段
    for (let i = 0; i < chunk.length; i += 1) { // 遍历字符
      const ch = chunk[i]!; // 当前字符
      if (this.inString) { // 处于字符串字面量内
        if (this.escaped) { // 消费被转义字符
          this.escaped = false; // 重置转义态
          out += ch; // 原样保留
          continue;
        }
        if (ch === "\\") { // 进入转义态
          this.escaped = true; // 标记下一字符被转义
          out += ch; // 保留反斜杠
          continue;
        }
        if (ch === '"') { // 退出字符串字面量
          this.inString = false; // 关闭字符串态
          out += ch; // 保留结束引号
          continue;
        }
        if (ch === "\n") { // 字符串内裸换行转为标准 JSON \n
          out += "\\n";
          continue;
        }
        if (ch === "\r") { // 字符串内裸回车转为标准 JSON \r
          out += "\\r";
          continue;
        }
        if (ch === "\t") { // 字符串内裸制表符转为标准 JSON \t
          out += "\\t";
          continue;
        }
        out += ch; // 其余合法字符直接输出
      } else { // 字符串外部
        if (ch === '"') { // 进入字符串字面量
          this.inString = true; // 开启字符串态
        }
        out += ch; // 原样输出
      }
    }
    return out; // 返回修复后的安全 JSON 增量
  }

  reset(): void { // 重置状态机供下一次工具调用参数使用
    this.inString = false;
    this.escaped = false;
  }
}

// ==================== 4. Thinking 签名内存 LRU 缓存（上限 1000、TTL 30m，03 §5.1） ====================

interface SignatureEntry { // LRU 缓存条目
  signature: string; // 原始签名字符串（Anthropic signature 或 Gemini thoughtSignature）
  thinkingText?: string; // 可选关联思考正文（供 Anthropic 回填 thinking 块）
  expiresAt: number; // 过期毫秒时间戳
}

export class ThinkingSignatureCache { // 有界内存 LRU 缓存（上限 1000、TTL 30m，进程重启自动安全降级）
  private readonly maxEntries: number; // 最大容量（默认 1000）
  private readonly ttlMs: number; // 条目生存时间（默认 30 分钟）
  private readonly clock: Clock; // 可注入业务时钟
  private readonly store = new Map<string, SignatureEntry>(); // 利用 Map 插入序实现 O(1) LRU

  constructor(clock: Clock, maxEntries = 1000, ttlMs = 30 * 60 * 1000) { // 初始化有界缓存
    this.clock = clock; // 保存时钟
    this.maxEntries = maxEntries; // 保存容量上限
    this.ttlMs = ttlMs; // 保存 TTL
  }

  set(key: string, signature: string, thinkingText?: string): void { // 写入或刷新签名并按 LRU 淘汰最久未用项
    if (!key || !signature) return; // 空键或空签名忽略
    if (this.store.has(key)) { // 已存在先删再插以移至队尾（最新）
      this.store.delete(key);
    }
    this.store.set(key, {
      signature,
      thinkingText,
      expiresAt: this.clock.now() + this.ttlMs,
    }); // 写入最新时间戳
    while (this.store.size > this.maxEntries) { // 超出 1000 上限时淘汰队首最旧项
      const oldestKey = this.store.keys().next().value; // 取队首键
      if (oldestKey === undefined) break; // 防御性跳出
      this.store.delete(oldestKey); // 淘汰最久未用项
    }
  }

  get(key: string): { signature: string; thinkingText?: string } | undefined { // 查询未过期签名并刷新 LRU 位置
    const entry = this.store.get(key); // 查表
    if (!entry) return undefined; // 未命中
    if (this.clock.now() >= entry.expiresAt) { // 超出 30m TTL 自动过期删除
      this.store.delete(key);
      return undefined;
    }
    this.store.delete(key); // 刷新 LRU 热度至队尾
    this.store.set(key, entry);
    return { signature: entry.signature, thinkingText: entry.thinkingText }; // 返回有效签名
  }

  clear(): void { // 清空内存缓存（用于模拟进程重启后的安全降级验证）
    this.store.clear();
  }

  get size(): number { // 当前缓存条目数
    return this.store.size;
  }
}

// ==================== 5. 增量 UTF-8 SSE 流解析器（零全流缓冲，处理半包/合包与跨 chunk 多字节字符） ====================

export interface ParsedSseMessage { // 单条完整解析的 SSE 事件
  event?: string; // 可选 event: 字段值
  data: string; // 合并后的 data: 负载文本
}

export class SseIncrementalParser { // 流式增量解析器：每收齐一条空行分隔事件立即回调，支持多字节 UTF-8 跨 chunk 拆分
  private readonly decoder = new StringDecoder("utf8"); // 正确暂存未闭合的多字节 UTF-8 序列（如 3/4 字节中文与 emoji）
  private pendingLine = ""; // 尚未遇到换行符的行缓冲
  private currentEvent: string | undefined; // 当前事件名
  private currentDataLines: string[] = []; // 当前事件累积的 data 行

  push(chunk: Buffer | Uint8Array | string, onMessage: (msg: ParsedSseMessage) => void): void { // 喂入任意 TCP 分片并即时派发完整事件
    const text = typeof chunk === "string" ? chunk : this.decoder.write(Buffer.from(chunk)); // 增量 UTF-8 解码
    if (!text) return; // 未形成可解码字符时继续等待下一包
    this.pendingLine += text; // 追加到行缓冲

    let newlineIdx = this.pendingLine.indexOf("\n"); // 查找首个换行符
    while (newlineIdx >= 0) { // 循环处理当前分片内所有完整行（兼容合包）
      let line = this.pendingLine.slice(0, newlineIdx); // 截取当前行
      this.pendingLine = this.pendingLine.slice(newlineIdx + 1); // 保留剩余未完整行
      if (line.endsWith("\r")) { // 剥离 CRLF 尾部 \r
        line = line.slice(0, -1);
      }
      this.processLine(line, onMessage); // 处理单行协议语法
      newlineIdx = this.pendingLine.indexOf("\n"); // 继续查找下一行
    }
  }

  flush(onMessage: (msg: ParsedSseMessage) => void): void { // 流正常结束时冲刷残留 UTF-8 字节与未尾随空行的末事件
    const tail = this.decoder.end(); // 结束 UTF-8 解码器
    if (tail) {
      this.pendingLine += tail; // 拼入残留文本
    }
    if (this.pendingLine.length > 0) { // 处理无尾随换行的最后一行
      const line = this.pendingLine.endsWith("\r") ? this.pendingLine.slice(0, -1) : this.pendingLine;
      this.pendingLine = "";
      this.processLine(line, onMessage);
    }
    this.dispatchIfPending(onMessage); // 冲刷尚未提交的最后一个事件
  }

  private processLine(line: string, onMessage: (msg: ParsedSseMessage) => void): void { // 按 WHATWG SSE 规范解析单行
    if (line === "") { // 空行表示当前 SSE 事件结束
      this.dispatchIfPending(onMessage); // 立即派发
      return;
    }
    if (line.startsWith(":")) return; // 忽略 SSE 注释/心跳行
    const colonIdx = line.indexOf(":"); // 切分字段名与值
    const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line; // 字段名
    let value = colonIdx >= 0 ? line.slice(colonIdx + 1) : ""; // 字段值
    if (value.startsWith(" ")) value = value.slice(1); // 依规范仅剥离冒号后首个空格
    if (field === "event") { // 记录事件名
      this.currentEvent = value;
    } else if (field === "data") { // 追加数据行
      this.currentDataLines.push(value);
    }
  }

  private dispatchIfPending(onMessage: (msg: ParsedSseMessage) => void): void { // 派发并重置事件缓冲
    if (this.currentDataLines.length === 0 && this.currentEvent === undefined) return; // 空缓冲忽略
    const msg: ParsedSseMessage = {
      ...(this.currentEvent !== undefined ? { event: this.currentEvent } : {}),
      data: this.currentDataLines.join("\n"),
    }; // 组装事件对象
    this.currentEvent = undefined; // 清空事件名
    this.currentDataLines = []; // 清空数据行
    onMessage(msg); // 即时回调消费方实现零全流缓冲
  }
}
