import assert from "node:assert/strict";
import test from "node:test";
import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { resolveTimelineCardActionMetrics } from "../client/timeline-card-layout";
import {
  DOCK_STYLES_CSS,
  canNavigateToSubagent,
  isWebEnvironment,
  navigateToSubagent,
} from "../client/web";

function withMockBrowserGlobals(fn: (historyCalls: string[]) => void): void {
  const g = globalThis as unknown as {
    document?: unknown;
    window?: unknown;
  };
  const prevDoc = g.document;
  const prevWin = g.window;
  const historyCalls: string[] = [];

  g.document = {
    head: null,
    createElement: () => ({}),
    getElementById: () => null,
    querySelector: () => null,
  };
  g.window = {
    history: {
      pushState: (_state: unknown, _unused: string, url: string) => {
        historyCalls.push(url);
      },
    },
    dispatchEvent: () => true,
  };

  try {
    fn(historyCalls);
  } finally {
    g.document = prevDoc;
    g.window = prevWin;
  }
}

test("isWebEnvironment 仅在 web 且存在 document/window 时返回 true，原生 ios/android 返回 false", () => {
  // 原因：确保 Node 无 DOM 与原生端均不会激活 Web DOM Dock 或挂载无效 ComposerPill；业务背景：移动端 P0 修复；影响范围：client/web.ts 与 index.client.tsx。
  assert.equal(isWebEnvironment("web"), false);
  assert.equal(isWebEnvironment("ios"), false);
  assert.equal(isWebEnvironment("android"), false);

  withMockBrowserGlobals(() => {
    assert.equal(isWebEnvironment("web"), true);
    assert.equal(isWebEnvironment("ios"), false);
    assert.equal(isWebEnvironment("android"), false);
  });
});

test("canNavigateToSubagent 与 navigateToSubagent 在原生端无宿主导航 API 时安全禁用，在有 API 或 Web 端正常导航", () => {
  const dummyPaseo = {} as PluginPaseoApi;
  const openAgentCalls: Array<{ agentId: string; serverId?: string; focusHost?: boolean }> = [];
  const navigablePaseo = {
    navigation: {
      openAgent: (input: { agentId: string; serverId?: string; focusHost?: boolean }) => {
        openAgentCalls.push(input);
      },
    },
  } as unknown as PluginPaseoApi;

  // 原因：原生 iOS/Android 若宿主未注入 navigation.openAgent，时间线卡片必须隐藏/禁用跳转入口且调用导航不触发异常；业务背景：移动端 P0 修复；影响范围：timeline-cards.tsx。
  withMockBrowserGlobals((historyCalls) => {
    assert.equal(canNavigateToSubagent("ios", dummyPaseo), false);
    assert.equal(canNavigateToSubagent("android", dummyPaseo), false);
    assert.equal(canNavigateToSubagent("web", dummyPaseo), true);

    navigateToSubagent("ios", dummyPaseo, {
      serverId: "local",
      agentId: "child-1",
      workspaceId: "ws-1",
    });
    assert.equal(historyCalls.length, 0);

    navigateToSubagent("web", dummyPaseo, {
      serverId: "local",
      agentId: "child-1",
      workspaceId: "ws-1",
    });
    assert.equal(historyCalls.length, 1);
    assert.ok(historyCalls[0]!.includes("agent%3Achild-1"));

    // 原因：若未来宿主跨平台提供 navigation.openAgent，则原生端同样开放导航并优先调用宿主 API；业务背景：向后兼容宿主导航升级；影响范围：navigateToSubagent。
    assert.equal(canNavigateToSubagent("ios", navigablePaseo), true);
    navigateToSubagent("ios", navigablePaseo, {
      serverId: "local",
      agentId: "child-2",
      workspaceId: "ws-1",
    });
    assert.deepEqual(openAgentCalls, [
      { agentId: "child-2", serverId: "local", focusHost: false },
    ]);
  });
});

// 原因：从 CSS 文本中提取指定 @media 查询块内部声明文本，避免跨断点弱字符串误匹配；业务背景：CR P2 提升响应式样式测试严谨度；影响范围：tests/mobile-compat.test.ts。
function extractMediaBlock(css: string, mediaQuery: string): string {
  const start = css.indexOf(mediaQuery);
  assert.ok(start >= 0, `缺少媒体查询块: ${mediaQuery}`);
  const openBrace = css.indexOf("{", start);
  assert.ok(openBrace > start, `媒体查询缺少左花括号: ${mediaQuery}`);
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return css.slice(openBrace + 1, i);
      }
    }
  }
  assert.fail(`媒体查询未正确闭合: ${mediaQuery}`);
}

