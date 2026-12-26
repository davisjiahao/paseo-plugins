import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import {
  AiSessionPlanningRegistry,
  type AiSessionPlanningPaseoApi,
  submitPlanningProposal,
  unlockPlanningSession,
} from "../server/ai-session-planning";
import {
  AssistantRouteRegistry,
  assistantPlanWorkspace,
  assistantQueryWorkspace,
} from "../server/assistant-route";
import {
  CLAIM_BRIDGE_PROTOCOL_VERSION,
  type ClaimBridgeHandle,
  startClaimBridge,
} from "../server/claim-bridge";
import { MultiRepoIndex } from "../server/multi-repo-index";
import { MULTI_REPO_META_FILENAME } from "../server/workspace-meta-persistence";
import {
  assistantPlanWorkspaceRpc,
  assistantQueryWorkspaceRpc,
  assistantWatchEventsSubscription,
  listMultiRepoWorkspacesRpc,
} from "../shared/rpc";
import {
  AssistantPlanWorkspaceInputSchema,
  AssistantQueryWorkspaceInputSchema,
  DEFAULT_MULTI_REPO_SETTINGS,
  type MultiRepoSettings,
} from "../shared/schema";

const execFileAsync = promisify(execFile);
const ROUTE_SCRIPT_PATH = path.resolve(import.meta.dirname, "../scripts/assistant-multi-repo-route.mjs");

type WsRawData = string | Buffer | ArrayBuffer | Buffer[];

interface LocalWsClient {
  readonly OPEN: number;
  readonly readyState: number;
  send(data: string): void;
  terminate(): void;
  on(event: "message", listener: (raw: WsRawData) => void): void;
}

interface LocalWsServer {
  readonly clients: Iterable<LocalWsClient>;
  once(event: "listening", listener: () => void): void;
  on(event: "connection", listener: (ws: LocalWsClient) => void): void;
  address(): { port: number } | string | null;
  close(cb?: () => void): void;
}

interface LocalWsServerConstructor {
  new (options: { host: string; port: number }): LocalWsServer;
}

const requireWs = createRequire(import.meta.url);
const { WebSocketServer } = requireWs("ws") as { WebSocketServer: LocalWsServerConstructor };

const tempDirs: string[] = [];
const activeBridges: ClaimBridgeHandle[] = [];
const activeWsServers: LocalWsServer[] = [];

async function mkTmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackBridge<T extends ClaimBridgeHandle>(bridge: T): T {
  activeBridges.push(bridge);
  return bridge;
}

function createTempGitRepo(parentDir: string, name: string, branch = "main"): string {
  const repoDir = path.join(parentDir, name);
  execFileSync("mkdir", ["-p", repoDir]);
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-b", branch]);
  git(["config", "user.name", "Test Bot"]);
  git(["config", "user.email", "test@local.invalid"]);
  execFileSync("sh", ["-c", `printf '# ${name}\\n' > README.md`], { cwd: repoDir });
  git(["add", "README.md"]);
  git(["commit", "-m", `init ${name}`]);
  return repoDir;
}

interface FakeWorkspaceRecord {
  id: string;
  title: string;
  directory: string;
  metadata: Record<string, unknown>;
  archived: boolean;
  status: "ready" | "archived";
}

interface FakeAgentRecord {
  id: string;
  workspaceId: string;
  title?: string;
  metadata?: Record<string, unknown>;
  labels?: Record<string, string>;
  prompts: string[];
}

function buildIsolatedCliEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...process.env };
  delete clean.PASEO_HOME;
  delete clean.PASEO_HOST_ID;
  delete clean.PASEO_AGENT_ID;
  delete clean.HERMES_PASEO_AGENT_ID;
  delete clean.PASEO_WORKSPACE_ID;
  delete clean.PASEO_PASSWORD;
  delete clean.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete clean[k];
    else clean[k] = v;
  }
  return clean;
}

function createMockPlanningHost(options: {
  projects?: Array<{ projectId: string; projectDisplayName: string; projectRootPath: string; projectKind: "git" }>;
  pageSize?: number;
  createDelayMs?: number;
  assistantAgents?: Record<string, { workspaceId: string; hostId?: string; provider?: string }>;
} = {}) {
  const workspaces = new Map<string, FakeWorkspaceRecord>();
  const agents = new Map<string, FakeAgentRecord>();
  const assistantAgents = new Map<string, { workspaceId: string; hostId?: string; provider?: string }>(
    Object.entries(options.assistantAgents ?? {}),
  );
  let wsSeq = 0;
  let agentSeq = 0;
  let createCalls = 0;

  const makeWorkspaceHandle = (rec: FakeWorkspaceRecord) => ({
    id: rec.id,
    title: rec.title,
    directory: rec.directory,
    metadata: rec.metadata,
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
      rec.metadata = { ...rec.metadata, ...patch };
    },
    async archive() {
      rec.archived = true;
      rec.status = "archived";
    },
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
            ],
          },
        };
      },
    },
    workspaces: {
      async create(opts: { title?: string; source?: { path?: string }; metadata?: Record<string, unknown> }) {
        createCalls += 1;
        if (options.createDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.createDelayMs));
        }
        const id = `ws-ast-${++wsSeq}`;
        const rec: FakeWorkspaceRecord = {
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
      async list(opts?: { page?: { cursor?: string; limit?: number } }) {
        const all = Array.from(workspaces.values()).map(makeWorkspaceHandle);
        const pageSize = options.pageSize ?? 50;
        const offset = opts?.page?.cursor ? Number.parseInt(opts.page.cursor, 10) : 0;
        const slice = all.slice(offset, offset + pageSize);
        const nextOffset = offset + slice.length;
        return {
          entries: slice,
          pageInfo: {
            hasMore: nextOffset < all.length,
            nextCursor: nextOffset < all.length ? String(nextOffset) : null,
          },
        };
      },
      ref(id: string) {
        return {
          async refresh() {
            const existing = workspaces.get(id);
            if (!existing) throw new Error(`workspace not found: ${id}`);
            return makeWorkspaceHandle(existing);
          },
          async setMetadata(patch: Record<string, unknown>) {
            const existing = workspaces.get(id);
            if (!existing) throw new Error(`workspace not found: ${id}`);
            existing.metadata = { ...existing.metadata, ...patch };
          },
          async archive() {
            const existing = workspaces.get(id);
            if (existing) {
              existing.archived = true;
              existing.status = "archived";
            }
          },
        };
      },
    },
    providers: {
      async listAvailable() {
        return { providers: [{ provider: "antigravity", available: true }] };
      },
      async listModels() {
        return { models: [{ id: "gemini-pro", isDefault: true, isSelectable: true }] };
      },
    },
    agents: {
      async create(opts: {
        workspaceId?: string;
        title?: string;
        metadata?: Record<string, unknown>;
        labels?: Record<string, string>;
      }) {
        const id = `agent-plan-${++agentSeq}`;
        const rec: FakeAgentRecord = {
          id,
          workspaceId: opts.workspaceId ?? "",
          title: opts.title,
          metadata: opts.metadata ? structuredClone(opts.metadata) : undefined,
          labels: opts.labels ? { ...opts.labels } : undefined,
          prompts: [],
        };
        agents.set(id, rec);
        return {
          id,
          async send(message: string) {
            rec.prompts.push(message);
          },
          async archive() {},
        };
      },
      async list() {
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref(id: string) {
        return {
          async refresh() {
            const existing = agents.get(id);
            if (existing) {
              return {
                agent: {
                  id: existing.id,
                  workspaceId: existing.workspaceId,
                  provider: "antigravity",
                  status: "idle",
                  metadata: existing.metadata ?? {},
                  labels: existing.labels ?? {},
                },
              };
            }
            // V2 来源核验夹具：按注册的真实助理归属返回实际工作区（绝不省字段绕过校验）
            const registeredAssistant = assistantAgents.get(id);
            const resolvedAssistantWsId = registeredAssistant?.workspaceId ?? `ws-assistant-chat-${id}`;
            return {
              agent: {
                id,
                workspaceId: resolvedAssistantWsId,
                ...(registeredAssistant?.hostId ? { address: { serverId: registeredAssistant.hostId } } : {}),
                provider: registeredAssistant?.provider ?? "hermes-acp",
                status: "idle",
                metadata: {},
                labels: {},
              },
            };
          },
          async send(message: string) {
            agents.get(id)?.prompts.push(message);
          },
          async archive() {},
          timeline: {
            async append() {
              return { seq: 1, epoch: "e1" };
            },
            async refetch() {
              return { entries: [] };
            },
          },
        };
      },
    },
  };

  return {
    paseo: api as unknown as AiSessionPlanningPaseoApi,
    workspaces,
    agents,
    getCreateCalls: () => createCalls,
  };
}

