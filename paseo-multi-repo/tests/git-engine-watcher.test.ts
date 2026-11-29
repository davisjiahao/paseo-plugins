import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import { runGit } from "../server/git-exec";
import { getFileDiff, getRepoChanges, getWorkspaceSummary } from "../server/git-engine";
import { MultiRepoWatcherRegistry, resolveRealGitDir } from "../server/git-watcher";
import { attachRepo, detachRepo, type ProvisionerPaseoApi } from "../server/provisioner";
import { MultiRepoMetaSchema, type MultiRepoMeta, type WorkspaceSummary } from "../shared/schema";

async function waitFor<T>(
  predicate: () => T | undefined | false,
  timeoutMs = 5000,
  stepMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor 超时 (${timeoutMs}ms)`);
}

test("git-engine 与 git-watcher 真实 Git Worktree 集成测试", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mr-engine-"));
  const realSandbox = await fs.realpath(sandbox);
  t.after(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  // 1. 准备非空仓库 repo-a（含中文文件名、空格文件名、重命名基线文件）与空仓库 repo-empty
  const repoARoot = path.join(realSandbox, "repos/repo-a");
  await fs.mkdir(repoARoot, { recursive: true });
  await runGit(repoARoot, ["init", "-b", "main"]);
  await runGit(repoARoot, ["config", "user.name", "Test User"]);
  await runGit(repoARoot, ["config", "user.email", "test@example.com"]);
  await fs.writeFile(path.join(repoARoot, "old name.txt"), "line1\nline2\n", "utf8");
  await fs.writeFile(path.join(repoARoot, "both.ts"), "export const v = 1;\n", "utf8");
  await fs.writeFile(path.join(repoARoot, "中文 文件.md"), "# 初始\n", "utf8");
  await runGit(repoARoot, ["add", "."]);
  await runGit(repoARoot, ["commit", "-m", "root commit"]);
  const rootCommitSha = (await runGit(repoARoot, ["rev-parse", "HEAD"])).trim();

  const wtA = path.join(realSandbox, "ws/svc-a");
  await runGit(repoARoot, ["worktree", "add", "-b", "feat/engine", wtA, "main"]);

  // 创建绝对空仓库（无任何 commit）并用独立的 git init 模拟挂载到 ws/svc-empty
  const wtEmpty = path.join(realSandbox, "ws/svc-empty");
  await fs.mkdir(wtEmpty, { recursive: true });
  await runGit(wtEmpty, ["init", "-b", "main"]);

  const meta: MultiRepoMeta = MultiRepoMetaSchema.parse({
    version: 1,
    kind: "multi-repo",
    slug: "engine-ws",
    rootDir: path.join(realSandbox, "ws"),
    repos: [
      {
        id: "repo-a",
        projectId: "proj-a",
        alias: "svc-a",
        repoRoot: repoARoot,
        worktreePath: wtA,
        baseBranch: "main",
        branch: "feat/engine",
      },
      {
        id: "repo-empty",
        projectId: "proj-empty",
        alias: "svc-empty",
        repoRoot: wtEmpty,
        worktreePath: wtEmpty,
        baseBranch: "main",
        branch: "main",
      },
    ],
  });

  const mockPaseo: ProvisionerPaseoApi = {
    workspaces: {
      async create() {
        throw new Error("not implemented");
      },
      ref(workspaceId: string) {
        return {
          id: workspaceId,
          directory: meta.rootDir,
          metadata: { multiRepo: meta },
          async setMetadata() {},
        };
      },
    },
  };

  await t.test("1. 中文/空格/重命名 + 同文件同时 Staged 与 Unstaged + >512KB Untracked 守卫 + 空仓兜底", async () => {
    // 先提交一个本地 commit 让 commits 列表非空，避免后续 commit 顺带清空暂存区
    await fs.writeFile(path.join(wtA, "committed.txt"), "c1\n", "utf8");
    await runGit(wtA, ["add", "committed.txt"]);
    await runGit(wtA, ["commit", "-m", "feat: add committed file"]);

    // 重命名 old name.txt -> 中文 重命名.txt（暂存区）
    await runGit(wtA, ["mv", "old name.txt", "中文 重命名.txt"]);
    // 修改 中文 文件.md（工作区 unstaged）
    await fs.writeFile(path.join(wtA, "中文 文件.md"), "# 初始\n新增一行\n", "utf8");
    // both.ts：先改一次 git add，再改一次留工作区（同时存在于 staged 与 unstaged）
    await fs.writeFile(path.join(wtA, "both.ts"), "export const v = 2;\n", "utf8");
    await runGit(wtA, ["add", "both.ts"]);
    await fs.writeFile(path.join(wtA, "both.ts"), "export const v = 3;\n", "utf8");
    // 新增一个 600KB 的 untracked 大文件 + 一个正常 untracked 文件
    await fs.writeFile(path.join(wtA, "large-artifact.txt"), "x".repeat(600 * 1024), "utf8");
    await fs.writeFile(path.join(wtA, "新建 笔记.txt"), "第一行\n第二行\n", "utf8");

    const changes = await getRepoChanges(mockPaseo, "ws-1");
    assert.equal(changes.repos.length, 2);

    const aChanges = changes.repos[0]!;
    assert.equal(aChanges.error, null);
    assert.equal(aChanges.commits.length, 1);
    assert.equal(aChanges.commits[0]?.subject, "feat: add committed file");

    // 验证 staged 包含 renamed 与 both.ts
    const renamedItem = aChanges.staged.find((f) => f.path === "中文 重命名.txt");
    assert.ok(renamedItem);
    assert.equal(renamedItem.status, "renamed");
    assert.equal(renamedItem.oldPath, "old name.txt");

    const bothStaged = aChanges.staged.find((f) => f.path === "both.ts");
    const bothUnstaged = aChanges.unstaged.find((f) => f.path === "both.ts");
    assert.ok(bothStaged);
    assert.ok(bothUnstaged);
    assert.equal(bothStaged.additions, 1);
    assert.equal(bothUnstaged.additions, 1);

    // 验证中文空格路径无引号转义问题
    const cnModified = aChanges.unstaged.find((f) => f.path === "中文 文件.md");
    assert.ok(cnModified);
    assert.equal(cnModified.additions, 1);

    // 验证 >512KB untracked 守卫与正常 untracked 行数统计
    const largeUntracked = aChanges.unstaged.find((f) => f.path === "large-artifact.txt");
    assert.ok(largeUntracked);
    assert.equal(largeUntracked.status, "untracked");
    assert.equal(largeUntracked.isBinary, true);
    assert.equal(largeUntracked.additions, null);

    const smallUntracked = aChanges.unstaged.find((f) => f.path === "新建 笔记.txt");
    assert.ok(smallUntracked);
    assert.equal(smallUntracked.isBinary, false);
    assert.equal(smallUntracked.additions, 2);

    // 空仓库安全降级不报错
    const emptyChanges = changes.repos[1]!;
    assert.equal(emptyChanges.error, null);
    assert.equal(emptyChanges.branch, "main");
    assert.deepEqual(emptyChanges.commits, []);

    const summary = await getWorkspaceSummary(mockPaseo, "ws-1");
    assert.equal(summary.repos.length, 2);
    assert.ok(summary.totalChangedFiles >= 5);
  });

  await t.test("2. getFileDiff 支持 4 种 scope 且拦截路径穿越", async () => {
    const stagedDiff = await getFileDiff(mockPaseo, {
      workspaceId: "ws-1",
      repoId: "repo-a",
      path: "both.ts",
      scope: "staged",
    });
    assert.equal(stagedDiff.error, null);
    assert.equal(stagedDiff.hunks[0]?.lines.find((l) => l.kind === "add")?.content, "export const v = 2;");

    const unstagedDiff = await getFileDiff(mockPaseo, {
      workspaceId: "ws-1",
      repoId: "repo-a",
      path: "both.ts",
      scope: "unstaged",
    });
    assert.equal(unstagedDiff.error, null);
    assert.equal(unstagedDiff.hunks[0]?.lines.find((l) => l.kind === "add")?.content, "export const v = 3;");

    const untrackedDiff = await getFileDiff(mockPaseo, {
      workspaceId: "ws-1",
      repoId: "repo-a",
      path: "新建 笔记.txt",
      scope: "untracked",
    });
    assert.equal(untrackedDiff.error, null);
    assert.equal(untrackedDiff.hunks[0]?.lines.length, 2);

    const largeDiff = await getFileDiff(mockPaseo, {
      workspaceId: "ws-1",
      repoId: "repo-a",
      path: "large-artifact.txt",
      scope: "untracked",
    });
    assert.equal(largeDiff.truncated, true);
    assert.match(largeDiff.error ?? "", /512KB/);

    const commitDiff = await getFileDiff(mockPaseo, {
      workspaceId: "ws-1",
      repoId: "repo-a",
      path: "both.ts",
      scope: "commit",
      commitSha: rootCommitSha,
    });
    assert.equal(commitDiff.error, null);
    assert.equal(commitDiff.commitSha, rootCommitSha);
    assert.equal(commitDiff.hunks[0]?.lines[0]?.content, "export const v = 1;");

    await assert.rejects(
      () =>
        getFileDiff(mockPaseo, {
          workspaceId: "ws-1",
          repoId: "repo-a",
          path: "../svc-empty/secret.txt",
          scope: "unstaged",
        }),
      /路径越界/,
    );
  });

  await t.test("3. resolveRealGitDir 与 MultiRepoWatcherRegistry 监听真实变更并安全释放句柄", async () => {
    const resolvedGitDir = await resolveRealGitDir(wtA);
    const gitDirStat = await fs.stat(resolvedGitDir);
    assert.equal(gitDirStat.isDirectory(), true);
    assert.ok(resolvedGitDir.includes(`${path.sep}worktrees${path.sep}`));

    const registry = new MultiRepoWatcherRegistry();
    const controller = new AbortController();
    const pushed: WorkspaceSummary[] = [];

    const ctx: PluginSubscriptionContext<WorkspaceSummary> = {
      paseo: mockPaseo as unknown as PluginSubscriptionContext<WorkspaceSummary>["paseo"],
      signal: controller.signal,
      async push(event) {
        pushed.push(event);
      },
    };

    try {
      registry.watchWorkspace(mockPaseo, "ws-1", ctx, 80);
      assert.equal(registry.activeCount, 1);

      // 1. 等待首次基线快照推送
      await waitFor(() => pushed.length >= 1);
      const baselineCount = pushed.length;

      // 等 watcher 挂载稳定后修改 worktree 文件并触发 git add
      await new Promise((r) => setTimeout(r, 150));
      await fs.writeFile(path.join(wtA, "watch-probe.txt"), "probe-1\n", "utf8");
      await waitFor(() => pushed.length > baselineCount);
      const afterWrite = pushed[pushed.length - 1]!;
      const afterWriteUntracked = afterWrite.repos[0]!.untrackedCount;

      await runGit(wtA, ["add", "watch-probe.txt"]);
      await waitFor(() => {
        const latest = pushed[pushed.length - 1]!;
        return latest.repos[0]!.untrackedCount < afterWriteUntracked ? latest : undefined;
      });

      // 2. 取消订阅后不应再收到推送，且 activeCount 归零
      const countAtStop = pushed.length;
      controller.abort();
      assert.equal(registry.activeCount, 0);

      await fs.writeFile(path.join(wtA, "after-stop.txt"), "ignored\n", "utf8");
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(pushed.length, countAtStop);
    } finally {
      // 无论断言成功或超时失败，均保证彻底释放 watcher 与防抖 timer 句柄，防止进程挂起
      controller.abort();
      registry.disposeAll();
    }
  });

  await t.test("4. S4: 同行数等长编辑 (foo -> bar) 立即变更 fingerprint 且触发 watcher 推送", async () => {
    const sameLenFile = path.join(wtA, "same-len.txt");
    await fs.writeFile(sameLenFile, "foo\n", "utf8");
    await runGit(wtA, ["add", "same-len.txt"]);
    await runGit(wtA, ["commit", "-m", "add same-len baseline"]);

    await fs.writeFile(sameLenFile, "bar\n", "utf8");
    const c1 = await getRepoChanges(mockPaseo, "ws-1", "repo-a");
    const fp1 = c1.repos[0]!.fingerprint;

    // 保持行数与长度完全一致，修改为 baz
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(sameLenFile, "baz\n", "utf8");
    const c2 = await getRepoChanges(mockPaseo, "ws-1", "repo-a");
    const fp2 = c2.repos[0]!.fingerprint;
    assert.notEqual(fp1, fp2, "工作区同行数等长编辑后 fingerprint 必须变化");

    // 暂存区同行数等长编辑也必须变化 fingerprint
    await runGit(wtA, ["add", "same-len.txt"]);
    const c3 = await getRepoChanges(mockPaseo, "ws-1", "repo-a");
    const fp3 = c3.repos[0]!.fingerprint;
    await fs.writeFile(sameLenFile, "qux\n", "utf8");
    await runGit(wtA, ["add", "same-len.txt"]);
    const c4 = await getRepoChanges(mockPaseo, "ws-1", "repo-a");
    assert.notEqual(fp3, c4.repos[0]!.fingerprint, "暂存区同行数等长编辑后 fingerprint 必须变化");

    // 校验运行中的 watcher 也能因同行数等长编辑推送新摘要
    const registry = new MultiRepoWatcherRegistry();
    const controller = new AbortController();
    const pushed: WorkspaceSummary[] = [];
    try {
      registry.watchWorkspace(
        mockPaseo,
        "ws-1",
        {
          paseo: mockPaseo as unknown as PluginSubscriptionContext<WorkspaceSummary>["paseo"],
          signal: controller.signal,
          async push(event) {
            pushed.push(event);
          },
        },
        60,
      );
      await waitFor(() => pushed.length >= 1);
      const beforeEdit = pushed.length;
      await new Promise((r) => setTimeout(r, 150));
      await fs.writeFile(sameLenFile, "zzz\n", "utf8");
      await waitFor(() => pushed.length > beforeEdit);
    } finally {
      controller.abort();
      registry.disposeAll();
    }
  });

  await t.test("5. S7: 单行 >512KB 已跟踪文件、删除大文件与历史 commit 大 blob 均安全返回 truncated=true", async () => {
    const bigTracked = path.join(wtA, "single-line-big.txt");
    await fs.writeFile(bigTracked, "A".repeat(600 * 1024), "utf8");
    await runGit(wtA, ["add", "single-line-big.txt"]);

    const stagedLarge = await getFileDiff(mockPaseo, {
      workspaceId: "ws-1",
      repoId: "repo-a",
      path: "single-line-big.txt",
      scope: "staged",
    });
    assert.equal(stagedLarge.error, null);
    assert.equal(stagedLarge.truncated, true);
    assert.equal(stagedLarge.isBinary, false);

    await runGit(wtA, ["commit", "-m", "commit 600KB single-line file"]);
    const bigCommitSha = (await runGit(wtA, ["rev-parse", "HEAD"])).trim();

    const commitLarge = await getFileDiff(mockPaseo, {
      workspaceId: "ws-1",
      repoId: "repo-a",
      path: "single-line-big.txt",
      scope: "commit",
      commitSha: bigCommitSha,
    });
    assert.equal(commitLarge.error, null);
    assert.equal(commitLarge.truncated, true);
    assert.equal(commitLarge.isBinary, false);

    // 工作区编辑为另一段 >512KB 单行文本（unstaged），以及删除大文件（unstaged）
    await fs.writeFile(bigTracked, "B".repeat(600 * 1024), "utf8");
    const unstagedLarge = await getFileDiff(mockPaseo, {
      workspaceId: "ws-1",
      repoId: "repo-a",
      path: "single-line-big.txt",
      scope: "unstaged",
    });
    assert.equal(unstagedLarge.error, null);
    assert.equal(unstagedLarge.truncated, true);

    await fs.unlink(bigTracked);
    const deletedLarge = await getFileDiff(mockPaseo, {
      workspaceId: "ws-1",
      repoId: "repo-a",
      path: "single-line-big.txt",
      scope: "unstaged",
    });
    assert.equal(deletedLarge.error, null);
    assert.equal(deletedLarge.truncated, true);
  });

  await t.test("6. S5: 运行中 attachRepo/detachRepo 动态增删 watcher + 异步 resolveGitDir 取消零泄漏", async () => {
    const repoBRoot = path.join(realSandbox, "repos/repo-b");
    await fs.mkdir(repoBRoot, { recursive: true });
    await runGit(repoBRoot, ["init", "-b", "main"]);
    await runGit(repoBRoot, ["config", "user.name", "Test User"]);
    await runGit(repoBRoot, ["config", "user.email", "test@example.com"]);
    await fs.writeFile(path.join(repoBRoot, "README.md"), "# b\n", "utf8");
    await runGit(repoBRoot, ["add", "."]);
    await runGit(repoBRoot, ["commit", "-m", "init b"]);

    const dynRoot = path.join(realSandbox, "dyn-ws");
    await fs.mkdir(dynRoot, { recursive: true });
    const dynWtA = path.join(dynRoot, "svc-a");
    await runGit(repoARoot, ["worktree", "add", "-b", "feat/dyn-a", dynWtA, "main"]);

    let dynamicMeta: MultiRepoMeta = MultiRepoMetaSchema.parse({
      version: 1,
      kind: "multi-repo",
      slug: "dyn-ws",
      rootDir: dynRoot,
      repos: [
        {
          id: "dyn-a",
          projectId: "proj-a",
          alias: "svc-a",
          repoRoot: repoARoot,
          worktreePath: dynWtA,
          baseBranch: "main",
          branch: "feat/dyn-a",
        },
      ],
    });

    const dynPaseo: ProvisionerPaseoApi = {
      workspaces: {
        async create() {
          throw new Error("not implemented");
        },
        ref(workspaceId: string) {
          return {
            id: workspaceId,
            directory: dynRoot,
            metadata: { multiRepo: dynamicMeta },
            async refresh() {
              return { metadata: { multiRepo: dynamicMeta } };
            },
            async setMetadata(patch: Record<string, unknown>) {
              if (patch.multiRepo) {
                dynamicMeta = patch.multiRepo as MultiRepoMeta;
              }
            },
          };
        },
      },
    };

    const registry = new MultiRepoWatcherRegistry();
    const controller = new AbortController();
    const pushed: WorkspaceSummary[] = [];

    try {
      registry.watchWorkspace(
        dynPaseo,
        "ws-dyn",
        {
          paseo: dynPaseo as unknown as PluginSubscriptionContext<WorkspaceSummary>["paseo"],
          signal: controller.signal,
          async push(event) {
            pushed.push(event);
          },
        },
        60,
      );

      await waitFor(() => pushed.length >= 1);
      assert.equal(pushed[pushed.length - 1]!.repos.length, 1);

      // 动态 attach svc-b：应立刻收到包含 2 个 repo 的摘要推送，且编辑 svc-b 能触发新推送
      const attached = await attachRepo(dynPaseo, {
        workspaceId: "ws-dyn",
        repo: {
          projectId: "proj-b",
          repoRoot: repoBRoot,
          alias: "svc-b",
          baseBranch: "main",
          branch: "feat/dyn-b",
        },
      });
      await waitFor(() => pushed[pushed.length - 1]!.repos.length === 2);
      const countAfterAttach = pushed.length;

      await new Promise((r) => setTimeout(r, 150));
      await fs.writeFile(path.join(attached.added.worktreePath, "dyn-edit.txt"), "hi\n", "utf8");
      await waitFor(() => pushed.length > countAfterAttach);

      // 动态 detach svc-a：应收到 1 个 repo 的摘要，且旧目录编辑不再触发推送
      await detachRepo(dynPaseo, { workspaceId: "ws-dyn", repoId: "dyn-a", force: true });
      await waitFor(() => pushed[pushed.length - 1]!.repos.length === 1);
      assert.equal(pushed[pushed.length - 1]!.repos[0]!.alias, "svc-b");
    } finally {
      controller.abort();
      registry.disposeAll();
    }

    // 6b. 在异步 resolveGitDir 期间 abort()，迟到回调不得创建残留 FSWatcher
    const raceRegistry = new MultiRepoWatcherRegistry();
    const raceController = new AbortController();
    let releaseGitDir!: (p: string) => void;
    const gitDirGate = new Promise<string>((resolve) => {
      releaseGitDir = resolve;
    });
    const realGitDirForB = await resolveRealGitDir(path.join(dynRoot, "svc-b"));

    raceRegistry.watchWorkspace(
      dynPaseo,
      "ws-dyn",
      {
        paseo: dynPaseo as unknown as PluginSubscriptionContext<WorkspaceSummary>["paseo"],
        signal: raceController.signal,
        async push() {},
      },
      {
        debounceMs: 60,
        resolveGitDir: async () => gitDirGate,
      },
    );

    // 等 syncRepoWatchers 进入 resolveGitDir 挂起态后再 abort
    await new Promise((r) => setTimeout(r, 50));
    raceController.abort();
    releaseGitDir(realGitDirForB);
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(raceRegistry.activeCount, 0);
    assert.equal(raceRegistry.activeWatcherCount, 0);
    raceRegistry.disposeAll();
  });

  await t.test("7. S4/S5: recursive fs.watch 触发 EMFILE 时优雅降级为非递归/轮询监听且取消零泄漏", async () => {
    // 7a. recursive=true 报 EMFILE，降级为非递归 fs.watch(worktreePath) + gitDir 监听仍可收到变更推送
    const emfileRecursiveRegistry = new MultiRepoWatcherRegistry();
    const ctrlA = new AbortController();
    const pushedA: WorkspaceSummary[] = [];
    let nonRecursiveCalls = 0;

    const recursiveEmfileWatch = ((
      target: Parameters<typeof fsSync.watch>[0],
      optionsOrListener?: unknown,
      maybeListener?: unknown,
    ) => {
      if (
        typeof optionsOrListener === "object" &&
        optionsOrListener !== null &&
        "recursive" in optionsOrListener &&
        (optionsOrListener as { recursive?: boolean }).recursive
      ) {
        const err = new Error("EMFILE: too many open files") as NodeJS.ErrnoException;
        err.code = "EMFILE";
        throw err;
      }
      nonRecursiveCalls++;
      return typeof optionsOrListener === "function"
        ? fsSync.watch(target, optionsOrListener as fsSync.WatchListener<string>)
        : fsSync.watch(
            target,
            (optionsOrListener as fsSync.WatchOptionsWithStringEncoding) ?? {},
            maybeListener as fsSync.WatchListener<string>,
          );
    }) as typeof fsSync.watch;

    try {
      emfileRecursiveRegistry.watchWorkspace(
        mockPaseo,
        "ws-1",
        {
          paseo: mockPaseo as unknown as PluginSubscriptionContext<WorkspaceSummary>["paseo"],
          signal: ctrlA.signal,
          async push(event) {
            pushedA.push(event);
          },
        },
        { debounceMs: 50, watchFs: recursiveEmfileWatch },
      );

      await waitFor(() => pushedA.length >= 1);
      assert.ok(nonRecursiveCalls >= 2, "recursive EMFILE 后应降级创建非递归 fs.watch");
      const baseCount = pushedA.length;
      await new Promise((r) => setTimeout(r, 120));
      await fs.writeFile(path.join(wtA, "emfile-nonrec.txt"), "hello\n", "utf8");
      await waitFor(() => pushedA.length > baseCount);
    } finally {
      ctrlA.abort();
      emfileRecursiveRegistry.disposeAll();
    }
    assert.equal(emfileRecursiveRegistry.activeCount, 0);
    assert.equal(emfileRecursiveRegistry.activeWatcherCount, 0);

    // 7b. 连非递归 fs.watch 也全部抛 EMFILE 时，降级为低频 stat 轮询，不崩溃且取消后零残留
    const allEmfileRegistry = new MultiRepoWatcherRegistry();
    const ctrlB = new AbortController();
    const pushedB: WorkspaceSummary[] = [];
    const alwaysEmfileWatch = (() => {
      const err = new Error("EMFILE: too many open files") as NodeJS.ErrnoException;
      err.code = "EMFILE";
      throw err;
    }) as unknown as typeof fsSync.watch;

    try {
      allEmfileRegistry.watchWorkspace(
        mockPaseo,
        "ws-1",
        {
          paseo: mockPaseo as unknown as PluginSubscriptionContext<WorkspaceSummary>["paseo"],
          signal: ctrlB.signal,
          async push(event) {
            pushedB.push(event);
          },
        },
        { debounceMs: 60, watchFs: alwaysEmfileWatch },
      );

      await waitFor(() => pushedB.length >= 1);
      const baseB = pushedB.length;
      await new Promise((r) => setTimeout(r, 180));
      await fs.writeFile(path.join(wtA, "emfile-poll.txt"), "poll-1\n", "utf8");
      await waitFor(() => pushedB.length > baseB);
    } finally {
      ctrlB.abort();
      allEmfileRegistry.disposeAll();
    }
    assert.equal(allEmfileRegistry.activeCount, 0);
    assert.equal(allEmfileRegistry.activeWatcherCount, 0);
  });
});
