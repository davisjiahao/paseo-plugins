import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import {
  DEFAULT_SETTINGS,
  parseProviderModel,
  type ContextHandoffSettings,
} from "../shared/settings";
import { HANDOFF_NOTICE_KIND, HANDOFF_NOTICE_VERSION } from "../shared/timeline";
import {
  handleAgentTurnAfter,
  type AgentCreateOptionsLike,
  type AgentRefLike,
  type AgentSnapshotLike,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
import { redactSecrets } from "../server/redact";
import { HandoffStateStore } from "../server/state";
import type { TimelineEntryLike } from "../server/extractor";

const tempDirs: string[] = [];

async function makeTempStore(): Promise<HandoffStateStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "context-handoff-test-"));
  tempDirs.push(dir);
  return new HandoffStateStore(dir);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface MockAgentState {
  snapshot: AgentSnapshotLike;
  timeline: TimelineEntryLike[];
  commands: Array<{ name: string; kind: string }>;
  sentMessages: Array<{ text: string; options?: Record<string, unknown> }>;
  appendedItems: Array<{ type: "plugin"; id: string; kind: string; version: number; data: JsonValue }>;
  archived: boolean;
}

function createMockPaseo(options?: {
  agents?: Record<string, MockAgentState>;
  providerModels?: Record<string, Array<{ id: string; thinkingOptions?: Array<{ id: string }> }>>;
  providerModes?: Record<string, Array<{ id: string }>>;
  onCreate?: (opts: AgentCreateOptionsLike & { workspaceId?: string | null; cwd?: string }) => { id: string } | Promise<{ id: string }>;
}) {
  const agents = options?.agents ?? {};
  const creations: Array<AgentCreateOptionsLike & { workspaceId?: string | null; cwd?: string }> = [];
  let seq = 1;

  const makeRef = (id: string): AgentRefLike => {
    const getState = (): MockAgentState => {
      const found = agents[id];
      if (!found) throw new Error(`Agent not found: ${id}`);
      return found;
    };

    return {
      get archivedAt() {
        return getState().snapshot.archivedAt ?? null;
      },
      get activeTurn() {
        return getState().snapshot.activeTurn ?? null;
      },
      get lastUsage() {
        return getState().snapshot.lastUsage ?? null;
      },
      current() {
        return agents[id]?.snapshot ?? null;
      },
      async refresh() {
        const state = agents[id];
        return state ? { agent: state.snapshot } : null;
      },
      async commands() {
        return { commands: getState().commands };
      },
      timeline: {
        async refetch(req) {
          const state = getState();
          const limit = req?.limit ?? 100;
          const entries =
            req?.direction === "after"
              ? state.timeline.slice(0, limit)
              : state.timeline.slice(-limit);
          return {
            epoch: "epoch-1",
            hasOlder: false,
            startCursor: null,
            entries,
          };
        },
        async append(item) {
          getState().appendedItems.push(item);
          return { seq: 999, epoch: "epoch-1" };
        },
      },
      async send(text, sendOpts) {
        getState().sentMessages.push({ text, options: sendOpts as Record<string, unknown> });
      },
      async archive() {
        const state = getState();
        state.archived = true;
        state.snapshot = { ...state.snapshot, archivedAt: "2026-11-27T06:00:00.000Z" };
      },
    };
  };

  const paseo: PaseoServerLike = {
    agents: {
      ref: makeRef,
      async create(createOpts) {
        const payload = { ...createOpts, workspaceId: null };
        creations.push(payload);
        if (options?.onCreate) return options.onCreate(payload);
        return { id: `new-agent-${seq++}` };
      },
    },
    workspaces: {
      ref(workspaceId: string) {
        return {
          agents: {
            async create(createOpts) {
              const payload = { ...createOpts, workspaceId };
              creations.push(payload);
              if (options?.onCreate) return options.onCreate(payload);
              return { id: `new-agent-${seq++}` };
            },
          },
        };
      },
    },
    providers: {
      async listModels(provider: string) {
        return { models: options?.providerModels?.[provider] ?? [] };
      },
      async listModes(provider: string) {
        return { modes: options?.providerModes?.[provider] ?? [] };
      },
    },
  };

  return { paseo, creations, agents };
}

