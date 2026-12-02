import { hasNonBlankSecret } from "../../core/redactor"; // 与 Vault 管理面统一空白凭据判定
import crypto from "node:crypto"; // 引入随机 ID 生成器供账号与路由组创建
import http from "node:http"; // 引入原生 HTTP 客户端执行连通性探测
import https from "node:https"; // 引入原生 HTTPS 客户端执行连通性探测
import type { ModuleContext } from "../../core/module-context"; // 引入 T0 冻结上下文
import {
  oauthCancelRpc,
  oauthStartRpc,
  oauthStatusRpc,
  oauthSubmitCallbackRpc,
  providersDeleteAccountRpc,
  providersDeleteGroupRpc,
  providersListRpc,
  providersTestAccountRpc,
  providersToggleAccountRpc,
  providersUpsertAccountRpc,
  providersUpsertGroupRpc,
} from "../../../shared/rpc"; // 引入 T0 冻结的 11 条 Providers & OAuth RPC 契约
import type { OAuthService, ProvidersStore } from "./oauth/service"; // 引入状态存储与 OAuth 服务
import type { StoredUpstreamAccount } from "./types"; // 引入持久化账号结构

// 改动原因：实现 M1 全部 11 条管理面 RPC（pcc.providers.* 与 pcc.oauth.*）；业务背景：统一经 AccountCommitMutex 串行修改账号、保护凭据仅落 SecretsVault 且连通探测绝不偷偷变更启停态（03 §3.2B/§4.2.2 / TC-013..015）；影响范围：server/modules/providers/

function probeUpstreamAccount( // 对目标账号发起单次连通性探测（严格不修改启停/状态）
  account: StoredUpstreamAccount,
  token: string,
  model?: string,
  timeoutMs = 5_000,
): Promise<{ ok: boolean; statusCode?: number; message: string }> {
  const base = account.baseUrl.replace(/\/+$/, "");
  const isGemini = account.protocol === "gemini";
  const probeModel = model || account.models[0] || "mock-model";
  const pathSuffix =
    account.protocol === "openai_chat"
      ? base.endsWith("/v1") ? "/chat/completions" : "/v1/chat/completions"
      : account.protocol === "openai_responses"
        ? base.endsWith("/v1") ? "/responses" : "/v1/responses"
        : account.protocol === "anthropic_messages"
          ? base.endsWith("/v1") ? "/messages" : "/v1/messages"
          : `${base.endsWith("/v1beta") ? "" : "/v1beta"}/models/${encodeURIComponent(probeModel)}:generateContent`;

  const bodyObj =
    account.protocol === "openai_chat"
      ? { model: probeModel, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }
      : account.protocol === "openai_responses"
        ? { model: probeModel, input: "ping", max_output_tokens: 1, stream: false }
        : account.protocol === "anthropic_messages"
          ? { model: probeModel, max_tokens: 1, messages: [{ role: "user", content: "ping" }], stream: false }
          : { contents: [{ role: "user", parts: [{ text: "ping" }] }] };

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (account.protocol === "anthropic_messages") {
    if (account.authType === "oauth") {
      headers.authorization = `Bearer ${token}`;
      headers["anthropic-beta"] = "oauth-2025-04-20";
    } else {
      headers["x-api-key"] = token;
    }
    headers["anthropic-version"] = "2023-06-01";
  } else if (isGemini) {
    if (account.authType === "oauth") headers.authorization = `Bearer ${token}`;
    else headers["x-goog-api-key"] = token;
  } else {
    headers.authorization = `Bearer ${token}`;
  }

  const url = new URL(`${base}${pathSuffix}`);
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

  server.handle(providersUpsertAccountRpc, async (input) => { // 2. 新增或更新 API Key/中转账号（换密钥递增 credentialEpoch）
    const accountId = input.accountId ?? `acct_${crypto.randomBytes(5).toString("hex")}`;
    const secretRef = `provider:${accountId}:api_key`;

    return store.mutex.run(accountId, async () => {
      const existing = store.getAccountSnapshot(accountId);
      if (!existing && !input.apiKey) {
        return { ok: false as const, code: "API_KEY_REQUIRED", message: "新增 API Key 账号必须提供 apiKey" };
      }
      if (existing && existing.authType === "api_key" && input.disabled === false && !input.apiKey && !hasNonBlankSecret(ctx.secrets.get(existing.secretRef))) { // 缺少有效 Key 的待补凭据账号禁止通过编辑直接启用（QI-02 CONTRACT3）
        return { ok: false as const, code: "API_KEY_REQUIRED", message: "该账号尚未配置有效 API Key，请先填写 API Key 后再启用" };
      }
      if (input.apiKey) {
        await ctx.secrets.set(secretRef, "api_key", input.apiKey);
      }

      let saved!: StoredUpstreamAccount;
      await store.mutate((section) => {
        const idx = section.accounts.findIndex((a) => a.accountId === accountId);
        if (idx >= 0) {
          const prev = section.accounts[idx]!;
          const credentialChanged = Boolean(input.apiKey);
          const nextDisabled = input.disabled !== undefined ? input.disabled : prev.disabled;
          saved = {
            ...prev,
            label: input.label,
            protocol: input.protocol,
            baseUrl: input.baseUrl,
            secretRef: input.apiKey ? secretRef : prev.secretRef,
            models: input.models !== undefined ? [...input.models] : prev.models,
            disabled: nextDisabled,
            state: nextDisabled ? "disabled" : credentialChanged ? "active" : prev.state,
            cooldownUntil: credentialChanged ? null : prev.cooldownUntil,
            consecutiveFailures: credentialChanged ? 0 : prev.consecutiveFailures,
            credentialEpoch: credentialChanged ? prev.credentialEpoch + 1 : prev.credentialEpoch,
          };
          section.accounts[idx] = saved;
        } else {
          const disabled = input.disabled === true;
          saved = {
            accountId,
            label: input.label,
            protocol: input.protocol,
            authType: "api_key",
            baseUrl: input.baseUrl,
            secretRef,
            disabled,
            state: disabled ? "disabled" : "active",
            cooldownUntil: null,
            consecutiveFailures: 0,
            credentialEpoch: 1,
            models: input.models ? [...input.models] : [],
          };
          section.accounts.push(saved);
        }
        return section;
      });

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
      await ctx.secrets.delete(existing.secretRef);
      if (existing.refreshSecretRef) {
        await ctx.secrets.delete(existing.refreshSecretRef);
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
      if (!input.disabled && existing.authType === "api_key" && !hasNonBlankSecret(ctx.secrets.get(existing.secretRef))) { // 首次填入有效 API Key 前禁止启用（QI-02 CONTRACT3）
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
    const token = ctx.secrets.get(acct.secretRef);
    if (!hasNonBlankSecret(token)) { // 取值后再验证，防止并发换成空白值时仍转发
      return { ok: false, latencyMs: Math.max(0, ctx.clock.monotonicNow() - startMs), message: "凭据库中缺少该账号凭据" };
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
      if (acct && acct.authType === "api_key" && !hasNonBlankSecret(ctx.secrets.get(acct.secretRef))) {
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
