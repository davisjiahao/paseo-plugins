import assert from "node:assert/strict";
import fs from "node:fs/promises";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DCHAT_TWIN_SUMMARY_ENV_VAR,
  DEFAULT_DCHAT_TWIN_SUMMARY_TTL_MS,
  MAX_DCHAT_TWIN_SUMMARY_BYTES,
  readDchatTwinSidebarSummary,
  resolveDchatTwinSummaryPath,
} from "../server/dchat-twin-summary-reader";
import { DchatTwinSidebarSummaryOutputSchema } from "../shared/rpc";
import {
  DCHAT_TWIN_NAV_EVENT_NAME,
  DCHAT_TWIN_PENDING_NAV_KEY,
  buildDchatTwinScreenParams,
  buildDchatTwinSurfaceUrl,
  buildTaskFlowModel,
  clearPendingDchatTwinNav,
  dispatchDchatTwinNavEvent,
  extractDchatUrgentDisplayRef,
  filterDchatTwinUrgentItems,
  writePendingDchatTwinNav,
  type DchatTwinSidebarSummary,
  type TaskFlowModel,
} from "../shared/sidebar-task-flow";

const NOW_ISO = "2026-12-23T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeValidPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    updatedAt: NOW_ISO,
    listening: true,
    dmEnabled: true,
    whitelistGroupCount: 2,
    pendingCount: 3,
    urgentApprovalCount: 1,
    autoHandledTodayCount: 4,
    urgentItems: [
      {
        id: "dc-1001",
        title: "林工 · pre 环境发布审批",
        senderName: "林工",
        channelType: "dm",
        kind: "approval",
        level: "L1",
        linkedIssueIdentifier: "BAOX-1098",
        updatedAt: NOW_ISO,
      },
    ],
    ...overrides,
  };
}

function makeSummary(
  overrides: Partial<DchatTwinSidebarSummary> = {},
): DchatTwinSidebarSummary {
  return {
    version: 1,
    updatedAt: NOW_ISO,
    stale: false,
    listening: true,
    dmEnabled: true,
    whitelistGroupCount: 2,
    pendingCount: 3,
    urgentApprovalCount: 1,
    autoHandledTodayCount: 4,
    urgentItems: [
      {
        id: "dc-1001",
        title: "林工 · pre 环境发布审批",
        senderName: "林工",
        channelType: "dm",
        kind: "approval",
        level: "L1",
        linkedIssueIdentifier: "BAOX-1098",
        updatedAt: NOW_ISO,
      },
    ],
    ...overrides,
  };
}

interface VNode {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
}

function isVNode(value: unknown): value is VNode {
  return Boolean(value && typeof value === "object" && "props" in value && "type" in value);
}

function walkVTree(root: unknown, predicate: (node: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (root === null || root === undefined || typeof root === "boolean") return out;
  if (Array.isArray(root)) {
    for (const child of root) walkVTree(child, predicate, out);
    return out;
  }
  if (!isVNode(root)) return out;
  if (predicate(root)) out.push(root);
  walkVTree(root.props.children, predicate, out);
  return out;
}

function extractText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isVNode(node)) return extractText(node.props.children);
  return "";
}

test("1. dchat-twin-summary-reader: 正常摘要解析与路径覆盖优先级", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dchat-twin-summary-ok-"));
  const prevEnv = process.env[DCHAT_TWIN_SUMMARY_ENV_VAR];
  t.after(async () => {
    if (prevEnv === undefined) delete process.env[DCHAT_TWIN_SUMMARY_ENV_VAR];
    else process.env[DCHAT_TWIN_SUMMARY_ENV_VAR] = prevEnv;
    await fs.rm(dir, { recursive: true, force: true });
  });

  const envFile = path.join(dir, "env-summary.json");
  const argFile = path.join(dir, "arg-summary.json");
  await fs.writeFile(envFile, JSON.stringify(makeValidPayload({ pendingCount: 2 })), "utf8");
  await fs.writeFile(argFile, JSON.stringify(makeValidPayload({ pendingCount: 5 })), "utf8");

  process.env[DCHAT_TWIN_SUMMARY_ENV_VAR] = envFile;
  assert.equal(resolveDchatTwinSummaryPath(), path.resolve(envFile));
  assert.equal(resolveDchatTwinSummaryPath(argFile), path.resolve(argFile));

  const fromEnv = readDchatTwinSidebarSummary({ nowMs: NOW_MS });
  assert.ok(fromEnv);
  assert.equal(fromEnv.version, 1);
  assert.equal(fromEnv.stale, false);
  assert.equal(fromEnv.listening, true);
  assert.equal(fromEnv.pendingCount, 2);
  assert.equal(fromEnv.urgentItems.length, 1);
  assert.equal(fromEnv.urgentItems[0]?.id, "dc-1001");
  assert.equal(fromEnv.urgentItems[0]?.linkedIssueIdentifier, "BAOX-1098");

  const fromArg = readDchatTwinSidebarSummary({ filePath: argFile, nowMs: NOW_MS });
  assert.equal(fromArg?.pendingCount, 5);

  // P1-1 回归：真实写端无工单条目序列化为 linkedIssueIdentifier: null 时不得丢弃整份摘要
  const nullIssueFile = path.join(dir, "null-issue-summary.json");
  await fs.writeFile(
    nullIssueFile,
    JSON.stringify(
      makeValidPayload({
        urgentItems: [
          {
            id: "dc-null-issue",
            title: "周工 · 无工单审批",
            senderName: "周工",
            channelType: "dm",
            kind: "approval",
            level: "L1",
            linkedIssueIdentifier: null,
            updatedAt: NOW_ISO,
          },
        ],
      }),
    ),
    "utf8",
  );
  const fromNullIssue = readDchatTwinSidebarSummary({ filePath: nullIssueFile, nowMs: NOW_MS });
  assert.ok(fromNullIssue);
  assert.equal(fromNullIssue.urgentItems.length, 1);
  assert.equal(fromNullIssue.urgentItems[0]?.id, "dc-null-issue");
  assert.equal(fromNullIssue.urgentItems[0]?.linkedIssueIdentifier, undefined);
  assert.equal(Object.hasOwn(fromNullIssue.urgentItems[0]!, "linkedIssueIdentifier"), false);
  assert.equal(DchatTwinSidebarSummaryOutputSchema.safeParse(fromNullIssue).success, true);
});