afterEach(async () => {
  while (activeWsServers.length > 0) {
    const wss = activeWsServers.pop()!;
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
  while (activeBridges.length > 0) {
    activeBridges.pop()?.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("个人助理多仓路由：垂直切片（契约 / 选仓规划 / 幂等防重 / 来源隔离 / CLI 入口）", () => {
  it("① 契约校验拒绝伪造旧 Bot 身份、非法 taskKey 与无过滤全量查询", () => {
    const forgedBot = AssistantPlanWorkspaceInputSchema.safeParse({
      requirementText: "跨仓联动校验",
      origin: {
        sourceKind: "paseo-bots",
        hostId: "host-local",
        assistantSessionId: "agent-hermes-1",
        taskKey: "task-001",
      },
    });
    assert.equal(forgedBot.success, false, "严禁冒用旧 Bot 身份作为 sourceKind");

    const badTaskKey = AssistantPlanWorkspaceInputSchema.safeParse({
      requirementText: "跨仓联动校验",
      origin: {
        sourceKind: "hermes-assistant",
        hostId: "host-local",
        assistantSessionId: "agent-hermes-1",
        taskKey: "a/b/../c",
      },
    });
    assert.equal(badTaskKey.success, false, "taskKey 必须拒绝路径字符");

    const scanAll = AssistantQueryWorkspaceInputSchema.safeParse({
      sourceKind: "hermes-assistant",
      hostId: "host-local",
      assistantSessionId: "agent-hermes-1",
    });
    assert.equal(scanAll.success, false, "查询必须显式提供 taskKey 或 workspaceId，禁止无条件扫描全部工作区");
  });

  it("② 创建空多仓 + 真实本地 Git 样例选仓候选 + 确认门槛（未确认不落 Git）+ 不回显需求明文", async () => {
    const tmp = await mkTmpDir("ast-route-e2e-");
    const repoOrder = createTempGitRepo(tmp, "order-svc", "main");
    const repoBilling = createTempGitRepo(tmp, "billing-api", "main");
    const workspaceBaseDir = path.join(tmp, "multi-workspaces");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir };
    const host = createMockPlanningHost({
      projects: [
        { projectId: "proj-order", projectDisplayName: "order-svc", projectRootPath: repoOrder, projectKind: "git" },
        { projectId: "proj-billing", projectDisplayName: "billing-api", projectRootPath: repoBilling, projectKind: "git" },
      ],
      assistantAgents: {
        "hermes-primary-01": { workspaceId: "ws-chat-01", hostId: "host-dev-1" },
      },
    });
    const planningRegistry = new AiSessionPlanningRegistry();
    const routeRegistry = new AssistantRouteRegistry();
    const index = new MultiRepoIndex();

    // 负例：assistantWorkspaceId 与来源会话真实所属工作区不匹配时必须 fail-closed 拒收
    await assert.rejects(
      () =>
        assistantPlanWorkspace(
          host.paseo,
          settings,
          {
            requirementText: "错误工作区绑定负例",
            origin: {
              sourceKind: "hermes-assistant",
              hostId: "host-dev-1",
              assistantSessionId: "hermes-primary-01",
              assistantWorkspaceId: "ws-chat-mismatch",
              taskKey: "task:mismatch-neg-01",
            },
          },
          { planningRegistry, routeRegistry, index, createdVia: "daemon-rpc" },
        ),
      /ASSISTANT_ORIGIN_WORKSPACE_MISMATCH/,
    );

    const secretMarker = "SYNTH_REQ_BODY_DO_NOT_ECHO_9911";
    const created = await assistantPlanWorkspace(
      host.paseo,
      settings,
      {
        requirementText: `需求：订单超时自动退款需要联动 ${secretMarker} order-svc 与 billing-api`,
        title: "订单超时自动退款",
        origin: {
          sourceKind: "hermes-assistant",
          hostId: "host-dev-1",
          assistantSessionId: "hermes-primary-01",
          assistantWorkspaceId: "ws-chat-01",
          taskKey: "task:refund-2026-01",
        },
      },
      { planningRegistry, routeRegistry, index, createdVia: "daemon-rpc" },
    );

    assert.equal(created.status, "created");
    assert.equal(created.planningPhase, "planning");
    assert.equal(created.requiresUserConfirmation, true);
    assert.equal(created.repoCount, 0, "未确认建仓前 repos 必须为空");
    assert.equal(created.assistantOrigin.sourceKind, "hermes-assistant");
    assert.equal(created.assistantOrigin.createdVia, "daemon-rpc");
    assert.equal(created.navigation.hostId, "host-dev-1");
    assert.equal(created.navigation.workspaceId, created.workspaceId);
    assert.equal(created.navigation.panel, "planning");
    assert.equal(
      JSON.stringify(created).includes(secretMarker),
      false,
      "响应体严禁回显原始需求明文",
    );

    // 核验前端关联字段写入 workspace.metadata 且规划会话不污染默认助理主会话
    const wsRec = host.workspaces.get(created.workspaceId)!;
    assert.equal(wsRec.metadata["paseo.taskTrack"], "rd");
    assert.equal(wsRec.metadata["paseo.assistantRoute.sourceKind"], "hermes-assistant");
    assert.equal(wsRec.metadata["paseo.assistantRoute.hostId"], "host-dev-1");
    assert.equal(wsRec.metadata["paseo.assistantRoute.sessionId"], "hermes-primary-01");
    assert.equal(wsRec.metadata["paseo.assistantRoute.workspaceId"], "ws-chat-01");
    assert.equal(wsRec.metadata["paseo.assistantRoute.taskKey"], "task:refund-2026-01");

    // 等待异步规划会话创建落盘
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(host.agents.size, 1);
    const planAgent = Array.from(host.agents.values())[0]!;
    assert.equal(planAgent.metadata?.["paseo.assistantOwner"], undefined, "不得污染个人助理主会话归属");
    assert.equal(planAgent.metadata?.["paseo.assistantRole"], undefined, "不得污染个人助理角色");
    assert.equal(planAgent.metadata?.["paseo.assistantRoute.taskKey"], "task:refund-2026-01");
    assert.match(planAgent.prompts[0] ?? "", /order-svc/, "规划会话初始提示词应包含真实项目清单");
    assert.match(planAgent.prompts[0] ?? "", /billing-api/);

    // 模拟只读规划会话提交候选提案 -> 走真实 hydrateWorkspacePlan 探测本地 Git 仓
    await submitPlanningProposal(
      host.paseo,
      settings,
      created.workspaceId,
      {
        summary: "识别到 order-svc 与 billing-api 两个写仓，待用户确认后创建 worktree",
        planSource: "local_index",
        fallbackReason: "离线单测无外部服务地图，使用已注册本地项目清单",
        repos: [
          {
            alias: "order-svc",
            serviceName: "order-svc",
            projectId: "proj-order",
            repoRoot: repoOrder,
            branchMode: "branch-off",
            baseBranch: "main",
            branch: "feat/auto-refund",
            role: "write",
            reason: "负责订单超时状态机与退款事件发送",
          },
          {
            alias: "billing-api",
            serviceName: "billing-api",
            projectId: "proj-billing",
            repoRoot: repoBilling,
            branchMode: "branch-off",
            baseBranch: "main",
            branch: "feat/auto-refund",
            role: "write",
            reason: "负责退款幂等记账接口",
          },
        ],
      },
      { registry: planningRegistry, index },
    );

    // 核实未确认前两个本地 Git 仓均未创建任何新分支或 worktree
    const orderBranches = execFileSync("git", ["branch", "--list"], { cwd: repoOrder, encoding: "utf8" });
    assert.equal(orderBranches.includes("feat/auto-refund"), false, "未确认前绝不落 Git 分支");
    const worktreeDirEntries = await fs.readdir(wsRec.directory);
    assert.equal(worktreeDirEntries.includes("order-svc"), false, "未确认前绝不创建子仓 worktree 目录");

    // 通过受限查询接口回读候选清单、依据与待确认态
    const queried = await assistantQueryWorkspace(
      host.paseo,
      {
        sourceKind: "hermes-assistant",
        hostId: "host-dev-1",
        assistantSessionId: "hermes-primary-01",
        taskKey: "task:refund-2026-01",
      },
      { planningRegistry, index },
    );
    assert.equal(queried.found, true);
    assert.ok(queried.workspace);
    assert.equal(queried.workspace.planningPhase, "proposal_ready");
    assert.equal(queried.workspace.requiresUserConfirmation, true);
    assert.equal(queried.workspace.repoCount, 0);
    assert.equal(queried.workspace.pendingPlan?.repos.length, 2);
    assert.equal(queried.workspace.pendingPlan?.repos[0]?.sourceKind, "registered");
    assert.equal(queried.workspace.pendingPlan?.repos[0]?.reason, "负责订单超时状态机与退款事件发送");
    assert.equal(
      JSON.stringify(queried).includes(secretMarker),
      false,
      "查询回包严禁回显原始需求明文",
    );

    planningRegistry.disposeAll();
  });

  it("③ 幂等复用、并发单飞、防凭标题误合并、分页末页查找与不同来源严格隔离", async () => {
    const tmp = await mkTmpDir("ast-route-dedup-");
    const settings: MultiRepoSettings = {
      ...DEFAULT_MULTI_REPO_SETTINGS,
      workspaceBaseDir: path.join(tmp, "multi-workspaces"),
    };
    const host = createMockPlanningHost({ pageSize: 1, createDelayMs: 40 });
    const planningRegistry = new AiSessionPlanningRegistry();
    const routeRegistry = new AssistantRouteRegistry();
    const index = new MultiRepoIndex();

    // 预置一个无 assistantOrigin 的历史多仓工作区（验证绝不被误复用或扫出）
    await host.paseo.workspaces.create({
      title: "跨仓重构订单流程",
      source: { kind: "directory", path: path.join(tmp, "legacy-ws") },
      metadata: {
        multiRepo: {
          version: 1,
          kind: "multi-repo",
          slug: "legacy-ws",
          rootDir: path.join(tmp, "legacy-ws"),
          repos: [],
          reviewedHashes: {},
          serviceAuditLog: [],
          planningOrigin: "ai-session",
          planningPhase: "planning",
        },
      },
    });
    const baselineCreates = host.getCreateCalls();

    const originA = {
      sourceKind: "hermes-assistant" as const,
      hostId: "host-a",
      assistantSessionId: "hermes-s1",
      taskKey: "task:same-title-1",
    };

    // 1. 并发双发同 taskKey -> 仅建 1 次，第二个命中 in_flight_dedup
    const [r1, r2] = await Promise.all([
      assistantPlanWorkspace(
        host.paseo,
        settings,
        { requirementText: "需求 A", title: "跨仓重构订单流程", origin: originA },
        { planningRegistry, routeRegistry, index, createdVia: "daemon-rpc" },
      ),
      assistantPlanWorkspace(
        host.paseo,
        settings,
        { requirementText: "需求 A 重试", title: "跨仓重构订单流程", origin: originA },
        { planningRegistry, routeRegistry, index, createdVia: "daemon-rpc" },
      ),
    ]);
    assert.equal(host.getCreateCalls() - baselineCreates, 1, "并发同 taskKey 必须只建 1 个工作区");
    assert.equal(r1.workspaceId, r2.workspaceId);
    assert.equal([r1.status, r2.status].sort().join(","), "created,reused");
    const deduped = r1.status === "reused" ? r1 : r2;
    assert.equal(deduped.reusedReason, "in_flight_dedup");

    // 2. 落盘后再重试同 taskKey（跨 pageSize=1 分页）-> 命中 existing_active 复用
    const r3 = await assistantPlanWorkspace(
      host.paseo,
      settings,
      { requirementText: "需求 A 续办", title: "跨仓重构订单流程", origin: originA },
      { planningRegistry, routeRegistry, index, createdVia: "daemon-rpc" },
    );
    assert.equal(r3.status, "reused");
    assert.equal(r3.reusedReason, "existing_active");
    assert.equal(r3.workspaceId, r1.workspaceId);

    // 3. 相同 title 但不同 taskKey -> 绝不凭标题误合并，必须创建独立工作区
    const rDiffTask = await assistantPlanWorkspace(
      host.paseo,
      settings,
      {
        requirementText: "另一件不同任务但碰巧同名",
        title: "跨仓重构订单流程",
        origin: { ...originA, taskKey: "task:same-title-2" },
      },
      { planningRegistry, routeRegistry, index, createdVia: "daemon-rpc" },
    );
    assert.equal(rDiffTask.status, "created");
    assert.notEqual(rDiffTask.workspaceId, r1.workspaceId, "严禁凭标题误合并不同任务");

    // 4. 同 taskKey 但不同 assistantSessionId / hostId -> 严格来源隔离，互不复用、互不可查
    const rDiffSession = await assistantPlanWorkspace(
      host.paseo,
      settings,
      {
        requirementText: "不同会话同 taskKey",
        title: "跨仓重构订单流程",
        origin: { ...originA, assistantSessionId: "hermes-s2" },
      },
      { planningRegistry, routeRegistry, index, createdVia: "daemon-rpc" },
    );
    assert.equal(rDiffSession.status, "created");
    assert.notEqual(rDiffSession.workspaceId, r1.workspaceId);

    const crossSessionQuery = await assistantQueryWorkspace(
      host.paseo,
      {
        sourceKind: "hermes-assistant",
        hostId: "host-a",
        assistantSessionId: "hermes-s2",
        workspaceId: r1.workspaceId,
      },
      { planningRegistry, index },
    );
    assert.equal(crossSessionQuery.found, false, "跨助理会话按 workspaceId 越权查询必须拒绝");

    // 5. 同 taskKey 但传入冲突 externalIssueId -> fail-closed 拒合并
    const rWithExternal = await assistantPlanWorkspace(
      host.paseo,
      settings,
      {
        requirementText: "带工单号任务",
        externalIssueId: "issue-uuid-1",
        origin: { ...originA, taskKey: "task:external-conflict" },
      },
      { planningRegistry, routeRegistry, index, createdVia: "daemon-rpc" },
    );
    assert.equal(rWithExternal.status, "created");
    assert.equal(rWithExternal.external?.issueId, "issue-uuid-1");
    await assert.rejects(
      () =>
        assistantPlanWorkspace(
          host.paseo,
          settings,
          {
            requirementText: "带冲突工单号重试",
            externalIssueId: "issue-uuid-2",
            origin: { ...originA, taskKey: "task:external-conflict" },
          },
          { planningRegistry, routeRegistry, index, createdVia: "daemon-rpc" },
        ),
      /ASSISTANT_ROUTE_CONFLICT/,
    );

    planningRegistry.disposeAll();
  });

  it("④ 独立受限入口 CLI：拒绝 argv 明文需求 + 经隔离 claim-bridge 端到端联通与复查", async () => {
    const tmp = await mkTmpDir("ast-route-cli-");
    const fakeHome = path.join(tmp, "home");
    const bridgeDir = path.join(tmp, "claim-bridge");
    const workspaceBaseDir = path.join(tmp, "multi-workspaces");
    await fs.mkdir(fakeHome, { recursive: true });

    // 4a: 传 --requirement 命令行参数立即 fail-closed（防 ps 暴露明文）
    const argvSecret = "SYNTH_ARGV_PLAINTEXT_9876";
    const argvCheck = await execFileAsync(
      process.execPath,
      [ROUTE_SCRIPT_PATH, "plan", "--requirement", argvSecret],
      { env: { ...process.env, HOME: fakeHome, PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR: bridgeDir } },
    ).then(
      () => ({ ok: true, stdout: "" }),
      (err: { stdout?: string; code?: number }) => ({ ok: false, stdout: err.stdout ?? "", code: err.code }),
    );
    assert.equal(argvCheck.ok, false);
    const argvPayload = JSON.parse(argvCheck.stdout);
    assert.equal(argvPayload.errorCode, "ERR_SECRET_IN_ARGV");
    assert.equal(argvCheck.stdout.includes(argvSecret), false, "错误输出不得回显明文需求");

    // 4b: 启动真实插件 contribute(server) + 隔离 claim-bridge，通过 --input-file --delete-input-file 端到端实跑
    const host = createMockPlanningHost({
      assistantAgents: {
        "hermes-iso-session": { workspaceId: "ws-iso-chat-01", hostId: "host-iso-1" },
      },
    });
    const handlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => unknown>();
    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready",
          values: { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir },
        }),
        subscribe: () => () => {},
      }),
      handle: (contract: { name: string }, handler: (input: unknown, ctx: { paseo: unknown }) => unknown) => {
        handlers.set(contract.name, handler);
      },
      addHook: () => () => {},
      notifications: { notify: async () => ({ delivered: false }) },
    };

    const prevBridgeEnv = process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
    process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = bridgeDir;
    let disposePlugin: (() => void) | undefined;
    try {
      disposePlugin = contribute(fakeServer as unknown as PluginServerContext);
      // 触发一次只读 RPC 捕获宿主 paseo 上下文
      assert.ok(handlers.has(assistantPlanWorkspaceRpc.name), "插件必须注册 assistantPlanWorkspaceRpc");
      assert.ok(handlers.has(assistantQueryWorkspaceRpc.name), "插件必须注册 assistantQueryWorkspaceRpc");
      await handlers.get(listMultiRepoWorkspacesRpc.name)!({}, { paseo: host.paseo });

      const inputFile = path.join(tmp, "req-payload.json");
      const synthSecret = "SYNTH_INPUT_FILE_ONLY_7733";
      await fs.writeFile(
        inputFile,
        JSON.stringify({
          requirementText: `多仓需求 ${synthSecret}：同步修改仓 A 与仓 B`,
          title: "隔离 CLI 端到端测试",
          origin: {
            sourceKind: "hermes-assistant",
            hostId: "host-iso-1",
            assistantSessionId: "hermes-iso-session",
            assistantWorkspaceId: "ws-iso-chat-01",
            taskKey: "task:cli-e2e-01",
          },
        }),
        { mode: 0o600 },
      );

      const planRes = await execFileAsync(
        process.execPath,
        [
          ROUTE_SCRIPT_PATH,
          "plan",
          "--transport",
          "claim-bridge",
          "--input-file",
          inputFile,
          "--delete-input-file",
          "--timeout-ms",
          "8000",
        ],
        { env: buildIsolatedCliEnv({ HOME: fakeHome, PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR: bridgeDir }) },
      );
      const parsedPlan = JSON.parse(planRes.stdout);
      assert.equal(parsedPlan.ok, true);
      assert.equal(parsedPlan.result.status, "created");
      assert.equal(parsedPlan.result.assistantOrigin.createdVia, "claim-bridge");
      assert.equal(planRes.stdout.includes(synthSecret), false, "CLI stdout 严禁回显需求明文");
      await assert.rejects(() => fs.access(inputFile), "带 --delete-input-file 必须读后即焚");

      // 再通过 query 子命令回读（纯环境变量参数 + --task-key）
      const queryRes = await execFileAsync(
        process.execPath,
        [
          ROUTE_SCRIPT_PATH,
          "query",
          "--transport",
          "claim-bridge",
          "--task-key",
          "task:cli-e2e-01",
          "--timeout-ms",
          "8000",
        ],
        {
          env: buildIsolatedCliEnv({
            HOME: fakeHome,
            PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR: bridgeDir,
            PASEO_HOST_ID: "host-iso-1",
            PASEO_AGENT_ID: "hermes-iso-session",
            PASEO_WORKSPACE_ID: "ws-iso-chat-01",
          }),
        },
      );
      const parsedQuery = JSON.parse(queryRes.stdout);
      assert.equal(parsedQuery.ok, true);
      assert.equal(parsedQuery.result.found, true);
      assert.equal(parsedQuery.result.workspace.workspaceId, parsedPlan.result.workspaceId);
    } finally {
      disposePlugin?.();
      if (prevBridgeEnv === undefined) {
        delete process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
      } else {
        process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = prevBridgeEnv;
      }
    }
  });

  it("⑤ 超时回执未知（TIMEOUT_UNKNOWN_RECEIPT）后凭同 taskKey 查询与重试复用，绝不重复建区", async () => {
    const tmp = await mkTmpDir("ast-route-timeout-");
    const fakeHome = path.join(tmp, "home");
    const bridgeDir = path.join(tmp, "claim-bridge");
    const workspaceBaseDir = path.join(tmp, "multi-workspaces");
    await fs.mkdir(fakeHome, { recursive: true });

    const host = createMockPlanningHost({
      createDelayMs: 1_500,
      assistantAgents: {
        "hermes-timeout-sess": { workspaceId: "ws-timeout-chat-01", hostId: "host-timeout-1" },
      },
    });
    const planningRegistry = new AiSessionPlanningRegistry();
    const routeRegistry = new AssistantRouteRegistry();
    const index = new MultiRepoIndex();
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir };

    const bridge = trackBridge(
      startClaimBridge({
        bridgeDir,
        pollIntervalMs: 30,
        debounceMs: 10,
        cleanupIntervalMs: 60_000,
        execute: async () => ({ unused: true }),
        executeAssistantPlan: (input) =>
          assistantPlanWorkspace(host.paseo, settings, input, {
            planningRegistry,
            routeRegistry,
            index,
            createdVia: "claim-bridge",
          }),
        executeAssistantQuery: (input) =>
          assistantQueryWorkspace(host.paseo, input, { planningRegistry, routeRegistry, index }),
      }),
    );

    const payloadFile = path.join(tmp, "slow-plan.json");
    await fs.writeFile(
      payloadFile,
      JSON.stringify({
        requirementText: "慢请求测试：验证超时回执未知后可按 taskKey 恢复复用",
        title: "回执未知恢复测试",
        origin: {
          sourceKind: "hermes-assistant",
          hostId: "host-timeout-1",
          assistantSessionId: "hermes-timeout-sess",
          assistantWorkspaceId: "ws-timeout-chat-01",
          taskKey: "task:unknown-receipt-01",
        },
      }),
      { mode: 0o600 },
    );

    // 首次请求 1000ms 超时（服务端在 1500ms 完成建区）-> 返回 TIMEOUT_UNKNOWN_RECEIPT
    const timedOut = await execFileAsync(
      process.execPath,
      [
        ROUTE_SCRIPT_PATH,
        "plan",
        "--transport",
        "claim-bridge",
        "--input-file",
        payloadFile,
        "--timeout-ms",
        "1000",
      ],
      { env: buildIsolatedCliEnv({ HOME: fakeHome, PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR: bridgeDir }) },
    ).then(
      () => ({ ok: true, stdout: "" }),
      (err: { stdout?: string; code?: number }) => ({ ok: false, stdout: err.stdout ?? "", code: err.code }),
    );
    assert.equal(timedOut.ok, false);
    const timeoutJson = JSON.parse(timedOut.stdout);
    assert.equal(timeoutJson.errorCode, "TIMEOUT_UNKNOWN_RECEIPT");
    assert.equal(timeoutJson.retryable, true);

    // 等待服务端完成首次建区
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(host.getCreateCalls(), 1, "服务端应仅创建 1 次");

    // 1) 调用方用同一 taskKey query 核实 -> 精准找回已建工作区
    const queryAfterTimeout = await execFileAsync(
      process.execPath,
      [
        ROUTE_SCRIPT_PATH,
        "query",
        "--transport",
        "claim-bridge",
        "--task-key",
        "task:unknown-receipt-01",
        "--host-id",
        "host-timeout-1",
        "--session-id",
        "hermes-timeout-sess",
        "--timeout-ms",
        "5000",
      ],
      {
        env: buildIsolatedCliEnv({
          HOME: fakeHome,
          PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR: bridgeDir,
          PASEO_WORKSPACE_ID: "ws-timeout-chat-01",
        }),
      },
    );
    const parsedQuery = JSON.parse(queryAfterTimeout.stdout);
    assert.equal(parsedQuery.ok, true);
    assert.equal(parsedQuery.result.found, true);

    // 2) 调用方用同一 taskKey 重试 plan -> 复用原工作区，createCalls 仍为 1
    const retryPlan = await execFileAsync(
      process.execPath,
      [
        ROUTE_SCRIPT_PATH,
        "plan",
        "--transport",
        "claim-bridge",
        "--input-file",
        payloadFile,
        "--timeout-ms",
        "5000",
      ],
      { env: buildIsolatedCliEnv({ HOME: fakeHome, PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR: bridgeDir }) },
    );
    const parsedRetry = JSON.parse(retryPlan.stdout);
    assert.equal(parsedRetry.ok, true);
    assert.equal(parsedRetry.result.status, "reused");
    assert.equal(parsedRetry.result.reusedReason, "existing_active");
    assert.equal(parsedRetry.result.workspaceId, parsedQuery.result.workspace.workspaceId);
    assert.equal(host.getCreateCalls(), 1, "重试后严禁重复建区");

    bridge.stop();
    planningRegistry.disposeAll();
  });

  it("⑥ 官方 RPC 通道契约、真实 SDK 端点解析/安全校验、已归档重建与 claim-bridge 来源隔离", async () => {
    const tmp = await mkTmpDir("ast-route-rpc-");
    const fakeHome = path.join(tmp, "home");
    const paseoHome = path.join(fakeHome, ".paseo");
    await fs.mkdir(paseoHome, { recursive: true });

    // 6a: 验证 resolveLocalDaemonTarget + CLI dry-run 自动读取 paseo.pid serverId 与 ownerEndpoint，且不回显需求明文
    const sockPath = path.join(tmp, "owner.sock");
    await fs.writeFile(
      path.join(paseoHome, "paseo.pid"),
      JSON.stringify({
        pid: process.pid,
        serverId: "srv-isolated-01",
        ownerEndpoint: sockPath,
        listen: "127.0.0.1:6767",
      }),
      "utf8",
    );

    const drySecret = "SYNTH_DRYRUN_SECRET_5544";
    const dryRunRes = await new Promise<{ stdout: string }>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [ROUTE_SCRIPT_PATH, "plan", "--stdin", "--paseo-home", paseoHome, "--dry-run"],
        { env: buildIsolatedCliEnv({ HOME: fakeHome, PASEO_AGENT_ID: "hermes-env-agent" }) },
        (err, stdout) => {
          if (err) reject(err);
          else resolve({ stdout });
        },
      );
      child.stdin?.end(
        JSON.stringify({
          requirementText: `需求正文 ${drySecret}`,
          origin: { taskKey: "task:dry-run-01" },
        }),
      );
    });
    const parsedDry = JSON.parse(dryRunRes.stdout);
    assert.equal(parsedDry.ok, true);
    assert.equal(parsedDry.dryRun, true);
    assert.equal(parsedDry.transport, "rpc");
    assert.equal(parsedDry.origin.hostId, "srv-isolated-01", "应从 paseo.pid 自动解析可靠 hostId");
    assert.equal(parsedDry.origin.assistantSessionId, "hermes-env-agent", "应从 PASEO_AGENT_ID 解析可靠会话 ID");
    assert.equal(parsedDry.targetInfo.daemonTarget, `unix://${sockPath}`);
    assert.equal(dryRunRes.stdout.includes(drySecret), false, "dry-run 严禁回显需求明文");

    // 6b: 拒绝非回环远程地址配置（fail-closed）
    const badPaseoHome = path.join(tmp, "bad-paseo");
    await fs.mkdir(badPaseoHome, { recursive: true });
    await fs.writeFile(
      path.join(badPaseoHome, "config.json"),
      JSON.stringify({ daemon: { listen: "10.0.0.8:6767" } }),
      "utf8",
    );
    const routeMod = (await import(
      new URL("../scripts/assistant-multi-repo-route.mjs", import.meta.url).href
    )) as { resolveLocalDaemonTarget: (paseoHome: string) => Promise<string> };
    await assert.rejects(() => routeMod.resolveLocalDaemonTarget(badPaseoHome), /拒绝非回环/);

    // 6c: 验证真实 paseo-rpc-client/node SDK 建连不存在的本地回环端口时返回结构化 DAEMON_CONNECT_FAILED（绝不触碰真实守护进程）
    const offlineHome = path.join(tmp, "offline-paseo");
    await fs.mkdir(offlineHome, { recursive: true });
    await fs.writeFile(
      path.join(offlineHome, "config.json"),
      JSON.stringify({ daemon: { listen: "127.0.0.1:1" } }),
      "utf8",
    );
    const offlineCheck = await new Promise<{ ok: boolean; stdout: string }>((resolve) => {
      const child = execFile(
        process.execPath,
        [
          ROUTE_SCRIPT_PATH,
          "query",
          "--transport",
          "rpc",
          "--paseo-home",
          offlineHome,
          "--host-id",
          "srv-offline",
          "--session-id",
          "hermes-s1",
          "--task-key",
          "task:offline-01",
          "--timeout-ms",
          "3000",
        ],
        { env: buildIsolatedCliEnv({ HOME: fakeHome }) },
        (err, stdout) => {
          resolve({ ok: !err, stdout: stdout ?? "" });
        },
      );
      child.stdin?.end();
    });
    assert.equal(offlineCheck.ok, false);
    const offlineJson = JSON.parse(offlineCheck.stdout);
    assert.equal(offlineJson.errorCode, "DAEMON_CONNECT_FAILED");
    assert.equal(offlineJson.retryable, true);

    // 6d: 验证真实 RPC 处理器（contribute 注册的 multi_repo.assistant_plan_workspace / query）及已归档后可重建
    const host = createMockPlanningHost();
    const workspaceBaseDir = path.join(tmp, "rpc-multi-ws");
    const handlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>>();
    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready",
          values: { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir },
        }),
        subscribe: () => () => {},
      }),
      handle: (contract: { name: string }, handler: (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
      },
      addHook: () => () => {},
      notifications: { notify: async () => ({ delivered: false }) },
    };
    const prevBridgeEnv = process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
    process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = path.join(tmp, "unused-bridge");
    let dispose: (() => void) | undefined;
    try {
      dispose = contribute(fakeServer as unknown as PluginServerContext);
      const planHandler = handlers.get(assistantPlanWorkspaceRpc.name)!;
      const queryHandler = handlers.get(assistantQueryWorkspaceRpc.name)!;

      const first = (await planHandler(
        {
          requirementText: "经官方 RPC 路由新建空多仓",
          origin: {
            sourceKind: "hermes-assistant",
            hostId: "host-rpc-1",
            assistantSessionId: "hermes-rpc-s1",
            taskKey: "task:rpc-recreate-01",
          },
        },
        { paseo: host.paseo },
      )) as { status: string; workspaceId: string; assistantOrigin: { createdVia: string } };
      assert.equal(first.status, "created");
      assert.equal(first.assistantOrigin.createdVia, "daemon-rpc");

      // 归档后，query 返回 found=false，且同 taskKey 允许重建新工作区
      await host.paseo.workspaces.ref(first.workspaceId).archive!();
      const afterArchiveQuery = (await queryHandler(
        {
          sourceKind: "hermes-assistant",
          hostId: "host-rpc-1",
          assistantSessionId: "hermes-rpc-s1",
          taskKey: "task:rpc-recreate-01",
        },
        { paseo: host.paseo },
      )) as { found: boolean };
      assert.equal(afterArchiveQuery.found, false);

      const recreated = (await planHandler(
        {
          requirementText: "归档后同 taskKey 重新发起规划",
          origin: {
            sourceKind: "hermes-assistant",
            hostId: "host-rpc-1",
            assistantSessionId: "hermes-rpc-s1",
            taskKey: "task:rpc-recreate-01",
          },
        },
        { paseo: host.paseo },
      )) as { status: string; workspaceId: string };
      assert.equal(recreated.status, "created");
      assert.notEqual(recreated.workspaceId, first.workspaceId);

      // 6e: claim-bridge 拒绝旧调用方执行 query，拒绝 hermes-assistant 缺失 origin
      const bridgeDir = path.join(tmp, "isolation-bridge");
      const isoBridge = trackBridge(
        startClaimBridge({
          bridgeDir,
          pollIntervalMs: 60_000,
          cleanupIntervalMs: 60_000,
          execute: async () => ({ legacy: true }),
          executeAssistantPlan: async () => ({ assistant: true }),
          executeAssistantQuery: async () => ({ found: false }),
        }),
      );
      await isoBridge.scanOnce();
      const now = Date.now();
      await fs.writeFile(
        path.join(isoBridge.requestsDir, "req-legacy_query_01.json"),
        JSON.stringify({
          version: CLAIM_BRIDGE_PROTOCOL_VERSION,
          action: "query",
          requestId: "legacy_query_01",
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
          callerPlugin: "paseo-bots",
          input: {
            sourceKind: "hermes-assistant",
            hostId: "h1",
            assistantSessionId: "s1",
            taskKey: "task:x",
          },
        }),
        { mode: 0o600 },
      );
      await fs.writeFile(
        path.join(isoBridge.requestsDir, "req-hermes_no_origin.json"),
        JSON.stringify({
          version: CLAIM_BRIDGE_PROTOCOL_VERSION,
          action: "plan",
          requestId: "hermes_no_origin",
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 60_000).toISOString(),
          callerPlugin: "hermes-assistant",
          input: { requirementText: "缺少 origin" },
        }),
        { mode: 0o600 },
      );
      await isoBridge.scanOnce();
      const resLegacy = JSON.parse(
        await fs.readFile(path.join(isoBridge.responsesDir, "res-legacy_query_01.json"), "utf8"),
      );
      assert.equal(resLegacy.ok, false);
      assert.equal(resLegacy.errorCode, "INVALID_ACTION");
      const resNoOrigin = JSON.parse(
        await fs.readFile(path.join(isoBridge.responsesDir, "res-hermes_no_origin.json"), "utf8"),
      );
      assert.equal(resNoOrigin.ok, false);
      assert.equal(resNoOrigin.errorCode, "INVALID_INPUT");
    } finally {
      dispose?.();
      if (prevBridgeEnv === undefined) {
        delete process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
      } else {
        process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = prevBridgeEnv;
      }
    }
  });

  it("⑦ S2：真实 paseo-rpc-client@0.22.4 observePluginRpc 订阅、断线重连补回丢失增量零重复、停止释放与服务端错误传播", async () => {
    const tmp = await mkTmpDir("ast-route-watch-");
    const fakeHome = path.join(tmp, "home");
    const paseoHome = path.join(fakeHome, ".paseo");
    await fs.mkdir(paseoHome, { recursive: true });

    const allEvents = [
      { seq: 1, eventId: "ast_evt_w1", kind: "proposal_ready", workspaceId: "ws-watch-1", summary: "事件1" },
      { seq: 2, eventId: "ast_evt_w2", kind: "workspace_ready", workspaceId: "ws-watch-1", summary: "事件2" },
      { seq: 3, eventId: "ast_evt_w3", kind: "dev_authorized", workspaceId: "ws-watch-1", summary: "断线增量3" },
      { seq: 4, eventId: "ast_evt_w4", kind: "executor_updated", workspaceId: "ws-watch-1", summary: "断线增量4" },
    ];
    let subscribeCalls = 0;
    const seenSinceSeqs: number[] = [];
    const releasedSubIds: string[] = [];
    let mode: "reconnect_replay" | "server_error_close" = "reconnect_replay";

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    activeWsServers.push(wss);
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === "object");

    wss.on("connection", (ws: LocalWsClient) => {
      const sendSession = (message: Record<string, unknown>) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: "session", message }));
        }
      };
      ws.on("message", (raw: WsRawData) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "hello") {
          sendSession({
            type: "status",
            payload: {
              status: "server_info",
              protocolVersion: 1,
              serverId: "srv-watch-offline",
              features: { ownedSubscriptions: true, pluginSubscriptions: true },
            },
          });
          return;
        }
        if (msg.type !== "session" || !msg.message) return;
        const inner = msg.message;
        if (inner.type === "plugin.rpc.subscribe.request") {
          subscribeCalls += 1;
          const subId = `sub-watch-${subscribeCalls}`;
          const sinceSeq = typeof inner.input?.sinceSeq === "number" ? inner.input.sinceSeq : 0;
          seenSinceSeqs.push(sinceSeq);
          sendSession({
            type: "plugin.rpc.subscribe.response",
            payload: { requestId: inner.requestId, subscriptionId: subId },
          });
          if (mode === "server_error_close") {
            sendSession({
              type: "plugin.rpc.closed",
              payload: { subscriptionId: subId, error: "[ASSISTANT_ORIGIN_UNVERIFIED] 来源无效" },
            });
            return;
          }
          if (subscribeCalls === 1) {
            for (const evt of allEvents.slice(0, 2).filter((e) => e.seq > sinceSeq)) {
              sendSession({ type: "plugin.rpc.event", payload: { subscriptionId: subId, event: evt } });
            }
            // 主动断连模拟网络闪断
            setTimeout(() => ws.terminate(), 50);
          } else {
            // 故意多发 1 条重叠 seq=2 + 丢失增量 seq=3,4 验证客户端去重与补回
            for (const evt of [allEvents[1]!, ...allEvents.filter((e) => e.seq > sinceSeq)]) {
              sendSession({ type: "plugin.rpc.event", payload: { subscriptionId: subId, event: evt } });
            }
          }
          return;
        }
        if (inner.type === "subscription.release.request") {
          releasedSubIds.push(inner.subscriptionId);
          sendSession({
            type: "subscription.release.response",
            payload: { requestId: inner.requestId, subscriptionId: inner.subscriptionId },
          });
        }
      });
    });

    await fs.writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({ daemon: { listen: `127.0.0.1:${addr.port}` } }),
      "utf8",
    );

    // 7a: 首次订阅 + 断线重连推进 sinceSeq 补回丢失增量（重叠事件去重）+ --max-events 有界退出并发送 release
    const watchRes = await execFileAsync(
      process.execPath,
      [
        ROUTE_SCRIPT_PATH,
        "watch",
        "--paseo-home",
        paseoHome,
        "--host-id",
        "srv-watch-offline",
        "--session-id",
        "hermes-watch-1",
        "--workspace-id",
        "ws-watch-1",
        "--since-seq",
        "0",
        "--max-events",
        "4",
        "--timeout-ms",
        "5000",
      ],
      { env: buildIsolatedCliEnv({ HOME: fakeHome }), timeout: 10_000 },
    );
    const receivedSeqs = watchRes.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((l) => l.ok === true && l.event)
      .map((l) => l.event.seq);
    assert.deepEqual(receivedSeqs, [1, 2, 3, 4], "必须补回断线丢失增量 3,4 且绝不重复输出重叠事件 2");
    assert.ok(subscribeCalls >= 2, "必须发生断线重连续订");
    assert.equal(seenSinceSeqs[0], 0);
    assert.equal(seenSinceSeqs[1], 2, "重连续订必须推进 sinceSeq=2");
    assert.ok(releasedSubIds.length >= 1, "停止退出时必须通过真实协议释放订阅");

    // 7b: 服务端通过 plugin.rpc.closed(error) 拒绝时，CLI 必须非零退出暴露 WATCH_FAILED
    mode = "server_error_close";
    const errRes = await new Promise<{ ok: boolean; stdout: string }>((resolve) => {
      execFile(
        process.execPath,
        [
          ROUTE_SCRIPT_PATH,
          "watch",
          "--paseo-home",
          paseoHome,
          "--host-id",
          "srv-watch-offline",
          "--session-id",
          "hermes-bad",
          "--workspace-id",
          "ws-watch-1",
          "--timeout-ms",
          "3000",
        ],
        { env: buildIsolatedCliEnv({ HOME: fakeHome }), timeout: 8_000 },
        (err, stdout) => resolve({ ok: !err, stdout: stdout ?? "" }),
      );
    });
    assert.equal(errRes.ok, false);
    const errJson = JSON.parse(errRes.stdout);
    assert.equal(errJson.errorCode, "WATCH_FAILED");
    assert.match(errJson.errorMessage, /ASSISTANT_ORIGIN_UNVERIFIED/);

    // 7c: 服务端 index.server.ts 订阅处理器：非法来源 reject 不吞错；合法来源持续保持活跃直至 signal abort
    const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: tmp } }),
        subscribe: () => () => {},
      }),
      handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) => {
        handlers.set(contract.name, handler);
      },
      addHook: () => () => {},
      notifications: { notify: async () => ({ delivered: false }) },
    };
    const prevBridgeEnv = process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
    process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = path.join(tmp, "watch-srv-bridge");
    let dispose: (() => void) | undefined;
    try {
      dispose = contribute(fakeServer as unknown as PluginServerContext);
      const watchHandler = handlers.get(assistantWatchEventsSubscription.name)!;
      const srvHost = {
        agents: {
          ref(id: string) {
            return {
              async refresh() {
                if (id === "hermes-valid-sub") {
                  return {
                    agent: {
                      id,
                      workspaceId: "ws-h-sub",
                      provider: "hermes-acp",
                      status: "idle",
                      address: { serverId: "host-sub-1" },
                      metadata: {},
                      labels: {},
                    },
                  };
                }
                throw new Error("Agent not found");
              },
            };
          },
        },
        workspaces: {
          async list() {
            return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
          },
        },
      };

      await assert.rejects(
        () =>
          Promise.resolve(
            watchHandler(
              { sourceKind: "hermes-assistant", hostId: "host-sub-1", assistantSessionId: "missing-agent", sinceSeq: 0 },
              { paseo: srvHost, push: async () => {}, signal: new AbortController().signal },
            ),
          ),
        /ASSISTANT_ORIGIN_UNVERIFIED/,
      );

      // 合法来源在 signal 未 abort 前必须保持挂起（不提前 settle 误关订阅），abort 后立刻 resolve 释放
      const acValid = new AbortController();
      let settled = false;
      const livePromise = Promise.resolve(
        watchHandler(
          { sourceKind: "hermes-assistant", hostId: "host-sub-1", assistantSessionId: "hermes-valid-sub", sinceSeq: 0 },
          { paseo: srvHost, push: async () => {}, signal: acValid.signal },
        ),
      ).then(() => {
        settled = true;
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(settled, false, "合法订阅在 signal 未中止前不得提前 settle 关闭");
      acValid.abort();
      await livePromise;
      assert.equal(settled, true, "signal abort 后必须立刻结束并释放订阅");
    } finally {
      dispose?.();
      if (prevBridgeEnv === undefined) delete process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR;
      else process.env.PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR = prevBridgeEnv;
    }
  });

  it("⑧ P1 升级回归：旧存量中性来源绑定重载后拒绝异单误合并，同单复用并解锁后保留通用 external 字段", async (t) => {
    const legacyIssue = {
      issueId: "issue-tracker-a",
      issueIdentifier: "TRK-42",
      projectAlias: "proj-alpha",
      devMode: "ai" as const,
    };

    const seedLegacyTask = async (taskKey: string) => {
      const tmp = await mkTmpDir("ast-route-legacy-");
      const settings: MultiRepoSettings = {
        ...DEFAULT_MULTI_REPO_SETTINGS,
        workspaceBaseDir: path.join(tmp, "multi-workspaces"),
        ai: { ...DEFAULT_MULTI_REPO_SETTINGS.ai, plannerProfileId: "planner-ro" },
      };
      const host = createMockPlanningHost({
        assistantAgents: {
          "assistant-legacy-main": { workspaceId: "ws-legacy-origin", hostId: "host-legacy-1" },
        },
      });
      const origin = {
        sourceKind: "hermes-assistant" as const,
        hostId: "host-legacy-1",
        assistantSessionId: "assistant-legacy-main",
        assistantWorkspaceId: "ws-legacy-origin",
        taskKey,
      };
      const seedDeps = {
        routeRegistry: new AssistantRouteRegistry(),
        planningRegistry: new AiSessionPlanningRegistry(),
        index: new MultiRepoIndex(),
        createdVia: "daemon-rpc" as const,
      };
      const newDeps = {
        routeRegistry: new AssistantRouteRegistry(),
        planningRegistry: new AiSessionPlanningRegistry(),
        index: new MultiRepoIndex(),
        createdVia: "daemon-rpc" as const,
      };

      const created = await assistantPlanWorkspace(
        host.paseo,
        settings,
        { requirementText: "存量多仓规划回归测试", ledMode: "assistant_led", origin },
        seedDeps,
      );
      const workspaceId = created.workspaceId;
      if (seedDeps.planningRegistry.activePlanningCreates.has(workspaceId)) {
        await new Promise<void>((resolve) => {
          const off = seedDeps.planningRegistry.subscribe(workspaceId, () => {
            off();
            resolve();
          });
        });
      }
      seedDeps.planningRegistry.disposeAll();

      const rec = host.workspaces.get(workspaceId)!;
      const prevMultiRepo = rec.metadata.multiRepo as Record<string, unknown>;
      const prevOrigin = structuredClone(prevMultiRepo.assistantOrigin);
      assert.ok(prevOrigin, "预置旧存量必须保留真实 assistantOrigin");
      assert.equal(
        (prevMultiRepo.planningSession as { status?: string } | undefined)?.status,
        "active",
        "预置旧存量必须处于 active 规划会话状态",
      );
      assert.equal(prevMultiRepo.externalIssueId, undefined, "升级前存量不得预置通用 externalIssueId");

      const legacyReqContext = {
        version: 1,
        createdAt: new Date().toISOString(),
        requirementText: "存量多仓规划回归测试",
        requirementSummary: "存量多仓规划回归测试",
        externalRefs: [],
        repos: [],
        trackerIssueId: legacyIssue.issueId,
        trackerIssueIdentifier: legacyIssue.issueIdentifier,
        trackerProjectAlias: legacyIssue.projectAlias,
        trackerDevMode: legacyIssue.devMode,
      };
      const legacyMultiRepo = {
        ...prevMultiRepo,
        trackerIssueId: legacyIssue.issueId,
        trackerIssueIdentifier: legacyIssue.issueIdentifier,
        trackerProjectAlias: legacyIssue.projectAlias,
        trackerDevMode: legacyIssue.devMode,
        requirementContext: legacyReqContext,
      };
      rec.metadata = {
        ...rec.metadata,
        "tracker.issueId": legacyIssue.issueId,
        "tracker.issueIdentifier": legacyIssue.issueIdentifier,
        "tracker.projectAlias": legacyIssue.projectAlias,
        "tracker.devMode": legacyIssue.devMode,
        multiRepo: legacyMultiRepo,
      };
      const mirrorPath = path.join(String(prevMultiRepo.rootDir), MULTI_REPO_META_FILENAME);
      await fs.writeFile(mirrorPath, `${JSON.stringify(legacyMultiRepo, null, 2)}\n`, "utf8");

      return { settings, host, origin, newDeps, workspaceId, rec, mirrorPath, prevOrigin };
    };

    await t.test("同 taskKey 传入不同工单时拒绝误合并且不新建工作区", async () => {
      const { settings, host, origin, newDeps } = await seedLegacyTask("task:legacy-upgrade-conflict");
      try {
        const createsBefore = host.getCreateCalls();
        await assert.rejects(
          () =>
            assistantPlanWorkspace(
              host.paseo,
              settings,
              {
                requirementText: "存量多仓规划异单重试",
                ledMode: "assistant_led",
                externalIssueId: "issue-tracker-b",
                externalIssueIdentifier: "TRK-43",
                externalProjectAlias: legacyIssue.projectAlias,
                origin,
              },
              newDeps,
            ),
          /ASSISTANT_ROUTE_CONFLICT/,
        );
        assert.equal(host.getCreateCalls(), createsBefore, "拒绝冲突后不得新建重复工作区");
      } finally {
        newDeps.planningRegistry.disposeAll();
      }
    });

    await t.test("同 taskKey 同工单复用并解锁后保留 snapshot、内存、宿主、镜像与上下文绑定", async () => {
      const { settings, host, origin, newDeps, workspaceId, rec, mirrorPath, prevOrigin } =
        await seedLegacyTask("task:legacy-reload-unlock");
      try {
        const same = await assistantPlanWorkspace(
          host.paseo,
          settings,
          {
            requirementText: "存量多仓规划同单续办",
            ledMode: "assistant_led",
            externalIssueId: legacyIssue.issueId,
            externalIssueIdentifier: legacyIssue.issueIdentifier,
            externalProjectAlias: legacyIssue.projectAlias,
            origin,
          },
          newDeps,
        );
        assert.equal(same.status, "reused");
        assert.equal(same.reusedReason, "existing_active");
        assert.equal(same.workspaceId, workspaceId);

        const unlocked = await unlockPlanningSession(
          host.paseo,
          settings,
          { workspaceId },
          { registry: newDeps.planningRegistry, index: newDeps.index },
        );
        assert.equal(unlocked.unlocked, true);
        assert.equal(unlocked.planningPhase, "ready");

        const indexMeta = newDeps.index.get(workspaceId);
        const hostMultiRepo = rec.metadata.multiRepo as Record<string, unknown>;
        const mirrorMeta = JSON.parse(await fs.readFile(mirrorPath, "utf8")) as Record<string, unknown>;
        const mirrorContext = mirrorMeta.requirementContext as Record<string, unknown> | undefined;

        assert.deepEqual(
          {
            snapshot: same.external?.issueId,
            unlocked: unlocked.meta.externalIssueId,
            index: indexMeta?.externalIssueId,
            indexContext: indexMeta?.requirementContext?.externalIssueId,
            host: hostMultiRepo.externalIssueId,
            mirror: mirrorMeta.externalIssueId,
            context: mirrorContext?.externalIssueId,
            flat: rec.metadata["external.issueId"],
          },
          {
            snapshot: legacyIssue.issueId,
            unlocked: legacyIssue.issueId,
            index: legacyIssue.issueId,
            indexContext: legacyIssue.issueId,
            host: legacyIssue.issueId,
            mirror: legacyIssue.issueId,
            context: legacyIssue.issueId,
            flat: legacyIssue.issueId,
          },
        );
        assert.equal(same.external?.issueIdentifier, legacyIssue.issueIdentifier);
        assert.equal(same.external?.projectAlias, legacyIssue.projectAlias);
        assert.equal(indexMeta?.externalIssueIdentifier, legacyIssue.issueIdentifier);
        assert.equal(indexMeta?.externalProjectAlias, legacyIssue.projectAlias);
        assert.equal(indexMeta?.externalDevMode, legacyIssue.devMode);
        assert.equal(hostMultiRepo.externalIssueIdentifier, legacyIssue.issueIdentifier);
        assert.equal(hostMultiRepo.externalProjectAlias, legacyIssue.projectAlias);
        assert.equal(hostMultiRepo.externalDevMode, legacyIssue.devMode);
        assert.equal(mirrorMeta.externalIssueIdentifier, legacyIssue.issueIdentifier);
        assert.equal(mirrorMeta.externalProjectAlias, legacyIssue.projectAlias);
        assert.equal(mirrorMeta.externalDevMode, legacyIssue.devMode);
        assert.equal(mirrorContext?.externalIssueIdentifier, legacyIssue.issueIdentifier);
        assert.equal(mirrorContext?.externalProjectAlias, legacyIssue.projectAlias);
        assert.equal(rec.metadata["external.issueIdentifier"], legacyIssue.issueIdentifier);
        assert.equal(rec.metadata["external.projectAlias"], legacyIssue.projectAlias);
        assert.equal(rec.metadata["external.devMode"], legacyIssue.devMode);
        assert.deepEqual(hostMultiRepo.assistantOrigin, prevOrigin);
        assert.equal(rec.metadata["paseo.assistantRoute.taskKey"], origin.taskKey);
        assert.equal(rec.metadata["paseo.assistantRoute.sessionId"], origin.assistantSessionId);
        assert.equal(rec.metadata["paseo.taskTrack"], "rd");
      } finally {
        newDeps.planningRegistry.disposeAll();
      }
    });
  });
});
