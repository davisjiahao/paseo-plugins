import {
  AGY_UNSUPPORTED_PROTOCOL_EFFORT_MESSAGE,
  formatAgyUnroutableModelMessage,
  isAgyEffortProtocolSupported,
  resolveAgyRequestModel,
  resolveCatalogRoutesForModel,
} from "../../shared/agy-routing";
import type { ManagedTargetId, TakeoverDimension } from "../../shared/types";
import { AGY_SUPPORTED_EFFORTS, HERMES_SUPPORTED_EFFORTS } from "./adapters/isolated-types";
import type { ClientAdapter, TakeoverWriteContext } from "./adapters/types";

// 只接受本工具可编辑的字段。Paseo 仍走原有宿主接管，不提供模型覆盖。
const roles: Record<ManagedTargetId, readonly string[]> = {
  codex: ["subagent"], agy: [], pi: [],
  opencode: ["small"], claude: ["opus", "sonnet", "haiku", "fable", "subagent"],
  hermes: ["vision", "compact", "summary", "subagent"], paseo: [],
};
const allEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const efforts: Record<ManagedTargetId, readonly string[]> = {
  codex: allEfforts.slice(0, -1), pi: allEfforts,
  agy: AGY_SUPPORTED_EFFORTS, hermes: HERMES_SUPPORTED_EFFORTS,
  claude: ["low", "medium", "high", "max"], opencode: allEfforts, paseo: [],
};

