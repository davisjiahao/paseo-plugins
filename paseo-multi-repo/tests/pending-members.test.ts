import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PaseoWorkspaceCreateOptions } from "@getpaseo/client";
import {
  MAX_DETACHED_MEMBERS,
  type MultiRepoMeta,
  MultiRepoMetaSchema,
  MultiRepoSettingsSchema,
  type TopologyChangedEvent,
} from "../shared/schema";
import { computeMetaFingerprint, getWorkspaceSummary } from "../server/git-engine";
import { resolvePendingMemberDisplayState } from "../client/changes/diff-model";
import { runGit } from "../server/git-exec";
import {
  MultiRepoIndex,
  subscribeWorkspaceTopologyEvents,
} from "../server/multi-repo-index";
import {
  dropPendingMember,
  retryPendingMember,
} from "../server/pending-members";
import {
  MULTI_REPO_META_FILENAME,
  type ProvisionerPaseoApi,
  type ProvisionerWorkspaceHandle,
  attachRepo,
  cleanupArchivedMultiRepo,
  createMultiRepoWorkspace,
  detachRepo,
  isPendingMemberActiveInProcess,
  listBranches,
  listMultiRepoWorkspaces,
  preArchiveCheck,
  withActivePendingMember,
} from "../server/provisioner";

interface MockWorkspaceRecord {
  id: string;
  directory: string | null;
  metadata: Record<string, unknown>;
}

