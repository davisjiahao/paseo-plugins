import assert from "node:assert/strict";
// 原因：引入 node:module 以在隔离单测中拦截原生 UI 依赖并直接验证 index.client.tsx 的 applyAgentSnapshot 入口；业务背景：定向复核组合边界端到端回归；影响范围：tests/agent-store.test.ts。
import Module from "node:module";
import test from "node:test";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { PluginClientContext, PluginPaseoApi } from "@getpaseo/plugin/client";
// 原因：引入 React 以通过轻量状态槽/效果分发器桩在 Node 单测中直接驱动真实 useTrackedSubagent；业务背景：覆盖 P1-2 ref.refresh/ref.current 经 refState 泄漏链路；影响范围：tests/agent-store.test.ts。
import React from "react";
import {
  clearTrackedAgents,
  createPersistedUsageRpcFetcher,
  createTrackedAgentStore,
  fetchAgentSnapshotFromRef,
  getTrackedAgent,
  getTrackedAgentLastKnownUsage,
  getTrackedAgentTurnTiming,
  resolveSubagentResultCardMeta,
  resolveSubagentTaskCardMeta,
  useTrackedSubagent,
} from "../client/agent-store";
import {
  getMainSessionMetrics,
  getMainSessionTurnElapsedText,
  type SubagentSnapshotLike,
} from "../shared/subagents";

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

test("TrackedAgentStore 追踪主会话回合计时与流式 Token 合并，并在 remove/clear/LRU 上限时正确清理避免泄漏", () => {
  const store = createTrackedAgentStore({ maxLastKnownUsageEntries: 2 });

  // 原因：验证主会话首轮完整结算 -> 流式二轮仅推 ctx 时保留 I/O 明细并更新 ctx，且同步追踪各轮回合计时；业务背景：主会话顶栏耗时与 Token 稳定性；影响范围：createTrackedAgentStore。
  store.upsert(
    {
      id: "main-1",
      provider: "antigravity",
      status: "running",
      createdAt: "2026-12-01T10:00:00.000Z",
      activeTurn: { turnId: "t1", startedAt: "2026-12-01T10:01:00.000Z" },
      updatedAt: "2026-12-01T10:01:30.000Z",
      lastUsage: {
        contextWindowUsedTokens: 82_000,
        inputTokens: 1_800,
        cachedInputTokens: 87_000,
        outputTokens: 164,
      },
    },
    Date.parse("2026-12-01T10:01:40.000Z"),
  );
  assert.equal(store.getTurnTiming("main-1")?.active, true);
  assert.equal(store.getTurnTiming("main-1")?.startedAtMs, Date.parse("2026-12-01T10:01:00.000Z"));

  // 转空闲锁定 t1 结束时间，随后无关 idle 刷新不得漂移
  store.upsert(
    {
      id: "main-1",
      provider: "antigravity",
      status: "idle",
      createdAt: "2026-12-01T10:00:00.000Z",
      activeTurn: null,
      updatedAt: "2026-12-01T10:02:15.000Z",
      lastUsage: null,
    },
    Date.parse("2026-12-01T10:02:16.000Z"),
  );
  const lockedTiming = store.getTurnTiming("main-1");
  assert.equal(lockedTiming?.active, false);
  assert.equal(lockedTiming?.endedAtMs, Date.parse("2026-12-01T10:02:15.000Z"));

  store.upsert(
    {
      id: "main-1",
      provider: "antigravity",
      status: "idle",
      title: "无关标题更新",
      createdAt: "2026-12-01T10:00:00.000Z",
      activeTurn: null,
      updatedAt: "2026-12-01T10:10:00.000Z",
    },
    Date.parse("2026-12-01T10:10:05.000Z"),
  );
  assert.equal(store.getTurnTiming("main-1")?.endedAtMs, Date.parse("2026-12-01T10:02:15.000Z"));

  // 新回合流式仅推 ctx：保留上轮 I/O 明细且重置为新回合计时
  store.upsert(
    {
      id: "main-1",
      provider: "antigravity",
      status: "running",
      createdAt: "2026-12-01T10:00:00.000Z",
      activeTurn: { turnId: "t2", startedAt: "2026-12-01T10:12:00.000Z" },
      updatedAt: "2026-12-01T10:12:10.000Z",
      lastUsage: {
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 89_000,
      },
    },
    Date.parse("2026-12-01T10:12:15.000Z"),
  );
  assert.equal(store.getTurnTiming("main-1")?.turnId, "t2");
  assert.equal(store.getTurnTiming("main-1")?.active, true);
  assert.deepEqual(store.getLastKnownUsage("main-1"), {
    contextWindowUsedTokens: 89_000,
    inputTokens: 1_800,
    cachedInputTokens: 87_000,
    outputTokens: 164,
  });

  // 原因：验证 LRU 上限裁剪与 remove()/clear() 及时清理回合计时状态避免内存泄漏；业务背景：资源边界防护；影响范围：createTrackedAgentStore。
  store.upsert({
    id: "main-2",
    provider: "codex",
    status: "running",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:01:00.000Z",
  });
  store.upsert({
    id: "main-3",
    provider: "codex",
    status: "running",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:02:00.000Z",
  });
  assert.equal(store.getTurnTiming("main-1"), null, "超出 maxLastKnownUsageEntries 时最旧回合计时应被 LRU 淘汰");
  assert.ok(store.getTurnTiming("main-2"));
  assert.ok(store.getTurnTiming("main-3"));

  store.remove("main-2");
  assert.equal(store.getTurnTiming("main-2"), null, "remove 应清理回合计时状态");
  assert.ok(store.getTurnTiming("main-3"));

  store.clear();
  assert.equal(store.getTurnTiming("main-3"), null, "clear 应彻底清空全部回合计时状态");
});

