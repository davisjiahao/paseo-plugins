import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks"; // 改动原因：引入高精度计时器（CR-P1-10）；业务背景：量化验证 20,000 字符深层嵌套方括号线性时间复杂度；影响范围：tests/schema.test.ts
import test from "node:test";
import {
  // 改动原因：双向合并保留 MRA-001 与 MRS-001 共享契约 Schema 导入；业务背景：同时覆盖 AI 规划与服务生命周期契约单测；影响范围：tests/schema.test.ts
  AbandonEmptyWorkspaceInputSchema, // 改动原因：引入 MRA-002 放弃空多仓入参 Schema；业务背景：T1 精简契约单测；影响范围：tests/schema.test.ts
  AbandonEmptyWorkspaceOutputSchema, // 引入 MRA-002 放弃空多仓出参 Schema
  ActiveBlockingAgentSchema, // 引入 MRS-001 活跃阻断 Agent Schema（TC-MRS001-23/CONTRACT-MRS001-03）
  AiCancelJobInputSchema, // 引入 MRA-001 取消任务入参 Schema（CONTRACT-MRA001-04）
  AiCancelJobOutputSchema, // 引入取消任务出参 Schema
  AiPlanEventSchema, // 引入规划流事件 Schema（CONTRACT-MRA001-01）
  AiPlanHydrateInputSchema, // 引入水合入参 Schema（CONTRACT-MRA001-02）
  AiPlanHydrateOutputSchema, // 引入水合出参 Schema
  AiPlanWatchInputSchema, // 引入规划订阅入参 Schema
  AiProvisionEventSchema, // 引入落盘流事件 Schema（CONTRACT-MRA001-03）
  AiProvisionWatchInputSchema, // 引入落盘订阅入参 Schema
  AiResendLeadInputSchema, // 引入重发 Lead 入参 Schema（CONTRACT-MRA001-05）
  AiResendLeadOutputSchema, // 引入重发 Lead 出参 Schema
  AiWorkspaceSettingsSchema, // 引入 AI 工作区设置 Schema（CONTRACT-MRA001-06）
  ApproveAndCommitPlanInputSchema, // 引入 MRA-002 确认并后台建仓入参 Schema
  ApproveAndCommitPlanOutputSchema, // 引入 MRA-002 确认并后台建仓出参 Schema
  AttachRepoInputSchema, // 引入 MRS-001 扩展后的 AttachRepoInputSchema
  BatchCommitInputSchema, // 引入 Phase 2 跨仓批量提交入参 Schema（TC-MRP2001-27）
  BatchCommitOutputSchema, // 引入 Phase 2 跨仓批量提交出参 Schema（TC-MRP2001-27）
  BatchProgressSchema, // 引入 MRA-002 后台建仓实时进度 Schema
  BranchListSchema,
  BrowseDirectoryInputSchema, // 引入目录浏览入参 Schema 校验 MRW-001 契约边界
  BrowseDirectoryOutputSchema, // 引入目录浏览出参 Schema 校验 MRW-001 契约结构
  CancelBatchAttachInputSchema, // 引入 MRA-002 取消后台建仓入参 Schema
  CancelBatchAttachOutputSchema, // 引入 MRA-002 取消后台建仓出参 Schema
  CommitMessageSchema, // 引入 Phase 2 提交说明边界校验 Schema（TC-MRP2001-27）
  CreateRepoSpecSchema, // 改动原因：引入单仓创建规格 Schema；业务背景：校验 branchMode 缺省无 Zod default 兼容旧分流；影响范围：tests/schema.test.ts
  CreateWorkspaceInputSchema,
  DEFAULT_CLONE_BASE_DIR, // 引入默认克隆根目录常量（双向保留）
  DetachRepoInputSchema, // 引入 MRS-001 扩展后的 DetachRepoInputSchema
  DevLeadSessionStateSchema, // 引入 MRA-002 开发 Lead 会话状态 Schema
  FileDiffSchema,
  GetPlanningStateInputSchema, // 引入 MRA-002 查询规划状态入参 Schema
  GetPlanningStateOutputSchema, // 引入 MRA-002 查询规划状态出参 Schema
  GitActionErrorCodeSchema, // 引入 Phase 2 受控错误码枚举 Schema（TC-MRP2001-27）
  GitActionInputSchema, // 引入 Phase 2 单仓 Git 写操作入参 Schema（TC-MRP2001-27）
  GitActionOutputSchema, // 引入 Phase 2 单仓 Git 写操作出参 Schema（TC-MRP2001-27）
  ListMultiRepoWorkspacesInputSchema,
  ListMultiRepoWorkspacesOutputSchema,
  MAX_SERVICE_AUDIT_LOG_ENTRIES, // 改动原因：引入 MRS-001 审计滚动上限常量；业务背景：TC-MRS001-23 校验上限固定为 50；影响范围：tests/schema.test.ts
  MultiRepoMetaSchema,
  MultiRepoSettingsSchema,
  PendingPlanSchema, // 引入 MRA-002 提案计划 Schema
  PlanningOriginSchema, // 引入 MRA-002 规划来源枚举 Schema
  PlanningProgressEventSchema, // 引入 MRA-002 规划与建仓实时进度事件 Schema
  PlanningSessionStateSchema, // 引入 MRA-002 只读规划会话状态 Schema
  PreArchiveCheckSchema,
  PreDetachCheckInputSchema, // 改动原因：引入 MRS-001 移除前安全预检入参 Schema；业务背景：CONTRACT-MRS001-03 校验；影响范围：tests/schema.test.ts
  PreDetachCheckOutputSchema, // 改动原因：引入 MRS-001 移除前安全预检出参 Schema；业务背景：CONTRACT-MRS001-03 校验；影响范围：tests/schema.test.ts
  PreUpgradeCheckInputSchema, // 改动原因：引入 MRS-001 单仓升级预检入参 Schema；业务背景：CONTRACT-MRS001-07 校验；影响范围：tests/schema.test.ts
  PreUpgradeCheckOutputSchema, // 改动原因：引入 MRS-001 单仓升级预检出参 Schema；业务背景：CONTRACT-MRS001-07 校验；影响范围：tests/schema.test.ts
  ProbeGitRepoInputSchema, // 引入 Git 探测入参 Schema 校验空白与超长路径拦截
  ProbeGitRepoOutputSchema, // 引入 Git 探测出参 Schema 校验错误码枚举
  RegisterProjectInputSchema, // 引入项目注册入参 Schema 校验 useGitRoot 默认值
  RegisterProjectOutputSchema, // 引入项目注册出参 Schema 校验幂等与切根标志
  RepoBindingSchema,
  RepoChangesItemSchema, // 引入单仓变更条目 Schema 校验 6 个 Phase 2 可选字段（TC-MRP2001-27）
  RepoChangesSchema,
  RepositorySetSchema,
  RequirementContextSchema, // 引入需求上下文 Schema（CONTRACT-MRA001-06，双向保留）
  RetryPlanningSessionInputSchema, // 引入 MRA-002 重试规划会话入参 Schema
  RetryPlanningSessionOutputSchema, // 引入 MRA-002 重试规划会话出参 Schema
  RetryUpgradeHandoffInputSchema, // 引入 MRS-001 重试 Handoff 入参 Schema
  RetryUpgradeHandoffOutputSchema, // 引入 MRS-001 重试 Handoff 出参 Schema
  SafeAliasSchema,
  SafeBranchNameSchema,
  SafeRelativeRepoPathSchema, // 引入仓库内相对路径 Schema 校验越界/绝对路径/NUL 拦截（TC-MRP2001-27）
  SafeSlugSchema,
  ServiceAuditEntrySchema, // 引入 MRS-001 服务增删审计条目 Schema（双向保留）
  ServiceCatalogEntrySchema, // 引入服务目录条目 Schema
  SetBaseBranchInputSchema, // 引入 Phase 2 切换对比基准入参 Schema（TC-MRP2001-27）
  SetBaseBranchOutputSchema, // 引入 Phase 2 切换对比基准出参 Schema（TC-MRP2001-27）
  SetFileReviewedInputSchema, // 引入 Phase 2 文件已阅标记入参 Schema（TC-MRP2001-27）
  SetFileReviewedOutputSchema, // 引入 Phase 2 文件已阅标记出参 Schema（TC-MRP2001-27）
  StartAiSessionPlanningInputSchema, // 引入 MRA-002 启动空多仓规划入参 Schema
  StartAiSessionPlanningOutputSchema, // 引入 MRA-002 启动空多仓规划出参 Schema
  SupplementPlanningRequirementInputSchema, // 引入 MRA-002 补充需求正文入参 Schema
  SupplementPlanningRequirementOutputSchema, // 引入 MRA-002 补充需求正文出参 Schema
  TopologyChangedEventSchema, // 引入 MRS-001 结构化拓扑事件 Schema（双向保留）
  UpgradeToMultiRepoInputSchema, // 引入 MRS-001 原生单仓升级入参 Schema
  UpgradeToMultiRepoOutputSchema, // 引入 MRS-001 原生单仓升级出参 Schema
  PlanningSessionStatusSchema,
  UnlockPlanningSessionInputSchema,
  UnlockPlanningSessionOutputSchema,
  UpgradedFromHandoffSchema, // 引入 MRS-001 嵌套 Handoff 状态 Schema
  WatchPlanningProgressInputSchema, // 引入 MRA-002 规划进度订阅入参 Schema
  WorkspacePlanSchema, // 引入工作区规划方案 Schema
  WorkspacePlanningPhaseSchema, // 引入 MRA-002 规划阶段枚举 Schema
  WorkspaceSummarySchema,
  detectHasSubstantiveRequirementText, // 改动原因：引入实质正文确定性判定函数（CR-P1-10）；业务背景：直接验证 20,000 字符嵌套方括号无链接目标时的线性耗时与判定语义；影响范围：tests/schema.test.ts
  evaluatePlanGate, // 引入共享纯函数门控判定（DEC-MRA001-03）
  pluginSettings,
  resolveWorkspacePlanningPhase, // 引入 MRA-002 向后兼容规划阶段解析纯函数
  validateGitUrlBase, // 引入共享基础 Git URL 校验函数（DEC-MRA001-04）
} from "../shared/schema";
import {
  abandonEmptyWorkspaceRpc, // 改动原因：引入 MRA-002 放弃空多仓独立 RPC；业务背景：校验契约名称与基线隔离；影响范围：tests/schema.test.ts
  unlockPlanningSessionRpc, // 引入跳过拉仓并原子解锁规划会话独立 RPC
  aiCancelJobRpc, // 改动原因：引入 MRA-001 独立具名取消任务 RPC；业务背景：校验 CONTRACT-MRA001-04 与 10 项基线零退化；影响范围：tests/schema.test.ts
  aiPlanHydrateRpc, // 引入 MRA-001 独立具名水合 RPC（CONTRACT-MRA001-02）
  aiPlanWatchSubscription, // 引入 MRA-001 独立具名规划订阅（CONTRACT-MRA001-01）
  aiProvisionWatchSubscription, // 引入 MRA-001 独立具名落盘订阅（CONTRACT-MRA001-03）
  aiResendLeadRpc, // 引入 MRA-001 独立具名重发 Lead RPC（CONTRACT-MRA001-05）
  approveAndCommitPlanRpc, // 引入 MRA-002 确认提案并后台建仓独立 RPC
  attachRepoRpc,
  batchCommitRpc, // 引入 Phase 2 独立具名跨仓批量提交 RPC（TC-MRP2001-27）
  browseDirectoryRpc, // 引入目录浏览独立具名 RPC 契约
  cancelBatchAttachRpc, // 引入 MRA-002 取消后台建仓独立 RPC
  createWorkspaceRpc,
  detachRepoRpc,
  getFileDiffRpc,
  getPlanningStateRpc, // 引入 MRA-002 查询规划状态独立 RPC
  getRepoChangesRpc,
  getWorkspaceSummaryRpc,
  gitActionRpc, // 引入 Phase 2 独立具名单仓写操作 RPC（TC-MRP2001-27）
  listBranchesRpc,
  listMultiRepoWorkspacesRpc,
  multiRepoContracts,
  preArchiveCheckRpc,
  preDetachCheckRpc, // 改动原因：引入 MRS-001 移除前安全预检独立 RPC；业务背景：CONTRACT-MRS001-03 与 T1 注册核验；影响范围：tests/schema.test.ts
  preUpgradeCheckRpc, // 改动原因：引入 MRS-001 原生单仓升级预检独立 RPC；业务背景：CONTRACT-MRS001-07 契约核验；影响范围：tests/schema.test.ts
  probeGitRepoRpc, // 引入 Git 探测独立具名 RPC 契约
  registerProjectRpc, // 引入项目注册独立具名 RPC 契约
  retryPlanningSessionRpc, // 引入 MRA-002 重试规划会话独立 RPC
  retryUpgradeHandoffRpc, // 改动原因：引入 MRS-001 重试 Handoff 独立 RPC；业务背景：CONTRACT-MRS001-05 契约核验；影响范围：tests/schema.test.ts
  setBaseBranchRpc, // 引入 Phase 2 独立具名切换对比基准 RPC（TC-MRP2001-27）
  setFileReviewedRpc, // 引入 Phase 2 独立具名文件已阅 RPC（TC-MRP2001-27）
  startAiSessionPlanningRpc, // 引入 MRA-002 秒建空多仓并启动规划会话独立 RPC
  supplementPlanningRequirementRpc, // 引入 MRA-002 补充需求正文独立 RPC
  upgradeToMultiRepoRpc, // 改动原因：引入 MRS-001 原生单仓升级独立 RPC；业务背景：CONTRACT-MRS001-05 契约核验；影响范围：tests/schema.test.ts
  watchPlanningProgressSubscription, // 引入 MRA-002 规划与后台建仓进度实时订阅
  watchSummarySubscription,
  watchTopologySubscription, // 改动原因：引入 MRS-001 轻量全局拓扑订阅；业务背景：CONTRACT-MRS001-06 契约核验；影响范围：tests/schema.test.ts
} from "../shared/rpc";
import { z } from "zod"; // 改动原因：引入 zod 构造旧版 MultiRepoMetaSchema 对照回滚兼容；业务背景：TC-MRS001-23 验证新数据被旧版安全剥离；影响范围：tests/schema.test.ts
import {
  expandHomeDir,
  mapWithConcurrency,
  resolveSafeWorkspaceDir,
  resolveSafeWorktreeDir,
} from "../server/git-exec";
import contribute from "../index.server"; // 改动原因：引入服务端插件入口用于校验 Phase 2 四个新 RPC 已真实接线注册（TC-MRP2001-27）；业务背景：防止契约导出与服务端注册脱节；影响范围：tests/schema.test.ts

