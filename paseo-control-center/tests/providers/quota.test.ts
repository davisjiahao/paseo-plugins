import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { pccContracts, providersGetQuotasRpc, type ProviderQuotaView } from "../../shared/rpc";
import {
  createProvidersModuleRegistrar,
  defaultQuotaTransport,
  parseAntigravityQuota,
  parseCodexOAuthQuota,
  parseDeepSeekQuota,
  parseKimiCodeQuota,
  parseOpenRouterQuota,
  parseZhipuQuota,
  QUOTA_MAX_RESPONSE_BYTES,
  QUOTA_MAX_TIMEOUT_MS,
  resolveOfficialQuotaTarget,
  type ProvidersModuleHandle,
  type ProvidersModuleOptions,
  type StoredUpstreamAccount,
} from "../../server/modules/providers";
import { createTestSandbox, type TestSandbox } from "../core/helpers/sandbox";

// 改动原因：新增上游账号剩余额度 parser、官方白名单防 SSRF、单飞/generation/401 不回退旧值/凭据轮换隔离/脱敏 RPC 完整单测；影响范围：tests/providers/quota.test.ts

function makeStoredAccount(overrides: Partial<StoredUpstreamAccount> & { accountId: string }): StoredUpstreamAccount {
  return {
    accountId: overrides.accountId,
    label: overrides.label ?? overrides.accountId,
    protocol: overrides.protocol ?? "openai_chat",
    authType: overrides.authType ?? "api_key",
    oauthProvider: overrides.oauthProvider,
    baseUrl: overrides.baseUrl ?? "https://api.example.com/v1",
    pathMode: overrides.pathMode,
    credentialMode: overrides.credentialMode,
    secretRef: overrides.secretRef ?? `provider:${overrides.accountId}:api_key`,
    refreshSecretRef: overrides.refreshSecretRef,
    tokenExpiresAt: overrides.tokenExpiresAt,
    oauthMetadata: overrides.oauthMetadata,
    disabled: overrides.disabled ?? false,
    state: overrides.state ?? "active",
    cooldownUntil: overrides.cooldownUntil ?? null,
    consecutiveFailures: overrides.consecutiveFailures ?? 0,
    credentialEpoch: overrides.credentialEpoch ?? 1,
    models: overrides.models ?? [],
  };
}

async function createHarness(options: ProvidersModuleOptions = {}): Promise<{
  sandbox: TestSandbox;
  handle: ProvidersModuleHandle;
  runtime: ReturnType<TestSandbox["createServer"]>;
  cleanup(): Promise<void>;
}> {
  const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-23T12:00:00.000Z" });
  let handle!: ProvidersModuleHandle;
  const runtime = sandbox.createServer({
    initialPort: 0,
    modules: [
      createProvidersModuleRegistrar(options, (h) => {
        handle = h;
      }),
    ],
  });
  await runtime.readyPromise;
  return { sandbox, handle, runtime, cleanup: () => sandbox.cleanup() };
}

