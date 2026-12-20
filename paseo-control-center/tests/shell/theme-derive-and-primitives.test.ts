import assert from "node:assert/strict"; // 使用严格断言校验 T01 视觉派生引擎、Web 样式注入与安全还焦契约
import fs from "node:fs"; // 读取源码校验壳层关键 testID 与透传契约
import { registerHooks } from "node:module"; // 为 Node 单测提供可控 react-native Platform 替身
import path from "node:path"; // 构造工作区内稳定文件路径
import test from "node:test"; // 使用 Node 内置测试运行器
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题色板类型
import {
  derivePccTheme,
  getProtocolAccent,
  getRelativeLuminance,
  getToneTint,
  parseColorToRgb,
  withAlpha,
} from "../../client/shell/theme-derive"; // 引入纯函数视觉派生引擎
import {
  PCC_WEB_STYLE_ID,
  buildPccWebCss,
  mountPccWebStyles,
  type PccWebDocumentLike,
  type PccWebStyleElement,
} from "../../client/shell/web-styles"; // 引入三门禁 Web 样式注入控制器

// 改动原因：T01 新增单元测试，覆盖 theme-derive 亮/暗识别与格式降级、getProtocolAccent、web-styles 零副作用与 WeakMap 引用计数清理、client/web.ts 安全还焦与壳层 testID 契约

const LIGHT_THEME: PluginTheme = {
  colors: {
    surface0: "#FBFBF9",
    surface1: "#FFFFFF",
    surface2: "#F3F3EF",
    border: "#D8DBD4",
    foreground: "#181A17",
    foregroundMuted: "#6F736B",
    accent: "#2A7B4F",
    accentForeground: "#FFFFFF",
    statusSuccess: "#2A8554",
    statusWarning: "#C47D10",
    statusDanger: "#CD3A3A",
  },
};

const DARK_THEME: PluginTheme = {
  colors: {
    surface0: "#141514",
    surface1: "#1C1D1B",
    surface2: "#242623",
    border: "#343733",
    foreground: "#ECEEE9",
    foregroundMuted: "#8F948B",
    accent: "#369360",
    accentForeground: "#FFFFFF",
    statusSuccess: "#4EC481",
    statusWarning: "#EAB308",
    statusDanger: "#EF4444",
  },
};

function createFakeWebDocument(): {
  doc: PccWebDocumentLike;
  styles: Map<string, PccWebStyleElement>;
  createCount: () => number;
  removeCount: () => number;
} {
  const styles = new Map<string, PccWebStyleElement>();
  let created = 0;
  let removed = 0;

  class FakeStyle implements PccWebStyleElement {
    id = "";
    textContent = "";
    remove(): void {
      if (styles.delete(this.id)) {
        removed += 1;
      }
    }
  }

  const doc: PccWebDocumentLike = {
    head: {
      appendChild(style) {
        styles.set(style.id, style);
      },
    },
    getElementById(id) {
      return styles.get(id) ?? null;
    },
    createElement() {
      created += 1;
      return new FakeStyle();
    },
  };

  return {
    doc,
    styles,
    createCount: () => created,
    removeCount: () => removed,
  };
}

