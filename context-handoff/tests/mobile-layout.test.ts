import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginTheme } from "@getpaseo/plugin";
// 导入移动端紧凑布局与触控尺寸纯函数，验证移动端（compact）与桌面端样式分支回归；业务背景：插件移动端展示优化；影响范围：仅测试文件
import {
  COMPACT_INLINE_HIT_SLOP,
  MANUAL_HANDOFF_DESKTOP_MAX_WIDTH,
  MANUAL_HANDOFF_MOBILE_SUBMIT_MIN_HEIGHT,
  MESSAGE_HANDOFF_ACTION_MOBILE_HIT_SLOP,
  MOBILE_MIN_TOUCH_TARGET,
  getOptionPickerMetrics,
  getTimelineNoticeMetrics,
  shouldCollapsePreviousReplyByDefault,
} from "../client/layout-metrics";
import {
  listHandoffSessionsRpc,
  triggerManualHandoffRpc,
  type HandoffSessionSummary,
  type TriggerManualHandoffOutput,
} from "../shared/rpc";

describe("mobile compact layout metrics", () => {
  it("enforces >=44px touch targets and compact spacing for OptionPicker when compact is true", () => {
    // 校验 compact=true 时选择器触发器与列表行满足 >=44px 触控热区要求；影响范围：OptionPicker 移动端布局回归测试
    const compact = getOptionPickerMetrics(true);
    assert.equal(compact.triggerMinHeight, MOBILE_MIN_TOUCH_TARGET);
    assert.ok((compact.triggerMinHeight ?? 0) >= 44);
    assert.equal(compact.rowMinHeight, MOBILE_MIN_TOUCH_TARGET);
    assert.ok((compact.rowMinHeight ?? 0) >= 44);
    assert.ok(compact.triggerPaddingVertical >= 10);
    assert.ok(compact.triggerHitSlop > 0);
    assert.equal(compact.triggerMaxWidth, 185);
    assert.equal(compact.contentPadding, 12);

    // 校验 compact=false 时桌面端拓宽触发按钮至 380px 并保留紧凑高度；影响范围：OptionPicker 桌面端防截断回归测试
    const desktop = getOptionPickerMetrics(false);
    assert.equal(desktop.triggerMinHeight, undefined);
    assert.equal(desktop.rowMinHeight, undefined);
    assert.equal(desktop.triggerPaddingVertical, 6);
    assert.equal(desktop.triggerHitSlop, 0);
    assert.equal(desktop.triggerMaxWidth, 380);
    assert.equal(desktop.contentPadding, 16);
    assert.equal(MANUAL_HANDOFF_DESKTOP_MAX_WIDTH, 720);
    assert.equal(MANUAL_HANDOFF_MOBILE_SUBMIT_MIN_HEIGHT, 48);
  });

  it("enforces >=44px touch targets for HandoffNoticeRow links and HandoffOpenScreen when compact is true", () => {
    // 校验 compact=true 时时间线按钮与 HandoffOpenScreen 主按钮满足 >=44px 触控热区及紧凑内边距；影响范围：HandoffNoticeRow 与 HandoffOpenScreen 移动端回归测试
    const compact = getTimelineNoticeMetrics(true);
    assert.equal(compact.linkButtonMinHeight, MOBILE_MIN_TOUCH_TARGET);
    assert.ok((compact.linkButtonMinHeight ?? 0) >= 44);
    assert.ok(compact.linkButtonPaddingVertical >= 10);
    assert.ok(compact.linkButtonPaddingHorizontal >= 12);
    assert.ok(compact.linkButtonHitSlop > 0);
    assert.equal(compact.openScreenPadding, 16);
    assert.equal(compact.openScreenActionMinHeight, MOBILE_MIN_TOUCH_TARGET);
    assert.ok(compact.openScreenActionPaddingVertical >= 10);

    // 校验 compact=false 时保留桌面端原有样式参数；影响范围：时间线与跳转页桌面端回归测试
    const desktop = getTimelineNoticeMetrics(false);
    assert.equal(desktop.linkButtonMinHeight, undefined);
    assert.equal(desktop.linkButtonPaddingVertical, 4);
    assert.equal(desktop.linkButtonPaddingHorizontal, 8);
    assert.equal(desktop.linkButtonHitSlop, 0);
    assert.equal(desktop.openScreenPadding, 24);
    assert.equal(desktop.openScreenActionMinHeight, undefined);
    assert.equal(desktop.openScreenActionPaddingVertical, 8);
  });

  it("preserves >=44px touch targets via hitSlop on lightweight mobile timeline actions and applies dual-platform previous-reply collapse thresholds", () => {
    // 移动端「从此节点 Fork」本体约 26px + 上下各 9px hitSlop = 44px
    assert.deepEqual(MESSAGE_HANDOFF_ACTION_MOBILE_HIT_SLOP, {
      top: 9,
      bottom: 9,
      left: 10,
      right: 12,
    });
    assert.ok(26 + MESSAGE_HANDOFF_ACTION_MOBILE_HIT_SLOP.top + MESSAGE_HANDOFF_ACTION_MOBILE_HIT_SLOP.bottom >= 44);
    assert.ok(COMPACT_INLINE_HIT_SLOP.top >= 10 && COMPACT_INLINE_HIT_SLOP.bottom >= 10);

    // 上一轮回复折叠阈值：移动端 >220 字或 >5 行；桌面端 >600 字或 >10 行
    assert.equal(shouldCollapsePreviousReplyByDefault("短回复", true), false);
    assert.equal(shouldCollapsePreviousReplyByDefault("a".repeat(221), true), true);
    assert.equal(shouldCollapsePreviousReplyByDefault("1\n2\n3\n4\n5\n6", true), true);
    assert.equal(shouldCollapsePreviousReplyByDefault("a".repeat(221), false), false);
    assert.equal(shouldCollapsePreviousReplyByDefault("1\n2\n3\n4\n5\n6", false), false);
    assert.equal(shouldCollapsePreviousReplyByDefault("a".repeat(601), false), true);
    assert.equal(
      shouldCollapsePreviousReplyByDefault(Array.from({ length: 11 }, (_, i) => `L${i}`).join("\n"), false),
      true,
    );
  });
});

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

