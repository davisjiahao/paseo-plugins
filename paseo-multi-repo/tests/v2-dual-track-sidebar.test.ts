import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  DELIVERED_COOL_AFTER_MS,
  TASK_TRACK_META_KEY,
  DAILY_CATEGORY_META_KEY,
  buildTaskFlowModel,
  classifySidebarTaskTrack,
  filterTaskFlowModel,
  isArchivedTaskFlowAgent,
  isManagedBotBackgroundWorkspace,
  isManagedBotPathHint,
  isPerSessionTaskFlowCard,
  isTaskFlowCardSelected,
  isTaskFlowSubagent,
  mergeTaskFlowWorkspaces,
  normalizeSafeIssueIdentifier,
  resolveDailyCategory,
  shouldShowAgentInTaskFlow,
  stripLeadingIssueIdentifier,
  type TaskFlowAgentInput,
  type TaskFlowWorkspaceInput,
} from "../shared/sidebar-task-flow";
import {
  groupAgentsByWorkspace,
  type AgentLike,
  type WorkspaceLike,
} from "../client/sidebar/sidebar-model";
import type { MultiRepoMeta } from "../shared/schema";

const HOST = "host-local";
const NOW_MS = Date.parse("2026-12-23T12:00:00.000Z");

function keyOf(id: string): string {
  return `${encodeURIComponent(HOST)}:${id}`;
}

function makeMeta(overrides: Partial<MultiRepoMeta> = {}): MultiRepoMeta {
  return {
    version: 1,
    kind: "multi-repo",
    slug: "task-v2-demo",
    rootDir: "/Users/dev/.paseo/multi-workspaces/task-v2-demo",
    repos: [],
    serviceAuditLog: [],
    pendingMembers: [],
    detachedMembers: [],
    reviewedHashes: {},
    ...overrides,
  };
}

function makeWs(
  id: string,
  overrides: Partial<TaskFlowWorkspaceInput> = {},
): TaskFlowWorkspaceInput {
  return {
    id,
    hostId: HOST,
    name: id,
    createdAt: "2026-12-23T10:00:00.000Z",
    ...overrides,
  };
}

function makeAgent(
  id: string,
  workspaceId: string,
  overrides: Partial<TaskFlowAgentInput> = {},
): TaskFlowAgentInput {
  return {
    id,
    hostId: HOST,
    workspaceId,
    status: "idle",
    title: `会话 ${id}`,
    createdAt: "2026-12-23T10:00:00.000Z",
    lastActivityAt: "2026-12-23T11:00:00.000Z",
    ...overrides,
  };
}

test("1. classifySidebarTaskTrack 遵循冻结契约 5 级确定性优先级", () => {
  // (1) 外部工单绑定优先于显式 taskTrack=daily 与受管 Bots 路径
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w1", {
        directory: "/Users/dev/.paseo-chat",
        metadata: { [TASK_TRACK_META_KEY]: "daily", "external.issueIdentifier": "BAOX-9001" },
      }),
      isChatEntry: true,
    }),
    "rd",
  );
  // (1b) multiRepo planningOrigin / repos 优先于显式 daily
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w2", { metadata: { [TASK_TRACK_META_KEY]: "daily" } }),
      meta: makeMeta({ planningOrigin: "ai-session" }),
    }),
    "rd",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w3", { metadata: { [TASK_TRACK_META_KEY]: "daily" } }),
      meta: makeMeta({
        repos: [
          {
            id: "r1",
            projectId: "p1",
            alias: "svc-a",
            repoRoot: "/repos/svc-a",
            worktreePath: "/wt/svc-a",
            baseBranch: "main",
            branch: "feat/x",
          },
        ],
      }),
    }),
    "rd",
  );
  // (1c) Agent 上的外部工单 metadata 同样强制归 rd
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w4", { directory: "/Users/dev/notes" }),
      agents: [makeAgent("a1", "w4", { metadata: { "external.issueId": "iss-123" } })],
    }),
    "rd",
  );

  // (2) 无外部工单 / 无多仓时显式 taskTrack 生效（覆盖 git 与 chat 特征）
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w5", {
        kind: "worktree",
        branch: "feat/demo",
        metadata: { [TASK_TRACK_META_KEY]: "daily" },
      }),
    }),
    "daily",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w6", {
        directory: "/Users/dev/.paseo-chat",
        metadata: { [TASK_TRACK_META_KEY]: "rd" },
      }),
      isChatEntry: true,
    }),
    "rd",
  );
  // Agent 级冲突：任一可见会话显式 rd 则优先归 rd，避免误隐研发任务
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w6b"),
      agents: [
        makeAgent("a-d", "w6b", { metadata: { [TASK_TRACK_META_KEY]: "daily" } }),
        makeAgent("a-r", "w6b", { metadata: { [TASK_TRACK_META_KEY]: "rd" } }),
      ],
    }),
    "rd",
  );

  // (3) 自由对话与受管 Bots 目录/标识归 daily
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w7", { directory: "/Users/dev/.paseo-chat" }),
    }),
    "daily",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w8", { directory: "/Users/dev/any" }),
      isChatEntry: true,
    }),
    "daily",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w9", {
        directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-1",
      }),
    }),
    "daily",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w10", {
        directory: "/Users/dev/.paseo/plugin-data/personal-assistants/bots/bot-2/workspace",
      }),
    }),
    "daily",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w11", {
        directory: "/Users/dev/.paseo/plugin-data/paseo-multi-repo/bots/bot-3",
      }),
    }),
    "daily",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w12", {
        directory: "/Users/dev/custom-bot-dir",
        metadata: { botId: "bot-custom-1" },
      }),
    }),
    "daily",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w13", {
        directory: "/Users/dev/custom-managed-dir/sub",
      }),
      managedBotDirs: new Set(["/Users/dev/custom-managed-dir"]),
    }),
    "daily",
  );

  // (4) Git / worktree / branch / diffStat 特征归 rd
  assert.equal(classifySidebarTaskTrack({ workspace: makeWs("w14", { kind: "worktree" }) }), "rd");
  assert.equal(classifySidebarTaskTrack({ workspace: makeWs("w15", { kind: "local_checkout" }) }), "rd");
  assert.equal(classifySidebarTaskTrack({ workspace: makeWs("w16", { branch: "feat/pay" }) }), "rd");
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w17", { diffStat: { additions: 1, deletions: 0 } }),
    }),
    "rd",
  );

  // (5) 纯无分支普通目录归 daily
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("w18", { kind: "directory", directory: "/Users/dev/misc-notes" }),
    }),
    "daily",
  );
});

test("2. 修复 idle 闲聊误标已交付 + 严格真交付信号校验 + 3 天自动降温", () => {
  const twoDaysAgo = new Date(NOW_MS - 2 * 24 * 60 * 60 * 1000).toISOString();
  const fourDaysAgo = new Date(NOW_MS - DELIVERED_COOL_AFTER_MS - 60_000).toISOString();

  const workspaces: TaskFlowWorkspaceInput[] = [
    makeWs("ws-idle-rd", { kind: "worktree", branch: "feat/explore", title: "空闲探索分支" }),
    makeWs("ws-empty-batch-done", {
      kind: "directory",
      title: "0 仓 batch completed 不算交付",
    }),
    makeWs("ws-batch-done", {
      kind: "directory",
      title: "多仓装配完成（近 3 天）",
      lastPromptAt: twoDaysAgo,
    }),
    makeWs("ws-finished-old", {
      kind: "worktree",
      branch: "feat/old-done",
      title: "4 天前已完成需求",
      createdAt: fourDaysAgo,
      lastPromptAt: fourDaysAgo,
    }),
    makeWs("ws-exact-3d", {
      kind: "worktree",
      branch: "feat/exact-3d",
      title: "恰好 3 天交付项（仍在近 3 天内）",
      indicator: "done",
      createdAt: new Date(NOW_MS - DELIVERED_COOL_AFTER_MS).toISOString(),
      lastPromptAt: new Date(NOW_MS - DELIVERED_COOL_AFTER_MS).toISOString(),
    }),
    makeWs("ws-indicator-done", {
      kind: "worktree",
      branch: "feat/ind-done",
      title: "indicator done 交付项",
      indicator: "done",
      lastPromptAt: twoDaysAgo,
    }),
  ];

  const multiRepoMap = new Map<string, MultiRepoMeta>([
    [
      keyOf("ws-empty-batch-done"),
      makeMeta({
        planningOrigin: "ai-session",
        repos: [],
        batchProgress: {
          txnId: "t-empty",
          status: "completed",
          total: 0,
          completed: 0,
          steps: [],
          updatedAt: twoDaysAgo,
        },
      }),
    ],
    [
      keyOf("ws-batch-done"),
      makeMeta({
        repos: [
          {
            id: "r1",
            projectId: "p1",
            alias: "svc",
            repoRoot: "/repos/svc",
            worktreePath: "/wt/svc",
            baseBranch: "main",
            branch: "feat/batch-done",
          },
        ],
        batchProgress: {
          txnId: "t-done",
          status: "completed",
          total: 1,
          completed: 1,
          steps: [],
          updatedAt: twoDaysAgo,
        },
      }),
    ],
  ]);

  const agentsMap = new Map<string, readonly TaskFlowAgentInput[]>([
    [keyOf("ws-idle-rd"), [makeAgent("ag-idle", "ws-idle-rd", { status: "idle" })]],
    [
      keyOf("ws-finished-old"),
      [
        makeAgent("ag-old-fin", "ws-finished-old", {
          status: "idle",
          attentionReason: "finished",
          createdAt: fourDaysAgo,
          lastActivityAt: fourDaysAgo,
        }),
      ],
    ],
    [
      keyOf("ws-indicator-done"),
      [
        makeAgent("ag-ind-done", "ws-indicator-done", {
          status: "idle",
          createdAt: twoDaysAgo,
          lastActivityAt: twoDaysAgo,
        }),
      ],
    ],
    [
      keyOf("ws-exact-3d"),
      [
        makeAgent("ag-exact-3d", "ws-exact-3d", {
          status: "idle",
          createdAt: new Date(NOW_MS - DELIVERED_COOL_AFTER_MS).toISOString(),
          lastActivityAt: new Date(NOW_MS - DELIVERED_COOL_AFTER_MS).toISOString(),
        }),
      ],
    ],
  ]);

  const model = buildTaskFlowModel({
    workspaces,
    agentsByWorkspaceKey: agentsMap,
    multiRepoByWorkspaceKey: multiRepoMap,
    nowMs: NOW_MS,
  });

  const groupMap = new Map(model.rdGroups.map((g) => [g.key, g]));
  const discussingIds = groupMap.get("discussing")?.items.map((c) => c.workspaceId) ?? [];
  assert.deepEqual(
    discussingIds.sort(),
    ["ws-empty-batch-done", "ws-idle-rd"],
    "普通 idle 与 0 仓 batch completed 必须归入 discussing（探索中），严禁误标已交付",
  );
  const idleCard = groupMap.get("discussing")?.items.find((c) => c.workspaceId === "ws-idle-rd");
  assert.equal(idleCard?.statusText.includes("空闲"), true);

  const delivered = groupMap.get("delivered")!;
  assert.deepEqual(
    delivered.items.map((c) => c.workspaceId).sort(),
    ["ws-batch-done", "ws-exact-3d", "ws-indicator-done"],
    "近 3 天（含恰好 3 天边界）真交付项保留在 items",
  );
  assert.deepEqual(
    delivered.cooledItems.map((c) => c.workspaceId),
    ["ws-finished-old"],
    "超过 3 天的已交付项必须自动拆入 cooledItems",
  );
  assert.equal(delivered.cooledCount, 1);
  assert.equal(model.totalTasks, 6, "totalTasks 应计入 cooledItems");
  assert.equal(model.hiddenWorkspaceCount, 0);
});

