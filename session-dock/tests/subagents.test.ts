import assert from "node:assert/strict";
import test from "node:test";
import {
  canArchiveSubagent,
  elapsedText,
  filterSubagents,
  formatContextTokens,
  formatModelWithThinking,
  formatProviderModel,
  formatSubagentStatusWithElapsed,
  getSubagentDockList,
  getSubagentDisplayTitle,
  getSubagentElapsedText,
  getSubagentStatusMeta,
  getSubagentThinkingOption,
  getSubagentTokenDetails,
  isEligibleDockParent,
  PARENT_AGENT_ID_LABEL,
  type SubagentSnapshotLike,
} from "../shared/subagents";

function makeAgent(overrides: Partial<SubagentSnapshotLike> & { id: string }): SubagentSnapshotLike {
  return {
    workspaceId: "ws-1",
    title: overrides.id,
    provider: "claude",
    model: "claude-sonnet-4",
    status: "idle",
    updatedAt: "2026-11-27T10:00:00.000Z",
    archivedAt: null,
    background: false,
    internal: false,
    ...overrides,
  };
}

test("filterSubagents matches parentAgentId or label and excludes archived/background/self", () => {
  const parentId = "parent-1";
  const agents: SubagentSnapshotLike[] = [
    makeAgent({ id: parentId }),
    makeAgent({ id: "child-direct", parentAgentId: parentId }),
    makeAgent({ id: "child-label", labels: { [PARENT_AGENT_ID_LABEL]: parentId } }),
    makeAgent({ id: "child-archived", parentAgentId: parentId, archivedAt: "2026-11-27T10:05:00.000Z" }),
    makeAgent({ id: "child-background", parentAgentId: parentId, background: true }),
    makeAgent({ id: "child-other-parent", parentAgentId: "parent-2" }),
  ];

  const result = filterSubagents(agents, parentId);
  assert.deepEqual(
    result.map((item) => item.id),
    ["child-direct", "child-label"],
  );
});

test("getSubagentDockList sorts running/initializing/attention -> error -> idle, each by updatedAt desc", () => {
  const parentId = "parent-1";
  const agents: SubagentSnapshotLike[] = [
    makeAgent({ id: "idle-old", parentAgentId: parentId, status: "idle", updatedAt: "2026-11-27T10:01:00.000Z" }),
    makeAgent({ id: "idle-new", parentAgentId: parentId, status: "idle", updatedAt: "2026-11-27T10:09:00.000Z" }),
    makeAgent({ id: "error-old", parentAgentId: parentId, status: "error", updatedAt: "2026-11-27T10:02:00.000Z" }),
    makeAgent({ id: "error-new", parentAgentId: parentId, status: "error", updatedAt: "2026-11-27T10:08:00.000Z" }),
    makeAgent({
      id: "attention-idle",
      parentAgentId: parentId,
      status: "idle",
      requiresAttention: true,
      updatedAt: "2026-11-27T10:04:00.000Z",
    }),
    makeAgent({
      id: "running-mid",
      parentAgentId: parentId,
      status: "running",
      updatedAt: "2026-11-27T10:06:00.000Z",
    }),
    makeAgent({
      id: "init-newest",
      parentAgentId: parentId,
      status: "initializing",
      updatedAt: "2026-11-27T10:10:00.000Z",
    }),
  ];

  const sorted = getSubagentDockList(agents, parentId);
  assert.deepEqual(
    sorted.map((item) => item.id),
    ["init-newest", "running-mid", "attention-idle", "error-new", "error-old", "idle-new", "idle-old"],
  );
});

