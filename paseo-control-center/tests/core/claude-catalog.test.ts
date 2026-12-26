import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PreviewTakeoverResult } from "../../shared/types";
import type { TakeoverOutput } from "../../shared/rpc";
import { rememberPaseoApi, schedulePaseoProviderRefresh } from "../../server/modules/providers/agent-sync";
import { createTestSandbox } from "./helpers/sandbox";

type Model = { id: string; label: string; description?: string; [key: string]: unknown };

async function setup(t: TestContext) {
  const sandbox = await createTestSandbox();
  t.after(() => sandbox.cleanup());
  const runtime = sandbox.createServer({ initialPort: 0 });
  await runtime.readyPromise;
  const rpc = sandbox.host.invokeRpc;
  const input = { targetId: "claude", dimensions: ["providers"] };
  const preview = await rpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", input);
  assert.ok(preview.allowed);
  const takeover = await rpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
    ...input, opId: "op-catalog", expectedFiles: preview.expectedFiles, planFingerprint: preview.planFingerprint,
  });
  assert.equal(takeover.status, "committed");
  const save = async (models: string[], modelMetadata?: unknown[]) => {
    const result = await rpc<unknown, { ok: boolean }>("pcc.providers.upsert_account", {
      accountId: "acct_test", label: "仅沙箱账号", protocol: "anthropic_messages",
      baseUrl: "http://127.0.0.1:18989", credentialMode: "loopback-none", models, modelMetadata,
    });
    assert.ok(result.ok);
  };
  const calls: unknown[] = [];
  const claude = { additionalModels: [] as Model[], enabled: true };
  const native = [{ id: "official", label: "原生", isDefault: true, aliases: ["legacy"] }];
  const listeners = new Set<{ update(message: unknown): void }>();
  const publish = () => {
    const config = { providers: { claude: structuredClone(claude) } };
    for (const listener of listeners) listener.update({ type: "status", payload: { status: "daemon_config_changed", config } });
  };
  const api = {
    observeEvents: () => ({
      subscriptionId: "sub",
      ready: Promise.resolve({ subscriptionId: "sub" }),
      subscribe(listener: { update(message: unknown): void }) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      release: async () => { listeners.clear(); },
    }),
    config: {
      get: async () => ({ config: { providers: { claude: structuredClone(claude) } } }),
      patch: async (patch: { providers: { claude: typeof claude } }) => {
        calls.push(patch);
        Object.assign(claude, structuredClone(patch.providers.claude));
        publish();
        return api.config.get();
      },
    },
    providers: {
      snapshot: async () => ({ entries: [{ provider: "claude", enabled: true, status: "ready", models: native }] }),
      refresh: async (options: unknown) => { calls.push(options); return { acknowledged: true }; },
    },
  };
  const connect = () => rememberPaseoApi(runtime.ctx, api as unknown as PaseoApi);
  const sync = () => schedulePaseoProviderRefresh(runtime.ctx, "claude");
  return { runtime, sandbox, publish, rpc, save, api, claude, calls, connect, sync, snapshotId: takeover.snapshotId };
}

test("空目录无写入，单个账号模型精确追加后才刷新 Claude", async (t) => {
  const { calls, connect, sync, save, claude } = await setup(t);
  connect();
  await sync();
  assert.deepEqual(calls, []);
  await save(["pcc/demo/EXACT-v1"]);
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["pcc/demo/EXACT-v1"]);
  assert.match(claude.additionalModels[0].description!, /PCC/);
  assert.deepEqual(calls, [
    { providers: { claude: { additionalModels: claude.additionalModels } } },
    { providers: ["claude"] },
  ]);
});

test("所有权 · 同 ID 用户项和默认值原样保留，只更新、撤回完整匹配的 PCC 行", async (t) => {
  const { connect, save, sync, claude, rpc, calls } = await setup(t);
  const user = { id: "custom", label: "我的模型", description: "PCC", isDefault: true, metadata: { source: "other" } };
  claude.additionalModels.push(user);
  await save(["custom", "A", "B"], [{ id: "A", displayName: "旧名称" }]);
  connect();
  await sync();
  const [first, a, b] = claude.additionalModels;
  assert.deepEqual(first, user);
  assert.equal(a.label, "旧名称");
  assert.ok(a.metadata);
  // 模拟 0.22.4 配置重载丢弃 metadata，用户另行编辑 B。
  delete a.metadata;
  delete b.metadata;
  b.label = "手动保留";
  const edited = structuredClone(b);
  await save(["A", "C"], [{ id: "A", displayName: "新名称" }]);
  await sync();
  assert.deepEqual(claude.additionalModels.slice(0, 2), [user, edited]);
  assert.deepEqual(claude.additionalModels.slice(2).map(m => [m.id, m.label]), [["A", "新名称"], ["C", "C"]]);
  await save(["C"]);
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["custom", "B", "C"]);
  await rpc("pcc.providers.toggle_account", { accountId: "acct_test", disabled: true });
  await sync();
  assert.deepEqual(claude.additionalModels, [user, edited]);
  const count = calls.length;
  await sync();
  assert.equal(calls.length, count);
});

test("原生 ID 和别名不覆盖，路由组按网关优先级与模型精确 ID 去重", async (t) => {
  const { save, connect, sync, rpc, claude, runtime } = await setup(t);
  await save(["official", "legacy", "pcc/EXACT", "别名冲突", "同名", "下游"], [
    { id: "下游", displayName: "同名", contextWindow: 64000, capabilities: { reasoningEfforts: ["low", "high"], imageInput: true } },
  ]);
  const group = { name: "同名", modelAlias: "pcc/EXACT", members: [{ accountId: "acct_test", upstreamModel: "下游" }] };
  const result = await rpc<unknown, { ok: boolean }>("pcc.providers.upsert_group", group);
  assert.ok(result.ok);
  const { resolveRoutingGroupPlan } = await import("../../server/modules/providers/router/gateway");
  const route = resolveRoutingGroupPlan(runtime.ctx.config.read("providers"), group.modelAlias, Date.now(), runtime.ctx.secrets);
  assert.equal(route.source, "group");
  assert.equal(route.candidates[0].upstreamModel, "下游");
  connect();
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["pcc/EXACT", "别名冲突", "下游"]);
  const [alias, , direct] = claude.additionalModels;
  assert.equal(alias.label, "同名");
  assert.equal(direct.label, "同名");
  assert.match(alias.description!, /PCC.*路由组.*pcc\/EXACT/);
  assert.match(direct.description!, /64000.*图像/);
  assert.deepEqual(alias.thinkingOptions, [{ id: "low", label: "low" }, { id: "high", label: "high" }]);
  assert.doesNotMatch(JSON.stringify(claude.additionalModels), /acct_test|127\.0\.0\.1|仅沙箱账号|isDefault/);
  await rpc("pcc.providers.toggle_account", { accountId: "acct_test", disabled: true });
  await sync();
  assert.deepEqual(claude.additionalModels, []);
});

