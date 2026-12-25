import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as checkpoint } from "node:timers/promises";
import { resolveHermesCreateProviderModelAsync as resolve } from "../client/sidebar/personal-assistant-model";
import type { PaseoProviderSnapshotResult, PaseoProviderModelsResult, PaseoProviderAvailabilityResult } from "@getpaseo/client";
import type { ProviderResolveClient } from "../client/sidebar/sidebar-model";

const ref = { provider: "hermes", model: "org/chosen" };
const model = (id: string) => ({ provider: "hermes", id, label: id, isSelectable: true });
const ready = {
  provider: "hermes", status: "ready", enabled: true,
  models: [{ ...model("other"), isDefault: true }, model(ref.model)],
} satisfies PaseoProviderSnapshotResult["entries"][number];
const acp = { ...ready, provider: "hermes-acp", models: ready.models.map(m => ({ ...m, provider: "hermes-acp" })) };
const chosen = { ok: true, providerModel: "hermes/org/chosen" };
const config = { config: { agentProfiles: [{ provider: "hermes", model: "org/chosen" }] } };
const stamp = { requestId: "offline", fetchedAt: "2026-12-24T00:00:00Z" };
const availability = { ...stamp, providers: [{ provider: "hermes", available: true }] } satisfies PaseoProviderAvailabilityResult;
const directory = { ...stamp, provider: "hermes", models: [model("m")] } satisfies PaseoProviderModelsResult;
const enabled = { config: { mcp: { injectIntoAgents: false }, providers: { hermes: { enabled: true } }, agentProfiles: [] } };

