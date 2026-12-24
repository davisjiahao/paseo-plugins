import type {
  ProviderModelCapabilities,
  ProviderModelMetadata,
  ProviderModelModality,
  ProviderModelReasoningEffort,
} from "../../../../shared/rpc";

// 改动原因：新增 Kimi Code 官方端点与已核实型号的只读缺项补全纯模块；
// 业务背景：本机 Magpie 缓存缺失 k3.2-flash 时，为 api.kimi.ai/coding（及 api.kimi.com/coding）补全官方已明确能力，严禁外溢到平台版/中转/未知模型且不伪造输出长度；
// 影响范围：server/modules/providers/rpc.ts（providers.list、discover_models）及 index.server.ts getProvidersCatalog

interface OfficialKimiModelSpec {
  readonly contextWindow: number;
  readonly imageInput: boolean;
  readonly inputModalities: readonly ProviderModelModality[];
  readonly reasoning: boolean;
  readonly reasoningEfforts: readonly ProviderModelReasoningEffort[];
}

// 依据官方 https://www.kimi.com/code/docs/en/kimi-code/models：仅收录已核实的 k3.2-flash，不伪造 maxOutputTokens 或其他型号
const OFFICIAL_KIMI_CODE_SPECS: ReadonlyMap<string, OfficialKimiModelSpec> = new Map([
  [
    "k3.2-flash",
    {
      contextWindow: 1_048_576,
      imageInput: true,
      inputModalities: ["text", "image", "video"],
      reasoning: true,
      reasoningEfforts: ["low", "high", "max"],
    },
  ],
]);

const OFFICIAL_KIMI_CODE_HOSTS = new Set(["api.kimi.ai", "api.kimi.com"]);

/** 判定 baseUrl 是否为真实官方 Kimi Code 端点（严格排除平台版 moonshot、中转、HTTP 与带凭据 URL） */
export function isOfficialKimiCodeBaseUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port !== "" && parsed.port !== "443") return false;
  if (!OFFICIAL_KIMI_CODE_HOSTS.has(parsed.hostname.toLowerCase())) return false;
  const pathname = parsed.pathname.toLowerCase();
  return pathname === "/coding" || pathname.startsWith("/coding/");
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
  const out: ProviderModelMetadata = { id: entry.id };
  if (entry.displayName !== undefined) out.displayName = entry.displayName;
  if (entry.contextWindow !== undefined) out.contextWindow = entry.contextWindow;
  if (entry.maxInputTokens !== undefined) out.maxInputTokens = entry.maxInputTokens;
  if (entry.maxOutputTokens !== undefined) out.maxOutputTokens = entry.maxOutputTokens;
  if (entry.capabilities !== undefined) {
    const caps = cloneCapabilities(entry.capabilities);
    if (Object.keys(caps).length > 0) out.capabilities = caps;
  }
  if (entry.metadataSource !== undefined) out.metadataSource = entry.metadataSource;
  if (entry.resolvedFromModelId !== undefined) out.resolvedFromModelId = entry.resolvedFromModelId;
  return out;
}

/**
 * 为官方 Kimi Code 端点与已核实型号执行只读缺项补全（不修改入参、不写回配置、上游/手填显式值严格优先）。
 * 供 providers.list、discover_models 与 index.server.ts getProvidersCatalog 复用。
 */
export function withKimiCodeMetadata(
  baseUrl: string,
  models: readonly string[],
  metadata?: readonly ProviderModelMetadata[],
): ProviderModelMetadata[] {
  const explicitList = metadata ?? [];
  if (!isOfficialKimiCodeBaseUrl(baseUrl)) {
    return explicitList.map(cloneMetadata);
  }

  const explicitById = new Map<string, ProviderModelMetadata>();
  const explicitOrder: string[] = [];
  for (const rawMeta of explicitList) {
    const trimmedId = rawMeta.id.trim();
    if (!trimmedId) continue;
    if (!explicitById.has(trimmedId)) explicitOrder.push(trimmedId);
    explicitById.set(trimmedId, rawMeta);
  }

  const orderedIds: string[] = [];
  const seenIds = new Set<string>();
  for (const rawId of models) {
    const trimmedId = rawId.trim();
    if (!trimmedId || seenIds.has(trimmedId)) continue;
    seenIds.add(trimmedId);
    orderedIds.push(trimmedId);
  }

  const result: ProviderModelMetadata[] = [];
  for (const modelId of orderedIds) {
    const explicit = explicitById.get(modelId);
    const spec = OFFICIAL_KIMI_CODE_SPECS.get(modelId);
    if (!spec) {
      if (explicit) result.push(cloneMetadata(explicit));
      continue;
    }

    const out: ProviderModelMetadata = explicit ? cloneMetadata(explicit) : { id: modelId };
    let enrichedAny = false;

    // 显式存在 contextWindow 或 maxInputTokens 时均不覆盖、不叠加冲突值
    if (out.contextWindow === undefined && out.maxInputTokens === undefined) {
      out.contextWindow = spec.contextWindow;
      enrichedAny = true;
    }

    const caps = cloneCapabilities(out.capabilities);
    const explicitNoImage = caps.imageInput === false;
    if (caps.imageInput === undefined) {
      caps.imageInput = spec.imageInput;
      enrichedAny = true;
    }
    if (
      !explicitNoImage &&
      (caps.inputModalities === undefined || caps.inputModalities.length === 0)
    ) {
      caps.inputModalities = [...spec.inputModalities];
      enrichedAny = true;
    }

    // 严禁覆盖显式 reasoning: false 或显式 reasoningEfforts（包括 [] 无可选档位）
    const explicitNoReasoning = caps.reasoning === false;
    const explicitEmptyEfforts =
      caps.reasoningEfforts !== undefined && caps.reasoningEfforts.length === 0;
    if (caps.reasoning === undefined && !explicitEmptyEfforts) {
      caps.reasoning = spec.reasoning;
      enrichedAny = true;
    }
    if (caps.reasoningEfforts === undefined && !explicitNoReasoning) {
      caps.reasoningEfforts = [...spec.reasoningEfforts];
      enrichedAny = true;
    }

    if (Object.keys(caps).length > 0) {
      out.capabilities = caps;
    }
    if (enrichedAny && (out.metadataSource === undefined || out.metadataSource === "upstream")) {
      out.metadataSource = "catalog";
    }

    result.push(out);
  }

  // 保留 metadata 中存在但未出现在 models 里的显式条目（不对其套用官方补全）
  for (const extraId of explicitOrder) {
    if (!seenIds.has(extraId)) {
      result.push(cloneMetadata(explicitById.get(extraId)!));
    }
  }

  return result;
}
