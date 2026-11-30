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

test("DOCK_STYLES_CSS 保留桌面样式并在 @media (max-width: 430px) 下放开换行与 >=44px 触控区", () => {
  const mediaStart = DOCK_STYLES_CSS.indexOf("@media (max-width: 430px)");
  assert.ok(mediaStart > 0, "缺少 <=430px 窄屏媒体查询");

  const desktopCss = DOCK_STYLES_CSS.slice(0, mediaStart);
  const mobileCss = DOCK_STYLES_CSS.slice(mediaStart);

  // 原因：桌面端既有高度与单行截断样式不得回归；业务背景：仅修复移动 Web 窄屏挤爆与小触控区；影响范围：DOCK_STYLES_CSS。
  assert.ok(desktopCss.includes("height: 32px;"));
  assert.ok(desktopCss.includes("white-space: nowrap;"));

  // 原因：窄屏下允许顶栏与 HUD 文本换行，并将各操作按钮扩至 >=44px 触控热区；业务背景：移动 Web P1 修复；影响范围：DOCK_STYLES_CSS。
  assert.ok(mobileCss.includes(".sd-header"));
  assert.ok(mobileCss.includes("height: auto;"));
  assert.ok(mobileCss.includes("flex-wrap: wrap;"));
  assert.ok(mobileCss.includes(".sd-hud-line"));
  assert.ok(mobileCss.includes("white-space: normal;"));
  assert.ok(mobileCss.includes("min-height: 44px;"));
  assert.ok(mobileCss.includes("min-width: 44px;"));
  assert.ok(mobileCss.includes(".sd-steer-btn"));
  assert.ok(mobileCss.includes(".sd-refresh-btn"));
  assert.ok(mobileCss.includes(".sd-collapse-btn"));
  assert.ok(mobileCss.includes(".sd-archive-btn"));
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
