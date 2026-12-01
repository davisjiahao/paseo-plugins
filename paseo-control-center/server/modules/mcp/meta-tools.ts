import type { Tool } from "@modelcontextprotocol/sdk/types.js"; // 引入 MCP SDK 标准 Tool 定义
import type { ResolvedAllowedTool } from "./types"; // 引入已授权聚合工具结构

// 改动原因：实现 Meta-Tool Mode 固定 2 个精简元工具（find_tools / call_tool）与支持 CJK 分词的工具搜索引擎；业务背景：将 AGY 端 tools/list 压在 <= 5 工具且 <= 6144 B 以保护 ~20KB 预算，同时支持精准发现与调用（REQ-008/NFR-02/AC-011/TC-018）；影响范围：server/modules/mcp/

export const META_FIND_TOOLS_NAME = "find_tools" as const; // 元工具 1：按关键词与可选 server 检索当前端点已授权工具
export const META_CALL_TOOL_NAME = "call_tool" as const; // 元工具 2：按 <server>__<tool> 调用当前端点已授权底层工具

/**
 * Meta-Tool Mode 固定暴露的 2 个紧凑元工具（序列化 UTF-8 字节远低于 6144 B 硬上限）。
 */
export const META_TOOL_DEFINITIONS: readonly Tool[] = [
  {
    name: META_FIND_TOOLS_NAME, // 工具发现元工具名
    description:
      "Search authorized MCP tools for this endpoint by keywords (supports English and CJK). Returns top 5 full schemas and up to 15 compact summaries.", // 紧凑清晰的功能描述
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search keywords (e.g. echo, database, 检索, 报价).",
        },
        server: {
          type: "string",
          description: "Optional serverId filter to narrow results.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: META_CALL_TOOL_NAME, // 工具调用元工具名
    description:
      "Invoke an authorized MCP tool by qualified name (<serverId>__<toolName>) with JSON arguments.", // 紧凑清晰的调用描述
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Qualified tool name in <serverId>__<toolName> format.",
        },
        arguments: {
          type: "object",
          description: "JSON object of arguments passed to the target tool.",
        },
      },
      required: ["name"],
    },
  },
];

const STOP_WORDS = new Set([ // 过滤无检索价值的常见英文停用词
  "a",
  "an",
  "and",
  "the",
  "to",
  "of",
  "in",
  "for",
  "with",
  "by",
  "on",
  "at",
  "is",
  "are",
  "tool",
  "tools",
  "mcp",
]);

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/; // 判定字符是否属于 CJK 汉字区间

function extractCjkTokens(segment: string): string[] { // 对无空格 CJK 连续串提取整词、二元组(bigram)与单字兜底
  const tokens: string[] = []; // 收集分词结果
  if (segment.length === 0) return tokens; // 空串直接返回
  tokens.push(segment); // 完整短语具备最高权重
  if (segment.length >= 2) { // 长度 >=2 生成全部相邻 bigram 提高中文召回率
    for (let i = 0; i < segment.length - 1; i += 1) {
      tokens.push(segment.slice(i, i + 2)); // 提取双字词元
    }
  }
  for (const ch of segment) { // 同步补充单字词元防生僻词漏召回
    tokens.push(ch);
  }
  return tokens; // 返回去重前词元列表
}

export function tokenizeQuery(rawQuery: string): string[] { // 将中英文混合查询切分为去重检索词元集合
  const normalized = rawQuery.trim().toLowerCase(); // 规范化小写并去空白
  if (!normalized) return []; // 空查询返回空词元
  const result = new Set<string>(); // 使用 Set 去重
  // 提取英文/数字/下划线/连字符词段
  const asciiMatches = normalized.match(/[a-z0-9_-]+/g) ?? []; // 提取拉丁字母数字段
  for (const part of asciiMatches) {
    if (part.length === 0) continue; // 跳过空段
    if (!STOP_WORDS.has(part)) result.add(part); // 加入完整段
    for (const sub of part.split(/[_-]+/)) { // 同步拆分蛇形与短横线子词
      if (sub.length > 0 && !STOP_WORDS.has(sub)) {
        result.add(sub);
      }
    }
  }
  // 提取连续 CJK 汉字段并执行无空格分词
  const cjkMatches = normalized.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) ?? []; // 提取连续汉字片段
  for (const seg of cjkMatches) {
    for (const token of extractCjkTokens(seg)) { // 加入整段、bigram 与单字
      result.add(token);
    }
  }
  return [...result]; // 返回词元数组
}

function firstSentence(description: string | undefined): string { // 抽取工具描述首句作为紧凑摘要
  if (!description) return ""; // 空描述返回空串
  const trimmed = description.trim(); // 去除首尾空白
  const match = /^[^。！？.!?\n]+/.exec(trimmed); // 截取到首个句末标点或换行
  const head = match ? match[0].trim() : trimmed; // 提取首句
  return head.length > 140 ? `${head.slice(0, 137)}...` : head; // 限制长度防止摘要膨胀
}

