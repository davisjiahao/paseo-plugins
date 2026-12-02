import fs from "node:fs/promises"; // 引入只读文件读取 API
import type {
  DimensionStatus,
  FileVersionAnchor,
  MagpieReference,
  ManagedTargetId,
  PreviewFileDiff,
  PreviewSummaryItem,
  PreviewTakeoverResult,
  TakeoverDimension,
  TargetInspection,
  TargetStatus,
} from "../../../shared/types"; // 引入 T0/T02 共享目标与结构化预览差异契约类型
import { type AtomicFsOptions, readFileAnchor, sha256Buffer, writeFileAtomic } from "../atomic-fs"; // 引入原子写盘、锚点与哈希工具
import { buildUnifiedDiff } from "../diff"; // 改动原因：接入纯 TS 有界 LCS Unified Diff 引擎（03 §5.1）；影响范围：adapters/types.ts
import { isSensitiveConfigKey, type Redactor } from "../redactor"; // 引入统一脱敏器与敏感键名判定（修复 S03）
import { redactTomlPair } from "../toml-redactor"; // 改动原因：接入原生 TOML 双侧共享保格式脱敏引擎（03 §5.2）；影响范围：adapters/types.ts

// 改动原因：冻结 ClientAdapter 统一接口与 6 适配器共用纯工具（只读 JSON 加载、六态聚合、有效指纹计算与脱敏差异生成）；业务背景：统一 6 目标语义并消除重复样板（03 §2.5/§4.2.1）；影响范围：server/core/adapters/、takeover-tx.ts、M4

export interface TakeoverWriteContext { // 预览与落盘接管共享的上下文参数
  activePort: number; // 当前 PCC 本地数据面活跃监听端口
  gatewayToken: string; // 当前本地网关 Bearer Token（仅用于原生兼容字段落盘）
  gatewayTokenEpoch: number; // 当前本地网关 Token 纪元
  useEnvRef: boolean; // 当前环境是否已配置 PASEO_CC_GATEWAY_TOKEN（决定优先原生 env 引用或局部 Token fallback）
  envVarName: string; // 原生 env 变量名（PASEO_CC_GATEWAY_TOKEN）
  redactor: Redactor; // 脱敏器（用于脱敏预览 Diff 与错误提示）
  opId?: string; // 事务操作 ID（用于故障注入与观测追踪）
  fsOptions: AtomicFsOptions; // 原子写、沙箱守卫与故障注入配置
}

export interface EffectiveProbeDescriptor { // 目标实际配置解析出的退场/连通性探测描述符（服务 S04 与 S12）
  dimension: TakeoverDimension; // 探测所属维度（providers 或 mcp）
  endpointPath: string; // 目标应访问的本地网关路径（如 /v1/models 或 /mcp/<target>）
  method: "GET" | "POST"; // 探测 HTTP 方法
  body?: string; // 可选 JSON-RPC 请求体（MCP initialize/ping 探测使用）
  token: string; // 按目标真实解析规则提取出的实际 Bearer Token（空串表示缺失）
  source: "env" | "inline" | "none"; // 凭据来源（环境变量引用、静态内联或无）
  envVar?: string; // 若为 env 来源，记录引用的环境变量名
  reason?: string; // 若无法解析出有效端点或凭据，说明阻断原因
}

