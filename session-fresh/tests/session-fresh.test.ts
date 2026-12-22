import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFreshSessionPrompt,
  buildFreshSessionTitle,
  estimateUncachedCostUsd,
  evaluateSessionHealth,
  formatPillLabel,
  isEligibleMainSession,
  redactSecrets,
} from "../shared/health.ts";
import { DEFAULT_SETTINGS } from "../shared/settings.ts";
import {
  createTracker,
  extractLastAssistantSnippet,
  getSessionHealth,
  handleTurnAfter,
  splitToFreshSession,
} from "../server/fresh-engine.ts";

test("evaluateSessionHealth classifies ok / warm / stale / heavy accurately", () => {
  const ok = evaluateSessionHealth({
    contextTokens: 50_000,
    idleMinutes: 10,
    settings: DEFAULT_SETTINGS,
  });
  assert.equal(ok.status, "ok");

  const warm = evaluateSessionHealth({
    contextTokens: 85_000,
    idleMinutes: 2,
    settings: DEFAULT_SETTINGS,
  });
  assert.equal(warm.status, "warm");

  const stale = evaluateSessionHealth({
    contextTokens: 110_000,
    idleMinutes: 6,
    settings: DEFAULT_SETTINGS,
    provider: "antigravity",
    model: "gemini-4-neon",
  });
  assert.equal(stale.status, "stale");
  assert.equal(stale.estimatedRecalcUsd, 0.33);
  assert.match(formatPillLabel(110_000, stale.status, stale.estimatedRecalcUsd), /缓存已过期/);

  const heavy = evaluateSessionHealth({
    contextTokens: 135_000,
    idleMinutes: 1,
    settings: DEFAULT_SETTINGS,
  });
  assert.equal(heavy.status, "heavy");

  const muted = evaluateSessionHealth({
    contextTokens: 150_000,
    idleMinutes: 15,
    settings: DEFAULT_SETTINGS,
    muted: true,
  });
  assert.equal(muted.status, "ok");
});

test("isEligibleMainSession filters out subagents, background, and scheduled agents", () => {
  assert.equal(isEligibleMainSession({ parentAgentId: null, background: false, labels: {} }), true);
  assert.equal(isEligibleMainSession({ parentAgentId: "parent-1" }), false);
  assert.equal(isEligibleMainSession({ background: true }), false);
  assert.equal(isEligibleMainSession({ labels: { "paseo.parent-agent-id": "p1" } }), false);
  assert.equal(isEligibleMainSession({ labels: { "paseo.schedule-id": "s1" } }), false);
});

test("redactSecrets and buildFreshSessionPrompt sanitize and bound carryover summary", () => {
  const dirty = "结论：token=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 和 sk-1234567890abcdefghij 以及 password=supersecretvalue";
  const clean = redactSecrets(dirty);
  assert.ok(!clean.includes("eyJhbGci"));
  assert.ok(!clean.includes("sk-1234567890"));
  assert.ok(!clean.includes("supersecretvalue"));

  const prompt = buildFreshSessionPrompt({
    sourceTitle: "发布分支核对",
    sourceAgentId: "abcdef123456",
    lastAssistantSnippet: dirty,
    draftPrompt: "帮我检查一下预发配置",
    includeSummary: true,
  });
  assert.match(prompt, /发布分支核对/);
  assert.match(prompt, /帮我检查一下预发配置/);
  assert.ok(!prompt.includes("supersecretvalue"));

  const title = buildFreshSessionTitle("帮我检查一下预发配置\n补充细节", "发布分支核对");
  assert.equal(title, "帮我检查一下预发配置");
  assert.equal(estimateUncachedCostUsd(100_000, "codex", "gpt-6.2-sol"), 0.2);
});

test("handleTurnAfter appends throttled timeline tip and splitToFreshSession creates child-free fresh session", async () => {
  const appended: unknown[] = [];
  const createdCalls: unknown[] = [];
  let archived = false;

  const mockSnap = {
    id: "agent-main-1",
    workspaceId: "ws-1",
    cwd: "/tmp/repo",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    currentModeId: "full-access",
    effectiveThinkingOptionId: "high",
    title: "成本分析",
    parentAgentId: null,
    background: false,
    labels: {},
    updatedAt: new Date(Date.now() - 8 * 60_000).toISOString(),
    lastUsage: {
      contextWindowUsedTokens: 120_000,
      contextWindowMaxTokens: 1_000_000,
    },
  };

  const mockPaseo = {
    agents: {
      ref: () => ({
        current: () => mockSnap,
        refresh: async () => ({ agent: mockSnap }),
        archive: async () => {
          archived = true;
        },
        timeline: {
          append: async (item: unknown) => {
            appended.push(item);
          },
          refetch: async () => ({
            entries: [
              { item: { type: "user_message", text: "怎么优化" } },
              { item: { type: "assistant_message", text: "核心结论：先做慢命令 Hook 拦截，再做 Session Fresh 插件。" } },
            ],
          }),
        },
      }),
      create: async (opts: unknown) => {
        createdCalls.push(opts);
        return { id: "agent-new-1" };
      },
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (opts: unknown) => {
            createdCalls.push(opts);
            return { id: "agent-new-1" };
          },
        },
      }),
    },
  } as unknown as Parameters<typeof handleTurnAfter>[0]["paseo"];

  const tracker = createTracker();
  const baseTime = Date.now() - 7 * 60_000;
  await handleTurnAfter({
    paseo: mockPaseo,
    agent: {
      id: "agent-main-1",
      workspaceId: "ws-1",
      parentAgentId: null,
      provider: "antigravity",
      cwd: "/tmp/repo",
      title: "成本分析",
      background: false,
      metadata: {},
    },
    outcome: { kind: "completed" },
    settings: DEFAULT_SETTINGS,
    tracker,
    nowMs: baseTime,
  });
  assert.equal(appended.length, 1);

  // 同水位再次结束应被节流，不重复插入时间线卡片
  await handleTurnAfter({
    paseo: mockPaseo,
    agent: {
      id: "agent-main-1",
      workspaceId: "ws-1",
      parentAgentId: null,
      provider: "antigravity",
      cwd: "/tmp/repo",
      title: "成本分析",
      background: false,
      metadata: {},
    },
    outcome: { kind: "completed" },
    settings: DEFAULT_SETTINGS,
    tracker,
    nowMs: baseTime + 10_000,
  });
  assert.equal(appended.length, 1);

  // 空闲 7 分钟后查询健康度应判为 stale
  const health = await getSessionHealth({
    paseo: mockPaseo,
    agentId: "agent-main-1",
    settings: DEFAULT_SETTINGS,
    tracker,
    nowMs: baseTime + 7 * 60_000,
  });
  assert.equal(health.status, "stale");
  assert.equal(health.isMainSession, true);

  // 一键开新会话并归档旧会话
  const splitRes = await splitToFreshSession({
    paseo: mockPaseo,
    sourceAgentId: "agent-main-1",
    draftPrompt: "开始做下一步优化",
    includeSummary: true,
    archiveSource: true,
    settings: DEFAULT_SETTINGS,
  });
  assert.equal(splitRes.newAgentId, "agent-new-1");
  assert.equal(splitRes.includedSummary, true);
  assert.equal(splitRes.archivedSource, true);
  assert.equal(archived, true);
  assert.equal(createdCalls.length, 1);
  assert.equal(
    extractLastAssistantSnippet([
      { item: { type: "assistant_message", text: "最终结论" } as never },
    ]),
    "最终结论",
  );
});
