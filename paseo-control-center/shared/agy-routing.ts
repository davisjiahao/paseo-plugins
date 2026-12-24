// 仅登记真实 AGY 1.6.4 已确认的原生请求改名映射，严禁做全局后缀增删。
export const AGY_NATIVE_REQUEST_MODEL_MAP: Readonly<Record<string, string>> = {
  "gemini-3.1-pro": "gemini-3.1-pro-preview",
};

export const AGY_UNSUPPORTED_PROTOCOL_EFFORT_MESSAGE =
  "原生 AGY 发送 thinkingBudget 而非 thinkingLevel；当前实际路由目标包含非 Gemini 协议（如 OpenAI Chat / Responses / Anthropic），无法可靠透传档位，已禁止设置（可清除已有档位）";

export interface AgyRouteAccountLike {
  readonly accountId: string;
  readonly protocol: string;
  readonly models: readonly string[];
}

export interface AgyRouteGroupLike {
  readonly modelAlias: string;
  readonly name?: string;
  readonly disabled?: boolean;
  readonly members?: readonly { readonly accountId: string; readonly upstreamModel: string }[];
}

export interface AgyResolvedRoute<A extends AgyRouteAccountLike> {
  readonly account: A | undefined;
  readonly modelId: string;
}

export function resolveAgyRequestModel(modelId: string): string {
  const key = modelId.trim();
  return AGY_NATIVE_REQUEST_MODEL_MAP[key] ?? key;
}

export function isAgyEffortProtocolSupported(protocol: string | undefined): boolean {
  return protocol === "gemini";
}

export function formatAgyUnroutableModelMessage(selectedModel: string, requestModel: string): string {
  if (requestModel !== selectedModel) {
    return `原生 AGY 选择 ${selectedModel} 时实际请求 ${requestModel}，但当前已启用目录无法路由 ${requestModel}；请在目录中补充并启用 ${requestModel}（或配置同名路由组）后再接管`;
  }
  return `模型 ${selectedModel} 不在当前已启用的目录中`;
}

// 与网关路由保持同源：启用组（modelAlias 或 name）优先，其次直连账号，原名未命中时仅剥离单层 pcc/。
export function resolveCatalogRoutesForModel<
  A extends AgyRouteAccountLike,
  G extends AgyRouteGroupLike,
>(
  modelName: string,
  groups: readonly G[],
  accounts: readonly A[],
): { readonly requestedModel: string; readonly matchedGroup: boolean; readonly routes: readonly AgyResolvedRoute<A>[] } {
  const lookup = (target: string) => {
    const group = groups.find((g) => !g.disabled && (g.modelAlias === target || g.name === target));
    if (group) {
      const routes = (group.members ?? []).map((m) => ({
        account: accounts.find((a) => a.accountId === m.accountId && a.models.includes(m.upstreamModel)),
        modelId: m.upstreamModel,
      }));
      return { requestedModel: target, matchedGroup: true, routes };
    }
    const direct = accounts
      .filter((a) => a.models.includes(target))
      .map((account) => ({ account, modelId: target }));
    if (direct.length > 0) {
      return { requestedModel: target, matchedGroup: false, routes: direct };
    }
    return null;
  };
  const exact = lookup(modelName);
  if (exact) return exact;
  if (modelName.startsWith("pcc/") && modelName.length > 4) {
    const stripped = lookup(modelName.slice(4));
    if (stripped) return stripped;
  }
  return { requestedModel: modelName, matchedGroup: false, routes: [] };
}
