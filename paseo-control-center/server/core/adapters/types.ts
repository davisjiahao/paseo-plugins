import fs from "node:fs/promises"; // 引入只读文件读取 API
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
import type { Redactor } from "../redactor"; // 引入统一脱敏器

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
  ): Promise<{ ok: true } | { ok: false; reason: string }>; // 写盘后强语义读回校验（语法合法 + 有效生效点指向 activePort + 无活动 3425 残留）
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

export function buildRedactedDiff(beforeText: string | null, afterText: string, redactor: Redactor): string { // 生成经 Redactor 脱敏的简明变更 Diff 文本
  const beforeLines = beforeText === null ? [] : beforeText.split("\n"); // 拆分旧文本行
  const afterLines = afterText.split("\n"); // 拆分新文本行
  const diffLines: string[] = []; // 收集差异片段
  const maxLen = Math.max(beforeLines.length, afterLines.length); // 扫描最大行号
  for (let i = 0; i < maxLen; i += 1) { // 逐行输出增删变化
    const b = beforeLines[i];
    const a = afterLines[i];
    if (b === a) continue; // 相同行跳过保持预览紧凑
    if (b !== undefined) diffLines.push(`- ${b}`); // 输出旧行
    if (a !== undefined) diffLines.push(`+ ${a}`); // 输出新行
  }
  const raw = diffLines.length > 0 ? diffLines.join("\n") : "(无文本变化)"; // 汇总差异文本
  return redactor.redactString(raw); // 强制全量脱敏后返回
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
