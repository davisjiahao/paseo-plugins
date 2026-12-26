import "./isolate-bridges";
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import type { PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { createAgentOpenBeforeHandler } from "../server/agent-bridge";
import {
  type AiSessionPlanningPaseoApi,
  AiSessionPlanningRegistry,
  abandonEmptyWorkspace,
  approveAndCommitPlan,
  cancelBatchAttach,
  getPlanningState,
  retryPlanningSession,
  startAiSessionPlanning,
  submitPlanningProposal,
  supplementPlanningRequirement,
  unlockPlanningSession,
  watchPlanningProgress,
} from "../server/ai-session-planning";
import {
  ExternalKickoffError,
  type ExternalKickoffClient,
} from "../server/external-kickoff-client";
import { MultiRepoIndex, subscribeWorkspaceTopologyEvents } from "../server/multi-repo-index";
import { detachRepo } from "../server/provisioner";
import {
  DEFAULT_MULTI_REPO_SETTINGS,
  type MultiRepoSettings,
  type PlanningProgressEvent,
  type TopologyChangedEvent,
} from "../shared/schema";

const execFile = promisify(execFileCb);

async function runGitCmd(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd });
  return stdout.trim();
}

async function createTempGitRepo(parentDir: string, name: string, branch = "main"): Promise<string> {
  const repoDir = path.join(parentDir, name);
  await fs.mkdir(repoDir, { recursive: true });
  await runGitCmd(repoDir, ["init", "-b", branch]);
  await runGitCmd(repoDir, ["config", "user.name", "Test User"]);
  await runGitCmd(repoDir, ["config", "user.email", "test@example.com"]);
  await fs.writeFile(path.join(repoDir, "README.md"), `# ${name}\n`, "utf8");
  await runGitCmd(repoDir, ["add", "README.md"]);
  await runGitCmd(repoDir, ["commit", "-m", "init"]);
  return fs.realpath(repoDir);
}

interface StoredAgent {
  id: string;
  workspaceId: string;
  title?: string;
  cwd?: string;
  status: string;
  archivedAt: string | null;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
  config?: Record<string, unknown>;
  sentMessages: string[];
}

interface StoredWorkspace {
  id: string;
  title: string;
  directory: string;
  metadata: Record<string, unknown>;
  archived: boolean;
}

function createMockPaseo(options: {
  projects?: Array<{ projectId: string; projectDisplayName: string; projectRootPath: string; projectKind?: string }>;
  failAgentCreateTimes?: number;
  failLeadCreateTimes?: number;
  onlyWritableModes?: boolean;
} = {}) {
  const workspaces = new Map<string, StoredWorkspace>();
  const agents = new Map<string, StoredAgent>();
  let failPlanningRemaining = options.failAgentCreateTimes ?? 0;
  let failLeadRemaining = options.failLeadCreateTimes ?? 0;
  let wsSeq = 0;
  let agentSeq = 0;

  const makeAgentHandle = (rec: StoredAgent) => ({
    id: rec.id,
    async send(msg: string) {
      rec.sentMessages.push(msg);
      return { ok: true };
    },
    async archive() {
      rec.archivedAt = new Date().toISOString();
      return { ok: true };
    },
    async setMetadata(patch: Record<string, unknown>) {
      const next: Record<string, unknown> = { ...(rec.metadata ?? {}) };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) {
          delete next[k];
        } else {
          next[k] = v;
        }
      }
      rec.metadata = next;
      return { ok: true };
    },
    async refresh() {
      return {
        agent: {
          id: rec.id,
          workspaceId: rec.workspaceId,
          status: rec.status,
          cwd: rec.cwd,
          archivedAt: rec.archivedAt,
          labels: rec.labels,
          metadata: rec.metadata,
        },
      };
    },
  });

  const makeWsHandle = (ws: StoredWorkspace) => ({
    id: ws.id,
    get directory() {
      return ws.directory;
    },
    get metadata() {
      return ws.metadata;
    },
    async refresh() {
      if (ws.archived) return null;
      return {
        workspaceDirectory: ws.directory,
        directory: ws.directory,
        metadata: ws.metadata,
      };
    },
    async setMetadata(patch: Record<string, unknown>) {
      ws.metadata = { ...ws.metadata, ...patch };
    },
    async archive() {
      ws.archived = true;
      return { workspaceId: ws.id, error: null };
    },
    agents: {
      async create(opts: Record<string, unknown>) {
        const meta = (opts.metadata ?? {}) as Record<string, unknown>;
        const role = meta.multiRepoRole;
        if (role === "planning-readonly" && failPlanningRemaining > 0) {
          failPlanningRemaining -= 1;
          throw new Error("模拟规划会话创建失败 token=secret123");
        }
        if (role === "lead" && failLeadRemaining > 0) {
          failLeadRemaining -= 1;
          throw new Error("模拟 Lead 会话创建失败");
        }
        agentSeq += 1;
        const rec: StoredAgent = {
          id: `agent-${agentSeq}`,
          workspaceId: ws.id,
          title: opts.title as string | undefined,
          cwd: (opts.cwd as string | undefined) ?? ws.directory,
          status: "idle",
          archivedAt: null,
          labels: opts.labels as Record<string, string> | undefined,
          metadata: meta,
          config: opts.config as Record<string, unknown> | undefined,
          sentMessages: [],
        };
        agents.set(rec.id, rec);
        return makeAgentHandle(rec);
      },
    },
  });

  const api: AiSessionPlanningPaseoApi = {
    workspaces: {
      async create(opts) {
        wsSeq += 1;
        const id = `ws-${wsSeq}`;
        const ws: StoredWorkspace = {
          id,
          title: opts.title ?? id,
          // 改动原因：按 PaseoWorkspaceCreateOptions.source 判别联合类型安全读取目录路径
          directory: opts.source.kind === "directory" ? opts.source.path : (opts.source.cwd ?? ""),
          metadata: { ...(opts.metadata ?? {}) },
          archived: false,
        };
        workspaces.set(id, ws);
        return makeWsHandle(ws);
      },
      ref(workspaceId: string) {
        const ws = workspaces.get(workspaceId);
        if (!ws) {
          return {
            id: workspaceId,
            directory: null,
            metadata: null,
            async refresh() {
              return null;
            },
            async setMetadata() {
              throw new Error(`workspace ${workspaceId} not found`);
            },
          };
        }
        return makeWsHandle(ws);
      },
      async archive(workspaceId: string) {
        const ws = workspaces.get(workspaceId);
        if (ws) ws.archived = true;
        return { workspaceId, error: null };
      },
    },
    config: {
      async get() {
        return {
          config: {
            agentProfiles: [
              { id: "prof-plan", provider: "codex", model: "gpt-5.4", modeId: "read-only" },
              { id: "prof-lead", provider: "codex", model: "gpt-5.4", modeId: "auto" },
            ],
          },
        };
      },
    },
    providers: {
      // 改动原因：补齐 PaseoProviderAvailabilityResult / ModesResult / ModelsResult 必填字段以通过严格类型检查
      async listAvailable() {
        return {
          providers: [{ provider: "codex", available: true }],
          fetchedAt: new Date().toISOString(),
          requestId: "req-avail",
        };
      },
      async listModes(provider: string) {
        if (options.onlyWritableModes) {
          return {
            provider,
            fetchedAt: new Date().toISOString(),
            requestId: "req-modes",
            modes: [{ id: "auto", label: "Auto" }],
          };
        }
        return {
          provider,
          fetchedAt: new Date().toISOString(),
          requestId: "req-modes",
          modes: [
            { id: "read-only", label: "Read Only" },
            { id: "auto", label: "Auto" },
          ],
        };
      },
      async listModels(provider: string) {
        return {
          provider,
          fetchedAt: new Date().toISOString(),
          requestId: "req-models",
          models: [{ provider, id: "gpt-5.4", label: "GPT-5.4", isDefault: true, isSelectable: true }],
        };
      },
    },
    projects: {
      async list() {
        return {
          projects: (options.projects ?? []).map((p) => ({
            projectId: p.projectId,
            projectDisplayName: p.projectDisplayName,
            projectRootPath: p.projectRootPath,
            projectKind: (p.projectKind ?? "git") as "directory" | "git" | "non_git",
          })),
        };
      },
    },
    agents: {
      async list(opts) {
        const includeArchived = opts?.filter?.includeArchived ?? false;
        const entries = [...agents.values()]
          .filter((a) => includeArchived || !a.archivedAt)
          .map((a) => ({
            agent: {
              id: a.id,
              workspaceId: a.workspaceId,
              status: a.status,
              cwd: a.cwd,
              archivedAt: a.archivedAt,
              labels: a.labels,
              metadata: a.metadata,
            },
          }));
        return { entries, pageInfo: { hasMore: false, nextCursor: null } };
      },
      ref(agentId: string) {
        const rec = agents.get(agentId);
        if (!rec) {
          return {
            async archive() {},
            async send() {},
            async refresh() {
              return null;
            },
          };
        }
        return makeAgentHandle(rec);
      },
    },
  };

  return { api, workspaces, agents };
}

function makeSettings(baseDir: string): MultiRepoSettings {
  return {
    ...DEFAULT_MULTI_REPO_SETTINGS,
    workspaceBaseDir: baseDir,
    ai: {
      ...DEFAULT_MULTI_REPO_SETTINGS.ai,
      plannerProfileId: "prof-plan",
      leadProfileId: "prof-lead",
    },
  };
}