test("T01/1 · parseColorToRgb 与 derivePccTheme 亮/暗识别、多格式解析与非法格式安全降级", () => {
  // 校验 #rgb / #rrggbb / #rrggbbaa / rgb() / rgba() / 现代空格写法
  assert.deepEqual(parseColorToRgb("#fff"), { r: 255, g: 255, b: 255 });
  assert.deepEqual(parseColorToRgb("#000"), { r: 0, g: 0, b: 0 });
  assert.deepEqual(parseColorToRgb("#2A7B4F"), { r: 42, g: 123, b: 79 });
  assert.deepEqual(parseColorToRgb("#2a7b4fcc"), { r: 42, g: 123, b: 79 });
  assert.deepEqual(parseColorToRgb("rgb(24, 26, 23)"), { r: 24, g: 26, b: 23 });
  assert.deepEqual(parseColorToRgb("rgba(205, 58, 58, 0.5)"), { r: 205, g: 58, b: 58 });
  assert.deepEqual(parseColorToRgb("rgb(20 21 20 / 0.9)"), { r: 20, g: 21, b: 20 });

  // 非法格式必须返回 null 且不抛错
  assert.equal(parseColorToRgb("var(--surface0)"), null);
  assert.equal(parseColorToRgb("#12345"), null);
  assert.equal(parseColorToRgb("not-a-color"), null);
  assert.equal(parseColorToRgb(""), null);
  assert.equal(withAlpha("invalid", 0.1, "#fallback"), "#fallback");

  // WCAG 亮度与亮/暗自动判定
  assert.ok(getRelativeLuminance({ r: 255, g: 255, b: 255 }) > 0.99);
  assert.ok(getRelativeLuminance({ r: 0, g: 0, b: 0 }) < 0.01);

  const light = derivePccTheme(LIGHT_THEME);
  assert.equal(light.isDark, false);
  assert.equal(light.surfaceCard, LIGHT_THEME.colors.surface1);
  assert.match(light.borderSubtle, /^rgba\(24, 26, 23, 0\.08\)$/);
  assert.match(light.tintSuccess, /^rgba\(42, 133, 84, 0\.1\)$/);
  assert.match(light.diffAddBg, /^rgba\(42, 133, 84, 0\.1\)$/);
  assert.match(light.diffRemoveBg, /^rgba\(205, 58, 58, 0\.1\)$/);
  assert.match(light.diffHunkBg, /^rgba\(42, 123, 79, 0\.08\)$/);

  const dark = derivePccTheme(DARK_THEME);
  assert.equal(dark.isDark, true);
  assert.equal(dark.surfaceCard, DARK_THEME.colors.surface1);
  assert.match(dark.borderSubtle, /^rgba\(236, 238, 233, 0\.09\)$/);
  assert.match(dark.tintDanger, /^rgba\(239, 68, 68, 0\.16\)$/);
  assert.equal(getToneTint(dark, "warning").bg, dark.tintWarning);
  assert.equal(getToneTint(dark, "muted").fg, DARK_THEME.colors.foregroundMuted);

  // 混合格式（rgb/rgba/#rgb/#rrggbbaa）及非法色值安全降级
  const mixedInvalidTheme: PluginTheme = {
    colors: {
      surface0: "var(--broken-bg)",
      surface1: "#222",
      surface2: "rgb(36, 38, 35)",
      border: "rgba(255, 255, 255, 0.2)",
      foreground: "#f0f0f0ff",
      foregroundMuted: "invalid-muted",
      accent: "#369360aa",
      accentForeground: "#fff",
      statusSuccess: "not-a-color",
      statusWarning: "rgb(234, 179, 8)",
      statusDanger: "rgba(239, 68, 68, 0.9)",
    },
  };
  const degraded = derivePccTheme(mixedInvalidTheme);
  // surface0 不可解析时根据亮色 foreground 回退推断为暗色主题
  assert.equal(degraded.isDark, true);
  // 不可解析的语义色安全回退到 surface2
  assert.equal(degraded.tintSuccess, mixedInvalidTheme.colors.surface2);
  assert.equal(degraded.tintMuted, mixedInvalidTheme.colors.surface2);
  assert.match(degraded.tintAccent, /^rgba\(54, 147, 96, 0\.16\)$/);
});