test("shared/schema: 核心模型与默认值校验通过", () => {
  const settings = MultiRepoSettingsSchema.parse({});
  assert.equal(settings.workspaceBaseDir, "~/.paseo/multi-workspaces");
  assert.deepEqual(settings.repositorySets, []);
  assert.equal(pluginSettings.scope, "host");
  assert.match(pluginSettings.id, /^[a-z][a-z0-9_-]*$/);

  const set = RepositorySetSchema.parse({
    id: "set-core",
    name: "订单+支付联调",
    defaultBaseBranch: "main",
    repos: [
      { projectId: "p1", repoRoot: "/tmp/order", alias: "order-svc" },
      { projectId: "p2", repoRoot: "/tmp/pay", alias: "pay-svc", defaultBaseBranch: "develop" },
    ],
  });
  assert.equal(set.repos.length, 2);

  const binding = RepoBindingSchema.parse({
    id: "repo-1",
    projectId: "p1",
    alias: "order-svc",
    repoRoot: "/tmp/order",
    worktreePath: "/tmp/ws/order-svc",
    baseBranch: "main",
    branch: "feat/pay",
  });
  assert.equal(binding.alias, "order-svc");

  const meta = MultiRepoMetaSchema.parse({
    version: 1,
    kind: "multi-repo",
    slug: "pay-refactor",
    rootDir: "/tmp/ws",
    setId: "set-core",
    repos: [binding],
  });
  assert.deepEqual(meta.reviewedHashes, {});

  BranchListSchema.parse({
    defaultBranch: "main",
    localBranches: ["main", "feat/a"],
    remoteBranches: ["origin/main"],
    occupiedByWorktrees: { main: "/tmp/order" },
  });

  PreArchiveCheckSchema.parse({
    workspaceId: "ws-1",
    allSafe: false,
    repos: [
      {
        repoId: "repo-1",
        alias: "order-svc",
        worktreePath: "/tmp/ws/order-svc",
        branch: "feat/pay",
        dirtyCount: 1,
        untrackedCount: 0,
        unpushedCount: 2,
        unpushedUnknown: false,
        detachedHead: false,
        unreachableCommit: false,
        submoduleInitialized: false,
        sensitiveIgnoredCount: 1,
        ownershipValid: true,
        safeToRemove: false,
      },
    ],
  });

  WorkspaceSummarySchema.parse({
    workspaceId: "ws-1",
    slug: "pay-refactor",
    rootDir: "/tmp/ws",
    repos: [
      {
        repoId: "repo-1",
        alias: "order-svc",
        branch: "feat/pay",
        baseBranch: "main",
        worktreePath: "/tmp/ws/order-svc",
        stagedCount: 1,
        unstagedCount: 0,
        untrackedCount: 0,
        changedFiles: 1,
        additions: 10,
        deletions: 2,
        unpushedCount: 1,
        fingerprint: "abc",
      },
    ],
    totalChangedFiles: 1,
    totalAdditions: 10,
    totalDeletions: 2,
    updatedAt: "2026-11-29T00:00:00.000Z",
  });

  RepoChangesSchema.parse({
    workspaceId: "ws-1",
    repos: [
      {
        repoId: "repo-1",
        alias: "order-svc",
        branch: "feat/pay",
        baseBranch: "main",
        staged: [{ path: "src/a.ts", oldPath: null, status: "modified", additions: 3, deletions: 1, isBinary: false }],
        unstaged: [{ path: "new.txt", oldPath: null, status: "untracked", additions: 5, deletions: 0, isBinary: false }],
        commits: [{ hash: "1234567", shortHash: "1234567", subject: "init", author: "dev", date: "2026-11-29T00:00:00Z" }],
        fingerprint: "fp1",
        error: null,
      },
    ],
  });

  FileDiffSchema.parse({
    repoId: "repo-1",
    path: "src/a.ts",
    scope: "staged",
    commitSha: null,
    isBinary: false,
    truncated: false,
    totalLines: 2,
    diffHash: "sha256:deadbeef",
    hunks: [
      {
        header: "@@ -1,1 +1,1 @@",
        oldStart: 1,
        oldCount: 1,
        newStart: 1,
        newCount: 1,
        lines: [
          { kind: "remove", oldLineNumber: 1, newLineNumber: null, content: "old" },
          { kind: "add", oldLineNumber: null, newLineNumber: 1, content: "new" },
        ],
        split: [
          {
            old: { lineNumber: 1, kind: "remove", content: "old" },
            new: { lineNumber: 1, kind: "add", content: "new" },
          },
        ],
      },
    ],
    error: null,
  });
});

test("shared/schema 与 git-exec: 拦截路径穿越与非法 slug/alias/branch", () => {
  const badSegments = ["", " ", "..", ".", "../escape", "a/b", "a\\b", "-leading", ".hidden", "foo..bar"];
  for (const bad of badSegments) {
    assert.equal(SafeSlugSchema.safeParse(bad).success, false, `slug 应拒绝: ${JSON.stringify(bad)}`);
    assert.equal(SafeAliasSchema.safeParse(bad).success, false, `alias 应拒绝: ${JSON.stringify(bad)}`);
    assert.throws(() => resolveSafeWorkspaceDir("/tmp/multi-base", bad));
    assert.throws(() => resolveSafeWorktreeDir("/tmp/multi-base/ws", bad));
  }

  for (const good of ["pay-v2", "svc_order.api", "A1-test"]) {
    assert.equal(SafeSlugSchema.safeParse(good).success, true);
    assert.equal(SafeAliasSchema.safeParse(good).success, true);
  }

  const badBranches = ["", "-flag", "feat..main", "feat//a", "a@{b}", "a.lock", "a b", "feat/"];
  for (const branch of badBranches) {
    assert.equal(SafeBranchNameSchema.safeParse(branch).success, false, `branch 应拒绝: ${JSON.stringify(branch)}`);
  }
  assert.equal(SafeBranchNameSchema.safeParse("feat/pay-v2").success, true);

  assert.equal(expandHomeDir("~"), os.homedir());
  assert.equal(expandHomeDir("~/multi-ws"), path.join(os.homedir(), "multi-ws"));
  assert.equal(resolveSafeWorkspaceDir("/tmp/base", "demo"), path.resolve("/tmp/base/demo"));
  assert.equal(resolveSafeWorktreeDir("/tmp/base/demo", "api"), path.resolve("/tmp/base/demo/api"));

  const parsedInput = CreateWorkspaceInputSchema.safeParse({
    title: "Demo",
    slug: "../evil",
    repos: [
      {
        projectId: "p1",
        repoRoot: "/tmp/r1",
        alias: "svc",
        baseBranch: "main",
        branch: "feat/demo",
      },
    ],
  });
  assert.equal(parsedInput.success, false);
});

