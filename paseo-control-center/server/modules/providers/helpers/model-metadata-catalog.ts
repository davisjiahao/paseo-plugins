import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type ProviderModelCapabilities,
  type ProviderModelMetadata,
  type ProviderModelModality,
  type ProviderModelReasoningEffort,
  ProviderModelReasoningEffortSchema,
} from "../../../../shared/rpc";
import { normalizeModalities, normalizeReasoningEfforts } from "./model-discovery";

// 改动原因：新增只读 Magpie 模型元数据目录与去后缀/前缀别名补全纯模块；业务背景：弥补上游 /v1/models 缺失 reasoningEfforts 与内部 -internal/-nexus 别名缺上下文或全 7 档兜底问题；影响范围：server/modules/providers/rpc.ts

export const ALL_REASONING_EFFORTS: readonly ProviderModelReasoningEffort[] =
  ProviderModelReasoningEffortSchema.options;
const ALL_REASONING_EFFORTS_SET = new Set<string>(ALL_REASONING_EFFORTS);

const INTERNAL_SUFFIX_PATTERNS: readonly RegExp[] = [
  /-internal$/i,
  /-nexus$/i,
  /-highspeed$/i,
  /-preview$/i,
  /:free$/i,
  /:batch$/i,
  /@\d+k$/i,
];

const VENDOR_PREFIXES: readonly string[] = [
  "moonshotai-",
  "moonshot-",
  "anthropic-",
  "deepseek-",
  "openai-",
  "google-",
  "zhipu-",
  "z-ai-",
  "zai-",
  "kimi-",
];

export interface CatalogModelEntry {
  readonly id: string;
  readonly providerId?: string;
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly reasoningEfforts?: readonly ProviderModelReasoningEffort[];
  readonly imageInput?: boolean;
  readonly inputModalities?: readonly ProviderModelModality[];
  readonly isFallbackEfforts: boolean;
  readonly isFallbackPlaceholder: boolean;
}

export interface MagpieModelCatalog {
  readonly filePath: string;
  readonly loaded: boolean;
  readonly exact: ReadonlyMap<string, CatalogModelEntry>;
  readonly stripped: ReadonlyMap<string, CatalogModelEntry>;
}

export interface CatalogLoadOptions {
  readonly homeDir?: string;
  readonly catalogPath?: string;
}

export interface ResolvedCatalogMatch {
  readonly entry: CatalogModelEntry;
  readonly matchKind: "catalog" | "alias";
}

export interface EnrichAccountModelMetadataParams extends CatalogLoadOptions {
  readonly models: readonly string[];
  readonly modelMetadata?: readonly ProviderModelMetadata[];
  readonly catalog?: MagpieModelCatalog;
  readonly isUnsafeText?: (text: string) => boolean;
}

interface CacheSlot {
  readonly mtimeMs: number;
  readonly size: number;
  readonly catalog: MagpieModelCatalog;
}

const CATALOG_CACHE = new Map<string, CacheSlot>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toPositiveSafeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function toNonEmptyTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 解析本机 Magpie 模型能力缓存文件路径（延迟获取 homeDir，避免模块顶层固化） */
export function resolveMagpieCatalogPath(homeDir?: string): string {
  const baseHome = homeDir && homeDir.trim().length > 0 ? homeDir.trim() : os.homedir();
  return path.join(path.resolve(baseHome), ".cache", "magpie", "providers-state.json");
}

/** 构造空目录结果（用于缓存缺失、无权限或 JSON 损坏时的安全零抛错降级） */
function createEmptyCatalog(filePath: string): MagpieModelCatalog {
  return {
    filePath,
    loaded: false,
    exact: new Map<string, CatalogModelEntry>(),
    stripped: new Map<string, CatalogModelEntry>(),
  };
}

/** 清空内存目录缓存（仅供测试验证缓存刷新或隔离使用） */
export function clearMagpieModelCatalogCache(): void {
  CATALOG_CACHE.clear();
}