test("T01/2 · getProtocolAccent 为常见协议提供亮/暗自适应色条与未知协议回退", () => {
  const light = derivePccTheme(LIGHT_THEME);
  const dark = derivePccTheme(DARK_THEME);

  const protocols = ["openai_chat", "openai_responses", "anthropic_messages", "gemini_native"] as const;
  const lightBars = new Set<string>();
  const darkBars = new Set<string>();

  for (const proto of protocols) {
    const l = getProtocolAccent(light, proto);
    const d = getProtocolAccent(dark, proto);
    assert.equal(l.key, proto);
    assert.equal(d.key, proto);
    assert.notEqual(l.bar, d.bar, `${proto} 亮/暗主题色条应各自适配`);
    assert.notEqual(l.fg, d.fg, `${proto} 亮/暗主题前景文字应各自适配`);
    lightBars.add(l.bar);
    darkBars.add(d.bar);
  }
  assert.equal(lightBars.size, 4);
  assert.equal(darkBars.size, 4);

  // 别名归一化与未知协议安全回退
  assert.equal(getProtocolAccent(light, "claude").key, "anthropic_messages");
  assert.equal(getProtocolAccent(dark, "openai-responses").key, "openai_responses");
  const fallback = getProtocolAccent(dark, "custom_vendor_v1");
  assert.equal(fallback.key, "default");
  assert.equal(fallback.label, "custom_vendor_v1");
  assert.equal(fallback.bar, DARK_THEME.colors.accent);
  assert.equal(fallback.bg, dark.tintAccent);
});

test("T01/3 · mountPccWebStyles 非 Web 零副作用 + Web 挂载与多实例 WeakMap 引用计数卸载清理", () => {
  const fixture = createFakeWebDocument();

  // 1) 非 Web 平台或缺少 layout/window/document 时严格零副作用
  const noopIos = mountPccWebStyles(LIGHT_THEME, { compact: false, platform: "ios" }, { doc: fixture.doc, win: {} });
  const noopAndroid = mountPccWebStyles(LIGHT_THEME, { compact: true, platform: "android" }, { doc: fixture.doc, win: {} });
  const noopMissingLayout = mountPccWebStyles(LIGHT_THEME, undefined, { doc: fixture.doc, win: {} });
  const noopNoWindow = mountPccWebStyles(LIGHT_THEME, { compact: false, platform: "web" }, { doc: fixture.doc });
  assert.equal(fixture.styles.size, 0);
  assert.equal(fixture.createCount(), 0);
  noopIos();
  noopAndroid();
  noopMissingLayout();
  noopNoWindow();

  // 2) Web 作用域 CSS 包含 transition / hover / focus-visible / scrollbar 且限定在 pcc 容器内
  const lightCss = buildPccWebCss(LIGHT_THEME);
  assert.ok(lightCss.includes('[data-testid="pcc-control-center-screen"]'));
  assert.ok(lightCss.includes('[data-testid^="pcc-"]'));
  assert.ok(lightCss.includes("transition:"));
  assert.ok(lightCss.includes(":hover"));
  assert.ok(lightCss.includes(":focus-visible"));
  assert.ok(lightCss.includes("::-webkit-scrollbar"));

  // 3) 多实例挂载共享唯一 <style>，依次卸载按存活实例回滚并由最后一个实例彻底移除
  const release1 = mountPccWebStyles(LIGHT_THEME, { compact: false, platform: "web" }, { doc: fixture.doc, win: {} });
  assert.equal(fixture.styles.size, 1);
  assert.equal(fixture.createCount(), 1);
  const styleEl = fixture.styles.get(PCC_WEB_STYLE_ID);
  assert.ok(styleEl);
  assert.equal(styleEl.textContent, lightCss);

  const release2 = mountPccWebStyles(DARK_THEME, { compact: false, platform: "web" }, { doc: fixture.doc, win: {} });
  assert.equal(fixture.styles.size, 1);
  assert.equal(fixture.createCount(), 1); // 幂等复用，不重复创建节点
  assert.equal(styleEl.textContent, buildPccWebCss(DARK_THEME));

  // 先卸载第 2 个实例：节点保留，且自动恢复存活的第 1 个实例 CSS
  release2();
  release2(); // 重复清理必须幂等
  assert.equal(fixture.styles.size, 1);
  assert.equal(fixture.removeCount(), 0);
  assert.equal(styleEl.textContent, lightCss);

  // 卸载最后一个实例：彻底移除 <style>，零热重载泄漏
  release1();
  release1();
  assert.equal(fixture.styles.size, 0);
  assert.equal(fixture.removeCount(), 1);
});

