import assert from "node:assert/strict";
import test from "node:test";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { PluginClientContext, PluginPaseoApi } from "@getpaseo/plugin/client";
// 原因：引入 React 以通过轻量状态槽/效果分发器桩在 Node 单测中直接驱动真实 useTrackedSubagent；业务背景：覆盖 P1-2 ref.refresh/ref.current 经 refState 泄漏链路；影响范围：tests/agent-store.test.ts。
import React from "react";
import {
  createPersistedUsageRpcFetcher,
  createTrackedAgentStore,
  fetchAgentSnapshotFromRef,
  resolveSubagentResultCardMeta,
  resolveSubagentTaskCardMeta,
  useTrackedSubagent,
} from "../client/agent-store";
import type { SubagentSnapshotLike } from "../shared/subagents";

function makeLivePluginAgent(overrides: Partial<PluginAgentSnapshot> & { id: string }): PluginAgentSnapshot {
  return {
    ref: {
      kind: "agent",
      key: `host:${overrides.id}`,
      hostId: "host-1",
      id: overrides.id,
    },
    hostId: "host-1",
    workspace: {
      kind: "workspace",
      key: "host:ws-1",
      hostId: "host-1",
      id: "ws-1",
    },
    parentAgent: null,
    workspaceId: "ws-1",
    provider: "antigravity",
    status: "running",
    backgroundWork: { count: 0 },
    background: false,
    createdAt: "2026-11-27T10:00:00.000Z",
    updatedAt: "2026-11-27T10:02:15.000Z",
    lastActivityAt: "2026-11-27T10:02:15.000Z",
    title: "实现子任务",
    cwd: "/tmp/repo",
    model: "gemini-4-hydrogen",
    currentModeId: "auto",
    thinkingOptionId: null,
    requiresAttention: false,
    attentionReason: null,
    parentAgentId: "parent-1",
    labels: {},
    metadata: {},
    ...overrides,
  };
}

test("TrackedAgentStore stores full snapshots and notifies per-agentId subscribers cleanly", () => {
  const store = createTrackedAgentStore();
  let child1Calls = 0;
  let child2Calls = 0;

  const unsub1 = store.subscribe("child-1", () => {
    child1Calls += 1;
  });
  const unsub2 = store.subscribe("child-2", () => {
    child2Calls += 1;
  });

  const snapshot: SubagentSnapshotLike = {
    id: "child-1",
    workspaceId: "ws-1",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    effectiveThinkingOptionId: "high",
    thinkingOptionId: "medium",
    status: "running",
    createdAt: "2026-11-27T10:00:00.000Z",
    updatedAt: "2026-11-27T10:02:15.000Z",
    lastUsage: {
      contextWindowUsedTokens: 206_000,
      inputTokens: 81_000,
      cachedInputTokens: 740_000,
      cacheWriteInputTokens: 20_000,
      outputTokens: 17_600,
    },
  };

  store.upsert(snapshot);
  assert.equal(child1Calls, 1);
  assert.equal(child2Calls, 0);
  assert.equal(store.get("child-1")?.effectiveThinkingOptionId, "high");
  assert.equal(store.get("child-1")?.lastUsage?.outputTokens, 17_600);

  unsub1();
  store.remove("child-1");
  assert.equal(child1Calls, 1);
  assert.equal(store.get("child-1"), null);

  store.upsert({
    id: "child-2",
    provider: "codex",
    status: "idle",
    updatedAt: "2026-11-27T10:03:00.000Z",
  });
  assert.equal(child2Calls, 1);
  store.clear();
  assert.equal(child2Calls, 2);
  assert.equal(store.get("child-2"), null);
  unsub2();
});

test("fetchAgentSnapshotFromRef refreshes archived or cold-start snapshot and handles errors gracefully", async () => {
  const fullSnapshot: SubagentSnapshotLike = {
    id: "archived-1",
    workspaceId: "ws-1",
    provider: "claude",
    model: "claude-sonnet-4",
    effectiveThinkingOptionId: "high",
    status: "idle",
    archivedAt: "2026-11-27T10:05:00.000Z",
    updatedAt: "2026-11-27T10:05:00.000Z",
    lastUsage: {
      contextWindowUsedTokens: 48_000,
      inputTokens: 10_000,
      cachedInputTokens: 35_000,
      outputTokens: 1_200,
    },
  };

  const mockPaseo = {
    agents: {
      ref(id: string) {
        return {
          current() {
            return id === "archived-1" ? null : fullSnapshot;
          },
          async refresh() {
            if (id === "missing-1") throw new Error("not found");
            return { agent: fullSnapshot, project: null };
          },
        };
      },
    },
  } as unknown as Pick<PluginPaseoApi, "agents">;

  const loaded = await fetchAgentSnapshotFromRef("archived-1", mockPaseo);
  assert.equal(loaded?.effectiveThinkingOptionId, "high");
  assert.equal(loaded?.lastUsage?.contextWindowUsedTokens, 48_000);

  const missing = await fetchAgentSnapshotFromRef("missing-1", mockPaseo);
  assert.equal(missing, null);
});

