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
  // 导入角色判定函数用于直接验证 paseo.session-role 优先级与 parentId 回退；业务背景：覆盖 P1/P2 修复；影响范围：单元测试
  resolveSessionRole,
  type AgentCreateOptionsLike,
  type AgentRefLike,
  type AgentSnapshotLike,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
import { redactSecrets } from "../server/redact";
import { HandoffStateStore } from "../server/state";
import {
  // 导入上下文提取与标题/角色前缀工具函数，用于直接单元测试 P0-2 与 P0-3 修复；影响范围：新增单元测试
  buildExtractedContext,
  buildHandoffTitle,
  extractRolePrefix,
  type TimelineEntryLike,
} from "../server/extractor";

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
    // 断言主控自动 Handoff 显式写入 paseo.session-role="main"；业务背景：与 session-dock 共享权威角色信号；影响范围：主控接力 labels
    assert.equal(creations[0]!.labels?.["paseo.session-role"], "main");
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
    // 断言子 Agent 自动 Handoff 显式写入 paseo.session-role="subagent"；业务背景：消除无前缀子 Agent 接力撞车；影响范围：子 Agent 接力 labels
    assert.equal(creations[0]!.labels?.["paseo.session-role"], "subagent");
    assert.equal(creations[0]!.title, "[Handoff] [rd] 实现订单查询");
    assert.ok(creations[0]!.prompt!.includes("[rd]"));
    assert.ok(creations[0]!.prompt!.includes("[PASEO-EFFICIENCY-GUARD]"));

    // 父 Agent 收到包含新子 Agent ID 与交接路径的通知
    assert.equal(parentState.sentMessages.length, 1);
    assert.ok(parentState.sentMessages[0]!.text.includes("new-agent-1"));
    assert.ok(parentState.sentMessages[0]!.text.includes("sub-1"));
    assert.equal(parentState.sentMessages[0]!.options?.activeTurnBehavior, "queue");
    // 断言 P0-1：子 Agent 使用 queue 投递通知父 Agent 时必传发送方 sourceAgentId；影响范围：子 Agent 通知父 Agent 回归校验
    assert.equal(parentState.sentMessages[0]!.options?.sourceAgentId, "sub-1");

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

  // 验证 P0-2：主控正文含 [cr] 不被误标，子 Agent 正文含 [cr] 不抢占，且开头 [Handoff] [rd] 正确保留 [rd]；影响范围：角色前缀提取回归校验
  it("prevents main agent [cr] mislabeling and preserves leading role prefix only for subagents", async () => {
    // 创建临时持久化目录，隔离本用例的 Handoff 状态文件；影响范围：单测状态隔离
    const store = await makeTempStore();
    // 1) 主控会话：构造标题与首条指令正文中均提及 [cr] 的快照，验证新主控不被误贴 [cr] 前缀；影响范围：主控角色防误标用例
    const mainSnap: AgentSnapshotLike = {
      id: "main-cr-mention",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "分析最近会话优化 [cr] 协作流程",
      currentModeId: "auto",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 305_000 },
      archivedAt: null,
      activeTurn: null,
    };
    // 构造主控时间线，首条用户消息正文内含 [rd] 与 [cr] 引用；影响范围：主控输入时间线 mock
    const mainState: MockAgentState = {
      snapshot: mainSnap,
      timeline: [
        makeTurnEntry(1, "t-main", {
          type: "user_message",
          text: "请分析会话记录，后续派发给 [rd] 修复并让 [cr] 复核。",
        }),
      ],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    // 2) 子 Agent 会话：构造父主控与带 [Handoff] [rd] 前缀的子 Agent，验证保留 [rd] 且不被正文 [cr] 抢占；影响范围：子 Agent 角色前缀用例
    const parentSnap: AgentSnapshotLike = {
      id: "parent-cr-test",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "Coordinator",
      currentModeId: "auto",
      archivedAt: null,
      activeTurn: null,
    };
    // 构造多轮接力子 Agent 快照，标题同时含前导 [Handoff] [rd] 与尾部 [cr]；影响范围：子 Agent 快照 mock
    const subSnap: AgentSnapshotLike = {
      id: "sub-rd-handoff",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "[Handoff] [rd] 修复提取逻辑（待 [cr] 审查）",
      currentModeId: "bypassPermissions",
      labels: { "paseo.parent-agent-id": "parent-cr-test" },
      lastUsage: { contextWindowUsedTokens: 255_000 },
      archivedAt: null,
      activeTurn: null,
    };
    // 构造子 Agent 首条指令时间线，行首为 [Handoff] [rd] 且正文含 [cr]；影响范围：子 Agent 输入时间线 mock
    const subState: MockAgentState = {
      snapshot: subSnap,
      timeline: [
        makeTurnEntry(1, "t-sub", {
          type: "user_message",
          text: "[Handoff] [rd] 接力任务：修完后请 [cr] 独立复审。",
        }),
      ],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    // 注册模拟 Paseo 客户端并收集 createAgent 调用参数；影响范围：集成调用捕获
    const { paseo, creations } = createMockPaseo({
      agents: {
        "main-cr-mention": mainState,
        "parent-cr-test": {
          snapshot: parentSnap,
          timeline: [],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
        },
        "sub-rd-handoff": subState,
      },
    });
    // 注入测试依赖（临时 store 与默认阈值配置）；影响范围：handleAgentTurnAfter 执行环境
    const deps = { store, getSettings: () => DEFAULT_SETTINGS };

    // 分别触发主控（305K）与子 Agent（255K）的 turnAfter 自动接力；影响范围：主控与子 Agent 接力执行
    await handleAgentTurnAfter(deps, makeHookEvent(mainSnap, "t-main"), paseo);
    await handleAgentTurnAfter(deps, makeHookEvent(subSnap, "t-sub", { parentAgentId: "parent-cr-test" }), paseo);

    // 确认两组均成功触发接力创建；影响范围：创建次数断言
    assert.equal(creations.length, 2);
    // 主控新标题与接力 Prompt 开头均不得被贴上 [cr]；影响范围：主控角色防误标断言
    assert.equal(creations[0]!.title, "[Handoff] 分析最近会话优化 [cr] 协作流程");
    assert.ok(creations[0]!.prompt!.startsWith("接力任务（自动 Context Handoff）"));
    // 子 Agent 剥离重复 [Handoff] 并准确保留 [rd]（不误标为 [cr]）；影响范围：子 Agent 角色保留断言
    assert.equal(creations[1]!.title, "[Handoff] [rd] 修复提取逻辑（待 [cr] 审查）");
    assert.ok(creations[1]!.prompt!.startsWith("[rd] 接力任务（自动 Context Handoff）"));
  });
});