test("3. 多会话完整展开、proposal_ready 强制直达规划、dailyItems 零已交付与隐藏目录精确计数", () => {
  const workspaces: TaskFlowWorkspaceInput[] = [
    makeWs("ws-multi", {
      kind: "worktree",
      branch: "feat/multi",
      title: "支付重构多会话",
      lastPromptAt: "2026-12-23T11:30:00.000Z",
    }),
    makeWs("ws-prop", {
      title: "提案待确认",
      lastPromptAt: "2026-12-23T11:50:00.000Z",
    }),
    makeWs("ws-chat", {
      directory: "/Users/dev/.paseo-chat",
      title: ".paseo-chat",
      lastPromptAt: "2026-12-23T11:40:00.000Z",
    }),
    makeWs("ws-bot-bg", {
      directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-weekly",
      kind: "directory",
      title: "周报助手",
      background: true,
      lastPromptAt: "2026-12-23T11:55:00.000Z",
    }),
    makeWs("ws-pure-empty-rd", { kind: "worktree", branch: "main" }),
    makeWs("ws-pure-empty-daily", { kind: "directory", directory: "/Users/dev/empty-folder" }),
    makeWs("ws-bg-hidden", { kind: "directory", background: true }),
    makeWs("ws-archiving", { kind: "worktree", branch: "feat/arc", archivingAt: "2026-12-23T11:00:00.000Z" }),
  ];

  const multiRepoMap = new Map<string, MultiRepoMeta>([
    [
      keyOf("ws-multi"),
      makeMeta({
        externalIssueIdentifier: "BAOX-4012",
        devLeadSession: { agentId: "ag-lead", status: "active" },
        repos: [
          {
            id: "r1",
            projectId: "p1",
            alias: "pay",
            repoRoot: "/repos/pay",
            worktreePath: "/Users/dev/.paseo/multi-workspaces/pay",
            baseBranch: "main",
            branch: "feat/multi",
          },
        ],
      }),
    ],
    [
      keyOf("ws-prop"),
      makeMeta({
        planningOrigin: "ai-session",
        planningPhase: "proposal_ready",
        planningSession: { agentId: "ag-plan", status: "active" },
        pendingPlan: {
          planVersion: 1,
          summary: "优惠券多仓选仓提案",
          repos: [],
          warnings: [],
          externalLinkBlocked: false,
          updatedAt: "2026-12-23T11:50:00.000Z",
        },
      }),
    ],
  ]);

  const agentsMap = new Map<string, readonly TaskFlowAgentInput[]>([
    [
      keyOf("ws-multi"),
      [
        makeAgent("ag-worker", "ws-multi", { status: "running", title: "子会话单测修复" }),
        makeAgent("ag-lead", "ws-multi", { status: "idle", title: "主开发 Lead" }),
        makeAgent("ag-perm", "ws-multi", {
          status: "idle",
          requiresAttention: true,
          attentionReason: "permission",
          title: "等待执行部署审批",
        }),
        makeAgent("ag-bg", "ws-multi", { status: "running", background: true, title: "隐藏后台" }),
      ],
    ],
    [
      keyOf("ws-prop"),
      [makeAgent("ag-plan", "ws-prop", { status: "idle", title: "只读规划会话" })],
    ],
    [
      keyOf("ws-chat"),
      [
        makeAgent("ag-chat-1", "ws-chat", {
          title: "帮我整理本周周报",
          status: "idle",
          attentionReason: "finished",
          lastActivityAt: "2026-12-23T11:45:00.000Z",
        }),
        makeAgent("ag-chat-2", "ws-chat", {
          title: "邮件润色草稿 /Users/dev/secret.txt",
          status: "running",
          metadata: { [DAILY_CATEGORY_META_KEY]: "writing" },
          lastActivityAt: "2026-12-23T11:48:00.000Z",
        }),
      ],
    ],
    [
      keyOf("ws-bot-bg"),
      [
        makeAgent("ag-bot-1", "ws-bot-bg", {
          title: "周五自动汇总草稿",
          status: "idle",
          lastActivityAt: "2026-12-23T11:55:00.000Z",
        }),
      ],
    ],
  ]);

  const model = buildTaskFlowModel({
    workspaces,
    agentsByWorkspaceKey: agentsMap,
    multiRepoByWorkspaceKey: multiRepoMap,
    nowMs: NOW_MS,
  });

  // hiddenWorkspaceCount 仅统计未出现在 dailyItems 与 rdGroups 的纯空可见底层目录（ws-pure-empty-rd + ws-pure-empty-daily）
  assert.equal(model.hiddenWorkspaceCount, 2);

  // 多会话完整呈现且过滤 background 会话
  const needsMe = model.rdGroups.find((g) => g.key === "needs_me")!.items;
  const multiCard = needsMe.find((c) => c.workspaceId === "ws-multi")!;
  assert.equal(multiCard.sessions.length, 3, "非 background 全部 3 个会话都应呈现");
  assert.equal(multiCard.sessions[0]?.agentId, "ag-perm", "异常/待审批主会话排首位");
  assert.equal(multiCard.sessions[0]?.isPrimary, true);
  assert.equal(multiCard.sessions[0]?.statusLabel, "待确认");
  assert.equal(multiCard.sessions.some((s) => s.agentId === "ag-bg"), false);
  assert.equal(multiCard.sessions.some((s) => s.agentId === "ag-worker" && s.statusLabel === "运行中"), true);

  // proposal_ready 即使有 planningSession.agentId 也必须优先 open_planning
  const propCard = needsMe.find((c) => c.workspaceId === "ws-prop")!;
  assert.equal(propCard.targetAction, "open_planning");
  assert.equal(propCard.targetAgentId, "ag-plan");

  // dailyItems 包含受管 background Bot + 两条自由对话，倒序且无「已交付」和本地路径
  assert.equal(model.totalDailyItems, 3);
  assert.deepEqual(
    model.dailyItems.map((d) => d.agentId),
    ["ag-bot-1", "ag-chat-2", "ag-chat-1"],
  );
  assert.equal(model.dailyItems[0]?.botName, "周报助手");
  assert.equal(model.dailyItems[0]?.dailyCategory, "bot");
  assert.equal(model.dailyItems[1]?.dailyCategory, "writing");
  assert.equal(model.dailyItems[2]?.dailyCategory, "weekly_report");

  const dailyJson = JSON.stringify(model.dailyItems);
  assert.equal(dailyJson.includes("已交付"), false, "dailyItems 严禁出现「已交付」");
  assert.equal(dailyJson.includes("/Users/"), false, "dailyItems 严禁泄漏本地路径");
  assert.equal(JSON.stringify(model).includes("/Users/"), false, "整个双轨模型严禁泄漏本地路径");
});

test("4. filterTaskFlowModel 支持标题/单号/状态/Bot 名/子会话标题与降温项即时过滤", () => {
  const fourDaysAgo = new Date(NOW_MS - DELIVERED_COOL_AFTER_MS - 3600_000).toISOString();
  const model = buildTaskFlowModel({
    workspaces: [
      makeWs("ws-a", { kind: "worktree", branch: "feat/a", title: "订单计价改造" }),
      makeWs("ws-old", {
        kind: "worktree",
        branch: "feat/old",
        title: "核保归档历史单",
        indicator: "done",
        createdAt: fourDaysAgo,
        lastPromptAt: fourDaysAgo,
      }),
      makeWs("ws-bot", {
        directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-qa",
        kind: "directory",
        title: "报销顾问",
      }),
    ],
    agentsByWorkspaceKey: new Map([
      [
        keyOf("ws-a"),
        [
          makeAgent("ag-1", "ws-a", {
            title: "数据库索引排查",
            status: "running",
            metadata: { "external.issueIdentifier": "BAOX-7788" },
          }),
        ],
      ],
      [
        keyOf("ws-old"),
        [makeAgent("ag-old", "ws-old", { title: "旧单收尾", createdAt: fourDaysAgo, lastActivityAt: fourDaysAgo })],
      ],
      [
        keyOf("ws-bot"),
        [makeAgent("ag-bot", "ws-bot", { title: "差旅住宿标准是多少" })],
      ],
    ]),
    multiRepoByWorkspaceKey: new Map(),
    nowMs: NOW_MS,
  });

  assert.equal(filterTaskFlowModel(model, "   "), model, "空查询直接返回原模型引用");

  // 按子会话标题命中 RD 卡片
  const bySub = filterTaskFlowModel(model, "索引排查");
  assert.equal(bySub.totalTasks, 1);
  assert.equal(bySub.totalDailyItems, 0);
  assert.equal(bySub.rdGroups.find((g) => g.key === "ai_working")?.items[0]?.workspaceId, "ws-a");

  // 按单号命中
  const byIssue = filterTaskFlowModel(model, "baox-7788");
  assert.equal(byIssue.totalTasks, 1);

  // 按 Bot 名命中日常项
  const byBot = filterTaskFlowModel(model, "报销顾问");
  assert.equal(byBot.totalDailyItems, 1);
  assert.equal(byBot.totalTasks, 0);

  // 命中 3 天前降温项
  const byCooled = filterTaskFlowModel(model, "核保归档");
  const delivered = byCooled.rdGroups.find((g) => g.key === "delivered")!;
  assert.equal(delivered.items.length, 0);
  assert.equal(delivered.cooledCount, 1);
  assert.equal(byCooled.totalTasks, 1);
});

test("5. TaskFlowSidebar 与 MultiRepoSidebar 零 HTML DOM 与关键双轨接线静态守卫", async () => {
  const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const sharedSrc = await fs.readFile(path.join(pluginRoot, "shared", "sidebar-task-flow.ts"), "utf8");
  const taskFlowSrc = await fs.readFile(
    path.join(pluginRoot, "client", "sidebar", "TaskFlowSidebar.tsx"),
    "utf8",
  );
  const sidebarSrc = await fs.readFile(
    path.join(pluginRoot, "client", "sidebar", "MultiRepoSidebar.tsx"),
    "utf8",
  );

  // 纯函数模块零 RN / Node 依赖
  assert.equal(/from\s+["'](?:react-native|node:|fs|path|os)/.test(sharedSrc), false);

  // 零 HTML DOM（覆盖 TaskFlowSidebar 及全部 Bot 配置入口）
  const htmlDomRegex =
    /<(?:div|span|button|input|textarea|select|form|table|tr|td|th|ul|li|p|a|img|h[1-6]|section|header|footer|nav)\b|window\.document|document\.createElement|innerHTML|dangerouslySetInnerHTML/;
  assert.equal(htmlDomRegex.test(taskFlowSrc), false, "TaskFlowSidebar 严禁使用 HTML DOM");
  for (const botFile of ["BotConfigScreen.tsx", "BotDetailDrawer.tsx", "CreateBotModal.tsx"]) {
    const botSrc = await fs.readFile(path.join(pluginRoot, "client", "bots", botFile), "utf8");
    assert.equal(htmlDomRegex.test(botSrc), false, `${botFile} 严禁使用 HTML DOM`);
    assert.equal(botSrc.includes("快捷对话（默认）"), true, `${botFile} 缺少「快捷对话（默认）」轨道选项`);
    assert.equal(botSrc.includes("研发任务流"), true, `${botFile} 缺少「研发任务流」轨道选项`);
  }

  // 必备 testID 与交互文案（「日常助手 · Bots」已更名为「快捷对话 · Bots」）
  assert.equal(taskFlowSrc.includes("日常助手"), false, "TaskFlowSidebar 不得残留旧文案「日常助手」");
  for (const required of [
    'testID="task-flow-new-requirement-btn"',
    'testID="task-flow-search-input"',
    'testID={`task-flow-subsession-${session.agentId}`}',
    'testID="task-flow-cooled-toggle-btn"',
    "未入流底层目录",
    "仓库树",
  ]) {
    assert.equal(taskFlowSrc.includes(required), true, `TaskFlowSidebar 缺少 ${required}`);
  }

  // MultiRepoSidebar 接线：Bot 真名/defaultTrack 注入与 external-watch-state 兜底透传
  assert.match(sidebarSrc, /matchBotForWorkspace\(ws,\s*effectiveBotsState\.effectiveBots\)/);
  assert.match(sidebarSrc, /botDefaultTrack:\s*matchedBot\.defaultTrack/);
  assert.match(sidebarSrc, /useRpc\(getExternalWatchBindingsRpc\)/);
  assert.match(sidebarSrc, /externalWatchBindings,/);

  // MultiRepoSidebar 路由守卫：open_planning 必须先于 targetAgentId 分支（下线独立规划大屏后直入规划会话或失败恢复路径）
  const handlerStart = sidebarSrc.indexOf("const handleOpenTaskFlowCard = useCallback(");
  const openPlanningIdx = sidebarSrc.indexOf('if (card.targetAction === "open_planning")', handlerStart);
  const targetAgentIdx = sidebarSrc.indexOf("if (card.targetAgentId)", handlerStart);
  assert.ok(handlerStart > 0 && openPlanningIdx > handlerStart && targetAgentIdx > openPlanningIdx);

  // 移动端 390×844 独立纵向 flex 分栏守卫（防止滚动容器与底栏交叠）
  assert.equal(taskFlowSrc.includes('testID="task-flow-scroll-region"'), true);
  assert.match(taskFlowSrc, /container:\s*\{[^}]*flex:\s*1[^}]*minHeight:\s*0[^}]*overflow:\s*"hidden"/);
  assert.match(taskFlowSrc, /topControls:\s*\{[^}]*flexShrink:\s*0/);
  assert.match(taskFlowSrc, /scrollRegion:\s*\{[^}]*flex:\s*1[^}]*minHeight:\s*0[^}]*overflow:\s*"hidden"/);
  assert.match(taskFlowSrc, /footer:\s*\{[^}]*flexShrink:\s*0/);
  assert.match(sidebarSrc, /root:\s*\{[^}]*flex:\s*1[^}]*minHeight:\s*0/);
  assert.match(sidebarSrc, /workspaceColumn:\s*\{[^}]*flex:\s*1[^}]*minHeight:\s*0[^}]*overflow:\s*"hidden"/);

  // P1-2 & P1-3 接线守卫
  assert.match(sidebarSrc, /mergeTaskFlowWorkspaces\(/);
  assert.doesNotMatch(taskFlowSrc, /快捷对话 · Bots|随手聊|搜索任务 .*Bot|task-flow-chip-bots/);
  assert.match(sidebarSrc, /onNewAssistantSession=.*handleNewPersonalAssistantSession/);
  assert.doesNotMatch(sidebarSrc, /handleNewBotSession\(weeklyBot/);

  // Bot 新会话轨道仅写 agent metadata，绝不改写共享工作区 metadata；UI 文案对齐「新会话默认轨道」
  const newBotStart = sidebarSrc.indexOf("const handleNewBotSession = useCallback(");
  const newBotEnd = sidebarSrc.indexOf("const handleCreateBotSubmit = useCallback(", newBotStart);
  assert.ok(newBotStart > 0 && newBotEnd > newBotStart, "未定位到 handleNewBotSession 函数体");
  const newBotBody = sidebarSrc.slice(newBotStart, newBotEnd);
  assert.equal(
    newBotBody.includes("setWorkspaceMetadataSafely("),
    false,
    "handleNewBotSession 严禁写入共享 Bot 工作区 metadata 轨道",
  );
  assert.equal(newBotBody.includes("wsDailyCategory"), false, "wsDailyCategory 冗余变量应已清理");
  assert.match(
    newBotBody,
    /buildBotSessionCreateOptions\(providerModel,\s*agentDailyCategory,\s*targetTrack\)/,
  );
  const updateTrackStart = sidebarSrc.indexOf("const handleUpdateBotDefaultTrack = useCallback(");
  const updateTrackEnd = sidebarSrc.indexOf("const handleOpenBotFullConfig = useCallback(", updateTrackStart);
  assert.ok(updateTrackStart > 0 && updateTrackEnd > updateTrackStart);
  assert.equal(sidebarSrc.slice(updateTrackStart, updateTrackEnd).includes("新会话默认轨道"), true);
  const drawerSrc = await fs.readFile(path.join(pluginRoot, "client", "bots", "BotDetailDrawer.tsx"), "utf8");
  assert.equal(drawerSrc.includes("新会话默认轨道"), true);
});

