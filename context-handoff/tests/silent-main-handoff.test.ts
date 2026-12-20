import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginComposer } from "@getpaseo/plugin/client";
import {
  registerSilentHandoffContributions,
  SILENT_IN_PLACE_DISMISS_PILL_ID,
  SILENT_IN_PLACE_PILL_ID,
  type SilentHandoffClient,
} from "../client/silent-handoff";
import {
  buildPreviousReplyCardData,
  buildSilentInPlaceMergedPrompt,
  type TimelineEntryLike,
} from "../server/extractor";
import {
  ArchiveScheduler,
  dismissSilentInPlaceHandoff,
  executeSilentInPlaceHandoff,
  getSilentHandoffState,
  handleAgentArchiveAfter,
  handleAgentTurnAfter,
  MidTurnHandoffTracker,
  restorePendingArchives,
  resumeSilentNewSession,
  searchForkAttachments,
  shouldUseSilentMainHandoff,
  type AgentSnapshotLike,
  type HandoffEngineDeps,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
import { HandoffStateStore } from "../server/state";
import {
  dismissSilentInPlaceHandoffRpc,
  executeSilentInPlaceHandoffRpc,
  FORK_CONTEXT_SOURCE_ID,
  getSilentHandoffStateRpc,
  type SilentHandoffStateSnapshot,
} from "../shared/rpc";
import { DEFAULT_SETTINGS, type ContextHandoffSettings } from "../shared/settings";
import {
  HANDOFF_NOTICE_KIND,
  HANDOFF_PREVIOUS_REPLY_KIND,
  HANDOFF_PREVIOUS_REPLY_MAX_BYTES,
  HANDOFF_PREVIOUS_REPLY_MAX_JSON_BYTES,
  IN_PLACE_HANDOFF_NOTICE_KIND,
} from "../shared/timeline";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

interface MockAgentState {
  snapshot: AgentSnapshotLike;
  timeline: TimelineEntryLike[];
  commands: Array<{ name: string; kind: string }>;
  sentMessages: Array<{ text: string; options?: Record<string, unknown> }>;
  appendedItems: Array<{ kind: string; version: number; data: Record<string, unknown> }>;
  archived: boolean;
}

function makeEntry(seq: number, turnId: string, item: Record<string, unknown>, ts = "2026-12-20T01:00:00.000Z"): TimelineEntryLike {
  return { seqStart: seq, seqEnd: seq, turnId, timestamp: ts, item: item as TimelineEntryLike["item"] };
}

function createMockPaseo(options: {
  agents: Record<string, MockAgentState>;
  availableProviders?: Array<{ provider: string; available: boolean }>;
  providerModes?: Record<string, Array<{ id: string }>>;
  providerModels?: Record<string, Array<{ id: string; isSelectable?: boolean; thinkingOptions?: Array<{ id: string }> }>>;
}) {
  const agents = options.agents;
  const created: Array<{ id: string; title?: string; prompt?: string; labels?: Record<string, string> }> = [];
  let seq = 0;

  const makeRef = (id: string) => {
    const getState = () => agents[id];
    return {
      get id() { return id; },
      get archivedAt() { return getState()?.snapshot.archivedAt ?? null; },
      get activeTurn() { return getState()?.snapshot.activeTurn ?? null; },
      get lastUsage() { return getState()?.snapshot.lastUsage ?? null; },
      current: () => getState()?.snapshot ?? null,
      refresh: async () => {
        const st = getState();
        if (!st) throw new Error(`Unknown agent: ${id}`);
        return { agent: st.snapshot };
      },
      archive: async () => {
        const st = getState();
        if (st) {
          st.archived = true;
          st.snapshot = { ...st.snapshot, archivedAt: "2026-12-20T02:00:00.000Z" };
        }
        return {};
      },
      commands: async () => ({ commands: getState()?.commands ?? [] }),
      send: async (text: string, opts?: Record<string, unknown>) => {
        const st = getState();
        if (!st) throw new Error(`Unknown agent: ${id}`);
        st.sentMessages.push({ text, options: opts });
        return { messageId: opts?.messageId ?? `m-${st.sentMessages.length}` };
      },
      timeline: {
        refetch: async () => ({
          epoch: "epoch-1",
          entries: [...(getState()?.timeline ?? [])],
          hasOlder: false,
        }),
        append: async (item: { kind: string; version: number; data: Record<string, unknown> }) => {
          const st = getState();
          if (!st) throw new Error(`Unknown agent: ${id}`);
          st.appendedItems.push(item);
        },
      },
      queue: {
        list: async () => ({ held: false, items: [] }),
      },
    };
  };

  const createAgent = async (opts: { title?: string; prompt?: string; labels?: Record<string, string>; config: { provider: string; modeId?: string; thinkingOptionId?: string } }) => {
    seq += 1;
    const id = `new-agent-${seq}`;
    created.push({ id, title: opts.title, prompt: opts.prompt, labels: opts.labels });
    agents[id] = {
      snapshot: {
        id,
        provider: opts.config.provider.split("/")[0] || "antigravity",
        model: opts.config.provider.split("/")[1] || "gemini-4-neon",
        cwd: "/repo/app",
        workspaceId: "ws-1",
        title: opts.title ?? null,
        currentModeId: opts.config.modeId ?? "default",
        thinkingOptionId: opts.config.thinkingOptionId ?? null,
        labels: opts.labels ?? {},
        lastUsage: { contextWindowUsedTokens: 0 },
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    return { id };
  };

  const paseo = {
    agents: {
      ref: makeRef,
      create: createAgent,
    },
    workspaces: {
      ref: () => ({ agents: { create: createAgent } }),
    },
    providers: {
      listAvailable: async () => ({ providers: options.availableProviders ?? [] }),
      listModes: async (p: string) => ({ modes: options.providerModes?.[p] ?? [{ id: "default" }, { id: "full-access" }] }),
      listModels: async (p: string) => ({ models: options.providerModels?.[p] ?? [{ id: "gpt-6.3-astra", isSelectable: true }] }),
    },
  } as unknown as PaseoServerLike;

  return { paseo, created, agents };
}

function makeTurnEvent(
  snap: AgentSnapshotLike,
  turnId: string,
  kind: TurnAfterEvent["outcome"]["kind"] = "completed",
): TurnAfterEvent {
  return {
    agent: {
      id: snap.id,
      workspaceId: snap.workspaceId ?? "ws-1",
      parentAgentId: snap.parentAgentId ?? null,
      provider: snap.provider,
      cwd: snap.cwd,
      title: snap.title,
      background: false,
      metadata: {},
      ...(snap.labels ? { labels: snap.labels } : {}),
    },
    turnId,
    outcome:
      kind === "completed"
        ? { kind: "completed" }
        : kind === "canceled"
          ? { kind: "canceled", reason: "mid-turn-limit" }
          : { kind: "failed", error: { message: "mock-failed" } },
  };
}

describe("silentMainHandoff settings & single-source eligibility", () => {
  it("defaults silentMainHandoff to false and gates strictly on main + completed + non-midturn", () => {
    assert.equal(DEFAULT_SETTINGS.silentMainHandoff, false);
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { silentMainHandoff: true }, role: "main", outcomeKind: "completed", isMidTurnTriggered: false }),
      true,
    );
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { silentMainHandoff: false }, role: "main", outcomeKind: "completed", isMidTurnTriggered: false }),
      false,
    );
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { silentMainHandoff: true }, role: "subagent", outcomeKind: "completed", isMidTurnTriggered: false }),
      false,
    );
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { silentMainHandoff: true }, role: "main", outcomeKind: "canceled", isMidTurnTriggered: false }),
      false,
    );
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { silentMainHandoff: true }, role: "main", outcomeKind: "completed", isMidTurnTriggered: true }),
      false,
    );
  });

  it("redacts secrets and truncates previous reply card payload strictly within 44KB UTF-8", () => {
    const huge = `秘钥 sk-proj-1234567890abcdefghijklmnop Bearer secret_token_xyz\n` + "中文回复内容测试".repeat(4000);
    const card = buildPreviousReplyCardData({
      sourceAgentId: "main-1",
      sourceTitle: "排查 sk-proj-1234567890abcdefghijklmnop",
      lastAssistantReply: { text: huge, timestamp: "2026-12-20T01:05:00.000Z" },
      fullTranscriptPath: "/tmp/full.md",
      createdAt: "2026-12-20T01:06:00.000Z",
    });
    assert.equal(card.truncated, true);
    assert.ok(Buffer.byteLength(card.replyText, "utf8") <= HANDOFF_PREVIOUS_REPLY_MAX_BYTES);
    assert.ok(!card.replyText.includes("sk-proj-1234567890abcdefghijklmnop"));
    assert.ok(!card.replyText.includes("secret_token_xyz"));
    assert.ok(!card.sourceTitle?.includes("sk-proj-1234567890abcdefghijklmnop"));
    assert.equal(card.fullTranscriptPath, "/tmp/full.md");
  });

  it("caps serialized previous-reply card JSON strictly within 56KB (<64KB) for backslashes, quotes, and 4-byte emoji + Chinese without lone surrogates", () => {
    const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const cases = [
      { name: "44KB backslashes", text: "\\".repeat(44 * 1024) },
      { name: "44KB double quotes", text: '"'.repeat(44 * 1024) },
      { name: "4-byte emoji + Chinese + escapes", text: '🚀中文\\"\\\n测试😀'.repeat(6000) },
      { name: "4-byte emoji + Chinese large text", text: "🚀中文回复内容测试😀".repeat(6000) },
    ];
    for (const tc of cases) {
      const card = buildPreviousReplyCardData({
        sourceAgentId: "main-json-cap",
        sourceTitle: "转义与多字节体积预算验证",
        lastAssistantReply: { text: tc.text, timestamp: "2026-12-20T01:05:00.000Z" },
        fullTranscriptPath: "/tmp/full-transcript.md",
        createdAt: "2026-12-20T01:06:00.000Z",
      });
      const serialized = JSON.stringify(card);
      const jsonBytes = Buffer.byteLength(serialized, "utf8");
      assert.equal(card.truncated, true, `${tc.name} should be marked truncated`);
      assert.ok(
        jsonBytes <= HANDOFF_PREVIOUS_REPLY_MAX_JSON_BYTES,
        `${tc.name} JSON bytes (${jsonBytes}) must be <= ${HANDOFF_PREVIOUS_REPLY_MAX_JSON_BYTES}`,
      );
      assert.ok(jsonBytes < 64 * 1024, `${tc.name} JSON bytes (${jsonBytes}) must be strictly < 64KB`);
      assert.ok(
        Buffer.byteLength(card.replyText, "utf8") <= HANDOFF_PREVIOUS_REPLY_MAX_BYTES,
        `${tc.name} raw replyText bytes must remain <= 44KB`,
      );
      assert.equal(loneSurrogateRe.test(card.replyText), false, `${tc.name} must not split surrogate pairs`);
      const reparsed = JSON.parse(serialized) as { replyText: string; truncated: boolean };
      assert.equal(reparsed.replyText, card.replyText);
      assert.equal(reparsed.truncated, true);
    }
  });

  it("builds merged in-place prompt with dynamic fences and anti-repetition instruction", () => {
    const merged = buildSilentInPlaceMergedPrompt(
      "历史摘要含 ```md\nblock\n```",
      "帮我查下这个问题：\n```ts\nconst x = 1;\n```",
    );
    assert.ok(merged.includes("用户已发出下一条新指令，请优先直接响应下方用户新指令；上方交接摘要仅作背景参考，严禁重复复述上一轮结果。"));
    assert.ok(merged.includes("````text"));
    assert.ok(merged.includes("const x = 1;"));
  });
});

