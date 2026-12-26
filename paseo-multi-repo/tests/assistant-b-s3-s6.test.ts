import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { AgentTimelineEntryPayloadSchema } from "@getpaseo/protocol/messages";
import contribute from "../index.server";
import {
  AiSessionPlanningRegistry,
  type AiSessionPlanningPaseoApi,
  approveAndCommitPlan,
  getPlanningState,
  retryPlanningSession,
  startAiSessionPlanning,
  submitPlanningProposal,
} from "../server/ai-session-planning";
import { createAgentOpenBeforeHandler } from "../server/agent-bridge";
import {
  AssistantEventHub,
  deliverAssistantEventToOrigin,
  type AssistantHostApiLike,
  verifyAssistantOrigin,
} from "../server/assistant-events";
import {
  AssistantRouteRegistry,
  assistantGetRepoStandards,
  assistantManageProject,
  assistantPlanWorkspace,
} from "../server/assistant-route";
import {
  CLAIM_BRIDGE_PROTOCOL_VERSION,
  type ClaimBridgeResponse,
  startClaimBridge,
} from "../server/claim-bridge";
import { MultiRepoIndex } from "../server/multi-repo-index";
import { retryPendingMember } from "../server/pending-members";
import {
  attachRepo, detachRepo, persistWorkspaceMetaWithRollback, readWorkspaceMultiRepoMeta,
  withWorkspaceLock, type ProvisionerPaseoApi,
} from "../server/provisioner";
import { startAiSessionPlanningRpc } from "../shared/rpc";
import {
  DEFAULT_MULTI_REPO_SETTINGS,
  MultiRepoMetaSchema,
  StartAiSessionPlanningInputSchema,
  type MultiRepoMeta,
  type MultiRepoSettings,
} from "../shared/schema";

const tempDirs: string[] = [];

async function mkTmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function awaitBounded<T>(promise: Promise<T>, label: string, timeoutMs = 4_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`bounded wait timeout (${timeoutMs}ms): ${label}`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function createTempGitRepo(
  parentDir: string,
  name: string,
  files: Record<string, string> = {},
  branch = "main",
): string {
  const repoDir = path.join(parentDir, name);
  execFileSync("mkdir", ["-p", repoDir]);
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-b", branch]);
  git(["config", "user.name", "B Sandbox"]);
  git(["config", "user.email", "b-sandbox@local.invalid"]);
  execFileSync("sh", ["-c", `printf '# ${name}\\n' > README.md`], { cwd: repoDir });
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(repoDir, relPath);
    execFileSync("mkdir", ["-p", path.dirname(absPath)]);
    execFileSync(
      "node",
      ["-e", "require('fs').writeFileSync(process.argv[1], process.argv[2], 'utf8')", absPath, content],
    );
  }
  git(["add", "."]);
  git(["commit", "-m", `init ${name}`]);
  return repoDir;
}

function makeSdkTimelineEntry(
  seq: number,
  timestamp: string,
  item: Record<string, unknown>,
  provider = "hermes-acp",
): Record<string, unknown> {
  return AgentTimelineEntryPayloadSchema.parse({
    provider,
    timestamp,
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: [],
    item,
  }) as unknown as Record<string, unknown>;
}

interface MockAgentRecord {
  id: string;
  serverId: string;
  workspaceId: string;
  cwd?: string;
  provider: string;
  status: string;
  archivedAt: string | null;
  parentAgentId: string | null;
  metadata: Record<string, unknown>;
  labels: Record<string, string>;
  prompts: string[];
  timeline: Record<string, unknown>[];
}

interface MockWorkspaceRecord {
  id: string;
  title: string;
  directory: string;
  metadata: Record<string, unknown>;
  archived: boolean;
  status: "ready" | "archived";
}

interface CreateSdkHostOptions {
  serverId?: string;
  projects?: Array<{ projectId: string; projectDisplayName: string; projectRootPath: string; projectKind: "git" }>;
  onTimelineAppend?: (
    agentId: string,
    item: Record<string, unknown>,
    defaultImpl: () => Promise<{ seq: number; epoch: string }>,
  ) => Promise<{ seq: number; epoch: string }>;
  onAgentCreate?: (
    opts: Record<string, unknown>,
    defaultImpl: () => Promise<{ id: string; cwd?: string }>,
  ) => Promise<{ id: string; cwd?: string }>;
  onSetMetadata?: (
    wsId: string,
    patch: Record<string, unknown>,
    defaultImpl: () => Promise<void>,
  ) => Promise<void>;
}

/**
 * 锁定 @getpaseo/client@0.18.1 / @getpaseo/protocol@0.18.1 真实形态的离线宿主夹具：
 * - `address: { serverId, agentId }` 仅挂在 `PaseoAgentHandle` 上，不挂在 `refresh().agent` 快照上；
 * - timeline 条目经 `AgentTimelineEntryPayloadSchema.parse` 严格校验；
 * - 记录精确的 `agents.create` / `agents.ref().archive()` / `terminals.create` 计数与 ID。
 */