describe("Provider Quota · 官方白名单路由与 Parser 实测", () => {
  it("Kimi Code /coding/v1/usages 解析短窗 limits + 周窗 usage（支持字符串与数字）", () => {
    const res = parseKimiCodeQuota(
      JSON.stringify({
        usage: { limit: "100", used: "36", resetTime: "2026-12-29T00:00:00.00Z" },
        limits: [
          {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { limit: 100, remaining: "82", resetTime: "2026-12-23T18:30:00.00Z" },
          },
        ],
      }),
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.data.windows.length, 2);
    assert.equal(res.data.windows[0]!.label, "5 小时");
    assert.equal(res.data.windows[0]!.remainingPercent, 82);
    assert.equal(res.data.windows[0]!.usedPercent, 18);
    assert.equal(res.data.windows[1]!.label, "本周");
    assert.equal(res.data.windows[1]!.remainingPercent, 64);
    assert.equal(res.data.windows[1]!.usedPercent, 36);
  });

  it("DeepSeek /user/balance 多币种独立展示且绝不跨币种求和", () => {
    const res = parseDeepSeekQuota(
      JSON.stringify({
        is_available: true,
        balance_infos: [
          { currency: "USD", total_balance: "0.00" },
          { currency: "CNY", total_balance: "19.79" },
          { currency: "EUR", total_balance: "4.50" },
        ],
      }),
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.data.balances.length, 3);
    assert.deepEqual(
      res.data.balances.map((b) => [b.currency, b.formatted]),
      [
        ["CNY", "¥ 19.79"],
        ["EUR", "EUR 4.50"],
        ["USD", "$ 0.00"],
      ],
    );
  });

  it("OpenRouter /api/v1/credits 计算 total_credits - total_usage USD", () => {
    const res = parseOpenRouterQuota(JSON.stringify({ data: { total_credits: 20, total_usage: 10.14 } }));
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.data.balances.length, 1);
    assert.equal(res.data.balances[0]!.currency, "USD");
    assert.equal(res.data.balances[0]!.amount, 9.86);
    assert.equal(res.data.balances[0]!.formatted, "$ 9.86");
  });

  it("智谱 GLM /api/monitor/usage/quota/limit 将 percentage 识别为已用百分比并换算剩余百分比", () => {
    const res = parseZhipuQuota(
      JSON.stringify({
        success: true,
        data: {
          level: "pro",
          limits: [
            { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 12, nextResetTime: 1766500000000 },
            { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 40, nextResetTime: 1766900000000 },
            { type: "TIME_LIMIT", unit: 5, number: 1, percentage: 3, nextResetTime: 1767000000000 },
          ],
        },
      }),
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.data.plan, "pro");
    assert.deepEqual(
      res.data.windows.map((w) => [w.label, w.remainingPercent, Boolean(w.aside)]),
      [
        ["5 小时", 88, false],
        ["本周", 60, false],
        ["MCP · 本月", 97, true],
      ],
    );
  });

  it("Codex OAuth /backend-api/wham/usage 解析主副速率窗口与独立 credits", () => {
    const nowMs = Date.parse("2026-12-23T12:00:00.000Z");
    const res = parseCodexOAuthQuota(
      JSON.stringify({
        plan_type: "plus",
        credits: { has_credits: true, unlimited: false, balance: "1234.5" },
        rate_limit: {
          primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 1798038000 },
          secondary_window: { used_percent: 60, limit_window_seconds: 604800, reset_after_seconds: 86400 },
        },
      }),
      nowMs,
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.data.plan, "plus");
    assert.equal(res.data.windows.length, 2);
    assert.equal(res.data.windows[0]!.label, "5 小时");
    assert.equal(res.data.windows[0]!.remainingPercent, 75);
    assert.equal(res.data.windows[1]!.label, "本周");
    assert.equal(res.data.windows[1]!.remainingPercent, 40);
    assert.equal(res.data.balances.length, 1);
    assert.equal(res.data.balances[0]!.formatted, "1234.5 credits");
  });

  it("Antigravity retrieveUserQuotaSummary 解析 groups[].buckets[]（省略 remainingFraction 视为 0%）", () => {
    const res = parseAntigravityQuota(
      JSON.stringify({
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              { bucketId: "b1", window: "5h", remainingFraction: 0.72, resetTime: "2026-12-23T17:00:00Z" },
              { bucketId: "b2", window: "weekly", resetTime: "2026-12-29T00:00:00Z" },
              { bucketId: "b3", window: "5h", disabled: true, remainingFraction: 1 },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [{ bucketId: "b4", window: "5h", remainingFraction: 0.5 }],
          },
        ],
      }),
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.deepEqual(
      res.data.windows.map((w) => [w.label, w.remainingPercent]),
      [
        ["Gemini · 5 小时", 72],
        ["Gemini · 本周", 0],
        ["Claude & GPT · 5 小时", 50],
      ],
    );
  });

  it("官方白名单防 SSRF：任意自定义域名/内网地址/伪造后缀一律返回 unsupported，绝不拼接用户 baseUrl", () => {
    const customRelay = resolveOfficialQuotaTarget(
      makeStoredAccount({
        accountId: "custom_1",
        baseUrl: "https://evil.api.deepseek.com.attacker.test/v1",
      }),
    );
    assert.equal(customRelay.kind, "static");
    if (customRelay.kind === "static") assert.equal(customRelay.status, "unsupported");

    const internalRelay = resolveOfficialQuotaTarget(
      makeStoredAccount({
        accountId: "intra_1",
        baseUrl: "https://llm-proxy.intra.xiaojukeji.com/v1",
      }),
    );
    assert.equal(internalRelay.kind, "static");
    if (internalRelay.kind === "static") assert.equal(internalRelay.status, "unsupported");

    const kimiNonCoding = resolveOfficialQuotaTarget(
      makeStoredAccount({
        accountId: "kimi_normal",
        baseUrl: "https://api.kimi.ai/v1",
      }),
    );
    assert.equal(kimiNonCoding.kind, "static");

    const claudeOAuth = resolveOfficialQuotaTarget(
      makeStoredAccount({
        accountId: "claude_1",
        authType: "oauth",
        oauthProvider: "claude",
        baseUrl: "https://api.anthropic.com",
      }),
    );
    assert.equal(claudeOAuth.kind, "static");
    if (claudeOAuth.kind === "static") assert.equal(claudeOAuth.status, "local_auth_required");

    const agNoProject = resolveOfficialQuotaTarget(
      makeStoredAccount({
        accountId: "ag_no_proj",
        authType: "oauth",
        oauthProvider: "antigravity",
        baseUrl: "https://daily-cloudcode-pa.sandbox.googleapis.com",
      }),
    );
    assert.equal(agNoProject.kind, "static");
    if (agNoProject.kind === "static") {
      assert.equal(agNoProject.status, "unsupported");
      assert.equal(agNoProject.errorCode, "MISSING_PROJECT_ID");
    }
  });
});

