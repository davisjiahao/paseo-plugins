import { parse as parseToml } from "smol-toml"; // 引入 smol-toml 解析 TOML AST（绝不把原始异常泄露到输出）
import {
  ENV_REF_POINTER_KEYS,
  isEnvPlaceholderValue,
  isSafeEnvConfigKey,
  isSensitiveConfigKey,
  maskStructuredSecretValue,
  type Redactor,
  SAFE_HTTP_HEADER_NAMES,
} from "./redactor"; // 复用统一 Redactor 敏感键、白名单头与 env 容器规则

// 改动原因：实现原生 TOML 保格式脱敏引擎（03 §5.2 / DEC-003）；业务背景：保留注释、节头、缩进与引号风格，双侧共享收集敏感值（含短值与编码变体）入同一 Redactor，任一侧跨度不确定/多行/转义/数组/非字符串/语法损坏时全文件降级 safe_summary 且严禁回落 KV；影响范围：server/core/toml-redactor.ts、adapters/types.ts

interface SensitiveLeaf { // AST 中识别出的待脱敏敏感叶子字段
  pathKey: string; // 使用 \0 拼接的规范路径键
  expectedValue: string; // AST 解析出的原始字符串值（用于与词法切片精确核对）
  maskedValue: string; // 脱敏后的替代字面量（**** 或 Bearer ****）
}

interface ScannedStringToken { // 词法扫描到的单行字面量跨度候选
  pathKey: string; // 所属字段路径键
  tokenStart: number; // 含开引号的起始字节/字符索引
  tokenEnd: number; // 含闭引号的结束索引（开区间）
  quoteChar: '"' | "'"; // 保留原单引号或双引号风格
  innerText: string; // 引号内部未转义原文本
  isSafeSingleLineLiteral: boolean; // 是否为无换行、无转义、非三引号的确定单行字面量
}

interface TomlAstInspection { // 单侧 TOML AST 安全检查结果
  kind: "empty" | "toml" | "invalid"; // 侧别状态
  safe: boolean; // 是否满足确定单行字面量与语法安全前置条件
  data: Record<string, unknown> | null; // 解析后的 TOML 根对象
  sensitiveLeaves: SensitiveLeaf[]; // 需精确替换跨度的敏感字符串叶子列表
}

export type TomlPairRedactionResult =
  | {
      safe: true; // 双侧均通过语法与跨度安全闸门
      format: "toml" | "empty"; // 配置格式
      beforeRedacted: string; // 保留原生 TOML 格式的脱敏旧文本
      afterRedacted: string; // 保留原生 TOML 格式的脱敏新文本
      redactedCount: number; // 脱敏命中次数
      sharedRedactor: Redactor; // 已收集双侧全部敏感值的共享脱敏器
      beforeData: Record<string, unknown> | null; // 旧侧 AST（供 summaryItems 生成）
      afterData: Record<string, unknown> | null; // 新侧 AST（供 summaryItems 生成）
    }
  | {
      safe: false; // 任一侧不安全/跨度不确定/语法损坏（Fail-Closed 走 safe_summary，禁回落 KV）
      format: "unknown"; // 强制标记 unknown 阻止回落 KV
      redactedCount: number; // 已收集的脱敏计数
      reason: string; // 脱敏受控原因（零 smol-toml 原始异常泄露）
    };

function registerValueSecretsDeep(value: unknown, redactor: Redactor): void { // 从不安全嵌套敏感值中尽力收集字符串凭据供共享 Redactor 兜底清洗
  if (typeof value === "string") {
    redactor.registerSecret(value);
    if (/^Bearer\s+/i.test(value)) {
      redactor.registerSecret(value.replace(/^Bearer\s+/i, "").trim());
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      registerValueSecretsDeep(item, redactor);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      registerValueSecretsDeep(v, redactor);
    }
  }
}

