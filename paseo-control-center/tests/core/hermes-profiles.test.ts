import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "yaml";
import { GATEWAY_TOKEN_ENV_VAR } from "../../shared/constants";
import type { TakeoverOutput } from "../../shared/rpc";
import type { PreviewTakeoverResult, TakeoverSettings, TargetInspection } from "../../shared/types";
import { createTestSandbox } from "./helpers/sandbox";

async function setup(t: TestContext) {
  const box = await createTestSandbox();
  t.after(() => box.cleanup());
  const runtime = box.createServer({ initialPort: 0 });
  await runtime.readyPromise;
  const { ctx } = runtime;
  await ctx.secrets.set("provider:test", "api_key", "fixture");
  await ctx.config.update("providers", () => ({
    groups: [], accounts: [{
      accountId: "test", protocol: "openai_chat", baseUrl: "http://127.0.0.1:1",
      label: "测试", authType: "api_key", secretRef: "provider:test", models: ["selected"],
      modelMetadata: [{ id: "selected", capabilities: { reasoningEfforts: ["low", "high"] } }],
    }],
  }));
  const file = path.join(box.homeDir, ".hermes/profiles/work/config.yaml");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const before = `# work
model: manual
auxiliary:
  vision: { provider: custom, model: local, base_url: http://127.0.0.1:11434/v1, api_key: local-key, reasoning_effort: high }
  title_generation: { provider: custom, model: title, base_url: http://127.0.0.1:8080/v1, api_key: title-key }
mcp_servers:
  local: { command: manual }
`;
  await fs.writeFile(file, before);
  const read = async () => parse(await fs.readFile(file, "utf8"));
  const apply = async (opId: string, settings: TakeoverSettings, dimensions = ["providers"]) => {
    const request = { targetId: "hermes", settings: { profile: "work", ...settings }, dimensions };
    const plan = await box.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", request);
    assert.ok(plan.allowed, !plan.allowed && plan.message || "预览失败");
    const { expectedFiles, planFingerprint } = plan;
    return box.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId, ...request, expectedFiles, planFingerprint,
    });
  };
  return { box, runtime, ctx, file, before, read, apply };
}

function loopbackModelsStatus(port: number, apiKey: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: "127.0.0.1", port, path: "/v1/models",
      headers: { Authorization: `Bearer ${apiKey}` },
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
  });
}

test("Hermes 只改主模型时保留本地角色，压缩与标题生成各自独立", async (t) => {
  const { before, read, apply } = await setup(t);
  const original = parse(before);
  assert.equal((await apply("primary", { primaryModel: "selected" })).status, "committed");
  assert.ok(isDeepStrictEqual((await read()).auxiliary, original.auxiliary), "主模型更新不应修改手工辅助配置");
  assert.equal((await apply("compact", { roles: { compact: { model: "selected" } } })).status, "committed");
  const { auxiliary } = await read();
  assert.equal(auxiliary.compression.model, "selected");
  assert.ok(isDeepStrictEqual(auxiliary.title_generation, original.auxiliary.title_generation));
  assert.equal((await apply("title", { roles: { summary: { model: "selected" } } })).status, "committed");
  const updated = await read();
  assert.equal(updated.auxiliary.title_generation.model, "selected");
  assert.ok(isDeepStrictEqual(updated.auxiliary.compression, auxiliary.compression));
  assert.ok(isDeepStrictEqual(updated.auxiliary.vision, original.auxiliary.vision));
  assert.deepEqual(updated.mcp_servers, original.mcp_servers);
});

test("Hermes 撤权后可显式清空受管 MCP，保留手工服务和模型配置", async (t) => {
  const { ctx, before, read, apply } = await setup(t);
  const authorize = (a: boolean, b: boolean) => ctx.config.update("mcp", () => ({
    servers: ["a", "b"].map((serverId) => ({ serverId, transport: "http", enabled: true, configRevision: 1 })),
    endpoints: { hermes: { servers: { a: { enabled: a }, b: { enabled: b } } } },
  }));
  for (const b of [true, false]) {
    await authorize(true, b);
    assert.equal((await apply("select-" + b, { selectedMcpIds: ["a"] }, ["mcp"])).status, "committed");
    assert.match((await read()).mcp_servers.a.url, /\/mcp\/hermes\/a$/);
    await authorize(false, b);
    assert.equal((await apply("clear-" + b, { selectedMcpIds: [] }, ["mcp"])).status, "committed");
    assert.ok(isDeepStrictEqual(await read(), parse(before)), "只应移除已撤权的受管服务");
  }
});

test("Hermes 清空角色时拒绝残留凭据，回滚后重试可恢复默认值", async (t) => {
  const { box, file, before, read, apply } = await setup(t);
  const clear = { roles: { vision: { model: "", effort: "" } } };
  box.faults.addRule({ stage: "verify_effective", opId: "residual", onHit: async () => {
    const data = await read();
    data.auxiliary.vision.api_key = "residual";
    await fs.writeFile(file, stringify(data));
  } });
  const result = await apply("residual", clear);
  assert.equal(result.status, "rolled_back");
  assert.match(result.error, /auxiliary\.vision/);
  assert.equal(await fs.readFile(file, "utf8"), before);
  assert.equal((await apply("retry", clear)).status, "committed");
  assert.deepEqual((await read()).auxiliary.vision, { provider: "auto", model: "" });
});

