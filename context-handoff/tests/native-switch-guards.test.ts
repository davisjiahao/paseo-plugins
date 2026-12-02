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
  handleAgentTurnAfter,
  restorePendingArchives,
  type AgentCreateOptionsLike,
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
  onRefresh?: (
    id: string,
    callIndex: number,
    defaultRefresh: () => { agent: AgentSnapshotLike } | null,
  ) => Promise<{ agent: AgentSnapshotLike } | null> | { agent: AgentSnapshotLike } | null;
  onSend?: (id: string, text: string, sendOpts?: Record<string, unknown>) => Promise<void> | void;
}) {
  // 获取 mock 会话映射表；影响范围：createMockPaseo。
  const agents = options?.agents ?? {};
  // 记录通过 agents.create 创建的接力会话参数；影响范围：校验是否新建接力会话。
  const creations: Array<AgentCreateOptionsLike & { workspaceId?: string | null; cwd?: string }> = [];
  // 记录每个会话 refresh 调用次数以模拟两次 RPC 间状态竞争；影响范围：onRefresh。
  const refreshCounts = new Map<string, number>();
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
      timeline: {
        // 模拟标准时间线分页切片（支持 before/startCursor 分页）；影响范围：tailScan 与 provider_switch 扫描。
        async refetch(req) {
          const state = getState();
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
            startCursor = slice.length > 0 ? { epoch: "epoch-1", seq: slice[0]!.seqStart } : null;
          } else {
            const startIdx = Math.max(0, all.length - limit);
            slice = all.slice(startIdx);
            hasOlder = startIdx > 0;
            startCursor = slice.length > 0 ? { epoch: "epoch-1", seq: slice[0]!.seqStart } : null;
          }
          const page: TimelinePageLike = {
            epoch: "epoch-1",
            hasOlder,
            startCursor,
            entries: slice,
          };
          return page;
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
      // 模拟归档操作并累计归档调用次数；影响范围：session.archive。
      async archive() {
        const state = getState();
        state.archiveCalls += 1;
        state.archived = true;
        state.snapshot = { ...state.snapshot, archivedAt: "2026-12-03T00:00:00.000Z" };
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

  return { paseo, creations, agents };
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
  it("tracks lastProvider on first create, ignores history opens, and preserves same-provider resume/refresh", async () => {
    // 初始化隔离状态存储；影响范围：本用例。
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
    // 获取 open.before 钩子函数；影响范围：本用例。
    const openBefore = hooks.get("agent.open.before");
    // 确认插件已注册 agent.open.before；影响范围：本用例。
    assert.ok(openBefore, "agent.open.before hook must be registered");
    // 构造空 mock Paseo 上下文；影响范围：本用例。
    const { paseo } = createMockPaseo();

    // 1) 全新 agentId 首次 create 打开：仅记录 lastProvider，不触发切换清理；影响范围：需求 1 & 4。
    await openBefore!(
      {
        request: {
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
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo },
    );
    // 读取持久化 state.json 验证 lastProvider 已准确记录；影响范围：需求 1。
    const freshState = (await store.getAgentState("fresh-agent-1")) as unknown as {
      handoffDone: boolean;
      lastProvider?: string;
    };
    // 断言首次创建已持久化 lastProvider="antigravity" 且 handoffDone 仍为 false；影响范围：需求 1 & 4。
    assert.equal(freshState.lastProvider, "antigravity");
    assert.equal(freshState.handoffDone, false);

    // 2) 为已有待归档与待重投记录的会话注入持久化状态；影响范围：验证 history 与同 provider resume/refresh 不误伤。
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
        dueAt: nowMs + 60_000,
        createdAt: "2026-12-03T00:50:00.000Z",
        sourceProvider: "antigravity",
        handoffCreatedAt: "2026-12-03T00:50:00.000Z",
        scheduledAt: "2026-12-03T00:50:00.000Z",
      } as never,
    });
    // 预置内存定时器模拟已激活的延迟归档；影响范围：本用例。
    scheduler.schedule("active-same-1", nowMs + 60_000, () => undefined);

    // 3) 只读 history 打开（即使 payload provider 为 codex）绝不可误判为切换；影响范围：需求 1 & 4。
    await openBefore!(
      {
        request: {
          agentId: "active-same-1",
          workspaceId: "ws-1",
          provider: "codex",
          cwd: "/repo/app",
          reason: "history",
          purpose: "history",
          title: "Active Same",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo },
    );
    // 再测试 reason="resume" + purpose="history" 组合同样不得误判为切换；影响范围：需求 1。
    await openBefore!(
      {
        request: {
          agentId: "active-same-1",
          workspaceId: "ws-1",
          provider: "codex",
          cwd: "/repo/app",
          reason: "resume",
          purpose: "history",
          title: "Active Same",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo },
    );

    // 4) 同 provider 下的正常 resume 与 refresh 不得误清除 pendingArchives 或 pendingInitialPrompt；影响范围：需求 4。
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
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo },
      );
    }

    // 读取最新状态验证全部待办与定时器完好无损；影响范围：本用例断言。
    const keptState = (await store.getAgentState("active-same-1")) as unknown as {
      handoffDone: boolean;
      lastProvider?: string;
      lastCompactedTurnId?: string;
      pendingInitialPrompt?: { successorId: string };
    };
    assert.equal(keptState.lastProvider, "antigravity");
    assert.equal(keptState.handoffDone, true);
    assert.equal(keptState.lastCompactedTurnId, "t-comp-1");
    assert.equal(keptState.pendingInitialPrompt?.successorId, "succ-keep-1");
    assert.ok(await store.getPendingArchive("active-same-1"), "pendingArchive must remain on history/same-provider open");
    assert.equal(scheduler.has("active-same-1"), true);

    cleanup();
  });

  it("clears pendingArchives, pendingInitialPrompt, handoffDone, and lastCompactedTurnId on native switch via agent.open.before (including legacy state.json)", async () => {
    // 测试目标：覆盖条件 (a) lastProvider 变更与条件 (b) 老 state.json 兼容（reason==="create" 且非 history）；影响范围：需求 1/2/3/4。
    const store = await makeTempStore();
    // 固定当前时钟；影响范围：本用例。
    const nowMs = new Date("2026-12-03T01:30:00.000Z").getTime();
    // 创建可控调度器；影响范围：本用例。
    const scheduler = new ArchiveScheduler({
      now: () => new Date(nowMs),
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => undefined,
    });
    // 预置两个会话：known-switch 具备 lastProvider，legacy-switch 模拟升级前无 lastProvider/sourceProvider 的老 state.json，legacy-resume 模拟老 state.json 同 provider resume；影响范围：本用例。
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
    // 写入预置老格式 state.json；影响范围：本用例。
    await fs.writeFile(store.stateFilePath, JSON.stringify(legacySeed, null, 2), "utf8");

    // 预置内存定时器；影响范围：验证 open.before 立即取消内存定时器。
    scheduler.schedule("known-switch", nowMs + 10_000, () => undefined);
    scheduler.schedule("legacy-switch", nowMs + 10_000, () => undefined);
    scheduler.schedule("legacy-only-archive", nowMs + 10_000, () => undefined);
    scheduler.schedule("legacy-resume", nowMs + 60_000, () => undefined);

    // 构造各会话与旧 successor mock（先挂载时注意不触发 overdue 归档以免干扰前置清理验证，故设空 paseo 延后到测试后验证）；影响范围：本用例。
    const { hooks, cleanup } = mountTestPlugin(store, { scheduler, now: () => new Date(nowMs) });
    const openBefore = hooks.get("agent.open.before");
    assert.ok(openBefore);

    // 准备不带 overdue 的空 paseo，先专心测试 open.before 前置清理；影响范围：本用例。
    const { paseo: emptyPaseo } = createMockPaseo();

    // (a) 已知 lastProvider="antigravity" 经原生切换至 "codex"（reason="create", purpose="interactive"）；影响范围：需求 1a/2/3。
    await openBefore!(
      {
        request: {
          agentId: "known-switch",
          workspaceId: "ws-1",
          provider: "codex",
          cwd: "/repo/app",
          reason: "create",
          purpose: "interactive",
          title: "Known Switch",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: emptyPaseo },
    );

    // (b1) 老 state.json 已有 agents[id] 但无 lastProvider，收到 reason="create" 非 history；影响范围：需求 1b/2/3。
    await openBefore!(
      {
        request: {
          agentId: "legacy-switch",
          workspaceId: "ws-1",
          provider: "codex",
          cwd: "/repo/app",
          reason: "create",
          purpose: "interactive",
          title: "Legacy Switch",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: emptyPaseo },
    );

    // (b2) 老 state.json 仅 pendingArchives[id] 存在，收到 reason="create" 非 history；影响范围：需求 1b/2。
    await openBefore!(
      {
        request: {
          agentId: "legacy-only-archive",
          workspaceId: "ws-1",
          provider: "codex",
          cwd: "/repo/app",
          reason: "create",
          purpose: "interactive",
          title: "Legacy Only Archive",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: emptyPaseo },
    );

    // (b3) 老 state.json 无 lastProvider，但只是普通 resume 打开：绝不可误清 pendingArchives/pendingInitialPrompt；影响范围：需求 4。
    await openBefore!(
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
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: emptyPaseo },
    );

    // 校验三个切换会话的 pendingArchives 与内存定时器已被全部清理；影响范围：需求 2。
    assert.equal(await store.getPendingArchive("known-switch"), null);
    assert.equal(await store.getPendingArchive("legacy-switch"), null);
    assert.equal(await store.getPendingArchive("legacy-only-archive"), null);
    assert.equal(scheduler.has("known-switch"), false);
    assert.equal(scheduler.has("legacy-switch"), false);
    assert.equal(scheduler.has("legacy-only-archive"), false);

    // 校验三个切换会话的 pendingInitialPrompt 已清除、handoffDone=false、lastCompactedTurnId=undefined、lastProvider="codex"；影响范围：需求 3。
    for (const id of ["known-switch", "legacy-switch", "legacy-only-archive"]) {
      const rec = (await store.getAgentState(id)) as unknown as {
        handoffDone: boolean;
        lastProvider?: string;
        lastCompactedTurnId?: string;
        pendingInitialPrompt?: unknown;
      };
      assert.equal(rec.pendingInitialPrompt, undefined, `${id} pendingInitialPrompt must be cleared`);
      assert.equal(rec.handoffDone, false, `${id} handoffDone must be reset to false`);
      assert.equal(rec.lastCompactedTurnId, undefined, `${id} lastCompactedTurnId must be reset to undefined`);
      assert.equal(rec.lastProvider, "codex", `${id} lastProvider must be updated to codex`);
    }

    // 校验普通 resume 的老记录仅补充了 lastProvider，其余待办与定时器完好保留；影响范围：需求 4。
    const resumeRec = (await store.getAgentState("legacy-resume")) as unknown as {
      handoffDone: boolean;
      lastProvider?: string;
      pendingInitialPrompt?: { successorId: string };
    };
    assert.equal(resumeRec.lastProvider, "antigravity");
    assert.equal(resumeRec.handoffDone, true);
    assert.equal(resumeRec.pendingInitialPrompt?.successorId, "succ-old-resume");
    assert.ok(await store.getPendingArchive("legacy-resume"));
    assert.equal(scheduler.has("legacy-resume"), true);

    // 校验切换到新 provider 后若再次达到阈值，可正常发起新的 handoff 而不被旧状态阻塞；影响范围：需求 3。
    const switchedSnap: AgentSnapshotLike = {
      id: "known-switch",
      provider: "codex",
      model: "gpt-6.2-sol",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "Known Switch",
      currentModeId: "auto",
      lastUsage: { contextWindowUsedTokens: 305_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const switchedState: MockAgentState = {
      snapshot: switchedSnap,
      timeline: [makeTurnEntry(1, "t-new-1", { type: "user_message", text: "new provider turn" })],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };
    const oldSuccState: MockAgentState = {
      snapshot: { ...switchedSnap, id: "succ-old-known", provider: "antigravity", model: "gemini-4-neon" },
      timeline: [],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
      archiveCalls: 0,
    };
    const { paseo: turnPaseo, creations } = createMockPaseo({
      agents: { "known-switch": switchedState, "succ-old-known": oldSuccState },
    });
    await handleAgentTurnAfter(
      { store, getSettings: () => DEFAULT_SETTINGS, now: () => new Date(nowMs), scheduler },
      makeHookEvent(switchedSnap, "t-new-1"),
      turnPaseo,
    );
    // 确认未向旧 successor 重投，而是为新 provider 创建了新的接力会话；影响范围：需求 3。
    assert.equal(oldSuccState.sentMessages.length, 0);
    assert.equal(creations.length, 1);
    assert.equal(creations[0]!.config.provider, "codex/gpt-6.2-sol");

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
      handoffCreatedAt: "2026-12-03T01:10:00.000Z",
      scheduledAt: "2026-12-03T01:10:00.000Z",
    } as never);
    // 场景 A2：曾切换 A->B->A 使 snapshot.provider 仍为 "antigravity"，但时间线存在晚于归档登记时间的 provider_switch 条目；影响范围：需求 2。
    await store.upsertPendingArchive({
      oldAgentId: "exec-timeline-switch",
      successorId: "succ-a2",
      delayMinutes: 30,
      dueAt: nowMs - 5_000,
      createdAt: "2026-12-03T01:10:00.000Z",
      sourceProvider: "antigravity",
      handoffCreatedAt: "2026-12-03T01:10:00.000Z",
      scheduledAt: "2026-12-03T01:10:00.000Z",
    } as never);
    // 场景 A3：Handoff 登记前发生过 provider_switch（timestamp 早于 createdAt），Handoff 后未再切换；必须正常执行归档不误杀；影响范围：需求 2 & 4。
    await store.upsertPendingArchive({
      oldAgentId: "exec-pre-switch-ok",
      successorId: "succ-a3",
      delayMinutes: 30,
      dueAt: nowMs - 5_000,
      createdAt: "2026-12-03T01:10:00.000Z",
      sourceProvider: "codex",
      handoffCreatedAt: "2026-12-03T01:10:00.000Z",
      scheduledAt: "2026-12-03T01:10:00.000Z",
    } as never);
    // 场景 A4：两次 refresh() 之间发生 provider 切换竞争；影响范围：需求 2。
    await store.upsertPendingArchive({
      oldAgentId: "exec-race-switch",
      successorId: "succ-a4",
      delayMinutes: 30,
      dueAt: nowMs - 5_000,
      createdAt: "2026-12-03T01:10:00.000Z",
      sourceProvider: "antigravity",
      handoffCreatedAt: "2026-12-03T01:10:00.000Z",
      scheduledAt: "2026-12-03T01:10:00.000Z",
    } as never);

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

  it("persists sourceProvider, handoffCreatedAt, scheduledAt, and lastProvider during handoff creation", async () => {
    // 测试目标：验证正常 Handoff 落盘时准确写入 sourceProvider 与时间基准字段，供后续开关与兜底核验；影响范围：需求 1。
    const store = await makeTempStore();
    // 固定当前时钟；影响范围：本用例。
    const now = new Date("2026-12-03T04:00:00.000Z");
    // 构造调度器；影响范围：本用例。
    const scheduler = new ArchiveScheduler({ now: () => now });
    // 构造主会话且模拟首条 Prompt 投递失败以保留 pendingInitialPrompt；影响范围：本用例。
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
      onSend: async (id) => {
        if (id === "new-agent-1") {
          throw new Error("mock send failed to keep pendingInitialPrompt");
        }
      },
    });

    await handleAgentTurnAfter(
      {
        store,
        getSettings: () => ({ ...DEFAULT_SETTINGS, archiveOldMainOnHandoff: true, archiveDelayMinutes: 30 }),
        now: () => now,
        scheduler,
      },
      makeHookEvent(mainSnap, "t-persist"),
      paseo,
    );

    const agentState = (await store.getAgentState("main-persist-meta")) as unknown as {
      lastProvider?: string;
      pendingInitialPrompt?: { sourceProvider?: string; createdAt?: string };
    };
    const pendingArchive = (await store.getPendingArchive("main-persist-meta")) as unknown as {
      sourceProvider?: string;
      handoffCreatedAt?: string;
      scheduledAt?: string;
      createdAt?: string;
    } | null;

    assert.equal(agentState.lastProvider, "antigravity");
    assert.equal(agentState.pendingInitialPrompt?.sourceProvider, "antigravity");
    assert.equal(agentState.pendingInitialPrompt?.createdAt, now.toISOString());
    assert.ok(pendingArchive);
    assert.equal(pendingArchive!.sourceProvider, "antigravity");
    assert.equal(pendingArchive!.handoffCreatedAt, now.toISOString());
    assert.equal(pendingArchive!.scheduledAt, now.toISOString());

    scheduler.dispose();
  });
});
