import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { buildCatalogMappingIndex, type ProvidersCatalogSnapshot } from "../../server/core/adapters/types";
import { getMcpModuleController } from "../../server/modules/mcp";
import type { PreviewTakeoverResult, TargetInspection, TakeoverSettings } from "../../shared/types";
import type { TakeoverOutput } from "../../shared/rpc";
import { createTestSandbox } from "./helpers/sandbox";

async function setup(t: TestContext) {
  const box = await createTestSandbox();
  t.after(() => box.cleanup());
  const runtime = box.createServer({ initialPort: 0 });
  await runtime.readyPromise;
  const { ctx } = runtime;
  assert.ok(runtime.getStatus().activePort);
  await ctx.secrets.set("provider:test", "api_key", "synthetic-fixture");
  const setCatalog = (levels: string[]) => ctx.config.update("providers", () => ({
    groups: [], accounts: [{
      accountId: "test", protocol: "openai_chat", baseUrl: "https://api.kimi.com/coding",
      label: "测试", authType: "api_key", secretRef: "provider:test",
      models: ["k3.2-flash", "unknown", "empty", "model", "second"],
      modelMetadata: [
        { id: "second", capabilities: { reasoningEfforts: ["high", "xhigh"] } },
        { id: "empty", capabilities: { reasoningEfforts: [] } },
        { id: "model", capabilities: { reasoningEfforts: levels } },
      ],
    }],
  }));
  await setCatalog(["low", "high", "max"]);
  const setServers = (enabled = true, revision = 1) => ctx.config.update("mcp", () => ({
    servers: ["one", "two", "hidden", "off", "space id"].map((serverId) => ({
      serverId, transport: "http", enabled: serverId !== "off", configRevision: revision,
    })),
    endpoints: { hermes: { servers: {
      one: { enabled, disabledTools: ["private"] }, two: { enabled: true },
      off: { enabled: true }, "space id": { enabled: true },
    } } },
  }));
  await setServers();
  const preview = (targetId: string, settings: TakeoverSettings, dimensions = ["providers"]) =>
    box.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", { targetId, settings, dimensions });
  const plan = async (targetId: string, settings: TakeoverSettings, dimensions?: string[]) => {
    const result = await preview(targetId, settings, dimensions);
    assert.ok(result.allowed, !result.allowed && result.message || "预览失败");
    assert.ok(result.planFingerprint);
    assert.ok(!JSON.stringify(result).includes(ctx.secrets.getGatewayToken().token));
    return { targetId, settings, dimensions: result.dimensions, expectedFiles: result.expectedFiles, planFingerprint: result.planFingerprint };
  };
  const apply = (opId: string, request: object) =>
    box.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", { opId, ...request });
  box.clearWriteEvents();
  return { box, ctx, preview, plan, apply, setCatalog, setServers };
}

test("七目标扫描、Kimi 官方档位与工具交集、维度和角色白名单", async (t) => {
  const { box, preview } = await setup(t);
  const { targets } = await box.host.invokeRpc<unknown, { targets: TargetInspection[] }>("pcc.cli.scan", {});
  assert.equal(targets.length, 7);
  assert.ok(targets.some((item) => item.targetId === "hermes"));
  for (const level of ["low", "high", "max"]) {
    assert.ok((await preview("claude", { primaryModel: "k3.2-flash", primaryEffort: level })).allowed);
  }
  assert.ok((await preview("pi", { primaryModel: "model", primaryEffort: "max" })).allowed);
  assert.ok((await preview("opencode", { primaryModel: "unknown" })).allowed);
  for (const [target, settings] of [
    ["claude", { primaryModel: "k3.2-flash", primaryEffort: "medium" }],
    ["hermes", { primaryModel: "model", primaryEffort: "max" }],
    ["codex", { primaryModel: "unknown", primaryEffort: "high" }],
    ["agy", { primaryModel: "absent" }],
    ["pi", { protocol: "unsupported" }],
    ["pi", { roles: { submodel: { model: "model" } } }],
    ["codex", { roles: { compact: { model: "model" } } }],
    ["claude", { roles: { subagent: { model: "empty", effort: "low" } } }],
    ["opencode", { roles: { small: { model: "empty", effort: "low" } } }],
    ["codex", { roles: { vision: { model: "model" } } }],
    ["codex", { profile: "work" }],
    ["hermes", { profile: "../outside" }],
  ] as const) assert.equal((await preview(target, settings)).allowed, false);
  assert.equal((await preview("codex", { primaryModel: "model" }, ["mcp"])).allowed, false);
  assert.equal(box.writeEvents.length, 0);
});