test("resolveSubagentTaskCardMeta merges live useAgent with tracked full snapshot and omits fake zeros", () => {
  const liveAgent = makeLivePluginAgent({
    id: "child-live",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    thinkingOptionId: null,
  });
  const trackedAgent: SubagentSnapshotLike = {
    id: "child-live",
    workspaceId: "ws-1",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    effectiveThinkingOptionId: "high",
    status: "running",
    createdAt: "2026-11-27T10:00:00.000Z",
    updatedAt: "2026-11-27T10:02:15.000Z",
    lastUsage: {
      contextWindowUsedTokens: 206_000,
      inputTokens: 81_000,
      cachedInputTokens: 740_000,
      cacheWriteInputTokens: 20_000,
      outputTokens: 17_600,
    },
  };

  const meta = resolveSubagentTaskCardMeta({
    data: {
      childAgentId: "child-live",
      title: "初始标题",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      createdAt: "2026-11-27T10:00:00.000Z",
    },
    liveAgent,
    trackedAgent,
    nowMs: Date.parse("2026-11-27T10:02:15.000Z"),
  });

  assert.equal(meta.modelText, "antigravity/gemini-4-hydrogen");
  assert.equal(meta.thinkingOption, "high");
  assert.equal(meta.elapsedLabel, "2m15s");
  assert.equal(meta.tokenSummaryText, "ctx 206k · 入 841k · 出 17.6k · 缓存 88%");
  assert.equal(meta.isArchivedOrMissing, false);

  // 初始全 0 占位不展示假 0。
  const zeroUsageMeta = resolveSubagentTaskCardMeta({
    data: {
      childAgentId: "child-zero",
      title: "刚启动",
      provider: "codex",
      model: "gpt-5",
      createdAt: "2026-11-27T10:00:00.000Z",
    },
    liveAgent: null,
    trackedAgent: {
      id: "child-zero",
      provider: "codex",
      model: "gpt-5",
      status: "initializing",
      createdAt: "2026-11-27T10:00:00.000Z",
      updatedAt: "2026-11-27T10:00:01.000Z",
      lastUsage: {
        contextWindowUsedTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
      },
    },
    nowMs: Date.parse("2026-11-27T10:00:01.000Z"),
  });
  assert.equal(zeroUsageMeta.tokenSummaryText, "");
  assert.equal(zeroUsageMeta.isArchivedOrMissing, false);
});

test("resolveSubagentResultCardMeta prefers persisted fields and falls back to trackedAgent for legacy cards", () => {
  // 新卡片：优先使用落盘 thinkingOption 与 token 明细，不被 trackedAgent 覆盖。
  const newCardMeta = resolveSubagentResultCardMeta({
    data: {
      childAgentId: "child-1",
      title: "[rd] 完成重构",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      thinkingOption: "high",
      status: "completed",
      summary: "完成重构",
      usedTokens: 206_000,
      inputTokens: 81_000,
      cachedInputTokens: 740_000,
      cacheWriteInputTokens: 20_000,
      outputTokens: 17_600,
      durationMs: 135_000,
      finishedAt: "2026-11-27T10:02:15.000Z",
    },
    liveAgent: null,
    trackedAgent: {
      id: "child-1",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      effectiveThinkingOptionId: "low",
      status: "idle",
      updatedAt: "2026-11-27T10:03:00.000Z",
      lastUsage: {
        contextWindowUsedTokens: 10_000,
        inputTokens: 5_000,
        outputTokens: 100,
      },
    },
  });

  assert.equal(newCardMeta.thinkingOption, "high");
  assert.equal(newCardMeta.elapsedLabel, "2m15s");
  assert.equal(newCardMeta.tokenSummaryText, "ctx 206k · 入 841k · 出 17.6k · 缓存 88%");

  // 旧卡片缺失 thinkingOption 与分项 token 时，自动回退读取 trackedAgent。
  const legacyCardMeta = resolveSubagentResultCardMeta({
    data: {
      childAgentId: "child-legacy",
      title: "历史卡片",
      provider: "codex",
      model: "gpt-5",
      status: "completed",
      summary: "历史已完成",
      usedTokens: 50_000,
      durationMs: 45_000,
      finishedAt: "2026-11-27T09:00:45.000Z",
    },
    liveAgent: null,
    trackedAgent: {
      id: "child-legacy",
      workspaceId: "ws-legacy",
      provider: "codex",
      model: "gpt-5",
      effectiveThinkingOptionId: "xhigh",
      status: "idle",
      updatedAt: "2026-11-27T09:00:45.000Z",
      lastUsage: {
        contextWindowUsedTokens: 60_000,
        inputTokens: 45_000,
        cachedInputTokens: 36_000,
        outputTokens: 2_100,
      },
    },
  });

  assert.equal(legacyCardMeta.thinkingOption, "xhigh");
  assert.equal(legacyCardMeta.workspaceId, "ws-legacy");
  assert.equal(legacyCardMeta.tokenSummaryText, "ctx 50k · 入 45k · 出 2.1k · 缓存 80%");
});

