import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  buildDchatTwinExternalUrl,
  buildDchatTwinScreenParams,
  buildDchatTwinSurfaceUrl,
  buildTaskFlowModel,
  clearPendingDchatTwinNav,
  dispatchDchatTwinNavEvent,
  extractDchatUrgentDisplayRef,
  filterDchatTwinUrgentItems,
  formatDchatRelativeTime,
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

  // V0.4 扩展字段：完整合法值、零值/false 值与 null 归一化
  const v04File = path.join(dir, "v04-summary.json");
  await fs.writeFile(
    v04File,
    JSON.stringify(
      makeValidPayload({
        archivedCount: 12,
        windowDays: 7,
        botBoundLabel: "V0.4 分身底座",
        aiAutoDraftEnabled: true,
        urgentItems: [
          {
            id: "approver:rds:base.xiaojukeji.com:ddl:1557500",
            title: "RDS DDL 审批",
            senderName: "747282",
            channelType: "dm",
            kind: "approval",
            level: "L2",
            linkedIssueIdentifier: null,
            displayRef: "#1557500",
            aiDraftStatus: "ready",
            aiSummary: "已预检 SQL 无删表风险，待人工拍板",
            updatedAt: NOW_ISO,
          },
          {
            id: "dc-null-ext",
            title: "普通消息",
            senderName: "赵工",
            channelType: "group",
            kind: "message",
            level: "L0",
            displayRef: null,
            aiDraftStatus: null,
            aiSummary: null,
            updatedAt: NOW_ISO,
          },
        ],
      }),
    ),
    "utf8",
  );
  const fromV04 = readDchatTwinSidebarSummary({ filePath: v04File, nowMs: NOW_MS });
  assert.ok(fromV04);
  assert.equal(fromV04.version, 1);
  assert.equal(fromV04.archivedCount, 12);
  assert.equal(fromV04.windowDays, 7);
  assert.equal(fromV04.botBoundLabel, "V0.4 分身底座");
  assert.equal(fromV04.aiAutoDraftEnabled, true);
  assert.equal(fromV04.urgentItems[0]?.displayRef, "#1557500");
  assert.equal(fromV04.urgentItems[0]?.aiDraftStatus, "ready");
  assert.equal(fromV04.urgentItems[0]?.aiSummary, "已预检 SQL 无删表风险，待人工拍板");
  assert.equal(Object.hasOwn(fromV04.urgentItems[1]!, "displayRef"), false);
  assert.equal(Object.hasOwn(fromV04.urgentItems[1]!, "aiDraftStatus"), false);
  assert.equal(Object.hasOwn(fromV04.urgentItems[1]!, "aiSummary"), false);
  assert.equal(DchatTwinSidebarSummaryOutputSchema.safeParse(fromV04).success, true);

  // archivedCount=0 与 aiAutoDraftEnabled=false 必须保留而非被真值判断丢弃
  const zeroFalseFile = path.join(dir, "zero-false.json");
  await fs.writeFile(
    zeroFalseFile,
    JSON.stringify(makeValidPayload({ archivedCount: 0, aiAutoDraftEnabled: false })),
    "utf8",
  );
  const fromZeroFalse = readDchatTwinSidebarSummary({ filePath: zeroFalseFile, nowMs: NOW_MS });
  assert.equal(fromZeroFalse?.archivedCount, 0);
  assert.equal(fromZeroFalse?.aiAutoDraftEnabled, false);
  assert.equal(DchatTwinSidebarSummaryOutputSchema.safeParse(fromZeroFalse).success, true);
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

  // V0.4 扩展字段非法取值拒绝（负 archivedCount / 非正 windowDays / 未知 aiDraftStatus）
  const badArchivedFile = path.join(dir, "bad-archived.json");
  await fs.writeFile(
    badArchivedFile,
    JSON.stringify(makeValidPayload({ archivedCount: -1 })),
    "utf8",
  );
  assert.equal(readDchatTwinSidebarSummary({ filePath: badArchivedFile }), null);

  const badWindowFile = path.join(dir, "bad-window.json");
  await fs.writeFile(
    badWindowFile,
    JSON.stringify(makeValidPayload({ windowDays: 0 })),
    "utf8",
  );
  assert.equal(readDchatTwinSidebarSummary({ filePath: badWindowFile }), null);

  const badAiStatusFile = path.join(dir, "bad-ai-status.json");
  await fs.writeFile(
    badAiStatusFile,
    JSON.stringify(
      makeValidPayload({
        urgentItems: [
          {
            id: "dc-bad-ai",
            title: "非法 AI 状态",
            senderName: "赵工",
            channelType: "dm",
            kind: "approval",
            level: "L1",
            aiDraftStatus: "hallucinated",
            updatedAt: NOW_ISO,
          },
        ],
      }),
    ),
    "utf8",
  );
  assert.equal(readDchatTwinSidebarSummary({ filePath: badAiStatusFile }), null);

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
        botBoundLabel: `${"V".repeat(80)} token=botsecret123`,
        urgentItems: [
          {
            id: "dc-safe-1",
            title: "审批 Bearer sk-ant-1234567890abcdef token=xyz999 /Users/alice/.env",
            senderName: "王工 Cookie: SID=abc123",
            channelType: "dm",
            kind: "approval",
            level: "L2",
            linkedIssueIdentifier: "not valid issue/../../etc",
            displayRef: `#1557500 ${"R".repeat(40)}`,
            aiDraftStatus: "ready",
            aiSummary: `研判 Bearer sk-ant-9999999999abcdef /Users/bob/.ssh ${"摘".repeat(140)}`,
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
  assert.equal(serialized.includes("botsecret123"), false);
  assert.equal(serialized.includes("sk-ant-9999999999abcdef"), false);
  assert.equal(serialized.includes("/Users/bob"), false);
  assert.equal(serialized.includes("must-strip"), false);
  assert.ok((cleanResult.botBoundLabel?.length ?? 0) <= 64);
  assert.equal(cleanResult.urgentItems.length, 1);
  assert.equal(cleanResult.urgentItems[0]?.id, "dc-safe-1");
  assert.equal(cleanResult.urgentItems[0]?.linkedIssueIdentifier, undefined);
  assert.ok((cleanResult.urgentItems[0]?.displayRef?.length ?? 0) <= 32);
  assert.ok((cleanResult.urgentItems[0]?.aiSummary?.length ?? 0) <= 120);
  assert.equal(DchatTwinSidebarSummaryOutputSchema.safeParse(cleanResult).success, true);
});

