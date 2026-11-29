import assert from "node:assert/strict";
import test from "node:test";
import type { DiffHunk, RepoChangesItem } from "../shared/schema";
import {
  MULTI_REPO_WORKSPACES_QUERY_KEY,
  countRenderedDiffLines,
  countRepoChangedFiles,
  filterVisibleRepos,
  flattenSplitHunks,
  flattenUnifiedHunks,
  formatFileStatusBadge,
  hasRepoTopologyChanged,
  isSelectionPresentInRepos,
  pickInitialSelection,
  resolveUnstagedItemScope,
  summarizeWorkspaceChanges,
} from "../client/changes/diff-model";
import { canConfirmArchive } from "../client/wizard/archive-model";

const SAMPLE_HUNKS: DiffHunk[] = [
  {
    header: "@@ -10,3 +10,4 @@ function greet() {",
    oldStart: 10,
    oldCount: 3,
    newStart: 10,
    newCount: 4,
    lines: [
      { kind: "context", oldLineNumber: 10, newLineNumber: 10, content: "const a = 1;" },
      { kind: "remove", oldLineNumber: 11, newLineNumber: null, content: "const b = 2;" },
      { kind: "add", oldLineNumber: null, newLineNumber: 11, content: "const b = 20;" },
      { kind: "add", oldLineNumber: null, newLineNumber: 12, content: "const c = 30;" },
      { kind: "context", oldLineNumber: 12, newLineNumber: 13, content: "return a;" },
    ],
    split: [
      {
        old: { lineNumber: 10, kind: "context", content: "const a = 1;" },
        new: { lineNumber: 10, kind: "context", content: "const a = 1;" },
      },
      {
        old: { lineNumber: 11, kind: "remove", content: "const b = 2;" },
        new: { lineNumber: 11, kind: "add", content: "const b = 20;" },
      },
      {
        old: null,
        new: { lineNumber: 12, kind: "add", content: "const c = 30;" },
      },
      {
        old: { lineNumber: 12, kind: "context", content: "return a;" },
        new: { lineNumber: 13, kind: "context", content: "return a;" },
      },
    ],
  },
  {
    header: "@@ -30,1 +31,0 @@ function bye() {",
    oldStart: 30,
    oldCount: 1,
    newStart: 31,
    newCount: 0,
    lines: [{ kind: "remove", oldLineNumber: 30, newLineNumber: null, content: "bye();" }],
    split: [{ old: { lineNumber: 30, kind: "remove", content: "bye();" }, new: null }],
  },
];

function makeRepo(overrides: Partial<RepoChangesItem> & { repoId: string }): RepoChangesItem {
  return {
    alias: overrides.repoId,
    branch: "feat/multi",
    baseBranch: "main",
    staged: [],
    unstaged: [],
    commits: [],
    fingerprint: `fp-${overrides.repoId}`,
    error: null,
    ...overrides,
  };
}

test("diff-model: flattenUnifiedHunks 与 flattenSplitHunks 拍平与空输入处理", () => {
  assert.deepEqual(flattenUnifiedHunks([]), []);
  assert.deepEqual(flattenSplitHunks([]), []);

  const unified = flattenUnifiedHunks(SAMPLE_HUNKS);
  assert.equal(unified.length, 8); // 2 hunk headers + 5 lines + 1 line
  assert.equal(unified[0]?.kind, "hunk");
  assert.equal(unified[1]?.kind, "line");
  assert.equal(unified[6]?.kind, "hunk");
  assert.equal(unified[7]?.kind, "line");
  assert.equal(new Set(unified.map((r) => r.key)).size, unified.length);

  const split = flattenSplitHunks(SAMPLE_HUNKS);
  assert.equal(split.length, 7); // 2 hunk headers + 4 pairs + 1 pair
  assert.equal(split[0]?.kind, "hunk");
  assert.equal(split[3]?.kind, "pair");
  if (split[3]?.kind === "pair") {
    assert.equal(split[3].pair.old, null);
    assert.equal(split[3].pair.new?.lineNumber, 12);
  }
  assert.equal(new Set(split.map((r) => r.key)).size, split.length);
  assert.equal(countRenderedDiffLines(SAMPLE_HUNKS), 6);
});

test("diff-model: summarizeWorkspaceChanges 精确聚合三态计数、行统计与同文件去重", () => {
  const repos: RepoChangesItem[] = [
    makeRepo({
      repoId: "repo-api",
      staged: [
        {
          path: "src/server.ts",
          oldPath: null,
          status: "modified",
          additions: 10,
          deletions: 3,
          isBinary: false,
        },
      ],
      unstaged: [
        // 同路径同时在 staged + unstaged 中，totalFiles 在单仓内去重计 1
        {
          path: "src/server.ts",
          oldPath: null,
          status: "modified",
          additions: 4,
          deletions: 1,
          isBinary: false,
        },
        {
          path: "src/new-helper.ts",
          oldPath: null,
          status: "untracked",
          additions: 25,
          deletions: 0,
          isBinary: false,
        },
      ],
      commits: [
        {
          hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          shortHash: "aaaaaaa",
          subject: "init api",
          author: "dev",
          date: "2026-11-29T00:00:00Z",
        },
      ],
    }),
    makeRepo({
      repoId: "repo-web",
      staged: [],
      unstaged: [
        {
          path: "src/App.tsx",
          oldPath: null,
          status: "modified",
          additions: null,
          deletions: null,
          isBinary: true,
        },
      ],
    }),
  ];

  const summary = summarizeWorkspaceChanges(repos);
  assert.deepEqual(summary, {
    stagedCount: 1,
    unstagedCount: 2,
    untrackedCount: 1,
    additions: 39,
    deletions: 4,
    totalFiles: 3, // repo-api 2 unique + repo-web 1 unique
    commitsCount: 1,
  });

  assert.equal(countRepoChangedFiles(repos[0]!), 2);
  assert.equal(countRepoChangedFiles(repos[1]!), 1);
});

