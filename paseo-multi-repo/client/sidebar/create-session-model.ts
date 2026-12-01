import type { LastSessionSelection } from "../store/ui-store";
import {
  extractHistoryProviderPreferences, formatProviderModelSelection, isUsableProviderEntry, pickModelFromList,
  type AgentLike, type ProviderModelLike, type ProviderSnapshotEntryLike,
} from "./sidebar-model";

// Daemon config.agentProfiles 预设智能体 Profile 结构
export interface AgentProfileLike {
  readonly id: string; readonly name: string; readonly provider: string;
  readonly model?: string; readonly modeId?: string; readonly thinkingOptionId?: string;
  readonly options?: Readonly<Record<string, unknown>>; readonly notes?: string;
}

// 弹窗当前选型态：预设 Profile 或自定义 Provider/Model
export type ModalSessionSelection =
  | { readonly kind: "profile"; readonly profileId: string; readonly provider: string; readonly model: string }
  | { readonly kind: "custom"; readonly provider: string; readonly model: string };

// 统一提交载荷：回传父侧执行 agents.create 与持久化记忆
export interface SessionSubmitData {
  readonly providerModel: string; readonly title?: string; readonly selection: LastSessionSelection;
  readonly modeId?: string; readonly thinkingOptionId?: string; readonly options?: Readonly<Record<string, unknown>>;
}

const stripProviderPrefix = (provider: string, value: string): string =>
  value.startsWith(`${provider}/`) ? value.slice(provider.length + 1) : value;

// 过滤可用 Provider（保留快照原序并去重；全量 enabled=false 直接返回空数组）
export function filterAvailableProviders(
  snapshotEntries: readonly ProviderSnapshotEntryLike[],
  availabilityList?: readonly { readonly provider: string; readonly available: boolean }[] | null,
): ProviderSnapshotEntryLike[] {
  if (snapshotEntries.length > 0 && snapshotEntries.every((e) => e.enabled === false)) return [];
  const availabilityMap = new Map((availabilityList ?? []).map((i) => [i.provider, i.available]));
  const seed: readonly ProviderSnapshotEntryLike[] = snapshotEntries.length > 0
    ? snapshotEntries
    : (availabilityList ?? []).filter((i) => i.available).map((i) => ({ provider: i.provider, status: "loading", enabled: true }));
  const seen = new Set<string>();
  const result: ProviderSnapshotEntryLike[] = [];
  for (const entry of seed) {
    const provider = entry.provider?.trim();
    if (!provider || seen.has(provider) || !isUsableProviderEntry(entry, availabilityMap)) continue;
    seen.add(provider);
    result.push({ ...entry, provider });
  }
  return result;
}

// 过滤可用预设 Profile（仅保留对应 Provider 可用项，严格保持 config 原序）
export function filterAvailableProfiles(
  rawProfiles: readonly Partial<AgentProfileLike>[] | null | undefined,
  availableProviders: readonly ProviderSnapshotEntryLike[],
): AgentProfileLike[] {
  const availableSet = new Set(availableProviders.map((e) => e.provider));
  const seen = new Set<string>();
  const result: AgentProfileLike[] = [];
  for (const raw of rawProfiles ?? []) {
    const id = raw.id?.trim(), name = raw.name?.trim(), provider = raw.provider?.trim();
    if (!id || !name || !provider || !availableSet.has(provider) || seen.has(id)) continue;
    seen.add(id);
    result.push({
      id, name, provider, model: raw.model?.trim() || undefined, modeId: raw.modeId?.trim() || undefined,
      thinkingOptionId: raw.thinkingOptionId?.trim() || undefined, notes: raw.notes?.trim() || undefined,
      options: raw.options && Object.keys(raw.options).length > 0 ? raw.options : undefined,
    });
  }
  return result;
}

// 从快照或按需模型列表挑选默认模型 ID（剥离当前 provider/ 前缀，保留其他命名空间斜杠）
export function pickDefaultModelId(
  entry: ProviderSnapshotEntryLike | undefined,
  preferredModelId?: string,
  extraModels?: readonly ProviderModelLike[],
): string {
  if (!entry) return preferredModelId?.trim() ?? "";
  const models = extraModels?.length ? extraModels : (entry.models ?? []);
  const picked = models.length > 0 ? pickModelFromList(entry.provider, models, preferredModelId) : null;
  const chosen = picked || preferredModelId?.trim() || entry.defaultModel?.trim() || "";
  return chosen ? stripProviderPrefix(entry.provider, chosen) : "";
}