test("shared/rpc: 一期 10 个契约均符合 SDK 命名规则且 shared 保持打包隔离", async () => {
  const contracts = [
    listBranchesRpc,
    listMultiRepoWorkspacesRpc,
    createWorkspaceRpc,
    attachRepoRpc,
    detachRepoRpc,
    preArchiveCheckRpc,
    getWorkspaceSummaryRpc,
    watchSummarySubscription,
    getRepoChangesRpc,
    getFileDiffRpc,
  ];
  assert.equal(contracts.length, 10);
  assert.equal(Object.keys(multiRepoContracts).length, 10);
  for (const c of contracts) {
    assert.match(c.name, /^[a-z][a-z0-9._-]*$/);
  }

  const listInput = ListMultiRepoWorkspacesInputSchema.parse({ workspaceIds: ["ws-1"] });
  assert.deepEqual(listInput.workspaceIds, ["ws-1"]);
  const listOutput = ListMultiRepoWorkspacesOutputSchema.parse({ workspaces: [] });
  assert.deepEqual(listOutput.workspaces, []);

  const sharedDir = path.resolve(import.meta.dirname, "../shared");
  const files = await fs.readdir(sharedDir);
  for (const file of files) {
    if (!file.endsWith(".ts")) continue;
    const content = await fs.readFile(path.join(sharedDir, file), "utf8");
    assert.equal(/from\s+["'](?:node:|react|\.\.\/(?:server|client))/.test(content), false, `${file} 禁止导入隔离层模块`);
  }
});

test("git-exec: mapWithConcurrency 严格限制最大并发且保持结果顺序", async () => {
  let active = 0;
  let peak = 0;
  const items = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  const results = await mapWithConcurrency(items, 4, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    active--;
    return n * 10;
  });

  assert.ok(peak <= 4, `峰值并发 ${peak} 不得超过 4`);
  assert.ok(peak >= 2, `峰值并发 ${peak} 应实际并发执行`);
  assert.deepEqual(results, items.map((n) => n * 10));
});

test("MRW-001 shared/schema & rpc: 新增 3 个项目浏览/探测/注册契约与默认值及边界校验", () => { // 验证 CONTRACT-01..03 共享契约独立导出与边界
  assert.equal(Object.keys(multiRepoContracts).length, 10); // 确认一期聚合契约仍保持 10 项不破坏既有接口
  for (const rpc of [browseDirectoryRpc, probeGitRepoRpc, registerProjectRpc]) { // 校验 3 个独立具名 RPC 名称均符合 SDK 命名规则
    assert.match(rpc.name, /^multi_repo\.[a-z][a-z0-9_]*$/); // 严格匹配 multi_repo.<snake_case>
  } // 结束名称校验
  assert.equal(browseDirectoryRpc.name, "multi_repo.browse_directory"); // 核对浏览目录 RPC 传输名
  assert.equal(probeGitRepoRpc.name, "multi_repo.probe_git_repo"); // 核对探测 Git 仓 RPC 传输名
  assert.equal(registerProjectRpc.name, "multi_repo.register_project"); // 核对注册项目 RPC 传输名

  const browseInput = BrowseDirectoryInputSchema.parse({}); // 校验 browse 入参默认值
  assert.equal(browseInput.showHidden, false); // 默认跳过隐藏目录
  assert.equal(browseInput.limit, 200); // 默认上限 200
  assert.equal(BrowseDirectoryInputSchema.safeParse({ path: "/tmp\0bad" }).success, false); // 拒绝含 NUL 路径
  assert.equal(BrowseDirectoryInputSchema.safeParse({ limit: 201 }).success, false); // 拒绝超 200 上限

  BrowseDirectoryOutputSchema.parse({ // 校验 browse 出参完整结构
    currentPath: "/Users/dev", // 当前路径
    parentPath: "/Users", // 上级路径
    sep: "/", // 分隔符
    quickRoots: [{ label: "主目录 (~)", path: "/Users/dev" }], // 快捷根列表
    entries: [{ name: "repo-a", path: "/Users/dev/repo-a", isGitRepo: true }], // 目录条目
    truncated: false, // 截断标记
    errorCode: null, // 错误码
    message: null, // 错误提示
  }); // 结束 browse 出参校验

  assert.equal(ProbeGitRepoInputSchema.safeParse({ path: "  " }).success, false); // 拒绝空白路径
  assert.equal(ProbeGitRepoInputSchema.safeParse({ path: "/tmp\0x" }).success, false); // 拒绝含 NUL 路径
  ProbeGitRepoOutputSchema.parse({ // 校验 probe 出参结构与枚举
    inputPath: "/Users/dev/repo-a/src", // 输入路径
    resolvedPath: "/Users/dev/repo-a/src", // 规范路径
    exists: true, // 存在标志
    isDirectory: true, // 目录标志
    isGitRepo: true, // Git 仓标志
    isSubdirectory: true, // 子目录标志
    gitRoot: "/Users/dev/repo-a", // 仓根路径
    repoName: "repo-a", // 仓库名
    defaultBranch: "main", // 默认分支
    alreadyRegistered: false, // 已注册标志
    existingProjectId: null, // 已有项目 ID
    errorCode: null, // 错误码
    message: null, // 提示文案
  }); // 结束 probe 出参校验

  const regInput = RegisterProjectInputSchema.parse({ path: " /Users/dev/repo-a " }); // 校验 register 入参 trim 与默认值
  assert.equal(regInput.path, "/Users/dev/repo-a"); // 自动去除首尾空白
  assert.equal(regInput.useGitRoot, true); // 默认允许子目录自动回退仓根
  assert.equal(RegisterProjectInputSchema.safeParse({ path: "/tmp\0x" }).success, false); // 拒绝含 NUL 路径
  RegisterProjectOutputSchema.parse({ // 校验 register 出参结构
    projectId: "proj-1", // 项目 ID
    displayName: "repo-a", // 展示名
    rootPath: "/Users/dev/repo-a", // 规范根路径
    alreadyRegistered: false, // 是否已注册
    resolvedFromSubdirectory: true, // 是否来自子目录解析
  }); // 结束 register 出参校验
}); // 结束 MRW-001 共享契约测试

test("TC-MRP2001-27: Phase 2 四新 RPC 独立导出、10 项基线零破坏、边界校验与向后兼容扩展", () => { // 验证 CONTRACT-MRP2001-01..05 共享契约与兼容约束
  assert.deepEqual(Object.keys(multiRepoContracts), [ // 强校验一期聚合契约 10 个键顺序与数量完全不变
    "listBranches", // 1. 列出分支
    "listMultiRepoWorkspaces", // 2. 列出多仓工作区
    "createWorkspace", // 3. 创建工作区
    "attachRepo", // 4. 追加子仓
    "detachRepo", // 5. 移除子仓
    "preArchiveCheck", // 6. 归档安全预检
    "getWorkspaceSummary", // 7. 工作区摘要
    "watchSummary", // 8. 摘要订阅
    "getRepoChanges", // 9. 变更明细
    "getFileDiff", // 10. 单文件 Diff
  ]); // 结束一期 10 项基线强校

  const phase2Rpcs = [gitActionRpc, batchCommitRpc, setBaseBranchRpc, setFileReviewedRpc]; // 收集 4 个 Phase 2 独立具名 RPC
  for (const rpc of phase2Rpcs) { // 逐一校验传输名均符合 Paseo SDK 命名规则
    assert.match(rpc.name, /^multi_repo\.[a-z][a-z0-9_]*$/); // 校验 multi_repo.<snake_case> 格式
  } // 结束命名校验循环
  assert.equal(gitActionRpc.name, "multi_repo.git_action"); // 核对单仓 Git 写操作传输名
  assert.equal(batchCommitRpc.name, "multi_repo.batch_commit"); // 核对跨仓批量提交传输名
  assert.equal(setBaseBranchRpc.name, "multi_repo.set_base_branch"); // 核对切换对比基准传输名
  assert.equal(setFileReviewedRpc.name, "multi_repo.set_file_reviewed"); // 核对文件已阅标记传输名

  assert.equal(GitActionErrorCodeSchema.options.length, 15); // 核对 15 个统一受控错误码枚举完整无遗漏
  for (const badPath of ["", "/abs/path.ts", "\\win\\path.ts", "C:\\a.ts", "a\0b.ts", "x".repeat(4097)]) { // 覆盖相对路径非法输入边界
    assert.equal(SafeRelativeRepoPathSchema.safeParse(badPath).success, false, `非法相对路径应被拒绝: ${JSON.stringify(badPath)}`); // 断言非法路径均被拒绝
  } // 结束非法路径遍历
  assert.equal(SafeRelativeRepoPathSchema.safeParse("src/file*.ts").success, true); // 合法含通配符字面路径应通过 Schema 校验

  assert.equal(CommitMessageSchema.safeParse("   \n\t ").success, false); // 空白提交说明应被拒绝
  assert.equal(CommitMessageSchema.safeParse("a".repeat(16_384)).success, true); // 16384 字符边界应通过
  assert.equal(CommitMessageSchema.safeParse("a".repeat(16_385)).success, false); // 16385 字符越界应被拒绝

  const commitIn = GitActionInputSchema.parse({ // 校验 commit 动作默认值与必填字段
    workspaceId: "ws-1", // 工作区 ID
    repoId: "repo-1", // 子仓 ID
    action: "commit", // 提交动作
    message: "feat: stage & commit", // 提交说明
  }); // 结束 commit 入参解析
  assert.equal(commitIn.action, "commit"); // 校验动作判别字面量
  assert.equal(commitIn.amend, false); // 默认非 amend
  assert.equal(commitIn.push, false); // 默认不顺带 push
  assert.equal( // 校验 stageHunk 拒绝负数 hunkIndex
    GitActionInputSchema.safeParse({
      workspaceId: "ws-1", // 工作区 ID
      repoId: "repo-1", // 子仓 ID
      action: "stageHunk", // Hunk 暂存动作
      path: "foo.ts", // 文件路径
      hunkIndex: -1, // 非法负索引
      expectedDiffHash: "0123456789abcdef", // 合法哈希
    }).success,
    false,
  ); // 结束负数 hunkIndex 校验

  const splitOut = GitActionOutputSchema.parse({ // 校验 Commit & Push 分步半成功结构化出参
    ok: false, // 总体未完全成功
    action: "commit", // 动作类型
    repoId: "repo-1", // 子仓 ID
    commit: { ok: true, sha: "1234567890abcdef", shortSha: "1234567" }, // 本地提交已落盘
    push: { ok: false, remote: "origin", branch: "main", code: "PUSH_REJECTED", error: "non-fast-forward" }, // 远端快进推送被拒
    prunedReviewedCount: 1, // 已自动回收的已阅计数
    code: "PUSH_REJECTED", // 顶层归因错误码
    error: "non-fast-forward", // 顶层脱敏错误信息
  }); // 结束分步出参解析
  assert.equal(splitOut.commit?.ok, true); // 验证 commit 分步成功保留
  assert.equal(splitOut.push?.code, "PUSH_REJECTED"); // 验证 push 分步失败码保留

  assert.equal(BatchCommitInputSchema.safeParse({ workspaceId: "ws-1", message: "ok", repoIds: [] }).success, false); // 0 个仓被拒
  assert.equal( // 51 个仓越界被拒
    BatchCommitInputSchema.safeParse({
      workspaceId: "ws-1", // 工作区 ID
      message: "ok", // 合法说明
      repoIds: Array.from({ length: 51 }, (_, i) => `r-${i}`), // 51 个子仓超出上限
    }).success,
    false,
  ); // 结束 51 仓越界校验
  const batchOut = BatchCommitOutputSchema.parse({ // 校验批量提交结构化出参
    workspaceId: "ws-1", // 工作区 ID
    allSucceeded: false, // 部分失败
    succeededCount: 1, // 成功数
    failedCount: 1, // 失败数
    results: [ // 逐仓结果明细
      { repoId: "r-a", alias: "api", ok: true, sha: "aaaa", shortSha: "aaaa" }, // A 仓成功
      { repoId: "r-b", alias: "web", ok: false, code: "GIT_ERROR", error: "hook failed" }, // B 仓失败
    ], // 结束逐仓列表
  }); // 结束批量出参解析
  assert.equal(batchOut.results.length, 2); // 断言结果长度

  assert.equal(SetBaseBranchInputSchema.safeParse({ workspaceId: "ws-1", repoId: "r-a", baseBranch: "-bad" }).success, false); // 拒绝非法分支名
  const sampleMeta = MultiRepoMetaSchema.parse({ // 构造最小合法 MultiRepoMeta 用于输出契约测试
    version: 1, // 固定版本 1
    kind: "multi-repo", // 固定多仓类型
    slug: "ws-slug", // 工作区 slug
    rootDir: "/tmp/ws-slug", // 聚合根目录
    repos: [], // 子仓列表
  }); // 结束样本元数据构造
  SetBaseBranchOutputSchema.parse({ // 校验 setBaseBranch 出参
    workspaceId: "ws-1", // 工作区 ID
    repoId: "r-a", // 子仓 ID
    baseBranch: "develop", // 新基准分支
    changed: true, // 是否产生变更
    meta: sampleMeta, // 最新元数据快照
  }); // 结束 setBaseBranch 出参校验

  assert.equal(SetFileReviewedInputSchema.safeParse({ workspaceId: "ws-1", repoId: "r-a", path: "/abs", reviewed: true }).success, false); // 拒绝绝对路径
  SetFileReviewedOutputSchema.parse({ // 校验 setFileReviewed 出参
    workspaceId: "ws-1", // 工作区 ID
    repoId: "r-a", // 子仓 ID
    path: "foo.ts", // 文件相对路径
    reviewed: true, // 已阅标记
    worktreeHash: "0123456789abcdef", // 16 位组合指纹
    reviewedHashes: { "r-a:foo.ts": "0123456789abcdef" }, // 最新已阅映射
  }); // 结束 setFileReviewed 出参校验

  // 校验 RepoChangesItemSchema 6 个可选字段兼容旧响应、新响应与类型错误拦截
  const legacyRepoItem = RepoChangesItemSchema.parse({ // 缺省全部 6 个新字段的旧响应
    repoId: "r-1", // 子仓 ID
    alias: "api", // 别名
    branch: "main", // 当前分支
    baseBranch: "main", // 基准分支
    staged: [], // 空暂存
    unstaged: [], // 空未暂存
    commits: [], // 空提交
    fingerprint: "fp-old", // 旧指纹
    error: null, // 无错误
  }); // 结束旧响应解析
  assert.equal(legacyRepoItem.canAmend, undefined); // 旧响应缺省字段保持 undefined
  const phase2RepoItem = RepoChangesItemSchema.parse({ // 带齐 6 个可选字段的新响应
    ...legacyRepoItem, // 复用基础字段
    canAmend: true, // 允许 Amend
    amendDisabledReason: undefined, // 可选原因省略
    hasHead: true, // 存在 HEAD
    detachedHead: false, // 非 detached
    lastCommitMessage: "feat: init", // 最近提交说明
    worktreeHashes: { "foo.ts": "0123456789abcdef" }, // 流式组合指纹映射
  }); // 结束新响应解析
  assert.equal(phase2RepoItem.canAmend, true); // 断言新字段解析正确
  assert.equal(RepoChangesItemSchema.safeParse({ ...legacyRepoItem, canAmend: "yes" }).success, false); // 类型错误应被拒绝

  // 校验 WorkspaceSummarySchema 可选 metaFingerprint 兼容旧响应、新响应与类型错误拦截
  const legacySummary = WorkspaceSummarySchema.parse({ // 缺省 metaFingerprint 的旧摘要
    workspaceId: "ws-1", // 工作区 ID
    slug: "ws-slug", // slug
    rootDir: "/tmp/ws-slug", // 根目录
    repos: [], // 子仓摘要
    totalChangedFiles: 0, // 变更文件总数
    totalAdditions: 0, // 新增行总数
    totalDeletions: 0, // 删除行总数
    updatedAt: "2026-11-30T00:00:00.000Z", // 更新时间
  }); // 结束旧摘要解析
  assert.equal(legacySummary.metaFingerprint, undefined); // 缺省时为 undefined
  const phase2Summary = WorkspaceSummarySchema.parse({ ...legacySummary, metaFingerprint: "fedcba9876543210" }); // 新摘要含 16 位 metaFingerprint
  assert.equal(phase2Summary.metaFingerprint, "fedcba9876543210"); // 断言新字段解析正确
  assert.equal(WorkspaceSummarySchema.safeParse({ ...legacySummary, metaFingerprint: 123 }).success, false); // 非字符串类型应被拒绝

  // 改动原因：补充校验 index.server.ts 真实注册 4 个 Phase 2 独立 RPC 且不改动一期 10 项基线（TC-MRP2001-27）；业务背景：仿 project-browser.test.ts 构造假 PluginServerContext 核对 handler 接线；影响范围：tests/schema.test.ts
  const registeredRpcNames = new Set<string>(); // 记录通过 server.handle 注册的全部契约名称
  const fakeServer = { // 构造满足 index.server.ts contribute 最小接口的假服务端上下文
    registerSettings() { // 模拟插件设置注册句柄
      return { // 返回就绪设置句柄
        async read() { // 返回默认空设置
          return { status: "ready" as const, revision: "1", values: {} }; // 由 extractSettings 补默认值
        }, // 结束 read 模拟
        subscribe() { // 返回空取消函数
          return () => {}; // 无需触发推送
        }, // 结束 subscribe 模拟
      }; // 结束设置句柄
    }, // 结束 registerSettings 模拟
    handle(contract: { name: string }) { // 捕获每个已注册的 RPC/订阅名称
      registeredRpcNames.add(contract.name); // 记录契约传输名
    }, // 结束 handle 捕获
    addHook() { // 模拟生命周期 Hook 注册
      return () => {}; // 返回空注销函数
    }, // 结束 addHook 模拟
  }; // 结束假 server 构造
  const cleanup = contribute(fakeServer as unknown as Parameters<typeof contribute>[0]); // 执行真实服务端入口完成全量接线
  try { // 确保无论断言成功与否都释放注册资源
    assert.equal(Object.keys(multiRepoContracts).length, 10); // 复核一期聚合契约仍严格保持 10 项
    assert.ok(registeredRpcNames.has(gitActionRpc.name), "index.server.ts 必须注册 multi_repo.git_action"); // 校验单仓写操作 RPC 已接线
    assert.ok(registeredRpcNames.has(batchCommitRpc.name), "index.server.ts 必须注册 multi_repo.batch_commit"); // 校验跨仓批量提交 RPC 已接线
    assert.ok(registeredRpcNames.has(setBaseBranchRpc.name), "index.server.ts 必须注册 multi_repo.set_base_branch"); // 校验切换对比基准 RPC 已接线
    assert.ok(registeredRpcNames.has(setFileReviewedRpc.name), "index.server.ts 必须注册 multi_repo.set_file_reviewed"); // 校验文件已阅标记 RPC 已接线
  } finally { // 释放插件生命周期句柄
    cleanup(); // 回收 watcher 与 hooks
  } // 结束服务端注册核验
}); // 结束 TC-MRP2001-27 契约测试

test("TC-MRA001-17/25/36/38: MRA-001 共享契约、5 新独立 RPC、URL 校验、门控决策与 50 项上限校验", () => { // 改动原因：新增 MRA-001 T1 共享层全量契约单测；业务背景：覆盖 CONTRACT-MRA001-01..06、validateGitUrlBase 与 evaluatePlanGate；影响范围：tests/schema.test.ts
  // 1. 严守一期 10 项聚合契约零变更，并校验 5 个新独立具名契约名称
  assert.equal(Object.keys(multiRepoContracts).length, 10); // 一期聚合契约保持 10 项
  assert.equal(aiPlanWatchSubscription.name, "multi_repo.ai_plan_watch"); // CONTRACT-MRA001-01
  assert.equal(aiPlanHydrateRpc.name, "multi_repo.ai_plan_hydrate"); // CONTRACT-MRA001-02
  assert.equal(aiProvisionWatchSubscription.name, "multi_repo.ai_provision_watch"); // CONTRACT-MRA001-03
  assert.equal(aiCancelJobRpc.name, "multi_repo.ai_cancel_job"); // CONTRACT-MRA001-04
  assert.equal(aiResendLeadRpc.name, "multi_repo.ai_resend_lead"); // CONTRACT-MRA001-05
  for (const c of [aiPlanWatchSubscription, aiPlanHydrateRpc, aiProvisionWatchSubscription, aiCancelJobRpc, aiResendLeadRpc]) { // 遍历校验 SDK 命名规范
    assert.match(c.name, /^multi_repo\.[a-z][a-z0-9_]*$/); // 符合 snake_case 规则
  } // 结束命名检查

  // 2. CreateRepoSpecSchema.branchMode 严禁设 Zod 默认值，保留缺省兼容分流
  const legacySpec = CreateRepoSpecSchema.parse({ // 缺省 branchMode 的旧调用入参
    projectId: "p1", // 项目 ID
    repoRoot: "/tmp/orders", // 仓根路径
    alias: "orders", // 别名
    baseBranch: "main", // 基线分支
    branch: "feat/existing", // 目标分支
  }); // 结束解析
  assert.equal(legacySpec.branchMode, undefined, "CreateRepoSpecSchema.branchMode 缺省时必须保持 undefined"); // 断言无默认覆盖
  const explicitSpec = CreateRepoSpecSchema.parse({ ...legacySpec, branchMode: "branch-off" }); // 显式 branch-off
  assert.equal(explicitSpec.branchMode, "branch-off"); // 断言显式值透传

  // 3. MultiRepoSettingsSchema.ai 向后兼容旧 JSON 补默认值与 ServiceCatalog URL 凭据拦截（TC-MRA001-36）
  const legacySettings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: "/tmp/ws", repositorySets: [] }); // 缺 ai 的旧设置
  assert.equal(legacySettings.ai.cloneBaseDir, DEFAULT_CLONE_BASE_DIR); // 自动补默认 ~/paseo-repos
  assert.deepEqual(legacySettings.ai.localScanDirs, []); // 默认空扫描目录
  assert.deepEqual(legacySettings.ai.readonlyMcpServers, []); // 默认空只读 MCP 候选白名单
  assert.equal(legacySettings.ai.plannerProfileId, null); // 默认 null
  assert.equal(legacySettings.ai.leadProfileId, null); // 默认 null
  assert.deepEqual(AiWorkspaceSettingsSchema.parse({}).serviceCatalog, []); // 默认空服务目录
  assert.equal( // 服务目录拒绝含凭据查询串的 gitUrl
    ServiceCatalogEntrySchema.safeParse({
      alias: "orders", // 合法别名
      name: "订单服务", // 合法服务名
      gitUrl: "https://example.invalid/a.git?access_token=SYNTHETIC_01", // 含凭据 query
    }).success,
    false,
  ); // 结束凭据拦截断言
  assert.equal( // 服务目录拒绝含 fragment 的 gitUrl
    ServiceCatalogEntrySchema.safeParse({
      alias: "orders", // 合法别名
      name: "订单服务", // 合法服务名
      gitUrl: "https://example.invalid/a.git#frag", // 含 fragment
    }).success,
    false,
  ); // 结束 fragment 拦截断言
  assert.equal( // 服务目录允许合法无凭据 gitUrl
    ServiceCatalogEntrySchema.safeParse({
      alias: "orders", // 合法别名
      name: "订单服务", // 合法服务名
      gitUrl: "https://github.com/org/orders.git", // 合法地址
    }).success,
    true,
  ); // 结束合法放行断言

  // 4. validateGitUrlBase 严格拦截禁协议、凭据与任意 ?/#（TC-MRA001-17）
  assert.equal(validateGitUrlBase("https://user:pass@example.invalid/a.git").ok, false); // 拒 HTTPS user:pass
  const qCred = validateGitUrlBase("https://example.invalid/a.git?ACCESS_TOKEN=SYNTHETIC_01"); // 大写凭据 query
  assert.equal(qCred.ok, false); // 断言拒绝
  if (!qCred.ok) assert.equal(qCred.code, "credential_in_git_url"); // 断言归类凭据错误
  const qOther = validateGitUrlBase("https://example.invalid/a.git?ref=main"); // 非凭据 query
  assert.equal(qOther.ok, false); // 断言拒绝
  if (!qOther.ok) assert.equal(qOther.code, "invalid_git_url"); // 断言归类非法 URL
  const frag = validateGitUrlBase("https://example.invalid/a.git#top"); // fragment
  assert.equal(frag.ok, false); // 断言拒绝
  if (!frag.ok) assert.equal(frag.code, "invalid_git_url"); // 断言归类非法 URL
  assert.equal(validateGitUrlBase("file:///etc/passwd").ok, false); // 拒 file://
  assert.equal(validateGitUrlBase("ext::sh -c id").ok, false); // 拒 ext::
  assert.equal(validateGitUrlBase("-u=evil").ok, false); // 拒前导 -
  assert.equal(validateGitUrlBase("http://127.0.0.1:8080/a.git").ok, false); // 生产基线拒 http://
  assert.equal(validateGitUrlBase("git@github.com:org/orders.git").ok, true); // 放行 scp 风格

  // 5. TC-MRA001-25: WorkspacePlanSchema 与 RequirementContextSchema 的 50 项上限（50 过、51 拒）
  const makeRepoPlan = (idx: number) => ({ // 构造第 idx 个合法规划子仓
    key: `r-${idx}`, // 唯一键
    selected: true, // 选中
    serviceName: `服务-${idx}`, // 服务名
    alias: `svc-${idx}`, // 合法唯一别名
    sourceKind: "registered" as const, // 已注册
    branchMode: "branch-off" as const, // 切新分支
    baseBranch: "main", // 基线
    branch: `feat/mra-${idx}`, // 目标分支
  }); // 结束规划仓构造
  const makeExtRef = (idx: number) => ({ // 构造第 idx 个合法外链
    raw: `https://docs.example.invalid/item/${idx}`, // 原始外链
    kind: "other" as const, // 类型
    status: "fetched" as const, // 状态
  }); // 结束外链构造
  const plan50 = WorkspacePlanSchema.safeParse({ // 50 仓 + 50 外链边界应通过
    requirementText: "需".repeat(20_000), // 最大合法正文长度
    requirementSummary: "摘".repeat(4_000), // 最大合法摘要长度
    hasSubstantiveText: true, // 有实质正文
    externalRefs: Array.from({ length: 50 }, (_, i) => makeExtRef(i)), // 恰 50 条外链
    title: "50 仓边界工作区", // 标题
    slug: "mra-50-repos", // slug
    workspaceKind: "multi", // 多仓
    repos: Array.from({ length: 50 }, (_, i) => makeRepoPlan(i)), // 恰 50 个仓库
  }); // 结束 50 边界解析
  assert.equal(plan50.success, true, "50 仓 + 50 外链最大合法样本必须通过 WorkspacePlanSchema"); // 断言 50 通过
  assert.equal( // 51 仓必须拒绝
    WorkspacePlanSchema.safeParse({
      requirementText: "需求", // 正文
      requirementSummary: "摘要", // 摘要
      hasSubstantiveText: true, // 有正文
      title: "51 仓越界", // 标题
      slug: "mra-51-repos", // slug
      workspaceKind: "multi", // 多仓
      repos: Array.from({ length: 51 }, (_, i) => makeRepoPlan(i)), // 51 仓越界
    }).success,
    false,
  ); // 结束 51 仓断言
  assert.equal( // 51 外链必须拒绝
    WorkspacePlanSchema.safeParse({
      requirementText: "需求", // 正文
      requirementSummary: "摘要", // 摘要
      hasSubstantiveText: true, // 有正文
      externalRefs: Array.from({ length: 51 }, (_, i) => makeExtRef(i)), // 51 外链越界
      title: "51 外链越界", // 标题
      slug: "mra-51-refs", // slug
      workspaceKind: "multi", // 多仓
      repos: [makeRepoPlan(0)], // 1 仓
    }).success,
    false,
  ); // 结束 51 外链断言
  const reqCtx50 = RequirementContextSchema.safeParse({ // 校验 RequirementContextSchema 50 项边界
    createdAt: "2026-12-01T02:00:00Z", // 固定时间
    requirementText: "需".repeat(20_000), // 20000 字
    requirementSummary: "摘".repeat(4_000), // 4000 字
    externalRefs: Array.from({ length: 50 }, (_, i) => makeExtRef(i)), // 50 外链
    repos: Array.from({ length: 50 }, (_, i) => ({ // 50 仓
      alias: `svc-${i}`, // 别名
      serviceName: `服务-${i}`, // 服务名
      branchMode: "branch-off" as const, // 分支模式
      baseBranch: "main", // 基线
      branch: `feat/mra-${i}`, // 目标分支
      reason: "理由", // 选仓理由
    })), // 结束 50 仓数组
  }); // 结束解析
  assert.equal(reqCtx50.success, true); // 断言 50 通过
  assert.equal( // 51 仓被 RequirementContextSchema 拒绝
    RequirementContextSchema.safeParse({
      createdAt: "2026-12-01T02:00:00Z", // 固定时间
      requirementText: "需求", // 正文
      requirementSummary: "摘要", // 摘要
      repos: Array.from({ length: 51 }, (_, i) => ({ // 51 仓越界
        alias: `svc-${i}`, // 别名
        serviceName: `服务-${i}`, // 服务名
        branchMode: "branch-off" as const, // 模式
        baseBranch: "main", // 基线
        branch: `feat/mra-${i}`, // 目标分支
        reason: "理由", // 理由
      })), // 结束越界数组
    }).success,
    false,
  ); // 结束 RequirementContext 越界断言

  // 6. evaluatePlanGate 严格验证 D-01..D-04 与 externalOnlyFailedResolvedByUser 解除规则
  const basePlan = WorkspacePlanSchema.parse({ // 构造有效单仓基础方案
    requirementText: "MRA-404", // 仅外链单号
    requirementSummary: "外链单号", // 摘要
    hasSubstantiveText: false, // 无实质正文
    externalOnlyFailedResolvedByUser: false, // 尚未人工解除
    externalRefs: [{ raw: "MRA-404", kind: "issue", status: "failed", error: "404" }], // 失败外链
    title: "订单需求", // 标题
    slug: "mra-404", // slug
    workspaceKind: "single", // 单仓
    repos: [makeRepoPlan(0)], // 模型预选 selected: true 且分支合法
  }); // 结束基础方案
  // D-03: 即使模型预选 selected: true 且无其他阻塞，仍必须强制 PreviewBlocked
  const gateBlocked = evaluatePlanGate(basePlan, true); // 免确认打开也必须阻断
  assert.equal(gateBlocked.targetState, "PreviewBlocked"); // 阻断
  assert.equal(gateBlocked.canConfirm, false); // 禁确认
  assert.equal(gateBlocked.downgradedFromAutoCreate, true); // 标降级
  assert.ok(gateBlocked.totalBlockingCount >= 1); // 计入 external_only_fetch_failed
  // 人工手选/勾选置 externalOnlyFailedResolvedByUser=true -> 解除阻断落入 D-04 PreviewReady（免确认仍降级）
  const gateUserResolved = evaluatePlanGate({ ...basePlan, externalOnlyFailedResolvedByUser: true }, true); // 人工解除
  assert.equal(gateUserResolved.targetState, "PreviewReady"); // 降级停留预览可确认
  assert.equal(gateUserResolved.canConfirm, true); // 允许人工确认
  assert.equal(gateUserResolved.downgradedFromAutoCreate, true); // 免确认被外链失败降级
  assert.equal(gateUserResolved.hasFailedExternalRefs, true); // 保留外链告警
  // D-02: 实质正文 + 0 阻断 + 0 失败外链 + autoCreate=true -> Provisioning
  const cleanPlan = WorkspacePlanSchema.parse({
    ...basePlan,
    hasSubstantiveText: true,
    externalRefs: [{ raw: "MRA-4821", kind: "issue", status: "fetched", title: "订单优化" }],
  });
  assert.equal(evaluatePlanGate(cleanPlan, true).targetState, "Provisioning"); // D-02 免确认直建
  assert.equal(evaluatePlanGate(cleanPlan, false).targetState, "PreviewReady"); // D-01 默认停预览

  // 7. 校验新增 5 个 RPC/Subscription 输入输出与事件 Schema 最小合法解析
  assert.equal(AiPlanWatchInputSchema.safeParse({ jobId: "j1", requirementText: "   " }).success, false); // 空白需求拒
  assert.equal(AiPlanWatchInputSchema.safeParse({ jobId: "j1", requirementText: "测".repeat(20_000) }).success, true); // 20000 边界过
  assert.equal(AiPlanWatchInputSchema.safeParse({ jobId: "j1", requirementText: "测".repeat(20_001) }).success, false); // 20001 越界拒
  AiPlanEventSchema.parse({ type: "failed", jobId: "j1", code: "readonly_isolation_unavailable", message: "无只读隔离" });
  AiPlanHydrateInputSchema.parse({ plan: cleanPlan });
  AiPlanHydrateOutputSchema.parse({ plan: cleanPlan, gate: evaluatePlanGate(cleanPlan, false) });
  AiProvisionWatchInputSchema.parse({ jobId: "j2", plan: cleanPlan });
  AiProvisionEventSchema.parse({
    type: "rolled_back",
    jobId: "j2",
    reason: "metadata_persist_failed",
    failedRepoKey: null,
    message: "补写 metadata 失败",
    rollbackClean: false,
    orphanedWorkspaceId: "ws-orphan-1",
    cleanupErrors: ["archive failed"],
    preservedClonedPaths: [],
    rehydratedPlan: cleanPlan,
    rehydratedGate: evaluatePlanGate(cleanPlan, false),
  });
  AiCancelJobInputSchema.parse({ jobId: "j2" });
  AiCancelJobOutputSchema.parse({ jobId: "j2", accepted: true, state: "cancelling" });
  AiResendLeadInputSchema.parse({ workspaceId: "ws-1", leadAgentId: "ag-1", messageId: "mra-lead-j2" });
  AiResendLeadOutputSchema.parse({ sent: true, leadAgentId: "ag-1", messageId: "mra-lead-j2", error: null });
  const metaWithCtx = MultiRepoMetaSchema.parse({ // 校验 MultiRepoMetaSchema 可选 requirementContext
    version: 1, // 版本 1
    kind: "multi-repo", // 多仓类型
    slug: "mra-meta", // slug
    rootDir: "/tmp/mra-meta", // 根目录
    repos: [], // 空仓列表
    requirementContext: reqCtx50.success ? reqCtx50.data : undefined, // 写入需求上下文
  }); // 结束解析
  assert.ok(metaWithCtx.requirementContext); // 断言保留需求上下文

  // 8. CR-P1-10 反例：纯 Markdown 链接与尖括号裸链整体剥除，显示名称绝不误判为实质正文
  const mdOnlyPlan = WorkspacePlanSchema.parse({ // 构造纯 Markdown 外链 + 模型谎报 hasSubstantiveText=true + 有效预选仓的方案
    requirementText: "[订单中心重构需求](https://cooper.example.com/doc/123)", // 仅含带业务名称的 Markdown 链接
    requirementSummary: "外链读取失败", // 摘要
    hasSubstantiveText: true, // 模型撒谎声称含实质正文
    externalOnlyFailedResolvedByUser: false, // 用户未手动解锁
    externalRefs: [{ raw: "https://cooper.example.com/doc/123", kind: "doc", status: "failed", error: "403" }], // 外链查询失败
    title: "订单重构", // 标题
    slug: "mra-md-only", // slug
    workspaceKind: "single", // 单仓
    repos: [makeRepoPlan(0)], // 含有效预选仓
  }); // 结束构造
  const mdGateBlocked = evaluatePlanGate(mdOnlyPlan, true); // 门控必须强制阻断
  assert.equal(mdGateBlocked.targetState, "PreviewBlocked", "纯 Markdown 链接外链失败时即使模型撒谎也必须 PreviewBlocked");
  assert.equal(mdGateBlocked.canConfirm, false, "纯 Markdown 链接外链失败未人工解锁前严禁确认");
  const angleLinkBlocked = evaluatePlanGate({ ...mdOnlyPlan, requirementText: "<https://cooper.example.com/doc/123>" }, true); // 裸尖括号链接同样必须阻断
  assert.equal(angleLinkBlocked.targetState, "PreviewBlocked", "纯尖括号链接外链失败必须强制 PreviewBlocked");
  const mdWithRealText = evaluatePlanGate({ ...mdOnlyPlan, requirementText: "新增超时自动关单定时任务，参考 [订单中心重构需求](https://cooper.example.com/doc/123)" }, false); // 补充实质正文后解锁为 PreviewReady
  assert.equal(mdWithRealText.targetState, "PreviewReady", "用户显式补充实质正文后应解除纯外链阻断");
  assert.equal(mdWithRealText.canConfirm, true, "补充实质正文后允许确认");
  const mdManualUnlock = evaluatePlanGate({ ...mdOnlyPlan, externalOnlyFailedResolvedByUser: true }, true); // 手动解锁亦放行但保持降级停留预览
  assert.equal(mdManualUnlock.targetState, "PreviewReady", "用户手动解锁后允许停留预览确认");
  assert.equal(mdManualUnlock.canConfirm, true, "手动解锁后可确认");

  // 9. CR-P1-10 R3 反例：显示名含嵌套成对方括号的 Markdown 链接整体剥除，外链失败且模型撒谎 hasSubstantiveText=true 时仍强制 PreviewBlocked
  const nestedTicketMdBlocked = evaluatePlanGate(
    { ...mdOnlyPlan, requirementText: "[[MRA-100] 订单重构](https://cooper.example.com/doc/1)", externalRefs: [{ raw: "https://cooper.example.com/doc/1", kind: "doc", status: "failed", error: "403" }] },
    true,
  ); // 测试 [[MRA-100] 订单重构](https://...)
  assert.equal(nestedTicketMdBlocked.targetState, "PreviewBlocked", "嵌套方括号 [[MRA-100] 订单重构](https://...) 外链失败时即使模型撒谎也必须 PreviewBlocked");
  assert.equal(nestedTicketMdBlocked.canConfirm, false, "嵌套方括号 Markdown 链接未解锁前严禁确认");
  const nestedInnerMdBlocked = evaluatePlanGate(
    { ...mdOnlyPlan, requirementText: "[外[内]标](https://cooper.example.com/doc/2)", externalRefs: [{ raw: "https://cooper.example.com/doc/2", kind: "doc", status: "failed", error: "403" }] },
    true,
  ); // 测试 [外[内]标](https://...)
  assert.equal(nestedInnerMdBlocked.targetState, "PreviewBlocked", "嵌套方括号 [外[内]标](https://...) 外链失败时即使模型撒谎也必须 PreviewBlocked");
  assert.equal(nestedInnerMdBlocked.canConfirm, false, "内嵌方括号 Markdown 链接未解锁前严禁确认");
  const nestedMdWithRealText = evaluatePlanGate(
    { ...mdOnlyPlan, requirementText: "新增超时自动关单定时任务，详见 [[MRA-100] 订单重构](https://cooper.example.com/doc/1)", externalRefs: [{ raw: "https://cooper.example.com/doc/1", kind: "doc", status: "failed", error: "403" }] },
    false,
  ); // 附带实质正文 + 嵌套方括号 Markdown 链接应放行 PreviewReady
  assert.equal(nestedMdWithRealText.targetState, "PreviewReady", "附带实质正文与嵌套方括号 Markdown 链接时应解除纯外链阻断");
  assert.equal(nestedMdWithRealText.canConfirm, true, "附带实质正文后允许确认");

  // 10. CR-P1-10 R4 线性复杂度反例：20,000 字符无链接目标深层嵌套方括号严守 O(n)，防止 Θ(n²) DoS 退化
  const deepNestedBracketsOnly = "[".repeat(10_000) + "]".repeat(10_000); // 构造 20,000 字符纯嵌套方括号反例（无链接目标）
  const startOnlyMs = performance.now(); // 记录纯嵌套方括号判定起始时间
  const hasTextOnPureBrackets = detectHasSubstantiveRequirementText(deepNestedBracketsOnly); // 执行实质正文判定（触发 stripMarkdownExternalLinks）
  const elapsedOnlyMs = performance.now() - startOnlyMs; // 计算 20,000 字符纯嵌套方括号耗时（毫秒）
  assert.equal(hasTextOnPureBrackets, false, "20,000 字符无链接目标纯嵌套方括号不应判定为实质正文"); // 校验判定语义正确
  assert.ok(elapsedOnlyMs < 100, `20,000 字符深层嵌套方括号应满足线性耗时 < 100ms，实测 ${elapsedOnlyMs.toFixed(2)}ms`); // 校验无 Θ(n²) 退化

  const deepNestedWithSubstantiveText = "[".repeat(10_000) + "订单超时自动关单" + "]".repeat(10_000); // 构造深层嵌套方括号包裹实质正文的正例
  const startTextMs = performance.now(); // 记录深层嵌套含正文判定起始时间
  const hasTextOnNestedContent = detectHasSubstantiveRequirementText(deepNestedWithSubstantiveText); // 执行实质正文判定
  const elapsedTextMs = performance.now() - startTextMs; // 计算深层嵌套含正文耗时（毫秒）
  assert.equal(hasTextOnNestedContent, true, "深层嵌套方括号内含实质正文时仍应正确判定为 true"); // 校验无链接目标时不误吞内部正文
  assert.ok(elapsedTextMs < 100, `深层嵌套方括号含正文应满足线性耗时 < 100ms，实测 ${elapsedTextMs.toFixed(2)}ms`); // 校验含正文路径同样为 O(n)
}); // 结束 MRA-001 T1 共享契约单测
// 改动原因：双向合并保留 MRA-001 与 MRS-001 全量契约单测；业务背景：确保 rebase 零用例丢失；影响范围：tests/schema.test.ts
// 改动原因：新增 TC-MRS001-23 与 TC-MRS001-13 共享契约、向后兼容及 T1 服务端接线单测；业务背景：确保 CONTRACT-MRS001-01..07 全量 Schema 与 5 个独立具名 RPC/Subscription 符合规范、旧版 Meta 无损互通且 index.server.ts 仅注册 T1 范围；影响范围：shared/schema.ts、shared/rpc.ts、index.server.ts
test("TC-MRS001-23 & TC-MRS001-13: MRS-001 共享契约、Meta v1 新旧兼容、5 独立具名 RPC/Sub 与 T1 服务端接线", () => { // 验证 MRS-001 共享契约与兼容边界
  assert.equal(MAX_SERVICE_AUDIT_LOG_ENTRIES, 50); // 确认审计日志滚动上限常量精确为 50（CONTRACT-MRS001-01）
  assert.equal(Object.keys(multiRepoContracts).length, 10); // 确认一期聚合契约仍严格保持 10 项不破坏既有接口（TC-MRS001-13）

  const newContracts = [ // 收集 MRS-001 新增的 5 个独立具名契约
    preDetachCheckRpc, // 移除前安全预检 RPC
    preUpgradeCheckRpc, // 原生单仓升级预检 RPC
    upgradeToMultiRepoRpc, // 原生单仓升级 RPC
    retryUpgradeHandoffRpc, // 重试升级 Handoff RPC
    watchTopologySubscription, // 轻量全局拓扑订阅
  ]; // 结束新契约集合
  assert.deepEqual( // 严格核对 5 个契约传输名称
    newContracts.map((item) => item.name), // 提取契约传输名列表
    [
      "multi_repo.pre_detach_check", // CONTRACT-MRS001-03
      "multi_repo.pre_upgrade_check", // CONTRACT-MRS001-07
      "multi_repo.upgrade_to_multi_repo", // CONTRACT-MRS001-05
      "multi_repo.retry_upgrade_handoff", // CONTRACT-MRS001-05
      "multi_repo.watch_topology", // CONTRACT-MRS001-06
    ],
  ); // 结束传输名断言
  for (const contract of newContracts) { // 逐一校验符合 SDK 传输命名正则
    assert.match(contract.name, /^multi_repo\.[a-z][a-z0-9_]*$/); // 仅允许小写蛇形命名
  } // 结束命名校验循环

  // 1. TC-MRS001-23：新 Schema 读取旧版 Meta v1（不含 serviceAuditLog / upgradedFrom）无损兼容并自动补齐默认值
  const legacyRawMeta = { // 模拟旧版持久化在磁盘/宿主上的 MultiRepoMeta v1
    version: 1 as const, // 固定 version 1
    kind: "multi-repo" as const, // 固定 multi-repo
    slug: "legacy-ws", // 工作区目录名
    rootDir: "/tmp/multi/legacy-ws", // 工作区根路径
    repos: [ // 既有子仓数组
      {
        id: "r-1", // 子仓 ID
        projectId: "p-1", // 项目 ID
        alias: "api", // 别名
        repoRoot: "/repos/api", // 主仓根
        worktreePath: "/tmp/multi/legacy-ws/api", // worktree 路径
        baseBranch: "main", // 基准分支
        branch: "feat/legacy", // 当前分支
      },
    ],
    reviewedHashes: { "r-1:app.txt": "0123456789abcdef" }, // 保留 MRP2-001 既有已阅映射
  }; // 结束旧版样本构造
  const parsedLegacy = MultiRepoMetaSchema.parse(legacyRawMeta); // 用新版 Schema 解析旧版样本
  assert.equal(parsedLegacy.version, 1); // version 保持 1
  assert.deepEqual(parsedLegacy.serviceAuditLog, []); // 缺省自动补空数组
  assert.equal(parsedLegacy.upgradedFrom, undefined); // 缺省为 undefined
  assert.deepEqual(parsedLegacy.reviewedHashes, legacyRawMeta.reviewedHashes); // 既有已阅映射零损失

  // 2. TC-MRS001-23：含新字段的 Meta v1 被模拟旧版 Schema 读取时自动剥离新增键且旧键全等
  const auditEntry = ServiceAuditEntrySchema.parse({ // 构造合法审计条目
    id: "aud-1", // 审计条目唯一 ID
    at: "2026-12-01T00:00:00.000Z", // UTC 时间戳
    action: "attach", // 操作类型
    actorType: "agent", // 操作者角色
    actorAgentId: "lead-1", // 代理 ID
    repoId: "r-1", // 子仓 ID
    alias: "api", // 别名
    repoRoot: "/repos/api", // 主仓根
    branch: "feat/legacy", // 分支
    reason: "需要联调 API", // 原因说明
  }); // 结束审计条目解析
  const handoffState = UpgradedFromHandoffSchema.parse({ // 构造嵌套 Handoff 持久化状态
    status: "succeeded", // 终态
    sourceAgentId: "src-agent-1", // 源会话 ID
    targetAgentId: "dst-agent-1", // 目标会话 ID
    idempotencyKey: "upgrade-handoff:ws-2:src-agent-1", // 幂等键
    messageId: "msg-1", // 投递消息 ID
    updatedAt: "2026-12-01T00:00:01.000Z", // 更新时间
  }); // 结束嵌套 Handoff 状态解析
  const newMeta = MultiRepoMetaSchema.parse({ // 构造含全部新增字段的新版 Meta v1
    ...legacyRawMeta, // 复用旧键
    serviceAuditLog: [auditEntry], // 写入审计日志
    upgradedFrom: { // 写入升级来源与嵌套幂等状态
      sourceWorkspaceId: "ws-native-1", // 源单仓 ID
      sourceAgentId: "src-agent-1", // 顶层源会话 ID
      upgradedAt: "2026-12-01T00:00:00.000Z", // 升级时间
      handoff: handoffState, // 嵌套 Handoff 状态
    },
  }); // 结束新版 Meta 解析
  const SimulatedOldMetaSchema = z.object({ // 构造与旧版本完全等价的 Meta v1 Schema（不含新增键）
    version: z.literal(1), // 旧版 version
    kind: z.literal("multi-repo"), // 旧版 kind
    slug: SafeSlugSchema, // 旧版 slug
    rootDir: z.string().min(1), // 旧版 rootDir
    setId: z.string().min(1).optional(), // 旧版 setId
    repos: z.array(RepoBindingSchema), // 旧版 repos
    reviewedHashes: z.record(z.string(), z.string()).default({}), // 旧版 reviewedHashes
  }); // 结束旧版对照 Schema
  const strippedByOld = SimulatedOldMetaSchema.parse(newMeta); // 模拟旧版只读解析新版数据
  assert.deepEqual(strippedByOld, legacyRawMeta); // 断言旧键全等且未知新键被 Zod 默认剥离不报错
  assert.equal("serviceAuditLog" in strippedByOld, false); // 记录回滚限制：旧版写回会丢失新增审计键
  assert.equal("upgradedFrom" in strippedByOld, false); // 记录回滚限制：旧版写回会丢失升级溯源键

  // 3. CONTRACT-MRS001-02 / 03 / 04：Attach/Detach/PreDetach 契约边界校验
  const attachWithReason = AttachRepoInputSchema.parse({ // 校验 AttachRepoInputSchema 接受可选 reason
    workspaceId: "ws-1", // 工作区 ID
    repo: { projectId: "p-1", repoRoot: "/repos/api", alias: "api", baseBranch: "main", branch: "feat/x" }, // 子仓配置
    reason: "  新增服务联调  ", // 带首尾空白由 trim 规范化
  }); // 结束 attach 入参解析
  assert.equal(attachWithReason.reason, "新增服务联调"); // 断言 trim 生效
  assert.equal( // 校验超过 500 字符的 reason 被拒绝
    AttachRepoInputSchema.safeParse({ ...attachWithReason, reason: "a".repeat(501) }).success,
    false,
  ); // 结束超长 reason 断言

  const detachDefaults = DetachRepoInputSchema.parse({ workspaceId: "ws-1", repoId: "r-1" }); // 校验省略可选项时的默认值
  assert.equal(detachDefaults.force, false); // force 默认 false
  assert.equal(detachDefaults.acknowledgeTerminalCheckWarning, false); // acknowledgeTerminalCheckWarning 默认 false
  assert.equal(detachDefaults.confirmAlias, undefined); // confirmAlias 默认 undefined
  assert.equal( // 校验非法 confirmAlias 被 SafeAliasSchema 拦截
    DetachRepoInputSchema.safeParse({ workspaceId: "ws-1", repoId: "r-1", force: true, confirmAlias: "../api" }).success,
    false,
  ); // 结束非法 confirmAlias 断言

  const activeTurnAgent = ActiveBlockingAgentSchema.parse({ // 校验 active_turn 与 label_alias 枚举
    agentId: "a-1", // 会话 ID
    title: "Worker", // 标题
    status: "active_turn", // idle + activeTurn 边缘态映射
    matchReason: "label_alias", // 含 legacy multi-repo-alias 映射
  }); // 结束活跃 Agent 校验
  assert.equal(activeTurnAgent.status, "active_turn"); // 断言边缘态合法
  assert.equal(PreDetachCheckInputSchema.parse({ workspaceId: "ws-1", repoId: "r-1" }).repoId, "r-1"); // 校验预检入参
  const preDetachOut = PreDetachCheckOutputSchema.parse({ // 校验 PreDetachCheckOutputSchema 全字段
    workspaceId: "ws-1", // 工作区 ID
    repoId: "r-1", // 子仓 ID
    alias: "api", // 别名
    repoCount: 2, // 当前子仓数
    isLastRepo: false, // 非末仓
    safety: { // 完整归档安全指标
      repoId: "r-1", // 子仓 ID
      alias: "api", // 别名
      worktreePath: "/tmp/multi/ws-1/api", // worktree 路径
      branch: "feat/x", // 分支
      dirtyCount: 0, // 脏文件数
      untrackedCount: 0, // 未跟踪数
      unpushedCount: 0, // 未推送数
      safeToRemove: true, // 归档安全
    },
    aheadOfBaseCount: 1, // 独立核验领先 baseBranch 的提交数
    aheadOfBaseUnknown: false, // baseBranch 可解析
    detachSafeToRemove: false, // 因领先 baseBranch 故不可安全移除
    blockingAgents: [], // 无活跃会话阻断
    blockingTerminals: [], // 无活跃终端阻断
    rootTerminalsCount: 1, // 聚合根终端仅提示不阻断
    terminalCheckStatus: "ok", // 终端检测可用
    terminalCheckVerified: true, // 终端检查已验证
    canDetachClean: false, // 不可直接干净移除
    canDetachWithTerminalWarning: false, // 非终端告警分支
    canForceDetach: true, // 允许走强删逃生舱
  }); // 结束预检出参解析
  assert.equal(preDetachOut.detachSafeToRemove, false); // 断言双维度结果

  // 4. CONTRACT-MRS001-05 / 06 / 07：升级、重试与拓扑事件 Schema 校验
  assert.equal(PreUpgradeCheckInputSchema.parse({ sourceWorkspaceId: "ws-native", slug: "pay-up" }).slug, "pay-up"); // 校验升级预检入参
  const preUpOut = PreUpgradeCheckOutputSchema.parse({ // 校验升级预检出参
    isUpgradable: true, // 允许升级
    sourceWorkspaceId: "ws-native", // 源工作区 ID
    projectId: "proj-api", // 项目 ID
    repoRoot: "/repos/api", // 主仓根
    currentBranch: null, // detached HEAD 返回 null
    headSha: "a".repeat(40), // 40 位 SHA
    defaultBranch: "main", // 默认分支
    isDirty: false, // 工作树干净
    stagedCount: 0, // 暂存数
    unstagedCount: 0, // 未暂存数
    untrackedCount: 0, // 未跟踪数
    suggestedSourceBranch: "feat/pay-up", // 建议分支
    candidateAgents: [ // 候选活跃会话列表
      {
        agentId: "ag-1", // 会话 ID
        title: "主会话", // 标题
        status: "idle", // 状态
        parentAgentId: null, // 主会话无父 ID
        updatedAt: "2026-12-01T00:00:00.000Z", // 更新时间
      },
    ],
    defaultSourceAgentId: "ag-1", // 默认选中首项
  }); // 结束升级预检出参解析
  assert.equal(preUpOut.currentBranch, null); // 断言 detached HEAD 允许 null

  const upIn = UpgradeToMultiRepoInputSchema.parse({ // 校验升级入参含 40 位 expectedHeadSha 与 handoff 默认值
    sourceWorkspaceId: "ws-native", // 源工作区 ID
    title: "升级多仓", // 标题
    slug: "pay-up", // 目录名
    sourceBranch: "feat/pay-up", // 源仓新分支
    expectedHeadSha: "0123456789abcdef0123456789abcdef01234567", // 合法 40 位 hex SHA
    additionalRepos: [{ projectId: "p-2", repoRoot: "/repos/web", alias: "web", baseBranch: "main", branch: "feat/pay-up" }], // 追加仓
  }); // 结束升级入参解析
  assert.equal(upIn.handoff.enabled, true); // 校验 handoff 默认启用
  assert.equal( // 校验非 40 位 hex 的 expectedHeadSha 被拒绝
    UpgradeToMultiRepoInputSchema.safeParse({ ...upIn, expectedHeadSha: "not-a-sha" }).success,
    false,
  ); // 结束非法 expectedHeadSha 断言
  assert.equal( // 校验升级出参与重试入出参解析通过
    UpgradeToMultiRepoOutputSchema.parse({ workspaceId: "ws-2", meta: newMeta, handoff: { status: "skipped" } }).handoff.status,
    "skipped",
  ); // 结束升级出参断言
  assert.equal(
    RetryUpgradeHandoffInputSchema.parse({ targetWorkspaceId: "ws-2", sourceWorkspaceId: "ws-native", sourceAgentId: "ag-1" }).sourceAgentId,
    "ag-1",
  ); // 结束重试入参断言
  assert.equal(
    RetryUpgradeHandoffOutputSchema.parse({ targetWorkspaceId: "ws-2", handoff: { status: "failed", error: "[UPGRADE_SOURCE_MISMATCH] mismatch" } }).handoff.status,
    "failed",
  ); // 结束重试出参断言
  assert.equal( // 校验结构化拓扑事件 5 类 action 合法
    TopologyChangedEventSchema.parse({
      workspaceId: "ws-2", // 工作区 ID
      action: "upgraded", // 升级动作
      repoCount: 2, // 子仓数
      updatedAt: "2026-12-01T00:00:00.000Z", // 时间戳
    }).action,
    "upgraded",
  ); // 结束拓扑事件校验

  // 5. 校验 index.server.ts 严格按 T1 边界仅注册 preDetachCheckRpc，不提前注册 T2/T4 契约
  const t1Registered = new Set<string>(); // 捕获服务端已注册契约名
  const fakeT1Server = { // 构造最小假 PluginServerContext
    registerSettings() { // 模拟设置注册
      return {
        async read() { return { status: "ready" as const, revision: "1", values: {} }; }, // 返回默认设置
        subscribe() { return () => {}; }, // 返回空退订函数
      };
    },
    handle(contract: { name: string }) { t1Registered.add(contract.name); }, // 记录注册名
    addHook() { return () => {}; }, // 返回空钩子注销函数
  }; // 结束假服务端对象
  const t1Cleanup = contribute(fakeT1Server as unknown as Parameters<typeof contribute>[0]); // 执行服务端接线
  try { // 确保释放资源
    assert.ok(t1Registered.has(preDetachCheckRpc.name), "T1 必须注册 multi_repo.pre_detach_check"); // 校验 T1 预检 RPC 已注册
    assert.equal(t1Registered.has(watchTopologySubscription.name), true, "T2 必须注册 multi_repo.watch_topology 拓扑订阅"); // 改动原因：T2 已完成 watchTopologySubscription 注册；业务背景：TC-MRS001-13 服务端契约注册校验；影响范围：tests/schema.test.ts 阶段性接线断言
    assert.equal(t1Registered.has(preUpgradeCheckRpc.name), true, "T4 必须注册 multi_repo.pre_upgrade_check"); // 改动原因：T4-A 完成单仓升级只读预检 RPC 服务端接线；业务背景：CONTRACT-MRS001-07 权威预检入口注册校验；影响范围：tests/schema.test.ts 服务端契约注册断言
    assert.equal(t1Registered.has(upgradeToMultiRepoRpc.name), true, "T4 必须注册 multi_repo.upgrade_to_multi_repo"); // 改动原因：T4-A 完成原生单仓升级多仓 RPC 服务端接线；业务背景：CONTRACT-MRS001-05 升级提交入口注册校验；影响范围：tests/schema.test.ts 服务端契约注册断言
    assert.equal(t1Registered.has(retryUpgradeHandoffRpc.name), true, "T4 必须注册 multi_repo.retry_upgrade_handoff"); // 改动原因：T4-A 完成升级 Handoff 幂等重试 RPC 服务端接线；业务背景：CONTRACT-MRS001-05 重试入口注册校验；影响范围：tests/schema.test.ts 服务端契约注册断言
  } finally { // 回收资源
    t1Cleanup(); // 清理注册的 watcher 与 hooks
  } // 结束 T1 接线范围校验
}); // 结束 TC-MRS001-23 & TC-MRS001-13 测试