export interface ClientAdapter { // 6 个受管客户端适配器统一契约（03 §4.2.1）
  readonly targetId: ManagedTargetId; // 受管目标 ID
  readonly displayName: string; // 面向 UI 展示名称
  readonly applicableDimensions: readonly TakeoverDimension[]; // 该目标适用接管维度（agy:["mcp"], paseo:["providers"], 其余双维）
  getManagedFiles(dimensions?: readonly TakeoverDimension[]): string[]; // 返回指定维度（或全部）涉及的目标配置文件绝对路径列表
  inspect(activePort: number, gatewayTokenEpoch: number): Promise<TargetInspection>; // 只读探测六态、有效配置指纹与 Magpie 引用（零写盘）
  previewTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<PreviewTakeoverResult>; // 只读生成预期文件锚点与脱敏 Diff（零写盘）
  applyTakeover(dims: TakeoverDimension[], ctx: TakeoverWriteContext): Promise<void>; // 按最小有效写入集逐文件原子落盘
  verifyEffectiveConfig(
    dims: TakeoverDimension[],
    activePort: number,
    gatewayToken?: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }>; // 写盘后强语义读回校验（语法合法 + 有效生效点指向 activePort + 凭据解析匹配 + 无活动 3425 残留）
  resolveEffectiveProbes?(activePort: number): Promise<EffectiveProbeDescriptor[]>; // 按目标真实磁盘配置与环境变量解析退场探测端点与凭据（修复 S12）
}

export function resolveTokenFromConfigValue( // 按各客户端真实语法（${VAR} / {env:VAR} / Bearer / 静态明文）解析实际生效 Token（修复 S04 与 S12）
  rawValue: string | undefined,
  env: NodeJS.ProcessEnv,
): { token: string; source: "env" | "inline"; envVar?: string } | null {
  if (typeof rawValue !== "string") return null; // 非字符串值视为无凭据
  const trimmed = rawValue.trim(); // 去除首尾空白
  if (!trimmed) return null; // 空串视为无凭据
  const withoutBearer = /^Bearer\s+/i.test(trimmed) ? trimmed.replace(/^Bearer\s+/i, "").trim() : trimmed; // 剥离可选 Bearer 前缀
  if (!withoutBearer) return null; // 仅有 Bearer 前缀无令牌体视为无效
  const dollarMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(withoutBearer); // 匹配 Claude/Pi 风格 ${VAR} 占位符
  if (dollarMatch?.[1]) { // 按真实环境解析 ${VAR}
    const envVar = dollarMatch[1]; // 提取环境变量名
    return { token: env[envVar]?.trim() ?? "", source: "env", envVar }; // 返回当前环境解析值（缺失为空串）
  }
  const braceEnvMatch = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(withoutBearer); // 匹配 OpenCode 风格 {env:VAR} 占位符
  if (braceEnvMatch?.[1]) { // 按真实环境解析 {env:VAR}
    const envVar = braceEnvMatch[1]; // 提取环境变量名
    return { token: env[envVar]?.trim() ?? "", source: "env", envVar }; // 返回当前环境解析值（缺失为空串）
  }
  return { token: withoutBearer, source: "inline" }; // 非占位符视为静态内联 Token
}

export type JsonReadResult =
  | { kind: "missing"; rawText: null; data: null } // 文件不存在
  | { kind: "ok"; rawText: string; data: Record<string, unknown> } // 合法 JSON 对象
  | { kind: "parse_error"; rawText: string; message: string }; // 语法损坏或非顶层对象

export async function readJsonObjectSafe(filePath: string): Promise<JsonReadResult> { // 只读解析 JSON 对象文件（零写盘）
  let rawText: string; // 原始文件文本
  try {
    rawText = await fs.readFile(filePath, "utf8"); // 读取 UTF-8 文本
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") { // 缺失返回 missing
      return { kind: "missing", rawText: null, data: null };
    }
    return { kind: "parse_error", rawText: "", message: (err as Error)?.message ?? String(err) }; // 其他读取错误视作解析阻断
  }
  try {
    const parsed = JSON.parse(rawText) as unknown; // 解析 JSON
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { // 顶层必须为对象
      return { kind: "parse_error", rawText, message: "配置文件顶层必须为 JSON 对象" };
    }
    return { kind: "ok", rawText, data: parsed as Record<string, unknown> }; // 返回解析成功对象
  } catch (err) {
    return { kind: "parse_error", rawText, message: (err as Error)?.message ?? "JSON 语法错误" }; // 捕获语法损坏
  }
}

