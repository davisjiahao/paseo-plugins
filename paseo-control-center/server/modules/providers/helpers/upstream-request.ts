import { hasNonBlankSecret } from "../../../core/redactor";
import {
  isLoopbackUrl,
  normalizeProviderBaseUrl,
  type ProviderCredentialMode,
  type ProviderPathMode,
} from "../../../../shared/provider-presets";
import type { ProviderProtocol, StoredUpstreamAccount } from "../types";

// 改动原因：统一构造上游请求 URL、鉴权头与模式/目标绑定校验；业务背景：消除 gateway.ts 与 rpc.ts 重复拼接逻辑，支撑 PQS-01 完整 API 根、Anthropic Bearer 与 Ollama/LM Studio 环回无凭据闭环；影响范围：server/modules/providers/

export function resolveEffectivePathMode(account: Pick<StoredUpstreamAccount, "pathMode">): ProviderPathMode {
  return account.pathMode ?? "legacy";
}

export function resolveEffectiveCredentialMode(
  account: Pick<StoredUpstreamAccount, "credentialMode">,
): ProviderCredentialMode {
  return account.credentialMode ?? "protocol-default";
}

/** 校验协议、端点与鉴权模式组合是否合法（不读写 Vault） */
export function validateAccountModes(
  protocol: ProviderProtocol,
  baseUrl: string,
  credentialMode: ProviderCredentialMode,
): { ok: true } | { ok: false; code: string; message: string } {
  if (credentialMode === "bearer" && protocol !== "anthropic_messages") {
    return {
      ok: false,
      code: "INVALID_CREDENTIAL_MODE",
      message: "Bearer 鉴权模式仅支持 Anthropic Messages 协议",
    };
  }
  if (credentialMode === "loopback-none" && !isLoopbackUrl(baseUrl)) {
    return {
      ok: false,
      code: "INVALID_CREDENTIAL_MODE",
      message: "无凭据环回模式 (loopback-none) 仅支持 localhost 或 127.0.0.1 / ::1 环回地址",
    };
  }
  return { ok: true };
}

/** 判断更新已有账号时是否修改了协议、规范化目标 URL、路径模式或鉴权模式 */
export function hasTargetChanged(
  prev: Pick<StoredUpstreamAccount, "protocol" | "baseUrl" | "pathMode" | "credentialMode">,
  nextProtocol: ProviderProtocol,
  nextBaseUrl: string,
  nextPathMode: ProviderPathMode,
  nextCredentialMode: ProviderCredentialMode,
): boolean {
  if (prev.protocol !== nextProtocol) return true;
  if (resolveEffectivePathMode(prev) !== nextPathMode) return true;
  if (resolveEffectiveCredentialMode(prev) !== nextCredentialMode) return true;
  try {
    return normalizeProviderBaseUrl(prev.baseUrl) !== normalizeProviderBaseUrl(nextBaseUrl);
  } catch {
    return true; // 改动原因：存量损坏 URL 无法解析时保守判定目标已变，阻止复用旧凭据并允许编辑修复；影响范围：upstream-request.ts
  }
}

/** 判断账号当前是否具备可用凭据（loopback-none 仅校验环回地址，不读取 Vault） */
export function accountHasUsableCredential(
  account: Pick<StoredUpstreamAccount, "authType" | "baseUrl" | "credentialMode" | "secretRef">,
  secrets: { get(ref: string): string | undefined },
): boolean {
  if (account.authType === "api_key" && resolveEffectiveCredentialMode(account) === "loopback-none") {
    return isLoopbackUrl(account.baseUrl);
  }
  return hasNonBlankSecret(secrets.get(account.secretRef));
}

/** 按路径模式基于 URL.pathname 拼接上游动作路径，并单独合并动作级协议查询参数（如 Gemini 流式 alt=sse） */
export function buildUpstreamUrl(
  baseUrl: string,
  encodedPath: string,
  pathMode: ProviderPathMode = "legacy",
  queryParams?: Record<string, string>,
): URL {
  // 改动原因：先剥离动作路径可能携带的 ?query，仅基于 pathname 拼接动作再写入 searchParams，消除 ? 被转义为 %3F 的问题；影响范围：server/modules/providers/
  const url = new URL(baseUrl.trim());
  const basePath = url.pathname.replace(/\/+$/, "");
  const queryStart = encodedPath.indexOf("?"); // 分离动作路径与内置协议查询串
  const rawActionPath = queryStart >= 0 ? encodedPath.slice(0, queryStart) : encodedPath;
  const rawActionQuery = queryStart >= 0 ? encodedPath.slice(queryStart + 1) : "";
  let pathPart = rawActionPath.startsWith("/") ? rawActionPath : `/${rawActionPath}`;
  if (pathMode === "base-relative") {
    if (pathPart.startsWith("/v1beta/")) {
      pathPart = pathPart.slice(7); // /v1beta/models/... -> /models/...
    } else if (pathPart.startsWith("/v1/")) {
      pathPart = pathPart.slice(3); // /v1/chat/completions -> /chat/completions
    }
  } else {
    if (basePath.endsWith("/v1") && pathPart.startsWith("/v1/")) {
      pathPart = pathPart.slice(3); // 避免 basePath 已带 /v1 时拼出 /v1/v1/...
    } else if (basePath.endsWith("/v1beta") && pathPart.startsWith("/v1beta/")) {
      pathPart = pathPart.slice(7); // 避免 basePath 已带 /v1beta 时重复拼接
    }
  }
  url.pathname = `${basePath}${pathPart}`; // 仅写入纯 pathname，确保动作路径不含 query
  if (rawActionQuery) { // 若调用方在 encodedPath 内附带协议查询参数，解析后写入 URL.searchParams
    const actionSearch = new URLSearchParams(rawActionQuery);
    for (const [k, v] of actionSearch.entries()) {
      url.searchParams.set(k, v);
    }
  }
  if (queryParams) { // 显式写入编码器声明的协议查询选项（如 alt=sse）
    for (const [k, v] of Object.entries(queryParams)) {
      url.searchParams.set(k, v);
    }
  }
  return url;
}

/** 按上游协议、authType 与 credentialMode 构造认证头 */
export function buildAuthHeaders(
  account: Pick<StoredUpstreamAccount, "protocol" | "authType" | "credentialMode">,
  token: string,
): Record<string, string> {
  const credentialMode = resolveEffectiveCredentialMode(account);
  if (account.authType === "api_key" && credentialMode === "loopback-none") {
    return {}; // 本机无凭据环回直连：严禁注入任何认证头
  }
  if (account.protocol === "anthropic_messages") {
    if (account.authType === "oauth") {
      return {
        authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
      };
    }
    if (credentialMode === "bearer") {
      return { authorization: `Bearer ${token}` };
    }
    return { "x-api-key": token };
  }
  if (account.protocol === "gemini") {
    if (account.authType === "oauth") {
      return { authorization: `Bearer ${token}` };
    }
    return { "x-goog-api-key": token };
  }
  return { authorization: `Bearer ${token}` };
}
