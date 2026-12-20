// 引入严格断言库，校验同 agentId 原生切换 provider 的状态追踪与双保险守卫；业务背景：TDD RED 先行覆盖 Paseo 0.19.0-beta.1 兼容性隐患；影响范围：tests/native-switch-guards.test.ts。
import assert from "node:assert/strict";
// 引入异步文件系统接口，用于创建与清理隔离临时 state.json 存储目录；业务背景：单测隔离宿主 ~/.paseo；影响范围：tests/native-switch-guards.test.ts。
import fs from "node:fs/promises";
// 引入系统临时目录接口，构造测试隔离路径；影响范围：makeTempStore 与环境变量隔离。
import os from "node:os";
// 引入路径拼接接口，构造隔离临时目录与不存在的阈值 .env 路径；影响范围：tests/native-switch-guards.test.ts。
import path from "node:path";
// 引入 Node 原生测试框架钩子，确保每条用例隔离宿主环境变量与临时目录；影响范围：tests/native-switch-guards.test.ts。
import { afterEach, beforeEach, describe, it } from "node:test";
// 引入时间线条目与 JsonValue 类型，构造测试用 mock 会话与时间线；影响范围：tests/native-switch-guards.test.ts。
import type { AgentTimelineItem, JsonValue } from "@getpaseo/protocol/agent-types";
// 引入默认设置类型，构造插件配置与设置句柄替身；影响范围：tests/native-switch-guards.test.ts。
import { DEFAULT_SETTINGS, type ContextHandoffSettings } from "../shared/settings";
// 引入服务端插件入口，端到端验证 agent.open.before 与恢复/回合钩子协同；影响范围：tests/native-switch-guards.test.ts。
import contributeServer from "../index.server";
// 引入状态存储实现与持久化结构类型，核验 state.json 字段精确写入与清除；影响范围：tests/native-switch-guards.test.ts。
import { HandoffStateStore, type PersistedHandoffState } from "../server/state";
// 引入时间线条目与分页类型，兼容构造带有 provider_switch 标记的模拟时间线；影响范围：tests/native-switch-guards.test.ts。
import type { TimelineEntryLike, TimelinePageLike } from "../server/extractor";
// 引入引擎调度器、归档执行器、恢复函数与回合处理器；影响范围：tests/native-switch-guards.test.ts。
import {
  ArchiveScheduler,
  executePendingArchive,
  handleAgentOpenBefore,
  handleAgentTurnAfter,
  restorePendingArchives,
  type AgentCreateOptionsLike,
  type AgentOpenBeforeRequest,
  type AgentRefLike,
  type AgentSnapshotLike,
  type HandoffEngineDeps,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";

// 记录待清理的临时目录集合；影响范围：afterEach 清理。
const tempDirs: string[] = [];
// 定义需隔离的宿主环境变量键名，避免宿主机阈值覆盖污染断言；影响范围：beforeEach/afterEach。
const ISOLATED_AGENT_CTX_KEYS = [
  "AGENT_CTX_MAIN_HANDOFF_TOKENS",
  "AGENT_CTX_MAIN_COMPACT_TOKENS",
  "AGENT_CTX_SUB_HANDOFF_TOKENS",
  "AGENT_CTX_SUB_COMPACT_TOKENS",
  "AGENT_CTX_ENV_FILE",
] as const;
// 保存每条用例前宿主环境变量原始值；影响范围：afterEach 还原。
let savedAgentCtxEnv: Record<string, string | undefined> = {};

// 创建独立临时状态存储，保证测试间 state.json 零串扰；影响范围：全部用例。
async function makeTempStore(): Promise<HandoffStateStore> {
  // 创建唯一临时目录；影响范围：makeTempStore。
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-native-switch-"));
  // 登记到清理列表；影响范围：afterEach。
  tempDirs.push(dir);
  // 返回指向临时目录的 HandoffStateStore；影响范围：makeTempStore。
  return new HandoffStateStore(dir);
}

// 定义单条测试用的 mock 会话状态结构；影响范围：createMockPaseo。
interface MockAgentState {
  // 当前会话快照；影响范围：refresh/current。
  snapshot: AgentSnapshotLike;
  // 模拟时间线条目（放宽 item 类型以支持 Paseo 0.19.0-beta.1 provider_switch 标记）；影响范围：timeline.refetch。
  timeline: Array<Omit<TimelineEntryLike, "item"> & { item: AgentTimelineItem | Record<string, unknown> }>;
  // 支持的斜杠命令清单；影响范围：session.commands。
  commands: Array<{ name: string; kind: string }>;
  // 已接收的发送消息记录；影响范围：校验是否误向旧 successor 重投。
  sentMessages: Array<{ text: string; options?: Record<string, unknown> }>;
  // 已追加的插件时间线条目；影响范围：双向通知校验。
  appendedItems: Array<{ type: "plugin"; id: string; kind: string; version: number; data: JsonValue }>;
  // 是否已归档标记；影响范围：archive 行为断言。
  archived: boolean;
  // session.archive() 被实际调用的次数；影响范围：严禁误归档断言。
  archiveCalls: number;
}

// 构造轻量级 mock Paseo 服务端接口，支持定制 refresh 序列与发送拦截；影响范围：全部测试。
function createMockPaseo(options?: {
  agents?: Record<string, MockAgentState>;
  activeSegmentStartSeq?: Record<string, number | null | undefined>;
  epochs?: Record<string, string>;
  onRefresh?: (
    id: string,
    callIndex: number,
    defaultRefresh: () => { agent: AgentSnapshotLike } | null,
  ) => Promise<{ agent: AgentSnapshotLike } | null> | { agent: AgentSnapshotLike } | null;
  onRefetch?: (
    id: string,
    req: Parameters<AgentRefLike["timeline"]["refetch"]>[0],
    callIndex: number,
    defaultRefetch: () => TimelinePageLike,
  ) => Promise<TimelinePageLike> | TimelinePageLike;
  onSend?: (id: string, text: string, sendOpts?: Record<string, unknown>) => Promise<void> | void;
  onArchive?: (id: string, defaultArchive: () => Promise<void>) => Promise<void>;
}) {
  // 获取 mock 会话映射表；影响范围：createMockPaseo。
  const agents = options?.agents ?? {};
  // 记录通过 agents.create 创建的接力会话参数；影响范围：校验是否新建接力会话。
  const creations: Array<AgentCreateOptionsLike & { workspaceId?: string | null; cwd?: string }> = [];
  // 记录每个会话 refresh 调用次数以模拟两次 RPC 间状态竞争；影响范围：onRefresh。
  const refreshCounts = new Map<string, number>();
  // 记录每个会话 timeline.refetch 调用次数以校验 O(1) 单页读取；影响范围：P1-4。
  const refetchCounts = new Map<string, number>();
  // 记录每个会话 ref() 调用次数以校验冷启动 history 不触发恢复读取；影响范围：P2-1。
  const refCallCounts = new Map<string, number>();
  // 自增接力会话 ID 序号；影响范围：registerCreated。
  let seq = 1;

  // 自动将新创建的接力会话登记进 mock 容器；影响范围：createAgent。
  const registerCreated = (
    id: string,
    opts: AgentCreateOptionsLike & { workspaceId?: string | null; cwd?: string },
  ) => {
    // 若已存在则不重复覆盖；影响范围：registerCreated。
    if (agents[id]) return;
    // 拆分 provider 与可选 model；影响范围：snapshot 构造。
    const slashIdx = opts.config.provider.indexOf("/");
    // 提取 provider 名称；影响范围：snapshot.provider。
    const provider = slashIdx >= 0 ? opts.config.provider.slice(0, slashIdx) : opts.config.provider;
    // 提取 model 名称；影响范围：snapshot.model。
    const model = slashIdx >= 0 ? opts.config.provider.slice(slashIdx + 1) : null;
    // 注册默认未归档接力会话状态；影响范围：agents[id]。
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

  // 为指定会话构造 AgentRefLike 替身；影响范围：paseo.agents.ref。
  const makeRef = (id: string): AgentRefLike => {
    refCallCounts.set(id, (refCallCounts.get(id) ?? 0) + 1);
    // 获取会话状态并在缺失时抛错；影响范围：内部辅助。
    const getState = (): MockAgentState => {
      const found = agents[id];
      if (!found) throw new Error(`Agent not found: ${id}`);
      return found;
    };

    return {
      // 只读返回当前归档时间戳；影响范围：AgentRefLike。
      get archivedAt() {
        return agents[id]?.snapshot.archivedAt ?? null;
      },
      // 只读返回当前活跃回合；影响范围：AgentRefLike。
      get activeTurn() {
        return agents[id]?.snapshot.activeTurn ?? null;
      },
      // 只读返回最近上下文用量；影响范围：AgentRefLike。
      get lastUsage() {
        return agents[id]?.snapshot.lastUsage ?? null;
      },
      // 同步返回缓存快照；影响范围：AgentRefLike。
      current() {
        return agents[id]?.snapshot ?? null;
      },
      // 异步刷新快照（支持 onRefresh 注入两次 RPC 竞争场景）；影响范围：AgentRefLike。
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
      // 返回支持的命令清单；影响范围：AgentRefLike。
      async commands() {
        return { commands: getState().commands };
      },
      queue: { list: async () => ({ held: false, items: [] }) },
      timeline: {
        // 模拟标准时间线分页切片（支持 before/startCursor 分页与 activeSegmentStartSeq）；影响范围：tailScan 与 provider_switch 扫描。
        async refetch(req) {
          const count = (refetchCounts.get(id) ?? 0) + 1;
          refetchCounts.set(id, count);
          const defaultRefetch = (): TimelinePageLike => {
            const state = getState();
            const epoch = options?.epochs?.[id] ?? "epoch-1";
            const limit = req?.limit ?? 100;
            const all = state.timeline as TimelineEntryLike[];
            let slice: TimelineEntryLike[];
            let hasOlder = false;
            let startCursor: { epoch: string; seq: number } | null = null;
            if (req?.direction === "after") {
              slice = all.slice(0, limit);
            } else if (req?.direction === "before" && req.cursor) {
              const older = all.filter((entry) => entry.seqStart < req.cursor!.seq);
              const startIdx = Math.max(0, older.length - limit);
              slice = older.slice(startIdx);
              hasOlder = startIdx > 0;
              startCursor = slice.length > 0 ? { epoch, seq: slice[0]!.seqStart } : null;
            } else {
              const startIdx = Math.max(0, all.length - limit);
              slice = all.slice(startIdx);
              hasOlder = startIdx > 0;
              startCursor = slice.length > 0 ? { epoch, seq: slice[0]!.seqStart } : null;
            }
            const segStart = options?.activeSegmentStartSeq?.[id];
            const page = {
              epoch,
              hasOlder,
              startCursor,
              ...(segStart !== undefined ? { activeSegmentStartSeq: segStart } : {}),
              entries: slice,
            } as TimelinePageLike;
            return page;
          };
          if (options?.onRefetch) {
            return options.onRefetch(id, req, count, defaultRefetch);
          }
          return defaultRefetch();
        },
        // 记录插件追加的时间线通知卡片；影响范围：timeline.append。
        async append(item) {
          const state = getState();
          state.appendedItems.push(item);
          return { seq: 999, epoch: "epoch-1" };
        },
      },
      // 模拟发送消息（支持 onSend 抛出网络错误模拟双失败）；影响范围：session.send。
      async send(text, sendOpts) {
        const optsRecord = sendOpts as Record<string, unknown> | undefined;
        if (options?.onSend) {
          await options.onSend(id, text, optsRecord);
        }
        getState().sentMessages.push({ text, options: optsRecord });
      },
      // 模拟归档操作并累计归档调用次数（支持阻塞门闩注入）；影响范围：session.archive。
      async archive() {
        const defaultArchive = async () => {
          const state = getState();
          state.archiveCalls += 1;
          state.archived = true;
          state.snapshot = { ...state.snapshot, archivedAt: "2026-12-03T00:00:00.000Z" };
        };
        if (options?.onArchive) {
          await options.onArchive(id, defaultArchive);
          return;
        }
        await defaultArchive();
      },
    };
  };

  // 组装 PaseoServerLike 替身；影响范围：createMockPaseo 返回值。
  const paseo: PaseoServerLike = {
    agents: {
      ref: makeRef,
      async create(createOpts) {
        const payload = { ...createOpts, workspaceId: null };
        creations.push(payload);
        const created = { id: `new-agent-${seq++}` };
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
              const created = { id: `new-agent-${seq++}` };
              registerCreated(created.id, payload);
              return created;
            },
          },
        };
      },
    },
  };

  return { paseo, creations, agents, refetchCounts, refCallCounts };
}

