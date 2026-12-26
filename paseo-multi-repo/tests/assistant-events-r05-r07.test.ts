import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AgentTimelineEntryPayloadSchema } from "@getpaseo/protocol/messages";
import contribute from "../index.server";
import {
  type AiSessionPlanningPaseoApi,
  deliverAndPersistAssistantEvent,
} from "../server/ai-session-planning";
import {
  AssistantEventHub,
  type AssistantHostApiLike,
  appendEventToOutbox,
  buildDevAuthorizationDirective,
  buildInitialAssistantProjectState,
  computeDevAuthorizationScopeDigest,
  defaultAssistantEventHub,
  deliverAssistantEventToOrigin,
  updateEventInOutbox,
} from "../server/assistant-events";
import {
  AssistantRouteRegistry,
  assistantManageProject,
  watchAssistantEvents,
} from "../server/assistant-route";
import { MultiRepoIndex } from "../server/multi-repo-index";
import {
  type ProvisionerPaseoApi,
  scheduleLockedAssistantEventDelivery,
} from "../server/provisioner";
import { assistantWatchEventsSubscription, attachRepoRpc } from "../shared/rpc";
import {
  type AssistantProjectEvent,
  DEFAULT_MULTI_REPO_SETTINGS,
  MultiRepoMetaSchema,
  type MultiRepoMeta,
} from "../shared/schema";

const tempDirs: string[] = [];

async function mkTmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  defaultAssistantEventHub.disposeAll();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function createGitRepo(parentDir: string, name: string): string {
  const repoDir = path.join(parentDir, name);
  execFileSync("mkdir", ["-p", repoDir]);
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Events Test"]);
  git(["config", "user.email", "events@local.invalid"]);
  execFileSync("node", ["-e", "require('fs').writeFileSync(process.argv[1], '# ok\\n', 'utf8')", path.join(repoDir, "README.md")]);
  git(["add", "."]);
  git(["commit", "-m", `init ${name}`]);
  return repoDir;
}

function makeSdkEntry(seq: number, item: Record<string, unknown>, ts = "2026-12-26T00:00:00.000Z") {
  return AgentTimelineEntryPayloadSchema.parse({
    provider: "hermes-acp",
    timestamp: ts,
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: [],
    item,
  }) as unknown as Record<string, unknown>;
}

const ORIGIN = {
  sourceKind: "hermes-assistant" as const,
  hostId: "h-r05",
  assistantSessionId: "ast-r05-1",
  assistantWorkspaceId: "ws-ast-chat",
  taskKey: "task:r05-r07-01",
  ledMode: "assistant_led" as const,
};

function createBaseMeta(workspaceId: string, rootDir: string, repoRoot: string, wtPath: string): MultiRepoMeta {
  const nowIso = "2026-12-26T00:00:00.000Z";
  const repo = {
    id: "repo-1",
    alias: "svc-a",
    projectId: "p-1",
    baseBranch: "main",
    branch: "feat/r05",
    repoRoot,
    worktreePath: wtPath,
  };
  const base = {
    version: 1 as const,
    kind: "multi-repo" as const,
    slug: "r05-r07",
    rootDir,
    planningPhase: "ready" as const,
    repos: [repo],
    assistantOrigin: ORIGIN,
    projectState: buildInitialAssistantProjectState({ origin: ORIGIN, ledMode: "assistant_led", nowIso }),
  };
  const digest = computeDevAuthorizationScopeDigest(workspaceId, base);
  base.projectState.owner.devAuthorization = { status: "authorized", scopeDigest: digest, verifiedScopeDigest: digest };
  base.projectState.members = [{ repoId: repo.id, ...repo, dependsOn: [], verification: [], updatedAt: nowIso }];
  base.projectState.stage = "in_progress";
  return MultiRepoMetaSchema.parse(base);
}

