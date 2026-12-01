import fs from "node:fs/promises"; // 引入只读文件读取 API
import { parse as parseToml } from "smol-toml"; // 引入 smol-toml 用于在预览 Diff 前对 TOML 做结构化脱敏（修复 S03）
import type {
  DimensionStatus,
  FileVersionAnchor,
  MagpieReference,
  ManagedTargetId,
  PreviewTakeoverResult,
  TakeoverDimension,
  TargetInspection,
  TargetStatus,
} from "../../../shared/types"; // 引入 T0 共享目标与预览契约类型
import { type AtomicFsOptions, readFileAnchor, sha256Buffer, writeFileAtomic } from "../atomic-fs"; // 引入原子写盘、锚点与哈希工具
import { isSensitiveConfigKey, type Redactor } from "../redactor"; // 引入统一脱敏器与敏感键名判定（修复 S03）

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

interface SanitizedPreviewText { // 预览前结构化脱敏结果（修复 S03）
  kind: "empty" | "json" | "toml" | "kv" | "unknown"; // 识别出的配置格式类型
  text: string; // 已完成结构化脱敏的规范文本（unknown 时为空串）
  byteLength: number; // 原文本字节数（用于未知格式保守摘要）
}

function sanitizeKvConfigForPreview(rawText: string, redactor: Redactor): string | null { // 尝试按严格 KEY=VALUE 格式解析并脱敏敏感键（修复 S03）
  const lines = rawText.split(/\r?\n/); // 按行切分文本
  let kvCount = 0; // 统计有效 KV 行数量
  const out: string[] = []; // 收集脱敏后的 KV 行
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
    out.push(`${prefix}${key}${eq}${maskedVal}`); // 组装安全 KV 行
  }
  return kvCount > 0 ? out.join("\n") : null; // 至少存在一条有效 KV 才判定为 KV 格式
}

function sanitizeConfigTextForPreview(rawText: string | null, redactor: Redactor): SanitizedPreviewText { // 生成 Diff 前先对 JSON/TOML/KV 两侧做结构化脱敏（修复 S03）
  if (rawText === null) { // 文件原本不存在视为空文本
    return { kind: "empty", text: "", byteLength: 0 }; // 返回空态
  }
  const byteLength = Buffer.byteLength(rawText, "utf8"); // 统计原文字节长度
  if (rawText.trim().length === 0) { // 空文件安全返回空串
    return { kind: "empty", text: "", byteLength }; // 返回空态
  }
  try {
    const parsedJson = JSON.parse(rawText) as unknown; // 优先按 JSON 结构解析
    if (parsedJson && typeof parsedJson === "object") { // JSON 对象或数组走结构化全量脱敏
      const redactedObj = redactor.redactStructuredConfig(parsedJson); // 按键名、headers、env 容器脱敏所有敏感值
      return { kind: "json", text: JSON.stringify(redactedObj, null, 2), byteLength }; // 输出脱敏后的规范 JSON
    }
  } catch {
    // 非 JSON 继续尝试 TOML 解析
  }
  try {
    const parsedToml = parseToml(rawText) as Record<string, unknown>; // 尝试按 TOML 结构解析（覆盖 Codex config.toml）
    const redactedToml = redactor.redactStructuredConfig(parsedToml); // 对 TOML 全部表、http_headers 与 env 做结构化脱敏
    return { kind: "toml", text: JSON.stringify(redactedToml, null, 2), byteLength }; // 输出脱敏后的结构视图用于安全 Diff
  } catch {
    // 非 TOML 继续尝试严格 KV 解析
  }
  const sanitizedKv = sanitizeKvConfigForPreview(rawText, redactor); // 尝试按 KEY=VALUE 脱敏
  if (sanitizedKv !== null) { // 命中 KV 格式返回脱敏文本
    return { kind: "kv", text: sanitizedKv, byteLength }; // 返回安全 KV 文本
  }
  return { kind: "unknown", text: "", byteLength }; // 无法解析的未知格式严禁回显原文本（修复 S03）
}

export function buildRedactedDiff(beforeText: string | null, afterText: string, redactor: Redactor): string { // 先结构化脱敏再生成 Diff，未知格式仅输出操作摘要（修复 S03）
  const beforeSanitized = sanitizeConfigTextForPreview(beforeText, redactor); // 预脱敏变更前文本
  const afterSanitized = sanitizeConfigTextForPreview(afterText, redactor); // 预脱敏变更后文本
  if (beforeSanitized.kind === "unknown" || afterSanitized.kind === "unknown") { // 任一侧为未知不可解析格式时保守仅返回摘要
    const action = beforeText === null ? "create" : "update"; // 标识新建或更新操作
    return `[已脱敏预览摘要] 未知配置格式（操作=${action}，变更前=${beforeSanitized.byteLength}B，变更后=${afterSanitized.byteLength}B；已省略原文防止未登记凭据泄露）`; // 零原文回显摘要
  }
  const beforeLines = beforeSanitized.kind === "empty" ? [] : beforeSanitized.text.split("\n"); // 拆分已脱敏旧文本行
  const afterLines = afterSanitized.kind === "empty" ? [] : afterSanitized.text.split("\n"); // 拆分已脱敏新文本行
  const diffLines: string[] = []; // 收集差异片段
  const maxLen = Math.max(beforeLines.length, afterLines.length); // 扫描最大行号
  for (let i = 0; i < maxLen; i += 1) { // 逐行输出脱敏后结构的增删变化
    const b = beforeLines[i];
    const a = afterLines[i];
    if (b === a) continue; // 相同行跳过保持预览紧凑
    if (b !== undefined) diffLines.push(`- ${b}`); // 输出已脱敏旧行
    if (a !== undefined) diffLines.push(`+ ${a}`); // 输出已脱敏新行
  }
  const raw = diffLines.length > 0 ? diffLines.join("\n") : "(无文本变化)"; // 汇总差异文本
  return redactor.redactString(raw); // 最终再经 Redactor 兜底清洗后返回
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
