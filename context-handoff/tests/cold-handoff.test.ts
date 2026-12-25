import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import serverContribute from "../index.server";
import {
  AGENT_CTX_COLD_GAP_SECONDS_VAR,
  AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR,
  DEFAULT_COLD_GAP_SECONDS,
  DEFAULT_MAIN_COLD_THRESHOLD_TOKENS,
  isColdPendingSilentInPlace,
  parseColdEnvFileContent,
  parseColdGapSeconds,
  parseColdThresholdTokens,
  resolveColdHandoffConfig,
} from "../server/cold-handoff";
import {
  ArchiveScheduler,
  executeSilentInPlaceHandoff,
  getSilentHandoffState,
  handleAgentTurnAfter,
  restorePendingArchives,
  type AgentSnapshotLike,
  type HandoffEngineDeps,
  type PaseoServerLike,
  type TurnAfterEvent,
} from "../server/handoff-engine";
import { HandoffStateStore, type PendingSilentInPlaceRecord } from "../server/state";
import type { TimelineEntryLike } from "../server/extractor";
import { DEFAULT_SETTINGS, type ContextHandoffSettings } from "../shared/settings";
import { getSilentHandoffStateRpc } from "../shared/rpc";
import {
  AGY_EMPTY_TURN_WARNING_MESSAGE,
  IN_PLACE_HANDOFF_NOTICE_KIND,
  type InPlaceHandoffNoticeData,
} from "../shared/timeline";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeEntry(
  seq: number,
  turnId: string,
  item: TimelineEntryLike["item"],
  timestamp = "2026-12-23T10:00:00.000Z",
): TimelineEntryLike {
  return {
    seqStart: seq,
    seqEnd: seq,
    turnId,
    timestamp,
    item,
  };
}

interface MockAgentConfig {
  snapshot: AgentSnapshotLike;
  timeline: TimelineEntryLike[];
  appendedItems?: Array<{ id: string; kind: string; data: unknown }>;
  pendingPermissions?: Map<string, unknown>;
}

function createMockPaseo(options: {
  agents: Record<string, MockAgentConfig>;
  availableProviders?: string[];
  supportedModes?: Record<string, string[]>;
  supportedModels?: Record<string, Array<{ id: string; isSelectable?: boolean; thinkingOptions?: Array<{ id: string }> }>>;
}) {
  const availableProviders = options.availableProviders ?? ["antigravity", "better-paseo-antigravity", "codex", "codex-alt"];
  const createdAgents: Array<{ id: string; config: unknown }> = [];
  const agents = options.agents;

  const paseo: PaseoServerLike = {
    agents: {
      ref(id: string) {
        const entry = agents[id];
        if (!entry) {
          return {
            id,
            archivedAt: null,
            activeTurn: null,
            lastUsage: null,
            current: () => null,
            refresh: async () => ({ agent: null as unknown as AgentSnapshotLike }),
            timeline: {
              refetch: async () => ({ epoch: "ep-1", entries: [], hasOlder: false, reset: false, staleCursor: false }),
              append: async () => ({ seq: 1, epoch: "ep-1" }),
            },
            commands: async () => ({ commands: [] }),
            queue: { list: async () => ({ held: false, items: [] }) },
            send: async () => undefined,
            archive: async () => undefined,
          };
        }
        if (!entry.appendedItems) entry.appendedItems = [];
        return {
          id,
          get archivedAt() {
            return entry.snapshot.archivedAt ?? null;
          },
          get activeTurn() {
            return entry.snapshot.activeTurn ?? null;
          },
          get lastUsage() {
            return entry.snapshot.lastUsage ?? null;
          },
          get pendingPermissions() {
            return entry.pendingPermissions;
          },
          address: { serverId: "synthetic-b2", agentId: id },
          current: () => entry.snapshot,
          refresh: async () => ({ agent: entry.snapshot }),
          timeline: {
            refetch: async (opts?: { direction?: string; cursor?: { epoch: string; seq: number } }) => ({
              epoch: "ep-1",
              entries:
                opts?.direction === "after" && opts.cursor
                  ? entry.timeline.filter((e) => e.seqStart > opts.cursor!.seq)
                  : [...entry.timeline],
              hasOlder: false,
              reset: false,
              staleCursor: false,
            }),
            append: async (item: { id?: string; kind?: string; data?: unknown }) => {
              entry.appendedItems!.push({
                id: item.id ?? "",
                kind: item.kind ?? "",
                data: item.data,
              });
              return { seq: entry.timeline.length + entry.appendedItems!.length, epoch: "ep-1" };
            },
          },
          commands: async () => ({ commands: [{ name: "compact", kind: "command" }] }),
          queue: { list: async () => ({ held: false, items: [] }) },
          send: async () => undefined,
          archive: async () => {
            entry.snapshot.archivedAt = new Date().toISOString();
          },
        };
      },
      create: async (opts) => {
        const id = `new-agent-${createdAgents.length + 1}`;
        createdAgents.push({ id, config: opts });
        return { id };
      },
    },
    workspaces: {
      ref: () => ({ id: "ws-1", cwd: "/tmp/work" }) as never,
    },
    providers: {
      listAvailable: async () => ({
        providers: availableProviders.map((provider) => ({ provider, available: true })),
      }),
      listModes: async (provider: string) => ({
        modes: (options.supportedModes?.[provider] ?? ["default", "accept-edits", "auto", "plan", "full-access"]).map(
          (id) => ({ id }),
        ),
      }),
      listModels: async (provider: string) => ({
        models: options.supportedModels?.[provider] ?? [
          {
            id: "gemini-4-neon",
            isSelectable: true,
            thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
          },
          {
            id: "gpt-6.3-astra",
            isSelectable: true,
            thinkingOptions: [{ id: "high" }, { id: "xhigh" }],
          },
        ],
      }),
    },
  };

  return { paseo, createdAgents };
}

function makeTurnEvent(
  snapshot: AgentSnapshotLike,
  turnId: string,
  outcome: TurnAfterEvent["outcome"] = { kind: "completed" },
): TurnAfterEvent {
  return {
    agent: {
      id: snapshot.id,
      title: snapshot.title ?? null,
      provider: snapshot.provider,
      cwd: snapshot.cwd,
      workspaceId: snapshot.workspaceId ?? null,
      parentAgentId: snapshot.parentAgentId ?? null,
      background: false,
      labels: snapshot.labels,
      metadata: snapshot.metadata ? { ...snapshot.metadata } : {},
    },
    turnId,
    outcome,
  };
}