test("diff-model: pickInitialSelection 优先聚焦子仓，无变更时回退首个有变更子仓", () => {
  const cleanRepo = makeRepo({ repoId: "repo-clean" });
  const untrackedOnlyRepo = makeRepo({
    repoId: "repo-untracked",
    unstaged: [
      {
        path: "README.new.md",
        oldPath: null,
        status: "untracked",
        additions: 5,
        deletions: 0,
        isBinary: false,
      },
    ],
  });
  const stagedAndUnstagedRepo = makeRepo({
    repoId: "repo-both",
    staged: [
      {
        path: "staged.ts",
        oldPath: null,
        status: "added",
        additions: 12,
        deletions: 0,
        isBinary: false,
      },
    ],
    unstaged: [
      {
        path: "unstaged.ts",
        oldPath: null,
        status: "modified",
        additions: 3,
        deletions: 2,
        isBinary: false,
      },
    ],
  });

  const repos = [cleanRepo, untrackedOnlyRepo, stagedAndUnstagedRepo];

  // 1. 聚焦到 repo-both：优先返回 staged 首文件
  assert.deepEqual(pickInitialSelection(repos, "repo-both"), {
    repoId: "repo-both",
    path: "staged.ts",
    scope: "staged",
    commitSha: null,
  });

  // 2. 聚焦到干净子仓 repo-clean：回退到首个含变更子仓 repo-untracked（且 scope 正确识别为 untracked）
  assert.deepEqual(pickInitialSelection(repos, "repo-clean"), {
    repoId: "repo-untracked",
    path: "README.new.md",
    scope: "untracked",
    commitSha: null,
  });

  // 3. focusedRepoId 不存在或为空：同样回退到首个含变更子仓
  assert.deepEqual(pickInitialSelection(repos, "missing-id"), {
    repoId: "repo-untracked",
    path: "README.new.md",
    scope: "untracked",
    commitSha: null,
  });
  assert.deepEqual(pickInitialSelection([cleanRepo], "repo-clean"), null);
});

test("diff-model: 辅助校验 isSelectionPresentInRepos / filterVisibleRepos / formatFileStatusBadge", () => {
  const repos: RepoChangesItem[] = [
    makeRepo({
      repoId: "repo-a",
      unstaged: [
        {
          path: "a.txt",
          oldPath: null,
          status: "untracked",
          additions: 1,
          deletions: 0,
          isBinary: false,
        },
      ],
    }),
    makeRepo({ repoId: "repo-b" }),
  ];

  assert.equal(resolveUnstagedItemScope(repos[0]!.unstaged[0]!), "untracked");
  assert.equal(
    isSelectionPresentInRepos(
      { repoId: "repo-a", path: "a.txt", scope: "untracked", commitSha: null },
      repos,
    ),
    true,
  );
  // 若 scope 不匹配（如误把 untracked 当作 unstaged），返回 false 以便重新定位
  assert.equal(
    isSelectionPresentInRepos(
      { repoId: "repo-a", path: "a.txt", scope: "unstaged", commitSha: null },
      repos,
    ),
    false,
  );
  assert.equal(filterVisibleRepos(repos, "repo-b").length, 1);
  assert.equal(filterVisibleRepos(repos, "non-existent").length, 2);
  assert.deepEqual(formatFileStatusBadge("renamed"), { code: "R", label: "重命名" });
  assert.deepEqual(formatFileStatusBadge("untracked"), { code: "U", label: "未跟踪" });
});

test("S5-cli: MULTI_REPO_WORKSPACES_QUERY_KEY 与 hasRepoTopologyChanged 拓扑变更判定", () => {
  assert.deepEqual(MULTI_REPO_WORKSPACES_QUERY_KEY, ["multiRepo", "workspaces"]);
  assert.equal(hasRepoTopologyChanged(["r1", "r2"], ["r2", "r1"]), false);
  assert.equal(hasRepoTopologyChanged(["r1", "r2"], ["r1", "r2", "r2"]), false);
  assert.equal(hasRepoTopologyChanged([], []), false);
  assert.equal(hasRepoTopologyChanged(["r1", "r2"], ["r1", "r2", "r3"]), true);
  assert.equal(hasRepoTopologyChanged(["r1", "r2"], ["r1"]), true);
  assert.equal(hasRepoTopologyChanged(["r1", "r2"], ["r1", "r3"]), true);
  assert.equal(hasRepoTopologyChanged([], ["r1"]), true);
});

test("S3-cli: canConfirmArchive fail-closed 禁用门禁", () => {
  assert.equal(
    canConfirmArchive({ isLoading: false, isError: false, hasData: true, isArchiving: false }),
    true,
  );
  assert.equal(
    canConfirmArchive({ isLoading: true, isError: false, hasData: true, isArchiving: false }),
    false,
  );
  assert.equal(
    canConfirmArchive({ isLoading: false, isError: true, hasData: true, isArchiving: false }),
    false,
  );
  assert.equal(
    canConfirmArchive({ isLoading: false, isError: false, hasData: false, isArchiving: false }),
    false,
  );
  assert.equal(
    canConfirmArchive({ isLoading: false, isError: false, hasData: true, isArchiving: true }),
    false,
  );
});
