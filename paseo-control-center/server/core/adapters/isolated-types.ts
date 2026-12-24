import fs from "node:fs/promises"; // 引入异步文件系统 API 用于 lstat/realpath 安全校验
import path from "node:path"; // 引入路径解析与规范化工具
import { Document, isMap, isPair, isScalar, isSeq, parseDocument, type YAMLMap, type YAMLSeq } from "yaml"; // 引入 yaml AST 文档解析器以保留注释与结构
import type {
  PreviewFileDiff,
  PreviewSummaryItem,
  TakeoverDimension,
} from "../../../shared/types"; // 引入 PCC 共享契约类型
import { buildUnifiedDiff } from "../diff"; // 引入有界 LCS Unified Diff 引擎
import {
  ENV_REF_POINTER_KEYS,
  isEnvPlaceholderValue,
  isSafeEnvConfigKey,
  isSensitiveConfigKey,
  maskStructuredSecretValue,
  SAFE_HTTP_HEADER_NAMES,
  type Redactor,
} from "../redactor"; // 引入统一敏感键判定与脱敏器

// 改动原因：收敛并发开发期重复兼容类型（改用 shared/types.ts 与 adapters/types.ts 正式契约），保留路径防符号链接逃逸校验、支持档位常量与 YAML/Shell 脱敏预览构造器；影响范围：server/core/adapters/hermes.ts、agy.ts、snapshot-service.ts、takeover-tx.ts、takeover-settings.ts

export const HERMES_SUPPORTED_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const; // Hermes 原生 6 档思考强度（严格无 max）
export const AGY_SUPPORTED_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const; // AGY 1.6.4 CLI --effort 支持的 6 档

/**
 * 规范化并校验思考强度值：undefined 表示未改动；空串 "" 表示显式清除；非空字符串转小写并校验是否在允许列表内。
 */
export function normalizeEffortSetting(
  raw: string | undefined,
  allowed: readonly string[],
  label: string,
): { action: "keep" } | { action: "clear" } | { action: "set"; value: string } {
  if (raw === undefined) return { action: "keep" }; // 未提交字段保持原配置
  const trimmed = raw.trim().toLowerCase(); // 统一标准小写
  if (trimmed === "") return { action: "clear" }; // 空串显式清除
  if (!allowed.includes(trimmed)) {
    throw new Error(`INVALID_EFFORT: ${label} 不支持思考强度 "${trimmed}"（允许值: ${allowed.join("/")})`);
  }
  return { action: "set", value: trimmed };
}

/**
 * 判断 candidatePath 是否严格位于 rootDir 内部（或等于 rootDir）。
 */
export function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 严格校验目标路径及其每一级已存在祖先目录：
 * 1) 必须位于安全根目录内（词法与 realpath 双重检查，防 .. 穿越）；
 * 2) 从安全根目录向下的每一级节点严禁为符号链接（防软链逃逸读写外部文件）；
 * 3) 中间已存在节点必须为普通目录，叶节点（若存在）须符合期望类型。
 */
