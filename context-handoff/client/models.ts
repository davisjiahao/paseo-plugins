import { usePaseo } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { parseProviderModel } from "../shared/settings";
import type { PickerOption } from "./option-picker";

export interface ModelCatalogState {
  options: PickerOption[];
  thinkingByProviderModel: Record<string, PickerOption[]>;
  loading: boolean;
}

/**
 * 动态拉取当前主机所有可用 provider 的模型目录与可选思考强度选项。
 * 注意：useEffect 内部使用具名 async function，避免 Hermes 引擎下 async 箭头函数被求值为 undefined。
 */
export function useModelCatalog(): ModelCatalogState {
  const paseo = usePaseo();
  const [options, setOptions] = useState<PickerOption[]>([]);
  const [thinkingByProviderModel, setThinkingByProviderModel] = useState<Record<string, PickerOption[]>>({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    async function load(): Promise<void> {
      const available = await paseo.providers.listAvailable();
      const providers = available.providers.filter((entry) => entry.available).map((entry) => entry.provider);
      const lists = await Promise.all(
        providers.map(function (provider) {
          return paseo.providers.listModels(provider).catch(() => null);
        }),
      );

      const nextOptions: PickerOption[] = [];
      const nextThinking: Record<string, PickerOption[]> = {};

      lists.forEach((result, index) => {
        const provider = providers[index];
        if (!result || !provider) return;
        for (const model of result.models ?? []) {
          if (model.isSelectable === false) continue;
          const fullValue = `${provider}/${model.id}`;
          nextOptions.push({
            label: model.label || model.id,
            value: fullValue,
            detail: fullValue,
          });
          if (Array.isArray(model.thinkingOptions) && model.thinkingOptions.length > 0) {
            nextThinking[fullValue] = model.thinkingOptions.map((opt) => ({
              label: opt.label || opt.id,
              value: opt.id,
              detail: opt.description,
            }));
          }
        }
      });

      if (!cancelled) {
        setOptions(nextOptions);
        setThinkingByProviderModel(nextThinking);
      }
    }

    load()
      .catch((caught: unknown) => {
        console.warn("[context-handoff] 拉取可用模型列表失败:", caught);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [paseo]);

  return { options, thinkingByProviderModel, loading };
}

/**
 * 拉取指定 `provider/model` 所属 provider 的可用权限模式列表。
 */
export function useModeOptions(providerModel: string): { options: PickerOption[]; loading: boolean } {
  const paseo = usePaseo();
  const { provider } = parseProviderModel(providerModel);
  const [options, setOptions] = useState<PickerOption[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!provider) {
      setOptions([]);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);

    async function loadModes(): Promise<void> {
      const result = await paseo.providers.listModes(provider);
      const mapped: PickerOption[] = (result.modes ?? []).map((mode) => ({
        label: mode.label || mode.id,
        value: mode.id,
        detail: mode.description || mode.id,
      }));
      if (!cancelled) setOptions(mapped);
    }

    loadModes()
      .catch((caught: unknown) => {
        console.warn(`[context-handoff] 拉取 ${provider} mode 列表失败:`, caught);
        if (!cancelled) setOptions([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [paseo, provider]);

  return { options, loading };
}

/**
 * 若当前配置值不在动态拉取列表中，将其附加到列表前方以保留回显。
 */
export function withCurrent(options: readonly PickerOption[], current: string): PickerOption[] {
  if (!current || options.some((option) => option.value === current)) return [...options];
  return [{ label: current, value: current, detail: "当前配置（未在当前可用列表中出现）" }, ...options];
}
