import assert from "node:assert/strict";
import fs from "node:fs/promises";
import Module, { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginComposer } from "@getpaseo/plugin/client";
import type { SilentHandoffClient } from "../client/silent-handoff";
import serverContribute from "../index.server";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  buildPreviousReplyCardData,
  buildSilentInPlaceMergedPrompt,
  type TimelineEntryLike,
} from "../server/extractor";
import {
  ArchiveScheduler,
  classifyMainTurnWorkflowState,
  dismissSilentInPlaceHandoff,
  executeSilentInPlaceHandoff,
  findHookInterceptedEmptyNoticeTimestampMs,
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
import {
  extractConversationId,
  HandoffStateStore,
  isHookInterceptSupportedProvider,
  isSilentInPlaceHookSupported,
} from "../server/state";
import {
  dismissSilentInPlaceHandoffRpc,
  executeSilentInPlaceHandoffRpc,
  FORK_CONTEXT_SOURCE_ID,
  getSilentHandoffStateRpc,
  silentHandoffStateSnapshotSchema,
  type SilentHandoffStateSnapshot,
} from "../shared/rpc";
import {
  allowsSilentMainHandoff,
  contextHandoffSettingsSchema,
  DEFAULT_SETTINGS,
  resolveMainHandoffTriggerMode,
  type ContextHandoffSettings,
} from "../shared/settings";
import {
  AGY_EMPTY_TURN_WARNING_MESSAGE,
  HANDOFF_NOTICE_KIND,
  HANDOFF_PREVIOUS_REPLY_KIND,
  HANDOFF_PREVIOUS_REPLY_MAX_BYTES,
  HANDOFF_PREVIOUS_REPLY_MAX_JSON_BYTES,
  IN_PLACE_HANDOFF_NOTICE_KIND,
} from "../shared/timeline";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

interface RenderedElement {
  type: unknown;
  props: Record<string, unknown>;
}

const MOCK_THEME = {
  mode: "dark" as const,
  colors: {
    surface0: "#0f1115",
    surface1: "#181b21",
    surface2: "#1f242d",
    border: "#2a2f3a",
    foreground: "#e6ebf2",
    foregroundMuted: "#8b949e",
    accent: "#3b82f6",
    accentForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
    statusInfo: "#38bdf8",
  },
} as unknown as PluginTheme;

function collectTree(node: unknown): { texts: string[]; elements: RenderedElement[] } {
  const texts: string[] = [];
  const elements: RenderedElement[] = [];
  const visit = (cur: unknown) => {
    if (cur === null || cur === undefined || typeof cur === "boolean") return;
    if (typeof cur === "string" || typeof cur === "number") {
      texts.push(String(cur));
      return;
    }
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    if (typeof cur === "object" && "type" in cur && "props" in cur) {
      const el = cur as RenderedElement;
      elements.push(el);
      visit(el.props.children);
    }
  };
  visit(node);
  return { texts, elements };
}

/** 在 Node 测试环境下以轻量 React Native 替身加载真实 client/silent-handoff.tsx 模块。 */
function loadSilentHandoffModule() {
  const req = createRequire(import.meta.url);
  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const originalLoad = modInternals._load;
  const jsxFactory = (type: unknown, props: Record<string, unknown> | null) => ({
    type,
    props: props ?? {},
  });
  modInternals._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === "react-native") {
      return { View: "View", Text: "Text", Pressable: "Pressable" };
    }
    if (request === "react/jsx-runtime" || request === "react/jsx-dev-runtime") {
      return { jsx: jsxFactory, jsxs: jsxFactory, jsxDEV: jsxFactory, Fragment: "Fragment" };
    }
    if (request === "@getpaseo/plugin/client/ui") {
      return {
        Action: "Action",
        Icon: "Icon",
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  const absPath = path.resolve(import.meta.dirname, "../client/silent-handoff.tsx");
  delete req.cache[absPath];
  try {
    return req(absPath) as typeof import("../client/silent-handoff");
  } finally {
    modInternals._load = originalLoad;
  }
}

const {
  registerSilentHandoffContributions,
  SILENT_IN_PLACE_COMPOSER_ACTION_ID,
} = loadSilentHandoffModule();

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
      address: { serverId: "synthetic-b2", agentId: id },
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
  it("defaults mainHandoffTriggerMode to smart, preserves legacy silentMainHandoff compat, and enforces strict invariants", () => {
    assert.equal(DEFAULT_SETTINGS.mainHandoffTriggerMode, "smart");
    assert.equal(DEFAULT_SETTINGS.silentMainHandoff, false);

    // 配置向后兼容解析矩阵
    assert.equal(resolveMainHandoffTriggerMode({ silentMainHandoff: false }), "smart");
    assert.equal(resolveMainHandoffTriggerMode({ silentMainHandoff: true }), "silent");
    assert.equal(
      resolveMainHandoffTriggerMode(contextHandoffSettingsSchema.parse({ silentMainHandoff: true })),
      "silent",
    );
    assert.equal(
      resolveMainHandoffTriggerMode(contextHandoffSettingsSchema.parse({ silentMainHandoff: false })),
      "smart",
    );
    assert.equal(
      resolveMainHandoffTriggerMode({ mainHandoffTriggerMode: "smart", silentMainHandoff: false }),
      "smart",
    );
    assert.equal(
      resolveMainHandoffTriggerMode({ mainHandoffTriggerMode: "auto", silentMainHandoff: true }),
      "auto",
    );
    assert.equal(
      resolveMainHandoffTriggerMode({ mainHandoffTriggerMode: "silent", silentMainHandoff: false }),
      "silent",
    );

    // allowsSilentMainHandoff 矩阵
    assert.equal(allowsSilentMainHandoff({ mainHandoffTriggerMode: "smart", silentMainHandoff: false }), true);
    assert.equal(allowsSilentMainHandoff({ mainHandoffTriggerMode: "silent", silentMainHandoff: false }), true);
    assert.equal(allowsSilentMainHandoff({ silentMainHandoff: true }), true);
    assert.equal(allowsSilentMainHandoff({ silentMainHandoff: false }), true);
    assert.equal(allowsSilentMainHandoff({ mainHandoffTriggerMode: "auto", silentMainHandoff: false }), false);
    assert.equal(allowsSilentMainHandoff({ mainHandoffTriggerMode: "auto", silentMainHandoff: true }), false);

    // 单一事实源不变量：silent 模式正常完成回合走静默；auto 恒 false；subagent / failed / canceled / midTurn 恒 false
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { silentMainHandoff: true }, role: "main", outcomeKind: "completed", isMidTurnTriggered: false }),
      true,
    );
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { mainHandoffTriggerMode: "auto", silentMainHandoff: true }, role: "main", outcomeKind: "completed", isMidTurnTriggered: false }),
      false,
    );
    // 无时间线证据时（空回复）smart 模式保守返回 false 自动续跑
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { silentMainHandoff: false }, role: "main", outcomeKind: "completed", isMidTurnTriggered: false }),
      false,
    );
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { silentMainHandoff: true }, role: "subagent", outcomeKind: "completed", isMidTurnTriggered: false }),
      false,
    );
    assert.equal(
      shouldUseSilentMainHandoff({
        settings: { mainHandoffTriggerMode: "smart", silentMainHandoff: false },
        role: "subagent",
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        workflowState: "settled",
      }),
      false,
    );
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { silentMainHandoff: true }, role: "main", outcomeKind: "canceled", isMidTurnTriggered: false }),
      false,
    );
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { silentMainHandoff: true }, role: "main", outcomeKind: "failed", isMidTurnTriggered: false }),
      false,
    );
    assert.equal(
      shouldUseSilentMainHandoff({ settings: { silentMainHandoff: true }, role: "main", outcomeKind: "completed", isMidTurnTriggered: true }),
      false,
    );
  });

  it("classifyMainTurnWorkflowState accurately separates settled vs in_progress across 10 real-world scenarios", () => {
    // 1) 20:46 同构已交付收口（全 [x] todo + 汇报已全部落地）-> settled
    const delivered2046Entries = [
      makeEntry(1, "t1", { type: "user_message", text: "落地并验证方案 A" }),
      makeEntry(2, "t1", {
        type: "todo",
        items: [
          { text: "实现配置升级", completed: true, status: "completed" },
          { text: "执行全量回归验证", completed: true, status: "completed" },
        ],
      }),
      makeEntry(3, "t1", {
        type: "assistant_message",
        text: "**已全部落地并验证通过**，全部 350 条测试 0 fail。如需继续优化或提交请告知。",
      }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: delivered2046Entries,
        turnId: "t1",
      }),
      "settled",
    );

    // 2) 带未完成 todo 但末段明确等待用户拍板/审批 -> settled
    const waitingPlanApproval = [
      makeEntry(1, "t1", {
        type: "todo",
        items: [
          { text: "出方案对比", completed: true, status: "completed" },
          { text: "写代码实现", completed: false, status: "pending" },
        ],
      }),
      makeEntry(2, "t1", {
        type: "assistant_message",
        text: "方案 A/B 对比见上表，**请您拍板确认是否开始执行方案 A**。",
      }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: waitingPlanApproval,
        turnId: "t1",
      }),
      "settled",
    );

    // 3) 普通问答（无 todo、无继续推进信号）-> settled
    const ordinaryQa = [
      makeEntry(1, "t1", { type: "user_message", text: "解释一下 Paseo ChatFooterItem 的挂载位置" }),
      makeEntry(2, "t1", {
        type: "assistant_message",
        text: "ChatFooterItem 渲染在滚动聊天区底部、输入框与审批卡上方，占满聊天列宽度。",
      }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: ordinaryQa,
        turnId: "t1",
      }),
      "settled",
    );

    // 4) 带未完成 todo 且正在推进中（无等待用户确认信号）-> in_progress
    const unfinishedTodoWorking = [
      makeEntry(1, "t1", {
        type: "todo",
        items: [
          { text: "修改服务端引擎", completed: true, status: "completed" },
          { text: "修改客户端 UI", completed: false, status: "in_progress" },
        ],
      }),
      makeEntry(2, "t1", {
        type: "assistant_message",
        text: "服务端引擎改动已完成，编译通过。",
      }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: unfinishedTodoWorking,
        turnId: "t1",
      }),
      "in_progress",
    );

    // 5) 350K 盘中强刹 / failed / canceled -> in_progress
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: true,
        entries: delivered2046Entries,
        turnId: "t1",
      }),
      "in_progress",
    );
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "failed",
        isMidTurnTriggered: false,
        entries: delivered2046Entries,
        turnId: "t1",
      }),
      "in_progress",
    );
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "canceled",
        isMidTurnTriggered: false,
        entries: delivered2046Entries,
        turnId: "t1",
      }),
      "in_progress",
    );

    // 6) 无 todo 但末段明确声明自动继续推进 -> in_progress
    const explicitContinuing = [
      makeEntry(1, "t1", {
        type: "assistant_message",
        text: "定位到根因在路由表，接下来我将立即修复并补齐单测。",
      }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: explicitContinuing,
        turnId: "t1",
      }),
      "in_progress",
    );

    // 7) 空回复（本轮无非空 assistant_message）-> in_progress
    const emptyReply = [
      makeEntry(1, "t1", { type: "user_message", text: "跑一下验证" }),
      makeEntry(2, "t1", { type: "assistant_message", text: "   \n  " }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: emptyReply,
        turnId: "t1",
      }),
      "in_progress",
    );

    // 8) 本轮仍有 running / pending 的 tool_call -> in_progress
    const pendingToolCall = [
      makeEntry(1, "t1", { type: "tool_call", name: "run_checks", status: "running" }),
      makeEntry(2, "t1", { type: "assistant_message", text: "已提交执行，请等待结果。" }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: pendingToolCall,
        turnId: "t1",
      }),
      "in_progress",
    );

    // 9) 超过 1200 字前旧段落出现「未完待续」引用，末尾窗口明确已收口 -> settled
    const oldQuotedSignal = [
      makeEntry(1, "t1", {
        type: "assistant_message",
        text: `历史日志引用：未完待续，接下来我将继续排查。\n${"说明文档正文内容。".repeat(200)}\n本次分析已全部完成，请确认是否采纳。`,
      }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: oldQuotedSignal,
        turnId: "t1",
      }),
      "settled",
    );

    // 10) 无 entries 时优雅回退 tailEntries
    assert.equal(
      shouldUseSilentMainHandoff({
        settings: { mainHandoffTriggerMode: "smart", silentMainHandoff: false },
        role: "main",
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        tailEntries: ordinaryQa,
        turnId: "t1",
      }),
      true,
    );

    // 11) CR P1-1 回归：存在未完成 todo 且末段含阶段性完成词组（均已完成/已提交至）但无等待用户拍板信号 -> 必须保持 in_progress，绝不中断多步续跑
    const interimStageCompleteWithUnfinishedTodo = [
      makeEntry(1, "t1", {
        type: "todo",
        items: [
          { text: "步骤 1-2：后端改动与单测", completed: true, status: "completed" },
          { text: "步骤 3：前端组件适配", completed: false, status: "in_progress" },
        ],
      }),
      makeEntry(2, "t1", {
        type: "assistant_message",
        text: "后端接口与单测均已完成，已提交至开发分支，开始修改前端组件。",
      }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: interimStageCompleteWithUnfinishedTodo,
        turnId: "t1",
      }),
      "in_progress",
    );

    // 12) 真实复现 b30f0538 Round 2：旧 Todo 全勾 + 助手首句宣告 320K 硬停锁死 + 后附超 1200 字 UI 卡 -> 必须判 in_progress 且 smart 立刻自动交接
    const hardLockReplyWithLongUiCard = [
      makeEntry(1, "t1", {
        type: "todo",
        items: [
          { text: "补齐预发分支", completed: true, status: "completed" },
          { text: "全量回读验真", completed: true, status: "completed" },
        ],
      }),
      makeEntry(2, "t1", {
        type: "assistant_message",
        text:
          "工具已达 320K 硬停锁死，当前会话的查询/执行工具已被安全门禁锁定，直接发送「继续」无法执行后续内网文档检索；请**新开会话**（或先在本会话发送 `/compact` 压缩上下文）再继续核验。\n\n```ui\n" +
          "Card(\"状态\", [Text(\"" +
          "进度已完整保存，请新开会话继续。".repeat(120) +
          "\")])\n```",
      }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: hardLockReplyWithLongUiCard,
        turnId: "t1",
      }),
      "in_progress",
    );
    assert.equal(
      shouldUseSilentMainHandoff({
        settings: { mainHandoffTriggerMode: "smart", silentMainHandoff: false },
        role: "main",
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: hardLockReplyWithLongUiCard,
        turnId: "t1",
      }),
      false,
    );
    // 显式 pure silent 模式仍尊重用户强制配置
    assert.equal(
      shouldUseSilentMainHandoff({
        settings: { mainHandoffTriggerMode: "silent", silentMainHandoff: false },
        role: "main",
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: hardLockReplyWithLongUiCard,
        turnId: "t1",
      }),
      true,
    );

    // 13) 真实复现 b30f0538 Round 1：本轮 tool_call 被 [单Turn硬停防线] 硬阻断（即便末段总结未复述硬停文案且 Todo 全勾）-> 必须判 in_progress
    const hardLockBlockedToolTurn = [
      makeEntry(1, "t1", {
        type: "todo",
        items: [{ text: "源码盘点", completed: true, status: "completed" }],
      }),
      makeEntry(2, "t1", {
        type: "tool_call",
        name: "call_mcp_tool",
        status: "failed",
        error:
          "tool call denied by pre-tool hook: [单Turn硬停防线] 主会话当前上下文已达 321K（>=320K 单Turn硬阻断线，高于 300K 门禁），已硬阻断 `call_mcp_tool`。",
      }),
      makeEntry(3, "t1", {
        type: "assistant_message",
        text: "调研进度已落盘至交接快照，请确认下一步。",
      }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: hardLockBlockedToolTurn,
        turnId: "t1",
      }),
      "in_progress",
    );

    // 14) 边界防误伤：普通工具报错（非硬停防线）或仅在历史回合/中间正文提及硬停概念且已收口 -> 仍保持 settled
    const ordinaryFailedToolSettled = [
      makeEntry(1, "t0", {
        type: "tool_call",
        name: "call_mcp_tool",
        status: "failed",
        error: "[单Turn硬停防线] 历史旧回合报错不应影响当前回合",
      }),
      makeEntry(2, "t1", {
        type: "tool_call",
        name: "run_command",
        status: "failed",
        error: "ENOENT: no such file or directory",
      }),
      makeEntry(3, "t1", {
        type: "assistant_message",
        text:
          `${"前置背景说明正文内容。".repeat(40)}\n设计文档中讨论过工具已达 320K 硬停锁死的处理机制。\n${"后续收口结论说明内容。".repeat(160)}\n本次答复已全部完成，请确认。`,
      }),
    ];
    assert.equal(
      classifyMainTurnWorkflowState({
        outcomeKind: "completed",
        isMidTurnTriggered: false,
        entries: ordinaryFailedToolSettled,
        turnId: "t1",
      }),
      "settled",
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
    const composerActionHolder: { id: string; fn: (() => unknown) | null } = { id: "", fn: null };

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
      addComposerItem: ({ id, Component }: { id: string; Component: () => unknown }) => {
        composerActionHolder.id = id;
        composerActionHolder.fn = Component;
        return () => undefined;
      },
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

    let activeComposerForAction: PluginComposer = inPlaceComp as unknown as PluginComposer;
    let tickA = 0;
    const ctrl = registerSilentHandoffContributions(client, {
      attachTimeoutMs: 50,
      attachRetryDelaysMs: [10],
      hooks: {
        useComposer: () => activeComposerForAction,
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
        useState: ((init: unknown) => [tickA, (v: unknown) => { tickA = typeof v === "function" ? (v as (n: number) => number)(tickA) : Number(v); }]) as unknown as typeof import("react").useState,
      },
    });

    // 挂载 bridge 以绑定 toast，且确认绝不注册旧 ComposerPill
    assert.ok(bridgeHolder.fn);
    assert.equal(composerActionHolder.id, SILENT_IN_PLACE_COMPOSER_ACTION_ID);
    assert.ok(composerActionHolder.fn);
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
          hookInterceptSupported: false,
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
    assert.equal(pills.size, 0);

    // B1: 输入框底栏 Action 空草稿显示「立即切换」，输入文字后切换为「切换并发送」
    const renderAction = () => composerActionHolder.fn!() as RenderedElement | null;
    assert.equal(renderAction()?.type, "Action");
    assert.equal(renderAction()?.props.title, "立即切换");
    inPlaceComp.prompt = "帮我继续查 bug";
    assert.equal(renderAction()?.props.title, "切换并发送");

    // B1 附件防丢：草稿带附件时拦截并 Toast 提示，0 次 RPC
    inPlaceComp.attachments = [
      { sourceId: "file", item: { id: "f1", identifier: "f1", title: "a.ts", url: "file:///a.ts", text: "x", resourceType: "file" } },
    ];
    rpcCalls = [];
    await (renderAction()?.props.onPress as () => Promise<void>)();
    assert.equal(rpcCalls.filter((c) => c.name === executeSilentInPlaceHandoffRpc.name).length, 0);
    assert.ok(toasts.some((t) => t.message.includes("暂不支持携带草稿附件")));
    assert.equal(inPlaceComp.attachments.length, 1);

    // 移除附件后：模拟等待期间用户修改草稿 -> RPC 成功后保留用户新草稿不被清空！
    inPlaceComp.attachments = [];
    executeHandler = async () => {
      inPlaceComp.prompt = "等待期间用户改写的新草稿";
      return { ok: true, agentId: "main-1", mode: "native_switch" };
    };
    await (renderAction()?.props.onPress as () => Promise<void>)();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(inPlaceComp.prompt, "等待期间用户改写的新草稿");
    assert.equal(renderAction(), null);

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
    await (renderAction()?.props.onPress as () => Promise<void>)();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(inPlaceComp.prompt, "");

    // 重新推入 B1 并测试 dismissPendingInPlace 清除 pending 与 Action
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
    assert.notEqual(renderAction(), null);
    await ctrl.dismissPendingInPlace("main-1");
    assert.equal(renderAction(), null);
    assert.ok(rpcCalls.some((c) => c.name === dismissSilentInPlaceHandoffRpc.name));

    // 非待切会话 composer 返回 null
    activeComposerForAction = newComp as unknown as PluginComposer;
    assert.equal(renderAction(), null);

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

  it("Auto mode (mainHandoffTriggerMode=auto): in-place auto-switches with anti-repetition prompt and no previous-reply card", async () => {
    const dir = await makeTempDir("ch-auto-inplace-");
    const store = new HandoffStateStore(dir);
    const switches: Array<Record<string, unknown>> = [];
    const mainSnap: AgentSnapshotLike = {
      id: "main-auto-ip",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "强制自动原地交接",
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
        mainHandoffTriggerMode: "auto",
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

  it("Auto mode (mainHandoffTriggerMode=auto): new-session auto-sends prompt and appends redacted <=56KB previous-reply card idempotently", async () => {
    const dir = await makeTempDir("ch-auto-new-");
    const store = new HandoffStateStore(dir);
    const mainSnap: AgentSnapshotLike = {
      id: "main-auto-new",
      provider: "legacy",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "强制自动新建接力",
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
      getSettings: () => ({ ...DEFAULT_SETTINGS, mainHandoffTriggerMode: "auto", mainHandoffStrategy: "new-session" }),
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

  it("Smart mode end-to-end: settled turn enters silent ready with 0 LLM switches, consecutive settled turns dedupe ready card, and subsequent in_progress turn auto-clears pending and switches", async () => {
    const dir = await makeTempDir("ch-smart-e2e-");
    const store = new HandoffStateStore(dir);
    let broadcastCount = 0;
    const switches: Array<Record<string, unknown>> = [];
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

    const mainSnap: AgentSnapshotLike = {
      id: "main-smart-e2e",
      provider: "antigravity",
      model: "gemini-4-neon",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      title: "方案 A 智能分流端到端",
      currentModeId: "default",
      thinkingOptionId: "high",
      persistence: { sessionId: "sess-smart-1" },
      labels: {},
      lastUsage: { contextWindowUsedTokens: 295_000 },
      archivedAt: null,
      activeTurn: null,
    };
    const mainState: MockAgentState = {
      snapshot: mainSnap,
      timeline: [
        makeEntry(1, "t1", { type: "user_message", text: "落地并验证本次重构" }),
        makeEntry(2, "t1", {
          type: "todo",
          items: [
            { text: "修改代码", completed: true, status: "completed" },
            { text: "运行单测", completed: true, status: "completed" },
          ],
        }),
        makeEntry(3, "t1", {
          type: "assistant_message",
          text: "全部改动已落地并验证通过，请确认是否推送。",
        }),
      ],
      commands: [],
      sentMessages: [],
      appendedItems: [],
      archived: false,
    };
    const { paseo } = createMockPaseo({
      agents: { "main-smart-e2e": mainState },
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
        mainHandoffTriggerMode: "smart",
        silentMainHandoff: false,
        mainHandoffStrategy: "auto",
        mainHandoffProviderModel: "codex/gpt-6.3-astra",
        mainHandoffThinkingOptionId: "high",
      }),
      onSilentHandoffStateChange: () => {
        broadcastCount += 1;
      },
      executeInPlaceSwitch: async (_id, params) => {
        switches.push(params as unknown as Record<string, unknown>);
        resolveSwitch();
        return {
          ok: true as const,
          deliveryStatus: "queued" as const,
          outcome: { ok: true, agent: { id: "main-smart-e2e", provider: params.provider, model: params.model } },
        } as Awaited<ReturnType<NonNullable<HandoffEngineDeps["executeInPlaceSwitch"]>>>;
      },
    };

    // 1) 第 1 轮已收口（20:46 同构全 [x] todo）：进入静默待切，0 次 switchAgentProvider，写 1 张 ready 卡，且 getSilentHandoffState 在 smart 下不返回空
    await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t1"), paseo);
    assert.equal(switches.length, 0);
    assert.equal(scheduledSwitchFns.length, 0);
    const state1 = await store.getAgentState("main-smart-e2e");
    assert.equal(state1.pendingSilentInPlace?.sourceTurnId, "t1");
    assert.equal(state1.pendingSilentInPlace?.usedTokens, 295_000);
    assert.equal(
      mainState.appendedItems.filter((i) => i.kind === IN_PLACE_HANDOFF_NOTICE_KIND && i.data.status === "ready").length,
      1,
    );
    const smartSnapshot = await getSilentHandoffState(deps);
    assert.equal(smartSnapshot.pendingInPlace.length, 1);
    assert.equal(smartSnapshot.pendingInPlace[0]!.agentId, "main-smart-e2e");
    assert.equal(smartSnapshot.pendingInPlace[0]!.sourceTurnId, "t1");

    // 2) 第 2 轮用户无视底部条继续普通聊了一轮且仍已收口：刷新 pendingSilentInPlace（t2 / 310K）并广播，但绝不重复刷 ready 卡片！
    const broadcastsBeforeT2 = broadcastCount;
    mainSnap.lastUsage = { contextWindowUsedTokens: 310_000 };
    mainState.timeline.push(
      makeEntry(4, "t2", { type: "user_message", text: "再问个小问题，这个配置默认值是什么？" }),
      makeEntry(5, "t2", { type: "assistant_message", text: "默认值为 smart，按需可以切到 auto 或 silent。" }),
    );
    await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t2"), paseo);
    assert.equal(switches.length, 0);
    const state2 = await store.getAgentState("main-smart-e2e");
    assert.equal(state2.pendingSilentInPlace?.sourceTurnId, "t2");
    assert.equal(state2.pendingSilentInPlace?.usedTokens, 310_000);
    assert.ok(broadcastCount > broadcastsBeforeT2);
    assert.equal(
      mainState.appendedItems.filter((i) => i.kind === IN_PLACE_HANDOFF_NOTICE_KIND && i.data.status === "ready").length,
      1,
      "consecutive settled turns must NOT spam duplicate ready cards",
    );

    // 3) 第 3 轮用户发起多步任务判为 in_progress（带未完成 todo）：自动清理旧 pendingSilentInPlace 并立即原地切换续跑
    mainSnap.lastUsage = { contextWindowUsedTokens: 325_000 };
    mainState.timeline.push(
      makeEntry(6, "t3", { type: "user_message", text: "开始执行三步大重构" }),
      makeEntry(7, "t3", {
        type: "todo",
        items: [
          { text: "步骤 1：改协议", completed: true, status: "completed" },
          { text: "步骤 2：改服务端", completed: false, status: "in_progress" },
          { text: "步骤 3：补回归测试", completed: false, status: "pending" },
        ],
      }),
      makeEntry(8, "t3", { type: "assistant_message", text: "步骤 1 已完成，继续推进后续步骤。" }),
    );
    await handleAgentTurnAfter(deps, makeTurnEvent(mainSnap, "t3"), paseo);
    assert.equal((await store.getAgentState("main-smart-e2e")).pendingSilentInPlace, undefined);
    assert.equal(scheduledSwitchFns.length, 1);
    scheduledSwitchFns[0]!();
    await switchDone;
    assert.equal(switches.length, 1);
    scheduler.dispose();
  });

  it("Auto mode (mainHandoffTriggerMode=auto): returns empty getSilentHandoffState, clears residual pendingSilentInPlace, and removes mounted client pills", async () => {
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
      getSettings: () => ({ ...DEFAULT_SETTINGS, mainHandoffTriggerMode: "auto", mainHandoffStrategy: "new-session" }),
      onSilentHandoffStateChange: () => { broadcastCount += 1; },
    };

    // 1. mainHandoffTriggerMode=auto 时 getSilentHandoffState 返回空列表，但保留 epochId 与 revision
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
    let composerActionId = "";
    const composerActionBox: { fn: (() => unknown) | null } = { fn: null };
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
      addComposerItem: ({ id, Component }: { id: string; Component: () => unknown }) => {
        composerActionId = id;
        composerActionBox.fn = Component;
        return () => undefined;
      },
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

    let tickPillTest = 0;
    const ctrl = registerSilentHandoffContributions(client, {
      hooks: {
        useComposer: () => comp as unknown as PluginComposer,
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
        useState: ((init: unknown) => [tickPillTest, (v: unknown) => { tickPillTest = typeof v === "function" ? (v as (n: number) => number)(tickPillTest) : Number(v); }]) as unknown as typeof import("react").useState,
      },
    });
    assert.ok(bridgeHolder.fn);
    assert.equal(composerActionId, SILENT_IN_PLACE_COMPOSER_ACTION_ID);
    assert.ok(composerActionBox.fn);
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
    assert.equal(pills.size, 0);
    assert.equal((composerActionBox.fn() as RenderedElement | null)?.type, "Action");

    // 将 mainHandoffTriggerMode 切为 auto 后重新渲染 -> 立即隐藏输入框底栏 Action（返回 null）
    currentSettings = { ...DEFAULT_SETTINGS, mainHandoffTriggerMode: "auto", silentMainHandoff: false };
    bridgeHolder.fn({ workspaceId: "ws-1", agentId: "main-pill-1" });
    assert.equal(composerActionBox.fn(), null);
    ctrl.dispose();
  });

  it("SilentInPlaceComposerAction: never registers addChatFooterItem or addComposerPill, mounts idempotent <Action /> in composer bar, guards draft & double-mount re-entrancy", async () => {
    let pillAddCalls = 0;
    let footerAddCalls = 0;
    let composerItemId = "";
    let composerActionComponent: (() => unknown) | null = null;
    let subPush: ((s: SilentHandoffStateSnapshot) => void) | null = null;
    const toasts: Array<{ message: string; variant?: string }> = [];
    const rpcCalls: Array<{ name: string; input: unknown }> = [];
    let executeHandler: (input: unknown) => Promise<unknown> = async () => ({
      ok: true,
      agentId: "main-action-1",
      mode: "native_switch",
    });

    const comp = {
      context: "agent" as "agent" | "draft",
      prompt: "",
      attachments: [] as Array<{ sourceId: string; item: { id: string } }>,
      setPrompt(v: string) {
        this.prompt = v;
      },
      addAttachment() {},
      async focus() {},
      agent: { provider: "antigravity", model: "gemini-4-neon" },
    };

    let currentSettings: ContextHandoffSettings = {
      ...DEFAULT_SETTINGS,
      mainHandoffTriggerMode: "smart",
      silentMainHandoff: false,
    };

    const client = {
      paseo: {
        agents: {
          list: async () => ({
            entries: [{ agent: { id: "main-action-1", workspaceId: "ws-1", status: "idle", archivedAt: null } }],
          }),
        },
      },
      composers: ({ agentId }: { agentId?: string }) => (agentId === "main-action-1" ? [comp] : []),
      addComposerPill: () => {
        pillAddCalls += 1;
        return { update() {}, remove() {} };
      },
      addChatFooterItem: () => {
        footerAddCalls += 1;
        return () => undefined;
      },
      addComposerItem: ({ id, Component }: { id: string; Component: () => unknown }) => {
        composerItemId = id;
        composerActionComponent = Component;
        return () => undefined;
      },
      subscribe: (_c: unknown, _i: unknown, onEvent: (s: SilentHandoffStateSnapshot) => void) => {
        subPush = onEvent;
        return Object.assign(() => undefined, { ready: Promise.resolve(), release: async () => undefined });
      },
      rpc: async (contract: { name: string }, input: unknown) => {
        rpcCalls.push({ name: contract.name, input });
        if (contract.name === getSilentHandoffStateRpc.name) {
          return { epochId: "e-action", revision: 0, pendingNewSessions: [], pendingInPlace: [] };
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

    let tickState = 0;
    const effectCleanups: Array<() => void> = [];
    const ctrl = registerSilentHandoffContributions(client, {
      hooks: {
        useComposer: () => comp as unknown as PluginComposer,
        useComposers: ((selector: { agentId?: string }) =>
          selector.agentId === "main-action-1" ? [comp] : []) as unknown as NonNullable<Parameters<typeof registerSilentHandoffContributions>[1]>["hooks"] extends { useComposers?: infer C } ? C : never,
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
        useToast: () => ({
          show: (message: string, opts?: { variant?: string }) => { toasts.push({ message, variant: opts?.variant }); },
          error: (message: string) => { toasts.push({ message, variant: "error" }); },
        }),
        useEffect: (fn) => {
          const cleanup = fn();
          if (typeof cleanup === "function") effectCleanups.push(cleanup);
        },
        useState: ((init: unknown) => [tickState, (v: unknown) => { tickState = typeof v === "function" ? (v as (n: number) => number)(tickState) : Number(v); }]) as unknown as typeof import("react").useState,
      },
    });

    // 彻底移除 addChatFooterItem 与 addComposerPill 注册，只注册 addComposerItem
    assert.equal(footerAddCalls, 0);
    assert.equal(pillAddCalls, 0);
    assert.equal(composerItemId, SILENT_IN_PLACE_COMPOSER_ACTION_ID);
    assert.ok(composerActionComponent);

    const renderAction = () => composerActionComponent!() as RenderedElement | null;

    // 无待切时返回 null（0 占位）
    assert.equal(renderAction(), null);

    // 推送待切快照（301K）
    subPush!({
      epochId: "e-action",
      revision: 1,
      pendingNewSessions: [],
      pendingInPlace: [
        {
          agentId: "main-action-1",
          mode: "native_switch",
          sourceTurnId: "t1",
          targetProviderModel: "codex/gpt-6.3-astra",
          usedTokens: 301_000,
          handoffFilePath: "/tmp/h.md",
          hookInterceptSupported: true,
          createdAt: "2026-12-20T01:00:00.000Z",
        },
      ],
    });
    assert.equal(pillAddCalls, 0);
    assert.equal(footerAddCalls, 0);
    assert.equal(ctrl.getPendingInPlace("main-action-1")?.hookInterceptSupported, true);

    // draft 上下文返回 null
    comp.context = "draft";
    assert.equal(renderAction(), null);
    comp.context = "agent";

    // 模拟桌面栏 + 溢出抽屉双挂载：两实例同时渲染原生 <Action icon="ArrowRightLeft" /> 且订阅幂等
    const desktopAction = renderAction();
    const overflowAction = renderAction();
    assert.equal(desktopAction?.type, "Action");
    assert.equal(desktopAction?.props.icon, "ArrowRightLeft");
    assert.equal(desktopAction?.props.title, "立即切换");
    assert.equal(desktopAction?.props.disabled, false);
    assert.equal(overflowAction?.type, "Action");
    assert.equal(overflowAction?.props.title, "立即切换");

    // 非空草稿切换文案为「切换并发送」，并发点击双挂载实例只发 1 次 RPC，期间展示「切换中…」+ disabled
    comp.prompt = "请顺便把 E2E 日志也检查一下";
    let resolveRpc!: (v: unknown) => void;
    executeHandler = () => new Promise((resolve) => { resolveRpc = resolve; });
    const draftActionA = renderAction()!;
    const draftActionB = renderAction()!;
    assert.equal(draftActionA.props.title, "切换并发送");
    const p1 = (draftActionA.props.onPress as () => Promise<void>)();
    const busyAction = renderAction()!;
    assert.equal(busyAction.props.title, "切换中…");
    assert.equal(busyAction.props.disabled, true);
    const p2 = (draftActionB.props.onPress as () => Promise<void>)();
    resolveRpc({ ok: true, agentId: "main-action-1", mode: "native_switch" });
    await Promise.all([p1, p2]);
    const execCalls = rpcCalls.filter((c) => c.name === executeSilentInPlaceHandoffRpc.name);
    assert.equal(execCalls.length, 1);
    assert.deepEqual(execCalls[0]!.input, {
      agentId: "main-action-1",
      userMessage: "请顺便把 E2E 日志也检查一下",
      expectedTurnId: "t1",
    });
    assert.equal(comp.prompt, "");
    assert.equal(renderAction(), null);

    // 卸载清理函数可安全执行不抛错
    for (const fn of effectCleanups) fn();

    // 再次推入待切，测试草稿在等待 RPC 期间被改写时不清空新草稿
    comp.prompt = "原草稿";
    subPush!({
      epochId: "e-action",
      revision: 2,
      pendingNewSessions: [],
      pendingInPlace: [
        {
          agentId: "main-action-1",
          mode: "native_switch",
          sourceTurnId: "t2",
          targetProviderModel: "codex/gpt-6.3-astra",
          usedTokens: 305_000,
          handoffFilePath: "/tmp/h2.md",
          createdAt: "2026-12-20T01:02:00.000Z",
        },
      ],
    });
    executeHandler = async () => {
      comp.prompt = "等待期间用户改写的新草稿";
      return { ok: true, agentId: "main-action-1", mode: "native_switch" };
    };
    await (renderAction()!.props.onPress as () => Promise<void>)();
    assert.equal(comp.prompt, "等待期间用户改写的新草稿");

    // 再次推入待切，切设置到 auto 模式时立即隐藏（返回 null）
    subPush!({
      epochId: "e-action",
      revision: 3,
      pendingNewSessions: [],
      pendingInPlace: [
        {
          agentId: "main-action-1",
          mode: "native_switch",
          sourceTurnId: "t3",
          targetProviderModel: "codex/gpt-6.3-astra",
          usedTokens: 312_000,
          handoffFilePath: "/tmp/h3.md",
          createdAt: "2026-12-20T01:04:00.000Z",
        },
      ],
    });
    assert.notEqual(renderAction(), null);
    currentSettings = { ...DEFAULT_SETTINGS, mainHandoffTriggerMode: "auto", silentMainHandoff: false };
    assert.equal(renderAction(), null);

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

    let triggerMode: "smart" | "auto" | "silent" = "silent";
    const ctrl = registerSilentHandoffContributions(client, {
      hooks: {
        useComposers: (() => [comp]) as unknown as NonNullable<Parameters<typeof registerSilentHandoffContributions>[1]>["hooks"] extends { useComposers?: infer C } ? C : never,
        useSettings: (() => ({
          status: "ready",
          revision: "1",
          values: { ...DEFAULT_SETTINGS, mainHandoffTriggerMode: triggerMode, silentMainHandoff: triggerMode === "silent" },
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

    // P2-4：在待切状态形成后切至 auto（关闭静默待切），再点触发应返回 disabled 并给出明确提示而非静默无反应
    triggerMode = "auto";
    bridgeHolder.fn!({ workspaceId: "ws-1", agentId: "main-card-1" });
    const disabledRes = await ctrl.triggerPendingInPlace("main-card-1");
    assert.equal(disabledRes.status, "disabled");
    assert.equal(executeRpcCalls, 0);
    assert.ok(toasts.some((m) => m.includes("当前已关闭")));

    // 重新切回 smart 并移除附件后触发 -> 执行同源 RPC、清空未变草稿并清除 pending
    triggerMode = "smart";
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

  it("extractConversationId & isHookInterceptSupportedProvider validate bare UUID, plugin wrapper, and reject traversal", () => {
    const uuid = "041e3f49-3c23-42e2-89e0-82e7a3e32c56";
    assert.equal(extractConversationId(uuid), uuid);
    assert.equal(
      extractConversationId(`plugin:${JSON.stringify({ version: 1, data: { sessionId: uuid } })}`),
      uuid,
    );
    assert.equal(extractConversationId("conv_safe-12345678"), "conv_safe-12345678");
    // 路径穿越、非法格式、过短/过长、错误版本全部拒绝
    assert.equal(extractConversationId("../etc/passwd"), null);
    assert.equal(extractConversationId("a/b/cdefghij"), null);
    assert.equal(extractConversationId("short12"), null);
    assert.equal(extractConversationId("a".repeat(129)), null);
    assert.equal(extractConversationId('plugin:{"version":2,"data":{"sessionId":"041e3f49-3c23-42e2-89e0-82e7a3e32c56"}}'), null);
    assert.equal(extractConversationId('plugin:{"version":1,"data":{"sessionId":"../evil/../../x"}}'), null);
    assert.equal(extractConversationId("plugin:{not-json"), null);
    assert.equal(extractConversationId(""), null);
    assert.equal(extractConversationId(null), null);

    assert.equal(isHookInterceptSupportedProvider("antigravity"), true);
    assert.equal(isHookInterceptSupportedProvider("better-paseo-antigravity"), true);
    assert.equal(isHookInterceptSupportedProvider("  Antigravity "), true);
    assert.equal(isHookInterceptSupportedProvider("codex"), false);
    assert.equal(isHookInterceptSupportedProvider("codex-alt"), false);
    assert.equal(isHookInterceptSupportedProvider(undefined), false);

    assert.equal(
      isSilentInPlaceHookSupported({ sourceProvider: "antigravity", sourceSessionId: uuid }),
      true,
    );
    assert.equal(
      isSilentInPlaceHookSupported({ sourceProvider: "antigravity", sourceSessionId: "../bad" }),
      false,
    );
    assert.equal(
      isSilentInPlaceHookSupported({ sourceProvider: "codex", sourceSessionId: uuid }),
      false,
    );
  });

  it("synchronizes silent-hooks markers across write, update, clear, disable, restorePendingArchives, and settings subscribe", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-hook-markers-"));
    try {
      const store = new HandoffStateStore(tmpDir);
      const conv1 = "11111111-2222-3333-4444-555555555555";
      const conv2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      const wrappedConv2 = `plugin:${JSON.stringify({ version: 1, data: { sessionId: conv2 } })}`;

      const makePending = (overrides: Record<string, unknown> = {}) => ({
        mode: "native_switch" as const,
        strategy: "auto" as const,
        sourceTurnId: "t1",
        sourceSessionId: conv1,
        sourceProvider: "antigravity",
        sourceModel: "gemini-4-neon",
        sourceModeId: "full-access",
        sourceThinkingOptionId: "xhigh",
        targetProvider: "better-paseo-antigravity",
        targetModel: "gemini-4-neon",
        targetModeId: "full-access",
        resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
        usedTokens: 313_000,
        handoffThreshold: 250_000,
        handoffFilePath: path.join(tmpDir, "h.md"),
        fullTranscriptPath: null,
        resumePrompt: "摘要正文",
        compactMessageId: "c1",
        resumeMessageId: "r1",
        createdAt: "2026-12-21T01:00:00.000Z",
        ...overrides,
      });

      // 1) AGY 写入 pendingSilentInPlace -> 自动原子写入 silent-hooks/<conv1>.json
      await store.updateAgentState("agent-agy", (prev) => ({
        ...prev,
        pendingSilentInPlace: makePending(),
      }));
      const marker1Path = path.join(store.silentHooksDir, `${conv1}.json`);
      const marker1 = JSON.parse(await fs.readFile(marker1Path, "utf8"));
      assert.deepEqual(marker1, {
        version: 1,
        agentId: "agent-agy",
        sourceTurnId: "t1",
        sourceSessionId: conv1,
        conversationId: conv1,
        sourceProvider: "antigravity",
        createdAt: "2026-12-21T01:00:00.000Z",
      });

      // 2) 非 AGY (codex) 写入 pendingSilentInPlace -> 不写 marker
      await store.updateAgentState("agent-codex", (prev) => ({
        ...prev,
        pendingSilentInPlace: makePending({
          sourceProvider: "codex",
          targetProvider: "codex-alt",
          sourceSessionId: "99999999-8888-7777-6666-555555555555",
        }),
      }));
      assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${conv1}.json`]);

      // 3) 更新为 plugin 包装串 conv2 -> 新写 conv2.json 并清理旧 conv1.json
      await store.updateAgentState("agent-agy", (prev) => ({
        ...prev,
        pendingSilentInPlace: makePending({ sourceTurnId: "t2", sourceSessionId: wrappedConv2 }),
      }));
      assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${conv2}.json`]);
      const marker2 = JSON.parse(await fs.readFile(path.join(store.silentHooksDir, `${conv2}.json`), "utf8"));
      assert.equal(marker2.conversationId, conv2);
      assert.equal(marker2.sourceSessionId, wrappedConv2);
      assert.equal(marker2.sourceTurnId, "t2");

      // 4) 禁用/切 auto -> 清空全部残留 marker；重新开启 -> 从 state.json 补写回来
      await store.syncAllSilentHookMarkers(false);
      assert.deepEqual(await fs.readdir(store.silentHooksDir), []);
      await store.syncAllSilentHookMarkers(true);
      assert.deepEqual(await fs.readdir(store.silentHooksDir), [`${conv2}.json`]);

      // 5) 模拟重启恢复（删掉 marker 文件，仅留 state.json）-> restorePendingArchives 补写 marker
      await fs.unlink(path.join(store.silentHooksDir, `${conv2}.json`));
      const storeReloaded = new HandoffStateStore(tmpDir);
      const mockDeps: HandoffEngineDeps = {
        store: storeReloaded,
        scheduler: new ArchiveScheduler(),
        getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
        env: {},
        thresholdEnvFile: null,
      };
      await restorePendingArchives(mockDeps, { agents: { ref: () => ({}) } } as unknown as PaseoServerLike);
      assert.deepEqual(await fs.readdir(storeReloaded.silentHooksDir), [`${conv2}.json`]);

      // 6) getSilentHandoffState 准确填充 hookInterceptSupported
      const snapshot = await getSilentHandoffState(mockDeps);
      const agyEntry = snapshot.pendingInPlace.find((e) => e.agentId === "agent-agy");
      const codexEntry = snapshot.pendingInPlace.find((e) => e.agentId === "agent-codex");
      assert.equal(agyEntry?.hookInterceptSupported, true);
      assert.equal(codexEntry?.hookInterceptSupported, false);

      // 7) index.server.ts 在完成恢复核验后，settingsHandle.subscribe 切为 auto / enabled=false 时清空全部 marker，再切回 smart 补写
      const subHolder: {
        fn: ((state: { status: "ready"; values: ContextHandoffSettings; revision: string }) => void) | null;
      } = { fn: null };
      const inFlightMarkerOps = new Set<Promise<unknown>>();
      const markerWaiters = new Set<() => void>();
      const markerErrors: unknown[] = [];
      let readCalls = 0;
      let syncCalls = 0;
      const notifyMarkerWaiters = () => {
        for (const wake of [...markerWaiters]) wake();
      };
      const trackMarkerOp = <T>(promise: Promise<T>): Promise<T> => {
        inFlightMarkerOps.add(promise);
        const finish = () => {
          inFlightMarkerOps.delete(promise);
          notifyMarkerWaiters();
        };
        void promise.then(finish, (error) => {
          markerErrors.push(error);
          finish();
        });
        notifyMarkerWaiters();
        return promise;
      };
      const waitForMarkerSync = async (
        minReads: number,
        minSyncs: number,
        label: string,
        timeoutMs = 5_000,
      ) => {
        const formatTimeout = async () => {
          const entries = await fs.readdir(storeReloaded.silentHooksDir).catch((err) => [String(err)]);
          return new Error(
            `Timed out after ${timeoutMs}ms waiting for ${label}: ` +
              `readCalls=${readCalls}/${minReads}, syncCalls=${syncCalls}/${minSyncs}, ` +
              `inFlight=${inFlightMarkerOps.size}, dir=${JSON.stringify(entries)}`,
          );
        };
        const deadline = Date.now() + timeoutMs;
        while (true) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (readCalls >= minReads && syncCalls >= minSyncs && inFlightMarkerOps.size === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (readCalls >= minReads && syncCalls >= minSyncs && inFlightMarkerOps.size === 0) {
              if (markerErrors.length > 0) throw new AggregateError(markerErrors, label);
              return;
            }
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw await formatTimeout();
          }
          await new Promise<void>((resolve, reject) => {
            const wake = () => {
              clearTimeout(timer);
              markerWaiters.delete(wake);
              resolve();
            };
            const timer = setTimeout(() => {
              markerWaiters.delete(wake);
              void formatTimeout().then(reject, reject);
            }, remaining);
            markerWaiters.add(wake);
          });
        }
      };
      const origSyncAll = storeReloaded.syncAllSilentHookMarkers.bind(storeReloaded);
      const origSyncCold = storeReloaded.syncColdPendingConfigs.bind(storeReloaded);
      storeReloaded.syncAllSilentHookMarkers = (...args) => {
        syncCalls += 1;
        return trackMarkerOp(origSyncAll(...args));
      };
      storeReloaded.syncColdPendingConfigs = (...args) => {
        syncCalls += 1;
        return trackMarkerOp(origSyncCold(...args));
      };
      const fakeServer = {
        paseo: { agents: { ref: () => ({}) } },
        registerSettings: () => ({
          read: () => {
            readCalls += 1;
            return trackMarkerOp(
              Promise.resolve({
                status: "ready" as const,
                values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" as const },
                revision: "1",
              }),
            );
          },
          subscribe: (fn: (state: { status: "ready"; values: ContextHandoffSettings; revision: string }) => void) => {
            subHolder.fn = fn;
            return () => undefined;
          },
        }),
        addHook: () => () => undefined,
        handle: () => undefined,
      } as unknown as PluginServerContext;
      const disposeServer = serverContribute(fakeServer, {
        store: storeReloaded,
        env: {},
        thresholdEnvFile: null,
      });
      try {
        await waitForMarkerSync(2, 1, "startup restore & settings read");
        assert.ok(subHolder.fn);
        const beforeRev2 = syncCalls;
        subHolder.fn({ status: "ready", values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "auto" }, revision: "2" });
        await waitForMarkerSync(2, beforeRev2 + 1, "settings revision 2 (auto)");
        assert.deepEqual(await fs.readdir(storeReloaded.silentHooksDir), []);
        const beforeRev3 = syncCalls;
        subHolder.fn({ status: "ready", values: { ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }, revision: "3" });
        await waitForMarkerSync(2, beforeRev3 + 1, "settings revision 3 (smart)");
        assert.deepEqual(await fs.readdir(storeReloaded.silentHooksDir), [`${conv2}.json`]);
        const beforeRev4 = syncCalls;
        subHolder.fn({ status: "ready", values: { ...DEFAULT_SETTINGS, enabled: false, mainHandoffTriggerMode: "smart" }, revision: "4" });
        await waitForMarkerSync(2, beforeRev4 + 1, "settings revision 4 (disabled)");
        assert.deepEqual(await fs.readdir(storeReloaded.silentHooksDir), []);
      } finally {
        await waitForMarkerSync(0, 0, "cleanup drain").catch(() => undefined);
        disposeServer();
        storeReloaded.syncAllSilentHookMarkers = origSyncAll;
        storeReloaded.syncColdPendingConfigs = origSyncCold;
      }

      // 8) 忽略/清理 pendingSilentInPlace 同步清理 marker
      await storeReloaded.syncAllSilentHookMarkers(true);
      await storeReloaded.clearPendingSilentInPlace("agent-agy", "t2");
      assert.deepEqual(await fs.readdir(storeReloaded.silentHooksDir), []);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("handleAgentTurnAfter consumes silent-intercept receipt (usedTokens=0, turnId changed, canceled/completed) without deadlock, rejects stale/malformed receipts, and restores marker on confirmed_failure", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-hook-intercept-"));
    try {
      const store = new HandoffStateStore(tmpDir);
      const convId = "041e3f49-3c23-42e2-89e0-82e7a3e32c56";
      const nowMs = Date.parse("2026-12-21T05:00:00.000Z");
      const now = () => new Date(nowMs);
      const agentId = "main-hook-1";

      const seedPending = async () => {
        await store.updateAgentState(agentId, (prev) => ({
          ...prev,
          handoffDone: false,
          lastProvider: "antigravity",
          pendingSilentInPlace: {
            mode: "native_switch",
            strategy: "auto",
            sourceTurnId: "turn-old",
            sourceSessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: convId } })}`,
            sourceProvider: "antigravity",
            sourceModel: "gemini-4-neon",
            sourceModeId: "full-access",
            sourceThinkingOptionId: "xhigh",
            targetProvider: "better-paseo-antigravity",
            targetModel: "gemini-4-neon",
            targetModeId: "full-access",
            targetThinkingOptionId: "xhigh",
            resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
            usedTokens: 313_000,
            handoffThreshold: 250_000,
            handoffFilePath: path.join(tmpDir, "handoff.md"),
            fullTranscriptPath: null,
            resumePrompt: "交接摘要：已完成第 1 步",
            compactMessageId: "context-handoff-compact:main-hook-1:turn-old",
            resumeMessageId: "context-handoff-in-place:main-hook-1:turn-old",
            baselineCursor: { epoch: "ep-1", seq: 10 },
            createdAt: "2026-12-21T04:55:00.000Z",
          },
        }));
      };

      const writeReceipt = async (payload: unknown) => {
        await fs.mkdir(store.silentInterceptsDir, { recursive: true });
        await fs.writeFile(
          store.getSilentInterceptReceiptPath(agentId),
          typeof payload === "string" ? payload : JSON.stringify(payload),
          "utf8",
        );
      };

      const switchCalls: Array<{ text: string; provider: string; model: string }> = [];
      let nextSwitchResult: { ok: true } | { ok: false; kind: "confirmed_failure"; code: string } = { ok: true };

      const fakeSnapshot: AgentSnapshotLike = {
        id: agentId,
        title: "Hook 主控",
        provider: "antigravity",
        model: "gemini-4-neon",
        currentModeId: "full-access",
        effectiveThinkingOptionId: "xhigh",
        cwd: "/tmp/work",
        workspaceId: "ws-1",
        status: "idle",
        archivedAt: null,
        activeTurn: null,
        lastUsage: { contextWindowUsedTokens: 0 },
        persistence: { sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: convId } })}` },
      };

      const hookAgent: TurnAfterEvent["agent"] = {
        id: agentId,
        title: "Hook 主控",
        provider: "antigravity",
        cwd: "/tmp/work",
        workspaceId: "ws-1",
        parentAgentId: null,
        background: false,
        metadata: {},
      };

      const fakePaseo = {
        agents: {
          ref: () => ({
            id: agentId,
            archivedAt: null,
            activeTurn: null,
            lastUsage: { contextWindowUsedTokens: 0 },
            address: { serverId: "synthetic-b2", agentId: agentId },
            current: () => fakeSnapshot,
            refresh: async () => ({ agent: fakeSnapshot }),
            timeline: {
              refetch: async () => ({
                epoch: "ep-1",
                entries: [makeEntry(11, "turn-new-intercepted", { type: "user_message", text: "帮我继续修 bug" })],
                hasOlder: false,
                reset: false,
                staleCursor: false,
              }),
              append: async () => undefined,
            },
            queue: { list: async () => ({ held: false, items: [] }) },
          }),
        },
      } as unknown as PaseoServerLike;

      const scheduler = new ArchiveScheduler({ now });
      const deps: HandoffEngineDeps = {
        store,
        scheduler,
        now,
        env: {},
        thresholdEnvFile: null,
        getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
        executeInPlaceSwitch: async (_id, req) => {
          switchCalls.push({ text: req.text, provider: req.provider, model: req.model ?? "" });
          return nextSwitchResult as never;
        },
      };

      // 1) 负例：过期 (>5min) 与错 sourceTurnId 均安全删除 receipt 且不触发切换
      await seedPending();
      await writeReceipt({
        version: 1,
        agentId,
        sourceTurnId: "turn-old",
        conversationId: convId,
        userMessage: "过期消息",
        interceptedAtMs: nowMs - 301_000,
      });
      await handleAgentTurnAfter(
        deps,
        {
          agent: hookAgent,
          turnId: "turn-old",
          outcome: { kind: "canceled", reason: "hook_terminated" },
        },
        fakePaseo,
      );
      assert.equal(switchCalls.length, 0);
      assert.equal(await store.hasSilentInterceptReceipt(agentId), false);

      await writeReceipt({
        version: 1,
        agentId,
        sourceTurnId: "turn-wrong",
        conversationId: convId,
        userMessage: "错回合消息",
        interceptedAtMs: nowMs - 5_000,
      });
      await handleAgentTurnAfter(
        deps,
        {
          agent: hookAgent,
          turnId: "turn-old",
          outcome: { kind: "completed" },
        },
        fakePaseo,
      );
      assert.equal(switchCalls.length, 0);
      assert.equal(await store.hasSilentInterceptReceipt(agentId), false);

      // 2) 确认失败回补 marker：模拟 Hook 已删 marker，switch 返回 confirmed_failure -> pendingSilentInPlace 仍在且补写 silent-hooks/<convId>.json
      await seedPending();
      const markerPath = path.join(store.silentHooksDir, `${convId}.json`);
      await fs.unlink(markerPath); // 模拟 Hook 消费删掉 marker
      nextSwitchResult = { ok: false, kind: "confirmed_failure", code: "connect_failed" };
      await writeReceipt({
        version: 1,
        agentId,
        sourceTurnId: "turn-old",
        conversationId: convId,
        userMessage: "帮我继续修 bug",
        interceptedAtMs: nowMs - 2_000,
      });
      await handleAgentTurnAfter(
        deps,
        {
          agent: hookAgent,
          turnId: "turn-new-intercepted",
          outcome: { kind: "canceled", reason: "hook_terminated" },
        },
        fakePaseo,
      );
      assert.equal(switchCalls.length, 1);
      assert.equal(await store.hasSilentInterceptReceipt(agentId), false);
      assert.ok((await store.getAgentState(agentId)).pendingSilentInPlace);
      const restoredMarker = JSON.parse(await fs.readFile(markerPath, "utf8"));
      assert.equal(restoredMarker.conversationId, convId);
      assert.equal(restoredMarker.sourceTurnId, "turn-old");

      // 3) 正常命中（usedTokens=0 且 turnId !== sourceTurnId 且 outcome=canceled）：无死锁自动执行 switch，携带 hookIntercepted 首行，并清理 pending 与 marker
      nextSwitchResult = { ok: true };
      await fs.unlink(markerPath);
      await writeReceipt({
        version: 1,
        agentId,
        sourceTurnId: "turn-old",
        conversationId: convId,
        userMessage: "帮我继续修 bug",
        interceptedAt: new Date(nowMs - 1_000).toISOString(),
      });
      await handleAgentTurnAfter(
        deps,
        {
          agent: hookAgent,
          turnId: "turn-new-intercepted-2",
          outcome: { kind: "canceled", reason: "hook_terminated" },
        },
        fakePaseo,
      );
      assert.equal(switchCalls.length, 2);
      assert.equal(switchCalls[1]!.provider, "better-paseo-antigravity");
      assert.ok(switchCalls[1]!.text.startsWith("原会话已自动原地交接（接管用户新消息继续执行）"));
      assert.ok(switchCalls[1]!.text.includes("帮我继续修 bug"));
      assert.equal((await store.getAgentState(agentId)).pendingSilentInPlace, undefined);
      assert.equal(await store.hasSilentInterceptReceipt(agentId), false);
      assert.deepEqual(await fs.readdir(store.silentHooksDir), []);

      scheduler.dispose();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Hook 接管刷新 baselineCursor 后，native_switch 首轮完成经 reviewSwitch 收敛为 completed 且清理 pendingInPlaceSwitch", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-hook-p0-baseline-"));
    const scheduler = new ArchiveScheduler({ now: () => new Date("2026-12-21T05:00:00.000Z") });
    try {
      const store = new HandoffStateStore(tmpDir);
      const oldConvId = "11111111-2222-3333-4444-555555555555";
      const newConvId = "66666666-7777-8888-9999-000000000000";
      const oldSessionId = `plugin:${JSON.stringify({ version: 1, data: { sessionId: oldConvId } })}`;
      const newSessionId = `plugin:${JSON.stringify({ version: 1, data: { sessionId: newConvId } })}`;
      const nowMs = Date.parse("2026-12-21T05:00:00.000Z");
      const now = () => new Date(nowMs);
      const agentId = "main-hook-p0";
      const resumeMessageId = "context-handoff-in-place:main-hook-p0:t1";

      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        lastProvider: "antigravity",
        pendingSilentInPlace: {
          mode: "native_switch",
          strategy: "auto",
          sourceTurnId: "t1",
          sourceSessionId: oldSessionId,
          sourceProvider: "antigravity",
          sourceModel: "gemini-4-neon",
          sourceModeId: "full-access",
          sourceThinkingOptionId: "xhigh",
          targetProvider: "better-paseo-antigravity",
          targetModel: "gemini-4-neon",
          targetModeId: "full-access",
          targetThinkingOptionId: "xhigh",
          resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
          usedTokens: 310_000,
          handoffThreshold: 250_000,
          handoffFilePath: path.join(tmpDir, "handoff.md"),
          fullTranscriptPath: null,
          resumePrompt: "交接摘要：已完成第 1 步",
          compactMessageId: "context-handoff-compact:main-hook-p0:t1",
          resumeMessageId,
          baselineCursor: { epoch: "ep-1", seq: 10 },
          createdAt: "2026-12-21T04:55:00.000Z",
        },
      }));

      await fs.mkdir(store.silentInterceptsDir, { recursive: true });
      await fs.writeFile(
        store.getSilentInterceptReceiptPath(agentId),
        JSON.stringify({
          version: 1,
          agentId,
          sourceTurnId: "t1",
          conversationId: oldConvId,
          userMessage: "继续排查",
          interceptedAtMs: nowMs - 1_000,
        }),
        "utf8",
      );

      let currentSnapshot: AgentSnapshotLike = {
        id: agentId,
        title: "Hook P0 主控",
        provider: "antigravity",
        model: "gemini-4-neon",
        currentModeId: "full-access",
        effectiveThinkingOptionId: "xhigh",
        cwd: "/tmp/work",
        workspaceId: "ws-1",
        status: "idle",
        archivedAt: null,
        activeTurn: null,
        lastUsage: { contextWindowUsedTokens: 0 },
        persistence: { sessionId: oldSessionId },
      };

      const timelineEntries: TimelineEntryLike[] = [
        makeEntry(10, "t1", { type: "assistant_message", text: "上轮回复" }),
        makeEntry(11, "t2", { type: "user_message", text: "继续排查" }),
      ];
      const appendedItems: Array<{ kind: string; data: Record<string, unknown> }> = [];
      const switchCalls: Array<{ text: string; messageId?: string }> = [];

      const fakePaseo = {
        agents: {
          ref: () => ({
            id: agentId,
            archivedAt: null,
            activeTurn: null,
            lastUsage: { contextWindowUsedTokens: 0 },
            address: { serverId: "synthetic-b2", agentId: agentId },
            current: () => currentSnapshot,
            refresh: async () => ({ agent: currentSnapshot }),
            timeline: {
              refetch: async () => ({
                epoch: "ep-1",
                entries: [...timelineEntries],
                hasOlder: false,
                reset: false,
                staleCursor: false,
              }),
              append: async (item: { kind: string; data: Record<string, unknown> }) => {
                appendedItems.push(item);
              },
            },
            queue: { list: async () => ({ held: false, items: [] }) },
          }),
        },
      } as unknown as PaseoServerLike;

      const deps: HandoffEngineDeps = {
        store,
        scheduler,
        now,
        env: {},
        thresholdEnvFile: null,
        getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
        executeInPlaceSwitch: async (_id, req) => {
          switchCalls.push({ text: req.text, messageId: req.messageId });
          return { ok: true } as never;
        },
      };

      const hookAgent: TurnAfterEvent["agent"] = {
        id: agentId,
        title: "Hook P0 主控",
        provider: "antigravity",
        cwd: "/tmp/work",
        workspaceId: "ws-1",
        parentAgentId: null,
        background: false,
        metadata: {},
      };

      await handleAgentTurnAfter(
        deps,
        {
          agent: hookAgent,
          turnId: "t2",
          outcome: { kind: "canceled", reason: "hook_terminated" },
        },
        fakePaseo,
      );
      assert.equal(switchCalls.length, 1);
      const afterDispatch = await store.getAgentState(agentId);
      assert.deepEqual(afterDispatch.pendingInPlaceSwitch?.baselineCursor, { epoch: "ep-1", seq: 11 });

      // 模拟切换后首轮完成并触发 handleAgentTurnAfter -> reviewSwitch。
      currentSnapshot = {
        ...currentSnapshot,
        provider: "better-paseo-antigravity",
        persistence: { sessionId: newSessionId },
      };
      timelineEntries.push(
        makeEntry(12, "", {
          type: "provider_switch",
          fromProvider: "antigravity",
          toProvider: "better-paseo-antigravity",
          fromSessionId: oldSessionId,
          toSessionId: newSessionId,
          toModel: "gemini-4-neon",
        }),
        makeEntry(13, "t3", {
          type: "user_message",
          text: switchCalls[0]!.text,
          clientMessageId: resumeMessageId,
          messageId: resumeMessageId,
        }),
        makeEntry(14, "t3", { type: "assistant_message", text: "已接管并完成排查。" }),
      );

      await handleAgentTurnAfter(
        deps,
        {
          agent: { ...hookAgent, provider: "better-paseo-antigravity" },
          turnId: "t3",
          outcome: { kind: "completed" },
        },
        fakePaseo,
      );

      const finalState = await store.getAgentState(agentId);
      assert.equal(finalState.pendingInPlaceSwitch, undefined);
      const notice = appendedItems.find((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
      assert.ok(notice, "expected completed InPlaceHandoffNotice card");
      assert.equal(notice.data.status, "completed");
      assert.equal(notice.data.mode, "native_switch");
    } finally {
      scheduler.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("Hook 接管执行失败（非 archived）时在时间线追加 status=failed 通知卡且不误说草稿已保留", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-hook-p1-fail-notice-"));
    const scheduler = new ArchiveScheduler({ now: () => new Date("2026-12-21T05:00:00.000Z") });
    try {
      const store = new HandoffStateStore(tmpDir);
      const convId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      const sessionId = `plugin:${JSON.stringify({ version: 1, data: { sessionId: convId } })}`;
      const nowMs = Date.parse("2026-12-21T05:00:00.000Z");
      const now = () => new Date(nowMs);
      const agentId = "main-hook-p1-fail";

      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        lastProvider: "antigravity",
        pendingSilentInPlace: {
          mode: "native_switch",
          strategy: "auto",
          sourceTurnId: "t1",
          sourceSessionId: sessionId,
          sourceProvider: "antigravity",
          sourceModel: "gemini-4-neon",
          sourceModeId: "full-access",
          sourceThinkingOptionId: "xhigh",
          targetProvider: "better-paseo-antigravity",
          targetModel: "gemini-4-neon",
          targetModeId: "full-access",
          targetThinkingOptionId: "xhigh",
          resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
          usedTokens: 310_000,
          handoffThreshold: 250_000,
          handoffFilePath: path.join(tmpDir, "handoff.md"),
          fullTranscriptPath: null,
          resumePrompt: "交接摘要：已完成第 1 步",
          compactMessageId: "context-handoff-compact:main-hook-p1-fail:t1",
          resumeMessageId: "context-handoff-in-place:main-hook-p1-fail:t1",
          baselineCursor: { epoch: "ep-1", seq: 10 },
          createdAt: "2026-12-21T04:55:00.000Z",
        },
      }));

      await fs.mkdir(store.silentInterceptsDir, { recursive: true });
      await fs.writeFile(
        store.getSilentInterceptReceiptPath(agentId),
        JSON.stringify({
          version: 1,
          agentId,
          sourceTurnId: "t1",
          conversationId: convId,
          userMessage: "帮我查一下失败原因",
          interceptedAtMs: nowMs - 1_000,
        }),
        "utf8",
      );

      const snapshot: AgentSnapshotLike = {
        id: agentId,
        title: "Hook P1 主控",
        provider: "antigravity",
        model: "gemini-4-neon",
        currentModeId: "full-access",
        effectiveThinkingOptionId: "xhigh",
        cwd: "/tmp/work",
        workspaceId: "ws-1",
        status: "idle",
        archivedAt: null,
        activeTurn: null,
        lastUsage: { contextWindowUsedTokens: 0 },
        persistence: { sessionId },
      };

      const appendedItems: Array<{ kind: string; data: Record<string, unknown> }> = [];
      const fakePaseo = {
        agents: {
          ref: () => ({
            id: agentId,
            archivedAt: null,
            activeTurn: null,
            lastUsage: { contextWindowUsedTokens: 0 },
            address: { serverId: "synthetic-b2", agentId },
            current: () => snapshot,
            refresh: async () => ({ agent: snapshot }),
            timeline: {
              refetch: async () => ({
                epoch: "ep-1",
                entries: [makeEntry(11, "t2", { type: "user_message", text: "帮我查一下失败原因" })],
                hasOlder: false,
                reset: false,
                staleCursor: false,
              }),
              append: async (item: { kind: string; data: Record<string, unknown> }) => {
                appendedItems.push(item);
              },
            },
            queue: { list: async () => ({ held: false, items: [] }) },
          }),
        },
      } as unknown as PaseoServerLike;

      const switchCalls: Array<{ id: string; messageId?: string }> = [];
      const deps: HandoffEngineDeps = {
        store,
        scheduler,
        now,
        env: {},
        thresholdEnvFile: null,
        getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
        executeInPlaceSwitch: async (id, req) => {
          switchCalls.push({ id, messageId: req.messageId });
          return { ok: false, kind: "confirmed_failure", code: "connect_failed" } as never;
        },
      };

      await handleAgentTurnAfter(
        deps,
        {
          agent: {
            id: agentId,
            title: "Hook P1 主控",
            provider: "antigravity",
            cwd: "/tmp/work",
            workspaceId: "ws-1",
            parentAgentId: null,
            background: false,
            metadata: {},
          },
          turnId: "t2",
          outcome: { kind: "canceled", reason: "hook_terminated" },
        },
        fakePaseo,
      );

      assert.equal(switchCalls.length, 1);
      assert.equal(switchCalls[0]!.id, agentId);
      assert.equal(switchCalls[0]!.messageId, "context-handoff-in-place:main-hook-p1-fail:t1");
      const stateAfter = await store.getAgentState(agentId);
      assert.equal(stateAfter.pendingInPlaceSwitch, undefined);
      assert.equal(stateAfter.pendingSilentInPlace?.transientRetryCount, 1);
      assert.equal(
        stateAfter.pendingSilentInPlace?.retainedInterceptedMessages?.[0]?.userMessage,
        "帮我查一下失败原因",
      );
      assert.equal(await store.hasSilentInterceptReceipt(agentId), false);
      const failedNotices = appendedItems.filter((item) => item.kind === IN_PLACE_HANDOFF_NOTICE_KIND);
      assert.equal(failedNotices.length, 1);
      assert.equal(failedNotices[0]!.data.status, "failed");
      assert.equal(failedNotices[0]!.data.mode, "native_switch");
      const reason = String(failedNotices[0]!.data.reason ?? "");
      assert.ok(reason.includes("原地切换连接失败，请重试"));
      assert.ok(reason.includes("上条消息已被拦截未发出，请重发消息或点击输入框底栏「立即切换」"));
      assert.ok(!reason.includes("草稿已保留"));
    } finally {
      scheduler.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("recordHookInterceptTimestamp 去重、取整、截断最新 20 条，并跨 finishInPlaceSwitch / clearPendingSilentInPlace / clearProviderSwitchArtifacts 保留", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-hook-ts-store-"));
    try {
      const store = new HandoffStateStore(tmpDir);
      const agentId = "main-hook-ts";
      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        lastProvider: "antigravity",
        pendingInPlaceSwitch: {
          sourceTurnId: "t1",
          role: "main",
          strategy: "auto",
          parentId: null,
          compactMessageId: "c1",
          resumeMessageId: "r1",
          resumePrompt: "resume",
          preCompactTokens: 300_000,
          handoffThreshold: 250_000,
          handoffFilePath: path.join(tmpDir, "h.md"),
          sourceProvider: "antigravity",
          sourceSessionId: "sess-1",
          targetProvider: "better-paseo-antigravity",
          targetModel: "gemini-4-neon",
          targetModeId: "full-access",
          resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
          sentAt: "2026-12-21T01:00:00.000Z",
          deadlineAtMs: Date.now() + 60_000,
          phase: "dispatched",
        },
        pendingSilentInPlace: {
          mode: "native_switch",
          strategy: "auto",
          sourceTurnId: "t1",
          sourceProvider: "antigravity",
          sourceModel: "gemini-4-neon",
          sourceModeId: "full-access",
          sourceThinkingOptionId: "xhigh",
          targetProvider: "better-paseo-antigravity",
          targetModel: "gemini-4-neon",
          targetModeId: "full-access",
          resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
          usedTokens: 300_000,
          handoffThreshold: 250_000,
          handoffFilePath: path.join(tmpDir, "h.md"),
          fullTranscriptPath: null,
          resumePrompt: "resume",
          compactMessageId: "c1",
          resumeMessageId: "r1",
          createdAt: "2026-12-21T01:00:00.000Z",
        },
      }));

      const revBefore = (await store.readSilentHandoffSnapshot()).revision;
      // 写入 25 条（含重复、小数、乱序与非法负值/NaN）
      await store.recordHookInterceptTimestamp(agentId, -100);
      await store.recordHookInterceptTimestamp(agentId, Number.NaN);
      for (let i = 25; i >= 1; i -= 1) {
        await store.recordHookInterceptTimestamp(agentId, 1_000_000 + i * 1_000 + 0.7);
      }
      const snap1 = await store.readSilentHandoffSnapshot();
      assert.ok(snap1.revision > revBefore);
      const list1 = snap1.hookInterceptedAtMs[agentId];
      assert.ok(list1);
      assert.equal(list1.length, 20);
      assert.deepEqual(
        list1,
        Array.from({ length: 20 }, (_, idx) => 1_000_000 + (idx + 6) * 1_000),
      );

      // 重复写入已存在的时间戳：数组不变且不虚增 revision
      const revDupBefore = snap1.revision;
      await store.recordHookInterceptTimestamp(agentId, 1_020_000);
      const snapDup = await store.readSilentHandoffSnapshot();
      assert.equal(snapDup.revision, revDupBefore);
      assert.deepEqual(snapDup.hookInterceptedAtMs[agentId], list1);

      // 依次执行 finishInPlaceSwitch、clearPendingSilentInPlace、clearProviderSwitchArtifacts -> hookInterceptedAtMs 全程保留
      assert.equal(await store.finishInPlaceSwitch(agentId, "r1", "better-paseo-antigravity"), true);
      assert.equal(await store.clearPendingSilentInPlace(agentId, "t1"), true);
      await store.clearProviderSwitchArtifacts(agentId, "codex");

      const snapFinal = await store.readSilentHandoffSnapshot();
      assert.deepEqual(snapFinal.hookInterceptedAtMs[agentId], list1);
      assert.deepEqual(silentHandoffStateSnapshotSchema.parse(snapFinal).hookInterceptedAtMs, {
        [agentId]: list1,
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("handleAgentTurnAfter 消费 AGY Hook 回执后落盘 hookInterceptedAtMs，并在关闭静默开关后仍透出历史记录", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-hook-ts-engine-"));
    const scheduler = new ArchiveScheduler({ now: () => new Date("2026-12-21T06:00:00.000Z") });
    try {
      const store = new HandoffStateStore(tmpDir);
      const convId = "11111111-2222-3333-4444-555555555555";
      const sessionId = `plugin:${JSON.stringify({ version: 1, data: { sessionId: convId } })}`;
      const nowMs = Date.parse("2026-12-21T06:00:00.000Z");
      const interceptedAtMs = nowMs - 1_200;
      const exactNoticeTs = interceptedAtMs + 437;
      const exactNoticeIso = new Date(exactNoticeTs).toISOString();
      const agentId = "main-hook-ts-engine";

      await store.updateAgentState(agentId, (prev) => ({
        ...prev,
        handoffDone: false,
        lastProvider: "better-paseo-antigravity",
        pendingSilentInPlace: {
          mode: "native_switch",
          strategy: "auto",
          sourceTurnId: "t1",
          sourceSessionId: sessionId,
          sourceProvider: "better-paseo-antigravity",
          sourceModel: "gemini-4-neon",
          sourceModeId: "full-access",
          sourceThinkingOptionId: "xhigh",
          targetProvider: "better-paseo-antigravity",
          targetModel: "gemini-4-neon",
          targetModeId: "full-access",
          targetThinkingOptionId: "xhigh",
          resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
          usedTokens: 310_000,
          handoffThreshold: 250_000,
          handoffFilePath: path.join(tmpDir, "handoff.md"),
          fullTranscriptPath: null,
          resumePrompt: "交接摘要",
          compactMessageId: "c1",
          resumeMessageId: "r1",
          baselineCursor: { epoch: "ep-1", seq: 10 },
          createdAt: "2026-12-21T05:59:00.000Z",
        },
      }));

      await fs.mkdir(store.silentInterceptsDir, { recursive: true });
      await fs.writeFile(
        store.getSilentInterceptReceiptPath(agentId),
        JSON.stringify({
          version: 1,
          agentId,
          sourceTurnId: "t1",
          conversationId: convId,
          userMessage: "继续下一步",
          interceptedAtMs,
        }),
        "utf8",
      );

      const snapshot: AgentSnapshotLike = {
        id: agentId,
        title: "Hook 误报抑制主控",
        provider: "better-paseo-antigravity",
        model: "gemini-4-neon",
        currentModeId: "full-access",
        effectiveThinkingOptionId: "xhigh",
        cwd: "/tmp/work",
        workspaceId: "ws-1",
        status: "idle",
        archivedAt: null,
        activeTurn: null,
        lastUsage: { contextWindowUsedTokens: 0 },
        persistence: { sessionId },
      };

      const fakePaseo = {
        agents: {
          ref: () => ({
            id: agentId,
            archivedAt: null,
            activeTurn: null,
            lastUsage: { contextWindowUsedTokens: 0 },
            address: { serverId: "synthetic-b2", agentId },
            current: () => snapshot,
            refresh: async () => ({ agent: snapshot }),
            timeline: {
              refetch: async () => ({
                epoch: "ep-1",
                entries: [
                  makeEntry(11, "t2", { type: "user_message", text: "继续下一步" }, exactNoticeIso),
                  {
                    ...makeEntry(
                      12,
                      "t2",
                      {
                        type: "notification",
                        level: "warning",
                        message: AGY_EMPTY_TURN_WARNING_MESSAGE,
                      },
                      exactNoticeIso,
                    ),
                    provider: "better-paseo-antigravity",
                  },
                ],
                hasOlder: false,
                reset: false,
                staleCursor: false,
              }),
              append: async () => undefined,
            },
            queue: { list: async () => ({ held: false, items: [] }) },
          }),
        },
      } as unknown as PaseoServerLike;

      let settings: ContextHandoffSettings = {
        ...DEFAULT_SETTINGS,
        enabled: true,
        mainHandoffTriggerMode: "smart",
      };
      let stateChangedCount = 0;
      const switchCalls: Array<{ id: string; messageId?: string }> = [];
      const deps: HandoffEngineDeps = {
        store,
        scheduler,
        now: () => new Date(nowMs),
        env: {},
        thresholdEnvFile: null,
        getSettings: () => settings,
        onSilentHandoffStateChange: () => {
          stateChangedCount += 1;
        },
        executeInPlaceSwitch: async (id, req) => {
          switchCalls.push({ id, messageId: req.messageId });
          return { ok: true, targetSessionId: "new-sess", messageId: "r1" } as never;
        },
      };

      // 消费前快照须透出 sourceProvider 以供客户端判断在途宽限窗资格
      const snapBefore = silentHandoffStateSnapshotSchema.parse(await getSilentHandoffState(deps));
      assert.equal(snapBefore.pendingInPlace[0]?.sourceProvider, "better-paseo-antigravity");

      await handleAgentTurnAfter(
        deps,
        {
          agent: {
            id: agentId,
            title: "Hook 误报抑制主控",
            provider: "better-paseo-antigravity",
            cwd: "/tmp/work",
            workspaceId: "ws-1",
            parentAgentId: null,
            background: false,
            metadata: {},
          },
          turnId: "t2",
          outcome: { kind: "completed" },
        },
        fakePaseo,
      );

      assert.equal(switchCalls.length, 1);
      assert.equal(switchCalls[0]!.id, agentId);
      assert.equal(switchCalls[0]!.messageId, "r1");
      assert.ok(stateChangedCount >= 1);
      const stateAfter = await store.getAgentState(agentId);
      assert.equal(stateAfter.pendingSilentInPlace, undefined);
      assert.equal(await store.hasSilentInterceptReceipt(agentId), false);
      assert.equal(stateAfter.pendingInPlaceSwitch?.phase, "dispatched");
      assert.equal(stateAfter.pendingInPlaceSwitch?.resumeMessageId, "r1");
      assert.equal(stateAfter.pendingInPlaceSwitch?.recovery?.serverId, "synthetic-b2");
      assert.equal(stateAfter.pendingInPlaceSwitch?.recovery?.sourceAgentId, agentId);
      assert.deepEqual(stateAfter.hookInterceptedAtMs, [exactNoticeTs]);

      // 启用态透出精确通知毫秒时间戳（绝非模糊 receipt.interceptedAtMs）
      const snapEnabled = silentHandoffStateSnapshotSchema.parse(await getSilentHandoffState(deps));
      assert.deepEqual(snapEnabled.pendingInPlace, []);
      assert.deepEqual(snapEnabled.hookInterceptedAtMs?.[agentId], [exactNoticeTs]);

      // 关闭插件 / 切到 auto 模式后：pending 清空，但历史 hookInterceptedAtMs 必须保留透出，防止历史误报反弹
      settings = { ...DEFAULT_SETTINGS, enabled: false, mainHandoffTriggerMode: "auto" };
      const snapDisabled = silentHandoffStateSnapshotSchema.parse(await getSilentHandoffState(deps));
      assert.deepEqual(snapDisabled.pendingNewSessions, []);
      assert.deepEqual(snapDisabled.pendingInPlace, []);
      assert.deepEqual(snapDisabled.hookInterceptedAtMs?.[agentId], [exactNoticeTs]);
    } finally {
      scheduler.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("findHookInterceptedEmptyNoticeTimestampMs 与 handleAgentTurnAfter 严格拒绝原生 antigravity、错 provider、旧回合及缺失告警条目", async () => {
    const baseMs = Date.parse("2026-12-21T07:00:00.000Z");
    const exactIso = new Date(baseMs + 250).toISOString();
    const makeNotice = (
      turnId: string,
      tsIso: string,
      provider?: string,
      message: string = AGY_EMPTY_TURN_WARNING_MESSAGE,
    ): TimelineEntryLike => ({
      ...makeEntry(12, turnId, { type: "notification", level: "warning", message }, tsIso),
      ...(provider !== undefined ? { provider } : {}),
    });

    // 1) 原生 antigravity 绝不返回时间戳
    assert.equal(
      findHookInterceptedEmptyNoticeTimestampMs({
        entries: [makeNotice("t2", exactIso, "better-paseo-antigravity")],
        sourceProvider: "antigravity",
        interceptTurnId: "t2",
        sourceTurnId: "t1",
        interceptedAtMs: baseMs,
      }),
      null,
    );

    // 2) entry.provider 非 better-paseo-antigravity -> 返回 null
    assert.equal(
      findHookInterceptedEmptyNoticeTimestampMs({
        entries: [makeNotice("t2", exactIso, "antigravity")],
        sourceProvider: "better-paseo-antigravity",
        interceptTurnId: "t2",
        sourceTurnId: "t1",
        interceptedAtMs: baseMs,
      }),
      null,
    );

    // 3) 旧回合 turnId === sourceTurnId 或 notification.turnId 不匹配 -> 返回 null
    assert.equal(
      findHookInterceptedEmptyNoticeTimestampMs({
        entries: [makeNotice("t1", exactIso, "better-paseo-antigravity")],
        sourceProvider: "better-paseo-antigravity",
        interceptTurnId: "t1",
        sourceTurnId: "t1",
        interceptedAtMs: baseMs,
      }),
      null,
    );
    assert.equal(
      findHookInterceptedEmptyNoticeTimestampMs({
        entries: [makeNotice("t1", exactIso, "better-paseo-antigravity")],
        sourceProvider: "better-paseo-antigravity",
        interceptTurnId: "t2",
        sourceTurnId: "t1",
        interceptedAtMs: baseMs,
      }),
      null,
    );

    // 4) 无匹配通知 / 时间戳越界（[-5s, +10s] 外）-> 返回 null
    assert.equal(
      findHookInterceptedEmptyNoticeTimestampMs({
        entries: [makeEntry(11, "t2", { type: "user_message", text: "继续" }, exactIso)],
        sourceProvider: "better-paseo-antigravity",
        interceptTurnId: "t2",
        sourceTurnId: "t1",
        interceptedAtMs: baseMs,
      }),
      null,
    );
    assert.equal(
      findHookInterceptedEmptyNoticeTimestampMs({
        entries: [makeNotice("t2", new Date(baseMs + 10_001).toISOString(), "better-paseo-antigravity")],
        sourceProvider: "better-paseo-antigravity",
        interceptTurnId: "t2",
        sourceTurnId: "t1",
        interceptedAtMs: baseMs,
      }),
      null,
    );
    assert.equal(
      findHookInterceptedEmptyNoticeTimestampMs({
        entries: [makeNotice("t2", new Date(baseMs - 5_001).toISOString(), "better-paseo-antigravity")],
        sourceProvider: "better-paseo-antigravity",
        interceptTurnId: "t2",
        sourceTurnId: "t1",
        interceptedAtMs: baseMs,
      }),
      null,
    );

    // 5) 精确命中（仅当 entry.provider 严格为 better-paseo-antigravity）-> 返回精确 Math.floor(ts)；缺失或空白 entry.provider 严格返回 null
    assert.equal(
      findHookInterceptedEmptyNoticeTimestampMs({
        entries: [makeNotice("t2", exactIso, "better-paseo-antigravity")],
        sourceProvider: "better-paseo-antigravity",
        interceptTurnId: "t2",
        sourceTurnId: "t1",
        interceptedAtMs: baseMs,
      }),
      baseMs + 250,
    );
    assert.equal(
      findHookInterceptedEmptyNoticeTimestampMs({
        entries: [makeNotice("t2", exactIso)],
        sourceProvider: "better-paseo-antigravity",
        interceptTurnId: "t2",
        sourceTurnId: "t1",
        interceptedAtMs: baseMs,
      }),
      null,
    );
    assert.equal(
      findHookInterceptedEmptyNoticeTimestampMs({
        entries: [makeNotice("t2", exactIso, "   ")],
        sourceProvider: "better-paseo-antigravity",
        interceptTurnId: "t2",
        sourceTurnId: "t1",
        interceptedAtMs: baseMs,
      }),
      null,
    );

    // 6) handleAgentTurnAfter 端到端：better-paseo-antigravity 无匹配 warning 或源为原生 antigravity 时，绝不写入 hookInterceptedAtMs 且不发空时间戳推送
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-hook-ts-strict-"));
    const scheduler = new ArchiveScheduler({ now: () => new Date(baseMs + 500) });
    try {
      const runCase = async (params: {
        agentId: string;
        sourceProvider: "antigravity" | "better-paseo-antigravity";
        entries: TimelineEntryLike[];
        eventTurnId?: string;
      }) => {
        const store = new HandoffStateStore(path.join(tmpDir, params.agentId));
        const convId = "22222222-3333-4444-5555-666666666666";
        const sessionId = `plugin:${JSON.stringify({ version: 1, data: { sessionId: convId } })}`;
        await store.updateAgentState(params.agentId, (prev) => ({
          ...prev,
          handoffDone: false,
          lastProvider: params.sourceProvider,
          pendingSilentInPlace: {
            mode: "native_switch",
            strategy: "auto",
            sourceTurnId: "t1",
            sourceSessionId: sessionId,
            sourceProvider: params.sourceProvider,
            sourceModel: "gemini-4-neon",
            sourceModeId: "full-access",
            sourceThinkingOptionId: "xhigh",
            targetProvider: "better-paseo-antigravity",
            targetModel: "gemini-4-neon",
            targetModeId: "full-access",
            targetThinkingOptionId: "xhigh",
            resolvedProviderModel: "better-paseo-antigravity/gemini-4-neon",
            usedTokens: 310_000,
            handoffThreshold: 250_000,
            handoffFilePath: path.join(tmpDir, "handoff.md"),
            fullTranscriptPath: null,
            resumePrompt: "交接摘要",
            compactMessageId: "c1",
            resumeMessageId: "r1",
            baselineCursor: { epoch: "ep-1", seq: 10 },
            createdAt: new Date(baseMs - 10_000).toISOString(),
          },
        }));
        await fs.mkdir(store.silentInterceptsDir, { recursive: true });
        await fs.writeFile(
          store.getSilentInterceptReceiptPath(params.agentId),
          JSON.stringify({
            version: 1,
            agentId: params.agentId,
            sourceTurnId: "t1",
            conversationId: convId,
            userMessage: "继续",
            interceptedAtMs: baseMs,
          }),
          "utf8",
        );
        const snap: AgentSnapshotLike = {
          id: params.agentId,
          title: "严格绑定测试",
          provider: params.sourceProvider,
          model: "gemini-4-neon",
          currentModeId: "full-access",
          effectiveThinkingOptionId: "xhigh",
          cwd: "/tmp/work",
          workspaceId: "ws-1",
          status: "idle",
          archivedAt: null,
          activeTurn: null,
          lastUsage: { contextWindowUsedTokens: 0 },
          persistence: { sessionId },
        };
        const fakePaseo = {
          agents: {
            ref: () => ({
              id: params.agentId,
              archivedAt: null,
              activeTurn: null,
              lastUsage: { contextWindowUsedTokens: 0 },
              address: { serverId: "synthetic-b2", agentId: params.agentId },
              current: () => snap,
              refresh: async () => ({ agent: snap }),
              timeline: {
                refetch: async () => ({
                  epoch: "ep-1",
                  entries: params.entries,
                  hasOlder: false,
                  reset: false,
                  staleCursor: false,
                }),
                append: async () => undefined,
              },
              queue: { list: async () => ({ held: false, items: [] }) },
            }),
          },
        } as unknown as PaseoServerLike;
        let stateChangeCount = 0;
        let switchDispatched = false;
        const deps: HandoffEngineDeps = {
          store,
          scheduler,
          now: () => new Date(baseMs + 500),
          env: {},
          thresholdEnvFile: null,
          getSettings: () => ({ ...DEFAULT_SETTINGS, enabled: true, mainHandoffTriggerMode: "smart" }),
          onSilentHandoffStateChange: () => {
            stateChangeCount += 1;
          },
          executeInPlaceSwitch: async () => {
            switchDispatched = true;
            return { ok: true, targetSessionId: "new-sess", messageId: "r1" } as never;
          },
        };
        await handleAgentTurnAfter(
          deps,
          {
            agent: {
              id: params.agentId,
              title: "严格绑定测试",
              provider: params.sourceProvider,
              cwd: "/tmp/work",
              workspaceId: "ws-1",
              parentAgentId: null,
              background: false,
              metadata: {},
            },
            turnId: params.eventTurnId ?? null,
            outcome: { kind: "canceled", reason: "hook_terminated" },
          },
          fakePaseo,
        );
        const st = await store.getAgentState(params.agentId);
        return { hookInterceptedAtMs: st.hookInterceptedAtMs, stateChangeCount, switchDispatched };
      };

      // 6a) 原生 antigravity 即使尾页出现 warning 也不写入 hookInterceptedAtMs
      const nativeRes = await runCase({
        agentId: "native-agy",
        sourceProvider: "antigravity",
        eventTurnId: "t2",
        entries: [
          makeEntry(11, "t2", { type: "user_message", text: "继续" }, exactIso),
          makeNotice("t2", exactIso, "better-paseo-antigravity"),
        ],
      });
      assert.equal(nativeRes.switchDispatched, true);
      assert.equal(nativeRes.hookInterceptedAtMs, undefined);

      // 6b) better-paseo-antigravity 无匹配 warning -> 不回退写 receipt.interceptedAtMs
      const noNoticeRes = await runCase({
        agentId: "bpa-no-notice",
        sourceProvider: "better-paseo-antigravity",
        eventTurnId: "t2",
        entries: [makeEntry(11, "t2", { type: "user_message", text: "继续" }, exactIso)],
      });
      assert.equal(noNoticeRes.switchDispatched, true);
      assert.equal(noNoticeRes.hookInterceptedAtMs, undefined);

      // 6c) better-paseo-antigravity 仅存在旧回合 sourceTurnId === "t1" 的告警 -> 绝不写入
      const staleTurnRes = await runCase({
        agentId: "bpa-stale-turn",
        sourceProvider: "better-paseo-antigravity",
        eventTurnId: "t2",
        entries: [
          makeEntry(11, "t2", { type: "user_message", text: "继续" }, exactIso),
          makeNotice("t1", exactIso, "better-paseo-antigravity"),
        ],
      });
      assert.equal(staleTurnRes.switchDispatched, true);
      assert.equal(staleTurnRes.hookInterceptedAtMs, undefined);

      // 6d) 事件缺 turnId 但 tailScan.lastRealTurnId === "t2" 且匹配 warning -> 精确写入
      const fallbackTurnIdRes = await runCase({
        agentId: "bpa-tail-turn",
        sourceProvider: "better-paseo-antigravity",
        entries: [
          makeEntry(11, "t2", { type: "user_message", text: "继续" }, exactIso),
          makeNotice("t2", exactIso, "better-paseo-antigravity"),
        ],
      });
      assert.equal(fallbackTurnIdRes.switchDispatched, true);
      assert.deepEqual(fallbackTurnIdRes.hookInterceptedAtMs, [baseMs + 250]);
      assert.ok(fallbackTurnIdRes.stateChangeCount >= 1);
    } finally {
      scheduler.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("client shouldSuppressEmptyTurnNotice 精确毫秒匹配、8s 在途宽限窗及三类 CR 回归场景", async () => {
    const baseMs = Date.parse("2026-12-21T12:00:00.000Z");
    const subHolder: { push: ((s: SilentHandoffStateSnapshot) => void) | null } = { push: null };
    const client = {
      paseo: { agents: { list: async () => ({ entries: [], subscription: null }) } },
      composers: () => [],
      addComposerItem: () => () => undefined,
      subscribe: (
        _contract: unknown,
        _input: unknown,
        onEvent: (s: SilentHandoffStateSnapshot) => void,
      ) => {
        subHolder.push = onEvent;
        return () => undefined;
      },
      rpc: async () => ({
        epochId: "e-notice-1",
        revision: 0,
        pendingNewSessions: [],
        pendingInPlace: [],
      }),
    } as unknown as SilentHandoffClient;

    const ctrl = registerSilentHandoffContributions(client);
    let listenerCalls = 0;
    const unsub = ctrl.subscribeState(() => {
      listenerCalls += 1;
    });
    try {
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(subHolder.push);

      // 1) 无任何拦截记录或待切任务 -> 绝不误杀
      assert.deepEqual(ctrl.shouldSuppressEmptyTurnNotice("agent-a", baseMs, baseMs), {
        suppress: false,
      });

      // 2) 在途 pendingInPlace：仅 better-paseo-antigravity 且 hookInterceptSupported=true 才进入 8s 宽限窗
      subHolder.push({
        epochId: "e-notice-1",
        revision: 1,
        pendingNewSessions: [],
        pendingInPlace: [
          {
            agentId: "agent-bpa",
            mode: "native_switch",
            sourceTurnId: "t1",
            targetProviderModel: "better-paseo-antigravity/gemini-4-neon",
            usedTokens: 300_000,
            handoffFilePath: "/tmp/h.md",
            sourceProvider: "better-paseo-antigravity",
            hookInterceptSupported: true,
            createdAt: new Date(baseMs).toISOString(),
          },
          {
            agentId: "agent-native-agy",
            mode: "native_switch",
            sourceTurnId: "t1",
            targetProviderModel: "better-paseo-antigravity/gemini-4-neon",
            usedTokens: 300_000,
            handoffFilePath: "/tmp/h-native.md",
            sourceProvider: "antigravity",
            hookInterceptSupported: true,
            createdAt: new Date(baseMs).toISOString(),
          },
          {
            agentId: "agent-no-source",
            mode: "native_switch",
            sourceTurnId: "t1",
            targetProviderModel: "better-paseo-antigravity/gemini-4-neon",
            usedTokens: 300_000,
            handoffFilePath: "/tmp/h-nosrc.md",
            hookInterceptSupported: true,
            createdAt: new Date(baseMs).toISOString(),
          },
          {
            agentId: "agent-no-hook",
            mode: "native_switch",
            sourceTurnId: "t1",
            targetProviderModel: "codex/gpt-6.3-astra",
            usedTokens: 300_000,
            handoffFilePath: "/tmp/h2.md",
            sourceProvider: "codex",
            hookInterceptSupported: false,
            createdAt: new Date(baseMs).toISOString(),
          },
        ],
      });

      // better-paseo-antigravity 在 [createdAt - 5s, now - 8s) 内 -> 抑制并带单次有界 recheckInMs (<= 8s)
      const graceIn = ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", baseMs - 5_000, baseMs + 1_000);
      assert.equal(graceIn.suppress, true);
      assert.equal(graceIn.recheckInMs, 2_000);

      // 极端未来时间戳 (ageMs < -5_000) -> fail-open 显示告警
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", baseMs + 5_001, baseMs),
        { suppress: false },
      );

      // 早于 createdAt - 5s -> 不抑制
      assert.deepEqual(ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", baseMs - 5_001, baseMs), {
        suppress: false,
      });

      // 在途宽限期内无 Hook 回执且到期（满 8s）-> 自动恢复显示
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", baseMs, baseMs + 8_000),
        { suppress: false },
      );

      // 原生 antigravity / 缺 sourceProvider / 不支持 Hook 拦截 -> 均绝不开启宽限窗
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-native-agy", baseMs, baseMs + 1_000),
        { suppress: false },
      );
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-no-source", baseMs, baseMs + 1_000),
        { suppress: false },
      );
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-no-hook", baseMs, baseMs + 1_000),
        { suppress: false },
      );

      // 3) 切换完成清空 pendingInPlace（无 Hook 回执）-> 即使仍在 8s 内也立即失效恢复显示并通知重渲染
      const beforeClearCalls = listenerCalls;
      subHolder.push({
        epochId: "e-notice-1",
        revision: 2,
        pendingNewSessions: [],
        pendingInPlace: [],
      });
      assert.ok(listenerCalls > beforeClearCalls);
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", baseMs, baseMs + 1_000),
        { suppress: false },
      );

      // 4) 确认分支精确毫秒匹配：仅 T 本身隐藏，紧邻后续真实空回合（T + 1ms / T + 5ms / T + 1000ms）及 T - 1ms 均原样显示
      const confirmedTs = baseMs + 20_000;
      subHolder.push({
        epochId: "e-notice-1",
        revision: 3,
        pendingNewSessions: [],
        pendingInPlace: [],
        hookInterceptedAtMs: {
          "agent-bpa": [confirmedTs],
        },
      });

      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", confirmedTs, confirmedTs + 600_000),
        { suppress: true },
      );
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", confirmedTs + 0.4, confirmedTs + 600_000),
        { suppress: true },
      );
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", confirmedTs + 1, confirmedTs + 2_000),
        { suppress: false },
      );
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", confirmedTs + 5, confirmedTs + 2_000),
        { suppress: false },
      );
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", confirmedTs + 1_000, confirmedTs + 2_000),
        { suppress: false },
      );
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", confirmedTs - 1, confirmedTs + 2_000),
        { suppress: false },
      );
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-bpa", confirmedTs - 500, confirmedTs + 2_000),
        { suppress: false },
      );
      // 其他会话无匹配记录 -> 不受影响
      assert.deepEqual(
        ctrl.shouldSuppressEmptyTurnNotice("agent-other", confirmedTs, confirmedTs + 1_000),
        { suppress: false },
      );
    } finally {
      unsub();
      ctrl.dispose();
    }
  });
});