export function clonePlainObject(input: Record<string, unknown> | null): Record<string, unknown> { // 深拷贝普通 JSON 对象防止原对象污染
  if (!input) return {}; // 缺失时返回空对象用于 Missing 显式新建
  return structuredClone(input); // 返回完整深拷贝
}

export function aggregateTargetStatus(params: {
  applicableDimensions: readonly TakeoverDimension[]; // 当前目标适用维度
  dimensionStatuses: Record<TakeoverDimension, DimensionStatus>; // 逐维度状态
  files: readonly FileVersionAnchor[]; // 受管文件存在性清单
  parseErrorCount: number; // 语法错误数
  magpieRefs: readonly MagpieReference[]; // 活动 Magpie 引用数
}): TargetStatus { // 按统一规则聚合六态状态（Unmanaged / Magpie-Managed / TakenOver / Drifted / ParseError / Missing）
  if (params.parseErrorCount > 0) return "ParseError"; // 任意文件解析失败即 ParseError
  if (params.files.every((f) => !f.existed)) return "Missing"; // 全部文件不存在即 Missing

  const applicable = params.applicableDimensions.map((dim) => params.dimensionStatuses[dim]); // 取出适用维度状态列表
  if (applicable.length > 0 && applicable.every((s) => s === "taken_over")) {
    return "TakenOver"; // 全部适用维度有效生效指向当前端口即 TakenOver
  }
  if (applicable.includes("drifted")) {
    return "Drifted"; // 任一适用维度偏离（如指向旧端口、半接管或仅追加定义未切指针）即 Drifted
  }
  if (applicable.includes("taken_over")) {
    return "Drifted"; // 多维目标中仅部分维度已接管而另一适用维度未接管亦视为 Drifted
  }
  if (applicable.includes("magpie_managed") || params.magpieRefs.length > 0) {
    return "Magpie-Managed"; // 存在活动 Magpie 3425 或 magpie/* 引用即 Magpie-Managed
  }
  return "Unmanaged"; // 其余合法配置为 Unmanaged
}

export function computeEffectiveFingerprint(params: {
  targetId: ManagedTargetId; // 目标 ID
  activePort: number; // 当前活跃端口
  gatewayTokenEpoch: number; // 当前 Token 纪元
  files: readonly FileVersionAnchor[]; // 当前文件锚点列表
  dimensionStatuses: Record<TakeoverDimension, DimensionStatus>; // 当前维度语义态
}): string { // 计算绑定文件字节、端口、Token 纪元与有效语义的 SHA-256 指纹（支撑 M4 退场自检失效）
  const canonical = JSON.stringify({
    targetId: params.targetId,
    activePort: params.activePort,
    gatewayTokenEpoch: params.gatewayTokenEpoch,
    files: params.files.map((f) => ({ path: f.path, existed: f.existed, sha256: f.sha256 })),
    dimensionStatuses: params.dimensionStatuses,
  }); // 序列化规范视图
  return sha256Buffer(canonical); // 返回稳定 SHA-256 指纹
}

interface SanitizedPreviewSide { // 单侧结构化脱敏结果（用于 JSON / KV 分支）
  kind: "empty" | "json" | "kv" | "unknown"; // 识别出的配置格式类型
  text: string; // 已完成结构化脱敏的规范文本（unknown 时为空串）
  byteLength: number; // 原文本字节数（用于未知格式保守摘要）
  structuredData?: unknown; // 已脱敏结构化对象（用于生成 summaryItems）
}

const MAX_SUMMARY_ITEMS = 64; // 结构化预览摘要条数上限，避免超大文件膨胀 RPC 响应

function formatSummaryPreviewValue(value: unknown, redactor: Redactor): string { // 格式化脱敏后的单值摘要文本（有界截断）
  if (typeof value === "string") {
    const safe = redactor.redactString(value);
    return safe.length > 80 ? `${safe.slice(0, 77)}...` : safe;
  }
  const serialized = redactor.redactString(JSON.stringify(value) ?? "null");
  return serialized.length > 80 ? `${serialized.slice(0, 77)}...` : serialized;
}