test("预览后变更模型能力、配置、服务修订或权限均拒写", async (t) => {
  const { box, preview, plan, apply, setCatalog, setServers } = await setup(t);
  const p = await plan("codex", { primaryModel: "model", primaryEffort: "high" });
  assert.equal((await apply("different", { ...p, settings: { ...p.settings, primaryEffort: "low" } })).status, "rejected");
  assert.equal((await apply("missing", { ...p, planFingerprint: undefined })).status, "rejected");
  assert.equal(box.writeEvents.length, 0);
  await setCatalog(["high"]);
  box.clearWriteEvents();
  const stale = await apply("catalog", p);
  assert.ok(stale.status === "rejected" && stale.code === "PREVIEW_STALE");
  for (const id of ["hidden", "off", "unknown"]) {
    assert.equal((await preview("hermes", { selectedMcpIds: [id] }, ["mcp"])).allowed, false);
  }
  const m = await plan("hermes", { selectedMcpIds: ["one"] }, ["mcp"]);
  assert.equal(box.writeEvents.length, 0);
  for (const enabled of [true, false]) {
    await setServers(enabled, 2);
    box.clearWriteEvents();
    const result = await apply("revision-" + enabled, m);
    assert.ok(result.status === "rejected" && result.code === "PREVIEW_STALE");
    assert.equal(box.writeEvents.length, 0);
  }
});

test("Hermes 配置档隔离、授权子集、原始字节还原与软链阻断", async (t) => {
  const { box, ctx, plan, apply } = await setup(t);
  const root = path.join(box.homeDir, ".hermes");
  const work = path.join(root, "profiles/work/config.yaml");
  const main = path.join(root, "config.yaml");
  await fs.mkdir(path.dirname(work), { recursive: true });
  await fs.writeFile(main, "model: other\n");
  const before = "# keep\nmodel: model\n";
  await fs.writeFile(work, before);
  const p = await plan("hermes", { profile: "work", primaryEffort: "low", selectedMcpIds: ["space id"] }, ["providers", "mcp"]);
  assert.deepEqual(p.expectedFiles.map((a) => a.path), [work]);
  assert.equal((await apply("swap", { ...p, settings: { ...p.settings, profile: "default" } })).status, "rejected");
  const result = await apply("work", p);
  assert.equal(result.status, "committed");
  const yaml = await fs.readFile(work, "utf8");
  assert.ok(yaml.includes("/mcp/hermes/space%20id") && !yaml.includes("/mcp/hermes/two"));
  const { targets } = await box.host.invokeRpc<unknown, { targets: TargetInspection[] }>("pcc.cli.scan", { targetId: "hermes" });
  assert.equal(targets[0].profiles?.work.primaryEffort, "low");
  assert.deepEqual(targets[0].profiles?.work.selectedMcpIds, ["space id"]);
  assert.equal(targets[0].profiles?.default.primaryModel, "other");
  assert.equal((await ctx.snapshots.list("hermes"))[0].profile, "work");
  const check = await box.host.invokeRpc<unknown, { results: { ok: boolean }[] }>("pcc.retirement.self_check", { targetId: "hermes" });
  assert.equal(check.results[0].ok, true);
  const snapshotId = result.snapshotId;
  await fs.rename(work, work + ".bak");
  await fs.symlink(main, work);
  assert.equal((await ctx.tx.restore({ opId: "blocked", snapshotId })).status, "rejected");
  await fs.rename(work + ".bak", work);
  assert.equal((await ctx.tx.restore({ opId: "restore", snapshotId })).status, "restored");
  assert.equal(await fs.readFile(work, "utf8"), before);
  assert.equal(await fs.readFile(main, "utf8"), "model: other\n");
});

test("AGY 新增四文件写后验证失败回滚，旧 MCP 不受影响", async (t) => {
  const { box, ctx, plan, apply } = await setup(t);
  // 原生 AGY 仅在 Gemini 协议上保留可验证思考档位。
  await ctx.config.update("providers", () => ({
    groups: [], accounts: [{
      accountId: "gemini-test", protocol: "gemini", baseUrl: "http://127.0.0.1:1",
      label: "Gemini 测试", authType: "api_key", secretRef: "provider:test",
      models: ["model"], modelMetadata: [{ id: "model", capabilities: { reasoningEfforts: ["low", "high", "max"] } }],
    }],
  }));
  const file = box.paths.agyMcpConfigPath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "{}\n");
  const p = await plan("agy", { primaryModel: "model", primaryEffort: "low", isolatedLaunch: true });
  assert.equal(p.expectedFiles.length, 4);
  box.faults.addRule({ stage: "verify_effective", opId: "fail", onHit: () => { throw new Error("verify"); } });
  assert.equal((await apply("fail", p)).status, "rolled_back");
  for (const { path: f } of p.expectedFiles) await assert.rejects(fs.stat(f), { code: "ENOENT" });
  assert.equal(await fs.readFile(file, "utf8"), "{}\n");
  assert.equal((await apply("success", p)).status, "committed");
});