test("归档 remove 后保留 lastKnownUsage 且派发卡仍展示 Token 明细与已归档状态，并支持多轮合并与 LRU 裁剪", () => {
  // 原因：设置上限为 2 验证有界 LRU 裁剪与归档保留语义；业务背景：修复归档当下顶部派发卡 Token 空白；影响范围：createTrackedAgentStore 与 resolveSubagentTaskCardMeta。
  const store = createTrackedAgentStore({ maxLastKnownUsageEntries: 2 });

  store.upsert({
    id: "child-arch",
    workspaceId: "ws-1",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    effectiveThinkingOptionId: "medium",
    status: "idle",
    createdAt: "2026-11-30T06:18:18.611Z",
    updatedAt: "2026-11-30T06:22:59.489Z",
    lastUsage: {
      contextWindowUsedTokens: 131_000,
      inputTokens: 120_000,
      cachedInputTokens: 625_000,
      cacheWriteInputTokens: 10_000,
      outputTokens: 19_500,
    },
  });

  // 原因：模拟流式更新仅推 ctx 时保留上轮 I/O，以及空/全 0 lastUsage 绝不抹掉已有有效缓存；业务背景：保护多轮更新语义；影响范围：upsert。
  store.upsert({
    id: "child-arch",
    workspaceId: "ws-1",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    status: "running",
    createdAt: "2026-11-30T06:18:18.611Z",
    updatedAt: "2026-11-30T06:22:59.489Z",
    lastUsage: { contextWindowUsedTokens: 140_000 },
  });
  assert.equal(store.getLastKnownUsage("child-arch")?.contextWindowUsedTokens, 140_000);
  assert.equal(store.getLastKnownUsage("child-arch")?.outputTokens, 19_500);

  store.upsert({
    id: "child-arch",
    workspaceId: "ws-1",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    status: "idle",
    createdAt: "2026-11-30T06:18:18.611Z",
    updatedAt: "2026-11-30T06:22:59.489Z",
    lastUsage: {},
  });
  assert.equal(store.getLastKnownUsage("child-arch")?.contextWindowUsedTokens, 140_000);

  // 原因：子 Agent 归档触发 remove 后活跃快照清空，但 lastKnownUsage 完好保留；业务背景：归档后状态切为已结束/已归档且 Token 不空白；影响范围：remove。
  store.remove("child-arch");
  assert.equal(store.get("child-arch"), null);
  const retained = store.getLastKnownUsage("child-arch");
  assert.ok(retained);

  const archivedMeta = resolveSubagentTaskCardMeta({
    data: {
      childAgentId: "child-arch",
      title: "[easy] 排查差异",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      thinkingOption: "medium",
      createdAt: "2026-11-30T06:18:18.611Z",
    },
    liveAgent: null,
    trackedAgent: {
      id: "child-arch",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      status: "idle",
      archivedAt: "2026-11-30T06:22:59.489Z",
      createdAt: "2026-11-30T06:18:18.611Z",
      updatedAt: "2026-11-30T06:22:59.489Z",
    },
    lastKnownUsage: retained,
  });
  assert.equal(archivedMeta.isArchivedOrMissing, true);
  assert.equal(archivedMeta.statusMeta.label, "已结束/已归档");
  assert.equal(archivedMeta.elapsedLabel, "4m40s");
  assert.equal(archivedMeta.tokenSummaryText, "ctx 140k · 入 755k · 出 19.5k · 缓存 83%");

  // 原因：验证超过上限 2 条后按 LRU 淘汰最久未写入条目；业务背景：控制内存有界；影响范围：lastKnownUsageByAgentId。
  store.recordUsage("child-b", { contextWindowUsedTokens: 10_000 });
  store.recordUsage("child-c", { contextWindowUsedTokens: 20_000 });
  assert.equal(store.getLastKnownUsage("child-arch"), null);
  assert.equal(store.getLastKnownUsage("child-b")?.contextWindowUsedTokens, 10_000);
  assert.equal(store.getLastKnownUsage("child-c")?.contextWindowUsedTokens, 20_000);
});