/** 判定思考强度档位列表是否恰好为 Magpie 未识别模型时写入的全 7 档兜底集合 */
export function isFallbackAllEfforts(efforts: readonly string[] | undefined): boolean {
  if (!Array.isArray(efforts) || efforts.length === 0) return false;
  const normalized = new Set<string>();
  for (const item of efforts) {
    if (typeof item !== "string") return false;
    const lower = item.trim().toLowerCase();
    if (!ALL_REASONING_EFFORTS_SET.has(lower)) return false;
    normalized.add(lower);
  }
  return normalized.size === ALL_REASONING_EFFORTS.length;
}

/** 评估目录条目完整度：非 7 档兜底且有 context/output 的条目严格优先 */
function scoreCatalogEntry(entry: CatalogModelEntry): number {
  let score = 0;
  if (entry.reasoningEfforts && entry.reasoningEfforts.length > 0 && !entry.isFallbackEfforts) score += 100;
  if (entry.contextWindow !== undefined) score += 50;
  if (entry.maxOutputTokens !== undefined) score += 20;
  if (entry.displayName !== undefined) score += 4;
  if (entry.inputModalities && entry.inputModalities.length > 0) score += 2;
  if (entry.imageInput !== undefined) score += 1;
  return score;
}

function shouldReplaceEntry(existing: CatalogModelEntry | undefined, candidate: CatalogModelEntry): boolean {
  if (!existing) return true;
  const existingScore = scoreCatalogEntry(existing);
  const candidateScore = scoreCatalogEntry(candidate);
  if (candidateScore !== existingScore) return candidateScore > existingScore;
  const existingCtx = existing.contextWindow ?? 0;
  const candidateCtx = candidate.contextWindow ?? 0;
  if (candidateCtx !== existingCtx) return candidateCtx > existingCtx;
  return (candidate.maxOutputTokens ?? 0) > (existing.maxOutputTokens ?? 0);
}

function stripLeadingSlashPrefix(lowerModelId: string): string | undefined {
  if (lowerModelId.startsWith("~")) return undefined;
  if (lowerModelId.startsWith("models/")) {
    const rest = lowerModelId.slice("models/".length).trim();
    return rest.length > 0 ? rest : undefined;
  }
  const slashIdx = lowerModelId.indexOf("/");
  if (slashIdx <= 0) return undefined;
  const rest = lowerModelId.slice(slashIdx + 1).trim();
  return rest.length > 0 ? rest : undefined;
}