test("并发 · 读取后用户新增，写入途中其他插件修改、删除和同 ID 接管均保留", async (t) => {
  const { api, connect, save, sync, claude, publish } = await setup(t);
  await save(["P", "Q"]);
  claude.additionalModels = [{ id: "delete", label: "旧项" }];
  const before = { id: "before", label: "读取后新增", isDefault: true };
  const after = { ...before, label: "并发修改" };
  const plugin = { id: "P", label: "插件接管", metadata: { owner: "external" } };
  const get = api.config.get;
  api.config.get = async () => {
    const stale = await get();
    api.config.get = get;
    claude.additionalModels.push(before);
    publish();
    return stale;
  };
  const patch = api.config.patch;
  let initial: Model[] = [];
  api.config.patch = async (payload) => {
    api.config.patch = patch;
    initial = payload.providers.claude.additionalModels;
    claude.additionalModels = [after, plugin];
    publish();
    return patch(payload);
  };
  connect();
  await sync();
  assert.deepEqual(initial.slice(0, 2), [{ id: "delete", label: "旧项" }, before]);
  assert.deepEqual(claude.additionalModels.slice(0, 2), [after, plugin]);
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["before", "P", "Q"]);
});

test("生命周期 · 保存、增删路由组、还原与再次接管无需手动刷新", async (t) => {
  const { api, save, claude, connect, rpc, snapshotId } = await setup(t);
  connect();
  async function changed(action: () => Promise<unknown>, ids: string[]) {
    await afterRefresh(api, action, 1500);
    assert.deepEqual(claude.additionalModels.map(m => m.id), ids);
  }
  await changed(() => save(["A"]), ["A"]);
  const group = { groupId: "g", name: "同名", modelAlias: "route", members: [{ accountId: "acct_test", upstreamModel: "A" }] };
  await changed(() => rpc("pcc.providers.upsert_group", group), ["route", "A"]);
  await changed(() => rpc("pcc.providers.toggle_group", { name: "同名", disabled: true }), ["A"]);
  await changed(() => rpc("pcc.providers.toggle_group", { name: "同名", disabled: false }), ["route", "A"]);
  await changed(() => rpc("pcc.providers.delete_group", { groupId: "g" }), ["A"]);
  await changed(async () => {
    const result = await rpc<unknown, { status: string }>("pcc.cli.restore", { opId: "op-restore", snapshotId });
    assert.equal(result.status, "restored");
  }, []);
  await changed(async () => {
    const input = { targetId: "claude", dimensions: ["providers"] };
    const preview = await rpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", input);
    assert.ok(preview.allowed);
    const result = await rpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      ...input, opId: "op-retake", expectedFiles: preview.expectedFiles, planFingerprint: preview.planFingerprint,
    });
    assert.equal(result.status, "committed");
  }, ["A"]);
  await changed(() => rpc("pcc.providers.delete_account", { accountId: "acct_test" }), []);
});

test("旧响应 · 读取期间有新保存，禁止将过期 ID 写到 Paseo", async (t) => {
  const { api, connect, save, sync, claude, calls } = await setup(t);
  await save(["old"]);
  const get = api.config.get;
  const gate = barrier("旧读取返回");
  const reading = barrier("旧读取进入");
  api.config.get = async () => {
    api.config.get = get;
    reading.release();
    await gate.promise;
    return get();
  };
  connect();
  const first = sync();
  const settled = Promise.allSettled([first]);
  try {
    await reading.promise;
    await save(["latest"]);
    gate.release();
    await first;
    await gate.promise;
  } finally {
    reading.release();
    gate.release();
    await Promise.allSettled([reading.settled, gate.settled, settled]);
  }
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["latest"]);
  assert.doesNotMatch(JSON.stringify(calls), /"old"/);
});

test("失败 · 读取超时保留旧行，下一轮可恢复，拒绝刷新时重试且不重复写", async (t) => {
  const { runtime, sandbox, save, api, claude, calls, connect, sync } = await setup(t);
  await save(["new"]);
  const listener = sandbox.host.subscribe<unknown, { summary: string }>("pcc.events.stream", {});
  const existing = { id: "user", label: "用户" };
  claude.additionalModels = [existing];
  connect();
  const get = api.config.get;
  const gate = barrier("读取超时后释放", 1000);
  api.config.get = async () => { await gate.promise; return get(); };
  try {
    await schedulePaseoProviderRefresh(runtime.ctx, "claude", { timeoutMs: 40 });
  } finally {
    gate.release();
    await gate.settled;
  }
  await gate.promise;
  assert.deepEqual(calls, []);
  assert.deepEqual(claude.additionalModels, [existing]);
  assert.match(JSON.stringify(listener.events), /未同步/);
  api.config.get = async () => { throw new Error("DO_NOT_LOG"); };
  await sync();
  assert.deepEqual(calls, []);
  api.config.get = get;
  const patch = api.config.patch;
  api.config.patch = async () => { throw new Error("DO_NOT_LOG"); };
  await sync();
  assert.deepEqual(claude.additionalModels, [existing]);
  assert.doesNotMatch(JSON.stringify(listener.events), /DO_NOT_LOG/);
  api.config.patch = patch;
  const refresh = api.providers.refresh;
  api.providers.refresh = async () => ({ acknowledged: false });
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["user", "new"]);
  api.providers.refresh = refresh;
  await sync();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.at(-1), { providers: ["claude"] });
});

