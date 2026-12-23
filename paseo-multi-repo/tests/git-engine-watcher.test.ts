import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import { runGit } from "../server/git-exec";
import { collectRepoSnapshot, getFileDiff, getRepoChanges, getWorkspaceSummary } from "../server/git-engine"; // 改动原因：引入 collectRepoSnapshot 直测 reftable 与大 packed-refs 回退（CR-P1-11 / CR-P2-01）；业务背景：验证 summaryOnly 与完整采集下分支与 Amend 准确性；影响范围：tests/git-engine-watcher.test.ts
import { MultiRepoWatcherRegistry, resolveRealGitDir } from "../server/git-watcher";
import { // 改动原因：引入结构化拓扑事件发射与订阅 API 验证 TC-MRS001-13；业务背景：确保结构化事件总线正常广播并在退订时彻底清理 listener；影响范围：tests/git-engine-watcher.test.ts
  emitWorkspaceTopologyChanged, // 结构化拓扑事件发射函数
  subscribeWorkspaceTopologyEvents, // 结构化拓扑事件订阅函数
} from "../server/multi-repo-index"; // 指向多仓内存索引与事件总线模块
import { attachRepo, detachRepo, type ProvisionerPaseoApi } from "../server/provisioner";
import { MultiRepoMetaSchema, type MultiRepoMeta, type TopologyChangedEvent, type WorkspaceSummary } from "../shared/schema"; // 改动原因：引入 TopologyChangedEvent 类型校验事件载荷；业务背景：TC-MRS001-13；影响范围：tests/git-engine-watcher.test.ts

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
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); // 改动原因：补充 maxRetries/retryDelay 避免 macOS 下清理刚创建裸仓目录的瞬态 ENOTEMPTY；业务背景：确保测试退出阶段清理稳定可靠；影响范围：tests/git-engine-watcher.test.ts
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
              return { directory: dynRoot, metadata: { multiRepo: dynamicMeta } }; // 改动原因：补齐 refresh 快照 directory 绑定；业务背景：兼容 T1 detachRepo 复用 strictRefresh 归属核验；影响范围：tests/git-engine-watcher.test.ts
            },
            async setMetadata(patch: Record<string, unknown>) {
              if (patch.multiRepo) {
                dynamicMeta = patch.multiRepo as MultiRepoMeta;
              }
            },
          };
        },
      },
      agents: { // 改动原因：为动态拓扑测试提供空活跃会话列表；业务背景：T1 detachRepo 锁内复查活跃 Agent；影响范围：tests/git-engine-watcher.test.ts
        async list() { // 返回空活跃会话列表
          return { entries: [], pageInfo: { hasMore: false, nextCursor: null } }; // 无活跃占用
        }, // 结束 list 模拟
      }, // 结束 agents 模拟
      terminals: { // 改动原因：为动态拓扑测试提供空活跃终端列表；业务背景：T1 detachRepo 锁内复查活跃终端；影响范围：tests/git-engine-watcher.test.ts
        async list() { // 返回空活跃终端列表
          return { entries: [] }; // 终端检查通过且无占用
        }, // 结束 list 模拟
      }, // 结束 terminals 模拟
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

      // 改动原因：同步监听结构化拓扑事件并校验 attach/detach 的结构化载荷（TC-MRS001-13）；业务背景：确认仅提交后发布、退订彻底释放 listener；影响范围：tests/git-engine-watcher.test.ts
      const topologyEvents: TopologyChangedEvent[] = []; // 收集本段操作发射的结构化拓扑事件
      const unsubscribeTopologyEvents = subscribeWorkspaceTopologyEvents((evt) => { // 订阅结构化拓扑事件
        topologyEvents.push(evt); // 记录收到的事件载荷
      }); // 结束拓扑事件订阅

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
      assert.equal(topologyEvents.length, 1); // 断言 attach 成功后发射 1 次结构化拓扑事件
      assert.equal(topologyEvents[0]!.workspaceId, "ws-dyn"); // 校验工作区 ID
      assert.equal(topologyEvents[0]!.action, "attached"); // 校验动作类型
      assert.equal(topologyEvents[0]!.repoCount, 2); // 校验变更后子仓数量
      assert.ok(Date.parse(topologyEvents[0]!.updatedAt) > 0); // 校验有效 ISO 时间戳

      await new Promise((r) => setTimeout(r, 150));
      await fs.writeFile(path.join(attached.added.worktreePath, "dyn-edit.txt"), "hi\n", "utf8");
      await waitFor(() => pushed.length > countAfterAttach);

      // 动态 detach svc-a：应收到 1 个 repo 的摘要，且旧目录编辑不再触发推送
      await detachRepo(dynPaseo, { // 改动原因：按 T1 强删契约补齐 confirmAlias；业务背景：CONTRACT-MRS001-04 要求 force=true 必须精确匹配别名；影响范围：tests/git-engine-watcher.test.ts
        workspaceId: "ws-dyn", // 目标工作区 ID
        repoId: "dyn-a", // 待移除子仓 ID
        force: true, // 强删模式
        confirmAlias: "svc-a", // 精确确认别名
      }); // 结束 detachRepo 调用
      await waitFor(() => pushed[pushed.length - 1]!.repos.length === 1);
      assert.equal(pushed[pushed.length - 1]!.repos[0]!.alias, "svc-b");
      assert.equal(topologyEvents.length, 2); // 断言 detach 成功后发射第 2 次结构化拓扑事件
      assert.equal(topologyEvents[1]!.action, "detached"); // 校验动作类型
      assert.equal(topologyEvents[1]!.repoCount, 1); // 校验剩余子仓数量

      // 校验被拒绝的末仓 detach 不得发射任何拓扑事件，退订后不再接收新事件（TC-MRS001-13）
      await assert.rejects( // 仅剩 1 仓时强删必须被 LAST_REPO_FORBIDDEN 拦截
        () => detachRepo(dynPaseo, { workspaceId: "ws-dyn", repoId: attached.added.id, force: true, confirmAlias: "svc-b" }),
        /\[LAST_REPO_FORBIDDEN\]/, // 断言抛出末仓禁止错误码
      ); // 结束末仓拦截断言
      assert.equal(topologyEvents.length, 2); // 断言拒绝操作零事件

      unsubscribeTopologyEvents(); // 退订清理 listener
      emitWorkspaceTopologyChanged({ // 模拟归档/升级隔离发射事件验证退订后不再收到推送
        workspaceId: "ws-dyn", // 工作区 ID
        action: "archived", // 归档动作
        repoCount: 0, // 归档后数量归零
        updatedAt: new Date().toISOString(), // 当前时间
      }); // 结束隔离事件发射
      assert.equal(topologyEvents.length, 2); // 退订后不得收到任何新事件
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

  await t.test("8. CR-P1-11 & CR-P2-01: reftable 仓具名/detached HEAD 绝非 .invalid 且 canAmend 准确；>256KiB packed-refs 回退原生探针", async () => { // 改动原因：补齐 CR-P1-11 reftable 后端识别与 CR-P2-01 超大 packed-refs 体积门禁回归测试；业务背景：防止 reftable 占位 HEAD `.invalid` 污染分支名与 detached Amend 判定，以及超大 packed-refs 跳过远端检查或放大热路径内存；影响范围：server/git-engine.ts
    // 场景 1（CR-P1-11）：真实 git init --ref-format=reftable 仓库在具名分支 main 与 detached HEAD 下分别调用 collectRepoSnapshot
    const reftableRoot = path.join(realSandbox, "repos/reftable-repo"); // 独立 reftable 测试仓路径
    await fs.mkdir(reftableRoot, { recursive: true }); // 创建目录
    await runGit(reftableRoot, ["init", "--ref-format=reftable", "-b", "main"]); // 使用 Git 2.48+ 原生 reftable 后端初始化
    await runGit(reftableRoot, ["config", "user.name", "Test User"]); // 设置提交者
    await runGit(reftableRoot, ["config", "user.email", "test@example.invalid"]); // 设置邮箱
    await fs.writeFile(path.join(reftableRoot, "rt.txt"), "reftable v1\n", "utf8"); // 写入首提交文件
    await runGit(reftableRoot, ["add", "."]); // 暂存
    await runGit(reftableRoot, ["commit", "-m", "reftable init"]); // 提交

    // 确认本测试仓确实落盘 reftable 目录与占位 .invalid HEAD，保证真正覆盖 CR-P1-11 路径
    const rawHead = (await fs.readFile(path.join(reftableRoot, ".git", "HEAD"), "utf8")).trim(); // 读取物理占位 HEAD
    assert.match(rawHead, /\.invalid/, "reftable 测试仓物理 HEAD 应为 .invalid 占位符"); // 证实命中 reftable 形态

    const rtBinding = { // 构造单仓绑定描述
      id: "repo-rt", // 仓 ID
      projectId: "proj-rt", // 项目 ID
      alias: "svc-rt", // 别名
      repoRoot: reftableRoot, // 仓根
      worktreePath: reftableRoot, // 工作树路径
      baseBranch: "main", // 基线分支
      branch: "main", // 分支
    }; // 结束绑定

    // 1a. reftable 具名分支 main（summaryOnly=true 与完整采集）
    const rtNamedSummary = await collectRepoSnapshot(rtBinding, { summaryOnly: true }); // 轻量摘要采集
    const rtNamedFull = await collectRepoSnapshot(rtBinding); // 完整变更采集
    assert.equal(rtNamedSummary.summary.branch, "main", "reftable 具名分支 summaryOnly 必须解析为真实分支 main 而非 .invalid"); // 具名分支断言
    assert.notEqual(rtNamedSummary.summary.branch, ".invalid", "严禁返回占位名 .invalid"); // 禁 .invalid 断言
    assert.equal(rtNamedFull.summary.branch, "main", "reftable 完整采集必须解析为真实分支 main"); // 完整采集分支断言
    assert.equal(rtNamedFull.changes.canAmend, true, "reftable 具名本地未推提交应允许 Amend"); // 具名 Amend 断言

    // 1b. reftable 切入 detached HEAD -> 严禁误判为具名分支放行 Amend
    await runGit(reftableRoot, ["checkout", "--detach", "HEAD"]); // 切换至 detached HEAD
    const rtDetachedSummary = await collectRepoSnapshot(rtBinding, { summaryOnly: true }); // detached 摘要采集
    const rtDetachedFull = await collectRepoSnapshot(rtBinding); // detached 完整采集
    assert.notEqual(rtDetachedSummary.summary.branch, ".invalid", "reftable detached HEAD 绝不得返回 .invalid"); // 禁 .invalid 断言
    assert.equal(rtDetachedSummary.changes.canAmend, false, "reftable detached HEAD 在 summaryOnly 下必须 fail-closed 禁用 Amend"); // 摘要 Amend 断言
    assert.equal(rtDetachedFull.changes.canAmend, false, "reftable detached HEAD 完整采集必须 fail-closed 禁用 Amend"); // 完整 Amend 断言

    // 场景 2（CR-P2-01）：files-backend 仓在 packed-refs > 256 KiB 且无松散 refs/remotes 时回退原生 Git 探针，精确识别已推送与未推送提交
    const bareUp = path.join(realSandbox, "repos/big-packed-up.git"); // 创建本地裸上游
    await fs.mkdir(bareUp, { recursive: true }); // 创建裸上游目录
    await runGit(bareUp, ["init", "--bare", "-b", "main"]); // 初始化裸仓
    const bigRepo = path.join(realSandbox, "repos/big-packed-repo"); // 创建本地测试仓
    await fs.mkdir(bigRepo, { recursive: true }); // 创建目录
    await runGit(bigRepo, ["init", "-b", "main"]); // 默认 files 后端初始化
    await runGit(bigRepo, ["config", "user.name", "Test User"]); // 提交者
    await runGit(bigRepo, ["config", "user.email", "test@example.invalid"]); // 邮箱
    await runGit(bigRepo, ["remote", "add", "origin", bareUp]); // 绑定远端
    await fs.writeFile(path.join(bigRepo, "base.txt"), "pushed\n", "utf8"); // 写入首提交
    await runGit(bigRepo, ["add", "."]); // 暂存
    await runGit(bigRepo, ["commit", "-m", "pushed base"]); // 提交
    await runGit(bigRepo, ["push", "-u", "origin", "main"]); // 推送到 origin/main
    const pushedSha = (await runGit(bigRepo, ["rev-parse", "HEAD"])).trim(); // 读取已推 SHA
    await runGit(bigRepo, ["pack-refs", "--all", "--prune"]); // 将全部引用（含 refs/remotes/origin/main）打包进 packed-refs 并移除松散远端文件
    await fs.rm(path.join(bigRepo, ".git", "refs", "remotes"), { recursive: true, force: true }); // 清空松散 refs/remotes 目录，确保唯一远端信息位于 packed-refs 中
    await fs.mkdir(path.join(bigRepo, ".git", "refs", "remotes"), { recursive: true }); // 重建空 refs/remotes 目录命中快速路径分支

    // 将 packed-refs 合法扩充至 > 256 KiB（通过合法 packed tag 行，保留原 refs/remotes/origin/main 行）
    const packedPath = path.join(bigRepo, ".git", "packed-refs"); // 定位 packed-refs 文件
    const originalPacked = await fs.readFile(packedPath, "utf8"); // 读取原始 packed-refs
    const padLines: string[] = []; // 构造超 256 KiB 的合法 tag 填充行
    for (let i = 0; i < 4500; i += 1) { // 每行 ~64 字节，4500 行约 288 KiB > 256 KiB 阈值
      padLines.push(`${pushedSha} refs/tags/cr-p201-pad-${String(i).padStart(5, "0")}`); // 合法 packed-refs 记录
    } // 结束填充构造
    await fs.writeFile(packedPath, `${originalPacked.trimEnd()}\n${padLines.join("\n")}\n`, "utf8"); // 写回超大 packed-refs
    const packedSize = (await fs.stat(packedPath)).size; // 读取写入后体积
    assert.ok(packedSize > 256 * 1024, `测试前置条件：packed-refs 体积 (${packedSize}) 必须大于 256 KiB 阈值`); // 校验触发回退阈值

    const bigBinding = { // 构造单仓绑定
      id: "repo-big", // 仓 ID
      projectId: "proj-big", // 项目 ID
      alias: "svc-big", // 别名
      repoRoot: bigRepo, // 仓根
      worktreePath: bigRepo, // 工作树路径
      baseBranch: "main", // 基线
      branch: "main", // 分支
    }; // 结束绑定

    // 2a. HEAD 已被 origin/main 包含 -> 超 256 KiB 时必须回退原生 git 探针并准确识别已推送（canAmend=false, unpushedCount=0）
    const snapPushedSummary = await collectRepoSnapshot(bigBinding, { summaryOnly: true }); // 轻量摘要采集
    const snapPushedFull = await collectRepoSnapshot(bigBinding); // 完整采集
    assert.equal(snapPushedSummary.summary.branch, "main", "超大 packed-refs 仓必须正确识别具名分支 main"); // 分支断言
    assert.equal(snapPushedSummary.summary.unpushedCount, 0, "回退原生探针后已推送提交 unpushedCount 必须为 0"); // 未推数断言
    assert.equal(snapPushedFull.changes.canAmend, false, "超大 packed-refs 回退原生探针必须识别 origin/main 包含 HEAD 并禁止 Amend"); // 已推禁 Amend 断言

    // 2b. 追加一个本地未推送提交（仍保持 packed-refs > 256 KiB）-> 原生探针准确识别 unpushedCount=1 且允许 Amend
    await fs.writeFile(path.join(bigRepo, "local-only.txt"), "unpushed\n", "utf8"); // 写入本地改动
    await runGit(bigRepo, ["add", "."]); // 暂存
    await runGit(bigRepo, ["commit", "-m", "local unpushed commit"]); // 本地提交
    const snapUnpushed = await collectRepoSnapshot(bigBinding); // 完整采集
    assert.equal(snapUnpushed.summary.unpushedCount, 1, "本地新增未推提交后 unpushedCount 必须为 1"); // 未推计数断言
    assert.equal(snapUnpushed.changes.canAmend, true, "本地未推提交即使 packed-refs > 256 KiB 回退原生探针后也必须允许 Amend"); // 未推允许 Amend 断言
  });
});