test("recordUsage 完成卡回填即时触发订阅更新、去重同值，且活跃实时 lastUsage 优先于旧缓存", () => {
  const store = createTrackedAgentStore();
  let notifyCount = 0;
  const unsub = store.subscribe("child-old", () => {
    notifyCount += 1;
  });

  // 原因：模拟 SubagentResultCard 挂载时调用 recordUsage 回填历史 Token；业务背景：老会话同时间线即刻补全派发卡 Token；影响范围：recordUsage。
  const changed1 = store.recordUsage("child-old", {
    contextWindowUsedTokens: 131_000,
    inputTokens: 120_000,
    cachedInputTokens: 625_000,
    cacheWriteInputTokens: 10_000,
    outputTokens: 19_500,
  });
  assert.equal(changed1, true);
  assert.equal(notifyCount, 1);

  // 原因：重复写入相同用量不触发多余重渲染；业务背景：避免 React useEffect 无效刷新；影响范围：recordUsage。
  const changed2 = store.recordUsage("child-old", {
    contextWindowUsedTokens: 131_000,
    inputTokens: 120_000,
    cachedInputTokens: 625_000,
    cacheWriteInputTokens: 10_000,
    outputTokens: 19_500,
  });
  assert.equal(changed2, false);
  assert.equal(notifyCount, 1);
  unsub();

  // 原因：当子 Agent 仍在活跃运行中且具备实时 lastUsage 时，必须优先采用实时用量而非旧缓存；业务背景：保障运行中实时刷新；影响范围：resolveSubagentTaskCardMeta。
  const activeMeta = resolveSubagentTaskCardMeta({
    data: {
      childAgentId: "child-old",
      title: "运行中任务",
      provider: "codex",
      model: "gpt-5",
      createdAt: "2026-11-30T06:00:00.000Z",
    },
    liveAgent: null,
    trackedAgent: {
      id: "child-old",
      provider: "codex",
      model: "gpt-5",
      status: "running",
      createdAt: "2026-11-30T06:00:00.000Z",
      updatedAt: "2026-11-30T06:01:00.000Z",
      lastUsage: {
        contextWindowUsedTokens: 250_000,
        inputTokens: 200_000,
        cachedInputTokens: 100_000,
        outputTokens: 5_000,
      },
    },
    lastKnownUsage: {
      contextWindowUsedTokens: 10_000,
      inputTokens: 5_000,
      outputTokens: 100,
    },
    nowMs: Date.parse("2026-11-30T06:01:00.000Z"),
  });
  assert.equal(activeMeta.isArchivedOrMissing, false);
  assert.equal(activeMeta.tokenSummaryText, "ctx 250k · 入 200k · 出 5k · 缓存 50%");
});

test("fetchPersistedUsageOnce 与 createPersistedUsageRpcFetcher 支持回填、并发去重与异常静默降级不重试风暴", async () => {
  const store = createTrackedAgentStore();
  let hitNotifyCount = 0;
  const unsubHit = store.subscribe("child-rpc-hit", () => {
    hitNotifyCount += 1;
  });

  let hitCalls = 0;
  let missCalls = 0;
  let errCalls = 0;
  const mockRpc = (async (_contract: unknown, input: { childAgentId: string }) => {
    if (input.childAgentId === "child-rpc-hit") {
      hitCalls += 1;
      await Promise.resolve();
      return {
        ok: true,
        code: "OK",
        childAgentId: input.childAgentId,
        lastUsage: {
          contextWindowUsedTokens: 96_000,
          inputTokens: 50_000,
          cachedInputTokens: 40_000,
          outputTokens: 2_500,
        },
      };
    }
    if (input.childAgentId === "child-rpc-miss") {
      missCalls += 1;
      return {
        ok: true,
        code: "OK",
        childAgentId: input.childAgentId,
        lastUsage: null,
      };
    }
    errCalls += 1;
    throw new Error("rpc transport down");
  }) as unknown as PluginClientContext["rpc"];

  const fetcher = createPersistedUsageRpcFetcher(mockRpc);

  // 原因：并发对同一 childAgentId 触发两次兜底查询，应合并为 1 次 RPC 并通知订阅者；业务背景：跨刷新/虚拟列表防重；影响范围：fetchPersistedUsageOnce。
  const [res1, res2] = await Promise.all([
    store.fetchPersistedUsageOnce("child-rpc-hit", fetcher),
    store.fetchPersistedUsageOnce("child-rpc-hit", fetcher),
  ]);
  assert.equal(hitCalls, 1);
  assert.equal(res1?.contextWindowUsedTokens, 96_000);
  assert.equal(res2?.outputTokens, 2_500);
  assert.equal(hitNotifyCount, 1);
  // 原因：已命中缓存后再次调用直接读内存，不再触发 RPC；业务背景：零冗余请求；影响范围：fetchPersistedUsageOnce。
  const res3 = await store.fetchPersistedUsageOnce("child-rpc-hit", fetcher);
  assert.equal(hitCalls, 1);
  assert.equal(res3?.inputTokens, 50_000);
  unsubHit();

  // 原因：未命中返回 null 后按 agentId 去重不再重试风暴；业务背景：防止历史无数据条目反复查盘；影响范围：fetchPersistedUsageOnce。
  assert.equal(await store.fetchPersistedUsageOnce("child-rpc-miss", fetcher), null);
  assert.equal(await store.fetchPersistedUsageOnce("child-rpc-miss", fetcher), null);
  assert.equal(missCalls, 1);

  // 原因：RPC 抛错时静默降级返回 null 且不重试风暴；业务背景：容错降级；影响范围：fetchPersistedUsageOnce。
  assert.equal(await store.fetchPersistedUsageOnce("child-rpc-err", fetcher), null);
  assert.equal(await store.fetchPersistedUsageOnce("child-rpc-err", fetcher), null);
  assert.equal(errCalls, 1);
});