function collectStructuredSummaryItems(
  beforeVal: unknown,
  afterVal: unknown,
  redactor: Redactor,
  prefix = "",
  out: PreviewSummaryItem[] = [],
): PreviewSummaryItem[] { // 基于两侧已脱敏对象递归生成精确变更路径摘要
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
        out.push({
          kind: "add",
          path: redactor.redactString(nextPath),
          afterPreview: formatSummaryPreviewValue(afterVal[key], redactor),
        });
      } else if (hasBefore && !hasAfter) {
        out.push({
          kind: "remove",
          path: redactor.redactString(nextPath),
          beforePreview: formatSummaryPreviewValue(beforeVal[key], redactor),
        });
      } else {
        collectStructuredSummaryItems(beforeVal[key], afterVal[key], redactor, nextPath, out);
      }
    }
    return out;
  }

  if (beforeVal === null || beforeVal === undefined) {
    out.push({
      kind: "add",
      path: redactor.redactString(prefix || "$"),
      afterPreview: formatSummaryPreviewValue(afterVal, redactor),
    });
    return out;
  }
  if (afterVal === null || afterVal === undefined) {
    out.push({
      kind: "remove",
      path: redactor.redactString(prefix || "$"),
      beforePreview: formatSummaryPreviewValue(beforeVal, redactor),
    });
    return out;
  }

  const beforeStr = formatSummaryPreviewValue(beforeVal, redactor);
  const afterStr = formatSummaryPreviewValue(afterVal, redactor);
  if (beforeStr !== afterStr || JSON.stringify(beforeVal) !== JSON.stringify(afterVal)) {
    out.push({
      kind: "update",
      path: redactor.redactString(prefix || "$"),
      beforePreview: beforeStr,
      afterPreview: afterStr,
    });
  }
  return out;
}

function sanitizeKvConfigForPreview(
  rawText: string,
  redactor: Redactor,
): { text: string; kvMap: Record<string, string> } | null { // 尝试按严格 KEY=VALUE 格式解析并脱敏敏感键（修复 S03）
  const lines = rawText.split(/\r?\n/); // 按行切分文本
  let kvCount = 0; // 统计有效 KV 行数量
  const out: string[] = []; // 收集脱敏后的 KV 行
  const kvMap: Record<string, string> = {}; // 同步构建脱敏 KV 字典用于生成 summaryItems
  for (const line of lines) { // 逐行校验与脱敏
    const trimmed = line.trim(); // 去除首尾空白
    if (trimmed.length === 0 || trimmed.startsWith("#")) { // 保留空行与注释行（注释亦经 redactString 兜底）
      out.push(redactor.redactString(line)); // 脱敏注释内可能残留的已知凭据
      continue;
    }
    const m = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)(\s*=\s*)(.*)$/.exec(line); // 严格匹配 KEY=VALUE 语法
    if (!m) return null; // 任一非注释行不符 KV 语法则拒绝作为 KV 解析
    kvCount += 1; // 累加合法 KV 行
    const prefix = m[1] ?? ""; // 保留前导缩进或 export 前缀
    const key = m[2]!; // 提取键名
    const eq = m[3]!; // 保留等号格式
    const rawVal = m[4] ?? ""; // 提取原始值
    const maskedVal = isSensitiveConfigKey(key) ? "****" : redactor.redactString(rawVal); // 敏感键直接全掩码
    kvMap[key] = maskedVal; // 记录脱敏后的 KV 键值
    out.push(`${prefix}${key}${eq}${maskedVal}`); // 组装安全 KV 行
  }
  return kvCount > 0 ? { text: out.join("\n"), kvMap } : null; // 至少存在一条有效 KV 才判定为 KV 格式
}

