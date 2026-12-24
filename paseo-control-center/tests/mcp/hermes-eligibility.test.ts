import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  resolveHermesEligibleMcpServers, type McpEndpointView, type McpServerView,
} from "../../client/tabs/takeover/takeover-settings";
import { getMcpModuleController } from "../../server/modules/mcp";
import type { TakeoverOutput } from "../../shared/rpc";
import type { PreviewTakeoverResult } from "../../shared/types";
import { createTestSandbox } from "../core/helpers/sandbox";

async function setup(t: TestContext) {
  const box = await createTestSandbox();
  t.after(() => box.cleanup());
  const runtime = box.createServer({ initialPort: 0 });
  await runtime.readyPromise;
  const { ctx } = runtime;
  const { authorizer } = getMcpModuleController(ctx)!;
  await ctx.config.update("mcp", () => ({
    servers: [
      { serverId: "env", needsCredentials: false, headers: { Authorization: "Bearer {env:PCC_TEST_HEADER}" } },
      { serverId: "vault", needsCredentials: true, headerSecretRefs: { Authorization: "mcp:fixture" } },
      { serverId: "disabled" }, { serverId: "hidden" }, { serverId: "revoked" },
    ].map((s) => ({ ...s, transport: "http", enabled: s.serverId !== "disabled", configRevision: 1 })),
    endpoints: { hermes: { servers: {
      env: { enabled: true }, vault: { enabled: true }, disabled: { enabled: true }, revoked: { enabled: false },
    } } },
  }));
  const check = async (id: string, expected: boolean) => {
    const list = await box.host.invokeRpc<unknown, { servers: McpServerView[]; endpoints: McpEndpointView[] }>(
      "pcc.mcp.list", {},
    );
    const eligible = resolveHermesEligibleMcpServers(list.servers, list.endpoints);
    assert.equal(eligible.eligibleIdSet.has(id), expected, id + " 可选状态");
    assert.equal(Boolean(authorizer.getEndpoint("hermes/" + id)), expected, id + " 运行时授权");
    const request = { targetId: "hermes", dimensions: ["mcp"], settings: { selectedMcpIds: [id] } };
    const preview = await box.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", request);
    assert.equal(preview.allowed, expected, id + " 预览");
    assert.ok(!JSON.stringify([list, preview]).includes("synthetic-value"));
    return async (opId: string) => {
      assert.ok(preview.allowed);
      const { expectedFiles, planFingerprint } = preview;
      return box.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        ...request, opId, expectedFiles, planFingerprint,
      });
    };
  };
  return { box, ctx, check };
}

test("Hermes 缺失环境变量时忽略过期的就绪标记，预览后丢失凭据拒写", async (t) => {
  const { box, check } = await setup(t);
  await check("env", false);
  box.env.PCC_TEST_HEADER = "synthetic-value";
  const save = await check("env", true);
  box.env.PCC_TEST_HEADER = " ";
  await check("env", false);
  box.clearWriteEvents();
  const result = await save("lost");
  assert.equal(result.status, "rejected");
  assert.equal(result.code, "PREVIEW_STALE");
  assert.equal(box.writeEvents.length, 0);
  box.env.PCC_TEST_HEADER = "synthetic-value";
  const retry = await check("env", true);
  assert.equal((await retry("ready")).status, "committed");
});

test("Hermes 补齐 Vault 后忽略过期待补标记，凭据移除立即失效", async (t) => {
  const { ctx, check } = await setup(t);
  await check("vault", false);
  await ctx.secrets.set("mcp:fixture", "mcp_secret", "synthetic-value");
  const save = await check("vault", true);
  assert.equal((await save("filled")).status, "committed");
  await ctx.secrets.delete("mcp:fixture");
  await check("vault", false);
});

test("Hermes 凭据就绪仍须全局启用和端点显式授权", async (t) => {
  const { check } = await setup(t);
  for (const id of ["disabled", "hidden", "revoked"]) await check(id, false);
});

test("Hermes 写入期间环境凭据失效，读回阶段回滚新建的配置文件", async (t) => {
  const { box, check } = await setup(t);
  box.env.PCC_TEST_HEADER = "synthetic-value";
  const save = await check("env", true);
  box.faults.addRule({ stage: "verify_effective", opId: "expire", onHit: () => {
    delete box.env.PCC_TEST_HEADER;
  } });
  assert.equal((await save("expire")).status, "rolled_back");
  await assert.rejects(fs.stat(path.join(box.homeDir, ".hermes/config.yaml")), { code: "ENOENT" });
  await check("env", false);
});
