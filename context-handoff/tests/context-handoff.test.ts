import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
// 引入 beforeEach 用于在每条既有单测前隔离宿主 AGENT_CTX_* 与 ~/.agents/env/context-thresholds.env，避免宿主配置污染历史断言；业务背景：保证既有单测 100% 稳定；影响范围：tests/context-handoff.test.ts。
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
import {
  DEFAULT_SETTINGS,
  parseProviderModel,
  type ContextHandoffSettings,
} from "../shared/settings";
import { HANDOFF_NOTICE_KIND, HANDOFF_NOTICE_VERSION } from "../shared/timeline";
import {
  handleAgentTurnAfter,
  isSubagentFinalDeliveryCompleted,
  // 导入角色判定函数用于直接验证 paseo.session-role 优先级与 parentId 回退；业务背景：覆盖 P1/P2 修复；影响范围：单元测试
  resolveSessionRole,
  type AgentCreateOptionsLike,
  type AgentRefLike,
  type AgentSnapshotLike,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
import contributeServer from "../index.server";
import { redactSecrets } from "../server/redact";
import { HandoffStateStore } from "../server/state";
import {
  // 导入上下文提取与标题/角色前缀工具函数，用于直接单元测试 P0-2 与 P0-3 修复；影响范围：新增单元测试
  buildExtractedContext,
  buildHandoffTitle,
  extractRolePrefix,
  type TimelineEntryLike,
  // 引入分页类型以在 createMockPaseo 中支持可选 onRefetch 精确模拟 wholeTurns 尾部返回页；业务背景：覆盖尾部插件/无 turnId 条目测试；影响范围：tests/context-handoff.test.ts。
  type TimelinePageLike,
} from "../server/extractor";

const tempDirs: string[] = [];
// 记录需在既有回归测试期间隔离的 AGENT_CTX_* 环境变量键名，避免宿主机 ~/.zshenv 或 ~/.agents/env/context-thresholds.env 干扰既有默认阈值断言；业务背景：保证既有单测 100% 稳定；影响范围：tests/context-handoff.test.ts。
const ISOLATED_AGENT_CTX_KEYS = [
  "AGENT_CTX_MAIN_HANDOFF_TOKENS",
  "AGENT_CTX_MAIN_COMPACT_TOKENS",
  "AGENT_CTX_SUB_HANDOFF_TOKENS",
  "AGENT_CTX_SUB_COMPACT_TOKENS",
  "AGENT_CTX_ENV_FILE",
] as const;
// 保存每条测试前的宿主环境变量原值用于精确还原；影响范围：tests/context-handoff.test.ts 隔离夹具。
let savedAgentCtxEnv: Record<string, string | undefined> = {};

async function makeTempStore(): Promise<HandoffStateStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "context-handoff-test-"));
  tempDirs.push(dir);
  return new HandoffStateStore(dir);
}

// 每条既有单测执行前屏蔽宿主 AGENT_CTX_* 变量并将 AGENT_CTX_ENV_FILE 指向不存在路径，防止宿主机 .env 文件污染既有阈值行为；影响范围：全部既有单测。
beforeEach(() => {
  // 清空快照对象并记录宿主原始值；影响范围：环境变量还原准备。
  savedAgentCtxEnv = {};
  // 遍历需隔离的 AGENT_CTX_* 变量名，保存宿主机原值并清零以避免宿主机环境干扰单测；影响范围：beforeEach 环境隔离循环。
  for (const key of ISOLATED_AGENT_CTX_KEYS) {
    // 缓存当前环境变量原始值（含 undefined），供 afterEach 精确还原；业务背景：避免单测污染宿主进程环境变量；影响范围：beforeEach。
    savedAgentCtxEnv[key] = process.env[key];
    // 删除进程中该环境变量，使单测默认从干净阈值基线启动；业务背景：消除宿主机已导出的 AGENT_CTX_* 导致断言漂移；影响范围：beforeEach。
    delete process.env[key];
  }
  // 将阈值文件路径指向不存在的临时路径以静默跳过宿主 ~/.agents/env/context-thresholds.env；影响范围：宿主文件隔离。
  process.env.AGENT_CTX_ENV_FILE = path.join(os.tmpdir(), "context-handoff-isolated-nonexistent.env");
});

