import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import {
  EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT,
  EXTERNAL_TASK_FEED_FILENAME,
  EXTERNAL_TASK_FEED_HOME_ENV,
  ExternalTaskFeedReader,
  MAX_EXTERNAL_TASK_FEED_BYTES,
  type ExternalTaskFeedSnapshot,
} from "../server/external-task-feed-reader";
import {
  EXTERNAL_TASK_FEED_VERSION,
  MELOS_EXTERNAL_TASK_FEED_SCREEN_ID,
  MELOS_EXTERNAL_TASK_FEED_SOURCE,
  externalTaskFeedItemSchema,
  externalTaskFeedSchema,
  type ExternalTaskFeedItem,
  type ExternalTaskFeedV1,
} from "../shared/external-task-feed-contract";
import {
  getExternalTaskFeedRpc,
  multiRepoContracts,
  requestExternalTaskOpenRpc,
  watchExternalTaskFeedSubscription,
} from "../shared/rpc";
import {
  buildTaskFlowModel,
  filterTaskFlowModel,
  type TaskFlowAgentInput,
  type TaskFlowCard,
  type TaskFlowWorkspaceInput,
} from "../shared/sidebar-task-flow";

function makeFeedItem(overrides: Partial<ExternalTaskFeedItem> = {}): ExternalTaskFeedItem {
  const id = overrides.id ?? "BAOX-1363";
  return {
    id,
    title: overrides.title ?? "接入外部任务源到左侧任务流",
    status: overrides.status ?? "进行中",
    statusCategory: overrides.statusCategory ?? "in_progress",
    projectKey: overrides.projectKey ?? "BAOX",
    projectName: overrides.projectName ?? "保险智能体",
    assigneeName: overrides.assigneeName ?? "Alice",
    isMine: overrides.isMine ?? true,
    priority: overrides.priority ?? "high",
    updatedAt: overrides.updatedAt ?? "2026-12-23T10:00:00.000Z",
    open: overrides.open ?? {
      pluginId: MELOS_EXTERNAL_TASK_FEED_SOURCE,
      screenId: MELOS_EXTERNAL_TASK_FEED_SCREEN_ID,
      params: { issue: id },
    },
  };
}

function makeValidFeed(
  items: ExternalTaskFeedItem[] = [makeFeedItem()],
  overrides: Partial<ExternalTaskFeedV1> = {},
): ExternalTaskFeedV1 {
  return {
    version: EXTERNAL_TASK_FEED_VERSION,
    source: MELOS_EXTERNAL_TASK_FEED_SOURCE,
    generatedAt: overrides.generatedAt ?? "2026-12-23T10:05:00.000Z",
    truncated: overrides.truncated ?? false,
    items,
  };
}