function inspectTomlAst(rawText: string | null, sharedRedactor: Redactor): TomlAstInspection { // 解析单侧 TOML 并按 Redactor 规则收集敏感叶子
  if (rawText === null || rawText.trim().length === 0) {
    return { kind: "empty", safe: true, data: null, sensitiveLeaves: [] }; // 缺失或空文本视作安全空态
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(rawText) as Record<string, unknown>; // 调用 smol-toml 解析原生 TOML
  } catch {
    return { kind: "invalid", safe: false, data: null, sensitiveLeaves: [] }; // 语法损坏立即判定不安全（不回显解析异常）
  }

  const sensitiveLeaves: SensitiveLeaf[] = []; // 收集需词法跨度核对的敏感字符串叶子
  let safe = true; // 任一敏感键为数组/对象/非字符串即置 false

  const walkObject = (
    obj: Record<string, unknown>,
    pathSegments: string[],
    parentContainer?: "headers" | "env",
  ): void => {
    for (const [key, val] of Object.entries(obj)) {
      const lowerKey = key.toLowerCase();
      const nextPath = [...pathSegments, key];
      const isEnvPointerName =
        typeof val === "string" &&
        ENV_REF_POINTER_KEYS.has(lowerKey) &&
        /^[A-Z][A-Z0-9_]{1,63}$/.test(val.trim()); // 放行 env_key / bearer_token_env_var 纯变量名指针
      const isPlaceholder = typeof val === "string" && isEnvPlaceholderValue(val); // 放行纯 ${VAR}/{env:VAR} 占位符
      const mustMaskByKey =
        !isEnvPointerName &&
        !isPlaceholder &&
        (isSensitiveConfigKey(key) ||
          (parentContainer === "headers" && !SAFE_HTTP_HEADER_NAMES.has(lowerKey)) ||
          (parentContainer === "env" && !isSafeEnvConfigKey(key))); // 严格对齐 Redactor 敏感键/容器/白名单头规则

      if (mustMaskByKey) {
        if (val === null || val === undefined) continue;
        if (typeof val === "string") {
          sharedRedactor.registerSecret(val); // 收集包括 <8 字符短值在内的全部敏感值入共享 Redactor
          if (/^Bearer\s+/i.test(val)) {
            sharedRedactor.registerSecret(val.replace(/^Bearer\s+/i, "").trim()); // 同步登记剥离 Bearer 后的令牌体
          }
          sensitiveLeaves.push({
            pathKey: nextPath.join("\u0000"),
            expectedValue: val,
            maskedValue: maskStructuredSecretValue(val),
          });
        } else {
          // 敏感键/容器值为数字、布尔、日期、数组或内联表时判定跨度不安全并降级
          registerValueSecretsDeep(val, sharedRedactor);
          safe = false;
        }
        continue;
      }

      if (
        Array.isArray(val) &&
        (lowerKey === "command" || lowerKey === "args" || lowerKey === "argv" || lowerKey === "commandargs" || lowerKey === "cmd_args")
      ) {
        const redactedArgs = sharedRedactor.redactCommandArgsList(val); // 复用 command/args 脱敏口径
        if (JSON.stringify(redactedArgs) !== JSON.stringify(val)) {
          registerValueSecretsDeep(val, sharedRedactor);
          safe = false; // 命令行参数含敏感标志/凭据时整文件降级安全摘要
        }
        continue;
      }

      if (Array.isArray(val)) {
        for (const item of val) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            walkObject(item as Record<string, unknown>, nextPath, undefined); // 递归检查 [[array_of_tables]] 或内联表数组元素
          }
        }
        continue;
      }

      if (val && typeof val === "object") {
        const childContainer: "headers" | "env" | undefined =
          lowerKey === "headers" || lowerKey === "http_headers" || lowerKey === "httpheaders"
            ? "headers"
            : lowerKey === "env"
              ? "env"
              : undefined; // 向下传递 headers / env 容器上下文
        walkObject(val as Record<string, unknown>, nextPath, childContainer);
      }
    }
  };

  walkObject(parsed, [], undefined);
  return { kind: "toml", safe, data: parsed, sensitiveLeaves };
}