function makeTurnEntry(
  seqStart: number,
  turnId: string,
  item: AgentTimelineItem,
): TimelineEntryLike {
  return {
    seqStart,
    turnId,
    timestamp: "2026-11-27T05:50:00.000Z",
    item,
  };
}

function makeHookEvent(
  snapshot: AgentSnapshotLike,
  turnId: string,
  overrides?: Partial<TurnAfterEvent["agent"]>,
): TurnAfterEvent {
  return {
    agent: {
      id: snapshot.id,
      workspaceId: snapshot.workspaceId ?? null,
      parentAgentId: null,
      provider: snapshot.provider,
      cwd: snapshot.cwd,
      title: snapshot.title,
      background: false,
      metadata: {},
      ...overrides,
    },
    turnId,
    outcome: { kind: "completed" },
  };
}

describe("redactSecrets", () => {
  it("redacts API keys, bearer tokens, cookies, URL passwords and private keys", () => {
    const raw = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload",
      "Cookie: session_id=abc123; DIDI_COOKIES=secret-cookie-val",
      "https://alice:SuperSecretPass123@git.example.com/repo.git",
      "OPENAI_API_KEY=sk-proj-1234567890abcdef1234567890",
      "ghp_1234567890abcdefghij1234567890",
      `{"access_token": "tok_secret_99999", "password": "my_db_password"}`,
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const clean = redactSecrets(raw);
    assert.ok(!clean.includes("eyJhbGciOiJIUzI1NiIs"));
    assert.ok(!clean.includes("session_id=abc123"));
    assert.ok(!clean.includes("secret-cookie-val"));
    assert.ok(!clean.includes("SuperSecretPass123"));
    assert.ok(!clean.includes("sk-proj-1234567890abcdef1234567890"));
    assert.ok(!clean.includes("ghp_1234567890abcdefghij1234567890"));
    assert.ok(!clean.includes("tok_secret_99999"));
    assert.ok(!clean.includes("my_db_password"));
    assert.ok(!clean.includes("MIIEowIBAAKCAQEA"));
    assert.ok(clean.includes("[REDACTED]"));
    assert.ok(clean.includes("[REDACTED_PRIVATE_KEY]"));
  });
});

describe("parseProviderModel", () => {
  it("splits only on the first slash", () => {
    assert.deepEqual(parseProviderModel(""), { provider: "", model: null });
    assert.deepEqual(parseProviderModel("codex/gpt-6.2-sol"), {
      provider: "codex",
      model: "gpt-6.2-sol",
    });
    assert.deepEqual(parseProviderModel("openrouter/anthropic/claude-4"), {
      provider: "openrouter",
      model: "anthropic/claude-4",
    });
  });
});