function sanitizeJsonOrKvSide(
  rawText: string | null,
  redactor: Redactor,
  options: { allowKv: boolean; allowJson: boolean },
): SanitizedPreviewSide { // 按显式格式约束对 JSON 或 KV 单侧执行结构化脱敏（绝不对 .toml 回落 KV）
  if (rawText === null) { // 文件原本不存在视为空文本
    return { kind: "empty", text: "", byteLength: 0, structuredData: null }; // 返回空态
  }
  const byteLength = Buffer.byteLength(rawText, "utf8"); // 统计原文字节长度
  if (rawText.trim().length === 0) { // 空文件安全返回空串
    return { kind: "empty", text: "", byteLength, structuredData: null }; // 返回空态
  }
  if (options.allowJson) {
    try {
      const parsedJson = JSON.parse(rawText) as unknown; // 优先按 JSON 结构解析
      if (parsedJson && typeof parsedJson === "object") { // JSON 对象或数组走结构化全量脱敏
        const redactedObj = redactor.redactStructuredConfig(parsedJson); // 按键名、headers、env 容器脱敏所有敏感值
        return {
          kind: "json",
          text: JSON.stringify(redactedObj, null, 2),
          byteLength,
          structuredData: redactedObj,
        };
      }
    } catch {
      // 非 JSON 按扩展名边界决定是否允许尝试 KV
    }
  }
  if (options.allowKv) {
    const sanitizedKv = sanitizeKvConfigForPreview(rawText, redactor); // 尝试按 KEY=VALUE 脱敏
    if (sanitizedKv !== null) { // 命中 KV 格式返回脱敏文本
      return {
        kind: "kv",
        text: sanitizedKv.text,
        byteLength,
        structuredData: sanitizedKv.kvMap,
      };
    }
  }
  return { kind: "unknown", text: "", byteLength }; // 无法解析的未知格式严禁回显原文本
}

function buildSafeSummaryFallback(params: {
  path: string;
  existed: boolean;
  willCreate: boolean;
  beforeText: string | null;
  afterText: string;
  dimension?: TakeoverDimension;
  truncated?: boolean;
  addedLines?: number;
  removedLines?: number;
  customSummary?: string;
}): PreviewFileDiff { // 统一构造安全摘要降级 DTO（省略 beforeRedacted/afterRedacted/hunks/summaryItems）
  const beforeBytes = params.beforeText === null ? 0 : Buffer.byteLength(params.beforeText, "utf8");
  const afterBytes = Buffer.byteLength(params.afterText, "utf8");
  const action = params.beforeText === null ? "create" : "update";
  return {
    path: params.path,
    existed: params.existed,
    willCreate: params.willCreate,
    redactedDiff:
      params.customSummary ??
      `[已脱敏预览摘要] 未知配置格式（操作=${action}，变更前=${beforeBytes}B，变更后=${afterBytes}B；已省略原文防止未登记凭据泄露）`,
    dimension: params.dimension,
    format: "unknown",
    diffMode: "safe_summary",
    hasChanges: params.beforeText !== params.afterText,
    addedLines: params.addedLines,
    removedLines: params.removedLines,
    truncated: params.truncated ?? false,
  };
}

export interface BuildPreviewFileDiffParams { // 结构化预览差异构建入参
  path: string; // 目标文件绝对路径
  existed: boolean; // 当前文件是否存在
  willCreate: boolean; // 本次接管是否新建
  beforeText: string | null; // 变更前原文
  afterText: string; // 变更后原文
  redactor: Redactor; // 共享脱敏器
  dimension?: TakeoverDimension; // 所属接管维度
  contextLines?: number; // Diff 上下文行数（默认 3）
}

/**
 * 统一预览差异构建入口（03 §5.1 / §5.2 / CONTRACT-005）：
 * 串联 TOML 保格式脱敏 / JSON / KV 脱敏、有界 LCS Unified Diff 与结构化变更摘要生成。
 */