describe("Provider Quota RPC · 单飞/旧响应防覆盖/401 不回退/凭据轮换隔离/零凭据泄露", () => {
  it("pccContracts 导出 providersGetQuotas 且智谱裸 Key、Codex/Antigravity 请求头严格合规，响应零凭据泄露", async () => {
    assert.equal(pccContracts.providersGetQuotas, providersGetQuotasRpc);
    const seenReqs: Array<{ url: string; method: string; headers: Record<string, string>; body?: string; timeoutMs: number; maxBytes: number }> = [];
    const h = await createHarness({
      quotaTimeoutMs: 20_000, // 验证服务端硬上限仍封顶 <= 8000ms
      quotaTransport: async (req) => {
        seenReqs.push(req);
        if (req.url === "https://open.bigmodel.cn/api/monitor/usage/quota/limit") {
          return {
            statusCode: 200,
            bodyText: JSON.stringify({
              success: true,
              data: { level: "pro", limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 20 }] },
            }),
          };
        }
        if (req.url === "https://chatgpt.com/backend-api/wham/usage") {
          return {
            statusCode: 200,
            bodyText: JSON.stringify({
              plan_type: "plus",
              rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } },
            }),
          };
        }
        if (req.url === "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary") {
          return {
            statusCode: 200,
            bodyText: JSON.stringify({
              groups: [{ displayName: "Gemini Models", buckets: [{ window: "5h", remainingFraction: 0.9 }] }],
            }),
          };
        }
        throw new Error(`unexpected url: ${req.url}`);
      },
    });
    try {
      const zhipuKey = "zhipu-secret-bare-99887766";
      const codexToken = "codex-oauth-access-secret-112233";
      const agToken = "ag-oauth-access-secret-445566";
      await h.runtime.ctx.secrets.set("provider:zhipu_1:api_key", "api_key", zhipuKey);
      await h.runtime.ctx.secrets.set("provider:codex_1:oauth_access", "oauth_access", codexToken);
      await h.runtime.ctx.secrets.set("provider:ag_1:oauth_access", "oauth_access", agToken);

      await h.handle.store.mutate((section) => {
        section.accounts.push(
          makeStoredAccount({
            accountId: "zhipu_1",
            label: "智谱 GLM",
            baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
            secretRef: "provider:zhipu_1:api_key",
          }),
          makeStoredAccount({
            accountId: "codex_1",
            label: "Codex Main",
            authType: "oauth",
            oauthProvider: "codex",
            protocol: "openai_responses",
            baseUrl: "https://chatgpt.com/backend-api/codex",
            secretRef: "provider:codex_1:oauth_access",
            oauthMetadata: { chatgptAccountId: "acct-chatgpt-secret-id" },
          }),
          makeStoredAccount({
            accountId: "ag_1",
            label: "Antigravity Main",
            authType: "oauth",
            oauthProvider: "antigravity",
            protocol: "gemini",
            baseUrl: "https://daily-cloudcode-pa.sandbox.googleapis.com",
            secretRef: "provider:ag_1:oauth_access",
            oauthMetadata: { projectId: "proj-ag-123" },
          }),
          makeStoredAccount({
            accountId: "claude_1",
            label: "Claude OAuth",
            authType: "oauth",
            oauthProvider: "claude",
            protocol: "anthropic_messages",
            baseUrl: "https://api.anthropic.com",
            secretRef: "provider:claude_1:oauth_access",
          }),
        );
        return section;
      });

      const writesBefore = h.sandbox.writeEvents.length;
      const res = await h.sandbox.host.invokeRpc<
        Record<string, never>,
        { ok: true; fetchedAt: string; quotas: Record<string, ProviderQuotaView> }
      >("pcc.providers.get_quotas", {});

      assert.equal(h.sandbox.writeEvents.length, writesBefore, "额度查询仅内存缓存，严禁写盘");
      assert.equal(seenReqs.length, 3, "Claude OAuth 严禁发起 HTTP/CLI 请求");
      for (const req of seenReqs) {
        assert.equal(req.timeoutMs <= QUOTA_MAX_TIMEOUT_MS, true, "超时必须 <= 8s");
        assert.equal(req.maxBytes, QUOTA_MAX_RESPONSE_BYTES, "响应体上限必须为 256KB");
      }

      const zhipuReq = seenReqs.find((r) => r.url.includes("bigmodel.cn"))!;
      assert.equal(zhipuReq.headers.authorization, zhipuKey, "智谱 Authorization 必须为裸 Key（无 Bearer）");

      const codexReq = seenReqs.find((r) => r.url.includes("wham/usage"))!;
      assert.equal(codexReq.headers.authorization, `Bearer ${codexToken}`);
      assert.equal(codexReq.headers["chatgpt-account-id"], "acct-chatgpt-secret-id");

      const agReq = seenReqs.find((r) => r.url.includes("retrieveUserQuotaSummary"))!;
      assert.equal(agReq.method, "POST");
      assert.equal(agReq.body, JSON.stringify({ project: "proj-ag-123" }));

      assert.equal(res.quotas.zhipu_1!.status, "ok");
      assert.equal(res.quotas.zhipu_1!.windows[0]!.remainingPercent, 80);
      assert.equal(res.quotas.codex_1!.status, "ok");
      assert.equal(res.quotas.ag_1!.status, "ok");
      assert.equal(res.quotas.claude_1!.status, "local_auth_required");

      // 脱敏检查：响应体绝不含明文 token、secretRef 或 oauthMetadata
      const serialized = JSON.stringify(res);
      for (const forbidden of [
        zhipuKey,
        codexToken,
        agToken,
        "provider:zhipu_1:api_key",
        "acct-chatgpt-secret-id",
        "proj-ag-123",
      ]) {
        assert.equal(serialized.includes(forbidden), false, `响应泄露敏感字段: ${forbidden}`);
      }
    } finally {
      await h.cleanup();
    }
  });

  it("临时失败保留 asOf 旧值，401/403 绝不回退旧值且清缓存，凭据轮换后不可复用旧缓存", async () => {
    let mode: "ok" | "timeout" | "auth401" | "ok_new_key" = "ok";
    const h = await createHarness({
      quotaTransport: async () => {
        if (mode === "ok") {
          return {
            statusCode: 200,
            bodyText: JSON.stringify({ data: { total_credits: 10, total_usage: 2 } }),
          };
        }
        if (mode === "timeout") {
          throw new Error("QUOTA_TIMEOUT");
        }
        if (mode === "auth401") {
          return {
            statusCode: 401,
            bodyText: JSON.stringify({ error: { message: "invalid api key sk-or-old-secret-999" } }),
          };
        }
        return {
          statusCode: 200,
          bodyText: JSON.stringify({ data: { total_credits: 50, total_usage: 5 } }),
        };
      },
    });
    try {
      await h.runtime.ctx.secrets.set("provider:or_1:api_key", "api_key", "sk-or-old-secret-999");
      await h.handle.store.mutate((section) => {
        section.accounts.push(
          makeStoredAccount({
            accountId: "or_1",
            label: "OpenRouter",
            baseUrl: "https://openrouter.ai/api/v1",
            secretRef: "provider:or_1:api_key",
            credentialEpoch: 1,
          }),
        );
        return section;
      });

      // 1. 首次成功读取
      const first = await h.handle.quota.getQuotas({ accountIds: ["or_1"], forceRefresh: true });
      assert.equal(first.quotas.or_1!.status, "ok");
      assert.equal(first.quotas.or_1!.balances[0]!.amount, 8);
      const firstReadAt = first.quotas.or_1!.readAt;
      assert.ok(firstReadAt);

      // 2. 临时超时 -> 返回 stale + asOf 保留旧值
      h.sandbox.clock.advanceBy(120_000);
      mode = "timeout";
      const stale = await h.handle.quota.getQuotas({ accountIds: ["or_1"], forceRefresh: true });
      assert.equal(stale.quotas.or_1!.status, "stale");
      assert.equal(stale.quotas.or_1!.asOf, firstReadAt);
      assert.equal(stale.quotas.or_1!.balances[0]!.amount, 8);
      assert.equal(stale.quotas.or_1!.errorCode, "UPSTREAM_TIMEOUT");

      // 3. 401 鉴权失败 -> 绝不回退旧值掩盖，错误文本脱敏不含密钥
      mode = "auth401";
      const authFail = await h.handle.quota.getQuotas({ accountIds: ["or_1"], forceRefresh: true });
      assert.equal(authFail.quotas.or_1!.status, "auth_error");
      assert.equal(authFail.quotas.or_1!.balances.length, 0);
      assert.equal(authFail.quotas.or_1!.asOf, undefined);
      assert.equal((authFail.quotas.or_1!.message ?? "").includes("sk-or-old-secret-999"), false);

      // 4. 先写入旧 Key 成功缓存，再切换新 Key（credentialEpoch + 新 secret），验证绝不复用旧缓存
      mode = "ok";
      await h.handle.quota.getQuotas({ accountIds: ["or_1"], forceRefresh: true });
      await h.runtime.ctx.secrets.set("provider:or_1:api_key:v2", "api_key", "sk-or-new-secret-777");
      await h.handle.store.mutate((section) => {
        section.accounts[0]!.secretRef = "provider:or_1:api_key:v2";
        section.accounts[0]!.credentialEpoch = 2;
        return section;
      });
      mode = "ok_new_key";
      // 即使 forceRefresh=false 且未过 TTL，凭据变更后也必须重新拉取而非命中旧缓存
      const afterRotate = await h.handle.quota.getQuotas({ accountIds: ["or_1"], forceRefresh: false });
      assert.equal(afterRotate.quotas.or_1!.status, "ok");
      assert.equal(afterRotate.quotas.or_1!.balances[0]!.amount, 45);
    } finally {
      await h.cleanup();
    }
  });

  it("并发单飞去重 + 同批 forceRefresh 合并 + 异步旧响应绝不覆盖新 ok/401（生产独立 secretRef 夹具）", async () => {
    let callCount = 0;
    let releaseCall1!: () => void;
    const call1Blocked = new Promise<void>((resolve) => {
      releaseCall1 = resolve;
    });
    let releaseCall3!: () => void;
    const call3Blocked = new Promise<void>((resolve) => {
      releaseCall3 = resolve;
    });

    const h = await createHarness({
      quotaTransport: async () => {
        const myCall = ++callCount;
        if (myCall === 1) {
          await call1Blocked;
          return {
            statusCode: 200,
            bodyText: JSON.stringify({ data: { total_credits: 10, total_usage: 9 } }), // 旧读数：$1
          };
        }
        if (myCall === 2) {
          return {
            statusCode: 200,
            bodyText: JSON.stringify({ data: { total_credits: 100, total_usage: 10 } }), // 新读数：$90
          };
        }
        if (myCall === 3) {
          await call3Blocked;
          return {
            statusCode: 200,
            bodyText: JSON.stringify({ data: { total_credits: 50, total_usage: 10 } }), // 旧读数：$40
          };
        }
        return {
          statusCode: 401,
          bodyText: JSON.stringify({ error: { message: "revoked key sk-or-shared-key-123" } }), // 新 401
        };
      },
    });
    try {
      // 使用生产真实的独立 provider:<id>:api_key 且共享相同明文密钥（甚至不同 credentialEpoch）
      await h.runtime.ctx.secrets.set("provider:or_chat:api_key", "api_key", "sk-or-shared-key-123");
      await h.runtime.ctx.secrets.set("provider:or_anthro:api_key", "api_key", "sk-or-shared-key-123");
      await h.handle.store.mutate((section) => {
        section.accounts.push(
          makeStoredAccount({
            accountId: "or_chat",
            label: "OpenRouter",
            protocol: "openai_chat",
            baseUrl: "https://openrouter.ai/api/v1",
            secretRef: "provider:or_chat:api_key",
            credentialEpoch: 1,
          }),
          makeStoredAccount({
            accountId: "or_anthro",
            label: "OpenRouter",
            protocol: "anthropic_messages",
            baseUrl: "https://openrouter.ai/api",
            secretRef: "provider:or_anthro:api_key",
            credentialEpoch: 2,
          }),
        );
        return section;
      });

      // 1. 同 Key 独立 secretRef 双协议并发（forceRefresh=false）命中同一 cacheKey 仅发 1 次请求
      const pSlow = h.handle.quota.getQuotas({ accountIds: ["or_chat", "or_anthro"], forceRefresh: false });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(callCount, 1, "同明文 Key 独立 secretRef 双协议必须单飞合并为 1 次上游请求");

      // 2. 第一次未返回前，双协议数组触发 forceRefresh=true：绕过旧请求且同批最多发 1 次上游请求
      const pFast = h.handle.quota.getQuotas({ accountIds: ["or_chat", "or_anthro"], forceRefresh: true });
      const fastRes = await pFast;
      assert.equal(callCount, 2, "同批双协议 forceRefresh=true 最多发 1 次上游请求");
      assert.equal(fastRes.quotas.or_chat!.status, "ok");
      assert.equal(fastRes.quotas.or_anthro!.status, "ok");
      assert.equal(fastRes.quotas.or_chat!.balances[0]!.amount, 90);
      assert.equal(fastRes.quotas.or_anthro!.balances[0]!.amount, 90);

      // 3. 放行先发起但后返回的慢响应（$1），确认绝不覆盖已落缓存的 $90
      releaseCall1();
      const slowRes = await pSlow;
      assert.equal(slowRes.quotas.or_chat!.balances[0]!.amount, 90, "旧异步响应不得覆盖新 ok 读数");
      assert.equal(slowRes.quotas.or_anthro!.balances[0]!.amount, 90);

      // 4. 再测新 forceRefresh=true 返回 401：同批双成员一致 auth_error 且旧 200 晚到绝不覆盖新 401
      h.sandbox.clock.advanceBy(120_000);
      const pOldOk = h.handle.quota.getQuotas({ accountIds: ["or_chat", "or_anthro"], forceRefresh: false });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(callCount, 3);

      const pNew401 = h.handle.quota.getQuotas({ accountIds: ["or_chat", "or_anthro"], forceRefresh: true });
      const res401 = await pNew401;
      assert.equal(callCount, 4, "新 forceRefresh=true 同批双协议仍仅发 1 次上游请求");
      assert.equal(res401.quotas.or_chat!.status, "auth_error");
      assert.equal(res401.quotas.or_anthro!.status, "auth_error");

      releaseCall3();
      const lateOkRes = await pOldOk;
      assert.equal(lateOkRes.quotas.or_chat!.status, "auth_error", "旧 200 晚到绝不覆盖新 401");
      assert.equal(lateOkRes.quotas.or_anthro!.status, "auth_error");
    } finally {
      await h.cleanup();
    }
  });

  it("TTL 内存在 temporary_error/stale 或在途 forceRefresh 时 !forceRefresh 绝不返虚假 ok", async () => {
    let callCount = 0;
    let mode: "ok1" | "fail500" | "slow_ok2" = "ok1";
    let releaseSlow!: () => void;
    const slowBlocked = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const h = await createHarness({
      quotaTransport: async () => {
        callCount += 1;
        if (mode === "ok1") {
          return {
            statusCode: 200,
            bodyText: JSON.stringify({ data: { total_credits: 20, total_usage: 5 } }),
          };
        }
        if (mode === "fail500") {
          return {
            statusCode: 500,
            bodyText: JSON.stringify({ error: { message: "upstream boom" } }),
          };
        }
        await slowBlocked;
        return {
          statusCode: 200,
          bodyText: JSON.stringify({ data: { total_credits: 60, total_usage: 10 } }),
        };
      },
    });
    try {
      await h.runtime.ctx.secrets.set("provider:or_stale:api_key", "api_key", "sk-or-stale-check-1");
      await h.handle.store.mutate((section) => {
        section.accounts.push(
          makeStoredAccount({
            accountId: "or_stale",
            label: "OpenRouter",
            baseUrl: "https://openrouter.ai/api/v1",
            secretRef: "provider:or_stale:api_key",
          }),
        );
        return section;
      });

      // 1. 首次成功 ($15)
      const first = await h.handle.quota.getQuotas({ accountIds: ["or_stale"], forceRefresh: true });
      assert.equal(first.quotas.or_stale!.status, "ok");
      const firstReadAt = first.quotas.or_stale!.readAt;

      // 2. TTL 内 forceRefresh 遇到 500 -> stale；随后 !forceRefresh 仍必须保留 stale + staleError，禁返虚假 ok
      h.sandbox.clock.advanceBy(10_000);
      mode = "fail500";
      const forced500 = await h.handle.quota.getQuotas({ accountIds: ["or_stale"], forceRefresh: true });
      assert.equal(forced500.quotas.or_stale!.status, "stale");
      assert.match(forced500.quotas.or_stale!.staleError ?? "", /HTTP 500/);

      h.sandbox.clock.advanceBy(5_000);
      const callsBefore = callCount;
      const ttlHit = await h.handle.quota.getQuotas({ accountIds: ["or_stale"], forceRefresh: false });
      assert.equal(callCount, callsBefore, "TTL 内命中 stale 缓存不应重复打上游");
      assert.equal(ttlHit.quotas.or_stale!.status, "stale");
      assert.equal(ttlHit.quotas.or_stale!.asOf, firstReadAt);
      assert.equal(ttlHit.quotas.or_stale!.errorCode, "UPSTREAM_UNAVAILABLE");
      assert.match(ttlHit.quotas.or_stale!.staleError ?? "", /upstream boom/);

      // 3. TTL 内存在在途 forceRefresh 时，!forceRefresh 必须等待并复用在途 promise，不得用旧缓存抢跑
      mode = "slow_ok2";
      const pForce = h.handle.quota.getQuotas({ accountIds: ["or_stale"], forceRefresh: true });
      await new Promise((r) => setTimeout(r, 20));
      const pBg = h.handle.quota.getQuotas({ accountIds: ["or_stale"], forceRefresh: false });
      let bgSettledEarly = false;
      void pBg.then(() => {
        bgSettledEarly = true;
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(bgSettledEarly, false, "在途 forceRefresh 未完成前 !forceRefresh 不得用旧缓存抢跑");
      assert.equal(callCount, callsBefore + 1);

      releaseSlow();
      const [forceRes, bgRes] = await Promise.all([pForce, pBg]);
      assert.equal(forceRes.quotas.or_stale!.status, "ok");
      assert.equal(bgRes.quotas.or_stale!.status, "ok");
      assert.equal(bgRes.quotas.or_stale!.balances[0]!.amount, 50);
    } finally {
      await h.cleanup();
    }
  });

  it("403/500 错误响应与截断边界均彻底脱敏 oauthMetadata（projectId / chatgptAccountId）", async () => {
    let mode: "ok" | "err500" | "err403" = "err403";
    const agProjectId = "proj-ag-sensitive-9988";
    const codexAcctId = "acct-chatgpt-sensitive-7766";
    const agToken = "ag-token-secret-5544";
    const codexToken = "codex-token-secret-3322";
    const h = await createHarness({
      quotaTransport: async (req) => {
        if (req.url.includes("retrieveUserQuotaSummary")) {
          if (mode === "ok") {
            return {
              statusCode: 200,
              bodyText: JSON.stringify({
                groups: [{ displayName: "Gemini Models", buckets: [{ window: "5h", remainingFraction: 0.8 }] }],
              }),
            };
          }
          if (mode === "err500") {
            return {
              statusCode: 500,
              bodyText: JSON.stringify({
                error: { message: `Server failure for ${agProjectId} with token ${agToken}` },
              }),
            };
          }
          // 刻意让 projectId 横跨 160 字符截断边界，验证先脱敏后截断无半截残留
          const padding = "x".repeat(152);
          return {
            statusCode: 403,
            bodyText: JSON.stringify({
              error: { message: `${padding}${agProjectId} denied for ${agToken}` },
            }),
          };
        }
        return {
          statusCode: 403,
          bodyText: JSON.stringify({
            error: { message: `Forbidden workspace ${codexAcctId} and tier pro (${encodeURIComponent(codexAcctId)})` },
          }),
        };
      },
    });
    try {
      await h.runtime.ctx.secrets.set("provider:ag_m:oauth_access", "oauth_access", agToken);
      await h.runtime.ctx.secrets.set("provider:codex_m:oauth_access", "oauth_access", codexToken);
      await h.handle.store.mutate((section) => {
        section.accounts.push(
          makeStoredAccount({
            accountId: "ag_m",
            label: "AG Meta",
            authType: "oauth",
            oauthProvider: "antigravity",
            protocol: "gemini",
            baseUrl: "https://daily-cloudcode-pa.sandbox.googleapis.com",
            secretRef: "provider:ag_m:oauth_access",
            oauthMetadata: { projectId: agProjectId, env: "pro" },
          }),
          makeStoredAccount({
            accountId: "codex_m",
            label: "Codex Meta",
            authType: "oauth",
            oauthProvider: "codex",
            protocol: "openai_responses",
            baseUrl: "https://chatgpt.com/backend-api/codex",
            secretRef: "provider:codex_m:oauth_access",
            oauthMetadata: { chatgptAccountId: codexAcctId, tier: "pro" },
          }),
        );
        return section;
      });

      const res403 = await h.sandbox.host.invokeRpc<
        Record<string, never>,
        { ok: true; fetchedAt: string; quotas: Record<string, ProviderQuotaView> }
      >("pcc.providers.get_quotas", {});
      assert.equal(res403.quotas.ag_m!.status, "auth_error");
      assert.equal(res403.quotas.codex_m!.status, "auth_error");
      const json403 = JSON.stringify(res403);
      for (const secret of [agProjectId, "proj-ag-", codexAcctId, agToken, codexToken]) {
        assert.equal(json403.includes(secret), false, `403 RPC 响应泄露敏感信息: ${secret}`);
      }
      // 长度 < 4 的通用值不误伤正常错误文本
      assert.equal(res403.quotas.codex_m!.message?.includes("tier pro"), true);

      // 再测 500 staleError 路径脱敏
      mode = "ok";
      await h.handle.quota.getQuotas({ accountIds: ["ag_m"], forceRefresh: true });
      mode = "err500";
      const res500 = await h.handle.quota.getQuotas({ accountIds: ["ag_m"], forceRefresh: true });
      assert.equal(res500.quotas.ag_m!.status, "stale");
      const json500 = JSON.stringify(res500);
      assert.equal(json500.includes(agProjectId), false, "staleError 不得泄露 projectId");
      assert.equal(json500.includes(agToken), false, "staleError 不得泄露 token");
    } finally {
      await h.cleanup();
    }
  });

  it("智谱缺 percentage 不伪造 100%，越界时间戳不抛 RangeError，unsupportedMessage 后旧 generation 不回退", async () => {
    // 1. 智谱缺 percentage / 非有限值不得伪造 100% 剩余
    const allInvalid = parseZhipuQuota(
      JSON.stringify({
        success: true,
        data: {
          limits: [
            { type: "TOKENS_LIMIT", unit: 3, number: 5 },
            { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: null },
            { type: "TIME_LIMIT", unit: 5, number: 1, percentage: "Infinity" },
          ],
        },
      }),
    );
    assert.equal(allInvalid.ok, false);

    const mixed = parseZhipuQuota(
      JSON.stringify({
        success: true,
        data: {
          limits: [
            { type: "TOKENS_LIMIT", unit: 3, number: 5 }, // 缺 percentage 应跳过
            { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 25, nextResetTime: 1e20 }, // 越界时间戳应安全返回 undefined
          ],
        },
      }),
    );
    assert.equal(mixed.ok, true);
    if (mixed.ok) {
      assert.equal(mixed.data.windows.length, 1);
      assert.equal(mixed.data.windows[0]!.remainingPercent, 75);
      assert.equal(mixed.data.windows[0]!.resetAt, undefined);
    }

    // 2. Codex 与通用 ISO 越界时间戳不抛 RangeError
    const codexOverflow = parseCodexOAuthQuota(
      JSON.stringify({
        rate_limit: {
          primary_window: { used_percent: 30, limit_window_seconds: 18000, reset_at: 1e20 },
          secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_after_seconds: 1e20 },
        },
      }),
      Date.parse("2026-12-23T12:00:00.000Z"),
    );
    assert.equal(codexOverflow.ok, true);
    if (codexOverflow.ok) {
      assert.equal(codexOverflow.data.windows[0]!.resetAt, undefined);
      assert.equal(codexOverflow.data.windows[1]!.resetAt, undefined);
    }
    const kimiOverflow = parseKimiCodeQuota(
      JSON.stringify({
        usage: { limit: 100, used: 10, resetTime: "+999999-01-01T00:00:00Z" },
      }),
    );
    assert.equal(kimiOverflow.ok, true);
    if (kimiOverflow.ok) {
      assert.equal(kimiOverflow.data.windows[0]!.resetAt, undefined);
    }

    // 3. 智谱 unsupportedMessage 清空 lastGood/lastError 后，旧 generation 不得穿透回退
    let callIdx = 0;
    let releaseG1!: () => void;
    let releaseG2!: () => void;
    const g1Blocked = new Promise<void>((resolve) => {
      releaseG1 = resolve;
    });
    const g2Blocked = new Promise<void>((resolve) => {
      releaseG2 = resolve;
    });
    const h = await createHarness({
      quotaTransport: async () => {
        const myCall = ++callIdx;
        if (myCall === 1) {
          await g1Blocked;
          return {
            statusCode: 200,
            bodyText: JSON.stringify({
              success: true,
              data: { level: "pro", limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 20 }] },
            }),
          };
        }
        if (myCall === 2) {
          await g2Blocked;
          return {
            statusCode: 200,
            bodyText: JSON.stringify({
              success: true,
              data: { level: "pro", limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 40 }] },
            }),
          };
        }
        if (myCall === 3) {
          return {
            statusCode: 200,
            bodyText: JSON.stringify({ success: true, data: { level: "payg", limits: [] } }),
          };
        }
        return {
          statusCode: 200,
          bodyText: JSON.stringify({
            success: true,
            data: { level: "max", limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 30 }] },
          }),
        };
      },
    });
    try {
      await h.runtime.ctx.secrets.set("provider:zhipu_gen:api_key", "api_key", "zhipu-gen-secret-123");
      await h.handle.store.mutate((section) => {
        section.accounts.push(
          makeStoredAccount({
            accountId: "zhipu_gen",
            label: "Zhipu Gen",
            baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
            secretRef: "provider:zhipu_gen:api_key",
          }),
        );
        return section;
      });

      const p1 = h.handle.quota.getQuotas({ accountIds: ["zhipu_gen"], forceRefresh: true });
      const p2 = h.handle.quota.getQuotas({ accountIds: ["zhipu_gen"], forceRefresh: true });
      const p3 = h.handle.quota.getQuotas({ accountIds: ["zhipu_gen"], forceRefresh: true });

      const r3 = await p3;
      assert.equal(r3.quotas.zhipu_gen!.status, "unsupported");

      releaseG2();
      const r2 = await p2;
      assert.equal(r2.quotas.zhipu_gen!.status, "unsupported", "旧 generation 2 不得穿透 unsupported 回退");

      releaseG1();
      const r1 = await p1;
      assert.equal(r1.quotas.zhipu_gen!.status, "unsupported", "更旧 generation 1 同样不得回退");

      const r4 = await h.handle.quota.getQuotas({ accountIds: ["zhipu_gen"], forceRefresh: true });
      assert.equal(r4.quotas.zhipu_gen!.status, "ok");
      assert.equal(r4.quotas.zhipu_gen!.windows[0]!.remainingPercent, 70);
    } finally {
      await h.cleanup();
    }
  });

  it("defaultQuotaTransport 拦截 3xx 重定向、>256KB 响应体与超时中止（仅本机 127.0.0.1）", async () => {
    let redirectTargetHits = 0;
    const server = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/redirect-target" });
        res.end();
        return;
      }
      if (req.url === "/redirect-target") {
        redirectTargetHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url === "/too-large") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(Buffer.alloc(QUOTA_MAX_RESPONSE_BYTES + 1024, 0x61));
        return;
      }
      if (req.url === "/timeout") {
        // 故意不响应以验证超时主动销毁中止
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    try {
      const okRes = await defaultQuotaTransport({
        url: `${base}/ok`,
        method: "GET",
        headers: { accept: "application/json" },
        timeoutMs: 2_000,
        maxBytes: QUOTA_MAX_RESPONSE_BYTES,
      });
      assert.equal(okRes.statusCode, 200);
      assert.equal(okRes.bodyText, '{"ok":true}');

      await assert.rejects(
        () =>
          defaultQuotaTransport({
            url: `${base}/redirect`,
            method: "GET",
            headers: {},
            timeoutMs: 2_000,
            maxBytes: QUOTA_MAX_RESPONSE_BYTES,
          }),
        /QUOTA_REDIRECT:302/,
      );
      assert.equal(redirectTargetHits, 0, "严禁跟随 3xx 重定向请求目标路径");

      await assert.rejects(
        () =>
          defaultQuotaTransport({
            url: `${base}/too-large`,
            method: "GET",
            headers: {},
            timeoutMs: 2_000,
            maxBytes: QUOTA_MAX_RESPONSE_BYTES,
          }),
        /QUOTA_RESPONSE_TOO_LARGE/,
      );

      await assert.rejects(
        () =>
          defaultQuotaTransport({
            url: `${base}/timeout`,
            method: "GET",
            headers: {},
            timeoutMs: 120,
            maxBytes: QUOTA_MAX_RESPONSE_BYTES,
          }),
        /QUOTA_TIMEOUT/,
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