test("停用 · 宿主关闭 Claude、重新开启及插件清理均只改受管行", async (t) => {
  const { runtime, api, publish, save, connect, sync, claude } = await setup(t);
  const custom = { id: "keep", label: "用户", description: "PCC", isDefault: true };
  claude.additionalModels.push(custom);
  await save(["A"]);
  connect();
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["keep", "A"]);
  const toggle = (enabled: boolean) => afterRefresh(api, async () => {
    claude.enabled = enabled;
    publish();
  }, 1500);
  await toggle(false);
  assert.deepEqual(claude.additionalModels, [custom]);
  await toggle(true);
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["keep", "A"]);
  await runtime.dispose();
  assert.deepEqual(claude.additionalModels, [custom]);
});

test("竞态 · 配置已经写入但确认读取中断，下轮仍需恢复被覆盖的第三方模型", async (t) => {
  const { api, save, connect, sync, publish, claude } = await setup(t);
  await save(["A"]);
  const other = { id: "other", label: "其他插件" };
  const get = api.config.get;
  const patch = api.config.patch;
  api.config.patch = async input => {
    api.config.patch = patch;
    claude.additionalModels = [other];
    publish();
    const response = await patch(input);
    api.config.get = async () => { throw new Error("断连"); };
    return response;
  };
  connect();
  await sync();
  api.config.get = get;
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["other", "A"]);
});

test("已有接管 · 首次打开 PCC 即校准，轮换网关令牌后移除漂移目录", async (t) => {
  const { api, save, connect, rpc, sandbox, claude } = await setup(t);
  await save(["A"]);
  connect();
  let stream!: { unsubscribe(): void };
  await afterRefresh(api, async () => { stream = sandbox.host.subscribe("pcc.events.stream", {}); }, 1500);
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["A"]);
  await afterRefresh(api, () => rpc("pcc.runtime.rotate_token", {}), 1500);
  assert.deepEqual(claude.additionalModels, []);
  stream.unsubscribe();
});

test("快照 · Claude 加载中先等宿主就绪，异常快照不覆写旧目录", async (t) => {
  const { api, save, sync, connect, claude } = await setup(t);
  await save(["official", "A"]);
  const ready = api.providers.snapshot;
  api.providers.snapshot = async () => ({ entries: [{ provider: "claude", enabled: true, status: "loading", models: [] }] });
  Object.assign(api.providers, { waitForReady: ready });
  connect();
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["A"]);
  api.providers.snapshot = async () => ({ entries: [{ provider: "claude", enabled: true, status: "error", models: [] }] });
  await save(["B"]);
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["A"]);
  api.providers.snapshot = ready;
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["B"]);
});

test("竞态 · 最后一次读取途中已收到变更，不能用迟到的旧值覆盖", async (t) => {
  const { api, save, connect, sync, publish, claude } = await setup(t);
  await save(["A"]);
  const get = api.config.get;
  let reads = 0;
  api.config.get = async () => {
    const stale = await get();
    if (++reads === 2) {
      claude.additionalModels = [{ id: "keep", label: "用户新增" }];
      publish();
    }
    return stale;
  };
  connect();
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["keep", "A"]);
});

test("回执丢失 · 已写入的自有行仍可撤销，用户编辑的行不认领", async (t) => {
  const { api, save, connect, sync, claude } = await setup(t);
  await save(["old", "edited"]);
  const patch = api.config.patch;
  api.config.patch = async input => {
    await patch(input);
    throw new Error("回执丢失");
  };
  connect();
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["old", "edited"]);
  claude.additionalModels[1].label = "用户接管";
  api.config.patch = patch;
  await save(["new"]);
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.label), ["用户接管", "new"]);
});

test("写超时 · 迟到的写完成前不并发 patch，完成后以最新保存校准", async (t) => {
  const { api, runtime, save, connect, sync, claude } = await setup(t);
  await save(["first"]);
  const patch = api.config.patch;
  const gate = barrier("超时的旧写返回");
  let writing = false;
  let overlap = false;
  api.config.patch = async input => {
    if (writing) overlap = true;
    writing = true;
    await gate.promise;
    const response = await patch(input);
    writing = false;
    return response;
  };
  connect();
  try {
    await schedulePaseoProviderRefresh(runtime.ctx, "claude", { timeoutMs: 300 });
    assert.equal(writing, true);
    await save(["latest"]);
    const latest = sync();
    gate.release();
    await latest;
    await gate.promise;
  } finally {
    gate.release();
    await gate.settled;
  }
  assert.equal(overlap, false);
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["latest"]);
});

test("安全边界 · 失去配置订阅或宿主返回无效数组均拒绝替换", async (t) => {
  const { api, save, connect, sync, claude, calls } = await setup(t);
  await save(["new"]);
  const original = { id: "old", label: "用户已有" };
  claude.additionalModels = [original];
  const observe = api.observeEvents;
  api.observeEvents = () => { throw new Error("无订阅能力"); };
  connect();
  await sync();
  assert.deepEqual(calls, []);
  api.observeEvents = observe;
  const get = api.config.get;
  api.config.get = async () => ({ config: { providers: { claude: { enabled: true, additionalModels: null as never } } } });
  await sync();
  assert.deepEqual(calls, []);
  assert.deepEqual(claude.additionalModels, [original]);
  api.config.get = get;
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["old", "new"]);
});

test("P0.1 用户删除并恢复默认模型，顺序 [] → [U] → [U,P] 必须保留 U", async t => {
  const { api, connect, save, sync, claude, publish } = await setup(t);
  const user = { id: "U", label: "用户默认", isDefault: true };
  claude.additionalModels = [user];
  await save(["P"]);
  const patch = api.config.patch;
  const events: string[][] = [];
  api.config.patch = async input => {
    api.config.patch = patch;
    for (const rows of [[], [user]]) {
      claude.additionalModels = rows;
      events.push(rows.map(m => m.id));
      publish();
    }
    const result = await patch(input);
    events.push(result.config.providers.claude.additionalModels.map(m => m.id));
    return result;
  };
  connect();
  await sync();
  assert.deepEqual(events, [[], ["U"], ["U", "P"]]);
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["U", "P"]);
  assert.deepEqual(claude.additionalModels[0], user);
});

