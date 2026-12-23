import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test, { after } from "node:test";
import {
  SYSTEM_DISPATCH_BOT_ID,
  appendLocalTeamRun,
  createLocalBot,
  createLocalTeam,
  loadBotsAndTeamsSnapshot,
  resolveLocalBotWorkspaceDir,
  updateBotEntry,
} from "../server/bots-teams-store";
import {
  buildEffectiveBotsAndSessions,
  collectManagedBotWorkspaceDirs,
  isLocalManagedBotWorkspace,
} from "../client/sidebar/bots-teams-model";
import type {
  AgentLike,
  AgentTreeNode,
  UnifiedWorkspaceEntry,
  WorkspaceLike,
} from "../client/sidebar/sidebar-model";

// 统一 react-native stub（覆盖 host-nav-rail 与 MultiRepoSidebar/CreateSessionModal），避免 Node CJS pathCache 复用裁剪版 stub
const sharedRnStubDir = mkdtempSync(join(tmpdir(), "paseo-cr-rn-stub-"));
const sharedRnStubPath = join(sharedRnStubDir, "react-native-unified-stub.ts");
const baseRnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href;
writeFileSync(
  sharedRnStubPath,
  [
    `export * from ${JSON.stringify(baseRnStubUrl)};`,
    "export const Pressable = function Pressable(props: Record<string, unknown>) { return { type: 'Pressable', props }; };",
    "export const Text = function Text(props: Record<string, unknown>) { return { type: 'Text', props }; };",
    "export const View = function View(props: Record<string, unknown>) { return { type: 'View', props }; };",
    "export const ScrollView = function ScrollView(props: Record<string, unknown>) { return { type: 'ScrollView', props }; };",
    "export const TextInput = function TextInput(props: Record<string, unknown>) { return { type: 'TextInput', props }; };",
    "export const StyleSheet = { create: <T,>(s: T): T => s };",
    "export const Animated = { Value: class { constructor(public v: number) {} interpolate() { return 0; } }, View: 'AnimatedView', loop: () => ({ start() {}, stop() {} }), timing: () => ({}) };",
    "export const Easing = { linear: () => 0 };",
  ].join("\n"),
  "utf8",
);
const rnStubUrl = pathToFileURL(sharedRnStubPath).href;
after(() => {
  rmSync(sharedRnStubDir, { recursive: true, force: true });
});

function makeWorkspaceEntry(id: string, directory: string, title: string, agentId: string): UnifiedWorkspaceEntry<WorkspaceLike, AgentLike> {
  const node: AgentTreeNode<AgentLike> = {
    key: `host-1:${agentId}`,
    agent: {
      id: agentId,
      hostId: "host-1",
      workspaceId: id,
      provider: "antigravity",
      status: "idle",
      title,
      cwd: directory,
      parentAgent: null,
      parentAgentId: null,
    },
    children: [],
    descendantCount: 0,
    runningDescendantCount: 0,
    effectiveBucket: "done",
  };
  return {
    scopedKey: `host-1:${id}`,
    workspace: {
      id,
      hostId: "host-1",
      kind: "local",
      name: id,
      title,
      branch: null,
      indicator: "done",
      diffStat: null,
      directory,
    },
    meta: null,
    hasAggregateMeta: false,
    isMultiRepo: false,
    repos: [],
    agents: [node.agent],
    agentForest: [node],
    unassignedAgentForest: [node],
    repoSessionGroups: [],
  };
}