// 解析弹窗默认预选：有效 lastSelection -> 历史/Profile 优先顺序 -> preferredProviderModel / 首个可用自定义 Provider
export function resolveInitialModalSelection(input: {
  readonly lastSelection: LastSessionSelection | null; readonly availableProfiles: readonly AgentProfileLike[];
  readonly availableProviders: readonly ProviderSnapshotEntryLike[]; readonly candidateAgents: readonly Pick<AgentLike, "provider" | "model">[];
  readonly preferredProviderModel?: string | null;
}): ModalSessionSelection | null {
  const { lastSelection, availableProfiles, availableProviders, candidateAgents, preferredProviderModel } = input;
  if (availableProviders.length === 0) return null;
  const providerMap = new Map(availableProviders.map((e) => [e.provider, e]));
  const toProfile = (p: AgentProfileLike, pref?: string): ModalSessionSelection => ({
    kind: "profile", profileId: p.id, provider: p.provider,
    model: pickDefaultModelId(providerMap.get(p.provider), pref ?? p.model),
  });

  if (lastSelection?.kind === "profile") {
    const p = availableProfiles.find((item) => item.id === lastSelection.profileId);
    if (p) return toProfile(p);
  } else if (lastSelection?.kind === "custom") {
    const entry = providerMap.get(lastSelection.provider);
    if (entry) return { kind: "custom", provider: entry.provider, model: pickDefaultModelId(entry, lastSelection.model) };
  }

  const { historyProviders, historyModelByProvider } = extractHistoryProviderPreferences(candidateAgents);
  if (availableProfiles.length > 0) {
    for (const histProvider of historyProviders) {
      const matched = availableProfiles.filter((p) => p.provider === histProvider);
      if (!matched.length) continue;
      const histModel = historyModelByProvider.get(histProvider);
      const chosen = (histModel ? matched.find((p) => p.model === histModel) : undefined) ?? matched[0]!;
      return toProfile(chosen, chosen.model ?? histModel);
    }
    return toProfile(availableProfiles[0]!);
  }

  const cleanPref = preferredProviderModel?.trim() ?? "";
  const slash = cleanPref.indexOf("/");
  if (slash > 0 && slash < cleanPref.length - 1) {
    const matched = providerMap.get(cleanPref.slice(0, slash).trim());
    if (matched) return { kind: "custom", provider: matched.provider, model: pickDefaultModelId(matched, cleanPref.slice(slash + 1).trim()) };
  }

  const fallback = historyProviders.map((p) => providerMap.get(p)).find(Boolean) ?? availableProviders[0]!;
  return { kind: "custom", provider: fallback.provider, model: pickDefaultModelId(fallback, historyModelByProvider.get(fallback.provider)) };
}

// 统一构造提交载荷：复用 formatProviderModelSelection 处理命名空间斜杠并透传 Profile 参数
export function buildSessionSubmitData(input: {
  readonly selection: ModalSessionSelection | null; readonly profiles: readonly AgentProfileLike[];
  readonly providers: readonly ProviderSnapshotEntryLike[]; readonly fetchedModels?: Readonly<Record<string, readonly ProviderModelLike[]>>;
  readonly title?: string;
}): SessionSubmitData | null {
  const { selection, profiles, providers, fetchedModels, title } = input;
  if (!selection) return null;
  const entry = providers.find((p) => p.provider === selection.provider);
  const extra = fetchedModels?.[selection.provider], cleanTitle = title?.trim() || undefined;
  if (selection.kind === "profile") {
    const p = profiles.find((item) => item.id === selection.profileId);
    const rawModel = p ? (p.model?.trim() || pickDefaultModelId(entry, undefined, extra)) : "";
    if (!p || !rawModel) return null;
    return {
      providerModel: formatProviderModelSelection(p.provider, rawModel), modeId: p.modeId,
      thinkingOptionId: p.thinkingOptionId, options: p.options, title: cleanTitle, selection: { kind: "profile", profileId: p.id },
    };
  }
  const provider = selection.provider.trim(), explicitModel = selection.model.trim();
  const rawModel = explicitModel || pickDefaultModelId(entry, undefined, extra);
  if (!provider || !rawModel) return null;
  return {
    providerModel: formatProviderModelSelection(provider, rawModel), title: cleanTitle,
    selection: explicitModel ? { kind: "custom", provider, model: explicitModel } : { kind: "custom", provider },
  };
}