// 构造普通对话时间线条目；影响范围：测试数据准备。
function makeTurnEntry(
  seqStart: number,
  turnId: string,
  item: AgentTimelineItem,
  timestamp = "2026-12-03T00:00:00.000Z",
) {
  return {
    seqStart,
    turnId,
    timestamp,
    item,
  };
}

// 构造 Paseo 0.19.0-beta.1 原生切换写入的 provider_switch 时间线条目；影响范围：执行期时间线兜底验证。
function makeProviderSwitchEntry(
  seqStart: number,
  fromProvider: string,
  toProvider: string,
  timestamp: string,
) {
  return {
    seqStart,
    timestamp,
    item: {
      type: "provider_switch",
      fromProvider,
      toProvider,
      fromModel: null,
      toModel: null,
      fromSessionId: null,
      toSessionId: null,
      context: { includedItems: 0, truncated: false, charCount: 0, budgetChars: 4000 },
    },
  };
}

// 构造 agent.turn.after 钩子事件；影响范围：handleAgentTurnAfter 调用。
function makeHookEvent(snapshot: AgentSnapshotLike, turnId: string): TurnAfterEvent {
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
    },
    turnId,
    outcome: { kind: "completed" },
  };
}

// 构造可捕获 info/warn/error 输出的测试日志器；影响范围：日志可观测性断言。
function makeLogCapture() {
  const info: string[] = [];
  const warn: string[] = [];
  const error: string[] = [];
  const logger: Pick<Console, "info" | "warn" | "error"> = {
    info: (...args: unknown[]) => info.push(args.map((a) => String(a)).join(" ")),
    warn: (...args: unknown[]) => warn.push(args.map((a) => String(a)).join(" ")),
    error: (...args: unknown[]) => error.push(args.map((a) => String(a)).join(" ")),
  };
  return { logger, logs: { info, warn, error } };
}

