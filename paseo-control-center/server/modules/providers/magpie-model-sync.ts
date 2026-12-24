import fs from "node:fs/promises";
import path from "node:path";
import type { ModuleContext } from "../../core/module-context";
import type { ProviderModelMetadata } from "../../../shared/rpc";
import { normalizeSelectedModelMetadata } from "./helpers/model-discovery";
import type { ProvidersStore } from "./oauth/service";
import { syncTakenOverAgents } from "./agent-sync";
import type { ProviderProtocol } from "./types";

const MAGPIE_PROTOCOLS: Partial<Record<ProviderProtocol, string>> = {
  openai_chat: "chat", openai_responses: "responses", anthropic_messages: "anthropic", gemini: "gemini",
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function sameEndpoint(left: string, right: string): boolean {
  try { return new URL(left).href.replace(/\/+$/, "") === new URL(right).href.replace(/\/+$/, ""); } catch { return false; }
}
function parseMetadata(provider: Record<string, unknown>): ProviderModelMetadata[] {
  const models = Array.isArray(provider.models) ? provider.models : [];
  const entries = models.flatMap((raw) => {
    const model = record(raw);
    const id = text(model.id);
    if (!id || model.on !== true) return [];
    const efforts = Array.isArray(model.efforts)
      ? model.efforts.filter((level): level is string => typeof level === "string")
      : undefined;
    const inputs = Array.isArray(model.inputs) ? model.inputs : [];
    const images = model.images === true;
    return [{
      id,
      ...(text(model.name) ? { displayName: text(model.name) } : {}),
      ...(typeof model.context === "number" ? { contextWindow: model.context } : {}),
      ...(typeof model.output === "number" ? { maxOutputTokens: model.output } : {}),
      capabilities: {
        ...(typeof model.efforts === "object" ? { reasoning: Array.isArray(efforts) && efforts.some((level) => level !== "none") } : {}),
        ...(efforts !== undefined ? { reasoningEfforts: efforts } : {}),
        imageInput: images,
        // Magpie inputs 是 image/video 之外的补充模态；images 才是图像输入的可靠信号
        inputModalities: ["text", ...(images ? ["image"] : []), ...inputs.filter((value): value is string => typeof value === "string")],
        toolCalling: true, // Magpie 向编码 Agent 开放的都是工具调用模型；没有独立 tool_call 标记时不写 false
      },
    }];
  });
  return normalizeSelectedModelMetadata(entries.map((entry) => entry.id), entries);
}

function computeMergedMetadata(
  account: { protocol: ProviderProtocol; baseUrl: string; models: readonly string[]; modelMetadata?: readonly ProviderModelMetadata[] },
  metadataByKey: Map<string, ProviderModelMetadata[]>,
): { changed: boolean; next: ProviderModelMetadata[] } {
  const source = [...metadataByKey].find(([key]) => {
    const [protocol, endpoint] = key.split("\0");
    return protocol === account.protocol && sameEndpoint(endpoint ?? "", account.baseUrl);
  })?.[1];
  const current = account.modelMetadata ?? [];
  if (!source) return { changed: false, next: [...current] };
  const previous = new Map(current.map((meta) => [meta.id, meta]));
  const next = account.models
    .map((id) => {
      const incoming = source.find((meta) => meta.id === id);
      return incoming
        ? { ...previous.get(id), ...incoming, capabilities: { ...previous.get(id)?.capabilities, ...incoming.capabilities } }
        : previous.get(id);
    })
    .filter((meta): meta is ProviderModelMetadata => meta !== undefined);
  return { changed: JSON.stringify(next) !== JSON.stringify(current), next };
}

export class MagpieModelSync {
  private refreshing?: Promise<void>;
  private lastDigest?: string;
  private disposed = false;
  constructor(private readonly ctx: ModuleContext, private readonly store: ProvidersStore) {}

  start(): void {
    this.ctx.lifecycle.register("providers.magpie-model-sync.stop", () => {
      this.disposed = true;
    });
    void this.refresh().catch(() => undefined);
    this.ctx.lifecycle.trackInterval(
      "providers.magpie-model-sync",
      setInterval(() => void this.refresh().catch(() => undefined), 5000),
    );
  }

  async refresh(): Promise<void> {
    if (this.disposed) return;
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.run().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async run(): Promise<void> {
    // 必须等待 config.load() / secrets.reload() / httpServer 启动完成，绝不在水合前触碰 ConfigStore
    if (this.ctx.waitForReady) {
      await this.ctx.waitForReady().catch(() => undefined);
    }
    if (this.disposed) return;
    const file = path.join(this.ctx.paths.homeDir(), ".cache", "magpie", "providers-state.json");
    let raw: string;
    try { raw = await fs.readFile(file, "utf8"); } catch { return; } // Magpie 未安装/离线保留最后有效 PCC 元数据
    if (raw === this.lastDigest) return;
    let providers: Record<string, unknown>[];
    try {
      const doc = JSON.parse(raw) as Record<string, unknown>;
      const state = record(doc.providers);
      const list = Array.isArray(state.providers) ? state.providers : [];
      providers = list.map(record);
    } catch { return; } // 损坏缓存绝不视为空目录
    const metadataByKey = new Map<string, ProviderModelMetadata[]>();
    for (const provider of providers) {
      const metadata = parseMetadata(provider);
      if (metadata.length === 0) continue;
      for (const protocol of Object.keys(MAGPIE_PROTOCOLS) as ProviderProtocol[]) {
        const endpoint = text(provider[MAGPIE_PROTOCOLS[protocol]!]);
        if (endpoint) metadataByKey.set(`${protocol}\0${endpoint}`, metadata);
      }
    }
    // 零变更绝不调用 store.mutate()，避免无意义的 config.json 落盘与版本号递增
    const hotSection = this.store.getHotSection();
    const hasPendingChange = hotSection.accounts.some((account) => computeMergedMetadata(account, metadataByKey).changed);
    if (!hasPendingChange) {
      this.lastDigest = raw;
      return;
    }
    let changed = false;
    await this.store.mutate((section) => {
      for (const account of section.accounts) {
        const merged = computeMergedMetadata(account, metadataByKey);
        if (merged.changed) {
          account.modelMetadata = merged.next.length > 0 ? merged.next : undefined;
          changed = true;
        }
      }
      return section;
    });
    this.lastDigest = raw;
    if (changed && !this.disposed) {
      await syncTakenOverAgents(this.ctx);
      this.ctx.emitEvent("providers_changed", "magpie_model_metadata_synced");
    }
  }
}
