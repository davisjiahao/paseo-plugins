import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  AgentSnapshotPayloadSchema,
  AgentTimelineEntryPayloadSchema,
  ListProviderModesResponseMessageSchema,
  SendAgentMessageResponseMessageSchema,
  SetAgentModeResponseMessageSchema,
} from "@getpaseo/protocol/messages";
import {
  AssistantEventHub,
  buildInitialAssistantProjectState,
  computeDevAuthorizationScopeDigest,
} from "../server/assistant-events";
import { AssistantRouteRegistry, assistantManageProject, assistantQueryWorkspace } from "../server/assistant-route";
import { MultiRepoIndex } from "../server/multi-repo-index";
import { loadRepoStandardsForMember } from "../server/repo-standards";
import { MultiRepoMetaSchema, MultiRepoSettingsSchema, type MultiRepoMeta } from "../shared/schema";

const createdTmpDirs: string[] = [];

async function mkTmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  createdTmpDirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(
    createdTmpDirs.map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTimelineRow(seq: number, nowIso: string, item: Record<string, unknown>) {
  return AgentTimelineEntryPayloadSchema.parse({
    provider: "codex",
    timestamp: nowIso,
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [],
    collapsed: [],
    item,
  });
}

/**
 * 轻量真实 SDK（createPaseoApi）+ 模拟宿主夹具，专门验证 bind_executor 的 R01/R02/R08 契约。
 */
async function createDispatchFixture(
  prefix: string,
  fixtureOpts: { readonly fixedNowIso?: string; readonly initGitHead?: boolean } = {},
) {
  const tmp = await mkTmpDir(prefix);
  const worktreePath = path.join(tmp, "svc-worktree");
  const rootDir = path.join(tmp, "root");
  const memoryRoot = path.join(tmp, "no-memory");
  await fs.mkdir(worktreePath, { recursive: true });
  await fs.mkdir(rootDir, { recursive: true });
  await fs.writeFile(path.join(worktreePath, "AGENTS.md"), "# Service Rules\n- Keep deterministic tests\n", "utf8");
  if (fixtureOpts.initGitHead) {
    execFileSync("git", ["init", "-q"], { cwd: worktreePath });
    execFileSync("git", ["config", "user.email", "offline@example.invalid"], { cwd: worktreePath });
    execFileSync("git", ["config", "user.name", "Offline Test"], { cwd: worktreePath });
    execFileSync("git", ["add", "AGENTS.md"], { cwd: worktreePath });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: worktreePath });
  }

  const nowIso = fixtureOpts.fixedNowIso ?? "2026-12-26T00:00:00.000Z";
  const workspaceId = "ws-dispatch-fix";
  const origin = {
    sourceKind: "hermes-assistant" as const,
    hostId: "host-r0128",
    assistantSessionId: "hermes-main-r0128",
    assistantWorkspaceId: "ws-assistant-chat",
    taskKey: `task:${prefix}`,
  };
  const repo = {
    id: "repo-svc-1",
    alias: "svc",
    projectId: "proj-svc-1",
    baseBranch: "main",
    branch: "feat/r0128",
    repoRoot: worktreePath,
    worktreePath,
  };

  const assistantOrigin = { ...origin, ledMode: "assistant_led" as const };
  const initialMetaRaw = {
    version: 1 as const,
    kind: "multi-repo" as const,
    slug: "dispatch-fix",
    rootDir,
    planningPhase: "ready" as const,
    repos: [repo],
    assistantOrigin,
    projectState: buildInitialAssistantProjectState({
      origin: assistantOrigin,
      ledMode: "assistant_led",
      nowIso,
    }),
  };
  const scopeDigest = computeDevAuthorizationScopeDigest(workspaceId, initialMetaRaw);
  initialMetaRaw.projectState.owner.devAuthorization = {
    status: "authorized",
    scopeDigest,
    verifiedScopeDigest: scopeDigest,
  };
  initialMetaRaw.projectState.members = [
    {
      repoId: repo.id,
      alias: repo.alias,
      projectId: repo.projectId,
      repoRoot: repo.repoRoot,
      worktreePath: repo.worktreePath,
      baseBranch: repo.baseBranch,
      branch: repo.branch,
      dependsOn: [],
      verification: [],
      updatedAt: nowIso,
    },
  ];
  initialMetaRaw.projectState.stage = "in_progress";

  // 使用 JSON 深拷贝模拟真实宿主持久层（可模拟进程重启/重读元数据）
  let persistedMetaJson = JSON.stringify(MultiRepoMetaSchema.parse(initialMetaRaw));
  const index = new MultiRepoIndex();
  index.set(workspaceId, MultiRepoMetaSchema.parse(JSON.parse(persistedMetaJson)));

  const creates: Array<{ id: string; clientMessageId?: string; prompt?: string }> = [];
  const sends: Array<{ agentId: string; messageId?: string; text: string }> = [];
  const timelineFetchCalls: Array<{ agentId: string; options?: Record<string, unknown> }> = [];

  let onCreateAgent:
    | ((input: Record<string, unknown>, defaultImpl: () => Promise<{ id: string; cwd: string; workspaceId: string }>) => Promise<{ id: string; cwd: string; workspaceId: string }>)
    | undefined;
  let onSendAgentMessage:
    | ((agentId: string, text: string, opts: { messageId?: string } | undefined, defaultImpl: () => Promise<Record<string, never>>) => Promise<Record<string, never>>)
    | undefined;
  let onFetchAgentTimeline:
    | ((agentId: string, opts?: Record<string, unknown>) => Promise<Record<string, unknown>>)
    | undefined;
  let onFetchAgent:
    | ((agentId: string, defaultImpl: () => Promise<{ agent: Record<string, unknown> }>) => Promise<{ agent: Record<string, unknown> }>)
    | undefined;
  let onListProviderModes:
    | ((provider?: string) => Promise<{ modes: Array<{ id: string; label?: string }> }>)
    | undefined;
  let onFindWorkspace:
    | ((defaultImpl: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>)
    | undefined;
  let onPersistMeta: ((nextMeta: MultiRepoMeta) => void | Promise<void>) | undefined;
  let repoRole: "write" | "reference" = "write";

  const assistantSnapshot = {
    id: origin.assistantSessionId,
    workspaceId: origin.assistantWorkspaceId,
    provider: "hermes-acp",
  };

  const daemon = {
    getLastServerInfoMessage: () => ({ serverId: origin.hostId }),
    findWorkspace: async () => {
      const defaultImpl = async () => ({
        id: workspaceId,
        title: "Dispatch Fixture",
        workspaceDirectory: rootDir,
        metadata: { multiRepo: JSON.parse(persistedMetaJson) },
      });
      if (onFindWorkspace) {
        return await onFindWorkspace(defaultImpl);
      }
      return await defaultImpl();
    },
    updateWorkspaceMetadata: async (_wsId: string, patch: Record<string, unknown>) => {
      if (patch.multiRepo) {
        const parsed = MultiRepoMetaSchema.parse(patch.multiRepo);
        if (onPersistMeta) await onPersistMeta(parsed);
        persistedMetaJson = JSON.stringify(parsed);
      }
      return {
        id: workspaceId,
        workspaceDirectory: rootDir,
        metadata: { multiRepo: JSON.parse(persistedMetaJson) },
      };
    },
    setWorkspaceMetadata: async (_wsId: string, patch: Record<string, unknown>) => {
      if (patch.multiRepo) {
        const parsed = MultiRepoMetaSchema.parse(patch.multiRepo);
        if (onPersistMeta) await onPersistMeta(parsed);
        persistedMetaJson = JSON.stringify(parsed);
      }
      return {
        id: workspaceId,
        workspaceDirectory: rootDir,
        metadata: { multiRepo: JSON.parse(persistedMetaJson) },
      };
    },
    createAgent: async (input: Record<string, unknown>) => {
      const defaultImpl = async () => {
        const id = `worker-${creates.length + 1}`;
        creates.push({
          id,
          clientMessageId: typeof input.clientMessageId === "string" ? input.clientMessageId : undefined,
          prompt: typeof input.prompt === "string" ? input.prompt : undefined,
        });
        const cfg = (input.config ?? {}) as { cwd?: string };
        return { id, cwd: cfg.cwd ?? worktreePath, workspaceId };
      };
      if (onCreateAgent) {
        return await onCreateAgent(input, defaultImpl);
      }
      return await defaultImpl();
    },
    sendAgentMessage: async (agentId: string, text: string, opts?: { messageId?: string }) => {
      const defaultImpl = async () => {
        sends.push({ agentId, messageId: opts?.messageId, text });
        return {};
      };
      if (onSendAgentMessage) {
        return await onSendAgentMessage(agentId, text, opts, defaultImpl);
      }
      return await defaultImpl();
    },
    fetchAgent: async ({ agentId }: { agentId: string }) => {
      const defaultImpl = async () => ({
        agent:
          agentId === origin.assistantSessionId
            ? assistantSnapshot
            : {
                id: agentId,
                provider: "codex",
                workspaceId,
                cwd: worktreePath,
                metadata: { multiRepoRole: "service-worker" },
              },
      });
      if (onFetchAgent) {
        return await onFetchAgent(agentId, defaultImpl);
      }
      return await defaultImpl();
    },
    listProviderModes: async (provider?: string) =>
      onListProviderModes
        ? await onListProviderModes(provider)
        : {
            modes: [
              { id: "full-access", label: "write" },
              { id: "read-only", label: "read only" },
              { id: "plan", label: "plan" },
            ],
          },
    fetchAgentTimeline: async (agentId: string, opts?: Record<string, unknown>) => {
      timelineFetchCalls.push({ agentId, options: opts });
      if (onFetchAgentTimeline) {
        return await onFetchAgentTimeline(agentId, opts);
      }
      return {
        entries: [],
        hasOlder: false,
        hasNewer: false,
        gap: false,
        staleCursor: false,
        startCursor: null,
        endCursor: null,
        error: null,
      };
    },
    appendAgentTimelineItem: async () => ({ seq: 1, epoch: "fixture" }),
    archiveAgent: async () => {},
  };

  const api = createPaseoApi(daemon as never);
  const { snapshot: standards } = await loadRepoStandardsForMember(repo, {
    projectsMemoryRootDir: memoryRoot,
  });
  let routeRegistry = new AssistantRouteRegistry();
  const assistantEventHub = new AssistantEventHub();

  const makeDeps = () => ({
    index,
    projectsMemoryRootDir: memoryRoot,
    routeRegistry,
    assistantEventHub,
    ...(fixtureOpts.fixedNowIso ? { nowFn: () => new Date(fixtureOpts.fixedNowIso!) } : {}),
  });

  const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: tmp });

  const bind = (
    taskDispatchId: string | undefined,
    extra: Record<string, unknown> = { spawn: { provider: "codex/model" } },
    taskPrompt = taskDispatchId ? `prompt-for-${taskDispatchId}` : undefined,
  ) =>
    assistantManageProject(
      api as never,
      settings,
      {
        ...origin,
        workspaceId,
        action: "bind_executor",
        repoAlias: repo.alias,
        expectedStandardsDigest: standards.digest,
        ...(taskDispatchId ? { taskDispatchId } : {}),
        ...(taskPrompt !== undefined ? { taskPrompt } : {}),
        ...extra,
      } as never,
      makeDeps(),
    );

  const updateProgress = (patch: Record<string, unknown>) =>
    assistantManageProject(
      api as never,
      settings,
      {
        ...origin,
        workspaceId,
        action: "update_progress",
        ...patch,
      } as never,
      makeDeps(),
    );

  const syncEvents = (extra: Record<string, unknown> = {}) =>
    assistantManageProject(
      api as never,
      settings,
      {
        ...origin,
        workspaceId,
        action: "sync_events",
        sinceSeq: 0,
        reconcileDelivery: false,
        ...extra,
      } as never,
      makeDeps(),
    );

  const query = () =>
    assistantQueryWorkspace(
      api as never,
      {
        ...origin,
        workspaceId,
      } as never,
      makeDeps(),
    );

  return {
    nowIso,
    workspaceId,
    origin,
    repo,
    api,
    creates,
    sends,
    timelineFetchCalls,
    bind,
    updateProgress,
    syncEvents,
    query,
    getMeta: (): MultiRepoMeta => MultiRepoMetaSchema.parse(JSON.parse(persistedMetaJson)),
    mutateMeta: (fn: (meta: MultiRepoMeta) => MultiRepoMeta) => {
      const next = MultiRepoMetaSchema.parse(fn(MultiRepoMetaSchema.parse(JSON.parse(persistedMetaJson))));
      persistedMetaJson = JSON.stringify(next);
      index.set(workspaceId, next);
    },
    simulateRestartReload: () => {
      // 清空进程内单飞表与索引，强制从持久化 JSON 重新加载元数据
      routeRegistry = new AssistantRouteRegistry();
      index.delete(workspaceId);
    },
    setOnCreateAgent: (fn: typeof onCreateAgent) => {
      onCreateAgent = fn;
    },
    setOnSendAgentMessage: (fn: typeof onSendAgentMessage) => {
      onSendAgentMessage = fn;
    },
    setOnFetchAgentTimeline: (fn: typeof onFetchAgentTimeline) => {
      onFetchAgentTimeline = fn;
    },
    setOnFetchAgent: (fn: typeof onFetchAgent) => {
      onFetchAgent = fn;
    },
    setOnListProviderModes: (fn: typeof onListProviderModes) => {
      onListProviderModes = fn;
    },
    setOnFindWorkspace: (fn: typeof onFindWorkspace) => {
      onFindWorkspace = fn;
    },
    setOnPersistMeta: (fn: typeof onPersistMeta) => {
      onPersistMeta = fn;
    },
    setRepoRole: (nextRole: "write" | "reference") => {
      repoRole = nextRole;
      const cur = MultiRepoMetaSchema.parse(JSON.parse(persistedMetaJson));
      const nextBase = {
        ...cur,
        repos: cur.repos.map((r) => ({ ...r, role: nextRole })),
        projectState: cur.projectState
          ? {
              ...cur.projectState,
              members: cur.projectState.members.map((m) => ({ ...m, role: nextRole })),
            }
          : cur.projectState,
      };
      const nextDigest = computeDevAuthorizationScopeDigest(workspaceId, nextBase);
      if (nextBase.projectState) {
        nextBase.projectState.owner.devAuthorization = {
          status: "authorized",
          scopeDigest: nextDigest,
          verifiedScopeDigest: nextDigest,
        };
      }
      const updated = MultiRepoMetaSchema.parse(nextBase);
      persistedMetaJson = JSON.stringify(updated);
      index.set(workspaceId, updated);
    },
    getRepoRole: () => repoRole,
    makeSdkSnapshot: (
      id: string,
      opts: {
        currentModeId?: string | null;
        runtimeModeId?: string | null;
        availableModes?: Array<{ id: string; label: string }>;
        metadata?: Record<string, unknown>;
      } = {},
    ) =>
      AgentSnapshotPayloadSchema.parse({
        id,
        provider: "codex",
        cwd: worktreePath,
        workspaceId,
        model: "model",
        createdAt: nowIso,
        updatedAt: nowIso,
        lastUserMessageAt: null,
        status: "idle",
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        currentModeId: opts.currentModeId === undefined ? "read-only" : opts.currentModeId,
        availableModes: opts.availableModes ?? [
          { id: "full-access", label: "write" },
          { id: "read-only", label: "read only" },
          { id: "plan", label: "plan" },
        ],
        pendingPermissions: [],
        persistence: null,
        title: null,
        ...(opts.runtimeModeId !== undefined
          ? {
              runtimeInfo: {
                provider: "codex",
                sessionId: "sess-r12",
                modeId: opts.runtimeModeId,
              },
            }
          : {}),
        metadata: opts.metadata ?? {},
      }) as unknown as Record<string, unknown>,
    worktreePath,
  };
}