test("T01/4 · client/web.ts 安全还焦、零参兼容与非 Web 零报错", async (t) => {
  // 通过 globalThis 可控标志动态切换 stub 的 Platform.OS
  const platformKey = "__PCC_T01_TEST_PLATFORM_OS__";
  const g = globalThis as Record<string, unknown>;
  g[platformKey] = "web";

  const stubCode = `export const Platform = { get OS() { return globalThis.${platformKey}; } };`;
  const stubUrl = `data:text/javascript;base64,${Buffer.from(stubCode, "utf8").toString("base64")}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react-native" && context.parentURL?.endsWith("/client/web.ts")) {
        return { url: stubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  const prevDocument = g.document;
  const prevRaf = g.requestAnimationFrame;

  t.after(() => {
    hooks.deregister();
    delete g[platformKey];
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
    if (prevRaf === undefined) delete g.requestAnimationFrame;
    else g.requestAnimationFrame = prevRaf;
  });

  const { focusQuickImportTriggerOnWeb, scheduleFocusQuickImportTriggerOnWeb } = await import("../../client/web");

  let focusCalls: Array<{ selector: string; options: unknown }> = [];
  g.document = {
    querySelector(selector: string) {
      if (selector !== '[data-testid="pcc-quick-import-btn"]') return null;
      return {
        focus(options?: { preventScroll?: boolean }) {
          focusCalls.push({ selector, options });
        },
      };
    },
  };

  // 1) Web 零参兼容调用与显式 web layout 调用均正确还焦
  focusQuickImportTriggerOnWeb();
  focusQuickImportTriggerOnWeb({ compact: false, platform: "web" });
  assert.equal(focusCalls.length, 2);
  assert.equal(focusCalls[0]?.selector, '[data-testid="pcc-quick-import-btn"]');
  assert.deepEqual(focusCalls[0]?.options, { preventScroll: true });

  // 2) 非 Web layout 门控拦阻（即便 Platform.OS === "web"）
  focusCalls = [];
  focusQuickImportTriggerOnWeb({ compact: true, platform: "ios" });
  scheduleFocusQuickImportTriggerOnWeb({ compact: true, platform: "android" });
  assert.equal(focusCalls.length, 0);

  // 3) 非 Web Platform.OS 零报错、零 DOM 触达
  g[platformKey] = "ios";
  focusQuickImportTriggerOnWeb();
  scheduleFocusQuickImportTriggerOnWeb();
  assert.equal(focusCalls.length, 0);

  // 4) Web 下优先使用 requestAnimationFrame，缺失时安全回退 setTimeout(..., 0)
  g[platformKey] = "web";
  const rafQueue: Array<() => void> = [];
  g.requestAnimationFrame = (cb: () => void) => {
    rafQueue.push(cb);
    return 1;
  };
  scheduleFocusQuickImportTriggerOnWeb();
  assert.equal(focusCalls.length, 0);
  assert.equal(rafQueue.length, 1);
  rafQueue[0]!();
  assert.equal(focusCalls.length, 1);

  delete g.requestAnimationFrame;
  scheduleFocusQuickImportTriggerOnWeb({ compact: false, platform: "web" });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(focusCalls.length, 2);

  // 5) 缺少 document 时零报错
  delete g.document;
  assert.doesNotThrow(() => focusQuickImportTriggerOnWeb());
  assert.doesNotThrow(() => scheduleFocusQuickImportTriggerOnWeb());
});

test("QA-R1/1 · focusQuickImportDialogOnWeb 窄屏底抽屉移焦、role=dialog 兜底补齐与异步挂载取消守卫", async (t) => {
  const platformKey = "__PCC_QAR1_TEST_PLATFORM_OS__";
  const g = globalThis as Record<string, unknown>;
  g[platformKey] = "web";

  const stubCode = `export const Platform = { get OS() { return globalThis.${platformKey}; } };`;
  const stubUrl = `data:text/javascript;base64,${Buffer.from(stubCode, "utf8").toString("base64")}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react-native" && context.parentURL?.includes("/client/web.ts")) {
        return { url: stubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  const prevDocument = g.document;
  const prevRaf = g.requestAnimationFrame;
  const prevCaf = g.cancelAnimationFrame;

  t.after(() => {
    hooks.deregister();
    delete g[platformKey];
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
    if (prevRaf === undefined) delete g.requestAnimationFrame;
    else g.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete g.cancelAnimationFrame;
    else g.cancelAnimationFrame = prevCaf;
  });

  const { focusQuickImportDialogOnWeb, scheduleFocusQuickImportDialogOnWeb } = await import(
    `../../client/web?qar1=${Date.now()}`
  );

  // 1) 窄屏底抽屉无 dialog 祖先且焦点仍停留在触发按钮 -> 补齐 role="dialog"/aria-modal/tabindex="-1" 并聚焦首个可聚焦控件
  const modalAttrs = new Map<string, string>();
  let modalFocusedCount = 0;
  let searchInputFocusedCount = 0;
  const triggerBtn = { id: "pcc-quick-import-btn" };
  const searchInput = {
    focus(options?: { preventScroll?: boolean }) {
      assert.deepEqual(options, { preventScroll: true });
      searchInputFocusedCount += 1;
      fakeDoc.activeElement = searchInput;
    },
  };
  let hasOuterDialog = false;
  let hasFocusableChild = true;
  let modalMounted = true;

  const modalNode = {
    closest(selector: string) {
      if (!selector.includes("dialog")) return null;
      if (hasOuterDialog || modalAttrs.get("role") === "dialog") return modalNode;
      return null;
    },
    getAttribute(name: string) {
      return modalAttrs.get(name) ?? null;
    },
    setAttribute(name: string, value: string) {
      modalAttrs.set(name, value);
    },
    contains(other: unknown) {
      return other === modalNode || other === searchInput;
    },
    querySelector() {
      return hasFocusableChild ? searchInput : null;
    },
    focus(options?: { preventScroll?: boolean }) {
      assert.deepEqual(options, { preventScroll: true });
      modalFocusedCount += 1;
      fakeDoc.activeElement = modalNode;
    },
  };

  const fakeDoc: {
    activeElement: unknown;
    querySelector: (selector: string) => unknown;
  } = {
    activeElement: triggerBtn,
    querySelector(selector: string) {
      if (selector === '[data-testid="pcc-quick-import-modal"]' && modalMounted) {
        return modalNode;
      }
      return null;
    },
  };
  g.document = fakeDoc;

  assert.equal(focusQuickImportDialogOnWeb({ compact: true, platform: "web" }), true);
  assert.equal(modalAttrs.get("role"), "dialog");
  assert.equal(modalAttrs.get("aria-modal"), "true");
  assert.equal(modalAttrs.get("tabindex"), "-1");
  assert.equal(searchInputFocusedCount, 1);
  assert.equal(fakeDoc.activeElement, searchInput);

  // 2) 焦点已在弹窗内时不重复抢焦
  assert.equal(focusQuickImportDialogOnWeb({ compact: true, platform: "web" }), true);
  assert.equal(searchInputFocusedCount, 1);

  // 3) 弹窗内无可聚焦子控件时安全回退聚焦容器自身；已有外层 dialog 祖先时不重复覆写 role
  modalAttrs.clear();
  hasOuterDialog = true;
  hasFocusableChild = false;
  fakeDoc.activeElement = triggerBtn;
  assert.equal(focusQuickImportDialogOnWeb({ compact: false, platform: "web" }), true);
  assert.equal(modalAttrs.has("role"), false);
  assert.equal(modalAttrs.get("tabindex"), "-1");
  assert.equal(modalFocusedCount, 1);
  assert.equal(fakeDoc.activeElement, modalNode);

  // 4) scheduleFocusQuickImportDialogOnWeb 支持等待异步挂载并在取消后立刻停跑
  hasOuterDialog = false;
  hasFocusableChild = true;
  modalMounted = false;
  fakeDoc.activeElement = triggerBtn;
  const rafCallbacks = new Map<number, () => void>();
  let nextRafId = 1;
  g.requestAnimationFrame = (cb: () => void) => {
    const id = nextRafId++;
    rafCallbacks.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id: number) => {
    rafCallbacks.delete(id);
  };

  const cancel = scheduleFocusQuickImportDialogOnWeb({ compact: true, platform: "web" });
  assert.equal(rafCallbacks.size, 1);
  const firstFrame = [...rafCallbacks.entries()][0]!;
  rafCallbacks.delete(firstFrame[0]);
  firstFrame[1](); // 尚未挂载 -> 续约下一帧
  assert.equal(rafCallbacks.size, 1);
  modalMounted = true;
  const secondFrame = [...rafCallbacks.entries()][0]!;
  rafCallbacks.delete(secondFrame[0]);
  secondFrame[1](); // 挂载完成 -> 移焦成功并停止重试
  assert.equal(rafCallbacks.size, 0);
  assert.equal(searchInputFocusedCount, 2);
  cancel();

  // 5) 非 Web layout 严格空操作
  fakeDoc.activeElement = triggerBtn;
  assert.equal(focusQuickImportDialogOnWeb({ compact: true, platform: "ios" }), false);
  assert.equal(fakeDoc.activeElement, triggerBtn);
});

test("CR-R1/3 · focusQuickImportTriggerOnWeb 弹窗重挂载时跳过还焦且 scheduleFocusQuickImportTriggerOnWeb 返回有效取消句柄", async (t) => {
  const platformKey = "__PCC_CRR1_TRIGGER_PLATFORM_OS__";
  const g = globalThis as Record<string, unknown>;
  g[platformKey] = "web";

  const stubCode = `export const Platform = { get OS() { return globalThis.${platformKey}; } };`;
  const stubUrl = `data:text/javascript;base64,${Buffer.from(stubCode, "utf8").toString("base64")}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react-native" && context.parentURL?.includes("/client/web.ts")) {
        return { url: stubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  const prevDocument = g.document;
  const prevRaf = g.requestAnimationFrame;
  const prevCaf = g.cancelAnimationFrame;

  t.after(() => {
    hooks.deregister();
    delete g[platformKey];
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
    if (prevRaf === undefined) delete g.requestAnimationFrame;
    else g.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete g.cancelAnimationFrame;
    else g.cancelAnimationFrame = prevCaf;
  });

  const { focusQuickImportTriggerOnWeb, scheduleFocusQuickImportTriggerOnWeb } = await import(
    `../../client/web?crr1=${Date.now()}`
  );

  let modalMounted = true;
  let triggerFocusCount = 0;
  g.document = {
    querySelector(selector: string) {
      if (selector === '[data-testid="pcc-quick-import-modal"]') {
        return modalMounted ? { id: "modal" } : null;
      }
      if (selector === '[data-testid="pcc-quick-import-btn"]') {
        return {
          focus(options?: { preventScroll?: boolean }) {
            assert.deepEqual(options, { preventScroll: true });
            triggerFocusCount += 1;
          },
        };
      }
      return null;
    },
  };

  // 1) 弹窗已重新挂载在 DOM 中时，focusQuickImportTriggerOnWeb 跳过还焦
  focusQuickImportTriggerOnWeb();
  focusQuickImportTriggerOnWeb({ compact: false, platform: "web" });
  assert.equal(triggerFocusCount, 0);

  // 2) 弹窗未挂载时正常归还焦点
  modalMounted = false;
  focusQuickImportTriggerOnWeb();
  assert.equal(triggerFocusCount, 1);

  // 3) scheduleFocusQuickImportTriggerOnWeb 在 rAF 下返回取消函数，取消后不调用且清理 rAF ID
  const rafQueue = new Map<number, () => void>();
  const cancelledIds: number[] = [];
  let nextId = 10;
  g.requestAnimationFrame = (cb: () => void) => {
    const id = nextId++;
    rafQueue.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id: number) => {
    cancelledIds.push(id);
    rafQueue.delete(id);
  };

  const cancel1 = scheduleFocusQuickImportTriggerOnWeb();
  assert.equal(typeof cancel1, "function");
  assert.equal(rafQueue.size, 1);
  const queuedCb = [...rafQueue.values()][0]!;
  cancel1();
  cancel1(); // 重复取消幂等
  assert.deepEqual(cancelledIds, [10]);
  assert.equal(rafQueue.size, 0);
  queuedCb(); // 即便宿主忽略 cancelAnimationFrame 仍触发回调，内部 cancelled 守卫也阻止还焦
  assert.equal(triggerFocusCount, 1);

  // 4) 未取消但弹窗在下一帧前重新打开（DOM 重挂载）：触发 rAF 时同样跳过还焦
  const cancel2 = scheduleFocusQuickImportTriggerOnWeb({ compact: true, platform: "web" });
  assert.equal(rafQueue.size, 1);
  modalMounted = true;
  const secondCb = [...rafQueue.values()][0]!;
  rafQueue.clear();
  secondCb();
  assert.equal(triggerFocusCount, 1);
  cancel2();

  // 5) setTimeout 降级路径下取消函数同样有效阻止延迟还焦
  delete g.requestAnimationFrame;
  delete g.cancelAnimationFrame;
  modalMounted = false;
  const cancelTimer = scheduleFocusQuickImportTriggerOnWeb({ compact: false, platform: "web" });
  assert.equal(typeof cancelTimer, "function");
  cancelTimer();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(triggerFocusCount, 1);

  // 6) 非 Web layout 也返回安全可调用的空取消函数
  const noopCancel = scheduleFocusQuickImportTriggerOnWeb({ compact: true, platform: "ios" });
  assert.equal(typeof noopCancel, "function");
  assert.doesNotThrow(() => noopCancel());
});

test("QA-R2/1 · scheduleFocusQuickImportTriggerOnWeb 窄屏底抽屉延迟卸载、inert 首帧重试与中途取消最新 rAF", async (t) => {
  const platformKey = "__PCC_QAR2_TRIGGER_PLATFORM_OS__";
  const g = globalThis as Record<string, unknown>;
  g[platformKey] = "web";

  const stubCode = `export const Platform = { get OS() { return globalThis.${platformKey}; } };`;
  const stubUrl = `data:text/javascript;base64,${Buffer.from(stubCode, "utf8").toString("base64")}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react-native" && context.parentURL?.includes("/client/web.ts")) {
        return { url: stubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  const prevDocument = g.document;
  const prevRaf = g.requestAnimationFrame;
  const prevCaf = g.cancelAnimationFrame;

  t.after(() => {
    hooks.deregister();
    delete g[platformKey];
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
    if (prevRaf === undefined) delete g.requestAnimationFrame;
    else g.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete g.cancelAnimationFrame;
    else g.cancelAnimationFrame = prevCaf;
  });

  const { focusQuickImportTriggerOnWeb, scheduleFocusQuickImportTriggerOnWeb } = await import(
    `../../client/web?qar2=${Date.now()}`
  );

  const bodyNode = { id: "body" };
  let modalMounted = true;
  let triggerInert = false;
  let triggerFocusCount = 0;

  const triggerNode = {
    id: "pcc-quick-import-btn",
    focus(options?: { preventScroll?: boolean }) {
      assert.deepEqual(options, { preventScroll: true });
      triggerFocusCount += 1;
      if (!triggerInert) {
        fakeDoc.activeElement = triggerNode;
      }
    },
  };

  const fakeDoc: {
    activeElement: unknown;
    querySelector: (selector: string) => unknown;
  } = {
    activeElement: bodyNode,
    querySelector(selector: string) {
      if (selector === '[data-testid="pcc-quick-import-modal"]') {
        return modalMounted ? { id: "modal" } : null;
      }
      if (selector === '[data-testid="pcc-quick-import-btn"]') {
        return triggerNode;
      }
      return null;
    },
  };
  g.document = fakeDoc;

  const rafQueue = new Map<number, () => void>();
  const cancelledIds: number[] = [];
  let nextId = 100;
  g.requestAnimationFrame = (cb: () => void) => {
    const id = nextId++;
    rafQueue.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id: number) => {
    cancelledIds.push(id);
    rafQueue.delete(id);
  };

  const flushNextFrame = () => {
    assert.equal(rafQueue.size, 1, "每次重试仅应挂起唯一一个 rAF 句柄");
    const [id, cb] = [...rafQueue.entries()][0]!;
    rafQueue.delete(id);
    cb();
    return id;
  };

  // 1) 窄屏底抽屉延迟 25 帧卸载：期间不调用 focus，卸载当帧立即还焦成功并停止调度
  assert.equal(focusQuickImportTriggerOnWeb({ compact: true, platform: "web" }), false);
  const cancelDelayedUnmount = scheduleFocusQuickImportTriggerOnWeb({ compact: true, platform: "web" });
  for (let frame = 0; frame < 25; frame += 1) {
    flushNextFrame();
    assert.equal(triggerFocusCount, 0, `第 ${frame + 1} 帧弹窗仍在 DOM 中，不应提前调用 focus`);
    assert.equal(rafQueue.size, 1, `第 ${frame + 1} 帧未卸载时应继续排队下一帧`);
  }
  modalMounted = false;
  flushNextFrame();
  assert.equal(triggerFocusCount, 1);
  assert.equal(fakeDoc.activeElement, triggerNode);
  assert.equal(rafQueue.size, 0);
  cancelDelayedUnmount();

  // 2) 卸载首帧仍短暂处于 inert（focus() 被吞导致 activeElement 未命中 trigger），下一帧解除后命中并停跑
  triggerFocusCount = 0;
  triggerInert = true;
  fakeDoc.activeElement = bodyNode;
  const cancelInertRetry = scheduleFocusQuickImportTriggerOnWeb({ compact: true, platform: "web" });
  flushNextFrame();
  assert.equal(triggerFocusCount, 1);
  assert.equal(fakeDoc.activeElement, bodyNode);
  assert.equal(rafQueue.size, 1);
  triggerInert = false;
  flushNextFrame();
  assert.equal(triggerFocusCount, 2);
  assert.equal(fakeDoc.activeElement, triggerNode);
  assert.equal(rafQueue.size, 0);
  cancelInertRetry();

  // 3) 等待卸载中途弹窗重新打开并调用取消句柄：准确取消最新 rAF ID 且后续零抢焦
  triggerFocusCount = 0;
  modalMounted = true;
  fakeDoc.activeElement = bodyNode;
  cancelledIds.length = 0;
  const cancelMidFlight = scheduleFocusQuickImportTriggerOnWeb({ compact: true, platform: "web" });
  flushNextFrame();
  flushNextFrame();
  flushNextFrame();
  assert.equal(rafQueue.size, 1);
  const [latestRafId, latestCb] = [...rafQueue.entries()][0]!;
  cancelMidFlight();
  cancelMidFlight(); // 重试帧上重复取消仍严格幂等
  assert.deepEqual(cancelledIds, [latestRafId]);
  assert.equal(rafQueue.size, 0);
  modalMounted = false; // 即便随后弹窗卸载且宿主仍误触发已取消回调，也不得抢焦或续约
  latestCb();
  assert.equal(triggerFocusCount, 0);
  assert.equal(fakeDoc.activeElement, bodyNode);
  assert.equal(rafQueue.size, 0);
});

test("T01/5 · ControlCenterScreen 吸顶壳层保留既有 testID、初始加载态与 layout 透传契约", () => {
  const screenSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "../../client/shell/ControlCenterScreen.tsx"),
    "utf8",
  );
  for (const requiredToken of [
    'testID="pcc-control-center-screen"',
    'testID="pcc-runtime-status-pill"',
    'testID="pcc-diagnostics-btn"',
    'testID="pcc-refresh-btn"',
    'testID="pcc-quick-import-btn"',
    'testID="pcc-port-conflict-banner"',
    "testID={`pcc-tab-${def.id}`}",
    "usePccWebStyles(theme, layout)",
    "shellInitializing",
    "正在连接网关",
    "layout={layout}",
  ]) {
    assert.ok(screenSrc.includes(requiredToken), `ControlCenterScreen 缺少必备契约片段: ${requiredToken}`);
  }
});