test("formatContextTokens prefers contextWindowUsedTokens and falls back to input/cached/output sum", () => {
  assert.equal(formatContextTokens(undefined), "");
  assert.equal(formatContextTokens(null), "");
  assert.equal(formatContextTokens({ contextWindowUsedTokens: 0 }), "0");
  assert.equal(formatContextTokens({ contextWindowUsedTokens: 842 }), "842");
  assert.equal(formatContextTokens({ contextWindowUsedTokens: 12_420 }), "12.4k");
  assert.equal(formatContextTokens({ contextWindowUsedTokens: 12_010 }), "12k");
  assert.equal(formatContextTokens({ contextWindowUsedTokens: 128_400 }), "128k");
  assert.equal(formatContextTokens({ contextWindowUsedTokens: 1_250_000 }), "1.3M");
  assert.equal(
    formatContextTokens({ inputTokens: 1500, cachedInputTokens: 500, outputTokens: 250 }),
    "2.3k",
  );
});

test("helpers format model, display title, status tone, eligibility, and archive availability", () => {
  assert.equal(formatProviderModel({ provider: "agy", model: "gemini-4" }), "agy/gemini-4");
  assert.equal(formatProviderModel({ provider: "agy", model: "agy/gemini-4" }), "agy/gemini-4");
  assert.equal(formatProviderModel({ provider: "codex", model: null }), "codex");

  assert.equal(getSubagentDisplayTitle({ id: "abcdef123456", title: null }), "abcdef12");
  assert.equal(getSubagentDisplayTitle({ id: "abcdef123456", title: "  实现 Dock  " }), "实现 Dock");

  assert.equal(getSubagentStatusMeta({ status: "running", requiresAttention: false }).tone, "running");
  assert.equal(getSubagentStatusMeta({ status: "idle", requiresAttention: true, attentionReason: "permission" }).tone, "attention");
  assert.equal(getSubagentStatusMeta({ status: "error", requiresAttention: false }).tone, "error");

  assert.equal(canArchiveSubagent({ status: "idle", archivedAt: null }), true);
  assert.equal(canArchiveSubagent({ status: "error", archivedAt: null }), true);
  assert.equal(canArchiveSubagent({ status: "running", archivedAt: null }), false);
  assert.equal(canArchiveSubagent({ status: "idle", archivedAt: "2026-11-27T10:00:00.000Z" }), false);

  assert.equal(isEligibleDockParent(makeAgent({ id: "a" })), true);
  assert.equal(isEligibleDockParent(makeAgent({ id: "b", background: true })), false);
  assert.equal(isEligibleDockParent(makeAgent({ id: "c", archivedAt: "2026-11-27T10:00:00.000Z" })), false);
});

test("elapsedText and status+elapsed formatters produce compact duration and Chinese status labels", () => {
  assert.equal(elapsedText(undefined), "");
  assert.equal(elapsedText(-1), "");
  assert.equal(elapsedText(0), "0s");
  assert.equal(elapsedText(500), "<1s");
  assert.equal(elapsedText(45_000), "45s");
  assert.equal(elapsedText(120_000), "2m");
  assert.equal(elapsedText(135_000), "2m15s");
  assert.equal(elapsedText(3_900_000), "1h5m");

  const nowMs = Date.parse("2026-11-27T10:01:20.000Z");
  assert.equal(
    getSubagentElapsedText(
      {
        status: "running",
        createdAt: "2026-11-27T10:00:00.000Z",
        updatedAt: "2026-11-27T10:00:10.000Z",
      },
      nowMs,
    ),
    "1m20s",
  );
  assert.equal(
    formatSubagentStatusWithElapsed(
      {
        status: "running",
        requiresAttention: false,
        createdAt: "2026-11-27T10:00:00.000Z",
        updatedAt: "2026-11-27T10:00:10.000Z",
      },
      nowMs,
    ),
    "进行中 · 1m20s",
  );
  assert.equal(
    formatSubagentStatusWithElapsed({
      status: "idle",
      requiresAttention: true,
      attentionReason: "permission",
      updatedAt: "2026-11-27T10:00:10.000Z",
    }),
    "待审批",
  );
  assert.equal(
    formatSubagentStatusWithElapsed({
      status: "error",
      requiresAttention: false,
      createdAt: "2026-11-27T10:00:00.000Z",
      updatedAt: "2026-11-27T10:00:45.000Z",
    }),
    "失败 · 45s",
  );
  assert.equal(
    formatSubagentStatusWithElapsed({
      status: "idle",
      requiresAttention: false,
      createdAt: "2026-11-27T10:00:00.000Z",
      updatedAt: "2026-11-27T10:00:45.000Z",
    }),
    "已完成 · 45s",
  );
});