for (const [field, value] of Object.entries({
  model: "wrong", reasoning_effort: "high", provider: "auto", base_url: "http://127.0.0.1:1/v1", api_key: "wrong",
})) {
  test("Hermes 写后角色字段不符回滚原文 " + field, async (t) => {
    const { box, file, before, read, apply } = await setup(t);
    box.faults.addRule({ stage: "verify_effective", opId: "drift", onHit: async () => {
      const data = await read();
      data.auxiliary.vision[field] = value;
      await fs.writeFile(file, stringify(data));
    } });
    const result = await apply("drift", { roles: { vision: { model: "selected", effort: "low" } } });
    assert.equal(result.status, "rolled_back");
    assert.match(result.error, /auxiliary\.vision/);
    assert.equal(await fs.readFile(file, "utf8"), before);
  });
}

test("Hermes 网关轮换后再接管同步受管角色，保留手工角色与跨档隔离", async (t) => {
  const { box, runtime, ctx, file, read, apply } = await setup(t);
  const port = runtime.getStatus().activePort!;
  const defaultFile = path.join(box.homeDir, ".hermes/config.yaml");
  const defaultBefore = "model:\n  provider: custom\n  default: default-local\n  base_url: http://127.0.0.1:11434/v1\n  api_key: default-key\n";
  await fs.writeFile(defaultFile, defaultBefore);
  const initial = await read();

  assert.equal((await apply("init", { primaryModel: "selected", roles: { vision: { model: "selected", effort: "high" } } })).status, "committed");
  const firstToken = ctx.secrets.getGatewayToken().token;
  assert.equal((await read()).auxiliary.vision.api_key, firstToken);
  assert.equal(await loopbackModelsStatus(port, firstToken), 200);

  await box.host.invokeRpc("pcc.runtime.rotate_token", {});
  const rotatedToken = ctx.secrets.getGatewayToken().token;
  assert.notEqual(rotatedToken, firstToken);

  const scan = async () => (await box.host.invokeRpc<unknown, { targets: TargetInspection[] }>("pcc.cli.scan", { targetId: "hermes" })).targets[0]!;
  assert.equal((await scan()).profileInspections?.work?.status, "Drifted");

  // 仅更新主模型（补丁不含 roles），已由 PCC 管理的 vision 必须同步新令牌，且不注入自定义标记
  assert.equal((await apply("reapply", { primaryModel: "selected" })).status, "committed");
  const after = await read();
  assert.equal(after.model.api_key, rotatedToken);
  assert.equal(after.auxiliary.vision.api_key, rotatedToken);
  assert.equal(after.auxiliary.vision.model, "selected");
  assert.equal(after.auxiliary.vision.reasoning_effort, "high");
  assert.deepEqual(Object.keys(after.auxiliary.vision).sort(), ["api_key", "base_url", "model", "provider", "reasoning_effort"]);
  assert.equal(await loopbackModelsStatus(port, after.model.api_key), 200);
  assert.equal(await loopbackModelsStatus(port, after.auxiliary.vision.api_key), 200);
  assert.ok(isDeepStrictEqual(after.auxiliary.title_generation, initial.auxiliary.title_generation));
  assert.equal((await scan()).profileInspections?.work?.status, "TakenOver");
  assert.equal(await fs.readFile(defaultFile, "utf8"), defaultBefore);

  // 半更新态（主模型已新、vision 仍滞留旧 PCC 令牌）：scan 必须报 Drifted，再接管可修复
  const halfUpdated = await read();
  halfUpdated.auxiliary.vision.api_key = firstToken;
  await fs.writeFile(file, stringify(halfUpdated));
  assert.equal((await scan()).profileInspections?.work?.status, "Drifted");
  assert.equal((await apply("heal-half", { primaryModel: "selected" })).status, "committed");
  assert.equal((await read()).auxiliary.vision.api_key, rotatedToken);
  assert.equal((await scan()).profileInspections?.work?.status, "TakenOver");

  // 读回校验：轮换后再接管期间若未显式提交的受管 vision 被篡改，必须回滚原文
  const preRollback = await read();
  await box.host.invokeRpc("pcc.runtime.rotate_token", {});
  const rawBeforeRollback = await fs.readFile(file, "utf8");
  box.faults.addRule({ stage: "verify_effective", opId: "stale-role-fault", onHit: async () => {
    const data = await read();
    data.auxiliary.vision.api_key = preRollback.auxiliary.vision.api_key;
    await fs.writeFile(file, stringify(data));
  } });
  const rolled = await apply("stale-role-fault", { primaryModel: "selected" });
  assert.equal(rolled.status, "rolled_back");
  assert.match(rolled.error, /auxiliary\.vision/);
  assert.equal(await fs.readFile(file, "utf8"), rawBeforeRollback);
});