test("P1-2 回归：历史旧完成卡、迟到 RPC 回包与过期 ref 快照均不得覆盖较新实时或更新完成卡 Token", async () => {
  const store = createTrackedAgentStore();

  // 原因：复现顺序 A1——先实时 upsert 较新完整用量，再挂载旧完成卡并执行 remove，派发卡展示不得倒退；业务背景：修复虚拟列表重挂旧完成卡覆盖实时用量；影响范围：TrackedAgentStore 与 resolveSubagentTaskCardMeta。
  store.upsert({
    id: "child-order-a1",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-5",
    status: "idle",
    createdAt: "2026-11-30T06:00:00.000Z",
    updatedAt: "2026-11-30T06:05:00.000Z",
    lastUsage: { inputTokens: 1_000, outputTokens: 750 },
  });
  const overwrittenLive = store.recordUsage(
    "child-order-a1",
    { outputTokens: 25 },
    { source: "result-card", finishedAt: "2026-11-30T06:01:00.000Z" },
  );
  assert.equal(overwrittenLive, false);
  store.remove("child-order-a1");
  const metaA1 = resolveSubagentTaskCardMeta({
    data: {
      childAgentId: "child-order-a1",
      title: "[fe] 顺序A1",
      provider: "codex",
      model: "gpt-5",
      createdAt: "2026-11-30T06:00:00.000Z",
    },
    liveAgent: null,
    trackedAgent: null,
    lastKnownUsage: store.getLastKnownUsage("child-order-a1"),
  });
  assert.match(metaA1.tokenSummaryText, /入 1k/);
  assert.match(metaA1.tokenSummaryText, /出 750/);

  // 原因：复现顺序 A2——先挂载较新完成卡（入 1000 / 出 750），再挂载更早 finishedAt 的旧完成卡（仅出 25），remove 后展示仍保留较新完整用量；业务背景：多回合完成卡乱序挂载按 finishedAt 排序；影响范围：recordUsage。
  assert.equal(
    store.recordUsage(
      "child-order-a2",
      { inputTokens: 1_000, outputTokens: 750 },
      { source: "result-card", finishedAt: "2026-11-30T06:05:00.000Z" },
    ),
    true,
  );
  assert.equal(
    store.recordUsage(
      "child-order-a2",
      { outputTokens: 25 },
      { source: "result-card", finishedAt: "2026-11-30T06:01:00.000Z" },
    ),
    false,
  );
  // 原因：验证缺失/非法 finishedAt（记 0）同样不能覆盖已有较新完成卡；业务背景：兼容历史异常时间字段；影响范围：recordUsage。
  assert.equal(
    store.recordUsage(
      "child-order-a2",
      { outputTokens: 10 },
      { source: "result-card", finishedAt: "not-a-date" },
    ),
    false,
  );
  store.remove("child-order-a2");
  const metaA2 = resolveSubagentTaskCardMeta({
    data: {
      childAgentId: "child-order-a2",
      title: "[fe] 顺序A2",
      provider: "codex",
      model: "gpt-5",
      createdAt: "2026-11-30T06:00:00.000Z",
    },
    liveAgent: null,
    trackedAgent: null,
    lastKnownUsage: store.getLastKnownUsage("child-order-a2"),
  });
  assert.match(metaA2.tokenSummaryText, /入 1k/);
  assert.match(metaA2.tokenSummaryText, /出 750/);

  // 原因：复现顺序 B——空缓存发起延迟 RPC（返回入 100 / 出 25），期间实时 upsert（入 1000 / 出 750），RPC 迟到 resolve 后执行 remove，派发卡仍展示入 1000 / 出 750；业务背景：阻断迟到 RPC 覆盖实时用量；影响范围：fetchPersistedUsageOnce。
  let resolveSlowRpc!: (usage: { inputTokens: number; outputTokens: number }) => void;
  const slowFetcher = () =>
    new Promise<{ inputTokens: number; outputTokens: number }>((resolve) => {
      resolveSlowRpc = resolve;
    });
  const rpcPromise = store.fetchPersistedUsageOnce("child-order-b", slowFetcher);
  store.upsert({
    id: "child-order-b",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-5",
    status: "running",
    createdAt: "2026-11-30T06:00:00.000Z",
    updatedAt: "2026-11-30T06:03:00.000Z",
    lastUsage: { inputTokens: 1_000, outputTokens: 750 },
  });
  resolveSlowRpc({ inputTokens: 100, outputTokens: 25 });
  const rpcResult = await rpcPromise;
  assert.deepEqual(rpcResult, { inputTokens: 1_000, outputTokens: 750 });
  store.remove("child-order-b");
  const metaB = resolveSubagentTaskCardMeta({
    data: {
      childAgentId: "child-order-b",
      title: "[fe] 顺序B",
      provider: "codex",
      model: "gpt-5",
      createdAt: "2026-11-30T06:00:00.000Z",
    },
    liveAgent: null,
    trackedAgent: null,
    lastKnownUsage: store.getLastKnownUsage("child-order-b"),
  });
  assert.match(metaB.tokenSummaryText, /入 1k/);
  assert.match(metaB.tokenSummaryText, /出 750/);

  // 原因：验证异步 ref.refresh 带 expectedVersion 返回时，若期间已有新实时写入则拒绝覆写；业务背景：防止迟到 refresh 快照倒退用量；影响范围：recordUsage(source=ref)。
  const versionBeforeRef = store.getUsageVersion("child-ref-race");
  store.upsert({
    id: "child-ref-race",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-5",
    status: "running",
    createdAt: "2026-11-30T06:00:00.000Z",
    updatedAt: "2026-11-30T06:02:00.000Z",
    lastUsage: { inputTokens: 1_000, outputTokens: 750 },
  });
  assert.equal(
    store.recordUsage(
      "child-ref-race",
      { inputTokens: 100, outputTokens: 25 },
      { source: "ref", expectedVersion: versionBeforeRef },
    ),
    false,
  );
  assert.deepEqual(store.getLastKnownUsage("child-ref-race"), {
    inputTokens: 1_000,
    outputTokens: 750,
  });
});

