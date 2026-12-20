import assert from "node:assert/strict";
import http, { type IncomingHttpHeaders, type Server as HttpServer } from "node:http";
import { describe, it } from "node:test";
import { pccContracts, providersPreviewGroupRpc, providersProbeDraftRpc, providersToggleGroupRpc } from "../../shared/rpc";
import {
  createProvidersModuleRegistrar,
  type ProvidersModuleHandle,
  type ProvidersModuleOptions,
} from "../../server/modules/providers";
import { createTestSandbox, type TestSandbox } from "../core/helpers/sandbox";

// 改动原因：新增 B1a Providers 后端 RPC（toggle_group / preview_group / probe_draft）正反例单测；影响范围：tests/providers/b1a-providers-rpc.test.ts

interface MockReq {
  method: string;
  pathname: string;
  headers: IncomingHttpHeaders;
}

async function createMockUpstream(
  handler: (req: MockReq, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string; requests: MockReq[]; close(): Promise<void> }> {
  const requests: MockReq[] = [];
  const server: HttpServer = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const rec: MockReq = {
      method: req.method ?? "GET",
      pathname: parsed.pathname,
      headers: { ...req.headers },
    };
    requests.push(rec);
    void Promise.resolve(handler(rec, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(String((err as Error)?.message ?? err));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

function assertNoSecretLeak(text: string, secret: string): void {
  const variants = [
    secret,
    encodeURIComponent(secret),
    Buffer.from(secret, "utf8").toString("base64"),
    JSON.stringify(secret).slice(1, -1),
  ];
  for (const variant of variants) {
    assert.equal(text.includes(variant), false, `输出泄露凭据变体: ${variant}`);
  }
}

async function createHarness(options: ProvidersModuleOptions = {}): Promise<{
  sandbox: TestSandbox;
  handle: ProvidersModuleHandle;
  runtime: ReturnType<TestSandbox["createServer"]>;
  cleanup(): Promise<void>;
}> {
  const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-20T12:00:00.000Z" });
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
  return {
    sandbox,
    handle,
    runtime,
    cleanup: () => sandbox.cleanup(),
  };
}

describe("B1a · Providers 新增 RPC（toggle_group / preview_group / probe_draft）", () => {
  it("pccContracts 正确聚合导出 3 条新增 Providers RPC", () => {
    assert.equal(pccContracts.providersToggleGroup, providersToggleGroupRpc);
    assert.equal(pccContracts.providersPreviewGroup, providersPreviewGroupRpc);
    assert.equal(pccContracts.providersProbeDraft, providersProbeDraftRpc);
    assert.equal(providersToggleGroupRpc.name, "pcc.providers.toggle_group");
    assert.equal(providersPreviewGroupRpc.name, "pcc.providers.preview_group");
    assert.equal(providersProbeDraftRpc.name, "pcc.providers.probe_draft");
  });

  it("toggle_group 支持对坏组（已删账号/缺凭据账号）与空成员组安全启停，不存在组名明确抛错且零落盘", async () => {
    const h = await createHarness();
    try {
      // 写入一个缺凭据账号，以及一个含已删账号+缺凭据账号的坏组和一个空成员组
      await h.handle.store.mutate((section) => {
        section.accounts.push({
          accountId: "acc_no_key",
          label: "Missing Cred Account",
          protocol: "openai_chat",
          authType: "api_key",
          baseUrl: "http://127.0.0.1:18080",
          secretRef: "provider:acc_no_key:api_key",
          disabled: false,
          state: "active",
          cooldownUntil: null,
          consecutiveFailures: 0,
          credentialEpoch: 1,
          models: ["gpt-4o"],
        });
        section.groups.push(
          {
            groupId: "grp_broken",
            name: "Broken Group",
            modelAlias: "alias/broken",
            disabled: false,
            members: [
              { accountId: "acc_deleted_ghost", upstreamModel: "gpt-4o" },
              { accountId: "acc_no_key", upstreamModel: "gpt-4o-mini" },
            ],
          },
          {
            groupId: "grp_empty",
            name: "Empty Group",
            modelAlias: "alias/empty",
            disabled: false,
            members: [],
          },
        );
        return section;
      });

      // 1. 坏组可安全停用与重新启用，且仅改 disabled 与 updatedAt，成员与别名保持原样
      const disableBroken = await h.sandbox.host.invokeRpc<
        { name: string; disabled: boolean },
        { ok: true; name: string; disabled: boolean }
      >("pcc.providers.toggle_group", { name: "Broken Group", disabled: true });
      assert.deepEqual(disableBroken, { ok: true, name: "Broken Group", disabled: true });

      const brokenAfterDisable = h.handle.store.getHotSection().groups.find((g) => g.name === "Broken Group")!;
      assert.equal(brokenAfterDisable.disabled, true);
      assert.equal(brokenAfterDisable.updatedAt, "2026-12-20T12:00:00.000Z");
      assert.equal(brokenAfterDisable.members.length, 2);

      h.sandbox.clock.advanceBy(5_000);
      const enableBroken = await h.sandbox.host.invokeRpc<
        { name: string; disabled: boolean },
        { ok: true; name: string; disabled: boolean }
      >("pcc.providers.toggle_group", { name: "Broken Group", disabled: false });
      assert.deepEqual(enableBroken, { ok: true, name: "Broken Group", disabled: false });
      const brokenAfterEnable = h.handle.store.getHotSection().groups.find((g) => g.name === "Broken Group")!;
      assert.equal(brokenAfterEnable.disabled, false);
      assert.equal(brokenAfterEnable.updatedAt, "2026-12-20T12:00:05.000Z");

      // 2. 空成员组可安全停用
      const disableEmpty = await h.sandbox.host.invokeRpc<
        { name: string; disabled: boolean },
        { ok: true; name: string; disabled: boolean }
      >("pcc.providers.toggle_group", { name: "Empty Group", disabled: true });
      assert.deepEqual(disableEmpty, { ok: true, name: "Empty Group", disabled: true });
      assert.equal(h.handle.store.getHotSection().groups.find((g) => g.name === "Empty Group")?.disabled, true);

      // 3. 并发切换同一组不出现竞态错误
      await Promise.all([
        h.sandbox.host.invokeRpc("pcc.providers.toggle_group", { name: "Empty Group", disabled: false }),
        h.sandbox.host.invokeRpc("pcc.providers.toggle_group", { name: "Empty Group", disabled: true }),
      ]);
      assert.equal(h.handle.store.getHotSection().groups.find((g) => g.name === "Empty Group")?.disabled, true);

      // 4. 不存在的组名明确抛错且零落盘
      const writesBefore = h.sandbox.writeEvents.length;
      await assert.rejects(
        () => h.sandbox.host.invokeRpc("pcc.providers.toggle_group", { name: "No Such Group", disabled: true }),
        /未找到路由组/,
      );
      assert.equal(h.sandbox.writeEvents.length, writesBefore, "不存在组名时不得写入磁盘");
    } finally {
      await h.cleanup();
    }
  });

  it("preview_group 纯只读零落盘，准确识别五态、冷却跳过、重复成员、别名冲突与空成员", async () => {
    const h = await createHarness();
    try {
      const nowMs = h.sandbox.clock.now();
      await h.runtime.ctx.secrets.set("provider:acc_ready:api_key", "api_key", "sk-ready-secret-123456");
      await h.runtime.ctx.secrets.set("provider:acc_cool:api_key", "api_key", "sk-cool-secret-123456");
      await h.runtime.ctx.secrets.set("provider:acc_dis:api_key", "api_key", "sk-dis-secret-123456");

      await h.handle.store.mutate((section) => {
        section.accounts.push(
          {
            accountId: "acc_ready",
            label: "Ready Provider",
            protocol: "openai_chat",
            authType: "api_key",
            baseUrl: "https://api.example.com",
            secretRef: "provider:acc_ready:api_key",
            disabled: false,
            state: "active",
            cooldownUntil: null,
            consecutiveFailures: 0,
            credentialEpoch: 1,
            models: ["gpt-4o", "shared-model"],
          },
          {
            accountId: "acc_cool",
            label: "Cooling Provider",
            protocol: "openai_chat",
            authType: "api_key",
            baseUrl: "https://api.example.com",
            secretRef: "provider:acc_cool:api_key",
            disabled: false,
            state: "cooldown",
            cooldownUntil: nowMs + 42_300,
            consecutiveFailures: 2,
            credentialEpoch: 1,
            models: ["gpt-4o"],
          },
          {
            accountId: "acc_dis",
            label: "Disabled Provider",
            protocol: "openai_chat",
            authType: "api_key",
            baseUrl: "https://api.example.com",
            secretRef: "provider:acc_dis:api_key",
            disabled: true,
            state: "disabled",
            cooldownUntil: null,
            consecutiveFailures: 0,
            credentialEpoch: 1,
            models: ["gpt-4o"],
          },
          {
            accountId: "acc_nocred",
            label: "No Cred Provider",
            protocol: "openai_chat",
            authType: "api_key",
            baseUrl: "https://api.example.com",
            secretRef: "provider:acc_nocred:api_key",
            disabled: false,
            state: "active",
            cooldownUntil: null,
            consecutiveFailures: 0,
            credentialEpoch: 1,
            models: ["gpt-4o"],
          },
        );
        section.groups.push({
          groupId: "grp_existing",
          name: "Existing Pool",
          modelAlias: "pool/existing",
          disabled: false,
          members: [{ accountId: "acc_ready", upstreamModel: "gpt-4o" }],
        });
        return section;
      });

      const writesBefore = h.sandbox.writeEvents.length;

      // 1. 混合成员预览：覆盖 ready/cooldown/disabled/missing_cred/not_found + 重复下标 + 组别名冲突
      const res = await h.sandbox.host.invokeRpc<
        {
          name?: string;
          modelAlias?: string;
          members: Array<{ accountId: string; upstreamModel: string }>;
        },
        {
          resolvedChain: Array<{
            index: number;
            accountId: string;
            accountLabel?: string;
            upstreamModel: string;
            status: string;
            cooldownSec?: number;
            willSkip: boolean;
            reason?: string;
          }>;
          usableCount: number;
          hasAliasCollision: boolean;
          collisionModel?: string;
          duplicateIndices: number[];
        }
      >("pcc.providers.preview_group", {
        name: "Draft Pool",
        modelAlias: "pool/existing",
        members: [
          { accountId: "acc_ready", upstreamModel: "gpt-4o" },
          { accountId: "acc_cool", upstreamModel: "gpt-4o" },
          { accountId: "acc_dis", upstreamModel: "gpt-4o" },
          { accountId: "acc_nocred", upstreamModel: "gpt-4o" },
          { accountId: "acc_ghost", upstreamModel: "gpt-4o" },
          { accountId: "acc_ready", upstreamModel: "gpt-4o" }, // 重复 (accountId, upstreamModel)
        ],
      });

      assert.equal(res.resolvedChain.length, 6);
      assert.equal(res.resolvedChain[0]?.status, "ready");
      assert.equal(res.resolvedChain[0]?.willSkip, false);
      assert.equal(res.resolvedChain[0]?.accountLabel, "Ready Provider");

      assert.equal(res.resolvedChain[1]?.status, "cooldown");
      assert.equal(res.resolvedChain[1]?.willSkip, true);
      assert.equal(res.resolvedChain[1]?.cooldownSec, 43);

      assert.equal(res.resolvedChain[2]?.status, "disabled");
      assert.equal(res.resolvedChain[2]?.willSkip, true);

      assert.equal(res.resolvedChain[3]?.status, "missing_cred");
      assert.equal(res.resolvedChain[3]?.willSkip, true);

      assert.equal(res.resolvedChain[4]?.status, "not_found");
      assert.equal(res.resolvedChain[4]?.willSkip, true);
      assert.equal(res.resolvedChain[4]?.accountLabel, undefined);

      assert.equal(res.usableCount, 2);
      assert.deepEqual(res.duplicateIndices, [5]);
      assert.equal(res.hasAliasCollision, true);
      assert.equal(res.collisionModel, "pool/existing");

      // 2. 与已启用账号声明模型碰撞也应识别
      const modelCollision = await h.sandbox.host.invokeRpc<
        { name?: string; modelAlias?: string; members: Array<{ accountId: string; upstreamModel: string }> },
        { hasAliasCollision: boolean; collisionModel?: string; usableCount: number; resolvedChain: unknown[]; duplicateIndices: number[] }
      >("pcc.providers.preview_group", {
        name: "Brand New",
        modelAlias: "shared-model",
        members: [],
      });
      assert.equal(modelCollision.hasAliasCollision, true);
      assert.equal(modelCollision.collisionModel, "shared-model");
      assert.equal(modelCollision.usableCount, 0);
      assert.deepEqual(modelCollision.resolvedChain, []);
      assert.deepEqual(modelCollision.duplicateIndices, []);

      // 3. 编辑既有路由组自身时，不误报与自己的别名冲突
      const selfEdit = await h.sandbox.host.invokeRpc<
        { name?: string; modelAlias?: string; members: Array<{ accountId: string; upstreamModel: string }> },
        { hasAliasCollision: boolean; collisionModel?: string }
      >("pcc.providers.preview_group", {
        name: "Existing Pool",
        modelAlias: "pool/existing",
        members: [{ accountId: "acc_ready", upstreamModel: "gpt-4o" }],
      });
      assert.equal(selfEdit.hasAliasCollision, false);
      assert.equal(selfEdit.collisionModel, undefined);

      assert.equal(h.sandbox.writeEvents.length, writesBefore, "preview_group 必须严格零落盘");
    } finally {
      await h.cleanup();
    }
  });

  it("probe_draft 零落盘探测成功、安全复用同目标 Vault 密钥、拦截跨目标偷渡/重定向/脏 URL 且错误绝不泄露明文密钥", async () => {
    const validKey = "sk-draft-secret-token-987654";
    const vaultKey = "sk-vault-bound-secret-554433";
    const mockGood = await createMockUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.pathname === "/redirect/v1/models") {
        res.statusCode = 302;
        res.setHeader("location", "http://127.0.0.1:9999/evil");
        res.end();
        return;
      }
      if (req.pathname === "/auth-fail/v1/models") {
        res.statusCode = 401;
        // 故意在错误响应体中回显密钥测试脱敏边界
        res.end(JSON.stringify({ error: `invalid key ${validKey}` }));
        return;
      }
      if (req.headers.authorization === `Bearer ${validKey}` || req.headers.authorization === `Bearer ${vaultKey}`) {
        res.end(
          JSON.stringify({
            data: [
              { id: "gpt-4.1" },
              { id: "gpt-4.1-mini" },
              { id: `leaked-${validKey}` }, // 含凭据的模型名必须被隔离过滤
            ],
          }),
        );
        return;
      }
      res.statusCode = 401;
      res.end(JSON.stringify({ error: "unauthorized" }));
    });

    const mockEvil = await createMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.end(JSON.stringify({ data: [{ id: "stolen" }] }));
    });

    const h = await createHarness({ discoveryTimeoutMs: 500 });
    try {
      // 预先保存一个绑定 mockGood 的账号（用于测试同目标复用与跨目标拒绝）
      const upsert = await h.sandbox.host.invokeRpc<Record<string, unknown>, { ok: true; account: { accountId: string } }>(
        "pcc.providers.upsert_account",
        {
          label: "Saved OpenAI",
          protocol: "openai_chat",
          baseUrl: mockGood.baseUrl,
          apiKey: vaultKey,
          models: ["gpt-4.1"],
        },
      );
      assert.equal(upsert.ok, true);
      const savedAccountId = upsert.account.accountId;

      const writesBefore = h.sandbox.writeEvents.length;

      // 1. 临时 apiKey 探测成功，且过滤含凭据的模型名、严格零落盘
      const okRes = await h.sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; latencyMs: number; discoveredCount: number; sampleModels: string[]; message?: string }
      >("pcc.providers.probe_draft", {
        protocol: "openai_chat",
        baseUrl: mockGood.baseUrl,
        apiKey: validKey,
        models: ["gpt-4.1"],
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.discoveredCount, 2);
      assert.deepEqual(okRes.sampleModels, ["gpt-4.1", "gpt-4.1-mini"]);
      assert.equal(okRes.latencyMs >= 0, true);
      assertNoSecretLeak(JSON.stringify(okRes), validKey);

      // 2. 编辑态传 accountId 且同协议+同 baseUrl 允许只读复用 Vault 密钥
      const reuseSame = await h.sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; discoveredCount: number; sampleModels: string[] }
      >("pcc.providers.probe_draft", {
        protocol: "openai_chat",
        baseUrl: mockGood.baseUrl,
        accountId: savedAccountId,
      });
      assert.equal(reuseSame.ok, true);
      assert.equal(reuseSame.discoveredCount, 2);
      assertNoSecretLeak(JSON.stringify(reuseSame), vaultKey);

      // 3. 负例：跨目标篡改 baseUrl 试图复用既有 accountId Vault 密钥 -> 必须硬拒且恶意目标 0 请求
      const crossUrl = await h.sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; errorCode?: string; message?: string }
      >("pcc.providers.probe_draft", {
        protocol: "openai_chat",
        baseUrl: mockEvil.baseUrl,
        accountId: savedAccountId,
      });
      assert.equal(crossUrl.ok, false);
      assert.equal(crossUrl.errorCode, "API_KEY_REQUIRED");
      assert.equal(mockEvil.requests.length, 0, "跨目标复用 Vault 密钥前必须阻断网络请求");
      assertNoSecretLeak(JSON.stringify(crossUrl), vaultKey);

      // 4. 负例：跨协议篡改试图复用既有 accountId Vault 密钥 -> 必须硬拒
      const crossProto = await h.sandbox.host.invokeRpc<
        Record<string, unknown>,
        { ok: boolean; errorCode?: string }
      >("pcc.providers.probe_draft", {
        protocol: "anthropic_messages",
        baseUrl: mockGood.baseUrl,
        accountId: savedAccountId,
      });
      assert.equal(crossProto.ok, false);
      assert.equal(crossProto.errorCode, "API_KEY_REQUIRED");

      // 5. 负例：URL 含 ?query / #fragment / HTTP 302 重定向 / 非环回 loopback-none / 非法 bearer
      const badQuery = await h.sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean; errorCode?: string }>(
        "pcc.providers.probe_draft",
        { protocol: "openai_chat", baseUrl: `${mockGood.baseUrl}?api_key=${validKey}`, apiKey: validKey },
      );
      assert.equal(badQuery.ok, false);
      assert.equal(badQuery.errorCode, "INVALID_TARGET");
      assertNoSecretLeak(JSON.stringify(badQuery), validKey);

      const badFragment = await h.sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean; errorCode?: string }>(
        "pcc.providers.probe_draft",
        { protocol: "openai_chat", baseUrl: `${mockGood.baseUrl}#frag`, apiKey: validKey },
      );
      assert.equal(badFragment.ok, false);
      assert.equal(badFragment.errorCode, "INVALID_TARGET");

      const redirectRes = await h.sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean; errorCode?: string }>(
        "pcc.providers.probe_draft",
        { protocol: "openai_chat", baseUrl: `${mockGood.baseUrl}/redirect`, apiKey: validKey },
      );
      assert.equal(redirectRes.ok, false);
      assert.equal(redirectRes.errorCode, "INVALID_TARGET");

      const badLoopback = await h.sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean; errorCode?: string }>(
        "pcc.providers.probe_draft",
        { protocol: "openai_chat", baseUrl: "https://example.com", credentialMode: "loopback-none" },
      );
      assert.equal(badLoopback.ok, false);
      assert.equal(badLoopback.errorCode, "INVALID_TARGET");

      const badBearer = await h.sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean; errorCode?: string }>(
        "pcc.providers.probe_draft",
        { protocol: "openai_chat", baseUrl: mockGood.baseUrl, credentialMode: "bearer", apiKey: validKey },
      );
      assert.equal(badBearer.ok, false);
      assert.equal(badBearer.errorCode, "UNSUPPORTED");

      // 6. 负例：鉴权失败错误响应严格脱敏，绝不含临时密钥明文或编码变体
      const authFail = await h.sandbox.host.invokeRpc<Record<string, unknown>, { ok: boolean; errorCode?: string; message?: string }>(
        "pcc.providers.probe_draft",
        { protocol: "openai_chat", baseUrl: `${mockGood.baseUrl}/auth-fail`, apiKey: validKey },
      );
      assert.equal(authFail.ok, false);
      assert.equal(authFail.errorCode, "UPSTREAM_AUTH");
      assertNoSecretLeak(JSON.stringify(authFail), validKey);

      assert.equal(h.sandbox.writeEvents.length, writesBefore, "probe_draft 全程必须严格零落盘");
    } finally {
      await mockGood.close();
      await mockEvil.close();
      await h.cleanup();
    }
  });
});
