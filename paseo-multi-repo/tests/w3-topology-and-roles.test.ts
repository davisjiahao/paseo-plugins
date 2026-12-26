import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import type { PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { computeFailedBatchRepoIds, getBatchCommitEligibleRepos } from "../client/changes/changes-actions-model";
import { validateDraftPlanReposForCommit } from "../client/wizard/ai-workspace-model";
import { createAgentOpenBeforeHandler } from "../server/agent-bridge";
import {
  type AiSessionPlanningPaseoApi,
  AiSessionPlanningRegistry,
  approveAndCommitPlan,
  buildPlanningInitialPrompt,
  startAiSessionPlanning,
} from "../server/ai-session-planning";
import { executeBatchCommit, executeGitAction } from "../server/git-actions";
import { getWorkspaceSummary } from "../server/git-engine";
import { MultiRepoIndex } from "../server/multi-repo-index";
import { retryPendingMember } from "../server/pending-members";
import { hydrateWorkspacePlan } from "../server/plan-hydrator";
import {
  MULTI_REPO_AGENTS_FILENAME,
  MULTI_REPO_META_FILENAME,
  buildManagedAgentsMd,
  createMultiRepoWorkspace,
  isUnmodifiedManagedAgentsMd,
  isUnmodifiedManagedAgentsMdFile,
  preArchiveCheck,
} from "../server/provisioner";
import {
  DEFAULT_MULTI_REPO_SETTINGS,
  MultiRepoMetaSchema,
  ReleaseOrderSchema,
  RepoRoleSchema,
  RepoServiceMetaSchema,
  RequirementContextSchema,
  type MultiRepoSettings,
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

interface StoredWorkspace {
  id: string;
  title: string;
  directory: string;
  metadata: Record<string, unknown>;
}

function createMockPaseo(projects: Array<{ projectId: string; projectDisplayName: string; projectRootPath: string }>) {
  const workspaces = new Map<string, StoredWorkspace>();
  const sentMessages: string[] = [];
  let wsSeq = 0;
  let agentSeq = 0;

  const makeWsHandle = (ws: StoredWorkspace) => ({
    id: ws.id,
    get directory() {
      return ws.directory;
    },
    get metadata() {
      return ws.metadata;
    },
    async refresh() {
      return { workspaceDirectory: ws.directory, directory: ws.directory, metadata: ws.metadata };
    },
    async setMetadata(patch: Record<string, unknown>) {
      ws.metadata = { ...ws.metadata, ...patch };
    },
    async archive() {
      return { workspaceId: ws.id, error: null };
    },
    agents: {
      async create() {
        const id = `ag-${++agentSeq}`;
        return {
          id,
          async send(msg: string) {
            sentMessages.push(msg);
            return { ok: true };
          },
        };
      },
    },
  });

  const api: AiSessionPlanningPaseoApi = {
    projects: {
      async list() {
        return { projects: projects.map((p) => ({ ...p, projectKind: "git" as const })) };
      },
    },
    providers: {
      async listAvailable() {
        return {
          providers: [{ provider: "claude", available: true }],
          fetchedAt: "2026-12-21T00:00:00.000Z",
          requestId: "req-avail",
        };
      },
      async listModes(provider: string) {
        return {
          provider,
          modes: [{ id: "plan", label: "Plan" }],
          fetchedAt: "2026-12-21T00:00:00.000Z",
          requestId: "req-modes",
        };
      },
      async listModels(provider: string) {
        return {
          provider,
          models: [{ provider, id: "sonnet", label: "Sonnet", isDefault: true, isSelectable: true }],
          fetchedAt: "2026-12-21T00:00:00.000Z",
          requestId: "req-models",
        };
      },
    },
    workspaces: {
      async create(options) {
        const id = `ws-${++wsSeq}`;
        const ws: StoredWorkspace = {
          id,
          title: options.title ?? id,
          directory: options.source.kind === "directory" ? options.source.path : "",
          metadata: (options.metadata ?? {}) as Record<string, unknown>,
        };
        workspaces.set(id, ws);
        return makeWsHandle(ws);
      },
      ref(id: string) {
        const ws = workspaces.get(id);
        if (!ws) throw new Error(`Workspace not found: ${id}`);
        return makeWsHandle(ws);
      },
      async list() {
        return {
          entries: [...workspaces.values()].map((ws) => ({
            id: ws.id,
            directory: ws.directory,
            metadata: ws.metadata,
          })),
        };
      },
    },
    agents: {
      async list() {
        return { entries: [], pageInfo: { hasMore: false } };
      },
      ref() {
        return {
          async send(msg: string) {
            sentMessages.push(msg);
          },
          async archive() {},
          async refresh() {
            return null;
          },
        };
      },
    },
  };

  return { api, workspaces, sentMessages };
}

describe("W3: 服务地图引导、分级角色挂载、拓扑 AGENTS.md 与向后兼容", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("1. 旧版无 role/serviceMeta/externalIssueId 的 .multi-repo.json 解析与建区 100% 兼容", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "w3-compat-"));
    tempDirs.push(tmpRoot);
    const repoA = await createTempGitRepo(tmpRoot, "legacy-service", "main");
    const baseDir = path.join(tmpRoot, "workspaces");

    // 历史 .multi-repo.json 缺省全部 W3 新字段应零报错解析，且不注入多余字段
    const legacyRaw = {
      version: 1,
      kind: "multi-repo",
      slug: "legacy-ws",
      rootDir: path.join(baseDir, "legacy-ws"),
      repos: [
        {
          id: "r-1",
          projectId: "proj-legacy",
          alias: "legacy-service",
          repoRoot: repoA,
          worktreePath: path.join(baseDir, "legacy-ws", "legacy-service"),
          baseBranch: "main",
          branch: "feat/legacy",
        },
      ],
    };
    const parsedLegacy = MultiRepoMetaSchema.parse(legacyRaw);
    assert.equal(parsedLegacy.repos[0]?.role, undefined);
    assert.equal(parsedLegacy.repos[0]?.serviceMeta, undefined);
    assert.equal(parsedLegacy.externalIssueId, undefined);
    assert.equal(parsedLegacy.releaseOrder, undefined);
    assert.equal(parsedLegacy.mapSnapshotId, undefined);
    assert.equal(parsedLegacy.seedContext, undefined);

    // 常规建区路径仍按原有 branch-off / v1 AGENTS.md 工作
    const { api } = createMockPaseo([
      { projectId: "proj-legacy", projectDisplayName: "legacy-service", projectRootPath: repoA },
    ]);
    const created = await createMultiRepoWorkspace(
      api,
      { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: baseDir },
      {
        title: "Legacy WS",
        slug: "legacy-ws",
        repos: [
          {
            projectId: "proj-legacy",
            repoRoot: repoA,
            alias: "legacy-service",
            baseBranch: "main",
            branch: "feat/legacy",
          },
        ],
      },
      new MultiRepoIndex(),
    );
    const agentsMd = await fs.readFile(path.join(created.meta.rootDir, MULTI_REPO_AGENTS_FILENAME), "utf8");
    assert.equal(agentsMd, buildManagedAgentsMd());
    assert.equal(await runGitCmd(created.meta.repos[0]!.worktreePath, ["symbolic-ref", "--short", "HEAD"]), "feat/legacy");
  });

  it("2. buildPlanningInitialPrompt 与 planning-readonly 指令正确注入地图/本体指引与 seedContext 并脱敏凭据", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "w3-prompt-"));
    tempDirs.push(tmpRoot);
    const repoA = await createTempGitRepo(tmpRoot, "order-svc", "main");
    const { api } = createMockPaseo([
      { projectId: "proj-order", projectDisplayName: "order-svc", projectRootPath: repoA },
    ]);
    const settings: MultiRepoSettings = {
      ...DEFAULT_MULTI_REPO_SETTINGS,
      workspaceBaseDir: path.join(tmpRoot, "workspaces"),
    };

    const meta = MultiRepoMetaSchema.parse({
      version: 1,
      kind: "multi-repo",
      slug: "ins-888-plan",
      rootDir: path.join(tmpRoot, "workspaces", "ins-888-plan"),
      repos: [],
      planningOrigin: "ai-session",
      planningPhase: "planning",
      originalRequirementText: "调整保单承保接口字段，同步回归核保服务",
      externalIssueId: "issue-uuid-888",
      externalIssueIdentifier: "INS-888",
      externalProjectAlias: "insurance-core",
      mapSnapshotId: "snap-20261221",
      releaseOrder: ["order-svc", "underwriting-svc"],
      seedContext: {
        domain: "车险承保",
        projectResources: ["git:order-svc", "git:underwriting-svc"],
        prdSummary: "PRD 摘要含泄露令牌 Authorization: Bearer sk-secret-token-1234567890abcdef 与 ghp_123456789012345678901234567890123456",
      },
    });

    const prompt = await buildPlanningInitialPrompt(api, settings, meta);
    assert.match(prompt, /resolveWorkspaceBlueprint/);
    assert.match(prompt, /resolveOntologyEntity\(includeBlastRadius=true\)/);
    assert.match(prompt, /getServiceCard/);
    assert.match(prompt, /getBlastRadius/);
    assert.match(prompt, /resolveSymbolOwner/);
    assert.match(prompt, /listServiceAnomalies/);
    assert.match(prompt, /外部需求文档/);
    assert.match(prompt, /非修改业务源码的操作/);
    assert.doesNotMatch(prompt, /严禁调用任何写操作工具/);
    assert.match(prompt, /INS-888/);
    assert.match(prompt, /车险承保/);
    assert.match(prompt, /git:order-svc/);
    assert.match(prompt, /snap-20261221/);
    assert.match(prompt, /downstream-verify/);
    assert.doesNotMatch(prompt, /sk-secret-token-1234567890abcdef/);
    assert.doesNotMatch(prompt, /ghp_123456789012345678901234567890123456/);

    // 校验 agent-bridge 的 planning-readonly system prompt 同样注入只读护栏与服务地图指引
    // 预先写入内存索引，避免 mock workspaces.ref("ws-1") 因未建工作区抛出 Workspace not found
    const openIndex = new MultiRepoIndex();
    openIndex.set("ws-1", meta);
    const openHandler = createAgentOpenBeforeHandler(openIndex);
    const opened = await openHandler(
      {
        agentId: "ag-plan",
        provider: "claude",
        workspaceId: "ws-1",
        cwd: meta.rootDir,
        labels: { "multiRepo.role": "planning-readonly" },
        metadata: { multiRepoRole: "planning-readonly" },
        env: {},
        tools: [],
        mcpServers: {},
        appendSystemPrompt: [],
      } as unknown as PluginSessionOpenRequest,
      api as never,
    );
    assert.ok(opened);
    const sysPrompt = (opened.appendSystemPrompt ?? []).join("\n");
    assert.match(sysPrompt, /resolveWorkspaceBlueprint/);
    assert.match(sysPrompt, /\[Multi-Repo Planning\]/);
    assert.match(sysPrompt, /非修改业务源码的操作/);
    assert.doesNotMatch(sysPrompt, /严禁调用任何写操作工具/);
    assert.match(sysPrompt, /multi_repo_submit_plan/);
  });

  it("3. multi_repo_submit_plan 完整透传 role/serviceMeta/releaseOrder/mapSnapshotId 并校验边界负例", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "w3-submit-"));
    tempDirs.push(tmpRoot);
    const repoWrite = await createTempGitRepo(tmpRoot, "policy-svc", "main");
    const repoRef = await createTempGitRepo(tmpRoot, "contract-idl", "main");
    const baseDir = path.join(tmpRoot, "workspaces");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: baseDir };
    const { api } = createMockPaseo([
      { projectId: "proj-policy", projectDisplayName: "policy-svc", projectRootPath: repoWrite },
      { projectId: "proj-idl", projectDisplayName: "contract-idl", projectRootPath: repoRef },
    ]);
    const index = new MultiRepoIndex();
    const registry = new AiSessionPlanningRegistry();

    const started = await startAiSessionPlanning(
      api,
      settings,
      {
        requirementText: "新增保单折扣字段并对齐 IDL 契约",
        slug: "ins-901-discount",
        externalIssueId: "uuid-901",
        externalIssueIdentifier: "INS-901",
        externalProjectAlias: "insurance-core",
        seedContext: { domain: "寿险", projectResources: ["policy-svc", "contract-idl"] },
      },
      { index, registry },
    );
    assert.equal(started.meta.externalIssueIdentifier, "INS-901");
    assert.equal(started.meta.seedContext?.domain, "寿险");

    const openHandler = createAgentOpenBeforeHandler(index, undefined, {
      planningRegistry: registry,
      readLatestSettings: async () => settings,
    });
    const opened = await openHandler(
      {
        agentId: "ag-plan",
        provider: "claude",
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        labels: { "multiRepo.role": "planning-readonly" },
        metadata: { multiRepoRole: "planning-readonly" },
        env: {},
        tools: [],
        mcpServers: {},
        appendSystemPrompt: [],
      } as unknown as PluginSessionOpenRequest,
      api as never,
    );
    const submitTool = opened!.tools.find((t) => t.name === "multi_repo_submit_plan")!;
    assert.ok(submitTool);

    // 负例校验：超界 ownedResources / releaseOrder / 非法 role 应被 Schema 拒绝
    assert.equal(RepoRoleSchema.safeParse("admin").success, false);
    assert.equal(
      RepoServiceMetaSchema.safeParse({ ownedResources: Array.from({ length: 21 }, (_, i) => `res-${i}`) }).success,
      false,
    );
    assert.equal(
      ReleaseOrderSchema.safeParse(Array.from({ length: 51 }, (_, i) => `svc-${i}`)).success,
      false,
    );

    // 正例调用 multi_repo_submit_plan
    const toolRes = await submitTool.execute(
      {
        summary: "主写 policy-svc，只读参考 contract-idl",
        planSource: "hybrid",
        queriedTools: ["resolveWorkspaceBlueprint", "getServiceCard"],
        releaseOrder: ["policy-svc"],
        mapSnapshotId: "map-snap-901",
        repos: [
          {
            alias: "policy-svc",
            projectId: "proj-policy",
            repoRoot: repoWrite,
            baseBranch: "main",
            branch: "feat/ins-901",
            role: "write",
            reason: "写主权服务，需修改折扣计算逻辑",
            serviceMeta: {
              serviceCode: "ins-policy-svc",
              serviceNamespace: "ins.policy.prod",
              owner: "alice",
              domain: "寿险",
              ownedResources: ["table:t_policy_discount"],
              upstream: ["contract-idl"],
              downstream: ["billing-svc"],
              openAnomalyCount: 2,
            },
          },
          {
            alias: "contract-idl",
            projectId: "proj-idl",
            repoRoot: repoRef,
            baseBranch: "main",
            role: "reference",
            reason: "仅参考上游协议契约",
            serviceMeta: {
              serviceCode: "ins-contract-idl",
              serviceNamespace: "ins.idl.prod",
            },
          },
        ],
      },
      {
        agent: { id: "ag-plan", workspaceId: started.workspaceId } as PluginHookAgent,
        paseo: api as never,
        signal: new AbortController().signal,
      },
    );
    assert.notEqual(toolRes.isError, true);

    // 验证双写持久化（metadata.multiRepo + .multi-repo.json）完整保留全部字段且参考仓未强造 feat/ 分支
    const mirrorJson = JSON.parse(
      await fs.readFile(path.join(started.meta.rootDir, MULTI_REPO_META_FILENAME), "utf8"),
    );
    const persisted = MultiRepoMetaSchema.parse(mirrorJson);
    assert.equal(persisted.planningPhase, "proposal_ready");
    assert.equal(persisted.externalIssueIdentifier, "INS-901");
    assert.equal(persisted.mapSnapshotId, "map-snap-901");
    assert.deepEqual(persisted.releaseOrder, ["policy-svc"]);
    assert.equal(persisted.pendingPlan?.mapSnapshotId, "map-snap-901");
    assert.deepEqual(persisted.pendingPlan?.releaseOrder, ["policy-svc"]);

    const writePlanRepo = persisted.pendingPlan?.repos.find((r) => r.alias === "policy-svc");
    const refPlanRepo = persisted.pendingPlan?.repos.find((r) => r.alias === "contract-idl");
    assert.equal(writePlanRepo?.role, "write");
    assert.equal(writePlanRepo?.serviceMeta?.serviceCode, "ins-policy-svc");
    assert.equal(writePlanRepo?.serviceMeta?.openAnomalyCount, 2);
    assert.equal(refPlanRepo?.role, "reference");
    assert.equal(refPlanRepo?.branch, "main");
    assert.equal(refPlanRepo?.blockingIssues.length, 0);

    // 前端提交前校验对空 branch 的 reference 仓放行
    assert.equal(
      validateDraftPlanReposForCommit([{ ...refPlanRepo!, branch: "" }]).valid,
      true,
    );
  });

  it("4. role === reference 真实执行 git worktree add --detach 不建特性分支，且 preArchiveCheck/summary/batchCommit 安全", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "w3-ref-mount-"));
    tempDirs.push(tmpRoot);
    const repoWrite = await createTempGitRepo(tmpRoot, "claim-svc", "main");
    const repoRef = await createTempGitRepo(tmpRoot, "shared-idl", "main");
    const baseDir = path.join(tmpRoot, "workspaces");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: baseDir };
    const { api } = createMockPaseo([
      { projectId: "proj-claim", projectDisplayName: "claim-svc", projectRootPath: repoWrite },
      { projectId: "proj-idl", projectDisplayName: "shared-idl", projectRootPath: repoRef },
    ]);
    const index = new MultiRepoIndex();
    const registry = new AiSessionPlanningRegistry();

    const started = await startAiSessionPlanning(
      api,
      settings,
      {
        requirementText: "理赔服务新增字段，参考 shared-idl 契约定义",
        slug: "ins-902-claim",
        externalIssueIdentifier: "INS-902",
      },
      { index, registry },
    );

    const openHandler = createAgentOpenBeforeHandler(index, undefined, {
      planningRegistry: registry,
      readLatestSettings: async () => settings,
    });
    const opened = await openHandler(
      {
        agentId: "ag-plan",
        provider: "claude",
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        labels: { "multiRepo.role": "planning-readonly" },
        metadata: { multiRepoRole: "planning-readonly" },
        env: {},
        tools: [],
        mcpServers: {},
        appendSystemPrompt: [],
      } as unknown as PluginSessionOpenRequest,
      api as never,
    );
    const submitTool = opened!.tools.find((t) => t.name === "multi_repo_submit_plan")!;
    await submitTool.execute(
      {
        summary: "理赔写主权 + IDL 只读参考",
        planSource: "service_map",
        queriedTools: ["resolveWorkspaceBlueprint"],
        releaseOrder: ["claim-svc"],
        mapSnapshotId: "snap-902",
        repos: [
          {
            alias: "claim-svc",
            projectId: "proj-claim",
            repoRoot: repoWrite,
            baseBranch: "main",
            branch: "feat/ins-902",
            role: "write",
            serviceMeta: { serviceCode: "ins-claim", serviceNamespace: "ins.claim.prod", ownedResources: ["t_claim"] },
          },
          {
            alias: "shared-idl",
            projectId: "proj-idl",
            repoRoot: repoRef,
            baseBranch: "main",
            role: "reference",
            serviceMeta: { serviceCode: "ins-idl", upstream: [], downstream: ["ins-claim"] },
          },
        ],
      },
      {
        agent: { id: "ag-plan", workspaceId: started.workspaceId } as PluginHookAgent,
        paseo: api as never,
        signal: new AbortController().signal,
      },
    );

    await approveAndCommitPlan(api, settings, { workspaceId: started.workspaceId }, { index, registry });
    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) await activeTask.promise;

    const mirrorAfter = MultiRepoMetaSchema.parse(
      JSON.parse(await fs.readFile(path.join(started.meta.rootDir, MULTI_REPO_META_FILENAME), "utf8")),
    );
    assert.equal(mirrorAfter.planningPhase, "ready");
    const writeBinding = mirrorAfter.repos.find((r) => r.alias === "claim-svc")!;
    const refBinding = mirrorAfter.repos.find((r) => r.alias === "shared-idl")!;
    assert.equal(writeBinding.role, "write");
    assert.equal(refBinding.role, "reference");

    // 4a. write 仓建了特性分支；reference 仓真实为 detached HEAD 且源仓没有任何新特性分支！
    assert.equal(await runGitCmd(writeBinding.worktreePath, ["symbolic-ref", "--short", "HEAD"]), "feat/ins-902");
    await assert.rejects(() => runGitCmd(refBinding.worktreePath, ["symbolic-ref", "--short", "HEAD"]));
    const refHeadSha = await runGitCmd(refBinding.worktreePath, ["rev-parse", "HEAD"]);
    const refMainSha = await runGitCmd(repoRef, ["rev-parse", "refs/heads/main"]);
    assert.equal(refHeadSha, refMainSha);
    const refBranches = (await runGitCmd(repoRef, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]))
      .split("\n")
      .filter(Boolean);
    assert.deepEqual(refBranches, ["main"], "只读参考仓绝不能在源仓创建任何特性分支");

    // 4b. preArchiveCheck 对 detached HEAD 参考仓必须判安全，不误报未合并或孤立提交阻断归档
    const archiveCheck = await preArchiveCheck(api, started.workspaceId, { baseDir });
    assert.equal(archiveCheck.allSafe, true);
    const refArchive = archiveCheck.repos.find((r) => r.alias === "shared-idl")!;
    assert.equal(refArchive.detachedHead, true);
    assert.equal(refArchive.unreachableCommit, false);
    assert.equal(refArchive.safeToRemove, true);

    // 4c. getWorkspaceSummary 零崩溃且正确返回 detached@<sha> 与 role
    const summary = await getWorkspaceSummary(api, started.workspaceId);
    const refSummary = summary.repos.find((r) => r.alias === "shared-idl")!;
    assert.equal(refSummary.role, "reference");
    assert.match(refSummary.branch, /^detached@[0-9a-f]{7}/);
    assert.equal(refSummary.unpushedCount, 0);

    // 4d. executeBatchCommit 安全跳过只读参考仓（即使参考仓被人为暂存了改动，绝不在 detached HEAD 提交）
    await fs.writeFile(path.join(writeBinding.worktreePath, "feature.txt"), "ok\n", "utf8");
    await runGitCmd(writeBinding.worktreePath, ["add", "feature.txt"]);
    await fs.writeFile(path.join(refBinding.worktreePath, "oops.txt"), "should not commit\n", "utf8");
    await runGitCmd(refBinding.worktreePath, ["add", "oops.txt"]);

    const batchRes = await executeBatchCommit(
      api,
      {
        workspaceId: started.workspaceId,
        message: "feat: ins-902",
        repoIds: [writeBinding.id, refBinding.id],
      },
      { baseDir },
    );
    assert.equal(batchRes.succeededCount, 1);
    assert.equal(batchRes.failedCount, 1);
    assert.equal(batchRes.results[0]?.alias, "claim-svc");
    assert.equal(batchRes.results[0]?.ok, true);
    assert.equal(batchRes.results[1]?.alias, "shared-idl");
    assert.equal(batchRes.results[1]?.ok, false);
    assert.equal(batchRes.results[1]?.skipped, true);
    assert.match(batchRes.results[1]?.error ?? "", /只读契约参考仓/);
    assert.equal(await runGitCmd(refBinding.worktreePath, ["rev-parse", "HEAD"]), refMainSha);

    // 客户端候选仓过滤器也自动排除 reference 仓
    const eligible = getBatchCommitEligibleRepos([
      {
        repoId: writeBinding.id,
        alias: "claim-svc",
        branch: "feat/ins-902",
        baseBranch: "main",
        staged: [{ path: "a.ts", oldPath: null, status: "added", additions: 1, deletions: 0, isBinary: false }],
        unstaged: [],
        commits: [],
        fingerprint: "f1",
        error: null,
        role: "write",
      },
      {
        repoId: refBinding.id,
        alias: "shared-idl",
        branch: "detached@1234567",
        baseBranch: "main",
        staged: [{ path: "b.ts", oldPath: null, status: "added", additions: 1, deletions: 0, isBinary: false }],
        unstaged: [],
        commits: [],
        fingerprint: "f2",
        error: null,
        role: "reference",
      },
    ]);
    assert.deepEqual(
      eligible.map((r) => r.alias),
      ["claim-svc"],
    );

    // 4e. 校验后台建仓落盘的拓扑增强版 AGENTS.md 与 v2 流式 SHA-256 校验通过
    const agentsPath = path.join(started.meta.rootDir, MULTI_REPO_AGENTS_FILENAME);
    const agentsContent = await fs.readFile(agentsPath, "utf8");
    assert.equal(await isUnmodifiedManagedAgentsMdFile(agentsPath), true);
    assert.match(agentsContent, /INS-902/);
    assert.match(agentsContent, /snap-902/);
    assert.match(agentsContent, /只读契约参考仓（detached HEAD），严禁修改或提交代码/);
  });

  it("5. buildManagedAgentsMd 输出完整拓扑与只读警示，空字段不渲染脏占位符且通过 v2 SHA-256 校验", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "w3-agents-"));
    tempDirs.push(tmpRoot);

    const richCtx = RequirementContextSchema.parse({
      version: 1,
      createdAt: "2026-12-21T03:00:00.000Z",
      requirementText: "跨服务升级保单接口",
      requirementSummary: "修改主写仓并回归下游",
      externalRefs: [],
      externalIssueIdentifier: "INS-999",
      externalProjectAlias: "crm-cn",
      mapSnapshotId: "snap-999",
      releaseOrder: ["core-svc", "downstream-svc"],
      repos: [
        {
          alias: "core-svc",
          serviceName: "core-svc",
          branchMode: "branch-off",
          baseBranch: "main",
          branch: "feat/ins-999",
          reason: "主写服务",
          role: "write",
          serviceMeta: {
            serviceCode: "svc-core",
            serviceNamespace: "ins.core.prod",
            ownedResources: ["mysql:t_order", "redis:order_cache"],
            upstream: ["idl-repo"],
            downstream: ["downstream-svc"],
            openAnomalyCount: 3,
          },
        },
        {
          alias: "idl-repo",
          serviceName: "idl-repo",
          branchMode: "branch-off",
          baseBranch: "main",
          branch: "main",
          reason: "上游协议参考",
          role: "reference",
        },
        {
          alias: "downstream-svc",
          serviceName: "downstream-svc",
          branchMode: "branch-off",
          baseBranch: "main",
          branch: "feat/ins-999",
          reason: "下游回归",
          role: "downstream-verify",
          serviceMeta: {
            serviceCode: "svc-down",
          },
        },
      ],
    });

    const md = buildManagedAgentsMd(richCtx);
    assert.equal(isUnmodifiedManagedAgentsMd(md), true);
    assert.match(md, /^<!-- paseo-multi-repo-managed:v2 sha256=[0-9a-f]{64} -->/);
    assert.match(md, /关联外部工单：`INS-999`（项目：crm-cn）/);
    assert.match(md, /服务地图快照 ID：`snap-999`/);
    assert.match(md, /建议发布顺序：`core-svc` → `downstream-svc`/);
    assert.match(md, /svc-core \/ ins\.core\.prod/);
    assert.match(md, /mysql:t_order, redis:order_cache/);
    assert.match(md, /上游: idl-repo; 下游: downstream-svc/);
    assert.match(md, /\| `idl-repo` \| `reference` \| — \| — \| — \| — \|/);
    assert.match(md, /\| `downstream-svc` \| `downstream-verify` \| svc-down \| — \| — \| — \|/);
    assert.match(md, /`idl-repo`：只读契约参考仓（detached HEAD），严禁修改或提交代码/);
    assert.doesNotMatch(md, /\bundefined\b|\bnull\b|NaN/);

    const filePath = path.join(tmpRoot, "AGENTS.md");
    await fs.writeFile(filePath, md, "utf8");
    assert.equal(await isUnmodifiedManagedAgentsMdFile(filePath), true);

    // 空拓扑字段的旧 RequirementContext 不渲染任何空拓扑块或脏占位符
    const minimalCtx = RequirementContextSchema.parse({
      version: 1,
      createdAt: "2026-12-21T03:00:00.000Z",
      requirementText: "普通需求",
      requirementSummary: "普通摘要",
      externalRefs: [],
      repos: [
        {
          alias: "plain-svc",
          serviceName: "plain-svc",
          branchMode: "branch-off",
          baseBranch: "main",
          branch: "feat/plain",
          reason: "常规",
        },
      ],
    });
    const minimalMd = buildManagedAgentsMd(minimalCtx);
    assert.equal(isUnmodifiedManagedAgentsMd(minimalMd), true);
    assert.doesNotMatch(minimalMd, /服务拓扑与协作边界/);
    assert.doesNotMatch(minimalMd, /关联外部工单/);
    assert.doesNotMatch(minimalMd, /只读契约参考仓/);
    assert.doesNotMatch(minimalMd, /\bundefined\b|\bnull\b/);
  });

  it("6. [P1 #1 + P2-1] executeGitAction 与 executeCommitStepLocked 强拦截 reference 仓写操作（含锁内 TOCTOU），且批量重试集排除 skipped", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "w3-p1-git-guard-"));
    tempDirs.push(tmpRoot);
    const repoWrite = await createTempGitRepo(tmpRoot, "svc-write", "main");
    const repoRef = await createTempGitRepo(tmpRoot, "svc-ref", "main");
    const baseDir = path.join(tmpRoot, "workspaces");
    const { api, workspaces } = createMockPaseo([
      { projectId: "proj-w", projectDisplayName: "svc-write", projectRootPath: repoWrite },
      { projectId: "proj-r", projectDisplayName: "svc-ref", projectRootPath: repoRef },
    ]);

    const created = await createMultiRepoWorkspace(
      api,
      { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: baseDir },
      {
        title: "P1-1 Guard",
        slug: "p1-1-guard",
        repos: [
          { projectId: "proj-w", repoRoot: repoWrite, alias: "svc-write", baseBranch: "main", branch: "feat/p1-1", role: "write" },
          { projectId: "proj-r", repoRoot: repoRef, alias: "svc-ref", baseBranch: "main", branch: "", role: "reference" },
        ],
      },
      new MultiRepoIndex(),
    );
    const writeBinding = created.meta.repos.find((r) => r.alias === "svc-write")!;
    const refBinding = created.meta.repos.find((r) => r.alias === "svc-ref")!;
    const refMainSha = await runGitCmd(repoRef, ["rev-parse", "refs/heads/main"]);

    await fs.writeFile(path.join(refBinding.worktreePath, "dirty.txt"), "blocked\n", "utf8");
    await runGitCmd(refBinding.worktreePath, ["add", "dirty.txt"]);
    await fs.writeFile(path.join(refBinding.worktreePath, "unstaged.txt"), "unstaged\n", "utf8");

    // 单仓写动作（commit / amend / stageFile / unstageFile / discardFile / stageHunk / push）全部拒绝且零提交
    const commitRes = await executeGitAction(
      api,
      { workspaceId: created.workspaceId, repoId: refBinding.id, action: "commit", message: "bad commit" },
      { baseDir },
    );
    assert.equal(commitRes.ok, false);
    assert.equal(commitRes.commit?.ok, false);
    assert.match(commitRes.error ?? "", /只读契约参考仓/);

    const amendRes = await executeGitAction(
      api,
      { workspaceId: created.workspaceId, repoId: refBinding.id, action: "commit", message: "bad amend", amend: true },
      { baseDir },
    );
    assert.equal(amendRes.ok, false);

    const stageRes = await executeGitAction(
      api,
      { workspaceId: created.workspaceId, repoId: refBinding.id, action: "stageFile", path: "unstaged.txt" },
      { baseDir },
    );
    assert.equal(stageRes.ok, false);
    assert.match(stageRes.error ?? "", /只读契约参考仓/);

    const pushRes = await executeGitAction(
      api,
      { workspaceId: created.workspaceId, repoId: refBinding.id, action: "push" },
      { baseDir },
    );
    assert.equal(pushRes.ok, false);
    assert.equal(pushRes.push?.ok, false);

    const discardRes = await executeGitAction(
      api,
      { workspaceId: created.workspaceId, repoId: refBinding.id, action: "discardFile", path: "unstaged.txt" },
      { baseDir },
    );
    assert.equal(discardRes.ok, false);
    assert.equal(await runGitCmd(refBinding.worktreePath, ["rev-parse", "HEAD"]), refMainSha);
    assert.equal(await fs.readFile(path.join(refBinding.worktreePath, "unstaged.txt"), "utf8"), "unstaged\n");

    // 锁内 TOCTOU 复核：锁前快照为 write、锁内刷新变为 reference 时，executeGitAction 与 executeBatchCommit 仍拒写并透出 skipped: true
    const stored = workspaces.get(created.workspaceId)!;
    const origRef = api.workspaces.ref.bind(api.workspaces);
    const makeToctouApi = (): AiSessionPlanningPaseoApi => {
      let refreshCount = 0;
      return {
        ...api,
        workspaces: {
          ...api.workspaces,
          ref(id: string) {
            const baseHandle = origRef(id);
            return {
              ...baseHandle,
              async refresh() {
                refreshCount++;
                const metaCopy = structuredClone(stored.metadata.multiRepo) as typeof created.meta;
                const target = metaCopy.repos.find((r) => r.id === refBinding.id)!;
                target.role = refreshCount === 1 ? "write" : "reference";
                return { workspaceDirectory: stored.directory, directory: stored.directory, metadata: { ...stored.metadata, multiRepo: metaCopy } };
              },
            };
          },
        },
      };
    };

    const toctouActionRes = await executeGitAction(
      makeToctouApi(),
      { workspaceId: created.workspaceId, repoId: refBinding.id, action: "commit", message: "toctou commit" },
      { baseDir },
    );
    assert.equal(toctouActionRes.ok, false);
    assert.match(toctouActionRes.error ?? "", /只读契约参考仓/);
    assert.equal(await runGitCmd(refBinding.worktreePath, ["rev-parse", "HEAD"]), refMainSha);

    await fs.writeFile(path.join(writeBinding.worktreePath, "ok.txt"), "ok\n", "utf8");
    await runGitCmd(writeBinding.worktreePath, ["add", "ok.txt"]);
    const toctouBatchRes = await executeBatchCommit(
      makeToctouApi(),
      { workspaceId: created.workspaceId, message: "toctou batch", repoIds: [refBinding.id, writeBinding.id] },
      { baseDir },
    );
    const refBatchItem = toctouBatchRes.results.find((r) => r.repoId === refBinding.id)!;
    assert.equal(refBatchItem.ok, false);
    assert.equal(refBatchItem.skipped, true);
    assert.equal(await runGitCmd(refBinding.worktreePath, ["rev-parse", "HEAD"]), refMainSha);

    // P2-1：computeFailedBatchRepoIds 排除 skipped: true 项，仅保留真实失败仓
    assert.deepEqual(
      computeFailedBatchRepoIds([
        { repoId: "r-ok", alias: "a", ok: true, sha: "abc" },
        { repoId: "r-skip", alias: "b", ok: false, skipped: true, code: "NOTHING_TO_COMMIT", error: "skipped" },
        { repoId: "r-fail", alias: "c", ok: false, code: "GIT_ERROR", error: "hook failed" },
      ]),
      ["r-fail"],
    );

    const archiveCheck = await preArchiveCheck(api, created.workspaceId, { baseDir });
    const refArchive = archiveCheck.repos.find((r) => r.alias === "svc-ref")!;
    assert.equal(refArchive.unreachableCommit, false);
  });

  it("7. [P1 #2] partialTolerance: true 支持 reference 空分支不抛 ZodError，保留 W3 顶层字段/拓扑 AGENTS.md 且 retryPendingMember 保持 detached", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "w3-p1-partial-"));
    tempDirs.push(tmpRoot);
    const repoWrite = await createTempGitRepo(tmpRoot, "pt-write", "main");
    const repoRefOk = await createTempGitRepo(tmpRoot, "pt-ref-ok", "main");
    const repoRefRetry = await createTempGitRepo(tmpRoot, "pt-ref-retry", "main");
    const missingRefPath = path.join(tmpRoot, "pt-ref-missing-for-retry");
    const baseDir = path.join(tmpRoot, "workspaces");
    const index = new MultiRepoIndex();
    const { api } = createMockPaseo([
      { projectId: "proj-w", projectDisplayName: "pt-write", projectRootPath: repoWrite },
      { projectId: "proj-r1", projectDisplayName: "pt-ref-ok", projectRootPath: repoRefOk },
      { projectId: "proj-r2", projectDisplayName: "pt-ref-retry", projectRootPath: repoRefRetry },
    ]);

    const created = await createMultiRepoWorkspace(
      api,
      { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: baseDir },
      {
        title: "Partial W3",
        slug: "partial-w3",
        partialTolerance: true,
        externalIssueId: "uuid-pt-1",
        externalIssueIdentifier: "INS-910",
        externalProjectAlias: "insurance-pt",
        releaseOrder: ["pt-write"],
        mapSnapshotId: "snap-pt-910",
        seedContext: { domain: "车险", projectResources: ["pt-write", "pt-ref-ok"] },
        repos: [
          {
            projectId: "proj-w",
            repoRoot: repoWrite,
            alias: "pt-write",
            baseBranch: "main",
            branch: "feat/pt-910",
            role: "write",
            serviceMeta: { serviceCode: "svc-pt-w", serviceNamespace: "ins.pt.w", ownedResources: ["t_pt"] },
          },
          {
            projectId: "proj-r1",
            repoRoot: repoRefOk,
            alias: "pt-ref-ok",
            baseBranch: "main",
            branch: "",
            role: "reference",
            serviceMeta: { serviceCode: "svc-pt-r1" },
          },
          {
            projectId: "proj-r2",
            repoRoot: missingRefPath,
            alias: "pt-ref-retry",
            baseBranch: "main",
            branch: "",
            role: "reference",
            serviceMeta: { serviceCode: "svc-pt-r2" },
          },
        ],
      },
      index,
    );

    const mirrorMeta = MultiRepoMetaSchema.parse(
      JSON.parse(await fs.readFile(path.join(created.meta.rootDir, MULTI_REPO_META_FILENAME), "utf8")),
    );
    assert.equal(mirrorMeta.externalIssueId, "uuid-pt-1");
    assert.equal(mirrorMeta.externalIssueIdentifier, "INS-910");
    assert.equal(mirrorMeta.externalProjectAlias, "insurance-pt");
    assert.deepEqual(mirrorMeta.releaseOrder, ["pt-write"]);
    assert.equal(mirrorMeta.mapSnapshotId, "snap-pt-910");
    assert.equal(mirrorMeta.seedContext?.domain, "车险");

    const mountedRef = mirrorMeta.repos.find((r) => r.alias === "pt-ref-ok")!;
    assert.equal(mountedRef.role, "reference");
    assert.equal(mountedRef.branch, "main");
    assert.equal(mountedRef.serviceMeta?.serviceCode, "svc-pt-r1");
    await assert.rejects(() => runGitCmd(mountedRef.worktreePath, ["symbolic-ref", "--short", "HEAD"]));

    const failedRef = mirrorMeta.pendingMembers?.find((m) => m.alias === "pt-ref-retry")!;
    assert.equal(failedRef.state, "failed");
    assert.equal(failedRef.branch, "main");
    assert.equal(failedRef.role, "reference");
    assert.equal(failedRef.serviceMeta?.serviceCode, "svc-pt-r2");

    const agentsPath = path.join(created.meta.rootDir, MULTI_REPO_AGENTS_FILENAME);
    const agentsContent = await fs.readFile(agentsPath, "utf8");
    assert.equal(await isUnmodifiedManagedAgentsMdFile(agentsPath), true);
    assert.match(agentsContent, /INS-910/);
    assert.match(agentsContent, /snap-pt-910/);
    assert.match(agentsContent, /pt-ref-ok`：只读契约参考仓/);
    assert.match(agentsContent, /pt-ref-retry`：只读契约参考仓/);

    // 修复失败参考仓路径后调 retryPendingMember：应保留 role/serviceMeta 并以 --detach 挂载
    await fs.cp(repoRefRetry, missingRefPath, { recursive: true });
    const retried = await retryPendingMember(
      api,
      { workspaceId: created.workspaceId, memberId: failedRef.memberId },
      { baseDir, index },
    );
    assert.equal(retried.added.role, "reference");
    assert.equal(retried.added.serviceMeta?.serviceCode, "svc-pt-r2");
    assert.equal(retried.added.branch, "main");
    await assert.rejects(() => runGitCmd(retried.added.worktreePath, ["symbolic-ref", "--short", "HEAD"]));
    const retryBranches = (await runGitCmd(missingRefPath, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]))
      .split("\n")
      .filter(Boolean);
    assert.deepEqual(retryBranches, ["main"]);
  });

  it("8. [P1 #3] 参考仓修改 baseBranch 为 develop（即使 branch 仍为 main 或空）在水合与建区全程走 --detach 且零新建分支", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "w3-p1-basebranch-"));
    tempDirs.push(tmpRoot);
    const repoRef = await createTempGitRepo(tmpRoot, "ref-multi-branch", "main");
    await runGitCmd(repoRef, ["checkout", "-b", "develop"]);
    await fs.writeFile(path.join(repoRef, "DEV.md"), "develop branch\n", "utf8");
    await runGitCmd(repoRef, ["add", "DEV.md"]);
    await runGitCmd(repoRef, ["commit", "-m", "develop commit"]);
    const developSha = await runGitCmd(repoRef, ["rev-parse", "refs/heads/develop"]);
    const mainSha = await runGitCmd(repoRef, ["rev-parse", "refs/heads/main"]);
    assert.notEqual(developSha, mainSha);
    await runGitCmd(repoRef, ["checkout", "main"]);

    const repoWrite = await createTempGitRepo(tmpRoot, "write-svc", "main");
    const baseDir = path.join(tmpRoot, "workspaces");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir: baseDir };
    const { api } = createMockPaseo([
      { projectId: "proj-ref", projectDisplayName: "ref-multi-branch", projectRootPath: repoRef },
      { projectId: "proj-write", projectDisplayName: "write-svc", projectRootPath: repoWrite },
    ]);

    // 8a. 水合：role=reference, branchMode=branch-off, baseBranch=develop, branch=main（脱节态）无阻断且归一化到 develop
    const hydrated = await hydrateWorkspacePlan(
      {
        requirementText: "修改参考基线为 develop",
        requirementSummary: "测试参考仓基线切换",
        hasSubstantiveText: true,
        externalOnlyFailedResolvedByUser: false,
        externalRefs: [],
        title: "Test P1-3",
        slug: "test-p1-3",
        workspaceKind: "multi",
        workspaceKindLockedMulti: false,
        globalBlockingIssues: [],
        warnings: [],
        repos: [
          {
            key: "ref-1",
            selected: true,
            serviceName: "ref-multi-branch",
            alias: "ref-multi-branch",
            sourceKind: "registered",
            projectId: "proj-ref",
            repoRoot: repoRef,
            gitUrl: null,
            branchMode: "branch-off",
            baseBranch: "develop",
            branch: "main",
            reason: "上游协议参考",
            role: "reference",
            availableLocalBranches: [],
            availableRemoteBranches: [],
            occupiedByWorktrees: {},
            blockingIssues: [],
          },
          {
            key: "ref-2",
            selected: false,
            serviceName: "ref-multi-branch-empty",
            alias: "ref-empty",
            sourceKind: "registered",
            projectId: "proj-ref",
            repoRoot: repoRef,
            gitUrl: null,
            branchMode: "branch-off",
            baseBranch: "develop",
            branch: "",
            reason: "空分支参考",
            role: "reference",
            availableLocalBranches: [],
            availableRemoteBranches: [],
            occupiedByWorktrees: {},
            blockingIssues: [],
          },
        ],
      },
      false,
      {
        paseo: {
          projects: {
            async list() {
              return {
                projects: [
                  { projectId: "proj-ref", projectDisplayName: "ref-multi-branch", projectRootPath: repoRef, projectKind: "git" as const },
                  { projectId: "proj-write", projectDisplayName: "write-svc", projectRootPath: repoWrite, projectKind: "git" as const },
                ],
              };
            },
          },
        },
        settings,
      },
    );
    const hydratedRef = hydrated.plan.repos.find((r) => r.key === "ref-1")!;
    const hydratedEmpty = hydrated.plan.repos.find((r) => r.key === "ref-2")!;
    assert.equal(hydratedRef.blockingIssues.length, 0);
    assert.equal(hydratedRef.baseBranch, "develop");
    assert.equal(hydratedRef.branch, "develop");
    assert.equal(hydratedEmpty.blockingIssues.length, 0);
    assert.equal(hydratedEmpty.baseBranch, "develop");
    assert.equal(hydratedEmpty.branch, "develop");

    // 8b. 直接经 approveAndCommitPlan 传入 desynced baseBranch="develop", branch="main" 仍按 --detach 挂载 develop 且零新建分支
    const index = new MultiRepoIndex();
    const registry = new AiSessionPlanningRegistry();
    const started = await startAiSessionPlanning(
      api,
      settings,
      { requirementText: "切换参考仓基线至 develop", slug: "p1-3-develop" },
      { index, registry },
    );
    const openHandler = createAgentOpenBeforeHandler(index, undefined, {
      planningRegistry: registry,
      readLatestSettings: async () => settings,
    });
    const opened = await openHandler(
      {
        agentId: "ag-plan",
        provider: "claude",
        workspaceId: started.workspaceId,
        cwd: started.meta.rootDir,
        labels: { "multiRepo.role": "planning-readonly" },
        metadata: { multiRepoRole: "planning-readonly" },
        env: {},
        tools: [],
        mcpServers: {},
        appendSystemPrompt: [],
      } as unknown as PluginSessionOpenRequest,
      api as never,
    );
    const submitTool = opened!.tools.find((t) => t.name === "multi_repo_submit_plan")!;
    await submitTool.execute(
      {
        summary: "测试改参考基线",
        planSource: "local_index",
        fallbackReason: "测试切换参考仓基线",
        repos: [
          { alias: "write-svc", projectId: "proj-write", repoRoot: repoWrite, baseBranch: "main", branch: "feat/p1-3", role: "write" },
          { alias: "ref-multi-branch", projectId: "proj-ref", repoRoot: repoRef, baseBranch: "main", role: "reference" },
        ],
      },
      {
        agent: { id: "ag-plan", workspaceId: started.workspaceId } as PluginHookAgent,
        paseo: api as never,
        signal: new AbortController().signal,
      },
    );

    const pendingRepos = (
      await api.workspaces.ref(started.workspaceId).refresh?.()
    )?.metadata?.multiRepo as typeof started.meta;
    const editedRepos = pendingRepos.pendingPlan!.repos.map((r) =>
      r.alias === "ref-multi-branch" ? { ...r, baseBranch: "develop", branch: "main", branchMode: "branch-off" as const } : r,
    );
    await approveAndCommitPlan(
      api,
      settings,
      { workspaceId: started.workspaceId, repos: editedRepos },
      { index, registry },
    );
    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) await activeTask.promise;

    const mirrorAfter = MultiRepoMetaSchema.parse(
      JSON.parse(await fs.readFile(path.join(started.meta.rootDir, MULTI_REPO_META_FILENAME), "utf8")),
    );
    const refBinding = mirrorAfter.repos.find((r) => r.alias === "ref-multi-branch")!;
    assert.equal(refBinding.baseBranch, "develop");
    assert.equal(refBinding.branch, "develop");
    await assert.rejects(() => runGitCmd(refBinding.worktreePath, ["symbolic-ref", "--short", "HEAD"]));
    assert.equal(await runGitCmd(refBinding.worktreePath, ["rev-parse", "HEAD"]), developSha);

    const srcBranches = (await runGitCmd(repoRef, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]))
      .split("\n")
      .filter(Boolean)
      .sort();
    assert.deepEqual(srcBranches, ["develop", "main"]);
  });
});