test("4. 纯函数：filterDchatTwinUrgentItems / buildDchatTwinScreenParams / buildDchatTwinSurfaceUrl / buildDchatTwinExternalUrl / formatDchatRelativeTime", () => {
  const items = [
    {
      ...makeSummary().urgentItems[0]!,
      displayRef: "#REF99",
      aiSummary: "无删表风险",
    },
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
    filterDchatTwinUrgentItems(items, "REF99").map((i) => i.id),
    ["dc-1001"],
  );
  assert.deepEqual(
    filterDchatTwinUrgentItems(items, "无删表").map((i) => i.id),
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

  // Paseo 模块 2769 pluginScreenParamsFromRoute 强制要求 param. 前缀 + navSeq
  assert.equal(
    buildDchatTwinSurfaceUrl("/h/srv_1/plugin/paseo-multi-repo/surface/kandev", "dc-42", 1700000001),
    "/h/srv_1/plugin/melos-hub/surface/melos-board?param.tab=tasks&param.track=dchat&param.dchatItemId=dc-42&param.navSeq=1700000001",
  );
  assert.equal(
    buildDchatTwinSurfaceUrl("/h/srv_1/workspaces/ws_1", undefined, 1700000002),
    "/h/srv_1/plugin/melos-hub/surface/melos-board?param.tab=tasks&param.track=dchat&param.navSeq=1700000002",
  );
  assert.equal(buildDchatTwinSurfaceUrl("/no-host-prefix"), null);

  // buildDchatTwinExternalUrl 构造 paseo:// 深链并拒绝非法/缺失 hostId
  assert.equal(
    buildDchatTwinExternalUrl("srv_1", "dc-42", 1700000003),
    "paseo://h/srv_1/plugin/melos-hub/surface/melos-board?param.tab=tasks&param.track=dchat&param.dchatItemId=dc-42&param.navSeq=1700000003",
  );
  assert.equal(buildDchatTwinExternalUrl("", "dc-42", 1), null);
  assert.equal(buildDchatTwinExternalUrl("srv/evil", "dc-42", 1), null);
  assert.equal(buildDchatTwinExternalUrl("srv bad", "dc-42", 1), null);

  // 相对时间中文格式化
  assert.equal(formatDchatRelativeTime(new Date(NOW_MS - 15_000).toISOString(), NOW_MS), "刚刚");
  assert.equal(
    formatDchatRelativeTime(new Date(NOW_MS - 44 * 60_000).toISOString(), NOW_MS),
    "44分钟前",
  );
  assert.equal(
    formatDchatRelativeTime(new Date(NOW_MS - 3 * 3600_000).toISOString(), NOW_MS),
    "3小时前",
  );
  assert.equal(
    formatDchatRelativeTime(new Date(NOW_MS - 2 * 86_400_000).toISOString(), NOW_MS),
    "2天前",
  );
  assert.equal(formatDchatRelativeTime("invalid", NOW_MS), "");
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

  const { TaskFlowSidebar, renderAssistantInbox } = await import("../client/sidebar/TaskFlowSidebar");
  const renderBoth = (props: Parameters<typeof TaskFlowSidebar>[0]) => {
    const tasks = TaskFlowSidebar(props);
    assert.equal(walkVTree(tasks,n => n.props.testID === "task-flow-dchat-twin-card").length, 0);
    return [tasks, renderAssistantInbox(props)];
  };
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
  const treeNull = renderBoth({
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
  const treeIdle = renderBoth({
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

  // 5c. 无 RD 任务但有 D-Chat 高优项与值守中状态：独立分身卡片位于 Bots 卡片之外，研发任务流仍展示空态且不混入 needs_me
  const openedIds: Array<string | undefined> = [];
  const treeWithSummary = renderBoth({
    model: emptyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary({
      archivedCount: 12,
      windowDays: 7,
      botBoundLabel: "V0.4 分身底座",
      aiAutoDraftEnabled: true,
    }),
    onOpenDchatTwin: (id) => openedIds.push(id),
  });
  assert.equal(walkVTree(treeWithSummary,n => n.props.testID === "task-flow-daily-section").length,0);

  const twinCard = walkVTree(
    treeWithSummary,
    (n) => n.props.testID === "task-flow-dchat-twin-card",
  )[0];
  assert.ok(twinCard);
  // 零嵌套 Pressable 检查
  const twinPressables = walkVTree(twinCard, (n) => n.type === "Pressable");
  for (const p of twinPressables) {
    assert.equal(
      walkVTree(p.props.children, (n) => n.type === "Pressable").length,
      0,
      "独立分身卡片内严禁嵌套 Pressable",
    );
  }
  const entryNodes = walkVTree(
    twinCard,
    (n) => n.props.testID === "task-flow-dchat-twin-entry",
  );
  assert.equal(entryNodes.length, 1);
  assert.equal(entryNodes[0].props.accessibilityLabel, "DChat 智能助理，值守中，未处理 3 项");
  assert.ok(extractText(entryNodes[0]).includes("DChat 智能助理 · 值守中"));
  assert.equal(
    extractText(
      walkVTree(twinCard, (n) => n.props.testID === "task-flow-dchat-twin-subtitle")[0],
    ),
    "V0.4 智能助理底座 · 近7天窗 · AI自动预起草",
  );
  assert.equal(
    extractText(
      walkVTree(twinCard, (n) => n.props.testID === "task-flow-dchat-twin-badge")[0],
    ),
    "3",
  );
  const footerNode = walkVTree(
    twinCard,
    (n) => n.props.testID === "task-flow-dchat-twin-footer",
  )[0];
  assert.equal(footerNode, undefined);
  assert.equal(entryNodes[0]!.props.onPress, undefined);
  assert.ok(twinPressables.every(n => String(n.props.testID).startsWith("task-flow-dchat-urgent-")));
  assert.equal(
    extractText(
      walkVTree(twinCard, (n) => n.props.testID === "task-flow-dchat-twin-archived")[0],
    ),
    "已归档 12",
  );

  const urgentNodes = walkVTree(
    twinCard,
    (n) => n.props.testID === "task-flow-dchat-urgent-dc-1001",
  );
  assert.equal(urgentNodes.length, 1);
  // 研发任务流保持纯粹：无研发任务时不出现 fake needs_me，正常展示空态，计数为 0
  assert.equal(
    walkVTree(treeWithSummary, (n) => n.props.testID === "task-flow-group-needs_me").length,
    0,
  );
  assert.equal(
    walkVTree(treeWithSummary, (n) => n.props.testID === "task-flow-empty-state").length,
    1,
  );
  assert.equal(
    extractText(
      walkVTree(treeWithSummary, (n) => n.props.testID === "task-flow-rd-count-badge")[0],
    ),
    "0",
  );
  const urgentText = extractText(urgentNodes[0]);
  assert.ok(urgentText.includes("L1 复核"));
  assert.ok(urgentText.includes("BAOX-1098"));
  assert.ok(urgentText.includes("林工"));
  // 未提供 aiDraftStatus 时严禁伪造 AI 标识
  assert.equal(urgentText.includes("AI"), false);

  (urgentNodes[0]!.props.onPress as () => void)();
  assert.deepEqual(openedIds, ["dc-1001"]);

  // 5d. 既有 needs_me 含 RD 卡片时：D-Chat 高优项不混入 needs_me，研发总数与等我处理数 100% 一致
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
  const treeMerged = renderBoth({
    model: rdModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary({ archivedCount: 0 }),
    onOpenDchatTwin: () => {},
  });
  // archivedCount=0 时不展示「已归档 0」
  assert.equal(
    walkVTree(treeMerged, (n) => n.props.testID === "task-flow-dchat-twin-archived").length,
    0,
  );
  // 缺省 V0.4 配置时优雅回退副标题
  assert.equal(
    extractText(
      walkVTree(treeMerged, (n) => n.props.testID === "task-flow-dchat-twin-subtitle")[0],
    ),
    "私聊值守 · 只读摘要",
  );
  assert.equal(
    extractText(
      walkVTree(treeMerged, (n) => n.props.testID === "task-flow-rd-count-badge")[0],
    ),
    "1",
  );
  const needsMeGroup = walkVTree(
    treeMerged,
    (n) => n.props.testID === "task-flow-group-needs_me",
  );
  assert.equal(needsMeGroup.length, 1);
  assert.equal(
    extractText(
      walkVTree(needsMeGroup[0], (n) => n.props.testID === "task-flow-group-toggle-needs_me")[0],
    ).includes("1"),
    true,
  );
  const groupCards = walkVTree(
    needsMeGroup[0],
    (n) =>
      typeof n.props.testID === "string" &&
      (n.props.testID.startsWith("task-flow-dchat-urgent-") ||
        n.props.testID.startsWith("task-flow-card-")),
  );
  assert.deepEqual(
    groupCards.map((c) => c.props.testID),
    ["task-flow-card-ws-rd-1"],
  );

  // 5e. 过期摘要 / 非 listening 摘要状态文案
  const treeStale = renderBoth({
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
  assert.ok(extractText(staleEntry).includes("智能助理 · 待刷新"));
  assert.ok(
    extractText(
      walkVTree(treeStale, (n) => n.props.testID === "task-flow-dchat-urgent-dc-1001")[0],
    ).includes("待刷新"),
  );
  assert.equal(walkVTree(treeStale, n => n.props.testID === "task-flow-dchat-twin-badge").length, 0);
  const treePaused = renderBoth({
    model: emptyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary({ listening: false, pendingCount: 1 }),
  });
  assert.ok(
    extractText(
      walkVTree(treePaused, (n) => n.props.testID === "task-flow-dchat-twin-entry")[0],
    ).includes("智能助理 · 未值守"),
  );

  // 5f. 有 ai_working 研发任务、needs_me 无 RD 卡片且有 D-Chat 高优项时：needs_me 不出现，D-Chat 仅渲染在独立分身卡内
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
  const treeWorkingAndDchat = renderBoth({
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
    0,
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

  // 5g. AI 状态微标真实渲染且 idle/缺省绝不伪造 AI 标识；标题含单号不重复追加
  const treeAiStates = renderBoth({
    model: emptyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary({
      pendingCount: 3,
      urgentItems: [
        {
          id: "approver:rds:base.xiaojukeji.com:ddl:1557500",
          title: "#1557500 RDS 变更审批",
          senderName: "747282",
          channelType: "dm",
          kind: "approval",
          level: "L2",
          displayRef: "#1557500",
          aiDraftStatus: "ready",
          updatedAt: NOW_ISO,
        },
        {
          id: "dc-gen",
          title: "配置变更核验",
          senderName: "李工",
          channelType: "dm",
          kind: "approval",
          level: "L1",
          aiDraftStatus: "generating",
          updatedAt: NOW_ISO,
        },
        {
          id: "dc-fail",
          title: "发布单提醒",
          senderName: "王工",
          channelType: "group",
          kind: "message",
          level: "L0",
          aiDraftStatus: "failed",
          updatedAt: NOW_ISO,
        },
      ],
    }),
  });
  const readyCard = walkVTree(
    treeAiStates,
    (n) => n.props.testID === "task-flow-dchat-urgent-approver:rds:base.xiaojukeji.com:ddl:1557500",
  )[0];
  assert.equal((extractText(readyCard).match(/#1557500/g) ?? []).length, 1);
  assert.equal(
    extractText(
      walkVTree(
        readyCard,
        (n) =>
          n.props.testID ===
          "task-flow-dchat-urgent-ai-approver:rds:base.xiaojukeji.com:ddl:1557500",
      )[0],
    ),
    "✦ AI已研判",
  );
  assert.equal(
    extractText(
      walkVTree(treeAiStates, (n) => n.props.testID === "task-flow-dchat-urgent-ai-dc-gen")[0],
    ),
    "⏳ AI起草中",
  );
  assert.equal(
    extractText(
      walkVTree(treeAiStates, (n) => n.props.testID === "task-flow-dchat-urgent-ai-dc-fail")[0],
    ),
    "⚠ 待重试",
  );

  const treeIdleAi = renderBoth({
    model: emptyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary({
      pendingCount: 1,
      urgentItems: [
        {
          id: "dc-idle-ai",
          title: "普通待办消息",
          senderName: "赵工",
          channelType: "dm",
          kind: "message",
          level: "L0",
          aiDraftStatus: "idle",
          updatedAt: NOW_ISO,
        },
      ],
    }),
  });
  assert.equal(
    walkVTree(treeIdleAi, (n) => n.props.testID === "task-flow-dchat-urgent-ai-dc-idle-ai").length,
    0,
  );
  assert.equal(
    extractText(
      walkVTree(treeIdleAi, (n) => n.props.testID === "task-flow-dchat-urgent-dc-idle-ai")[0],
    ).includes("AI"),
    false,
  );
});

test("7. P0 回归：index.client.tsx openDchatTwinScreen 走 openExternalUrl(paseo://...param.*)，严禁盲调跨插件 openScreen", async (t) => {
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
  const openExternalCalls: string[] = [];
  const openExternalReceivers: unknown[] = [];

  const fakeClient = {
    serverId: "srv_native_1",
    addSettingsScreen: () => () => {},
    addScreen: () => () => {},
    addSidebarView: (def: { Component: SidebarViewFn }) => {
      capturedView = def.Component;
      return () => {};
    },
    addCommandCenterItem: () => () => {},
    addWorkspacePanel: () => () => {},
    openScreen: (input: Record<string, unknown>) => {
      openScreenCalls.push(input);
    },
    async openExternalUrl(this: unknown, url: string) {
      openExternalReceivers.push(this);
      openExternalCalls.push(url);
    },
  };
  entryMod.default(fakeClient as never);
  assert.ok(capturedView);

  // 原生无 DOM 且具备 openExternalUrl：走 paseo://h/<hostId>/...param.*，保留 this=client 并透传 Promise
  const nativeNode = (capturedView as SidebarViewFn)({
    theme: {},
    layout: { platform: "android", compact: true },
    active: { workspace: { hostId: "srv_ws_2" }, agent: null },
    navigation: {
      openWorkspace: () => {},
      openAgent: () => {},
      openTerminal: () => {},
      openProject: () => {},
    },
    dismiss: () => {},
  });
  const nativeCb = nativeNode.props.onOpenDchatTwin as
    | ((id?: string, summaryHost?: string) => Promise<void> | void)
    | undefined;
  assert.equal(typeof nativeCb, "function");
  const nativePromise = nativeCb!("dc-native-1");
  assert.equal(typeof (nativePromise as Promise<void>)?.then, "function");
  await nativePromise;
  assert.equal(openScreenCalls.length, 0);
  assert.equal(openExternalCalls.length, 1);
  assert.equal(openExternalReceivers[0], fakeClient);
  const parsedNative = new URL(openExternalCalls[0]!);
  assert.equal(parsedNative.protocol, "paseo:");
  assert.equal(parsedNative.hostname, "h");
  assert.equal(parsedNative.pathname, "/srv_ws_2/plugin/melos-hub/surface/melos-board");
  assert.equal(parsedNative.searchParams.get("param.tab"), "tasks");
  assert.equal(parsedNative.searchParams.get("param.track"), "dchat");
  assert.equal(parsedNative.searchParams.get("param.dchatItemId"), "dc-native-1");
  assert.ok(parsedNative.searchParams.get("param.navSeq"));

  // 重复点击同一目标且显式传入不同 navSeq 时，生成不同 navSeq 的直达 URL
  const dupUrlA = entryMod.openDchatTwinScreen(fakeClient, "dc-dup-1", {
    hostId: "srv_ws_2",
    navSeq: 1001,
  });
  const dupUrlB = entryMod.openDchatTwinScreen(fakeClient, "dc-dup-1", {
    hostId: "srv_ws_2",
    navSeq: 1002,
  });
  await Promise.all([dupUrlA, dupUrlB]);
  assert.equal(openExternalCalls.length, 3);
  assert.equal(new URL(openExternalCalls[1]!).searchParams.get("param.dchatItemId"), "dc-dup-1");
  assert.equal(new URL(openExternalCalls[2]!).searchParams.get("param.dchatItemId"), "dc-dup-1");
  assert.equal(new URL(openExternalCalls[1]!).searchParams.get("param.navSeq"), "1001");
  assert.equal(new URL(openExternalCalls[2]!).searchParams.get("param.navSeq"), "1002");

  // 直接调用 openDchatTwinScreen：无 openExternalUrl 时抛出且绝不盲调 openScreen
  assert.throws(() =>
    entryMod.openDchatTwinScreen(
      {
        hostId: "srv_native_1",
        openScreen: (input: Record<string, unknown>) => {
          openScreenCalls.push(input);
        },
      },
      "dc-no-ext",
    ),
  );
  assert.equal(openScreenCalls.length, 0);

  // 直接调用 openDchatTwinScreen：缺 hostId 时抛出且不调用 openExternalUrl
  assert.throws(() =>
    entryMod.openDchatTwinScreen(
      {
        openExternalUrl: async (url: string) => {
          openExternalCalls.push(url);
        },
      },
      "dc-no-host",
    ),
  );
  assert.equal(openExternalCalls.length, 3);

  // 摘要来自插件所在主机，查看其他主机的研发会话不能改变待办目标。
  await nativeCb!(undefined, "summary-host");
  const all = new URL(openExternalCalls[3]!);
  assert.equal(all.pathname, "/summary-host/plugin/melos-hub/surface/melos-board");
  assert.equal(all.searchParams.has("param.dchatItemId"), false);

  // 同步抛错必须原样同步抛出，保留正确 this
  let syncErrThis: unknown = null;
  const syncHost = {
    hostId: "srv_native_1",
    openExternalUrl(this: unknown) {
      syncErrThis = this;
      throw new Error("sync-boom");
    },
  };
  assert.throws(() => entryMod.openDchatTwinScreen(syncHost, "dc-sync-throw"), /sync-boom/);
  assert.equal(syncErrThis, syncHost);

  // 同步非 Promise 返回保持 void 语义并保留正确 this
  let syncOkThis: unknown = null;
  const syncOkHost = {
    hostId: "srv_native_1",
    openExternalUrl(this: unknown) {
      syncOkThis = this;
    },
  };
  const syncOkRet = entryMod.openDchatTwinScreen(syncOkHost, "dc-sync-ok", { navSeq: 77 });
  assert.equal(syncOkRet, undefined);
  assert.equal(syncOkThis, syncOkHost);

  // 异步 reject 的 openExternalUrl 必须向调用方透传拒绝（不再静默吞掉）且保留 this=host
  let rejectThis: unknown = null;
  const rejectHost = {
    hostId: "srv_native_1",
    openExternalUrl(this: unknown) {
      rejectThis = this;
      return Promise.reject(new Error("boom"));
    },
  };
  await assert.rejects(
    async () => {
      const pending = entryMod.openDchatTwinScreen(rejectHost, "dc-reject", { navSeq: 12345 });
      assert.equal(typeof (pending as Promise<void>)?.then, "function");
      await pending;
    },
    /boom/,
  );
  assert.equal(rejectThis, rejectHost);

  // MultiRepoSidebarView 包装器同样必须 return Promise，异步失败不得在包装层被吞掉
  let capturedRejectView: SidebarViewFn | null = null;
  entryMod.default({
    serverId: "srv_native_1",
    addSettingsScreen: () => () => {},
    addScreen: () => () => {},
    addSidebarView: (def: { Component: SidebarViewFn }) => {
      capturedRejectView = def.Component;
      return () => {};
    },
    addCommandCenterItem: () => () => {},
    addWorkspacePanel: () => () => {},
    openExternalUrl() {
      return Promise.reject(new Error("view-boom"));
    },
  } as never);
  const rejectViewNode = (capturedRejectView as unknown as SidebarViewFn)({
    theme: {},
    layout: { platform: "android", compact: true },
    active: { workspace: { hostId: "srv_native_1" }, agent: null },
    navigation: {
      openWorkspace: () => {},
      openAgent: () => {},
      openTerminal: () => {},
      openProject: () => {},
    },
    dismiss: () => {},
  });
  const rejectViewCb = rejectViewNode.props.onOpenDchatTwin as
    | ((id?: string) => Promise<void> | void)
    | undefined;
  assert.equal(typeof rejectViewCb, "function");
  await assert.rejects(
    async () => {
      const pending = rejectViewCb!("dc-view-reject");
      assert.equal(typeof (pending as Promise<void>)?.then, "function");
      await pending;
    },
    /view-boom/,
  );

  // Web DOM 场景：不覆盖 Web 跨插件 URL/pending-intent 分支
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

  // 无 openExternalUrl 的客户端在原生环境也不透传 onOpenDchatTwin，由 MultiRepoSidebar 降级
  let capturedNoExtView: SidebarViewFn | null = null;
  entryMod.default({
    addSettingsScreen: () => () => {},
    addScreen: () => () => {},
    addSidebarView: (def: { Component: SidebarViewFn }) => {
      capturedNoExtView = def.Component;
      return () => {};
    },
    addCommandCenterItem: () => () => {},
    addWorkspacePanel: () => () => {},
    openScreen: () => {
      throw new Error("must not call openScreen");
    },
  } as never);
  delete g.document;
  delete g.window;
  const nativeNoExtNode = (capturedNoExtView as unknown as SidebarViewFn)({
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
  assert.equal(nativeNoExtNode.props.onOpenDchatTwin, undefined);
});

test("6. 服务端与客户端关键接线静态守卫（零 HTML DOM + fail-open + 跨插件握手）", async () => {
  const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const serverSrc = await fs.readFile(path.join(pluginRoot, "index.server.ts"), "utf8");
  const clientSrc = await fs.readFile(path.join(pluginRoot, "index.client.tsx"), "utf8");
  const sidebarSrc = await fs.readFile(
    path.join(pluginRoot, "client", "sidebar", "MultiRepoSidebar.tsx"),
    "utf8",
  );
  const readerSrc = await fs.readFile(
    path.join(pluginRoot, "server", "dchat-twin-summary-reader.ts"),
    "utf8",
  );

  assert.match(serverSrc, /handleRpc\(\s*getDchatTwinSidebarSummaryRpc/);
  assert.match(clientSrc, /buildDchatTwinExternalUrl\(/);
  assert.match(clientSrc, /openExternalUrl/);
  assert.match(readerSrc, /lstatSync\(/);
  assert.match(readerSrc, /O_NOFOLLOW/);
  assert.match(readerSrc, /SAFE_DCHAT_ITEM_ID_RE/);
  assert.match(sidebarSrc, /useRpc\(\s*getDchatTwinSidebarSummaryRpc\s*\)/);
  assert.doesNotMatch(sidebarSrc, /enabled:\s*uiState\.sidebarViewMode === "tasks"/);
  assert.match(sidebarSrc, /staleTime:\s*30_000/);
  assert.match(sidebarSrc, /refetchInterval:\s*30_000/);
  assert.match(sidebarSrc, /dchatTwinSummary=\{dchatTwinSummaryQuery\.data \?\? null\}/);
  assert.match(sidebarSrc, /writePendingDchatTwinNav\(g,\s*dchatItemId\)/);
  assert.doesNotMatch(sidebarSrc, /handleSelectExternalNavItem\(workHubNavItem\)/);
  assert.match(sidebarSrc, /dispatchDchatTwinNavEvent\(g\)/);
  assert.match(sidebarSrc, /buildDchatTwinSurfaceUrl\(g\.location\?\.pathname,\s*dchatItemId\)/);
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
  const encodedUrl = buildDchatTwinSurfaceUrl("/h/srv_1/workspaces/ws_1", apolloId, 1700000099);
  assert.ok(encodedUrl);
  const parsedUrl = new URL(encodedUrl, "http://local.test");
  assert.equal(parsedUrl.searchParams.get("param.tab"), "tasks");
  assert.equal(parsedUrl.searchParams.get("param.track"), "dchat");
  assert.equal(parsedUrl.searchParams.get("param.dchatItemId"), apolloId);
  assert.equal(parsedUrl.searchParams.get("param.navSeq"), "1700000099");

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

  const { TaskFlowSidebar, renderAssistantInbox } = await import("../client/sidebar/TaskFlowSidebar");
  const renderBoth = (props: Parameters<typeof TaskFlowSidebar>[0]) => {
    const tasks = TaskFlowSidebar(props);
    assert.equal(walkVTree(tasks,n => n.props.testID === "task-flow-dchat-twin-card").length, 0);
    return [tasks, renderAssistantInbox(props)];
  };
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
  const tree = renderBoth({
    model: emptyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary({ pendingCount: realUrgentItems.length, urgentItems: realUrgentItems }),
    onOpenDchatTwin: () => {},
  });

  const duplicate = realUrgentItems[5]!;
  const hits = renderAssistantInbox({palette, dchatTwinSummary: makeSummary({urgentItems:[...realUrgentItems, duplicate]})}, duplicate.id);
  assert.equal(walkVTree(hits, n => n.props.testID === `task-flow-dchat-urgent-${duplicate.id}`).length, 1);
  const expectedPreview: Array<[string, string, string]> = [
    [realUrgentItems[0]!.id, "#1557500", "747282"],
    [realUrgentItems[1]!.id, "#824026", "165768"],
    [realUrgentItems[2]!.id, "#1635335", "30275"],
  ];
  // 内置预览列表最多展示前 3 条，徽标与底栏展示真实总数 7
  const renderedUrgentCards = walkVTree(
    tree,
    (n) => typeof n.props.testID === "string" && n.props.testID.startsWith("task-flow-dchat-urgent-"),
  ).filter(
    (n) =>
      !String(n.props.testID).startsWith("task-flow-dchat-urgent-ref-") &&
      !String(n.props.testID).startsWith("task-flow-dchat-urgent-ai-"),
  );
  assert.equal(renderedUrgentCards.length, 3);
  assert.equal(
    extractText(walkVTree(tree, (n) => n.props.testID === "task-flow-dchat-twin-badge")[0]),
    "7",
  );
  assert.equal(walkVTree(tree, n => n.props.testID === "task-flow-dchat-twin-footer").length, 0);
  for (const [id, ref, sender] of expectedPreview) {
    const cardNode = walkVTree(tree, (n) => n.props.testID === `task-flow-dchat-urgent-${id}`)[0];
    assert.ok(cardNode, `missing card ${id}`);
    const text = extractText(cardNode);
    const l2Matches = text.match(/L2 红线/g) ?? [];
    assert.equal(l2Matches.length, 1, `expected single L2 红线 on ${id}, got: ${text}`);
    assert.ok(text.includes(sender), `missing sender ${sender} on ${id}: ${text}`);
    assert.ok(text.includes(ref), `missing ref ${ref} on ${id}: ${text}`);
  }

  // 无单号普通消息单独验证：展示发件人赵工且无 # 单号角标
  const treeNoRef = renderBoth({
    model: emptyModel,
    activeWorkspaceKey: null,
    palette,
    onSubmitNewRequirement: async () => true,
    onOpenCard: () => {},
    onSwitchToRepos: () => {},
    dchatTwinSummary: makeSummary({ pendingCount: 1, urgentItems: [realUrgentItems[6]!] }),
    onOpenDchatTwin: () => {},
  });
  const noRefCard = walkVTree(
    treeNoRef,
    (n) => n.props.testID === `task-flow-dchat-urgent-${realUrgentItems[6]!.id}`,
  )[0];
  assert.ok(noRefCard);
  assert.ok(extractText(noRefCard).includes("赵工"));
  assert.equal(
    walkVTree(noRefCard, (n) => n.props.testID === `task-flow-dchat-urgent-ref-${realUrgentItems[6]!.id}`).length,
    0,
  );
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
  assert.doesNotMatch(sidebarSrc, /if \(!hasWebDomAccess && workHubNavItem\)/);
  assert.doesNotMatch(sidebarSrc, /handleSelectExternalNavItem\(workHubNavItem\)/);
});

test("11. 原生端 openDchatTwinScreen 模块回退 this 绑定 + MultiRepoSidebar 真实异步/同步失败反馈与防误收起回归", async (t) => {
  const stubDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "dchat-twin-native-fb-")),
  );
  t.after(async () => {
    await fs.rm(stubDir, { recursive: true, force: true });
  });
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
    "react.mjs",
    `
    const KEY = "__DCHAT_TWIN_T11_REACT__";
    const rt = () => globalThis[KEY];
    export const useState = (v) => rt().useState(v);
    export const useMemo = (fn, deps) => rt().useMemo(fn, deps);
    export const useCallback = (fn, deps) => rt().useCallback(fn, deps);
    export const useEffect = (fn, deps) => rt().useEffect(fn, deps);
    export const useLayoutEffect = (fn, deps) => rt().useLayoutEffect(fn, deps);
    export const useRef = (v) => rt().useRef(v);
    export const useSyncExternalStore = (_sub, getSnap) => getSnap();
    export const useId = () => "twin-t11-id";
    export const memo = (c) => c;
    export const forwardRef = (c) => c;
    export const createContext = (v) => ({ Provider: ({ children }) => children, Consumer: () => null, _v: v });
    export const useContext = (ctx) => ctx?._v;
    export const Fragment = Symbol.for("react.fragment");
    export default { useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, useId, memo, forwardRef, createContext, useContext, Fragment };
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
    "client-mod.mjs",
    `
    export function openExternalUrl(url) {
      const state = (globalThis.__DCHAT_TWIN_T11_MOD_STATE__ ??= { calls: 0, receivers: [], urls: [] });
      state.calls += 1;
      state.receivers.push(this);
      state.urls.push(url);
      const handler = globalThis.__DCHAT_TWIN_T11_MOD_OPEN_URL__;
      if (typeof handler === "function") return handler.call(this, url);
    }
    export const MODULE_SENTINEL = "paseo-plugin-client-mod-stub";
    export const usePaseo = () => ({});
    export const useRpc = () => async () => ({});
    export const useSubscription = () => {};
    export const useSafeHosts = () => [];
    export const useHosts = () => [];
    export const useWorkspaces = () => [];
    export const useAgents = () => [];
    export const useProjects = () => [];
    export const getPaseoClient = () => ({});
  `,
  );
  await writeStub(
    "ui.mjs",
    `
    export const Icon = "Icon";
    export const Modal = Object.assign(() => null, { Content: () => null });
    export const ScrollView = "ScrollView";
    export const TextInput = "TextInput";
    export const useToast = () => ({
      show: (message, options) => { globalThis.__DCHAT_TWIN_T11_TOASTS__?.push({ message, options }); },
      error: (message) => { globalThis.__DCHAT_TWIN_T11_TOASTS__?.push({ message, options: { variant: "error" } }); },
      success: (message) => { globalThis.__DCHAT_TWIN_T11_TOASTS__?.push({ message, options: { variant: "success" } }); },
    });
  `,
  );
  await writeStub(
    "rn.mjs",
    `
    export const Platform = { get OS() { return globalThis.__PASEO_TEST_PLATFORM_OS__ ?? "android"; } };
    export const Linking = { async openURL() {} };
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
    "noop-index.mjs",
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
  await writeStub(
    "host-nav-rail.mjs",
    `
    export function cleanupHostNavRailDom() {}
    export function isExternalPluginPathname() { return false; }
    export function createHostNavRailController(opts) {
      const items = globalThis.__DCHAT_TWIN_T11_NAV_ITEMS__ ?? [];
      if (Array.isArray(items) && items.length > 0 && typeof opts?.onItemsChange === "function") {
        opts.onItemsChange(items, true, false);
      }
      return { sync() {}, rescan() {}, dispose() {} };
    }
  `,
  );

  const pluginRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const childScript = path.join(stubDir, "check-t11.mjs");
  await writeStub(
    "check-t11.mjs",
    `
    import assert from "node:assert/strict";
    import module from "node:module";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const stubDir = ${JSON.stringify(stubDir)};
    const pluginRoot = ${JSON.stringify(pluginRoot)};
    const urlOf = (name) => pathToFileURL(path.join(stubDir, name)).href;
    const hooks = module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "react") return { url: urlOf("react.mjs"), shortCircuit: true };
        if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
          return { url: urlOf("jsx.mjs"), shortCircuit: true };
        }
        if (specifier === "react-native") return { url: urlOf("rn.mjs"), shortCircuit: true };
        if (specifier === "@tanstack/react-query") return { url: urlOf("rq.mjs"), shortCircuit: true };
        if (specifier === "@getpaseo/plugin/client") {
          return { url: urlOf("client-mod.mjs"), shortCircuit: true };
        }
        if (specifier === "@getpaseo/plugin/client/ui") {
          return { url: urlOf("ui.mjs"), shortCircuit: true };
        }
        if (context.parentURL?.includes("/client/sidebar/MultiRepoSidebar") && specifier === "./host-nav-rail") {
          return { url: urlOf("host-nav-rail.mjs"), shortCircuit: true };
        }
        if (
          context.parentURL?.includes("/index.client") &&
          (specifier === "./client/changes/MultiRepoChangesPanel" ||
            specifier === "./client/changes/header-button" ||
            specifier === "./client/settings/RepoSetsScreen" ||
            specifier === "./client/sidebar/sidebar-model" ||
            specifier === "./client/store/ui-store" ||
            specifier === "./client/sidebar/MultiRepoSidebar" ||
            specifier === "./client/bots/BotConfigScreen" ||
            specifier === "./client/wizard/CreateWorkspaceScreen" ||
            specifier === "./client/wizard/PlanningChatBar")
        ) {
          return { url: urlOf("noop-index.mjs"), shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
    });

    const g = globalThis;
    const isVNode = (v) => Boolean(v && typeof v === "object" && "props" in v && "type" in v);
    const walkVTree = (root, predicate, out = []) => {
      if (root == null || typeof root === "boolean") return out;
      if (Array.isArray(root)) {
        for (const child of root) walkVTree(child, predicate, out);
        return out;
      }
      if (!isVNode(root)) return out;
      if (predicate(root)) out.push(root);
      walkVTree(root.props.children, predicate, out);
      return out;
    };
    const flushAsync = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    };
    const createDeferred = () => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    try {
      // 11a. openDchatTwinScreen 回退至模块级 pluginClient.openExternalUrl 时保留正确 this 与 Promise reject
      const entryMod = await import(pathToFileURL(path.join(pluginRoot, "index.client.tsx")).href);
      g.__DCHAT_TWIN_T11_MOD_STATE__ = { calls: 0, receivers: [], urls: [] };
      g.__DCHAT_TWIN_T11_MOD_OPEN_URL__ = () => Promise.resolve();
      await entryMod.openDchatTwinScreen({ hostId: "srv_mod_1" }, "dc-mod-1", { navSeq: 55 });
      assert.equal(g.__DCHAT_TWIN_T11_MOD_STATE__.calls, 1);
      assert.equal(g.__DCHAT_TWIN_T11_MOD_STATE__.receivers[0]?.MODULE_SENTINEL, "paseo-plugin-client-mod-stub");
      assert.equal(typeof g.__DCHAT_TWIN_T11_MOD_STATE__.receivers[0]?.openExternalUrl, "function");
      assert.equal(
        g.__DCHAT_TWIN_T11_MOD_STATE__.urls[0],
        "paseo://h/srv_mod_1/plugin/melos-hub/surface/melos-board?param.tab=tasks&param.track=dchat&param.dchatItemId=dc-mod-1&param.navSeq=55",
      );
      g.__DCHAT_TWIN_T11_MOD_OPEN_URL__ = () => Promise.reject(new Error("mod-reject"));
      await assert.rejects(
        async () => entryMod.openDchatTwinScreen({ hostId: "srv_mod_1" }, "dc-mod-2", { navSeq: 56 }),
        /mod-reject/,
      );

      // 11b. 真实 MultiRepoSidebar 挂载并驱动 TaskFlowSidebar.props.onOpenDchatTwin
      const uiStore = await import(pathToFileURL(path.join(pluginRoot, "client/store/ui-store.ts")).href);
      const { DCHAT_TWIN_NAV_EVENT_NAME, DCHAT_TWIN_PENDING_NAV_KEY } = await import(
        pathToFileURL(path.join(pluginRoot, "shared/sidebar-task-flow.ts")).href
      );
      uiStore.setSidebarViewMode("tasks");
      const { MultiRepoSidebar } = await import(
        pathToFileURL(path.join(pluginRoot, "client/sidebar/MultiRepoSidebar.tsx")).href
      );
      const { TaskFlowSidebar } = await import(
        pathToFileURL(path.join(pluginRoot, "client/sidebar/TaskFlowSidebar.tsx")).href
      );

      const baseTheme = {
        colors: {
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
        },
      };
      const mountSidebar = (props) => {
        const slots = [];
        const effects = [];
        const cleanups = [];
        let cursor = 0;
        const resetHooks = () => {
          cursor = 0;
          effects.length = 0;
        };
        g.__DCHAT_TWIN_T11_REACT__ = {
          useState(init) {
            const idx = cursor++;
            if (!(idx in slots)) {
              slots[idx] = { value: typeof init === "function" ? init() : init };
            }
            const setState = (next) => {
              slots[idx].value = typeof next === "function" ? next(slots[idx].value) : next;
            };
            return [slots[idx].value, setState];
          },
          useMemo(fn) {
            cursor++;
            return fn();
          },
          useCallback(fn) {
            cursor++;
            return fn;
          },
          useEffect(fn) {
            cursor++;
            effects.push(fn);
          },
          useLayoutEffect(fn) {
            cursor++;
            effects.push(fn);
          },
          useRef(init) {
            const idx = cursor++;
            if (!(idx in slots)) slots[idx] = { value: { current: init } };
            return slots[idx].value;
          },
        };
        const render = () => {
          resetHooks();
          const tree = MultiRepoSidebar(props);
          const tfNode = walkVTree(tree, (n) => n.type === TaskFlowSidebar)[0];
          assert.ok(tfNode, "expected TaskFlowSidebar to render in tasks mode");
          return tfNode.props.onOpenDchatTwin;
        };
        let handler = render();
        const pendingEffects = effects.splice(0);
        for (const fn of pendingEffects) {
          const cleanup = fn();
          if (typeof cleanup === "function") cleanups.push(cleanup);
        }
        handler = render();
        return {
          handler,
          unmount: () => {
            for (const cleanup of cleanups) cleanup();
          },
        };
      };

      // 原生无 DOM 场景
      g.__PASEO_TEST_PLATFORM_OS__ = "android";
      delete g.document;
      delete g.window;
      g.__DCHAT_TWIN_T11_NAV_ITEMS__ = [];

      // (i) 异步 resolve：resolve 前 dismiss=0，resolve 后 dismiss=1 且无错误提示
      {
        const toasts = [];
        g.__DCHAT_TWIN_T11_TOASTS__ = toasts;
        let dismissCount = 0;
        const d = createDeferred();
        const seenUrls = [];
        const nativeHost = {
          hostId: "srv_native_fb",
          openExternalUrl(url) {
            seenUrls.push(url);
            return d.promise;
          },
        };
        const mounted = mountSidebar({
          theme: baseTheme,
          layout: { platform: "android", compact: true },
          active: { workspace: null, agent: null },
          navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
          dismiss: () => { dismissCount += 1; },
          onOpenCreateScreen: () => {},
          onOpenDchatTwin: (id) => entryMod.openDchatTwinScreen(nativeHost, id, { navSeq: 201 }),
        });
        mounted.handler("dc-ok-1");
        assert.equal(dismissCount, 0);
        assert.equal(toasts.length, 0);
        assert.equal(seenUrls.length, 1);
        assert.ok(seenUrls[0].includes("param.dchatItemId=dc-ok-1"));
        d.resolve();
        await flushAsync();
        assert.equal(dismissCount, 1);
        assert.equal(toasts.length, 0);
        mounted.unmount();
      }

      // (ii) 异步 reject：reject 前后 dismiss 均为 0，且弹出明确 error 指引提示
      {
        const toasts = [];
        g.__DCHAT_TWIN_T11_TOASTS__ = toasts;
        let dismissCount = 0;
        const d = createDeferred();
        const nativeHost = {
          hostId: "srv_native_fb",
          openExternalUrl: () => d.promise,
        };
        const mounted = mountSidebar({
          theme: baseTheme,
          layout: { platform: "android", compact: true },
          active: { workspace: null, agent: null },
          navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
          dismiss: () => { dismissCount += 1; },
          onOpenCreateScreen: () => {},
          onOpenDchatTwin: (id) => entryMod.openDchatTwinScreen(nativeHost, id, { navSeq: 202 }),
        });
        mounted.handler("dc-fail-1");
        assert.equal(dismissCount, 0);
        assert.equal(toasts.length, 0);
        d.reject(new Error("native-open-rejected"));
        await flushAsync();
        assert.equal(dismissCount, 0);
        assert.equal(toasts.length, 1);
        assert.equal(toasts[0].options?.variant, "error");
        assert.match(toasts[0].message, /Work Hub/);
        assert.match(toasts[0].message, /任务/);
        assert.match(toasts[0].message, /任务流 → DChat 智能助理收件箱/);
        assert.doesNotMatch(toasts[0].message, /已打开|成功/);
        mounted.unmount();
      }

      // (iii) 同步抛错 & 无 onOpenDchatTwin 原生降级：不收起抽屉，明确 error 指引
      {
        const toasts = [];
        g.__DCHAT_TWIN_T11_TOASTS__ = toasts;
        let dismissCount = 0;
        const mounted = mountSidebar({
          theme: baseTheme,
          layout: { platform: "android", compact: true },
          active: { workspace: null, agent: null },
          navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
          dismiss: () => { dismissCount += 1; },
          onOpenCreateScreen: () => {},
          onOpenDchatTwin: () => { throw new Error("sync-fail"); },
        });
        mounted.handler("dc-sync-err");
        assert.equal(dismissCount, 0);
        assert.equal(toasts.length, 1);
        assert.equal(toasts[0].options?.variant, "error");
        assert.match(toasts[0].message, /Work Hub/);
        assert.match(toasts[0].message, /任务流 → DChat 智能助理收件箱/);
        mounted.unmount();

        const noCbToasts = [];
        g.__DCHAT_TWIN_T11_TOASTS__ = noCbToasts;
        let noCbDismiss = 0;
        const mountedNoCb = mountSidebar({
          theme: baseTheme,
          layout: { platform: "android", compact: true },
          active: { workspace: null, agent: null },
          navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
          dismiss: () => { noCbDismiss += 1; },
          onOpenCreateScreen: () => {},
        });
        mountedNoCb.handler("dc-no-cb");
        assert.equal(noCbDismiss, 0);
        assert.equal(noCbToasts.length, 1);
        assert.equal(noCbToasts[0].options?.variant, "error");
        assert.match(noCbToasts[0].message, /Work Hub/);
        assert.match(noCbToasts[0].message, /任务流 → DChat 智能助理收件箱/);
        mountedNoCb.unmount();
      }

      // (iv) 同步非 Promise 成功：立即收起抽屉恰 1 次，且 dismiss 抛错不误触发失败提示
      {
        const toasts = [];
        g.__DCHAT_TWIN_T11_TOASTS__ = toasts;
        let dismissCount = 0;
        const mounted = mountSidebar({
          theme: baseTheme,
          layout: { platform: "android", compact: true },
          active: { workspace: null, agent: null },
          navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
          dismiss: () => {
            dismissCount += 1;
            throw new Error("dismiss-err");
          },
          onOpenCreateScreen: () => {},
          onOpenDchatTwin: () => {},
        });
        mounted.handler("dc-sync-ok");
        assert.equal(dismissCount, 1);
        assert.equal(toasts.length, 0);
        mounted.unmount();
      }

      // (v) 并发重复点击与顺序重复点击：旧 Promise 晚到不覆盖新结果；卸载后晚到不调 dismiss/toast
      {
        const toasts = [];
        g.__DCHAT_TWIN_T11_TOASTS__ = toasts;
        let dismissCount = 0;
        const queue = [createDeferred(), createDeferred(), createDeferred(), createDeferred(), createDeferred(), createDeferred()];
        let callIdx = 0;
        const mounted = mountSidebar({
          theme: baseTheme,
          layout: { platform: "android", compact: true },
          active: { workspace: null, agent: null },
          navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
          dismiss: () => { dismissCount += 1; },
          onOpenCreateScreen: () => {},
          onOpenDchatTwin: () => queue[callIdx++].promise,
        });
        mounted.handler("dc-dup-a");
        mounted.handler("dc-dup-b");
        queue[1].resolve();
        await flushAsync();
        assert.equal(dismissCount, 1);
        assert.equal(toasts.length, 0);
        queue[0].reject(new Error("stale-reject"));
        await flushAsync();
        assert.equal(dismissCount, 1);
        assert.equal(toasts.length, 0);

        // 反向：先点击 slow(p2)，再点击 fast(p3) 失败 -> 报错不收起；随后 p2 resolve 也不得补收起
        mounted.handler("dc-dup-c");
        mounted.handler("dc-dup-d");
        queue[3].reject(new Error("latest-reject"));
        await flushAsync();
        assert.equal(dismissCount, 1);
        assert.equal(toasts.length, 1);
        assert.equal(toasts[0].options?.variant, "error");
        queue[2].resolve();
        await flushAsync();
        assert.equal(dismissCount, 1);
        assert.equal(toasts.length, 1);

        // 顺序重复点击：每次成功均收起抽屉 1 次
        mounted.handler("dc-seq-1");
        queue[4].resolve();
        await flushAsync();
        assert.equal(dismissCount, 2);
        mounted.handler("dc-seq-1");
        queue[5].resolve();
        await flushAsync();
        assert.equal(dismissCount, 3);
        mounted.unmount();

        const unmountToasts = [];
        g.__DCHAT_TWIN_T11_TOASTS__ = unmountToasts;
        let unmountDismiss = 0;
        const late = createDeferred();
        const mountedLate = mountSidebar({
          theme: baseTheme,
          layout: { platform: "android", compact: true },
          active: { workspace: null, agent: null },
          navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
          dismiss: () => { unmountDismiss += 1; },
          onOpenCreateScreen: () => {},
          onOpenDchatTwin: () => late.promise,
        });
        mountedLate.handler("dc-unmount");
        mountedLate.unmount();
        late.resolve();
        await flushAsync();
        assert.equal(unmountDismiss, 0);
        assert.equal(unmountToasts.length, 0);
      }

      // (vi) Web 正常路径与带目标直达降级保持完好
      {
        g.__PASEO_TEST_PLATFORM_OS__ = "web";
        g.document = {};
        g.window = {};
        const dispatched = [];
        class FakeEvent {
          constructor(type) { this.type = type; }
        }
        g.Event = FakeEvent;
        g.PopStateEvent = FakeEvent;
        g.dispatchEvent = (ev) => {
          dispatched.push(ev.type);
          return true;
        };
        const pushUrls = [];
        g.location = { pathname: "/h/srv_web_1/workspaces/ws_1" };
        g.history = {
          pushState: (_s, _t, url) => { pushUrls.push(url); },
        };
        const clickedNavs = [];
        g.__DCHAT_TWIN_T11_NAV_ITEMS__ = [
          {
            id: "melos-hub",
            testId: "plugin-sidebar-melos-hub-board",
            label: "Work Hub",
            active: false,
            triggerClick: () => { clickedNavs.push("melos-hub"); },
          },
        ];
        const webToasts = [];
        g.__DCHAT_TWIN_T11_TOASTS__ = webToasts;
        let webDismiss = 0;
        const mountedWeb = mountSidebar({
          theme: baseTheme,
          layout: { platform: "web", compact: false },
          active: { workspace: null, agent: null },
          navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
          dismiss: () => { webDismiss += 1; },
          onOpenCreateScreen: () => {},
        });
        mountedWeb.handler("dc-web-1");
        assert.equal(clickedNavs.length, 1);
        assert.deepEqual(dispatched, [DCHAT_TWIN_NAV_EVENT_NAME]);
        assert.equal(g[DCHAT_TWIN_PENDING_NAV_KEY]?.dchatItemId, "dc-web-1");
        assert.equal(webDismiss, 0);
        assert.equal(webToasts.length, 0);
        // 当前 Work Hub 收到事件会同步取走意图；宿主侧栏若再点击，会把已选详情藏到后台。
        const coldDispatch = g.dispatchEvent;
        const consumed = [];
        g.dispatchEvent = (ev) => {
          if (ev.type === DCHAT_TWIN_NAV_EVENT_NAME && g[DCHAT_TWIN_PENDING_NAV_KEY]) {
            consumed.push(g[DCHAT_TWIN_PENDING_NAV_KEY].dchatItemId ?? null);
            delete g[DCHAT_TWIN_PENDING_NAV_KEY];
          }
          return true;
        };
        mountedWeb.handler("dc-web-1");
        mountedWeb.handler("dc-web-2");
        mountedWeb.handler();
        assert.deepEqual(consumed, ["dc-web-1", "dc-web-2", null]);
        assert.equal(clickedNavs.length, 1, "前台已接收时不能重复打开宿主看板");
        assert.equal(pushUrls.length, 0);
        g.dispatchEvent = coldDispatch;
        mountedWeb.unmount();

        delete g[DCHAT_TWIN_PENDING_NAV_KEY];
        dispatched.length = 0;
        clickedNavs.length = 0;
        const mountedWebFallback = mountSidebar({
          theme: baseTheme,
          layout: { platform: "web", compact: false },
          active: { workspace: null, agent: null },
          navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
          dismiss: () => { webDismiss += 1; },
          onOpenCreateScreen: () => {},
          onOpenDchatTwin: () => Promise.reject(new Error("web-custom-reject")),
        });
        mountedWebFallback.handler("dc-web-fb-1");
        await flushAsync();
        assert.equal(clickedNavs.length, 1);
        assert.deepEqual(dispatched, [DCHAT_TWIN_NAV_EVENT_NAME]);
        assert.equal(g[DCHAT_TWIN_PENDING_NAV_KEY]?.dchatItemId, "dc-web-fb-1");
        assert.equal(webDismiss, 0);
        assert.equal(webToasts.length, 0);
        mountedWebFallback.unmount();

        delete g[DCHAT_TWIN_PENDING_NAV_KEY];
        g.__DCHAT_TWIN_T11_NAV_ITEMS__ = [];
        g.location = { pathname: "/h/srv_web_1/workspaces/current" };
        g.history = { pushState: (_state, _title, url) => pushUrls.push(url) };
        const mountedWebFail = mountSidebar({
          theme: baseTheme,
          layout: { platform: "web", compact: false },
          active: { workspace: null, agent: null },
          navigation: { openWorkspace() {}, openAgent() {}, openTerminal() {}, openProject() {} },
          dismiss: () => { webDismiss += 1; },
          onOpenCreateScreen: () => {},
          onOpenDchatTwin: () => Promise.reject(new Error("web-ext-fail")),
        });
        mountedWebFail.handler("dc-web-fail");
        await flushAsync();
        assert.equal(g[DCHAT_TWIN_PENDING_NAV_KEY], undefined);
        assert.equal(webToasts.length, 1);
        assert.equal(webToasts[0].options?.variant, "error");
        assert.match(webToasts[0].message, /Work Hub/);
        assert.equal(pushUrls.length, 0);
        mountedWebFail.unmount();
      }
    } finally {
      hooks.deregister();
    }
  `,
  );

  execFileSync(
    process.execPath,
    ["--import", "tsx", "--import", path.join(pluginRoot, "tests", "isolate-bridges.ts"), childScript],
    { cwd: pluginRoot, stdio: "pipe" },
  );
});