/** 扁平化 RN style（对象或数组），方便在单测中断言最终合并样式。 */
function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map((item) => flattenStyle(item)));
  }
  return typeof style === "object" ? { ...(style as Record<string, unknown>) } : {};
}

/**
 * 轻量多组件 Hook 沙箱：按组件树路径隔离 useState / useRef / useEffect 槽位，
 * 支持同步渲染 OptionPicker 与嵌套子组件的 ManualHandoffScreen 并触发交互回调。
 */
function createManualUiSandbox(options?: {
  sessions?: HandoffSessionSummary[];
  triggerResult?: TriggerManualHandoffOutput;
}) {
  const req = createRequire(import.meta.url);
  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const originalLoad = modInternals._load;

  const sessions: HandoffSessionSummary[] = options?.sessions ?? [
    {
      id: "agent-long-title-1",
      title: "[fe] Context Handoff 双端交互改版超长会话标题测试",
      provider: "better-paseo-antigravity",
      model: "gemini-4-neon",
      workspaceId: "ws-1",
      cwd: "/repo/context-handoff",
      role: "main",
      usedTokens: 182_000,
      maxTokens: 300_000,
      updatedAt: "2026-12-20T12:00:00.000Z",
      status: "idle",
      isActive: false,
      tailSeq: 42,
    },
  ];
  const triggerResult: TriggerManualHandoffOutput = options?.triggerResult ?? {
    ok: true,
    sourceAgentId: "agent-long-title-1",
    targetAgentId: "fork-target-1",
    resolvedProviderModel: "codex/gpt-6.3-astra",
    handoffFilePath: "/tmp/handoff/fork-4kb.md",
    fullTranscriptPath: "/tmp/handoff/fork-48kb.md",
    archivedSource: false,
    launchMode: "idle_attached",
  };

  interface InstanceSlot {
    states: unknown[];
    refs: Array<{ current: unknown }>;
    effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  }

  const instances = new Map<string, InstanceSlot>();
  let activeSlot: InstanceSlot | null = null;
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  let pendingEffects: Array<{ slot: InstanceSlot; idx: number; fn: () => (() => void) | void }> = [];

  const openedAgents: string[] = [];
  const copiedTexts: string[] = [];
  const toasts: Array<{ kind: "show" | "error"; message: string }> = [];

  const getSlot = (key: string): InstanceSlot => {
    let slot = instances.get(key);
    if (!slot) {
      slot = { states: [], refs: [], effects: [] };
      instances.set(key, slot);
    }
    return slot;
  };

  const resetAllHooks = () => {
    for (const slot of instances.values()) {
      for (const eff of slot.effects) {
        if (typeof eff.cleanup === "function") eff.cleanup();
      }
    }
    instances.clear();
    pendingEffects = [];
  };

  const reactStub = {
    useState<T>(initial: T | (() => T)) {
      const slot = activeSlot!;
      const idx = stateCursor++;
      if (idx >= slot.states.length) {
        slot.states.push(typeof initial === "function" ? (initial as () => T)() : initial);
      }
      const setState = (next: T | ((prev: T) => T)) => {
        slot.states[idx] = typeof next === "function" ? (next as (prev: T) => T)(slot.states[idx] as T) : next;
      };
      return [slot.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const slot = activeSlot!;
      const idx = refCursor++;
      if (idx >= slot.refs.length) {
        slot.refs.push({ current: initial });
      }
      return slot.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T) {
      return factory();
    },
    useCallback<T>(fn: T) {
      return fn;
    },
    useEffect(fn: () => (() => void) | void, deps?: unknown[]) {
      const slot = activeSlot!;
      const idx = effectCursor++;
      const prev = slot.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        slot.effects[idx] = { deps, cleanup: prev?.cleanup };
        pendingEffects.push({ slot, idx, fn });
      }
    },
  };

  const jsxFactory = (type: unknown, props: Record<string, unknown> | null) => ({
    type,
    props: props ?? {},
  });

  const ModalStub = Object.assign(
    (props: Record<string, unknown>) => (props.open ? { type: "Modal", props } : null),
    { Content: "Modal.Content" },
  );

  modInternals._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === "react") return reactStub;
    if (request === "react/jsx-runtime" || request === "react/jsx-dev-runtime") {
      return { jsx: jsxFactory, jsxs: jsxFactory, jsxDEV: jsxFactory, Fragment: "Fragment" };
    }
    if (request === "react-native") {
      return { View: "View", Text: "Text", Pressable: "Pressable" };
    }
    if (request === "./models") {
      return {
        useModelCatalog: () => ({
          loading: false,
          options: [
            { label: "better-paseo-antigravity/gemini-4-neon", value: "better-paseo-antigravity/gemini-4-neon" },
            { label: "codex/gpt-6.3-astra", value: "codex/gpt-6.3-astra" },
          ],
          thinkingByProviderModel: {},
        }),
      };
    }
    if (request === "@getpaseo/plugin/client") {
      return {
        useRpc: (rpcDef: unknown) => {
          if (rpcDef === listHandoffSessionsRpc) {
            return async () => ({ sessions });
          }
          if (rpcDef === triggerManualHandoffRpc) {
            return async () => triggerResult;
          }
          return async () => ({});
        },
      };
    }
    if (request === "@getpaseo/plugin/client/ui") {
      return {
        FlatList: "FlatList",
        Icon: "Icon",
        Modal: ModalStub,
        ScrollView: "ScrollView",
        SettingsAction: "SettingsAction",
        SettingsCard: "SettingsCard",
        SettingsRow: "SettingsRow",
        SettingsSection: "SettingsSection",
        SettingsSwitch: "SettingsSwitch",
        TextInput: "TextInput",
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

  const pickerAbsPath = path.resolve(import.meta.dirname, "../client/option-picker.tsx");
  const manualAbsPath = path.resolve(import.meta.dirname, "../client/manual-handoff-screen.tsx");
  delete req.cache[pickerAbsPath];
  delete req.cache[manualAbsPath];

  const pickerMod = req(pickerAbsPath) as typeof import("../client/option-picker");
  const manualMod = req(manualAbsPath) as typeof import("../client/manual-handoff-screen");

  const expand = (node: unknown, treePath: string): { texts: string[]; elements: RenderedElement[] } => {
    const texts: string[] = [];
    const elements: RenderedElement[] = [];

    const visit = (cur: unknown, curPath: string) => {
      if (cur === null || cur === undefined || typeof cur === "boolean") return;
      if (typeof cur === "string" || typeof cur === "number") {
        texts.push(String(cur));
        return;
      }
      if (Array.isArray(cur)) {
        cur.forEach((child, index) => visit(child, `${curPath}[${index}]`));
        return;
      }
      if (typeof cur === "object" && "type" in cur && "props" in cur) {
        const el = cur as RenderedElement;
        if (typeof el.type === "function") {
          const fn = el.type as (props: Record<string, unknown>) => unknown;
          const fnPath = `${curPath}/${fn.name || "Anon"}`;
          const prevSlot = activeSlot;
          const prevCursors = [stateCursor, refCursor, effectCursor] as const;
          activeSlot = getSlot(fnPath);
          stateCursor = 0;
          refCursor = 0;
          effectCursor = 0;
          const rendered = fn(el.props);
          activeSlot = prevSlot;
          [stateCursor, refCursor, effectCursor] = prevCursors;
          visit(rendered, fnPath);
          return;
        }
        elements.push(el);
        visit(el.props.children, `${curPath}/${String(el.type)}`);
      }
    };

    visit(node, treePath);
    return { texts, elements };
  };

  const render = <P extends object>(Component: (props: P) => unknown, props: P) => {
    pendingEffects = [];
    const tree = expand({ type: Component, props: props as Record<string, unknown> }, "root");
    const flushed = pendingEffects;
    pendingEffects = [];
    for (const eff of flushed) {
      if (typeof eff.slot.effects[eff.idx]?.cleanup === "function") {
        eff.slot.effects[eff.idx]!.cleanup!();
      }
      eff.slot.effects[eff.idx]!.cleanup = eff.fn();
    }
    return tree;
  };

  const dispose = () => {
    resetAllHooks();
    modInternals._load = originalLoad;
    delete req.cache[pickerAbsPath];
    delete req.cache[manualAbsPath];
  };

  return {
    pickerMod,
    manualMod,
    render,
    resetAllHooks,
    openedAgents,
    copiedTexts,
    toasts,
    dispose,
  };
}

describe("OptionPicker & ManualHandoffScreen dual-platform component rendering", () => {
  it("renders OptionPicker with 380px desktop trigger width and full-width stacked mobile layout by default", () => {
    const sb = createManualUiSandbox();
    try {
      const baseProps = {
        label: "目标模型 (provider/model)",
        hint: "选择模型",
        title: "选择模型",
        value: "better-paseo-antigravity/gemini-4-neon",
        options: [
          { label: "better-paseo-antigravity/gemini-4-neon", value: "better-paseo-antigravity/gemini-4-neon" },
        ],
        onSelect: () => {},
        theme: MOCK_THEME,
      };

      // 桌面端：沿用 SettingsRow 左右排布，triggerMaxWidth 拓宽至 380px
      const desktopTree = sb.render(sb.pickerMod.OptionPicker, { ...baseProps, compact: false });
      assert.equal(desktopTree.elements.some((el) => el.type === "SettingsRow"), true);
      const desktopBtn = desktopTree.elements.find((el) => el.type === "Pressable");
      assert.ok(desktopBtn);
      const desktopStyle = flattenStyle(desktopBtn.props.style);
      assert.equal(desktopStyle.maxWidth, 380);
      assert.equal(desktopStyle.width, undefined);
      assert.equal(desktopStyle.justifyContent, "center");

      // 移动端默认 stackedOnCompact=true：标题在上、全宽触发按钮在下（零 <=185px 截断）
      sb.resetAllHooks();
      const mobileTree = sb.render(sb.pickerMod.OptionPicker, { ...baseProps, compact: true });
      assert.equal(mobileTree.elements.some((el) => el.type === "SettingsRow"), false);
      assert.ok(mobileTree.texts.includes("目标模型 (provider/model)"));
      assert.ok(mobileTree.texts.includes("选择模型"));
      const mobileBtn = mobileTree.elements.find((el) => el.type === "Pressable");
      assert.ok(mobileBtn);
      const mobileStyle = flattenStyle(mobileBtn.props.style);
      assert.equal(mobileStyle.width, "100%");
      assert.equal(mobileStyle.justifyContent, "space-between");
      assert.equal(mobileStyle.minHeight, 44);
      assert.equal(mobileStyle.maxWidth, undefined);
      assert.equal(mobileBtn.props.hitSlop, 6);

      // 显式关闭 stackedOnCompact=false 时回退 SettingsRow 行内排布并保留 185px 与 44px 热区
      sb.resetAllHooks();
      const inlineCompactTree = sb.render(sb.pickerMod.OptionPicker, {
        ...baseProps,
        compact: true,
        stackedOnCompact: false,
      });
      assert.equal(inlineCompactTree.elements.some((el) => el.type === "SettingsRow"), true);
      const inlineStyle = flattenStyle(inlineCompactTree.elements.find((el) => el.type === "Pressable")?.props.style);
      assert.equal(inlineStyle.maxWidth, 185);
      assert.equal(inlineStyle.minHeight, 44);
    } finally {
      sb.dispose();
    }
  });

  it("renders ManualHandoffScreen with 720px desktop maxWidth, 48px mobile CTA, 44px clear-truncate pill & success buttons, and collapsible advanced options", async () => {
    const sb = createManualUiSandbox();
    try {
      const makeScreenProps = (compact: boolean, params: Record<string, string> = {}) =>
        ({
          theme: MOCK_THEME,
          host: { id: "local", label: "Local" },
          layout: { compact, platform: compact ? ("ios" as const) : ("web" as const) },
          params,
          navigation: {
            openAgent: ({ agentId }: { agentId: string }) => {
              sb.openedAgents.push(agentId);
            },
          },
        }) as unknown as import("../client/manual-handoff-screen").ManualHandoffScreenProps;

      // 1) 桌面端：720px 居中容器、380px 选择器、右对齐主按钮、高级选项默认折叠并可展开
      const desktopProps = makeScreenProps(false, { sourceAgentId: "agent-long-title-1" });
      sb.render(sb.manualMod.ManualHandoffScreen, desktopProps);
      await Promise.resolve();
      await Promise.resolve();
      const desktopTree = sb.render(sb.manualMod.ManualHandoffScreen, desktopProps);

      const desktopContainer = desktopTree.elements.find((el) => {
        if (el.type !== "View") return false;
        const st = flattenStyle(el.props.style);
        return st.maxWidth === 720 && st.width === "100%" && st.alignSelf === "center";
      });
      assert.ok(desktopContainer, "Desktop ManualHandoffScreen must apply maxWidth=720 centered container");

      const desktopSubmitBtn = desktopTree.elements.find(
        (el) => el.type === "Pressable" && el.props.accessibilityLabel === "立即 Fork 会话",
      );
      assert.ok(desktopSubmitBtn);
      assert.equal(flattenStyle(desktopSubmitBtn.props.style).alignSelf, "flex-end");

      // 默认折叠「高级选项 ▾」并实时展示单行摘要，次级项隐藏
      assert.ok(desktopTree.texts.includes("高级选项 ▾"));
      assert.ok(desktopTree.texts.includes("精炼 Focused · 默认路由"));
      assert.equal(desktopTree.texts.includes("上下文注入模式"), false);
      assert.equal(
        desktopTree.elements.some((el) => el.type === "SettingsSwitch"),
        false,
      );
      assert.equal(
        desktopTree.elements.some((el) => el.type === "SettingsAction"),
        false,
      );

      // 点击展开高级选项后，3 个次级项全部呈现
      const expandAdvancedBtn = desktopTree.elements.find(
        (el) => el.type === "Pressable" && el.props.accessibilityLabel === "展开高级选项",
      );
      assert.ok(expandAdvancedBtn);
      (expandAdvancedBtn.props.onPress as () => void)();
      const desktopExpanded = sb.render(sb.manualMod.ManualHandoffScreen, desktopProps);
      assert.ok(desktopExpanded.texts.includes("高级选项 ▴"));
      assert.ok(desktopExpanded.texts.includes("上下文注入模式"));
      assert.equal(
        desktopExpanded.elements.some((el) => el.type === "SettingsSwitch"),
        true,
      );
      assert.equal(
        desktopExpanded.elements.some((el) => el.type === "SettingsAction"),
        true,
      );

      // 2) 移动端：双选择器全宽堆叠、清除截断 44px 胶囊+hitSlop、主按钮全宽居中 48px、成功卡 3 按钮均 >=44px+hitSlop
      sb.resetAllHooks();
      const mobileProps = makeScreenProps(true, { sourceAgentId: "agent-long-title-1", upToSeq: "12" });
      sb.render(sb.manualMod.ManualHandoffScreen, mobileProps);
      await Promise.resolve();
      await Promise.resolve();
      const mobileTree = sb.render(sb.manualMod.ManualHandoffScreen, mobileProps);

      const stackedPickers = mobileTree.elements.filter((el) => {
        if (el.type !== "Pressable") return false;
        const label = String(el.props.accessibilityLabel ?? "");
        return label.startsWith("源会话:") || label.startsWith("目标模型 (provider/model):");
      });
      assert.equal(stackedPickers.length, 2);
      for (const pickerBtn of stackedPickers) {
        const st = flattenStyle(pickerBtn.props.style);
        assert.equal(st.width, "100%");
        assert.equal(st.justifyContent, "space-between");
        assert.equal(st.minHeight, 44);
        assert.equal(st.maxWidth, undefined);
      }

      const clearBtn = mobileTree.elements.find(
        (el) => el.type === "Pressable" && el.props.accessibilityLabel === "清除截断",
      );
      assert.ok(clearBtn, "Clear truncate pill button should render when upToSeq is set");
      const clearStyle = flattenStyle(clearBtn.props.style);
      assert.equal(clearStyle.minHeight, 44);
      assert.equal(clearStyle.borderRadius, 999);
      assert.equal(clearBtn.props.hitSlop, 6);

      const mobileSubmitBtn = mobileTree.elements.find(
        (el) => el.type === "Pressable" && el.props.accessibilityLabel === "立即 Fork 会话",
      );
      assert.ok(mobileSubmitBtn);
      const mobileSubmitStyle = flattenStyle(mobileSubmitBtn.props.style);
      assert.equal(mobileSubmitStyle.alignSelf, "stretch");
      assert.equal(mobileSubmitStyle.justifyContent, "center");
      assert.equal(mobileSubmitStyle.minHeight, 48);
      assert.equal(mobileSubmitBtn.props.hitSlop, 6);

      // 触发提交并校验成功态卡片内 3 个操作按钮均满足 >=44px 触控高度与 hitSlop
      await (mobileSubmitBtn.props.onPress as () => Promise<void>)();
      const successTree = sb.render(sb.manualMod.ManualHandoffScreen, mobileProps);
      for (const actionLabel of ["前往 Fork 会话", "复制会话 ID", "复制摘要路径"]) {
        const btn = successTree.elements.find(
          (el) => el.type === "Pressable" && el.props.accessibilityLabel === actionLabel,
        );
        assert.ok(btn, `Success card button "${actionLabel}" must render`);
        assert.equal(flattenStyle(btn.props.style).minHeight, 44);
        assert.equal(btn.props.hitSlop, 6);
      }

      // 3) avoidSourceAgent=true 联动（从额度触顶卡跳转进入）：默认展开高级选项并醒目标示异构路由，切 Full 实时刷新摘要
      sb.resetAllHooks();
      const avoidProps = makeScreenProps(true, {
        sourceAgentId: "agent-long-title-1",
        avoidSourceAgent: "true",
      });
      sb.render(sb.manualMod.ManualHandoffScreen, avoidProps);
      await Promise.resolve();
      await Promise.resolve();
      const avoidTree = sb.render(sb.manualMod.ManualHandoffScreen, avoidProps);
      assert.ok(avoidTree.texts.includes("高级选项 ▴"));
      assert.ok(avoidTree.texts.includes("精炼 Focused · 异构避开当前 Provider"));
      assert.equal(
        avoidTree.elements.some((el) => el.type === "SettingsSwitch" && el.props.value === true),
        true,
      );

      // 切换到 Full 模式并收起高级选项后，摘要实时更新为「完整 Full · 异构避开当前 Provider」且高亮色保留
      const fullModeBtn = avoidTree.elements.find(
        (el) => el.type === "Pressable" && el.props.accessibilityLabel === "Full (完整)",
      );
      assert.ok(fullModeBtn);
      (fullModeBtn.props.onPress as () => void)();
      const collapseAdvancedBtn = avoidTree.elements.find(
        (el) => el.type === "Pressable" && el.props.accessibilityLabel === "收起高级选项",
      );
      assert.ok(collapseAdvancedBtn);
      (collapseAdvancedBtn.props.onPress as () => void)();
      const collapsedAvoidTree = sb.render(sb.manualMod.ManualHandoffScreen, avoidProps);
      assert.ok(collapsedAvoidTree.texts.includes("高级选项 ▾"));
      assert.ok(collapsedAvoidTree.texts.includes("完整 Full · 异构避开当前 Provider"));
      const highlightTextEl = collapsedAvoidTree.elements.find(
        (el) => el.type === "Text" && el.props.children === "完整 Full · 异构避开当前 Provider",
      );
      assert.equal(flattenStyle(highlightTextEl?.props.style).color, MOCK_THEME.colors.statusWarning);
    } finally {
      sb.dispose();
    }
  });

  it("clears same-provider targetProviderModel when enabling avoidSourceAgent or switching source session (P2-2)", async () => {
    const multiSb = createManualUiSandbox({
      sessions: [
        {
          id: "agent-long-title-1",
          title: "[fe] 原会话 A (antigravity)",
          provider: "better-paseo-antigravity",
          model: "gemini-4-neon",
          workspaceId: "ws-1",
          cwd: "/repo/context-handoff",
          role: "main",
          usedTokens: 182_000,
          maxTokens: 300_000,
          updatedAt: "2026-12-20T12:00:00.000Z",
          status: "idle",
          isActive: false,
          tailSeq: 42,
        },
        {
          id: "agent-codex-2",
          title: "[rd] 源会话 B (codex)",
          provider: "codex",
          model: "gpt-6.3-astra",
          workspaceId: "ws-1",
          cwd: "/repo/context-handoff",
          role: "main",
          usedTokens: 90_000,
          maxTokens: 300_000,
          updatedAt: "2026-12-20T12:05:00.000Z",
          status: "idle",
          isActive: false,
          tailSeq: 20,
        },
      ],
    });
    try {
      const syncProps = {
        theme: MOCK_THEME,
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" as const },
        params: { sourceAgentId: "agent-long-title-1" },
      } as unknown as import("../client/manual-handoff-screen").ManualHandoffScreenProps;
      multiSb.render(multiSb.manualMod.ManualHandoffScreen, syncProps);
      await Promise.resolve();
      await Promise.resolve();
      const syncTree = multiSb.render(multiSb.manualMod.ManualHandoffScreen, syncProps);
      // 展开高级选项
      const openAdv = syncTree.elements.find(
        (el) => el.type === "Pressable" && el.props.accessibilityLabel === "展开高级选项",
      );
      assert.ok(openAdv, "openAdv button must exist");
      (openAdv.props.onPress as () => void)();
      // 1) 先选中与源会话 A 同 Provider 的 better-paseo-antigravity/gemini-4-neon
      const openTargetPicker = syncTree.elements.find(
        (el) =>
          el.type === "Pressable" &&
          String(el.props.accessibilityLabel ?? "").startsWith("目标模型 (provider/model):"),
      );
      assert.ok(openTargetPicker, "openTargetPicker button must exist");
      (openTargetPicker.props.onPress as () => void)();
      const pickerOpenTree = multiSb.render(multiSb.manualMod.ManualHandoffScreen, syncProps);
      const targetFlatList = pickerOpenTree.elements.find((el) => el.type === "FlatList");
      assert.ok(targetFlatList, "Opening target model OptionPicker should render FlatList");
      const renderTargetItem = targetFlatList.props.renderItem as (info: {
        item: { label: string; value: string };
      }) => RenderedElement;
      const sameProviderOption = renderTargetItem({
        item: {
          label: "better-paseo-antigravity/gemini-4-neon",
          value: "better-paseo-antigravity/gemini-4-neon",
        },
      });
      (sameProviderOption.props.onPress as () => void)();
      const afterSelectTree = multiSb.render(multiSb.manualMod.ManualHandoffScreen, syncProps);
      assert.ok(
        afterSelectTree.elements.some(
          (el) =>
            el.type === "Pressable" &&
            el.props.accessibilityLabel === "目标模型 (provider/model): better-paseo-antigravity/gemini-4-neon",
        ),
        "Same-provider model should be selected before toggling avoidSourceAgent",
      );
      // 切换 avoidSourceAgent=true -> useEffect 自动清空同 Provider 目标为自动选项
      const avoidSwitch = afterSelectTree.elements.find((el) => el.type === "SettingsSwitch");
      assert.ok(avoidSwitch, "avoidSwitch must render");
      (avoidSwitch.props.onValueChange as (v: boolean) => void)(true);
      multiSb.render(multiSb.manualMod.ManualHandoffScreen, syncProps);
      const clearedTree = multiSb.render(multiSb.manualMod.ManualHandoffScreen, syncProps);
      assert.ok(
        clearedTree.elements.some(
          (el) =>
            el.type === "Pressable" &&
            el.props.accessibilityLabel ===
              "目标模型 (provider/model): 自动 / 沿用源会话（或异构自动选择）",
        ),
        "Toggling avoidSourceAgent=true must clear same-provider targetProviderModel",
      );

      // 2) 在 avoidSourceAgent=true 下选异构 codex/gpt-6.3-astra，随后把源会话切换为 codex 会话 -> 自动清空
      const openTargetPicker2 = clearedTree.elements.find(
        (el) =>
          el.type === "Pressable" &&
          String(el.props.accessibilityLabel ?? "").startsWith("目标模型 (provider/model):"),
      );
      assert.ok(openTargetPicker2, "openTargetPicker2 must exist");
      (openTargetPicker2.props.onPress as () => void)();
      const pickerOpen2 = multiSb.render(multiSb.manualMod.ManualHandoffScreen, syncProps);
      const targetList2 = pickerOpen2.elements.find((el) => el.type === "FlatList");
      assert.ok(targetList2, "targetList2 must render");
      const codexOption = (
        targetList2.props.renderItem as (info: { item: { label: string; value: string } }) => RenderedElement
      )({
        item: { label: "codex/gpt-6.3-astra", value: "codex/gpt-6.3-astra" },
      });
      (codexOption.props.onPress as () => void)();
      const codexSelectedTree = multiSb.render(multiSb.manualMod.ManualHandoffScreen, syncProps);
      assert.ok(
        codexSelectedTree.elements.some(
          (el) =>
            el.type === "Pressable" &&
            el.props.accessibilityLabel === "目标模型 (provider/model): codex/gpt-6.3-astra",
        ),
        "Heterogeneous codex target should stay selected",
      );

      // 切换源会话为 agent-codex-2 (provider: codex) -> 目标模型与新源会话同 provider，自动清空回自动
      const openSourcePicker = codexSelectedTree.elements.find(
        (el) =>
          el.type === "Pressable" &&
          String(el.props.accessibilityLabel ?? "").startsWith("源会话:"),
      );
      assert.ok(openSourcePicker, "openSourcePicker must exist");
      (openSourcePicker.props.onPress as () => void)();
      const sourceOpenTree = multiSb.render(multiSb.manualMod.ManualHandoffScreen, syncProps);
      const sourceList = sourceOpenTree.elements.find((el) => el.type === "FlatList");
      assert.ok(sourceList, "sourceList must render");
      const codexSourceOption = (
        sourceList.props.renderItem as (info: { item: { label: string; value: string } }) => RenderedElement
      )({
        item: { label: "[rd] 源会话 B (codex)", value: "agent-codex-2" },
      });
      (codexSourceOption.props.onPress as () => void)();
      multiSb.render(multiSb.manualMod.ManualHandoffScreen, syncProps);
      const clearedOnSourceSwitch = multiSb.render(multiSb.manualMod.ManualHandoffScreen, syncProps);
      assert.ok(
        clearedOnSourceSwitch.elements.some(
          (el) =>
            el.type === "Pressable" &&
            el.props.accessibilityLabel ===
              "目标模型 (provider/model): 自动 / 沿用源会话（或异构自动选择）",
        ),
        "Switching source session to same provider under avoidSourceAgent=true must clear targetProviderModel",
      );
    } finally {
      multiSb.dispose();
    }
  });

  it("guards loadSessionList against state updates after unmount (P2-3)", async () => {
    let resolveSessions!: (value: { sessions: HandoffSessionSummary[] }) => void;
    const req = createRequire(import.meta.url);
    const modInternals = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const originalLoad = modInternals._load;
    let unmounted = false;
    let setStateAfterUnmount = 0;

    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
    let stateCursor = 0;
    let refCursor = 0;
    let effectCursor = 0;
    let pendingEffects: Array<{ idx: number; fn: () => (() => void) | void }> = [];

    const reactStub = {
      useState<T>(initial: T | (() => T)) {
        const idx = stateCursor++;
        if (idx >= states.length) {
          states.push(typeof initial === "function" ? (initial as () => T)() : initial);
        }
        return [
          states[idx] as T,
          (next: T | ((prev: T) => T)) => {
            if (unmounted) setStateAfterUnmount += 1;
            states[idx] = typeof next === "function" ? (next as (prev: T) => T)(states[idx] as T) : next;
          },
        ] as const;
      },
      useRef<T>(initial: T) {
        const idx = refCursor++;
        if (idx >= refs.length) refs.push({ current: initial });
        return refs[idx] as { current: T };
      },
      useMemo<T>(factory: () => T) {
        return factory();
      },
      useCallback<T extends (...args: never[]) => unknown>(fn: T) {
        return fn;
      },
      useEffect(fn: () => (() => void) | void, deps?: unknown[]) {
        const idx = effectCursor++;
        const prev = effects[idx];
        const changed =
          !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
        if (changed) {
          effects[idx] = { deps, cleanup: prev?.cleanup };
          pendingEffects.push({ idx, fn });
        }
      },
    };
    const jsxFactory = (type: unknown, props: Record<string, unknown> | null) => ({ type, props: props ?? {} });
    modInternals._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
      if (request === "react") return reactStub;
      if (request === "react/jsx-runtime" || request === "react/jsx-dev-runtime") {
        return { jsx: jsxFactory, jsxs: jsxFactory, jsxDEV: jsxFactory, Fragment: "Fragment" };
      }
      if (request === "react-native") return { View: "View", Text: "Text", Pressable: "Pressable" };
      if (request === "./models") {
        return { useModelCatalog: () => ({ loading: false, options: [], thinkingByProviderModel: {} }) };
      }
      if (request === "@getpaseo/plugin/client") {
        return {
          useRpc: (rpcDef: unknown) => {
            if (rpcDef === listHandoffSessionsRpc) {
              return () =>
                new Promise<{ sessions: HandoffSessionSummary[] }>((resolve) => {
                  resolveSessions = resolve;
                });
            }
            return async () => ({});
          },
        };
      }
      if (request === "@getpaseo/plugin/client/ui") {
        return {
          FlatList: "FlatList",
          Icon: "Icon",
          Modal: Object.assign(() => null, { Content: "Modal.Content" }),
          ScrollView: "ScrollView",
          SettingsAction: "SettingsAction",
          SettingsCard: "SettingsCard",
          SettingsRow: "SettingsRow",
          SettingsSection: "SettingsSection",
          SettingsSwitch: "SettingsSwitch",
          TextInput: "TextInput",
          copyText: async () => undefined,
          useToast: () => ({ show: () => undefined, error: () => undefined }),
        };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    const manualAbsPath = path.resolve(import.meta.dirname, "../client/manual-handoff-screen.tsx");
    delete req.cache[manualAbsPath];
    try {
      const manualMod = req(manualAbsPath) as typeof import("../client/manual-handoff-screen");
      manualMod.ManualHandoffScreen({
        theme: MOCK_THEME,
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
        params: {},
      } as unknown as import("../client/manual-handoff-screen").ManualHandoffScreenProps);
      for (const eff of pendingEffects) {
        effects[eff.idx]!.cleanup = eff.fn();
      }
      // 模拟组件在 RPC 返回前卸载
      unmounted = true;
      for (const slot of effects) {
        if (typeof slot.cleanup === "function") slot.cleanup();
      }
      resolveSessions({ sessions: [] });
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(setStateAfterUnmount, 0, "loadSessionList must not call setState after unmount");
    } finally {
      modInternals._load = originalLoad;
      delete req.cache[manualAbsPath];
    }
  });
});
