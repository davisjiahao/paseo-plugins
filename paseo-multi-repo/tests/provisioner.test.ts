import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PaseoWorkspaceCreateOptions } from "@getpaseo/client";
import { MultiRepoSettingsSchema, RequirementContextSchema, type MultiRepoMeta } from "../shared/schema"; // 改动原因：引入 RequirementContextSchema；业务背景：MRA-001 T1 构造多字节满载上下文校验 AGENTS.md v2；影响范围：tests/provisioner.test.ts
import { runGit } from "../server/git-exec";
import { executeCreateWorkspaceSubmission } from "../client/wizard/create-workspace-model"; // P1-5：联调客户端提交编排器验证回滚不完整时绝不自动重试
import { isRetryableSlugOrBranchConflictError } from "../client/wizard/repo-utils"; // P1-5：校验客户端错误可重试契约
import {
  MULTI_REPO_AGENTS_FILENAME, // 改动原因：导入根目录受管引导文件名常量；业务背景：校验方案 C 受管 AGENTS.md 文件名与归档清理行为；影响范围：provisioner.test.ts
  MULTI_REPO_META_FILENAME,
  attachRepo,
  buildManagedAgentsMd, // 改动原因：导入受管 AGENTS.md 静态模板构造函数；业务背景：验证生成内容精确匹配受管版本；影响范围：provisioner.test.ts
  cleanupArchivedMultiRepo,
  createMultiRepoWorkspace,
  detachRepo,
  isUnmodifiedManagedAgentsMd, // 改动原因：导入受管 AGENTS.md 未修改校验函数；业务背景：验证 CRLF 归一化与修改检测；影响范围：provisioner.test.ts
  isUnmodifiedManagedAgentsMdFile, // 改动原因：导入 1 MiB 流式校验函数；业务背景：验证 TC-MRA001-25 有界流式校验与超限销毁流行为；影响范围：tests/provisioner.test.ts
  listBranches,
  listMultiRepoWorkspaces,
  preArchiveCheck,
  rollbackOwnedBranchAtomically, // 改动原因：引入原子 CAS 分支回滚助手（CR-P1-06）；业务背景：覆盖并发推进保护与本地跟踪配置清理；影响范围：tests/provisioner.test.ts
  type ProvisionerPaseoApi,
  type ProvisionerWorkspaceHandle,
} from "../server/provisioner";

interface MockWorkspaceRecord {
  id: string;
  directory: string | null;
  metadata: Record<string, unknown>;
}