test("git-engine: collectRepoSnapshot 在子仓 worktreePath 不存在或非目录时返回友好降级且不崩溃", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mr-missing-wt-"));
  t.after(async () => {
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const missingPath = path.join(sandbox, "removed-worktree");
  const notADirPath = path.join(sandbox, "plain-file");
  await fs.writeFile(notADirPath, "not a directory\n", "utf8");

  const expectedError = "子仓 worktree 目录已不在磁盘（可能已随归档清理），可重新挂载或新建分支继续开发";
  const expectedAmendReason = "子仓 worktree 目录不存在，已保守禁用 Amend";

  for (const [label, worktreePath] of [
    ["ENOENT 缺失目录", missingPath],
    ["非目录常规文件", notADirPath],
  ] as const) {
    const repo = {
      id: "repo-missing",
      projectId: "proj-missing",
      alias: "svc-missing",
      repoRoot: path.join(sandbox, "origin-repo"),
      worktreePath,
      baseBranch: "main",
      branch: "feat/archived",
    };

    const snap = await collectRepoSnapshot(repo);
    assert.equal(snap.changes.error, expectedError, `${label} 应返回友好中文错误提示`);
    assert.equal(snap.changes.canAmend, false, `${label} 应保守禁用 Amend`);
    assert.equal(snap.changes.amendDisabledReason, expectedAmendReason, `${label} 应返回缺失目录禁用 Amend 原因`);
    assert.equal(snap.changes.hasHead, false, `${label} 应标记 hasHead=false`);
    assert.equal(snap.changes.detachedHead, false);
    assert.deepEqual(snap.changes.staged, []);
    assert.deepEqual(snap.changes.unstaged, []);
    assert.deepEqual(snap.changes.commits, []);
    assert.deepEqual(snap.changes.worktreeHashes, {});
    assert.equal(snap.summary.stagedCount, 0);
    assert.equal(snap.summary.unstagedCount, 0);
    assert.equal(snap.summary.untrackedCount, 0);
    assert.equal(snap.summary.changedFiles, 0);
    assert.equal(snap.summary.additions, 0);
    assert.equal(snap.summary.deletions, 0);
    assert.equal(snap.summary.unpushedCount, 0);
    assert.ok(snap.changes.fingerprint.length > 0);
    assert.equal(snap.summary.fingerprint, snap.changes.fingerprint);
  }
});
