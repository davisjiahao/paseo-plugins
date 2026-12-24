import { hasNonBlankSecret } from "../../core/redactor"; // 与 Vault 管理面统一空白凭据判定
import { VaultError } from "../../core/secrets-vault"; // 瞬态故障恢复重载失败时透传结构化 Vault 错误
import crypto from "node:crypto"; // 引入随机 ID 生成器供账号与路由组创建
import http from "node:http"; // 引入原生 HTTP 客户端执行连通性探测
import https from "node:https"; // 引入原生 HTTPS 客户端执行连通性探测
import { isLoopbackUrl, validateProviderBaseUrl } from "../../../shared/provider-presets"; // 环回无凭据与统一 Base URL 安全校验
import type { ModuleContext } from "../../core/module-context"; // 引入 T0 冻结上下文
import {
  type DiscoverModelsErrorCode,
  oauthCancelRpc,
  oauthStartRpc,
  oauthStatusRpc,
  oauthSubmitCallbackRpc,
  providersDeleteAccountRpc,
  providersDeleteGroupRpc,
  providersDiscoverModelsRpc,
  providersDebugBridgeRpc, // P4-A：协议转换调试台 RPC
  providersGatewayEventsRpc,
  providersGetQuotasRpc,
  providersListRpc,
  providersPreviewGroupRpc, // B1a：只读路由组干跑预览 RPC
  providersProbeDraftRpc, // B1a：未落盘供应商草稿连通性探测 RPC
  providersTestAccountRpc,
  providersTestGroupRpc, // 改动原因：引入新增路由组试跑 RPC 契约；影响范围：providers/rpc.ts
  providersToggleAccountRpc,
  providersToggleGroupRpc, // B1a：轻量启停路由组 RPC
  providersUpsertAccountRpc,
  providersUpsertGroupRpc,
} from "../../../shared/rpc"; // 引入 Providers & OAuth RPC 契约
import {
  containsCredentialValue,
  discoverUpstreamModels,
  isolateAccountModelFields,
  redactCredentialText,
  validateDiscoveryBaseUrl,
} from "./helpers/model-discovery"; // PQS-02/04B/05A 只读模型发现、元数据归一化与全编码凭据隔离
import {
  isOfficialKimiCodeBaseUrl,
  withKimiCodeMetadata,
} from "./helpers/kimi-code-metadata"; // 改动原因：无本机 Magpie 缓存时仍为官方 Kimi Code 已核实型号补全缺项（零写盘）；影响范围：providers/rpc.ts
import {
  enrichAccountModelMetadata,
  loadMagpieModelCatalog,
} from "./helpers/model-metadata-catalog"; // 改动原因：在 list 与 discover_models 只读出口接入 Magpie 目录与别名补全（零写盘）；影响范围：providers/rpc.ts
import {
  accountHasUsableCredential,
  buildAuthHeaders,
  buildUpstreamUrl,
  hasTargetChanged,
  resolveEffectiveCredentialMode,
  resolveEffectivePathMode,
  validateAccountModes,
} from "./helpers/upstream-request"; // 复用与网关一致的 URL/鉴权/目标绑定规则
import { rememberPaseoApi, syncTakenOverAgents } from "./agent-sync"; // 账号与路由组目录变更后同步已接管 Agent 并刷新 Paseo 全工作区目录
import type { OAuthService, ProvidersStore } from "./oauth/service"; // 引入状态存储与 OAuth 服务
import type { ProviderQuotaService } from "./quota"; // 引入脱敏剩余额度查询服务
import { type ProvidersGateway, resolveRoutingGroupPlan } from "./router/gateway"; // 改动原因：复用网关共享路由计划解析纯函数与网关流水句柄；影响范围：providers/rpc.ts
import { validateSafeRegexPattern } from "./router/middleware"; // 引入统一安全正则校验（防语法错误与 ReDoS）
import type { ProvidersModuleOptions, StoredRoutingGroup, StoredRoutingGroupMember, StoredUpstreamAccount } from "./types"; // 引入持久化账号、路由组与模块选项结构

// 改动原因：实现 M1 全部管理面 RPC（pcc.providers.* 与 pcc.oauth.*）；业务背景：统一经 AccountCommitMutex 串行修改账号、保护凭据仅落 SecretsVault 且连通探测绝不偷偷变更启停态（03 §3.2B/§4.2.2 / TC-013..015）；影响范围：server/modules/providers/

class GroupValidationError extends Error { // 改动原因：在 store.mutate 锁内校验失败时中止原子写入且零落盘；影响范围：providersUpsertGroupRpc
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function resolveProbeTarget( // 改动原因：抽取共享探测前置鉴权与 URL 安全校验，供 test_account 与 test_group 复用；影响范围：providers/rpc.ts
  acct: StoredUpstreamAccount,
  ctx: ModuleContext,
): { ok: true; token: string } | { ok: false; message: string } {
  const isLoopbackNone = acct.authType === "api_key" && resolveEffectiveCredentialMode(acct) === "loopback-none";
  let token = "";
  if (isLoopbackNone) {
    if (!isLoopbackUrl(acct.baseUrl)) {
      return { ok: false, message: "无凭据环回模式仅允许环回地址" };
    }
  } else {
    const secret = ctx.secrets.get(acct.secretRef);
    if (!hasNonBlankSecret(secret)) { // 取值后再验证，防止并发换成空白值时仍转发
      return { ok: false, message: "凭据库中缺少该账号凭据" };
    }
    token = secret;
  }
  if (!validateProviderBaseUrl(acct.baseUrl).ok || containsCredentialValue(acct.baseUrl, ctx.redactor, [token])) {
    return {
      ok: false,
      message: "该账号当前目标地址不符合安全规范（含凭据、查询参数、片段或无效端口），请编辑并保存合法地址后重试",
    };
  }
  return { ok: true, token };
}

async function runWithAccountLocks<T>( // 改动原因：按升序去重 accountId 依次获取 AccountCommitMutex，防止并发死锁与幽灵成员；影响范围：providersUpsertGroupRpc
  store: ProvidersStore,
  accountIds: string[],
  fn: () => Promise<T>,
): Promise<T> {
  const runAt = (idx: number): Promise<T> =>
    idx >= accountIds.length ? fn() : store.mutex.run(accountIds[idx]!, () => runAt(idx + 1));
  return runAt(0);
}

function probeUpstreamAccount( // 对目标账号发起单次连通性探测（严格不修改启停/状态）
  account: StoredUpstreamAccount,
  token: string,
  model?: string,
  timeoutMs = 5_000,
  probeTransport?: ProvidersModuleOptions["probeTransport"], // 改动原因：支持受控测试传输接缝拦截发网；影响范围：providers/rpc.ts
): Promise<{ ok: boolean; statusCode?: number; message: string }> {
  if (!validateProviderBaseUrl(account.baseUrl).ok) {
    return Promise.resolve({
      ok: false,
      message: "该账号当前目标地址不符合安全规范（含凭据、查询参数、片段或无效端口），请编辑并保存合法地址后重试",
    }); // 改动原因：探测边界兜底拒绝存量不合规目标，禁止发起上游请求或拼接旧 query；影响范围：providers/rpc.ts
  }
  const isGemini = account.protocol === "gemini";
  const probeModel = model || account.models[0] || "mock-model";
  const encodedPath =
    account.protocol === "openai_chat"
      ? "/v1/chat/completions"
      : account.protocol === "openai_responses"
        ? "/v1/responses"
        : account.protocol === "anthropic_messages"
          ? "/v1/messages"
          : `/v1beta/models/${encodeURIComponent(probeModel)}:generateContent`;

  const bodyObj =
    account.protocol === "openai_chat"
      ? { model: probeModel, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }
      : account.protocol === "openai_responses"
        ? { model: probeModel, input: "ping", max_output_tokens: 1, stream: false }
        : account.protocol === "anthropic_messages"
          ? { model: probeModel, max_tokens: 1, messages: [{ role: "user", content: "ping" }], stream: false }
          : { contents: [{ role: "user", parts: [{ text: "ping" }] }] };

  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...buildAuthHeaders(account, token),
  };
  if (account.protocol === "anthropic_messages") {
    headers["anthropic-version"] = "2023-06-01";
  }

