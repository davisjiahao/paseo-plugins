import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createTestSandbox } from "./helpers/sandbox";

test("AGY 原生密钥仅用于 Gemini 模型目录和生成请求，不传入下游", async (t) => {
  const box = await createTestSandbox();
  t.after(() => box.cleanup());
  const runtime = box.createServer({ initialPort: 0 });
  await runtime.readyPromise;
  const { ctx } = runtime;
  const base = `http://127.0.0.1:${runtime.getStatus().activePort}`;
  const key = ctx.secrets.getGatewayToken().token;
  const headers = { "x-goog-api-key": key };
  const models = "/v1beta/models";
  const generate = models + "/gemini-3.1-pro-preview:generateContent";
  const stream = models + "/gemini-3.1-pro-preview:streamGenerateContent?alt=sse";
  const send = async (url: string, method: string, h: Record<string, string> = headers) => {
    const res = await fetch(base + url, { method, headers: h });
    assert.ok(!(await res.text()).includes(key));
    return res.status;
  };
  assert.equal(await send(models, "GET"), 200);
  assert.equal(await send(generate, "POST"), 404); // 无模型目录时已通过 PCC 鉴权
  ctx.httpRouter.registerPrefix(models, async (req, res) => {
    assert.ok(!req.headers["x-goog-api-key"] && !req.rawHeaders.includes(key));
    res.writeHead(204).end();
  });
  assert.equal(await send(generate, "POST"), 204);
  assert.equal(await send(stream, "POST"), 204);
  assert.equal(await send(stream, "POST", { "x-goog-api-key": "invalid" }), 401);
  assert.equal(await send(stream, "POST", { ...headers, Authorization: "Bearer invalid" }), 401);
  assert.equal(await send(stream, "GET"), 401);
  assert.equal(await send(models, "POST"), 401);
  assert.equal(await send(models + "/x:countTokens", "POST"), 401);
  assert.equal(await send("/mcp/agy", "POST"), 401);
  assert.equal(await send("/v1/models", "GET"), 401);
  assert.equal(await send("/v1/models", "GET", { Authorization: "Bearer " + key }), 200);
});

test("AGY 拒绝未支持角色，四文件写后模型或档位不符时还原原始字节", async (t) => {
  const box = await createTestSandbox();
  t.after(() => box.cleanup());
  const runtime = box.createServer({ initialPort: 0 });
  await runtime.readyPromise;
  const { ctx } = runtime;
  for (const role of ["vision", "subagent"]) {
    const res = await ctx.tx.previewTakeover("agy", ["providers"], { roles: { [role]: { model: "model" } } });
    assert.ok(!res.allowed && res.message.includes("角色"));
  }
  await ctx.secrets.set("provider:test", "api_key", "synthetic-fixture");
  await ctx.config.update("providers", () => ({
    groups: [], accounts: [{
      accountId: "test", protocol: "gemini", baseUrl: "http://127.0.0.1:1",
      label: "测试", authType: "api_key", secretRef: "provider:test", models: ["model", "other"],
      modelMetadata: ["model", "other"].map((id) => ({ id, capabilities: { reasoningEfforts: ["low", "high"] } })),
    }],
  }));
  const apply = async (opId: string, primaryModel: string, primaryEffort: string) => {
    const settings = { primaryModel, primaryEffort, isolatedLaunch: true };
    const plan = await ctx.tx.previewTakeover("agy", ["providers"], settings);
    assert.ok(plan.allowed, !plan.allowed && plan.message || "预览失败");
    return ctx.tx.takeover({ opId, targetId: "agy", dimensions: ["providers"], settings,
      expectedFiles: plan.expectedFiles, planFingerprint: plan.planFingerprint });
  };
  assert.equal((await apply("seed", "other", "low")).status, "committed");
  const adapter = ctx.adapters.get("agy")!;
  const files = adapter.getManagedFiles(["providers"]);
  const before = await Promise.all(files.map((f) => fs.readFile(f)));
  const dir = path.dirname(files[0]!);
  const replace = async (name: string, from: string, to: string) => {
    const file = path.join(dir, name);
    const text = await fs.readFile(file, "utf8");
    assert.ok(text.includes(from));
    await fs.writeFile(file, text.replace(from, to));
  };
  for (const opId of ["model-change", "effort-change", "all-change"]) {
    let observed = false;
    box.faults.addRule({ stage: "verify_effective", opId, onHit: async () => {
      if (opId === "model-change") {
        await replace("settings.json", '"model": "model"', '"model": "other"');
        await replace("agy-pcc", "--model 'model'", "--model 'other'");
      } else {
        await replace("agy-pcc", "--effort 'high'", "--effort 'low'");
        if (opId === "all-change") await replace("profile.json", '"primaryEffort": "high"', '"primaryEffort": "low"');
      }
      const view = await adapter.inspect(runtime.getStatus().activePort!, 1, ctx.secrets.getGatewayToken().token);
      if (opId !== "all-change") assert.equal(view.dimensionStatuses.providers, "drifted");
      if (opId === "model-change") assert.equal(view.settings?.primaryModel, "other");
      else assert.equal(view.settings?.primaryEffort, "low");
      observed = true;
    } });
    assert.equal((await apply(opId, "model", "high")).status, "rolled_back");
    assert.ok(observed);
    for (const [i, file] of files.entries()) assert.ok((await fs.readFile(file)).equals(before[i]!));
  }
});