// 验证 extractor 层 P0-2 行首角色提取与 P0-3 4KB 快照硬上限及 UTF-8 无乱码截断；影响范围：extractor 单元测试
describe("extractor rolePrefix & bounded transcriptMarkdown", () => {
  it("extracts rolePrefix strictly from leading position after [Handoff] and ignores main role", () => {
    // 行首前导 [Handoff] 后跟 [rd] 时可正确识别；影响范围：extractRolePrefix 行首匹配
    assert.equal(extractRolePrefix("[Handoff] [rd] 实施任务", null), "[rd]");
    assert.equal(extractRolePrefix(null, "[Handoff] [Handoff] [rd] 实施，完成后交 [cr]"), "[rd]");
    // 正文/标题非行首出现的 [cr] 绝不匹配；影响范围：防正文标签抢占
    assert.equal(extractRolePrefix("讨论 [cr] 评审标准", "主控正文中包含 [cr] 和 [rd]"), null);
    // 标题非行首含 [cr]，但首条指令行首含 [rd] 时，应提取 [rd] 且标题拼接不误判已有角色前缀；影响范围：buildExtractedContext 与 buildHandoffTitle 联动
    const subExtracted = buildExtractedContext(
      {
        agentId: "sub-role-1",
        role: "subagent",
        parentAgentId: "main-1",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        workspaceId: "ws-1",
        cwd: "/repo/app",
        title: "修复问题（需 [cr] 复核）",
        usedTokens: 250_000,
      },
      [makeTurnEntry(1, "t1", { type: "user_message", text: "[rd] 实施修复，稍后交 [cr] 评审" })],
    );
    // 断言提取到行首 [rd] 且新标题正确前缀化；影响范围：子 Agent 标题断言
    assert.equal(subExtracted.rolePrefix, "[rd]");
    assert.equal(
      buildHandoffTitle("修复问题（需 [cr] 复核）", subExtracted.rolePrefix, "sub-role-1"),
      "[Handoff] [rd] 修复问题（需 [cr] 复核）",
    );

    // 即使 main 主控标题开头意外出现 [cr]，rolePrefix 也恒为 null；影响范围：主控 rolePrefix 屏蔽
    const mainExtracted = buildExtractedContext(
      {
        agentId: "main-role-1",
        role: "main",
        parentAgentId: null,
        provider: "antigravity",
        model: "gemini-4-neon",
        workspaceId: "ws-1",
        cwd: "/repo/app",
        title: "[cr] 主控误写前缀场景",
        usedTokens: 300_000,
      },
      [makeTurnEntry(1, "t1", { type: "user_message", text: "[cr] 请审视一下" })],
    );
    // 断言主控会话不透传任何角色标签；影响范围：主控 rolePrefix 断言
    assert.equal(mainExtracted.rolePrefix, null);
  });

  it("caps transcriptMarkdown within 4096 UTF-8 bytes across 24 oversized multibyte messages", () => {
    // 构造 24 条超长中文+Emoji+敏感凭证对话（原始总长远超 60KB），验证 4KB 硬上限、优先级保留、脱敏与 UTF-8 完整性；影响范围：4KB 快照边界测试
    const entries: TimelineEntryLike[] = [
      makeTurnEntry(1, "t-0", {
        type: "user_message",
        text: "初始任务目标：重构上下文快照引擎，控制归档体积在 4KB 内 🚀",
      }),
      makeTurnEntry(2, "t-0", {
        type: "todo",
        items: [
          { text: "核对协议类型定义", completed: true },
          { text: "限制 transcriptMarkdown <= 4096 字节", completed: false },
        ],
      }),
      makeTurnEntry(3, "t-0", {
        type: "tool_call",
        // 补齐协议要求的 callId 字段以满足 ToolCallBase 类型约束；影响范围：单元测试 mock 数据
        callId: "call-plan-1",
        name: "plan",
        status: "completed",
        // 已完成工具调用按协议要求显式置 error 为 null；影响范围：单元测试 mock 数据
        error: null,
        detail: { type: "plan", text: "阶段一：修 P0-1；阶段二：修 P0-2；阶段三：修 P0-3 并跑全量单测。" },
      }),
      makeTurnEntry(4, "t-0", {
        type: "tool_call",
        // 补齐协议要求的 callId 字段以满足 ToolCallBase 类型约束；影响范围：单元测试 mock 数据
        callId: "call-edit-1",
        name: "edit",
        status: "completed",
        // 已完成工具调用按协议要求显式置 error 为 null；影响范围：单元测试 mock 数据
        error: null,
        detail: { type: "edit", filePath: "/repo/app/server/extractor.ts" },
      }),
      makeTurnEntry(5, "t-0", {
        type: "tool_call",
        // 补齐协议要求的 callId 字段以满足 ToolCallBase 类型约束；影响范围：单元测试 mock 数据
        callId: "call-shell-1",
        name: "shell",
        status: "failed",
        error: "Build failed with exit code 1",
        detail: { type: "shell", command: "npm test", exitCode: 1 },
      }),
    ];

    // 追加 24 条各约 3KB 的超长多字节对话，并在末尾消息放入标志性尾部文本与敏感 Bearer Token；影响范围：多字节压力测试数据构造
    for (let i = 1; i <= 24; i++) {
      // 交替生成用户与助手消息模拟多轮长对话；影响范围：对话角色覆盖
      const role = i % 2 === 1 ? "user_message" : "assistant_message";
      // 末条打标便于断言高优保留最新消息；影响范围：最新消息断言
      const marker = i === 24 ? "LATEST_MARKER_24 " : `MSG_${i}_`;
      // 重复中文与 4 字节 Emoji 构造超长多字节负载；影响范围：UTF-8 截断安全性校验
      const payload = `${marker}中文长内容🚀测试片段`.repeat(120);
      // 末条注入 Bearer Token 验证压缩截断场景下脱敏仍生效；影响范围：脱敏保留校验
      const secret = i === 24 ? " Authorization: Bearer sk-proj-supersecret1234567890abcd" : "";
      // 写入时间线测试条目；影响范围：压力测试样本集
      entries.push(makeTurnEntry(10 + i, `t-${i}`, { type: role, text: `${payload}${secret}` }));
    }

    // 执行上下文抽取并生成有界归档快照；影响范围：buildExtractedContext 调用
    const extracted = buildExtractedContext(
      {
        agentId: "agent-oversized-1",
        role: "subagent",
        parentAgentId: "main-1",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        workspaceId: "ws-1",
        cwd: "/repo/app",
        title: "[rd] 压缩测试",
        usedTokens: 252_000,
        now: new Date("2026-11-28T12:00:00.000Z"),
      },
      entries,
    );

    // 取出归档快照并计算其 UTF-8 实际字节长度；影响范围：4KB 上限验证
    const md = extracted.transcriptMarkdown;
    const byteLen = Buffer.byteLength(md, "utf8");
    // 严格满足 <= 4096 字节硬上限，且保留了核心元信息、结构化状态与最后一条精简对话摘要；影响范围：4KB 硬上限与高优分节断言
    assert.ok(byteLen <= 4096, `Expected <= 4096 bytes, got ${byteLen}`);
    assert.ok(md.includes("# Context Handoff Transcript"));
    assert.ok(md.includes("## Latest Todo List"));
    assert.ok(md.includes("## Latest Plan"));
    assert.ok(md.includes("## Touched Files"));
    assert.ok(md.includes("## Recent Shell Commands"));
    assert.ok(md.includes("## Recent Errors"));
    assert.ok(md.includes("LATEST_MARKER_24"));
    // 验证脱敏不被破坏，且 UTF-8 截断不产生非法替换字符 U+FFFD；影响范围：脱敏与编码完整性断言
    assert.ok(!md.includes("sk-proj-supersecret1234567890abcd"));
    assert.ok(!md.includes("\uFFFD"));
  });

  // 验证 P1-1：超长 PEM 私钥跨 2200 字符截断边界时先脱敏再截断，且含敏感串的文件路径与 CWD 均脱敏；影响范围：extractor 脱敏顺序回归校验
  it("redacts oversized PEM private keys before truncation and redacts secret-like file paths", () => {
    // 构造超过 2200 字符的合成 PEM 私钥，使结束标记位于截断边界之外；影响范围：测试先截断导致私钥正文泄漏的场景
    const pemBody = Array.from({ length: 45 }, (_, idx) => `PRIVATE_KEY_BODY_MARKER_${String(idx).padStart(2, "0")}_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`).join("\n");
    const longPem = `-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\n-----END RSA PRIVATE KEY-----`;
    // 在初始指令、计划、命令与错误中分别植入超长 PEM 或凭据，验证全字段均遵循先脱敏再截断；影响范围：多字段脱敏顺序
    const longInstruction = `请排查登录故障，以下为调试凭据：\n${longPem}\n结束说明。`;
    const longPlan = `步骤一核对：\n${longPem}\n步骤二发布。`;
    const longCommand = `echo "${"A".repeat(240)}" && curl -H "Authorization: Bearer sk-proj-cmdsecret1234567890abcdef" https://example.com`;
    const longError = `Auth failed: ${"B".repeat(300)} sk-proj-errsecret1234567890abcdef`;
    // 构造含 Key 风格敏感串的文件路径与工作目录；影响范围：路径脱敏校验
    const secretFilePath = "/repo/secrets/sk-proj-pathsecret1234567890abcd/config.ts";
    const secretCwd = "/Users/dev/sk-proj-cwdsecret1234567890abcd/app";

    // 执行上下文抽取以触发所有字段的脱敏与截断逻辑；影响范围：P1-1 回归测试输入
    const extracted = buildExtractedContext(
      {
        agentId: "agent-pem-redact-1",
        role: "subagent",
        parentAgentId: "main-1",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        workspaceId: "ws-1",
        cwd: secretCwd,
        title: "[rd] 脱敏顺序回归",
        usedTokens: 252_000,
        now: new Date("2026-11-28T12:00:00.000Z"),
      },
      [
        makeTurnEntry(1, "t-1", { type: "user_message", text: longInstruction }),
        makeTurnEntry(2, "t-1", {
          type: "tool_call",
          callId: "call-plan-pem",
          name: "plan",
          status: "completed",
          error: null,
          detail: { type: "plan", text: longPlan },
        }),
        makeTurnEntry(3, "t-1", {
          type: "tool_call",
          callId: "call-edit-secret-path",
          name: "edit",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: secretFilePath },
        }),
        makeTurnEntry(4, "t-1", {
          type: "tool_call",
          callId: "call-shell-secret",
          name: "shell",
          status: "failed",
          error: longError,
          detail: { type: "shell", command: longCommand, exitCode: 1 },
        }),
      ],
    );

    // 断言初始指令与计划中绝不残留任何私钥正文片段，且替换为标准脱敏占位符；影响范围：initialInstruction 与 latestPlanText
    assert.ok(extracted.initialInstruction !== null);
    assert.ok(!extracted.initialInstruction.includes("PRIVATE_KEY_BODY_MARKER_00"));
    assert.ok(extracted.initialInstruction.includes("[REDACTED_PRIVATE_KEY]"));
    assert.ok(extracted.latestPlanText !== null);
    assert.ok(!extracted.latestPlanText.includes("PRIVATE_KEY_BODY_MARKER_00"));
    assert.ok(extracted.latestPlanText.includes("[REDACTED_PRIVATE_KEY]"));
    // 断言命令、错误与改动文件列表中无敏感串原文残留；影响范围：recentCommands / errorSummaries / touchedFiles
    assert.ok(!extracted.recentCommands[0]!.command.includes("sk-proj-cmdsecret1234567890abcdef"));
    assert.ok(!extracted.errorSummaries[0]!.includes("sk-proj-errsecret1234567890abcdef"));
    assert.ok(!extracted.touchedFiles.some((f) => f.includes("sk-proj-pathsecret1234567890abcd")));
    // 断言 4KB 归档快照同样绝不残留私钥正文、路径密钥与 CWD 密钥；影响范围：transcriptMarkdown
    assert.ok(!extracted.transcriptMarkdown.includes("PRIVATE_KEY_BODY_MARKER_00"));
    assert.ok(!extracted.transcriptMarkdown.includes("sk-proj-pathsecret1234567890abcd"));
    assert.ok(!extracted.transcriptMarkdown.includes("sk-proj-cwdsecret1234567890abcd"));
    assert.ok(extracted.transcriptMarkdown.includes("[REDACTED_PRIVATE_KEY]"));
  });

  // 验证 P1-2：主控会话旧标题以 [Handoff] [cr] 或 [cr] 开头时，实际创建的新主控标题必须剥离历史角色标签；影响范围：buildHandoffTitle 与 handleAgentTurnAfter
  it("strips leading legacy role tags from main agent handoff titles end-to-end", async () => {
    // 先直接验证 buildHandoffTitle 在 role=main 下的多种旧标题清洗形态；影响范围：标题构造函数单元测试
    assert.equal(buildHandoffTitle("[Handoff] [cr] 主控任务", null, "main-old-1", "main"), "[Handoff] 主控任务");
    assert.equal(buildHandoffTitle("[cr] 主控任务", null, "main-old-2", "main"), "[Handoff] 主控任务");
    assert.equal(buildHandoffTitle("[Handoff] [cr]", null, "main-old-3", "main"), "[Handoff] Session main-old");

    // 构造真实 handleAgentTurnAfter 端到端主控 Handoff 场景，直接断言创建链路传入的新标题；影响范围：handoff-engine 集成回归
    const store = await makeTempStore();
    // 构造旧标题带历史 [Handoff] [cr] 的主控快照；影响范围：端到端标题清洗输入
    const mainSnap: AgentSnapshotLike = {
      id: "main-legacy-cr",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "[Handoff] [cr] 主控任务",
      currentModeId: "auto",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 305_000 },
      archivedAt: null,
      activeTurn: null,
    };
    // 构造模拟 Paseo 客户端并注入旧主控会话数据；影响范围：端到端标题清洗 mock
    const { paseo, creations } = createMockPaseo({
      agents: {
        "main-legacy-cr": {
          snapshot: mainSnap,
          timeline: [
            makeTurnEntry(1, "t-legacy", {
              type: "user_message",
              text: "继续推进主控统筹任务，不涉及 [cr] 身份。",
            }),
          ],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
        },
      },
    });

    // 触发主控 Handoff 并校验仅创建 1 个新主控；影响范围：主控接力执行
    await handleAgentTurnAfter({ store, getSettings: () => DEFAULT_SETTINGS }, makeHookEvent(mainSnap, "t-legacy"), paseo);
    assert.equal(creations.length, 1);
    // 直接断言实际创建的新主控标题已剥离 [cr] 且不重复拼接 [Handoff]；影响范围：创建链路实际标题
    assert.equal(creations[0]!.title, "[Handoff] 主控任务");
    assert.ok(!creations[0]!.title!.includes("[cr]"));
  });

  // 验证 P2：预算紧张时 Recent Errors 优先保留最新错误，并保持由旧到新展示顺序；影响范围：buildBoundedListSection 错误裁剪顺序
  it("retains newest errors first when Recent Errors budget is tight and preserves chronological display order", () => {
    // 构造 5 条约 175 字节的长错误与 1 条短对话，使 440B 节预算最多容纳 2 条错误；影响范围：Recent Errors 预算裁剪测试
    const entries: TimelineEntryLike[] = [
      makeTurnEntry(1, "t-err", { type: "user_message", text: "请修复构建错误" }),
      ...([1, 2, 3, 4, 5] as const).map((idx) =>
        makeTurnEntry(idx + 1, "t-err", {
          type: "error",
          message: `ERR_SEQ_${idx}_${"X".repeat(155)}`,
        }),
      ),
      makeTurnEntry(7, "t-err", { type: "assistant_message", text: "SHORT_REPLY_OK" }),
    ];

    // 提取上下文并生成 4KB 受限归档快照；影响范围：Recent Errors 裁剪执行
    const extracted = buildExtractedContext(
      {
        agentId: "agent-err-order-1",
        role: "subagent",
        parentAgentId: "main-1",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        workspaceId: "ws-1",
        cwd: "/repo/app",
        title: "[rd] 错误保留顺序测试",
        usedTokens: 251_000,
        now: new Date("2026-11-28T12:00:00.000Z"),
      },
      entries,
    );

    // 读取生成的归档快照用于顺序断言；影响范围：错误排序校验
    const md = extracted.transcriptMarkdown;
    // 确认保留了最新错误 ERR_SEQ_5（及次新 ERR_SEQ_4），丢弃最旧错误 ERR_SEQ_1；影响范围：最新错误保留断言
    assert.ok(md.includes("ERR_SEQ_5_"));
    assert.ok(md.includes("ERR_SEQ_4_"));
    assert.ok(!md.includes("ERR_SEQ_1_"));
    assert.ok(md.includes("SHORT_REPLY_OK"));
    // 确认保留下来的错误仍按由旧到新顺序展示（ERR_SEQ_4 在 ERR_SEQ_5 之前）；影响范围：错误展示顺序断言
    assert.ok(md.indexOf("ERR_SEQ_4_") < md.indexOf("ERR_SEQ_5_"));
  });
});

