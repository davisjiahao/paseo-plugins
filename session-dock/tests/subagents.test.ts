import assert from "node:assert/strict";
import test from "node:test";
// 原因：引入 createTrackedAgentStore 在同一单测中贯通校验入口层新鲜度、状态机与最终用量落库；业务背景：CR P1-1/P1-2 增量复审收口；影响范围：tests/subagents.test.ts。
import { createTrackedAgentStore } from "../client/agent-store";
import {
  canArchiveSubagent,
  elapsedText,
  filterSubagents,
  formatCompactModelName,
  formatContextTokens,
  formatModelWithThinking,
  formatProviderModel,
  formatSubagentStatusWithElapsed,
  getMainSessionMetrics,
  getMainSessionTurnElapsedText,
  getSubagentDockList,
  getSubagentSortRank,
  getSubagentDisplayTitle,
  getSubagentElapsedText,
  getSubagentStatusMeta,
  getSubagentThinkingOption,
  getSubagentTokenDetails,
  isEligibleDockParent,
  // 原因：引入统一快照新鲜度与同回合终态跃迁判定纯函数供组合边界回归单测直接校验；业务背景：CR P1-1 与定向复核组合边界 1/2；影响范围：tests/subagents.test.ts。
  isSameTurnTerminalTransition,
  isStaleAgentSnapshot,
  PARENT_AGENT_ID_LABEL,
  updateAgentTurnTiming,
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

// 原因：覆盖「待审批/高危告警(0) -> 运行中(1) -> 失败(2) -> 已结束(3)」四档排序矩阵、createdAt/id 兜底与归档过滤；业务背景：修复已完成未读提醒与失败子 Agent 误排在运行中之前；影响范围：tests/subagents.test.ts。
test("getSubagentDockList sorts attention/alert(0) -> running/initializing(1) -> error(2) -> idle/closed(3) with time & id fallback", () => {
  const parentId = "parent-1";
  const agents: SubagentSnapshotLike[] = [
    makeAgent({
      id: "idle-finished-unread",
      parentAgentId: parentId,
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      updatedAt: "2026-11-27T10:12:00.000Z",
    }),
    makeAgent({
      id: "idle-old",
      parentAgentId: parentId,
      status: "idle",
      updatedAt: "2026-11-27T10:01:00.000Z",
    }),
    makeAgent({
      id: "closed-mid",
      parentAgentId: parentId,
      status: "closed",
      updatedAt: "2026-11-27T10:03:00.000Z",
    }),
    makeAgent({
      id: "error-old",
      parentAgentId: parentId,
      status: "error",
      updatedAt: "2026-11-27T10:02:00.000Z",
    }),
    makeAgent({
      id: "error-new",
      parentAgentId: parentId,
      status: "error",
      requiresAttention: true,
      attentionReason: "error",
      updatedAt: "2026-11-27T10:08:00.000Z",
    }),
    makeAgent({
      id: "idle-reason-error",
      parentAgentId: parentId,
      status: "idle",
      requiresAttention: true,
      attentionReason: "error",
      updatedAt: "2026-11-27T10:05:00.000Z",
    }),
    makeAgent({
      id: "attention-permission",
      parentAgentId: parentId,
      status: "idle",
      requiresAttention: true,
      attentionReason: "permission",
      updatedAt: "2026-11-27T10:04:00.000Z",
    }),
    makeAgent({
      id: "attention-unspecified",
      parentAgentId: parentId,
      status: "running",
      requiresAttention: true,
      attentionReason: null,
      updatedAt: "2026-11-27T10:02:30.000Z",
    }),
    makeAgent({
      id: "running-alert",
      parentAgentId: parentId,
      status: "running",
      updatedAt: "2026-11-27T10:05:00.000Z",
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
    makeAgent({
      id: "archived-perm",
      parentAgentId: parentId,
      status: "idle",
      requiresAttention: true,
      attentionReason: "permission",
      archivedAt: "2026-11-27T10:15:00.000Z",
      updatedAt: "2026-11-27T10:15:00.000Z",
    }),
  ];

  // 无告警集合：待审批/未标明需关注(0) -> 运行中/启动中(1) -> 失败(2) -> 已结束含未读完成提醒(3)
  const sortedWithoutAlerts = getSubagentDockList(agents, parentId);
  assert.deepEqual(
    sortedWithoutAlerts.map((item) => item.id),
    [
      "attention-permission",
      "attention-unspecified",
      "init-newest",
      "running-mid",
      "running-alert",
      "error-new",
      "idle-reason-error",
      "error-old",
      "idle-finished-unread",
      "closed-mid",
      "idle-old",
    ],
  );

  // 透传高危告警子 Agent ID 集合：running-alert 跃升至 Rank 0 并与待审批按 updatedAt 倒序排列
  const sortedWithAlerts = getSubagentDockList(agents, parentId, {
    alertAgentIds: new Set(["running-alert"]),
  });
  assert.deepEqual(
    sortedWithAlerts.map((item) => item.id),
    [
      "running-alert",
      "attention-permission",
      "attention-unspecified",
      "init-newest",
      "running-mid",
      "error-new",
      "idle-reason-error",
      "error-old",
      "idle-finished-unread",
      "closed-mid",
      "idle-old",
    ],
  );

  // 同档时间回退：缺 updatedAt 时回退 createdAt，同时间戳按 id 升序稳定兜底
  const fallbackAgents: SubagentSnapshotLike[] = [
    makeAgent({
      id: "b-same-ts",
      parentAgentId: parentId,
      status: "running",
      updatedAt: "",
      createdAt: "2026-11-27T10:05:00.000Z",
    }),
    makeAgent({
      id: "a-same-ts",
      parentAgentId: parentId,
      status: "running",
      updatedAt: "2026-11-27T10:05:00.000Z",
    }),
    makeAgent({
      id: "c-newer-created",
      parentAgentId: parentId,
      status: "running",
      updatedAt: "invalid-date",
      createdAt: "2026-11-27T10:06:00.000Z",
    }),
  ];
  assert.deepEqual(
    getSubagentDockList(fallbackAgents, parentId).map((item) => item.id),
    ["c-newer-created", "a-same-ts", "b-same-ts"],
  );

  // 校验四档 Rank 精确映射（含 attentionReason 边界）
  assert.equal(getSubagentSortRank({ status: "idle", requiresAttention: true, attentionReason: "permission" }), 0);
  assert.equal(getSubagentSortRank({ status: "running", requiresAttention: true, attentionReason: null }), 0);
  assert.equal(
    getSubagentSortRank({ id: "sub-alert", status: "running", requiresAttention: false }, { alertAgentIds: new Set(["sub-alert"]) }),
    0,
  );
  assert.equal(getSubagentSortRank({ status: "running", requiresAttention: false }), 1);
  assert.equal(getSubagentSortRank({ status: "initializing", requiresAttention: false }), 1);
  assert.equal(getSubagentSortRank({ status: "error", requiresAttention: false }), 2);
  assert.equal(getSubagentSortRank({ status: "error", requiresAttention: true, attentionReason: "error" }), 2);
  assert.equal(getSubagentSortRank({ status: "idle", requiresAttention: true, attentionReason: "error" }), 2);
  assert.equal(getSubagentSortRank({ status: "idle", requiresAttention: false }), 3);
  assert.equal(getSubagentSortRank({ status: "idle", requiresAttention: true, attentionReason: "finished" }), 3);
  assert.equal(getSubagentSortRank({ status: "closed", requiresAttention: false }), 3);

  // 校验精简模型名剥离首段 provider 前缀且保留 formatProviderModel 原语义
  assert.equal(formatCompactModelName({ provider: "antigravity", model: "gemini-4-hydrogen" }), "gemini-4-hydrogen");
  assert.equal(formatCompactModelName({ provider: "antigravity", model: "antigravity/gemini-4-hydrogen" }), "gemini-4-hydrogen");
  assert.equal(formatCompactModelName({ provider: "codex", model: "codex/gpt-5.3" }), "gpt-5.3");
  assert.equal(formatCompactModelName({ provider: "other", model: "claude/claude-sonnet-4" }), "claude-sonnet-4");
  assert.equal(formatCompactModelName({ provider: "codex", model: null }), "codex");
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

test("updateAgentTurnTiming 与 getMainSessionTurnElapsedText 覆盖活跃推进、回退优先级、空闲冻结防漂移、冷启动与新回合重置", () => {
  // 原因：验证运行态优先采用 activeTurn.startedAt 实时推进本轮耗时；业务背景：多轮主会话精确追踪本轮执行时间；影响范围：shared/subagents.ts。
  const runningWithActiveTurn = makeAgent({
    id: "main-1",
    status: "running",
    createdAt: "2026-12-01T10:00:00.000Z",
    lastUserMessageAt: "2026-12-01T10:04:00.000Z",
    activeTurn: { turnId: "turn-1", startedAt: "2026-12-01T10:05:00.000Z" },
    updatedAt: "2026-12-01T10:06:00.000Z",
  });
  const t1Now = Date.parse("2026-12-01T10:09:12.000Z");
  const timing1 = updateAgentTurnTiming(null, runningWithActiveTurn, t1Now);
  assert.ok(timing1);
  assert.equal(timing1.active, true);
  assert.equal(timing1.turnId, "turn-1");
  assert.equal(timing1.startedAtMs, Date.parse("2026-12-01T10:05:00.000Z"));
  assert.equal(getMainSessionTurnElapsedText(runningWithActiveTurn, timing1, t1Now), "4m12s");

  // 原因：验证缺失 activeTurn.startedAt 时依次回退 lastUserMessageAt -> createdAt；业务背景：兼容字段不完整的宿主快照；影响范围：shared/subagents.ts。
  const runningFallbackUser = makeAgent({
    id: "main-2",
    status: "initializing",
    createdAt: "2026-12-01T10:00:00.000Z",
    lastUserMessageAt: "2026-12-01T10:08:00.000Z",
    updatedAt: "2026-12-01T10:08:30.000Z",
  });
  const timingUser = updateAgentTurnTiming(null, runningFallbackUser, t1Now);
  assert.equal(getMainSessionTurnElapsedText(runningFallbackUser, timingUser, t1Now), "1m12s");

  const runningFallbackCreated = makeAgent({
    id: "main-3",
    status: "running",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:02:00.000Z",
  });
  const timingCreated = updateAgentTurnTiming(null, runningFallbackCreated, t1Now);
  assert.equal(getMainSessionTurnElapsedText(runningFallbackCreated, timingCreated, t1Now), "9m12s");

  // 原因：验证运行转 idle 瞬间锁定 endedAtMs（优先快照 updatedAt），且后续无关 idle 元数据刷新不拉大末轮耗时；业务背景：冻结空闲末轮耗时；影响范围：shared/subagents.ts。
  const settledIdle = makeAgent({
    id: "main-1",
    status: "idle",
    createdAt: "2026-12-01T10:00:00.000Z",
    lastUserMessageAt: "2026-12-01T10:04:00.000Z",
    activeTurn: null,
    updatedAt: "2026-12-01T10:09:30.000Z",
  });
  const frozenTiming = updateAgentTurnTiming(timing1, settledIdle, Date.parse("2026-12-01T10:09:35.000Z"));
  assert.ok(frozenTiming);
  assert.equal(frozenTiming.active, false);
  assert.equal(frozenTiming.endedAtMs, Date.parse("2026-12-01T10:09:30.000Z"));
  assert.equal(getMainSessionTurnElapsedText(settledIdle, frozenTiming, Date.parse("2026-12-01T10:25:00.000Z")), "4m30s");

  const laterMetadataRefresh = makeAgent({
    id: "main-1",
    status: "idle",
    title: "标题变更后的元数据刷新",
    createdAt: "2026-12-01T10:00:00.000Z",
    lastUserMessageAt: "2026-12-01T10:04:00.000Z",
    activeTurn: null,
    updatedAt: "2026-12-01T10:30:00.000Z",
  });
  const stillFrozen = updateAgentTurnTiming(frozenTiming, laterMetadataRefresh, Date.parse("2026-12-01T10:30:05.000Z"));
  assert.deepEqual(stillFrozen, frozenTiming);
  assert.equal(getMainSessionTurnElapsedText(laterMetadataRefresh, stillFrozen, Date.parse("2026-12-01T10:30:05.000Z")), "4m30s");

  // 原因：验证转非活跃时若 updatedAt 非法则回退 nowMs 锁定结束时间；业务背景：异常快照兜底；影响范围：updateAgentTurnTiming。
  const invalidEndTiming = updateAgentTurnTiming(
    timing1,
    makeAgent({ id: "main-1", status: "error", updatedAt: "invalid-iso" }),
    Date.parse("2026-12-01T10:06:15.000Z"),
  );
  assert.equal(invalidEndTiming?.endedAtMs, Date.parse("2026-12-01T10:06:15.000Z"));
  assert.equal(getMainSessionTurnElapsedText(settledIdle, invalidEndTiming), "1m15s");

  // 原因：验证页面刷新/冷启动已处于 idle 时优先按 lastUserMessageAt -> updatedAt，缺失则回退 createdAt -> updatedAt，全缺省略；业务背景：页面重载后空闲态保留展示；影响范围：shared/subagents.ts。
  const coldIdleWithUserMsg = makeAgent({
    id: "cold-1",
    status: "idle",
    createdAt: "2026-12-01T10:00:00.000Z",
    lastUserMessageAt: "2026-12-01T10:15:00.000Z",
    updatedAt: "2026-12-01T10:17:20.000Z",
  });
  assert.equal(getMainSessionTurnElapsedText(coldIdleWithUserMsg, null), "2m20s");
  assert.equal(updateAgentTurnTiming(null, coldIdleWithUserMsg)?.startedAtMs, Date.parse("2026-12-01T10:15:00.000Z"));

  const coldIdleFallbackCreated = makeAgent({
    id: "cold-2",
    status: "closed",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:03:05.000Z",
  });
  assert.equal(getMainSessionTurnElapsedText(coldIdleFallbackCreated, null), "3m5s");

  const coldIdleInvalid = makeAgent({
    id: "cold-3",
    status: "idle",
    createdAt: "2026-12-01T10:20:00.000Z",
    lastUserMessageAt: "2026-12-01T10:25:00.000Z",
    updatedAt: "2026-12-01T10:10:00.000Z",
  });
  assert.equal(getMainSessionTurnElapsedText(coldIdleInvalid, null), "");
  assert.equal(updateAgentTurnTiming(null, coldIdleInvalid), null);

  // 原因：验证新回合开始（从 idle 重回 running 或 running 切新 turnId/startedAt/lastUserMessageAt）立即重置计时；业务背景：多轮连续对话；影响范围：updateAgentTurnTiming。
  const turn2Agent = makeAgent({
    id: "main-1",
    status: "running",
    createdAt: "2026-12-01T10:00:00.000Z",
    lastUserMessageAt: "2026-12-01T10:31:00.000Z",
    activeTurn: { turnId: "turn-2", startedAt: "2026-12-01T10:31:02.000Z" },
    updatedAt: "2026-12-01T10:31:10.000Z",
  });
  const timing2 = updateAgentTurnTiming(stillFrozen, turn2Agent, Date.parse("2026-12-01T10:31:42.000Z"));
  assert.ok(timing2);
  assert.equal(timing2.active, true);
  assert.equal(timing2.turnId, "turn-2");
  assert.equal(getMainSessionTurnElapsedText(turn2Agent, timing2, Date.parse("2026-12-01T10:31:42.000Z")), "40s");

  const turn3DirectSwitch = makeAgent({
    id: "main-1",
    status: "running",
    createdAt: "2026-12-01T10:00:00.000Z",
    lastUserMessageAt: "2026-12-01T10:35:00.000Z",
    activeTurn: { turnId: "turn-3", startedAt: "2026-12-01T10:35:00.000Z" },
    updatedAt: "2026-12-01T10:35:05.000Z",
  });
  const timing3 = updateAgentTurnTiming(timing2, turn3DirectSwitch, Date.parse("2026-12-01T10:35:18.000Z"));
  assert.equal(timing3?.turnId, "turn-3");
  assert.equal(getMainSessionTurnElapsedText(turn3DirectSwitch, timing3, Date.parse("2026-12-01T10:35:18.000Z")), "18s");
});

test("getMainSessionMetrics 合并流式 ctx 更新保留 I/O 明细、回退纯 ctx、无用量隐藏并正确拼接单/双边耗时", () => {
  // 原因：验证流式仅上报 contextWindowUsedTokens 时合并 lastKnownUsage 保留上轮入/出/缓存并更新 ctx；业务背景：Antigravity 主会话流式防抖动；影响范围：getMainSessionMetrics。
  const streamingMain = makeAgent({
    id: "main-agy",
    provider: "antigravity",
    status: "running",
    createdAt: "2026-12-01T10:00:00.000Z",
    activeTurn: { turnId: "turn-s", startedAt: "2026-12-01T10:14:18.000Z" },
    updatedAt: "2026-12-01T10:18:00.000Z",
    lastUsage: {
      contextWindowMaxTokens: 200_000,
      contextWindowUsedTokens: 89_000,
    },
  });
  const mergedMetrics = getMainSessionMetrics({
    agent: streamingMain,
    lastKnownUsage: {
      contextWindowUsedTokens: 82_000,
      inputTokens: 1_800,
      cachedInputTokens: 87_000,
      outputTokens: 164,
    },
    nowMs: Date.parse("2026-12-01T10:18:30.000Z"),
  });
  assert.equal(mergedMetrics.turnElapsedText, "4m12s");
  assert.equal(mergedMetrics.totalElapsedText, "18m30s");
  assert.equal(mergedMetrics.elapsedSummaryText, "本轮 4m12s · 总 18m30s");
  assert.equal(mergedMetrics.tokenText, "ctx 89k · 入 88.8k · 出 164 · 缓存 98%");
  assert.equal(mergedMetrics.isRunning, true);
  assert.equal(
    mergedMetrics.tooltipText,
    "主会话：本轮 4m12s · 总 18m30s · ctx 89k · 入 88.8k · 出 164 · 缓存 98%",
  );

  // 原因：验证无 I/O 明细时回退 ctx，且仅本轮有合法时间时仅展示本轮耗时；业务背景：缺省字段优雅降级；影响范围：getMainSessionMetrics。
  const onlyTurnAndCtx = getMainSessionMetrics({
    agent: makeAgent({
      id: "main-ctx",
      provider: "codex",
      status: "running",
      createdAt: undefined,
      activeTurn: { turnId: "t-only", startedAt: "2026-12-01T10:18:00.000Z" },
      updatedAt: "2026-12-01T10:18:10.000Z",
      lastUsage: { contextWindowUsedTokens: 82_400 },
    }),
    nowMs: Date.parse("2026-12-01T10:18:45.000Z"),
  });
  assert.equal(onlyTurnAndCtx.elapsedSummaryText, "本轮 45s");
  assert.equal(onlyTurnAndCtx.tokenText, "ctx 82.4k");

  // 原因：验证完全无用量或全 0 占位及非法时间戳时优雅隐藏不渲染假 0；业务背景：边界防御；影响范围：getMainSessionMetrics。
  const emptyMetrics = getMainSessionMetrics({
    agent: makeAgent({
      id: "main-empty",
      status: "idle",
      createdAt: undefined,
      updatedAt: "invalid",
      lastUsage: { contextWindowUsedTokens: 0, inputTokens: 0, outputTokens: 0 },
    }),
  });
  assert.equal(emptyMetrics.elapsedSummaryText, "");
  assert.equal(emptyMetrics.tokenText, "");
  assert.equal(emptyMetrics.tooltipText, "");
  assert.equal(emptyMetrics.isRunning, false);
});

test("CR P1-1 回归：乱序旧 running/idle 快照不得破坏冻结末轮耗时或误结算新活跃回合，且保留同时间戳与时钟偏移结算", () => {
  // 原因：固定基准时间构造确定性时间轴；业务背景：CR P1-1 乱序回放回归；影响范围：shared/subagents.ts。
  const baseMs = Date.parse("2026-12-01T10:00:00.000Z");
  const iso = (sec: number) => new Date(baseMs + sec * 1000).toISOString();

  // 原因：复现 running A -> idle(60s) -> 迟到旧 running A(30s) -> idle 元数据(300s)，验证始终保持冻结 1m；业务背景：CR P1-1 阻塞项 1；影响范围：updateAgentTurnTiming。
  const runningA = makeAgent({
    id: "main-replay",
    status: "running",
    createdAt: iso(0),
    lastUserMessageAt: iso(0),
    activeTurn: { turnId: "A", startedAt: iso(0) },
    updatedAt: iso(30),
  });
  const idleA60 = makeAgent({
    id: "main-replay",
    status: "idle",
    createdAt: iso(0),
    lastUserMessageAt: iso(0),
    activeTurn: null,
    updatedAt: iso(60),
  });
  const idleMeta300 = makeAgent({
    id: "main-replay",
    status: "idle",
    title: "300s 后的元数据刷新",
    createdAt: iso(0),
    lastUserMessageAt: iso(0),
    activeTurn: null,
    updatedAt: iso(300),
  });

  // 原因：按正常顺序建立 running A 并在第 60 秒冻结为 1m；业务背景：建立冻结基线；影响范围：updateAgentTurnTiming。
  let timing = updateAgentTurnTiming(null, runningA, baseMs + 30_000);
  timing = updateAgentTurnTiming(timing, idleA60, baseMs + 60_000);
  assert.equal(getMainSessionTurnElapsedText(idleA60, timing, baseMs + 60_000), "1m");
  // 原因：校验入口层新鲜度函数将严格早于 idleA60 的旧 runningA 判为过期；业务背景：CR P1-1；影响范围：isStaleAgentSnapshot。
  assert.equal(isStaleAgentSnapshot(idleA60, runningA), true);
  // 原因：即使纯函数层直接收到迟到旧 runningA 及其后的 300s idle 元数据刷新，冻结耗时仍须严格维持 1m；业务背景：CR P1-1 状态机防御；影响范围：updateAgentTurnTiming。
  timing = updateAgentTurnTiming(timing, runningA, baseMs + 70_000);
  assert.equal(timing?.active, false);
  timing = updateAgentTurnTiming(timing, idleMeta300, baseMs + 300_000);
  assert.equal(getMainSessionTurnElapsedText(idleMeta300, timing, baseMs + 300_000), "1m");

  // 原因：复现 running B 期间收到旧 idle A（更早 updatedAt 或同时间戳更早 lastUserMessageAt），验证不得把 B 提前结算为 0s；业务背景：CR P1-1 反方向乱序；影响范围：isStaleAgentSnapshot、updateAgentTurnTiming。
  const runningB = makeAgent({
    id: "main-replay",
    status: "running",
    createdAt: iso(0),
    lastUserMessageAt: iso(120),
    activeTurn: { turnId: "B", startedAt: iso(120) },
    updatedAt: iso(125),
  });
  assert.equal(isStaleAgentSnapshot(runningB, idleA60), true);
  let timingB = updateAgentTurnTiming(null, runningB, baseMs + 125_000);
  timingB = updateAgentTurnTiming(timingB, idleA60, baseMs + 126_000);
  assert.equal(timingB?.active, true);
  assert.equal(timingB?.turnId, "B");
  assert.equal(getMainSessionTurnElapsedText(runningB, timingB, baseMs + 126_000), "6s");

  // 原因：验证同时间戳正常结束（running -> idle）与时钟偏移（end < start / now < start）均放行且正确结算为 0s；业务背景：CR P1-1 时钟偏移兼容边界；影响范围：isStaleAgentSnapshot、updateAgentTurnTiming。
  const sameTsIdleB = makeAgent({
    id: "main-replay",
    status: "idle",
    createdAt: iso(0),
    lastUserMessageAt: iso(120),
    activeTurn: null,
    updatedAt: iso(125),
  });
  assert.equal(isStaleAgentSnapshot(runningB, sameTsIdleB), false);
  const settledSameTs = updateAgentTurnTiming(timingB, sameTsIdleB, baseMs + 125_000);
  assert.equal(settledSameTs?.active, false);
  assert.equal(getMainSessionTurnElapsedText(sameTsIdleB, settledSameTs, baseMs + 125_000), "5s");

  const skewRunning = makeAgent({
    id: "main-skew",
    status: "running",
    createdAt: iso(0),
    activeTurn: { turnId: "S", startedAt: iso(100) },
    updatedAt: iso(90),
  });
  const skewIdle = makeAgent({
    id: "main-skew",
    status: "idle",
    createdAt: iso(0),
    activeTurn: null,
    updatedAt: iso(95),
  });
  assert.equal(isStaleAgentSnapshot(skewRunning, skewIdle), false);
  const skewTimingStart = updateAgentTurnTiming(null, skewRunning, baseMs + 90_000);
  assert.equal(getMainSessionTurnElapsedText(skewRunning, skewTimingStart, baseMs + 90_000), "0s");
  const skewTimingEnd = updateAgentTurnTiming(skewTimingStart, skewIdle, baseMs + 95_000);
  assert.equal(skewTimingEnd?.active, false);
  assert.equal(getMainSessionTurnElapsedText(skewIdle, skewTimingEnd, baseMs + 95_000), "0s");
});

test("CR P1-2 回归：重入 running 滞留旧 activeTurn A 应采用新消息起点、权威 B 到达接管、同回合 steer 不误重置且连续 running A 清空可纠偏", () => {
  // 原因：固定基准时间轴复现 CR P1-2 全部 4 类边界；业务背景：修复新回合起点被上一轮残留 activeTurn 压过；影响范围：updateAgentTurnTiming、getMainSessionTurnElapsedText。
  const baseMs = Date.parse("2026-12-01T10:00:00.000Z");
  const iso = (sec: number) => new Date(baseMs + sec * 1000).toISOString();

  const runningA = makeAgent({
    id: "main-turn",
    status: "running",
    createdAt: iso(0),
    lastUserMessageAt: iso(0),
    activeTurn: { turnId: "A", startedAt: iso(0) },
    updatedAt: iso(30),
  });
  const staleAReenter = makeAgent({
    id: "main-turn",
    status: "running",
    createdAt: iso(0),
    lastUserMessageAt: iso(120),
    activeTurn: { turnId: "A", startedAt: iso(0) },
    updatedAt: iso(125),
  });

  // 原因：1) 验证 idle -> running 仍带旧 activeTurn A + 120s 新 lastUserMessageAt 时，第 125s 显示 5s 而非 2m5s；业务背景：CR P1-2 场景 1；影响范围：updateAgentTurnTiming、getMainSessionTurnElapsedText。
  const idleAfterA = updateAgentTurnTiming(
    updateAgentTurnTiming(null, runningA, baseMs + 30_000),
    makeAgent({
      id: "main-turn",
      status: "idle",
      createdAt: iso(0),
      lastUserMessageAt: iso(0),
      activeTurn: null,
      updatedAt: iso(60),
    }),
    baseMs + 60_000,
  );
  const reenterFromIdle = updateAgentTurnTiming(idleAfterA, staleAReenter, baseMs + 125_000);
  assert.equal(reenterFromIdle?.active, true);
  assert.equal(reenterFromIdle?.startedAtMs, baseMs + 120_000);
  assert.equal(getMainSessionTurnElapsedText(staleAReenter, reenterFromIdle, baseMs + 125_000), "5s");

  // 原因：2) 验证 error -> running 仍带旧 activeTurn A + 120s 新 lastUserMessageAt 时，第 125s 同样显示 5s；业务背景：CR P1-2 场景 2；影响范围：updateAgentTurnTiming、getMainSessionTurnElapsedText。
  const errorAfterA = updateAgentTurnTiming(
    updateAgentTurnTiming(null, runningA, baseMs + 30_000),
    makeAgent({
      id: "main-turn",
      status: "error",
      createdAt: iso(0),
      lastUserMessageAt: iso(0),
      activeTurn: null,
      updatedAt: iso(60),
    }),
    baseMs + 60_000,
  );
  const reenterFromError = updateAgentTurnTiming(errorAfterA, staleAReenter, baseMs + 125_000);
  assert.equal(reenterFromError?.active, true);
  assert.equal(reenterFromError?.startedAtMs, baseMs + 120_000);
  assert.equal(getMainSessionTurnElapsedText(staleAReenter, reenterFromError, baseMs + 125_000), "5s");

  // 原因：3) 验证随后权威新 activeTurn B 到达时正确接管 turnId 与 startedAtMs；业务背景：CR P1-2 权威新回合接管；影响范围：updateAgentTurnTiming。
  const authoritativeB = makeAgent({
    id: "main-turn",
    status: "running",
    createdAt: iso(0),
    lastUserMessageAt: iso(120),
    activeTurn: { turnId: "B", startedAt: iso(121) },
    updatedAt: iso(126),
  });
  const adoptedB = updateAgentTurnTiming(reenterFromIdle, authoritativeB, baseMs + 126_000);
  assert.equal(adoptedB?.turnId, "B");
  assert.equal(adoptedB?.startedAtMs, baseMs + 121_000);
  assert.equal(getMainSessionTurnElapsedText(authoritativeB, adoptedB, baseMs + 126_000), "5s");

  // 原因：4) 验证同回合活跃运行中收到 steer/追加 lastUserMessageAt（endedAtMs === null 且仍为 activeTurn A）绝不误重置起点；业务背景：CR P1-2 steer 保护；影响范围：updateAgentTurnTiming。
  const activeA = updateAgentTurnTiming(null, runningA, baseMs + 30_000);
  const steerInA = makeAgent({
    id: "main-turn",
    status: "running",
    createdAt: iso(0),
    lastUserMessageAt: iso(120),
    activeTurn: { turnId: "A", startedAt: iso(0) },
    updatedAt: iso(122),
  });
  const afterSteer = updateAgentTurnTiming(activeA, steerInA, baseMs + 122_000);
  assert.equal(afterSteer?.turnId, "A");
  assert.equal(afterSteer?.startedAtMs, baseMs);
  assert.equal(getMainSessionTurnElapsedText(steerInA, afterSteer, baseMs + 122_000), "2m2s");

  // 原因：5) 验证持续 running 同帧带旧 A + 120s 新消息后，下一帧 activeTurn 清空为 null 时正确纠偏起点至 120s（第 125s 显示 5s）；业务背景：CR P1-2 探针 6 持续 running 跨回合纠偏；影响范围：updateAgentTurnTiming。
  const clearedToNull = makeAgent({
    id: "main-turn",
    status: "running",
    createdAt: iso(0),
    lastUserMessageAt: iso(120),
    activeTurn: null,
    updatedAt: iso(125),
  });
  const correctedTiming = updateAgentTurnTiming(afterSteer, clearedToNull, baseMs + 125_000);
  assert.equal(correctedTiming?.startedAtMs, baseMs + 120_000);
  assert.equal(getMainSessionTurnElapsedText(clearedToNull, correctedTiming, baseMs + 125_000), "5s");
});

test("CR 增量复审收口：同回合终态轻微时钟回拨放行（拦截旧回合 idle A）、idle 先到新消息后再进滞留旧 A 与仅 startedAt 持续 running 清空纠偏", () => {
  // 原因：固定毫秒级基准时间轴精确复现增量 CR 报告中的 3 条边界用例及反例；业务背景：闭环 P1-1 与 P1-2 残留；影响范围：shared/subagents.ts、client/agent-store.ts。
  const baseMs = Date.parse("2026-12-01T10:00:00.000Z");
  const isoMs = (sec: number) => new Date(baseMs + Math.round(sec * 1000)).toISOString();

  // 原因：场景 1（P1-1 残留）：活跃回合 B（startedAt=121s，updatedAt=125s）收到同一 B 的终态 idle（updatedAt=124.999s，-1ms 时钟回拨，outputTokens=99），验证 Store 切 idle、冻结 3s 且落库最终用量；业务背景：防止主会话卡在 running 并丢失最终用量；影响范围：isStaleAgentSnapshot、updateAgentTurnTiming、TrackedAgentStore.upsert。
  const runningB = makeAgent({
    id: "main-clock-rollback",
    provider: "codex",
    status: "running",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(120),
    activeTurn: { turnId: "B", startedAt: isoMs(121) },
    updatedAt: isoMs(125),
  });
  const terminalBMinus1ms = makeAgent({
    id: "main-clock-rollback",
    provider: "codex",
    status: "idle",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(120),
    activeTurn: { turnId: "B", startedAt: isoMs(121) },
    updatedAt: isoMs(124.999),
    lastUsage: { outputTokens: 99 },
  });
  // 原因：构造反例（更早旧回合 idle A，无论带旧 A 身份、旧消息时间还是 activeTurn=null）确保一律被拦截；业务背景：放行同回合终态不得削弱旧回合拦截；影响范围：isStaleAgentSnapshot、TrackedAgentStore.upsert。
  const staleIdleAWithTurn = makeAgent({
    id: "main-clock-rollback",
    provider: "codex",
    status: "idle",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(120),
    activeTurn: { turnId: "A", startedAt: isoMs(0) },
    updatedAt: isoMs(124.999),
    lastUsage: { outputTokens: 11 },
  });
  const staleIdleNullTurn = makeAgent({
    id: "main-clock-rollback",
    provider: "codex",
    status: "idle",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(120),
    activeTurn: null,
    updatedAt: isoMs(124.999),
    lastUsage: { outputTokens: 12 },
  });
  const staleIdleEarlierMsg = makeAgent({
    id: "main-clock-rollback",
    provider: "codex",
    status: "idle",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(0),
    activeTurn: { turnId: "B", startedAt: isoMs(121) },
    updatedAt: isoMs(124.999),
    lastUsage: { outputTokens: 13 },
  });

  assert.equal(isStaleAgentSnapshot(runningB, staleIdleAWithTurn), true, "旧回合 activeTurn A 的终态帧必须拦截");
  assert.equal(isStaleAgentSnapshot(runningB, staleIdleNullTurn), true, "无回合身份且 updatedAt 倒退的终态帧必须拦截");
  assert.equal(isStaleAgentSnapshot(runningB, staleIdleEarlierMsg), true, "lastUserMessageAt 倒退的终态帧必须拦截");
  assert.equal(isStaleAgentSnapshot(runningB, terminalBMinus1ms), false, "同回合 B 的轻微时钟回拨终态帧必须放行");

  const store1 = createTrackedAgentStore();
  store1.upsert(runningB, Date.parse(runningB.updatedAt!));
  // 原因：先注入三条反例旧 idle 确认均未影响运行中的 B；业务背景：验证拦截与放行并存；影响范围：TrackedAgentStore.upsert。
  store1.upsert(staleIdleAWithTurn, Date.parse(staleIdleAWithTurn.updatedAt!));
  store1.upsert(staleIdleNullTurn, Date.parse(staleIdleNullTurn.updatedAt!));
  store1.upsert(staleIdleEarlierMsg, Date.parse(staleIdleEarlierMsg.updatedAt!));
  assert.equal(store1.get("main-clock-rollback")?.status, "running");
  assert.equal(store1.getTurnTiming("main-clock-rollback")?.active, true);
  assert.equal(store1.getLastKnownUsage("main-clock-rollback"), null);

  // 原因：注入同一 B 的 -1ms 终态结算帧，断言第 300s 状态为 idle、冻结 3s 且最终 outputTokens=99 落库；业务背景：CR P1-1 残留闭环；影响范围：TrackedAgentStore.upsert。
  store1.upsert(terminalBMinus1ms, Date.parse(terminalBMinus1ms.updatedAt!));
  assert.equal(store1.get("main-clock-rollback")?.status, "idle");
  assert.equal(store1.getTurnTiming("main-clock-rollback")?.active, false);
  assert.equal(
    getMainSessionTurnElapsedText(
      store1.get("main-clock-rollback")!,
      store1.getTurnTiming("main-clock-rollback"),
      baseMs + 300_000,
    ),
    "3s",
  );
  assert.equal(store1.getLastKnownUsage("main-clock-rollback")?.outputTokens, 99);

  // 原因：场景 2(a)（P1-2 残留）：A(0s) -> idle(60s) -> idle(120s 仅推进 lastUserMessageAt=120s) -> running(122s 仍带旧 A)，验证保留旧回合身份且第 125s 显示 5s 而非 2m5s；业务背景：覆盖消息先到、running 后到的两帧顺序；影响范围：updateAgentTurnTiming。
  const store2a = createTrackedAgentStore();
  store2a.upsert(
    makeAgent({
      id: "main-idle-then-stale-a",
      provider: "codex",
      status: "running",
      createdAt: isoMs(0),
      lastUserMessageAt: isoMs(0),
      activeTurn: { turnId: "A", startedAt: isoMs(0) },
      updatedAt: isoMs(30),
    }),
    baseMs + 30_000,
  );
  store2a.upsert(
    makeAgent({
      id: "main-idle-then-stale-a",
      provider: "codex",
      status: "idle",
      createdAt: isoMs(0),
      lastUserMessageAt: isoMs(0),
      activeTurn: null,
      updatedAt: isoMs(60),
    }),
    baseMs + 60_000,
  );
  store2a.upsert(
    makeAgent({
      id: "main-idle-then-stale-a",
      provider: "codex",
      status: "idle",
      createdAt: isoMs(0),
      lastUserMessageAt: isoMs(120),
      activeTurn: null,
      updatedAt: isoMs(120),
    }),
    baseMs + 120_000,
  );
  store2a.upsert(
    makeAgent({
      id: "main-idle-then-stale-a",
      provider: "codex",
      status: "running",
      createdAt: isoMs(0),
      lastUserMessageAt: isoMs(120),
      activeTurn: { turnId: "A", startedAt: isoMs(0) },
      updatedAt: isoMs(122),
    }),
    baseMs + 122_000,
  );
  assert.equal(store2a.get("main-idle-then-stale-a")?.status, "running");
  assert.equal(store2a.getTurnTiming("main-idle-then-stale-a")?.active, true);
  assert.equal(
    getMainSessionTurnElapsedText(
      store2a.get("main-idle-then-stale-a")!,
      store2a.getTurnTiming("main-idle-then-stale-a"),
      baseMs + 125_000,
    ),
    "5s",
  );

  // 原因：场景 2(b)（P1-2 残留）：仅有 activeTurn.startedAt（无 turnId）的持续 running A 在收到 120s 新消息且旧 activeTurn 仍在时保持 steer 不重置（2m2s），随后 activeTurn 清空为 null 时纠偏至 120s 起点（第 125s 显示 5s）；业务背景：修复无 turnId 仅有 startedAt 的持续 running 边界；影响范围：updateAgentTurnTiming。
  const store2b = createTrackedAgentStore();
  store2b.upsert(
    makeAgent({
      id: "main-started-only",
      provider: "codex",
      status: "running",
      createdAt: isoMs(0),
      lastUserMessageAt: isoMs(0),
      activeTurn: { startedAt: isoMs(0) },
      updatedAt: isoMs(30),
    }),
    baseMs + 30_000,
  );
  store2b.upsert(
    makeAgent({
      id: "main-started-only",
      provider: "codex",
      status: "running",
      createdAt: isoMs(0),
      lastUserMessageAt: isoMs(120),
      activeTurn: { startedAt: isoMs(0) },
      updatedAt: isoMs(122),
    }),
    baseMs + 122_000,
  );
  // 原因：旧 activeTurn 尚未清空时属于同回合 steer 保护期，起点仍保持 0s（第 122s 显示 2m2s）；业务背景：不得破坏同回合 steer 语义；影响范围：updateAgentTurnTiming。
  assert.equal(
    getMainSessionTurnElapsedText(
      store2b.get("main-started-only")!,
      store2b.getTurnTiming("main-started-only"),
      baseMs + 122_000,
    ),
    "2m2s",
  );
  store2b.upsert(
    makeAgent({
      id: "main-started-only",
      provider: "codex",
      status: "running",
      createdAt: isoMs(0),
      lastUserMessageAt: isoMs(120),
      activeTurn: null,
      updatedAt: isoMs(125),
    }),
    baseMs + 125_000,
  );
  assert.equal(store2b.getTurnTiming("main-started-only")?.active, true);
  assert.equal(store2b.getTurnTiming("main-started-only")?.startedAtMs, baseMs + 120_000);
  assert.equal(
    getMainSessionTurnElapsedText(
      store2b.get("main-started-only")!,
      store2b.getTurnTiming("main-started-only"),
      baseMs + 125_000,
    ),
    "5s",
  );
});

test("定向复核组合边界回归：回拨结算后重放同 B running 与暂定重入后无消息时间旧 idle A 均被统一拦截，且保留真正下一回合进入", () => {
  // 原因：固定毫秒级基准时间轴精确复现定向复核组合边界探针两条场景及正反例；业务背景：验证 isStaleAgentSnapshot 与 isSameTurnTerminalTransition 透传 prevTurnTiming 后消除脑裂；影响范围：shared/subagents.ts、client/agent-store.ts。
  const baseMs = Date.UTC(2026, 0, 1);
  const isoMs = (sec: number) => new Date(baseMs + Math.round(sec * 1000)).toISOString();
  const turnA = { turnId: "A", startedAt: isoMs(0) };
  const turnB = { turnId: "B", startedAt: isoMs(121) };

  // 原因：组合边界 1：回拨结算（124.999s idle B, outputTokens=99）后重放最后一帧 running B（125s, outputTokens=7），验证高水位拦截使展示快照、计时与用量一致保持 idle / 3s / 99；业务背景：消除定向复核阻塞项 1；影响范围：isStaleAgentSnapshot、TrackedAgentStore.upsert。
  const liveB = makeAgent({
    id: "main-boundary-1",
    provider: "codex",
    status: "running",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(120),
    activeTurn: turnB,
    updatedAt: isoMs(125),
    lastUsage: { outputTokens: 7 },
  });
  const rollbackIdleB = makeAgent({
    id: "main-boundary-1",
    provider: "codex",
    status: "idle",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(120),
    activeTurn: turnB,
    updatedAt: isoMs(124.999),
    lastUsage: { outputTokens: 99 },
  });

  const store1 = createTrackedAgentStore({ maxLastKnownUsageEntries: 2 });
  store1.upsert(liveB, Date.parse(liveB.updatedAt!));
  store1.upsert(rollbackIdleB, Date.parse(rollbackIdleB.updatedAt!));
  const settledTimingB = store1.getTurnTiming("main-boundary-1");
  assert.equal(settledTimingB?.active, false);
  assert.equal(settledTimingB?.lastSnapshotUpdatedAtMs, baseMs + 125_000);
  // 原因：直接校验入口纯函数在传入 prevTurnTiming 时因高水位 125s 命中已结算同回合重放而返回 true；业务背景：确保入口层与计时层同源裁决；影响范围：isStaleAgentSnapshot。
  assert.equal(
    isStaleAgentSnapshot(rollbackIdleB, liveB, settledTimingB),
    true,
    "回拨结算后重放最后一帧同 B running 必须被判定为过期重放",
  );

  store1.upsert(liveB, Date.parse(liveB.updatedAt!));
  assert.equal(store1.get("main-boundary-1")?.status, "idle");
  assert.equal(store1.getTurnTiming("main-boundary-1")?.active, false);
  assert.equal(
    getMainSessionTurnElapsedText(
      store1.get("main-boundary-1")!,
      store1.getTurnTiming("main-boundary-1"),
      baseMs + 300_000,
    ),
    "3s",
  );
  assert.equal(store1.getLastKnownUsage("main-boundary-1")?.outputTokens, 99);

  // 原因：反例校验：同一高水位 125s 下，若到达明确新回合 activeTurn C 或更新用户消息时间，仍必须放行正常进入下一回合；业务背景：防止重放防护误伤正常新回合；影响范围：isStaleAgentSnapshot、TrackedAgentStore.upsert。
  const nextTurnC = makeAgent({
    id: "main-boundary-1",
    provider: "codex",
    status: "running",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(120),
    activeTurn: { turnId: "C", startedAt: isoMs(125) },
    updatedAt: isoMs(125),
    lastUsage: { outputTokens: 105 },
  });
  const nextTurnNewMsg = makeAgent({
    id: "main-boundary-1",
    provider: "codex",
    status: "running",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(125),
    activeTurn: turnB,
    updatedAt: isoMs(125),
    lastUsage: { outputTokens: 106 },
  });
  assert.equal(
    isStaleAgentSnapshot(rollbackIdleB, nextTurnC, settledTimingB),
    false,
    "明确新 activeTurn C 必须正常放行",
  );
  assert.equal(
    isStaleAgentSnapshot(rollbackIdleB, nextTurnNewMsg, settledTimingB),
    false,
    "携带更新 lastUserMessageAt 的下一回合必须正常放行",
  );
  store1.upsert(nextTurnC, Date.parse(nextTurnC.updatedAt!));
  assert.equal(store1.get("main-boundary-1")?.status, "running");
  assert.equal(store1.getTurnTiming("main-boundary-1")?.active, true);
  assert.equal(store1.getTurnTiming("main-boundary-1")?.turnId, "C");

  // 原因：组合边界 2：携旧 A 暂定重入后重投缺省 lastUserMessageAt 的旧 idle A（60s, outputTokens=17），验证被忽略旧回合与缺消息时间回拨终态双重拦截，保持 running / 5s / 60；业务背景：消除定向复核阻塞项 2；影响范围：isSameTurnTerminalTransition、isStaleAgentSnapshot、TrackedAgentStore.upsert。
  const store2 = createTrackedAgentStore({ maxLastKnownUsageEntries: 2 });
  const runA = makeAgent({
    id: "main-boundary-2",
    provider: "codex",
    status: "running",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(0),
    activeTurn: turnA,
    updatedAt: isoMs(30),
    lastUsage: { outputTokens: 1 },
  });
  const endA = makeAgent({
    id: "main-boundary-2",
    provider: "codex",
    status: "idle",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(0),
    activeTurn: null,
    updatedAt: isoMs(60),
    lastUsage: { outputTokens: 60 },
  });
  const idleNewMsg = makeAgent({
    id: "main-boundary-2",
    provider: "codex",
    status: "idle",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(120),
    activeTurn: null,
    updatedAt: isoMs(120),
  });
  const provisionalReentryWithStaleA = makeAgent({
    id: "main-boundary-2",
    provider: "codex",
    status: "running",
    createdAt: isoMs(0),
    lastUserMessageAt: isoMs(120),
    activeTurn: turnA,
    updatedAt: isoMs(122),
  });
  const staleIdleANoMsg = makeAgent({
    id: "main-boundary-2",
    provider: "codex",
    status: "idle",
    createdAt: isoMs(0),
    lastUserMessageAt: undefined,
    activeTurn: turnA,
    updatedAt: isoMs(60),
    lastUsage: { outputTokens: 17 },
  });

  store2.upsert(runA, Date.parse(runA.updatedAt!));
  store2.upsert(endA, Date.parse(endA.updatedAt!));
  store2.upsert(idleNewMsg, Date.parse(idleNewMsg.updatedAt!));
  store2.upsert(provisionalReentryWithStaleA, Date.parse(provisionalReentryWithStaleA.updatedAt!));

  const provisionalTiming = store2.getTurnTiming("main-boundary-2");
  assert.equal(provisionalTiming?.active, true);
  assert.equal(provisionalTiming?.turnId, null);
  assert.equal(provisionalTiming?.ignoredStaleTurnId, "A");
  // 原因：直接验证同回合终态判定与新鲜度入口在传入 prevTurnTiming 时拒绝命中被忽略旧 A 且缺省消息时间的旧 idle A；业务背景：消除展示层与计时层脑裂；影响范围：isSameTurnTerminalTransition、isStaleAgentSnapshot。
  assert.equal(
    isSameTurnTerminalTransition(provisionalReentryWithStaleA, staleIdleANoMsg, provisionalTiming),
    false,
    "命中已忽略旧回合 A 的终态帧绝不可视为当前暂定回合终态",
  );
  assert.equal(
    isStaleAgentSnapshot(provisionalReentryWithStaleA, staleIdleANoMsg, provisionalTiming),
    true,
    "暂定重入后无消息时间旧 idle A 必须被入口拒收",
  );
  // 原因：额外校验在持有权威回合 B 与消息时间 120s 时，缺省 lastUserMessageAt 的回拨终态同样不得放行；业务背景：严防无消息时间旧终态击穿回拨豁免；影响范围：isSameTurnTerminalTransition。
  const rollbackIdleBNoMsg = makeAgent({
    id: "main-boundary-1",
    provider: "codex",
    status: "idle",
    createdAt: isoMs(0),
    lastUserMessageAt: undefined,
    activeTurn: turnB,
    updatedAt: isoMs(124.999),
    lastUsage: { outputTokens: 88 },
  });
  assert.equal(
    isSameTurnTerminalTransition(liveB, rollbackIdleBNoMsg, updateAgentTurnTiming(null, liveB, baseMs + 125_000)),
    false,
    "已有消息时间时缺省 lastUserMessageAt 的回拨终态不可豁免放行",
  );

  store2.upsert(staleIdleANoMsg, Date.parse(staleIdleANoMsg.updatedAt!));
  assert.equal(store2.get("main-boundary-2")?.status, "running");
  assert.equal(store2.getTurnTiming("main-boundary-2")?.active, true);
  assert.equal(
    getMainSessionTurnElapsedText(
      store2.get("main-boundary-2")!,
      store2.getTurnTiming("main-boundary-2"),
      baseMs + 125_000,
    ),
    "5s",
  );
  assert.equal(store2.getLastKnownUsage("main-boundary-2")?.outputTokens, 60);
});
