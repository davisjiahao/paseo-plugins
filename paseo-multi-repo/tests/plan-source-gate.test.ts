import "./isolate-bridges";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import type { PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  aiSettingsToFormDraft,
  validateAiSettingsDraft,
} from "../client/wizard/ai-workspace-model";
import { createAgentOpenBeforeHandler } from "../server/agent-bridge";
import {
  AiSessionPlanningRegistry,
  type AiSessionPlanningPaseoApi,
  approveAndCommitPlan,
  buildDevLeadInitialPrompt,
  buildPlanningInitialPrompt,
  startAiSessionPlanning,
  submitPlanningProposal,
  supplementPlanningRequirement,
  unlockPlanningSession,
} from "../server/ai-session-planning";
import { MultiRepoIndex } from "../server/multi-repo-index";
import {
  MULTI_REPO_META_FILENAME,
  buildManagedAgentsMd,
  isUnmodifiedManagedAgentsMd,
  isUnmodifiedManagedAgentsMdFile,
} from "../server/provisioner";
import {
  AiWorkspaceSettingsSchema,
  DEFAULT_MULTI_REPO_SETTINGS,
  MultiRepoMetaSchema,
  type MultiRepoSettings,
  PendingPlanSchema,
  PlanFallbackReasonSchema,
  PlanQueriedToolsSchema,
  PlanSourceSchema,
  RequirementContextSchema,
  WorkspacePlanSchema,
} from "../shared/schema";

const execFileAsync = promisify(execFile);
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function createTempGitRepo(parentDir: string, name: string, branch = "main"): Promise<string> {
  const repoDir = path.join(parentDir, name);
  await fs.mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ["init", "-b", branch]);
  await runGit(repoDir, ["config", "user.name", "Test Bot"]);
  await runGit(repoDir, ["config", "user.email", "test@example.com"]);
  await fs.writeFile(path.join(repoDir, "README.md"), `# ${name}\n`, "utf8");
  await runGit(repoDir, ["add", "."]);
  await runGit(repoDir, ["commit", "-m", "init"]);
  return repoDir;
}

