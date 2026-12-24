import { parse as parseToml } from "smol-toml"; // 引入 smol-toml 校验补丁后全量 TOML 语法合法性
import { isMagpieUrl } from "../../../shared/magpie-detect"; // 引入 Magpie 3425 统一判定器

// 改动原因：实现 Codex 节级保注释 TOML 补丁器；业务背景：在 23KB+ 带注释与未知节的 ~/.codex/config.toml 中精确切换活动 model_provider="pcc"、写入 [model_providers.pcc] 与 [mcp_servers.pcc]（严禁 bearer_token）并停用旧 3425 MCP，同时原样保留全部注释与无关字节（03 §2.5 / TC-002）；影响范围：server/core/adapters/codex.ts

export type TomlScalarPatch =
  | { action: "keep" } // 保留原文件配置不动
  | { action: "clear" } // 显式删除原键（保留注释与其余行）
  | { action: "set"; value: string }; // 原地更新或追加字符串值

export interface CodexTomlPatchInput { // Codex TOML 补丁入参
  includeProviders: boolean; // 是否接管 providers 维度
  includeMcp: boolean; // 是否接管 mcp 维度
  activePort: number; // 当前 PCC 本地活跃端口
  gatewayToken: string; // 当前本地网关 Token
  useEnvRef: boolean; // 是否优先使用环境变量引用
  envVarName: string; // 环境变量名（PASEO_CC_GATEWAY_TOKEN）
  modelPatch?: TomlScalarPatch; // 可选顶层 model 增量补丁（缺省保原样）
  reasoningEffortPatch?: TomlScalarPatch; // 可选顶层 model_reasoning_effort 增量补丁（缺省保原样）
  subagentModelPatch?: TomlScalarPatch; // 可选 [agents].default_subagent_model 增量补丁（Codex 原生字段）
  subagentEffortPatch?: TomlScalarPatch; // 可选 [agents].default_subagent_reasoning_effort 增量补丁（Codex 原生字段）
}

interface TomlSectionSlice { // 顶层表头节的起止行切片
  header: string; // 节名（如 model_providers.pcc 或 mcp_servers.magpie，顶层前言为 ""）
  startLine: number; // 起始行下标（含表头行）
  endLine: number; // 结束行下标（不含）
}

function escapeTomlString(value: string): string { // 转义 TOML 双引号字符串字面量
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"'); // 转义反斜杠与双引号
}

function splitLinesPreserveEol(text: string): { lines: string[]; eol: string; trailingNewline: boolean } { // 拆分行并记住原换行符与尾换行习惯
  const eol = text.includes("\r\n") ? "\r\n" : "\n"; // 保留原文件换行风格
  const trailingNewline = text.endsWith("\n"); // 记录原文件尾换行状态
  const stripped = trailingNewline ? text.slice(0, text.endsWith("\r\n") ? -2 : -1) : text; // 去掉末尾换行避免多空行
  const lines = stripped.length === 0 ? [] : stripped.split(/\r?\n/); // 按行拆分
  return { lines, eol, trailingNewline }; // 返回行切片信息
}