test("getSubagentThinkingOption and formatModelWithThinking resolve effort priority and fallback", () => {
  assert.equal(
    getSubagentThinkingOption({
      effectiveThinkingOptionId: "xhigh",
      thinkingOptionId: "high",
      runtimeInfo: { thinkingOptionId: "medium" },
    }),
    "xhigh",
  );
  assert.equal(
    getSubagentThinkingOption({
      effectiveThinkingOptionId: null,
      thinkingOptionId: "high",
      runtimeInfo: { thinkingOptionId: "medium" },
    }),
    "high",
  );
  assert.equal(
    getSubagentThinkingOption({
      effectiveThinkingOptionId: " ",
      thinkingOptionId: null,
      runtimeInfo: { thinkingOptionId: "medium" },
    }),
    "medium",
  );
  assert.equal(getSubagentThinkingOption({}), "");

  assert.equal(
    formatModelWithThinking({
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      effectiveThinkingOptionId: "high",
    }),
    "antigravity/gemini-4-hydrogen · high",
  );
  assert.equal(
    formatModelWithThinking({
      provider: "codex",
      model: "gpt-5",
    }),
    "codex/gpt-5",
  );
});

test("getSubagentTokenDetails distinguishes separate vs inclusive cache accounting and omits missing fields", () => {
  // AGY / separate 口径：cachedInputTokens > inputTokens 时 prompt = input + cached
  const agyDetails = getSubagentTokenDetails(
    {
      contextWindowUsedTokens: 42_000,
      inputTokens: 8_000,
      cachedInputTokens: 32_000,
      outputTokens: 1_500,
    },
    "antigravity",
  );
  assert.equal(agyDetails.contextText, "ctx 42k");
  assert.equal(agyDetails.inputText, "入 40k");
  assert.equal(agyDetails.outputText, "出 1.5k");
  assert.equal(agyDetails.cacheText, "缓存 80%");
  assert.equal(agyDetails.fullText, "ctx 42k · 入 40k · 出 1.5k · 缓存 80%");

  // Codex / inclusive 口径：cached <= input 时 prompt = input（不再重复加 cached）
  const codexDetails = getSubagentTokenDetails(
    {
      contextWindowUsedTokens: 50_000,
      inputTokens: 45_000,
      cachedInputTokens: 36_000,
      outputTokens: 2_100,
    },
    "codex",
  );
  assert.equal(codexDetails.inputText, "入 45k");
  assert.equal(codexDetails.cacheText, "缓存 80%");

  // Claude / separate 口径：即便 cached <= input 也按 separate 计算
  const claudeCold = getSubagentTokenDetails(
    {
      inputTokens: 12_000,
      cachedInputTokens: 4_000,
      outputTokens: 800,
    },
    "claude",
  );
  assert.equal(claudeCold.contextText, "");
  assert.equal(claudeCold.inputText, "入 16k");
  assert.equal(claudeCold.outputText, "出 800");
  assert.equal(claudeCold.cacheText, "缓存 25%");
  assert.equal(claudeCold.fullText, "入 16k · 出 800 · 缓存 25%");

  // 缺失字段及全 0 占位优雅省略，不显示假 0
  const emptyDetails = getSubagentTokenDetails({
    contextWindowUsedTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
  });
  assert.equal(emptyDetails.fullText, "");

  const partialDetails = getSubagentTokenDetails({
    contextWindowUsedTokens: 18_200,
    inputTokens: 9_000,
  });
  assert.equal(partialDetails.fullText, "ctx 18.2k · 入 9k");
});