async function writeFeedFile(paseoHome: string, content: string): Promise<string> {
  const feedDir = path.join(paseoHome, "plugin-data", "external-task-feed");
  await fs.mkdir(feedDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(feedDir, EXTERNAL_TASK_FEED_FILENAME);
  await fs.writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

test("ExternalTaskFeedReader: 正常读取合法 JSON 并返回严格解析结果", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-ok-"));
  try {
    const feed = makeValidFeed([
      makeFeedItem({ id: "BAOX-1363", statusCategory: "review", isMine: true }),
      makeFeedItem({ id: "CRM-204", projectKey: "CRM", statusCategory: "todo", isMine: false }),
    ]);
    await writeFeedFile(tmpHome, JSON.stringify(feed, null, 2));

    const reader = new ExternalTaskFeedReader({ paseoHome: tmpHome });
    const snapshot = await reader.refresh();

    assert.equal(snapshot.source, "melos-hub");
    assert.equal(snapshot.generatedAt, feed.generatedAt);
    assert.equal(snapshot.truncated, false);
    assert.equal(snapshot.items.length, 2);
    assert.equal(snapshot.items[0]?.id, "BAOX-1363");
    assert.equal(snapshot.items[1]?.id, "CRM-204");
    assert.equal(reader.getStats().parseCount, 1);
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("ExternalTaskFeedReader: 文件不存在、非法 JSON、Schema 失败、超限与 symlink 均 fail-open 返回空列表", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-failopen-"));
  try {
    // 1. 文件不存在
    const missingHome = path.join(root, "missing");
    const rMissing = new ExternalTaskFeedReader({ paseoHome: missingHome });
    assert.deepEqual(await rMissing.refresh(), EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT);

    // 2. 非法 JSON
    const badJsonHome = path.join(root, "bad-json");
    await writeFeedFile(badJsonHome, "{ invalid json");
    const rBadJson = new ExternalTaskFeedReader({ paseoHome: badJsonHome });
    assert.deepEqual(await rBadJson.refresh(), EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT);

    // 3. Schema 校验失败（非法工单号与未知多余字段）
    const badSchemaHome = path.join(root, "bad-schema");
    const warns: string[] = [];
    await writeFeedFile(
      badSchemaHome,
      JSON.stringify({
        ...makeValidFeed([makeFeedItem({ id: "../evil" })]),
        unexpectedField: true,
      }),
    );
    const rBadSchema = new ExternalTaskFeedReader({
      paseoHome: badSchemaHome,
      onWarn: (msg) => warns.push(msg),
    });
    assert.deepEqual(await rBadSchema.refresh(), EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT);
    assert.equal(warns.length, 1);

    // 4. 超限大文件（> 1 MiB）
    const hugeHome = path.join(root, "huge");
    await writeFeedFile(hugeHome, " ".repeat(MAX_EXTERNAL_TASK_FEED_BYTES + 16));
    const rHuge = new ExternalTaskFeedReader({ paseoHome: hugeHome });
    assert.deepEqual(await rHuge.refresh(), EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT);

    // 5. 目标文件为 symlink
    const realTarget = path.join(root, "real.json");
    await fs.writeFile(realTarget, JSON.stringify(makeValidFeed()), "utf8");
    const symlinkFileHome = path.join(root, "symlink-file");
    const sfDir = path.join(symlinkFileHome, "plugin-data", "external-task-feed");
    await fs.mkdir(sfDir, { recursive: true });
    await fs.symlink(realTarget, path.join(sfDir, EXTERNAL_TASK_FEED_FILENAME));
    const rSymFile = new ExternalTaskFeedReader({ paseoHome: symlinkFileHome });
    assert.deepEqual(await rSymFile.refresh(), EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT);

    // 6. 父目录为 symlink
    const realFeedDir = path.join(root, "real-feed-dir");
    await fs.mkdir(realFeedDir, { recursive: true });
    await fs.writeFile(
      path.join(realFeedDir, EXTERNAL_TASK_FEED_FILENAME),
      JSON.stringify(makeValidFeed()),
      "utf8",
    );
    const symlinkDirHome = path.join(root, "symlink-dir");
    await fs.mkdir(path.join(symlinkDirHome, "plugin-data"), { recursive: true });
    await fs.symlink(realFeedDir, path.join(symlinkDirHome, "plugin-data", "external-task-feed"));
    const rSymDir = new ExternalTaskFeedReader({ paseoHome: symlinkDirHome });
    assert.deepEqual(await rSymDir.refresh(), EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("ExternalTaskFeedReader: 双级缓存（stat 未变跳过读盘；重写同内容跳过重解析）与变更订阅推送", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-cache-"));
  try {
    const raw1 = JSON.stringify(makeValidFeed([makeFeedItem({ id: "BAOX-1001" })]), null, 2);
    const filePath = await writeFeedFile(tmpHome, raw1);

    const reader = new ExternalTaskFeedReader({ paseoHome: tmpHome });
    const received: ExternalTaskFeedSnapshot[] = [];
    const unsubscribe = reader.subscribe((snap) => received.push(snap));

    // 首次读取与解析
    const first = await reader.refresh();
    assert.equal(first.items.length, 1);
    assert.equal(reader.getStats().readCount, 1);
    assert.equal(reader.getStats().parseCount, 1);
    assert.equal(received.length, 1);

    // 二次 refresh：文件未变化，命中 stat 缓存（既不重读也不重解析）
    const second = await reader.refresh();
    assert.deepEqual(second, first);
    assert.equal(reader.getStats().readCount, 1);
    assert.equal(reader.getStats().parseCount, 1);
    assert.equal(reader.getStats().cacheHitCount, 1);
    assert.equal(received.length, 1);

    // 原子替换写入完全相同的内容（新 inode）：触发一次读盘，但命中文本缓存跳过 JSON.parse 与 Zod 校验
    const tmpSwap = path.join(path.dirname(filePath), ".swap.tmp");
    await fs.writeFile(tmpSwap, raw1, "utf8");
    await fs.rename(tmpSwap, filePath);
    const third = await reader.refresh();
    assert.deepEqual(third, first);
    assert.equal(reader.getStats().readCount, 2);
    assert.equal(reader.getStats().parseCount, 1);
    assert.equal(reader.getStats().cacheHitCount, 2);
    assert.equal(received.length, 1);

    // 真正内容变更：重新解析并推送新快照
    const raw2 = JSON.stringify(
      makeValidFeed([makeFeedItem({ id: "BAOX-1002", title: "新工单标题" })]),
      null,
      2,
    );
    await fs.writeFile(tmpSwap, raw2, "utf8");
    await fs.rename(tmpSwap, filePath);
    const fourth = await reader.refresh();
    assert.equal(fourth.items[0]?.id, "BAOX-1002");
    assert.equal(reader.getStats().parseCount, 2);
    assert.equal(received.length, 2);

    // 文件被移除：fail-open 降级为空并通知订阅者清空
    await fs.unlink(filePath);
    const fifth = await reader.refresh();
    assert.equal(fifth.items.length, 0);
    assert.equal(received.length, 3);
    assert.equal(received[2]?.items.length, 0);

    unsubscribe();
    reader.stop();
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("ExternalTaskFeedReader: 定时轮询自动感知文件更新且 stop 后干净释放", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-poll-"));
  const reader = new ExternalTaskFeedReader({ paseoHome: tmpHome, pollIntervalMs: 25 });
  try {
    const updates: ExternalTaskFeedSnapshot[] = [];
    reader.subscribe((snap) => updates.push(snap));
    reader.start();

    // 初始缺失，稍后落盘应被定时器自动捕获
    await writeFeedFile(tmpHome, JSON.stringify(makeValidFeed([makeFeedItem({ id: "BAOX-9001" })])));

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 1500;
      const timer = setInterval(() => {
        if (updates.some((u) => u.items[0]?.id === "BAOX-9001")) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error("timed out waiting for polled feed update"));
        }
      }, 20);
    });

    const cached = await reader.getSnapshot();
    assert.equal(cached.items[0]?.id, "BAOX-9001");
  } finally {
    reader.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("ExternalTaskFeedReader: PASEO_EXTERNAL_TASK_FEED_HOME 优先于 PASEO_HOME", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-env-"));
  const origIsolated = process.env[EXTERNAL_TASK_FEED_HOME_ENV];
  const origPaseoHome = process.env.PASEO_HOME;
  try {
    const envHomeA = path.join(root, "home-a");
    const envHomeB = path.join(root, "home-b");
    await writeFeedFile(envHomeA, JSON.stringify(makeValidFeed([makeFeedItem({ id: "ENVA-1" })])));
    await writeFeedFile(envHomeB, JSON.stringify(makeValidFeed([makeFeedItem({ id: "ENVB-2" })])));

    process.env[EXTERNAL_TASK_FEED_HOME_ENV] = envHomeA;
    process.env.PASEO_HOME = envHomeB;
    const readerA = new ExternalTaskFeedReader();
    assert.equal((await readerA.refresh()).items[0]?.id, "ENVA-1");

    process.env[EXTERNAL_TASK_FEED_HOME_ENV] = "   ";
    const readerB = new ExternalTaskFeedReader();
    assert.equal((await readerB.refresh()).items[0]?.id, "ENVB-2");
  } finally {
    if (origIsolated === undefined) {
      delete process.env[EXTERNAL_TASK_FEED_HOME_ENV];
    } else {
      process.env[EXTERNAL_TASK_FEED_HOME_ENV] = origIsolated;
    }
    if (origPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = origPaseoHome;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("外部任务契约: id 与 open.params.issue 不一致时拒收，禁止展示单号与点击目标分叉", () => {
  const mismatched = {
    ...makeValidFeed(),
    items: [
      {
        ...makeFeedItem({ id: "BAOX-1" }),
        open: {
          pluginId: "melos-hub",
          screenId: "melos-board",
          params: { issue: "BAOX-2" },
        },
      },
    ],
  };
  const parsed = externalTaskFeedItemSchema.safeParse(mismatched.items[0]);
  assert.equal(parsed.success, false);
  assert.equal(externalTaskFeedSchema.safeParse(mismatched).success, false);
});

test("TaskFlow 合入: 本地同单号全局优先，跨分组去重且保留其他来源与未绑定外部任务", () => {
  const workspaces: TaskFlowWorkspaceInput[] = [
    {
      id: "ws-local-melos",
      hostId: "host-1",
      name: "local-melos",
      title: "本地 BAOX-777 任务",
      kind: "worktree",
      branch: "feat/local",
      metadata: { "melos.issueIdentifier": " baox-777 " },
      createdAt: "2026-12-23T09:00:00.000Z",
    },
  ];
  const externalTasks = [
    makeFeedItem({ id: "BAOX-777", statusCategory: "in_progress" }),
    makeFeedItem({
      id: "BAOX-778",
      open: { pluginId: "other-source", screenId: "tasks", params: { issue: "BAOX-778" } },
    }),
    makeFeedItem({ id: "BAOX-779", statusCategory: "review" }),
  ];
  const model = buildTaskFlowModel({
    workspaces,
    agentsByWorkspaceKey: new Map([
      ["host-1:ws-local-melos", [{
        id: "ag-local",
        hostId: "host-1",
        workspaceId: "ws-local-melos",
        status: "idle",
        requiresAttention: true,
        attentionReason: "permission",
      }]],
    ]),
    multiRepoByWorkspaceKey: new Map(),
    externalTasks,
  });
  const cards = model.groups.flatMap((group) => group.items);
  assert.deepEqual(cards.map((card) => card.key).sort(), [
    "external:melos-hub:BAOX-779",
    "external:other-source:BAOX-778",
    "host-1:ws-local-melos",
  ]);
  const local = cards.find((card) => card.workspaceId === "ws-local-melos");
  assert.equal(local?.targetAction, "open_agent");
  assert.equal(local?.issueIdentifier, "BAOX-777");
  assert.equal(local?.externalOpen, undefined);
});

test("TaskFlow 合入: 外部任务精确映射分组、与内部任务混合排序、支持过滤且带 external_open 元数据", () => {
  const nowMs = Date.parse("2026-12-23T12:00:00.000Z");

  // 内部工作区任务：一个待审批（needs_me, urgency=10）、一个运行中（ai_working, urgency=20）
  const workspaces: TaskFlowWorkspaceInput[] = [
    {
      id: "ws-perm",
      hostId: "host-1",
      name: "perm-ws",
      title: "内部高优审批任务",
      kind: "worktree",
      branch: "feat/perm",
      createdAt: "2026-12-23T09:00:00.000Z",
    },
    {
      id: "ws-run",
      hostId: "host-1",
      name: "run-ws",
      title: "内部运行中任务",
      kind: "worktree",
      branch: "feat/run",
      createdAt: "2026-12-23T09:30:00.000Z",
    },
  ];
  const agentsByWorkspaceKey = new Map<string, TaskFlowAgentInput[]>([
    [
      "host-1:ws-perm",
      [
        {
          id: "ag-perm",
          hostId: "host-1",
          workspaceId: "ws-perm",
          status: "idle",
          requiresAttention: true,
          attentionReason: "permission",
          lastActivityAt: "2026-12-23T11:00:00.000Z",
        },
      ],
    ],
    [
      "host-1:ws-run",
      [
        {
          id: "ag-run",
          hostId: "host-1",
          workspaceId: "ws-run",
          status: "running",
          lastActivityAt: "2026-12-23T11:10:00.000Z",
        },
      ],
    ],
  ]);

  const externalTasks: ExternalTaskFeedItem[] = [
    makeFeedItem({
      id: "BAOX-101",
      title: "我的待办工单",
      status: "待处理",
      statusCategory: "todo",
      isMine: true,
      projectKey: "BAOX",
      updatedAt: "2026-12-23T11:50:00.000Z",
    }),
    makeFeedItem({
      id: "BAOX-102",
      title: "他人待办工单",
      status: "待认领",
      statusCategory: "todo",
      isMine: false,
      projectKey: "BAOX",
      updatedAt: "2026-12-23T11:40:00.000Z",
    }),
    makeFeedItem({
      id: "BAOX-103",
      title: "开发中工单",
      status: "开发中",
      statusCategory: "in_progress",
      isMine: true,
      projectKey: "CRM",
      updatedAt: "2026-12-23T11:55:00.000Z",
    }),
    makeFeedItem({
      id: "BAOX-104",
      title: "待评审工单",
      status: "待协作审批",
      statusCategory: "review",
      isMine: false,
      projectKey: "MCP",
      updatedAt: "2026-12-23T11:45:00.000Z",
    }),
    makeFeedItem({
      id: "BAOX-105",
      title: "阻塞中工单",
      status: "已阻塞",
      statusCategory: "blocked",
      isMine: false,
      projectKey: "BAOX",
      updatedAt: "2026-12-23T11:30:00.000Z",
    }),
    makeFeedItem({
      id: "BAOX-106",
      title: "其他状态工单",
      status: "待评估",
      statusCategory: "other",
      isMine: true,
      projectKey: "OTH",
      updatedAt: "2026-12-23T11:20:00.000Z",
    }),
  ];

  const model = buildTaskFlowModel({
    workspaces,
    agentsByWorkspaceKey,
    multiRepoByWorkspaceKey: new Map(),
    externalTasks,
    nowMs,
  });

  const byGroup = new Map(model.groups.map((g) => [g.key, g.items]));

  // needs_me：内部待审批(10) → 外部 blocked(28) → 外部 review(40) → 外部 todo+isMine(45)
  const needsMe = byGroup.get("needs_me") ?? [];
  assert.deepEqual(
    needsMe.map((c) => c.key),
    [
      "host-1:ws-perm",
      "external:melos-hub:BAOX-105",
      "external:melos-hub:BAOX-104",
      "external:melos-hub:BAOX-101",
    ],
  );

  // ai_working：内部运行中(20) → 外部 in_progress(30)
  const aiWorking = byGroup.get("ai_working") ?? [];
  assert.deepEqual(
    aiWorking.map((c) => c.key),
    ["host-1:ws-run", "external:melos-hub:BAOX-103"],
  );

  // discussing：外部 todo+!isMine(35) → 外部 other(40)
  const discussing = byGroup.get("discussing") ?? [];
  assert.deepEqual(
    discussing.map((c) => c.key),
    ["external:melos-hub:BAOX-102", "external:melos-hub:BAOX-106"],
  );

  // 核验卡片字段映射完整性
  const reviewCard = needsMe.find((c) => c.key === "external:melos-hub:BAOX-104") as TaskFlowCard;
  assert.equal(reviewCard.title, "待评审工单");
  assert.equal(reviewCard.statusText, "待协作审批");
  assert.equal(reviewCard.issueIdentifier, "BAOX-104");
  assert.equal(reviewCard.rightTag, "MCP");
  assert.equal(reviewCard.targetAction, "external_open");
  assert.equal(reviewCard.externalSource, "melos-hub");
  assert.deepEqual(reviewCard.externalOpen, {
    pluginId: "melos-hub",
    screenId: "melos-board",
    params: { issue: "BAOX-104" },
  });

  // 搜索过滤支持按单号、项目键与 externalSource 匹配
  const filteredBySource = filterTaskFlowModel(model, "melos-hub");
  assert.equal(filteredBySource.totalTasks, 6);
  const filteredByIssue = filterTaskFlowModel(model, "BAOX-103");
  assert.equal(filteredByIssue.totalTasks, 1);
  assert.equal(filteredByIssue.groups.find((g) => g.key === "ai_working")?.items[0]?.issueIdentifier, "BAOX-103");
});

test("index.server + Sidebar 接线: 注册 3 个外部任务契约且保持 multiRepoContracts 10 项不变，点击触发 requestExternalTaskOpenRpc", async () => {
  assert.equal(Object.keys(multiRepoContracts).length, 10);

  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-server-"));
  const origIsolated = process.env[EXTERNAL_TASK_FEED_HOME_ENV];
  process.env[EXTERNAL_TASK_FEED_HOME_ENV] = tmpHome;

  const registered = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const fakeServer = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: {} }),
      subscribe: () => () => {},
    }),
    handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) => {
      registered.set(contract.name, handler);
    },
    addHook: () => () => {},
    notifications: { notify: async () => {} },
  } as unknown as PluginServerContext;

  let dispose: (() => void) | undefined;
  try {
    await writeFeedFile(tmpHome, JSON.stringify(makeValidFeed([makeFeedItem({ id: "BAOX-777" })])));

    dispose = contribute(fakeServer);
    assert.equal(registered.has(getExternalTaskFeedRpc.name), true);
    assert.equal(registered.has(watchExternalTaskFeedSubscription.name), true);
    assert.equal(registered.has(requestExternalTaskOpenRpc.name), true);

    // 1. 验证 getExternalTaskFeedRpc 返回磁盘快照
    const getHandler = registered.get(getExternalTaskFeedRpc.name)!;
    const snap = (await getHandler({}, {})) as ExternalTaskFeedSnapshot;
    assert.equal(snap.items.length, 1);
    assert.equal(snap.items[0]?.id, "BAOX-777");

    // 2. 验证 watchExternalTaskFeedSubscription 订阅推送与 abort 清理
    const watchHandler = registered.get(watchExternalTaskFeedSubscription.name)!;
    const ac = new AbortController();
    const pushed: ExternalTaskFeedSnapshot[] = [];
    watchHandler(
      {},
      {
        signal: ac.signal,
        push: async (ev: ExternalTaskFeedSnapshot) => {
          pushed.push(ev);
        },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(pushed.length >= 1);
    assert.equal(pushed[0]?.items[0]?.id, "BAOX-777");
    ac.abort();

    // 3. 验证 requestExternalTaskOpenRpc 原子写入信箱目录
    const openHandler = registered.get(requestExternalTaskOpenRpc.name)!;
    const openRes = (await openHandler(
      {
        pluginId: "melos-hub",
        screenId: "melos-board",
        params: { issue: "BAOX-777" },
      },
      {},
    )) as { ok: boolean; requestId?: string };
    assert.equal(openRes.ok, true);
    assert.ok(openRes.requestId);

    const reqFile = path.join(
      tmpHome,
      "plugin-data",
      "external-task-feed",
      "open-requests",
      "melos-hub",
      `${openRes.requestId}.json`,
    );
    const written = JSON.parse(await fs.readFile(reqFile, "utf8")) as {
      version: number;
      source: string;
      open: { params: { issue: string } };
    };
    assert.equal(written.version, 1);
    assert.equal(written.source, "paseo-multi-repo");
    assert.equal(written.open.params.issue, "BAOX-777");

    // 4. 源码守卫：确认 MultiRepoSidebar 点击 external_open 触发 requestExternalTaskOpen 且 TaskFlowSidebar 展示 Melos 来源标签
    const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const sidebarSrc = await fs.readFile(
      path.join(pluginRoot, "client", "sidebar", "MultiRepoSidebar.tsx"),
      "utf8",
    );
    const taskFlowSrc = await fs.readFile(
      path.join(pluginRoot, "client", "sidebar", "TaskFlowSidebar.tsx"),
      "utf8",
    );
    assert.match(sidebarSrc, /useRpc\(getExternalTaskFeedRpc\)/);
    assert.match(sidebarSrc, /useRpc\(requestExternalTaskOpenRpc\)/);
    assert.match(sidebarSrc, /card\.targetAction === "external_open" && card\.externalOpen/);
    assert.match(sidebarSrc, /requestExternalTaskOpen\(target\)/);
    assert.match(taskFlowSrc, /formatExternalSourceLabel/);
    assert.match(taskFlowSrc, /task-flow-external-source-/);
  } finally {
    dispose?.();
    if (origIsolated === undefined) {
      delete process.env[EXTERNAL_TASK_FEED_HOME_ENV];
    } else {
      process.env[EXTERNAL_TASK_FEED_HOME_ENV] = origIsolated;
    }
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