/** 解析单个 Magpie 模型记录，严格仅提取非敏感能力字段 */
function parseCatalogModelEntry(raw: unknown, providerId?: string): CatalogModelEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const id = toNonEmptyTrimmedString(raw.id);
  if (!id) return undefined;
  const contextWindow = toPositiveSafeInt(raw.context);
  const maxOutputTokens = toPositiveSafeInt(raw.output);
  const rawEfforts = Array.isArray(raw.efforts)
    ? raw.efforts.filter((v): v is string => typeof v === "string")
    : undefined;
  const reasoningEfforts = normalizeReasoningEfforts(raw.efforts);
  const isFallbackEfforts = isFallbackAllEfforts(rawEfforts);
  // Magpie 对不认识的内部别名写入无 context + 全 7 档兜底且 images=false，此处标记占位态避免误导
  const isFallbackPlaceholder = contextWindow === undefined && isFallbackEfforts;
  const displayName = toNonEmptyTrimmedString(raw.name);
  const inputModalities = normalizeModalities(raw.inputs);
  const imageInput = !isFallbackPlaceholder && typeof raw.images === "boolean" ? raw.images : undefined;

  return {
    id,
    ...(providerId ? { providerId } : {}),
    ...(!isFallbackPlaceholder && displayName ? { displayName } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    ...(imageInput !== undefined ? { imageInput } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    isFallbackEfforts,
    isFallbackPlaceholder,
  };
}

function buildCatalogFromJson(filePath: string, parsed: unknown): MagpieModelCatalog {
  if (!isRecord(parsed)) return createEmptyCatalog(filePath);
  const providersRoot = isRecord(parsed.providers) ? parsed.providers : undefined;
  const providerList = providersRoot && Array.isArray(providersRoot.providers) ? providersRoot.providers : undefined;
  if (!providerList) return createEmptyCatalog(filePath);

  const exact = new Map<string, CatalogModelEntry>();
  const stripped = new Map<string, CatalogModelEntry>();

  for (const rawProvider of providerList) {
    if (!isRecord(rawProvider) || !Array.isArray(rawProvider.models)) continue;
    const providerId = toNonEmptyTrimmedString(rawProvider.id);
    for (const rawModel of rawProvider.models) {
      const entry = parseCatalogModelEntry(rawModel, providerId);
      if (!entry) continue;
      const lowerId = entry.id.toLowerCase();
      if (shouldReplaceEntry(exact.get(lowerId), entry)) {
        exact.set(lowerId, entry);
      }
      const bareId = stripLeadingSlashPrefix(lowerId);
      if (bareId && shouldReplaceEntry(stripped.get(bareId), entry)) {
        stripped.set(bareId, entry);
      }
    }
  }

  return { filePath, loaded: true, exact, stripped };
}

/** 只读加载并按 mtimeMs+size 缓存 Magpie 跨 Provider 全量模型能力目录（零抛错、零写盘） */
export function loadMagpieModelCatalog(options: CatalogLoadOptions = {}): MagpieModelCatalog {
  const filePath = options.catalogPath
    ? path.resolve(options.catalogPath)
    : resolveMagpieCatalogPath(options.homeDir);

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    CATALOG_CACHE.delete(filePath);
    return createEmptyCatalog(filePath);
  }
  if (!stat.isFile()) {
    CATALOG_CACHE.delete(filePath);
    return createEmptyCatalog(filePath);
  }

  const cached = CATALOG_CACHE.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.catalog;
  }

  try {
    const rawText = fs.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(rawText);
    const catalog = buildCatalogFromJson(filePath, parsed);
    if (!catalog.loaded) {
      CATALOG_CACHE.delete(filePath);
      return catalog;
    }
    CATALOG_CACHE.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, catalog });
    return catalog;
  } catch {
    CATALOG_CACHE.delete(filePath);
    return createEmptyCatalog(filePath);
  }
}

function lookupRealEntry(catalog: MagpieModelCatalog, key: string): CatalogModelEntry | undefined {
  const exactHit = catalog.exact.get(key);
  if (exactHit && !exactHit.isFallbackPlaceholder) return exactHit;
  const strippedHit = catalog.stripped.get(key);
  if (strippedHit && !strippedHit.isFallbackPlaceholder) return strippedHit;
  return undefined;
}

function expandSuffixStrippedCandidates(seed: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  let current = seed;
  while (true) {
    let matchedSuffix = false;
    for (const pattern of INTERNAL_SUFFIX_PATTERNS) {
      const next = current.replace(pattern, "").trim();
      if (next.length > 0 && next !== current) {
        if (!seen.has(next)) {
          seen.add(next);
          results.push(next);
        }
        current = next;
        matchedSuffix = true;
        break;
      }
    }
    if (!matchedSuffix) break;
  }
  return results;
}

function expandVendorStrippedCandidates(candidates: readonly string[]): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    for (const prefix of VENDOR_PREFIXES) {
      if (!candidate.startsWith(prefix)) continue;
      const stem = candidate.slice(prefix.length).trim();
      // 避免剥离厂商前缀后仅剩过短残片导致跨系列误匹配
      if (stem.length >= 3 && !seen.has(stem)) {
        seen.add(stem);
        results.push(stem);
      }
    }
  }
  return results;
}