test("CR P1-1 回归：TrackedAgentStore.upsert 拒绝乱序旧快照覆盖展示快照、冻结计时与较新 Token 用量", () => {
  // 原因：固定基准时间构造确定性乱序序列；业务背景：CR P1-1 Store 入口单调新鲜度验证；影响范围：createTrackedAgentStore。
  const baseMs = Date.parse("2026-12-01T10:00:00.000Z");
  const iso = (sec: number) => new Date(baseMs + sec * 1000).toISOString();
  const store = createTrackedAgentStore();

  // 原因：先建立 running A(30s) 并推进到 idle(60s) 冻结为 1m 同时写入较新用量；业务背景：复现 CR P1-1 场景；影响范围：TrackedAgentStore.upsert。
  const runningA: SubagentSnapshotLike = {
    id: "main-stale",
    provider: "antigravity",
    status: "running",
    createdAt: iso(0),
    lastUserMessageAt: iso(0),
    activeTurn: { turnId: "A", startedAt: iso(0) },
    updatedAt: iso(30),
    lastUsage: { contextWindowUsedTokens: 40_000, inputTokens: 1_000, outputTokens: 100 },
  };
  const idleA60: SubagentSnapshotLike = {
    id: "main-stale",
    provider: "antigravity",
    status: "idle",
    createdAt: iso(0),
    lastUserMessageAt: iso(0),
    activeTurn: null,
    updatedAt: iso(60),
    lastUsage: { contextWindowUsedTokens: 88_000, inputTokens: 2_000, outputTokens: 300 },
  };
  const idleMeta300: SubagentSnapshotLike = {
    id: "main-stale",
    provider: "antigravity",
    status: "idle",
    title: "无关标题刷新",
    createdAt: iso(0),
    lastUserMessageAt: iso(0),
    activeTurn: null,
    updatedAt: iso(300),
    lastUsage: null,
  };

  store.upsert(runningA, baseMs + 30_000);
  store.upsert(idleA60, baseMs + 60_000);
  // 原因：重放早于 idleA60 的旧 runningA，必须被整体拦截，不得重开回合或用 40k 覆盖 88k 用量；业务背景：CR P1-1；影响范围：TrackedAgentStore.upsert。
  store.upsert(runningA, baseMs + 70_000);
  assert.equal(store.get("main-stale")?.status, "idle");
  assert.equal(store.getTurnTiming("main-stale")?.active, false);
  assert.equal(store.getLastKnownUsage("main-stale")?.contextWindowUsedTokens, 88_000);
  assert.equal(store.getLastKnownUsage("main-stale")?.outputTokens, 300);

  // 原因：后续 300s idle 元数据刷新到达后，本轮冻结耗时仍严格保持 1m 而非跳变 5m；业务背景：CR P1-1；影响范围：getMainSessionMetrics。
  store.upsert(idleMeta300, baseMs + 300_000);
  const frozenMetrics = getMainSessionMetrics({
    agent: store.get("main-stale")!,
    lastKnownUsage: store.getLastKnownUsage("main-stale"),
    turnTiming: store.getTurnTiming("main-stale"),
    nowMs: baseMs + 300_000,
  });
  assert.equal(frozenMetrics.turnElapsedText, "1m");

  // 原因：启动新回合 running B(125s) 后收到旧 idle A(60s)，必须拒收不得把 B 提前结算为 0s；业务背景：CR P1-1 反方向乱序；影响范围：TrackedAgentStore.upsert。
  const runningB: SubagentSnapshotLike = {
    id: "main-stale",
    provider: "antigravity",
    status: "running",
    createdAt: iso(0),
    lastUserMessageAt: iso(320),
    activeTurn: { turnId: "B", startedAt: iso(320) },
    updatedAt: iso(325),
    lastUsage: { contextWindowUsedTokens: 92_000 },
  };
  store.upsert(runningB, baseMs + 325_000);
  store.upsert(idleA60, baseMs + 326_000);
  assert.equal(store.get("main-stale")?.status, "running");
  assert.equal(store.getTurnTiming("main-stale")?.active, true);
  assert.equal(store.getTurnTiming("main-stale")?.turnId, "B");
  assert.equal(store.getLastKnownUsage("main-stale")?.contextWindowUsedTokens, 92_000);
});