test("P1.1 无写入时也撤销已转移和消失行的凭据，剥离标记后不重新认领", async t => {
  const { connect, sync, save, rpc, claude, calls, publish } = await setup(t);
  await save(["X", "gone"]);
  connect();
  await sync();
  const [x, gone] = claude.additionalModels;
  const count = calls.length;
  x.metadata = { owner: "another-plugin" };
  claude.additionalModels = [x];
  publish();
  await rpc("pcc.providers.toggle_account", { accountId: "acct_test", disabled: true });
  await sync();
  assert.equal(calls.length, count);
  delete x.metadata;
  delete gone.metadata;
  claude.additionalModels = [x, gone];
  publish();
  await sync();
  assert.deepEqual(claude.additionalModels, [x, gone]);
  assert.equal(calls.length, count);
});

for (const mode of ["丢回执", "账本提交失败", "进程退出", "同内容用户行", "正常确认", "空账本有标记"] as const) {
  test(`P1.2 ${mode} · 重启只撤销已确认的行，未确认的无标记行须报告冲突`, async t => {
    const first = await setup(t);
    const file = "claude-catalog.json";
    const ledger = path.join(first.sandbox.paths.controlCenterDir(), file);
    const readLedger = () => readFile(ledger, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    await first.save(["old"]);
    let crashImage: string | undefined;
    let accepted: Model[] = [];
    let failedWrites = 0;
    const patch = first.api.config.patch;
    first.api.config.patch = async input => {
      crashImage = await readLedger();
      accepted = structuredClone(input.providers.claude.additionalModels);
      if (mode === "同内容用户行") throw new Error("拒绝写入，随后用户自行添加同内容行");
      const result = await patch(input);
      if (mode === "丢回执") throw new Error("accepted, response lost");
      if (mode === "账本提交失败") {
        first.sandbox.faults.addRule({ stage: "chmod_file", onHit: ctx => {
          if (ctx.filePath?.includes(file)) {
            failedWrites++;
            throw new Error("确认账本写入失败");
          }
        } });
      }
      return result;
    };
    first.connect();
    await first.sync();
    first.sandbox.faults.clear();
    first.api.config.patch = patch;
    assert.equal(failedWrites, Number(mode === "账本提交失败"));
    assert.deepEqual(accepted.map(m => m.id), ["old"]);
    assert.equal(first.claude.additionalModels.length, Number(mode !== "同内容用户行"));
    // 只复制崩溃点能持久化的内容给独立的新服务实例，不共享任何内存凭据。
    const image = mode === "进程退出" ? crashImage : await readLedger();
    const next = await setup(t);
    if (image && mode !== "空账本有标记") {
      await writeFile(path.join(next.sandbox.paths.controlCenterDir(), file), image);
    }
    if (mode !== "空账本有标记") delete accepted[0].metadata;
    next.claude.additionalModels = structuredClone(accepted);
    const latest = mode === "丢回执" || mode === "账本提交失败";
    if (latest) await next.save(["latest"]);
    else {
      const result = await next.rpc<unknown, { status: string }>("pcc.cli.restore",
        { opId: "op-restart", snapshotId: next.snapshotId });
      assert.equal(result.status, "restored");
    }
    const stream = next.sandbox.host.subscribe<unknown, { summary: string }>("pcc.events.stream", {});
    next.connect();
    await next.sync();
    const certain = mode === "正常确认" || mode === "空账本有标记";
    assert.deepEqual(next.claude.additionalModels.map(m => m.id), certain ? [] : latest ? ["old", "latest"] : ["old"]);
    assert.equal(stream.events.some(e => e.summary.includes("所有权冲突")), !certain);
    if (latest) {
      await next.rpc("pcc.providers.toggle_account", { accountId: "acct_test", disabled: true });
      await next.sync();
      assert.deepEqual(next.claude.additionalModels, accepted);
    }
    stream.unsubscribe();
  });
}

function barrier(label: string, ms = 2500) {
  let release!: () => void;
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`等待超时 ${label}`)), ms);
    release = () => { clearTimeout(timer); resolve(); };
  });
  const settled = Promise.allSettled([promise]);
  return { promise, release, settled };
}

for (const outcome of ["旧写拒绝", "旧写成功", "新旧均拒绝"] as const) {
  test(`P1.3 ${outcome} · 新保存必须重新读目录和宿主，只有新错误报告本轮失败`, async t => {
    const { runtime, api, save, connect, sync, sandbox, claude } = await setup(t);
    await save(["old"]);
    const stream = sandbox.host.subscribe<unknown, { summary: string }>("pcc.events.stream", {});
    const load = runtime.ctx.getClaudeCatalog!;
    let loads = 0;
    Object.assign(runtime.ctx, { getClaudeCatalog: () => { loads++; return load(); } });
    const entered = barrier("旧写进入");
    const gate = barrier("旧写返回");
    const patch = api.config.patch;
    const attempts: string[][] = [];
    const user = { id: "U", label: "等待期间新增" };
    api.config.patch = async input => {
      attempts.push(input.providers.claude.additionalModels.map(m => m.id));
      if (attempts.length === 1) {
        entered.release();
        await gate.promise;
        if (outcome === "旧写成功") {
          const result = await patch(input);
          claude.additionalModels.unshift(user);
          return result;
        }
        claude.additionalModels = [user];
        throw new Error("旧写失败");
      }
      if (outcome === "新旧均拒绝") throw new Error("新写失败");
      return patch(input);
    };
    connect();
    const first = sync();
    const settled = Promise.allSettled([first]);
    try {
      await entered.promise;
      await save(["latest"]);
      gate.release();
      await first;
      assert.deepEqual(attempts, [["old"], ["U", "latest"]]);
      assert.equal(loads, 2);
      assert.deepEqual(claude.additionalModels.map(m => m.id), outcome === "新旧均拒绝" ? ["U"] : ["U", "latest"]);
      assert.equal(stream.events.filter(e => e.summary.includes("未同步")).length, Number(outcome === "新旧均拒绝"));
    } finally {
      gate.release();
      entered.release();
      await Promise.allSettled([entered.settled, gate.settled, settled]);
      stream.unsubscribe();
    }
  });
}