test("6. V2.1 跨仓 Parity 矩阵（与外部工单平台 / 契约 §2 & §2.1 100% 同口径）", () => {
  // Agent 显式轨道优先于 Workspace 显式轨道
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("p1", { metadata: { [TASK_TRACK_META_KEY]: "daily" } }),
      agents: [makeAgent("a1", "p1", { metadata: { [TASK_TRACK_META_KEY]: "rd" } })],
    }),
    "rd",
    "workspace=daily + agent=rd 必须判为 rd",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("p2", { metadata: { [TASK_TRACK_META_KEY]: "rd" } }),
      agents: [makeAgent("a2", "p2", { metadata: { [TASK_TRACK_META_KEY]: "daily" } })],
    }),
    "daily",
    "workspace=rd + agent=daily 必须判为 daily",
  );
  // 大小写与空白归一化
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("p2b", { metadata: { [TASK_TRACK_META_KEY]: "  RD  " } }),
    }),
    "rd",
  );
  // 多可见 Agent 冲突时 rd 优先，但忽略 background agent 的显式 rd 标签
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("p2c", { metadata: { [TASK_TRACK_META_KEY]: "daily" } }),
      agents: [
        makeAgent("a-vis-daily", "p2c", { metadata: { [TASK_TRACK_META_KEY]: "daily" } }),
        makeAgent("a-bg-rd", "p2c", { background: true, metadata: { [TASK_TRACK_META_KEY]: "rd" } }),
      ],
    }),
    "daily",
  );

  // 自由对话严格按 basename 匹配：/repo/.paseo-chat/checkout 不得误判为 daily
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("p3", {
        kind: "worktree",
        directory: "/Users/dev/repo/.paseo-chat/checkout",
      }),
    }),
    "rd",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("p3b", {
        kind: "directory",
        directory: "/Users/dev/repo/.paseo-chat/checkout",
        isGitRepo: true,
      }),
    }),
    "rd",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("p3c", {
        kind: "directory",
        directory: "/Users/dev/paseo-chat/",
      }),
    }),
    "daily",
  );

  // 零仓多仓规划/执行态全部强制归 rd
  const zeroRepoStates: Array<[string, Partial<MultiRepoMeta>]> = [
    ["planningPhase=ready", { planningPhase: "ready" }],
    ["planningPhase=planning", { planningPhase: "planning" }],
    ["planningPhase=proposal_ready", { planningPhase: "proposal_ready" }],
    ["planningPhase=provisioning", { planningPhase: "provisioning" }],
    ["planningPhase=failed", { planningPhase: "failed" }],
    [
      "pendingPlan",
      {
        pendingPlan: {
          planVersion: 1,
          summary: "零仓提案",
          repos: [],
          warnings: [],
          externalLinkBlocked: false,
          updatedAt: "2026-12-23T11:00:00.000Z",
        },
      },
    ],
    ["planningSession", { planningSession: { agentId: "ag-p", status: "active" } }],
    [
      "batchProgress",
      {
        batchProgress: {
          txnId: "tx-1",
          status: "running",
          total: 1,
          completed: 0,
          steps: [],
          updatedAt: "2026-12-23T11:00:00.000Z",
        },
      },
    ],
    ["devLeadSession", { devLeadSession: { agentId: "ag-l", status: "active" } }],
  ];
  for (const [label, override] of zeroRepoStates) {
    assert.equal(
      classifySidebarTaskTrack({
        workspace: makeWs(`p-zero-${label}`, {
          kind: "directory",
          metadata: { [TASK_TRACK_META_KEY]: "daily" },
        }),
        meta: makeMeta({ repos: [], ...override }),
      }),
      "rd",
      `零仓 ${label} 必须强制归 rd`,
    );
  }

  // resolveDailyCategory 严格对齐 §2.1（默认值必须是 general）
  const plainWs = makeWs("c-ws", { kind: "directory" });
  const plainAgent = makeAgent("c-ag", "c-ws");
  assert.equal(resolveDailyCategory(plainWs, plainAgent, "下午同步一下想法", false), "general");
  assert.equal(resolveDailyCategory(plainWs, plainAgent, "新对话", false), "general");
  assert.equal(resolveDailyCategory(plainWs, plainAgent, "本周交付梳理", false), "weekly_report");
  assert.equal(resolveDailyCategory(plainWs, plainAgent, "工作总结", false), "weekly_report");
  assert.equal(resolveDailyCategory(plainWs, plainAgent, "Weekly Report draft", false), "weekly_report");
  assert.equal(resolveDailyCategory(plainWs, plainAgent, "文档整理与 polish", false), "writing");
  assert.equal(resolveDailyCategory(plainWs, plainAgent, "帮我 translate 这段", false), "writing");
  assert.equal(resolveDailyCategory(plainWs, plainAgent, "随手问：推荐北京天气和食谱", false), "quick_ask");
  assert.equal(resolveDailyCategory(plainWs, plainAgent, "为什么天空是蓝色的", false), "quick_ask");
  assert.equal(
    resolveDailyCategory(
      makeWs("c-ws-meta", { metadata: { [DAILY_CATEGORY_META_KEY]: "writing" } }),
      makeAgent("c-ag-meta", "c-ws-meta", { metadata: { [DAILY_CATEGORY_META_KEY]: "WEEKLY_REPORT" } }),
      "普通标题",
      true,
    ),
    "weekly_report",
    "Agent 显式分类优先于 Workspace 与 Bot 特征",
  );
  assert.equal(resolveDailyCategory(plainWs, plainAgent, "普通标题", true), "bot");
});

test("7. P1-2 background 受管 Bot 工作区（plugin-data/paseo-multi-repo/bots 与 managedBotDirs）保留且不计入 hiddenWorkspaceCount", () => {
  const dynamicBotDir = "/Users/dev/custom-bots/alpha";
  const managedBotDirs = new Set([dynamicBotDir]);

  const wsLocalPluginBot = makeWs("ws-bg-local-bot", {
    kind: "directory",
    directory: "/Users/dev/.paseo/plugin-data/paseo-multi-repo/bots/bot-100",
    title: "本地周报Bot",
    background: true,
  });
  const wsLocalPluginBotEmpty = makeWs("ws-bg-local-bot-empty", {
    kind: "directory",
    directory: "/Users/dev/.paseo/plugin-data/paseo-multi-repo/bots/bot-empty",
    title: "空Bot",
    background: true,
  });
  const wsDynamicBot = makeWs("ws-bg-dynamic-bot", {
    kind: "directory",
    directory: `${dynamicBotDir}/workspace`,
    title: "动态目录Bot",
    background: true,
  });
  const wsSpoofedDisplayName = makeWs("ws-bg-spoof", {
    kind: "directory",
    directory: "/Users/dev/random-secret-repo",
    projectDisplayName: "Bots",
    background: true,
  });
  const wsNormalBg = makeWs("ws-bg-normal", {
    kind: "directory",
    directory: "/Users/dev/hidden-internal",
    background: true,
  });
  const wsBgWorktree = makeWs("ws-bg-wt", {
    kind: "worktree",
    directory: "/Users/dev/.paseo/plugin-data/paseo-multi-repo/bots/bot-wt",
    background: true,
  });
  const wsBgArchiving = makeWs("ws-bg-arch", {
    kind: "directory",
    directory: "/Users/dev/.paseo/plugin-data/paseo-multi-repo/bots/bot-arch",
    background: true,
    archivingAt: "2026-12-23T11:00:00.000Z",
  });
  const wsVisibleNormal = makeWs("ws-visible-empty", {
    kind: "directory",
    directory: "/Users/dev/empty-visible",
  });

  assert.equal(isManagedBotBackgroundWorkspace(wsLocalPluginBot, managedBotDirs), true);
  assert.equal(isManagedBotBackgroundWorkspace(wsDynamicBot, managedBotDirs), true);
  assert.equal(isManagedBotBackgroundWorkspace(wsSpoofedDisplayName, managedBotDirs), false);
  assert.equal(isManagedBotBackgroundWorkspace(wsNormalBg, managedBotDirs), false);
  assert.equal(isManagedBotBackgroundWorkspace(wsBgWorktree, managedBotDirs), false);
  assert.equal(isManagedBotBackgroundWorkspace(wsBgArchiving, managedBotDirs), false);

  const merged = mergeTaskFlowWorkspaces(
    [wsVisibleNormal],
    [
      wsLocalPluginBot,
      wsLocalPluginBotEmpty,
      wsDynamicBot,
      wsSpoofedDisplayName,
      wsNormalBg,
      wsBgWorktree,
      wsBgArchiving,
    ],
    managedBotDirs,
  );
  assert.deepEqual(
    merged.map((w) => w.id),
    ["ws-visible-empty", "ws-bg-local-bot", "ws-bg-local-bot-empty", "ws-bg-dynamic-bot"],
  );

  const model = buildTaskFlowModel({
    workspaces: merged,
    agentsByWorkspaceKey: new Map([
      [keyOf("ws-bg-local-bot"), [makeAgent("ag-lb", "ws-bg-local-bot", { title: "本周总结" })]],
      [keyOf("ws-bg-dynamic-bot"), [makeAgent("ag-db", "ws-bg-dynamic-bot", { title: "随手问" })]],
      [keyOf("ws-bg-spoof"), [makeAgent("ag-sp", "ws-bg-spoof", { title: "伪装Bot" })]],
    ]),
    multiRepoByWorkspaceKey: new Map(),
    managedBotDirs,
    nowMs: NOW_MS,
  });

  assert.deepEqual(
    model.dailyItems.map((item) => item.agentId).sort(),
    ["ag-db", "ag-lb"],
    "受管 background Bot 工作区必须进入 dailyItems，伪装/普通后台工作区必须排除",
  );
  assert.equal(
    model.hiddenWorkspaceCount,
    1,
    "仅可见纯空目录 ws-visible-empty 计入 hiddenWorkspaceCount，background Bot（含空 Bot）不得计入",
  );
});

