import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AgentToolContext, AgentToolDefinition } from "@getpaseo/plugin/server";
import contributeServer from "../index.server";
import {
  ArchiveScheduler,
  MidTurnHandoffTracker,
  type AgentSnapshotLike,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
import {
  AUTO_ROUTE_ASTRA_FALLBACK_ENV_VAR,
  AUTO_ROUTE_ENV_VAR,
  CONTEXT_ROUTE_TOOL_NAME,
  ModelRouter,
  ROUTE_PROFILES,
  classifyAstraServiceUnavailability,
  contextRouteInputSchema,
  identifyAllowedProfile,
  isAutoRouteEnabled,
  parseLoopbackListenTarget,
  parseOwnerEndpointTarget,
  type LocalSwitchClientLike,
  type OpenBeforeRequestWithCapabilities,
  type InPlaceSwitchAgentProviderParams,
} from "../server/model-router";
import { HandoffStateStore } from "../server/state";
import { DEFAULT_SETTINGS, type ContextHandoffSettings } from "../shared/settings";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeLogCapture() {
  const info: string[] = [];
  const warn: string[] = [];
  const error: string[] = [];
  return {
    logs: { info, warn, error },
    logger: {
      info: (...args: unknown[]) => info.push(args.map(String).join(" ")),
      warn: (...args: unknown[]) => warn.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => error.push(args.map(String).join(" ")),
    },
  };
}

interface MockSessionState {
  snapshot: AgentSnapshotLike;
  timeline: Array<{ turnId?: string; seqStart?: number; item: Record<string, unknown> }>;
  sent: Array<{ text: string; options?: unknown }>;
  createdAgents: unknown[];
}

function createMockPaseo(options: {
  sessions: Record<string, MockSessionState>;
  providersAvailable?: Array<{ provider: string; available: boolean }>;
  codexModels?: Array<{ id: string; isSelectable?: boolean }>;
}) {
  const createdAgents: unknown[] = [];
  const paseo: PaseoServerLike = {
    agents: {
      ref(id: string) {
        const entry = options.sessions[id];
        return {
          get archivedAt() {
            return entry?.snapshot.archivedAt ?? null;
          },
          get activeTurn() {
            return entry?.snapshot.activeTurn ?? null;
          },
          get lastUsage() {
            return entry?.snapshot.lastUsage ?? null;
          },
          current() {
            return entry?.snapshot ?? null;
          },
          async refresh() {
            return entry ? { agent: { ...entry.snapshot } } : null;
          },
          async commands() {
            return { commands: [] };
          },
          timeline: {
            async refetch() {
              return {
                epoch: "ep-1",
                entries: (entry?.timeline ?? []) as never[],
              };
            },
            async append() {
              return { seq: 1, epoch: "ep-1" };
            },
          },
          async send(text, sendOpts) {
            entry?.sent.push({ text, options: sendOpts });
          },
          async archive() {
            if (entry) entry.snapshot.archivedAt = new Date().toISOString();
          },
        };
      },
      async create(opts) {
        createdAgents.push(opts);
        return { id: `successor-${createdAgents.length}` };
      },
    },
    workspaces: {
      ref() {
        return {
          agents: {
            async create(opts) {
              createdAgents.push(opts);
              return { id: `successor-${createdAgents.length}` };
            },
          },
        };
      },
    },
    providers: {
      async listAvailable() {
        return { providers: options.providersAvailable ?? [] };
      },
      async listModels(provider: string) {
        if (provider === "codex" && options.codexModels) {
          return { models: options.codexModels };
        }
        return { models: [] };
      },
    },
  };
  return { paseo, createdAgents };
}

function makeOpenRequest(
  overrides: Partial<OpenBeforeRequestWithCapabilities> = {},
): OpenBeforeRequestWithCapabilities {
  return {
    agentId: "main-1",
    workspaceId: "ws-1",
    provider: "antigravity",
    cwd: "/repo/app",
    reason: "create",
    purpose: "interactive",
    title: "Main Controller",
    background: false,
    labels: {},
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
    capabilities: {
      tools: true,
      disabledTools: [],
      appendSystemPrompt: true,
      mcpServers: true,
    },
    ...overrides,
  };
}

async function mountPlugin(options?: {
  settings?: ContextHandoffSettings;
  env?: NodeJS.ProcessEnv;
  paseoHome?: string;
  paseoConfigPath?: string;
  skipLocalCredential?: boolean;
  switchCalls?: Array<{ agentId: string; params: InPlaceSwitchAgentProviderParams; target: string; hasLocalCredential?: boolean }>;
  switchError?: Error;
  queued?: () => boolean;
  onClientCreated?: (client: { closed: boolean; target: string; hasLocalCredential: boolean }) => void;
  holdConnect?: Promise<void>;
  nowMs?: () => number;
}) {
  const dir = await makeTempDir("ch-model-router-");
  const paseoHome = options?.paseoHome ?? path.join(dir, "paseo-home");
  await fs.mkdir(paseoHome, { recursive: true });
  if (!options?.skipLocalCredential) {
    await fs.writeFile(path.join(paseoHome, "local-credential"), "secret-local-token-xyz\n", "utf8");
  }

  const store = new HandoffStateStore(path.join(dir, "plugin-data"));
  const { logger, logs } = makeLogCapture();
  const hooks = new Map<string, (payload: unknown, ctx: { paseo: PaseoServerLike }) => Promise<unknown>>();
  const switchCalls = options?.switchCalls ?? [];
  const scheduler = new ArchiveScheduler({ now: () => new Date(options?.nowMs ? options.nowMs() : 1_700_000_000_000) });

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
      logger,
      env: options?.env ?? { [AUTO_ROUTE_ENV_VAR]: "1" },
      thresholdEnvFile: null,
      paseoHome,
      paseoConfigPath: options?.paseoConfigPath,
      now: () => new Date(options?.nowMs ? options.nowMs() : 1_700_000_000_000),
      createSwitchClient: ({
        target,
        localCredential,
      }: {
        target: string;
        localCredential?: () => Promise<string | undefined>;
      }): LocalSwitchClientLike => {
        const hasLocalCredential = typeof localCredential === "function";
        const tracker = { closed: false, target, hasLocalCredential };
        options?.onClientCreated?.(tracker);
        return {
          async connect() {
            if (localCredential) await localCredential();
            if (options?.holdConnect) await options.holdConnect;
          },
          async queued() { return options?.queued?.() ?? false; },
          async switchAgentProvider(agentId, params) {
            if (options?.switchError) throw options.switchError;
            switchCalls.push({ agentId, params, target, hasLocalCredential });
            return {
              agent: { id: agentId, provider: params.provider, model: params.model },
              deliveryStatus: "queued",
            };
          },
          async close() {
            tracker.closed = true;
          },
        };
      },
    },
  );

  // 等待 contribute 启动时的 settingsHandle.read() 预读完成，确保 cachedSettings 与注入一致。
  await Promise.resolve();
  await Promise.resolve();

  return { dir, paseoHome, store, hooks, logs, switchCalls, cleanup };
}

function makeToolCtx(agent: Partial<AgentToolContext["agent"]>, paseo: PaseoServerLike): AgentToolContext {
  return {
    agent: {
      id: "main-1",
      workspaceId: "ws-1",
      parentAgentId: null,
      provider: "antigravity",
      cwd: "/repo/app",
      title: "Main Controller",
      background: false,
      metadata: {},
      ...agent,
    },
    paseo: paseo as unknown as AgentToolContext["paseo"],
    signal: new AbortController().signal,
  };
}