function scoreTool(item: ResolvedAllowedTool, rawQuery: string, tokens: readonly string[]): number { // 对单条已授权工具计算相关性得分
  const qName = item.qualifiedName.toLowerCase(); // 聚合全名小写
  const tName = item.toolName.toLowerCase(); // 原始工具名小写
  const sId = item.serverId.toLowerCase(); // 上游 ID 小写
  const sName = item.serverName.toLowerCase(); // 上游名称小写
  const desc = (item.tool.description ?? "").toLowerCase(); // 工具描述小写
  const schemaText = JSON.stringify(item.tool.inputSchema ?? {}).toLowerCase(); // 参数 schema 文本小写

  if (!rawQuery.trim()) { // 空查询按基础分 1 返回（配合 server 过滤列出候选）
    return 1;
  }

  let score = 0; // 初始化得分
  const exact = rawQuery.trim().toLowerCase(); // 原始整句查询
  if (qName === exact || tName === exact) score += 120; // 精确命中工具名最高分
  else if (qName.includes(exact) || tName.includes(exact)) score += 60; // 完整子串命中名称次高分
  if (sId === exact || sName === exact) score += 50; // 精确命中上游名
  if (desc.includes(exact)) score += 35; // 完整短语命中描述

  for (const token of tokens) { // 逐词元加权打分
    const weight = CJK_CHAR_RE.test(token) ? (token.length >= 2 ? 12 : 4) : 10; // CJK 双字词元高于单字
    if (tName.includes(token)) score += weight * 3; // 命中工具名权重最高
    if (qName.includes(token)) score += weight * 2; // 命中聚合全名
    if (sId.includes(token) || sName.includes(token)) score += weight * 2; // 命中所属上游
    if (desc.includes(token)) score += weight * 1.5; // 命中描述文本
    if (schemaText.includes(token)) score += weight * 0.5; // 命中参数字段名
  }
  return score; // 返回综合相关性得分
}

export interface FindToolsTopMatch { // Top 5 完整 schema 候选结构
  name: string; // 聚合调用名 <serverId>__<toolName>
  serverId: string; // 所属上游 ID
  toolName: string; // 上游原始工具名
  description: string; // 工具描述
  inputSchema: Tool["inputSchema"]; // 完整输入参数 JSON Schema
}

export interface FindToolsSummaryMatch { // 第 6–20 条紧凑摘要结构（仅名称与首句）
  name: string; // 聚合调用名 <serverId>__<toolName>
  serverId: string; // 所属上游 ID
  summary: string; // 描述首句摘要
}

export interface FindToolsPayload { // find_tools 返回的结构化发现结果
  query: string; // 本次检索词
  serverFilter: string | null; // 可选上游过滤 ID
  totalAuthorized: number; // 当前端点总授权工具数
  matchedCount: number; // 命中总数
  topMatches: FindToolsTopMatch[]; // 最多 Top 5 含完整 inputSchema
  moreMatches: FindToolsSummaryMatch[]; // 额外最多 15 条紧凑摘要
}

/**
 * 在当前端点已授权的工具集合中检索匹配工具：Top 5 返回完整 schema，后续最多 15 条返回紧凑摘要。
 */
export function searchAuthorizedTools( // 严格仅在 authorized 集合内检索，绝不泄露未授权工具
  authorized: readonly ResolvedAllowedTool[],
  query: string,
  serverFilter?: string,
): FindToolsPayload {
  const normalizedFilter = serverFilter?.trim() || null; // 规范化可选上游过滤器
  const pool = normalizedFilter
    ? authorized.filter(
        (item) =>
          item.serverId === normalizedFilter ||
          item.serverId.toLowerCase() === normalizedFilter.toLowerCase() ||
          item.serverName.toLowerCase() === normalizedFilter.toLowerCase(),
      )
    : authorized; // 按 serverId/serverName 过滤候选集

  const tokens = tokenizeQuery(query); // 提取中英文分词词元
  const scored: Array<{ item: ResolvedAllowedTool; score: number }> = []; // 收集命中条目
  for (const item of pool) {
    const score = scoreTool(item, query, tokens); // 计算相关性得分
    if (score > 0) { // 仅保留有正分的命中项
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => { // 按得分降序、聚合名升序稳定排序
    if (b.score !== a.score) return b.score - a.score;
    return a.item.qualifiedName.localeCompare(b.item.qualifiedName);
  });

  const topMatches: FindToolsTopMatch[] = scored.slice(0, 5).map(({ item }) => ({ // 取前 5 条返回完整 schema
    name: item.qualifiedName,
    serverId: item.serverId,
    toolName: item.toolName,
    description: item.tool.description ?? "",
    inputSchema: item.tool.inputSchema,
  }));

  const moreMatches: FindToolsSummaryMatch[] = scored.slice(5, 20).map(({ item }) => ({ // 取第 6–20 条返回紧凑摘要（最多 15 条）
    name: item.qualifiedName,
    serverId: item.serverId,
    summary: firstSentence(item.tool.description),
  }));

  return {
    query,
    serverFilter: normalizedFilter,
    totalAuthorized: authorized.length,
    matchedCount: scored.length,
    topMatches,
    moreMatches,
  };
}