test("8. P1-3 buildBotSessionCreateOptions 显式写入双轨元数据 + 视觉修复 B 标题单号去重", async (t) => {
  // 8a. 标题单号去重纯函数边界
  assert.equal(stripLeadingIssueIdentifier("CRM-101 · 订单重构", "CRM-101"), "订单重构");
  assert.equal(stripLeadingIssueIdentifier("CRM-101 订单重构", "CRM-101"), "订单重构");
  assert.equal(stripLeadingIssueIdentifier("[CRM-101] 订单重构", "CRM-101"), "订单重构");
  assert.equal(stripLeadingIssueIdentifier("【CRM-101】订单重构", "CRM-101"), "订单重构");
  assert.equal(stripLeadingIssueIdentifier("(CRM-101) - 订单重构", "CRM-101"), "订单重构");
  assert.equal(stripLeadingIssueIdentifier("crm-101: 订单重构", "CRM-101"), "订单重构");
  assert.equal(stripLeadingIssueIdentifier("CRM-1010 订单重构", "CRM-101"), "CRM-1010 订单重构");
  assert.equal(stripLeadingIssueIdentifier("CRM-101", "CRM-101"), "CRM-101");

  // 8b. buildTaskFlowModel 渲染右侧单号角标时去除重复前缀；进度百分比角标保留原标题
  const model = buildTaskFlowModel({
    workspaces: [
      makeWs("ws-dedup-1", {
        kind: "worktree",
        branch: "feat/crm-101",
        title: "CRM-101 · 客户标签重构",
      }),
      makeWs("ws-dedup-2", {
        kind: "worktree",
        branch: "feat/crm-102",
        title: "[CRM-102] 线索分配优化",
      }),
      makeWs("ws-progress", {
        kind: "worktree",
        branch: "feat/crm-103",
        title: "CRM-103 · 批量建仓中",
      }),
    ],
    agentsByWorkspaceKey: new Map([
      [keyOf("ws-dedup-1"), [makeAgent("ag-d1", "ws-dedup-1", { status: "idle" })]],
      [keyOf("ws-dedup-2"), [makeAgent("ag-d2", "ws-dedup-2", { status: "idle" })]],
      [keyOf("ws-progress"), [makeAgent("ag-d3", "ws-progress", { status: "running" })]],
    ]),
    multiRepoByWorkspaceKey: new Map([
      [keyOf("ws-dedup-1"), makeMeta({ externalIssueIdentifier: "CRM-101" })],
      [keyOf("ws-dedup-2"), makeMeta({ externalIssueIdentifier: "CRM-102" })],
      [
        keyOf("ws-progress"),
        makeMeta({
          externalIssueIdentifier: "CRM-103",
          batchProgress: {
            txnId: "tx-p",
            status: "running",
            total: 2,
            completed: 1,
            steps: [],
            updatedAt: "2026-12-23T11:30:00.000Z",
          },
        }),
      ],
    ]),
    nowMs: NOW_MS,
  });

  const discussing = model.rdGroups.find((g) => g.key === "discussing")!.items;
  const c101 = discussing.find((c) => c.workspaceId === "ws-dedup-1")!;
  const c102 = discussing.find((c) => c.workspaceId === "ws-dedup-2")!;
  assert.equal(c101.title, "客户标签重构");
  assert.equal(c101.rightTag, "CRM-101");
  assert.equal(c102.title, "线索分配优化");
  assert.equal(c102.rightTag, "CRM-102");
  // 去掉前缀后按单号搜索仍能命中
  assert.equal(filterTaskFlowModel(model, "CRM-101").totalTasks, 1);

  const working = model.rdGroups.find((g) => g.key === "ai_working")!.items;
  const c103 = working.find((c) => c.workspaceId === "ws-progress")!;
  assert.equal(c103.rightTag, "50%");
  assert.equal(c103.title, "CRM-103 · 批量建仓中");

  // 8c. buildBotSessionCreateOptions 显式携带 daily + bot/weekly_report/quick_ask 且无 title
  const moduleUrl = await import("node:module");
  const os = await import("node:os");
  const stubDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-v2-r2-stubs-"));
  const writeStub = async (name: string, body: string) => {
    await fs.writeFile(path.join(stubDir, name), body, "utf8");
  };
  await writeStub("react.mjs", `
    export const useState = (v) => [v === "" ? globalThis.__qaSearch ?? "" : typeof v === "function" ? v() : v, () => {}];
    export const useMemo = (fn) => fn();
    export const useCallback = (fn) => fn;
    export const useEffect = () => {};
    export const useRef = (v) => ({ current: v });
    export const createContext = () => ({ Provider: ({ children }) => children });
    export const useContext = () => null;
    export const Fragment = Symbol.for("react.fragment");
    export default { useState, useMemo, useCallback, useEffect, useRef, createContext, useContext, Fragment };
  `);
  await writeStub("jsx.mjs", `
    export const Fragment = Symbol.for("react.fragment");
    export const jsx = (type, props) => ({ type, props: props ?? {} });
    export const jsxs = jsx;
    export const jsxDEV = jsx;
  `);
  await writeStub("rn.mjs", `
    export const View = "View";
    export const Text = "Text";
    export const Pressable = "Pressable";
    export const ScrollView = "ScrollView";
    export const TextInput = "TextInput";
    export const Modal = "Modal";
    export const ActivityIndicator = "ActivityIndicator";
    export const Platform = { OS: "web", select: (m) => m.web ?? m.default };
    export const StyleSheet = { create: (s) => s, hairlineWidth: 1 };
    export const useWindowDimensions = () => ({ width: 390, height: 844 });
  `);
  await writeStub("ui.mjs", `
    export const Icon = "Icon";
    export const TextInput = "TextInput";
    export const Button = "Button";
    export const Modal = Object.assign("Modal", { Content: "Modal.Content" });
    export const useTheme = () => ({ colors: {} });
    export const useToast = () => ({ show: () => {} });
  `);
  await writeStub("plugin-client.mjs", `
    export const usePaseo = () => ({});
    export const useWorkspaces = () => [];
    export const useAgents = () => [];
    export const useProjects = () => [];
    export const useRpc = () => async () => ({});
    export const useSettings = () => ({ value: {}, ready: true });
    export const useHosts = () => [];
    export const getPaseoClient = () => ({});
  `);
  await writeStub("rq.mjs", `
    export const useQuery = () => ({ data: undefined, isLoading: false, refetch: async () => ({}) });
    export const useQueryClient = () => ({ invalidateQueries: async () => {} });
    export const useMutation = () => ({ mutateAsync: async () => ({}), isPending: false });
  `);
  const hooks = moduleUrl.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react") return { url: `file://${stubDir}/react.mjs`, shortCircuit: true };
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
        return { url: `file://${stubDir}/jsx.mjs`, shortCircuit: true };
      }
      if (specifier === "react-native") return { url: `file://${stubDir}/rn.mjs`, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client/ui") return { url: `file://${stubDir}/ui.mjs`, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client") return { url: `file://${stubDir}/plugin-client.mjs`, shortCircuit: true };
      if (specifier === "@tanstack/react-query") return { url: `file://${stubDir}/rq.mjs`, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  t.after(async () => {
    hooks.deregister();
    await fs.rm(stubDir, { recursive: true, force: true });
  });

  const { buildBotSessionCreateOptions } = await import("../client/sidebar/MultiRepoSidebar");
  assert.deepEqual(buildBotSessionCreateOptions("antigravity/gemini-4-neon"), {
    config: { provider: "antigravity/gemini-4-neon" },
    metadata: { [TASK_TRACK_META_KEY]: "daily", [DAILY_CATEGORY_META_KEY]: "bot" },
  });
  assert.deepEqual(buildBotSessionCreateOptions("antigravity/gemini-4-neon", "weekly_report"), {
    config: { provider: "antigravity/gemini-4-neon" },
    metadata: { [TASK_TRACK_META_KEY]: "daily", [DAILY_CATEGORY_META_KEY]: "weekly_report" },
  });
  assert.deepEqual(buildBotSessionCreateOptions("antigravity/gemini-4-neon", "quick_ask"), {
    config: { provider: "antigravity/gemini-4-neon" },
    metadata: { [TASK_TRACK_META_KEY]: "daily", [DAILY_CATEGORY_META_KEY]: "quick_ask" },
  });
  assert.deepEqual(buildBotSessionCreateOptions("antigravity/gemini-4-neon", "bot", "rd"), {
    config: { provider: "antigravity/gemini-4-neon" },
    metadata: { [TASK_TRACK_META_KEY]: "rd" },
  });
  assert.equal("title" in buildBotSessionCreateOptions("antigravity/gemini-4-neon", "weekly_report"), false);
});

test("9. R3 回归：移除 Bots displayName/source/botName 旁路且受管路径正则大小写不敏感对齐跨仓契约", () => {
  // 普通目录 + main 分支 + projectDisplayName="Bots"（及 source/botName 旁路）须按代码仓特征返回 rd
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("ws-bots-display-spoof", {
        kind: "directory",
        branch: "main",
        projectDisplayName: "Bots",
        directory: "/Users/dev/work/my-bots-repo",
      }),
    }),
    "rd",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("ws-bots-source-spoof", {
        kind: "directory",
        branch: "main",
        directory: "/Users/dev/work/normal-repo",
        source: "bots",
        botName: "伪装助手",
      }),
    }),
    "rd",
  );

  // 大小写变体受管路径须命中并返回 daily；无 plugin-data 前缀的歧义路径须拒绝
  assert.equal(isManagedBotPathHint("/Users/dev/.paseo/plugin-data/paseo-bots/shared/bots/x"), true);
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("ws-bots-lower-case", {
        kind: "directory",
        directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/bots/x",
      }),
    }),
    "daily",
  );
  assert.equal(isManagedBotPathHint("/Users/dev/work/paseo-multi-repo/bots/sample"), false);
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("ws-bots-ambiguous-path", {
        kind: "directory",
        branch: "main",
        directory: "/Users/dev/work/paseo-multi-repo/bots/sample",
      }),
    }),
    "rd",
  );
});