describe("Path A1: silent main new-session handoff", () => {
  it("creates new session with 0 sendPrompt, writes incoming + redacted previous-reply cards, caches fork attachment, and delays archive until successor first turn", async () => {
    const dir = await makeTempDir("ch-a1-");
    const store = new HandoffStateStore(dir);
    let nowMs = 1_800_000_000_000;
    const timers: Array<() => void> = [];
    const scheduler = new ArchiveScheduler({
      now: () => new Date(nowMs),
      setTimeoutFn: (fn) => { timers.push(fn); return timers.length; },
      clearTimeoutFn: () => undefined,
    });
    let stateNotifications = 0;

    const mainSnap: AgentSnapshotLike = {
      id: "main-a1",
      provider: "legacy",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "重构账本逻辑",
      currentModeId: "auto",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 280_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const mainState: MockAgentState = {
      snapshot: mainSnap,
      timeline: [
        makeEntry(1, "t1", { type: "user_message", text: "请总结改动" }),
        makeEntry(2, "t1", { type: "assistant_message", text: "## 本轮结论\n已完成修改，token sk-proj-9999999999abcdefghijklm" }),
      ],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const { paseo, created, agents } = createMockPaseo({ agents: { "main-a1": mainState } });
    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      silentMainHandoff: true,
      mainHandoffStrategy: "new-session",
      archiveOldMainOnHandoff: true,
      archiveDelayMinutes: 30,
    };
    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      now: () => new Date(nowMs),
      env: {},
      thresholdEnvFile: null,
      getSettings: () => settings,
      onSilentHandoffStateChange: () => { stateNotifications += 1; },
    };

    await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t1"), paseo);

    // 1. 新会话创建成功且 0 次 sendPrompt、无 pendingInitialPrompt
    assert.equal(created.length, 1);
    const succ = agents["new-agent-1"]!;
    assert.equal(succ.sentMessages.length, 0);
    assert.equal((await store.getAgentState("main-a1")).pendingInitialPrompt, undefined);
    assert.equal((await store.getAgentState("main-a1")).handoffDone, true);

    // 2. 新会话时间线包含 2 张卡片：incoming (silentReady: true) + 上一轮回复（已脱敏）
    assert.equal(succ.appendedItems.length, 2);
    assert.equal(succ.appendedItems[0]!.kind, HANDOFF_NOTICE_KIND);
    assert.equal(succ.appendedItems[0]!.data.direction, "incoming");
    assert.equal(succ.appendedItems[0]!.data.silentReady, true);
    assert.equal(succ.appendedItems[1]!.kind, HANDOFF_PREVIOUS_REPLY_KIND);
    const replyText = String(succ.appendedItems[1]!.data.replyText);
    assert.ok(replyText.includes("## 本轮结论"));
    assert.ok(!replyText.includes("sk-proj-9999999999abcdefghijklm"));

    // 3. 持久化 pendingSilentNewSession + 延迟归档尚未启动计时（dueAt === null）
    const silentSnap = await getSilentHandoffState(deps);
    assert.equal(silentSnap.pendingNewSessions.length, 1);
    assert.equal(silentSnap.pendingNewSessions[0]!.successorId, "new-agent-1");
    assert.equal(silentSnap.pendingNewSessions[0]!.attachmentItem.id, `${FORK_CONTEXT_SOURCE_ID}:new-agent-1`);
    assert.ok(stateNotifications >= 1);

    const pendingArch = await store.getPendingArchive("main-a1");
    assert.ok(pendingArch);
    assert.equal(pendingArch.dueAt, null);

    // 4. `+ -> Fork 上下文快照` 缓存与重启恢复均可检索
    assert.equal(searchForkAttachments(deps, { query: "", agentId: "new-agent-1" }).items.length, 1);
    const freshStore = new HandoffStateStore(dir);
    const freshDeps: HandoffEngineDeps = { ...deps, store: freshStore };
    await restorePendingArchives(freshDeps, paseo);
    assert.equal(searchForkAttachments(freshDeps, { query: "", agentId: "new-agent-1" }).items.length, 1);

    // 5. 新会话完成首轮真实对话 -> 清理 pendingSilentNewSession 并启动延迟归档计时
    succ.timeline.push(makeEntry(1, "succ-t1", { type: "user_message", text: "下一个问题" }));
    succ.timeline.push(makeEntry(2, "succ-t1", { type: "assistant_message", text: "好的" }));
    nowMs += 5_000;
    await handleAgentTurnAfter(deps, makeTurnEvent(succ.snapshot, "succ-t1"), paseo);
    assert.equal((await getSilentHandoffState(deps)).pendingNewSessions.length, 0);
    const armedArch = await store.getPendingArchive("main-a1");
    assert.ok(armedArch && armedArch.dueAt !== null);
    assert.equal(timers.length, 1);
  });

  it("resumeSilentNewSession is idempotent under concurrency and rejects when user already sent a message", async () => {
    const dir = await makeTempDir("ch-a1-resume-");
    const store = new HandoffStateStore(dir);
    const mainSnap: AgentSnapshotLike = {
      id: "main-r1",
      provider: "legacy",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "任务",
      currentModeId: "auto",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 280_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const { paseo, agents } = createMockPaseo({
      agents: {
        "main-r1": {
          snapshot: mainSnap,
          timeline: [makeEntry(1, "t1", { type: "user_message", text: "go" })],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
        },
      },
    });
    const deps: HandoffEngineDeps = {
      store,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({ ...DEFAULT_SETTINGS, silentMainHandoff: true, mainHandoffStrategy: "new-session" }),
    };

    await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t1"), paseo);
    // 并发调用 resumeSilentNewSession：锁保证仅发送 1 次，第二次返回 not_found
    const [r1, r2] = await Promise.all([
      resumeSilentNewSession(deps, { agentId: "new-agent-1" }, paseo),
      resumeSilentNewSession(deps, { agentId: "new-agent-1" }, paseo),
    ]);
    assert.equal(agents["new-agent-1"]!.sentMessages.length, 1);
    assert.equal([r1.ok, r2.ok].filter(Boolean).length, 1);
    const rejected = r1.ok ? r2 : r1;
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.code, "not_found");

    // 另一场景：新会话已有用户消息 -> 拒绝并返回 already_started，同时清理待办
    await store.updateAgentState("new-agent-1", (prev) => ({
      ...prev,
      pendingSilentNewSession: {
        successorId: "new-agent-1",
        sourceAgentId: "main-r1",
        sourceTurnId: "t1",
        handoffFilePath: "/tmp/h.md",
        fullTranscriptPath: null,
        resumePrompt: "resume",
        resumeMessageId: "m-res",
        attachmentItem: {
          id: `${FORK_CONTEXT_SOURCE_ID}:new-agent-1`,
          identifier: "f",
          title: "t",
          url: "https://paseo.local/x",
          text: "ctx",
          resourceType: "context-handoff-fork-context",
        },
        createdAt: "2026-12-20T01:00:00.000Z",
      },
    }));
    agents["new-agent-1"]!.timeline.push(makeEntry(1, "u1", { type: "user_message", text: "我直接发消息了" }));
    const blocked = await resumeSilentNewSession(deps, { agentId: "new-agent-1" }, paseo);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.code, "already_started");
    assert.equal((await store.getAgentState("new-agent-1")).pendingSilentNewSession, undefined);
  });
});

