import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native" && context.parentURL?.includes("/client/")) {
      return { url: rnStubUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

import type {
  PreArchiveCheck,
  PreDetachCheckOutput,
  RepoArchiveCheckItem,
  RepoBinding,
  RepoChangesItem,
  RepoSummary,
} from "../shared/schema";
import {
  buildRepoStripItems,
  computeNextRepoId,
  computePrevRepoId,
} from "../client/changes/repo-quick-strip-model";
import {
  evaluateArchiveConfirmGuard,
  isRepoArchiveRisky,
  sortArchiveCheckRepos,
} from "../client/wizard/archive-model";
import { reconcileSelectionForFilterRepo } from "../client/changes/diff-model";
import { buildMultiRepoWorkspaceCreateInput } from "../client/wizard/repo-utils";
import { buildDraftsFromLastMultiRepoSelection } from "../client/wizard/create-workspace-model";
import {
  createInitialDetachModalState,
  evaluateDetachSubmission,
  isDetachCheckRisky,
} from "../client/wizard/detach-repo-model";

function makeRepo(id: string, alias: string, branch = "feat/demo"): RepoBinding {
  return {
    id,
    projectId: `proj-${id}`,
    alias,
    repoRoot: `/tmp/repos/${alias}`,
    worktreePath: `/tmp/ws/${alias}`,
    baseBranch: "main",
    branch,
  };
}

function makeArchiveCheckItem(
  repoId: string,
  alias: string,
  overrides: Partial<RepoArchiveCheckItem> = {},
): RepoArchiveCheckItem {
  return {
    repoId,
    alias,
    worktreePath: `/tmp/ws/${alias}`,
    branch: "feat/demo",
    dirtyCount: 0,
    untrackedCount: 0,
    unpushedCount: 0,
    safeToRemove: true,
    ...overrides,
  };
}

function makeDetachCheck(overrides: Partial<PreDetachCheckOutput> = {}): PreDetachCheckOutput {
  return {
    workspaceId: "ws-1",
    repoId: "repo-1",
    alias: "svc-api",
    repoCount: 2,
    isLastRepo: false,
    safety: makeArchiveCheckItem("repo-1", "svc-api"),
    aheadOfBaseCount: 0,
    aheadOfBaseUnknown: false,
    detachSafeToRemove: true,
    blockingAgents: [],
    blockingTerminals: [],
    rootTerminalsCount: 0,
    terminalCheckStatus: "ok",
    terminalCheckVerified: true,
    canDetachClean: true,
    canDetachWithTerminalWarning: false,
    canForceDetach: true,
    ...overrides,
  };
}

test("Phase 1: buildRepoStripItems / computeNextRepoId / computePrevRepoId 切仓胶囊与循环切换", () => {
  const repos = [makeRepo("r1", "api", "feat/a"), makeRepo("r2", "web", "feat/b"), makeRepo("r3", "sdk")];
  const changesById = new Map<string, RepoChangesItem>([
    [
      "r1",
      {
        repoId: "r1",
        alias: "api",
        branch: "feat/a",
        baseBranch: "main",
        staged: [
          { path: "src/a.ts", oldPath: null, status: "modified", additions: 3, deletions: 1, isBinary: false },
        ],
        unstaged: [
          { path: "src/b.ts", oldPath: null, status: "modified", additions: 2, deletions: 0, isBinary: false },
        ],
        commits: [],
        fingerprint: "fp-r1",
        error: null,
        worktreeHashes: { "src/a.ts": "hash-a1", "src/b.ts": "hash-b1" },
      },
    ],
    [
      "r2",
      {
        repoId: "r2",
        alias: "web",
        branch: "feat/b",
        baseBranch: "main",
        staged: [],
        unstaged: [
          { path: "src/index.tsx", oldPath: null, status: "added", additions: 5, deletions: 0, isBinary: false },
        ],
        commits: [],
        fingerprint: "fp-r2",
        error: null,
        worktreeHashes: { "src/index.tsx": "hash-w1" },
      },
    ],
  ]);
  const summaryById = new Map<string, RepoSummary>([
    [
      "r3",
      {
        repoId: "r3",
        alias: "sdk",
        branch: "feat/sdk",
        baseBranch: "main",
        worktreePath: "/tmp/ws/sdk",
        stagedCount: 1,
        unstagedCount: 3,
        untrackedCount: 0,
        changedFiles: 4,
        additions: 10,
        deletions: 2,
        unpushedCount: 0,
        fingerprint: "fp-r3",
      },
    ],
  ]);

  const items = buildRepoStripItems({
    repos,
    repoChangesById: changesById,
    summaryByRepoId: summaryById,
    reviewedHashes: {
      "r1:src/a.ts": "hash-a1",
      "r1:src/b.ts": "hash-b-old",
    },
    focusedRepoId: "r2",
  });

  assert.equal(items.length, 3);
  assert.deepEqual(items[0], {
    repoId: "r1",
    alias: "api",
    branch: "feat/a",
    changedFiles: 2,
    unreviewedCount: 0,
    staleCount: 1,
    hasUnreviewed: true,
    focused: false,
  });
  assert.equal(items[1]?.focused, true);
  assert.equal(items[1]?.unreviewedCount, 1);
  assert.equal(items[1]?.hasUnreviewed, true);
  assert.equal(items[2]?.branch, "feat/sdk");
  assert.equal(items[2]?.changedFiles, 4);

  assert.equal(computeNextRepoId([], null), null);
  assert.equal(computePrevRepoId([], null), null);
  assert.equal(computeNextRepoId(repos, null), "r1");
  assert.equal(computeNextRepoId(repos, "unknown"), "r1");
  assert.equal(computeNextRepoId(repos, "r1"), "r2");
  assert.equal(computeNextRepoId(repos, "r3"), "r1");
  assert.equal(computePrevRepoId(repos, null), "r3");
  assert.equal(computePrevRepoId(repos, "unknown"), "r3");
  assert.equal(computePrevRepoId(repos, "r1"), "r3");
  assert.equal(computePrevRepoId(repos, "r3"), "r2");
});

test("Phase 1: LastMultiRepoSelection 存储校验与 buildDraftsFromLastMultiRepoSelection 回填", async () => {
  const {
    getLastMultiRepoSelection,
    resetUiStoreForTest,
    setLastMultiRepoSelection,
  } = await import("../client/store/ui-store");
  resetUiStoreForTest();
  assert.equal(getLastMultiRepoSelection(), null);

  // 少于 2 个唯一项目时安全清洗为 null
  setLastMultiRepoSelection({
    projectIds: ["p1", "p1"],
    baseBranches: { p1: "main" },
    savedAt: "2026-12-04T00:00:00.000Z",
  });
  assert.equal(getLastMultiRepoSelection(), null);

  setLastMultiRepoSelection({
    projectIds: ["p2", "p1", "p2"],
    baseBranches: { p2: "develop", p1: "main", empty: "   " },
    savedAt: "2026-12-04T00:00:00.000Z",
  });
  assert.deepEqual(getLastMultiRepoSelection(), {
    projectIds: ["p2", "p1"],
    baseBranches: { p2: "develop", p1: "main" },
    savedAt: "2026-12-04T00:00:00.000Z",
  });

  const built = buildDraftsFromLastMultiRepoSelection({
    selection: getLastMultiRepoSelection(),
    availableProjects: [
      { projectId: "p1", repoRoot: "/repos/service-a", displayName: "service-a" },
      { projectId: "p2", repoRoot: "/repos/service-b", displayName: "service-b" },
    ],
  });
  assert.equal(built.missingCount, 0);
  assert.equal(built.drafts.length, 2);
  assert.equal(built.drafts[0]?.projectId, "p2");
  assert.equal(built.drafts[0]?.baseBranchOverride, "develop");
  assert.equal(built.drafts[1]?.projectId, "p1");
  assert.equal(built.drafts[1]?.baseBranchOverride, "main");

  const partial = buildDraftsFromLastMultiRepoSelection({
    selection: {
      projectIds: ["p1", "missing-id"],
      baseBranches: { p1: "main" },
      savedAt: "2026-12-04T00:00:00.000Z",
    },
    availableProjects: [{ projectId: "p1", repoRoot: "/repos/service-a", displayName: "service-a" }],
  });
  assert.equal(partial.missingCount, 1);
  assert.equal(partial.drafts.length, 1);
  assert.equal(partial.drafts[0]?.projectId, "p1");
  resetUiStoreForTest();
});

test("Phase 1: ArchiveConfirmModal 高风险置顶排序与 Enter / Cancel 焦点防误触守卫", () => {
  const cleanRepo = makeArchiveCheckItem("r-clean", "clean-svc");
  const dirtyRepo = makeArchiveCheckItem("r-dirty", "dirty-svc", { dirtyCount: 2, safeToRemove: false });
  const unpushedRepo = makeArchiveCheckItem("r-unpushed", "unpushed-svc", { unpushedCount: 1 });

  assert.equal(isRepoArchiveRisky(cleanRepo), false);
  assert.equal(isRepoArchiveRisky(dirtyRepo), true);
  assert.equal(isRepoArchiveRisky(unpushedRepo), true);
  assert.equal(isRepoArchiveRisky(makeArchiveCheckItem("r-unk", "unk", { unpushedUnknown: true })), true);

  const sorted = sortArchiveCheckRepos([cleanRepo, dirtyRepo, unpushedRepo]);
  assert.deepEqual(
    sorted.map((r) => r.repoId),
    ["r-dirty", "r-unpushed", "r-clean"],
  );

  const safeCheck: PreArchiveCheck = {
    workspaceId: "ws-1",
    allSafe: true,
    repos: [cleanRepo],
  };
  assert.deepEqual(
    evaluateArchiveConfirmGuard({
      isLoading: false,
      isError: false,
      checkData: safeCheck,
      isArchiving: false,
    }),
    {
      canConfirm: true,
      hasRisk: false,
      allowEnterConfirm: true,
      preferCancelFocus: false,
    },
  );

  const riskyCheck: PreArchiveCheck = {
    workspaceId: "ws-1",
    allSafe: false,
    repos: [cleanRepo, dirtyRepo],
  };
  assert.deepEqual(
    evaluateArchiveConfirmGuard({
      isLoading: false,
      isError: false,
      checkData: riskyCheck,
      isArchiving: false,
    }),
    {
      canConfirm: true,
      hasRisk: true,
      allowEnterConfirm: false,
      preferCancelFocus: true,
    },
  );

  assert.deepEqual(
    evaluateArchiveConfirmGuard({
      isLoading: false,
      isError: true,
      checkData: safeCheck,
      isArchiving: false,
    }),
    {
      canConfirm: false,
      hasRisk: true,
      allowEnterConfirm: false,
      preferCancelFocus: true,
    },
  );
});

test("Phase 1: DetachRepoConfirmModal 风险标记、禁止 Enter 快捷确认与 Cancel 优先焦点", () => {
  const cleanCheck = makeDetachCheck();
  assert.equal(isDetachCheckRisky(cleanCheck), false);

  const aheadCheck = makeDetachCheck({
    aheadOfBaseCount: 2,
    detachSafeToRemove: false,
    canDetachClean: false,
  });
  assert.equal(isDetachCheckRisky(aheadCheck), true);
  assert.equal(
    isDetachCheckRisky(makeDetachCheck({ terminalCheckStatus: "error", terminalCheckVerified: false })),
    true,
  );

  const target = {
    workspaceId: "ws-1",
    repoId: "repo-1",
    alias: "svc-api",
    branch: "feat/demo",
  };
  const cleanDecision = evaluateDetachSubmission({
    ...createInitialDetachModalState(),
    target,
    phase: "ready",
    check: cleanCheck,
  });
  assert.equal(cleanDecision.canSubmit, true);
  assert.equal(cleanDecision.hasRisk, false);
  assert.equal(cleanDecision.allowEnterConfirm, true);
  assert.equal(cleanDecision.preferCancelFocus, false);

  const riskyDecision = evaluateDetachSubmission({
    ...createInitialDetachModalState(),
    target,
    phase: "ready",
    check: aheadCheck,
    confirmAliasInput: "svc-api",
  });
  assert.equal(riskyDecision.canSubmit, true);
  assert.equal(riskyDecision.hasRisk, true);
  assert.equal(riskyDecision.allowEnterConfirm, false);
  assert.equal(riskyDecision.preferCancelFocus, true);
});

test("P1 #4 & P1 #7 回归: buildMultiRepoWorkspaceCreateInput 默认事务路径与切到干净仓清空旧选区", () => {
  const defaultInput = buildMultiRepoWorkspaceCreateInput({
    title: "Demo",
    slug: "demo-ws",
    repos: [
      { projectId: "p1", repoRoot: "/tmp/a", alias: "a", baseBranch: "main", branch: "feat/demo" },
      { projectId: "p2", repoRoot: "/tmp/b", alias: "b", baseBranch: "main", branch: "feat/demo" },
    ],
  });
  assert.equal("partialTolerance" in defaultInput, false);

  const explicitInput = buildMultiRepoWorkspaceCreateInput({
    title: "Demo",
    slug: "demo-ws",
    repos: defaultInput.repos,
    partialTolerance: true,
  });
  assert.equal(explicitInput.partialTolerance, true);

  const repos: RepoChangesItem[] = [
    {
      repoId: "r1",
      alias: "dirty",
      branch: "feat/a",
      baseBranch: "main",
      staged: [{ path: "src/a.ts", oldPath: null, status: "modified", additions: 1, deletions: 0, isBinary: false }],
      unstaged: [],
      commits: [],
      fingerprint: "fp-1",
      error: null,
      worktreeHashes: {},
    },
    {
      repoId: "r2",
      alias: "clean",
      branch: "feat/b",
      baseBranch: "main",
      staged: [],
      unstaged: [],
      commits: [],
      fingerprint: "fp-2",
      error: null,
      worktreeHashes: {},
    },
  ];
  const nextSel = reconcileSelectionForFilterRepo({
    currentSelection: { repoId: "r1", path: "src/a.ts", scope: "staged", commitSha: null },
    filterRepoId: "r2",
    repoChangesList: repos,
    existingRepoIds: new Set(["r1", "r2"]),
  });
  assert.equal(nextSel, null);
});