function parseTomlHeaderName(line: string): string | null { // 识别标准表头 [a.b] 或数组表头 [[a.b]]（忽略注释与前后空白）
  const trimmed = line.trim(); // 去除首尾空白
  if (!trimmed.startsWith("[") || trimmed.startsWith("#")) return null; // 非表头或注释行直接返回
  const noComment = trimmed.replace(/\s+#.*$/, "").trim(); // 剥离行尾注释
  const arrayMatch = /^\[\[\s*(.+?)\s*\]\]$/.exec(noComment); // 匹配数组表头
  if (arrayMatch?.[1]) return arrayMatch[1].trim(); // 返回表头名
  const tableMatch = /^\[\s*(.+?)\s*\]$/.exec(noComment); // 匹配普通表头
  if (tableMatch?.[1]) return tableMatch[1].trim(); // 返回表头名
  return null; // 非合法表头
}

function indexTomlSections(lines: readonly string[]): TomlSectionSlice[] { // 将行数组切分为顶层前言（header=""）与各个表节切片
  const sections: TomlSectionSlice[] = []; // 收集所有节
  let currentHeader = ""; // 初始为文件顶层前言
  let currentStart = 0; // 当前节起始行
  for (let i = 0; i < lines.length; i += 1) { // 逐行扫描表头
    const header = parseTomlHeaderName(lines[i]!); // 尝试解析表头
    if (header !== null) { // 遇到新表头结束上一节
      sections.push({ header: currentHeader, startLine: currentStart, endLine: i }); // 封闭上一节
      currentHeader = header; // 切换新节名
      currentStart = i; // 记录新节起点
    }
  }
  sections.push({ header: currentHeader, startLine: currentStart, endLine: lines.length }); // 封闭末节
  return sections; // 返回完整节索引
}

function normalizeHeaderKey(header: string): string { // 归一化 TOML 表头名便于匹配（移除多余空格与引号）
  return header
    .split(".")
    .map((seg) => seg.trim().replace(/^["']|["']$/g, ""))
    .join("."); // 规范化点分路径
}

function upsertKeyInSectionLines(sectionLines: string[], key: string, renderedValue: string): string[] { // 在单个节内原地替换或追加某键值（保留所有原注释与其他键）
  const keyPattern = new RegExp(`^(\\s*)${key}(\\s*=\\s*)([^#]*?)(\\s*(#.*)?)$`); // 精确匹配单行键赋值并保留行尾注释
  const updated = [...sectionLines]; // 复制行数组
  for (let i = 0; i < updated.length; i += 1) { // 遍历节内行
    const line = updated[i]!;
    if (line.trim().startsWith("#") || parseTomlHeaderName(line) !== null) continue; // 跳过注释与表头行
    const m = keyPattern.exec(line); // 匹配目标键
    if (m) { // 命中后原地替换值并保留缩进与行尾注释
      const indent = m[1] ?? "";
      const commentSuffix = m[4] ?? "";
      updated[i] = `${indent}${key} = ${renderedValue}${commentSuffix}`; // 替换赋值行
      return updated; // 原地更新完成
    }
  }
  // 未命中则插入在该节最后一行非空行之后，保持节间空行美观
  let insertAt = updated.length;
  while (insertAt > 0 && updated[insertAt - 1]!.trim() === "") {
    insertAt -= 1; // 跳过尾部空白行
  }
  updated.splice(insertAt, 0, `${key} = ${renderedValue}`); // 插入新键值行
  return updated; // 返回更新后节内容
}

function removeKeyInSectionLines(sectionLines: string[], key: string): string[] { // 在单个节内精准删除某键赋值行（保留其余键与独立注释行）
  const keyPattern = new RegExp(`^\\s*${key}\\s*=`);
  return sectionLines.filter((line) => {
    if (line.trim().startsWith("#") || parseTomlHeaderName(line) !== null) return true;
    return !keyPattern.test(line);
  });
}

function applyStringPatchToSectionLines(
  sectionLines: string[],
  key: string,
  patch?: TomlScalarPatch,
): string[] { // 按 keep/clear/set 语义增量修改单个字符串键
  if (!patch || patch.action === "keep") return sectionLines;
  if (patch.action === "clear") return removeKeyInSectionLines(sectionLines, key);
  return upsertKeyInSectionLines(sectionLines, key, `"${escapeTomlString(patch.value)}"`);
}

function buildProviderPccLines(input: CodexTomlPatchInput): string[] { // 构造 [model_providers.pcc] 节行内容
  const lines = [
    "[model_providers.pcc]",
    'name = "PCC"',
    `base_url = "http://127.0.0.1:${input.activePort}/v1"`,
    'wire_api = "responses"',
  ]; // 标准 Responses 网关配置
  if (input.useEnvRef) { // 优先使用原生 env_key 引用环境变量
    lines.push(`env_key = "${escapeTomlString(input.envVarName)}"`);
  } else { // 未设环境变量时使用 Codex 支持的 experimental_bearer_token
    lines.push(`experimental_bearer_token = "${escapeTomlString(input.gatewayToken)}"`);
  }
  return lines; // 返回节行列表
}

function buildMcpPccLines(input: CodexTomlPatchInput): string[] { // 构造 [mcp_servers.pcc] 节行内容（严禁出现 bearer_token 字段）
  const lines = [
    "[mcp_servers.pcc]",
    `url = "http://127.0.0.1:${input.activePort}/mcp/codex"`,
    "enabled = true",
  ]; // 指向本地 /mcp/codex 端点
  if (input.useEnvRef) { // 优先使用 Codex 支持的 bearer_token_env_var
    lines.push(`bearer_token_env_var = "${escapeTomlString(input.envVarName)}"`);
  } else { // 否则使用内联 http_headers（严格避免废弃/禁用的 bearer_token）
    lines.push(`http_headers = { Authorization = "Bearer ${escapeTomlString(input.gatewayToken)}" }`);
  }
  return lines; // 返回节行列表
}

function findActiveMagpieMcpNames(parsed: Record<string, unknown>): Set<string> { // 从已解析 TOML 中识别所有指向 Magpie 3425 的 mcp_servers 名称
  const names = new Set<string>(); // 收集需停用的服务器名
  const mcpServers = parsed.mcp_servers; // 读取 mcp_servers 表
  if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) return names; // 不存在直接返回
  for (const [name, value] of Object.entries(mcpServers as Record<string, unknown>)) { // 遍历所有 MCP 服务条目
    if (name === "pcc") continue; // 跳过 pcc 自身
    if (!value || typeof value !== "object" || Array.isArray(value)) continue; // 跳过非表项
    const rec = value as Record<string, unknown>; // 窄化表项
    const url = typeof rec.url === "string" ? rec.url : undefined; // 提取 url
    if (isMagpieUrl(url) || name.toLowerCase() === "magpie") { // 命中 Magpie 3425 或名为 magpie
      names.add(name); // 标记为需要置 enabled = false
    }
  }
  return names; // 返回需停用集合
}

/**
 * 对 Codex config.toml 执行节级保注释补丁，并用 smol-toml 全量校验语法合法性。
 */
export function patchCodexConfigToml(originalText: string | null, input: CodexTomlPatchInput): string { // 返回完整合法的新 TOML 文本
  const baseText = originalText ?? ""; // Missing 场景从空文本起步
  const parsedOriginal = baseText.trim().length > 0 ? (parseToml(baseText) as Record<string, unknown>) : {}; // 先行全量语法校验（坏 TOML 直接抛错）
  const magpieMcpNames = input.includeMcp ? findActiveMagpieMcpNames(parsedOriginal) : new Set<string>(); // 识别需停用的旧 3425 MCP 节

  const { lines, eol } = splitLinesPreserveEol(baseText); // 拆分行并保留换行符
  const sections = indexTomlSections(lines); // 切分顶层前言与各表节

  const rebuiltSections: string[][] = []; // 按原顺序重建全部节
  let replacedProviderPcc = false; // 标记是否已原地替换 [model_providers.pcc]
  let replacedMcpPcc = false; // 标记是否已原地替换 [mcp_servers.pcc]
  let patchedAgentsTable = false; // 标记是否已在既有 [agents] 节原地更新子 Agent 配置
  const wantsAgentsSection =
    input.includeProviders &&
    (input.subagentModelPatch?.action === "set" || input.subagentEffortPatch?.action === "set");

  for (const sec of sections) { // 遍历原始各节，非目标节逐字节原样保留
    const secLines = lines.slice(sec.startLine, sec.endLine); // 切出原始行
    const norm = normalizeHeaderKey(sec.header); // 归一化表头名

    if (sec.header === "") { // 顶层前言区：接管 providers 时切换顶层活动 model_provider="pcc" 并按需增量更新 model/model_reasoning_effort
      let nextTop = input.includeProviders ? upsertKeyInSectionLines(secLines, "model_provider", '"pcc"') : secLines;
      if (input.includeProviders) {
        nextTop = applyStringPatchToSectionLines(nextTop, "model", input.modelPatch);
        nextTop = applyStringPatchToSectionLines(nextTop, "model_reasoning_effort", input.reasoningEffortPatch);
      }
      rebuiltSections.push(nextTop); // 写入前言区
      continue;
    }

    if (input.includeProviders && norm === "agents") { // 原地更新既有 [agents] 节的默认子 Agent 模型与强度，原样保留其余键与注释
      let nextAgents = applyStringPatchToSectionLines(secLines, "default_subagent_model", input.subagentModelPatch);
      nextAgents = applyStringPatchToSectionLines(nextAgents, "default_subagent_reasoning_effort", input.subagentEffortPatch);
      rebuiltSections.push(nextAgents);
      patchedAgentsTable = true;
      continue;
    }

    if (input.includeProviders && norm === "model_providers.pcc") { // 原地替换既有 [model_providers.pcc] 节
      const trailingBlanks: string[] = []; // 保留节尾空行维持原排版
      let k = secLines.length - 1;
      while (k >= 0 && secLines[k]!.trim() === "") {
        trailingBlanks.push(secLines[k]!);
        k -= 1;
      }
      rebuiltSections.push([...buildProviderPccLines(input), ...trailingBlanks]); // 写入新节
      replacedProviderPcc = true; // 标记已替换
      continue;
    }

    if (input.includeMcp && (norm === "mcp_servers.pcc" || norm === "mcp_servers.pcc.http_headers")) { // 原地替换旧 [mcp_servers.pcc] 并移除其旧子表
      if (!replacedMcpPcc && norm === "mcp_servers.pcc") { // 仅在主表位置写入一次
        const trailingBlanks: string[] = []; // 保留节尾空行
        let k = secLines.length - 1;
        while (k >= 0 && secLines[k]!.trim() === "") {
          trailingBlanks.push(secLines[k]!);
          k -= 1;
        }
        rebuiltSections.push([...buildMcpPccLines(input), ...trailingBlanks]); // 写入新 MCP 节
        replacedMcpPcc = true; // 标记已替换
      }
      continue; // 丢弃旧子表避免字段冲突
    }

    if (input.includeMcp && norm.startsWith("mcp_servers.")) { // 检查是否为指向 Magpie 3425 的直接 mcp_servers.<name> 节
      const parts = norm.split("."); // 拆分路径段
      if (parts.length === 2 && magpieMcpNames.has(parts[1]!)) { // 命中 Magpie MCP 节：原地置 enabled = false（保留节与注释）
        rebuiltSections.push(upsertKeyInSectionLines(secLines, "enabled", "false")); // 停用旧 3425 MCP
        continue;
      }
    }

    rebuiltSections.push(secLines); // 无关节逐行原样保留（含全部注释、未知节与 [hooks.state]）
  }

  // 若原文件不存在对应 pcc 节，则追加至文件末尾（先确保前节有空行分隔）
  const appendSection = (newLines: string[]) => {
    const flatTail = rebuiltSections[rebuiltSections.length - 1];
    if (flatTail && flatTail.length > 0 && flatTail[flatTail.length - 1]!.trim() !== "") {
      rebuiltSections.push(["", ...newLines]); // 补一行空行再起新节
    } else {
      rebuiltSections.push(newLines); // 直接追加新节
    }
  };

  if (input.includeProviders && !replacedProviderPcc) { // 追加 [model_providers.pcc]
    appendSection(buildProviderPccLines(input));
  }
  if (wantsAgentsSection && !patchedAgentsTable) { // 仅当显式设置子 Agent 模型或强度且原文件无 [agents] 节时追加
    const agentLines = ["[agents]"];
    if (input.subagentModelPatch?.action === "set") {
      agentLines.push(`default_subagent_model = "${escapeTomlString(input.subagentModelPatch.value)}"`);
    }
    if (input.subagentEffortPatch?.action === "set") {
      agentLines.push(`default_subagent_reasoning_effort = "${escapeTomlString(input.subagentEffortPatch.value)}"`);
    }
    appendSection(agentLines);
  }
  if (input.includeMcp && !replacedMcpPcc) { // 追加 [mcp_servers.pcc]
    appendSection(buildMcpPccLines(input));
  }

  const outLines = rebuiltSections.flat(); // 展平所有节行
  const result = `${outLines.join(eol)}${eol}`; // 始终以规范换行符结尾
  parseToml(result); // 写前使用 smol-toml 全量校验语法，绝不产出非法 TOML
  return result; // 返回合法保注释 TOML 文本
}
