import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";
import type { ReactNode } from "react";
import {
  createLocalBot,
  loadBotsAndTeamsSnapshot,
  updateBotEntry,
} from "../server/bots-teams-store";
import {
  buildEffectiveBotsAndSessions,
  collectManagedBotWorkspaceDirs,
  isLocalManagedBotWorkspace,
  resolveBotFullConfigTarget,
  sortBotsWithPinnedSystem,
  type BotOwnedSessionsBucket,
  type BotSessionItem,
} from "../client/sidebar/bots-teams-model";
import type { BotEntry } from "../shared/bots-teams";
import type { AgentLike, AgentTreeNode, UnifiedWorkspaceEntry, WorkspaceLike } from "../client/sidebar/sidebar-model";

const testStubDir = mkdtempSync(join(tmpdir(), "paseo-bots-ui-stubs-"));
const writeTopLevelStub = (name: string, content: string) => {
  const filePath = join(testStubDir, name);
  writeFileSync(filePath, content, "utf8");
  return pathToFileURL(filePath).href;
};
const stateSlotsKey = "__PASEO_BOTS_UI_STATE_SLOTS__";
const stateCursorKey = "__PASEO_BOTS_UI_STATE_CURSOR__";
const reactStubUrl = writeTopLevelStub(
  "react-stub.ts",
  [
    "const g = globalThis as Record<string, any>;",
    "export function useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {",
    `  const slots = (g[${JSON.stringify(stateSlotsKey)}] ??= []) as any[];`,
    `  const idx = ((g[${JSON.stringify(stateCursorKey)}] ??= 0) as number);`,
    `  g[${JSON.stringify(stateCursorKey)}] = idx + 1;`,
    "  if (!(idx in slots)) slots[idx] = typeof init === 'function' ? (init as () => T)() : init;",
    "  const setState = (next: T | ((prev: T) => T)) => {",
    "    slots[idx] = typeof next === 'function' ? (next as (prev: T) => T)(slots[idx]) : next;",
    "  };",
    "  return [slots[idx] as T, setState];",
    "}",
    "export default { useState };",
  ].join("\n"),
);
const jsxRuntimeUrl = writeTopLevelStub(
  "jsx-runtime-stub.ts",
  [
    "export const Fragment = Symbol.for('react.fragment');",
    "export function jsx(type: unknown, props: Record<string, unknown> | null, key?: string) {",
    "  return { type, key: key ?? null, props: props ?? {} };",
    "}",
    "export const jsxs = jsx;",
    "export const jsxDEV = jsx;",
  ].join("\n"),
);
// 统一 react-native stub（覆盖 host-nav-rail 与 BotsAndTeamsSidebarSection），避免 Node CJS pathCache 复用裁剪版 stub
const rnUnifiedStubUrl = writeTopLevelStub(
  "rn-stub.ts",
  [
    "export const Platform = { get OS(): 'web' | 'ios' | 'android' { return ((globalThis as any).__PASEO_TEST_PLATFORM_OS__ ?? 'web'); } };",
    "export const Linking = { async openURL(url: string) { (globalThis as any).__PASEO_TEST_OPENED_URLS__?.push(url); } };",
    "export const Pressable = function Pressable(props: Record<string, unknown>) { return { type: 'Pressable', props }; };",
    "export const Text = function Text(props: Record<string, unknown>) { return { type: 'Text', props }; };",
    "export const View = function View(props: Record<string, unknown>) { return { type: 'View', props }; };",
    "export const StyleSheet = { create: <T,>(s: T): T => s };",
    "export const Animated = { Value: class { constructor(public v: number) {} interpolate() { return 0; } }, View: 'AnimatedView', loop: () => ({ start() {}, stop() {} }), timing: () => ({}) };",
    "export const Easing = { linear: () => 0 };",
  ].join("\n"),
);
const uiStubUrl = writeTopLevelStub(
  "ui-stub.ts",
  "export const Icon = function Icon(props: Record<string, unknown>) { return { type: 'Icon', props }; };\n",
);
const hooks = registerHooks({
  resolve(specifier, _context, nextResolve) {
    if (specifier === "react-native") return { url: rnUnifiedStubUrl, shortCircuit: true };
    if (specifier === "react") return { url: reactStubUrl, shortCircuit: true };
    if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
      return { url: jsxRuntimeUrl, shortCircuit: true };
    }
    if (specifier === "@getpaseo/plugin/client/ui") return { url: uiStubUrl, shortCircuit: true };
    return nextResolve(specifier, _context);
  },
});
after(async () => {
  hooks.deregister();
  await rm(testStubDir, { recursive: true, force: true });
});