test("10. R3 回归：经 mergeTaskFlowWorkspaces + groupAgentsByWorkspace 保留受管 background Bot 会话", async () => {
  const emptyMeta = new Map<string, MultiRepoMeta>();
  const visibleWs: WorkspaceLike = {
    id: "ws-visible-rd",
    hostId: HOST,
    directory: "/Users/dev/work/app-repo",
    kind: "worktree",
    name: "app-repo",
    title: "业务主仓",
    branch: "feat/demo",
    indicator: "running",
    diffStat: null,
    createdAt: "2026-12-23T10:00:00.000Z",
  };
  const bgBotWs: WorkspaceLike = {
    id: "ws-bg-local-xxx",
    hostId: HOST,
    directory: "/Users/dev/.paseo/plugin-data/paseo-multi-repo/bots/bot-local-xxx",
    kind: "directory",
    name: "bot-local-xxx",
    title: "本地受管Bot",
    branch: null,
    indicator: "done",
    diffStat: null,
    background: true,
    createdAt: "2026-12-23T10:00:00.000Z",
  };
  const botAgent: AgentLike = {
    id: "ag-bot-local-xxx",
    hostId: HOST,
    workspaceId: bgBotWs.id,
    provider: "antigravity/gemini-4-neon",
    status: "idle",
    title: "后台 Bot 真实可见会话",
    cwd: bgBotWs.directory,
    background: false,
    createdAt: "2026-12-23T10:30:00.000Z",
    lastActivityAt: "2026-12-23T11:30:00.000Z",
  };

  // 原仓库树分组仅接收 visibleWs，不得包含 background Bot 工作区会话
  const repoTreeGrouped = groupAgentsByWorkspace([visibleWs], emptyMeta, [botAgent]);
  assert.equal((repoTreeGrouped.get(keyOf(bgBotWs.id)) ?? []).length, 0);

  // 任务流合并受管 background Bot 工作区后单独分组，确保可见 Agent 真实进入 dailyItems
  const merged = mergeTaskFlowWorkspaces([visibleWs], [bgBotWs]);
  const taskFlowGrouped = groupAgentsByWorkspace(merged, emptyMeta, [botAgent]);
  assert.equal((taskFlowGrouped.get(keyOf(bgBotWs.id)) ?? []).length, 1);

  const model = buildTaskFlowModel({
    workspaces: merged,
    agentsByWorkspaceKey: taskFlowGrouped,
    multiRepoByWorkspaceKey: emptyMeta,
    nowMs: NOW_MS,
  });
  const dailyItem = model.dailyItems.find((item) => item.agentId === botAgent.id);
  assert.ok(dailyItem, "受管 background Bot 的可见 Agent 必须出现在 dailyItems");
  assert.equal(dailyItem.workspaceId, bgBotWs.id);
  assert.equal(dailyItem.dailyCategory, "bot");

  // 确认组件接线已为 buildTaskFlowModel 单独计算 taskFlowGroupedAgents，且未改动仓库树 groupedAgents
  const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const sidebarSrc = await fs.readFile(
    path.join(pluginRoot, "client", "sidebar", "MultiRepoSidebar.tsx"),
    "utf8",
  );
  assert.match(
    sidebarSrc,
    /const\s+taskFlowGroupedAgents\s*=\s*groupAgentsByWorkspace\(\s*mergedTaskFlowWorkspaces,\s*multiRepoMap,\s*taskFlowAgents,\s*\)/,
  );
  assert.match(sidebarSrc, /const\s+taskFlowAgents\s*=\s*agents\.map\(/);
  assert.match(sidebarSrc, /agentsByWorkspaceKey:\s*taskFlowGroupedAgents/);
});

test("11. Bot defaultTrack 优先级边界 + 真名注入与路径脱敏 + 研发轨 Bot 零重复", () => {
  // (a) Bot defaultTrack="rd" 仅作之后新会话默认，不覆盖旧 workspace.metadata["paseo.taskTrack"]="daily"
  const legacyDispatcherWs = makeWs("wks_dd63c8cd9e102e68", {
    kind: "directory",
    directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-dispatcher01",
    name: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-dispatcher01",
    title: null,
    background: true,
    botName: "总控调度台",
    botDefaultTrack: "rd",
    metadata: { [TASK_TRACK_META_KEY]: "daily" },
  });
  assert.equal(
    classifySidebarTaskTrack({ workspace: legacyDispatcherWs }),
    "daily",
    "显式 workspace.metadata['paseo.taskTrack']='daily' 必须优先于 Bot defaultTrack='rd'",
  );

  // (b) Agent 显式 paseo.taskTrack="daily" 反覆盖 Bot defaultTrack="rd" 与 workspace.metadata="rd"
  assert.equal(
    classifySidebarTaskTrack({
      workspace: { ...legacyDispatcherWs, metadata: { [TASK_TRACK_META_KEY]: "rd" } },
      agents: [
        makeAgent("ag-override-daily", legacyDispatcherWs.id, {
          metadata: { [TASK_TRACK_META_KEY]: "daily" },
        }),
      ],
    }),
    "daily",
    "单个会话显式 paseo.taskTrack=daily 必须优先于 Bot defaultTrack=rd 与 workspace metadata",
  );

  // (c) 未显式配置 defaultTrack 或保留默认 "daily" 的 Bot 不得破坏既有 workspace.metadata["paseo.taskTrack"]="rd"
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("ws-bot-unconfigured", {
        kind: "directory",
        directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-ass",
        metadata: { [TASK_TRACK_META_KEY]: "rd" },
      }),
    }),
    "rd",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("ws-bot-default-daily", {
        kind: "directory",
        directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-ass",
        botDefaultTrack: "daily",
        metadata: { [TASK_TRACK_META_KEY]: "rd" },
      }),
    }),
    "rd",
  );

  // (d) buildTaskFlowModel：旧历史无 per-agent track 的会话维持 daily；带 rd metadata 的新会话独立进 rdGroups（无标题回退真实 Bot 名且零路径泄露）
  const dailyBotWs = makeWs("ws-bot-ass", {
    kind: "directory",
    directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-ass",
    name: "bot-ass",
    title: null,
    background: true,
    botName: "ass",
  });
  const pathSpoofBotWs = makeWs("ws-bot-path-spoof", {
    kind: "directory",
    directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-spoof",
    name: "bot-spoof",
    title: "/Users/dev/private/dir",
    background: true,
    botName: "/Users/dev/private/bot",
  });

  const model = buildTaskFlowModel({
    workspaces: [legacyDispatcherWs, dailyBotWs, pathSpoofBotWs],
    agentsByWorkspaceKey: new Map([
      [
        keyOf(legacyDispatcherWs.id),
        [
          makeAgent("ag-disp-legacy", legacyDispatcherWs.id, { title: "历史日常会话", status: "idle" }),
          makeAgent("ag-disp-rd-unnamed", legacyDispatcherWs.id, {
            title: null,
            status: "running",
            metadata: { [TASK_TRACK_META_KEY]: "rd" },
          }),
        ],
      ],
      [
        keyOf(dailyBotWs.id),
        [makeAgent("ag-ass-1", dailyBotWs.id, { title: "帮查一下值班表", status: "idle" })],
      ],
      [
        keyOf(pathSpoofBotWs.id),
        [makeAgent("ag-spoof-1", pathSpoofBotWs.id, { title: "/Users/dev/secret/file.ts", status: "idle" })],
      ],
    ]),
    multiRepoByWorkspaceKey: new Map(),
    nowMs: NOW_MS,
  });

  // 历史日常会话留在 dailyItems，新 rd 会话仅进 rdGroups 不在 dailyItems 重复，无标题回退真实 Bot 名
  assert.equal(model.dailyItems.some((item) => item.agentId === "ag-disp-legacy"), true);
  assert.equal(model.dailyItems.some((item) => item.agentId === "ag-disp-rd-unnamed"), false);
  const aiWorking = model.rdGroups.find((g) => g.key === "ai_working")!.items;
  const dispCard = aiWorking.find((c) => c.targetAgentId === "ag-disp-rd-unnamed");
  assert.ok(dispCard, "带 rd metadata 的新会话必须独立进入研发任务流");
  assert.equal(dispCard.key, `${keyOf(legacyDispatcherWs.id)}:ag-disp-rd-unnamed`);
  assert.equal(dispCard.targetAction, "open_agent");
  assert.equal(dispCard.title, "总控调度台");

  // daily Bot 副标签稳定展示真实 Bot 名（ass）
  const assItem = model.dailyItems.find((item) => item.agentId === "ag-ass-1");
  assert.ok(assItem);
  assert.equal(assItem.botName, "ass");

  // 路径脱敏：绝不泄露本地路径
  const spoofItem = model.dailyItems.find((item) => item.agentId === "ag-spoof-1");
  assert.ok(spoofItem);
  assert.equal(spoofItem.botName, undefined);
  assert.equal(JSON.stringify(model).includes("/Users/"), false);
});

test("12. externalBadges + watch_state 兜底绑定、单号优先级与去重及误识别负例", () => {
  const wsFromBadge = makeWs("ws-ext-badge", {
    kind: "directory",
    directory: "/Users/dev/plain-folder",
    title: "BAOX-8821 · 订单中心重构",
    externalBadges: [{ pluginId: "issue-hub", label: "baox-8821 · 开发中", tone: "info" }],
  });
  const wsFromWatchWs = makeWs("ws-watch-id", {
    kind: "directory",
    directory: "/Users/dev/plain-watch",
    title: "理赔审核提速",
  });
  const wsFromWatchAgent = makeWs("ws-watch-ag", {
    kind: "directory",
    directory: "/Users/dev/plain-watch-ag",
    title: "CRM-302 列表导出",
  });
  const wsFromBranch = makeWs("ws-branch-only", {
    kind: "worktree",
    branch: "feat/baox-4321-sidebar",
    title: "侧栏单号兜底",
  });
  const wsExplicitExternalPrefix = makeWs("ws-ext-prefix", {
    kind: "directory",
    directory: "/Users/dev/plain-prefix",
    title: "[Issue] BAOX-6600 核保链路排查",
  });
  const wsPriorityCheck = makeWs("ws-priority", {
    kind: "worktree",
    branch: "feat/crm-555-low",
    title: "优先级核验",
    externalBadges: [{ pluginId: "issue-hub", label: "CRM-444 · 徽标", tone: "info" }],
    metadata: { "external.issueIdentifier": "CRM-222" },
  });
  // 负例：非单号 externalBadge、普通快捷对话含 ABC-123、rd 工作区通用名称 ws-100/feat/p1-2
  const wsBadBadge = makeWs("ws-bad-badge", {
    kind: "directory",
    directory: "/Users/dev/plain-bad-badge",
    title: "普通日常讨论",
    externalBadges: [
      { pluginId: "issue-hub", label: "工单同步中", tone: "neutral" },
      { pluginId: "other-plugin", label: "WS-9999", tone: "info" },
    ],
  });
  const wsDailyWithCode = makeWs("ws-daily-code", {
    kind: "directory",
    directory: "/Users/dev/.paseo-chat",
    title: "自由对话",
  });
  const wsRdGenericName = makeWs("ws-100", {
    kind: "worktree",
    name: "ws-100",
    branch: "feat/p1-2-fix",
    title: "重构脚手架",
  });

  const externalWatchBindings = {
    byWorkspaceId: {
      "ws-watch-id": "baox-9001",
      "ws-priority": "CRM-500",
    },
    byAgentId: {
      "ag-watch-1": "crm-302",
    },
    hostId: HOST,
  };

  // 跨 Host watch_state 不得误匹配
  assert.equal(
    classifySidebarTaskTrack({
      workspace: { ...wsFromWatchWs, hostId: "other-host" },
      externalWatchBindings,
    }),
    "daily",
  );

  const model = buildTaskFlowModel({
    workspaces: [
      wsFromBadge,
      wsFromWatchWs,
      wsFromWatchAgent,
      wsFromBranch,
      wsExplicitExternalPrefix,
      wsPriorityCheck,
      wsBadBadge,
      wsDailyWithCode,
      wsRdGenericName,
    ],
    agentsByWorkspaceKey: new Map([
      [keyOf(wsFromBadge.id), [makeAgent("ag-b1", wsFromBadge.id)]],
      [keyOf(wsFromWatchWs.id), [makeAgent("ag-w1", wsFromWatchWs.id)]],
      [keyOf(wsFromWatchAgent.id), [makeAgent("ag-watch-1", wsFromWatchAgent.id)]],
      [keyOf(wsFromBranch.id), [makeAgent("ag-br1", wsFromBranch.id)]],
      [keyOf(wsExplicitExternalPrefix.id), [makeAgent("ag-mp1", wsExplicitExternalPrefix.id)]],
      [keyOf(wsPriorityCheck.id), [makeAgent("ag-pr1", wsPriorityCheck.id)]],
      [keyOf(wsBadBadge.id), [makeAgent("ag-bb1", wsBadBadge.id, { title: "帮润色一段文案" })]],
      [keyOf(wsDailyWithCode.id), [makeAgent("ag-dc1", wsDailyWithCode.id, { title: "ABC-123 怎么写周报" })]],
      [keyOf(wsRdGenericName.id), [makeAgent("ag-gn1", wsRdGenericName.id)]],
    ]),
    multiRepoByWorkspaceKey: new Map([
      [keyOf(wsPriorityCheck.id), makeMeta({ externalIssueIdentifier: "CRM-111" })],
    ]),
    externalWatchBindings,
    nowMs: NOW_MS,
  });

  const allRdCards = model.rdGroups.flatMap((g) => [...g.items, ...g.cooledItems]);
  const cardByWs = new Map(allRdCards.map((c) => [c.workspaceId, c]));

  // externalBadges 识别并去重标题
  assert.equal(cardByWs.get("ws-ext-badge")?.issueIdentifier, "BAOX-8821");
  assert.equal(cardByWs.get("ws-ext-badge")?.rightTag, "BAOX-8821");
  assert.equal(cardByWs.get("ws-ext-badge")?.title, "订单中心重构");

  // watch_state workspaceId & agentId 均归 rd 并补齐大写单号
  assert.equal(cardByWs.get("ws-watch-id")?.issueIdentifier, "BAOX-9001");
  assert.equal(cardByWs.get("ws-watch-ag")?.issueIdentifier, "CRM-302");
  assert.equal(cardByWs.get("ws-watch-ag")?.title, "列表导出");

  // branch 高置信与显式外部前缀识别
  assert.equal(cardByWs.get("ws-branch-only")?.issueIdentifier, "BAOX-4321");
  assert.equal(cardByWs.get("ws-ext-prefix")?.issueIdentifier, "BAOX-6600");
  assert.equal(cardByWs.get("ws-ext-prefix")?.title, "核保链路排查");

  // 优先级：multiRepoMeta > metadata > externalBadges > watch_state > branch
  assert.equal(cardByWs.get("ws-priority")?.issueIdentifier, "CRM-111");

  // 负例：非单号 badge 与普通快捷对话中的 ABC-123 必须留在 daily，不得误判 rd
  assert.equal(cardByWs.has("ws-bad-badge"), false);
  assert.equal(cardByWs.has("ws-daily-code"), false);
  assert.equal(model.dailyItems.some((item) => item.agentId === "ag-dc1"), true);
  assert.equal(model.dailyItems.some((item) => item.agentId === "ag-bb1"), true);

  // 负例：ws-100 / feat/p1-2 不得误提取伪单号
  assert.equal(cardByWs.get("ws-100")?.issueIdentifier, undefined);
});
test("14. failedReason 精确区分规划会话失败、Lead 会话失败与后台建仓失败（含 creating 归组）", () => {
  const makeMeta = (overrides: Partial<MultiRepoMeta>): MultiRepoMeta => ({
    version: 1,
    kind: "multi-repo",
    slug: "fail-reason-test",
    rootDir: "/tmp/fail-reason-test",
    repos: [],
    reviewedHashes: {},
    serviceAuditLog: [],
    planningOrigin: "ai-session",
    ...overrides,
  });

  const wsPlanFailed = makeWs("ws-plan-fail", { title: "规划失败但阶段也是 failed" });
  const wsLeadFailed = makeWs("ws-lead-fail", { title: "Lead 失败" });
  const wsBatchFailed = makeWs("ws-batch-fail", { title: "建仓明确失败" });
  const wsPhaseOnlyFailed = makeWs("ws-phase-fail", { title: "仅阶段 failed" });
  const wsCreating = makeWs("ws-creating", { title: "创建中规划会话" });

  const model = buildTaskFlowModel({
    workspaces: [wsPlanFailed, wsLeadFailed, wsBatchFailed, wsPhaseOnlyFailed, wsCreating],
    agentsByWorkspaceKey: new Map(),
    multiRepoByWorkspaceKey: new Map([
      [
        keyOf(wsPlanFailed.id),
        makeMeta({
          planningPhase: "failed",
          planningSession: { status: "failed", error: "no provider" },
        }),
      ],
      [
        keyOf(wsLeadFailed.id),
        makeMeta({
          planningPhase: "failed",
          devLeadSession: { status: "failed", error: "lead failed" },
        }),
      ],
      [
        keyOf(wsBatchFailed.id),
        makeMeta({
          planningPhase: "failed",
          planningSession: { status: "failed", error: "secondary" },
          batchProgress: {
            txnId: "tx-fail-1",
            status: "failed",
            total: 2,
            completed: 0,
            steps: [],
            error: "git clone failed",
            updatedAt: "2026-12-23T11:00:00.000Z",
          },
        }),
      ],
      [
        keyOf(wsPhaseOnlyFailed.id),
        makeMeta({
          planningPhase: "failed",
        }),
      ],
      [
        keyOf(wsCreating.id),
        makeMeta({
          planningPhase: "planning",
          planningSession: { status: "creating", createdAt: "2026-12-23T11:00:00.000Z" },
        }),
      ],
    ]),
    nowMs: NOW_MS,
  });

  const needsMe = model.rdGroups.find((g) => g.key === "needs_me")!.items;
  assert.equal(
    needsMe.find((c) => c.workspaceId === wsPlanFailed.id)?.statusText,
    "规划会话启动失败 · 待重试",
  );
  assert.equal(
    needsMe.find((c) => c.workspaceId === wsLeadFailed.id)?.statusText,
    "Lead 会话启动失败 · 待重试",
  );
  assert.equal(
    needsMe.find((c) => c.workspaceId === wsBatchFailed.id)?.statusText,
    "后台建仓失败 · 待重试",
  );
  assert.equal(
    needsMe.find((c) => c.workspaceId === wsPhaseOnlyFailed.id)?.statusText,
    "后台建仓失败 · 待重试",
  );

  const aiWorking = model.rdGroups.find((g) => g.key === "ai_working")!.items;
  assert.equal(
    aiWorking.find((c) => c.workspaceId === wsCreating.id)?.statusText,
    "正在启动 AI 规划会话",
  );
});