test("AGY 校验 gemini-3.1-pro 原生改名目标，且不误伤其他客户端与仅 MCP 接管", async (t) => {
  const box = await createTestSandbox();
  t.after(() => box.cleanup());
  const runtime = box.createServer({ initialPort: 0 });
  await runtime.readyPromise;
  const { ctx } = runtime;
  await ctx.secrets.set("provider:test", "api_key", "synthetic-fixture");
  const baseAcc = {
    accountId: "a", protocol: "gemini", baseUrl: "http://127.0.0.1:1",
    label: "Gemini", authType: "api_key", secretRef: "provider:test",
  };
  const setProviders = (accounts: unknown[], groups: unknown[] = []) =>
    ctx.config.update("providers", () => ({ accounts, groups }));
  const meta = (id: string, reasoningEfforts = ["low", "high"]) => ({ id, capabilities: { reasoning: true, reasoningEfforts } });

  // 1) 仅声明 gemini-3.1-pro：AGY 预览与落盘均阻断并点名 gemini-3.1-pro-preview；Codex 与 AGY MCP 不受影响
  await setProviders([{ ...baseAcc, models: ["gemini-3.1-pro"], modelMetadata: [meta("gemini-3.1-pro")] }]);
  const deniedPrev = await ctx.tx.previewTakeover("agy", ["providers"], {
    isolatedLaunch: true, primaryModel: "gemini-3.1-pro", primaryEffort: "high",
  });
  assert.ok(!deniedPrev.allowed && deniedPrev.message.includes("gemini-3.1-pro-preview"));
  const codexPrev = await ctx.tx.previewTakeover("codex", ["providers"], {
    primaryModel: "gemini-3.1-pro", primaryEffort: "high",
  });
  assert.ok(codexPrev.allowed, codexPrev.allowed ? "" : codexPrev.message);
  const mcpOnlyPrev = await ctx.tx.previewTakeover("agy", ["mcp"]);
  assert.ok(mcpOnlyPrev.allowed, mcpOnlyPrev.allowed ? "" : mcpOnlyPrev.message);

  // 2) 通过同名路由组桥接 gemini-3.1-pro-preview -> gemini-3.1-pro：实际可路由，允许预览落盘
  await setProviders(
    [{ ...baseAcc, models: ["gemini-3.1-pro"], modelMetadata: [meta("gemini-3.1-pro")] }],
    [{ groupId: "g1", name: "Gemini Bridge", modelAlias: "gemini-3.1-pro-preview", disabled: false,
      members: [{ accountId: "a", upstreamModel: "gemini-3.1-pro" }] }],
  );
  const apply = async (opId: string, settings?: Parameters<typeof ctx.tx.previewTakeover>[2]) => {
    const plan = await ctx.tx.previewTakeover("agy", ["providers"], settings);
    assert.ok(plan.allowed, plan.allowed ? "" : plan.message);
    return ctx.tx.takeover({ opId, targetId: "agy", dimensions: ["providers"], settings,
      expectedFiles: plan.expectedFiles, planFingerprint: plan.planFingerprint });
  };
  assert.equal((await apply("bridge-seed", { isolatedLaunch: true, primaryModel: "gemini-3.1-pro", primaryEffort: "high" })).status, "committed");

  // 3) 已有配置变为仅剩原 ID 时：重接管、切档、启用开关均阻断；关闭独立启动与纯清空档位仍可保存
  await setProviders([{ ...baseAcc, models: ["gemini-3.1-pro"], modelMetadata: [meta("gemini-3.1-pro")] }]);
  for (const settings of [undefined, { primaryEffort: "low" }, { isolatedLaunch: true }]) {
    const blocked = await ctx.tx.previewTakeover("agy", ["providers"], settings);
    assert.ok(!blocked.allowed && blocked.message.includes("gemini-3.1-pro-preview"));
  }
  // 预览通过后再撤销 -preview 型号，落盘也必须拒绝
  await setProviders([{ ...baseAcc, models: ["gemini-3.1-pro", "gemini-3.1-pro-preview"],
    modelMetadata: [meta("gemini-3.1-pro"), meta("gemini-3.1-pro-preview")] }]);
  const okPlan = await ctx.tx.previewTakeover("agy", ["providers"], { isolatedLaunch: true, primaryModel: "gemini-3.1-pro", primaryEffort: "low" });
  assert.ok(okPlan.allowed);
  await setProviders([{ ...baseAcc, models: ["gemini-3.1-pro"], modelMetadata: [meta("gemini-3.1-pro")] }]);
  const deniedTx = await ctx.tx.takeover({ opId: "stale-unroutable", targetId: "agy", dimensions: ["providers"],
    settings: { isolatedLaunch: true, primaryModel: "gemini-3.1-pro", primaryEffort: "low" },
    expectedFiles: okPlan.expectedFiles, planFingerprint: okPlan.planFingerprint });
  assert.equal(deniedTx.status, "rejected");

  const clearedRes = await apply("clear-on-unroutable", { primaryEffort: "" });
  assert.equal(clearedRes.status, "committed");
  const disabledRes = await apply("disable-isolated", { isolatedLaunch: false });
  assert.equal(disabledRes.status, "committed");
  const reenableBlocked = await ctx.tx.previewTakeover("agy", ["providers"], { isolatedLaunch: true });
  assert.ok(!reenableBlocked.allowed && reenableBlocked.message.includes("gemini-3.1-pro-preview"));
});