test("Bots 聚合存储：直连 paseo-bots、停读 personal-assistants、异常显性失败、ENOENT 本地回退与旧 bots-teams.json 兼容", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-bots-teams-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  try {
    process.env.PASEO_HOME = fakeHome;
    const pbDir = join(fakeHome, "plugin-settings", "paseo-bots");
    const paDir = join(fakeHome, "plugin-data", "personal-assistants");
    await mkdir(pbDir, { recursive: true });
    await mkdir(paDir, { recursive: true });

    const pbDoc = {
      version: 3,
      values: {
        bots: [
          {
            id: "bot-dispatcher01",
            name: "总控调度台",
            title: "研发总控调度台",
            soul: "负责统一任务分流",
            avatar: { seed: "bot-dispatcher01" },
            provider: "antigravity",
            model: "gemini-4-neon",
            pinned: true,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            apiKey: "sk-secret-must-never-leak",
          },
          {
            id: "bot-archived",
            name: "已归档机器人",
            avatar: { seed: "bot-archived" },
            provider: "antigravity",
            archived: true,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
        history: [{ botId: "bot-dispatcher01", at: "2026-12-01T00:00:00.000Z", snapshot: { id: "bot-dispatcher01" } }],
        ui: { chatSort: "activity", listWidth: 340 },
        library: { skills: [{ id: "skill-1" }], mcpServers: [] },
        groups: [{ id: "grp-1", name: "老插件小队", leadId: "bot-dispatcher01", memberIds: ["bot-dispatcher01"] }],
        defaults: { provider: "antigravity", model: "gemini-4-neon" },
        bookmarks: [{ id: "bm-1" }],
      },
    };
    const pbJson = JSON.stringify(pbDoc, null, 2);
    const paAssistantsJson = JSON.stringify(
      [
        {
          id: "pa-dispatcher-uuid",
          name: "总控调度台",
          role: "主调度助手",
          primary: true,
          color: "#4F8EF7",
          privateMcp: { secretToken: "tok_top_secret" },
        },
        {
          id: "pa-qa-uuid",
          name: "QA Agent",
          role: "自动化回归验证",
          color: "#2F9E66",
        },
      ],
      null,
      2,
    );

    const pbPath = join(pbDir, "bots.json");
    const paPath = join(paDir, "assistants.json");
    await writeFile(pbPath, pbJson, "utf8");
    await writeFile(paPath, paAssistantsJson, "utf8");

    // 1. 不再读取 personal-assistants/assistants.json，仅聚合 paseo-bots 且严禁透传敏感字段
    const snap1 = await loadBotsAndTeamsSnapshot();
    assert.equal(snap1.sourcesDetected.paseoBots, true);
    assert.equal(snap1.sourcesDetected.localStore, false);
    assert.equal(snap1.bots.length, 1, "已归档 Bot 必须过滤且已停用的 personal-assistants 绝不得被聚合");
    assert.equal(snap1.bots.some((b) => b.name === "QA Agent"), false, "不得读取 personal-assistants 中的 Bot");
    const dispatcher = snap1.bots[0]!;
    assert.equal(dispatcher.id, "bot-dispatcher01");
    assert.equal(dispatcher.paseoBotsId, "bot-dispatcher01");
    assert.equal(dispatcher.isSystem, true);
    const serialized = JSON.stringify(snap1);
    assert.ok(!serialized.includes("sk-secret-must-never-leak"), "严禁透传外部 apiKey");
    assert.ok(!serialized.includes("tok_top_secret"), "严禁透传已停用插件敏感凭据");

    // 2. 修改聚合外部 Bot 仅写本地 override，绝不篡改外部插件文件
    const { bot: updatedDispatcher } = await updateBotEntry({
      id: dispatcher.id,
      subtitle: "自动派发任务（已定制）",
    });
    assert.equal(updatedDispatcher.subtitle, "自动派发任务（已定制）");
    assert.equal(await readFile(pbPath, "utf8"), pbJson, "updateBotEntry 不得改写 paseo-bots 文件");
    assert.equal(await readFile(paPath, "utf8"), paAssistantsJson, "personal-assistants 文件原样不动");

    // 3. 存在 paseo-bots/bots.json 时，新建 Bot 直写 @oliexe/paseo-bots v3 结构 + 初始化家目录 + 0600 权限
    const { bot: crBot, snapshot: snapAfterCreate } = await createLocalBot({
      name: "CR Reviewer",
      subtitle: "代码审查",
      instructions: "严格执行最小 diff 审查",
      accentColor: "#D97706",
      pinned: true,
    });
    assert.equal(crBot.source, "paseo-bots");
    assert.equal(crBot.paseoBotsId, crBot.id);
    assert.match(crBot.id, /^bot-[a-z0-9]+$/);
    const expectedBotHome = join(fakeHome, "plugin-data", "paseo-bots", "shared", "Bots", crBot.id);
    assert.equal(crBot.workspaceDir, expectedBotHome);
    assert.equal((await stat(join(expectedBotHome, "memory", "log"))).isDirectory(), true, "必须初始化 memory/log/");
    const memoryStat = await stat(join(expectedBotHome, "MEMORY.md"));
    assert.equal(memoryStat.isFile(), true, "必须初始化 MEMORY.md");
    assert.equal(memoryStat.mode & 0o777, 0o600, "MEMORY.md 权限必须为 0600");
    assert.equal((await stat(pbPath)).mode & 0o777, 0o600, "bots.json 权限必须为 0600");

    const persistedPb = JSON.parse(await readFile(pbPath, "utf8")) as {
      version: number;
      values: Record<string, unknown> & { bots: Array<Record<string, unknown>> };
    };
    assert.equal(persistedPb.version, 3, "必须原样保留顶层 version");
    assert.deepEqual(persistedPb.values.history, pbDoc.values.history, "必须原样保留 history");
    assert.deepEqual(persistedPb.values.ui, pbDoc.values.ui, "必须原样保留 ui");
    assert.deepEqual(persistedPb.values.library, pbDoc.values.library, "必须原样保留 library");
    assert.deepEqual(persistedPb.values.groups, pbDoc.values.groups, "必须原样保留 groups");
    assert.deepEqual(persistedPb.values.defaults, pbDoc.values.defaults, "必须原样保留 defaults");
    assert.deepEqual(persistedPb.values.bookmarks, pbDoc.values.bookmarks, "必须原样保留 bookmarks");
    assert.equal(persistedPb.values.bots.length, 3, "已有 Bot（含已归档）必须完整保留并追加新 Bot");
    const rawNewBot = persistedPb.values.bots.find((b) => b.id === crBot.id)!;
    assert.ok(rawNewBot);
    assert.equal(rawNewBot.name, "CR Reviewer");
    assert.equal(rawNewBot.title, "代码审查");
    assert.equal(rawNewBot.description, "");
    assert.equal(rawNewBot.soul, "严格执行最小 diff 审查");
    assert.deepEqual(rawNewBot.avatar, {
      seed: crBot.id,
      style: "sprout",
      palette: null,
      shape: "rounded",
      imageUrl: null,
    });
    assert.equal(rawNewBot.hostId, null);
    assert.equal(rawNewBot.provider, "antigravity");
    assert.equal(rawNewBot.model, "gemini-4-neon");
    assert.equal(rawNewBot.modeId, "full-access");
    assert.equal(rawNewBot.thinkingOptionId, "high");
    assert.equal(rawNewBot.memory, true);
    assert.deepEqual(rawNewBot.mcpServerIds, []);
    assert.deepEqual(rawNewBot.alwaysAllow, []);
    assert.deepEqual(rawNewBot.skillIds, []);
    assert.deepEqual(rawNewBot.apps, []);
    assert.deepEqual(rawNewBot.appRules, {});
    assert.deepEqual(rawNewBot.voice, { name: null, readReplies: false });
    assert.equal(rawNewBot.contactBots, "allow");
    assert.deepEqual(rawNewBot.routines, []);
    assert.deepEqual(rawNewBot.playbooks, []);
    assert.equal(rawNewBot.cwd, null);
    assert.equal(rawNewBot.chatWorkspace, "background");
    assert.equal(rawNewBot.notify, "chats");
    assert.equal(rawNewBot.pinned, true);
    assert.equal(rawNewBot.archived, false);
    assert.equal(typeof rawNewBot.createdAt, "string");
    assert.equal(rawNewBot.createdAt, rawNewBot.updatedAt);
    assert.ok(snapAfterCreate.bots.some((b) => b.id === crBot.id && b.source === "paseo-bots"));

    // 新建的 paseo-bots Bot 跳转「进入机器人完整配置页」
    const newBotConfigTarget = resolveBotFullConfigTarget(crBot, "srv_local");
    assert.equal(newBotConfigTarget.kind, "external-paseo-url");
    assert.ok(newBotConfigTarget.url.includes(`/plugin/paseo-bots/surface/bot-settings?botId=${crBot.id}`));

    // 4. 扁平无 values 包装夹具：原样保留顶层非 bots 字段并追加新 Bot
    const flatHome = await mkdtemp(join(tmpdir(), "paseo-bots-flat-"));
    try {
      const flatPbPath = join(flatHome, "plugin-settings", "paseo-bots", "bots.json");
      await mkdir(dirname(flatPbPath), { recursive: true });
      await writeFile(flatPbPath, JSON.stringify({ bots: [], customMeta: { keep: true } }), "utf8");
      const { bot: flatBot } = await createLocalBot({ name: "Flat Bot" }, { paseoHome: flatHome });
      assert.equal(flatBot.source, "paseo-bots");
      const flatAfter = JSON.parse(await readFile(flatPbPath, "utf8")) as {
        bots: Array<{ id: string }>;
        customMeta: { keep: boolean };
      };
      assert.deepEqual(flatAfter.customMeta, { keep: true });
      assert.equal(flatAfter.bots.length, 1);
      assert.equal(flatAfter.bots[0]!.id, flatBot.id);
    } finally {
      await rm(flatHome, { recursive: true, force: true });
    }

    // 5. 负例：paseo-bots/bots.json 存在但 JSON 损坏或结构非法时显性报错且绝不覆写原文件
    const corruptHome = await mkdtemp(join(tmpdir(), "paseo-bots-corrupt-"));
    try {
      const corruptPath = join(corruptHome, "plugin-settings", "paseo-bots", "bots.json");
      await mkdir(dirname(corruptPath), { recursive: true });
      const brokenText = "{ broken json";
      await writeFile(corruptPath, brokenText, "utf8");
      await assert.rejects(
        () => createLocalBot({ name: "Should Fail" }, { paseoHome: corruptHome }),
        /JSON 损坏/,
      );
      assert.equal(await readFile(corruptPath, "utf8"), brokenText, "损坏文件绝不得被覆写");

      const invalidStructText = JSON.stringify({ version: 3, values: { bots: "not-an-array" } });
      await writeFile(corruptPath, invalidStructText, "utf8");
      await assert.rejects(
        () => createLocalBot({ name: "Should Fail Struct" }, { paseoHome: corruptHome }),
        /结构非法/,
      );
      assert.equal(await readFile(corruptPath, "utf8"), invalidStructText, "结构非法文件绝不得被覆写");
    } finally {
      await rm(corruptHome, { recursive: true, force: true });
    }

    // 6. 干净隔离 PASEO_HOME（无 paseo-bots/bots.json）：走本地 bots-teams.json 回退并兼容历史 teams/runs 字段
    const emptyHome = await mkdtemp(join(tmpdir(), "paseo-bots-empty-"));
    try {
      const emptySnap = await loadBotsAndTeamsSnapshot({ paseoHome: emptyHome });
      const defaultDispatcher = emptySnap.bots.find((b) => b.id === "bot-system-dispatcher");
      assert.ok(defaultDispatcher && defaultDispatcher.isSystem, "空 PASEO_HOME 必须提供默认置顶总控调度台");
      assert.equal(
        defaultDispatcher.workspaceDir,
        join(emptyHome, "plugin-data", "paseo-multi-repo", "bots", "bot-system-dispatcher"),
      );
      assert.equal((await stat(defaultDispatcher.workspaceDir!)).isDirectory(), true);

      const { bot: fallbackBot } = await createLocalBot(
        { name: "Local Fallback Bot", subtitle: "本地回退" },
        { paseoHome: emptyHome },
      );
      assert.equal(fallbackBot.source, "local");
      assert.equal(
        fallbackBot.workspaceDir,
        join(emptyHome, "plugin-data", "paseo-multi-repo", "bots", fallbackBot.id),
      );

      // 注入含旧版 teams / runs 字段的 bots-teams.json，验证向后兼容不崩溃且保留 bots 与 botOverrides
      const legacyStorePath = join(emptyHome, "plugin-data", "paseo-multi-repo", "bots-teams.json");
      await writeFile(
        legacyStorePath,
        JSON.stringify({
          version: 1,
          bots: [fallbackBot],
          teams: [{ id: "legacy-team-1", name: "历史小队", memberBotIds: [fallbackBot.id] }],
          runs: [{ id: "legacy-run-1", teamId: "legacy-team-1", title: "历史运行", startedAt: "2026-12-01T00:00:00.000Z" }],
          botOverrides: { [fallbackBot.id]: { subtitle: "历史覆盖保留" } },
        }),
        "utf8",
      );
      const legacySnap = await loadBotsAndTeamsSnapshot({ paseoHome: emptyHome });
      const loadedLegacyBot = legacySnap.bots.find((b) => b.id === fallbackBot.id);
      assert.ok(loadedLegacyBot, "读取历史 bots-teams.json 必须保留既有 bots");
      assert.equal(loadedLegacyBot.subtitle, "历史覆盖保留", "读取历史 bots-teams.json 必须保留 botOverrides");
    } finally {
      await rm(emptyHome, { recursive: true, force: true });
    }
  } finally {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("R1 P1 回归：paseo-bots/bots.json 含非法 Bot 元素或非对象元素时显性失败、不覆写原文件且不创建新家目录", async () => {
  const validExistingBot = {
    id: "bot-valid-01",
    name: "Valid Existing",
    avatar: { seed: "bot-valid-01" },
    provider: "antigravity",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const cases = [
    {
      label: "空对象缺失 v3 BotSchema 必填字段",
      doc: { version: 3, values: { bots: [{}] } },
      expectedPattern: /结构非法[\s\S]*bots\[0\][\s\S]*id[\s\S]*name[\s\S]*avatar[\s\S]*provider[\s\S]*createdAt[\s\S]*updatedAt/,
    },
    {
      label: "数组含非对象元素（紧随合法元素之后）",
      doc: { version: 3, values: { bots: [validExistingBot, "not-an-object"] } },
      expectedPattern: /结构非法[\s\S]*bots\[1\][\s\S]*\(根元素\)/,
    },
    {
      label: "数组含可选字段类型损坏元素",
      doc: { version: 3, values: { bots: [{ ...validExistingBot, archived: "yes" }] } },
      expectedPattern: /结构非法[\s\S]*bots\[0\][\s\S]*archived/,
    },
  ];

  for (const item of cases) {
    const tempHome = await mkdtemp(join(tmpdir(), "paseo-bots-malformed-item-"));
    try {
      const pbPath = join(tempHome, "plugin-settings", "paseo-bots", "bots.json");
      const botsDataRoot = join(tempHome, "plugin-data", "paseo-bots", "shared", "Bots");
      await mkdir(dirname(pbPath), { recursive: true });
      const originalRaw = Buffer.from(JSON.stringify(item.doc, null, 2), "utf8");
      await writeFile(pbPath, originalRaw);

      await assert.rejects(
        () => createLocalBot({ name: "Must Not Persist" }, { paseoHome: tempHome }),
        item.expectedPattern,
        item.label,
      );
      const afterRaw = await readFile(pbPath);
      assert.equal(Buffer.compare(afterRaw, originalRaw), 0, `${item.label}：原 bots.json 字节必须原样未改`);
      await assert.rejects(
        () => stat(botsDataRoot),
        (err: NodeJS.ErrnoException) => err.code === "ENOENT",
        `${item.label}：不得在 plugin-data/paseo-bots/shared/Bots/ 下创建新目录`,
      );
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  }
});

test("V4 Bots 会话归属模型：.paseo-chat 100% 无损归属总控调度台、多会话独立归属目标 Bot、工作区消费侧过滤", () => {
  const bots: BotEntry[] = [
    {
      id: "bot-local-cr",
      name: "CR Reviewer",
      subtitle: "代码审查",
      instructions: "",
      accentColor: "#D97706",
      badgeText: "CR",
      pinned: false,
      isSystem: false,
      archived: false,
      source: "local",
      workspaceDir: "/tmp/paseo-home/plugin-data/paseo-multi-repo/bots/bot-local-cr",
      createdAt: "",
      updatedAt: "",
    },
    {
      id: "bot-dispatcher01",
      name: "总控调度台",
      subtitle: "自动派发任务",
      instructions: "",
      accentColor: "#4F8EF7",
      badgeText: "总控",
      pinned: true,
      isSystem: true,
      archived: false,
      source: "paseo-bots",
      paseoBotsId: "bot-dispatcher01",
      workspaceDir: "/tmp/paseo-home/plugin-data/paseo-bots/shared/Bots/bot-dispatcher01",
      createdAt: "",
      updatedAt: "",
    },
  ];

  const sorted = sortBotsWithPinnedSystem(bots);
  assert.equal(sorted[0]!.id, "bot-dispatcher01", "置顶系统 Bot 总控调度台必须排在首位");

  const mkNode = (id: string, title: string, status: AgentLike["status"], wsId: string): AgentTreeNode<AgentLike> => ({
    key: `host-1:${id}`,
    agent: {
      id,
      hostId: "host-1",
      workspaceId: wsId,
      provider: "antigravity",
      status,
      title,
      cwd: "/tmp/cwd",
      parentAgent: null,
      parentAgentId: null,
    },
    children: [],
    descendantCount: 0,
    runningDescendantCount: 0,
    effectiveBucket: status === "running" ? "running" : "done",
  });

  const chatNodes = [mkNode("ag-free-1", "旧自由对话会话", "idle", "ws-chat")];
  const chatEntry: UnifiedWorkspaceEntry<WorkspaceLike, AgentLike> = {
    scopedKey: "host-1:ws-chat",
    workspace: {
      id: "ws-chat",
      hostId: "host-1",
      kind: "local",
      name: ".paseo-chat",
      title: null,
      branch: null,
      indicator: "done",
      diffStat: null,
      directory: "/tmp/paseo-home/.paseo-chat",
    },
    meta: null,
    hasAggregateMeta: false,
    isMultiRepo: false,
    repos: [],
    agents: chatNodes.map((n) => n.agent),
    agentForest: chatNodes,
    unassignedAgentForest: chatNodes,
    repoSessionGroups: [],
  };

  // 本地 Bot 连续创建 3 个独立会话
  const crNodes = [
    mkNode("ag-cr-1", "CR 会话 1", "idle", "ws-cr"),
    mkNode("ag-cr-2", "CR 会话 2", "running", "ws-cr"),
    mkNode("ag-cr-3", "CR 会话 3", "idle", "ws-cr"),
  ];
  const crWsEntry: UnifiedWorkspaceEntry<WorkspaceLike, AgentLike> = {
    scopedKey: "host-1:ws-cr",
    workspace: {
      id: "ws-cr",
      hostId: "host-1",
      kind: "local",
      name: "bot-local-cr",
      title: "CR Reviewer",
      branch: null,
      indicator: "done",
      diffStat: null,
      directory: "/tmp/paseo-home/plugin-data/paseo-multi-repo/bots/bot-local-cr",
    },
    meta: null,
    hasAggregateMeta: false,
    isMultiRepo: false,
    repos: [],
    agents: crNodes.map((n) => n.agent),
    agentForest: crNodes,
    unassignedAgentForest: crNodes,
    repoSessionGroups: [],
  };

  const result = buildEffectiveBotsAndSessions({
    bots,
    botsEntries: [],
    chatEntries: [chatEntry],
    extraWorkspaceEntries: [crWsEntry],
  });

  // 关键 V4 不变量：干掉独立「自由对话」，全部 .paseo-chat 会话 100% 无损归属置顶主 Bot「总控调度台」
  assert.equal(result.totalMigratedFreeChatSessions, 1, ".paseo-chat 历史会话必须 100% 无损归属总控调度台");
  const dispatcherBucket = result.sessionsByBotId.get("bot-dispatcher01")!;
  assert.equal(dispatcherBucket.sessions.length, 1);
  assert.equal(dispatcherBucket.sessions[0]!.node.agent.id, "ag-free-1");
  assert.equal(dispatcherBucket.sessions[0]!.migratedFromFreeChat, true);
  const crBucket = result.sessionsByBotId.get("bot-local-cr")!;
  assert.equal(crBucket.sessions.length, 3, "同一 Bot 的多个独立会话必须全部聚合到该 Bot 名下");
  assert.equal(crBucket.sessions[0]!.node.agent.id, "ag-cr-2", "运行中会话排在首位");

  // 消费侧工作区过滤：本地自建 Bot 目录工作区从「工作区」Tab 排除，普通仓库不受影响
  const managedDirs = collectManagedBotWorkspaceDirs(bots);
  assert.equal(isLocalManagedBotWorkspace(crWsEntry.workspace, managedDirs), true);
  assert.equal(
    isLocalManagedBotWorkspace(
      { ...crWsEntry.workspace, id: "ws-proj", directory: "/Users/didi/work/uranus" },
      managedDirs,
    ),
    false,
  );

  // Bot 详情抽屉完整配置路由
  const externalTarget = resolveBotFullConfigTarget(bots[1]!, "srv_local");
  assert.equal(externalTarget.kind, "external-paseo-url");
  assert.ok(externalTarget.url.includes("/plugin/paseo-bots/surface/bot-settings?botId=bot-dispatcher01"));
  const internalTarget = resolveBotFullConfigTarget(bots[0]!, "srv_local");
  assert.equal(internalTarget.kind, "internal-screen");
  assert.equal(internalTarget.botId, "bot-local-cr");
});

test("V4 最左侧 40px 竖向图标栏：重复 Eye 根治、0 空心圆、侧栏外壳收窄/补偿、history 钩子、双向切换与移动端零残留清理", async () => {
  const {
    SIDEBAR_BASE_WIDTH_VAR,
    SIDEBAR_SHELL_MODE_ATTR,
    UNIFIED_HOST_NAV_HIDDEN_ATTR,
    UNIFIED_HOST_NAV_HIDE_RULE,
    UNIFIED_HOST_NAV_STYLE_ID,
    cleanupHostNavRailDom,
    createHostNavRailController,
    isExternalPluginPathname,
    resolveGlobalNavIcon,
    scanHostGlobalNavItems,
  } = await import("../client/sidebar/host-nav-rail");

  // 1. 图标映射：label 优先 + 剥离 plugin-sidebar-<pluginId>- 前缀，绝不误判重图标且严禁返回 Circle
  assert.equal(resolveGlobalNavIcon("Agent 观测台", "plugin-sidebar-agent-observatory-observatory"), "Eye");
  assert.equal(resolveGlobalNavIcon("已归档会话", "plugin-sidebar-agent-observatory-archives"), "Archive");
  assert.equal(resolveGlobalNavIcon("定时运行", "plugin-sidebar-agent-observatory-schedule-runs"), "Clock");
  assert.equal(resolveGlobalNavIcon("", "plugin-sidebar-agent-observatory-archives"), "Archive");
  assert.equal(resolveGlobalNavIcon("", "plugin-sidebar-agent-observatory-schedule-runs"), "Clock");
  assert.equal(resolveGlobalNavIcon("Control Center", "plugin-sidebar-paseo-control-center-main"), "SlidersHorizontal");
  assert.equal(resolveGlobalNavIcon("Work Hub", "plugin-sidebar-melos-hub-home"), "Briefcase");
  assert.equal(resolveGlobalNavIcon("Gen-UI Gallery", "plugin-sidebar-genui-local-gallery"), "Sparkles");
  assert.equal(resolveGlobalNavIcon("Skills", "plugin-sidebar-skills"), "Puzzle");
  assert.equal(resolveGlobalNavIcon("设置", "plugin-sidebar-settings"), "Settings");
  assert.notEqual(resolveGlobalNavIcon("未知模块", "plugin-sidebar-unknown-foo"), "Circle");

  // 2. 严禁在声明体（尤其宿主导航 [data-testid="sidebar-nav-scroll"] 规则）中使用 display:none !important，
  // 改用视觉隐藏保留活 DOM；忽略属性选择器里的 :not([style*="display: none"]) 防误判。
  const navHideLine = UNIFIED_HOST_NAV_HIDE_RULE.split("\n").find((line) =>
    line.includes('[data-testid="sidebar-nav-scroll"]'),
  );
  assert.ok(navHideLine, '必须包含宿主导航 [data-testid="sidebar-nav-scroll"] 隐藏规则');
  const navHideDeclBody = /\{([^}]*)\}/.exec(navHideLine)?.[1] ?? "";
  assert.ok(navHideDeclBody.length > 0, "宿主导航规则必须包含非空声明体");
  assert.ok(!/display:\s*none/i.test(navHideDeclBody), "严禁在宿主导航声明体中使用 display:none 隐藏宿主导航");
  const allDeclBodies = [...UNIFIED_HOST_NAV_HIDE_RULE.matchAll(/\{([^}]*)\}/g)].map((m) => m[1] ?? "");
  for (const body of allDeclBodies) {
    assert.ok(!/display:\s*none/i.test(body), "严禁任何注入规则声明体使用 display:none");
  }
  assert.match(UNIFIED_HOST_NAV_HIDE_RULE, /position:\s*fixed\s*!important/);
  assert.match(UNIFIED_HOST_NAV_HIDE_RULE, /left:\s*-9999px\s*!important/);
  assert.match(UNIFIED_HOST_NAV_HIDE_RULE, /data-paseo-multi-repo-sidebar-shell="rail-only"/);
  assert.match(UNIFIED_HOST_NAV_HIDE_RULE, /width:\s*40px\s*!important/);
  assert.match(UNIFIED_HOST_NAV_HIDE_RULE, /data-paseo-multi-repo-sidebar-shell="expanded"/);
  assert.match(UNIFIED_HOST_NAV_HIDE_RULE, /calc\(var\(--paseo-mr-base-w,\s*319px\)\s*\+\s*40px\)/);

  // 3. 路由外部插件页判定（排除本插件自身 screen）
  assert.equal(isExternalPluginPathname("/h/srv_1/plugin/agent-observatory/surface/observatory"), true);
  assert.equal(isExternalPluginPathname("/h/srv_1/plugin/paseo-multi-repo/surface/bot-config"), false);
  assert.equal(isExternalPluginPathname("/h/srv_1/workspace/ws-1"), false);

  let staleClicks = 0;
  let liveClicks = 0;
  const makeBtn = (opts: {
    text: string;
    testId?: string;
    aria?: string;
    active?: boolean;
    inBotsGrid?: boolean;
    children?: unknown[];
    parentElement?: unknown;
    onClick?: () => void;
  }) => ({
    textContent: opts.text,
    parentElement: opts.parentElement ?? null,
    getAttribute(name: string) {
      if (name === "data-testid") return opts.testId ?? null;
      if (name === "aria-label") return opts.aria ?? null;
      if (name === "aria-current" && opts.active) return "page";
      return null;
    },
    closest(selector: string) {
      return opts.inBotsGrid && selector.includes("paseo-bots-grid") ? ({} as never) : null;
    },
    contains(other: unknown) {
      return Boolean(opts.children?.includes(other));
    },
    click() {
      opts.onClick?.();
    },
  });

  // 构造重复 Eye 回归样本：无角标 + 嵌套子按钮 + 带角标 "Agent 观测台 2"
  const nestedInnerObsBtn = makeBtn({ text: "Agent 观测台" });
  const outerObsBtnNoBadge = makeBtn({
    text: "Agent 观测台",
    children: [nestedInnerObsBtn],
  });
  const obsBtnWithBadge = makeBtn({
    text: "Agent 观测台 2",
    testId: "plugin-sidebar-agent-observatory-observatory",
    active: true,
    onClick: () => { staleClicks += 1; },
  });

  let currentNavEl = {
    querySelectorAll() {
      return [
        outerObsBtnNoBadge,
        nestedInnerObsBtn, // 嵌套子元素必须跳过
        obsBtnWithBadge, // 同基准标题合并保留带角标条目
        makeBtn({ text: "", aria: "已归档会话", testId: "plugin-sidebar-agent-observatory-archives" }),
        makeBtn({ text: "", aria: "定时运行", testId: "plugin-sidebar-agent-observatory-schedule-runs" }),
        makeBtn({ text: "机器人", testId: "plugin-sidebar-paseo-bots-bots" }), // 必须排除
        makeBtn({ text: "Bots", testId: "plugin-sidebar-paseo-bots-grid" }), // 必须排除
        makeBtn({ text: "总控调度台" }), // 必须排除
        makeBtn({ text: "设置" }), // 必须排除
        makeBtn({ text: "添加" }), // 必须排除
        makeBtn({ text: "Control Center", testId: "plugin-sidebar-paseo-control-center-pcc" }),
        makeBtn({ text: "Work Hub", testId: "plugin-sidebar-melos-hub-work-hub" }),
        makeBtn({ text: "Gen-UI Gallery", testId: "plugin-sidebar-genui-local-gallery" }),
        makeBtn({ text: "新建工作区", testId: "plugin-sidebar-paseo-multi-repo-new-multi-repo-workspace" }),
        makeBtn({ text: "个人助手 · 设置", inBotsGrid: true }),
      ];
    },
  };

  // 模拟宿主定宽侧栏容器与 resize handle
  const shellAttrs = new Map<string, string>();
  const shellVars = new Map<string, string>();
  let shellWidth = 319;
  let shellInlineWidth = "319px";
  const railAnchor = { getAttribute: (n: string) => (n === "data-testid" ? "global-nav-icon-rail" : null) };
  const hostShellEl = {
    style: {
      get width() { return shellInlineWidth; },
      setProperty: (k: string, v: string) => shellVars.set(k, v),
      removeProperty: (k: string) => { shellVars.delete(k); },
    },
    getBoundingClientRect: () => ({ width: shellWidth, height: 900 }),
    getAttribute: (k: string) => shellAttrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => { shellAttrs.set(k, v); },
    removeAttribute: (k: string) => { shellAttrs.delete(k); },
    contains: (other: unknown) => other === railAnchor || other === currentNavEl,
  };
  const resizeHandleEl = { parentElement: hostShellEl };

  const attrs = new Map<string, string>();
  const styles = new Map<string, { id: string; textContent: string; remove(): void }>();
  let pathname = "/h/srv_1/plugin/agent-observatory/surface/observatory";
  const historyObj = {
    pushState(...args: unknown[]) {
      const nextPath = args[2];
      if (typeof nextPath === "string") pathname = nextPath;
    },
    replaceState(...args: unknown[]) {
      const nextPath = args[2];
      if (typeof nextPath === "string") pathname = nextPath;
    },
  };
  const doc = {
    documentElement: {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
    },
    head: {
      appendChild: (s: { id: string; textContent: string; remove(): void }) => styles.set(s.id, s),
    },
    body: {
      querySelector: (sel: string) => {
        if (sel.includes("sidebar-nav-scroll")) return currentNavEl;
        if (sel.includes("global-nav-icon-rail")) return railAnchor;
        if (sel.includes("left-sidebar-resize-handle")) return resizeHandleEl;
        return null;
      },
      querySelectorAll: (sel: string) => (sel.includes(SIDEBAR_SHELL_MODE_ATTR) && shellAttrs.has(SIDEBAR_SHELL_MODE_ATTR) ? [hostShellEl] : []),
    },
    defaultView: {
      location: { get pathname() { return pathname; } },
      history: historyObj,
    },
    getElementById: (id: string) => styles.get(id) ?? null,
    createElement: () => {
      const node = { id: "", textContent: "", remove: () => styles.delete(node.id) };
      return node;
    },
  };

  let latestItems: ReturnType<typeof scanHostGlobalNavItems> = [];
  let latestAvailable = false;
  let latestExternalActive = false;
  const ctrl = createHostNavRailController({
    enabled: true,
    shellMode: "expanded",
    doc,
    onItemsChange: (items, available, externalActive) => {
      latestItems = [...items];
      latestAvailable = available;
      latestExternalActive = externalActive;
    },
  });

  assert.equal(latestAvailable, true);
  assert.equal(latestExternalActive, true);
  assert.deepEqual(
    latestItems.map((x) => ({ label: x.label, badge: x.badge, icon: x.icon })),
    [
      { label: "Agent 观测台", badge: "2", icon: "Eye" },
      { label: "已归档会话", badge: null, icon: "Archive" },
      { label: "定时运行", badge: null, icon: "Clock" },
      { label: "Control Center", badge: null, icon: "SlidersHorizontal" },
      { label: "Work Hub", badge: null, icon: "Briefcase" },
      { label: "Gen-UI Gallery", badge: null, icon: "Sparkles" },
    ],
  );
  assert.equal(latestItems.filter((x) => x.icon === "Eye").length, 1, "必须根治重复 Eye Bug，仅保留带角标的唯一一条");
  assert.ok(!latestItems.some((x) => x.icon === "Circle"), "绝不允许出现空心圆 Circle");
  assert.ok(!latestItems.some((x) => x.label === "机器人" || x.label === "Bots" || x.label === "设置" || x.label === "添加"), "必须排除冗余入口");

  // 4. 侧栏外壳宽度状态机：expanded (+40px 补偿) -> rail-only (40px 收窄) -> native-expanded (恢复正常宽) -> 宿主 menu-button 收起为 0 不冲突
  assert.equal(shellAttrs.get(SIDEBAR_SHELL_MODE_ATTR), "expanded");
  assert.equal(shellVars.get(SIDEBAR_BASE_WIDTH_VAR), "319px");

  ctrl.sync({ hideHostNav: true, shellMode: "rail-only" });
  assert.equal(shellAttrs.get(SIDEBAR_SHELL_MODE_ATTR), "rail-only");

  ctrl.sync({ hideHostNav: false, shellMode: "native-expanded" });
  assert.equal(attrs.get(UNIFIED_HOST_NAV_HIDDEN_ATTR), "false");
  assert.equal(shellAttrs.has(SIDEBAR_SHELL_MODE_ATTR), false, "展开原生菜单时必须恢复宿主侧栏正常宽，不得滞留 40px");

  // 宿主自身 menu-button 收起侧栏为 0px 时，绝不施加 rail-only 或 expanded
  shellWidth = 0;
  shellInlineWidth = "0px";
  ctrl.sync({ hideHostNav: true, shellMode: "expanded" });
  assert.equal(shellAttrs.has(SIDEBAR_SHELL_MODE_ATTR), false, "宿主收起侧栏为 0px 时不得施加宽度干预");
  shellWidth = 319;
  shellInlineWidth = "319px";
  ctrl.sync({ hideHostNav: true, shellMode: "expanded" });
  assert.equal(shellAttrs.get(SIDEBAR_SHELL_MODE_ATTR), "expanded");

  // 5. 模拟宿主 DOM 重渲染替换节点：triggerClick 必须实时重查活 DOM 节点而非调用旧闭包
  currentNavEl = {
    querySelectorAll() {
      return [
        makeBtn({
          text: "Agent 观测台 2",
          testId: "plugin-sidebar-agent-observatory-observatory",
          onClick: () => { liveClicks += 1; },
        }),
      ];
    },
  };
  latestItems[0]!.triggerClick();
  assert.equal(staleClicks, 0, "不得调用已脱离 DOM 的旧闭包节点");
  assert.equal(liveClicks, 1, "必须实时重查活 DOM 节点并触发真实 click");

  // 6. history.pushState 路由跳转自动触发重扫，切回工作区后清除外部插件激活态
  historyObj.pushState({}, "", "/h/srv_1/workspace/ws-1");
  await Promise.resolve();
  assert.equal(latestExternalActive, false, "history.pushState 切回工作区路由后必须自动清除外部插件激活态");

  // 7. 移动端/紧凑端切换清理（390×844）与卸载零残留
  cleanupHostNavRailDom(doc);
  assert.equal(attrs.size, 0, "切入 mobileOrCompact 清理后不得残留 html 属性");
  assert.equal(styles.size, 0, "切入 mobileOrCompact 清理后必须移除唯一 style 节点");
  assert.equal(shellAttrs.size, 0, "切入 mobileOrCompact 清理后必须移除侧栏外壳属性");
  assert.equal(shellVars.size, 0, "切入 mobileOrCompact 清理后必须移除 --paseo-mr-base-w 变量");

  ctrl.dispose();
  assert.equal(attrs.size, 0, "卸载时不得残留 DOM 属性");
  assert.equal(styles.size, 0, "卸载时必须清理唯一 style 节点");
});

test("V4 竖向图标栏回归：WHATWG 规范 MutationObserver 下严禁自激微任务死循环且保留宿主折叠响应", async (t) => {
  const {
    SIDEBAR_BASE_WIDTH_VAR,
    SIDEBAR_SHELL_MODE_ATTR,
    createHostNavRailController,
  } = await import("../client/sidebar/host-nav-rail");

  let observerCb: ((records?: readonly { readonly type: string; readonly attributeName?: string | null; readonly target?: unknown }[]) => void) | null = null;
  let observeOpts: { childList?: boolean; subtree?: boolean; attributes?: boolean; attributeFilter?: readonly string[] } | null = null;
  let pendingRecords: Array<{ readonly type: string; readonly attributeName?: string | null; readonly target?: unknown }> = [];
  let pendingDelivery = false;
  let deliveries = 0;
  let attrWrites = 0;
  let styleWrites = 0;
  const MAX_DELIVERIES = 100;

  const enqueueRecord = (record: { readonly type: string; readonly attributeName?: string | null; readonly target?: unknown }) => {
    if (!observerCb || !observeOpts) return;
    if (record.type === "attributes") {
      if (!observeOpts.attributes) return;
      if (observeOpts.attributeFilter && record.attributeName && !observeOpts.attributeFilter.includes(record.attributeName)) {
        return;
      }
    }
    pendingRecords.push(record);
    if (pendingDelivery) return;
    pendingDelivery = true;
    queueMicrotask(() => {
      pendingDelivery = false;
      const batch = pendingRecords;
      pendingRecords = [];
      if (batch.length === 0 || !observerCb) return;
      deliveries += 1;
      if (deliveries > MAX_DELIVERIES) return;
      observerCb(batch);
    });
  };

  class SpecMutationObserver {
    private readonly cb: (records?: readonly { readonly type: string; readonly attributeName?: string | null; readonly target?: unknown }[]) => void;
    constructor(cb: (records?: readonly { readonly type: string; readonly attributeName?: string | null; readonly target?: unknown }[]) => void) {
      this.cb = cb;
    }
    observe(_target: unknown, opts: { childList?: boolean; subtree?: boolean; attributes?: boolean; attributeFilter?: readonly string[] }) {
      observerCb = this.cb;
      observeOpts = opts;
    }
    disconnect() {
      observerCb = null;
      observeOpts = null;
      pendingRecords = [];
      pendingDelivery = false;
    }
    takeRecords() {
      const taken = pendingRecords;
      pendingRecords = [];
      return taken;
    }
  }

  const shellAttrs = new Map<string, string>();
  const shellVars = new Map<string, string>();
  let shellWidth = 319;
  let shellInlineWidth = "319px";
  const railAnchor = { getAttribute: (n: string) => (n === "data-testid" ? "global-nav-icon-rail" : null) };
  const navEl = { querySelectorAll: () => [] };
  const hostShellEl = {
    style: {
      get width() {
        return shellInlineWidth;
      },
      getPropertyValue: (k: string) => shellVars.get(k) ?? "",
      setProperty: (k: string, v: string) => {
        styleWrites += 1;
        shellVars.set(k, v);
        enqueueRecord({ type: "attributes", attributeName: "style", target: hostShellEl });
      },
      removeProperty: (k: string) => {
        shellVars.delete(k);
        enqueueRecord({ type: "attributes", attributeName: "style", target: hostShellEl });
      },
    },
    getBoundingClientRect: () => ({ width: shellWidth, height: 900 }),
    getAttribute: (k: string) => shellAttrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => {
      attrWrites += 1;
      shellAttrs.set(k, v);
      enqueueRecord({ type: "attributes", attributeName: k, target: hostShellEl });
    },
    removeAttribute: (k: string) => {
      const had = shellAttrs.delete(k);
      if (had) enqueueRecord({ type: "attributes", attributeName: k, target: hostShellEl });
    },
    contains: (other: unknown) => other === railAnchor || other === navEl,
  };
  const resizeHandleEl = { parentElement: hostShellEl };
  const styles = new Map<string, { id: string; textContent: string; remove(): void }>();
  const doc = {
    documentElement: {
      setAttribute() {},
      removeAttribute() {},
    },
    head: {
      appendChild: (s: { id: string; textContent: string; remove(): void }) => styles.set(s.id, s),
    },
    body: {
      querySelector: (sel: string) => {
        if (sel.includes("sidebar-nav-scroll")) return navEl;
        if (sel.includes("global-nav-icon-rail")) return railAnchor;
        if (sel.includes("left-sidebar-resize-handle")) return resizeHandleEl;
        return null;
      },
      querySelectorAll: (sel: string) =>
        sel.includes(SIDEBAR_SHELL_MODE_ATTR) && shellAttrs.has(SIDEBAR_SHELL_MODE_ATTR) ? [hostShellEl] : [],
    },
    defaultView: {
      location: { pathname: "/h/srv_1/workspace/ws-1" },
      MutationObserver: SpecMutationObserver,
    },
    getElementById: (id: string) => styles.get(id) ?? null,
    createElement: () => {
      const node = { id: "", textContent: "", remove: () => styles.delete(node.id) };
      return node;
    },
  };

  const ctrl = createHostNavRailController({
    enabled: true,
    shellMode: "expanded",
    doc,
    onItemsChange: () => {},
  });
  t.after(() => ctrl.dispose());

  // 1. 触发外部 DOM 变更（含无关 class 变更与真实 childList 变更），绝不可触发无限微任务回路或重复属性写入
  enqueueRecord({ type: "attributes", attributeName: "class", target: {} });
  enqueueRecord({ type: "childList", target: navEl });
  await new Promise((r) => setTimeout(r, 60));

  assert.ok(deliveries < 10, `MutationObserver 回调不得自激循环（实际 deliveries=${deliveries}）`);
  assert.equal(attrWrites, 1, `稳态下不得重复写入 ${SIDEBAR_SHELL_MODE_ATTR}（实际 attrWrites=${attrWrites}）`);
  assert.equal(styleWrites, 1, `稳态下不得重复写入 ${SIDEBAR_BASE_WIDTH_VAR}（实际 styleWrites=${styleWrites}）`);
  assert.equal(shellAttrs.get(SIDEBAR_SHELL_MODE_ATTR), "expanded");

  // 2. 宿主 menu-button 通过 style 收起侧栏为 0px 时，仍应响应并移除侧栏宽度干预属性且不产生回路
  shellWidth = 0;
  shellInlineWidth = "0px";
  enqueueRecord({ type: "attributes", attributeName: "style", target: hostShellEl });
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(shellAttrs.has(SIDEBAR_SHELL_MODE_ATTR), false, "宿主通过 style 收起侧栏时必须及时撤回宽度属性");
  assert.ok(deliveries < 15, `宿主收起后 MutationObserver 不得自激循环（实际 deliveries=${deliveries}）`);
});

test("V4 P1-2 移动端/紧凑端零桌面竖栏干预与 Bot 配置抽屉 dismiss 守卫", async () => {
  // 源码守卫：确认移动端/紧凑端（mobileOrCompact=true）零桌面竖栏 DOM 干预，且 Bot 配置导航按 isMobileOrCompact 单一守卫 dismiss，小队路由已彻底移除
  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const sidebarSrc = await readFile(join(pluginRoot, "client", "sidebar", "MultiRepoSidebar.tsx"), "utf8");
  assert.ok(sidebarSrc.includes("const hasWebDomAccess = hasWebDom(layout);"));
  assert.ok(sidebarSrc.includes("const showGlobalNavRail = hasWebDomAccess && !mobileOrCompact;"));
  assert.ok(sidebarSrc.includes("if (hasWebDomAccess) {\n        cleanupHostNavRailDom();\n      }"), "切入 Web compact 必须立即调用 cleanupHostNavRailDom() 且原生端绝不触碰 DOM polyfill");
  assert.equal(sidebarSrc.includes("TeamsUnifiedSection"), false, "小队区块必须已彻底移除");
  assert.equal(sidebarSrc.includes("CreateTeamModal"), false, "新建小队弹窗必须已彻底移除");

  const indexClientSrc = await readFile(join(pluginRoot, "index.client.tsx"), "utf8");
  assert.equal(indexClientSrc.includes("TEAM_WORKSPACE_SCREEN_ID"), false, "team-workspace 屏幕必须已彻底注销");
  assert.match(indexClientSrc, /onOpenBotConfigScreen[\s\S]*?isMobileOrCompact\(props\.layout\)\)\s*props\.dismiss\?\.\(\)/);
});

test("V5 Batch 3 纯 Orca 无框纵向双行 Bots 排版与移动端回归：零瓦片/零置顶/内联会话、折叠保留 ⋯/+ 与 mobileOrCompact 默认 3 条上限", async (t) => {
  const g = globalThis as Record<string, unknown>;
  g[stateSlotsKey] = [];
  g[stateCursorKey] = 0;

  const prevPlatform = (globalThis as { __PASEO_TEST_PLATFORM_OS__?: string }).__PASEO_TEST_PLATFORM_OS__;
  t.after(() => {
    delete g[stateSlotsKey];
    delete g[stateCursorKey];
    if (prevPlatform === undefined) delete (globalThis as { __PASEO_TEST_PLATFORM_OS__?: string }).__PASEO_TEST_PLATFORM_OS__;
    else (globalThis as { __PASEO_TEST_PLATFORM_OS__?: string }).__PASEO_TEST_PLATFORM_OS__ = prevPlatform;
  });

  const botsSectionMod = await import("../client/sidebar/BotsAndTeamsSidebarSection");
  const { BotsUnifiedSection } = botsSectionMod;
  assert.equal(typeof BotsUnifiedSection, "function");
  assert.equal("TeamsUnifiedSection" in botsSectionMod, false, "TeamsUnifiedSection 必须已移除");

  interface VNode {
    type: unknown;
    props: Record<string, unknown>;
  }
  const isTextNode = (n: VNode) =>
    n.type === "Text" || (typeof n.type === "function" && n.type.name === "Text");
  const flattenStyle = (style: unknown): Record<string, unknown> => {
    const resolved = typeof style === "function" ? (style as (s: { pressed: boolean }) => unknown)({ pressed: false }) : style;
    if (Array.isArray(resolved)) {
      const merged: Record<string, unknown> = {};
      for (const item of resolved) {
        if (item) Object.assign(merged, flattenStyle(item));
      }
      return merged;
    }
    return resolved && typeof resolved === "object" ? { ...(resolved as Record<string, unknown>) } : {};
  };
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
  const renderWithState = (fn: () => unknown, resetState = false) => {
    if (resetState) g[stateSlotsKey] = [];
    g[stateCursorKey] = 0;
    return collectNodes(fn());
  };

  const darkPalette = {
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
  const lightPalette = {
    ...darkPalette,
    dark: false,
    background: "#FFFFFF",
    surface: "#F3F4F6",
    foreground: "#111827",
    muted: "#6B7280",
    guide: "#D1D5DB",
    hover: "#F3F4F6",
    pressed: "#E5E7EB",
    selected: "#EEF2FF",
  };

  const makeBot = (id: string, name: string, isSystem = false, subtitle = ""): BotEntry => ({
    id,
    name,
    subtitle,
    instructions: "",
    accentColor: "#4F8EF7",
    badgeText: name.slice(0, 2),
    pinned: isSystem,
    isSystem,
    archived: false,
    source: "local",
    createdAt: "",
    updatedAt: "",
  });

  const makeSessionItem = (
    id: string,
    title: string | null,
    childCount = 0,
  ): BotSessionItem<WorkspaceLike, AgentLike> => ({
    node: {
      key: `host-1:${id}`,
      agent: {
        id,
        hostId: "host-1",
        workspaceId: "ws-bot",
        provider: "antigravity",
        status: "idle",
        title,
        cwd: "/tmp/bot",
        parentAgent: null,
        parentAgentId: null,
      },
      children: Array.from({ length: childCount }, (_, i): AgentTreeNode<AgentLike> => ({
        key: `host-1:${id}-c${i}`,
        agent: {
          id: `${id}-c${i}`,
          hostId: "host-1",
          workspaceId: "ws-bot",
          provider: "antigravity",
          status: "idle",
          title: `子会话 ${i}`,
          cwd: "/tmp/bot",
          parentAgent: null,
          parentAgentId: id,
        },
        children: [],
        descendantCount: 0,
        runningDescendantCount: 0,
        effectiveBucket: "done",
      })),
      descendantCount: childCount,
      runningDescendantCount: 0,
      effectiveBucket: "done",
    },
    workspace: {
      id: "ws-bot",
      hostId: "host-1",
      kind: "directory",
      name: "bot-1",
      title: "总控调度台",
      branch: null,
      indicator: "done",
      diffStat: null,
      directory: "/tmp/bot",
    },
    migratedFromFreeChat: false,
  });

  const bot1 = makeBot("bot-1", "总控调度台", true, "研发任务总调度");
  const bot2 = makeBot("bot-2", "代码评审员", false, "严格代码把关");
  const botEmpty = makeBot("bot-empty", "空闲助手", false, "");
  const fiveSessions = [
    makeSessionItem("s1", "会话一"),
    makeSessionItem("s2", "会话二"),
    makeSessionItem("s3", "会话三"),
    makeSessionItem("s4", "会话四", 1),
    makeSessionItem("s5", "会话五"),
  ];
  const threeSessions = fiveSessions.slice(0, 3);
  const unnamedSessions = [makeSessionItem("u1", null)];
  const sessionsMap: ReadonlyMap<string, BotOwnedSessionsBucket<WorkspaceLike, AgentLike>> = new Map([
    ["bot-1", { botId: "bot-1", sessions: fiveSessions, migratedCount: 0, runningCount: 0, attentionCount: 0 }],
    ["bot-2", { botId: "bot-2", sessions: unnamedSessions, migratedCount: 0, runningCount: 0, attentionCount: 0 }],
    ["bot-3", { botId: "bot-3", sessions: threeSessions, migratedCount: 0, runningCount: 0, attentionCount: 0 }],
    ["bot-empty", { botId: "bot-empty", sessions: [], migratedCount: 0, runningCount: 0, attentionCount: 0 }],
  ]);

  let renderedRows: Array<{ id: string; hasAnyExpandable?: boolean }> = [];
  let drawerClicks = 0;
  let newSessionClicks = 0;
  const renderBots = (
    bots: BotEntry[],
    opts: {
      activeBotId?: string;
      mobileOrCompact?: boolean;
      hasSearchQuery?: boolean;
      palette?: typeof darkPalette;
      reset?: boolean;
    } = {},
  ) => {
    renderedRows = [];
    return renderWithState(
      () =>
        BotsUnifiedSection({
          bots,
          activeBotId: opts.activeBotId ?? bots[0]!.id,
          sessionsByBotId: sessionsMap,
          openingChat: false,
          mobileOrCompact: opts.mobileOrCompact ?? true,
          hasSearchQuery: opts.hasSearchQuery ?? false,
          palette: opts.palette ?? darkPalette,
          onSelectBot: () => {},
          onOpenBotDrawer: () => { drawerClicks += 1; },
          onNewBotSession: () => { newSessionClicks += 1; },
          onOpenCreateBot: () => {},
          renderBotSessionRow: (item, _idx, _total, _bot, meta) => {
            renderedRows.push({ id: item.node.agent.id, hasAnyExpandable: meta?.hasAnyExpandable });
            return { type: "BotSessionRowStub", props: { testID: `stub-row-${item.node.agent.id}` } } as unknown as ReactNode;
          },
        }),
      opts.reset ?? false,
    );
  };

  // 1. 纯 Orca 无框纵向单列：绝无 56×54 横向瓦片、绝无「置顶」胶囊、绝无外层重边框盒子
  (globalThis as { __PASEO_TEST_PLATFORM_OS__?: string }).__PASEO_TEST_PLATFORM_OS__ = "web";
  const multiBotNodes = renderBots([bot1, bot2, botEmpty], { mobileOrCompact: true, reset: true });
  const botsGrid = multiBotNodes.find((n) => n.props.testID === "sidebar-bots-card-grid");
  assert.ok(botsGrid, "必须保留 sidebar-bots-card-grid 选择器");
  assert.equal(flattenStyle(botsGrid.props.style).flexDirection, "column", "Bots 列表必须为纵向单列排布");
  assert.equal(multiBotNodes.some((n) => n.props.testID === "sidebar-bots-inline-add-tile"), false, "严禁保留 56×54 行内 + 瓦片");
  assert.ok(!multiBotNodes.some((n) => isTextNode(n) && n.props.children === "置顶"), "严禁出现「置顶」胶囊");

  const bot1Row = multiBotNodes.find((n) => n.props.testID === "sidebar-bot-card-bot-1")!;
  const bot2Row = multiBotNodes.find((n) => n.props.testID === "sidebar-bot-card-bot-2")!;
  const bot1Style = flattenStyle(bot1Row.props.style);
  assert.equal(bot1Style.borderWidth, 0, "Bot 行必须无框（borderWidth: 0）");
  assert.notEqual(bot1Style.width, 56, "严禁使用 56px 瓦片宽度");
  assert.match(String(bot1Style.backgroundColor), /^rgba\(/, "选中 Bot 仅用柔和半透明底色");
  assert.equal(flattenStyle(bot2Row.props.style).borderWidth, 0, "未选中 Bot 行必须无框");
  assert.equal(flattenStyle(bot2Row.props.style).backgroundColor, "transparent", "未选中 Bot 行默认透明底");

  // 摘要优先最新会话标题（未命名显示「新会话」），0 会话展示简洁描述或「暂无会话」
  assert.ok(multiBotNodes.some((n) => isTextNode(n) && n.props.children === "会话一"), "有会话 Bot 次行应显示最新会话标题");
  assert.ok(multiBotNodes.some((n) => isTextNode(n) && n.props.children === "新会话"), "未命名会话 Bot 次行应显示「新会话」");
  assert.ok(multiBotNodes.some((n) => isTextNode(n) && n.props.children === "暂无会话"), "无会话无描述 Bot 次行应显示「暂无会话」");

  // 选中 Bot 的内联会话容器紧贴该 Bot 行正下方（位于 bot1 与 bot2 之间），且仅带 1px 轻盈左导轨无外框
  const idxBot1 = multiBotNodes.findIndex((n) => n.props.testID === "sidebar-bot-card-bot-1");
  const idxBot1Sessions = multiBotNodes.findIndex((n) => n.props.testID === "sidebar-bot-sessions-bot-1");
  const idxBot2 = multiBotNodes.findIndex((n) => n.props.testID === "sidebar-bot-card-bot-2");
  assert.ok(idxBot1 < idxBot1Sessions && idxBot1Sessions < idxBot2, "内联会话列表必须紧跟在当前选中 Bot 行正下方");
  const botPanelStyle = flattenStyle(multiBotNodes[idxBot1Sessions]!.props.style);
  assert.equal(botPanelStyle.borderWidth, undefined, "内联会话容器严禁外包重边框盒子");
  assert.equal(botPanelStyle.borderLeftWidth, 1, "内联会话容器仅保留 1px 轻盈左导轨缩进");
  assert.match(String(botPanelStyle.borderLeftColor ?? ""), /^rgba\(/, "暗色左导轨须为半透明柔化色");

  // 选中 Bot 行内快捷按钮 ⋯ 与 +：移动端热区 >=36px 且点击 stopPropagation 防误折叠
  const moreBtn = multiBotNodes.find((n) => n.props.testID === "sidebar-bot-more-bot-1")!;
  const newBtn = multiBotNodes.find((n) => n.props.testID === "sidebar-bot-new-session-btn")!;
  assert.ok(Number(flattenStyle(moreBtn.props.style).minHeight) >= 36, "移动端 ⋯ 按钮热区 >=36px");
  assert.ok(Number(flattenStyle(newBtn.props.style).minHeight) >= 36, "移动端 + 按钮热区 >=36px");
  let stopCount = 0;
  (moreBtn.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => { stopCount += 1; } });
  (newBtn.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => { stopCount += 1; } });
  assert.equal(stopCount, 2, "行内 ⋯ 与 + 必须调用 stopPropagation 防误折叠");
  assert.equal(drawerClicks, 1);
  assert.equal(newSessionClicks, 1);

  // 2. 移动端默认 3 条上限与无框展开/收起开关（严格 1 级平铺 hasAnyExpandable=false）
  assert.deepEqual(renderedRows.map((r) => r.id), ["s1", "s2", "s3"], "移动端非搜索态默认仅展示前 3 条会话");
  assert.equal(renderedRows[0]!.hasAnyExpandable, false, "Bot 侧栏严格 1 级平铺，hasAnyExpandable 恒为 false");
  const expandBtn = multiBotNodes.find((n) => n.props.testID === "sidebar-bot-sessions-expand-toggle")!;
  assert.equal(expandBtn.props["aria-expanded"], false, "折叠态透出 aria-expanded=false");
  assert.ok(Number(flattenStyle(expandBtn.props.style).minHeight) >= 34);
  assert.ok(multiBotNodes.some((n) => isTextNode(n) && n.props.children === "展开其余 2 条会话"));

  (expandBtn.props.onPress as () => void)();
  const expandedNodes = renderBots([bot1, bot2, botEmpty], { mobileOrCompact: true });
  assert.deepEqual(renderedRows.map((r) => r.id), ["s1", "s2", "s3", "s4", "s5"], "点击展开后展示全部 5 条会话");
  assert.equal(renderedRows[0]!.hasAnyExpandable, false, "展开含子会话行后仍严格 1 级平铺");
  const collapseBtn = expandedNodes.find((n) => n.props.testID === "sidebar-bot-sessions-expand-toggle")!;
  assert.equal(collapseBtn.props["aria-expanded"], true);
  assert.ok(expandedNodes.some((n) => isTextNode(n) && n.props.children === "收起会话"));

  (collapseBtn.props.onPress as () => void)();
  renderBots([bot1, bot2, botEmpty], { mobileOrCompact: true });
  assert.deepEqual(renderedRows.map((r) => r.id), ["s1", "s2", "s3"]);

  // 折叠选中 Bot 行后会话列表隐藏，但行上的 ⋯ 与 + 入口始终直接可点
  (expandedNodes.find((n) => n.props.testID === "sidebar-bot-card-bot-1")!.props.onPress as () => void)();
  const foldedNodes = renderBots([bot1, bot2, botEmpty], { mobileOrCompact: true });
  assert.equal(renderedRows.length, 0, "再点选中 Bot 行应折叠其内联会话");
  assert.ok(foldedNodes.some((n) => n.props.testID === "sidebar-bot-more-bot-1"), "折叠态仍须保留 ⋯ 详情入口");
  assert.ok(foldedNodes.some((n) => n.props.testID === "sidebar-bot-new-session-btn"), "折叠态仍须保留 + 新建会话入口");
  (foldedNodes.find((n) => n.props.testID === "sidebar-bot-card-bot-1")!.props.onPress as () => void)();

  // 切换至另一 Bot 自动重置展开态
  const reopenedNodes = renderBots([bot1, bot2, botEmpty], { mobileOrCompact: true });
  (reopenedNodes.find((n) => n.props.testID === "sidebar-bot-sessions-expand-toggle")!.props.onPress as () => void)();
  (reopenedNodes.find((n) => n.props.testID === "sidebar-bot-card-bot-2")!.props.onPress as () => void)();
  renderBots([bot1, bot2, botEmpty], { activeBotId: "bot-2", mobileOrCompact: true });
  assert.deepEqual(renderedRows.map((r) => r.id), ["u1"], "切换 Bot 后渲染新选中 Bot 会话");

  // 0 会话内联空态提示 + 轻量新建按钮
  const emptySessionNodes = renderBots([botEmpty], { mobileOrCompact: true, reset: true });
  assert.ok(emptySessionNodes.some((n) => n.props.testID === "sidebar-bot-empty-new-session-btn"));
  assert.ok(emptySessionNodes.some((n) => isTextNode(n) && n.props.children === "暂无会话"));

  // 恰好 3 条 / 搜索态 / 桌面端不渲染折叠按钮；亮色模式选中底色为柔和浅蓝 rgba
  const exactThreeNodes = renderBots([makeBot("bot-3", "测试 Bot")], { mobileOrCompact: true, reset: true });
  assert.equal(exactThreeNodes.some((n) => n.props.testID === "sidebar-bot-sessions-expand-toggle"), false);
  const searchNodes = renderBots([bot1, bot2], { mobileOrCompact: true, hasSearchQuery: true, reset: true });
  assert.equal(renderedRows.length, 5);
  assert.equal(searchNodes.some((n) => n.props.testID === "sidebar-bot-sessions-expand-toggle"), false);
  const desktopLightNodes = renderBots([bot1, bot2], {
    mobileOrCompact: false,
    hasSearchQuery: false,
    palette: lightPalette,
    reset: true,
  });
  assert.equal(renderedRows.length, 5);
  assert.equal(desktopLightNodes.some((n) => n.props.testID === "sidebar-bot-sessions-expand-toggle"), false);
  assert.equal(
    flattenStyle(desktopLightNodes.find((n) => n.props.testID === "sidebar-bot-card-bot-1")!.props.style).backgroundColor,
    "rgba(79, 142, 247, 0.08)",
  );

  // 原生 iOS 端渲染同样遵循 3 条默认上限
  (globalThis as { __PASEO_TEST_PLATFORM_OS__?: string }).__PASEO_TEST_PLATFORM_OS__ = "ios";
  const iosNodes = renderBots([bot1], { mobileOrCompact: true, reset: true });
  assert.equal(renderedRows.length, 3);
  assert.ok(iosNodes.some((n) => n.props.testID === "sidebar-bot-sessions-expand-toggle"));

  // 3. 源码守卫：MultiRepoSidebar 透传 flattenSubSessions={true}、reserveChevronSlot={false} 并调用 buildBotSessionCreateOptions
  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const sidebarSrc = await readFile(join(pluginRoot, "client", "sidebar", "MultiRepoSidebar.tsx"), "utf8");
  assert.match(sidebarSrc, /<BotsUnifiedSection[\s\S]*?hasSearchQuery=\{hasSearchQuery\}/);
  assert.match(
    sidebarSrc,
    /renderBotSessionRow=\{\(item, index, total, _bot, _meta\)[\s\S]*?compactInBotPanel=\{true\}[\s\S]*?flattenSubSessions=\{true\}[\s\S]*?reserveChevronSlot=\{false\}/,
  );
  assert.match(
    sidebarSrc,
    /wsHandle\.agents\.create\(\s*buildBotSessionCreateOptions\(providerModel,\s*agentDailyCategory(?:,\s*targetTrack)?\),?\s*\)/,
  );
  assert.match(sidebarSrc, /borderWidth:\s*0,/);
});

test("Bot defaultTrack 持久化与隔离红线：外部 paseo-bots 仅写本地 botOverrides 绝不改写 bots.json", async () => {
  const tempHome = await mkdtemp(join(tmpdir(), "paseo-bots-default-track-"));
  try {
    const pbDir = join(tempHome, "plugin-settings", "paseo-bots");
    await mkdir(pbDir, { recursive: true });
    const pbPath = join(pbDir, "bots.json");
    const initialPbContent = JSON.stringify(
      {
        version: 3,
        values: {
          bots: [
            {
              id: "bot-dispatcher01",
              name: "总控调度台",
              title: "自动派发任务",
              description: "",
              soul: "你是总控",
              avatar: { seed: "bot-dispatcher01", style: "sprout", palette: null, shape: "rounded", imageUrl: null },
              hostId: null,
              provider: "antigravity",
              model: "gemini-4-neon",
              modeId: "full-access",
              thinkingOptionId: "high",
              memory: true,
              mcpServerIds: [],
              alwaysAllow: [],
              skillIds: [],
              apps: [],
              appRules: {},
              voice: { name: null, readReplies: false },
              contactBots: "allow",
              routines: [],
              playbooks: [],
              cwd: null,
              chatWorkspace: "background",
              notify: "chats",
              pinned: true,
              archived: false,
              createdAt: "2026-12-20T00:00:00.000Z",
              updatedAt: "2026-12-20T00:00:00.000Z",
            },
          ],
        },
      },
      null,
      2,
    );
    await writeFile(pbPath, initialPbContent, "utf8");

    // 1. 更新外部 Bot defaultTrack -> "rd"，外部 bots.json 必须字节完全不变
    const { bot: updatedDisp, snapshot: snapAfterRd } = await updateBotEntry(
      { id: "bot-dispatcher01", defaultTrack: "rd" },
      { paseoHome: tempHome },
    );
    assert.equal(updatedDisp.defaultTrack, "rd");
    assert.equal(
      snapAfterRd.bots.find((b) => b.id === "bot-dispatcher01")?.defaultTrack,
      "rd",
    );
    assert.equal(
      await readFile(pbPath, "utf8"),
      initialPbContent,
      "修改外部 Bot defaultTrack 绝不得改写外部 paseo-bots/bots.json",
    );

    // 2. 新建 paseo-bots Bot 指定 defaultTrack="rd" 时，bots.json 不得写入 defaultTrack，读取快照仍透出 "rd"
    const { bot: createdPbBot } = await createLocalBot(
      { name: "研发值班 Bot", subtitle: "排障", defaultTrack: "rd" },
      { paseoHome: tempHome },
    );
    assert.equal(createdPbBot.defaultTrack, "rd");
    const pbAfterCreate = JSON.parse(await readFile(pbPath, "utf8")) as {
      values: { bots: Array<Record<string, unknown>> };
    };
    const rawCreated = pbAfterCreate.values.bots.find((b) => b.id === createdPbBot.id);
    assert.ok(rawCreated);
    assert.equal("defaultTrack" in rawCreated, false, "外部 bots.json 不得包含 defaultTrack 字段");

    // 3. 本地回退存储（无 bots.json）创建与切换 defaultTrack 往返一致，畸形 override 自动清洗不崩溃
    const localOnlyHome = await mkdtemp(join(tmpdir(), "paseo-bots-local-track-"));
    try {
      const { bot: localBot } = await createLocalBot(
        { name: "本地研发 Bot", defaultTrack: "rd" },
        { paseoHome: localOnlyHome },
      );
      assert.equal(localBot.defaultTrack, "rd");

      const { bot: switchedDaily } = await updateBotEntry(
        { id: localBot.id, defaultTrack: "daily" },
        { paseoHome: localOnlyHome },
      );
      assert.equal(switchedDaily.defaultTrack, "daily");

      // 注入畸形 defaultTrack 到 botOverrides，读取必须清洗且不崩溃
      const localStorePath = join(localOnlyHome, "plugin-data", "paseo-multi-repo", "bots-teams.json");
      const rawStore = JSON.parse(await readFile(localStorePath, "utf8")) as Record<string, unknown>;
      rawStore.botOverrides = {
        [localBot.id]: { defaultTrack: "invalid-track" },
      };
      await writeFile(localStorePath, JSON.stringify(rawStore, null, 2), "utf8");
      const reloaded = await loadBotsAndTeamsSnapshot({ paseoHome: localOnlyHome });
      assert.ok(reloaded.bots.some((b) => b.id === localBot.id));
    } finally {
      await rm(localOnlyHome, { recursive: true, force: true });
    }

    // 4. matchBotForWorkspace 兼容 Bots/bots 目录大小写，确保能命中并注入真实 Bot 名
    const { matchBotForWorkspace } = await import("../client/sidebar/bots-teams-model");
    const matched = matchBotForWorkspace(
      {
        id: "wks_dd63c8cd9e102e68",
        hostId: "local",
        directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/bots/bot-dispatcher01",
        kind: "directory",
        name: "bot-dispatcher01",
        title: null,
        branch: null,
        indicator: "done",
        diffStat: null,
        createdAt: "2026-12-23T00:00:00.000Z",
      },
      snapAfterRd.bots,
    );
    assert.equal(matched?.id, "bot-dispatcher01");
    assert.equal(matched?.name, "总控调度台");
    assert.equal(matched?.defaultTrack, "rd");
  } finally {
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Bot 新建会话性能与反馈：跳过冗余元数据写入、同步防重入锁与按 Bot 粒度 RefreshCw 创建态", async () => {
  const { buildMissingWorkspaceMetadataPatch } = await import("../client/sidebar/bots-teams-model");
  // 1. 已有相同键值时返回 null，避免触发冗余 workspace.metadata.update.request
  assert.equal(
    buildMissingWorkspaceMetadataPatch(
      { "paseo.taskTrack": "daily", "paseo.dailyCategory": "bot" },
      { "paseo.taskTrack": "daily" },
    ),
    null,
  );
  // 2. 缺失或值不同时仅返回差异补丁
  assert.deepEqual(
    buildMissingWorkspaceMetadataPatch(
      { "paseo.taskTrack": "rd" },
      { "paseo.taskTrack": "daily", "paseo.dailyCategory": "bot" },
    ),
    { "paseo.taskTrack": "daily", "paseo.dailyCategory": "bot" },
  );
  assert.deepEqual(
    buildMissingWorkspaceMetadataPatch(undefined, { "paseo.taskTrack": "daily" }),
    { "paseo.taskTrack": "daily" },
  );

  // 3. BotsUnifiedSection 在 creatingBotId 命中时强制展示操作区并将对应 Bot 的 + 切为 RefreshCw
  const { BotsUnifiedSection } = await import("../client/sidebar/BotsAndTeamsSidebarSection");
  const g = globalThis as Record<string, unknown>;
  g[stateSlotsKey] = [];
  g[stateCursorKey] = 0;

  const botA: BotEntry = {
    id: "bot-dispatcher01",
    name: "总控调度台",
    subtitle: "主控",
    instructions: "",
    accentColor: "#4F8EF7",
    badgeText: "总控",
    pinned: true,
    isSystem: true,
    archived: false,
    source: "paseo-bots",
    provider: "antigravity",
    model: "gemini-4-neon",
    createdAt: "",
    updatedAt: "",
  };
  const botB: BotEntry = { ...botA, id: "bot-review", name: "评审助手", pinned: false, isSystem: false };
  const tree = BotsUnifiedSection({
    bots: [botA, botB],
    activeBotId: botA.id,
    sessionsByBotId: new Map(),
    openingChat: true,
    creatingBotId: botB.id,
    palette: {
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
    },
    onSelectBot: () => {},
    onOpenBotDrawer: () => {},
    onNewBotSession: () => {},
    onOpenCreateBot: () => {},
    renderBotSessionRow: () => null,
  });

  const nodes: Array<{ type: unknown; props?: Record<string, unknown> }> = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const n = node as { type?: unknown; props?: Record<string, unknown> };
    nodes.push({ type: n.type, props: n.props });
    if (n.props && "children" in n.props) walk(n.props.children);
  };
  walk(tree);

  const botBBtn = nodes.find((n) => n.props?.testID === `sidebar-bot-new-session-${botB.id}`);
  assert.ok(botBBtn, "未选中的创建中 Bot 必须保持行内创建按钮可见");
  assert.equal(botBBtn?.props?.accessibilityLabel, "正在为 评审助手 新建会话...");
  const botBChild = botBBtn?.props?.children as { props?: { name?: string } } | undefined;
  assert.equal(botBChild?.props?.name, "RefreshCw");

  const botABtn = nodes.find((n) => n.props?.testID === "sidebar-bot-new-session-btn");
  assert.ok(botABtn);
  assert.equal(botABtn?.props?.accessibilityLabel, "为 总控调度台 新建会话");
  const botAChild = botABtn?.props?.children as { props?: { name?: string } } | undefined;
  assert.equal(botAChild?.props?.name, "Plus");
});

test("tryUnifiedBotSession P1-3 首击本机身份确认回归：延迟解析、失败阻断与远端跳过", async (t) => {
  const stubDir = await mkdtemp(join(tmpdir(), "paseo-p13-sidebar-stubs-"));
  const writeStub = (name: string, code: string) => {
    const file = join(stubDir, name);
    return writeFile(file, code, "utf8").then(() => pathToFileURL(file).href);
  };
  const baseRnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href;
  const [reactStub, jsxStub, rnStub, rqStub, clientStub, uiStub] = await Promise.all([
    writeStub(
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
    ),
    writeStub(
      "jsx.ts",
      [
        "export const Fragment = Symbol.for('react.fragment');",
        "export function jsx(type: unknown, props: Record<string, unknown> | null, key?: string) { return { type, key: key ?? null, props: props ?? {} }; }",
        "export const jsxs = jsx;",
        "export const jsxDEV = jsx;",
      ].join("\n"),
    ),
    writeStub(
      "rn.ts",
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
    ),
    writeStub(
      "rq.ts",
      "export const useQuery = () => ({ data: undefined }); export const useQueryClient = () => ({ invalidateQueries: async () => {}, fetchQuery: async () => null });",
    ),
    writeStub(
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
    ),
    writeStub(
      "ui.ts",
      [
        "export const Icon = function Icon(props: Record<string, unknown>) { return { type: 'Icon', props }; };",
        "export const Modal = Object.assign(function Modal(props: Record<string, unknown>) { return { type: 'Modal', props }; }, { Content: function ModalContent(props: Record<string, unknown>) { return { type: 'ModalContent', props }; } });",
        "export const ScrollView = function ScrollView(props: Record<string, unknown>) { return { type: 'ScrollView', props }; };",
        "export const TextInput = function TextInput(props: Record<string, unknown>) { return { type: 'TextInput', props }; };",
        "export const useToast = () => ({ show: () => {} });",
      ].join("\n"),
    ),
  ]);
  const localHooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react") return { url: reactStub, shortCircuit: true };
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
        return { url: jsxStub, shortCircuit: true };
      }
      if (specifier === "react-native") return { url: rnStub, shortCircuit: true };
      if (specifier === "@tanstack/react-query") return { url: rqStub, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client") return { url: clientStub, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client/ui") return { url: uiStub, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  t.after(async () => {
    localHooks.deregister();
    await rm(stubDir, { recursive: true, force: true });
  });

  const { tryUnifiedBotSession } = await import("../client/sidebar/MultiRepoSidebar");
  const bot: BotEntry = {
    id: "bot-alpha",
    name: "Alpha Bot",
    subtitle: "测试",
    instructions: "",
    accentColor: "#4F8EF7",
    badgeText: "AL",
    pinned: false,
    isSystem: false,
    archived: false,
    source: "paseo-bots",
    paseoBotsId: "bot-alpha",
    provider: "antigravity",
    model: "gemini-4-neon",
    workspaceDir: "/tmp/bots/bot-alpha",
    createdAt: "",
    updatedAt: "",
  };

  // 1. 首击 selfServerId 为空，异步确认本机为 srv-local-1 -> 成功走统一 RPC 并按确认 ID 导航
  let createCalls = 0;
  const createdTargets: Array<{ agentId: string; hostId: string }> = [];
  const resolvedOutcome = await tryUnifiedBotSession({
    bot,
    currentHostId: "srv-local-1",
    selfServerId: null,
    resolveSelfServerId: async () => "srv-local-1",
    dailyCategory: "bot",
    taskTrack: "daily",
    createBotSession: async () => {
      createCalls += 1;
      return {
        status: "created",
        agentId: "ag-local-1",
        workspaceId: "ws-local-1",
        botId: "bot-alpha",
        provider: "antigravity",
        model: "gemini-4-neon",
        setupFingerprint: "fp-local-1",
      };
    },
    onCreated: (agentId, hostId) => createdTargets.push({ agentId, hostId }),
    onError: () => {
      throw new Error("should not trigger onError");
    },
  });
  assert.equal(resolvedOutcome, "handled");
  assert.equal(createCalls, 1);
  assert.deepEqual(createdTargets, [{ agentId: "ag-local-1", hostId: "srv-local-1" }]);

  // 2. 首击 selfServerId 为空且 resolveSelfServerId 失败/返回 null -> 0 次 RPC、返回 handled 并报错（严禁 skip）
  for (const resolver of [async () => null, async () => { throw new Error("hosts unavailable"); }]) {
    let rpcCalls = 0;
    const errors: string[] = [];
    const unknownOutcome = await tryUnifiedBotSession({
      bot,
      currentHostId: "srv-local-1",
      selfServerId: null,
      resolveSelfServerId: resolver,
      dailyCategory: "bot",
      taskTrack: "daily",
      createBotSession: async () => {
        rpcCalls += 1;
        return { status: "error", errorCode: "UNEXPECTED", error: "unexpected" };
      },
      onCreated: () => {
        throw new Error("should not navigate");
      },
      onError: (msg) => errors.push(msg),
    });
    assert.equal(unknownOutcome, "handled");
    assert.equal(rpcCalls, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /Host 身份/);
  }

  // 2b. 多主机场景下 currentHostId 与 matchedWs 均为空且 requireSelfServerId=true / resolver 失败 -> 必须报错阻断，禁止以字面量 "local" 创建或导航
  for (const scenario of [
    { label: "requireSelfServerId=true", requireSelfServerId: true, resolveSelfServerId: undefined },
    { label: "resolver returns null", requireSelfServerId: false, resolveSelfServerId: async () => null },
    { label: "resolver throws", requireSelfServerId: false, resolveSelfServerId: async () => { throw new Error("hosts unavailable"); } },
  ]) {
    let rpcCalls = 0;
    const errors: string[] = [];
    const multiHostUnknownOutcome = await tryUnifiedBotSession({
      bot,
      matchedWs: undefined,
      currentHostId: null,
      selfServerId: null,
      requireSelfServerId: scenario.requireSelfServerId,
      resolveSelfServerId: scenario.resolveSelfServerId,
      dailyCategory: "bot",
      taskTrack: "daily",
      createBotSession: async () => {
        rpcCalls += 1;
        return { status: "error", errorCode: "UNEXPECTED", error: "unexpected" };
      },
      onCreated: () => {
        throw new Error(`${scenario.label}: should not navigate`);
      },
      onError: (msg) => errors.push(msg),
    });
    assert.equal(multiHostUnknownOutcome, "handled", scenario.label);
    assert.equal(rpcCalls, 0, scenario.label);
    assert.equal(errors.length, 1, scenario.label);
    assert.match(errors[0]!, /Host 身份/, scenario.label);
  }

  // 2c. 旧环境缺少 hosts.list（requireSelfServerId=false 且无 resolver、currentHostId 为空）-> 保留 "local" 兼容
  const legacyTargets: Array<{ agentId: string; hostId: string }> = [];
  const legacyOutcome = await tryUnifiedBotSession({
    bot,
    matchedWs: undefined,
    currentHostId: null,
    selfServerId: null,
    requireSelfServerId: false,
    dailyCategory: "bot",
    taskTrack: "daily",
    createBotSession: async () => ({
      status: "created",
      agentId: "ag-legacy-1",
      workspaceId: "ws-legacy-1",
      botId: "bot-alpha",
      provider: "antigravity",
      model: "gemini-4-neon",
      setupFingerprint: "fp-legacy",
    }),
    onCreated: (agentId, hostId) => legacyTargets.push({ agentId, hostId }),
    onError: () => {
      throw new Error("legacy mode should not error");
    },
  });
  assert.equal(legacyOutcome, "handled");
  assert.deepEqual(legacyTargets, [{ agentId: "ag-legacy-1", hostId: "local" }]);

  // 3. 已确认本机为 srv-local-1 且当前 Host 为远端 srv-remote-2 -> 返回 skip
  let remoteRpcCalls = 0;
  const remoteOutcome = await tryUnifiedBotSession({
    bot,
    currentHostId: "srv-remote-2",
    selfServerId: "srv-local-1",
    dailyCategory: "bot",
    taskTrack: "daily",
    createBotSession: async () => {
      remoteRpcCalls += 1;
      return { status: "error", errorCode: "UNEXPECTED", error: "unexpected" };
    },
    onCreated: () => {},
    onError: () => {},
  });
  assert.equal(remoteOutcome, "skip");
  assert.equal(remoteRpcCalls, 0);
});