function createMockPaseo(
  projects: Array<{ projectId: string; projectDisplayName: string; projectRootPath: string }> = [],
) {
  let wsSeq = 1;
  let agentSeq = 1;
  const workspaces = new Map<
    string,
    {
      id: string;
      directory: string;
      projectId: string;
      title?: string;
      metadata: Record<string, unknown>;
    }
  >();

  const makeHandle = (id: string) => ({
    id,
    get directory() {
      return workspaces.get(id)?.directory ?? "";
    },
    get metadata() {
      return workspaces.get(id)?.metadata;
    },
    async refresh() {
      const rec = workspaces.get(id);
      return rec
        ? {
            id: rec.id,
            directory: rec.directory,
            workspaceDirectory: rec.directory,
            projectId: rec.projectId,
            title: rec.title,
            metadata: rec.metadata,
          }
        : null;
    },
    async setMetadata(next: Record<string, unknown>) {
      const rec = workspaces.get(id);
      if (!rec) throw new Error(`missing workspace ${id}`);
      rec.metadata = { ...rec.metadata, ...next };
    },
    async archive() {
      workspaces.delete(id);
      return { ok: true };
    },
    agents: {
      async list() {
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
      },
      async create(opts: { title?: string; labels?: Record<string, string>; metadata?: Record<string, unknown> }) {
        const agentId = `ag-${agentSeq++}`;
        return {
          id: agentId,
          title: opts.title,
          labels: opts.labels ?? {},
          metadata: opts.metadata ?? {},
          async send() {},
        };
      },
    },
    terminals: {
      async list() {
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
      },
    },
  });

  const api = {
    projects: {
      async list() {
        return {
          projects: projects.map((p) => ({
            ...p,
            projectKind: "git" as const,
          })),
        };
      },
    },
    workspaces: {
      async list() {
        return {
          entries: Array.from(workspaces.values()),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      async create(opts: {
        directory?: string;
        source?: { kind?: string; path?: string };
        projectId?: string;
        title?: string;
        metadata?: Record<string, unknown>;
      }) {
        const id = `ws-${wsSeq++}`;
        const directory = opts.source?.kind === "directory" && opts.source.path ? opts.source.path : (opts.directory ?? "");
        workspaces.set(id, {
          id,
          directory,
          projectId: opts.projectId ?? "proj-empty",
          title: opts.title,
          metadata: { ...(opts.metadata ?? {}) },
        });
        return makeHandle(id);
      },
      ref(id: string) {
        return makeHandle(id);
      },
    },
    agents: {
      ref(id: string) {
        return {
          id,
          async refresh() {
            return { id, labels: {}, metadata: {} };
          },
          async send() {},
          async archive() {},
          async setMetadata() {},
        };
      },
    },
    config: {
      async get() {
        return { config: { agentProfiles: [] } };
      },
    },
    providers: {
      async snapshot() {
        return { providers: [{ id: "claude", available: true }] };
      },
      async models() {
        return { models: [{ id: "sonnet", isDefault: true }] };
      },
      async modes() {
        return { modes: [] };
      },
    },
  } as unknown as AiSessionPlanningPaseoApi;

  return { api, workspaces };
}

function makePlanningOpenRequest(workspaceId: string, cwd: string): PluginSessionOpenRequest {
  return {
    agentId: "ag-plan",
    provider: "claude",
    workspaceId,
    cwd,
    labels: { "multiRepo.role": "planning-readonly" },
    metadata: { multiRepoRole: "planning-readonly" },
    env: {},
    tools: [],
    mcpServers: {},
    appendSystemPrompt: [],
  } as unknown as PluginSessionOpenRequest;
}

describe("AI 建区服务地图/本体来源门禁与展示", () => {
  it("1. Schema 默认值、历史快照向后兼容与超界负例", () => {
    const defaultAi = AiWorkspaceSettingsSchema.parse({});
    assert.equal(defaultAi.requireServiceMapSource, false);
    assert.equal(AiWorkspaceSettingsSchema.parse({ requireServiceMapSource: true }).requireServiceMapSource, true);

    assert.equal(PlanSourceSchema.safeParse("unknown_source").success, false);
    assert.equal(PlanQueriedToolsSchema.safeParse([""]).success, false);
    assert.equal(PlanQueriedToolsSchema.safeParse(["a".repeat(129)]).success, false);
    assert.equal(PlanQueriedToolsSchema.safeParse(Array.from({ length: 21 }, (_, i) => `t-${i}`)).success, false);
    assert.equal(PlanFallbackReasonSchema.safeParse("   ").success, false);
    assert.equal(PlanFallbackReasonSchema.safeParse("x".repeat(501)).success, false);

    // 历史快照缺省 planSource / queriedTools / fallbackReason 必须 100% 兼容
    const legacyPending = PendingPlanSchema.parse({
      planVersion: 1,
      repos: [],
      updatedAt: "2026-12-22T00:00:00.000Z",
    });
    assert.equal(legacyPending.planSource, undefined);
    assert.equal(legacyPending.queriedTools, undefined);
    assert.equal(legacyPending.fallbackReason, undefined);

    const legacyReqCtx = RequirementContextSchema.parse({
      version: 1,
      createdAt: "2026-12-22T00:00:00.000Z",
      requirementText: "历史需求",
      requirementSummary: "历史摘要",
      repos: [],
    });
    assert.equal(legacyReqCtx.planSource, undefined);

    const legacyWorkspacePlan = WorkspacePlanSchema.parse({
      requirementText: "历史需求",
      requirementSummary: "历史摘要",
      hasSubstantiveText: true,
      title: "历史标题",
      slug: "legacy-plan",
      workspaceKind: "multi",
      repos: [],
    });
    assert.equal(legacyWorkspacePlan.planSource, undefined);
  });

  it("2. submitPlanningProposal 门禁校验、脱敏归一化、补全保留与 AGENTS.md 透传", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "plan-source-gate-"));
    tempDirs.push(tmpRoot);
    const repoA = await createTempGitRepo(tmpRoot, "order-svc", "main");
    const baseDir = path.join(tmpRoot, "workspaces");
    const softSettings: MultiRepoSettings = {
      ...DEFAULT_MULTI_REPO_SETTINGS,
      workspaceBaseDir: baseDir,
      ai: { ...DEFAULT_MULTI_REPO_SETTINGS.ai, requireServiceMapSource: false },
    };
    const hardSettings: MultiRepoSettings = {
      ...softSettings,
      ai: { ...softSettings.ai, requireServiceMapSource: true },
    };

    const { api } = createMockPaseo([
      { projectId: "proj-order", projectDisplayName: "order-svc", projectRootPath: repoA },
    ]);
    const index = new MultiRepoIndex();
    const registry = new AiSessionPlanningRegistry();

    const started = await startAiSessionPlanning(
      api,
      softSettings,
      { requirementText: "调整订单查询接口返回字段", slug: "order-source-gate" },
      { index, registry },
    );

    const baseRepo = {
      alias: "order-svc",
      projectId: "proj-order",
      repoRoot: repoA,
      baseBranch: "main",
      branch: "feat/order-source-gate",
    };

    // 2a. 缺 planSource 与非法 planSource → [PLAN_SOURCE_REQUIRED]
    await assert.rejects(
      () =>
        submitPlanningProposal(
          api,
          softSettings,
          started.workspaceId,
          { repos: [baseRepo] } as unknown as Parameters<typeof submitPlanningProposal>[3],
          { index, registry },
        ),
      /\[PLAN_SOURCE_REQUIRED\]/,
    );
    await assert.rejects(
      () =>
        submitPlanningProposal(
          api,
          softSettings,
          started.workspaceId,
          {
            planSource: "magic_guess" as never,
            repos: [baseRepo],
          },
          { index, registry },
        ),
      /\[PLAN_SOURCE_REQUIRED\]/,
    );

    // 2b. service_map 缺 queriedTools（含仅空白项）→ [PLAN_SOURCE_TOOLS_REQUIRED]
    await assert.rejects(
      () =>
        submitPlanningProposal(
          api,
          softSettings,
          started.workspaceId,
          {
            planSource: "service_map",
            queriedTools: ["", "   "],
            repos: [baseRepo],
          },
          { index, registry },
        ),
      /\[PLAN_SOURCE_TOOLS_REQUIRED\]/,
    );

    // 2c. 软门禁 local_index 缺 fallbackReason → [PLAN_SOURCE_FALLBACK_REASON_REQUIRED]
    await assert.rejects(
      () =>
        submitPlanningProposal(
          api,
          softSettings,
          started.workspaceId,
          {
            planSource: "local_index",
            fallbackReason: "   ",
            repos: [baseRepo],
          },
          { index, registry },
        ),
      /\[PLAN_SOURCE_FALLBACK_REASON_REQUIRED\]/,
    );

    // 2d. 软门禁 local_index 带敏感凭据 fallbackReason → 通过、脱敏、标黄告警
    const rawSecretReason =
      "pcc 超时且请求 https://user:MY_URL_PASS@example.invalid/api 含 Authorization: Bearer sk-secret-token-abcdef1234567890";
    const fallbackRes = await submitPlanningProposal(
      api,
      softSettings,
      started.workspaceId,
      {
        planSource: "local_index",
        queriedTools: ["  resolveWorkspaceBlueprint  ", "resolveWorkspaceBlueprint", ""],
        fallbackReason: rawSecretReason,
        repos: [baseRepo],
      },
      { index, registry },
    );
    assert.equal(fallbackRes.pendingPlan.planSource, "local_index");
    assert.deepEqual(fallbackRes.pendingPlan.queriedTools, ["resolveWorkspaceBlueprint"]);
    assert.ok(fallbackRes.pendingPlan.fallbackReason);
    assert.equal(fallbackRes.pendingPlan.fallbackReason.includes("MY_URL_PASS"), false);
    assert.equal(fallbackRes.pendingPlan.fallbackReason.includes("sk-secret-token-abcdef1234567890"), false);
    assert.ok(
      fallbackRes.pendingPlan.warnings?.some((w) =>
        w.includes("本次选仓未命中服务地图/本体，已回退本地仓库索引（原因："),
      ),
    );
    assert.equal(
      fallbackRes.pendingPlan.warnings?.some((w) => w.includes("sk-secret-token-abcdef1234567890")),
      false,
    );

    // 2e. 硬门禁 requireServiceMapSource=true 下 local_index → [SERVICE_MAP_SOURCE_REQUIRED]
    await assert.rejects(
      () =>
        submitPlanningProposal(
          api,
          hardSettings,
          started.workspaceId,
          {
            planSource: "local_index",
            fallbackReason: "尝试绕过硬门禁",
            repos: [baseRepo],
          },
          { index, registry },
        ),
      /\[SERVICE_MAP_SOURCE_REQUIRED\]/,
    );

    // 2f. 硬门禁下 service_map + queriedTools 通过；去重/截断且不落无意义 fallbackReason；缺 mapSnapshotId 与 serviceMeta 追加告警
    const tooManyTools = [
      "resolveWorkspaceBlueprint",
      " resolveWorkspaceBlueprint ",
      "",
      "x".repeat(150),
      ...Array.from({ length: 25 }, (_, i) => `tool_${i}`),
    ];
    const mapRes = await submitPlanningProposal(
      api,
      hardSettings,
      started.workspaceId,
      {
        planSource: "service_map",
        queriedTools: tooManyTools,
        fallbackReason: "不应落盘的无意义回退原因",
        repos: [baseRepo],
      },
      { index, registry },
    );
    assert.equal(mapRes.pendingPlan.planSource, "service_map");
    assert.equal(mapRes.pendingPlan.fallbackReason, undefined);
    assert.equal(mapRes.pendingPlan.queriedTools?.length, 20);
    assert.equal(mapRes.pendingPlan.queriedTools?.[1]?.length, 128);
    assert.ok(mapRes.pendingPlan.warnings?.some((w) => w.includes("缺失 mapSnapshotId 与各仓 serviceMeta")));

    // 2g. hybrid 允许保留非空脱敏 fallbackReason，且 supplementPlanningRequirement 递增版本号后完整保留三字段
    const hybridRes = await submitPlanningProposal(
      api,
      hardSettings,
      started.workspaceId,
      {
        planSource: "hybrid",
        queriedTools: ["resolveWorkspaceBlueprint", "resolveOntologyEntity"],
        fallbackReason: "下游仓补充参考本地索引（Bearer sk-hybrid-secret-1234567890abcd）",
        mapSnapshotId: "snap-source-gate-1",
        repos: [
          {
            ...baseRepo,
            serviceMeta: { serviceCode: "svc:order", domain: "订单", owner: "alice", openAnomalyCount: 1 },
          },
        ],
      },
      { index, registry },
    );
    assert.equal(hybridRes.pendingPlan.planSource, "hybrid");
    assert.ok(hybridRes.pendingPlan.fallbackReason);
    assert.equal(hybridRes.pendingPlan.fallbackReason.includes("sk-hybrid-secret-1234567890abcd"), false);

    const supplemented = await supplementPlanningRequirement(
      api,
      {
        workspaceId: started.workspaceId,
        expectedPlanVersion: hybridRes.pendingPlan.planVersion,
        supplementedRequirementText: "补充灰度范围说明",
      },
      { index, registry },
    );
    assert.equal(supplemented.meta.pendingPlan?.planVersion, hybridRes.pendingPlan.planVersion + 1);
    assert.equal(supplemented.meta.pendingPlan?.planSource, "hybrid");
    assert.deepEqual(supplemented.meta.pendingPlan?.queriedTools, [
      "resolveWorkspaceBlueprint",
      "resolveOntologyEntity",
    ]);
    assert.equal(supplemented.meta.pendingPlan?.fallbackReason, hybridRes.pendingPlan.fallbackReason);

    // 2h. approveAndCommitPlan 透传至 RequirementContext 与 AGENTS.md v2 并通过 SHA-256 校验
    await approveAndCommitPlan(
      api,
      hardSettings,
      { workspaceId: started.workspaceId, expectedPlanVersion: supplemented.meta.pendingPlan?.planVersion },
      { index, registry },
    );
    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) await activeTask.promise;

    const mirrorMeta = MultiRepoMetaSchema.parse(
      JSON.parse(await fs.readFile(path.join(started.meta.rootDir, MULTI_REPO_META_FILENAME), "utf8")),
    );
    assert.equal(mirrorMeta.requirementContext?.planSource, "hybrid");
    assert.deepEqual(mirrorMeta.requirementContext?.queriedTools, [
      "resolveWorkspaceBlueprint",
      "resolveOntologyEntity",
    ]);
    assert.equal(mirrorMeta.requirementContext?.fallbackReason, hybridRes.pendingPlan.fallbackReason);

    const agentsPath = path.join(started.meta.rootDir, "AGENTS.md");
    const agentsMd = await fs.readFile(agentsPath, "utf8");
    assert.equal(isUnmodifiedManagedAgentsMd(agentsMd), true);
    assert.equal(await isUnmodifiedManagedAgentsMdFile(agentsPath), true);
    assert.match(agentsMd, /规划来源：服务地图 \+ 本体/);
    assert.match(agentsMd, /`resolveWorkspaceBlueprint`、`resolveOntologyEntity`/);
    assert.match(agentsMd, /回退说明：/);
    assert.equal(agentsMd.includes("sk-hybrid-secret-1234567890abcd"), false);
  });

  it("3. 提示词与 buildPlanningReadonlyInstruction 包含防踩坑并随 requireServiceMapSource 动态切换口径", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "plan-source-prompt-"));
    tempDirs.push(tmpRoot);
    const repoA = await createTempGitRepo(tmpRoot, "wechat-gateway", "main");
    const { api } = createMockPaseo([
      { projectId: "proj-wx", projectDisplayName: "wechat-gateway", projectRootPath: repoA },
    ]);
    const softSettings: MultiRepoSettings = {
      ...DEFAULT_MULTI_REPO_SETTINGS,
      workspaceBaseDir: path.join(tmpRoot, "workspaces"),
      ai: { ...DEFAULT_MULTI_REPO_SETTINGS.ai, requireServiceMapSource: false },
    };
    const hardSettings: MultiRepoSettings = {
      ...softSettings,
      ai: { ...softSettings.ai, requireServiceMapSource: true },
    };
    const meta = MultiRepoMetaSchema.parse({
      version: 1,
      kind: "multi-repo",
      slug: "wx-plan",
      rootDir: path.join(tmpRoot, "workspaces", "wx-plan"),
      repos: [],
      planningOrigin: "ai-session",
      planningPhase: "planning",
      originalRequirementText: "修复网关超时重试问题",
    });

    const softPrompt = await buildPlanningInitialPrompt(api, softSettings, meta);
    assert.match(softPrompt, /env: "osim"/);
    assert.match(softPrompt, /INVALID_ARGUMENT: 当前实例仅支持查询 env=\[osim\]/);
    assert.match(softPrompt, /gitRepo/);
    assert.match(softPrompt, /suggestions/);
    assert.match(softPrompt, /planSource/);
    assert.match(softPrompt, /queriedTools/);
    assert.match(softPrompt, /fallbackReason/);
    assert.match(softPrompt, /grilling/);
    assert.match(softPrompt, /即使已附完整 PRD/);
    assert.match(softPrompt, /Decision Brief/);
    assert.match(softPrompt, /Out of Scope \/ Non-Goals/);
    assert.match(softPrompt, /建表\/DDL/);
    assert.match(softPrompt, /消费组/);

    const hardPrompt = await buildPlanningInitialPrompt(api, hardSettings, meta);
    assert.match(hardPrompt, /硬性必查门禁已开启/);
    assert.match(hardPrompt, /禁止.*local_index/);
    assert.doesNotMatch(hardPrompt, /优雅回退本地索引/);
    assert.match(hardPrompt, /env: "osim"/);
    assert.match(hardPrompt, /gitRepo/);
    assert.match(hardPrompt, /suggestions/);

    // 软门禁（readLatestSettings）
    const softHandler = createAgentOpenBeforeHandler(new MultiRepoIndex(), undefined, {
      readLatestSettings: async () => softSettings,
    });
    const softOpened = await softHandler(makePlanningOpenRequest("ws-1", meta.rootDir), api as never);
    const softSys = (softOpened?.appendSystemPrompt ?? []).join("\n");
    assert.match(softSys, /env: "osim"/);
    assert.match(softSys, /gitRepo/);
    assert.match(softSys, /fallbackReason/);
    assert.match(softSys, /grilling/);
    assert.match(softSys, /即使已附完整 PRD/);
    assert.match(softSys, /Decision Brief/);
    assert.match(softSys, /Out of Scope \/ Non-Goals/);
    assert.doesNotMatch(softSys, /硬性必查门禁已开启/);

    // 校验 Dev Lead 初始提示词同样具备未锁 Brief 时的 grilling 兜底核对
    const leadPrompt = buildDevLeadInitialPrompt(meta);
    assert.match(leadPrompt, /grilling/);
    assert.match(leadPrompt, /Decision Brief/);
    assert.match(leadPrompt, /Out of Scope \/ Non-Goals/);

    // 硬门禁（getAiSettings）
    const hardHandler = createAgentOpenBeforeHandler(new MultiRepoIndex(), undefined, {
      getAiSettings: async () => hardSettings.ai,
    });
    const hardOpened = await hardHandler(makePlanningOpenRequest("ws-1", meta.rootDir), api as never);
    const hardSys = (hardOpened?.appendSystemPrompt ?? []).join("\n");
    assert.match(hardSys, /硬性必查门禁已开启/);
    assert.match(hardSys, /local_index/);
    assert.doesNotMatch(hardSys, /优雅回退本地索引/);
    assert.match(hardSys, /env: "osim"/);

    // 读取异常时保守回退 false（软门禁）
    const fallbackHandler = createAgentOpenBeforeHandler(new MultiRepoIndex(), undefined, {
      getAiSettings: async () => {
        throw new Error("settings unavailable");
      },
    });
    const fallbackOpened = await fallbackHandler(makePlanningOpenRequest("ws-1", meta.rootDir), api as never);
    const fallbackSys = (fallbackOpened?.appendSystemPrompt ?? []).join("\n");
    assert.doesNotMatch(fallbackSys, /硬性必查门禁已开启/);
    assert.match(fallbackSys, /fallbackReason/);

    // 校验 multi_repo_submit_plan 入参 Schema 必填 planSource
    const submitTool = softOpened!.tools.find((t) => t.name === "multi_repo_submit_plan")!;
    assert.equal(submitTool.input.safeParse({ repos: [] }).success, false);
    assert.equal(
      submitTool.input.safeParse({
        planSource: "local_index",
        fallbackReason: "ok",
        repos: [],
      }).success,
      true,
    );
  });

  it("4. buildManagedAgentsMd 渲染规划来源/回退原因并脱敏凭据且无脏占位符", () => {
    const fallbackCtx = RequirementContextSchema.parse({
      version: 1,
      createdAt: "2026-12-22T08:00:00.000Z",
      requirementText: "测试本地回退",
      requirementSummary: "回退摘要",
      planSource: "local_index",
      queriedTools: ["resolveWorkspaceBlueprint"],
      fallbackReason: "未命中服务地图，token=ghp_123456789012345678901234567890123456",
      repos: [],
    });
    const md = buildManagedAgentsMd(fallbackCtx);
    assert.equal(isUnmodifiedManagedAgentsMd(md), true);
    assert.match(md, /规划来源：本地索引回退（已查工具：`resolveWorkspaceBlueprint`）/);
    assert.match(md, /回退说明：未命中服务地图/);
    assert.equal(md.includes("ghp_123456789012345678901234567890123456"), false);
    assert.doesNotMatch(md, /\bundefined\b|\bnull\b|NaN/);

    const legacyCtx = RequirementContextSchema.parse({
      version: 1,
      createdAt: "2026-12-22T08:00:00.000Z",
      requirementText: "历史需求",
      requirementSummary: "历史摘要",
      repos: [],
    });
    const legacyMd = buildManagedAgentsMd(legacyCtx);
    assert.equal(isUnmodifiedManagedAgentsMd(legacyMd), true);
    assert.doesNotMatch(legacyMd, /规划来源：|回退说明：|服务拓扑与协作边界/);
  });

  it("5. 客户端模型往返与 MultiRepoPlanningPanel / RepoSetsScreen 契约守卫", async () => {
    // 5a. aiSettingsToFormDraft & validateAiSettingsDraft 往返 requireServiceMapSource
    const hardDraft = aiSettingsToFormDraft(AiWorkspaceSettingsSchema.parse({ requireServiceMapSource: true }));
    assert.equal(hardDraft.requireServiceMapSource, true);
    const hardChecked = validateAiSettingsDraft(hardDraft);
    assert.equal(hardChecked.ok, true);
    if (hardChecked.ok) {
      assert.equal(hardChecked.value.requireServiceMapSource, true);
    }

    const softDraft = aiSettingsToFormDraft(AiWorkspaceSettingsSchema.parse({}));
    assert.equal(softDraft.requireServiceMapSource, false);
    const softChecked = validateAiSettingsDraft(softDraft);
    assert.equal(softChecked.ok, true);
    if (softChecked.ok) {
      assert.equal(softChecked.value.requireServiceMapSource, false);
    }

    // 5b. MultiRepoPlanningPanel AST 契约检查
    const panelPath = path.join(PLUGIN_ROOT, "client", "wizard", "MultiRepoPlanningPanel.tsx");
    const panelSrc = await fs.readFile(panelPath, "utf8");
    const panelAst = ts.createSourceFile(panelPath, panelSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    assert.ok(panelAst.statements.length > 0);
    assert.match(panelSrc, /testID="planning-source-banner"/);
    assert.match(panelSrc, /testID="planning-source-fallback-warning"/);
    assert.match(panelSrc, /testID="planning-map-snapshot-id"/);
    assert.match(panelSrc, /pendingPlan\.mapSnapshotId \?\? meta\.mapSnapshotId/);
    assert.match(panelSrc, /testID="planning-queried-tools"/);
    assert.match(panelSrc, /来源：服务地图/);
    assert.match(panelSrc, /来源：领域本体/);
    assert.match(panelSrc, /来源：服务地图 \+ 本体/);
    assert.match(panelSrc, /来源：本地索引回退/);
    assert.match(panelSrc, /来源：未申报（历史提案）/);
    assert.match(panelSrc, /testID=\{`planning-repo-service-meta-\$\{repo\.key\}`\}/);
    assert.match(panelSrc, /openAnomalyCount > 0/);
    assert.match(panelSrc, /展开拓扑明细/);
    assert.match(panelSrc, /收起拓扑明细/);
    assert.doesNotMatch(panelSrc, /repo\.blockingIssues\.join\("；"\)/);

    // 5c. RepoSetsScreen AST 契约检查
    const settingsPath = path.join(PLUGIN_ROOT, "client", "settings", "RepoSetsScreen.tsx");
    const settingsSrc = await fs.readFile(settingsPath, "utf8");
    const settingsAst = ts.createSourceFile(settingsPath, settingsSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    assert.ok(settingsAst.statements.length > 0);
    assert.match(settingsSrc, /testID="ai-settings-require-service-map-source"/);
    assert.match(settingsSrc, /HostSettingsSwitch/);
    assert.match(settingsSrc, /默认关闭（软门禁）/);
    assert.match(settingsSrc, /开启后（硬门禁）/);
  });

  it("6. proposal_ready -> unlockPlanningSession 保留来源三字段、mapSnapshotId 与 releaseOrder 并脱敏写入 AGENTS.md", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "plan-source-unlock-"));
    tempDirs.push(tmpRoot);
    const repoA = await createTempGitRepo(tmpRoot, "order-svc", "main");
    const softSettings: MultiRepoSettings = {
      ...DEFAULT_MULTI_REPO_SETTINGS,
      workspaceBaseDir: path.join(tmpRoot, "workspaces"),
      ai: { ...DEFAULT_MULTI_REPO_SETTINGS.ai, requireServiceMapSource: false },
    };
    const { api } = createMockPaseo([
      { projectId: "proj-order", projectDisplayName: "order-svc", projectRootPath: repoA },
    ]);
    const index = new MultiRepoIndex();
    const registry = new AiSessionPlanningRegistry();

    const started = await startAiSessionPlanning(
      api,
      softSettings,
      { requirementText: "调整订单状态流转并跳过拉仓解锁", slug: "order-unlock-source" },
      { index, registry },
    );
    const secretToken = "sk-unlock-secret-1234567890abcd";
    const proposal = await submitPlanningProposal(
      api,
      softSettings,
      started.workspaceId,
      {
        planSource: "local_index",
        queriedTools: ["resolveWorkspaceBlueprint"],
        fallbackReason: `服务地图超时，回退本地索引（Authorization: Bearer ${secretToken}）`,
        mapSnapshotId: "snap-unlock-1",
        releaseOrder: ["order-svc"],
        repos: [
          {
            alias: "order-svc",
            projectId: "proj-order",
            repoRoot: repoA,
            baseBranch: "main",
            branch: "feat/order-unlock-source",
          },
        ],
      },
      { index, registry },
    );
    assert.equal(index.get(started.workspaceId)?.planningPhase, "proposal_ready");

    const unlocked = await unlockPlanningSession(
      api,
      softSettings,
      { workspaceId: started.workspaceId },
      { index, registry },
    );
    assert.equal(unlocked.unlocked, true);
    assert.equal(unlocked.planningPhase, "ready");
    assert.equal(unlocked.meta.requirementContext?.planSource, "local_index");
    assert.deepEqual(unlocked.meta.requirementContext?.queriedTools, ["resolveWorkspaceBlueprint"]);
    assert.equal(unlocked.meta.requirementContext?.fallbackReason, proposal.pendingPlan.fallbackReason);
    assert.equal(unlocked.meta.requirementContext?.fallbackReason?.includes(secretToken), false);
    assert.equal(unlocked.meta.requirementContext?.mapSnapshotId, "snap-unlock-1");
    assert.deepEqual(unlocked.meta.requirementContext?.releaseOrder, ["order-svc"]);

    const agentsPath = path.join(started.meta.rootDir, "AGENTS.md");
    const agentsMd = await fs.readFile(agentsPath, "utf8");
    assert.equal(isUnmodifiedManagedAgentsMd(agentsMd), true);
    assert.equal(await isUnmodifiedManagedAgentsMdFile(agentsPath), true);
    assert.match(agentsMd, /规划来源：本地索引回退（已查工具：`resolveWorkspaceBlueprint`）/);
    assert.match(agentsMd, /回退说明：服务地图超时，回退本地索引/);
    assert.match(agentsMd, /服务地图快照 ID：`snap-unlock-1`/);
    assert.match(agentsMd, /建议发布顺序：`order-svc`/);
    assert.equal(agentsMd.includes(secretToken), false);
  });
});