  const url = buildUpstreamUrl(account.baseUrl, encodedPath, resolveEffectivePathMode(account));
  if (probeTransport) { // 改动原因：测试注入传输接缝时交由受控接缝执行并返回，不向公网发包；影响范围：providers/rpc.ts
    return probeTransport({ account, url, headers, body: bodyObj, timeoutMs });
  }
  const payload = Buffer.from(JSON.stringify(bodyObj), "utf8");
  headers["content-length"] = String(payload.byteLength);
  const client = url.protocol === "https:" ? https : http;

  return new Promise((resolve) => {
    const req = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers,
      },
      (res) => {
        res.resume();
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 200 && statusCode < 300) {
          resolve({ ok: true, statusCode, message: "连通探测成功" });
        } else {
          resolve({ ok: false, statusCode, message: `上游返回 HTTP ${statusCode}` });
        }
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("PROBE_TIMEOUT"));
    });
    req.on("error", (err) => {
      resolve({ ok: false, message: err.message });
    });
    req.write(payload);
    req.end();
  });
}

function normalizeGroupMember(member: StoredRoutingGroupMember): StoredRoutingGroupMember { // 规范化路由组成员并仅保留已声明的可选扩展字段
  return {
    accountId: member.accountId,
    upstreamModel: member.upstreamModel,
    ...(member.weight !== undefined ? { weight: member.weight } : {}),
    ...(member.rpmLimit !== undefined ? { rpmLimit: member.rpmLimit } : {}),
    ...(member.tpmLimit !== undefined ? { tpmLimit: member.tpmLimit } : {}),
    ...(member.maxConcurrency !== undefined ? { maxConcurrency: member.maxConcurrency } : {}),
    ...(member.capabilities !== undefined &&
    (member.capabilities.vision !== undefined || member.capabilities.maxContextTokens !== undefined)
      ? {
          capabilities: {
            ...(member.capabilities.vision !== undefined ? { vision: member.capabilities.vision } : {}),
            ...(member.capabilities.maxContextTokens !== undefined
              ? { maxContextTokens: member.capabilities.maxContextTokens }
              : {}),
          },
        }
      : {}),
  };
}

function toRoutingGroupView(g: StoredRoutingGroup) { // 序列化路由组只读视图（兼容缺省旧配置）
  return {
    groupId: g.groupId,
    name: g.name,
    modelAlias: g.modelAlias,
    disabled: Boolean(g.disabled),
    ...(g.strategy !== undefined ? { strategy: g.strategy } : {}),
    ...(g.maxAttempts !== undefined ? { maxAttempts: g.maxAttempts } : {}),
    ...(g.modelRewriteRules !== undefined ? { modelRewriteRules: g.modelRewriteRules.map((r) => ({ pattern: r.pattern, replacement: r.replacement })) } : {}),
    ...(g.outboundPolicy !== undefined ? { outboundPolicy: { ...g.outboundPolicy, ...(g.outboundPolicy.customPatterns ? { customPatterns: [...g.outboundPolicy.customPatterns] } : {}) } } : {}),
    members: g.members.map(normalizeGroupMember),
  };
}