test("CR P1-3 回归：低容量下 pinAgent 保护当前打开主会话不被无关写入 LRU 驱逐，多面板计数释放后可正常回收", () => {
  // 原因：构造极低容量（2 条）验证受 pin 主会话在多次无关 Agent 写入后仍完整保留冻结计时与合并用量；业务背景：修复 CR P1-3 驱逐后 1m 跳变 5m；影响范围：createTrackedAgentStore。
  const baseMs = Date.parse("2026-12-01T10:00:00.000Z");
  const iso = (sec: number) => new Date(baseMs + sec * 1000).toISOString();
  const store = createTrackedAgentStore({ maxLastKnownUsageEntries: 2 });

  // 原因：模拟双面板同时挂载 main-open（引用计数=2）；业务背景：验证多面板安全计数保护；影响范围：pinAgent/unpinAgent。
  store.pinAgent("main-open");
  store.pinAgent("main-open");

  store.upsert(
    {
      id: "main-open",
      provider: "antigravity",
      status: "running",
      createdAt: iso(0),
      lastUserMessageAt: iso(0),
      activeTurn: { turnId: "t1", startedAt: iso(0) },
      updatedAt: iso(30),
      lastUsage: { contextWindowUsedTokens: 82_000, inputTokens: 1_800, outputTokens: 164 },
    },
    baseMs + 30_000,
  );
  store.upsert(
    {
      id: "main-open",
      provider: "antigravity",
      status: "idle",
      createdAt: iso(0),
      lastUserMessageAt: iso(0),
      activeTurn: null,
      updatedAt: iso(60),
      lastUsage: null,
    },
    baseMs + 60_000,
  );

  // 原因：连续写入 3 个无关会话远超容量 2，普通旧会话应被 LRU 淘汰，而被 pin 的 main-open 必须保留；业务背景：CR P1-3；影响范围：setBoundedLruMap。
  for (const idx of [1, 2, 3]) {
    store.upsert(
      {
        id: `other-${idx}`,
        provider: "codex",
        status: "running",
        createdAt: iso(0),
        updatedAt: iso(60 + idx * 10),
        lastUsage: { contextWindowUsedTokens: idx * 1_000 },
      },
      baseMs + (60 + idx * 10) * 1000,
    );
  }

  assert.equal(store.getTurnTiming("other-1"), null, "未 pin 的最旧普通会话应按 LRU 正常淘汰");
  assert.equal(store.getTurnTiming("other-2"), null, "未 pin 的次旧普通会话在容量 2 且占 1 个 pin 槽时应被淘汰");
  assert.ok(store.getTurnTiming("other-3"), "最新普通会话应保留");
  assert.ok(store.getTurnTiming("main-open"), "受 pin 的当前打开主会话绝不可被驱逐");
  assert.deepEqual(store.getLastKnownUsage("main-open"), {
    contextWindowUsedTokens: 82_000,
    inputTokens: 1_800,
    outputTokens: 164,
  });

  // 原因：收到晚 5 分钟的 idle 元数据刷新时，因冻结计时完好保留，主会话指标仍应精确展示 1m 而非回退成 5m；业务背景：CR P1-3 端到端结果校验；影响范围：getMainSessionMetrics。
  const idleMeta300: SubagentSnapshotLike = {
    id: "main-open",
    provider: "antigravity",
    status: "idle",
    title: "5 分钟后刷新",
    createdAt: iso(0),
    lastUserMessageAt: iso(0),
    activeTurn: null,
    updatedAt: iso(300),
  };
  store.upsert(idleMeta300, baseMs + 300_000);
  const metrics = getMainSessionMetrics({
    agent: idleMeta300,
    lastKnownUsage: store.getLastKnownUsage("main-open"),
    turnTiming: store.getTurnTiming("main-open"),
    nowMs: baseMs + 300_000,
  });
  assert.equal(metrics.turnElapsedText, "1m");
  assert.equal(metrics.tokenText, "ctx 82k · 入 1.8k · 出 164");

  // 原因：仅卸载其中一个面板（unpin 一次，计数 2 -> 1）时仍应维持保护；业务背景：多面板切走其一不误解除；影响范围：unpinAgent。
  store.unpinAgent("main-open");
  store.upsert(
    {
      id: "other-4",
      provider: "codex",
      status: "running",
      createdAt: iso(0),
      updatedAt: iso(310),
    },
    baseMs + 310_000,
  );
  assert.ok(store.getTurnTiming("main-open"), "引用计数仍 >0 时应继续受保护");

  // 原因：最后一个面板卸载（unpin 归 0）后再写入新会话，main-open 应可正常按 LRU 淘汰回收；业务背景：避免内存永久滞留；影响范围：unpinAgent。
  store.unpinAgent("main-open");
  store.upsert(
    {
      id: "other-5",
      provider: "codex",
      status: "running",
      createdAt: iso(0),
      updatedAt: iso(320),
    },
    baseMs + 320_000,
  );
  store.upsert(
    {
      id: "other-6",
      provider: "codex",
      status: "running",
      createdAt: iso(0),
      updatedAt: iso(330),
    },
    baseMs + 330_000,
  );
  assert.equal(store.getTurnTiming("main-open"), null, "全部面板 unpin 后应可正常按 LRU 回收");
});

