import assert from "node:assert/strict";
import test from "node:test";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import {
  createTrackedAgentStore,
  fetchAgentSnapshotFromRef,
  resolveSubagentResultCardMeta,
  resolveSubagentTaskCardMeta,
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