export function buildPreviewFileDiff(params: BuildPreviewFileDiffParams): PreviewFileDiff { // 构建完整 PreviewFileDiff DTO
  const lowerPath = params.path.toLowerCase();
  const isExplicitToml = lowerPath.endsWith(".toml");
  const isExplicitJson = lowerPath.endsWith(".json") || lowerPath.endsWith(".jsonc");

  // 1) 双方均为空文件（含 null -> ""）直接返回 empty 分支并省略双方全文
  if ((params.beforeText === null || params.beforeText.trim().length === 0) && params.afterText.trim().length === 0) {
    return {
      path: params.path,
      existed: params.existed,
      willCreate: params.willCreate,
      redactedDiff: "(无文本变化)",
      dimension: params.dimension,
      format: isExplicitToml ? "toml" : isExplicitJson ? "json" : "unknown",
      diffMode: "empty",
      hasChanges: false,
      addedLines: 0,
      removedLines: 0,
      redactedCount: 0,
      truncated: false,
      hunks: [],
      summaryItems: [],
    };
  }

  // 2) 显式 TOML 路径严格只走原生 TOML 双侧共享脱敏（绝不回落 KV）
  if (isExplicitToml) {
    const tomlRes = redactTomlPair(params.beforeText, params.afterText, params.redactor);
    if (!tomlRes.safe) {
      return buildSafeSummaryFallback(params);
    }
    const diffRes = buildUnifiedDiff(tomlRes.beforeRedacted, tomlRes.afterRedacted, {
      contextLines: params.contextLines,
    });
    if (diffRes.diffMode === "empty") {
      return {
        path: params.path,
        existed: params.existed,
        willCreate: params.willCreate,
        redactedDiff: diffRes.redactedDiff,
        dimension: params.dimension,
        format: "toml",
        diffMode: "empty",
        hasChanges: false,
        addedLines: 0,
        removedLines: 0,
        redactedCount: tomlRes.redactedCount,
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
        redactedDiff: tomlRes.sharedRedactor.redactString(diffRes.redactedDiff),
        dimension: params.dimension,
        format: "toml",
        diffMode: "safe_summary",
        hasChanges: true,
        addedLines: diffRes.addedLines,
        removedLines: diffRes.removedLines,
        redactedCount: tomlRes.redactedCount,
        truncated: diffRes.truncated,
      };
    }

    const safeBeforeObj = tomlRes.beforeData ? tomlRes.sharedRedactor.redactStructuredConfig(tomlRes.beforeData) : null;
    const safeAfterObj = tomlRes.afterData ? tomlRes.sharedRedactor.redactStructuredConfig(tomlRes.afterData) : null;
    const summaryItems = collectStructuredSummaryItems(safeBeforeObj, safeAfterObj, tomlRes.sharedRedactor);
    return {
      path: params.path,
      existed: params.existed,
      willCreate: params.willCreate,
      redactedDiff: tomlRes.sharedRedactor.redactString(diffRes.redactedDiff),
      dimension: params.dimension,
      format: "toml",
      diffMode: "unified",
      hasChanges: true,
      addedLines: diffRes.addedLines,
      removedLines: diffRes.removedLines,
      redactedCount: tomlRes.redactedCount,
      truncated: false,
      hunks: diffRes.hunks,
      beforeRedacted: tomlRes.beforeRedacted,
      afterRedacted: tomlRes.afterRedacted,
      summaryItems,
    };
  }

  // 3) 显式 JSON 或无扩展名时先按 JSON/KV 规则解析；若无扩展名且均失败，再谨慎尝试原生 TOML
  const beforeSide = sanitizeJsonOrKvSide(params.beforeText, params.redactor, {
    allowJson: true,
    allowKv: !isExplicitJson,
  });
  const afterSide = sanitizeJsonOrKvSide(params.afterText, params.redactor, {
    allowJson: true,
    allowKv: !isExplicitJson,
  });

  if ((beforeSide.kind === "unknown" || afterSide.kind === "unknown") && !isExplicitJson) {
    // 兼容无路径调用 buildRedactedDiff 传入合法 TOML 文本的场景
    const tryToml = redactTomlPair(params.beforeText, params.afterText, params.redactor);
    if (tryToml.safe && tryToml.format === "toml") {
      return buildPreviewFileDiff({ ...params, path: `${params.path}.toml` });
    }
  }

  if (beforeSide.kind === "unknown" || afterSide.kind === "unknown") {
    return buildSafeSummaryFallback(params); // 任一侧为未知不可解析格式时降级安全摘要
  }

  const format: "json" | "kv" | "unknown" =
    beforeSide.kind === "json" || afterSide.kind === "json"
      ? "json"
      : beforeSide.kind === "kv" || afterSide.kind === "kv"
        ? "kv"
        : "unknown";

  const diffRes = buildUnifiedDiff(beforeSide.text, afterSide.text, {
    contextLines: params.contextLines,
  });

  if (diffRes.diffMode === "empty") {
    return {
      path: params.path,
      existed: params.existed,
      willCreate: params.willCreate,
      redactedDiff: diffRes.redactedDiff,
      dimension: params.dimension,
      format,
      diffMode: "empty",
      hasChanges: false,
      addedLines: 0,
      removedLines: 0,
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
      format,
      diffMode: "safe_summary",
      hasChanges: true,
      addedLines: diffRes.addedLines,
      removedLines: diffRes.removedLines,
      truncated: diffRes.truncated,
    };
  }

  const summaryItems = collectStructuredSummaryItems(
    beforeSide.structuredData ?? null,
    afterSide.structuredData ?? null,
    params.redactor,
  );
  return {
    path: params.path,
    existed: params.existed,
    willCreate: params.willCreate,
    redactedDiff: params.redactor.redactString(diffRes.redactedDiff),
    dimension: params.dimension,
    format,
    diffMode: "unified",
    hasChanges: true,
    addedLines: diffRes.addedLines,
    removedLines: diffRes.removedLines,
    truncated: false,
    hunks: diffRes.hunks,
    beforeRedacted: params.redactor.redactString(beforeSide.text),
    afterRedacted: params.redactor.redactString(afterSide.text),
    summaryItems,
  };
}