test("定向复核组合边界回归：TrackedAgentStore.upsert 与 index.client.tsx applyAgentSnapshot 透传 prevTurnTiming 防止展示/用量/计时脑裂", async () => {
  // 原因：构造与定向复核组合边界探针完全一致的时间轴与帧序列，分别覆盖 TrackedAgentStore.upsert 与真实 index.client.tsx applyAgentSnapshot 入口；业务背景：确保两处入口同步拒绝旧 B 重放与暂定重入后的无消息时间旧 idle A；影响范围：client/agent-store.ts、index.client.tsx。
  const baseMs = Date.UTC(2026, 0, 1);
  const isoMs = (sec: number) => new Date(baseMs + Math.round(sec * 1000)).toISOString();
  const turnA = { turnId: "A", startedAt: isoMs(0) };
  const turnB = { turnId: "B", startedAt: isoMs(121) };

  const makeFrame = (
    id: string,
    status: SubagentSnapshotLike["status"],
    sec: number,
    msgSec: number | undefined,
    activeTurn: SubagentSnapshotLike["activeTurn"],
    usage?: SubagentSnapshotLike["lastUsage"],
  ): SubagentSnapshotLike => ({
    id,
    workspaceId: "ws-boundary",
    provider: "codex",
    status,
    createdAt: isoMs(0),
    updatedAt: isoMs(sec),
    ...(msgSec !== undefined ? { lastUserMessageAt: isoMs(msgSec) } : { lastUserMessageAt: undefined }),
    activeTurn,
    lastUsage: usage,
  });

  // 原因：第一段验证独立 TrackedAgentStore.upsert 两条组合边界均保持展示快照、计时状态与用量三者一致；业务背景：定向复核阻塞项 1/2；影响范围：TrackedAgentStore.upsert。
  const s1 = createTrackedAgentStore({ maxLastKnownUsageEntries: 2 });
  const liveB = makeFrame("main-store-1", "running", 125, 120, turnB, { outputTokens: 7 });
  const idleBMinus1ms = makeFrame("main-store-1", "idle", 124.999, 120, turnB, { outputTokens: 99 });
  s1.upsert(liveB, Date.parse(liveB.updatedAt!));
  s1.upsert(idleBMinus1ms, Date.parse(idleBMinus1ms.updatedAt!));
  s1.upsert(liveB, Date.parse(liveB.updatedAt!));
  assert.deepEqual(
    [
      s1.get("main-store-1")?.status,
      s1.getTurnTiming("main-store-1")?.active,
      getMainSessionTurnElapsedText(s1.get("main-store-1")!, s1.getTurnTiming("main-store-1"), baseMs + 300_000),
      s1.getLastKnownUsage("main-store-1")?.outputTokens,
    ],
    ["idle", false, "3s", 99],
  );

  const s2 = createTrackedAgentStore({ maxLastKnownUsageEntries: 2 });
  for (const frame of [
    makeFrame("main-store-2", "running", 30, 0, turnA, { outputTokens: 1 }),
    makeFrame("main-store-2", "idle", 60, 0, null, { outputTokens: 60 }),
    makeFrame("main-store-2", "idle", 120, 120, null),
    makeFrame("main-store-2", "running", 122, 120, turnA),
    makeFrame("main-store-2", "idle", 60, undefined, turnA, { outputTokens: 17 }),
  ]) {
    s2.upsert(frame, Date.parse(frame.updatedAt!));
  }
  assert.deepEqual(
    [
      s2.get("main-store-2")?.status,
      s2.getTurnTiming("main-store-2")?.active,
      getMainSessionTurnElapsedText(s2.get("main-store-2")!, s2.getTurnTiming("main-store-2"), baseMs + 125_000),
      s2.getLastKnownUsage("main-store-2")?.outputTokens,
    ],
    ["running", true, "5s", 60],
  );

  // 原因：第二段通过最小 Module._load 桩加载真实 index.client.tsx 并向 subscribe 实时入口注入上述两条组合边界序列，验证 applyAgentSnapshot 透传 prevTurnTiming 后在入口层直接拒收，既不污染本地 agentsById 也不污染全局 Store；业务背景：补齐 index.client.tsx applyAgentSnapshot 入口覆盖；影响范围：index.client.tsx。
  type LoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
  const moduleAny = Module as unknown as { _load: LoadFn };
  const originalLoad = moduleAny._load;
  let disposePlugin: (() => void) | null = null;
  try {
    moduleAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
      if (request === "react-native") {
        return { View: () => null };
      }
      if (request === "@getpaseo/plugin/client/ui") {
        return {
          Icon: () => null,
          useToast: () => ({ show: () => {}, error: () => {} }),
        };
      }
      return originalLoad.apply(this, [request, parent, isMain]);
    };
    const indexMod = (await import("../index.client")) as {
      default: (client: PluginClientContext) => () => void;
    };
    type AgentUpdate = { kind: "upsert"; agent: SubagentSnapshotLike } | { kind: "remove"; agentId: string };
    let emitUpdate: ((update: AgentUpdate) => void) | null = null;
    const pillUpdateCounts = new Map<string, number>();

    const mockClient = {
      addSettingsScreen: () => () => {},
      addTimelineRenderer: () => () => {},
      addComposerPill: (reg: { agentId: string }) => ({
        update: () => {
          pillUpdateCounts.set(reg.agentId, (pillUpdateCounts.get(reg.agentId) ?? 0) + 1);
        },
        remove: () => {},
      }),
      paseo: {
        agents: {
          subscribe: (fn: (update: AgentUpdate) => void) => {
            emitUpdate = fn;
            return () => {
              emitUpdate = null;
            };
          },
          list: async () => ({
            entries: [],
            pageInfo: { hasMore: false, nextCursor: null },
            subscription: { release: async () => {} },
          }),
        },
      },
    } as unknown as PluginClientContext;

    disposePlugin = indexMod.default(mockClient);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(emitUpdate, "subscribe 回调应已注册");
    const emit = emitUpdate as (update: AgentUpdate) => void;

    // 原因：经 index.client.tsx applyAgentSnapshot 投递场景 1（liveB -> idleB(-1ms) -> 重放 liveB），验证重放帧在入口即被拦截，pill.update 次数不递增且全局快照/计时/用量保持 idle / 3s / 99；业务背景：验证 index.client.tsx 本地 agentsById 与全局 Store 均未脑裂；影响范围：index.client.tsx applyAgentSnapshot。
    const clientLiveB = makeFrame("main-client-1", "running", 125, 120, turnB, { outputTokens: 7 });
    const clientIdleB = makeFrame("main-client-1", "idle", 124.999, 120, turnB, { outputTokens: 99 });
    emit({ kind: "upsert", agent: clientLiveB });
    emit({ kind: "upsert", agent: clientIdleB });
    const updatesBeforeReplay1 = pillUpdateCounts.get("main-client-1") ?? 0;
    emit({ kind: "upsert", agent: clientLiveB });
    assert.equal(
      pillUpdateCounts.get("main-client-1") ?? 0,
      updatesBeforeReplay1,
      "applyAgentSnapshot 拦截重放 liveB 后不得继续触发胶囊刷新",
    );
    assert.deepEqual(
      [
        getTrackedAgent("main-client-1")?.status,
        getTrackedAgentTurnTiming("main-client-1")?.active,
        getMainSessionTurnElapsedText(
          getTrackedAgent("main-client-1")!,
          getTrackedAgentTurnTiming("main-client-1"),
          baseMs + 300_000,
        ),
        getTrackedAgentLastKnownUsage("main-client-1")?.outputTokens,
      ],
      ["idle", false, "3s", 99],
    );

    // 原因：经 index.client.tsx applyAgentSnapshot 投递场景 2（A -> end -> idle(120s) -> run(122s, A) -> 缺消息时间旧 idle A），验证旧 idle A 在入口即被拦截，pill.update 不递增且状态/计时/用量保持 running / 5s / 60；业务背景：验证 index.client.tsx 入口与计时层一致性；影响范围：index.client.tsx applyAgentSnapshot。
    emit({ kind: "upsert", agent: makeFrame("main-client-2", "running", 30, 0, turnA, { outputTokens: 1 }) });
    emit({ kind: "upsert", agent: makeFrame("main-client-2", "idle", 60, 0, null, { outputTokens: 60 }) });
    emit({ kind: "upsert", agent: makeFrame("main-client-2", "idle", 120, 120, null) });
    emit({ kind: "upsert", agent: makeFrame("main-client-2", "running", 122, 120, turnA) });
    const updatesBeforeReplay2 = pillUpdateCounts.get("main-client-2") ?? 0;
    emit({ kind: "upsert", agent: makeFrame("main-client-2", "idle", 60, undefined, turnA, { outputTokens: 17 }) });
    assert.equal(
      pillUpdateCounts.get("main-client-2") ?? 0,
      updatesBeforeReplay2,
      "applyAgentSnapshot 拦截旧 idle A 后不得继续触发胶囊刷新",
    );
    assert.deepEqual(
      [
        getTrackedAgent("main-client-2")?.status,
        getTrackedAgentTurnTiming("main-client-2")?.active,
        getMainSessionTurnElapsedText(
          getTrackedAgent("main-client-2")!,
          getTrackedAgentTurnTiming("main-client-2"),
          baseMs + 125_000,
        ),
        getTrackedAgentLastKnownUsage("main-client-2")?.outputTokens,
      ],
      ["running", true, "5s", 60],
    );
  } finally {
    disposePlugin?.();
    clearTrackedAgents();
    moduleAny._load = originalLoad;
  }
});
