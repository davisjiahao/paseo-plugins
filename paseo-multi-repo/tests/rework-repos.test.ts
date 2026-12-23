import "./isolate-bridges";
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import type { PaseoWorkspaceCreateOptions } from "@getpaseo/client";
import {
  derivePlanningPanelActions,
  isBatchProvisionAllDone,
  resolveEffectivePlanningPhase,
} from "../client/wizard/ai-workspace-model";
import {
  type AiSessionPlanningPaseoApi,
  AiSessionPlanningRegistry,
  applyReworkRepoBranchDefaults,
  approveAndCommitPlan,
  buildPlanningInitialPrompt,
  startAiSessionPlanning,
  submitPlanningProposal,
} from "../server/ai-session-planning";
import {
  CLAIM_BRIDGE_CALLER_PLUGIN,
  CLAIM_BRIDGE_PROTOCOL_VERSION,
  type ClaimBridgeHandle,
  type ClaimBridgeResponse,
  startClaimBridge,
} from "../server/claim-bridge";
import { MultiRepoIndex } from "../server/multi-repo-index";
import { runGitRaw } from "../server/git-exec";
import { hydrateWorkspacePlan } from "../server/plan-hydrator";
import { createSingleWorktree, tryFetchSingleOriginBranch } from "../server/provisioner";
import {
  DEFAULT_MULTI_REPO_SETTINGS,
  type MultiRepoMeta,
  type MultiRepoSettings,
  PlanningSeedContextSchema,
  PlanningSeedReworkRepoSchema,
  StartAiSessionPlanningInputSchema,
  type WorkspacePlan,
  type WorkspacePlanRepo,
} from "../shared/schema";

const execFile = promisify(execFileCb);

async function runGitCmd(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd });
  return stdout.trim();
}

const tempDirs: string[] = [];
const activeBridges: ClaimBridgeHandle[] = [];

async function mkTmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpath(dir);
}

async function waitForFile(filePath: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(filePath);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  throw new Error(`等待文件超时: ${filePath}`);
}

function createMockPlanningPaseo(
  projects: Array<{ projectId: string; projectDisplayName: string; projectRootPath: string }> = [],
) {
  let wsSeq = 0;
  let agentSeq = 0;
  const workspaces = new Map<
    string,
    { id: string; title: string; directory: string; metadata: Record<string, unknown> }
  >();

  const api: AiSessionPlanningPaseoApi = {
    projects: {
      async list() {
        return { projects };
      },
    },
    providers: {
      async listAvailable() {
        return {
          providers: [{ provider: "claude", available: true }],
          fetchedAt: new Date().toISOString(),
          requestId: "req-1",
        };
      },
      async listModels(provider: string) {
        return {
          provider,
          models: [{ provider, id: "sonnet-4", label: "Sonnet 4", isDefault: true }],
          fetchedAt: new Date().toISOString(),
          requestId: "req-2",
        };
      },
      async listModes(provider: string) {
        return {
          provider,
          modes: [
            { id: "plan", label: "Plan" },
            { id: "default", label: "Default" },
          ],
          fetchedAt: new Date().toISOString(),
          requestId: "req-3",
        };
      },
    },
    workspaces: {
      async list() {
        return {
          entries: [...workspaces.values()].map((ws) => ({
            id: ws.id,
            title: ws.title,
            directory: ws.directory,
            metadata: ws.metadata,
          })),
        };
      },
      ref(id: string) {
        const ws = workspaces.get(id);
        return {
          id,
          get directory() {
            return ws?.directory ?? null;
          },
          get metadata() {
            return ws?.metadata ?? null;
          },
          async refresh() {
            if (!ws) return null;
            return {
              workspaceDirectory: ws.directory,
              directory: ws.directory,
              metadata: ws.metadata,
            };
          },
          async setMetadata(patch: Record<string, unknown>) {
            if (ws) {
              ws.metadata = { ...ws.metadata, ...patch };
            }
          },
          async archive() {
            workspaces.delete(id);
            return { workspaceId: id, error: null };
          },
          agents: {
            async create() {
              agentSeq += 1;
              return {
                id: `agent-${agentSeq}`,
                async send() {
                  return { ok: true };
                },
                async archive() {
                  return { ok: true };
                },
                async refresh() {
                  return { agent: { id: `agent-${agentSeq}`, status: "idle", archivedAt: null } };
                },
              };
            },
          },
        };
      },
      async create(opts: PaseoWorkspaceCreateOptions) {
        wsSeq += 1;
        const id = `ws-rework-${wsSeq}`;
        const directory =
          opts.source?.kind === "directory"
            ? opts.source.path
            : opts.source?.kind === "worktree"
              ? (opts.source.cwd ?? "")
              : "";
        const ws = {
          id,
          title: opts.title ?? id,
          directory,
          metadata: { ...(opts.metadata ?? {}) },
        };
        workspaces.set(id, ws);
        return api.workspaces.ref(id);
      },
    },
    agents: {
      async list() {
        return { entries: [] };
      },
    },
  };

  return { api, workspaces };
}

function makePlanRepo(overrides: Partial<WorkspacePlanRepo> = {}): WorkspacePlanRepo {
  return {
    key: "repo-1",
    selected: true,
    serviceName: "order-service",
    alias: "order-service",
    sourceKind: "registered",
    projectId: "proj-1",
    repoRoot: "/tmp/order-service",
    gitUrl: null,
    branchMode: "branch-off",
    baseBranch: null,
    branch: "feat/default-slug",
    reason: "",
    availableLocalBranches: [],
    availableRemoteBranches: [],
    occupiedByWorktrees: {},
    blockingIssues: [],
    ...overrides,
  };
}

