import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http, { type IncomingHttpHeaders, type Server as HttpServer } from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyCustomModeToDraft,
  applyModeChangeToDraft,
  buildAccountUpsertPayload,
  buildDiscoverModelsPayload,
  createEmptyAccountFormDraft,
  mergeDiscoveredModelsIntoDraft,
  type AccountFormDraft,
  type AccountTargetBaseline,
} from "../../client/tabs/providers/providerPresetHelpers";
import * as presetHelpers from "../../client/tabs/providers/providerPresetHelpers";
import { VaultError } from "../../server/core/secrets-vault";
import { createProvidersModuleRegistrar, type ProvidersModuleHandle } from "../../server/modules/providers";
import { buildUpstreamUrl } from "../../server/modules/providers/helpers/upstream-request";
import { createTestSandbox, type TestSandbox } from "../core/helpers/sandbox";
import { createDeferred } from "./fixtures/mock-upstream";

// 改动原因：PQS-04A 定向回归测试（目标切换清旧凭据/元数据、Vault/ConfigStore 原子版本化与并发读隔离、保存/发现统一 URL 校验与 pathname 拼接）；业务背景：对应工单 PQS-04A 第 1/3/4 项；影响范围：tests/providers/

interface CapturedRequest {
  method: string;
  url: string;
  pathname: string;
  headers: IncomingHttpHeaders;
}

