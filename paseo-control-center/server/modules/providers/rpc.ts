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
  providersListRpc,
  providersTestAccountRpc,
  providersToggleAccountRpc,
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
  accountHasUsableCredential,
  buildAuthHeaders,
  buildUpstreamUrl,
  hasTargetChanged,
  resolveEffectiveCredentialMode,
  resolveEffectivePathMode,
  validateAccountModes,
} from "./helpers/upstream-request"; // 复用与网关一致的 URL/鉴权/目标绑定规则
import type { OAuthService, ProvidersStore } from "./oauth/service"; // 引入状态存储与 OAuth 服务
import type { ProvidersModuleOptions, StoredUpstreamAccount } from "./types"; // 引入持久化账号与模块选项结构

// 改动原因：实现 M1 全部 11 条管理面 RPC（pcc.providers.* 与 pcc.oauth.*）；业务背景：统一经 AccountCommitMutex 串行修改账号、保护凭据仅落 SecretsVault 且连通探测绝不偷偷变更启停态（03 §3.2B/§4.2.2 / TC-013..015）；影响范围：server/modules/providers/

function probeUpstreamAccount( // 对目标账号发起单次连通性探测（严格不修改启停/状态）
  account: StoredUpstreamAccount,
  token: string,
  model?: string,
  timeoutMs = 5_000,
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

export function registerProvidersRpcHandlers( // 向 Paseo 宿主注册全部 Providers 与 OAuth 管理面 RPC
  ctx: ModuleContext,
  store: ProvidersStore,
  oauth: OAuthService,
  options: ProvidersModuleOptions = {},
): void {
  const { server } = ctx;

  server.handle(providersListRpc, async () => { // 1. 列出全部脱敏账号与路由组
    const section = store.getHotSection();
    return {
      ok: true as const,
      accounts: section.accounts.map((acct) => store.toAccountView(acct)),
      groups: section.groups.map((g) => ({
        groupId: g.groupId,
        name: g.name,
        modelAlias: g.modelAlias,
        members: g.members.map((m) => ({ accountId: m.accountId, upstreamModel: m.upstreamModel })),
      })),
    };
  });

  server.handle(providersDiscoverModelsRpc, async (input) => { // PQS-02：只读拉取目标上游模型列表（按快照绑定凭据、零落盘、禁重定向）
    const urlCheck = validateDiscoveryBaseUrl(input.baseUrl);
    if (!urlCheck.ok) {
      return urlCheck;
    }

    type ResolvedDiscoveryAuth =
      | {
          ok: true;
          pathMode: "legacy" | "base-relative";
          credentialMode: "protocol-default" | "bearer" | "loopback-none";
          authType: "api_key" | "oauth";
          token: string;
        }
      | { ok: false; code: DiscoverModelsErrorCode; message: string };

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
      }; // 改动原因：模型发现目标地址禁止携带任何凭据明文或编码变体；影响范围：providersDiscoverModelsRpc
    }

    return discoverUpstreamModels({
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
  });

  server.handle(providersUpsertAccountRpc, async (input) => { // 2. 新增或更新 API Key/中转账号（版本化 Vault 引用原子提交，改目标禁复用旧 Key）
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

      ctx.emitEvent("providers_changed", `account_upserted:${accountId}`);
      return { ok: true as const, account: store.toAccountView(saved) };
    });
  });

  server.handle(providersDeleteAccountRpc, async (input) => { // 3. 删除账号并清理 SecretsVault 凭据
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
      await store.mutate((section) => {
        section.accounts = section.accounts.filter((a) => a.accountId !== input.accountId);
        section.groups = section.groups.map((g) => ({
          ...g,
          members: g.members.filter((m) => m.accountId !== input.accountId),
        }));
        return section;
      });
      ctx.emitEvent("providers_changed", `account_deleted:${input.accountId}`);
      return { ok: true as const, accountId: input.accountId };
    });
  });

  server.handle(providersToggleAccountRpc, async (input) => { // 4. 在 AccountCommitMutex 内启停账号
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
    const isLoopbackNone = acct.authType === "api_key" && resolveEffectiveCredentialMode(acct) === "loopback-none";
    let token = "";
    if (isLoopbackNone) {
      if (!isLoopbackUrl(acct.baseUrl)) {
        return { ok: false, latencyMs: Math.max(0, ctx.clock.monotonicNow() - startMs), message: "无凭据环回模式仅允许环回地址" };
      }
    } else {
      const secret = ctx.secrets.get(acct.secretRef);
      if (!hasNonBlankSecret(secret)) { // 取值后再验证，防止并发换成空白值时仍转发
        return { ok: false, latencyMs: Math.max(0, ctx.clock.monotonicNow() - startMs), message: "凭据库中缺少该账号凭据" };
      }
      token = secret;
    }
    if (!validateProviderBaseUrl(acct.baseUrl).ok || containsCredentialValue(acct.baseUrl, ctx.redactor, [token])) {
      return {
        ok: false,
        latencyMs: Math.max(0, Math.round(ctx.clock.monotonicNow() - startMs)),
        message: "该账号当前目标地址不符合安全规范（含凭据、查询参数、片段或无效端口），请编辑并保存合法地址后重试",
      }; // 改动原因：探测入口在发网前拦截存量不合规目标，禁止拼接旧 query 或发送凭据；影响范围：providersTestAccountRpc
    }
    const res = await probeUpstreamAccount(acct, token, input.model);
    return {
      ok: res.ok,
      latencyMs: Math.max(0, Math.round(ctx.clock.monotonicNow() - startMs)),
      ...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
      message: ctx.redactor.redactString(res.message),
    };
  });

  server.handle(providersUpsertGroupRpc, async (input) => { // 6. 新增或更新路由组（重名拒绝，且拒绝未补凭据账号加入路由）
    const groupId = input.groupId ?? `grp_${crypto.randomBytes(5).toString("hex")}`;
    const current = store.getHotSection();
    const accountById = new Map(current.accounts.map((a) => [a.accountId, a])); // 索引现有账号以核对凭据就绪状态
    for (const member of input.members) { // 校验每个成员是否具备可用凭据（QI-02 CONTRACT3）
      const acct = accountById.get(member.accountId);
      if (acct && !accountHasUsableCredential(acct, ctx.secrets)) {
        return {
          ok: false as const,
          code: "API_KEY_REQUIRED",
          message: `账号 ${acct.label} 尚未配置有效 API Key，首次填入前禁止加入路由组`,
        };
      }
    }
    const conflict = current.groups.find((g) => g.name === input.name && g.groupId !== groupId);
    if (conflict) {
      return {
        ok: false as const,
        code: "DUPLICATE_ROUTING_GROUP",
        message: `路由组名称已存在: ${input.name}`,
      };
    }
    const saved = {
      groupId,
      name: input.name,
      modelAlias: input.modelAlias,
      members: input.members.map((m) => ({ accountId: m.accountId, upstreamModel: m.upstreamModel })),
    };
    await store.mutate((section) => {
      const idx = section.groups.findIndex((g) => g.groupId === groupId);
      if (idx >= 0) section.groups[idx] = saved;
      else section.groups.push(saved);
      return section;
    });
    ctx.emitEvent("providers_changed", `group_upserted:${groupId}`);
    return { ok: true as const, group: saved };
  });

  server.handle(providersDeleteGroupRpc, async (input) => { // 7. 删除路由组
    const current = store.getHotSection();
    if (!current.groups.some((g) => g.groupId === input.groupId)) {
      return { ok: false as const, code: "GROUP_NOT_FOUND", message: `未找到路由组: ${input.groupId}` };
    }
    await store.mutate((section) => {
      section.groups = section.groups.filter((g) => g.groupId !== input.groupId);
      return section;
    });
    ctx.emitEvent("providers_changed", `group_deleted:${input.groupId}`);
    return { ok: true as const, groupId: input.groupId };
  });

  // ==================== OAuth 四条管理面 RPC ====================

  server.handle(oauthStartRpc, async (input) => oauth.startSession(input)); // 8. 发起三厂商 OAuth 授权会话
  server.handle(oauthSubmitCallbackRpc, async (input) => oauth.submitCallback(input)); // 9. 提交回调 URL 或授权码
  server.handle(oauthStatusRpc, async (input) => oauth.getStatus(input.sessionId)); // 10. 查询 OAuth 会话状态
  server.handle(oauthCancelRpc, async (input) => oauth.cancelSession(input.sessionId)); // 11. 取消 OAuth 会话
}