describe("cold-handoff config parser (server/cold-handoff.ts)", () => {
  it("applies defaults, strict integer/0-disable validation, and .env > process.env > default precedence", async () => {
    const dir = await makeTempDir("ch-cold-cfg-");
    try {
      // 1) Defaults
      const def = resolveColdHandoffConfig({}, null);
      assert.deepEqual(def, {
        enabled: true,
        thresholdTokens: DEFAULT_MAIN_COLD_THRESHOLD_TOKENS,
        gapSeconds: DEFAULT_COLD_GAP_SECONDS,
        thresholdSource: "default",
        gapSource: "default",
      });

      // 2) Strict parser boundaries
      assert.equal(parseColdThresholdTokens("0"), 0);
      assert.equal(parseColdThresholdTokens("120000"), 120_000);
      assert.equal(parseColdThresholdTokens("  150000 "), 150_000);
      assert.equal(parseColdThresholdTokens("-1"), null);
      assert.equal(parseColdThresholdTokens("120000.5"), null);
      assert.equal(parseColdThresholdTokens("120k"), null);
      assert.equal(parseColdThresholdTokens("1e5"), null);
      assert.equal(parseColdThresholdTokens("12345678901"), null);
      assert.equal(parseColdThresholdTokens(""), null);

      assert.equal(parseColdGapSeconds("1"), 1);
      assert.equal(parseColdGapSeconds("300"), 300);
      assert.equal(parseColdGapSeconds("0"), null);
      assert.equal(parseColdGapSeconds("-5"), null);
      assert.equal(parseColdGapSeconds("300.1"), null);
      assert.equal(parseColdGapSeconds("300s"), null);

      // 3) process.env overrides defaults, 0 disables
      const procDisabled = resolveColdHandoffConfig(
        {
          [AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR]: "0",
          [AGENT_CTX_COLD_GAP_SECONDS_VAR]: "420",
        },
        null,
      );
      assert.equal(procDisabled.enabled, false);
      assert.equal(procDisabled.thresholdTokens, 0);
      assert.equal(procDisabled.gapSeconds, 420);
      assert.equal(procDisabled.thresholdSource, "process.env");
      assert.equal(procDisabled.gapSource, "process.env");

      // 4) .env beats process.env, ignores non-whitelist keys & trailing malformed lines
      const envPath = path.join(dir, "context-thresholds.env");
      await fs.writeFile(
        envPath,
        [
          "# comment",
          "SECRET_TOKEN=should-never-be-read",
          `export ${AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR}="140000" # inline comment`,
          `${AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR}=bad_trailing`,
          `${AGENT_CTX_COLD_GAP_SECONDS_VAR}='180' # 3 min`,
          `${AGENT_CTX_COLD_GAP_SECONDS_VAR}=0`,
        ].join("\n"),
        "utf8",
      );
      const fileOverrides = resolveColdHandoffConfig(
        {
          [AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR]: "100000",
          [AGENT_CTX_COLD_GAP_SECONDS_VAR]: "600",
        },
        envPath,
      );
      assert.deepEqual(fileOverrides, {
        enabled: true,
        thresholdTokens: 140_000,
        gapSeconds: 180,
        thresholdSource: "env-file",
        gapSource: "env-file",
      });

      // 5) .env 0 overrides process.env positive to disable cold handoff
      await fs.writeFile(envPath, `${AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR}=0\n`, "utf8");
      const fileDisabled = resolveColdHandoffConfig(
        {
          [AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR]: "120000",
          [AGENT_CTX_COLD_GAP_SECONDS_VAR]: "0", // invalid -> falls back to default 300
        },
        envPath,
      );
      assert.equal(fileDisabled.enabled, false);
      assert.equal(fileDisabled.thresholdTokens, 0);
      assert.equal(fileDisabled.thresholdSource, "env-file");
      assert.equal(fileDisabled.gapSeconds, 300);
      assert.equal(fileDisabled.gapSource, "default");

      // 6) parseColdEnvFileContent returns only whitelist keys
      assert.deepEqual(
        parseColdEnvFileContent("AGENT_CTX_MAIN_HANDOFF_TOKENS=250000\nAGENT_CTX_COLD_GAP_SECONDS=240\n"),
        { gapSeconds: 240 },
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("cold-handoff Channel A+B server lifecycle", () => {
  it("arms cold marker in auto mode at >=120K preserving source model/mode/thinking, skips <120K/subagent/codex/pendingPermissions, and consumes cold receipt in auto mode", async () => {
    const dir = await makeTempDir("ch-cold-auto-");
    let nowMs = Date.parse("2026-12-23T12:00:00.000Z");
    const now = () => new Date(nowMs);
    const scheduler = new ArchiveScheduler({ now });
    try {
      const store = new HandoffStateStore(dir);
      const convMain = "11111111-aaaa-4bbb-8ccc-111111111111";
      const convSub = "22222222-aaaa-4bbb-8ccc-222222222222";
      const convCodex = "33333333-aaaa-4bbb-8ccc-333333333333";
      const convPerm = "44444444-aaaa-4bbb-8ccc-444444444444";

      const mainSnap: AgentSnapshotLike = {
        id: "main-cold-1",
        title: "主控冷缓存测试",
        provider: "antigravity",
        model: "gemini-4-neon",
        currentModeId: "full-access",
        thinkingOptionId: "xhigh",
        effectiveThinkingOptionId: "xhigh",
        cwd: "/tmp/work",
        workspaceId: "ws-1",
        status: "idle",
        archivedAt: null,
        activeTurn: null,
        lastUsage: { contextWindowUsedTokens: 119_999 },
        persistence: { sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: convMain } })}` },
      };

      const subSnap: AgentSnapshotLike = {
        ...mainSnap,
        id: "sub-cold-1",
        parentAgentId: "main-cold-1",
        labels: { "paseo.session-role": "subagent", "paseo.parent-agent-id": "main-cold-1" },
        lastUsage: { contextWindowUsedTokens: 150_000 },
        persistence: { sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: convSub } })}` },
      };

      const codexSnap: AgentSnapshotLike = {
        ...mainSnap,
        id: "codex-cold-1",
        provider: "codex",
        model: "gpt-6.3-astra",
        currentModeId: "auto",
        effectiveThinkingOptionId: "high",
        lastUsage: { contextWindowUsedTokens: 150_000 },
        persistence: { sessionId: convCodex },
      };

      const permSnap: AgentSnapshotLike = {
        ...mainSnap,
        id: "perm-cold-1",
        lastUsage: { contextWindowUsedTokens: 150_000 },
        persistence: { sessionId: convPerm },
      };

      const mockAgents: Record<string, MockAgentConfig> = {
        "main-cold-1": {
          snapshot: mainSnap,
          timeline: [
            makeEntry(1, "t1", { type: "user_message", text: "帮我分析架构" }),
            makeEntry(2, "t1", { type: "assistant_message", text: "已完成分析。" }),
          ],
        },
        "sub-cold-1": {
          snapshot: subSnap,
          timeline: [
            makeEntry(1, "ts1", { type: "user_message", text: "子任务" }),
            makeEntry(2, "ts1", { type: "assistant_message", text: "推进中" }),
          ],
        },
        "codex-cold-1": {
          snapshot: codexSnap,
          timeline: [
            makeEntry(1, "tc1", { type: "user_message", text: "codex 任务" }),
            makeEntry(2, "tc1", { type: "assistant_message", text: "完成" }),
          ],
        },
        "perm-cold-1": {
          snapshot: permSnap,
          timeline: [
            makeEntry(1, "tp1", { type: "user_message", text: "待审任务" }),
            makeEntry(2, "tp1", { type: "assistant_message", text: "请审批" }),
          ],
          pendingPermissions: new Map([["req-1", { id: "req-1" }]]),
        },
      };

      const { paseo, createdAgents } = createMockPaseo({ agents: mockAgents });
      const switchCalls: Array<{
        id: string;
        provider: string;
        model: string | undefined;
        modeId: string | undefined;
        thinkingOptionId: string | undefined;
        text: string;
      }> = [];

      // 故意将 300K 配置设为 auto + new-session + 跨族 Codex，验证冷缓存严格独立、保持 AGY 同族与源 model/mode/thinking
      const settings: ContextHandoffSettings = {
        ...DEFAULT_SETTINGS,
        enabled: true,
        mainHandoffTriggerMode: "auto",
        mainHandoffStrategy: "new-session",
        mainHandoffProviderModel: "codex/gpt-6.3-astra",
        mainHandoffModeId: "default",
        mainHandoffThinkingOptionId: "low",
        mainHandoffTokens: 250_000,
        mainCompactTokens: 300_000,
      };
      const deps: HandoffEngineDeps = {
        store,
        scheduler,
        now,
        env: {},
        thresholdEnvFile: null,
        getSettings: () => settings,
        executeInPlaceSwitch: async (id, req) => {
          switchCalls.push({
            id,
            provider: req.provider,
            model: req.model,
            modeId: req.modeId,
            thinkingOptionId: req.thinkingOptionId,
            text: req.text,
          });
          return { ok: true, targetSessionId: "new-sess-after-cold" } as never;
        },
      };

      // 1) 119,999 (< 120K) 不触发冷缓存待切
      await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t1"), paseo);
      assert.equal((await store.getAgentState("main-cold-1")).pendingSilentInPlace, undefined);

      // 2) 子 Agent / Codex / 待审权限 即使 >= 120K 也不触发冷缓存待切
      await handleAgentTurnAfter(deps, makeTurnEvent(subSnap, "ts1"), paseo);
      await handleAgentTurnAfter(deps, makeTurnEvent(codexSnap, "tc1"), paseo);
      await handleAgentTurnAfter(deps, makeTurnEvent(permSnap, "tp1"), paseo);
      assert.equal((await store.getAgentState("sub-cold-1")).pendingSilentInPlace, undefined);
      assert.equal((await store.getAgentState("codex-cold-1")).pendingSilentInPlace, undefined);
      assert.equal((await store.getAgentState("perm-cold-1")).pendingSilentInPlace, undefined);

      // 3) 达到 120,000（auto 模式下）：生成 cold pending + marker（含 minIdleSeconds=300 与 armedAtMs）
      mainSnap.lastUsage = { contextWindowUsedTokens: 120_000 };
      mockAgents["main-cold-1"]!.timeline.push(
        makeEntry(3, "t2", { type: "user_message", text: "继续完善方案" }),
        makeEntry(4, "t2", { type: "assistant_message", text: "方案已完善。" }),
      );
      await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t2"), paseo);

      const stateAfterT2 = await store.getAgentState("main-cold-1");
      const pendingT2 = stateAfterT2.pendingSilentInPlace;
      assert.ok(pendingT2, "120K 主 AGY 回合在 auto 模式下应生成冷缓存 pendingSilentInPlace");
      assert.equal(isColdPendingSilentInPlace(pendingT2), true);
      assert.equal(pendingT2.coldMinIdleSeconds, 300);
      assert.equal(pendingT2.mode, "native_switch");
      assert.equal(pendingT2.targetProvider, "better-paseo-antigravity");
      assert.equal(pendingT2.targetModel, "gemini-4-neon");
      assert.equal(pendingT2.targetModeId, "full-access");
      assert.equal(pendingT2.targetThinkingOptionId, "xhigh");
      assert.equal(createdAgents.length, 0);

      const markerPath = path.join(store.silentHooksDir, `${convMain}.json`);
      const markerT2 = JSON.parse(await fs.readFile(markerPath, "utf8"));
      assert.deepEqual(markerT2, {
        version: 1,
        agentId: "main-cold-1",
        sourceTurnId: "t2",
        sourceSessionId: mainSnap.persistence!.sessionId,
        conversationId: convMain,
        sourceProvider: "antigravity",
        createdAt: pendingT2.createdAt,
        minIdleSeconds: 300,
        armedAtMs: Date.parse(pendingT2.createdAt),
      });
      assert.equal(markerT2.armedAtMs, nowMs);

      // 检查 ready 轻通知存在且不误称 300K
      const readyNotices = (mockAgents["main-cold-1"]!.appendedItems ?? []).filter(
        (item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND,
      );
      assert.equal(readyNotices.length, 1);
      const noticeData = readyNotices[0]!.data as InPlaceHandoffNoticeData;
      assert.equal(noticeData.status, "ready");
      assert.ok(!noticeData.reason.includes("300K"), "冷缓存文案不得误称 300K");
      assert.ok(noticeData.reason.includes("300"), "冷缓存文案应说明闲置秒数");

      // getSilentHandoffState 在 auto 下返回空 pendingInPlace（不弹 300K 底栏 Pill）
      assert.deepEqual((await getSilentHandoffState(deps)).pendingInPlace, []);

      // 4) 新回合 t3（135K）刷新 armedAtMs 与 sourceTurnId，但不重复刷 ready 卡
      nowMs += 60_000;
      mainSnap.lastUsage = { contextWindowUsedTokens: 135_000 };
      mockAgents["main-cold-1"]!.timeline.push(
        makeEntry(5, "t3", { type: "user_message", text: "补充细节" }),
        makeEntry(6, "t3", { type: "assistant_message", text: "已补充。" }),
      );
      await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t3"), paseo);
      const markerT3 = JSON.parse(await fs.readFile(markerPath, "utf8"));
      assert.equal(markerT3.sourceTurnId, "t3");
      assert.equal(markerT3.armedAtMs, nowMs);
      assert.equal(
        (mockAgents["main-cold-1"]!.appendedItems ?? []).filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND)
          .length,
        1,
        "连续冷缓存回合刷新不得重复追加 ready 卡",
      );

      // 5) 闲置超 300s 后 Hook 拦截写回执：auto 模式下正常接管，保留 userMessage，清理 pending/marker/receipt
      nowMs += 310_000;
      const interceptedAtMs = nowMs - 1_500;
      await fs.unlink(markerPath); // 模拟 Hook 消费删掉 marker
      await fs.mkdir(store.silentInterceptsDir, { recursive: true });
      await fs.writeFile(
        store.getSilentInterceptReceiptPath("main-cold-1"),
        JSON.stringify({
          version: 1,
          agentId: "main-cold-1",
          sourceTurnId: "t3",
          conversationId: convMain,
          userMessage: "继续实现通道 B 单测",
          interceptedAtMs,
        }),
        "utf8",
      );
      mainSnap.lastUsage = { contextWindowUsedTokens: 0 };
      mockAgents["main-cold-1"]!.timeline.push(
        makeEntry(7, "t4-intercepted", { type: "user_message", text: "继续实现通道 B 单测" }, new Date(interceptedAtMs + 250).toISOString()),
      );

      await handleAgentTurnAfter(
        deps,
        makeTurnEvent(mainSnap, "t4-intercepted", { kind: "canceled", reason: "hook_terminated" }),
        paseo,
      );

      assert.equal(switchCalls.length, 1, "auto 模式下冷缓存回执必须成功触发 executeInPlaceSwitch");
      assert.equal(switchCalls[0]!.provider, "better-paseo-antigravity");
      assert.equal(switchCalls[0]!.model, "gemini-4-neon");
      assert.equal(switchCalls[0]!.modeId, "full-access");
      assert.equal(switchCalls[0]!.thinkingOptionId, "xhigh");
      assert.ok(switchCalls[0]!.text.includes("继续实现通道 B 单测"), "合并 Prompt 必须保留 userMessage");
      assert.ok(switchCalls[0]!.text.startsWith("原会话已自动原地交接（接管用户新消息继续执行）"));
      assert.equal((await store.getAgentState("main-cold-1")).pendingSilentInPlace, undefined);
      assert.equal(await store.hasSilentInterceptReceipt("main-cold-1"), false);
      assert.deepEqual(await fs.readdir(store.silentHooksDir), []);

      // 6) 反向 AGY (better-paseo-antigravity -> antigravity) 冷缓存武装 + Hook 拦截并记录 hookInterceptedAtMs
      const convBpa = "55555555-aaaa-4bbb-8ccc-555555555555";
      const bpaSnap: AgentSnapshotLike = {
        ...mainSnap,
        id: "main-cold-bpa",
        provider: "better-paseo-antigravity",
        lastUsage: { contextWindowUsedTokens: 125_000 },
        persistence: { sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: convBpa } })}` },
      };
      mockAgents["main-cold-bpa"] = {
        snapshot: bpaSnap,
        timeline: [
          makeEntry(1, "tb1", { type: "user_message", text: "BPA 会话任务" }),
          makeEntry(2, "tb1", { type: "assistant_message", text: "已完成。" }),
        ],
      };
      await handleAgentTurnAfter(deps, makeTurnEvent(bpaSnap, "tb1"), paseo);
      const bpaPending = (await store.getAgentState("main-cold-bpa")).pendingSilentInPlace;
      assert.ok(bpaPending);
      assert.equal(bpaPending.targetProvider, "antigravity");
      assert.equal(bpaPending.coldMinIdleSeconds, 300);

      nowMs += 320_000;
      const bpaInterceptMs = nowMs - 1_000;
      const bpaNoticeTs = bpaInterceptMs + 300;
      await fs.unlink(path.join(store.silentHooksDir, `${convBpa}.json`));
      await fs.writeFile(
        store.getSilentInterceptReceiptPath("main-cold-bpa"),
        JSON.stringify({
          version: 1,
          agentId: "main-cold-bpa",
          sourceTurnId: "tb1",
          conversationId: convBpa,
          userMessage: "BPA 反向切回",
          interceptedAtMs: bpaInterceptMs,
        }),
        "utf8",
      );
      bpaSnap.lastUsage = { contextWindowUsedTokens: 0 };
      mockAgents["main-cold-bpa"]!.timeline.push(
        makeEntry(3, "tb2", { type: "user_message", text: "BPA 反向切回" }, new Date(bpaNoticeTs).toISOString()),
        {
          ...makeEntry(
            4,
            "tb2",
            { type: "notification", level: "warning", message: AGY_EMPTY_TURN_WARNING_MESSAGE },
            new Date(bpaNoticeTs).toISOString(),
          ),
          provider: "better-paseo-antigravity",
        },
      );
      await handleAgentTurnAfter(deps, makeTurnEvent(bpaSnap, "tb2", { kind: "completed" }), paseo);
      assert.equal(switchCalls.length, 2);
      assert.equal(switchCalls[1]!.provider, "antigravity");
      assert.ok(switchCalls[1]!.text.includes("BPA 反向切回"));
      assert.deepEqual((await store.getAgentState("main-cold-bpa")).hookInterceptedAtMs, [bpaNoticeTs]);
    } finally {
      scheduler.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves 300K original behavior & old v1 marker format, and clears cold pending when disabled without touching 300K pending", async () => {
    const dir = await makeTempDir("ch-cold-300k-");
    const nowMs = Date.parse("2026-12-23T14:00:00.000Z");
    const now = () => new Date(nowMs);
    const scheduler = new ArchiveScheduler({ now });
    try {
      const store = new HandoffStateStore(dir);
      const convCold = "aaaaaaaa-1111-4222-8333-aaaaaaaaaaaa";
      const conv300k = "bbbbbbbb-1111-4222-8333-bbbbbbbbbbbb";

      const basePending = (overrides: Partial<PendingSilentInPlaceRecord>): PendingSilentInPlaceRecord => ({
        mode: "native_switch",
        strategy: "auto",
        sourceTurnId: "t1",
        sourceSessionId: conv300k,
        sourceProvider: "antigravity",
        sourceModel: "gemini-4-neon",
        sourceModeId: "full-access",
        sourceThinkingOptionId: "xhigh",
        targetProvider: "better-paseo-antigravity",
        targetModel: "gemini-4-neon",
        targetModeId: "full-access",
        targetThinkingOptionId: "xhigh",
        resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
        usedTokens: 280_000,
        handoffThreshold: 250_000,
        handoffFilePath: path.join(dir, "h.md"),
        fullTranscriptPath: null,
        resumePrompt: "摘要",
        compactMessageId: "c1",
        resumeMessageId: "r1",
        createdAt: "2026-12-23T13:50:00.000Z",
        ...overrides,
      });

      // 1) 写入一条旧 300K pending 与一条冷缓存 pending：核验 v1 marker 严格不含 minIdleSeconds/armedAtMs
      await store.updateAgentState("agent-300k", (prev) => ({
        ...prev,
        pendingSilentInPlace: basePending({ sourceSessionId: conv300k }),
      }));
      await store.updateAgentState("agent-cold", (prev) => ({
        ...prev,
        pendingSilentInPlace: basePending({
          sourceSessionId: convCold,
          usedTokens: 130_000,
          handoffThreshold: 120_000,
          coldMinIdleSeconds: 300,
        }),
      }));

      const marker300k = JSON.parse(await fs.readFile(path.join(store.silentHooksDir, `${conv300k}.json`), "utf8"));
      assert.equal("minIdleSeconds" in marker300k, false, "旧 300K v1 marker 不应包含 minIdleSeconds");
      assert.equal("armedAtMs" in marker300k, false, "旧 300K v1 marker 不应包含 armedAtMs");

      const markerCold = JSON.parse(await fs.readFile(path.join(store.silentHooksDir, `${convCold}.json`), "utf8"));
      assert.equal(markerCold.minIdleSeconds, 300);
      assert.equal(markerCold.armedAtMs, Date.parse("2026-12-23T13:50:00.000Z"));

      // 2) 关闭冷缓存独立开关（AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS=0）触发 restorePendingArchives：
      //    必须清理冷 pending 与冷 marker，但绝不影响旧 300K pending 与旧 v1 marker
      const { paseo } = createMockPaseo({
        agents: {
          "agent-300k": {
            snapshot: {
              id: "agent-300k",
              title: "300K 会话",
              provider: "antigravity",
              model: "gemini-4-neon",
              currentModeId: "full-access",
              effectiveThinkingOptionId: "xhigh",
              cwd: "/tmp/work",
              workspaceId: "ws-1",
              status: "idle",
              archivedAt: null,
              activeTurn: null,
              lastUsage: { contextWindowUsedTokens: 280_000 },
              persistence: { sessionId: conv300k },
            },
            timeline: [],
          },
          "agent-cold": {
            snapshot: {
              id: "agent-cold",
              title: "冷缓存会话",
              provider: "antigravity",
              model: "gemini-4-neon",
              currentModeId: "full-access",
              effectiveThinkingOptionId: "xhigh",
              cwd: "/tmp/work",
              workspaceId: "ws-1",
              status: "idle",
              archivedAt: null,
              activeTurn: null,
              lastUsage: { contextWindowUsedTokens: 130_000 },
              persistence: { sessionId: convCold },
            },
            timeline: [
              makeEntry(1, "t-new", { type: "user_message", text: "关闭后的新消息" }),
              makeEntry(2, "t-new", { type: "assistant_message", text: "收到" }),
            ],
          },
        },
      });
      const disabledDeps: HandoffEngineDeps = {
        store,
        scheduler,
        now,
        env: { [AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR]: "0" },
        thresholdEnvFile: null,
        getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
        executeInPlaceSwitch: async () => ({ ok: true }) as never,
      };
      await restorePendingArchives(disabledDeps, paseo);

      assert.equal((await store.getAgentState("agent-cold")).pendingSilentInPlace, undefined, "关闭冷缓存应清理冷 pending");
      assert.ok((await store.getAgentState("agent-300k")).pendingSilentInPlace, "关闭冷缓存不得影响旧 300K pending");
      assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${conv300k}.json`]);

      // 关闭冷缓存时新回合 >= 120K 也不得重新武装
      await handleAgentTurnAfter(
        disabledDeps,
        makeTurnEvent(paseo.agents.ref("agent-cold").current()!, "t-new"),
        paseo,
      );
      assert.equal((await store.getAgentState("agent-cold")).pendingSilentInPlace, undefined);
      assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${conv300k}.json`]);

      // 3) 冷缓存待切存在时突破 300K（auto 模式下）：自动清理冷 pending 并走原 300K 自动切换逻辑
      const switchCalls: string[] = [];
      const agentUpgradeSnap: AgentSnapshotLike = {
        id: "agent-upgrade",
        title: "冷切升 300K",
        provider: "antigravity",
        model: "gemini-4-neon",
        currentModeId: "full-access",
        effectiveThinkingOptionId: "xhigh",
        cwd: "/tmp/work",
        workspaceId: "ws-1",
        status: "idle",
        archivedAt: null,
        activeTurn: null,
        lastUsage: { contextWindowUsedTokens: 260_000 },
        persistence: { sessionId: "cccccccc-1111-4222-8333-cccccccccccc" },
      };
      await store.updateAgentState("agent-upgrade", (prev) => ({
        ...prev,
        pendingSilentInPlace: basePending({
          sourceTurnId: "t-cold",
          sourceSessionId: "cccccccc-1111-4222-8333-cccccccccccc",
          usedTokens: 130_000,
          handoffThreshold: 120_000,
          coldMinIdleSeconds: 300,
        }),
      }));
      const { paseo: upgradePaseo } = createMockPaseo({
        agents: {
          "agent-upgrade": {
            snapshot: agentUpgradeSnap,
            timeline: [
              makeEntry(1, "t-300k", { type: "user_message", text: "继续干活" }),
              makeEntry(2, "t-300k", { type: "assistant_message", text: "进入下一步" }),
            ],
          },
        },
      });
      await handleAgentTurnAfter(
        {
          store,
          scheduler,
          now,
          env: {},
          thresholdEnvFile: null,
          getSettings: () => ({
            ...DEFAULT_SETTINGS,
            enabled: true,
            mainHandoffTriggerMode: "auto",
            mainHandoffStrategy: "auto",
            mainHandoffTokens: 250_000,
          }),
          executeInPlaceSwitch: async (_id, req) => {
            switchCalls.push(req.provider);
            return { ok: true } as never;
          },
        },
        makeTurnEvent(agentUpgradeSnap, "t-300k"),
        upgradePaseo,
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(switchCalls.length, 1, "突破 250K/300K 在 auto 模式下应照常自动执行原切换");
      assert.equal((await store.getAgentState("agent-upgrade")).pendingSilentInPlace, undefined);
    } finally {
      scheduler.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("index.server.ts keeps cold markers in auto mode, removes regular markers in auto mode, removes all on enabled=false, and never revives stale cold pending before restore", async () => {
    const dir = await makeTempDir("ch-cold-server-sub-");
    const scheduler = new ArchiveScheduler();
    try {
      const store = new HandoffStateStore(dir);
      const convRegular = "dddddddd-1111-4222-8333-dddddddddddd";
      const convColdValid = "eeeeeeee-1111-4222-8333-eeeeeeeeeeee";
      const convColdStale = "ffffffff-1111-4222-8333-ffffffffffff";

      const seedPending = (
        sourceSessionId: string,
        coldMinIdleSeconds?: number,
      ): PendingSilentInPlaceRecord => ({
        mode: "native_switch",
        strategy: "auto",
        sourceTurnId: "t1",
        sourceSessionId,
        sourceProvider: "antigravity",
        sourceModel: "gemini-4-neon",
        sourceModeId: "full-access",
        sourceThinkingOptionId: "xhigh",
        targetProvider: "better-paseo-antigravity",
        targetModel: "gemini-4-neon",
        targetModeId: "full-access",
        resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
        usedTokens: coldMinIdleSeconds ? 130_000 : 280_000,
        handoffThreshold: coldMinIdleSeconds ? 120_000 : 250_000,
        handoffFilePath: path.join(dir, "h.md"),
        fullTranscriptPath: null,
        resumePrompt: "摘要",
        compactMessageId: "c1",
        resumeMessageId: "r1",
        ...(coldMinIdleSeconds ? { coldMinIdleSeconds } : {}),
        createdAt: "2026-12-23T13:55:00.000Z",
      });

      await store.updateAgentState("agent-reg", (prev) => ({
        ...prev,
        pendingSilentInPlace: seedPending(convRegular),
      }));
      await store.updateAgentState("agent-cold-valid", (prev) => ({
        ...prev,
        pendingSilentInPlace: seedPending(convColdValid, 300),
      }));
      await store.updateAgentState("agent-cold-stale", (prev) => ({
        ...prev,
        pendingSilentInPlace: seedPending(convColdStale, 300),
      }));

      // 模拟重启前 marker 文件缺失：未完成 ensureRestored 前绝不能复活 stale cold marker
      await fs.unlink(path.join(store.silentHooksDir, `${convRegular}.json`));
      await fs.unlink(path.join(store.silentHooksDir, `${convColdValid}.json`));
      await fs.unlink(path.join(store.silentHooksDir, `${convColdStale}.json`));

      const { paseo } = createMockPaseo({
        agents: {
          "agent-reg": {
            snapshot: {
              id: "agent-reg",
              title: "常规",
              provider: "antigravity",
              model: "gemini-4-neon",
              currentModeId: "full-access",
              cwd: "/tmp/work",
              workspaceId: "ws-1",
              status: "idle",
              archivedAt: null,
              activeTurn: null,
              persistence: { sessionId: convRegular },
            },
            timeline: [],
          },
          "agent-cold-valid": {
            snapshot: {
              id: "agent-cold-valid",
              title: "有效冷缓存",
              provider: "antigravity",
              model: "gemini-4-neon",
              currentModeId: "full-access",
              cwd: "/tmp/work",
              workspaceId: "ws-1",
              status: "idle",
              archivedAt: null,
              activeTurn: null,
              persistence: { sessionId: convColdValid },
            },
            timeline: [],
          },
          "agent-cold-stale": {
            snapshot: {
              id: "agent-cold-stale",
              title: "已切换 Provider 的过期冷缓存",
              provider: "better-paseo-antigravity",
              model: "gemini-4-neon",
              currentModeId: "full-access",
              cwd: "/tmp/work",
              workspaceId: "ws-1",
              status: "idle",
              archivedAt: null,
              activeTurn: null,
              persistence: { sessionId: convColdStale },
            },
            timeline: [],
          },
        },
      });

      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const subHolder: {
        fn: ((state: { status: "ready"; values: ContextHandoffSettings; revision: string }) => void) | null;
      } = { fn: null };
      const fakeServer = {
        registerSettings: () => ({
          read: async () => ({
            status: "ready" as const,
            values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" as const },
            revision: "1",
          }),
          subscribe: (fn: (state: { status: "ready"; values: ContextHandoffSettings; revision: string }) => void) => {
            subHolder.fn = fn;
            return () => undefined;
          },
        }),
        handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        },
        addHook: () => () => undefined,
      } as unknown as PluginServerContext;

      const dispose = serverContribute(fakeServer, {
        store,
        scheduler,
        env: {},
        thresholdEnvFile: null,
      });
      const flushStoreQueue = async () => {
        await Promise.resolve();
        await store.readSilentHandoffSnapshot();
      };
      try {
        await flushStoreQueue();
        assert.deepEqual(
          await fs.readdir(store.silentHooksDir),
          [],
          "restorePendingArchives 核验完成前不得复活任何 marker（含冷缓存）",
        );

        // 触发 ensureRestored：清理 stale cold pending，并在 auto 模式下仅补写有效 cold marker（不写 regular 300K marker）
        const getStateHandler = handlers.get(getSilentHandoffStateRpc.name)!;
        await getStateHandler({}, { paseo });
        await flushStoreQueue();
        assert.equal((await store.getAgentState("agent-cold-stale")).pendingSilentInPlace, undefined);
        assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${convColdValid}.json`]);

        // 切换 smart -> 同时存在 regular 与 cold 两个有效 marker
        assert.ok(subHolder.fn);
        subHolder.fn({ status: "ready", values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }, revision: "2" });
        await flushStoreQueue();
        assert.deepEqual((await fs.readdir(store.silentHooksDir)).sort(), [`${convRegular}.json`, `${convColdValid}.json`].sort());

        // 切回 auto -> 删掉 regular marker，保留 cold marker
        subHolder.fn({ status: "ready", values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }, revision: "3" });
        await flushStoreQueue();
        assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${convColdValid}.json`]);

        // 关闭插件 enabled=false -> 清空全部 marker（含 cold）
        subHolder.fn({ status: "ready", values: { ...DEFAULT_SETTINGS, enabled: false, mainHandoffTriggerMode: "auto" }, revision: "4" });
        await flushStoreQueue();
        assert.deepEqual(await fs.readdir(store.silentHooksDir), []);

        // 重开插件 enabled=true (auto) -> 仅恢复有效 cold marker，绝不复活 stale 或 regular marker
        subHolder.fn({ status: "ready", values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }, revision: "5" });
        await flushStoreQueue();
        assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${convColdValid}.json`]);
      } finally {
        dispose();
      }
    } finally {
      scheduler.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("cold-handoff Astra CR 缺陷修复回归", () => {
  const CONV_ID = "12345678-1234-4234-8234-1234567890ab";

  function makeColdPending(overrides: Partial<PendingSilentInPlaceRecord> = {}): PendingSilentInPlaceRecord {
    return {
      mode: "native_switch",
      strategy: "in-place",
      sourceTurnId: "turn-t1",
      sourceSessionId: CONV_ID,
      sourceProvider: "antigravity",
      sourceModel: "gemini-4-neon",
      sourceModeId: "full-access",
      sourceThinkingOptionId: "xhigh",
      sourceRequestedThinkingOptionId: "xhigh",
      targetProvider: "better-paseo-antigravity",
      targetModel: "gemini-4-neon",
      targetModeId: "full-access",
      targetThinkingOptionId: "xhigh",
      resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
      usedTokens: 135_000,
      handoffThreshold: 120_000,
      handoffFilePath: "/tmp/handoff-cold.md",
      fullTranscriptPath: null,
      resumePrompt: "SUMMARY_T1",
      compactMessageId: "cmp-t1",
      resumeMessageId: "res-t1",
      coldMinIdleSeconds: 300,
      createdAt: "2026-12-23T10:00:00.000Z",
      ...overrides,
    };
  }

  async function writeReceiptFile(
    store: HandoffStateStore,
    agentId: string,
    payload: Record<string, unknown>,
  ) {
    await fs.mkdir(store.silentInterceptsDir, { recursive: true });
    await fs.writeFile(
      store.getSilentInterceptReceiptPath(agentId),
      JSON.stringify(payload, null, 2),
      "utf8",
    );
  }

  function makeAliveSnap(
    agentId: string,
    usedTokens = 135_000,
    provider = "antigravity",
  ): AgentSnapshotLike {
    return {
      id: agentId,
      title: "冷缓存回归主会话",
      provider,
      model: "gemini-4-neon",
      currentModeId: "full-access",
      thinkingOptionId: "xhigh",
      effectiveThinkingOptionId: "xhigh",
      cwd: "/tmp/work",
      workspaceId: "ws-1",
      status: "idle",
      archivedAt: null,
      activeTurn: null,
      lastUsage: { contextWindowUsedTokens: usedTokens },
      persistence: { sessionId: CONV_ID },
    };
  }

  function makeInstrumentablePaseo(options: {
    agentId: string;
    snapshot: AgentSnapshotLike;
    timeline: TimelineEntryLike[];
    onSend?: (text: string, opts?: { activeTurnBehavior?: string; messageId?: string }) => Promise<void>;
  }) {
    const appendedItems: Array<{ id: string; kind: string; data: unknown }> = [];
    const sentMessages: Array<{ text: string; opts?: { activeTurnBehavior?: string; messageId?: string }; markerExistsAtSend: boolean }> = [];
    const base = createMockPaseo({
      agents: {
        [options.agentId]: {
          snapshot: options.snapshot,
          timeline: options.timeline,
          appendedItems,
        },
      },
    });
    const origRef = base.paseo.agents.ref.bind(base.paseo.agents);
    let storeRef: HandoffStateStore | null = null;
    const paseo: PaseoServerLike = {
      ...base.paseo,
      agents: {
        ...base.paseo.agents,
        ref(id: string) {
          const ref = origRef(id);
          if (id !== options.agentId) return ref;
          return {
            ...ref,
            async send(text, sendOpts) {
              const markerPath = path.join(storeRef!.silentHooksDir, `${CONV_ID}.json`);
              const markerExistsAtSend = await fs.access(markerPath).then(() => true, () => false);
              if (options.onSend) {
                await options.onSend(text, sendOpts);
              }
              sentMessages.push({ text, opts: sendOpts, markerExistsAtSend });
            },
          };
        },
      },
    };
    return {
      paseo,
      appendedItems,
      sentMessages,
      bindStore(store: HandoffStateStore) {
        storeRef = store;
      },
    };
  }

  it("P1-1: consumeSilentInterceptReceipt 原子消费立即删盘，hasSilentInterceptReceipt(pending) 只读校验防残文件阻断", async () => {
    const dir = await makeTempDir("cold-fix-consume-");
    try {
      const store = new HandoffStateStore(dir);
      const pending = makeColdPending();
      const nowMs = Date.parse("2026-12-23T10:06:00.000Z");

      // 有效回执：带 pending 的只读探测返回 true 且不删文件；consume 保留原文空白并立即删盘
      await writeReceiptFile(store, "a-consume", {
        version: 1,
        agentId: "a-consume",
        sourceTurnId: "turn-t1",
        conversationId: CONV_ID,
        userMessage: "  保留前导缩进",
        interceptedAtMs: nowMs - 10_000,
      });
      assert.equal(await store.hasSilentInterceptReceipt("a-consume", pending, nowMs), true);
      assert.equal(await store.hasSilentInterceptReceipt("a-consume"), true);
      const valid = await store.consumeSilentInterceptReceipt({ agentId: "a-consume", pending, nowMs });
      assert.equal(valid?.userMessage, "  保留前导缩进");
      assert.equal(await store.hasSilentInterceptReceipt("a-consume"), false);

      // 过期回执：只读探测返回 false（不阻断 marker），consume 返回 null 并立即删盘
      await writeReceiptFile(store, "a-consume", {
        version: 1,
        agentId: "a-consume",
        sourceTurnId: "turn-t1",
        conversationId: CONV_ID,
        userMessage: "too old",
        interceptedAtMs: nowMs - 300_001,
      });
      assert.equal(await store.hasSilentInterceptReceipt("a-consume", pending, nowMs), false);
      assert.equal(await store.consumeSilentInterceptReceipt({ agentId: "a-consume", pending, nowMs }), null);
      assert.equal(await store.hasSilentInterceptReceipt("a-consume"), false);

      // 错回合回执：只读探测返回 false，consume 返回 null 并立即删盘
      await writeReceiptFile(store, "a-consume", {
        version: 1,
        agentId: "a-consume",
        sourceTurnId: "turn-wrong",
        conversationId: CONV_ID,
        userMessage: "wrong turn",
        interceptedAtMs: nowMs - 1_000,
      });
      assert.equal(await store.hasSilentInterceptReceipt("a-consume", pending, nowMs), false);
      assert.equal(await store.consumeSilentInterceptReceipt({ agentId: "a-consume", pending, nowMs }), null);
      assert.equal(await store.hasSilentInterceptReceipt("a-consume"), false);

      // 畸形 JSON：只读探测返回 false，consume 返回 null 并立即删盘
      await fs.writeFile(store.getSilentInterceptReceiptPath("a-consume"), "{broken", "utf8");
      assert.equal(await store.hasSilentInterceptReceipt("a-consume", pending, nowMs), false);
      assert.equal(await store.consumeSilentInterceptReceipt({ agentId: "a-consume", pending, nowMs }), null);
      assert.equal(await store.hasSilentInterceptReceipt("a-consume"), false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("P1-1: 关闭冷缓存后 runAgentTurnAfter 与 restorePendingArchives 先撤 marker、原子消费回执并单次回送（失败不留脏回执）", async () => {
    for (const mode of ["turnAfter", "restore", "turnAfterSendFail", "restoreSendFail"] as const) {
      const dir = await makeTempDir(`cold-fix-disable-${mode}-`);
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const agentId = "agent-cold-disable";
        const nowIso = "2026-12-23T10:05:10.000Z";
        const interceptedAtMs = Date.parse("2026-12-23T10:05:05.000Z");
        const pending = makeColdPending();
        const snap = makeAliveSnap(agentId, 0);
        await store.updateAgentState(agentId, () => ({
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: pending,
        }));
        await writeReceiptFile(store, agentId, {
          version: 1,
          agentId,
          sourceTurnId: "turn-t1",
          conversationId: CONV_ID,
          userMessage: "被截停的关键消息",
          interceptedAtMs,
        });

        let switchCalls = 0;
        const shouldFailSend = mode.endsWith("SendFail");
        const { paseo, appendedItems, sentMessages, bindStore } = makeInstrumentablePaseo({
          agentId,
          snapshot: snap,
          timeline: [makeEntry(1, "turn-t1", { type: "user_message", text: "hi" })],
          onSend: shouldFailSend
            ? async () => {
                throw new Error("transport_down");
              }
            : undefined,
        });
        bindStore(store);

        const deps: HandoffEngineDeps = {
          store,
          scheduler,
          getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
          env: { [AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR]: "0" },
          thresholdEnvFile: null,
          now: () => new Date(nowIso),
          executeInPlaceSwitch: async () => {
            switchCalls += 1;
            return { ok: true } as never;
          },
          logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        };

        if (mode.startsWith("turnAfter")) {
          await handleAgentTurnAfter(
            deps,
            makeTurnEvent(snap, "turn-hook-empty", { kind: "canceled", reason: "hook_terminated" }),
            paseo,
          );
        } else {
          await restorePendingArchives(deps, paseo);
        }

        assert.equal(switchCalls, 0, "冷缓存关闭后严禁触发切换");
        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
        assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), [], "marker 必须已被撤掉");

        if (!shouldFailSend) {
          assert.equal(sentMessages.length, 1);
          assert.equal(sentMessages[0]!.markerExistsAtSend, false, "回送原会话前必须先撤掉 marker");
          assert.equal(sentMessages[0]!.text, "被截停的关键消息");
          assert.equal(sentMessages[0]!.opts?.activeTurnBehavior, "queue");
          assert.equal(
            sentMessages[0]!.opts?.messageId,
            `context-handoff-replay:${agentId}:turn-t1:${interceptedAtMs}`,
          );
          assert.equal(await store.hasSilentInterceptReceipt(agentId), false, "发送成功后必须删回执");
        } else {
          assert.equal(sentMessages.length, 0);
          assert.equal(await store.hasSilentInterceptReceipt(agentId), false, "方案 A：回送失败也绝不留脏回执在磁盘");
          const card = appendedItems.find((i) => i.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
          assert.ok(card, "发送失败必须写时间线提醒卡");
          assert.match((card!.data as InPlaceHandoffNoticeData).reason, /回送 1 条被拦截消息失败/);
        }
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("P1-2: 通道 B 切换首次 connect_failed 后保留原文，后续“继续”合并送达一次；连续超限则回送原会话", async () => {
    // 场景 A：首次 connect_failed -> 第二次手动“继续”成功，通道 B 与“继续”按序合并且仅送达一次
    {
      const dir = await makeTempDir("cold-fix-retain-retry-");
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const agentId = "agent-channel-b";
        const pending = makeColdPending();
        const channelB = `<paseo-message kind="agent-notification" message-id="m-1">子任务已完成：修复通过</paseo-message>`;
        const interceptedAtMs = Date.parse("2026-12-23T10:05:10.000Z");
        await store.updateAgentState(agentId, () => ({
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: pending,
        }));
        await writeReceiptFile(store, agentId, {
          version: 1,
          agentId,
          sourceTurnId: "turn-t1",
          conversationId: CONV_ID,
          userMessage: channelB,
          interceptedAtMs,
        });

        const snap = makeAliveSnap(agentId, 135_000);
        const { paseo, bindStore } = makeInstrumentablePaseo({
          agentId,
          snapshot: snap,
          timeline: [makeEntry(1, "turn-t1", { type: "user_message", text: "hi" })],
        });
        bindStore(store);

        const switchTexts: string[] = [];
        let attempt = 0;
        const deps: HandoffEngineDeps = {
          store,
          scheduler,
          getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
          env: {},
          thresholdEnvFile: null,
          now: () => new Date("2026-12-23T10:05:12.000Z"),
          executeInPlaceSwitch: async (_id, req) => {
            attempt += 1;
            switchTexts.push(req.text);
            if (attempt === 1) {
              return { ok: false as const, kind: "confirmed_failure" as const, code: "connect_failed", error: "连接失败" };
            }
            return { ok: true } as never;
          },
          logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        };

        const r1 = await executeSilentInPlaceHandoff(
          deps,
          { agentId, userMessage: channelB, expectedTurnId: "turn-t1", hookIntercepted: true, interceptedAtMs },
          paseo,
        );
        assert.equal(r1.ok, false);
        const afterFail = (await store.getAgentState(agentId)).pendingSilentInPlace;
        assert.ok(afterFail);
        assert.equal(afterFail!.transientRetryCount, 1);
        assert.deepEqual(afterFail!.retainedInterceptedMessages, [
          { id: `turn-t1:${interceptedAtMs}`, userMessage: channelB, interceptedAtMs },
        ]);
        assert.equal(await store.hasSilentInterceptReceipt(agentId), false, "原文已持久化，回执应清理以便补写 marker");
        assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${CONV_ID}.json`], "未超限应恢复 marker");

        // 第二次人工发“继续”重试成功
        const r2 = await executeSilentInPlaceHandoff(
          deps,
          { agentId, userMessage: "继续", expectedTurnId: "turn-t1", hookIntercepted: false },
          paseo,
        );
        assert.equal(r2.ok, true);
        assert.equal(switchTexts.length, 2);
        const delivered = switchTexts[1]!;
        assert.ok(delivered.includes(channelB), "成功切换请求必须包含保留的通道 B 通知");
        assert.ok(delivered.includes("继续"), "成功切换请求必须包含用户“继续”指令");
        assert.ok(delivered.indexOf(channelB) < delivered.indexOf("继续"), "通道 B 应按序位于“继续”之前");
        assert.equal(delivered.split(channelB).length - 1, 1, "通道 B 通知仅送达一次");
        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    // 场景 B：连续 3 次 connect_failed 超限解除时，保留的通道 B 通知回送原会话不丢失
    {
      const dir = await makeTempDir("cold-fix-retain-exhausted-");
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const agentId = "agent-channel-b-exhausted";
        const pending = makeColdPending();
        const channelB = `<paseo-message kind="agent-notification" message-id="m-2">子任务通知不丢失</paseo-message>`;
        const ts1 = Date.parse("2026-12-23T10:05:10.000Z");
        await store.updateAgentState(agentId, () => ({
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: pending,
        }));
        const snap = makeAliveSnap(agentId, 135_000);
        const { paseo, sentMessages, bindStore } = makeInstrumentablePaseo({
          agentId,
          snapshot: snap,
          timeline: [makeEntry(1, "turn-t1", { type: "user_message", text: "hi" })],
        });
        bindStore(store);

        const deps: HandoffEngineDeps = {
          store,
          scheduler,
          getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
          env: {},
          thresholdEnvFile: null,
          now: () => new Date("2026-12-23T10:05:12.000Z"),
          executeInPlaceSwitch: async () => ({
            ok: false as const,
            kind: "confirmed_failure" as const,
            code: "connect_failed",
            error: "连接失败",
          }),
          logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        };

        await executeSilentInPlaceHandoff(
          deps,
          { agentId, userMessage: channelB, expectedTurnId: "turn-t1", hookIntercepted: true, interceptedAtMs: ts1 },
          paseo,
        );
        await executeSilentInPlaceHandoff(
          deps,
          { agentId, userMessage: "第二次", expectedTurnId: "turn-t1", hookIntercepted: true, interceptedAtMs: ts1 + 1000 },
          paseo,
        );
        const r3 = await executeSilentInPlaceHandoff(
          deps,
          { agentId, userMessage: "第三次", expectedTurnId: "turn-t1", hookIntercepted: true, interceptedAtMs: ts1 + 2000 },
          paseo,
        );
        assert.equal(r3.ok, false);
        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
        assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), []);
        assert.equal(sentMessages.length, 3);
        assert.equal(sentMessages[0]!.markerExistsAtSend, false);
        assert.equal(sentMessages[0]!.text, channelB);
        assert.equal(sentMessages[1]!.text, "第二次");
        assert.equal(sentMessages[2]!.text, "第三次");
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("P1-3: 新回合后清理过期冷 pending（停用期间完成 t2、低水位 canceled t2、restorePendingArchives 尾回合推进）", async () => {
    // ① t1 武装 -> 停用插件 -> 完成 t2 -> 重新启用 -> +301s 不复活 t1 且 t3 放行
    {
      const dir = await makeTempDir("cold-fix-stale-disabled-");
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const agentId = "agent-stale-t2";
        const pending = makeColdPending({ createdAt: "2026-12-23T10:00:00.000Z" });
        await store.updateAgentState(agentId, () => ({
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: pending,
        }));
        const snap = makeAliveSnap(agentId, 135_000);
        const { paseo, bindStore } = makeInstrumentablePaseo({
          agentId,
          snapshot: snap,
          timeline: [makeEntry(1, "turn-t2", { type: "user_message", text: "t2" })],
        });
        bindStore(store);

        let enabled = false;
        let switchCalls = 0;
        const deps: HandoffEngineDeps = {
          store,
          scheduler,
          getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled, mainHandoffTriggerMode: "auto" }),
          env: {},
          thresholdEnvFile: null,
          now: () => new Date("2026-12-23T10:04:59.000Z"),
          executeInPlaceSwitch: async () => {
            switchCalls += 1;
            return { ok: true } as never;
          },
          logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        };

        await handleAgentTurnAfter(deps, makeTurnEvent(snap, "turn-t2", { kind: "completed" }), paseo);
        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined, "停用期间完成 t2 必须清理 t1 冷 pending");
        assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), []);

        // 重新启用并推进到 +301s，t1 不会复活，低水位 t3 放行
        enabled = true;
        deps.now = () => new Date("2026-12-23T10:05:01.000Z");
        await restorePendingArchives(deps, paseo);
        assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), []);
        snap.lastUsage = { contextWindowUsedTokens: 50_000 };
        await handleAgentTurnAfter(deps, makeTurnEvent(snap, "turn-t3", { kind: "completed" }), paseo);
        assert.equal(switchCalls, 0);
        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    // ② 启用态 t1 武装 -> 低水位 canceled t2 -> 清理 t1 冷 pending 与 marker
    {
      const dir = await makeTempDir("cold-fix-stale-canceled-");
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const agentId = "agent-stale-cancel";
        await store.updateAgentState(agentId, () => ({
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: makeColdPending(),
        }));
        const snap = makeAliveSnap(agentId, 80_000);
        const { paseo, bindStore } = makeInstrumentablePaseo({
          agentId,
          snapshot: snap,
          timeline: [makeEntry(2, "turn-t2", { type: "user_message", text: "cancel me" })],
        });
        bindStore(store);
        const deps: HandoffEngineDeps = {
          store,
          scheduler,
          getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
          env: {},
          thresholdEnvFile: null,
          now: () => new Date("2026-12-23T10:02:00.000Z"),
          logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        };
        await handleAgentTurnAfter(
          deps,
          makeTurnEvent(snap, "turn-t2", { kind: "canceled", reason: "user_cancel" }),
          paseo,
        );
        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
        assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), []);
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    // ③ restorePendingArchives 尾回合已变为 t2（无有效回执）-> 清理 t1 冷 pending，绝不复活旧 marker
    {
      const dir = await makeTempDir("cold-fix-stale-restore-");
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const agentId = "agent-stale-restore";
        await store.updateAgentState(agentId, () => ({
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: makeColdPending(),
        }));
        await store.syncAllSilentHookMarkers(false);
        const snap = makeAliveSnap(agentId, 135_000);
        const { paseo, bindStore } = makeInstrumentablePaseo({
          agentId,
          snapshot: snap,
          timeline: [makeEntry(5, "turn-t2", { type: "assistant_message", text: "done t2" })],
        });
        bindStore(store);
        const deps: HandoffEngineDeps = {
          store,
          scheduler,
          getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
          env: {},
          thresholdEnvFile: null,
          now: () => new Date("2026-12-23T10:05:01.000Z"),
          logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        };
        await restorePendingArchives(deps, paseo);
        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
        assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), []);
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("P1-4: 阈值抬高清理、闲置秒数改写 marker、以及 0->120000 反向切换（subscribe 与纯 .env 修改）", async () => {
    // ① 135K 武装后阈值抬高到 180000 重载清理；② 闲置秒数改 900 重载重写 marker 为 900
    {
      const dir = await makeTempDir("cold-fix-config-drift-");
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const agentId = "agent-cfg-drift";
        await store.updateAgentState(agentId, () => ({
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: makeColdPending({ usedTokens: 135_000, coldMinIdleSeconds: 300 }),
        }));
        const snap = makeAliveSnap(agentId, 135_000);
        const { paseo, bindStore } = makeInstrumentablePaseo({
          agentId,
          snapshot: snap,
          timeline: [makeEntry(1, "turn-t1", { type: "assistant_message", text: "ok" })],
        });
        bindStore(store);

        // 改秒数为 900 -> 重写 marker minIdleSeconds=900
        await restorePendingArchives(
          {
            store,
            scheduler,
            getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
            env: { [AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR]: "120000", [AGENT_CTX_COLD_GAP_SECONDS_VAR]: "900" },
            thresholdEnvFile: null,
            now: () => new Date("2026-12-23T10:02:00.000Z"),
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
          },
          paseo,
        );
        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace?.coldMinIdleSeconds, 900);
        const rewrittenMarker = JSON.parse(
          await fs.readFile(path.join(store.silentHooksDir, `${CONV_ID}.json`), "utf8"),
        );
        assert.equal(rewrittenMarker.minIdleSeconds, 900);

        // 抬高阈值到 180000 -> 清理冷 pending 与 marker
        await restorePendingArchives(
          {
            store,
            scheduler,
            getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
            env: { [AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR]: "180000", [AGENT_CTX_COLD_GAP_SECONDS_VAR]: "900" },
            thresholdEnvFile: null,
            now: () => new Date("2026-12-23T10:02:30.000Z"),
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
          },
          paseo,
        );
        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
        assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), []);
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    // ③ 反向从 0 改回 120000（subscribe 触发）
    {
      const dir = await makeTempDir("cold-fix-rev-sub-");
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const envFile = path.join(dir, "thresholds.env");
        await fs.writeFile(envFile, `${AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR}=0\n`, "utf8");
        const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
        const subHolder: {
          fn: ((state: { status: "ready"; values: ContextHandoffSettings; revision: string }) => void) | null;
        } = { fn: null };
        const fakeServer = {
          registerSettings: () => ({
            read: async () => ({
              status: "ready" as const,
              values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" as const },
              revision: "1",
            }),
            subscribe: (fn: (state: { status: "ready"; values: ContextHandoffSettings; revision: string }) => void) => {
              subHolder.fn = fn;
              return () => undefined;
            },
          }),
          handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
            handlers.set(contract.name, handler);
          },
          addHook: () => () => undefined,
        } as unknown as PluginServerContext;
        const { paseo, bindStore } = makeInstrumentablePaseo({
          agentId: "agent-rev-sub",
          snapshot: makeAliveSnap("agent-rev-sub", 135_000),
          timeline: [makeEntry(1, "turn-t1", { type: "assistant_message", text: "ok" })],
        });
        bindStore(store);

        const dispose = serverContribute(fakeServer, {
          store,
          scheduler,
          env: {},
          thresholdEnvFile: envFile,
        });
        try {
          await handlers.get(getSilentHandoffStateRpc.name)!({}, { paseo });
          await store.readSilentHandoffSnapshot();
          assert.equal(store.getSilentHookMarkerPolicy().cold, false);

          // .env 从 0 改回 120000，再触发 subscribe（即使 settings.values 未变）
          await fs.writeFile(envFile, `${AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR}=120000\n`, "utf8");
          subHolder.fn!({
            status: "ready",
            values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" },
            revision: "2",
          });
          await store.readSilentHandoffSnapshot();
          assert.equal(store.getSilentHookMarkerPolicy().cold, true, "subscribe 应按 lastSyncedPolicy 识别冷缓存重启");
        } finally {
          dispose();
        }
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    // ④ 反向从 0 改回 120000（纯 .env 修改，无 subscribe、无重载）
    {
      const dir = await makeTempDir("cold-fix-rev-env-");
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const envFile = path.join(dir, "thresholds.env");
        await fs.writeFile(envFile, `${AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR}=120000\n`, "utf8");
        await store.syncAllSilentHookMarkers({ regular: false, cold: false });
        assert.equal(store.getSilentHookMarkerPolicy().cold, false);

        const agentId = "agent-rev-env";
        const snap = makeAliveSnap(agentId, 135_000);
        const { paseo, bindStore } = makeInstrumentablePaseo({
          agentId,
          snapshot: snap,
          timeline: [
            makeEntry(1, "turn-env-1", { type: "user_message", text: "go" }),
            makeEntry(2, "turn-env-1", { type: "assistant_message", text: "done" }),
          ],
        });
        bindStore(store);

        await handleAgentTurnAfter(
          {
            store,
            scheduler,
            getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
            env: {},
            thresholdEnvFile: envFile,
            now: () => new Date("2026-12-23T10:00:00.000Z"),
            executeInPlaceSwitch: async () => ({ ok: true }) as never,
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
          },
          makeTurnEvent(snap, "turn-env-1", { kind: "completed" }),
          paseo,
        );
        assert.equal(store.getSilentHookMarkerPolicy().cold, true);
        assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${CONV_ID}.json`]);
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("P2-5: 存在有效回执或切换/压缩在途时 syncAllSilentHookMarkers 与 syncSilentHookMarkerForAgent 跳过补写", async () => {
    const dir = await makeTempDir("cold-fix-skip-marker-");
    try {
      const store = new HandoffStateStore(dir);
      const agentId = "agent-with-receipt";
      await store.updateAgentState(agentId, () => ({
        handoffDone: false,
        lastProvider: "antigravity",
        pendingSilentInPlace: makeColdPending(),
      }));
      // 模拟 Hook 已消费 marker 并落盘回执
      await fs.rm(path.join(store.silentHooksDir, `${CONV_ID}.json`), { force: true });
      await writeReceiptFile(store, agentId, {
        version: 1,
        agentId,
        sourceTurnId: "turn-t1",
        conversationId: CONV_ID,
        userMessage: "待消费输入",
        interceptedAtMs: Date.now(),
      });

      await store.syncAllSilentHookMarkers({ regular: true, cold: true });
      assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), [], "有回执时全量同步不得补写 marker");

      await store.syncSilentHookMarkerForAgent(agentId);
      assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), [], "有回执时单会话同步不得补写 marker");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("Plan A-1: 并发两个 turn.after 抢同一回执时锁内原子消费，仅切换一次不重复投递且不误删 pending", async () => {
    const dir = await makeTempDir("plan-a-race-");
    const scheduler = new ArchiveScheduler();
    try {
      const store = new HandoffStateStore(dir);
      const agentId = "agent-race";
      const nowIso = "2026-12-23T10:05:10.000Z";
      const interceptedAtMs = Date.parse("2026-12-23T10:05:05.000Z");
      await store.updateAgentState(agentId, () => ({
        handoffDone: false,
        lastProvider: "antigravity",
        pendingSilentInPlace: makeColdPending(),
      }));
      await writeReceiptFile(store, agentId, {
        version: 1,
        agentId,
        sourceTurnId: "turn-t1",
        conversationId: CONV_ID,
        userMessage: "并发竞态唯一消息",
        interceptedAtMs,
      });

      const snap = makeAliveSnap(agentId, 0);
      const { paseo, sentMessages, bindStore } = makeInstrumentablePaseo({
        agentId,
        snapshot: snap,
        timeline: [makeEntry(1, "turn-t1", { type: "user_message", text: "hi" })],
      });
      bindStore(store);

      let switchCalls = 0;
      let releaseSwitch!: () => void;
      const switchGate = new Promise<void>((resolve) => {
        releaseSwitch = resolve;
      });
      const deps: HandoffEngineDeps = {
        store,
        scheduler,
        getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
        env: {},
        thresholdEnvFile: null,
        now: () => new Date(nowIso),
        executeInPlaceSwitch: async () => {
          switchCalls += 1;
          await switchGate;
          return { ok: true } as never;
        },
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      };

      const p1 = handleAgentTurnAfter(
        deps,
        makeTurnEvent(snap, "turn-hook-empty-1", { kind: "canceled", reason: "hook_terminated" }),
        paseo,
      );
      const p2 = handleAgentTurnAfter(
        deps,
        makeTurnEvent(snap, "turn-hook-empty-2", { kind: "canceled", reason: "hook_terminated" }),
        paseo,
      );
      // 等待第二个 turn.after 跑完锁内路径后再放行首个切换，验证 inFlightHookDispatches 保护窗口
      await new Promise((resolve) => setTimeout(resolve, 30));
      releaseSwitch();
      await Promise.all([p1, p2]);

      assert.equal(switchCalls, 1, "并发 turn.after 只允许触发一次切换");
      assert.equal(sentMessages.length, 0, "不得产生重复回送");
      assert.equal(await store.hasSilentInterceptReceipt(agentId), false);
      assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
    } finally {
      scheduler.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("Plan A-2: 冷回送失败不留脏回执，随后升至 310K（含残余过期回执纵深防御）正常写出 300K silent v1 marker", async () => {
    const dir = await makeTempDir("plan-a-no-block-300k-");
    const scheduler = new ArchiveScheduler();
    try {
      const store = new HandoffStateStore(dir);
      const agentId = "agent-upgrade-310k";
      const snap = makeAliveSnap(agentId, 0);
      await store.updateAgentState(agentId, () => ({
        handoffDone: false,
        lastProvider: "antigravity",
        pendingSilentInPlace: makeColdPending({ usedTokens: 135_000 }),
      }));
      await writeReceiptFile(store, agentId, {
        version: 1,
        agentId,
        sourceTurnId: "turn-t1",
        conversationId: CONV_ID,
        userMessage: "回送会失败的消息",
        interceptedAtMs: Date.parse("2026-12-23T10:05:05.000Z"),
      });

      const { paseo, appendedItems, bindStore } = makeInstrumentablePaseo({
        agentId,
        snapshot: snap,
        timeline: [makeEntry(1, "turn-t1", { type: "user_message", text: "hi" })],
        onSend: async () => {
          throw new Error("send_boom");
        },
      });
      bindStore(store);

      const deps: HandoffEngineDeps = {
        store,
        scheduler,
        getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "silent" }),
        env: { [AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR]: "0" },
        thresholdEnvFile: null,
        now: () => new Date("2026-12-23T10:05:10.000Z"),
        executeInPlaceSwitch: async () => ({ ok: true }) as never,
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      };

      await handleAgentTurnAfter(
        deps,
        makeTurnEvent(snap, "turn-hook-empty", { kind: "canceled", reason: "hook_terminated" }),
        paseo,
      );
      assert.equal(await store.hasSilentInterceptReceipt(agentId), false, "冷回送失败后不得留脏回执");
      assert.ok(appendedItems.some((i) => i.kind === IN_PLACE_HANDOFF_NOTICE_KIND));

      // 纵深防御：人为残留一份过期/错回合回执，也不得阻断后续 300K silent v1 marker
      await writeReceiptFile(store, agentId, {
        version: 1,
        agentId,
        sourceTurnId: "turn-t1",
        conversationId: CONV_ID,
        userMessage: "stale receipt",
        interceptedAtMs: Date.now() - 600_000,
      });
      snap.lastUsage = { contextWindowUsedTokens: 310_000 };
      const origTimeline = paseo.agents.ref(agentId).timeline;
      const upgradedPaseo: PaseoServerLike = {
        ...paseo,
        agents: {
          ...paseo.agents,
          ref(id: string) {
            const ref = paseo.agents.ref(id);
            if (id !== agentId) return ref;
            return {
              ...ref,
              timeline: {
                ...origTimeline,
                refetch: async () => ({
                  epoch: "ep-1",
                  entries: [
                    makeEntry(2, "turn-310k", { type: "user_message", text: "升到 310K" }),
                    makeEntry(3, "turn-310k", { type: "assistant_message", text: "完成" }),
                  ],
                  hasOlder: false,
                  reset: false,
                  staleCursor: false,
                }),
              },
            };
          },
        },
      };
      deps.now = () => new Date();
      await handleAgentTurnAfter(deps, makeTurnEvent(snap, "turn-310k", { kind: "completed" }), upgradedPaseo);
      await store.syncAllSilentHookMarkers({ regular: true, cold: false });
      await store.syncSilentHookMarkerForAgent(agentId);

      const marker = JSON.parse(await fs.readFile(path.join(store.silentHooksDir, `${CONV_ID}.json`), "utf8"));
      assert.equal(marker.sourceTurnId, "turn-310k");
      assert.equal("minIdleSeconds" in marker, false, "300K silent v1 marker 不应包含 minIdleSeconds");
      assert.equal("armedAtMs" in marker, false, "300K silent v1 marker 不应包含 armedAtMs");
    } finally {
      scheduler.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("Plan A-3: 锁外回送前目标会话已切换 Provider 时拦截 send（0 次）并追加提示卡不污染新会话", async () => {
    const dir = await makeTempDir("plan-a-live-provider-guard-");
    const scheduler = new ArchiveScheduler();
    try {
      const store = new HandoffStateStore(dir);
      const agentId = "agent-provider-flipped";
      const snap = makeAliveSnap(agentId, 0, "antigravity");
      await store.updateAgentState(agentId, () => ({
        handoffDone: false,
        lastProvider: "antigravity",
        pendingSilentInPlace: makeColdPending({ sourceProvider: "antigravity" }),
      }));
      await writeReceiptFile(store, agentId, {
        version: 1,
        agentId,
        sourceTurnId: "turn-t1",
        conversationId: CONV_ID,
        userMessage: "绝不能发给新 Provider 的旧消息",
        interceptedAtMs: Date.parse("2026-12-23T10:05:05.000Z"),
      });

      const base = makeInstrumentablePaseo({
        agentId,
        snapshot: snap,
        timeline: [makeEntry(1, "turn-t1", { type: "user_message", text: "hi" })],
      });
      base.bindStore(store);

      // 模拟：锁内 refresh 看到 antigravity，锁外回送前实时 refresh 已切换为 codex
      let refreshCount = 0;
      const origRef = base.paseo.agents.ref.bind(base.paseo.agents);
      const paseo: PaseoServerLike = {
        ...base.paseo,
        agents: {
          ...base.paseo.agents,
          ref(id: string) {
            const ref = origRef(id);
            if (id !== agentId) return ref;
            return {
              ...ref,
              refresh: async () => {
                refreshCount += 1;
                if (refreshCount >= 2) {
                  snap.provider = "codex";
                }
                return { agent: { ...snap } };
              },
            };
          },
        },
      };

      await handleAgentTurnAfter(
        {
          store,
          scheduler,
          getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
          env: { [AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR]: "0" },
          thresholdEnvFile: null,
          now: () => new Date("2026-12-23T10:05:10.000Z"),
          logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        },
        makeTurnEvent(snap, "turn-hook-empty", { kind: "canceled", reason: "hook_terminated" }),
        paseo,
      );

      assert.equal(base.sentMessages.length, 0, "liveProvider 变更后 send 必须为 0 次");
      assert.equal(await store.hasSilentInterceptReceipt(agentId), false, "不留脏回执");
      const card = base.appendedItems.find((i) => i.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
      assert.ok(card, "应追加 Provider 变更跳过回送提示卡");
      assert.match((card!.data as InPlaceHandoffNoticeData).reason, /Provider 已变更.*未污染新会话/);
    } finally {
      scheduler.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("Plan A-4: restorePendingArchives 三边界（refresh 抛错不误删、尾页扫描失败不复活旧 marker、retained 遇尾回合推进回送不静默丢）", async () => {
    // (a) refresh 抛错且 current 为空 -> 保留 pending 与回执，绝不误判 isGone
    {
      const dir = await makeTempDir("plan-a-restore-refresh-err-");
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const agentId = "agent-refresh-err";
        await store.updateAgentState(agentId, () => ({
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: makeColdPending(),
        }));
        await writeReceiptFile(store, agentId, {
          version: 1,
          agentId,
          sourceTurnId: "turn-t1",
          conversationId: CONV_ID,
          userMessage: "未知状态不得误删",
          interceptedAtMs: Date.parse("2026-12-23T10:05:05.000Z"),
        });

        const base = createMockPaseo({ agents: {} });
        const paseo: PaseoServerLike = {
          ...base.paseo,
          agents: {
            ...base.paseo.agents,
            ref: (id) => ({
              ...base.paseo.agents.ref(id),
              current: () => null,
              refresh: async () => {
                throw new Error("rpc_timeout");
              },
            }),
          },
        };

        await restorePendingArchives(
          {
            store,
            scheduler,
            getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
            env: { [AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR]: "0" },
            thresholdEnvFile: null,
            now: () => new Date("2026-12-23T10:05:10.000Z"),
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
          },
          paseo,
        );

        assert.ok((await store.getAgentState(agentId)).pendingSilentInPlace, "refresh 抛错且 current 为空不得误删 pending");
        assert.equal(await store.hasSilentInterceptReceipt(agentId), true, "refresh 抛错且 current 为空不得误删回执");
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    // (b) 尾页扫描抛错 -> 不复活旧 t1 marker，并清理残留 marker
    {
      const dir = await makeTempDir("plan-a-restore-tail-err-");
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const agentId = "agent-tail-err";
        const snap = makeAliveSnap(agentId, 135_000);
        await store.updateAgentState(agentId, () => ({
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: makeColdPending(),
        }));
        const markerPath = path.join(store.silentHooksDir, `${CONV_ID}.json`);
        assert.equal(await fs.access(markerPath).then(() => true, () => false), true);

        const base = createMockPaseo({
          agents: { [agentId]: { snapshot: snap, timeline: [] } },
        });
        const origRef = base.paseo.agents.ref.bind(base.paseo.agents);
        const paseo: PaseoServerLike = {
          ...base.paseo,
          agents: {
            ...base.paseo.agents,
            ref: (id) => {
              const ref = origRef(id);
              if (id !== agentId) return ref;
              return {
                ...ref,
                timeline: {
                  ...ref.timeline,
                  refetch: async () => {
                    throw new Error("timeline_timeout");
                  },
                },
              };
            },
          },
        };

        await restorePendingArchives(
          {
            store,
            scheduler,
            getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
            env: {},
            thresholdEnvFile: null,
            now: () => new Date("2026-12-23T10:05:10.000Z"),
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
          },
          paseo,
        );

        assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), [], "尾页扫描失败必须跳过补写并清理残留 marker");
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }

    // (c) 带 retainedInterceptedMessages 且尾回合已推进 -> 先撤 pending/marker，再回送原会话而不静默删
    {
      const dir = await makeTempDir("plan-a-restore-retained-moved-");
      const scheduler = new ArchiveScheduler();
      try {
        const store = new HandoffStateStore(dir);
        const agentId = "agent-retained-moved";
        const snap = makeAliveSnap(agentId, 135_000);
        const channelB = `<paseo-message kind="agent-notification" message-id="m-r">重启后不丢失通道 B</paseo-message>`;
        const ts = Date.parse("2026-12-23T10:04:00.000Z");
        await store.updateAgentState(agentId, () => ({
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: makeColdPending({
            retainedInterceptedMessages: [{ id: `turn-t1:${ts}`, userMessage: channelB, interceptedAtMs: ts }],
          }),
        }));

        const { paseo, sentMessages, bindStore } = makeInstrumentablePaseo({
          agentId,
          snapshot: snap,
          timeline: [makeEntry(2, "turn-t2", { type: "user_message", text: "截停轮写入" })],
        });
        bindStore(store);

        await restorePendingArchives(
          {
            store,
            scheduler,
            getSettings: async () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }),
            env: {},
            thresholdEnvFile: null,
            now: () => new Date("2026-12-23T10:05:10.000Z"),
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
          },
          paseo,
        );

        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
        assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), []);
        assert.equal(sentMessages.length, 1, "尾回合推进时必须回送 retainedInterceptedMessages");
        assert.equal(sentMessages[0]!.markerExistsAtSend, false);
        assert.equal(sentMessages[0]!.text, channelB);
      } finally {
        scheduler.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("Plan A-5: settingsHandle.subscribe 感知冷缓存阈值与闲置秒数变更（含 0->120000+900s 与抬高至 180K 清理）", async () => {
    const dir = await makeTempDir("plan-a-sub-numeric-");
    const scheduler = new ArchiveScheduler();
    try {
      const store = new HandoffStateStore(dir);
      const envFile = path.join(dir, "thresholds.env");
      const agentId = "agent-sub-num";
      await fs.writeFile(envFile, `${AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR}=0\n${AGENT_CTX_COLD_GAP_SECONDS_VAR}=300\n`, "utf8");
      await store.updateAgentState(agentId, () => ({
        handoffDone: false,
        lastProvider: "antigravity",
        pendingSilentInPlace: makeColdPending({ usedTokens: 135_000, coldMinIdleSeconds: 300 }),
      }));

      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const subHolder: {
        fn: ((state: { status: "ready"; values: ContextHandoffSettings; revision: string }) => void) | null;
      } = { fn: null };
      const fakeServer = {
        registerSettings: () => ({
          read: async () => ({
            status: "ready" as const,
            values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" as const },
            revision: "1",
          }),
          subscribe: (fn: (state: { status: "ready"; values: ContextHandoffSettings; revision: string }) => void) => {
            subHolder.fn = fn;
            return () => undefined;
          },
        }),
        handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        },
        addHook: () => () => undefined,
      } as unknown as PluginServerContext;

      const { paseo, bindStore } = makeInstrumentablePaseo({
        agentId,
        snapshot: makeAliveSnap(agentId, 135_000),
        timeline: [makeEntry(1, "turn-t1", { type: "assistant_message", text: "ok" })],
      });
      bindStore(store);

      const dispose = serverContribute(fakeServer, {
        store,
        scheduler,
        env: {},
        thresholdEnvFile: envFile,
      });
      try {
        // 先完成恢复（初始为 0 关闭），再模拟 0 -> 120000 同时改 900s；先重新注入一条待同步冷 pending
        await handlers.get(getSilentHandoffStateRpc.name)!({}, { paseo });
        await store.readSilentHandoffSnapshot();
        await store.updateAgentState(agentId, () => ({
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: makeColdPending({ usedTokens: 135_000, coldMinIdleSeconds: 300 }),
        }));

        await fs.writeFile(
          envFile,
          `${AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR}=120000\n${AGENT_CTX_COLD_GAP_SECONDS_VAR}=900\n`,
          "utf8",
        );
        subHolder.fn!({
          status: "ready",
          values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" },
          revision: "2",
        });
        await store.readSilentHandoffSnapshot();

        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace?.coldMinIdleSeconds, 900);
        const marker900 = JSON.parse(await fs.readFile(path.join(store.silentHooksDir, `${CONV_ID}.json`), "utf8"));
        assert.equal(marker900.minIdleSeconds, 900, "0->120000 同时改 900s 时 marker 必须重写为 900");

        // 再抬高阈值到 180000（高于 135K），subscribe 触发轻量清理
        await fs.writeFile(
          envFile,
          `${AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR}=180000\n${AGENT_CTX_COLD_GAP_SECONDS_VAR}=900\n`,
          "utf8",
        );
        subHolder.fn!({
          status: "ready",
          values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" },
          revision: "3",
        });
        await store.readSilentHandoffSnapshot();
        assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
        assert.deepEqual(await fs.readdir(store.silentHooksDir).catch(() => []), []);
      } finally {
        dispose();
      }
    } finally {
      scheduler.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