test("CR P1-1: 并发创建 Bot、更新 Bot 与追加小队 Run 无 ENOENT 且不丢失任何更新", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-cr-p1-1-"));
  try {
    const opts = { paseoHome: fakeHome };
    // 先并行创建 6 个本地 Bot
    const botNames = Array.from({ length: 6 }, (_, i) => `Concurrent Bot ${i + 1}`);
    const createdBots = await Promise.all(
      botNames.map((name) => createLocalBot({ name, subtitle: `init-${name}` }, opts)),
    );
    const createdIds = createdBots.map((item) => item.bot.id);
    assert.equal(new Set(createdIds).size, 6, "并发创建的 6 个 Bot 必须拥有唯一 ID");

    // 创建小队后，再并发混跑 updateBotEntry + createLocalBot + appendLocalTeamRun
    const { team } = await createLocalTeam(
      { name: "并发小队", leadBotId: createdIds[0]!, memberBotIds: createdIds.slice(0, 3) },
      opts,
    );
    await Promise.all([
      ...createdIds.map((id, i) => updateBotEntry({ id, subtitle: `updated-${i + 1}` }, opts)),
      ...Array.from({ length: 5 }, (_, i) =>
        appendLocalTeamRun({ teamId: team.id, title: `Run ${i + 1}`, status: "running" }, opts),
      ),
      createLocalBot({ name: "Extra Concurrent Bot 7", subtitle: "extra-7" }, opts),
    ]);

    const snapshot = await loadBotsAndTeamsSnapshot(opts);
    for (let i = 0; i < createdIds.length; i += 1) {
      const found = snapshot.bots.find((b) => b.id === createdIds[i]);
      assert.ok(found, `并发更新后 Bot ${createdIds[i]} 不得丢失`);
      assert.equal(found.subtitle, `updated-${i + 1}`, `Bot ${createdIds[i]} 的并发更新不得被覆盖`);
    }
    assert.ok(
      snapshot.bots.some((b) => b.name === "Extra Concurrent Bot 7"),
      "并发混跑新建的第 7 个 Bot 必须完整落盘",
    );
    const teamRuns = snapshot.runs.filter((r) => r.teamId === team.id);
    assert.equal(teamRuns.length, 5, "并发追加的 5 条小队 Run 必须全部保留");

    // 检查落盘目录不存在残留 .tmp 文件，且 JSON 可正常解析
    const storeDir = join(fakeHome, "plugin-data", "paseo-multi-repo");
    const files = await readdir(storeDir);
    assert.equal(files.some((name) => name.endsWith(".tmp")), false, "正常落盘后不得残留 .tmp 文件");
    const persisted = JSON.parse(await readFile(join(storeDir, "bots-teams.json"), "utf8")) as {
      bots: unknown[];
      runs: unknown[];
    };
    assert.equal(persisted.bots.length, 7);
    assert.equal(persisted.runs.length, 5);
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("CR P1-5: 同名本地 Bot 与外部 Bot 各自保留独立 ID/目录/会话桶且可独立更新", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-cr-p1-5-"));
  try {
    const opts = { paseoHome: fakeHome };
    const pbDir = join(fakeHome, "plugin-settings", "paseo-bots");
    await mkdir(pbDir, { recursive: true });
    await writeFile(
      join(pbDir, "bots.json"),
      JSON.stringify({
        values: {
          bots: [
            { id: "ext-same-id", name: "Same Name", title: "外部 Bot" },
            { id: "ext-dispatch-id", name: "总控调度台", title: "外部系统调度台", pinned: true },
          ],
          groups: [],
        },
      }),
      "utf8",
    );

    const { bot: localSame } = await createLocalBot({ name: "Same Name", subtitle: "本地 Bot" }, opts);
    const { bot: localNamedDispatcher } = await createLocalBot(
      { name: "总控调度台", subtitle: "本地同名非系统 Bot" },
      opts,
    );

    const snap = await loadBotsAndTeamsSnapshot(opts);
    const sameNameBots = snap.bots.filter((b) => b.name === "Same Name");
    assert.equal(sameNameBots.length, 2, "同名外部 Bot 与本地 Bot 必须同时保留");
    const extBot = sameNameBots.find((b) => b.source === "paseo-bots");
    const locBot = sameNameBots.find((b) => b.source === "local");
    assert.ok(extBot && locBot);
    assert.equal(extBot.id, "ext-same-id");
    assert.equal(locBot.id, localSame.id);
    assert.notEqual(extBot.workspaceDir, locBot.workspaceDir);

    // 验证普通本地 Bot 即便命名为「总控调度台」，也不应被外部系统调度台吞并
    const localDispatchCopy = snap.bots.find((b) => b.id === localNamedDispatcher.id);
    assert.ok(localDispatchCopy && localDispatchCopy.source === "local" && localDispatchCopy.isSystem === false);
    assert.ok(
      snap.bots.some((b) => b.id === "ext-dispatch-id" && b.isSystem === true),
      "外部系统调度台应保持独立存在",
    );
    assert.equal(
      snap.bots.some((b) => b.id === SYSTEM_DISPATCH_BOT_ID),
      false,
      "已有外部系统调度台时不应重复合成默认系统调度台",
    );

    // 验证可独立更新本地同名 Bot，不影响外部同名 Bot
    const { bot: updatedLocal, snapshot: snapAfterUpdate } = await updateBotEntry(
      { id: localSame.id, subtitle: "本地已更新" },
      opts,
    );
    assert.equal(updatedLocal.id, localSame.id);
    assert.equal(updatedLocal.subtitle, "本地已更新");
    assert.equal(snapAfterUpdate.bots.find((b) => b.id === "ext-same-id")?.subtitle, "外部 Bot");

    // 验证模型层会话桶按 bot.id 严格隔离，同名 Bot 不互相吞并
    const extWs = makeWorkspaceEntry("ws-ext", extBot.workspaceDir!, "Same Name", "ag-ext-1");
    const locWs = makeWorkspaceEntry("ws-loc", locBot.workspaceDir!, "Same Name", "ag-loc-1");
    const modeled = buildEffectiveBotsAndSessions({
      bots: snapAfterUpdate.bots,
      botsEntries: [extWs],
      extraWorkspaceEntries: [locWs],
    });
    assert.deepEqual(
      modeled.sessionsByBotId.get("ext-same-id")?.sessions.map((s) => s.node.agent.id),
      ["ag-ext-1"],
    );
    assert.deepEqual(
      modeled.sessionsByBotId.get(localSame.id)?.sessions.map((s) => s.node.agent.id),
      ["ag-loc-1"],
    );
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("CR P2-1 & P2-2: 非法 botId 抛错且不同根同形路径不被误隐藏", () => {
  const fakeHome = "/tmp/paseo-home-guard";
  const managedRoot = resolve(fakeHome, "plugin-data", "paseo-multi-repo", "bots");

  // P2-1: 非法 botId 必须显式抛错
  for (const invalidId of ["../escape", "..\\escape", "a/b", "a\\b", ".", "..", "", "..hidden", "bad id"]) {
    assert.throws(
      () => resolveLocalBotWorkspaceDir(fakeHome, invalidId),
      /非法本地 Bot ID|本地 Bot 工作目录越界/,
      `非法 botId=${JSON.stringify(invalidId)} 必须被拒绝`,
    );
  }
  const validDir = resolveLocalBotWorkspaceDir(fakeHome, "bot-local_01.a");
  assert.equal(validDir, join(managedRoot, "bot-local_01.a"));

  // P2-2: 严格比对受管目录边界，拒绝其他 Host 或普通项目的同形片段路径
  const managedDirs = collectManagedBotWorkspaceDirs([
    {
      id: "bot-1",
      name: "Local 1",
      subtitle: "",
      instructions: "",
      accentColor: "#4F8EF7",
      badgeText: "L1",
      pinned: false,
      isSystem: false,
      archived: false,
      source: "local",
      workspaceDir: validDir,
      createdAt: "",
      updatedAt: "",
    },
  ]);

  const mkWs = (directory: string): WorkspaceLike => ({
    id: directory,
    hostId: "host-1",
    kind: "local",
    name: "ws",
    title: null,
    branch: null,
    indicator: "done",
    diffStat: null,
    directory,
  });

  assert.equal(isLocalManagedBotWorkspace(mkWs(validDir), managedDirs), true);
  assert.equal(isLocalManagedBotWorkspace(mkWs(`${validDir}/sub-session`), managedDirs), true);
  // 同前缀但不同目录名不得误命中
  assert.equal(isLocalManagedBotWorkspace(mkWs(`${validDir}-other`), managedDirs), false);
  // 不同根但含同形片段不得误隐藏
  assert.equal(
    isLocalManagedBotWorkspace(mkWs("/other-host/plugin-data/paseo-multi-repo/bots/bot-1"), managedDirs),
    false,
  );
  assert.equal(
    isLocalManagedBotWorkspace(mkWs("/Users/dev/work/demo/plugin-data/paseo-multi-repo/bots/sample"), managedDirs),
    false,
  );
  // 显式传入受管根目录时允许匹配其子目录，仍不匹配其他根
  assert.equal(
    isLocalManagedBotWorkspace(mkWs(join(managedRoot, "bot-unregistered")), managedDirs, managedRoot),
    true,
  );
  assert.equal(
    isLocalManagedBotWorkspace(mkWs("/other-host/plugin-data/paseo-multi-repo/bots/bot-unregistered"), managedDirs, managedRoot),
    false,
  );
});

test("CR P1-2: 双控制器交错挂载卸载时共享 DOM 与 history hook 遵守引用计数且最终零残留", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react-native" && context.parentURL?.endsWith("/host-nav-rail.ts")) {
        return { url: rnStubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const {
    SIDEBAR_BASE_WIDTH_VAR,
    SIDEBAR_SHELL_MODE_ATTR,
    UNIFIED_HOST_NAV_HIDDEN_ATTR,
    UNIFIED_HOST_NAV_STYLE_ID,
    createHostNavRailController,
  } = await import("../client/sidebar/host-nav-rail");

  const htmlAttrs = new Map<string, string>();
  const shellAttrs = new Map<string, string>();
  const shellVars = new Map<string, string>();
  const styles = new Map<string, { id: string; textContent: string; remove(): void }>();
  let currentPath = "/h/srv_1/plugin/agent-observatory/surface/observatory";

  const makeBtn = (label: string, testId: string) => ({
    textContent: label,
    parentElement: null,
    getAttribute: (name: string) => (name === "data-testid" ? testId : name === "aria-label" ? label : null),
    closest: () => null,
    contains: () => false,
    click: () => {},
  });
  const navEl = {
    querySelectorAll: () => [makeBtn("Agent 观测台", "plugin-sidebar-agent-observatory-observatory")],
  };
  const shellEl = {
    style: {
      width: "319px",
      getPropertyValue: (name: string) => shellVars.get(name) ?? "",
      setProperty: (name: string, value: string) => {
        shellVars.set(name, value);
      },
      removeProperty: (name: string) => {
        shellVars.delete(name);
      },
    },
    offsetWidth: 319,
    getBoundingClientRect: () => ({ width: 319, height: 800 }),
    getAttribute: (name: string) => shellAttrs.get(name) ?? null,
    setAttribute: (name: string, value: string) => {
      shellAttrs.set(name, value);
    },
    removeAttribute: (name: string) => {
      shellAttrs.delete(name);
    },
    contains: (other: unknown) => other === navEl,
    querySelector: (selector: string) => (selector === '[data-testid="sidebar-nav-scroll"]' ? navEl : null),
  };
  const handleEl = {
    previousElementSibling: shellEl,
    parentElement: null,
  };

  const origPushState = function pushState(...args: unknown[]) {
    const url = args[2];
    if (typeof url === "string") currentPath = url;
  };
  const origReplaceState = function replaceState(...args: unknown[]) {
    const url = args[2];
    if (typeof url === "string") currentPath = url;
  };
  const historyObj = {
    pushState: origPushState,
    replaceState: origReplaceState,
  };
  const doc = {
    documentElement: {
      getAttribute: (name: string) => htmlAttrs.get(name) ?? null,
      setAttribute: (name: string, value: string) => {
        htmlAttrs.set(name, value);
      },
      removeAttribute: (name: string) => {
        htmlAttrs.delete(name);
      },
    },
    head: {
      appendChild: (node: { id: string; textContent: string; remove(): void }) => {
        styles.set(node.id, node);
      },
    },
    body: {
      querySelector: (selector: string) => {
        if (selector === '[data-testid="sidebar-nav-scroll"]') return navEl;
        if (selector === '[data-testid="left-sidebar-resize-handle"]') return handleEl;
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector === `[${SIDEBAR_SHELL_MODE_ATTR}]` && shellAttrs.has(SIDEBAR_SHELL_MODE_ATTR)) {
          return [shellEl];
        }
        return [];
      },
    },
    defaultView: {
      location: {
        get pathname() {
          return currentPath;
        },
      },
      history: historyObj,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    getElementById: (id: string) => styles.get(id) ?? null,
    createElement: () => {
      const node = {
        id: "",
        textContent: "",
        remove: () => {
          styles.delete(node.id);
        },
      };
      return node;
    },
  };

  let bExternalActive: boolean | null = null;
  const ctrlA = createHostNavRailController({
    enabled: true,
    shellMode: "expanded",
    doc,
    onItemsChange: () => {},
  });
  const ctrlB = createHostNavRailController({
    enabled: true,
    shellMode: "expanded",
    doc,
    onItemsChange: (_items, _available, externalActive) => {
      bExternalActive = externalActive;
    },
  });

  assert.ok(styles.has(UNIFIED_HOST_NAV_STYLE_ID));
  assert.equal(htmlAttrs.get(UNIFIED_HOST_NAV_HIDDEN_ATTR), "true");
  assert.equal(shellAttrs.get(SIDEBAR_SHELL_MODE_ATTR), "expanded");
  assert.equal(shellVars.get(SIDEBAR_BASE_WIDTH_VAR), "319px");
  assert.equal(bExternalActive, true);

  // 先卸载 A：B 仍存活，共享 style / html 属性 / shell 属性 / CSS 变量与 history hook 必须全部保留
  ctrlA.dispose();
  assert.ok(styles.has(UNIFIED_HOST_NAV_STYLE_ID), "A 卸载后不得移除 B 仍在使用的唯一 style");
  assert.equal(htmlAttrs.get(UNIFIED_HOST_NAV_HIDDEN_ATTR), "true", "A 卸载后不得移除 html 折叠属性");
  assert.equal(shellAttrs.get(SIDEBAR_SHELL_MODE_ATTR), "expanded", "A 卸载后不得移除共享 shell 模式属性");
  assert.equal(shellVars.get(SIDEBAR_BASE_WIDTH_VAR), "319px", "A 卸载后不得移除共享基准宽变量");
  assert.notEqual(historyObj.pushState, origPushState, "B 仍存活时不得提前卸掉 history 钩子");

  // 确认 B 的路由监听仍正常工作
  historyObj.pushState({}, "", "/h/srv_1/workspace/ws-1");
  await Promise.resolve();
  assert.equal(bExternalActive, false, "A 卸载后 B 仍应响应 pushState 路由变更");

  // 再卸载最后一个控制器 B：全部共享 DOM 与 history 钩子必须零残留恢复
  ctrlB.dispose();
  assert.equal(styles.size, 0, "B 卸载后必须移除唯一 style");
  assert.equal(htmlAttrs.size, 0, "B 卸载后必须移除全部 html 属性");
  assert.equal(shellAttrs.size, 0, "B 卸载后必须移除全部 shell 属性");
  assert.equal(shellVars.size, 0, "B 卸载后必须移除全部基准宽 CSS 变量");
  assert.equal(historyObj.pushState, origPushState, "最后一个控制器卸载后必须恢复原生 pushState");
  assert.equal(historyObj.replaceState, origReplaceState, "最后一个控制器卸载后必须恢复原生 replaceState");
});

test("V5 真机#1: rail-only 模式隐藏宿主侧栏顶栏与底栏且退出/dispose 100% 清理恢复", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react-native" && context.parentURL?.endsWith("/host-nav-rail.ts")) {
        return { url: rnStubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const {
    RAIL_HIDDEN_ATTR,
    SIDEBAR_BASE_WIDTH_VAR,
    SIDEBAR_SHELL_MODE_ATTR,
    UNIFIED_HOST_NAV_HIDE_RULE,
    createHostNavRailController,
  } = await import("../client/sidebar/host-nav-rail");

  // 断言 rail-only 外壳使用 overflow: hidden 防止子项向右溢出，且隐藏规则复用视觉隐藏声明
  const railOnlyLine = UNIFIED_HOST_NAV_HIDE_RULE.split("\n").find((line) =>
    line.includes(`${SIDEBAR_SHELL_MODE_ATTR}="rail-only"`),
  );
  assert.ok(railOnlyLine && /overflow:\s*hidden\s*!important/.test(railOnlyLine), "rail-only 外壳必须禁止 overflow: visible 溢出");
  const railHiddenLine = UNIFIED_HOST_NAV_HIDE_RULE.split("\n").find((line) =>
    line.includes(`${RAIL_HIDDEN_ATTR}="true"`),
  );
  assert.ok(railHiddenLine && !/display:\s*none/i.test(railHiddenLine), "rail-only 隐藏规则严禁使用 display: none");

  interface FakeRailEl {
    tagName: string;
    parentElement: FakeRailEl | null;
    previousElementSibling: FakeRailEl | null;
    children: FakeRailEl[];
    style: {
      width: string | undefined;
      getPropertyValue(name: string): string;
      setProperty(name: string, value: string): void;
      removeProperty(name: string): void;
    };
    offsetWidth: number | undefined;
    attrs: Map<string, string>;
    vars: Map<string, string>;
    getBoundingClientRect(): { width: number; height: number };
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    appendChild(child: FakeRailEl): FakeRailEl;
    contains(other: unknown): boolean;
    querySelector(selector: string): FakeRailEl | null;
  }

  const makeEl = (opts: { testId?: string; width?: number; tagName?: string } = {}): FakeRailEl => {
    const attrs = new Map<string, string>();
    const vars = new Map<string, string>();
    const children: FakeRailEl[] = [];
    const node: FakeRailEl = {
      tagName: opts.tagName ?? "DIV",
      parentElement: null,
      previousElementSibling: null,
      children,
      style: {
        width: opts.width ? `${opts.width}px` : undefined,
        getPropertyValue: (name: string) => vars.get(name) ?? "",
        setProperty: (name: string, value: string) => { vars.set(name, value); },
        removeProperty: (name: string) => { vars.delete(name); },
      },
      offsetWidth: opts.width,
      attrs,
      vars,
      getBoundingClientRect: () => ({ width: opts.width ?? 0, height: 100 }),
      getAttribute: (name: string) => (name === "data-testid" ? opts.testId ?? attrs.get(name) ?? null : attrs.get(name) ?? null),
      setAttribute: (name: string, value: string) => { attrs.set(name, value); },
      removeAttribute: (name: string) => { attrs.delete(name); },
      appendChild(child: FakeRailEl) {
        child.parentElement = node;
        children.push(child);
        return child;
      },
      contains(other: unknown): boolean {
        if (other === node) return true;
        return children.some((child) => child.contains(other));
      },
      querySelector(selector: string): FakeRailEl | null {
        for (const child of children) {
          const tid = child.getAttribute("data-testid");
          if (tid && selector === `[data-testid="${tid}"]`) return child;
          const nested = child.querySelector(selector);
          if (nested) return nested;
        }
        return null;
      },
    };
    return node;
  };

  // 构造含顶栏（搜索/新建）、中区（子头 + 本插件 rail）、底栏（残留 +）的宿主侧栏外壳
  const shellEl = makeEl({ width: 319 });
  const topHeaderEl = makeEl({ testId: "host-sidebar-header" });
  const middleEl = makeEl({ testId: "host-sidebar-middle" });
  const subHeaderEl = makeEl({ testId: "host-middle-subheader" });
  const railEl = makeEl({ testId: "global-nav-icon-rail", width: 40 });
  const bottomFooterEl = makeEl({ testId: "host-sidebar-footer" });
  const navEl = makeEl({ testId: "sidebar-nav-scroll" });
  middleEl.appendChild(subHeaderEl);
  middleEl.appendChild(railEl);
  shellEl.appendChild(topHeaderEl);
  shellEl.appendChild(middleEl);
  shellEl.appendChild(bottomFooterEl);
  const handleEl = makeEl({ testId: "left-sidebar-resize-handle" });
  handleEl.previousElementSibling = shellEl;

  const styles = new Map<string, { id: string; textContent: string; remove(): void }>();
  const htmlAttrs = new Map<string, string>();
  const allNodes = [shellEl, topHeaderEl, middleEl, subHeaderEl, railEl, bottomFooterEl, navEl];
  const doc = {
    documentElement: {
      getAttribute: (name: string) => htmlAttrs.get(name) ?? null,
      setAttribute: (name: string, value: string) => { htmlAttrs.set(name, value); },
      removeAttribute: (name: string) => { htmlAttrs.delete(name); },
    },
    head: {
      appendChild: (s: { id: string; textContent: string; remove(): void }) => { styles.set(s.id, s); },
    },
    body: {
      querySelector: (selector: string) => {
        if (selector === '[data-testid="sidebar-nav-scroll"]') return navEl;
        if (selector === '[data-testid="global-nav-icon-rail"]') return railEl;
        if (selector === '[data-testid="left-sidebar-resize-handle"]') return handleEl;
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector === `[${SIDEBAR_SHELL_MODE_ATTR}]`) {
          return allNodes.filter((n) => n.attrs.has(SIDEBAR_SHELL_MODE_ATTR));
        }
        if (selector === `[${RAIL_HIDDEN_ATTR}]`) {
          return allNodes.filter((n) => n.attrs.has(RAIL_HIDDEN_ATTR));
        }
        return [];
      },
    },
    defaultView: {
      location: { pathname: "/h/srv_1/plugin/agent-observatory/surface/observatory" },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    getElementById: (id: string) => styles.get(id) ?? null,
    createElement: () => {
      const node = { id: "", textContent: "", remove: () => { styles.delete(node.id); } };
      return node;
    },
  };

  const ctrlA = createHostNavRailController({ enabled: true, shellMode: "expanded", doc, onItemsChange: () => {} });
  assert.equal(topHeaderEl.attrs.has(RAIL_HIDDEN_ATTR), false);
  assert.equal(bottomFooterEl.attrs.has(RAIL_HIDDEN_ATTR), false);

  // 进入 rail-only：顶栏、子头、底栏被隐藏；rail 分支与外壳保持可见
  ctrlA.sync({ hideHostNav: true, shellMode: "rail-only" });
  assert.equal(shellEl.attrs.get(SIDEBAR_SHELL_MODE_ATTR), "rail-only");
  assert.equal(topHeaderEl.attrs.get(RAIL_HIDDEN_ATTR), "true");
  assert.equal(subHeaderEl.attrs.get(RAIL_HIDDEN_ATTR), "true");
  assert.equal(bottomFooterEl.attrs.get(RAIL_HIDDEN_ATTR), "true");
  assert.equal(middleEl.attrs.has(RAIL_HIDDEN_ATTR), false);
  assert.equal(railEl.attrs.has(RAIL_HIDDEN_ATTR), false);

  // 退出到 expanded：所有隐藏标记立即清除恢复
  ctrlA.sync({ hideHostNav: true, shellMode: "expanded" });
  assert.equal(shellEl.attrs.get(SIDEBAR_SHELL_MODE_ATTR), "expanded");
  assert.equal(topHeaderEl.attrs.has(RAIL_HIDDEN_ATTR), false);
  assert.equal(subHeaderEl.attrs.has(RAIL_HIDDEN_ATTR), false);
  assert.equal(bottomFooterEl.attrs.has(RAIL_HIDDEN_ATTR), false);

  // 双实例共享 rail-only 生命周期：先卸载 A 保留 B 的隐藏属性，最后卸载 B 全部零残留
  ctrlA.sync({ hideHostNav: true, shellMode: "rail-only" });
  const ctrlB = createHostNavRailController({ enabled: true, shellMode: "rail-only", doc, onItemsChange: () => {} });
  ctrlA.dispose();
  assert.equal(topHeaderEl.attrs.get(RAIL_HIDDEN_ATTR), "true");
  assert.equal(bottomFooterEl.attrs.get(RAIL_HIDDEN_ATTR), "true");
  ctrlB.dispose();
  assert.equal(topHeaderEl.attrs.has(RAIL_HIDDEN_ATTR), false);
  assert.equal(subHeaderEl.attrs.has(RAIL_HIDDEN_ATTR), false);
  assert.equal(bottomFooterEl.attrs.has(RAIL_HIDDEN_ATTR), false);
  assert.equal(shellEl.attrs.has(SIDEBAR_SHELL_MODE_ATTR), false);
  assert.equal(shellEl.vars.has(SIDEBAR_BASE_WIDTH_VAR), false);
  assert.equal(styles.size, 0);
  assert.equal(htmlAttrs.size, 0);
});

test("V5 真机#2: scanHostGlobalNavItems 合并平级 trailing 数字角标至主模块并消除 Compass 幽灵图标", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react-native" && context.parentURL?.endsWith("/host-nav-rail.ts")) {
        return { url: rnStubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const { scanHostGlobalNavItems } = await import("../client/sidebar/host-nav-rail");

  interface FakeNavNode {
    textContent: string;
    parentElement: FakeNavNode | null;
    children: FakeNavNode[];
    getAttribute(name: string): string | null;
    appendChild(child: FakeNavNode): FakeNavNode;
    contains(other: unknown): boolean;
  }

  const makeNode = (opts: { text?: string; testId?: string; aria?: string } = {}): FakeNavNode => {
    const children: FakeNavNode[] = [];
    const node: FakeNavNode = {
      textContent: opts.text ?? "",
      parentElement: null,
      children,
      getAttribute: (name: string) => {
        if (name === "data-testid") return opts.testId ?? null;
        if (name === "aria-label") return opts.aria ?? null;
        return null;
      },
      appendChild(child: FakeNavNode) {
        child.parentElement = node;
        children.push(child);
        return child;
      },
      contains(other: unknown): boolean {
        if (other === node) return true;
        return children.some((child) => child.contains(other));
      },
    };
    return node;
  };

  // 场景 A：SidebarRow 内主按钮与 trailing 数字角标按钮为直接平级兄弟节点
  const navA = makeNode({ testId: "sidebar-nav-scroll" });
  const obsRow = makeNode();
  const obsPrimary = makeNode({ text: "Agent 观测台", testId: "plugin-sidebar-agent-observatory-observatory" });
  const obsTrailing = makeNode({ text: "4", aria: "需要处理 4 个，查看是谁" });
  obsRow.appendChild(obsPrimary);
  obsRow.appendChild(obsTrailing);
  const workHubRow = makeNode();
  const workHubBtn = makeNode({ text: "Work Hub", testId: "plugin-sidebar-melos-hub-work-hub" });
  workHubRow.appendChild(workHubBtn);
  const pccBtn = makeNode({ text: "Control Center", testId: "plugin-sidebar-paseo-control-center-pcc" });
  const archiveBtn = makeNode({ aria: "已归档会话", testId: "plugin-sidebar-agent-observatory-archives" });
  const scheduleBtn = makeNode({ aria: "定时运行", testId: "plugin-sidebar-agent-observatory-schedule-runs" });
  navA.appendChild(obsRow);
  navA.appendChild(workHubRow);

  const itemsA = scanHostGlobalNavItems({
    querySelectorAll: () => [obsPrimary, obsTrailing, workHubBtn, pccBtn, archiveBtn, scheduleBtn],
    contains: (other) => navA.contains(other) || other === pccBtn || other === archiveBtn || other === scheduleBtn,
  });
  assert.deepEqual(
    itemsA.filter((item) => item.icon === "Eye").map((item) => ({ label: item.label, icon: item.icon, badge: item.badge })),
    [{ label: "Agent 观测台", icon: "Eye", badge: "4" }],
  );
  assert.equal(itemsA.filter((item) => item.icon === "Compass").length, 0, "不得残留 Compass 幽灵图标");
  assert.equal(itemsA.length, 5, "独立模块不得被误吞");

  // 场景 B：trailing 按钮多包一层 View，同样准确归并数字角标 "2"
  const navB = makeNode({ testId: "sidebar-nav-scroll" });
  const rowB = makeNode();
  const primaryB = makeNode({ text: "Agent 观测台", testId: "plugin-sidebar-agent-observatory-observatory" });
  const trailingWrapB = makeNode();
  const trailingB = makeNode({ text: "2", aria: "需要处理 2 个，查看是谁" });
  trailingWrapB.appendChild(trailingB);
  rowB.appendChild(primaryB);
  rowB.appendChild(trailingWrapB);
  navB.appendChild(rowB);

  const itemsB = scanHostGlobalNavItems({
    querySelectorAll: () => [primaryB, trailingB],
    contains: (other) => navB.contains(other),
  });
  assert.deepEqual(
    itemsB.map((item) => ({ label: item.label, icon: item.icon, badge: item.badge })),
    [{ label: "Agent 观测台", icon: "Eye", badge: "2" }],
  );
  assert.equal(itemsB.filter((item) => item.icon === "Compass").length, 0);

  // 场景 C（V5 CR R2 负例）：nav -> group -> [rowA(primaryBtn "Main"), rowB(numericBtn "4")] 严禁跨行误吞
  const navC = makeNode({ testId: "sidebar-nav-scroll" });
  const groupC = makeNode();
  const rowCA = makeNode();
  const primaryC = makeNode({ text: "Main" });
  rowCA.appendChild(primaryC);
  const rowCB = makeNode();
  const numericC = makeNode({ text: "4" });
  rowCB.appendChild(numericC);
  groupC.appendChild(rowCA);
  groupC.appendChild(rowCB);
  navC.appendChild(groupC);

  const itemsC = scanHostGlobalNavItems({
    querySelectorAll: () => [primaryC, numericC],
    contains: (other) => navC.contains(other),
  });
  assert.deepEqual(
    itemsC.map((item) => ({ label: item.label, badge: item.badge })),
    [
      { label: "Main", badge: null },
      { label: "4", badge: null },
    ],
    "跨行独立数字按钮绝不得被合并到 rowA 的 badge 上",
  );

  // 场景 D（V5 CR R2 负例）：nav -> group -> [rowA(wrap(primaryBtn)), rowB(wrap(numericBtn))] 严禁跨行误吞
  const navD = makeNode({ testId: "sidebar-nav-scroll" });
  const groupD = makeNode();
  const rowDA = makeNode();
  const wrapDA = makeNode();
  const primaryD = makeNode({ text: "Main" });
  wrapDA.appendChild(primaryD);
  rowDA.appendChild(wrapDA);
  const rowDB = makeNode();
  const wrapDB = makeNode();
  const numericD = makeNode({ text: "4" });
  wrapDB.appendChild(numericD);
  rowDB.appendChild(wrapDB);
  groupD.appendChild(rowDA);
  groupD.appendChild(rowDB);
  navD.appendChild(groupD);

  const itemsD = scanHostGlobalNavItems({
    querySelectorAll: () => [primaryD, numericD],
    contains: (other) => navD.contains(other),
  });
  assert.deepEqual(
    itemsD.map((item) => ({ label: item.label, badge: item.badge })),
    [
      { label: "Main", badge: null },
      { label: "4", badge: null },
    ],
    "双侧各自包装的跨行按钮绝不得发生配对合并",
  );
  assert.equal(itemsD.find((item) => item.label === "Main")?.badge, null);

  // 场景 E（V5 CR R2 负例）：trailing 包装层含额外非数字内容时不得配对
  const navE = makeNode({ testId: "sidebar-nav-scroll" });
  const rowE = makeNode();
  const primaryE = makeNode({ text: "Agent 观测台", testId: "plugin-sidebar-agent-observatory-observatory" });
  const dirtyWrapE = makeNode({ text: "独立模块 4" });
  const numericE = makeNode({ text: "4" });
  dirtyWrapE.appendChild(numericE);
  rowE.appendChild(primaryE);
  rowE.appendChild(dirtyWrapE);
  navE.appendChild(rowE);

  const itemsE = scanHostGlobalNavItems({
    querySelectorAll: () => [primaryE, numericE],
    contains: (other) => navE.contains(other),
  });
  assert.equal(itemsE.find((item) => item.label === "Agent 观测台")?.badge, null);
  assert.equal(itemsE.some((item) => item.label === "4"), true);
});

test("V5 CR P1-3: 原生端隐藏小队页不误判活跃且跨 hostId 路由严格隔离", async () => {
  const {
    dispatchTeamScreenRoute,
    hasActiveTeamScreen,
    setTeamScreenFocus,
    subscribeTeamScreenRoute,
  } = await import("../client/bots/team-screen-bus");

  const g = globalThis as { location?: unknown };
  const hadLocation = Object.prototype.hasOwnProperty.call(g, "location");
  const prevLocation = g.location;
  delete g.location;

  const receivedA: unknown[] = [];
  const receivedB: unknown[] = [];
  const receivedLegacy: unknown[] = [];
  const tokenB = Symbol("host-b-screen");

  const unsubA = subscribeTeamScreenRoute((next) => receivedA.push(next), { hostId: "host-a" });
  const unsubB = subscribeTeamScreenRoute((next) => receivedB.push(next), { hostId: "host-b", active: false, token: tokenB });
  const unsubLegacy = subscribeTeamScreenRoute((next) => receivedLegacy.push(next));

  try {
    // 原生无 location.pathname 时，绝不凭 listener 存在误判为活跃
    assert.equal(hasActiveTeamScreen("host-a"), false);
    assert.equal(hasActiveTeamScreen("host-b"), false);
    assert.equal(hasActiveTeamScreen(), false);
    assert.equal(dispatchTeamScreenRoute({ teamId: "team-1", tab: "chat" }, { hostId: "host-a" }), false);
    assert.equal(receivedA.length, 0);
    assert.equal(receivedLegacy.length, 0);

    // 显式聚焦 host-b 后，仅 host-b 可就地同步；host-a 不受影响
    setTeamScreenFocus(tokenB, true);
    assert.equal(hasActiveTeamScreen("host-b"), true);
    assert.equal(hasActiveTeamScreen("host-a"), false);
    assert.equal(dispatchTeamScreenRoute({ teamId: "team-b", tab: "graph" }, { hostId: "host-a" }), false);
    assert.equal(dispatchTeamScreenRoute({ teamId: "team-b", tab: "graph" }, { hostId: "host-b" }), true);
    assert.deepEqual(receivedB, [{ teamId: "team-b", tab: "graph" }]);
    assert.equal(receivedA.length, 0);
    assert.equal(receivedLegacy.length, 0);

    setTeamScreenFocus(tokenB, false);
    assert.equal(hasActiveTeamScreen("host-b"), false);

    // Web 端跨 Host 隔离校验
    const webPath = "/h/host-a/plugin/paseo-multi-repo/surface/team-workspace";
    const webA: unknown[] = [];
    const webB: unknown[] = [];
    const unsubWebA = subscribeTeamScreenRoute((next) => webA.push(next), { hostId: "host-a", active: true, platform: "web" });
    const unsubWebB = subscribeTeamScreenRoute((next) => webB.push(next), { hostId: "host-b", active: true, platform: "web" });
    try {
      assert.equal(hasActiveTeamScreen({ hostId: "host-c", pathname: webPath, platform: "web" }), false);
      assert.equal(dispatchTeamScreenRoute({ teamId: "team-w", tab: "members" }, { hostId: "host-a", pathname: webPath, platform: "web" }), true);
      assert.deepEqual(webA, [{ teamId: "team-w", tab: "members" }]);
      assert.equal(webB.length, 0, "不同 hostId 的订阅实例绝不得收到跨宿主广播");
    } finally {
      unsubWebA();
      unsubWebB();
    }
  } finally {
    unsubA();
    unsubB();
    unsubLegacy();
    if (hadLocation) {
      g.location = prevLocation;
    }
  }
});

test("V5 CR P1-4 & P1-6: 小队派发部分成功可恢复重试 + BotConfig 外链拒绝干净捕获", async (t) => {
  const { pathToFileURL } = await import("node:url");
  const { writeFileSync } = await import("node:fs");
  const stubDir = await mkdtemp(join(tmpdir(), "paseo-cr-batch2-stubs-"));
  const writeStub = (name: string, code: string) => {
    const file = join(stubDir, name);
    writeFileSync(file, code, "utf8");
    return pathToFileURL(file).href;
  };
  const reactStub = writeStub(
    "react.ts",
    "export const useEffect = () => {}; export const useMemo = (fn: () => unknown) => fn(); export const useRef = (v: unknown) => ({ current: v }); export const useState = (v: unknown) => [typeof v === 'function' ? v() : v, () => {}]; export default { useEffect, useMemo, useRef, useState };",
  );
  const jsxStub = writeStub(
    "jsx.ts",
    "export const Fragment = Symbol.for('react.fragment'); export const jsx = () => null; export const jsxs = jsx; export const jsxDEV = jsx;",
  );
  const rqStub = writeStub(
    "rq.ts",
    "export const useQuery = () => ({ data: undefined }); export const useQueryClient = () => ({ invalidateQueries: async () => {} });",
  );
  const clientStub = writeStub(
    "client.ts",
    "export const usePaseo = () => ({}); export const useRpc = () => async () => ({});",
  );
  const uiStub = writeStub(
    "ui.ts",
    "export const Icon = () => null; export const Modal = Object.assign(() => null, { Content: () => null }); export const ScrollView = () => null; export const TextInput = () => null; export const useToast = () => ({ show: () => {} });",
  );
  const hooks = registerHooks({
    resolve(specifier, _context, nextResolve) {
      if (specifier === "react") return { url: reactStub, shortCircuit: true };
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") return { url: jsxStub, shortCircuit: true };
      if (specifier === "react-native") return { url: rnStubUrl, shortCircuit: true };
      if (specifier === "@tanstack/react-query") return { url: rqStub, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client") return { url: clientStub, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client/ui") return { url: uiStub, shortCircuit: true };
      return nextResolve(specifier, _context);
    },
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(async () => {
    process.off("unhandledRejection", onUnhandled);
    hooks.deregister();
    await rm(stubDir, { recursive: true, force: true });
  });

  // P1-4: 验证 createAgent 成功 + updateTeam 首次失败重试复用同一 Agent；send 成功 + appendTeamRun 失败重试不重复发消息
  const { executeTeamDispatchTransaction } = await import("../client/bots/TeamWorkspaceScreen");
  let createCalls = 0;
  let updateCalls = 0;
  let sendCalls = 0;
  let appendCalls = 0;
  let failUpdateOnce = true;

  const baseTeam = {
    id: "team-1",
    name: "核心小队",
    mainAgentId: undefined as string | undefined,
    workspaceId: undefined as string | undefined,
    memberBotIds: ["bot-1", "bot-2"],
  };

  const r1 = await executeTeamDispatchTransaction({
    team: baseTeam,
    text: "帮我检查构建",
    pending: null,
    resolveWorkspaceAndCreateAgent: async () => {
      createCalls += 1;
      return { ok: true, agentId: "ag-once", workspaceId: "ws-1" };
    },
    updateTeam: async () => {
      updateCalls += 1;
      if (failUpdateOnce) {
        failUpdateOnce = false;
        throw new Error("rpc timeout");
      }
    },
    sendMessage: async () => { sendCalls += 1; },
    appendTeamRun: async () => { appendCalls += 1; },
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.stage, "bind-team");
  assert.equal(r1.nextPending?.pendingMainAgentId, "ag-once");
  assert.equal(createCalls, 1);
  assert.equal(sendCalls, 0);

  const r2 = await executeTeamDispatchTransaction({
    team: baseTeam,
    text: "帮我检查构建",
    pending: r1.nextPending,
    resolveWorkspaceAndCreateAgent: async () => {
      createCalls += 1;
      return { ok: true, agentId: "ag-dup", workspaceId: "ws-1" };
    },
    updateTeam: async (input) => {
      updateCalls += 1;
      assert.equal(input.mainAgentId, "ag-once", "重试绑定必须复用首次创建的 Agent ID");
    },
    sendMessage: async (agentId) => {
      sendCalls += 1;
      assert.equal(agentId, "ag-once");
    },
    appendTeamRun: async () => { appendCalls += 1; },
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.nextPending, null);
  assert.equal(createCalls, 1, "重试绑定严禁创建第二个 Agent");
  assert.equal(updateCalls, 2);
  assert.equal(sendCalls, 1);
  assert.equal(appendCalls, 1);

  // 场景 2：send 成功后 appendTeamRun 首次失败 -> 返回可重试 append-run 态，重试仅补录不重复发消息
  let send2 = 0;
  let append2 = 0;
  let failAppendOnce = true;
  const boundTeam = { ...baseTeam, mainAgentId: "ag-bound", workspaceId: "ws-1" };
  const s1 = await executeTeamDispatchTransaction({
    team: boundTeam,
    text: "同步进度",
    pending: null,
    resolveWorkspaceAndCreateAgent: async () => { throw new Error("should not create"); },
    updateTeam: async () => { throw new Error("should not bind"); },
    sendMessage: async () => { send2 += 1; },
    appendTeamRun: async () => {
      append2 += 1;
      if (failAppendOnce) {
        failAppendOnce = false;
        throw new Error("disk busy");
      }
    },
  });
  assert.equal(s1.ok, false);
  assert.equal(s1.stage, "append-run");
  assert.equal(s1.nextPending?.pendingRun?.agentId, "ag-bound");
  assert.equal(send2, 1);
  assert.equal(append2, 1);

  const s2 = await executeTeamDispatchTransaction({
    team: boundTeam,
    text: "",
    pending: s1.nextPending,
    resolveWorkspaceAndCreateAgent: async () => { throw new Error("should not create"); },
    updateTeam: async () => { throw new Error("should not bind"); },
    sendMessage: async () => { send2 += 1; },
    appendTeamRun: async () => { append2 += 1; },
  });
  assert.equal(s2.ok, true);
  assert.equal(s2.nextPending, null);
  assert.equal(send2, 1, "重试补录运行记录严禁重复发消息");
  assert.equal(append2, 2);

  // 场景 3（V5 CR R2 P1-4）：createAgent 成功 + updateTeam 成功 + sendMessage 首次失败后，
  // 保持旧 team 快照（mainAgentId 仍为 undefined）携带 nextPending 重试，严禁重复创建或重复绑定
  let create3 = 0;
  let update3 = 0;
  let send3 = 0;
  let append3 = 0;
  let failSendOnce = true;

  const t1 = await executeTeamDispatchTransaction({
    team: baseTeam,
    text: "执行回归排查",
    pending: null,
    resolveWorkspaceAndCreateAgent: async () => {
      create3 += 1;
      return { ok: true, agentId: "ag-send-retry", workspaceId: "ws-retry" };
    },
    updateTeam: async (input) => {
      update3 += 1;
      assert.equal(input.mainAgentId, "ag-send-retry");
    },
    sendMessage: async (agentId) => {
      send3 += 1;
      assert.equal(agentId, "ag-send-retry");
      if (failSendOnce) {
        failSendOnce = false;
        throw new Error("send fail");
      }
    },
    appendTeamRun: async () => {
      append3 += 1;
    },
  });
  assert.equal(t1.ok, false);
  assert.equal(t1.stage, "send-message");
  assert.deepEqual(t1.nextPending, {
    pendingMainAgentId: "ag-send-retry",
    pendingWorkspaceId: "ws-retry",
    bound: true,
  });
  assert.equal(create3, 1);
  assert.equal(update3, 1);
  assert.equal(send3, 1);
  assert.equal(append3, 0);

  const t2 = await executeTeamDispatchTransaction({
    team: baseTeam, // 刻意维持旧快照，mainAgentId 仍为 undefined
    text: "执行回归排查",
    pending: t1.nextPending,
    resolveWorkspaceAndCreateAgent: async () => {
      create3 += 1;
      return { ok: true, agentId: "ag-send-dup", workspaceId: "ws-dup" };
    },
    updateTeam: async () => {
      update3 += 1;
      throw new Error("已绑定状态重试不应重复调用 updateTeam");
    },
    sendMessage: async (agentId, body) => {
      send3 += 1;
      assert.equal(agentId, "ag-send-retry");
      assert.equal(body, "执行回归排查");
    },
    appendTeamRun: async (input) => {
      append3 += 1;
      assert.equal(input.agentId, "ag-send-retry");
      assert.equal(input.workspaceId, "ws-retry");
    },
  });
  assert.equal(t2.ok, true);
  assert.equal(t2.agentId, "ag-send-retry");
  assert.equal(t2.workspaceId, "ws-retry");
  assert.equal(t2.nextPending, null);
  assert.equal(create3, 1, "sendMessage 失败后重试严禁重复 createAgent");
  assert.equal(update3, 1, "sendMessage 失败后重试严禁重复 updateTeam");
  assert.equal(send3, 2);
  assert.equal(append3, 1);

  // P1-6: 验证 openExternalUrl 返回 rejected Promise 与同步抛错均被干净捕获且无 unhandledRejection
  const { openExternalUrlSafely } = await import("../client/bots/BotConfigScreen");
  const errors: string[] = [];
  const rejectedOk = await openExternalUrlSafely(
    () => Promise.reject(new Error("deep link denied")),
    "https://example.invalid/bot",
    (msg) => errors.push(msg),
  );
  assert.equal(rejectedOk, false);
  assert.match(errors[0] ?? "", /deep link denied/);

  const syncThrowOk = await openExternalUrlSafely(
    () => { throw new Error("sync boom"); },
    "https://example.invalid/bot",
    (msg) => errors.push(msg),
  );
  assert.equal(syncThrowOk, false);
  assert.match(errors[1] ?? "", /sync boom/);

  const resolvedOk = await openExternalUrlSafely(
    async () => {},
    "https://example.invalid/bot",
    (msg) => errors.push(msg),
  );
  assert.equal(resolvedOk, true);
  assert.equal(errors.length, 2);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(unhandled.length, 0, "不得产生任何未捕获 Promise 拒绝");
});

test("V5 Batch 3 真机#3 & 1级平铺: buildBotSessionCreateOptions 省略 title，DirectWorkspaceAgentRow flattenSubSessions 禁子会话树且透出后台 running 状态点", async (t) => {
  const { pathToFileURL } = await import("node:url");
  const { writeFileSync } = await import("node:fs");
  const stubDir = await mkdtemp(join(tmpdir(), "paseo-cr-batch3-stubs-"));
  const writeStub = (name: string, code: string) => {
    const file = join(stubDir, name);
    writeFileSync(file, code, "utf8");
    return pathToFileURL(file).href;
  };
  const reactStub = writeStub(
    "react.ts",
    [
      "export const Fragment = Symbol.for('react.fragment');",
      "export const useCallback = <T,>(fn: T): T => fn;",
      "export const useEffect = () => {};",
      "export const useLayoutEffect = () => {};",
      "export const useMemo = <T,>(fn: () => T): T => fn();",
      "export const useRef = <T,>(v: T) => ({ current: v });",
      "export const useState = <T,>(v: T | (() => T)): [T, () => void] => [typeof v === 'function' ? (v as () => T)() : v, () => {}];",
      "export const useSyncExternalStore = <T,>(_sub: unknown, get: () => T): T => get();",
      "export default { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore };",
    ].join("\n"),
  );
  const jsxStub = writeStub(
    "jsx.ts",
    [
      "export const Fragment = Symbol.for('react.fragment');",
      "export function jsx(type: unknown, props: Record<string, unknown> | null, key?: string) { return { type, key: key ?? null, props: props ?? {} }; }",
      "export const jsxs = jsx;",
      "export const jsxDEV = jsx;",
    ].join("\n"),
  );
  const rnExtStub = rnStubUrl;
  const rqStub = writeStub(
    "rq.ts",
    "export const useQuery = () => ({ data: undefined }); export const useQueryClient = () => ({ invalidateQueries: async () => {} });",
  );
  const clientStub = writeStub(
    "client.ts",
    [
      "export const getPaseoClient = () => ({});",
      "export const useAgents = () => [];",
      "export const useHosts = () => [];",
      "export const usePaseo = () => ({});",
      "export const useProjects = () => [];",
      "export const useRpc = () => async () => ({});",
      "export const useSubscription = () => {};",
      "export const useWorkspaces = () => [];",
    ].join("\n"),
  );
  const uiStub = writeStub(
    "ui.ts",
    [
      "export const Icon = function Icon(props: Record<string, unknown>) { return { type: 'Icon', props }; };",
      "export const Modal = Object.assign(function Modal(props: Record<string, unknown>) { return { type: 'Modal', props }; }, { Content: function ModalContent(props: Record<string, unknown>) { return { type: 'ModalContent', props }; } });",
      "export const ScrollView = function ScrollView(props: Record<string, unknown>) { return { type: 'ScrollView', props }; };",
      "export const TextInput = function TextInput(props: Record<string, unknown>) { return { type: 'TextInput', props }; };",
      "export const useToast = () => ({ show: () => {} });",
    ].join("\n"),
  );
  const hooks = registerHooks({
    resolve(specifier, _context, nextResolve) {
      if (specifier === "react") return { url: reactStub, shortCircuit: true };
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") return { url: jsxStub, shortCircuit: true };
      if (specifier === "react-native") return { url: rnExtStub, shortCircuit: true };
      if (specifier === "@tanstack/react-query") return { url: rqStub, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client") return { url: clientStub, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client/ui") return { url: uiStub, shortCircuit: true };
      return nextResolve(specifier, _context);
    },
  });
  t.after(async () => {
    hooks.deregister();
    await rm(stubDir, { recursive: true, force: true });
  });

  const {
    DirectWorkspaceAgentRow,
    RowTrailingStatusOrActions,
    SubAgentBranch,
    buildBotSessionCreateOptions,
    formatBotPanelAgentTitle,
  } = await import("../client/sidebar/MultiRepoSidebar");

  // 1. 新建 Bot 会话参数严格省略 title 字段，交由 Paseo 在首条消息后自动命名
  const createOpts = buildBotSessionCreateOptions("antigravity/gemini-4-neon");
  assert.deepEqual(createOpts, { config: { provider: "antigravity/gemini-4-neon" } });
  assert.equal("title" in createOpts, false, "agents.create 入参严禁包含硬编码 title 字段");
  assert.equal(Object.prototype.hasOwnProperty.call(createOpts, "title"), false);

  // 2. 未命名会话占位文案「新会话」；有标题会话保留纯净标题不拼接 Bot 前缀
  assert.equal(formatBotPanelAgentTitle({ title: null }), "新会话");
  assert.equal(formatBotPanelAgentTitle({ title: "   " }), "新会话");
  assert.equal(formatBotPanelAgentTitle({ title: "排查侧栏折叠" }), "排查侧栏折叠");

  interface VNode {
    type: unknown;
    props: Record<string, unknown>;
  }
  const collectNodes = (root: unknown, out: VNode[] = []): VNode[] => {
    if (root == null || typeof root !== "object") return out;
    if (Array.isArray(root)) {
      for (const item of root) collectNodes(item, out);
      return out;
    }
    const node = root as VNode;
    if ("type" in node && "props" in node) {
      out.push(node);
      const children = node.props.children;
      if (typeof children === "function") {
        collectNodes((children as (s: { pressed: boolean }) => unknown)({ pressed: false }), out);
      } else {
        collectNodes(children, out);
      }
    }
    return out;
  };
  const palette = {
    dark: true,
    background: "#101216",
    surface: "#181B22",
    foreground: "#F3F4F6",
    muted: "#9CA3AF",
    idle: "#6B7280",
    guide: "#2E3440",
    hover: "#1E222A",
    pressed: "#262B36",
    selected: "#232834",
    running: "#5CAAF6",
    warning: "#DB932E",
    danger: "#F7796D",
    success: "#35C264",
    accent: "#4F8EF7",
    accentForeground: "#FFFFFF",
    worktrees: ["#7AA2F7"],
  };
  const makeAgent = (id: string, status: "idle" | "running", title: string | null) => ({
    id,
    hostId: "host-1",
    workspaceId: "ws-bot",
    provider: "antigravity",
    status,
    title,
    cwd: "/tmp/bot",
    parentAgent: null,
    parentAgentId: null,
    createdAt: "2026-12-22T12:00:00.000Z",
    lastActivityAt: "2026-12-22T12:00:00.000Z",
    ref: { kind: "agent" as const, key: `host-1:${id}`, hostId: "host-1", id },
  });
  const childNode = {
    key: "host-1:child-running",
    agent: makeAgent("child-running", "running", "后台派发任务"),
    children: [],
    descendantCount: 0,
    runningDescendantCount: 0,
    effectiveBucket: "running" as const,
  };
  const crossChildNode = {
    key: "host-1:cross-idle",
    agent: makeAgent("cross-idle", "idle", "跨区子会话"),
    children: [],
    descendantCount: 0,
    runningDescendantCount: 0,
    effectiveBucket: "done" as const,
  };
  const parentWithChildren = {
    key: "host-1:bot-root",
    agent: makeAgent("bot-root", "idle", null),
    children: [childNode],
    crossWorkspaceChildren: [
      {
        mountKey: "cross-1",
        node: crossChildNode,
        sourceWorkspace: { id: "ws-other", hostId: "host-1", kind: "local", name: "other", title: null, branch: null, indicator: "done", diffStat: null, directory: "/tmp/other" },
        sourceBadge: { label: "other", isCrossRepo: true },
      },
    ],
    descendantCount: 2,
    runningDescendantCount: 1,
    effectiveBucket: "running" as const,
  };

  // 3. flattenSubSessions={true} + compactInBotPanel={true}：0 折叠箭头、0 子会话树、0 折叠副文案、未命名显示「新会话」、仍透出 running 状态点
  const flatNodes = collectNodes(
    DirectWorkspaceAgentRow({
      node: parentWithChildren as Parameters<typeof DirectWorkspaceAgentRow>[0]["node"],
      last: true,
      botName: "总控调度台",
      expandedParentAgents: { "host-1:bot-root": true },
      activeAgentKey: null,
      compactInBotPanel: true,
      flattenSubSessions: true,
      reserveChevronSlot: false,
      palette,
      onOpenAgent: () => {},
      onArchiveAgent: () => {},
    }),
  );
  assert.equal(
    flatNodes.some((n) => n.props.accessibilityLabel === "折叠下级会话" || n.props.accessibilityLabel === "展开下级会话"),
    false,
    "flattenSubSessions=true 严禁渲染子会话折叠箭头",
  );
  assert.equal(
    flatNodes.some((n) => n.type === SubAgentBranch),
    false,
    "flattenSubSessions=true 严禁渲染任何 SubAgentBranch 子会话树",
  );
  assert.equal(
    flatNodes.some((n) => typeof n.props.children === "string" && n.props.children.includes("已折叠下级会话")),
    false,
    "flattenSubSessions=true 严禁渲染「已折叠下级会话」副文案",
  );
  assert.ok(
    flatNodes.some((n) => n.props.children === "新会话"),
    "未命名 Bot 会话在侧栏必须渲染占位文案「新会话」而非空串或 provider",
  );
  const flatTrailing = flatNodes.find((n) => n.type === RowTrailingStatusOrActions);
  assert.ok(flatTrailing, "必须渲染 RowTrailingStatusOrActions");
  assert.equal(flatTrailing.props.bucket, "running", "flattenSubSessions=true 仍须向上透出后代 running 状态点");

  // 有标题 Bot 会话在 compactInBotPanel 下展示纯净标题（不拼接「总控调度台 · 」）
  const namedFlatNodes = collectNodes(
    DirectWorkspaceAgentRow({
      node: { ...parentWithChildren, agent: makeAgent("bot-named", "idle", "排查线上延迟") } as Parameters<typeof DirectWorkspaceAgentRow>[0]["node"],
      last: true,
      botName: "总控调度台",
      expandedParentAgents: {},
      activeAgentKey: null,
      compactInBotPanel: true,
      flattenSubSessions: true,
      reserveChevronSlot: false,
      palette,
      onOpenAgent: () => {},
      onArchiveAgent: () => {},
    }),
  );
  assert.ok(namedFlatNodes.some((n) => n.props.children === "排查线上延迟"));
  assert.equal(namedFlatNodes.some((n) => typeof n.props.children === "string" && n.props.children.includes("总控调度台 ·")), false);

  // 4. flattenSubSessions={false}（默认项目工作区行为）：保留完整折叠箭头与 SubAgentBranch 子会话树
  const treeNodes = collectNodes(
    DirectWorkspaceAgentRow({
      node: parentWithChildren as Parameters<typeof DirectWorkspaceAgentRow>[0]["node"],
      last: true,
      expandedParentAgents: { "host-1:bot-root": true },
      activeAgentKey: null,
      palette,
      onOpenAgent: () => {},
      onArchiveAgent: () => {},
    }),
  );
  assert.ok(
    treeNodes.some((n) => n.props.accessibilityLabel === "折叠下级会话"),
    "项目区默认 flattenSubSessions=false 必须保留折叠箭头",
  );
  assert.ok(
    treeNodes.some((n) => n.type === SubAgentBranch),
    "项目区默认 flattenSubSessions=false 必须保留 SubAgentBranch 子会话树",
  );
});

test("macOS Electron 交通灯双向避让：rail-only 为 40px 竖栏补 53px 顶距与紧邻顶栏补 38px 左距，全屏/Web/Windows/退出与多实例零残留", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react-native" && context.parentURL?.endsWith("/host-nav-rail.ts")) {
        return { url: rnStubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const {
    MAC_RAIL_HEADER_LEFT_COMPENSATION,
    MAC_RAIL_TOP_INSET,
    MAC_TRAFFIC_LIGHTS_ATTR,
    RAIL_HEADER_INSET_ATTR,
    RAIL_HEADER_LEFT_INSET_VAR,
    SIDEBAR_SHELL_MODE_ATTR,
    UNIFIED_HOST_NAV_HIDE_RULE,
    createHostNavRailController,
    detectNativeMacDesktop,
  } = await import("../client/sidebar/host-nav-rail");

  // 1. 静态规则断言：同时包含 40px 竖栏纵向避让（53px）与右侧主区顶栏横向补差（默认 38px）
  assert.equal(MAC_RAIL_TOP_INSET, 53);
  assert.equal(MAC_RAIL_HEADER_LEFT_COMPENSATION, 38);
  assert.match(
    UNIFIED_HOST_NAV_HIDE_RULE,
    new RegExp(
      `html\\[${MAC_TRAFFIC_LIGHTS_ATTR}="true"\\]\\s*\\[${SIDEBAR_SHELL_MODE_ATTR}="rail-only"\\][^\\n]*\\[data-testid="global-nav-icon-rail"\\]\\s*\\{\\s*padding-top:\\s*53px\\s*!important;\\s*\\}`,
    ),
  );
  assert.match(
    UNIFIED_HOST_NAV_HIDE_RULE,
    new RegExp(
      `html\\[${MAC_TRAFFIC_LIGHTS_ATTR}="true"\\]\\s*\\[${RAIL_HEADER_INSET_ATTR}="true"\\]\\s*>\\s*div\\s*>\\s*div\\s*>\\s*div:last-child\\s*>\\s*div:first-child\\s*\\{\\s*padding-left:\\s*var\\(${RAIL_HEADER_LEFT_INSET_VAR},\\s*38px\\)\\s*!important;\\s*\\}`,
    ),
  );

  // 2. 平台识别：仅 native-mac（或无 chromeMode 时的 darwin）返回 true
  assert.equal(detectNativeMacDesktop(undefined), false);
  assert.equal(detectNativeMacDesktop({}), false);
  assert.equal(detectNativeMacDesktop({ paseoDesktop: { windowChromeMode: "custom-windows", platform: "win32" } }), false);
  assert.equal(detectNativeMacDesktop({ paseoDesktop: { windowChromeMode: "custom-linux", platform: "linux" } }), false);
  assert.equal(detectNativeMacDesktop({ paseoDesktop: { windowChromeMode: "native-mac", platform: "darwin" } }), true);
  assert.equal(detectNativeMacDesktop({ paseoDesktop: { platform: "darwin" } }), true);

  interface FakeEl {
    tagName: string;
    parentElement: FakeEl | null;
    previousElementSibling: FakeEl | null;
    children: FakeEl[];
    style: {
      width: string | undefined;
      getPropertyValue(name: string): string;
      setProperty(name: string, value: string): void;
      removeProperty(name: string): void;
    };
    offsetWidth: number | undefined;
    attrs: Map<string, string>;
    vars: Map<string, string>;
    left: number | undefined;
    getBoundingClientRect(): { width: number; height: number; left?: number };
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    appendChild(child: FakeEl): FakeEl;
    contains(other: unknown): boolean;
    querySelector(selector: string): FakeEl | null;
  }

  const makeEl = (opts: { testId?: string; width?: number; left?: number } = {}): FakeEl => {
    const attrs = new Map<string, string>();
    const vars = new Map<string, string>();
    const children: FakeEl[] = [];
    const node: FakeEl = {
      tagName: "DIV",
      parentElement: null,
      previousElementSibling: null,
      children,
      style: {
        width: opts.width ? `${opts.width}px` : undefined,
        getPropertyValue: (name: string) => vars.get(name) ?? "",
        setProperty: (name: string, value: string) => { vars.set(name, value); },
        removeProperty: (name: string) => { vars.delete(name); },
      },
      offsetWidth: opts.width,
      attrs,
      vars,
      left: opts.left,
      getBoundingClientRect: () => ({ width: opts.width ?? 0, height: 45, ...(node.left !== undefined ? { left: node.left } : {}) }),
      getAttribute: (name: string) => (name === "data-testid" ? opts.testId ?? attrs.get(name) ?? null : attrs.get(name) ?? null),
      setAttribute: (name: string, value: string) => { attrs.set(name, value); },
      removeAttribute: (name: string) => { attrs.delete(name); },
      appendChild(child: FakeEl) {
        child.parentElement = node;
        children.push(child);
        return child;
      },
      contains(other: unknown): boolean {
        if (other === node) return true;
        return children.some((child) => child.contains(other));
      },
      querySelector(selector: string): FakeEl | null {
        for (const child of children) {
          const tid = child.getAttribute("data-testid");
          if (tid && selector === `[data-testid="${tid}"]`) return child;
          const nested = child.querySelector(selector);
          if (nested) return nested;
        }
        return null;
      },
    };
    return node;
  };

  const makeFixture = (paseoDesktop?: {
    windowChromeMode?: string;
    platform?: string;
    isFullscreen?: () => Promise<boolean>;
    onResized?: (cb: () => void) => Promise<() => void>;
  }) => {
    const shellEl = makeEl({ width: 319 });
    const railEl = makeEl({ testId: "global-nav-icon-rail", width: 40 });
    const navEl = makeEl({ testId: "sidebar-nav-scroll" });
    shellEl.appendChild(railEl);
    const handleEl = makeEl({ testId: "left-sidebar-resize-handle" });
    handleEl.previousElementSibling = shellEl;
    // 左侧紧邻 40px 竖栏的 Work Hub 顶栏（left=40 -> 补差 38px）
    const primaryHeader = makeEl({ testId: "composer-dock-header", width: 900, left: 40 });
    // 右侧分屏顶栏（left=620 >= 78 -> 不应施加避让）
    const rightSplitHeader = makeEl({ testId: "composer-dock-header", width: 500, left: 620 });
    // 宿主自折叠时贴左顶栏（left=0 <= 10 -> 宿主已自避让，不应叠加）
    const collapsedHeader = makeEl({ testId: "composer-dock-header", width: 900, left: 0 });
    const headers = [primaryHeader, rightSplitHeader, collapsedHeader];
    const allNodes = [shellEl, railEl, navEl, ...headers];
    const styles = new Map<string, { id: string; textContent: string; remove(): void }>();
    const htmlAttrs = new Map<string, string>();
    const resizeListeners = new Set<() => void>();
    const doc = {
      documentElement: {
        getAttribute: (name: string) => htmlAttrs.get(name) ?? null,
        setAttribute: (name: string, value: string) => { htmlAttrs.set(name, value); },
        removeAttribute: (name: string) => { htmlAttrs.delete(name); },
      },
      head: {
        appendChild: (s: { id: string; textContent: string; remove(): void }) => { styles.set(s.id, s); },
      },
      body: {
        querySelector: (selector: string) => {
          if (selector === '[data-testid="sidebar-nav-scroll"]') return navEl;
          if (selector === '[data-testid="global-nav-icon-rail"]') return railEl;
          if (selector === '[data-testid="left-sidebar-resize-handle"]') return handleEl;
          return null;
        },
        querySelectorAll: (selector: string) => {
          if (selector === '[data-testid="composer-dock-header"]') return headers;
          if (selector === `[${SIDEBAR_SHELL_MODE_ATTR}]`) return allNodes.filter((n) => n.attrs.has(SIDEBAR_SHELL_MODE_ATTR));
          if (selector === `[${RAIL_HEADER_INSET_ATTR}]`) return allNodes.filter((n) => n.attrs.has(RAIL_HEADER_INSET_ATTR));
          return [];
        },
      },
      defaultView: {
        location: { pathname: "/h/srv_1/plugin/melos-hub/surface/melos-board" },
        paseoDesktop: paseoDesktop
          ? {
              windowChromeMode: paseoDesktop.windowChromeMode,
              platform: paseoDesktop.platform,
              window: {
                getCurrentWindow: () => ({
                  isFullscreen: paseoDesktop.isFullscreen,
                  onResized: paseoDesktop.onResized,
                }),
              },
            }
          : undefined,
        addEventListener: (type: string, fn: () => void) => {
          if (type === "resize") resizeListeners.add(fn);
        },
        removeEventListener: (type: string, fn: () => void) => {
          if (type === "resize") resizeListeners.delete(fn);
        },
      },
      getElementById: (id: string) => styles.get(id) ?? null,
      createElement: () => {
        const node = { id: "", textContent: "", remove: () => { styles.delete(node.id); } };
        return node;
      },
    };
    return { doc, htmlAttrs, primaryHeader, rightSplitHeader, collapsedHeader, resizeListeners, styles };
  };

  // 3. macOS Electron 非全屏态：仅给 left=40 的主顶栏补 38px，全屏时撤回，退出全屏恢复，卸载零残留
  let fullscreenState = false;
  const desktopResizeCbs: Array<() => void> = [];
  let unsubCalled = 0;
  const macFx = makeFixture({
    windowChromeMode: "native-mac",
    platform: "darwin",
    isFullscreen: async () => fullscreenState,
    onResized: async (cb) => {
      desktopResizeCbs.push(cb);
      return () => { unsubCalled += 1; };
    },
  });
  const macCtrl = createHostNavRailController({
    enabled: true,
    shellMode: "rail-only",
    doc: macFx.doc,
    onItemsChange: () => {},
  });
  await Promise.resolve();
  assert.equal(macFx.htmlAttrs.get(MAC_TRAFFIC_LIGHTS_ATTR), "true");
  assert.equal(macFx.primaryHeader.attrs.get(RAIL_HEADER_INSET_ATTR), "true");
  assert.equal(macFx.primaryHeader.vars.get(RAIL_HEADER_LEFT_INSET_VAR), "38px");
  assert.equal(macFx.rightSplitHeader.attrs.has(RAIL_HEADER_INSET_ATTR), false);
  assert.equal(macFx.collapsedHeader.attrs.has(RAIL_HEADER_INSET_ATTR), false);

  // 模拟进入 macOS 全屏：交通灯消失，自动移除 html 标记与顶栏补差
  fullscreenState = true;
  for (const cb of desktopResizeCbs) cb();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(macFx.htmlAttrs.has(MAC_TRAFFIC_LIGHTS_ATTR), false);
  assert.equal(macFx.primaryHeader.attrs.has(RAIL_HEADER_INSET_ATTR), false);
  assert.equal(macFx.primaryHeader.vars.has(RAIL_HEADER_LEFT_INSET_VAR), false);

  // 模拟退出全屏：重新生效
  fullscreenState = false;
  for (const cb of desktopResizeCbs) cb();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(macFx.htmlAttrs.get(MAC_TRAFFIC_LIGHTS_ATTR), "true");
  assert.equal(macFx.primaryHeader.attrs.get(RAIL_HEADER_INSET_ATTR), "true");
  assert.equal(macFx.primaryHeader.vars.get(RAIL_HEADER_LEFT_INSET_VAR), "38px");

  // 切回 expanded 模式：保留 macOS 环境标记，但立即撤回主顶栏横向补差
  macCtrl.sync({ hideHostNav: true, shellMode: "expanded" });
  assert.equal(macFx.primaryHeader.attrs.has(RAIL_HEADER_INSET_ATTR), false);
  assert.equal(macFx.primaryHeader.vars.has(RAIL_HEADER_LEFT_INSET_VAR), false);

  // 重新切回 rail-only 并验证多实例共享生命周期与 dispose 零残留
  macCtrl.sync({ hideHostNav: true, shellMode: "rail-only" });
  const macCtrlB = createHostNavRailController({
    enabled: true,
    shellMode: "rail-only",
    doc: macFx.doc,
    onItemsChange: () => {},
  });
  await Promise.resolve();
  macCtrl.dispose();
  assert.equal(unsubCalled, 1);
  assert.equal(macFx.primaryHeader.attrs.get(RAIL_HEADER_INSET_ATTR), "true");
  macCtrlB.dispose();
  assert.equal(macFx.primaryHeader.attrs.has(RAIL_HEADER_INSET_ATTR), false);
  assert.equal(macFx.primaryHeader.vars.has(RAIL_HEADER_LEFT_INSET_VAR), false);
  assert.equal(macFx.htmlAttrs.size, 0);
  assert.equal(macFx.styles.size, 0);
  assert.equal(macFx.resizeListeners.size, 0);

  // 4. Chrome Web 与 Windows Electron：绝不写入 macOS 交通灯标记与顶栏补差
  const webFx = makeFixture(undefined);
  const webCtrl = createHostNavRailController({ enabled: true, shellMode: "rail-only", doc: webFx.doc, onItemsChange: () => {} });
  assert.equal(webFx.htmlAttrs.has(MAC_TRAFFIC_LIGHTS_ATTR), false);
  assert.equal(webFx.primaryHeader.attrs.has(RAIL_HEADER_INSET_ATTR), false);
  webCtrl.dispose();

  const winFx = makeFixture({ windowChromeMode: "custom-windows", platform: "win32" });
  const winCtrl = createHostNavRailController({ enabled: true, shellMode: "rail-only", doc: winFx.doc, onItemsChange: () => {} });
  assert.equal(winFx.htmlAttrs.has(MAC_TRAFFIC_LIGHTS_ATTR), false);
  assert.equal(winFx.primaryHeader.attrs.has(RAIL_HEADER_INSET_ATTR), false);
  winCtrl.dispose();
});