export async function validateSettings(
  adapter: ClientAdapter, dims: TakeoverDimension[], ctx: TakeoverWriteContext,
): Promise<string | undefined> {
  const id = adapter.targetId;
  let current: TakeoverWriteContext["settings"];
  // 未选择时仅保留该档已关联的服务，不能把整个可选目录默认下发。
  if (id === "hermes" && dims.includes("mcp") && ctx.settings?.selectedMcpIds === undefined) {
    const view = await adapter.inspect(ctx.activePort, ctx.gatewayTokenEpoch, ctx.gatewayToken);
    current = view.settings;
    ctx.settings = { ...ctx.settings, selectedMcpIds: current?.selectedMcpIds ?? [] };
  }
  const patch = ctx.settings;
  const isAgyProviders = id === "agy" && dims.includes("providers");
  if (!patch && !isAgyProviders) return;
  if (patch?.profile !== undefined && id !== "hermes") return "仅 Hermes 可指定配置档";
  if (patch?.selectedMcpIds !== undefined) {
    if (id !== "hermes" || !dims.includes("mcp")) return "仅 Hermes 的 MCP 维度可选择服务";
    if (patch.selectedMcpIds.some((sid) => !ctx.mcpServerIds?.includes(sid))) return "所选 MCP 服务未启用、未授权或不可用";
  }
  const hasModelPatch = Boolean(
    patch && (patch.primaryModel !== undefined || patch.primaryEffort !== undefined || patch.roles ||
      patch.protocol !== undefined || patch.isolatedLaunch !== undefined),
  );
  if (!hasModelPatch && !isAgyProviders) return;
  if (hasModelPatch && (!dims.includes("providers") || id === "paseo")) return "不适用模型配置";
  if (patch?.isolatedLaunch !== undefined && id !== "agy") return "仅 AGY 支持隔离启动";
  if (patch?.protocol !== undefined && (!(id === "pi" || id === "opencode") ||
      !["openai_chat", "openai_responses", "anthropic_messages"].includes(patch.protocol))) return "接入协议不适用";

  // 仅修改档位时读取当前配置档，不能借用默认配置档或其他角色的模型。
  current ??= (await adapter.inspect(ctx.activePort, ctx.gatewayTokenEpoch, ctx.gatewayToken)).settings;
  const catalog = ctx.getProvidersCatalog?.();
  if (id === "agy") {
    for (const key of Object.keys(patch?.roles ?? {})) {
      if (!roles.agy.includes(key)) return "该工具不支持此角色";
    }
    const prevIsolated = current?.isolatedLaunch ?? true;
    const nextIsolated = patch?.isolatedLaunch ?? prevIsolated;
    const normalizedEffortPatch = patch?.primaryEffort !== undefined ? patch.primaryEffort.trim().toLowerCase() : undefined;
    // 仅显式清除旧档位（不改模型、不启用独立启动）时放行，避免用户被历史配置锁死。
    if (patch?.primaryModel === undefined && normalizedEffortPatch === "" && patch?.isolatedLaunch !== true) return;
    const hasExplicitModelOrEffort = patch?.primaryModel !== undefined ||
      (normalizedEffortPatch !== undefined && normalizedEffortPatch !== "");
    if (!nextIsolated && !hasExplicitModelOrEffort) return;

    const effectiveModel = patch?.primaryModel !== undefined
      ? patch.primaryModel.trim() || undefined
      : current?.primaryModel?.trim() || undefined;
    const effectiveEffort = normalizedEffortPatch !== undefined
      ? normalizedEffortPatch
      : current?.primaryEffort?.trim().toLowerCase() || "";
    if (!effectiveModel && !effectiveEffort) return;
    if (!effectiveModel || !catalog) return "缺少可验证的模型或目录";

    const requestModel = resolveAgyRequestModel(effectiveModel);
    const { routes } = resolveCatalogRoutesForModel(requestModel, catalog.groups, catalog.accounts);
    if (!routes.some((route) => route.account)) {
      return formatAgyUnroutableModelMessage(effectiveModel, requestModel);
    }
    if (!effectiveEffort) return;
    if (!efforts.agy.includes(effectiveEffort)) return "工具或模型未明确支持该推理档位";
    if (routes.some(({ account }) => account && !isAgyEffortProtocolSupported(account.protocol))) {
      return AGY_UNSUPPORTED_PROTOCOL_EFFORT_MESSAGE;
    }
    if (!routes.every(({ account, modelId }) => {
      const caps = account?.modelMetadata?.find((m) => m.id === modelId)?.capabilities;
      return caps?.reasoning !== false && caps?.reasoningEfforts?.some((level) => level === effectiveEffort);
    })) return "工具或模型未明确支持该推理档位";
    return;
  }
  function check(model: string | undefined, effort: string | undefined, prevModel?: string, prevEffort?: string) {
    const name = model ?? prevModel;
    if (name === prevModel && (!effort || effort === prevEffort)) return;
    if (!name && !effort) return;
    if (!name || !catalog) return "缺少可验证的模型或目录";
    const group = catalog.groups.find((g) => g.modelAlias === name);
    // 一个模型可能由多个账号承载。任何可路由成员未知或明确禁用时，均不能据其他成员推断档位。
    const routes = group
      ? (group.members ?? []).map((m) => ({
          account: catalog.accounts.find((a) => a.accountId === m.accountId && a.models.includes(m.upstreamModel)),
          modelId: m.upstreamModel,
        }))
      : catalog.accounts.filter((a) => a.models.includes(name)).map((account) => ({ account, modelId: name }));
    if (!routes.some((route) => route.account)) return "模型不在当前已启用的目录中";
    if (!effort) return;
    if (!efforts[id].includes(effort) || !routes.every(({ account, modelId }) => {
      const caps = account?.modelMetadata?.find((m) => m.id === modelId)?.capabilities;
      return caps?.reasoning !== false && caps?.reasoningEfforts?.some((level) => level === effort);
    })) return "工具或模型未明确支持该推理档位";
  }
  const error = check(patch!.primaryModel, patch!.primaryEffort, current?.primaryModel, current?.primaryEffort);
  if (error) return error;
  for (const [key, role] of Object.entries(patch!.roles ?? {})) {
    if (!roles[id].includes(key)) return "该工具不支持此角色";
    if (role.effort !== undefined && (id === "opencode" || (id === "claude" && key !== "subagent"))) {
      return "该角色不支持独立推理档位";
    }
    const prev = current?.roles?.[key];
    const reason = check(role.model, role.effort, prev?.model, prev?.effort);
    if (reason) return reason;
  }
}