test("P1-3 回归：流式仅更新 ctx 时，活跃派发卡保留已有 I/O 明细并展示最新 ctx", () => {
  const store = createTrackedAgentStore();
  // 原因：先 upsert 完整入/出用量，再 upsert 仅含 contextWindowUsedTokens 的活跃流式快照；业务背景：复现 P1-3 活跃派发卡丢 I/O 明细问题；影响范围：resolveSubagentTaskCardMeta。
  store.upsert({
    id: "child-ctx-only",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-5",
    status: "running",
    createdAt: "2026-11-30T06:00:00.000Z",
    updatedAt: "2026-11-30T06:01:00.000Z",
    lastUsage: { inputTokens: 1_000, outputTokens: 750 },
  });
  store.upsert({
    id: "child-ctx-only",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-5",
    status: "running",
    createdAt: "2026-11-30T06:00:00.000Z",
    updatedAt: "2026-11-30T06:02:00.000Z",
    lastUsage: { contextWindowUsedTokens: 2_500 },
  });

  const activeMeta = resolveSubagentTaskCardMeta({
    data: {
      childAgentId: "child-ctx-only",
      title: "[fe] 流式 ctx 更新",
      provider: "codex",
      model: "gpt-5",
      createdAt: "2026-11-30T06:00:00.000Z",
    },
    liveAgent: null,
    trackedAgent: store.get("child-ctx-only"),
    lastKnownUsage: store.getLastKnownUsage("child-ctx-only"),
    nowMs: Date.parse("2026-11-30T06:02:00.000Z"),
  });

  assert.equal(activeMeta.isArchivedOrMissing, false);
  assert.match(activeMeta.tokenSummaryText, /ctx 2\.5k/);
  assert.match(activeMeta.tokenSummaryText, /入 1k/);
  assert.match(activeMeta.tokenSummaryText, /出 750/);
  assert.equal(activeMeta.tokenSummaryText, "ctx 2.5k · 入 1k · 出 750");
});

// 原因：构建轻量 React 19 Hook 调度桩（支持 useState 状态槽、useEffect 依赖比对与异步重渲染），不引入外部测试库即可驱动真实 useTrackedSubagent；业务背景：精确复现 P1-2 refState 绕过缓存保护链路；影响范围：tests/agent-store.test.ts。
function mountHookForTest<T>(renderFn: () => T): {
  readonly current: () => T;
  readonly rerender: () => T;
  readonly unmount: () => void;
} {
  type EffectSlot = {
    deps?: readonly unknown[];
    cleanup?: () => void;
  };
  const reactInternals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

  const states: unknown[] = [];
  const effects: EffectSlot[] = [];
  let cursor = 0;
  let lastResult!: T;
  let isRendering = false;
  let needsRerender = false;
  let unmounted = false;

  function areDepsEqual(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
    if (!prev || !next || prev.length !== next.length) return false;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return false;
    }
    return true;
  }

  function render(): T {
    if (unmounted) return lastResult;
    if (isRendering) {
      needsRerender = true;
      return lastResult;
    }
    isRendering = true;
    try {
      do {
        needsRerender = false;
        cursor = 0;
        const pendingEffects: Array<{ slotIndex: number; create: () => void | (() => void) }> = [];
        const dispatcher = {
          useState<S>(initialState: S | (() => S)): [S, (next: S | ((prev: S) => S)) => void] {
            const slotIndex = cursor;
            cursor += 1;
            if (slotIndex >= states.length) {
              states[slotIndex] =
                typeof initialState === "function"
                  ? (initialState as () => S)()
                  : initialState;
            }
            const setState = (next: S | ((prev: S) => S)) => {
              if (unmounted) return;
              const prevValue = states[slotIndex] as S;
              const nextValue =
                typeof next === "function" ? (next as (prev: S) => S)(prevValue) : next;
              if (Object.is(prevValue, nextValue)) return;
              states[slotIndex] = nextValue;
              if (isRendering) {
                needsRerender = true;
              } else {
                render();
              }
            };
            return [states[slotIndex] as S, setState];
          },
          useEffect(create: () => void | (() => void), deps?: readonly unknown[]): void {
            const slotIndex = cursor;
            cursor += 1;
            const prevSlot = effects[slotIndex];
            if (!prevSlot || !areDepsEqual(prevSlot.deps, deps)) {
              effects[slotIndex] = { deps, cleanup: prevSlot?.cleanup };
              pendingEffects.push({ slotIndex, create });
            }
          },
        };

        const prevDispatcher = reactInternals.H;
        reactInternals.H = dispatcher;
        try {
          lastResult = renderFn();
        } finally {
          reactInternals.H = prevDispatcher;
        }

        for (const pending of pendingEffects) {
          const slot = effects[pending.slotIndex];
          slot?.cleanup?.();
          const cleanup = pending.create();
          if (slot) {
            slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
          }
        }
      } while (needsRerender && !unmounted);
      return lastResult;
    } finally {
      isRendering = false;
    }
  }

  render();

  return {
    current: () => lastResult,
    rerender: () => render(),
    unmount: () => {
      if (unmounted) return;
      unmounted = true;
      for (const slot of effects) {
        slot?.cleanup?.();
      }
    },
  };
}

