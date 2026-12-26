import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import {
  EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT,
  EXTERNAL_TASK_FEED_DIR_ENV,
  EXTERNAL_TASK_FEED_HOME_ENV,
  ExternalTaskFeedReader,
  MAX_EXTERNAL_TASK_FEED_BYTES,
  type ExternalTaskFeedSnapshot,
} from "../server/external-task-feed-reader";
import {
  EXTERNAL_TASK_FEED_VERSION,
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

const DEFAULT_SOURCE = "external-tracker";
const DEFAULT_SCREEN = "task-board";

function makeFeedItem(overrides: Partial<ExternalTaskFeedItem> = {}): ExternalTaskFeedItem {
  const id = overrides.id ?? "PROJ-1363";
  return {
    id,
    title: overrides.title ?? "接入外部任务源到左侧任务流",
    status: overrides.status ?? "进行中",
    statusCategory: overrides.statusCategory ?? "in_progress",
    projectKey: overrides.projectKey ?? "PROJ",
    projectName: overrides.projectName ?? "核心研发平台",
    assigneeName: overrides.assigneeName ?? "Alice",
    isMine: overrides.isMine ?? true,
    priority: overrides.priority ?? "high",
    updatedAt: overrides.updatedAt ?? "2026-12-23T10:00:00.000Z",
    open: overrides.open ?? {
      pluginId: DEFAULT_SOURCE,
      screenId: DEFAULT_SCREEN,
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
    source: overrides.source ?? DEFAULT_SOURCE,
    ...(overrides.displayName ? { displayName: overrides.displayName } : {}),
    generatedAt: overrides.generatedAt ?? "2026-12-23T10:05:00.000Z",
    truncated: overrides.truncated ?? false,
    items,
  };
}

async function writeFeedFile(
  paseoHome: string,
  content: string,
  fileName = `${DEFAULT_SOURCE}.json`,
): Promise<string> {
  const feedDir = path.join(paseoHome, "plugin-data", "external-task-feed");
  await fs.mkdir(feedDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(feedDir, fileName);
  await fs.writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

test("ExternalTaskFeedReader: 正常读取单源与多源合法 JSON，确定性合并并隔离损坏源", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-ok-"));
  const prevDir = process.env[EXTERNAL_TASK_FEED_DIR_ENV];
  delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
  try {
    const feedA = makeValidFeed(
      [
        makeFeedItem({ id: "PROJ-1363", statusCategory: "review", isMine: true }),
        makeFeedItem({ id: "CORE-204", projectKey: "CORE", statusCategory: "todo", isMine: false }),
      ],
      { source: "alpha-tracker", displayName: "Alpha 看板", generatedAt: "2026-12-23T10:05:00.000Z" },
    );
    await writeFeedFile(tmpHome, JSON.stringify(feedA, null, 2), "alpha-tracker.json");

    const reader = new ExternalTaskFeedReader({ paseoHome: tmpHome });
    const single = await reader.refresh();

    assert.equal(single.source, "alpha-tracker");
    assert.equal(single.generatedAt, feedA.generatedAt);
    assert.equal(single.truncated, false);
    assert.equal(single.feeds.length, 1);
    assert.equal(single.feeds[0]?.displayName, "Alpha 看板");
    assert.equal(single.items.length, 2);
    assert.equal(single.items[0]?.id, "PROJ-1363");
    assert.equal(single.items[0]?.source, "alpha-tracker");
    assert.equal(single.items[0]?.sourceDisplayName, "Alpha 看板");
    assert.equal(reader.getStats().parseCount, 1);

    // 新增第二个合法源与一个 source 与文件名不匹配的非法源：后者隔离跳过，前两个合并
    const feedB = makeValidFeed(
      [
        makeFeedItem({
          id: "OPS-88",
          projectKey: "OPS",
          open: { pluginId: "beta-tracker", screenId: "ops-board", params: { issue: "OPS-88" } },
        }),
      ],
      { source: "beta-tracker", displayName: "Beta 运维", generatedAt: "2026-12-23T10:10:00.000Z", truncated: true },
    );
    await writeFeedFile(tmpHome, JSON.stringify(feedB, null, 2), "beta-tracker.json");
    await writeFeedFile(
      tmpHome,
      JSON.stringify(makeValidFeed([makeFeedItem({ id: "BAD-1" })], { source: "wrong-source" })),
      "mismatch-tracker.json",
    );

    const multi = await reader.refresh();
    assert.equal(multi.source, "multi");
    assert.equal(multi.generatedAt, "2026-12-23T10:10:00.000Z");
    assert.equal(multi.truncated, true);
    assert.deepEqual(
      multi.feeds.map((f) => f.source),
      ["alpha-tracker", "beta-tracker"],
    );
    assert.equal(multi.items.length, 3);
    assert.equal(multi.items[2]?.source, "beta-tracker");
    assert.equal(multi.items[2]?.sourceDisplayName, "Beta 运维");
  } finally {
    if (prevDir === undefined) delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
    else process.env[EXTERNAL_TASK_FEED_DIR_ENV] = prevDir;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("ExternalTaskFeedReader: 文件不存在、非法 JSON、Schema 失败、超限与 symlink 均 fail-open 返回空列表", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-failopen-"));
  const prevDir = process.env[EXTERNAL_TASK_FEED_DIR_ENV];
  delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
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
    await fs.symlink(realTarget, path.join(sfDir, `${DEFAULT_SOURCE}.json`));
    const rSymFile = new ExternalTaskFeedReader({ paseoHome: symlinkFileHome });
    assert.deepEqual(await rSymFile.refresh(), EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT);

    // 6. 父目录为 symlink
    const realFeedDir = path.join(root, "real-feed-dir");
    await fs.mkdir(realFeedDir, { recursive: true });
    await fs.writeFile(
      path.join(realFeedDir, `${DEFAULT_SOURCE}.json`),
      JSON.stringify(makeValidFeed()),
      "utf8",
    );
    const symlinkDirHome = path.join(root, "symlink-dir");
    await fs.mkdir(path.join(symlinkDirHome, "plugin-data"), { recursive: true });
    await fs.symlink(realFeedDir, path.join(symlinkDirHome, "plugin-data", "external-task-feed"));
    const rSymDir = new ExternalTaskFeedReader({ paseoHome: symlinkDirHome });
    assert.deepEqual(await rSymDir.refresh(), EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT);
  } finally {
    if (prevDir === undefined) delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
    else process.env[EXTERNAL_TASK_FEED_DIR_ENV] = prevDir;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("ExternalTaskFeedReader: 双级缓存（stat 未变跳过读盘；重写同内容跳过重解析）与变更订阅推送", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-cache-"));
  const prevDir = process.env[EXTERNAL_TASK_FEED_DIR_ENV];
  delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
  try {
    const raw1 = JSON.stringify(makeValidFeed([makeFeedItem({ id: "PROJ-1001" })]), null, 2);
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
      makeValidFeed([makeFeedItem({ id: "PROJ-1002", title: "新工单标题" })]),
      null,
      2,
    );
    await fs.writeFile(tmpSwap, raw2, "utf8");
    await fs.rename(tmpSwap, filePath);
    const fourth = await reader.refresh();
    assert.equal(fourth.items[0]?.id, "PROJ-1002");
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
    if (prevDir === undefined) delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
    else process.env[EXTERNAL_TASK_FEED_DIR_ENV] = prevDir;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("ExternalTaskFeedReader: 定时轮询自动感知文件更新且 stop 后干净释放", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-poll-"));
  const prevDir = process.env[EXTERNAL_TASK_FEED_DIR_ENV];
  delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
  const reader = new ExternalTaskFeedReader({ paseoHome: tmpHome, pollIntervalMs: 25 });
  try {
    const updates: ExternalTaskFeedSnapshot[] = [];
    reader.subscribe((snap) => updates.push(snap));
    reader.start();

    // 初始缺失，稍后落盘应被定时器自动捕获
    await writeFeedFile(tmpHome, JSON.stringify(makeValidFeed([makeFeedItem({ id: "PROJ-9001" })])));

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 1500;
      const timer = setInterval(() => {
        if (updates.some((u) => u.items[0]?.id === "PROJ-9001")) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error("timed out waiting for polled feed update"));
        }
      }, 20);
    });

    const cached = await reader.getSnapshot();
    assert.equal(cached.items[0]?.id, "PROJ-9001");
  } finally {
    reader.stop();
    if (prevDir === undefined) delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
    else process.env[EXTERNAL_TASK_FEED_DIR_ENV] = prevDir;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("ExternalTaskFeedReader: PASEO_EXTERNAL_TASK_FEED_HOME 优先于 PASEO_HOME", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-env-"));
  const origDir = process.env[EXTERNAL_TASK_FEED_DIR_ENV];
  const origIsolated = process.env[EXTERNAL_TASK_FEED_HOME_ENV];
  const origPaseoHome = process.env.PASEO_HOME;
  delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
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
    if (origDir === undefined) delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
    else process.env[EXTERNAL_TASK_FEED_DIR_ENV] = origDir;
    if (origIsolated === undefined) delete process.env[EXTERNAL_TASK_FEED_HOME_ENV];
    else process.env[EXTERNAL_TASK_FEED_HOME_ENV] = origIsolated;
    if (origPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = origPaseoHome;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("外部任务契约: id 与 open.params.issue 不一致时拒收，禁止展示单号与点击目标分叉", () => {
  const mismatched = {
    ...makeValidFeed(),
    items: [
      {
        ...makeFeedItem({ id: "PROJ-1" }),
        open: {
          pluginId: DEFAULT_SOURCE,
          screenId: DEFAULT_SCREEN,
          params: { issue: "PROJ-2" },
        },
      },
    ],
  };
  const parsed = externalTaskFeedItemSchema.safeParse(mismatched.items[0]);
  assert.equal(parsed.success, false);
  assert.equal(externalTaskFeedSchema.safeParse(mismatched).success, false);
});

test("TaskFlow 合入: 本地同单号全局优先（支持 external.* 与任意 <vendor>.issueIdentifier），跨分组去重", () => {
  const workspaces: TaskFlowWorkspaceInput[] = [
    {
      id: "ws-local-ext",
      hostId: "host-1",
      name: "local-ext",
      title: "本地 PROJ-777 任务",
      kind: "worktree",
      branch: "feat/local",
      metadata: { "external.issueIdentifier": " proj-777 " },
      createdAt: "2026-12-23T09:00:00.000Z",
    },
    {
      id: "ws-local-vendor",
      hostId: "host-1",
      name: "local-vendor",
      title: "厂商元数据 PROJ-780 任务",
      kind: "worktree",
      branch: "feat/vendor",
      metadata: { "tracker.issueIdentifier": "PROJ-780" },
      createdAt: "2026-12-23T09:05:00.000Z",
    },
  ];
  const externalTasks = [
    makeFeedItem({ id: "PROJ-777", statusCategory: "in_progress" }),
    makeFeedItem({ id: "PROJ-780", statusCategory: "in_progress" }),
    makeFeedItem({
      id: "PROJ-778",
      open: { pluginId: "other-source", screenId: "tasks", params: { issue: "PROJ-778" } },
    }),
    makeFeedItem({ id: "PROJ-779", statusCategory: "review" }),
  ];
  const model = buildTaskFlowModel({
    workspaces,
    agentsByWorkspaceKey: new Map([
      [
        "host-1:ws-local-ext",
        [
          {
            id: "ag-local",
            hostId: "host-1",
            workspaceId: "ws-local-ext",
            status: "idle",
            requiresAttention: true,
            attentionReason: "permission",
          },
        ],
      ],
      [
        "host-1:ws-local-vendor",
        [
          {
            id: "ag-vendor",
            hostId: "host-1",
            workspaceId: "ws-local-vendor",
            status: "running",
          },
        ],
      ],
    ]),
    multiRepoByWorkspaceKey: new Map(),
    externalTasks,
  });
  const cards = model.groups.flatMap((group) => group.items);
  assert.deepEqual(cards.map((card) => card.key).sort(), [
    `external:${DEFAULT_SOURCE}:PROJ-779`,
    "external:other-source:PROJ-778",
    "host-1:ws-local-ext",
    "host-1:ws-local-vendor",
  ]);
  const local = cards.find((card) => card.workspaceId === "ws-local-ext");
  assert.equal(local?.targetAction, "open_agent");
  assert.equal(local?.issueIdentifier, "PROJ-777");
  assert.equal(local?.externalOpen, undefined);
  const vendor = cards.find((card) => card.workspaceId === "ws-local-vendor");
  assert.equal(vendor?.issueIdentifier, "PROJ-780");
});

test("TaskFlow 合入: 外部任务精确映射分组、与内部任务混合排序、支持过滤且带 external_open 元数据", () => {
  const nowMs = Date.parse("2026-12-23T12:00:00.000Z");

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
      id: "PROJ-101",
      title: "我的待办工单",
      status: "待处理",
      statusCategory: "todo",
      isMine: true,
      projectKey: "PROJ",
      updatedAt: "2026-12-23T11:50:00.000Z",
    }),
    makeFeedItem({
      id: "PROJ-102",
      title: "他人待办工单",
      status: "待认领",
      statusCategory: "todo",
      isMine: false,
      projectKey: "PROJ",
      updatedAt: "2026-12-23T11:40:00.000Z",
    }),
    makeFeedItem({
      id: "PROJ-103",
      title: "开发中工单",
      status: "开发中",
      statusCategory: "in_progress",
      isMine: true,
      projectKey: "CORE",
      updatedAt: "2026-12-23T11:55:00.000Z",
    }),
    makeFeedItem({
      id: "PROJ-104",
      title: "待评审工单",
      status: "待协作审批",
      statusCategory: "review",
      isMine: false,
      projectKey: "PLAT",
      updatedAt: "2026-12-23T11:45:00.000Z",
    }),
    makeFeedItem({
      id: "PROJ-105",
      title: "阻塞中工单",
      status: "已阻塞",
      statusCategory: "blocked",
      isMine: false,
      projectKey: "PROJ",
      updatedAt: "2026-12-23T11:30:00.000Z",
    }),
    makeFeedItem({
      id: "PROJ-106",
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

  const needsMe = byGroup.get("needs_me") ?? [];
  assert.deepEqual(
    needsMe.map((c) => c.key),
    [
      "host-1:ws-perm",
      `external:${DEFAULT_SOURCE}:PROJ-105`,
      `external:${DEFAULT_SOURCE}:PROJ-104`,
      `external:${DEFAULT_SOURCE}:PROJ-101`,
    ],
  );

  const aiWorking = byGroup.get("ai_working") ?? [];
  assert.deepEqual(
    aiWorking.map((c) => c.key),
    ["host-1:ws-run", `external:${DEFAULT_SOURCE}:PROJ-103`],
  );

  const discussing = byGroup.get("discussing") ?? [];
  assert.deepEqual(
    discussing.map((c) => c.key),
    [`external:${DEFAULT_SOURCE}:PROJ-102`, `external:${DEFAULT_SOURCE}:PROJ-106`],
  );

  const reviewCard = needsMe.find((c) => c.key === `external:${DEFAULT_SOURCE}:PROJ-104`) as TaskFlowCard;
  assert.equal(reviewCard.title, "待评审工单");
  assert.equal(reviewCard.statusText, "待协作审批");
  assert.equal(reviewCard.issueIdentifier, "PROJ-104");
  assert.equal(reviewCard.rightTag, "PLAT");
  assert.equal(reviewCard.targetAction, "external_open");
  assert.equal(reviewCard.externalSource, DEFAULT_SOURCE);
  assert.deepEqual(reviewCard.externalOpen, {
    pluginId: DEFAULT_SOURCE,
    screenId: DEFAULT_SCREEN,
    params: { issue: "PROJ-104" },
  });

  const filteredBySource = filterTaskFlowModel(model, DEFAULT_SOURCE);
  assert.equal(filteredBySource.totalTasks, 6);
  const filteredByIssue = filterTaskFlowModel(model, "PROJ-103");
  assert.equal(filteredByIssue.totalTasks, 1);
  assert.equal(filteredByIssue.groups.find((g) => g.key === "ai_working")?.items[0]?.issueIdentifier, "PROJ-103");
});

test("index.server 接线: 注册 3 个外部任务契约且保持 multiRepoContracts 10 项不变，触发 requestExternalTaskOpenRpc 原子落盘", async () => {
  assert.equal(Object.keys(multiRepoContracts).length, 10);

  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-feed-server-"));
  const origDir = process.env[EXTERNAL_TASK_FEED_DIR_ENV];
  const origIsolated = process.env[EXTERNAL_TASK_FEED_HOME_ENV];
  delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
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
    await writeFeedFile(tmpHome, JSON.stringify(makeValidFeed([makeFeedItem({ id: "PROJ-777" })])));

    dispose = contribute(fakeServer);
    assert.equal(registered.has(getExternalTaskFeedRpc.name), true);
    assert.equal(registered.has(watchExternalTaskFeedSubscription.name), true);
    assert.equal(registered.has(requestExternalTaskOpenRpc.name), true);

    const getHandler = registered.get(getExternalTaskFeedRpc.name)!;
    const snap = (await getHandler({}, {})) as ExternalTaskFeedSnapshot;
    assert.equal(snap.items.length, 1);
    assert.equal(snap.items[0]?.id, "PROJ-777");
    assert.equal(snap.feeds.length, 1);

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
    assert.equal(pushed[0]?.items[0]?.id, "PROJ-777");
    ac.abort();

    const openHandler = registered.get(requestExternalTaskOpenRpc.name)!;
    const openRes = (await openHandler(
      {
        pluginId: DEFAULT_SOURCE,
        screenId: DEFAULT_SCREEN,
        params: { issue: "PROJ-777" },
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
      DEFAULT_SOURCE,
      `${openRes.requestId}.json`,
    );
    const written = JSON.parse(await fs.readFile(reqFile, "utf8")) as {
      version: number;
      source: string;
      open: { params: { issue: string } };
    };
    assert.equal(written.version, 1);
    assert.equal(written.source, "paseo-multi-repo");
    assert.equal(written.open.params.issue, "PROJ-777");
  } finally {
    dispose?.();
    if (origDir === undefined) delete process.env[EXTERNAL_TASK_FEED_DIR_ENV];
    else process.env[EXTERNAL_TASK_FEED_DIR_ENV] = origDir;
    if (origIsolated === undefined) delete process.env[EXTERNAL_TASK_FEED_HOME_ENV];
    else process.env[EXTERNAL_TASK_FEED_HOME_ENV] = origIsolated;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