export function registerProvidersRpcHandlers( // 向 Paseo 宿主注册全部 Providers 与 OAuth 管理面 RPC
  ctx: ModuleContext,
  store: ProvidersStore,
  oauth: OAuthService,
  options: ProvidersModuleOptions = {},
  gateway?: ProvidersGateway,
  quota?: ProviderQuotaService,
): void {
  const { server } = ctx;

  server.handle(providersListRpc, async () => { // 1. 列出全部脱敏账号与路由组（补全结果单独返回，避免账号编辑时把推断值写入配置）
    const section = store.getHotSection();
    const catalog = loadMagpieModelCatalog({ homeDir: ctx.paths.homeDir() });
    return {
      ok: true as const,
      accounts: section.accounts.map((acct) => {
        const view = store.toAccountView(acct);
        // 先经本机 Magpie 目录/别名补全，再叠加官方 Kimi Code 缺项补全；无本机缓存时仍补齐 k3.2-flash 且绝不写回
        let magpieResolved = view.modelMetadata;
        if (catalog.loaded) {
          const isLoopbackNone = acct.authType === "api_key" && view.credentialMode === "loopback-none";
          const accountSecrets = [
            isLoopbackNone ? undefined : ctx.secrets.get(acct.secretRef),
            acct.refreshSecretRef ? ctx.secrets.get(acct.refreshSecretRef) : undefined,
          ];
          magpieResolved = enrichAccountModelMetadata({
            models: view.models,
            modelMetadata: view.modelMetadata,
            catalog,
            isUnsafeText: (text) => containsCredentialValue(text, ctx.redactor, accountSecrets),
          });
        }
        const resolved = withKimiCodeMetadata(view.baseUrl, view.models, magpieResolved);
        // 接管预览仅认可已配置的能力与 Kimi 官方补全。沿用脱敏视图，避免返回原始账号字段。
        const official = isOfficialKimiCodeBaseUrl(acct.baseUrl);
        const verified = official && catalog.loaded
          ? withKimiCodeMetadata(view.baseUrl, view.models, view.modelMetadata)
          : resolved;
        const kimiEnriched = official && JSON.stringify(verified) !== JSON.stringify(view.modelMetadata);
        return {
          ...view,
          takeoverEligible: !acct.disabled && accountHasUsableCredential(acct, ctx.secrets),
          ...(kimiEnriched ? { takeoverModelMetadata: verified } : {}),
          ...(catalog.loaded || kimiEnriched ? { resolvedModelMetadata: resolved } : {}),
        };
      }),
      groups: section.groups.map(toRoutingGroupView),
    };
  });

  server.handle(providersGetQuotasRpc, async (input) => { // 1.5 只读查询脱敏剩余额度与余额（官方白名单、内存单飞缓存）
    if (!quota) {
      return {
        ok: true as const,
        fetchedAt: new Date(ctx.clock.now()).toISOString(),
        quotas: {},
      };
    }
    const result = await quota.getQuotas({
      accountIds: input.accountIds,
      forceRefresh: input.forceRefresh,
    });
    return {
      ok: true as const,
      fetchedAt: result.fetchedAt,
      quotas: result.quotas,
    };
  });

  type ResolvedDiscoveryAuth =
    | {
        ok: true;
        pathMode: "legacy" | "base-relative";
        credentialMode: "protocol-default" | "bearer" | "loopback-none";
        authType: "api_key" | "oauth";
        token: string;
      }
    | { ok: false; code: DiscoverModelsErrorCode; message: string };

  const resolveDiscoveryDraftAuth = async (input: { // 共享只读模型发现与草稿探测的 URL/模式/同目标 Vault 复用校验（严格零落盘，防跨目标凭据偷渡）
    protocol: StoredUpstreamAccount["protocol"];
    baseUrl: string;
    pathMode?: "legacy" | "base-relative";
    credentialMode?: "protocol-default" | "bearer" | "loopback-none";
    accountId?: string;
    apiKey?: string;
  }): Promise<ResolvedDiscoveryAuth> => {
    const urlCheck = validateDiscoveryBaseUrl(input.baseUrl);
    if (!urlCheck.ok) {
      return urlCheck;
    }

    const resolveModesAndAuth = (
      existing: StoredUpstreamAccount | undefined,
    ): ResolvedDiscoveryAuth => {
      const pathMode = input.pathMode ?? (existing ? resolveEffectivePathMode(existing) : "legacy");
      const credentialMode =
        input.credentialMode ?? (existing ? resolveEffectiveCredentialMode(existing) : "protocol-default");

      if (credentialMode === "bearer" && input.protocol !== "anthropic_messages") {
        return {
          ok: false,
          code: "UNSUPPORTED",
          message: "Bearer 鉴权模式仅支持 Anthropic Messages 协议",
        };
      }
      if (credentialMode === "loopback-none" && !isLoopbackUrl(input.baseUrl)) {
        return {
          ok: false,
          code: "INVALID_TARGET",
          message: "无凭据环回模式 (loopback-none) 仅支持 localhost 或 127.0.0.1 / ::1 环回地址",
        };
      }

      if (credentialMode === "loopback-none") {
        return { ok: true, pathMode, credentialMode, authType: "api_key", token: "" };
      }

      if (input.apiKey !== undefined) {
        if (!hasNonBlankSecret(input.apiKey)) {
          return { ok: false, code: "API_KEY_REQUIRED", message: "API Key 不能为空白" };
        }
        return { ok: true, pathMode, credentialMode, authType: "api_key", token: input.apiKey };
      }

      if (!existing) {
        return { ok: false, code: "API_KEY_REQUIRED", message: "请填写 API Key 后再拉取模型列表" };
      }

      // 安全边界：仅允许在同协议、同规范化 baseUrl、同路径模式与同鉴权模式下复用既有账号 Vault 凭据，阻断跨目标偷渡
      const targetChanged = hasTargetChanged(existing, input.protocol, input.baseUrl, pathMode, credentialMode);
      if (targetChanged) {
        return {
          ok: false,
          code: "API_KEY_REQUIRED",
          message: "修改上游地址、协议、路径模式或鉴权模式后必须重新输入 API Key，禁止复用旧目标凭据",
        };
      }

      const secret = ctx.secrets.get(existing.secretRef);
      if (!hasNonBlankSecret(secret)) {
        return { ok: false, code: "API_KEY_REQUIRED", message: "该账号尚未配置有效 API Key，请先输入凭据" };
      }
      return { ok: true, pathMode, credentialMode, authType: existing.authType, token: secret };
    };

    const resolved: ResolvedDiscoveryAuth = input.accountId
      ? await store.mutex.run(input.accountId, async () => { // 仅在锁内原子读取同账号快照与 Vault 凭据，释放锁后再发网络请求
          const existing = store.getAccountSnapshot(input.accountId!);
          if (!existing) {
            return { ok: false as const, code: "INVALID_TARGET" as const, message: `未找到账号: ${input.accountId}` };
          }
          return resolveModesAndAuth(existing);
        })
      : resolveModesAndAuth(undefined);

    if (!resolved.ok) {
      return resolved;
    }

    if (containsCredentialValue(input.baseUrl, ctx.redactor, [resolved.token])) {
      return {
        ok: false as const,
        code: "INVALID_TARGET" as const,
        message: "Base URL 不得包含认证凭据",
      }; // 改动原因：模型发现与探测目标地址禁止携带任何凭据明文或编码变体；影响范围：providers/rpc.ts
    }
    return resolved;
  };

  server.handle(providersDiscoverModelsRpc, async (input) => { // PQS-02：只读拉取目标上游模型列表（按快照绑定凭据、零落盘、禁重定向）
    const resolved = await resolveDiscoveryDraftAuth(input);
    if (!resolved.ok) {
      return resolved;
    }

    const discovered = await discoverUpstreamModels({
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      pathMode: resolved.pathMode,
      credentialMode: resolved.credentialMode,
      authType: resolved.authType,
      token: resolved.token,
      redactor: ctx.redactor,
      limits: {
        timeoutMs: options.discoveryTimeoutMs,
        maxPages: options.discoveryMaxPages,
        maxBytes: options.discoveryMaxBytes,
        maxModels: options.discoveryMaxModels,
      },
    });
    if (!discovered.ok) {
      return discovered;
    }
    const catalog = loadMagpieModelCatalog({ homeDir: ctx.paths.homeDir() });
    const discoveredIds = discovered.models.map((m) => m.id);
    const magpieResolved = catalog.loaded
      ? enrichAccountModelMetadata({
          models: discoveredIds,
          modelMetadata: discovered.models,
          catalog,
          isUnsafeText: (text) => containsCredentialValue(text, ctx.redactor, [resolved.token]),
        })
      : discovered.models;
    // 展示侧补全与 raw discovered.models 严格分离，避免勾选/保存把推断值写回配置
    const resolvedMetadata = withKimiCodeMetadata(input.baseUrl, discoveredIds, magpieResolved);
    const kimiEnriched =
      !catalog.loaded &&
      isOfficialKimiCodeBaseUrl(input.baseUrl) &&
      JSON.stringify(resolvedMetadata) !== JSON.stringify(discovered.models);
    if (!catalog.loaded && !kimiEnriched) {
      return discovered;
    }
    return {
      ...discovered,
      resolvedModelMetadata: resolvedMetadata,
    };
  });

  server.handle(providersProbeDraftRpc, async (input) => { // B1a：未落盘供应商草稿连通性探测（零落盘、禁重定向、超时 <=10s、全编码凭据脱敏）
    const startMs = ctx.clock.monotonicNow();
    const resolved = await resolveDiscoveryDraftAuth(input);
    if (!resolved.ok) {
      return {
        ok: false,
        latencyMs: Math.max(0, Math.round(ctx.clock.monotonicNow() - startMs)),
        discoveredCount: 0,
        sampleModels: [],
        errorCode: resolved.code,
        message: redactCredentialText(resolved.message, ctx.redactor, [input.apiKey]),
      };
    }

    const cappedTimeoutMs = Math.min(options.discoveryTimeoutMs ?? 10_000, 10_000); // 探测超时硬上限 <=10s
    const discovered = await discoverUpstreamModels({
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      pathMode: resolved.pathMode,
      credentialMode: resolved.credentialMode,
      authType: resolved.authType,
      token: resolved.token,
      redactor: ctx.redactor,
      limits: {
        timeoutMs: cappedTimeoutMs,
        maxPages: options.discoveryMaxPages,
        maxBytes: options.discoveryMaxBytes,
        maxModels: options.discoveryMaxModels,
      },
    });
    const latencyMs = Math.max(0, Math.round(ctx.clock.monotonicNow() - startMs));
    if (!discovered.ok) {
      return {
        ok: false,
        latencyMs,
        discoveredCount: 0,
        sampleModels: [],
        errorCode: discovered.code,
        message: redactCredentialText(discovered.message, ctx.redactor, [input.apiKey, resolved.token]),
      };
    }

    const sampleModels = discovered.models.slice(0, 10).map((m) => m.id);
    return {
      ok: true,
      latencyMs,
      discoveredCount: discovered.models.length,
      sampleModels,
      message: discovered.models.length > 0 ? `连接成功，发现 ${discovered.models.length} 个模型` : "连接成功，上游未返回模型列表",
    };
  });

  server.handle(providersUpsertAccountRpc, async (input, handlerCtx) => { // 2. 新增或更新 API Key/中转账号（版本化 Vault 引用原子提交，改目标禁复用旧 Key）
    rememberPaseoApi(ctx, handlerCtx?.paseo);
    const accountId = input.accountId ?? `acct_${crypto.randomBytes(5).toString("hex")}`;
    const trimmedBaseUrl = input.baseUrl.trim();

    return store.mutex.run(accountId, async () => {
      const existing = store.getAccountSnapshot(accountId);
      if (existing && existing.authType !== "api_key") {
        return { ok: false as const, code: "INVALID_ACCOUNT_TYPE", message: "OAuth 账号不支持通过 API Key 表单保存" };
      }

      // 改动原因：服务端保存入口与发现共用 validateProviderBaseUrl，防直接 RPC 调用绕过前端或契约校验；影响范围：server/modules/providers/rpc.ts
      const urlCheck = validateProviderBaseUrl(trimmedBaseUrl);
      if (!urlCheck.ok) {
        return urlCheck;
      }

      const nextPathMode = input.pathMode ?? (existing ? resolveEffectivePathMode(existing) : "legacy");
      const nextCredentialMode =
        input.credentialMode ?? (existing ? resolveEffectiveCredentialMode(existing) : "protocol-default");

      const modeCheck = validateAccountModes(input.protocol, trimmedBaseUrl, nextCredentialMode);
      if (!modeCheck.ok) {
        return modeCheck;
      }

      if (ctx.secrets.getLastError()) {
        // 改动原因：若前次写前预检曾记录可恢复的权限错误，在普通重试进入读写前先重载校验 Vault 以便瞬态故障解除后自愈；影响范围：providersUpsertAccountRpc
        const reloaded = await ctx.secrets.reload();
        if (!reloaded.ok) {
          throw new VaultError(reloaded.code, reloaded.message);
        }
      }

      if (!existing && nextCredentialMode !== "loopback-none" && !input.apiKey) {
        return { ok: false as const, code: "API_KEY_REQUIRED", message: "新增 API Key 账号必须提供 apiKey" };
      }
      if (existing) {
        const targetChanged = hasTargetChanged(
          existing,
          input.protocol,
          trimmedBaseUrl,
          nextPathMode,
          nextCredentialMode,
        );
        if (targetChanged && nextCredentialMode !== "loopback-none" && !input.apiKey) {
          return {
            ok: false as const,
            code: "API_KEY_REQUIRED",
            message: "修改上游地址、协议、路径模式或鉴权模式时必须重新输入 API Key，禁止复用旧目标凭据",
          };
        }
        if (
          input.disabled === false &&
          nextCredentialMode !== "loopback-none" &&
          !input.apiKey &&
          !hasNonBlankSecret(ctx.secrets.get(existing.secretRef))
        ) { // 缺少有效 Key 的待补凭据账号禁止通过编辑直接启用（QI-02 CONTRACT3）
          return { ok: false as const, code: "API_KEY_REQUIRED", message: "该账号尚未配置有效 API Key，请先填写 API Key 后再启用" };
        }
      }

      const isolationSecrets = [
        input.apiKey,
        existing ? ctx.secrets.get(existing.secretRef) : undefined,
        existing?.refreshSecretRef ? ctx.secrets.get(existing.refreshSecretRef) : undefined,
      ];
      // 改动原因：保存入口拒绝在 baseUrl 中携带凭据或编码变体，并对普通展示 label 执行同源凭据脱敏；影响范围：providersUpsertAccountRpc
      if (containsCredentialValue(trimmedBaseUrl, ctx.redactor, isolationSecrets)) {
        return { ok: false as const, code: "INVALID_TARGET", message: "Base URL 不得包含认证凭据" };
      }
      const safeLabel = redactCredentialText(input.label, ctx.redactor, isolationSecrets) || "****";

      // 改动原因：版本化写入新 secretRef 再原子提交 ConfigStore，写失败回滚暂存引用，提交成功后才回收不再被引用的旧引用（含切入 loopback-none 时退役未版本化与版本化引用）；影响范围：server/modules/providers/rpc.ts
      const defaultSecretRef = `provider:${accountId}:api_key`;
      const loopbackSecretRef = `provider:${accountId}:loopback_none`; // 环回免 Key 专用占位引用，避免与未版本化 API Key 引用同名导致跳过退役
      let stagedSecretRef: string | undefined;
      let retireSecretRef: string | undefined;
      let nextSecretRef = existing ? existing.secretRef : defaultSecretRef;

      if (nextCredentialMode === "loopback-none") {
        nextSecretRef = loopbackSecretRef; // 切为环回免 Key 时使用独立无 Vault 实体引用
        if (existing && existing.secretRef !== loopbackSecretRef) {
          retireSecretRef = existing.secretRef; // 提交成功后回收实际退役的旧未版本化或版本化 Vault 引用
        }
      } else if (input.apiKey) {
        // 凭据所有权与加锁约束：必须在 store.mutex(accountId) 内先写入版本化暂存键（:v<epoch>）再提交 store.mutate；
        // QuickImportService 孤立键回收仅扫描未版本化导入键（:api_key）且先取得同一 accountId 互斥锁复核热快照，绝不误删此处的轮换暂存键
        if (existing) {
          const nextEpoch = existing.credentialEpoch + 1;
          let versionedRef = `provider:${accountId}:api_key:v${nextEpoch}`;
          if (versionedRef === existing.secretRef) {
            versionedRef = `${versionedRef}-${crypto.randomBytes(2).toString("hex")}`;
          }
          stagedSecretRef = versionedRef;
          nextSecretRef = versionedRef;
          retireSecretRef = existing.secretRef;
        } else {
          stagedSecretRef = defaultSecretRef; // 首次创建保持 provider:${accountId}:api_key 兼容存量引用约定
          nextSecretRef = defaultSecretRef;
        }
        await ctx.secrets.set(stagedSecretRef, "api_key", input.apiKey);
      }

      let saved!: StoredUpstreamAccount;
      let previousAccount: StoredUpstreamAccount | undefined; // 保留变更前完整账号快照，供免 Key 退役失败且证实 old Vault 仍存在时补偿
      try {
        await store.mutate((section) => {
          const idx = section.accounts.findIndex((a) => a.accountId === accountId);
          if (idx >= 0) {
            const prev = section.accounts[idx]!;
            previousAccount = structuredClone(prev); // 捕获变更前完整旧绑定
            const {
              modelMetadata: _droppedPrevMetadata,
              pendingRetireSecretRefs: _droppedPendingRetire,
              ...prevWithoutMetadata
            } = prev;
            const targetChanged = hasTargetChanged(
              prev,
              input.protocol,
              trimmedBaseUrl,
              nextPathMode,
              nextCredentialMode,
            );
            const rawNextModels = input.models !== undefined ? [...input.models] : prev.models;
            const rawNextMetadata =
              input.modelMetadata !== undefined
                ? input.modelMetadata
                : targetChanged
                  ? []
                  : prev.modelMetadata;
            // 改动原因：普通持久化边界隔离模型 ID 与显示名中的认证凭据，同时保留有效模型；影响范围：providersUpsertAccountRpc
            const isolated = isolateAccountModelFields({
              models: rawNextModels,
              modelMetadata: rawNextMetadata,
              redactor: ctx.redactor,
              secrets: isolationSecrets,
            });
            const nextModels = isolated.models;
            const nextModelMetadata = isolated.modelMetadata;
            const credentialChanged =
              Boolean(input.apiKey) || resolveEffectiveCredentialMode(prev) !== nextCredentialMode;
            const nextDisabled = input.disabled !== undefined ? input.disabled : prev.disabled;
            // 改动原因：PQS-05D 切入环回免 Key 时将待退役旧引用随安全模式一同首次落盘，防止删除+补偿双失败后普通或重启重试遗漏退役；影响范围：providersUpsertAccountRpc
            const pendingSet = new Set<string>(prev.pendingRetireSecretRefs ?? []);
            if (nextCredentialMode === "loopback-none" && retireSecretRef && retireSecretRef !== nextSecretRef) {
              pendingSet.add(retireSecretRef);
            }
            pendingSet.delete(nextSecretRef);
            const nextPendingRetire = [...pendingSet];
            saved = {
              ...prevWithoutMetadata,
              label: safeLabel,
              protocol: input.protocol,
              baseUrl: trimmedBaseUrl,
              ...(prev.pathMode !== undefined || input.pathMode !== undefined ? { pathMode: nextPathMode } : {}),
              ...(prev.credentialMode !== undefined || input.credentialMode !== undefined
                ? { credentialMode: nextCredentialMode }
                : {}),
              secretRef: nextSecretRef, // 改动原因：环回免 Key 统一写入 loopbackSecretRef 以便退役原未版本化/版本化引用；影响范围：providers/rpc.ts
              models: nextModels,
              ...(nextModelMetadata.length > 0 ? { modelMetadata: nextModelMetadata } : {}),
              ...(nextPendingRetire.length > 0 ? { pendingRetireSecretRefs: nextPendingRetire } : {}),
              disabled: nextDisabled,
              state: nextDisabled ? "disabled" : credentialChanged ? "active" : prev.state,
              cooldownUntil: credentialChanged ? null : prev.cooldownUntil,
              consecutiveFailures: credentialChanged ? 0 : prev.consecutiveFailures,
              credentialEpoch: credentialChanged ? prev.credentialEpoch + 1 : prev.credentialEpoch,
            };
            section.accounts[idx] = saved;
          } else {
            const disabled = input.disabled === true;
            // 改动原因：新建账号普通持久化边界同样隔离模型字段中的认证凭据并保留有效模型；影响范围：providersUpsertAccountRpc
            const isolated = isolateAccountModelFields({
              models: input.models ?? [],
              modelMetadata: input.modelMetadata,
              redactor: ctx.redactor,
              secrets: isolationSecrets,
            });
            const nextModels = isolated.models;
            const nextModelMetadata = isolated.modelMetadata;
            saved = {
              accountId,
              label: safeLabel,
              protocol: input.protocol,
              authType: "api_key",
              baseUrl: trimmedBaseUrl,
              ...(input.pathMode !== undefined ? { pathMode: nextPathMode } : {}),
              ...(input.credentialMode !== undefined ? { credentialMode: nextCredentialMode } : {}),
              secretRef: nextSecretRef,
              disabled,
              state: disabled ? "disabled" : "active",
              cooldownUntil: null,
              consecutiveFailures: 0,
              credentialEpoch: 1,
              models: nextModels,
              ...(nextModelMetadata.length > 0 ? { modelMetadata: nextModelMetadata } : {}),
            };
            section.accounts.push(saved);
          }
          return section;
        });
      } catch (err) {
        if (stagedSecretRef) {
          await ctx.secrets.delete(stagedSecretRef).catch(() => undefined); // ConfigStore 写盘失败时回滚删暂存引用，保留旧绑定
        }
        throw err;
      }

      // 改动原因：PQS-05D 对待退役引用严格执行 Vault 删除（含共享引用保护）、严格补偿门禁与删除后 ConfigStore 收口清理；影响范围：providersUpsertAccountRpc
      const mustRetireRefs = [...(saved.pendingRetireSecretRefs ?? [])];
      if (retireSecretRef && mustRetireRefs.includes(retireSecretRef)) {
        // 优先处理本次刚切出的引用，确保首次单点失败未提前删除历史残留时可安全补偿
        mustRetireRefs.sort((a, b) => (a === retireSecretRef ? -1 : b === retireSecretRef ? 1 : 0));
      }
      if (mustRetireRefs.length > 0) {
        const canCompensateToPrevious =
          nextCredentialMode === "loopback-none" &&
          previousAccount !== undefined &&
          previousAccount.secretRef !== loopbackSecretRef &&
          retireSecretRef !== undefined &&
          retireSecretRef !== saved.secretRef;
        const latestSection = store.getHotSection();
        const settledRefs: string[] = [];
        let deletedAnyFromVault = false;

        for (const ref of mustRetireRefs) {
          const stillReferenced = latestSection.accounts.some(
            (a) => a.secretRef === ref || a.refreshSecretRef === ref,
          );
          if (stillReferenced) {
            settledRefs.push(ref); // 仍被其他有效账号持有：不得删除，视为已按共享规则处理
            continue;
          }
          try {
            await ctx.secrets.delete(ref);
            deletedAnyFromVault = true;
            settledRefs.push(ref);
          } catch (deleteErr) {
            // 仅首次切入 loopback-none、尚未删除任何待退役引用且经 Vault 严格权限/完整性校验确认旧引用仍合法存在时补偿恢复原绑定
            if (
              canCompensateToPrevious &&
              !deletedAnyFromVault &&
              ref === retireSecretRef &&
              (await ctx.secrets.verifyRefExistsOnDisk(retireSecretRef))
            ) {
              await store
                .mutate((section) => {
                  const idx = section.accounts.findIndex((a) => a.accountId === accountId);
                  if (idx >= 0) {
                    section.accounts[idx] = previousAccount!;
                  }
                  return section;
                })
                .catch(() => undefined); // 补偿写失败不掩盖原始 Vault 删除异常，且 pendingRetireSecretRefs 已留存供普通与重启重试续作
            }
            throw deleteErr;
          }
        }

        if (settledRefs.length > 0) {
          // 全部待处理引用已确认退役或由他号持有后，清理 pendingRetireSecretRefs；若最后状态写失败则显式抛错，保留安全状态与待清理列表供重试幂等收口
          const settledSet = new Set(settledRefs);
          await store.mutate((section) => {
            const idx = section.accounts.findIndex((a) => a.accountId === accountId);
            if (idx >= 0) {
              const current = section.accounts[idx]!;
              const remaining = (current.pendingRetireSecretRefs ?? []).filter((r) => !settledSet.has(r));
              const { pendingRetireSecretRefs: _dropped, ...rest } = current;
              saved = remaining.length > 0 ? { ...rest, pendingRetireSecretRefs: remaining } : rest;
              section.accounts[idx] = saved;
            }
            return section;
          });
        }
      }

      if (
        nextCredentialMode !== "loopback-none" &&
        retireSecretRef &&
        retireSecretRef !== saved.secretRef &&
        !mustRetireRefs.includes(retireSecretRef)
      ) {
        // 普通 API Key 轮换沿用原有最佳努力回收，仅清理未再被任何账号引用的旧 Vault 引用
        const latestSection = store.getHotSection();
        const stillReferenced = latestSection.accounts.some(
          (a) => a.secretRef === retireSecretRef || a.refreshSecretRef === retireSecretRef,
        );
        if (!stillReferenced) {
          await ctx.secrets.delete(retireSecretRef).catch(() => undefined);
        }
      }

      await syncTakenOverAgents(ctx);
      ctx.emitEvent("providers_changed", `account_upserted:${accountId}`);
      return { ok: true as const, account: store.toAccountView(saved) };
    });
  });

  server.handle(providersDeleteAccountRpc, async (input, handlerCtx) => { // 3. 删除账号并清理 SecretsVault 凭据
    rememberPaseoApi(ctx, handlerCtx?.paseo);
    return store.mutex.run(input.accountId, async () => {
      const existing = store.getAccountSnapshot(input.accountId);
      if (!existing) {
        return { ok: false as const, code: "ACCOUNT_NOT_FOUND", message: `未找到账号: ${input.accountId}` };
      }
      const otherAccounts = store.getHotSection().accounts.filter((a) => a.accountId !== input.accountId);
      const isReferencedByOther = (ref: string): boolean =>
        otherAccounts.some((a) => a.secretRef === ref || a.refreshSecretRef === ref);
      if (!isReferencedByOther(existing.secretRef)) {
        await ctx.secrets.delete(existing.secretRef);
      }
      if (existing.refreshSecretRef && !isReferencedByOther(existing.refreshSecretRef)) {
        await ctx.secrets.delete(existing.refreshSecretRef);
      }
      for (const pendingRef of existing.pendingRetireSecretRefs ?? []) { // 改动原因：PQS-05D 删除账号时同步清理不再被他号持有的待退役旧引用；影响范围：providersDeleteAccountRpc
        if (!isReferencedByOther(pendingRef)) {
          await ctx.secrets.delete(pendingRef);
        }
      }
      if (options.onAfterDeleteAccountSecrets) { // 改动原因：测试屏障钩子，用于校验并发删号与建组在锁上的线性化；影响范围：providersDeleteAccountRpc
        await options.onAfterDeleteAccountSecrets(input.accountId);
      }
      await store.mutate((section) => {
        section.accounts = section.accounts.filter((a) => a.accountId !== input.accountId);
        section.groups = section.groups.map((g) => ({
          ...g,
          members: g.members.filter((m) => m.accountId !== input.accountId),
        }));
        return section;
      });
      await syncTakenOverAgents(ctx);
      ctx.emitEvent("providers_changed", `account_deleted:${input.accountId}`);
      return { ok: true as const, accountId: input.accountId };
    });
  });

  server.handle(providersToggleAccountRpc, async (input, handlerCtx) => { // 4. 在 AccountCommitMutex 内启停账号
    rememberPaseoApi(ctx, handlerCtx?.paseo);
    return store.mutex.run(input.accountId, async () => {
      const existing = store.getAccountSnapshot(input.accountId);
      if (!existing) {
        return { ok: false as const, code: "ACCOUNT_NOT_FOUND", message: `未找到账号: ${input.accountId}` };
      }
      if (!input.disabled && !accountHasUsableCredential(existing, ctx.secrets)) { // 首次填入有效 API Key 前禁止启用（loopback-none 仅校验环回）
        return { ok: false as const, code: "API_KEY_REQUIRED", message: "该账号尚未配置有效 API Key，请先补充凭据后再启用" };
      }
      let updated!: StoredUpstreamAccount;
      await store.mutate((section) => {
        const idx = section.accounts.findIndex((a) => a.accountId === input.accountId);
        const prev = section.accounts[idx]!;
        updated = {
          ...prev,
          disabled: input.disabled,
          state: input.disabled ? "disabled" : prev.state === "disabled" ? "active" : prev.state,
        };
        section.accounts[idx] = updated;
        return section;
      });
      await syncTakenOverAgents(ctx);
      ctx.emitEvent("providers_changed", `account_toggled:${input.accountId}:disabled=${input.disabled}`);
      return { ok: true as const, account: store.toAccountView(updated) };
    });
  });

  server.handle(providersTestAccountRpc, async (input) => { // 5. 只读探测上游连通性（绝不修改账号启停态）
    const startMs = ctx.clock.monotonicNow();
    const acct = store.getAccountSnapshot(input.accountId);
    if (!acct) {
      return { ok: false, latencyMs: 0, message: `未找到账号: ${input.accountId}` };
    }
    const target = resolveProbeTarget(acct, ctx); // 复用共用凭据与 URL 校验
    if (!target.ok) {
      return {
        ok: false,
        latencyMs: Math.max(0, Math.round(ctx.clock.monotonicNow() - startMs)),
        message: target.message,
      };
    }
    const res = await probeUpstreamAccount(acct, target.token, input.model, 5_000, options.probeTransport);
    return {
      ok: res.ok,
      latencyMs: Math.max(0, Math.round(ctx.clock.monotonicNow() - startMs)),
      ...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
      message: redactCredentialText(ctx.redactor.redactString(res.message), ctx.redactor, target.token ? [target.token] : []),
    };
  });

  server.handle(providersTestGroupRpc, async (input) => { // 改动原因：新增路由组试跑 RPC（复用共享 resolveRoutingGroupPlan，probe 仅测首位候选且不改账号状态）；影响范围：providers/rpc.ts
    const section = store.getHotSection(); // 纯内存热读取
    const plan = resolveRoutingGroupPlan(section, "", ctx.clock.now(), ctx.secrets, { groupId: input.groupId });
    if (!plan.foundRoute || !plan.group) {
      return { ok: false as const, code: "GROUP_NOT_FOUND" as const, message: `未找到路由组: ${input.groupId}` };
    }
    const disabled = Boolean(plan.group.disabled);
    const statusReason = plan.statusReason ?? (disabled ? "group_disabled" : "ready");
    const candidates = plan.candidates.map((c) => ({
      accountId: c.account.accountId,
      label: c.account.label,
      protocol: c.account.protocol,
      upstreamModel: c.upstreamModel,
    }));
    const baseResult = {
      ok: true as const,
      groupId: plan.group.groupId,
      modelAlias: plan.group.modelAlias,
      disabled,
      statusReason,
      candidates,
      skipped: plan.skipped,
    };
    if (input.mode === "dry_run" || statusReason !== "ready" || plan.candidates.length === 0) {
      return baseResult; // dry_run 或无可用候选时严格零发网且省略 probe
    }

    const first = plan.candidates[0]!; // 仅探测首位首选可用候选，绝不串探次选
    const startMs = ctx.clock.monotonicNow();
    const target = resolveProbeTarget(first.account, ctx); // 复用同一探测前置校验
    if (!target.ok) {
      return {
        ...baseResult,
        probe: {
          attemptedAccountId: first.account.accountId,
          upstreamModel: first.upstreamModel,
          ok: false,
          latencyMs: Math.max(0, Math.round(ctx.clock.monotonicNow() - startMs)),
          message: ctx.redactor.redactString(target.message),
        },
      };
    }
    const timeoutMs = Math.min(options.probeTimeoutMs ?? 10_000, 10_000); // 单次探测超时严格封顶 10_000ms
    const res = await probeUpstreamAccount(first.account, target.token, first.upstreamModel, timeoutMs, options.probeTransport);
    return {
      ...baseResult,
      probe: {
        attemptedAccountId: first.account.accountId,
        upstreamModel: first.upstreamModel,
        ok: res.ok,
        latencyMs: Math.max(0, Math.round(ctx.clock.monotonicNow() - startMs)),
        ...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
        message: redactCredentialText(ctx.redactor.redactString(res.message), ctx.redactor, target.token ? [target.token] : []), // 脱敏响应消息并覆盖候选自身 token
      },
    };
  });

  server.handle(providersUpsertGroupRpc, async (input, handlerCtx) => { // 6. 新增或更新路由组（升序账号锁 + store.mutate 内原子校验，拒绝时零写盘）
    rememberPaseoApi(ctx, handlerCtx?.paseo);
    const groupId = input.groupId ?? `grp_${crypto.randomBytes(5).toString("hex")}`;
    const lockIds = [...new Set(input.members.map((m) => m.accountId))].sort(); // 升序去重成员 ID 确保与 delete_account/save_account 共享同一互斥边界且无死锁
    try {
      const saved = await runWithAccountLocks(store, lockIds, async () => {
        if (options.onAfterUpsertGroupLock) { // 测试屏障钩子：拿锁后、进 store.mutate 前暂停
          await options.onAfterUpsertGroupLock(lockIds);
        }
        let committed!: StoredRoutingGroup;
        await store.mutate((section) => {
          const accountById = new Map(section.accounts.map((a) => [a.accountId, a])); // 基于锁内最新快照建立账号索引
          for (const member of input.members) { // 1) 校验成员存在性
            if (!accountById.has(member.accountId)) {
              throw new GroupValidationError("INVALID_MEMBER_ACCOUNT", `未找到成员账号: ${member.accountId}`);
            }
          }
          for (const member of input.members) { // 2) 校验成员凭据就绪态
            const acct = accountById.get(member.accountId)!;
            if (!accountHasUsableCredential(acct, ctx.secrets)) {
              throw new GroupValidationError("API_KEY_REQUIRED", `账号 ${acct.label} 尚未配置有效 API Key，首次填入前禁止加入路由组`);
            }
          }
          const nameConflict = section.groups.find((g) => g.name === input.name && g.groupId !== groupId); // 3) 校验路由组名称唯一性
          if (nameConflict) {
            throw new GroupValidationError("DUPLICATE_ROUTING_GROUP", `路由组名称已存在: ${input.name}`);
          }
          const aliasConflict = section.groups.find((g) => g.modelAlias === input.modelAlias && g.groupId !== groupId); // 4) 校验 modelAlias 唯一性防双组抢占别名
          if (aliasConflict) {
            throw new GroupValidationError("GROUP_ALIAS_CONFLICT", `路由组模型别名已存在: ${input.modelAlias}`);
          }
          if (input.members.length === 0) { // 5) 拒绝保存新建或编辑后的空成员路由组
            throw new GroupValidationError("EMPTY_GROUP_MEMBERS", "路由组至少需要包含一个成员账号");
          }
          // 6) 校验模型改写规则与出站脱敏自定义正则（防非法语法与 ReDoS）
          for (const rule of input.modelRewriteRules ?? []) {
            const checked = validateSafeRegexPattern(rule.pattern);
            if (!checked.ok) {
              throw new GroupValidationError("INVALID_REGEX_RULE", `模型改写规则正则无效: ${checked.reason}`);
            }
          }
          for (const pattern of input.outboundPolicy?.customPatterns ?? []) {
            const checked = validateSafeRegexPattern(pattern, { disallowEmptyMatch: true });
            if (!checked.ok) {
              throw new GroupValidationError("INVALID_REGEX_RULE", `出站脱敏自定义正则无效: ${checked.reason}`);
            }
          }
          const idx = section.groups.findIndex((g) => g.groupId === groupId);
          const prev = idx >= 0 ? section.groups[idx]! : undefined;
          const resolvedDisabled = input.disabled !== undefined ? input.disabled : (prev ? Boolean(prev.disabled) : false); // 新建默认 false；编辑省略保留原 disabled；显式传入覆盖
          const resolvedStrategy = input.strategy !== undefined ? input.strategy : prev?.strategy;
          const resolvedMaxAttempts = input.maxAttempts !== undefined ? input.maxAttempts : prev?.maxAttempts;
          const resolvedRewriteRules =
            input.modelRewriteRules !== undefined
              ? input.modelRewriteRules.length > 0
                ? input.modelRewriteRules.map((r) => ({ pattern: r.pattern, replacement: r.replacement }))
                : undefined
              : prev?.modelRewriteRules;
          const resolvedOutboundPolicy =
            input.outboundPolicy !== undefined
              ? {
                  ...(input.outboundPolicy.redactionMode !== undefined ? { redactionMode: input.outboundPolicy.redactionMode } : {}),
                  ...(input.outboundPolicy.customPatterns !== undefined && input.outboundPolicy.customPatterns.length > 0
                    ? { customPatterns: [...input.outboundPolicy.customPatterns] }
                    : {}),
                  ...(input.outboundPolicy.systemPromptPrefix !== undefined && input.outboundPolicy.systemPromptPrefix.length > 0
                    ? { systemPromptPrefix: input.outboundPolicy.systemPromptPrefix }
                    : {}),
                  ...(input.outboundPolicy.systemPromptSuffix !== undefined && input.outboundPolicy.systemPromptSuffix.length > 0
                    ? { systemPromptSuffix: input.outboundPolicy.systemPromptSuffix }
                    : {}),
                  ...(input.outboundPolicy.defaultTemperature !== undefined
                    ? { defaultTemperature: input.outboundPolicy.defaultTemperature }
                    : {}),
                  ...(input.outboundPolicy.defaultReasoningEffort !== undefined
                    ? { defaultReasoningEffort: input.outboundPolicy.defaultReasoningEffort }
                    : {}),
                }
              : prev?.outboundPolicy;
          const hasOutboundPolicyKeys =
            resolvedOutboundPolicy !== undefined && Object.keys(resolvedOutboundPolicy).length > 0;
          committed = {
            groupId,
            name: input.name,
            modelAlias: input.modelAlias,
            disabled: resolvedDisabled,
            ...(resolvedStrategy !== undefined ? { strategy: resolvedStrategy } : {}),
            ...(resolvedMaxAttempts !== undefined ? { maxAttempts: resolvedMaxAttempts } : {}),
            ...(resolvedRewriteRules !== undefined ? { modelRewriteRules: resolvedRewriteRules } : {}),
            ...(hasOutboundPolicyKeys ? { outboundPolicy: resolvedOutboundPolicy } : {}),
            members: input.members.map(normalizeGroupMember),
          };
          if (idx >= 0) section.groups[idx] = committed;
          else section.groups.push(committed);
          return section;
        });
        return toRoutingGroupView(committed);
      });
      await syncTakenOverAgents(ctx);
      ctx.emitEvent("providers_changed", `group_upserted:${groupId}`);
      return { ok: true as const, group: saved };
    } catch (err) {
      if (err instanceof GroupValidationError) {
        return { ok: false as const, code: err.code, message: err.message }; // 校验失败未触及磁盘且不广播事件
      }
      throw err;
    }
  });

  server.handle(providersDeleteGroupRpc, async (input, handlerCtx) => { // 7. 删除路由组
    rememberPaseoApi(ctx, handlerCtx?.paseo);
    const current = store.getHotSection();
    if (!current.groups.some((g) => g.groupId === input.groupId)) {
      return { ok: false as const, code: "GROUP_NOT_FOUND", message: `未找到路由组: ${input.groupId}` };
    }
    await store.mutate((section) => {
      section.groups = section.groups.filter((g) => g.groupId !== input.groupId);
      return section;
    });
    await syncTakenOverAgents(ctx);
    ctx.emitEvent("providers_changed", `group_deleted:${input.groupId}`);
    return { ok: true as const, groupId: input.groupId };
  });

  server.handle(providersToggleGroupRpc, async (input, handlerCtx) => { // 7b. 轻量启停路由组（写锁内仅改 disabled 与 updatedAt，跳过成员有效性全量校验）
    rememberPaseoApi(ctx, handlerCtx?.paseo);
    let targetGroupId = "";
    let targetName = "";
    await store.mutate((section) => {
      const idx = section.groups.findIndex((g) => g.name === input.name);
      if (idx < 0) {
        throw new Error(`未找到路由组: ${input.name}`);
      }
      const prev = section.groups[idx]!;
      targetGroupId = prev.groupId;
      targetName = prev.name;
      section.groups[idx] = {
        ...prev,
        disabled: input.disabled,
        updatedAt: ctx.clock.isoNow(),
      };
      return section;
    });
    await syncTakenOverAgents(ctx);
    ctx.emitEvent("providers_changed", `group_toggled:${targetGroupId}:disabled=${input.disabled}`);
    return { ok: true as const, name: targetName, disabled: input.disabled };
  });

  server.handle(providersPreviewGroupRpc, async (input) => { // 7c. 纯只读未落盘路由组干跑预览（复用网关同源 resolveRoutingGroupPlan，零落盘零副作用）
    const section = store.getHotSection();
    const nowMs = ctx.clock.now();
    const syntheticGroupId = "__preview_draft_group__";
    // 构造临时只读分区并委托网关同源 resolveRoutingGroupPlan 求值，确保状态与冷却判定 100% 一致
    const previewPlan = resolveRoutingGroupPlan(
      {
        accounts: section.accounts,
        groups: [
          {
            groupId: syntheticGroupId,
            name: input.name?.trim() || syntheticGroupId,
            modelAlias: input.modelAlias?.trim() || syntheticGroupId,
            disabled: false,
            members: input.members.map((m) => ({ accountId: m.accountId, upstreamModel: m.upstreamModel })),
          },
        ],
      },
      "",
      nowMs,
      ctx.secrets,
      { groupId: syntheticGroupId },
    );

    const accountById = new Map(section.accounts.map((a) => [a.accountId, a]));
    const resolvedChain: Array<{
      index: number;
      accountId: string;
      accountLabel?: string;
      upstreamModel: string;
      status: "ready" | "cooldown" | "disabled" | "missing_cred" | "not_found";
      cooldownSec?: number;
      willSkip: boolean;
      reason?: string;
    }> = [];
    const duplicateIndices: number[] = [];
    const seenPairs = new Set<string>();

    let candIdx = 0;
    let skipIdx = 0;
    for (let index = 0; index < input.members.length; index += 1) {
      const member = input.members[index]!;
      const pairKey = `${member.accountId}\0${member.upstreamModel.trim()}`;
      if (seenPairs.has(pairKey)) {
        duplicateIndices.push(index);
      } else {
        seenPairs.add(pairKey);
      }

      const acct = accountById.get(member.accountId);
      const safeLabel = acct ? store.toAccountView(acct).label : undefined;
      const nextCandidate = previewPlan.candidates[candIdx];
      if (
        nextCandidate &&
        nextCandidate.account.accountId === member.accountId &&
        nextCandidate.upstreamModel === member.upstreamModel
      ) {
        candIdx += 1;
        resolvedChain.push({
          index,
          accountId: member.accountId,
          ...(safeLabel !== undefined ? { accountLabel: safeLabel } : {}),
          upstreamModel: member.upstreamModel,
          status: "ready",
          willSkip: false,
        });
        continue;
      }

      const nextSkip = previewPlan.skipped[skipIdx];
      skipIdx += 1;
      const skipReason = nextSkip?.reason ?? "missing_account";
      if (skipReason === "missing_account" || !acct) {
        resolvedChain.push({
          index,
          accountId: member.accountId,
          upstreamModel: member.upstreamModel,
          status: "not_found",
          willSkip: true,
          reason: "未找到该账号",
        });
      } else if (skipReason === "cooldown") {
        const remainingMs = acct.cooldownUntil !== null ? Math.max(0, acct.cooldownUntil - nowMs) : 0;
        const cooldownSec = remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0;
        resolvedChain.push({
          index,
          accountId: member.accountId,
          ...(safeLabel !== undefined ? { accountLabel: safeLabel } : {}),
          upstreamModel: member.upstreamModel,
          status: "cooldown",
          cooldownSec,
          willSkip: true,
          reason: `账号冷却中（剩余 ${cooldownSec}s）`,
        });
      } else if (skipReason === "disabled" || skipReason === "invalid_target") {
        resolvedChain.push({
          index,
          accountId: member.accountId,
          ...(safeLabel !== undefined ? { accountLabel: safeLabel } : {}),
          upstreamModel: member.upstreamModel,
          status: "disabled",
          willSkip: true,
          reason: skipReason === "disabled" ? "账号已停用" : "账号目标地址不合法",
        });
      } else {
        resolvedChain.push({
          index,
          accountId: member.accountId,
          ...(safeLabel !== undefined ? { accountLabel: safeLabel } : {}),
          upstreamModel: member.upstreamModel,
          status: "missing_cred",
          willSkip: true,
          reason: skipReason === "auth_expired" ? "账号认证已失效" : "账号缺少有效凭据",
        });
      }
    }

    const trimmedAlias = input.modelAlias?.trim() ?? "";
    const trimmedName = input.name?.trim() ?? "";
    let hasAliasCollision = false;
    let collisionModel: string | undefined;
    if (trimmedAlias.length > 0) {
      const collidesWithGroup = section.groups.some((g) => {
        const isSelf = input.groupId ? g.groupId === input.groupId : Boolean(trimmedName) && g.name === trimmedName;
        return !isSelf && (g.modelAlias === trimmedAlias || g.name === trimmedAlias);
      });
      const collidesWithAccountModel = section.accounts.some(
        (a) => !a.disabled && a.models.includes(trimmedAlias),
      );
      if (collidesWithGroup || collidesWithAccountModel) {
        hasAliasCollision = true;
        collisionModel = trimmedAlias;
      }
    }

    const usableCount = resolvedChain.filter((item) => !item.willSkip).length;
    return {
      resolvedChain,
      usableCount,
      hasAliasCollision,
      ...(collisionModel !== undefined ? { collisionModel } : {}),
      duplicateIndices,
    };
  });

  server.handle(providersGatewayEventsRpc, async (input) => { // 7.5 读取轻量内存态网关路由/Failover/脱敏流水摘要（最多 100 条）
    return {
      ok: true as const,
      capacity: gateway ? gateway.eventBuffer.capacity : 100,
      events: gateway ? gateway.getRecentEvents(input) : [],
    };
  });

  server.handle(providersDebugBridgeRpc, async (input) => { // 7.6 P4-A 协议转换调试台（Dry-Run / Live Run）
    if (!gateway) {
      return { ok: false as const, code: "GATEWAY_NOT_READY", message: "本地网关实例尚未就绪" };
    }
    return gateway.debugBridge(input);
  });

  // ==================== OAuth 四条管理面 RPC ====================

  server.handle(oauthStartRpc, async (input) => oauth.startSession(input)); // 8. 发起三厂商 OAuth 授权会话
  server.handle(oauthSubmitCallbackRpc, async (input) => oauth.submitCallback(input)); // 9. 提交回调 URL 或授权码
  server.handle(oauthStatusRpc, async (input) => oauth.getStatus(input.sessionId)); // 10. 查询 OAuth 会话状态
  server.handle(oauthCancelRpc, async (input) => oauth.cancelSession(input.sessionId)); // 11. 取消 OAuth 会话
}