function scanTomlStringTokens(rawText: string): { ok: boolean; tokens: ScannedStringToken[] } { // 词法扫描 TOML 原文定位每个 KV/内联表字符串字面量跨度
  const len = rawText.length;
  let pos = 0;
  let currentTablePath: string[] = [];
  const tokens: ScannedStringToken[] = [];

  const isHorizSpace = (ch: string): boolean => ch === " " || ch === "\t";
  const isBareKeyChar = (ch: string): boolean => /[A-Za-z0-9_-]/.test(ch);

  const skipHorizSpaces = (): void => {
    while (pos < len && isHorizSpace(rawText[pos]!)) pos += 1;
  };

  const skipWsAndComments = (): void => {
    while (pos < len) {
      const ch = rawText[pos]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        pos += 1;
        continue;
      }
      if (ch === "#") {
        while (pos < len && rawText[pos] !== "\n") pos += 1;
        continue;
      }
      break;
    }
  };

  const parseQuotedString = (
    quoteChar: '"' | "'",
  ): { ok: boolean; tokenStart: number; tokenEnd: number; innerText: string; isSafeSingleLineLiteral: boolean } => {
    const tokenStart = pos;
    const isTriple = rawText.slice(pos, pos + 3) === quoteChar.repeat(3);
    if (isTriple) {
      pos += 3;
      const delim = quoteChar.repeat(3);
      while (pos < len) {
        if (quoteChar === '"' && rawText[pos] === "\\") {
          pos += Math.min(2, len - pos);
          continue;
        }
        if (rawText.slice(pos, pos + 3) === delim) {
          pos += 3;
          while (pos < len && rawText[pos] === quoteChar && pos - tokenStart < 1_000_000) {
            if (rawText[pos] === quoteChar && rawText[pos - 1] === quoteChar) {
              pos += 1; // 允许 TOML 三引号结尾最多额外 2 个引号
            } else {
              break;
            }
          }
          return {
            ok: true,
            tokenStart,
            tokenEnd: pos,
            innerText: rawText.slice(tokenStart + 3, pos - 3),
            isSafeSingleLineLiteral: false, // 多行字符串一律视作非安全单行字面量
          };
        }
        pos += 1;
      }
      return { ok: false, tokenStart, tokenEnd: pos, innerText: "", isSafeSingleLineLiteral: false };
    }

    pos += 1; // 跳过开引号
    let hasEscape = false;
    let hasNewline = false;
    while (pos < len) {
      const ch = rawText[pos]!;
      if (ch === "\n" || ch === "\r") {
        hasNewline = true;
      }
      if (quoteChar === '"' && ch === "\\") {
        hasEscape = true;
        pos += Math.min(2, len - pos); // 跳过转义字符避免误匹配闭合引号
        continue;
      }
      if (ch === quoteChar) {
        const innerEnd = pos;
        pos += 1; // 跳过闭引号
        return {
          ok: true,
          tokenStart,
          tokenEnd: pos,
          innerText: rawText.slice(tokenStart + 1, innerEnd),
          isSafeSingleLineLiteral: !hasEscape && !hasNewline, // 仅无转义且单行字面量安全
        };
      }
      pos += 1;
    }
    return { ok: false, tokenStart, tokenEnd: pos, innerText: "", isSafeSingleLineLiteral: false };
  };

  const parseKeySegment = (): string | null => {
    skipHorizSpaces();
    if (pos >= len) return null;
    const ch = rawText[pos]!;
    if (ch === '"' || ch === "'") {
      const q = parseQuotedString(ch);
      return q.ok && q.isSafeSingleLineLiteral ? q.innerText : null;
    }
    const start = pos;
    while (pos < len && isBareKeyChar(rawText[pos]!)) pos += 1;
    return pos > start ? rawText.slice(start, pos) : null;
  };

  const parseDottedKey = (): string[] | null => {
    const parts: string[] = [];
    const first = parseKeySegment();
    if (first === null) return null;
    parts.push(first);
    while (true) {
      skipHorizSpaces();
      if (rawText[pos] === ".") {
        pos += 1;
        const nextPart = parseKeySegment();
        if (nextPart === null) return null;
        parts.push(nextPart);
      } else {
        break;
      }
    }
    return parts;
  };

  const skipBalancedArray = (): boolean => {
    pos += 1; // 跳过 '['
    let depth = 1;
    while (pos < len && depth > 0) {
      const ch = rawText[pos]!;
      if (ch === "#") {
        while (pos < len && rawText[pos] !== "\n") pos += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = parseQuotedString(ch);
        if (!q.ok) return false;
        continue;
      }
      if (ch === "[") depth += 1;
      else if (ch === "]") depth -= 1;
      pos += 1;
    }
    return depth === 0;
  };

  const parseValue = (fullPath: string[]): boolean => {
    skipHorizSpaces();
    if (pos >= len) return false;
    const ch = rawText[pos]!;
    if (ch === '"' || ch === "'") {
      const q = parseQuotedString(ch);
      if (!q.ok) return false;
      tokens.push({
        pathKey: fullPath.join("\u0000"),
        tokenStart: q.tokenStart,
        tokenEnd: q.tokenEnd,
        quoteChar: ch,
        innerText: q.innerText,
        isSafeSingleLineLiteral: q.isSafeSingleLineLiteral,
      });
      return true;
    }
    if (ch === "{") {
      pos += 1; // 进入内联表 { ... }
      while (pos < len) {
        skipWsAndComments();
        if (rawText[pos] === "}") {
          pos += 1;
          return true;
        }
        const subKey = parseDottedKey();
        if (!subKey) return false;
        skipHorizSpaces();
        if (rawText[pos] !== "=") return false;
        pos += 1;
        if (!parseValue([...fullPath, ...subKey])) return false;
        skipWsAndComments();
        if (rawText[pos] === ",") {
          pos += 1;
          continue;
        }
        if (rawText[pos] === "}") {
          pos += 1;
          return true;
        }
        return false;
      }
      return false;
    }
    if (ch === "[") {
      return skipBalancedArray(); // 数组交由 AST 判定是否含敏感键（若含则直接降级）
    }
    // 裸标量（数字/布尔/日期时间）
    while (pos < len) {
      const c = rawText[pos]!;
      if (c === "\n" || c === "\r" || c === "#" || c === "," || c === "}") break;
      pos += 1;
    }
    return true;
  };

  while (pos < len) {
    skipWsAndComments();
    if (pos >= len) break;
    const ch = rawText[pos]!;
    if (ch === "[") {
      const isArrayTable = rawText[pos + 1] === "[";
      pos += isArrayTable ? 2 : 1;
      const headerParts = parseDottedKey();
      if (!headerParts) return { ok: false, tokens };
      skipHorizSpaces();
      if (isArrayTable) {
        if (rawText.slice(pos, pos + 2) !== "]]") return { ok: false, tokens };
        pos += 2;
      } else {
        if (rawText[pos] !== "]") return { ok: false, tokens };
        pos += 1;
      }
      currentTablePath = headerParts;
      continue;
    }

    const keyParts = parseDottedKey();
    if (!keyParts) return { ok: false, tokens };
    skipHorizSpaces();
    if (rawText[pos] !== "=") return { ok: false, tokens };
    pos += 1;
    if (!parseValue([...currentTablePath, ...keyParts])) {
      return { ok: false, tokens };
    }
  }

  return { ok: true, tokens };
}