test("2. dchat-twin-summary-reader: 缺失/损坏/错版本/超64KB/符号链接/目录 彻底 fail-open", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dchat-twin-summary-fail-"));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  // 缺失文件
  assert.equal(readDchatTwinSidebarSummary({ filePath: path.join(dir, "missing.json") }), null);

  // 损坏 JSON
  const corruptFile = path.join(dir, "corrupt.json");
  await fs.writeFile(corruptFile, "{not valid json", "utf8");
  assert.equal(readDchatTwinSidebarSummary({ filePath: corruptFile }), null);

  // 错误 version
  const badVerFile = path.join(dir, "bad-version.json");
  await fs.writeFile(badVerFile, JSON.stringify(makeValidPayload({ version: 2 })), "utf8");
  assert.equal(readDchatTwinSidebarSummary({ filePath: badVerFile }), null);

  // 非法 updatedAt / 负计数
  const badTsFile = path.join(dir, "bad-ts.json");
  await fs.writeFile(badTsFile, JSON.stringify(makeValidPayload({ updatedAt: "invalid-date" })), "utf8");
  assert.equal(readDchatTwinSidebarSummary({ filePath: badTsFile }), null);

  const badCountFile = path.join(dir, "bad-count.json");
  await fs.writeFile(badCountFile, JSON.stringify(makeValidPayload({ pendingCount: -1 })), "utf8");
  assert.equal(readDchatTwinSidebarSummary({ filePath: badCountFile }), null);

  // 超 64KB 拒绝
  const hugeFile = path.join(dir, "huge.json");
  const padding = "x".repeat(MAX_DCHAT_TWIN_SUMMARY_BYTES + 1);
  await fs.writeFile(hugeFile, JSON.stringify(makeValidPayload({ extra: padding })), "utf8");
  assert.equal(readDchatTwinSidebarSummary({ filePath: hugeFile }), null);

  // 符号链接穿越拒绝
  const targetFile = path.join(dir, "real.json");
  const symlinkFile = path.join(dir, "link.json");
  await fs.writeFile(targetFile, JSON.stringify(makeValidPayload()), "utf8");
  await fs.symlink(targetFile, symlinkFile);
  assert.equal(readDchatTwinSidebarSummary({ filePath: symlinkFile, nowMs: NOW_MS }), null);

  // 目录非常规文件拒绝
  const subDir = path.join(dir, "a-dir");
  await fs.mkdir(subDir);
  assert.equal(readDchatTwinSidebarSummary({ filePath: subDir, nowMs: NOW_MS }), null);

  // 空字节非法路径 fail-open
  assert.equal(readDchatTwinSidebarSummary({ filePath: `${targetFile}\0evil` }), null);
});

test("3. dchat-twin-summary-reader: TTL 过期标记 stale: true 与敏感字段剥离脱敏", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dchat-twin-summary-sec-"));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  // 超过默认 30 分钟 TTL
  const staleIso = new Date(NOW_MS - DEFAULT_DCHAT_TWIN_SUMMARY_TTL_MS - 1_000).toISOString();
  const staleFile = path.join(dir, "stale.json");
  await fs.writeFile(staleFile, JSON.stringify(makeValidPayload({ updatedAt: staleIso })), "utf8");
  const staleResult = readDchatTwinSidebarSummary({ filePath: staleFile, nowMs: NOW_MS });
  assert.ok(staleResult);
  assert.equal(staleResult.stale, true);

  // 恰好等于 TTL 仍算新鲜
  const exactIso = new Date(NOW_MS - DEFAULT_DCHAT_TWIN_SUMMARY_TTL_MS).toISOString();
  const exactFile = path.join(dir, "exact.json");
  await fs.writeFile(exactFile, JSON.stringify(makeValidPayload({ updatedAt: exactIso })), "utf8");
  const exactResult = readDchatTwinSidebarSummary({ filePath: exactFile, nowMs: NOW_MS });
  assert.equal(exactResult?.stale, false);

  // 敏感字段剥离 + 内联凭据/本地路径脱敏 + 非法 id/单号过滤
  const leakyFile = path.join(dir, "leaky.json");
  await fs.writeFile(
    leakyFile,
    JSON.stringify(
      makeValidPayload({
        token: "super-secret-token-value",
        cookie: "SID=secret-cookie",
        rawMessage: "private full body",
        urgentItems: [
          {
            id: "dc-safe-1",
            title: "审批 Bearer sk-ant-1234567890abcdef token=xyz999 /Users/alice/.env",
            senderName: "王工 Cookie: SID=abc123",
            channelType: "dm",
            kind: "approval",
            level: "L2",
            linkedIssueIdentifier: "not valid issue/../../etc",
            secret: "must-strip",
            draftText: "must-strip-draft",
            updatedAt: NOW_ISO,
          },
          {
            id: "bad id with spaces",
            title: "应被忽略",
            senderName: "X",
            channelType: "group",
            kind: "message",
            level: "L1",
            updatedAt: NOW_ISO,
          },
        ],
      }),
    ),
    "utf8",
  );
  const cleanResult = readDchatTwinSidebarSummary({ filePath: leakyFile, nowMs: NOW_MS });
  assert.ok(cleanResult);
  const serialized = JSON.stringify(cleanResult);
  assert.equal(serialized.includes("super-secret-token-value"), false);
  assert.equal(serialized.includes("secret-cookie"), false);
  assert.equal(serialized.includes("private full body"), false);
  assert.equal(serialized.includes("sk-ant-1234567890abcdef"), false);
  assert.equal(serialized.includes("xyz999"), false);
  assert.equal(serialized.includes("SID=abc123"), false);
  assert.equal(serialized.includes("/Users/alice"), false);
  assert.equal(serialized.includes("must-strip"), false);
  assert.equal(cleanResult.urgentItems.length, 1);
  assert.equal(cleanResult.urgentItems[0]?.id, "dc-safe-1");
  assert.equal(cleanResult.urgentItems[0]?.linkedIssueIdentifier, undefined);
});

