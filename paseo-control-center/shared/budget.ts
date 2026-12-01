import { META_TOOL_MAX_COUNT, META_TOOL_MAX_UTF8_BYTES, TRANSPARENT_WARN_UTF8_BYTES } from "./constants"; // 引入预算硬上限常量

// 改动原因：冻结 MCP tools/list UTF-8 字节预算计算函数；业务背景：保证 Meta-Tool Mode <= 5 工具且 <= 6144 B，避免撑爆 AGY ~20KB 预算（NFR-02/AC-011）；影响范围：shared、M2 MCP Hub、前端预算徽标

/**
 * 与协议层 `Buffer.byteLength(JSON.stringify(tools), 'utf8')` 完全一致的纯 JS/Node UTF-8 字节计数函数（无 DOM 依赖）。
 */
export function computeUtf8ByteLength(text: string): number { // 计算任意字符串的精确 UTF-8 字节长度
  if (typeof Buffer !== "undefined" && typeof Buffer.byteLength === "function") { // Node 运行时优先使用原生 Buffer.byteLength
    return Buffer.byteLength(text, "utf8"); // 与 03 §8.2 独立协议层算法逐字节一致
  }
  let bytes = 0; // 客户端无 Buffer 时的标准 UTF-8 码点字节累加器
  for (let i = 0; i < text.length; i += 1) { // 遍历 UTF-16 代码单元
    const code = text.charCodeAt(i); // 读取当前代码单元
    if (code < 0x80) { // ASCII 单字节
      bytes += 1; // 累加 1 字节
    } else if (code < 0x800) { // 两字节 UTF-8 字符
      bytes += 2; // 累加 2 字节
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { // UTF-16 代理对（4 字节 UTF-8 如 Emoji）
      const next = text.charCodeAt(i + 1); // 检查低位代理
      if (next >= 0xdc00 && next <= 0xdfff) { // 确认合法代理对
        bytes += 4; // 代理对整体编码为 4 字节 UTF-8
        i += 1; // 跳过已消费的低位代理
        continue; // 进入下一码点
      }
      bytes += 3; // 孤立代理按替代字符计 3 字节
    } else { // 基本多文种平面（含中文）3 字节 UTF-8
      bytes += 3; // 累加 3 字节
    }
  }
  return bytes; // 返回精确 UTF-8 字节数
}

/**
 * 计算 MCP `tools` 数组序列化后的精确 UTF-8 字节数，与 `Buffer.byteLength(JSON.stringify(tools), 'utf8')` 等价。
 */
export function computeToolsUtf8Bytes(tools: readonly unknown[]): number { // 对齐工单与 03 §8.2 预算公式
  return computeUtf8ByteLength(JSON.stringify(tools)); // 序列化数组后计算 UTF-8 字节数
}

export interface McpBudgetSummary { // 端点工具预算评估结果结构
  toolCount: number; // 当前暴露的工具总数
  utf8Bytes: number; // 序列化后的 UTF-8 字节长度
  overBudget: boolean; // 是否超出当前模式对应预算上限
  limitBytes: number; // 当前模式对应的字节上限
  maxTools: number | null; // 当前模式工具数上限（Meta-Tool 为 5，透明模式为 null）
}

/**
 * 按端点模式评估当前工具集是否超预算（Meta-Tool 硬限 5 工具 & 6144 B；Transparent 按 16384 B 告警）。
 */
export function evaluateMcpBudget(tools: readonly unknown[], mode: "transparent" | "meta-tool"): McpBudgetSummary { // 统一供服务端与前端预算徽标调用
  const toolCount = tools.length; // 统计工具数
  const utf8Bytes = computeToolsUtf8Bytes(tools); // 计算 UTF-8 字节数
  if (mode === "meta-tool") { // Meta-Tool Mode 强制硬门禁
    return {
      toolCount, // 暴露工具数量
      utf8Bytes, // 字节开销
      overBudget: toolCount > META_TOOL_MAX_COUNT || utf8Bytes > META_TOOL_MAX_UTF8_BYTES, // 任一越界即超预算
      limitBytes: META_TOOL_MAX_UTF8_BYTES, // 6144 B 硬上限
      maxTools: META_TOOL_MAX_COUNT, // 5 工具硬上限
    };
  }
  return {
    toolCount, // 透明模式工具数
    utf8Bytes, // 字节开销
    overBudget: utf8Bytes > TRANSPARENT_WARN_UTF8_BYTES, // 透明模式超 16KB 标示告警
    limitBytes: TRANSPARENT_WARN_UTF8_BYTES, // 16384 B 提醒线
    maxTools: null, // 透明模式无固定工具数硬上限
  };
}