function createSdkFaithfulHost(options: CreateSdkHostOptions = {}) {
  const hostServerId = options.serverId ?? "srv_real_b_host";
  const workspaces = new Map<string, MockWorkspaceRecord>();
  const agents = new Map<string, MockAgentRecord>();
  const createdAgents: Array<{ id: string; role: string | undefined; workspaceId?: string; cwd?: string }> = [];
  const archivedAgentIds: string[] = [];
  const createdTerminals: Array<{ id: string; workspaceId: string; cwd: string }> = [];
  let wsSeq = 0;
  let agentSeq = 0;
  let termSeq = 0;
  let workspaceCreateCount = 0;

  let onTimelineAppend = options.onTimelineAppend;
  let onAgentCreate = options.onAgentCreate;
  let onSetMetadata = options.onSetMetadata;

  const registerHermesAgent = (id: string, extra: Partial<MockAgentRecord> = {}) => {
    const rec: MockAgentRecord = {
      id,
      serverId: extra.serverId ?? hostServerId,
      workspaceId: extra.workspaceId ?? "ws-hermes-chat",
      cwd: extra.cwd ?? "/tmp/hermes-chat",
      provider: extra.provider ?? "hermes-acp/default",
      status: extra.status ?? "idle",
      archivedAt: extra.archivedAt ?? null,
      parentAgentId: extra.parentAgentId ?? null,
      metadata: extra.metadata ? { ...extra.metadata } : {},
      labels: extra.labels ? { ...extra.labels } : {},
      prompts: [],
      timeline: extra.timeline ? [...extra.timeline] : [],
    };
    agents.set(id, rec);
    return rec;
  };

  registerHermesAgent("hermes-main-1", { workspaceId: "ws-hermes-1", serverId: hostServerId });

  const makeWorkspaceHandle = (rec: MockWorkspaceRecord) => ({
    id: rec.id,
    title: rec.title,
    directory: rec.directory,
    get metadata() {
      return structuredClone(rec.metadata);
    },
    get status() {
      return rec.status;
    },
    get archivedAt() {
      return rec.archived ? new Date().toISOString() : null;
    },
    async refresh() {
      return makeWorkspaceHandle(rec);
    },
    async setMetadata(patch: Record<string, unknown>) {
      const defaultImpl = async () => {
        rec.metadata = { ...rec.metadata, ...structuredClone(patch) };
      };
      if (onSetMetadata) {
        await onSetMetadata(rec.id, patch, defaultImpl);
      } else {
        await defaultImpl();
      }
    },
    async archive() {
      rec.archived = true;
      rec.status = "archived";
    },
  });

  const makeAgentSnapshot = (rec: MockAgentRecord) => ({
    // 严格忠实 SDK 0.18.1：AgentSnapshotPayload 无 address 字段！address 仅在 PaseoAgentHandle 上
    id: rec.id,
    workspaceId: rec.workspaceId,
    cwd: rec.cwd,
    provider: rec.provider,
    status: rec.status,
    archivedAt: rec.archivedAt,
    parentAgentId: rec.parentAgentId,
    metadata: structuredClone(rec.metadata),
    labels: { ...rec.labels },
  });

  const api = {
    projects: {
      async list() {
        return { projects: options.projects ?? [] };
      },
    },
    config: {
      async get() {
        return {
          config: {
            agentProfiles: [
              { id: "planner-ro", provider: "antigravity", model: "gemini-pro", modeId: "plan" },
              { id: "lead-dev", provider: "antigravity", model: "gemini-pro", modeId: "full-access" },
            ],
          },
        };
      },
    },
    providers: {
      async listAvailable() {
        return { providers: [{ provider: "antigravity", available: true }] };
      },
      async listModels(provider: string) {
        if (provider === "antigravity") {
          return { models: [{ id: "gemini-pro", isDefault: true, isSelectable: true }] };
        }
        return { models: [] };
      },
      async listModes() {
        return { modes: [{ id: "plan" }, { id: "full-access" }] };
      },
    },
    workspaces: {
      async create(opts: { title?: string; source?: { path?: string }; metadata?: Record<string, unknown> }) {
        workspaceCreateCount += 1;
        const id = `ws-b-${++wsSeq}`;
        const rec: MockWorkspaceRecord = {
          id,
          title: opts.title ?? id,
          directory: opts.source?.path ?? "",
          metadata: opts.metadata ? structuredClone(opts.metadata) : {},
          archived: false,
          status: "ready",
        };
        workspaces.set(id, rec);
        return makeWorkspaceHandle(rec);
      },
      async list() {
        return {
          entries: Array.from(workspaces.values()).map(makeWorkspaceHandle),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref(id: string) {
        const rec = workspaces.get(id);
        if (!rec) {
          return {
            id,
            title: id,
            directory: "",
            metadata: {},
            async refresh() {
              throw new Error(`workspace not found: ${id}`);
            },
            async setMetadata() {
              throw new Error(`workspace not found: ${id}`);
            },
          };
        }
        return makeWorkspaceHandle(rec);
      },
    },
    terminals: {
      async create(opts: { workspaceId: string; cwd: string }) {
        const id = `term-b-${++termSeq}`;
        createdTerminals.push({ id, workspaceId: opts.workspaceId, cwd: opts.cwd });
        return { id };
      },
      async list() {
        return { entries: [] };
      },
    },
    agents: {
      async create(opts: {
        workspaceId?: string;
        cwd?: string;
        config?: { provider?: string };
        prompt?: string;
        metadata?: Record<string, unknown>;
        labels?: Record<string, string>;
      }) {
        const defaultImpl = async () => {
          const id = `agent-b-${++agentSeq}`;
          const rec: MockAgentRecord = {
            id,
            serverId: hostServerId,
            workspaceId: opts.workspaceId ?? "",
            cwd: opts.cwd,
            provider: opts.config?.provider ?? "antigravity/gemini-pro",
            status: "idle",
            archivedAt: null,
            parentAgentId: null,
            metadata: opts.metadata ? structuredClone(opts.metadata) : {},
            labels: opts.labels ? { ...opts.labels } : {},
            prompts: opts.prompt ? [opts.prompt] : [],
            timeline: [],
          };
          agents.set(id, rec);
          createdAgents.push({
            id,
            role: typeof rec.metadata.multiRepoRole === "string" ? rec.metadata.multiRepoRole : undefined,
            workspaceId: opts.workspaceId,
            cwd: opts.cwd,
          });
          return { id, cwd: rec.cwd };
        };
        const created = onAgentCreate
          ? await onAgentCreate(opts as Record<string, unknown>, defaultImpl)
          : await defaultImpl();
        return {
          ...created,
          async send(message: string) {
            agents.get(created.id)?.prompts.push(message);
          },
        };
      },
      async list() {
        return {
          entries: Array.from(agents.values()).map((rec) => ({ agent: makeAgentSnapshot(rec) })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref(id: string) {
        const rec = agents.get(id);
        return {
          id,
          // 严格对齐 @getpaseo/client@0.18.1 PaseoAgentHandle.address
          address: {
            serverId: rec?.serverId ?? hostServerId,
            agentId: id,
          },
          async refresh() {
            const cur = agents.get(id);
            if (!cur) return null;
            return { agent: makeAgentSnapshot(cur), project: null };
          },
          async setMetadata(patch: Record<string, unknown>) {
            const cur = agents.get(id);
            if (!cur) return;
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete cur.metadata[k];
              else cur.metadata[k] = v;
            }
          },
          async archive() {
            const cur = agents.get(id);
            archivedAgentIds.push(id);
            if (cur) {
              cur.archivedAt = new Date().toISOString();
              cur.status = "archived";
            }
            return { archivedAt: cur?.archivedAt ?? new Date().toISOString() };
          },
          async send(message: string) {
            agents.get(id)?.prompts.push(message);
          },
          timeline: {
            async append(item: Record<string, unknown>) {
              const cur = agents.get(id);
              if (!cur) throw new Error(`agent not found: ${id}`);
              const defaultImpl = async () => {
                const seq = cur.timeline.length + 1;
                cur.timeline.push(
                  makeSdkTimelineEntry(seq, new Date().toISOString(), {
                    ...item,
                    pluginId: "paseo-multi-repo",
                  }),
                );
                return { seq, epoch: "epoch-b-1" };
              };
              if (onTimelineAppend) {
                return await onTimelineAppend(id, item, defaultImpl);
              }
              return await defaultImpl();
            },
            async refetch() {
              const cur = agents.get(id);
              return { entries: cur ? [...cur.timeline] : [] };
            },
          },
        };
      },
    },
  };

  return {
    paseo: api as unknown as AiSessionPlanningPaseoApi & ProvisionerPaseoApi & AssistantHostApiLike,
    serverId: hostServerId,
    workspaces,
    agents,
    createdAgents,
    archivedAgentIds,
    createdTerminals,
    get workspaceCreateCount() {
      return workspaceCreateCount;
    },
    setOnTimelineAppend(fn: CreateSdkHostOptions["onTimelineAppend"]) {
      onTimelineAppend = fn;
    },
    setOnAgentCreate(fn: CreateSdkHostOptions["onAgentCreate"]) {
      onAgentCreate = fn;
    },
    setOnSetMetadata(fn: CreateSdkHostOptions["onSetMetadata"]) {
      onSetMetadata = fn;
    },
    registerHermesAgent,
  };
}

async function waitForPhase(
  paseo: AiSessionPlanningPaseoApi,
  workspaceId: string,
  targetPhase: string,
  registry: AiSessionPlanningRegistry,
  index: MultiRepoIndex,
  timeoutMs = 15_000,
): Promise<MultiRepoMeta> {
  const initial = await getPlanningState(paseo, { workspaceId }, { registry, index });
  if (initial.planningPhase === targetPhase) return initial.meta;
  return await new Promise<MultiRepoMeta>((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub();
      fn();
    };
    const timer = setTimeout(() => done(() => reject(new Error(`timeout waiting phase=${targetPhase}`))), timeoutMs);
    const unsub = registry.subscribe(workspaceId, (evt) => {
      if (evt.planningPhase === targetPhase) {
        void getPlanningState(paseo, { workspaceId }, { registry, index }).then(
          (st) => {
            if (st.planningPhase === targetPhase) done(() => resolve(st.meta));
          },
          (err) => done(() => reject(err)),
        );
      }
    });
    void getPlanningState(paseo, { workspaceId }, { registry, index }).then(
      (st) => {
        if (st.planningPhase === targetPhase) done(() => resolve(st.meta));
      },
      (err) => done(() => reject(err)),
    );
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitUntil timeout: ${label}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function readMirrorMeta(rootDir: string): Promise<MultiRepoMeta> {
  const raw = await fs.readFile(path.join(rootDir, ".multi-repo.json"), "utf8");
  return MultiRepoMetaSchema.parse(JSON.parse(raw));
}

async function setupReadyV2Workspace(params: {
  tmp: string;
  ledMode: "assistant_led" | "project_led";
  repos: Array<{ alias: string; projectId: string; repoRoot: string; branch: string }>;
  taskKey: string;
  allProjects?: Array<{ projectId: string; projectDisplayName: string; projectRootPath: string; projectKind: "git" }>;
}) {
  const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: path.join(params.tmp, "ws") };
  const host = createSdkFaithfulHost({
    projects:
      params.allProjects ??
      params.repos.map((r) => ({
        projectId: r.projectId,
        projectDisplayName: r.alias,
        projectRootPath: r.repoRoot,
        projectKind: "git" as const,
      })),
  });
  const planningRegistry = new AiSessionPlanningRegistry();
  const routeRegistry = new AssistantRouteRegistry();
  const index = new MultiRepoIndex();
  const hub = new AssistantEventHub();
  const origin = {
    sourceKind: "hermes-assistant" as const,
    hostId: host.serverId,
    assistantSessionId: "hermes-main-1",
    assistantWorkspaceId: "ws-hermes-1",
    taskKey: params.taskKey,
  };

  const planned = await assistantPlanWorkspace(
    host.paseo,
    settings,
    { requirementText: `测试任务 ${params.taskKey}`, ledMode: params.ledMode, origin },
    { planningRegistry, routeRegistry, index, assistantEventHub: hub },
  );
  const submitted = await submitPlanningProposal(
    host.paseo,
    settings,
    planned.workspaceId,
    {
      summary: `提案 ${params.taskKey}`,
      planSource: "local_index",
      fallbackReason: "离线单测无外部服务地图",
      repos: params.repos.map((r) => ({
        alias: r.alias,
        projectId: r.projectId,
        repoRoot: r.repoRoot,
        baseBranch: "main",
        branch: r.branch,
        reason: "测试成员仓",
      })),
    },
    { registry: planningRegistry, index, assistantEventHub: hub },
  );
  await approveAndCommitPlan(
    host.paseo,
    settings,
    {
      workspaceId: planned.workspaceId,
      expectedPlanVersion: submitted.pendingPlan.planVersion,
      repos: submitted.pendingPlan.repos,
    },
    { registry: planningRegistry, index, assistantEventHub: hub },
  );
  const readyMeta = await waitForPhase(host.paseo, planned.workspaceId, "ready", planningRegistry, index);
  return { settings, host, planningRegistry, routeRegistry, index, hub, origin, workspaceId: planned.workspaceId, readyMeta };
}

function pushUserAuthMessage(
  host: ReturnType<typeof createSdkFaithfulHost>,
  meta: MultiRepoMeta,
  messageId: string,
  offsetMs = 2_000,
): string {
  const directive = meta.projectState!.owner.devAuthorization.requiredDirective!;
  const baseMs = Date.parse(meta.projectState!.owner.devAuthorization.challengeIssuedAt ?? new Date().toISOString());
  const ts = new Date(baseMs + offsetMs).toISOString();
  const timeline = host.agents.get("hermes-main-1")!.timeline;
  timeline.push(
    makeSdkTimelineEntry(timeline.length + 1, ts, {
      type: "user_message",
      messageId,
      text: directive,
    }),
  );
  return directive;
}

// ============================================================================
// S3: provisioner / pending-members 异步回执锁内合并、持久化与重复投递单调性
// ============================================================================
describe("S3: provisioner/pending-members 异步回执锁内合并与三处一致无回滚", () => {
  it("S3-1: attachRepo 延迟先前回执穿插扩仓与 authorize_dev，宿主/镜像/索引均无回滚且回执落地", async () => {
    const tmp = await mkTmpDir("b-s3-attach-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n" });
    const repoB = createTempGitRepo(tmp, "svc-b", { "AGENTS.md": "# B\n" });
    const repoC = createTempGitRepo(tmp, "svc-c", { "AGENTS.md": "# C\n" });

    const ctx = await setupReadyV2Workspace({
      tmp,
      ledMode: "assistant_led",
      taskKey: "task:b-s3-attach",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/s3-a" }],
      allProjects: [
        { projectId: "p-a", projectDisplayName: "svc-a", projectRootPath: repoA, projectKind: "git" },
        { projectId: "p-b", projectDisplayName: "svc-b", projectRootPath: repoB, projectKind: "git" },
        { projectId: "p-c", projectDisplayName: "svc-c", projectRootPath: repoC, projectKind: "git" },
      ],
    });

    const firstReceiptEntered = createDeferred<void>();
    const releaseFirstReceipt = createDeferred<void>();
    const pendingAppends: Array<Promise<unknown>> = [];
    let firstReceiptEventId = "";

    ctx.host.setOnTimelineAppend(async (_agentId, item, defaultImpl) => {
      const work = (async () => {
        const data = item.data as { kind?: string; eventId?: string; summary?: string } | undefined;
        if (data?.kind === "member_attached" && typeof data.summary === "string" && data.summary.includes("svc-b")) {
          firstReceiptEventId = data.eventId ?? "";
          firstReceiptEntered.resolve();
          await awaitBounded(releaseFirstReceipt.promise, "releaseFirstReceipt(svc-b)");
        }
        return await defaultImpl();
      })();
      pendingAppends.push(work);
      return await work;
    });

    try {
      // 1. 第一次扩仓 svc-b（其异步回执卡在 releaseFirstReceipt）
      await attachRepo(
        ctx.host.paseo,
        {
          workspaceId: ctx.workspaceId,
          repo: { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/s3-b" },
          reason: "首次扩仓 svc-b",
        },
        { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
      );
      await awaitBounded(firstReceiptEntered.promise, "firstReceiptEntered(svc-b)");
      assert.ok(firstReceiptEventId, "应捕获 svc-b 延迟回执的 eventId");

      // 2. 在首个回执未完成期间，完成第二次扩仓 svc-c + 用户真实开发授权 authorize_dev
      const afterC = await attachRepo(
        ctx.host.paseo,
        {
          workspaceId: ctx.workspaceId,
          repo: { projectId: "p-c", repoRoot: repoC, alias: "svc-c", baseBranch: "main", branch: "feat/s3-c" },
          reason: "二次扩仓 svc-c",
        },
        { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
      );
      pushUserAuthMessage(ctx.host, afterC.meta, "msg-s3-auth");
      await assistantManageProject(
        ctx.host.paseo,
        ctx.settings,
        { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "msg-s3-auth" },
        { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
      );

      // 3. 放行延迟的 svc-b 先前回执，等待其锁内回写收敛
      releaseFirstReceipt.resolve();
      await waitUntil(() => {
        const meta = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
        const evt = meta.assistantEvents?.events.find((e) => e.eventId === firstReceiptEventId);
        return evt?.delivery.status === "timeline_appended";
      }, 5_000, "svc-b receipt persisted");

      // 额外等待一轮微任务/IO 确保镜像与索引写完
      await new Promise((r) => setTimeout(r, 50));

      const hostMeta = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
      const mirrorMeta = await readMirrorMeta(hostMeta.rootDir);
      const indexMeta = ctx.index.get(ctx.workspaceId)!;

      for (const [label, meta] of [
        ["host", hostMeta],
        ["mirror", mirrorMeta],
        ["index", indexMeta],
      ] as const) {
        assert.deepEqual(
          meta.repos.map((r) => r.alias).sort(),
          ["svc-a", "svc-b", "svc-c"],
          `${label} 不得因延迟先前回执回滚后续扩仓 svc-c`,
        );
        assert.equal(
          meta.projectState?.owner.devAuthorization.status,
          "authorized",
          `${label} 不得因延迟先前回执抹掉后续 authorize_dev 授权`,
        );
        const bEvt = meta.assistantEvents?.events.find((e) => e.eventId === firstReceiptEventId);
        assert.equal(bEvt?.delivery.status, "timeline_appended", `${label} 应保留 svc-b 回执已投递状态`);
        assert.equal(typeof bEvt?.delivery.timelineSeq, "number", `${label} 应落盘 svc-b timelineSeq`);
      }
    } finally {
      releaseFirstReceipt.resolve();
      await Promise.allSettled(pendingAppends);
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  it("S3-2: detachRepo 延迟先前回执穿插扩仓，三处状态无回滚", async () => {
    const tmp = await mkTmpDir("b-s3-detach-");
    const repoA = createTempGitRepo(tmp, "svc-a");
    const repoB = createTempGitRepo(tmp, "svc-b");
    const repoC = createTempGitRepo(tmp, "svc-c");

    const ctx = await setupReadyV2Workspace({
      tmp,
      ledMode: "assistant_led",
      taskKey: "task:b-s3-detach",
      repos: [
        { alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/d-a" },
        { alias: "svc-b", projectId: "p-b", repoRoot: repoB, branch: "feat/d-b" },
      ],
      allProjects: [
        { projectId: "p-a", projectDisplayName: "svc-a", projectRootPath: repoA, projectKind: "git" },
        { projectId: "p-b", projectDisplayName: "svc-b", projectRootPath: repoB, projectKind: "git" },
        { projectId: "p-c", projectDisplayName: "svc-c", projectRootPath: repoC, projectKind: "git" },
      ],
    });

    const detachEntered = createDeferred<void>();
    const releaseDetach = createDeferred<void>();
    const pendingAppends: Array<Promise<unknown>> = [];
    let detachEventId = "";

    ctx.host.setOnTimelineAppend(async (_agentId, item, defaultImpl) => {
      const work = (async () => {
        const data = item.data as { kind?: string; eventId?: string } | undefined;
        if (data?.kind === "member_detached") {
          detachEventId = data.eventId ?? "";
          detachEntered.resolve();
          await awaitBounded(releaseDetach.promise, "releaseDetach(svc-b)");
        }
        return await defaultImpl();
      })();
      pendingAppends.push(work);
      return await work;
    });

    try {
      const targetB = ctx.readyMeta.repos.find((r) => r.alias === "svc-b")!;
      await detachRepo(
        ctx.host.paseo,
        { workspaceId: ctx.workspaceId, repoId: targetB.id, force: false, reason: "卸载 svc-b" },
        { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
      );
      await awaitBounded(detachEntered.promise, "detachEntered(svc-b)");

      await attachRepo(
        ctx.host.paseo,
        {
          workspaceId: ctx.workspaceId,
          repo: { projectId: "p-c", repoRoot: repoC, alias: "svc-c", baseBranch: "main", branch: "feat/d-c" },
          reason: "卸载后新挂 svc-c",
        },
        { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
      );

      releaseDetach.resolve();
      await waitUntil(() => {
        const meta = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
        return meta.assistantEvents?.events.find((e) => e.eventId === detachEventId)?.delivery.status === "timeline_appended";
      }, 5_000, "detach receipt persisted");
      await new Promise((r) => setTimeout(r, 50));

      const hostMeta = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
      const mirrorMeta = await readMirrorMeta(hostMeta.rootDir);
      const indexMeta = ctx.index.get(ctx.workspaceId)!;

      for (const [label, meta] of [
        ["host", hostMeta],
        ["mirror", mirrorMeta],
        ["index", indexMeta],
      ] as const) {
        assert.deepEqual(meta.repos.map((r) => r.alias).sort(), ["svc-a", "svc-c"], `${label} 不得抹掉 svc-c`);
        const evt = meta.assistantEvents?.events.find((e) => e.eventId === detachEventId);
        assert.equal(evt?.delivery.status, "timeline_appended", `${label} 应保存 member_detached 回执`);
      }
    } finally {
      releaseDetach.resolve();
      await Promise.allSettled(pendingAppends);
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  it("S3-3: retryPendingMember 只写一次，迟到失败回执不回滚宿主已确认的 timeline_appended", async () => {
    const tmp = await mkTmpDir("b-s3-pending-");
    const repoA = createTempGitRepo(tmp, "svc-a");
    const repoRetry = createTempGitRepo(tmp, "svc-retry");
    const repoExtra = createTempGitRepo(tmp, "svc-extra");

    const ctx = await setupReadyV2Workspace({
      tmp,
      ledMode: "assistant_led",
      taskKey: "task:b-s3-pending",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/p-a" }],
    });

    // 注入一条 failed pendingMember
    const wsRec = ctx.host.workspaces.get(ctx.workspaceId)!;
    const baseMeta = MultiRepoMetaSchema.parse(wsRec.metadata.multiRepo);
    const withPending: MultiRepoMeta = MultiRepoMetaSchema.parse({
      ...baseMeta,
      pendingMembers: [
        {
          memberId: "pm-retry-1",
          projectId: "p-retry",
          alias: "svc-retry",
          repoRoot: repoRetry,
          baseBranch: "main",
          branch: "feat/p-retry",
          state: "failed",
          attempts: 1,
          failure: { code: "UNKNOWN", message: "mock failed", at: new Date().toISOString() },
        },
      ],
    });
    wsRec.metadata = { ...wsRec.metadata, multiRepo: withPending };
    await fs.writeFile(path.join(baseMeta.rootDir, ".multi-repo.json"), `${JSON.stringify(withPending, null, 2)}\n`);
    ctx.index.set(ctx.workspaceId, withPending);

    // 宿主已写入时间线，但发送方迟迟未收到响应；重复请求只能复用这一次写入。
    let accepted: { seq: number; epoch: string } | undefined;
    const firstAttemptEntered = createDeferred<void>();
    const releaseFirstAttemptFail = createDeferred<void>();
    const pendingAppends: Array<Promise<unknown>> = [];
    let retryEventId = "";
    let appendCountForRetryEvt = 0;

    ctx.host.setOnTimelineAppend(async (_agentId, item, defaultImpl) => {
      const work = (async () => {
        const data = item.data as { kind?: string; eventId?: string; summary?: string } | undefined;
        if (data?.kind === "member_attached" && typeof data.summary === "string" && data.summary.includes("svc-retry")) {
          appendCountForRetryEvt += 1;
          if (appendCountForRetryEvt === 1) {
            retryEventId = data.eventId ?? "";
            accepted = await defaultImpl();
            firstAttemptEntered.resolve();
            await awaitBounded(releaseFirstAttemptFail.promise, "releaseFirstAttemptFail(svc-retry)");
            throw new Error("request timeout after host accepted the event");
          }
        }
        return await defaultImpl();
      })();
      pendingAppends.push(work);
      return await work;
    });

    try {
      await retryPendingMember(
        ctx.host.paseo,
        { workspaceId: ctx.workspaceId, memberId: "pm-retry-1" },
        { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
      );
      await awaitBounded(firstAttemptEntered.promise, "firstAttemptEntered(svc-retry)");
      assert.ok(retryEventId);

      // 在首次回执返回前扩仓，并模拟独立收件方持久化同一事件的实际宿主回执。
      await attachRepo(
        ctx.host.paseo,
        {
          workspaceId: ctx.workspaceId,
          repo: { projectId: "p-extra", repoRoot: repoExtra, alias: "svc-extra", baseBranch: "main", branch: "feat/p-extra" },
          reason: "重挂后扩仓 svc-extra",
        },
        { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
      );
      const receipt = accepted;
      assert.ok(receipt);
      const pending = await withWorkspaceLock(ctx.workspaceId, async () => {
        const { handle, meta } = await readWorkspaceMultiRepoMeta(ctx.host.paseo, ctx.workspaceId, { strictRefresh: true });
        const evt = meta.assistantEvents?.events.find(e => e.eventId === retryEventId);
        assert.ok(evt && meta.assistantEvents);
        const next = MultiRepoMetaSchema.parse({
          ...meta,
          assistantEvents: {
            ...meta.assistantEvents,
            events: meta.assistantEvents.events.map(e => e.eventId !== retryEventId ? e : {
              ...e,
              delivery: {
                ...e.delivery, status: "timeline_appended", timelineAppendAccepted: true,
                timelineVisibleVerified: true, timelineSeq: receipt.seq, timelineEpoch: receipt.epoch,
                deliveredVia: "timeline_append", attempts: 1, receiptUnknown: false,
              },
            }),
          },
        });
        await persistWorkspaceMetaWithRollback(handle, meta, next, "S3-3:hostReceipt");
        ctx.index.set(ctx.workspaceId, next);
        return { origin: meta.assistantOrigin!, event: evt };
      });
      const beforeRelease = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
      const beforeEvt = beforeRelease.assistantEvents?.events.find((e) => e.eventId === retryEventId);
      assert.equal(beforeEvt?.delivery.status, "timeline_appended");
      const savedSeq = beforeEvt?.delivery.timelineSeq;
      assert.equal(typeof savedSeq, "number");

      // 以旧快照加入同一在途投递，等待失败结果及其持久化完毕，不能依靠固定延时。
      const joined = deliverAssistantEventToOrigin(ctx.host.paseo, pending.origin, pending.event, { hub: ctx.hub });
      releaseFirstAttemptFail.resolve();
      const late = await awaitBounded(joined, "joined retry delivery");
      assert.equal(late.delivery.status, "delivery_unknown");
      await assistantManageProject(
        ctx.host.paseo, ctx.settings,
        { ...ctx.origin, workspaceId: ctx.workspaceId, action: "sync_events", sinceSeq: 0, reconcileDelivery: true },
        { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
      );
      assert.equal(appendCountForRetryEvt, 1);

      const hostMeta = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
      const mirrorMeta = await readMirrorMeta(hostMeta.rootDir);
      const indexMeta = ctx.index.get(ctx.workspaceId)!;

      for (const [label, meta] of [
        ["host", hostMeta],
        ["mirror", mirrorMeta],
        ["index", indexMeta],
      ] as const) {
        assert.deepEqual(meta.repos.map((r) => r.alias).sort(), ["svc-a", "svc-extra", "svc-retry"], `${label} 不得丢仓`);
        const evt = meta.assistantEvents?.events.find((e) => e.eventId === retryEventId);
        assert.equal(evt?.delivery.status, "timeline_appended", `${label} 迟到失败回执不得回滚已成功的 timeline_appended`);
        assert.equal(evt?.delivery.timelineSeq, savedSeq, `${label} 不得丢失 timelineSeq`);
        assert.equal(evt?.delivery.receiptUnknown, false, `${label} 不得回退 receiptUnknown=true`);
      }

      // 同时验证无穿插时 retryPendingMember 自身能持久化 timeline_appended 回执
      const repoRetry2 = createTempGitRepo(tmp, "svc-retry-2");
      const curMeta = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
      const withPending2: MultiRepoMeta = MultiRepoMetaSchema.parse({
        ...curMeta,
        pendingMembers: [
          {
            memberId: "pm-retry-2",
            projectId: "p-retry-2",
            alias: "svc-retry-2",
            repoRoot: repoRetry2,
            baseBranch: "main",
            branch: "feat/p-retry-2",
            state: "failed",
            attempts: 1,
            failure: { code: "UNKNOWN", message: "mock failed", at: new Date().toISOString() },
          },
        ],
      });
      wsRec.metadata = { ...wsRec.metadata, multiRepo: withPending2 };
      await fs.writeFile(path.join(curMeta.rootDir, ".multi-repo.json"), `${JSON.stringify(withPending2, null, 2)}\n`);
      ctx.index.set(ctx.workspaceId, withPending2);
      ctx.host.setOnTimelineAppend(undefined);

      await retryPendingMember(
        ctx.host.paseo,
        { workspaceId: ctx.workspaceId, memberId: "pm-retry-2" },
        { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
      );

      await waitUntil(() => {
        const m = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
        const evt = m.assistantEvents?.events.find(
          (e) => e.kind === "member_attached" && (e.payload as { alias?: string } | undefined)?.alias === "svc-retry-2",
        );
        return evt?.delivery.status === "timeline_appended";
      }, 5_000, "retryPendingMember direct receipt persisted");
      await new Promise((r) => setTimeout(r, 50));

      const hostMeta2 = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
      const mirrorMeta2 = await readMirrorMeta(hostMeta2.rootDir);
      const indexMeta2 = ctx.index.get(ctx.workspaceId)!;
      for (const [label, meta] of [
        ["host", hostMeta2],
        ["mirror", mirrorMeta2],
        ["index", indexMeta2],
      ] as const) {
        const evt2 = meta.assistantEvents?.events.find(
          (e) => e.kind === "member_attached" && (e.payload as { alias?: string } | undefined)?.alias === "svc-retry-2",
        );
        assert.equal(evt2?.delivery.status, "timeline_appended", `${label} 必须落盘 retryPendingMember 回执`);
      }
    } finally {
      releaseFirstAttemptFail.resolve();
      await Promise.allSettled(pendingAppends);
      await new Promise((r) => setTimeout(r, 50));
    }
  });
});

// ============================================================================
// S4: 旧入口拒冒充 assistantOrigin（零副作用）+ 真实 handle.address 核来源 + 旧链兼容
// ============================================================================
describe("S4: 普通规划与旧桥接禁冒充 assistantOrigin + 专用入口按真实 handle.address 核来源", () => {
  const spoofedOrigin = {
    sourceKind: "hermes-assistant" as const,
    hostId: "srv_real_b_host",
    assistantSessionId: "hermes-main-1",
    taskKey: "task:spoofed-legacy",
    ledMode: "assistant_led" as const,
  };

  it("S4-1: StartAiSessionPlanningInputSchema / startAiSessionPlanning / index.server RPC 拒绝 assistantOrigin 且零副作用", async () => {
    const tmp = await mkTmpDir("b-s4-rpc-");
    const wsBase = path.join(tmp, "ws");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: wsBase };
    const host = createSdkFaithfulHost();

    // 1. Schema 直接拒绝
    const parsed = StartAiSessionPlanningInputSchema.safeParse({
      requirementText: "冒充助理来源的普通规划",
      assistantOrigin: spoofedOrigin,
    });
    assert.equal(parsed.success, false, "StartAiSessionPlanningInputSchema 不得接受 assistantOrigin");

    // 2. startAiSessionPlanning 函数拒绝且零副作用
    await assert.rejects(
      () =>
        startAiSessionPlanning(host.paseo, settings, {
          requirementText: "冒充助理来源的普通规划",
          assistantOrigin: spoofedOrigin,
        }),
      /ASSISTANT_ORIGIN_FORBIDDEN|invalid|never|unrecognized/i,
    );
    assert.equal(host.workspaceCreateCount, 0, "被拒后不得创建任何工作区");
    assert.equal(host.createdAgents.length, 0, "被拒后不得创建任何会话");
    const wsBaseExists = await fs.access(wsBase).then(() => true, () => false);
    if (wsBaseExists) {
      const dirs = await fs.readdir(wsBase);
      assert.equal(dirs.length, 0, "被拒后不得在 workspaceBaseDir 残留目录");
    }

    // 3. 真实 index.server.ts 注册的 startAiSessionPlanningRpc 拒绝且零副作用
    const rpcHandlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>>();
    const mockServer = {
      handle(contract: { name?: string }, handler: (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>) {
        if (contract?.name) rpcHandlers.set(contract.name, handler);
      },
      addHook() {
        return () => {};
      },
      registerSettings() {
        return {
          async read() {
            return { status: "ready", values: settings };
          },
          subscribe() {
            return () => {};
          },
        };
      },
      notifications: undefined,
    } as unknown as PluginServerContext;

    const dispose = contribute(mockServer);
    try {
      const startHandler = rpcHandlers.get(startAiSessionPlanningRpc.name);
      assert.ok(startHandler, "index.server.ts 应注册 startAiSessionPlanningRpc");
      await assert.rejects(
        () =>
          startHandler(
            {
              requirementText: "经普通 RPC 冒充 assistantOrigin",
              assistantOrigin: spoofedOrigin,
            },
            { paseo: host.paseo },
          ),
        /ASSISTANT_ORIGIN_FORBIDDEN|invalid|never|unrecognized/i,
      );
      assert.equal(host.workspaceCreateCount, 0, "普通 RPC 拒收后不得建区");
      assert.equal(host.createdAgents.length, 0, "普通 RPC 拒收后不得建会话");
    } finally {
      dispose();
    }
  });

  it("S4-2: claim-bridge 旧非助理 plan 拒收 assistantOrigin 且零副作用，不带 assistantOrigin 保持兼容", async () => {
    const tmp = await mkTmpDir("b-s4-bridge-");
    const bridgeDir = path.join(tmp, "bridge");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: path.join(tmp, "ws") };
    const host = createSdkFaithfulHost();
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();
    let executeCount = 0;

    const bridge = startClaimBridge({
      bridgeDir,
      pollIntervalMs: 20,
      execute: async (input) => {
        executeCount += 1;
        return await startAiSessionPlanning(host.paseo, settings, input, { registry, index });
      },
    });
    const sendBridgePlan = async (
      requestId: string,
      inputPayload: Record<string, unknown>,
    ): Promise<ClaimBridgeResponse> => {
      const now = Date.now();
      const envelope = {
        version: CLAIM_BRIDGE_PROTOCOL_VERSION,
        requestId,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 60_000).toISOString(),
        callerPlugin: "melos-hub",
        input: inputPayload,
      };
      await fs.mkdir(bridge.requestsDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(bridge.requestsDir, `req-${requestId}.json`),
        JSON.stringify(envelope),
        { mode: 0o600 },
      );
      const resPath = path.join(bridge.responsesDir, `res-${requestId}.json`);
      await waitUntil(() => false, 1).catch(() => {});
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        try {
          const raw = await fs.readFile(resPath, "utf8");
          return JSON.parse(raw) as ClaimBridgeResponse;
        } catch {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      throw new Error(`claim-bridge response timeout: ${requestId}`);
    };
    try {
      // 负例：非助理调用方携带 assistantOrigin 必须直接拒绝且 execute 0 次
      const rejected = await sendBridgePlan("req_s4_spoof_01", {
        requirementText: "旧桥接冒充 assistantOrigin",
        assistantOrigin: spoofedOrigin,
      });
      assert.equal(rejected.ok, false, "旧桥接非助理路径必须拒绝 assistantOrigin");
      assert.equal(executeCount, 0, "拒绝时不得进入 execute");
      assert.equal(host.workspaceCreateCount, 0, "拒绝时不得建区");

      // 正例：旧非助理路径不带 assistantOrigin 保持 100% 兼容
      const ok = await sendBridgePlan("req_s4_legacy_01", {
        requirementText: "普通 Melos 吃单多仓规划（无 assistantOrigin）",
      });
      assert.equal(ok.ok, true, "旧非助理路径必须保持兼容");
      assert.equal(executeCount, 1);
      assert.equal(host.workspaceCreateCount, 1);
    } finally {
      bridge.stop();
    }
  });

  it("S4-3: 专用入口基于真实 SDK PaseoAgentHandle.address.serverId 核验，错 Host 拒绝且零副作用", async () => {
    const tmp = await mkTmpDir("b-s4-handle-");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: path.join(tmp, "ws") };
    const host = createSdkFaithfulHost({ serverId: "srv_real_host_99" });

    // 验证快照本身不含 address（严格符合 @getpaseo/client@0.18.1）
    const refHandle = host.paseo.agents!.ref!("hermes-main-1");
    const refreshed = await refHandle.refresh!();
    assert.equal(
      "address" in ((refreshed as unknown as { agent: Record<string, unknown> }).agent),
      false,
      "真实 SDK agent snapshot 不含 address，address 位于 handle",
    );

    // 错 Host 必须在 verifyAssistantOrigin 与 assistantPlanWorkspace 都被拒绝且零副作用
    await assert.rejects(
      () =>
        verifyAssistantOrigin(host.paseo, {
          sourceKind: "hermes-assistant",
          hostId: "srv_spoofed_host",
          assistantSessionId: "hermes-main-1",
          assistantWorkspaceId: "ws-hermes-1",
        }),
      /ASSISTANT_ORIGIN_HOST_MISMATCH/,
    );

    await assert.rejects(
      () =>
        assistantPlanWorkspace(
          host.paseo,
          settings,
          {
            requirementText: "错 Host 冒充请求",
            origin: {
              sourceKind: "hermes-assistant",
              hostId: "srv_spoofed_host",
              assistantSessionId: "hermes-main-1",
              assistantWorkspaceId: "ws-hermes-1",
              taskKey: "task:wrong-host-s4",
            },
          },
          { planningRegistry: new AiSessionPlanningRegistry(), routeRegistry: new AssistantRouteRegistry(), index: new MultiRepoIndex() },
        ),
      /ASSISTANT_ORIGIN_HOST_MISMATCH/,
    );
    assert.equal(host.workspaceCreateCount, 0, "错 Host 拒绝不得建区");
    assert.equal(host.createdAgents.length, 0, "错 Host 拒绝不得建会话");

    // 正确 Host 通过真实 handle.address 校验成功
    const okPlan = await assistantPlanWorkspace(
      host.paseo,
      settings,
      {
        requirementText: "正确 Host 专用入口规划",
        origin: {
          sourceKind: "hermes-assistant",
          hostId: "srv_real_host_99",
          assistantSessionId: "hermes-main-1",
          assistantWorkspaceId: "ws-hermes-1",
          taskKey: "task:right-host-s4",
        },
      },
      { planningRegistry: new AiSessionPlanningRegistry(), routeRegistry: new AssistantRouteRegistry(), index: new MultiRepoIndex() },
    );
    assert.equal(okPlan.status, "created");
    assert.equal(okPlan.assistantOrigin.hostId, "srv_real_host_99");
  });
});

// ============================================================================
// S5: Lead 与 Worker 并发确认/重试/派发/扩仓交错 -> 锁内占位、幂等与失败补偿
// ============================================================================
describe("S5: Lead 与 Worker 并发占位、幂等与扩仓交错补偿（统计实际创建数）", () => {
  it("S5-1: project_led 两个不同有效确认并发 + retryPlanningSession(dev_lead) 交错 -> 仅创建 1 次 Lead", async () => {
    const tmp = await mkTmpDir("b-s5-lead-race-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n" });
    const ctx = await setupReadyV2Workspace({
      tmp,
      ledMode: "project_led",
      taskKey: "task:b-s5-lead-race",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/s5-a" }],
    });

    pushUserAuthMessage(ctx.host, ctx.readyMeta, "msg-s5-auth-1", 2_000);
    pushUserAuthMessage(ctx.host, ctx.readyMeta, "msg-s5-auth-2", 4_000);

    const leadCreateEntered = createDeferred<void>();
    const releaseLeadCreate = createDeferred<void>();
    let leadCreateCalls = 0;

    ctx.host.setOnAgentCreate(async (opts, defaultImpl) => {
      const role = (opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole;
      if (role === "lead") {
        leadCreateCalls += 1;
        if (leadCreateCalls === 1) {
          leadCreateEntered.resolve();
          await awaitBounded(releaseLeadCreate.promise, "releaseLeadCreate(S5-1)");
        }
      }
      return await defaultImpl();
    });

    const p1 = assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "msg-s5-auth-1" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    let p2: Promise<Awaited<ReturnType<typeof assistantManageProject>>> | undefined;
    let pRetry: Promise<Awaited<ReturnType<typeof retryPlanningSession>>> | undefined;
    try {
      await awaitBounded(leadCreateEntered.promise, "leadCreateEntered(S5-1)");

      // Lead 创建在途时，同时发起第二个不同有效确认 + retryPlanningSession("dev_lead")
      p2 = assistantManageProject(
        ctx.host.paseo,
        ctx.settings,
        { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "msg-s5-auth-2" },
        { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
      );
      pRetry = retryPlanningSession(
        ctx.host.paseo,
        ctx.settings,
        { workspaceId: ctx.workspaceId, target: "dev_lead" },
        { registry: ctx.planningRegistry, index: ctx.index, assistantEventHub: ctx.hub },
      );

      await assert.rejects(() => pRetry!, /PROJECT_LEAD_CREATING|PROJECT_LEAD_ALREADY_ACTIVE/);

      releaseLeadCreate.resolve();
      const [r1, r2] = await Promise.all([p1, p2]);

      assert.equal(leadCreateCalls, 1, "并发双确认与 retry 交错下实际 Lead 创建次数必须严格为 1");
      assert.equal(
        ctx.host.createdAgents.filter((a) => a.role === "lead").length,
        1,
        "宿主实际创建的 lead 会话总数必须为 1",
      );
      assert.equal(r1.workspace.devLeadSession?.status, "active");
      assert.ok(r1.workspace.devLeadSession?.agentId);
      assert.equal(r2.workspace.devLeadSession?.agentId, r1.workspace.devLeadSession?.agentId);
    } finally {
      releaseLeadCreate.resolve();
      await Promise.allSettled([p1, ...(p2 ? [p2] : []), ...(pRetry ? [pRetry] : [])]);
    }
  });

  it("S5-2: project_led Lead 创建期间穿插扩仓 -> 补偿归档孤儿 Lead 且不卡在 creating", async () => {
    const tmp = await mkTmpDir("b-s5-lead-expand-");
    const repoA = createTempGitRepo(tmp, "svc-a");
    const repoB = createTempGitRepo(tmp, "svc-b");
    const ctx = await setupReadyV2Workspace({
      tmp,
      ledMode: "project_led",
      taskKey: "task:b-s5-lead-expand",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/le-a" }],
    });

    pushUserAuthMessage(ctx.host, ctx.readyMeta, "msg-le-1", 2_000);
    const leadCreateEntered = createDeferred<void>();
    const releaseLeadCreate = createDeferred<void>();
    let orphanLeadId = "";

    ctx.host.setOnAgentCreate(async (opts, defaultImpl) => {
      const role = (opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole;
      if (role === "lead") {
        leadCreateEntered.resolve();
        await awaitBounded(releaseLeadCreate.promise, "releaseLeadCreate(S5-2)");
        const created = await defaultImpl();
        orphanLeadId = created.id;
        return created;
      }
      return await defaultImpl();
    });

    const authPromise = assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "msg-le-1" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    try {
      await awaitBounded(leadCreateEntered.promise, "leadCreateEntered(S5-2)");

      // 穿插扩仓，使授权范围变化失效
      await attachRepo(
        ctx.host.paseo,
        {
          workspaceId: ctx.workspaceId,
          repo: { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/le-b" },
          reason: "Lead 启动中扩仓",
        },
        { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
      );

      releaseLeadCreate.resolve();
      await assert.rejects(() => authPromise, /USER_AUTHORIZATION_SCOPE_CHANGED|DEV_AUTHORIZATION_REQUIRED/);

      assert.ok(orphanLeadId, "应捕获在途创建的孤儿 Lead ID");
      assert.ok(ctx.host.archivedAgentIds.includes(orphanLeadId), "范围漂移后必须补偿归档孤儿 Lead");
      const latestMeta = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
      assert.notEqual(latestMeta.devLeadSession?.status, "active", "漂移后不得保留活跃孤儿 Lead");
      assert.notEqual(latestMeta.devLeadSession?.status, "creating", "漂移后不得卡死 creating 占位");
    } finally {
      releaseLeadCreate.resolve();
      await Promise.allSettled([authPromise]);
    }
  });

  it("S5-3: assistant_led 并发/重复 bind_executor 不双拉、不覆盖已有绑定，不同 agentId 冲突被拒", async () => {
    const tmp = await mkTmpDir("b-s5-worker-race-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A rules\n" });
    const ctx = await setupReadyV2Workspace({
      tmp,
      ledMode: "assistant_led",
      taskKey: "task:b-s5-worker-race",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/wr-a" }],
    });

    pushUserAuthMessage(ctx.host, ctx.readyMeta, "msg-wr-auth", 2_000);
    await assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "msg-wr-auth" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    const stds = await assistantGetRepoStandards(
      ctx.host.paseo,
      { ...ctx.origin, workspaceId: ctx.workspaceId },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index },
    );
    const digest = stds.repos[0]!.standards.digest;

    const workerCreateEntered = createDeferred<void>();
    const releaseWorkerCreate = createDeferred<void>();
    let workerCreateCalls = 0;

    ctx.host.setOnAgentCreate(async (opts, defaultImpl) => {
      const role = (opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole;
      if (role === "service-worker") {
        workerCreateCalls += 1;
        if (workerCreateCalls === 1) {
          workerCreateEntered.resolve();
          await awaitBounded(releaseWorkerCreate.promise, "releaseWorkerCreate(S5-3)");
        }
      }
      return await defaultImpl();
    });

    const p1 = assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "bind_executor",
        repoAlias: "svc-a",
        expectedStandardsDigest: digest,
        spawn: { provider: "antigravity/gemini-pro" },
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    let p2: Promise<Awaited<ReturnType<typeof assistantManageProject>>> | undefined;
    let b1!: Awaited<ReturnType<typeof assistantManageProject>>;
    let b2!: Awaited<ReturnType<typeof assistantManageProject>>;
    try {
      await awaitBounded(workerCreateEntered.promise, "workerCreateEntered(S5-3)");

      p2 = assistantManageProject(
        ctx.host.paseo,
        ctx.settings,
        {
          ...ctx.origin,
          workspaceId: ctx.workspaceId,
          action: "bind_executor",
          repoAlias: "svc-a",
          expectedStandardsDigest: digest,
          spawn: { provider: "antigravity/gemini-pro" },
        },
        { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
      );

      releaseWorkerCreate.resolve();
      [b1, b2] = await Promise.all([p1, p2]);
    } finally {
      releaseWorkerCreate.resolve();
      await Promise.allSettled([p1, ...(p2 ? [p2] : [])]);
    }
    assert.equal(workerCreateCalls, 1, "并发 bind_executor 实际 worker 创建次数必须严格为 1");
    assert.ok(b1.boundExecutor?.agentId);
    assert.equal(b2.boundExecutor?.agentId, b1.boundExecutor?.agentId, "并发重复请求应收敛到同一执行者");

    // 顺序重复派发：仍幂等返回已有绑定，不新建、不覆盖
    const b3 = await assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "bind_executor",
        repoAlias: "svc-a",
        expectedStandardsDigest: digest,
        spawn: { provider: "antigravity/gemini-pro" },
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    assert.equal(workerCreateCalls, 1, "重复派发不得新建第二执行者");
    assert.equal(b3.boundExecutor?.agentId, b1.boundExecutor?.agentId);

    // 尝试用另一个不同 executorAgentId 覆盖已有绑定 -> 必须拒绝
    const otherWorker = await ctx.host.paseo.agents!.create!({
      workspaceId: ctx.workspaceId,
      cwd: ctx.readyMeta.repos[0]!.worktreePath,
      config: { provider: "antigravity/gemini-pro" },
      metadata: { multiRepoRole: "service-worker" },
    });
    await assert.rejects(
      () =>
        assistantManageProject(
          ctx.host.paseo,
          ctx.settings,
          {
            ...ctx.origin,
            workspaceId: ctx.workspaceId,
            action: "bind_executor",
            repoAlias: "svc-a",
            expectedStandardsDigest: digest,
            executorAgentId: otherWorker.id,
          },
          { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
        ),
      /EXECUTOR_ALREADY_BOUND/,
    );
    const metaAfter = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
    assert.equal(
      metaAfter.projectState?.members.find((m) => m.alias === "svc-a")?.executor?.agentId,
      b1.boundExecutor?.agentId,
      "不得覆盖已有执行者绑定",
    );
  });

  it("S5-4: bind_executor 创建期间穿插扩仓/落盘失败 -> 补偿归档孤儿且不遗留绑定、释放占位可重试", async () => {
    const tmp = await mkTmpDir("b-s5-worker-comp-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n" });
    const repoB = createTempGitRepo(tmp, "svc-b", { "AGENTS.md": "# B\n" });
    const ctx = await setupReadyV2Workspace({
      tmp,
      ledMode: "assistant_led",
      taskKey: "task:b-s5-worker-comp",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/wc-a" }],
    });

    pushUserAuthMessage(ctx.host, ctx.readyMeta, "msg-wc-auth-1", 2_000);
    await assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "msg-wc-auth-1" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    const stds = await assistantGetRepoStandards(
      ctx.host.paseo,
      { ...ctx.origin, workspaceId: ctx.workspaceId },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index },
    );
    const digest = stds.repos[0]!.standards.digest;

    // 场景 A：创建期间穿插扩仓
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    let orphanWorkerId = "";
    ctx.host.setOnAgentCreate(async (opts, defaultImpl) => {
      if ((opts.metadata as Record<string, unknown> | undefined)?.multiRepoRole === "service-worker") {
        entered.resolve();
        await awaitBounded(release.promise, "release(S5-4)");
        const created = await defaultImpl();
        orphanWorkerId = created.id;
        return created;
      }
      return await defaultImpl();
    });

    const bindPromise = assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "bind_executor",
        repoAlias: "svc-a",
        expectedStandardsDigest: digest,
        spawn: { provider: "antigravity/gemini-pro" },
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    let afterExpand!: Awaited<ReturnType<typeof attachRepo>>;
    try {
      await awaitBounded(entered.promise, "entered(S5-4)");

      afterExpand = await attachRepo(
        ctx.host.paseo,
        {
          workspaceId: ctx.workspaceId,
          repo: { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/wc-b" },
          reason: "派工中途扩仓",
        },
        { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
      );
      release.resolve();

      await assert.rejects(() => bindPromise, /DEV_AUTHORIZATION_REQUIRED/);
    } finally {
      release.resolve();
      await Promise.allSettled([bindPromise]);
    }
    assert.ok(orphanWorkerId, "应捕获孤儿 worker ID");
    assert.ok(ctx.host.archivedAgentIds.includes(orphanWorkerId), "扩仓失效时必须补偿归档孤儿 worker");
    const afterCompMeta = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
    assert.equal(afterCompMeta.projectState?.members.find((m) => m.alias === "svc-a")?.executor, undefined);

    // 场景 B：重新授权后，模拟 commit 阶段 setMetadata 失败一次 -> 补偿归档 + 释放占位，再次重试成功
    ctx.host.setOnAgentCreate(undefined);
    pushUserAuthMessage(ctx.host, afterExpand.meta, "msg-wc-auth-2", 4_000);
    await assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "msg-wc-auth-2" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );

    let failOnce = true;
    ctx.host.setOnSetMetadata(async (_wsId, _patch, defaultImpl) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("simulated metadata persist failure");
      }
      await defaultImpl();
    });

    const workersBeforeFail = ctx.host.createdAgents.filter((a) => a.role === "service-worker").length;
    await assert.rejects(
      () =>
        assistantManageProject(
          ctx.host.paseo,
          ctx.settings,
          {
            ...ctx.origin,
            workspaceId: ctx.workspaceId,
            action: "bind_executor",
            repoAlias: "svc-a",
            expectedStandardsDigest: digest,
            spawn: { provider: "antigravity/gemini-pro" },
          },
          { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
        ),
      /simulated metadata persist failure/,
    );
    const failedWorker = ctx.host.createdAgents.filter((a) => a.role === "service-worker")[workersBeforeFail]!;
    assert.ok(failedWorker, "失败前创建了一个 worker");
    assert.ok(ctx.host.archivedAgentIds.includes(failedWorker.id), "落盘失败必须补偿归档新创建的 worker");

    // 释放占位后重试必须成功
    ctx.host.setOnSetMetadata(undefined);
    const retried = await assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "bind_executor",
        repoAlias: "svc-a",
        expectedStandardsDigest: digest,
        spawn: { provider: "antigravity/gemini-pro" },
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    assert.equal(retried.boundExecutor?.status, "bound");
    assert.notEqual(retried.boundExecutor?.agentId, failedWorker.id);
  });
});

// ============================================================================
// S6: project_led 普通根不得冒充唯一 Lead，派工必核最新授权/范围/唯一主控 + assistant_led 不加第三层
// ============================================================================
describe("S6: project_led 唯一主控与最新授权派工门禁 + assistant_led 不强加第三层", () => {
  function makeOpenReq(params: {
    agentId: string;
    workspaceId: string;
    cwd: string;
    metadata?: Record<string, unknown>;
    labels?: Record<string, string>;
  }): PluginSessionOpenRequest {
    return {
      agentId: params.agentId,
      workspaceId: params.workspaceId,
      cwd: params.cwd,
      provider: "antigravity/gemini-pro",
      tools: [],
      mcpServers: {},
      env: {},
      metadata: params.metadata ?? {},
      labels: params.labels ?? {},
      appendSystemPrompt: [],
    } as unknown as PluginSessionOpenRequest;
  }

  async function extractLeadToolsFromHandler(
    openHandler: ReturnType<typeof createAgentOpenBeforeHandler>,
    index: MultiRepoIndex,
    host: ReturnType<typeof createSdkFaithfulHost>,
    tmp: string,
  ) {
    const manualRoot = path.join(tmp, "manual-tool-harvest-root");
    await fs.mkdir(manualRoot, { recursive: true });
    const manualMeta: MultiRepoMeta = MultiRepoMetaSchema.parse({
      version: 1,
      kind: "multi-repo",
      slug: "manual-tool-harvest",
      rootDir: manualRoot,
      repos: [],
      reviewedHashes: {},
    });
    const manualWsId = "ws-manual-tool-harvest";
    index.set(manualWsId, manualMeta);
    try {
      const res = await openHandler(
        makeOpenReq({ agentId: "manual-lead-harvester", workspaceId: manualWsId, cwd: manualRoot }),
        host.paseo as never,
      );
      const spawnWorkerTool = res?.tools.find((t) => t.name === "multi_repo_spawn_service_agent");
      const openTerminalTool = res?.tools.find((t) => t.name === "multi_repo_open_terminal");
      assert.ok(spawnWorkerTool, "应能从普通多仓 Lead 提取真实 multi_repo_spawn_service_agent 工具实例");
      assert.ok(openTerminalTool, "应能从普通多仓 Lead 提取真实 multi_repo_open_terminal 工具实例");
      return { spawnWorkerTool, openTerminalTool };
    } finally {
      index.delete(manualWsId);
    }
  }

  it("S6-1: project_led 未授权及授权后，普通根会话均不得冒充独立 Lead 或调用派工/终端工具；仅唯一 Lead 可派工", async () => {
    const tmp = await mkTmpDir("b-s6-project-led-");
    // R04 收紧：project_led 旧派工工具复用逐仓真实规范校验，正向派工用例仓提供真实 AGENTS.md
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# svc-a rules\n" });
    const repoB = createTempGitRepo(tmp, "svc-b", { "AGENTS.md": "# svc-b rules\n" });
    const ctx = await setupReadyV2Workspace({
      tmp,
      ledMode: "project_led",
      taskKey: "task:b-s6-project-led",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/s6-a" }],
    });

    const openHandler = createAgentOpenBeforeHandler(ctx.index);
    const tools = await extractLeadToolsFromHandler(openHandler, ctx.index, ctx.host, tmp);
    const rootDir = ctx.readyMeta.rootDir;

    // 1. 未授权前：普通根会话打开不得获得 Lead 工具，直调 spawnWorker / openTerminal 必须被拒
    const preOpen = await openHandler(
      makeOpenReq({ agentId: "root-imposter-1", workspaceId: ctx.workspaceId, cwd: rootDir }),
      ctx.host.paseo as never,
    );
    assert.equal(
      Boolean(preOpen?.tools.some((t) => t.name === "multi_repo_spawn_service_agent")),
      false,
      "project_led 未授权前普通根不得获得派工工具",
    );
    assert.notEqual(preOpen?.env.PASEO_MULTI_REPO_ROLE, "lead", "project_led 未授权前普通根不得标记为 lead");

    const preSpawn = await tools.spawnWorkerTool.execute(
      { repoAlias: "svc-a", title: "越权派工", prompt: "do work" },
      {
        agent: {
          id: "root-imposter-1",
          parentAgentId: null,
          workspaceId: ctx.workspaceId,
          cwd: rootDir,
          provider: "antigravity/gemini-pro",
          title: "Normal Root",
          background: false,
          metadata: {},
        },
        paseo: ctx.host.paseo as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(preSpawn.isError, true, "未授权前普通根直调派工必须拒绝");
    assert.equal(ctx.host.createdAgents.filter((a) => a.role === "service-worker").length, 0);

    const preTerm = await tools.openTerminalTool.execute(
      { repoAlias: "svc-a" },
      {
        agent: {
          id: "root-imposter-1",
          parentAgentId: null,
          workspaceId: ctx.workspaceId,
          cwd: rootDir,
          provider: "antigravity/gemini-pro",
          title: "Normal Root",
          background: false,
          metadata: {},
        },
        paseo: ctx.host.paseo as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(preTerm.isError, true, "未授权前普通根直调开终端必须拒绝");
    assert.equal(ctx.host.createdTerminals.length, 0);

    // 2. 真实用户授权并激活唯一独立项目主控 Lead
    pushUserAuthMessage(ctx.host, ctx.readyMeta, "msg-s6-auth-1", 2_000);
    const authRes = await assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "msg-s6-auth-1" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    const uniqueLeadId = authRes.workspace.devLeadSession!.agentId!;
    assert.ok(uniqueLeadId);

    // 2a. 唯一 Lead 打开 -> 获得 Lead 工具，且派工成功
    const leadOpen = await openHandler(
      makeOpenReq({
        agentId: uniqueLeadId,
        workspaceId: ctx.workspaceId,
        cwd: rootDir,
        metadata: { multiRepoRole: "lead" },
      }),
      ctx.host.paseo as never,
    );
    assert.equal(leadOpen?.env.PASEO_MULTI_REPO_ROLE, "lead");
    assert.equal(leadOpen?.tools.some((t) => t.name === "multi_repo_spawn_service_agent"), true);

    const leadSpawnOk = await tools.spawnWorkerTool.execute(
      { repoAlias: "svc-a", title: "合法派工", prompt: "implement feature" },
      {
        agent: {
          id: uniqueLeadId,
          parentAgentId: null,
          workspaceId: ctx.workspaceId,
          cwd: rootDir,
          provider: "antigravity/gemini-pro",
          title: "Unique Lead",
          background: false,
          metadata: { multiRepoRole: "lead" },
        },
        paseo: ctx.host.paseo as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(leadSpawnOk.isError, undefined, "唯一已授权 Lead 派工应成功");
    assert.equal(ctx.host.createdAgents.filter((a) => a.role === "service-worker").length, 1);
    const metaAfterLeadSpawn = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
    assert.equal(
      metaAfterLeadSpawn.projectState?.members.find((m) => m.alias === "svc-a")?.executor?.agentId,
      (leadSpawnOk.structuredContent as { agentId?: string }).agentId,
      "R04 收紧断言：唯一 Lead 派工后必须落盘唯一执行者绑定供回合认领",
    );

    // 2b. 即使已授权，另一普通根会话（甚至伪造 metadata.multiRepoRole="lead"）也绝不能冒充唯一 Lead！
    const imposterOpen = await openHandler(
      makeOpenReq({
        agentId: "root-imposter-2",
        workspaceId: ctx.workspaceId,
        cwd: rootDir,
        metadata: { multiRepoRole: "lead" },
      }),
      ctx.host.paseo as never,
    );
    assert.equal(
      Boolean(imposterOpen?.tools.some((t) => t.name === "multi_repo_spawn_service_agent")),
      false,
      "普通根伪造 multiRepoRole=lead 仍不得冒充唯一独立 Lead",
    );
    assert.notEqual(imposterOpen?.env.PASEO_MULTI_REPO_ROLE, "lead");

    const imposterSpawn = await tools.spawnWorkerTool.execute(
      { repoAlias: "svc-a", title: "冒充派工", prompt: "hijack" },
      {
        agent: {
          id: "root-imposter-2",
          parentAgentId: null,
          workspaceId: ctx.workspaceId,
          cwd: rootDir,
          provider: "antigravity/gemini-pro",
          title: "Imposter Root",
          background: false,
          metadata: { multiRepoRole: "lead" },
        },
        paseo: ctx.host.paseo as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(imposterSpawn.isError, true, "冒充唯一 Lead 派工必须拒绝");
    assert.match(imposterSpawn.text ?? "", /PROJECT_LED_UNIQUE_LEAD_REQUIRED/);
    assert.equal(ctx.host.createdAgents.filter((a) => a.role === "service-worker").length, 1);

    // 3. 扩仓导致授权失效后，连原唯一 Lead 也必须被拒绝派工（必须重新授权）
    await attachRepo(
      ctx.host.paseo,
      {
        workspaceId: ctx.workspaceId,
        repo: { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/s6-b" },
        reason: "扩仓使原授权失效",
      },
      { baseDir: ctx.settings.workspaceBaseDir, index: ctx.index },
    );

    const postExpandSpawn = await tools.spawnWorkerTool.execute(
      { repoAlias: "svc-a", title: "扩仓后未再授权派工", prompt: "should fail" },
      {
        agent: {
          id: uniqueLeadId,
          parentAgentId: null,
          workspaceId: ctx.workspaceId,
          cwd: rootDir,
          provider: "antigravity/gemini-pro",
          title: "Unique Lead",
          background: false,
          metadata: { multiRepoRole: "lead" },
        },
        paseo: ctx.host.paseo as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(postExpandSpawn.isError, true, "扩仓授权失效后唯一 Lead 必须被拒绝派工");
    assert.match(postExpandSpawn.text ?? "", /DEV_AUTHORIZATION_REQUIRED/);
    assert.equal(ctx.host.createdAgents.filter((a) => a.role === "service-worker").length, 1);

    // 4. 权限在宿主侧失效而 MultiRepoIndex 仍存旧缓存时，派工必须读最新元数据拒绝
    const postExpandMeta = MultiRepoMetaSchema.parse(ctx.host.workspaces.get(ctx.workspaceId)!.metadata.multiRepo);
    pushUserAuthMessage(ctx.host, postExpandMeta, "msg-s6-auth-2", 6_000);
    await assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "msg-s6-auth-2" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    // 宿主侧直接吊销授权，但故意不更新 ctx.index（模拟旧缓存）
    const wsRec = ctx.host.workspaces.get(ctx.workspaceId)!;
    const authMeta = MultiRepoMetaSchema.parse(wsRec.metadata.multiRepo);
    wsRec.metadata = {
      ...wsRec.metadata,
      multiRepo: {
        ...authMeta,
        projectState: {
          ...authMeta.projectState!,
          owner: {
            ...authMeta.projectState!.owner,
            devAuthorization: {
              ...authMeta.projectState!.owner.devAuthorization,
              status: "pending",
              invalidatedReason: "revoked_by_host",
            },
          },
        },
      },
    };
    const revokedSpawn = await tools.spawnWorkerTool.execute(
      { repoAlias: "svc-a", title: "授权吊销后派工", prompt: "must fail" },
      {
        agent: {
          id: uniqueLeadId,
          parentAgentId: null,
          workspaceId: ctx.workspaceId,
          cwd: rootDir,
          provider: "antigravity/gemini-pro",
          title: "Unique Lead",
          background: false,
          metadata: { multiRepoRole: "lead" },
        },
        paseo: ctx.host.paseo as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(revokedSpawn.isError, true, "宿主侧授权失效即使索引陈旧也必须拒绝派工");
    assert.match(revokedSpawn.text ?? "", /DEV_AUTHORIZATION_REQUIRED/);
    assert.equal(ctx.host.createdAgents.filter((a) => a.role === "service-worker").length, 1);
  });

  it("S6-2: assistant_led 原 Hermes 默认轻主控不强加第三层，工作区根会话不得获 Lead 权或直调派工", async () => {
    const tmp = await mkTmpDir("b-s6-assistant-led-");
    const repoA = createTempGitRepo(tmp, "svc-a", { "AGENTS.md": "# A\n" });
    const ctx = await setupReadyV2Workspace({
      tmp,
      ledMode: "assistant_led",
      taskKey: "task:b-s6-assistant-led",
      repos: [{ alias: "svc-a", projectId: "p-a", repoRoot: repoA, branch: "feat/al-a" }],
    });

    pushUserAuthMessage(ctx.host, ctx.readyMeta, "msg-al-auth", 2_000);
    await assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      { ...ctx.origin, workspaceId: ctx.workspaceId, action: "authorize_dev", userMessageId: "msg-al-auth" },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );

    const openHandler = createAgentOpenBeforeHandler(ctx.index);
    const tools = await extractLeadToolsFromHandler(openHandler, ctx.index, ctx.host, tmp);
    const rootOpen = await openHandler(
      makeOpenReq({
        agentId: "root-in-assistant-led",
        workspaceId: ctx.workspaceId,
        cwd: ctx.readyMeta.rootDir,
        metadata: { multiRepoRole: "lead" },
      }),
      ctx.host.paseo as never,
    );
    assert.equal(Boolean(rootOpen?.tools.some((t) => t.name === "multi_repo_spawn_service_agent")), false);
    assert.notEqual(rootOpen?.env.PASEO_MULTI_REPO_ROLE, "lead");

    const spawnBlocked = await tools.spawnWorkerTool.execute(
      { repoAlias: "svc-a", title: "assistant_led 内越权派工", prompt: "no third layer" },
      {
        agent: {
          id: "root-in-assistant-led",
          parentAgentId: null,
          workspaceId: ctx.workspaceId,
          cwd: ctx.readyMeta.rootDir,
          provider: "antigravity/gemini-pro",
          title: "Root",
          background: false,
          metadata: { multiRepoRole: "lead" },
        },
        paseo: ctx.host.paseo as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(spawnBlocked.isError, true, "assistant_led 下工作区内会话直调派工必须拒绝");
    assert.match(spawnBlocked.text ?? "", /ASSISTANT_LED_NO_SECOND_LEAD/);
    assert.equal(ctx.host.createdAgents.filter((a) => a.role === "lead").length, 0, "assistant_led 全程不创建第三层 Lead");

    // 而原 Hermes 默认轻主控经 bind_executor 仍可正常派发唯一执行者
    const stds = await assistantGetRepoStandards(
      ctx.host.paseo,
      { ...ctx.origin, workspaceId: ctx.workspaceId },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index },
    );
    const bound = await assistantManageProject(
      ctx.host.paseo,
      ctx.settings,
      {
        ...ctx.origin,
        workspaceId: ctx.workspaceId,
        action: "bind_executor",
        repoAlias: "svc-a",
        expectedStandardsDigest: stds.repos[0]!.standards.digest,
        spawn: { provider: "antigravity/gemini-pro" },
      },
      { planningRegistry: ctx.planningRegistry, routeRegistry: ctx.routeRegistry, index: ctx.index, assistantEventHub: ctx.hub },
    );
    assert.equal(bound.boundExecutor?.status, "bound");
    assert.equal(ctx.host.createdAgents.filter((a) => a.role === "lead").length, 0, "bind_executor 后依然 0 第三层 Lead");
  });
});