test("4. 纯函数：filterDchatTwinUrgentItems / buildDchatTwinScreenParams / buildDchatTwinSurfaceUrl", () => {
  const items = [
    makeSummary().urgentItems[0]!,
    {
      id: "dc-1002",
      title: "李工 · 退款规则咨询",
      senderName: "李工",
      channelType: "group" as const,
      kind: "message",
      level: "L2" as const,
      updatedAt: NOW_ISO,
    },
  ];
  assert.equal(filterDchatTwinUrgentItems(items, "").length, 2);
  assert.deepEqual(
    filterDchatTwinUrgentItems(items, "baox-1098").map((i) => i.id),
    ["dc-1001"],
  );
  assert.deepEqual(
    filterDchatTwinUrgentItems(items, "L2").map((i) => i.id),
    ["dc-1002"],
  );
  assert.deepEqual(filterDchatTwinUrgentItems(items, "dchat").length, 2);

  assert.deepEqual(buildDchatTwinScreenParams(), { tab: "tasks", track: "dchat" });
  assert.deepEqual(buildDchatTwinScreenParams(" dc-42 "), {
    tab: "tasks",
    track: "dchat",
    dchatItemId: "dc-42",
  });

  assert.equal(
    buildDchatTwinSurfaceUrl("/h/srv_1/plugin/paseo-multi-repo/surface/kandev", "dc-42"),
    "/h/srv_1/plugin/melos-hub/surface/melos-board?tab=tasks&track=dchat&dchatItemId=dc-42",
  );
  assert.equal(
    buildDchatTwinSurfaceUrl("/h/srv_1/workspaces/ws_1"),
    "/h/srv_1/plugin/melos-hub/surface/melos-board?tab=tasks&track=dchat",
  );
  assert.equal(buildDchatTwinSurfaceUrl("/no-host-prefix"), null);
});