async function createMockHttpUpstream(
  responder: (req: CapturedRequest, res: http.ServerResponse) => void,
): Promise<{
  port: number;
  baseUrl: string;
  requests: CapturedRequest[];
  close(): Promise<void>;
}> {
  const requests: CapturedRequest[] = [];
  const server: HttpServer = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const rec: CapturedRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      pathname: parsed.pathname,
      headers: { ...req.headers },
    };
    requests.push(rec);
    req.resume();
    req.on("end", () => {
      responder(rec, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;
  return {
    port,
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

async function createPqs04aHarness(existingSandbox?: TestSandbox): Promise<{
  sandbox: TestSandbox;
  port: number;
  gatewayToken: string;
  handle: ProvidersModuleHandle;
  runtime: ReturnType<TestSandbox["createServer"]>;
  cleanup(): Promise<void>;
}> {
  const sandbox = existingSandbox ?? (await createTestSandbox({ initialIsoTime: "2026-12-02T00:00:00Z" }));
  let handle!: ProvidersModuleHandle;
  const runtime = sandbox.createServer({
    initialPort: 0,
    modules: [
      createProvidersModuleRegistrar({}, (h) => {
        handle = h;
      }),
    ],
  });
  await runtime.readyPromise;
  const port = runtime.httpServer.getActivePort();
  assert.ok(port && port > 0);
  await sandbox.host.invokeRpc("pcc.runtime.rotate_token", {});
  const gatewayToken = runtime.ctx.secrets.get("gateway:local_bearer") ?? "";
  assert.ok(gatewayToken.length > 8);
  return {
    sandbox,
    port,
    gatewayToken,
    handle,
    runtime,
    async cleanup() {
      await sandbox.cleanup();
    },
  };
}

describe("PQS-04A · 目标切换、凭据一致性与统一 URL 契约", () => {
  it("1. 表单换目标/切模式/切自定义后旧凭据与旧模型元数据失效，同 ID 新发现元数据可保存", async () => {
    const applyBaseUrlChangeToDraft = (presetHelpers as Record<string, unknown>).applyBaseUrlChangeToDraft as
      | ((prev: AccountFormDraft, nextBaseUrl: string) => AccountFormDraft)
      | undefined;
    assert.equal(typeof applyBaseUrlChangeToDraft, "function", "必须导出 applyBaseUrlChangeToDraft 供表单改 URL 时作废旧状态");

    // 1a. 新建态：先填目标 A 与 Key 并合并发现元数据，随后改 baseUrl 到目标 B
    const newDraftWithDiscovery = mergeDiscoveredModelsIntoDraft(
      {
        ...createEmptyAccountFormDraft(),
        label: "new-target-switch",
        protocol: "openai_chat",
        baseUrl: "https://target-a.example.com/v1",
        apiKey: "sk-synth-target-a",
        modelsText: "shared-model",
      },
      [
        {
          id: "shared-model",
          displayName: "Target A Model",
          contextWindow: 32000,
          maxOutputTokens: 4096,
        },
      ],
    );

    // 仅调整尾斜杠或主机大小写不算换目标，应保留 Key 与元数据
    const sameNormDraft = applyBaseUrlChangeToDraft!(newDraftWithDiscovery, "https://TARGET-A.EXAMPLE.COM/v1/");
    assert.equal(sameNormDraft.apiKey, "sk-synth-target-a");
    assert.equal(sameNormDraft.modelMetadataMap["shared-model"]?.contextWindow, 32000);

    // 更换为目标 B：旧 Key 与旧目标元数据必须同时清空
    const movedNewDraft = applyBaseUrlChangeToDraft!(newDraftWithDiscovery, "https://target-b.example.com/v1");
    assert.equal(movedNewDraft.apiKey, "", "新建态换 baseUrl 必须清空旧 Key");
    assert.deepEqual(movedNewDraft.modelMetadataMap, {}, "换 baseUrl 后必须清空旧目标元数据");

    // 未重输 Key 时发现与保存均拦截
    const discoverBlocked = buildDiscoverModelsPayload({
      editingAccountId: null,
      editingNeedsCredentials: false,
      baseline: null,
      draft: movedNewDraft,
    });
    assert.equal(discoverBlocked.ok, false);
    const saveBlocked = buildAccountUpsertPayload({
      editingAccountId: null,
      editingNeedsCredentials: false,
      baseline: null,
      draft: movedNewDraft,
    });
    assert.equal(saveBlocked.ok, false);

    // 在目标 B 拉取到同 ID 模型并填入新 Key 后，保存应使用目标 B 的新元数据而非目标 A
    const discoveredAtB = mergeDiscoveredModelsIntoDraft(
      { ...movedNewDraft, apiKey: "sk-synth-target-b" },
      [
        {
          id: "shared-model",
          displayName: "Target B Model",
          contextWindow: 128000,
          maxOutputTokens: 16384,
        },
      ],
    );
    const builtNewB = buildAccountUpsertPayload({
      editingAccountId: null,
      editingNeedsCredentials: false,
      baseline: null,
      draft: discoveredAtB,
    });
    assert.equal(builtNewB.ok, true);
    if (builtNewB.ok) {
      assert.equal(builtNewB.payload.apiKey, "sk-synth-target-b");
      assert.deepEqual(builtNewB.payload.modelMetadata, [
        {
          id: "shared-model",
          displayName: "Target B Model",
          contextWindow: 128000,
          maxOutputTokens: 16384,
        },
      ]);
    }

    // 1b. 编辑态：已有账号含 baselineMetadataIds=["shared-model"]，改 baseUrl 后重新拉取同 ID 模型必须可保存
    const baseline: AccountTargetBaseline = {
      protocol: "openai_chat",
      baseUrl: "https://target-a.example.com/v1",
      pathMode: "legacy",
      credentialMode: "protocol-default",
    };
    const editDraft: AccountFormDraft = {
      ...createEmptyAccountFormDraft(),
      label: "edit-acct",
      protocol: "openai_chat",
      baseUrl: "https://target-a.example.com/v1",
      pathMode: "legacy",
      credentialMode: "protocol-default",
      modelsText: "shared-model",
      modelMetadataMap: {
        "shared-model": { id: "shared-model", displayName: "Old Edit A", contextWindow: 16000 },
      },
      baselineMetadataIds: ["shared-model"],
    };

    const editAfterUrlChange = applyBaseUrlChangeToDraft!(editDraft, "https://target-b.example.com/v1");
    assert.deepEqual(editAfterUrlChange.modelMetadataMap, {});
    assert.deepEqual(editAfterUrlChange.baselineMetadataIds, []);

    const editAfterDiscoverB = mergeDiscoveredModelsIntoDraft(
      { ...editAfterUrlChange, apiKey: "sk-synth-edit-b" },
      [{ id: "shared-model", displayName: "Fresh Edit B", contextWindow: 200000 }],
    );
    const builtEditB = buildAccountUpsertPayload({
      editingAccountId: "acct_edit_1",
      editingNeedsCredentials: false,
      baseline,
      draft: editAfterDiscoverB,
    });
    assert.equal(builtEditB.ok, true);
    if (builtEditB.ok) {
      assert.deepEqual(builtEditB.payload.modelMetadata, [
        { id: "shared-model", displayName: "Fresh Edit B", contextWindow: 200000 },
      ]);
    }

    // 1c. 切模式（含非基线发现元数据）与切自定义也必须清空目标专属元数据
    const withNonBaseline = mergeDiscoveredModelsIntoDraft(editDraft, [
      { id: "extra-from-a", displayName: "Extra A", contextWindow: 64000 },
    ]);
    const afterModeSwitch = applyModeChangeToDraft(withNonBaseline, { pathMode: "base-relative" });
    assert.deepEqual(afterModeSwitch.modelMetadataMap, {}, "切路径模式后非基线旧发现元数据也必须清空");
    assert.deepEqual(afterModeSwitch.baselineMetadataIds, []);

    const afterCustom = applyCustomModeToDraft({ ...withNonBaseline, apiKey: "sk-temp-custom" });
    assert.equal(afterCustom.apiKey, "");
    assert.deepEqual(afterCustom.modelMetadataMap, {}, "切自定义模式后必须清空旧目标元数据");
    assert.deepEqual(afterCustom.baselineMetadataIds, []);

    // 1d. 验证 ProvidersTab.tsx URL 输入绑定已接入 applyBaseUrlChangeToDraft（不再仅透传 baseUrl）
    const providersTabSource = await fs.readFile(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/tabs/providers/ProvidersTab.tsx"),
      "utf8",
    );
    assert.equal(
      providersTabSource.includes("applyBaseUrlChangeToDraft"),
      true,
      "ProvidersTab.tsx API URL onChangeText 必须使用 applyBaseUrlChangeToDraft",
    );
  });

  it("2. Vault/ConfigStore 写入失败保留原绑定，并发网关与探活同版本读取，且兼容存量无版本引用", async () => {
    const oldKey = "sk-synth-old-bound-111";
    const newKey = "sk-synth-new-bound-222";

    const mockOld = await createMockHttpUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.pathname.endsWith("/chat/completions")) {
        res.end(
          JSON.stringify({
            id: "cmpl_old",
            object: "chat.completion",
            model: "m-shared",
            choices: [{ index: 0, message: { role: "assistant", content: "ok-old" }, finish_reason: "stop" }],
          }),
        );
        return;
      }
      res.end(JSON.stringify({ data: [{ id: "m-shared" }] }));
    });
    const mockNew = await createMockHttpUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.pathname.endsWith("/chat/completions")) {
        res.end(
          JSON.stringify({
            id: "cmpl_new",
            object: "chat.completion",
            model: "m-shared",
            choices: [{ index: 0, message: { role: "assistant", content: "ok-new" }, finish_reason: "stop" }],
          }),
        );
        return;
      }
      res.end(JSON.stringify({ data: [{ id: "m-shared" }] }));
    });

    const h = await createPqs04aHarness();
    try {
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<any, any>(name, input);

      // 2a. 创建初始账号（验证存量无 :vN 引用格式仍兼容同目标更新/探活/网关）
      const created = await rpc("pcc.providers.upsert_account", {
        label: "Atom Bound",
        protocol: "openai_chat",
        baseUrl: `${mockOld.baseUrl}/v1`,
        apiKey: oldKey,
        models: ["m-shared"],
      });
      assert.equal(created.ok, true);
      const accountId = created.account.accountId as string;

      // 2b. 注入 ConfigStore 写盘故障：切换新目标+新 Key 失败后，旧账号仍使用旧 Key，且无新 Key 暂存残留
      const unsubFail = h.sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("config.json")) {
            throw new Error("INJECTED_CONFIG_WRITE_FAIL");
          }
        },
      });
      await assert.rejects(
        rpc("pcc.providers.upsert_account", {
          accountId,
          label: "Atom Bound Moved",
          protocol: "openai_chat",
          baseUrl: `${mockNew.baseUrl}/v1`,
          apiKey: newKey,
          models: ["m-shared"],
        }),
      );
      unsubFail();

      const snapAfterFail = h.handle.store.getAccountSnapshot(accountId)!;
      assert.equal(snapAfterFail.baseUrl, `${mockOld.baseUrl}/v1`);
      assert.equal(h.runtime.ctx.secrets.get(snapAfterFail.secretRef), oldKey, "Config 写失败后旧目标必须保留旧 Key");
      for (const ref of h.runtime.ctx.secrets.listRefs()) {
        assert.notEqual(h.runtime.ctx.secrets.get(ref), newKey, "写失败回滚后 Vault 不得残留新 Key");
      }

      const probeAfterFail = await rpc("pcc.providers.test_account", { accountId });
      assert.equal(probeAfterFail.ok, true);
      assert.equal(mockNew.requests.length, 0);
      assert.equal(mockOld.requests[mockOld.requests.length - 1]!.headers.authorization, `Bearer ${oldKey}`);

      // 2c. 注入 ConfigStore 写盘故障：切换为 loopback-none 失败后，旧 Vault Key 不得提前被删除
      const unsubLoopFail = h.sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("config.json")) {
            throw new Error("INJECTED_CONFIG_LOOPBACK_FAIL");
          }
        },
      });
      await assert.rejects(
        rpc("pcc.providers.upsert_account", {
          accountId,
          label: "Atom Bound Loopback",
          protocol: "openai_chat",
          baseUrl: "http://127.0.0.1:11434/v1",
          credentialMode: "loopback-none",
          models: ["m-shared"],
        }),
      );
      unsubLoopFail();
      assert.equal(
        h.runtime.ctx.secrets.get(h.handle.store.getAccountSnapshot(accountId)!.secretRef),
        oldKey,
        "切 loopback-none 写盘失败时不得提前删除旧 Vault 凭据",
      );

      // 2d. 屏障验证：upsert_account 写 ConfigStore 期间并发探活与网关转发，只允许配对同版本 (target, key)
      mockOld.requests.length = 0;
      mockNew.requests.length = 0;
      const enteredConfigWrite = createDeferred<void>();
      const releaseConfigWrite = createDeferred<void>();
      let barrierHit = false;
      const unsubBarrier = h.sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: async (ctx) => {
          if (!barrierHit && ctx.filePath?.includes("config.json")) {
            barrierHit = true;
            enteredConfigWrite.resolve();
            await releaseConfigWrite.promise;
          }
        },
      });

      const upsertPromise = rpc("pcc.providers.upsert_account", {
        accountId,
        label: "Atom Bound v2",
        protocol: "openai_chat",
        baseUrl: `${mockNew.baseUrl}/v1`,
        apiKey: newKey,
        models: ["m-shared"],
      });

      await enteredConfigWrite.promise;
      // 提交尚未落盘完成时并发执行探活与网关请求，必须全部命中旧目标且携带 oldKey
      const [probeMid, gwMid] = await Promise.all([
        rpc("pcc.providers.test_account", { accountId }),
        fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${h.gatewayToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ model: "m-shared", stream: false, messages: [{ role: "user", content: "hi" }] }),
        }),
      ]);
      assert.equal(probeMid.ok, true);
      assert.equal(gwMid.status, 200);

      releaseConfigWrite.resolve();
      const upsertDone = await upsertPromise;
      unsubBarrier();
      assert.equal(upsertDone.ok, true);

      const [probeAfter, gwAfter] = await Promise.all([
        rpc("pcc.providers.test_account", { accountId }),
        fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${h.gatewayToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ model: "m-shared", stream: false, messages: [{ role: "user", content: "hi2" }] }),
        }),
      ]);
      assert.equal(probeAfter.ok, true);
      assert.equal(gwAfter.status, 200);

      assert.ok(mockOld.requests.length >= 2);
      assert.ok(mockNew.requests.length >= 2);
      for (const req of mockOld.requests) {
        assert.equal(req.headers.authorization, `Bearer ${oldKey}`, "旧目标绝不能收到新 Key");
      }
      for (const req of mockNew.requests) {
        assert.equal(req.headers.authorization, `Bearer ${newKey}`, "新目标绝不能收到旧 Key");
      }

      // 旧版本 Vault 引用在提交后已被清理
      assert.equal(h.runtime.ctx.secrets.get(`provider:${accountId}:api_key`), undefined);
      assert.equal(h.runtime.ctx.secrets.get(`provider:${accountId}:api_key:v2`), newKey);
    } finally {
      await h.cleanup();
      await mockOld.close();
      await mockNew.close();
    }
  });

  it("3. 保存与发现统一 URL 校验（拒绝 userinfo/query/fragment/port=0/非 http），pathname 安全拼接，正常子路径与省略旧模式兼容", async () => {
    const mock = await createMockHttpUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.pathname === "/sub/v1/models") {
        res.end(JSON.stringify({ data: [{ id: "sub-m1" }] }));
        return;
      }
      if (req.pathname === "/sub/v1/chat/completions") {
        res.end(
          JSON.stringify({
            id: "cmpl_sub",
            object: "chat.completion",
            model: "sub-m1",
            choices: [{ index: 0, message: { role: "assistant", content: "ok-sub" }, finish_reason: "stop" }],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: `unexpected ${req.pathname}` } }));
    });

    const h = await createPqs04aHarness();
    try {
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<any, any>(name, input);
      const unsafeUrls = [
        "http://user:pass@127.0.0.1:18080/v1",
        "https://token@api.example.com/v1",
        "https://api.example.com/v1?api-key=leak",
        "https://api.example.com/v1#secret-fragment",
        "http://127.0.0.1:0/v1",
        "ftp://127.0.0.1:21/v1",
      ];

      for (const badUrl of unsafeUrls) {
        // 前端校验拒绝
        const uiDiscover = buildDiscoverModelsPayload({
          editingAccountId: null,
          editingNeedsCredentials: false,
          baseline: null,
          draft: { ...createEmptyAccountFormDraft(), baseUrl: badUrl, apiKey: "sk-synth-1" },
        });
        assert.equal(uiDiscover.ok, false, `前端发现校验必须拒绝: ${badUrl}`);

        const uiSave = buildAccountUpsertPayload({
          editingAccountId: null,
          editingNeedsCredentials: false,
          baseline: null,
          draft: { ...createEmptyAccountFormDraft(), label: "bad", baseUrl: badUrl, apiKey: "sk-synth-1" },
        });
        assert.equal(uiSave.ok, false, `前端保存校验必须拒绝: ${badUrl}`);

        // 服务端发现 RPC 拒绝
        const rpcDiscover = await rpc("pcc.providers.discover_models", {
          protocol: "openai_chat",
          baseUrl: badUrl,
          apiKey: "sk-synth-1",
        });
        assert.equal(rpcDiscover.ok, false, `服务端发现必须拒绝: ${badUrl}`);
        assert.equal(rpcDiscover.code, "INVALID_TARGET");

        // 服务端保存 RPC 拒绝且零写入
        let rejectedOrFalse = false;
        try {
          const rpcSave = await rpc("pcc.providers.upsert_account", {
            label: "bad-rpc",
            protocol: "openai_chat",
            baseUrl: badUrl,
            apiKey: "sk-synth-1",
            models: ["m1"],
          });
          rejectedOrFalse = rpcSave.ok === false;
        } catch {
          rejectedOrFalse = true;
        }
        assert.equal(rejectedOrFalse, true, `服务端保存 RPC 必须拒绝: ${badUrl}`);
      }

      assert.equal(h.handle.store.getHotSection().accounts.length, 0, "非法 URL 保存失败后不得写入任何账号");
      assert.deepEqual(
        h.runtime.ctx.secrets.listRefs().filter((ref) => ref.startsWith("provider:")),
        [],
        "非法 URL 保存失败后不得写入任何账号凭据",
      );

      // buildUpstreamUrl 必须基于 URL.pathname 拼接动作，保留已有 query 而不把动作塞进 query
      const withQuery = buildUpstreamUrl("https://api.example.com/v1?api-version=2025", "/v1/chat/completions", "legacy");
      assert.equal(withQuery.pathname, "/v1/chat/completions");
      assert.equal(withQuery.search, "?api-version=2025");

      const subLegacy = buildUpstreamUrl("https://proxy.example.com/custom/sub/", "/v1/messages", "legacy");
      assert.equal(subLegacy.pathname, "/custom/sub/v1/messages");

      const subBaseRel = buildUpstreamUrl("https://proxy.example.com/custom/sub/", "/v1/responses", "base-relative");
      assert.equal(subBaseRel.pathname, "/custom/sub/responses");

      // 正常子路径保存、发现、省略旧模式更新兼容
      const created = await rpc("pcc.providers.upsert_account", {
        label: "Subpath Account",
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/sub/v1`,
        apiKey: "sk-synth-sub",
        models: ["sub-m1"],
      });
      assert.equal(created.ok, true);

      const discovered = await rpc("pcc.providers.discover_models", {
        accountId: created.account.accountId,
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/sub/v1/`,
      });
      assert.equal(discovered.ok, true);
      assert.equal(discovered.models[0]?.id, "sub-m1");

      // 省略 pathMode / credentialMode / apiKey 同目标更新兼容
      const updated = await rpc("pcc.providers.upsert_account", {
        accountId: created.account.accountId,
        label: "Subpath Account Renamed",
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/sub/v1`,
        models: ["sub-m1"],
      });
      assert.equal(updated.ok, true);
      assert.equal(updated.account.pathMode, "legacy");
      assert.equal(updated.account.credentialMode, "protocol-default");
    } finally {
      await h.cleanup();
      await mock.close();
    }
  });

  // 改动原因：新增 PQS-05A 第 1/2/3/4 项边界回归（短 Key 编码隔离、环回免 Key 退役、存量不合规目标保护、Gemini 原生流式 query 分离）；业务背景：关闭 05A 复审残项；影响范围：tests/providers/pqs04a-target-consistency.test.ts
  it("4. 短 API Key 编码变体与 URL/标签凭据在发现、保存、账号视图与持久化配置中完全隔离", async () => {
    const shortKey = "T7j!"; // RPC 允许的 4 字符短合成凭据
    const shortB64 = Buffer.from(shortKey, "utf8").toString("base64"); // 含填充 Base64
    const shortB64NoPad = shortB64.replace(/=+$/, ""); // 无填充 Base64
    const puncKey = "k/a+b=c"; // 含 URL 保留字符的短凭据
    const puncLowerUrl = encodeURIComponent(puncKey).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()); // 小写百分号编码

    const mock = await createMockHttpUpstream((_req, res) => {
      res.setHeader("content-type", "application/json");
      // 模拟上游返回含短 Key Base64 与正常模型的混合列表
      res.end(
        JSON.stringify({
          data: [
            { id: "safe-model" },
            { id: `synthetic-model-${shortB64}` },
            { id: `synthetic-model-${shortB64NoPad}` },
            { id: "safe-with-bad-display", name: `Model-${shortB64}` },
          ],
        }),
      );
    });

    const h = await createPqs04aHarness(); // 创建隔离测试沙箱
    try {
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<any, any>(name, input); // 便捷 RPC 调用器

      // 4a. 模型发现必须拦截短 Key 的 Base64 / 无填充 Base64 变体并剥离含凭据的 displayName
      const discovered = await rpc("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: mock.baseUrl,
        apiKey: shortKey,
      });
      assert.equal(discovered.ok, true);
      assert.deepEqual(
        discovered.models.map((m: any) => m.id),
        ["safe-model", "safe-with-bad-display"], // 仅保留安全模型 ID
      );
      assert.equal(discovered.models[1]?.displayName, undefined); // 剥离含编码凭据的显示名

      // 4b. baseUrl 含凭据编码变体时发现与保存均必须拒绝且零写入
      const badDiscover = await rpc("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/${puncLowerUrl}`,
        apiKey: puncKey,
      });
      assert.equal(badDiscover.ok, false);
      assert.equal(badDiscover.code, "INVALID_TARGET"); // 拒绝 URL 路径夹带小写编码凭据

      const badUpsert = await rpc("pcc.providers.upsert_account", {
        label: "bad-url-cred",
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/${puncLowerUrl}`,
        apiKey: puncKey,
        models: ["safe-model"],
      });
      assert.equal(badUpsert.ok, false);
      assert.equal(badUpsert.code, "INVALID_TARGET"); // 拒绝保存 URL 夹带编码凭据

      // 4c. 保存短 Key 账号时，label、models、modelMetadata 均隔离短 Key 编码并保留安全字段
      const saved = await rpc("pcc.providers.upsert_account", {
        label: `acct-${shortB64}`,
        protocol: "openai_chat",
        baseUrl: mock.baseUrl,
        apiKey: shortKey,
        models: ["safe-model", `synthetic-model-${shortB64}`, `synthetic-model-${shortB64NoPad}`],
        modelMetadata: [
          { id: "safe-model", displayName: `Safe ${shortB64}`, contextWindow: 64000 },
          { id: `synthetic-model-${shortB64}`, contextWindow: 32000 },
        ],
      });
      assert.equal(saved.ok, true);
      assert.equal(saved.account.label.includes(shortB64), false); // upsert 视图 label 不含编码凭据
      assert.deepEqual(saved.account.models, ["safe-model"]); // upsert 视图 models 仅留安全模型
      assert.deepEqual(saved.account.modelMetadata, [{ id: "safe-model", contextWindow: 64000 }]); // 保留安全数字元数据同时剥离含凭据 displayName

      const listed = await rpc("pcc.providers.list", {}); // 读取账号列表视图
      const rawConfig = await fs.readFile(h.sandbox.paths.configPath(), "utf8"); // 读取磁盘普通配置文件
      const listJson = JSON.stringify(listed);
      assert.equal(listJson.includes(shortB64), false); // list 视图不含带填充 Base64
      assert.equal(listJson.includes(shortB64NoPad), false); // list 视图不含无填充 Base64
      assert.equal(rawConfig.includes(shortB64), false); // 普通配置不含带填充 Base64
      assert.equal(rawConfig.includes(shortB64NoPad), false); // 普通配置不含无填充 Base64
    } finally {
      await h.cleanup(); // 清理沙箱
      await mock.close(); // 关闭本地 Mock
    }
  });

  it("5. 从未版本化或版本化 API Key 切为合法环回免 Key 时成功退役旧 Vault 引用，失败继续保留旧绑定", async () => {
    const keyV1 = "sk-synth-retire-v1"; // 初始未版本化凭据
    const keyV2 = "sk-synth-retire-v2"; // 轮换后的版本化凭据
    const h = await createPqs04aHarness(); // 创建隔离沙箱
    try {
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<any, any>(name, input); // 便捷 RPC 调用器

      // 5a. 未版本化引用 -> 写入失败保留旧绑定 -> 成功切 loopback-none 后立即退役旧 Vault Key
      const createdA = await rpc("pcc.providers.upsert_account", {
        label: "Loopback Retire Unversioned",
        protocol: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: keyV1,
        models: ["llama3"],
      });
      assert.equal(createdA.ok, true);
      const idA = createdA.account.accountId as string;
      const snapA0 = h.handle.store.getAccountSnapshot(idA)!;
      assert.equal(snapA0.secretRef, `provider:${idA}:api_key`); // 确认初始为未版本化引用

      const unsubFailA = h.sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("config.json")) throw new Error("INJECTED_LOOPBACK_FAIL_A"); // 注入写盘故障
        },
      });
      await assert.rejects(
        rpc("pcc.providers.upsert_account", {
          accountId: idA,
          label: "Loopback Retire Unversioned",
          protocol: "openai_chat",
          baseUrl: "http://127.0.0.1:11434/v1",
          credentialMode: "loopback-none",
          models: ["llama3"],
        }),
      );
      unsubFailA();
      assert.equal(h.runtime.ctx.secrets.get(snapA0.secretRef), keyV1); // 失败必须保有旧绑定

      const movedA = await rpc("pcc.providers.upsert_account", {
        accountId: idA,
        label: "Loopback Retire Unversioned",
        protocol: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        credentialMode: "loopback-none",
        models: ["llama3"],
      });
      assert.equal(movedA.ok, true);
      const snapA1 = h.handle.store.getAccountSnapshot(idA)!;
      assert.notEqual(snapA1.secretRef, snapA0.secretRef); // 免 Key 引用与原 API Key 引用分离
      assert.equal(h.runtime.ctx.secrets.has(snapA0.secretRef), false); // 原未版本化 Vault Key 已被退役删除

      // 5b. 版本化引用 (:v2) -> 成功切 loopback-none 后退役 :v2，list 读取保持一致
      const createdB = await rpc("pcc.providers.upsert_account", {
        label: "Loopback Retire Versioned",
        protocol: "openai_chat",
        baseUrl: "http://localhost:11434/v1",
        apiKey: keyV1,
        models: ["qwen2.5"],
      });
      assert.equal(createdB.ok, true);
      const idB = createdB.account.accountId as string;
      const rotatedB = await rpc("pcc.providers.upsert_account", {
        accountId: idB,
        label: "Loopback Retire Versioned",
        protocol: "openai_chat",
        baseUrl: "http://localhost:11434/v1",
        apiKey: keyV2,
        models: ["qwen2.5"],
      });
      assert.equal(rotatedB.ok, true);
      const snapB1 = h.handle.store.getAccountSnapshot(idB)!;
      assert.equal(snapB1.secretRef, `provider:${idB}:api_key:v2`); // 确认为版本化引用

      const movedB = await rpc("pcc.providers.upsert_account", {
        accountId: idB,
        label: "Loopback Retire Versioned",
        protocol: "openai_chat",
        baseUrl: "http://localhost:11434/v1",
        credentialMode: "loopback-none",
        models: ["qwen2.5"],
      });
      assert.equal(movedB.ok, true);
      assert.equal(h.runtime.ctx.secrets.has(snapB1.secretRef), false); // 原版本化 :v2 Vault Key 已被退役删除

      const listed = await rpc("pcc.providers.list", {}); // 验证读视图一致性
      for (const acct of listed.accounts) {
        assert.equal(acct.credentialMode, "loopback-none");
        assert.equal(acct.maskedSecret, "无凭据 (环回)");
        assert.equal(acct.needsCredentials, false);
        assert.equal(acct.state, "active");
      }
    } finally {
      await h.cleanup(); // 清理沙箱
    }
  });

  it("6. 存量不合规目标禁止用于探活与网关转发，账号读取去敏可定位修复且兼容合法老账号默认值", async () => {
    const mock = await createMockHttpUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.pathname === "/valid/v1/chat/completions") {
        res.end(
          JSON.stringify({
            id: "cmpl_valid_legacy",
            object: "chat.completion",
            model: "m-legacy-mix",
            choices: [{ index: 0, message: { role: "assistant", content: "ok-valid-legacy" }, finish_reason: "stop" }],
          }),
        );
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    });

    const h = await createPqs04aHarness(); // 创建隔离沙箱
    try {
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<any, any>(name, input); // 便捷 RPC 调用器
      const legacyKey = "sk-synth-legacy-target"; // 合成旧账号凭据

      // 先创建 2 个合法账号，再通过 store 模拟磁盘遗留的不合规历史目标与省略默认值老账号
      const badAcctRes = await rpc("pcc.providers.upsert_account", {
        label: "Legacy Bad Target",
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/sub`,
        apiKey: legacyKey,
        models: ["m-legacy-only"],
      });
      const validAcctRes = await rpc("pcc.providers.upsert_account", {
        label: "Legacy Valid Target",
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/valid`,
        apiKey: legacyKey,
        models: ["m-legacy-mix"],
      });
      assert.equal(badAcctRes.ok, true);
      assert.equal(validAcctRes.ok, true);
      const badId = badAcctRes.account.accountId as string;
      const validId = validAcctRes.account.accountId as string;

      await h.handle.store.mutate((section) => {
        section.accounts = section.accounts.map((a) => {
          if (a.accountId === badId) {
            return {
              ...a,
              baseUrl: `http://legacyUser:legacyPass@127.0.0.1:${mock.port}/sub?token=legacy-query-secret#fragSecret`, // 模拟含 userinfo/query/fragment 的存量目标
            };
          }
          if (a.accountId === validId) {
            const { pathMode: _p, credentialMode: _c, ...rest } = a;
            return rest; // 模拟省略 pathMode/credentialMode 的合法老账号
          }
          return a;
        });
        section.groups.push({
          groupId: "grp_legacy_mix",
          name: "LegacyMix",
          modelAlias: "m-legacy-mix",
          members: [
            { accountId: badId, upstreamModel: "m-legacy-mix" }, // 坏目标排第一，网关必须跳过它切到合法账号
            { accountId: validId, upstreamModel: "m-legacy-mix" },
          ],
        });
        return section;
      });

      // 6a. 探活必须直接拒绝存量不合规目标且发送 0 上游请求
      const probeBad = await rpc("pcc.providers.test_account", { accountId: badId });
      assert.equal(probeBad.ok, false);
      assert.equal(probeBad.message.includes("legacyPass"), false);
      assert.equal(probeBad.message.includes("legacy-query-secret"), false);
      assert.equal(mock.requests.length, 0);

      // 6b. 网关对仅含坏目标的模型返回 503 且发送 0 上游请求
      const gwBadOnly = await fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${h.gatewayToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m-legacy-only", stream: false, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(gwBadOnly.status, 503);
      assert.equal(mock.requests.length, 0);

      // 6c. 路由组内坏目标被跳过，合法老账号按默认 legacy 模式正常完成转发
      const gwMixed = await fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${h.gatewayToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m-legacy-mix", stream: false, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(gwMixed.status, 200);
      assert.equal(mock.requests.length, 1);
      assert.equal(mock.requests[0]?.pathname, "/valid/v1/chat/completions");

      // 6d. 账号列表视图剥离 userinfo/query/fragment 但保留主机与路径以供定位修正
      const listed = await rpc("pcc.providers.list", {});
      const badView = listed.accounts.find((a: any) => a.accountId === badId);
      const validView = listed.accounts.find((a: any) => a.accountId === validId);
      assert.equal(badView.baseUrl, `http://127.0.0.1:${mock.port}/sub`); // 允许定位并编辑修复，但零凭据字段回传
      assert.equal(validView.baseUrl, `${mock.baseUrl}/valid`); // 合法老账号保持原址与默认模式
      assert.equal(validView.pathMode, "legacy");
      assert.equal(validView.credentialMode, "protocol-default");

      // 6e. 通过普通编辑提交修正后的合法地址与新 Key 后，探活恢复成功
      const fixed = await rpc("pcc.providers.upsert_account", {
        accountId: badId,
        label: "Legacy Fixed Target",
        protocol: "openai_chat",
        baseUrl: `${mock.baseUrl}/valid`,
        apiKey: "sk-synth-fixed-key",
        models: ["m-legacy-only"],
      });
      assert.equal(fixed.ok, true);
      const probeFixed = await rpc("pcc.providers.test_account", { accountId: badId });
      assert.equal(probeFixed.ok, true);
    } finally {
      await h.cleanup(); // 清理沙箱
      await mock.close(); // 关闭本地 Mock
    }
  });

  it("7. Gemini 原生流式在 legacy 与 base-relative 模式下均按 pathname 拼动作并将 alt=sse 放入 query", async () => {
    const mock = await createMockHttpUpstream((req, res) => {
      if (req.pathname.endsWith(":streamGenerateContent")) {
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream; charset=utf-8");
        res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }] })}\n\n`);
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: "hi-nonstream" }] }, finishReason: "STOP" }] }));
    });

    const h = await createPqs04aHarness(); // 创建隔离沙箱
    try {
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<any, any>(name, input); // 便捷 RPC 调用器

      for (const tc of [
        { mode: "legacy" as const, baseUrl: `${mock.baseUrl}/v1beta`, expectedPath: "/v1beta/models/gem-legacy:streamGenerateContent" },
        { mode: "base-relative" as const, baseUrl: `${mock.baseUrl}/v1beta`, expectedPath: "/v1beta/models/gem-baserel:streamGenerateContent" },
        { mode: "base-relative" as const, baseUrl: `${mock.baseUrl}/custom`, expectedPath: "/custom/models/gem-custom:streamGenerateContent" },
      ]) {
        const model = tc.expectedPath.split("/models/")[1]!.split(":")[0]!;
        const saved = await rpc("pcc.providers.upsert_account", {
          label: `Gemini ${tc.mode} ${model}`,
          protocol: "gemini",
          baseUrl: tc.baseUrl,
          pathMode: tc.mode,
          apiKey: "sk-synth-gemini-stream",
          models: [model],
        });
        assert.equal(saved.ok, true);

        const res = await fetch(`http://127.0.0.1:${h.port}/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
          method: "POST",
          headers: { Authorization: `Bearer ${h.gatewayToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
        });
        assert.equal(res.status, 200);
        await res.text();

        const wire = mock.requests.at(-1)!;
        const sent = new URL(wire.url, mock.baseUrl);
        assert.equal(sent.pathname, tc.expectedPath); // 动作路径严禁被 %3Falt=sse 污染
        assert.equal(sent.searchParams.get("alt"), "sse"); // alt=sse 必须位于 query
      }
    } finally {
      await h.cleanup(); // 清理沙箱
      await mock.close(); // 关闭本地 Mock
    }
  });

  // 改动原因：新增 PQS-05C 边界回归（单字符 Key 无填充 Base64/Base64URL 隔离闭合、环回免 Key Vault 删除故障注入与补偿/共享/不可证明保护）；业务背景：关闭 05C 复审残项；影响范围：tests/providers/pqs04a-target-consistency.test.ts
  it("8. 单字符 API Key 的有填充与无填充 Base64/Base64URL 变体在发现、保存、列表与普通配置中隔离闭合", async () => {
    const oneCharKey = "!"; // RPC 允许的最短 1 字符 ASCII 凭据
    const oneCharB64Pad = Buffer.from(oneCharKey, "utf8").toString("base64"); // "IQ=="
    const oneCharB64UrlNoPad = Buffer.from(oneCharKey, "utf8").toString("base64url"); // "IQ"（长度 2）
    const urlDiffKey = "a>?"; // 含可触发 '+' / '/' 差异的短 ASCII 凭据（Base64 "YT4/" vs Base64URL "YT4_"）
    const urlDiffB64 = Buffer.from(urlDiffKey, "utf8").toString("base64");
    const urlDiffB64Url = Buffer.from(urlDiffKey, "utf8").toString("base64url");

    assert.equal(oneCharB64UrlNoPad, "IQ");
    assert.notEqual(urlDiffB64, urlDiffB64Url);

    const unsafeNoPad = `fixture-${oneCharB64UrlNoPad}-model`;
    const unsafePad = `fixture-${oneCharB64Pad}-model`;
    const safeModel = "fixture-clean-model";
    const safeWithBadDisplay = "fixture-safe-display-check";

    const mock = await createMockHttpUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization === `Bearer ${urlDiffKey}`) {
        res.end(
          JSON.stringify({
            data: [{ id: safeModel }, { id: `m-${urlDiffB64}` }, { id: `m-${urlDiffB64Url}` }],
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          data: [
            { id: safeModel },
            { id: unsafeNoPad },
            { id: unsafePad },
            { id: safeWithBadDisplay, name: `Display-${oneCharB64UrlNoPad}` },
          ],
        }),
      );
    });

    const h = await createPqs04aHarness();
    try {
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<any, any>(name, input);

      // 8a. 模型发现隔离单字符 Key 无填充与有填充 Base64/Base64URL，保留非匹配模型
      const discovered = await rpc("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: mock.baseUrl,
        apiKey: oneCharKey,
      });
      assert.equal(discovered.ok, true);
      assert.deepEqual(
        discovered.models.map((m: any) => m.id),
        [safeModel, safeWithBadDisplay],
      );
      assert.equal(discovered.models[1]?.displayName, undefined);

      const discoveredUrlDiff = await rpc("pcc.providers.discover_models", {
        protocol: "openai_chat",
        baseUrl: mock.baseUrl,
        apiKey: urlDiffKey,
      });
      assert.equal(discoveredUrlDiff.ok, true);
      assert.deepEqual(
        discoveredUrlDiff.models.map((m: any) => m.id),
        [safeModel],
      );

      // 8b. 保存、列表与普通 config.json 全链路隔离单字符 Key 全部 Base64/Base64URL 形态
      const saved = await rpc("pcc.providers.upsert_account", {
        label: `acct-${oneCharB64UrlNoPad}`,
        protocol: "openai_chat",
        baseUrl: mock.baseUrl,
        apiKey: oneCharKey,
        models: [safeModel, unsafeNoPad, unsafePad],
        modelMetadata: [
          { id: safeModel, displayName: `Safe ${oneCharB64UrlNoPad}`, contextWindow: 64000 },
          { id: unsafeNoPad, contextWindow: 16000 },
        ],
      });
      assert.equal(saved.ok, true);
      assert.equal(saved.account.label.includes(oneCharB64UrlNoPad), false);
      assert.deepEqual(saved.account.models, [safeModel]);
      assert.deepEqual(saved.account.modelMetadata, [{ id: safeModel, contextWindow: 64000 }]);

      const listed = await rpc("pcc.providers.list", {});
      const rawConfig = await fs.readFile(h.sandbox.paths.configPath(), "utf8");
      const listJson = JSON.stringify(listed);
      for (const token of [oneCharB64UrlNoPad, oneCharB64Pad]) {
        assert.equal(listJson.includes(token), false);
        assert.equal(rawConfig.includes(token), false);
      }
      assert.ok(listJson.includes(safeModel));
      assert.ok(rawConfig.includes(safeModel));
    } finally {
      await h.cleanup();
      await mock.close();
    }
  });

  it("9. 切环回免 Key 遭遇 Vault 删除失败时明确失败并补偿保留可重试旧绑定，覆盖版本化/共享引用/不可证明场景", async () => {
    const h = await createPqs04aHarness();
    try {
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<any, any>(name, input);
      const secretsPath = h.sandbox.paths.secretsPath();
      const diskHasRef = async (ref: string): Promise<boolean> => {
        const disk = JSON.parse(await fs.readFile(secretsPath, "utf8")) as { entries: Record<string, unknown> };
        return Object.hasOwn(disk.entries, ref);
      };

      // 9a. 未版本化引用：Vault 落盘删除失败 -> RPC 拒绝、ConfigStore 补偿保留旧绑定、热缓存健康、撤故障后普通重试完成退役
      const targetA = { label: "Loopback Fault Unversioned", protocol: "openai_chat", baseUrl: "http://127.0.0.1:11434/v1" };
      const createdA = await rpc("pcc.providers.upsert_account", { ...targetA, apiKey: "sk-synth-fault-unver" });
      assert.equal(createdA.ok, true);
      const idA = createdA.account.accountId as string;
      const oldRefA = h.handle.store.getAccountSnapshot(idA)!.secretRef;

      let injectedA = false;
      const undoA = h.sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (!injectedA && ctx.filePath?.includes("secrets.json")) {
            injectedA = true;
            throw new Error("SYNTHETIC_VAULT_DELETE_FAIL_UNVER");
          }
        },
      });
      try {
        await assert.rejects(
          () => rpc("pcc.providers.upsert_account", { ...targetA, accountId: idA, credentialMode: "loopback-none" }),
          (err: unknown) => err instanceof VaultError && err.code === "SECRETS_PERM_ERROR",
        );
      } finally {
        undoA();
      }
      assert.equal(injectedA, true);
      assert.equal(h.handle.store.getAccountSnapshot(idA)?.secretRef, oldRefA);
      assert.equal(h.runtime.ctx.secrets.getLastError(), null);
      assert.equal(h.runtime.ctx.secrets.get(oldRefA), "sk-synth-fault-unver");
      assert.equal(await diskHasRef(oldRefA), true);

      const retryA = await rpc("pcc.providers.upsert_account", { ...targetA, accountId: idA, credentialMode: "loopback-none" });
      assert.equal(retryA.ok, true);
      assert.equal(retryA.account.credentialMode, "loopback-none");
      assert.equal(h.runtime.ctx.secrets.has(oldRefA), false);
      assert.equal(await diskHasRef(oldRefA), false);

      // 9b. 版本化引用 (:v2)：写前预检权限收紧失败 (0644 + chmod_file) -> 补偿恢复 :v2，撤故障后普通重试自愈并退役 :v2
      const targetB = { label: "Loopback Fault Versioned", protocol: "openai_chat", baseUrl: "http://localhost:11434/v1" };
      const createdB = await rpc("pcc.providers.upsert_account", { ...targetB, apiKey: "sk-synth-fault-v1" });
      assert.equal(createdB.ok, true);
      const idB = createdB.account.accountId as string;
      const rotatedB = await rpc("pcc.providers.upsert_account", { ...targetB, accountId: idB, apiKey: "sk-synth-fault-v2" });
      assert.equal(rotatedB.ok, true);
      const oldRefB = h.handle.store.getAccountSnapshot(idB)!.secretRef;
      assert.match(oldRefB, /:v2$/);

      await fs.chmod(secretsPath, 0o644);
      const undoB = h.sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("secrets.json")) throw new Error("SYNTHETIC_VAULT_PREFLIGHT_PERM");
        },
      });
      try {
        await assert.rejects(
          () => rpc("pcc.providers.upsert_account", { ...targetB, accountId: idB, credentialMode: "loopback-none" }),
          (err: unknown) => err instanceof VaultError && err.code === "SECRETS_PERM_ERROR",
        );
      } finally {
        undoB();
      }
      assert.equal(h.handle.store.getAccountSnapshot(idB)?.secretRef, oldRefB);
      assert.equal(await diskHasRef(oldRefB), true);

      const retryB = await rpc("pcc.providers.upsert_account", { ...targetB, accountId: idB, credentialMode: "loopback-none" });
      assert.equal(retryB.ok, true);
      assert.equal(retryB.account.credentialMode, "loopback-none");
      assert.equal(h.runtime.ctx.secrets.has(oldRefB), false);
      assert.equal(await diskHasRef(oldRefB), false);

      // 9c. 共享引用保护：两账号共享同一 secretRef 时，首账号切免 Key 不删共享 Vault，次账号切出后才真正退役
      const targetC1 = { label: "Shared Ref 1", protocol: "openai_chat", baseUrl: "http://127.0.0.1:11434/v1" };
      const targetC2 = { label: "Shared Ref 2", protocol: "openai_chat", baseUrl: "http://127.0.0.1:11434/v1" };
      const c1 = await rpc("pcc.providers.upsert_account", { ...targetC1, apiKey: "sk-synth-shared-secret" });
      const c2 = await rpc("pcc.providers.upsert_account", { ...targetC2, apiKey: "sk-synth-shared-placeholder" });
      assert.equal(c1.ok, true);
      assert.equal(c2.ok, true);
      const idC1 = c1.account.accountId as string;
      const idC2 = c2.account.accountId as string;
      const sharedRef = h.handle.store.getAccountSnapshot(idC1)!.secretRef;
      const replacedRef = h.handle.store.getAccountSnapshot(idC2)!.secretRef;
      await h.handle.store.mutate((section) => {
        section.accounts = section.accounts.map((a) => (a.accountId === idC2 ? { ...a, secretRef: sharedRef } : a));
        return section;
      });
      await h.runtime.ctx.secrets.delete(replacedRef);

      const moveC1 = await rpc("pcc.providers.upsert_account", { ...targetC1, accountId: idC1, credentialMode: "loopback-none" });
      assert.equal(moveC1.ok, true);
      assert.equal(h.runtime.ctx.secrets.get(sharedRef), "sk-synth-shared-secret");
      assert.equal(await diskHasRef(sharedRef), true);

      const moveC2 = await rpc("pcc.providers.upsert_account", { ...targetC2, accountId: idC2, credentialMode: "loopback-none" });
      assert.equal(moveC2.ok, true);
      assert.equal(h.runtime.ctx.secrets.has(sharedRef), false);
      assert.equal(await diskHasRef(sharedRef), false);

      // 9d. 不可证明磁盘旧 Vault 仍存在时（secrets.json 已损坏）绝不盲目恢复旧引用，且仍明确拒绝报 SECRETS_CORRUPT
      const targetD = { label: "Corrupt Vault No Blind Restore", protocol: "openai_chat", baseUrl: "http://127.0.0.1:11434/v1" };
      const createdD = await rpc("pcc.providers.upsert_account", { ...targetD, apiKey: "sk-synth-corrupt-case" });
      assert.equal(createdD.ok, true);
      const idD = createdD.account.accountId as string;
      const oldRefD = h.handle.store.getAccountSnapshot(idD)!.secretRef;

      await fs.writeFile(secretsPath, "{corrupt-vault-json", { mode: 0o600 });
      await assert.rejects(
        () => rpc("pcc.providers.upsert_account", { ...targetD, accountId: idD, credentialMode: "loopback-none" }),
        (err: unknown) => err instanceof VaultError && err.code === "SECRETS_CORRUPT",
      );
      assert.notEqual(h.handle.store.getAccountSnapshot(idD)?.secretRef, oldRefD);
    } finally {
      await h.cleanup();
    }
  });

  // 改动原因：PQS-05D 正式回归——补偿严格复用 Vault 校验拦截缺 updatedAt/无效 kind/无效顶层状态；双失败与收口失败持久化 pendingRetireSecretRefs 并验证普通/重启重试与共享引用边界
  it("10. 补偿拒绝恢复可解析但 Vault 判坏的旧记录（缺 updatedAt / 无效 kind / 无效顶层状态）并保持安全态", async () => {
    const h = await createPqs04aHarness();
    try {
      const rpc = (name: string, input: object) => h.sandbox.host.invokeRpc<any, any>(name, input);
      const secretsPath = h.sandbox.paths.secretsPath();
      const configPath = h.sandbox.paths.configPath();

      const cases: Array<{ name: string; mutatePayload: (payload: any, oldRef: string) => void }> = [
        {
          name: "missing_updatedAt",
          mutatePayload: (payload, oldRef) => {
            delete payload.entries[oldRef].updatedAt;
          },
        },
        {
          name: "invalid_kind",
          mutatePayload: (payload, oldRef) => {
            payload.entries[oldRef].kind = "invalid_secret_kind";
          },
        },
        {
          name: "invalid_gatewayTokenEpoch",
          mutatePayload: (payload) => {
            payload.gatewayTokenEpoch = -1;
          },
        },
      ];

      for (const tc of cases) {
        const target = {
          label: `Corrupt Compensate ${tc.name}`,
          protocol: "openai_chat",
          baseUrl: "http://127.0.0.1:11434/v1",
        };
        const created = await rpc("pcc.providers.upsert_account", { ...target, apiKey: `sk-synth-${tc.name}` });
        assert.equal(created.ok, true);
        const accountId = created.account.accountId as string;
        const oldRef = h.handle.store.getAccountSnapshot(accountId)!.secretRef;

        const payload = JSON.parse(await fs.readFile(secretsPath, "utf8"));
        const backupRaw = JSON.stringify(payload, null, 2);
        tc.mutatePayload(payload, oldRef);
        await fs.writeFile(secretsPath, JSON.stringify(payload), { mode: 0o600 });

        await assert.rejects(
          () => rpc("pcc.providers.upsert_account", { ...target, accountId, credentialMode: "loopback-none" }),
          (err: unknown) => err instanceof VaultError && err.code === "SECRETS_CORRUPT",
          `${tc.name} 必须触发 SECRETS_CORRUPT`,
        );

        assert.equal(h.runtime.ctx.secrets.getLastError()?.code, "SECRETS_CORRUPT");
        assert.notEqual(h.handle.store.getAccountSnapshot(accountId)?.secretRef, oldRef);
        assert.equal(h.handle.store.getAccountSnapshot(accountId)?.credentialMode, "loopback-none");
        const diskConfig = JSON.parse(await fs.readFile(configPath, "utf8"));
        const diskAcct = diskConfig.sections.providers.accounts.find((a: any) => a.accountId === accountId);
        assert.notEqual(diskAcct.secretRef, oldRef);
        assert.deepEqual(diskAcct.pendingRetireSecretRefs, [oldRef]);

        // 恢复合法 secrets.json 后重试可完成退役并清理 pendingRetireSecretRefs
        await fs.writeFile(secretsPath, `${backupRaw}\n`, { mode: 0o600 });
        const recovered = await rpc("pcc.providers.upsert_account", {
          ...target,
          accountId,
          credentialMode: "loopback-none",
        });
        assert.equal(recovered.ok, true);
        assert.equal(h.runtime.ctx.secrets.has(oldRef), false);
        const cleanedConfig = JSON.parse(await fs.readFile(configPath, "utf8"));
        const cleanedAcct = cleanedConfig.sections.providers.accounts.find((a: any) => a.accountId === accountId);
        assert.equal(cleanedAcct.pendingRetireSecretRefs, undefined);
      }
    } finally {
      await h.cleanup();
    }
  });

  it("11. Vault 删除与补偿双失败及删除后收口失败：安全模式禁发旧 Key、普通与重启重试实际退役、共享引用保护", async () => {
    const oldKey = "sk-synth-dual-fail-never-send";
    const mock = await createMockHttpUpstream((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.pathname === "/v1/models") {
        res.end(JSON.stringify({ data: [{ id: "m-loop" }] }));
        return;
      }
      res.end(
        JSON.stringify({
          id: "cmpl_loop",
          object: "chat.completion",
          model: "m-loop",
          choices: [{ index: 0, message: { role: "assistant", content: "ok-loop" }, finish_reason: "stop" }],
        }),
      );
    });

    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-02T00:00:00Z" });
    try {
      const bootServer = async () => {
        let handle!: ProvidersModuleHandle;
        const runtime = sandbox.createServer({
          initialPort: 0,
          modules: [
            createProvidersModuleRegistrar({}, (h) => {
              handle = h;
            }),
          ],
        });
        await runtime.readyPromise;
        const port = runtime.httpServer.getActivePort()!;
        const rpc = (name: string, input: object) => sandbox.host.invokeRpc<any, any>(name, input);
        return { runtime, handle, port, rpc };
      };

      const s1 = await bootServer();
      await s1.rpc("pcc.runtime.rotate_token", {});
      const gatewayToken = s1.runtime.ctx.secrets.get("gateway:local_bearer")!;
      const secretsPath = sandbox.paths.secretsPath();
      const configPath = sandbox.paths.configPath();
      const diskHasRef = async (ref: string) => Object.hasOwn(JSON.parse(await fs.readFile(secretsPath, "utf8")).entries, ref);
      const readDiskAccount = async (accountId: string) =>
        JSON.parse(await fs.readFile(configPath, "utf8")).sections.providers.accounts.find((a: any) => a.accountId === accountId);

      // 11a. 双失败（Vault 删除失败 + ConfigStore 补偿失败）-> 首次配置已持久化 pendingRetireSecretRefs 且当前保持安全 loopback-none
      const targetA = { label: "Dual Fail Restart Retry", protocol: "openai_chat", baseUrl: mock.baseUrl };
      const createdA = await s1.rpc("pcc.providers.upsert_account", {
        ...targetA,
        apiKey: oldKey,
        models: ["m-loop"],
      });
      assert.equal(createdA.ok, true);
      const idA = createdA.account.accountId as string;
      const oldRefA = s1.handle.store.getAccountSnapshot(idA)!.secretRef;

      let seenVaultFail = false;
      const undoDual = sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("secrets.json")) {
            seenVaultFail = true;
            throw new Error("SYNTHETIC_DUAL_VAULT_FAIL");
          }
          if (seenVaultFail && ctx.filePath?.includes("config.json")) {
            throw new Error("SYNTHETIC_DUAL_COMP_FAIL");
          }
        },
      });
      try {
        await assert.rejects(
          () => s1.rpc("pcc.providers.upsert_account", { ...targetA, accountId: idA, credentialMode: "loopback-none" }),
          (err: unknown) => err instanceof VaultError && err.code === "SECRETS_PERM_ERROR",
        );
      } finally {
        undoDual();
      }
      const diskAfterDual = await readDiskAccount(idA);
      assert.equal(diskAfterDual.credentialMode, "loopback-none");
      assert.notEqual(diskAfterDual.secretRef, oldRefA);
      assert.deepEqual(diskAfterDual.pendingRetireSecretRefs, [oldRefA]);
      assert.equal(await diskHasRef(oldRefA), true);

      // 11b. 重启实例：未重试前处于安全免 Key 模式（探测/发现/网关绝不发旧 Key，list 不泄露待退役字段）
      await s1.runtime.dispose();
      const s2 = await bootServer();
      const listedBeforeRetry = await s2.rpc("pcc.providers.list", {});
      assert.equal(JSON.stringify(listedBeforeRetry).includes(oldRefA), false);
      assert.equal(JSON.stringify(listedBeforeRetry).includes("pendingRetireSecretRefs"), false);

      mock.requests.length = 0;
      const probeRes = await s2.rpc("pcc.providers.test_account", { accountId: idA });
      assert.equal(probeRes.ok, true);
      const discoverRes = await s2.rpc("pcc.providers.discover_models", {
        accountId: idA,
        protocol: "openai_chat",
        baseUrl: mock.baseUrl,
        credentialMode: "loopback-none",
      });
      assert.equal(discoverRes.ok, true);
      const gwRes = await fetch(`http://127.0.0.1:${s2.port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${gatewayToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m-loop", stream: false, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(gwRes.status, 200);
      await gwRes.text();
      assert.equal(mock.requests.length, 3);
      for (const req of mock.requests) {
        assert.equal(req.headers.authorization, undefined, "暂态 loopback-none 严禁发送旧 Key");
        assert.equal(JSON.stringify(req.headers).includes(oldKey), false);
      }

      // 重启后若 Vault 删除仍故障，重试必须拒绝且不得报成功
      const undoStillBroken = sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("secrets.json")) throw new Error("SYNTHETIC_RESTART_STILL_FAIL");
        },
      });
      try {
        await assert.rejects(
          () => s2.rpc("pcc.providers.upsert_account", { ...targetA, accountId: idA, credentialMode: "loopback-none" }),
          (err: unknown) => err instanceof VaultError && err.code === "SECRETS_PERM_ERROR",
        );
      } finally {
        undoStillBroken();
      }
      assert.equal(await diskHasRef(oldRefA), true);

      // 故障解除后重启重试：实际退役旧引用并清理 pendingRetireSecretRefs
      const retrySuccess = await s2.rpc("pcc.providers.upsert_account", {
        ...targetA,
        accountId: idA,
        credentialMode: "loopback-none",
      });
      assert.equal(retrySuccess.ok, true);
      assert.equal(s2.runtime.ctx.secrets.has(oldRefA), false);
      assert.equal(await diskHasRef(oldRefA), false);
      assert.equal((await readDiskAccount(idA)).pendingRetireSecretRefs, undefined);

      // 11c. 成功删除 Vault 旧引用后，最后收口清理写 config.json 失败 -> 显式报错、保持免 Key 不回滚、重启后幂等收口
      const targetB = { label: "Finalize Fail After Delete", protocol: "openai_chat", baseUrl: mock.baseUrl };
      const createdB = await s2.rpc("pcc.providers.upsert_account", { ...targetB, apiKey: "sk-synth-finalize-fail" });
      assert.equal(createdB.ok, true);
      const idB = createdB.account.accountId as string;
      const oldRefB = s2.handle.store.getAccountSnapshot(idB)!.secretRef;

      let configWrites = 0;
      const undoFinalizeFail = sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("config.json")) {
            configWrites += 1;
            if (configWrites === 2) {
              throw new Error("SYNTHETIC_FINALIZE_CONFIG_FAIL"); // 首次切换写成功、Vault 删除成功，仅最后清理收口写失败
            }
          }
        },
      });
      try {
        await assert.rejects(
          () => s2.rpc("pcc.providers.upsert_account", { ...targetB, accountId: idB, credentialMode: "loopback-none" }),
          /SYNTHETIC_FINALIZE_CONFIG_FAIL/,
        );
      } finally {
        undoFinalizeFail();
      }
      assert.equal(configWrites, 2);
      assert.equal(await diskHasRef(oldRefB), false); // 旧引用已在 Vault 实际删除
      const diskAfterFinalizeFail = await readDiskAccount(idB);
      assert.equal(diskAfterFinalizeFail.credentialMode, "loopback-none");
      assert.deepEqual(diskAfterFinalizeFail.pendingRetireSecretRefs, [oldRefB]);

      await s2.runtime.dispose();
      const s3 = await bootServer();
      const finalizeRetry = await s3.rpc("pcc.providers.upsert_account", {
        ...targetB,
        accountId: idB,
        credentialMode: "loopback-none",
      });
      assert.equal(finalizeRetry.ok, true);
      assert.equal(await diskHasRef(oldRefB), false);
      assert.equal((await readDiskAccount(idB)).pendingRetireSecretRefs, undefined);

      // 11d. 真正共享引用下即使最后收口失败并重启重试，也不得删掉另一有效账号仍在持有的共享 Key
      const tC1 = { label: "Shared Finalize C1", protocol: "openai_chat", baseUrl: mock.baseUrl };
      const tC2 = { label: "Shared Finalize C2", protocol: "openai_chat", baseUrl: mock.baseUrl };
      const c1 = await s3.rpc("pcc.providers.upsert_account", { ...tC1, apiKey: "sk-synth-shared-finalize" });
      const c2 = await s3.rpc("pcc.providers.upsert_account", { ...tC2, apiKey: "sk-synth-shared-temp" });
      const idC1 = c1.account.accountId as string;
      const idC2 = c2.account.accountId as string;
      const sharedRef = s3.handle.store.getAccountSnapshot(idC1)!.secretRef;
      const tempRef = s3.handle.store.getAccountSnapshot(idC2)!.secretRef;
      await s3.handle.store.mutate((section) => {
        section.accounts = section.accounts.map((a) => (a.accountId === idC2 ? { ...a, secretRef: sharedRef } : a));
        return section;
      });
      await s3.runtime.ctx.secrets.delete(tempRef);

      let sharedConfigWrites = 0;
      const undoSharedFinalize = sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: (ctx) => {
          if (ctx.filePath?.includes("config.json")) {
            sharedConfigWrites += 1;
            if (sharedConfigWrites === 2) throw new Error("SYNTHETIC_SHARED_FINALIZE_FAIL");
          }
        },
      });
      try {
        await assert.rejects(
          () => s3.rpc("pcc.providers.upsert_account", { ...tC1, accountId: idC1, credentialMode: "loopback-none" }),
          /SYNTHETIC_SHARED_FINALIZE_FAIL/,
        );
      } finally {
        undoSharedFinalize();
      }
      assert.equal(await diskHasRef(sharedRef), true);

      await s3.runtime.dispose();
      const s4 = await bootServer();
      const c1Retried = await s4.rpc("pcc.providers.upsert_account", {
        ...tC1,
        accountId: idC1,
        credentialMode: "loopback-none",
      });
      assert.equal(c1Retried.ok, true);
      assert.equal(await diskHasRef(sharedRef), true); // C2 仍持有，不得删
      assert.equal((await readDiskAccount(idC1)).pendingRetireSecretRefs, undefined);

      const c2Retired = await s4.rpc("pcc.providers.upsert_account", {
        ...tC2,
        accountId: idC2,
        credentialMode: "loopback-none",
      });
      assert.equal(c2Retired.ok, true);
      assert.equal(await diskHasRef(sharedRef), false); // C2 也切出后方真正删除
      assert.equal((await readDiskAccount(idC2)).pendingRetireSecretRefs, undefined);
    } finally {
      try {
        await sandbox.cleanup();
      } finally {
        await mock.close();
      }
    }
  });

  // 改动原因：PQS-05E 正式回归——活跃 secrets.json 缺失（ENOENT）且内存热缓存仍含旧引用时，verifyRefExistsOnDisk 必须以磁盘载荷实证并拒绝补偿恢复旧绑定，保留 pendingRetireSecretRefs 至恢复重试完成；业务背景：封堵 ENOENT 初始化健康态触发 cache.has 误信漏洞；影响范围：tests/providers/
  it("12. 活跃 Vault 文件缺失且缓存含旧记录时拒绝恢复旧绑定，保持待退役并支持重启恢复退役", async () => {
    const oldKey = "sk-synth-missing-vault-never-restore"; // 合成旧 API Key，用于验证暂态安全模式下绝不外发
    const mock = await createMockHttpUpstream((req, res) => { // 启动隔离环回上游捕获真实请求头
      res.setHeader("content-type", "application/json");
      if (req.pathname === "/v1/models") {
        res.end(JSON.stringify({ data: [{ id: "m-missing-vault" }] }));
        return;
      }
      res.end(
        JSON.stringify({
          id: "cmpl_missing_vault",
          object: "chat.completion",
          model: "m-missing-vault",
          choices: [{ index: 0, message: { role: "assistant", content: "ok-missing-vault" }, finish_reason: "stop" }],
        }),
      );
    });

    const sandbox = await createTestSandbox({ initialIsoTime: "2026-12-02T00:00:00Z" }); // 创建完全隔离的临时沙箱
    try {
      const bootServer = async () => { // 封装可重复启动的服务端实例工厂（验证重启恢复）
        let handle!: ProvidersModuleHandle;
        const runtime = sandbox.createServer({
          initialPort: 0,
          modules: [
            createProvidersModuleRegistrar({}, (h) => {
              handle = h;
            }),
          ],
        });
        await runtime.readyPromise;
        const port = runtime.httpServer.getActivePort()!;
        const rpc = (name: string, input: object) => sandbox.host.invokeRpc<any, any>(name, input);
        return { runtime, handle, port, rpc };
      };

      const s1 = await bootServer(); // 启动首个运行时实例
      await s1.rpc("pcc.runtime.rotate_token", {}); // 持久化本地网关 Token
      const gatewayToken = s1.runtime.ctx.secrets.get("gateway:local_bearer")!; // 读取网关 Bearer Token
      const secretsPath = sandbox.paths.secretsPath(); // 获取隔离 secrets.json 路径
      const backupPath = `${secretsPath}.missing-backup`; // 定义模拟活跃文件消失时的备份路径
      const configPath = sandbox.paths.configPath(); // 获取隔离 config.json 路径
      const diskHasRef = async (ref: string) => Object.hasOwn(JSON.parse(await fs.readFile(secretsPath, "utf8")).entries, ref); // 辅助检查磁盘 Vault 是否仍含指定引用
      const readDiskAccount = async (accountId: string) =>
        JSON.parse(await fs.readFile(configPath, "utf8")).sections.providers.accounts.find((a: any) => a.accountId === accountId); // 辅助读取磁盘账号条目

      const target = { label: "Missing Vault Guard", protocol: "openai_chat", baseUrl: mock.baseUrl }; // 定义合法环回目标
      const created = await s1.rpc("pcc.providers.upsert_account", {
        ...target,
        apiKey: oldKey,
        models: ["m-missing-vault"],
      }); // 创建含 API Key 的账号
      assert.equal(created.ok, true);
      const accountId = created.account.accountId as string;
      const oldRef = s1.handle.store.getAccountSnapshot(accountId)!.secretRef; // 记录旧 Vault 引用

      let disappearedHits = 0; // 记录故障命中次数
      const undoMissing = sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: async (ctx) => {
          if (!ctx.filePath?.includes("secrets.json")) return;
          disappearedHits += 1;
          await fs.rename(secretsPath, backupPath); // 模拟退役写入失败同时原活跃 secrets.json 已消失（ENOENT）
          throw new Error("SYNTHETIC_MISSING_VAULT_WRITE_FAIL");
        },
      });
      try {
        await assert.rejects(
          () => s1.rpc("pcc.providers.upsert_account", { ...target, accountId, credentialMode: "loopback-none" }),
          (err: unknown) => err instanceof VaultError && err.code === "SECRETS_PERM_ERROR",
        ); // 切入环回免 Key 必须显式报错拒绝
      } finally {
        undoMissing();
      }
      assert.equal(disappearedHits, 1); // 确认故障注入准确触发一次
      await assert.rejects(fs.stat(secretsPath), { code: "ENOENT" }); // 确认活跃 secrets.json 当前确实不存在
      assert.equal(s1.runtime.ctx.secrets.has(oldRef), true); // 确认内存热缓存仍保有旧记录
      assert.equal(await s1.runtime.ctx.secrets.verifyRefExistsOnDisk(oldRef), false); // 核心断言：缺文件时不得轻信热缓存，必须返回 false
      assert.equal(s1.runtime.ctx.secrets.getLastError(), null); // 确认 ENOENT 保持既有缺文件初始化健康态语义
      assert.deepEqual(await s1.runtime.ctx.secrets.verifyOrTightenPermissions(), { ok: true }); // 确认初始化健康检查语义未改变

      assert.notEqual(s1.handle.store.getAccountSnapshot(accountId)?.secretRef, oldRef); // 热状态严禁恢复旧绑定
      assert.equal(s1.handle.store.getAccountSnapshot(accountId)?.credentialMode, "loopback-none"); // 热状态保持安全免 Key
      const diskAfterMissing = await readDiskAccount(accountId); // 读取磁盘配置
      assert.notEqual(diskAfterMissing.secretRef, oldRef); // 磁盘配置严禁恢复旧绑定
      assert.equal(diskAfterMissing.credentialMode, "loopback-none"); // 磁盘配置保持安全免 Key
      assert.deepEqual(diskAfterMissing.pendingRetireSecretRefs, [oldRef]); // 必须继续持久化待退役引用

      const listedWhileMissing = await s1.rpc("pcc.providers.list", {}); // 检查列表接口脱敏边界
      assert.equal(JSON.stringify(listedWhileMissing).includes(oldRef), false);
      assert.equal(JSON.stringify(listedWhileMissing).includes("pendingRetireSecretRefs"), false);

      mock.requests.length = 0; // 清空请求日志准备核查环回出站头
      const probeRes = await s1.rpc("pcc.providers.test_account", { accountId });
      assert.equal(probeRes.ok, true);
      const discoverRes = await s1.rpc("pcc.providers.discover_models", {
        accountId,
        protocol: "openai_chat",
        baseUrl: mock.baseUrl,
        credentialMode: "loopback-none",
      });
      assert.equal(discoverRes.ok, true);
      const gwRes = await fetch(`http://127.0.0.1:${s1.port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${gatewayToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m-missing-vault", stream: false, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(gwRes.status, 200);
      await gwRes.text();
      assert.equal(mock.requests.length, 3);
      for (const req of mock.requests) {
        assert.equal(req.headers.authorization, undefined); // 暂态免 Key 模式禁发旧 Key
        assert.equal(JSON.stringify(req.headers).includes(oldKey), false);
      }

      // 恢复活跃 Vault 备份文件并重启实例，验证磁盘实证恢复为 true 且重试完成旧引用退役与清理
      await fs.rename(backupPath, secretsPath); // 恢复带旧引用的活跃 secrets.json
      await s1.runtime.dispose(); // 关闭首个实例模拟进程重启
      const s2 = await bootServer(); // 启动新实例验证持久化恢复
      assert.equal(await s2.runtime.ctx.secrets.verifyRefExistsOnDisk(oldRef), true); // 磁盘文件恢复后可实证旧引用存在
      const retryRes = await s2.rpc("pcc.providers.upsert_account", {
        ...target,
        accountId,
        credentialMode: "loopback-none",
      }); // 重启后重试完成退役收口
      assert.equal(retryRes.ok, true);
      assert.equal(s2.runtime.ctx.secrets.has(oldRef), false); // 内存热缓存已清除旧引用
      assert.equal(await diskHasRef(oldRef), false); // 磁盘 secrets.json 已真正删除旧引用
      assert.equal((await readDiskAccount(accountId)).pendingRetireSecretRefs, undefined); // 待退役队列已清空
      await s2.runtime.dispose(); // 清理重启实例
    } finally {
      try {
        await sandbox.cleanup(); // 清理隔离沙箱目录
      } finally {
        await mock.close(); // 关闭环回上游服务
      }
    }
  });
});