describe("R05/R06/R07: 事件分页对账、统一事件中心保序与单飞去重", () => {
  it("R05: 超时回执移出末页后逐页回查命中不重复 append；缺游标/gap/staleCursor/超页/error 保持 delivery_unknown 不盲发；hasOlder=false 允许恢复", async () => {
    const wsId = "ws-r05-1";
    const meta = createBaseMeta(wsId, "/tmp/root-r05", "/tmp/repo-r05", "/tmp/root-r05/svc-a");
    const { event } = appendEventToOutbox(
      meta,
      { dedupKey: "r05:1", kind: "member_attached", workspaceId: wsId, summary: "attached" },
      "2026-12-26T00:00:01.000Z",
    );

    const rows: Record<string, unknown>[] = [];
    let appendCount = 0;
    let refetchMode: "paginated" | "missing_cursor" | "gap" | "stale_cursor" | "error" | "end_loop" | "complete_absent" = "paginated";
    let appendFailTimeout = true;

    const makePage = (opts?: { direction?: string; cursor?: { epoch: string; seq: number }; limit?: number }) => {
      const limit = opts?.limit ?? 30;
      if (refetchMode === "error") return { entries: [], error: "timeline backend error", hasOlder: false };
      if (refetchMode === "gap") return { entries: rows.slice(-limit), hasOlder: false, gap: true };
      if (refetchMode === "stale_cursor") return { entries: rows.slice(-limit), hasOlder: false, staleCursor: true };
      if (refetchMode === "complete_absent") return { entries: [], hasOlder: false, startCursor: null, endCursor: null, error: null };
      if (refetchMode === "end_loop") {
        const pageSeq = opts?.cursor ? opts.cursor.seq - 1 : 9999;
        return {
          entries: [makeSdkEntry(pageSeq, { type: "assistant_message", text: "filler" })],
          hasOlder: true,
          startCursor: { epoch: "ep-1", seq: pageSeq },
          endCursor: { epoch: "ep-1", seq: pageSeq },
          error: null,
        };
      }
      let slice = rows;
      if (opts?.direction === "before" && opts.cursor) {
        slice = rows.filter((r) => Number(r.seqEnd) < opts.cursor!.seq);
      }
      const pageEntries = slice.slice(-limit);
      const firstSeq = pageEntries.length > 0 ? Number(pageEntries[0]!.seqStart) : 0;
      const hasOlder = pageEntries.length > 0 && slice.length > pageEntries.length;
      return {
        entries: pageEntries,
        hasOlder,
        startCursor:
          refetchMode === "missing_cursor" || pageEntries.length === 0
            ? null
            : { epoch: "ep-1", seq: firstSeq },
        endCursor: pageEntries.length > 0 ? { epoch: "ep-1", seq: Number(pageEntries[pageEntries.length - 1]!.seqEnd) } : null,
        error: null,
      };
    };

    const paseo: AssistantHostApiLike = {
      agents: {
        ref(id: string) {
          return {
            id,
            address: { serverId: ORIGIN.hostId, agentId: id },
            async refresh() {
              return { agent: { id, workspaceId: ORIGIN.assistantWorkspaceId, provider: "hermes-acp", status: "idle" } };
            },
            timeline: {
              async append(item) {
                appendCount += 1;
                rows.push(makeSdkEntry(rows.length + 1, { ...item, pluginId: "paseo-multi-repo" }));
                if (appendFailTimeout) throw new Error("TIMELINE_APPEND_TIMEOUT");
                return { seq: rows.length, epoch: "ep-1" };
              },
              async refetch(opts) {
                return makePage(opts);
              },
            },
          };
        },
      },
    };

    // 1. 首次超时但实际已写入第 1 条
    const first = await deliverAssistantEventToOrigin(paseo, ORIGIN, event, { hub: new AssistantEventHub() });
    assert.equal(first.delivery.status, "delivery_unknown");
    assert.equal(appendCount, 1);

    // 2. 新增 35 条消息把第 1 条挤出末页（limit=30）
    for (let i = 0; i < 35; i += 1) {
      rows.push(makeSdkEntry(rows.length + 1, { type: "assistant_message", text: `msg-${i}` }));
    }

    // 2a. 缺 startCursor -> 保守保持 delivery_unknown，零盲发
    refetchMode = "missing_cursor";
    const missingCursor = await deliverAssistantEventToOrigin(paseo, ORIGIN, first, { hub: new AssistantEventHub() });
    assert.equal(missingCursor.delivery.status, "delivery_unknown");
    assert.equal(missingCursor.delivery.failureCode, "TIMELINE_CURSOR_MISSING");
    assert.equal(appendCount, 1);

    // 2b. gap / staleCursor / error / 超页上限均保守保持 delivery_unknown，零盲发
    for (const [mode, code] of [
      ["gap", "TIMELINE_GAP"],
      ["stale_cursor", "TIMELINE_STALE_CURSOR"],
      ["error", "RECONCILE_FAILED"],
      ["end_loop", "TIMELINE_PAGINATION_LIMIT"],
    ] as const) {
      refetchMode = mode;
      const res = await deliverAssistantEventToOrigin(paseo, ORIGIN, first, { hub: new AssistantEventHub() });
      assert.equal(res.delivery.status, "delivery_unknown");
      assert.equal(res.delivery.receiptUnknown, true);
      assert.equal(res.delivery.failureCode, code);
      assert.equal(appendCount, 1);
    }

    // 2c. 完整分页（direction="before" + startCursor）找到第 1 条 -> 转 timeline_appended，零二次 append
    refetchMode = "paginated";
    const found = await deliverAssistantEventToOrigin(paseo, ORIGIN, first, { hub: new AssistantEventHub() });
    assert.equal(found.delivery.status, "timeline_appended");
    assert.equal(found.delivery.timelineVisibleVerified, true);
    assert.equal(found.delivery.receiptUnknown, false);
    assert.equal(appendCount, 1);

    // 3. 另一条事件在 hasOlder=false 确证不存在后允许恢复补投
    const { event: event2 } = appendEventToOutbox(
      { ...meta, assistantEvents: appendEventToOutbox(meta, { dedupKey: "r05:1", kind: "member_attached", workspaceId: wsId, summary: "attached" }, "2026-12-26T00:00:01.000Z").outbox },
      { dedupKey: "r05:2", kind: "blocker_reported", workspaceId: wsId, summary: "blocked" },
      "2026-12-26T00:00:02.000Z",
    );
    const unknown2: AssistantProjectEvent = {
      ...event2,
      delivery: { ...event2.delivery, status: "delivery_unknown", receiptUnknown: true },
    };
    refetchMode = "complete_absent";
    appendFailTimeout = false;
    const recovered = await deliverAssistantEventToOrigin(paseo, ORIGIN, unknown2, { hub: new AssistantEventHub() });
    assert.equal(recovered.delivery.status, "timeline_appended");
    assert.equal(appendCount, 2);
  });

  it("R06: contribute 注册的订阅与 attachRepo/scheduleLocked 共用 defaultAssistantEventHub；乱序缺口先暂存不越过未收事件", async () => {
    // 子场景 A：AssistantEventHub 乱序与 initialSinceSeq 缺口缓冲、错误不推进水位、跨工作区隔离
    const hub = new AssistantEventHub();
    const received: number[] = [];
    let failSeq2Once = true;
    hub.subscribe({
      sourceKind: "hermes-assistant",
      hostId: ORIGIN.hostId,
      assistantSessionId: ORIGIN.assistantSessionId,
      workspaceId: "ws-gap",
      initialSinceSeq: 0,
      async push(evt) {
        if (evt.seq === 2 && failSeq2Once) {
          failSeq2Once = false;
          throw new Error("transient push error");
        }
        received.push(evt.seq);
      },
    });
    const otherWsReceived: number[] = [];
    hub.subscribe({
      sourceKind: "hermes-assistant",
      hostId: ORIGIN.hostId,
      assistantSessionId: ORIGIN.assistantSessionId,
      workspaceId: "ws-other",
      push(evt) {
        otherWsReceived.push(evt.seq);
      },
    });
    const makeEvt = (wsId: string, seq: number): AssistantProjectEvent => {
      const m = createBaseMeta(wsId, "/tmp/root-gap", "/tmp/repo-gap", "/tmp/root-gap/svc-a");
      let outbox = m.assistantEvents;
      let latest!: AssistantProjectEvent;
      for (let i = 1; i <= seq; i += 1) {
        const res = appendEventToOutbox({ ...m, assistantEvents: outbox }, { dedupKey: `gap:${i}`, kind: "blocker_reported", workspaceId: wsId, summary: `e-${i}` }, "2026-12-26T00:00:00.000Z");
        outbox = res.outbox;
        latest = res.event;
      }
      return latest;
    };
    const e1 = makeEvt("ws-gap", 1);
    const e2 = makeEvt("ws-gap", 2);
    const e3 = makeEvt("ws-gap", 3);
    const other1 = makeEvt("ws-other", 1);

    // 先到 seq 2（因 initialSinceSeq=0 存在缺口 1）-> 暂存不推
    assert.equal(await hub.publish(e2), 0);
    assert.deepEqual(received, []);
    // 其他工作区不受阻塞
    assert.equal(await hub.publish(other1), 1);
    assert.deepEqual(otherWsReceived, [1]);
    // 补到 seq 3 仍缺 1 -> 继续暂存
    assert.equal(await hub.publish(e3), 0);
    assert.deepEqual(received, []);
    // 补到 seq 1 -> 推送 1，冲刷 2 时遭遇瞬时错误停在 2（不推进过 2、不越过到 3）
    assert.equal(await hub.publish(e1), 1);
    assert.deepEqual(received, [1]);
    // 重发 seq 2 -> 成功推送 2 并连续冲刷暂存的 3
    assert.equal(await hub.publish(e2), 1);
    assert.deepEqual(received, [1, 2, 3]);
    hub.disposeAll();

    // 子场景 B：真实 contribute(server) 下 attachRepoRpc 与 assistantWatchEventsSubscription 共用同一 Hub（收到 1 和 2）
    const tmp = await mkTmpDir("r06-hub-");
    const repoA = createGitRepo(tmp, "svc-a");
    const repoB = createGitRepo(tmp, "svc-b");
    const wsRoot = path.join(tmp, "ws", "r06-ws");
    await fs.mkdir(wsRoot, { recursive: true });
    const wtA = path.join(wsRoot, "svc-a");
    execFileSync("git", ["-C", repoA, "worktree", "add", "-b", "feat/r05", wtA, "main"]);

    const wsId = "ws-r06-live";
    let meta = createBaseMeta(wsId, wsRoot, repoA, wtA);
    await fs.writeFile(path.join(wsRoot, ".multi-repo.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");

    const wsHandle = {
      id: wsId,
      title: "r06",
      directory: wsRoot,
      get metadata() {
        return { multiRepo: structuredClone(meta) };
      },
      async refresh() {
        return wsHandle;
      },
      async setMetadata(patch: Record<string, unknown>) {
        if (patch.multiRepo) meta = MultiRepoMetaSchema.parse(patch.multiRepo);
      },
    };
    const api = {
      workspaces: {
        ref: () => wsHandle,
        list: async () => ({ entries: [{ id: wsId, workspaceDirectory: wsRoot, metadata: { multiRepo: structuredClone(meta) } }], pageInfo: { hasMore: false, nextCursor: null } }),
      },
      agents: {
        ref: (id: string) => ({
          id,
          address: { serverId: ORIGIN.hostId, agentId: id },
          refresh: async () => ({ agent: { id, workspaceId: ORIGIN.assistantWorkspaceId, provider: "hermes-acp", status: "idle" } }),
          timeline: {
            append: async () => ({ seq: 1, epoch: "ep-r06" }),
            refetch: async () => ({ entries: [], hasOlder: false }),
          },
        }),
      },
    };

    const handlers = new Map<string, (input: unknown, ctx: Record<string, unknown>) => Promise<unknown>>();
    const fakeServer = {
      registerSettings: () => ({ read: async () => ({ status: "ready", values: { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: path.join(tmp, "ws") } }), subscribe: () => () => {} }),
      handle: (contract: { name: string }, fn: (input: unknown, ctx: Record<string, unknown>) => Promise<unknown>) => {
        handlers.set(contract.name, fn);
      },
      addHook: () => () => {},
      notifications: { notify: async () => {} },
    };
    const dispose = contribute(fakeServer as unknown as PluginServerContext);
    const ac = new AbortController();
    const emitted: number[] = [];
    try {
      const watchPromise = handlers.get(assistantWatchEventsSubscription.name)!(
        { sourceKind: ORIGIN.sourceKind, hostId: ORIGIN.hostId, assistantSessionId: ORIGIN.assistantSessionId, workspaceId: wsId, sinceSeq: 0 },
        { paseo: api, signal: ac.signal, push: (evt: AssistantProjectEvent) => { emitted.push(evt.seq); } },
      );
      await new Promise((r) => setTimeout(r, 30));

      await handlers.get(attachRepoRpc.name)!(
        { workspaceId: wsId, repo: { projectId: "p-2", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/r06-b" } },
        { paseo: api },
      );
      // 模拟无显式注入 Hub 的 scheduleLockedAssistantEventDelivery（如 agent-bridge 路径）
      const secondEvt = appendEventToOutbox(meta, { dedupKey: "r06:blocker", kind: "blocker_reported", workspaceId: wsId, summary: "blocked" }, "2026-12-26T00:00:03.000Z");
      meta = { ...meta, assistantEvents: secondEvt.outbox };
      scheduleLockedAssistantEventDelivery({
        paseo: api as unknown as ProvisionerPaseoApi,
        workspaceId: wsId,
        origin: ORIGIN,
        event: secondEvt.event,
        index: new MultiRepoIndex(),
        operationName: "test:r06:second",
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(emitted, [1, 2], "挂仓事件与后续事件必须共用同一 Hub 按序到达且不漏 1");
      ac.abort();
      await watchPromise;
    } finally {
      ac.abort();
      dispose();
    }
  });

  it("R07: deliverAndPersistAssistantEvent 与 sync_events 在请求中与落盘窗口交错仅 append 一次；回执单调不倒退；持久化失败不重发且明确失败可恢复", async () => {
    const tmp = await mkTmpDir("r07-singleflight-");
    const wsRoot = path.join(tmp, "ws");
    await fs.mkdir(wsRoot, { recursive: true });
    const wsId = "ws-r07-1";
    let meta = createBaseMeta(wsId, wsRoot, tmp, path.join(wsRoot, "svc-a"));
    const firstOutbox = appendEventToOutbox(meta, { dedupKey: "r07:1", kind: "member_attached", workspaceId: wsId, summary: "attached" }, "2026-12-26T00:00:01.000Z");
    meta = { ...meta, assistantEvents: firstOutbox.outbox };
    const event1 = firstOutbox.event;

    const index = new MultiRepoIndex();
    index.set(wsId, meta);
    const hub = new AssistantEventHub();
    const written: Record<string, unknown>[] = [];
    let failNextPersist = false;
    let blockAppend: { resolveEntered: () => void; releaseWait: Promise<void> } | null = null;
    let appendMode: "ok" | "non_unknown_fail" = "ok";

    const wsHandle = {
      id: wsId,
      title: "r07",
      directory: wsRoot,
      get metadata() {
        return { multiRepo: structuredClone(meta) };
      },
      async refresh() {
        return wsHandle;
      },
      async setMetadata(patch: Record<string, unknown>) {
        if (failNextPersist) {
          failNextPersist = false;
          throw new Error("simulated metadata persist failure");
        }
        if (patch.multiRepo) meta = MultiRepoMetaSchema.parse(patch.multiRepo);
      },
    };
    let persistEnteredResolve: (() => void) | null = null;
    let persistReleaseResolve: (() => void) | null = null;
    let persistWaitPromise: Promise<void> | null = null;
    const origSetMeta = wsHandle.setMetadata.bind(wsHandle);
    wsHandle.setMetadata = async (patch: Record<string, unknown>) => {
      if (persistEnteredResolve && persistWaitPromise) {
        persistEnteredResolve();
        persistEnteredResolve = null;
        await persistWaitPromise;
      }
      await origSetMeta(patch);
    };

    const api = {
      workspaces: {
        ref: () => wsHandle,
        list: async () => ({ entries: [{ id: wsId, workspaceDirectory: wsRoot, metadata: { multiRepo: structuredClone(meta) } }], pageInfo: { hasMore: false, nextCursor: null } }),
      },
      agents: {
        ref: (id: string) => ({
          id,
          address: { serverId: ORIGIN.hostId, agentId: id },
          refresh: async () => ({
            agent: {
              id,
              workspaceId: ORIGIN.assistantWorkspaceId,
              provider: "hermes-acp",
              status: agentArchived ? "archived" : "idle",
              ...(agentArchived ? { archivedAt: "2026-12-26T00:05:00.000Z" } : {}),
            },
          }),
          timeline: {
            async append(item: Record<string, unknown>) {
              if (appendMode === "non_unknown_fail") {
                throw new Error("BAD_REQUEST_REJECTED");
              }
              const seq = written.length + 1;
              written.push(makeSdkEntry(seq, { ...item, pluginId: "paseo-multi-repo" }));
              if (blockAppend) {
                const gate = blockAppend;
                blockAppend = null;
                gate.resolveEntered();
                await gate.releaseWait;
              }
              return { seq, epoch: "ep-r07" };
            },
            async refetch() {
              return { entries: [...written], hasOlder: false };
            },
          },
        }),
      },
    };
    let agentArchived = false;

    const deps = { planningRegistry: undefined, routeRegistry: new AssistantRouteRegistry(), index, assistantEventHub: hub };
    const settings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: tmp };

    // 1. append 在途期间并发 sync_events（含 ackSeq: 1）-> 共享结果，仅 append 1 次且已消费不倒退
    let resolveEntered!: () => void;
    let releaseWait!: () => void;
    const entered = new Promise<void>((r) => { resolveEntered = r; });
    const waitP = new Promise<void>((r) => { releaseWait = r; });
    blockAppend = { resolveEntered, releaseWait: waitP };

    const autoP = deliverAndPersistAssistantEvent(api as unknown as AiSessionPlanningPaseoApi, wsId, meta, event1, { assistantEventHub: hub, index });
    await entered;
    const syncP = assistantManageProject(
      api as unknown as AiSessionPlanningPaseoApi,
      settings,
      { ...ORIGIN, workspaceId: wsId, action: "sync_events", sinceSeq: 0, reconcileDelivery: true, ackSeq: 1 },
      deps,
    );
    releaseWait();
    const [autoRes, syncRes] = await Promise.all([autoP, syncP]);
    assert.equal(written.length, 1, "并发自动投递与 sync_events 只允许 append 1 次");
    assert.equal(autoRes.delivery.status, "timeline_appended");
    assert.equal(syncRes.events?.[0]?.delivery.status, "timeline_appended");
    assert.equal(syncRes.events?.[0]?.delivery.assistantConsumed, true);
    assert.equal(meta.assistantEvents?.events[0]?.delivery.status, "timeline_appended");
    assert.equal(meta.assistantEvents?.events[0]?.delivery.assistantConsumed, true);

    // 2. 请求已返回但落盘未完成窗口：append 立即完成，persist 挂起期间并发 sync_events -> 仍只 append 1 次
    const secondOutbox = appendEventToOutbox(meta, { dedupKey: "r07:2", kind: "blocker_reported", workspaceId: wsId, summary: "b2" }, "2026-12-26T00:00:02.000Z");
    meta = { ...meta, assistantEvents: secondOutbox.outbox };
    index.set(wsId, meta);
    const event2 = secondOutbox.event;

    const persistEntered = new Promise<void>((r) => { persistEnteredResolve = r; });
    persistWaitPromise = new Promise<void>((r) => { persistReleaseResolve = r; });
    const auto2P = deliverAndPersistAssistantEvent(api as unknown as AiSessionPlanningPaseoApi, wsId, meta, event2, { assistantEventHub: hub, index });
    await persistEntered;
    const sync2P = assistantManageProject(
      api as unknown as AiSessionPlanningPaseoApi,
      settings,
      { ...ORIGIN, workspaceId: wsId, action: "sync_events", sinceSeq: 0, reconcileDelivery: true },
      deps,
    );
    persistReleaseResolve!();
    await Promise.all([auto2P, sync2P]);
    assert.equal(written.length, 2, "请求返回后落盘前窗口并发 sync_events 不得二次 append");

    // 3. 持久化失败（meta 仍 recorded）后再次 sync_events -> 命中未落盘回执缓存不二次 append 且补落盘成功
    const thirdOutbox = appendEventToOutbox(meta, { dedupKey: "r07:3", kind: "blocker_reported", workspaceId: wsId, summary: "b3" }, "2026-12-26T00:00:03.000Z");
    meta = { ...meta, assistantEvents: thirdOutbox.outbox };
    index.set(wsId, meta);
    failNextPersist = true;
    await deliverAndPersistAssistantEvent(api as unknown as AiSessionPlanningPaseoApi, wsId, meta, thirdOutbox.event, { assistantEventHub: hub, index });
    assert.equal(written.length, 3);
    assert.equal(meta.assistantEvents?.events[2]?.delivery.status, "recorded");
    const sync3 = await assistantManageProject(
      api as unknown as AiSessionPlanningPaseoApi,
      settings,
      { ...ORIGIN, workspaceId: wsId, action: "sync_events", sinceSeq: 0, reconcileDelivery: true },
      deps,
    );
    assert.equal(written.length, 3, "落盘失败后的 sync_events 必须复用未落盘缓存零二次 append");
    assert.equal(sync3.events?.[2]?.delivery.status, "timeline_appended");
    assert.equal(meta.assistantEvents?.events[2]?.delivery.status, "timeline_appended");

    // 4. 明确非未知错误（BAD_REQUEST_REJECTED）不进未落盘缓存，后续恢复允许重试 append
    const fourthOutbox = appendEventToOutbox(meta, { dedupKey: "r07:4", kind: "blocker_reported", workspaceId: wsId, summary: "b4" }, "2026-12-26T00:00:04.000Z");
    meta = { ...meta, assistantEvents: fourthOutbox.outbox };
    index.set(wsId, meta);
    appendMode = "non_unknown_fail";
    const failed4 = await deliverAssistantEventToOrigin(api as unknown as AssistantHostApiLike, ORIGIN, fourthOutbox.event, { hub });
    assert.equal(failed4.delivery.status, "recorded");
    assert.equal(failed4.delivery.receiptUnknown, false);
    appendMode = "ok";
    const retried4 = await deliverAssistantEventToOrigin(api as unknown as AssistantHostApiLike, ORIGIN, failed4, { hub });
    assert.equal(retried4.delivery.status, "timeline_appended");
    assert.equal(written.length, 4);

    // 5. delivery_unknown 不被迟到 subscription_pushed 回退；来源归档仍标 target_invalid
    const fifthOutbox = appendEventToOutbox(meta, { dedupKey: "r07:5", kind: "blocker_reported", workspaceId: wsId, summary: "b5" }, "2026-12-26T00:00:05.000Z");
    const unknownOutbox = updateEventInOutbox(fifthOutbox.outbox, {
      ...fifthOutbox.event,
      delivery: { ...fifthOutbox.event.delivery, status: "delivery_unknown", receiptUnknown: true, failureCode: "TIMELINE_DELIVERY_UNKNOWN" },
    });
    const mergedAfterLateSub = updateEventInOutbox(unknownOutbox, {
      ...fifthOutbox.event,
      delivery: { ...fifthOutbox.event.delivery, status: "subscription_pushed", subscriptionPushed: true, receiptUnknown: false },
    });
    assert.equal(mergedAfterLateSub.events[mergedAfterLateSub.events.length - 1]?.delivery.status, "delivery_unknown");
    assert.equal(mergedAfterLateSub.events[mergedAfterLateSub.events.length - 1]?.delivery.receiptUnknown, true);

    agentArchived = true;
    const archivedRes = await deliverAssistantEventToOrigin(api as unknown as AssistantHostApiLike, ORIGIN, { ...event1, delivery: { ...event1.delivery, status: "recorded", timelineVisibleVerified: false } }, { hub });
    assert.equal(archivedRes.delivery.status, "target_invalid");
  });

  it("R05/R07 补强: 本地超时后在途 append 只查不重发、迟到 ACK 单调落盘、结构化超时码识别、超时后显式失败可恢复", async () => {
    const tmp = await mkTmpDir("r05-inflight-");
    const wsId = "ws-r05-inflight";
    let meta = createBaseMeta(wsId, tmp, tmp, path.join(tmp, "svc-a"));
    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const written: Record<string, unknown>[] = [];
    const appendIds: string[] = [];
    let refetchCalls = 0;

    let pendingGate: { resolve: (v: { seq: number; epoch: string }) => void; reject: (e: unknown) => void } | null = null;
    let appendBehavior: "hang" | "sdk_timeout" | "ok" = "hang";

    const wsHandle = {
      id: wsId,
      title: "r05-inflight",
      directory: tmp,
      get metadata() {
        return { multiRepo: structuredClone(meta) };
      },
      async refresh() {
        return wsHandle;
      },
      async setMetadata(patch: Record<string, unknown>) {
        if (patch.multiRepo) meta = MultiRepoMetaSchema.parse(patch.multiRepo);
      },
    };

    const api = {
      workspaces: {
        ref: () => wsHandle,
        list: async () => ({
          entries: [{ id: wsId, workspaceDirectory: tmp, metadata: { multiRepo: structuredClone(meta) } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      agents: {
        ref: (id: string) => ({
          id,
          address: { serverId: ORIGIN.hostId, agentId: id },
          refresh: async () => ({ agent: { id, workspaceId: ORIGIN.assistantWorkspaceId, provider: "hermes-acp", status: "idle" } }),
          timeline: {
            append(item: Record<string, unknown>) {
              appendIds.push(String(item.id));
              if (appendBehavior === "sdk_timeout") {
                const sdkErr = Object.assign(new Error("No response to agent.timeline.append.request after 1ms"), {
                  code: "DAEMON_REQUEST_TIMEOUT",
                });
                return Promise.reject(sdkErr);
              }
              if (appendBehavior === "hang") {
                return new Promise<{ seq: number; epoch: string }>((resolve, reject) => {
                  pendingGate = { resolve, reject };
                });
              }
              const seq = written.length + 1;
              written.push(makeSdkEntry(seq, { ...item, pluginId: "paseo-multi-repo" }));
              return Promise.resolve({ seq, epoch: "ep-r05" });
            },
            async refetch() {
              refetchCalls += 1;
              return { entries: [...written], hasOlder: false };
            },
          },
        }),
      },
    };
    const deps = { routeRegistry: new AssistantRouteRegistry(), index, assistantEventHub: hub };
    const settings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: tmp };

    // 1. 本地 5s 超时但原始 append 仍挂起：sync_events 只查不重发；迟到 ACK 单调合并落盘
    const ev1 = appendEventToOutbox(meta, { dedupKey: "r05:late-ack", kind: "member_attached", workspaceId: wsId, summary: "late ack" }, "2026-12-26T00:00:01.000Z");
    meta = { ...meta, assistantEvents: ev1.outbox };
    index.set(wsId, meta);

    const realSetTimeout = globalThis.setTimeout;
    const timerMock = mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...args: unknown[]) => {
      if (ms === 5000) {
        queueMicrotask(fn);
        return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(fn, ms, ...(args as []));
    }) as typeof setTimeout);
    const initial = await deliverAndPersistAssistantEvent(api as unknown as AiSessionPlanningPaseoApi, wsId, meta, ev1.event, { assistantEventHub: hub, index });
    timerMock.mock.restore();
    assert.equal(initial.delivery.status, "delivery_unknown");
    assert.equal(appendIds.length, 1);

    const syncDuringInFlight = await assistantManageProject(
      api as unknown as AiSessionPlanningPaseoApi,
      settings,
      { ...ORIGIN, workspaceId: wsId, action: "sync_events", sinceSeq: 0, reconcileDelivery: true },
      deps,
    );
    assert.equal(appendIds.length, 1, "原始 append 未结算前 sync_events 禁止重发");
    assert.ok(refetchCalls >= 1);
    assert.equal(syncDuringInFlight.events?.[0]?.delivery.failureCode, "TIMELINE_APPEND_IN_FLIGHT");

    // 模拟迟到 ACK 落盘并完成回执合并
    const seq1 = written.length + 1;
    written.push(makeSdkEntry(seq1, { type: "plugin", id: ev1.event.eventId, pluginId: "paseo-multi-repo", kind: "assistant_project_event", version: 1, data: { seq: ev1.event.seq, eventId: ev1.event.eventId, workspaceId: wsId, kind: ev1.event.kind } }));
    pendingGate!.resolve({ seq: seq1, epoch: "ep-r05" });
    await new Promise((r) => realSetTimeout(r, 30));
    const afterLateAck = meta.assistantEvents?.events[0]?.delivery;
    assert.equal(afterLateAck?.status, "timeline_appended");
    assert.equal(afterLateAck?.timelineAppendAccepted, true);
    assert.equal(afterLateAck?.timelineVisibleVerified, true);
    assert.equal(afterLateAck?.receiptUnknown, false);
    assert.equal(afterLateAck?.timelineSeq, seq1);
    assert.equal(appendIds.length, 1);

    // 2. 真实 SDK 结构化错误码 DAEMON_REQUEST_TIMEOUT（消息不含 timeout）必须判定 delivery_unknown
    const ev2 = appendEventToOutbox(meta, { dedupKey: "r05:sdk-code", kind: "blocker_reported", workspaceId: wsId, summary: "sdk timeout" }, "2026-12-26T00:00:02.000Z");
    meta = { ...meta, assistantEvents: ev2.outbox };
    index.set(wsId, meta);
    appendBehavior = "sdk_timeout";
    const sdkTimed = await deliverAssistantEventToOrigin(api as unknown as AssistantHostApiLike, ORIGIN, ev2.event, { hub });
    assert.equal(sdkTimed.delivery.status, "delivery_unknown");
    assert.equal(sdkTimed.delivery.receiptUnknown, true);

    // 3. 本地超时后原始 append 迟到显式失败 -> 释放锁，下次 sync_events 核实 hasOlder=false 后恢复补投一次
    const ev3 = appendEventToOutbox(meta, { dedupKey: "r05:late-reject", kind: "blocker_reported", workspaceId: wsId, summary: "late reject" }, "2026-12-26T00:00:03.000Z");
    meta = { ...meta, assistantEvents: ev3.outbox };
    index.set(wsId, meta);
    appendBehavior = "hang";
    const timerMock2 = mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...args: unknown[]) => {
      if (ms === 5000) {
        queueMicrotask(fn);
        return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(fn, ms, ...(args as []));
    }) as typeof setTimeout);
    const timed3 = await deliverAndPersistAssistantEvent(api as unknown as AiSessionPlanningPaseoApi, wsId, meta, ev3.event, { assistantEventHub: hub, index });
    timerMock2.mock.restore();
    assert.equal(timed3.delivery.status, "delivery_unknown");
    const countBeforeReject = appendIds.filter((id) => id === ev3.event.eventId).length;
    assert.equal(countBeforeReject, 1);

    pendingGate!.reject(new Error("BAD_REQUEST_REJECTED"));
    await new Promise((r) => realSetTimeout(r, 20));
    appendBehavior = "ok";
    const recovered3 = await assistantManageProject(
      api as unknown as AiSessionPlanningPaseoApi,
      settings,
      { ...ORIGIN, workspaceId: wsId, action: "sync_events", sinceSeq: 0, reconcileDelivery: true },
      deps,
    );
    const ev3After = recovered3.events?.find((e) => e.eventId === ev3.event.eventId);
    assert.equal(ev3After?.delivery.status, "timeline_appended");
    assert.equal(appendIds.filter((id) => id === ev3.event.eventId).length, 2, "显式失败释放后应经 refetch 确认未落盘并仅补投一次");
  });

  it("R06 补强: 注册订阅首条乱序、保留窗口裁切续发、多工作区隔离、重连与中止", async () => {
    const tmp = await mkTmpDir("r06-seq-");
    const wsA = "ws-r06-a";
    const wsB = "ws-r06-b";
    let metaA = createBaseMeta(wsA, tmp, tmp, path.join(tmp, "a"));
    let metaB = createBaseMeta(wsB, tmp, tmp, path.join(tmp, "b"));
    const metas = new Map<string, MultiRepoMeta>([[wsA, metaA], [wsB, metaB]]);
    const makeHandle = (id: string) => {
      const h = {
        id,
        title: id,
        directory: tmp,
        get metadata() {
          return { multiRepo: structuredClone(metas.get(id)!) };
        },
        async refresh() {
          return h;
        },
        async setMetadata(patch: Record<string, unknown>) {
          if (patch.multiRepo) metas.set(id, MultiRepoMetaSchema.parse(patch.multiRepo));
        },
      };
      return h;
    };
    const api = {
      workspaces: {
        ref: (id: string) => makeHandle(id),
        list: async () => ({
          entries: Array.from(metas.entries()).map(([id, m]) => ({ id, workspaceDirectory: tmp, metadata: { multiRepo: structuredClone(m) } })),
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      agents: {
        ref: (id: string) => ({
          id,
          address: { serverId: ORIGIN.hostId, agentId: id },
          refresh: async () => ({ agent: { id, workspaceId: ORIGIN.assistantWorkspaceId, provider: "hermes-acp", status: "idle" } }),
          timeline: { append: async () => ({ seq: 1, epoch: "ep" }), refetch: async () => ({ entries: [], hasOlder: false }) },
        }),
      },
    };
    const hub = new AssistantEventHub();
    const index = new MultiRepoIndex();

    const makeSeries = (wsId: string, base: MultiRepoMeta, count: number) => {
      let cur = base;
      const list: AssistantProjectEvent[] = [];
      for (let i = 1; i <= count; i += 1) {
        const res = appendEventToOutbox(cur, { dedupKey: `${wsId}:${i}`, kind: "blocker_reported", workspaceId: wsId, summary: `e${i}` }, `2026-12-26T00:00:${String(i % 60).padStart(2, "0")}.000Z`);
        cur = { ...cur, assistantEvents: res.outbox };
        list.push(res.event);
      }
      return { meta: cur, list };
    };

    // 1. 单工作区空 outbox 从 0 订阅：seq=2 先到，seq=1 与 seq=3 后到 -> 按序输出 [1, 2, 3]
    const seriesA = makeSeries(wsA, metaA, 3);
    const ac1 = new AbortController();
    const got1: number[] = [];
    await watchAssistantEvents(
      api as unknown as AiSessionPlanningPaseoApi,
      { sourceKind: ORIGIN.sourceKind, hostId: ORIGIN.hostId, assistantSessionId: ORIGIN.assistantSessionId, workspaceId: wsA, sinceSeq: 0 },
      { signal: ac1.signal, push: async (evt) => { got1.push(evt.seq); } },
      { index, assistantEventHub: hub },
    );
    assert.equal(await hub.publish(seriesA.list[1]!), 0, "缺失 seq=1 前不得推进 seq=2");
    assert.deepEqual(got1, []);
    await hub.publish(seriesA.list[0]!);
    await hub.publish(seriesA.list[2]!);
    assert.deepEqual(got1, [1, 2, 3]);
    ac1.abort();
    assert.equal(hub.subscriberCount(), 0, "abort 后应立即注销订阅并释放状态");

    // 2. 重连从 sinceSeq=1 起：先写入 1..3，回放仅得 [2,3]，再乱序到达 5 后到 4 -> [2,3,4,5]
    const seriesA5 = makeSeries(wsA, metaA, 5);
    metas.set(wsA, { ...metaA, assistantEvents: seriesA5.meta.assistantEvents && { ...seriesA5.meta.assistantEvents, lastSeq: 3, events: seriesA5.list.slice(0, 3) } });
    const ac2 = new AbortController();
    const got2: number[] = [];
    await watchAssistantEvents(
      api as unknown as AiSessionPlanningPaseoApi,
      { sourceKind: ORIGIN.sourceKind, hostId: ORIGIN.hostId, assistantSessionId: ORIGIN.assistantSessionId, workspaceId: wsA, sinceSeq: 1 },
      { signal: ac2.signal, push: async (evt) => { got2.push(evt.seq); } },
      { index, assistantEventHub: hub },
    );
    assert.deepEqual(got2, [2, 3]);
    await hub.publish(seriesA5.list[4]!);
    assert.deepEqual(got2, [2, 3], "seq=5 在缺 seq=4 时必须暂存");
    await hub.publish(seriesA5.list[3]!);
    assert.deepEqual(got2, [2, 3, 4, 5]);
    ac2.abort();

    // 3. 保留窗口裁切（105 条仅留 6..105）：从 sinceSeq=0 订阅并紧接着推送 106 不得卡死
    const seriesRet = makeSeries(wsA, metaA, 106);
    metas.set(wsA, {
      ...metaA,
      assistantEvents: {
        version: 1,
        lastSeq: 105,
        ackSeq: 0,
        events: seriesRet.list.slice(5, 105),
        dedupIndex: {},
      },
    });
    const ac3 = new AbortController();
    const got3: number[] = [];
    await watchAssistantEvents(
      api as unknown as AiSessionPlanningPaseoApi,
      { sourceKind: ORIGIN.sourceKind, hostId: ORIGIN.hostId, assistantSessionId: ORIGIN.assistantSessionId, workspaceId: wsA, sinceSeq: 0 },
      { signal: ac3.signal, push: async (evt) => { got3.push(evt.seq); } },
      { index, assistantEventHub: hub },
    );
    await hub.publish(seriesRet.list[105]!);
    assert.equal(got3.length, 101);
    assert.equal(got3[0], 6);
    assert.equal(got3[100], 106);
    ac3.abort();

    // 4. 多工作区订阅隔离：wsA 缺 seq=1 缓冲 seq=2 时，不阻塞 wsB 的 [1, 2]
    metas.set(wsA, metaA);
    metas.set(wsB, metaB);
    const seriesB = makeSeries(wsB, metaB, 2);
    const ac4 = new AbortController();
    const got4: string[] = [];
    await watchAssistantEvents(
      api as unknown as AiSessionPlanningPaseoApi,
      { sourceKind: ORIGIN.sourceKind, hostId: ORIGIN.hostId, assistantSessionId: ORIGIN.assistantSessionId, sinceSeq: 0 },
      { signal: ac4.signal, push: async (evt) => { got4.push(`${evt.workspaceId}:${evt.seq}`); } },
      { index, assistantEventHub: hub },
    );
    await hub.publish(seriesA.list[1]!);
    await hub.publish(seriesB.list[0]!);
    await hub.publish(seriesB.list[1]!);
    assert.deepEqual(got4, [`${wsB}:1`, `${wsB}:2`]);
    await hub.publish(seriesA.list[0]!);
    assert.deepEqual(got4, [`${wsB}:1`, `${wsB}:2`, `${wsA}:1`, `${wsA}:2`]);
    ac4.abort();
    hub.disposeAll();
  });

  it("R07 补强: sync_events 批次内后序事件被自动投递完成后不重复追加；延迟自动投递取得投递权后复核最新 outbox", async () => {
    const tmp = await mkTmpDir("r07-batch-stale-");
    const wsId = "ws-r07-batch";
    let meta = createBaseMeta(wsId, tmp, tmp, path.join(tmp, "svc-a"));
    const e1 = appendEventToOutbox(meta, { dedupKey: "r07b:1", kind: "member_attached", workspaceId: wsId, summary: "slow" }, "2026-12-26T00:00:01.000Z");
    meta = { ...meta, assistantEvents: e1.outbox };
    const e2 = appendEventToOutbox(meta, { dedupKey: "r07b:2", kind: "blocker_reported", workspaceId: wsId, summary: "auto" }, "2026-12-26T00:00:02.000Z");
    meta = { ...meta, assistantEvents: e2.outbox };

    const index = new MultiRepoIndex();
    index.set(wsId, meta);
    const hub = new AssistantEventHub();
    const written: Record<string, unknown>[] = [];
    const appendIds: string[] = [];
    let resolveEntered1!: () => void;
    let release1!: () => void;
    const entered1 = new Promise<void>((r) => { resolveEntered1 = r; });
    const wait1 = new Promise<void>((r) => { release1 = r; });

    const wsHandle = {
      id: wsId,
      title: "r07-batch",
      directory: tmp,
      get metadata() {
        return { multiRepo: structuredClone(meta) };
      },
      async refresh() {
        return wsHandle;
      },
      async setMetadata(patch: Record<string, unknown>) {
        if (patch.multiRepo) meta = MultiRepoMetaSchema.parse(patch.multiRepo);
      },
    };
    const api = {
      workspaces: {
        ref: () => wsHandle,
        list: async () => ({
          entries: [{ id: wsId, workspaceDirectory: tmp, metadata: { multiRepo: structuredClone(meta) } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      agents: {
        ref: (id: string) => ({
          id,
          address: { serverId: ORIGIN.hostId, agentId: id },
          refresh: async () => ({ agent: { id, workspaceId: ORIGIN.assistantWorkspaceId, provider: "hermes-acp", status: "idle" } }),
          timeline: {
            async append(item: Record<string, unknown>) {
              const idStr = String(item.id);
              appendIds.push(idStr);
              const seq = written.length + 1;
              written.push(makeSdkEntry(seq, { ...item, pluginId: "paseo-multi-repo" }));
              if (idStr === e1.event.eventId) {
                resolveEntered1();
                await wait1;
              }
              return { seq, epoch: "ep-r07b" };
            },
            async refetch() {
              return { entries: [...written], hasOlder: false };
            },
          },
        }),
      },
    };
    const deps = { routeRegistry: new AssistantRouteRegistry(), index, assistantEventHub: hub };
    const settings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: tmp };

    // 1. sync_events 卡在第 1 条时，自动投递完成第 2 条并落盘可见 -> sync 继续时不得用旧快照重投第 2 条
    const syncRun = assistantManageProject(
      api as unknown as AiSessionPlanningPaseoApi,
      settings,
      { ...ORIGIN, workspaceId: wsId, action: "sync_events", sinceSeq: 0, reconcileDelivery: true },
      deps,
    );
    await entered1;
    await deliverAndPersistAssistantEvent(api as unknown as AiSessionPlanningPaseoApi, wsId, meta, e2.event, { assistantEventHub: hub, index });
    assert.equal(meta.assistantEvents?.events[1]?.delivery.status, "timeline_appended");
    assert.equal(meta.assistantEvents?.events[1]?.delivery.timelineVisibleVerified, true);
    release1();
    await syncRun;
    assert.equal(appendIds.filter((id) => id === e1.event.eventId).length, 1);
    assert.equal(appendIds.filter((id) => id === e2.event.eventId).length, 1, "批次内旧快照不得重复 append 第 2 条");

    // 2. 反向：拿着旧 recorded 快照调用延迟自动投递 deliverAndPersistAssistantEvent / scheduleLockedAssistantEventDelivery -> 零重投
    await deliverAndPersistAssistantEvent(api as unknown as AiSessionPlanningPaseoApi, wsId, meta, e2.event, { assistantEventHub: hub, index });
    scheduleLockedAssistantEventDelivery({
      paseo: api as unknown as ProvisionerPaseoApi,
      workspaceId: wsId,
      origin: ORIGIN,
      event: e2.event,
      index,
      assistantEventHub: hub,
      operationName: "test:r07:stale-schedule",
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(appendIds.filter((id) => id === e2.event.eventId).length, 1, "延迟自动投递取得投递权后复核最新 outbox 不得重复 append");
  });

interface ActiveDeliveryContext {
  readonly eventId: string;
  readonly seq: number;
  readonly workspaceId: string;
}

/**
 * R05：通过每次传入的真实 hub.publish 边界将实际投递事件绑定到 AsyncLocalStorage，
 * 避免快照 Proxy 或共享变量把无关事件、Zod 解析或提前刷新误判为命中目标。
 */
function createDeliveryContextObserver(hub: AssistantEventHub) {
  const als = new AsyncLocalStorage<ActiveDeliveryContext | null>();
  const originalPublish = hub.publish.bind(hub);
  const publishMock = mock.method(hub, "publish", (event: AssistantProjectEvent) => {
    als.enterWith({
      eventId: event.eventId,
      seq: event.seq,
      workspaceId: event.workspaceId,
    });
    return originalPublish(event);
  });
  return {
    runOutsideDelivery<T>(fn: () => Promise<T>): Promise<T> {
      return als.run(null, fn);
    },
    capture(): ActiveDeliveryContext | null {
      return als.getStore() ?? null;
    },
    assertMatches(observed: ActiveDeliveryContext | null, expected: AssistantProjectEvent, label: string): void {
      assert.ok(observed, `${label} 放行屏障前缺少真实投递 AsyncLocalStorage 上下文`);
      assert.equal(observed.eventId, expected.eventId, `${label} 放行屏障前实际投递 eventId 不匹配`);
      assert.equal(observed.workspaceId, expected.workspaceId, `${label} 放行屏障前投递 workspaceId 不匹配`);
      assert.equal(observed.seq, expected.seq, `${label} 放行屏障前投递 seq 不匹配`);
    },
    restore(): void {
      publishMock.mock.restore();
    },
  };
}

  it("R05 回归 1a: 手工 sync_events 验源挂起期间收到迟到 ACK 且投影为空时不重复 append", async () => {
    const tmp = await mkTmpDir("r05-late-ack-1a-");
    const wsId = "ws-r05-late-ack-1a";
    let meta = createBaseMeta(wsId, tmp, tmp, path.join(tmp, "svc-a"));
    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const settings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: tmp };
    const deps = { routeRegistry: new AssistantRouteRegistry(), index, assistantEventHub: hub };
    const deliveryObserver = createDeliveryContextObserver(hub);

    const written: Record<string, unknown>[] = [];
    const appendIds: string[] = [];
    let pendingAppend: { resolve: (v: { seq: number; epoch: string }) => void; reject: (e: unknown) => void } | null = null;
    let rejectPendingAppend: () => void = () => {};
    let refreshHook: (() => Promise<void>) | null = null;

    const wsHandle = {
      id: wsId,
      title: "r05-late-ack-1a",
      directory: tmp,
      get metadata() {
        return { multiRepo: structuredClone(meta) };
      },
      async refresh() {
        return wsHandle;
      },
      async setMetadata(patch: Record<string, unknown>) {
        if (patch.multiRepo) meta = MultiRepoMetaSchema.parse(patch.multiRepo);
      },
    };

    const api = {
      workspaces: {
        ref: () => wsHandle,
        list: async () => ({
          entries: [{ id: wsId, workspaceDirectory: tmp, metadata: { multiRepo: structuredClone(meta) } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      agents: {
        ref: (id: string) => ({
          id,
          address: { serverId: ORIGIN.hostId, agentId: id },
          async refresh() {
            if (refreshHook) await refreshHook();
            return { agent: { id, workspaceId: ORIGIN.assistantWorkspaceId, provider: "hermes-acp", status: "idle" } };
          },
          timeline: {
            append(item: Record<string, unknown>) {
              appendIds.push(String(item.id));
              if (pendingAppend) {
                const seq = written.length + 1;
                written.push(makeSdkEntry(seq, { ...item, pluginId: "paseo-multi-repo" }));
                return Promise.resolve({ seq, epoch: "ep-late" });
              }
              return new Promise<{ seq: number; epoch: string }>((resolve, reject) => {
                rejectPendingAppend = () => {
                  rejectPendingAppend = () => {};
                  reject(new Error("R05_TEST_CLEANUP"));
                };
                pendingAppend = {
                  resolve: (val) => {
                    rejectPendingAppend = () => {};
                    written.push(makeSdkEntry(val.seq, { ...item, pluginId: "paseo-multi-repo" }));
                    resolve(val);
                  },
                  reject: (err) => {
                    rejectPendingAppend = () => {};
                    reject(err);
                  },
                };
              });
            },
            async refetch() {
              return { entries: [], hasOlder: false };
            },
          },
        }),
      },
    };

    const realSetTimeout = globalThis.setTimeout;
    let authResumeResolve: () => void = () => {};
    let syncAuthP: Promise<unknown> | null = null;
    try {
      const appended = appendEventToOutbox(
        meta,
        { dedupKey: "r05-late:inside-auth", kind: "member_attached", workspaceId: wsId, summary: "r05-late:inside-auth" },
        "2026-12-26T00:01:00.000Z",
      );
      meta = { ...meta, assistantEvents: appended.outbox };
      index.set(wsId, meta);
      const timerMock = mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...args: unknown[]) => {
        if (ms === 5000) {
          queueMicrotask(fn);
          return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
        }
        return realSetTimeout(fn, ms, ...(args as []));
      }) as typeof setTimeout);
      try {
        const res = await deliveryObserver.runOutsideDelivery(() =>
          deliverAndPersistAssistantEvent(
            api as unknown as AiSessionPlanningPaseoApi,
            wsId,
            meta,
            appended.event,
            { assistantEventHub: hub, index },
          ),
        );
        assert.equal(res.delivery.status, "delivery_unknown");
      } finally {
        timerMock.mock.restore();
      }
      const evAuth = appended.event;

      let authCalls = 0;
      let authEnteredResolve!: () => void;
      const authEntered = new Promise<void>((r) => { authEnteredResolve = r; });
      const authResume = new Promise<void>((r) => { authResumeResolve = r; });
      let observedAuthContext: ActiveDeliveryContext | null = null;
      refreshHook = async () => {
        authCalls += 1;
        // 第 2 次 refresh 对应 deliverAssistantEventToOrigin 内部验源
        if (authCalls === 2) {
          observedAuthContext = deliveryObserver.capture();
          authEnteredResolve();
          await authResume;
        }
      };
      syncAuthP = deliveryObserver.runOutsideDelivery(() =>
        assistantManageProject(
          api as unknown as AiSessionPlanningPaseoApi,
          settings,
          { ...ORIGIN, workspaceId: wsId, action: "sync_events", sinceSeq: 0, reconcileDelivery: true, ackSeq: evAuth.seq },
          deps,
        ),
      );
      await authEntered;
      deliveryObserver.assertMatches(observedAuthContext, evAuth, "1a");
      pendingAppend!.resolve({ seq: 1, epoch: "ep-late" });
      await new Promise((r) => realSetTimeout(r, 25));
      assert.equal(
        meta.assistantEvents?.events.find((e) => e.eventId === evAuth.eventId)?.delivery.status,
        "timeline_appended",
        "放行验源前迟到 ACK 应已完成持久化并触发缓存清理",
      );
      authResumeResolve();
      await syncAuthP;
      refreshHook = null;
      assert.equal(
        appendIds.filter((id) => id === evAuth.eventId).length,
        1,
        "验源期间收到迟到 ACK 且投影为空时不得重复 append",
      );
      assert.equal(
        meta.assistantEvents?.events.find((e) => e.eventId === evAuth.eventId)?.delivery.assistantConsumed,
        true,
      );
    } finally {
      refreshHook = null;
      authResumeResolve();
      rejectPendingAppend();
      await syncAuthP?.catch(() => {});
      deliveryObserver.restore();
      hub.disposeAll();
    }
  });

  it("R05 回归 1b: 独立 outbox 分页第 1 页挂起期间收到迟到 ACK 且投影为空时不重复 append", async () => {
    const tmp = await mkTmpDir("r05-late-ack-1b-");
    const wsId = "ws-r05-late-ack-1b";
    let meta = createBaseMeta(wsId, tmp, tmp, path.join(tmp, "svc-a"));
    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const settings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: tmp };
    const deps = { routeRegistry: new AssistantRouteRegistry(), index, assistantEventHub: hub };
    const deliveryObserver = createDeliveryContextObserver(hub);

    const written: Record<string, unknown>[] = [];
    const appendIds: string[] = [];
    let pendingAppend: { resolve: (v: { seq: number; epoch: string }) => void; reject: (e: unknown) => void } | null = null;
    let rejectPendingAppend: () => void = () => {};
    let refetchHook: ((opts?: { direction?: string; cursor?: { epoch: string; seq: number }; limit?: number }) => Promise<Record<string, unknown>>) | null = null;

    const wsHandle = {
      id: wsId,
      title: "r05-late-ack-1b",
      directory: tmp,
      get metadata() {
        return { multiRepo: structuredClone(meta) };
      },
      async refresh() {
        return wsHandle;
      },
      async setMetadata(patch: Record<string, unknown>) {
        if (patch.multiRepo) meta = MultiRepoMetaSchema.parse(patch.multiRepo);
      },
    };

    const api = {
      workspaces: {
        ref: () => wsHandle,
        list: async () => ({
          entries: [{ id: wsId, workspaceDirectory: tmp, metadata: { multiRepo: structuredClone(meta) } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      agents: {
        ref: (id: string) => ({
          id,
          address: { serverId: ORIGIN.hostId, agentId: id },
          async refresh() {
            return { agent: { id, workspaceId: ORIGIN.assistantWorkspaceId, provider: "hermes-acp", status: "idle" } };
          },
          timeline: {
            append(item: Record<string, unknown>) {
              appendIds.push(String(item.id));
              if (pendingAppend) {
                const seq = written.length + 1;
                written.push(makeSdkEntry(seq, { ...item, pluginId: "paseo-multi-repo" }));
                return Promise.resolve({ seq, epoch: "ep-late" });
              }
              return new Promise<{ seq: number; epoch: string }>((resolve, reject) => {
                rejectPendingAppend = () => {
                  rejectPendingAppend = () => {};
                  reject(new Error("R05_TEST_CLEANUP"));
                };
                pendingAppend = {
                  resolve: (val) => {
                    rejectPendingAppend = () => {};
                    written.push(makeSdkEntry(val.seq, { ...item, pluginId: "paseo-multi-repo" }));
                    resolve(val);
                  },
                  reject: (err) => {
                    rejectPendingAppend = () => {};
                    reject(err);
                  },
                };
              });
            },
            async refetch(opts?: { direction?: string; cursor?: { epoch: string; seq: number }; limit?: number }) {
              if (refetchHook) return await refetchHook(opts);
              return { entries: [], hasOlder: false };
            },
          },
        }),
      },
    };

    const realSetTimeout = globalThis.setTimeout;
    let page1ResumeResolve: () => void = () => {};
    let syncPageP: Promise<unknown> | null = null;
    try {
      const appended = appendEventToOutbox(
        meta,
        { dedupKey: "r05-late:inside-page", kind: "member_attached", workspaceId: wsId, summary: "r05-late:inside-page" },
        "2026-12-26T00:01:00.000Z",
      );
      meta = { ...meta, assistantEvents: appended.outbox };
      index.set(wsId, meta);
      const timerMock = mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...args: unknown[]) => {
        if (ms === 5000) {
          queueMicrotask(fn);
          return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
        }
        return realSetTimeout(fn, ms, ...(args as []));
      }) as typeof setTimeout);
      try {
        const res = await deliveryObserver.runOutsideDelivery(() =>
          deliverAndPersistAssistantEvent(
            api as unknown as AiSessionPlanningPaseoApi,
            wsId,
            meta,
            appended.event,
            { assistantEventHub: hub, index },
          ),
        );
        assert.equal(res.delivery.status, "delivery_unknown");
      } finally {
        timerMock.mock.restore();
      }
      const evPage = appended.event;
      assert.equal(meta.assistantEvents?.events.length, 1, "1b 必须使用独立 outbox，避免前序事件抢占分页屏障");

      let page1EnteredResolve!: () => void;
      const page1Entered = new Promise<void>((r) => { page1EnteredResolve = r; });
      const page1Resume = new Promise<void>((r) => { page1ResumeResolve = r; });
      let pagedCalls = 0;
      let observedPageContext: ActiveDeliveryContext | null = null;
      refetchHook = async (opts) => {
        pagedCalls += 1;
        if (pagedCalls === 1 && opts?.direction === "tail") {
          observedPageContext = deliveryObserver.capture();
          page1EnteredResolve();
          await page1Resume;
          return {
            entries: [makeSdkEntry(50, { type: "assistant_message", text: "filler" })],
            hasOlder: true,
            startCursor: { epoch: "ep-late", seq: 50 },
            endCursor: { epoch: "ep-late", seq: 50 },
            error: null,
          };
        }
        return { entries: [], hasOlder: false, startCursor: null, endCursor: null, error: null };
      };
      syncPageP = deliveryObserver.runOutsideDelivery(() =>
        assistantManageProject(
          api as unknown as AiSessionPlanningPaseoApi,
          settings,
          { ...ORIGIN, workspaceId: wsId, action: "sync_events", sinceSeq: 0, reconcileDelivery: true },
          deps,
        ),
      );
      await page1Entered;
      deliveryObserver.assertMatches(observedPageContext, evPage, "1b");
      pendingAppend!.resolve({ seq: 2, epoch: "ep-late" });
      await new Promise((r) => realSetTimeout(r, 25));
      page1ResumeResolve();
      await syncPageP;
      refetchHook = null;
      assert.equal(
        appendIds.filter((id) => id === evPage.eventId).length,
        1,
        "分页对账中途收到迟到 ACK 且投影为空时不得重复 append",
      );
      assert.equal(
        meta.assistantEvents?.events.find((e) => e.eventId === evPage.eventId)?.delivery.status,
        "timeline_appended",
      );
    } finally {
      refetchHook = null;
      page1ResumeResolve();
      rejectPendingAppend();
      await syncPageP?.catch(() => {});
      deliveryObserver.restore();
      hub.disposeAll();
    }
  });

  it("R05 回归 1c: 自动路径 deliverAndPersistAssistantEvent 验源挂起期间收到迟到 ACK 且投影为空时不重复 append", async () => {
    const tmp = await mkTmpDir("r05-late-ack-1c-");
    const wsId = "ws-r05-late-ack-1c";
    let meta = createBaseMeta(wsId, tmp, tmp, path.join(tmp, "svc-a"));
    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const deliveryObserver = createDeliveryContextObserver(hub);

    const written: Record<string, unknown>[] = [];
    const appendIds: string[] = [];
    let pendingAppend: { resolve: (v: { seq: number; epoch: string }) => void; reject: (e: unknown) => void } | null = null;
    let rejectPendingAppend: () => void = () => {};
    let refreshHook: (() => Promise<void>) | null = null;

    const wsHandle = {
      id: wsId,
      title: "r05-late-ack-1c",
      directory: tmp,
      get metadata() {
        return { multiRepo: structuredClone(meta) };
      },
      async refresh() {
        return wsHandle;
      },
      async setMetadata(patch: Record<string, unknown>) {
        if (patch.multiRepo) meta = MultiRepoMetaSchema.parse(patch.multiRepo);
      },
    };

    const api = {
      workspaces: {
        ref: () => wsHandle,
        list: async () => ({
          entries: [{ id: wsId, workspaceDirectory: tmp, metadata: { multiRepo: structuredClone(meta) } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      agents: {
        ref: (id: string) => ({
          id,
          address: { serverId: ORIGIN.hostId, agentId: id },
          async refresh() {
            if (refreshHook) await refreshHook();
            return { agent: { id, workspaceId: ORIGIN.assistantWorkspaceId, provider: "hermes-acp", status: "idle" } };
          },
          timeline: {
            append(item: Record<string, unknown>) {
              appendIds.push(String(item.id));
              if (pendingAppend) {
                const seq = written.length + 1;
                written.push(makeSdkEntry(seq, { ...item, pluginId: "paseo-multi-repo" }));
                return Promise.resolve({ seq, epoch: "ep-late" });
              }
              return new Promise<{ seq: number; epoch: string }>((resolve, reject) => {
                rejectPendingAppend = () => {
                  rejectPendingAppend = () => {};
                  reject(new Error("R05_TEST_CLEANUP"));
                };
                pendingAppend = {
                  resolve: (val) => {
                    rejectPendingAppend = () => {};
                    written.push(makeSdkEntry(val.seq, { ...item, pluginId: "paseo-multi-repo" }));
                    resolve(val);
                  },
                  reject: (err) => {
                    rejectPendingAppend = () => {};
                    reject(err);
                  },
                };
              });
            },
            async refetch() {
              return { entries: [], hasOlder: false };
            },
          },
        }),
      },
    };

    const realSetTimeout = globalThis.setTimeout;
    let autoResumeResolve: () => void = () => {};
    let autoDeliverP: Promise<AssistantProjectEvent> | null = null;
    try {
      const appended = appendEventToOutbox(
        meta,
        { dedupKey: "r05-late:auto-inside-auth", kind: "member_attached", workspaceId: wsId, summary: "r05-late:auto-inside-auth" },
        "2026-12-26T00:01:00.000Z",
      );
      meta = { ...meta, assistantEvents: appended.outbox };
      index.set(wsId, meta);
      const timerMock = mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...args: unknown[]) => {
        if (ms === 5000) {
          queueMicrotask(fn);
          return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
        }
        return realSetTimeout(fn, ms, ...(args as []));
      }) as typeof setTimeout);
      try {
        const res = await deliveryObserver.runOutsideDelivery(() =>
          deliverAndPersistAssistantEvent(
            api as unknown as AiSessionPlanningPaseoApi,
            wsId,
            meta,
            appended.event,
            { assistantEventHub: hub, index },
          ),
        );
        assert.equal(res.delivery.status, "delivery_unknown");
      } finally {
        timerMock.mock.restore();
      }
      const evAuto = appended.event;

      let autoEnteredResolve!: () => void;
      const autoEntered = new Promise<void>((r) => { autoEnteredResolve = r; });
      const autoResume = new Promise<void>((r) => { autoResumeResolve = r; });
      let autoRefreshCount = 0;
      let observedAutoContext: ActiveDeliveryContext | null = null;
      refreshHook = async () => {
        autoRefreshCount += 1;
        if (autoRefreshCount === 1) {
          observedAutoContext = deliveryObserver.capture();
          autoEnteredResolve();
          await autoResume;
        }
      };
      const staleUnknown = meta.assistantEvents!.events.find((e) => e.eventId === evAuto.eventId)!;
      autoDeliverP = deliveryObserver.runOutsideDelivery(() =>
        deliverAndPersistAssistantEvent(
          api as unknown as AiSessionPlanningPaseoApi,
          wsId,
          meta,
          staleUnknown,
          { assistantEventHub: hub, index },
        ),
      );
      await autoEntered;
      deliveryObserver.assertMatches(observedAutoContext, evAuto, "1c");
      pendingAppend!.resolve({ seq: 3, epoch: "ep-late" });
      await new Promise((r) => realSetTimeout(r, 25));
      autoResumeResolve();
      const autoFinal = await autoDeliverP;
      refreshHook = null;
      assert.equal(autoFinal.delivery.status, "timeline_appended");
      assert.equal(
        appendIds.filter((id) => id === evAuto.eventId).length,
        1,
        "自动补投验源期间收到迟到 ACK 且投影为空时不得重复 append",
      );
    } finally {
      refreshHook = null;
      autoResumeResolve();
      rejectPendingAppend();
      await autoDeliverP?.catch(() => {});
      deliveryObserver.restore();
      hub.disposeAll();
    }
  });

  it("R05 回归 1d: 独立 outbox 验源挂起期间原 append 确证显式拒绝后完整对账空页允许补投一次", async () => {
    const tmp = await mkTmpDir("r05-late-ack-1d-");
    const wsId = "ws-r05-late-ack-1d";
    let meta = createBaseMeta(wsId, tmp, tmp, path.join(tmp, "svc-a"));
    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const settings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: tmp };
    const deps = { routeRegistry: new AssistantRouteRegistry(), index, assistantEventHub: hub };
    const deliveryObserver = createDeliveryContextObserver(hub);

    const written: Record<string, unknown>[] = [];
    const appendIds: string[] = [];
    let pendingAppend: { resolve: (v: { seq: number; epoch: string }) => void; reject: (e: unknown) => void } | null = null;
    let rejectPendingAppend: () => void = () => {};
    let refreshHook: (() => Promise<void>) | null = null;

    const wsHandle = {
      id: wsId,
      title: "r05-late-ack-1d",
      directory: tmp,
      get metadata() {
        return { multiRepo: structuredClone(meta) };
      },
      async refresh() {
        return wsHandle;
      },
      async setMetadata(patch: Record<string, unknown>) {
        if (patch.multiRepo) meta = MultiRepoMetaSchema.parse(patch.multiRepo);
      },
    };

    const api = {
      workspaces: {
        ref: () => wsHandle,
        list: async () => ({
          entries: [{ id: wsId, workspaceDirectory: tmp, metadata: { multiRepo: structuredClone(meta) } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      agents: {
        ref: (id: string) => ({
          id,
          address: { serverId: ORIGIN.hostId, agentId: id },
          async refresh() {
            if (refreshHook) await refreshHook();
            return { agent: { id, workspaceId: ORIGIN.assistantWorkspaceId, provider: "hermes-acp", status: "idle" } };
          },
          timeline: {
            append(item: Record<string, unknown>) {
              appendIds.push(String(item.id));
              if (pendingAppend) {
                const seq = written.length + 1;
                written.push(makeSdkEntry(seq, { ...item, pluginId: "paseo-multi-repo" }));
                return Promise.resolve({ seq, epoch: "ep-late" });
              }
              return new Promise<{ seq: number; epoch: string }>((resolve, reject) => {
                rejectPendingAppend = () => {
                  rejectPendingAppend = () => {};
                  reject(new Error("R05_TEST_CLEANUP"));
                };
                pendingAppend = {
                  resolve: (val) => {
                    rejectPendingAppend = () => {};
                    written.push(makeSdkEntry(val.seq, { ...item, pluginId: "paseo-multi-repo" }));
                    resolve(val);
                  },
                  reject: (err) => {
                    rejectPendingAppend = () => {};
                    reject(err);
                  },
                };
              });
            },
            async refetch() {
              return { entries: [], hasOlder: false };
            },
          },
        }),
      },
    };

    const realSetTimeout = globalThis.setTimeout;
    let failResumeResolve: () => void = () => {};
    let syncFailP: Promise<Awaited<ReturnType<typeof assistantManageProject>>> | null = null;
    try {
      const appended = appendEventToOutbox(
        meta,
        { dedupKey: "r05-late:confirmed-reject", kind: "member_attached", workspaceId: wsId, summary: "r05-late:confirmed-reject" },
        "2026-12-26T00:01:00.000Z",
      );
      meta = { ...meta, assistantEvents: appended.outbox };
      index.set(wsId, meta);
      const timerMock = mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...args: unknown[]) => {
        if (ms === 5000) {
          queueMicrotask(fn);
          return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
        }
        return realSetTimeout(fn, ms, ...(args as []));
      }) as typeof setTimeout);
      try {
        const res = await deliveryObserver.runOutsideDelivery(() =>
          deliverAndPersistAssistantEvent(
            api as unknown as AiSessionPlanningPaseoApi,
            wsId,
            meta,
            appended.event,
            { assistantEventHub: hub, index },
          ),
        );
        assert.equal(res.delivery.status, "delivery_unknown");
      } finally {
        timerMock.mock.restore();
      }
      const evFail = appended.event;
      assert.equal(meta.assistantEvents?.events.length, 1, "1d 必须使用独立 outbox，避免前序事件抢占验源屏障");

      let failEnteredResolve!: () => void;
      const failEntered = new Promise<void>((r) => { failEnteredResolve = r; });
      const failResume = new Promise<void>((r) => { failResumeResolve = r; });
      let failRefreshCalls = 0;
      let observedFailContext: ActiveDeliveryContext | null = null;
      refreshHook = async () => {
        failRefreshCalls += 1;
        if (failRefreshCalls === 2) {
          observedFailContext = deliveryObserver.capture();
          failEnteredResolve();
          await failResume;
        }
      };
      syncFailP = deliveryObserver.runOutsideDelivery(() =>
        assistantManageProject(
          api as unknown as AiSessionPlanningPaseoApi,
          settings,
          { ...ORIGIN, workspaceId: wsId, action: "sync_events", sinceSeq: 0, reconcileDelivery: true },
          deps,
        ),
      );
      await failEntered;
      deliveryObserver.assertMatches(observedFailContext, evFail, "1d");
      pendingAppend!.reject(new Error("BAD_REQUEST_REJECTED"));
      await new Promise((r) => realSetTimeout(r, 25));
      failResumeResolve();
      const syncFailRes = await syncFailP;
      refreshHook = null;
      const evFailAfter = syncFailRes.events?.find((e) => e.eventId === evFail.eventId);
      assert.equal(evFailAfter?.delivery.status, "timeline_appended");
      assert.equal(
        appendIds.filter((id) => id === evFail.eventId).length,
        2,
        "确证失败且完整对账空页后应允许重试 append 一次",
      );
    } finally {
      refreshHook = null;
      failResumeResolve();
      rejectPendingAppend();
      await syncFailP?.catch(() => {});
      deliveryObserver.restore();
      hub.disposeAll();
    }
  });

  it("R06 回归: 发布前单次读取超时、授权保存后主控创建抛错恢复、跨工作区/来源隔离、补齐失败自愈与重放并发保序", async () => {
    const tmp = await mkTmpDir("r06-gap-heal-");
    const wsA = "ws-r06-heal-a";
    const wsB = "ws-r06-heal-b";
    const wsOther = "ws-r06-heal-other";
    const otherOrigin = {
      ...ORIGIN,
      assistantSessionId: "ast-r06-other",
      taskKey: "task:r06-other",
    };

    const metas = new Map<string, MultiRepoMeta>();
    const seedWs = (id: string, ledMode: "assistant_led" | "project_led" = "assistant_led", orig = ORIGIN) => {
      const base = createBaseMeta(id, tmp, tmp, path.join(tmp, id));
      const nextOrigin = { ...orig, ledMode };
      const projectState = buildInitialAssistantProjectState({
        origin: nextOrigin,
        ledMode,
        nowIso: "2026-12-26T00:00:00.000Z",
      });
      const draft: MultiRepoMeta = {
        ...base,
        assistantOrigin: nextOrigin,
        projectState,
      };
      const digest = computeDevAuthorizationScopeDigest(id, draft);
      draft.projectState!.owner.devAuthorization =
        ledMode === "project_led"
          ? {
              status: "pending",
              scopeDigest: digest,
              requiredDirective: buildDevAuthorizationDirective({
                taskKey: nextOrigin.taskKey,
                workspaceId: id,
                scopeDigest: digest,
              }),
              challengeIssuedAt: "2026-12-26T00:00:00.000Z",
            }
          : { status: "authorized", scopeDigest: digest, verifiedScopeDigest: digest };
      draft.projectState!.members = [{ ...base.projectState!.members[0]!, updatedAt: "2026-12-26T00:00:00.000Z" }];
      draft.projectState!.stage = ledMode === "project_led" ? "repos_ready_awaiting_dev_auth" : "in_progress";
      metas.set(id, MultiRepoMetaSchema.parse(draft));
    };

    seedWs(wsA);
    seedWs(wsB);
    seedWs(wsOther, "assistant_led", otherOrigin);

    const index = new MultiRepoIndex();
    const hub = new AssistantEventHub();
    const deps = { routeRegistry: new AssistantRouteRegistry(), index, assistantEventHub: hub };
    const settings = {
      ...DEFAULT_MULTI_REPO_SETTINGS,
      workspaceBaseDir: tmp,
      ai: { ...DEFAULT_MULTI_REPO_SETTINGS.ai, leadProfileId: "prof-r06" },
    };

    let failNextRefreshWs: string | null = null;
    let failNextSetMetaMatch: ((meta: MultiRepoMeta) => boolean) | null = null;
    let authTimelineEntries: Record<string, unknown>[] = [];
    let createdLeadCount = 0;

    const makeWsHandle = (id: string) => {
      const h = {
        id,
        title: id,
        directory: tmp,
        get metadata() {
          return { multiRepo: structuredClone(metas.get(id)!) };
        },
        async refresh() {
          if (failNextRefreshWs === id) {
            failNextRefreshWs = null;
            throw Object.assign(new Error("No response to fetch_workspaces_request after 1ms"), {
              code: "DAEMON_REQUEST_TIMEOUT",
            });
          }
          return h;
        },
        async setMetadata(patch: Record<string, unknown>) {
          if (patch.multiRepo) {
            const parsed = MultiRepoMetaSchema.parse(patch.multiRepo);
            if (failNextSetMetaMatch?.(parsed)) {
              failNextSetMetaMatch = null;
              throw new Error("simulated persistCreatedProjectLeadId failure");
            }
            metas.set(id, parsed);
          }
        },
      };
      return h;
    };

    const api = {
      workspaces: {
        ref: (id: string) => makeWsHandle(id),
        list: async () => ({
          entries: Array.from(metas.entries()).map(([id, m]) => ({
            id,
            workspaceDirectory: tmp,
            metadata: { multiRepo: structuredClone(m) },
          })),
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      agents: {
        create: async (input: { cwd: string }) => {
          createdLeadCount += 1;
          return { id: `lead-r06-${createdLeadCount}`, cwd: input.cwd, workspaceId: wsA, send: async () => ({}) };
        },
        ref: (id: string) => ({
          id,
          address: { serverId: ORIGIN.hostId, agentId: id },
          refresh: async () => ({
            agent: {
              id,
              workspaceId: id.startsWith("lead-") ? wsA : ORIGIN.assistantWorkspaceId,
              provider: id.startsWith("lead-") ? "codex" : "hermes-acp",
              status: "idle",
            },
          }),
          archive: async () => ({ archivedAt: "2026-12-26T00:05:00.000Z" }),
          send: async () => ({}),
          timeline: {
            append: async () => ({ seq: 1, epoch: "ep-r06-heal" }),
            refetch: async () => ({ entries: authTimelineEntries, hasOlder: false }),
          },
        }),
      },
      config: {
        get: async () => ({ config: { agentProfiles: [{ id: "prof-r06", provider: "codex", model: "m1" }] } }),
      },
      providers: {
        listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
      },
    };

    // 2a. 发布前单次读取超时：第 1 条跳过发布，第 2 条成功时无需 sync_events 自动按序收到 [1, 2]，sync 后不重推
    const acA = new AbortController();
    const liveA: number[] = [];
    await watchAssistantEvents(
      api as unknown as AiSessionPlanningPaseoApi,
      { sourceKind: ORIGIN.sourceKind, hostId: ORIGIN.hostId, assistantSessionId: ORIGIN.assistantSessionId, workspaceId: wsA, sinceSeq: 0 },
      { signal: acA.signal, push: async (evt) => { liveA.push(evt.seq); } },
      deps,
    );
    let armTimeoutOnSeq1 = true;
    const origRef = api.workspaces.ref;
    api.workspaces.ref = (id: string) => {
      const h = origRef(id);
      const origSet = h.setMetadata;
      h.setMetadata = async (patch: Record<string, unknown>) => {
        await origSet(patch);
        if (armTimeoutOnSeq1 && id === wsA && metas.get(wsA)?.assistantEvents?.lastSeq === 1) {
          armTimeoutOnSeq1 = false;
          failNextRefreshWs = wsA;
        }
      };
      return h;
    };
    await assistantManageProject(
      api as unknown as AiSessionPlanningPaseoApi,
      settings,
      { ...ORIGIN, workspaceId: wsA, action: "update_progress", addBlocker: { id: "b1", summary: "first" } },
      deps,
    );
    await assistantManageProject(
      api as unknown as AiSessionPlanningPaseoApi,
      settings,
      { ...ORIGIN, workspaceId: wsA, action: "update_progress", addBlocker: { id: "b2", summary: "second" } },
      deps,
    );
    api.workspaces.ref = origRef;
    assert.deepEqual(liveA, [1, 2], "单次发布前读取超时后，下一条事件应自动从已核验 outbox 补齐 [1, 2] 且不依赖 sync");
    await assistantManageProject(
      api as unknown as AiSessionPlanningPaseoApi,
      settings,
      { ...ORIGIN, workspaceId: wsA, action: "sync_events", sinceSeq: 0, reconcileDelivery: true },
      deps,
    );
    assert.deepEqual(liveA, [1, 2], "后续 sync_events 不得向同一在线订阅重复推送已补齐事件");
    acA.abort();

    // 2b. 授权事件已保存但主控落盘抛错跳过发布 -> 重试成功与后续事件自动按序自愈 [1, 2, 3]
    seedWs(wsA, "project_led");
    const scopeDigest = computeDevAuthorizationScopeDigest(wsA, metas.get(wsA)!);
    const consent = buildDevAuthorizationDirective({ taskKey: ORIGIN.taskKey, workspaceId: wsA, scopeDigest });
    authTimelineEntries = [
      makeSdkEntry(1, { type: "user_message", text: consent, messageId: "msg-r06-auth" }, "2026-12-26T00:00:05.000Z"),
    ];
    const acLead = new AbortController();
    const liveLead: Array<[number, string]> = [];
    await watchAssistantEvents(
      api as unknown as AiSessionPlanningPaseoApi,
      { sourceKind: ORIGIN.sourceKind, hostId: ORIGIN.hostId, assistantSessionId: ORIGIN.assistantSessionId, workspaceId: wsA, sinceSeq: 0 },
      { signal: acLead.signal, push: async (evt) => { liveLead.push([evt.seq, evt.kind]); } },
      deps,
    );
    failNextSetMetaMatch = (m) => Boolean(m.devLeadSession?.status === "creating" && m.devLeadSession.agentId);
    await assert.rejects(
      assistantManageProject(
        api as unknown as AiSessionPlanningPaseoApi,
        settings,
        { ...ORIGIN, workspaceId: wsA, action: "authorize_dev", userMessageId: "msg-r06-auth", launchProjectLeadIfProjectLed: true },
        deps,
      ),
      /persistCreatedProjectLeadId/,
    );
    assert.equal(metas.get(wsA)?.assistantEvents?.lastSeq, 1);
    await assistantManageProject(
      api as unknown as AiSessionPlanningPaseoApi,
      settings,
      { ...ORIGIN, workspaceId: wsA, action: "authorize_dev", userMessageId: "msg-r06-auth", launchProjectLeadIfProjectLed: true },
      deps,
    );
    await assistantManageProject(
      api as unknown as AiSessionPlanningPaseoApi,
      settings,
      { ...ORIGIN, workspaceId: wsA, action: "update_progress", addBlocker: { id: "b-lead", summary: "after retry" } },
      deps,
    );
    assert.deepEqual(
      liveLead,
      [
        [1, "dev_authorized"],
        [2, "dev_lead_started"],
        [3, "blocker_reported"],
      ],
      "授权已保存而主控创建抛错后，重试成功与后续更新必须无需 sync 自动按序送达 [1, 2, 3]",
    );
    acLead.abort();

    // 2c. 跨工作区/跨来源隔离 + 首次补齐读取失败后下一条恢复 + 重放/接入并发保序不死锁
    seedWs(wsA);
    seedWs(wsB);
    seedWs(wsOther, "assistant_led", otherOrigin);
    // 给 wsB 与 wsOther 先持久化 1 条事件，确保 wsA 缺号补齐绝不串流
    const bEvt = appendEventToOutbox(metas.get(wsB)!, { dedupKey: "b:1", kind: "blocker_reported", workspaceId: wsB, summary: "b1" }, "2026-12-26T00:01:00.000Z");
    metas.set(wsB, { ...metas.get(wsB)!, assistantEvents: bEvt.outbox });
    const otherEvt = appendEventToOutbox(metas.get(wsOther)!, { dedupKey: "o:1", kind: "blocker_reported", workspaceId: wsOther, summary: "o1" }, "2026-12-26T00:01:00.000Z");
    metas.set(wsOther, { ...metas.get(wsOther)!, assistantEvents: otherEvt.outbox });

    const acIso = new AbortController();
    const liveIso: string[] = [];
    await watchAssistantEvents(
      api as unknown as AiSessionPlanningPaseoApi,
      { sourceKind: ORIGIN.sourceKind, hostId: ORIGIN.hostId, assistantSessionId: ORIGIN.assistantSessionId, workspaceId: wsA, sinceSeq: 0 },
      { signal: acIso.signal, push: async (evt) => { liveIso.push(`${evt.workspaceId}:${evt.seq}`); } },
      deps,
    );
    const a1 = appendEventToOutbox(metas.get(wsA)!, { dedupKey: "a:1", kind: "blocker_reported", workspaceId: wsA, summary: "a1" }, "2026-12-26T00:01:01.000Z");
    metas.set(wsA, { ...metas.get(wsA)!, assistantEvents: a1.outbox });
    const a2 = appendEventToOutbox(metas.get(wsA)!, { dedupKey: "a:2", kind: "blocker_reported", workspaceId: wsA, summary: "a2" }, "2026-12-26T00:01:02.000Z");
    metas.set(wsA, { ...metas.get(wsA)!, assistantEvents: a2.outbox });
    const a3 = appendEventToOutbox(metas.get(wsA)!, { dedupKey: "a:3", kind: "blocker_reported", workspaceId: wsA, summary: "a3" }, "2026-12-26T00:01:03.000Z");
    metas.set(wsA, { ...metas.get(wsA)!, assistantEvents: a3.outbox });

    // 首次补齐时 refresh 临时失败 -> 不推进水位；下一条 seq=3 到达且读取恢复 -> 一次按序送达 [1, 2, 3]
    failNextRefreshWs = wsA;
    await hub.publish(a2.event);
    assert.deepEqual(liveIso, [], "补齐读取失败时不得越过缺口推进 seq=2");
    await hub.publish(bEvt.event);
    await hub.publish(otherEvt.event);
    await hub.publish(a3.event);
    assert.deepEqual(liveIso, [`${wsA}:1`, `${wsA}:2`, `${wsA}:3`], "补齐恢复后按序输出 [1, 2, 3] 且绝不串工作区或来源");
    acIso.abort();

    // 重放与带缺口实时接入并发交错：重放挂起在 evt1 时并发发布 evt2，无死锁且保序不重
    seedWs(wsA);
    const r1 = appendEventToOutbox(metas.get(wsA)!, { dedupKey: "r:1", kind: "blocker_reported", workspaceId: wsA, summary: "r1" }, "2026-12-26T00:02:01.000Z");
    metas.set(wsA, { ...metas.get(wsA)!, assistantEvents: r1.outbox });
    const r2 = appendEventToOutbox(metas.get(wsA)!, { dedupKey: "r:2", kind: "blocker_reported", workspaceId: wsA, summary: "r2" }, "2026-12-26T00:02:02.000Z");

    const acRace = new AbortController();
    const liveRace: number[] = [];
    let firstPushEnteredResolve!: () => void;
    let firstPushReleaseResolve!: () => void;
    const firstPushEntered = new Promise<void>((r) => { firstPushEnteredResolve = r; });
    const firstPushRelease = new Promise<void>((r) => { firstPushReleaseResolve = r; });
    let blockedOnce = false;
    const watchRaceP = watchAssistantEvents(
      api as unknown as AiSessionPlanningPaseoApi,
      { sourceKind: ORIGIN.sourceKind, hostId: ORIGIN.hostId, assistantSessionId: ORIGIN.assistantSessionId, workspaceId: wsA, sinceSeq: 0 },
      {
        signal: acRace.signal,
        push: async (evt) => {
          if (!blockedOnce && evt.seq === 1) {
            blockedOnce = true;
            firstPushEnteredResolve();
            await firstPushRelease;
          }
          liveRace.push(evt.seq);
        },
      },
      deps,
    );
    await firstPushEntered;
    metas.set(wsA, { ...metas.get(wsA)!, assistantEvents: r2.outbox });
    const pub2P = hub.publish(r2.event);
    firstPushReleaseResolve();
    await Promise.all([watchRaceP, pub2P]);
    assert.deepEqual(liveRace, [1, 2], "重放与缺号实时发布并发时必须保序、不重复、不死锁");
    acRace.abort();
    hub.disposeAll();
  });
});