test("5. TaskFlowSidebar 集成：无摘要零侵入 vs 有摘要透出高优卡与值守入口", async (t) => {
  const stubDir = await fs.mkdtemp(path.join(os.tmpdir(), "dchat-twin-ui-stubs-"));
  const writeStub = async (name: string, body: string) => {
    await fs.writeFile(path.join(stubDir, name), body, "utf8");
  };
  await writeStub(
    "react.mjs",
    `
    export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];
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
    export const Platform = { get OS() { return globalThis.__PASEO_TEST_PLATFORM_OS__ ?? "web"; } };
    export const Linking = { async openURL(url) { globalThis.__PASEO_TEST_OPENED_URLS__?.push(url); } };
    export const View = "View";
    export const Text = "Text";
    export const Pressable = "Pressable";
    export const ScrollView = "ScrollView";
    export const TextInput = "TextInput";
    export const StyleSheet = { create: (s) => s, hairlineWidth: 1 };
    export const Animated = { Value: class { constructor(v) { this.v = v; } interpolate() { return 0; } }, View: "AnimatedView", loop: () => ({ start() {}, stop() {} }), timing: () => ({}) };
    export const Easing = { linear: () => 0 };
  `,
  );
  await writeStub(
    "ui.mjs",
    `
    export const Icon = "Icon";
    export const TextInput = "TextInput";
  `,
  );
  const hooks = module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react") return { url: `file://${stubDir}/react.mjs`, shortCircuit: true };
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
        return { url: `file://${stubDir}/jsx.mjs`, shortCircuit: true };
      }
      if (specifier === "react-native") return { url: `file://${stubDir}/rn.mjs`, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client/ui") {
        return { url: `file://${stubDir}/ui.mjs`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(async () => {
    hooks.deregister();
    await fs.rm(stubDir, { recursive: true, force: true });
  });

  const { TaskFlowSidebar } = await import("../client/sidebar/TaskFlowSidebar");
  const { createAtriumPalette } = await import("../client/sidebar/atrium-primitives");
  const palette = createAtriumPalette({
    surface0: "#ffffff",
    surface1: "#f9fafb",
    surface2: "#f3f4f6",
    border: "#e5e7eb",
    foreground: "#111827",
    foregroundMuted: "#6b7280",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  });

  const emptyModel: TaskFlowModel = buildTaskFlowModel({
    workspaces: [],
    agentsByWorkspaceKey: new Map(),
    multiRepoByWorkspaceKey: new Map(),
    nowMs: NOW_MS,
  });

  // 5a. dchatTwinSummary = null：零额外 D-Chat 节点
  const treeNull = TaskFlowSidebar({
    model: emptyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: null,
  });
  assert.equal(
    walkVTree(treeNull, (n) => typeof n.props.testID === "string" && n.props.testID.includes("dchat")).length,
    0,
  );
  assert.equal(
    walkVTree(treeNull, (n) => n.props.testID === "task-flow-empty-state").length,
    1,
  );

  // 5b. listening=false 且 pendingCount=0 且 urgentItems=[]：仍不展示入口行或卡片
  const treeIdle = TaskFlowSidebar({
    model: emptyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary({ listening: false, pendingCount: 0, urgentItems: [] }),
  });
  assert.equal(
    walkVTree(treeIdle, (n) => typeof n.props.testID === "string" && n.props.testID.includes("dchat")).length,
    0,
  );

  // 5c. 无 RD 任务但有 D-Chat 高优项与值守中状态：展示独立 needs_me 分组与底部值守入口
  const openedIds: Array<string | undefined> = [];
  const treeWithSummary = TaskFlowSidebar({
    model: emptyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary(),
    onOpenDchatTwin: (id) => openedIds.push(id),
  });
  const entryNodes = walkVTree(
    treeWithSummary,
    (n) => n.props.testID === "task-flow-dchat-twin-entry",
  );
  assert.equal(entryNodes.length, 1);
  assert.ok(extractText(entryNodes[0]).includes("✦ 个人数字分身 · 值守中"));
  assert.equal(
    extractText(
      walkVTree(treeWithSummary, (n) => n.props.testID === "task-flow-dchat-twin-badge")[0],
    ),
    "3",
  );

  const urgentNodes = walkVTree(
    treeWithSummary,
    (n) => n.props.testID === "task-flow-dchat-urgent-dc-1001",
  );
  assert.equal(urgentNodes.length, 1);
  // P2-1 回归：仅有 D-Chat 待拍板项时不再叠加“暂无进行中的研发任务”空态
  assert.equal(
    walkVTree(treeWithSummary, (n) => n.props.testID === "task-flow-empty-state").length,
    0,
  );
  const urgentText = extractText(urgentNodes[0]);
  assert.ok(urgentText.includes("DChat"));
  assert.ok(urgentText.includes("L1"));
  assert.ok(urgentText.includes("BAOX-1098"));

  (urgentNodes[0]!.props.onPress as () => void)();
  (entryNodes[0]!.props.onPress as () => void)();
  assert.deepEqual(openedIds, ["dc-1001", undefined]);

  // 5d. 既有 needs_me 含 RD 卡片时：D-Chat 高优项排在顶部且计入分组徽标总数
  const rdModel = buildTaskFlowModel({
    workspaces: [
      {
        id: "ws-rd-1",
        hostId: "host-local",
        name: "ws-rd-1",
        title: "需求待审批",
        kind: "worktree",
        branch: "feat/x",
        indicator: "needs_input",
      },
    ],
    agentsByWorkspaceKey: new Map([
      [
        "host-local:ws-rd-1",
        [
          {
            id: "ag-rd-1",
            hostId: "host-local",
            workspaceId: "ws-rd-1",
            status: "idle",
            title: "等待审批会话",
            requiresAttention: true,
            attentionReason: "permission",
          },
        ],
      ],
    ]),
    multiRepoByWorkspaceKey: new Map(),
    nowMs: NOW_MS,
  });
  const treeMerged = TaskFlowSidebar({
    model: rdModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary(),
    onOpenDchatTwin: () => {},
  });
  const needsMeGroup = walkVTree(
    treeMerged,
    (n) => n.props.testID === "task-flow-group-needs_me",
  );
  assert.equal(needsMeGroup.length, 1);
  const groupCards = walkVTree(
    needsMeGroup[0],
    (n) =>
      typeof n.props.testID === "string" &&
      (n.props.testID.startsWith("task-flow-dchat-urgent-") ||
        n.props.testID.startsWith("task-flow-card-")),
  );
  assert.deepEqual(
    groupCards.map((c) => c.props.testID),
    ["task-flow-dchat-urgent-dc-1001", "task-flow-card-ws-rd-1"],
  );

  // 5e. 过期摘要：提示「待刷新」
  const treeStale = TaskFlowSidebar({
    model: emptyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary({ stale: true }),
  });
  const staleEntry = walkVTree(
    treeStale,
    (n) => n.props.testID === "task-flow-dchat-twin-entry",
  )[0];
  assert.ok(extractText(staleEntry).includes("待刷新"));
  assert.ok(
    extractText(
      walkVTree(treeStale, (n) => n.props.testID === "task-flow-dchat-urgent-dc-1001")[0],
    ).includes("待刷新"),
  );

  // 5f. P1-2 回归：有 ai_working 研发任务、needs_me 无 RD 卡片且有 1 条 D-Chat 高优项时，仅渲染 1 次
  const aiWorkingOnlyModel = buildTaskFlowModel({
    workspaces: [
      {
        id: "ws-working-1",
        hostId: "host-local",
        name: "ws-working-1",
        title: "后台开发任务",
        kind: "worktree",
        branch: "feat/working",
        indicator: "running",
      },
    ],
    agentsByWorkspaceKey: new Map([
      [
        "host-local:ws-working-1",
        [
          {
            id: "ag-working-1",
            hostId: "host-local",
            workspaceId: "ws-working-1",
            status: "running",
            title: "实现中会话",
          },
        ],
      ],
    ]),
    multiRepoByWorkspaceKey: new Map(),
    nowMs: NOW_MS,
  });
  assert.equal(
    aiWorkingOnlyModel.rdGroups.find((g) => g.key === "needs_me")?.items.length ?? 0,
    0,
  );
  const treeWorkingAndDchat = TaskFlowSidebar({
    model: aiWorkingOnlyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary(),
    onOpenDchatTwin: () => {},
  });
  assert.equal(
    walkVTree(treeWorkingAndDchat, (n) => n.props.testID === "task-flow-group-needs_me").length,
    1,
  );
  assert.equal(
    walkVTree(treeWorkingAndDchat, (n) => n.props.testID === "task-flow-group-ai_working").length,
    1,
  );
  assert.equal(
    walkVTree(treeWorkingAndDchat, (n) => n.props.testID === "task-flow-dchat-urgent-dc-1001")
      .length,
    1,
  );
  assert.equal(
    walkVTree(treeWorkingAndDchat, (n) => n.props.testID === "task-flow-empty-state").length,
    0,
  );
});

test("7. P1-3 回归：index.client.tsx 原生路径透传 onOpenDchatTwin 并安全调用 openScreen，Web 保留 URL 分支", async (t) => {
  const stubDir = await fs.mkdtemp(path.join(os.tmpdir(), "dchat-twin-client-entry-"));
  const writeStub = async (name: string, body: string) => {
    await fs.writeFile(path.join(stubDir, name), body, "utf8");
  };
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
    "noop-component.mjs",
    `
    const Comp = () => null;
    export const MultiRepoChangesPanel = Comp;
    export const RepoSetsScreen = Comp;
    export const BotConfigScreen = Comp;
    export const CreateWorkspaceScreen = Comp;
    export const PlanningChatBar = Comp;
    export const PlanningComposerStatusPill = Comp;
    export const MultiRepoSidebar = Comp;
    export const navigateAndDismiss = (fn, dismiss, layout) => {
      fn();
      if (layout?.platform !== "web" || layout?.compact === true) dismiss?.();
    };
    export const registerMultiRepoHeaderButtons = () => () => {};
    export const toHostScopedKey = (h, id) => h + ":" + id;
    export const getUiStoreSnapshot = () => ({ focusedRepoByWorkspace: {} });
    export const setFocusedRepo = () => {};
  `,
  );
  const hooks = module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
        return { url: `file://${stubDir}/jsx.mjs`, shortCircuit: true };
      }
      if (
        specifier === "./client/changes/MultiRepoChangesPanel" ||
        specifier === "./client/changes/header-button" ||
        specifier === "./client/settings/RepoSetsScreen" ||
        specifier === "./client/sidebar/sidebar-model" ||
        specifier === "./client/store/ui-store" ||
        specifier === "./client/sidebar/MultiRepoSidebar" ||
        specifier === "./client/bots/BotConfigScreen" ||
        specifier === "./client/wizard/CreateWorkspaceScreen" ||
        specifier === "./client/wizard/PlanningChatBar"
      ) {
        return { url: `file://${stubDir}/noop-component.mjs`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  const g = globalThis as { document?: unknown; window?: unknown };
  const prevDoc = g.document;
  const prevWin = g.window;
  t.after(async () => {
    hooks.deregister();
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
    await fs.rm(stubDir, { recursive: true, force: true });
  });

  const entryMod = await import("../index.client");
  type SidebarViewFn = (props: Record<string, unknown>) => VNode;
  let capturedView: SidebarViewFn | null = null;
  const openScreenCalls: Array<Record<string, unknown>> = [];
  let rejectPluginIdOnce = false;

  const fakeClient = {
    addSettingsScreen: () => () => {},
    addScreen: () => () => {},
    addSidebarView: (def: { Component: SidebarViewFn }) => {
      capturedView = def.Component;
      return () => {};
    },
    addCommandCenterItem: () => () => {},
    addWorkspacePanel: () => () => {},
    openScreen: (input: Record<string, unknown>) => {
      if (rejectPluginIdOnce && "pluginId" in input) {
        rejectPluginIdOnce = false;
        throw new Error("pluginId unsupported");
      }
      openScreenCalls.push(input);
    },
  };
  entryMod.default(fakeClient as never);
  assert.ok(capturedView);

  // 原生无 DOM 场景：透传 onOpenDchatTwin，调用 openScreen 打开 melos-hub / melos-board
  const nativeNode = (capturedView as SidebarViewFn)({
    theme: {},
    layout: { platform: "android", compact: true },
    active: { workspace: null, agent: null },
    navigation: {
      openWorkspace: () => {},
      openAgent: () => {},
      openTerminal: () => {},
      openProject: () => {},
    },
    dismiss: () => {},
  });
  const nativeCb = nativeNode.props.onOpenDchatTwin as ((id?: string) => void) | undefined;
  assert.equal(typeof nativeCb, "function");
  nativeCb!("dc-native-1");
  assert.deepEqual(openScreenCalls, [
    {
      pluginId: "melos-hub",
      screenId: "melos-board",
      params: { tab: "tasks", track: "dchat", dchatItemId: "dc-native-1" },
    },
  ]);

  // 宿主拒绝 pluginId 字段时回退至 screenId + params
  rejectPluginIdOnce = true;
  nativeCb!("dc-native-2");
  assert.deepEqual(openScreenCalls[1], {
    screenId: "melos-board",
    params: { tab: "tasks", track: "dchat", dchatItemId: "dc-native-2" },
  });

  // Web DOM 场景：不覆盖 Web 跨插件 URL 分支
  g.document = {};
  g.window = {};
  const webNode = (capturedView as SidebarViewFn)({
    theme: {},
    layout: { platform: "web", compact: false },
    active: { workspace: null, agent: null },
    navigation: {
      openWorkspace: () => {},
      openAgent: () => {},
      openTerminal: () => {},
      openProject: () => {},
    },
    dismiss: () => {},
  });
  assert.equal(webNode.props.onOpenDchatTwin, undefined);
});

test("6. 服务端与客户端关键接线静态守卫（零 HTML DOM + fail-open + 跨插件握手）", async () => {
  const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const serverSrc = await fs.readFile(path.join(pluginRoot, "index.server.ts"), "utf8");
  const sidebarSrc = await fs.readFile(
    path.join(pluginRoot, "client", "sidebar", "MultiRepoSidebar.tsx"),
    "utf8",
  );
  const readerSrc = await fs.readFile(
    path.join(pluginRoot, "server", "dchat-twin-summary-reader.ts"),
    "utf8",
  );

  assert.match(serverSrc, /handleRpc\(\s*getDchatTwinSidebarSummaryRpc/);
  assert.match(readerSrc, /lstatSync\(/);
  assert.match(readerSrc, /O_NOFOLLOW/);
  assert.match(readerSrc, /SAFE_DCHAT_ITEM_ID_RE/);
  assert.match(sidebarSrc, /useRpc\(\s*getDchatTwinSidebarSummaryRpc\s*\)/);
  assert.match(sidebarSrc, /enabled:\s*uiState\.sidebarViewMode === "tasks"/);
  assert.match(sidebarSrc, /staleTime:\s*30_000/);
  assert.match(sidebarSrc, /refetchInterval:\s*uiState\.sidebarViewMode === "tasks"\s*\?\s*30_000\s*:\s*false/);
  assert.match(sidebarSrc, /dchatTwinSummary=\{dchatTwinSummaryQuery\.data \?\? null\}/);
  assert.match(sidebarSrc, /writePendingDchatTwinNav\(g,\s*dchatItemId\)/);
  assert.match(sidebarSrc, /handleSelectExternalNavItem\(workHubNavItem\)/);
  assert.match(sidebarSrc, /dispatchDchatTwinNavEvent\(g\)/);
  assert.match(sidebarSrc, /clearPendingDchatTwinNav\(g\)/);
});

test("8. BUG-2 回归：5 平台真实审批 ID 全链路放行，注入字符与超长 ID 严格拦截", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dchat-twin-bug2-ids-"));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const validIds = [
    "approver:rds:base.xiaojukeji.com:ddl:1557500",
    "approver:rds:base.intra.didiglobal.com:ddl:1016620",
    "approver:apollo:/conf/5/5687/6925/824026?regionId=30980:msg:AAABophZfO8AAAABAAHs7AACh4gAAAAAAAAI5A==",
    "approver:apollo:/conf/1/23929/33219/1635335/publish/41509",
    "approver:apollo:/conf/1/23929/33219/1635337/publish/41509",
    "approver:apollo:/conf/1/23929/33219/1637635/publish/41509",
    "approver:oe_cr:55501",
    "approver:odin_approve:1001?env=pre&x=a+b%20c",
    "approver:odin_dc:2002",
  ];
  const invalidIds = [
    "bad id with space",
    "bad\nid",
    "bad\x00id",
    'bad"quote',
    "bad'quote",
    "bad<tag>",
    "bad\\slash",
    `approver:apollo:/${"a".repeat(250)}`,
  ];

  // 输入长度超过 schema max(256) 的条目单独验证整体/单项拒绝；其余非法字符单项丢弃不影响合法项
  const summaryFile = path.join(dir, "all-platforms.json");
  const mixedItems = [
    ...validIds.map((id, idx) => ({
      id,
      title: `审批项 ${idx}`,
      senderName: `${1000 + idx}`,
      channelType: "dm" as const,
      kind: "approval",
      level: "L2" as const,
      linkedIssueIdentifier: null,
      updatedAt: NOW_ISO,
    })),
    ...invalidIds.slice(0, -1).map((id) => ({
      id,
      title: "非法注入项",
      senderName: "bad",
      channelType: "dm" as const,
      kind: "approval",
      level: "L2" as const,
      linkedIssueIdentifier: null,
      updatedAt: NOW_ISO,
    })),
  ];
  await fs.writeFile(
    summaryFile,
    JSON.stringify(makeValidPayload({ pendingCount: validIds.length, urgentItems: mixedItems })),
    "utf8",
  );
  const parsed = readDchatTwinSidebarSummary({ filePath: summaryFile, nowMs: NOW_MS });
  assert.ok(parsed);
  assert.deepEqual(
    parsed.urgentItems.map((i) => i.id),
    validIds,
  );
  assert.equal(DchatTwinSidebarSummaryOutputSchema.safeParse(parsed).success, true);

  // [P1-B1] 单条超 256 字符 ID 不拖垮整份摘要，仅丢弃该坏项（输出仍符合 OutputSchema）
  const overLenFile = path.join(dir, "over-len.json");
  await fs.writeFile(
    overLenFile,
    JSON.stringify(
      makeValidPayload({
        urgentItems: [
          {
            id: invalidIds[invalidIds.length - 1],
            title: "超长 ID",
            senderName: "bad",
            channelType: "dm",
            kind: "approval",
            level: "L2",
            updatedAt: NOW_ISO,
          },
        ],
      }),
    ),
    "utf8",
  );
  const overLenParsed = readDchatTwinSidebarSummary({ filePath: overLenFile, nowMs: NOW_MS });
  assert.ok(overLenParsed);
  assert.deepEqual(overLenParsed.urgentItems, []);
  assert.equal(DchatTwinSidebarSummaryOutputSchema.safeParse(overLenParsed).success, true);

  // [P1-B1 + P2-B3] 混合样本：合法项 A + 257 字符超长 ID + 纯空白 ID + 首尾带 \n/\t ID → 不返回 null，精准保留 A、丢弃 3 类坏项
  const validItemAId = "approver:rds:base.xiaojukeji.com:ddl:1557500";
  const mixedBadIdFile = path.join(dir, "mixed-bad-ids.json");
  await fs.writeFile(
    mixedBadIdFile,
    JSON.stringify(
      makeValidPayload({
        pendingCount: 1,
        urgentItems: [
          {
            id: validItemAId,
            title: "合法项 A",
            senderName: "747282",
            channelType: "dm",
            kind: "approval",
            level: "L2",
            updatedAt: NOW_ISO,
          },
          {
            id: "x".repeat(257),
            title: "257 字符超长坏项",
            senderName: "bad1",
            channelType: "dm",
            kind: "approval",
            level: "L2",
            updatedAt: NOW_ISO,
          },
          {
            id: "   \t\n  ",
            title: "纯空白坏项",
            senderName: "bad2",
            channelType: "dm",
            kind: "approval",
            level: "L2",
            updatedAt: NOW_ISO,
          },
          {
            id: `\n${validItemAId}\t`,
            title: "首尾带换行与制表符坏项",
            senderName: "bad3",
            channelType: "dm",
            kind: "approval",
            level: "L2",
            updatedAt: NOW_ISO,
          },
        ],
      }),
    ),
    "utf8",
  );
  const mixedBadParsed = readDchatTwinSidebarSummary({ filePath: mixedBadIdFile, nowMs: NOW_MS });
  assert.ok(mixedBadParsed);
  assert.deepEqual(
    mixedBadParsed.urgentItems.map((i) => i.id),
    [validItemAId],
  );
  assert.equal(DchatTwinSidebarSummaryOutputSchema.safeParse(mixedBadParsed).success, true);

  // buildDchatTwinScreenParams 与 buildDchatTwinSurfaceUrl 透传与编解码核验
  const apolloId = validIds[2]!;
  assert.deepEqual(buildDchatTwinScreenParams(apolloId), {
    tab: "tasks",
    track: "dchat",
    dchatItemId: apolloId,
  });
  const encodedUrl = buildDchatTwinSurfaceUrl("/h/srv_1/workspaces/ws_1", apolloId);
  assert.ok(encodedUrl);
  const parsedUrl = new URL(encodedUrl, "http://local.test");
  assert.equal(parsedUrl.searchParams.get("tab"), "tasks");
  assert.equal(parsedUrl.searchParams.get("track"), "dchat");
  assert.equal(parsedUrl.searchParams.get("dchatItemId"), apolloId);

  // 非法 ID 不得进入 screenParams / URL
  assert.deepEqual(buildDchatTwinScreenParams("bad<script>id"), {
    tab: "tasks",
    track: "dchat",
  });
});

test("9. BUG-1/BUG-3 回归：跨插件一次性意图握手与侧栏卡片单号/发件人去重渲染", async (t) => {
  // 9a. 跨插件意图写入、事件派发、非法 ID 净化与清除
  const fakeGlobal: Record<string, unknown> = {};
  const dispatched: string[] = [];
  class FakeEvent {
    readonly type: string;
    constructor(type: string) {
      this.type = type;
    }
  }
  fakeGlobal.Event = FakeEvent;
  fakeGlobal.dispatchEvent = (ev: unknown) => {
    dispatched.push((ev as FakeEvent).type);
    return true;
  };
  const apolloId =
    "approver:apollo:/conf/5/5687/6925/824026?regionId=30980:msg:AAABophZfO8AAAABAAHs7AACh4gAAAAAAAAI5A==";
  writePendingDchatTwinNav(fakeGlobal, apolloId, NOW_MS);
  assert.deepEqual(fakeGlobal[DCHAT_TWIN_PENDING_NAV_KEY], {
    track: "dchat",
    dchatItemId: apolloId,
    createdAt: NOW_MS,
  });
  dispatchDchatTwinNavEvent(fakeGlobal as { dispatchEvent: (ev: unknown) => boolean; Event: new (type: string) => unknown });
  assert.deepEqual(dispatched, [DCHAT_TWIN_NAV_EVENT_NAME]);
  clearPendingDchatTwinNav(fakeGlobal);
  assert.equal(fakeGlobal[DCHAT_TWIN_PENDING_NAV_KEY], undefined);

  // 无 dchatItemId 或非法 dchatItemId 仅写 track=dchat
  writePendingDchatTwinNav(fakeGlobal, "bad\nid", NOW_MS);
  assert.deepEqual(fakeGlobal[DCHAT_TWIN_PENDING_NAV_KEY], {
    track: "dchat",
    createdAt: NOW_MS,
  });

  // 9b. 单号提取：Apollo 取 configId（区分同 publishId 41509 的 3 条审批）
  const realUrgentItems = [
    {
      id: "approver:rds:base.xiaojukeji.com:ddl:1557500",
      title: "RDS 数据库审核 · 需人工拍板",
      senderName: "747282",
      channelType: "dm" as const,
      kind: "approval",
      level: "L2" as const,
      updatedAt: NOW_ISO,
    },
    {
      id: "approver:apollo:/conf/5/5687/6925/824026?regionId=30980:msg:AAABophZfO8AAAABAAHs7AACh4gAAAAAAAAI5A==",
      title: "Apollo 配置审批 · 需人工拍板",
      senderName: "165768",
      channelType: "dm" as const,
      kind: "approval",
      level: "L2" as const,
      updatedAt: NOW_ISO,
    },
    {
      id: "approver:apollo:/conf/1/23929/33219/1635335/publish/41509",
      title: "Apollo 配置审批 · 需人工拍板",
      senderName: "30275",
      channelType: "dm" as const,
      kind: "approval",
      level: "L2" as const,
      updatedAt: NOW_ISO,
    },
    {
      id: "approver:apollo:/conf/1/23929/33219/1635337/publish/41509",
      title: "Apollo 配置审批 · 需人工拍板",
      senderName: "30275",
      channelType: "dm" as const,
      kind: "approval",
      level: "L2" as const,
      updatedAt: NOW_ISO,
    },
    {
      id: "approver:apollo:/conf/1/23929/33219/1637635/publish/41509",
      title: "Apollo 配置审批 · 需人工拍板",
      senderName: "30275",
      channelType: "dm" as const,
      kind: "approval",
      level: "L2" as const,
      updatedAt: NOW_ISO,
    },
    {
      id: "approver:rds:base.intra.didiglobal.com:ddl:1016620",
      title: "RDS 数据库审核 · 需人工拍板",
      senderName: "503601",
      channelType: "dm" as const,
      kind: "approval",
      level: "L2" as const,
      updatedAt: NOW_ISO,
    },
    {
      id: "dc:vc1:msg1",
      title: "无工单无单号普通消息",
      senderName: "赵工",
      channelType: "dm" as const,
      kind: "message",
      level: "L2" as const,
      updatedAt: NOW_ISO,
    },
  ];
  assert.deepEqual(
    realUrgentItems.map((it) => extractDchatUrgentDisplayRef(it)),
    ["#1557500", "#824026", "#1635335", "#1635337", "#1637635", "#1016620", null],
  );
  assert.deepEqual(
    filterDchatTwinUrgentItems(realUrgentItems, "824026").map((i) => i.id),
    [realUrgentItems[1]!.id],
  );

  // 9c. TaskFlowSidebar 渲染断言：每张卡仅 1 次 L2，且展示发件人与单号区分
  const stubDir = await fs.mkdtemp(path.join(os.tmpdir(), "dchat-twin-bug3-stubs-"));
  const writeStub = async (name: string, body: string) => {
    await fs.writeFile(path.join(stubDir, name), body, "utf8");
  };
  await writeStub(
    "react.mjs",
    `
    export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];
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
    export const Platform = { get OS() { return globalThis.__PASEO_TEST_PLATFORM_OS__ ?? "web"; } };
    export const Linking = { async openURL(url) { globalThis.__PASEO_TEST_OPENED_URLS__?.push(url); } };
    export const View = "View";
    export const Text = "Text";
    export const Pressable = "Pressable";
    export const ScrollView = "ScrollView";
    export const TextInput = "TextInput";
    export const StyleSheet = { create: (s) => s, hairlineWidth: 1 };
    export const Animated = { Value: class { constructor(v) { this.v = v; } interpolate() { return 0; } }, View: "AnimatedView", loop: () => ({ start() {}, stop() {} }), timing: () => ({}) };
    export const Easing = { linear: () => 0 };
  `,
  );
  await writeStub("ui.mjs", `export const Icon = "Icon"; export const TextInput = "TextInput";`);
  const hooks = module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react") return { url: `file://${stubDir}/react.mjs`, shortCircuit: true };
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
        return { url: `file://${stubDir}/jsx.mjs`, shortCircuit: true };
      }
      if (specifier === "react-native") return { url: `file://${stubDir}/rn.mjs`, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client/ui") {
        return { url: `file://${stubDir}/ui.mjs`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(async () => {
    hooks.deregister();
    await fs.rm(stubDir, { recursive: true, force: true });
  });

  const { TaskFlowSidebar } = await import("../client/sidebar/TaskFlowSidebar");
  const { createAtriumPalette } = await import("../client/sidebar/atrium-primitives");
  const palette = createAtriumPalette({
    surface0: "#ffffff",
    surface1: "#f9fafb",
    surface2: "#f3f4f6",
    border: "#e5e7eb",
    foreground: "#111827",
    foregroundMuted: "#6b7280",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  });
  const emptyModel: TaskFlowModel = buildTaskFlowModel({
    workspaces: [],
    agentsByWorkspaceKey: new Map(),
    multiRepoByWorkspaceKey: new Map(),
    nowMs: NOW_MS,
  });
  const tree = TaskFlowSidebar({
    model: emptyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary({ pendingCount: realUrgentItems.length, urgentItems: realUrgentItems }),
    onOpenDchatTwin: () => {},
  });

  const expectedLabels: Array<[string, string | null, string]> = [
    [realUrgentItems[0]!.id, "#1557500", "747282"],
    [realUrgentItems[1]!.id, "#824026", "165768"],
    [realUrgentItems[2]!.id, "#1635335", "30275"],
    [realUrgentItems[3]!.id, "#1635337", "30275"],
    [realUrgentItems[4]!.id, "#1637635", "30275"],
    [realUrgentItems[5]!.id, "#1016620", "503601"],
    [realUrgentItems[6]!.id, null, "赵工"],
  ];
  for (const [id, ref, sender] of expectedLabels) {
    const cardNode = walkVTree(tree, (n) => n.props.testID === `task-flow-dchat-urgent-${id}`)[0];
    assert.ok(cardNode, `missing card ${id}`);
    const text = extractText(cardNode);
    const l2Matches = text.match(/L2/g) ?? [];
    assert.equal(l2Matches.length, 1, `expected single L2 on ${id}, got: ${text}`);
    assert.ok(text.includes(sender), `missing sender ${sender} on ${id}: ${text}`);
    if (ref) {
      assert.ok(text.includes(ref), `missing ref ${ref} on ${id}: ${text}`);
    }
  }
});

test("10. [P2-S2] 普通点击外部入口主动清理残留意图槽，直达分支保留意图并传递失败信号", async (t) => {
  const stubDir = await fs.mkdtemp(path.join(os.tmpdir(), "dchat-twin-s2-stubs-"));
  const writeStub = async (name: string, body: string) => {
    await fs.writeFile(path.join(stubDir, name), body, "utf8");
  };
  await writeStub(
    "react.mjs",
    `
    export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];
    export const useMemo = (fn) => fn();
    export const useCallback = (fn) => fn;
    export const useEffect = () => {};
    export const useLayoutEffect = () => {};
    export const useRef = (v) => ({ current: v });
    export const useId = () => "stub-id";
    export const memo = (c) => c;
    export const forwardRef = (c) => c;
    export const createContext = (v) => ({ Provider: ({ children }) => children, Consumer: () => null, _v: v });
    export const useContext = (ctx) => ctx?._v;
    export const Fragment = Symbol.for("react.fragment");
    export default { useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef, useId, memo, forwardRef, createContext, useContext, Fragment };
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
    "rq.mjs",
    `
    export const useQuery = () => ({ data: undefined, isLoading: false, refetch: async () => ({}) });
    export const useQueryClient = () => ({ invalidateQueries: async () => {} });
    export const useMutation = () => ({ mutateAsync: async () => ({}), isPending: false });
  `,
  );
  await writeStub(
    "client.mjs",
    `
    export const usePaseo = () => ({});
    export const useRpc = () => async () => ({});
    export const useSubscription = () => {};
    export const useSafeHosts = () => [];
    export const useHosts = () => [];
    export const useWorkspaces = () => [];
    export const useAgents = () => [];
  `,
  );
  await writeStub(
    "ui.mjs",
    `
    export const Icon = "Icon";
    export const Modal = Object.assign(() => null, { Content: () => null });
    export const ScrollView = "ScrollView";
    export const TextInput = "TextInput";
    export const useToast = () => ({ show: () => {}, error: () => {}, success: () => {} });
  `,
  );
  await writeStub(
    "rn.mjs",
    `
    export const Platform = { get OS() { return globalThis.__PASEO_TEST_PLATFORM_OS__ ?? "web"; } };
    export const Linking = { async openURL(url) { globalThis.__PASEO_TEST_OPENED_URLS__?.push(url); } };
    export const View = "View";
    export const Text = "Text";
    export const Pressable = "Pressable";
    export const ScrollView = "ScrollView";
    export const TextInput = "TextInput";
    export const StyleSheet = { create: (s) => s, hairlineWidth: 1 };
    export const Animated = { Value: class { constructor(v) { this.v = v; } interpolate() { return 0; } }, View: "AnimatedView", loop: () => ({ start() {}, stop() {} }), timing: () => ({}) };
    export const Easing = { linear: () => 0 };
  `,
  );
  const hooks = module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react") return { url: `file://${stubDir}/react.mjs`, shortCircuit: true };
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
        return { url: `file://${stubDir}/jsx.mjs`, shortCircuit: true };
      }
      if (specifier === "react-native") return { url: `file://${stubDir}/rn.mjs`, shortCircuit: true };
      if (specifier === "@tanstack/react-query") {
        return { url: `file://${stubDir}/rq.mjs`, shortCircuit: true };
      }
      if (specifier === "@getpaseo/plugin/client") {
        return { url: `file://${stubDir}/client.mjs`, shortCircuit: true };
      }
      if (specifier === "@getpaseo/plugin/client/ui") {
        return { url: `file://${stubDir}/ui.mjs`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(async () => {
    hooks.deregister();
    await fs.rm(stubDir, { recursive: true, force: true });
  });

  const { runExternalNavSelection } = await import("../client/sidebar/MultiRepoSidebar");

  // 1) 普通点击外部入口：触发点击前必须清掉残留的 __paseoDchatTwinPendingNav
  const fakeGlobal: Record<string, unknown> = {};
  writePendingDchatTwinNav(fakeGlobal, "dc-stale-1", NOW_MS);
  const order: string[] = [];
  const okOrdinary = runExternalNavSelection(
    {
      id: "work-hub",
      triggerClick: () => {
        order.push(
          fakeGlobal[DCHAT_TWIN_PENDING_NAV_KEY] === undefined ? "clicked-after-clear" : "stale-present",
        );
      },
    },
    {
      preservePendingDchatNav: false,
      hostGlobal: fakeGlobal,
      onActivate: () => order.push("activate"),
      onRescan: () => order.push("rescan"),
    },
  );
  assert.equal(okOrdinary, true);
  assert.equal(fakeGlobal[DCHAT_TWIN_PENDING_NAV_KEY], undefined);
  assert.deepEqual(order, ["activate", "clicked-after-clear", "rescan"]);

  // 2) 直达分支：preservePendingDchatNav=true 保留意图；triggerClick 返回 false 时向上暴露失败
  writePendingDchatTwinNav(fakeGlobal, "dc-direct-2", NOW_MS);
  const okDirectFail = runExternalNavSelection(
    {
      id: "work-hub",
      triggerClick: (() => false) as unknown as () => void,
    },
    {
      preservePendingDchatNav: true,
      hostGlobal: fakeGlobal,
      onActivate: () => {},
    },
  );
  assert.equal(okDirectFail, false);
  assert.deepEqual(fakeGlobal[DCHAT_TWIN_PENDING_NAV_KEY], {
    track: "dchat",
    dchatItemId: "dc-direct-2",
    createdAt: NOW_MS,
  });

  // 3) 静态接线守卫：handleOpenDchatTwin 内使用 preserve=true 并在 hasWebDomAccess 兜底失败后不再裸重试
  const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const sidebarSrc = await fs.readFile(
    path.join(pluginRoot, "client", "sidebar", "MultiRepoSidebar.tsx"),
    "utf8",
  );
  assert.match(sidebarSrc, /selectExternalNavItem\(workHubNavItem,\s*true\)/);
  assert.match(sidebarSrc, /if \(!hasWebDomAccess && workHubNavItem\)/);
});