/** 按从严到宽的归一化候选链查找目录条目，跳过无 context 且全 7 档兜底的占位条目 */
export function resolveCatalogModel(
  catalog: MagpieModelCatalog,
  rawModelId: string,
): ResolvedCatalogMatch | undefined {
  const lowerRaw = rawModelId.trim().toLowerCase();
  if (!lowerRaw || !catalog.loaded) return undefined;

  // Gemini 原生发现会移除 models/，裸 ID 精确匹配失败后再查去前缀目录。
  const hit = lookupRealEntry(catalog, lowerRaw);
  if (hit) {
    return { entry: hit, matchKind: hit.id.toLowerCase() === lowerRaw ? "catalog" : "alias" };
  }

  // 2. 剥离 models/ 或 provider/ 前缀
  const baseSeeds: string[] = [lowerRaw];
  const slashStripped = stripLeadingSlashPrefix(lowerRaw);
  if (slashStripped && slashStripped !== lowerRaw) {
    const slashHit = lookupRealEntry(catalog, slashStripped);
    if (slashHit) {
      return { entry: slashHit, matchKind: "alias" };
    }
    baseSeeds.push(slashStripped);
  }

  // 3. 循环剥离常见内部/渠道后缀（-internal/-nexus/-highspeed/-preview/:free/:batch/@\d+k）
  const suffixCandidates: string[] = [];
  const seenSuffix = new Set<string>(baseSeeds);
  for (const seed of baseSeeds) {
    for (const candidate of expandSuffixStrippedCandidates(seed)) {
      if (seenSuffix.has(candidate)) continue;
      seenSuffix.add(candidate);
      suffixCandidates.push(candidate);
      const hit = lookupRealEntry(catalog, candidate);
      if (hit) {
        return { entry: hit, matchKind: "alias" };
      }
    }
  }

  // 4. 剥离常见厂商前缀后再匹配（如 kimi-k3.1-pro -> k3.1-pro）
  for (const vendorCandidate of expandVendorStrippedCandidates([...baseSeeds, ...suffixCandidates])) {
    const hit = lookupRealEntry(catalog, vendorCandidate);
    if (hit) {
      return { entry: hit, matchKind: "alias" };
    }
  }

  return undefined;
}

function cloneCapabilities(caps: ProviderModelCapabilities | undefined): ProviderModelCapabilities {
  if (!caps) return {};
  return {
    ...(caps.imageInput !== undefined ? { imageInput: caps.imageInput } : {}),
    ...(caps.reasoning !== undefined ? { reasoning: caps.reasoning } : {}),
    ...(caps.toolCalling !== undefined ? { toolCalling: caps.toolCalling } : {}),
    ...(caps.inputModalities !== undefined ? { inputModalities: [...caps.inputModalities] } : {}),
    ...(caps.outputModalities !== undefined ? { outputModalities: [...caps.outputModalities] } : {}),
    ...(caps.reasoningEfforts !== undefined ? { reasoningEfforts: [...caps.reasoningEfforts] } : {}),
  };
}

function cloneMetadata(entry: ProviderModelMetadata): ProviderModelMetadata {
  const cloned: ProviderModelMetadata = { id: entry.id };
  if (entry.displayName !== undefined) cloned.displayName = entry.displayName;
  if (entry.contextWindow !== undefined) cloned.contextWindow = entry.contextWindow;
  if (entry.maxInputTokens !== undefined) cloned.maxInputTokens = entry.maxInputTokens;
  if (entry.maxOutputTokens !== undefined) cloned.maxOutputTokens = entry.maxOutputTokens;
  if (entry.capabilities !== undefined) {
    const caps = cloneCapabilities(entry.capabilities);
    if (Object.keys(caps).length > 0) cloned.capabilities = caps;
  }
  if (entry.metadataSource !== undefined) cloned.metadataSource = entry.metadataSource;
  if (entry.resolvedFromModelId !== undefined) cloned.resolvedFromModelId = entry.resolvedFromModelId;
  return cloned;
}