// 注册插件实例并暴露已挂载的全部生命周期钩子；影响范围：测试 agent.open.before 与恢复集成。
function mountTestPlugin(
  store: HandoffStateStore,
  options?: {
    scheduler?: ArchiveScheduler;
    now?: () => Date;
    settings?: ContextHandoffSettings;
    logger?: Pick<Console, "info" | "warn" | "error">;
  },
) {
  // 收集注册的钩子处理器映射表；影响范围：mountTestPlugin。
  const hooks = new Map<string, (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<unknown>>();
  // 记录定时调度器实例以便调用方断言与清理；影响范围：mountTestPlugin。
  const scheduler = options?.scheduler ?? new ArchiveScheduler({ now: options?.now });
  // 使用插件默认入口挂钩，验证真实接线契约；影响范围：contributeServer。
  const cleanup = (
    contributeServer as unknown as (
      server: Record<string, unknown>,
      overrides?: Record<string, unknown>,
    ) => () => void
  )(
    {
      registerSettings: () => ({
        read: async () => ({ status: "ready", revision: "1", values: options?.settings ?? DEFAULT_SETTINGS }),
        subscribe: () => () => undefined,
      }),
      addHook: (name: string, fn: (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<unknown>) => {
        hooks.set(name, fn);
        return () => hooks.delete(name);
      },
    },
    {
      store,
      scheduler,
      now: options?.now,
      logger: options?.logger,
      thresholdEnvFile: null,
    },
  );
  return { hooks, scheduler, cleanup };
}

// 在每条用例前屏蔽宿主 AGENT_CTX_* 变量并指向不存在阈值文件；影响范围：测试隔离。
beforeEach(() => {
  savedAgentCtxEnv = {};
  for (const key of ISOLATED_AGENT_CTX_KEYS) {
    savedAgentCtxEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.AGENT_CTX_ENV_FILE = path.join(os.tmpdir(), "ch-native-switch-nonexistent.env");
});

// 在每条用例后还原环境变量并递归删除临时目录；影响范围：测试隔离。
afterEach(async () => {
  for (const key of ISOLATED_AGENT_CTX_KEYS) {
    const previous = savedAgentCtxEnv[key];
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Paseo 0.19.0-beta.1 native provider switch guards", () => {
  it("keeps agent.open.before zero-write, skips ensureRestored on cold history opens, learns lastProvider on turn.after, and preserves same-provider resume/refresh", async () => {
    // 初始化隔离状态存储；影响范围：P1-2 / P2-1 / P2-2。
    const store = await makeTempStore();
    // 固定时钟以稳定验证创建时间；影响范围：本用例。
    const nowMs = new Date("2026-12-03T01:00:00.000Z").getTime();
    // 记录 fake timer 调度回调，确保定时器不被误删；影响范围：ArchiveScheduler。
    const fakeTimers: Array<{ delay: number; fn: () => void }> = [];
    // 创建可控调度器；影响范围：本用例。
    const scheduler = new ArchiveScheduler({
      now: () => new Date(nowMs),
      setTimeoutFn: (fn, ms) => {
        fakeTimers.push({ delay: ms, fn });
        return fakeTimers.length;
      },
      clearTimeoutFn: () => undefined,
    });
    // 挂载插件实例获取 agent.open.before 钩子；影响范围：本用例。
    const { hooks, cleanup } = mountTestPlugin(store, { scheduler, now: () => new Date(nowMs) });
    const openBefore = hooks.get("agent.open.before");
    const turnAfter = hooks.get("agent.turn.after");
    assert.ok(openBefore, "agent.open.before hook must be registered");
    assert.ok(turnAfter, "agent.turn.after hook must be registered");

    // 预置一个带待办的会话状态用于验证冷启动 history 绝不触发 ensureRestored() 或写盘；影响范围：P2-1。
    const { paseo, agents, refCallCounts } = createMockPaseo({
      agents: {
        "cold-history-agent": {
          snapshot: {
            id: "cold-history-agent",
            provider: "antigravity",
            model: "gemini-4-neon",
            cwd: "/repo/app",
            title: "Cold History",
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
        },
        "fresh-agent-1": {
          snapshot: {
            id: "fresh-agent-1",
            provider: "antigravity",
            model: "gemini-4-neon",
            cwd: "/repo/app",
            title: "Fresh Agent",
            currentModeId: "auto",
            lastUsage: { contextWindowUsedTokens: 10_000 },
            archivedAt: null,
            activeTurn: null,
          },
          timeline: [makeTurnEntry(1, "t-fresh-1", { type: "user_message", text: "hi" })],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
      },
    });

    // 1) 冷启动只读 history 打开（v0.19.0-beta.1 合法 reason="resume", purpose="history"）：零写盘且跳过 ensureRestored()；影响范围：P2-1。
    const historyReq: AgentOpenBeforeRequest = {
      agentId: "fresh-agent-1",
      workspaceId: "ws-1",
      provider: "codex",
      cwd: "/repo/app",
      reason: "resume",
      purpose: "history",
      title: "Fresh Agent",
      background: false,
      labels: {},
      metadata: {},
    };
    await openBefore!({ request: historyReq }, { paseo });
    assert.equal(
      await fs.stat(store.stateFilePath).catch(() => null),
      null,
      "cold history open must not create state.json",
    );

    // 2) 全新 agentId 首次 create 打开：open.before 必须保持零写盘，不落盘 lastProvider；影响范围：P1-2 & P2-1。
    const firstCreateReq: AgentOpenBeforeRequest = {
      agentId: "fresh-agent-1",
      workspaceId: "ws-1",
      provider: "antigravity",
      cwd: "/repo/app",
      reason: "create",
      purpose: "interactive",
      title: "Fresh Agent",
      background: false,
      labels: {},
      metadata: {},
    };
    await openBefore!({ request: firstCreateReq }, { paseo });
    assert.equal(
      await fs.stat(store.stateFilePath).catch(() => null),
      null,
      "agent.open.before must not write state.json on first create",
    );

    // 确认进入回合后由非阻塞路径 handleAgentTurnAfter 自动学习并持久化 lastProvider；影响范围：P1-2 & P2-1。
    await turnAfter!(makeHookEvent(agents["fresh-agent-1"]!.snapshot, "t-fresh-1"), { paseo });
    const freshAfterTurn = await store.getAgentState("fresh-agent-1");
    assert.equal(freshAfterTurn.lastProvider, "antigravity");
    assert.equal(freshAfterTurn.handoffDone, false);

    // 3) 为已有待归档与待重投记录的会话注入持久化状态（同时验证冷启动 history 不触发恢复读取）；影响范围：P2-1。
    await store.commitHandoffCreated({
      agentId: "active-same-1",
      recordUpdater: () =>
        ({
          handoffDone: true,
          handoffAt: "2026-12-03T00:50:00.000Z",
          handoffTargetAgentId: "succ-keep-1",
          lastProvider: "antigravity",
          lastCompactedTurnId: "t-comp-1",
          pendingInitialPrompt: {
            successorId: "succ-keep-1",
            turnId: "t-1",
            messageId: "context-handoff-init:active-same-1:t-1",
            prompt: "keep prompt",
            role: "main",
            parentId: null,
            rolePrefix: null,
            resolvedProviderModel: "antigravity/gemini-4-neon",
            sourceProvider: "antigravity",
            usedTokens: 310_000,
            handoffFilePath: "/tmp/h1.md",
            effectiveDelayMinutes: 30,
            createdAt: "2026-12-03T00:50:00.000Z",
          },
        }) as never,
      pendingArchive: {
        oldAgentId: "active-same-1",
        successorId: "succ-keep-1",
        delayMinutes: 30,
        dueAt: nowMs - 1_000,
        createdAt: "2026-12-03T00:50:00.000Z",
        sourceProvider: "antigravity",
      },
    });
    scheduler.schedule("active-same-1", nowMs + 60_000, () => undefined);

    // 重新挂载全新冷启动插件实例，验证仅 history open 时绝不触发 ensureRestored() 访问待办会话或写盘；影响范围：P2-1。
    const coldMount = mountTestPlugin(store, { now: () => new Date(nowMs) });
    const coldOpenBefore = coldMount.hooks.get("agent.open.before")!;
    const rawBeforeColdHistory = await fs.readFile(store.stateFilePath, "utf8");
    const refsBefore = refCallCounts.get("active-same-1") ?? 0;

    await coldOpenBefore(
      {
        request: {
          agentId: "cold-history-agent",
          workspaceId: "ws-1",
          provider: "codex",
          cwd: "/repo/app",
          reason: "resume",
          purpose: "history",
          title: "Cold History",
          background: false,
          labels: {},
          metadata: {},
        } satisfies AgentOpenBeforeRequest,
      },
      { paseo },
    );
    // 非法/非标 reason="history" 运行时兼容输入同样不得写盘或触发恢复；影响范围：P2-2 独立非法请求校验。
    await coldOpenBefore(
      {
        request: {
          agentId: "active-same-1",
          workspaceId: "ws-1",
          provider: "codex",
          cwd: "/repo/app",
          reason: "history" as unknown as AgentOpenBeforeRequest["reason"],
          purpose: "history",
          title: "Active Same",
          background: false,
          labels: {},
          metadata: {},
        },
      },
      { paseo },
    );
    await Promise.resolve();
    await Promise.resolve();
    const rawAfterColdHistory = await fs.readFile(store.stateFilePath, "utf8");
    assert.equal(rawAfterColdHistory, rawBeforeColdHistory, "history open must perform zero disk writes");
    assert.equal(refCallCounts.get("active-same-1") ?? 0, refsBefore, "cold history open must skip ensureRestored()");
    coldMount.cleanup();

    // 4) 同 provider 下的正常 resume 与 refresh 不得写盘也不得误清除 pendingArchives 或 pendingInitialPrompt；影响范围：P2-1 & 需求 4。
    for (const reason of ["resume", "refresh"] as const) {
      await openBefore!(
        {
          request: {
            agentId: "active-same-1",
            workspaceId: "ws-1",
            provider: "antigravity",
            cwd: "/repo/app",
            reason,
            purpose: "interactive",
            title: "Active Same",
            background: false,
            labels: {},
            metadata: {},
          } satisfies AgentOpenBeforeRequest,
        },
        { paseo },
      );
    }

    const keptState = await store.getAgentState("active-same-1");
    assert.equal(keptState.lastProvider, "antigravity");
    assert.equal(keptState.handoffDone, true);
    assert.equal(keptState.lastCompactedTurnId, "t-comp-1");
    assert.equal(keptState.pendingInitialPrompt?.successorId, "succ-keep-1");
    assert.ok(await store.getPendingArchive("active-same-1"), "pendingArchive must remain on history/same-provider open");
    assert.equal(scheduler.has("active-same-1"), true);

    cleanup();
  });

  it("defers deletion on agent.open.before intent and atomically cleans artifacts only after native switch commits (including legacy state.json)", async () => {
    // 测试目标：覆盖 P1-1/P1-3 意图记录与提交后原子清理，同时验证老 state.json resume 在 open.before 零写盘；影响范围：P1-1 / P1-3 / P2-1。
    const store = await makeTempStore();
    const nowMs = new Date("2026-12-03T01:30:00.000Z").getTime();
    const scheduler = new ArchiveScheduler({
      now: () => new Date(nowMs),
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => undefined,
    });
    await fs.mkdir(store.baseDir, { recursive: true });
    const legacySeed: PersistedHandoffState & {
      agents: Record<string, Record<string, unknown>>;
      pendingArchives: Record<string, Record<string, unknown>>;
    } = {
      version: 1,
      agents: {
        "known-switch": {
          handoffDone: true,
          lastProvider: "antigravity",
          lastCompactedTurnId: "t-comp-known",
          pendingInitialPrompt: {
            successorId: "succ-old-known",
            turnId: "t-known",
            messageId: "context-handoff-init:known-switch:t-known",
            prompt: "old prompt",
            role: "main",
            parentId: null,
            rolePrefix: null,
            resolvedProviderModel: "antigravity/gemini-4-neon",
            sourceProvider: "antigravity",
            usedTokens: 310_000,
            handoffFilePath: "/tmp/known.md",
            effectiveDelayMinutes: 30,
            createdAt: "2026-12-03T01:00:00.000Z",
          },
        },
        "legacy-switch": {
          handoffDone: true,
          lastCompactedTurnId: "t-comp-legacy",
          pendingInitialPrompt: {
            successorId: "succ-old-legacy",
            turnId: "t-legacy",
            messageId: "context-handoff-init:legacy-switch:t-legacy",
            prompt: "legacy prompt",
            role: "main",
            parentId: null,
            rolePrefix: null,
            resolvedProviderModel: "antigravity/gemini-4-neon",
            usedTokens: 310_000,
            handoffFilePath: "/tmp/legacy.md",
            effectiveDelayMinutes: 30,
            createdAt: "2026-12-03T01:00:00.000Z",
          },
        },
        "legacy-resume": {
          handoffDone: true,
          pendingInitialPrompt: {
            successorId: "succ-old-resume",
            turnId: "t-resume",
            messageId: "context-handoff-init:legacy-resume:t-resume",
            prompt: "resume prompt",
            role: "main",
            parentId: null,
            rolePrefix: null,
            resolvedProviderModel: "antigravity/gemini-4-neon",
            usedTokens: 310_000,
            handoffFilePath: "/tmp/resume.md",
            effectiveDelayMinutes: 30,
            createdAt: "2026-12-03T01:00:00.000Z",
          },
        },
      },
      pendingArchives: {
        "known-switch": {
          oldAgentId: "known-switch",
          successorId: "succ-old-known",
          delayMinutes: 30,
          dueAt: nowMs - 1_000,
          createdAt: "2026-12-03T01:00:00.000Z",
          sourceProvider: "antigravity",
        },
        "legacy-switch": {
          oldAgentId: "legacy-switch",
          successorId: "succ-old-legacy",
          delayMinutes: 30,
          dueAt: nowMs - 1_000,
          createdAt: "2026-12-03T01:00:00.000Z",
        },
        "legacy-only-archive": {
          oldAgentId: "legacy-only-archive",
          successorId: "succ-old-only",
          delayMinutes: 30,
          dueAt: nowMs - 1_000,
          createdAt: "2026-12-03T01:00:00.000Z",
        },
        "legacy-resume": {
          oldAgentId: "legacy-resume",
          successorId: "succ-old-resume",
          delayMinutes: 30,
          dueAt: nowMs + 60_000,
          createdAt: "2026-12-03T01:00:00.000Z",
        },
      },
    };
    const rawSeed = JSON.stringify(legacySeed, null, 2);
    await fs.writeFile(store.stateFilePath, rawSeed, "utf8");

    scheduler.schedule("known-switch", nowMs + 10_000, () => undefined);
    scheduler.schedule("legacy-switch", nowMs + 10_000, () => undefined);
    scheduler.schedule("legacy-only-archive", nowMs + 10_000, () => undefined);
    scheduler.schedule("legacy-resume", nowMs + 60_000, () => undefined);

    const { hooks, cleanup } = mountTestPlugin(store, { scheduler, now: () => new Date(nowMs) });
    const openBefore = hooks.get("agent.open.before")!;
    const createAfter = hooks.get("agent.create.after")!;
    // 构造切换提交前仍在运行原 provider 的宿主快照，避免 open.before 后台 ensureRestored 将旧会话误判为已删除并竞态删待办；影响范围：消除异步竞争。
    const makePreSwitchAgent = (id: string): MockAgentState => ({
      snapshot: {
        id,
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: "/repo/app",
        workspaceId: "ws-1",
        title: id,
        currentModeId: "auto",
        lastUsage: { contextWindowUsedTokens: 120_000 },
        archivedAt: null,
        activeTurn: null,
      },
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    });
    const { paseo: preSwitchPaseo } = createMockPaseo({
      agents: {
        "known-switch": makePreSwitchAgent("known-switch"),
        "legacy-switch": makePreSwitchAgent("legacy-switch"),
        "legacy-only-archive": makePreSwitchAgent("legacy-only-archive"),
        "legacy-resume": makePreSwitchAgent("legacy-resume"),
        "succ-old-resume": makePreSwitchAgent("succ-old-resume"),
      },
      onSend: async (targetId) => {
        if (targetId === "succ-old-resume") {
          throw new Error("transient pre-switch send failure");
        }
      },
    });

    // open.before 仅记录内存切换意图，绝不提前写盘删除待办或取消定时器；影响范围：P1-1 / P1-2 / P1-3 / P2-1。
    for (const id of ["known-switch", "legacy-switch", "legacy-only-archive"]) {
      await openBefore(
        {
          request: {
            agentId: id,
            workspaceId: "ws-1",
            provider: "codex",
            cwd: "/repo/app",
            reason: "create",
            purpose: "interactive",
            title: id,
            background: false,
            labels: {},
            metadata: {},
          } satisfies AgentOpenBeforeRequest,
        },
        { paseo: preSwitchPaseo },
      );
    }
    await openBefore(
      {
        request: {
          agentId: "legacy-resume",
          workspaceId: "ws-1",
          provider: "antigravity",
          cwd: "/repo/app",
          reason: "resume",
          purpose: "interactive",
          title: "Legacy Resume",
          background: false,
          labels: {},
          metadata: {},
        } satisfies AgentOpenBeforeRequest,
      },
      { paseo: preSwitchPaseo },
    );
    // 等待 open.before 触发的后台 ensureRestored 完全收口，验证恢复期也不得写盘删待办且消除后续竞态；影响范围：稳定性。
    await createAfter({}, { paseo: preSwitchPaseo });

    // 断言 open.before 期间零磁盘写入且全部待办与定时器均暂留；影响范围：P1-2 & P1-3 & P2-1。
    assert.equal(await fs.readFile(store.stateFilePath, "utf8"), rawSeed, "open.before must not mutate state.json");
    assert.equal(scheduler.has("known-switch"), true);
    assert.equal(scheduler.has("legacy-switch"), true);
    assert.equal(scheduler.has("legacy-only-archive"), true);
    assert.equal(scheduler.has("legacy-resume"), true);

    // 模拟切换确实提交（snapshot.provider 已变为 codex，且时间线带 provider_switch），执行期核验原子清理；影响范围：P1-3。
    const makeSwitchedSnap = (id: string, tokens = 120_000): AgentSnapshotLike => ({
      id,
      provider: "codex",
      model: "gpt-6.2-sol",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: id,
      currentModeId: "auto",
      lastUsage: { contextWindowUsedTokens: tokens },
      archivedAt: null,
      activeTurn: null,
    });
    const switchedAgents: Record<string, MockAgentState> = {
      "known-switch": {
        snapshot: makeSwitchedSnap("known-switch", 305_000),
        timeline: [makeTurnEntry(1, "t-new-1", { type: "user_message", text: "new provider turn" })],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "legacy-switch": {
        snapshot: makeSwitchedSnap("legacy-switch"),
        timeline: [makeProviderSwitchEntry(2, "antigravity", "codex", "2026-12-03T01:30:05.000Z")],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "legacy-only-archive": {
        snapshot: makeSwitchedSnap("legacy-only-archive"),
        timeline: [makeProviderSwitchEntry(2, "antigravity", "codex", "2026-12-03T01:30:05.000Z")],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "succ-old-known": {
        snapshot: { ...makeSwitchedSnap("succ-old-known"), provider: "antigravity", model: "gemini-4-neon" },
        timeline: [],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "succ-old-legacy": {
        snapshot: { ...makeSwitchedSnap("succ-old-legacy"), provider: "antigravity", model: "gemini-4-neon" },
        timeline: [],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
    };
    const { paseo: commitPaseo, creations } = createMockPaseo({ agents: switchedAgents });
    const deps: HandoffEngineDeps = { store, getSettings: () => DEFAULT_SETTINGS, now: () => new Date(nowMs), scheduler };

    // 执行归档核验与回合核验，确认全部提交切换被原子清理且不归档、不向旧 successor 重投；影响范围：P1-3 & 需求 3。
    assert.equal(await executePendingArchive(deps, "legacy-only-archive", commitPaseo), "cleaned");
    assert.equal(await executePendingArchive(deps, "legacy-switch", commitPaseo), "cleaned");
    await restorePendingArchives(deps, commitPaseo);
    await handleAgentTurnAfter(deps, makeHookEvent(switchedAgents["known-switch"]!.snapshot, "t-new-1"), commitPaseo);

    for (const id of ["known-switch", "legacy-switch", "legacy-only-archive"]) {
      assert.equal(await store.getPendingArchive(id), null);
      assert.equal(scheduler.has(id), false);
      assert.equal(switchedAgents[id]!.archiveCalls, 0);
    }
    assert.equal(switchedAgents["succ-old-known"]!.sentMessages.length, 0);
    assert.equal(switchedAgents["succ-old-legacy"]!.sentMessages.length, 0);
    // known-switch 在清理复位后已可在新 provider (codex) 发起新 handoff；影响范围：需求 3。
    assert.equal(creations.length, 1);
    assert.equal(creations[0]!.config.provider, "codex/gpt-6.2-sol");

    // legacy-resume 仍保持待办与定时器未丢失；影响范围：P2-1 & 需求 4。
    const resumeRec = await store.getAgentState("legacy-resume");
    assert.equal(resumeRec.handoffDone, true);
    assert.equal(resumeRec.pendingInitialPrompt?.successorId, "succ-old-resume");
    assert.ok(await store.getPendingArchive("legacy-resume"));
    assert.equal(scheduler.has("legacy-resume"), true);

    cleanup();
  });

  it("Hazard A execution-time fallback: cancels archive on snapshot.provider mismatch, timeline provider_switch, and pre-archive recheck race without false-triggering on pre-handoff switch", async () => {
    // 测试目标：覆盖隐患 A 执行期兜底（snapshot.provider 变更、时间线新增 provider_switch、两次 refresh 竞争）以及 Handoff 前历史切换不误杀；影响范围：需求 2 & 4。
    const store = await makeTempStore();
    // 基准时钟（已超过 dueAt 以便立即执行归档校验）；影响范围：本用例。
    const nowMs = new Date("2026-12-03T02:00:00.000Z").getTime();
    // 捕获日志校验告警/清理可观测信息；影响范围：本用例。
    const { logger, logs } = makeLogCapture();
    // 创建调度器；影响范围：本用例。
    const scheduler = new ArchiveScheduler({ now: () => new Date(nowMs), logger });
    // 构造引擎依赖；影响范围：本用例。
    const deps: HandoffEngineDeps = {
      store,
      getSettings: () => DEFAULT_SETTINGS,
      now: () => new Date(nowMs),
      scheduler,
      logger,
    };

    // 场景 A1：snapshot.provider 已从 sourceProvider="antigravity" 变为 "codex"（即便未经过 open.before 且当前正在运行回合）；影响范围：需求 2。
    await store.upsertPendingArchive({
      oldAgentId: "exec-mismatch",
      successorId: "succ-a1",
      delayMinutes: 30,
      dueAt: nowMs - 5_000,
      createdAt: "2026-12-03T01:10:00.000Z",
      sourceProvider: "antigravity",
    });
    // 场景 A2：曾切换 A->B->A 使 snapshot.provider 仍为 "antigravity"，但时间线存在晚于归档登记时间的 provider_switch 条目；影响范围：需求 2。
    await store.upsertPendingArchive({
      oldAgentId: "exec-timeline-switch",
      successorId: "succ-a2",
      delayMinutes: 30,
      dueAt: nowMs - 5_000,
      createdAt: "2026-12-03T01:10:00.000Z",
      sourceProvider: "antigravity",
    });
    // 场景 A3：Handoff 登记前发生过 provider_switch（timestamp 早于 createdAt），Handoff 后未再切换；必须正常执行归档不误杀；影响范围：需求 2 & 4。
    await store.upsertPendingArchive({
      oldAgentId: "exec-pre-switch-ok",
      successorId: "succ-a3",
      delayMinutes: 30,
      dueAt: nowMs - 5_000,
      createdAt: "2026-12-03T01:10:00.000Z",
      sourceProvider: "codex",
    });
    // 场景 A4：两次 refresh() 之间发生 provider 切换竞争；影响范围：需求 2。
    await store.upsertPendingArchive({
      oldAgentId: "exec-race-switch",
      successorId: "succ-a4",
      delayMinutes: 30,
      dueAt: nowMs - 5_000,
      createdAt: "2026-12-03T01:10:00.000Z",
      sourceProvider: "antigravity",
    });

    const agents: Record<string, MockAgentState> = {
      "exec-mismatch": {
        snapshot: {
          id: "exec-mismatch",
          provider: "codex",
          model: "gpt-6.2-sol",
          cwd: "/repo/app",
          title: "Switched Active",
          currentModeId: "auto",
          archivedAt: null,
          activeTurn: { id: "running-turn" },
        },
        timeline: [],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "exec-timeline-switch": {
        snapshot: {
          id: "exec-timeline-switch",
          provider: "antigravity",
          model: "gemini-4-neon",
          cwd: "/repo/app",
          title: "Timeline Switched",
          currentModeId: "auto",
          archivedAt: null,
          activeTurn: null,
        },
        timeline: [
          makeTurnEntry(1, "t1", { type: "user_message", text: "before" }, "2026-12-03T01:05:00.000Z"),
          makeProviderSwitchEntry(2, "antigravity", "codex", "2026-12-03T01:15:00.000Z"),
          makeTurnEntry(3, "t2", { type: "user_message", text: "after" }, "2026-12-03T01:20:00.000Z"),
        ],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "exec-pre-switch-ok": {
        snapshot: {
          id: "exec-pre-switch-ok",
          provider: "codex",
          model: "gpt-6.2-sol",
          cwd: "/repo/app",
          title: "Pre Switch Normal",
          currentModeId: "auto",
          archivedAt: null,
          activeTurn: null,
        },
        timeline: [
          makeProviderSwitchEntry(1, "antigravity", "codex", "2026-12-03T00:40:00.000Z"),
          makeTurnEntry(2, "t1", { type: "user_message", text: "at handoff" }, "2026-12-03T01:09:00.000Z"),
        ],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "exec-race-switch": {
        snapshot: {
          id: "exec-race-switch",
          provider: "antigravity",
          model: "gemini-4-neon",
          cwd: "/repo/app",
          title: "Race Switch",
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
      },
    };

    const { paseo } = createMockPaseo({
      agents,
      onRefresh: (id, callIndex, defaultRefresh) => {
        // 第二次归档前核验时模拟宿主已完成原生切换；影响范围：场景 A4。
        if (id === "exec-race-switch" && callIndex >= 2) {
          agents[id]!.snapshot = { ...agents[id]!.snapshot, provider: "codex", model: "gpt-6.2-sol" };
        }
        return defaultRefresh();
      },
    });

    // 通过启动恢复统一触发过期任务（覆盖 restorePendingArchives -> executePendingArchive 路径）；影响范围：需求 2。
    await restorePendingArchives(deps, paseo);
    // 再显式单独调用一次 executePendingArchive 验证幂等/竞争场景；影响范围：需求 2。
    const mismatchRes = await executePendingArchive(deps, "exec-mismatch", paseo);
    assert.equal(mismatchRes, "skipped");

    // 断言 A1/A2/A4 均严禁归档且清理了 pendingArchives；影响范围：需求 2。
    assert.equal(agents["exec-mismatch"]!.archiveCalls, 0);
    assert.equal(agents["exec-mismatch"]!.archived, false);
    assert.equal(await store.getPendingArchive("exec-mismatch"), null);

    assert.equal(agents["exec-timeline-switch"]!.archiveCalls, 0);
    assert.equal(agents["exec-timeline-switch"]!.archived, false);
    assert.equal(await store.getPendingArchive("exec-timeline-switch"), null);

    assert.equal(agents["exec-race-switch"]!.archiveCalls, 0);
    assert.equal(agents["exec-race-switch"]!.archived, false);
    assert.equal(await store.getPendingArchive("exec-race-switch"), null);

    // 断言 A3 历史切换不误伤，正常归档；影响范围：需求 4。
    assert.equal(agents["exec-pre-switch-ok"]!.archiveCalls, 1);
    assert.equal(agents["exec-pre-switch-ok"]!.archived, true);
    assert.equal(await store.getPendingArchive("exec-pre-switch-ok"), null);

    // 断言记录了清晰的取消归档日志；影响范围：需求 2 可观测性。
    assert.ok(
      logs.info.some((line) => line.includes("exec-mismatch")) &&
        logs.info.some((line) => line.includes("exec-timeline-switch")) &&
        logs.info.some((line) => line.includes("exec-race-switch")),
      `expected clear cancellation logs, got: ${JSON.stringify(logs.info)}`,
    );

    scheduler.dispose();
  });

  it("Hazard B execution-time fallback: skips pendingInitialPrompt redelivery on provider change or timeline provider_switch in both handleAgentTurnAfter and restorePendingArchives", async () => {
    // 测试目标：覆盖隐患 B 执行期兜底（绕过 open.before 时在 handleAgentTurnAfter 与 restorePendingArchives 中阻止误重投旧 successor）；影响范围：需求 3。
    const store = await makeTempStore();
    // 固定时钟；影响范围：本用例。
    const nowMs = new Date("2026-12-03T03:00:00.000Z").getTime();
    // 捕获日志；影响范围：本用例。
    const { logger } = makeLogCapture();
    // 构造调度器；影响范围：本用例。
    const scheduler = new ArchiveScheduler({ now: () => new Date(nowMs), logger });
    // 构造依赖；影响范围：本用例。
    const deps: HandoffEngineDeps = {
      store,
      getSettings: () => DEFAULT_SETTINGS,
      now: () => new Date(nowMs),
      scheduler,
      logger,
    };

    // 用例 B1：handleAgentTurnAfter 中 snapshot.provider 已变为 codex，而 pendingInitialPrompt 记录 sourceProvider="antigravity"；影响范围：需求 3。
    await store.commitHandoffCreated({
      agentId: "b1-turn-fallback",
      recordUpdater: () =>
        ({
          handoffDone: true,
          lastProvider: "antigravity",
          lastCompactedTurnId: "t-old-comp",
          pendingInitialPrompt: {
            successorId: "old-succ-b1",
            turnId: "t1",
            messageId: "context-handoff-init:b1-turn-fallback:t1",
            prompt: "stale prompt b1",
            role: "main",
            parentId: null,
            rolePrefix: null,
            resolvedProviderModel: "antigravity/gemini-4-neon",
            sourceProvider: "antigravity",
            usedTokens: 305_000,
            handoffFilePath: "/tmp/b1.md",
            effectiveDelayMinutes: 30,
            createdAt: "2026-12-03T02:30:00.000Z",
          },
        }) as never,
      pendingArchive: {
        oldAgentId: "b1-turn-fallback",
        successorId: "old-succ-b1",
        delayMinutes: 30,
        dueAt: null,
        createdAt: "2026-12-03T02:30:00.000Z",
        sourceProvider: "antigravity",
      } as never,
    });

    // 用例 B2：restorePendingArchives 恢复时检测到时间线新增晚于 handoff 创建时间的 provider_switch 条目（即便老记录缺 sourceProvider 且 snapshot.provider 切回原名）；影响范围：需求 3。
    await store.commitHandoffCreated({
      agentId: "b2-restore-timeline",
      recordUpdater: () =>
        ({
          handoffDone: true,
          pendingInitialPrompt: {
            successorId: "old-succ-b2",
            turnId: "t2",
            messageId: "context-handoff-init:b2-restore-timeline:t2",
            prompt: "stale prompt b2",
            role: "main",
            parentId: null,
            rolePrefix: null,
            resolvedProviderModel: "antigravity/gemini-4-neon",
            usedTokens: 305_000,
            handoffFilePath: "/tmp/b2.md",
            effectiveDelayMinutes: 30,
            createdAt: "2026-12-03T02:30:00.000Z",
          },
        }) as never,
      pendingArchive: null,
    });

    const b1Snap: AgentSnapshotLike = {
      id: "b1-turn-fallback",
      provider: "codex",
      model: "gpt-6.2-sol",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "B1 Switched",
      currentModeId: "auto",
      lastUsage: { contextWindowUsedTokens: 120_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const b2Snap: AgentSnapshotLike = {
      id: "b2-restore-timeline",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "B2 Timeline",
      currentModeId: "auto",
      archivedAt: null,
      activeTurn: null,
    };

    const agents: Record<string, MockAgentState> = {
      "b1-turn-fallback": {
        snapshot: b1Snap,
        timeline: [makeTurnEntry(1, "t-codex-1", { type: "assistant_message", text: "ok" }, "2026-12-03T02:55:00.000Z")],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "old-succ-b1": {
        snapshot: { ...b1Snap, id: "old-succ-b1", provider: "antigravity", model: "gemini-4-neon" },
        timeline: [],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "b2-restore-timeline": {
        snapshot: b2Snap,
        timeline: [makeProviderSwitchEntry(2, "antigravity", "codex", "2026-12-03T02:40:00.000Z")],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
      "old-succ-b2": {
        snapshot: { ...b2Snap, id: "old-succ-b2" },
        timeline: [],
        commands: [],
        sentMessages: [],
        appendedItems: [],
        archived: false,
        archiveCalls: 0,
      },
    };

    const { paseo, creations } = createMockPaseo({ agents });

    // 先触发启动恢复，校验 B2 不会向 old-succ-b2 重投；影响范围：需求 3。
    await restorePendingArchives(deps, paseo);
    assert.equal(agents["old-succ-b2"]!.sentMessages.length, 0);
    const b2After = (await store.getAgentState("b2-restore-timeline")) as unknown as {
      handoffDone: boolean;
      lastProvider?: string;
      pendingInitialPrompt?: unknown;
    };
    assert.equal(b2After.pendingInitialPrompt, undefined);
    assert.equal(b2After.handoffDone, false);
    assert.equal(b2After.lastProvider, "antigravity");

    // 恢复期间若 B1 已被 restorePendingArchives 清理，为严格测试 handleAgentTurnAfter 自身兜底，重新构造独立 B1b 直接进入 handleAgentTurnAfter；影响范围：需求 3。
    await store.commitHandoffCreated({
      agentId: "b1b-direct-turn",
      recordUpdater: () =>
        ({
          handoffDone: true,
          lastProvider: "antigravity",
          lastCompactedTurnId: "t-comp-b1b",
          pendingInitialPrompt: {
            successorId: "old-succ-b1",
            turnId: "t1",
            messageId: "context-handoff-init:b1b-direct-turn:t1",
            prompt: "stale prompt b1b",
            role: "main",
            parentId: null,
            rolePrefix: null,
            resolvedProviderModel: "antigravity/gemini-4-neon",
            sourceProvider: "antigravity",
            usedTokens: 305_000,
            handoffFilePath: "/tmp/b1b.md",
            effectiveDelayMinutes: 30,
            createdAt: "2026-12-03T02:30:00.000Z",
          },
        }) as never,
      pendingArchive: {
        oldAgentId: "b1b-direct-turn",
        successorId: "old-succ-b1",
        delayMinutes: 30,
        dueAt: null,
        createdAt: "2026-12-03T02:30:00.000Z",
        sourceProvider: "antigravity",
      } as never,
    });
    const b1bSnap: AgentSnapshotLike = { ...b1Snap, id: "b1b-direct-turn" };
    agents["b1b-direct-turn"] = {
      snapshot: b1bSnap,
      timeline: [makeTurnEntry(1, "t-codex-direct", { type: "assistant_message", text: "ok" }, "2026-12-03T02:58:00.000Z")],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };

    await handleAgentTurnAfter(deps, makeHookEvent(b1bSnap, "t-codex-direct"), paseo);

    // 断言未向 old-succ-b1 发送任何消息，且状态已清理复位、未创建冗余新会话；影响范围：需求 3。
    assert.equal(agents["old-succ-b1"]!.sentMessages.length, 0);
    assert.equal(creations.length, 0);
    const b1bAfter = (await store.getAgentState("b1b-direct-turn")) as unknown as {
      handoffDone: boolean;
      lastProvider?: string;
      lastCompactedTurnId?: string;
      pendingInitialPrompt?: unknown;
    };
    assert.equal(b1bAfter.pendingInitialPrompt, undefined);
    assert.equal(b1bAfter.handoffDone, false);
    assert.equal(b1bAfter.lastCompactedTurnId, undefined);
    assert.equal(b1bAfter.lastProvider, "codex");
    assert.equal(await store.getPendingArchive("b1b-direct-turn"), null);

    scheduler.dispose();
  });

  it("[P2-2] persists sourceProvider, createdAt, lastProvider, and baselineCursor from the same timeline window read (without redundant timestamps)", async () => {
    // 测试目标：验证 Handoff 落盘使用单一 createdAt 并确保 baselineCursor 来自提取 entries 的同一次读取；影响范围：P2-2。
    const store = await makeTempStore();
    const now = new Date("2026-12-03T04:00:00.000Z");
    const scheduler = new ArchiveScheduler({ now: () => now });
    const mainSnap: AgentSnapshotLike = {
      id: "main-persist-meta",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "Persist Meta",
      currentModeId: "auto",
      lastUsage: { contextWindowUsedTokens: 305_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const { paseo } = createMockPaseo({
      agents: {
        "main-persist-meta": {
          snapshot: mainSnap,
          timeline: [makeTurnEntry(5, "t-persist", { type: "user_message", text: "work" }, "2026-12-03T03:59:00.000Z")],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
      },
      // 模拟 tailScan（wholeTurns:true）读到 epoch-tail，而 fetchTimelineWindow（projection:"projected"）读到重建后的 epoch-window；影响范围：P2-2 同页游标一致性。
      onRefetch: (_id, req, _callIndex, defaultRefetch) => {
        const base = defaultRefetch();
        if (req?.wholeTurns) {
          return { ...base, epoch: "epoch-tail", entries: [makeTurnEntry(5, "t-persist", { type: "user_message", text: "work" })] };
        }
        return { ...base, epoch: "epoch-window", entries: [makeTurnEntry(12, "t-persist", { type: "user_message", text: "work" })] };
      },
      onSend: async (id) => {
        if (id === "new-agent-1") {
          throw new Error("mock send failed to keep pendingInitialPrompt");
        }
      },
    });

    await handleAgentTurnAfter(
      {
        store,
        getSettings: () => ({ ...DEFAULT_SETTINGS, silentMainHandoff: false, archiveOldMainOnHandoff: true, archiveDelayMinutes: 30 }),
        now: () => now,
        scheduler,
      },
      makeHookEvent(mainSnap, "t-persist"),
      paseo,
    );

    const agentState = await store.getAgentState("main-persist-meta");
    const pendingArchive = (await store.getPendingArchive("main-persist-meta")) as unknown as Record<string, unknown> | null;

    assert.equal(agentState.lastProvider, "antigravity");
    assert.equal(agentState.pendingInitialPrompt?.sourceProvider, "antigravity");
    assert.equal(agentState.pendingInitialPrompt?.createdAt, now.toISOString());
    assert.deepEqual(agentState.pendingInitialPrompt?.baselineCursor, { epoch: "epoch-window", seq: 12 });
    assert.ok(pendingArchive);
    assert.equal(pendingArchive!.sourceProvider, "antigravity");
    assert.equal(pendingArchive!.createdAt, now.toISOString());
    assert.deepEqual(pendingArchive!.baselineCursor, { epoch: "epoch-window", seq: 12 });
    assert.equal("handoffCreatedAt" in pendingArchive!, false, "redundant handoffCreatedAt must be removed");
    assert.equal("scheduledAt" in pendingArchive!, false, "redundant scheduledAt must be removed");

    scheduler.dispose();
  });

  it("[P1-1] lock-free agent.open.before never deadlocks while executePendingArchive holds archive lock across RPC and pending intent blocks premature archive", async () => {
    // 子场景 A：executePendingArchive 持 withArchiveLock 阻塞在 archive() RPC 时，并发触发 agent.open.before 原生切换必须立即返回不死锁；影响范围：P1-1。
    const storeA = await makeTempStore();
    const nowMs = new Date("2026-12-03T05:00:00.000Z").getTime();
    const schedulerA = new ArchiveScheduler({ now: () => new Date(nowMs), setTimeoutFn: () => 1, clearTimeoutFn: () => undefined });
    await storeA.updateAgentState("lock-race-a", () => ({ handoffDone: true, lastProvider: "antigravity" }));
    await storeA.upsertPendingArchive({
      oldAgentId: "lock-race-a",
      successorId: "succ-a",
      delayMinutes: 30,
      dueAt: nowMs - 1_000,
      createdAt: "2026-12-03T04:50:00.000Z",
      sourceProvider: "antigravity",
    });

    const eventsA: string[] = [];
    let archiveEntered!: () => void;
    const archiveEnteredPromise = new Promise<void>((r) => {
      archiveEntered = r;
    });
    let releaseArchive!: () => void;
    const releaseArchivePromise = new Promise<void>((r) => {
      releaseArchive = r;
    });

    const mockA = createMockPaseo({
      agents: {
        "lock-race-a": {
          snapshot: {
            id: "lock-race-a",
            provider: "antigravity",
            model: "gemini-4-neon",
            cwd: "/repo/app",
            title: "Lock A",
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
        },
      },
      onArchive: async () => {
        eventsA.push("archive:entered");
        archiveEntered();
        await releaseArchivePromise;
        eventsA.push("archive:rejected_post_switch");
        throw new Error("host lifecycle aborted archive after native switch");
      },
    });
    const depsA: HandoffEngineDeps = { store: storeA, getSettings: () => DEFAULT_SETTINGS, now: () => new Date(nowMs), scheduler: schedulerA };
    const archiveTask = executePendingArchive(depsA, "lock-race-a", mockA.paseo);
    await archiveEnteredPromise;

    // 关键断言：即便 archiveTask 仍持有 withArchiveLock 且卡在 archive()，openBefore 必须不阻塞、先于 releaseArchive 完成；影响范围：P1-1。
    const openBeforePromise = handleAgentOpenBefore(depsA, {
      agentId: "lock-race-a",
      provider: "codex",
      reason: "create",
      purpose: "interactive",
    }).then(() => {
      eventsA.push("openBefore:resolved");
    });

    const winner = await Promise.race([
      openBeforePromise.then(() => "open_finished"),
      new Promise<string>((r) => setTimeout(() => r("timed_out"), 200)),
    ]);
    assert.equal(winner, "open_finished", "agent.open.before must resolve immediately without waiting for archive lock");

    releaseArchive();
    const archiveOutcome = await archiveTask;
    assert.equal(archiveOutcome, "deferred");
    assert.equal(eventsA.indexOf("openBefore:resolved") < eventsA.indexOf("archive:rejected_post_switch"), true);
    assert.equal(mockA.agents["lock-race-a"]!.archived, false);

    // 子场景 B：executePendingArchive 阻塞在 refresh()（archive() 尚未发出）时并发触发 openBefore，随后 refresh 返回，意图必须阻止误归档；影响范围：P1-1。
    const storeB = await makeTempStore();
    const schedulerB = new ArchiveScheduler({ now: () => new Date(nowMs), setTimeoutFn: () => 1, clearTimeoutFn: () => undefined });
    await storeB.updateAgentState("lock-race-b", () => ({ handoffDone: true, lastProvider: "antigravity" }));
    await storeB.upsertPendingArchive({
      oldAgentId: "lock-race-b",
      successorId: "succ-b",
      delayMinutes: 30,
      dueAt: nowMs - 1_000,
      createdAt: "2026-12-03T04:50:00.000Z",
      sourceProvider: "antigravity",
    });

    let refreshEntered!: () => void;
    const refreshEnteredPromise = new Promise<void>((r) => {
      refreshEntered = r;
    });
    let releaseRefresh!: () => void;
    const releaseRefreshPromise = new Promise<void>((r) => {
      releaseRefresh = r;
    });
    const mockB = createMockPaseo({
      agents: {
        "lock-race-b": {
          snapshot: {
            id: "lock-race-b",
            provider: "antigravity",
            model: "gemini-4-neon",
            cwd: "/repo/app",
            title: "Lock B",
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
        },
      },
      onRefresh: async (_id, callIndex, defaultRefresh) => {
        if (callIndex === 2) {
          refreshEntered();
          await releaseRefreshPromise;
        }
        return defaultRefresh();
      },
    });
    const depsB: HandoffEngineDeps = { store: storeB, getSettings: () => DEFAULT_SETTINGS, now: () => new Date(nowMs), scheduler: schedulerB };
    const archiveTaskB = executePendingArchive(depsB, "lock-race-b", mockB.paseo);
    await refreshEnteredPromise;

    await handleAgentOpenBefore(depsB, {
      agentId: "lock-race-b",
      provider: "codex",
      reason: "create",
      purpose: "interactive",
    });
    releaseRefresh();

    const outcomeB = await archiveTaskB;
    assert.equal(outcomeB, "deferred");
    assert.equal(mockB.agents["lock-race-b"]!.archiveCalls, 0, "active switch intent must prevent archive()");
    assert.equal(mockB.agents["lock-race-b"]!.archived, false);
    assert.ok(await storeB.getPendingArchive("lock-race-b"), "pendingArchive must remain while switch is indeterminate");

    schedulerA.dispose();
    schedulerB.dispose();
  });

  it("[P1-2] never throws or blocks agent.open.before when store path is unwritable and preserves memory intent & scheduler", async () => {
    // 构造普通文件占用数据目录路径，模拟真实 store 持久化写入必败场景；影响范围：P1-2。
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-p1-2-blocker-"));
    tempDirs.push(tempDir);
    const blockerFile = path.join(tempDir, "occupied-store-path");
    await fs.writeFile(blockerFile, "not-a-directory", "utf8");
    const brokenStore = new HandoffStateStore(blockerFile);

    const nowMs = new Date("2026-12-03T05:10:00.000Z").getTime();
    const scheduler = new ArchiveScheduler({ now: () => new Date(nowMs), setTimeoutFn: () => 1, clearTimeoutFn: () => undefined });
    scheduler.schedule("broken-switch", nowMs + 60_000, () => undefined);

    const { logger, logs } = makeLogCapture();
    const { hooks, cleanup } = mountTestPlugin(brokenStore, { scheduler, now: () => new Date(nowMs), logger });
    const openBefore = hooks.get("agent.open.before")!;
    const { paseo } = createMockPaseo();

    // 1) 首次 create 绝不因不可写路径抛错阻断会话打开；影响范围：P1-2。
    await assert.doesNotReject(async () => {
      await openBefore(
        {
          request: {
            agentId: "broken-fresh",
            workspaceId: "ws-1",
            provider: "antigravity",
            cwd: "/repo/app",
            reason: "create",
            purpose: "interactive",
            title: "Broken Fresh",
            background: false,
            labels: {},
            metadata: {},
          } satisfies AgentOpenBeforeRequest,
        },
        { paseo },
      );
    });

    // 2) 即使 readState 内部抛错，handleAgentOpenBefore 最外层 try/catch 亦吸收并仅记 warn；影响范围：P1-2。
    const throwingStore = new HandoffStateStore(blockerFile);
    throwingStore.readState = async () => {
      throw new Error("EACCES simulated read failure");
    };
    await assert.doesNotReject(async () => {
      await handleAgentOpenBefore(
        { store: throwingStore, getSettings: () => DEFAULT_SETTINGS, scheduler, logger, now: () => new Date(nowMs) },
        {
          agentId: "broken-switch",
          provider: "codex",
          reason: "create",
          purpose: "interactive",
        },
      );
    });
    assert.ok(logs.warn.some((line) => line.includes("EACCES") || line.includes("agent.open.before")));
    // 原定时器依然保留，未在不可信异常时丢失调度；影响范围：P1-2。
    assert.equal(scheduler.has("broken-switch"), true);

    cleanup();
  });

  it("[P1-3] keeps pendingArchives and pendingInitialPrompt intact when native switch target fails to launch, then resumes after TTL (contrasted with committed switch cleanup)", async () => {
    const store = await makeTempStore();
    let nowMs = new Date("2026-12-03T06:00:00.000Z").getTime();
    const scheduledTimes: number[] = [];
    const scheduler = new ArchiveScheduler({
      now: () => new Date(nowMs),
      setTimeoutFn: (_fn, ms) => {
        scheduledTimes.push(ms);
        return scheduledTimes.length;
      },
      clearTimeoutFn: () => undefined,
    });

    // 预置正常进行过 Handoff 的会话状态；影响范围：P1-3。
    await store.commitHandoffCreated({
      agentId: "p1-3-fail-launch",
      recordUpdater: () => ({
        handoffDone: true,
        lastProvider: "antigravity",
        pendingInitialPrompt: {
          successorId: "succ-keep",
          turnId: "t1",
          messageId: "context-handoff-init:p1-3-fail-launch:t1",
          prompt: "handoff prompt",
          role: "main",
          parentId: null,
          rolePrefix: null,
          resolvedProviderModel: "antigravity/gemini-4-neon",
          sourceProvider: "antigravity",
          baselineCursor: { epoch: "epoch-1", seq: 2 },
          usedTokens: 305_000,
          handoffFilePath: "/tmp/p13.md",
          effectiveDelayMinutes: 30,
          createdAt: "2026-12-03T05:50:00.000Z",
        },
      }),
      pendingArchive: {
        oldAgentId: "p1-3-fail-launch",
        successorId: "succ-keep",
        delayMinutes: 30,
        dueAt: nowMs - 1_000,
        createdAt: "2026-12-03T05:50:00.000Z",
        sourceProvider: "antigravity",
        baselineCursor: { epoch: "epoch-1", seq: 2 },
      },
    });
    scheduler.schedule("p1-3-fail-launch", nowMs - 1_000, () => undefined);

    const { logger } = makeLogCapture();
    const deps: HandoffEngineDeps = {
      store,
      getSettings: () => DEFAULT_SETTINGS,
      now: () => new Date(nowMs),
      scheduler,
      logger,
    };

    // 1) open.before 收到切向 codex 的请求；影响范围：P1-3。
    await handleAgentOpenBefore(deps, {
      agentId: "p1-3-fail-launch",
      provider: "codex",
      reason: "create",
      purpose: "interactive",
    });

    // 2) 模拟 codex 启动失败：会话 snapshot 仍停留在 antigravity 且 activeSegmentStartSeq=0 <= baseline.seq；影响范围：P1-3。
    const mock = createMockPaseo({
      activeSegmentStartSeq: { "p1-3-fail-launch": 0 },
      agents: {
        "p1-3-fail-launch": {
          snapshot: {
            id: "p1-3-fail-launch",
            provider: "antigravity",
            model: "gemini-4-neon",
            cwd: "/repo/app",
            title: "Launch Failed",
            currentModeId: "auto",
            archivedAt: null,
            activeTurn: null,
          },
          timeline: [makeTurnEntry(2, "t1", { type: "user_message", text: "still old" }, "2026-12-03T05:50:00.000Z")],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "succ-keep": {
          snapshot: {
            id: "succ-keep",
            provider: "antigravity",
            model: "gemini-4-neon",
            cwd: "/repo/app",
            title: "Succ Keep",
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
        },
      },
    });

    // 3) 宽限 TTL 内（+5s）：必须判定为 indeterminate，绝不删待办、绝不归档、绝不重投，并短延迟重试归档；影响范围：P1-3。
    nowMs += 5_000;
    const withinTtlArchive = await executePendingArchive(deps, "p1-3-fail-launch", mock.paseo);
    assert.equal(withinTtlArchive, "deferred");
    assert.equal(mock.agents["p1-3-fail-launch"]!.archiveCalls, 0);
    assert.ok(await store.getPendingArchive("p1-3-fail-launch"), "pendingArchive must survive during launch failure grace TTL");
    assert.ok(scheduledTimes.some((ms) => ms > 0 && ms <= 5_000), "expected short retry delay (3-5s)");

    await restorePendingArchives(deps, mock.paseo);
    assert.equal(mock.agents["succ-keep"]!.sentMessages.length, 0, "must not redeliver during indeterminate grace window");
    assert.ok((await store.getAgentState("p1-3-fail-launch")).pendingInitialPrompt, "pendingInitialPrompt must survive");

    // 4) 宽限 TTL 过期后（+35s）：确认未切换（snapshot 仍为 antigravity 且 activeSegmentStartSeq=0），恢复正常重投并归档；影响范围：P1-3。
    nowMs += 35_000;
    await restorePendingArchives(deps, mock.paseo);
    assert.equal(mock.agents["succ-keep"]!.sentMessages.length, 1, "pendingInitialPrompt must recover after TTL expiry");
    assert.equal((await store.getAgentState("p1-3-fail-launch")).pendingInitialPrompt, undefined);
    assert.equal(mock.agents["p1-3-fail-launch"]!.archiveCalls, 1, "pendingArchive must resume and archive after TTL expiry");
    assert.equal(await store.getPendingArchive("p1-3-fail-launch"), null);

    // 5) 对照组：若目标成功启动并提交（snapshot.provider = "codex"），即使在 TTL 内也应立即原子清理且不归档不重投；影响范围：P1-3 对照。
    await store.commitHandoffCreated({
      agentId: "p1-3-commit-ok",
      recordUpdater: () => ({
        handoffDone: true,
        lastProvider: "antigravity",
        pendingInitialPrompt: {
          successorId: "succ-keep",
          turnId: "t2",
          messageId: "context-handoff-init:p1-3-commit-ok:t2",
          prompt: "handoff prompt",
          role: "main",
          parentId: null,
          rolePrefix: null,
          resolvedProviderModel: "antigravity/gemini-4-neon",
          sourceProvider: "antigravity",
          usedTokens: 305_000,
          handoffFilePath: "/tmp/p13b.md",
          effectiveDelayMinutes: 30,
          createdAt: "2026-12-03T06:00:00.000Z",
        },
      }),
      pendingArchive: {
        oldAgentId: "p1-3-commit-ok",
        successorId: "succ-keep",
        delayMinutes: 30,
        dueAt: nowMs - 1_000,
        createdAt: "2026-12-03T06:00:00.000Z",
        sourceProvider: "antigravity",
      },
    });
    const mockCommit = createMockPaseo({
      agents: {
        "p1-3-commit-ok": {
          snapshot: {
            id: "p1-3-commit-ok",
            provider: "codex",
            model: "gpt-6.2-sol",
            cwd: "/repo/app",
            title: "Committed",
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
        },
        "succ-keep": {
          snapshot: {
            id: "succ-keep",
            provider: "antigravity",
            model: "gemini-4-neon",
            cwd: "/repo/app",
            title: "Succ Keep",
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
        },
      },
    });
    await handleAgentOpenBefore(deps, {
      agentId: "p1-3-commit-ok",
      provider: "codex",
      reason: "create",
      purpose: "interactive",
    });
    assert.equal(await executePendingArchive(deps, "p1-3-commit-ok", mockCommit.paseo), "cleaned");
    const committedState = await store.getAgentState("p1-3-commit-ok");
    assert.equal(committedState.pendingInitialPrompt, undefined);
    assert.equal(committedState.handoffDone, false);
    assert.equal(committedState.lastProvider, "codex");
    assert.equal(mockCommit.agents["p1-3-commit-ok"]!.archiveCalls, 0);

    scheduler.dispose();
  });

  it("[P1-4a] detects A->B->A switch beyond 500-row tail window in O(1) via activeSegmentStartSeq > baselineCursor.seq (and confirms not_switched in 1 page when <=)", async () => {
    const store = await makeTempStore();
    const nowMs = new Date("2026-12-03T07:00:00.000Z").getTime();
    const scheduler = new ArchiveScheduler({ now: () => new Date(nowMs), setTimeoutFn: () => 1, clearTimeoutFn: () => undefined });
    const deps: HandoffEngineDeps = { store, getSettings: () => DEFAULT_SETTINGS, now: () => new Date(nowMs), scheduler };

    // 构造 520 条时间线（provider_switch 落在 seq=2,3，位于 500 条尾页窗口之外，且最后切回原 provider antigravity）；影响范围：P1-4a。
    const longTimeline: MockAgentState["timeline"] = [
      makeTurnEntry(1, "t-base", { type: "user_message", text: "base" }, "2026-12-03T06:10:00.000Z"),
      makeProviderSwitchEntry(2, "antigravity", "codex", "2026-12-03T06:12:00.000Z"),
      makeProviderSwitchEntry(3, "codex", "antigravity", "2026-12-03T06:13:00.000Z"),
    ];
    for (let seq = 4; seq <= 520; seq += 1) {
      longTimeline.push(makeTurnEntry(seq, `t-${seq}`, { type: "assistant_message", text: `msg-${seq}` }, "2026-12-03T06:50:00.000Z"));
    }

    await store.commitHandoffCreated({
      agentId: "aba-archive",
      recordUpdater: () => ({
        handoffDone: true,
        lastProvider: "antigravity",
      }),
      pendingArchive: {
        oldAgentId: "aba-archive",
        successorId: "succ-aba",
        delayMinutes: 30,
        dueAt: nowMs - 1_000,
        createdAt: "2026-12-03T06:11:00.000Z",
        sourceProvider: "antigravity",
        baselineCursor: { epoch: "epoch-1", seq: 1 },
      },
    });
    await store.commitHandoffCreated({
      agentId: "aba-prompt",
      recordUpdater: () => ({
        handoffDone: true,
        lastProvider: "antigravity",
        pendingInitialPrompt: {
          successorId: "succ-aba",
          turnId: "t-base",
          messageId: "context-handoff-init:aba-prompt:t-base",
          prompt: "stale prompt",
          role: "main",
          parentId: null,
          rolePrefix: null,
          resolvedProviderModel: "antigravity/gemini-4-neon",
          sourceProvider: "antigravity",
          baselineCursor: { epoch: "epoch-1", seq: 1 },
          usedTokens: 305_000,
          handoffFilePath: "/tmp/aba.md",
          effectiveDelayMinutes: 30,
          createdAt: "2026-12-03T06:11:00.000Z",
        },
      }),
      pendingArchive: null,
    });
    await store.commitHandoffCreated({
      agentId: "no-switch-fast",
      recordUpdater: () => ({ handoffDone: true, lastProvider: "antigravity" }),
      pendingArchive: {
        oldAgentId: "no-switch-fast",
        successorId: "succ-aba",
        delayMinutes: 30,
        dueAt: nowMs - 1_000,
        createdAt: "2026-12-03T06:11:00.000Z",
        sourceProvider: "antigravity",
        baselineCursor: { epoch: "epoch-1", seq: 10 },
      },
    });

    const baseSnap = (id: string): AgentSnapshotLike => ({
      id,
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      title: id,
      currentModeId: "auto",
      archivedAt: null,
      activeTurn: null,
    });

    const mock = createMockPaseo({
      activeSegmentStartSeq: {
        "aba-archive": 3,
        "aba-prompt": 3,
        "no-switch-fast": 0,
      },
      agents: {
        "aba-archive": {
          snapshot: baseSnap("aba-archive"),
          timeline: longTimeline,
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "aba-prompt": {
          snapshot: baseSnap("aba-prompt"),
          timeline: longTimeline,
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "no-switch-fast": {
          snapshot: baseSnap("no-switch-fast"),
          timeline: longTimeline,
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "succ-aba": {
          snapshot: baseSnap("succ-aba"),
          timeline: [],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
      },
    });

    const archiveRes = await executePendingArchive(deps, "aba-archive", mock.paseo);
    assert.equal(archiveRes, "cleaned");
    assert.equal(mock.agents["aba-archive"]!.archiveCalls, 0);
    assert.equal(mock.refetchCounts.get("aba-archive"), 1, "activeSegmentStartSeq must decide in 1 tail refetch");

    await restorePendingArchives(deps, mock.paseo);
    assert.equal(mock.agents["succ-aba"]!.sentMessages.length, 0);
    assert.equal((await store.getAgentState("aba-prompt")).pendingInitialPrompt, undefined);
    assert.equal(mock.refetchCounts.get("aba-prompt"), 1, "restorePendingArchives must decide in 1 tail refetch");

    // no-switch-fast: activeSegmentStartSeq=0 <= baselineCursor.seq=10 -> 1 次尾页请求确认 not_switched 并正常归档；影响范围：P1-4a。
    assert.equal(mock.agents["no-switch-fast"]!.archiveCalls, 1);
    assert.equal(mock.refetchCounts.get("no-switch-fast"), 2, "two-phase archive check uses 1 tail refetch per check (no multi-page scan)");

    scheduler.dispose();
  });

  it("[P1-4b] returns indeterminate and preserves todos when activeSegmentStartSeq is absent and scan hits page limit, or refetch/refresh fails", async () => {
    const store = await makeTempStore();
    const nowMs = new Date("2026-12-03T08:00:00.000Z").getTime();
    const scheduler = new ArchiveScheduler({ now: () => new Date(nowMs), setTimeoutFn: () => 1, clearTimeoutFn: () => undefined });
    const { logger } = makeLogCapture();
    const deps: HandoffEngineDeps = { store, getSettings: () => DEFAULT_SETTINGS, now: () => new Date(nowMs), scheduler, logger };

    // 构造 520 条时间线（无 activeSegmentStartSeq），使 10 页 * 50 条 = 500 条扫描无法触及 seq=1 基准；影响范围：P1-4b。
    const deepTimeline: MockAgentState["timeline"] = [
      makeTurnEntry(1, "t-1", { type: "user_message", text: "base" }, "2026-12-03T07:00:00.000Z"),
    ];
    for (let seq = 2; seq <= 520; seq += 1) {
      deepTimeline.push(makeTurnEntry(seq, `t-${seq}`, { type: "assistant_message", text: `m-${seq}` }, "2026-12-03T07:50:00.000Z"));
    }

    await store.upsertPendingArchive({
      oldAgentId: "truncated-archive",
      successorId: "succ-indet",
      delayMinutes: 30,
      dueAt: nowMs - 1_000,
      createdAt: "2026-12-03T07:05:00.000Z",
      sourceProvider: "antigravity",
      baselineCursor: { epoch: "epoch-1", seq: 1 },
    });
    await store.commitHandoffCreated({
      agentId: "truncated-prompt",
      recordUpdater: () => ({
        handoffDone: true,
        lastProvider: "antigravity",
        pendingInitialPrompt: {
          successorId: "succ-indet",
          turnId: "t-1",
          messageId: "context-handoff-init:truncated-prompt:t-1",
          prompt: "p",
          role: "main",
          parentId: null,
          rolePrefix: null,
          resolvedProviderModel: "antigravity/gemini-4-neon",
          sourceProvider: "antigravity",
          baselineCursor: { epoch: "epoch-1", seq: 1 },
          usedTokens: 305_000,
          handoffFilePath: "/tmp/t.md",
          effectiveDelayMinutes: 30,
          createdAt: "2026-12-03T07:05:00.000Z",
        },
      }),
      pendingArchive: null,
    });
    await store.commitHandoffCreated({
      agentId: "refetch-err-prompt",
      recordUpdater: () => ({
        handoffDone: true,
        lastProvider: "antigravity",
        pendingInitialPrompt: {
          successorId: "succ-indet",
          turnId: "t-1",
          messageId: "context-handoff-init:refetch-err-prompt:t-1",
          prompt: "p",
          role: "main",
          parentId: null,
          rolePrefix: null,
          resolvedProviderModel: "antigravity/gemini-4-neon",
          sourceProvider: "antigravity",
          usedTokens: 305_000,
          handoffFilePath: "/tmp/re.md",
          effectiveDelayMinutes: 30,
          createdAt: "2026-12-03T07:05:00.000Z",
        },
      }),
      pendingArchive: null,
    });
    await store.commitHandoffCreated({
      agentId: "refresh-fail-prompt",
      recordUpdater: () => ({
        handoffDone: true,
        lastProvider: "antigravity",
        pendingInitialPrompt: {
          successorId: "succ-indet",
          turnId: "t-1",
          messageId: "context-handoff-init:refresh-fail-prompt:t-1",
          prompt: "p",
          role: "main",
          parentId: null,
          rolePrefix: null,
          resolvedProviderModel: "antigravity/gemini-4-neon",
          sourceProvider: "antigravity",
          usedTokens: 305_000,
          handoffFilePath: "/tmp/rf.md",
          effectiveDelayMinutes: 30,
          createdAt: "2026-12-03T07:05:00.000Z",
        },
      }),
      pendingArchive: null,
    });

    const baseSnap = (id: string): AgentSnapshotLike => ({
      id,
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      title: id,
      currentModeId: "auto",
      archivedAt: null,
      activeTurn: null,
    });

    const mock = createMockPaseo({
      agents: {
        "truncated-archive": {
          snapshot: baseSnap("truncated-archive"),
          timeline: deepTimeline,
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "truncated-prompt": {
          snapshot: baseSnap("truncated-prompt"),
          timeline: deepTimeline,
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "refetch-err-prompt": {
          snapshot: baseSnap("refetch-err-prompt"),
          timeline: [],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "refresh-fail-prompt": {
          snapshot: baseSnap("refresh-fail-prompt"),
          timeline: [],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "succ-indet": {
          snapshot: baseSnap("succ-indet"),
          timeline: [],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
      },
      onRefresh: (id, _callIndex, defaultRefresh) => {
        if (id === "refresh-fail-prompt") {
          throw new Error("refresh network error");
        }
        return defaultRefresh();
      },
      onRefetch: (id, _req, _callIndex, defaultRefetch) => {
        if (id === "refetch-err-prompt") {
          throw new Error("timeline refetch failed");
        }
        return defaultRefetch();
      },
    });

    await restorePendingArchives(deps, mock.paseo);

    // 1) 扫描触达页数上限（truncated）：不误归档、不误重投，保留全部待办；影响范围：P1-4b。
    assert.equal(mock.agents["truncated-archive"]!.archiveCalls, 0);
    assert.ok(await store.getPendingArchive("truncated-archive"), "truncated pendingArchive must be kept");
    assert.ok((await store.getAgentState("truncated-prompt")).pendingInitialPrompt, "truncated pendingInitialPrompt must be kept");

    // 2) refetch() 抛错 & refresh() 抛错（不得回退 cached snapshot）：均绝不向 succ-indet 重投且保留待办；影响范围：P1-4b。
    assert.equal(mock.agents["succ-indet"]!.sentMessages.length, 0);
    assert.ok((await store.getAgentState("refetch-err-prompt")).pendingInitialPrompt);
    assert.ok((await store.getAgentState("refresh-fail-prompt")).pendingInitialPrompt);

    scheduler.dispose();
  });

  it("[P1-4c] rejects O(1) timeline_clear and preserves todos when baselineCursor.seq exceeds tailMaxSeq or tail page is empty", async () => {
    // 构造隔离状态与时钟，复现数据库回滚/丢失提交导致的游标回退场景；影响范围：P1-4 游标回退守卫。
    const store = await makeTempStore();
    const nowMs = new Date("2026-12-03T09:00:00.000Z").getTime();
    const scheduler = new ArchiveScheduler({
      now: () => new Date(nowMs),
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => undefined,
    });
    const { logger } = makeLogCapture();
    const deps: HandoffEngineDeps = {
      store,
      getSettings: () => DEFAULT_SETTINGS,
      now: () => new Date(nowMs),
      scheduler,
      logger,
    };

    // 预置基准游标 seq=8 的待归档与待重投记录；影响范围：P1-4c。
    await store.commitHandoffCreated({
      agentId: "rollback-archive",
      recordUpdater: () => ({ handoffDone: true, lastProvider: "antigravity" }),
      pendingArchive: {
        oldAgentId: "rollback-archive",
        successorId: "succ-rollback",
        delayMinutes: 30,
        dueAt: nowMs - 1_000,
        createdAt: "2026-12-03T08:50:00.000Z",
        sourceProvider: "antigravity",
        baselineCursor: { epoch: "epoch-1", seq: 8 },
      },
    });
    await store.commitHandoffCreated({
      agentId: "rollback-prompt",
      recordUpdater: () => ({
        handoffDone: true,
        lastProvider: "antigravity",
        pendingInitialPrompt: {
          successorId: "succ-rollback",
          turnId: "t-8",
          messageId: "context-handoff-init:rollback-prompt:t-8",
          prompt: "rollback prompt",
          role: "main",
          parentId: null,
          rolePrefix: null,
          resolvedProviderModel: "antigravity/gemini-4-neon",
          sourceProvider: "antigravity",
          baselineCursor: { epoch: "epoch-1", seq: 8 },
          usedTokens: 305_000,
          handoffFilePath: "/tmp/rb.md",
          effectiveDelayMinutes: 30,
          createdAt: "2026-12-03T08:50:00.000Z",
        },
      }),
      pendingArchive: null,
    });
    await store.commitHandoffCreated({
      agentId: "empty-tail-archive",
      recordUpdater: () => ({ handoffDone: true, lastProvider: "antigravity" }),
      pendingArchive: {
        oldAgentId: "empty-tail-archive",
        successorId: "succ-rollback",
        delayMinutes: 30,
        dueAt: nowMs - 1_000,
        createdAt: "2026-12-03T08:50:00.000Z",
        sourceProvider: "antigravity",
        baselineCursor: { epoch: "epoch-1", seq: 8 },
      },
    });
    await store.commitHandoffCreated({
      agentId: "valid-o1-archive",
      recordUpdater: () => ({ handoffDone: true, lastProvider: "antigravity" }),
      pendingArchive: {
        oldAgentId: "valid-o1-archive",
        successorId: "succ-rollback",
        delayMinutes: 30,
        dueAt: nowMs - 1_000,
        createdAt: "2026-12-03T08:50:00.000Z",
        sourceProvider: "antigravity",
        baselineCursor: { epoch: "epoch-1", seq: 8 },
      },
    });

    const baseSnap = (id: string): AgentSnapshotLike => ({
      id,
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      title: id,
      currentModeId: "auto",
      archivedAt: null,
      activeTurn: null,
    });

    const mock = createMockPaseo({
      activeSegmentStartSeq: {
        "rollback-archive": 0,
        "rollback-prompt": 0,
        "empty-tail-archive": 0,
        "valid-o1-archive": 0,
      },
      agents: {
        "rollback-archive": {
          snapshot: baseSnap("rollback-archive"),
          timeline: [makeTurnEntry(1, "t-1", { type: "user_message", text: "rolled back" })],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "rollback-prompt": {
          snapshot: baseSnap("rollback-prompt"),
          timeline: [makeTurnEntry(1, "t-1", { type: "user_message", text: "rolled back" })],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "empty-tail-archive": {
          snapshot: baseSnap("empty-tail-archive"),
          timeline: [],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "valid-o1-archive": {
          snapshot: baseSnap("valid-o1-archive"),
          timeline: [makeTurnEntry(8, "t-8", { type: "user_message", text: "at baseline" })],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "succ-rollback": {
          snapshot: baseSnap("succ-rollback"),
          timeline: [],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
      },
      onRefetch: (id, _req, _callIndex, defaultRefetch) => {
        const page = defaultRefetch() as TimelinePageLike & { window?: { maxSeq?: number } };
        if (id === "rollback-archive" || id === "rollback-prompt") {
          return { ...page, window: { maxSeq: 1 } } as TimelinePageLike;
        }
        return page;
      },
    });

    // 1) 同 epoch、baselineCursor.seq=8、tailMaxSeq=1、activeSegmentStartSeq=0：必须判为 indeterminate 并保留两类待办；影响范围：P1-4c。
    const rollbackArchiveRes = await executePendingArchive(deps, "rollback-archive", mock.paseo);
    assert.equal(rollbackArchiveRes, "deferred");
    assert.equal(mock.agents["rollback-archive"]!.archiveCalls, 0);
    assert.ok(await store.getPendingArchive("rollback-archive"), "rollback pendingArchive must be kept");

    // 2) 空尾页同样不能证明基准仍有效，必须判为 indeterminate；影响范围：P1-4c。
    const emptyTailArchiveRes = await executePendingArchive(deps, "empty-tail-archive", mock.paseo);
    assert.equal(emptyTailArchiveRes, "deferred");
    assert.equal(mock.agents["empty-tail-archive"]!.archiveCalls, 0);
    assert.ok(await store.getPendingArchive("empty-tail-archive"), "empty tail pendingArchive must be kept");

    // 3) 恢复重投遇到游标回退时跳过重投且保留 pendingInitialPrompt；影响范围：P1-4c。
    await restorePendingArchives(deps, mock.paseo);
    assert.equal(mock.agents["succ-rollback"]!.sentMessages.length, 0);
    assert.ok((await store.getAgentState("rollback-prompt")).pendingInitialPrompt, "rollback pendingInitialPrompt must be kept");

    // 4) 正常同 epoch 且 tailMaxSeq >= baselineCursor.seq 时仍保持 O(1) 1 页确认 not_switched 并正常归档；影响范围：P1-4c。
    assert.equal(mock.agents["valid-o1-archive"]!.archiveCalls, 1);
    assert.equal(mock.refetchCounts.get("valid-o1-archive"), 2, "O(1) path uses 1 tail refetch per check");

    scheduler.dispose();
  });

  it("[P1-3b] schedules automatic prompt recovery recheck via contribute() when cold-start ensureRestored skips on open.before intent and target launch fails", async () => {
    // 构造隔离状态存储、可控时钟与假定时器，经真实入口 contribute() 验证未决重投自动定时复核；影响范围：P1-3 冷启动恢复调度。
    const store = await makeTempStore();
    let nowMs = new Date("2026-12-03T10:00:00.000Z").getTime();
    let timerSeq = 0;
    const activeTimers = new Map<number, { delay: number; fn: () => void }>();
    const cancelledTimerIds: number[] = [];

    const scheduler = new ArchiveScheduler({
      now: () => new Date(nowMs),
      setTimeoutFn: (fn, ms) => {
        const id = ++timerSeq;
        activeTimers.set(id, { delay: ms, fn });
        return id;
      },
      clearTimeoutFn: (handle) => {
        const id = handle as number;
        if (activeTimers.delete(id)) {
          cancelledTimerIds.push(id);
        }
      },
    });

    // 预置冷启动待重投记录与挂起归档（dueAt=null）；影响范围：P1-3b。
    await store.commitHandoffCreated({
      agentId: "cold-idle-p13",
      recordUpdater: () => ({
        handoffDone: true,
        lastProvider: "antigravity",
        pendingInitialPrompt: {
          successorId: "succ-p13b",
          turnId: "t-p13b",
          messageId: "context-handoff-init:cold-idle-p13:t-p13b",
          prompt: "auto-recover handoff prompt",
          role: "main",
          parentId: null,
          rolePrefix: null,
          resolvedProviderModel: "antigravity/gemini-4-neon",
          sourceProvider: "antigravity",
          baselineCursor: { epoch: "epoch-1", seq: 4 },
          usedTokens: 310_000,
          handoffFilePath: "/tmp/p13b.md",
          effectiveDelayMinutes: 30,
          createdAt: "2026-12-03T09:50:00.000Z",
        },
      }),
      pendingArchive: {
        oldAgentId: "cold-idle-p13",
        successorId: "succ-p13b",
        delayMinutes: 30,
        dueAt: null,
        createdAt: "2026-12-03T09:50:00.000Z",
        sourceProvider: "antigravity",
        baselineCursor: { epoch: "epoch-1", seq: 4 },
      },
    });

    const mock = createMockPaseo({
      activeSegmentStartSeq: { "cold-idle-p13": 0 },
      agents: {
        "cold-idle-p13": {
          snapshot: {
            id: "cold-idle-p13",
            provider: "antigravity",
            model: "gemini-4-neon",
            cwd: "/repo/app",
            title: "Cold Idle P1-3b",
            currentModeId: "auto",
            archivedAt: null,
            activeTurn: null,
          },
          timeline: [makeTurnEntry(4, "t-p13b", { type: "user_message", text: "old turn" }, "2026-12-03T09:50:00.000Z")],
          commands: [],
          sentMessages: [],
          appendedItems: [],
          archived: false,
          archiveCalls: 0,
        },
        "succ-p13b": {
          snapshot: {
            id: "succ-p13b",
            provider: "antigravity",
            model: "gemini-4-neon",
            cwd: "/repo/app",
            title: "Succ P1-3b",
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
        },
      },
    });

    const { logger } = makeLogCapture();
    const { hooks, cleanup } = mountTestPlugin(store, {
      scheduler,
      now: () => new Date(nowMs),
      logger,
    });
    const openBefore = hooks.get("agent.open.before")!;

    // 1) 经真实入口触发冷启动 agent.open.before（登记切换意图并异步触发 ensureRestored）；影响范围：P1-3b。
    await openBefore(
      {
        request: {
          agentId: "cold-idle-p13",
          workspaceId: "ws-1",
          provider: "codex",
          cwd: "/repo/app",
          reason: "create",
          purpose: "interactive",
          title: "Cold Idle P1-3b",
          background: false,
          labels: {},
          metadata: {},
        } satisfies AgentOpenBeforeRequest,
      },
      { paseo: mock.paseo },
    );

    // 刷新异步微任务等待冷启动 ensureRestored() 完成本次判定；影响范围：P1-3b。
    for (let i = 0; i < 25 && activeTimers.size === 0; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    assert.equal(mock.agents["succ-p13b"]!.sentMessages.length, 0, "must not redeliver while switch intent is active");
    assert.ok((await store.getAgentState("cold-idle-p13")).pendingInitialPrompt, "pendingInitialPrompt must stay preserved");
    assert.equal(activeTimers.size, 1, "must schedule exactly one deduplicated prompt recovery recheck timer");
    const [scheduledEntry] = Array.from(activeTimers.entries());
    const [timerId, scheduledTimer] = scheduledEntry!;
    assert.ok(scheduledTimer.delay >= 30_500 && scheduledTimer.delay <= 31_000, `expected TTL+buffer delay, got ${scheduledTimer.delay}`);

    // 2) 推进时钟越过宽限期并触发定时器回调（不手工再调 restorePendingArchives，也不触发新回合）；影响范围：P1-3b。
    nowMs += scheduledTimer.delay;
    activeTimers.delete(timerId);
    scheduledTimer.fn();

    for (let i = 0; i < 60; i += 1) {
      const stateAfterWake = await store.getAgentState("cold-idle-p13");
      if (mock.agents["succ-p13b"]!.sentMessages.length > 0 && !stateAfterWake.pendingInitialPrompt) {
        break;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }

    assert.equal(mock.agents["succ-p13b"]!.sentMessages.length, 1, "timer recheck must automatically redeliver prompt without new turn or manual restore");
    assert.equal((await store.getAgentState("cold-idle-p13")).pendingInitialPrompt, undefined);
    assert.equal(scheduler.hasPromptRecovery("cold-idle-p13"), false);
    assert.equal(activeTimers.size, 0, "no dangling prompt recovery timers should remain after delivery");

    cleanup();
  });
});
