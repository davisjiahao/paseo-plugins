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
  watchPlanningProgress,
} from "../server/ai-session-planning";
import { MultiRepoIndex } from "../server/multi-repo-index";
import { detachRepo } from "../server/provisioner";
import { DEFAULT_MULTI_REPO_SETTINGS, type MultiRepoSettings, type PlanningProgressEvent } from "../shared/schema";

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

    // 2. 重试规划会话成功并选用 read-only 模式与 planning-readonly 标签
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
    assert.equal(agentRec.labels?.["multiRepo.role"], "planning-readonly");
    assert.equal(agentRec.config?.modeId, "read-only");
    assert.equal(agentRec.sentMessages.length, 1);
    assert.match(agentRec.sentMessages[0]!, /multi_repo_submit_plan/);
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

  it("abandonEmptyWorkspace 归档会话并清理空多仓目录", async () => {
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

    const dirExists = await fs
      .access(started.meta.rootDir)
      .then(() => true)
      .catch(() => false);
    assert.equal(dirExists, false);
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
      { repos: [{ alias: "svc-a", repoRoot: repoA, branch: "feat/concurrent-plan" }] },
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
      { repos: [{ alias: "svc-a", repoRoot: repoA, branch: "feat/retry-clean" }] },
      { registry, index },
    );

    // 1. 预先在目标目录挂载一个属同源仓的干净残留 worktree
    const residualWt = path.join(started.meta.rootDir, "svc-a");
    await runGitCmd(repoA, ["worktree", "add", "-b", "feat/old-stale", residualWt, "main"]);

    const res1 = await approveAndCommitPlan(
      api,
      settings,
      { workspaceId: started.workspaceId, expectedPlanVersion: 1 },
      { registry, index },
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
      { repos: [{ alias: "svc-a", repoRoot: repoA, branch: "feat/retry-dirty" }] },
      { registry, index },
    );
    const dirtyWt = path.join(startedDirty.meta.rootDir, "svc-a");
    await runGitCmd(repoA, ["worktree", "add", "-b", "feat/old-dirty", dirtyWt, "main"]);
    await fs.writeFile(path.join(dirtyWt, "UNCOMMITTED.txt"), "dirty", "utf8");

    const res2 = await approveAndCommitPlan(
      api,
      settings,
      { workspaceId: startedDirty.workspaceId, expectedPlanVersion: 1 },
      { registry, index },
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
      { repos: [{ alias: "svc-a", repoRoot: repoA, branch: "feat/retry-ignored-new" }] },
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
      { registry, index },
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
      { repos: [{ alias: "svc-a", repoRoot: repoA, branchMode: "branch-off", branch: targetBranch }] },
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
      { registry: restartedRegistry, index: restartedIndex },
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
});