describe("model-router: context_route tool, guardrails & Astra fallback", () => {
  it("validates loopback listen target strictly and rejects remote / URL / env-injected hosts", () => {
    assert.equal(parseLoopbackListenTarget("127.0.0.1:6767"), "127.0.0.1:6767");
    assert.equal(parseLoopbackListenTarget("192.168.0.1:6767,127.0.0.1:6767"), "127.0.0.1:6767");
    assert.equal(parseLoopbackListenTarget("127.0.0.1:6767,192.168.0.1:6767"), "127.0.0.1:6767");
    assert.equal(parseLoopbackListenTarget("localhost:7000"), "127.0.0.1:7000");
    assert.equal(parseLoopbackListenTarget("0.0.0.0:6767"), "127.0.0.1:6767");
    assert.equal(parseLoopbackListenTarget("[::1]:6767"), "[::1]:6767");
    assert.equal(parseLoopbackListenTarget("[::]:6767"), "[::1]:6767");

    for (const bad of [
      "10.0.0.5:6767",
      "evil.example.com:6767",
      "wss://127.0.0.1:6767",
      "ssh://user@127.0.0.1:22",
      "127.0.0.1:0",
      "127.0.0.1:99999",
      "127.0.0.1",
      "",
    ]) {
      assert.throws(() => parseLoopbackListenTarget(bad), `must reject ${bad}`);
    }
  });

  it("rejects extra/forbidden input keys via strict schema (agentId, modeId, model, permissions)", () => {
    assert.equal(
      contextRouteInputSchema.safeParse({ route: "heavy", handoff: "go", agentId: "other" }).success,
      false,
    );
    assert.equal(
      contextRouteInputSchema.safeParse({ route: "heavy", handoff: "go", modeId: "full-access" }).success,
      false,
    );
    assert.equal(
      contextRouteInputSchema.safeParse({ route: "heavy", handoff: "go", model: "gpt-5.4" }).success,
      false,
    );
    assert.equal(
      contextRouteInputSchema.safeParse({ route: "heavy", handoff: "go", permissions: "admin" }).success,
      false,
    );
    assert.equal(
      contextRouteInputSchema.safeParse({ route: "heavy", handoff: "深挖跨模块并发竞态" }).success,
      true,
    );
  });

  it("disables cross-model auto-routing by default when AGENT_CTX_AUTO_ROUTE is unset while keeping same-family in-place switch working", async (t) => {
    // 1) isAutoRouteEnabled 仅在显式 1/true/on/yes 时启用，未设置或其余值均为关闭
    for (const raw of [undefined, "", "   ", "0", "false", "off", "no", "2", "enabled"]) {
      const env: NodeJS.ProcessEnv = raw === undefined ? {} : { [AUTO_ROUTE_ENV_VAR]: raw };
      assert.equal(isAutoRouteEnabled(env), false, `expected disabled for ${JSON.stringify(raw)}`);
    }
    for (const raw of ["1", "true", "TRUE", " on ", "yes", "Yes"]) {
      assert.equal(isAutoRouteEnabled({ [AUTO_ROUTE_ENV_VAR]: raw }), true, `expected enabled for ${JSON.stringify(raw)}`);
    }

    // 2) 未设置 AGENT_CTX_AUTO_ROUTE 时，open.before 不注入 context_route / 提示词，turn.after 不触发回切与降级
    const switchCalls: Array<{ agentId: string; params: InPlaceSwitchAgentProviderParams; target: string }> = [];
    const { hooks, cleanup } = await mountPlugin({ env: {}, switchCalls });
    t.after(cleanup);
    const openBefore = hooks.get("agent.open.before")!;
    const turnAfter = hooks.get("agent.turn.after")!;

    const neonSession: MockSessionState = {
      snapshot: {
        id: "main-neon-default",
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: "/repo/app",
        title: "Main Neon",
        currentModeId: "default",
        effectiveThinkingOptionId: "xhigh",
        activeTurn: { turnId: "t-neon" },
        archivedAt: null,
      },
      timeline: [],
      sent: [],
      createdAgents: [],
    };
    const astraSession: MockSessionState = {
      snapshot: {
        id: "main-astra-default",
        provider: "codex",
        model: "gpt-6.3-astra",
        cwd: "/repo/app",
        title: "Main Astra",
        currentModeId: "full-access",
        effectiveThinkingOptionId: "high",
        activeTurn: null,
        archivedAt: null,
      },
      timeline: [
        { turnId: "t-daily", item: { type: "user_message", text: "普通日常问答" } },
        { turnId: "t-daily", item: { type: "assistant_message", text: "切回 Gemini 4 Neon，接续新的日常任务。" } },
        { turnId: "t-fail", item: { type: "user_message", text: "继续处理" } },
      ],
      sent: [],
      createdAgents: [],
    };
    const { paseo } = createMockPaseo({
      sessions: { "main-neon-default": neonSession, "main-astra-default": astraSession },
      providersAvailable: [
        { provider: "antigravity", available: true },
        { provider: "better-paseo-antigravity", available: true },
        { provider: "codex", available: true },
      ],
    });

    assert.equal(
      await openBefore({ request: makeOpenRequest({ agentId: "main-neon-default", provider: "antigravity" }) }, { paseo }),
      undefined,
    );
    assert.equal(
      await openBefore({ request: makeOpenRequest({ agentId: "main-astra-default", provider: "codex" }) }, { paseo }),
      undefined,
    );

    const astraAgent = makeToolCtx({ id: "main-astra-default", provider: "codex" }, paseo).agent;
    await turnAfter({ agent: astraAgent, turnId: "t-daily", outcome: { kind: "completed" } }, { paseo });
    await turnAfter(
      { agent: astraAgent, turnId: "t-fail", outcome: { kind: "failed", error: { message: "MODEL_NOT_ROUTABLE: gpt-6.3-astra" } } },
      { paseo },
    );
    assert.equal(switchCalls.length, 0);

    // 3) 若 executeTool 被意外直接调用，明确提示 GPT 跨模型路由已停用、主控保持 Gemini Neon
    const dir = await makeTempDir("ch-default-off-router-");
    await fs.writeFile(path.join(dir, "local-credential"), "tok-default-off\n", "utf8");
    const directSwitches: InPlaceSwitchAgentProviderParams[] = [];
    const router = new ModelRouter({
      store: new HandoffStateStore(path.join(dir, "data")),
      getSettings: () => DEFAULT_SETTINGS,
      getCachedSettings: () => DEFAULT_SETTINGS,
      env: {},
      thresholdEnvFile: null,
      paseoHome: dir,
      createSwitchClient: () => ({
        async connect() {},
        async switchAgentProvider(agentId, params) {
          directSwitches.push(params);
          return { agent: { id: agentId, provider: params.provider, model: params.model }, deliveryStatus: "queued" };
        },
        async close() {},
      }),
    });
    t.after(() => router.dispose());

    const toolRes = await router.tool.execute(
      { route: "heavy", handoff: "尝试切 GPT" },
      makeToolCtx({ id: "main-neon-default", provider: "antigravity" }, paseo),
    );
    assert.equal(toolRes.isError, true);
    assert.equal((toolRes.structuredContent as { code?: string }).code, "auto_route_disabled");
    assert.match(toolRes.text ?? "", /GPT.*停用/);
    assert.match(toolRes.text ?? "", /Gemini Neon/);
    assert.equal(directSwitches.length, 0);

    // 4) 同族上下文超限原地交接（antigravity -> better-paseo-antigravity）在默认关闭跨模型路由时不受影响
    const inPlaceRes = await router.executeInPlaceHandoffSwitch(
      "main-neon-default",
      {
        provider: "better-paseo-antigravity",
        model: "gemini-4-neon",
        modeId: "default",
        thinkingOptionId: "xhigh",
        activeTurnBehavior: "queue",
        messageId: "handoff-inplace-1",
        text: "同族原地交接摘要",
      },
      {
        fromProvider: "antigravity",
        sourceTurnId: "t-neon",
        canDispatch: async () => true,
      },
    );
    assert.equal(inPlaceRes.ok, true);
    assert.equal(directSwitches.length, 1);
    assert.equal(directSwitches[0]!.provider, "better-paseo-antigravity");
  });

  it("injects context_route on eligible top-level open, keeps original flow & logs diagnostics when tools unavailable", async () => {
    const { hooks, logs, cleanup } = await mountPlugin();
    try {
      const openBefore = hooks.get("agent.open.before")!;
      const { paseo } = createMockPaseo({ sessions: {} });

      // 1) 合格顶层会话注入 context_route
      const injected = (await openBefore({ request: makeOpenRequest() }, { paseo })) as OpenBeforeRequestWithCapabilities;
      assert.ok(injected);
      assert.equal(injected.tools.length, 1);
      assert.equal(injected.tools[0]!.name, CONTEXT_ROUTE_TOOL_NAME);

      // 2) capabilities.tools=false 或 disabledTools 含 context_route 时跳过并留诊断日志
      const noCap = await openBefore(
        {
          request: makeOpenRequest({
            capabilities: { tools: false, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
          }),
        },
        { paseo },
      );
      assert.equal(noCap, undefined);
      assert.ok(logs.info.some((l) => l.includes("capabilities.tools=false")));

      const disabled = await openBefore(
        {
          request: makeOpenRequest({
            capabilities: { tools: true, disabledTools: [CONTEXT_ROUTE_TOOL_NAME], appendSystemPrompt: true, mcpServers: true },
          }),
        },
        { paseo },
      );
      assert.equal(disabled, undefined);
      assert.ok(logs.info.some((l) => l.includes("disabled=true")));

      // 3) 子 Agent / background / history / 非目标 provider 一律不注入
      assert.equal(
        await openBefore({ request: makeOpenRequest({ labels: { "paseo.session-role": "subagent" } }) }, { paseo }),
        undefined,
      );
      assert.equal(await openBefore({ request: makeOpenRequest({ background: true }) }, { paseo }), undefined);
      assert.equal(await openBefore({ request: makeOpenRequest({ purpose: "history" }) }, { paseo }), undefined);
      assert.equal(await openBefore({ request: makeOpenRequest({ provider: "claude" }) }, { paseo }), undefined);
    } finally {
      cleanup();
    }
  });

  it("routes Neon xhigh <-> Astra high with same ID, fixed codex:full-access / antigravity:default, follow-up guard & dedup", async () => {
    const switchCalls: Array<{ agentId: string; params: InPlaceSwitchAgentProviderParams; target: string }> = [];
    const { hooks, logs, cleanup } = await mountPlugin({ switchCalls });
    try {
      const openBefore = hooks.get("agent.open.before")!;
      const turnAfter = hooks.get("agent.turn.after")!;

      const session: MockSessionState = {
        snapshot: {
          id: "main-1",
          provider: "antigravity",
          model: "gemini-4-neon",
          cwd: "/repo/app",
          title: "Main",
          currentModeId: "full-access",
          effectiveThinkingOptionId: "xhigh",
          activeTurn: { turnId: "t-1" },
          lastUsage: { contextWindowUsedTokens: 30_000 },
          archivedAt: null,
        },
        timeline: [],
        sent: [],
        createdAgents: [],
      };
      const { paseo } = createMockPaseo({ sessions: { "main-1": session } });

      const opened = (await openBefore({ request: makeOpenRequest() }, { paseo })) as OpenBeforeRequestWithCapabilities;
      const tool: AgentToolDefinition = opened.tools[0]!;

      // 1) continue 不切换
      const contRes = await tool.execute({ route: "continue" }, makeToolCtx({}, paseo));
      assert.equal(contRes.isError, undefined);
      assert.equal(switchCalls.length, 0);

      Object.assign(session.snapshot, { pendingPermissions: [{id:"p"}] });
      assert.equal((await tool.execute({ route:"heavy", handoff:"hold" },makeToolCtx({}, paseo))).isError,true);
      assert.equal(switchCalls.length,0);
      Object.assign(session.snapshot, { pendingPermissions: [] });
      // 2) Neon(full-access) -> Astra：按重度主控配置使用 full-access，且脱敏 handoff 凭据
      const heavyRes = await tool.execute(
        { route: "heavy", handoff: "排查竞态 Authorization: Bearer secret-abc-12345678", reason: "complex" },
        makeToolCtx({}, paseo),
      );
      assert.equal(heavyRes.isError, undefined);
      assert.equal((heavyRes.structuredContent as { modeId: string }).modeId, "full-access");
      assert.match(heavyRes.text ?? "", /mode=full-access/);
      assert.equal(switchCalls.length, 1);
      assert.equal(switchCalls[0]!.agentId, "main-1");
      assert.equal(switchCalls[0]!.target, "127.0.0.1:6767");
      assert.equal(switchCalls[0]!.params.provider, "codex");
      assert.equal(switchCalls[0]!.params.model, "gpt-6.3-astra");
      assert.equal(switchCalls[0]!.params.modeId, "full-access");
      assert.equal(switchCalls[0]!.params.thinkingOptionId, "high");
      assert.equal(switchCalls[0]!.params.activeTurnBehavior, "queue");
      assert.ok(!switchCalls[0]!.params.text.includes("secret-abc-12345678"));
      assert.ok(switchCalls[0]!.params.text.includes("[REDACTED]"));
      assert.ok(!logs.info.join("\n").includes("secret-local-token-xyz"));

      // 3) 同回合重复调用必须去重，禁止重复投递
      const dupRes = await tool.execute({ route: "heavy", handoff: "再次触发" }, makeToolCtx({}, paseo));
      assert.equal(dupRes.isError, undefined);
      assert.equal(switchCalls.length, 1);
      assert.equal((dupRes.structuredContent as { action?: string }).action, "already_queued");

      session.snapshot.activeTurn = { turnId:"t-new" };
      const withdrawn = await tool.execute({route:"heavy",handoff:"new request"},makeToolCtx({},paseo));
      assert.equal(withdrawn.isError,true);
      assert.equal(switchCalls.length,1);
      session.snapshot.activeTurn = { turnId:"t-1" };
      // 4) 模拟源回合结束 + 宿主原生切换打开 codex + Astra 回合完成
      await turnAfter(
        {
          agent: { id: "main-1", workspaceId: "ws-1", parentAgentId: null, provider: "antigravity", cwd: "/repo/app", title: "Main", background: false, metadata: {} },
          turnId: "t-1",
          outcome: { kind: "completed" },
        },
        { paseo },
      );
      await openBefore({ request: makeOpenRequest({ provider: "codex" }) }, { paseo });
      session.snapshot.provider = "codex";
      session.snapshot.model = "gpt-6.3-astra";
      session.snapshot.currentModeId = "full-access";
      session.snapshot.effectiveThinkingOptionId = "high";
      session.snapshot.activeTurn = null;
      await turnAfter(
        {
          agent: { id: "main-1", workspaceId: "ws-1", parentAgentId: null, provider: "codex", cwd: "/repo/app", title: "Main", background: false, metadata: {} },
          turnId: "t-2",
          outcome: { kind: "completed" },
        },
        { paseo },
      );

      // 5) 在 Astra 上续问调用 daily（未设 newIndependentTask=true）应保持 Astra，不反复切换
      session.snapshot.activeTurn = { turnId: "t-3" };
      const stayRes = await tool.execute(
        { route: "daily", handoff: "继续追问上一个问题" },
        makeToolCtx({ provider: "codex" }, paseo),
      );
      assert.equal(stayRes.isError, undefined);
      assert.equal(switchCalls.length, 1);
      assert.equal((stayRes.structuredContent as { reason?: string }).reason, "follow_up_stays_on_heavy");
      assert.ok(stayRes.text?.includes("GPT-6.3 Astra (high)"), stayRes.text);

      // 6) 显式新独立日常任务（newIndependentTask=true）切回 Neon，只映射 antigravity:default
      const backRes = await tool.execute(
        { route: "daily", newIndependentTask: true, handoff: "开始新的日常文档整理任务" },
        makeToolCtx({ provider: "codex" }, paseo),
      );
      assert.equal(backRes.isError, undefined);
      assert.equal(switchCalls.length, 2);
      assert.equal(switchCalls[1]!.params.provider, "antigravity");
      assert.equal(switchCalls[1]!.params.model, "gemini-4-neon");
      assert.equal(switchCalls[1]!.params.modeId, "default");
      assert.equal(switchCalls[1]!.params.thinkingOptionId, "xhigh");
    } finally {
      cleanup();
    }
  });

  it("blocks subagent, helper, read-only mode, manual other model/thinking, threshold & pending conflicts, and rollback env switch", async () => {
    const switchCalls: Array<{ agentId: string; params: InPlaceSwitchAgentProviderParams; target: string }> = [];
    const env: NodeJS.ProcessEnv = { [AUTO_ROUTE_ENV_VAR]: "1" };
    const { hooks, store, cleanup } = await mountPlugin({ switchCalls, env });
    try {
      const openBefore = hooks.get("agent.open.before")!;
      const session: MockSessionState = {
        snapshot: {
          id: "main-1",
          provider: "antigravity",
          model: "gemini-4-neon",
          cwd: "/repo/app",
          title: "Main",
          currentModeId: "default",
          effectiveThinkingOptionId: "xhigh",
          lastUsage: { contextWindowUsedTokens: 10_000 },
          archivedAt: null,
          activeTurn: { turnId: "t-1" },
        },
        timeline: [],
        sent: [],
        createdAgents: [],
      };
      const { paseo } = createMockPaseo({ sessions: { "main-1": session } });
      const opened = (await openBefore({ request: makeOpenRequest() }, { paseo })) as OpenBeforeRequestWithCapabilities;
      const tool = opened.tools[0]!;

      // 只读 plan 模式拒绝
      session.snapshot.currentModeId = "plan";
      let res = await tool.execute({ route: "heavy", handoff: "test" }, makeToolCtx({}, paseo));
      assert.equal(res.isError, true);
      assert.equal((res.structuredContent as { code?: string }).code, "readonly_or_unsupported_mode");
      session.snapshot.currentModeId = "default";

      // 手动选择其他模型或非 xhigh 思考档位拒绝
      session.snapshot.model = "gemini-4-hydrogen";
      res = await tool.execute({ route: "heavy", handoff: "test" }, makeToolCtx({}, paseo));
      assert.equal(res.isError, true);
      assert.equal((res.structuredContent as { code?: string }).code, "unsupported_current_profile");
      session.snapshot.model = "gemini-4-neon";
      session.snapshot.effectiveThinkingOptionId = "high";
      res = await tool.execute({ route: "heavy", handoff: "test" }, makeToolCtx({}, paseo));
      assert.equal(res.isError, true);
      assert.equal((res.structuredContent as { code?: string }).code, "unsupported_current_profile");
      session.snapshot.effectiveThinkingOptionId = "xhigh";

      // 子 Agent 拒绝
      res = await tool.execute({ route: "heavy", handoff: "test" }, makeToolCtx({ parentAgentId: "parent-0" }, paseo));
      assert.equal(res.isError, true);
      assert.equal((res.structuredContent as { code?: string }).code, "subagent_forbidden");

      // 达到 threshold handoff 阈值拒绝冲突
      session.snapshot.lastUsage = { contextWindowUsedTokens: DEFAULT_SETTINGS.mainHandoffTokens };
      res = await tool.execute({ route: "heavy", handoff: "test" }, makeToolCtx({}, paseo));
      assert.equal(res.isError, true);
      assert.equal((res.structuredContent as { code?: string }).code, "conflict_context_threshold");
      session.snapshot.lastUsage = { contextWindowUsedTokens: 10_000 };

      // 存在 pendingArchive 拒绝冲突
      await store.upsertPendingArchive({
        oldAgentId: "main-1",
        successorId: "succ-1",
        delayMinutes: 30,
        dueAt: null,
        createdAt: new Date().toISOString(),
      });
      res = await tool.execute({ route: "heavy", handoff: "test" }, makeToolCtx({}, paseo));
      assert.equal(res.isError, true);
      assert.equal((res.structuredContent as { code?: string }).code, "conflict_pending_archive");
      await store.removePendingArchive("main-1");

      // 回滚开关 AGENT_CTX_AUTO_ROUTE=0 立即禁用工具注入与执行
      env[AUTO_ROUTE_ENV_VAR] = "0";
      assert.equal(await openBefore({ request: makeOpenRequest() }, { paseo }), undefined);
      res = await tool.execute({ route: "heavy", handoff: "test" }, makeToolCtx({}, paseo));
      assert.equal(res.isError, true);
      assert.equal((res.structuredContent as { code?: string }).code, "auto_route_disabled");
      assert.equal(switchCalls.length, 0);
    } finally {
      cleanup();
    }
  });

  it("downgrades Astra once to Neon on confirmed service unavailability, distinguishes business & usage errors, avoids auto-retry conflict & prevents loops", async () => {
    assert.equal(classifyAstraServiceUnavailability("Error: billing limit reached", "provider_error"), "confirmed_hard");
    assert.equal(classifyAstraServiceUnavailability("GET /orders returned 429 Too Many Requests"), "not_unavailable");
    // 分类单测：区分服务不可用 vs 业务报错 vs 余额/usage
    assert.equal(classifyAstraServiceUnavailability("MODEL_NOT_ROUTABLE: gpt-6.3-astra"), "confirmed_hard");
    assert.equal(classifyAstraServiceUnavailability("ACP process exited (1)"), "confirmed_hard");
    assert.equal(classifyAstraServiceUnavailability("503 Service Unavailable"), "outage_candidate");
    assert.equal(classifyAstraServiceUnavailability("400 Bad Request: invalid parameter"), "not_unavailable");
    assert.equal(classifyAstraServiceUnavailability("TypeError: cannot read property"), "not_unavailable");
    for (const msg of ["Error: insufficient_quota. credit balance is too low", "HTTP 429 Too Many Requests", "401 Unauthorized", "HTTP 402 Payment Required", "invalid_api_key"]) {
      assert.equal(classifyAstraServiceUnavailability(msg), "confirmed_hard", msg);
    }
    for (const msg of ["weekly remaining 0%", "业务接口 429 Too Many Requests", "tool execution failed: HTTP 401 Unauthorized"]) {
      assert.equal(classifyAstraServiceUnavailability(msg), "not_unavailable", msg);
    }
    assert.equal(classifyAstraServiceUnavailability("context_length_exceeded"), "not_unavailable");

    const switchCalls: Array<{ agentId: string; params: InPlaceSwitchAgentProviderParams; target: string }> = [];
    const env: NodeJS.ProcessEnv = { [AUTO_ROUTE_ENV_VAR]: "1" };
    const { hooks, cleanup } = await mountPlugin({ switchCalls, env });
    try {
      const openBefore = hooks.get("agent.open.before")!;
      const turnAfter = hooks.get("agent.turn.after")!;

      const session: MockSessionState = {
        snapshot: {
          id: "main-astra",
          provider: "codex",
          model: "gpt-6.3-astra",
          cwd: "/repo/app",
          title: "Main Astra",
          currentModeId: "auto",
          effectiveThinkingOptionId: "high",
          lastUsage: { contextWindowUsedTokens: 40_000 },
          archivedAt: null,
          activeTurn: null,
        },
        timeline: [{ turnId: "t-fail-1", item: { type: "user_message", text: "refactor" } }],
        sent: [],
        createdAgents: [],
      };
      const providersAvailable = [
        { provider: "codex", available: true },
        { provider: "antigravity", available: true },
      ];
      const { paseo } = createMockPaseo({
        sessions: { "main-astra": session },
        providersAvailable,
      });

      const makeFailedEvent = (turnId: string, message: string, code?: string): TurnAfterEvent => ({
        agent: {
          id: "main-astra",
          workspaceId: "ws-1",
          parentAgentId: null,
          provider: "codex",
          cwd: "/repo/app",
          title: "Main Astra",
          background: false,
          metadata: {},
        },
        turnId,
        outcome: { kind: "failed", error: { message, ...(code ? { code } : {}) } },
      });

      // 1) 业务报错与余额展示绝不降级
      await turnAfter(makeFailedEvent("t-fail-1", "400 Bad Request: invalid tool schema"), { paseo });
      await turnAfter(makeFailedEvent("t-fail-1", "业务接口 429 Too Many Requests"), { paseo });
      assert.equal(switchCalls.length, 0);

      // 2) auto-retry 正在重试（BackingOff）时 503 不降级，避免冲突
      session.timeline.push({
        turnId: "t-fail-1",
        item: { type: "plugin", kind: "auto-retry-status", data: { status: "BackingOff" } },
      });
      await turnAfter(makeFailedEvent("t-fail-1", "503 Service Unavailable"), { paseo });
      assert.equal(switchCalls.length, 0);

      // 3) 确认服务不可用（auto-retry Exhausted + 503）单次降级至 Neon (antigravity:default)
      session.timeline.push({
        turnId: "t-fail-1",
        item: { type: "plugin", kind: "auto-retry-status", data: { status: "Exhausted" } },
      });
      await turnAfter(makeFailedEvent("t-fail-1", "503 Service Unavailable"), { paseo });
      assert.equal(switchCalls.length, 1);
      assert.equal(switchCalls[0]!.params.provider, "antigravity");
      assert.equal(switchCalls[0]!.params.model, "gemini-4-neon");
      assert.equal(switchCalls[0]!.params.modeId, "default");
      assert.equal(switchCalls[0]!.params.thinkingOptionId, "xhigh");
      assert.equal(switchCalls[0]!.params.activeTurnBehavior, "queue");

      // 4) 同一故障周期内再次失败绝不重复投递/循环降级
      session.timeline.push({ turnId: "t-fail-2", item: { type: "user_message", text: "retry" } });
      await turnAfter(makeFailedEvent("t-fail-2", "MODEL_NOT_ROUTABLE"), { paseo });
      assert.equal(switchCalls.length, 1);

      // 5) 降级后的 Neon 承接回合中若尝试立即切回 Astra，被防循环冷却拦截
      await openBefore({ request: makeOpenRequest({ agentId: "main-astra", provider: "antigravity" }) }, { paseo });
      session.snapshot.provider = "antigravity";
      session.snapshot.model = "gemini-4-neon";
      session.snapshot.currentModeId = "default";
      session.snapshot.effectiveThinkingOptionId = "xhigh";
      session.snapshot.activeTurn = { turnId: "t-neon-1" };
      const opened = (await openBefore(
        { request: makeOpenRequest({ agentId: "main-astra", provider: "antigravity" }) },
        { paseo },
      )) as OpenBeforeRequestWithCapabilities;
      const bounceRes = await opened.tools[0]!.execute(
        { route: "heavy", handoff: "立刻切回" },
        makeToolCtx({ id: "main-astra", provider: "antigravity" }, paseo),
      );
      assert.equal(bounceRes.isError, undefined);
      assert.equal((bounceRes.structuredContent as { reason?: string }).reason, "recent_astra_fallback_cooldown");
      assert.equal(switchCalls.length, 1);

      // 6) 独立回滚开关 AGENT_CTX_AUTO_ROUTE_ASTRA_FALLBACK=0 生效
      env[AUTO_ROUTE_ASTRA_FALLBACK_ENV_VAR] = "0";
      session.snapshot.provider = "codex";
      session.snapshot.model = "gpt-6.3-astra";
      session.snapshot.currentModeId = "auto";
      session.snapshot.effectiveThinkingOptionId = "high";
      session.snapshot.activeTurn = null;
      await turnAfter(
        {
          agent: makeFailedEvent("t-recover", "").agent,
          turnId: "t-recover",
          outcome: { kind: "completed" },
        },
        { paseo },
      );
      session.timeline.push({ turnId: "t-fail-3", item: { type: "user_message", text: "again" } });
      await turnAfter(makeFailedEvent("t-fail-3", "MODEL_NOT_ROUTABLE"), { paseo });
      assert.equal(switchCalls.length, 1);
    } finally {
      cleanup();
    }
  });

  it("clears a matching mid-turn cancellation on a queued source without another handoff", async t => {
    const {hooks,cleanup,switchCalls}=await mountPlugin();
    const session: MockSessionState = {
      snapshot:{id:"main-1",provider:"antigravity",model:"gemini-4-neon",effectiveThinkingOptionId:"xhigh",
        currentModeId:"default",cwd:"/repo",title:"test",activeTurn:{turnId:"src"}},timeline:[],sent:[],createdAgents:[]
    };
    const {paseo}=createMockPaseo({sessions:{"main-1":session}});
    const ctx=makeToolCtx({},paseo);
    try {
      const opened=await hooks.get("agent.open.before")!({request:makeOpenRequest()},{paseo}) as OpenBeforeRequestWithCapabilities;
      await opened.tools[0]!.execute({route:"heavy",handoff:"test"},ctx);
      t.mock.method(MidTurnHandoffTracker.prototype,"getPending",()=>({turnId:"src"}));
      const clear=t.mock.method(MidTurnHandoffTracker.prototype,"clearPending");
      await hooks.get("agent.turn.after")!({agent:ctx.agent,turnId:"src",outcome:{kind:"canceled",reason:"mid"}},{paseo});
      assert.equal(clear.mock.callCount(),1);
      assert.equal(switchCalls.length,1);
      assert.equal(session.sent.length,0);
    } finally {cleanup();}
  });

  it("consumes committed intent and can recover after a rejected queue request", async () => {
    const options: { switchError?: Error } = { switchError:new Error("queue held") };
    const {hooks,cleanup,store,switchCalls} = await mountPlugin(options);
    try {
      const session: MockSessionState = {
        snapshot:{id:"main-1", provider:"codex",model:"gpt-6.3-astra",effectiveThinkingOptionId:"high",
          currentModeId:"auto",cwd:"/repo",title:"test",activeTurn:null},timeline:[],sent:[],createdAgents:[]
      };
      const {paseo}=createMockPaseo({sessions:{"main-1":session}});
      const agent=makeToolCtx({provider:"codex"},paseo).agent;
      await store.updateAgentState("main-1",prev=>({...prev,lastProvider:"antigravity"}));
      await hooks.get("agent.open.before")!({request:makeOpenRequest({provider:"codex"})},{paseo});
      for(const turnId of ["blocked","held","next"]) {
        Object.assign(session.snapshot,{pendingPermissions:turnId==="blocked"?[{id:"approve"}]:[]});
        if(turnId==="next") delete options.switchError;
        session.timeline.push({turnId,item:{type:"user_message",text:"do work"}});
        await hooks.get("agent.turn.after")!({agent,turnId,outcome:{kind:"failed",error:{message:"Error: billing limit reached",code:"provider_error"}}},{paseo});
        assert.equal(switchCalls.length,turnId==="next"?1:0);
      }
    } finally {cleanup();}
  });

  it("accepts only a fresh assistant daily handoff with no tools or echoed directive",async()=>{
    const {hooks,cleanup,switchCalls}=await mountPlugin();
    try {
      const session: MockSessionState = {
        snapshot:{id:"main-1",provider:"codex",model:"gpt-6.3-astra",effectiveThinkingOptionId:"high",
          currentModeId:"auto",cwd:"/repo",title:"test",activeTurn:null},timeline:[],sent:[],createdAgents:[]
      };
      const {paseo}=createMockPaseo({sessions:{"main-1":session}});
      const agent=makeToolCtx({provider:"codex"},paseo).agent;
      const opened = await hooks.get("agent.open.before")!({request:makeOpenRequest({provider:"codex"})},{paseo}) as OpenBeforeRequestWithCapabilities;
      assert.ok(opened.appendSystemPrompt?.[0]?.includes("Astra high 顶层主控"));
      assert.ok(!opened.appendSystemPrompt?.[0]?.includes("Astra xhigh 顶层主控"));
      const text="切回 Gemini 4 Neon，接续新的日常任务。";
      for(const turnId of ["echo","stay","new"]) {
        session.timeline.push({turnId,item:{type:"user_message",text:turnId==="echo"?text:"日常"}},
          {turnId,item:{type:"assistant_message",text:turnId==="stay"?"继续":text}});
        await hooks.get("agent.turn.after")!({agent,turnId,outcome:{kind:"completed"}},{paseo});
        assert.equal(switchCalls.length,turnId==="new"?1:0);
      }
    } finally {cleanup();}
  });

  it("reports a rejected daily handoff in chat and reconciles uncertain delivery without replay", async () => {
    let checks = 0;
    const { hooks, cleanup } = await mountPlugin({
      switchError: new Error("queue held"), queued: () => ++checks === 2,
    });
    try {
      const session: MockSessionState = {
        snapshot: { id:"main-1", provider:"codex", model:"gpt-6.3-astra", currentModeId:"auto",
          effectiveThinkingOptionId:"high", cwd:"/repo", title:"test", activeTurn:null },
        timeline:[], sent:[], createdAgents:[],
      };
      const { paseo } = createMockPaseo({sessions:{"main-1":session}});
      const ref = paseo.agents.ref("main-1");
      const notices: string[] = [];
      ref.timeline.append = async item => { notices.push(item.kind); };
      paseo.agents.ref = () => ref;
      const agent = makeToolCtx({provider:"codex"},paseo).agent;
      await hooks.get("agent.open.before")!({ request:makeOpenRequest({provider:"codex"}) },{paseo});
      for (const turnId of ["rejected","acceptedAfterTimeout"]) {
        session.timeline.push({turnId,item:{type:"user_message",text:"新日常任务"}},
          {turnId,item:{type:"assistant_message",text:"切回 Gemini 4 Neon，接续新的日常任务。"}});
        await hooks.get("agent.turn.after")!({agent,turnId,outcome:{kind:"completed"}},{paseo});
        assert.equal(notices.filter(k=>k==="context-route-unconfirmed").length,1);
      }
      assert.equal(checks,2);
      assert.equal(session.sent.length,0);
    } finally { cleanup(); }
  });

  it("uses the failure source before interpreting a 429 or provider help link", async () => {
    const { hooks, cleanup, switchCalls } = await mountPlugin();
    try {
      const session: MockSessionState = {
        snapshot:{id:"main-1",provider:"codex",model:"gpt-6.3-astra",effectiveThinkingOptionId:"high",
          currentModeId:"auto",cwd:"/repo",title:"test",activeTurn:null},timeline:[],sent:[],createdAgents:[]
      };
      const {paseo} = createMockPaseo({sessions:{"main-1":session}});
      const agent = makeToolCtx({provider:"codex"},paseo).agent;
      const business = "orders API returned 429 Too Many Requests";
      const quota = "You exceeded your current quota. See https://platform.openai.com/docs/guides/error-codes/api-errors";
      const endpoint = "HTTP 429 Too Many Requests for url: https://orders.example.com/api/orders";
      for (const [code,message] of [
        ["tool_error", business], ["provider_error", business], ["provider_error", endpoint],
        ["429", endpoint], ["provider_error", endpoint.replace("orders.example.com", "api.openai.com.example.com")],
        ["insufficient_quota", quota],
      ]) {
        const turnId = "source-" + session.timeline.length;
        session.timeline.push({turnId,item:{type:"user_message",text:"分析"}});
        await hooks.get("agent.turn.after")!({agent,turnId,outcome:{kind:"failed",error:{code,message}}},{paseo});
        assert.equal(switchCalls.length,code==="insufficient_quota"?1:0,code);
      }
      assert.equal(switchCalls[0]?.params.model,"gemini-4-neon");
    } finally { cleanup(); }
  });

  it("cleans up in-flight client connections on hot-reload dispose and scrubs secrets from error logs", async () => {
    let releaseConnect!: () => void;
    const holdConnect = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    let signalCreated!: () => void;
    const created = new Promise<void>(resolve => { signalCreated = resolve; });
    const clientTrackers: Array<{ closed: boolean }> = [];
    const { hooks, logs, cleanup } = await mountPlugin({
      holdConnect,
      onClientCreated: (tracker) => { clientTrackers.push(tracker); signalCreated(); },
    });

    const openBefore = hooks.get("agent.open.before")!;
    const session: MockSessionState = {
      snapshot: {
        id: "main-reload",
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: "/repo/app",
        title: "Reload",
        currentModeId: "default",
        effectiveThinkingOptionId: "xhigh",
        activeTurn: { turnId: "t-reload" },
        archivedAt: null,
      },
      timeline: [],
      sent: [],
      createdAgents: [],
    };
    const { paseo } = createMockPaseo({ sessions: { "main-reload": session } });
    const opened = (await openBefore(
      { request: makeOpenRequest({ agentId: "main-reload" }) },
      { paseo },
    )) as OpenBeforeRequestWithCapabilities;

    const pendingCall = opened.tools[0]!.execute(
      { route: "heavy", handoff: "热重载清理测试" },
      makeToolCtx({ id: "main-reload" }, paseo),
    );

    // 等到 connect 启动后触发热重载清理
    await created;
    assert.equal(clientTrackers.length, 1);
    cleanup();
    assert.equal(clientTrackers[0]!.closed, true);

    releaseConnect();
    const res = await pendingCall;
    assert.equal(res.isError, true);
    assert.ok(!logs.warn.join("\n").includes("secret-local-token-xyz"));

    // 验证非回环 config.json 目标在运行期被拒绝且不泄露凭据
    const badDir = await makeTempDir("ch-bad-listen-");
    const badCfg = path.join(badDir, "config.json");
    await fs.writeFile(badCfg, JSON.stringify({ daemon: { listen: "192.168.1.99:6767" } }), "utf8");
    const badMount = await mountPlugin({ paseoConfigPath: badCfg });
    try {
      const badOpened = (await badMount.hooks.get("agent.open.before")!(
        { request: makeOpenRequest({ agentId: "main-reload" }) },
        { paseo },
      )) as OpenBeforeRequestWithCapabilities;
      const badRes = await badOpened.tools[0]!.execute(
        { route: "heavy", handoff: "test" },
        makeToolCtx({ id: "main-reload" }, paseo),
      );
      assert.equal(badRes.isError, true);
      assert.equal(badMount.switchCalls.length, 0);
      assert.ok(!badMount.logs.warn.join("\n").includes("secret-local-token-xyz"));
    } finally {
      badMount.cleanup();
    }
  });
});

it("ROUTE_PROFILES 默认入口仅使用内置 antigravity 与 codex", () => {
  assert.equal(ROUTE_PROFILES.daily.provider, "antigravity");
  assert.equal(ROUTE_PROFILES.daily.model, "gemini-4-neon");
  assert.equal(ROUTE_PROFILES.daily.modeId, "default");
  assert.equal(ROUTE_PROFILES.daily.thinkingOptionId, "xhigh");
  assert.equal(ROUTE_PROFILES.daily.label, "Gemini 4 Neon (xhigh)");
  assert.equal(ROUTE_PROFILES.heavy.provider, "codex");
  assert.equal(ROUTE_PROFILES.heavy.model, "gpt-6.3-astra");
  assert.equal(ROUTE_PROFILES.heavy.modeId, "full-access");
  assert.equal(ROUTE_PROFILES.heavy.thinkingOptionId, "high");
  assert.equal(ROUTE_PROFILES.heavy.label, "GPT-6.3 Astra (high)");
});

for (const provider of ["antigravity", "better-paseo-antigravity", "codex", "codex-alt"]) {
  it(`源 ${provider} 识别当前档位，同档续问保持原 ID，跨族仅切往对侧内置入口`, async t => {
    const { hooks, cleanup, switchCalls } = await mountPlugin();
    t.after(cleanup);
    const heavy = provider === "codex" || provider === "codex-alt";
    const session: MockSessionState = {
      snapshot: { id: "main-1", provider, model: heavy ? "gpt-6.3-astra" : "gemini-4-neon",
        effectiveThinkingOptionId: heavy ? "high" : "xhigh", currentModeId: "full-access", cwd: "/repo", title: "test",
        activeTurn: { turnId: "source" } },
      timeline: [], sent: [], createdAgents: [],
    };
    const { paseo } = createMockPaseo({ sessions: { "main-1": session },
      providersAvailable: ["antigravity", "better-paseo-antigravity", "codex", "codex-alt"].map(p => ({ provider: p, available: true })) });
    const opened = await hooks.get("agent.open.before")!({ request: makeOpenRequest({ provider }) }, { paseo }) as OpenBeforeRequestWithCapabilities;
    const tool = opened.tools[0]!;
    const ctx = makeToolCtx({ provider }, paseo);
    // 同档与 continue 均保持原 ID
    const kept = await tool.execute({ route: heavy ? "heavy" : "daily" }, ctx);
    assert.equal((kept.structuredContent as { provider: string }).provider, provider);
    const cont = await tool.execute({ route: "continue" }, ctx);
    assert.equal((cont.structuredContent as { provider: string }).provider, provider);
    if (heavy) {
      // 重度配对会话续问（未声明 newIndependentTask）保持原 ID
      const followUp = await tool.execute({ route: "daily", handoff: "继续追问" }, ctx);
      assert.equal(followUp.isError, undefined);
      assert.equal((followUp.structuredContent as { reason?: string }).reason, "follow_up_stays_on_heavy");
    }
    assert.equal(switchCalls.length, 0);
    // 跨族切换始终指向对侧内置主 ID，绝不选 Better 或 codex-alt
    const res = await tool.execute({ route: heavy ? "daily" : "heavy", newIndependentTask: true, handoff: "切换" }, ctx);
    assert.equal(res.isError, undefined);
    assert.equal(switchCalls.length, 1);
    assert.equal(switchCalls[0]!.params.provider, heavy ? "antigravity" : "codex");
    assert.equal(switchCalls[0]!.params.model, heavy ? "gemini-4-neon" : "gpt-6.3-astra");
    assert.equal(switchCalls[0]!.params.modeId, heavy ? "default" : "full-access");
    assert.equal(switchCalls[0]!.params.thinkingOptionId, heavy ? "xhigh" : "high");
  });
}

it("heavy 仅允许内置 codex：仅有 codex-alt 或 codex 不可用时明确拒绝，两者可用时用 codex", async t => {
  const cases: Array<{
    name: string;
    source: string;
    providersAvailable: Array<{ provider: string; available: boolean }>;
    expected: string | null;
    expectMentionPeer?: boolean;
  }> = [
    { name: "only codex-alt", source: "antigravity", providersAvailable: [{ provider: "codex-alt", available: true }], expected: null, expectMentionPeer: true },
    { name: "codex false + codex-alt true (from better)", source: "better-paseo-antigravity", providersAvailable: [{ provider: "codex", available: false }, { provider: "codex-alt", available: true }], expected: null, expectMentionPeer: true },
    { name: "codex false only", source: "antigravity", providersAvailable: [{ provider: "codex", available: false }], expected: null, expectMentionPeer: false },
    { name: "codex-alt + codex both true", source: "better-paseo-antigravity", providersAvailable: [{ provider: "codex-alt", available: true }, { provider: "codex", available: true }], expected: "codex" },
  ];
  for (const tc of cases) {
    const { hooks, cleanup, switchCalls } = await mountPlugin();
    t.after(cleanup);
    const session: MockSessionState = {
      snapshot: { id: "main-1", provider: tc.source, model: "gemini-4-neon", effectiveThinkingOptionId: "xhigh",
        currentModeId: "default", cwd: "/repo", title: "test", activeTurn: { turnId: "source" } },
      timeline: [], sent: [], createdAgents: [],
    };
    const { paseo } = createMockPaseo({ sessions: { "main-1": session }, providersAvailable: tc.providersAvailable });
    const opened = await hooks.get("agent.open.before")!({ request: makeOpenRequest({ provider: tc.source }) }, { paseo }) as OpenBeforeRequestWithCapabilities;
    const res = await opened.tools[0]!.execute({ route: "heavy", handoff: "排查竞态" }, makeToolCtx({ provider: tc.source }, paseo));
    if (tc.expected) {
      assert.equal(res.isError, undefined, tc.name);
      assert.deepEqual(switchCalls.map(c => c.params.provider), [tc.expected], tc.name);
      assert.equal(switchCalls[0]!.params.model, "gpt-6.3-astra");
      assert.equal(switchCalls[0]!.params.modeId, "full-access");
      assert.equal(switchCalls[0]!.params.thinkingOptionId, "high");
    } else {
      assert.equal(res.isError, true, tc.name);
      assert.equal((res.structuredContent as { code?: string }).code, "target_provider_unavailable", tc.name);
      assert.equal((res.structuredContent as { requiredProvider?: string }).requiredProvider, "codex", tc.name);
      assert.ok(res.text?.includes("codex"), `${tc.name}: ${res.text}`);
      if (tc.expectMentionPeer) assert.ok(res.text?.includes("codex-alt"), `${tc.name}: ${res.text}`);
      assert.equal(switchCalls.length, 0, tc.name);
    }
  }
});

for (const kind of ["daily", "fallback"]) {
  it(`codex-alt ${kind} 仅转原生 antigravity（不选 Better），拒绝相似 ID 和无效模式`, async t => {
    const { hooks, cleanup, switchCalls } = await mountPlugin();
    t.after(cleanup);
    const provider = "codex-alt";
    const turnId = "trigger";
    const session: MockSessionState = {
      snapshot: { id: "main-1", provider, model: "gpt-6.3-astra", effectiveThinkingOptionId: "high",
        currentModeId: "auto-review", cwd: "/repo", title: "test", activeTurn: null },
      timeline: [{ turnId, item: { type: "user_message", text: "查看更改" } }], sent: [], createdAgents: [],
    };
    const { paseo } = createMockPaseo({ sessions: { "main-1": session }, providersAvailable: [
      { provider: "codex-alt", available: false }, { provider: "codex", available: true },
      { provider: "antigravity", available: true }, { provider: "better-paseo-antigravity", available: true },
    ] });
    const open = hooks.get("agent.open.before")!;
    for (const bad of ["codex-alt-2", "better-paseo-antigravity-relay", "better-paseo-antigravity-evil", "codex-alt "]) {
      assert.equal(await open({ request: makeOpenRequest({ provider: bad }) }, { paseo }), undefined);
    }
    session.snapshot.currentModeId = "plan";
    assert.equal(await open({ request: makeOpenRequest({ provider }) }, { paseo }), undefined);
    session.snapshot.currentModeId = "auto-review";
    const opened = await open({ request: makeOpenRequest({ provider }) }, { paseo }) as OpenBeforeRequestWithCapabilities;
    assert.ok(opened.appendSystemPrompt?.length);
    if (kind === "daily") session.timeline.push({ turnId,
      item: { type: "assistant_message", text: "切回 Gemini 4 Neon，接续新的日常任务。" } });
    const outcome = kind === "daily" ? { kind: "completed" } : { kind: "failed", error: { message: "503 Service Unavailable" } };
    await hooks.get("agent.turn.after")!({ agent: makeToolCtx({ provider }, paseo).agent, turnId, outcome }, { paseo });
    assert.equal(switchCalls.length, 1);
    assert.equal(switchCalls[0]!.params.provider, "antigravity");
    assert.equal(switchCalls[0]!.params.model, "gemini-4-neon");
    assert.equal(switchCalls[0]!.params.modeId, "default");
    assert.equal(switchCalls[0]!.params.thinkingOptionId, "xhigh");
    // 故障防重：codex-alt 同故障周期再次失败不重复降级
    if (kind === "fallback") {
      session.timeline.push({ turnId: "trigger-2", item: { type: "user_message", text: "再试一次" } });
      await hooks.get("agent.turn.after")!(
        { agent: makeToolCtx({ provider }, paseo).agent, turnId: "trigger-2", outcome: { kind: "failed", error: { message: "MODEL_NOT_ROUTABLE" } } },
        { paseo },
      );
      assert.equal(switchCalls.length, 1);
    }
  });
}

it("daily、回合边界回切与降级仅接受内置 antigravity：只列 Better、antigravity 不可用或含 relay 均拒绝", async t => {
  const relay = "better-paseo-antigravity-relay";
  for (const kind of ["daily", "turn-daily", "fallback"] as const) {
    for (const [providersAvailable, expected, expectMentionPeer] of [
      [[{ provider: relay, available: true }, { provider: "antigravity", available: true }], "antigravity", false],
      [[{ provider: "better-paseo-antigravity", available: true }, { provider: "antigravity", available: true }], "antigravity", false],
      [[{ provider: "better-paseo-antigravity", available: true }], null, true],
      [[{ provider: "better-paseo-antigravity", available: true }, { provider: "antigravity", available: false }], null, true],
      [[{ provider: "better-paseo-antigravity", available: true }, { provider: relay, available: true }], null, true],
      [[{ provider: "better-paseo-antigravity", available: false }, { provider: relay, available: true }, { provider: "antigravity", available: false }], null, false],
      [[{ provider: "antigravity", available: false }], null, false],
    ] as const) {
      const { hooks, logs, cleanup, switchCalls } = await mountPlugin();
      t.after(cleanup);
      const turnId = `t-${kind}`;
      const session: MockSessionState = {
        snapshot: { id: "main-1", provider: "codex", model: "gpt-6.3-astra", effectiveThinkingOptionId: "high",
          currentModeId: "auto", cwd: "/repo", title: "test", activeTurn: kind === "daily" ? { turnId } : null },
        timeline: [{ turnId, item: { type: "user_message", text: "日常任务" } }], sent: [], createdAgents: [],
      };
      const { paseo } = createMockPaseo({ sessions: { "main-1": session }, providersAvailable: [...providersAvailable] });
      const notices: string[] = [];
      const ref = paseo.agents.ref("main-1");
      ref.timeline.append = async (item) => { notices.push(item.kind); };
      paseo.agents.ref = () => ref;
      const opened = await hooks.get("agent.open.before")!({ request: makeOpenRequest({ provider: "codex" }) }, { paseo }) as OpenBeforeRequestWithCapabilities;
      if (kind === "daily") {
        const res = await opened.tools[0]!.execute(
          { route: "daily", newIndependentTask: true, handoff: "开始新的日常任务" },
          makeToolCtx({ provider: "codex" }, paseo),
        );
        assert.equal(res.isError, expected ? undefined : true);
        if (!expected) {
          assert.equal((res.structuredContent as { code?: string }).code, "target_provider_unavailable");
          assert.equal((res.structuredContent as { requiredProvider?: string }).requiredProvider, "antigravity");
          assert.ok(res.text?.includes("antigravity"), res.text);
          if (expectMentionPeer) assert.ok(res.text?.includes("better-paseo-antigravity"), res.text);
        }
      } else if (kind === "turn-daily") {
        session.timeline.push({ turnId, item: { type: "assistant_message", text: "切回 Gemini 4 Neon，接续新的日常任务。" } });
        await hooks.get("agent.turn.after")!(
          { agent: makeToolCtx({ provider: "codex" }, paseo).agent, turnId, outcome: { kind: "completed" } },
          { paseo },
        );
        if (!expected) {
          assert.ok(notices.includes("context-route-unconfirmed"));
          assert.ok(logs.warn.some(l => l.includes("antigravity")));
        }
      } else {
        await hooks.get("agent.turn.after")!(
          { agent: makeToolCtx({ provider: "codex" }, paseo).agent, turnId, outcome: { kind: "failed", error: { message: "MODEL_NOT_ROUTABLE" } } },
          { paseo },
        );
        if (!expected) {
          assert.ok(logs.warn.some(l => l.includes("antigravity") && (!expectMentionPeer || l.includes("better-paseo-antigravity"))));
        }
      }
      assert.deepEqual(switchCalls.map(c => c.params.provider), expected ? [expected] : []);
    }
  }

  const { hooks, cleanup, switchCalls } = await mountPlugin();
  t.after(cleanup);
  const relaySession: MockSessionState = {
    snapshot: { id: "main-relay", provider: relay, model: "gemini-4-neon",
      effectiveThinkingOptionId: "xhigh", currentModeId: "default", cwd: "/repo", title: "test", activeTurn: { turnId: "src" } },
    timeline: [], sent: [], createdAgents: [],
  };
  const { paseo } = createMockPaseo({ sessions: { "main-relay": relaySession } });
  assert.equal(await hooks.get("agent.open.before")!({ request: makeOpenRequest({ agentId: "main-relay", provider: relay }) }, { paseo }), undefined);
  const opened = await hooks.get("agent.open.before")!({ request: makeOpenRequest({ provider: "antigravity" }) }, { paseo }) as OpenBeforeRequestWithCapabilities;
  const rejected = await opened.tools[0]!.execute(
    { route: "heavy", handoff: "切换" },
    makeToolCtx({ id: "main-relay", provider: relay }, paseo),
  );
  assert.equal(rejected.isError, true);
  assert.equal((rejected.structuredContent as { code?: string }).code, "unsupported_current_profile");
  assert.equal(switchCalls.length, 0);
});

it("Provider 列表未知（缺失/报错/异常/空列表）时兼容旧逻辑，仅允许主 ID antigravity 与 codex", async t => {
  const unknownModes = ["missing", "error", "throw", "empty"] as const;
  for (const mode of unknownModes) {
    for (const kind of ["heavy", "daily", "fallback"] as const) {
      const { hooks, cleanup, switchCalls } = await mountPlugin();
      t.after(cleanup);
      const isHeavyTarget = kind === "heavy";
      const sourceProvider = isHeavyTarget ? "better-paseo-antigravity" : "codex-alt";
      const turnId = `t-${mode}-${kind}`;
      const session: MockSessionState = {
        snapshot: {
          id: "main-1",
          provider: sourceProvider,
          model: isHeavyTarget ? "gemini-4-neon" : "gpt-6.3-astra",
          effectiveThinkingOptionId: isHeavyTarget ? "xhigh" : "high",
          currentModeId: isHeavyTarget ? "default" : "auto",
          cwd: "/repo",
          title: "test",
          activeTurn: kind === "fallback" ? null : { turnId },
        },
        timeline: [{ turnId, item: { type: "user_message", text: "任务" } }],
        sent: [],
        createdAgents: [],
      };
      const { paseo } = createMockPaseo({ sessions: { "main-1": session } });
      if (mode === "missing") {
        paseo.providers = undefined;
      } else if (mode === "error") {
        paseo.providers = { listAvailable: async () => ({ providers: [{ provider: "codex-alt", available: true }], error: "unavailable" }) };
      } else if (mode === "throw") {
        paseo.providers = { listAvailable: async () => { throw new Error("timeout"); } };
      } else {
        paseo.providers = { listAvailable: async () => ({ providers: [] }) };
      }
      const opened = await hooks.get("agent.open.before")!(
        { request: makeOpenRequest({ provider: sourceProvider }) },
        { paseo },
      ) as OpenBeforeRequestWithCapabilities;
      if (kind === "fallback") {
        await hooks.get("agent.turn.after")!(
          { agent: makeToolCtx({ provider: sourceProvider }, paseo).agent, turnId, outcome: { kind: "failed", error: { message: "MODEL_NOT_ROUTABLE" } } },
          { paseo },
        );
      } else {
        const res = await opened.tools[0]!.execute(
          kind === "daily"
            ? { route: "daily", newIndependentTask: true, handoff: "新日常任务" }
            : { route: "heavy", handoff: "深挖问题" },
          makeToolCtx({ provider: sourceProvider }, paseo),
        );
        assert.equal(res.isError, undefined, `${mode}/${kind}: ${res.text}`);
      }
      assert.equal(switchCalls.length, 1, `${mode}/${kind}`);
      assert.equal(switchCalls[0]!.params.provider, isHeavyTarget ? "codex" : "antigravity", `${mode}/${kind}`);
      assert.equal(switchCalls[0]!.params.model, isHeavyTarget ? "gpt-6.3-astra" : "gemini-4-neon", `${mode}/${kind}`);
      assert.equal(switchCalls[0]!.params.modeId, isHeavyTarget ? "full-access" : "default", `${mode}/${kind}`);
      assert.equal(switchCalls[0]!.params.thinkingOptionId, isHeavyTarget ? "high" : "xhigh", `${mode}/${kind}`);
    }
  }
});

describe("model-router: role-boundary regressions (reviewer xhigh, dev/QA high, heavy dev worker vs main)", () => {
  it("identifyAllowedProfile matches only daily Neon xhigh and heavy Astra high across native & paired IDs", () => {
    const base = { id: "a1", cwd: "/repo", title: "Main", currentModeId: "auto" };
    // 允许：日常主控 Neon xhigh、重度主控 Astra high（含同族配对 ID）
    assert.equal(identifyAllowedProfile({ ...base, provider: "antigravity", model: "gemini-4-neon", effectiveThinkingOptionId: "xhigh" })?.key, "daily");
    assert.equal(identifyAllowedProfile({ ...base, provider: "better-paseo-antigravity", model: "gemini-4-neon", effectiveThinkingOptionId: "xhigh" })?.key, "daily");
    assert.equal(identifyAllowedProfile({ ...base, provider: "codex", model: "gpt-6.3-astra", effectiveThinkingOptionId: "high" })?.key, "heavy");
    assert.equal(identifyAllowedProfile({ ...base, provider: "codex-alt", model: "gpt-6.3-astra", effectiveThinkingOptionId: "high" })?.key, "heavy");

    // 拒绝：评审/顾问 Astra xhigh、普通开发/QA Neon high
    assert.equal(identifyAllowedProfile({ ...base, provider: "codex", model: "gpt-6.3-astra", effectiveThinkingOptionId: "xhigh" }), null);
    assert.equal(identifyAllowedProfile({ ...base, provider: "codex-alt", model: "gpt-6.3-astra", effectiveThinkingOptionId: "xhigh" }), null);
    assert.equal(identifyAllowedProfile({ ...base, provider: "antigravity", model: "gemini-4-neon", effectiveThinkingOptionId: "high" }), null);
    assert.equal(identifyAllowedProfile({ ...base, provider: "better-paseo-antigravity", model: "gemini-4-neon", effectiveThinkingOptionId: "high" }), null);
  });

  it("never misidentifies reviewer/advisor (Astra xhigh) as heavy main across open, tool, turn-boundary switchback & fallback", async (t) => {
    for (const provider of ["codex", "codex-alt"] as const) {
      const { hooks, cleanup, switchCalls } = await mountPlugin();
      t.after(cleanup);
      const turnId = "review-turn-1";
      const session: MockSessionState = {
        snapshot: {
          id: "reviewer-1",
          provider,
          model: "gpt-6.3-astra",
          effectiveThinkingOptionId: "xhigh",
          currentModeId: "auto-review",
          cwd: "/repo",
          title: "Independent Review",
          activeTurn: null,
        },
        timeline: [
          { turnId, item: { type: "user_message", text: "请做独立代码评审" } },
          { turnId, item: { type: "assistant_message", text: "切回 Gemini 4 Neon，接续新的日常任务。" } },
        ],
        sent: [],
        createdAgents: [],
      };
      const { paseo } = createMockPaseo({
        sessions: { "reviewer-1": session },
        providersAvailable: [
          { provider: "codex", available: true },
          { provider: "codex-alt", available: true },
          { provider: "antigravity", available: true },
        ],
      });
      const notices: string[] = [];
      const ref = paseo.agents.ref("reviewer-1");
      ref.timeline.append = async (item) => { notices.push(item.kind); };
      paseo.agents.ref = () => ref;

      const openBefore = hooks.get("agent.open.before")!;
      const turnAfter = hooks.get("agent.turn.after")!;

      // 1) cachedSnap 存在时 open.before 直接跳过注入，不附带 context_route 或回切提示
      assert.equal(
        await openBefore({ request: makeOpenRequest({ agentId: "reviewer-1", provider, title: "Independent Review" }) }, { paseo }),
        undefined,
      );

      // 2) 即使首次 open 无快照拿到了 tool，运行期调用 context_route 也必须拒绝并明确标示正确档位
      const { paseo: emptyPaseo } = createMockPaseo({ sessions: {} });
      const openedFirst = (await openBefore(
        { request: makeOpenRequest({ agentId: "reviewer-1", provider, title: "Independent Review" }) },
        { paseo: emptyPaseo },
      )) as OpenBeforeRequestWithCapabilities;
      assert.ok(openedFirst.tools[0]!.description.includes("GPT-6.3 Astra high"));
      assert.ok(!openedFirst.tools[0]!.description.includes("GPT-6.3 Astra xhigh"));
      assert.ok(openedFirst.appendSystemPrompt?.[0]?.includes("Astra high 顶层主控"));
      assert.ok(!openedFirst.appendSystemPrompt?.[0]?.includes("Astra xhigh 顶层主控"));

      const toolRes = await openedFirst.tools[0]!.execute(
        { route: "daily", newIndependentTask: true, handoff: "评审结束" },
        makeToolCtx({ id: "reviewer-1", provider, title: "Independent Review" }, paseo),
      );
      assert.equal(toolRes.isError, true);
      assert.equal((toolRes.structuredContent as { code?: string }).code, "unsupported_current_profile");
      assert.ok(toolRes.text?.includes("Gemini 4 Neon (xhigh)"));
      assert.ok(toolRes.text?.includes("GPT-6.3 Astra (high)"));

      // 3) 回合边界口令回切不触发，也不落 context-route-unconfirmed 通知
      await turnAfter(
        { agent: makeToolCtx({ id: "reviewer-1", provider, title: "Independent Review" }, paseo).agent, turnId, outcome: { kind: "completed" } },
        { paseo },
      );

      // 4) 失败回合不触发 Astra 自动降级至 Neon
      await turnAfter(
        {
          agent: makeToolCtx({ id: "reviewer-1", provider, title: "Independent Review" }, paseo).agent,
          turnId: "review-fail-1",
          outcome: { kind: "failed", error: { message: "MODEL_NOT_ROUTABLE: gpt-6.3-astra" } },
        },
        { paseo },
      );

      assert.equal(switchCalls.length, 0);
      assert.equal(notices.length, 0);
    }
  });

  it("never misidentifies normal dev/QA (Neon high) as daily main", async (t) => {
    for (const provider of ["antigravity", "better-paseo-antigravity"] as const) {
      const { hooks, cleanup, switchCalls } = await mountPlugin();
      t.after(cleanup);
      const session: MockSessionState = {
        snapshot: {
          id: "dev-neon-high",
          provider,
          model: "gemini-4-neon",
          effectiveThinkingOptionId: "high",
          currentModeId: "full-access",
          cwd: "/repo",
          title: "Normal Dev Session",
          activeTurn: { turnId: "t-dev-1" },
        },
        timeline: [],
        sent: [],
        createdAgents: [],
      };
      const { paseo } = createMockPaseo({
        sessions: { "dev-neon-high": session },
        providersAvailable: [
          { provider: "codex", available: true },
          { provider: "antigravity", available: true },
        ],
      });
      const openBefore = hooks.get("agent.open.before")!;

      // cachedSnap 为 Neon high 时 open.before 跳过注入
      assert.equal(
        await openBefore({ request: makeOpenRequest({ agentId: "dev-neon-high", provider, title: "Normal Dev Session" }) }, { paseo }),
        undefined,
      );

      // 即使直接执行 tool 也按 unsupported_current_profile 拒绝
      const { paseo: emptyPaseo } = createMockPaseo({ sessions: {} });
      const opened = (await openBefore(
        { request: makeOpenRequest({ agentId: "dev-neon-high", provider, title: "Normal Dev Session" }) },
        { paseo: emptyPaseo },
      )) as OpenBeforeRequestWithCapabilities;
      const res = await opened.tools[0]!.execute(
        { route: "heavy", handoff: "尝试升级" },
        makeToolCtx({ id: "dev-neon-high", provider, title: "Normal Dev Session" }, paseo),
      );
      assert.equal(res.isError, true);
      assert.equal((res.structuredContent as { code?: string }).code, "unsupported_current_profile");
      assert.equal(switchCalls.length, 0);
    }
  });

  it("blocks heavy dev (Astra high) subagents and standalone worker-role titles from routing, switchback & fallback, while preserving explicit main handoff", async (t) => {
    const workerCases: Array<{
      name: string;
      title: string;
      parentAgentId: string | null;
      labels: Record<string, string>;
    }> = [
      { name: "subagent parentAgentId", title: "Worker Task", parentAgentId: "parent-main", labels: {} },
      { name: "subagent parent label", title: "Worker Task", parentAgentId: null, labels: { "paseo.parent-agent-id": "parent-main" } },
      { name: "subagent role label", title: "Worker Task", parentAgentId: null, labels: { "paseo.session-role": "subagent" } },
      { name: "standalone [rd] title", title: "[rd] 修复路由边界", parentAgentId: null, labels: {} },
      { name: "standalone [fe] title", title: "[Handoff] [fe] 前端样式", parentAgentId: null, labels: {} },
      { name: "standalone [qa] title", title: "[qa] 回归验收", parentAgentId: null, labels: {} },
      { name: "standalone [cr] title", title: "[cr] 独立评审", parentAgentId: null, labels: {} },
      { name: "standalone [Advisor] title", title: "[Advisor] 二次意见", parentAgentId: null, labels: {} },
    ];

    for (const tc of workerCases) {
      const { hooks, cleanup, switchCalls } = await mountPlugin();
      t.after(cleanup);
      const turnId = "worker-turn-1";
      const session: MockSessionState = {
        snapshot: {
          id: "worker-astra-high",
          provider: "codex",
          model: "gpt-6.3-astra",
          effectiveThinkingOptionId: "high",
          currentModeId: "full-access",
          cwd: "/repo",
          title: tc.title,
          parentAgentId: tc.parentAgentId,
          labels: tc.labels,
          activeTurn: null,
        },
        timeline: [
          { turnId, item: { type: "user_message", text: "普通日常问题" } },
          { turnId, item: { type: "assistant_message", text: "切回 Gemini 4 Neon，接续新的日常任务。" } },
        ],
        sent: [],
        createdAgents: [],
      };
      const { paseo } = createMockPaseo({
        sessions: { "worker-astra-high": session },
        providersAvailable: [
          { provider: "codex", available: true },
          { provider: "antigravity", available: true },
        ],
      });
      const notices: string[] = [];
      const ref = paseo.agents.ref("worker-astra-high");
      ref.timeline.append = async (item) => { notices.push(item.kind); };
      paseo.agents.ref = () => ref;

      const openBefore = hooks.get("agent.open.before")!;
      const turnAfter = hooks.get("agent.turn.after")!;

      // 1) open.before 拒绝注入
      assert.equal(
        await openBefore(
          { request: makeOpenRequest({ agentId: "worker-astra-high", provider: "codex", title: tc.title, labels: tc.labels }) },
          { paseo },
        ),
        undefined,
        tc.name,
      );

      // 2) 即使以无标签/无快照首次拿到工具，运行期执行也按 subagent_forbidden 拦截
      const { paseo: emptyPaseo } = createMockPaseo({ sessions: {} });
      const opened = (await openBefore(
        { request: makeOpenRequest({ agentId: "worker-astra-high", provider: "codex", title: "Temp", labels: {} }) },
        { paseo: emptyPaseo },
      )) as OpenBeforeRequestWithCapabilities;
      const toolRes = await opened.tools[0]!.execute(
        { route: "daily", newIndependentTask: true, handoff: "切回" },
        makeToolCtx({ id: "worker-astra-high", provider: "codex", parentAgentId: tc.parentAgentId, title: tc.title }, paseo),
      );
      assert.equal(toolRes.isError, true, tc.name);
      assert.equal((toolRes.structuredContent as { code?: string }).code, "subagent_forbidden", tc.name);

      // 3) 回合边界口令回切不触发且不发未确认通知
      await turnAfter(
        {
          agent: {
            ...makeToolCtx({ id: "worker-astra-high", provider: "codex", parentAgentId: tc.parentAgentId, title: tc.title }, paseo).agent,
            labels: tc.labels,
          },
          turnId,
          outcome: { kind: "completed" },
        },
        { paseo },
      );

      // 4) 失败回合不触发 Astra 降级
      await turnAfter(
        {
          agent: {
            ...makeToolCtx({ id: "worker-astra-high", provider: "codex", parentAgentId: tc.parentAgentId, title: tc.title }, paseo).agent,
            labels: tc.labels,
          },
          turnId: "worker-fail-1",
          outcome: { kind: "failed", error: { message: "MODEL_NOT_ROUTABLE" } },
        },
        { paseo },
      );

      assert.equal(switchCalls.length, 0, tc.name);
      assert.equal(notices.length, 0, tc.name);
    }

    // 显式 paseo.session-role=main 的主控交接链（即使带 parentAgentId）仍允许 Astra high 回切至 Neon xhigh
    const { hooks, cleanup, switchCalls } = await mountPlugin();
    t.after(cleanup);
    const turnId = "main-handoff-turn";
    const labels = { "paseo.session-role": "main", "paseo.parent-agent-id": "old-main" };
    const mainHandoffSession: MockSessionState = {
      snapshot: {
        id: "main-handoff-1",
        provider: "codex",
        model: "gpt-6.3-astra",
        effectiveThinkingOptionId: "high",
        currentModeId: "auto",
        cwd: "/repo",
        title: "[led] 主控交接会话",
        parentAgentId: "old-main",
        labels,
        activeTurn: null,
      },
      timeline: [
        { turnId, item: { type: "user_message", text: "开始新的日常问答" } },
        { turnId, item: { type: "assistant_message", text: "切回 Gemini 4 Neon，接续新的日常任务。" } },
      ],
      sent: [],
      createdAgents: [],
    };
    const { paseo } = createMockPaseo({
      sessions: { "main-handoff-1": mainHandoffSession },
      providersAvailable: [
        { provider: "codex", available: true },
        { provider: "antigravity", available: true },
      ],
    });
    const opened = (await hooks.get("agent.open.before")!(
      { request: makeOpenRequest({ agentId: "main-handoff-1", provider: "codex", title: "[led] 主控交接会话", labels }) },
      { paseo },
    )) as OpenBeforeRequestWithCapabilities;
    assert.ok(opened?.tools.length === 1);
    assert.ok(opened.appendSystemPrompt?.[0]?.includes("Astra high 顶层主控"));
    await hooks.get("agent.turn.after")!(
      {
        // SDK 的回合结束事件只提供父 ID，主控标签应从刷新后的会话快照读取。
        agent: makeToolCtx({ id: "main-handoff-1", provider: "codex", parentAgentId: "old-main", title: "[led] 主控交接会话" }, paseo).agent,
        turnId,
        outcome: { kind: "completed" },
      },
      { paseo },
    );
    assert.equal(switchCalls.length, 1);
    assert.equal(switchCalls[0]!.params.provider, "antigravity");
    assert.equal(switchCalls[0]!.params.model, "gemini-4-neon");
    assert.equal(switchCalls[0]!.params.modeId, "default");
    assert.equal(switchCalls[0]!.params.thinkingOptionId, "xhigh");
  });
});

describe("model-router: Paseo 0.22.0 ownerEndpoint IPC resolution & fallback guards", () => {
  it("validates and normalizes Unix socket and Windows named pipe ownerEndpoint targets while rejecting unsafe inputs", () => {
    assert.equal(
      parseOwnerEndpointTarget("/var/folders/wc/T/paseo-601/owner-abc.sock"),
      "unix:///var/folders/wc/T/paseo-601/owner-abc.sock",
    );
    assert.equal(
      parseOwnerEndpointTarget("unix:///tmp/paseo/owner.sock"),
      "unix:///tmp/paseo/owner.sock",
    );
    assert.equal(
      parseOwnerEndpointTarget("\\\\.\\pipe\\paseo-owner-123"),
      "pipe://\\\\.\\pipe\\paseo-owner-123",
    );
    assert.equal(
      parseOwnerEndpointTarget("pipe://\\\\.\\pipe\\paseo-owner-123"),
      "pipe://\\\\.\\pipe\\paseo-owner-123",
    );

    for (const bad of [
      "",
      "   ",
      "tcp://evil:6767",
      "http://127.0.0.1:6767/ws",
      "https://evil.example.com/ws",
      "ws://127.0.0.1:6767/ws",
      "wss://evil.example.com/ws",
      "ssh://user@127.0.0.1:22",
      "127.0.0.1:6767",
      "/tmp/../etc/x",
      "/tmp/./owner.sock",
      "/tmp//owner.sock",
      "//evil.example.com/share/owner.sock",
      "/tmp/owner.sock/",
      "/",
      "~/paseo/owner.sock",
      "relative/owner.sock",
      "/tmp/owner.sock?token=1",
      "/tmp/owner.sock#frag",
      "/tmp/owner sock",
      "/tmp/owner\n.sock",
      "/tmp/owner\u0000.sock",
      "\\\\evil-host\\pipe\\paseo",
      "\\\\.\\pipe\\..\\evil",
      "\\\\.\\pipe\\",
      "pipe://evil-pipe",
      "unix://tcp://evil:6767",
      "unix://\\\\.\\pipe\\paseo",
    ]) {
      assert.throws(() => parseOwnerEndpointTarget(bad), `must reject ${JSON.stringify(bad)}`);
    }
  });

  it("connects via unix://<path> from paseo.pid ownerEndpoint without requiring local-credential", async (t) => {
    const home = await makeTempDir("ch-ipc-pid-");
    const socketPath = "/tmp/paseo-601/owner-live.sock";
    await fs.writeFile(
      path.join(home, "paseo.pid"),
      JSON.stringify({
        pid: 6454,
        listen: "127.0.0.1:6767",
        serverId: "srv_live_022",
        ownerEndpoint: socketPath,
      }),
      "utf8",
    );

    const switchCalls: Array<{ agentId: string; params: InPlaceSwitchAgentProviderParams; target: string; hasLocalCredential?: boolean }> = [];
    const createdClients: Array<{ target: string; hasLocalCredential: boolean }> = [];
    const { hooks, cleanup } = await mountPlugin({
      paseoHome: home,
      skipLocalCredential: true,
      switchCalls,
      onClientCreated: (client) => createdClients.push({ target: client.target, hasLocalCredential: client.hasLocalCredential }),
    });
    t.after(cleanup);

    const session: MockSessionState = {
      snapshot: {
        id: "main-ipc",
        provider: "antigravity",
        model: "gemini-4-neon",
        cwd: "/repo/app",
        title: "Main IPC",
        currentModeId: "default",
        effectiveThinkingOptionId: "xhigh",
        activeTurn: { turnId: "t-ipc" },
        archivedAt: null,
      },
      timeline: [],
      sent: [],
      createdAgents: [],
    };
    const { paseo } = createMockPaseo({ sessions: { "main-ipc": session } });
    const opened = (await hooks.get("agent.open.before")!(
      { request: makeOpenRequest({ agentId: "main-ipc" }) },
      { paseo },
    )) as OpenBeforeRequestWithCapabilities;

    const res = await opened.tools[0]!.execute(
      { route: "heavy", handoff: "使用 owner IPC 切换" },
      makeToolCtx({ id: "main-ipc" }, paseo),
    );
    assert.equal(res.isError, undefined, res.text);
    assert.equal(switchCalls.length, 1);
    assert.equal(switchCalls[0]!.target, `unix://${socketPath}`);
    assert.equal(switchCalls[0]!.hasLocalCredential, false);
    assert.deepEqual(createdClients, [{ target: `unix://${socketPath}`, hasLocalCredential: false }]);
  });

  it("uses worker-owner-endpoint.json only when supervisorPid and serverId strictly match paseo.pid", async (t) => {
    const cases: ReadonlyArray<{
      name: string;
      pidListen?: string;
      worker: { supervisorPid: number; serverId: string; ownerEndpoint: string };
      skipLocalCredential: boolean;
      expectedTarget: string;
      expectedHasCredential: boolean;
    }> = [
      {
        name: "matching supervisorPid and serverId",
        worker: { supervisorPid: 4321, serverId: "srv_upgrade", ownerEndpoint: "/tmp/paseo-worker/owner.sock" },
        skipLocalCredential: true,
        expectedTarget: "unix:///tmp/paseo-worker/owner.sock",
        expectedHasCredential: false,
      },
      {
        name: "mismatched serverId refuses worker ownerEndpoint and falls back to loopback + local-credential",
        worker: { supervisorPid: 4321, serverId: "srv_other", ownerEndpoint: "/tmp/paseo-worker/stale.sock" },
        skipLocalCredential: false,
        expectedTarget: "127.0.0.1:6888",
        expectedHasCredential: true,
      },
      {
        name: "mismatched supervisorPid refuses worker ownerEndpoint and falls back to loopback + local-credential",
        worker: { supervisorPid: 9999, serverId: "srv_upgrade", ownerEndpoint: "/tmp/paseo-worker/stale.sock" },
        skipLocalCredential: false,
        expectedTarget: "127.0.0.1:6888",
        expectedHasCredential: true,
      },
      {
        name: "invalid non-loopback listen in paseo.pid refuses worker ownerEndpoint and falls back to config.json loopback",
        pidListen: "tcp://evil:6767",
        worker: { supervisorPid: 4321, serverId: "srv_upgrade", ownerEndpoint: "/tmp/paseo-worker/stale.sock" },
        skipLocalCredential: false,
        expectedTarget: "127.0.0.1:6888",
        expectedHasCredential: true,
      },
    ];

    for (const tc of cases) {
      const home = await makeTempDir("ch-ipc-worker-");
      await fs.writeFile(
        path.join(home, "paseo.pid"),
        JSON.stringify({ pid: 4321, listen: tc.pidListen ?? "127.0.0.1:6888", serverId: "srv_upgrade" }),
        "utf8",
      );
      await fs.writeFile(
        path.join(home, "config.json"),
        JSON.stringify({ daemon: { listen: "127.0.0.1:6888" } }),
        "utf8",
      );
      await fs.writeFile(
        path.join(home, "worker-owner-endpoint.json"),
        JSON.stringify(tc.worker),
        "utf8",
      );

      const seen: Array<{ target: string; hasLocalCredential: boolean }> = [];
      const store = new HandoffStateStore(path.join(home, "plugin-data"));
      const router = new ModelRouter({
        store,
        getSettings: () => DEFAULT_SETTINGS,
        getCachedSettings: () => DEFAULT_SETTINGS,
        env: {},
        thresholdEnvFile: null,
        paseoHome: home,
        createSwitchClient: ({ target, localCredential }) => {
          const hasLocalCredential = typeof localCredential === "function";
          seen.push({ target, hasLocalCredential });
          return {
            async connect() {
              if (localCredential) await localCredential();
            },
            async fetchAgent(id) {
              return {
                agent: {
                  id,
                  provider: "antigravity",
                  model: null,
                  currentModeId: null,
                  cwd: "/repo",
                  title: "test",
                },
              };
            },
            async switchAgentProvider(agentId, params) {
              return { agent: { id: agentId, provider: params.provider, model: params.model }, deliveryStatus: "queued" };
            },
            async close() {},
          };
        },
      });
      t.after(() => router.dispose());
      if (!tc.skipLocalCredential) {
        await fs.writeFile(path.join(home, "local-credential"), "legacy-secret-token-999\n", "utf8");
      }

      const snap = await router.fetchSwitchAgent("agent-1");
      assert.equal(snap?.id, "agent-1", tc.name);
      assert.deepEqual(seen, [{ target: tc.expectedTarget, hasLocalCredential: tc.expectedHasCredential }], tc.name);
    }
  });

  it("rejects malicious or null ownerEndpoint in paseo.pid or matched worker-owner-endpoint.json without falling back or leaking local-credential", async (t) => {
    const badEndpoints: unknown[] = ["tcp://evil:6767", "http://127.0.0.1:6767/ws", "/tmp/../etc/x", null];
    for (const source of ["pid", "worker"] as const) {
      for (const badEndpoint of badEndpoints) {
        const home = await makeTempDir(`ch-ipc-bad-${source}-`);
        await fs.writeFile(path.join(home, "local-credential"), "secret-must-not-leak-777\n", "utf8");
        if (source === "pid") {
          await fs.writeFile(
            path.join(home, "paseo.pid"),
            JSON.stringify({ pid: 1001, listen: "127.0.0.1:6767", serverId: "srv_bad", ownerEndpoint: badEndpoint }),
            "utf8",
          );
        } else {
          await fs.writeFile(
            path.join(home, "paseo.pid"),
            JSON.stringify({ pid: 1001, listen: "127.0.0.1:6767", serverId: "srv_bad" }),
            "utf8",
          );
          await fs.writeFile(
            path.join(home, "worker-owner-endpoint.json"),
            JSON.stringify({ supervisorPid: 1001, serverId: "srv_bad", ownerEndpoint: badEndpoint }),
            "utf8",
          );
        }

        let factoryCalled = false;
        const store = new HandoffStateStore(path.join(home, "plugin-data"));
        const router = new ModelRouter({
          store,
          getSettings: () => DEFAULT_SETTINGS,
          getCachedSettings: () => DEFAULT_SETTINGS,
          env: {},
          thresholdEnvFile: null,
          paseoHome: home,
          createSwitchClient: () => {
            factoryCalled = true;
            throw new Error("must not be called");
          },
        });
        t.after(() => router.dispose());

        await assert.rejects(
          () => router.fetchSwitchAgent("agent-bad"),
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            assert.ok(!msg.includes("secret-must-not-leak-777"), msg);
            assert.match(msg, /拒绝/);
            return true;
          },
          `${source}:${badEndpoint}`,
        );
        assert.equal(factoryCalled, false, `${source}:${badEndpoint} must not create client or fall back`);
      }
    }
  });

  it("falls back to config.json loopback + local-credential with secret scrubbing when paseo.pid is absent", async (t) => {
    const home = await makeTempDir("ch-ipc-legacy-");
    await fs.writeFile(path.join(home, "config.json"), JSON.stringify({ daemon: { listen: "localhost:7123" } }), "utf8");
    await fs.writeFile(path.join(home, "local-credential"), "legacy-secret-xyz-42\n", "utf8");

    const seen: Array<{ target: string; token: string | undefined }> = [];
    const store = new HandoffStateStore(path.join(home, "plugin-data"));
    const router = new ModelRouter({
      store,
      getSettings: () => DEFAULT_SETTINGS,
      getCachedSettings: () => DEFAULT_SETTINGS,
      env: {},
      thresholdEnvFile: null,
      paseoHome: home,
      createSwitchClient: ({ target, localCredential }) => ({
        async connect() {
          const token = await localCredential?.();
          seen.push({ target, token });
          throw new Error(`auth failed with token ${token}`);
        },
        async switchAgentProvider() {
          return { deliveryStatus: "queued" };
        },
        async close() {},
      }),
    });
    t.after(() => router.dispose());

    await assert.rejects(
      () => router.switchQueueEmpty("agent-legacy"),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(!msg.includes("legacy-secret-xyz-42"), msg);
        assert.ok(msg.includes("[REDACTED]"), msg);
        return true;
      },
    );
    assert.deepEqual(seen, [{ target: "127.0.0.1:7123", token: "legacy-secret-xyz-42" }]);
  });
});