function deferred<T>() {
  let release!: (value: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((yes, no) => { release = yes; reject = no; });
  return { promise, release, reject };
}

for (const hold of ["config", "availability", "snapshot"] as const) {
  test("绑定原模型，单独暂停 " + hold, async () => {
    const gate = deferred<void>();
    const calls: string[] = [];
    const result = resolve({
      providers: {
        async snapshot(options) {
          calls.push("snapshot:" + options?.cwd);
          if (hold === "snapshot") await gate.promise;
          return { entries: [acp, ready] };
        },
        async listAvailable() {
          calls.push("availability");
          if (hold === "availability") await gate.promise;
          return availability;
        },
      },
      config: { async get() {
        calls.push("config");
        if (hold === "config") await gate.promise;
        return { config: { agentProfiles: [{ provider: "hermes", model: "other" }] } };
      } },
    }, "/bound", ref);
    // 仅跨一个事件循环，依赖的完成与否由本用例控制。
    const first = await Promise.race([result, checkpoint("pending")]);
    if (hold === "snapshot") gate.release();
    else gate.reject(new Error("late synthetic rejection"));
    assert.deepEqual(await result, chosen);
    assert.deepEqual(first, hold === "snapshot" ? "pending" : chosen);
    assert.equal(calls.filter(x => x === "snapshot:/bound").length, 1);
  });
}

test("无原模型，快照含多个可选模型时必须等配置决定", async () => {
  const prefs = deferred<typeof config>();
  const result = resolve({
    providers: { snapshot: async () => ({ entries: [ready] }) },
    config: { get: () => prefs.promise },
  }, "/cold", null);
  assert.equal(await Promise.race([result, checkpoint("pending")]), "pending");
  prefs.release(config);
  assert.deepEqual(await result, chosen);
});

for (const [name, entries, expected] of [
  ["禁用", [{ ...ready, enabled: false }], "disabled"],
  ["异常", [{ ...ready, status: "error" }], "no_model"],
  ["不可用", [{ ...ready, status: "unavailable" }], "no_model"],
  ["仅不可选", [{ ...ready, models: [{ ...model(ref.model), isSelectable: false }] }], "no_model"],
  ["原模型不可选", [{ ...ready, models: [{ ...model(ref.model), isSelectable: false }, model("ok")] }], "hermes/ok"],
  ["同一变体首条优先", [{ ...ready, models: [model("first")] }, ready], "hermes/first"],
  ["无匹配变体按配置", [acp], "hermes-acp/org/chosen"],
  ["缺原模型按默认", [{ ...ready, models: [model("fallback")] }], "hermes/fallback"],
  ["旧宿主默认模型", [{ ...ready, models: [], defaultModel: ref.model }], chosen.providerModel],
] as const) {
  test(name, async () => {
    const result = await resolve({
      providers: { snapshot: async () => ({ entries }), listAvailable: async () => availability },
      config: { get: async () => ({ config: { agentProfiles: [{ provider: "hermes-acp", model: ref.model }] } }) },
    }, "/bound", ref);
    assert.equal(result.ok ? result.providerModel : result.reason, expected);
  });
}

test("快照拒绝不能凭旧主模型直接创建", async () => {
  const result = await resolve({
    providers: { snapshot: async () => { throw Error("offline"); }, listAvailable: async () => availability },
  }, "/bound", ref);
  assert.equal(result.ok, false);
});

test("同目录同参考模型，独立客户端反序回包，禁用状态不能串用", async () => {
  const gate = deferred<void>();
  const reply = (enabled: boolean): PaseoProviderSnapshotResult => ({
    cwd: "/same", entries: [{ ...ready, enabled }], requestId: "offline", generatedAt: stamp.fetchedAt, fetchedAt: {},
  });
  const a: ProviderResolveClient = { providers: { async snapshot() { await gate.promise; return reply(true); } } };
  const b: ProviderResolveClient = { providers: { async snapshot() { return reply(false); } } };
  const first = resolve(a, "/same", ref);
  const second = resolve(b, "/same", ref);
  const early = await Promise.race([second, checkpoint(null)]);
  gate.release();
  assert.deepEqual(await first, chosen);
  assert.equal(early?.ok, false);
  assert.equal((await resolve(b, "/same", ref)).ok, false);
});

test("无参考，仅快照拒绝时由当次配置、可用服务和同目录可选模型核验", async () => {
  const calls: unknown[] = [];
  const result = await resolve({
    providers: {
      async snapshot(opts) { calls.push(opts); throw Error("offline"); },
      listAvailable: async () => availability,
      async listModels(provider, opts) { calls.push([provider, opts]); return directory; },
    },
    config: { get: async () => enabled },
  }, "/cold", null);
  assert.deepEqual(result, { ok: true, providerModel: "hermes/m" });
  assert.deepEqual(calls, [{ cwd: "/cold" }, ["hermes", { cwd: "/cold" }]]);
});

for (const hasModels of [true, false]) {
  test("无参考，等待可用服务后才能完成或查目录，快照含模型=" + hasModels, async () => {
    const gate = deferred<void>();
    const calls: string[] = [];
    let available = false;
    const entry = { ...ready, models: hasModels ? directory.models : undefined };
    const result = resolve({
      providers: {
        async snapshot() { calls.push("snapshot"); return { entries: [entry] }; },
        async listAvailable() { calls.push("availability"); await gate.promise; return availability; },
        async listModels() { calls.push("models"); return available ? directory : { ...directory, models: [] }; },
      },
      config: { async get() { calls.push("config"); return enabled; } },
    }, "/cold", null);
    const early = await Promise.race([result, checkpoint("pending")]);
    const before = [...calls];
    available = true;
    gate.release();
    const final = await result;
    assert.deepEqual({ early, before }, { early: "pending", before: ["snapshot", "availability", "config"] });
    assert.deepEqual(final, { ok: true, providerModel: "hermes/m" });
    assert.equal(calls.filter(c => c === "models").length, hasModels ? 0 : 1);
  });
}

for (const entry of [{ ...ready, enabled: false }, { ...ready, models: [], defaultModel: ref.model }]) {
  test("禁用或仅旧版默认值都不能提前返回，enabled=" + entry.enabled, async () => {
    const gate = deferred<void>();
    const result = resolve({
      providers: {
        snapshot: async () => ({ entries: [entry] }),
        async listAvailable() { await gate.promise; return availability; },
      },
    }, "/bound", ref);
    const first = await Promise.race([result, checkpoint("pending")]);
    gate.release();
    assert.equal((await result).ok, entry.enabled);
    assert.equal(first, "pending");
  });
}