function createMockPaseoApi(): {
  api: ProvisionerPaseoApi;
  store: Map<string, MockWorkspaceRecord>;
} {
  const store = new Map<string, MockWorkspaceRecord>();
  let seq = 0;

  function makeHandle(id: string): ProvisionerWorkspaceHandle {
    const rec = store.get(id);
    return {
      id,
      directory: rec?.directory ?? null,
      metadata: rec?.metadata ?? null,
      async refresh() {
        const latest = store.get(id);
        return latest ? { directory: latest.directory, metadata: latest.metadata } : null;
      },
      async setMetadata(patch: Record<string, unknown>) {
        const current = store.get(id);
        if (!current) throw new Error(`Workspace ${id} not found`);
        current.metadata = { ...current.metadata, ...patch };
      },
      async archive() {
        store.delete(id);
        return { workspaceId: id, error: null };
      },
    };
  }

  const api: ProvisionerPaseoApi = {
    workspaces: {
      async create(createOpts: PaseoWorkspaceCreateOptions) {
        const id = `ws-${++seq}`;
        const dir = createOpts.source.kind === "directory" ? createOpts.source.path : null;
        store.set(id, {
          id,
          directory: dir,
          metadata: { ...(createOpts.metadata ?? {}) },
        });
        return makeHandle(id);
      },
      ref(workspaceId: string) {
        return makeHandle(workspaceId);
      },
      async list() {
        const entries = Array.from(store.values()).map((rec) => ({
          id: rec.id,
          metadata: rec.metadata,
        }));
        return {
          entries,
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    },
    agents: {
      async list() {
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
      },
    },
    terminals: {
      async list() {
        return { entries: [] };
      },
    },
  };

  return { api, store };
}

async function initRealGitRepo(dir: string, defaultBranch = "main"): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  await runGit(dir, ["init", "-b", defaultBranch]);
  await runGit(dir, ["config", "user.name", "Test User"]);
  await runGit(dir, ["config", "user.email", "test@example.com"]);
  await fs.writeFile(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`, "utf8");
  await runGit(dir, ["add", "README.md"]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
  return await fs.realpath(dir);
}

test("Phase 1 & Phase 2: detachedMembers 与 pendingMembers 完整后端契约", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-pending-members-test-"));
  t.after(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  const realSandbox = await fs.realpath(sandbox);
  const workspaceBaseDir = path.join(realSandbox, "multi-workspaces");
  const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir });

  await t.test("1. Phase 1: detachRepo 追加去重并最多保留 10 条 detachedMembers，attachRepo 挂回后清理", async () => {
    const mock = createMockPaseoApi();
    const index = new MultiRepoIndex();
    const repoA = await initRealGitRepo(path.join(realSandbox, "p1-a"));
    const repoB = await initRealGitRepo(path.join(realSandbox, "p1-b"));

    const created = await createMultiRepoWorkspace(
      mock.api,
      settings,
      {
        title: "P1 Detach Test",
        slug: "p1-detach-ws",
        repos: [
          {
            projectId: "proj-a",
            repoRoot: repoA,
            alias: "svc-a",
            baseBranch: "main",
            branch: "feat/p1",
          },
          {
            projectId: "proj-b",
            repoRoot: repoB,
            alias: "svc-b",
            baseBranch: "main",
            branch: "feat/p1",
          },
        ],
      },
      index,
    );

    // 预填充 10 条历史 detachedMembers，其中含一条同 repoRoot 旧记录以验证去重 + 上限截断
    const handle = mock.api.workspaces.ref(created.workspaceId);
    const seedDetached = Array.from({ length: MAX_DETACHED_MEMBERS }, (_, i) => ({
      projectId: i === 0 ? "proj-b" : `proj-old-${i}`,
      alias: i === 0 ? "svc-b-old" : `old-${i}`,
      repoRoot: i === 0 ? repoB : path.join(realSandbox, `old-repo-${i}`),
      baseBranch: "main",
      branch: `feat/old-${i}`,
      detachedAt: `2026-01-0${Math.min(i + 1, 9)}T00:00:00.000Z`,
    }));
    const seededMeta = MultiRepoMetaSchema.parse({
      ...created.meta,
      detachedMembers: seedDetached,
    });
    await handle.setMetadata({ multiRepo: seededMeta });

    const repoBId = created.meta.repos.find((r) => r.alias === "svc-b")!.id;
    const detached = await detachRepo(
      mock.api,
      { workspaceId: created.workspaceId, repoId: repoBId },
      { baseDir: workspaceBaseDir, index },
    );

    const detachedList = detached.meta.detachedMembers ?? [];
    assert.equal(detachedList.length, MAX_DETACHED_MEMBERS);
    // 旧的 repoB 记录应被去重，新记录追加在末尾
    assert.equal(detachedList.filter((d) => d.repoRoot === repoB).length, 1);
    assert.equal(detachedList[detachedList.length - 1]!.alias, "svc-b");
    assert.equal(detachedList[detachedList.length - 1]!.repoRoot, repoB);
    assert.equal(detachedList.some((d) => d.alias === "svc-b-old"), false);

    // 重新挂回 repoB，detachedMembers 中对应 repoRoot 记录应被清理
    const reattached = await attachRepo(
      mock.api,
      {
        workspaceId: created.workspaceId,
        repo: {
          projectId: "proj-b",
          repoRoot: repoB,
          alias: "svc-b",
          baseBranch: "main",
          branch: "feat/p1-reattach",
        },
      },
      { baseDir: workspaceBaseDir, index },
    );

    assert.equal(
      (reattached.meta.detachedMembers ?? []).some((d) => d.repoRoot === repoB),
      false,
    );
    assert.equal((reattached.meta.detachedMembers ?? []).length, MAX_DETACHED_MEMBERS - 1);
  });

  await t.test("2. Phase 2: partialTolerance 创建单仓失败保留兄弟仓并写入 pendingMembers；全失败整体回滚", async () => {
    const mock = createMockPaseoApi();
    const index = new MultiRepoIndex();
    const repoOk = await initRealGitRepo(path.join(realSandbox, "p2-ok"));
    const repoFail = await initRealGitRepo(path.join(realSandbox, "p2-fail"));

    // 占用 repoFail 的 feat/conflict 分支
    const occupiedWt = path.join(realSandbox, "p2-occupied-wt");
    await runGit(repoFail, ["worktree", "add", "-b", "feat/conflict", occupiedWt, "main"]);

    // 2a: 全部仓失败 -> 保持整体回滚，不留下空壳目录或工作区
    await assert.rejects(
      () =>
        createMultiRepoWorkspace(
          mock.api,
          settings,
          {
            title: "P2 All Fail",
            slug: "p2-all-fail",
            partialTolerance: true,
            repos: [
              {
                projectId: "proj-fail-1",
                repoRoot: repoFail,
                alias: "svc-fail-1",
                baseBranch: "main",
                branch: "feat/conflict",
              },
              {
                projectId: "proj-fail-2",
                repoRoot: path.join(realSandbox, "non-existent-repo"),
                alias: "svc-fail-2",
                baseBranch: "main",
                branch: "feat/x",
              },
            ],
          },
          index,
        ),
      /\[BRANCH_CONFLICT\]/,
    );
    await assert.rejects(() => fs.stat(path.join(workspaceBaseDir, "p2-all-fail")), /ENOENT/);
    assert.equal(mock.store.size, 0);

    // 2b: >=2 仓仅单仓失败 -> 仅回滚失败仓，保留成功兄弟仓并写入 pendingMembers
    const partialRes = await createMultiRepoWorkspace(
      mock.api,
      settings,
      {
        title: "P2 Partial",
        slug: "p2-partial-ws",
        partialTolerance: true,
        repos: [
          {
            projectId: "proj-ok",
            repoRoot: repoOk,
            alias: "svc-ok",
            baseBranch: "main",
            branch: "feat/p2-partial",
          },
          {
            projectId: "proj-fail",
            repoRoot: repoFail,
            alias: "svc-fail",
            baseBranch: "main",
            branch: "feat/conflict",
          },
        ],
      },
      index,
    );

    assert.equal(partialRes.meta.repos.length, 1);
    assert.equal(partialRes.meta.repos[0]!.alias, "svc-ok");
    assert.equal(partialRes.meta.pendingMembers?.length, 1);
    const pending = partialRes.meta.pendingMembers![0]!;
    assert.equal(pending.alias, "svc-fail");
    assert.equal(pending.state, "failed");
    assert.equal(pending.attempts, 1);
    assert.equal(pending.failure?.code, "BRANCH_CONFLICT");

    // 失败仓目录不应残留在磁盘上
    await assert.rejects(
      () => fs.stat(path.join(partialRes.meta.rootDir, "svc-fail")),
      /ENOENT/,
    );

    // 2c: 局部重试时仍被占用 -> attempts + 1 并更新 failure
    await assert.rejects(
      () =>
        retryPendingMember(
          mock.api,
          { workspaceId: partialRes.workspaceId, memberId: pending.memberId },
          { baseDir: workspaceBaseDir, index },
        ),
      /\[BRANCH_CONFLICT\]/,
    );
    const afterFailedRetry = MultiRepoMetaSchema.parse(
      mock.store.get(partialRes.workspaceId)!.metadata.multiRepo,
    );
    assert.equal(afterFailedRetry.pendingMembers?.[0]?.attempts, 2);
    assert.equal(afterFailedRetry.pendingMembers?.[0]?.state, "failed");
    assert.equal(afterFailedRetry.pendingMembers?.[0]?.failure?.code, "BRANCH_CONFLICT");

    // 解除占用后重试 -> 成功移入 repos，双写 metadata + .multi-repo.json 并更新索引、发拓扑事件
    await runGit(repoFail, ["worktree", "remove", occupiedWt]);
    const events: TopologyChangedEvent[] = [];
    const unsubscribe = subscribeWorkspaceTopologyEvents((evt) => events.push(evt));
    try {
      const retried = await retryPendingMember(
        mock.api,
        { workspaceId: partialRes.workspaceId, memberId: pending.memberId },
        { baseDir: workspaceBaseDir, index },
      );

      assert.equal(retried.added.alias, "svc-fail");
      assert.equal(retried.meta.repos.length, 2);
      assert.equal(retried.meta.pendingMembers, undefined);
      assert.equal(index.get(partialRes.workspaceId)?.repos.length, 2);

      const mirrorRaw = await fs.readFile(
        path.join(partialRes.meta.rootDir, MULTI_REPO_META_FILENAME),
        "utf8",
      );
      const mirrorMeta = MultiRepoMetaSchema.parse(JSON.parse(mirrorRaw));
      assert.equal(mirrorMeta.repos.length, 2);
      assert.equal(mirrorMeta.pendingMembers, undefined);
      assert.ok(events.some((e) => e.workspaceId === partialRes.workspaceId && e.action === "attached"));
    } finally {
      unsubscribe();
    }
  });

  await t.test("3. Phase 2: 启动 warmupInBackground 标 interrupted，dropPendingMember 不删磁盘，归档安全跳过", async () => {
    const mock = createMockPaseoApi();
    const index = new MultiRepoIndex();
    const repoMain = await initRealGitRepo(path.join(realSandbox, "p2-main"));
    const repoDrop = await initRealGitRepo(path.join(realSandbox, "p2-drop"));

    const created = await createMultiRepoWorkspace(
      mock.api,
      settings,
      {
        title: "P2 Warmup & Drop",
        slug: "p2-warmup-drop",
        repos: [
          {
            projectId: "proj-main",
            repoRoot: repoMain,
            alias: "svc-main",
            baseBranch: "main",
            branch: "feat/p2-warmup",
          },
        ],
      },
      index,
    );

    const queuedId = "pending-queued-1";
    const creatingId = "pending-creating-2";
    const failedId = "pending-failed-3";
    const metaWithPending: MultiRepoMeta = MultiRepoMetaSchema.parse({
      ...created.meta,
      pendingMembers: [
        {
          memberId: queuedId,
          projectId: "proj-drop",
          alias: "svc-queued",
          repoRoot: repoDrop,
          baseBranch: "main",
          branch: "feat/queued",
          state: "queued",
          attempts: 0,
        },
        {
          memberId: creatingId,
          projectId: "proj-drop",
          alias: "svc-creating",
          repoRoot: repoDrop,
          baseBranch: "main",
          branch: "feat/creating",
          state: "creating",
          attempts: 1,
        },
        {
          memberId: failedId,
          projectId: "proj-drop",
          alias: "svc-failed",
          repoRoot: repoDrop,
          baseBranch: "main",
          branch: "feat/failed",
          state: "failed",
          attempts: 2,
          failure: {
            code: "CREATE_WORKTREE_FAILED",
            message: "previous error",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      ],
    });
    await mock.api.workspaces.ref(created.workspaceId).setMetadata({ multiRepo: metaWithPending });

    // 启动新 MultiRepoIndex 模拟进程重启预热：queued / creating 必须原子转为 interrupted（绝不自动续跑）
    const restartedIndex = new MultiRepoIndex();
    await restartedIndex.warmupInBackground(mock.api);

    const warmedMeta = restartedIndex.get(created.workspaceId);
    assert.ok(warmedMeta);
    assert.equal(warmedMeta.repos.length, 1);
    const byId = new Map((warmedMeta.pendingMembers ?? []).map((m) => [m.memberId, m]));
    assert.equal(byId.get(queuedId)?.state, "interrupted");
    assert.equal(byId.get(creatingId)?.state, "interrupted");
    assert.equal(byId.get(failedId)?.state, "failed");

    // 校验 .multi-repo.json 也同步落盘为 interrupted
    const mirrorAfterWarmup = MultiRepoMetaSchema.parse(
      JSON.parse(
        await fs.readFile(path.join(created.meta.rootDir, MULTI_REPO_META_FILENAME), "utf8"),
      ),
    );
    assert.equal(
      mirrorAfterWarmup.pendingMembers?.find((m) => m.memberId === queuedId)?.state,
      "interrupted",
    );

    // 模拟磁盘上存在同路径手动文件，dropPendingMember 绝不可删除任何磁盘目录或文件
    const survivorDir = path.join(created.meta.rootDir, "svc-queued");
    await fs.mkdir(survivorDir, { recursive: true });
    await fs.writeFile(path.join(survivorDir, "keep.txt"), "do not delete", "utf8");

    const dropped = await dropPendingMember(
      mock.api,
      { workspaceId: created.workspaceId, memberId: queuedId },
      { baseDir: workspaceBaseDir, index: restartedIndex },
    );
    assert.equal(dropped.meta.pendingMembers?.length, 2);
    assert.equal(
      await fs.readFile(path.join(survivorDir, "keep.txt"), "utf8"),
      "do not delete",
    );

    // 清理测试保留文件，验证 preArchiveCheck 与 cleanupArchivedMultiRepo 安全跳过 pendingMembers
    await fs.rm(survivorDir, { recursive: true, force: true });
    const archiveCheck = await preArchiveCheck(mock.api, created.workspaceId, {
      baseDir: workspaceBaseDir,
    });
    assert.equal(archiveCheck.allSafe, true);
    assert.equal(archiveCheck.repos.length, 1);

    const wsRecord = mock.store.get(created.workspaceId)!;
    const cleanupRes = await cleanupArchivedMultiRepo(
      {
        id: created.workspaceId,
        directory: wsRecord.directory,
        metadata: wsRecord.metadata,
      },
      { baseDir: workspaceBaseDir, index: restartedIndex, paseo: mock.api },
    );
    assert.equal(cleanupRes.handled, true);
    assert.equal(cleanupRes.removedRepos.length, 1);
    assert.equal(cleanupRes.keptDirtyRepos.length, 0);
    assert.equal(cleanupRes.removedRootDir, false);
    await fs.access(created.meta.rootDir);
    await fs.access(path.join(created.meta.rootDir, MULTI_REPO_META_FILENAME));
    await assert.rejects(() => fs.access(created.meta.repos[0]!.worktreePath));
  });

  await t.test("4. Phase 2: retryPendingMember 拒绝被外部篡改的非受管目录且不删磁盘目录", async () => {
    const mock = createMockPaseoApi();
    const index = new MultiRepoIndex();
    const repoMain = await initRealGitRepo(path.join(realSandbox, "p2-hijack-main"));
    const repoTarget = await initRealGitRepo(path.join(realSandbox, "p2-hijack-target"));

    const created = await createMultiRepoWorkspace(
      mock.api,
      settings,
      {
        title: "P2 Ownership",
        slug: "p2-ownership-ws",
        repos: [
          {
            projectId: "proj-main",
            repoRoot: repoMain,
            alias: "svc-main",
            baseBranch: "main",
            branch: "feat/own",
          },
        ],
      },
      index,
    );

    const memberId = "pending-hijack-1";
    const hijackedMeta = MultiRepoMetaSchema.parse({
      ...created.meta,
      pendingMembers: [
        {
          memberId,
          projectId: "proj-target",
          alias: "svc-target",
          repoRoot: repoTarget,
          baseBranch: "main",
          branch: "feat/own",
          state: "interrupted",
          attempts: 0,
        },
      ],
    });
    await mock.api.workspaces.ref(created.workspaceId).setMetadata({ multiRepo: hijackedMeta });

    // 预先制造一个非 Git worktree 的伪造目录
    const foreignDir = path.join(created.meta.rootDir, "svc-target");
    await fs.mkdir(foreignDir, { recursive: true });
    await fs.writeFile(path.join(foreignDir, "manual.txt"), "user data", "utf8");

    await assert.rejects(
      () =>
        retryPendingMember(
          mock.api,
          { workspaceId: created.workspaceId, memberId },
          { baseDir: workspaceBaseDir, index },
        ),
      /\[WORKTREE_OWNERSHIP_INVALID\]/,
    );

    // 外部目录与文件必须完好无损
    assert.equal(await fs.readFile(path.join(foreignDir, "manual.txt"), "utf8"), "user data");
    const afterMeta = MultiRepoMetaSchema.parse(
      mock.store.get(created.workspaceId)!.metadata.multiRepo,
    );
    assert.equal(afterMeta.pendingMembers?.[0]?.attempts, 1);
    assert.equal(afterMeta.pendingMembers?.[0]?.state, "failed");
    assert.equal(afterMeta.pendingMembers?.[0]?.failure?.code, "WORKTREE_OWNERSHIP_INVALID");

    // 校验目标仓库未残留非法分支
    const branches = await listBranches(repoTarget);
    assert.equal(branches.localBranches.includes("feat/own"), false);
  });

  await t.test("5. P1 #1 回归: warmupInBackground 持锁 strictRefresh 不覆盖并发 baseBranch 修改，且镜像失败不吞错回滚", async () => {
    const mock = createMockPaseoApi();
    const repoMain = await initRealGitRepo(path.join(realSandbox, "p1-warmup-main"));
    const repoPend = await initRealGitRepo(path.join(realSandbox, "p1-warmup-pend"));
    const created = await createMultiRepoWorkspace(mock.api, settings, {
      title: "P1-1 Warmup Lock",
      slug: "p1-1-warmup-lock",
      repos: [{ projectId: "proj-m", repoRoot: repoMain, alias: "svc-m", baseBranch: "main", branch: "feat/p1-1" }],
    });

    const staleQueued = MultiRepoMetaSchema.parse({
      ...created.meta,
      pendingMembers: [{
        memberId: "m-1",
        projectId: "proj-p",
        alias: "svc-p",
        repoRoot: repoPend,
        baseBranch: "main",
        branch: "feat/p1-1-p",
        state: "queued",
        attempts: 0,
      }],
    });
    const concurrentUpdated = MultiRepoMetaSchema.parse({
      ...staleQueued,
      repos: [{ ...staleQueued.repos[0]!, baseBranch: "develop" }],
    });
    await mock.api.workspaces.ref(created.workspaceId).setMetadata({ multiRepo: staleQueued });

    // 分页阶段先返回旧 baseBranch="main"，但 refresh() 返回并发更新后的 baseBranch="develop"
    let firstList = true;
    const raceApi: ProvisionerPaseoApi = {
      workspaces: {
        create: mock.api.workspaces.create,
        ref: mock.api.workspaces.ref,
        async list() {
          if (firstList) {
            firstList = false;
            await mock.api.workspaces.ref(created.workspaceId).setMetadata({ multiRepo: concurrentUpdated });
          }
          return { entries: [{ id: created.workspaceId, metadata: { multiRepo: staleQueued } }], pageInfo: { hasMore: false, nextCursor: null } };
        },
      },
    };

    // 先验证镜像只读失败时回滚 metadata 且不污染索引
    await fs.chmod(created.meta.rootDir, 0o555);
    const failIdx = new MultiRepoIndex();
    try {
      await failIdx.warmupInBackground(raceApi);
      const hostAfterMirrorFail = MultiRepoMetaSchema.parse(mock.store.get(created.workspaceId)!.metadata.multiRepo);
      assert.equal(hostAfterMirrorFail.repos[0]!.baseBranch, "develop");
      assert.equal(hostAfterMirrorFail.pendingMembers?.[0]?.state, "queued");
    } finally {
      await fs.chmod(created.meta.rootDir, 0o755);
    }

    // 恢复写权限后预热：必须保留并发修改的 baseBranch="develop" 且将 queued 标为 interrupted
    const okIdx = new MultiRepoIndex();
    await okIdx.warmupInBackground(raceApi);
    const hostMeta = MultiRepoMetaSchema.parse(mock.store.get(created.workspaceId)!.metadata.multiRepo);
    assert.equal(hostMeta.repos[0]!.baseBranch, "develop");
    assert.equal(hostMeta.pendingMembers?.[0]?.state, "interrupted");
    assert.equal(okIdx.get(created.workspaceId)?.repos[0]?.baseBranch, "develop");
    assert.equal(okIdx.get(created.workspaceId)?.pendingMembers?.[0]?.state, "interrupted");
  });

  await t.test("6. P1 #2 回归: partialTolerance 全失败时任一仓回滚失败必抛 [ROLLBACK_INCOMPLETE]，不被首仓 [BRANCH_CONFLICT] 掩盖", async () => {
    const mock = createMockPaseoApi();
    const repoConflict = await initRealGitRepo(path.join(realSandbox, "p1-2-conflict"));
    const repoAdv = await initRealGitRepo(path.join(realSandbox, "p1-2-adv"));
    const holder = path.join(realSandbox, "p1-2-holder");
    await runGit(repoConflict, ["worktree", "add", "-b", "feat/p1-2-c", holder, "main"]);

    // 第二个仓在 post-checkout 前移提交并在末尾失败，使局部分支回滚因分支已前移而返回 clean=false
    const hookDir = path.join(repoAdv, ".git/hooks");
    await fs.mkdir(hookDir, { recursive: true });
    const hookPath = path.join(hookDir, "post-checkout");
    await fs.writeFile(
      hookPath,
      '#!/bin/sh\ngit -c user.name="T" -c user.email="t@e.com" commit --allow-empty -m "adv" >/dev/null 2>&1\nexit 1\n',
      "utf8",
    );
    await fs.chmod(hookPath, 0o755);
    await runGit(repoAdv, ["config", "core.hooksPath", hookDir]);

    await assert.rejects(
      () =>
        createMultiRepoWorkspace(mock.api, settings, {
          title: "P1-2 All Fail Incomplete",
          slug: "p1-2-incomplete",
          partialTolerance: true,
          repos: [
            { projectId: "p-1", repoRoot: repoConflict, alias: "svc-c", baseBranch: "main", branch: "feat/p1-2-c" },
            { projectId: "p-2", repoRoot: repoAdv, alias: "svc-adv", baseBranch: "main", branch: "feat/p1-2-adv" },
          ],
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes("[ROLLBACK_INCOMPLETE]"), true, msg);
        assert.equal(msg.includes("[BRANCH_CONFLICT]"), false, msg);
        return true;
      },
    );
  });

  await t.test("7. P1 #3 & #5 回归: partialTolerance 与 retryPendingMember 持久化 queued/creating，双写失败保留旧索引并上报补偿失败", async () => {
    const mock = createMockPaseoApi();
    const index = new MultiRepoIndex();
    const repoOk = await initRealGitRepo(path.join(realSandbox, "p1-3-ok"));
    const repoFail = await initRealGitRepo(path.join(realSandbox, "p1-3-fail"));
    const holder = path.join(realSandbox, "p1-3-holder");
    await runGit(repoFail, ["worktree", "add", "-b", "feat/p1-3-conflict", holder, "main"]);

    const observedStates: string[] = [];
    const spyingApi: ProvisionerPaseoApi = {
      workspaces: {
        async create(createOpts) {
          const h = await mock.api.workspaces.create(createOpts);
          const initMeta = MultiRepoMetaSchema.parse(createOpts.metadata?.multiRepo);
          observedStates.push(`create:${(initMeta.pendingMembers ?? []).map((m) => `${m.alias}=${m.state}`).join(",")}`);
          return {
            ...h,
            async setMetadata(patch) {
              const m = MultiRepoMetaSchema.safeParse(patch.multiRepo);
              if (m.success) {
                observedStates.push(`set:${(m.data.pendingMembers ?? []).map((p) => `${p.alias}=${p.state}`).join(",")}`);
              }
              await h.setMetadata(patch);
            },
          };
        },
        ref(id) {
          const h = mock.api.workspaces.ref(id);
          return {
            ...h,
            async setMetadata(patch) {
              const m = MultiRepoMetaSchema.safeParse(patch.multiRepo);
              if (m.success) {
                observedStates.push(`retrySet:${(m.data.pendingMembers ?? []).map((p) => `${p.alias}=${p.state}`).join(",")}`);
              }
              await h.setMetadata(patch);
            },
          };
        },
      },
    };

    const created = await createMultiRepoWorkspace(
      spyingApi,
      settings,
      {
        title: "P1-5 States",
        slug: "p1-5-states",
        partialTolerance: true,
        repos: [
          { projectId: "p-ok", repoRoot: repoOk, alias: "svc-ok", baseBranch: "main", branch: "feat/p1-3-ok" },
          { projectId: "p-fail", repoRoot: repoFail, alias: "svc-fail", baseBranch: "main", branch: "feat/p1-3-conflict" },
        ],
      },
      index,
    );

    assert.equal(observedStates.some((s) => s.includes("create:svc-ok=queued,svc-fail=queued")), true);
    assert.equal(observedStates.some((s) => s.includes("set:svc-ok=creating,svc-fail=queued")), true);
    assert.equal(observedStates.some((s) => s.includes("set:svc-fail=creating")), true);
    assert.equal(observedStates.some((s) => s.includes("set:svc-fail=failed")), true);

    const memberId = created.meta.pendingMembers![0]!.memberId;
    // 验证 retryPendingMember 在写盘前持久化 creating，且当 failure 双写失败时保留旧索引并上报补偿失败
    const doubleFailApi: ProvisionerPaseoApi = {
      workspaces: {
        create: mock.api.workspaces.create,
        ref(id) {
          const orig = mock.api.workspaces.ref(id);
          let calls = 0;
          return {
            ...orig,
            async setMetadata(patch) {
              calls += 1;
              if (calls === 1) {
                const m = MultiRepoMetaSchema.safeParse(patch.multiRepo);
                if (m.success) {
                  observedStates.push(`retryCreating:${m.data.pendingMembers?.[0]?.state}`);
                }
                await orig.setMetadata(patch);
                await fs.chmod(created.meta.rootDir, 0o555);
                return;
              }
              if (calls >= 2) {
                throw new Error("compensation boom");
              }
              await orig.setMetadata(patch);
            },
          };
        },
      },
    };

    try {
      await assert.rejects(
        () => retryPendingMember(doubleFailApi, { workspaceId: created.workspaceId, memberId }, { baseDir: workspaceBaseDir, index }),
        /补偿回滚远端 metadata 失败|compensation boom/,
      );
      assert.equal(observedStates.includes("retryCreating:creating"), true);
      // 索引未发布未提交的 attempts=2 failed 快照，仍停留在已成功提交的 creating (attempts=1)
      assert.equal(index.get(created.workspaceId)?.pendingMembers?.[0]?.attempts, 1);
    } finally {
      await fs.chmod(created.meta.rootDir, 0o755);
    }
  });

  await t.test("8. P1 #6 回归: computeMetaFingerprint 覆盖 pendingMembers 与 detachedMembers 变化", () => {
    const base = MultiRepoMetaSchema.parse({
      version: 1,
      kind: "multi-repo",
      slug: "fp-ws",
      rootDir: "/tmp/fp-ws",
      repos: [],
      pendingMembers: [{
        memberId: "m-1",
        projectId: "p-1",
        alias: "svc-1",
        repoRoot: "/tmp/r1",
        baseBranch: "main",
        branch: "feat/1",
        state: "failed",
        attempts: 1,
      }],
    });
    const fpBefore = computeMetaFingerprint(base);
    const afterRetryFail = MultiRepoMetaSchema.parse({
      ...base,
      pendingMembers: [{ ...base.pendingMembers![0]!, attempts: 2 }],
    });
    const afterDrop = MultiRepoMetaSchema.parse({ version: 1, kind: "multi-repo", slug: "fp-ws", rootDir: "/tmp/fp-ws", repos: [] });
    const afterDetach = MultiRepoMetaSchema.parse({
      ...afterDrop,
      detachedMembers: [{
        projectId: "p-1",
        alias: "svc-1",
        repoRoot: "/tmp/r1",
        baseBranch: "main",
        branch: "feat/1",
        detachedAt: "2026-12-05T00:00:00.000Z",
      }],
    });
    assert.notEqual(fpBefore, computeMetaFingerprint(afterRetryFail));
    assert.notEqual(fpBefore, computeMetaFingerprint(afterDrop));
    assert.notEqual(computeMetaFingerprint(afterDrop), computeMetaFingerprint(afterDetach));
  });

  await t.test("9. P1 #1 增量回归: warmupInBackground 镜像写失败时跳过旧分页快照，冷启动索引不发布旧 main", async () => {
    const mock = createMockPaseoApi();
    const repoMain = await initRealGitRepo(path.join(realSandbox, "p1-1-inc-main"));
    const repoPend = await initRealGitRepo(path.join(realSandbox, "p1-1-inc-pend"));
    const repoHealthy = await initRealGitRepo(path.join(realSandbox, "p1-1-inc-healthy"));

    const targetWs = await createMultiRepoWorkspace(mock.api, settings, {
      title: "P1-1 Inc Target",
      slug: "p1-1-inc-target",
      repos: [{ projectId: "p-m", repoRoot: repoMain, alias: "svc-m", baseBranch: "main", branch: "feat/p1-1-inc" }],
    });
    const healthyWs = await createMultiRepoWorkspace(mock.api, settings, {
      title: "P1-1 Inc Healthy",
      slug: "p1-1-inc-healthy",
      repos: [{ projectId: "p-h", repoRoot: repoHealthy, alias: "svc-h", baseBranch: "main", branch: "feat/p1-1-healthy" }],
    });

    const staleQueued = MultiRepoMetaSchema.parse({
      ...targetWs.meta,
      pendingMembers: [{
        memberId: "m-inc-1",
        projectId: "p-pend",
        alias: "svc-p",
        repoRoot: repoPend,
        baseBranch: "main",
        branch: "feat/p1-1-inc-p",
        state: "queued",
        attempts: 0,
      }],
    });
    const concurrentDevelop = MultiRepoMetaSchema.parse({
      ...staleQueued,
      repos: [{ ...staleQueued.repos[0]!, baseBranch: "develop" }],
    });
    await mock.api.workspaces.ref(targetWs.workspaceId).setMetadata({ multiRepo: concurrentDevelop });

    const pagedApi: ProvisionerPaseoApi = {
      workspaces: {
        create: mock.api.workspaces.create,
        ref: mock.api.workspaces.ref,
        async list() {
          return {
            entries: [
              { id: targetWs.workspaceId, metadata: { multiRepo: staleQueued } },
              { id: healthyWs.workspaceId, metadata: { multiRepo: healthyWs.meta } },
            ],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
      },
    };

    await fs.chmod(targetWs.meta.rootDir, 0o555);
    const coldIndex = new MultiRepoIndex();
    try {
      await coldIndex.warmupInBackground(pagedApi);
      // 远端补偿仍保留 develop，且冷启动索引绝不能发布旧分页 main
      const hostMeta = MultiRepoMetaSchema.parse(mock.store.get(targetWs.workspaceId)!.metadata.multiRepo);
      assert.equal(hostMeta.repos[0]!.baseBranch, "develop");
      assert.equal(coldIndex.get(targetWs.workspaceId), undefined);
      assert.equal(coldIndex.get(healthyWs.workspaceId)?.repos[0]?.alias, "svc-h");
    } finally {
      await fs.chmod(targetWs.meta.rootDir, 0o755);
    }
  });

  await t.test("10. P1 #2 增量回归: partialTolerance 全成员 repoReady 双写拒绝且局部补偿成功时抛失败、归档宿主且不发射 created", async () => {
    const mock = createMockPaseoApi();
    const index = new MultiRepoIndex();
    const repoA = await initRealGitRepo(path.join(realSandbox, "p1-2-inc-a"));
    const repoB = await initRealGitRepo(path.join(realSandbox, "p1-2-inc-b"));

    const events: TopologyChangedEvent[] = [];
    const unsubscribe = subscribeWorkspaceTopologyEvents((ev) => {
      events.push(ev);
    });

    let archiveCalls = 0;
    const rejectReadyApi: ProvisionerPaseoApi = {
      workspaces: {
        async create(createOpts) {
          const orig = await mock.api.workspaces.create(createOpts);
          return {
            ...orig,
            async setMetadata(patch) {
              const parsed = MultiRepoMetaSchema.safeParse(patch.multiRepo);
              if (parsed.success && parsed.data.repos.length > 0) {
                throw new Error("repoReady metadata write rejected");
              }
              await orig.setMetadata(patch);
            },
            async archive() {
              archiveCalls += 1;
              return orig.archive!();
            },
          };
        },
        ref: mock.api.workspaces.ref,
      },
    };

    try {
      await assert.rejects(
        () =>
          createMultiRepoWorkspace(
            rejectReadyApi,
            settings,
            {
              title: "P1-2 Ready Reject",
              slug: "p1-2-ready-reject",
              partialTolerance: true,
              repos: [
                { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/p1-2-ra" },
                { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/p1-2-rb" },
              ],
            },
            index,
          ),
        /repoReady metadata write rejected/,
      );

      assert.equal(archiveCalls, 1);
      assert.equal(mock.store.size, 0);
      assert.equal(events.some((ev) => ev.action === "created"), false);
      assert.equal(index.size, 0);
      await assert.rejects(() => fs.lstat(path.join(workspaceBaseDir, "p1-2-ready-reject")));
    } finally {
      unsubscribe();
    }
  });

  await t.test("11. P1 #5 增量回归: Retry 写 creating 后遇 metadata 瞬断失败，恢复后再次 Retry 与 Drop 均可接管恢复", async () => {
    const mock = createMockPaseoApi();
    const index = new MultiRepoIndex();
    const repoOk = await initRealGitRepo(path.join(realSandbox, "p1-5-inc-ok"));
    const repoRetry = await initRealGitRepo(path.join(realSandbox, "p1-5-inc-retry"));
    const repoDrop = await initRealGitRepo(path.join(realSandbox, "p1-5-inc-drop"));

    const holderRetry = path.join(realSandbox, "p1-5-inc-holder-retry");
    const holderDrop = path.join(realSandbox, "p1-5-inc-holder-drop");
    await runGit(repoRetry, ["worktree", "add", "-b", "feat/p1-5-r", holderRetry, "main"]);
    await runGit(repoDrop, ["worktree", "add", "-b", "feat/p1-5-d", holderDrop, "main"]);

    const created = await createMultiRepoWorkspace(
      mock.api,
      settings,
      {
        title: "P1-5 Stale Takeover",
        slug: "p1-5-stale-takeover",
        partialTolerance: true,
        repos: [
          { projectId: "p-ok", repoRoot: repoOk, alias: "svc-ok", baseBranch: "main", branch: "feat/p1-5-ok" },
          { projectId: "p-r", repoRoot: repoRetry, alias: "svc-retry", baseBranch: "main", branch: "feat/p1-5-r" },
          { projectId: "p-d", repoRoot: repoDrop, alias: "svc-drop", baseBranch: "main", branch: "feat/p1-5-d" },
        ],
      },
      index,
    );

    const retryMemberId = created.meta.pendingMembers!.find((m) => m.alias === "svc-retry")!.memberId;
    const dropMemberId = created.meta.pendingMembers!.find((m) => m.alias === "svc-drop")!.memberId;

    // 解除原分支占用，模拟随后重试写 creating 后遭遇 metadata 瞬断
    await runGit(repoRetry, ["worktree", "remove", holderRetry]);
    await runGit(repoDrop, ["worktree", "remove", holderDrop]);

    const transientOutageApi: ProvisionerPaseoApi = {
      workspaces: {
        create: mock.api.workspaces.create,
        ref(id) {
          const orig = mock.api.workspaces.ref(id);
          let setCalls = 0;
          return {
            ...orig,
            async setMetadata(patch) {
              setCalls += 1;
              if (setCalls === 1) {
                await orig.setMetadata(patch);
                return;
              }
              throw new Error("metadata transient outage");
            },
          };
        },
      },
    };

    await assert.rejects(
      () => retryPendingMember(transientOutageApi, { workspaceId: created.workspaceId, memberId: retryMemberId }, { baseDir: workspaceBaseDir, index }),
      /metadata transient outage/,
    );
    await assert.rejects(
      () => retryPendingMember(transientOutageApi, { workspaceId: created.workspaceId, memberId: dropMemberId }, { baseDir: workspaceBaseDir, index }),
      /metadata transient outage/,
    );

    // 验证两成员均已落盘为 creating 且进程活跃登记表已由 finally 释放
    const stuckMeta = MultiRepoMetaSchema.parse(mock.store.get(created.workspaceId)!.metadata.multiRepo);
    assert.equal(stuckMeta.pendingMembers?.find((m) => m.memberId === retryMemberId)?.state, "creating");
    assert.equal(stuckMeta.pendingMembers?.find((m) => m.memberId === dropMemberId)?.state, "creating");
    assert.equal(isPendingMemberActiveInProcess(created.workspaceId, retryMemberId), false);
    assert.equal(isPendingMemberActiveInProcess(created.workspaceId, dropMemberId), false);

    // 模拟已预热进程不再跑 warmup，且 drop 成员还残留一个干净受管 worktree
    const staleDropWt = path.join(created.meta.rootDir, "svc-drop");
    await runGit(repoDrop, ["worktree", "add", staleDropWt, "feat/p1-5-d"]);

    // 服务恢复后：再次 Retry 与 Drop 均可成功接管恢复
    const retried = await retryPendingMember(
      mock.api,
      { workspaceId: created.workspaceId, memberId: retryMemberId },
      { baseDir: workspaceBaseDir, index },
    );
    assert.equal(retried.added.alias, "svc-retry");
    assert.equal(retried.meta.repos.length, 2);

    const dropped = await dropPendingMember(
      mock.api,
      { workspaceId: created.workspaceId, memberId: dropMemberId },
      { baseDir: workspaceBaseDir, index },
    );
    assert.equal(dropped.meta.pendingMembers?.length ?? 0, 0);
    await assert.rejects(() => fs.lstat(staleDropWt));
    assert.equal(isPendingMemberActiveInProcess(created.workspaceId, retryMemberId), false);
  });

  await t.test("12. P1 #5a 回归: Retry 写 creating 瞬断后普通 Attach 同仓同别名成功，Drop 仅移除占位并完整保留已挂载工作树", async () => {
    const mock = createMockPaseoApi();
    const index = new MultiRepoIndex();
    const repoOk = await initRealGitRepo(path.join(realSandbox, "p1-5a-ok"));
    const repoTarget = await initRealGitRepo(path.join(realSandbox, "p1-5a-target"));

    const holderTarget = path.join(realSandbox, "p1-5a-holder");
    await runGit(repoTarget, ["worktree", "add", "-b", "feat/p1-5a", holderTarget, "main"]);

    const created = await createMultiRepoWorkspace(
      mock.api,
      settings,
      {
        title: "P1-5a Drop Guard",
        slug: "p1-5a-drop-guard",
        partialTolerance: true,
        repos: [
          { projectId: "p-ok", repoRoot: repoOk, alias: "svc-ok", baseBranch: "main", branch: "feat/p1-5a-ok" },
          { projectId: "p-target", repoRoot: repoTarget, alias: "svc-target", baseBranch: "main", branch: "feat/p1-5a" },
        ],
      },
      index,
    );

    const targetMemberId = created.meta.pendingMembers!.find((m) => m.alias === "svc-target")!.memberId;
    await runGit(repoTarget, ["worktree", "remove", holderTarget]);

    const transientOutageApi: ProvisionerPaseoApi = {
      workspaces: {
        create: mock.api.workspaces.create,
        ref(id) {
          const orig = mock.api.workspaces.ref(id);
          let setCalls = 0;
          return {
            ...orig,
            async setMetadata(patch) {
              setCalls += 1;
              if (setCalls === 1) {
                await orig.setMetadata(patch);
                return;
              }
              throw new Error("metadata transient outage");
            },
          };
        },
      },
    };

    await assert.rejects(
      () => retryPendingMember(transientOutageApi, { workspaceId: created.workspaceId, memberId: targetMemberId }, { baseDir: workspaceBaseDir, index }),
      /metadata transient outage/,
    );
    assert.equal(isPendingMemberActiveInProcess(created.workspaceId, targetMemberId), false);

    // 恢复后通过普通 attachRepo 挂载同一仓库与同一别名（旧 creating 占位仍在）
    const attached = await attachRepo(
      mock.api,
      {
        workspaceId: created.workspaceId,
        repo: {
          projectId: "p-target",
          repoRoot: repoTarget,
          alias: "svc-target",
          baseBranch: "main",
          branch: "feat/p1-5a",
        },
      },
      { baseDir: workspaceBaseDir, index },
    );
    assert.equal(attached.added.alias, "svc-target");
    assert.equal(attached.meta.pendingMembers?.length, 1);

    // Drop 滞留占位：必须移除占位，同时完好保留已挂载 RepoBinding 与磁盘 worktree 目录
    const dropped = await dropPendingMember(
      mock.api,
      { workspaceId: created.workspaceId, memberId: targetMemberId },
      { baseDir: workspaceBaseDir, index },
    );
    assert.equal(dropped.meta.pendingMembers?.length ?? 0, 0);
    const preservedBinding = dropped.meta.repos.find((r) => r.id === attached.added.id);
    assert.ok(preservedBinding, "正式挂载的 RepoBinding 必须保留");
    assert.equal((await fs.lstat(attached.added.worktreePath)).isDirectory(), true);
    await fs.access(path.join(attached.added.worktreePath, "README.md"));
    const insideWt = (await runGit(attached.added.worktreePath, ["rev-parse", "--is-inside-work-tree"])).trim();
    assert.equal(insideWt, "true");
  });

  await t.test("13. P1 #5b 回归: 滞留 creating 在列表与摘要中标 stale 且前端开放 Retry/Drop，活跃 creating 保持隐藏", async () => {
    const mock = createMockPaseoApi();
    const index = new MultiRepoIndex();
    const repoOk = await initRealGitRepo(path.join(realSandbox, "p1-5b-ok"));
    const repoTarget = await initRealGitRepo(path.join(realSandbox, "p1-5b-target"));

    const holderTarget = path.join(realSandbox, "p1-5b-holder");
    await runGit(repoTarget, ["worktree", "add", "-b", "feat/p1-5b", holderTarget, "main"]);

    const created = await createMultiRepoWorkspace(
      mock.api,
      settings,
      {
        title: "P1-5b Stale UI",
        slug: "p1-5b-stale-ui",
        partialTolerance: true,
        repos: [
          { projectId: "p-ok", repoRoot: repoOk, alias: "svc-ok", baseBranch: "main", branch: "feat/p1-5b-ok" },
          { projectId: "p-target", repoRoot: repoTarget, alias: "svc-target", baseBranch: "main", branch: "feat/p1-5b" },
        ],
      },
      index,
    );

    const targetMemberId = created.meta.pendingMembers!.find((m) => m.alias === "svc-target")!.memberId;
    await runGit(repoTarget, ["worktree", "remove", holderTarget]);

    const transientOutageApi: ProvisionerPaseoApi = {
      workspaces: {
        create: mock.api.workspaces.create,
        ref(id) {
          const orig = mock.api.workspaces.ref(id);
          let setCalls = 0;
          return {
            ...orig,
            async setMetadata(patch) {
              setCalls += 1;
              if (setCalls === 1) {
                await orig.setMetadata(patch);
                return;
              }
              throw new Error("metadata transient outage");
            },
          };
        },
      },
    };

    await assert.rejects(
      () => retryPendingMember(transientOutageApi, { workspaceId: created.workspaceId, memberId: targetMemberId }, { baseDir: workspaceBaseDir, index }),
      /metadata transient outage/,
    );

    // 1. 非本进程活跃的滞留 creating：列表与摘要均标记 stale: true（落盘 state 保持 creating 不变），前端开放 Retry/Drop
    const staleList = await listMultiRepoWorkspaces(mock.api, { workspaceIds: [created.workspaceId] }, index);
    const staleSummary = await getWorkspaceSummary(mock.api, created.workspaceId);
    const staleListMember = staleList.workspaces[0]?.meta.pendingMembers?.find((m) => m.memberId === targetMemberId);
    const staleSummaryMember = staleSummary.pendingMembers?.find((m) => m.memberId === targetMemberId);
    assert.equal(staleListMember?.state, "creating");
    assert.equal(staleListMember?.stale, true);
    assert.equal(staleSummaryMember?.state, "creating");
    assert.equal(staleSummaryMember?.stale, true);

    const persistedMeta = MultiRepoMetaSchema.parse(mock.store.get(created.workspaceId)!.metadata.multiRepo);
    assert.equal(persistedMeta.pendingMembers?.[0]?.state, "creating");
    assert.equal(persistedMeta.pendingMembers?.[0]?.stale, undefined);

    const staleDisplay = resolvePendingMemberDisplayState(staleListMember!);
    assert.deepEqual(staleDisplay, {
      canRetryOrDrop: true,
      isStale: true,
      stateText: "滞留可恢复",
      isDangerTone: true,
    });

    // 2. 本进程活跃执行中的 creating：列表与摘要不标 stale，前端隐藏 Retry/Drop
    await withActivePendingMember(created.workspaceId, targetMemberId, async () => {
      const activeList = await listMultiRepoWorkspaces(mock.api, { workspaceIds: [created.workspaceId] }, index);
      const activeSummary = await getWorkspaceSummary(mock.api, created.workspaceId);
      const activeListMember = activeList.workspaces[0]?.meta.pendingMembers?.find((m) => m.memberId === targetMemberId);
      const activeSummaryMember = activeSummary.pendingMembers?.find((m) => m.memberId === targetMemberId);
      assert.equal(activeListMember?.state, "creating");
      assert.equal(activeListMember?.stale, undefined);
      assert.equal(activeSummaryMember?.state, "creating");
      assert.equal(activeSummaryMember?.stale, undefined);

      const activeDisplay = resolvePendingMemberDisplayState(activeListMember!);
      assert.deepEqual(activeDisplay, {
        canRetryOrDrop: false,
        isStale: false,
        stateText: "创建中",
        isDangerTone: false,
      });
    });
  });
});