test("AGY 跨协议 thinkingBudget 不可靠透传时后端拒绝设档，混合与同名多通道保守处理，明示清空可用", async (t) => {
  const box = await createTestSandbox();
  t.after(() => box.cleanup());
  const runtime = box.createServer({ initialPort: 0 });
  await runtime.readyPromise;
  const { ctx } = runtime;
  await ctx.secrets.set("provider:test", "api_key", "synthetic-fixture");
  const meta = (id: string) => ({ id, capabilities: { reasoning: true, reasoningEfforts: ["low", "high"] } });
  const makeAcc = (accountId: string, protocol: string, models: string[]) => ({
    accountId, protocol, baseUrl: "http://127.0.0.1:1", label: accountId,
    authType: "api_key", secretRef: "provider:test", models, modelMetadata: models.map(meta),
  });
  const setProviders = (accounts: unknown[], groups: unknown[] = []) =>
    ctx.config.update("providers", () => ({ accounts, groups }));

  // 先用原生 Gemini 写入带 high 档位的配置
  await setProviders([makeAcc("g", "gemini", ["gemini-3.1-pro", "gemini-3.1-pro-preview"])]);
  const seedPlan = await ctx.tx.previewTakeover("agy", ["providers"], {
    isolatedLaunch: true, primaryModel: "gemini-3.1-pro", primaryEffort: "high",
  });
  assert.ok(seedPlan.allowed);
  assert.equal((await ctx.tx.takeover({ opId: "seed-gemini", targetId: "agy", dimensions: ["providers"],
    settings: { isolatedLaunch: true, primaryModel: "gemini-3.1-pro", primaryEffort: "high" },
    expectedFiles: seedPlan.expectedFiles, planFingerprint: seedPlan.planFingerprint })).status, "committed");

  // 非 Gemini 协议（openai_chat / openai_responses / anthropic_messages）、混合路由组、同名多通道均拒绝非空档位
  const cases: Array<{ label: string; accounts: unknown[]; groups?: unknown[] }> = [
    { label: "openai_chat", accounts: [makeAcc("c", "openai_chat", ["gemini-3.1-pro", "gemini-3.1-pro-preview"])] },
    { label: "openai_responses", accounts: [makeAcc("r", "openai_responses", ["gemini-3.1-pro", "gemini-3.1-pro-preview"])] },
    { label: "anthropic_messages", accounts: [makeAcc("a", "anthropic_messages", ["gemini-3.1-pro", "gemini-3.1-pro-preview"])] },
    { label: "split-channel", accounts: [makeAcc("g", "gemini", ["gemini-3.1-pro"]), makeAcc("c", "openai_chat", ["gemini-3.1-pro-preview"])] },
    { label: "same-name-multi", accounts: [makeAcc("g", "gemini", ["gemini-3.1-pro-preview"]), makeAcc("c", "openai_chat", ["gemini-3.1-pro-preview"])] },
    {
      label: "mixed-group",
      accounts: [makeAcc("g", "gemini", ["gemini-3.1-pro-preview"]), makeAcc("c", "openai_chat", ["gemini-3.1-pro-preview"])],
      groups: [{ groupId: "g-mix", name: "Mix", modelAlias: "gemini-3.1-pro-preview", disabled: false,
        members: [{ accountId: "g", upstreamModel: "gemini-3.1-pro-preview" }, { accountId: "c", upstreamModel: "gemini-3.1-pro-preview" }] }],
    },
  ];
  for (const tc of cases) {
    await setProviders(tc.accounts, tc.groups ?? []);
    const blocked = await ctx.tx.previewTakeover("agy", ["providers"], { primaryEffort: "low" });
    assert.ok(!blocked.allowed && blocked.message.includes("thinkingBudget"), `${tc.label} 应拒绝 AGY 设档`);
    const recheckBlocked = await ctx.tx.previewTakeover("agy", ["providers"], { isolatedLaunch: true });
    assert.ok(!recheckBlocked.allowed && recheckBlocked.message.includes("thinkingBudget"), `${tc.label} 已有档位重接管应阻断`);
  }

  // 分离通道下 Codex 选 gemini-3.1-pro 命中 Gemini 账号，不受 AGY 限制
  await setProviders([makeAcc("g", "gemini", ["gemini-3.1-pro"]), makeAcc("c", "openai_chat", ["gemini-3.1-pro-preview"])]);
  const codexOk = await ctx.tx.previewTakeover("codex", ["providers"], { primaryModel: "gemini-3.1-pro", primaryEffort: "high" });
  assert.ok(codexOk.allowed, codexOk.allowed ? "" : codexOk.message);

  // 非 Gemini 目标上显式清空档位仍可保存
  await setProviders([makeAcc("c", "openai_chat", ["gemini-3.1-pro-preview"])]);
  const clearPlan = await ctx.tx.previewTakeover("agy", ["providers"], { primaryModel: "gemini-3.1-pro", primaryEffort: "" });
  assert.ok(clearPlan.allowed, clearPlan.allowed ? "" : clearPlan.message);
  assert.equal((await ctx.tx.takeover({ opId: "clear-cross", targetId: "agy", dimensions: ["providers"],
    settings: { primaryModel: "gemini-3.1-pro", primaryEffort: "" },
    expectedFiles: clearPlan.expectedFiles, planFingerprint: clearPlan.planFingerprint })).status, "committed");
});