function createMockPaseoApi(options?: { failOnCreate?: Error }): {
  api: ProvisionerPaseoApi;
  store: Map<string, MockWorkspaceRecord>;
  lastCreateOptions: () => PaseoWorkspaceCreateOptions | null;
} {
  const store = new Map<string, MockWorkspaceRecord>();
  let seq = 0;
  let capturedCreate: PaseoWorkspaceCreateOptions | null = null;

  function makeHandle(id: string): ProvisionerWorkspaceHandle {
    const rec = store.get(id);
    return {
      id,
      directory: rec?.directory ?? null,
      metadata: rec?.metadata ?? null,
      async refresh() {
        const latest = store.get(id);
        return latest ? { metadata: latest.metadata } : null;
      },
      async setMetadata(patch: Record<string, unknown>) {
        const current = store.get(id);
        if (!current) throw new Error(`Workspace ${id} not found`);
        current.metadata = { ...current.metadata, ...patch };
      },
    };
  }

  const api: ProvisionerPaseoApi = {
    workspaces: {
      async create(createOpts: PaseoWorkspaceCreateOptions) {
        capturedCreate = createOpts;
        if (options?.failOnCreate) {
          throw options.failOnCreate;
        }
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
  };

  return {
    api,
    store,
    lastCreateOptions: () => capturedCreate,
  };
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

test("provisioner 真实 Git 仓全链路集成测试", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-multi-repo-test-"));
  t.after(async () => {
    await fs.rm(sandbox, { recursive: true, force: true });
  });

  const repoA = await initRealGitRepo(path.join(sandbox, "repos/svc-a"), "main");
  const repoB = await initRealGitRepo(path.join(sandbox, "repos/svc-b"), "main");
  const repoC = await initRealGitRepo(path.join(sandbox, "repos/svc-c"), "main");
  const repoD = await initRealGitRepo(path.join(sandbox, "repos/svc-d"), "main");

  // 为 repoB 增加 develop 分支，供 unified_with_override 覆写测试使用
  await runGit(repoB, ["branch", "develop", "main"]);
  // 为 repoC 创建一个已占用分支 occupied-feat 的独立 worktree
  const preOccupiedWt = await fs.realpath(sandbox).then((r) => path.join(r, "pre-occupied-c"));
  await runGit(repoC, ["worktree", "add", "-b", "occupied-feat", preOccupiedWt, "main"]);

  const workspaceBaseDir = path.join(sandbox, "multi-workspaces");
  const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir });

  await t.test("1. listBranches 正确识别默认分支与 worktree 占用映射", async () => {
    const info = await listBranches(repoC);
    assert.equal(info.defaultBranch, "main");
    assert.ok(info.localBranches.includes("main"));
    assert.ok(info.localBranches.includes("occupied-feat"));
    assert.equal(info.occupiedByWorktrees.main, repoC);
    assert.equal(info.occupiedByWorktrees["occupied-feat"], preOccupiedWt);
  });

  await t.test("1b. listBranches 过滤 refs/remotes/origin/HEAD 符号引用（绝不返回裸 origin）", async () => { // 回归 TC-MRW001-18 发现的真实服务端远端 HEAD 泄漏缺陷
    const bareRemote = path.join(sandbox, "remote-head-check.git"); // 构造本地 bare 远端仓
    const repoWithRemoteHead = await initRealGitRepo(path.join(sandbox, "repo-with-remote-head")); // 构造带远端仓的本地仓
    await runGit(sandbox, ["init", "--bare", bareRemote]); // 初始化 bare 远端仓
    await runGit(repoWithRemoteHead, ["remote", "add", "origin", bareRemote]); // 绑定 origin 远端
    await runGit(repoWithRemoteHead, ["push", "-u", "origin", "main"]); // 推送 main 生成 refs/remotes/origin/main
    await runGit(repoWithRemoteHead, ["remote", "set-head", "origin", "main"]); // 写入 refs/remotes/origin/HEAD 符号引用（git short 名为裸 origin）

    const info = await listBranches(repoWithRemoteHead); // 查询分支列表
    assert.equal(info.defaultBranch, "main"); // 默认分支仍准确识别为 main
    assert.ok(info.remoteBranches.includes("origin/main"), "应保留真实远端分支 origin/main"); // 断言真实远端分支保留
    assert.equal(info.remoteBranches.includes("origin"), false, "严禁将 refs/remotes/origin/HEAD 的短名 origin 当作远端分支返回"); // 断言无裸 origin
    assert.equal(info.remoteBranches.includes("origin/HEAD"), false, "严禁返回 origin/HEAD 符号引用"); // 断言无 origin/HEAD
  }); // 结束远端 HEAD 过滤回归测试

  let createdWsId = "";
  let createdMeta: MultiRepoMeta;

  await t.test("2. 3 仓正常创建成功并支持 unified_with_override", async () => {
    const mock = createMockPaseoApi();
    const res = await createMultiRepoWorkspace(mock.api, settings, {
      title: "支付重构",
      slug: "pay-refactor",
      setId: "set-pay",
      repos: [
        {
          projectId: "proj-a",
          repoRoot: repoA,
          alias: "svc-a",
          baseBranch: "main",
          branch: "feat/pay-refactor",
        },
        {
          projectId: "proj-b",
          repoRoot: repoB,
          alias: "svc-b",
          baseBranch: "develop",
          branch: "feat/pay-custom-b",
        },
        {
          projectId: "proj-c",
          repoRoot: repoC,
          alias: "svc-c",
          baseBranch: "main",
          branch: "feat/pay-refactor",
        },
      ],
      initialAgent: {
        provider: "claude",
        title: "Lead",
      },
    });

    createdWsId = res.workspaceId;
    createdMeta = res.meta;
    assert.equal(res.meta.repos.length, 3);

    // 校验 3 个 sibling worktree 目录与 .multi-repo.json
    const mirrorPath = path.join(res.meta.rootDir, MULTI_REPO_META_FILENAME);
    const mirrorJson = JSON.parse(await fs.readFile(mirrorPath, "utf8")) as MultiRepoMeta;
    assert.equal(mirrorJson.slug, "pay-refactor");
    assert.equal(mirrorJson.repos.length, 3);

    for (const r of res.meta.repos) {
      const branchNow = (await runGit(r.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      assert.equal(branchNow, r.branch);
      // 确认 .multi-repo.json 位于父目录，不污染子仓 git status
      const st = await runGit(r.worktreePath, ["status", "--porcelain"]);
      assert.equal(st.trim(), "");
    }

    // 校验 Paseo workspaces.create 参数（source.kind: "directory" + metadata.multiRepo + initialAgent）
    const createPayload = mock.lastCreateOptions();
    assert.ok(createPayload);
    assert.equal(createPayload.source.kind, "directory");
    if (createPayload.source.kind === "directory") {
      assert.equal(createPayload.source.path, res.meta.rootDir);
    }
    assert.equal(createPayload.agent?.config.provider, "claude");
    assert.equal(createPayload.agent?.cwd, res.meta.rootDir);
    assert.ok(mock.store.get(createdWsId)?.metadata.multiRepo);
  });

  await t.test("3. 不变量 I1：第 2 仓因分支冲突失败时，第 1 仓自动回滚且零残留", async () => {
    const mock = createMockPaseoApi();
    const conflictSlug = "conflict-rollback";
    const expectedRootDir = path.join(workspaceBaseDir, conflictSlug);

    // repoA 使用全新分支，repoC 使用已被 preOccupiedWt 占用的 occupied-feat
    await assert.rejects(
      () =>
        createMultiRepoWorkspace(mock.api, settings, {
          title: "冲突回滚测试",
          slug: conflictSlug,
          repos: [
            {
              projectId: "proj-a",
              repoRoot: repoA,
              alias: "svc-a",
              baseBranch: "main",
              branch: "feat/should-rollback-a",
            },
            {
              projectId: "proj-c",
              repoRoot: repoC,
              alias: "svc-c",
              baseBranch: "main",
              branch: "occupied-feat",
            },
          ],
        }),
      /occupied-feat.*占用/,
    );

    // 验证父目录被彻底删除
    await assert.rejects(() => fs.access(expectedRootDir));

    // 验证 repoA worktree list 与新建分支均无残留（S2）
    const wtListA = await runGit(repoA, ["worktree", "list", "--porcelain"]);
    assert.equal(wtListA.includes("conflict-rollback"), false);
    assert.equal(wtListA.includes("should-rollback-a"), false);
    assert.equal((await runGit(repoA, ["branch", "--list", "feat/should-rollback-a"])).trim(), "");
    assert.equal(mock.store.size, 0);

    // 额外验证（TC-MRW001-22 第 2 注入点）：当 Paseo workspaces.create 自身失败时，回滚全部已建 worktree 与双分支，且既有工作区清单不受影响
    const failMock = createMockPaseoApi({ failOnCreate: new Error("daemon create failed") }); // 构造在 workspaces.create 注入故障的替身
    const existingMeta: MultiRepoMeta = { // 预置 1 条既有合法多仓工作区用于验证失败回滚不影响既有清单
      version: 1, // 元数据版本
      kind: "multi-repo", // 多仓工作区类型
      slug: "existing-kept-ws", // 既有工作区目录名
      rootDir: path.join(workspaceBaseDir, "existing-kept-ws"), // 既有工作区根目录
      repos: [], // 空子仓列表仅作元数据清单占位
      reviewedHashes: {}, // 审阅哈希映射默认空对象
    }; // 结束既有工作区元数据构造
    failMock.store.set("ws-existing-keep", { // 将既有工作区写入 store 模拟回滚前已有数据
      id: "ws-existing-keep", // 既有工作区 ID
      directory: existingMeta.rootDir, // 既有目录
      metadata: { multiRepo: existingMeta }, // 挂载标准 multiRepo 元数据
    }); // 结束既有工作区预置
    const daemonFailSlug = "daemon-fail-rollback";
    await assert.rejects(
      () =>
        createMultiRepoWorkspace(failMock.api, settings, {
          title: "Daemon失败回滚",
          slug: daemonFailSlug,
          repos: [
            {
              projectId: "proj-a",
              repoRoot: repoA,
              alias: "svc-a",
              baseBranch: "main",
              branch: "feat/daemon-fail-a",
            },
            {
              projectId: "proj-b",
              repoRoot: repoB,
              alias: "svc-b",
              baseBranch: "main",
              branch: "feat/daemon-fail-b",
            },
          ],
        }),
      /daemon create failed/,
    );
    await assert.rejects(() => fs.access(path.join(workspaceBaseDir, daemonFailSlug)));
    assert.equal((await runGit(repoA, ["worktree", "list", "--porcelain"])).includes(daemonFailSlug), false);
    assert.equal((await runGit(repoB, ["worktree", "list", "--porcelain"])).includes(daemonFailSlug), false);
    assert.equal((await runGit(repoA, ["branch", "--list", "feat/daemon-fail-a"])).trim(), "", "daemon 失败回滚后必须删除新建分支 feat/daemon-fail-a"); // 断言 repoA 新建分支彻底回滚删除
    assert.equal((await runGit(repoB, ["branch", "--list", "feat/daemon-fail-b"])).trim(), "", "daemon 失败回滚后必须删除新建分支 feat/daemon-fail-b"); // 断言 repoB 新建分支彻底回滚删除
    assert.equal(failMock.store.size, 1, "daemon 创建失败回滚不得破坏或清空既有工作区清单"); // 断言 store 仅保留原有 1 条工作区
    const keptList = await listMultiRepoWorkspaces(failMock.api); // 读取回滚后的多仓工作区清单
    assert.deepEqual(keptList.workspaces.map((item) => item.workspaceId), ["ws-existing-keep"], "回滚后既有工作区清单必须完整保留"); // 断言既有工作区 ID 完整无损
  });

  // 后续测试构造一个独立的 mock 并绑定第 2 步的 createdMeta 以便测试 attach/detach/preArchive/cleanup
  const activeMock = createMockPaseoApi();
  const seeded = await createMultiRepoWorkspace(activeMock.api, settings, {
    title: "活跃多仓",
    slug: "active-multi",
    repos: [
      { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/active-a" },
      { projectId: "proj-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/active-b" },
    ],
  });

  await t.test("4. attachRepo 与 detachRepo（含脏仓拒绝非 force 移除）", async () => {
    const attached = await attachRepo(activeMock.api, {
      workspaceId: seeded.workspaceId,
      repo: {
        projectId: "proj-d",
        repoRoot: repoD,
        alias: "svc-d",
        baseBranch: "main",
        branch: "feat/active-d",
      },
    });
    assert.equal(attached.meta.repos.length, 3);
    assert.equal((await runGit(attached.added.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), "feat/active-d");

    // 制造 untracked 脏文件后尝试非 force detach，必须被拒绝
    const dirtyFile = path.join(attached.added.worktreePath, "untracked.txt");
    await fs.writeFile(dirtyFile, "dirty\n", "utf8");

    await assert.rejects(
      () => detachRepo(activeMock.api, { workspaceId: seeded.workspaceId, repoId: attached.added.id, force: false }),
      /存在未提交改动/,
    );

    // 清理后或使用 force=true 移除成功，且 .multi-repo.json 同步更新
    const detached = await detachRepo(activeMock.api, {
      workspaceId: seeded.workspaceId,
      repoId: attached.added.id,
      force: true,
    });
    assert.equal(detached.meta.repos.length, 2);
    await assert.rejects(() => fs.access(attached.added.worktreePath));
    const mirror = JSON.parse(
      await fs.readFile(path.join(seeded.meta.rootDir, MULTI_REPO_META_FILENAME), "utf8"),
    ) as MultiRepoMeta;
    assert.equal(mirror.repos.length, 2);
  });

  await t.test("5. preArchiveCheck 准确检出 dirty / untracked / unpushed", async () => {
    const cleanCheck = await preArchiveCheck(activeMock.api, seeded.workspaceId);
    assert.equal(cleanCheck.allSafe, true);

    const wtA = seeded.meta.repos[0]!.worktreePath;
    const wtB = seeded.meta.repos[1]!.worktreePath;

    // 在 svc-a 修改已跟踪文件并新增未跟踪文件
    await fs.writeFile(path.join(wtA, "README.md"), "modified\n", "utf8");
    await fs.writeFile(path.join(wtA, "new-file.ts"), "export const x = 1;\n", "utf8");

    // 在 svc-b 产生一个相对 main 的未推送提交
    await fs.writeFile(path.join(wtB, "committed.ts"), "export const y = 2;\n", "utf8");
    await runGit(wtB, ["add", "committed.ts"]);
    await runGit(wtB, ["commit", "-m", "unpushed commit"]);

    const dirtyCheck = await preArchiveCheck(activeMock.api, seeded.workspaceId);
    assert.equal(dirtyCheck.allSafe, false);

    const checkA = dirtyCheck.repos.find((r) => r.alias === "svc-a")!;
    assert.equal(checkA.dirtyCount, 1);
    assert.equal(checkA.untrackedCount, 1);
    assert.equal(checkA.unpushedCount, 0);
    assert.equal(checkA.safeToRemove, false);

    const checkB = dirtyCheck.repos.find((r) => r.alias === "svc-b")!;
    assert.equal(checkB.dirtyCount, 0);
    assert.equal(checkB.untrackedCount, 0);
    assert.equal(checkB.unpushedCount, 1);
    assert.equal(checkB.safeToRemove, false);
  });

  await t.test("6. 不变量 I2 + S3：cleanupArchivedMultiRepo 保留 dirty 与 unpushed 现场，仅清理干净仓", async () => {
    // 非多仓工作区应原样跳过
    const ignored = await cleanupArchivedMultiRepo({ id: "normal-ws", metadata: {} });
    assert.equal(ignored.handled, false);

    // 6a. 含脏仓与未推送仓的 seeded 工作区（svc-a 脏，svc-b 工作区干净但有 unpushed commit）：
    // S3 修复后两者均必须保留现场，且保留聚合父目录与 .multi-repo.json
    const dirtyFileInA = path.join(seeded.meta.repos[0]!.worktreePath, "new-file.ts");
    const partialRes = await cleanupArchivedMultiRepo({
      id: seeded.workspaceId,
      cwd: seeded.meta.rootDir,
      metadata: activeMock.store.get(seeded.workspaceId)!.metadata,
    });
    assert.equal(partialRes.handled, true);
    assert.equal(partialRes.keptDirtyRepos.length, 2);
    assert.deepEqual(
      partialRes.keptDirtyRepos.map((r) => r.alias).sort(),
      ["svc-a", "svc-b"],
    );
    assert.equal(partialRes.removedRepos.length, 0);
    assert.equal(partialRes.removedRootDir, false);
    // 确认脏文件与未推送工作树均未被丢弃
    assert.equal(await fs.readFile(dirtyFileInA, "utf8"), "export const x = 1;\n");
    assert.ok(await fs.stat(seeded.meta.repos[1]!.worktreePath));

    // 6b. 第 2 步创建的干净工作区 createdMeta：应全部移除、prune 并清理父目录
    const cleanRes = await cleanupArchivedMultiRepo({
      id: createdWsId,
      cwd: createdMeta.rootDir,
      metadata: { multiRepo: createdMeta },
    });
    assert.equal(cleanRes.handled, true);
    assert.equal(cleanRes.keptDirtyRepos.length, 0);
    assert.equal(cleanRes.removedRepos.length, 3);
    assert.equal(cleanRes.removedRootDir, true);
    await assert.rejects(() => fs.access(createdMeta.rootDir));

    const wtListAfter = await runGit(repoA, ["worktree", "list", "--porcelain"]);
    assert.equal(wtListAfter.includes("pay-refactor"), false);
  });

  await t.test("7. listMultiRepoWorkspaces 准确筛选多仓工作区并过滤普通/损坏记录", async () => {
    const listMock = createMockPaseoApi();
    const ws1 = await createMultiRepoWorkspace(listMock.api, settings, {
      title: "多仓列表测试1",
      slug: "list-test-1",
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/list-1a" },
      ],
    });
    const ws2 = await createMultiRepoWorkspace(listMock.api, settings, {
      title: "多仓列表测试2",
      slug: "list-test-2",
      repos: [
        { projectId: "proj-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/list-2b" },
      ],
    });
    // 注入普通工作区与元数据损坏的工作区
    listMock.store.set("ws-normal", { id: "ws-normal", directory: repoC, metadata: {} });
    listMock.store.set("ws-broken", {
      id: "ws-broken",
      directory: repoD,
      metadata: { multiRepo: { kind: "multi-repo", slug: "../bad" } },
    });

    const allRes = await listMultiRepoWorkspaces(listMock.api, {});
    assert.equal(allRes.workspaces.length, 2);
    assert.deepEqual(
      allRes.workspaces.map((w) => w.workspaceId).sort(),
      [ws1.workspaceId, ws2.workspaceId].sort(),
    );

    const filteredRes = await listMultiRepoWorkspaces(listMock.api, {
      workspaceIds: [ws2.workspaceId, "ws-normal", "ws-missing"],
    });
    assert.equal(filteredRes.workspaces.length, 1);
    assert.equal(filteredRes.workspaces[0]!.workspaceId, ws2.workspaceId);
    assert.equal(filteredRes.workspaces[0]!.meta.slug, "list-test-2");

    // 清理测试创建的 worktree
    await cleanupArchivedMultiRepo({ id: ws1.workspaceId, metadata: { multiRepo: ws1.meta } });
    await cleanupArchivedMultiRepo({ id: ws2.workspaceId, metadata: { multiRepo: ws2.meta } });
  });

  await t.test("8. S2: post-checkout hook 失败时完整回滚失败仓自身（worktree 注册、目录与新建分支）", async () => {
    const repoHook = await initRealGitRepo(path.join(sandbox, "repos/svc-hook"), "main");
    const hookDir = path.join(repoHook, ".git/hooks");
    await fs.mkdir(hookDir, { recursive: true });
    const hookPath = path.join(hookDir, "post-checkout");
    await fs.writeFile(hookPath, "#!/bin/sh\nexit 1\n", "utf8");
    await fs.chmod(hookPath, 0o755);
    await runGit(repoHook, ["config", "core.hooksPath", hookDir]);

    const hookMock = createMockPaseoApi();
    const hookSlug = "hook-fail-ws";
    await assert.rejects(() =>
      createMultiRepoWorkspace(hookMock.api, settings, {
        title: "Hook失败回滚",
        slug: hookSlug,
        repos: [
          { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/hook-ok-a" },
          { projectId: "proj-hook", repoRoot: repoHook, alias: "svc-hook", baseBranch: "main", branch: "feat/hook-fail-b" },
        ],
      }),
    );

    await assert.rejects(() => fs.access(path.join(workspaceBaseDir, hookSlug)));
    assert.equal((await runGit(repoA, ["worktree", "list", "--porcelain"])).includes(hookSlug), false);
    assert.equal((await runGit(repoHook, ["worktree", "list", "--porcelain"])).includes(hookSlug), false);
    assert.equal((await runGit(repoA, ["branch", "--list", "feat/hook-ok-a"])).trim(), "");
    assert.equal((await runGit(repoHook, ["branch", "--list", "feat/hook-fail-b"])).trim(), "");
  });

  await t.test("9. T1: 双同 slug 并发创建不互删成功工作区", async () => {
    const raceMock = createMockPaseoApi();
    const raceSlug = "concurrent-same-slug";

    const [r1, r2] = await Promise.allSettled([
      createMultiRepoWorkspace(raceMock.api, settings, {
        title: "并发创建1",
        slug: raceSlug,
        repos: [
          { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/race-1" },
        ],
      }),
      createMultiRepoWorkspace(raceMock.api, settings, {
        title: "并发创建2",
        slug: raceSlug,
        repos: [
          { projectId: "proj-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/race-2" },
        ],
      }),
    ]);

    const fulfilled = [r1, r2].filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof createMultiRepoWorkspace>>> => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0]!.reason), /已存在/);

    const winner = fulfilled[0]!.value;
    // 成功方的目录、子仓 worktree 与 .multi-repo.json 必须完整留存
    await fs.access(winner.meta.rootDir);
    await fs.access(winner.meta.repos[0]!.worktreePath);
    await fs.access(path.join(winner.meta.rootDir, MULTI_REPO_META_FILENAME));

    await cleanupArchivedMultiRepo({ id: winner.workspaceId, cwd: winner.meta.rootDir, metadata: { multiRepo: winner.meta } });
  });

  await t.test("10. T2: 并发 attachRepo 串行不丢更新 + 持久化失败完整补偿", async () => {
    const repoE = await initRealGitRepo(path.join(sandbox, "repos/svc-e"), "main");
    const repoF = await initRealGitRepo(path.join(sandbox, "repos/svc-f"), "main");
    const t2Mock = createMockPaseoApi();
    const t2Ws = await createMultiRepoWorkspace(t2Mock.api, settings, {
      title: "T2串行测试",
      slug: "t2-serial-ws",
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/t2-a" },
      ],
    });

    const [a1, a2] = await Promise.all([
      attachRepo(t2Mock.api, {
        workspaceId: t2Ws.workspaceId,
        repo: { projectId: "proj-e", repoRoot: repoE, alias: "svc-e", baseBranch: "main", branch: "feat/t2-e" },
      }),
      attachRepo(t2Mock.api, {
        workspaceId: t2Ws.workspaceId,
        repo: { projectId: "proj-f", repoRoot: repoF, alias: "svc-f", baseBranch: "main", branch: "feat/t2-f" },
      }),
    ]);

    const latestMeta = t2Mock.store.get(t2Ws.workspaceId)!.metadata.multiRepo as MultiRepoMeta;
    assert.equal(latestMeta.repos.length, 3);
    assert.deepEqual(latestMeta.repos.map((r) => r.alias).sort(), ["svc-a", "svc-e", "svc-f"]);
    const mirror = JSON.parse(await fs.readFile(path.join(t2Ws.meta.rootDir, MULTI_REPO_META_FILENAME), "utf8")) as MultiRepoMeta;
    assert.equal(mirror.repos.length, 3);
    assert.ok(a1.added.id && a2.added.id);

    // 模拟 setMetadata 失败，验证 attachRepo 完整回滚 worktree 与分支
    const failingSetApi: ProvisionerPaseoApi = {
      workspaces: {
        create: t2Mock.api.workspaces.create,
        ref(id: string) {
          const orig = t2Mock.api.workspaces.ref(id);
          return {
            ...orig,
            async setMetadata() {
              throw new Error("metadata write boom");
            },
          };
        },
      },
    };
    await assert.rejects(
      () =>
        attachRepo(failingSetApi, {
          workspaceId: t2Ws.workspaceId,
          repo: { projectId: "proj-d", repoRoot: repoD, alias: "svc-d-fail", baseBranch: "main", branch: "feat/t2-d-fail" },
        }),
      /metadata write boom/,
    );
    assert.equal((await runGit(repoD, ["worktree", "list", "--porcelain"])).includes("svc-d-fail"), false);
    assert.equal((await runGit(repoD, ["branch", "--list", "feat/t2-d-fail"])).trim(), "");

    // detachRepo 在 setMetadata 失败时保持 Git worktree 与 metadata 均不被破坏
    await assert.rejects(
      () => detachRepo(failingSetApi, { workspaceId: t2Ws.workspaceId, repoId: a1.added.id, force: true }),
      /metadata write boom/,
    );
    await fs.access(a1.added.worktreePath);

    await cleanupArchivedMultiRepo({
      id: t2Ws.workspaceId,
      cwd: t2Ws.meta.rootDir,
      metadata: t2Mock.store.get(t2Ws.workspaceId)!.metadata,
    });
  });

  await t.test("11. T3: 镜像 symlink 原子替换不跟随外部写入 + 篡改路径所有权拒绝与保留现场", async () => {
    const t3Mock = createMockPaseoApi();
    const t3Ws = await createMultiRepoWorkspace(t3Mock.api, settings, {
      title: "T3所有权测试",
      slug: "t3-ownership-ws",
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/t3-a" },
      ],
    });

    const externalTarget = path.join(sandbox, "outside-secret.txt");
    await fs.writeFile(externalTarget, "ORIGINAL_SECRET\n", "utf8");
    const mirrorPath = path.join(t3Ws.meta.rootDir, MULTI_REPO_META_FILENAME);
    await fs.unlink(mirrorPath);
    await fs.symlink(externalTarget, mirrorPath);

    // attachRepo 应使用 tmp + rename 原子替换 symlink，绝不覆写外部文件
    await attachRepo(t3Mock.api, {
      workspaceId: t3Ws.workspaceId,
      repo: { projectId: "proj-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/t3-b" },
    }, { baseDir: workspaceBaseDir });

    assert.equal(await fs.readFile(externalTarget, "utf8"), "ORIGINAL_SECRET\n");
    assert.equal((await fs.lstat(mirrorPath)).isSymbolicLink(), false);

    // 篡改 worktreePath 指向外部真实目录（未注册在 repoRoot worktree 列表中），归档清理必须保留现场
    const outsideDir = path.join(sandbox, "outside-user-dir");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "keep.txt"), "important\n", "utf8");

    const currentMeta = t3Mock.store.get(t3Ws.workspaceId)!.metadata.multiRepo as MultiRepoMeta;
    const tamperedMeta: MultiRepoMeta = {
      ...currentMeta,
      repos: [
        {
          ...currentMeta.repos[0]!,
          worktreePath: outsideDir,
        },
      ],
    };
    const tamperedCleanup = await cleanupArchivedMultiRepo(
      { id: t3Ws.workspaceId, cwd: t3Ws.meta.rootDir, metadata: { multiRepo: tamperedMeta } },
      { baseDir: workspaceBaseDir },
    );
    assert.equal(tamperedCleanup.removedRepos.length, 0);
    assert.equal(tamperedCleanup.keptDirtyRepos.length, 1);
    assert.equal(tamperedCleanup.removedRootDir, false);
    assert.equal(await fs.readFile(path.join(outsideDir, "keep.txt"), "utf8"), "important\n");

    // 恢复真实元信息清理干净
    await cleanupArchivedMultiRepo(
      { id: t3Ws.workspaceId, cwd: t3Ws.meta.rootDir, metadata: { multiRepo: currentMeta } },
      { baseDir: workspaceBaseDir },
    );
  });

  await t.test("12. S3: 未知上游/base、detached HEAD 不可达提交与 .env.local ignored 文件均保留现场", async () => {
    const s3Mock = createMockPaseoApi();
    const s3Ws = await createMultiRepoWorkspace(s3Mock.api, settings, {
      title: "S3归档安全矩阵",
      slug: "s3-safety-matrix",
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/s3-unknown-base" },
        { projectId: "proj-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/s3-detached" },
        { projectId: "proj-c", repoRoot: repoC, alias: "svc-c", baseBranch: "main", branch: "feat/s3-env-ignored" },
      ],
    });

    const wtUnknown = s3Ws.meta.repos[0]!.worktreePath;
    const wtDetached = s3Ws.meta.repos[1]!.worktreePath;
    const wtIgnored = s3Ws.meta.repos[2]!.worktreePath;

    // 1) 将 svc-a 的 baseBranch 设为不存在的分支，制造 upstream/base 未知
    const metaUnknownBase: MultiRepoMeta = {
      ...s3Ws.meta,
      repos: [
        { ...s3Ws.meta.repos[0]!, baseBranch: "non-existent-base" },
        s3Ws.meta.repos[1]!,
        s3Ws.meta.repos[2]!,
      ],
    };
    await s3Mock.api.workspaces.ref(s3Ws.workspaceId).setMetadata({ multiRepo: metaUnknownBase });

    // 2) svc-b 切到 detached HEAD 并产生一个不可达提交
    await runGit(wtDetached, ["checkout", "--detach"]);
    await fs.writeFile(path.join(wtDetached, "orphan.ts"), "export const orphan = 1;\n", "utf8");
    await runGit(wtDetached, ["add", "orphan.ts"]);
    await runGit(wtDetached, ["commit", "-m", "orphan commit"]);

    // 3) svc-c 存在被 .gitignore 忽略的敏感文件 .env.local
    await fs.writeFile(path.join(wtIgnored, ".gitignore"), ".env.local\n", "utf8");
    await runGit(wtIgnored, ["add", ".gitignore"]);
    await runGit(wtIgnored, ["commit", "-m", "add gitignore"]);
    await fs.writeFile(path.join(wtIgnored, ".env.local"), "SECRET_KEY=123\n", "utf8");

    const check = await preArchiveCheck(s3Mock.api, s3Ws.workspaceId);
    assert.equal(check.allSafe, false);

    const itemA = check.repos.find((r) => r.alias === "svc-a")!;
    assert.equal(itemA.safeToRemove, false);
    assert.equal(itemA.unpushedUnknown, true);

    const itemB = check.repos.find((r) => r.alias === "svc-b")!;
    assert.equal(itemB.safeToRemove, false);
    assert.equal(itemB.detachedHead, true);
    assert.equal(itemB.unreachableCommit, true);

    const itemC = check.repos.find((r) => r.alias === "svc-c")!;
    assert.equal(itemC.safeToRemove, false);
    assert.equal(itemC.sensitiveIgnoredCount, 1);

    const cleanupRes = await cleanupArchivedMultiRepo({
      id: s3Ws.workspaceId,
      cwd: s3Ws.meta.rootDir,
      metadata: { multiRepo: metaUnknownBase },
    });
    assert.equal(cleanupRes.handled, true);
    assert.equal(cleanupRes.removedRepos.length, 0);
    assert.equal(cleanupRes.keptDirtyRepos.length, 3);
    assert.equal(cleanupRes.removedRootDir, false);
    assert.equal(await fs.readFile(path.join(wtIgnored, ".env.local"), "utf8"), "SECRET_KEY=123\n");
    await fs.access(wtUnknown);
    await fs.access(wtDetached);
  });

  await t.test("13. S2 探针: 源仓存在暂时移走的无关 worktree 注册时，创建失败回滚不得运行全局 worktree prune 误删它", async () => {
    const isolatedRepo = await initRealGitRepo(path.join(sandbox, "repos/s2-prune-probe"), "main");
    const movedWt = await fs.realpath(sandbox).then((r) => path.join(r, "unrelated-moved-wt"));
    await runGit(isolatedRepo, ["worktree", "add", "-b", "feat/unrelated-moved", movedWt, "main"]);
    // 模拟该无关 worktree 目录暂时被移走（处于 Git prunable 状态）
    await fs.rm(movedWt, { recursive: true, force: true });
    assert.equal((await runGit(isolatedRepo, ["worktree", "list", "--porcelain"])).includes("unrelated-moved-wt"), true);

    const failMock = createMockPaseoApi({ failOnCreate: new Error("daemon boom") });
    await assert.rejects(
      () =>
        createMultiRepoWorkspace(failMock.api, settings, {
          title: "S2防误删探针",
          slug: "s2-no-global-prune",
          repos: [
            { projectId: "proj-s2", repoRoot: isolatedRepo, alias: "svc-s2", baseBranch: "main", branch: "feat/s2-rollback" },
          ],
        }),
      /daemon boom/,
    );

    const wtListAfter = await runGit(isolatedRepo, ["worktree", "list", "--porcelain"]);
    assert.equal(wtListAfter.includes("s2-no-global-prune"), false);
    assert.equal((await runGit(isolatedRepo, ["branch", "--list", "feat/s2-rollback"])).trim(), "");
    // 关键断言：源仓原有暂时移走的无关注册必须完好保留
    assert.equal(wtListAfter.includes("unrelated-moved-wt"), true);
  });

  await t.test("14. T3 探针: 归档含未注册且缺失的 worktreePath 时判 ownershipValid=false 并保留无关注册", async () => {
    const t3ProbeRepo = await initRealGitRepo(path.join(sandbox, "repos/t3-missing-probe"), "main");
    const unrelatedMissingWt = await fs.realpath(sandbox).then((r) => path.join(r, "t3-unrelated-missing"));
    await runGit(t3ProbeRepo, ["worktree", "add", "-b", "feat/t3-unrelated", unrelatedMissingWt, "main"]);
    await fs.rm(unrelatedMissingWt, { recursive: true, force: true });

    const realBase = await fs.realpath(workspaceBaseDir);
    const ghostRoot = path.join(realBase, "t3-ghost-ws");
    await fs.mkdir(ghostRoot, { recursive: true });
    const ghostWt = path.join(ghostRoot, "ghost-svc");
    const ghostMeta: MultiRepoMeta = {
      version: 1,
      kind: "multi-repo",
      slug: "t3-ghost-ws",
      rootDir: ghostRoot,
      repos: [
        {
          id: "ghost-repo-1",
          projectId: "proj-ghost",
          alias: "ghost-svc",
          repoRoot: t3ProbeRepo,
          worktreePath: ghostWt,
          baseBranch: "main",
          branch: "feat/never-registered",
        },
      ],
      reviewedHashes: {},
    };

    const ghostApi: ProvisionerPaseoApi = {
      workspaces: {
        async create() {
          throw new Error("not implemented");
        },
        ref(id: string) {
          return {
            id,
            directory: ghostRoot,
            metadata: { multiRepo: ghostMeta },
            async refresh() {
              return { metadata: { multiRepo: ghostMeta } };
            },
            async setMetadata() {},
          };
        },
      },
    };

    const check = await preArchiveCheck(ghostApi, "ws-ghost", { baseDir: workspaceBaseDir });
    assert.equal(check.allSafe, false);
    assert.equal(check.repos[0]?.ownershipValid, false);
    assert.equal(check.repos[0]?.safeToRemove, false);

    const cleanupRes = await cleanupArchivedMultiRepo(
      { id: "ws-ghost", cwd: ghostRoot, metadata: { multiRepo: ghostMeta } },
      { baseDir: workspaceBaseDir },
    );
    assert.equal(cleanupRes.removedRepos.length, 0);
    assert.equal(cleanupRes.keptDirtyRepos.length, 1);
    assert.equal(cleanupRes.removedRootDir, false);
    // 源仓另一个无关注册绝未被误删
    assert.equal((await runGit(t3ProbeRepo, ["worktree", "list", "--porcelain"])).includes("t3-unrelated-missing"), true);

    // 对照校验：真正注册过但目录已手动删除的 worktree，归档仅精准清理该单条注册而不波及 t3-unrelated-missing
    const regMock = createMockPaseoApi();
    const regWs = await createMultiRepoWorkspace(regMock.api, settings, {
      title: "已注册缺失worktree清理",
      slug: "t3-registered-missing",
      repos: [
        { projectId: "proj-t3r", repoRoot: t3ProbeRepo, alias: "svc-reg", baseBranch: "main", branch: "feat/t3-reg-missing" },
      ],
    });
    await fs.rm(regWs.meta.repos[0]!.worktreePath, { recursive: true, force: true });
    const regCleanup = await cleanupArchivedMultiRepo(
      { id: regWs.workspaceId, cwd: regWs.meta.rootDir, metadata: { multiRepo: regWs.meta } },
      { baseDir: workspaceBaseDir },
    );
    assert.equal(regCleanup.removedRepos.length, 1);
    assert.equal(regCleanup.removedRootDir, true);
    const listAfterRegCleanup = await runGit(t3ProbeRepo, ["worktree", "list", "--porcelain"]);
    assert.equal(listAfterRegCleanup.includes("t3-registered-missing"), false);
    assert.equal(listAfterRegCleanup.includes("t3-unrelated-missing"), true);
  });

  await t.test("15. S3 探针: 被 .gitignore 整体忽略的目录 private/ 内 private/.env.local 必须检出并保留", async () => {
    const s3DirMock = createMockPaseoApi();
    const s3DirWs = await createMultiRepoWorkspace(s3DirMock.api, settings, {
      title: "S3整目录忽略敏感文件探针",
      slug: "s3-ignored-dir-probe",
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/s3-dir-ignored" },
      ],
    });

    const wt = s3DirWs.meta.repos[0]!.worktreePath;
    await fs.writeFile(path.join(wt, ".gitignore"), "private/\nnode_modules/\n", "utf8");
    await runGit(wt, ["add", ".gitignore"]);
    await runGit(wt, ["commit", "-m", "ignore private dir"]);
    await fs.mkdir(path.join(wt, "private"), { recursive: true });
    await fs.writeFile(path.join(wt, "private", ".env.local"), "API_SECRET=xyz\n", "utf8");
    // 可重建缓存目录内的 .env 不应阻塞或误导计数
    await fs.mkdir(path.join(wt, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(wt, "node_modules", "pkg", ".env"), "CACHE=1\n", "utf8");

    const check = await preArchiveCheck(s3DirMock.api, s3DirWs.workspaceId);
    assert.equal(check.allSafe, false);
    assert.ok((check.repos[0]?.sensitiveIgnoredCount ?? 0) >= 1);
    assert.equal(check.repos[0]?.sensitiveIgnoredCount, 1);
    assert.equal(check.repos[0]?.safeToRemove, false);

    const cleanupRes = await cleanupArchivedMultiRepo({
      id: s3DirWs.workspaceId,
      cwd: s3DirWs.meta.rootDir,
      metadata: { multiRepo: s3DirWs.meta },
    });
    assert.equal(cleanupRes.removedRepos.length, 0);
    assert.equal(cleanupRes.keptDirtyRepos.length, 1);
    assert.equal(cleanupRes.removedRootDir, false);
    assert.equal(await fs.readFile(path.join(wt, "private", ".env.local"), "utf8"), "API_SECRET=xyz\n");
  });

  await t.test("16. T2 探针: attach/detach 补偿失败保护 + cleanupArchivedMultiRepo 锁内复读最新 metadata", async () => {
    const repoT2a = await initRealGitRepo(path.join(sandbox, "repos/t2-probe-a"), "main");
    const repoT2b = await initRealGitRepo(path.join(sandbox, "repos/t2-probe-b"), "main");
    const repoT2c = await initRealGitRepo(path.join(sandbox, "repos/t2-probe-c"), "main");

    const baseMock = createMockPaseoApi();
    const ws = await createMultiRepoWorkspace(baseMock.api, settings, {
      title: "T2双故障与复读探针",
      slug: "t2-double-fault-ws",
      repos: [
        { projectId: "proj-t2a", repoRoot: repoT2a, alias: "svc-a", baseBranch: "main", branch: "feat/t2-p-a" },
      ],
    });

    // 1) attachRepo: 首次 setMetadata 成功（此时将 rootDir 改为只读使随后的镜像写入失败），且第二次补偿 setMetadata 同样失败
    let setCalls = 0;
    const attachDoubleFailApi: ProvisionerPaseoApi = {
      workspaces: {
        create: baseMock.api.workspaces.create,
        ref(id: string) {
          const orig = baseMock.api.workspaces.ref(id);
          return {
            ...orig,
            async setMetadata(patch: Record<string, unknown>) {
              setCalls++;
              if (setCalls === 1) {
                await orig.setMetadata(patch);
                await fs.chmod(ws.meta.rootDir, 0o555);
                return;
              }
              throw new Error("compensation setMetadata failed");
            },
          };
        },
      },
    };

    try {
      await assert.rejects(
        () =>
          attachRepo(attachDoubleFailApi, {
            workspaceId: ws.workspaceId,
            repo: { projectId: "proj-t2b", repoRoot: repoT2b, alias: "svc-b", baseBranch: "main", branch: "feat/t2-p-b" },
          }),
        /compensation setMetadata failed/,
      );
    } finally {
      await fs.chmod(ws.meta.rootDir, 0o755);
    }

    // 远端 metadata 仍保留了 svc-b 绑定，因此新建 Git worktree 必须保留不得删除
    const metaAfterAttachFail = baseMock.store.get(ws.workspaceId)!.metadata.multiRepo as MultiRepoMeta;
    assert.equal(metaAfterAttachFail.repos.length, 2);
    const keptAttachWt = metaAfterAttachFail.repos.find((r) => r.alias === "svc-b")!.worktreePath;
    await fs.access(keptAttachWt);
    assert.equal((await runGit(repoT2b, ["worktree", "list", "--porcelain"])).includes("svc-b"), true);
    // 补齐镜像以便继续测试 detachRepo
    await fs.writeFile(path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME), `${JSON.stringify(metaAfterAttachFail, null, 2)}\n`, "utf8");

    // 2) detachRepo: 首次 setMetadata 成功、镜像写失败且补偿 setMetadata 失败时，严禁吞掉补偿错误
    let detachSetCalls = 0;
    const detachDoubleFailApi: ProvisionerPaseoApi = {
      workspaces: {
        create: baseMock.api.workspaces.create,
        ref(id: string) {
          const orig = baseMock.api.workspaces.ref(id);
          return {
            ...orig,
            async setMetadata(patch: Record<string, unknown>) {
              detachSetCalls++;
              if (detachSetCalls === 1) {
                await orig.setMetadata(patch);
                await fs.chmod(ws.meta.rootDir, 0o555);
                return;
              }
              throw new Error("detach compensation boom");
            },
          };
        },
      },
    };
    try {
      await assert.rejects(
        () =>
          detachRepo(detachDoubleFailApi, {
            workspaceId: ws.workspaceId,
            repoId: metaAfterAttachFail.repos[1]!.id,
            force: true,
          }),
        /detach compensation boom/,
      );
    } finally {
      await fs.chmod(ws.meta.rootDir, 0o755);
    }
    // 恢复 metadata 供下面归档复读测试
    await baseMock.api.workspaces.ref(ws.workspaceId).setMetadata({ multiRepo: metaAfterAttachFail });
    await fs.writeFile(path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME), `${JSON.stringify(metaAfterAttachFail, null, 2)}\n`, "utf8");

    // 3) cleanupArchivedMultiRepo 传入旧快照（只有 1 仓），锁内通过 paseo.refresh() 复读最新 3 仓并全部清理
    const staleSnapshot: MultiRepoMeta = {
      ...metaAfterAttachFail,
      repos: [metaAfterAttachFail.repos[0]!],
    };
    await attachRepo(baseMock.api, {
      workspaceId: ws.workspaceId,
      repo: { projectId: "proj-t2c", repoRoot: repoT2c, alias: "svc-c", baseBranch: "main", branch: "feat/t2-p-c" },
    });
    const cleanupFresh = await cleanupArchivedMultiRepo(
      { id: ws.workspaceId, cwd: ws.meta.rootDir, metadata: { multiRepo: staleSnapshot } },
      { baseDir: workspaceBaseDir, paseo: baseMock.api },
    );
    assert.equal(cleanupFresh.handled, true);
    assert.equal(cleanupFresh.removedRepos.length, 3);
    assert.equal(cleanupFresh.removedRootDir, true);
    await assert.rejects(() => fs.access(ws.meta.rootDir));
  });

  await t.test("17. P1-5 回归: 多仓第二仓分支冲突且第一仓回滚清理失败时抛 [ROLLBACK_INCOMPLETE] 且客户端零自动重试", async () => { // 覆盖 CR P1-5 阻塞项
    const repoP15A = await initRealGitRepo(path.join(sandbox, "repos/p15-a"), "main"); // 第一仓：先成功创建 worktree 与新分支，随后 post-checkout 锁定 worktrees 目录制造回滚清理失败
    const repoP15B = await initRealGitRepo(path.join(sandbox, "repos/p15-b"), "main"); // 第二仓：预占用目标分支触发分支冲突
    const conflictBranch = "feat/ws-1130-p15a"; // 故意与自动命名同格式的目标分支

    // 在 repoP15B 预建一个占用 conflictBranch 的独立 worktree，制造第二仓分支冲突
    const holderWtB = path.join(sandbox, "p15-holder-b"); // 占用者目录
    await runGit(repoP15B, ["worktree", "add", "-b", conflictBranch, holderWtB, "main"]); // 预占用分支

    // 为 repoP15A 写入 post-checkout hook：在第一仓 worktree 创建完成收尾时将 .git/worktrees 置为只读并退出 0，使回滚删除 admin 注册必然失败
    const hookDir = path.join(repoP15A, ".git/hooks"); // hook 目录
    await fs.mkdir(hookDir, { recursive: true }); // 确保目录存在
    const wtAdminDir = path.join(repoP15A, ".git/worktrees"); // 第一仓 worktree admin 目录
    const hookPath = path.join(hookDir, "post-checkout"); // post-checkout 脚本路径
    await fs.writeFile(hookPath, `#!/bin/sh\nchmod 555 "${wtAdminDir}"\nexit 0\n`, "utf8"); // 锁定 admin 目录使回滚清理必然失败
    await fs.chmod(hookPath, 0o755); // 赋予执行权限
    await runGit(repoP15A, ["config", "core.hooksPath", hookDir]); // 启用自定义 hook

    const mockApi = createMockPaseoApi(); // 构造隔离 Paseo API
    let createCalls = 0; // 统计客户端发起的总创建请求次数
    let capturedServerError: unknown = null; // 捕获服务端真实抛出的错误

    try { // 通过客户端提交编排器直连真实 createMultiRepoWorkspace，验证全链路绝不自动重试
      const res = await executeCreateWorkspaceSubmission({ // 执行多仓自动命名提交流
        hostId: "host-local", // 主机 ID
        form: { // 构造未手动编辑 slug/branch 的多仓自动命名表单（原本满足自动重试资格）
          selectedRepos: [ // 双仓清单
            { projectId: "proj-p15a", repoRoot: repoP15A, displayName: "p15-a", alias: "p15-a", baseBranchOverride: "main", branchOverride: null },
            { projectId: "proj-p15b", repoRoot: repoP15B, displayName: "p15-b", alias: "p15-b", baseBranchOverride: "main", branchOverride: null },
          ], // 结束双仓
          singleIsolationMode: "branch-off", // 默认模式
          checkoutBranch: "", // 非检出
          title: "", // 留空自动命名
          autoSlug: "ws-1130-p15a", // 命中 repoP15B 已占用分支 feat/ws-1130-p15a
          slug: "", // 自动 slug
          slugEdited: false, // 未手改 slug
          unifiedBranch: "", // 自动分支
          branchEdited: false, // 未手改分支
          advancedExpanded: false, // 折叠态
          saveAsSet: false, // 不保存模板
          newSetName: "", // 空
        }, // 结束表单
        branchStates: { // 模拟并发竞态：客户端缓存尚未感知 repoP15B 的占用
          [repoP15A]: { isLoading: false, data: { defaultBranch: "main", localBranches: ["main"], remoteBranches: [], occupiedByWorktrees: {} } },
          [repoP15B]: { isLoading: false, data: { defaultBranch: "main", localBranches: ["main"], remoteBranches: [], occupiedByWorktrees: {} } },
        }, // 结束分支状态
        deps: { // 注入真实服务端 createMultiRepoWorkspace
          findProjectRefById: () => undefined, // 占位
          openWorkspace: async () => ({ id: "unused" }), // 占位
          createSingleWorkspaceByRef: async () => ({ id: "unused" }), // 占位
          createSingleWorkspaceDirect: async () => ({ id: "unused" }), // 占位
          createMultiWorkspace: async (input) => { // 统计调用次数并委托真实服务端实现
            createCalls += 1; // 记录每一次创建请求
            try { // 执行真实服务端事务
              return await createMultiRepoWorkspace(mockApi.api, settings, input); // 调用真实多仓创建
            } catch (err) { // 捕获并保留服务端错误供断言
              capturedServerError = err; // 保存错误对象
              throw err; // 原样抛回给客户端提交编排器
            } // 结束捕获
          }, // 结束多仓回调
        }, // 结束依赖
      }); // 结束客户端提交

      assert.equal(res.ok, false); // 提交必须失败
      assert.equal(createCalls, 1, "回滚不完整时客户端总创建请求数必须严格为 1，严禁自动换名重试"); // 核心断言：零重试
      assert.equal(res.retryCount, 0); // 重试计数必须为 0
      const errMsg = capturedServerError instanceof Error ? capturedServerError.message : String(capturedServerError); // 提取服务端原始错误
      assert.equal(errMsg.includes("[ROLLBACK_INCOMPLETE]"), true, `服务端错误必须含 [ROLLBACK_INCOMPLETE]，实际：${errMsg}`); // 断言明确不可重试标记
      assert.equal(errMsg.includes("[BRANCH_CONFLICT]"), false, "回滚不完整错误绝不可包含 [BRANCH_CONFLICT]"); // 绝不含分支冲突重试标记
      assert.equal(errMsg.includes("[SLUG_CONFLICT]"), false, "回滚不完整错误绝不可包含 [SLUG_CONFLICT]"); // 绝不含目录冲突重试标记
      assert.equal(isRetryableSlugOrBranchConflictError(capturedServerError), false); // 客户端契约判定必须返回 false
    } finally { // 恢复 .git/worktrees 权限以便测试框架与清理器正常删除沙箱
      await fs.chmod(wtAdminDir, 0o755).catch(() => {}); // 恢复目录写权限
    } // 结束权限恢复
  }); // 结束 P1-5 回归测试

  await t.test("18. P1-5 回归: 第一仓新建分支提交前移且第二仓分支冲突时，保留已前移分支并抛 [ROLLBACK_INCOMPLETE] 且客户端零重试", async () => { // 覆盖 CR R2 P1-5 分支前移保留场景
    const repoAdvA = await initRealGitRepo(path.join(sandbox, "repos/p15-adv-a"), "main"); // 第一仓：在 post-checkout 自动产生新提交使新建分支前移
    const repoAdvB = await initRealGitRepo(path.join(sandbox, "repos/p15-adv-b"), "main"); // 第二仓：预占用目标分支触发第二仓分支冲突
    const conflictBranch = "feat/ws-1130-p15b"; // 与自动命名格式一致的目标分支名
    const baseShaA = (await runGit(repoAdvA, ["rev-parse", "--verify", "refs/heads/main"])).trim(); // 记录第一仓创建前的 main 基线 SHA

    // 在第二仓预占用目标分支，确保第一仓成功创建并前移后第二仓必然冲突失败
    const holderWtAdvB = path.join(sandbox, "p15-adv-holder-b"); // 第二仓预占用 worktree 路径
    await runGit(repoAdvB, ["worktree", "add", "-b", conflictBranch, holderWtAdvB, "main"]); // 预占用目标分支

    // 为第一仓安装 post-checkout hook：建好 worktree 后在新建分支上创建一条空提交，使 currentSha !== baseCommitSha
    const hookDir = path.join(repoAdvA, ".git/hooks"); // 第一仓 hook 目录
    await fs.mkdir(hookDir, { recursive: true }); // 确保 hook 目录存在
    const hookPath = path.join(hookDir, "post-checkout"); // post-checkout hook 脚本路径
    await fs.writeFile( // 写入在新建分支产生额外提交的真实 Git hook
      hookPath, // 脚本路径
      '#!/bin/sh\ngit -c user.name="Test User" -c user.email="test@example.com" commit --allow-empty -m "post-checkout advance" >/dev/null 2>&1\nexit 0\n', // 产生新提交并成功退出
      "utf8", // 编码
    ); // 结束脚本写入
    await fs.chmod(hookPath, 0o755); // 赋予可执行权限
    await runGit(repoAdvA, ["config", "core.hooksPath", hookDir]); // 启用第一仓自定义 hooksPath

    const mockApi = createMockPaseoApi(); // 构造隔离 Paseo API
    let createCalls = 0; // 统计客户端发起的总创建请求次数
    let capturedServerError: unknown = null; // 捕获服务端真实抛出的错误对象

    const res = await executeCreateWorkspaceSubmission({ // 通过生产提交流直连真实 createMultiRepoWorkspace
      hostId: "host-local", // 主机 ID
      form: { // 构造未手改 slug/branch 的全自动多仓表单（原本具备自动换名重试资格）
        selectedRepos: [ // 双仓清单
          { projectId: "proj-p15-adva", repoRoot: repoAdvA, displayName: "p15-adv-a", alias: "p15-adv-a", baseBranchOverride: "main", branchOverride: null },
          { projectId: "proj-p15-advb", repoRoot: repoAdvB, displayName: "p15-adv-b", alias: "p15-adv-b", baseBranchOverride: "main", branchOverride: null },
        ], // 结束双仓清单
        singleIsolationMode: "branch-off", // 默认模式
        checkoutBranch: "", // 非检出
        title: "", // 自动标题
        autoSlug: "ws-1130-p15b", // 对应分支 feat/ws-1130-p15b 命中第二仓预占用
        slug: "", // 自动 slug
        slugEdited: false, // 未手改 slug
        unifiedBranch: "", // 自动分支
        branchEdited: false, // 未手改分支
        advancedExpanded: false, // 折叠高级设置
        saveAsSet: false, // 不保存模板
        newSetName: "", // 空模板名
      }, // 结束表单
      branchStates: { // 模拟并发竞态：客户端缓存尚未感知第二仓占用
        [repoAdvA]: { isLoading: false, data: { defaultBranch: "main", localBranches: ["main"], remoteBranches: [], occupiedByWorktrees: {} } },
        [repoAdvB]: { isLoading: false, data: { defaultBranch: "main", localBranches: ["main"], remoteBranches: [], occupiedByWorktrees: {} } },
      }, // 结束分支状态
      deps: { // 注入真实服务端 createMultiRepoWorkspace
        findProjectRefById: () => undefined, // 占位
        openWorkspace: async () => ({ id: "unused" }), // 占位
        createSingleWorkspaceByRef: async () => ({ id: "unused" }), // 占位
        createSingleWorkspaceDirect: async () => ({ id: "unused" }), // 占位
        createMultiWorkspace: async (input) => { // 记录请求数并委托真实服务端创建事务
          createCalls += 1; // 递增客户端请求计数
          try { // 执行真实多仓创建
            return await createMultiRepoWorkspace(mockApi.api, settings, input); // 调用真实服务端事务
          } catch (err) { // 捕获服务端错误供断言
            capturedServerError = err; // 保存错误对象
            throw err; // 抛回客户端提交编排器
          } // 结束异常捕获
        }, // 结束多仓回调
      }, // 结束依赖注入
    }); // 结束提交流调用

    // 1. 验证第一仓已产生新提交的原新建分支仍被安全保留，且其 SHA 已偏离创建基线
    const preservedShaA = (
      await runGit(repoAdvA, ["rev-parse", "--verify", `refs/heads/${conflictBranch}`])
    ).trim(); // 读取回滚后第一仓原新建分支 SHA（若被误删此处将直接抛错）
    assert.notEqual(preservedShaA, baseShaA, "第一仓原新建分支必须保留且提交 SHA 已偏离基线"); // 断言已前移且未被回滚误删

    // 2. 验证服务端返回不可重试 [ROLLBACK_INCOMPLETE] 且绝不残留 [BRANCH_CONFLICT]/[SLUG_CONFLICT]
    const errMsg = capturedServerError instanceof Error ? capturedServerError.message : String(capturedServerError); // 提取服务端错误全文
    assert.equal(errMsg.includes("[ROLLBACK_INCOMPLETE]"), true, `服务端错误必须含 [ROLLBACK_INCOMPLETE]，实际：${errMsg}`); // 断言不可重试标记
    assert.equal(errMsg.includes("[BRANCH_CONFLICT]"), false, "回滚不完整错误全文绝不可残留 [BRANCH_CONFLICT]"); // 绝不含分支冲突标记
    assert.equal(errMsg.includes("[SLUG_CONFLICT]"), false, "回滚不完整错误全文绝不可残留 [SLUG_CONFLICT]"); // 绝不含目录冲突标记
    assert.equal(isRetryableSlugOrBranchConflictError(capturedServerError), false); // 客户端契约判定必须拒绝重试

    // 3. 验证客户端总创建请求数严格为 1、重试 0 次、向导返回失败
    assert.equal(createCalls, 1, "保留已前移分支后客户端总创建请求数必须严格为 1"); // 零自动重试
    assert.equal(res.retryCount, 0); // 重试次数为 0
    assert.equal(res.ok, false); // 向导必须返回失败
  }); // 结束 CR R2 P1-5 分支前移保留回归测试

  // 改动原因：新增多仓规则引导（方案 C）TDD 用例 19；业务背景：验证创建工作区时生成角色中立的受管 AGENTS.md、绝不生成 CLAUDE.md、不污染子仓 git status、拦截保留别名且 attach/detach 不覆写 AGENTS.md；影响范围：server/provisioner.ts
  await t.test("19. 根目录受管 AGENTS.md 生成、不生成 CLAUDE.md、保留别名拒绝与 attach/detach 不重写", async () => {
    assert.equal(MULTI_REPO_AGENTS_FILENAME, "AGENTS.md"); // 断言受管引导文件名常量固定为 AGENTS.md

    const guideMock = createMockPaseoApi(); // 构造隔离的 Paseo API 替身
    const created = await createMultiRepoWorkspace(guideMock.api, settings, {
      title: "受管AGENTS引导测试", // 工作区标题
      slug: "agents-guide-create", // 工作区 slug
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/agents-guide-a" }, // 子仓 A
        { projectId: "proj-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/agents-guide-b" }, // 子仓 B
      ], // 双仓配置
    }); // 创建多仓工作区

    const agentsPath = path.join(created.meta.rootDir, MULTI_REPO_AGENTS_FILENAME); // 聚合根目录 AGENTS.md 绝对路径
    const claudePath = path.join(created.meta.rootDir, "CLAUDE.md"); // 聚合根目录 CLAUDE.md 路径（严禁生成）
    const agentsContent = await fs.readFile(agentsPath, "utf8"); // 读取生成的 AGENTS.md 全文

    assert.equal(agentsContent, buildManagedAgentsMd()); // 断言落盘内容与受管模板逐字一致且末尾含单个换行
    assert.equal(agentsContent.endsWith("\n") && !agentsContent.endsWith("\n\n"), true); // 断言文件末尾恰好保留单个 \n
    assert.equal(agentsContent.includes("<!-- paseo-multi-repo:managed v1 -->"), true); // 断言包含受管版本标识注释
    assert.equal(agentsContent.includes("multi_repo_spawn_service_agent"), false); // 断言角色中立，不含 Lead 专属派发指令
    assert.equal(agentsContent.includes("[Multi-Repo Lead]"), false); // 断言不含 Lead 专属角色头
    assert.equal(isUnmodifiedManagedAgentsMd(agentsContent), true); // 断言原版 LF 内容匹配受管版本
    assert.equal(isUnmodifiedManagedAgentsMd(agentsContent.replace(/\n/g, "\r\n")), true); // 断言 CRLF 归一化后仍匹配受管版本
    assert.equal(isUnmodifiedManagedAgentsMd(`${agentsContent}\n用户补充规范\n`), false); // 断言用户修改后判定为非受管原版
    await assert.rejects(() => fs.access(claudePath)); // 断言聚合根目录绝不生成 CLAUDE.md

    for (const repo of created.meta.repos) { // 逐一校验各子仓 git status 干净
      const statusOut = await runGit(repo.worktreePath, ["status", "--porcelain"]); // 查询子仓工作树状态
      assert.equal(statusOut.trim(), "", `子仓 ${repo.alias} 不应被聚合根 AGENTS.md 污染`); // 断言零污染
    } // 结束子仓状态校验

    // 改动原因：校验 createMultiRepoWorkspace 拦截保留根文件名别名（大小写不敏感）；业务背景：防止子仓目录名与 .multi-repo.json / AGENTS.md 冲突；影响范围：createMultiRepoWorkspace
    for (const reservedAlias of ["AGENTS.md", "agents.md"]) { // 遍历大小写变体
      await assert.rejects(
        () =>
          createMultiRepoWorkspace(guideMock.api, settings, {
            title: `保留别名拒绝-${reservedAlias}`, // 标题
            slug: `reserved-create-${reservedAlias.replace(/[^a-z0-9]/gi, "").toLowerCase()}`, // 唯一 slug
            repos: [
              { projectId: "proj-c", repoRoot: repoC, alias: reservedAlias, baseBranch: "main", branch: `feat/res-${reservedAlias}` }, // 命中保留名的子仓
            ], // 单仓配置
          }),
        /保留文件冲突/, // 断言抛出清晰中文保留文件冲突错误
      ); // 结束断言
    } // 结束 AGENTS.md 保留名循环
    await assert.rejects( // 断言 .multi-repo.json 同样在创建时被拒绝
      () =>
        createMultiRepoWorkspace(guideMock.api, settings, {
          title: "保留别名拒绝-meta", // 标题
          slug: "reserved-create-meta", // slug
          repos: [
            { projectId: "proj-c", repoRoot: repoC, alias: ".multi-repo.json", baseBranch: "main", branch: "feat/res-meta" }, // 命中保留元数据文件名
          ], // 单仓配置
        }),
    ); // 结束 .multi-repo.json 拒绝断言

    // 改动原因：校验 attachRepo 同样拦截保留根文件名别名；业务背景：防止运行期追加子仓撞名覆盖根文件；影响范围：attachRepo
    for (const reservedAlias of ["AGENTS.md", "agents.md"]) { // 遍历大小写变体
      await assert.rejects(
        () =>
          attachRepo(guideMock.api, {
            workspaceId: created.workspaceId, // 目标工作区 ID
            repo: { projectId: "proj-d", repoRoot: repoD, alias: reservedAlias, baseBranch: "main", branch: `feat/attach-res-${reservedAlias}` }, // 命中保留别名
          }),
        /保留文件冲突/, // 断言抛出保留文件冲突错误
      ); // 结束断言
    } // 结束 attachRepo AGENTS.md 保留名循环
    await assert.rejects( // 断言 attachRepo 同样拒绝 .multi-repo.json
      () =>
        attachRepo(guideMock.api, {
          workspaceId: created.workspaceId, // 目标工作区 ID
          repo: { projectId: "proj-d", repoRoot: repoD, alias: ".multi-repo.json", baseBranch: "main", branch: "feat/attach-res-meta" }, // 命中保留元数据文件名
        }),
    ); // 结束 attachRepo .multi-repo.json 拒绝断言

    // 改动原因：验证 attachRepo 与 detachRepo 不重写 AGENTS.md；业务背景：保证静态模板生成后由用户自由维护，运行期拓扑变更不覆盖用户内容；影响范围：attachRepo / detachRepo
    const customAgentsContent = `${agentsContent}\n<!-- custom user note -->\n`; // 写入用户自定义补充内容
    await fs.writeFile(agentsPath, customAgentsContent, "utf8"); // 模拟用户编辑 AGENTS.md
    const attachedD = await attachRepo(guideMock.api, {
      workspaceId: created.workspaceId, // 目标工作区
      repo: { projectId: "proj-d", repoRoot: repoD, alias: "svc-d", baseBranch: "main", branch: "feat/agents-guide-d" }, // 追加合法子仓
    }); // 执行 attachRepo
    assert.equal(await fs.readFile(agentsPath, "utf8"), customAgentsContent); // 断言 attachRepo 未重写 AGENTS.md
    await detachRepo(guideMock.api, { workspaceId: created.workspaceId, repoId: attachedD.added.id, force: true }); // 执行 detachRepo
    assert.equal(await fs.readFile(agentsPath, "utf8"), customAgentsContent); // 断言 detachRepo 未重写 AGENTS.md

    // 恢复原版内容以便干净归档清理本次测试工作区
    await fs.writeFile(agentsPath, agentsContent, "utf8"); // 恢复未修改原版受管模板
    const cleaned = await cleanupArchivedMultiRepo({
      id: created.workspaceId, // 工作区 ID
      cwd: created.meta.rootDir, // 根目录
      metadata: guideMock.store.get(created.workspaceId)!.metadata, // 最新元数据
    }); // 归档清理
    assert.equal(cleaned.removedRootDir, true); // 断言测试工作区清理干净
  }); // 结束用例 19

  // 改动原因：新增多仓规则引导（方案 C）TDD 用例 20；业务背景：验证写完 .multi-repo.json 与 AGENTS.md 后若 paseo.workspaces.create 失败，回滚必须清空全部受管根文件并移除空 rootDir；影响范围：createMultiRepoWorkspace / rollbackWorktrees
  await t.test("20. 创建失败回滚：paseo.workspaces.create 失败时 .multi-repo.json 与 AGENTS.md 均被清理且 rootDir 零残留", async () => {
    const failMock = createMockPaseoApi({ failOnCreate: new Error("daemon create failed after agents.md") }); // 注入创建工作区失败故障
    const slug = "agents-rollback-zero-residue"; // 测试 slug
    const expectedRootDir = path.join(workspaceBaseDir, slug); // 预期聚合根目录路径

    await assert.rejects(
      () =>
        createMultiRepoWorkspace(failMock.api, settings, {
          title: "受管根文件回滚测试", // 标题
          slug, // slug
          repos: [
            { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/agents-rb-a" }, // 子仓 A
          ], // 单仓配置
        }),
      /daemon create failed after agents\.md/, // 断言上抛原始创建失败错误
    ); // 结束失败断言

    await assert.rejects(() => fs.access(path.join(expectedRootDir, MULTI_REPO_META_FILENAME))); // 断言 .multi-repo.json 已被清理
    await assert.rejects(() => fs.access(path.join(expectedRootDir, MULTI_REPO_AGENTS_FILENAME))); // 断言 AGENTS.md 已被清理
    await assert.rejects(() => fs.access(expectedRootDir)); // 断言聚合根目录被彻底删除零残留
    assert.equal((await runGit(repoA, ["worktree", "list", "--porcelain"])).includes(slug), false); // 断言子仓 worktree 注册零残留
    assert.equal((await runGit(repoA, ["branch", "--list", "feat/agents-rb-a"])).trim(), ""); // 断言新建分支已回滚删除
  }); // 结束用例 20

  // 改动原因：新增多仓规则引导（方案 C）TDD 用例 21；业务背景：验证归档清理针对 AGENTS.md 的四类安全场景（未修改删空/用户修改保留/symlink 绝不删外部目标/历史旧目录无 AGENTS.md 删空）；影响范围：cleanupArchivedMultiRepo
  await t.test("21. 归档清理 AGENTS.md 安全矩阵：未修改删空、用户修改保留、symlink 保护外部文件、历史旧目录无 AGENTS.md 正常删空", async () => {
    // 21a. 未修改 AGENTS.md：自动 unlink 并删空 rootDir
    const mockUnmodified = createMockPaseoApi(); // 隔离 mock
    const wsUnmodified = await createMultiRepoWorkspace(mockUnmodified.api, settings, {
      title: "归档未修改AGENTS", // 标题
      slug: "archive-agents-unmodified", // slug
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/arch-ag-unmod" }, // 子仓 A
      ], // 单仓配置
    }); // 创建工作区
    const resUnmodified = await cleanupArchivedMultiRepo({
      id: wsUnmodified.workspaceId, // 工作区 ID
      cwd: wsUnmodified.meta.rootDir, // 根目录
      metadata: { multiRepo: wsUnmodified.meta }, // 元数据
    }); // 执行归档清理
    assert.equal(resUnmodified.keptDirtyRepos.length, 0); // 断言无脏仓保留
    assert.equal(resUnmodified.removedRootDir, true); // 断言未修改受管 AGENTS.md 已被删除且空根目录已移除
    await assert.rejects(() => fs.access(wsUnmodified.meta.rootDir)); // 断言根目录物理不存在

    // 21b. 用户修改过 AGENTS.md：保留用户修改内容与根目录
    const mockModified = createMockPaseoApi(); // 隔离 mock
    const wsModified = await createMultiRepoWorkspace(mockModified.api, settings, {
      title: "归档用户修改AGENTS", // 标题
      slug: "archive-agents-modified", // slug
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/arch-ag-mod" }, // 子仓 A
      ], // 单仓配置
    }); // 创建工作区
    const modifiedAgentsPath = path.join(wsModified.meta.rootDir, MULTI_REPO_AGENTS_FILENAME); // AGENTS.md 路径
    const editedContent = `${await fs.readFile(modifiedAgentsPath, "utf8")}\n## 团队补充约束\n请保留本文件。\n`; // 模拟用户手改
    await fs.writeFile(modifiedAgentsPath, editedContent, "utf8"); // 写入用户修改版本
    const resModified = await cleanupArchivedMultiRepo({
      id: wsModified.workspaceId, // 工作区 ID
      cwd: wsModified.meta.rootDir, // 根目录
      metadata: { multiRepo: wsModified.meta }, // 元数据
    }); // 执行归档清理
    assert.equal(resModified.keptDirtyRepos.length, 0); // 断言干净子仓已正常移除
    assert.equal(resModified.removedRootDir, false); // 断言因保留用户修改的 AGENTS.md 而保留根目录
    assert.equal(await fs.readFile(modifiedAgentsPath, "utf8"), editedContent); // 断言用户修改内容完整保留

    // 21c. AGENTS.md 被替换为 symlink 指向外部文件：绝不删除外部目标文件并保留根目录
    const mockSymlink = createMockPaseoApi(); // 隔离 mock
    const wsSymlink = await createMultiRepoWorkspace(mockSymlink.api, settings, {
      title: "归档symlink-AGENTS", // 标题
      slug: "archive-agents-symlink", // slug
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/arch-ag-sym" }, // 子仓 A
      ], // 单仓配置
    }); // 创建工作区
    const externalAgentsTarget = path.join(sandbox, "outside-agents-target.md"); // 沙箱内但在工作区外的敏感目标文件
    await fs.writeFile(externalAgentsTarget, buildManagedAgentsMd(), "utf8"); // 即使外部文件内容与模板一致也绝不可被删除
    const symlinkAgentsPath = path.join(wsSymlink.meta.rootDir, MULTI_REPO_AGENTS_FILENAME); // 根目录 AGENTS.md 路径
    await fs.unlink(symlinkAgentsPath); // 移除原始常规文件
    await fs.symlink(externalAgentsTarget, symlinkAgentsPath); // 替换为指向外部文件的符号链接
    const resSymlink = await cleanupArchivedMultiRepo({
      id: wsSymlink.workspaceId, // 工作区 ID
      cwd: wsSymlink.meta.rootDir, // 根目录
      metadata: { multiRepo: wsSymlink.meta }, // 元数据
    }); // 执行归档清理
    assert.equal(resSymlink.keptDirtyRepos.length, 0); // 断言干净子仓已移除
    assert.equal(resSymlink.removedRootDir, false); // 断言遇到 symlink 保留根目录
    assert.equal((await fs.lstat(symlinkAgentsPath)).isSymbolicLink(), true); // 断言符号链接本身未被 unlink
    assert.equal(await fs.readFile(externalAgentsTarget, "utf8"), buildManagedAgentsMd()); // 断言外部目标文件完好无损

    // 21d. 历史旧目录无 AGENTS.md：正常删空根目录
    const mockLegacy = createMockPaseoApi(); // 隔离 mock
    const wsLegacy = await createMultiRepoWorkspace(mockLegacy.api, settings, {
      title: "归档历史旧目录无AGENTS", // 标题
      slug: "archive-agents-legacy", // slug
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/arch-ag-legacy" }, // 子仓 A
      ], // 单仓配置
    }); // 创建工作区
    await fs.unlink(path.join(wsLegacy.meta.rootDir, MULTI_REPO_AGENTS_FILENAME)); // 删除 AGENTS.md 模拟历史旧目录
    const resLegacy = await cleanupArchivedMultiRepo({
      id: wsLegacy.workspaceId, // 工作区 ID
      cwd: wsLegacy.meta.rootDir, // 根目录
      metadata: { multiRepo: wsLegacy.meta }, // 元数据
    }); // 执行归档清理
    assert.equal(resLegacy.keptDirtyRepos.length, 0); // 断言子仓正常清理
    assert.equal(resLegacy.removedRootDir, true); // 断言无 AGENTS.md 的历史旧目录仍正常删空
    await assert.rejects(() => fs.access(wsLegacy.meta.rootDir)); // 断言根目录物理不存在
  }); // 结束用例 21

  // 改动原因：新增 MRA-001 T1 用例 22（TC-MRA001-21 & TC-MRA001-38）；业务背景：验证 branchMode 缺省保留旧兼容分流、显式 branch-off 拒既有本地/远端分支、显式 checkout-branch 检出远端-only 跟踪分支；影响范围：createMultiRepoWorkspace / createSingleWorktree
  await t.test("22. MRA-001 TC-MRA001-21/38: branchMode 缺省兼容旧分流 vs 显式 branch-off 阻断 vs checkout-branch 远端跟踪检出", async () => { // 验证三态 branchMode 精确分流
    // 准备一个已存在但未被 worktree 占用的本地分支 feat/existing-local
    await runGit(repoA, ["branch", "feat/existing-local", "main"]); // 在 repoA 预建未占用本地分支
    const existingLocalSha = (await runGit(repoA, ["rev-parse", "refs/heads/feat/existing-local"])).trim(); // 记录原始 SHA

    // 为 repoB 准备远端 bare 仓及仅存于 origin 的 release/hotfix-1 分支
    const bareB = path.join(sandbox, "mra001-bare-b.git"); // bare 远端路径
    await runGit(sandbox, ["init", "--bare", bareB]); // 初始化 bare 仓
    await runGit(repoB, ["remote", "add", "origin", bareB]); // 绑定 origin
    await runGit(repoB, ["push", "-u", "origin", "main"]); // 推送 main
    await runGit(repoB, ["checkout", "-b", "release/hotfix-1", "main"]); // 临时切出热修分支
    await fs.writeFile(path.join(repoB, "hotfix.txt"), "hotfix-1\n", "utf8"); // 写入热修文件产生独立 SHA
    await runGit(repoB, ["add", "hotfix.txt"]); // 暂存
    await runGit(repoB, ["commit", "-m", "hotfix commit"]); // 提交
    const hotfixSha = (await runGit(repoB, ["rev-parse", "HEAD"])).trim(); // 记录热修 SHA
    await runGit(repoB, ["push", "origin", "release/hotfix-1"]); // 推送到 origin
    await runGit(repoB, ["checkout", "main"]); // 切回 main
    await runGit(repoB, ["branch", "-D", "release/hotfix-1"]); // 删除本地分支，使之成为仅存在 origin 的远端分支
    await runGit(repoB, ["fetch", "origin"]); // 刷新 refs/remotes/origin/release/hotfix-1

    // 22a. 显式 branchMode: "branch-off" 遇到已存在本地分支必须拒绝且零副作用（TC-MRA001-38）
    const mockExplicit = createMockPaseoApi(); // 隔离 mock
    await assert.rejects( // 断言拒绝本地重名
      () =>
        createMultiRepoWorkspace(mockExplicit.api, settings, {
          title: "显式 branch-off 本地重名拒绝", // 标题
          slug: "mra-explicit-branchoff-local", // slug
          repos: [
            {
              projectId: "proj-a", // 项目 ID
              repoRoot: repoA, // 仓 A
              alias: "svc-a", // 别名
              baseBranch: "main", // 基线
              branch: "feat/existing-local", // 已存在本地分支
              branchMode: "branch-off", // 显式新建模式
            },
          ],
        }),
      /target_branch_exists_local/, // 断言携带精确阻断码
    ); // 结束本地重名断言
    assert.equal(mockExplicit.store.size, 0, "失败不得创建工作区"); // 断言无工作区创建
    assert.equal((await runGit(repoA, ["rev-parse", "refs/heads/feat/existing-local"])).trim(), existingLocalSha); // 断言原 ref SHA 不变

    // 22b. 显式 branchMode: "branch-off" 遇到仅存在 origin 的远端同名分支同样必须拒绝
    await assert.rejects( // 断言拒绝远端重名
      () =>
        createMultiRepoWorkspace(mockExplicit.api, settings, {
          title: "显式 branch-off 远端重名拒绝", // 标题
          slug: "mra-explicit-branchoff-remote", // slug
          repos: [
            {
              projectId: "proj-b", // 项目 ID
              repoRoot: repoB, // 仓 B
              alias: "svc-b", // 别名
              baseBranch: "main", // 基线
              branch: "release/hotfix-1", // 远端已存在同名分支
              branchMode: "branch-off", // 显式新建模式
            },
          ],
        }),
      /target_branch_exists_remote/, // 断言携带精确阻断码
    ); // 结束远端重名断言

    // 22c. 缺省 branchMode（历史调用）对同一未占用本地分支沿既有分流检出成功（TC-MRA001-38）
    const mockLegacyMode = createMockPaseoApi(); // 隔离 mock
    const legacyCreated = await createMultiRepoWorkspace(mockLegacyMode.api, settings, {
      title: "缺省 branchMode 历史兼容检出", // 标题
      slug: "mra-legacy-branchmode-ok", // slug
      repos: [
        {
          projectId: "proj-a", // 项目 ID
          repoRoot: repoA, // 仓 A
          alias: "svc-a", // 别名
          baseBranch: "main", // 基线
          branch: "feat/existing-local", // 缺省 branchMode 检出既有分支
        },
      ],
    }); // 结束创建
    assert.equal((await runGit(legacyCreated.meta.repos[0]!.worktreePath, ["rev-parse", "HEAD"])).trim(), existingLocalSha); // 断言检出同 SHA
    await cleanupArchivedMultiRepo({ id: legacyCreated.workspaceId, cwd: legacyCreated.meta.rootDir, metadata: { multiRepo: legacyCreated.meta } }); // 归档清理释放分支

    // 22d. 混合模式：A 显式 branch-off 新建 + B 显式 checkout-branch 检出远端-only 分支并配置 upstream（TC-MRA001-21）
    const mockMixed = createMockPaseoApi(); // 隔离 mock
    const mainASha = (await runGit(repoA, ["rev-parse", "refs/heads/main"])).trim(); // 记录 A main SHA
    const mixedCreated = await createMultiRepoWorkspace(mockMixed.api, settings, {
      title: "混合分支模式工作区", // 标题
      slug: "mra-mixed-branch-modes", // slug
      repos: [
        {
          projectId: "proj-a", // 项目 ID
          repoRoot: repoA, // 仓 A
          alias: "svc-a", // 别名
          baseBranch: "main", // 基线
          branch: "feat/mra-mixed-a", // 新建分支
          branchMode: "branch-off", // 显式新建
        },
        {
          projectId: "proj-b", // 项目 ID
          repoRoot: repoB, // 仓 B
          alias: "svc-b", // 别名
          baseBranch: "main", // 基线
          branch: "release/hotfix-1", // 仅在 origin 存在的分支
          branchMode: "checkout-branch", // 显式检出远端跟踪分支
        },
      ],
    }); // 结束混合模式创建
    assert.equal((await runGit(mixedCreated.meta.repos[0]!.worktreePath, ["rev-parse", "HEAD"])).trim(), mainASha); // 断言 A 指向 main SHA
    assert.equal((await runGit(mixedCreated.meta.repos[1]!.worktreePath, ["rev-parse", "HEAD"])).trim(), hotfixSha); // 断言 B 指向 origin/release/hotfix-1 SHA
    const upstreamB = (await runGit(mixedCreated.meta.repos[1]!.worktreePath, ["rev-parse", "--abbrev-ref", "@{upstream}"])).trim(); // 读取 B upstream
    assert.equal(upstreamB, "origin/release/hotfix-1", "checkout-branch 检出远端-only 分支必须正确设置 upstream"); // 断言 upstream 正确
    await cleanupArchivedMultiRepo({ id: mixedCreated.workspaceId, cwd: mixedCreated.meta.rootDir, metadata: { multiRepo: mixedCreated.meta } }); // 清理
  }); // 结束用例 22

  // 改动原因：新增 MRA-001 T1 用例 23（TC-MRA001-29）；业务背景：验证原子排他建 ref 后才登记 ownedNewBranch——外部同 SHA 竞态绝不误删，自建后 worktree 失败即使尚无目录/admin 亦彻底回收；影响范围：createSingleWorktree / rollbackWorktrees
  await t.test("23. MRA-001 TC-MRA001-29: 原子排他建 ref 与 ownedNewBranch 所有权隔离（外部同 SHA 保留 vs 自建后 worktree 失败回收）", async () => { // 验证并发建分支竞态安全
    const raceBranch = "feat/mra-race-external"; // 外部竞态分支名
    const mainShaA = (await runGit(repoA, ["rev-parse", "refs/heads/main"])).trim(); // 读取 main SHA

    // 23a. 预检后、排他 git branch 前由外部以相同 baseCommitSha 创建同名分支 -> 本次排他建 ref 失败且不登记 ownedNewBranch，回滚绝不删外部 ref
    const mockRace = createMockPaseoApi(); // 隔离 mock
    await assert.rejects( // 断言排他建 ref 失败
      () =>
        createMultiRepoWorkspace(
          mockRace.api,
          settings,
          {
            title: "外部同SHA竞态保护", // 标题
            slug: "mra-race-external-preserve", // slug
            repos: [
              { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: raceBranch, branchMode: "branch-off" }, // 目标仓
            ],
          },
          undefined,
          {
            onBeforeExclusiveBranchCreate: async () => { // 在预检通过后、排他 git branch 前模拟外部进程同 SHA 建分支
              await runGit(repoA, ["branch", raceBranch, mainShaA]); // 外部进程以相同 SHA 建分支
            }, // 结束竞态钩子
          },
        ),
    ); // 结束失败断言
    assert.equal((await runGit(repoA, ["rev-parse", `refs/heads/${raceBranch}`])).trim(), mainShaA, "外部先建同 SHA 分支必须原样保留"); // 断言外部 ref 完好保留

    // 23b. 本次排他建 ref 成功后、git worktree add 前失败（尚无目录与 admin 注册）-> 必须按 ownedNewBranch 彻底回收自建 ref
    const ownedBranch = "feat/mra-owned-worktree-fail"; // 自建但 worktree 失败分支名
    await assert.rejects( // 断言 worktree 阶段失败
      () =>
        createMultiRepoWorkspace(
          mockRace.api,
          settings,
          {
            title: "自建ref后worktree失败回收", // 标题
            slug: "mra-owned-ref-rollback", // slug
            repos: [
              { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: ownedBranch, branchMode: "branch-off" }, // 目标仓
            ],
          },
          undefined,
          {
            onBeforeWorktreeAdd: async () => { // 排他 git branch 成功后在 worktree add 执行前注入失败（此时无目录/admin）
              throw new Error("simulated worktree add failure before dir/admin created"); // 注入失败
            }, // 结束钩子
          },
        ),
      /simulated worktree add failure/, // 断言上抛失败
    ); // 结束失败断言
    assert.equal((await runGit(repoA, ["branch", "--list", ownedBranch])).trim(), "", "排他自建 ref 在 worktree 失败后必须被彻底回收"); // 断言自建 ref 已删除
  }); // 结束用例 23

  // 改动原因：新增 MRA-001 T1 用例 24（TC-MRA001-25）；业务背景：验证 50 仓 + 50 外链最大合法多字节受管 AGENTS.md v2（>256 KiB 且 <=1 MiB）的 1 MiB 流式 SHA-256 归档清理、手改保留、伪造头与超限销毁流；影响范围：buildManagedAgentsMd / isUnmodifiedManagedAgentsMd / isUnmodifiedManagedAgentsMdFile / cleanupArchivedMultiRepo
  await t.test("24. MRA-001 TC-MRA001-25: AGENTS.md v2 最大多字节 50 仓/50 外链与 1 MiB 流式 SHA-256 归档校验矩阵", async () => { // 验证 v2 模板与流式归档校验
    const maxContext = RequirementContextSchema.parse({ // 按 DATA-MRA001-06 构造最大合法多字节需求上下文
      createdAt: "2026-12-01T02:00:00Z", // 固定时间
      requirementText: "需".repeat(20_000), // 20000 个三字节中文字符
      requirementSummary: "摘".repeat(4_000), // 4000 个三字节中文字符
      externalRefs: Array.from({ length: 50 }, (_, i) => ({ // 50 条最大合法外链
        raw: `https://docs.example.invalid/${String(i).padStart(2, "0")}/${"链".repeat(980)}`, // 接近 1024 字符上限
        kind: "other" as const, // 类型
        status: "failed" as const, // 状态
        title: `标${i}${"题".repeat(235)}`, // 接近 240 字符上限
        error: `错${i}${"误".repeat(495)}`, // 接近 500 字符上限
      })), // 结束 50 外链
      repos: Array.from({ length: 50 }, (_, i) => ({ // 50 仓最大合法元数据
        alias: `svc-${String(i).padStart(2, "0")}`, // 合法唯一别名
        serviceName: `服${i}${"务".repeat(115)}`, // 接近 120 字符上限
        branchMode: "branch-off" as const, // 分支模式
        baseBranch: "main", // 基线
        branch: `feat/mra-max-${i}`, // 目标分支
        reason: `理${i}${"由".repeat(595)}`, // 接近 600 字符上限
      })), // 结束 50 仓
    }); // 结束满载上下文构造

    const v2Content = buildManagedAgentsMd(maxContext); // 使用生产生成器产出完整 v2 AGENTS.md
    const v2Bytes = Buffer.byteLength(v2Content, "utf8"); // 计量 UTF-8 实际字节数
    assert.ok(v2Bytes > 262_144 && v2Bytes <= 1_048_576, `满载 v2 体积应落在 (256 KiB, 1 MiB]，实际 ${v2Bytes} B`); // 断言落在理论区间
    assert.match(v2Content.split("\n")[0]!, /^<!-- paseo-multi-repo-managed:v2 sha256=[0-9a-f]{64} -->$/); // 校验 v2 注释头格式
    assert.equal(isUnmodifiedManagedAgentsMd(v2Content), true); // 内存校验通过
    assert.equal(isUnmodifiedManagedAgentsMd(v2Content.replace(/\n/g, "\r\n")), true); // CRLF 归一化通过

    // 写入脱敏需求上下文到真实工作区并验证原样归档彻底清理
    const mockV2Clean = createMockPaseoApi(); // 隔离 mock
    const wsV2Clean = await createMultiRepoWorkspace(
      mockV2Clean.api,
      settings,
      {
        title: "v2 原样归档清理", // 标题
        slug: "mra-v2-clean-archive", // slug
        repos: [{ projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/mra-v2-clean" }], // 单仓
      },
      undefined,
      { requirementContext: maxContext }, // 注入满载需求上下文
    ); // 结束创建
    assert.ok(wsV2Clean.meta.requirementContext, "multiRepo.requirementContext 必须持久化"); // 断言元数据包含上下文
    const cleanAgentsPath = path.join(wsV2Clean.meta.rootDir, MULTI_REPO_AGENTS_FILENAME); // 读取落盘文件路径
    assert.equal(await fs.readFile(cleanAgentsPath, "utf8"), v2Content); // 断言落盘内容与生成器一致
    const resClean = await cleanupArchivedMultiRepo({ id: wsV2Clean.workspaceId, cwd: wsV2Clean.meta.rootDir, metadata: { multiRepo: wsV2Clean.meta } }); // 归档清理
    assert.equal(resClean.removedRootDir, true, "未修改最大合法 v2 AGENTS.md 必须随空聚合根彻底清理"); // 断言彻底清理

    // 手改一个中文字符且保留原头：必须原样保留文件与聚合根
    const mockV2Edited = createMockPaseoApi(); // 隔离 mock
    const wsV2Edited = await createMultiRepoWorkspace(
      mockV2Edited.api,
      settings,
      {
        title: "v2 手改保留", // 标题
        slug: "mra-v2-edited-archive", // slug
        repos: [{ projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/mra-v2-edited" }], // 单仓
      },
      undefined,
      { requirementContext: maxContext }, // 注入满载需求上下文
    ); // 结束创建
    const editedPath = path.join(wsV2Edited.meta.rootDir, MULTI_REPO_AGENTS_FILENAME); // 路径
    const tampered = v2Content.replace("需", "改"); // 仅改一个中文字符并保留原 SHA-256 头
    await fs.writeFile(editedPath, tampered, "utf8"); // 写入手改版本
    const resEdited = await cleanupArchivedMultiRepo({ id: wsV2Edited.workspaceId, cwd: wsV2Edited.meta.rootDir, metadata: { multiRepo: wsV2Edited.meta } }); // 归档清理
    assert.equal(resEdited.removedRootDir, false, "手改 v2 AGENTS.md 必须保留文件与根目录"); // 断言保留
    assert.equal(await fs.readFile(editedPath, "utf8"), tampered, "手改内容必须逐字节保留"); // 断言逐字节不变

    // 边界测试：恰达 1 MiB 的有效哈希文件通过、1 MiB + 1 B 立即拒绝、伪造哈希拒绝、v1 兼容通过
    const boundaryDir = path.join(sandbox, "v2-boundary"); // 边界文件目录
    await fs.mkdir(boundaryDir, { recursive: true }); // 创建目录
    const cryptoMod = await import("node:crypto"); // 动态引入 crypto 构造精确边界样本
    const makeExactSizeV2 = (targetTotalBytes: number): string => { // 构造恰好指定字节数的合法哈希 v2 文本
      const headerPlaceholder = `<!-- paseo-multi-repo-managed:v2 sha256=${"0".repeat(64)} -->\n`; // 固定长度头部
      const bodyBytes = targetTotalBytes - Buffer.byteLength(headerPlaceholder, "utf8"); // 计算正文所需字节数
      const body = `${"a".repeat(bodyBytes - 1)}\n`; // 构造 ASCII 正文
      const hash = cryptoMod.createHash("sha256").update(body, "utf8").digest("hex"); // 计算真实 SHA-256
      return `<!-- paseo-multi-repo-managed:v2 sha256=${hash} -->\n${body}`; // 拼装匹配哈希的文本
    }; // 结束边界样本构造
    const exact1MiBPath = path.join(boundaryDir, "exact-1mib.md"); // 恰 1 MiB 文件
    const over1MiBPath = path.join(boundaryDir, "over-1mib.md"); // 1 MiB + 1 B 文件
    const forgedPath = path.join(boundaryDir, "forged.md"); // 伪造哈希文件
    await fs.writeFile(exact1MiBPath, makeExactSizeV2(1_048_576), "utf8"); // 写恰 1 MiB
    await fs.writeFile(over1MiBPath, makeExactSizeV2(1_048_577), "utf8"); // 写 1 MiB + 1 B
    await fs.writeFile(forgedPath, `<!-- paseo-multi-repo-managed:v2 sha256=${"a".repeat(64)} -->\nforged body\n`, "utf8"); // 写伪造头
    assert.equal(await isUnmodifiedManagedAgentsMdFile(exact1MiBPath), true, "恰达 1 MiB 且哈希匹配必须通过流式校验"); // 断言 1 MiB 整通过
    assert.equal(await isUnmodifiedManagedAgentsMdFile(over1MiBPath), false, "超出 1 MiB（+1 B）必须立即销毁流并拒绝"); // 断言超 1 B 拒绝
    assert.equal(await isUnmodifiedManagedAgentsMdFile(forgedPath), false, "伪造哈希必须拒绝"); // 断言伪造哈希拒绝

    // 验证合成凭据写入 requirementContext 时经 sanitizeSecrets 脱敏零残留（TC-MRA001-37）
    const secretCtx = RequirementContextSchema.parse({ // 含合成凭据的需求上下文
      createdAt: "2026-12-01T02:00:00Z", // 时间
      requirementText: "使用 Bearer FAKE_TOKEN_123 拉取 https://fakeuser:fakepass@example.invalid/a.git", // 含合成凭据
      requirementSummary: "含 token=SYNTHETIC_SECRET_999 摘要", // 含合成凭据
      repos: [], // 空仓
    }); // 结束解析
    const sanitizedV2 = buildManagedAgentsMd(secretCtx); // 生成脱敏 v2
    assert.equal(sanitizedV2.includes("FAKE_TOKEN_123"), false, "受管 AGENTS.md 严禁残留 Bearer 密文"); // 断言无 Bearer 残留
    assert.equal(sanitizedV2.includes("fakepass"), false, "受管 AGENTS.md 严禁残留 URL 密码"); // 断言无密码残留
    assert.equal(sanitizedV2.includes("SYNTHETIC_SECRET_999"), false, "受管 AGENTS.md 严禁残留 token 键值"); // 断言无 token 残留
  }); // 结束用例 24

  // 改动原因：新增 MRA-001 T1 用例 25（TC-MRA001-41）；业务背景：验证 createMultiRepoWorkspace 在 workspaces.create 成功后 setMetadata 抛错时同时执行本地回滚与宿主 archive() 补偿；影响范围：createMultiRepoWorkspace
  await t.test("25. MRA-001 TC-MRA001-41: workspaces.create 成功后 setMetadata 失败触发本地回滚与宿主 archive() 补偿", async () => { // 验证宿主补偿路径
    const archivedIds: string[] = []; // 记录宿主 archive() 被调用的工作区 ID
    const apiWithMetaFail: ProvisionerPaseoApi = { // 构造 create 不返回 metadata 且 setMetadata 抛错的 mock
      workspaces: { // 工作区命名空间
        async create(createOpts) { // 返回已创建句柄但 metadata 为空以触发补写 setMetadata
          const id = "ws-meta-fail-1"; // 模拟宿主已建 ID
          return { // 返回工作区句柄
            id, // 工作区 ID
            directory: createOpts.source.kind === "directory" ? createOpts.source.path : null, // 目录
            metadata: null, // 故意为空以触发 setMetadata 补写分支
            async setMetadata() { // 模拟 setMetadata 抛错
              throw new Error("simulated setMetadata failure"); // 抛错进入回滚与宿主补偿
            }, // 结束 setMetadata
            async archive() { // 记录宿主补偿调用
              archivedIds.push(id); // 登记被归档补偿的 ID
            }, // 结束 archive
          }; // 结束句柄
        }, // 结束 create
        ref() { // 本用例不调用 ref
          throw new Error("unused"); // 占位
        }, // 结束 ref
      }, // 结束 workspaces
    }; // 结束 mock

    const slug = "mra-meta-fail-archive-comp"; // slug
    const expectedRoot = path.join(workspaceBaseDir, slug); // 预期聚合目录
    await assert.rejects( // 断言上抛 setMetadata 失败错误
      () =>
        createMultiRepoWorkspace(apiWithMetaFail, settings, {
          title: "setMetadata 失败宿主补偿", // 标题
          slug, // slug
          repos: [{ projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/mra-meta-fail" }], // 单仓
        }),
      /simulated setMetadata failure/, // 断言原始错误上抛
    ); // 结束失败断言
    assert.deepEqual(archivedIds, ["ws-meta-fail-1"], "setMetadata 失败必须精确调用一次宿主 archive() 补偿"); // 断言宿主补偿被调用
    await assert.rejects(() => fs.access(expectedRoot), "本地聚合目录必须回滚删除"); // 断言本地目录清空
    assert.equal((await runGit(repoA, ["branch", "--list", "feat/mra-meta-fail"])).trim(), "", "本地自建分支必须回滚删除"); // 断言自建分支清空
  }); // 结束用例 25

  // 改动原因：新增 CR-P1-06 原子 CAS 分支回滚回归测试；业务背景：验证并发推进 ref sha1->sha2 时绝不误删新提交，未推进时原子删 ref 并清理 branch.<name>.* 跟踪配置；影响范围：server/provisioner.ts
  await t.test("26. CR-P1-06: rollbackOwnedBranchAtomically 并发推进 ref 保留新值，未推进时原子删 ref 并清理 branch.<name>.* 跟踪配置", async () => { // 覆盖 CR-P1-06 正反双对照
    const repoCas = await initRealGitRepo(path.join(sandbox, "repos/cr-p1-06-cas"), "main"); // 创建独立真实测试仓
    const sha1 = (await runGit(repoCas, ["rev-parse", "HEAD"])).trim(); // 记录基线提交 sha1
    await runGit(repoCas, ["checkout", "-b", "tmp/make-sha2"]); // 切出临时分支构造新提交 sha2
    await fs.writeFile(path.join(repoCas, "advance.txt"), "advanced commit\n", "utf8"); // 写入变更
    await runGit(repoCas, ["add", "advance.txt"]); // 暂存变更
    await runGit(repoCas, ["commit", "-m", "advance to sha2"]); // 生成新提交
    const sha2 = (await runGit(repoCas, ["rev-parse", "HEAD"])).trim(); // 记录前移提交 sha2
    assert.notEqual(sha1, sha2, "测试前置条件：sha2 必须不同于 sha1"); // 校验双提交不同
    await runGit(repoCas, ["checkout", "main"]); // 切回 main 保持目标分支未被占用

    // 对照 1：在原子 CAS 删除前经 onBeforeAtomicDelete 并发推进 ref sha1 -> sha2 -> 必须保留 sha2 与跟踪配置且返回错误
    await runGit(repoCas, ["update-ref", "refs/heads/feat/cas-raced", sha1]); // 排他新建分支指向 sha1
    await runGit(repoCas, ["config", "--local", "branch.feat/cas-raced.remote", "origin"]); // 写入关联跟踪 remote 配置
    await runGit(repoCas, ["config", "--local", "branch.feat/cas-raced.merge", "refs/heads/feat/cas-raced"]); // 写入关联跟踪 merge 配置
    const racedRes = await rollbackOwnedBranchAtomically( // 调用原子 CAS 回滚并注入并发推进
      repoCas, // 仓库根
      { branch: "feat/cas-raced", expectedSha: sha1 }, // 期望基线 sha1
      {
        onBeforeAtomicDelete: async (root, br) => { // CAS 执行前瞬间由外部流程将 ref 推进到 sha2
          await runGit(root, ["update-ref", `refs/heads/${br}`, sha2]); // 模拟并发新提交
        }, // 结束屏障
      },
    ); // 结束调用
    assert.equal(racedRes.deleted, false, "并发推进后原子 CAS 删除必须拒绝删分支"); // 拒绝删除断言
    assert.ok(racedRes.error && racedRes.error.includes(sha2), "必须返回保留前移分支的明确告警并附新提交 SHA"); // 错误摘要断言
    assert.equal((await runGit(repoCas, ["rev-parse", "refs/heads/feat/cas-raced"])).trim(), sha2, "并发推进后的新提交 sha2 必须完好保留"); // 保留新值断言
    assert.equal((await runGit(repoCas, ["config", "--local", "--get", "branch.feat/cas-raced.remote"])).trim(), "origin", "保留分支时不得误删其跟踪配置"); // 配置保留断言

    // 对照 2：未发生并发推进 -> 原子 CAS 删除 ref 并彻底清理 branch.<name>.* 跟踪配置
    await runGit(repoCas, ["update-ref", "refs/heads/feat/cas-clean", sha1]); // 排他新建分支指向 sha1
    await runGit(repoCas, ["config", "--local", "branch.feat/cas-clean.remote", "origin"]); // 写入关联跟踪 remote 配置
    await runGit(repoCas, ["config", "--local", "branch.feat/cas-clean.merge", "refs/heads/feat/cas-clean"]); // 写入关联跟踪 merge 配置
    const cleanRes = await rollbackOwnedBranchAtomically(repoCas, { branch: "feat/cas-clean", expectedSha: sha1 }); // 执行原子回滚
    assert.equal(cleanRes.deleted, true, "未推进时原子 CAS 删除必须成功"); // 成功删除断言
    assert.equal(cleanRes.error, null, "成功删除并清理配置后 error 必须为 null"); // 零错误断言
    assert.equal((await runGit(repoCas, ["branch", "--list", "feat/cas-clean"])).trim(), "", "目标本地分支 ref 必须已彻底删除"); // ref 删除断言
    const remainingCfg = await runGit(repoCas, ["config", "--local", "--get-regexp", "^branch\\.feat/cas-clean\\."]).catch(() => ""); // 核查跟踪配置已清空
    assert.equal(remainingCfg.trim(), "", "删除自建分支后必须同步清理全部 branch.<name>.* 跟踪配置"); // 跟踪配置清理断言

    // 对照 3（CR-P1-06 反例）：在 worktree 占用检查后、update-ref -d 前的极窄窗口内，另一 worktree 检出同 SHA 分支 -> 二次复查发现占用并原子恢复，外部 worktree 完好无损且保留配置
    await runGit(repoCas, ["update-ref", "refs/heads/feat/cas-wt-before", sha1]); // 排他新建分支指向 sha1
    await runGit(repoCas, ["config", "--local", "branch.feat/cas-wt-before.remote", "origin"]); // 写入关联跟踪配置
    const externalWtBefore = path.join(sandbox, "wt-external-before-cas"); // 外部 worktree 挂载目录
    const wtBeforeRes = await rollbackOwnedBranchAtomically( // 注入首次快照与 CAS 删除之间的并发 worktree 检出
      repoCas, // 仓库根
      { branch: "feat/cas-wt-before", expectedSha: sha1 }, // 期望基线 sha1
      {
        onBeforeAtomicDelete: async (root, br) => { // 模拟极窄窗口内另一 worktree 检出同 SHA 分支
          await runGit(root, ["worktree", "add", "--", externalWtBefore, br]); // 外部 worktree 占用该分支
        }, // 结束窗口注入
      },
    ); // 结束调用
    assert.equal(wtBeforeRes.deleted, false, "窗口内被另一 worktree 检出后必须原子恢复保留分支"); // 保留断言
    assert.ok(wtBeforeRes.error && wtBeforeRes.error.includes("已原子恢复并保留"), "结果必须明确报告分支已在占用窗口内恢复保留"); // 错误摘要断言
    assert.equal((await runGit(repoCas, ["rev-parse", "refs/heads/feat/cas-wt-before"])).trim(), sha1, "被窗口删掉的 ref 必须被原子恢复至 expectedSha"); // ref 恢复断言
    assert.equal((await runGit(externalWtBefore, ["rev-parse", "HEAD"])).trim(), sha1, "外部 worktree HEAD 必须完好指向原提交"); // 外部 worktree 完好断言
    assert.equal((await runGit(externalWtBefore, ["status", "--porcelain"])).trim(), "", "外部 worktree 工作区状态必须完好干净"); // 工作树状态断言
    assert.equal((await runGit(repoCas, ["config", "--local", "--get", "branch.feat/cas-wt-before.remote"])).trim(), "origin", "恢复保留分支时不得清理其 branch.<name>.* 配置"); // 配置保留断言

    // 对照 4（CR-P1-06 onAfterAtomicDelete 反例）：在 update-ref -d 后、二次占用复查前通过 onAfterAtomicDelete 模拟另一 worktree 指向该分支 -> 同样原子恢复且不覆盖外部工作树
    await runGit(repoCas, ["update-ref", "refs/heads/feat/cas-wt-after", sha1]); // 排他新建分支指向 sha1
    await runGit(repoCas, ["config", "--local", "branch.feat/cas-wt-after.remote", "origin"]); // 写入关联跟踪配置
    const externalWtAfter = path.join(sandbox, "wt-external-after-cas"); // 外部 worktree 挂载目录
    await runGit(repoCas, ["worktree", "add", "--detach", externalWtAfter, sha1]); // 预先存在一处外部 worktree
    const wtAfterRes = await rollbackOwnedBranchAtomically( // 注入 CAS 删除后、二次占用检查前的并发指向
      repoCas, // 仓库根
      { branch: "feat/cas-wt-after", expectedSha: sha1 }, // 期望基线 sha1
      {
        onAfterAtomicDelete: async (_root, br) => { // 模拟删后极窄窗口内外部 worktree 将 HEAD 绑定至该分支
          await runGit(externalWtAfter, ["symbolic-ref", "HEAD", `refs/heads/${br}`]); // 模拟外部 worktree 占用该分支引用
        }, // 结束删后窗口注入
      },
    ); // 结束调用
    assert.equal(wtAfterRes.deleted, false, "onAfterAtomicDelete 检测到占用后必须原子恢复保留分支"); // 保留断言
    assert.ok(wtAfterRes.error && wtAfterRes.error.includes("已原子恢复并保留"), "结果必须明确报告分支已恢复保留"); // 报告断言
    assert.equal((await runGit(repoCas, ["rev-parse", "refs/heads/feat/cas-wt-after"])).trim(), sha1, "目标分支 ref 必须被原子恢复至 expectedSha"); // ref 恢复断言
    assert.equal((await runGit(externalWtAfter, ["rev-parse", "HEAD"])).trim(), sha1, "外部 worktree 必须完好解析到恢复后的提交"); // 外部 worktree 完好断言
    assert.equal((await runGit(repoCas, ["config", "--local", "--get", "branch.feat/cas-wt-after.remote"])).trim(), "origin", "恢复保留分支时不得清理其跟踪配置"); // 配置保留断言

    // 对照 5（CR-P1-06 删后二次 worktree list 抛错反例）：CAS 删除成功后第二次 worktree list 执行抛错无法确认无人占用 -> 立即原子仅缺失恢复分支且保留 branch.<name>.* 跟踪配置
    await runGit(repoCas, ["update-ref", "refs/heads/feat/cas-wt-list-err", sha1]); // 排他新建分支指向 sha1
    await runGit(repoCas, ["config", "--local", "branch.feat/cas-wt-list-err.remote", "origin"]); // 写入关联 remote 配置
    await runGit(repoCas, ["config", "--local", "branch.feat/cas-wt-list-err.merge", "refs/heads/feat/cas-wt-list-err"]); // 写入关联 merge 配置
    const wtListErrRes = await rollbackOwnedBranchAtomically( // 注入删后二次 worktree list 抛错钩子
      repoCas, // 仓库根
      { branch: "feat/cas-wt-list-err", expectedSha: sha1 }, // 期望基线 sha1
      {
        listPostDeleteWorktreePorcelain: async () => { // 模拟第二次 git worktree list --porcelain 执行失败
          throw new Error("simulated post-delete worktree list io failure"); // 抛出模拟 I/O 异常
        }, // 结束钩子
      },
    ); // 结束调用
    assert.equal(wtListErrRes.deleted, false, "二次 worktree list 抛错时必须回报分支未安全删除/已保留"); // 未安全删除断言
    assert.ok(wtListErrRes.error && wtListErrRes.error.includes("已原子恢复并保留"), "错误信息必须明确记录二次核验失败与分支已原子恢复保留"); // 错误摘要断言
    assert.equal((await runGit(repoCas, ["rev-parse", "refs/heads/feat/cas-wt-list-err"])).trim(), sha1, "二次 worktree list 抛错后必须通过 update-ref 仅缺失原子恢复目标分支至 expectedSha"); // ref 原子恢复断言
    assert.equal((await runGit(repoCas, ["config", "--local", "--get", "branch.feat/cas-wt-list-err.remote"])).trim(), "origin", "恢复保留分支时必须完整保留 branch.<name>.remote 跟踪配置"); // remote 配置保留断言
    assert.equal((await runGit(repoCas, ["config", "--local", "--get", "branch.feat/cas-wt-list-err.merge"])).trim(), "refs/heads/feat/cas-wt-list-err", "恢复保留分支时必须完整保留 branch.<name>.merge 跟踪配置"); // merge 配置保留断言
  }); // 结束用例 26
});