/** 对账号 models 全集做纯只读元数据补全与兜底纠偏（不修改入参对象、不写盘、不覆盖显式值） */
export function enrichAccountModelMetadata(
  params: EnrichAccountModelMetadataParams,
): ProviderModelMetadata[] {
  const catalog = params.catalog ?? loadMagpieModelCatalog(params);
  const explicitById = new Map<string, ProviderModelMetadata>();
  const orderedIds: string[] = [];
  const seenIds = new Set<string>();

  for (const rawMeta of params.modelMetadata ?? []) {
    const trimmedId = rawMeta.id.trim();
    if (!trimmedId) continue;
    explicitById.set(trimmedId, rawMeta);
  }

  for (const rawId of params.models) {
    const trimmedId = rawId.trim();
    if (!trimmedId || seenIds.has(trimmedId)) continue;
    seenIds.add(trimmedId);
    orderedIds.push(trimmedId);
  }

  if (orderedIds.length === 0 && explicitById.size > 0) {
    return [...explicitById.values()].map(cloneMetadata);
  }

  const enriched: ProviderModelMetadata[] = [];
  for (const modelId of orderedIds) {
    const explicit = explicitById.get(modelId);
    const matched = resolveCatalogModel(catalog, modelId);

    if (!matched) {
      if (explicit) enriched.push(cloneMetadata(explicit));
      continue;
    }

    const { entry, matchKind } = matched;
    const out: ProviderModelMetadata = explicit ? cloneMetadata(explicit) : { id: modelId };
    let enrichedAny = false;

    if (
      out.displayName === undefined &&
      entry.displayName !== undefined &&
      (!params.isUnsafeText || !params.isUnsafeText(entry.displayName))
    ) {
      out.displayName = entry.displayName;
      enrichedAny = true;
    }

    // 显式存在 contextWindow 或 maxInputTokens 时均不覆盖、不额外叠加冲突 contextWindow
    if (out.contextWindow === undefined && out.maxInputTokens === undefined && entry.contextWindow !== undefined) {
      out.contextWindow = entry.contextWindow;
      enrichedAny = true;
    }

    if (out.maxOutputTokens === undefined && entry.maxOutputTokens !== undefined) {
      out.maxOutputTokens = entry.maxOutputTokens;
      enrichedAny = true;
    }

    const caps = cloneCapabilities(out.capabilities);
    if (caps.imageInput === undefined && entry.imageInput !== undefined) {
      caps.imageInput = entry.imageInput;
      enrichedAny = true;
    }
    if (
      (caps.inputModalities === undefined || caps.inputModalities.length === 0) &&
      entry.inputModalities !== undefined &&
      entry.inputModalities.length > 0
    ) {
      caps.inputModalities = [...entry.inputModalities];
      enrichedAny = true;
    }

    const explicitEfforts = caps.reasoningEfforts;
    const hasMissingEfforts = explicitEfforts === undefined;
    const canCorrectFallbackEfforts =
      explicitEfforts !== undefined &&
      isFallbackAllEfforts(explicitEfforts) &&
      // 只纠正本机目录中有对应占位记录的别名，避免用目录子集替换手动配置的七档。
      catalog.exact.get(modelId.toLowerCase())?.isFallbackPlaceholder === true &&
      explicit?.contextWindow === undefined &&
      explicit?.maxInputTokens === undefined &&
      entry.reasoningEfforts !== undefined &&
      entry.reasoningEfforts.length > 0 &&
      !entry.isFallbackEfforts;

    if (
      (hasMissingEfforts && entry.reasoningEfforts !== undefined) ||
      canCorrectFallbackEfforts
    ) {
      caps.reasoningEfforts = [...entry.reasoningEfforts!];
      enrichedAny = true;
    }

    if (Object.keys(caps).length > 0) {
      out.capabilities = caps;
    }

    if (enrichedAny) {
      out.metadataSource = matchKind;
      // 来源 ID 也来自本地目录，可能包含不适合回显的前缀，沿用名称的脱敏检查。
      if ((matchKind === "alias" || entry.id !== modelId) && !params.isUnsafeText?.(entry.id)) {
        out.resolvedFromModelId = entry.id;
      } else {
        delete out.resolvedFromModelId;
      }
    }

    enriched.push(out);
  }

  return enriched;
}