export function buildRedactedDiff(
  beforeText: string | null,
  afterText: string,
  redactor: Redactor,
  options?: { filePath?: string; dimension?: TakeoverDimension; contextLines?: number },
): string { // 保持既有字符串签名向后兼容，内部委托 buildPreviewFileDiff 复用统一脱敏与有界 LCS 引擎
  return buildPreviewFileDiff({
    path: options?.filePath ?? "__inline_preview__",
    existed: beforeText !== null,
    willCreate: beforeText === null,
    beforeText,
    afterText,
    redactor,
    dimension: options?.dimension,
    contextLines: options?.contextLines,
  }).redactedDiff;
}

export async function collectAnchors(paths: readonly string[]): Promise<FileVersionAnchor[]> { // 批量只读采集目标文件版本锚点
  return Promise.all(paths.map((filePath) => readFileAnchor(filePath))); // 并行读取 SHA-256 与存在性
}

export async function writeManagedTargetFile(params: {
  targetId: ManagedTargetId; // 目标 ID
  filePath: string; // 目标文件绝对路径
  fileIndex: number; // 多文件事务中的 0-based 序号
  content: string; // 待写入完整 UTF-8 内容
  ctx: TakeoverWriteContext; // 写入上下文（含故障注入与沙箱守卫）
}): Promise<void> { // 统一触发 file_write 故障点并原子落盘目标配置文件
  await params.ctx.fsOptions.faults?.check({
    stage: "file_write",
    opId: params.ctx.opId,
    targetId: params.targetId,
    filePath: params.filePath,
    fileIndex: params.fileIndex,
  }); // 触发多文件第 K 个写入故障注入点（TC-003）
  await writeFileAtomic(params.filePath, params.content, {
    ...params.ctx.fsOptions,
    fileMode: 0o600,
    opId: params.ctx.opId,
  }); // 原子写盘并受沙箱根守卫保护
}