test("15. 隐藏已完成与已归档子会话（保留活跃/告警子会话与主会话）且日常项仅在搜索时出现", async () => {
  const leadAgent = makeAgent("ag-lead", "ws-baox", {
    status: "running",
    title: "主控 Lead（ai-plan-pud3x）",
  });
  const secondMain = makeAgent("ag-main-2", "ws-baox", {
    status: "running",
    title: "paseo中的pi和opencode配置",
  });
  const subClosedFinished = makeAgent("ag-sub-closed", "ws-baox", {
    status: "closed",
    title: "BAOX-1634 P1 修复复审",
    requiresAttention: true,
    attentionReason: "finished",
    labels: { "paseo.parent-agent-id": "ag-lead" },
  });
  const subIdleFinished = makeAgent("ag-sub-idle-fin", "ws-baox", {
    status: "idle",
    title: "BAOX-1634 双仓只读 CR",
    attentionReason: "finished",
    parentAgentId: "ag-lead",
  });
  const subArchived = makeAgent("ag-sub-archived", "ws-baox", {
    status: "idle",
    title: "已归档子会话",
    parentAgent: { id: "ag-lead" },
    archivedAt: "2026-12-23T11:20:00.000Z",
  });
  const subRunning = makeAgent("ag-sub-running", "ws-baox", {
    status: "running",
    title: "正在执行中的子会话",
    parentAgentId: "ag-lead",
  });
  const subPermission = makeAgent("ag-sub-perm", "ws-baox", {
    status: "idle",
    title: "等待审批的子会话",
    requiresAttention: true,
    attentionReason: "permission",
    labels: { "paseo.parent-agent-id": "ag-lead" },
  });
  const mainFinished = makeAgent("ag-main-done", "ws-done", {
    status: "idle",
    title: "已交付主会话",
    requiresAttention: true,
    attentionReason: "finished",
  });
  const dailyMain = makeAgent("ag-bot-main", "ws-bot", {
    status: "idle",
    title: "Bot 正常对话",
  });
  const dailyFinishedSub = makeAgent("ag-bot-sub-done", "ws-bot", {
    status: "closed",
    title: "Bot 已完成子会话",
    attentionReason: "finished",
    labels: { "paseo.parent-agent-id": "ag-bot-main" },
  });

  // 单函数断言
  assert.equal(isTaskFlowSubagent(leadAgent), false);
  assert.equal(isTaskFlowSubagent(subClosedFinished), true);
  assert.equal(isTaskFlowSubagent(subIdleFinished), true);
  assert.equal(isTaskFlowSubagent(subArchived), true);
  assert.equal(isArchivedTaskFlowAgent(subArchived), true);
  assert.equal(shouldShowAgentInTaskFlow(leadAgent), true);
  assert.equal(shouldShowAgentInTaskFlow(mainFinished), true);
  assert.equal(shouldShowAgentInTaskFlow(subClosedFinished), false);
  assert.equal(shouldShowAgentInTaskFlow(subIdleFinished), false);
  assert.equal(shouldShowAgentInTaskFlow(subArchived), false);
  assert.equal(shouldShowAgentInTaskFlow(subRunning), true);
  assert.equal(shouldShowAgentInTaskFlow(subPermission), true);

  // buildTaskFlowModel 端到端校验
  const model = buildTaskFlowModel({
    workspaces: [
      makeWs("ws-baox", { kind: "worktree", branch: "feat/baox-1634", title: "BAOX-1634" }),
      makeWs("ws-done", { kind: "worktree", branch: "feat/done-main", title: "已交付任务" }),
      makeWs("ws-bot", {
        kind: "directory",
        directory: "/Users/dev/.paseo/plugin-data/paseo-multi-repo/bots/bot-1",
        title: "日常 Bot",
      }),
    ],
    agentsByWorkspaceKey: new Map([
      [
        keyOf("ws-baox"),
        [
          leadAgent,
          secondMain,
          subClosedFinished,
          subIdleFinished,
          subArchived,
          subRunning,
          subPermission,
        ],
      ],
      [keyOf("ws-done"), [mainFinished]],
      [keyOf("ws-bot"), [dailyMain, dailyFinishedSub]],
    ]),
    multiRepoByWorkspaceKey: new Map([
      [keyOf("ws-baox"), makeMeta({ externalIssueIdentifier: "BAOX-1634" })],
    ]),
    nowMs: NOW_MS,
  });

  // ws-baox 因含待审批子会话入 needs_me，仅展示 2 主会话 + 运行中子会话 + 待审批子会话（4 个），隐藏 3 个已完成/已归档子会话
  const baoxCard = model.rdGroups
    .flatMap((g) => g.items)
    .find((c) => c.workspaceId === "ws-baox");
  assert.ok(baoxCard);
  assert.deepEqual(
    baoxCard.sessions.map((s) => s.agentId).sort(),
    ["ag-lead", "ag-main-2", "ag-sub-perm", "ag-sub-running"],
  );

  // 已完成顶层主会话正常保留并归入「已交付」
  const doneCard = model.rdGroups
    .find((g) => g.key === "delivered")
    ?.items.find((c) => c.workspaceId === "ws-done");
  assert.ok(doneCard, "顶层已完成主会话不得被误过滤");
  assert.equal(doneCard.sessions.length, 1);

  // 日常 Bots 区同样不展示已完成子会话
  assert.deepEqual(
    model.dailyItems.map((d) => d.agentId),
    ["ag-bot-main"],
  );

  // 验证 TaskFlowSidebar 日常仅搜索展示 与单会话研发卡高亮/单号角标接线
  const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const tfsSrc = await fs.readFile(
    path.join(pluginRoot, "client", "sidebar", "TaskFlowSidebar.tsx"),
    "utf8",
  );
  assert.match(tfsSrc, /hasSearchQuery && visibleDailyItems.length/);
  assert.match(tfsSrc, /const hasMultiSessions = card\.sessions\.length >= 2;/);
  assert.match(tfsSrc, /isTaskFlowCardSelected\(card,\s*activeWorkspaceKey,\s*activeAgentKey\)/);
  assert.match(tfsSrc, /testID=\{`task-flow-daily-issue-\$\{item\.agentId\}`\}/);
});

test("16. Bot/自由对话按单会话分轨、独立研发卡、单号不串用、ABC-123/裸 BAOX 负例与普通研发工作区不拆卡", () => {
  const botWs = makeWs("ws-bot-mix", {
    kind: "directory",
    directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-mix",
    title: null,
    background: true,
    botName: "保险研发助手",
    botDefaultTrack: "rd",
    indicator: "failed",
    metadata: { [TASK_TRACK_META_KEY]: "daily" },
  });
  const wsBoundBot = makeWs("ws-bot-shared-ext", {
    kind: "directory",
    directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-shared",
    background: true,
    botName: "值班助手",
    externalBadges: [{ pluginId: "issue-hub", label: "BAOX-5555 · 联调中", tone: "info" }],
  });
  const chatWs = makeWs("ws-chat-mix", {
    kind: "directory",
    directory: "/Users/dev/.paseo-chat",
    title: "自由对话",
  });
  const wsRdLegacyBot = makeWs("ws-bot-ws-rd-legacy", {
    kind: "directory",
    directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-ws-rd",
    background: true,
    botName: "旧研发配置助手",
    botDefaultTrack: "rd",
    metadata: { [TASK_TRACK_META_KEY]: "rd" },
  });
  const normalRdWs = makeWs("ws-normal-rd", {
    kind: "worktree",
    branch: "feat/keep-single-card",
    title: "普通研发多会话工作区",
  });

  const externalWatchBindings = {
    byWorkspaceId: {},
    byAgentId: {
      "ag-bot-watch": "baox-1001",
      "ag-shared-watch": "baox-9999",
    },
    hostId: HOST,
  };

  const model = buildTaskFlowModel({
    workspaces: [botWs, wsBoundBot, chatWs, wsRdLegacyBot, normalRdWs],
    agentsByWorkspaceKey: new Map([
      [
        keyOf(botWs.id),
        [
          makeAgent("ag-bot-daily", botWs.id, { status: "idle", title: "周报怎么写" }),
          makeAgent("ag-bot-watch", botWs.id, {
            status: "running",
            title: "BAOX-1001 · 理赔链路排查",
            lastActivityAt: "2026-12-23T11:50:00.000Z",
          }),
          makeAgent("ag-bot-prefix", botWs.id, {
            status: "idle",
            title: "[Issue] BAOX-2002 核保字段对齐",
            lastActivityAt: "2026-12-23T11:40:00.000Z",
          }),
          makeAgent("ag-bot-rd-abc", botWs.id, {
            status: "idle",
            title: "ABC-123 显式研发不误抽单号",
            metadata: { [TASK_TRACK_META_KEY]: "rd" },
          }),
        ],
      ],
      [
        keyOf(wsBoundBot.id),
        [
          makeAgent("ag-shared-daily", wsBoundBot.id, {
            status: "idle",
            title: "BAOX-5555 · 同步上线窗口",
          }),
          makeAgent("ag-shared-watch", wsBoundBot.id, {
            status: "idle",
            title: "BAOX-9999 · 兄弟私有绑定",
          }),
          makeAgent("ag-shared-rd-explicit", wsBoundBot.id, {
            status: "idle",
            title: "ABC-123 显式研发继承工作区单号",
            metadata: { [TASK_TRACK_META_KEY]: "rd" },
          }),
        ],
      ],
      [
        keyOf(chatWs.id),
        [
          makeAgent("ag-chat-abc", chatWs.id, { status: "idle", title: "ABC-123 怎么写周报" }),
          makeAgent("ag-chat-bare-baox", chatWs.id, { status: "idle", title: "BAOX-7788 普通聊一聊" }),
          makeAgent("ag-chat-daily-override", chatWs.id, {
            status: "idle",
            title: "[Issue] BAOX-3003 显式日常优先",
            metadata: { [TASK_TRACK_META_KEY]: "daily" },
          }),
        ],
      ],
      [
        keyOf(wsRdLegacyBot.id),
        [
          makeAgent("ag-legacy-unmarked", wsRdLegacyBot.id, {
            status: "idle",
            title: "无标记旧历史会话",
          }),
          makeAgent("ag-legacy-new-rd", wsRdLegacyBot.id, {
            status: "idle",
            title: "新创建研发会话",
            metadata: { [TASK_TRACK_META_KEY]: "rd" },
          }),
        ],
      ],
      [
        keyOf(normalRdWs.id),
        [
          makeAgent("ag-rd-1", normalRdWs.id, { status: "running", title: "主会话" }),
          makeAgent("ag-rd-2", normalRdWs.id, { status: "idle", title: "辅助会话" }),
        ],
      ],
    ]),
    multiRepoByWorkspaceKey: new Map(),
    externalWatchBindings,
    nowMs: NOW_MS,
  });

  // 1) 混合三会话：daily 留日常且无兄弟单号，watch 与显式外部前缀各自独立成卡、直达各自 agent、状态不被聚合 indicator=failed 污染
  const dailyById = new Map(model.dailyItems.map((i) => [i.agentId, i]));
  assert.equal(dailyById.get("ag-bot-daily")?.issueIdentifier, undefined);
  assert.equal(dailyById.has("ag-bot-watch"), false);
  assert.equal(dailyById.has("ag-bot-prefix"), false);

  const allRdCards = model.rdGroups.flatMap((g) => [...g.items, ...g.cooledItems]);
  const watchCard = allRdCards.find((c) => c.targetAgentId === "ag-bot-watch");
  const prefixCard = allRdCards.find((c) => c.targetAgentId === "ag-bot-prefix");
  assert.ok(watchCard && prefixCard);
  assert.equal(watchCard.key, `${keyOf(botWs.id)}:ag-bot-watch`);
  assert.equal(watchCard.group, "ai_working");
  assert.equal(watchCard.issueIdentifier, "BAOX-1001");
  assert.equal(watchCard.rightTag, "BAOX-1001");
  assert.equal(watchCard.title, "理赔链路排查");
  assert.equal(watchCard.targetAction, "open_agent");
  assert.equal(watchCard.sessions.length, 1);

  assert.equal(prefixCard.key, `${keyOf(botWs.id)}:ag-bot-prefix`);
  assert.equal(prefixCard.group, "discussing");
  assert.equal(prefixCard.issueIdentifier, "BAOX-2002");
  assert.equal(prefixCard.rightTag, "BAOX-2002");
  assert.equal(prefixCard.title, "核保字段对齐");
  assert.equal(prefixCard.targetAction, "open_agent");
  assert.equal(prefixCard.sessions.length, 1);

  // 1b) 无单号显式 rd 会话不误抽 ABC-123，也不借用兄弟会话私有单号
  const rdAbcCard = allRdCards.find((c) => c.targetAgentId === "ag-bot-rd-abc");
  assert.ok(rdAbcCard);
  assert.equal(rdAbcCard.issueIdentifier, undefined);
  assert.equal(rdAbcCard.title, "ABC-123 显式研发不误抽单号");

  // 2) 日常会话显示工作区可信外部单号并去重标题（不含兄弟私有绑定）；兄弟研发会话显示自身私有单号；显式 rd 无自有绑定时继承工作区单号且不误抽 ABC-123
  assert.equal(dailyById.get("ag-shared-daily")?.issueIdentifier, "BAOX-5555");
  assert.equal(dailyById.get("ag-shared-daily")?.title, "同步上线窗口");
  assert.equal(filterTaskFlowModel(model, "baox-5555").totalDailyItems, 1);
  const sharedWatchCard = allRdCards.find((c) => c.targetAgentId === "ag-shared-watch");
  assert.ok(sharedWatchCard);
  assert.equal(sharedWatchCard.issueIdentifier, "BAOX-9999");
  assert.equal(sharedWatchCard.title, "兄弟私有绑定");
  const sharedRdCard = allRdCards.find((c) => c.targetAgentId === "ag-shared-rd-explicit");
  assert.ok(sharedRdCard);
  assert.equal(sharedRdCard.issueIdentifier, "BAOX-5555");

  // 3) 自由对话负例：ABC-123 与裸 BAOX-7788 留在 daily 且无单号；显式 daily 优先于显式外部前缀且可识别/去重/搜单号
  assert.equal(dailyById.get("ag-chat-abc")?.issueIdentifier, undefined);
  assert.equal(dailyById.get("ag-chat-bare-baox")?.issueIdentifier, undefined);
  assert.equal(dailyById.get("ag-chat-daily-override")?.issueIdentifier, "BAOX-3003");
  assert.equal(dailyById.get("ag-chat-daily-override")?.title, "显式日常优先");
  assert.equal(filterTaskFlowModel(model, "baox-3003").totalDailyItems, 1);
  assert.equal(filterTaskFlowModel(model, "baox-1001").totalTasks, 1);
  assert.equal(filterTaskFlowModel(model, "baox-1001").totalDailyItems, 0);

  // 3b) 工作区 metadata["paseo.taskTrack"]="rd" 不得迁移无标记旧历史会话，仅带 agent rd metadata 的新会话进研发
  assert.equal(dailyById.has("ag-legacy-unmarked"), true);
  assert.equal(allRdCards.some((c) => c.targetAgentId === "ag-legacy-unmarked"), false);
  assert.equal(dailyById.has("ag-legacy-new-rd"), false);
  assert.equal(allRdCards.some((c) => c.targetAgentId === "ag-legacy-new-rd"), true);

  // 4) 普通研发工作区行为完全不变：不拆卡，保留单卡 key=wsKey 与多会话列表
  const normalRdCards = allRdCards.filter((c) => c.workspaceId === normalRdWs.id);
  assert.equal(normalRdCards.length, 1);
  assert.equal(normalRdCards[0]?.key, keyOf(normalRdWs.id));
  assert.equal(normalRdCards[0]?.sessions.length, 2);
});