// 原因：从指定 CSS 片段内定点提取包含目标选择器的规则体，确保断言只针对目标选择器声明本身生效；业务背景：CR P2 定点规则块校验；影响范围：tests/mobile-compat.test.ts。
function extractRuleBody(cssSegment: string, selectorSnippet: string): string {
  const ruleRegex = /([^{}]+)\{([^{}]+)\}/g;
  const matchedBodies: string[] = [];
  for (const match of cssSegment.matchAll(ruleRegex)) {
    const selector = match[1]?.trim() ?? "";
    const body = match[2] ?? "";
    // 原因：按逗号拆分选择器列表并精确匹配目标选择器尾段，避免 .sd-main-tokens 被其他类误命中；业务背景：精准选择器匹配；影响范围：extractRuleBody。
    const selectors = selector.split(",").map((part) => part.trim());
    if (selectors.some((part) => part.endsWith(selectorSnippet))) {
      matchedBodies.push(body);
    }
  }
  assert.ok(matchedBodies.length > 0, `未找到目标选择器规则块: ${selectorSnippet}`);
  return matchedBodies.join("\n");
}

test("DOCK_STYLES_CSS 保留宽桌面样式、在 @media (max-width: 680px) 保护窄桌面 Token 可见省略，并在 @media (max-width: 430px) 放开换行与 >=44px 触控区", () => {
  // 原因：严格按断点位置切分宽桌面、<=680px 窄桌面与 <=430px 移动端三段规则并确认覆盖顺序正确；业务背景：QA P2 + CR P2；影响范围：DOCK_STYLES_CSS。
  const narrowMediaStart = DOCK_STYLES_CSS.indexOf("@media (max-width: 680px)");
  const mobileMediaStart = DOCK_STYLES_CSS.indexOf("@media (max-width: 430px)");
  assert.ok(narrowMediaStart > 0, "缺少 <=680px 窄桌面媒体查询");
  assert.ok(mobileMediaStart > narrowMediaStart, "@media (max-width: 430px) 须位于 @media (max-width: 680px) 之后以确保移动端正确覆盖");

  const desktopCss = DOCK_STYLES_CSS.slice(0, narrowMediaStart);
  const narrowDesktopCss = extractMediaBlock(DOCK_STYLES_CSS, "@media (max-width: 680px)");
  const mobileCss = extractMediaBlock(DOCK_STYLES_CSS, "@media (max-width: 430px)");

  // 原因：定点校验宽桌面（>680px）既有 32px 单行顶栏、固定元素防收缩及主会话指标单行省略样式未回归；业务背景：宽桌面样式保护；影响范围：DOCK_STYLES_CSS。
  const desktopHeaderRule = extractRuleBody(desktopCss, ".sd-header");
  assert.ok(desktopHeaderRule.includes("height: 32px;"));
  const desktopMetricsRule = extractRuleBody(desktopCss, ".sd-main-metrics");
  assert.ok(desktopMetricsRule.includes("min-width: 0;"));
  assert.ok(desktopMetricsRule.includes("overflow: hidden;"));
  assert.ok(desktopMetricsRule.includes("white-space: nowrap;"));
  const desktopTokensRule = extractRuleBody(desktopCss, ".sd-main-tokens");
  assert.ok(desktopTokensRule.includes("overflow: hidden;"));
  assert.ok(desktopTokensRule.includes("text-overflow: ellipsis;"));
  assert.ok(desktopTokensRule.includes("white-space: nowrap;"));
  assert.ok(extractRuleBody(desktopCss, ".sd-header-actions").includes("flex-shrink: 0;"));
  assert.ok(extractRuleBody(desktopCss, ".sd-alert-badge").includes("flex-shrink: 0;"));
  assert.ok(extractRuleBody(desktopCss, ".sd-autosteer-badge").includes("flex-shrink: 0;"));

  // 原因：定点校验 @media (max-width: 680px) 下顶栏换行、标题区换行、指标次行占满且 .sd-main-tokens 保留最小可见宽度与单行省略；业务背景：修复 QA P2 560px Token 压为 0px；影响范围：@media (max-width: 680px)。
  const narrowHeaderRule = extractRuleBody(narrowDesktopCss, ".sd-header");
  assert.ok(narrowHeaderRule.includes("height: auto;"));
  assert.ok(narrowHeaderRule.includes("min-height: 32px;"));
  assert.ok(narrowHeaderRule.includes("padding: 5px 12px;"));
  assert.ok(narrowHeaderRule.includes("flex-wrap: wrap;"));
  assert.ok(narrowHeaderRule.includes("row-gap: 4px;"));
  const narrowTitleRule = extractRuleBody(narrowDesktopCss, ".sd-header-title");
  assert.ok(narrowTitleRule.includes("flex: 1 1 220px;"));
  assert.ok(narrowTitleRule.includes("flex-wrap: wrap;"));
  assert.ok(narrowTitleRule.includes("white-space: normal;"));
  assert.ok(narrowTitleRule.includes("overflow: visible;"));
  const narrowMetricsRule = extractRuleBody(narrowDesktopCss, ".sd-main-metrics");
  assert.ok(narrowMetricsRule.includes("flex: 1 0 100%;"));
  assert.ok(narrowMetricsRule.includes("max-width: 100%;"));
  assert.ok(narrowMetricsRule.includes("min-width: 0;"));
  const narrowElapsedRule = extractRuleBody(narrowDesktopCss, ".sd-main-elapsed");
  assert.ok(narrowElapsedRule.includes("flex: 0 1 auto;"));
  const narrowTokensRule = extractRuleBody(narrowDesktopCss, ".sd-main-tokens");
  assert.ok(narrowTokensRule.includes("flex: 1 1 80px;"));
  assert.ok(narrowTokensRule.includes("min-width: 0;"));
  assert.ok(narrowTokensRule.includes("overflow: hidden;"));
  assert.ok(narrowTokensRule.includes("text-overflow: ellipsis;"));
  assert.ok(narrowTokensRule.includes("white-space: nowrap;"));

  // 原因：定点校验 @media (max-width: 430px) 移动端保留 >=44px 触控热区、自然换行且覆盖 680px 单行省略规则；业务背景：移动端 P1 回归保护；影响范围：@media (max-width: 430px)。
  const mobileHeaderRule = extractRuleBody(mobileCss, ".sd-header");
  assert.ok(mobileHeaderRule.includes("height: auto;"));
  assert.ok(mobileHeaderRule.includes("min-height: 44px;"));
  assert.ok(mobileHeaderRule.includes("flex-wrap: wrap;"));
  const mobileMetricsRule = extractRuleBody(mobileCss, ".sd-main-metrics");
  assert.ok(mobileMetricsRule.includes("flex-wrap: wrap;"));
  assert.ok(mobileMetricsRule.includes("white-space: normal;"));
  assert.ok(mobileMetricsRule.includes("overflow: visible;"));
  for (const selector of [".sd-main-elapsed", ".sd-main-tokens"]) {
    const rule = extractRuleBody(mobileCss, selector);
    assert.ok(rule.includes("white-space: normal;"), `${selector} 在 <=430px 下应自然换行`);
    assert.ok(rule.includes("overflow: visible;"), `${selector} 在 <=430px 下应放开裁剪`);
    assert.ok(rule.includes("text-overflow: clip;"), `${selector} 在 <=430px 下应取消省略号`);
  }
  assert.ok(extractRuleBody(mobileCss, ".sd-hud-line").includes("white-space: normal;"));
  for (const btnSelector of [".sd-steer-btn", ".sd-refresh-btn", ".sd-collapse-btn", ".sd-archive-btn"]) {
    const btnRule = extractRuleBody(mobileCss, btnSelector);
    assert.ok(btnRule.includes("min-height: 44px;"), `${btnSelector} 缺少 >=44px 高度`);
    assert.ok(btnRule.includes("min-width: 44px;"), `${btnSelector} 缺少 >=44px 宽度`);
  }
});

test("resolveTimelineCardActionMetrics 在 compact=true 时启用换行与 >=44px 触控区并保持桌面紧凑样式", () => {
  const desktop = resolveTimelineCardActionMetrics(false);
  assert.equal(desktop.actionsRow.flexWrap, "wrap");
  assert.equal(desktop.actionButton.paddingVertical, 4);
  assert.equal(desktop.actionButton.paddingHorizontal, 9);
  assert.equal(desktop.actionButton.minHeight, undefined);

  const compact = resolveTimelineCardActionMetrics(true);
  assert.equal(compact.actionsRow.flexWrap, "wrap");
  assert.equal(compact.actionButton.minHeight, 44);
  assert.equal(compact.actionButton.minWidth, 44);
  assert.equal(compact.actionButton.paddingVertical, 10);
  assert.equal(compact.actionButton.paddingHorizontal, 12);
  assert.equal(compact.actionButton.justifyContent, "center");
});