export async function assertSafeNoSymlinkPath(
  rootDir: string,
  targetPath: string,
  leafKind: "file" | "dir" = "file",
): Promise<void> {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(targetPath);
  if (!isPathInsideDir(absRoot, absTarget)) {
    throw new Error(`PATH_ESCAPE_BLOCKED: 目标路径越出安全根目录 (${absTarget})`);
  }

  // 检查根目录本身：若已存在，严禁根目录自身为符号链接或非目录
  try {
    const rootStat = await fs.lstat(absRoot);
    if (rootStat.isSymbolicLink()) {
      throw new Error(`SYMLINK_BLOCKED: 拒绝符号链接根目录 (${absRoot})`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`INVALID_PATH_TYPE: 安全根目录不是目录 (${absRoot})`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  const realRoot = await fs.realpath(absRoot).catch(() => absRoot);
  const rel = path.relative(absRoot, absTarget);
  if (!rel) return;

  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = absRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    const isLeaf = i === segments.length - 1;
    try {
      const st = await fs.lstat(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(`SYMLINK_BLOCKED: 拒绝符号链接路径 (${cursor})`);
      }
      if (isLeaf) {
        if (leafKind === "file" && !st.isFile()) {
          throw new Error(`INVALID_PATH_TYPE: 目标路径不是普通文件 (${cursor})`);
        }
        if (leafKind === "dir" && !st.isDirectory()) {
          throw new Error(`INVALID_PATH_TYPE: 目标路径不是目录 (${cursor})`);
        }
      } else if (!st.isDirectory()) {
        throw new Error(`INVALID_PATH_TYPE: 中间路径节点不是目录 (${cursor})`);
      }
      const realCursor = await fs.realpath(cursor);
      if (!isPathInsideDir(realRoot, realCursor)) {
        throw new Error(`PATH_ESCAPE_BLOCKED: 解析后真实路径越出安全根目录 (${cursor})`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // 后续尚未创建的节点已在词法上确保无 .. 且位于 realRoot 内，直接放行
        break;
      }
      throw err;
    }
  }
}

const MAX_SUMMARY_ITEMS = 64; // 预览摘要最大条目数

function formatPreviewValue(value: unknown, redactor: Redactor): string { // 格式化单值摘要并兜底脱敏
  if (typeof value === "string") {
    const safe = redactor.redactString(value);
    return safe.length > 80 ? `${safe.slice(0, 77)}...` : safe;
  }
  const serialized = redactor.redactString(JSON.stringify(value) ?? "null");
  return serialized.length > 80 ? `${serialized.slice(0, 77)}...` : serialized;
}

function collectSummaryItems(
  beforeVal: unknown,
  afterVal: unknown,
  redactor: Redactor,
  prefix = "",
  out: PreviewSummaryItem[] = [],
): PreviewSummaryItem[] { // 递归生成结构化变更摘要
  if (out.length >= MAX_SUMMARY_ITEMS) return out;
  if (Object.is(beforeVal, afterVal)) return out;
  const isPlainObj = (v: unknown): v is Record<string, unknown> =>
    Boolean(v) && typeof v === "object" && !Array.isArray(v);
  if (isPlainObj(beforeVal) && isPlainObj(afterVal)) {
    const keys = new Set([...Object.keys(beforeVal), ...Object.keys(afterVal)]);
    for (const key of keys) {
      if (out.length >= MAX_SUMMARY_ITEMS) break;
      const nextPath = prefix ? `${prefix}.${key}` : key;
      const hasBefore = Object.prototype.hasOwnProperty.call(beforeVal, key);
      const hasAfter = Object.prototype.hasOwnProperty.call(afterVal, key);
      if (!hasBefore && hasAfter) {
        out.push({ kind: "add", path: redactor.redactString(nextPath), afterPreview: formatPreviewValue(afterVal[key], redactor) });
      } else if (hasBefore && !hasAfter) {
        out.push({ kind: "remove", path: redactor.redactString(nextPath), beforePreview: formatPreviewValue(beforeVal[key], redactor) });
      } else {
        collectSummaryItems(beforeVal[key], afterVal[key], redactor, nextPath, out);
      }
    }
    return out;
  }
  if (beforeVal === null || beforeVal === undefined) {
    out.push({ kind: "add", path: redactor.redactString(prefix || "$"), afterPreview: formatPreviewValue(afterVal, redactor) });
    return out;
  }
  if (afterVal === null || afterVal === undefined) {
    out.push({ kind: "remove", path: redactor.redactString(prefix || "$"), beforePreview: formatPreviewValue(beforeVal, redactor) });
    return out;
  }
  const beforeStr = formatPreviewValue(beforeVal, redactor);
  const afterStr = formatPreviewValue(afterVal, redactor);
  if (beforeStr !== afterStr || JSON.stringify(beforeVal) !== JSON.stringify(afterVal)) {
    out.push({ kind: "update", path: redactor.redactString(prefix || "$"), beforePreview: beforeStr, afterPreview: afterStr });
  }
  return out;
}

function redactYamlNodeInPlace(
  node: unknown,
  redactor: Redactor,
  parentContainer?: "headers" | "env",
): number { // 在 YAML AST 中原地脱敏敏感标量，保留注释与排版（返回脱敏替换次数）
  let count = 0;
  if (isScalar(node)) {
    if (typeof node.value === "string") {
      const safe = redactor.redactString(node.value);
      if (safe !== node.value) {
        node.value = safe;
        count += 1;
      }
    }
    if (typeof node.comment === "string") {
      const safeComment = redactor.redactString(node.comment);
      if (safeComment !== node.comment) {
        node.comment = safeComment;
        count += 1;
      }
    }
    if (typeof node.commentBefore === "string") {
      const safeComment = redactor.redactString(node.commentBefore);
      if (safeComment !== node.commentBefore) {
        node.commentBefore = safeComment;
        count += 1;
      }
    }
    return count;
  }
  if (isSeq(node)) {
    const seq = node as YAMLSeq;
    for (const item of seq.items) {
      count += redactYamlNodeInPlace(item, redactor);
    }
    return count;
  }
  if (isMap(node)) {
    const map = node as YAMLMap;
    if (typeof map.commentBefore === "string") {
      const safe = redactor.redactString(map.commentBefore);
      if (safe !== map.commentBefore) {
        map.commentBefore = safe;
        count += 1;
      }
    }
    for (const pair of map.items) {
      if (!isPair(pair)) continue;
      const rawKey = isScalar(pair.key) ? String(pair.key.value ?? "") : "";
      const lowerKey = rawKey.toLowerCase();
      const scalarVal = isScalar(pair.value) ? pair.value.value : undefined;
      const isEnvPointerName =
        typeof scalarVal === "string" &&
        ENV_REF_POINTER_KEYS.has(lowerKey) &&
        /^[A-Z][A-Z0-9_]{1,63}$/.test(scalarVal.trim());
      const isPlaceholder = typeof scalarVal === "string" && isEnvPlaceholderValue(scalarVal);
      const mustMask =
        !isEnvPointerName &&
        !isPlaceholder &&
        (isSensitiveConfigKey(rawKey) ||
          (parentContainer === "headers" && !SAFE_HTTP_HEADER_NAMES.has(lowerKey)) ||
          (parentContainer === "env" && !isSafeEnvConfigKey(rawKey)));

      if (mustMask && isScalar(pair.value)) {
        if (typeof pair.value.value === "string" && pair.value.value.length > 0) {
          const masked = maskStructuredSecretValue(pair.value.value);
          if (masked !== pair.value.value) {
            pair.value.value = masked;
            count += 1;
          }
        } else if (pair.value.value !== null && pair.value.value !== undefined && pair.value.value !== "") {
          pair.value.value = "****";
          count += 1;
        }
        continue;
      }

      const childContainer: "headers" | "env" | undefined =
        lowerKey === "headers" || lowerKey === "http_headers" || lowerKey === "httpheaders"
          ? "headers"
          : lowerKey === "env"
            ? "env"
            : undefined;
      count += redactYamlNodeInPlace(pair.value, redactor, childContainer);
    }
  }
  return count;
}

function sanitizeYamlSideForPreview(
  rawText: string | null,
  redactor: Redactor,
): { text: string; redactedCount: number; structuredData: unknown } { // 对 YAML 文本执行保注释结构化脱敏
  if (rawText === null || rawText.trim().length === 0) {
    return { text: "", redactedCount: 0, structuredData: null };
  }
  const doc: Document = parseDocument(rawText);
  let redactedCount = 0;
  if (typeof doc.commentBefore === "string") {
    const safe = redactor.redactString(doc.commentBefore);
    if (safe !== doc.commentBefore) {
      doc.commentBefore = safe;
      redactedCount += 1;
    }
  }
  if (typeof doc.comment === "string") {
    const safe = redactor.redactString(doc.comment);
    if (safe !== doc.comment) {
      doc.comment = safe;
      redactedCount += 1;
    }
  }
  redactedCount += redactYamlNodeInPlace(doc.contents, redactor);
  const rendered = redactor.redactString(doc.toString());
  const jsObj = doc.toJS() as unknown;
  const redactedObj = jsObj && typeof jsObj === "object" ? redactor.redactStructuredConfig(jsObj) : jsObj;
  return { text: rendered, redactedCount, structuredData: redactedObj };
}

/**
 * 为 YAML 配置文件构建保注释、全量脱敏的结构化 PreviewFileDiff DTO（使用既有 PreviewFileDiffSchema 合法值）。
 */
export function buildYamlPreviewFileDiff(params: {
  path: string;
  existed: boolean;
  willCreate: boolean;
  beforeText: string | null;
  afterText: string;
  redactor: Redactor;
  dimension: TakeoverDimension;
}): PreviewFileDiff {
  const beforeSide = sanitizeYamlSideForPreview(params.beforeText, params.redactor);
  const afterSide = sanitizeYamlSideForPreview(params.afterText, params.redactor);
  const totalRedacted = beforeSide.redactedCount + afterSide.redactedCount;
  const diffRes = buildUnifiedDiff(beforeSide.text, afterSide.text);

  if (diffRes.diffMode === "empty") {
    return {
      path: params.path,
      existed: params.existed,
      willCreate: params.willCreate,
      redactedDiff: diffRes.redactedDiff,
      dimension: params.dimension,
      format: "unknown",
      diffMode: "empty",
      hasChanges: false,
      addedLines: 0,
      removedLines: 0,
      redactedCount: totalRedacted,
      truncated: false,
      hunks: [],
      summaryItems: [],
    };
  }
  if (diffRes.diffMode === "safe_summary") {
    return {
      path: params.path,
      existed: params.existed,
      willCreate: params.willCreate,
      redactedDiff: params.redactor.redactString(diffRes.redactedDiff),
      dimension: params.dimension,
      format: "unknown",
      diffMode: "safe_summary",
      hasChanges: true,
      addedLines: diffRes.addedLines,
      removedLines: diffRes.removedLines,
      redactedCount: totalRedacted,
      truncated: diffRes.truncated,
    };
  }
  const summaryItems = collectSummaryItems(beforeSide.structuredData, afterSide.structuredData, params.redactor);
  return {
    path: params.path,
    existed: params.existed,
    willCreate: params.willCreate,
    redactedDiff: params.redactor.redactString(diffRes.redactedDiff),
    dimension: params.dimension,
    format: "unknown",
    diffMode: "unified",
    hasChanges: true,
    addedLines: diffRes.addedLines,
    removedLines: diffRes.removedLines,
    redactedCount: totalRedacted,
    truncated: false,
    hunks: diffRes.hunks,
    beforeRedacted: params.redactor.redactString(beforeSide.text),
    afterRedacted: params.redactor.redactString(afterSide.text),
    summaryItems,
  };
}

function sanitizeShellLine(line: string, redactor: Redactor): { line: string; count: number } { // 逐行脱敏 Shell 脚本中任何意外出现的敏感赋值或凭据字面量
  let count = 0;
  const assignMatch = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
  if (assignMatch?.[2] && isSensitiveConfigKey(assignMatch[2])) {
    const rawVal = assignMatch[3] ?? "";
    const trimmedVal = rawVal.trim();
    // 放行纯变量引用（如 "$PCC_TOKEN" / "${PASEO_CC_GATEWAY_TOKEN:-}"），仅掩码字面量
    const isShellVarRef = /^"?\$(?:\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}|[A-Za-z_][A-Za-z0-9_]*)"?$/.test(trimmedVal);
    if (!isShellVarRef && trimmedVal.length > 0 && trimmedVal !== '""' && trimmedVal !== "''") {
      return { line: `${assignMatch[1] ?? ""}${assignMatch[2]}=****`, count: 1 };
    }
  }
  const safe = redactor.redactString(line);
  if (safe !== line) count += 1;
  return { line: safe, count };
}

/**
 * 为 AGY 独立启动脚本构建全量脱敏的 Unified Diff 预览 DTO。
 */
export function buildShellPreviewFileDiff(params: {
  path: string;
  existed: boolean;
  willCreate: boolean;
  beforeText: string | null;
  afterText: string;
  redactor: Redactor;
  dimension: TakeoverDimension;
}): PreviewFileDiff {
  const sanitizeText = (raw: string | null): { text: string; count: number } => {
    if (raw === null || raw.length === 0) return { text: "", count: 0 };
    let count = 0;
    const lines = raw.split(/\r?\n/).map((line) => {
      const res = sanitizeShellLine(line, params.redactor);
      count += res.count;
      return res.line;
    });
    return { text: lines.join("\n"), count };
  };

  const beforeSan = sanitizeText(params.beforeText);
  const afterSan = sanitizeText(params.afterText);
  const totalRedacted = beforeSan.count + afterSan.count;
  const diffRes = buildUnifiedDiff(beforeSan.text, afterSan.text);

  if (diffRes.diffMode === "empty") {
    return {
      path: params.path,
      existed: params.existed,
      willCreate: params.willCreate,
      redactedDiff: diffRes.redactedDiff,
      dimension: params.dimension,
      format: "unknown",
      diffMode: "empty",
      hasChanges: false,
      addedLines: 0,
      removedLines: 0,
      redactedCount: totalRedacted,
      truncated: false,
      hunks: [],
      summaryItems: [],
    };
  }
  if (diffRes.diffMode === "safe_summary") {
    return {
      path: params.path,
      existed: params.existed,
      willCreate: params.willCreate,
      redactedDiff: params.redactor.redactString(diffRes.redactedDiff),
      dimension: params.dimension,
      format: "unknown",
      diffMode: "safe_summary",
      hasChanges: true,
      addedLines: diffRes.addedLines,
      removedLines: diffRes.removedLines,
      redactedCount: totalRedacted,
      truncated: diffRes.truncated,
    };
  }
  return {
    path: params.path,
    existed: params.existed,
    willCreate: params.willCreate,
    redactedDiff: params.redactor.redactString(diffRes.redactedDiff),
    dimension: params.dimension,
    format: "unknown",
    diffMode: "unified",
    hasChanges: true,
    addedLines: diffRes.addedLines,
    removedLines: diffRes.removedLines,
    redactedCount: totalRedacted,
    truncated: false,
    hunks: diffRes.hunks,
    beforeRedacted: params.redactor.redactString(beforeSan.text),
    afterRedacted: params.redactor.redactString(afterSan.text),
    summaryItems: [
      {
        kind: params.existed ? "update" : "add",
        path: "agy-pcc",
        afterPreview: "AGY 独立进程启动脚本（仅子进程变量注入，无明文凭据）",
      },
    ],
  };
}