test("17. CR 修复回归：per-session 选中态、严格单号安全校验与日常角标时间共存渲染", async (t) => {
  // P1-1: isTaskFlowCardSelected 纯函数覆盖 host:w1:a1 vs host:a1 与普通工作区卡
  const perSessionCard = {
    key: `${keyOf("w1")}:a1`,
    hostId: HOST,
    workspaceId: "w1",
    targetAction: "open_agent" as const,
    targetAgentId: "a1",
  };
  assert.equal(isPerSessionTaskFlowCard(perSessionCard), true);
  assert.equal(isTaskFlowCardSelected(perSessionCard, keyOf("w1"), keyOf("a1")), true);
  assert.equal(isTaskFlowCardSelected(perSessionCard, keyOf("w1"), `${keyOf("w1")}:a1`), false);
  assert.equal(isTaskFlowCardSelected(perSessionCard, `${keyOf("w1")}:a1`, null), false);
  assert.equal(isTaskFlowCardSelected(perSessionCard, keyOf("w1"), "other-host:a1"), false);
  assert.equal(isTaskFlowCardSelected(perSessionCard, keyOf("w1"), keyOf("a2")), false);

  const encodedHostCard = {
    key: `${encodeURIComponent("host/a:1")}:w1:a1`,
    hostId: "host/a:1",
    workspaceId: "w1",
    targetAction: "open_agent" as const,
    targetAgentId: "a1",
  };
  assert.equal(
    isTaskFlowCardSelected(encodedHostCard, null, `${encodeURIComponent("host/a:1")}:a1`),
    true,
  );
  assert.equal(isTaskFlowCardSelected(encodedHostCard, null, "host/a:1:a1"), false);

  const normalWsCard = {
    key: keyOf("w1"),
    hostId: HOST,
    workspaceId: "w1",
    targetAction: "open_agent" as const,
    targetAgentId: "a1",
  };
  assert.equal(isPerSessionTaskFlowCard(normalWsCard), false);
  assert.equal(isTaskFlowCardSelected(normalWsCard, keyOf("w1"), keyOf("a2")), true);
  assert.equal(isTaskFlowCardSelected(normalWsCard, keyOf("w2"), keyOf("a1")), false);

  // P1-2: normalizeSafeIssueIdentifier 正负例与 buildTaskFlowModel 端到端防旁路
  assert.equal(normalizeSafeIssueIdentifier("baox-123"), "BAOX-123");
  assert.equal(normalizeSafeIssueIdentifier("  crm-7  "), "CRM-7");
  assert.equal(normalizeSafeIssueIdentifier("AB-1"), "AB-1");
  assert.equal(
    normalizeSafeIssueIdentifier("A123456789012345-12345678"),
    "A123456789012345-12345678",
  );
  for (const invalid of [
    "SECRET/PRIVATE-999999999999999999",
    "/Users/dev/secret/BAOX-123",
    "BAOX-123456789",
    "BAOX-123 · 备注",
    "任意文本",
    "A-123",
    "ABCDEFGHIJKLMNOPQ-123",
    "123-456",
    "",
    "   ",
    null,
    123,
  ]) {
    assert.equal(
      normalizeSafeIssueIdentifier(invalid),
      undefined,
      `非法单号 ${String(invalid)} 必须返回 undefined`,
    );
  }

  const invalidWs = makeWs("ws-invalid-meta", {
    kind: "directory",
    directory: "/Users/dev/plain-invalid",
    metadata: { "external.issueIdentifier": "SECRET/PRIVATE-999999999999999999" },
  });
  const invalidBotWs = makeWs("ws-invalid-bot", {
    kind: "directory",
    directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-sec",
    background: true,
    botName: "安全校验助手",
  });
  const invalidRdWs = makeWs("ws-invalid-rd", {
    kind: "worktree",
    branch: "feat/no-issue",
    title: null,
    metadata: { "external.issueIdentifier": "/Users/dev/private-path" },
  });
  const validLowerRdWs = makeWs("ws-lower-rd", {
    kind: "worktree",
    branch: "feat/lower-meta",
    title: "小写多仓单号",
  });
  const invalidMetaDailyWs = makeWs("ws-invalid-multirepo-meta", {
    kind: "directory",
    directory: "/Users/dev/plain-invalid-meta",
    title: "非法多仓字段",
  });

  // 单独校验 classifySidebarTaskTrack 不被非法 identifier 误触发 hasExternalIssueBinding
  assert.equal(classifySidebarTaskTrack({ workspace: invalidWs }), "daily");
  assert.equal(
    classifySidebarTaskTrack({
      workspace: invalidMetaDailyWs,
      meta: makeMeta({ externalIssueIdentifier: "任意文本-999999999999" }),
    }),
    "daily",
  );
  assert.equal(
    classifySidebarTaskTrack({
      workspace: makeWs("ws-lower-ws", {
        kind: "directory",
        directory: "/Users/dev/plain-lower",
        metadata: { "external.issueIdentifier": "baox-321" },
      }),
    }),
    "rd",
  );

  const secModel = buildTaskFlowModel({
    workspaces: [invalidWs, invalidBotWs, invalidRdWs, validLowerRdWs, invalidMetaDailyWs],
    agentsByWorkspaceKey: new Map([
      [keyOf(invalidWs.id), [makeAgent("ag-inv-ws", invalidWs.id, { title: "普通笔记" })]],
      [
        keyOf(invalidBotWs.id),
        [
          makeAgent("ag-inv-agent", invalidBotWs.id, {
            title: "自由对话误带非法单号",
            metadata: { "external.issueIdentifier": "SECRET/PRIVATE-999999999999999999" },
          }),
          makeAgent("ag-long-digits", invalidBotWs.id, {
            title: "超长数字负例",
            metadata: { externalIssueIdentifier: "BAOX-123456789" },
          }),
          makeAgent("ag-lower-rd", invalidBotWs.id, {
            title: "baox-42 · 合法小写研发",
            status: "running",
            metadata: { "external.issueIdentifier": "baox-42" },
          }),
          makeAgent("ag-lower-daily", invalidBotWs.id, {
            title: "crm-88 · 合法小写日常",
            status: "idle",
            metadata: { [TASK_TRACK_META_KEY]: "daily", "external.issueIdentifier": "crm-88" },
          }),
          makeAgent("ag-issueid-only", invalidBotWs.id, {
            title: "仅含内部 issueId",
            metadata: { "external.issueId": "iss-opaque-99" },
          }),
        ],
      ],
      [
        keyOf(invalidRdWs.id),
        [
          makeAgent("ag-inv-rd", invalidRdWs.id, {
            title: null,
            metadata: { "external.issueIdentifier": "BAOX-999999999" },
          }),
        ],
      ],
      [keyOf(validLowerRdWs.id), [makeAgent("ag-low-rd", validLowerRdWs.id, { title: "小写单号" })]],
      [
        keyOf(invalidMetaDailyWs.id),
        [makeAgent("ag-inv-meta", invalidMetaDailyWs.id, { title: "无单号日常" })],
      ],
    ]),
    multiRepoByWorkspaceKey: new Map([
      [keyOf(invalidRdWs.id), makeMeta({ externalIssueIdentifier: "任意文本/123" })],
      [keyOf(validLowerRdWs.id), makeMeta({ externalIssueIdentifier: "crm-9" })],
      [keyOf(invalidMetaDailyWs.id), makeMeta({ externalIssueIdentifier: "/Users/dev/secret" })],
    ]),
    nowMs: NOW_MS,
  });

  const secDaily = new Map(secModel.dailyItems.map((item) => [item.agentId, item]));
  const secRdCards = secModel.rdGroups.flatMap((g) => [...g.items, ...g.cooledItems]);
  const secJson = JSON.stringify(secModel);
  assert.equal(secJson.includes("SECRET/PRIVATE"), false, "非法 identifier 不得泄露进模型");
  assert.equal(secJson.includes("/Users/"), false, "路径型 identifier 不得泄露进模型");
  assert.equal(secJson.includes("BAOX-123456789"), false, "超长数字单号不得泄露进模型");
  assert.equal(secJson.includes("任意文本/123"), false, "任意文本多仓 identifier 不得泄露进模型");

  // 非法 identifier 保持 daily 且无 issueIdentifier
  assert.equal(secDaily.get("ag-inv-ws")?.issueIdentifier, undefined);
  assert.equal(secDaily.get("ag-inv-agent")?.issueIdentifier, undefined);
  assert.equal(secDaily.get("ag-long-digits")?.issueIdentifier, undefined);
  assert.equal(secDaily.get("ag-inv-meta")?.issueIdentifier, undefined);
  assert.equal(secRdCards.some((c) => c.targetAgentId === "ag-inv-agent"), false);
  assert.equal(secRdCards.some((c) => c.targetAgentId === "ag-long-digits"), false);

  // 普通 extractIssueIdentifier 同样收紧，且 resolveTaskTitle 不回退泄露非法单号
  const invRdCard = secRdCards.find((c) => c.workspaceId === invalidRdWs.id);
  assert.ok(invRdCard);
  assert.equal(invRdCard.issueIdentifier, undefined);
  assert.equal(invRdCard.title, invalidRdWs.name);

  // 合法小写规范化为大写；external.issueId 仅作存在信号触发 rd，不作为 issueIdentifier/rightTag 展示
  const lowerBotCard = secRdCards.find((c) => c.targetAgentId === "ag-lower-rd");
  assert.ok(lowerBotCard);
  assert.equal(lowerBotCard.issueIdentifier, "BAOX-42");
  assert.equal(lowerBotCard.rightTag, "BAOX-42");
  assert.equal(lowerBotCard.title, "合法小写研发");
  assert.equal(secDaily.get("ag-lower-daily")?.issueIdentifier, "CRM-88");
  assert.equal(secDaily.get("ag-lower-daily")?.title, "合法小写日常");
  assert.equal(secRdCards.find((c) => c.workspaceId === validLowerRdWs.id)?.issueIdentifier, "CRM-9");

  const issueIdOnlyCard = secRdCards.find((c) => c.targetAgentId === "ag-issueid-only");
  assert.ok(issueIdOnlyCard);
  assert.equal(issueIdOnlyCard.issueIdentifier, undefined);
  assert.notEqual(issueIdOnlyCard.rightTag, "iss-opaque-99");
  assert.equal(secJson.includes("iss-opaque-99"), false, "external.issueId 不得作为展示文本泄露");

  // P1-1 & P2-1: 真实执行 TaskFlowSidebar 组件渲染，校验选中态样式与日常单号/时间/状态共存无重复
  const moduleUrl = await import("node:module");
  const os = await import("node:os");
  const stubDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-tfs-cr-stubs-"));
  const writeStub = async (name: string, body: string) => {
    await fs.writeFile(path.join(stubDir, name), body, "utf8");
  };
  await writeStub(
    "react.mjs",
    `
    export const useState = (v) => [v === "" ? globalThis.__qaSearch ?? "" : v, () => {}];
    export const useMemo = (fn) => fn();
    export const useCallback = (fn) => fn;
    export const useEffect = () => {};
    export const useRef = (v) => ({ current: v });
    export const Fragment = Symbol.for("react.fragment");
    export default { useState, useMemo, useCallback, useEffect, useRef, Fragment };
  `,
  );
  await writeStub(
    "jsx.mjs",
    `
    export const Fragment = Symbol.for("react.fragment");
    export const jsx = (type, props) => ({ type, props: props ?? {} });
    export const jsxs = jsx;
    export const jsxDEV = jsx;
  `,
  );
  await writeStub(
    "rn.mjs",
    `
    export const View = "View";
    export const Text = "Text";
    export const Pressable = "Pressable";
    export const ScrollView = "ScrollView";
    export const TextInput = "TextInput";
    export const StyleSheet = { create: (s) => s, hairlineWidth: 1 };
  `,
  );
  await writeStub(
    "ui.mjs",
    `
    export const Icon = "Icon";
    export const TextInput = "TextInput";
  `,
  );
  const hooks = moduleUrl.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react") return { url: `file://${stubDir}/react.mjs`, shortCircuit: true };
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
        return { url: `file://${stubDir}/jsx.mjs`, shortCircuit: true };
      }
      if (specifier === "react-native") return { url: `file://${stubDir}/rn.mjs`, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client/ui") return { url: `file://${stubDir}/ui.mjs`, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  t.after(async () => {
    hooks.deregister();
    await fs.rm(stubDir, { recursive: true, force: true });
  });

  const { TaskFlowSidebar } = await import("../client/sidebar/TaskFlowSidebar");
  const palette = {
    dark: false,
    background: "#ffffff",
    surface: "#f8fafc",
    foreground: "#111111",
    muted: "#666666",
    idle: "#9ca3af",
    running: "#268ae0",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    hover: "#f4f4f5",
    pressed: "#e4e4e7",
    selected: "#dbeafe",
    guide: "#d4d4d8",
    danger: "#dc2626",
    warning: "#d97706",
    success: "#16a34a",
    worktrees: ["#3b6fd4"],
  };

  type VNode = { type?: unknown; props?: Record<string, unknown> };
  const flattenStyle = (style: unknown): Record<string, unknown> => {
    if (!style) return {};
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
    if (typeof style === "function") return flattenStyle(style({ pressed: false }));
    if (typeof style === "object") return style as Record<string, unknown>;
    return {};
  };
  const findNodes = (
    node: unknown,
    predicate: (el: VNode) => boolean,
    parent?: VNode,
    out: Array<{ node: VNode; parent?: VNode }> = [],
  ): Array<{ node: VNode; parent?: VNode }> => {
    if (Array.isArray(node)) {
      for (const child of node) findNodes(child, predicate, parent, out);
      return out;
    }
    if (!node || typeof node !== "object") return out;
    const el = node as VNode;
    if (predicate(el)) out.push({ node: el, parent });
    if (el.props && "children" in el.props) {
      findNodes(el.props.children, predicate, el, out);
    }
    return out;
  };
  const collectText = (node: unknown): string[] => {
    if (typeof node === "string") return [node];
    if (typeof node === "number") return [String(node)];
    if (Array.isArray(node)) return node.flatMap(collectText);
    if (node && typeof node === "object" && (node as VNode).props?.children !== undefined) {
      return collectText((node as VNode).props!.children);
    }
    return [];
  };

  const renderModel = buildTaskFlowModel({
    workspaces: [
      makeWs("ws-bot-mix", {
        kind: "directory",
        directory: "/Users/dev/.paseo/plugin-data/paseo-bots/shared/Bots/bot-render",
        background: true,
        botName: "值班助手",
        externalBadges: [{ pluginId: "issue-hub", label: "BAOX-5555 · 联调中", tone: "info" }],
      }),
      makeWs("ws-normal-sel", {
        kind: "worktree",
        branch: "feat/normal-sel",
        title: "普通工作区卡",
      }),
    ],
    agentsByWorkspaceKey: new Map([
      [
        keyOf("ws-bot-mix"),
        [
          makeAgent("ag-bot-watch", "ws-bot-mix", {
            status: "running",
            title: "BAOX-1001 · 理赔链路排查",
            metadata: { "external.issueIdentifier": "baox-1001" },
            lastActivityAt: new Date(NOW_MS - 120_000).toISOString(),
          }),
          makeAgent("ag-daily-idle-issue", "ws-bot-mix", {
            status: "idle",
            title: "同步上线窗口",
            lastActivityAt: new Date(NOW_MS - 10_000).toISOString(),
          }),
          makeAgent("ag-daily-running-issue", "ws-bot-mix", {
            status: "running",
            title: "排查日常问题",
            metadata: { [TASK_TRACK_META_KEY]: "daily" },
            lastActivityAt: new Date(NOW_MS - 120_000).toISOString(),
          }),
        ],
      ],
      [
        keyOf("ws-normal-sel"),
        [makeAgent("ag-normal", "ws-normal-sel", { status: "idle", title: "常规主会话" })],
      ],
    ]),
    multiRepoByWorkspaceKey: new Map(),
    nowMs: NOW_MS,
  });

  // 补一条无 issueIdentifier 的日常会话
  const dailyNoIssueItem = {
    key: `${keyOf("ws-plain")}:ag-daily-no-issue`,
    workspaceId: "ws-plain",
    hostId: HOST,
    agentId: "ag-daily-no-issue",
    title: "写周报草稿",
    dailyCategory: "weekly_report" as const,
    botName: "周报助手",
    status: "idle" as const,
    statusTone: "muted" as const,
    statusLabel: "可续聊",
    relativeTime: "5m 前",
    updatedAtMs: NOW_MS - 300_000,
  };
  const renderModelWithNoIssue = {
    ...renderModel,
    dailyItems: [...renderModel.dailyItems, dailyNoIssueItem],
    totalDailyItems: renderModel.totalDailyItems + 1,
  };

  const renderWith = (activeWorkspaceKey: string | null, activeAgentKey: string | null) =>
    TaskFlowSidebar({
      model: renderModelWithNoIssue,
      activeWorkspaceKey,
      activeAgentKey,
      palette,
      onSubmitNewRequirement: async () => true,
      onOpenCard: () => {},
      onSwitchToRepos: () => {},
    });

  // 用正确的 activeAgentKey = host:agent 渲染时，per-session 卡边框和背景必须为选中色
  const selectedTree = renderWith(keyOf("ws-normal-sel"), keyOf("ag-bot-watch"));
  const findCardShellStyle = (tree: unknown, testId: string) => {
    const pressable = findNodes(tree, (el) => el.props?.testID === testId)[0];
    assert.ok(pressable, `未找到卡片 Pressable ${testId}`);
    const shell = findNodes(
      tree,
      (el) =>
        el.type === "View" &&
        findNodes(el, (child) => child.props?.testID === testId).length > 0 &&
        flattenStyle(el.props?.style).borderWidth === 1,
    ).at(-1);
    assert.ok(shell, `未找到卡片外壳 View ${testId}`);
    return flattenStyle(shell.node.props?.style);
  };
  const perSelectedStyle = findCardShellStyle(
    selectedTree,
    "task-flow-card-ws-bot-mix-ag-bot-watch",
  );
  assert.equal(perSelectedStyle.borderColor, palette.accent);
  assert.equal(perSelectedStyle.backgroundColor, palette.selected);

  const normalSelectedStyle = findCardShellStyle(selectedTree, "task-flow-card-ws-normal-sel");
  assert.equal(normalSelectedStyle.borderColor, palette.accent);
  assert.equal(normalSelectedStyle.backgroundColor, palette.selected);

  // 用旧错误格式 host:workspace:agent 作为 activeAgentKey 时，per-session 卡不得高亮
  const wrongKeyTree = renderWith(keyOf("ws-other"), `${keyOf("ws-bot-mix")}:ag-bot-watch`);
  const perWrongStyle = findCardShellStyle(wrongKeyTree, "task-flow-card-ws-bot-mix-ag-bot-watch");
  assert.equal(perWrongStyle.borderColor, palette.guide);
  assert.equal(perWrongStyle.backgroundColor, palette.hover);
  const normalUnselectedStyle = findCardShellStyle(wrongKeyTree, "task-flow-card-ws-normal-sel");
  assert.equal(normalUnselectedStyle.borderColor, palette.guide);

  assert.equal(findNodes(selectedTree, el => String(el.props?.testID).startsWith("task-flow-daily-item-")).length, 0);
  const g = globalThis as Record<string,unknown>;
  t.after(() => { delete g.__qaSearch; });
  g.__qaSearch = "助手";
  const searchTree = renderWith(null, null);
  // P2-1: 日常项同时渲染单号、相对时间与 Bot 名/状态，且无重复时间、窄栏有 maxWidth 保护
  const idleIssueRow = findNodes(
    searchTree,
    (el) => el.props?.testID === "task-flow-daily-item-ag-daily-idle-issue",
  )[0]?.node;
  assert.ok(idleIssueRow);
  const idleTexts = collectText(idleIssueRow);
  assert.equal(idleTexts.includes("BAOX-5555"), true);
  assert.equal(idleTexts.includes("值班助手"), true);
  assert.equal(idleTexts.filter((s) => s === "刚刚").length, 1);
  const issueBadgeNode = findNodes(
    idleIssueRow,
    (el) => el.props?.testID === "task-flow-daily-issue-ag-daily-idle-issue",
  )[0]?.node;
  const timeBadgeNode = findNodes(
    idleIssueRow,
    (el) => el.props?.testID === "task-flow-daily-time-ag-daily-idle-issue",
  )[0]?.node;
  assert.equal(issueBadgeNode?.props?.numberOfLines, 1);
  assert.equal(timeBadgeNode?.props?.numberOfLines, 1);
  const rightBox = findNodes(
    idleIssueRow,
    (el) => flattenStyle(el.props?.style).maxWidth === "42%",
  )[0]?.node;
  assert.ok(rightBox, "右侧单号/时间容器须设置 maxWidth: 42% 防止窄栏溢出");

  const runningIssueRow = findNodes(
    searchTree,
    (el) => el.props?.testID === "task-flow-daily-item-ag-daily-running-issue",
  )[0]?.node;
  assert.ok(runningIssueRow);
  const runningTexts = collectText(runningIssueRow);
  assert.equal(runningTexts.includes("BAOX-5555"), true);
  assert.equal(runningTexts.includes("回复中"), true);
  assert.equal(runningTexts.filter((s) => s === "2m 前").length, 1);

  const noIssueRow = findNodes(
    searchTree,
    (el) => el.props?.testID === "task-flow-daily-item-ag-daily-no-issue",
  )[0]?.node;
  assert.ok(noIssueRow);
  const noIssueTexts = collectText(noIssueRow);
  assert.equal(noIssueTexts.includes("周报助手"), true);
  assert.equal(noIssueTexts.filter((s) => s === "5m 前").length, 1);
  assert.equal(
    findNodes(noIssueRow, (el) => el.props?.testID === "task-flow-daily-issue-ag-daily-no-issue")
      .length,
    0,
  );
});