test("Hermes 拒绝误覆盖手工同源 11434 与异凭据角色，支持旧端口与环境变量迁移及维度隔离", async (t) => {
  const { box, runtime, ctx, file, read, apply } = await setup(t);
  const port = runtime.getStatus().activePort!;
  const currentToken = ctx.secrets.getGatewayToken().token;
  const scan = async () => (await box.host.invokeRpc<unknown, { targets: TargetInspection[] }>("pcc.cli.scan", { targetId: "hermes" })).targets[0]!;

  // 1) 主模型与 vision 同时手工指向 11434 + 非 PCC 凭据：初次接管绝不覆盖 vision，且读回/扫描不误报
  const manualSameOrigin = {
    model: { provider: "custom", default: "local", base_url: "http://127.0.0.1:11434/v1", api_key: "ollama" },
    auxiliary: {
      vision: { provider: "custom", model: "local-v", base_url: "http://127.0.0.1:11434/v1", api_key: "ollama" },
      compression: { provider: "custom", model: "fake-pcc", base_url: "http://127.0.0.1:11434/v1", api_key: `pcc_${"a".repeat(48)}` },
      title_generation: { provider: "custom", model: "other-auth", base_url: `http://127.0.0.1:${port}/v1`, api_key: "other-manual-key" },
    },
  };
  await fs.writeFile(file, stringify(manualSameOrigin));
  assert.equal((await apply("manual-safe", { primaryModel: "selected" })).status, "committed");
  const afterManual = await read();
  assert.equal(afterManual.model.api_key, currentToken);
  assert.deepEqual(afterManual.auxiliary, manualSameOrigin.auxiliary);
  assert.equal((await scan()).profileInspections?.work?.status, "TakenOver");

  // 2) 旧端口 + 旧 pcc_<48hex> 同源同凭据：仅 mcp 维度不改 providers；providers 维度同步新端口/令牌并保留手工字段
  const oldPccToken = `pcc_${"b".repeat(48)}`;
  const oldPortYaml = {
    model: { provider: "custom", default: "selected", base_url: "http://127.0.0.1:41234/v1", api_key: oldPccToken },
    auxiliary: {
      vision: { provider: "custom", model: "old-v", base_url: "http://127.0.0.1:41234/v1", api_key: oldPccToken, reasoning_effort: "high", download_timeout: 45 },
      title_generation: { provider: "custom", model: "local", base_url: "http://127.0.0.1:11434/v1", api_key: "fixture-only" },
    },
  };
  await ctx.config.update("mcp", () => ({
    servers: [{ serverId: "a", transport: "http", enabled: true, configRevision: 1 }],
    endpoints: { hermes: { servers: { a: { enabled: true } } } },
  }));
  await fs.writeFile(file, stringify(oldPortYaml));
  assert.equal((await apply("mcp-only", { selectedMcpIds: ["a"] }, ["mcp"])).status, "committed");
  const afterMcp = await read();
  assert.deepEqual(afterMcp.model, oldPortYaml.model);
  assert.deepEqual(afterMcp.auxiliary, oldPortYaml.auxiliary);

  assert.equal((await apply("port-rotate", { primaryModel: "selected" }, ["providers"])).status, "committed");
  const afterPort = await read();
  assert.equal(afterPort.auxiliary.vision.base_url, `http://127.0.0.1:${port}/v1`);
  assert.equal(afterPort.auxiliary.vision.api_key, currentToken);
  assert.equal(afterPort.auxiliary.vision.model, "old-v");
  assert.equal(afterPort.auxiliary.vision.reasoning_effort, "high");
  assert.equal(afterPort.auxiliary.vision.download_timeout, 45);
  assert.deepEqual(afterPort.auxiliary.title_generation, oldPortYaml.auxiliary.title_generation);
  assert.equal(await loopbackModelsStatus(port, afterPort.auxiliary.vision.api_key), 200);

  // 3) 旧端口 + ${PASEO_CC_GATEWAY_TOKEN} 环境变量占位符：端口变化后同步更新受管角色 base_url
  box.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = currentToken;
  const envPlaceholderYaml = {
    model: { provider: "custom", default: "selected", base_url: "http://127.0.0.1:41235/v1", api_key: `\${${GATEWAY_TOKEN_ENV_VAR}}` },
    auxiliary: {
      vision: { provider: "custom", model: "env-v", base_url: "http://127.0.0.1:41235/v1", api_key: `\${${GATEWAY_TOKEN_ENV_VAR}}`, download_timeout: 30 },
      title_generation: { provider: "custom", model: "local", base_url: "http://127.0.0.1:11434/v1", api_key: "fixture-only" },
    },
  };
  await fs.writeFile(file, stringify(envPlaceholderYaml));
  assert.equal((await scan()).profileInspections?.work?.status, "Drifted");
  assert.equal((await apply("env-port-rotate", { primaryModel: "selected" }, ["providers"])).status, "committed");
  const afterEnv = await read();
  assert.equal(afterEnv.auxiliary.vision.base_url, `http://127.0.0.1:${port}/v1`);
  assert.equal(afterEnv.auxiliary.vision.download_timeout, 30);
  assert.deepEqual(afterEnv.auxiliary.title_generation, envPlaceholderYaml.auxiliary.title_generation);
});
