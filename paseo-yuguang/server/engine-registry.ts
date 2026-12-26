import {
  DEFAULT_ENGINE_ID,
  engineDescriptorSchema,
  type EngineDescriptor,
} from "../shared/identity.ts";

/**
 * 可替换推理/代理引擎适配接口。
 * 公开核心仅依赖该抽象，自用默认实现为 Hermes ACP，可无缝替换为任意其他 ACP / 原生引擎。
 */
export interface AssistantEngineAdapter {
  readonly descriptor: EngineDescriptor;
  matchesProvider(provider: string | null | undefined): boolean;
  describeSessionContext(input: {
    readonly assistantId: string;
    readonly provider: string;
  }): { readonly engineId: string; readonly providerBase: string };
}

function extractProviderBase(provider: string | null | undefined): string {
  if (typeof provider !== "string") return "";
  const trimmed = provider.trim().toLowerCase();
  if (!trimmed) return "";
  return trimmed.split(/[/\s]/)[0] ?? "";
}

/** 构造标准 ACP/通用引擎适配器（基于 provider 前缀集合匹配，不硬编码私有模型或账号）。 */
export function createAcpEngineAdapter(
  rawDescriptor: EngineDescriptor,
): AssistantEngineAdapter {
  const descriptor = engineDescriptorSchema.parse(rawDescriptor);
  const prefixes = new Set(
    descriptor.providerPrefixes.map((item) => item.trim().toLowerCase()).filter(Boolean),
  );
  return {
    descriptor,
    matchesProvider(provider) {
      const base = extractProviderBase(provider);
      return base.length > 0 && prefixes.has(base);
    },
    describeSessionContext({ provider }) {
      return {
        engineId: descriptor.engineId,
        providerBase: extractProviderBase(provider) || "unknown",
      };
    },
  };
}

/** 默认自用引擎：Hermes ACP（兼容 hermes / hermes/<model> / hermes-acp / hermes_acp）。 */
export const hermesAcpEngineAdapter: AssistantEngineAdapter =
  createAcpEngineAdapter({
    engineId: DEFAULT_ENGINE_ID,
    displayName: "Hermes ACP",
    protocol: "acp",
    providerPrefixes: ["hermes", "hermes-acp", "hermes_acp"],
    isDefaultSelfUse: true,
  });

/** 可替换引擎注册表（默认注册 Hermes ACP，允许运行时注册或切换其他引擎）。 */
export class EngineRegistry {
  private readonly adapters = new Map<string, AssistantEngineAdapter>();
  private defaultEngineId: string = DEFAULT_ENGINE_ID;

  constructor(initialAdapters?: readonly AssistantEngineAdapter[]) {
    const list =
      initialAdapters && initialAdapters.length > 0
        ? initialAdapters
        : [hermesAcpEngineAdapter];
    for (const adapter of list) {
      this.register(adapter);
    }
    if (!this.adapters.has(this.defaultEngineId)) {
      const first = list[0];
      if (first) {
        this.defaultEngineId = first.descriptor.engineId;
      }
    }
  }

  register(adapter: AssistantEngineAdapter, options?: { readonly setAsDefault?: boolean }): void {
    const id = adapter.descriptor.engineId;
    this.adapters.set(id, adapter);
    if (options?.setAsDefault || (adapter.descriptor.isDefaultSelfUse && !this.adapters.has(this.defaultEngineId))) {
      this.defaultEngineId = id;
    }
  }

  get(engineId: string): AssistantEngineAdapter | null {
    return this.adapters.get(engineId.trim()) ?? null;
  }

  getDefault(): AssistantEngineAdapter {
    return (
      this.adapters.get(this.defaultEngineId) ??
      this.adapters.values().next().value ??
      hermesAcpEngineAdapter
    );
  }

  resolveByProvider(provider: string | null | undefined): AssistantEngineAdapter | null {
    for (const adapter of this.adapters.values()) {
      if (adapter.matchesProvider(provider)) {
        return adapter;
      }
    }
    return null;
  }

  list(): readonly EngineDescriptor[] {
    return [...this.adapters.values()].map((item) => item.descriptor);
  }
}