// 验证 P1/P2：resolveSessionRole 优先尊重 paseo.session-role（忽略大小写/空白）且接力会话写入权威角色标签；影响范围：handoff-engine 角色统一
describe("paseo.session-role precedence and propagation", () => {
  it("prioritizes paseo.session-role over parentAgentId and propagates role label to handoff targets", async () => {
    // 1) 直接测试 resolveSessionRole：显式 main（忽略大小写与空白）优先于 parentId；影响范围：resolveSessionRole 单元测试
    assert.equal(
      resolveSessionRole({ labels: { "paseo.session-role": " Main " } }, null, "parent-old"),
      "main",
    );
    // 显式 subagent（忽略大小写与空白）在无 parentId 时仍判为 subagent；影响范围：resolveSessionRole 单元测试
    assert.equal(
      resolveSessionRole({ labels: {} }, { labels: { "paseo.session-role": " SUBAGENT " } }, null),
      "subagent",
    );
    // 未带标签时按 parentId 回退；影响范围：resolveSessionRole 默认回退
    assert.equal(resolveSessionRole({ labels: {} }, null, "parent-1"), "subagent");
    assert.equal(resolveSessionRole({ labels: {} }, null, null), "main");

    const store = await makeTempStore();
    // 2) 构造带 parentAgentId 但显式标注 paseo.session-role=" Main " 的主控交接会话：260K 不触发，305K 触发主控接力；影响范围：主控接力阈值与产物校验
    const leadWithParentSnap: AgentSnapshotLike = {
      id: "lead-with-parent",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "[led] 跨 Agent 主控交接",
      currentModeId: "auto",
      labels: { "paseo.session-role": " Main ", "paseo.parent-agent-id": "prev-lead" },
      lastUsage: { contextWindowUsedTokens: 260_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const leadWithParentState: MockAgentState = {
      snapshot: leadWithParentSnap,
      timeline: [makeTurnEntry(1, "t1", { type: "user_message", text: "[led] 继续推进主控任务" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    // 3) 构造无角色前缀的普通子 Agent：255K 触发子 Agent 接力并写入 paseo.session-role="subagent"；影响范围：无前缀子 Agent 自动接力校验
    const unprefixedSubSnap: AgentSnapshotLike = {
      id: "sub-unprefixed",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "普通无前缀子任务",
      currentModeId: "bypassPermissions",
      labels: { "paseo.parent-agent-id": "lead-with-parent" },
      lastUsage: { contextWindowUsedTokens: 255_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const unprefixedSubState: MockAgentState = {
      snapshot: unprefixedSubSnap,
      timeline: [makeTurnEntry(1, "ts1", { type: "user_message", text: "请检查日志文件" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const { paseo, creations } = createMockPaseo({
      agents: {
        "lead-with-parent": leadWithParentState,
        "sub-unprefixed": unprefixedSubState,
      },
    });
    const deps = { store, getSettings: () => DEFAULT_SETTINGS };

    // 260K 时主控因显式 main 标签不得按 250K 子 Agent 阈值提前 Handoff；影响范围：250K 阈值隔离
    await handleAgentTurnAfter(deps, makeHookEvent(leadWithParentSnap, "t1", { parentAgentId: "prev-lead" }), paseo);
    assert.equal(creations.length, 0);

    // 升至 305K 后按主控阈值触发 Handoff，创建顶层主会话且写入 paseo.session-role="main"；影响范围：主控接力执行
    leadWithParentState.snapshot = { ...leadWithParentSnap, lastUsage: { contextWindowUsedTokens: 305_000 } };
    leadWithParentState.timeline.push(makeTurnEntry(2, "t2", { type: "user_message", text: "继续分析" }));
    await handleAgentTurnAfter(deps, makeHookEvent(leadWithParentState.snapshot, "t2", { parentAgentId: "prev-lead" }), paseo);
    assert.equal(creations.length, 1);
    assert.equal(creations[0]!.parent, undefined);
    assert.equal(creations[0]!.labels?.["paseo.session-role"], "main");
    assert.equal(creations[0]!.labels?.["paseo.parent-agent-id"], undefined);
    assert.ok(creations[0]!.prompt!.includes("（主 Agent）"));
    assert.equal(leadWithParentState.appendedItems.length, 1);

    // 无前缀子 Agent 在 255K 触发接力，显式写入 paseo.session-role="subagent" 并带（子 Agent）正文；影响范围：无前缀子 Agent 信号传播
    await handleAgentTurnAfter(
      deps,
      makeHookEvent(unprefixedSubSnap, "ts1", { parentAgentId: "lead-with-parent" }),
      paseo,
    );
    assert.equal(creations.length, 2);
    assert.equal(creations[1]!.parent, "lead-with-parent");
    assert.equal(creations[1]!.title, "[Handoff] 普通无前缀子任务");
    assert.equal(creations[1]!.labels?.["paseo.session-role"], "subagent");
    assert.equal(creations[1]!.labels?.["paseo.parent-agent-id"], "lead-with-parent");
    assert.ok(creations[1]!.prompt!.startsWith("接力任务（自动 Context Handoff）"));
    assert.ok(creations[1]!.prompt!.includes("（子 Agent）"));
  });
});