describe("R01 / R02 / R08: 执行者派发编号防重、未知只查与终态保护", () => {
  it("R01-1: 同仓并发异 dispatchId 显式冲突拒绝，禁止 B 拿 A 的成功回执；A 完成后 B 可正常派发", async () => {
    const fx = await createDispatchFixture("r01-overlap-diff-");
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    let createCalls = 0;

    fx.setOnCreateAgent(async (_input, defaultImpl) => {
      createCalls += 1;
      if (createCalls === 1) {
        entered.resolve();
        await release.promise;
      }
      return await defaultImpl();
    });

    const pA = fx.bind("id-A", { spawn: { provider: "codex/model" } }, "任务 A 内容");
    let pB: Promise<unknown> | undefined;
    try {
      await entered.promise;
      pB = fx.bind("id-B", { spawn: { provider: "codex/model" } }, "任务 B 内容");
      await assert.rejects(() => pB!, /TASK_DISPATCH_CONFLICT/);
      release.resolve();
      const resA = await pA;
      assert.equal(resA.taskDispatched, true);
      assert.equal(resA.alreadyDispatched, false);
      assert.equal(resA.boundExecutor?.taskDelivery?.dispatchId, "id-A");
      assert.equal(fx.creates.length, 1);
      assert.equal(fx.creates[0]?.clientMessageId, "id-A");
      assert.equal(fx.sends.length, 0);
    } finally {
      release.resolve();
      await Promise.allSettled([pA, ...(pB ? [pB] : [])]);
    }

    // A 完成后再发起 B，应复用既有执行者正常派发 B
    fx.setOnCreateAgent(undefined);
    const resB = await fx.bind("id-B", { spawn: { provider: "codex/model" } }, "任务 B 内容");
    assert.equal(resB.taskDispatched, true);
    assert.equal(resB.alreadyDispatched, false);
    assert.equal(resB.boundExecutor?.taskDelivery?.dispatchId, "id-B");
    assert.equal(fx.creates.length, 1);
    assert.deepEqual(
      fx.sends.map((s) => s.messageId),
      ["id-B"],
    );
  });

  it("R01-2: 同 dispatchId 同内容并发保持收敛正例；同 dispatchId 不同内容（并发/顺序/重载后）均明确拒绝", async () => {
    const fx = await createDispatchFixture("r01-same-id-content-");
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    let createCalls = 0;

    fx.setOnCreateAgent(async (_input, defaultImpl) => {
      createCalls += 1;
      if (createCalls === 1) {
        entered.resolve();
        await release.promise;
      }
      return await defaultImpl();
    });

    const pSame1 = fx.bind("disp-same", { spawn: { provider: "codex/model" } }, "正文版本 V1");
    let pSame2: Promise<Awaited<ReturnType<typeof fx.bind>>> | undefined;
    let pDiffConcurrent: Promise<unknown> | undefined;
    try {
      await entered.promise;
      // 并发同 ID 同内容：保留既有正例收敛
      pSame2 = fx.bind("disp-same", { spawn: { provider: "codex/model" } }, "正文版本 V1");
      // 并发同 ID 不同内容：必须拒绝
      pDiffConcurrent = fx.bind("disp-same", { spawn: { provider: "codex/model" } }, "正文版本 V2（篡改）");
      await assert.rejects(() => pDiffConcurrent!, /TASK_DISPATCH_CONFLICT/);

      release.resolve();
      const [r1, r2] = await Promise.all([pSame1, pSame2]);
      assert.equal(fx.creates.length, 1);
      assert.equal(r1.taskDispatched, true);
      assert.equal(r2.taskDispatched, false);
      assert.equal(r2.alreadyDispatched, true);
      assert.equal(r2.boundExecutor?.taskDelivery?.dispatchId, "disp-same");
    } finally {
      release.resolve();
      await Promise.allSettled([pSame1, ...(pSame2 ? [pSame2] : []), ...(pDiffConcurrent ? [pDiffConcurrent] : [])]);
    }

    // 顺序同 ID 不同内容：拒绝且不触发 send
    await assert.rejects(
      () => fx.bind("disp-same", { spawn: { provider: "codex/model" } }, "正文版本 V2"),
      /TASK_DISPATCH_CONFLICT/,
    );
    assert.equal(fx.sends.length, 0);

    // 模拟进程重启并重读元数据后，同 ID 不同内容仍必须拒绝
    fx.simulateRestartReload();
    await assert.rejects(
      () => fx.bind("disp-same", { spawn: { provider: "codex/model" } }, "正文版本 V3"),
      /TASK_DISPATCH_CONFLICT/,
    );
    assert.equal(fx.sends.length, 0);
  });

  it("R02-1: A→B→A 历史防重在元数据重读后仍有效，且首发与后续新任务正常派发", async () => {
    const fx = await createDispatchFixture("r02-aba-reload-");

    const rA1 = await fx.bind("batch-A", { spawn: { provider: "codex/model" } }, "任务 batch-A");
    assert.equal(rA1.taskDispatched, true);
    assert.equal(rA1.alreadyDispatched, false);

    const rA2 = await fx.bind("batch-A", { spawn: { provider: "codex/model" } }, "任务 batch-A");
    assert.equal(rA2.taskDispatched, false);
    assert.equal(rA2.alreadyDispatched, true);

    const rB1 = await fx.bind("batch-B", { spawn: { provider: "codex/model" } }, "任务 batch-B");
    assert.equal(rB1.taskDispatched, true);
    assert.equal(rB1.alreadyDispatched, false);

    // A→B→A：必须命中持久化按编号历史台账，严禁二次发送 A
    const rA3 = await fx.bind("batch-A", { spawn: { provider: "codex/model" } }, "任务 batch-A");
    assert.equal(rA3.taskDispatched, false);
    assert.equal(rA3.alreadyDispatched, true);
    assert.equal(rA3.boundExecutor?.taskDelivery?.dispatchId, "batch-A");
    assert.equal(fx.creates.length, 1);
    assert.deepEqual(
      fx.sends.map((s) => s.messageId),
      ["batch-B"],
    );

    // 重读持久化元数据后：A 与 B 均仍命中防重，新任务 C 正常派发
    fx.simulateRestartReload();
    const rA4 = await fx.bind("batch-A", { spawn: { provider: "codex/model" } }, "任务 batch-A");
    assert.equal(rA4.taskDispatched, false);
    assert.equal(rA4.alreadyDispatched, true);
    assert.equal(rA4.boundExecutor?.taskDelivery?.dispatchId, "batch-A");

    const rB2 = await fx.bind("batch-B", { spawn: { provider: "codex/model" } }, "任务 batch-B");
    assert.equal(rB2.taskDispatched, false);
    assert.equal(rB2.alreadyDispatched, true);

    const rC1 = await fx.bind("batch-C", { spawn: { provider: "codex/model" } }, "任务 batch-C");
    assert.equal(rC1.taskDispatched, true);
    assert.equal(rC1.alreadyDispatched, false);
    assert.equal(rC1.boundExecutor?.taskDelivery?.dispatchId, "batch-C");
    assert.deepEqual(
      fx.sends.map((s) => s.messageId),
      ["batch-B", "batch-C"],
    );

    // 校验持久化历史台账包含全部三个 dispatchId
    const persistedIds = fx.getMeta().projectState?.members[0]?.executor?.taskDeliveryHistory?.map((d) => d.dispatchId);
    assert.deepEqual(persistedIds, ["batch-A", "batch-B", "batch-C"]);
  });

  it("R02-2: 超时记 delivery_unknown 后查询失败/不完整/翻页未见均绝不重发；跨页回溯命中后对账为 dispatched", async () => {
    const fx = await createDispatchFixture("r02-unknown-refetch-");

    // 首次绑定既有 worker 并触发 send 超时 -> delivery_unknown
    fx.setOnSendAgentMessage(async (_id, _text, _opts, defaultImpl) => {
      await defaultImpl();
      throw new Error("request timeout");
    });
    const first = await fx.bind("id-C", { executorAgentId: "existing-worker" }, "任务 id-C");
    assert.equal(first.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.equal(first.taskDispatched, false);
    assert.equal(fx.sends.length, 1);

    // 恢复 send 正常，依次验证 refetch 失败、分页不完整、gap、全量未见：均绝不二次 send
    fx.setOnSendAgentMessage(undefined);

    // 1. timeline.refetch 抛错（对应 probe-40）
    fx.setOnFetchAgentTimeline(async () => {
      throw new Error("unavailable");
    });
    const afterThrow = await fx.bind("id-C", { executorAgentId: "existing-worker" }, "任务 id-C");
    assert.equal(afterThrow.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.equal(afterThrow.taskDispatched, false);
    assert.equal(afterThrow.alreadyDispatched, false);
    assert.equal(fx.sends.length, 1, "refetch 失败绝不可重发");

    // 2. timeline.refetch 返回分页不完整（hasOlder=true 但无 startCursor）
    fx.setOnFetchAgentTimeline(async () => ({
      entries: [],
      hasOlder: true,
      startCursor: null,
      error: null,
      gap: false,
      staleCursor: false,
    }));
    const afterMissingCursor = await fx.bind("id-C", { executorAgentId: "existing-worker" }, "任务 id-C");
    assert.equal(afterMissingCursor.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.equal(fx.sends.length, 1, "分页游标缺失绝不可重发");

    // 3. timeline.refetch 返回 gap=true 或 error
    fx.setOnFetchAgentTimeline(async () => ({
      entries: [],
      hasOlder: false,
      startCursor: null,
      error: null,
      gap: true,
      staleCursor: false,
    }));
    const afterGap = await fx.bind("id-C", { executorAgentId: "existing-worker" }, "任务 id-C");
    assert.equal(afterGap.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.equal(fx.sends.length, 1, "timeline gap 绝不可重发");

    // 4. timeline.refetch 返回完整空页（未知只查不发）
    fx.setOnFetchAgentTimeline(async () => ({
      entries: [],
      hasOlder: false,
      startCursor: null,
      error: null,
      gap: false,
      staleCursor: false,
    }));
    const afterEmpty = await fx.bind("id-C", { executorAgentId: "existing-worker" }, "任务 id-C");
    assert.equal(afterEmpty.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.equal(fx.sends.length, 1, "未知状态即使未查到也不盲目重发");

    // 5. timeline.refetch 跨页回溯（第 1 页较新消息 hasOlder=true，第 2 页命中 clientMessageId=id-C）-> 安全转 dispatched
    fx.setOnFetchAgentTimeline(async (_agentId, opts) => {
      if (opts?.direction === "tail") {
        return {
          entries: [
            makeTimelineRow(31, fx.nowIso, {
              type: "user_message",
              text: "newer message",
              clientMessageId: "other-msg",
            }),
          ],
          hasOlder: true,
          startCursor: { seq: 31 },
          error: null,
          gap: false,
          staleCursor: false,
        };
      }
      assert.equal(opts?.direction, "before");
      return {
        entries: [
          makeTimelineRow(1, fx.nowIso, {
            type: "user_message",
            text: "任务 id-C",
            clientMessageId: "id-C",
          }),
        ],
        hasOlder: false,
        startCursor: { seq: 1 },
        error: null,
        gap: false,
        staleCursor: false,
      };
    });
    const reconciled = await fx.bind("id-C", { executorAgentId: "existing-worker" }, "任务 id-C");
    assert.equal(reconciled.boundExecutor?.taskDelivery?.status, "dispatched");
    assert.equal(reconciled.alreadyDispatched, true);
    assert.equal(reconciled.taskDispatched, false);
    assert.equal(fx.sends.length, 1, "跨页对账命中后严禁重发");
  });

  it("R08-1: 对账只改投递字段，严禁覆盖 failed / completed / stopped 终态；stopped 后新任务仍可正常新建", async () => {
    for (const terminal of [
      { status: "failed" as const, expectedStage: "blocked", error: "test failure", summary: undefined },
      { status: "completed" as const, expectedStage: "execution_finished_unverified", error: undefined, summary: "done" },
      { status: "stopped" as const, expectedStage: "in_progress", error: undefined, summary: "canceled" },
    ]) {
      const fx = await createDispatchFixture(`r08-terminal-${terminal.status}-`);
      fx.setOnSendAgentMessage(async (_id, _text, _opts, defaultImpl) => {
        await defaultImpl();
        throw new Error("timeout");
      });

      const first = await fx.bind("dispatch-term", { executorAgentId: "existing-worker" }, "终态保护测试任务");
      assert.equal(first.boundExecutor?.taskDelivery?.status, "delivery_unknown");

      // 上报终态（failed / completed / stopped）
      await fx.updateProgress({
        repoAlias: "svc",
        executorStatus: terminal.status,
        ...(terminal.error ? { executorError: terminal.error } : {}),
        ...(terminal.summary ? { executorSummary: terminal.summary } : {}),
      });

      // 时间线证实原消息已落入 -> 对账只能更新 taskDelivery，绝不可改写终态
      fx.setOnSendAgentMessage(undefined);
      fx.setOnFetchAgentTimeline(async () => ({
        entries: [
          makeTimelineRow(1, fx.nowIso, {
            type: "user_message",
            text: "终态保护测试任务",
            clientMessageId: "dispatch-term",
          }),
        ],
        hasOlder: false,
        startCursor: { seq: 1 },
        error: null,
        gap: false,
        staleCursor: false,
      }));

      const reconciled = await fx.bind(
        "dispatch-term",
        terminal.status === "stopped"
          ? { spawn: { provider: "codex/model" } }
          : { executorAgentId: "existing-worker" },
        "终态保护测试任务",
      );
      assert.equal(reconciled.boundExecutor?.taskDelivery?.status, "dispatched");
      assert.equal(reconciled.alreadyDispatched, true);
      assert.equal(reconciled.taskDispatched, false);
      assert.equal(
        reconciled.boundExecutor?.status,
        terminal.status,
        `对账不得覆盖终态 ${terminal.status}`,
      );
      assert.equal(reconciled.workspace.projectState?.stage, terminal.expectedStage);
      if (terminal.error) {
        assert.equal(reconciled.boundExecutor?.lastError, terminal.error);
      }
      assert.equal(fx.sends.length, 1, "对账命中不得重发");
      assert.equal(fx.creates.length, 0, "stopped 终态同编号对账不得新建执行者");

      if (terminal.status === "stopped") {
        // stopped 后提交全新 dispatchId 可正常新建执行者，且历史防重延续
        const freshTask = await fx.bind("dispatch-new-after-stop", { spawn: { provider: "codex/model" } }, "全新任务");
        assert.equal(freshTask.taskDispatched, true);
        assert.equal(freshTask.boundExecutor?.status, "running");
        assert.equal(fx.creates.length, 1);

        // 重试旧编号 dispatch-term 仍命中延续历史，不重发
        const oldRetry = await fx.bind("dispatch-term", { spawn: { provider: "codex/model" } }, "终态保护测试任务");
        assert.equal(oldRetry.taskDispatched, false);
        assert.equal(oldRetry.alreadyDispatched, true);
        assert.equal(fx.sends.length, 1);
      }
    }
  });

  it("R08-2: 授权失效（对账前或 refetch 期间范围变更）时必须拒绝，绝不恢复旧授权", async () => {
    const fx = await createDispatchFixture("r08-no-restore-auth-");
    fx.setOnSendAgentMessage(async (_id, _text, _opts, defaultImpl) => {
      await defaultImpl();
      throw new Error("timeout");
    });

    const first = await fx.bind("dispatch-auth", { executorAgentId: "existing-worker" }, "授权保护任务");
    assert.equal(first.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    fx.setOnSendAgentMessage(undefined);

    // 场景 A：refetch 期间授权因范围变化失效（命中分支）-> Lock 2 必须拒收且不恢复旧授权
    fx.setOnFetchAgentTimeline(async () => {
      fx.mutateMeta((m) => ({
        ...m,
        projectState: {
          ...m.projectState!,
          owner: {
            ...m.projectState!.owner,
            devAuthorization: {
              status: "pending",
              invalidatedReason: "扩仓使旧授权失效",
            },
          },
        },
      }));
      return {
        entries: [
          makeTimelineRow(1, fx.nowIso, {
            type: "user_message",
            text: "授权保护任务",
            clientMessageId: "dispatch-auth",
          }),
        ],
        hasOlder: false,
        startCursor: { seq: 1 },
        error: null,
        gap: false,
        staleCursor: false,
      };
    });

    await assert.rejects(
      () => fx.bind("dispatch-auth", { executorAgentId: "existing-worker" }, "授权保护任务"),
      /DEV_AUTHORIZATION_REQUIRED/,
    );
    const metaAfter = fx.getMeta();
    assert.equal(metaAfter.projectState?.owner.devAuthorization.status, "pending", "绝不可恢复已失效的旧授权");
    assert.equal(
      metaAfter.projectState?.members[0]?.executor?.taskDelivery?.status,
      "delivery_unknown",
      "授权失效后对账不得落盘修改投递状态",
    );

    // 场景 B：授权已处于 pending 时再调 bind_executor -> Lock 1 立即拒绝，不触发 refetch 也不恢复授权
    const fetchesBefore = fx.timelineFetchCalls.length;
    await assert.rejects(
      () => fx.bind("dispatch-auth", { executorAgentId: "existing-worker" }, "授权保护任务"),
      /DEV_AUTHORIZATION_REQUIRED/,
    );
    assert.equal(fx.timelineFetchCalls.length, fetchesBefore);
    assert.equal(fx.getMeta().projectState?.owner.devAuthorization.status, "pending");
    assert.equal(fx.sends.length, 1);
  });

  it("R02-3: 真实 SDK DAEMON_REQUEST_TIMEOUT 在复用与首次绑定均按编号持久预记且零重发，新任务仍可派发", async () => {
    const createRealSdkTimeoutSender = (wireCalls: Array<{ type: string; id?: string }>) => {
      const proto = DaemonClient.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const offline = {
        createRequestId: () => "rq-sdk-timeout",
        activeTurnBehaviorForHost: proto.activeTurnBehaviorForHost,
        waiters: new Set(),
        waitForWithCancel: proto.waitForWithCancel,
        owned: { prepareRequest: (message: unknown) => ({ message, receive: (x: unknown) => x, finish: async () => {} }) },
        sendSessionMessageOrThrow: async (msg: { type: string; messageId?: string }) => {
          wireCalls.push({ type: msg.type, id: msg.messageId });
        },
        sendRequest(args: Record<string, unknown>) {
          return proto.sendRequest.call(this, { ...args, timeout: 1 });
        },
      };
      return (agentId: string, text: string, opts?: { messageId?: string }) =>
        proto.sendAgentMessage.call(offline, agentId, text, opts) as Promise<Record<string, never>>;
    };

    // 1) 复用分支：先派 disp-a、disp-b，再对 disp-timeout 注入真实 SDK DAEMON_REQUEST_TIMEOUT
    const fxReuse = await createDispatchFixture("r02-sdk-timeout-reuse-");
    await fxReuse.bind("disp-a", { spawn: { provider: "codex/model" } }, "任务 A");
    await fxReuse.bind("disp-b", { spawn: { provider: "codex/model" } }, "任务 B");
    const reuseWireCalls: Array<{ type: string; id?: string }> = [];
    const reuseSdkSend = createRealSdkTimeoutSender(reuseWireCalls);
    let capturedReuseErr: { code?: string; message?: string } | undefined;
    fxReuse.setOnSendAgentMessage(async (id, text, opts) => {
      try {
        return await reuseSdkSend(id, text, opts);
      } catch (err) {
        capturedReuseErr = err as { code?: string; message?: string };
        throw err;
      }
    });
    const firstReuse = await fxReuse.bind("disp-timeout", { spawn: { provider: "codex/model" } }, "超时任务");
    assert.equal(capturedReuseErr?.code, "DAEMON_REQUEST_TIMEOUT");
    assert.equal(firstReuse.taskDispatched, false);
    assert.equal(firstReuse.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.deepEqual(
      fxReuse.getMeta().projectState?.members[0]?.executor?.taskDeliveryHistory?.map((d) => [d.dispatchId, d.status]),
      [
        ["disp-a", "dispatched"],
        ["disp-b", "dispatched"],
        ["disp-timeout", "delivery_unknown"],
      ],
    );
    assert.equal(reuseWireCalls.length, 1);

    // 恢复正常后重试同编号 -> 只查不发；新编号可正常发送
    fxReuse.setOnSendAgentMessage(undefined);
    const retryReuse = await fxReuse.bind("disp-timeout", { spawn: { provider: "codex/model" } }, "超时任务");
    assert.equal(retryReuse.taskDispatched, false);
    assert.equal(retryReuse.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.equal(fxReuse.sends.filter((s) => s.messageId === "disp-timeout").length, 0);
    const nextTask = await fxReuse.bind("disp-fresh", { spawn: { provider: "codex/model" } }, "新任务");
    assert.equal(nextTask.taskDispatched, true);
    assert.equal(fxReuse.sends.filter((s) => s.messageId === "disp-fresh").length, 1);

    // 2) 首次绑定分支：注入真实 SDK DAEMON_REQUEST_TIMEOUT，预记不得被误回滚，重试零重发
    const fxDirect = await createDispatchFixture("r02-sdk-timeout-direct-");
    const directWireCalls: Array<{ type: string; id?: string }> = [];
    const directSdkSend = createRealSdkTimeoutSender(directWireCalls);
    let capturedDirectErr: { code?: string } | undefined;
    fxDirect.setOnSendAgentMessage(async (id, text, opts) => {
      try {
        return await directSdkSend(id, text, opts);
      } catch (err) {
        capturedDirectErr = err as { code?: string };
        throw err;
      }
    });
    const firstDirect = await fxDirect.bind("sdk-direct", { executorAgentId: "existing-worker" }, "首次绑定超时任务");
    assert.equal(capturedDirectErr?.code, "DAEMON_REQUEST_TIMEOUT");
    assert.equal(firstDirect.taskDispatched, false);
    assert.equal(firstDirect.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.equal(directWireCalls.length, 1);

    fxDirect.setOnSendAgentMessage(undefined);
    fxDirect.simulateRestartReload();
    const retryDirect = await fxDirect.bind("sdk-direct", { executorAgentId: "existing-worker" }, "首次绑定超时任务");
    assert.equal(retryDirect.taskDispatched, false);
    assert.equal(retryDirect.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.equal(fxDirect.sends.length, 0);
  });

  it("R02-4: ACK 后补录落账失败重读仍防重；确证未提交精准回退不污染旧历史与 stopped 记录，不明异常保守留存", async () => {
    const fx = await createDispatchFixture("r02-post-save-and-rollback-");
    await fx.bind("disp-a", { spawn: { provider: "codex/model" } }, "任务 A");

    // 1) 复用 ACK 后补录持久化失败 -> preSend 预记仍在，重读后重试同编号零重发
    let failOnce = true;
    fx.setOnPersistMeta((nextMeta) => {
      const delivery = nextMeta.projectState?.members[0]?.executor?.taskDelivery;
      if (failOnce && delivery?.dispatchId === "disp-post-save" && delivery.status === "dispatched") {
        failOnce = false;
        throw new Error("simulated persist failure after ACK");
      }
    });
    try {
      await assert.rejects(
        () => fx.bind("disp-post-save", { spawn: { provider: "codex/model" } }, "落账失败任务"),
        /simulated persist failure after ACK/,
      );
    } finally {
      fx.setOnPersistMeta(undefined);
    }
    fx.simulateRestartReload();
    const afterPostSaveFail = await fx.bind("disp-post-save", { spawn: { provider: "codex/model" } }, "落账失败任务");
    assert.equal(afterPostSaveFail.taskDispatched, false);
    assert.equal(afterPostSaveFail.boundExecutor?.taskDelivery?.status, "not_dispatched");
    assert.equal(fx.sends.filter((s) => s.messageId === "disp-post-save").length, 1);

    // 2) 复用确证未提交（INVALID_ARGUMENT）-> 移除本次预记且保留 disp-a 与 disp-post-save
    fx.setOnSendAgentMessage(async () => {
      throw Object.assign(new Error("invalid payload rejected"), { code: "INVALID_ARGUMENT" });
    });
    await assert.rejects(
      () => fx.bind("disp-rejected", { spawn: { provider: "codex/model" } }, "确证拒绝任务"),
      /EXECUTOR_TASK_DELIVERY_FAILED/,
    );
    assert.deepEqual(
      fx.getMeta().projectState?.members[0]?.executor?.taskDeliveryHistory?.map((d) => d.dispatchId),
      ["disp-a", "disp-post-save"],
    );
    assert.equal(fx.getMeta().projectState?.members[0]?.executor?.taskDelivery?.dispatchId, "disp-post-save");

    // 3) 无明确拒绝证明的普通异常 -> Fail-Closed 留存 delivery_unknown 零重发
    fx.setOnSendAgentMessage(async () => {
      throw new Error("ambiguous downstream glitch");
    });
    const ambiguous = await fx.bind("disp-ambiguous", { spawn: { provider: "codex/model" } }, "不明异常任务");
    assert.equal(ambiguous.taskDispatched, false);
    assert.equal(ambiguous.boundExecutor?.taskDelivery?.status, "delivery_unknown");

    // 4) 首次绑定在旧 stopped 执行者之上遭遇确证未提交 -> 完整保留旧 stopped 执行者与历史
    await fx.updateProgress({ repoAlias: "svc", executorStatus: "stopped", executorSummary: "old stopped" });
    const stoppedHistoryBefore = fx.getMeta().projectState?.members[0]?.executor?.taskDeliveryHistory?.map((d) => d.dispatchId);
    fx.setOnSendAgentMessage(async () => {
      throw Object.assign(new Error("sendAgentMessage rejected"), { code: "AGENT_ARCHIVED" });
    });
    await assert.rejects(
      () => fx.bind("disp-new-rejected", { executorAgentId: "existing-worker-2" }, "切换新执行者失败"),
      /EXECUTOR_TASK_DELIVERY_FAILED/,
    );
    const restoredAfterReject = fx.getMeta().projectState?.members[0]?.executor;
    assert.equal(restoredAfterReject?.status, "stopped");
    assert.deepEqual(
      restoredAfterReject?.taskDeliveryHistory?.map((d) => d.dispatchId),
      stoppedHistoryBefore,
    );
  });

  it("R08-3: 复用与首次绑定时终态（failed/completed/stopped）先于成功 ACK 或未知回执到达均被保留且事件同步", async () => {
    for (const terminal of [
      { status: "failed" as const, expectedStage: "blocked", error: "[FAIL] fast fail" },
      { status: "completed" as const, expectedStage: "execution_finished_unverified", error: undefined },
      { status: "stopped" as const, expectedStage: "in_progress", error: undefined },
    ]) {
      const fx = await createDispatchFixture(`r08-ack-race-reuse-${terminal.status}-`);
      await fx.bind("disp-init", { spawn: { provider: "codex/model" } }, "初始化");

      // 复用路径：send ACK 返回前终态已落盘
      fx.setOnSendAgentMessage(async (_id, _text, _opts, defaultImpl) => {
        await defaultImpl();
        await fx.updateProgress({
          repoAlias: "svc",
          executorStatus: terminal.status,
          ...(terminal.error ? { executorError: terminal.error } : {}),
        });
        return {};
      });
      const resReuse = await fx.bind("disp-race-ack", { spawn: { provider: "codex/model" } }, "竞态任务");
      assert.equal(resReuse.taskDispatched, true);
      assert.equal(resReuse.boundExecutor?.taskDelivery?.status, "dispatched");
      assert.equal(resReuse.boundExecutor?.status, terminal.status);
      assert.equal(fx.getMeta().projectState?.members[0]?.executor?.status, terminal.status);
      assert.equal(fx.getMeta().projectState?.stage, terminal.expectedStage);
      if (terminal.error) {
        assert.equal(fx.getMeta().projectState?.members[0]?.executor?.lastError, terminal.error);
      }
      const lastEvent = fx.getMeta().assistantEvents?.events.at(-1);
      assert.equal(lastEvent?.payload?.status, terminal.status);

      // 首次绑定路径：send 超时返回前终态已落盘
      const fxDirect = await createDispatchFixture(`r08-unknown-race-direct-${terminal.status}-`);
      fxDirect.setOnSendAgentMessage(async (_id, _text, _opts, defaultImpl) => {
        await defaultImpl();
        await fxDirect.updateProgress({
          repoAlias: "svc",
          executorStatus: terminal.status,
          ...(terminal.error ? { executorError: terminal.error } : {}),
        });
        throw Object.assign(new Error("No response"), { code: "DAEMON_REQUEST_TIMEOUT" });
      });
      const resDirect = await fxDirect.bind("disp-direct-race", { executorAgentId: "existing-worker" }, "直绑竞态");
      assert.equal(resDirect.taskDispatched, false);
      assert.equal(resDirect.boundExecutor?.taskDelivery?.status, "delivery_unknown");
      assert.equal(resDirect.boundExecutor?.status, terminal.status);
      assert.equal(fxDirect.getMeta().projectState?.stage, terminal.expectedStage);
      assert.equal(fxDirect.getMeta().assistantEvents?.events.at(-1)?.payload?.status, terminal.status);
    }

    // 负控：上一轮已 failed，无新终态事件干扰下复用派发新任务并正常 ACK -> 正常推进为 running
    const fxRecover = await createDispatchFixture("r08-ack-recover-from-old-failed-");
    await fxRecover.bind("disp-old", { spawn: { provider: "codex/model" } }, "旧任务");
    await fxRecover.updateProgress({ repoAlias: "svc", executorStatus: "failed", executorError: "old error" });
    const recovered = await fxRecover.bind("disp-new-ok", { spawn: { provider: "codex/model" } }, "新任务");
    assert.equal(recovered.taskDispatched, true);
    assert.equal(recovered.boundExecutor?.status, "running");
  });

  it("R12-1: 参考仓首次绑定与复用发送前严格核验真实 SDK currentModeId/runtimeInfo.modeId 与宿主只读能力", async () => {
    const fx = await createDispatchFixture("r12-sdk-mode-guard-");
    fx.setRepoRole("reference");

    const staleReadonlyMeta = {
      multiRepoRole: "reference-readonly",
      multiRepoReadonly: true,
      multiRepoReadonlyModeId: "read-only",
    };

    // 先以真实 read-only 创建参考仓会话，随后逐一注入缺失、矛盾、切换为 write、切换为 plan、不在 availableModes
    let currentSnap = fx.makeSdkSnapshot("worker-1", {
      currentModeId: "read-only",
      runtimeModeId: "read-only",
      metadata: staleReadonlyMeta,
    });
    fx.setOnFetchAgent(async (agentId, defaultImpl) =>
      agentId === "worker-1" ? { agent: currentSnap } : await defaultImpl(),
    );

    const created = await fx.bind("ref-init", {
      allowReferenceReadonly: true,
      spawn: { provider: "codex/model", modeId: "read-only" },
    });
    assert.equal(created.boundExecutor?.agentId, "worker-1");

    // 复用正例：最新 SDK 快照与宿主能力均为 read-only 且一致
    const okReuse = await fx.bind("ref-ok-reuse", {
      allowReferenceReadonly: true,
      executorAgentId: "worker-1",
    });
    assert.equal(okReuse.taskDispatched, true);
    assert.equal(fx.sends.length, 1);

    const negativeCases = [
      {
        label: "切为 full-access",
        snap: fx.makeSdkSnapshot("worker-1", { currentModeId: "full-access", metadata: staleReadonlyMeta }),
        pattern: /REFERENCE_REPO_READONLY_MODE_FORBIDDEN/,
      },
      {
        label: "缺失 currentModeId 与 runtimeInfo.modeId 仅留旧标签",
        snap: fx.makeSdkSnapshot("worker-1", { currentModeId: null, metadata: staleReadonlyMeta }),
        pattern: /REFERENCE_REPO_READONLY_UNENFORCEABLE/,
      },
      {
        label: "currentModeId 与 runtimeInfo.modeId 矛盾",
        snap: fx.makeSdkSnapshot("worker-1", {
          currentModeId: "read-only",
          runtimeModeId: "full-access",
          metadata: staleReadonlyMeta,
        }),
        pattern: /REFERENCE_REPO_READONLY_UNENFORCEABLE/,
      },
      {
        label: "从 read-only 变化为 plan",
        snap: fx.makeSdkSnapshot("worker-1", { currentModeId: "plan", metadata: staleReadonlyMeta }),
        pattern: /REFERENCE_REPO_READONLY_MODE_FORBIDDEN/,
      },
      {
        label: "模式不在 availableModes 中",
        snap: fx.makeSdkSnapshot("worker-1", {
          currentModeId: "read-only",
          availableModes: [{ id: "full-access", label: "write" }],
          metadata: staleReadonlyMeta,
        }),
        pattern: /REFERENCE_REPO_READONLY_UNENFORCEABLE/,
      },
    ];

    for (const [idx, nc] of negativeCases.entries()) {
      currentSnap = nc.snap;
      await assert.rejects(
        () => fx.bind(`ref-neg-reuse-${idx}`, { allowReferenceReadonly: true, executorAgentId: "worker-1" }),
        nc.pattern,
        `复用路径应拒绝：${nc.label}`,
      );
    }
    assert.equal(fx.sends.length, 1, "复用核验失败时绝不得发送任何任务");

    // 首次绑定路径：新建无绑定参考仓夹具逐一验证同样零发送
    for (const [idx, nc] of negativeCases.entries()) {
      const fxBind = await createDispatchFixture(`r12-bind-neg-${idx}-`);
      fxBind.setRepoRole("reference");
      fxBind.setOnFetchAgent(async (agentId, defaultImpl) =>
        agentId === "worker-1" ? { agent: nc.snap } : await defaultImpl(),
      );
      await assert.rejects(
        () => fxBind.bind(`ref-neg-bind-${idx}`, { allowReferenceReadonly: true, executorAgentId: "worker-1" }),
        nc.pattern,
        `首次绑定路径应拒绝：${nc.label}`,
      );
      assert.equal(fxBind.sends.length, 0, `首次绑定核验失败不得发送：${nc.label}`);
    }

    // 首次绑定正例：仅 runtimeInfo.modeId 存在且为 read-only，通过宿主核验后可绑定并发送
    const fxRuntimeOk = await createDispatchFixture("r12-bind-runtime-ok-");
    fxRuntimeOk.setRepoRole("reference");
    const runtimeOkSnap = fxRuntimeOk.makeSdkSnapshot("worker-ro", {
      currentModeId: null,
      runtimeModeId: "read-only",
      metadata: {},
    });
    fxRuntimeOk.setOnFetchAgent(async (agentId, defaultImpl) =>
      agentId === "worker-ro" ? { agent: runtimeOkSnap } : await defaultImpl(),
    );
    const runtimeBound = await fxRuntimeOk.bind("ref-runtime-ok", {
      allowReferenceReadonly: true,
      executorAgentId: "worker-ro",
    });
    assert.equal(runtimeBound.taskDispatched, true);
    assert.equal(fxRuntimeOk.sends.length, 1);
  });

  it("R02-5: 发送期间无关项目更新（递增 revision）后真实 SDK 明确拒绝须精准恢复旧执行者及历史、保留无关进度并允许换人", async () => {
    const createSdkTransport = (opts: {
      getAccepted: () => boolean;
      onBeforeSendResponse?: (agentId: string, messageId?: string) => Promise<void>;
      sentCalls: Array<{ agentId: string; messageId?: string; accepted: boolean }>;
    }) => {
      const proto = DaemonClient.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const transport = {
        createRequestId: () => "rq-r02-sdk",
        activeTurnBehaviorForHost: proto.activeTurnBehaviorForHost,
        async sendRequest({
          message,
          select,
        }: {
          message: { type: string; agentId: string; requestId: string; messageId?: string };
          select: (msg: unknown) => unknown;
        }) {
          assert.equal(message.type, "send_agent_message_request");
          const accepted = opts.getAccepted();
          opts.sentCalls.push({ agentId: message.agentId, messageId: message.messageId, accepted });
          if (opts.onBeforeSendResponse) {
            await opts.onBeforeSendResponse(message.agentId, message.messageId);
          }
          return select(
            SendAgentMessageResponseMessageSchema.parse({
              type: "send_agent_message_response",
              payload: {
                agentId: message.agentId,
                requestId: message.requestId,
                accepted,
                error: null,
              },
            }),
          );
        },
      };
      return (agentId: string, text: string, sendOpts?: { messageId?: string }) =>
        proto.sendAgentMessage.call(transport, agentId, text, sendOpts) as Promise<Record<string, never>>;
    };

    // 子场景 A：原 stopped 执行者 w1 + 尝试绑 w2 发送期间出现无关阻塞 -> 真实 SDK accepted=false,error=null 拒绝
    const fxStopped = await createDispatchFixture("r02-stopped-unrelated-rev-");
    let acceptedA = true;
    const sentA: Array<{ agentId: string; messageId?: string; accepted: boolean }> = [];
    let beforeRespA: ((agentId: string, messageId?: string) => Promise<void>) | undefined;
    const sdkSendA = createSdkTransport({
      getAccepted: () => acceptedA,
      onBeforeSendResponse: async (agentId, messageId) => {
        if (beforeRespA) await beforeRespA(agentId, messageId);
      },
      sentCalls: sentA,
    });
    fxStopped.setOnSendAgentMessage((id, text, sendOpts) => sdkSendA(id, text, sendOpts));

    await fxStopped.bind("old-stopped-task", { executorAgentId: "w1" }, "旧任务");
    await fxStopped.updateProgress({
      repoAlias: "svc",
      executorStatus: "stopped",
      executorSummary: "old stopped",
    });

    acceptedA = false;
    beforeRespA = async () => {
      await fxStopped.updateProgress({
        addBlocker: { id: "blk-r02-a", summary: "unrelated blocker" },
      });
    };
    await assert.rejects(
      () => fxStopped.bind("rejected-task", { executorAgentId: "w2" }, "被拒任务"),
      /EXECUTOR_TASK_DELIVERY_FAILED/,
    );
    beforeRespA = undefined;
    acceptedA = true;

    const restoredA = fxStopped.getMeta().projectState?.members[0]?.executor;
    assert.equal(restoredA?.agentId, "w1", "无关 revision 变更后明确拒绝必须恢复原 stopped 执行者 w1");
    assert.equal(restoredA?.status, "stopped");
    assert.equal(restoredA?.summary, "old stopped");
    assert.equal(restoredA?.taskDelivery?.agentId, "w1", "绝不可把 w1 的投递槽错挂到 w2");
    assert.equal(restoredA?.taskDelivery?.dispatchId, "old-stopped-task");
    assert.deepEqual(
      restoredA?.taskDeliveryHistory?.map((d) => [d.dispatchId, d.agentId, d.status]),
      [["old-stopped-task", "w1", "dispatched"]],
    );
    assert.equal(
      fxStopped.getMeta().projectState?.blockers.some((b) => b.id === "blk-r02-a" && b.status === "open"),
      true,
      "回滚不得丢失发送期间写入的无关项目阻塞",
    );

    // 换人 w3 必须成功，且旧编号 old-stopped-task 仍受历史台账防重保护
    const swapped = await fxStopped.bind("other-task", { executorAgentId: "w3" }, "换人新任务");
    assert.equal(swapped.boundExecutor?.agentId, "w3");
    assert.equal(swapped.taskDispatched, true);
    const replayOld = await fxStopped.bind("old-stopped-task", { executorAgentId: "w1" }, "旧任务");
    assert.equal(replayOld.taskDispatched, false);
    assert.equal(replayOld.alreadyDispatched, true);
    assert.deepEqual(
      sentA.map((c) => [c.agentId, c.messageId, c.accepted]),
      [
        ["w1", "old-stopped-task", true],
        ["w2", "rejected-task", false],
        ["w3", "other-task", true],
      ],
    );

    // 子场景 B：原无执行者 + 首次绑定 w1 期间出现无关阻塞 -> 明确拒绝清空绑定、保留无关阻塞、允许换 w2
    const fxEmpty = await createDispatchFixture("r02-empty-unrelated-rev-");
    let acceptedB = false;
    const sentB: Array<{ agentId: string; messageId?: string; accepted: boolean }> = [];
    let beforeRespB: (() => Promise<void>) | undefined = async () => {
      await fxEmpty.updateProgress({
        addBlocker: { id: "blk-r02-b", summary: "different workspace blocker" },
      });
    };
    const sdkSendB = createSdkTransport({
      getAccepted: () => acceptedB,
      onBeforeSendResponse: async () => {
        if (beforeRespB) await beforeRespB();
      },
      sentCalls: sentB,
    });
    fxEmpty.setOnSendAgentMessage((id, text, sendOpts) => sdkSendB(id, text, sendOpts));
    await assert.rejects(
      () => fxEmpty.bind("not-accepted", { executorAgentId: "w1" }, "首绑被拒"),
      /EXECUTOR_TASK_DELIVERY_FAILED/,
    );
    assert.equal(fxEmpty.getMeta().projectState?.members[0]?.executor, undefined, "首次绑定明确拒绝须清空占位");
    assert.equal(
      fxEmpty.getMeta().projectState?.blockers.some((b) => b.id === "blk-r02-b" && b.status === "open"),
      true,
      "首次绑定回滚须保留无关阻塞",
    );
    beforeRespB = undefined;
    acceptedB = true;
    const afterSwapB = await fxEmpty.bind("new-worker-task", { executorAgentId: "w2" }, "换人成功");
    assert.equal(afterSwapB.boundExecutor?.agentId, "w2");
    assert.equal(afterSwapB.taskDispatched, true);

    // 子场景 C：复用已 completed 的 w1 + 发送期间加无关阻塞 -> 明确拒绝恢复原 completed 与旧回执并保留阻塞
    const fxReuseReject = await createDispatchFixture("r02-reuse-unrelated-rev-");
    await fxReuseReject.bind("task-1", { executorAgentId: "w1" }, "任务 1");
    await fxReuseReject.updateProgress({
      repoAlias: "svc",
      executorStatus: "completed",
      executorSummary: "回合结束（未自动验收）",
    });
    let acceptedC = false;
    const sentC: Array<{ agentId: string; messageId?: string; accepted: boolean }> = [];
    const sdkSendC = createSdkTransport({
      getAccepted: () => acceptedC,
      onBeforeSendResponse: async () => {
        if (!acceptedC) {
          await fxReuseReject.updateProgress({
            addBlocker: { id: "blk-r02-c", summary: "unrelated reuse blocker" },
          });
        }
      },
      sentCalls: sentC,
    });
    fxReuseReject.setOnSendAgentMessage((id, text, sendOpts) => sdkSendC(id, text, sendOpts));
    await assert.rejects(
      () => fxReuseReject.bind("task-2-rejected", { executorAgentId: "w1" }, "任务 2 被拒"),
      /EXECUTOR_TASK_DELIVERY_FAILED/,
    );
    const restoredC = fxReuseReject.getMeta().projectState?.members[0]?.executor;
    assert.equal(restoredC?.status, "completed");
    assert.equal(restoredC?.summary, "回合结束（未自动验收）");
    assert.equal(restoredC?.taskDelivery?.dispatchId, "task-1");
    assert.deepEqual(
      restoredC?.taskDeliveryHistory?.map((d) => [d.dispatchId, d.status]),
      [["task-1", "dispatched"]],
    );
    assert.equal(
      fxReuseReject.getMeta().projectState?.blockers.some((b) => b.id === "blk-r02-c" && b.status === "open"),
      true,
    );
    acceptedC = true;
    const retriedC = await fxReuseReject.bind("task-2-rejected", { executorAgentId: "w1" }, "任务 2 被拒");
    assert.equal(retriedC.taskDispatched, true);
    assert.equal(retriedC.boundExecutor?.status, "running");
  });

  it("R08-4: 无关项目更新不得继承旧终态通过验收；在途旧 completed 禁验收；同一终态同一毫秒到达仍保留", async () => {
    const fixedMs = "2026-12-26T00:00:00.000Z";

    // 子场景 A：completed + 同 HEAD passed 证据 + 发送前/发送中解除阻塞对比 + 在途禁验收
    for (const whileWaiting of [false, true]) {
      const fx = await createDispatchFixture(`r08-acceptance-blocker-${whileWaiting ? "during" : "before"}-`, {
        fixedNowIso: fixedMs,
        initGitHead: true,
      });
      await fx.bind("first-w1", { executorAgentId: "w1" }, "第一轮任务");
      await fx.updateProgress({
        repoAlias: "svc",
        executorStatus: "completed",
        executorSummary: "回合结束（未自动验收）",
      });
      await fx.updateProgress({
        recordVerification: { repoAlias: "svc", kind: "test", status: "passed", summary: "test passed" },
        addBlocker: { id: "external", summary: "unrelated project blocker" },
      });

      const clearBlocker = () => fx.updateProgress({ resolveBlockerId: "external" });
      if (!whileWaiting) {
        await clearBlocker();
      }

      let inFlightVerifyRejected = false;
      fx.setOnSendAgentMessage(async (_id, _text, _opts, defaultImpl) => {
        await defaultImpl();
        if (whileWaiting) {
          await clearBlocker();
        }
        // 在途期间：旧 completed 已被预记置为非终态，任何验收尝试必须被拒绝
        await assert.rejects(
          () => fx.updateProgress({ acceptanceStatus: "verified" }),
          /ACCEPTANCE_EVIDENCE_REQUIRED/,
        );
        inFlightVerifyRejected = true;
        return {};
      });

      const ack = await fx.bind("second-w1", { executorAgentId: "w1" }, "第二轮任务");
      assert.equal(inFlightVerifyRejected, true);
      assert.equal(ack.taskDispatched, true);
      assert.equal(ack.boundExecutor?.taskDelivery?.status, "dispatched");
      assert.equal(ack.boundExecutor?.status, "running", `whileWaiting=${whileWaiting} 新任务 ACK 后必须保持 running`);
      assert.equal(fx.getMeta().projectState?.members[0]?.executor?.status, "running");
      await assert.rejects(
        () => fx.updateProgress({ acceptanceStatus: "verified" }),
        /ACCEPTANCE_EVIDENCE_REQUIRED/,
        `whileWaiting=${whileWaiting} 新任务未完成严禁通过验收`,
      );
      assert.equal(fx.getMeta().projectState?.acceptanceStatus, "unverified");
    }

    // 此前 failed + 发送期间出现无关阻塞 -> 新任务 ACK 后同样推进为 running（不再错留旧 failed）
    const fxPastFailed = await createDispatchFixture("r08-past-failed-unrelated-", { fixedNowIso: fixedMs });
    await fxPastFailed.bind("past", { executorAgentId: "w1" }, "旧失败任务");
    await fxPastFailed.updateProgress({
      repoAlias: "svc",
      executorStatus: "failed",
      executorError: "[FAIL] probe failed",
    });
    fxPastFailed.setOnSendAgentMessage(async (_id, _text, _opts, defaultImpl) => {
      await defaultImpl();
      await fxPastFailed.updateProgress({
        addBlocker: { id: "blk-past-fail", summary: "unrelated blocker" },
      });
      return {};
    });
    const renewed = await fxPastFailed.bind("renew", { executorAgentId: "w1" }, "重新派发");
    assert.equal(renewed.boundExecutor?.status, "running");
    assert.equal(fxPastFailed.getMeta().projectState?.members[0]?.executor?.status, "running");
    assert.equal(fxPastFailed.getMeta().assistantEvents?.events.at(-1)?.payload?.status, "running");

    // 子场景 B：同一终态再次到达 + 同一毫秒（completed->completed、failed->failed）均必须保留新终态
    for (const sameTerminal of [
      {
        status: "completed" as const,
        summary: "回合结束（未自动验收）",
        error: undefined,
        expectedStage: "execution_finished_unverified",
      },
      {
        status: "failed" as const,
        summary: "回合失败：[FAIL] same-ms",
        error: "[FAIL] same-ms",
        expectedStage: "blocked",
      },
    ]) {
      const fxSameMs = await createDispatchFixture(`r08-same-terminal-same-ms-${sameTerminal.status}-`, {
        fixedNowIso: fixedMs,
      });
      await fxSameMs.bind("round-1", { executorAgentId: "w1" }, "第一轮");
      await fxSameMs.updateProgress({
        repoAlias: "svc",
        executorStatus: sameTerminal.status,
        executorSummary: sameTerminal.summary,
        ...(sameTerminal.error ? { executorError: sameTerminal.error } : {}),
      });
      fxSameMs.setOnSendAgentMessage(async (_id, _text, _opts, defaultImpl) => {
        await defaultImpl();
        await fxSameMs.updateProgress({
          repoAlias: "svc",
          executorStatus: sameTerminal.status,
          executorSummary: sameTerminal.summary,
          ...(sameTerminal.error ? { executorError: sameTerminal.error } : {}),
        });
        return {};
      });
      const resSameMs = await fxSameMs.bind("round-2", { executorAgentId: "w1" }, "第二轮同毫秒同终态");
      assert.equal(resSameMs.taskDispatched, true);
      assert.equal(resSameMs.boundExecutor?.status, sameTerminal.status);
      assert.equal(fxSameMs.getMeta().projectState?.members[0]?.executor?.status, sameTerminal.status);
      assert.equal(fxSameMs.getMeta().projectState?.stage, sameTerminal.expectedStage);
      assert.equal(fxSameMs.getMeta().assistantEvents?.events.at(-1)?.payload?.status, sameTerminal.status);
    }

    // 子场景 C：旧 completed 后新派发遭遇未知超时（delivery_unknown）不得沿用旧 completed 通过验收，对账命中后推进 running
    const fxUnknown = await createDispatchFixture("r08-unknown-no-old-completed-", {
      fixedNowIso: fixedMs,
      initGitHead: true,
    });
    await fxUnknown.bind("ok-1", { executorAgentId: "w1" }, "第一轮");
    await fxUnknown.updateProgress({ repoAlias: "svc", executorStatus: "completed", executorSummary: "done" });
    await fxUnknown.updateProgress({
      recordVerification: { repoAlias: "svc", kind: "test", status: "passed", summary: "test passed" },
    });
    fxUnknown.setOnSendAgentMessage(async (_id, _text, _opts, defaultImpl) => {
      await defaultImpl();
      throw Object.assign(new Error("No response"), { code: "DAEMON_REQUEST_TIMEOUT" });
    });
    const unk = await fxUnknown.bind("unk-2", { executorAgentId: "w1" }, "第二轮超时");
    assert.equal(unk.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.equal(unk.boundExecutor?.status, "bound");
    await assert.rejects(
      () => fxUnknown.updateProgress({ acceptanceStatus: "verified" }),
      /ACCEPTANCE_EVIDENCE_REQUIRED/,
    );
    fxUnknown.setOnSendAgentMessage(undefined);
    fxUnknown.setOnFetchAgentTimeline(async () => ({
      entries: [
        makeTimelineRow(1, fxUnknown.nowIso, {
          type: "user_message",
          text: "第二轮超时",
          clientMessageId: "unk-2",
        }),
      ],
      hasOlder: false,
      startCursor: { seq: 1 },
      error: null,
      gap: false,
      staleCursor: false,
    }));
    const reconciled = await fxUnknown.bind("unk-2", { executorAgentId: "w1" }, "第二轮超时");
    assert.equal(reconciled.boundExecutor?.taskDelivery?.status, "dispatched");
    assert.equal(reconciled.boundExecutor?.status, "running");
    assert.equal(reconciled.alreadyDispatched, true);
    assert.equal(fxUnknown.sends.filter((s) => s.messageId === "unk-2").length, 1);
  });

  it("R12-2: 参考仓首次绑定与复用在预记后发送紧前复核实时只读模式，漂移/查不到均零发送并撤销占位，未知发送不当未发", async () => {
    const proto = DaemonClient.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;

    for (const reuse of [false, true]) {
      const fx = await createDispatchFixture(`r12-pre-send-mode-drift-${reuse ? "reuse" : "bind"}-`);
      fx.setRepoRole("reference");

      let liveMode = "read-only";
      const trace: Array<readonly unknown[]> = [];
      const transport = {
        createRequestId: () => "rq-r12-sdk",
        activeTurnBehaviorForHost: proto.activeTurnBehaviorForHost,
        async sendRequest({
          message,
          select,
        }: {
          message: { type: string; agentId: string; requestId: string; modeId?: string; messageId?: string };
          select: (msg: unknown) => unknown;
        }) {
          if (message.type === "set_agent_mode_request") {
            liveMode = message.modeId!;
            trace.push(["mode", message.agentId, liveMode]);
            return select(
              SetAgentModeResponseMessageSchema.parse({
                type: "set_agent_mode_response",
                payload: { agentId: message.agentId, requestId: message.requestId, accepted: true, error: null },
              }),
            );
          }
          if (message.type === "send_agent_message_request") {
            trace.push(["send", message.agentId, message.messageId, liveMode]);
            return select(
              SendAgentMessageResponseMessageSchema.parse({
                type: "send_agent_message_response",
                payload: { agentId: message.agentId, requestId: message.requestId, accepted: true, error: null },
              }),
            );
          }
          throw new Error(`unexpected message type: ${message.type}`);
        },
      };

      fx.setOnSendAgentMessage((id, text, sendOpts) =>
        proto.sendAgentMessage.call(transport, id, text, sendOpts) as Promise<Record<string, never>>,
      );
      fx.setOnFetchAgent(async (agentId, defaultImpl) => {
        if (agentId !== "ref-worker") return await defaultImpl();
        trace.push(["refresh", agentId, liveMode]);
        return {
          agent: fx.makeSdkSnapshot(agentId, {
            currentModeId: liveMode,
            metadata: {
              multiRepoRole: "reference-readonly",
              multiRepoReadonlyModeId: "read-only",
            },
          }),
        };
      });

      const refOpts = { allowReferenceReadonly: true, executorAgentId: "ref-worker" };
      if (reuse) {
        const first = await fx.bind("first-read", refOpts, "首轮只读调研");
        assert.equal(first.taskDispatched, true);
        await fx.updateProgress({ repoAlias: "svc", executorStatus: "completed", executorSummary: "read done" });
      }
      trace.length = 0;

      // 在持久预记 not_dispatched 写盘期间通过真实 SDK setAgentMode 切为 full-access
      fx.setOnPersistMeta(async (nextMeta) => {
        const delivery = nextMeta.projectState?.members[0]?.executor?.taskDelivery;
        if (delivery?.dispatchId === "during-persist" && delivery.status === "not_dispatched") {
          await proto.setAgentMode.call(transport, "ref-worker", "full-access");
        }
      });

      await assert.rejects(
        () => fx.bind("during-persist", refOpts, "预记期间模式漂移"),
        /REFERENCE_REPO_READONLY_MODE_FORBIDDEN/,
        `reuse=${reuse} 预记期间切为 full-access 必须拒绝且零发送`,
      );
      fx.setOnPersistMeta(undefined);

      assert.equal(
        trace.some((entry) => entry[0] === "send"),
        false,
        `reuse=${reuse} 预记期间模式漂移严禁调用 send`,
      );

      const execAfterDrift = fx.getMeta().projectState?.members[0]?.executor;
      if (reuse) {
        assert.equal(execAfterDrift?.agentId, "ref-worker");
        assert.equal(execAfterDrift?.status, "completed", "复用路径漂移撤销占位须恢复原有效状态");
        assert.equal(execAfterDrift?.summary, "read done");
        assert.equal(execAfterDrift?.taskDelivery?.dispatchId, "first-read");
        assert.deepEqual(
          execAfterDrift?.taskDeliveryHistory?.map((d) => d.dispatchId),
          ["first-read"],
        );
      } else {
        assert.equal(execAfterDrift, undefined, "首次绑定路径漂移撤销占位须恢复为空绑定");
      }

      // 保持 full-access 时下一次仍被拒绝；切回 read-only 后重试可正常发送一次
      await assert.rejects(
        () => fx.bind("after-persist", refOpts, "仍可写时继续拒绝"),
        /REFERENCE_REPO_READONLY_MODE_FORBIDDEN/,
      );
      assert.equal(trace.some((entry) => entry[0] === "send"), false);

      await proto.setAgentMode.call(transport, "ref-worker", "read-only");
      const recovered = await fx.bind("during-persist", refOpts, "预记期间模式漂移");
      assert.equal(recovered.taskDispatched, true);
      assert.equal(
        trace.filter((entry) => entry[0] === "send" && entry[2] === "during-persist").length,
        1,
        "恢复只读后重试应正常发送一次",
      );
    }

    // 预记期间二次查询无法确认会话模式（fetchAgent 抛错与返回查不到）-> 零发送并撤销占位，恢复原有效记录
    for (const reuse of [false, true]) {
      for (const failureMode of ["throw", "missing"] as const) {
        const fxUnverifiable = await createDispatchFixture(
          `r12-pre-send-fetch-${failureMode}-${reuse ? "reuse" : "bind"}-`,
        );
        fxUnverifiable.setRepoRole("reference");
        let failAfterPreSend = false;
        fxUnverifiable.setOnFetchAgent(async (agentId, defaultImpl) => {
          if (agentId !== "ref-worker") return await defaultImpl();
          if (failAfterPreSend) {
            if (failureMode === "throw") {
              throw new Error("host fetch timeout");
            }
            return { agent: null as unknown as Record<string, unknown> };
          }
          return {
            agent: fxUnverifiable.makeSdkSnapshot(agentId, {
              currentModeId: "read-only",
              metadata: { multiRepoRole: "reference-readonly", multiRepoReadonlyModeId: "read-only" },
            }),
          };
        });
        const refOpts = { allowReferenceReadonly: true, executorAgentId: "ref-worker" };
        if (reuse) {
          await fxUnverifiable.bind("seed-ro", refOpts, "初始只读");
        }
        fxUnverifiable.setOnPersistMeta((nextMeta) => {
          const delivery = nextMeta.projectState?.members[0]?.executor?.taskDelivery;
          if (delivery?.dispatchId === "fetch-fail-task" && delivery.status === "not_dispatched") {
            failAfterPreSend = true;
          }
        });
        await assert.rejects(
          () => fxUnverifiable.bind("fetch-fail-task", refOpts, "二次查询失败"),
          /REFERENCE_REPO_READONLY_UNENFORCEABLE/,
          `reuse=${reuse} mode=${failureMode} 发送前查不到模式必须拒绝`,
        );
        fxUnverifiable.setOnPersistMeta(undefined);
        assert.equal(failAfterPreSend, true, "必须先完成持久预记再在发送紧前复核失败");
        assert.equal(
          fxUnverifiable.sends.filter((s) => s.messageId === "fetch-fail-task").length,
          0,
          "发送前查不到模式必须零发送",
        );
        const afterFail = fxUnverifiable.getMeta().projectState?.members[0]?.executor;
        if (reuse) {
          assert.equal(afterFail?.taskDelivery?.dispatchId, "seed-ro");
          assert.deepEqual(afterFail?.taskDeliveryHistory?.map((d) => d.dispatchId), ["seed-ro"]);
        } else {
          assert.equal(afterFail, undefined);
        }
      }
    }

    // 发送紧前复核通过后，真实 send() 遇 SDK DAEMON_REQUEST_TIMEOUT -> 绝不可按未发撤销占位，同号重放零重发
    const fxUnknownSend = await createDispatchFixture("r12-unknown-send-not-rolled-back-");
    fxUnknownSend.setRepoRole("reference");
    fxUnknownSend.setOnFetchAgent(async (agentId, defaultImpl) => {
      if (agentId !== "ref-worker") return await defaultImpl();
      return {
        agent: fxUnknownSend.makeSdkSnapshot(agentId, {
          currentModeId: "read-only",
          metadata: { multiRepoRole: "reference-readonly", multiRepoReadonlyModeId: "read-only" },
        }),
      };
    });
    fxUnknownSend.setOnSendAgentMessage(async (_id, _text, _opts, defaultImpl) => {
      await defaultImpl();
      throw Object.assign(new Error("No response"), { code: "DAEMON_REQUEST_TIMEOUT" });
    });
    const refOpts = { allowReferenceReadonly: true, executorAgentId: "ref-worker" };
    const unkRes = await fxUnknownSend.bind("ro-timeout", refOpts, "只读超时任务");
    assert.equal(unkRes.taskDispatched, false);
    assert.equal(unkRes.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.equal(fxUnknownSend.sends.length, 1);

    fxUnknownSend.setOnSendAgentMessage(undefined);
    const replayRes = await fxUnknownSend.bind("ro-timeout", refOpts, "只读超时任务");
    assert.equal(replayRes.taskDispatched, false);
    assert.equal(replayRes.boundExecutor?.taskDelivery?.status, "delivery_unknown");
    assert.equal(fxUnknownSend.sends.length, 1, "未知发送绝不可按未发重放");
  });

  it("R12a 回归: 持久预记后能力查询期间切为可写时首次与复用均零发送并撤销，只读对照各发一次且能力查询先于最后实时快照", async () => {
    const proto = DaemonClient.prototype as unknown as {
      activeTurnBehaviorForHost: unknown;
      sendAgentMessage: (...args: unknown[]) => Promise<unknown>;
      setAgentMode: (...args: unknown[]) => Promise<unknown>;
      listProviderModes: (...args: unknown[]) => Promise<{ modes: Array<{ id: string; label?: string }> }>;
      sendCorrelatedSessionRequest: unknown;
      sendCorrelatedRequest: unknown;
    };

    for (const reuse of [false, true]) {
      for (const change of ["none", "duringLastList"] as const) {
        const fx = await createDispatchFixture(`r12a-cap-${reuse ? "reuse" : "bind"}-${change}-`);
        fx.setRepoRole("reference");
        let currentMode = "read-only";
        let saved = false;
        let reqSeq = 0;
        const trace: Array<readonly unknown[]> = [];
        const transport = {
          createRequestId: () => `r12a-req-${++reqSeq}`,
          activeTurnBehaviorForHost: proto.activeTurnBehaviorForHost,
          sendCorrelatedSessionRequest: proto.sendCorrelatedSessionRequest,
          sendCorrelatedRequest: proto.sendCorrelatedRequest,
          async sendRequest({
            message,
            select,
          }: {
            message: { type: string; agentId?: string; requestId: string; modeId?: string; messageId?: string; provider?: string };
            select: (msg: unknown) => unknown;
          }) {
            if (message.type === "set_agent_mode_request") {
              currentMode = message.modeId ?? currentMode;
              trace.push(["mode", message.agentId, currentMode]);
              return select(
                SetAgentModeResponseMessageSchema.parse({
                  type: "set_agent_mode_response",
                  payload: { agentId: message.agentId!, requestId: message.requestId, accepted: true, error: null },
                }),
              );
            }
            if (message.type === "list_provider_modes_request") {
              trace.push(["list-start", message.provider, currentMode]);
              if (saved && change === "duringLastList") {
                await proto.setAgentMode.call(transport, "ref-worker", "full-access");
              }
              const res = select(
                ListProviderModesResponseMessageSchema.parse({
                  type: "list_provider_modes_response",
                  payload: {
                    requestId: message.requestId,
                    provider: message.provider!,
                    error: null,
                    modes: [
                      { id: "full-access", label: "write" },
                      { id: "read-only", label: "read only" },
                    ],
                    fetchedAt: fx.nowIso,
                  },
                }),
              );
              trace.push(["list-end", message.provider, currentMode]);
              return res;
            }
            if (message.type === "send_agent_message_request") {
              trace.push(["send", message.agentId, message.messageId, currentMode]);
              return select(
                SendAgentMessageResponseMessageSchema.parse({
                  type: "send_agent_message_response",
                  payload: { agentId: message.agentId!, requestId: message.requestId, accepted: true, error: null },
                }),
              );
            }
            throw new Error(`unexpected request: ${message.type}`);
          },
        };

        fx.setOnFetchAgent(async (agentId, defaultImpl) => {
          if (agentId !== "ref-worker") return await defaultImpl();
          trace.push(["refresh", agentId, currentMode]);
          return {
            agent: fx.makeSdkSnapshot(agentId, {
              currentModeId: currentMode,
              metadata: { multiRepoRole: "reference-readonly", multiRepoReadonlyModeId: "read-only" },
            }),
          };
        });
        fx.setOnListProviderModes(async (provider) =>
          await proto.listProviderModes.call(transport, provider ?? "codex"),
        );
        fx.setOnSendAgentMessage(async (agentId, text, opts) => {
          await proto.sendAgentMessage.call(transport, agentId, text, opts);
          return {};
        });

        const refOpts = { allowReferenceReadonly: true, executorAgentId: "ref-worker" };
        if (reuse) {
          await fx.bind("seed-read", refOpts, "初始只读任务");
        }
        trace.length = 0;
        fx.setOnPersistMeta((nextMeta) => {
          const delivery = nextMeta.projectState?.members[0]?.executor?.taskDelivery;
          if (delivery?.dispatchId === "cap-read" && delivery.status === "not_dispatched") {
            trace.push(["reserve", delivery.agentId, delivery.dispatchId]);
            saved = true;
          }
        });

        if (change === "none") {
          const res = await fx.bind("cap-read", refOpts, "只读对照任务");
          assert.equal(res.taskDispatched, true);
          assert.equal(trace.filter((e) => e[0] === "send").length, 1);
          assert.equal(trace.find((e) => e[0] === "send")?.[3], "read-only");
        } else {
          await assert.rejects(
            () => fx.bind("cap-read", refOpts, "能力查询期切可写"),
            /REFERENCE_REPO_READONLY_MODE_FORBIDDEN/,
          );
          assert.equal(trace.filter((e) => e[0] === "send").length, 0, `reuse=${reuse} 能力查询期切可写必须零发送`);
          assert.equal(
            fx.getMeta().projectState?.members[0]?.executor?.taskDelivery?.dispatchId,
            reuse ? "seed-read" : undefined,
          );
        }

        const reserveIdx = trace.findIndex((e) => e[0] === "reserve");
        assert.ok(reserveIdx >= 0);
        const afterReserve = trace.slice(reserveIdx + 1);
        const listEndIdx = afterReserve.findIndex((e) => e[0] === "list-end");
        const refreshIdx = afterReserve.findIndex((e) => e[0] === "refresh");
        assert.ok(listEndIdx !== -1, "预记后仍必须执行宿主能力校验");
        assert.ok(refreshIdx > listEndIdx, "能力查询必须先于最后一次实时快照读取");
        assert.equal(
          afterReserve.slice(refreshIdx + 1).some((e) => e[0] === "list-start"),
          false,
          "最后快照后不得再跨异步能力查询",
        );
      }
    }
  });

  it("R12b 回归: 断连同时阻断核验与撤销，重连先安全补偿使同号只发一次、首次可换人，且真发未知仍只查不重发", async () => {
    const proto = DaemonClient.prototype as unknown as {
      unavailableError: (this: { destinationServerId: string }) => Error & { code?: string };
    };
    const makeDisconnected = (hostId: string) => proto.unavailableError.call({ destinationServerId: hostId });

    for (const reuse of [false, true]) {
      const fx = await createDispatchFixture(`r12b-retry-${reuse ? "reuse" : "bind"}-`);
      fx.setRepoRole("reference");
      let offline = false;
      fx.setOnFindWorkspace(async (def) => {
        if (offline) throw makeDisconnected(fx.origin.hostId);
        return await def();
      });
      fx.setOnFetchAgent(async (agentId, def) => {
        if (agentId !== "ref-worker") return await def();
        if (offline) throw makeDisconnected(fx.origin.hostId);
        return {
          agent: fx.makeSdkSnapshot(agentId, {
            currentModeId: "read-only",
            metadata: { multiRepoRole: "reference-readonly", multiRepoReadonlyModeId: "read-only" },
          }),
        };
      });
      const opts = { allowReferenceReadonly: true, executorAgentId: "ref-worker" };
      if (reuse) {
        await fx.bind("initial", opts, "初始只读");
      }
      fx.setOnPersistMeta((nextMeta) => {
        const d = nextMeta.projectState?.members[0]?.executor?.taskDelivery;
        if (d?.dispatchId === "verify-read" && d.status === "not_dispatched") {
          offline = true;
        }
      });
      await assert.rejects(
        () => fx.bind("verify-read", opts, "断连未发任务"),
        /REFERENCE_REPO_READONLY_UNENFORCEABLE/,
      );
      assert.equal(fx.sends.filter((s) => s.messageId === "verify-read").length, 0);

      offline = false;
      fx.setOnPersistMeta(undefined);
      const retried = await fx.bind("verify-read", opts, "断连未发任务");
      assert.equal(retried.ok, true);
      assert.equal(retried.taskDispatched, true, `reuse=${reuse} 重连后同号重试须正常发送一次`);
      assert.equal(fx.sends.filter((s) => s.messageId === "verify-read").length, 1);
      assert.equal(fx.getMeta().projectState?.members[0]?.executor?.taskDelivery?.status, "dispatched");
    }

    // 首次绑定断连未发 -> 重连后直接换人应成功
    const fxSwapFirst = await createDispatchFixture("r12b-first-swap-");
    fxSwapFirst.setRepoRole("reference");
    let offlineSwap = false;
    fxSwapFirst.setOnFindWorkspace(async (def) => {
      if (offlineSwap) throw makeDisconnected(fxSwapFirst.origin.hostId);
      return await def();
    });
    fxSwapFirst.setOnFetchAgent(async (agentId, def) => {
      if (agentId === fxSwapFirst.origin.assistantSessionId) return await def();
      if (offlineSwap) throw makeDisconnected(fxSwapFirst.origin.hostId);
      return {
        agent: fxSwapFirst.makeSdkSnapshot(agentId, {
          currentModeId: "read-only",
          metadata: { multiRepoRole: "reference-readonly", multiRepoReadonlyModeId: "read-only" },
        }),
      };
    });
    fxSwapFirst.setOnPersistMeta((nextMeta) => {
      const d = nextMeta.projectState?.members[0]?.executor?.taskDelivery;
      if (d?.dispatchId === "verify-read" && d.status === "not_dispatched") {
        offlineSwap = true;
      }
    });
    await assert.rejects(
      () => fxSwapFirst.bind("verify-read", { allowReferenceReadonly: true, executorAgentId: "ref-worker" }, "断连"),
      /REFERENCE_REPO_READONLY_UNENFORCEABLE/,
    );
    offlineSwap = false;
    fxSwapFirst.setOnPersistMeta(undefined);
    const swapped = await fxSwapFirst.bind(
      "swap-read",
      { allowReferenceReadonly: true, executorAgentId: "ref-replacement" },
      "首次断连换人",
    );
    assert.equal(swapped.taskDispatched, true);
    assert.equal(fxSwapFirst.getMeta().projectState?.members[0]?.executor?.agentId, "ref-replacement");
    assert.equal(fxSwapFirst.sends.length, 1);
  });

  it("R02 回归: 已验收项目复用派单明确被拒仅在无冲突时恢复验收与 sync；显式撤销、新增阻塞、HEAD 变更与成功派发均不恢复；失败重验与写失败未落盘不计变更", async () => {
    for (const control of [
      "unchanged",
      "explicitRevoke",
      "failedReverify",
      "failedRevokePersist",
      "newBlocker",
      "newHead",
      "success",
    ] as const) {
      const fx = await createDispatchFixture(`r02-accept-${control}-`, { initGitHead: true });
      const opts = { executorAgentId: "w1" };
      await fx.bind("first-w1", opts, "第一项任务");
      fx.mutateMeta((meta) => {
        const m = meta.projectState!.members[0]!;
        m.executor = { ...m.executor!, status: "completed", updatedAt: fx.nowIso };
        return meta;
      });
      await fx.updateProgress({
        recordVerification: { repoAlias: "svc", kind: "test", status: "passed", summary: "verified first task" },
      });
      await fx.updateProgress({ acceptanceStatus: "verified" });
      assert.equal(fx.getMeta().projectState?.acceptanceStatus, "verified");
      const priorEvidenceJson = JSON.stringify(fx.getMeta().projectState?.members[0]?.verification);

      let duringAcceptance: string | undefined;
      fx.setOnSendAgentMessage(async (_agentId, _text, _opts, def) => {
        duringAcceptance = fx.getMeta().projectState?.acceptanceStatus;
        if (control === "explicitRevoke") {
          await fx.updateProgress({ acceptanceStatus: "unverified" });
        } else if (control === "failedReverify") {
          // 双拒绝：在途重验被拒且元数据完全未变，不得阻断随后派单明确拒绝后的旧验收恢复
          const beforeJson = JSON.stringify(fx.getMeta());
          await assert.rejects(
            () => fx.updateProgress({ acceptanceStatus: "verified" }),
            /ACCEPTANCE_EVIDENCE_REQUIRED/,
          );
          assert.equal(JSON.stringify(fx.getMeta()), beforeJson, "失败重验不得改动元数据");
        } else if (control === "failedRevokePersist") {
          // 写失败未落盘对照：显式撤销落盘抛错，不得计入显式验收变更
          const beforeJson = JSON.stringify(fx.getMeta());
          fx.setOnPersistMeta(() => {
            throw new Error("PERSIST_FAILED_REVOKE");
          });
          try {
            await assert.rejects(
              () => fx.updateProgress({ acceptanceStatus: "unverified" }),
              /PERSIST_FAILED_REVOKE/,
            );
          } finally {
            fx.setOnPersistMeta(undefined);
          }
          assert.equal(JSON.stringify(fx.getMeta()), beforeJson, "写失败撤销不得改动元数据");
        } else if (control === "newBlocker") {
          await fx.updateProgress({ addBlocker: { summary: "new blocker" } });
        } else if (control === "newHead") {
          await fs.writeFile(path.join(fx.worktreePath, "HEAD_CHANGE.txt"), "changed\n", "utf8");
          execFileSync("git", ["add", "HEAD_CHANGE.txt"], { cwd: fx.worktreePath });
          execFileSync("git", ["commit", "-q", "-m", "new head"], { cwd: fx.worktreePath });
        }
        if (control === "success") {
          return await def();
        }
        throw new Error("sendAgentMessage rejected");
      });

      if (control === "success") {
        const okRes = await fx.bind("second-w1", opts, "第二项任务");
        assert.equal(okRes.taskDispatched, true);
      } else {
        await assert.rejects(
          () => fx.bind("second-w1", opts, "第二项任务"),
          /EXECUTOR_TASK_DELIVERY_FAILED/,
        );
      }

      assert.equal(duringAcceptance, "unverified", "在途期间必须临时降为 unverified，绝不误验收");
      const afterMeta = fx.getMeta();
      const synced = await fx.syncEvents({ reconcileDelivery: false });
      const queried = await fx.query();
      if (control === "unchanged" || control === "failedReverify" || control === "failedRevokePersist") {
        assert.equal(afterMeta.projectState?.acceptanceStatus, "verified", `control=${control} 必须恢复 verified`);
        assert.equal(afterMeta.projectState?.stage, "verified", `control=${control} 必须恢复 verified 阶段`);
        assert.equal(synced.workspace.projectState?.acceptanceStatus, "verified", `control=${control} sync 必须同步为 verified`);
        assert.equal(queried.workspace?.projectState?.acceptanceStatus, "verified", `control=${control} query 必须同步为 verified`);
        const restoredExecutor = afterMeta.projectState?.members[0]?.executor;
        assert.equal(restoredExecutor?.agentId, "w1", `control=${control} 必须保留旧执行者`);
        assert.equal(restoredExecutor?.status, "completed", `control=${control} 必须恢复旧执行者终态`);
        assert.equal(restoredExecutor?.taskDelivery?.dispatchId, "first-w1", `control=${control} 必须恢复旧派单回执`);
        assert.equal(
          JSON.stringify(afterMeta.projectState?.members[0]?.verification),
          priorEvidenceJson,
          `control=${control} 必须保留旧验收证据`,
        );
      } else {
        assert.equal(afterMeta.projectState?.acceptanceStatus, "unverified", `control=${control} 不得恢复 verified`);
        assert.equal(synced.workspace.projectState?.acceptanceStatus, "unverified", `control=${control} sync 必须保持 unverified`);
        assert.equal(queried.workspace?.projectState?.acceptanceStatus, "unverified", `control=${control} query 必须保持 unverified`);
      }
    }

    // 保留 R11 重验被拒触发真实降级持久化的语义（写失败不落盘，写成功则持久化 unverified）
    const fxDowngrade = await createDispatchFixture("r02-reverify-downgrade-", { initGitHead: true });
    await fxDowngrade.bind("first-d", { executorAgentId: "w1" }, "首轮任务");
    fxDowngrade.mutateMeta((meta) => {
      const m = meta.projectState!.members[0]!;
      m.executor = { ...m.executor!, status: "completed", updatedAt: fxDowngrade.nowIso };
      return meta;
    });
    await fxDowngrade.updateProgress({
      recordVerification: { repoAlias: "svc", kind: "test", status: "passed", summary: "passed d" },
    });
    await fxDowngrade.updateProgress({ acceptanceStatus: "verified" });
    await fs.writeFile(path.join(fxDowngrade.worktreePath, "DRIFT.txt"), "drift\n", "utf8");
    execFileSync("git", ["add", "DRIFT.txt"], { cwd: fxDowngrade.worktreePath });
    execFileSync("git", ["commit", "-q", "-m", "drift head"], { cwd: fxDowngrade.worktreePath });
    fxDowngrade.setOnPersistMeta(() => {
      throw new Error("PERSIST_FAILED_DOWNGRADE");
    });
    await assert.rejects(
      () => fxDowngrade.updateProgress({ acceptanceStatus: "verified" }),
      /PERSIST_FAILED_DOWNGRADE/,
    );
    assert.equal(fxDowngrade.getMeta().projectState?.acceptanceStatus, "verified", "降级写失败时持久化仍未变更");
    fxDowngrade.setOnPersistMeta(undefined);
    await assert.rejects(
      () => fxDowngrade.updateProgress({ acceptanceStatus: "verified" }),
      /ACCEPTANCE_EVIDENCE_REQUIRED/,
    );
    assert.equal(fxDowngrade.getMeta().projectState?.acceptanceStatus, "unverified", "重验被拒触发的真实降级必须落盘");
  });
});