for (const state of ["auth_expired", "cooldown", "invalid_target"] as const) {
  test(`P1.5 ${state} · 网关精确命中但零候选，直连与全不可用组都要隐藏`, async t => {
    const { runtime, save, rpc, sync, connect, claude } = await setup(t);
    const { getProvidersStore } = await import("../../server/modules/providers");
    const { resolveRoutingGroupPlan } = await import("../../server/modules/providers/router/gateway");
    await save(["pcc/direct"]);
    const alternate = await rpc<unknown, { ok: boolean }>("pcc.providers.upsert_account", {
      accountId: "alternate", label: "可用", protocol: "anthropic_messages",
      baseUrl: "http://127.0.0.1:18989", credentialMode: "loopback-none", models: ["direct", "route"],
    });
    assert.ok(alternate.ok);
    const group = await rpc<unknown, { ok: boolean }>("pcc.providers.upsert_group", {
      name: "组", modelAlias: "route", members: [{ accountId: "acct_test", upstreamModel: "pcc/direct" }],
    });
    assert.ok(group.ok);
    const store = getProvidersStore(runtime.ctx)!;
    const now = runtime.ctx.clock.now();
    // 写入历史状态，直接调用网关生产解析器验证每个被过滤的 ID 和原因。
    await store.mutate(section => {
      const account = section.accounts.find(a => a.accountId === "acct_test")!;
      if (state === "invalid_target") account.baseUrl += "?invalid=1";
      else if (state === "auth_expired") account.state = state;
      else account.cooldownUntil = now + 60000;
      return section;
    });
    for (const id of ["pcc/direct", "route"]) {
      const plan = resolveRoutingGroupPlan(store.getHotSection(), id, now, runtime.ctx.secrets);
      assert.equal(plan.resolvedModel, id);
      assert.equal(plan.candidates.length, 0);
      assert.equal(plan.skipped[0].reason, state);
    }
    connect();
    await sync();
    assert.deepEqual(claude.additionalModels.map(m => m.id), ["direct"]);
  });
}

async function afterRefresh(api: Awaited<ReturnType<typeof setup>>["api"], action: () => Promise<unknown>, ms = 2500) {
  const refreshed = barrier("自动刷新 Claude", ms);
  const refresh = api.providers.refresh;
  api.providers.refresh = async options => {
    const response = await refresh(options);
    refreshed.release();
    return response;
  };
  try {
    await action();
    await refreshed.promise;
  } finally {
    api.providers.refresh = refresh;
    refreshed.release();
    await refreshed.settled;
  }
}

for (const status of [401, 503]) {
  test(`P1.5 本地网关 ${status} · 自动撤回失效账号与组，换凭据或冷却到期自动恢复`, async t => {
    const { MockLlmUpstream } = await import("../providers/fixtures/mock-upstream");
    const upstream = new MockLlmUpstream();
    await upstream.start();
    t.after(() => upstream.close());
    upstream.enqueueBehavior({ mode: "http_error", httpStatus: status });
    const { api, runtime, sandbox, rpc, connect, sync, claude } = await setup(t);
    const register = async (apiKey?: string) => {
      const saved = await rpc<unknown, { ok: boolean }>("pcc.providers.upsert_account", {
        accountId: "acct_test", label: "本地桩", protocol: "openai_chat", baseUrl: upstream.baseUrl,
        ...(apiKey ? { apiKey } : { credentialMode: "loopback-none" }), models: ["direct"],
      });
      assert.ok(saved.ok);
    };
    await register();
    const group = await rpc<unknown, { ok: boolean }>("pcc.providers.upsert_group", {
      name: "路由", modelAlias: "group", members: [{ accountId: "acct_test", upstreamModel: "direct" }],
    });
    assert.ok(group.ok);
    connect();
    await sync();
    const ids = () => claude.additionalModels.map(m => m.id);
    assert.deepEqual(ids(), ["group", "direct"]);
    await afterRefresh(api, async () => {
      const port = runtime.httpServer.getActivePort();
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), 2000);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST", signal: controller.signal,
          headers: { "content-type": "application/json", authorization: `Bearer ${runtime.ctx.secrets.getGatewayToken().token}` },
          body: JSON.stringify({ model: "direct", messages: [{ role: "user", content: "fixture" }] }),
        });
        await response.arrayBuffer();
        assert.equal(response.ok, false);
      } finally {
        clearTimeout(deadline);
      }
      assert.equal(upstream.requests.length, 1);
      const { getProvidersStore } = await import("../../server/modules/providers");
      const account = getProvidersStore(runtime.ctx)!.getHotSection().accounts[0];
      assert.equal(account.state, status === 401 ? "auth_expired" : "cooldown");
    });
    assert.deepEqual(ids(), []);
    await afterRefresh(api, async () => {
      if (status === 401) await register("synthetic-catalog-test-value");
      else sandbox.clock.advanceBy(300001);
    }, 8500);
    assert.deepEqual(ids(), ["group", "direct"]);
    assert.equal(upstream.requests.length, 1);
  });
}

test("P1.6 首次读取前订阅已就绪，读取期间从关闭转开启必须重取原生快照", async t => {
  const { api, save, connect, sync, claude, publish } = await setup(t);
  const user = { id: "U", label: "用户", isDefault: true };
  claude.enabled = false;
  claude.additionalModels = [user];
  await save(["official", "legacy", "U", "pcc/EXACT"]);
  const observe = api.observeEvents;
  const get = api.config.get;
  const snapshot = api.providers.snapshot;
  let subscribed = false;
  let ready = false;
  const reads: boolean[] = [];
  let snapshots = 0;
  api.observeEvents = () => {
    const watcher = observe();
    return {
      ...watcher,
      subscribe(listener) { subscribed = true; return watcher.subscribe(listener); },
      ready: watcher.ready.then(value => { ready = true; return value; }),
    };
  };
  api.config.get = async () => {
    reads.push(ready && subscribed);
    const response = await get();
    if (reads.length === 1) {
      claude.enabled = true;
      publish();
    }
    return response;
  };
  api.providers.snapshot = async () => { snapshots++; return snapshot(); };
  connect();
  await sync();
  assert.ok(reads.length > 0 && reads.every(Boolean), "config.get 早于订阅就绪");
  assert.equal(snapshots, 1);
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["U", "pcc/EXACT"]);
  assert.deepEqual(claude.additionalModels[0], user);
});