test("P1-2 边界 1 回归：真实 useTrackedSubagent 链路下，延迟 ref.refresh 与 ref.current 旧快照均不得覆盖已有实时 Token", async () => {
  const store = createTrackedAgentStore();
  const childId = "child-hook-ref-race";
  let resolveRefresh!: (result: { agent: SubagentSnapshotLike | null; project: null }) => void;
  let refreshCalls = 0;

  // 原因：构造延迟 resolve 的 ref.refresh() 桩模拟归档后异步返回已归档旧快照；业务背景：严格复现实时 upsert -> remove -> 延迟 ref.refresh 覆盖派发卡漏洞；影响范围：useTrackedSubagent 与 resolveSubagentTaskCardMeta。
  const mockPaseo = {
    agents: {
      ref(_id: string) {
        return {
          current() {
            return null;
          },
          refresh() {
            refreshCalls += 1;
            return new Promise<{ agent: SubagentSnapshotLike | null; project: null }>((resolve) => {
              resolveRefresh = resolve;
            });
          },
          subscribe() {
            return () => {};
          },
        };
      },
    },
  } as unknown as Pick<PluginPaseoApi, "agents">;

  const cardData = {
    childAgentId: childId,
    title: "[fe] ref 边界回归",
    provider: "codex",
    model: "gpt-5",
    createdAt: "2026-11-30T06:00:00.000Z",
  };

  // 原因：先以实时 upsert 写入较新用量（入 1000、出 750，version = 1），再挂载真实 useTrackedSubagent；业务背景：对齐生产主线程活跃态转归档路径；影响范围：useTrackedSubagent。
  store.upsert({
    id: childId,
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-5",
    status: "running",
    createdAt: "2026-11-30T06:00:00.000Z",
    updatedAt: "2026-11-30T06:05:00.000Z",
    lastUsage: { inputTokens: 1_000, outputTokens: 750 },
  });

  const hook = mountHookForTest(() => useTrackedSubagent(childId, mockPaseo, store));
  try {
    // 原因：归档 remove 触发 handleStoreChange 并发起延迟 ref.refresh()；业务背景：验证归档瞬间与 refresh 回来前卡片保持入 1k · 出 750；影响范围：useTrackedSubagent。
    store.remove(childId);
    assert.equal(refreshCalls, 1);

    const metaAfterRemove = resolveSubagentTaskCardMeta({
      data: cardData,
      liveAgent: null,
      trackedAgent: hook.current(),
      lastKnownUsage: store.getLastKnownUsage(childId),
    });
    assert.equal(metaAfterRemove.isArchivedOrMissing, true);
    assert.equal(metaAfterRemove.tokenSummaryText, "入 1k · 出 750");

    // 原因：延迟 ref.refresh() 返回带旧 lastUsage（入 100、出 25）的已归档快照，期间 usageVersion 未变化；业务背景：验证 refState.snapshot 剥离旧 lastUsage 不得倒退派发卡；影响范围：useTrackedSubagent。
    resolveRefresh({
      agent: {
        id: childId,
        workspaceId: "ws-1",
        provider: "codex",
        model: "gpt-5",
        status: "idle",
        archivedAt: "2026-11-30T06:05:30.000Z",
        createdAt: "2026-11-30T06:00:00.000Z",
        updatedAt: "2026-11-30T06:05:30.000Z",
        lastUsage: { inputTokens: 100, outputTokens: 25 },
      },
      project: null,
    });
    await Promise.resolve();
    await Promise.resolve();

    const snapshotAfterRefresh = hook.current();
    assert.equal(snapshotAfterRefresh?.archivedAt, "2026-11-30T06:05:30.000Z");
    assert.equal(snapshotAfterRefresh?.lastUsage, null);
    assert.deepEqual(store.getLastKnownUsage(childId), {
      inputTokens: 1_000,
      outputTokens: 750,
    });

    const metaAfterRefresh = resolveSubagentTaskCardMeta({
      data: cardData,
      liveAgent: null,
      trackedAgent: snapshotAfterRefresh,
      lastKnownUsage: store.getLastKnownUsage(childId),
    });
    assert.equal(metaAfterRefresh.isArchivedOrMissing, true);
    assert.match(metaAfterRefresh.tokenSummaryText, /入 1k/);
    assert.match(metaAfterRefresh.tokenSummaryText, /出 750/);
    assert.doesNotMatch(metaAfterRefresh.tokenSummaryText, /入 100/);
    assert.doesNotMatch(metaAfterRefresh.tokenSummaryText, /出 25/);
  } finally {
    hook.unmount();
  }

  // 原因：补充验证 handle.current() 返回旧 lastUsage 且 store 已有缓存时同样剥离 refState.snapshot.lastUsage；业务背景：消除 handle.current() 同步路径泄漏漏洞；影响范围：useTrackedSubagent。
  const childCurrentId = "child-hook-current-stale";
  store.recordUsage(
    childCurrentId,
    { inputTokens: 1_000, outputTokens: 750 },
    { source: "result-card", finishedAt: 200 },
  );
  const mockPaseoWithCurrent = {
    agents: {
      ref(_id: string) {
        return {
          current() {
            return {
              id: childCurrentId,
              workspaceId: "ws-1",
              provider: "codex",
              model: "gpt-5",
              status: "idle",
              archivedAt: "2026-11-30T06:05:30.000Z",
              createdAt: "2026-11-30T06:00:00.000Z",
              updatedAt: "2026-11-30T06:05:30.000Z",
              lastUsage: { inputTokens: 100, outputTokens: 25 },
            };
          },
          async refresh() {
            return { agent: null, project: null };
          },
          subscribe() {
            return () => {};
          },
        };
      },
    },
  } as unknown as Pick<PluginPaseoApi, "agents">;

  const currentHook = mountHookForTest(() =>
    useTrackedSubagent(childCurrentId, mockPaseoWithCurrent, store),
  );
  try {
    const snap = currentHook.current();
    assert.equal(snap?.lastUsage, null);
    const metaCurrent = resolveSubagentTaskCardMeta({
      data: { ...cardData, childAgentId: childCurrentId },
      liveAgent: null,
      trackedAgent: snap,
      lastKnownUsage: store.getLastKnownUsage(childCurrentId),
    });
    assert.equal(metaCurrent.tokenSummaryText, "入 1k · 出 750");
  } finally {
    currentHook.unmount();
  }
});