test("Hermes 网关按服务绑定会话、发现与调用，撤权即时生效", async (t) => {
  const { ctx, setServers } = await setup(t);
  const hub = getMcpModuleController(ctx)!;
  const discovered: string[] = [];
  hub.pool.ensureDiscoveredForRevision = async (server) => { discovered.push(server.serverId); };
  const calls: string[] = [];
  hub.pool.callTool = async (server) => { calls.push(server.serverId); return { content: [] }; };
  for (const id of ["one", "two"]) await hub.cache.set(id, 1, ["show", "private"].map((name) => ({ name, inputSchema: { type: "object" } })));
  const post = async (url: string, method: string, params: unknown, sid?: string) => {
    // RN 环境的 AbortSignal 类型不提供 timeout，读完响应后再释放定时器。
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 3000);
    try {
      const response = await fetch("http://127.0.0.1:" + ctx.getRuntimeStatus().activePort + "/mcp/hermes" + url, {
        method: "POST", signal: controller.signal,
        headers: { Authorization: "Bearer " + ctx.secrets.getGatewayToken().token, Accept: "application/json, text/event-stream",
          "Content-Type": "application/json", ...(sid && { "Mcp-Session-Id": sid }) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return { status: response.status, sid: response.headers.get("mcp-session-id"), body: await response.text() };
    } finally {
      clearTimeout(deadline);
    }
  };
  const init = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "local", version: "1" } };
  for (const url of ["", "/hidden", "/off", "/%zz"]) assert.equal((await post(url, "initialize", init)).status, 404);
  const { sid } = await post("/one", "initialize", init);
  assert.ok(sid);
  assert.equal((await post("/two", "tools/list", {}, sid)).status, 404);
  const list = await post("/one", "tools/list", {}, sid);
  assert.match(list.body, /one__show/);
  assert.doesNotMatch(list.body, /private|two__/);
  assert.deepEqual(discovered, ["one"]);
  for (const name of ["two__show", "one__private"]) {
    assert.match((await post("/one", "tools/call", { name }, sid)).body, /TOOL_NOT_AUTHORIZED/);
  }
  assert.deepEqual(calls, []);
  assert.match((await post("/one", "tools/call", { name: "one__show" }, sid)).body, /"result"/);
  assert.deepEqual(calls, ["one"]);
  await ctx.config.update<{ endpoints: { hermes: { mode?: string } } }>("mcp", (cfg) => {
    cfg.endpoints.hermes.mode = "meta-tool";
    return cfg;
  });
  const found = await post("/one", "tools/call", { name: "find_tools", arguments: { query: "show" } }, sid);
  assert.match(found.body, /one__show/);
  assert.doesNotMatch(found.body, /two__show/);
  const denied = await post("/one", "tools/call", { name: "call_tool", arguments: { name: "two__show" } }, sid);
  assert.match(denied.body, /TOOL_NOT_AUTHORIZED/);
  assert.deepEqual(calls, ["one"]);
  await setServers(false);
  assert.equal((await post("/one", "tools/list", {}, sid)).status, 404);
});

test("未勾选时不隐式接入所有服务，读回期间撤权自动回滚", async (t) => {
  const { box, plan, apply, setServers } = await setup(t);
  const file = path.join(box.homeDir, ".hermes", "config.yaml");
  const initial = await plan("hermes", { profile: "default", primaryModel: "model" }, ["providers", "mcp"]);
  assert.equal((await apply("default", initial)).status, "committed");
  const original = await fs.readFile(file, "utf8");
  assert.ok(!original.includes("/mcp/hermes/"));
  const request = await plan("hermes", { profile: "default", selectedMcpIds: ["one"] }, ["mcp"]);
  box.faults.addRule({ stage: "verify_effective", opId: "revoke", onHit: async () => { await setServers(false); } });
  assert.equal((await apply("revoke", request)).status, "rolled_back");
  assert.equal(await fs.readFile(file, "utf8"), original);
});

test("仅接管 MCP 的旧 AGY 通过回环自检，不生成隔离目录", async (t) => {
  const { box, ctx } = await setup(t);
  const p = await ctx.tx.previewTakeover("agy", ["mcp"]);
  assert.ok(p.allowed);
  const result = await ctx.tx.takeover({ opId: "legacy", targetId: "agy", dimensions: ["mcp"], expectedFiles: p.expectedFiles });
  assert.equal(result.status, "committed");
  const check = await box.host.invokeRpc<unknown, { results: { ok: boolean }[] }>("pcc.retirement.self_check", { targetId: "agy" });
  assert.ok(check.results[0].ok);
  await assert.rejects(fs.stat(path.join(box.homeDir, ".paseo/agy-profiles")), { code: "ENOENT" });
});

test("路由组只允许全体成员明确声明的共同档位，区分未知与空集", async (t) => {
  const { ctx, preview } = await setup(t);
  for (const [modelId, expected] of [["second", ["high"]], ["unknown", undefined], ["empty", []]] as const) {
    const members = ["model", modelId].map((upstreamModel) => ({ accountId: "test", upstreamModel }));
    const groups = [{ groupId: "group-test", name: "测试", modelAlias: "group/test", members }];
    await ctx.config.update<ProvidersCatalogSnapshot>("providers", (config) => ({ ...config, groups }));
    const result = await preview("codex", { primaryModel: "group/test", primaryEffort: "high" });
    assert.equal(result.allowed, modelId === "second");
    const accounts = ctx.config.read<ProvidersCatalogSnapshot>("providers").accounts;
    const entries = buildCatalogMappingIndex({ getProvidersCatalog: () => ({ groups, accounts }) });
    assert.deepEqual(entries.models[0].modelMetadata?.capabilities?.reasoningEfforts, expected);
  }
});