describe("handleAgentTurnAfter", () => {
  it("triggers main agent handoff at 300k, prevents duplicates, and triggers /compact fallback at 350k", async () => {
    const store = await makeTempStore();
    const snapshot: AgentSnapshotLike = {
      id: "main-1",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "Fix vehicle center flow",
      currentModeId: "auto",
      thinkingOptionId: "high",
      labels: { "custom.tag": "keep-me" },
      lastUsage: { contextWindowUsedTokens: 305_000 },
      archivedAt: null,
      activeTurn: null,
    };

    const state: MockAgentState = {
      snapshot,
      timeline: [
        makeTurnEntry(1, "turn-1", {
          type: "user_message",
          text: "请帮我重构车型查询链路并脱敏 Bearer sk-proj-secret1234567890abcdef",
        }),
        makeTurnEntry(2, "turn-1", {
          type: "todo",
          items: [
            { text: "梳理接口", completed: true },
            { text: "修改实现并补单测", completed: false },
          ],
        }),
        makeTurnEntry(3, "turn-1", {
          type: "assistant_message",
          text: "已完成梳理，准备改代码。",
        }),
      ],
      commands: [{ name: "compact", kind: "command" }],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const { paseo, creations, agents } = createMockPaseo({ agents: { "main-1": state } });
    const deps = { store, getSettings: () => DEFAULT_SETTINGS };

    // 1. 达到 305K -> 创建独立顶层主会话，追加 timeline row，不归档旧会话，不发 /compact
    await handleAgentTurnAfter(deps, makeHookEvent(snapshot, "turn-1"), paseo);
    assert.equal(creations.length, 1);
    assert.equal(creations[0]!.workspaceId, "ws-1");
    assert.equal(creations[0]!.parent, undefined);
    assert.equal(creations[0]!.title, "[Handoff] Fix vehicle center flow");
    assert.equal(creations[0]!.config.provider, "antigravity/gemini-4-neon");
    assert.equal(creations[0]!.config.modeId, "auto");
    assert.equal(creations[0]!.config.thinkingOptionId, "high");
    assert.equal(creations[0]!.labels?.["custom.tag"], "keep-me");
    assert.equal(creations[0]!.labels?.["paseo.parent-agent-id"], undefined);
    assert.ok(!creations[0]!.prompt!.includes("sk-proj-secret1234567890abcdef"));
    assert.ok(creations[0]!.prompt!.includes("[REDACTED]"));
    assert.equal(state.appendedItems.length, 1);
    assert.equal(state.appendedItems[0]!.kind, HANDOFF_NOTICE_KIND);
    assert.equal(state.appendedItems[0]!.version, HANDOFF_NOTICE_VERSION);
    assert.equal(state.archived, false);
    assert.equal(state.sentMessages.length, 0);

    // 验证落盘文件及权限
    const handoffRecord = await store.getAgentState("main-1");
    assert.equal(handoffRecord.handoffDone, true);
    assert.ok(handoffRecord.handoffFilePath);
    const stat = await fs.stat(handoffRecord.handoffFilePath!);
    assert.equal(stat.mode & 0o777, 0o600);

    // 2. 达到 320K（turn-2）-> 幂等去重，不再创建新会话，也不发 /compact
    agents["main-1"]!.snapshot = {
      ...snapshot,
      lastUsage: { contextWindowUsedTokens: 320_000 },
    };
    agents["main-1"]!.timeline.push(
      makeTurnEntry(4, "turn-2", { type: "user_message", text: "继续推进" }),
    );
    await handleAgentTurnAfter(deps, makeHookEvent(agents["main-1"]!.snapshot, "turn-2"), paseo);
    assert.equal(creations.length, 1);
    assert.equal(state.sentMessages.length, 0);

    // 3. 达到 355K（turn-3）-> 不重复 Handoff，发送 /compact 作为压缩兜底
    agents["main-1"]!.snapshot = {
      ...snapshot,
      lastUsage: { contextWindowUsedTokens: 355_000 },
    };
    agents["main-1"]!.timeline.push(
      makeTurnEntry(5, "turn-3", { type: "user_message", text: "再补一轮验证" }),
    );
    await handleAgentTurnAfter(deps, makeHookEvent(agents["main-1"]!.snapshot, "turn-3"), paseo);
    assert.equal(creations.length, 1);
    assert.equal(state.sentMessages.length, 1);
    assert.equal(state.sentMessages[0]!.text, "/compact");
    assert.equal(state.sentMessages[0]!.options?.activeTurnBehavior, "steer");
  });

  it("triggers subagent handoff at 250k, nests under parent, notifies parent, and archives old subagent", async () => {
    const store = await makeTempStore();
    const parentSnap: AgentSnapshotLike = {
      id: "parent-1",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "Coordinator",
      currentModeId: "auto",
      archivedAt: null,
      activeTurn: null,
    };
    const subSnap: AgentSnapshotLike = {
      id: "sub-1",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "[rd] 实现订单查询",
      currentModeId: "bypassPermissions",
      thinkingOptionId: "high",
      labels: { "paseo.parent-agent-id": "parent-1" },
      lastUsage: { contextWindowUsedTokens: 260_000 },
      archivedAt: null,
      activeTurn: null,
    };

    const parentState: MockAgentState = {
      snapshot: parentSnap,
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const subState: MockAgentState = {
      snapshot: subSnap,
      timeline: [
        makeTurnEntry(1, "turn-s1", {
          type: "user_message",
          text: "[rd] 实现订单查询接口\n\n[PASEO-EFFICIENCY-GUARD] 省 Token 约束：\n1. 先定位再分段读。",
        }),
        makeTurnEntry(2, "turn-s1", {
          type: "assistant_message",
          text: "已完成 controller 修改。",
        }),
      ],
      commands: [{ name: "compact", kind: "command" }],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const { paseo, creations } = createMockPaseo({
      agents: { "parent-1": parentState, "sub-1": subState },
    });

    await handleAgentTurnAfter(
      { store, getSettings: () => DEFAULT_SETTINGS },
      makeHookEvent(subSnap, "turn-s1", { parentAgentId: "parent-1" }),
      paseo,
    );

    assert.equal(creations.length, 1);
    assert.equal(creations[0]!.workspaceId, "ws-1");
    assert.equal(creations[0]!.parent, "parent-1");
    assert.equal(creations[0]!.labels?.["paseo.parent-agent-id"], "parent-1");
    assert.equal(creations[0]!.title, "[Handoff] [rd] 实现订单查询");
    assert.ok(creations[0]!.prompt!.includes("[rd]"));
    assert.ok(creations[0]!.prompt!.includes("[PASEO-EFFICIENCY-GUARD]"));

    // 父 Agent 收到包含新子 Agent ID 与交接路径的通知
    assert.equal(parentState.sentMessages.length, 1);
    assert.ok(parentState.sentMessages[0]!.text.includes("new-agent-1"));
    assert.ok(parentState.sentMessages[0]!.text.includes("sub-1"));
    assert.equal(parentState.sentMessages[0]!.options?.activeTurnBehavior, "queue");

    // 默认归档旧子 Agent，且不再向已归档旧子 Agent 发 /compact
    assert.equal(subState.archived, true);
    assert.equal(subState.sentMessages.length, 0);
  });

  it("triggers subagent /compact fallback at 300k when archiving is disabled or handoff already ran", async () => {
    const store = await makeTempStore();
    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      archiveOldSubagentOnHandoff: false,
    };
    const subSnap: AgentSnapshotLike = {
      id: "sub-2",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "[qa] 回归验证",
      currentModeId: "auto",
      labels: { "paseo.parent-agent-id": "parent-missing" },
      lastUsage: { contextWindowUsedTokens: 310_000 },
      archivedAt: null,
      activeTurn: null,
    };

    const subState: MockAgentState = {
      snapshot: subSnap,
      timeline: [makeTurnEntry(1, "turn-q1", { type: "user_message", text: "跑单测" })],
      commands: [{ name: "compact", kind: "command" }],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const { paseo, creations } = createMockPaseo({ agents: { "sub-2": subState } });
    await handleAgentTurnAfter(
      { store, getSettings: () => settings },
      makeHookEvent(subSnap, "turn-q1"),
      paseo,
    );

    assert.equal(creations.length, 1);
    assert.equal(subState.archived, false);
    assert.equal(subState.sentMessages.length, 1);
    assert.equal(subState.sentMessages[0]!.text, "/compact");
    assert.equal(subState.sentMessages[0]!.options?.activeTurnBehavior, "steer");
  });

  it("supports custom provider/model and retries without thinkingOptionId on create failure", async () => {
    const store = await makeTempStore();
    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      mainHandoffProviderModel: "codex/gpt-6.2-sol",
      mainHandoffThinkingOptionId: "xhigh",
    };

    const mainSnap: AgentSnapshotLike = {
      id: "main-switch",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "Architecture review",
      currentModeId: "bypassPermissions",
      thinkingOptionId: "high",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 301_000 },
      archivedAt: null,
      activeTurn: null,
    };

    const mainState: MockAgentState = {
      snapshot: mainSnap,
      timeline: [makeTurnEntry(1, "turn-m1", { type: "user_message", text: "评审架构" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    let attempt = 0;
    const { paseo, creations } = createMockPaseo({
      agents: { "main-switch": mainState },
      providerModes: { codex: [{ id: "full-access" }] },
      onCreate: (opts) => {
        attempt++;
        if (attempt === 1 && opts.config.thinkingOptionId) {
          throw new Error("Unsupported thinkingOptionId: xhigh");
        }
        return { id: "codex-handoff-1" };
      },
    });

    await handleAgentTurnAfter(
      { store, getSettings: () => settings },
      makeHookEvent(mainSnap, "turn-m1"),
      paseo,
    );

    assert.equal(creations.length, 2);
    // 跨 provider 切换时，codex 不支持 bypassPermissions，应自动省略 modeId
    assert.equal(creations[0]!.config.provider, "codex/gpt-6.2-sol");
    assert.equal(creations[0]!.config.modeId, undefined);
    assert.equal(creations[0]!.config.thinkingOptionId, "xhigh");
    // 第二次重试移除了 thinkingOptionId
    assert.equal(creations[1]!.config.thinkingOptionId, undefined);
    assert.equal(mainState.appendedItems[0]!.data && (mainState.appendedItems[0]!.data as Record<string, unknown>).targetAgentId, "codex-handoff-1");
  });

  it("ignores compaction turns and resets handoff lock after /compact drops tokens below 85%", async () => {
    const store = await makeTempStore();
    const snap: AgentSnapshotLike = {
      id: "main-reset",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "Long session",
      currentModeId: "auto",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 305_000 },
      archivedAt: null,
      activeTurn: null,
    };

    const state: MockAgentState = {
      snapshot: snap,
      timeline: [makeTurnEntry(1, "t1", { type: "user_message", text: "任务开始" })],
      commands: [{ name: "compact", kind: "command" }],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const { paseo, creations } = createMockPaseo({ agents: { "main-reset": state } });
    const deps = { store, getSettings: () => DEFAULT_SETTINGS };

    // 第一次达到 305K -> Handoff 1
    await handleAgentTurnAfter(deps, makeHookEvent(snap, "t1"), paseo);
    assert.equal(creations.length, 1);

    // /compact 回合本身即使 token 仍报告 360K，也绝不能重入 Handoff 或再发 /compact
    state.snapshot = { ...snap, lastUsage: { contextWindowUsedTokens: 360_000 } };
    state.timeline.push(makeTurnEntry(2, "t-compact", { type: "user_message", text: "/compact" }));
    await handleAgentTurnAfter(deps, makeHookEvent(state.snapshot, "t-compact"), paseo);
    assert.equal(creations.length, 1);
    assert.equal(state.sentMessages.length, 0);

    // 压缩生效后回落至 180K (< 300k * 0.85 = 255k) -> 复位 handoffDone
    state.snapshot = { ...snap, lastUsage: { contextWindowUsedTokens: 180_000 } };
    state.timeline.push(makeTurnEntry(3, "t-low", { type: "user_message", text: "继续任务" }));
    await handleAgentTurnAfter(deps, makeHookEvent(state.snapshot, "t-low"), paseo);
    assert.equal(creations.length, 1);
    assert.equal((await store.getAgentState("main-reset")).handoffDone, false);

    // 再次爬升至 302K -> 允许再次 Handoff
    state.snapshot = { ...snap, lastUsage: { contextWindowUsedTokens: 302_000 } };
    state.timeline.push(makeTurnEntry(4, "t-high-again", { type: "user_message", text: "再次超阈值" }));
    await handleAgentTurnAfter(deps, makeHookEvent(state.snapshot, "t-high-again"), paseo);
    assert.equal(creations.length, 2);
  });

  it("deduplicates concurrent turn.after calls and skips internal helpers", async () => {
    const store = await makeTempStore();
    const snap: AgentSnapshotLike = {
      id: "main-concurrent",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "Concurrent test",
      currentModeId: "auto",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 310_000 },
      archivedAt: null,
      activeTurn: null,
    };

    const state: MockAgentState = {
      snapshot: snap,
      timeline: [makeTurnEntry(1, "t1", { type: "user_message", text: "任务" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const { paseo, creations } = createMockPaseo({
      agents: { "main-concurrent": state },
      onCreate: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { id: "new-once" };
      },
    });
    const deps = { store, getSettings: () => DEFAULT_SETTINGS };

    await Promise.all([
      handleAgentTurnAfter(deps, makeHookEvent(snap, "t1"), paseo),
      handleAgentTurnAfter(deps, makeHookEvent(snap, "t1"), paseo),
    ]);
    assert.equal(creations.length, 1);

    // 跳过内部 helper
    const writerSnap: AgentSnapshotLike = {
      ...snap,
      id: "helper-writer",
      title: "[Handoff writer] internal",
    };
    const insightSnap: AgentSnapshotLike = {
      ...snap,
      id: "helper-insight",
      labels: { "observatory.role": "insight" },
    };
    await handleAgentTurnAfter(deps, makeHookEvent(writerSnap, "t1"), paseo);
    await handleAgentTurnAfter(
      deps,
      makeHookEvent(insightSnap, "t1", { metadata: { "observatory.role": "insight" } }),
      paseo,
    );
    assert.equal(creations.length, 1);
  });
});
