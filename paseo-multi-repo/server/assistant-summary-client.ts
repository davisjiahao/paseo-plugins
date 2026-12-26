import { sanitizePublicText } from "../shared/redact-secrets";
import {
  PROJECTION_CONTRACT_VERSION,
  YUGUANG_PLUGIN_ID,
  yuguangReadOnlySummarySchema,
  type YuguangReadOnlySummary,
} from "../shared/yuguang-readonly-summary-v1";
import {
  classifyLocalPluginRpcError,
  LocalPluginRpcClient,
  type LocalPluginRpcClientOptions,
} from "./local-plugin-rpc-client";

export const YUGUANG_GET_READONLY_SUMMARY_METHOD = "yuguang.get-readonly-summary" as const;

export type AssistantSummaryInstallState =
  | "ready"
  | "not_installed"
  | "version_mismatch"
  | "unavailable";

export interface AssistantSummaryResult {
  readonly installState: AssistantSummaryInstallState;
  readonly summary: YuguangReadOnlySummary | null;
  readonly reason?: string;
  readonly hostId?: string;
}

export interface AssistantSummaryQueryInput {
  readonly hostId?: string;
  readonly userScope?: string;
  readonly assistantId?: string;
}

export interface AssistantSummaryClientDeps {
  readonly rpcClient?: Pick<LocalPluginRpcClient, "invokePluginRpc" | "resolveHostId">;
  readonly invokePluginRpc?: (
    pluginId: string,
    method: string,
    input: unknown,
    opts?: { readonly timeoutMs?: number },
  ) => Promise<unknown>;
  readonly resolveHostId?: () => Promise<string | undefined>;
  readonly timeoutMs?: number;
}

function normalizeHostId(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\s/?#\0]/.test(trimmed)) return undefined;
  return trimmed;
}

function buildSanitizedReason(raw: unknown, fallback: string): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? "");
  return sanitizePublicText(text, 240) || fallback;
}

/**
 * 余光（paseo-yuguang）v1.1 本机只读摘要消费客户端：
 * - 经本机 Daemon RPC 调用 `paseo-yuguang` 的 `yuguang.get-readonly-summary`；
 * - 彻底 fail-open，绝不抛错阻塞侧栏；
 * - 严格校验 `contractVersion === 1` 与完整 Zod 契约；
 * - 严禁在 `not_installed` / `version_mismatch` / `unavailable` 等异常态伪造 `todoTotal = 0` 或 `trustworthyZero = true`。
 */