function applySafeTomlRedaction(
  rawText: string | null,
  inspection: TomlAstInspection,
  sharedRedactor: Redactor,
): { ok: true; text: string; replacements: number } | { ok: false } { // 按精确词法跨度替换敏感单行字面量并用共享 Redactor 清洗全文
  if (rawText === null || inspection.kind === "empty") {
    return { ok: true, text: "", replacements: 0 };
  }
  if (!inspection.safe) {
    return { ok: false };
  }

  const scan = scanTomlStringTokens(rawText);
  if (!scan.ok) {
    return { ok: false }; // 词法扫描不确定时保守降级
  }

  const leavesByPath = new Map<string, SensitiveLeaf[]>();
  for (const leaf of inspection.sensitiveLeaves) {
    const list = leavesByPath.get(leaf.pathKey) ?? [];
    list.push(leaf);
    leavesByPath.set(leaf.pathKey, list);
  }

  const tokensByPath = new Map<string, ScannedStringToken[]>();
  for (const tok of scan.tokens) {
    const list = tokensByPath.get(tok.pathKey) ?? [];
    list.push(tok);
    tokensByPath.set(tok.pathKey, list);
  }

  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  for (const [pathKey, leaves] of leavesByPath.entries()) {
    const matchedTokens = tokensByPath.get(pathKey);
    if (!matchedTokens || matchedTokens.length !== leaves.length) {
      return { ok: false }; // 跨度数量不一致（如隐藏在内联表数组中）立即判定不安全
    }
    for (let i = 0; i < leaves.length; i += 1) {
      const leaf = leaves[i]!;
      const tok = matchedTokens[i]!;
      if (!tok.isSafeSingleLineLiteral || tok.innerText !== leaf.expectedValue) {
        return { ok: false }; // 含转义、换行、三引号或切片与 AST 解析值不一致，立即判定不安全
      }
      edits.push({
        start: tok.tokenStart,
        end: tok.tokenEnd,
        replacement: `${tok.quoteChar}${leaf.maskedValue}${tok.quoteChar}`, // 原位保留单双引号风格
      });
    }
  }

  edits.sort((a, b) => b.start - a.start); // 从右向左替换保证前序偏移量不变
  let out = rawText;
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }

  const finalRedacted = sharedRedactor.redactString(out); // 复用双侧共享 Redactor 清洗普通字段与注释中的短值/编码变体
  try {
    parseToml(finalRedacted); // 二次校验脱敏后文本仍为合法 TOML（防极短串误伤键名/语法）
  } catch {
    return { ok: false }; // 若意外破坏 TOML 语法则 Fail-Closed 降级安全摘要
  }

  return {
    ok: true,
    text: finalRedacted,
    replacements: edits.length + (finalRedacted !== out ? 1 : 0),
  };
}