describe("MRA-002 server ai-session-planning", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function mkTmp(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function waitForPlanningSessionSettled(
    registry: AiSessionPlanningRegistry,
    api: AiSessionPlanningPaseoApi,
    workspaceId: string,
    index: MultiRepoIndex,
  ) {
    const current = await getPlanningState(api, { workspaceId }, { registry, index });
    if (current.meta.planningSession?.status !== "creating") {
      return current;
    }
    await new Promise<void>((resolve) => {
      const unsub = registry.subscribe(workspaceId, (evt) => {
        if (evt.type === "session_updated" && evt.planningSession?.status !== "creating") {
          unsub();
          resolve();
        }
      });
    });
    return getPlanningState(api, { workspaceId }, { registry, index });
  }

  it("秒建空多仓工作区、落盘根文件、异步启动只读规划会话，并在建会话失败时保留空工作区且可重试", async () => {
    const tmp = await mkTmp("mra002-t2-start-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    // 1. 秒建立即返回 creating，随后后台规划会话创建失败：空工作区仍成功落盘，planningSession 为 failed
    const { api, agents } = createMockPaseo({ failAgentCreateTimes: 1 });
    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "新增订单超时取消能力，涉及 orders 与 billing 服务" },
      { registry, index },
    );

    assert.equal(started.meta.repos.length, 0);
    assert.equal(started.meta.planningOrigin, "ai-session");
    assert.equal(started.meta.planningPhase, "planning");
    assert.equal(started.planningSession.status, "creating");

    const settled = await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);
    assert.equal(settled.meta.planningSession?.status, "failed");
    assert.ok(!settled.meta.planningSession?.error?.includes("secret123"), "错误信息应脱敏");

    const diskMetaRaw = await fs.readFile(path.join(started.meta.rootDir, ".multi-repo.json"), "utf8");
    const diskAgentsMd = await fs.readFile(path.join(started.meta.rootDir, "AGENTS.md"), "utf8");
    assert.match(diskMetaRaw, /"planningPhase": "planning"/);
    assert.match(diskAgentsMd, /Multi-Repo Workspace Guide/);

    // 2. 重试规划会话成功，沿用所选 Profile 自身 modeId 与 planning-readonly 标签，标题去掉只读后缀且 Prompt 允许非改源码操作
    const retried = await retryPlanningSession(
      api,
      settings,
      { workspaceId: started.workspaceId, target: "planning" },
      { registry, index },
    );
    assert.equal(retried.meta.planningSession?.status, "active");
    const agentId = retried.meta.planningSession?.agentId;
    assert.ok(agentId);
    const agentRec = agents.get(agentId)!;
    assert.equal(agentRec.title, "需求规划会话");
    assert.equal(agentRec.labels?.["multiRepo.role"], "planning-readonly");
    assert.equal(agentRec.config?.modeId, "read-only");
    assert.equal(agentRec.sentMessages.length, 1);
    assert.match(agentRec.sentMessages[0]!, /multi_repo_submit_plan/);
    assert.match(agentRec.sentMessages[0]!, /非修改业务源码的操作/);
    assert.doesNotMatch(agentRec.sentMessages[0]!, /严禁调用任何写操作工具/);
    assert.doesNotMatch(agentRec.sentMessages[0]!, /建单\/改单/);
  });

  it("异步规划会话启动完成（active 与 failed）均广播 topology 事件驱动侧栏刷新", async () => {
    const tmp = await mkTmp("mra002-t2-topology-settle-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();
    const events: TopologyChangedEvent[] = [];
    const unsubscribe = subscribeWorkspaceTopologyEvents((ev) => {
      events.push(ev);
    });
    try {
      const { api } = createMockPaseo({ failAgentCreateTimes: 1 });
      const failedStart = await startAiSessionPlanning(
        api,
        settings,
        { requirementText: "验证异步规划启动失败广播 topology 事件" },
        { registry, index },
      );
      const failedSettled = await waitForPlanningSessionSettled(registry, api, failedStart.workspaceId, index);
      assert.equal(failedSettled.meta.planningSession?.status, "failed");
      const failedEvents = events.filter((ev) => ev.workspaceId === failedStart.workspaceId);
      assert.ok(
        failedEvents.length >= 2,
        `失败收口必须补发 topology 事件（实得 ${failedEvents.length} 条）`,
      );
      assert.equal(failedEvents[failedEvents.length - 1]?.action, "created");

      const okStart = await startAiSessionPlanning(
        api,
        settings,
        { requirementText: "验证异步规划启动成功广播 topology 事件" },
        { registry, index },
      );
      const okSettled = await waitForPlanningSessionSettled(registry, api, okStart.workspaceId, index);
      assert.equal(okSettled.meta.planningSession?.status, "active");
      const okEvents = events.filter((ev) => ev.workspaceId === okStart.workspaceId);
      assert.ok(
        okEvents.length >= 2,
        `成功收口必须补发 topology 事件（实得 ${okEvents.length} 条）`,
      );
      assert.equal(okEvents[okEvents.length - 1]?.action, "created");
    } finally {
      unsubscribe();
    }
  });

  it("planning-readonly 剥离写工具、注入 multi_repo_submit_plan、阻断纯外链并支持补充需求解锁", async () => {
    const tmp = await mkTmp("mra002-t2-bridge-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const repoA = await createTempGitRepo(tmp, "svc-orders");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const { api } = createMockPaseo({
      projects: [{ projectId: "proj-orders", projectDisplayName: "svc-orders", projectRootPath: repoA }],
    });

    // 纯外链输入
    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "https://example.com/specs/order-123" },
      { registry, index },
    );

    const openHandler = createAgentOpenBeforeHandler(index, undefined, {
      readLatestSettings: async () => settings,
      planningRegistry: registry,
    });

    // 改动原因：补齐 PluginSessionOpenRequest 与 PluginHookAgent 必填字段及 AgentToolContext.signal
    const openReq: PluginSessionOpenRequest = {
      agentId: started.planningSession.agentId!,
      workspaceId: started.workspaceId,
      cwd: started.meta.rootDir,
      provider: "codex/gpt-5.4",
      reason: "create",
      purpose: "interactive",
      title: "Planning Readonly",
      background: false,
      tools: [],
      mcpServers: {},
      labels: { "multiRepo.role": "planning-readonly" },
      metadata: { multiRepoRole: "planning-readonly" },
      env: { PASEO_MULTI_REPO_TARGET_CWD: "/should/be/stripped" },
    };

    const opened = await openHandler(openReq, api as never);
    assert.ok(opened);
    const toolNames = opened.tools.map((t) => t.name);
    assert.ok(toolNames.includes("multi_repo_submit_plan"));
    assert.ok(toolNames.includes("multi_repo_list"));
    assert.ok(toolNames.includes("multi_repo_list_projects"));
    assert.ok(!toolNames.includes("multi_repo_spawn_service_agent"));
    assert.ok(!toolNames.includes("multi_repo_attach_service"));
    assert.ok(!toolNames.includes("multi_repo_detach_service"));
    assert.equal(opened.env?.PASEO_MULTI_REPO_TARGET_CWD, undefined);

    // 直接调用写工具 execute 应被 [PLANNING_READONLY_FORBIDDEN] 拦截（先测试非空 repos 场景前拦截或空 repos）
    // 调用 multi_repo_submit_plan 提交提案
    const submitTool = opened.tools.find((t) => t.name === "multi_repo_submit_plan")!;
    const toolAgent: PluginHookAgent = {
      id: started.planningSession.agentId!,
      parentAgentId: null,
      workspaceId: started.workspaceId,
      cwd: started.meta.rootDir,
      provider: "codex/gpt-5.4",
      title: "Planning Readonly",
      background: false,
      metadata: { multiRepoRole: "planning-readonly" },
    };
    const submitRes = await submitTool.execute(
      {
        summary: "仅接入 orders 服务",
        planSource: "local_index",
        fallbackReason: "测试环境未挂载服务地图 MCP",
        repos: [
          {
            alias: "orders",
            projectId: "proj-orders",
            repoRoot: repoA,
            branchMode: "branch-off",
            baseBranch: "main",
            branch: "feat/order-123",
            reason: "订单服务",
          },
        ],
      },
      { agent: toolAgent, paseo: api as never, signal: new AbortController().signal },
    );
    assert.ok(!submitRes.isError, submitRes.text);

    // 纯外链输入提交提案后应标记 externalLinkBlocked = true，且直接确认建仓被拒
    const state1 = await getPlanningState(api, { workspaceId: started.workspaceId }, { registry, index });
    assert.equal(state1.planningPhase, "proposal_ready");
    assert.equal(state1.meta.pendingPlan?.planVersion, 1);
    assert.equal(state1.meta.pendingPlan?.externalLinkBlocked, true);

    await assert.rejects(
      () =>
        approveAndCommitPlan(
          api,
          settings,
          { workspaceId: started.workspaceId, expectedPlanVersion: 1 },
          { registry, index },
        ),
      /\[EXTERNAL_LINK_BLOCKED\]/,
    );

    // 补充实质需求说明后解锁，planVersion 递增至 2
    const supplemented = await supplementPlanningRequirement(
      api,
      {
        workspaceId: started.workspaceId,
        supplementedRequirementText: "需要改造订单超时关闭定时任务与账单回调状态机",
        expectedPlanVersion: 1,
      },
      { registry, index },
    );
    assert.equal(supplemented.externalLinkBlocked, false);
    assert.equal(supplemented.meta.pendingPlan?.planVersion, 2);
    assert.equal(supplemented.meta.pendingPlan?.externalLinkBlocked, false);
  });

  it("getPlanningState 在服务重启滞留 provisioning 且无内存任务时自动转为可重试 failed 态", async () => {
    const tmp = await mkTmp("mra002-t2-stale-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const settings = makeSettings(baseDir);
    const registry1 = new AiSessionPlanningRegistry();
    const index1 = new MultiRepoIndex();

    const { api } = createMockPaseo();
    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "改造支付对账服务" },
      { registry: registry1, index: index1 },
    );

    // 手动模拟持久化残留 provisioning 态，而新进程 registry2 无任何内存任务
    const wsHandle = api.workspaces.ref(started.workspaceId);
    await wsHandle.setMetadata({
      multiRepo: {
        ...started.meta,
        planningPhase: "provisioning",
        batchProgress: {
          txnId: "stale-txn-1",
          status: "running",
          total: 1,
          completed: 0,
          currentRepo: "billing",
          steps: [{ alias: "billing", status: "attaching" }],
          updatedAt: new Date().toISOString(),
        },
      },
    });

    const registry2 = new AiSessionPlanningRegistry();
    const state = await getPlanningState(api, { workspaceId: started.workspaceId }, { registry: registry2 });
    assert.equal(state.planningPhase, "failed");
    assert.equal(state.meta.batchProgress?.status, "failed");
    assert.ok(state.notice?.includes("重启") || state.notice?.includes("中断"));
  });

  it("approveAndCommitPlan 异步推送进度、建仓完成归档规划会话并启动 devLeadSession（含失败重试与末仓保护）", async () => {
    const tmp = await mkTmp("mra002-t2-approve-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const repoA = await createTempGitRepo(tmp, "svc-a");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const { api, agents } = createMockPaseo({
      projects: [{ projectId: "proj-a", projectDisplayName: "svc-a", projectRootPath: repoA }],
      failLeadCreateTimes: 1,
    });

    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "为 svc-a 新增健康检查端点与告警指标" },
      { registry, index },
    );
    const settledStart = await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);
    const planningAgentId = settledStart.meta.planningSession?.agentId!;
    assert.ok(planningAgentId);

    const openHandler = createAgentOpenBeforeHandler(index, undefined, {
      readLatestSettings: async () => settings,
      planningRegistry: registry,
    });
    const opened = await openHandler(
      {
        agentId: planningAgentId,
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "codex/gpt-5.4",
        reason: "create",
        purpose: "interactive",
        title: "Planning Readonly",
        background: false,
        env: {},
        tools: [],
        mcpServers: {},
        labels: { "multiRepo.role": "planning-readonly" },
        metadata: { multiRepoRole: "planning-readonly" },
      },
      api as never,
    );
    const submitTool = opened!.tools.find((t) => t.name === "multi_repo_submit_plan")!;
    await submitTool.execute(
      {
        summary: "新增 svc-a 健康检查",
        planSource: "local_index",
        fallbackReason: "测试环境未挂载服务地图 MCP",
        repos: [
          {
            alias: "svc-a",
            projectId: "proj-a",
            repoRoot: repoA,
            branchMode: "branch-off",
            baseBranch: "main",
            branch: "feat/health-check",
            reason: "需要新增健康检查",
          },
        ],
      },
      {
        agent: {
          id: planningAgentId,
          parentAgentId: null,
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "codex/gpt-5.4",
          title: "Planning Readonly",
          background: false,
          metadata: { multiRepoRole: "planning-readonly" },
        },
        paseo: api as never,
        signal: new AbortController().signal,
      },
    );

    // 验证 planning-readonly 直接调用 Lead 写工具 execute 返回 [PLANNING_READONLY_FORBIDDEN]
    const openedLeadShape = await openHandler(
      {
        agentId: "lead-shape-check",
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "codex/gpt-5.4",
        reason: "create",
        purpose: "interactive",
        title: "Lead Shape Check",
        background: false,
        env: {},
        tools: [],
        mcpServers: {},
        labels: {},
        metadata: { multiRepoRole: "lead" },
      },
      api as never,
    );
    const spawnTool = openedLeadShape!.tools.find((t) => t.name === "multi_repo_spawn_service_agent")!;
    const blockedRes = await spawnTool.execute(
      { repoAlias: "svc-a", title: "x", prompt: "y" },
      {
        agent: {
          id: planningAgentId,
          parentAgentId: null,
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "codex/gpt-5.4",
          title: "Planning Readonly",
          background: false,
          metadata: { multiRepoRole: "planning-readonly" },
        },
        paseo: api as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(blockedRes.isError, true);
    assert.match(blockedRes.text ?? "", /\[PLANNING_READONLY_FORBIDDEN\]/);

    // 订阅实时进度并确认建仓
    const receivedEvents: PlanningProgressEvent[] = [];
    const subAbort = new AbortController();
    const watchPromise = watchPlanningProgress(
      api,
      { workspaceId: started.workspaceId },
      {
        signal: subAbort.signal,
        async push(ev) {
          receivedEvents.push(ev);
        },
      },
      { registry, index },
    );

    // 等初始快照推送后启动后台建仓
    await new Promise((r) => setTimeout(r, 20));
    const approveRes = await approveAndCommitPlan(
      api,
      settings,
      { workspaceId: started.workspaceId, expectedPlanVersion: 1 },
      { registry, index },
    );
    assert.equal(approveRes.accepted, true);
    assert.equal(approveRes.planningPhase, "provisioning");

    // 等待后台任务推完 completed
    const task = registry.activeBatchTasks.get(started.workspaceId);
    if (task) await task.promise;

    subAbort.abort();
    await watchPromise;

    assert.ok(receivedEvents.some((e) => e.type === "batch_progress"));
    const completedEvt = receivedEvents.find((e) => e.type === "completed");
    assert.ok(completedEvt);
    assert.equal(completedEvt?.repos?.length, 1, "completed 事件应附带最新 repos（CR P1-6）");

    const finalState = await getPlanningState(api, { workspaceId: started.workspaceId }, { registry, index });
    assert.equal(finalState.planningPhase, "ready");
    assert.equal(finalState.meta.repos.length, 1);
    assert.equal(finalState.meta.repos[0]!.alias, "svc-a");
    assert.ok(agents.get(planningAgentId)?.archivedAt, "建仓完成后应归档只读规划会话");
    assert.equal(finalState.meta.devLeadSession?.status, "failed", "Lead 建会话失败不影响工作区 ready 态");

    // 验证 ready 态下不可拆最后一仓
    await assert.rejects(
      () =>
        detachRepo(
          api,
          { workspaceId: started.workspaceId, repoId: finalState.meta.repos[0]!.id },
          { baseDir, index },
        ),
      /\[LAST_REPO_FORBIDDEN\]/,
    );

    // 重试 dev_lead 会话成功
    const leadRetried = await retryPlanningSession(
      api,
      settings,
      { workspaceId: started.workspaceId, target: "dev_lead" },
      { registry, index },
    );
    assert.equal(leadRetried.meta.devLeadSession?.status, "active");
    const devLeadId = leadRetried.meta.devLeadSession?.agentId;
    assert.ok(devLeadId);
    assert.match(agents.get(devLeadId)!.sentMessages[0]!, /svc-a/);
  });

  it("cancelBatchAttach 中止后台建仓并清理本次新建 worktree 后回退 proposal_ready", async () => {
    const tmp = await mkTmp("mra002-t2-cancel-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const repoA = await createTempGitRepo(tmp, "svc-a");
    const repoB = await createTempGitRepo(tmp, "svc-b");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const { api } = createMockPaseo({
      projects: [
        { projectId: "proj-a", projectDisplayName: "svc-a", projectRootPath: repoA },
        { projectId: "proj-b", projectDisplayName: "svc-b", projectRootPath: repoB },
      ],
    });

    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "改造 svc-a 与 svc-b 服务接口契约" },
      { registry, index },
    );
    const openHandler = createAgentOpenBeforeHandler(index, undefined, {
      readLatestSettings: async () => settings,
      planningRegistry: registry,
    });
    const opened = await openHandler(
      {
        agentId: started.planningSession.agentId!,
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "codex/gpt-5.4",
        reason: "create",
        purpose: "interactive",
        title: "Planning Readonly",
        background: false,
        env: {},
        tools: [],
        mcpServers: {},
        labels: { "multiRepo.role": "planning-readonly" },
        metadata: { multiRepoRole: "planning-readonly" },
      },
      api as never,
    );
    const submitTool = opened!.tools.find((t) => t.name === "multi_repo_submit_plan")!;
    await submitTool.execute(
      {
        summary: "双仓联调",
        planSource: "local_index",
        fallbackReason: "测试环境未挂载服务地图 MCP",
        repos: [
          { alias: "svc-a", projectId: "proj-a", repoRoot: repoA, baseBranch: "main", branch: "feat/cancel-test" },
          { alias: "svc-b", projectId: "proj-b", repoRoot: repoB, baseBranch: "main", branch: "feat/cancel-test" },
        ],
      },
      {
        agent: {
          id: started.planningSession.agentId!,
          parentAgentId: null,
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "codex/gpt-5.4",
          title: "Planning Readonly",
          background: false,
          metadata: { multiRepoRole: "planning-readonly" },
        },
        paseo: api as never,
        signal: new AbortController().signal,
      },
    );

    let signalSecondRepoStart!: () => void;
    const secondRepoReached = new Promise<void>((resolve) => {
      signalSecondRepoStart = resolve;
    });

    const approveRes = await approveAndCommitPlan(
      api,
      settings,
      { workspaceId: started.workspaceId, expectedPlanVersion: 1 },
      {
        registry,
        index,
        onBeforeRepoAttachForTest: async (_alias, idx) => {
          if (idx === 1) {
            signalSecondRepoStart();
            await new Promise((r) => setTimeout(r, 80));
          }
        },
      },
    );
    assert.equal(approveRes.accepted, true);

    await secondRepoReached;
    const cancelled = await cancelBatchAttach(
      api,
      { workspaceId: started.workspaceId, txnId: approveRes.txnId },
      { registry, index },
    );
    assert.equal(cancelled.accepted, true);
    assert.equal(cancelled.planningPhase, "proposal_ready");
    assert.equal(cancelled.meta.batchProgress?.status, "cancelled");
    assert.equal(cancelled.meta.repos.length, 0);

    // 第 1 个仓创建的 worktree 与分支应已被安全清理
    const wtAExists = await fs
      .access(path.join(started.meta.rootDir, "svc-a"))
      .then(() => true)
      .catch(() => false);
    assert.equal(wtAExists, false);
  });

  it("abandonEmptyWorkspace 归档会话、保留空多仓根目录与镜像并标记归档索引", async () => {
    const tmp = await mkTmp("mra002-t2-abandon-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const { api, workspaces, agents } = createMockPaseo();
    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "临时测试空多仓放弃" },
      { registry, index },
    );
    const settled = await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);
    const planningAgentId = settled.meta.planningSession?.agentId!;

    const abandoned = await abandonEmptyWorkspace(
      api,
      settings,
      { workspaceId: started.workspaceId },
      { registry, index },
    );
    assert.equal(abandoned.abandoned, true);
    assert.equal(workspaces.get(started.workspaceId)?.archived, true);
    assert.ok(agents.get(planningAgentId)?.archivedAt);

    // 归档保留聚合根目录与 .multi-repo.json 以支持 Paseo 宿主取消归档；未修改受管 AGENTS.md 仍应清理
    const dirExists = await fs
      .access(started.meta.rootDir)
      .then(() => true)
      .catch(() => false);
    const mirrorExists = await fs
      .access(path.join(started.meta.rootDir, ".multi-repo.json"))
      .then(() => true)
      .catch(() => false);
    const agentsExists = await fs
      .access(path.join(started.meta.rootDir, "AGENTS.md"))
      .then(() => true)
      .catch(() => false);
    assert.equal(dirExists, true);
    assert.equal(mirrorExists, true);
    assert.equal(agentsExists, false);
    assert.equal(index.get(started.workspaceId), undefined);
    assert.equal(index.wasArchived(started.workspaceId), true);
  });

  it("CR P1-2/P1-4 & QA TC-MRA002-03: 并发提案不丢且 getPlanningState 无活跃批任务时强制刷新", async () => {
    const tmp = await mkTmp("mra002-cr-p1-2-qa-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const repoA = await createTempGitRepo(tmp, "svc-a");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    let releaseAgentCreate!: () => void;
    const agentGate = new Promise<void>((resolve) => {
      releaseAgentCreate = resolve;
    });
    const { api, workspaces } = createMockPaseo();
    const origWsCreate = api.workspaces.create.bind(api.workspaces);
    (api.workspaces as { create: typeof api.workspaces.create }).create = async (opts) => {
      const handle = await origWsCreate(opts);
      const origCreate = handle.agents?.create;
      if (origCreate) {
        handle.agents!.create = async (agentOpts) => {
          await agentGate;
          return origCreate(agentOpts);
        };
      }
      return handle;
    };

    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "并发提案合并与严格刷新校验" },
      { registry, index },
    );
    assert.equal(started.planningSession.status, "creating");

    // 在后台创建规划会话尚未落盘前，并发提交提案推进到 proposal_ready
    await submitPlanningProposal(
      api,
      settings,
      started.workspaceId,
      {
        planSource: "local_index",
        fallbackReason: "测试并发提案",
        repos: [{ alias: "svc-a", repoRoot: repoA, branch: "feat/concurrent-plan" }],
      },
      { registry, index },
    );

    releaseAgentCreate();
    const settled = await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);
    assert.equal(settled.planningPhase, "proposal_ready", "后台仅合并 planningSession，不可覆盖并发写入的 proposal_ready");
    assert.equal(settled.meta.pendingPlan?.repos[0]?.alias, "svc-a");

    // 模拟外部通过宿主 setWorkspaceMetadata 写入更新后的 proposal_ready，index 仍为旧缓存
    assert.ok(workspaces.get(started.workspaceId));
    index.set(started.workspaceId, { ...settled.meta, planningPhase: "planning", pendingPlan: undefined });

    const refreshed = await getPlanningState(api, { workspaceId: started.workspaceId }, { registry, index });
    assert.equal(refreshed.planningPhase, "proposal_ready", "无活跃批任务时 getPlanningState 应强制刷新并回写缓存");
  });

  // 仅模拟宿主已注册项目，保留真实 Git 工作树与脏文件检查，避免依赖本机守护进程。
  function registeredTestRepo(projectRootPath: string) {
    const projects = [{ projectId: "test-svc-a", projectRootPath }];
    return { paseo: { projects: { list: async () => ({ projects }) } } };
  }

  it("CR P1-5: 残留干净 worktree 支持安全清理后重试，含未提交改动则拒绝覆盖并提示", async () => {
    const tmp = await mkTmp("mra002-cr-p1-5-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const repoA = await createTempGitRepo(tmp, "svc-a");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const { api } = createMockPaseo();
    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "验证残留 worktree 清理与脏目录保护" },
      { registry, index },
    );
    await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);

    await submitPlanningProposal(
      api,
      settings,
      started.workspaceId,
      {
        planSource: "local_index",
        fallbackReason: "测试残留干净 worktree 清理",
        repos: [{ alias: "svc-a", repoRoot: repoA, branch: "feat/retry-clean" }],
      },
      { registry, index },
    );

    // 1. 预先在目标目录挂载一个属同源仓的干净残留 worktree
    const residualWt = path.join(started.meta.rootDir, "svc-a");
    await runGitCmd(repoA, ["worktree", "add", "-b", "feat/old-stale", residualWt, "main"]);

    const res1 = await approveAndCommitPlan(
      api,
      settings,
      { workspaceId: started.workspaceId, expectedPlanVersion: 1 },
      { registry, index, projectBrowserDeps: registeredTestRepo(repoA) },
    );
    assert.equal(res1.accepted, true);
    const task1 = registry.activeBatchTasks.get(started.workspaceId);
    if (task1) await task1.promise;

    const state1 = await getPlanningState(api, { workspaceId: started.workspaceId }, { registry, index });
    assert.equal(state1.planningPhase, "ready", "干净残留 worktree 应被安全清理并成功完成建仓");

    // 2. 模拟另一个工作区存在未提交改动的脏残留 worktree -> 必须拒绝覆盖
    const startedDirty = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "验证脏残留 worktree 拦截" },
      { registry, index },
    );
    await waitForPlanningSessionSettled(registry, api, startedDirty.workspaceId, index);
    await submitPlanningProposal(
      api,
      settings,
      startedDirty.workspaceId,
      {
        planSource: "local_index",
        fallbackReason: "测试脏残留 worktree 拦截",
        repos: [{ alias: "svc-a", repoRoot: repoA, branch: "feat/retry-dirty" }],
      },
      { registry, index },
    );
    const dirtyWt = path.join(startedDirty.meta.rootDir, "svc-a");
    await runGitCmd(repoA, ["worktree", "add", "-b", "feat/old-dirty", dirtyWt, "main"]);
    await fs.writeFile(path.join(dirtyWt, "UNCOMMITTED.txt"), "dirty", "utf8");

    const res2 = await approveAndCommitPlan(
      api,
      settings,
      { workspaceId: startedDirty.workspaceId, expectedPlanVersion: 1 },
      { registry, index, projectBrowserDeps: registeredTestRepo(repoA) },
    );
    assert.equal(res2.accepted, true);
    const task2 = registry.activeBatchTasks.get(startedDirty.workspaceId);
    if (task2) await task2.promise;

    const state2 = await getPlanningState(api, { workspaceId: startedDirty.workspaceId }, { registry, index });
    assert.equal(state2.planningPhase, "failed");
    assert.match(state2.meta.batchProgress?.error ?? "", /\[DIRTY_RESIDUAL_WORKTREE\]/);
  });

  it("CR P1-1: 残留 worktree 含 .gitignore 忽略的 .env.local 时拒绝强删并保留磁盘文件", async () => {
    const tmp = await mkTmp("mra002-cr-p1-1-ignored-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const repoA = await createTempGitRepo(tmp, "svc-a");
    await fs.writeFile(path.join(repoA, ".gitignore"), ".env.local\n", "utf8");
    await runGitCmd(repoA, ["add", ".gitignore"]);
    await runGitCmd(repoA, ["commit", "-m", "chore: ignore .env.local"]);

    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const { api } = createMockPaseo();
    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "验证 ignored 本地文件保留保护" },
      { registry, index },
    );
    await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);

    await submitPlanningProposal(
      api,
      settings,
      started.workspaceId,
      {
        planSource: "local_index",
        fallbackReason: "测试 ignored 文件保留保护",
        repos: [{ alias: "svc-a", repoRoot: repoA, branch: "feat/retry-ignored-new" }],
      },
      { registry, index },
    );

    // 预先挂载旧分支 worktree 并写入被 .gitignore 忽略的 .env.local
    const residualWt = path.join(started.meta.rootDir, "svc-a");
    await runGitCmd(repoA, ["worktree", "add", "-b", "feat/old-branch", residualWt, "main"]);
    const envLocalPath = path.join(residualWt, ".env.local");
    await fs.writeFile(envLocalPath, "LOCAL_SECRET=keep-me\n", "utf8");

    const res = await approveAndCommitPlan(
      api,
      settings,
      { workspaceId: started.workspaceId, expectedPlanVersion: 1 },
      { registry, index, projectBrowserDeps: registeredTestRepo(repoA) },
    );
    assert.equal(res.accepted, true);
    const task = registry.activeBatchTasks.get(started.workspaceId);
    if (task) await task.promise;

    const state = await getPlanningState(api, { workspaceId: started.workspaceId }, { registry, index });
    assert.equal(state.planningPhase, "failed");
    assert.match(state.meta.batchProgress?.error ?? "", /\[DIRTY_RESIDUAL_WORKTREE\]/);

    const preserved = await fs.readFile(envLocalPath, "utf8");
    assert.equal(preserved, "LOCAL_SECRET=keep-me\n", ".env.local 必须保留在磁盘上不可被强删");
  });

  it("CR P1-2: 首个规划会话启动挂起时调用 retryPlanningSession 被拒绝且 agents.create 只调用 1 次", async () => {
    const tmp = await mkTmp("mra002-cr-p1-2-retry-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    let agentCreateCount = 0;
    let signalAgentCreateEntered!: () => void;
    const agentCreateEntered = new Promise<void>((resolve) => {
      signalAgentCreateEntered = resolve;
    });
    let releaseAgentCreate!: () => void;
    const agentGate = new Promise<void>((resolve) => {
      releaseAgentCreate = resolve;
    });

    const { api } = createMockPaseo();
    const origWsCreate = api.workspaces.create.bind(api.workspaces);
    (api.workspaces as { create: typeof api.workspaces.create }).create = async (opts) => {
      const handle = await origWsCreate(opts);
      const origCreate = handle.agents?.create;
      if (origCreate) {
        handle.agents!.create = async (agentOpts) => {
          agentCreateCount += 1;
          if (agentCreateCount === 1) {
            signalAgentCreateEntered();
            await agentGate;
          }
          return origCreate(agentOpts);
        };
      }
      return handle;
    };

    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "验证启动中重试拦截双建规划会话" },
      { registry, index },
    );
    assert.equal(started.planningSession.status, "creating");

    // 等待首个 agents.create 真正进入并挂起后再点击重试 -> 必须被拒绝且不会二次调用 agents.create
    await agentCreateEntered;
    await assert.rejects(
      () => retryPlanningSession(api, settings, { workspaceId: started.workspaceId, target: "planning" }, { registry, index }),
      /\[PLANNING_SESSION_CREATING\]/,
    );
    assert.equal(agentCreateCount, 1, "启动中重试被拦截后 agents.create 必须只调用 1 次");

    releaseAgentCreate();
    const settled = await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);
    assert.equal(settled.meta.planningSession?.status, "active");
    assert.equal(agentCreateCount, 1);
  });

  it("CR P1-3: 默认 branch-off 同名分支已挂载 worktree 后模拟服务重启，重试 approveAndCommitPlan 直接复用并完成 ready", async () => {
    const tmp = await mkTmp("mra002-cr-p1-3-reuse-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const repoA = await createTempGitRepo(tmp, "svc-a");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const { api, workspaces } = createMockPaseo();
    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "验证 branch-off 同名分支工作树重启复用" },
      { registry, index },
    );
    await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);

    const targetBranch = `feat/${started.meta.slug}`;
    await submitPlanningProposal(
      api,
      settings,
      started.workspaceId,
      {
        planSource: "local_index",
        fallbackReason: "测试 branch-off 重启复用",
        repos: [{ alias: "svc-a", repoRoot: repoA, branchMode: "branch-off", branch: targetBranch }],
      },
      { registry, index },
    );

    // 模拟上次建仓已把 feat/<slug>（branch-off）挂载于目标 worktree 后发生进程重启（meta.repos 为空，planningPhase=failed）
    const wtPath = path.join(started.meta.rootDir, "svc-a");
    await runGitCmd(repoA, ["worktree", "add", "-b", targetBranch, wtPath, "main"]);
    const wsRecord = workspaces.get(started.workspaceId)!;
    const prevMeta = wsRecord.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
    const restartedMeta: import("../shared/schema").MultiRepoMeta = {
      ...prevMeta,
      repos: [],
      planningPhase: "failed",
      batchProgress: {
        txnId: "crashed-txn",
        status: "failed",
        total: 1,
        completed: 0,
        steps: [{ alias: "svc-a", status: "failed", message: "daemon restarted" }],
        error: "daemon restarted",
        updatedAt: new Date().toISOString(),
      },
    };
    wsRecord.metadata = { ...wsRecord.metadata, multiRepo: restartedMeta };
    await fs.writeFile(path.join(started.meta.rootDir, ".multi-repo.json"), JSON.stringify(restartedMeta, null, 2), "utf8");

    // 模拟重启后全新注册表与索引实例再次触发 approveAndCommitPlan 重试
    const restartedRegistry = new AiSessionPlanningRegistry();
    const restartedIndex = new MultiRepoIndex();
    const retryRes = await approveAndCommitPlan(
      api,
      settings,
      { workspaceId: started.workspaceId, expectedPlanVersion: 1 },
      { registry: restartedRegistry, index: restartedIndex, projectBrowserDeps: registeredTestRepo(repoA) },
    );
    assert.equal(retryRes.accepted, true);
    const task = restartedRegistry.activeBatchTasks.get(started.workspaceId);
    if (task) await task.promise;

    const finalState = await getPlanningState(
      api,
      { workspaceId: started.workspaceId },
      { registry: restartedRegistry, index: restartedIndex },
    );
    assert.equal(finalState.planningPhase, "ready", "同名 branch-off 工作树应被干净复用并进入 ready");
    assert.equal(finalState.meta.repos.length, 1);
    assert.equal(finalState.meta.repos[0]?.branch, targetBranch);
    assert.equal(finalState.meta.repos[0]?.worktreePath, wtPath);
  });

  it("better-paseo-antigravity 沿用 Profile 自身 modeId（不再强降为 plan）、保留容器工具拦截且原地切换后可正常提交提案", async () => {
    const tmp = await mkTmp("mra002-better-agy-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const repoA = await createTempGitRepo(tmp, "svc-agy");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const base = createMockPaseo({
      projects: [{ projectId: "proj-agy", projectDisplayName: "svc-agy", projectRootPath: repoA }],
    });
    const betterAgyApi: AiSessionPlanningPaseoApi = {
      ...base.api,
      config: {
        async get() {
          return {
            config: {
              agentProfiles: [
                { id: "prof-better-agy", provider: "better-paseo-antigravity", model: "gemini-4-neon", modeId: "auto" },
              ],
            },
          };
        },
      },
      providers: {
        async listAvailable() {
          return {
            providers: [{ provider: "better-paseo-antigravity", available: true }],
            fetchedAt: new Date().toISOString(),
            requestId: "req-avail-better-agy",
          };
        },
        async listModes(provider: string) {
          return {
            provider,
            fetchedAt: new Date().toISOString(),
            requestId: "req-modes-better-agy",
            modes: [
              { id: "default", label: "Default" },
              { id: "auto", label: "Auto" },
              { id: "full-access", label: "Full Access" },
              { id: "accept-edits", label: "Accept Edits" },
              { id: "plan", label: "Plan" },
            ],
          };
        },
        async listModels(provider: string) {
          return {
            provider,
            fetchedAt: new Date().toISOString(),
            requestId: "req-models-better-agy",
            models: [{ provider, id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true, isSelectable: true }],
          };
        },
      },
    };

    const started = await startAiSessionPlanning(
      betterAgyApi,
      settings,
      { requirementText: "使用 better-paseo-antigravity 规划订单服务改造" },
      { registry, index },
    );
    await waitForPlanningSessionSettled(registry, betterAgyApi, started.workspaceId, index);

    const state = await getPlanningState(betterAgyApi, { workspaceId: started.workspaceId }, { registry, index });
    assert.equal(state.meta.planningSession?.status, "active");
    const planningAgentId = state.meta.planningSession?.agentId;
    assert.ok(planningAgentId);
    const createdRec = base.agents.get(planningAgentId)!;
    assert.equal(createdRec.title, "需求规划会话");
    assert.equal(createdRec.config?.provider, "better-paseo-antigravity/gemini-4-neon");
    assert.equal(createdRec.config?.modeId, "auto", "应直接沿用 Profile 自身 modeId，不再强降为 plan");

    const openHandler = createAgentOpenBeforeHandler(index, undefined, {
      readLatestSettings: async () => settings,
      planningRegistry: registry,
    });
    // 原地切 provider 后即使不再携带 role metadata/labels，仍应凭 planningSession.agentId 锁定只读
    const opened = await openHandler(
      {
        agentId: planningAgentId,
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "better-paseo-antigravity/gemini-4-neon",
        reason: "resume",
        purpose: "interactive",
        title: "Planning In-Place",
        background: false,
        tools: [],
        mcpServers: {},
        labels: {},
        metadata: {},
        env: { PASEO_MULTI_REPO_TARGET_CWD: "/should/be/stripped" },
      },
      betterAgyApi as never,
    );
    assert.ok(opened);
    const toolNames = opened.tools.map((t) => t.name);
    assert.ok(toolNames.includes("multi_repo_submit_plan"));
    assert.ok(!toolNames.includes("multi_repo_spawn_service_agent"));
    assert.equal(opened.env?.PASEO_MULTI_REPO_ROLE, "planning-readonly");
    assert.equal(opened.env?.PASEO_MULTI_REPO_TARGET_CWD, undefined);

    // 验证写工具直调被 [PLANNING_READONLY_FORBIDDEN] 拦截
    const leadOpened = await openHandler(
      {
        agentId: "lead-probe",
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "better-paseo-antigravity/gemini-4-neon",
        reason: "create",
        purpose: "interactive",
        title: "Lead Probe",
        background: false,
        tools: [],
        mcpServers: {},
        labels: { "paseo.multi-repo.role": "lead" },
        metadata: { multiRepoRole: "lead" },
        env: {},
      },
      betterAgyApi as never,
    );
    assert.ok(leadOpened);
    const spawnTool = leadOpened.tools.find((t) => t.name === "multi_repo_spawn_service_agent")!;
    const blockedRes = await spawnTool.execute(
      { repoAlias: "svc-agy", title: "Worker", prompt: "do work" },
      {
        agent: {
          id: planningAgentId,
          parentAgentId: null,
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "better-paseo-antigravity/gemini-4-neon",
          title: "Planning In-Place",
          background: false,
          metadata: {},
        },
        paseo: betterAgyApi as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(blockedRes.isError, true);
    assert.match(blockedRes.text ?? "", /\[PLANNING_READONLY_FORBIDDEN\]/);

    // 提交规划提案应正常放行
    const submitTool = opened.tools.find((t) => t.name === "multi_repo_submit_plan")!;
    const submitRes = await submitTool.execute(
      {
        summary: "better-paseo-antigravity 提交提案",
        planSource: "local_index",
        fallbackReason: "测试环境未挂载服务地图 MCP",
        repos: [
          {
            alias: "svc-agy",
            projectId: "proj-agy",
            repoRoot: repoA,
            branchMode: "branch-off",
            baseBranch: "main",
            branch: "feat/better-agy-plan",
          },
        ],
      },
      {
        agent: {
          id: planningAgentId,
          parentAgentId: null,
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "better-paseo-antigravity/gemini-4-neon",
          title: "Planning In-Place",
          background: false,
          metadata: {},
        },
        paseo: betterAgyApi as never,
        signal: new AbortController().signal,
      },
    );
    assert.ok(!submitRes.isError, submitRes.text);
    const updated = await getPlanningState(betterAgyApi, { workspaceId: started.workspaceId }, { registry, index });
    assert.equal(updated.planningPhase, "proposal_ready");
    assert.equal(updated.meta.planningSession?.agentId, planningAgentId);
  });

  it("context-handoff.from-agent 后继仍锁死只读门控、允许提交提案并幂等迁移 planningSession/devLeadSession 指针防断链", async () => {
    const tmp = await mkTmp("mra002-handoff-guard-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const repoA = await createTempGitRepo(tmp, "svc-handoff");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();
    const events: PlanningProgressEvent[] = [];
    const unsubscribe = registry.subscribe("ws-1", (ev) => events.push(ev));

    try {
      const { api, workspaces } = createMockPaseo({
        projects: [{ projectId: "proj-hf", projectDisplayName: "svc-handoff", projectRootPath: repoA }],
      });
      const started = await startAiSessionPlanning(
        api,
        settings,
        { requirementText: "验证 context-handoff 规划与 Lead 后继防断链" },
        { registry, index },
      );
      await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);
      const initialState = await getPlanningState(api, { workspaceId: started.workspaceId }, { registry, index });
      const origPlanningId = initialState.meta.planningSession?.agentId;
      const origCreatedAt = initialState.meta.planningSession?.createdAt;
      assert.ok(origPlanningId);
      assert.ok(origCreatedAt);

      const openHandler = createAgentOpenBeforeHandler(index, undefined, {
        readLatestSettings: async () => settings,
        planningRegistry: registry,
      });

      const leadProbe = await openHandler(
        {
          agentId: "lead-probe-tools",
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "codex/gpt-5.4",
          reason: "create",
          purpose: "interactive",
          title: "Lead Probe",
          background: false,
          tools: [],
          mcpServers: {},
          labels: { "paseo.multi-repo.role": "lead" },
          metadata: { multiRepoRole: "lead" },
          env: {},
        },
        api as never,
      );
      assert.ok(leadProbe);

      // 1) 未迁移动作前，携带 from-agent 的后继即使无 role 标记也必须被 4 个写工具全部硬拦截
      const successor1Id = "agent-planning-successor-1";
      const successor1Agent = {
        id: successor1Id,
        parentAgentId: null,
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "better-paseo-antigravity/gemini-4-neon",
        title: "Planning Successor 1",
        background: false,
        labels: { "context-handoff.from-agent": origPlanningId },
        metadata: {},
      } as unknown as PluginHookAgent;

      const writeChecks: Array<[string, Record<string, unknown>]> = [
        ["multi_repo_spawn_service_agent", { repoAlias: "svc-handoff", title: "W", prompt: "go" }],
        ["multi_repo_open_terminal", { repoAlias: "svc-handoff" }],
        ["multi_repo_attach_service", { projectId: "proj-hf", reason: "unauthorized attach" }],
        ["multi_repo_detach_service", { repoAlias: "svc-handoff", reason: "unauthorized detach" }],
      ];
      const probeTools = leadProbe.tools as ReadonlyArray<{
        name: string;
        execute: (
          input: Record<string, unknown>,
          ctx: { agent: PluginHookAgent; paseo: never; signal: AbortSignal },
        ) => Promise<{ isError?: boolean; text?: string }>;
      }>;
      for (const [toolName, input] of writeChecks) {
        const tool = probeTools.find((t) => t.name === toolName);
        assert.ok(tool, `缺少待校验工具 ${toolName}`);
        const res = await tool.execute(input, {
          agent: successor1Agent,
          paseo: api as never,
          signal: new AbortController().signal,
        });
        assert.equal(res.isError, true, `${toolName} 必须拦截规划交接后继`);
        assert.match(res.text ?? "", /\[PLANNING_READONLY_FORBIDDEN\]/, `${toolName} 应返回 PLANNING_READONLY_FORBIDDEN`);
      }

      // 2) 通过 multi_repo_submit_plan 提交提案应成功并同步将 planningSession.agentId 迁移到 successor-1
      const planningOpened1 = await openHandler(
        {
          agentId: origPlanningId,
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "codex/gpt-5.4",
          reason: "resume",
          purpose: "interactive",
          title: "Planning Orig",
          background: false,
          tools: [],
          mcpServers: {},
          labels: {},
          metadata: {},
          env: {},
        },
        api as never,
      );
      assert.ok(planningOpened1);
      const submitTool = planningOpened1.tools.find((t) => t.name === "multi_repo_submit_plan")!;
      const submitRes = await submitTool.execute(
        {
          summary: "后继会话提交规划提案",
          planSource: "local_index",
          fallbackReason: "测试环境未挂载服务地图 MCP",
          repos: [
            {
              alias: "svc-handoff",
              projectId: "proj-hf",
              repoRoot: repoA,
              branchMode: "branch-off",
              baseBranch: "main",
              branch: "feat/handoff-guard",
            },
          ],
        },
        { agent: successor1Agent, paseo: api as never, signal: new AbortController().signal },
      );
      assert.ok(!submitRes.isError, submitRes.text);

      const afterSubmit = await getPlanningState(api, { workspaceId: started.workspaceId }, { registry, index });
      assert.equal(afterSubmit.planningPhase, "proposal_ready");
      assert.equal(afterSubmit.meta.planningSession?.agentId, successor1Id);
      assert.equal(afterSubmit.meta.planningSession?.status, "active");
      assert.equal(afterSubmit.meta.planningSession?.createdAt, origCreatedAt);

      const diskAfterSubmit = JSON.parse(
        await fs.readFile(path.join(started.meta.rootDir, ".multi-repo.json"), "utf8"),
      ) as import("../shared/schema").MultiRepoMeta;
      assert.equal(diskAfterSubmit.planningSession?.agentId, successor1Id);
      assert.ok(
        events.some((ev) => ev.type === "session_updated" && ev.planningSession?.agentId === successor1Id),
        "迁移规划会话指针后应推送 session_updated 事件",
      );

      // 3) 再次发生 new-session 交接进入 agent.open.before（不带 role 标记）仍锁只读并异步迁移到 successor-2
      const successor2Id = "agent-planning-successor-2";
      const opened2 = await openHandler(
        {
          agentId: successor2Id,
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "better-paseo-antigravity/gemini-4-neon",
          reason: "create",
          purpose: "interactive",
          title: "Planning Successor 2",
          background: false,
          tools: [],
          mcpServers: {},
          labels: { "context-handoff.from-agent": successor1Id },
          metadata: {},
          env: { PASEO_MULTI_REPO_TARGET_CWD: "/should/be/stripped" },
        },
        api as never,
      );
      assert.ok(opened2);
      assert.equal(opened2.env?.PASEO_MULTI_REPO_ROLE, "planning-readonly");
      assert.ok(opened2.tools.some((t) => t.name === "multi_repo_submit_plan"));
      assert.ok(!opened2.tools.some((t) => t.name === "multi_repo_spawn_service_agent"));

      let migratedTo2 = false;
      for (let i = 0; i < 50; i += 1) {
        const cur = workspaces.get(started.workspaceId)?.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
        if (cur?.planningSession?.agentId === successor2Id) {
          migratedTo2 = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(migratedTo2, true, "agent.open.before 应异步幂等迁移 planningSession.agentId 至 successor-2");
      const afterOpen2 = workspaces.get(started.workspaceId)?.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
      assert.equal(afterOpen2.planningSession?.status, "active");
      assert.equal(afterOpen2.planningSession?.createdAt, origCreatedAt);

      // 4) 已归档 planningSession 不再锁死或迁移；devLeadSession 交接后继保留 Lead 工具并迁移 devLeadSession.agentId
      const origLeadId = "agent-lead-orig";
      const newLeadId = "agent-lead-successor";
      const wsRec = workspaces.get(started.workspaceId)!;
      const readyMeta: import("../shared/schema").MultiRepoMeta = {
        ...afterOpen2,
        planningPhase: "ready",
        planningSession: {
          ...afterOpen2.planningSession!,
          status: "archived",
          archivedAt: new Date().toISOString(),
        },
        devLeadSession: {
          agentId: origLeadId,
          status: "active",
        },
      };
      wsRec.metadata = { ...wsRec.metadata, multiRepo: readyMeta };
      index.set(started.workspaceId, readyMeta);

      const postArchiveOpened = await openHandler(
        {
          agentId: "agent-after-archive",
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "better-paseo-antigravity/gemini-4-neon",
          reason: "create",
          purpose: "interactive",
          title: "After Archive",
          background: false,
          tools: [],
          mcpServers: {},
          labels: { "context-handoff.from-agent": successor2Id },
          metadata: {},
          env: {},
        },
        api as never,
      );
      assert.ok(postArchiveOpened);
      assert.equal(postArchiveOpened.env?.PASEO_MULTI_REPO_ROLE, "lead");
      assert.equal(
        (workspaces.get(started.workspaceId)?.metadata.multiRepo as import("../shared/schema").MultiRepoMeta).planningSession?.agentId,
        successor2Id,
        "已归档 planningSession 不应再被改写",
      );

      const leadSuccessorOpened = await openHandler(
        {
          agentId: newLeadId,
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "better-paseo-antigravity/gemini-4-neon",
          reason: "create",
          purpose: "interactive",
          title: "Lead Successor",
          background: false,
          tools: [],
          mcpServers: {},
          labels: { "context-handoff.from-agent": origLeadId },
          metadata: {},
          env: {},
        },
        api as never,
      );
      assert.ok(leadSuccessorOpened);
      assert.equal(leadSuccessorOpened.env?.PASEO_MULTI_REPO_ROLE, "lead");

      let leadMigrated = false;
      for (let i = 0; i < 50; i += 1) {
        const cur = workspaces.get(started.workspaceId)?.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
        if (cur?.devLeadSession?.agentId === newLeadId) {
          leadMigrated = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(leadMigrated, true, "devLeadSession.agentId 应迁移至交接后继");
      const finalMeta = workspaces.get(started.workspaceId)?.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
      assert.equal(finalMeta.devLeadSession?.status, "active");
    } finally {
      unsubscribe();
    }
  });

  it("AI 建区沿用 full-access Profile（无 plan 模式也可启动）、回退 leadProfileId，且提示词放开非改源码操作", async () => {
    const tmp = await mkTmp("mra002-full-access-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const base = createMockPaseo({ onlyWritableModes: true });
    const fullAccessApi: AiSessionPlanningPaseoApi = {
      ...base.api,
      config: {
        async get() {
          return {
            config: {
              agentProfiles: [
                { id: "lead-primary", provider: "codex", model: "gpt-5.4", modeId: "full-access" },
              ],
            },
          };
        },
      },
      providers: {
        async listAvailable() {
          return {
            providers: [{ provider: "codex", available: true }],
            fetchedAt: new Date().toISOString(),
            requestId: "req-avail-fa",
          };
        },
        async listModes(provider: string) {
          return {
            provider,
            fetchedAt: new Date().toISOString(),
            requestId: "req-modes-fa",
            modes: [{ id: "full-access", label: "Full Access" }],
          };
        },
        async listModels(provider: string) {
          return {
            provider,
            fetchedAt: new Date().toISOString(),
            requestId: "req-models-fa",
            models: [{ provider, id: "gpt-5.4", label: "GPT-5.4", isDefault: true, isSelectable: true }],
          };
        },
      },
    };

    const settings: MultiRepoSettings = {
      ...DEFAULT_MULTI_REPO_SETTINGS,
      workspaceBaseDir: baseDir,
      ai: {
        ...DEFAULT_MULTI_REPO_SETTINGS.ai,
        plannerProfileId: null,
        leadProfileId: "lead-primary",
      },
    };

    const started = await startAiSessionPlanning(
      fullAccessApi,
      settings,
      { requirementText: "排查生产数据库慢查询并跟进工单" },
      { registry, index },
    );
    await waitForPlanningSessionSettled(registry, fullAccessApi, started.workspaceId, index);
    const state = await getPlanningState(fullAccessApi, { workspaceId: started.workspaceId }, { registry, index });
    assert.equal(state.meta.planningSession?.status, "active");
    const planningAgentId = state.meta.planningSession?.agentId!;
    const rec = base.agents.get(planningAgentId)!;
    assert.equal(rec.title, "需求规划会话");
    assert.equal(rec.config?.modeId, "full-access", "plannerProfileId 为空时应回退 leadProfileId 并透传 full-access");
    assert.equal(rec.labels?.["multiRepo.role"], "planning-readonly", "内部兼容角色标记应保持不变");

    const initPrompt = rec.sentMessages[0]!;
    assert.match(initPrompt, /需求规划与排查阶段/);
    assert.match(initPrompt, /运维\/外部项目管理工单/);
    assert.doesNotMatch(initPrompt, /严禁调用任何写操作工具/);
    assert.doesNotMatch(initPrompt, /建单\/改单/);

    const openHandler = createAgentOpenBeforeHandler(index, undefined, {
      readLatestSettings: async () => settings,
      planningRegistry: registry,
    });
    const opened = await openHandler(
      {
        agentId: planningAgentId,
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "codex/gpt-5.4",
        reason: "resume",
        purpose: "interactive",
        title: "需求规划会话",
        background: false,
        tools: [],
        mcpServers: {},
        labels: { "multiRepo.role": "planning-readonly" },
        metadata: { multiRepoRole: "planning-readonly" },
        env: {},
      },
      fullAccessApi as never,
    );
    assert.ok(opened);
    const sysPrompt = (opened.appendSystemPrompt ?? []).join("\n");
    assert.match(sysPrompt, /\[Multi-Repo Planning\]/);
    assert.match(sysPrompt, /提报运维工单或更新外部项目管理工单/);
    assert.doesNotMatch(sysPrompt, /严禁调用任何写操作工具/);
    assert.doesNotMatch(sysPrompt, /建单\/改单/);

    // 4 个多仓容器操作工具在未挂载子仓前仍拦截，但文案说明不限制非改业务源码操作
    const leadProbe = await openHandler(
      {
        agentId: "lead-probe-msg",
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "codex/gpt-5.4",
        reason: "create",
        purpose: "interactive",
        title: "Lead Probe",
        background: false,
        tools: [],
        mcpServers: {},
        labels: { "paseo.multi-repo.role": "lead" },
        metadata: { multiRepoRole: "lead" },
        env: {},
      },
      fullAccessApi as never,
    );
    const spawnTool = leadProbe!.tools.find((t) => t.name === "multi_repo_spawn_service_agent")!;
    const blockedRes = await spawnTool.execute(
      { repoAlias: "svc-x", title: "W", prompt: "go" },
      {
        agent: {
          id: planningAgentId,
          parentAgentId: null,
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "codex/gpt-5.4",
          title: "需求规划会话",
          background: false,
          metadata: { multiRepoRole: "planning-readonly" },
        },
        paseo: fullAccessApi as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(blockedRes.isError, true);
    assert.match(blockedRes.text ?? "", /\[PLANNING_READONLY_FORBIDDEN\]/);
    assert.match(blockedRes.text ?? "", /非改业务源码操作不受本限制/);
  });

  it("CR P1-3 (a): Worker/子仓 cwd/background/history/subagent/非聚合根会话绝不改写 devLeadSession 或 planningSession 指针", async () => {
    const tmp = await mkTmp("mra002-cr-p1-3-gates-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const outsideDir = path.join(tmp, "outside");
    await fs.mkdir(outsideDir, { recursive: true });
    const repoA = await createTempGitRepo(tmp, "svc-gate");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const { api, workspaces } = createMockPaseo({
      projects: [{ projectId: "proj-gate", projectDisplayName: "svc-gate", projectRootPath: repoA }],
    });
    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "验证 CR P1-3 角色门控与后台会话拦截" },
      { registry, index },
    );
    await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);

    const origLeadId = "agent-lead-orig";
    const origPlanningId = "agent-plan-orig";
    const subRepoPath = path.join(started.meta.rootDir, "svc-gate");
    await fs.mkdir(subRepoPath, { recursive: true });

    const wsRec = workspaces.get(started.workspaceId)!;
    const baseMeta: import("../shared/schema").MultiRepoMeta = {
      ...(wsRec.metadata.multiRepo as import("../shared/schema").MultiRepoMeta),
      planningPhase: "ready",
      repos: [
        {
          id: "repo-gate",
          projectId: "proj-gate",
          alias: "svc-gate",
          repoRoot: repoA,
          worktreePath: subRepoPath,
          baseBranch: "main",
          branch: "feat/gate",
        },
      ],
      planningSession: {
        agentId: origPlanningId,
        status: "active",
        createdAt: new Date().toISOString(),
      },
      devLeadSession: {
        agentId: origLeadId,
        status: "active",
      },
    };
    wsRec.metadata = { ...wsRec.metadata, multiRepo: baseMeta };
    index.set(started.workspaceId, baseMeta);

    let setMetadataCalls = 0;
    const origRef = api.workspaces.ref.bind(api.workspaces);
    const spyPaseo = {
      ...api,
      workspaces: {
        ...api.workspaces,
        ref(workspaceId: string) {
          const h = origRef(workspaceId);
          return {
            ...h,
            async setMetadata(patch: Record<string, unknown>) {
              setMetadataCalls += 1;
              return h.setMetadata(patch);
            },
          };
        },
      },
    };

    const openHandler = createAgentOpenBeforeHandler(index, undefined, {
      readLatestSettings: async () => settings,
      planningRegistry: registry,
    });

    const blockedDevLeadCases: Array<{ name: string; req: PluginSessionOpenRequest }> = [
      {
        name: "显式 service-worker",
        req: {
          agentId: "ag-worker-marked",
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "codex/gpt-5.4",
          reason: "create",
          purpose: "interactive",
          title: "Worker",
          background: false,
          tools: [],
          mcpServers: {},
          labels: { "paseo.multi-repo.role": "service-worker", "context-handoff.from-agent": origLeadId },
          metadata: { multiRepoRole: "service-worker" },
          env: {},
        },
      },
      {
        name: "子仓 cwd 会话",
        req: {
          agentId: "ag-sub-cwd",
          workspaceId: started.workspaceId,
          cwd: subRepoPath,
          provider: "codex/gpt-5.4",
          reason: "create",
          purpose: "interactive",
          title: "SubRepo",
          background: false,
          tools: [],
          mcpServers: {},
          labels: { "context-handoff.from-agent": origLeadId },
          metadata: {},
          env: {},
        },
      },
      {
        name: "background: true 会话",
        req: {
          agentId: "ag-bg",
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "codex/gpt-5.4",
          reason: "create",
          purpose: "interactive",
          title: "Bg",
          background: true,
          tools: [],
          mcpServers: {},
          labels: { "context-handoff.from-agent": origLeadId },
          metadata: {},
          env: {},
        },
      },
      {
        name: "purpose: history 会话",
        req: {
          agentId: "ag-history",
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "codex/gpt-5.4",
          reason: "resume",
          purpose: "history",
          title: "History",
          background: false,
          tools: [],
          mcpServers: {},
          labels: { "context-handoff.from-agent": origLeadId },
          metadata: {},
          env: {},
        },
      },
      {
        name: "paseo.session-role=subagent 会话",
        req: {
          agentId: "ag-subagent",
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "codex/gpt-5.4",
          reason: "create",
          purpose: "interactive",
          title: "Subagent",
          background: false,
          tools: [],
          mcpServers: {},
          labels: { "paseo.session-role": "subagent", "context-handoff.from-agent": origLeadId },
          metadata: {},
          env: {},
        },
      },
      {
        name: "非聚合根 cwd（未通过 Lead 归属认证）",
        req: {
          agentId: "ag-outside",
          workspaceId: started.workspaceId,
          cwd: outsideDir,
          provider: "codex/gpt-5.4",
          reason: "create",
          purpose: "interactive",
          title: "Outside",
          background: false,
          tools: [],
          mcpServers: {},
          labels: { "context-handoff.from-agent": origLeadId },
          metadata: {},
          env: {},
        },
      },
    ];

    for (const tc of blockedDevLeadCases) {
      await openHandler(tc.req, spyPaseo as never);
    }

    // 同步确认 planning 分支同样拦截 background/history/subagent
    const blockedPlanCases: Array<{
      agentId: string;
      background: boolean;
      purpose: "interactive" | "history";
      labels: Record<string, string>;
    }> = [
      { agentId: "ag-plan-bg", background: true, purpose: "interactive", labels: { "multiRepo.role": "planning-readonly", "context-handoff.from-agent": origPlanningId } },
      { agentId: "ag-plan-hist", background: false, purpose: "history", labels: { "context-handoff.from-agent": origPlanningId } },
      { agentId: "ag-plan-sub", background: false, purpose: "interactive", labels: { "paseo.session-role": "subagent", "context-handoff.from-agent": origPlanningId } },
    ];
    for (const extra of blockedPlanCases) {
      await openHandler(
        {
          agentId: extra.agentId,
          workspaceId: started.workspaceId,
          cwd: started.meta.rootDir,
          provider: "codex/gpt-5.4",
          reason: "create",
          purpose: extra.purpose,
          title: "Blocked Plan",
          background: extra.background,
          tools: [],
          mcpServers: {},
          labels: extra.labels,
          metadata: {},
          env: {},
        },
        spyPaseo as never,
      );
    }

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(setMetadataCalls, 0, "所有非授权/后台/历史/子 Agent 会话均不得触发 setMetadata");
    const afterBlocked = wsRec.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
    assert.equal(afterBlocked.devLeadSession?.agentId, origLeadId);
    assert.equal(afterBlocked.planningSession?.agentId, origPlanningId);

    // 当 planningSession 与 devLeadSession 指向同一 oldId 时，planning 分支仅迁移 planningSession
    const sharedOldId = "agent-shared-old";
    const sharedMeta: import("../shared/schema").MultiRepoMeta = {
      ...baseMeta,
      planningSession: { agentId: sharedOldId, status: "active", createdAt: new Date().toISOString() },
      devLeadSession: { agentId: sharedOldId, status: "active" },
    };
    wsRec.metadata = { ...wsRec.metadata, multiRepo: sharedMeta };
    index.set(started.workspaceId, sharedMeta);

    const waitForSessionEvent = (
      predicate: (ev: PlanningProgressEvent) => boolean,
      label: string,
      timeoutMs = 3000,
    ): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          unsub();
          reject(new Error(`等待 ${label} 超时 (${timeoutMs}ms)`));
        }, timeoutMs);
        const unsub = registry.subscribe(started.workspaceId, (ev) => {
          if (ev.type === "session_updated" && predicate(ev)) {
            clearTimeout(timer);
            unsub();
            resolve();
          }
        });
      });

    const planOnlyDone = waitForSessionEvent(
      (ev) => ev.planningSession?.agentId === "ag-plan-new-only",
      "planningSession 迁移至 ag-plan-new-only",
    );
    await openHandler(
      {
        agentId: "ag-plan-new-only",
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "codex/gpt-5.4",
        reason: "create",
        purpose: "interactive",
        title: "Plan New",
        background: false,
        tools: [],
        mcpServers: {},
        labels: { "multiRepo.role": "planning-readonly", "context-handoff.from-agent": sharedOldId },
        metadata: { multiRepoRole: "planning-readonly" },
        env: {},
      },
      spyPaseo as never,
    );
    await planOnlyDone;
    const afterPlanOnly = wsRec.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
    assert.equal(afterPlanOnly.planningSession?.agentId, "ag-plan-new-only");
    assert.equal(afterPlanOnly.devLeadSession?.agentId, sharedOldId, "planning 目标迁移绝不能顺带改写 devLeadSession");

    // 合法 Lead 交接（聚合根 cwd + interactive + background:false + 无 subagent）应正常迁移 devLeadSession
    const leadOkDone = waitForSessionEvent(
      (ev) => ev.devLeadSession?.agentId === "ag-lead-new-ok",
      "devLeadSession 迁移至 ag-lead-new-ok",
    );
    await openHandler(
      {
        agentId: "ag-lead-new-ok",
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "codex/gpt-5.4",
        reason: "create",
        purpose: "interactive",
        title: "Lead New",
        background: false,
        tools: [],
        mcpServers: {},
        labels: { "context-handoff.from-agent": sharedOldId },
        metadata: {},
        env: {},
      },
      spyPaseo as never,
    );
    await leadOkDone;
    const afterLeadOk = wsRec.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
    assert.equal(afterLeadOk.devLeadSession?.agentId, "ag-lead-new-ok", "通过 Lead 归属认证的合法交接会话应正常迁移 devLeadSession");
  });

  it("CR P1-3 (b): handle.refresh() 抛错或返回非法 metadata 且 handle.metadata 缺省时严禁回退旧 fallbackMeta 覆写并发变更", async () => {
    const tmp = await mkTmp("mra002-cr-p1-3-refresh-fail-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const repoA = await createTempGitRepo(tmp, "svc-fresh");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const { api, workspaces } = createMockPaseo({
      projects: [{ projectId: "proj-fresh", projectDisplayName: "svc-fresh", projectRootPath: repoA }],
    });
    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "验证 refresh 失败不拿旧 fallbackMeta 覆写并发 pendingPlan/repos" },
      { registry, index },
    );
    await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);

    const origLeadId = "agent-lead-stale";
    const wsRec = workspaces.get(started.workspaceId)!;
    const staleFallbackMeta: import("../shared/schema").MultiRepoMeta = {
      ...(wsRec.metadata.multiRepo as import("../shared/schema").MultiRepoMeta),
      planningPhase: "ready",
      repos: [],
      pendingPlan: undefined,
      planningSession: { agentId: "old-plan", status: "archived", archivedAt: new Date().toISOString() },
      devLeadSession: { agentId: origLeadId, status: "active" },
    };
    const concurrentMeta: import("../shared/schema").MultiRepoMeta = {
      ...staleFallbackMeta,
      repos: [
        {
          id: "repo-concurrent",
          projectId: "proj-fresh",
          alias: "svc-fresh",
          repoRoot: repoA,
          worktreePath: path.join(started.meta.rootDir, "svc-fresh"),
          baseBranch: "main",
          branch: "feat/concurrent",
        },
      ],
      pendingPlan: {
        planVersion: 2,
        summary: "并发提交的最新提案",
        warnings: [],
        repos: [
          {
            key: "svc-fresh",
            selected: true,
            serviceName: "svc-fresh",
            alias: "svc-fresh",
            sourceKind: "registered",
            projectId: "proj-fresh",
            repoRoot: repoA,
            gitUrl: null,
            branchMode: "branch-off",
            baseBranch: "main",
            branch: "feat/concurrent",
            reason: "并发写入",
            availableLocalBranches: [],
            availableRemoteBranches: [],
            occupiedByWorktrees: {},
            blockingIssues: [],
          },
        ],
        updatedAt: new Date().toISOString(),
      },
    };
    const mirrorPath = path.join(started.meta.rootDir, ".multi-repo.json");
    await fs.writeFile(mirrorPath, JSON.stringify(concurrentMeta, null, 2), "utf8");
    wsRec.metadata = { ...wsRec.metadata, multiRepo: concurrentMeta };
    // 索引故意保持过期 fallbackMeta，使 agent.open.before 命中缓存后以 staleFallbackMeta 触发迁移
    index.set(started.workspaceId, staleFallbackMeta);

    let setMetadataCalls = 0;
    let refreshMode: "throw" | "invalid" = "throw";
    let resolveRefreshCalled!: () => void;
    let refreshCalled = new Promise<void>((resolve) => {
      resolveRefreshCalled = resolve;
    });

    const failingPaseo = {
      ...api,
      workspaces: {
        ...api.workspaces,
        ref(workspaceId: string) {
          return {
            id: workspaceId,
            directory: started.meta.rootDir,
            metadata: {},
            async refresh() {
              resolveRefreshCalled();
              if (refreshMode === "throw") {
                throw new Error("simulated refresh outage");
              }
              return { metadata: { multiRepo: { invalid: true } } };
            },
            async setMetadata() {
              setMetadataCalls += 1;
            },
          };
        },
      },
    };

    const openHandler = createAgentOpenBeforeHandler(index, undefined, {
      readLatestSettings: async () => settings,
      planningRegistry: registry,
    });

    // 1) refresh() 抛错且 handle.metadata 缺省
    await openHandler(
      {
        agentId: "ag-lead-refresh-throw",
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "codex/gpt-5.4",
        reason: "create",
        purpose: "interactive",
        title: "Lead Throw",
        background: false,
        tools: [],
        mcpServers: {},
        labels: { "context-handoff.from-agent": origLeadId },
        metadata: {},
        env: {},
      },
      failingPaseo as never,
    );
    await refreshCalled;
    await new Promise((r) => setTimeout(r, 30));

    // 2) refresh() 返回非法 schema 且 handle.metadata 缺省
    refreshMode = "invalid";
    refreshCalled = new Promise<void>((resolve) => {
      resolveRefreshCalled = resolve;
    });
    await openHandler(
      {
        agentId: "ag-lead-refresh-invalid",
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "codex/gpt-5.4",
        reason: "create",
        purpose: "interactive",
        title: "Lead Invalid",
        background: false,
        tools: [],
        mcpServers: {},
        labels: { "context-handoff.from-agent": origLeadId },
        metadata: {},
        env: {},
      },
      failingPaseo as never,
    );
    await refreshCalled;
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(setMetadataCalls, 0, "refresh 失败或非法且 handle.metadata 缺省时严禁调用 setMetadata");
    const diskNow = JSON.parse(await fs.readFile(mirrorPath, "utf8")) as import("../shared/schema").MultiRepoMeta;
    assert.equal(diskNow.pendingPlan?.planVersion, 2, "磁盘 .multi-repo.json 的并发 pendingPlan 不得被旧 fallbackMeta 覆写");
    assert.equal(diskNow.repos.length, 1, "磁盘 .multi-repo.json 的并发 repos 不得被旧 fallbackMeta 清空");
    assert.equal(diskNow.devLeadSession?.agentId, origLeadId);

    // 3) 轻量桩对象（无 handle.refresh 方法）仍允许回退 index ?? fallbackMeta 完成迁移
    const stubWsMetadata: Record<string, unknown> = {};
    const stubPaseo = {
      ...api,
      workspaces: {
        ...api.workspaces,
        ref(workspaceId: string) {
          return {
            id: workspaceId,
            directory: started.meta.rootDir,
            metadata: {},
            async setMetadata(patch: Record<string, unknown>) {
              Object.assign(stubWsMetadata, patch);
            },
          };
        },
      },
    };
    index.set(started.workspaceId, concurrentMeta);
    const stubDone = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        unsub();
        reject(new Error("等待轻量桩 devLeadSession 迁移超时 (3000ms)"));
      }, 3000);
      const unsub = registry.subscribe(started.workspaceId, (ev) => {
        if (ev.type === "session_updated" && ev.devLeadSession?.agentId === "ag-lead-stub-ok") {
          clearTimeout(timer);
          unsub();
          resolve();
        }
      });
    });
    await openHandler(
      {
        agentId: "ag-lead-stub-ok",
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        provider: "codex/gpt-5.4",
        reason: "create",
        purpose: "interactive",
        title: "Lead Stub",
        background: false,
        tools: [],
        mcpServers: {},
        labels: { "context-handoff.from-agent": origLeadId },
        metadata: {},
        env: {},
      },
      stubPaseo as never,
    );
    await stubDone;
    assert.equal(
      (stubWsMetadata.multiRepo as import("../shared/schema").MultiRepoMeta).devLeadSession?.agentId,
      "ag-lead-stub-ok",
      "无 handle.refresh 的轻量桩对象应回退 ctx.index.get(workspaceId) ?? fallbackMeta",
    );
    assert.equal((stubWsMetadata.multiRepo as import("../shared/schema").MultiRepoMeta).pendingPlan?.planVersion, 2);
  });

  it("unlockPlanningSession: 0 仓解锁(proposal_ready/planning/failed)、脱敏 AGENTS.md、清理 handoff 元数据、幂等及负例/回滚", async () => {
    const tmp = await mkTmp("mra002-unlock-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const repoA = await createTempGitRepo(tmp, "svc-a");
    const settings = makeSettings(baseDir);

    // 1. proposal_ready 正常解锁 + 脱敏 AGENTS.md + handoff 链清理 + setMetadata 失败不回滚 + 幂等
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();
    const { api, agents, workspaces } = createMockPaseo();
    const clearedMetadataIds: string[] = [];
    const origRef = api.agents!.ref!.bind(api.agents);
    let failSetMetadata = false;
    api.agents!.ref = (agentId: string) => {
      const base = origRef(agentId);
      return {
        ...base,
        async setMetadata(patch: Record<string, unknown>) {
          if (failSetMetadata) throw new Error("setMetadata unavailable");
          if (patch.multiRepoRole === null) clearedMetadataIds.push(agentId);
        },
      };
    };
    const origList = api.agents!.list!.bind(api.agents);
    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "排查线上问题 token=SYNTHETIC_SECRET_123456" },
      { registry, index },
    );
    const settled = await waitForPlanningSessionSettled(registry, api, started.workspaceId, index);
    const origPlanAgentId = settled.meta.planningSession!.agentId!;
    agents.set("ag-handoff-succ", {
      id: "ag-handoff-succ",
      workspaceId: started.workspaceId,
      cwd: started.meta.rootDir,
      status: "idle",
      archivedAt: null,
      sentMessages: [],
      metadata: { multiRepoRole: "planning-readonly" },
      labels: { "context-handoff.from-agent": origPlanAgentId, "multiRepo.role": "planning-readonly" },
    });
    api.agents!.list = async (opts) => {
      const res = await origList(opts);
      const entries = [...(res.entries ?? [])];
      if (!entries.some((e) => ("agent" in e ? e.agent.id : e.id) === "ag-handoff-succ")) {
        entries.push({
          id: "ag-handoff-succ",
          workspaceId: started.workspaceId,
          metadata: { multiRepoRole: "planning-readonly" },
          labels: { "context-handoff.from-agent": origPlanAgentId, "multiRepo.role": "planning-readonly" },
        } as never);
      }
      return { ...res, entries, pageInfo: { hasMore: false, nextCursor: null } };
    };
    await submitPlanningProposal(
      api,
      settings,
      started.workspaceId,
      {
        summary: "提案摘要",
        planSource: "local_index",
        fallbackReason: "测试跳过拉仓解锁",
        repos: [{ alias: "svc-a", repoRoot: repoA, baseBranch: "main", branch: "feat/u" }],
      },
      { registry, index },
    );
    const emitted: PlanningProgressEvent[] = [];
    const unsub = registry.subscribe(started.workspaceId, (ev) => emitted.push(ev));
    const [res1, res2] = await Promise.all([
      unlockPlanningSession(api, settings, { workspaceId: started.workspaceId }, { registry, index }),
      unlockPlanningSession(api, settings, { workspaceId: started.workspaceId }, { registry, index }),
    ]);
    unsub();
    assert.equal(res1.unlocked, true);
    assert.equal(res2.unlocked, true);
    assert.equal(res1.planningPhase, "ready");
    assert.equal(res1.unlockedAgentId, origPlanAgentId);
    assert.equal(res1.meta.planningSession?.status, "unlocked");
    assert.equal(res1.meta.devLeadSession?.agentId, origPlanAgentId);
    assert.equal(res1.meta.devLeadSession?.status, "active");
    assert.ok(res1.meta.devLeadSession?.createdAt);
    assert.ok(clearedMetadataIds.includes(origPlanAgentId));
    assert.ok(clearedMetadataIds.includes("ag-handoff-succ"));
    assert.ok(emitted.some((ev) => ev.type === "completed" && ev.planningPhase === "ready"));
    const agentsMd = await fs.readFile(path.join(started.meta.rootDir, "AGENTS.md"), "utf8");
    assert.equal(agentsMd.includes("SYNTHETIC_SECRET_123456"), false);

    // 2. planning 与 failed 态解锁 + setMetadata 失败不回滚
    for (const targetPhase of ["planning", "failed"] as const) {
      const s = await startAiSessionPlanning(api, settings, { requirementText: `测试 ${targetPhase} 解锁` }, { registry, index });
      await waitForPlanningSessionSettled(registry, api, s.workspaceId, index);
      if (targetPhase === "failed") {
        const ws = workspaces.get(s.workspaceId)!;
        ws.metadata = { multiRepo: { ...(ws.metadata.multiRepo as object), planningPhase: "failed" } };
        index.delete(s.workspaceId);
      }
      failSetMetadata = true;
      const unlocked = await unlockPlanningSession(api, settings, { workspaceId: s.workspaceId }, { registry, index });
      failSetMetadata = false;
      assert.equal(unlocked.planningPhase, "ready");
      assert.equal(unlocked.meta.planningSession?.status, "unlocked");
    }

    // 3. BATCH_IN_PROGRESS / INVALID_PLANNING_PHASE / NON_EMPTY_WORKSPACE / ALREADY_READY 拒绝
    registry.activeBatchTasks.set(started.workspaceId, {
      txnId: "txn-block",
      workspaceId: started.workspaceId,
      abortController: new AbortController(),
      attempts: [],
      promise: Promise.resolve(),
    });
    await assert.rejects(
      () => unlockPlanningSession(api, settings, { workspaceId: started.workspaceId }, { registry, index }),
      /\[BATCH_IN_PROGRESS\]/,
    );
    registry.activeBatchTasks.delete(started.workspaceId);

    const negWs = await startAiSessionPlanning(api, settings, { requirementText: "负例校验" }, { registry, index });
    await waitForPlanningSessionSettled(registry, api, negWs.workspaceId, index);
    const wsRec = workspaces.get(negWs.workspaceId)!;
    const baseNegMeta = wsRec.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
    wsRec.metadata = { multiRepo: { ...baseNegMeta, planningPhase: "provisioning" } };
    await assert.rejects(
      () => unlockPlanningSession(api, settings, { workspaceId: negWs.workspaceId }, { registry, index }),
      /\[INVALID_PLANNING_PHASE\]/,
    );
    wsRec.metadata = {
      multiRepo: {
        ...baseNegMeta,
        planningPhase: "ready",
        repos: [{ id: "r1", projectId: "p1", alias: "svc-a", repoRoot: repoA, worktreePath: repoA, baseBranch: "main", branch: "feat/x" }],
      },
    };
    await assert.rejects(
      () => unlockPlanningSession(api, settings, { workspaceId: negWs.workspaceId }, { registry, index }),
      /\[NON_EMPTY_WORKSPACE\]/,
    );
    wsRec.metadata = { multiRepo: { ...baseNegMeta, planningPhase: "ready", planningSession: { agentId: "ag-other", status: "archived" } } };
    await assert.rejects(
      () => unlockPlanningSession(api, settings, { workspaceId: negWs.workspaceId }, { registry, index }),
      /\[ALREADY_READY\]/,
    );

    // 4. 双写失败回滚（磁盘镜像不得残留 ready）
    wsRec.metadata = { multiRepo: { ...baseNegMeta, planningPhase: "proposal_ready" } };
    const origWsRef = api.workspaces.ref.bind(api.workspaces);
    const rollbackApi: AiSessionPlanningPaseoApi = {
      ...api,
      workspaces: {
        ...api.workspaces,
        ref(id: string) {
          const h = origWsRef(id);
          return {
            ...h,
            async setMetadata() {
              throw new Error("metadata persist boom");
            },
          };
        },
      },
    };
    await assert.rejects(
      () => unlockPlanningSession(rollbackApi, settings, { workspaceId: negWs.workspaceId }, { registry, index }),
      /metadata persist boom/,
    );
    const diskAfterFail = JSON.parse(
      await fs.readFile(path.join(negWs.meta.rootDir, ".multi-repo.json"), "utf8"),
    ) as import("../shared/schema").MultiRepoMeta;
    assert.notEqual(diskAfterFail.planningSession?.status, "unlocked");
  });

  it("unlockPlanningSession: creating 态拒绝解锁；ready+unlocked 缺 agentId 时迟到回调回填并经 agent.open.before 放行", async () => {
    const tmp = await mkTmp("mra002-unlock-race-");
    const baseDir = path.join(tmp, "multi-workspaces");
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();
    const { api, workspaces } = createMockPaseo();

    let releaseCreate!: () => void;
    let createStarted!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const createEntered = new Promise<void>((resolve) => {
      createStarted = resolve;
    });
    const origWsCreate = api.workspaces.create.bind(api.workspaces);
    const gatedApi: AiSessionPlanningPaseoApi = {
      ...api,
      workspaces: {
        ...api.workspaces,
        async create(opts) {
          const h = await origWsCreate(opts);
          return {
            id: h.id,
            get directory() {
              return h.directory;
            },
            get metadata() {
              return h.metadata;
            },
            ...(h.refresh ? { refresh: () => h.refresh!() } : {}),
            setMetadata: (patch) => h.setMetadata(patch),
            ...(h.archive ? { archive: h.archive.bind(h) } : {}),
            agents: {
              async create(agentOpts) {
                createStarted();
                await createGate;
                if (!h.agents?.create) throw new Error("workspace handle missing agents.create");
                return h.agents.create(agentOpts);
              },
            },
          };
        },
      },
    };

    const emitted: PlanningProgressEvent[] = [];
    let resolveSessionUpdated!: (ev: PlanningProgressEvent) => void;
    const sessionUpdatedPromise = new Promise<PlanningProgressEvent>((resolve) => {
      resolveSessionUpdated = resolve;
    });

    const started = await startAiSessionPlanning(
      gatedApi,
      settings,
      { requirementText: "验证 creating 态解锁竞态与回填" },
      { registry, index },
    );
    const unsub = registry.subscribe(started.workspaceId, (ev) => {
      emitted.push(ev);
      if (ev.type === "session_updated") resolveSessionUpdated(ev);
    });
    await createEntered;

    // 1. 后台创建在途（activePlanningCreates）时拒绝解锁
    assert.equal(registry.activePlanningCreates.has(started.workspaceId), true);
    await assert.rejects(
      () => unlockPlanningSession(gatedApi, settings, { workspaceId: started.workspaceId }, { registry, index }),
      /\[PLANNING_SESSION_CREATING\]/,
    );

    // 2. 即使无在途标记，只要 meta 仍为 creating 且缺 agentId 同样拒绝解锁
    registry.activePlanningCreates.delete(started.workspaceId);
    await assert.rejects(
      () => unlockPlanningSession(gatedApi, settings, { workspaceId: started.workspaceId }, { registry, index }),
      /\[PLANNING_SESSION_CREATING\]/,
    );
    registry.activePlanningCreates.add(started.workspaceId);

    // 3. 模拟已进入 ready + unlocked 但规划会话 agentId 与 devLeadSession 均缺失，放行迟到后台回调
    const wsRec = workspaces.get(started.workspaceId)!;
    const missingIdMeta: import("../shared/schema").MultiRepoMeta = {
      ...(wsRec.metadata.multiRepo as import("../shared/schema").MultiRepoMeta),
      planningPhase: "ready",
      planningSession: { status: "unlocked" },
      devLeadSession: undefined,
    };
    wsRec.metadata = { multiRepo: missingIdMeta };
    await fs.writeFile(path.join(started.meta.rootDir, ".multi-repo.json"), JSON.stringify(missingIdMeta, null, 2), "utf8");
    index.set(started.workspaceId, missingIdMeta);

    releaseCreate();
    const updatedEvent = await sessionUpdatedPromise;
    unsub();

    const persisted = wsRec.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
    assert.ok(persisted.planningSession?.agentId, "迟到回调应回填 planningSession.agentId");
    assert.equal(persisted.planningSession?.status, "unlocked");
    assert.equal(persisted.devLeadSession?.agentId, persisted.planningSession?.agentId);
    assert.equal(persisted.devLeadSession?.status, "active");
    assert.equal(updatedEvent.planningSession?.agentId, persisted.planningSession?.agentId);
    assert.ok(emitted.some((ev) => ev.type === "session_updated"));

    // 4. 经 agent.open.before 复核（残留 planning-readonly 标签）必须放行进入 Ready Lead 态
    const openHook = createAgentOpenBeforeHandler(index);
    const openRes = await openHook(
      {
        agentId: persisted.planningSession!.agentId!,
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        tools: [],
        metadata: { multiRepoRole: "planning-readonly" },
        labels: { "multiRepo.role": "planning-readonly", "paseo.multi-repo.role": "planning-readonly" },
      } as unknown as PluginSessionOpenRequest,
      api as unknown as Parameters<typeof openHook>[1],
    );
    assert.ok(openRes);
    assert.equal(openRes.env?.PASEO_MULTI_REPO_ROLE, "lead");
    assert.match((openRes.appendSystemPrompt ?? []).join("\n"), /\[Multi-Repo Ready\]/);
    assert.doesNotMatch((openRes.appendSystemPrompt ?? []).join("\n"), /\[Multi-Repo Planning\]/);
  });

  it("Contract-2 approveAndCommitPlan: 勾选建单原子写 workspace.metadata（含扁平 external.*）与 agent.metadata，且 Lead Prompt 带单号与交付策略", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mra002-external-kickoff-"));
    tempDirs.push(tmp);
    const repoDir = await createTempGitRepo(tmp, "order-svc", "main");
    const baseDir = path.join(tmp, "multi-ws");

    const { api, workspaces, agents } = createMockPaseo({
      projects: [{ projectId: "proj-order", projectDisplayName: "order-svc", projectRootPath: repoDir }],
    });
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    let kickoffCreateCalls = 0;
    const mockKickoffClient: ExternalKickoffClient = {
      async recommendExternalProject() {
        return {
          available: true,
          recommendedProjectAlias: "acme-core",
          recommendedProjectName: "核心交易平台",
          confidence: "high",
          matchedRepos: ["order-svc"],
          availableProjects: [{ alias: "acme-core", name: "核心交易平台", matchedRepoCount: 1 }],
        };
      },
      async createParentForKickoff(input) {
        kickoffCreateCalls += 1;
        assert.equal(input.projectAlias, "acme-core");
        assert.equal(input.title, "订单结算增加优惠券叠加试算");
        assert.equal(input.deliveryStrategy, "local_cr_then_cloud_qa");
        assert.equal(input.devMode, "human");
        assert.equal(input.repos?.length, 1);
        return {
          issueId: "issue-uuid-1102",
          issueIdentifier: "PROJ-1102",
          projectAlias: "acme-core",
          projectName: "核心交易平台",
          workspaceId: input.workspaceId,
          devMode: "human",
          paseoAckPosted: true,
        };
      },
    };

    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "订单结算页增加优惠券叠加试算与风控拦截，涉及 order-svc 仓库" },
      { registry, index },
    );
    // 等待异步 planning 会话就绪
    for (let i = 0; i < 40 && !workspaces.get(started.workspaceId)?.metadata?.multiRepo; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 40));

    await submitPlanningProposal(
      api,
      settings,
      started.workspaceId,
      {
        summary: "优惠券叠加试算与风控拦截方案",
        planSource: "service_map",
        queriedTools: ["service_map_query"],
        repos: [
          {
            alias: "order-svc",
            projectId: "proj-order",
            repoRoot: repoDir,
            baseBranch: "main",
            branch: "feat/proj-1102-coupon",
            selected: true,
          },
        ],
      },
      { registry, index },
    );

    const committed = await approveAndCommitPlan(
      api,
      settings,
      {
        workspaceId: started.workspaceId,
        createExternalIssue: true,
        externalProjectAlias: "acme-core",
        externalIssueTitle: "订单结算增加优惠券叠加试算",
        deliveryStrategy: "local_cr_then_cloud_qa",
      },
      { registry, index, externalKickoffClient: mockKickoffClient },
    );

    assert.equal(kickoffCreateCalls, 1);
    assert.equal(committed.planningPhase, "provisioning");
    assert.equal(committed.meta.externalIssueId, "issue-uuid-1102");
    assert.equal(committed.meta.externalIssueIdentifier, "PROJ-1102");
    assert.equal(committed.meta.externalProjectAlias, "acme-core");
    assert.equal(committed.meta.externalDevMode, "human");
    assert.equal(committed.meta.deliveryStrategy, "local_cr_then_cloud_qa");

    // 校验 workspace.metadata 顶层扁平 external.* 键已原子回写
    const wsMeta = workspaces.get(started.workspaceId)!.metadata;
    assert.equal(wsMeta["external.issueId"], "issue-uuid-1102");
    assert.equal(wsMeta["external.issueIdentifier"], "PROJ-1102");
    assert.equal(wsMeta["external.projectAlias"], "acme-core");
    assert.equal(wsMeta["external.devMode"], "human");

    // 等待后台建仓完成并启动 Lead 会话
    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) await activeTask.promise;

    const leadAgent = [...agents.values()].find((a) => a.metadata?.multiRepoRole === "lead");
    assert.ok(leadAgent, "建仓完成后应启动开发 Lead 会话");
    assert.equal(leadAgent.metadata?.["external.issueId"], "issue-uuid-1102");
    assert.equal(leadAgent.metadata?.["external.issueIdentifier"], "PROJ-1102");
    assert.equal(leadAgent.metadata?.["external.projectAlias"], "acme-core");
    assert.equal(leadAgent.metadata?.["external.devMode"], "human");
    assert.ok(leadAgent.sentMessages.length >= 1);
    assert.match(leadAgent.sentMessages[0]!, /PROJ-1102/);
    assert.match(leadAgent.sentMessages[0]!, /local_cr_then_cloud_qa/);

    registry.disposeAll();
  });

  it("Contract-2 approveAndCommitPlan: 建单失败不切 provisioning 且不污染 batchProgress，允许重试或取消勾选继续", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mra002-external-fail-"));
    tempDirs.push(tmp);
    const repoDir = await createTempGitRepo(tmp, "order-svc", "main");
    const baseDir = path.join(tmp, "multi-ws");

    const { api, workspaces } = createMockPaseo({
      projects: [{ projectId: "proj-order", projectDisplayName: "order-svc", projectRootPath: repoDir }],
    });
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const failingKickoffClient: ExternalKickoffClient = {
      async recommendExternalProject() {
        return {
          available: false,
          recommendedProjectAlias: null,
          confidence: "none",
          matchedRepos: [],
          availableProjects: [],
          reason: "external tracker offline",
        };
      },
      async createParentForKickoff() {
        throw new ExternalKickoffError("EXTERNAL_KICKOFF_UNAVAILABLE", "外部项目管理桥接服务未启动", {
          unavailable: true,
        });
      },
    };

    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "外呼记录导出字段补全手机号脱敏" },
      { registry, index },
    );
    await new Promise((r) => setTimeout(r, 40));

    await submitPlanningProposal(
      api,
      settings,
      started.workspaceId,
      {
        summary: "手机号脱敏补全方案",
        planSource: "service_map",
        queriedTools: ["service_map_query"],
        repos: [
          {
            alias: "order-svc",
            projectId: "proj-order",
            repoRoot: repoDir,
            baseBranch: "main",
            branch: "feat/phone-mask",
            selected: true,
          },
        ],
      },
      { registry, index },
    );

    await assert.rejects(
      () =>
        approveAndCommitPlan(
          api,
          settings,
          {
            workspaceId: started.workspaceId,
            createExternalIssue: true,
            externalProjectAlias: "acme-core",
            externalIssueTitle: "手机号脱敏补全",
          },
          { registry, index, externalKickoffClient: failingKickoffClient },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ExternalKickoffError);
        assert.equal(err.code, "EXTERNAL_KICKOFF_UNAVAILABLE");
        return true;
      },
    );

    // 验证状态完全未污染：仍停在 proposal_ready，无 batchProgress，无 external.*
    const wsRec = workspaces.get(started.workspaceId)!;
    const metaAfterFail = wsRec.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
    assert.equal(metaAfterFail.planningPhase, "proposal_ready");
    assert.equal(metaAfterFail.batchProgress, undefined);
    assert.equal(metaAfterFail.externalIssueId, undefined);
    assert.equal(wsRec.metadata["external.issueId"], undefined);
    assert.equal(registry.activeBatchTasks.has(started.workspaceId), false);

    // 用户取消勾选建单后重试直接成功开工
    const retryOk = await approveAndCommitPlan(
      api,
      settings,
      {
        workspaceId: started.workspaceId,
        createExternalIssue: false,
        deliveryStrategy: "local_only",
      },
      { registry, index, externalKickoffClient: failingKickoffClient },
    );
    assert.equal(retryOk.planningPhase, "provisioning");
    assert.equal(retryOk.meta.deliveryStrategy, "local_only");
    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) await activeTask.promise;

    registry.disposeAll();
  });

  it("Contract-2 幂等与双路径一致：已有 externalIssueId 时 startAiSessionPlanning 同步写扁平键、approveAndCommitPlan 绝不重复建单，且 0 仓 unlock 不建单", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mra002-external-idem-"));
    tempDirs.push(tmp);
    const repoDir = await createTempGitRepo(tmp, "order-svc", "main");
    const baseDir = path.join(tmp, "multi-ws");

    const { api, workspaces, agents } = createMockPaseo({
      projects: [{ projectId: "proj-order", projectDisplayName: "order-svc", projectRootPath: repoDir }],
    });
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    let kickoffCreateCalls = 0;
    const spyKickoffClient: ExternalKickoffClient = {
      async recommendExternalProject() {
        return {
          available: true,
          recommendedProjectAlias: "acme-core",
          confidence: "high",
          matchedRepos: ["order-svc"],
          availableProjects: [{ alias: "acme-core", name: "核心交易平台", matchedRepoCount: 1 }],
        };
      },
      async createParentForKickoff() {
        kickoffCreateCalls += 1;
        throw new Error("不应被调用");
      },
    };

    // 路径 A：经 claim-bridge 传入已有 externalIssueId
    const started = await startAiSessionPlanning(
      api,
      settings,
      {
        requirementText: "支付回执 MQ 消费幂等重试补齐",
        externalIssueId: "issue-existing-1098",
        externalIssueIdentifier: "PROJ-1098",
        externalProjectAlias: "acme-core",
      },
      { registry, index },
    );
    await new Promise((r) => setTimeout(r, 40));

    // 校验 startAiSessionPlanning 已同步补写扁平 external.* 键到 workspace.metadata 与 planning agent.metadata
    const wsMeta = workspaces.get(started.workspaceId)!.metadata;
    assert.equal(wsMeta["external.issueId"], "issue-existing-1098");
    assert.equal(wsMeta["external.issueIdentifier"], "PROJ-1098");
    assert.equal(wsMeta["external.projectAlias"], "acme-core");
    assert.equal(wsMeta["external.devMode"], "human");

    const planAgent = [...agents.values()].find((a) => a.workspaceId === started.workspaceId);
    assert.ok(planAgent);
    assert.equal(planAgent.metadata?.["external.issueId"], "issue-existing-1098");
    assert.equal(planAgent.metadata?.["external.issueIdentifier"], "PROJ-1098");
    assert.equal(planAgent.metadata?.["external.projectAlias"], "acme-core");
    assert.equal(planAgent.metadata?.["external.devMode"], "human");

    await submitPlanningProposal(
      api,
      settings,
      started.workspaceId,
      {
        summary: "幂等重试改造",
        planSource: "service_map",
        queriedTools: ["service_map_query"],
        repos: [
          {
            alias: "order-svc",
            projectId: "proj-order",
            repoRoot: repoDir,
            baseBranch: "main",
            branch: "feat/proj-1098",
            selected: true,
          },
        ],
      },
      { registry, index },
    );

    // 即使传入 createExternalIssue: true 也必须幂等跳过建单
    await approveAndCommitPlan(
      api,
      settings,
      {
        workspaceId: started.workspaceId,
        createExternalIssue: true,
        externalProjectAlias: "acme-core",
        externalIssueTitle: "重复标题不应建单",
      },
      { registry, index, externalKickoffClient: spyKickoffClient },
    );
    assert.equal(kickoffCreateCalls, 0, "已有 externalIssueId 绝不得重复建单");

    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) await activeTask.promise;

    const leadAgent = [...agents.values()].find(
      (a) => a.workspaceId === started.workspaceId && a.metadata?.multiRepoRole === "lead",
    );
    assert.ok(leadAgent);
    assert.equal(leadAgent.metadata?.["external.issueId"], "issue-existing-1098");
    assert.equal(leadAgent.metadata?.["external.issueIdentifier"], "PROJ-1098");

    // 路径 B：0 仓模式走 unlockPlanningSession 绝不建单
    const zeroWs = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "纯咨询调研配置中心回滚机制" },
      { registry, index },
    );
    await new Promise((r) => setTimeout(r, 40));

    const unlocked = await unlockPlanningSession(
      api,
      settings,
      { workspaceId: zeroWs.workspaceId },
      { registry, index, externalKickoffClient: spyKickoffClient },
    );
    assert.equal(unlocked.unlocked, true);
    assert.equal(unlocked.planningPhase, "ready");
    assert.equal(unlocked.meta.externalIssueId, undefined);
    assert.equal(workspaces.get(zeroWs.workspaceId)!.metadata["external.issueId"], undefined);
    assert.equal(kickoffCreateCalls, 0, "0 仓 unlockPlanningSession 绝不得建单");

    registry.disposeAll();
  });

  it("CR P1-1: createParentForKickoff 成功后若本地 setMetadata 失败，重试同 planVersion 复用暂存零重复建单", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mra002-external-p1-1-"));
    tempDirs.push(tmp);
    const repoDir = await createTempGitRepo(tmp, "order-svc", "main");
    const baseDir = path.join(tmp, "multi-ws");

    const { api, workspaces, agents } = createMockPaseo({
      projects: [{ projectId: "proj-order", projectDisplayName: "order-svc", projectRootPath: repoDir }],
    });
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    let kickoffCreateCalls = 0;
    const seenIdempotencyKeys: string[] = [];
    const mockKickoffClient: ExternalKickoffClient = {
      async recommendExternalProject() {
        return {
          available: true,
          recommendedProjectAlias: "acme-core",
          confidence: "high",
          matchedRepos: ["order-svc"],
          availableProjects: [{ alias: "acme-core", name: "核心交易平台", matchedRepoCount: 1 }],
        };
      },
      async createParentForKickoff(input) {
        kickoffCreateCalls += 1;
        if (input.idempotencyKey) seenIdempotencyKeys.push(input.idempotencyKey);
        return {
          issueId: "issue-uuid-retry-once",
          issueIdentifier: "PROJ-1201",
          projectAlias: input.projectAlias,
          projectName: "核心交易平台",
          workspaceId: input.workspaceId,
          devMode: "human",
          paseoAckPosted: true,
        };
      },
    };

    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "结算前校验幂等重试与父单暂存复用" },
      { registry, index },
    );
    await new Promise((r) => setTimeout(r, 40));

    await submitPlanningProposal(
      api,
      settings,
      started.workspaceId,
      {
        summary: "结算幂等复用方案",
        planSource: "service_map",
        queriedTools: ["service_map_query"],
        repos: [
          {
            alias: "order-svc",
            projectId: "proj-order",
            repoRoot: repoDir,
            baseBranch: "main",
            branch: "feat/proj-1201-retry",
            selected: true,
          },
        ],
      },
      { registry, index },
    );

    // 注入一次本地 setMetadata 失败（发生在 createParentForKickoff 返回之后、提交 provisioning 之时）
    let failProvisioningSetMetaOnce = true;
    const origRef = api.workspaces.ref.bind(api.workspaces);
    const flakyApi = {
      ...api,
      workspaces: {
        ...api.workspaces,
        ref(workspaceId: string) {
          const handle = origRef(workspaceId);
          return {
            ...handle,
            async setMetadata(patch: Record<string, unknown>) {
              const nextMultiRepo = patch.multiRepo as { planningPhase?: string } | undefined;
              if (
                workspaceId === started.workspaceId &&
                failProvisioningSetMetaOnce &&
                nextMultiRepo?.planningPhase === "provisioning"
              ) {
                failProvisioningSetMetaOnce = false;
                throw new Error("模拟宿主 setMetadata 写入失败");
              }
              return handle.setMetadata(patch);
            },
          };
        },
      },
    };

    await assert.rejects(
      () =>
        approveAndCommitPlan(
          flakyApi,
          settings,
          {
            workspaceId: started.workspaceId,
            createExternalIssue: true,
            externalProjectAlias: "acme-core",
            externalIssueTitle: "结算幂等复用验证",
          },
          { registry, index, externalKickoffClient: mockKickoffClient },
        ),
      /模拟宿主 setMetadata 写入失败/,
    );

    assert.equal(kickoffCreateCalls, 1);
    assert.deepEqual(seenIdempotencyKeys, [`kickoff:${started.workspaceId}:v1`]);

    // 验证失败后本地工作区仍处于 proposal_ready 且未污染 external.*
    const wsAfterFail = workspaces.get(started.workspaceId)!;
    const metaAfterFail = wsAfterFail.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
    assert.equal(metaAfterFail.planningPhase, "proposal_ready");
    assert.equal(metaAfterFail.externalIssueId, undefined);
    assert.equal(wsAfterFail.metadata["external.issueId"], undefined);

    // 重试同一 planVersion：应命中待提交暂存直接复用父单，零二次调用 createParentForKickoff
    const retryOk = await approveAndCommitPlan(
      flakyApi,
      settings,
      {
        workspaceId: started.workspaceId,
        createExternalIssue: true,
        externalProjectAlias: "acme-core",
        externalIssueTitle: "结算幂等复用验证",
      },
      { registry, index, externalKickoffClient: mockKickoffClient },
    );

    assert.equal(kickoffCreateCalls, 1, "写盘失败后重试同 planVersion 严禁重复建单");
    assert.equal(retryOk.planningPhase, "provisioning");
    assert.equal(retryOk.meta.externalIssueId, "issue-uuid-retry-once");
    assert.equal(retryOk.meta.externalIssueIdentifier, "PROJ-1201");
    assert.equal(retryOk.meta.externalProjectAlias, "acme-core");

    const wsAfterRetry = workspaces.get(started.workspaceId)!;
    assert.equal(wsAfterRetry.metadata["external.issueId"], "issue-uuid-retry-once");
    assert.equal(wsAfterRetry.metadata["external.issueIdentifier"], "PROJ-1201");
    assert.equal(wsAfterRetry.metadata["external.projectAlias"], "acme-core");
    assert.equal(wsAfterRetry.metadata["external.devMode"], "human");

    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) await activeTask.promise;

    const leadAgent = [...agents.values()].find(
      (a) => a.workspaceId === started.workspaceId && a.metadata?.multiRepoRole === "lead",
    );
    assert.ok(leadAgent);
    assert.equal(leadAgent.metadata?.["external.issueId"], "issue-uuid-retry-once");
    assert.equal(leadAgent.metadata?.["external.issueIdentifier"], "PROJ-1201");

    registry.disposeAll();
  });

  it("R2 P1-1: 同 planVersion 写盘失败后重试改选 projectAlias 必须 fail-closed 报错且不进入 provisioning", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mra002-external-r2-p1-1-"));
    tempDirs.push(tmp);
    const repoDir = await createTempGitRepo(tmp, "order-svc", "main");
    const baseDir = path.join(tmp, "multi-ws");

    const { api, workspaces } = createMockPaseo({
      projects: [{ projectId: "proj-order", projectDisplayName: "order-svc", projectRootPath: repoDir }],
    });
    const settings = makeSettings(baseDir);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    let kickoffCreateCalls = 0;
    const mockKickoffClient: ExternalKickoffClient = {
      async recommendExternalProject() {
        return {
          available: true,
          recommendedProjectAlias: "acme-core",
          confidence: "high",
          matchedRepos: ["order-svc"],
          availableProjects: [
            { alias: "acme-core", name: "核心交易平台", matchedRepoCount: 1 },
            { alias: "ops", name: "平台问题排查", matchedRepoCount: 0 },
          ],
        };
      },
      async createParentForKickoff(input) {
        kickoffCreateCalls += 1;
        return {
          issueId: "issue-uuid-core-only",
          issueIdentifier: "PROJ-1202",
          projectAlias: input.projectAlias,
          projectName: "核心交易平台",
          workspaceId: input.workspaceId,
          devMode: "human",
          paseoAckPosted: true,
        };
      },
    };

    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "验证同提案版本跨项目重试拦截" },
      { registry, index },
    );
    await new Promise((r) => setTimeout(r, 40));

    await submitPlanningProposal(
      api,
      settings,
      started.workspaceId,
      {
        summary: "跨项目重试拦截方案",
        planSource: "service_map",
        queriedTools: ["service_map_query"],
        repos: [
          {
            alias: "order-svc",
            projectId: "proj-order",
            repoRoot: repoDir,
            baseBranch: "main",
            branch: "feat/proj-1202-conflict",
            selected: true,
          },
        ],
      },
      { registry, index },
    );

    let failProvisioningSetMetaOnce = true;
    const origRef = api.workspaces.ref.bind(api.workspaces);
    const flakyApi = {
      ...api,
      workspaces: {
        ...api.workspaces,
        ref(workspaceId: string) {
          const handle = origRef(workspaceId);
          return {
            ...handle,
            async setMetadata(patch: Record<string, unknown>) {
              const nextMultiRepo = patch.multiRepo as { planningPhase?: string } | undefined;
              if (
                workspaceId === started.workspaceId &&
                failProvisioningSetMetaOnce &&
                nextMultiRepo?.planningPhase === "provisioning"
              ) {
                failProvisioningSetMetaOnce = false;
                throw new Error("模拟宿主 setMetadata 写入失败");
              }
              return handle.setMetadata(patch);
            },
          };
        },
      },
    };

    await assert.rejects(
      () =>
        approveAndCommitPlan(
          flakyApi,
          settings,
          {
            workspaceId: started.workspaceId,
            createExternalIssue: true,
            externalProjectAlias: "acme-core",
            externalIssueTitle: "跨项目冲突验证",
          },
          { registry, index, externalKickoffClient: mockKickoffClient },
        ),
      /模拟宿主 setMetadata 写入失败/,
    );
    assert.equal(kickoffCreateCalls, 1);

    // 同一 planVersion 重试时改选 ops：必须拒绝复用 acme-core 父单并保持 proposal_ready
    await assert.rejects(
      () =>
        approveAndCommitPlan(
          flakyApi,
          settings,
          {
            workspaceId: started.workspaceId,
            createExternalIssue: true,
            externalProjectAlias: "ops",
            externalIssueTitle: "跨项目冲突验证",
          },
          { registry, index, externalKickoffClient: mockKickoffClient },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ExternalKickoffError);
        assert.equal(err.code, "EXTERNAL_KICKOFF_CREATE_FAILED");
        assert.equal(err.upstreamCode, "IDEMPOTENCY_CONFLICT");
        assert.match(err.message, /IDEMPOTENCY_CONFLICT/);
        assert.match(err.message, /acme-core/);
        assert.match(err.message, /ops/);
        return true;
      },
    );

    assert.equal(kickoffCreateCalls, 1, "跨项目重试绝不得重复建单");
    const wsAfterConflict = workspaces.get(started.workspaceId)!;
    const metaAfterConflict = wsAfterConflict.metadata.multiRepo as import("../shared/schema").MultiRepoMeta;
    assert.equal(metaAfterConflict.planningPhase, "proposal_ready");
    assert.equal(metaAfterConflict.externalIssueId, undefined);
    assert.equal(wsAfterConflict.metadata["external.issueId"], undefined);
    assert.equal(wsAfterConflict.metadata["external.projectAlias"], undefined);

    registry.disposeAll();
  });
});
