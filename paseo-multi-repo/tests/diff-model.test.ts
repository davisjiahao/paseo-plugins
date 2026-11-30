import assert from "node:assert/strict";
import test from "node:test";
import type { DiffHunk, RepoChangesItem } from "../shared/schema";
import {
  // MR-01：引入窄栏分页上限常量与分页纯函数用于回归断言
  INLINE_DIFF_PAGE_SIZE,
  MULTI_REPO_WORKSPACES_QUERY_KEY,
  countRenderedDiffLines,
  countRepoChangedFiles,
  filterVisibleRepos,
  flattenSplitHunks,
  flattenUnifiedHunks,
  formatFileStatusBadge,
  hasRepoTopologyChanged,
  isSelectionPresentInRepos,
  paginateDiffRows,
  pickInitialSelection,
  resolveMonospaceFontFamily,
  resolveUnstagedItemScope,
  shouldUseHorizontalDiffScroll,
  canOpenWorkspaceChangesPanel,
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

test("mobile: resolveMonospaceFontFamily / shouldUseHorizontalDiffScroll / canOpenWorkspaceChangesPanel", () => {
  // iOS 原生无 monospace 字体族，需回退 Menlo；Android/Web 保持 monospace
  assert.equal(resolveMonospaceFontFamily("ios"), "Menlo");
  assert.equal(resolveMonospaceFontFamily("android"), "monospace");
  assert.equal(resolveMonospaceFontFamily("web"), "monospace");

  // 窄屏 compact + split 即使开启 wrapLines 仍需横向滚动（520px > 390px），unified 折行不启用横滚
  assert.equal(
    shouldUseHorizontalDiffScroll({ wrapLines: true, viewMode: "unified", compact: true }),
    false,
  );
  assert.equal(
    shouldUseHorizontalDiffScroll({ wrapLines: true, viewMode: "split", compact: true }),
    true,
  );
  assert.equal(
    shouldUseHorizontalDiffScroll({ wrapLines: true, viewMode: "split", compact: false }),
    false,
  );
  assert.equal(
    shouldUseHorizontalDiffScroll({ wrapLines: false, viewMode: "unified", compact: false }),
    true,
  );

  // compact 下 Paseo 平台不支持 workspace panel（compactSheet: null），面板入口应隐藏
  assert.equal(canOpenWorkspaceChangesPanel(true), false);
  assert.equal(canOpenWorkspaceChangesPanel(false), true);
});

// MR-01：窄栏内联 Diff 有界分页纯函数全边界回归测试（覆盖空态、整页、多页、20,000 行大数组、越界/非法页码与行数缩减钳制）
test("mobile MR-01: paginateDiffRows 有界分页边界语义与 20,000 行大 Diff 约束", () => {
  // 校验默认每页挂载上限常量为 200
  assert.equal(INLINE_DIFF_PAGE_SIZE, 200);

  // 1. 空列表零态语义：页码固定 1/1，行区间 0-0，无上下页
  assert.deepEqual(paginateDiffRows([], 1), {
    items: [],
    page: 1,
    totalPages: 1,
    totalItems: 0,
    startRow: 0,
    endRow: 0,
    hasPrev: false,
    hasNext: false,
  });
  // 空列表传入非法页码仍保持一致零态
  assert.equal(paginateDiffRows([], -5).page, 1);
  assert.equal(paginateDiffRows([], Number.NaN).totalPages, 1);

  // 2. 不足一页（50 行）：单页全量返回，无上下页
  const smallRows = Array.from({ length: 50 }, (_, index) => `row-${index + 1}`);
  const smallSlice = paginateDiffRows(smallRows, 1);
  assert.equal(smallSlice.items.length, 50);
  assert.equal(smallSlice.page, 1);
  assert.equal(smallSlice.totalPages, 1);
  assert.equal(smallSlice.totalItems, 50);
  assert.equal(smallSlice.startRow, 1);
  assert.equal(smallSlice.endRow, 50);
  assert.equal(smallSlice.hasPrev, false);
  assert.equal(smallSlice.hasNext, false);

  // 3. 刚好整页（200 行 -> 1 页，400 行 -> 2 页）
  const exactOnePage = Array.from({ length: 200 }, (_, index) => index + 1);
  const exactOneSlice = paginateDiffRows(exactOnePage, 1);
  assert.equal(exactOneSlice.items.length, 200);
  assert.equal(exactOneSlice.totalPages, 1);
  assert.equal(exactOneSlice.startRow, 1);
  assert.equal(exactOneSlice.endRow, 200);
  assert.equal(exactOneSlice.hasNext, false);

  const exactTwoPages = Array.from({ length: 400 }, (_, index) => index + 1);
  const exactSecondSlice = paginateDiffRows(exactTwoPages, 2);
  assert.equal(exactSecondSlice.items.length, 200);
  assert.equal(exactSecondSlice.totalPages, 2);
  assert.equal(exactSecondSlice.startRow, 201);
  assert.equal(exactSecondSlice.endRow, 400);
  assert.equal(exactSecondSlice.hasPrev, true);
  assert.equal(exactSecondSlice.hasNext, false);

  // 4. 多页首/中/末页（450 行 -> 3 页：1-200、201-400、401-450）
  const multiRows = Array.from({ length: 450 }, (_, index) => `line-${index + 1}`);
  const firstPage = paginateDiffRows(multiRows, 1);
  assert.equal(firstPage.items.length, 200);
  assert.equal(firstPage.items[0], "line-1");
  assert.equal(firstPage.items[199], "line-200");
  assert.equal(firstPage.startRow, 1);
  assert.equal(firstPage.endRow, 200);
  assert.equal(firstPage.hasPrev, false);
  assert.equal(firstPage.hasNext, true);

  const midPage = paginateDiffRows(multiRows, 2);
  assert.equal(midPage.items.length, 200);
  assert.equal(midPage.items[0], "line-201");
  assert.equal(midPage.items[199], "line-400");
  assert.equal(midPage.startRow, 201);
  assert.equal(midPage.endRow, 400);
  assert.equal(midPage.hasPrev, true);
  assert.equal(midPage.hasNext, true);

  const lastPage = paginateDiffRows(multiRows, 3);
  assert.equal(lastPage.items.length, 50);
  assert.equal(lastPage.items[0], "line-401");
  assert.equal(lastPage.items[49], "line-450");
  assert.equal(lastPage.startRow, 401);
  assert.equal(lastPage.endRow, 450);
  assert.equal(lastPage.hasPrev, true);
  assert.equal(lastPage.hasNext, false);

  // 5. 20,000 行大数组边界：单页严格 <= 200 且末页精确包含第 20,000 行
  const largeRows = Array.from({ length: 20_000 }, (_, index) => `big-${index + 1}`);
  const largeFirst = paginateDiffRows(largeRows, 1);
  assert.equal(largeFirst.totalPages, 100);
  assert.equal(largeFirst.items.length, 200);
  assert.ok(largeFirst.items.length <= INLINE_DIFF_PAGE_SIZE);
  assert.equal(largeFirst.startRow, 1);
  assert.equal(largeFirst.endRow, 200);

  const largeLast = paginateDiffRows(largeRows, 100);
  assert.equal(largeLast.items.length, 200);
  assert.ok(largeLast.items.length <= INLINE_DIFF_PAGE_SIZE);
  assert.equal(largeLast.startRow, 19_801);
  assert.equal(largeLast.endRow, 20_000);
  assert.equal(largeLast.items[0], "big-19801");
  assert.equal(largeLast.items[199], "big-20000");
  assert.equal(largeLast.hasPrev, true);
  assert.equal(largeLast.hasNext, false);

  // 6. 非法/越界页码与非法页大小防御钳制（0、-1、NaN、999、浮点、pageSize<=0）
  assert.equal(paginateDiffRows(multiRows, 0).page, 1);
  assert.equal(paginateDiffRows(multiRows, -1).page, 1);
  assert.equal(paginateDiffRows(multiRows, Number.NaN).page, 1);
  assert.equal(paginateDiffRows(multiRows, 999).page, 3);
  assert.equal(paginateDiffRows(multiRows, 2.9).page, 2);
  // pageSize 为 0 或负数时兜底为 1，非有限值回退默认 200
  assert.equal(paginateDiffRows(["a", "b", "c"], 2, 0).items.length, 1);
  assert.equal(paginateDiffRows(["a", "b", "c"], 2, -10).page, 2);
  assert.equal(paginateDiffRows(multiRows, 1, Number.NaN).items.length, INLINE_DIFF_PAGE_SIZE);

  // 7. 行数缩减后钳制：原处于 20,000 行第 50 页，缩减至 350 行后自动钳制到新末页（第 2 页）
  const shrunkRows = largeRows.slice(0, 350);
  const shrunkSlice = paginateDiffRows(shrunkRows, 50);
  assert.equal(shrunkSlice.totalPages, 2);
  assert.equal(shrunkSlice.page, 2);
  assert.equal(shrunkSlice.startRow, 201);
  assert.equal(shrunkSlice.endRow, 350);
  assert.equal(shrunkSlice.items.length, 150);
  assert.equal(shrunkSlice.hasPrev, true);
  assert.equal(shrunkSlice.hasNext, false);
});