// 改动原因：新增 MRA-002 T1 务实瘦身版共享 Schema 与精简 RPC/Subscription 契约单测；
// 业务背景：覆盖历史缺字段向后兼容、resolveWorkspacePlanningPhase、五态 planningPhase、空多仓规划态 repos:[] 与 8 个新契约正负例；
// 影响范围：tests/schema.test.ts、shared/schema.ts、shared/rpc.ts。
test("TC-MRA002-T1: 空多仓规划 Meta 向后兼容、resolveWorkspacePlanningPhase 与 8 个精简 RPC/Subscription 契约", () => { // 验证 MRA-002 T1 契约与兼容边界
  // 1. 严守一期 10 项聚合契约零变更，核对 MRA-002 新增 7 个 RPC 与 1 个 Subscription 命名规范
  assert.equal(Object.keys(multiRepoContracts).length, 10); // 一期聚合契约保持 10 项
  const mra002Contracts = [ // 收集 MRA-002 精简版新增的 8 个独立具名契约
    startAiSessionPlanningRpc, // 秒建空多仓并启动规划会话
    getPlanningStateRpc, // 查询规划态/提案/建仓进度
    supplementPlanningRequirementRpc, // 补充需求正文并重算纯外链阻断
    approveAndCommitPlanRpc, // 确认提案并启动后台异步建仓
    cancelBatchAttachRpc, // 取消后台建仓并回退提案态
    abandonEmptyWorkspaceRpc, // 放弃空多仓并清理目录
    retryPlanningSessionRpc, // 重试失败的规划/Lead 会话
    watchPlanningProgressSubscription, // 规划与后台建仓进度实时订阅
  ]; // 结束 MRA-002 契约列表
  assert.deepEqual( // 逐一校验传输命名规范
    mra002Contracts.map((c) => c.name), // 提取契约传输名
    [
      "multi_repo.start_ai_session_planning",
      "multi_repo.get_planning_state",
      "multi_repo.supplement_planning_requirement",
      "multi_repo.approve_and_commit_plan",
      "multi_repo.cancel_batch_attach",
      "multi_repo.abandon_empty_workspace",
      "multi_repo.retry_planning_session",
      "multi_repo.watch_planning_progress",
    ],
  ); // 结束传输名断言
  for (const contract of mra002Contracts) { // 确认符合 SDK 命名规则
    assert.match(contract.name, /^multi_repo\.[a-z][a-z0-9_]*$/); // 仅允许小写蛇形命名
  } // 结束命名正则校验

  // 2. 历史缺字段 MultiRepoMeta 向后兼容，且 resolveWorkspacePlanningPhase 缺省返回 "ready"
  const legacyMeta = MultiRepoMetaSchema.parse({ // 模拟历史普通多仓工作区元数据（不含任何 MRA-002 新字段）
    version: 1,
    kind: "multi-repo",
    slug: "legacy-normal-ws",
    rootDir: "/tmp/multi/legacy-normal-ws",
    repos: [
      {
        id: "r-1",
        projectId: "p-1",
        alias: "order-svc",
        repoRoot: "/repos/order-svc",
        worktreePath: "/tmp/multi/legacy-normal-ws/order-svc",
        baseBranch: "main",
        branch: "feat/legacy",
      },
    ],
  }); // 结束历史元数据解析
  assert.equal(legacyMeta.planningOrigin, undefined); // 历史缺省保持 undefined
  assert.equal(legacyMeta.planningPhase, undefined); // 历史缺省保持 undefined
  assert.equal(resolveWorkspacePlanningPhase(legacyMeta), "ready"); // 历史缺字段必须视为 ready
  assert.equal(resolveWorkspacePlanningPhase(undefined), "ready"); // undefined 安全回退 ready
  assert.equal(resolveWorkspacePlanningPhase(null), "ready"); // null 安全回退 ready

  // 3. 校验五态 planningPhase 与两类 planningOrigin 正负例
  for (const origin of ["ai-session", "manual"] as const) { // 遍历合法规划来源枚举
    assert.equal(PlanningOriginSchema.parse(origin), origin); // 校验通过
  } // 结束来源枚举正例
  assert.equal(PlanningOriginSchema.safeParse("unknown").success, false); // 非法来源应被拒绝

  for (const phase of ["planning", "proposal_ready", "provisioning", "ready", "failed"] as const) { // 遍历合法五态枚举
    assert.equal(WorkspacePlanningPhaseSchema.parse(phase), phase); // 校验通过
    assert.equal(resolveWorkspacePlanningPhase({ planningPhase: phase }), phase); // resolveWorkspacePlanningPhase 原样透传
  } // 结束阶段枚举正例
  assert.equal(WorkspacePlanningPhaseSchema.safeParse("frozen").success, false); // 已剥离状态不得混入枚举

  // 4. 空多仓规划态支持 repos: []，且不破坏手动创建 CreateWorkspaceInputSchema 至少 1 仓校验
  const pendingPlan = PendingPlanSchema.parse({ // 构造复用了 WorkspacePlanRepoSchema 的精简提案快照
    planVersion: 2,
    summary: "拆分订单与支付两个服务联合改造",
    repos: [
      {
        key: "order",
        selected: true,
        serviceName: "订单服务",
        alias: "order-svc",
        sourceKind: "registered",
        projectId: "p-1",
        repoRoot: "/repos/order-svc",
        branchMode: "branch-off",
        baseBranch: "main",
        branch: "feat/mra002-demo",
      },
    ],
    warnings: ["部分远端分支待拉取"],
    externalLinkBlocked: false,
    manualOverrideConfirmed: false,
    updatedAt: "2026-12-02T15:00:00.000Z",
  }); // 结束提案解析
  assert.equal(pendingPlan.planVersion, 2); // 校验版本号
  assert.equal(PendingPlanSchema.safeParse({ ...pendingPlan, planVersion: 0 }).success, false); // planVersion 必须为正整数

  const planningSession = PlanningSessionStateSchema.parse({ // 校验只读规划会话状态
    agentId: "agent-plan-1",
    status: "active",
    createdAt: "2026-12-02T15:00:00.000Z",
  }); // 结束规划会话解析
  assert.equal(planningSession.status, "active"); // 断言活跃状态

  const batchProgress = BatchProgressSchema.parse({ // 校验后台建仓逐仓实时进度
    txnId: "txn-001",
    status: "running",
    total: 2,
    completed: 1,
    currentRepo: "pay-svc",
    steps: [
      { alias: "order-svc", status: "done" },
      { alias: "pay-svc", status: "cloning", message: "正在克隆远端仓库" },
    ],
    updatedAt: "2026-12-02T15:01:00.000Z",
  }); // 结束进度解析
  assert.equal(batchProgress.steps.length, 2); // 断言步数

  const devLeadSession = DevLeadSessionStateSchema.parse({ // 校验开发 Lead 会话状态
    agentId: "agent-lead-1",
    status: "active",
  }); // 结束 Lead 会话解析
  assert.equal(devLeadSession.status, "active"); // 断言活跃状态

  const emptyPlanningMeta = MultiRepoMetaSchema.parse({ // 校验空多仓规划态完整扩展字段与 repos: []
    version: 1,
    kind: "multi-repo",
    slug: "ai-empty-ws",
    rootDir: "/tmp/multi/ai-empty-ws",
    repos: [],
    planningOrigin: "ai-session",
    planningPhase: "proposal_ready",
    planningSession,
    originalRequirementText: "重构订单退款链路",
    supplementedRequirementText: "补充：需兼容历史灰度开关",
    pendingPlan,
    batchProgress,
    devLeadSession,
  }); // 结束空多仓规划 Meta 解析
  assert.equal(emptyPlanningMeta.repos.length, 0); // 允许空仓库数组
  assert.equal(resolveWorkspacePlanningPhase(emptyPlanningMeta), "proposal_ready"); // 精确解析规划阶段
  assert.equal( // 手动创建多仓入参仍严格要求至少选择 1 个仓库
    CreateWorkspaceInputSchema.safeParse({
      title: "手动空仓应拒",
      slug: "manual-empty",
      repos: [],
    }).success,
    false,
  ); // 结束手动校验保护断言

  // 5. 校验 MRA-002 精简版 7 个 RPC 与 1 个 Subscription 正负例
  const startIn = StartAiSessionPlanningInputSchema.parse({ // 校验启动空多仓规划入参
    requirementText: "  新增退款幂等校验  ",
    title: "退款幂等",
    slug: "refund-idempotent",
  }); // 结束入参解析
  assert.equal(startIn.requirementText, "新增退款幂等校验"); // 自动 trim
  assert.equal(StartAiSessionPlanningInputSchema.safeParse({ requirementText: "   " }).success, false); // 空白需求拒绝
  assert.equal(StartAiSessionPlanningInputSchema.safeParse({ requirementText: "测".repeat(20_001) }).success, false); // 超长需求拒绝
  assert.equal(StartAiSessionPlanningInputSchema.safeParse({ requirementText: "ok", slug: "../bad" }).success, false); // 非法 slug 拒绝
  StartAiSessionPlanningOutputSchema.parse({ // 校验启动出参
    workspaceId: "ws-plan-1",
    meta: emptyPlanningMeta,
    planningSession,
  }); // 结束启动出参校验

  assert.equal(GetPlanningStateInputSchema.safeParse({ workspaceId: "" }).success, false); // 空 workspaceId 拒绝
  GetPlanningStateOutputSchema.parse({ // 校验状态查询出参
    workspaceId: "ws-plan-1",
    planningOrigin: "ai-session",
    planningPhase: "proposal_ready",
    meta: emptyPlanningMeta,
  }); // 结束状态查询出参校验

  assert.equal(SupplementPlanningRequirementInputSchema.safeParse({ workspaceId: "ws-1", supplementedRequirementText: "  " }).success, false); // 空白补充需求拒绝
  SupplementPlanningRequirementOutputSchema.parse({ // 校验补充需求出参
    workspaceId: "ws-1",
    planningPhase: "proposal_ready",
    meta: emptyPlanningMeta,
    externalLinkBlocked: false,
  }); // 结束补充需求出参校验

  const approveIn = ApproveAndCommitPlanInputSchema.parse({ // 校验确认提交建仓入参
    workspaceId: "ws-1",
    expectedPlanVersion: 2,
    manualOverrideConfirmed: true,
  }); // 结束入参解析
  assert.equal(approveIn.expectedPlanVersion, 2); // 校验期望版本
  assert.equal(ApproveAndCommitPlanInputSchema.safeParse({ workspaceId: "ws-1", expectedPlanVersion: 0 }).success, false); // 非正整数版本拒绝
  ApproveAndCommitPlanOutputSchema.parse({ // 校验确认提交建仓出参
    workspaceId: "ws-1",
    accepted: true,
    txnId: "txn-001",
    planningPhase: "provisioning",
    batchProgress,
    meta: { ...emptyPlanningMeta, planningPhase: "provisioning" },
  }); // 结束出参校验

  assert.equal(CancelBatchAttachInputSchema.safeParse({ workspaceId: "" }).success, false); // 空 workspaceId 拒绝
  CancelBatchAttachOutputSchema.parse({ // 校验取消建仓出参
    workspaceId: "ws-1",
    accepted: true,
    planningPhase: "proposal_ready",
    meta: emptyPlanningMeta,
  }); // 结束取消出参校验

  assert.equal(AbandonEmptyWorkspaceInputSchema.safeParse({ workspaceId: "" }).success, false); // 空 workspaceId 拒绝
  AbandonEmptyWorkspaceOutputSchema.parse({ workspaceId: "ws-1", abandoned: true }); // 校验放弃空多仓出参

  const retryDefault = RetryPlanningSessionInputSchema.parse({ workspaceId: "ws-1" }); // 校验重试入参默认值
  assert.equal(retryDefault.target, "planning"); // 默认重试规划会话
  assert.equal(RetryPlanningSessionInputSchema.safeParse({ workspaceId: "ws-1", target: "unknown" }).success, false); // 非法 target 拒绝
  RetryPlanningSessionOutputSchema.parse({
    workspaceId: "ws-1",
    target: "dev_lead",
    meta: emptyPlanningMeta,
  }); // 校验重试出参

  assert.equal(WatchPlanningProgressInputSchema.safeParse({ workspaceId: "" }).success, false); // 订阅空 workspaceId 拒绝
  const progressEvent = PlanningProgressEventSchema.parse({ // 校验进度推送事件
    workspaceId: "ws-1",
    type: "batch_progress",
    planningPhase: "provisioning",
    batchProgress,
    updatedAt: "2026-12-02T15:01:00.000Z",
  }); // 结束事件解析
  assert.equal(progressEvent.type, "batch_progress"); // 校验事件类型
  assert.equal(
    PlanningProgressEventSchema.safeParse({ ...progressEvent, type: "invalid_evt" }).success,
    false,
  ); // 非法事件类型拒绝

  // AI 建区 UX Batch 1：PlanningSessionStatus unlocked、UnlockPlanningSession 契约与 DevLeadSessionState.createdAt
  for (const status of ["creating", "active", "archived", "failed", "unlocked"] as const) {
    assert.equal(PlanningSessionStatusSchema.parse(status), status);
  }
  assert.equal(PlanningSessionStatusSchema.safeParse("unknown").success, false);
  assert.equal(unlockPlanningSessionRpc.name, "multi_repo.unlock_planning_session");
  assert.equal(UnlockPlanningSessionInputSchema.safeParse({ workspaceId: "" }).success, false);
  assert.equal(UnlockPlanningSessionInputSchema.parse({ workspaceId: "ws-1" }).workspaceId, "ws-1");
  const unlockedMeta = MultiRepoMetaSchema.parse({
    ...emptyPlanningMeta,
    planningPhase: "ready",
    planningSession: { agentId: "ag-plan-1", status: "unlocked" },
    devLeadSession: { agentId: "ag-plan-1", status: "active", createdAt: "2026-12-21T10:00:00.000Z" },
  });
  const unlockOut = UnlockPlanningSessionOutputSchema.parse({
    workspaceId: "ws-1",
    unlocked: true,
    planningPhase: "ready",
    unlockedAgentId: "ag-plan-1",
    meta: unlockedMeta,
  });
  assert.equal(unlockOut.unlocked, true);
  assert.equal(unlockOut.meta.devLeadSession?.createdAt, "2026-12-21T10:00:00.000Z");
}); // 结束 TC-MRA002-T1 测试