afterEach(async () => {
  // 还原宿主机原始 AGENT_CTX_* 环境变量，避免跨测试泄漏；影响范围：进程环境还原。
  // 遍历已缓存的环境变量名逐项恢复宿主机原始状态；影响范围：afterEach 环境还原循环。
  for (const key of ISOLATED_AGENT_CTX_KEYS) {
    // 读取该键在测试开始前的原始值快照；业务背景：区分原本未设置与原本有值两种还原路径；影响范围：afterEach。
    const previous = savedAgentCtxEnv[key];
    // 若测试前宿主未设置该变量则从进程环境移除，避免残留字符串 "undefined"；业务背景：保持进程环境与测试前完全一致；影响范围：afterEach。
    if (previous === undefined) {
      // 删除测试期间临时注入的环境变量键；业务背景：防止变量泄漏到后续测试；影响范围：afterEach。
      delete process.env[key];
    // 若测试前宿主已设置该变量则按原值回写；业务背景：保留宿主机原始阈值配置；影响范围：afterEach。
    } else {
      // 恢复测试开始前记录的原始环境变量值；业务背景：避免测试副作用影响同进程其他逻辑；影响范围：afterEach。
      process.env[key] = previous;
    }
  }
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
  /** 记录 session.archive() 被实际调用的次数，用于校验手动归档后不重复调用；影响范围：测试 mock */
  archiveCalls?: number;
}

function createMockPaseo(options?: {
  agents?: Record<string, MockAgentState>;
  providerModels?: Record<string, Array<{ id: string; thinkingOptions?: Array<{ id: string }> }>>;
  providerModes?: Record<string, Array<{ id: string }>>;
  /** 默认自动为 create 创建的接力会话注册 mock 状态，便于验证 send/timeline/反向通知；影响范围：测试 mock */
  autoRegisterCreated?: boolean;
  onCreate?: (opts: AgentCreateOptionsLike & { workspaceId?: string | null; cwd?: string }) => { id: string } | Promise<{ id: string }>;
  onRefresh?: (
    id: string,
    callIndex: number,
    defaultRefresh: () => { agent: AgentSnapshotLike } | null,
  ) => Promise<{ agent: AgentSnapshotLike } | null> | { agent: AgentSnapshotLike } | null;
  onSend?: (id: string, text: string, sendOpts?: Record<string, unknown>) => Promise<void> | void;
  onArchive?: (id: string) => Promise<void> | void;
  // 可选拦截 timeline.refetch 调用以精确模拟宿主 wholeTurns 尾页（含尾部插件或无 turnId 系统条目）；业务背景：不破坏既有 mock 默认切片行为；影响范围：createMockPaseo。
  onRefetch?: (
    // 会话 ID；业务背景：区分多会话测试中的目标会话；影响范围：onRefetch 回调参数。
    id: string,
    // refetch 请求参数；业务背景：断言保持 { direction: "tail", limit: 1, wholeTurns: true } 契约兼容；影响范围：onRefetch 回调参数。
    req: Parameters<AgentRefLike["timeline"]["refetch"]>[0],
    // 默认切片实现回退函数；业务背景：未命中特定场景时沿用既有逻辑；影响范围：onRefetch 回调参数。
    defaultRefetch: () => TimelinePageLike,
  ) => Promise<TimelinePageLike> | TimelinePageLike;
}) {
  const agents = options?.agents ?? {};
  const creations: Array<AgentCreateOptionsLike & { workspaceId?: string | null; cwd?: string }> = [];
  const refreshCounts = new Map<string, number>();
  let seq = 1;

  const registerCreated = (
    id: string,
    opts: AgentCreateOptionsLike & { workspaceId?: string | null; cwd?: string },
  ) => {
    if (options?.autoRegisterCreated === false || agents[id]) return;
    const slashIdx = opts.config.provider.indexOf("/");
    const provider = slashIdx >= 0 ? opts.config.provider.slice(0, slashIdx) : opts.config.provider;
    const model = slashIdx >= 0 ? opts.config.provider.slice(slashIdx + 1) : null;
    agents[id] = {
      snapshot: {
        id,
        provider,
        model,
        cwd: opts.cwd ?? "/repo/app",
        workspaceId: opts.workspaceId ?? null,
        title: opts.title ?? null,
        currentModeId: opts.config.modeId ?? null,
        thinkingOptionId: opts.config.thinkingOptionId ?? null,
        labels: opts.labels ?? {},
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };
  };

  const makeRef = (id: string): AgentRefLike => {
    const getState = (): MockAgentState => {
      const found = agents[id];
      if (!found) throw new Error(`Agent not found: ${id}`);
      return found;
    };

    return {
      get archivedAt() {
        return agents[id]?.snapshot.archivedAt ?? null;
      },
      get activeTurn() {
        return agents[id]?.snapshot.activeTurn ?? null;
      },
      get lastUsage() {
        return agents[id]?.snapshot.lastUsage ?? null;
      },
      current() {
        return agents[id]?.snapshot ?? null;
      },
      async refresh() {
        const count = (refreshCounts.get(id) ?? 0) + 1;
        refreshCounts.set(id, count);
        const defaultRefresh = () => {
          const state = agents[id];
          return state ? { agent: state.snapshot } : null;
        };
        if (options?.onRefresh) {
          return options.onRefresh(id, count, defaultRefresh);
        }
        return defaultRefresh();
      },
      async commands() {
        return { commands: getState().commands };
      },
      queue: { list: async () => ({ held: false, items: [] }) },
      timeline: {
        async refetch(req) {
          // 封装既有默认切片逻辑供 onRefetch 按需回退；业务背景：保持所有历史单测行为零变化；影响范围：timeline.refetch mock。
          const defaultRefetch = (): TimelinePageLike => {
            // 读取当前 mock 会话状态；业务背景：沿用既有 mock 语义；影响范围：defaultRefetch。
            const state = getState();
            // 沿用默认 100 条上限；业务背景：沿用既有 mock 语义；影响范围：defaultRefetch。
            const limit = req?.limit ?? 100;
            // 按 direction 截取头部或尾部条目；业务背景：沿用既有 mock 语义；影响范围：defaultRefetch。
            const entries =
              // 区分 after 与 tail/before 方向切片；业务背景：沿用既有 mock 语义；影响范围：defaultRefetch。
              req?.direction === "after"
                ? state.timeline.slice(0, limit)
                : state.timeline.slice(-limit);
            // 返回标准模拟分页结构；业务背景：沿用既有 mock 语义；影响范围：defaultRefetch。
            return {
              // 固定模拟 epoch；业务背景：沿用既有 mock 语义；影响范围：defaultRefetch。
              epoch: "epoch-1",
              // 标记无更早历史页；业务背景：沿用既有 mock 语义；影响范围：defaultRefetch。
              hasOlder: false,
              // 起始游标置空；业务背景：沿用既有 mock 语义；影响范围：defaultRefetch。
              startCursor: null,
              // 返回切片条目列表；业务背景：沿用既有 mock 语义；影响范围：defaultRefetch。
              entries,
            };
          };
          // 若用例注入 onRefetch 钩子则优先委托其返回定制分页；业务背景：模拟宿主 wholeTurns 尾页追加插件或系统条目；影响范围：timeline.refetch mock。
          if (options?.onRefetch) {
            // 透传会话 ID、请求参数与默认回退实现；业务背景：支持用例同时断言请求签名与构造尾页；影响范围：timeline.refetch mock。
            return options.onRefetch(id, req, defaultRefetch);
          }
          // 未注入钩子时执行原有默认切片；业务背景：保障全部既有单测向后兼容；影响范围：timeline.refetch mock。
          return defaultRefetch();
        },
        async append(item) {
          const state = getState();
          // 模拟 Paseo 0.18.1 宿主行为：归档后实时会话已关闭移除，appendTimelineItem 拒绝写入；业务背景：验证修复 5；影响范围：测试 mock
          if (state.archived) {
            throw new Error(`Unknown agent '${id}'`);
          }
          state.appendedItems.push(item);
          return { seq: 999, epoch: "epoch-1" };
        },
      },
      async send(text, sendOpts) {
        const optsRecord = sendOpts as Record<string, unknown> | undefined;
        if (options?.onSend) {
          await options.onSend(id, text, optsRecord);
        }
        getState().sentMessages.push({ text, options: optsRecord });
      },
      async archive() {
        if (options?.onArchive) {
          await options.onArchive(id);
        }
        const state = getState();
        state.archiveCalls = (state.archiveCalls ?? 0) + 1;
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
        const created = options?.onCreate ? await options.onCreate(payload) : { id: `new-agent-${seq++}` };
        registerCreated(created.id, payload);
        return created;
      },
    },
    workspaces: {
      ref(workspaceId: string) {
        return {
          agents: {
            async create(createOpts) {
              const payload = { ...createOpts, workspaceId };
              creations.push(payload);
              const created = options?.onCreate ? await options.onCreate(payload) : { id: `new-agent-${seq++}` };
              registerCreated(created.id, payload);
              return created;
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
  // 同步更新用例标题与上下文用量以匹配新主会话默认阈值 250k/300k；业务背景：默认阈值对齐 250K/300K；影响范围：main-1 单测。
  it("triggers main agent handoff at 250k, prevents duplicates, and triggers /compact fallback at 300k", async () => {
    const store = await makeTempStore();
    const snapshot: AgentSnapshotLike = {
      id: "main-1",
      provider: "legacy",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "Fix vehicle center flow",
      currentModeId: "auto",
      thinkingOptionId: "high",
      labels: { "custom.tag": "keep-me" },
      // 对齐新主会话 250k Handoff 阈值（设 255k，低于 300k compact）；影响范围：main-1 首轮触发。
      lastUsage: { contextWindowUsedTokens: 255_000 },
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
    const deps = { store, getSettings: () => ({ ...DEFAULT_SETTINGS, silentMainHandoff: false, mainHandoffStrategy: "new-session" as const }) };

    // 1. 达到 305K -> 创建独立顶层主会话，追加 timeline row，不归档旧会话，不发 /compact
    await handleAgentTurnAfter(deps, makeHookEvent(snapshot, "turn-1"), paseo);
    assert.equal(creations.length, 1);
    assert.equal(creations[0]!.workspaceId, "ws-1");
    assert.equal(creations[0]!.parent, undefined);
    assert.equal(creations[0]!.title, "[Handoff] Fix vehicle center flow");
    assert.equal(creations[0]!.config.provider, "legacy/gemini-4-neon");
    assert.equal(creations[0]!.config.modeId, "auto");
    assert.equal(creations[0]!.config.thinkingOptionId, "high");
    assert.equal(creations[0]!.labels?.["custom.tag"], "keep-me");
    // 断言主控自动 Handoff 显式写入 paseo.session-role="main"；业务背景：与 session-dock 共享权威角色信号；影响范围：主控接力 labels
    assert.equal(creations[0]!.labels?.["paseo.session-role"], "main");
    assert.equal(creations[0]!.labels?.["paseo.parent-agent-id"], undefined);
    // 修复 2：create 不再直接携带 prompt，改为通过固定 messageId 投递首条 prompt；影响范围：create/send 时序回归断言
    assert.equal(creations[0]!.prompt, undefined);
    const createdMainPrompt = agents["new-agent-1"]!.sentMessages[0]!.text;
    assert.ok(!createdMainPrompt.includes("sk-proj-secret1234567890abcdef"));
    assert.ok(createdMainPrompt.includes("[REDACTED]"));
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

    // 2. 达到 270K（turn-2，低于 300K /compact 阈值）-> 幂等去重，不再创建新会话，也不发 /compact；影响范围：幂等校验。
    agents["main-1"]!.snapshot = {
      ...snapshot,
      // 使用 270k 验证已 handoff 且未达 300k 压缩线时不发 /compact；影响范围：main-1 次轮。
      lastUsage: { contextWindowUsedTokens: 270_000 },
    };
    agents["main-1"]!.timeline.push(
      makeTurnEntry(4, "turn-2", { type: "user_message", text: "继续推进" }),
    );
    await handleAgentTurnAfter(deps, makeHookEvent(agents["main-1"]!.snapshot, "turn-2"), paseo);
    assert.equal(creations.length, 1);
    assert.equal(state.sentMessages.length, 0);

    // 3. 达到 305K（turn-3，>= 300K /compact 阈值）-> 不重复 Handoff，发送 /compact 作为压缩兜底；影响范围：压缩兜底校验。
    agents["main-1"]!.snapshot = {
      ...snapshot,
      // 使用 305k 触发新主会话 300k /compact 兜底；影响范围：main-1 第三轮。
      lastUsage: { contextWindowUsedTokens: 305_000 },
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

    const { paseo, creations, agents } = createMockPaseo({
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
    assert.equal(creations[0]!.prompt, undefined);
    const createdSubPrompt = agents["new-agent-1"]!.sentMessages[0]!.text;
    assert.ok(createdSubPrompt.includes("[rd]"));
    assert.ok(createdSubPrompt.includes("[PASEO-EFFICIENCY-GUARD]"));

    // 父 Agent 收到包含新子 Agent ID 与交接路径的通知
    assert.equal(parentState.sentMessages.length, 1);
    assert.ok(parentState.sentMessages[0]!.text.includes("new-agent-1"));
    assert.ok(parentState.sentMessages[0]!.text.includes("sub-1"));
    assert.equal(parentState.sentMessages[0]!.options?.activeTurnBehavior, "queue");
    // 断言 P0-1：子 Agent 使用 queue 投递通知父 Agent 时必传发送方 sourceAgentId；影响范围：子 Agent 通知父 Agent 回归校验
    assert.equal(parentState.sentMessages[0]!.options?.sourceAgentId, "sub-1");

    // 默认开启 archiveDelayMinutes=30 延迟归档：此时仅登记待归档记录（dueAt=null），不立即归档旧子 Agent
    assert.equal(subState.archived, false);
    assert.equal(subState.sentMessages.length, 0);
    const pendingSub1 = await store.getPendingArchive("sub-1");
    assert.ok(pendingSub1);
    assert.equal(pendingSub1.successorId, "new-agent-1");
    assert.equal(pendingSub1.dueAt, null);
    assert.ok(parentState.sentMessages[0]!.text.includes("将于 30 分钟后（successor 首轮完成后）归档"));
  });

  it("triggers subagent /compact fallback at 300k when archiving is disabled or handoff already ran", async () => {
    const store = await makeTempStore();
    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      archiveOldSubagentOnHandoff: false,
    };
    const subSnap: AgentSnapshotLike = {
      id: "sub-2",
      provider: "legacy",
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
    // 调整旧断言：关闭归档但本轮刚完成 Handoff 投递时应跳过本轮 /compact，避免同轮交接后误压缩旧会话；业务背景：场景 B；影响范围：旧单测适配。
    assert.equal(subState.sentMessages.length, 0);

    // 追加次轮对话：未启用自动归档的旧子会话在 Handoff 后的下一轮继续达到 300K 阈值时，才应正常触发 /compact 兜底；业务背景：场景 E；影响范围：旧单测次轮兜底校验。
    subState.snapshot = { ...subSnap, lastUsage: { contextWindowUsedTokens: 315_000 } };
    // 追加次轮时间线记录使 tailPage turnId 与事件一致；业务背景：满足 handleAgentTurnAfter 尾回合校验；影响范围：单测夹具。
    subState.timeline.push(makeTurnEntry(2, "turn-q2", { type: "user_message", text: "继续补跑" }));
    // 触发旧子会话次轮结束事件验证 /compact 兜底生效；业务背景：场景 E；影响范围：handleAgentTurnAfter 次轮调用。
    await handleAgentTurnAfter(
      { store, getSettings: () => settings },
      makeHookEvent(subState.snapshot, "turn-q2"),
      paseo,
    );
    // 确认次轮不再重复创建接力会话；业务背景：幂等防重复 Handoff；影响范围：创建次数断言。
    assert.equal(creations.length, 1);
    // 确认次轮正常发送一次 /compact 兜底命令；业务背景：场景 E；影响范围：压缩兜底断言。
    assert.equal(subState.sentMessages.length, 1);
    // 校验发送正文为 /compact；业务背景：场景 E；影响范围：压缩命令内容断言。
    assert.equal(subState.sentMessages[0]!.text, "/compact");
    // 校验压缩兜底沿用 steer 投递模式；业务背景：场景 E；影响范围：压缩投递选项断言。
    assert.equal(subState.sentMessages[0]!.options?.activeTurnBehavior, "steer");
  });

  it("supports custom provider/model and retries without thinkingOptionId on create failure", async () => {
    const store = await makeTempStore();
    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      silentMainHandoff: false,
      mainHandoffStrategy: "new-session",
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
    const deps = { store, getSettings: () => ({ ...DEFAULT_SETTINGS, silentMainHandoff: false, mainHandoffStrategy: "new-session" as const }) };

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
    const { paseo, creations, agents } = createMockPaseo({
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
    // 注入测试依赖（临时 store 与传统自动续跑阈值配置）；影响范围：handleAgentTurnAfter 执行环境
    const deps = { store, getSettings: () => ({ ...DEFAULT_SETTINGS, silentMainHandoff: false }) };

    // 分别触发主控（305K）与子 Agent（255K）的 turnAfter 自动接力；影响范围：主控与子 Agent 接力执行
    await handleAgentTurnAfter(deps, makeHookEvent(mainSnap, "t-main"), paseo);
    await handleAgentTurnAfter(deps, makeHookEvent(subSnap, "t-sub", { parentAgentId: "parent-cr-test" }), paseo);

    // 确认两组均成功触发接力创建；影响范围：创建次数断言
    assert.equal(creations.length, 2);
    // 主控新标题与接力 Prompt 开头均不得被贴上 [cr]；影响范围：主控角色防误标断言
    assert.equal(creations[0]!.title, "[Handoff] 分析最近会话优化 [cr] 协作流程");
    assert.equal(creations[0]!.prompt, undefined);
    assert.ok(agents["new-agent-1"]!.sentMessages[0]!.text.startsWith("接力任务（自动 Context Handoff）"));
    // 子 Agent 剥离重复 [Handoff] 并准确保留 [rd]（不误标为 [cr]）；影响范围：子 Agent 角色保留断言
    assert.equal(creations[1]!.title, "[Handoff] [rd] 修复提取逻辑（待 [cr] 审查）");
    assert.equal(creations[1]!.prompt, undefined);
    assert.ok(agents["new-agent-2"]!.sentMessages[0]!.text.startsWith("[rd] 接力任务（自动 Context Handoff）"));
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
    // 2) 构造带 parentAgentId 但显式标注 paseo.session-role=" Main " 的主控交接会话：220K（>200K 子阈值但 <250K 主阈值）不触发，260K 触发主控接力；影响范围：主控接力阈值与产物校验
    const leadWithParentSnap: AgentSnapshotLike = {
      id: "lead-with-parent",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "[led] 跨 Agent 主控交接",
      currentModeId: "auto",
      labels: { "paseo.session-role": " Main ", "paseo.parent-agent-id": "prev-lead" },
      // 对齐新主/子默认阈值（250k/200k），设 220k 处于两者之间验证主控不被 200k 误触发；影响范围：主控阈值隔离。
      lastUsage: { contextWindowUsedTokens: 220_000 },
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

    const { paseo, creations, agents } = createMockPaseo({
      agents: {
        "lead-with-parent": leadWithParentState,
        "sub-unprefixed": unprefixedSubState,
      },
    });
    const deps = { store, getSettings: () => ({ ...DEFAULT_SETTINGS, silentMainHandoff: false }) };

    // 220K 时主控因显式 main 标签不得按 200K 子 Agent 阈值提前 Handoff；影响范围：200K 阈值隔离
    await handleAgentTurnAfter(deps, makeHookEvent(leadWithParentSnap, "t1", { parentAgentId: "prev-lead" }), paseo);
    assert.equal(creations.length, 0);

    // 升至 260K 后按主控 250K 阈值触发 Handoff，创建顶层主会话且写入 paseo.session-role="main"；影响范围：主控接力执行
    leadWithParentState.snapshot = { ...leadWithParentSnap, lastUsage: { contextWindowUsedTokens: 260_000 } };
    leadWithParentState.timeline.push(makeTurnEntry(2, "t2", { type: "user_message", text: "继续分析" }));
    await handleAgentTurnAfter(deps, makeHookEvent(leadWithParentState.snapshot, "t2", { parentAgentId: "prev-lead" }), paseo);
    assert.equal(creations.length, 1);
    assert.equal(creations[0]!.parent, undefined);
    assert.equal(creations[0]!.labels?.["paseo.session-role"], "main");
    assert.equal(creations[0]!.labels?.["paseo.parent-agent-id"], undefined);
    assert.equal(creations[0]!.prompt, undefined);
    assert.ok(agents["new-agent-1"]!.sentMessages[0]!.text.includes("（主 Agent）"));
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
    assert.equal(creations[1]!.prompt, undefined);
    assert.ok(agents["new-agent-2"]!.sentMessages[0]!.text.startsWith("接力任务（自动 Context Handoff）"));
    assert.ok(agents["new-agent-2"]!.sentMessages[0]!.text.includes("（子 Agent）"));
  });
});

// 验证旧会话「延迟归档 + 双向关联」完整生命周期：设置默认值、0/-1/>0 分支、首轮门控、重启恢复、手动归档清理、反向通知行与 Prompt 元信息；影响范围：本次需求核心回归
describe("delayed archive & bidirectional handoff links", () => {
  it("defaults archiveDelayMinutes to 30 and includes it in sameSettings comparison", async () => {
    const settingsMod = await import("../shared/settings");
    const defaults = settingsMod.DEFAULT_SETTINGS as ContextHandoffSettings & { archiveDelayMinutes?: number };
    assert.equal(defaults.archiveDelayMinutes, 30);

    const a = { ...settingsMod.DEFAULT_SETTINGS, archiveDelayMinutes: 30 } as ContextHandoffSettings;
    const b = { ...settingsMod.DEFAULT_SETTINGS, archiveDelayMinutes: 15 } as ContextHandoffSettings;
    assert.equal(settingsMod.sameSettings(a, a), true);
    assert.equal(settingsMod.sameSettings(a, b), false);
  });

  it("archives immediately when archiveDelayMinutes is 0 without waiting for successor first turn", async () => {
    const store = await makeTempStore();
    const settings = {
      ...DEFAULT_SETTINGS,
      archiveOldSubagentOnHandoff: true,
      archiveDelayMinutes: 0,
    } as ContextHandoffSettings;

    const parentSnap: AgentSnapshotLike = {
      id: "parent-imm",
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
      id: "sub-imm",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "[rd] 立即归档任务",
      currentModeId: "bypassPermissions",
      labels: { "paseo.parent-agent-id": "parent-imm" },
      lastUsage: { contextWindowUsedTokens: 255_000 },
      archivedAt: null,
      activeTurn: null,
    };

    const subState: MockAgentState = {
      snapshot: subSnap,
      timeline: [makeTurnEntry(1, "t1", { type: "user_message", text: "[rd] 立即归档" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };
    const parentState: MockAgentState = {
      snapshot: parentSnap,
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const { paseo } = createMockPaseo({
      agents: { "parent-imm": parentState, "sub-imm": subState },
      autoRegisterCreated: true,
    });

    await handleAgentTurnAfter(
      { store, getSettings: () => settings },
      makeHookEvent(subSnap, "t1", { parentAgentId: "parent-imm" }),
      paseo,
    );

    assert.equal(subState.archived, true);
    assert.equal(subState.archiveCalls, 1);
    const pendingList = await (store as unknown as { listPendingArchives?: () => Promise<unknown[]> }).listPendingArchives?.();
    assert.deepEqual(pendingList ?? [], []);
  });

  it("never archives when archiveDelayMinutes is -1 even after successor completes first turn", async () => {
    const store = await makeTempStore();
    const settings = {
      ...DEFAULT_SETTINGS,
      archiveOldSubagentOnHandoff: true,
      archiveOldMainOnHandoff: true,
      archiveDelayMinutes: -1,
    } as ContextHandoffSettings;

    const mainSnap: AgentSnapshotLike = {
      id: "main-never",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "永不自动归档主控",
      currentModeId: "auto",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 305_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const mainState: MockAgentState = {
      snapshot: mainSnap,
      timeline: [makeTurnEntry(1, "t1", { type: "user_message", text: "主控任务" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };

    const { paseo, creations, agents } = createMockPaseo({
      agents: { "main-never": mainState },
      autoRegisterCreated: true,
    });

    await handleAgentTurnAfter({ store, getSettings: () => settings }, makeHookEvent(mainSnap, "t1"), paseo);
    assert.equal(creations.length, 1);
    assert.equal(mainState.archived, false);

    const successorId = "new-agent-1";
    agents[successorId]!.timeline.push(makeTurnEntry(1, "succ-t1", { type: "assistant_message", text: "done" }));
    await handleAgentTurnAfter(
      { store, getSettings: () => settings },
      makeHookEvent(agents[successorId]!.snapshot, "succ-t1"),
      paseo,
    );

    assert.equal(mainState.archived, false);
    assert.equal(mainState.archiveCalls, 0);
    const pendingList = await (store as unknown as { listPendingArchives?: () => Promise<unknown[]> }).listPendingArchives?.();
    assert.deepEqual(pendingList ?? [], []);
  });

  it("starts countdown only after successor completes first turn, ignores non-completed turns, and archives when due", async () => {
    const store = await makeTempStore();
    let currentTime = new Date("2026-11-29T10:00:00.000Z").getTime();
    const fakeTimers = new Map<number, { delay: number; fn: () => void }>();
    let nextTimerId = 1;

    const engineMod = await import("../server/handoff-engine");
    const ArchiveSchedulerCtor = (engineMod as Record<string, unknown>).ArchiveScheduler as new (opts?: {
      now?: () => Date;
      setTimeoutFn?: (fn: () => void, ms: number) => unknown;
      clearTimeoutFn?: (handle: unknown) => void;
    }) => { dispose(): void; has(id: string): boolean };
    assert.ok(ArchiveSchedulerCtor, "ArchiveScheduler must be exported from server/handoff-engine");

    const scheduler = new ArchiveSchedulerCtor({
      now: () => new Date(currentTime),
      setTimeoutFn: (fn, ms) => {
        const id = nextTimerId++;
        fakeTimers.set(id, { delay: ms, fn });
        return id;
      },
      clearTimeoutFn: (handle) => {
        fakeTimers.delete(handle as number);
      },
    });

    const settings = {
      ...DEFAULT_SETTINGS,
      archiveOldSubagentOnHandoff: true,
      archiveDelayMinutes: 30,
    } as ContextHandoffSettings;

    const parentSnap: AgentSnapshotLike = {
      id: "parent-delay",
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
      id: "sub-delay",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "[rd] 延迟归档任务",
      currentModeId: "bypassPermissions",
      labels: { "paseo.parent-agent-id": "parent-delay" },
      lastUsage: { contextWindowUsedTokens: 255_000 },
      archivedAt: null,
      activeTurn: null,
    };

    const subState: MockAgentState = {
      snapshot: subSnap,
      timeline: [makeTurnEntry(1, "t1", { type: "user_message", text: "[rd] 延迟归档" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };
    const parentState: MockAgentState = {
      snapshot: parentSnap,
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const { paseo, agents } = createMockPaseo({
      agents: { "parent-delay": parentState, "sub-delay": subState },
      autoRegisterCreated: true,
    });

    const deps = {
      store,
      getSettings: () => settings,
      now: () => new Date(currentTime),
      scheduler,
    } as Parameters<typeof handleAgentTurnAfter>[0];

    // 1. 触发 Handoff：旧子会话不应被立即归档，且此时尚无定时器（因 successor 未完成首轮）
    await handleAgentTurnAfter(deps, makeHookEvent(subSnap, "t1", { parentAgentId: "parent-delay" }), paseo);
    assert.equal(subState.archived, false);
    assert.equal(fakeTimers.size, 0);
    assert.equal(scheduler.has("sub-delay"), false);

    // 验证父会话通知中携带旧子会话 ID 与延迟归档说明
    assert.equal(parentState.sentMessages.length, 1);
    assert.ok(parentState.sentMessages[0]!.text.includes("sub-delay"));
    assert.ok(parentState.sentMessages[0]!.text.includes("将于 30 分钟后（successor 首轮完成后）归档"));

    // 2. successor 首轮失败/取消：不得开始计时，不得归档
    const successorSnap = agents["new-agent-1"]!.snapshot;
    await handleAgentTurnAfter(
      deps,
      { ...makeHookEvent(successorSnap, "succ-fail"), outcome: { kind: "failed", error: { message: "boom" } } },
      paseo,
    );
    assert.equal(subState.archived, false);
    assert.equal(fakeTimers.size, 0);

    // 3. 10 分钟后 successor 才完成首轮 -> 此刻开始计时 dueAt = t + 30min
    currentTime += 10 * 60_000;
    agents["new-agent-1"]!.timeline.push(makeTurnEntry(1, "succ-ok-1", { type: "assistant_message", text: "ok" }));
    await handleAgentTurnAfter(deps, makeHookEvent(successorSnap, "succ-ok-1"), paseo);
    assert.equal(subState.archived, false);
    assert.equal(fakeTimers.size, 1);
    const [firstEntry] = [...fakeTimers.entries()];
    assert.equal(firstEntry![1].delay, 30 * 60_000);

    // 4. 5 分钟后 successor 完成第二轮 -> 不应重置 dueAt（定时器仍只有一个且保持原到期时间）
    currentTime += 5 * 60_000;
    agents["new-agent-1"]!.timeline.push(makeTurnEntry(2, "succ-ok-2", { type: "assistant_message", text: "ok2" }));
    await handleAgentTurnAfter(deps, makeHookEvent(successorSnap, "succ-ok-2"), paseo);
    assert.equal(fakeTimers.size, 1);
    assert.equal(subState.archived, false);

    // 5. 推进到 30 分钟到期点并触发定时器回调 -> 核对未归档且无 activeTurn 后执行归档并清理待办
    currentTime += 25 * 60_000;
    const timerCallback = firstEntry![1].fn;
    fakeTimers.delete(firstEntry![0]);
    timerCallback();
    // 等待异步 executePendingArchive 完成
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(subState.archived, true);
    assert.equal(subState.archiveCalls, 1);
    scheduler.dispose();
  });

  it("restores pending archives on startup/reload, handles overdue and >2^31-1ms timers, and cleans manually archived sessions", async () => {
    const store = await makeTempStore();
    const engineMod = await import("../server/handoff-engine");
    const restorePendingArchives = (engineMod as Record<string, unknown>).restorePendingArchives as (
      deps: Parameters<typeof handleAgentTurnAfter>[0],
      paseo: PaseoServerLike,
    ) => Promise<void>;
    const ArchiveSchedulerCtor = (engineMod as Record<string, unknown>).ArchiveScheduler as new (opts?: {
      now?: () => Date;
      setTimeoutFn?: (fn: () => void, ms: number) => unknown;
      clearTimeoutFn?: (handle: unknown) => void;
    }) => { dispose(): void; has(id: string): boolean };

    assert.ok(restorePendingArchives, "restorePendingArchives must be exported from server/handoff-engine");

    const nowMs = new Date("2026-11-29T12:00:00.000Z").getTime();
    const scheduledDelays: number[] = [];
    const scheduler = new ArchiveSchedulerCtor({
      now: () => new Date(nowMs),
      setTimeoutFn: (_fn, ms) => {
        scheduledDelays.push(ms);
        return scheduledDelays.length;
      },
      clearTimeoutFn: () => undefined,
    });

    // 构造 4 条持久化待归档记录：已过期、已手动归档、有 activeTurn 应延后、超大延迟 > 2^31-1ms 需分段
    const upsertPendingArchive = (store as unknown as {
      upsertPendingArchive: (rec: {
        oldAgentId: string;
        successorId: string;
        delayMinutes: number;
        dueAt: number | null;
        createdAt: string;
      }) => Promise<unknown>;
    }).upsertPendingArchive;
    assert.ok(upsertPendingArchive, "upsertPendingArchive must exist on HandoffStateStore");

    await upsertPendingArchive.call(store, {
      oldAgentId: "old-overdue",
      successorId: "succ-1",
      delayMinutes: 30,
      dueAt: nowMs - 5_000,
      createdAt: "2026-11-29T11:00:00.000Z",
    });
    await upsertPendingArchive.call(store, {
      oldAgentId: "old-manual",
      successorId: "succ-2",
      delayMinutes: 30,
      dueAt: nowMs - 1_000,
      createdAt: "2026-11-29T11:00:00.000Z",
    });
    await upsertPendingArchive.call(store, {
      oldAgentId: "old-active",
      successorId: "succ-3",
      delayMinutes: 30,
      dueAt: nowMs - 1_000,
      createdAt: "2026-11-29T11:00:00.000Z",
    });
    await upsertPendingArchive.call(store, {
      oldAgentId: "old-huge",
      successorId: "succ-4",
      delayMinutes: 60_000, // ~41.6 天 > 2^31-1ms
      dueAt: nowMs + 60_000 * 60_000,
      createdAt: "2026-11-29T11:00:00.000Z",
    });

    const baseSnap = (id: string, extra?: Partial<AgentSnapshotLike>): AgentSnapshotLike => ({
      id,
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: id,
      currentModeId: "auto",
      archivedAt: null,
      activeTurn: null,
      ...extra,
    });

    const overdueState: MockAgentState = {
      snapshot: baseSnap("old-overdue"),
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };
    const manualState: MockAgentState = {
      snapshot: baseSnap("old-manual", { archivedAt: "2026-11-29T11:30:00.000Z" }),
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: true,
      archiveCalls: 0,
    };
    const activeState: MockAgentState = {
      snapshot: baseSnap("old-active", { activeTurn: { turnId: "running-1" } }),
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };
    const hugeState: MockAgentState = {
      snapshot: baseSnap("old-huge"),
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };

    const { paseo } = createMockPaseo({
      agents: {
        "old-overdue": overdueState,
        "old-manual": manualState,
        "old-active": activeState,
        "old-huge": hugeState,
      },
    });

    await restorePendingArchives(
      {
        store,
        getSettings: () => DEFAULT_SETTINGS,
        now: () => new Date(nowMs),
        scheduler,
      } as Parameters<typeof handleAgentTurnAfter>[0],
      paseo,
    );

    // 已过期且无 activeTurn -> 立即归档并清理
    assert.equal(overdueState.archived, true);
    assert.equal(overdueState.archiveCalls, 1);

    // 已被手动归档 -> 静默清理，不重复调用 archive()
    assert.equal(manualState.archiveCalls, 0);

    // 有 activeTurn -> 不得归档，重排重试定时器
    assert.equal(activeState.archived, false);
    assert.equal(activeState.archiveCalls, 0);

    // 超大延迟 -> 分段 clamp 到 <= 2^31 - 1 ms
    assert.ok(scheduledDelays.includes(2_147_483_647));
    assert.ok(scheduledDelays.every((ms) => ms <= 2_147_483_647));

    const remaining = await (store as unknown as {
      listPendingArchives: () => Promise<Array<{ oldAgentId: string }>>;
    }).listPendingArchives();
    const remainingIds = remaining.map((r) => r.oldAgentId).sort();
    assert.deepEqual(remainingIds, ["old-active", "old-huge"]);
    scheduler.dispose();
  });

  it("writes bidirectional timeline notices and includes previous agentId, title, and transcript path in handoff prompt", async () => {
    const store = await makeTempStore();
    const settings = {
      ...DEFAULT_SETTINGS,
      silentMainHandoff: false,
      archiveOldMainOnHandoff: true,
      archiveDelayMinutes: 30,
    } as ContextHandoffSettings;

    const mainSnap: AgentSnapshotLike = {
      id: "main-bidir",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "排查支付回调超时问题",
      currentModeId: "auto",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 305_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const mainState: MockAgentState = {
      snapshot: mainSnap,
      timeline: [makeTurnEntry(1, "t1", { type: "user_message", text: "分析支付超时" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const { paseo, creations, agents } = createMockPaseo({
      agents: { "main-bidir": mainState },
      autoRegisterCreated: true,
    });

    await handleAgentTurnAfter({ store, getSettings: () => settings }, makeHookEvent(mainSnap, "t1"), paseo);

    assert.equal(creations.length, 1);
    assert.equal(creations[0]!.prompt, undefined);
    const prompt = agents["new-agent-1"]!.sentMessages[0]!.text;
    const handoffRecord = await store.getAgentState("main-bidir");

    // 1. 接力首条 prompt 明确写出上一会话 agentId、标题与 transcript 路径
    assert.ok(prompt.includes("main-bidir"));
    assert.ok(prompt.includes("排查支付回调超时问题"));
    assert.ok(prompt.includes(handoffRecord.handoffFilePath!));

    // 2. 旧会话时间线含指向 successor 的通知行
    assert.equal(mainState.appendedItems.length, 1);
    const forwardData = mainState.appendedItems[0]!.data as Record<string, unknown>;
    assert.equal(forwardData.sourceAgentId, "main-bidir");
    assert.equal(forwardData.targetAgentId, "new-agent-1");

    // 3. successor 会话时间线含反向通知行（复用同一 kind/version，指向旧会话）
    const successorState = agents["new-agent-1"]!;
    assert.equal(successorState.appendedItems.length, 1);
    assert.equal(successorState.appendedItems[0]!.kind, HANDOFF_NOTICE_KIND);
    assert.equal(successorState.appendedItems[0]!.version, HANDOFF_NOTICE_VERSION);
    const reverseData = successorState.appendedItems[0]!.data as Record<string, unknown>;
    assert.equal(reverseData.sourceAgentId, "main-bidir");
    assert.equal(reverseData.targetAgentId, "new-agent-1");
    assert.equal(reverseData.direction, "incoming");
    assert.equal(reverseData.sourceTitle, "排查支付回调超时问题");
    assert.equal(reverseData.handoffFilePath, handoffRecord.handoffFilePath);
  });
});

// 独立 CR 5 项 P1 阻塞项回归测试：覆盖启动恢复入口、早于待办的完成边界、refresh 抛错保留重试、两次 RPC 间状态竞态及立即归档正向通知；影响范围：P1 收口验证
describe("CR P1 fixes regression", () => {
  it("P1-1: restores overdue and future pending archives through plugin contribute entry", async () => {
    const engineMod = await import("../server/handoff-engine");
    const ArchiveSchedulerCtor = engineMod.ArchiveScheduler;
    const nowMs = new Date("2026-11-30T00:00:00.000Z").getTime();

    // Case A: 若宿主上下文提供 paseo，零会话事件时直接恢复已到期任务并重装未来定时器
    const storeA = await makeTempStore();
    await storeA.upsertPendingArchive({
      oldAgentId: "startup-overdue",
      successorId: "succ-a1",
      delayMinutes: 10,
      dueAt: nowMs - 1_000,
      createdAt: "2026-11-29T23:40:00.000Z",
    });
    await storeA.upsertPendingArchive({
      oldAgentId: "startup-future",
      successorId: "succ-a2",
      delayMinutes: 10,
      dueAt: nowMs + 60_000,
      createdAt: "2026-11-29T23:55:00.000Z",
    });

    const overdueSnap: AgentSnapshotLike = {
      id: "startup-overdue",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "Overdue",
      currentModeId: "auto",
      archivedAt: null,
      activeTurn: null,
    };
    const futureSnap: AgentSnapshotLike = { ...overdueSnap, id: "startup-future", title: "Future" };
    const overdueState: MockAgentState = {
      snapshot: overdueSnap,
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };
    const futureState: MockAgentState = {
      snapshot: futureSnap,
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };
    const { paseo: paseoA } = createMockPaseo({
      agents: { "startup-overdue": overdueState, "startup-future": futureState },
    });

    const scheduledDelaysA: number[] = [];
    const schedulerA = new ArchiveSchedulerCtor({
      now: () => new Date(nowMs),
      setTimeoutFn: (_fn, ms) => {
        scheduledDelaysA.push(ms);
        return scheduledDelaysA.length;
      },
      clearTimeoutFn: () => undefined,
    });

    const cleanupA = (
      contributeServer as unknown as (
        server: Record<string, unknown>,
        overrides?: Record<string, unknown>,
      ) => () => void
    )(
      {
        paseo: paseoA,
        registerSettings: () => ({
          read: async () => ({ status: "ready", revision: "1", values: DEFAULT_SETTINGS }),
          subscribe: () => () => undefined,
        }),
        addHook: () => () => undefined,
      },
      { store: storeA, scheduler: schedulerA, now: () => new Date(nowMs) },
    );

    // 定义恢复完成等待上限（1000ms），替代固定 20ms 脆弱延时以消除高负载 I/O 竞态误报；业务背景：CR R3 发现 20ms 固定等待在并发或磁盘繁忙时偶发未完成恢复；影响范围：Case A 异步恢复测试稳定性。
    const recoveryDeadlineMs = Date.now() + 1_000;
    // 以 5ms 间隔有界轮询可观察恢复完成条件（过期会话已归档且将来会话定时器已登记）；业务背景：不改变任何业务断言语义，仅等待异步恢复落盘与排程收口；影响范围：Case A 恢复完成等待。
    while ((!overdueState.archived || !schedulerA.has("startup-future")) && Date.now() < recoveryDeadlineMs) {
      // 每次让出事件循环 5ms 等待 storeA 读盘与归档/定时回调完成；业务背景：避免忙等占用 CPU 导致恢复协程饥饿；影响范围：Case A 有界轮询步长。
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(overdueState.archived, true);
    assert.equal(overdueState.archiveCalls, 1);
    assert.equal(schedulerA.has("startup-future"), true);
    assert.deepEqual(scheduledDelaysA, [60_000]);
    cleanupA();

    // Case B: 对齐 Paseo 0.18.1 无 server.paseo 契约，非 turn 生命周期钩子（如 workspace.create.after）也能兜底触发恢复
    const storeB = await makeTempStore();
    await storeB.upsertPendingArchive({
      oldAgentId: "hook-overdue",
      successorId: "succ-b1",
      delayMinutes: 10,
      dueAt: nowMs - 1_000,
      createdAt: "2026-11-29T23:40:00.000Z",
    });
    const hookOverdueState: MockAgentState = {
      snapshot: { ...overdueSnap, id: "hook-overdue" },
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };
    const { paseo: paseoB } = createMockPaseo({ agents: { "hook-overdue": hookOverdueState } });
    const hooksMap = new Map<string, (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<unknown>>();
    const schedulerB = new ArchiveSchedulerCtor({
      now: () => new Date(nowMs),
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => undefined,
    });

    const cleanupB = (
      contributeServer as unknown as (
        server: Record<string, unknown>,
        overrides?: Record<string, unknown>,
      ) => () => void
    )(
      {
        registerSettings: () => ({
          read: async () => ({ status: "ready", revision: "1", values: DEFAULT_SETTINGS }),
          subscribe: () => () => undefined,
        }),
        addHook: (name: string, fn: (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<unknown>) => {
          hooksMap.set(name, fn);
          return () => hooksMap.delete(name);
        },
      },
      { store: storeB, scheduler: schedulerB, now: () => new Date(nowMs) },
    );

    const wsAfterHook = hooksMap.get("workspace.create.after");
    assert.ok(wsAfterHook, "contribute should register workspace.create.after fallback hook");
    await wsAfterHook!({ workspace: { id: "ws-1" } }, { paseo: paseoB });
    assert.equal(hookOverdueState.archived, true);
    cleanupB();
  });

  it("P1-2: activates pending archive timer even if successor turn.after arrives during prompt delivery and retries send with fixed messageId", async () => {
    const store = await makeTempStore();
    const nowMs = new Date("2026-11-30T01:00:00.000Z").getTime();
    const fakeTimers: Array<{ delay: number; fn: () => void }> = [];
    const engineMod = await import("../server/handoff-engine");
    const scheduler = new engineMod.ArchiveScheduler({
      now: () => new Date(nowMs),
      setTimeoutFn: (fn, ms) => {
        fakeTimers.push({ delay: ms, fn });
        return fakeTimers.length;
      },
      clearTimeoutFn: () => undefined,
    });

    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      silentMainHandoff: false,
      archiveOldMainOnHandoff: true,
      archiveDelayMinutes: 30,
    };
    const mainSnap: AgentSnapshotLike = {
      id: "main-boundary",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "登记边界测试",
      currentModeId: "auto",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 305_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const mainState: MockAgentState = {
      snapshot: mainSnap,
      timeline: [makeTurnEntry(1, "t-orig", { type: "user_message", text: "边界测试" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const seenMessageIds: Array<string | undefined> = [];
    let sendAttempt = 0;
    const deps = { store, getSettings: () => settings, now: () => new Date(nowMs), scheduler };

    const { paseo, creations, agents } = createMockPaseo({
      agents: { "main-boundary": mainState },
      onSend: async (id, _text, sendOpts) => {
        if (id !== "new-agent-1") return;
        sendAttempt++;
        seenMessageIds.push(sendOpts?.messageId as string | undefined);
        // 首次投递模拟瞬态失败，验证固定 messageId 重试语义
        if (sendAttempt === 1) {
          throw new Error("transient send failure");
        }
        // 在第二次 send 返回前即同步触发 successor 首轮完成事件（登记边界并发窗口）
        agents["new-agent-1"]!.timeline.push(
          makeTurnEntry(1, "succ-t1", { type: "assistant_message", text: "early done" }),
        );
        await handleAgentTurnAfter(deps, makeHookEvent(agents["new-agent-1"]!.snapshot, "succ-t1"), paseo);
      },
    });

    await handleAgentTurnAfter(deps, makeHookEvent(mainSnap, "t-orig"), paseo);

    assert.equal(creations.length, 1);
    assert.equal(creations[0]!.prompt, undefined);
    assert.equal(sendAttempt, 2);
    assert.ok(seenMessageIds[0], "initial prompt delivery must pass fixed messageId");
    assert.equal(seenMessageIds[0], seenMessageIds[1]);

    const pending = await store.getPendingArchive("main-boundary");
    assert.ok(pending);
    assert.equal(pending.dueAt, nowMs + 30 * 60_000);
    assert.equal(fakeTimers.length, 1);
    assert.equal(fakeTimers[0]!.delay, 30 * 60_000);
    scheduler.dispose();
  });

  it("P1-3: retains pending archive and retries on refresh failure instead of treating it as deleted", async () => {
    const store = await makeTempStore();
    const engineMod = await import("../server/handoff-engine");
    let currentTime = new Date("2026-11-30T02:00:00.000Z").getTime();
    const fakeTimers: Array<{ delay: number; fn: () => void }> = [];
    const scheduler = new engineMod.ArchiveScheduler({
      now: () => new Date(currentTime),
      setTimeoutFn: (fn, ms) => {
        fakeTimers.push({ delay: ms, fn });
        return fakeTimers.length;
      },
      clearTimeoutFn: () => undefined,
    });

    await store.upsertPendingArchive({
      oldAgentId: "old-flaky",
      successorId: "succ-flaky",
      delayMinutes: 30,
      dueAt: currentTime - 1_000,
      createdAt: "2026-11-30T01:00:00.000Z",
    });
    // 同时构造一个待激活记录，验证首轮激活阶段 oldSession.refresh() 抛错也不会误删待办
    await store.upsertPendingArchive({
      oldAgentId: "old-activate-flaky",
      successorId: "succ-activate",
      delayMinutes: 15,
      dueAt: null,
      createdAt: "2026-11-30T01:50:00.000Z",
    });

    const flakyState: MockAgentState = {
      snapshot: {
        id: "old-flaky",
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: "/repo/app",
        workspaceId: "ws-1",
        title: "Flaky",
        currentModeId: "auto",
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };
    const activateOldState: MockAgentState = {
      ...flakyState,
      snapshot: { ...flakyState.snapshot, id: "old-activate-flaky" },
    };
    const succActivateState: MockAgentState = {
      ...flakyState,
      snapshot: { ...flakyState.snapshot, id: "succ-activate" },
      timeline: [makeTurnEntry(1, "succ-t1", { type: "assistant_message", text: "ok" })],
    };

    let shouldFailRefresh = true;
    const { paseo } = createMockPaseo({
      agents: {
        "old-flaky": flakyState,
        "old-activate-flaky": activateOldState,
        "succ-activate": succActivateState,
      },
      onRefresh: (id, _callIndex, defaultRefresh) => {
        if (id === "old-flaky" && shouldFailRefresh) {
          throw new Error("RPC timeout");
        }
        if (id === "old-activate-flaky") {
          throw new Error("Transient lookup failure");
        }
        return defaultRefresh();
      },
    });

    const deps = { store, getSettings: () => DEFAULT_SETTINGS, now: () => new Date(currentTime), scheduler };

    // 1) 首轮激活期间 oldSession.refresh() 抛错：直接持久化 dueAt 并装定时器，不误删
    await handleAgentTurnAfter(deps, makeHookEvent(succActivateState.snapshot, "succ-t1"), paseo);
    const activated = await store.getPendingArchive("old-activate-flaky");
    assert.ok(activated);
    assert.equal(activated.dueAt, currentTime + 15 * 60_000);

    // 2) 到期执行时 refresh() 抛错：保留待办、不归档、按固定间隔安排重试
    const firstResult = await engineMod.executePendingArchive(deps, "old-flaky", paseo);
    assert.equal(firstResult, "deferred");
    assert.equal(flakyState.archived, false);
    assert.ok(await store.getPendingArchive("old-flaky"));
    assert.ok(fakeTimers.some((t) => t.delay === 60_000));

    // 3) 后续 refresh() 恢复正常：重试成功归档并清理待办
    shouldFailRefresh = false;
    currentTime += 60_000;
    const retryResult = await engineMod.executePendingArchive(deps, "old-flaky", paseo);
    assert.equal(retryResult, "archived");
    assert.equal(flakyState.archived, true);
    assert.equal(flakyState.archiveCalls, 1);
    assert.equal(await store.getPendingArchive("old-flaky"), null);
    scheduler.dispose();
  });

  it("P1-4: re-checks state immediately before archive when host mutates between refresh calls", async () => {
    const store = await makeTempStore();
    const engineMod = await import("../server/handoff-engine");
    const nowMs = new Date("2026-11-30T03:00:00.000Z").getTime();
    const scheduler = new engineMod.ArchiveScheduler({
      now: () => new Date(nowMs),
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => undefined,
    });

    for (const id of ["race-busy", "race-archived", "race-deleted"]) {
      await store.upsertPendingArchive({
        oldAgentId: id,
        successorId: `succ-${id}`,
        delayMinutes: 30,
        dueAt: nowMs - 1_000,
        createdAt: "2026-11-30T02:00:00.000Z",
      });
    }

    const baseSnap = (id: string): AgentSnapshotLike => ({
      id,
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: id,
      currentModeId: "auto",
      archivedAt: null,
      activeTurn: null,
    });

    const agentsMap: Record<string, MockAgentState> = {
      "race-busy": {
        snapshot: baseSnap("race-busy"),
        timeline: [],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "race-archived": {
        snapshot: baseSnap("race-archived"),
        timeline: [],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "race-deleted": {
        snapshot: baseSnap("race-deleted"),
        timeline: [],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
    };

    const { paseo } = createMockPaseo({
      agents: agentsMap,
      onRefresh: (id, callIndex, defaultRefresh) => {
        if (callIndex === 2) {
          if (id === "race-busy") {
            agentsMap[id]!.snapshot = { ...agentsMap[id]!.snapshot, activeTurn: { turnId: "late-turn" } };
          } else if (id === "race-archived") {
            agentsMap[id]!.snapshot = { ...agentsMap[id]!.snapshot, archivedAt: "2026-11-30T02:59:59.000Z" };
          } else if (id === "race-deleted") {
            delete agentsMap[id];
          }
        }
        return defaultRefresh();
      },
    });

    const deps = { store, getSettings: () => DEFAULT_SETTINGS, now: () => new Date(nowMs), scheduler };

    const busyRes = await engineMod.executePendingArchive(deps, "race-busy", paseo);
    assert.equal(busyRes, "deferred");
    assert.equal(agentsMap["race-busy"]!.archiveCalls, 0);
    assert.ok(await store.getPendingArchive("race-busy"));

    const archivedRes = await engineMod.executePendingArchive(deps, "race-archived", paseo);
    assert.equal(archivedRes, "cleaned");
    assert.equal(agentsMap["race-archived"]!.archiveCalls, 0);
    assert.equal(await store.getPendingArchive("race-archived"), null);

    const deletedRes = await engineMod.executePendingArchive(deps, "race-deleted", paseo);
    assert.equal(deletedRes, "cleaned");
    assert.equal(await store.getPendingArchive("race-deleted"), null);
    scheduler.dispose();
  });

  it("P1-5: appends main outgoing notice before immediate archive and reports real archive result on failure", async () => {
    const store = await makeTempStore();
    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      archiveOldMainOnHandoff: true,
      archiveOldSubagentOnHandoff: true,
      archiveDelayMinutes: 0,
    };

    // Case A: 主会话 delay=0 立即归档（模拟宿主归档后拒绝 append），旧主会话仍成功写入正向通知
    const mainSnap: AgentSnapshotLike = {
      id: "main-imm-ok",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "主控立即归档",
      currentModeId: "auto",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 305_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const mainState: MockAgentState = {
      snapshot: mainSnap,
      timeline: [makeTurnEntry(1, "t1", { type: "user_message", text: "立即归档测试" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };

    const { paseo: paseoOk, agents: agentsOk } = createMockPaseo({
      agents: { "main-imm-ok": mainState },
    });
    await handleAgentTurnAfter({ store, getSettings: () => settings }, makeHookEvent(mainSnap, "t1"), paseoOk);

    assert.equal(mainState.archived, true);
    assert.equal(mainState.archiveCalls, 1);
    assert.equal(mainState.appendedItems.length, 1);
    const outgoingData = mainState.appendedItems[0]!.data as Record<string, unknown>;
    assert.equal(outgoingData.direction, "outgoing");
    assert.equal(outgoingData.targetAgentId, "new-agent-1");
    assert.equal(outgoingData.archiveDelayMinutes, 0);
    const incomingDataOk = agentsOk["new-agent-1"]!.appendedItems[0]!.data as Record<string, unknown>;
    assert.equal(incomingDataOk.direction, "incoming");
    assert.equal(incomingDataOk.archivedOld, true);

    // Case B: 子会话 delay=0 立即归档失败时，父会话通知与反向通知真实反映归档失败
    const parentSnap: AgentSnapshotLike = {
      id: "parent-imm-fail",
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
      id: "sub-imm-fail",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "[rd] 归档失败子任务",
      currentModeId: "bypassPermissions",
      labels: { "paseo.parent-agent-id": "parent-imm-fail" },
      lastUsage: { contextWindowUsedTokens: 255_000 },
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
      timeline: [makeTurnEntry(1, "ts1", { type: "user_message", text: "[rd] 失败测试" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const { paseo: paseoFail, agents: agentsFail } = createMockPaseo({
      agents: { "parent-imm-fail": parentState, "sub-imm-fail": subState },
      onArchive: () => {
        throw new Error("archive RPC failed");
      },
    });
    await handleAgentTurnAfter(
      { store, getSettings: () => settings },
      makeHookEvent(subSnap, "ts1", { parentAgentId: "parent-imm-fail" }),
      paseoFail,
    );

    assert.equal(subState.archived, false);
    assert.equal(parentState.sentMessages.length, 1);
    assert.ok(parentState.sentMessages[0]!.text.includes("失败"));
    assert.ok(!parentState.sentMessages[0]!.text.includes("已立即归档旧子会话"));
    const incomingDataFail = agentsFail["new-agent-1"]!.appendedItems[0]!.data as Record<string, unknown>;
    assert.equal(incomingDataFail.direction, "incoming");
    assert.equal(incomingDataFail.archivedOld, false);
  });

  it("P1-2b: retains pending initial prompt when both sends fail and redelivers with same successorId and messageId on next old turn", async () => {
    const store = await makeTempStore();
    const nowMs = new Date("2026-11-30T02:00:00.000Z").getTime();
    const fakeTimers: Array<{ delay: number; fn: () => void }> = [];
    const engineMod = await import("../server/handoff-engine");
    const scheduler = new engineMod.ArchiveScheduler({
      now: () => new Date(nowMs),
      setTimeoutFn: (fn, ms) => {
        fakeTimers.push({ delay: ms, fn });
        return fakeTimers.length;
      },
      clearTimeoutFn: () => undefined,
    });

    const settings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      archiveOldSubagentOnHandoff: true,
      archiveDelayMinutes: 30,
    };
    const parentSnap: AgentSnapshotLike = {
      id: "parent-p12b",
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
      id: "sub-p12b",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "[rd] 投递双失败回归",
      currentModeId: "bypassPermissions",
      labels: { "paseo.parent-agent-id": "parent-p12b" },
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
      timeline: [makeTurnEntry(1, "t1", { type: "user_message", text: "[rd] 双失败重投验证" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    let transportDown = true;
    const sendAttempts: Array<{ id: string; messageId?: unknown }> = [];
    const deps = { store, getSettings: () => settings, now: () => new Date(nowMs), scheduler };

    const { paseo, creations, agents } = createMockPaseo({
      agents: { "parent-p12b": parentState, "sub-p12b": subState },
      onSend: async (id, _text, sendOpts) => {
        if (id === "new-agent-1") {
          sendAttempts.push({ id, messageId: sendOpts?.messageId });
          if (transportDown) {
            throw new Error("mock transport unavailable before acceptance");
          }
        }
      },
    });

    // 第一轮：首次创建 successor，但两次 send 均在宿主接受前失败
    await handleAgentTurnAfter(deps, makeHookEvent(subSnap, "t1", { parentAgentId: "parent-p12b" }), paseo);

    assert.equal(creations.length, 1);
    assert.equal(sendAttempts.length, 2);
    assert.equal(sendAttempts[0]!.messageId, "context-handoff-init:sub-p12b:t1");
    assert.equal(sendAttempts[1]!.messageId, "context-handoff-init:sub-p12b:t1");
    assert.equal(agents["new-agent-1"]!.sentMessages.length, 0);
    assert.equal(parentState.sentMessages.length, 0);
    assert.equal(agents["new-agent-1"]!.appendedItems.length, 0);

    const stateAfterFail = await store.getAgentState("sub-p12b");
    assert.equal(stateAfterFail.handoffDone, true);
    const pendingAfterFail = (stateAfterFail as unknown as {
      pendingInitialPrompt?: { successorId: string; messageId: string };
    }).pendingInitialPrompt;
    assert.ok(pendingAfterFail, "pendingInitialPrompt must stay persisted after double send failure");
    assert.equal(pendingAfterFail!.successorId, "new-agent-1");
    assert.equal(pendingAfterFail!.messageId, "context-handoff-init:sub-p12b:t1");
    assert.equal((await store.getPendingArchive("sub-p12b"))?.dueAt, null);

    // 传输恢复，旧会话完成下一轮超阈值回合：必须复用同一 successorId + messageId 重投，严禁新建第二个 successor
    transportDown = false;
    subState.timeline.push(makeTurnEntry(2, "t2", { type: "assistant_message", text: "still above threshold" }));
    await handleAgentTurnAfter(deps, makeHookEvent(subSnap, "t2", { parentAgentId: "parent-p12b" }), paseo);

    assert.equal(creations.length, 1, "must not create a second successor during redelivery");
    assert.equal(sendAttempts.length, 3);
    assert.equal(sendAttempts[2]!.messageId, "context-handoff-init:sub-p12b:t1");
    assert.equal(agents["new-agent-1"]!.sentMessages.length, 1);
    assert.equal(parentState.sentMessages.length, 1);
    assert.equal(agents["new-agent-1"]!.appendedItems.length, 1);

    const stateAfterSuccess = await store.getAgentState("sub-p12b");
    assert.equal(stateAfterSuccess.handoffDone, true);
    assert.equal(
      (stateAfterSuccess as unknown as { pendingInitialPrompt?: unknown }).pendingInitialPrompt,
      undefined,
    );

    // successor 完成首轮后，原延迟归档待办正常激活计时
    agents["new-agent-1"]!.timeline.push(
      makeTurnEntry(1, "succ-t1", { type: "assistant_message", text: "successor turn 1 done" }),
    );
    await handleAgentTurnAfter(deps, makeHookEvent(agents["new-agent-1"]!.snapshot, "succ-t1"), paseo);

    const activated = await store.getPendingArchive("sub-p12b");
    assert.ok(activated);
    assert.equal(activated.dueAt, nowMs + 30 * 60_000);
    assert.equal(fakeTimers.length, 1);
    scheduler.dispose();
  });

  it("P1-2c: recovers pending initial prompt after process reload before delivery and continues post-delivery flow", async () => {
    const storeBeforeExit = await makeTempStore();
    const nowMs = new Date("2026-11-30T03:00:00.000Z").getTime();

    // 模拟在 commitHandoffCreated 登记后、sendInitialPromptWithRetry 投递前进程退出
    await (
      storeBeforeExit as unknown as {
        commitHandoffCreated: (params: {
          agentId: string;
          recordUpdater: (prev: Record<string, unknown>) => Record<string, unknown>;
          pendingArchive: Record<string, unknown> | null;
        }) => Promise<unknown>;
      }
    ).commitHandoffCreated({
      agentId: "main-reload",
      recordUpdater: (prev) => ({
        ...prev,
        handoffDone: true,
        handoffAt: "2026-11-30T02:59:00.000Z",
        handoffTargetAgentId: "succ-reload",
        handoffTokens: 310_000,
        handoffFilePath: "/tmp/handoffs/main-reload.md",
        pendingInitialPrompt: {
          successorId: "succ-reload",
          turnId: "t-reload",
          messageId: "context-handoff-init:main-reload:t-reload",
          prompt: "接力任务（自动 Context Handoff）\n\n恢复正文",
          role: "main",
          parentId: null,
          rolePrefix: null,
          resolvedProviderModel: "antigravity/gemini-4-neon",
          usedTokens: 310_000,
          handoffFilePath: "/tmp/handoffs/main-reload.md",
          sourceTitle: "重载恢复主会话",
          effectiveDelayMinutes: 30,
          createdAt: "2026-11-30T02:59:00.000Z",
        },
      }),
      pendingArchive: {
        oldAgentId: "main-reload",
        successorId: "succ-reload",
        delayMinutes: 30,
        dueAt: null,
        createdAt: "2026-11-30T02:59:00.000Z",
      },
    });

    // 重新构造 store 与插件实例（读取同一 state.json）
    const storeReloaded = new HandoffStateStore(storeBeforeExit.baseDir);
    const engineMod = await import("../server/handoff-engine");
    const schedulerReloaded = new engineMod.ArchiveScheduler({
      now: () => new Date(nowMs),
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => undefined,
    });

    const mainState: MockAgentState = {
      snapshot: {
        id: "main-reload",
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: "/repo/app",
        workspaceId: "ws-1",
        title: "重载恢复主会话",
        currentModeId: "auto",
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const succState: MockAgentState = {
      snapshot: {
        id: "succ-reload",
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: "/repo/app",
        workspaceId: "ws-1",
        title: "[Handoff] 重载恢复主会话",
        currentModeId: "auto",
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };

    const { paseo, creations } = createMockPaseo({
      agents: { "main-reload": mainState, "succ-reload": succState },
    });
    const hooksMap = new Map<string, (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<unknown>>();
    const cleanup = (
      contributeServer as unknown as (
        server: Record<string, unknown>,
        overrides?: Record<string, unknown>,
      ) => () => void
    )(
      {
        registerSettings: () => ({
          read: async () => ({ status: "ready", revision: "1", values: DEFAULT_SETTINGS }),
          subscribe: () => () => undefined,
        }),
        addHook: (name: string, fn: (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<unknown>) => {
          hooksMap.set(name, fn);
          return () => hooksMap.delete(name);
        },
      },
      { store: storeReloaded, scheduler: schedulerReloaded, now: () => new Date(nowMs) },
    );

    // 首个命中事件（workspace.create.after）触发恢复重投
    const wsAfter = hooksMap.get("workspace.create.after");
    assert.ok(wsAfter);
    await wsAfter!({ workspace: { id: "ws-1" } }, { paseo });

    assert.equal(creations.length, 0, "recovery must reuse existing successor without creating another");
    assert.equal(succState.sentMessages.length, 1);
    assert.equal(succState.sentMessages[0]!.options?.messageId, "context-handoff-init:main-reload:t-reload");
    assert.equal(mainState.appendedItems.length, 1);
    assert.equal(succState.appendedItems.length, 1);

    const reloadedAgentState = await storeReloaded.getAgentState("main-reload");
    assert.equal(reloadedAgentState.handoffDone, true);
    assert.equal(
      (reloadedAgentState as unknown as { pendingInitialPrompt?: unknown }).pendingInitialPrompt,
      undefined,
    );

    // successor 首轮完成后触发归档计时激活
    succState.timeline.push(makeTurnEntry(1, "succ-t1", { type: "assistant_message", text: "first turn done" }));
    const turnAfter = hooksMap.get("agent.turn.after");
    assert.ok(turnAfter);
    await turnAfter!(makeHookEvent(succState.snapshot, "succ-t1"), { paseo });

    const activated = await storeReloaded.getPendingArchive("main-reload");
    assert.ok(activated);
    assert.equal(activated.dueAt, nowMs + 30 * 60_000);
    assert.equal(schedulerReloaded.has("main-reload"), true);
    cleanup();
  });
});

// 新增子 Agent 开发角色同 Provider 模型对齐测试套件；业务背景：防止旧 hydrogen [rd]/[fe] 子 Agent 自动接力在 subHandoffProviderModel 为空时延续过期模型；影响范围：resolveTargetConfig 与 handleAgentTurnAfter 回归验证。
describe("subagent dev profile alignment", () => {
  // 辅助生成隔离的临时 Paseo config.json 文件，避免单测依赖宿主真实 ~/.paseo/config.json；影响范围：本测试套件配置隔离。
  async function writeTempPaseoConfig(content: string): Promise<string> {
    // 创建临时目录存放配置文件并登记到 afterEach 统一清理列表；影响范围：测试临时文件生命周期。
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "context-handoff-cfg-"));
    // 将临时目录加入清理队列确保测试结束后无残留；影响范围：临时目录清理。
    tempDirs.push(dir);
    // 拼接临时 config.json 完整路径；影响范围：单测配置路径注入。
    const cfgPath = path.join(dir, "config.json");
    // 写入指定的配置 JSON 内容；影响范围：模拟 daemon.agentProfiles 场景。
    await fs.writeFile(cfgPath, content, "utf8");
    // 返回可供 paseoConfigPath 或环境变量引用的绝对路径；影响范围：单测入参。
    return cfgPath;
  }

  // 构造标准 Paseo daemon.agentProfiles 配置文本，包含 worker-dev 与异构角色 profile；业务背景：对齐 ~/.paseo/config.json 真实配置；影响范围：单测基准配置。
  const STANDARD_PROFILES_CONFIG = JSON.stringify({
    daemon: {
      agentProfiles: [
        {
          // 对齐新 DEV_WORKER_PROFILE_ID = "worker-dev"；影响范围：开发 Profile 匹配测试。
          id: "worker-dev",
          provider: "antigravity",
          model: "gemini-4-neon",
          modeId: "full-access",
          thinkingOptionId: "high",
          notes: "主力开发实施角色（[rd]/[fe]）",
        },
        {
          id: "qa-codex-sol",
          provider: "codex",
          model: "gpt-6.2-sol",
          modeId: "full-access",
          thinkingOptionId: "high",
          notes: "独立 QA 角色（[qa]）",
        },
        {
          id: "fast-agy-hydrogen",
          provider: "antigravity",
          model: "gemini-4-hydrogen",
          modeId: "full-access",
          thinkingOptionId: "low",
          notes: "轻量只读角色（[easy]）",
        },
      ],
    },
  });

  // 辅助触发单个子 Agent 的 250K 自动接力并返回创建记录、父会话通知与日志；影响范围：复用各对齐场景断言。
  async function runSubagentHandoffScenario(params: {
    id: string;
    title: string | null;
    provider: string;
    model: string | null;
    currentModeId?: string | null;
    thinkingOptionId?: string | null;
    settings?: ContextHandoffSettings;
    paseoConfigPath?: string;
  }) {
    // 初始化隔离状态目录避免跨用例串扰；影响范围：HandoffStateStore 隔离。
    const store = await makeTempStore();
    // 构造未归档父会话快照以承接子 Agent 接力通知；影响范围：父会话通知验证。
    const parentSnap: AgentSnapshotLike = {
      id: `parent-${params.id}`,
      provider: "antigravity",
      model: "claude-opus-5-5",
      cwd: "/repo/app",
      workspaceId: "ws-align",
      title: "[led] 主控协调",
      currentModeId: "full-access",
      archivedAt: null,
      activeTurn: null,
    };
    // 构造达到 255K 阈值的旧子 Agent 快照；影响范围：子 Agent 自动接力输入。
    const subSnap: AgentSnapshotLike = {
      id: params.id,
      provider: params.provider,
      model: params.model,
      cwd: "/repo/app",
      workspaceId: "ws-align",
      title: params.title,
      currentModeId: params.currentModeId ?? "bypassPermissions",
      thinkingOptionId: params.thinkingOptionId ?? "low",
      labels: { "paseo.parent-agent-id": parentSnap.id, "paseo.session-role": "subagent" },
      lastUsage: { contextWindowUsedTokens: 255_000 },
      archivedAt: null,
      activeTurn: null,
    };
    // 构造父会话运行态 mock；影响范围：校验父会话收到的接力通知文本。
    const parentState: MockAgentState = {
      snapshot: parentSnap,
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    // 构造子会话时间线 mock 以满足首条指令与最后回合校验；影响范围：子 Agent 时间线拉取。
    const subState: MockAgentState = {
      snapshot: subSnap,
      timeline: [
        makeTurnEntry(1, `turn-${params.id}`, {
          type: "user_message",
          text: `${params.title ?? "task"}\n\n[PASEO-EFFICIENCY-GUARD] 省 Token`,
        }),
      ],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    // 收集 info/warn/error 日志以校验模型对齐记录；影响范围：接力日志断言。
    const logs: { info: string[]; warn: string[]; error: string[] } = { info: [], warn: [], error: [] };
    // 构造静默 logger 捕获全部输出；影响范围：日志可观测性验证。
    const logger: Pick<Console, "info" | "warn" | "error"> = {
      info: (...args: unknown[]) => logs.info.push(args.map(String).join(" ")),
      warn: (...args: unknown[]) => logs.warn.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => logs.error.push(args.map(String).join(" ")),
    };
    // 创建模拟 Paseo 服务端并注册父子会话；影响范围：create 调用参数采集。
    const { paseo, creations } = createMockPaseo({
      agents: { [parentSnap.id]: parentState, [subSnap.id]: subState },
      providerModels: {
        antigravity: [
          { id: "gemini-4-neon", thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
          { id: "gemini-4-hydrogen", thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
        ],
        codex: [
          { id: "gpt-6.2-sol", thinkingOptions: [{ id: "high" }, { id: "xhigh" }] },
          { id: "gpt-6.2-astra", thinkingOptions: [{ id: "high" }, { id: "xhigh" }] },
        ],
      },
      providerModes: {
        antigravity: [{ id: "full-access" }, { id: "bypassPermissions" }, { id: "auto" }],
        codex: [{ id: "full-access" }, { id: "auto-review" }],
      },
    });
    // 组装依赖对象并透传可选 paseoConfigPath；影响范围：单测配置隔离。
    const deps = {
      store,
      getSettings: () => params.settings ?? DEFAULT_SETTINGS,
      logger,
      ...(params.paseoConfigPath !== undefined ? { paseoConfigPath: params.paseoConfigPath } : {}),
    };
    // 执行回合结束钩子触发自动接力；影响范围：端到端接力逻辑。
    await handleAgentTurnAfter(deps, makeHookEvent(subSnap, `turn-${params.id}`, { parentAgentId: parentSnap.id }), paseo);
    // 返回创建参数、父通知与日志供各场景断言；影响范围：测试结果输出。
    return { creations, parentState, logs };
  }

  // 场景 1：[rd] 旧模型 antigravity/gemini-4-hydrogen 且 subHandoffProviderModel="" 时自动对齐至 worker-dev；影响范围：核心 bug 修复验收。
  it("aligns [rd] subagent on legacy antigravity/gemini-4-hydrogen to worker-dev when subHandoffProviderModel is empty", async () => {
    // 写入标准开发 Profile 配置；影响范围：场景 1 隔离配置。
    const cfgPath = await writeTempPaseoConfig(STANDARD_PROFILES_CONFIG);
    // 触发 [rd] 子 Agent 自动接力；影响范围：场景 1 执行。
    const { creations, parentState, logs } = await runSubagentHandoffScenario({
      id: "sub-rd-legacy",
      title: "[rd] 修复支付回调",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      currentModeId: "bypassPermissions",
      thinkingOptionId: "low",
      paseoConfigPath: cfgPath,
    });
    // 校验仅创建 1 个接力子 Agent；影响范围：幂等创建断言。
    assert.equal(creations.length, 1);
    // 校验目标 provider/model 对齐为 antigravity/gemini-4-neon；影响范围：模型对齐断言。
    assert.equal(creations[0]!.config.provider, "antigravity/gemini-4-neon");
    // 校验未显式配置 subHandoffThinkingOptionId 时同步对齐为 high；影响范围：思考强度对齐断言。
    assert.equal(creations[0]!.config.thinkingOptionId, "high");
    // 校验未显式配置 subHandoffModeId 时同步对齐为 full-access；影响范围：权限模式对齐断言。
    assert.equal(creations[0]!.config.modeId, "full-access");
    // 校验接力日志简洁记录 worker-dev 模型对齐信息；影响范围：可观测性断言。
    assert.ok(logs.info.some((line) => line.includes("worker-dev") && line.includes("gemini-4-hydrogen") && line.includes("gemini-4-neon")));
    // 校验父会话通知包含对齐后的目标模型与原因摘要；影响范围：父会话通知断言。
    assert.ok(parentState.sentMessages[0]!.text.includes("antigravity/gemini-4-neon"));
    // 校验父会话通知说明已按 worker-dev 对齐；影响范围：原因摘要断言。
    assert.ok(parentState.sentMessages[0]!.text.includes("worker-dev"));
  });

  // 场景 2：多重前导 [Handoff] + [fe] 标签在旧模型上同样对齐，并验证 PASEO_CONFIG_PATH 环境变量覆盖与 notes 备选匹配；影响范围：多轮接力标题解析与配置覆盖验收。
  it("aligns [Handoff] [fe] subagent with multiple leading handoff tags and supports PASEO_CONFIG_PATH & notes fallback", async () => {
    // 构造无固定 worker-agy-neon ID 但 notes 含 [fe] 的备选配置，验证备选检索逻辑；影响范围：notes 备选匹配验证。
    const cfgPath = await writeTempPaseoConfig(
      JSON.stringify({
        daemon: {
          agentProfiles: [
            {
              id: "custom-dev-neon",
              provider: "antigravity",
              model: "gemini-4-neon",
              modeId: "full-access",
              thinkingOptionId: "high",
              notes: "自定义研发与前端开发角色 [fe]/[rd]",
            },
          ],
        },
      }),
    );
    // 备份原 PASEO_CONFIG_PATH 环境变量以便测试结束后恢复；影响范围：环境变量隔离。
    const prevEnv = process.env.PASEO_CONFIG_PATH;
    // 通过 PASEO_CONFIG_PATH 注入临时配置路径，验证环境变量覆盖生效；影响范围：配置路径优先级验证。
    process.env.PASEO_CONFIG_PATH = cfgPath;
    try {
      // 触发多重 [Handoff] + 大写 [FE] 标题子 Agent 接力；影响范围：大小写不敏感与多重前导标签解析。
      const { creations } = await runSubagentHandoffScenario({
        id: "sub-fe-multi-handoff",
        title: "  [Handoff] [Handoff] [FE] 优化列表渲染",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        currentModeId: "auto",
        thinkingOptionId: "medium",
      });
      // 校验创建数量为 1；影响范围：创建断言。
      assert.equal(creations.length, 1);
      // 校验对齐到备选开发 profile 的 antigravity/gemini-4-neon；影响范围：模型对齐断言。
      assert.equal(creations[0]!.config.provider, "antigravity/gemini-4-neon");
      // 校验同步对齐 thinkingOptionId=high；影响范围：思考强度断言。
      assert.equal(creations[0]!.config.thinkingOptionId, "high");
      // 校验同步对齐 modeId=full-access；影响范围：权限模式断言。
      assert.equal(creations[0]!.config.modeId, "full-access");
    } finally {
      // 恢复或删除 PASEO_CONFIG_PATH，防止污染后续用例；影响范围：测试环境卫生。
      if (prevEnv === undefined) {
        delete process.env.PASEO_CONFIG_PATH;
      } else {
        process.env.PASEO_CONFIG_PATH = prevEnv;
      }
    }
  });

  // 场景 3：[easy] 轻量只读子 Agent 使用 antigravity/gemini-4-hydrogen 时必须保持原模型不变；影响范围：防止误伤轻量模型。
  it("keeps [easy] subagent on antigravity/gemini-4-hydrogen unchanged", async () => {
    // 写入标准配置；影响范围：场景 3 隔离配置。
    const cfgPath = await writeTempPaseoConfig(STANDARD_PROFILES_CONFIG);
    // 触发 [easy] 子 Agent 接力；影响范围：场景 3 执行。
    const { creations } = await runSubagentHandoffScenario({
      id: "sub-easy-keep",
      title: "[easy] 快速调研仓库结构",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      currentModeId: "full-access",
      thinkingOptionId: "low",
      paseoConfigPath: cfgPath,
    });
    // 校验保持原模型 antigravity/gemini-4-hydrogen 不变；影响范围：[easy] 角色隔离断言。
    assert.equal(creations[0]!.config.provider, "antigravity/gemini-4-hydrogen");
    // 校验保持原 thinkingOptionId=low 不变；影响范围：[easy] 思考强度隔离断言。
    assert.equal(creations[0]!.config.thinkingOptionId, "low");
  });

  // 场景 4：[qa] (codex/gpt-6.2-sol) 与 [cr] (codex/gpt-6.2-astra) 保持原异构模型不变；影响范围：异构多模型协作兼容。
  it("keeps [qa] and [cr] heterogeneous models unchanged", async () => {
    // 写入标准配置；影响范围：场景 4 隔离配置。
    const cfgPath = await writeTempPaseoConfig(STANDARD_PROFILES_CONFIG);
    // 触发 [qa] 子 Agent 接力；影响范围：[qa] 异构场景。
    const qaRes = await runSubagentHandoffScenario({
      id: "sub-qa-keep",
      title: "[qa] 接口与 E2E 验收",
      provider: "codex",
      model: "gpt-6.2-sol",
      currentModeId: "full-access",
      thinkingOptionId: "high",
      paseoConfigPath: cfgPath,
    });
    // 触发 [cr] 子 Agent 接力；影响范围：[cr] 异构场景。
    const crRes = await runSubagentHandoffScenario({
      id: "sub-cr-keep",
      title: "[Handoff] [cr] 独立代码审查",
      provider: "codex",
      model: "gpt-6.2-astra",
      currentModeId: "auto-review",
      thinkingOptionId: "high",
      paseoConfigPath: cfgPath,
    });
    // 校验 [qa] 保持 codex/gpt-6.2-sol 与原模式不变；影响范围：[qa] 断言。
    assert.equal(qaRes.creations[0]!.config.provider, "codex/gpt-6.2-sol");
    assert.equal(qaRes.creations[0]!.config.modeId, "full-access");
    // 校验 [cr] 保持 codex/gpt-6.2-astra 与 auto-review 不变；影响范围：[cr] 断言。
    assert.equal(crRes.creations[0]!.config.provider, "codex/gpt-6.2-astra");
    assert.equal(crRes.creations[0]!.config.modeId, "auto-review");
  });

  // 场景 5：[rd] 跨 provider（如故障切换跑在 codex/gpt-6.2-sol）时不强切回 antigravity；影响范围：同 Provider 安全对齐边界。
  it("does not cross-provider switch [rd] subagent running on codex/gpt-6.2-sol", async () => {
    // 写入标准配置；影响范围：场景 5 隔离配置。
    const cfgPath = await writeTempPaseoConfig(STANDARD_PROFILES_CONFIG);
    // 触发运行在 codex 上的 [rd] 子 Agent 接力；影响范围：跨 Provider 保护验证。
    const { creations } = await runSubagentHandoffScenario({
      id: "sub-rd-codex",
      title: "[rd] 容灾切至 Codex 实施",
      provider: "codex",
      model: "gpt-6.2-sol",
      currentModeId: "full-access",
      thinkingOptionId: "high",
      paseoConfigPath: cfgPath,
    });
    // 校验不强切回 antigravity，原样保留 codex/gpt-6.2-sol；影响范围：跨 Provider 保护断言。
    assert.equal(creations[0]!.config.provider, "codex/gpt-6.2-sol");
    // 校验原 thinkingOptionId 保持不变；影响范围：跨 Provider 思考强度断言。
    assert.equal(creations[0]!.config.thinkingOptionId, "high");
  });

  // 场景 6：用户显式配置了 subHandoffProviderModel 时优先生效，不被 profile 覆盖；影响范围：用户显式配置最高优先级。
  it("respects explicit subHandoffProviderModel over dev profile alignment", async () => {
    // 写入标准配置；影响范围：场景 6 隔离配置。
    const cfgPath = await writeTempPaseoConfig(STANDARD_PROFILES_CONFIG);
    // 构造显式指定目标模型的插件配置；影响范围：显式覆盖设置。
    const explicitSettings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      subHandoffProviderModel: "codex/gpt-6.2-sol",
      subHandoffModeId: "full-access",
      subHandoffThinkingOptionId: "xhigh",
    };
    // 触发 [rd] 子 Agent 接力；影响范围：场景 6 执行。
    const { creations } = await runSubagentHandoffScenario({
      id: "sub-rd-explicit",
      title: "[rd] 显式指定模型",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      settings: explicitSettings,
      paseoConfigPath: cfgPath,
    });
    // 校验严格使用显式配置的 codex/gpt-6.2-sol 而非 worker-dev；影响范围：显式配置优先级断言。
    assert.equal(creations[0]!.config.provider, "codex/gpt-6.2-sol");
    // 校验显式 thinkingOptionId=xhigh 生效；影响范围：显式思考强度断言。
    assert.equal(creations[0]!.config.thinkingOptionId, "xhigh");
  });

  // 场景 7：config.json 不存在或 JSON 损坏时 fail-open 保持继承旧模型不抛错；影响范围：配置异常容错降级。
  it("fails open and keeps legacy model when config.json is missing or corrupted", async () => {
    // 场景 7a：构造不存在的配置路径验证 ENOENT 静默降级；影响范围：缺失文件容错。
    const missingPath = path.join(os.tmpdir(), `paseo-missing-${Date.now()}-${Math.random()}.json`);
    const missingRes = await runSubagentHandoffScenario({
      id: "sub-rd-missing-cfg",
      title: "[rd] 缺失配置文件降级",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      currentModeId: "bypassPermissions",
      thinkingOptionId: "low",
      paseoConfigPath: missingPath,
    });
    // 校验缺失 config.json 时不抛错且继承旧模型与旧参数；影响范围：缺失配置降级断言。
    assert.equal(missingRes.creations.length, 1);
    assert.equal(missingRes.creations[0]!.config.provider, "antigravity/gemini-4-hydrogen");
    assert.equal(missingRes.creations[0]!.config.modeId, "bypassPermissions");
    assert.equal(missingRes.creations[0]!.config.thinkingOptionId, "low");

    // 场景 7b：写入损坏 JSON 验证解析失败时安全降级且不中断接力；影响范围：损坏 JSON 容错。
    const brokenPath = await writeTempPaseoConfig("{ broken-json !!!");
    const brokenRes = await runSubagentHandoffScenario({
      id: "sub-rd-broken-cfg",
      title: "[fe] 损坏配置文件降级",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      currentModeId: "bypassPermissions",
      thinkingOptionId: "low",
      paseoConfigPath: brokenPath,
    });
    // 校验损坏 config.json 时仍正常完成接力并继承旧模型；影响范围：损坏配置降级断言。
    assert.equal(brokenRes.creations.length, 1);
    assert.equal(brokenRes.creations[0]!.config.provider, "antigravity/gemini-4-hydrogen");
    assert.equal(brokenRes.creations[0]!.config.modeId, "bypassPermissions");
    assert.equal(brokenRes.creations[0]!.config.thinkingOptionId, "low");
  });
});

// 新增 Handoff 成功与延迟归档门控下 /compact 兜底行为回归测试套件；业务背景：修复单轮跨双阈值或已排入延迟归档仍误发 /compact 的问题；影响范围：handleAgentTurnAfter 步骤二门控。
// 以下用例验证传统后继会话的归档与兜底，显式选择该策略。
const successorSettings: ContextHandoffSettings = { ...DEFAULT_SETTINGS, silentMainHandoff: false, mainHandoffStrategy: "new-session" };

describe("compact fallback gating after handoff and pending archive", () => {
  // 辅助构造支持 /compact 的主会话 Mock 状态，减少 5 个边界用例的重复样板；业务背景：隔离验证 /compact 兜底门控；影响范围：本测试套件夹具。
  function makeCompactableMainAgent(id: string, usedTokens: number, turnId: string): MockAgentState {
    // 返回初始带单条用户消息且支持 /compact 命令的会话状态对象；业务背景：满足 handleAgentTurnAfter 尾回合与命令探测前置条件；影响范围：单测夹具。
    return {
      snapshot: {
        id, // 会话唯一标识；影响范围：state.json 与 mock 查找键。
        provider: "legacy", // 模拟主控 provider；影响范围：目标配置继承。
        model: "gemini-4-neon", // 模拟主控 model；影响范围：目标配置继承。
        cwd: "/repo/app", // 模拟工作目录；影响范围：创建接力会话 cwd。
        workspaceId: "ws-compact-gate", // 模拟工作区 ID；影响范围：同工作区接力创建。
        title: `Main session ${id}`, // 模拟会话标题；影响范围：交接标题与通知。
        currentModeId: "auto", // 模拟会话模式；影响范围：模式继承。
        labels: {}, // 模拟空标签集；影响范围：角色判定默认主会话。
        lastUsage: { contextWindowUsedTokens: usedTokens }, // 注入超过/达到阈值的上下文用量；影响范围：Handoff 与 compact 阈值触发。
        archivedAt: null, // 初始未归档；影响范围：回合门禁检查。
        activeTurn: null, // 初始无进行中回合；影响范围：回合门禁检查。
      },
      timeline: [makeTurnEntry(1, turnId, { type: "user_message", text: "继续推进核心任务" })], // 构造首轮时间线以通过 tailPage.turnId 校验；影响范围：handleAgentTurnAfter。
      commands: [{ name: "compact", kind: "command" }], // 声明会话支持 /compact 命令以验证门控而非命令缺失；影响范围：maybeTriggerCompactFallback。
      sentMessages: [], // 记录发送到旧会话的 /compact 等消息；影响范围：核心断言目标。
      appendedItems: [], // 记录时间线通知写入；影响范围：双向通知校验。
      archived: false, // 初始未归档；影响范围：延迟归档状态校验。
    };
  }

  // 场景 A（核心 bug）：开启延迟归档（archiveDelayMinutes=30）且单轮同时跨过 handoffThreshold 与 compactThreshold 时，Handoff 投递成功应跳过 /compact；影响范围：核心缺陷回归。
  it("Scenario A: skips /compact in the same turn when delayed-archive handoff succeeds above compactThreshold", async () => {
    // 创建独立临时状态目录避免污染真实状态；业务背景：测试隔离；影响范围：场景 A。
    const store = await makeTempStore();
    // 显式启用主会话延迟归档（30 分钟），复现线上默认配置下双阈值同轮命中场景；业务背景：场景 A 复现；影响范围：场景 A 配置。
    const settings: ContextHandoffSettings = {
      ...successorSettings, // 继承默认 300K handoff / 350K compact 阈值；影响范围：场景 A 配置。
      archiveOldMainOnHandoff: true, // 开启旧主会话自动归档以写入 pendingArchive；影响范围：场景 A 延迟归档路径。
      archiveDelayMinutes: 30, // 设置 30 分钟延迟归档使 archivedOldNow=false；影响范围：复现原 bug 条件。
    };
    // 构造 360K token（同时超过 300K handoff 与 350K compact）的主会话；业务背景：复现单轮跨双阈值；影响范围：场景 A 夹具。
    const mainState = makeCompactableMainAgent("main-scen-a", 360_000, "t-a1");
    // 构造 mock Paseo 实例；业务背景：拦截接力创建与消息投递；影响范围：场景 A 执行。
    const { paseo, creations } = createMockPaseo({ agents: { "main-scen-a": mainState } });

    // 执行首轮结束回调，触发 Handoff 并校验步骤二不误发 /compact；业务背景：场景 A 核心断言；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      { store, getSettings: () => settings }, // 注入测试 store 与延迟归档配置；影响范围：场景 A 依赖。
      makeHookEvent(mainState.snapshot, "t-a1"), // 构造首轮 completed 事件；影响范围：场景 A 触发。
      paseo, // 传入 mock Paseo 客户端；影响范围：场景 A 触发。
    );

    // 校验接力会话已成功创建；业务背景：确认 Handoff 确实执行；影响范围：场景 A 断言。
    assert.equal(creations.length, 1);
    // 校验延迟归档路径不会在本轮立即归档旧会话；业务背景：确认命中 archivedOldNow=false 路径；影响范围：场景 A 断言。
    assert.equal(mainState.archived, false);
    // 校验 pendingArchives 已记录待归档任务；业务背景：确认延迟归档状态落盘；影响范围：场景 A 断言。
    assert.ok(await store.getPendingArchive("main-scen-a"));
    // 核心断言：Handoff 投递成功后严禁在同一回合向即将延迟归档的旧会话发送 /compact；业务背景：修复线上误压缩 bug；影响范围：场景 A 核心断言。
    assert.equal(mainState.sentMessages.length, 0);
  });

  // 场景 B：关闭自动归档（archiveOldMainOnHandoff=false 或 archiveDelayMinutes=-1）且单轮达到 compactThreshold 时，本轮刚 Handoff 成功应跳过 /compact；影响范围：关闭归档同轮门控。
  it("Scenario B: skips /compact in the same turn when handoff succeeds with auto-archive disabled or delay=-1", async () => {
    // B1：archiveOldMainOnHandoff=false 的同轮验证；业务背景：用户关闭自动归档但刚完成 Handoff；影响范围：场景 B1。
    const storeB1 = await makeTempStore();
    // 配置关闭旧主会话自动归档；业务背景：场景 B1；影响范围：场景 B1 配置。
    const settingsB1: ContextHandoffSettings = {
      ...successorSettings, // 继承默认阈值；影响范围：场景 B1 配置。
      archiveOldMainOnHandoff: false, // 显式关闭自动归档；影响范围：场景 B1。
    };
    // 构造 360K 主会话验证同轮不触发 /compact；业务背景：场景 B1；影响范围：场景 B1 夹具。
    const stateB1 = makeCompactableMainAgent("main-scen-b1", 360_000, "t-b1");
    // 构造场景 B1 的 mock Paseo；业务背景：场景 B1；影响范围：场景 B1。
    const mockB1 = createMockPaseo({ agents: { "main-scen-b1": stateB1 } });
    // 执行首轮结束回调；业务背景：场景 B1；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter({ store: storeB1, getSettings: () => settingsB1 }, makeHookEvent(stateB1.snapshot, "t-b1"), mockB1.paseo);
    // 校验 Handoff 已创建且无 pendingArchive；业务背景：确认未启用归档路径；影响范围：场景 B1 断言。
    assert.equal(mockB1.creations.length, 1);
    assert.equal(await storeB1.getPendingArchive("main-scen-b1"), null);
    // 核心断言：本轮刚完成 Handoff 投递时跳过 /compact；业务背景：场景 B1；影响范围：步骤二门控。
    assert.equal(stateB1.sentMessages.length, 0);

    // B2：archiveOldMainOnHandoff=true 但 archiveDelayMinutes=-1（永不归档）的同轮验证；业务背景：-1 语义等价永不自动归档；影响范围：场景 B2。
    const storeB2 = await makeTempStore();
    // 配置延迟分钟数为 -1；业务背景：场景 B2；影响范围：场景 B2 配置。
    const settingsB2: ContextHandoffSettings = {
      ...successorSettings, // 继承默认阈值；影响范围：场景 B2 配置。
      archiveOldMainOnHandoff: true, // 开启开关但以 -1 禁用自动归档；影响范围：场景 B2。
      archiveDelayMinutes: -1, // 永不自动归档策略；影响范围：场景 B2。
    };
    // 构造 360K 主会话；业务背景：场景 B2；影响范围：场景 B2 夹具。
    const stateB2 = makeCompactableMainAgent("main-scen-b2", 360_000, "t-b2");
    // 构造场景 B2 的 mock Paseo；业务背景：场景 B2；影响范围：场景 B2。
    const mockB2 = createMockPaseo({ agents: { "main-scen-b2": stateB2 } });
    // 执行首轮结束回调；业务背景：场景 B2；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter({ store: storeB2, getSettings: () => settingsB2 }, makeHookEvent(stateB2.snapshot, "t-b2"), mockB2.paseo);
    // 校验 Handoff 已创建且无 pendingArchive；业务背景：场景 B2；影响范围：场景 B2 断言。
    assert.equal(mockB2.creations.length, 1);
    assert.equal(await storeB2.getPendingArchive("main-scen-b2"), null);
    // 核心断言：archiveDelayMinutes=-1 同轮刚完成 Handoff 时也应跳过 /compact；业务背景：场景 B2；影响范围：步骤二门控。
    assert.equal(stateB2.sentMessages.length, 0);
  });

  // 场景 C：已排入延迟归档（有 pendingArchive 且无 pendingInitialPrompt）的旧会话在后续回合再次达到 compactThreshold 时仍跳过 /compact；影响范围：待归档旧会话后续回合门控。
  it("Scenario C: skips /compact on subsequent turns while old session has an effective pendingArchive", async () => {
    // 创建隔离临时存储；业务背景：测试隔离；影响范围：场景 C。
    const store = await makeTempStore();
    // 固定时钟便于验证 successor 首轮激活延迟归档倒计时；业务背景：确定性时间控制；影响范围：场景 C。
    const nowMs = new Date("2026-12-01T07:00:00.000Z").getTime();
    // 构造无真实定时器泄漏的假调度器；业务背景：避免挂起测试进程；影响范围：场景 C。
    const engineMod = await import("../server/handoff-engine");
    const scheduler = new engineMod.ArchiveScheduler({
      now: () => new Date(nowMs), // 固定当前时间；影响范围：场景 C 调度器。
      setTimeoutFn: () => 1, // 返回占位句柄不挂真实定时器；影响范围：场景 C 调度器。
      clearTimeoutFn: () => undefined, // 空清理函数；影响范围：场景 C 调度器。
    });
    // 配置开启 30 分钟延迟归档；业务背景：场景 C；影响范围：场景 C 配置。
    const settings: ContextHandoffSettings = {
      ...successorSettings, // 继承默认 300K/350K 阈值；影响范围：场景 C 配置。
      archiveOldMainOnHandoff: true, // 开启主会话延迟归档；影响范围：场景 C。
      archiveDelayMinutes: 30, // 30 分钟延迟归档；影响范围：场景 C。
    };
    // 构造首轮 305K（仅达 handoff 阈值，未达 compact 阈值）的主会话；业务背景：先完成正常 Handoff 并写入 pendingArchive；影响范围：场景 C 夹具。
    const mainState = makeCompactableMainAgent("main-scen-c", 305_000, "t-c1");
    // 构造 mock Paseo；业务背景：场景 C；影响范围：场景 C。
    const { paseo, creations, agents } = createMockPaseo({ agents: { "main-scen-c": mainState } });
    // 组装引擎依赖；业务背景：场景 C；影响范围：场景 C 依赖。
    const deps = { store, getSettings: () => settings, now: () => new Date(nowMs), scheduler };

    // 第 1 轮（305K）：成功完成 Handoff，写入 pendingArchive(dueAt=null) 且清除 pendingInitialPrompt；业务背景：准备待归档前提；影响范围：场景 C 步骤 1。
    await handleAgentTurnAfter(deps, makeHookEvent(mainState.snapshot, "t-c1"), paseo);
    assert.equal(creations.length, 1); // 确认创建接力会话；影响范围：场景 C 前置断言。
    assert.equal((await store.getAgentState("main-scen-c")).pendingInitialPrompt, undefined); // 确认首条 Prompt 已投递成功；影响范围：场景 C 前置断言。
    assert.equal((await store.getPendingArchive("main-scen-c"))?.dueAt, null); // 确认待归档记录已落盘；影响范围：场景 C 前置断言。

    // 第 2 轮（360K，dueAt=null 尚未激活倒计时）：旧会话再次完成回合且跨过 compactThreshold，必须跳过 /compact；业务背景：场景 C 待激活阶段；影响范围：场景 C 步骤 2。
    mainState.snapshot = { ...mainState.snapshot, lastUsage: { contextWindowUsedTokens: 360_000 } }; // 提升用量跨过 350K 压缩阈值；影响范围：场景 C 步骤 2。
    mainState.timeline.push(makeTurnEntry(2, "t-c2", { type: "user_message", text: "旧会话追加一轮" })); // 追加第 2 轮时间线；影响范围：场景 C 步骤 2。
    await handleAgentTurnAfter(deps, makeHookEvent(mainState.snapshot, "t-c2"), paseo); // 执行第 2 轮回调；影响范围：场景 C 步骤 2。
    assert.equal(mainState.sentMessages.length, 0); // 核心断言：有效待归档状态下跳过 /compact；影响范围：场景 C 断言。

    // 激活延迟归档倒计时：接力会话完成首轮后 dueAt 变为 nowMs + 30m；业务背景：验证倒计时进行中同样跳过 /compact；影响范围：场景 C 步骤 3。
    agents["new-agent-1"]!.timeline.push(makeTurnEntry(1, "succ-c1", { type: "assistant_message", text: "接力首轮完成" })); // 构造接力首轮时间线；影响范围：场景 C 步骤 3。
    await handleAgentTurnAfter(deps, makeHookEvent(agents["new-agent-1"]!.snapshot, "succ-c1"), paseo); // 激活延迟归档计时；影响范围：场景 C 步骤 3。
    assert.equal((await store.getPendingArchive("main-scen-c"))?.dueAt, nowMs + 30 * 60_000); // 确认倒计时已激活；影响范围：场景 C 步骤 3。

    // 第 3 轮（370K，dueAt 已激活但未到期）：旧会话继续有回合完成，仍必须跳过 /compact；业务背景：场景 C 倒计时阶段；影响范围：场景 C 步骤 4。
    mainState.snapshot = { ...mainState.snapshot, lastUsage: { contextWindowUsedTokens: 370_000 } }; // 进一步提高用量；影响范围：场景 C 步骤 4。
    mainState.timeline.push(makeTurnEntry(3, "t-c3", { type: "user_message", text: "旧会话倒计时期间再对话" })); // 追加第 3 轮时间线；影响范围：场景 C 步骤 4。
    await handleAgentTurnAfter(deps, makeHookEvent(mainState.snapshot, "t-c3"), paseo); // 执行第 3 轮回调；影响范围：场景 C 步骤 4。
    assert.equal(mainState.sentMessages.length, 0); // 核心断言：倒计时期间仍跳过 /compact；影响范围：场景 C 断言。
    scheduler.dispose(); // 释放假调度器；影响范围：测试清理。
  });

  // 场景 D：Handoff 创建失败或首条 Prompt 投递双失败（即便已提前写 pendingArchive）必须继续触发 /compact 兜底；恢复重投再失败继续兜底，恢复重投成功则本轮跳过 /compact；影响范围：失败兜底与恢复重投门控。
  it("Scenario D: preserves /compact fallback on create failure or prompt delivery failure and skips when redelivery succeeds", async () => {
    // D1：创建接力会话阶段直接抛错，应保留 /compact 兜底；业务背景：场景 D 创建失败分支；影响范围：场景 D1。
    const storeD1 = await makeTempStore();
    // 配置开启延迟归档以验证与归档配置无关的创建失败兜底；业务背景：场景 D1；影响范围：场景 D1 配置。
    const settingsD: ContextHandoffSettings = {
      ...successorSettings, // 继承默认 300K/350K 阈值；影响范围：场景 D 配置。
      archiveOldMainOnHandoff: true, // 开启延迟归档；影响范围：场景 D 配置。
      archiveDelayMinutes: 30, // 30 分钟延迟归档；影响范围：场景 D 配置。
    };
    // 构造 360K 主会话；业务背景：场景 D1；影响范围：场景 D1 夹具。
    const stateD1 = makeCompactableMainAgent("main-scen-d1", 360_000, "t-d1");
    // 注入 onCreate 抛错模拟创建接力会话失败；业务背景：场景 D1；影响范围：场景 D1 mock。
    const mockD1 = createMockPaseo({
      agents: { "main-scen-d1": stateD1 }, // 注册旧主会话；影响范围：场景 D1 mock。
      onCreate: async () => {
        throw new Error("create agent RPC failed"); // 模拟创建接力会话异常；影响范围：场景 D1 故障注入。
      },
    });
    // 执行回合回调，确认创建失败后仍发送 /compact 兜底；业务背景：场景 D1；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter({ store: storeD1, getSettings: () => settingsD }, makeHookEvent(stateD1.snapshot, "t-d1"), mockD1.paseo);
    assert.equal(stateD1.sentMessages.length, 1); // 断言已触发 1 次 /compact 兜底；影响范围：场景 D1 断言。
    assert.equal(stateD1.sentMessages[0]!.text, "/compact"); // 断言发送内容为 /compact；影响范围：场景 D1 断言。

    // D2：commitHandoffCreated 已写入 pendingArchive + pendingInitialPrompt，但随后首条 Prompt 投递双失败；业务背景：防止提前写入的 pendingArchive 误拦 /compact 兜底；影响范围：场景 D2。
    const storeD2 = await makeTempStore();
    // 构造 360K 主会话；业务背景：场景 D2；影响范围：场景 D2 夹具。
    const stateD2 = makeCompactableMainAgent("main-scen-d2", 360_000, "t-d2-1");
    // 控制接力会话投递通道故障开关，依次测试初次双失败、次轮恢复再失败、第三轮恢复成功；业务背景：覆盖全部 D 子场景；影响范围：场景 D2 控制。
    let successorTransportDown = true;
    // 构造 mock Paseo，仅拦截接力会话 new-agent-1 的 send 调用，放行旧会话的 /compact 发送；业务背景：场景 D2 故障注入；影响范围：场景 D2 mock。
    const mockD2 = createMockPaseo({
      agents: { "main-scen-d2": stateD2 }, // 注册旧主会话；影响范围：场景 D2 mock。
      onSend: async (id) => {
        if (id === "new-agent-1" && successorTransportDown) {
          throw new Error("successor transport down"); // 模拟接力会话首条 Prompt 投递失败；影响范围：场景 D2 故障注入。
        }
      },
    });

    // D2-第 1 轮：commitHandoffCreated 已落盘 pendingArchive + pendingInitialPrompt，但投递双失败 → 必须继续触发 /compact 兜底；业务背景：场景 D 核心边界；影响范围：场景 D2 步骤 1。
    await handleAgentTurnAfter({ store: storeD2, getSettings: () => settingsD }, makeHookEvent(stateD2.snapshot, "t-d2-1"), mockD2.paseo);
    assert.ok(await storeD2.getPendingArchive("main-scen-d2"), "pendingArchive should already be persisted"); // 确认 pendingArchive 确实已提前写入；影响范围：场景 D2 断言。
    assert.ok((await storeD2.getAgentState("main-scen-d2")).pendingInitialPrompt, "pendingInitialPrompt should remain on failure"); // 确认 pendingInitialPrompt 仍存在；影响范围：场景 D2 断言。
    assert.equal(stateD2.sentMessages.length, 1); // 核心断言：存在 pendingInitialPrompt 时不得因 pendingArchive 误拦 /compact 兜底；影响范围：场景 D2 断言。
    assert.equal(stateD2.sentMessages[0]!.text, "/compact"); // 断言首轮已发 /compact；影响范围：场景 D2 断言。

    // D2-第 2 轮：pendingInitialPrompt 恢复重投再次双失败 → 必须继续触发 /compact 兜底；业务背景：场景 D 恢复再失败分支；影响范围：场景 D2 步骤 2。
    stateD2.snapshot = { ...stateD2.snapshot, lastUsage: { contextWindowUsedTokens: 365_000 } }; // 维持高 token 用量；影响范围：场景 D2 步骤 2。
    stateD2.timeline.push(makeTurnEntry(2, "t-d2-2", { type: "user_message", text: "恢复重投仍失败回合" })); // 追加第 2 轮时间线；影响范围：场景 D2 步骤 2。
    await handleAgentTurnAfter({ store: storeD2, getSettings: () => settingsD }, makeHookEvent(stateD2.snapshot, "t-d2-2"), mockD2.paseo); // 触发恢复重投（再失败）；影响范围：场景 D2 步骤 2。
    assert.ok((await storeD2.getAgentState("main-scen-d2")).pendingInitialPrompt, "pendingInitialPrompt should remain after retry failure"); // 确认待投递标记仍保留；影响范围：场景 D2 步骤 2。
    assert.equal(stateD2.sentMessages.length, 2); // 核心断言：恢复重投再失败时继续触发 /compact 兜底；影响范围：场景 D2 步骤 2。
    assert.equal(stateD2.sentMessages[1]!.text, "/compact"); // 断言次轮也发了 /compact；影响范围：场景 D2 步骤 2。

    // D2-第 3 轮：传输恢复，pendingInitialPrompt 恢复重投成功 → 本轮必须跳过 /compact；业务背景：场景 D 恢复成功分支；影响范围：场景 D2 步骤 3。
    successorTransportDown = false; // 恢复接力会话发送通道；影响范围：场景 D2 步骤 3。
    stateD2.snapshot = { ...stateD2.snapshot, lastUsage: { contextWindowUsedTokens: 370_000 } }; // 维持高 token 用量；影响范围：场景 D2 步骤 3。
    stateD2.timeline.push(makeTurnEntry(3, "t-d2-3", { type: "user_message", text: "恢复重投成功回合" })); // 追加第 3 轮时间线；影响范围：场景 D2 步骤 3。
    await handleAgentTurnAfter({ store: storeD2, getSettings: () => settingsD }, makeHookEvent(stateD2.snapshot, "t-d2-3"), mockD2.paseo); // 触发恢复重投（成功）；影响范围：场景 D2 步骤 3。
    assert.equal((await storeD2.getAgentState("main-scen-d2")).pendingInitialPrompt, undefined); // 确认待投递标记已清除；影响范围：场景 D2 步骤 3。
    assert.equal(mockD2.agents["new-agent-1"]!.sentMessages.length, 1); // 确认接力首条 Prompt 已成功送达；影响范围：场景 D2 步骤 3。
    assert.equal(stateD2.sentMessages.length, 2); // 核心断言：恢复重投成功本轮不再新增 /compact（计数保持 2）；影响范围：场景 D2 步骤 3。

    // D3：关闭自动归档（无 pendingArchive）下，验证 pendingInitialPrompt 恢复重投成功仅靠 handoffDeliveredThisTurn 亦能跳过本轮 /compact；业务背景：锁死恢复重投分支的独立门控作用；影响范围：场景 D3。
    const storeD3 = await makeTempStore();
    // 配置关闭自动归档使 pendingArchive 恒为 null；业务背景：场景 D3；影响范围：场景 D3 配置。
    const settingsD3: ContextHandoffSettings = {
      ...successorSettings, // 继承默认 300K/350K 阈值；影响范围：场景 D3 配置。
      archiveOldMainOnHandoff: false, // 关闭自动归档以排除 pendingArchive 影响；影响范围：场景 D3。
    };
    // 构造 360K 主会话；业务背景：场景 D3；影响范围：场景 D3 夹具。
    const stateD3 = makeCompactableMainAgent("main-scen-d3", 360_000, "t-d3-1");
    // 控制 D3 接力投递通道故障开关；业务背景：场景 D3；影响范围：场景 D3 控制。
    let transportDownD3 = true;
    // 构造 D3 mock Paseo；业务背景：场景 D3；影响范围：场景 D3 mock。
    const mockD3 = createMockPaseo({
      agents: { "main-scen-d3": stateD3 }, // 注册旧主会话；影响范围：场景 D3 mock。
      onSend: async (id) => {
        if (id === "new-agent-1" && transportDownD3) {
          throw new Error("successor transport down in D3"); // 模拟首轮投递双失败；影响范围：场景 D3 故障注入。
        }
      },
    });
    // D3-第 1 轮：首条 Prompt 双失败触发 /compact 兜底；业务背景：场景 D3 前置状态；影响范围：场景 D3 步骤 1。
    await handleAgentTurnAfter({ store: storeD3, getSettings: () => settingsD3 }, makeHookEvent(stateD3.snapshot, "t-d3-1"), mockD3.paseo);
    assert.equal(await storeD3.getPendingArchive("main-scen-d3"), null); // 确认无 pendingArchive；影响范围：场景 D3 断言。
    assert.equal(stateD3.sentMessages.length, 1); // 确认失败首轮触发 1 次 /compact；影响范围：场景 D3 断言。
    // D3-第 2 轮：通道恢复后恢复重投成功，即便无 pendingArchive 本轮也必须跳过 /compact；业务背景：锁死 handoffDeliveredThisTurn 恢复路径；影响范围：场景 D3 步骤 2。
    transportDownD3 = false; // 恢复接力投递通道；影响范围：场景 D3 步骤 2。
    stateD3.snapshot = { ...stateD3.snapshot, lastUsage: { contextWindowUsedTokens: 365_000 } }; // 保持高 token 用量；影响范围：场景 D3 步骤 2。
    stateD3.timeline.push(makeTurnEntry(2, "t-d3-2", { type: "user_message", text: "无归档下恢复重投成功" })); // 追加第 2 轮时间线；影响范围：场景 D3 步骤 2。
    await handleAgentTurnAfter({ store: storeD3, getSettings: () => settingsD3 }, makeHookEvent(stateD3.snapshot, "t-d3-2"), mockD3.paseo); // 执行恢复重投；影响范围：场景 D3 步骤 2。
    assert.equal(stateD3.sentMessages.length, 1); // 核心断言：恢复重投成功当轮跳过 /compact（计数保持 1）；影响范围：场景 D3 断言。
  });

  // 场景 E：未启用自动归档（archiveOldMainOnHandoff=false 或 archiveDelayMinutes=-1，无 pendingArchive）的旧会话，在 Handoff 成功后的下一轮继续对话且 >= compactThreshold 时应正常触发 /compact 兜底；影响范围：无归档后续回合兜底。
  it("Scenario E: triggers /compact on subsequent turns when auto-archive is disabled and user keeps using old session", async () => {
    // 分别覆盖 archiveOldMainOnHandoff=false 与 archiveDelayMinutes=-1 两种无 pendingArchive 配置；业务背景：场景 E 全覆盖；影响范围：场景 E。
    const cases: Array<{ name: string; settings: ContextHandoffSettings }> = [
      {
        name: "archive-false", // 关闭自动归档开关；影响范围：场景 E1。
        settings: { ...successorSettings, archiveOldMainOnHandoff: false }, // 构造关闭自动归档配置；影响范围：场景 E1。
      },
      {
        name: "delay-minus-one", // 延迟归档设为 -1（永不归档）；影响范围：场景 E2。
        settings: { ...successorSettings, archiveOldMainOnHandoff: true, archiveDelayMinutes: -1 }, // 构造永不归档配置；影响范围：场景 E2。
      },
    ];

    // 逐一验证两种无自动归档配置：首轮跳过、次轮正常 /compact；业务背景：场景 E；影响范围：场景 E 循环验证。
    for (const tc of cases) {
      // 为每个子用例创建独立存储；业务背景：测试隔离；影响范围：场景 E。
      const store = await makeTempStore();
      // 构造首轮即达 360K 的旧主会话；业务背景：同时验证首轮跳过与次轮恢复兜底；影响范围：场景 E 夹具。
      const mainState = makeCompactableMainAgent(`main-scen-e-${tc.name}`, 360_000, `t-e1-${tc.name}`);
      // 构造 mock Paseo；业务背景：场景 E；影响范围：场景 E。
      const { paseo, creations } = createMockPaseo({ agents: { [`main-scen-e-${tc.name}`]: mainState } });

      // 第 1 轮：刚完成 Handoff 投递，本轮跳过 /compact；业务背景：与场景 B 衔接；影响范围：场景 E 步骤 1。
      await handleAgentTurnAfter({ store, getSettings: () => tc.settings }, makeHookEvent(mainState.snapshot, `t-e1-${tc.name}`), paseo);
      assert.equal(creations.length, 1); // 确认首轮完成 Handoff；影响范围：场景 E 断言。
      assert.equal(await store.getPendingArchive(`main-scen-e-${tc.name}`), null); // 确认未写入 pendingArchive；影响范围：场景 E 断言。
      assert.equal(mainState.sentMessages.length, 0); // 确认首轮跳过 /compact；影响范围：场景 E 断言。

      // 第 2 轮：用户继续在未启用归档的旧会话对话且仍 >= 350K，必须正常触发 /compact 兜底；业务背景：场景 E 核心目标；影响范围：场景 E 步骤 2。
      mainState.snapshot = { ...mainState.snapshot, lastUsage: { contextWindowUsedTokens: 365_000 } }; // 提升第 2 轮 token 用量；影响范围：场景 E 步骤 2。
      mainState.timeline.push(makeTurnEntry(2, `t-e2-${tc.name}`, { type: "user_message", text: "继续在旧会话推进" })); // 追加第 2 轮时间线；影响范围：场景 E 步骤 2。
      await handleAgentTurnAfter({ store, getSettings: () => tc.settings }, makeHookEvent(mainState.snapshot, `t-e2-${tc.name}`), paseo); // 触发第 2 轮回调；影响范围：场景 E 步骤 2。
      assert.equal(creations.length, 1); // 确认幂等不重复 Handoff；影响范围：场景 E 断言。
      assert.equal(mainState.sentMessages.length, 1); // 核心断言：第 2 轮正常触发 /compact 兜底；影响范围：场景 E 断言。
      assert.equal(mainState.sentMessages[0]!.text, "/compact"); // 断言压缩命令正文正确；影响范围：场景 E 断言。
      assert.equal(mainState.sentMessages[0]!.options?.activeTurnBehavior, "steer"); // 断言压缩投递模式正确；影响范围：场景 E 断言。
    }
  });
});

// 新增回合尾校验与可观测跳过日志测试套件；业务背景：修复尾部插件/无 turnId 条目导致高上下文回合静默跳过并补齐跳过日志；影响范围：handleAgentTurnAfter 尾回合判定与日志可观测性。
describe("tail turn verification and skip observability", () => {
  // 构造可捕获全部日志行的测试 logger；业务背景：验证各跳过路径均向 daemon.log 输出脱敏诊断信息；影响范围：本测试套件夹具。
  function makeLogCapture(): {
    // 日志收集桶；业务背景：按级别断言日志内容；影响范围：日志夹具。
    logs: { info: string[]; warn: string[]; error: string[] };
    // 符合 HandoffEngineDeps 签名的 logger 实现；业务背景：注入 handleAgentTurnAfter；影响范围：日志夹具。
    logger: Pick<Console, "info" | "warn" | "error">;
  } {
    // 初始化三级日志数组；业务背景：隔离每条用例日志；影响范围：makeLogCapture。
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    // 返回捕获对象与 logger 包装器；业务背景：避免污染测试控制台并支持精确断言；影响范围：makeLogCapture。
    return {
      // 暴露日志数组给断言；业务背景：验证诊断输出；影响范围：makeLogCapture。
      logs,
      // 实现 info/warn/error 三个受支持方法；业务背景：与 HandoffEngineDeps.logger 类型一致；影响范围：makeLogCapture。
      logger: {
        // 捕获 info 日志文本；业务背景：核验跳过原因、turnId、lastTurnId 与 usedTokens；影响范围：makeLogCapture。
        info: (...args: unknown[]) => logs.info.push(args.map(String).join(" ")),
        // 捕获 warn 日志文本；业务背景：排查异常告警；影响范围：makeLogCapture。
        warn: (...args: unknown[]) => logs.warn.push(args.map(String).join(" ")),
        // 捕获 error 日志文本；业务背景：确认无未预期错误；影响范围：makeLogCapture。
        error: (...args: unknown[]) => logs.error.push(args.map(String).join(" ")),
      },
    };
  }

  // 辅助构造高上下文主控会话夹具；业务背景：复用 310K 主会话验证 Handoff 触发与跳过边界；影响范围：本测试套件夹具。
  function makeTailTestMainAgent(
    // 会话 ID；业务背景：便于在日志中检索断言；影响范围：夹具参数。
    id: string,
    // 当前上下文 token 用量（支持传 null 模拟 lastUsage 缺失）；业务背景：覆盖高水位触发与无用量跳过；影响范围：夹具参数。
    usedTokens: number | null,
    // 可选快照覆写项（如 activeTurn/archivedAt）；业务背景：覆盖门禁跳过路径；影响范围：夹具参数。
    overrides?: Partial<AgentSnapshotLike>,
  ): MockAgentState {
    // 返回完整 MockAgentState 对象；业务背景：驱动 handleAgentTurnAfter 端到端测试；影响范围：本测试套件夹具。
    return {
      // 构造会话快照；业务背景：模拟刷新后的主会话状态；影响范围：makeTailTestMainAgent。
      snapshot: {
        // 写入会话唯一标识；业务背景：日志与 state.json 索引键；影响范围：makeTailTestMainAgent。
        id,
        // 模拟主控 provider；业务背景：接力目标配置解析；影响范围：makeTailTestMainAgent。
        provider: "antigravity",
        // 模拟主控模型；业务背景：接力目标配置解析；影响范围：makeTailTestMainAgent。
        model: "gemini-4-neon",
        // 模拟工作目录；业务背景：创建接力会话必填字段；影响范围：makeTailTestMainAgent。
        cwd: "/repo/app",
        // 模拟工作区 ID；业务背景：同工作区接力创建；影响范围：makeTailTestMainAgent。
        workspaceId: "ws-tail-check",
        // 模拟主控标题；业务背景：交接标题生成；影响范围：makeTailTestMainAgent。
        title: `Main tail check ${id}`,
        // 模拟运行模式；业务背景：模式继承；影响范围：makeTailTestMainAgent。
        currentModeId: "auto",
        // 显式标注 main 角色；业务背景：按 300K 主控阈值判定；影响范围：makeTailTestMainAgent。
        labels: { "paseo.session-role": "main" },
        // 根据入参构造缺失或指定用量的 lastUsage；业务背景：覆盖 310K 触发与 0/缺失跳过；影响范围：makeTailTestMainAgent。
        lastUsage: usedTokens === null ? null : { contextWindowUsedTokens: usedTokens },
        // 默认未归档；业务背景：正常回合前置条件；影响范围：makeTailTestMainAgent。
        archivedAt: null,
        // 默认无活跃回合；业务背景：正常回合前置条件；影响范围：makeTailTestMainAgent。
        activeTurn: null,
        // 合并用例自定义快照字段；业务背景：覆盖 archivedAt/activeTurn 跳过场景；影响范围：makeTailTestMainAgent。
        ...overrides,
      },
      // 默认置空并由各用例按需填充或通过 onRefetch 返回尾页；业务背景：精确控制 tailPage.entries；影响范围：makeTailTestMainAgent。
      timeline: [],
      // 声明支持 /compact 以区分跳过与兜底；业务背景：验证跳过时不会误发 /compact；影响范围：makeTailTestMainAgent。
      commands: [{ name: "compact", kind: "command" }],
      // 收集发送给旧会话的消息；业务背景：断言未误发 /compact；影响范围：makeTailTestMainAgent。
      sentMessages: [],
      // 收集时间线追加条目；业务背景：断言 Handoff 通知；影响范围：makeTailTestMainAgent。
      appendedItems: [],
      // 初始未归档；业务背景：状态初始化；影响范围：makeTailTestMainAgent。
      archived: false,
    };
  }

  // 用例 ①：tailPage 包含目标 turnId 且末尾追加 item.type === "plugin" 条目（无 turnId 或带独立 plugin turnId）时不再误跳过并正常触发 Handoff；影响范围：核心根因回归。
  it("Case 1: triggers handoff when tailPage appends plugin entries without turnId or with independent plugin turnId", async () => {
    // 覆盖两种插件尾部追加形态：无 turnId 与带独立 plugin turnId；业务背景：还原 session-dock/paseo-doc-viewer 回合尾写时间线；影响范围：用例 ①。
    const pluginVariants: Array<{
      // 子场景名称；业务背景：区分日志与会话 ID；影响范围：用例 ①。
      name: string;
      // 目标完成回合 ID；业务背景：与 hook 事件 turnId 对齐；影响范围：用例 ①。
      turnId: string;
      // 追加在尾部的插件条目；业务背景：模拟插件写入的 timeline entry；影响范围：用例 ①。
      trailingPluginEntry: TimelineEntryLike;
    }> = [
      {
        // 子场景 1a：尾部插件条目不含 turnId（最常见宿主插件追加形态）；业务背景：复现 505K 主控静默跳过；影响范围：用例 ①a。
        name: "plugin-no-turnid",
        // 目标回合 ID；业务背景：模拟 Turn 2 完成事件；影响范围：用例 ①a。
        turnId: "t-plugin-a",
        // 构造无 turnId 的 plugin 条目；业务背景：还原 session-dock 追加条目；影响范围：用例 ①a。
        trailingPluginEntry: {
          // 排在真实回复之后的序号；业务背景：位于 entries 末尾；影响范围：用例 ①a。
          seqStart: 3,
          // 记录插件写入时间戳；业务背景：满足 TimelineEntryLike 结构；影响范围：用例 ①a。
          timestamp: "2026-12-01T09:00:01.000Z",
          // 构造 plugin 类型时间线条目；业务背景：触发过滤规则 entry.item?.type === "plugin"；影响范围：用例 ①a。
          item: {
            // 插件条目类型标识；业务背景：区分插件卡片与真实对话；影响范围：用例 ①a。
            type: "plugin",
            // 所属插件 ID；业务背景：满足 PluginTimelineItem 协议必填字段；影响范围：用例 ①a。
            pluginId: "session-dock",
            // 唯一插件条目 ID；业务背景：满足 protocol 类型约束；影响范围：用例 ①a。
            id: "dock-badge-1",
            // 模拟 session-dock 插件 kind；业务背景：贴近线上根因；影响范围：用例 ①a。
            kind: "session-dock.status",
            // 插件载荷版本；业务背景：满足 protocol 类型约束；影响范围：用例 ①a。
            version: 1,
            // 插件载荷数据；业务背景：满足 protocol 类型约束；影响范围：用例 ①a。
            data: { status: "idle" },
          },
        },
      },
      {
        // 子场景 1b：尾部插件条目携带独立的 plugin turnId；业务背景：防止插件自带 turnId 被误判为新对话回合；影响范围：用例 ①b。
        name: "plugin-own-turnid",
        // 目标回合 ID；业务背景：模拟主控完成回合；影响范围：用例 ①b。
        turnId: "t-plugin-b",
        // 构造带独立 turnId 的 plugin 条目；业务背景：验证过滤条件先忽略 plugin 再比对 turnId；影响范围：用例 ①b。
        trailingPluginEntry: {
          // 排在真实回复之后的序号；业务背景：位于 entries 末尾；影响范围：用例 ①b。
          seqStart: 3,
          // 显式写入与目标回合不同的 plugin turnId；业务背景：验证非真实回合不抢占尾回合判定；影响范围：用例 ①b。
          turnId: "plugin-sidecar-turn-99",
          // 记录插件写入时间戳；业务背景：满足 TimelineEntryLike 结构；影响范围：用例 ①b。
          timestamp: "2026-12-01T09:00:02.000Z",
          // 构造 plugin 类型时间线条目；业务背景：还原 paseo-doc-viewer 等插件追加；影响范围：用例 ①b。
          item: {
            // 插件条目类型标识；业务背景：触发 plugin 过滤分支；影响范围：用例 ①b。
            type: "plugin",
            // 所属插件 ID；业务背景：满足 PluginTimelineItem 协议必填字段；影响范围：用例 ①b。
            pluginId: "paseo-doc-viewer",
            // 唯一插件条目 ID；业务背景：满足 protocol 类型约束；影响范围：用例 ①b。
            id: "doc-preview-1",
            // 模拟文档预览插件 kind；业务背景：贴近线上多插件生态；影响范围：用例 ①b。
            kind: "paseo-doc-viewer.card",
            // 插件载荷版本；业务背景：满足 protocol 类型约束；影响范围：用例 ①b。
            version: 1,
            // 插件载荷数据；业务背景：满足 protocol 类型约束；影响范围：用例 ①b。
            data: { doc: "spec.md" },
          },
        },
      },
    ];

    // 逐一验证两种插件尾部条目变体均能正常触发 Handoff；业务背景：消除尾部插件条目导致的静默跳过；影响范围：用例 ①。
    for (const variant of pluginVariants) {
      // 为每个变体创建独立状态存储；业务背景：避免 state.json 相互干扰；影响范围：用例 ①。
      const store = await makeTempStore();
      // 创建日志捕获器；业务背景：确认无误跳过日志；影响范围：用例 ①。
      const { logger } = makeLogCapture();
      // 记录首次尾页查询参数以验证保持既有 refetch 签名兼容；业务背景：防破坏既有调用契约；影响范围：用例 ①。
      let capturedTailReq: Parameters<AgentRefLike["timeline"]["refetch"]>[0] | undefined;
      // 构造 310K（超过 300K 主控阈值）主控会话；业务背景：满足 Handoff 触发水位；影响范围：用例 ①。
      const mainState = makeTailTestMainAgent(`main-${variant.name}`, 310_000);
      // 准备包含目标回合真实消息及尾部插件条目的时间线；业务背景：同时供尾页检查与上下文提取使用；影响范围：用例 ①。
      const fullEntries: TimelineEntryLike[] = [
        // 目标回合用户消息；业务背景：构成完整真实回合；影响范围：用例 ①。
        makeTurnEntry(1, variant.turnId, { type: "user_message", text: "请总结本阶段进展并继续" }),
        // 目标回合助手回复；业务背景：构成最后一个真实非插件带 turnId 条目；影响范围：用例 ①。
        makeTurnEntry(2, variant.turnId, { type: "assistant_message", text: "已完成阶段分析" }),
        // 尾部追加的插件条目；业务背景：触发原代码 entries.at(-1)?.turnId !== turnId 静默跳过 bug；影响范围：用例 ①。
        variant.trailingPluginEntry,
      ];
      // 同步写入会话 timeline 供后续 fetchTimelineWindow 提取上下文；业务背景：模拟真实时间线内容；影响范围：用例 ①。
      mainState.timeline = fullEntries;
      // 构造 mock Paseo 并通过 onRefetch 在 wholeTurns 尾查询时返回完整尾页；业务背景：还原宿主 wholeTurns 返回形态；影响范围：用例 ①。
      const { paseo, creations } = createMockPaseo({
        // 注册目标主控会话；业务背景：用例 ① 夹具；影响范围：用例 ①。
        agents: { [mainState.snapshot.id]: mainState },
        // 拦截 tail + wholeTurns 查询并校验调用参数签名；业务背景：验证兼容 { direction: "tail", limit: 1, wholeTurns: true }；影响范围：用例 ①。
        onRefetch: (_id, req, defaultRefetch) => {
          // 命中尾回合校验查询时记录入参并返回含尾部插件条目的整回合尾页；业务背景：精确复现宿主返回页；影响范围：用例 ①。
          if (req?.direction === "tail" && req?.wholeTurns) {
            // 留存入参用于后续断言；业务背景：确认未改动 refetch 调用签名；影响范围：用例 ①。
            capturedTailReq = req;
            // 返回目标回合全部条目加尾部插件条目；业务背景：模拟 wholeTurns 尾页；影响范围：用例 ①。
            return { epoch: "epoch-1", hasOlder: false, startCursor: null, entries: fullEntries };
          }
          // 其余提取窗口查询走默认实现；业务背景：保持上下文提取路径一致；影响范围：用例 ①。
          return defaultRefetch();
        },
      });

      // 触发目标回合完成回调；业务背景：验证不再因尾部插件条目静默跳过；影响范围：handleAgentTurnAfter。
      await handleAgentTurnAfter(
        // 注入隔离 store、默认 300K/350K 配置与日志捕获器；业务背景：用例 ① 执行依赖；影响范围：handleAgentTurnAfter。
        { store, getSettings: () => successorSettings, logger },
        // 构造目标回合完成 hook 事件；业务背景：用例 ① 触发源；影响范围：handleAgentTurnAfter。
        makeHookEvent(mainState.snapshot, variant.turnId),
        // 传入 mock Paseo；业务背景：用例 ① 执行环境；影响范围：handleAgentTurnAfter。
        paseo,
      );

      // 断言 tail refetch 调用签名严格保持 { direction: "tail", limit: 1, wholeTurns: true }；业务背景：兼容既有 mock 与宿主契约；影响范围：用例 ① 断言。
      assert.deepEqual(capturedTailReq, { direction: "tail", limit: 1, wholeTurns: true });
      // 核心断言：尾部存在 plugin 条目时必须正常触发 Handoff 而非静默跳过；业务背景：验证核心 bug 修复；影响范围：用例 ① 断言。
      assert.equal(creations.length, 1);
    }
  });

  // 用例 ②：tailPage 末尾追加无 turnId 的非插件系统条目时正常触发 Handoff；影响范围：宿主系统条目兼容性回归。
  it("Case 2: triggers handoff when tailPage appends a non-plugin system entry without turnId", async () => {
    // 创建独立临时状态存储；业务背景：测试隔离；影响范围：用例 ②。
    const store = await makeTempStore();
    // 创建日志捕获器；业务背景：校验运行日志；影响范围：用例 ②。
    const { logger } = makeLogCapture();
    // 构造 315K 主控会话；业务背景：超过 300K 主控 Handoff 阈值；影响范围：用例 ②。
    const mainState = makeTailTestMainAgent("main-sys-noturn", 315_000);
    // 构造包含目标回合及尾部无 turnId 系统通知条目的时间线；业务背景：模拟宿主在回合末追加系统状态/错误提示；影响范围：用例 ②。
    const fullEntries: TimelineEntryLike[] = [
      // 目标回合用户消息；业务背景：构成完整对话回合；影响范围：用例 ②。
      makeTurnEntry(1, "t-sys-1", { type: "user_message", text: "执行构建并检查状态" }),
      // 目标回合助手消息；业务背景：最后一个有效非插件带 turnId 条目；影响范围：用例 ②。
      makeTurnEntry(2, "t-sys-1", { type: "assistant_message", text: "构建已通过" }),
      // 尾部追加的无 turnId 系统条目（省略 turnId）；业务背景：复现无 turnId 尾条目导致 entries.at(-1)?.turnId 为 undefined 的静默跳过；影响范围：用例 ②。
      {
        // 排在真实回复之后的序号；业务背景：位于 entries 末尾；影响范围：用例 ②。
        seqStart: 3,
        // 记录条目时间戳；业务背景：满足 TimelineEntryLike 结构；影响范围：用例 ②。
        timestamp: "2026-12-01T09:05:00.000Z",
        // 使用真实协议中的非插件条目类型且不附带 turnId；业务背景：模拟宿主写入的无 turnId 系统条目；影响范围：用例 ②。
        item: { type: "error", message: "system heartbeat notice" },
      },
    ];
    // 填充会话时间线供上下文提取读取；业务背景：支撑 Handoff 摘要生成；影响范围：用例 ②。
    mainState.timeline = fullEntries;
    // 构造 mock Paseo 并在 tail wholeTurns 查询时返回完整尾页；业务背景：模拟真实宿主尾页；影响范围：用例 ②。
    const { paseo, creations } = createMockPaseo({
      // 注册目标主控会话；业务背景：用例 ② 夹具；影响范围：用例 ②。
      agents: { "main-sys-noturn": mainState },
      // 拦截尾回合查询返回含无 turnId 系统条目的尾页；业务背景：触发新尾回合判定逻辑；影响范围：用例 ②。
      onRefetch: (_id, req, defaultRefetch) => {
        // 命中尾回合查询时返回完整尾页；业务背景：还原宿主行为；影响范围：用例 ②。
        if (req?.direction === "tail" && req?.wholeTurns) {
          // 返回含目标回合与尾部无 turnId 条目的分页；业务背景：用例 ②；影响范围：用例 ②。
          return { epoch: "epoch-1", hasOlder: false, startCursor: null, entries: fullEntries };
        }
        // 其他查询回退默认实现；业务背景：上下文提取正常执行；影响范围：用例 ②。
        return defaultRefetch();
      },
    });

    // 执行回合完成回调；业务背景：验证无 turnId 尾部系统条目不阻断 Handoff；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入测试依赖；业务背景：用例 ②；影响范围：handleAgentTurnAfter。
      { store, getSettings: () => successorSettings, logger },
      // 派发 t-sys-1 回合完成事件；业务背景：用例 ②；影响范围：handleAgentTurnAfter。
      makeHookEvent(mainState.snapshot, "t-sys-1"),
      // 传入 mock Paseo；业务背景：用例 ②；影响范围：handleAgentTurnAfter。
      paseo,
    );

    // 核心断言：尾部无 turnId 系统条目被正确忽略并完成 Handoff；业务背景：验证修复生效；影响范围：用例 ② 断言。
    assert.equal(creations.length, 1);
  });

  // 用例 ③：tailPage 存在更新的真实非插件 turnId（stale turn）或完全不含目标 turnId 时仍正确跳过并记录含 agent.id/turnId/lastTurnId/条数 的跳过日志；影响范围：并发防抖保护与日志可观测性。
  it("Case 3: skips stale turn and logs agent.id, turnId, lastTurnId, and entry count when a newer real turn exists or tail lacks target turnId", async () => {
    // 子场景 3a：tailPage 中已有更新的真实非插件 turnId（即使末尾还跟着 plugin 条目），旧回合必须继续跳过；业务背景：严禁放宽真实并发新 Turn 的防抖保护；影响范围：用例 ③a。
    const storeStale = await makeTempStore();
    // 捕获日志验证可观测诊断字段齐全；业务背景：杜绝静默跳过无日志；影响范围：用例 ③a。
    const captureStale = makeLogCapture();
    // 构造 320K 主控会话（超过阈值以证明跳过来自 stale turn 门禁而非阈值不足）；业务背景：用例 ③a；影响范围：用例 ③a。
    const staleState = makeTailTestMainAgent("main-stale-turn", 320_000);
    // 构造包含旧回合、更新真实回合以及末尾 plugin 条目的尾页；业务背景：验证新真实回合优先于旧回合且不受末尾 plugin 干扰；影响范围：用例 ③a。
    const staleEntries: TimelineEntryLike[] = [
      // 旧回合助手消息；业务背景：对应迟到的 hook 事件 turnId；影响范围：用例 ③a。
      makeTurnEntry(1, "t-old-1", { type: "assistant_message", text: "旧回合回答" }),
      // 更新的真实用户回合；业务背景：代表用户已发起并发新 Turn；影响范围：用例 ③a。
      makeTurnEntry(2, "t-new-2", { type: "user_message", text: "新回合继续提问" }),
      // 末尾附带 plugin 条目，确认穿透插件后识别到的最新真实回合仍是 t-new-2；业务背景：验证边界组合；影响范围：用例 ③a。
      {
        // 尾部序号；业务背景：位于 entries 末尾；影响范围：用例 ③a。
        seqStart: 3,
        // 条目时间戳；业务背景：满足协议字段；影响范围：用例 ③a。
        timestamp: "2026-12-01T09:10:00.000Z",
        // 插件条目；业务背景：验证不会被插件掩盖新真实 turnId；影响范围：用例 ③a。
        item: { type: "plugin", pluginId: "session-dock", id: "dock-2", kind: "session-dock.status", version: 1, data: {} },
      },
    ];
    // 写入时间线夹具；业务背景：用例 ③a；影响范围：用例 ③a。
    staleState.timeline = staleEntries;
    // 构造 mock Paseo；业务背景：用例 ③a；影响范围：用例 ③a。
    const mockStale = createMockPaseo({
      // 注册会话；业务背景：用例 ③a；影响范围：用例 ③a。
      agents: { "main-stale-turn": staleState },
      // 返回包含更新真实回合的尾页；业务背景：用例 ③a；影响范围：用例 ③a。
      onRefetch: (_id, req, defaultRefetch) =>
        req?.direction === "tail" && req?.wholeTurns
          ? { epoch: "epoch-1", hasOlder: false, startCursor: null, entries: staleEntries }
          : defaultRefetch(),
    });

    // 以过期回合 t-old-1 触发回调；业务背景：验证严格跳过旧回合；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入测试依赖与日志捕获器；业务背景：用例 ③a；影响范围：handleAgentTurnAfter。
      { store: storeStale, getSettings: () => DEFAULT_SETTINGS, logger: captureStale.logger },
      // 模拟迟到的旧回合完成事件；业务背景：用例 ③a；影响范围：handleAgentTurnAfter。
      makeHookEvent(staleState.snapshot, "t-old-1"),
      // 传入 mock Paseo；业务背景：用例 ③a；影响范围：handleAgentTurnAfter。
      mockStale.paseo,
    );

    // 断言未创建接力会话且未发送 /compact；业务背景：确认并发防抖保护未被放宽；影响范围：用例 ③a 断言。
    assert.equal(mockStale.creations.length, 0);
    // 断言未向旧会话发送任何消息；业务背景：确认完全跳过本轮；影响范围：用例 ③a 断言。
    assert.equal(staleState.sentMessages.length, 0);
    // 核心断言：跳过日志必须包含 agent.id、turnId、尾部 lastTurnId 与条数；业务背景：确保线上排障可观测；影响范围：用例 ③a 断言。
    assert.ok(
      captureStale.logs.info.some(
        // 核验关键诊断字段均出现在同一条跳过日志中；业务背景：日志可观测性契约；影响范围：用例 ③a 断言。
        (line) =>
          line.includes("main-stale-turn") &&
          line.includes("t-old-1") &&
          line.includes("t-new-2") &&
          line.includes("entries=3"),
      ),
      `expected stale turn skip log with agentId/turnId/lastTurnId/entries, got: ${JSON.stringify(captureStale.logs.info)}`,
    );

    // 子场景 3b：tailPage 仅含插件条目（完全不含目标真实 turnId）时同样必须跳过并记录 lastTurnId=none；业务背景：防止纯插件尾页误通过；影响范围：用例 ③b。
    const storePluginOnly = await makeTempStore();
    // 捕获子场景 3b 日志；业务背景：验证缺真实回合日志；影响范围：用例 ③b。
    const capturePluginOnly = makeLogCapture();
    // 构造 320K 主控会话；业务背景：用例 ③b；影响范围：用例 ③b。
    const pluginOnlyState = makeTailTestMainAgent("main-plugin-only", 320_000);
    // 构造仅含单条插件条目的尾页；业务背景：验证 entries 中完全不含目标真实 turnId 必须跳过；影响范围：用例 ③b。
    const pluginOnlyEntries: TimelineEntryLike[] = [
      {
        // 单条插件条目序号；业务背景：用例 ③b；影响范围：用例 ③b。
        seqStart: 1,
        // 故意赋予相同 turnId 以验证 plugin 类型条目本身不能作为真实回合依据；业务背景：严防伪匹配；影响范围：用例 ③b。
        turnId: "t-missing-real",
        // 条目时间戳；业务背景：满足协议字段；影响范围：用例 ③b。
        timestamp: "2026-12-01T09:11:00.000Z",
        // 插件条目；业务背景：应被真实回合判定忽略；影响范围：用例 ③b。
        item: { type: "plugin", pluginId: "session-dock", id: "dock-only", kind: "session-dock.status", version: 1, data: {} },
      },
    ];
    // 写入时间线夹具；业务背景：用例 ③b；影响范围：用例 ③b。
    pluginOnlyState.timeline = pluginOnlyEntries;
    // 构造 mock Paseo；业务背景：用例 ③b；影响范围：用例 ③b。
    const mockPluginOnly = createMockPaseo({
      // 注册会话；业务背景：用例 ③b；影响范围：用例 ③b。
      agents: { "main-plugin-only": pluginOnlyState },
      // 返回仅含插件条目的尾页；业务背景：用例 ③b；影响范围：用例 ③b。
      onRefetch: (_id, req, defaultRefetch) =>
        req?.direction === "tail" && req?.wholeTurns
          ? { epoch: "epoch-1", hasOlder: false, startCursor: null, entries: pluginOnlyEntries }
          : defaultRefetch(),
    });

    // 执行回调并验证跳过与日志；业务背景：用例 ③b；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入测试依赖；业务背景：用例 ③b；影响范围：handleAgentTurnAfter。
      { store: storePluginOnly, getSettings: () => DEFAULT_SETTINGS, logger: capturePluginOnly.logger },
      // 触发回调；业务背景：用例 ③b；影响范围：handleAgentTurnAfter。
      makeHookEvent(pluginOnlyState.snapshot, "t-missing-real"),
      // 传入 mock Paseo；业务背景：用例 ③b；影响范围：handleAgentTurnAfter。
      mockPluginOnly.paseo,
    );

    // 断言不触发 Handoff；业务背景：纯插件尾页禁止触发；影响范围：用例 ③b 断言。
    assert.equal(mockPluginOnly.creations.length, 0);
    // 断言输出含 none 与 entries=1 的跳过日志；业务背景：诊断缺失真实回合场景；影响范围：用例 ③b 断言。
    assert.ok(
      capturePluginOnly.logs.info.some(
        // 校验诊断字段齐全；业务背景：日志可观测性契约；影响范围：用例 ③b 断言。
        (line) =>
          line.includes("main-plugin-only") &&
          line.includes("t-missing-real") &&
          line.includes("none") &&
          line.includes("entries=1"),
      ),
      `expected plugin-only skip log, got: ${JSON.stringify(capturePluginOnly.logs.info)}`,
    );
  });

  // 用例 ④：lastUsage 缺失或 usedTokens === 0 时不抛错、跳过阈值判定且记录可观测诊断日志；影响范围：用量缺失可观测性。
  it("Case 4: skips without throwing and logs diagnostic info when lastUsage is missing or usedTokens is 0", async () => {
    // 分别覆盖 lastUsage 为 null 与 contextWindowUsedTokens 为 0 两种边界；业务背景：排查高上下文回合用量未回传导致无声跳过；影响范围：用例 ④。
    const usageCases: Array<{
      // 场景标识；业务背景：区分会话 ID 与回合 ID；影响范围：用例 ④。
      name: string;
      // 注入的用量值（null 代表 lastUsage 缺失，0 代表 usedTokens === 0）；业务背景：覆盖两种无有效用量形态；影响范围：用例 ④。
      usedTokens: number | null;
    }> = [
      // 场景 4a：snapshot 与 session 均缺少 lastUsage；业务背景：验证空安全不抛错且记录诊断日志；影响范围：用例 ④a。
      { name: "missing-usage", usedTokens: null },
      // 场景 4b：lastUsage 存在但 contextWindowUsedTokens === 0；业务背景：验证 0 用量同样输出诊断日志；影响范围：用例 ④b。
      { name: "zero-usage", usedTokens: 0 },
    ];

    // 逐一验证两种无有效用量场景；业务背景：用例 ④；影响范围：用例 ④。
    for (const tc of usageCases) {
      // 创建独立状态存储；业务背景：测试隔离；影响范围：用例 ④。
      const store = await makeTempStore();
      // 创建日志捕获器；业务背景：核验诊断日志；影响范围：用例 ④。
      const capture = makeLogCapture();
      // 构造无有效用量的主控会话；业务背景：用例 ④ 夹具；影响范围：用例 ④。
      const agentId = `main-${tc.name}`;
      // 生成对应回合 ID；业务背景：断言日志包含 turnId；影响范围：用例 ④。
      const turnId = `t-${tc.name}`;
      // 构造 mock 会话并写入匹配当前回合的时间线条目以通过尾回合检查；业务背景：精确到达 usedTokens <= 0 分支；影响范围：用例 ④。
      const state = makeTailTestMainAgent(agentId, tc.usedTokens);
      // 追加目标回合条目确保通过 tailPage 校验；业务背景：聚焦测试 usedTokens <= 0 分支；影响范围：用例 ④。
      state.timeline = [makeTurnEntry(1, turnId, { type: "assistant_message", text: "回合结束" })];
      // 构造 mock Paseo；业务背景：用例 ④；影响范围：用例 ④。
      const { paseo, creations } = createMockPaseo({ agents: { [agentId]: state } });

      // 验证异步执行不抛任何异常；业务背景：满足不抛错要求；影响范围：用例 ④ 断言。
      await assert.doesNotReject(() =>
        handleAgentTurnAfter(
          // 注入测试依赖与日志捕获器；业务背景：用例 ④；影响范围：handleAgentTurnAfter。
          { store, getSettings: () => DEFAULT_SETTINGS, logger: capture.logger },
          // 触发目标回合完成回调；业务背景：用例 ④；影响范围：handleAgentTurnAfter。
          makeHookEvent(state.snapshot, turnId),
          // 传入 mock Paseo；业务背景：用例 ④；影响范围：handleAgentTurnAfter。
          paseo,
        ),
      );

      // 断言未创建接力会话且未发 /compact；业务背景：确认已安全跳过；影响范围：用例 ④ 断言。
      assert.equal(creations.length, 0);
      // 断言未向旧会话发送消息；业务背景：确认无误动作；影响范围：用例 ④ 断言。
      assert.equal(state.sentMessages.length, 0);
      // 断言未输出错误日志；业务背景：确认无异常；影响范围：用例 ④ 断言。
      assert.equal(capture.logs.error.length, 0);
      // 核心断言：输出含 agent.id、turnId 与 usedTokens=0 的诊断日志；业务背景：确保无用量跳过在 daemon.log 可观测；影响范围：用例 ④ 断言。
      assert.ok(
        capture.logs.info.some(
          // 核验关键诊断字段均被记录；业务背景：日志可观测性契约；影响范围：用例 ④ 断言。
          (line) => line.includes(agentId) && line.includes(turnId) && line.includes("usedTokens=0"),
        ),
        `expected missing/zero usage diagnostic log for ${tc.name}, got: ${JSON.stringify(capture.logs.info)}`,
      );
    }
  });

  // 用例 ⑤：会话处于 archivedAt/activeTurn（初检 :1052 或尾页后二次校验 :1060）时必须继续跳过且输出含原因与 turnId 的可观测诊断日志；影响范围：并发/归档门禁可观测性。
  it("Case 5: logs diagnostic skip reason when session is archived or has activeTurn before or after tail refetch", async () => {
    // 子场景 5a：初检阶段 snapshot.activeTurn 为真；业务背景：验证并发新回合保护与可观测跳过日志；影响范围：用例 ⑤a。
    const storeActive = await makeTempStore();
    // 捕获日志；业务背景：用例 ⑤a；影响范围：用例 ⑤a。
    const captureActive = makeLogCapture();
    // 构造含 activeTurn 的 320K 主控会话；业务背景：触发 :1052 跳过分支；影响范围：用例 ⑤a。
    const activeState = makeTailTestMainAgent("main-active-pre", 320_000, { activeTurn: { turnId: "t-live" } });
    // 写入时间线；业务背景：用例 ⑤a；影响范围：用例 ⑤a。
    activeState.timeline = [makeTurnEntry(1, "t-pre-active", { type: "assistant_message", text: "done" })];
    // 构造 mock Paseo；业务背景：用例 ⑤a；影响范围：用例 ⑤a。
    const mockActive = createMockPaseo({ agents: { "main-active-pre": activeState } });
    // 执行回调；业务背景：用例 ⑤a；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入测试依赖；业务背景：用例 ⑤a；影响范围：handleAgentTurnAfter。
      { store: storeActive, getSettings: () => DEFAULT_SETTINGS, logger: captureActive.logger },
      // 触发回调；业务背景：用例 ⑤a；影响范围：handleAgentTurnAfter。
      makeHookEvent(activeState.snapshot, "t-pre-active"),
      // 传入 mock Paseo；业务背景：用例 ⑤a；影响范围：handleAgentTurnAfter。
      mockActive.paseo,
    );
    // 断言跳过且输出含 agent.id、turnId 与 activeTurn 的诊断日志；业务背景：用例 ⑤a 断言；影响范围：用例 ⑤a 断言。
    assert.equal(mockActive.creations.length, 0);
    assert.ok(
      captureActive.logs.info.some(
        // 核验初检 activeTurn 跳过日志；业务背景：日志可观测性契约；影响范围：用例 ⑤a 断言。
        (line) => line.includes("main-active-pre") && line.includes("t-pre-active") && line.includes("activeTurn"),
      ),
      `expected pre-check activeTurn skip log, got: ${JSON.stringify(captureActive.logs.info)}`,
    );

    // 子场景 5b：初检阶段 snapshot.archivedAt 非空；业务背景：验证已归档跳过与可观测日志；影响范围：用例 ⑤b。
    const storeArchived = await makeTempStore();
    // 捕获日志；业务背景：用例 ⑤b；影响范围：用例 ⑤b。
    const captureArchived = makeLogCapture();
    // 构造已归档的 320K 主控会话；业务背景：触发 :1052 archivedAt 跳过分支；影响范围：用例 ⑤b。
    const archivedState = makeTailTestMainAgent("main-archived-pre", 320_000, { archivedAt: "2026-12-01T09:15:00.000Z" });
    // 写入时间线；业务背景：用例 ⑤b；影响范围：用例 ⑤b。
    archivedState.timeline = [makeTurnEntry(1, "t-pre-archived", { type: "assistant_message", text: "done" })];
    // 构造 mock Paseo；业务背景：用例 ⑤b；影响范围：用例 ⑤b。
    const mockArchived = createMockPaseo({ agents: { "main-archived-pre": archivedState } });
    // 执行回调；业务背景：用例 ⑤b；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入测试依赖；业务背景：用例 ⑤b；影响范围：handleAgentTurnAfter。
      { store: storeArchived, getSettings: () => DEFAULT_SETTINGS, logger: captureArchived.logger },
      // 触发回调；业务背景：用例 ⑤b；影响范围：handleAgentTurnAfter。
      makeHookEvent(archivedState.snapshot, "t-pre-archived"),
      // 传入 mock Paseo；业务背景：用例 ⑤b；影响范围：handleAgentTurnAfter。
      mockArchived.paseo,
    );
    // 断言跳过且输出含 archived 的诊断日志；业务背景：用例 ⑤b 断言；影响范围：用例 ⑤b 断言。
    assert.equal(mockArchived.creations.length, 0);
    assert.ok(
      captureArchived.logs.info.some(
        // 核验初检 archived 跳过日志；业务背景：日志可观测性契约；影响范围：用例 ⑤b 断言。
        (line) => line.includes("main-archived-pre") && line.includes("t-pre-archived") && line.includes("archived"),
      ),
      `expected pre-check archived skip log, got: ${JSON.stringify(captureArchived.logs.info)}`,
    );

    // 子场景 5c：尾页拉取期间新回合启动导致二次校验（:1060）发现 session.activeTurn 为真；业务背景：验证二次防抖保护与日志可观测性；影响范围：用例 ⑤c。
    const storePostActive = await makeTempStore();
    // 捕获日志；业务背景：用例 ⑤c；影响范围：用例 ⑤c。
    const capturePostActive = makeLogCapture();
    // 构造初始空闲的 320K 主控会话；业务背景：放行初检后在 refetch 期间注入 activeTurn；影响范围：用例 ⑤c。
    const postActiveState = makeTailTestMainAgent("main-active-post", 320_000);
    // 写入匹配当前回合的时间线；业务背景：放行 tailPage 校验直达 :1060；影响范围：用例 ⑤c。
    postActiveState.timeline = [makeTurnEntry(1, "t-post-active", { type: "assistant_message", text: "done" })];
    // 构造 mock Paseo 并在 refetch 执行瞬间将 session.activeTurn 置为活跃；业务背景：精准命中 :1060 二次 activeTurn 校验；影响范围：用例 ⑤c。
    const mockPostActive = createMockPaseo({
      // 注册会话；业务背景：用例 ⑤c；影响范围：用例 ⑤c。
      agents: { "main-active-post": postActiveState },
      // 在尾页拉取期间模拟新回合启动；业务背景：还原并发竞态；影响范围：用例 ⑤c。
      onRefetch: (_id, req, defaultRefetch) => {
        // 仅在尾页校验期间切换为活跃回合；业务背景：触发 :1060；影响范围：用例 ⑤c。
        if (req?.direction === "tail" && req?.wholeTurns) {
          // 注入新启动的活跃回合；业务背景：触发二次校验跳过；影响范围：用例 ⑤c。
          postActiveState.snapshot = { ...postActiveState.snapshot, activeTurn: { turnId: "t-racing-new" } };
        }
        // 返回默认尾页以通过尾回合匹配；业务背景：直达 :1060 二次校验；影响范围：用例 ⑤c。
        return defaultRefetch();
      },
    });
    // 执行回调；业务背景：用例 ⑤c；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入测试依赖；业务背景：用例 ⑤c；影响范围：handleAgentTurnAfter。
      { store: storePostActive, getSettings: () => DEFAULT_SETTINGS, logger: capturePostActive.logger },
      // 触发回调；业务背景：用例 ⑤c；影响范围：handleAgentTurnAfter。
      makeHookEvent(postActiveState.snapshot, "t-post-active"),
      // 传入 mock Paseo；业务背景：用例 ⑤c；影响范围：handleAgentTurnAfter。
      mockPostActive.paseo,
    );
    // 断言跳过且输出含 activeTurn 的二次校验诊断日志；业务背景：用例 ⑤c 断言；影响范围：用例 ⑤c 断言。
    assert.equal(mockPostActive.creations.length, 0);
    assert.ok(
      capturePostActive.logs.info.some(
        // 核验二次校验 activeTurn 跳过日志；业务背景：日志可观测性契约；影响范围：用例 ⑤c 断言。
        (line) => line.includes("main-active-post") && line.includes("t-post-active") && line.includes("activeTurn"),
      ),
      `expected post-refetch activeTurn skip log, got: ${JSON.stringify(capturePostActive.logs.info)}`,
    );
  });

  // 用例 ⑥：真实 TimelineProjection 尾页仅含独立 turnId 插件卡（hasOlder=true + startCursor）时，跨页按 before+cursor 向前定位真实回合（含普通触发、/compact 识别、翻页后二次并发校验）；影响范围：CR R3 P1 核心回归。
  it("Case 6: paginates backward past plugin-only tail page to match target real turn, detect compaction, and enforce post-scan activeTurn guard", async () => {
    // 子场景 6a：尾页仅含独立 turnId 插件卡 [plugin/p]，前页返回目标真实回合 t -> 正确匹配并触发 Handoff；业务背景：复现 CR R3 宿主 TimelineProjection 真实分页行为；影响范围：用例 ⑥a。
    const storeMatch = await makeTempStore();
    // 捕获日志供断言排障；业务背景：用例 ⑥a；影响范围：用例 ⑥a。
    const captureMatch = makeLogCapture();
    // 记录所有 wholeTurns 尾扫描请求参数以校验严格遵循真实 SDK 分页契约；业务背景：确认首次 tail 与次次 before+cursor 参数准确；影响范围：用例 ⑥a。
    const wholeTurnRequests: Array<Parameters<AgentRefLike["timeline"]["refetch"]>[0]> = [];
    // 构造 315K 主控会话（超 300K 主控阈值）；业务背景：满足 Handoff 触发水位；影响范围：用例 ⑥a。
    const matchState = makeTailTestMainAgent("main-cross-page-match", 315_000);
    // 构造前页中的目标真实回合条目（用户+助手）；业务背景：代表上一页真实完成回合 t；影响范围：用例 ⑥a。
    const prevTurnEntries: TimelineEntryLike[] = [
      // 目标真实回合用户消息；业务背景：构成完整真实回合；影响范围：用例 ⑥a。
      makeTurnEntry(8, "t-real-1", { type: "user_message", text: "请给出本轮排查结论" }),
      // 目标真实回合助手回复；业务背景：最后一个真实非插件带 turnId 条目；影响范围：用例 ⑥a。
      makeTurnEntry(9, "t-real-1", { type: "assistant_message", text: "已完成排查并定位根因" }),
    ];
    // 构造尾页仅含独立 turnId 插件卡的条目；业务背景：真实 TimelineProjection.selectPage({direction:"tail",limit:1,wholeTurns:true}) 仅返回该页；影响范围：用例 ⑥a。
    const pluginTailEntries: TimelineEntryLike[] = [
      {
        // 插件卡序号位于真实回合之后；业务背景：模拟尾页插件卡；影响范围：用例 ⑥a。
        seqStart: 10,
        // 插件卡带独立 turnId，致使宿主按 wholeTurns 切分为单独尾页；业务背景：触发 CR R3 P1 根因；影响范围：用例 ⑥a。
        turnId: "p-independent-1",
        // 插件卡时间戳；业务背景：满足 TimelineEntryLike 结构；影响范围：用例 ⑥a。
        timestamp: "2026-12-01T10:00:01.000Z",
        // 插件条目内容；业务背景：应被跨页向前跳过；影响范围：用例 ⑥a。
        item: { type: "plugin", pluginId: "session-dock", id: "dock-page-1", kind: "session-dock.status", version: 1, data: { ok: true } },
      },
    ];
    // 同步完整时间线供上下文提取读取；业务背景：Handoff 触发后 fetchTimelineWindow 使用；影响范围：用例 ⑥a。
    matchState.timeline = [...prevTurnEntries, ...pluginTailEntries];
    // 构造模拟真实宿主分页的 mock Paseo；业务背景：精确区分首次 tail 尾页与 before+cursor 前页；影响范围：用例 ⑥a。
    const mockMatch = createMockPaseo({
      // 注册测试主控会话；业务背景：用例 ⑥a；影响范围：用例 ⑥a。
      agents: { "main-cross-page-match": matchState },
      // 按真实 SDK 分页协议返回尾页与前页；业务背景：验证跨页向前查找；影响范围：用例 ⑥a。
      onRefetch: (_id, req, defaultRefetch) => {
        // 拦截所有 wholeTurns 尾回合扫描请求；业务背景：模拟 TimelineProjection.selectPage；影响范围：用例 ⑥a。
        if (req?.wholeTurns) {
          // 记录每次 wholeTurns 请求入参；业务背景：断言首次 tail 与翻页 before+cursor；影响范围：用例 ⑥a。
          wholeTurnRequests.push(req);
          // 首次 tail 查询仅返回带独立 turnId 的插件尾页并指明 hasOlder=true 与 startCursor；业务背景：复现 CR R3 探针返回；影响范围：用例 ⑥a。
          if (req.direction === "tail") {
            // 返回纯插件尾页；业务背景：促使引擎按 startCursor 向前翻页；影响范围：用例 ⑥a。
            return { epoch: "epoch-1", hasOlder: true, startCursor: { epoch: "epoch-1", seq: 10 }, entries: pluginTailEntries };
          }
          // 二次 before 查询携带上一页 startCursor 时返回目标真实回合所在页；业务背景：验证准确命中上一页真实回合；影响范围：用例 ⑥a。
          if (req.direction === "before" && req.cursor?.epoch === "epoch-1" && req.cursor?.seq === 10) {
            // 返回目标真实回合页并标记无更早页；业务背景：匹配后立即停止翻页；影响范围：用例 ⑥a。
            return { epoch: "epoch-1", hasOlder: false, startCursor: { epoch: "epoch-1", seq: 8 }, entries: prevTurnEntries };
          }
        }
        // 非 wholeTurns 请求（如上下文提取窗口）回退默认切片；业务背景：保持提取路径正常；影响范围：用例 ⑥a。
        return defaultRefetch();
      },
    });
    // 触发目标真实回合 t-real-1 的完成回调；业务背景：验证跨页找到真实回合后正常触发 Handoff；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入隔离 store 与日志捕获器；业务背景：用例 ⑥a；影响范围：handleAgentTurnAfter。
      { store: storeMatch, getSettings: () => successorSettings, logger: captureMatch.logger },
      // 派发目标真实回合完成事件；业务背景：用例 ⑥a；影响范围：handleAgentTurnAfter。
      makeHookEvent(matchState.snapshot, "t-real-1"),
      // 传入 mock Paseo；业务背景：用例 ⑥a；影响范围：handleAgentTurnAfter。
      mockMatch.paseo,
    );
    // 断言精确发出 2 次 wholeTurns 请求：首次保持 tail+limit=1+wholeTurns=true，第二次按 before+startCursor 向前翻页；业务背景：校验真实 SDK 分页契约；影响范围：用例 ⑥a 断言。
    assert.deepEqual(wholeTurnRequests, [
      // 预期第 1 次请求严格沿用尾页单回合整页拉取契约（direction=tail, limit=1, wholeTurns=true）；业务背景：保证常规尾部真实回合一次 RPC 命中且兼容既有单测；影响范围：用例 ⑥a 分页契约断言。
      { direction: "tail", limit: 1, wholeTurns: true },
      // 预期第 2 次请求携带尾页返回的 startCursor（epoch-1/seq=10）向更早方向翻页（direction=before, limit=1, wholeTurns=true）；业务背景：验证穿透纯插件尾页时按真实 SDK 游标向前查询；影响范围：用例 ⑥a 分页契约断言。
      { direction: "before", cursor: { epoch: "epoch-1", seq: 10 }, limit: 1, wholeTurns: true },
    ]);
    // 核心断言：跨页找到目标真实回合后必须成功触发 Handoff；业务背景：验证 P1 修复生效；影响范围：用例 ⑥a 断言。
    assert.equal(mockMatch.creations.length, 1);

    // 子场景 6b：尾页仅含 [plugin/p]，前页为 /compact 回合 -> 必须使用命中页 entries 识别 wasCompaction 不误发 Handoff；业务背景：避免把末页空插件条目传给 isCompactionTurn 漏判压缩回合；影响范围：用例 ⑥b。
    const storeCompact = await makeTempStore();
    // 捕获日志；业务背景：用例 ⑥b；影响范围：用例 ⑥b。
    const captureCompact = makeLogCapture();
    // 构造 320K 主控会话；业务背景：若漏判 wasCompaction 将误触发 Handoff；影响范围：用例 ⑥b。
    const compactState = makeTailTestMainAgent("main-cross-page-compact", 320_000);
    // 构造前页的 /compact 真实回合条目；业务背景：包含 /compact 用户命令与 compaction 条目；影响范围：用例 ⑥b。
    const compactPrevEntries: TimelineEntryLike[] = [
      // /compact 命令用户消息；业务背景：标记本回合为压缩回合；影响范围：用例 ⑥b。
      makeTurnEntry(20, "t-compact-1", { type: "user_message", text: "/compact" }),
      // 压缩完成助手回复；业务背景：构成完整真实回合；影响范围：用例 ⑥b。
      makeTurnEntry(21, "t-compact-1", { type: "assistant_message", text: "上下文已压缩" }),
    ];
    // 构造尾页仅含独立 turnId 插件卡的条目；业务背景：模拟 /compact 后插件立刻追加卡片形成新尾页；影响范围：用例 ⑥b。
    const compactTailPlugin: TimelineEntryLike[] = [
      {
        // 插件卡序号；业务背景：位于 /compact 回合之后；影响范围：用例 ⑥b。
        seqStart: 22,
        // 插件独立 turnId；业务背景：促使尾页仅含插件卡；影响范围：用例 ⑥b。
        turnId: "p-after-compact",
        // 时间戳；业务背景：满足 TimelineEntryLike；影响范围：用例 ⑥b。
        timestamp: "2026-12-01T10:05:00.000Z",
        // 插件条目；业务背景：不含任何 /compact 特征；影响范围：用例 ⑥b。
        item: { type: "plugin", pluginId: "session-dock", id: "dock-compact", kind: "session-dock.status", version: 1, data: {} },
      },
    ];
    // 填充时间线；业务背景：用例 ⑥b；影响范围：用例 ⑥b。
    compactState.timeline = [...compactPrevEntries, ...compactTailPlugin];
    // 构造 mock Paseo；业务背景：用例 ⑥b；影响范围：用例 ⑥b。
    const mockCompact = createMockPaseo({
      // 注册会话；业务背景：用例 ⑥b；影响范围：用例 ⑥b。
      agents: { "main-cross-page-compact": compactState },
      // 尾页返回插件卡，前页返回 /compact 回合；业务背景：验证 isCompactionTurn 读取命中页而非末页；影响范围：用例 ⑥b。
      onRefetch: (_id, req, defaultRefetch) => {
        // 尾页返回纯插件页；业务背景：用例 ⑥b；影响范围：用例 ⑥b。
        if (req?.wholeTurns && req.direction === "tail") {
          // 给出 hasOlder=true 与 startCursor 指向 seq 22；业务背景：用例 ⑥b；影响范围：用例 ⑥b。
          return { epoch: "epoch-1", hasOlder: true, startCursor: { epoch: "epoch-1", seq: 22 }, entries: compactTailPlugin };
        }
        // 前页返回 /compact 真实回合；业务背景：用例 ⑥b；影响范围：用例 ⑥b。
        if (req?.wholeTurns && req.direction === "before" && req.cursor?.seq === 22) {
          // 返回含 /compact 的命中页；业务背景：用例 ⑥b；影响范围：用例 ⑥b。
          return { epoch: "epoch-1", hasOlder: false, startCursor: { epoch: "epoch-1", seq: 20 }, entries: compactPrevEntries };
        }
        // 其余查询回退默认实现；业务背景：用例 ⑥b；影响范围：用例 ⑥b。
        return defaultRefetch();
      },
    });
    // 触发 /compact 回合完成回调；业务背景：验证跨页命中后正确识别 wasCompaction 并静默退出；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入测试依赖；业务背景：用例 ⑥b；影响范围：handleAgentTurnAfter。
      { store: storeCompact, getSettings: () => DEFAULT_SETTINGS, logger: captureCompact.logger },
      // 派发 /compact 回合完成事件；业务背景：用例 ⑥b；影响范围：handleAgentTurnAfter。
      makeHookEvent(compactState.snapshot, "t-compact-1"),
      // 传入 mock Paseo；业务背景：用例 ⑥b；影响范围：handleAgentTurnAfter。
      mockCompact.paseo,
    );
    // 断言不误创建接力会话；业务背景：wasCompaction 必须阻断 Handoff；影响范围：用例 ⑥b 断言。
    assert.equal(mockCompact.creations.length, 0);
    // 断言不循环发送 /compact；业务背景：防止压缩死循环；影响范围：用例 ⑥b 断言。
    assert.equal(compactState.sentMessages.length, 0);

    // 子场景 6c：跨页翻页期间会话变为 activeTurn -> 翻页完成后二次并发校验必须拦截并记录跳过日志；业务背景：保障异步多页拉取期间并发防抖不失效；影响范围：用例 ⑥c。
    const storeRace = await makeTempStore();
    // 捕获日志验证二次校验跳过日志；业务背景：用例 ⑥c；影响范围：用例 ⑥c。
    const captureRace = makeLogCapture();
    // 构造初始空闲的 320K 主控会话；业务背景：用例 ⑥c；影响范围：用例 ⑥c。
    const raceState = makeTailTestMainAgent("main-cross-page-race", 320_000);
    // 填充时间线；业务背景：用例 ⑥c；影响范围：用例 ⑥c。
    raceState.timeline = [...prevTurnEntries, ...pluginTailEntries];
    // 构造 mock Paseo 并在翻页 before 请求期间注入 activeTurn；业务背景：还原跨页期间新回合启动竞态；影响范围：用例 ⑥c。
    const mockRace = createMockPaseo({
      // 注册会话；业务背景：用例 ⑥c；影响范围：用例 ⑥c。
      agents: { "main-cross-page-race": raceState },
      // 尾页返回纯插件卡，前页返回目标回合同时置位 activeTurn；业务背景：触发跨页后的二次并发门禁；影响范围：用例 ⑥c。
      onRefetch: (_id, req, defaultRefetch) => {
        // 尾页返回纯插件卡；业务背景：用例 ⑥c；影响范围：用例 ⑥c。
        if (req?.wholeTurns && req.direction === "tail") {
          // 返回纯插件尾页触发翻页；业务背景：用例 ⑥c；影响范围：用例 ⑥c。
          return { epoch: "epoch-1", hasOlder: true, startCursor: { epoch: "epoch-1", seq: 10 }, entries: pluginTailEntries };
        }
        // 在二次 before 拉取瞬间模拟用户发起新回合；业务背景：验证翻页后仍执行 archivedAt/activeTurn 校验；影响范围：用例 ⑥c。
        if (req?.wholeTurns && req.direction === "before") {
          // 注入活跃回合状态；业务背景：触发二次校验拦截；影响范围：用例 ⑥c。
          raceState.snapshot = { ...raceState.snapshot, activeTurn: { turnId: "t-new-live" } };
          // 返回匹配的目标真实回合页以进入二次并发校验；业务背景：用例 ⑥c；影响范围：用例 ⑥c。
          return { epoch: "epoch-1", hasOlder: false, startCursor: { epoch: "epoch-1", seq: 8 }, entries: prevTurnEntries };
        }
        // 其余查询走默认切片；业务背景：用例 ⑥c；影响范围：用例 ⑥c。
        return defaultRefetch();
      },
    });
    // 执行回调；业务背景：用例 ⑥c；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入测试依赖；业务背景：用例 ⑥c；影响范围：handleAgentTurnAfter。
      { store: storeRace, getSettings: () => DEFAULT_SETTINGS, logger: captureRace.logger },
      // 派发目标真实回合事件；业务背景：用例 ⑥c；影响范围：handleAgentTurnAfter。
      makeHookEvent(raceState.snapshot, "t-real-1"),
      // 传入 mock Paseo；业务背景：用例 ⑥c；影响范围：handleAgentTurnAfter。
      mockRace.paseo,
    );
    // 断言翻页后二次并发校验成功阻断 Handoff；业务背景：严禁打断新活跃回合；影响范围：用例 ⑥c 断言。
    assert.equal(mockRace.creations.length, 0);
    // 断言输出含 activeTurn 的二次校验跳过日志；业务背景：日志可观测性；影响范围：用例 ⑥c 断言。
    assert.ok(
      // 遍历 info 日志列表确认存在跨页后二次校验触发的跳过记录；业务背景：验证并发竞态跳过落盘可查；影响范围：用例 ⑥c 断言。
      captureRace.logs.info.some(
        // 核验该日志行同时包含会话 ID（main-cross-page-race）、目标回合 ID（t-real-1）与活跃回合跳过原因（activeTurn）；业务背景：用例 ⑥c 断言；影响范围：用例 ⑥c 断言。
        (line) => line.includes("main-cross-page-race") && line.includes("t-real-1") && line.includes("activeTurn"),
      ),
      // 断言失败时附带完整捕获的 info 日志，便于定位缺失的二次校验跳过输出；业务背景：提升单测失败诊断效率；影响范围：用例 ⑥c 断言。
      `expected post-pagination activeTurn skip log, got: ${JSON.stringify(captureRace.logs.info)}`,
    );
  });

  // 用例 ⑦：尾页仅含 [plugin/p] 且前页返回更新的真实回合 t2（t2 !== t）时，必须正确跳过为过期回合且日志含 lastTurnId=t2 及累计页数/条数；影响范围：跨页过期回合防抖回归。
  it("Case 7: skips stale turn across pages and logs newer lastTurnId with scanned page/entry counts", async () => {
    // 创建独立临时状态存储；业务背景：测试隔离；影响范围：用例 ⑦。
    const store = await makeTempStore();
    // 捕获日志以核验 lastTurnId 与累计扫描页数/条数；业务背景：用例 ⑦；影响范围：用例 ⑦。
    const capture = makeLogCapture();
    // 构造 320K 主控会话；业务背景：确保跳过来自跨页 stale turn 判定而非阈值不足；影响范围：用例 ⑦。
    const staleCrossState = makeTailTestMainAgent("main-cross-page-stale", 320_000);
    // 构造前页中的更新真实回合 t2（晚于迟到事件 t1）；业务背景：模拟前页已是更新真实回合；影响范围：用例 ⑦。
    const newerRealEntries: TimelineEntryLike[] = [
      // 更新真实回合用户消息；业务背景：t2 !== t1；影响范围：用例 ⑦。
      makeTurnEntry(30, "t-newer-2", { type: "user_message", text: "继续下一步" }),
      // 更新真实回合助手回复；业务背景：成为扫描命中的第一个真实回合；影响范围：用例 ⑦。
      makeTurnEntry(31, "t-newer-2", { type: "assistant_message", text: "正在执行下一步" }),
    ];
    // 构造尾页纯插件卡；业务背景：迫使引擎向前翻页；影响范围：用例 ⑦。
    const tailPluginEntries: TimelineEntryLike[] = [
      {
        // 尾部插件序号；业务背景：用例 ⑦；影响范围：用例 ⑦。
        seqStart: 32,
        // 独立插件 turnId；业务背景：触发单独尾页；影响范围：用例 ⑦。
        turnId: "p-tail-stale",
        // 时间戳；业务背景：满足协议结构；影响范围：用例 ⑦。
        timestamp: "2026-12-01T10:10:00.000Z",
        // 插件卡内容；业务背景：不含真实对话回合；影响范围：用例 ⑦。
        item: { type: "plugin", pluginId: "session-dock", id: "dock-stale", kind: "session-dock.status", version: 1, data: {} },
      },
    ];
    // 记录分页调用次数以确认命中首个真实回合页即刻停止不再继续向前扫；业务背景：验证短路停机语义；影响范围：用例 ⑦。
    let wholeTurnCalls = 0;
    // 写入时间线；业务背景：用例 ⑦；影响范围：用例 ⑦。
    staleCrossState.timeline = [...newerRealEntries, ...tailPluginEntries];
    // 构造 mock Paseo；业务背景：用例 ⑦；影响范围：用例 ⑦。
    const { paseo, creations } = createMockPaseo({
      // 注册会话；业务背景：用例 ⑦；影响范围：用例 ⑦。
      agents: { "main-cross-page-stale": staleCrossState },
      // 模拟尾页插件卡 + 前页更新真实回合（且即使标 hasOlder=true 也不得继续翻第三页）；业务背景：验证遇到首个真实回合立刻停止并比对；影响范围：用例 ⑦。
      onRefetch: (_id, req, defaultRefetch) => {
        // 拦截 wholeTurns 分页请求；业务背景：用例 ⑦；影响范围：用例 ⑦。
        if (req?.wholeTurns) {
          // 累加分页调用次数；业务背景：断言仅调用 2 次；影响范围：用例 ⑦。
          wholeTurnCalls += 1;
          // 第 1 页返回纯插件尾页；业务背景：用例 ⑦；影响范围：用例 ⑦。
          if (req.direction === "tail") {
            // 指向 seq 32 供 before 翻页；业务背景：用例 ⑦；影响范围：用例 ⑦。
            return { epoch: "epoch-1", hasOlder: true, startCursor: { epoch: "epoch-1", seq: 32 }, entries: tailPluginEntries };
          }
          // 第 2 页返回更新的真实回合 t-newer-2 且故意置 hasOlder=true 验证引擎立即停止不再翻第 3 页；业务背景：防止跨过更新回合误匹配更旧的目标回合；影响范围：用例 ⑦。
          if (req.direction === "before" && req.cursor?.seq === 32) {
            // 返回更新真实回合页；业务背景：用例 ⑦；影响范围：用例 ⑦。
            return { epoch: "epoch-1", hasOlder: true, startCursor: { epoch: "epoch-1", seq: 30 }, entries: newerRealEntries };
          }
        }
        // 其他查询回退默认实现；业务背景：用例 ⑦；影响范围：用例 ⑦。
        return defaultRefetch();
      },
    });
    // 以较旧的回合 t-old-1 触发回调；业务背景：验证识别到 t-newer-2 后跳过；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入测试依赖；业务背景：用例 ⑦；影响范围：handleAgentTurnAfter。
      { store, getSettings: () => DEFAULT_SETTINGS, logger: capture.logger },
      // 派发过期回合事件 t-old-1；业务背景：用例 ⑦；影响范围：handleAgentTurnAfter。
      makeHookEvent(staleCrossState.snapshot, "t-old-1"),
      // 传入 mock Paseo；业务背景：用例 ⑦；影响范围：handleAgentTurnAfter。
      paseo,
    );
    // 断言仅调用 2 次 wholeTurns 分页，遇到首个真实回合立即停止；业务背景：严禁继续向前穿透；影响范围：用例 ⑦ 断言。
    assert.equal(wholeTurnCalls, 2);
    // 断言未触发 Handoff；业务背景：过期回合必须跳过；影响范围：用例 ⑦ 断言。
    assert.equal(creations.length, 0);
    // 断言未向旧会话发送消息；业务背景：确认完全跳过；影响范围：用例 ⑦ 断言。
    assert.equal(staleCrossState.sentMessages.length, 0);
    // 核心断言：跳过日志包含 agent.id、turnId、lastTurnId=t-newer-2、累计条数 entries=3 与累计页数 pages=2；业务背景：跨页跳过日志诊断契约；影响范围：用例 ⑦ 断言。
    assert.ok(
      // 遍历捕获的 info 日志确认存在符合跨页过期回合格式的跳过日志；业务背景：验证跨页防抖跳过可观测；影响范围：用例 ⑦ 断言。
      capture.logs.info.some(
        // 逐项核验跨页过期回合跳过日志中的关键脱敏诊断字段；业务背景：用例 ⑦ 断言；影响范围：用例 ⑦ 断言。
        (line) =>
          // 核验日志包含当前会话 ID（main-cross-page-stale），便于按会话检索；业务背景：跨页跳过日志归属标识；影响范围：用例 ⑦ 断言。
          line.includes("main-cross-page-stale") &&
          // 核验日志包含被跳过的迟到回合 ID（t-old-1）；业务背景：定位触发事件的过期回合；影响范围：用例 ⑦ 断言。
          line.includes("t-old-1") &&
          // 核验日志包含跨页定位到的最新真实回合 ID（t-newer-2）；业务背景：确认短路停机并识别到更新回合；影响范围：用例 ⑦ 断言。
          line.includes("t-newer-2") &&
          // 核验日志记录累计扫描条目数为 3（尾页 1 条插件卡 + 前页 2 条真实回合）；业务背景：验证跨页扫描条目统计准确；影响范围：用例 ⑦ 断言。
          line.includes("entries=3") &&
          // 核验日志记录累计扫描页数为 2（首次 tail + 一次 before）；业务背景：验证遇到首个真实回合即停止翻页；影响范围：用例 ⑦ 断言。
          line.includes("pages=2"),
      ),
      // 断言失败时输出完整 info 日志以便核对缺失的诊断字段；业务背景：提升单测失败排障效率；影响范围：用例 ⑦ 断言。
      `expected cross-page stale turn skip log with lastTurnId=t-newer-2, entries=3, pages=2, got: ${JSON.stringify(capture.logs.info)}`,
    );
  });

  // 用例 ⑧：连续多页仅含插件卡或游标异常（重复游标/缺少游标/staleCursor）时安全停机跳过不死循环且输出跳过日志；影响范围：跨页翻页安全上限与防死循环保护。
  it("Case 8: stops safely without infinite loop on plugin-only page cap or abnormal cursor and logs skip info", async () => {
    // 子场景 8a：连续超过上限（如 15 页）均只返回纯插件卡且 hasOlder=true + 递减 startCursor -> 达到 10 页上限安全停机；业务背景：防极端纯插件历史导致无限 RPC；影响范围：用例 ⑧a。
    const storeCap = await makeTempStore();
    // 捕获日志；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
    const captureCap = makeLogCapture();
    // 构造 320K 主控会话；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
    const capState = makeTailTestMainAgent("main-plugin-cap", 320_000);
    // 统计实际发起的 wholeTurns 分页次数；业务背景：验证受 MAX_TAIL_TURN_SCAN_PAGES=10 约束；影响范围：用例 ⑧a。
    let capCalls = 0;
    // 构造持续返回不同递减游标纯插件页的 mock Paseo；业务背景：模拟超过上限的连续纯插件页；影响范围：用例 ⑧a。
    const mockCap = createMockPaseo({
      // 注册会话；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
      agents: { "main-plugin-cap": capState },
      // 每次 wholeTurns 查询均返回单条纯插件卡并递减 startCursor.seq；业务背景：压测最大页数上限保护；影响范围：用例 ⑧a。
      onRefetch: (_id, req, defaultRefetch) => {
        // 仅拦截 wholeTurns 请求；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
        if (req?.wholeTurns) {
          // 递增调用计数；业务背景：断言停机页数；影响范围：用例 ⑧a。
          capCalls += 1;
          // 递减生成不重复的 seq，确保只有页数上限能终止扫描；业务背景：精准验证页数上限；影响范围：用例 ⑧a。
          const seq = 100 - capCalls;
          // 返回纯插件页并持续声明有更早页；业务背景：测试上限熔断；影响范围：用例 ⑧a。
          return {
            // 固定 epoch；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
            epoch: "epoch-1",
            // 始终声明还有更早页；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
            hasOlder: true,
            // 递减游标；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
            startCursor: { epoch: "epoch-1", seq },
            // 单条纯插件条目；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
            entries: [
              {
                // 当前页序号；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
                seqStart: seq,
                // 独立插件 turnId；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
                turnId: `p-cap-${capCalls}`,
                // 时间戳；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
                timestamp: "2026-12-01T10:15:00.000Z",
                // 插件卡片；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
                item: { type: "plugin", pluginId: "session-dock", id: `dock-cap-${capCalls}`, kind: "session-dock.status", version: 1, data: {} },
              },
            ],
          };
        }
        // 其他请求回退默认实现；业务背景：用例 ⑧a；影响范围：用例 ⑧a。
        return defaultRefetch();
      },
    });
    // 执行回调；业务背景：用例 ⑧a；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入测试依赖；业务背景：用例 ⑧a；影响范围：handleAgentTurnAfter。
      { store: storeCap, getSettings: () => DEFAULT_SETTINGS, logger: captureCap.logger },
      // 派发目标回合事件；业务背景：用例 ⑧a；影响范围：handleAgentTurnAfter。
      makeHookEvent(capState.snapshot, "t-cap-target"),
      // 传入 mock Paseo；业务背景：用例 ⑧a；影响范围：handleAgentTurnAfter。
      mockCap.paseo,
    );
    // 断言恰好在 10 页安全上限处停机不死循环；业务背景：防止无限翻页；影响范围：用例 ⑧a 断言。
    assert.equal(capCalls, 10);
    // 断言未触发 Handoff；业务背景：未找到真实回合必须跳过；影响范围：用例 ⑧a 断言。
    assert.equal(mockCap.creations.length, 0);
    // 断言跳过日志记录 lastTurnId=none 以及累计 10 页 10 条；业务背景：可观测跳过诊断；影响范围：用例 ⑧a 断言。
    assert.ok(
      // 遍历捕获的 info 日志确认页数上限熔断后输出了跳过诊断记录；业务背景：验证上限停机可观测；影响范围：用例 ⑧a 断言。
      captureCap.logs.info.some(
        // 逐项核验页数上限熔断跳过日志的脱敏诊断字段；业务背景：用例 ⑧a 断言；影响范围：用例 ⑧a 断言。
        (line) =>
          // 核验日志包含当前会话 ID（main-plugin-cap）；业务背景：定位触发页数上限保护的会话；影响范围：用例 ⑧a 断言。
          line.includes("main-plugin-cap") &&
          // 核验日志包含被跳过的目标回合 ID（t-cap-target）；业务背景：追踪未命中真实回合的原始事件；影响范围：用例 ⑧a 断言。
          line.includes("t-cap-target") &&
          // 核验日志中最新有效回合标记为 none，确认 10 页内未找到真实回合；业务背景：区分未找到真实回合与过期回合跳过；影响范围：用例 ⑧a 断言。
          line.includes("none") &&
          // 核验日志记录累计扫描条目数为 10（每页 1 条纯插件卡共 10 页）；业务背景：验证跨页条目累计统计准确；影响范围：用例 ⑧a 断言。
          line.includes("entries=10") &&
          // 核验日志记录累计扫描页数为 10（命中 MAX_TAIL_TURN_SCAN_PAGES 上限）；业务背景：验证翻页上限熔断生效；影响范围：用例 ⑧a 断言。
          line.includes("pages=10"),
      ),
      // 断言失败时输出完整 info 日志以便排查缺失的页数上限诊断字段；业务背景：提升单测失败排障效率；影响范围：用例 ⑧a 断言。
      `expected plugin cap skip log with none/entries=10/pages=10, got: ${JSON.stringify(captureCap.logs.info)}`,
    );

    // 子场景 8b：游标异常（重复返回同一 startCursor）时在重复处立刻安全停机不死循环；业务背景：防御异常服务端游标原地打转；影响范围：用例 ⑧b。
    const storeLoop = await makeTempStore();
    // 捕获日志；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
    const captureLoop = makeLogCapture();
    // 构造 320K 主控会话；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
    const loopState = makeTailTestMainAgent("main-cursor-loop", 320_000);
    // 统计分页请求次数；业务背景：验证重复游标不会打满 10 页；影响范围：用例 ⑧b。
    let loopCalls = 0;
    // 构造始终返回相同 startCursor 的异常 mock Paseo；业务背景：模拟游标卡死异常；影响范围：用例 ⑧b。
    const mockLoop = createMockPaseo({
      // 注册会话；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
      agents: { "main-cursor-loop": loopState },
      // 每次均返回相同 startCursor={epoch:"epoch-1", seq:50} 的纯插件页；业务背景：验证重复游标停机保护；影响范围：用例 ⑧b。
      onRefetch: (_id, req, defaultRefetch) => {
        // 拦截 wholeTurns 请求；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
        if (req?.wholeTurns) {
          // 累加请求次数；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
          loopCalls += 1;
          // 返回重复游标与纯插件条目；业务背景：触发游标重复检测；影响范围：用例 ⑧b。
          return {
            // 固定 epoch；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
            epoch: "epoch-1",
            // 错误地持续宣称还有更早页；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
            hasOlder: true,
            // 反复返回同一游标 seq=50；业务背景：测试游标去重熔断；影响范围：用例 ⑧b。
            startCursor: { epoch: "epoch-1", seq: 50 },
            // 纯插件条目；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
            entries: [
              {
                // 固定序号；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
                seqStart: 50,
                // 独立插件 turnId；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
                turnId: "p-stuck",
                // 时间戳；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
                timestamp: "2026-12-01T10:16:00.000Z",
                // 插件卡；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
                item: { type: "plugin", pluginId: "session-dock", id: "dock-stuck", kind: "session-dock.status", version: 1, data: {} },
              },
            ],
          };
        }
        // 其他请求回退默认实现；业务背景：用例 ⑧b；影响范围：用例 ⑧b。
        return defaultRefetch();
      },
    });
    // 执行回调；业务背景：用例 ⑧b；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      // 注入测试依赖；业务背景：用例 ⑧b；影响范围：handleAgentTurnAfter。
      { store: storeLoop, getSettings: () => DEFAULT_SETTINGS, logger: captureLoop.logger },
      // 派发目标回合事件；业务背景：用例 ⑧b；影响范围：handleAgentTurnAfter。
      makeHookEvent(loopState.snapshot, "t-loop-target"),
      // 传入 mock Paseo；业务背景：用例 ⑧b；影响范围：handleAgentTurnAfter。
      mockLoop.paseo,
    );
    // 断言仅请求 2 页（第 1 页 tail 得 cursor=50，第 2 页 before(50) 再返回 cursor=50 即被去重拦截停机）；业务背景：确认游标重复立即熔断；影响范围：用例 ⑧b 断言。
    assert.equal(loopCalls, 2);
    // 断言未触发 Handoff；业务背景：游标异常安全跳过；影响范围：用例 ⑧b 断言。
    assert.equal(mockLoop.creations.length, 0);
    // 断言输出含 agent.id、turnId、none、entries=2、pages=2 的跳过日志；业务背景：诊断游标异常停机；影响范围：用例 ⑧b 断言。
    assert.ok(
      // 遍历捕获的 info 日志确认重复游标熔断后输出了跳过诊断记录；业务背景：验证游标防死循环停机可观测；影响范围：用例 ⑧b 断言。
      captureLoop.logs.info.some(
        // 逐项核验重复游标熔断跳过日志的脱敏诊断字段；业务背景：用例 ⑧b 断言；影响范围：用例 ⑧b 断言。
        (line) =>
          // 核验日志包含当前会话 ID（main-cursor-loop）；业务背景：定位触发游标去重熔断的会话；影响范围：用例 ⑧b 断言。
          line.includes("main-cursor-loop") &&
          // 核验日志包含被跳过的目标回合 ID（t-loop-target）；业务背景：追踪被游标异常中断的回合事件；影响范围：用例 ⑧b 断言。
          line.includes("t-loop-target") &&
          // 核验日志中最新有效回合标记为 none，确认未命中任何真实非插件回合；业务背景：表明因游标异常安全跳过；影响范围：用例 ⑧b 断言。
          line.includes("none") &&
          // 核验日志记录累计扫描条目数为 2（tail 与重复 before 各 1 条纯插件卡）；业务背景：验证重复游标触发前扫描条目统计准确；影响范围：用例 ⑧b 断言。
          line.includes("entries=2") &&
          // 核验日志记录累计扫描页数为 2（第 2 页复现游标即熔断，未打满 10 页）；业务背景：验证游标去重防死循环保护立即生效；影响范围：用例 ⑧b 断言。
          line.includes("pages=2"),
      ),
      // 断言失败时输出完整 info 日志以便排查缺失的游标异常诊断字段；业务背景：提升单测失败排障效率；影响范围：用例 ⑧b 断言。
      `expected duplicate-cursor skip log with none/entries=2/pages=2, got: ${JSON.stringify(captureLoop.logs.info)}`,
    );
  });
});

// 新增 Batch 2b 三项改造全面单元测试：默认阈值对齐、连续接力阶梯降档、盘中防穿仓订阅与 failed/canceled 承接、子 Agent 末轮完结跳过与 6.5s 归档竞态拦截；影响范围：Batch 2b 验收。
describe("Batch 2b: defaults, hop thinking step-down, mid-turn protection, and subagent early-kill prevention", () => {
  it("aligns DEFAULT_SETTINGS to 250k/300k (main) and 200k/250k (sub)", () => {
    // 校验主 Agent 默认 Handoff/Compact 阈值已对齐 250k/300k；影响范围：shared/settings 默认值。
    assert.equal(DEFAULT_SETTINGS.mainHandoffTokens, 250_000);
    assert.equal(DEFAULT_SETTINGS.mainCompactTokens, 300_000);
    // 校验子 Agent 默认 Handoff/Compact 阈值已对齐 200k/250k；影响范围：shared/settings 默认值。
    assert.equal(DEFAULT_SETTINGS.subHandoffTokens, 200_000);
    assert.equal(DEFAULT_SETTINGS.subCompactTokens, 250_000);
  });

  it("preserves main-session thinkingOptionId across multi-hop handoffs while keeping subagent step-down (xhigh -> high -> medium) with capability guard & explicit priority", async () => {
    const store = await makeTempStore();
    // 1) 主会话多跳（hop 1 / hop 2 / hop 3）：持续累计 context-handoff.hop，但全程保留原思考强度不自动降档；影响范围：主会话继承不变量。
    const mainHop0Snap: AgentSnapshotLike = {
      id: "main-hop0",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-hop",
      title: "核心架构重构",
      currentModeId: "full-access",
      thinkingOptionId: "xhigh",
      labels: {},
      lastUsage: { contextWindowUsedTokens: 255_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const mainHop1Snap: AgentSnapshotLike = {
      ...mainHop0Snap,
      id: "main-hop1",
      title: "[Handoff] 核心架构重构",
      labels: { "context-handoff.hop": "1", "context-handoff.from-agent": "main-hop0" },
      thinkingOptionId: "xhigh",
    };
    const mainHop2Snap: AgentSnapshotLike = {
      ...mainHop0Snap,
      id: "main-hop2",
      title: "[Handoff] 核心架构重构",
      labels: { "context-handoff.hop": "2", "context-handoff.from-agent": "main-hop1" },
      thinkingOptionId: "high",
    };

    // 2) 子 Agent 多跳（role=subagent）：首跳保留 xhigh，第 2 跳 xhigh -> high，第 3 跳 high -> medium；影响范围：子 Agent 阶梯降档。
    const subHop0Snap: AgentSnapshotLike = {
      ...mainHop0Snap,
      id: "sub-hop0",
      title: "[qa] 独立回归验证",
      labels: { "paseo.session-role": "subagent" },
      thinkingOptionId: "xhigh",
    };
    const subHop1Snap: AgentSnapshotLike = {
      ...subHop0Snap,
      id: "sub-hop1",
      title: "[Handoff] [qa] 独立回归验证",
      labels: { "paseo.session-role": "subagent", "context-handoff.hop": "1", "context-handoff.from-agent": "sub-hop0" },
      thinkingOptionId: "xhigh",
    };
    const subHop2Snap: AgentSnapshotLike = {
      ...subHop0Snap,
      id: "sub-hop2",
      title: "[Handoff] [qa] 独立回归验证",
      labels: { "paseo.session-role": "subagent", "context-handoff.hop": "2", "context-handoff.from-agent": "sub-hop1" },
      thinkingOptionId: "high",
    };
    // 3) 子 Agent 第 3 跳但目标模型仅支持 ["high", "xhigh"]（不支持 medium，如 codex/gpt-6.2-sol）：必须安全保留受支持的 high 而绝不传 unsupported medium；影响范围：模型能力校验。
    const unsupportedMediumSubSnap: AgentSnapshotLike = {
      id: "sub-hop2-codex",
      provider: "codex",
      model: "gpt-6.2-sol",
      cwd: "/repo/app",
      workspaceId: "ws-hop",
      title: "[Handoff] [cr] Codex 深度评审",
      currentModeId: "auto-review",
      thinkingOptionId: "high",
      labels: { "paseo.session-role": "subagent", "context-handoff.hop": "2", "context-handoff.from-agent": "prev-codex" },
      lastUsage: { contextWindowUsedTokens: 255_000 },
      archivedAt: null,
      activeTurn: null,
    };
    // 4) 子 Agent 显式配置 subHandoffThinkingOptionId="xhigh" 时保持最高优先级，不被连续降档覆盖；影响范围：显式覆盖优先级。
    const explicitSubSnap: AgentSnapshotLike = {
      ...subHop1Snap,
      id: "sub-hop1-explicit",
    };

    const { paseo, creations } = createMockPaseo({
      agents: {
        "main-hop0": { snapshot: mainHop0Snap, timeline: [makeTurnEntry(1, "tm0", { type: "user_message", text: "go" })], commands: [], sentMessages: [], appendedItems: [], archived: false },
        "main-hop1": { snapshot: mainHop1Snap, timeline: [makeTurnEntry(1, "tm1", { type: "user_message", text: "go" })], commands: [], sentMessages: [], appendedItems: [], archived: false },
        "main-hop2": { snapshot: mainHop2Snap, timeline: [makeTurnEntry(1, "tm2", { type: "user_message", text: "go" })], commands: [], sentMessages: [], appendedItems: [], archived: false },
        "sub-hop0": { snapshot: subHop0Snap, timeline: [makeTurnEntry(1, "ts0", { type: "user_message", text: "go" })], commands: [], sentMessages: [], appendedItems: [], archived: false },
        "sub-hop1": { snapshot: subHop1Snap, timeline: [makeTurnEntry(1, "ts1", { type: "user_message", text: "go" })], commands: [], sentMessages: [], appendedItems: [], archived: false },
        "sub-hop2": { snapshot: subHop2Snap, timeline: [makeTurnEntry(1, "ts2", { type: "user_message", text: "go" })], commands: [], sentMessages: [], appendedItems: [], archived: false },
        "sub-hop2-codex": { snapshot: unsupportedMediumSubSnap, timeline: [makeTurnEntry(1, "tsc2", { type: "user_message", text: "go" })], commands: [], sentMessages: [], appendedItems: [], archived: false },
        "sub-hop1-explicit": { snapshot: explicitSubSnap, timeline: [makeTurnEntry(1, "tse1", { type: "user_message", text: "go" })], commands: [], sentMessages: [], appendedItems: [], archived: false },
      },
      providerModels: {
        antigravity: [
          { id: "gemini-4-neon", thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }] },
        ],
        codex: [
          { id: "gpt-6.2-sol", thinkingOptions: [{ id: "high" }, { id: "xhigh" }] },
        ],
      },
    });

    await handleAgentTurnAfter({ store, getSettings: () => DEFAULT_SETTINGS }, makeHookEvent(mainHop0Snap, "tm0"), paseo);
    await handleAgentTurnAfter({ store, getSettings: () => DEFAULT_SETTINGS }, makeHookEvent(mainHop1Snap, "tm1"), paseo);
    await handleAgentTurnAfter({ store, getSettings: () => DEFAULT_SETTINGS }, makeHookEvent(mainHop2Snap, "tm2"), paseo);
    await handleAgentTurnAfter({ store, getSettings: () => DEFAULT_SETTINGS }, makeHookEvent(subHop0Snap, "ts0"), paseo);
    await handleAgentTurnAfter({ store, getSettings: () => DEFAULT_SETTINGS }, makeHookEvent(subHop1Snap, "ts1"), paseo);
    await handleAgentTurnAfter({ store, getSettings: () => DEFAULT_SETTINGS }, makeHookEvent(subHop2Snap, "ts2"), paseo);
    await handleAgentTurnAfter({ store, getSettings: () => DEFAULT_SETTINGS }, makeHookEvent(unsupportedMediumSubSnap, "tsc2"), paseo);
    await handleAgentTurnAfter(
      {
        store,
        getSettings: () => ({ ...DEFAULT_SETTINGS, subHandoffThinkingOptionId: "xhigh" }),
      },
      makeHookEvent(explicitSubSnap, "tse1"),
      paseo,
    );

    assert.equal(creations.length, 8);
    // 主会话 3 跳全程保持继承思考强度，不被自动降档
    assert.equal(creations[0]!.labels?.["context-handoff.hop"], "1");
    assert.equal(creations[0]!.config.thinkingOptionId, "xhigh");
    assert.equal(creations[1]!.labels?.["context-handoff.hop"], "2");
    assert.equal(creations[1]!.config.thinkingOptionId, "xhigh");
    assert.equal(creations[2]!.labels?.["context-handoff.hop"], "3");
    assert.equal(creations[2]!.config.thinkingOptionId, "high");
    // 子 Agent 保持既有阶梯降档、能力校验与显式覆盖优先级
    assert.equal(creations[3]!.labels?.["context-handoff.hop"], "1");
    assert.equal(creations[3]!.config.thinkingOptionId, "xhigh");
    assert.equal(creations[4]!.labels?.["context-handoff.hop"], "2");
    assert.equal(creations[4]!.config.thinkingOptionId, "high");
    assert.equal(creations[5]!.labels?.["context-handoff.hop"], "3");
    assert.equal(creations[5]!.config.thinkingOptionId, "medium");
    assert.equal(creations[6]!.labels?.["context-handoff.hop"], "3");
    assert.equal(creations[6]!.config.thinkingOptionId, "high");
    assert.equal(creations[7]!.config.thinkingOptionId, "xhigh");
  });

  it("handles mid-turn overflow subscription with dedup, fail-open, and failed/canceled turn handoff recovery", async () => {
    const engineMod = await import("../server/handoff-engine");
    const store = await makeTempStore();
    const tracker = new engineMod.MidTurnHandoffTracker();

    // 1) 运行态不提供 agents.subscribe 时必须安全降级 fail-open；影响范围：startMidTurnProtection 兼容性。
    const { paseo: noSubPaseo } = createMockPaseo();
    const noSubCleanup = engineMod.startMidTurnProtection({ store, getSettings: () => DEFAULT_SETTINGS, midTurnTracker: tracker }, noSubPaseo);
    assert.equal(typeof noSubCleanup, "function");
    noSubCleanup();

    // 2) 订阅实时 agent_update：达到 1.1x (200k*1.1=220k) 时发出单次 interrupt，同 turn 及后续短 turn 严格去重防循环中断；影响范围：盘中防穿仓。
    const subSnap: AgentSnapshotLike = {
      id: "sub-midturn",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/repo/app",
      workspaceId: "ws-mid",
      title: "[rd] 长工具调用",
      currentModeId: "full-access",
      labels: { "paseo.session-role": "subagent", "paseo.parent-agent-id": "parent-mid" },
      lastUsage: { contextWindowUsedTokens: 225_000 },
      archivedAt: null,
      activeTurn: { turnId: "t-mid-1", startedAt: "2026-12-02T10:00:00.000Z" },
    };
    const parentSnap: AgentSnapshotLike = {
      id: "parent-mid",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-mid",
      title: "[led] 主控",
      currentModeId: "full-access",
      archivedAt: null,
      activeTurn: null,
    };
    const subState: MockAgentState = {
      snapshot: subSnap,
      timeline: [makeTurnEntry(1, "t-mid-1", { type: "user_message", text: "[rd] 排查并修复" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const parentState: MockAgentState = {
      snapshot: parentSnap,
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const listeners = new Set<(u: { kind: "upsert" | "remove"; agent?: AgentSnapshotLike; agentId?: string }) => void>();
    const { paseo, creations } = createMockPaseo({
      agents: { "sub-midturn": subState, "parent-mid": parentState },
    });
    // 扩展 mock Paseo 以支持 agents.subscribe 与 list({ subscribe: {} })；影响范围：盘中订阅单测。
    paseo.agents.subscribe = (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };
    let releasedList = false;
    paseo.agents.list = async () => ({
      subscription: {
        release: async () => {
          releasedList = true;
        },
      },
    });
    const canceledIds: string[] = [];
    const deps = {
      store,
      getSettings: () => DEFAULT_SETTINGS,
      midTurnTracker: tracker,
      cancelAgent: async (agentId: string) => {
        canceledIds.push(agentId);
      },
    };
    const cleanup = engineMod.startMidTurnProtection(deps, paseo);

    // 连续推送 3 次（两次同 turnId，一次被中断后新 turnId），仅允许触发 1 次纯取消且绝不发送 USER_INPUT；影响范围：防循环中断与零 cr=0 断言。
    for (const listener of listeners) {
      await Promise.all([
        engineMod.handleAgentUpdateForMidTurn(deps, { kind: "upsert", agent: subSnap }, paseo, tracker),
        engineMod.handleAgentUpdateForMidTurn(deps, { kind: "upsert", agent: subSnap }, paseo, tracker),
      ]);
      await engineMod.handleAgentUpdateForMidTurn(
        deps,
        { kind: "upsert", agent: { ...subSnap, activeTurn: { turnId: "t-mid-2", startedAt: "2026-12-02T10:00:02.000Z" } } },
        paseo,
        tracker,
      );
      void listener;
    }
    assert.deepEqual(canceledIds, ["sub-midturn"]);
    assert.equal(subState.sentMessages.length, 0);
    assert.ok(tracker.getPending("sub-midturn"));

    // 2b) 默认无 deps.cancelAgent 与 session.cancel 时回退 paseo agent stop CLI（带 --home 并剥离 PASEO_HOST），且允许 pending.turnId=null 在 canceled 后承接；影响范围：真实宿主纯取消与过期门控。
    const cliTracker = new engineMod.MidTurnHandoffTracker();
    const cliCalls: Array<{ file: string; args: string[]; hostVar?: string }> = [];
    const cliSnap: AgentSnapshotLike = {
      ...subSnap,
      id: "sub-cli-stop",
      activeTurn: { startedAt: "2026-12-02T10:05:00.000Z" },
    };
    const cliState: MockAgentState = {
      snapshot: cliSnap,
      timeline: [makeTurnEntry(1, "t-prev", { type: "user_message", text: "prev" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const { paseo: cliPaseo, creations: cliCreations } = createMockPaseo({
      agents: { "sub-cli-stop": cliState, "parent-mid": parentState },
    });
    const cliDeps = {
      store,
      getSettings: () => DEFAULT_SETTINGS,
      midTurnTracker: cliTracker,
      thresholdEnvFile: null,
      env: { PASEO_CLI: "/opt/paseo/bin/paseo", PASEO_HOME: "/tmp/paseo-home", PASEO_HOST: "remote:6767" },
      execFile: async (file: string, args: string[], execOpts: { env?: NodeJS.ProcessEnv }) => {
        cliCalls.push({ file, args, hostVar: execOpts.env?.PASEO_HOST });
        return { stdout: "", stderr: "" };
      },
    };
    const cliTriggered = await engineMod.handleAgentUpdateForMidTurn(cliDeps, { kind: "upsert", agent: cliSnap }, cliPaseo, cliTracker);
    assert.equal(cliTriggered, true);
    assert.equal(cliCalls.length, 1);
    assert.equal(cliCalls[0]!.file, "/opt/paseo/bin/paseo");
    assert.deepEqual(cliCalls[0]!.args, ["--home", "/tmp/paseo-home", "agent", "stop", "sub-cli-stop"]);
    assert.equal(cliCalls[0]!.hostVar, undefined);
    assert.equal(cliState.sentMessages.length, 0);
    assert.equal(cliTracker.getPending("sub-cli-stop")?.turnId, null);
    cliState.snapshot = { ...cliSnap, activeTurn: null, lastUsage: { contextWindowUsedTokens: 225_000 } };
    await handleAgentTurnAfter(
      cliDeps,
      {
        agent: {
          id: cliSnap.id,
          workspaceId: cliSnap.workspaceId ?? null,
          parentAgentId: "parent-mid",
          provider: cliSnap.provider,
          cwd: cliSnap.cwd,
          title: cliSnap.title,
          background: false,
          metadata: {},
          labels: cliSnap.labels,
        },
        turnId: "t-new-canceled",
        outcome: { kind: "canceled", reason: "interrupted" },
      },
      cliPaseo,
    );
    assert.equal(cliCreations.length, 1);
    assert.equal(cliTracker.getPending("sub-cli-stop"), null);

    // 3) 随后回合以 canceled（且即便 turnId=null 依靠 pendingMidTurn 兜底）结束，handleAgentTurnAfter 必须承接并正常建后继；影响范围：1206 缺口修复。
    subState.snapshot = { ...subSnap, activeTurn: null, lastUsage: { contextWindowUsedTokens: 225_000 } };
    await handleAgentTurnAfter(
      deps,
      {
        agent: {
          id: subSnap.id,
          workspaceId: subSnap.workspaceId ?? null,
          parentAgentId: "parent-mid",
          provider: subSnap.provider,
          cwd: subSnap.cwd,
          title: subSnap.title,
          background: false,
          metadata: {},
          labels: subSnap.labels,
        },
        turnId: null,
        outcome: { kind: "canceled", reason: "mid-turn handoff" },
      },
      paseo,
    );
    assert.equal(creations.length, 1);
    assert.equal(tracker.getPending("sub-midturn"), null);

    // 4) PreToolUse 硬阻断 failed 且低于阈值时不得触发接力，高阈值 failed 正常触发；影响范围：failed 正反例。
    const lowFailSnap: AgentSnapshotLike = {
      id: "main-fail-low",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-mid",
      title: "普通失败",
      currentModeId: "full-access",
      lastUsage: { contextWindowUsedTokens: 120_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const highFailSnap: AgentSnapshotLike = {
      ...lowFailSnap,
      id: "main-fail-high",
      title: "PreToolUse 硬阻断逼停",
      lastUsage: { contextWindowUsedTokens: 260_000 },
    };
    const { paseo: failPaseo, creations: failCreations } = createMockPaseo({
      agents: {
        "main-fail-low": { snapshot: lowFailSnap, timeline: [makeTurnEntry(1, "tf-low", { type: "user_message", text: "run" })], commands: [], sentMessages: [], appendedItems: [], archived: false },
        "main-fail-high": { snapshot: highFailSnap, timeline: [makeTurnEntry(1, "tf-high", { type: "user_message", text: "run" })], commands: [], sentMessages: [], appendedItems: [], archived: false },
      },
    });
    await handleAgentTurnAfter(
      deps,
      { ...makeHookEvent(lowFailSnap, "tf-low"), outcome: { kind: "failed", error: { message: "tool blocked" } } },
      failPaseo,
    );
    await handleAgentTurnAfter(
      deps,
      { ...makeHookEvent(highFailSnap, "tf-high"), outcome: { kind: "failed", error: { message: "PreToolUse hard stop" } } },
      failPaseo,
    );
    assert.equal(failCreations.length, 1);
    assert.equal(failCreations[0]!.title, "[Handoff] PreToolUse 硬阻断逼停");
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(releasedList, true);
  });

  it("skips handoff when subagent final delivery is completed, and aborts/cleans up on 6.5s archive race", async () => {
    const store = await makeTempStore();
    const parentSnap: AgentSnapshotLike = {
      id: "parent-done",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-done",
      title: "[led] 主控",
      currentModeId: "full-access",
      archivedAt: null,
      activeTurn: null,
    };
    // 正例：子 Agent 末轮明确交付完结且无未完信号，高上下文也不应再建早夭后继；影响范围：末轮完结门控。
    const finishedSubSnap: AgentSnapshotLike = {
      id: "sub-finished",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/repo/app",
      workspaceId: "ws-done",
      title: "[rd] Ticket 02 B7 终审收口",
      currentModeId: "full-access",
      labels: { "paseo.parent-agent-id": "parent-done", "paseo.session-role": "subagent" },
      lastUsage: { contextWindowUsedTokens: 286_169 },
      archivedAt: null,
      activeTurn: null,
    };
    // 反例：即使说完成了部分修复，但含“未完待续”/“交接快照”信号时仍必须放行接力；影响范围：负向安全门控。
    const unfinishedSubSnap: AgentSnapshotLike = {
      ...finishedSubSnap,
      id: "sub-unfinished",
    };
    // 竞态用例：createAgent 期间父会话被归档（模拟 6.5s 异步窗口），建后继后二次 refresh() 必须立刻归档清理孤儿且不投递首条 Prompt；影响范围：6.5s 异步窗口竞态拦截。
    const raceSubSnap: AgentSnapshotLike = {
      ...finishedSubSnap,
      id: "sub-race",
    };

    const { paseo, creations, agents } = createMockPaseo({
      agents: {
        "parent-done": { snapshot: parentSnap, timeline: [], commands: [], sentMessages: [], appendedItems: [], archived: false },
        "sub-finished": {
          snapshot: finishedSubSnap,
          timeline: [
            makeTurnEntry(1, "t-fin", { type: "user_message", text: "[rd] 完成 Ticket 02 修复" }),
            makeTurnEntry(2, "t-fin", { type: "assistant_message", text: "已完成 Ticket 02 B7 终审收口全部修复，全部单测通过，已完成本地中文提交。" }),
          ],
          commands: [{ name: "compact", kind: "command" }],
          sentMessages: [],
          appendedItems: [],
          archived: false,
        },
        "sub-unfinished": {
          snapshot: unfinishedSubSnap,
          timeline: [
            makeTurnEntry(1, "t-unfin", { type: "user_message", text: "[rd] 继续排查" }),
            makeTurnEntry(2, "t-unfin", { type: "assistant_message", text: "已完成全部前置调研并写入交接快照，未完待续请接力。" }),
          ],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
        },
        "sub-race": {
          snapshot: raceSubSnap,
          timeline: [
            makeTurnEntry(1, "t-race", { type: "user_message", text: "[rd] 继续处理" }),
            makeTurnEntry(2, "t-race", { type: "assistant_message", text: "已完成部分文件检查，仍在排查原因。" }),
          ],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
        },
      },
      onCreate: async (opts) => {
        // 仅当为 sub-race 创建后继时，模拟在 createAgent 6.5s 异步窗口内父会话被关闭/归档；影响范围：竞态复现。
        if (opts.idempotencyKey?.includes("sub-race")) {
          agents["parent-done"]!.archived = true;
          agents["parent-done"]!.snapshot = { ...parentSnap, archivedAt: "2026-12-02T10:05:00.000Z" };
          return { id: "orphan-race-1" };
        }
        return { id: `succ-${creations.length}` };
      },
    });

    const deps = { store, getSettings: () => DEFAULT_SETTINGS };
    await handleAgentTurnAfter(deps, makeHookEvent(finishedSubSnap, "t-fin", { parentAgentId: "parent-done" }), paseo);
    await handleAgentTurnAfter(deps, makeHookEvent(unfinishedSubSnap, "t-unfin", { parentAgentId: "parent-done" }), paseo);
    await handleAgentTurnAfter(deps, makeHookEvent(raceSubSnap, "t-race", { parentAgentId: "parent-done" }), paseo);

    // sub-finished 被跳过，仅创建了 sub-unfinished 和 sub-race（被拦截清理）共 2 次；影响范围：完结跳过断言。
    assert.equal(creations.length, 2);
    assert.equal(agents["sub-finished"]!.sentMessages.length, 0);
    // sub-unfinished 的后继正常收到首条交接 Prompt；影响范围：反例放行断言。
    assert.equal(agents["succ-1"]!.sentMessages.length, 1);
    // orphan-race-1 在 createAgent 后二次校验命中父会话归档，被立即归档且未投递首条 Prompt，state 也无 handoffDone 残留；影响范围：6.5s 竞态拦截断言。
    assert.equal(agents["orphan-race-1"]!.archived, true);
    assert.equal(agents["orphan-race-1"]!.sentMessages.length, 0);
    const raceState = await store.getAgentState("sub-race");
    assert.equal(raceState.handoffDone, false);
  });

  it("isSubagentFinalDeliveryCompleted matches 12:12 c0c4a8a4 Markdown-decorated WARN report & long-span report paths while gating incomplete todos/signals", () => {
    // 1) 正例：脱敏复现 12:12 QA 子会话 c0c4a8a4 末轮真实报告（含 **结论**：**`WARN`**、超过 40 字的「已完成…验收」与「所有…报告均落盘」）
    const c0c4a8a4Text = [
      "已完成 `melos-hub` 在真实 Chromium 移动视口（`390×844 @2x`, `isMobile: true`, `hasTouch: true`）下的只读全链路展示与交互验收，所有脚本、14 张 `@2x` 截图与报告均落盘在 `/tmp/opencode/melos-hub-mobile-qa/`。",
      "",
      "- **结论**：**`WARN`**",
    ].join("\n");
    const c0c4a8a4Entries: TimelineEntryLike[] = [
      makeTurnEntry(1, "t-qa-final", { type: "assistant_message", text: c0c4a8a4Text }),
    ];
    assert.equal(isSubagentFinalDeliveryCompleted(c0c4a8a4Entries, "t-qa-final"), true);
    // 确认剥离 Markdown 行内装饰仅作用于正则匹配副本，不改写原始时间线文本
    assert.equal((c0c4a8a4Entries[0]!.item as { text: string }).text, c0c4a8a4Text);

    // 2) 分项正向覆盖：裸结论 Markdown 装饰、总体结论、长句已完成验收、所有…报告均落盘、各类报告落盘
    const positiveSamples = [
      "- **结论**：**`WARN`**",
      "__总体结论__：`PASS`",
      "已完成 `melos-hub` 在真实 Chromium 移动视口（`390×844 @2x`, `isMobile: true`, `hasTouch: true`）下的只读全链路展示与交互验收。",
      "所有脚本、14 张 `@2x` 截图与报告均落盘在 `/tmp/opencode/qa/`。",
      "验收报告已落盘至 `/tmp/opencode/qa-report.md`。",
      "调研报告均已输出。",
      "最终结论：已完成",
      "已完成全部检查，结论：WARN。",
      "已完成全部检查，0 项失败、0 项阻塞、0 个检查未通过，结论：PASS。",
    ];
    for (const sample of positiveSamples) {
      assert.equal(
        isSubagentFinalDeliveryCompleted(
          [makeTurnEntry(1, "t-pos", { type: "assistant_message", text: sample })],
          "t-pos",
        ),
        true,
        `expected positive match for: ${sample}`,
      );
    }

    // 3) 负例放行：存在未完成/进行中 todo 时，即使文本包含 **结论**：**`WARN`** 与报告落盘也必须返回 false
    for (const todoItem of [
      { text: "完成回归验证", completed: false },
      { text: "完成回归验证", completed: false, status: "pending" as const },
      { text: "完成回归验证", completed: false, status: "in_progress" as const },
    ]) {
      assert.equal(
        isSubagentFinalDeliveryCompleted(
          [
            makeTurnEntry(1, "t-todo", { type: "todo", items: [todoItem] }),
            makeTurnEntry(2, "t-todo", { type: "assistant_message", text: c0c4a8a4Text }),
          ],
          "t-todo",
        ),
        false,
        `expected false when unfinished todo present: ${JSON.stringify(todoItem)}`,
      );
    }
    // 同时覆盖仅设置 status="pending" / "in_progress" 而未提供 completed 布尔值的非标准 todo 载荷
    for (const status of ["pending", "in_progress"] as const) {
      assert.equal(
        isSubagentFinalDeliveryCompleted(
          [
            {
              seqStart: 1,
              seqEnd: 1,
              turnId: "t-todo-status",
              timestamp: "2026-12-20T01:00:00.000Z",
              item: { type: "todo", items: [{ text: "待处理项", status }] } as unknown as TimelineEntryLike["item"],
            },
            makeTurnEntry(2, "t-todo-status", { type: "assistant_message", text: c0c4a8a4Text }),
          ],
          "t-todo-status",
        ),
        false,
        `expected false for status=${status}`,
      );
    }

    // 4) 负例放行：包含「待修复」「仍有失败」「未完待续」「被阻塞」「需要接力」「仍在排查」及 CR P1-2 阶段性/部分完成/失败待修探针一律返回 false
    const negativeSignals = [
      `${c0c4a8a4Text}\n- 剩余 2 项 P1 问题待修复`,
      `${c0c4a8a4Text}\n- 剩余问题 **待修复**`,
      `${c0c4a8a4Text}\n- 单测仍有失败，需继续排查`,
      `${c0c4a8a4Text}\n未完待续`,
      `${c0c4a8a4Text}\n当前环境被阻塞，需要接力继续处理`,
      "已完成部分文件检查，仍在排查原因。",
      // CR P1-2 4 个阶段性/部分完成/待确认/失败待修探针
      "已完成第一阶段验收，第二阶段还未开始。",
      "已完成部分验收，仍需人工确认。",
      "已完成第一阶段排查，后续阶段待安排。",
      "最终结论：WARN，但仍有一项失败待修。",
      "**最终结论**：**`WARN`**，但仍有 **1 项失败待修**。",
      "已完成全部检查，但有 1 个检查未通过。",
      "已完成全部检查，但 1 项阻塞。",
    ];
    for (const sample of negativeSignals) {
      assert.equal(
        isSubagentFinalDeliveryCompleted(
          [makeTurnEntry(1, "t-neg", { type: "assistant_message", text: sample })],
          "t-neg",
        ),
        false,
        `expected negative gate to return false for: ${sample}`,
      );
    }
  });
});