test("P1-2 边界 2 回归：result-card -> ref -> 旧 result-card 顺序下不得降级来源或被旧完成卡覆盖", () => {
  const store = createTrackedAgentStore();
  const childId = "child-result-ref-old-result";

  // 原因：依次写入较新完成卡（finishedAt=200）、同值 ref 回填与更早完成卡（finishedAt=100）；业务背景：复现 ref 回填改写 prev.source 后旧完成卡绕过 finishedAt 校验的漏洞；影响范围：createTrackedAgentStore 与 resolveSubagentTaskCardMeta。
  assert.equal(
    store.recordUsage(
      childId,
      { inputTokens: 1_000, outputTokens: 750 },
      { source: "result-card", finishedAt: 200 },
    ),
    true,
  );
  assert.equal(
    store.recordUsage(
      childId,
      { inputTokens: 1_000, outputTokens: 750 },
      { source: "ref" },
    ),
    false,
  );
  assert.equal(
    store.recordUsage(
      childId,
      { outputTokens: 25 },
      { source: "result-card", finishedAt: 100 },
    ),
    false,
  );

  // 原因：校验缓存与派发卡解析结果均完整保留 1000/750 而非倒退为仅 outputTokens=25；业务背景：锁定完成卡时间单调性与 ref 兜底边界；影响范围：TrackedAgentStore 与 resolveSubagentTaskCardMeta。
  assert.deepEqual(store.getLastKnownUsage(childId), {
    inputTokens: 1_000,
    outputTokens: 750,
  });
  const meta = resolveSubagentTaskCardMeta({
    data: {
      childAgentId: childId,
      title: "[fe] result-card -> ref -> old result-card",
      provider: "codex",
      model: "gpt-5",
      createdAt: "2026-11-30T06:00:00.000Z",
    },
    liveAgent: null,
    trackedAgent: null,
    lastKnownUsage: store.getLastKnownUsage(childId),
  });
  assert.equal(meta.tokenSummaryText, "入 1k · 出 750");
});