describe("Path B1: silent main in-place pending, fallback, execution, and cleanup", () => {
  it("enters status=ready with 0 switch calls, supports merged userMessage execution, dismiss, direct-Enter refresh, and cleanup", async () => {
    const dir = await makeTempDir("ch-b1-");
    const store = new HandoffStateStore(dir);
    const switches: Array<Record<string, unknown>> = [];
    const mainSnap: AgentSnapshotLike = {
      id: "main-b1",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "B1 原地测试",
      currentModeId: "default",
      thinkingOptionId: "high",
      persistence: { sessionId: "sess-old-1" },
      labels: {},
      lastUsage: { contextWindowUsedTokens: 280_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const mainState: MockAgentState = {
      snapshot: mainSnap,
      timeline: [
        makeEntry(1, "t1", { type: "user_message", text: "分析问题" }),
        makeEntry(2, "t1", { type: "assistant_message", text: "已完成分析" }),
      ],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const scheduler = new ArchiveScheduler({
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => undefined,
    });
    const { paseo, created } = createMockPaseo({
      agents: { "main-b1": mainState },
      availableProviders: [{ provider: "codex", available: true }],
      providerModes: { codex: [{ id: "auto" }, { id: "default" }] },
      providerModels: { codex: [{ id: "gpt-6.3-astra", isSelectable: true, thinkingOptions: [{ id: "high" }] }] },
    });
    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        silentMainHandoff: true,
        mainHandoffStrategy: "auto",
        mainHandoffProviderModel: "codex/gpt-6.3-astra",
        mainHandoffThinkingOptionId: "high",
      }),
      executeInPlaceSwitch: async (_id, params) => {
        switches.push(params as unknown as Record<string, unknown>);
        return {
          ok: true as const,
          deliveryStatus: "queued" as const,
          outcome: { ok: true, agent: { id: "main-b1", provider: params.provider, model: params.model } },
        } as Awaited<ReturnType<NonNullable<HandoffEngineDeps["executeInPlaceSwitch"]>>>;
      },
    };

    // 1. 回合达阈值 -> 预检通过，0 次切换、0 次建会话、不贴上轮回复卡、写 status="ready" 卡
    await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t1"), paseo);
    assert.equal(switches.length, 0);
    assert.equal(created.length, 0);
    assert.equal(mainState.appendedItems.filter((i) => i.kind === HANDOFF_PREVIOUS_REPLY_KIND).length, 0);
    const readyCard = mainState.appendedItems.find((i) => i.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
    assert.ok(readyCard);
    assert.equal(readyCard.data.status, "ready");
    assert.equal((await getSilentHandoffState(deps)).pendingInPlace[0]?.sourceTurnId, "t1");

    // 2. 用户未点 Pill 直接按 Enter 发送 t2 且仍超阈值 -> 刷新 pendingSilentInPlace 到 t2
    mainState.timeline.push(makeEntry(3, "t2", { type: "user_message", text: "补充一个问题" }));
    mainState.timeline.push(makeEntry(4, "t2", { type: "assistant_message", text: "补充回答" }));
    await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t2"), paseo);
    assert.equal((await getSilentHandoffState(deps)).pendingInPlace[0]?.sourceTurnId, "t2");

    // 3. 用过期 expectedTurnId 调用被拒绝（stale_turn）
    const staleRes = await executeSilentInPlaceHandoff(
      deps,
      { agentId: "main-b1", userMessage: "继续下一步", expectedTurnId: "t1" },
      paseo,
    );
    assert.equal(staleRes.ok, false);
    if (!staleRes.ok) assert.equal(staleRes.code, "stale_turn");

    // 4. 用正确 expectedTurnId + userMessage 执行合批原地切换
    const execRes = await executeSilentInPlaceHandoff(
      deps,
      { agentId: "main-b1", userMessage: "请直接帮我写修复代码", expectedTurnId: "t2" },
      paseo,
    );
    assert.equal(execRes.ok, true);
    assert.equal(switches.length, 1);
    assert.equal(switches[0]!.activeTurnBehavior, "queue");
    const sentPrompt = String(switches[0]!.text);
    assert.ok(sentPrompt.includes("用户已发出下一条新指令，请优先直接响应下方用户新指令"));
    assert.ok(sentPrompt.includes("请直接帮我写修复代码"));
    assert.equal((await getSilentHandoffState(deps)).pendingInPlace.length, 0);

    // 5. 测试 dismiss、85% 回落与归档清理
    scheduler.cancelInPlace("main-b1");
    await store.updateAgentState("main-b1", (prev) => {
      const { pendingInPlaceSwitch: _s, ...rest } = prev;
      return {
        ...rest,
        pendingSilentInPlace: {
          mode: "compact_resume",
          strategy: "auto",
          sourceTurnId: "t3",
          sourceProvider: "antigravity",
          sourceModel: "gemini-4-neon",
          sourceModeId: "default",
          sourceThinkingOptionId: "high",
          targetProvider: "antigravity",
          targetModel: "gemini-4-neon",
          targetModeId: "default",
          resolvedProviderModel: "antigravity/gemini-4-neon",
          usedTokens: 280_000,
          handoffThreshold: 250_000,
          handoffFilePath: "/tmp/h3.md",
          fullTranscriptPath: null,
          resumePrompt: "resume",
          compactMessageId: "c3",
          resumeMessageId: "r3",
          createdAt: "2026-12-20T01:10:00.000Z",
        },
      };
    });
    const dismissRes = await dismissSilentInPlaceHandoff(deps, { agentId: "main-b1", expectedTurnId: "t3" });
    assert.equal(dismissRes.dismissed, true);
    assert.equal((await getSilentHandoffState(deps)).pendingInPlace.length, 0);

    // 用量回落 < 85% 自动清理
    await store.updateAgentState("main-b1", (prev) => ({
      ...prev,
      pendingSilentInPlace: {
        mode: "compact_resume",
        strategy: "auto",
        sourceTurnId: "t4",
        sourceProvider: "antigravity",
        sourceModel: "gemini-4-neon",
        sourceModeId: "default",
        sourceThinkingOptionId: "high",
        targetProvider: "antigravity",
        targetModel: "gemini-4-neon",
        targetModeId: "default",
        resolvedProviderModel: "antigravity/gemini-4-neon",
        usedTokens: 280_000,
        handoffThreshold: 250_000,
        handoffFilePath: "/tmp/h4.md",
        fullTranscriptPath: null,
        resumePrompt: "resume",
        compactMessageId: "c4",
        resumeMessageId: "r4",
        createdAt: "2026-12-20T01:10:00.000Z",
      },
    }));
    mainState.snapshot = { ...mainSnap, lastUsage: { contextWindowUsedTokens: 150_000 } };
    mainState.timeline.push(makeEntry(5, "t5", { type: "user_message", text: "低水位回合" }));
    await handleAgentTurnAfter(deps, makeTurnEvent(mainState.snapshot, "t5"), paseo);
    assert.equal((await getSilentHandoffState(deps)).pendingInPlace.length, 0);

    // 归档自动清理
    await store.updateAgentState("main-b1", (prev) => ({
      ...prev,
      pendingSilentInPlace: {
        mode: "compact_resume",
        strategy: "auto",
        sourceTurnId: "t6",
        sourceProvider: "antigravity",
        sourceModel: "gemini-4-neon",
        sourceModeId: "default",
        sourceThinkingOptionId: "high",
        targetProvider: "antigravity",
        targetModel: "gemini-4-neon",
        targetModeId: "default",
        resolvedProviderModel: "antigravity/gemini-4-neon",
        usedTokens: 280_000,
        handoffThreshold: 250_000,
        handoffFilePath: "/tmp/h6.md",
        fullTranscriptPath: null,
        resumePrompt: "resume",
        compactMessageId: "c6",
        resumeMessageId: "r6",
        createdAt: "2026-12-20T01:10:00.000Z",
      },
    }));
    await handleAgentArchiveAfter(deps, "main-b1");
    assert.equal((await getSilentHandoffState(deps)).pendingInPlace.length, 0);
  });

  it("auto preflight failure falls back to A1 silent new session, while in-place failure writes failed card without creating session", async () => {
    const dir = await makeTempDir("ch-b1-fb-");
    const store = new HandoffStateStore(dir);
    const makeSnap = (id: string): AgentSnapshotLike => ({
      id,
      provider: "legacy",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "回退测试",
      currentModeId: "default",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 280_000 },
      archivedAt: null,
      activeTurn: null,
    });
    const autoSnap = makeSnap("main-auto-fb");
    const inPlaceSnap = makeSnap("main-ip-fail");
    const { paseo, created, agents } = createMockPaseo({
      agents: {
        "main-auto-fb": {
          snapshot: autoSnap,
          timeline: [
            makeEntry(1, "t1", { type: "user_message", text: "hi" }),
            makeEntry(2, "t1", { type: "assistant_message", text: "上轮回复全文" }),
          ],
          commands: [], // 无 compact 命令 -> 原地不可用
          sentMessages: [],
          appendedItems: [],
          archived: false,
        },
        "main-ip-fail": {
          snapshot: inPlaceSnap,
          timeline: [makeEntry(1, "t1", { type: "user_message", text: "hi" })],
          commands: [], // 无 compact 命令 -> 原地不可用
          sentMessages: [],
          appendedItems: [],
          archived: false,
        },
      },
    });

    // 1. strategy="auto" -> 干净回退 A1（静默新建 + 上轮回复卡片，0 sendPrompt）
    await handleAgentTurnAfter(
      { store, env: {}, thresholdEnvFile: null, getSettings: () => ({ ...DEFAULT_SETTINGS, silentMainHandoff: true, mainHandoffStrategy: "auto" }) },
      makeTurnEvent(autoSnap, "t1"),
      paseo,
    );
    assert.equal(created.length, 1);
    assert.equal(agents["new-agent-1"]!.sentMessages.length, 0);
    assert.equal(agents["new-agent-1"]!.appendedItems.some((i) => i.kind === HANDOFF_PREVIOUS_REPLY_KIND), true);

    // 2. strategy="in-place" -> 写 failed 卡片，绝不新建会话
    await handleAgentTurnAfter(
      { store, env: {}, thresholdEnvFile: null, getSettings: () => ({ ...DEFAULT_SETTINGS, silentMainHandoff: true, mainHandoffStrategy: "in-place" }) },
      makeTurnEvent(inPlaceSnap, "t1"),
      paseo,
    );
    assert.equal(created.length, 1);
    const failedCard = agents["main-ip-fail"]!.appendedItems.find((i) => i.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
    assert.ok(failedCard);
    assert.equal(failedCard.data.status, "failed");
  });

  it("clears stale pendingSilentInPlace from t1 and broadcasts when t2 preflight fails under in-place strategy", async () => {
    const dir = await makeTempDir("ch-b1-stale-clear-");
    const store = new HandoffStateStore(dir);
    let broadcastCount = 0;

    // 1) compact_resume 场景：t1 成功进入 ready，t2 仍超阈值但 /compact 不可用 -> 清理 t1 pending 并广播，后续用 t1 执行返回 not_found
    const compactSnap: AgentSnapshotLike = {
      id: "main-b1-compact-stale",
      provider: "legacy",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "B1 compact 失败清理",
      currentModeId: "default",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 280_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const compactState: MockAgentState = {
      snapshot: compactSnap,
      timeline: [
        makeEntry(1, "t1", { type: "user_message", text: "第一轮" }),
        makeEntry(2, "t1", { type: "assistant_message", text: "第一轮完成" }),
      ],
      commands: [{ name: "compact", kind: "command" }],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    // 2) native_switch 场景：t1 成功进入 ready，t2 目标 Provider 不可用 -> 清理 t1 pending 并广播，后续用 t1 执行返回 not_found
    const switchSnap: AgentSnapshotLike = {
      id: "main-b1-switch-stale",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "B1 switch 失败清理",
      currentModeId: "default",
      thinkingOptionId: "high",
      persistence: { sessionId: "sess-switch-1" },
      labels: {},
      lastUsage: { contextWindowUsedTokens: 280_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const switchState: MockAgentState = {
      snapshot: switchSnap,
      timeline: [
        makeEntry(1, "t1", { type: "user_message", text: "第一轮" }),
        makeEntry(2, "t1", { type: "assistant_message", text: "第一轮完成" }),
      ],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const availableProviders = [{ provider: "codex", available: true }];
    const { paseo } = createMockPaseo({
      agents: {
        "main-b1-compact-stale": compactState,
        "main-b1-switch-stale": switchState,
      },
      availableProviders,
      providerModes: { codex: [{ id: "auto" }, { id: "default" }] },
      providerModels: { codex: [{ id: "gpt-6.3-astra", isSelectable: true, thinkingOptions: [{ id: "high" }] }] },
    });

    const compactDeps: HandoffEngineDeps = {
      store,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({ ...DEFAULT_SETTINGS, silentMainHandoff: true, mainHandoffStrategy: "in-place" }),
      onSilentHandoffStateChange: () => { broadcastCount += 1; },
    };

    // t1 进入 B1 compact_resume ready
    await handleAgentTurnAfter(compactDeps, makeTurnEvent(compactSnap, "t1"), paseo);
    assert.equal((await store.getAgentState("main-b1-compact-stale")).pendingSilentInPlace?.sourceTurnId, "t1");
    const revAfterT1 = (await getSilentHandoffState(compactDeps)).revision;
    assert.ok(revAfterT1 >= 1);

    // 用户直接按 Enter 跑出高水位 t2，且 /compact 不可用 -> 预检失败，必须清理 t1 的 pendingSilentInPlace 并触发广播
    const broadcastsBeforeCompactFail = broadcastCount;
    compactState.commands = [];
    compactState.timeline.push(makeEntry(3, "t2", { type: "user_message", text: "直接按 Enter 的新问题" }));
    compactState.timeline.push(makeEntry(4, "t2", { type: "assistant_message", text: "第二轮回复" }));
    await handleAgentTurnAfter(compactDeps, makeTurnEvent(compactSnap, "t2"), paseo);

    assert.equal((await store.getAgentState("main-b1-compact-stale")).pendingSilentInPlace, undefined);
    assert.ok(broadcastCount > broadcastsBeforeCompactFail, "t2 preflight failure must broadcast state change");
    const snapAfterCompactFail = await getSilentHandoffState(compactDeps);
    assert.equal(snapAfterCompactFail.pendingInPlace.length, 0);
    assert.ok(snapAfterCompactFail.revision > revAfterT1, "clearing stale pendingSilentInPlace must bump revision");
    const staleExecCompact = await executeSilentInPlaceHandoff(
      compactDeps,
      { agentId: "main-b1-compact-stale", expectedTurnId: "t1", userMessage: "执行旧摘要" },
      paseo,
    );
    assert.equal(staleExecCompact.ok, false);
    if (!staleExecCompact.ok) assert.equal(staleExecCompact.code, "not_found");

    // native_switch 场景：t1 进入 ready
    const switchDeps: HandoffEngineDeps = {
      store,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        silentMainHandoff: true,
        mainHandoffStrategy: "in-place",
        mainHandoffProviderModel: "codex/gpt-6.3-astra",
        mainHandoffThinkingOptionId: "high",
      }),
      executeInPlaceSwitch: async () => ({
        ok: true as const,
        deliveryStatus: "queued" as const,
        outcome: { ok: true, agent: { id: "main-b1-switch-stale", provider: "codex", model: "gpt-6.3-astra" } },
      }) as Awaited<ReturnType<NonNullable<HandoffEngineDeps["executeInPlaceSwitch"]>>>,
      onSilentHandoffStateChange: () => { broadcastCount += 1; },
    };

    await handleAgentTurnAfter(switchDeps, makeTurnEvent(switchSnap, "t1"), paseo);
    assert.equal((await store.getAgentState("main-b1-switch-stale")).pendingSilentInPlace?.sourceTurnId, "t1");

    // t2 高水位下目标 Provider 不可用 -> 预检失败，清理 t1 pending 并广播，后续用 t1 执行返回 not_found
    const broadcastsBeforeSwitchFail = broadcastCount;
    availableProviders[0]!.available = false;
    switchState.timeline.push(makeEntry(3, "t2", { type: "user_message", text: "直接按 Enter 的第二轮" }));
    switchState.timeline.push(makeEntry(4, "t2", { type: "assistant_message", text: "第二轮回复" }));
    await handleAgentTurnAfter(switchDeps, makeTurnEvent(switchSnap, "t2"), paseo);

    assert.equal((await store.getAgentState("main-b1-switch-stale")).pendingSilentInPlace, undefined);
    assert.ok(broadcastCount > broadcastsBeforeSwitchFail, "native_switch t2 preflight failure must broadcast state change");
    const staleExecSwitch = await executeSilentInPlaceHandoff(
      switchDeps,
      { agentId: "main-b1-switch-stale", expectedTurnId: "t1", userMessage: "执行旧摘要" },
      paseo,
    );
    assert.equal(staleExecSwitch.ok, false);
    if (!staleExecSwitch.ok) assert.equal(staleExecSwitch.code, "not_found");
  });
});

describe("Exception invariants: subagent & 350K mid-turn protection auto-continue even when silentMainHandoff=true", () => {
  it("auto-continues subagent and 350K mid-turn canceled main session immediately", async () => {
    const dir = await makeTempDir("ch-inv-");
    const store = new HandoffStateStore(dir);
    const tracker = new MidTurnHandoffTracker();

    const subSnap: AgentSnapshotLike = {
      id: "sub-1",
      parentAgentId: "parent-1",
      provider: "legacy",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "[rd] 子任务",
      currentModeId: "default",
      labels: { "paseo.session-role": "subagent", "paseo.parent-agent-id": "parent-1" },
      lastUsage: { contextWindowUsedTokens: 210_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const midSnap: AgentSnapshotLike = {
      id: "main-mid",
      provider: "legacy",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "盘中强刹主会话",
      currentModeId: "default",
      labels: { "paseo.session-role": "main" },
      lastUsage: { contextWindowUsedTokens: 360_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const { paseo, agents } = createMockPaseo({
      agents: {
        "parent-1": { snapshot: { ...midSnap, id: "parent-1" }, timeline: [], commands: [], sentMessages: [], appendedItems: [], archived: false },
        "sub-1": {
          snapshot: subSnap,
          timeline: [makeEntry(1, "ts1", { type: "user_message", text: "继续修复" })],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
        },
        "main-mid": {
          snapshot: midSnap,
          timeline: [makeEntry(1, "tm1", { type: "user_message", text: "大扫描任务" })],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
        },
      },
    });
    const deps: HandoffEngineDeps = {
      store,
      midTurnTracker: tracker,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({ ...DEFAULT_SETTINGS, silentMainHandoff: true, mainHandoffStrategy: "new-session" }),
    };

    // 子会话即使 silentMainHandoff=true 也立即自动发送接力 Prompt
    await handleAgentTurnAfter(deps, makeTurnEvent(subSnap, "ts1", "completed"), paseo);
    assert.equal(agents["new-agent-1"]!.sentMessages.length, 1);

    // 主会话 350K 盘中强刹（canceled + midTurn pending）立即自动发送接力 Prompt，并清理旧 pendingSilentInPlace
    await store.updateAgentState("main-mid", (prev) => ({
      ...prev,
      pendingSilentInPlace: {
        mode: "compact_resume",
        strategy: "auto",
        sourceTurnId: "tm0",
        sourceProvider: "legacy",
        sourceModel: "gemini-4-neon",
        sourceModeId: "default",
        sourceThinkingOptionId: null,
        targetProvider: "legacy",
        targetModel: "gemini-4-neon",
        targetModeId: "default",
        resolvedProviderModel: "legacy/gemini-4-neon",
        usedTokens: 280_000,
        handoffThreshold: 250_000,
        handoffFilePath: "/tmp/old.md",
        fullTranscriptPath: null,
        resumePrompt: "old",
        compactMessageId: "c0",
        resumeMessageId: "r0",
        createdAt: "2026-12-20T01:00:00.000Z",
      },
    }));
    tracker.setPending("main-mid", {
      turnKey: "tm1",
      turnId: "tm1",
      usedTokens: 360_000,
      handoffThreshold: 250_000,
      requestedAtMs: Date.now(),
    });
    await handleAgentTurnAfter(deps, makeTurnEvent(midSnap, "tm1", "canceled"), paseo);
    assert.equal(agents["new-agent-2"]!.sentMessages.length, 1);
    assert.equal((await store.getAgentState("main-mid")).pendingSilentInPlace, undefined);
  });
});

describe("Client silent-handoff controller: A1 auto-attach & B1 composer pills + zero Node imports", () => {
  it("A1 auto-attaches without overwriting user draft or stealing focus; B1 enforces attachment block, draft-change guard, and dismiss", async () => {
    type MutableMockComposer = {
      context: "agent";
      prompt: string;
      attachments: Array<{ sourceId: string; item: { id: string; identifier: string; title: string; url: string; text: string; resourceType: string } }>;
      focusedCount: number;
      setPrompt: (text: string) => void;
      addAttachment: (att: { sourceId: string; item: { id: string; identifier: string; title: string; url: string; text: string; resourceType: string } }) => void;
      focus: () => Promise<void>;
      agent: { provider: string; model: string };
    };
    const composers = new Map<string, MutableMockComposer>();
    const makeComposer = (agentId: string, prompt = "") => {
      const comp: MutableMockComposer = {
        context: "agent",
        prompt,
        attachments: [],
        focusedCount: 0,
        setPrompt(text: string) { comp.prompt = text; },
        addAttachment(att) { comp.attachments = [...comp.attachments, att]; },
        async focus() { comp.focusedCount += 1; },
        agent: { provider: "antigravity", model: "gemini-4-neon" },
      };
      composers.set(agentId, comp);
      return comp;
    };

    const newComp = makeComposer("succ-1", "用户已有草稿不能被覆盖");
    const inPlaceComp = makeComposer("main-1", "");
    const pills = new Map<string, { label?: string; onPress?: () => void; removed?: boolean }>();
    const toasts: Array<{ message: string; variant?: string }> = [];
    let rpcCalls: Array<{ name: string; input: unknown }> = [];
    let executeHandler: (input: unknown) => Promise<unknown> = async () => ({ ok: true, agentId: "main-1", mode: "native_switch" });
    let subPush: ((s: SilentHandoffStateSnapshot) => void) | null = null;
    const bridgeHolder: { fn: ((props: { workspaceId: string; agentId: string }) => null) | null } = { fn: null };

    const client = {
      paseo: {
        agents: {
          list: async () => ({
            entries: [
              { agent: { id: "main-1", workspaceId: "ws-1", status: "idle", archivedAt: null } },
              { agent: { id: "succ-1", workspaceId: "ws-1", status: "idle", archivedAt: null } },
            ],
          }),
        },
      },
      composers: ({ agentId }: { agentId?: string }) => (agentId && composers.has(agentId) ? [composers.get(agentId)!] : []),
      addComposerPill: ({ id, agentId, button }: { id: string; agentId: string; button: { label?: string; behavior?: { onPress?: () => void } } }) => {
        const key = `${agentId}:${id}`;
        pills.set(key, { label: button.label, onPress: button.behavior?.onPress, removed: false });
        return {
          update(next: { label?: string; behavior?: { onPress?: () => void } }) {
            const cur = pills.get(key) ?? {};
            pills.set(key, { ...cur, label: next.label ?? cur.label, onPress: next.behavior?.onPress ?? cur.onPress });
          },
          remove() {
            const cur = pills.get(key);
            if (cur) cur.removed = true;
            pills.delete(key);
          },
        };
      },
      addComposerItem: () => () => undefined,
      addComposerPillItem: ({ Component }: { Component: (props: { workspaceId: string; agentId: string }) => null }) => {
        bridgeHolder.fn = Component;
        return () => undefined;
      },
      subscribe: (_contract: unknown, _input: unknown, onEvent: (s: SilentHandoffStateSnapshot) => void) => {
        subPush = onEvent;
        return Object.assign(() => undefined, { ready: Promise.resolve(), release: async () => undefined });
      },
      rpc: async (contract: { name: string }, input: unknown) => {
        rpcCalls.push({ name: contract.name, input });
        if (contract.name === getSilentHandoffStateRpc.name) {
          return { epochId: "epoch-1", revision: 0, pendingNewSessions: [], pendingInPlace: [] };
        }
        if (contract.name === executeSilentInPlaceHandoffRpc.name) {
          return executeHandler(input);
        }
        if (contract.name === dismissSilentInPlaceHandoffRpc.name) {
          return { ok: true, dismissed: true };
        }
        return {};
      },
    } as unknown as SilentHandoffClient;

    const ctrl = registerSilentHandoffContributions(client, {
      attachTimeoutMs: 50,
      attachRetryDelaysMs: [10],
      hooks: {
        useComposers: ((selector: { agentId?: string }) =>
          selector.agentId && composers.has(selector.agentId)
            ? [composers.get(selector.agentId)!]
            : []) as unknown as NonNullable<Parameters<typeof registerSilentHandoffContributions>[1]>["hooks"] extends { useComposers?: infer C } ? C : never,
        useSettings: (() => ({
          status: "ready",
          revision: "1",
          values: { ...DEFAULT_SETTINGS, silentMainHandoff: true },
          saving: false,
          saveError: null,
          save: async () => true,
          reset: async () => true,
          reload: async () => undefined,
        })) as unknown as NonNullable<Parameters<typeof registerSilentHandoffContributions>[1]>["hooks"] extends { useSettings?: infer S } ? S : never,
        useToast: () => ({
          show: (message, opts) => { toasts.push({ message, variant: opts?.variant }); },
          error: (message) => { toasts.push({ message, variant: "error" }); },
        }),
        useEffect: (fn) => { fn(); },
      },
    });

    // 挂载 bridge 以绑定 toast 与 workspaceId
    assert.ok(bridgeHolder.fn);
    bridgeHolder.fn({ workspaceId: "ws-1", agentId: "main-1" });

    // 推送 A1 + B1 快照
    subPush!({
      epochId: "epoch-1",
      revision: 1,
      pendingNewSessions: [
        {
          successorId: "succ-1",
          sourceAgentId: "main-0",
          handoffFilePath: "/tmp/h.md",
          attachmentItem: {
            id: `${FORK_CONTEXT_SOURCE_ID}:succ-1`,
            identifier: "fork-succ",
            title: "[Handoff] 标题",
            url: "https://paseo.local/x",
            text: "上下文内容",
            resourceType: "context-handoff-fork-context",
          },
          createdAt: "2026-12-20T01:00:00.000Z",
        },
      ],
      pendingInPlace: [
        {
          agentId: "main-1",
          mode: "native_switch",
          sourceTurnId: "t1",
          targetProviderModel: "codex/gpt-6.3-astra",
          usedTokens: 280_000,
          handoffFilePath: "/tmp/h.md",
          createdAt: "2026-12-20T01:00:00.000Z",
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));

    // A1: 附件已预挂、不覆盖草稿、不抢焦、重复推送幂等去重
    assert.equal(newComp.attachments.length, 1);
    assert.equal(newComp.attachments[0]!.item.id, `${FORK_CONTEXT_SOURCE_ID}:succ-1`);
    assert.equal(newComp.prompt, "用户已有草稿不能被覆盖");
    assert.equal(newComp.focusedCount, 0);

    // B1: 空草稿显示「原地交接并继续」，输入文字后切换为「原地交接并发送」
    assert.equal(pills.get(`main-1:${SILENT_IN_PLACE_PILL_ID}`)?.label, "原地交接并继续");
    inPlaceComp.prompt = "帮我继续查 bug";
    bridgeHolder.fn({ workspaceId: "ws-1", agentId: "main-1" });
    assert.equal(pills.get(`main-1:${SILENT_IN_PLACE_PILL_ID}`)?.label, "原地交接并发送");

    // B1 附件防丢：草稿带附件时拦截并 Toast 提示，0 次 RPC
    inPlaceComp.attachments = [
      { sourceId: "file", item: { id: "f1", identifier: "f1", title: "a.ts", url: "file:///a.ts", text: "x", resourceType: "file" } },
    ];
    rpcCalls = [];
    await pills.get(`main-1:${SILENT_IN_PLACE_PILL_ID}`)?.onPress?.();
    assert.equal(rpcCalls.filter((c) => c.name === executeSilentInPlaceHandoffRpc.name).length, 0);
    assert.ok(toasts.some((t) => t.message.includes("暂不支持携带草稿附件")));
    assert.equal(inPlaceComp.attachments.length, 1);

    // 移除附件后：模拟等待期间用户修改草稿 -> RPC 成功后保留用户新草稿不被清空！
    inPlaceComp.attachments = [];
    executeHandler = async () => {
      inPlaceComp.prompt = "等待期间用户改写的新草稿";
      return { ok: true, agentId: "main-1", mode: "native_switch" };
    };
    await pills.get(`main-1:${SILENT_IN_PLACE_PILL_ID}`)?.onPress?.();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(inPlaceComp.prompt, "等待期间用户改写的新草稿");
    assert.equal(pills.has(`main-1:${SILENT_IN_PLACE_PILL_ID}`), false);

    // 重新推入 B1 并测试未修改草稿时成功清空
    inPlaceComp.prompt = "原样发送";
    subPush!({
      epochId: "epoch-1",
      revision: 2,
      pendingNewSessions: [],
      pendingInPlace: [
        {
          agentId: "main-1",
          mode: "native_switch",
          sourceTurnId: "t2",
          targetProviderModel: "codex/gpt-6.3-astra",
          usedTokens: 280_000,
          handoffFilePath: "/tmp/h2.md",
          createdAt: "2026-12-20T01:02:00.000Z",
        },
      ],
    });
    executeHandler = async () => ({ ok: true, agentId: "main-1", mode: "native_switch" });
    await pills.get(`main-1:${SILENT_IN_PLACE_PILL_ID}`)?.onPress?.();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(inPlaceComp.prompt, "");

    // 重新推入 B1 并测试「忽略」Pill
    subPush!({
      epochId: "epoch-1",
      revision: 3,
      pendingNewSessions: [],
      pendingInPlace: [
        {
          agentId: "main-1",
          mode: "compact_resume",
          sourceTurnId: "t3",
          targetProviderModel: "legacy/gemini-4-neon",
          usedTokens: 280_000,
          handoffFilePath: "/tmp/h3.md",
          createdAt: "2026-12-20T01:03:00.000Z",
        },
      ],
    });
    await pills.get(`main-1:${SILENT_IN_PLACE_DISMISS_PILL_ID}`)?.onPress?.();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pills.has(`main-1:${SILENT_IN_PLACE_PILL_ID}`), false);
    assert.ok(rpcCalls.some((c) => c.name === dismissSilentInPlaceHandoffRpc.name));

    ctrl.dispose();
  });

  it("ignores older subscription snapshot after newer initial RPC and switches baseline on new server epochId", async () => {
    const subHolder: { push: ((s: SilentHandoffStateSnapshot) => void) | null } = { push: null };
    const makeNewEntry = (successorId: string) => ({
      successorId,
      sourceAgentId: "main-0",
      handoffFilePath: `/tmp/${successorId}.md`,
      attachmentItem: {
        id: `${FORK_CONTEXT_SOURCE_ID}:${successorId}`,
        identifier: `fork-${successorId}`,
        title: `[Handoff] ${successorId}`,
        url: `https://paseo.local/forks/${successorId}`,
        text: "上下文内容",
        resourceType: "context-handoff-fork-context",
      },
      createdAt: "2026-12-20T01:00:00.000Z",
    });

    const client = {
      paseo: { agents: { list: async () => ({ entries: [] }) } },
      composers: () => [],
      addComposerPill: () => ({ update() {}, remove() {} }),
      addComposerItem: () => () => undefined,
      subscribe: (_contract: unknown, _input: unknown, onEvent: (s: SilentHandoffStateSnapshot) => void) => {
        subHolder.push = onEvent;
        return Object.assign(() => undefined, { ready: Promise.resolve(), release: async () => undefined });
      },
      rpc: async (contract: { name: string }) => {
        if (contract.name === getSilentHandoffStateRpc.name) {
          // 初始 RPC 先返回较新快照（revision: 2，含 succ-new）
          return {
            epochId: "epoch-1",
            revision: 2,
            pendingNewSessions: [makeNewEntry("succ-new")],
            pendingInPlace: [],
          };
        }
        return {};
      },
    } as unknown as SilentHandoffClient;

    const ctrl = registerSilentHandoffContributions(client, {
      attachTimeoutMs: 20,
      attachRetryDelaysMs: [5],
    });
    // 等待初始 RPC 返回并应用
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(ctrl.hasPendingNewSession("succ-new"), true);

    // 1) 订阅稍后推送同 epoch 的旧空快照（revision: 1）-> 必须忽略，不得覆盖丢失 succ-new
    assert.ok(subHolder.push);
    subHolder.push({
      epochId: "epoch-1",
      revision: 1,
      pendingNewSessions: [],
      pendingInPlace: [],
    });
    assert.equal(ctrl.hasPendingNewSession("succ-new"), true);

    // 2) 服务端热重载产生新 epochId（revision: 0）-> 正常切换基线并更新状态
    subHolder.push({
      epochId: "epoch-2",
      revision: 0,
      pendingNewSessions: [makeNewEntry("succ-after-reload")],
      pendingInPlace: [],
    });
    assert.equal(ctrl.hasPendingNewSession("succ-new"), false);
    assert.equal(ctrl.hasPendingNewSession("succ-after-reload"), true);

    // 3) 已退休旧 epochId 即使携带更高 revision 也不得反序覆盖新 epoch
    subHolder.push({
      epochId: "epoch-1",
      revision: 99,
      pendingNewSessions: [],
      pendingInPlace: [],
    });
    assert.equal(ctrl.hasPendingNewSession("succ-after-reload"), true);

    ctrl.dispose();
  });

  it("Default auto-continue mode (silentMainHandoff=false): in-place auto-switches with anti-repetition prompt and no previous-reply card", async () => {
    const dir = await makeTempDir("ch-auto-inplace-");
    const store = new HandoffStateStore(dir);
    const switches: Array<Record<string, unknown>> = [];
    const mainSnap: AgentSnapshotLike = {
      id: "main-auto-ip",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "默认自动原地交接",
      currentModeId: "default",
      thinkingOptionId: "high",
      persistence: { sessionId: "sess-auto-1" },
      labels: {},
      lastUsage: { contextWindowUsedTokens: 280_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const mainState: MockAgentState = {
      snapshot: mainSnap,
      timeline: [
        makeEntry(1, "t1", { type: "user_message", text: "检查待办并汇报方案" }),
        makeEntry(2, "t1", { type: "assistant_message", text: "已给出 A/B 两个方案，请您选择。" }),
      ],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const scheduledSwitchFns: Array<() => void> = [];
    const scheduler = new ArchiveScheduler({
      setTimeoutFn: (fn) => {
        scheduledSwitchFns.push(fn);
        return scheduledSwitchFns.length;
      },
      clearTimeoutFn: () => undefined,
    });
    let resolveSwitch!: () => void;
    const switchDone = new Promise<void>((resolve) => {
      resolveSwitch = resolve;
    });
    const { paseo, created } = createMockPaseo({
      agents: { "main-auto-ip": mainState },
      availableProviders: [{ provider: "codex", available: true }],
      providerModes: { codex: [{ id: "auto" }, { id: "default" }] },
      providerModels: { codex: [{ id: "gpt-6.3-astra", isSelectable: true, thinkingOptions: [{ id: "high" }] }] },
    });
    const deps: HandoffEngineDeps = {
      store,
      scheduler,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        mainHandoffStrategy: "auto",
        mainHandoffProviderModel: "codex/gpt-6.3-astra",
        mainHandoffThinkingOptionId: "high",
      }),
      executeInPlaceSwitch: async (_id, params) => {
        switches.push(params as unknown as Record<string, unknown>);
        resolveSwitch();
        return {
          ok: true as const,
          deliveryStatus: "queued" as const,
          outcome: { ok: true, agent: { id: "main-auto-ip", provider: params.provider, model: params.model } },
        } as Awaited<ReturnType<NonNullable<HandoffEngineDeps["executeInPlaceSwitch"]>>>;
      },
    };

    await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t1"), paseo);
    // 立即排入自动原地切换回调（非 status=ready 停滞），触发后立即执行 executeInPlaceSwitch
    assert.equal(scheduledSwitchFns.length, 1);
    scheduledSwitchFns[0]!();
    await switchDone;

    // 立即自动调用 switchAgentProvider（executeInPlaceSwitch），0 次 status=ready 停滞，不新建会话，不贴上轮回复卡
    assert.equal(switches.length, 1);
    assert.equal(created.length, 0);
    assert.equal(
      mainState.appendedItems.filter((i) => i.kind === IN_PLACE_HANDOFF_NOTICE_KIND && i.data.status === "ready").length,
      0,
    );
    assert.equal(
      mainState.appendedItems.filter((i) => i.kind === HANDOFF_PREVIOUS_REPLY_KIND).length,
      0,
    );
    const sentPrompt = String(switches[0]!.text);
    assert.ok(sentPrompt.includes("无需等用户输入「继续」"));
    assert.ok(sentPrompt.includes("严禁把上一轮已经汇报过的结论、表格、分析或选项再复述发送一遍"));
    assert.ok(sentPrompt.includes("已完成上下文交接，请直接回复或确认上一轮内容。"));
    scheduler.dispose();
  });

  it("Default auto-continue mode (silentMainHandoff=false): new-session auto-sends prompt and appends redacted <=56KB previous-reply card idempotently", async () => {
    const dir = await makeTempDir("ch-auto-new-");
    const store = new HandoffStateStore(dir);
    const mainSnap: AgentSnapshotLike = {
      id: "main-auto-new",
      provider: "legacy",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "默认自动新建接力",
      currentModeId: "auto",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 280_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const hugeReply = `## 上轮完整回复\n秘钥 sk-proj-8888888888abcdefghijklm\n` + '🚀中文\\"\\\n测试😀'.repeat(5000);
    const mainState: MockAgentState = {
      snapshot: mainSnap,
      timeline: [
        makeEntry(1, "t1", { type: "user_message", text: "请给出方案" }),
        makeEntry(2, "t1", { type: "assistant_message", text: hugeReply }),
      ],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const { paseo, created, agents } = createMockPaseo({ agents: { "main-auto-new": mainState } });
    const deps: HandoffEngineDeps = {
      store,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({ ...DEFAULT_SETTINGS, mainHandoffStrategy: "new-session" }),
    };

    await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t1"), paseo);

    assert.equal(created.length, 1);
    const succ = agents["new-agent-1"]!;
    // 立即自动调用 sendPrompt 且包含智能防复述与自动继续指令
    assert.equal(succ.sentMessages.length, 1);
    assert.ok(succ.sentMessages[0]!.text.includes("无需等用户输入「继续」"));
    assert.ok(succ.sentMessages[0]!.text.includes("严禁把上一轮已经汇报过的结论、表格、分析或选项再复述发送一遍"));

    // 新会话时间线包含 incoming 通知卡 + 脱敏且 <=56KB JSON 的上一轮回复卡
    assert.equal(succ.appendedItems.length, 2);
    assert.equal(succ.appendedItems[0]!.kind, HANDOFF_NOTICE_KIND);
    assert.equal(succ.appendedItems[0]!.data.direction, "incoming");
    assert.equal(succ.appendedItems[1]!.kind, HANDOFF_PREVIOUS_REPLY_KIND);
    const prevCard = succ.appendedItems[1]!.data;
    const prevCardJsonBytes = Buffer.byteLength(JSON.stringify(prevCard), "utf8");
    assert.ok(prevCardJsonBytes <= HANDOFF_PREVIOUS_REPLY_MAX_JSON_BYTES);
    assert.ok(!String(prevCard.replyText).includes("sk-proj-8888888888abcdefghijklm"));
    assert.ok(String(prevCard.replyText).includes("## 上轮完整回复"));
    assert.equal(prevCard.truncated, true);

    // 幂等校验：再次收到同回合/恢复不重复创建也不重复追加上一轮回复卡
    await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t1"), paseo);
    assert.equal(created.length, 1);
    assert.equal(succ.sentMessages.length, 1);
    assert.equal(succ.appendedItems.filter((i) => i.kind === HANDOFF_PREVIOUS_REPLY_KIND).length, 1);
  });

  it("Default auto-continue mode (silentMainHandoff=false): returns empty getSilentHandoffState, clears residual pendingSilentInPlace, and removes mounted client pills", async () => {
    const dir = await makeTempDir("ch-auto-clear-");
    const store = new HandoffStateStore(dir);
    let broadcastCount = 0;

    // 模拟之前在 silentMainHandoff=true 状态下遗留的 pendingSilentInPlace 与 pendingSilentNewSession
    await store.updateAgentState("main-stale-1", (prev) => ({
      ...prev,
      pendingSilentInPlace: {
        mode: "compact_resume",
        strategy: "auto",
        sourceTurnId: "t0",
        sourceProvider: "legacy",
        sourceModel: "gemini-4-neon",
        sourceModeId: "default",
        sourceThinkingOptionId: null,
        targetProvider: "legacy",
        targetModel: "gemini-4-neon",
        targetModeId: "default",
        resolvedProviderModel: "legacy/gemini-4-neon",
        usedTokens: 290_000,
        handoffThreshold: 250_000,
        handoffFilePath: "/tmp/old.md",
        fullTranscriptPath: null,
        resumePrompt: "old",
        compactMessageId: "c0",
        resumeMessageId: "r0",
        createdAt: "2026-12-20T01:00:00.000Z",
      },
    }));
    await store.updateAgentState("succ-stale-1", (prev) => ({
      ...prev,
      pendingSilentNewSession: {
        successorId: "succ-stale-1",
        sourceAgentId: "main-stale-0",
        sourceTurnId: "t0",
        handoffFilePath: "/tmp/old2.md",
        fullTranscriptPath: null,
        resumePrompt: "old2",
        resumeMessageId: "r2",
        attachmentItem: {
          id: `${FORK_CONTEXT_SOURCE_ID}:succ-stale-1`,
          identifier: "f-stale",
          title: "stale",
          url: "https://paseo.local/stale",
          text: "ctx",
          resourceType: "context-handoff-fork-context",
        },
        createdAt: "2026-12-20T01:00:00.000Z",
      },
    }));

    const mainSnap: AgentSnapshotLike = {
      id: "main-stale-1",
      provider: "legacy",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "清理残留静默态",
      currentModeId: "default",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 290_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const { paseo, agents } = createMockPaseo({
      agents: {
        "main-stale-1": {
          snapshot: mainSnap,
          timeline: [
            makeEntry(1, "t1", { type: "user_message", text: "继续" }),
            makeEntry(2, "t1", { type: "assistant_message", text: "正在推进" }),
          ],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
        },
      },
    });
    const deps: HandoffEngineDeps = {
      store,
      env: {},
      thresholdEnvFile: null,
      getSettings: () => ({ ...DEFAULT_SETTINGS, mainHandoffStrategy: "new-session" }),
      onSilentHandoffStateChange: () => { broadcastCount += 1; },
    };

    // 1. silentMainHandoff=false 时 getSilentHandoffState 返回空列表，但保留 epochId 与 revision
    const snap = await getSilentHandoffState(deps);
    assert.equal(snap.epochId, store.silentStateEpochId);
    assert.equal(typeof snap.revision, "number");
    assert.ok(snap.revision >= 1);
    assert.deepEqual(snap.pendingNewSessions, []);
    assert.deepEqual(snap.pendingInPlace, []);

    // 2. runAgentTurnAfter 清理该会话残留 pendingSilentInPlace 并照常自动交接
    await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t1"), paseo);
    assert.equal((await store.getAgentState("main-stale-1")).pendingSilentInPlace, undefined);
    assert.ok(broadcastCount >= 1);
    assert.equal(agents["new-agent-1"]!.sentMessages.length, 1);

    // 3. 客户端控制器：当 silentMainHandoff 从 true 变为 false 时立即卸载已挂载的静默 Pill
    const pills = new Map<string, { label?: string }>();
    let currentSettings: ContextHandoffSettings = { ...DEFAULT_SETTINGS, silentMainHandoff: true };
    let subPush: ((s: SilentHandoffStateSnapshot) => void) | null = null;
    const bridgeHolder: { fn: ((props: { workspaceId: string; agentId: string }) => null) | null } = { fn: null };
    const comp = {
      context: "agent" as const,
      prompt: "",
      attachments: [],
      setPrompt() {},
      addAttachment() {},
      async focus() {},
      agent: { provider: "antigravity", model: "gemini-4-neon" },
    };
    const client = {
      paseo: {
        agents: {
          list: async () => ({
            entries: [{ agent: { id: "main-pill-1", workspaceId: "ws-1", status: "idle", archivedAt: null } }],
          }),
        },
      },
      composers: ({ agentId }: { agentId?: string }) => (agentId === "main-pill-1" ? [comp] : []),
      addComposerPill: ({ id, agentId, button }: { id: string; agentId: string; button: { label?: string } }) => {
        const key = `${agentId}:${id}`;
        pills.set(key, { label: button.label });
        return {
          update(next: { label?: string }) {
            pills.set(key, { label: next.label });
          },
          remove() {
            pills.delete(key);
          },
        };
      },
      addComposerItem: () => () => undefined,
      addComposerPillItem: ({ Component }: { Component: (props: { workspaceId: string; agentId: string }) => null }) => {
        bridgeHolder.fn = Component;
        return () => undefined;
      },
      subscribe: (_c: unknown, _i: unknown, onEvent: (s: SilentHandoffStateSnapshot) => void) => {
        subPush = onEvent;
        return Object.assign(() => undefined, { ready: Promise.resolve(), release: async () => undefined });
      },
      rpc: async () => ({ epochId: "e-1", revision: 0, pendingNewSessions: [], pendingInPlace: [] }),
    } as unknown as SilentHandoffClient;

    const ctrl = registerSilentHandoffContributions(client, {
      hooks: {
        useComposers: (() => [comp]) as unknown as NonNullable<Parameters<typeof registerSilentHandoffContributions>[1]>["hooks"] extends { useComposers?: infer C } ? C : never,
        useSettings: (() => ({
          status: "ready",
          revision: "1",
          values: currentSettings,
          saving: false,
          saveError: null,
          save: async () => true,
          reset: async () => true,
          reload: async () => undefined,
        })) as unknown as NonNullable<Parameters<typeof registerSilentHandoffContributions>[1]>["hooks"] extends { useSettings?: infer S } ? S : never,
        useToast: () => ({ show() {}, error() {} }),
        useEffect: (fn) => { fn(); },
      },
    });
    assert.ok(bridgeHolder.fn);
    bridgeHolder.fn({ workspaceId: "ws-1", agentId: "main-pill-1" });
    subPush!({
      epochId: "e-1",
      revision: 1,
      pendingNewSessions: [],
      pendingInPlace: [
        {
          agentId: "main-pill-1",
          mode: "native_switch",
          sourceTurnId: "t1",
          targetProviderModel: "codex/gpt-6.3-astra",
          usedTokens: 280_000,
          handoffFilePath: "/tmp/h.md",
          createdAt: "2026-12-20T01:00:00.000Z",
        },
      ],
    });
    assert.equal(pills.has(`main-pill-1:${SILENT_IN_PLACE_PILL_ID}`), true);

    // 将 silentMainHandoff 切回 false 后重新渲染 bridge -> 立即清掉所有静默 Pill
    currentSettings = { ...DEFAULT_SETTINGS, silentMainHandoff: false };
    bridgeHolder.fn({ workspaceId: "ws-1", agentId: "main-pill-1" });
    assert.equal(pills.has(`main-pill-1:${SILENT_IN_PLACE_PILL_ID}`), false);
    assert.equal(pills.has(`main-pill-1:${SILENT_IN_PLACE_DISMISS_PILL_ID}`), false);
    ctrl.dispose();
  });

  it("exposes triggerPendingInPlace & isInPlaceBusy sharing the same re-entrancy guard and attachment check", async () => {
    let executeRpcCalls = 0;
    const toasts: string[] = [];
    const comp = {
      context: "agent" as const,
      prompt: "请顺便把单测跑了",
      attachments: [{ sourceId: "file", item: { id: "a1" } }],
      setPrompt(v: string) {
        this.prompt = v;
      },
      addAttachment() {},
      async focus() {},
      agent: { provider: "antigravity", model: "gemini-4-neon" },
    };
    let subPush: ((s: SilentHandoffStateSnapshot) => void) | null = null;
    const bridgeHolder: { fn: ((props: { workspaceId: string; agentId: string }) => null) | null } = { fn: null };
    const client = {
      paseo: {
        agents: {
          list: async () => ({
            entries: [{ agent: { id: "main-card-1", workspaceId: "ws-1", status: "idle", archivedAt: null } }],
          }),
        },
      },
      composers: ({ agentId }: { agentId?: string }) => (agentId === "main-card-1" ? [comp] : []),
      addComposerPill: () => ({ update() {}, remove() {} }),
      addComposerItem: () => () => undefined,
      addComposerPillItem: ({ Component }: { Component: (props: { workspaceId: string; agentId: string }) => null }) => {
        bridgeHolder.fn = Component;
        return () => undefined;
      },
      subscribe: (_c: unknown, _i: unknown, onEvent: (s: SilentHandoffStateSnapshot) => void) => {
        subPush = onEvent;
        return Object.assign(() => undefined, { ready: Promise.resolve(), release: async () => undefined });
      },
      rpc: async (contract: { name: string }) => {
        if (contract.name === getSilentHandoffStateRpc.name) {
          return { epochId: "e-card", revision: 0, pendingNewSessions: [], pendingInPlace: [] };
        }
        if (contract.name === executeSilentInPlaceHandoffRpc.name) {
          executeRpcCalls += 1;
          return { ok: true, agentId: "main-card-1", mode: "native_switch" };
        }
        return { ok: true, dismissed: true };
      },
    } as unknown as SilentHandoffClient;

    let silentSettingEnabled = true;
    const ctrl = registerSilentHandoffContributions(client, {
      hooks: {
        useComposers: (() => [comp]) as unknown as NonNullable<Parameters<typeof registerSilentHandoffContributions>[1]>["hooks"] extends { useComposers?: infer C } ? C : never,
        useSettings: (() => ({
          status: "ready",
          revision: "1",
          values: { ...DEFAULT_SETTINGS, silentMainHandoff: silentSettingEnabled },
          saving: false,
          saveError: null,
          save: async () => true,
          reset: async () => true,
          reload: async () => undefined,
        })) as unknown as NonNullable<Parameters<typeof registerSilentHandoffContributions>[1]>["hooks"] extends { useSettings?: infer S } ? S : never,
        useToast: () => ({
          show(msg: string) { toasts.push(msg); },
          error(msg: string) { toasts.push(msg); },
        }),
        useEffect: (fn) => { fn(); },
      },
    });
    bridgeHolder.fn!({ workspaceId: "ws-1", agentId: "main-card-1" });
    subPush!({
      epochId: "e-card",
      revision: 1,
      pendingNewSessions: [],
      pendingInPlace: [
        {
          agentId: "main-card-1",
          mode: "native_switch",
          sourceTurnId: "t1",
          targetProviderModel: "codex/gpt-6.3-astra",
          usedTokens: 290_000,
          handoffFilePath: "/tmp/h.md",
          createdAt: "2026-12-20T01:00:00.000Z",
        },
      ],
    });
    assert.equal(ctrl.hasPendingInPlace("main-card-1"), true);
    assert.equal(ctrl.isInPlaceBusy("main-card-1"), false);

    // 存在草稿附件时直接拦截，不发 RPC 且保留 pending
    const blockedRes = await ctrl.triggerPendingInPlace("main-card-1");
    assert.equal(blockedRes.status, "blocked_attachments");
    assert.equal(executeRpcCalls, 0);
    assert.equal(ctrl.hasPendingInPlace("main-card-1"), true);
    assert.ok(toasts.some((m) => m.includes("暂不支持携带草稿附件")));

    // P2-4：在待切状态形成后关闭设置，再点触发应返回 disabled 并给出明确提示而非静默无反应
    silentSettingEnabled = false;
    bridgeHolder.fn!({ workspaceId: "ws-1", agentId: "main-card-1" });
    const disabledRes = await ctrl.triggerPendingInPlace("main-card-1");
    assert.equal(disabledRes.status, "disabled");
    assert.equal(executeRpcCalls, 0);
    assert.ok(toasts.some((m) => m.includes("当前已关闭")));

    // 重新启用设置并移除附件后触发 -> 执行同源 RPC、清空未变草稿并清除 pending
    silentSettingEnabled = true;
    bridgeHolder.fn!({ workspaceId: "ws-1", agentId: "main-card-1" });
    comp.attachments = [];
    const okRes = await ctrl.triggerPendingInPlace("main-card-1");
    assert.equal(okRes.status, "dispatched");
    assert.equal(executeRpcCalls, 1);
    assert.equal(comp.prompt, "");
    assert.equal(ctrl.hasPendingInPlace("main-card-1"), false);
    assert.equal(ctrl.isInPlaceBusy("main-card-1"), false);
    ctrl.dispose();
  });

  it("enforces zero Node/server imports across all client and shared modules", async () => {
    const filesToCheck = [
      "client/handoff-prompt-fold.tsx",
      "client/silent-handoff.tsx",
      "client/timeline-notice.tsx",
      "client/settings-screen.tsx",
      "shared/rpc.ts",
      "shared/timeline.ts",
      "shared/settings.ts",
      "index.client.tsx",
    ];
    const root = path.resolve(import.meta.dirname, "..");
    for (const rel of filesToCheck) {
      const content = await fs.readFile(path.join(root, rel), "utf8");
      assert.doesNotMatch(content, /from\s+["']node:/, `${rel} must not import node:*`);
      assert.doesNotMatch(content, /from\s+["']\.\.?\/server\//, `${rel} must not import server/*`);
      assert.doesNotMatch(content, /@getpaseo\/plugin\/server/, `${rel} must not import @getpaseo/plugin/server`);
    }
  });
});