afterEach(async () => {
  while (activeBridges.length > 0) {
    activeBridges.pop()?.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("paseo-multi-repo seedContext.reworkRepos 原生返工原分支支持", () => {
  it("1. Schema 与 claim-bridge 契约校验：保留合法 reworkRepos、拒绝危险分支名", async () => {
    // 1.1 合法条目解析（对齐 melos-hub MultiRepoClaimReworkRepo）
    const validInput = StartAiSessionPlanningInputSchema.parse({
      requirementText: "返工修复 BAOX-1634 缺陷",
      melosIssueIdentifier: "BAOX-1634",
      seedContext: {
        domain: "车险",
        reworkRepos: [
          {
            repo: "order-service",
            featureBranch: "feat/baox-1634",
            baseBranch: "main",
            commitSha: "abcdef1234567890",
            status: "failed",
            isFailed: true,
          },
          {
            repo: "contract-idl",
            featureBranch: "feat/baox-1634-idl",
            baseBranch: null,
            commitSha: null,
            status: "passed",
            isFailed: false,
          },
        ],
      },
    });
    assert.equal(validInput.seedContext?.reworkRepos?.length, 2);
    assert.equal(validInput.seedContext?.reworkRepos?.[0]?.featureBranch, "feat/baox-1634");
    assert.equal(validInput.seedContext?.reworkRepos?.[0]?.isFailed, true);

    // 1.2 拒绝各类危险分支名
    const dangerousBranches = [
      "--upload-pack=evil",
      "-c",
      "../escape",
      "feat/..bad",
      "feat/has space",
      "feat/ctrl\x07char",
      "/leading-slash",
      "trailing.lock",
    ];
    for (const badBranch of dangerousBranches) {
      const parsed = PlanningSeedReworkRepoSchema.safeParse({
        repo: "order-service",
        featureBranch: badBranch,
      });
      assert.equal(parsed.success, false, `危险分支名应被拒绝: ${JSON.stringify(badBranch)}`);
    }

    // 1.3 claim-bridge 端到端透传合法 reworkRepos，且 fail-closed 拦截危险分支名
    const tmp = await mkTmpDir("rework-bridge-");
    const bridgeDir = path.join(tmp, "claim-bridge");
    const workspaceBaseDir = path.join(tmp, "multi-workspaces");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir };
    const { api: paseo } = createMockPlanningPaseo();
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const bridge = startClaimBridge({
      bridgeDir,
      pollIntervalMs: 40,
      debounceMs: 10,
      cleanupIntervalMs: 60_000,
      execute: (input) => startAiSessionPlanning(paseo, settings, input, { registry, index }),
    });
    activeBridges.push(bridge);

    const now = Date.now();
    const okReqId = "req_rework_ok_01";
    await fs.mkdir(bridge.requestsDir, { recursive: true });
    await fs.writeFile(
      path.join(bridge.requestsDir, `req-${okReqId}.json`),
      JSON.stringify({
        version: CLAIM_BRIDGE_PROTOCOL_VERSION,
        requestId: okReqId,
        callerPlugin: CLAIM_BRIDGE_CALLER_PLUGIN,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 60_000).toISOString(),
        input: {
          requirementText: "BAOX-1634 返工修复校验逻辑",
          slug: "baox-1634-rework",
          melosIssueIdentifier: "BAOX-1634",
          seedContext: {
            domain: "车险",
            reworkRepos: [
              {
                repo: "order-service",
                featureBranch: "feat/baox-1634",
                baseBranch: "main",
                commitSha: "1122334455667788",
                status: "failed",
                isFailed: true,
              },
            ],
          },
        },
      }),
      "utf8",
    );

    const okResPath = path.join(bridge.responsesDir, `res-${okReqId}.json`);
    await waitForFile(okResPath);
    const okRes = JSON.parse(await fs.readFile(okResPath, "utf8")) as ClaimBridgeResponse<{
      workspaceId: string;
      meta: MultiRepoMeta;
    }>;
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.deepEqual(okRes.result.meta.seedContext?.reworkRepos, [
        {
          repo: "order-service",
          featureBranch: "feat/baox-1634",
          baseBranch: "main",
          commitSha: "1122334455667788",
          status: "failed",
          isFailed: true,
        },
      ]);
    }

    const badReqId = "req_rework_bad_02";
    await fs.writeFile(
      path.join(bridge.requestsDir, `req-${badReqId}.json`),
      JSON.stringify({
        version: CLAIM_BRIDGE_PROTOCOL_VERSION,
        requestId: badReqId,
        callerPlugin: CLAIM_BRIDGE_CALLER_PLUGIN,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 60_000).toISOString(),
        input: {
          requirementText: "注入危险分支名测试",
          seedContext: {
            reworkRepos: [
              {
                repo: "order-service",
                featureBranch: "--upload-pack=pwn",
              },
            ],
          },
        },
      }),
      "utf8",
    );

    const badResPath = path.join(bridge.responsesDir, `res-${badReqId}.json`);
    await waitForFile(badResPath);
    const badRes = JSON.parse(await fs.readFile(badResPath, "utf8")) as ClaimBridgeResponse<unknown>;
    assert.equal(badRes.ok, false);
    if (!badRes.ok) {
      assert.equal(badRes.errorCode, "INVALID_INPUT");
    }

    // 确认空 seedContext 向后兼容
    const legacy = PlanningSeedContextSchema.parse({ domain: "寿险" });
    assert.equal(legacy.reworkRepos, undefined);
    registry.disposeAll();
  });

  it("2. buildPlanningInitialPrompt 渲染返工清单：失败仓排最前、含 --ref 与 checkout-branch 指引，无清单零输出", async () => {
    const { api: paseo } = createMockPlanningPaseo();
    const baseMeta: MultiRepoMeta = {
      version: 1,
      kind: "multi-repo",
      slug: "baox-1634-rework",
      rootDir: "/tmp/ws/baox-1634-rework",
      repos: [],
      reviewedHashes: {},
      serviceAuditLog: [],
      planningOrigin: "ai-session",
      planningPhase: "planning",
      originalRequirementText: "修复 BAOX-1634 核保报错",
      seedContext: {
        domain: "车险",
        reworkRepos: [
          {
            repo: "policy-gateway",
            featureBranch: "feat/baox-1634-gw",
            baseBranch: "main",
            status: "passed",
            isFailed: false,
          },
          {
            repo: "order-service",
            featureBranch: "feat/baox-1634-order",
            baseBranch: "release/2026",
            commitSha: "deadbeef1234",
            status: "failed",
            isFailed: true,
          },
          {
            repo: "billing-core",
            featureBranch: "feat/baox-1634-bill",
            status: "FAILED",
          },
        ],
      },
    };

    const promptWithRework = await buildPlanningInitialPrompt(paseo, DEFAULT_MULTI_REPO_SETTINGS, baseMeta);
    assert.match(promptWithRework, /## 返工原分支清单（seedContext\.reworkRepos）/);
    assert.match(promptWithRework, /branchMode:\s*"checkout-branch"/);
    assert.match(promptWithRework, /--ref feat\/baox-1634-order/);
    assert.match(promptWithRework, /\[FAILED · 优先定点续改\]/);
    assert.match(promptWithRework, /\[已通过 · 保持不动或按需只读 reference\]/);

    // 断言失败仓（order-service 与 billing-core）均排在已通过仓（policy-gateway）之前
    const idxOrder = promptWithRework.indexOf("`order-service`");
    const idxBilling = promptWithRework.indexOf("`billing-core`");
    const idxGateway = promptWithRework.indexOf("`policy-gateway`");
    assert.ok(idxOrder > 0 && idxBilling > 0 && idxGateway > 0);
    assert.ok(idxOrder < idxGateway, "isFailed=true 的缺陷仓应排在已通过仓之前");
    assert.ok(idxBilling < idxGateway, "status=FAILED 的缺陷仓应排在已通过仓之前");

    // 无 reworkRepos 时零额外区块输出
    const promptWithoutRework = await buildPlanningInitialPrompt(paseo, DEFAULT_MULTI_REPO_SETTINGS, {
      ...baseMeta,
      seedContext: { domain: "车险" },
    });
    assert.equal(promptWithoutRework.includes("返工原分支清单"), false);
    assert.equal(promptWithoutRework.includes("[FAILED · 优先定点续改]"), false);
  });

  it("3. 确定性返工原分支纠偏：模型漏填/误填 branch-off 自动转 checkout-branch，reference/未命中仓不变，用户后续手工覆写生效", async () => {
    const reworkRepos = [
      {
        repo: "Team/Order-Service.git",
        featureBranch: "feat/baox-1634-order",
        baseBranch: "release/2026",
        status: "failed",
        isFailed: true,
      },
      {
        repo: "billing-core",
        featureBranch: "feat/baox-1634-bill",
        baseBranch: "main",
        status: "failed",
        isFailed: true,
      },
      {
        repo: "contract-idl",
        featureBranch: "feat/baox-1634-idl",
        baseBranch: "main",
        status: "passed",
        isFailed: false,
      },
    ];

    const corrected = applyReworkRepoBranchDefaults(
      [
        // 命中 alias（忽略大小写与 .git），模型误用 branch-off 且填了新分支名
        makePlanRepo({
          key: "k-order",
          alias: "order-service",
          serviceName: "订单服务",
          branchMode: "branch-off",
          branch: "feat/new-wrong-branch",
          baseBranch: null,
        }),
        // 命中 gitUrl basename，模型漏填 branchMode（默认 branch-off）
        makePlanRepo({
          key: "k-bill",
          alias: "bill",
          serviceName: "计费中心",
          repoRoot: null,
          gitUrl: "git@git.example.com:fin/billing-core.git",
          branchMode: "branch-off",
          branch: "feat/auto-slug",
          baseBranch: null,
        }),
        // 命中 reworkRepos 但 role === "reference"，必须保持原样不受影响
        makePlanRepo({
          key: "k-idl",
          alias: "contract-idl",
          serviceName: "contract-idl",
          role: "reference",
          branchMode: "branch-off",
          baseBranch: "main",
          branch: "main",
        }),
        // 未命中 reworkRepos，保持原样
        makePlanRepo({
          key: "k-other",
          alias: "new-helper-svc",
          serviceName: "new-helper-svc",
          repoRoot: "/tmp/new-helper-svc",
          branchMode: "branch-off",
          baseBranch: "main",
          branch: "feat/baox-1634-helper",
        }),
      ],
      reworkRepos,
      { defaultAutoBranch: "feat/auto-slug" },
    );

    assert.equal(corrected[0]!.branchMode, "checkout-branch");
    assert.equal(corrected[0]!.branch, "feat/baox-1634-order");
    assert.equal(corrected[0]!.baseBranch, "release/2026");
    assert.deepEqual(corrected[0]!.reworkAutoCorrected, {
      proposedBranchMode: "branch-off",
      proposedBranch: "feat/new-wrong-branch",
      correctedBranch: "feat/baox-1634-order",
    });

    assert.equal(corrected[1]!.branchMode, "checkout-branch");
    assert.equal(corrected[1]!.branch, "feat/baox-1634-bill");
    assert.equal(corrected[1]!.baseBranch, "main");
    assert.deepEqual(corrected[1]!.reworkAutoCorrected, {
      proposedBranchMode: "branch-off",
      proposedBranch: "feat/auto-slug",
      correctedBranch: "feat/baox-1634-bill",
    });

    assert.equal(corrected[2]!.role, "reference");
    assert.equal(corrected[2]!.branchMode, "branch-off");
    assert.equal(corrected[2]!.branch, "main");
    assert.equal(corrected[2]!.reworkAutoCorrected, undefined);

    assert.equal(corrected[3]!.branchMode, "branch-off");
    assert.equal(corrected[3]!.branch, "feat/baox-1634-helper");
    assert.equal(corrected[3]!.reworkAutoCorrected, undefined);

    // 未发生纠偏（AI 已经正确传入 checkout-branch + 原 featureBranch）时应省略 reworkAutoCorrected
    const unchanged = applyReworkRepoBranchDefaults(
      [
        makePlanRepo({
          key: "k-exact",
          alias: "order-service",
          branchMode: "checkout-branch",
          branch: "feat/baox-1634-order",
          baseBranch: "release/2026",
        }),
      ],
      reworkRepos,
    );
    assert.equal(unchanged[0]!.reworkAutoCorrected, undefined);

    // 集成测试：通过 startAiSessionPlanning -> submitPlanningProposal -> approveAndCommitPlan（用户手工改回 branch-off）
    const tmp = await mkTmpDir("rework-submit-");
    const repoDir = path.join(tmp, "order-service");
    await fs.mkdir(repoDir, { recursive: true });
    await runGitCmd(repoDir, ["init", "-b", "main"]);
    await runGitCmd(repoDir, ["config", "user.name", "Test"]);
    await runGitCmd(repoDir, ["config", "user.email", "test@example.com"]);
    await fs.writeFile(path.join(repoDir, "a.txt"), "v1\n", "utf8");
    await runGitCmd(repoDir, ["add", "a.txt"]);
    await runGitCmd(repoDir, ["commit", "-m", "init"]);
    // 本地已存在原特性分支 feat/baox-1634（若模型误走 branch-off 会撞 target_branch_exists_local）
    await runGitCmd(repoDir, ["branch", "feat/baox-1634"]);

    const workspaceBaseDir = path.join(tmp, "multi-workspaces");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir };
    const { api: paseo } = createMockPlanningPaseo([
      { projectId: "proj-order", projectDisplayName: "order-service", projectRootPath: repoDir },
    ]);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const started = await startAiSessionPlanning(
      paseo,
      settings,
      {
        requirementText: "返工修复 order-service 缺陷",
        slug: "baox-1634-fix",
        seedContext: {
          reworkRepos: [
            {
              repo: "order-service",
              featureBranch: "feat/baox-1634",
              baseBranch: "main",
              isFailed: true,
            },
          ],
        },
      },
      { registry, index },
    );

    // 模型在提案时误填了 branchMode: "branch-off" 且想按工单新建分支
    const proposed = await submitPlanningProposal(
      paseo,
      settings,
      started.workspaceId,
      {
        planSource: "service_map",
        queriedTools: ["resolveWorkspaceBlueprint"],
        repos: [
          {
            alias: "order-service",
            serviceName: "order-service",
            projectId: "proj-order",
            repoRoot: repoDir,
            branchMode: "branch-off",
            branch: "feat/baox-1634-new-attempt",
          },
        ],
      },
      { registry, index },
    );

    const proposedRepo = proposed.pendingPlan.repos[0]!;
    assert.equal(proposedRepo.branchMode, "checkout-branch");
    assert.equal(proposedRepo.branch, "feat/baox-1634");
    assert.equal(proposedRepo.baseBranch, "main");
    assert.deepEqual(proposedRepo.blockingIssues, []);

    // 用户在面板显式手工改回 branch-off 并换用新分支名，approveAndCommitPlan 必须尊重用户覆写
    const userOverriddenRepo: WorkspacePlanRepo = {
      ...proposedRepo,
      branchMode: "branch-off",
      baseBranch: "main",
      branch: "feat/user-manual-branch",
    };
    const committed = await approveAndCommitPlan(
      paseo,
      settings,
      {
        workspaceId: started.workspaceId,
        expectedPlanVersion: proposed.pendingPlan.planVersion,
        repos: [userOverriddenRepo],
      },
      { registry, index },
    );
    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) {
      await activeTask.promise;
    }
    assert.equal(committed.accepted, true);
    const wtPath = path.join(started.meta.rootDir, "order-service");
    const actualBranch = await runGitCmd(wtPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    assert.equal(actualBranch, "feat/user-manual-branch");
    registry.disposeAll();
  });

  it("4. 真实临时 Git 仓 + bare remote 端到端：云端推新分支（本地未 fetch）→ 水合不误报缺失 → provisioner 按需 fetch 并 checkout-branch 检出", async () => {
    const tmp = await mkTmpDir("rework-bare-e2e-");
    const bareRemote = path.join(tmp, "origin.git");
    const cloudClone = path.join(tmp, "cloud-clone");
    const localClone = path.join(tmp, "local-clone");

    // 1. 初始化 bare remote 与主干 main
    await runGitCmd(tmp, ["init", "--bare", bareRemote]);
    await runGitCmd(tmp, ["clone", bareRemote, cloudClone]);
    await runGitCmd(cloudClone, ["config", "user.name", "Cloud Agent"]);
    await runGitCmd(cloudClone, ["config", "user.email", "cloud@example.com"]);
    await runGitCmd(cloudClone, ["checkout", "-b", "main"]);
    await fs.writeFile(path.join(cloudClone, "README.md"), "# demo\n", "utf8");
    await runGitCmd(cloudClone, ["add", "README.md"]);
    await runGitCmd(cloudClone, ["commit", "-m", "initial commit"]);
    await runGitCmd(cloudClone, ["push", "-u", "origin", "main"]);
    await runGitCmd(bareRemote, ["symbolic-ref", "HEAD", "refs/heads/main"]);

    // 2. 用户本地克隆（此时只有 main）
    await runGitCmd(tmp, ["clone", bareRemote, localClone]);

    // 3. 云端 Agent 新建并 push 特性分支 feat/baox-rework，但 localClone 尚未执行 git fetch
    await runGitCmd(cloudClone, ["checkout", "-b", "feat/baox-rework"]);
    await fs.writeFile(path.join(cloudClone, "fix.ts"), "export const fixed = true;\n", "utf8");
    await runGitCmd(cloudClone, ["add", "fix.ts"]);
    await runGitCmd(cloudClone, ["commit", "-m", "cloud rework commit"]);
    await runGitCmd(cloudClone, ["push", "origin", "feat/baox-rework"]);
    const cloudHeadSha = await runGitCmd(cloudClone, ["rev-parse", "HEAD"]);

    // 核实本地 refs 确实没有该分支（既无 heads 也无 remotes/origin）
    const localHeads = await runGitCmd(localClone, ["for-each-ref", "--format=%(refname)"]);
    assert.equal(localHeads.includes("feat/baox-rework"), false, "前置条件：本地尚未 fetch 新分支");

    // 4. hydrateWorkspacePlan：checkout-branch 指向云端新分支不得误报 checkout_branch_missing
    const { api: paseo } = createMockPlanningPaseo([
      { projectId: "proj-local", projectDisplayName: "demo-svc", projectRootPath: localClone },
    ]);
    const draftPlan: WorkspacePlan = {
      requirementText: "返工续改 demo-svc 的 feat/baox-rework 分支",
      requirementSummary: "返工续改 demo-svc",
      hasSubstantiveText: true,
      externalOnlyFailedResolvedByUser: false,
      externalRefs: [],
      title: "返工续改",
      slug: "rework-e2e",
      workspaceKind: "multi",
      workspaceKindLockedMulti: true,
      repos: [
        makePlanRepo({
          key: "demo-svc-1",
          alias: "demo-svc",
          serviceName: "demo-svc",
          projectId: "proj-local",
          repoRoot: localClone,
          branchMode: "checkout-branch",
          baseBranch: "main",
          branch: "feat/baox-rework",
        }),
      ],
      globalBlockingIssues: [],
      warnings: [],
    };

    const hydrated = await hydrateWorkspacePlan(draftPlan, false, {
      paseo: paseo as Parameters<typeof hydrateWorkspacePlan>[2]["paseo"],
      settings: DEFAULT_MULTI_REPO_SETTINGS,
    });
    const hydratedRepo = hydrated.plan.repos[0]!;
    assert.equal(
      hydratedRepo.blockingIssues.some((i) => i.code === "checkout_branch_missing"),
      false,
      `不应误报 checkout_branch_missing，实际阻断: ${JSON.stringify(hydratedRepo.blockingIssues)}`,
    );
    assert.equal(hydratedRepo.remoteBranchPendingFetch, true);
    assert.ok(hydratedRepo.availableRemoteBranches.includes("origin/feat/baox-rework"));
    assert.equal(hydrated.gate.canConfirm, true);

    // 4.1 负例：远端也不存在的分支仍必须精确报 checkout_branch_missing
    const missingHydrated = await hydrateWorkspacePlan(
      {
        ...draftPlan,
        repos: [
          makePlanRepo({
            key: "demo-svc-missing",
            alias: "demo-svc",
            serviceName: "demo-svc",
            projectId: "proj-local",
            repoRoot: localClone,
            branchMode: "checkout-branch",
            baseBranch: "main",
            branch: "feat/really-missing-branch",
          }),
        ],
      },
      false,
      {
        paseo: paseo as Parameters<typeof hydrateWorkspacePlan>[2]["paseo"],
        settings: DEFAULT_MULTI_REPO_SETTINGS,
      },
    );
    assert.ok(
      missingHydrated.plan.repos[0]!.blockingIssues.some((i) => i.code === "checkout_branch_missing"),
      "本地与远端均不存在的分支仍须报 checkout_branch_missing",
    );

    // 4.2 HTTPS origin URL 路径应走 probeRemoteBranchesFn（受控只读 ls-remote）
    let probedUrl: string | null = null;
    const httpsRepoDir = path.join(tmp, "https-origin-repo");
    await fs.mkdir(httpsRepoDir, { recursive: true });
    await runGitCmd(httpsRepoDir, ["init", "-b", "main"]);
    await runGitCmd(httpsRepoDir, ["config", "user.name", "Test"]);
    await runGitCmd(httpsRepoDir, ["config", "user.email", "test@example.com"]);
    await fs.writeFile(path.join(httpsRepoDir, "README.md"), "ok\n", "utf8");
    await runGitCmd(httpsRepoDir, ["add", "README.md"]);
    await runGitCmd(httpsRepoDir, ["commit", "-m", "init"]);
    await runGitCmd(httpsRepoDir, ["remote", "add", "origin", "https://git.example.com/team/https-origin-repo.git"]);

    const httpsHydrated = await hydrateWorkspacePlan(
      {
        ...draftPlan,
        repos: [
          makePlanRepo({
            key: "https-1",
            alias: "https-origin-repo",
            serviceName: "https-origin-repo",
            projectId: null,
            repoRoot: httpsRepoDir,
            branchMode: "checkout-branch",
            baseBranch: "main",
            branch: "feat/cloud-pushed-https",
          }),
        ],
      },
      false,
      {
        paseo: paseo as Parameters<typeof hydrateWorkspacePlan>[2]["paseo"],
        settings: DEFAULT_MULTI_REPO_SETTINGS,
        probeRemoteBranchesFn: async (url) => {
          probedUrl = url;
          return {
            ok: true,
            defaultBranch: "main",
            availableRemoteBranches: ["main", "feat/cloud-pushed-https"],
            branchShas: { main: "a".repeat(40), "feat/cloud-pushed-https": "b".repeat(40) },
            headSha: "a".repeat(40),
          };
        },
      },
    );
    assert.equal(probedUrl, "https://git.example.com/team/https-origin-repo.git");
    assert.equal(httpsHydrated.plan.repos[0]!.remoteBranchPendingFetch, true);
    assert.deepEqual(httpsHydrated.plan.repos[0]!.blockingIssues, []);

    // 5. provisioner.createSingleWorktree：自动 fetch 远端单分支并检出到独立 worktree，校验 HEAD SHA 与分支名精确一致
    const wtDir = path.join(tmp, "worktrees", "demo-svc");
    await fs.mkdir(path.dirname(wtDir), { recursive: true });
    const attempt = await createSingleWorktree(localClone, wtDir, {
      projectId: "proj-local",
      repoRoot: localClone,
      alias: "demo-svc",
      baseBranch: "main",
      branch: "feat/baox-rework",
      branchMode: "checkout-branch",
    });

    assert.equal(attempt.branch, "feat/baox-rework");
    assert.equal(attempt.createdNewBranch, true);
    assert.equal(attempt.fetchedFromRemote, true);
    assert.equal(attempt.ownedNewBranch?.branch, "feat/baox-rework");
    assert.equal(attempt.ownedNewBranch?.expectedSha, cloudHeadSha);

    const wtHeadSha = await runGitCmd(wtDir, ["rev-parse", "HEAD"]);
    const wtBranch = await runGitCmd(wtDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    assert.equal(wtHeadSha, cloudHeadSha);
    assert.equal(wtBranch, "feat/baox-rework");
    const fixedContent = await fs.readFile(path.join(wtDir, "fix.ts"), "utf8");
    assert.match(fixedContent, /fixed = true/);

    // 6. 已占用 worktree 排他拦截依然生效
    const wtDir2 = path.join(tmp, "worktrees", "demo-svc-dup");
    await assert.rejects(
      () =>
        createSingleWorktree(localClone, wtDir2, {
          projectId: "proj-local",
          repoRoot: localClone,
          alias: "demo-svc-dup",
          baseBranch: "main",
          branch: "feat/baox-rework",
          branchMode: "checkout-branch",
        }),
      /已被现有 worktree 占用/,
    );
  });

  it("5. 前端静态审计与终态门禁：MultiRepoPlanningPanel.tsx 零 HTML/window/嵌套 Pressable、去黑话、reworkAutoCorrected 与 done===total 终态闭环", async () => {
    const panelPath = path.resolve(__dirname, "../client/wizard/MultiRepoPlanningPanel.tsx");
    const source = await fs.readFile(panelPath, "utf8");

    // 保留关键 testID 与新 UX 契约文案
    assert.ok(source.includes('testID="planning-rework-repos-banner"'), "应包含返工原分支只读提示容器");
    assert.ok(source.includes('testID="planning-approve-commit-btn"'), "应保留确认建仓按钮 testID");
    assert.ok(source.includes("返工原分支基线"), "应包含升级后的返工原分支基线标题");
    assert.ok(source.includes("检出原分支"), "应将 --ref 替换为自然语言「检出原分支」");
    assert.ok(source.includes("规划会话运行中"), "应将 active 替换为自然语言「规划会话运行中」");
    assert.ok(source.includes("启动开发会话"), "应将新建开发 Lead 替换为「启动开发会话」");
    assert.ok(source.includes("刷新提案"), "刷新按钮应具备清晰「刷新提案」文案");
    assert.ok(source.includes("自动防偏保护已触发"), "提案卡应高亮自动防偏保护文案");
    assert.ok(source.includes("远端分支探测就绪 · 建仓时将按需拉取同步"), "提案卡应展示按需 fetch 探测就绪胶囊");
    assert.ok(source.includes("手动改分支"), "提案卡应保留轻量手动改分支覆盖入口");
    assert.ok(source.includes("✓ 工作区已就绪"), "建仓完成应展示「✓ 工作区已就绪」终态");
    assert.ok(source.includes("远端按需 fetch 已同步"), "终态应支持展示远端按需 fetch 已同步徽标");
    assert.ok(source.includes("已自动纠偏"), "终态应支持展示已自动纠偏徽标");
    assert.ok(source.includes("进入开发会话 →"), "终态应提供「进入开发会话 →」主 CTA");
    assert.ok(source.includes("reworkAutoCorrected"), "应消费 reworkAutoCorrected 字段");
    assert.ok(source.includes("resolveEffectivePlanningPhase"), "应接入 done===total 终态门禁");

    // 黑话与旧文案清零断言
    assert.equal(source.includes("--ref"), false, "MultiRepoPlanningPanel.tsx 不得再裸露 --ref 黑话");
    assert.equal(source.includes("含 0 个失败仓"), false, "0 失败时不得再显示「含 0 个失败仓」");
    assert.equal(source.includes("规划会话状态："), false, "不得再裸露「规划会话状态：active」原始状态文案");
    assert.equal(source.includes("新建开发 Lead"), false, "不得再裸露「新建开发 Lead」黑话");

    // 零 HTML DOM 标签
    const htmlTagRegex = /<(?:div|span|p|button|input|textarea|select|option|form|ul|ol|li|a|table|thead|tbody|tr|td|th|h[1-6]|img|label|section|header|footer|nav)\b/i;
    assert.equal(htmlTagRegex.test(source), false, "MultiRepoPlanningPanel.tsx 不得包含 HTML DOM 标签");

    // 零 window. / document.
    assert.equal(/\b(?:window|document)\./.test(source), false, "MultiRepoPlanningPanel.tsx 不得引用 window. 或 document.");

    // 零嵌套 <Pressable>
    const pressableTokens = source.match(/<Pressable\b[^>]*\/?>|<\/Pressable>/g) ?? [];
    let depth = 0;
    let maxDepth = 0;
    for (const token of pressableTokens) {
      if (token.startsWith("</Pressable")) {
        depth -= 1;
        assert.ok(depth >= 0, "Pressable 闭合标签不匹配");
      } else if (!token.endsWith("/>")) {
        depth += 1;
        if (depth > maxDepth) maxDepth = depth;
      }
    }
    assert.equal(depth, 0, "Pressable 开闭标签应配对");
    assert.ok(maxDepth <= 1, `MultiRepoPlanningPanel.tsx 检测到嵌套 <Pressable>（最大深度 ${maxDepth}）`);

    // done === total 终态门禁纯逻辑验证（覆盖正常完成 + 边界/失败/取消态）
    const doneBatch = {
      txnId: "txn-1",
      status: "running" as const,
      total: 1,
      completed: 1,
      steps: [{ alias: "svc-a", status: "done" as const, fetchedFromRemote: true, checkedOutSha: "383e25cd" }],
      updatedAt: new Date().toISOString(),
    };
    assert.equal(isBatchProvisionAllDone(doneBatch), true);
    assert.equal(resolveEffectivePlanningPhase("provisioning", doneBatch), "ready");

    const actionsWhenAllDone = derivePlanningPanelActions({
      workspaceId: "ws-done",
      planningOrigin: "ai-session",
      planningPhase: "provisioning",
      meta: {
        version: 1,
        kind: "multi-repo",
        slug: "ws-done",
        rootDir: "/tmp/ws-done",
        repos: [],
        reviewedHashes: {},
        serviceAuditLog: [],
        planningPhase: "provisioning",
        batchProgress: doneBatch,
      },
      notice: null,
      lastEventMessage: null,
    });
    assert.equal(actionsWhenAllDone.canCancelBatchAttach, false, "1/1 已完成时必须立即隐藏取消建仓能力");

    // 边界：total=0、未完成、含失败步骤或已取消均不得误判为 ready
    assert.equal(
      resolveEffectivePlanningPhase("provisioning", { status: "running", total: 0, completed: 0, steps: [] }),
      "provisioning",
    );
    assert.equal(
      resolveEffectivePlanningPhase("provisioning", {
        status: "running",
        total: 2,
        completed: 1,
        steps: [
          { alias: "a", status: "done" },
          { alias: "b", status: "attaching" },
        ],
      }),
      "provisioning",
    );
    assert.equal(
      resolveEffectivePlanningPhase("provisioning", {
        status: "failed",
        total: 1,
        completed: 1,
        steps: [{ alias: "a", status: "failed" }],
      }),
      "provisioning",
    );
    assert.equal(
      resolveEffectivePlanningPhase("provisioning", {
        status: "cancelled",
        total: 1,
        completed: 1,
        steps: [{ alias: "a", status: "cancelled" }],
      }),
      "provisioning",
    );
  });

  it("6. [P1-1 回归] applyReworkRepoBranchDefaults：模型显式传 checkout-branch + 错误/幻觉分支仍强制收敛至 featureBranch", () => {
    const reworkRepos = [
      {
        repo: "order-service",
        featureBranch: "feat/baox-1634-order",
        baseBranch: "release/2026",
        status: "failed",
        isFailed: true,
      },
    ];

    const corrected = applyReworkRepoBranchDefaults(
      [
        makePlanRepo({
          key: "k-wrong-main",
          alias: "order-service",
          serviceName: "order-service",
          branchMode: "checkout-branch",
          branch: "main",
          baseBranch: null,
        }),
        makePlanRepo({
          key: "k-wrong-typo",
          alias: "order-service",
          serviceName: "order-service",
          branchMode: "checkout-branch",
          branch: "feat/typo-hallucinated",
          baseBranch: "main",
        }),
      ],
      reworkRepos,
      { defaultAutoBranch: "feat/auto-slug" },
    );

    assert.equal(corrected[0]!.branchMode, "checkout-branch");
    assert.equal(corrected[0]!.branch, "feat/baox-1634-order");
    assert.equal(corrected[0]!.baseBranch, "release/2026");

    assert.equal(corrected[1]!.branchMode, "checkout-branch");
    assert.equal(corrected[1]!.branch, "feat/baox-1634-order");
    assert.equal(corrected[1]!.baseBranch, "main");
  });

  it("7. [P1-2 & P2-1 回归] 违规 origin URL 零 ls-remote、探测失败报 remote_branch_probe_failed、重水合清除旧 remoteBranchPendingFetch", async () => {
    const tmp = await mkTmpDir("rework-p1-2-");
    const setupLocalRepo = async (name: string, originUrl: string): Promise<string> => {
      const repoDir = path.join(tmp, name);
      await fs.mkdir(repoDir, { recursive: true });
      await runGitCmd(repoDir, ["init", "-b", "main"]);
      await runGitCmd(repoDir, ["config", "user.name", "Test"]);
      await runGitCmd(repoDir, ["config", "user.email", "test@example.com"]);
      await fs.writeFile(path.join(repoDir, "README.md"), "ok\n", "utf8");
      await runGitCmd(repoDir, ["add", "README.md"]);
      await runGitCmd(repoDir, ["commit", "-m", "init"]);
      await runGitCmd(repoDir, ["remote", "add", "origin", originUrl]);
      return repoDir;
    };

    const credRepoDir = await setupLocalRepo("cred-repo", "https://user:s3cr3tPass@example.com/team/a.git");
    const fdRepoDir = await setupLocalRepo("fd-repo", "fd::/tmp/evil.git");
    const httpsRepoDir = await setupLocalRepo("https-timeout-repo", "https://git.example.com/team/timeout.git");

    const { api: paseo } = createMockPlanningPaseo();
    const baseDraftPlan: WorkspacePlan = {
      requirementText: "返工探测安全回归测试",
      requirementSummary: "返工探测安全回归测试",
      hasSubstantiveText: true,
      externalOnlyFailedResolvedByUser: false,
      externalRefs: [],
      title: "返工探测安全",
      slug: "rework-p1-2",
      workspaceKind: "multi",
      workspaceKindLockedMulti: true,
      repos: [],
      globalBlockingIssues: [],
      warnings: [],
    };

    // 7.1 含凭据 URL 与非法 fd:: 协议绝不调用 git ls-remote，并报 remote_branch_probe_failed（不泄漏密码）
    for (const [label, repoDir] of [
      ["credential-url", credRepoDir],
      ["fd-protocol", fdRepoDir],
    ] as const) {
      let lsRemoteCalls = 0;
      const res = await hydrateWorkspacePlan(
        {
          ...baseDraftPlan,
          repos: [
            makePlanRepo({
              key: label,
              alias: label,
              serviceName: label,
              projectId: null,
              repoRoot: repoDir,
              branchMode: "checkout-branch",
              baseBranch: "main",
              branch: "feat/remote-branch",
              remoteBranchPendingFetch: true,
            }),
          ],
        },
        false,
        {
          paseo: paseo as Parameters<typeof hydrateWorkspacePlan>[2]["paseo"],
          settings: DEFAULT_MULTI_REPO_SETTINGS,
          runGitRawFn: async (cwd, args, opts) => {
            if (args.includes("ls-remote")) {
              lsRemoteCalls += 1;
            }
            return runGitRaw(cwd, args, opts);
          },
        },
      );
      assert.equal(lsRemoteCalls, 0, `${label} 严禁调用 git ls-remote`);
      const repoRes = res.plan.repos[0]!;
      assert.equal(
        repoRes.blockingIssues.some((i) => i.code === "remote_branch_probe_failed"),
        true,
        `${label} 应返回 remote_branch_probe_failed`,
      );
      assert.equal(
        repoRes.blockingIssues.some((i) => i.code === "checkout_branch_missing"),
        false,
        `${label} 不得折叠为 checkout_branch_missing`,
      );
      assert.equal(JSON.stringify(res).includes("s3cr3tPass"), false, "错误输出不得泄漏明文密码");
      // P2-1：重水合未确认待 fetch 时必须清除旧的 remoteBranchPendingFetch: true
      assert.equal(repoRes.remoteBranchPendingFetch, undefined, `${label} 重水合应清除旧 remoteBranchPendingFetch`);
    }

    // 7.2 远端探测超时/断网返回 remote_branch_probe_failed 而非 checkout_branch_missing，且清除旧标记
    const timeoutRes = await hydrateWorkspacePlan(
      {
        ...baseDraftPlan,
        repos: [
          makePlanRepo({
            key: "timeout-repo",
            alias: "timeout-repo",
            serviceName: "timeout-repo",
            projectId: null,
            repoRoot: httpsRepoDir,
            branchMode: "checkout-branch",
            baseBranch: "main",
            branch: "feat/timeout-branch",
            remoteBranchPendingFetch: true,
          }),
        ],
      },
      false,
      {
        paseo: paseo as Parameters<typeof hydrateWorkspacePlan>[2]["paseo"],
        settings: DEFAULT_MULTI_REPO_SETTINGS,
        probeRemoteBranchesFn: async () => ({
          ok: false,
          code: "remote_branch_probe_failed",
          error: "远端探测超时 (15000ms)",
        }),
      },
    );
    const timeoutRepo = timeoutRes.plan.repos[0]!;
    assert.equal(timeoutRepo.blockingIssues.some((i) => i.code === "remote_branch_probe_failed"), true);
    assert.equal(timeoutRepo.blockingIssues.some((i) => i.code === "checkout_branch_missing"), false);
    assert.equal(timeoutRepo.remoteBranchPendingFetch, undefined);
  });

  it("8. [P1-3 回归] 含 sk-* 合法仓名与分支名经 startAiSessionPlanning + submitPlanningProposal + hydrateWorkspacePlan 无误伤且正确收敛", async () => {
    const tmp = await mkTmpDir("rework-p1-3-");
    const repoDir = path.join(tmp, "sk-order-service");
    await fs.mkdir(repoDir, { recursive: true });
    await runGitCmd(repoDir, ["init", "-b", "main"]);
    await runGitCmd(repoDir, ["config", "user.name", "Test"]);
    await runGitCmd(repoDir, ["config", "user.email", "test@example.com"]);
    await fs.writeFile(path.join(repoDir, "a.txt"), "v1\n", "utf8");
    await runGitCmd(repoDir, ["add", "a.txt"]);
    await runGitCmd(repoDir, ["commit", "-m", "init"]);
    await runGitCmd(repoDir, ["branch", "feat/sk-policy-check"]);

    const workspaceBaseDir = path.join(tmp, "multi-workspaces");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir };
    const { api: paseo } = createMockPlanningPaseo([
      { projectId: "proj-sk", projectDisplayName: "sk-order-service", projectRootPath: repoDir },
    ]);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const started = await startAiSessionPlanning(
      paseo,
      settings,
      {
        requirementText: "返工修复 sk-order-service 策略校验",
        slug: "sk-rework-test",
        seedContext: {
          domain: "车险",
          prdSummary: "注意切勿泄漏 sk-1234567890abcdef1234",
          reworkRepos: [
            {
              repo: "sk-order-service",
              featureBranch: "feat/sk-policy-check",
              baseBranch: "main",
              commitSha: "abcdef123456",
              status: "failed",
              isFailed: true,
            },
          ],
        },
      },
      { registry, index },
    );

    assert.equal(started.meta.seedContext?.reworkRepos?.[0]?.repo, "sk-order-service");
    assert.equal(started.meta.seedContext?.reworkRepos?.[0]?.featureBranch, "feat/sk-policy-check");
    assert.equal(started.meta.seedContext?.prdSummary?.includes("sk-1234567890abcdef1234"), false);
    assert.match(started.meta.seedContext?.prdSummary ?? "", /\[REDACTED\]/);

    // 断言 1：buildPlanningInitialPrompt 返工清单段保留 sk-order-service 与 --ref feat/sk-policy-check 且无 [REDACTED]
    const renderedPrompt = await buildPlanningInitialPrompt(paseo, settings, started.meta);
    const reworkSectionMatch = renderedPrompt.match(/## 返工原分支清单[\s\S]*?(?=\n\n## |$)/);
    assert.ok(reworkSectionMatch, "初始 Prompt 应包含返工原分支清单段落");
    const reworkSection = reworkSectionMatch[0];
    assert.ok(reworkSection.includes("`sk-order-service`"), "返工清单应保留合法仓名 `sk-order-service`");
    assert.ok(reworkSection.includes("--ref feat/sk-policy-check"), "返工清单应保留合法分支 --ref feat/sk-policy-check");
    assert.equal(reworkSection.includes("[REDACTED]"), false, "返工清单不应被误脱敏为 [REDACTED]");
    // 自由文本段（prdSummary 注入的模拟密钥）仍须正常脱敏
    assert.equal(renderedPrompt.includes("sk-1234567890abcdef1234"), false);
    assert.match(renderedPrompt, /PRD 摘要：\n注意切勿泄漏 \[REDACTED\]/);

    const proposed = await submitPlanningProposal(
      paseo,
      settings,
      started.workspaceId,
      {
        planSource: "service_map",
        queriedTools: ["resolveWorkspaceBlueprint"],
        repos: [
          {
            alias: "sk-order-service",
            serviceName: "sk-order-service",
            projectId: "proj-sk",
            repoRoot: repoDir,
            branchMode: "branch-off",
            branch: "feat/wrong-attempt",
          },
        ],
      },
      { registry, index },
    );

    // 断言 2：水合后 repoRoot 与 serviceName 与 reworkAutoCorrected 分支名完整保留，未被篡改为 [REDACTED]
    const proposedRepo = proposed.pendingPlan.repos[0]!;
    assert.equal(proposedRepo.alias, "sk-order-service");
    assert.equal(proposedRepo.serviceName, "sk-order-service");
    assert.equal(proposedRepo.repoRoot, repoDir);
    assert.equal(proposedRepo.branchMode, "checkout-branch");
    assert.equal(proposedRepo.branch, "feat/sk-policy-check");
    assert.equal(proposedRepo.baseBranch, "main");
    assert.deepEqual(proposedRepo.reworkAutoCorrected, {
      proposedBranchMode: "branch-off",
      proposedBranch: "feat/wrong-attempt",
      correctedBranch: "feat/sk-policy-check",
    });
    assert.deepEqual(proposedRepo.blockingIssues, []);

    // 断言 3：approveAndCommitPlan 成功完成建仓（不报 ENOENT），新建 worktree 真实检出 feat/sk-policy-check
    const committed = await approveAndCommitPlan(
      paseo,
      settings,
      {
        workspaceId: started.workspaceId,
        expectedPlanVersion: proposed.pendingPlan.planVersion,
        repos: [proposedRepo],
      },
      { registry, index },
    );
    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) {
      await activeTask.promise;
    }
    assert.equal(committed.accepted, true);
    const wtPath = path.join(started.meta.rootDir, "sk-order-service");
    const actualBranch = await runGitCmd(wtPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    assert.equal(actualBranch, "feat/sk-policy-check");
    registry.disposeAll();
  });

  it("9. [P1-4 回归] tryFetchSingleOriginBranch 脱敏 stderr 且区分 [fetch_failed] 与真缺失分支", async () => {
    const tmp = await mkTmpDir("rework-p1-4-");
    const bareRemote = path.join(tmp, "origin.git");
    const localClone = path.join(tmp, "local-clone");

    await runGitCmd(tmp, ["init", "--bare", bareRemote]);
    await runGitCmd(tmp, ["clone", bareRemote, localClone]);
    await runGitCmd(localClone, ["config", "user.name", "Test"]);
    await runGitCmd(localClone, ["config", "user.email", "test@example.com"]);
    await fs.writeFile(path.join(localClone, "README.md"), "ok\n", "utf8");
    await runGitCmd(localClone, ["add", "README.md"]);
    await runGitCmd(localClone, ["commit", "-m", "init"]);
    await runGitCmd(localClone, ["push", "-u", "origin", "HEAD:main"]);

    // 9.1 含凭据 stderr 的鉴权/传输失败：抛出脱敏 [fetch_failed]，并确认传入 --no-tags --no-recurse-submodules 且分支名已 trim
    let capturedFetchArgs: readonly string[] = [];
    await assert.rejects(
      () =>
        tryFetchSingleOriginBranch(localClone, "  feat/auth-fail  ", {
          runGitRawFn: async (_cwd, args) => {
            if (args[0] === "remote" && args[1] === "get-url") {
              return { code: 0, signal: null, stdout: "https://git.example.com/team/repo.git\n", stderr: "", killed: false, timedOut: false };
            }
            capturedFetchArgs = args;
            return {
              code: 128,
              signal: null,
              stdout: "",
              stderr: "fatal: Authentication failed for 'https://alice:TopSecretPwd99@git.example.com/team/repo.git/?token=TokVal88'\n",
              killed: false,
              timedOut: false,
            };
          },
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /^\[fetch_failed\]/);
        assert.equal(msg.includes("checkout_branch_missing"), false);
        assert.equal(msg.includes("TopSecretPwd99"), false, "不得泄漏明文密码");
        assert.equal(msg.includes("TokVal88"), false, "不得泄漏明文 token");
        assert.match(msg, /\*\*\*@/);
        return true;
      },
    );
    assert.ok(capturedFetchArgs.includes("--no-tags"), "git fetch 应携带 --no-tags");
    assert.ok(capturedFetchArgs.includes("--no-recurse-submodules"), "git fetch 应携带 --no-recurse-submodules");
    assert.ok(capturedFetchArgs.includes("refs/heads/feat/auth-fail:refs/remotes/origin/feat/auth-fail"));

    // 9.2 真实远端不存在该 ref：createSingleWorktree 仍返回 [checkout_branch_missing]
    const missingWtDir = path.join(tmp, "wt-missing");
    await assert.rejects(
      () =>
        createSingleWorktree(localClone, missingWtDir, {
          projectId: "proj-local",
          repoRoot: localClone,
          alias: "missing-demo",
          baseBranch: "main",
          branch: "feat/really-absent-on-origin",
          branchMode: "checkout-branch",
        }),
      /\[checkout_branch_missing\]/,
    );
  });

  it("10. [--single-branch 回归] 单分支克隆仓检出远端新分支：回退 --no-track + branch.<name>.remote/merge，绝不篡改 remote.origin.fetch 且透传 fetchedFromRemote/checkedOutSha", async () => {
    const tmp = await mkTmpDir("rework-single-branch-");
    const bareRemote = path.join(tmp, "origin.git");
    const cloudClone = path.join(tmp, "cloud-clone");
    const singleBranchClone = path.join(tmp, "single-branch-clone");

    // 1. 初始化 bare remote（主分支 master）与远端返工分支
    await runGitCmd(tmp, ["init", "--bare", bareRemote]);
    await runGitCmd(tmp, ["clone", bareRemote, cloudClone]);
    await runGitCmd(cloudClone, ["config", "user.name", "Cloud Agent"]);
    await runGitCmd(cloudClone, ["config", "user.email", "cloud@example.com"]);
    await runGitCmd(cloudClone, ["checkout", "-b", "master"]);
    await fs.writeFile(path.join(cloudClone, "README.md"), "# single-branch\n", "utf8");
    await runGitCmd(cloudClone, ["add", "README.md"]);
    await runGitCmd(cloudClone, ["commit", "-m", "init master"]);
    await runGitCmd(cloudClone, ["push", "-u", "origin", "master"]);
    await runGitCmd(bareRemote, ["symbolic-ref", "HEAD", "refs/heads/master"]);

    // 2. 用 --single-branch --branch master 克隆本地仓
    await runGitCmd(tmp, ["clone", "--single-branch", "--branch", "master", bareRemote, singleBranchClone]);
    const initialFetchSpec = await runGitCmd(singleBranchClone, ["config", "--get-all", "remote.origin.fetch"]);
    assert.equal(initialFetchSpec, "+refs/heads/master:refs/remotes/origin/master");

    // 3. 云端推送返工分支 feat/baox-1630-single-branch
    const targetBranch = "feat/baox-1630-single-branch";
    await runGitCmd(cloudClone, ["checkout", "-b", targetBranch]);
    await fs.writeFile(path.join(cloudClone, "apollo-retry.ts"), "export const retry = 3;\n", "utf8");
    await runGitCmd(cloudClone, ["add", "apollo-retry.ts"]);
    await runGitCmd(cloudClone, ["commit", "-m", "rework commit on remote"]);
    await runGitCmd(cloudClone, ["push", "origin", targetBranch]);
    const remoteHeadSha = await runGitCmd(cloudClone, ["rev-parse", "HEAD"]);

    // 前置确认本地无目标分支
    const refsBefore = await runGitCmd(singleBranchClone, ["for-each-ref", "--format=%(refname)"]);
    assert.equal(refsBefore.includes(targetBranch), false);

    // 4. 走 createSingleWorktree(checkout-branch) 检出远端分支
    const wtDir = path.join(tmp, "worktrees", "insurance-mcp-server");
    await fs.mkdir(path.dirname(wtDir), { recursive: true });
    const attempt = await createSingleWorktree(singleBranchClone, wtDir, {
      projectId: "proj-sb",
      repoRoot: singleBranchClone,
      alias: "insurance-mcp-server",
      baseBranch: "master",
      branch: targetBranch,
      branchMode: "checkout-branch",
    });

    assert.equal(attempt.branch, targetBranch);
    assert.equal(attempt.createdNewBranch, true);
    assert.equal(attempt.fetchedFromRemote, true);
    assert.equal(attempt.baseCommitSha, remoteHeadSha);
    assert.deepEqual(attempt.ownedNewBranch, {
      branch: targetBranch,
      expectedSha: remoteHeadSha,
    });

    // 断言 worktree HEAD 分支名与 SHA 与 bare remote 一致
    const wtBranch = await runGitCmd(wtDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const wtSha = await runGitCmd(wtDir, ["rev-parse", "HEAD"]);
    assert.equal(wtBranch, targetBranch);
    assert.equal(wtSha, remoteHeadSha);

    // 断言 upstream 追踪配置正确写入且 remote.origin.fetch 丝毫未被篡改
    const branchRemote = await runGitCmd(singleBranchClone, ["config", "--get", `branch.${targetBranch}.remote`]);
    const branchMerge = await runGitCmd(singleBranchClone, ["config", "--get", `branch.${targetBranch}.merge`]);
    const fetchSpecAfter = await runGitCmd(singleBranchClone, ["config", "--get-all", "remote.origin.fetch"]);
    assert.equal(branchRemote, "origin");
    assert.equal(branchMerge, `refs/heads/${targetBranch}`);
    assert.equal(fetchSpecAfter, "+refs/heads/master:refs/remotes/origin/master");

    // 5. 端到端验证 approveAndCommitPlan 在 --single-branch 仓下向 batchProgress.steps 透传 fetchedFromRemote 与 checkedOutSha
    const singleBranchClone2 = path.join(tmp, "single-branch-clone-2");
    await runGitCmd(tmp, ["clone", "--single-branch", "--branch", "master", bareRemote, singleBranchClone2]);
    const workspaceBaseDir = path.join(tmp, "multi-workspaces");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir };
    const { api: paseo, workspaces } = createMockPlanningPaseo([
      { projectId: "proj-sb-2", projectDisplayName: "insurance-mcp-server", projectRootPath: singleBranchClone2 },
    ]);
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const started = await startAiSessionPlanning(
      paseo,
      settings,
      {
        requirementText: "返工 BAOX-1630 --single-branch 仓端到端验证",
        slug: "baox-1630-sb-e2e",
        seedContext: {
          reworkRepos: [
            {
              repo: "insurance-mcp-server",
              featureBranch: targetBranch,
              baseBranch: "master",
              commitSha: remoteHeadSha,
              status: "passed",
              isFailed: false,
            },
          ],
        },
      },
      { registry, index },
    );

    const proposed = await submitPlanningProposal(
      paseo,
      settings,
      started.workspaceId,
      {
        planSource: "service_map",
        queriedTools: ["resolveWorkspaceBlueprint"],
        repos: [
          {
            alias: "insurance-mcp-server",
            serviceName: "insurance-mcp-server",
            projectId: "proj-sb-2",
            repoRoot: singleBranchClone2,
            branchMode: "branch-off",
            branch: "feat/wrong-new-branch",
          },
        ],
      },
      { registry, index },
    );
    assert.equal(proposed.pendingPlan.repos[0]!.remoteBranchPendingFetch, true);
    assert.deepEqual(proposed.pendingPlan.repos[0]!.reworkAutoCorrected, {
      proposedBranchMode: "branch-off",
      proposedBranch: "feat/wrong-new-branch",
      correctedBranch: targetBranch,
    });

    await approveAndCommitPlan(
      paseo,
      settings,
      {
        workspaceId: started.workspaceId,
        expectedPlanVersion: proposed.pendingPlan.planVersion,
        repos: proposed.pendingPlan.repos,
      },
      { registry, index },
    );
    const activeTask = registry.activeBatchTasks.get(started.workspaceId);
    if (activeTask) {
      await activeTask.promise;
    }

    const savedMeta = workspaces.get(started.workspaceId)?.metadata?.multiRepo as MultiRepoMeta | undefined;
    assert.equal(savedMeta?.planningPhase, "ready");
    assert.equal(savedMeta?.batchProgress?.status, "completed");
    assert.equal(savedMeta?.batchProgress?.steps?.[0]?.fetchedFromRemote, true);
    assert.equal(savedMeta?.batchProgress?.steps?.[0]?.checkedOutSha, remoteHeadSha.slice(0, 8));
    registry.disposeAll();
  });
});
