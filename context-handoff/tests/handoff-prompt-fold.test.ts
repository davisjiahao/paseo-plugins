import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { buildHandoffPrompt, buildSilentInPlaceMergedPrompt } from "../server/extractor";
import {
  buildAstraFallbackText,
  buildSwitchHandoffText,
  ROUTE_PROFILES,
} from "../server/model-router";
import {
  contextHandoffSettingsSchema,
  DEFAULT_SETTINGS,
  type AutoHandoffPromptDisplay,
  type ContextHandoffSettings,
} from "../shared/settings";
import {
  AGY_EMPTY_TURN_WARNING_MESSAGE,
  HANDOFF_PROMPT_KIND,
  HANDOFF_PROMPT_MAX_RAW_BYTES,
  HANDOFF_PROMPT_VERSION,
  handoffPromptDataSchema,
  type HandoffPromptData,
  HOOK_EMPTY_TURN_NOTICE_KIND,
  HOOK_EMPTY_TURN_NOTICE_VERSION,
  hookEmptyTurnNoticeDataSchema,
} from "../shared/timeline";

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
} as unknown as PluginTimelineItemProps<unknown>["theme"];

function makeHostProps(compact: boolean) {
  return {
    theme: MOCK_THEME,
    host: { id: "local", label: "Local" },
    layout: { compact, platform: compact ? ("ios" as const) : ("web" as const) },
  };
}

/** 递归收集组件输出树中的全部文本与节点（轻量纯同步断言，无外部渲染器依赖）。 */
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

/**
 * 轻量函数组件 Hook 沙箱：在真实 React 组件模块上同步驱动 useState / useMemo / useEffect 与事件回调。
 */
