import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BranchListSchema,
  CreateWorkspaceInputSchema,
  FileDiffSchema,
  ListMultiRepoWorkspacesInputSchema,
  ListMultiRepoWorkspacesOutputSchema,
  MultiRepoMetaSchema,
  MultiRepoSettingsSchema,
  PreArchiveCheckSchema,
  RepoBindingSchema,
  RepoChangesSchema,
  RepositorySetSchema,
  SafeAliasSchema,
  SafeBranchNameSchema,
  SafeSlugSchema,
  WorkspaceSummarySchema,
  pluginSettings,
} from "../shared/schema";
import {
  attachRepoRpc,
  createWorkspaceRpc,
  detachRepoRpc,
  getFileDiffRpc,
  getRepoChangesRpc,
  getWorkspaceSummaryRpc,
  listBranchesRpc,
  listMultiRepoWorkspacesRpc,
  multiRepoContracts,
  preArchiveCheckRpc,
  watchSummarySubscription,
} from "../shared/rpc";
import {
  expandHomeDir,
  mapWithConcurrency,
  resolveSafeWorkspaceDir,
  resolveSafeWorktreeDir,
} from "../server/git-exec";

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