export async function readAssistantSummary(
  input: AssistantSummaryQueryInput = {},
  deps: AssistantSummaryClientDeps = {},
): Promise<AssistantSummaryResult> {
  const requestedHostId = normalizeHostId(input.hostId);
  let resolvedHostId = requestedHostId;

  const resolveHostIdSafe = async (): Promise<string | undefined> => {
    if (resolvedHostId) return resolvedHostId;
    try {
      const candidate = deps.resolveHostId
        ? await deps.resolveHostId()
        : deps.rpcClient
          ? await deps.rpcClient.resolveHostId()
          : undefined;
      resolvedHostId = normalizeHostId(candidate);
      return resolvedHostId;
    } catch {
      return undefined;
    }
  };

  const invoker = deps.invokePluginRpc
    ? deps.invokePluginRpc
    : deps.rpcClient
      ? (pluginId: string, method: string, payload: unknown, opts?: { readonly timeoutMs?: number }) =>
          deps.rpcClient!.invokePluginRpc(pluginId, method, payload, opts)
      : null;

  if (!invoker) {
    const hostId = await resolveHostIdSafe();
    return {
      installState: "unavailable",
      summary: null,
      reason: "本地插件 RPC 客户端未初始化",
      ...(hostId ? { hostId } : {}),
    };
  }

  const rpcPayload: Record<string, string> = {};
  if (requestedHostId) rpcPayload.hostId = requestedHostId;
  if (input.userScope?.trim()) rpcPayload.userScope = input.userScope.trim();
  if (input.assistantId?.trim()) rpcPayload.assistantId = input.assistantId.trim();

  let rawResponse: unknown;
  try {
    rawResponse = await invoker(
      YUGUANG_PLUGIN_ID,
      YUGUANG_GET_READONLY_SUMMARY_METHOD,
      rpcPayload,
      deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : undefined,
    );
  } catch (err) {
    const hostId = await resolveHostIdSafe();
    const classified = classifyLocalPluginRpcError(
      err,
      YUGUANG_PLUGIN_ID,
      YUGUANG_GET_READONLY_SUMMARY_METHOD,
    );
    const reason = buildSanitizedReason(classified.rawMessage, "个人助理摘要服务暂不可用");
    if (classified.kind === "plugin_not_installed") {
      return {
        installState: "not_installed",
        summary: null,
        reason,
        ...(hostId ? { hostId } : {}),
      };
    }
    if (classified.kind === "rpc_unsupported") {
      return {
        installState: "version_mismatch",
        summary: null,
        reason,
        ...(hostId ? { hostId } : {}),
      };
    }
    return {
      installState: "unavailable",
      summary: null,
      reason,
      ...(hostId ? { hostId } : {}),
    };
  }

  if (!rawResponse || typeof rawResponse !== "object" || Array.isArray(rawResponse)) {
    const hostId = await resolveHostIdSafe();
    return {
      installState: "unavailable",
      summary: null,
      reason: "个人助理摘要返回非对象载荷",
      ...(hostId ? { hostId } : {}),
    };
  }

  const record = rawResponse as Record<string, unknown>;
  if (
    "contractVersion" in record &&
    record.contractVersion !== PROJECTION_CONTRACT_VERSION
  ) {
    const hostId = await resolveHostIdSafe();
    return {
      installState: "version_mismatch",
      summary: null,
      reason: sanitizePublicText(
        `契约主版本不匹配：期望 v${PROJECTION_CONTRACT_VERSION}，实际 ${String(record.contractVersion)}`,
        200,
      ),
      ...(hostId ? { hostId } : {}),
    };
  }

  const parsed = yuguangReadOnlySummarySchema.safeParse(rawResponse);
  if (!parsed.success) {
    const hostId = await resolveHostIdSafe();
    const firstIssue = parsed.error.issues[0];
    const issueDesc = firstIssue
      ? `${firstIssue.path.join(".") || "<root>"}: ${firstIssue.message}`
      : "摘要结构校验失败";
    return {
      installState: "unavailable",
      summary: null,
      reason: sanitizePublicText(`个人助理摘要校验失败：${issueDesc}`, 240),
      ...(hostId ? { hostId } : {}),
    };
  }

  const summary = parsed.data;
  const effectiveHostId = normalizeHostId(summary.scope?.hostId) ?? (await resolveHostIdSafe());

  if (summary.availability === "not_installed") {
    return {
      installState: "not_installed",
      summary: null,
      reason:
        summary.degradedReasons.length > 0
          ? sanitizePublicText(summary.degradedReasons.join("; "), 240)
          : "个人助理插件未安装或未启用",
      ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
    };
  }

  if (summary.availability === "version_mismatch") {
    return {
      installState: "version_mismatch",
      summary: null,
      reason:
        summary.degradedReasons.length > 0
          ? sanitizePublicText(summary.degradedReasons.join("; "), 240)
          : "个人助理契约版本不匹配",
      ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
    };
  }

  return {
    installState: "ready",
    summary,
    ...(summary.degradedReasons.length > 0
      ? { reason: sanitizePublicText(summary.degradedReasons.join("; "), 240) }
      : {}),
    ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
  };
}

export class AssistantSummaryClient {
  private readonly rpcClient: LocalPluginRpcClient;
  private readonly ownsRpcClient: boolean;
  private readonly timeoutMs?: number;

  constructor(
    options: LocalPluginRpcClientOptions & {
      readonly rpcClient?: LocalPluginRpcClient;
      readonly timeoutMs?: number;
    } = {},
  ) {
    if (options.rpcClient) {
      this.rpcClient = options.rpcClient;
      this.ownsRpcClient = false;
    } else {
      this.rpcClient = new LocalPluginRpcClient({
        ...options,
        clientIdPrefix: options.clientIdPrefix ?? "paseo-multi-repo-yuguang",
      });
      this.ownsRpcClient = true;
    }
    this.timeoutMs = options.timeoutMs;
  }

  warmup(): void {
    this.rpcClient.warmup();
  }

  async getSummary(input: AssistantSummaryQueryInput = {}): Promise<AssistantSummaryResult> {
    return await readAssistantSummary(input, {
      rpcClient: this.rpcClient,
      timeoutMs: this.timeoutMs,
    });
  }

  dispose(): void {
    if (this.ownsRpcClient) {
      this.rpcClient.dispose();
    }
  }
}