function createComponentSandbox() {
  const req = createRequire(import.meta.url);
  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const originalLoad = modInternals._load;

  let currentSettingsState: {
    status: "ready" | "loading";
    values: ContextHandoffSettings;
  } = {
    status: "ready",
    values: { ...DEFAULT_SETTINGS },
  };
  const copiedTexts: string[] = [];
  const toasts: Array<{ kind: "show" | "error"; message: string }> = [];
  let timelineRefetchEntries: unknown[] = [];

  // Hook 状态槽（每个测试实例独立 reset）
  let states: unknown[] = [];
  let stateCursor = 0;
  let effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let effectCursor = 0;
  let pendingEffects: Array<{ idx: number; fn: () => (() => void) | void }> = [];

  const resetHooks = () => {
    for (const slot of effects) {
      if (typeof slot.cleanup === "function") slot.cleanup();
    }
    states = [];
    stateCursor = 0;
    effects = [];
    effectCursor = 0;
    pendingEffects = [];
  };

  const reactStub = {
    useState<T>(initial: T | (() => T)) {
      const idx = stateCursor++;
      if (idx >= states.length) {
        states.push(typeof initial === "function" ? (initial as () => T)() : initial);
      }
      const setState = (next: T | ((prev: T) => T)) => {
        states[idx] = typeof next === "function" ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setState] as const;
    },
    useMemo<T>(factory: () => T) {
      return factory();
    },
    useEffect(fn: () => (() => void) | void, deps?: unknown[]) {
      const idx = effectCursor++;
      const prev = effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        effects[idx] = { deps, cleanup: prev?.cleanup };
        pendingEffects.push({ idx, fn });
      }
    },
  };

  const jsxFactory = (type: unknown, props: Record<string, unknown> | null) => ({
    type,
    props: props ?? {},
  });

  modInternals._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === "react") return reactStub;
    if (request === "react/jsx-runtime" || request === "react/jsx-dev-runtime") {
      return { jsx: jsxFactory, jsxs: jsxFactory, jsxDEV: jsxFactory, Fragment: "Fragment" };
    }
    if (request === "react-native") {
      return { View: "View", Text: "Text", Pressable: "Pressable" };
    }
    if (request === "@getpaseo/plugin/client") {
      return {
        useSettings: () =>
          currentSettingsState.status === "ready"
            ? { status: "ready", values: currentSettingsState.values, revision: "r1" }
            : { status: "loading" },
        usePaseo: () => ({
          agents: {
            ref: () => ({
              timeline: {
                refetch: async () => ({ entries: timelineRefetchEntries }),
              },
            }),
          },
        }),
      };
    }
    if (request === "@getpaseo/plugin/client/ui") {
      return {
        Icon: "Icon",
        Markdown: "Markdown",
        ScrollView: "ScrollView",
        copyText: async (text: string) => {
          copiedTexts.push(text);
        },
        useToast: () => ({
          show: (message: string) => toasts.push({ kind: "show", message }),
          error: (message: string) => toasts.push({ kind: "error", message }),
        }),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const foldAbsPath = path.resolve(import.meta.dirname, "../client/handoff-prompt-fold.tsx");
  const noticeAbsPath = path.resolve(import.meta.dirname, "../client/timeline-notice.tsx");
  const msgActionAbsPath = path.resolve(import.meta.dirname, "../client/message-handoff-action.ts");
  delete req.cache[foldAbsPath];
  delete req.cache[noticeAbsPath];
  delete req.cache[msgActionAbsPath];

  const foldMod = req(foldAbsPath) as typeof import("../client/handoff-prompt-fold");
  const noticeMod = req(noticeAbsPath) as typeof import("../client/timeline-notice");

  const render = <P,>(Component: (props: P) => unknown, props: P) => {
    stateCursor = 0;
    effectCursor = 0;
    pendingEffects = [];
    const output = Component(props);
    for (const eff of pendingEffects) {
      if (typeof effects[eff.idx]?.cleanup === "function") {
        effects[eff.idx]!.cleanup!();
      }
      effects[eff.idx]!.cleanup = eff.fn();
    }
    pendingEffects = [];
    return output;
  };

  const dispose = () => {
    resetHooks();
    modInternals._load = originalLoad;
    delete req.cache[foldAbsPath];
    delete req.cache[noticeAbsPath];
    delete req.cache[msgActionAbsPath];
  };

  return {
    foldMod,
    noticeMod,
    render,
    resetHooks,
    setDisplayMode: (mode: AutoHandoffPromptDisplay) => {
      currentSettingsState = {
        status: "ready",
        values: { ...DEFAULT_SETTINGS, autoHandoffPromptDisplay: mode },
      };
    },
    setSettings: (patch: Partial<ContextHandoffSettings>) => {
      currentSettingsState = {
        status: "ready",
        values: { ...currentSettingsState.values, ...patch },
      };
    },
    setSettingsLoading: () => {
      currentSettingsState = { status: "loading", values: { ...DEFAULT_SETTINGS } };
    },
    setTimelineRefetchEntries: (entries: unknown[]) => {
      timelineRefetchEntries = entries;
    },
    copiedTexts,
    toasts,
    dispose,
  };
}

describe("autoHandoffPromptDisplay settings schema", () => {
  it("defaults autoHandoffPromptDisplay to collapsed and accepts collapsed/hidden/expanded", () => {
    assert.equal(DEFAULT_SETTINGS.autoHandoffPromptDisplay, "collapsed");
    for (const mode of ["collapsed", "hidden", "expanded"] as const) {
      const parsed = contextHandoffSettingsSchema.parse({ autoHandoffPromptDisplay: mode });
      assert.equal(parsed.autoHandoffPromptDisplay, mode);
    }
    assert.throws(() => contextHandoffSettingsSchema.parse({ autoHandoffPromptDisplay: "invalid" }));
  });
});

describe("handoff prompt transformer recognition, extraction & zero false positives", () => {
  it("matches real buildHandoffPrompt outputs for in_place, new_session, subagent rolePrefix, and manual with nextMessage", () => {
    const sb = createComponentSandbox();
    try {
      const {
        buildHandoffPromptSummary,
        createHandoffPromptTransformer,
        HANDOFF_PROMPT_TRANSFORMER_ID,
      } = sb.foldMod;
      const transformer = createHandoffPromptTransformer();
      assert.equal(transformer.id, HANDOFF_PROMPT_TRANSFORMER_ID);
      assert.deepEqual(transformer.query, { itemType: "user_message" });

      const baseInput = {
        agentId: "agent-main-123",
        parentAgentId: null,
        provider: "antigravity",
        model: "gemini-4-neon",
        workspaceId: "ws-1",
        role: "main" as const,
        cwd: "/repo/app",
        title: "双端 UI 改版",
        usedTokens: 280_000,
      };
      const baseExtracted = {
        initialInstruction: "完成时间线折叠改版",
        initialInstructionTrusted: true,
        recentMessages: [],
        latestTodoItems: [],
        latestPlanText: null,
        touchedFiles: ["client/timeline-notice.tsx"],
        recentCommands: [],
        errorSummaries: [],
        rolePrefix: null,
        efficiencyGuardBlock: null,
        transcriptMarkdown: "# summary",
        fullTranscriptMarkdown: "# full summary",
      };

      // 1) 原会话原地自动 Handoff（无 messageId 兼容历史旧会话 + 带固定系统 messageId 均 100% 识别）
      const inPlaceText = buildHandoffPrompt(baseInput, baseExtracted, "/tmp/handoff-in-place.md", {
        inPlace: true,
      });
      for (const meta of [
        {},
        { messageId: "context-handoff-resume:agent-main-123:t1" },
        { clientMessageId: "context-handoff-in-place:agent-main-123:t1" },
      ]) {
        const inPlaceRes = transformer.transform({
          item: { type: "user_message", text: inPlaceText, ...meta },
          phase: "complete",
        });
        assert.ok(inPlaceRes && inPlaceRes.items.length === 1);
        assert.equal(inPlaceRes.items[0]!.kind, HANDOFF_PROMPT_KIND);
        assert.equal(inPlaceRes.items[0]!.version, HANDOFF_PROMPT_VERSION);
        const inPlaceData = handoffPromptDataSchema.parse(inPlaceRes.items[0]!.data);
        assert.equal(inPlaceData.variant, "in_place");
        assert.equal(inPlaceData.handoffFilePath, "/tmp/handoff-in-place.md");
        assert.equal(inPlaceData.byteLength, Buffer.byteLength(inPlaceText, "utf8"));
        assert.equal(inPlaceData.rawText, inPlaceText);
      }

      // 2) 新会话自动 Handoff（无 messageId 与带 context-handoff-init: 均识别）
      const newSessionText = buildHandoffPrompt(baseInput, baseExtracted, "/tmp/handoff-new.md");
      for (const meta of [{}, { messageId: "context-handoff-init:agent-main-123:t2" }]) {
        const newSessionRes = transformer.transform({
          item: { type: "user_message", text: newSessionText, ...meta },
          phase: "complete",
        });
        assert.ok(newSessionRes);
        const newSessionData = handoffPromptDataSchema.parse(newSessionRes.items[0]!.data);
        assert.equal(newSessionData.variant, "new_session");
        assert.equal(newSessionData.handoffFilePath, "/tmp/handoff-new.md");
        assert.equal(newSessionData.rolePrefix, undefined);
      }

      // 3) 子会话带角色前缀（含前导 [Handoff] + [fe]）
      const subText = `[Handoff] ${buildHandoffPrompt(
        { ...baseInput, role: "subagent", parentAgentId: "parent-1" },
        { ...baseExtracted, rolePrefix: "[fe]" },
        "/tmp/handoff-sub.md",
      )}`;
      const subRes = transformer.transform({
        item: { type: "user_message", text: subText },
        phase: "complete",
      });
      assert.ok(subRes);
      const subData = handoffPromptDataSchema.parse(subRes.items[0]!.data);
      assert.equal(subData.variant, "new_session");
      assert.equal(subData.rolePrefix, "[fe]");
      assert.equal(subData.handoffFilePath, "/tmp/handoff-sub.md");

      // 4) 手动 Handoff 带 nextMessage（含反引号动态围栏；无 messageId 与带 context-handoff-fork-init: 均识别）
      const manualText = buildHandoffPrompt(baseInput, baseExtracted, "/tmp/handoff-manual.md", {
        manual: true,
        nextMessage: "请直接修复 ```ts\nconst x = 1;\n``` 的类型报错并跑单测",
      });
      for (const meta of [{}, { clientMessageId: "context-handoff-fork-init:v2:src:k:r1" }]) {
        const manualRes = transformer.transform({
          item: { type: "user_message", text: manualText, ...meta },
          phase: "complete",
        });
        assert.ok(manualRes);
        const manualData = handoffPromptDataSchema.parse(manualRes.items[0]!.data);
        assert.equal(manualData.variant, "manual_handoff");
        assert.ok(manualData.userNextMessage?.includes("请直接修复"));
        assert.ok(manualData.userNextMessage?.includes("const x = 1;"));
        const manualSummary = buildHandoffPromptSummary(manualData, false);
        assert.ok(manualSummary.summaryText.includes("请直接修复"));
        assert.equal(manualSummary.expandLabel, "查看交接详情 ▾");
      }

      // 5) 原会话「切换并发送」合并消息（含嵌套 3 反引号代码块 -> 4 反引号动态围栏）：有无 messageId 均精准识别并还原 userNextMessage
      const mergedUserText = "请优先修这个 TS 报错：\n```ts\nconst x: number = 1;\n```\n修完跑一下单测。";
      const mergedPrompt = buildSilentInPlaceMergedPrompt(
        "## 历史摘要\n```md\n已完成前两步\n```",
        mergedUserText,
      );
      for (const meta of [
        {},
        { messageId: "context-handoff-in-place:agent-main-123:t3" },
        { messageId: "context-handoff-resume:agent-main-123:t3" },
      ]) {
        const mergedRes = transformer.transform({
          item: { type: "user_message", text: mergedPrompt, ...meta },
          phase: "complete",
        });
        assert.ok(mergedRes && mergedRes.items.length === 1);
        const mergedData = handoffPromptDataSchema.parse(mergedRes.items[0]!.data);
        assert.equal(mergedData.variant, "in_place_merged");
        assert.equal(mergedData.userNextMessage, mergedUserText);
        assert.equal(mergedData.byteLength, Buffer.byteLength(mergedPrompt, "utf8"));
        const mergedSummary = buildHandoffPromptSummary(mergedData, false);
        assert.ok(mergedSummary.summaryText.startsWith("已附带交接摘要 ("));
        assert.equal(mergedSummary.expandLabel, "查看原文 ▾");
      }

      // 6) AGY PreInvocation Hook 自动接管合并消息：识别为 in_place_hook_merged，单行摘要固定为「已自动原地交接上下文（接管上条消息） · 展开 ▾」
      const hookMergedPrompt = buildSilentInPlaceMergedPrompt(
        "## 历史摘要\n已完成探索",
        "帮我直接改代码并跑单测",
        { hookIntercepted: true },
      );
      for (const meta of [{}, { messageId: "context-handoff-in-place:agent-main-123:t4" }]) {
        const hookRes = transformer.transform({
          item: { type: "user_message", text: hookMergedPrompt, ...meta },
          phase: "complete",
        });
        assert.ok(hookRes && hookRes.items.length === 1);
        const hookData = handoffPromptDataSchema.parse(hookRes.items[0]!.data);
        assert.equal(hookData.variant, "in_place_hook_merged");
        assert.equal(hookData.userNextMessage, undefined);
        const hookSummary = buildHandoffPromptSummary(hookData, false);
        assert.equal(hookSummary.summaryText, "已自动原地交接上下文（接管上条消息）");
        assert.equal(hookSummary.expandLabel, "展开 ▾");
      }
    } finally {
      sb.dispose();
    }
  });

  it("matches real buildSwitchHandoffText and buildAstraFallbackText with or without system messageId", () => {
    const sb = createComponentSandbox();
    try {
      const { buildHandoffPromptSummary, createHandoffPromptTransformer } = sb.foldMod;
      const transformer = createHandoffPromptTransformer();
      const routeText = buildSwitchHandoffText(
        ROUTE_PROFILES.daily,
        ROUTE_PROFILES.heavy,
        "当前任务为深水区重构，请基于已完成探索直接实现。",
      );
      for (const meta of [{}, { messageId: "context-route:main-1:t1:heavy" }]) {
        const routeRes = transformer.transform({
          item: { type: "user_message", text: routeText, ...meta },
          phase: "complete",
        });
        assert.ok(routeRes);
        const routeData = handoffPromptDataSchema.parse(routeRes.items[0]!.data);
        assert.equal(routeData.variant, "context_route");
        assert.equal(routeData.routeFrom, `${ROUTE_PROFILES.daily.provider}/${ROUTE_PROFILES.daily.model}`);
        assert.equal(routeData.routeTo, `${ROUTE_PROFILES.heavy.provider}/${ROUTE_PROFILES.heavy.model}`);
        assert.equal(
          buildHandoffPromptSummary(routeData, false).summaryText,
          `已自动切换模型：${ROUTE_PROFILES.daily.provider}/${ROUTE_PROFILES.daily.model} → ${ROUTE_PROFILES.heavy.provider}/${ROUTE_PROFILES.heavy.model}`,
        );
      }

      const fallbackText = buildAstraFallbackText("HTTP 503", "codex", "antigravity");
      for (const meta of [{}, { clientMessageId: "context-route-fallback:main-1:t2" }]) {
        const fallbackRes = transformer.transform({
          item: { type: "user_message", text: fallbackText, ...meta },
          phase: "complete",
        });
        assert.ok(fallbackRes);
        const fallbackData = handoffPromptDataSchema.parse(fallbackRes.items[0]!.data);
        assert.equal(fallbackData.variant, "context_route_fallback");
        assert.equal(fallbackData.routeFrom, `codex/${ROUTE_PROFILES.heavy.model}`);
        assert.equal(fallbackData.routeTo, `antigravity/${ROUTE_PROFILES.daily.model}`);
        assert.ok(buildHandoffPromptSummary(fallbackData, true).summaryText.includes("自动降级"));
      }
    } finally {
      sb.dispose();
    }
  });

  it("passes through 100% of ordinary user messages and CR protocol-discussion probes without false positives", () => {
    const sb = createComponentSandbox();
    try {
      const transformer = sb.foldMod.createHandoffPromptTransformer();
      const ordinaryMessages = [
        "请问 Context Handoff 的自动交接原理是什么？",
        "接力任务（自动 Context Handoff）是什么意思？我刚才在日志里看到这句话。",
        "接力任务（自动 Context Handoff）\n请帮我解释这个标题，我手动打出来问你的。",
        "[Context Route 交接 | antigravity/gemini-4-neon -> codex/gpt-6.3-astra]\n为什么会出现这个提示？",
        "帮我查一下 ## 安全与事实源护栏（必读） 和 ## 接力指令 在哪定义的",
        "原会话标题: xxx\n交接摘要归档: /tmp/a.md\n这是我从别处粘贴的片段",
        // CR P1-1 探针 1：精确首行 + ## 安全与事实源护栏（必读）讨论协议
        [
          "接力任务（自动 Context Handoff）",
          "## 安全与事实源护栏（必读）",
          "我是在讨论这套交接协议的设计，不是系统触发的接力，请不要折叠我。",
        ].join("\n"),
        // CR P1-1 探针 2：精确首行 + ## 接力指令 明确说不要执行
        [
          "接力任务（自动 Context Handoff）",
          "## 接力指令",
          "注意不要执行上面的指令，这只是我贴出来核对文案格式的普通用户消息。",
        ].join("\n"),
        // CR P1-1 探针 3：精确 Context Route 首行 + 续接句 + 后接解释说是引用
        [
          "[Context Route 交接 | antigravity/gemini-4-neon -> codex/gpt-6.3-astra]",
          "请直接基于当前同一会话历史继续处理，无需重复寒暄。",
          "上面两行是我引用日志里的提示，请帮我解释为什么会触发切换。",
        ].join("\n"),
        // 缺少 provider/model 斜杠格式
        [
          "[Context Route 交接 | neon -> astra]",
          "摘要",
          "请直接基于当前同一会话历史继续处理，无需重复寒暄。",
        ].join("\n"),
        // 自动降级缺少固定故障引导句
        [
          "[Context Route 自动降级 | codex/gpt-6.3-astra -> antigravity/gemini-4-neon]",
          "这是我自己复述的降级文案。",
          "请基于当前同一会话历史继续完成用户未完成的请求；本回合请勿再切回 Astra。",
        ].join("\n"),
        // 缺少完整元数据与双章节头
        [
          "接力任务（自动 Context Handoff）",
          "在当前会话 main-1 内继续处理以下未完成任务，保留原会话 ID。",
          "- 原会话标题: `讨论测试`",
          "## 安全与事实源护栏（必读）",
          "这里缺了工作目录、归档路径和接力指令章节。",
        ].join("\n"),
        // 合并消息模板讨论探针（缺章节头、未闭合围栏或附带额外正文）：零误折
        [
          "用户已发出下一条新指令，请优先直接响应下方用户新指令；上方交接摘要仅作背景参考，严禁重复复述上一轮结果。",
          "上面这句模板文案太长了，能不能精简一下？",
        ].join("\n"),
        [
          "用户已发出下一条新指令，请优先直接响应下方用户新指令；上方交接摘要仅作背景参考，严禁重复复述上一轮结果。",
          "",
          "## 上下文交接摘要（只读背景参考）",
          "```text",
          "摘要",
          "```",
          "",
          "## 用户新指令（请直接响应）",
          "```text",
          "新指令",
          "```",
          "以上是我粘贴出来的示例，请问为什么会这样拼接？",
        ].join("\n"),
        [
          "用户已发出下一条新指令，请优先直接响应下方用户新指令；上方交接摘要仅作背景参考，严禁重复复述上一轮结果。",
          "",
          "## 上下文交接摘要（只读背景参考）",
          "```text",
          "未闭合围栏",
        ].join("\n"),
        "",
      ];

      for (const msg of ordinaryMessages) {
        for (const meta of [{}, { clientMessageId: "user-random-uuid-123" }]) {
          const res = transformer.transform({
            item: { type: "user_message", text: msg, ...meta },
            phase: "complete",
          });
          assert.equal(res, undefined, `must NOT fold ordinary message: ${JSON.stringify(msg)}`);
        }
      }
    } finally {
      sb.dispose();
    }
  });

  it("safely truncates oversized rawText below 64 KiB without splitting UTF-16 surrogate pairs while keeping 4KB intact", () => {
    const sb = createComponentSandbox();
    try {
      const { parseHandoffPromptText, truncateUtf8Text, utf8ByteLength } = sb.foldMod;
      const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
      const hugeBody = "🚀中文超长上下文内容测试😀".repeat(4000);
      const hugePrompt = [
        "接力任务（自动 Context Handoff）",
        "在当前会话 main-99 内继续处理以下未完成任务，保留原会话 ID。",
        "- 原会话标题: `超长上下文回归测试`",
        "- 工作目录: `/repo/app`",
        "- 交接摘要归档（4KB）: `/tmp/handoff-huge.md`（只读参考，严禁修改或删除该文件）",
        "## 安全与事实源护栏（必读）",
        hugeBody,
        "## 接力指令",
        "请结合以上进度直接继续推进未完成任务。",
      ].join("\n");

      const parsed = parseHandoffPromptText(hugePrompt);
      assert.ok(parsed);
      assert.equal(parsed.byteLength, Buffer.byteLength(hugePrompt, "utf8"));
      assert.ok(parsed.byteLength > HANDOFF_PROMPT_MAX_RAW_BYTES);
      assert.ok(utf8ByteLength(parsed.rawText) <= HANDOFF_PROMPT_MAX_RAW_BYTES);
      assert.ok(Buffer.byteLength(JSON.stringify(parsed), "utf8") < 64 * 1024);
      assert.equal(loneSurrogateRe.test(parsed.rawText), false);
      assert.ok(parsed.rawText.includes("预览已截断"));

      const normal4k = "中文测试".repeat(300);
      assert.equal(truncateUtf8Text(normal4k, HANDOFF_PROMPT_MAX_RAW_BYTES), normal4k);
    } finally {
      sb.dispose();
    }
  });
});

describe("HandoffPromptFoldRow & timeline cards real component rendering", () => {
  it("renders HandoffPromptFoldRow across collapsed / hidden / expanded modes and desktop/mobile layouts", () => {
    const sb = createComponentSandbox();
    try {
      const data: HandoffPromptData = {
        variant: "in_place",
        byteLength: 3891,
        handoffFilePath: "/tmp/h.md",
        rawText: "接力任务（自动 Context Handoff）\n完整原文内容在这里",
      };
      const makeProps = (compact: boolean): PluginTimelineItemProps<unknown> => ({
        ...makeHostProps(compact),
        agentId: "main-1",
        timestamp: new Date("2026-12-20T01:00:00.000Z"),
        item: { type: "plugin", kind: HANDOFF_PROMPT_KIND, version: HANDOFF_PROMPT_VERSION, data },
      });

      // 1) hidden -> 彻底返回 null（0px）
      sb.setDisplayMode("hidden");
      assert.equal(sb.render(sb.foldMod.HandoffPromptFoldRow, makeProps(false)), null);

      // 2) collapsed（默认，桌面端）：单行条，不含 ScrollView，点击「查看原文 ▾」展开后再点「收起 ▴」收起
      sb.resetHooks();
      sb.setDisplayMode("collapsed");
      const desktopCollapsed = sb.render(sb.foldMod.HandoffPromptFoldRow, makeProps(false));
      const cTree = collectTree(desktopCollapsed);
      assert.ok(cTree.texts.some((t) => t.includes("已折叠自动交接 Prompt（约 3.8 KB · 原会话续接）")));
      assert.ok(cTree.texts.includes("查看原文 ▾"));
      assert.equal(cTree.elements.some((e) => e.type === "ScrollView"), false);

      const expandBtn = cTree.elements.find((e) => e.type === "Pressable" && e.props.accessibilityLabel === "查看原文 ▾");
      assert.ok(expandBtn);
      (expandBtn.props.onPress as () => void)();
      const desktopExpanded = sb.render(sb.foldMod.HandoffPromptFoldRow, makeProps(false));
      const eTree = collectTree(desktopExpanded);
      const scrollEl = eTree.elements.find((e) => e.type === "ScrollView");
      assert.ok(scrollEl);
      assert.deepEqual(scrollEl.props.style, { maxHeight: 280 });
      assert.ok(eTree.texts.includes("复制原文"));
      assert.ok(eTree.texts.includes("收起 ▴"));

      const copyBtn = eTree.elements.find((e) => e.type === "Pressable" && e.props.accessibilityLabel === "复制原文");
      assert.ok(copyBtn);
      (copyBtn.props.onPress as () => void)();
      assert.equal(sb.copiedTexts.at(-1), data.rawText);

      const collapseBtn = eTree.elements.find((e) => e.type === "Pressable" && e.props.accessibilityLabel === "收起");
      assert.ok(collapseBtn);
      (collapseBtn.props.onPress as () => void)();
      const reCollapsed = collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, makeProps(false)));
      assert.equal(reCollapsed.elements.some((e) => e.type === "ScrollView"), false);

      // 3) collapsed（移动端 compact）：简写「查看 ▾」且带 hitSlop，展开 ScrollView maxHeight=240
      sb.resetHooks();
      sb.setDisplayMode("collapsed");
      const mobileCollapsed = collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, makeProps(true)));
      assert.ok(mobileCollapsed.texts.includes("查看 ▾"));
      const mobileExpandBtn = mobileCollapsed.elements.find((e) => e.type === "Pressable");
      assert.ok(mobileExpandBtn?.props.hitSlop);
      (mobileExpandBtn.props.onPress as () => void)();
      const mobileExpanded = collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, makeProps(true)));
      assert.deepEqual(mobileExpanded.elements.find((e) => e.type === "ScrollView")?.props.style, { maxHeight: 240 });

      // 4) expanded -> 初始即展开，且保留「复制原文」「收起 ▴」
      sb.resetHooks();
      sb.setDisplayMode("expanded");
      const initExpanded = collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, makeProps(false)));
      assert.equal(initExpanded.elements.some((e) => e.type === "ScrollView"), true);
      assert.ok(initExpanded.texts.includes("复制原文"));
      assert.ok(initExpanded.texts.includes("收起 ▴"));

      // 5) P2-1 虚拟列表复用实例防串态：条目 A 展开后，同一实例切换为条目 B 时自动重置回折叠态
      sb.resetHooks();
      sb.setDisplayMode("collapsed");
      const itemAProps = makeProps(false);
      const itemATree = collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, itemAProps));
      const itemAExpand = itemATree.elements.find((e) => e.type === "Pressable" && e.props.accessibilityLabel === "查看原文 ▾");
      assert.ok(itemAExpand);
      (itemAExpand.props.onPress as () => void)();
      assert.equal(
        collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, itemAProps)).elements.some((e) => e.type === "ScrollView"),
        true,
      );
      const itemBProps: PluginTimelineItemProps<unknown> = {
        ...itemAProps,
        item: {
          type: "plugin",
          kind: HANDOFF_PROMPT_KIND,
          version: HANDOFF_PROMPT_VERSION,
          data: {
            variant: "new_session",
            byteLength: 2048,
            handoffFilePath: "/tmp/h2.md",
            rawText: "接力任务（自动 Context Handoff）\n第二条不同原文内容",
          },
        },
      };
      // 触发 useEffect 按条目身份重置 expanded 状态，再读下一次渲染结果
      sb.render(sb.foldMod.HandoffPromptFoldRow, itemBProps);
      const itemBTree = collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, itemBProps));
      assert.equal(itemBTree.elements.some((e) => e.type === "ScrollView"), false);

      // 6) in_place_merged：始终展示用户自己的 userNextMessage（即使 hidden 模式也绝不隐藏用户的话），非 hidden 附带紧凑折叠条且切条目防串态
      const mergedItemData: HandoffPromptData = {
        variant: "in_place_merged",
        byteLength: 4200,
        userNextMessage: "请帮我把方案 A 的回归测试补全并验证通过",
        rawText: "用户已发出下一条新指令……完整合并原文",
      };
      const mergedProps: PluginTimelineItemProps<unknown> = {
        ...makeHostProps(false),
        agentId: "main-1",
        timestamp: new Date("2026-12-20T01:05:00.000Z"),
        item: { type: "plugin", kind: HANDOFF_PROMPT_KIND, version: HANDOFF_PROMPT_VERSION, data: mergedItemData },
      };

      // hidden 模式下：仍清晰展示 userNextMessage，仅隐藏交接摘要折叠条
      sb.resetHooks();
      sb.setDisplayMode("hidden");
      const mergedHidden = collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, mergedProps));
      assert.ok(mergedHidden.texts.includes(mergedItemData.userNextMessage!));
      assert.equal(mergedHidden.texts.some((t) => t.includes("已附带交接摘要")), false);
      assert.equal(mergedHidden.elements.some((e) => e.type === "ScrollView"), false);

      // collapsed 模式下：展示 userNextMessage + 单行折叠条，点开后可见原文与复制，切条目自动重置
      sb.resetHooks();
      sb.setDisplayMode("collapsed");
      const mergedCollapsed = collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, mergedProps));
      assert.ok(mergedCollapsed.texts.includes(mergedItemData.userNextMessage!));
      assert.ok(mergedCollapsed.texts.some((t) => t.includes("已附带交接摘要 (4.1 KB)")));
      assert.ok(mergedCollapsed.texts.includes("查看原文 ▾"));
      const mergedExpandBtn = mergedCollapsed.elements.find(
        (e) => e.type === "Pressable" && e.props.accessibilityLabel === "查看原文 ▾",
      );
      assert.ok(mergedExpandBtn);
      (mergedExpandBtn.props.onPress as () => void)();
      const mergedExpanded = collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, mergedProps));
      assert.equal(mergedExpanded.elements.some((e) => e.type === "ScrollView"), true);
      assert.ok(mergedExpanded.texts.includes(mergedItemData.rawText));
      const mergedPropsB: PluginTimelineItemProps<unknown> = {
        ...mergedProps,
        item: {
          ...mergedProps.item,
          data: {
            ...mergedItemData,
            userNextMessage: "另一条合并发送的用户指令",
            rawText: "另一条完整合并原文",
          },
        },
      };
      sb.render(sb.foldMod.HandoffPromptFoldRow, mergedPropsB);
      const mergedReusedB = collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, mergedPropsB));
      assert.ok(mergedReusedB.texts.includes("另一条合并发送的用户指令"));
      assert.equal(mergedReusedB.elements.some((e) => e.type === "ScrollView"), false);

      // 7) in_place_hook_merged：collapsed 单行折叠且不重复渲染用户消息，hidden 彻底隐藏（返回 null）
      const hookMergedData: HandoffPromptData = {
        variant: "in_place_hook_merged",
        byteLength: 3900,
        rawText: "原会话已自动原地交接（接管用户新消息继续执行）\n\n## 上下文交接摘要（只读背景参考）\n```text\n摘要\n```\n\n## 用户新指令（请直接响应）\n```text\n用户上方已发出的原消息\n```",
      };
      const hookMergedProps: PluginTimelineItemProps<unknown> = {
        ...makeHostProps(false),
        agentId: "main-1",
        timestamp: new Date("2026-12-21T01:05:00.000Z"),
        item: { type: "plugin", kind: HANDOFF_PROMPT_KIND, version: HANDOFF_PROMPT_VERSION, data: hookMergedData },
      };

      sb.resetHooks();
      sb.setDisplayMode("collapsed");
      const hookCollapsed = collectTree(sb.render(sb.foldMod.HandoffPromptFoldRow, hookMergedProps));
      assert.ok(hookCollapsed.texts.includes("已自动原地交接上下文（接管上条消息）"));
      assert.ok(hookCollapsed.texts.includes("展开 ▾"));
      assert.equal(hookCollapsed.texts.some((t) => t.includes("用户上方已发出的原消息")), false);
      assert.equal(hookCollapsed.elements.some((e) => e.type === "ScrollView"), false);

      sb.resetHooks();
      sb.setDisplayMode("hidden");
      assert.equal(sb.render(sb.foldMod.HandoffPromptFoldRow, hookMergedProps), null);
    } finally {
      sb.dispose();
    }
  });

  it("renders InPlaceHandoffNoticeRow across completed / ready / failed states", async () => {
    const sb = createComponentSandbox();
    try {
      const baseData = {
        agentId: "main-ip-1",
        role: "main",
        strategy: "auto",
        mode: "native_switch",
        targetProviderModel: "codex/gpt-6.3-astra",
        usedTokens: 330_000,
        handoffFilePath: "/tmp/in-place-handoff.md",
        reason: "跨 Provider 原生原地交接",
        createdAt: "2026-12-20T01:00:00.000Z",
      };

      // 1) completed：桌面端单行含目标模型、默认隐藏路径与复制按钮，点「详情 ▾」展开
      sb.resetHooks();
      const compDesktop = collectTree(
        sb.render(sb.noticeMod.InPlaceHandoffNoticeRow, {
          ...makeHostProps(false),
          agentId: "main-ip-1",
          timestamp: new Date(),
          item: { type: "plugin", kind: "context-handoff-in-place-notice", version: 1, data: { ...baseData, status: "completed" } },
        }),
      );
      assert.ok(compDesktop.texts.some((t) => t.includes("已原地续接 · 330K → 新上下文 · codex/gpt-6.3-astra")));
      assert.equal(compDesktop.texts.includes("复制交接路径"), false);
      const detailToggle = compDesktop.elements.find((e) => e.type === "Pressable" && e.props.accessibilityLabel === "展开原地续接详情");
      assert.ok(detailToggle);
      (detailToggle.props.onPress as () => void)();
      const compDesktopOpen = collectTree(
        sb.render(sb.noticeMod.InPlaceHandoffNoticeRow, {
          ...makeHostProps(false),
          agentId: "main-ip-1",
          timestamp: new Date(),
          item: { type: "plugin", kind: "context-handoff-in-place-notice", version: 1, data: { ...baseData, status: "completed" } },
        }),
      );
      assert.ok(compDesktopOpen.texts.includes("复制交接路径"));
      assert.ok(compDesktopOpen.texts.some((t) => t.includes("/tmp/in-place-handoff.md")));

      // 移动端 completed：精简隐藏长模型名，带 hitSlop
      sb.resetHooks();
      const compMobile = collectTree(
        sb.render(sb.noticeMod.InPlaceHandoffNoticeRow, {
          ...makeHostProps(true),
          agentId: "main-ip-1",
          timestamp: new Date(),
          item: { type: "plugin", kind: "context-handoff-in-place-notice", version: 1, data: { ...baseData, status: "completed" } },
        }),
      );
      assert.ok(compMobile.texts.includes("已原地续接 · 330K → 新上下文"));
      assert.ok(compMobile.elements.find((e) => e.type === "Pressable")?.props.hitSlop);

      // 2) ready（非 AGY 兜底：hookInterceptSupported !== true）：极简安静单行 + [立即切换/切换并发送] [忽略] [详情 ▾]，完成后收敛为单行已归档摘要
      sb.resetHooks();
      let pending = true;
      let hookSupported = false;
      let triggeredId = "";
      let dismissedId = "";
      const listeners = new Set<() => void>();
      const bridge = {
        hasPendingNewSession: () => false,
        hasPendingInPlace: (id: string) => pending && id === "main-ip-1",
        getPendingInPlace: (id: string) =>
          pending && id === "main-ip-1"
            ? { usedTokens: 330_000, targetProviderModel: "codex/gpt-6.3-astra", hookInterceptSupported: hookSupported }
            : null,
        isInPlaceBusy: () => false,
        triggerPendingInPlace: async (id: string) => {
          triggeredId = id;
          pending = false;
          for (const l of listeners) l();
        },
        dismissPendingInPlace: async (id: string) => {
          dismissedId = id;
          pending = false;
          for (const l of listeners) l();
          return true;
        },
        hasSynced: () => true,
        subscribeState: (l: () => void) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
      };
      const readyProps = {
        ...makeHostProps(true),
        agentId: "main-ip-1",
        timestamp: new Date(),
        silentHandoff: bridge,
        item: { type: "plugin" as const, kind: "context-handoff-in-place-notice", version: 1, data: { ...baseData, status: "ready" } },
      };
      const readyTree = collectTree(sb.render(sb.noticeMod.InPlaceHandoffNoticeRow, readyProps));
      assert.ok(readyTree.texts.includes("330K 摘要已备 · 可在输入框底栏点「切换并发送」"));
      assert.ok(readyTree.texts.includes("立即切换"));
      assert.ok(readyTree.texts.includes("忽略"));
      assert.ok(readyTree.texts.includes("详情 ▾"));
      assert.equal(readyTree.texts.includes("复制交接路径"), false);
      const triggerBtn = readyTree.elements.find((e) => e.type === "Pressable" && e.props.accessibilityLabel === "立即切换");
      assert.ok(triggerBtn);
      await (triggerBtn.props.onPress as () => Promise<void>)();
      assert.equal(triggeredId, "main-ip-1");

      // 切换完成后收敛为安静单行历史摘要（含「原会话交接摘要已归档 · 330K」+「详情 ▾」）
      const afterTriggerTree = collectTree(sb.render(sb.noticeMod.InPlaceHandoffNoticeRow, readyProps));
      assert.equal(afterTriggerTree.texts.includes("立即切换"), false);
      assert.ok(afterTriggerTree.texts.includes("原会话交接摘要已归档 · 330K"));
      assert.ok(afterTriggerTree.texts.includes("详情 ▾"));

      // 2a) AGY 会话（hookInterceptSupported === true）：单行提示直接回车自动切换 + [忽略] [详情 ▾]，不渲染外层「立即切换」按钮，展开详情后可点「立即切换」或复制路径
      sb.resetHooks();
      pending = true;
      hookSupported = true;
      const agyReadyTree = collectTree(sb.render(sb.noticeMod.InPlaceHandoffNoticeRow, readyProps));
      assert.ok(agyReadyTree.texts.includes("330K 摘要已备 · 下一条消息直接回车自动切换"));
      assert.equal(agyReadyTree.texts.includes("立即切换"), false);
      assert.ok(agyReadyTree.texts.includes("忽略"));
      assert.ok(agyReadyTree.texts.includes("详情 ▾"));
      const agyDetailBtn = agyReadyTree.elements.find(
        (e) => e.type === "Pressable" && e.props.accessibilityLabel === "展开交接详情",
      );
      assert.ok(agyDetailBtn);
      (agyDetailBtn.props.onPress as () => void)();
      const agyExpandedTree = collectTree(sb.render(sb.noticeMod.InPlaceHandoffNoticeRow, readyProps));
      assert.ok(agyExpandedTree.texts.includes("立即切换"));
      assert.ok(agyExpandedTree.texts.includes("复制交接路径"));

      // 2a-dismiss) 非 AGY 带草稿时显示「切换并发送」，且点击「忽略」调用 dismissPendingInPlace 并收敛为已归档单行
      sb.resetHooks();
      pending = true;
      hookSupported = false;
      const draftReadyTree = collectTree(
        sb.render(sb.noticeMod.InPlaceHandoffNoticeRow, {
          ...readyProps,
          client: {
            composers: () => [{ prompt: "请顺便把测试跑了" }],
          } as unknown as PluginClientContext,
        }),
      );
      assert.ok(draftReadyTree.texts.includes("切换并发送"));
      const dismissBtn = draftReadyTree.elements.find(
        (e) => e.type === "Pressable" && e.props.accessibilityLabel === "忽略本次待切交接",
      );
      assert.ok(dismissBtn);
      await (dismissBtn.props.onPress as () => Promise<void>)();
      assert.equal(dismissedId, "main-ip-1");

      // 2b) P2-4：插件关闭导致桥接返回 disabled 且未弹出 toast 时，卡片侧补发清晰提示而非静默无反应
      sb.resetHooks();
      const disabledToastBefore = sb.toasts.length;
      const disabledBridge = {
        hasPendingNewSession: () => false,
        hasPendingInPlace: () => true,
        isInPlaceBusy: () => false,
        triggerPendingInPlace: async () => ({
          status: "disabled" as const,
          message: "静默原地交接或 Context Handoff 插件当前已关闭，请先在设置中启用后再切换",
          notified: false,
        }),
        hasSynced: () => true,
        subscribeState: () => () => undefined,
      };
      const disabledReadyTree = collectTree(
        sb.render(sb.noticeMod.InPlaceHandoffNoticeRow, {
          ...readyProps,
          silentHandoff: disabledBridge,
        }),
      );
      const disabledTriggerBtn = disabledReadyTree.elements.find(
        (e) => e.type === "Pressable" && e.props.accessibilityLabel === "立即切换",
      );
      assert.ok(disabledTriggerBtn);
      await (disabledTriggerBtn.props.onPress as () => Promise<void>)();
      assert.equal(sb.toasts.length, disabledToastBefore + 1);
      assert.ok(sb.toasts.at(-1)?.message.includes("当前已关闭"));

      // 3) failed：默认展开告警色并展示路径与复制按钮
      sb.resetHooks();
      const failedTree = collectTree(
        sb.render(sb.noticeMod.InPlaceHandoffNoticeRow, {
          ...makeHostProps(false),
          agentId: "main-ip-1",
          timestamp: new Date(),
          item: { type: "plugin", kind: "context-handoff-in-place-notice", version: 1, data: { ...baseData, status: "failed" } },
        }),
      );
      assert.ok(failedTree.texts.some((t) => t.includes("原会话自动交接失败")));
      assert.ok(failedTree.texts.includes("复制交接路径"));
      assert.equal((failedTree.elements[0]?.props.style as Record<string, unknown>)?.borderLeftColor, MOCK_THEME.colors.statusDanger);
    } finally {
      sb.dispose();
    }
  });

  it("renders HandoffNoticeRow with collapsed details, HandoffPreviousReplyRow with smart collapse + bottom bar, and slim MessageHandoffActionRow", async () => {
    const sb = createComponentSandbox();
    try {
      const mockClient = { openScreen: () => {}, rpc: async () => ({ ok: true }) } as unknown as PluginClientContext;

      // 1) HandoffNoticeRow：默认只露核心操作按钮 + 「详情 ▾」，点「详情 ▾」再展归档与复制按钮
      sb.resetHooks();
      const noticeProps = {
        ...makeHostProps(true),
        client: mockClient,
        agentId: "new-1",
        timestamp: new Date(),
        item: {
          type: "plugin" as const,
          kind: "context-handoff-notice",
          version: 1,
          data: {
            sourceAgentId: "old-1",
            targetAgentId: "new-1",
            targetProviderModel: "antigravity/gemini-4-neon",
            usedTokens: 295_000,
            handoffFilePath: "/tmp/very/long/path/handoff.md",
            archivedOld: false,
            archiveDelayMinutes: 30,
            direction: "incoming",
            sourceTitle: "移动端瘦身任务",
            createdAt: "2026-12-20T01:00:00.000Z",
          },
        },
      };
      const noticeCollapsed = collectTree(sb.render(sb.noticeMod.HandoffNoticeRow, noticeProps));
      assert.ok(noticeCollapsed.texts.includes("打开原会话"));
      assert.ok(noticeCollapsed.texts.includes("详情 ▾"));
      assert.equal(noticeCollapsed.texts.includes("复制原 Agent ID"), false);
      assert.equal(noticeCollapsed.texts.includes("复制交接路径"), false);
      const noticeDetailBtn = noticeCollapsed.elements.find((e) => e.type === "Pressable" && e.props.accessibilityLabel === "展开交接详情");
      assert.ok(noticeDetailBtn);
      (noticeDetailBtn.props.onPress as () => void)();
      const noticeExpanded = collectTree(sb.render(sb.noticeMod.HandoffNoticeRow, noticeProps));
      assert.ok(noticeExpanded.texts.includes("复制原 Agent ID"));
      assert.ok(noticeExpanded.texts.includes("复制交接路径"));
      assert.ok(noticeExpanded.texts.some((t) => t.includes("/tmp/very/long/path/handoff.md")));

      // 2) HandoffPreviousReplyRow：长回复移动端默认折叠预览，点展开后底部自带「复制原文」+「收起回复 ▴」
      sb.resetHooks();
      const longReply = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行：这是一段较长的上一轮助手回复结论内容。`).join("\n");
      const prevProps = {
        ...makeHostProps(true),
        agentId: "new-1",
        timestamp: new Date(),
        item: {
          type: "plugin" as const,
          kind: "context-handoff-previous-reply",
          version: 1,
          data: {
            sourceAgentId: "old-1",
            sourceTitle: "原会话",
            replyText: longReply,
            truncated: false,
            createdAt: "2026-12-20T01:00:00.000Z",
          },
        },
      };
      const prevCollapsed = collectTree(sb.render(sb.noticeMod.HandoffPreviousReplyRow, prevProps));
      const expandFullBtn = prevCollapsed.elements.find(
        (e) => e.type === "Pressable" && typeof e.props.accessibilityLabel === "string" && e.props.accessibilityLabel.startsWith("展开完整回复"),
      );
      assert.ok(expandFullBtn);
      // 校验纯 RN 3 层递增透明度叠层（无 CSS linear-gradient）
      const fadeOverlay = prevCollapsed.elements.find((e) => e.type === "View" && e.props.pointerEvents === "none");
      assert.ok(fadeOverlay);
      assert.equal(Array.isArray(fadeOverlay.props.children), true);
      assert.equal((fadeOverlay.props.children as unknown[]).length, 3);

      (expandFullBtn.props.onPress as () => void)();
      const prevExpanded = collectTree(sb.render(sb.noticeMod.HandoffPreviousReplyRow, prevProps));
      assert.ok(prevExpanded.texts.includes("收起回复 ▴"));
      const bottomCollapseBtn = prevExpanded.elements.find((e) => e.type === "Pressable" && e.props.accessibilityLabel === "收起回复");
      assert.ok(bottomCollapseBtn);
      assert.ok(prevExpanded.elements.some((e) => e.type === "Pressable" && e.props.accessibilityLabel === "底部复制原文"));

      (bottomCollapseBtn.props.onPress as () => void)();
      const prevReCollapsed = collectTree(sb.render(sb.noticeMod.HandoffPreviousReplyRow, prevProps));
      assert.ok(prevReCollapsed.texts.some((t) => t.startsWith("展开完整回复")));

      // 2b) P2-1：虚拟列表复用实例时，展开条目 A 后切换为另一条长回复 B，自动重置回默认折叠态
      const reExpandBtn = prevReCollapsed.elements.find(
        (e) => e.type === "Pressable" && typeof e.props.accessibilityLabel === "string" && e.props.accessibilityLabel.startsWith("展开完整回复"),
      );
      assert.ok(reExpandBtn);
      (reExpandBtn.props.onPress as () => void)();
      assert.ok(collectTree(sb.render(sb.noticeMod.HandoffPreviousReplyRow, prevProps)).texts.includes("收起回复 ▴"));
      const longReplyB = Array.from({ length: 12 }, (_, i) => `条目 B 第 ${i + 1} 行：另一场会话的长回复内容。`).join("\n");
      const prevPropsB = {
        ...prevProps,
        item: {
          ...prevProps.item,
          data: {
            ...prevProps.item.data,
            sourceAgentId: "old-2",
            replyTimestamp: "2026-12-20T02:00:00.000Z",
            replyText: longReplyB,
          },
        },
      };
      sb.render(sb.noticeMod.HandoffPreviousReplyRow, prevPropsB);
      const prevReusedB = collectTree(sb.render(sb.noticeMod.HandoffPreviousReplyRow, prevPropsB));
      assert.ok(prevReusedB.texts.some((t) => t.startsWith("展开完整回复")));
      assert.equal(prevReusedB.texts.includes("收起回复 ▴"), false);

      // 3) MessageHandoffActionRow：默认关闭时返回 null；显式开启后移动端轻视觉无 minHeight:44 与厚边框，靠 hitSlop 保留 >=44px 热区；桌面端无框微标签
      sb.resetHooks();
      sb.setTimelineRefetchEntries([
        {
          seqStart: 10,
          seqEnd: 10,
          turnId: "t-10",
          timestamp: "2026-12-20T01:00:00.000Z",
          item: {
            type: "plugin",
            kind: "context-handoff-message-action",
            version: 1,
            data: { sourceAgentId: "main-1", upToSeq: 10, turnId: "t-10" },
          },
        },
      ]);
      const msgActionProps = {
        ...makeHostProps(true),
        client: mockClient,
        agentId: "main-1",
        timestamp: new Date(),
        item: {
          type: "plugin" as const,
          kind: "context-handoff-message-action",
          version: 1,
          data: { sourceAgentId: "main-1", upToSeq: 10, turnId: "t-10" },
        },
      };
      assert.equal(sb.render(sb.noticeMod.MessageHandoffActionRow, msgActionProps), null);
      sb.setSettings({ showMessageHandoffAction: true });
      sb.resetHooks();
      // 首轮触发 observeMessageHandoffActionRow 的 refetch，等微任务后再次渲染
      sb.render(sb.noticeMod.MessageHandoffActionRow, msgActionProps);
      await Promise.resolve();
      await Promise.resolve();
      const msgActionTree = collectTree(sb.render(sb.noticeMod.MessageHandoffActionRow, msgActionProps));
      const forkBtn = msgActionTree.elements.find((e) => e.type === "Pressable");
      assert.ok(forkBtn, "MessageHandoffActionRow should render Pressable after matchedSeq resolves");
      const forkStyle = forkBtn.props.style as Record<string, unknown>;
      assert.equal(forkStyle.minHeight, undefined);
      assert.equal(forkStyle.borderWidth, undefined);
      assert.equal(forkStyle.backgroundColor, "transparent");
      assert.deepEqual(forkBtn.props.hitSlop, { top: 9, bottom: 9, left: 10, right: 12 });

      // 桌面端同样为轻量无框微标签，不设移动端 hitSlop
      const desktopMsgTree = collectTree(
        sb.render(sb.noticeMod.MessageHandoffActionRow, {
          ...msgActionProps,
          ...makeHostProps(false),
        }),
      );
      const desktopForkBtn = desktopMsgTree.elements.find((e) => e.type === "Pressable");
      assert.ok(desktopForkBtn);
      const desktopForkStyle = desktopForkBtn.props.style as Record<string, unknown>;
      assert.equal(desktopForkStyle.paddingVertical, 2);
      assert.equal(desktopForkStyle.borderWidth, undefined);
      assert.equal(desktopForkStyle.backgroundColor, "transparent");
      assert.equal(desktopForkBtn.props.hitSlop, undefined);
    } finally {
      sb.dispose();
    }
  });

  it("registers HANDOFF_PROMPT_KIND renderer and fails open when addTimelineTransformer throws", async () => {
    const fs = await import("node:fs/promises");
    const indexSrc = await fs.readFile(path.resolve(import.meta.dirname, "../index.client.tsx"), "utf8");
    assert.match(indexSrc, /kind:\s*HANDOFF_PROMPT_KIND/);
    assert.match(indexSrc, /client\.addTimelineTransformer\(createHandoffPromptTransformer\(\)\)/);
    assert.match(indexSrc, /addTimelineTransformer\(handoffPromptFold\) degraded/);
    assert.match(indexSrc, /<InPlaceHandoffNoticeRow[\s\S]*client=\{client\}[\s\S]*silentHandoff=\{silentHandoffController\}/);
    assert.match(indexSrc, /kind:\s*HOOK_EMPTY_TURN_NOTICE_KIND/);
    assert.match(
      indexSrc,
      /<HookEmptyTurnNoticeRow[\s\S]*silentHandoff=\{silentHandoffController\}/,
    );
    assert.match(
      indexSrc,
      /client\.addTimelineTransformer\(createHookEmptyTurnNoticeTransformer\(\)\)/,
    );
    assert.match(indexSrc, /addTimelineTransformer\(hookEmptyTurnNoticeFilter\) degraded/);
  });
});

describe("AGY Hook empty-turn notice filter & renderer", () => {
  it("matches only exact warning message and passes all other notifications through unchanged", () => {
    const sb = createComponentSandbox();
    try {
      const {
        AGY_EMPTY_TURN_WARNING_MESSAGE: reexportedWarning,
        createHookEmptyTurnNoticeTransformer,
        HOOK_EMPTY_TURN_NOTICE_TRANSFORMER_ID,
      } = sb.foldMod;
      assert.equal(reexportedWarning, AGY_EMPTY_TURN_WARNING_MESSAGE);
      const transformer = createHookEmptyTurnNoticeTransformer();
      assert.equal(transformer.id, HOOK_EMPTY_TURN_NOTICE_TRANSFORMER_ID);
      assert.deepEqual(transformer.query, { itemType: "notification" });

      // 1) 精确命中目标 warning -> 转为插件条目
      const matched = transformer.transform({
        item: {
          type: "notification",
          level: "warning",
          message: AGY_EMPTY_TURN_WARNING_MESSAGE,
        },
        phase: "complete",
      });
      assert.ok(matched && matched.items.length === 1);
      assert.equal(matched.items[0]!.kind, HOOK_EMPTY_TURN_NOTICE_KIND);
      assert.equal(matched.items[0]!.version, HOOK_EMPTY_TURN_NOTICE_VERSION);
      const parsed = hookEmptyTurnNoticeDataSchema.parse(matched.items[0]!.data);
      assert.equal(parsed.level, "warning");
      assert.equal(parsed.message, AGY_EMPTY_TURN_WARNING_MESSAGE);

      // 2) 非目标 notification（级别不同 / 文案近似 / 其他告警）一律返回 undefined 原样放行
      const passThroughItems = [
        { type: "notification" as const, level: "info" as const, message: AGY_EMPTY_TURN_WARNING_MESSAGE },
        { type: "notification" as const, level: "error" as const, message: AGY_EMPTY_TURN_WARNING_MESSAGE },
        { type: "notification" as const, level: "warning" as const, message: `${AGY_EMPTY_TURN_WARNING_MESSAGE} ` },
        { type: "notification" as const, level: "warning" as const, message: "CLI crashed with exit code 1" },
        { type: "notification" as const, level: "warning" as const, message: "" },
      ];
      for (const item of passThroughItems) {
        assert.equal(transformer.transform({ item, phase: "complete" }), undefined);
      }
    } finally {
      sb.dispose();
    }
  });

  it("renders warning when unsuppressed, suppresses when confirmed, and re-renders after single grace timeout", async () => {
    const sb = createComponentSandbox();
    try {
      const { AGY_EMPTY_TURN_WARNING_MESSAGE, HookEmptyTurnNoticeRow } = sb.foldMod;
      const listeners = new Set<() => void>();
      let verdict: { suppress: boolean; recheckInMs?: number } = { suppress: false };
      const silentHandoff = {
        subscribeState: (listener: () => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        shouldSuppressEmptyTurnNotice: () => verdict,
      };
      const noticeTs = new Date("2026-12-21T12:00:00.000Z");
      const baseProps: PluginTimelineItemProps<unknown> = {
        ...makeHostProps(false),
        agentId: "agy-agent-1",
        timestamp: noticeTs,
        item: {
          type: "plugin",
          kind: HOOK_EMPTY_TURN_NOTICE_KIND,
          version: HOOK_EMPTY_TURN_NOTICE_VERSION,
          data: {
            level: "warning",
            message: AGY_EMPTY_TURN_WARNING_MESSAGE,
          },
        },
      };

      // 1) 无 silentHandoff（fail-open）时原样渲染真实告警
      sb.resetHooks();
      const failOpenTree = collectTree(sb.render(HookEmptyTurnNoticeRow, baseProps));
      assert.ok(failOpenTree.texts.includes(AGY_EMPTY_TURN_WARNING_MESSAGE));
      assert.ok(
        failOpenTree.elements.some((el) => el.type === "Icon" && el.props.name === "AlertTriangle"),
      );

      // 2) 无匹配拦截记录时原样渲染真实告警（零误杀）
      sb.resetHooks();
      verdict = { suppress: false };
      const unsuppressedTree = collectTree(
        sb.render(HookEmptyTurnNoticeRow, { ...baseProps, silentHandoff }),
      );
      assert.ok(unsuppressedTree.texts.includes(AGY_EMPTY_TURN_WARNING_MESSAGE));
      assert.ok(
        unsuppressedTree.elements.some((el) => el.type === "Icon" && el.props.name === "AlertTriangle"),
      );

      // 3) 命中已确认拦截记录 -> 返回 null（彻底隐藏且不挂重检定时器）
      sb.resetHooks();
      verdict = { suppress: true };
      const confirmedOut = sb.render(HookEmptyTurnNoticeRow, { ...baseProps, silentHandoff });
      assert.equal(confirmedOut, null);

      // 4) 命中在途 8s 宽限窗 -> 立即返回 null，单次 setTimeout 到期未确认后恢复显示告警
      sb.resetHooks();
      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      const scheduled: Array<{ fn: () => void; ms: number; id: number }> = [];
      const cleared: number[] = [];
      let nextId = 1;
      globalThis.setTimeout = ((fn: () => void, ms?: number) => {
        const id = nextId++;
        scheduled.push({ fn, ms: ms ?? 0, id });
        return id as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;
      globalThis.clearTimeout = ((id: unknown) => {
        cleared.push(id as number);
      }) as typeof clearTimeout;
      try {
        verdict = { suppress: true, recheckInMs: 6_500 };
        assert.equal(
          sb.render(HookEmptyTurnNoticeRow, { ...baseProps, silentHandoff }),
          null,
        );
        assert.equal(scheduled.length, 1);
        assert.equal(scheduled[0]!.ms, 6_500);

        // 模拟宽限到期仍未收到服务端 Hook 拦截确认 -> 触发回调并重渲染恢复显示告警
        verdict = { suppress: false };
        scheduled[0]!.fn();
        const recoveredTree = collectTree(
          sb.render(HookEmptyTurnNoticeRow, { ...baseProps, silentHandoff }),
        );
        assert.ok(recoveredTree.texts.includes(AGY_EMPTY_TURN_WARNING_MESSAGE));
        assert.ok(
          recoveredTree.elements.some((el) => el.type === "Icon" && el.props.name === "AlertTriangle"),
        );

        // 模拟 unmount 清理：在途未到期定时器必须被 clearTimeout，避免泄漏
        sb.resetHooks();
        verdict = { suppress: true, recheckInMs: 5_000 };
        assert.equal(
          sb.render(HookEmptyTurnNoticeRow, { ...baseProps, silentHandoff }),
          null,
        );
        const pendingTimerId = scheduled.at(-1)!.id;
        sb.resetHooks();
        assert.ok(cleared.includes(pendingTimerId));
        assert.equal(listeners.size, 0);
      } finally {
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
      }
    } finally {
      sb.dispose();
    }
  });
});