test("P1.6 第二次读到开启，即使没收到事件也必须重新计算，不能沿用关闭快照", async t => {
  const { api, save, connect, sync, claude } = await setup(t);
  await save(["official", "pcc/EXACT"]);
  claude.enabled = false;
  const get = api.config.get;
  api.config.get = async () => {
    api.config.get = get;
    const before = await get();
    claude.enabled = true;
    return before;
  };
  connect();
  await sync();
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["pcc/EXACT"]);
});

for (const status of ["error", "loading", "reject", "missed"] as const) {
  test(`P1.6 首次快照 ${status} 后自动恢复，仅在就绪时写入，清理监听`, async t => {
    const { api, save, connect, sync, claude, calls } = await setup(t);
    await save(["official", "legacy", "pcc/EXACT"]);
    const user = { id: "U", label: "用户", isDefault: true };
    claude.additionalModels = [user];
    const snapshot = api.providers.snapshot;
    const listeners = new Set<(update: Awaited<ReturnType<typeof snapshot>>) => void>();
    Object.assign(api.providers, {
      subscribe(listener: (update: Awaited<ReturnType<typeof snapshot>>) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      waitForReady: async () => ({ entries: [] }),
    });
    let snapshots = 0;
    let recovered = false;
    api.providers.snapshot = async () => {
      snapshots++;
      if (recovered) return snapshot();
      if (status === "reject") throw new Error("initial discovery failed");
      return { entries: [{ provider: "claude", enabled: true, status: status === "loading" ? "loading" : "error", models: [] }] };
    };
    connect();
    await sync();
    assert.deepEqual(calls, []);
    assert.deepEqual(claude.additionalModels, [user]);
    await afterRefresh(api, async () => {
      recovered = true;
      if (status !== "missed") {
        const ready = await snapshot();
        for (const listener of [...listeners]) listener(ready);
      }
    });
    assert.equal(snapshots, 2);
    assert.equal(listeners.size, 0);
    assert.deepEqual(claude.additionalModels.map(m => m.id), ["U", "pcc/EXACT"]);
    assert.deepEqual(claude.additionalModels[0], user);
  });
}

// ======================= 四项限修回归测试（P0-1 / P1-1 / P1-2 / P1-6） =======================

for (const boundary of ["confirm-ledger-write", "post-confirm-read"] as const) {
  test(`P0-1 回归（${boundary}）· 回执后删除并恢复默认模型 U 必须保留 U`, async t => {
    const { api, connect, save, sync, claude, publish, sandbox, calls } = await setup(t);
    const userU = { id: "U", label: "用户默认", isDefault: true };
    claude.additionalModels = [userU];
    await save(["P"]);
    const patch = api.config.patch;
    const get = api.config.get;
    let ledgerWrites = 0;
    let injected = false;
    const injectToggle = () => {
      if (injected) return;
      injected = true;
      claude.additionalModels = claude.additionalModels.filter(m => m.id !== "U");
      publish();
      claude.additionalModels = [userU, ...claude.additionalModels];
      publish();
    };
    api.config.patch = async input => {
      api.config.patch = patch;
      claude.additionalModels = [];
      publish();
      const result = await patch(input);
      if (boundary === "post-confirm-read") {
        api.config.get = async () => {
          api.config.get = get;
          injectToggle();
          return get();
        };
      }
      return result;
    };
    if (boundary === "confirm-ledger-write") {
      sandbox.faults.addRule({
        stage: "chmod_file",
        onHit: fctx => {
          if (!fctx.filePath?.includes("claude-catalog.json")) return;
          if (++ledgerWrites === 2) injectToggle();
        },
      });
    }
    connect();
    await sync();
    assert.equal(injected, true);
    assert.deepEqual(claude.additionalModels.map(m => m.id), ["U", "P"]);
    assert.deepEqual(claude.additionalModels[0], userU);
    assert.equal(calls.filter(c => typeof c === "object" && c !== null && "providers" in c && !Array.isArray((c as { providers: unknown }).providers)).length, 1);
  });
}

for (const scenario of ["第三方接管", "消失后恢复"] as const) {
  test(`P1-1 回归（${scenario}）· 事件送达即撤销旧指纹，重载剥离后保留 X`, async t => {
    const { ClaudeCatalogSync } = await import("../../server/modules/providers/claude-catalog");
    const sandbox = await createTestSandbox();
    t.after(() => sandbox.cleanup());
    const ledgerFile = path.join(sandbox.paths.controlCenterDir(), "claude-catalog.json");
    const readLedger = async () => JSON.parse(await readFile(ledgerFile, "utf8")) as { hashes: string[]; pending: string[] };
    let catalogIds = ["X"];
    let hostRows: Model[] = [];
    let patchCount = 0;
    const listeners = new Set<{ update(message: unknown): void }>();
    const publish = () => {
      const config = { providers: { claude: { enabled: true, additionalModels: structuredClone(hostRows) } } };
      for (const listener of [...listeners]) listener.update({ type: "status", payload: { status: "daemon_config_changed", config } });
    };
    const api = {
      observeEvents: () => ({
        subscriptionId: "sub-p11",
        ready: Promise.resolve({ subscriptionId: "sub-p11" }),
        subscribe(listener: { update(message: unknown): void }) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        release: async () => { listeners.clear(); },
      }),
      config: {
        get: async () => ({ config: { providers: { claude: { enabled: true, additionalModels: structuredClone(hostRows) } } } }),
        patch: async (patch: { providers: { claude: { additionalModels: Model[] } } }) => {
          patchCount++;
          hostRows = structuredClone(patch.providers.claude.additionalModels);
          publish();
          return api.config.get();
        },
      },
      providers: {
        snapshot: async () => ({ entries: [{ provider: "claude", enabled: true, status: "ready", models: [] }] }),
        refresh: async () => ({ acknowledged: true }),
      },
    } as unknown as PaseoApi;
    const ctx = {
      paths: sandbox.paths,
      clock: sandbox.clock,
      redactor: { redactString: (s: string) => s },
      fsOptions: { writableRootGuard: sandbox.writableRootGuard, faults: sandbox.faults },
      getClaudeCatalog: async () => ({
        accounts: catalogIds.length ? [{ accountId: "a", label: "a", protocol: "anthropic_messages", models: catalogIds }] : [],
        groups: [],
        routeFor: (id: string) => (catalogIds.includes(id) ? "direct" as const : null),
      }),
      emitEvent: () => {},
    } as unknown as ConstructorParameters<typeof ClaudeCatalogSync>[0];
    const catalogSync = new ClaudeCatalogSync(ctx, () => {});
    t.after(() => catalogSync.dispose());
    const run = () => catalogSync.run(api, new AbortController().signal, 2000);
    await run();
    assert.equal(patchCount, 1);
    const xBefore = structuredClone(hostRows[0]);
    if (scenario === "第三方接管") {
      hostRows = [{ ...xBefore, metadata: { owner: "another-plugin", ticket: "t1" } }];
    } else {
      hostRows = [];
    }
    publish();
    const drainWriting = async () => {
      let pending = (catalogSync as unknown as { writing?: Promise<void> }).writing;
      while (pending) {
        await Promise.allSettled([pending]);
        const next = (catalogSync as unknown as { writing?: Promise<void> }).writing;
        pending = next === pending ? undefined : next;
      }
    };
    await drainWriting();
    assert.deepEqual((await readLedger()).hashes, [], "事件处理完成后旧指纹必须已撤销");
    const { metadata: _drop, ...unmarkedX } = xBefore;
    hostRows = [unmarkedX];
    if (scenario === "消失后恢复") publish();
    catalogIds = [];
    await run();
    assert.deepEqual(hostRows, [unmarkedX]);
    assert.equal(patchCount, 1);
  });
}

test("P1-2a 回归 · 撤销发送前被新同步取消必须保留已确认所有权", async t => {
  const first = await setup(t);
  const file = "claude-catalog.json";
  const ledger = path.join(first.sandbox.paths.controlCenterDir(), file);
  const readLedger = async () => JSON.parse(await readFile(ledger, "utf8")) as { hashes: string[]; pending: string[] };
  const userU = { id: "U", label: "用户保留", isDefault: true };
  first.claude.additionalModels = [userU];
  await first.save(["old"]);
  first.connect();
  await first.sync();
  assert.equal(first.calls.filter(c => typeof c === "object" && c !== null && "providers" in c && !Array.isArray((c as { providers: unknown }).providers)).length, 1);
  const oldModel = structuredClone(first.claude.additionalModels.find(m => m.id === "old")!);
  delete oldModel.metadata;
  first.claude.additionalModels = [userU, oldModel];
  await first.rpc("pcc.providers.toggle_account", { accountId: "acct_test", disabled: true });
  const entered = barrier("进入撤销预写");
  const aborted = barrier("新同步取消已发出");
  let prewriteHit = false;
  first.sandbox.faults.addRule({
    stage: "chmod_file",
    onHit: async fctx => {
      if (!fctx.filePath?.includes(file) || prewriteHit) return;
      prewriteHit = true;
      entered.release();
      await aborted.promise;
    },
  });
  const baseLoad = first.runtime.ctx.getClaudeCatalog!;
  let captured = false;
  let ledgerAfterCancel: { hashes: string[]; pending: string[] } | undefined;
  let patchCountAfterCancel = -1;
  let hostAfterCancel: Model[] = [];
  const countPatches = () => first.calls.filter(c => typeof c === "object" && c !== null && "providers" in c && !Array.isArray((c as { providers: unknown }).providers)).length;
  Object.assign(first.runtime.ctx, {
    getClaudeCatalog: async () => {
      if (!captured && prewriteHit) {
        captured = true;
        ledgerAfterCancel = await readLedger();
        patchCountAfterCancel = countPatches();
        hostAfterCancel = structuredClone(first.claude.additionalModels);
      }
      return baseLoad();
    },
  });
  const p1 = first.sync();
  const p1Settled = Promise.allSettled([p1]);
  let p2: Promise<void> | undefined;
  try {
    await entered.promise;
    p2 = first.sync();
    aborted.release();
    await p1;
    await p2;
  } finally {
    entered.release();
    aborted.release();
    Object.assign(first.runtime.ctx, { getClaudeCatalog: baseLoad });
    await Promise.allSettled([entered.settled, aborted.settled, p1Settled, ...(p2 ? [p2] : [])]);
  }
  assert.equal(prewriteHit, true);
  assert.equal(captured, true);
  assert.equal(patchCountAfterCancel, 1);
  assert.equal(ledgerAfterCancel?.hashes.length, 1);
  assert.deepEqual(ledgerAfterCancel?.pending, []);
  assert.deepEqual(first.claude.additionalModels, [userU]);
  const restart = await setup(t);
  await writeFile(path.join(restart.sandbox.paths.controlCenterDir(), file), JSON.stringify(ledgerAfterCancel));
  restart.claude.additionalModels = structuredClone(hostAfterCancel);
  const stream = restart.sandbox.host.subscribe<unknown, { summary: string }>("pcc.events.stream", {});
  restart.connect();
  await restart.sync();
  stream.unsubscribe();
  assert.deepEqual(restart.claude.additionalModels, [userU]);
  assert.equal(stream.events.some(e => e.summary.includes("所有权冲突")), false);
});

for (const kind of ["access_denied", "unknown_error", "handler_error", "access_denied_text"] as const) {
  test(`P1-2 回归（${kind}）· 仅明确拒绝保留所有权，普通 Error/其他错误码保持 pending 并报冲突`, async t => {
    const first = await setup(t);
    const file = "claude-catalog.json";
    const ledger = path.join(first.sandbox.paths.controlCenterDir(), file);
    const readLedger = async () => JSON.parse(await readFile(ledger, "utf8")) as { hashes: string[]; pending: string[] };
    const userU = { id: "U", label: "用户保留", isDefault: true };
    first.claude.additionalModels = [userU];
    await first.save(["old"]);
    first.connect();
    await first.sync();
    const oldModel = structuredClone(first.claude.additionalModels.find(m => m.id === "old")!);
    delete oldModel.metadata;
    first.claude.additionalModels = [userU, oldModel];
    await first.rpc("pcc.providers.toggle_account", { accountId: "acct_test", disabled: true });
    const basePatch = first.api.config.patch;
    first.api.config.patch = async () => {
      if (kind === "access_denied" || kind === "handler_error") {
        const code = kind;
        const err = new Error(`Daemon error requestType=set_daemon_config_request code=${code}`) as Error & {
          requestId: string; requestType: string; code: string; userMessage: string;
        };
        err.name = "DaemonRpcError";
        err.requestId = `req-${code}-1`;
        err.requestType = "set_daemon_config_request";
        err.code = code;
        err.userMessage = `Daemon error (${code})`;
        throw err;
      }
      throw new Error(kind === "access_denied_text" ? "Session access_denied set_daemon_config_request" : "回执丢失");
    };
    await first.sync();
    const ledgerAfter = await readLedger();
    if (kind === "access_denied") {
      assert.equal(ledgerAfter.hashes.length, 1);
      assert.deepEqual(ledgerAfter.pending, []);
    } else {
      assert.deepEqual(ledgerAfter.hashes, []);
      assert.equal(ledgerAfter.pending.length, 1);
    }
    first.api.config.patch = basePatch;
    const stream = first.sandbox.host.subscribe<unknown, { summary: string }>("pcc.events.stream", {});
    await first.sync();
    stream.unsubscribe();
    if (kind === "access_denied") {
      assert.deepEqual(first.claude.additionalModels, [userU]);
      assert.equal(stream.events.some(e => e.summary.includes("所有权冲突")), false);
    } else {
      assert.deepEqual(first.claude.additionalModels, [userU, oldModel]);
      assert.equal(stream.events.some(e => e.summary.includes("所有权冲突")), true);
    }
  });
}

test("P1-6 回归 · 500ms 补读期间保持同一 ready 监听，单次 ready 事件恢复", async t => {
  const { api, save, connect, sync, claude } = await setup(t);
  await save(["official", "legacy", "pcc/EXACT"]);
  const userU = { id: "U", label: "用户默认", isDefault: true };
  claude.additionalModels = [userU];
  const baseSnapshot = api.providers.snapshot;
  const readyListeners = new Set<(update: { entries: Array<{ provider: string; enabled: boolean; status: string; models: unknown[] }> }) => void>();
  let subscribeCalls = 0;
  let snapCount = 0;
  Object.assign(api.providers, {
    subscribe(listener: (update: { entries: Array<{ provider: string; enabled: boolean; status: string; models: unknown[] }> }) => void) {
      subscribeCalls++;
      readyListeners.add(listener);
      return () => { readyListeners.delete(listener); };
    },
    waitForReady: async () => ({ entries: [] }),
  });
  const secondEntered = barrier("第二次快照已取得旧错误");
  const releaseSecond = barrier("释放第二次快照");
  api.providers.snapshot = async () => {
    snapCount++;
    if (snapCount === 1) return { entries: [{ provider: "claude", enabled: true, status: "error", models: [] }] };
    if (snapCount === 2) {
      const stale = { entries: [{ provider: "claude", enabled: true, status: "error", models: [] }] };
      secondEntered.release();
      await releaseSecond.promise;
      return stale;
    }
    return baseSnapshot();
  };
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  const timers = new Map<number, { fn: () => void; delay: number }>();
  let nextTimerId = 1;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const id = nextTimerId++;
    const ms = typeof delay === "number" ? delay : 0;
    timers.set(id, { fn: () => fn(...args), delay: ms });
    return {
      __t: id,
      unref() { return this; },
      ref() { return this; },
      refresh() { return this; },
      [Symbol.toPrimitive]() { return id; },
    } as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout> | number) => {
    const id = typeof handle === "number" ? handle : handle && typeof handle === "object" && "__t" in handle ? Number((handle as { __t: number }).__t) : undefined;
    if (id !== undefined) timers.delete(id);
  }) as typeof clearTimeout;
  let listenersAtReady = -1;
  const refreshed = barrier("单次 ready 触发刷新");
  const baseRefresh = api.providers.refresh;
  api.providers.refresh = async options => {
    const res = await baseRefresh(options);
    refreshed.release();
    return res;
  };
  try {
    connect();
    await sync();
    assert.equal(snapCount, 1);
    assert.equal(subscribeCalls, 1);
    assert.equal(readyListeners.size, 1);
    const retryEntry = [...timers.entries()].find(([, v]) => v.delay === 500);
    assert.ok(retryEntry, "应安排一次 500ms 补读");
    timers.delete(retryEntry[0]);
    retryEntry[1].fn();
    await secondEntered.promise;
    listenersAtReady = readyListeners.size;
    const readyPayload = await baseSnapshot();
    for (const listener of [...readyListeners]) listener(readyPayload);
    releaseSecond.release();
    if (listenersAtReady === 1) await refreshed.promise;
    else await new Promise<void>(resolve => setImmediate(resolve));
  } finally {
    api.providers.refresh = baseRefresh;
    secondEntered.release();
    releaseSecond.release();
    refreshed.release();
    globalThis.setTimeout = origSet;
    globalThis.clearTimeout = origClear;
    await Promise.allSettled([secondEntered.settled, releaseSecond.settled, refreshed.settled]);
  }
  assert.equal(listenersAtReady, 1, "补读期间必须保持 ready 监听");
  assert.equal(subscribeCalls, 1, "同一发现周期必须复用同一监听");
  assert.deepEqual(claude.additionalModels.map(m => m.id), ["U", "pcc/EXACT"]);
  assert.deepEqual(claude.additionalModels[0], userU);
  assert.equal(readyListeners.size, 0);
});