/**
 * 原生 TOML 双侧共享保格式脱敏入口（03 §5.2）：
 * 1) 先把 before 与 after 两侧非占位符敏感值统一收集进同一共享 Redactor；
 * 2) 仅当两侧同时语法有效且所有敏感字段均为确定单行字面量跨度时输出保注释 TOML；
 * 3) 任一侧不安全或语法损坏立即返回 safe: false（调用方走 safe_summary，严禁回落 KV）。
 */
export function redactTomlPair(
  beforeText: string | null,
  afterText: string,
  baseRedactor: Redactor,
): TomlPairRedactionResult {
  const sharedRedactor = baseRedactor.clone(); // 创建包含预登记密钥且隔离于当前双侧文件的共享 Redactor
  const beforeInspection = inspectTomlAst(beforeText, sharedRedactor); // 第 1 步：收集 before 侧敏感值
  const afterInspection = inspectTomlAst(afterText, sharedRedactor); // 第 1 步：收集 after 侧敏感值

  if (!beforeInspection.safe || !afterInspection.safe) { // 任一侧解析失败或存在不安全跨度/类型，整文件降级
    return {
      safe: false,
      format: "unknown",
      redactedCount: 0,
      reason: "包含非单行字面量敏感字段或不可安全解析的 TOML 语法，已省略全文",
    };
  }

  const beforeApplied = applySafeTomlRedaction(beforeText, beforeInspection, sharedRedactor);
  const afterApplied = applySafeTomlRedaction(afterText, afterInspection, sharedRedactor);
  if (!beforeApplied.ok || !afterApplied.ok) { // 任一侧词法跨度校验失败立即整文件降级
    return {
      safe: false,
      format: "unknown",
      redactedCount: 0,
      reason: "存在不确定 TOML 词法跨度，已省略全文",
    };
  }

  const format = beforeInspection.kind === "empty" && afterInspection.kind === "empty" ? "empty" : "toml";
  return {
    safe: true,
    format,
    beforeRedacted: beforeApplied.text,
    afterRedacted: afterApplied.text,
    redactedCount: beforeApplied.replacements + afterApplied.replacements,
    sharedRedactor,
    beforeData: beforeInspection.data,
    afterData: afterInspection.data,
  };
}
