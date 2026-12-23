import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type SpawnOptions } from "node:child_process"; // 用独立 Git 进程制造移除竞态并注入探测故障
import { existsSync } from "node:fs"; // 用 Git 的实际锁文件定位最终可达性检查
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PaseoWorkspaceCreateOptions } from "@getpaseo/client";
import { // 改动原因：双向合并 MRA-001 与 MRS-001 测试所需 schema 导入；业务背景：同时保留 RequirementContextSchema 与审计/拓扑类型；影响范围：tests/provisioner.test.ts
  MAX_SERVICE_AUDIT_LOG_ENTRIES, // 服务审计日志最大保留条数 50
  MultiRepoSettingsSchema,
  RequirementContextSchema, // 改动原因：引入 RequirementContextSchema；业务背景：MRA-001 T1 构造多字节满载上下文校验 AGENTS.md v2；影响范围：tests/provisioner.test.ts
  type MultiRepoMeta,
  type TopologyChangedEvent, // 结构化拓扑变更事件类型
} from "../shared/schema";
import { sdkAgentPage, sdkAgentRow, type SdkTimelineEntry } from "./helpers/sdk-fixtures"; // 分页与并发用例绑定已安装的 SDK
import { configureGitExecForTest, readWorktreeHead, runGit } from "../server/git-exec"; // 从实际 Git 执行边界注入故障与确定性屏障
import { MultiRepoIndex, subscribeWorkspaceTopologyEvents } from "../server/multi-repo-index"; // 改动原因：引入 MultiRepoIndex 与结构化拓扑订阅校验提交后更新与失败零事件；业务背景：TC-MRS001-24；影响范围：tests/provisioner.test.ts
import { executeCreateWorkspaceSubmission } from "../client/wizard/create-workspace-model"; // P1-5：联调客户端提交编排器验证回滚不完整时绝不自动重试
import { isRetryableSlugOrBranchConflictError } from "../client/wizard/repo-utils"; // P1-5：校验客户端错误可重试契约
import {
  MULTI_REPO_AGENTS_FILENAME, // 改动原因：导入根目录受管引导文件名常量；业务背景：校验方案 C 受管 AGENTS.md 文件名与归档清理行为；影响范围：provisioner.test.ts
  MULTI_REPO_META_FILENAME,
  archiveWorkspaceWithConfirmation,
  attachRepo,
  buildManagedAgentsMd, // 改动原因：导入受管 AGENTS.md 静态模板构造函数；业务背景：验证生成内容精确匹配受管版本；影响范围：provisioner.test.ts
  cleanupArchivedMultiRepo,
  createMultiRepoWorkspace,
  detachRepo,
  evaluateRepoArchiveSafety, // 改动原因：导入归档安全判定入口以直测索引回退；业务背景：CR-Fix P1-2a/P1-2c 空索引与非 stage-0 回退门禁；影响范围：tests/provisioner.test.ts
  evaluateRepoDetachSafety, // 改动原因：导入双维度成员卸载安全判定函数；业务背景：TC-MRS001-05 验证领先 baseBranch 不因 upstream 短路；影响范围：tests/provisioner.test.ts
  extractInheritableExternalMetadata,
  isUnmodifiedManagedAgentsMd, // 改动原因：导入受管 AGENTS.md 未修改校验函数；业务背景：验证 CRLF 归一化与修改检测；影响范围：provisioner.test.ts
  isUnmodifiedManagedAgentsMdFile, // 改动原因：导入 1 MiB 流式校验函数；业务背景：验证 TC-MRA001-25 有界流式校验与超限销毁流行为；影响范围：tests/provisioner.test.ts
  listBranches,
  listMultiRepoWorkspaces,
  preArchiveCheck,
  preDetachCheck, // 改动原因：导入成员移除前安全预检函数；业务背景：TC-MRS001-04/05/06/07/08；影响范围：tests/provisioner.test.ts
  preUpgradeCheck, // 改动原因：导入存量原生单仓升级只读预检函数；业务背景：TC-MRS001-17/18 单测断言；影响范围：tests/provisioner.test.ts
  removeUnchangedWorktree, // 直接调用受管补偿验证移除期间仍持 Git HEAD 锁
  retryUpgradeHandoff, // 改动原因：导入升级 Handoff 幂等重试函数；业务背景：TC-MRS001-21 严格源绑定与并发幂等单测；影响范围：tests/provisioner.test.ts
  rollbackOwnedBranchAtomically, // 改动原因：双向合并保留原子 CAS 分支回滚助手（CR-P1-06）；业务背景：覆盖并发推进保护与本地跟踪配置清理；影响范围：tests/provisioner.test.ts
  setFileReviewed, // 改动原因：导入文件已阅标记函数以验证首次 Handoff 并发交错不丢 reviewedHashes（P0-04）；业务背景：F1 P0-04 并发交错单测；影响范围：tests/provisioner.test.ts
  upgradeSingleWorkspaceToMultiRepo, // 改动原因：导入存量原生单仓升级多仓提交函数；业务背景：TC-MRS001-17/18/21 升级全链路单测；影响范围：tests/provisioner.test.ts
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
        return latest ? { directory: latest.directory, metadata: latest.metadata } : null; // 改动原因：补齐 refresh 返回最新 directory 绑定；业务背景：对齐 T1 detachRepo 复用 strictRefresh 所有权校验；影响范围：tests/provisioner.test.ts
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
    agents: { // 改动原因：默认提供空活跃会话枚举以对齐真实 Paseo 0.18.1 宿主环境；业务背景：T1 detachRepo 锁内复查活跃 Agent；影响范围：tests/provisioner.test.ts
      async list() { // 返回空活跃会话列表
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null } }; // 默认无占用
      }, // 结束默认 agents.list
    }, // 结束默认 agents 模拟
    terminals: { // 改动原因：默认提供空活跃终端枚举以对齐支持 workspaceTerminals 的宿主；业务背景：T1 detachRepo 锁内复查终端状态；影响范围：tests/provisioner.test.ts
      async list() { // 返回空活跃终端列表
        return { entries: [] }; // 默认 terminalCheckStatus="ok" 且无占用
      }, // 结束默认 terminals.list
    }, // 结束默认 terminals 模拟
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
      serviceAuditLog: [], // 改动原因：对齐 MRS-001 MultiRepoMetaSchema 默认字段；业务背景：消除 TS2741 缺字段报错；影响范围：tests/provisioner.test.ts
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
    const detached = await detachRepo(activeMock.api, { // 改动原因：按 T1 强删契约传入 confirmAlias；业务背景：CONTRACT-MRS001-04 要求强删精确匹配子仓别名；影响范围：tests/provisioner.test.ts
      workspaceId: seeded.workspaceId,
      repoId: attached.added.id,
      force: true,
      confirmAlias: "svc-d", // 精确匹配待强删子仓别名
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

    // 6b. 第 2 步创建的干净工作区 createdMeta：应移除全部子仓 worktree 与未修改 AGENTS.md、prune，但保留聚合根目录与 .multi-repo.json
    const cleanRes = await cleanupArchivedMultiRepo({
      id: createdWsId,
      cwd: createdMeta.rootDir,
      metadata: { multiRepo: createdMeta },
    });
    assert.equal(cleanRes.handled, true);
    assert.equal(cleanRes.keptDirtyRepos.length, 0);
    assert.equal(cleanRes.removedRepos.length, 3);
    assert.equal(cleanRes.removedRootDir, false);
    await fs.access(createdMeta.rootDir);
    await fs.access(path.join(createdMeta.rootDir, MULTI_REPO_META_FILENAME));
    await assert.rejects(() => fs.access(path.join(createdMeta.rootDir, MULTI_REPO_AGENTS_FILENAME)));
    for (const repo of createdMeta.repos) {
      await assert.rejects(() => fs.access(repo.worktreePath));
    }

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

  await t.test("7b. listMultiRepoWorkspaces 单 ID 快路径、回退与 in-flight 合流", async () => {
    const baseMock = createMockPaseoApi();
    const ws1 = await createMultiRepoWorkspace(baseMock.api, settings, {
      title: "快路径测试1",
      slug: "fast-path-1",
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/fp-1" },
      ],
    });
    const ws2 = await createMultiRepoWorkspace(baseMock.api, settings, {
      title: "快路径测试2",
      slug: "fast-path-2",
      repos: [
        { projectId: "proj-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/fp-2" },
      ],
    });
    baseMock.store.set("ws-normal", { id: "ws-normal", directory: repoC, metadata: {} });

    let listCalls = 0;
    let refreshCalls = 0;
    let failNextRefresh = false;
    let releaseRefresh: (() => void) | null = null;
    let releaseList: (() => void) | null = null;
    const waitGate = (assign: (release: () => void) => void) =>
      new Promise<void>((resolve) => {
        assign(resolve);
      });

    const spyApi: ProvisionerPaseoApi = {
      workspaces: {
        create: baseMock.api.workspaces.create,
        ref(workspaceId: string) {
          const inner = baseMock.api.workspaces.ref(workspaceId);
          return {
            ...inner,
            async refresh() {
              refreshCalls += 1;
              if (releaseRefresh === null) {
                // 等待测试放行以验证并发单 ID 合流
                await waitGate((r) => {
                  releaseRefresh = r;
                });
              }
              if (failNextRefresh) {
                failNextRefresh = false;
                throw new Error("transient refresh error");
              }
              return inner.refresh!();
            },
          };
        },
        async list(opts) {
          listCalls += 1;
          if (releaseList === null) {
            await waitGate((r) => {
              releaseList = r;
            });
          }
          return baseMock.api.workspaces.list!(opts);
        },
      },
    };
    const testIndex = new MultiRepoIndex();

    try {
      // 1) 并发单 ID（含重复 ID）共享 1 次 refresh，0 次 workspaces.list
      const singleP1 = listMultiRepoWorkspaces(spyApi, { workspaceIds: [ws1.workspaceId] }, testIndex);
      const singleP2 = listMultiRepoWorkspaces(spyApi, { workspaceIds: [ws1.workspaceId, ws1.workspaceId] }, testIndex);
      assert.equal(refreshCalls, 1, "并发单 ID 必须合流为 1 次 refresh");
      assert.equal(listCalls, 0, "单 ID 快路径不得触发 workspaces.list");
      (releaseRefresh as unknown as () => void)();
      const [singleR1, singleR2] = await Promise.all([singleP1, singleP2]);
      assert.equal(singleR1.workspaces.length, 1);
      assert.equal(singleR2.workspaces[0]?.workspaceId, ws1.workspaceId);

      // 2) 四种 refresh 快路径失败分支（ref 抛错、refresh 拒绝、返回 null、返回非法 metadata.multiRepo）均回退分页并更新 index
      const fallbackScenarios: Array<{
        name: string;
        buildApi: (onList: () => void) => ProvisionerPaseoApi;
      }> = [
        {
          name: "ref 抛异常",
          buildApi: (onList) => ({
            workspaces: {
              create: baseMock.api.workspaces.create,
              ref() {
                throw new Error("ref failed");
              },
              async list(opts) {
                onList();
                return baseMock.api.workspaces.list!(opts);
              },
            },
          }),
        },
        {
          name: "refresh 拒绝",
          buildApi: (onList) => ({
            workspaces: {
              create: baseMock.api.workspaces.create,
              ref(id: string) {
                const inner = baseMock.api.workspaces.ref(id);
                return {
                  ...inner,
                  async refresh() {
                    throw new Error("transient refresh error");
                  },
                };
              },
              async list(opts) {
                onList();
                return baseMock.api.workspaces.list!(opts);
              },
            },
          }),
        },
        {
          name: "refresh 返回 null",
          buildApi: (onList) => ({
            workspaces: {
              create: baseMock.api.workspaces.create,
              ref(id: string) {
                const inner = baseMock.api.workspaces.ref(id);
                return {
                  ...inner,
                  async refresh() {
                    return null;
                  },
                };
              },
              async list(opts) {
                onList();
                return baseMock.api.workspaces.list!(opts);
              },
            },
          }),
        },
        {
          name: "refresh 返回非法 metadata.multiRepo",
          buildApi: (onList) => ({
            workspaces: {
              create: baseMock.api.workspaces.create,
              ref(id: string) {
                const inner = baseMock.api.workspaces.ref(id);
                return {
                  ...inner,
                  async refresh() {
                    return { directory: repoA, metadata: { multiRepo: { kind: "multi-repo", slug: "../bad" } } };
                  },
                };
              },
              async list(opts) {
                onList();
                return baseMock.api.workspaces.list!(opts);
              },
            },
          }),
        },
      ];

      for (const scenario of fallbackScenarios) {
        let scenarioListCalls = 0;
        const scenarioIndex = new MultiRepoIndex();
        const scenarioApi = scenario.buildApi(() => {
          scenarioListCalls += 1;
        });
        const res = await listMultiRepoWorkspaces(scenarioApi, { workspaceIds: [ws1.workspaceId] }, scenarioIndex);
        assert.equal(res.workspaces.length, 1, `${scenario.name} 应回退分页返回目标多仓`);
        assert.equal(res.workspaces[0]?.workspaceId, ws1.workspaceId, `${scenario.name} workspaceId 应匹配`);
        assert.equal(scenarioListCalls, 1, `${scenario.name} 应触发 1 次 workspaces.list 回退`);
        assert.equal(scenarioIndex.get(ws1.workspaceId)?.slug, "fast-path-1", `${scenario.name} 应更新 MultiRepoIndex`);
      }

      // 分页能力也缺失时才报错
      const noListApi: ProvisionerPaseoApi = {
        workspaces: {
          create: baseMock.api.workspaces.create,
          ref(id: string) {
            const inner = baseMock.api.workspaces.ref(id);
            return {
              ...inner,
              async refresh() {
                throw new Error("transient refresh error");
              },
            };
          },
        },
      };
      await assert.rejects(
        () => listMultiRepoWorkspaces(noListApi, { workspaceIds: [ws1.workspaceId] }, new MultiRepoIndex()),
        /不支持 workspaces\.list/,
      );

      // 缺失/普通工作区回退分页后仍返回空数组（各触发 1 次 workspaces.list）
      let missListCalls = 0;
      const missApi: ProvisionerPaseoApi = {
        workspaces: {
          create: baseMock.api.workspaces.create,
          ref: (id: string) => baseMock.api.workspaces.ref(id),
          async list(opts) {
            missListCalls += 1;
            return baseMock.api.workspaces.list!(opts);
          },
        },
      };
      assert.equal((await listMultiRepoWorkspaces(missApi, { workspaceIds: ["ws-normal"] }, testIndex)).workspaces.length, 0);
      assert.equal((await listMultiRepoWorkspaces(missApi, { workspaceIds: ["ws-missing"] }, testIndex)).workspaces.length, 0);
      assert.equal(missListCalls, 2, "普通/缺失工作区经快路径未命中后应回退 workspaces.list");

      // 3) 句柄缺少 refresh 时安全回退 workspaces.list
      let fallbackListCalls = 0;
      const noRefreshApi: ProvisionerPaseoApi = {
        workspaces: {
          create: baseMock.api.workspaces.create,
          ref(id: string) {
            return {
              id,
              directory: null,
              metadata: null,
              async setMetadata() {},
            };
          },
          async list(opts) {
            fallbackListCalls += 1;
            return baseMock.api.workspaces.list!(opts);
          },
        },
      };
      const fallbackRes = await listMultiRepoWorkspaces(noRefreshApi, { workspaceIds: [ws2.workspaceId] }, testIndex);
      assert.equal(fallbackRes.workspaces.length, 1);
      assert.equal(fallbackListCalls, 1);

      // 4) 并发多 ID（不同顺序/去重一致）共享 1 次 workspaces.list
      const multiP1 = listMultiRepoWorkspaces(spyApi, { workspaceIds: [ws1.workspaceId, ws2.workspaceId] }, testIndex);
      const multiP2 = listMultiRepoWorkspaces(spyApi, { workspaceIds: [ws2.workspaceId, ws1.workspaceId, ws2.workspaceId] }, testIndex);
      assert.equal(listCalls, 1, "并发等价多 ID 集合必须合流为 1 次 workspaces.list");
      (releaseList as unknown as () => void)();
      const [multiR1, multiR2] = await Promise.all([multiP1, multiP2]);
      assert.equal(multiR1.workspaces.length, 2);
      assert.equal(multiR2.workspaces.length, 2);

      // 5) 并发全量扫描共享 1 次 workspaces.list，且完成后释放 in-flight
      releaseList = null;
      const allP1 = listMultiRepoWorkspaces(spyApi, {}, testIndex);
      const allP2 = listMultiRepoWorkspaces(spyApi, {}, testIndex);
      assert.equal(listCalls, 2, "并发全量扫描必须合流为 1 次 workspaces.list");
      (releaseList as unknown as () => void)();
      const [allR1, allR2] = await Promise.all([allP1, allP2]);
      assert.equal(allR1.workspaces.length, 2);
      assert.equal(allR2.workspaces.length, 2);
      const allAfter = await listMultiRepoWorkspaces(spyApi, {}, testIndex);
      assert.equal(allAfter.workspaces.length, 2);
      assert.equal(listCalls, 3, "完成后再次调用必须发起新请求而非永久缓存");
    } finally {
      await cleanupArchivedMultiRepo({ id: ws1.workspaceId, metadata: { multiRepo: ws1.meta } });
      await cleanupArchivedMultiRepo({ id: ws2.workspaceId, metadata: { multiRepo: ws2.meta } });
    }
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

  await t.test("创建失败补偿保留已改变的 worktree", async (rollbackTest) => { // 通过真实 post-checkout 制造补偿窗口内的数据变化
    const mutations = { // 同一删除出口分别检验 Git 工作区和提交状态
      tracked: 'printf "tracked change" >> README.md', // 修改已跟踪文件
      untracked: 'printf "new file" > local-note.txt', // 写入未跟踪文件
      unpushed: 'git -c user.name=Test -c user.email=test@example.com commit --allow-empty -m advance', // 推进本地新分支
    }; // 收束三种风险夹具
    for (const [kind, mutation] of Object.entries(mutations)) { // 分场景验证互不影响的真实仓
      await rollbackTest.test(kind, async () => { // 独立报告每类数据保护结果
        const repoRoot = await initRealGitRepo(path.join(sandbox, "repos", `rollback-${kind}`), "main"); // 创建仅供回归的仓库
        const slug = `rollback-guard-${kind}`; // 定位补偿所拥有的工作区路径
        const hook = path.join(repoRoot, ".git", "hooks", "post-checkout"); // 用 Git 真实 Hook 覆盖部分建区成功
        await fs.writeFile(hook, `#!/bin/sh\n${mutation} || exit 2\nexit 1\n`, { mode: 0o755 }); // 先产生用户数据再中断创建
        await runGit(repoRoot, ["config", "core.hooksPath", path.dirname(hook)]); // 显式指向本地 hooks 目录，避免宿主全局 core.hooksPath 覆盖导致 hook 不执行
        await assert.rejects(() => createMultiRepoWorkspace(createMockPaseoApi().api, settings, { // 通过建区入口触发补偿
          title: slug, slug, // 每例使用独立聚合根
          repos: [{ projectId: "p", repoRoot, alias: "api", baseBranch: "main", branch: `feat/${slug}` }], // 从已知 main 提交创建工作树
        }), /ROLLBACK_INCOMPLETE/); // 数据被保留时必须报告补偿未完成
        const worktree = path.join(workspaceBaseDir, slug, "api"); // 定位应保留的工作树
        assert.equal((await fs.stat(worktree)).isDirectory(), true); // 确认补偿没有删除现场
        if (kind === "unpushed") { // 当前提交必须保持领先基线
          assert.equal((await runGit(worktree, ["rev-list", "--count", "main..HEAD"])).trim(), "1"); // 核对未推送提交
        } else { // 文件改动必须仍留在原路径
          assert.match(await runGit(worktree, ["status", "--porcelain", "-uall"]), kind === "tracked" ? / M README\.md/ : /\?\? local-note.txt/); // 核对对应 Git 状态
        } // 结束数据核验
      }); // 结束单类风险回归
    } // 结束矩阵
  }); // 结束建区补偿回归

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
      agents: t2Mock.api.agents, // 改动原因：透传 agents 能力以便到达 setMetadata 故障注入点；业务背景：T1 锁内先检活跃资源；影响范围：tests/provisioner.test.ts
      terminals: t2Mock.api.terminals, // 改动原因：透传 terminals 能力以便到达 setMetadata 故障注入点；业务背景：T1 锁内先检终端状态；影响范围：tests/provisioner.test.ts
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
      () => detachRepo(failingSetApi, { workspaceId: t2Ws.workspaceId, repoId: a1.added.id, force: true, confirmAlias: "svc-e" }), // 改动原因：补齐 confirmAlias 使其到达 setMetadata 注入点；业务背景：CONTRACT-MRS001-04；影响范围：tests/provisioner.test.ts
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
      serviceAuditLog: [], // 改动原因：对齐 MRS-001 MultiRepoMetaSchema 默认字段；业务背景：消除 TS2741 缺字段报错；影响范围：tests/provisioner.test.ts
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
    assert.equal(regCleanup.removedRootDir, false);
    await fs.access(regWs.meta.rootDir);
    await fs.access(path.join(regWs.meta.rootDir, MULTI_REPO_META_FILENAME));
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
      agents: baseMock.api.agents, // 改动原因：透传 agents 能力以便测试抵达双写故障点；业务背景：T1 锁内安全复查；影响范围：tests/provisioner.test.ts
      terminals: baseMock.api.terminals, // 改动原因：透传 terminals 能力以便测试抵达双写故障点；业务背景：T1 锁内安全复查；影响范围：tests/provisioner.test.ts
    };
    try {
      await assert.rejects(
        () =>
          detachRepo(detachDoubleFailApi, {
            workspaceId: ws.workspaceId,
            repoId: metaAfterAttachFail.repos[1]!.id,
            force: true,
            confirmAlias: metaAfterAttachFail.repos[1]!.alias, // 改动原因：补齐 confirmAlias 使其通过强删别名校验；业务背景：CONTRACT-MRS001-04；影响范围：tests/provisioner.test.ts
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
    assert.equal(cleanupFresh.removedRootDir, false);
    await fs.access(ws.meta.rootDir);
    await fs.access(path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME));
    for (const subAlias of ["svc-a", "svc-b", "svc-c"]) {
      await assert.rejects(() => fs.access(path.join(ws.meta.rootDir, subAlias)));
    }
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
    await detachRepo(guideMock.api, { workspaceId: created.workspaceId, repoId: attachedD.added.id, force: true, confirmAlias: "svc-d" }); // 改动原因：补齐强删 confirmAlias；业务背景：CONTRACT-MRS001-04；影响范围：tests/provisioner.test.ts
    assert.equal(await fs.readFile(agentsPath, "utf8"), customAgentsContent); // 断言 detachRepo 未重写 AGENTS.md

    // 恢复原版内容以便干净归档清理本次测试工作区
    await fs.writeFile(agentsPath, agentsContent, "utf8"); // 恢复未修改原版受管模板
    const cleaned = await cleanupArchivedMultiRepo({
      id: created.workspaceId, // 工作区 ID
      cwd: created.meta.rootDir, // 根目录
      metadata: guideMock.store.get(created.workspaceId)!.metadata, // 最新元数据
    }); // 归档清理
    assert.equal(cleaned.removedRootDir, false); // 断言归档保留聚合根目录与 .multi-repo.json 兼容取消归档
    await fs.access(created.meta.rootDir); // 断言聚合根目录保留
    await fs.access(path.join(created.meta.rootDir, MULTI_REPO_META_FILENAME)); // 断言 .multi-repo.json 保留
    await assert.rejects(() => fs.access(agentsPath)); // 断言未修改受管 AGENTS.md 已移除
    for (const repo of created.meta.repos) {
      await assert.rejects(() => fs.access(repo.worktreePath)); // 断言子仓 worktree 已移除
    }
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

  // 改动原因：更新多仓规则引导（方案 C）TDD 用例 21；业务背景：兼容 Paseo 取消归档契约后，归档清理保留 rootDir 与 .multi-repo.json，同时保留 AGENTS.md 四类安全门禁（未修改删 AGENTS.md/用户修改保留/symlink 绝不删外部目标/历史旧目录无 AGENTS.md 正常清理子仓）；影响范围：cleanupArchivedMultiRepo
  await t.test("21. 归档清理 AGENTS.md 安全矩阵：未修改删 AGENTS.md、用户修改保留、symlink 保护外部文件、历史旧目录无 AGENTS.md 正常清理子仓", async () => {
    // 21a. 未修改 AGENTS.md：自动 unlink 受管 AGENTS.md，但保留 rootDir 与 .multi-repo.json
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
    assert.equal(resUnmodified.removedRootDir, false); // 断言归档保留聚合根目录
    await assert.rejects(() => fs.access(wsUnmodified.meta.repos[0]!.worktreePath)); // 断言子仓 worktree 已移除
    await assert.rejects(() => fs.access(path.join(wsUnmodified.meta.rootDir, MULTI_REPO_AGENTS_FILENAME))); // 断言未修改受管 AGENTS.md 已被删除
    await fs.access(wsUnmodified.meta.rootDir); // 断言聚合根目录保留
    await fs.access(path.join(wsUnmodified.meta.rootDir, MULTI_REPO_META_FILENAME)); // 断言 .multi-repo.json 保留

    // 21b. 用户修改过 AGENTS.md：保留用户修改内容、rootDir 与 .multi-repo.json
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
    assert.equal(resModified.removedRootDir, false); // 断言保留根目录
    await assert.rejects(() => fs.access(wsModified.meta.repos[0]!.worktreePath)); // 断言干净子仓 worktree 已移除
    assert.equal(await fs.readFile(modifiedAgentsPath, "utf8"), editedContent); // 断言用户修改内容完整保留
    await fs.access(path.join(wsModified.meta.rootDir, MULTI_REPO_META_FILENAME)); // 断言 .multi-repo.json 保留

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
    await assert.rejects(() => fs.access(wsSymlink.meta.repos[0]!.worktreePath)); // 断言干净子仓 worktree 已移除
    assert.equal((await fs.lstat(symlinkAgentsPath)).isSymbolicLink(), true); // 断言符号链接本身未被 unlink
    assert.equal(await fs.readFile(externalAgentsTarget, "utf8"), buildManagedAgentsMd()); // 断言外部目标文件完好无损
    await fs.access(path.join(wsSymlink.meta.rootDir, MULTI_REPO_META_FILENAME)); // 断言 .multi-repo.json 保留

    // 21d. 历史旧目录无 AGENTS.md：正常清理子仓并保留 rootDir 与 .multi-repo.json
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
    assert.equal(resLegacy.removedRootDir, false); // 断言保留聚合根目录
    await assert.rejects(() => fs.access(wsLegacy.meta.repos[0]!.worktreePath)); // 断言子仓 worktree 已移除
    await fs.access(wsLegacy.meta.rootDir); // 断言根目录物理保留
    await fs.access(path.join(wsLegacy.meta.rootDir, MULTI_REPO_META_FILENAME)); // 断言 .multi-repo.json 保留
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
    assert.equal(resClean.removedRootDir, false, "干净归档保留聚合根目录与 .multi-repo.json"); // 断言保留根目录
    await assert.rejects(() => fs.access(cleanAgentsPath), "未修改最大合法 v2 AGENTS.md 必须被清理"); // 断言受管 AGENTS.md 已删除
    await assert.rejects(() => fs.access(wsV2Clean.meta.repos[0]!.worktreePath), "干净子仓 worktree 必须被移除"); // 断言子仓已删除
    await fs.access(wsV2Clean.meta.rootDir); // 断言根目录保留
    await fs.access(path.join(wsV2Clean.meta.rootDir, MULTI_REPO_META_FILENAME)); // 断言镜像保留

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
    const archiveArgs: unknown[] = []; // 记录宿主 archive() 收到的参数，校验补偿传入 { force: true }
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
            async archive(options?: unknown) { // 记录宿主补偿调用与参数
              archivedIds.push(id); // 登记被归档补偿的 ID
              archiveArgs.push(options); // 记录传入参数
              return { workspaceId: id, error: null }; // 真实宿主以同 ID 和空错误确认成功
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
    assert.deepEqual(archiveArgs, [{ force: true }], "建区失败补偿归档必须向 handle.archive 传入 { force: true }"); // 断言传入 force: true 防止 workspace.archive.before 拦截回滚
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

// 改动原因：新增 MRS-001 Ticket T1 完整服务端安全护栏、同源去重、双维度判定与冻结提交序 TDD 测试套件；业务背景：覆盖 TC-MRS001-01/02/04/05/06/07/08/24 与 MRP2-001 reviewedHashes 清理衔接；影响范围：tests/provisioner.test.ts
test("MRS-001 T1: provisioner 同源去重、双维度安全核验、活跃资源阻断与冻结卸载事务", async (t) => { // 独立沙箱避免污染既有集成套件
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mrs001-t1-")); // 创建隔离临时根目录
  t.after(async () => { // 用例结束强制清理临时沙箱
    await fs.rm(sandbox, { recursive: true, force: true }); // 递归清理全部临时夹具
  }); // 结束清理钩子

  // 辅助函数：按 04-test-plan.md §3.2 初始化带 bare origin 与 .env* 忽略规则的真实 Git 仓
  async function initRepoWithOrigin(name: string): Promise<{ repoDir: string; originDir: string }> { // 构造标准 DATA-MRS001-01/02 仓库
    const repoDir = path.join(sandbox, "git", name); // 主仓路径
    const originDir = path.join(sandbox, "git", `${name}-origin.git`); // bare 远端路径
    await fs.mkdir(repoDir, { recursive: true }); // 创建主仓目录
    await fs.mkdir(originDir, { recursive: true }); // 创建 bare 目录
    await runGit(repoDir, ["init", "-b", "main"]); // 初始化 main 分支
    await runGit(originDir, ["init", "--bare", "-b", "main"]); // 初始化 bare 远端
    await runGit(repoDir, ["config", "user.name", "MRS001 QA"]); // 设置提交者姓名
    await runGit(repoDir, ["config", "user.email", "mrs001-qa@example.invalid"]); // 设置提交者邮箱
    await fs.writeFile(path.join(repoDir, ".gitignore"), ".env*\n", "utf8"); // 写入 .env* 忽略规则
    await fs.writeFile(path.join(repoDir, "app.txt"), "seed\n", "utf8"); // 写入种子业务文件
    await runGit(repoDir, ["add", ".gitignore", "app.txt"]); // 暂存种子文件
    await runGit(repoDir, ["commit", "-m", "seed"]); // 创建初始提交
    await runGit(repoDir, ["remote", "add", "origin", originDir]); // 绑定 bare 远端
    await runGit(repoDir, ["push", "-u", "origin", "main"]); // 推送 main 建立 refs/remotes/origin/main
    return { repoDir: await fs.realpath(repoDir), originDir: await fs.realpath(originDir) }; // 返回规范化路径
  } // 结束仓库初始化辅助函数

  const workspaceBaseDir = path.join(sandbox, "multi-workspaces"); // 受管多仓根目录
  const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir }); // 构造默认插件配置

  await t.test("TC-MRS001-01: 同源 repoRoot（实路径/软链/linked worktree）attach 去重抛 [REPO_ALREADY_ATTACHED]", async () => { // 验证同源三类路径均被去重拦截
    const apiRepo = await initRepoWithOrigin("tc01-api"); // 初始化主仓 api
    const apiLink = path.join(sandbox, "git", "tc01-api-link"); // 构造软链路径
    await fs.symlink(apiRepo.repoDir, apiLink); // 创建指向主仓的符号链接
    const apiLinked = path.join(sandbox, "git", "tc01-api-linked"); // 构造真实 linked worktree 路径
    await runGit(apiRepo.repoDir, ["worktree", "add", "-b", "feat/linked-src", apiLinked, "main"]); // 创建同源 linked worktree

    const mock = createMockPaseoApi(); // 创建隔离 mock
    const ws = await createMultiRepoWorkspace(mock.api, settings, { // 创建已挂 api 的多仓工作区
      title: "TC01 同源去重", // 标题
      slug: "tc01-dedup", // slug
      repos: [{ projectId: "p-api", repoRoot: apiRepo.repoDir, alias: "api", baseBranch: "main", branch: "feat/tc01-api" }], // 初始成员 api
    }); // 结束工作区创建
    const wtListBefore = await runGit(apiRepo.repoDir, ["worktree", "list", "--porcelain"]); // 记录拒绝前 worktree 列表

    for (const [label, candidateRoot] of [ // 依次验证主仓实路径、软链与 linked worktree
      ["实路径", apiRepo.repoDir],
      ["软链", apiLink],
      ["linked worktree", apiLinked],
    ] as const) {
      await assert.rejects( // 断言均抛出 REPO_ALREADY_ATTACHED 且指出已挂别名 api
        () =>
          attachRepo(mock.api, {
            workspaceId: ws.workspaceId, // 目标工作区 ID
            repo: {
              projectId: "p-api-2", // 不同项目 ID
              repoRoot: candidateRoot, // 同源候选路径
              alias: "api2", // 新别名 api2
              baseBranch: "main", // 基准分支
              branch: `feat/tc01-dup-${label.length}`, // 新分支名
            },
          }),
        (err: unknown) => { // 严格校验错误码与已挂别名信息
          assert.ok(err instanceof Error); // 必须为 Error 实例
          assert.match(err.message, /\[REPO_ALREADY_ATTACHED\]/); // 必须包含错误码
          assert.match(err.message, /\bapi\b/); // 详情必须指出已挂别名 api
          return true; // 校验通过
        },
        `${label} 重复挂载必须被同源去重拦截`,
      ); // 结束去重断言
    } // 结束三类同源路径循环

    assert.equal(await runGit(apiRepo.repoDir, ["worktree", "list", "--porcelain"]), wtListBefore); // 拒绝后 Git worktree 列表零变更
    assert.equal((mock.store.get(ws.workspaceId)!.metadata.multiRepo as MultiRepoMeta).repos.length, 1); // 元数据成员数不变
  }); // 结束 TC-MRS001-01

  await t.test("TC-MRS001-02: attachRepo 合法新分支审计落盘、已占用分支/非法与重复 alias 拒绝及写失败回滚", async () => { // 验证 attach 全边界与回滚
    const apiRepo = await initRepoWithOrigin("tc02-api"); // 初始化 api
    const webRepo = await initRepoWithOrigin("tc02-web"); // 初始化 web
    const billingRepo = await initRepoWithOrigin("tc02-billing"); // 初始化 billing
    const occupiedWt = path.join(sandbox, "git", "tc02-web-occupied"); // 预建占用分支的 worktree
    await runGit(webRepo.repoDir, ["worktree", "add", "-b", "feat/occupied", occupiedWt, "main"]); // 占用 feat/occupied

    const mock = createMockPaseoApi(); // 创建隔离 mock
    const ws = await createMultiRepoWorkspace(mock.api, settings, { // 创建初始单仓工作区
      title: "TC02 Attach 边界", // 标题
      slug: "tc02-attach", // slug
      repos: [{ projectId: "p-api", repoRoot: apiRepo.repoDir, alias: "api", baseBranch: "main", branch: "feat/tc02-api" }], // 初始仓 api
    }); // 结束创建

    const attached = await attachRepo(mock.api, { // 合法新分支追加 web 并附 reason
      workspaceId: ws.workspaceId, // 工作区 ID
      repo: { projectId: "p-web", repoRoot: webRepo.repoDir, alias: "web", baseBranch: "main", branch: "feat/pay" }, // 合法配置
      reason: "联调支付前端", // 审计原因
    }); // 结束 attach
    assert.equal(attached.meta.repos.length, 2); // 成员增至 2
    assert.equal(attached.meta.serviceAuditLog.length, 1); // 审计记录新增 1 条
    assert.equal(attached.meta.serviceAuditLog[0]!.action, "attach"); // 动作类型为 attach
    assert.equal(attached.meta.serviceAuditLog[0]!.reason, "联调支付前端"); // 原因完整落盘

    await assert.rejects( // 校验已占用分支拒绝
      () => attachRepo(mock.api, { workspaceId: ws.workspaceId, repo: { projectId: "p-web", repoRoot: billingRepo.repoDir, alias: "bill-dup-alias", baseBranch: "main", branch: "feat/ok" } }).then(() =>
        attachRepo(mock.api, { workspaceId: ws.workspaceId, repo: { projectId: "p-web2", repoRoot: webRepo.repoDir, alias: "web2", baseBranch: "main", branch: "feat/occupied" } }),
      ),
      /\[REPO_ALREADY_ATTACHED\]|占用/, // 校验冲突拦截
    ); // 结束占用分支断言

    const extraRepo = await initRepoWithOrigin("tc02-extra"); // 独立仓专测已占用分支（避开同源去重）
    const extraOccupiedWt = path.join(sandbox, "git", "tc02-extra-occ"); // 预占用 worktree
    await runGit(extraRepo.repoDir, ["worktree", "add", "-b", "feat/extra-occ", extraOccupiedWt, "main"]); // 预占用分支
    await assert.rejects( // 传已占用分支必须拒绝
      () => attachRepo(mock.api, { workspaceId: ws.workspaceId, repo: { projectId: "p-extra", repoRoot: extraRepo.repoDir, alias: "extra", baseBranch: "main", branch: "feat/extra-occ" } }),
      /占用/, // 命中分支占用错误
    ); // 结束分支占用断言
    await assert.rejects( // 传非法 alias ../api 必须被 Schema 拒绝
      () => attachRepo(mock.api, { workspaceId: ws.workspaceId, repo: { projectId: "p-extra", repoRoot: extraRepo.repoDir, alias: "../api", baseBranch: "main", branch: "feat/extra-new" } }),
      /仓库别名/, // 命中路径安全别名校验
    ); // 结束非法 alias 断言
    await assert.rejects( // 传重复 alias api 必须拒绝
      () => attachRepo(mock.api, { workspaceId: ws.workspaceId, repo: { projectId: "p-extra", repoRoot: extraRepo.repoDir, alias: "api", baseBranch: "main", branch: "feat/extra-new" } }),
      /已存在别名/, // 命中重名拦截
    ); // 结束重复 alias 断言

    const failMetaApi: ProvisionerPaseoApi = { // 构造 setMetadata 写失败替身验证仅撤本次临时产物
      ...mock.api,
      workspaces: {
        ...mock.api.workspaces,
        ref(id: string) {
          const orig = mock.api.workspaces.ref(id); // 获取原句柄
          return { ...orig, async setMetadata() { throw new Error("attach meta fail"); } }; // 注入元数据写失败
        },
      },
    }; // 结束故障替身构造
    await assert.rejects( // 注入失败后回滚新 worktree 与新分支，且既有 api/web 完好
      () => attachRepo(failMetaApi, { workspaceId: ws.workspaceId, repo: { projectId: "p-extra", repoRoot: extraRepo.repoDir, alias: "extra-rb", baseBranch: "main", branch: "feat/extra-rb" } }),
      /attach meta fail/, // 原样上抛错误
    ); // 结束失败回滚断言
    assert.equal((await runGit(extraRepo.repoDir, ["worktree", "list", "--porcelain"])).includes("extra-rb"), false); // 本次临时 worktree 已撤
    assert.equal((await runGit(extraRepo.repoDir, ["branch", "--list", "feat/extra-rb"])).trim(), ""); // 本次临时分支已撤
    await fs.access(attached.added.worktreePath); // 既有兄弟仓 web 完好无损
  }); // 结束 TC-MRS001-02

  await t.test("TC-MRS001-04: 仅剩末仓预检/普通删/强删/Agent 卸载一律 [LAST_REPO_FORBIDDEN]", async () => { // 验证末仓保护全入口一致
    const apiRepo = await initRepoWithOrigin("tc04-api"); // 初始化单仓
    const mock = createMockPaseoApi(); // 创建 mock
    const ws = await createMultiRepoWorkspace(mock.api, settings, { // 创建 1-repo 容器
      title: "TC04 末仓保护", // 标题
      slug: "tc04-last-repo", // slug
      repos: [{ projectId: "p-api", repoRoot: apiRepo.repoDir, alias: "api", baseBranch: "main", branch: "feat/tc04-api" }], // 仅 1 个子仓
    }); // 结束创建
    const onlyRepoId = ws.meta.repos[0]!.id; // 记录末仓 ID

    const check = await preDetachCheck(mock.api, { workspaceId: ws.workspaceId, repoId: onlyRepoId }); // 执行移除前预检
    assert.equal(check.isLastRepo, true); // 必须识别为末仓
    assert.equal(check.canDetachClean, false); // 普通移除资格必须为 false
    assert.equal(check.canDetachWithTerminalWarning, false); // 终端告警确认资格必须为 false
    assert.equal(check.canForceDetach, false); // 强删资格必须为 false

    await assert.rejects( // 普通移除必须拒 LAST_REPO_FORBIDDEN
      () => detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: onlyRepoId, force: false }),
      /\[LAST_REPO_FORBIDDEN\]/,
    );
    await assert.rejects( // 即使强删带正确 confirmAlias 也必须拒 LAST_REPO_FORBIDDEN
      () => detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: onlyRepoId, force: true, confirmAlias: "api" }),
      /\[LAST_REPO_FORBIDDEN\]/,
    );
    await assert.rejects( // Agent 入口同样拒 LAST_REPO_FORBIDDEN
      () => detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: onlyRepoId, force: false, reason: "cleanup" }, { actor: { type: "agent", agentId: "lead-1" }, callerAgentId: "lead-1" }),
      /\[LAST_REPO_FORBIDDEN\]/,
    );
  }); // 结束 TC-MRS001-04

  await t.test("TC-MRS001-05: 双维度安全核验（含已推送但领先 baseBranch 不因 upstream 短路）、强删别名与 Agent 禁 force", async () => { // 全面覆盖 §3.2 Git 风险变体
    async function seedPair(slugSuffix: string) { // 独立构造一对干净 api/web 双仓
      const apiRepo = await initRepoWithOrigin(`tc05-api-${slugSuffix}`); // 主仓 api
      const webRepo = await initRepoWithOrigin(`tc05-web-${slugSuffix}`); // 主仓 web
      const mock = createMockPaseoApi(); // 隔离 mock
      const ws = await createMultiRepoWorkspace(mock.api, settings, { // 创建双仓工作区
        title: `TC05-${slugSuffix}`, // 标题
        slug: `tc05-${slugSuffix}`, // slug
        repos: [
          { projectId: "p-api", repoRoot: apiRepo.repoDir, alias: "api", baseBranch: "main", branch: `feat/tc05-a-${slugSuffix}` }, // 待删仓 api
          { projectId: "p-web", repoRoot: webRepo.repoDir, alias: "web", baseBranch: "main", branch: `feat/tc05-w-${slugSuffix}` }, // 保留仓 web
        ],
      }); // 结束创建
      return { apiRepo, webRepo, mock, ws, apiBinding: ws.meta.repos[0]! }; // 返回夹具句柄
    } // 结束双仓构造器

    // 变体 1：已推送到远端 upstream 但领先 baseBranch（核心 P1-01 回归：绝不因 upstream 可解析短路）
    const ahead = await seedPair("ahead-base"); // 创建独立双仓
    await runGit(ahead.apiBinding.worktreePath, ["commit", "--allow-empty", "-m", "pushed-ahead-of-base"]); // 在成员分支提交 1 个 commit
    await runGit(ahead.apiBinding.worktreePath, ["push", "-u", "origin", "HEAD"]); // 推送到 origin 建立 upstream（@{u}..HEAD = 0）
    assert.equal((await runGit(ahead.apiBinding.worktreePath, ["rev-list", "--count", "@{u}..HEAD"])).trim(), "0"); // 确认 upstream..HEAD = 0
    assert.equal((await runGit(ahead.apiBinding.worktreePath, ["rev-list", "--count", "refs/remotes/origin/main..HEAD"])).trim(), "1"); // 确认 baseBranch..HEAD = 1

    const aheadEval = await evaluateRepoDetachSafety(ahead.apiBinding); // 直接验证双维度判定函数
    assert.equal(aheadEval.safety.unpushedCount, 0); // upstream 侧未推送计数为 0
    assert.equal(aheadEval.aheadOfBaseCount, 1); // 独立核验领先 baseBranch 为 1
    assert.equal(aheadEval.aheadOfBaseUnknown, false); // baseBranch 可解析
    assert.equal(aheadEval.detachSafeToRemove, false); // 综合判定不可安全移除

    const aheadPre = await preDetachCheck(ahead.mock.api, { workspaceId: ahead.ws.workspaceId, repoId: ahead.apiBinding.id }); // 预检验证
    assert.equal(aheadPre.aheadOfBaseCount, 1); // 透传 aheadOfBaseCount
    assert.equal(aheadPre.aheadOfBaseUnknown, false); // 透传 aheadOfBaseUnknown
    assert.equal(aheadPre.detachSafeToRemove, false); // 透传 detachSafeToRemove
    assert.equal(aheadPre.canDetachClean, false); // 不可普通移除
    assert.equal(aheadPre.canForceDetach, true); // 允许人工走强删逃生舱

    await assert.rejects( // 人工普通移除必拒 [REPO_NOT_CLEAN] 且指出领先基准分支
      () => detachRepo(ahead.mock.api, { workspaceId: ahead.ws.workspaceId, repoId: ahead.apiBinding.id, force: false }),
      (err: unknown) => err instanceof Error && /\[REPO_NOT_CLEAN\]/.test(err.message) && /main/.test(err.message),
    );
    await assert.rejects( // Agent 入口普通移除同拒 [REPO_NOT_CLEAN]
      () => detachRepo(ahead.mock.api, { workspaceId: ahead.ws.workspaceId, repoId: ahead.apiBinding.id, force: false, reason: "done" }, { actor: { type: "agent", agentId: "lead-1" }, callerAgentId: "lead-1" }),
      /\[REPO_NOT_CLEAN\]/,
    );
    await assert.rejects( // Agent 传 force: true 必拒 [FORCE_FORBIDDEN_FOR_AGENT]
      () => detachRepo(ahead.mock.api, { workspaceId: ahead.ws.workspaceId, repoId: ahead.apiBinding.id, force: true, confirmAlias: "api", reason: "force" }, { actor: { type: "agent", agentId: "lead-1" }, callerAgentId: "lead-1" }),
      /\[FORCE_FORBIDDEN_FOR_AGENT\]/,
    );
    // 强删缺 alias / 大小写错 API / 错 web 均拒 [CONFIRM_ALIAS_MISMATCH]，仅精确 api 通过
    for (const badAlias of [undefined, "API", "web"] as const) {
      await assert.rejects(
        () => detachRepo(ahead.mock.api, { workspaceId: ahead.ws.workspaceId, repoId: ahead.apiBinding.id, force: true, ...(badAlias ? { confirmAlias: badAlias } : {}) }),
        /\[CONFIRM_ALIAS_MISMATCH\]/,
      );
    }
    const forcedAhead = await detachRepo(ahead.mock.api, { workspaceId: ahead.ws.workspaceId, repoId: ahead.apiBinding.id, force: true, confirmAlias: "api" }); // 精确别名强删通过
    assert.equal(forcedAhead.meta.repos.length, 1); // 强删后仅剩 web

    // 变体 2：upstream 可解析但 baseBranch 无法解析 -> aheadOfBaseCount=null, aheadOfBaseUnknown=true, detachSafeToRemove=false
    const baseUnknown = await seedPair("base-unknown"); // 创建独立双仓
    await runGit(baseUnknown.apiBinding.worktreePath, ["push", "-u", "origin", "HEAD"]); // 建立有效 upstream
    const mutatedMeta: MultiRepoMeta = { // 将绑定 baseBranch 设为不存在分支模拟基准不可解析
      ...baseUnknown.ws.meta,
      repos: baseUnknown.ws.meta.repos.map((r) => (r.id === baseUnknown.apiBinding.id ? { ...r, baseBranch: "nonexistent-base-branch" } : r)),
    };
    await baseUnknown.mock.api.workspaces.ref(baseUnknown.ws.workspaceId).setMetadata({ multiRepo: mutatedMeta }); // 更新元数据
    const baseUnknownPre = await preDetachCheck(baseUnknown.mock.api, { workspaceId: baseUnknown.ws.workspaceId, repoId: baseUnknown.apiBinding.id }); // 预检
    assert.equal(baseUnknownPre.safety.unpushedUnknown, false); // upstream 侧已知
    assert.equal(baseUnknownPre.aheadOfBaseCount, null); // 基准不可解析为 null
    assert.equal(baseUnknownPre.aheadOfBaseUnknown, true); // 未知标志为 true
    assert.equal(baseUnknownPre.detachSafeToRemove, false); // fail-closed 不可安全移除
    await assert.rejects( // 非强删必拒 [REPO_NOT_CLEAN]
      () => detachRepo(baseUnknown.mock.api, { workspaceId: baseUnknown.ws.workspaceId, repoId: baseUnknown.apiBinding.id, force: false }),
      /\[REPO_NOT_CLEAN\]/,
    );

    // 变体 3：staged / unstaged / untracked / detached-unreachable / .env* 敏感 ignored 均拒 [REPO_NOT_CLEAN]
    const staged = await seedPair("staged"); // staged 变体
    await fs.appendFile(path.join(staged.apiBinding.worktreePath, "app.txt"), "x\n", "utf8"); // 改文件
    await runGit(staged.apiBinding.worktreePath, ["add", "app.txt"]); // 仅 git add
    assert.equal((await preDetachCheck(staged.mock.api, { workspaceId: staged.ws.workspaceId, repoId: staged.apiBinding.id })).detachSafeToRemove, false);
    await assert.rejects(() => detachRepo(staged.mock.api, { workspaceId: staged.ws.workspaceId, repoId: staged.apiBinding.id, force: false }), /\[REPO_NOT_CLEAN\]/);

    const detachedUnreach = await seedPair("detached-unreach"); // detached-unreachable 变体
    await runGit(detachedUnreach.apiBinding.worktreePath, ["switch", "--detach", "HEAD"]); // 切换至 detached HEAD
    await runGit(detachedUnreach.apiBinding.worktreePath, ["commit", "--allow-empty", "-m", "detached-only"]); // 创建不可达提交
    const detachedPre = await preDetachCheck(detachedUnreach.mock.api, { workspaceId: detachedUnreach.ws.workspaceId, repoId: detachedUnreach.apiBinding.id });
    assert.equal(detachedPre.safety.unreachableCommit, true); // 识别不可达提交
    assert.equal(detachedPre.detachSafeToRemove, false); // 阻断普通删除

    const sensitive = await seedPair("env-secret"); // .env* 敏感 ignored 变体
    await fs.writeFile(path.join(sensitive.apiBinding.worktreePath, ".env.local"), "SECRET=1\n", "utf8"); // 写忽略的敏感文件
    const sensitivePre = await preDetachCheck(sensitive.mock.api, { workspaceId: sensitive.ws.workspaceId, repoId: sensitive.apiBinding.id });
    assert.equal(sensitivePre.safety.sensitiveIgnoredCount, 1); // 识别敏感忽略文件
    assert.equal(sensitivePre.detachSafeToRemove, false); // 阻断普通删除
  }); // 结束 TC-MRS001-05

  await t.test("TC-MRS001-06: 活跃 Agent 不传 statuses 两页枚举、7 级绑定、idle+activeTurn 对照、Lead 豁免与翻页失败 fail-closed", async () => { // 验证 inspectActiveRepoResources 全规则
    const apiRepo = await initRepoWithOrigin("tc06-api"); // 初始化 api
    const webRepo = await initRepoWithOrigin("tc06-web"); // 初始化 web
    const mock = createMockPaseoApi(); // 创建 mock
    const ws = await createMultiRepoWorkspace(mock.api, settings, { // 创建干净双仓
      title: "TC06 活跃 Agent", // 标题
      slug: "tc06-agents", // slug
      repos: [
        { projectId: "p-api", repoRoot: apiRepo.repoDir, alias: "api", baseBranch: "main", branch: "feat/tc06-api" }, // 待删仓 api
        { projectId: "p-web", repoRoot: webRepo.repoDir, alias: "web", baseBranch: "main", branch: "feat/tc06-web" }, // 保留仓 web
      ],
    }); // 结束创建
    const apiBinding = ws.meta.repos[0]!; // 待删子仓
    const webBinding = ws.meta.repos[1]!; // 兄弟子仓

    // 构造严格按入参过滤的 MOCK-MRS001-02：若误传 statuses 预筛则会过滤掉 idle + activeTurn 导致测试立即失败
    const observedListCalls: Array<Record<string, unknown>> = []; // 记录全部 agents.list 入参
    let page2Error: Error | null = null; // 可控第二页故障注入
    let mockAgents: Array<Record<string, unknown>> = []; // 当前测试用会话列表

    const apiWithAgents: ProvisionerPaseoApi = { // 组合支持分页 agents.list 的 API
      ...mock.api,
      agents: {
        async list(opts) { // 模拟严格服务端过滤与两页分页
          observedListCalls.push((opts ?? {}) as Record<string, unknown>); // 记录原始调用入参
          const filter = opts?.filter ?? {}; // 读取过滤条件
          // 严格模拟服务端过滤逻辑：含 includeArchived/includeBackground/includeInternal 及误传 statuses 过滤
          const filtered = mockAgents.filter((ag) => {
            if (filter.includeArchived === false && ag.archivedAt) return false; // 过滤已归档
            if (filter.includeBackground === false && ag.background) return false; // 过滤 background
            if (filter.includeInternal === false && ag.internal) return false; // 过滤 internal
            if (filter.statuses && filter.statuses.length > 0 && !filter.statuses.includes(String(ag.status))) return false; // 模拟服务端 statuses 预筛
            if (filter.workspaceId && ag.workspaceId !== filter.workspaceId) return false; // 模拟 workspaceId 过滤
            return true;
          });
          const cursor = opts?.page?.cursor; // 读取翻页游标
          if (!cursor) { // 第一页放前 2 条
            return {
              entries: filtered.slice(0, 2) as never[],
              pageInfo: filtered.length > 2 ? { hasMore: true, nextCursor: "p2" } : { hasMore: false, nextCursor: null },
            };
          }
          if (page2Error) throw page2Error; // 注入第二页翻页失败
          return {
            entries: filtered.slice(2) as never[],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
      },
    }; // 结束 apiWithAgents 构造

    // 1. 测试两页枚举 + 不传 statuses + 7 级绑定优先级 + legacy multi-repo-alias + 0.18.1 cwd 覆写 + running/initializing/active_turn
    mockAgents = [
      { id: "lead-1", workspaceId: ws.workspaceId, status: "running", cwd: ws.meta.rootDir, title: "Lead" }, // 聚合根 Lead（未绑子仓）
      { id: "worker-other", workspaceId: "ws-other", status: "running", cwd: apiBinding.worktreePath, title: "OtherWS" }, // 异 workspace 排除
      { id: "worker-archived", workspaceId: ws.workspaceId, status: "running", archivedAt: "2026-12-01T00:00:00Z", metadata: { multiRepoRepoAlias: "api" }, title: "Archived" }, // 已归档排除
      { id: "worker-priority-web", workspaceId: ws.workspaceId, status: "running", metadata: { multiRepoRepoAlias: "web" }, labels: { "multi-repo-alias": "api" }, title: "HighPrioWeb" }, // 高优先级标记指向 web，不得误判绑定 api
      { id: "w-1", workspaceId: ws.workspaceId, status: "running", cwd: ws.meta.rootDir, metadata: { multiRepoRepoAlias: "api" }, title: "MetaAlias" }, // 级别 1 + 0.18.1 cwd 回聚合根仍阻断
      { id: "w-2", workspaceId: ws.workspaceId, status: "initializing", labels: { "paseo.multi-repo.repo-alias": "api" }, title: "LabelAlias" }, // 级别 2 + initializing
      { id: "w-3", workspaceId: ws.workspaceId, status: "idle", activeTurn: { id: "t-1" }, labels: { "multi-repo-alias": "api" }, title: "LegacyAlias" }, // 级别 3 legacy + idle+activeTurn -> active_turn
      { id: "w-4", workspaceId: ws.workspaceId, status: "running", metadata: { multiRepoRepoId: apiBinding.id }, title: "MetaId" }, // 级别 4
      { id: "w-5", workspaceId: ws.workspaceId, status: "running", labels: { "paseo.multi-repo.repo-id": apiBinding.id }, title: "LabelId" }, // 级别 5
      { id: "w-6", workspaceId: ws.workspaceId, status: "running", cwd: path.join(apiBinding.worktreePath, "src"), title: "CwdMatch" }, // 级别 6 子目录 cwd
      { id: "w-7", workspaceId: ws.workspaceId, status: "running", metadata: { multiRepoWorktreePath: apiBinding.worktreePath }, title: "MetaWt" }, // 级别 7 metadata worktree
    ];

    const check7 = await preDetachCheck(apiWithAgents, { workspaceId: ws.workspaceId, repoId: apiBinding.id }); // 执行预检
    assert.equal(observedListCalls.length, 2); // 验证确有两页翻页调用
    const firstFilter = observedListCalls[0]!.filter as Record<string, unknown>; // 核对首屏入参
    assert.equal(firstFilter.includeArchived, false); // 必传 includeArchived: false
    assert.equal(firstFilter.includeBackground, true); // 必传 includeBackground: true
    assert.equal(firstFilter.includeInternal, true); // 必传 includeInternal: true
    assert.equal("statuses" in firstFilter, false, "严禁传 statuses 服务端预筛"); // 绝不传 statuses
    assert.equal("workspaceId" in firstFilter, false, "严禁传 workspaceId 服务端预筛"); // 绝不传 workspaceId
    assert.deepEqual(observedListCalls[0]!.page, { limit: 100 }); // 核对首屏 limit 100
    assert.deepEqual(observedListCalls[1]!.page, { limit: 100, cursor: "p2" }); // 核对次屏 cursor

    assert.deepEqual( // 核对 7 级匹配结果与 status 映射
      check7.blockingAgents.map((a) => [a.agentId, a.status, a.matchReason]),
      [
        ["w-1", "running", "metadata_alias"],
        ["w-2", "initializing", "label_alias"],
        ["w-3", "active_turn", "label_alias"],
        ["w-4", "running", "metadata_repo_id"],
        ["w-5", "running", "label_repo_id"],
        ["w-6", "running", "cwd"],
        ["w-7", "running", "metadata_worktree"],
      ],
    );
    assert.equal(check7.canForceDetach, false); // 有活跃会话时强删也必须禁止

    // 2. 一对一验证同一绑定 Worker：idle + activeTurn 阻断三入口，idle + activeTurn: null 放行，且聚合根 Lead 自调豁免而绑定目标的 Lead 阻断
    mockAgents = [
      { id: "lead-1", workspaceId: ws.workspaceId, status: "running", cwd: ws.meta.rootDir, title: "Lead" }, // 聚合根 Lead
      { id: "worker-1", workspaceId: ws.workspaceId, status: "idle", activeTurn: { id: "turn-99" }, metadata: { multiRepoRepoAlias: "api" }, title: "Worker1" }, // idle + activeTurn
    ];
    await assert.rejects(() => detachRepo(apiWithAgents, { workspaceId: ws.workspaceId, repoId: apiBinding.id, force: false }), /\[ACTIVE_AGENT_BLOCKED\]/);
    await assert.rejects(() => detachRepo(apiWithAgents, { workspaceId: ws.workspaceId, repoId: apiBinding.id, force: true, confirmAlias: "api" }), /\[ACTIVE_AGENT_BLOCKED\]/);
    await assert.rejects(
      () => detachRepo(apiWithAgents, { workspaceId: ws.workspaceId, repoId: apiBinding.id, force: false, reason: "rm" }, { actor: { type: "agent", agentId: "lead-1" }, callerAgentId: "lead-1" }),
      /\[ACTIVE_AGENT_BLOCKED\]/,
    );

    // 绑定到目标子仓的 Lead 自调必须阻断，不得豁免
    mockAgents = [{ id: "lead-bound", workspaceId: ws.workspaceId, status: "running", metadata: { multiRepoRepoAlias: "api" }, title: "BoundLead" }];
    await assert.rejects(
      () => detachRepo(apiWithAgents, { workspaceId: ws.workspaceId, repoId: apiBinding.id, force: false, reason: "rm" }, { actor: { type: "agent", agentId: "lead-bound" }, callerAgentId: "lead-bound" }),
      /\[ACTIVE_AGENT_BLOCKED\]/,
    );

    // 3. 第二页翻页抛错：预检、普通删、强删与 Agent 一律 fail-closed [ACTIVE_AGENT_CHECK_UNAVAILABLE]
    mockAgents = [
      { id: "lead-1", workspaceId: ws.workspaceId, status: "running", cwd: ws.meta.rootDir, title: "Lead" },
      { id: "other-1", workspaceId: "ws-other", status: "idle", title: "Other" },
      { id: "page2-agent", workspaceId: ws.workspaceId, status: "idle", title: "P2" },
    ];
    page2Error = new Error("agents list page 2 failed"); // 注入第二页异常
    await assert.rejects(() => preDetachCheck(apiWithAgents, { workspaceId: ws.workspaceId, repoId: apiBinding.id }), /\[ACTIVE_AGENT_CHECK_UNAVAILABLE\]/);
    await assert.rejects(() => detachRepo(apiWithAgents, { workspaceId: ws.workspaceId, repoId: apiBinding.id, force: false }), /\[ACTIVE_AGENT_CHECK_UNAVAILABLE\]/);
    await assert.rejects(() => detachRepo(apiWithAgents, { workspaceId: ws.workspaceId, repoId: apiBinding.id, force: true, confirmAlias: "api" }), /\[ACTIVE_AGENT_CHECK_UNAVAILABLE\]/);
    page2Error = null; // 恢复翻页正常

    // 4. idle + activeTurn: null 不进入阻断列表 + 聚合根 Lead 自调豁免放行
    mockAgents = [
      { id: "lead-1", workspaceId: ws.workspaceId, status: "running", cwd: ws.meta.rootDir, title: "Lead" },
      { id: "worker-1", workspaceId: ws.workspaceId, status: "idle", activeTurn: null, metadata: { multiRepoRepoAlias: "api" }, title: "IdleWorker" },
    ];
    const cleanPre = await preDetachCheck(apiWithAgents, { workspaceId: ws.workspaceId, repoId: apiBinding.id });
    assert.equal(cleanPre.blockingAgents.length, 0); // idle + activeTurn: null 不阻断
    assert.equal(cleanPre.canDetachClean, true); // 放行普通移除
    const detachedByLead = await detachRepo(
      apiWithAgents,
      { workspaceId: ws.workspaceId, repoId: apiBinding.id, force: false, reason: "lead cleanup" },
      { actor: { type: "agent", agentId: "lead-1" }, callerAgentId: "lead-1" },
    );
    assert.equal(detachedByLead.meta.repos.length, 1); // 仅剩 web
    assert.equal(detachedByLead.meta.repos[0]!.id, webBinding.id); // 兄弟仓完好
  }); // 结束 TC-MRS001-06

  await t.test("TC-MRS001-07 & TC-MRS001-08: 终端检测、告警确认、锁内状态漂移复验与并发互删保护", async () => { // 覆盖终端全矩阵与竞态复验
    async function seedCleanOrDirty(suffix: string, dirty: boolean) { // 构造干净或脏双仓夹具
      const apiRepo = await initRepoWithOrigin(`tc07-api-${suffix}`); // 主仓 api
      const webRepo = await initRepoWithOrigin(`tc07-web-${suffix}`); // 主仓 web
      const mock = createMockPaseoApi(); // 隔离 mock
      const ws = await createMultiRepoWorkspace(mock.api, settings, { // 创建双仓
        title: `TC07-${suffix}`, // 标题
        slug: `tc07-${suffix}`, // slug
        repos: [
          { projectId: "p-api", repoRoot: apiRepo.repoDir, alias: "api", baseBranch: "main", branch: `feat/tc07-a-${suffix}` },
          { projectId: "p-web", repoRoot: webRepo.repoDir, alias: "web", baseBranch: "main", branch: `feat/tc07-w-${suffix}` },
        ],
      });
      if (dirty) { // 按需写入未跟踪脏文件
        await fs.writeFile(path.join(ws.meta.repos[0]!.worktreePath, "dirty.txt"), "unsaved\n", "utf8");
      }
      return { mock, ws, apiBinding: ws.meta.repos[0]!, webBinding: ws.meta.repos[1]! };
    }

    // 1. 终端 cwd 命中子仓及子目录硬阻断 [ACTIVE_TERMINAL_BLOCKED]；仅聚合根终端不阻断且 rootTerminalsCount=1
    const tFixture = await seedCleanOrDirty("cwd-check", false); // 创建干净双仓
    const subDir = path.join(tFixture.apiBinding.worktreePath, "sub"); // 创建子仓子目录
    await fs.mkdir(subDir, { recursive: true }); // 确保子目录存在
    let terminalEntries: Array<{ id: string; name: string; cwd: string }> = [ // 配置命中子仓、子目录、根与兄弟仓终端
      { id: "t-api", name: "api-sh", cwd: tFixture.apiBinding.worktreePath },
      { id: "t-api-sub", name: "api-sub-sh", cwd: subDir },
      { id: "t-root", name: "root-sh", cwd: tFixture.ws.meta.rootDir },
      { id: "t-web", name: "web-sh", cwd: tFixture.webBinding.worktreePath },
    ];
    const termApi: ProvisionerPaseoApi = { // 构造可控终端列表 API
      ...tFixture.mock.api,
      terminals: { async list() { return { entries: terminalEntries }; } },
    };
    const blockedPre = await preDetachCheck(termApi, { workspaceId: tFixture.ws.workspaceId, repoId: tFixture.apiBinding.id });
    assert.deepEqual(blockedPre.blockingTerminals.map((t) => t.terminalId), ["t-api", "t-api-sub"]); // 仅子仓与子目录入阻断列表
    assert.equal(blockedPre.rootTerminalsCount, 1); // 聚合根终端仅计数提醒
    assert.equal(blockedPre.terminalCheckVerified, true); // 检查已核实
    assert.equal(blockedPre.canDetachClean, false); // 禁止普通移除
    assert.equal(blockedPre.canDetachWithTerminalWarning, false); // 禁止告警确认移除
    assert.equal(blockedPre.canForceDetach, false); // 禁止强删
    await assert.rejects(() => detachRepo(termApi, { workspaceId: tFixture.ws.workspaceId, repoId: tFixture.apiBinding.id, force: true, confirmAlias: "api" }), /\[ACTIVE_TERMINAL_BLOCKED\]/);

    terminalEntries = [{ id: "t-root", name: "root-sh", cwd: tFixture.ws.meta.rootDir }]; // 仅留聚合根终端
    const rootOnlyPre = await preDetachCheck(termApi, { workspaceId: tFixture.ws.workspaceId, repoId: tFixture.apiBinding.id });
    assert.equal(rootOnlyPre.blockingTerminals.length, 0); // 无子仓终端阻断
    assert.equal(rootOnlyPre.rootTerminalsCount, 1); // 聚合根终端数 1
    assert.equal(rootOnlyPre.canDetachClean, true); // 干净允许直接移除
    assert.equal(rootOnlyPre.canDetachWithTerminalWarning, false); // 非告警态
    assert.equal(rootOnlyPre.canForceDetach, true); // 允许强删

    // 2. 预检 ok -> 提交锁内复查分别漂移为 error / unsupported：普通移除与强删首次均拒 [TERMINAL_CHECK_WARNING_REQUIRED]，确认 true 后通过，Agent 严拒 [TERMINAL_CHECK_UNAVAILABLE]
    for (const mode of ["error", "unsupported"] as const) { // 分别测试 error 与 unsupported 两种未知态
      for (const isForce of [false, true] as const) { // 分别测试 TC-07 普通移除（干净）与 TC-08 强删（脏仓）
        const fx = await seedCleanOrDirty(`${mode}-${isForce ? "force" : "clean"}`, isForce); // 构造独立夹具
        let drift = false; // 预检期返回 ok，提交期切换为未知态
        const driftingApi: ProvisionerPaseoApi = {
          ...fx.mock.api,
          terminals: {
            async list() {
              if (!drift) return { entries: [] }; // 预检阶段正常返回 ok
              if (mode === "unsupported") { // 模拟宿主缺 workspaceTerminals 能力
                const err = new Error("Feature workspaceTerminals is unsupported");
                (err as { code?: string }).code = "UNSUPPORTED";
                throw err;
              }
              throw new Error("terminal rpc connection failed"); // 模拟一般查询错误
            },
          },
        };
        const preOk = await preDetachCheck(driftingApi, { workspaceId: fx.ws.workspaceId, repoId: fx.apiBinding.id });
        assert.equal(preOk.terminalCheckStatus, "ok"); // 预检确认 ok

        drift = true; // 模拟预检后提交前终端能力漂移
        const preDrifted = await preDetachCheck(driftingApi, { workspaceId: fx.ws.workspaceId, repoId: fx.apiBinding.id });
        assert.equal(preDrifted.terminalCheckStatus, mode); // 保留真实状态
        assert.equal(preDrifted.terminalCheckVerified, false); // 未验证
        assert.equal(preDrifted.canDetachClean, false); // 不可无告警直接删
        assert.equal(preDrifted.canDetachWithTerminalWarning, !isForce); // 仅干净仓允许走普通告警确认
        assert.equal(preDrifted.canForceDetach, true); // 均允许强删路径（需告警确认）

        // Agent 入口严格 fail-closed [TERMINAL_CHECK_UNAVAILABLE]
        await assert.rejects(
          () => detachRepo(driftingApi, { workspaceId: fx.ws.workspaceId, repoId: fx.apiBinding.id, force: false, reason: "agent rm" }, { actor: { type: "agent", agentId: "lead-1" }, callerAgentId: "lead-1" }),
          /\[TERMINAL_CHECK_UNAVAILABLE\]/,
        );

        // 人工首次提交未传 acknowledgeTerminalCheckWarning: true -> 拒 [TERMINAL_CHECK_WARNING_REQUIRED] 且附最新状态、零写入
        await assert.rejects(
          () => detachRepo(driftingApi, {
            workspaceId: fx.ws.workspaceId,
            repoId: fx.apiBinding.id,
            force: isForce,
            ...(isForce ? { confirmAlias: "api" } : {}),
            acknowledgeTerminalCheckWarning: false,
          }),
          (err: unknown) => err instanceof Error && /\[TERMINAL_CHECK_WARNING_REQUIRED\]/.test(err.message) && err.message.includes(mode),
        );
        await fs.access(fx.apiBinding.worktreePath); // 断言零磁盘写入/删除

        // 人工显式确认 acknowledgeTerminalCheckWarning: true 后重试成功
        const retried = await detachRepo(driftingApi, {
          workspaceId: fx.ws.workspaceId,
          repoId: fx.apiBinding.id,
          force: isForce,
          ...(isForce ? { confirmAlias: "api" } : {}),
          acknowledgeTerminalCheckWarning: true,
        });
        assert.equal(retried.meta.repos.length, 1); // 确认后成功移除
      }
    }

    // 3. TC-MRS001-08：两个成员并发互删，锁内复验保证最多一次成功且最少剩 1 仓
    const race = await seedCleanOrDirty("concurrent-mutual", false); // 创建双仓夹具
    const [r1, r2] = await Promise.allSettled([ // 同时卸载两个成员
      detachRepo(race.mock.api, { workspaceId: race.ws.workspaceId, repoId: race.apiBinding.id, force: false }),
      detachRepo(race.mock.api, { workspaceId: race.ws.workspaceId, repoId: race.webBinding.id, force: false }),
    ]);
    const succeeded = [r1, r2].filter((r) => r.status === "fulfilled"); // 统计成功次数
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === "rejected"); // 统计拒绝次数
    assert.equal(succeeded.length, 1); // 最多一次成功
    assert.equal(rejected.length, 1); // 另一次必须被末仓保护拦截
    assert.match(String(rejected[0]!.reason), /\[LAST_REPO_FORBIDDEN\]/); // 确认为末仓拒绝
    assert.equal((race.mock.store.get(race.ws.workspaceId)!.metadata.multiRepo as MultiRepoMeta).repos.length, 1); // 终态最少剩 1 仓
  }); // 结束 TC-MRS001-07 & TC-MRS001-08

  await t.test("TC-MRS001-24 & MRP2-001: 同源并发去重、强删冻结提交序三故障点双向补偿、reviewedHashes 清理与 51 次审计滚动", async () => { // 校验冻结提交序与审计容量
    // 1. 同源并发 attach 仅一次成功
    const dupApi = await initRepoWithOrigin("tc24-dup-api"); // 初始仓
    const dupWeb = await initRepoWithOrigin("tc24-dup-web"); // 同源并发挂载仓
    const dupMock = createMockPaseoApi(); // 隔离 mock
    const dupWs = await createMultiRepoWorkspace(dupMock.api, settings, {
      title: "TC24 同源并发",
      slug: "tc24-concurrent-dup",
      repos: [{ projectId: "p-api", repoRoot: dupApi.repoDir, alias: "api", baseBranch: "main", branch: "feat/tc24-api" }],
    });
    const [c1, c2] = await Promise.allSettled([ // 同源并发 attach 两个不同 alias
      attachRepo(dupMock.api, { workspaceId: dupWs.workspaceId, repo: { projectId: "p-w1", repoRoot: dupWeb.repoDir, alias: "web1", baseBranch: "main", branch: "feat/tc24-w1" } }),
      attachRepo(dupMock.api, { workspaceId: dupWs.workspaceId, repo: { projectId: "p-w2", repoRoot: dupWeb.repoDir, alias: "web2", baseBranch: "main", branch: "feat/tc24-w2" } }),
    ]);
    assert.equal([c1, c2].filter((r) => r.status === "fulfilled").length, 1); // 仅一次提交成功
    assert.match(String([c1, c2].find((r): r is PromiseRejectedResult => r.status === "rejected")!.reason), /\[REPO_ALREADY_ATTACHED\]/); // 另一次被同源去重拦截

    // 2. 强删冻结提交序账本 + MRP2-001 reviewedHashes 清理（仅清 ${target.id}:*，保留兄弟仓）
    async function seedDirtyPairWithReviewed(tag: string) { // 构造带脏文件与双仓已阅映射的夹具
      const a = await initRepoWithOrigin(`tc24-a-${tag}`); // 主仓 api
      const w = await initRepoWithOrigin(`tc24-w-${tag}`); // 主仓 web
      const m = createMockPaseoApi(); // 隔离 mock
      const idx = new MultiRepoIndex(); // 隔离内存索引
      const created = await createMultiRepoWorkspace(m.api, settings, {
        title: `TC24-${tag}`,
        slug: `tc24-${tag}`,
        repos: [
          { projectId: "p-a", repoRoot: a.repoDir, alias: "api", baseBranch: "main", branch: `feat/tc24-a-${tag}` },
          { projectId: "p-w", repoRoot: w.repoDir, alias: "web", baseBranch: "main", branch: `feat/tc24-w-${tag}` },
        ],
      }, idx);
      const targetRepo = created.meta.repos[0]!; // 待删仓 api
      const siblingRepo = created.meta.repos[1]!; // 保留仓 web
      const dirtyMarker = `SYNTHETIC_DIRTY_MARKER_${tag}\n`; // 脏文件合成内容
      const dirtyFilePath = path.join(targetRepo.worktreePath, "app.txt"); // 修改已跟踪 app.txt
      await fs.writeFile(dirtyFilePath, dirtyMarker, "utf8"); // 落盘未提交脏内容
      const seededMeta: MultiRepoMeta = { // 写入双仓已阅映射用于校验 MRP2-001 衔接清理
        ...created.meta,
        reviewedHashes: {
          [`${targetRepo.id}:app.txt`]: "1111111111111111", // 待删仓条目 1
          [`${targetRepo.id}:src/a.ts`]: "2222222222222222", // 待删仓条目 2
          [`${siblingRepo.id}:app.txt`]: "3333333333333333", // 兄弟仓条目（必须保留）
        },
      };
      await m.api.workspaces.ref(created.workspaceId).setMetadata({ multiRepo: seededMeta }); // 同步到宿主
      await fs.writeFile(path.join(created.meta.rootDir, MULTI_REPO_META_FILENAME), `${JSON.stringify(seededMeta, null, 2)}\n`, "utf8"); // 同步到镜像
      idx.set(created.workspaceId, seededMeta); // 同步到内存索引
      return { m, idx, wsId: created.workspaceId, prevMeta: seededMeta, targetRepo, siblingRepo, dirtyFilePath, dirtyMarker };
    }

    // 2a. 成功组：按统一账本核对 setMetadata -> writeMetaMirrorFile -> git worktree remove -> index -> event 冻结顺序，且清理 ${target.id}:* 已阅映射
    const okFx = await seedDirtyPairWithReviewed("order-ok");
    const ledger: string[] = []; // 统一执行顺序账本
    const okEvents: TopologyChangedEvent[] = []; // 收集拓扑事件
    const unsubOk = subscribeWorkspaceTopologyEvents((evt) => {
      if (evt.workspaceId === okFx.wsId) {
        ledger.push("topology_event"); // 记录事件发布时刻
        okEvents.push(evt);
      }
    });
    const trackedApi: ProvisionerPaseoApi = {
      ...okFx.m.api,
      workspaces: {
        ...okFx.m.api.workspaces,
        ref(id: string) {
          const orig = okFx.m.api.workspaces.ref(id);
          return {
            ...orig,
            async setMetadata(patch: Record<string, unknown>) {
              ledger.push("setMetadata"); // 记录远端元数据写入
              await orig.setMetadata(patch);
            },
          };
        },
      },
    };
    try {
      const res = await detachRepo(
        trackedApi,
        { workspaceId: okFx.wsId, repoId: okFx.targetRepo.id, force: true, confirmAlias: "api", reason: "force-ok" },
        {
          index: okFx.idx,
          hooks: { // 通过测试接缝按序记账镜像写与 git worktree remove
            beforeMirrorWrite: () => { ledger.push("writeMetaMirrorFile"); }, // 记账镜像写入阶段
            beforeWorktreeRemove: () => { ledger.push("gitWorktreeRemove"); }, // 记账移除 worktree 阶段
          },
        },
      );
      assert.deepEqual(ledger, ["setMetadata", "writeMetaMirrorFile", "gitWorktreeRemove", "topology_event"]); // 严格核对冻结提交序
      assert.deepEqual(res.meta.reviewedHashes, { [`${okFx.siblingRepo.id}:app.txt`]: "3333333333333333" }); // 断言仅清除了 ${target.id}:* 且完整保留兄弟仓已阅映射
      assert.equal(res.meta.serviceAuditLog.length, 1); // 审计记录新增 1 条
      assert.equal(res.meta.serviceAuditLog[0]!.force, true); // 记录 force 标志
      assert.equal(okEvents.length, 1); // 仅发布 1 次拓扑事件
      assert.equal(okFx.idx.get(okFx.wsId)?.repos.length, 1); // 索引已同步
    } finally {
      unsubOk(); // 清理订阅
    }

    // 2b. 故障点 1（setMetadata 失败）与故障点 2（镜像写失败）：零 remove 调用、脏文件字节完好、两处 meta 等于 prevMeta、零索引/事件
    for (const failPoint of ["setMetadata", "mirror"] as const) {
      const fFx = await seedDirtyPairWithReviewed(`fail-${failPoint}`);
      let removeCalled = 0; // 记录 git worktree remove 调用次数
      let eventCount = 0; // 记录拓扑事件次数
      const unsubFail = subscribeWorkspaceTopologyEvents((evt) => {
        if (evt.workspaceId === fFx.wsId) eventCount++;
      });
      const failApi: ProvisionerPaseoApi = failPoint === "setMetadata"
        ? {
            ...fFx.m.api,
            workspaces: {
              ...fFx.m.api.workspaces,
              ref(id: string) {
                const orig = fFx.m.api.workspaces.ref(id);
                return { ...orig, async setMetadata() { throw new Error("injected setMetadata boom"); } };
              },
            },
          }
        : fFx.m.api;
      try {
        await assert.rejects(
          () => detachRepo(
            failApi,
            { workspaceId: fFx.wsId, repoId: fFx.targetRepo.id, force: true, confirmAlias: "api" },
            {
              index: fFx.idx,
              hooks: {
                beforeMirrorWrite: () => {
                  if (failPoint === "mirror") throw new Error("injected mirror write boom");
                },
                beforeWorktreeRemove: () => { removeCalled++; },
              },
            },
          ),
          failPoint === "setMetadata" ? /injected setMetadata boom/ : /injected mirror write boom/,
        );
        assert.equal(removeCalled, 0, `${failPoint} 失败时绝不得调用 git worktree remove`); // 断言零 remove 调用
        assert.equal(await fs.readFile(fFx.dirtyFilePath, "utf8"), fFx.dirtyMarker); // 脏文件字节 100% 完好
        assert.deepEqual(fFx.m.store.get(fFx.wsId)!.metadata.multiRepo, fFx.prevMeta); // 宿主 metadata 等于 prevMeta
        assert.deepEqual(JSON.parse(await fs.readFile(path.join(fFx.prevMeta.rootDir, MULTI_REPO_META_FILENAME), "utf8")), fFx.prevMeta); // 镜像等于 prevMeta
        assert.deepEqual(fFx.idx.get(fFx.wsId), fFx.prevMeta); // 索引零变更
        assert.equal(eventCount, 0); // 零拓扑事件
      } finally {
        unsubFail();
      }
    }

    // 2c. 故障点 3（双写成功后 git worktree remove 失败）：双向补偿回写 prevMeta 至远端与镜像、审计未落账、零索引/事件
    const rmFailFx = await seedDirtyPairWithReviewed("fail-remove");
    let rmFailEvents = 0;
    const unsubRmFail = subscribeWorkspaceTopologyEvents((evt) => {
      if (evt.workspaceId === rmFailFx.wsId) rmFailEvents++;
    });
    try {
      await assert.rejects(
        () => detachRepo(
          rmFailFx.m.api,
          { workspaceId: rmFailFx.wsId, repoId: rmFailFx.targetRepo.id, force: true, confirmAlias: "api", reason: "should-rollback" },
          {
            index: rmFailFx.idx,
            hooks: {
              beforeWorktreeRemove: () => { throw new Error("injected git worktree remove boom"); },
            },
          },
        ),
        /injected git worktree remove boom/,
      );
      assert.equal(await fs.readFile(rmFailFx.dirtyFilePath, "utf8"), rmFailFx.dirtyMarker); // 脏文件完好
      assert.deepEqual(rmFailFx.m.store.get(rmFailFx.wsId)!.metadata.multiRepo, rmFailFx.prevMeta); // 宿主 metadata 已双向补偿回滚为 prevMeta
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(rmFailFx.prevMeta.rootDir, MULTI_REPO_META_FILENAME), "utf8")), rmFailFx.prevMeta); // 镜像已双向补偿回滚为 prevMeta
      assert.equal((rmFailFx.m.store.get(rmFailFx.wsId)!.metadata.multiRepo as MultiRepoMeta).serviceAuditLog.length, 0); // 本次审计未落账
      assert.deepEqual(rmFailFx.idx.get(rmFailFx.wsId), rmFailFx.prevMeta); // 索引零变更
      assert.equal(rmFailEvents, 0); // 零拓扑事件
    } finally {
      unsubRmFail();
    }

    // 3. 51 次成功操作滚动截断仅留最近 50 条审计（远端/镜像/索引三方一致）
    const rollApi = await initRepoWithOrigin("tc24-roll-api"); // 固定保留仓
    const rollWeb = await initRepoWithOrigin("tc24-roll-web"); // 循环挂卸仓
    const rollMock = createMockPaseoApi(); // 隔离 mock
    const rollIdx = new MultiRepoIndex(); // 隔离索引
    const rollWs = await createMultiRepoWorkspace(rollMock.api, settings, {
      title: "TC24 滚动审计",
      slug: "tc24-audit-rolling",
      repos: [{ projectId: "p-a", repoRoot: rollApi.repoDir, alias: "api", baseBranch: "main", branch: "feat/roll-api" }],
    }, rollIdx);
    // 预置 49 条历史审计条目后连续执行 1 次 attach + 1 次 detach（累计第 50、51 次操作）快速验证严格 50 条滚动截断
    const seeded49 = Array.from({ length: 49 }, (_, i) => ({
      id: `seed-aud-${i + 1}`,
      at: `2026-12-01T00:00:${String(i).padStart(2, "0")}.000Z`,
      action: "attach" as const,
      actorType: "human" as const,
      repoId: "r-seed",
      alias: "seed",
      repoRoot: rollApi.repoDir,
      branch: "feat/seed",
      reason: `op-${i + 1}`,
    }));
    const meta49: MultiRepoMeta = { ...rollWs.meta, serviceAuditLog: seeded49 }; // 注入 49 条历史记录
    await rollMock.api.workspaces.ref(rollWs.workspaceId).setMetadata({ multiRepo: meta49 });
    await fs.writeFile(path.join(rollWs.meta.rootDir, MULTI_REPO_META_FILENAME), `${JSON.stringify(meta49, null, 2)}\n`, "utf8");
    rollIdx.set(rollWs.workspaceId, meta49);

    const op50 = await attachRepo(rollMock.api, { // 第 50 次操作：正好满 50 条
      workspaceId: rollWs.workspaceId,
      repo: { projectId: "p-w", repoRoot: rollWeb.repoDir, alias: "web", baseBranch: "main", branch: "feat/roll-web-50" },
      reason: "op-50",
    }, { index: rollIdx });
    assert.equal(op50.meta.serviceAuditLog.length, MAX_SERVICE_AUDIT_LOG_ENTRIES); // 精确 50 条
    assert.equal(op50.meta.serviceAuditLog[0]!.reason, "op-1"); // 第 1 条仍在
    assert.equal(op50.meta.serviceAuditLog[49]!.reason, "op-50"); // 末条为 op-50

    const op51 = await detachRepo(rollMock.api, { // 第 51 次操作：滚动挤掉 op-1，保留 op-2..op-51
      workspaceId: rollWs.workspaceId,
      repoId: op50.added.id,
      force: false,
      reason: "op-51",
    }, { index: rollIdx });
    assert.equal(op51.meta.serviceAuditLog.length, MAX_SERVICE_AUDIT_LOG_ENTRIES); // 严格维持 50 条上限
    assert.equal(op51.meta.serviceAuditLog[0]!.reason, "op-2"); // 最旧一条 op-1 已被滚动淘汰
    assert.equal(op51.meta.serviceAuditLog[49]!.reason, "op-51"); // 最新一条为 op-51
    assert.deepEqual(rollMock.store.get(rollWs.workspaceId)!.metadata.multiRepo, op51.meta); // 远端一致
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(rollWs.meta.rootDir, MULTI_REPO_META_FILENAME), "utf8")), op51.meta); // 镜像一致
    assert.deepEqual(rollIdx.get(rollWs.workspaceId), op51.meta); // 索引一致
  }); // 结束 TC-MRS001-24 & MRP2-001 衔接测试
}); // 结束 MRS-001 T1 套件

test("MRS-001 T4-A: 存量原生单仓升级预检、linked worktree、锁内复验与严格源绑定幂等重试", async (t) => { // 覆盖 TC-MRS001-17/18/21 服务端全链路测试
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mrs001-t4a-")); // 创建隔离临时目录避免污染宿主机
  t.after(async () => { // 用例结束自动回收全部临时目录与 git 仓
    await fs.rm(sandbox, { recursive: true, force: true }); // 递归删除临时沙箱
  }); // 结束沙箱回收钩子

  const baseDir = path.join(sandbox, "multi-workspaces"); // 定义测试专用多仓工作区根目录
  const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: baseDir }); // 构造合法插件配置
  const apiRepo = await initRealGitRepo(path.join(sandbox, "repos/api"), "main"); // 初始化源服务主仓 api
  const webRepo = await initRealGitRepo(path.join(sandbox, "repos/web"), "main"); // 初始化追加兄弟服务仓 web
  const nonGitDir = path.join(sandbox, "plain-dir"); // 初始化非 Git 普通目录对照
  await fs.mkdir(nonGitDir, { recursive: true }); // 创建普通目录

  // 为 api 创建真实 linked worktree（DATA-MRS001-05：api-linked）并推进一个未推送本地提交
  const linkedWorktreeDir = path.join(sandbox, "worktrees/api-linked"); // 定义 linked worktree 路径
  await fs.mkdir(path.dirname(linkedWorktreeDir), { recursive: true }); // 确保父目录存在
  await runGit(apiRepo, ["worktree", "add", "-b", "feat/pay", linkedWorktreeDir, "main"]); // 检出特性分支 feat/pay 到 linked worktree
  await fs.writeFile(path.join(linkedWorktreeDir, "unpushed.txt"), "local unpushed feature\n", "utf8"); // 写入未推送提交文件
  await runGit(linkedWorktreeDir, ["add", "unpushed.txt"]); // 暂存新文件
  await runGit(linkedWorktreeDir, ["commit", "-m", "feat: local unpushed commit"]); // 提交到本地但不 push
  const linkedHeadSha = (await runGit(linkedWorktreeDir, ["rev-parse", "HEAD"])).trim(); // 记录当前 linked worktree HEAD SHA
  await runGit(apiRepo, ["branch", "feat/pay-multi", "main"]); // 预建同名分支验证 -2 避让规则

  // 构造支持原生单仓、多页 agents.list 与持久化 Handoff 账本的受控 Mock Paseo API
  interface UpgradeMockWorkspace { // 模拟工作区持久化记录结构
    id: string; // 工作区 ID
    projectId: string; // 所属项目 ID
    projectKind: string; // 项目类型（git / non_git）
    directory: string | null; // 工作区目录路径
    metadata: Record<string, unknown>; // 工作区元数据
  } // 结束记录结构定义

  interface UpgradeMockAgent { // 模拟会话快照记录结构
    id: string; // 会话 ID
    workspaceId: string; // 所属工作区 ID
    title: string | null; // 会话标题
    status: string; // 运行状态
    provider: string; // 提供方
    model?: string | null; // 模型名
    currentModeId?: string | null; // 当前模式
    thinkingOptionId?: string | null; // 思考强度
    options?: Record<string, unknown> | null; // 提供方扩展选项
    parentAgentId?: string | null; // 父会话 ID
    updatedAt: string; // 更新时间
    archivedAt?: string | null; // 归档时间
    background?: boolean; // 后台标记
    internal?: boolean; // 内部标记
  } // 结束会话记录定义

  const createUpgradeMockEnv = () => { // 构造共享持久化账本（支持重建服务端实例后复用）
    const workspaces = new Map<string, UpgradeMockWorkspace>(); // 持久化工作区存储
    const agents = new Map<string, UpgradeMockAgent>(); // 持久化会话存储
    let wsSeq = 0; // 新建多仓自增序号
    let createAgentSeq = 0; // 唯一创建目标 Lead 计数
    const ledger = { // 全链路调用与服务端幂等对账账本
      refreshCalls: [] as string[], // agents.ref(id).refresh 调用记录
      refetchCalls: [] as string[], // timeline.refetch 调用记录
      createCalls: [] as Array<Record<string, unknown>>, // agents.create 调用记录
      sendCalls: [] as Array<{ agentId: string; messageId?: string; text: string }>, // agents.send 调用记录
      consumedCreateByKey: new Map<string, string>(), // 按 idempotencyKey 去重后的实际 Lead 映射
      consumedSendByMessageId: new Map<string, { agentId: string; text: string }>(), // 按 messageId 去重后的实际消费摘要
      sourceWorkspaceWrites: 0, // 源工作区写操作计数（必须恒为 0）
      sourceAgentWrites: 0, // 源会话写/归档计数（必须恒为 0）
    }; // 结束账本定义
    let nextRefetchError: Error | null = null; // 一次性 timeline.refetch 故障注入
    let nextCreateBehavior: null | "consume_then_throw" = null; // 一次性 create 消费后丢回包故障注入
    let nextSendFailCount = 0; // 连续 send 失败次数注入

    const makeApi = (): ProvisionerPaseoApi => { // 每次调用可构造新服务端连接视图但共享底层持久化存储
      const makeWorkspaceHandle = (id: string): ProvisionerWorkspaceHandle => ({ // 构造工作区句柄
        id, // 绑定工作区 ID
        get directory() { // 实时读取目录
          return workspaces.get(id)?.directory ?? null; // 返回目录
        }, // 结束 getter
        get metadata() { // 实时读取元数据
          return workspaces.get(id)?.metadata ?? null; // 返回元数据
        }, // 结束 getter
        async refresh() { // 返回完整刷新快照
          const rec = workspaces.get(id); // 读取存储记录
          if (!rec) return null; // 不存在返 null
          return { // 返回含 workspaceDirectory/projectKind/projectId/metadata 的权威快照
            workspaceDirectory: rec.directory, // 真实目录路径
            directory: rec.directory, // 兼容目录字段
            projectKind: rec.projectKind, // 项目类型
            projectId: rec.projectId, // 项目 ID
            metadata: rec.metadata, // 最新元数据
          }; // 结束快照返回
        }, // 结束 refresh
        async setMetadata(patch: Record<string, unknown>) { // 写入工作区元数据
          const rec = workspaces.get(id); // 查找目标工作区
          if (!rec) throw new Error(`Workspace ${id} not found`); // 缺失抛错
          if (id.startsWith("ws-native-")) { // 监控原单仓只读不变性
            ledger.sourceWorkspaceWrites += 1; // 若误写源单仓则立刻记账触发断言失败
          } // 结束只读守卫
          rec.metadata = { ...rec.metadata, ...patch }; // 浅合并顶层键
        }, // 结束 setMetadata
        agents: { // 目标多仓下创建新 Lead 会话接口
          async create(opts: Record<string, unknown>) { // 模拟 workspaces.ref(id).agents.create
            ledger.createCalls.push({ workspaceId: id, ...opts }); // 记录 create 调用
            const key = String(opts.idempotencyKey ?? ""); // 读取幂等键
            if (nextCreateBehavior === "consume_then_throw") { // 模拟服务端已消费该幂等键但丢回包
              nextCreateBehavior = null; // 消耗本次注入
              if (!ledger.consumedCreateByKey.has(key)) { // 首次遇到幂等键实际创建 Lead
                const createdId = `lead-created-${++createAgentSeq}`; // 生成新 Lead ID
                ledger.consumedCreateByKey.set(key, createdId); // 落账幂等键
              } // 结束幂等落账
              throw new Error("network response lost after create"); // 模拟丢回包异常
            } // 结束故障注入
            if (key && ledger.consumedCreateByKey.has(key)) { // 命中既有幂等键直接幂等返回
              return { id: ledger.consumedCreateByKey.get(key)! }; // 返回已建 Lead ID
            } // 结束幂等命中
            const createdId = `lead-created-${++createAgentSeq}`; // 正常创建新 Lead
            if (key) { // 登记幂等键
              ledger.consumedCreateByKey.set(key, createdId); // 持久化幂等键映射
            } // 结束登记
            return { id: createdId }; // 返回新建句柄
          }, // 结束 create
        }, // 结束 agents
      }); // 结束 makeWorkspaceHandle

      return { // 返回完整 ProvisionerPaseoApi 测试实例
        workspaces: { // 工作区操作集
          async create(createOpts: PaseoWorkspaceCreateOptions) { // 创建新多仓工作区
            const id = `ws-multi-${++wsSeq}`; // 分配新多仓 ID
            const dir = createOpts.source.kind === "directory" ? createOpts.source.path : null; // 提取目录
            workspaces.set(id, { // 持久化新多仓记录
              id, // 工作区 ID
              projectId: "proj-multi", // 多仓目录项目 ID
              projectKind: "directory", // 聚合目录类型
              directory: dir, // 聚合目录路径
              metadata: { ...(createOpts.metadata ?? {}) }, // 写入初始元数据
            }); // 结束写入
            return makeWorkspaceHandle(id); // 返回新句柄
          }, // 结束 workspaces.create
          ref(id: string) { // 引用工作区句柄
            return makeWorkspaceHandle(id); // 返回实时句柄
          }, // 结束 workspaces.ref
          async list() { // 枚举全部工作区
            return { // 返回单页列表
              entries: Array.from(workspaces.values()).map((w) => ({ id: w.id, metadata: w.metadata })), // 投影列表项
              pageInfo: { hasMore: false, nextCursor: null }, // 无更多页
            }; // 结束返回
          }, // 结束 workspaces.list
        }, // 结束 workspaces
        agents: { // 会话操作集（两页乱序分页验证应用侧筛选排序）
          async list(opts) { // 分页列出全部会话
            const all = Array.from(agents.values()); // 收集当前全部会话
            const cursor = opts?.page?.cursor; // 读取分页游标
            const pageSize = 3; // 强制小页宽覆盖多页翻页逻辑
            const start = cursor ? Number.parseInt(cursor, 10) : 0; // 解析起始下标
            const slice = all.slice(start, start + pageSize); // 截取当前页
            const nextStart = start + pageSize; // 计算下一页起始
            return { // 返回分页响应
              entries: slice, // 当前页条目
              pageInfo: { // 分页元信息
                hasMore: nextStart < all.length, // 是否还有下一页
                nextCursor: nextStart < all.length ? String(nextStart) : null, // 下一页游标
              }, // 结束分页元信息
            }; // 结束返回
          }, // 结束 agents.list
          ref(agentId: string) { // 引用会话句柄
            return { // 返回会话句柄
              async refresh() { // 刷新单个会话快照
                ledger.refreshCalls.push(agentId); // 记录 refresh 调用
                const found = agents.get(agentId); // 查找目标会话
                return found ? { agent: found } : null; // 返回包装快照或 null
              }, // 结束 refresh
              timeline: { // 时间线子接口
                async refetch() { // 拉取源会话时间线
                  ledger.refetchCalls.push(agentId); // 记录 refetch 调用
                  if (nextRefetchError) { // 若注入 refetch 失败则抛错
                    const err = nextRefetchError; // 取出注入异常
                    nextRefetchError = null; // 消耗本次故障
                    throw err; // 抛出故障
                  } // 结束故障注入
                  return { // 返回最小合法时间线页
                    epoch: "ep-1", // 纪元
                    window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, // 窗口
                    startCursor: { epoch: "ep-1", seq: 1 }, // 起始游标
                    endCursor: { epoch: "ep-1", seq: 2 }, // 结束游标
                    hasOlder: false, // 无更早页
                    hasNewer: false, // 无更新页
                    entries: [ // 两条上下文消息
                      { seq: 1, item: { type: "user_message", text: "请将 api 单仓升级为 api+web 多仓" } }, // 用户需求
                      { seq: 2, item: { type: "assistant_message", text: "已完成方案梳理，token=QA_FAKE_TOKEN_001" } }, // 含敏感词响应
                    ], // 结束条目
                    error: null, // 无错误
                  }; // 结束时间线返回
                }, // 结束 refetch
              }, // 结束 timeline
              async send(text: string, sendOpts?: { messageId?: string }) { // 投递摘要消息
                if (agentId.startsWith("ag-src-")) { // 监控旧会话只读不变性
                  ledger.sourceAgentWrites += 1; // 严禁向源会话写入
                } // 结束只读守卫
                const messageId = sendOpts?.messageId; // 读取幂等消息 ID
                ledger.sendCalls.push({ agentId, messageId, text }); // 记录 send 调用
                if (nextSendFailCount > 0) { // 若注入 send 失败计数则抛错
                  nextSendFailCount -= 1; // 扣减失败次数
                  throw new Error("transient send failure"); // 抛出临时投递失败
                } // 结束故障注入
                if (!messageId || !ledger.consumedSendByMessageId.has(messageId)) { // 按 messageId 幂等消费
                  if (messageId) { // 登记已消费消息 ID
                    ledger.consumedSendByMessageId.set(messageId, { agentId, text }); // 落账
                  } // 结束登记
                } // 结束幂等消费
              }, // 结束 send
            }; // 结束句柄返回
          }, // 结束 agents.ref
        }, // 结束 agents
      }; // 结束 api 对象
    }; // 结束 makeApi 工厂

    return { // 返回夹具控制器
      workspaces, // 暴露工作区表
      agents, // 暴露会话表
      ledger, // 暴露对账账本
      makeApi, // 暴露新建服务端实例工厂
      setNextRefetchError(err: Error | null) { nextRefetchError = err; }, // 设置下次 refetch 故障
      setNextCreateConsumeThenThrow() { nextCreateBehavior = "consume_then_throw"; }, // 设置下次 create 消费后丢包
      setNextSendFailCount(count: number) { nextSendFailCount = count; }, // 设置连续 send 失败次数
    }; // 结束返回
  }; // 结束 createUpgradeMockEnv

  await t.test("TC-MRS001-17 & 18: 预检不可升级对照、linked worktree 还原、分支建议/避让、脏仓(含仅 git add)与 HEAD 漂移", async () => { // 验证预检与提交锁内双权威校验
    const env = createUpgradeMockEnv(); // 创建隔离测试环境
    const api = env.makeApi(); // 创建服务端 API 视图

    // 登记非 Git、已多仓、linked worktree 原生单仓与 main 主干原生单仓
    env.workspaces.set("ws-nongit", { id: "ws-nongit", projectId: "p-ng", projectKind: "non_git", directory: nonGitDir, metadata: {} }); // 非 Git 工作区
    env.workspaces.set("ws-already-multi", { // 已有 multiRepo 元数据工作区
      id: "ws-already-multi", // ID
      projectId: "p-m", // 项目 ID
      projectKind: "git", // 类型
      directory: apiRepo, // 目录
      metadata: { multiRepo: { version: 1, kind: "multi-repo", slug: "dup", rootDir: baseDir, repos: [], reviewedHashes: {} } }, // 已含多仓元数据
    }); // 结束登记
    env.workspaces.set("ws-native-linked", { id: "ws-native-linked", projectId: "proj-api", projectKind: "git", directory: linkedWorktreeDir, metadata: {} }); // linked worktree 原生单仓
    env.workspaces.set("ws-native-main", { id: "ws-native-main", projectId: "proj-api", projectKind: "git", directory: apiRepo, metadata: {} }); // main 主干原生单仓

    // 注入乱序多页候选会话对照（主会话优先、同级按 updatedAt 降序、过滤异 ws/归档/background/internal）
    env.agents.set("ag-src-sub-newest", { id: "ag-src-sub-newest", workspaceId: "ws-native-linked", title: "最新子会话", status: "idle", provider: "claude", parentAgentId: "ag-src-main-old", updatedAt: "2026-12-01T12:00:00.000Z" }); // 子会话更新更晚但优先级低于主会话
    env.agents.set("ag-other-ws", { id: "ag-other-ws", workspaceId: "ws-other", title: "异仓会话", status: "idle", provider: "claude", updatedAt: "2026-12-01T13:00:00.000Z" }); // 异 workspace 排除
    env.agents.set("ag-src-archived", { id: "ag-src-archived", workspaceId: "ws-native-linked", title: "归档会话", status: "idle", provider: "claude", archivedAt: "2026-11-30T00:00:00.000Z", updatedAt: "2026-12-01T13:00:00.000Z" }); // 已归档排除
    env.agents.set("ag-src-bg", { id: "ag-src-bg", workspaceId: "ws-native-linked", title: "后台会话", status: "idle", provider: "claude", background: true, updatedAt: "2026-12-01T13:00:00.000Z" }); // background 排除
    env.agents.set("ag-src-internal", { id: "ag-src-internal", workspaceId: "ws-native-linked", title: "内部会话", status: "idle", provider: "claude", internal: true, updatedAt: "2026-12-01T13:00:00.000Z" }); // internal 排除
    env.agents.set("ag-src-main-old", { id: "ag-src-main-old", workspaceId: "ws-native-linked", title: "较早主会话", status: "idle", provider: "claude", model: "claude-sonnet-4", updatedAt: "2026-12-01T10:00:00.000Z" }); // 较早主会话
    env.agents.set("ag-src-main-new", { id: "ag-src-main-new", workspaceId: "ws-native-linked", title: "最新主会话", status: "idle", provider: "claude", model: "claude-sonnet-4", updatedAt: "2026-12-01T11:00:00.000Z" }); // 最新主会话（应排第 1）

    // 1. 非 Git 与已多仓均不可升级
    const nonGitCheck = await preUpgradeCheck(api, { sourceWorkspaceId: "ws-nongit" }); // 预检非 Git
    assert.equal(nonGitCheck.isUpgradable, false, "非 Git 工作区必须不可升级"); // 校验不可升级
    assert.ok(nonGitCheck.reason, "不可升级必须返回明确原因"); // 校验原因非空
    const alreadyMultiCheck = await preUpgradeCheck(api, { sourceWorkspaceId: "ws-already-multi" }); // 预检已多仓
    assert.equal(alreadyMultiCheck.isUpgradable, false, "已含 multiRepo 的工作区必须不可升级"); // 校验不可升级

    // 2. linked worktree 预检：--git-common-dir 还原真实 repoRoot、feat/pay-multi 避让为 feat/pay-multi-2、候选排序正确
    const linkedCheck = await preUpgradeCheck(api, { sourceWorkspaceId: "ws-native-linked" }); // 预检 linked worktree
    assert.equal(linkedCheck.isUpgradable, true, "原生 linked worktree 应可升级"); // 校验可升级
    assert.equal(linkedCheck.repoRoot, apiRepo, "linked worktree 必须通过 --git-common-dir 还原真实主仓根"); // 校验主仓根还原
    assert.equal(linkedCheck.currentBranch, "feat/pay", "应读取当前分支名 feat/pay"); // 校验分支名
    assert.equal(linkedCheck.headSha, linkedHeadSha, "应返回精确 40 位 HEAD SHA"); // 校验 HEAD SHA
    assert.equal(linkedCheck.isDirty, false, "干净工作树 isDirty 应为 false"); // 校验干净态
    assert.equal(linkedCheck.suggestedSourceBranch, "feat/pay-multi-2", "feat/pay-multi 已被占时应自动避让为 feat/pay-multi-2"); // 校验分支避让
    assert.deepEqual(linkedCheck.candidateAgents.map((a) => a.agentId), ["ag-src-main-new", "ag-src-main-old", "ag-src-sub-newest"], "候选会话须主会话优先、同级按 updatedAt 降序且排除异仓/归档/后台/内部"); // 校验候选过滤与排序
    assert.equal(linkedCheck.defaultSourceAgentId, "ag-src-main-new", "默认源会话应取排序首项"); // 校验默认候选

    // 3. 主干 main 与 detached HEAD 分支建议（支持动态 slug、省略 slug 按目录推导、已占追加 -2）
    const mainDefaultSlugCheck = await preUpgradeCheck(api, { sourceWorkspaceId: "ws-native-main" }); // 省略 slug 预检主干
    assert.equal(mainDefaultSlugCheck.suggestedSourceBranch, "feat/api", "主干分支省略 slug 应按目录名推导 feat/api"); // 校验省略 slug 推导
    assert.equal(mainDefaultSlugCheck.defaultSourceAgentId, undefined, "无候选会话时 defaultSourceAgentId 应为 undefined"); // 校验无候选默认空
    const mainCustomSlugCheck = await preUpgradeCheck(api, { sourceWorkspaceId: "ws-native-main", slug: "pay-rollout" }); // 传入新 slug
    assert.equal(mainCustomSlugCheck.suggestedSourceBranch, "feat/pay-rollout", "传入 slug 应刷新建议为 feat/pay-rollout"); // 校验动态刷新
    await runGit(apiRepo, ["branch", "feat/pay-rollout", "main"]); // 预占 feat/pay-rollout
    const mainAvoidCheck = await preUpgradeCheck(api, { sourceWorkspaceId: "ws-native-main", slug: "pay-rollout" }); // 再次预检
    assert.equal(mainAvoidCheck.suggestedSourceBranch, "feat/pay-rollout-2", "feat/pay-rollout 已被占时应避让为 feat/pay-rollout-2"); // 校验主干建议避让

    const detachedDir = path.join(sandbox, "worktrees/api-detached"); // 创建 detached HEAD worktree
    await runGit(apiRepo, ["worktree", "add", "--detach", detachedDir, "main"]); // 检出游离 HEAD
    env.workspaces.set("ws-native-detached", { id: "ws-native-detached", projectId: "proj-api", projectKind: "git", directory: detachedDir, metadata: {} }); // 登记 detached 工作区
    const detachedCheck = await preUpgradeCheck(api, { sourceWorkspaceId: "ws-native-detached", slug: "detach-fix" }); // 预检 detached
    assert.equal(detachedCheck.currentBranch, null, "detached HEAD 的 currentBranch 必须为 null"); // 校验 null 分支
    assert.equal(detachedCheck.suggestedSourceBranch, "feat/detach-fix", "detached HEAD 应建议 feat/<slug>"); // 校验游离态建议

    // 4. 脏仓检测（仅 git add / unstaged / untracked）与锁内拦截 [SOURCE_WORKSPACE_DIRTY]
    await fs.writeFile(path.join(linkedWorktreeDir, "staged-only.txt"), "staged\n", "utf8"); // 造新文件
    await runGit(linkedWorktreeDir, ["add", "staged-only.txt"]); // 仅 git add 形成 staged 脏态
    const stagedDirtyCheck = await preUpgradeCheck(api, { sourceWorkspaceId: "ws-native-linked" }); // 预检仅 git add
    assert.equal(stagedDirtyCheck.isDirty, true, "仅 git add 必须判定 isDirty=true"); // 校验仅暂存为脏
    assert.equal(stagedDirtyCheck.stagedCount, 1, "stagedCount 必须为 1"); // 校验 stagedCount
    assert.equal(stagedDirtyCheck.unstagedCount, 0, "unstagedCount 必须为 0"); // 校验 unstagedCount
    assert.equal(stagedDirtyCheck.untrackedCount, 0, "untrackedCount 必须为 0"); // 校验 untrackedCount
    await assert.rejects( // 仅 git add 脏态提交升级必须拒 [SOURCE_WORKSPACE_DIRTY]
      () => upgradeSingleWorkspaceToMultiRepo(api, settings, {
        sourceWorkspaceId: "ws-native-linked", // 源单仓 ID
        title: "脏仓拒绝测试", // 标题
        slug: "dirty-blocked", // slug
        sourceBranch: "feat/pay-multi-2", // 目标分支
        additionalRepos: [{ projectId: "proj-web", repoRoot: webRepo, alias: "web", baseBranch: "main", branch: "feat/pay-multi-2" }], // 追加仓
        handoff: { enabled: false }, // 关闭 handoff 聚焦脏仓校验
      }),
      /\[SOURCE_WORKSPACE_DIRTY\]/, // 断言脏仓错误码
    ); // 结束仅 git add 拦截断言
    await runGit(linkedWorktreeDir, ["reset", "HEAD", "staged-only.txt"]); // 撤销暂存变为 untracked
    await fs.writeFile(path.join(linkedWorktreeDir, "README.md"), "# modified\n", "utf8"); // 制造 unstaged 改动
    const mixedDirtyCheck = await preUpgradeCheck(api, { sourceWorkspaceId: "ws-native-linked" }); // 预检 unstaged+untracked
    assert.equal(mixedDirtyCheck.isDirty, true, "混合改动必须为脏"); // 校验脏态
    assert.equal(mixedDirtyCheck.unstagedCount, 1, "unstagedCount 必须为 1"); // 校验未暂存计数
    assert.equal(mixedDirtyCheck.untrackedCount, 1, "untrackedCount 必须为 1"); // 校验未跟踪计数
    await runGit(linkedWorktreeDir, ["checkout", "--", "README.md"]); // 还原 unstaged
    await fs.rm(path.join(linkedWorktreeDir, "staged-only.txt")); // 删除 untracked 恢复干净

    // 5. 预检后目标分支被占 -> 锁内拒 [BRANCH_ALREADY_EXISTS] 且不建新目录
    await runGit(apiRepo, ["branch", "feat/occupied-later", "main"]); // 预检后占用分支
    await assert.rejects( // 提交占用分支应拒 [BRANCH_ALREADY_EXISTS]
      () => upgradeSingleWorkspaceToMultiRepo(api, settings, {
        sourceWorkspaceId: "ws-native-linked", // 源单仓
        title: "分支占用拒绝", // 标题
        slug: "branch-occupied", // slug
        sourceBranch: "feat/occupied-later", // 已被占用分支
        expectedHeadSha: linkedHeadSha, // 期望 HEAD
        additionalRepos: [{ projectId: "proj-web", repoRoot: webRepo, alias: "web", baseBranch: "main", branch: "feat/occupied-later" }], // 追加仓
        handoff: { enabled: false }, // 跳过 handoff
      }),
      /\[BRANCH_ALREADY_EXISTS\]/, // 断言分支占用错误码
    ); // 结束分支占用拦截断言
    await assert.rejects(() => fs.stat(path.join(baseDir, "branch-occupied")), /ENOENT/, "分支占用拒绝不得遗留新工作区目录"); // 校验零新目录

    // 6. 预检后原仓推进干净新提交 -> expectedHeadSha 漂移拒 [SOURCE_HEAD_CHANGED] 且零新目录
    await fs.writeFile(path.join(linkedWorktreeDir, "commit-2.txt"), "second unpushed\n", "utf8"); // 造第二个本地提交文件
    await runGit(linkedWorktreeDir, ["add", "commit-2.txt"]); // 暂存
    await runGit(linkedWorktreeDir, ["commit", "-m", "feat: second unpushed commit"]); // 提交推进 HEAD
    const newHeadSha = (await runGit(linkedWorktreeDir, ["rev-parse", "HEAD"])).trim(); // 读取新 HEAD SHA
    await assert.rejects( // 携带旧 expectedHeadSha 必须拒 [SOURCE_HEAD_CHANGED]
      () => upgradeSingleWorkspaceToMultiRepo(api, settings, {
        sourceWorkspaceId: "ws-native-linked", // 源单仓
        title: "HEAD 漂移拒绝", // 标题
        slug: "head-drifted", // slug
        sourceBranch: "feat/pay-multi-2", // 新分支
        expectedHeadSha: linkedHeadSha, // 过期旧 HEAD
        additionalRepos: [{ projectId: "proj-web", repoRoot: webRepo, alias: "web", baseBranch: "main", branch: "feat/pay-multi-2" }], // 追加仓
        handoff: { enabled: false }, // 跳过 handoff
      }),
      /\[SOURCE_HEAD_CHANGED\]/, // 断言 HEAD 漂移错误码
    ); // 结束漂移拒绝断言
    await assert.rejects(() => fs.stat(path.join(baseDir, "head-drifted")), /ENOENT/, "HEAD 漂移拒绝不得遗留新工作区目录"); // 校验零新目录

    // 7. 刷新预检拿最新 headSha 后升级：完整保留未推送 commit、发射 upgraded 事件且原单仓/旧会话只读完好
    const topologyEvents: TopologyChangedEvent[] = []; // 收集拓扑变更事件
    const unsubTopology = subscribeWorkspaceTopologyEvents((evt) => topologyEvents.push(evt)); // 订阅事件总线
    const localIdx = new MultiRepoIndex(); // 构造独立索引实例
    try { // 确保退订清理
      const upgraded = await upgradeSingleWorkspaceToMultiRepo(api, settings, { // 使用最新 HEAD 执行升级
        sourceWorkspaceId: "ws-native-linked", // 源单仓
        title: "支付重构多仓", // 新多仓标题
        slug: "pay-upgraded", // slug
        sourceAlias: "api", // 源仓别名
        sourceBranch: "feat/pay-multi-2", // 自定义新分支
        expectedHeadSha: newHeadSha, // 最新 HEAD SHA
        additionalRepos: [{ projectId: "proj-web", repoRoot: webRepo, alias: "web", baseBranch: "main", branch: "feat/pay-multi-2" }], // 追加 web
        handoff: { enabled: true, sourceAgentId: "ag-src-main-new" }, // 启用 Handoff 移交最新主会话
      }, { index: localIdx }); // 传入索引

      assert.equal(upgraded.handoff.status, "succeeded", "合法源会话 Handoff 应成功"); // 校验交接成功
      assert.ok(upgraded.handoff.newAgentId, "应返回新建目标 Lead ID"); // 校验新 Lead ID
      assert.equal(upgraded.meta.repos.length, 2, "新多仓应包含源仓与追加仓共 2 个成员"); // 校验成员数
      assert.equal(upgraded.meta.upgradedFrom?.sourceWorkspaceId, "ws-native-linked", "应记录来源工作区 ID"); // 校验来源记录
      assert.equal(upgraded.meta.upgradedFrom?.handoff?.status, "succeeded", "应持久化 handoff 成功状态"); // 校验持久化终态
      const upgradedApiWt = upgraded.meta.repos.find((r) => r.alias === "api")!.worktreePath; // 读取新多仓 api worktree
      const upgradedApiHead = (await runGit(upgradedApiWt, ["rev-parse", "HEAD"])).trim(); // 读取新 worktree HEAD
      assert.equal(upgradedApiHead, newHeadSha, "新多仓源子仓必须完整保留未推送本地提交 HEAD"); // 校验未推送提交保留
      assert.equal((await runGit(linkedWorktreeDir, ["rev-parse", "HEAD"])).trim(), newHeadSha, "原单仓 HEAD 必须保持不变"); // 校验原单仓只读
      assert.equal(env.ledger.sourceWorkspaceWrites, 0, "升级严禁修改原单仓元数据"); // 校验原工作区零写入
      assert.equal(env.ledger.sourceAgentWrites, 0, "升级严禁写入或归档旧会话"); // 校验旧会话零写入
      assert.ok(topologyEvents.some((e) => e.workspaceId === upgraded.workspaceId && e.action === "upgraded" && e.repoCount === 2), "升级成功必须发射 action=upgraded 拓扑事件"); // 校验拓扑事件
    } finally { // 退订事件监听
      unsubTopology(); // 清理监听器
    } // 结束升级成功验证
  }); // 结束 TC-MRS001-17 & 18 测试

  await t.test("TC-MRS001-17 & 21: 首次选错来源不绑定、严格双一致源绑定负例、部分成功与重建实例并发幂等重试", async () => { // 验证 P1-03 首次与重试双校验及并发幂等重试
    const env = createUpgradeMockEnv(); // 创建独立测试环境
    const api = env.makeApi(); // 创建初始服务端 API
    const cleanDir = path.join(sandbox, "worktrees/api-retry"); // 创建干净源 worktree
    await runGit(apiRepo, ["worktree", "add", "-b", "feat/retry-src", cleanDir, "main"]); // 检出分支
    env.workspaces.set("ws-native-retry", { id: "ws-native-retry", projectId: "proj-api", projectKind: "git", directory: cleanDir, metadata: {} }); // 注册源单仓
    env.agents.set("ag-src-valid", { id: "ag-src-valid", workspaceId: "ws-native-retry", title: "合法源会话", status: "idle", provider: "claude", model: "claude-sonnet-4", updatedAt: "2026-12-01T12:00:00.000Z" }); // 合法活跃会话
    env.agents.set("ag-cross-ws", { id: "ag-cross-ws", workspaceId: "ws-foreign", title: "跨仓会话", status: "idle", provider: "claude", updatedAt: "2026-12-01T12:00:00.000Z" }); // 跨工作区非法会话
    env.agents.set("ag-archived-src", { id: "ag-archived-src", workspaceId: "ws-native-retry", title: "归档会话", status: "idle", provider: "claude", archivedAt: "2026-11-30T00:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z" }); // 归档非法会话
    env.agents.set("ag-bg-src", { id: "ag-bg-src", workspaceId: "ws-native-retry", title: "后台会话", status: "idle", provider: "claude", background: true, updatedAt: "2026-12-01T12:00:00.000Z" }); // 后台非法会话

    // 1. 首次升级直接传跨工作区/归档/后台 sourceAgentId：保留新多仓、零 refetch/create/send、不持久化非法 ID
    let idx = 0; // 用例序号避免分支/slug 碰撞
    for (const badAgentId of ["ag-cross-ws", "ag-archived-src", "ag-bg-src"]) { // 逐一验证三类非法首传会话
      idx += 1; // 递增序号
      const refetchBefore = env.ledger.refetchCalls.length; // 记录调用前 refetch 计数
      const createBefore = env.ledger.createCalls.length; // 记录调用前 create 计数
      const sendBefore = env.ledger.sendCalls.length; // 记录调用前 send 计数
      const badRes = await upgradeSingleWorkspaceToMultiRepo(api, settings, { // 执行首次升级
        sourceWorkspaceId: "ws-native-retry", // 源工作区
        title: `非法源会话对照-${idx}`, // 标题
        slug: `bad-src-${idx}`, // 唯一 slug
        sourceBranch: `feat/bad-src-${idx}`, // 唯一分支
        additionalRepos: [{ projectId: "proj-web", repoRoot: webRepo, alias: "web", baseBranch: "main", branch: `feat/bad-src-${idx}` }], // 追加仓
        handoff: { enabled: true, sourceAgentId: badAgentId }, // 传入非法源会话 ID
      }); // 结束升级调用
      assert.equal(badRes.handoff.status, "failed", `${badAgentId} 必须返回 failed`); // 校验 Handoff 失败
      assert.match(badRes.handoff.error ?? "", /\[UPGRADE_SOURCE_MISMATCH\]/, `${badAgentId} 必须报 [UPGRADE_SOURCE_MISMATCH]`); // 校验错误码
      assert.ok(env.workspaces.has(badRes.workspaceId), `${badAgentId} 容错边界必须保留已建新多仓`); // 校验新多仓保留
      assert.equal(env.ledger.refetchCalls.length, refetchBefore, `${badAgentId} 零 timeline.refetch`); // 校验零 refetch
      assert.equal(env.ledger.createCalls.length, createBefore, `${badAgentId} 零 agents.create`); // 校验零 create
      assert.equal(env.ledger.sendCalls.length, sendBefore, `${badAgentId} 零 agents.send`); // 校验零 send
      const storedMeta = env.workspaces.get(badRes.workspaceId)!.metadata.multiRepo as MultiRepoMeta; // 读回持久化元数据
      assert.equal(storedMeta.upgradedFrom?.sourceAgentId, undefined, `${badAgentId} 严禁写入顶层 upgradedFrom.sourceAgentId`); // 校验顶层未绑定
      assert.equal(storedMeta.upgradedFrom?.handoff?.sourceAgentId, undefined, `${badAgentId} 严禁写入嵌套 handoff.sourceAgentId`); // 校验嵌套未绑定

      // 即使后续重试传入源工作区合法会话 ag-src-valid，因首次未持久化有效绑定，必须拒绝 [UPGRADE_SOURCE_MISMATCH]
      await assert.rejects( // 未绑定目标重试必须拒
        () => retryUpgradeHandoff(api, { targetWorkspaceId: badRes.workspaceId, sourceWorkspaceId: "ws-native-retry", sourceAgentId: "ag-src-valid" }),
        /\[UPGRADE_SOURCE_MISMATCH\]/, // 断言来源失配
      ); // 结束未绑定重试断言
    } // 结束三类非法首传验证

    // 2. skipped（用户跳过）与无候选目标重试同样拒 [UPGRADE_SOURCE_MISMATCH] 且零 refetch/create/send
    const skippedRes = await upgradeSingleWorkspaceToMultiRepo(api, settings, { // 构造 skipped 升级目标
      sourceWorkspaceId: "ws-native-retry", // 源工作区
      title: "跳过交接对照", // 标题
      slug: "skipped-handoff", // slug
      sourceBranch: "feat/skipped-handoff", // 分支
      additionalRepos: [{ projectId: "proj-web", repoRoot: webRepo, alias: "web", baseBranch: "main", branch: "feat/skipped-handoff" }], // 追加仓
      handoff: { enabled: false }, // 用户主动跳过
    }); // 结束升级
    assert.equal(skippedRes.handoff.status, "skipped", "禁用 handoff 应返回 skipped"); // 校验 skipped
    const noCandRes = await upgradeSingleWorkspaceToMultiRepo(api, settings, { // 构造未提供候选源会话的升级目标
      sourceWorkspaceId: "ws-native-retry", // 源工作区
      title: "无候选对照", // 标题
      slug: "no-cand-handoff", // slug
      sourceBranch: "feat/no-cand-handoff", // 分支
      additionalRepos: [{ projectId: "proj-web", repoRoot: webRepo, alias: "web", baseBranch: "main", branch: "feat/no-cand-handoff" }], // 追加仓
      handoff: { enabled: true }, // 启用但无 sourceAgentId
    }); // 结束升级
    assert.equal(noCandRes.handoff.status, "skipped", "无候选源会话应返回 skipped"); // 校验 skipped

    // 构造无 upgradedFrom 的普通多仓对照
    const plainMulti = await createMultiRepoWorkspace(api, settings, { // 新建普通多仓（无 upgradedFrom）
      title: "无来源普通多仓", // 标题
      slug: "plain-no-source", // slug
      repos: [{ projectId: "proj-web", repoRoot: webRepo, alias: "web", baseBranch: "main", branch: "feat/plain-no-source" }], // 单仓即可
    }); // 结束创建

    // 构造顶层 upgradedFrom.sourceAgentId 与嵌套 handoff.sourceAgentId 冲突的 P1-03 负例
    const conflictTarget = await createMultiRepoWorkspace(api, settings, { // 新建目标多仓并写入顶层冲突元数据
      title: "顶层冲突对照", // 标题
      slug: "top-level-conflict", // slug
      repos: [{ projectId: "proj-web", repoRoot: webRepo, alias: "web", baseBranch: "main", branch: "feat/top-conflict" }], // 单仓
    }); // 结束创建
    const conflictMeta: MultiRepoMeta = { // 构造顶层与嵌套冲突的 upgradedFrom
      ...conflictTarget.meta, // 保留既有字段
      upgradedFrom: { // 注入顶层与嵌套不一致绑定
        sourceWorkspaceId: "ws-native-retry", // 源工作区一致
        sourceAgentId: "ag-top-different", // 顶层绑定了另一个 Agent ID（P1-03 核心校验）
        upgradedAt: "2026-12-01T00:00:00.000Z", // 时间戳
        handoff: { // 嵌套绑定与入参一致但顶层冲突
          status: "failed", // 失败态
          sourceAgentId: "ag-src-valid", // 嵌套等于入参
          updatedAt: "2026-12-01T00:00:00.000Z", // 时间戳
        }, // 结束嵌套
      }, // 结束溯源
    }; // 结束冲突元数据
    await api.workspaces.ref(conflictTarget.workspaceId).setMetadata({ multiRepo: conflictMeta }); // 写回冲突元数据

    const negRefetchBefore = env.ledger.refetchCalls.length; // 记录负例前 refetch 数
    const negCreateBefore = env.ledger.createCalls.length; // 记录负例前 create 数
    const negSendBefore = env.ledger.sendCalls.length; // 记录负例前 send 数
    for (const neg of [ // 逐一执行 6 类严格源绑定负例
      { targetWorkspaceId: plainMulti.workspaceId, sourceWorkspaceId: "ws-native-retry", sourceAgentId: "ag-src-valid" }, // 无来源
      { targetWorkspaceId: skippedRes.workspaceId, sourceWorkspaceId: "ws-native-retry", sourceAgentId: "ag-src-valid" }, // skipped 缺绑定
      { targetWorkspaceId: noCandRes.workspaceId, sourceWorkspaceId: "ws-native-retry", sourceAgentId: "ag-src-valid" }, // 无候选缺绑定
      { targetWorkspaceId: conflictTarget.workspaceId, sourceWorkspaceId: "ws-other", sourceAgentId: "ag-src-valid" }, // 源 workspace 不符
      { targetWorkspaceId: conflictTarget.workspaceId, sourceWorkspaceId: "ws-native-retry", sourceAgentId: "ag-wrong" }, // 嵌套 sourceAgentId 不符
      { targetWorkspaceId: conflictTarget.workspaceId, sourceWorkspaceId: "ws-native-retry", sourceAgentId: "ag-src-valid" }, // P1-03 顶层 sourceAgentId 冲突
    ]) { // 断言每类负例均拒 [UPGRADE_SOURCE_MISMATCH]
      await assert.rejects(() => retryUpgradeHandoff(api, neg), /\[UPGRADE_SOURCE_MISMATCH\]/); // 校验严格拒收
    } // 结束 6 类负例验证
    assert.equal(env.ledger.refetchCalls.length, negRefetchBefore, "全部源绑定负例零 timeline.refetch"); // 校验零 refetch
    assert.equal(env.ledger.createCalls.length, negCreateBefore, "全部源绑定负例零 agents.create"); // 校验零 create
    assert.equal(env.ledger.sendCalls.length, negSendBefore, "全部源绑定负例零 agents.send"); // 校验零 send

    // 3. 部分成功阶梯恢复：refetch 失败 -> create 消费后丢回包 -> send 两次失败 -> 重建服务端实例后并发重试幂等收敛
    env.setNextRefetchError(new Error("temporary refetch error")); // 阶段 1：首次升级注入 refetch 失败
    const partialRes = await upgradeSingleWorkspaceToMultiRepo(api, settings, { // 执行首次升级
      sourceWorkspaceId: "ws-native-retry", // 源工作区
      title: "部分成功与并发幂等重试", // 标题
      slug: "partial-idempotent", // slug
      sourceBranch: "feat/partial-idempotent", // 分支
      additionalRepos: [{ projectId: "proj-web", repoRoot: webRepo, alias: "web", baseBranch: "main", branch: "feat/partial-idempotent" }], // 追加仓
      handoff: { enabled: true, sourceAgentId: "ag-src-valid" }, // 合法源会话
    }); // 结束首次升级
    assert.equal(partialRes.handoff.status, "failed", "refetch 失败后应部分成功保留新多仓"); // 校验部分成功
    assert.ok(env.workspaces.has(partialRes.workspaceId), "新多仓必须保留可进入"); // 校验新多仓存在
    const persistedKey = partialRes.meta.upgradedFrom?.handoff?.idempotencyKey; // 读取持久化幂等键
    const persistedMsgId = partialRes.meta.upgradedFrom?.handoff?.messageId; // 读取持久化 messageId
    assert.equal(persistedKey, `upgrade-handoff:${partialRes.workspaceId}:ag-src-valid`, "refetch 失败前必须已持久化稳定 idempotencyKey"); // 校验持久化 key
    assert.ok(persistedMsgId, "refetch 失败前必须已持久化 messageId"); // 校验持久化 messageId

    // 重建服务端实例（新 API 句柄 + 新 MultiRepoIndex）进入阶段 2：create 消费后丢回包
    const rebuiltApi1 = env.makeApi(); // 模拟重启/重建后的服务端实例 1
    const rebuiltIdx1 = new MultiRepoIndex(); // 全新内存索引
    env.setNextCreateConsumeThenThrow(); // 注入 create 服务端已消费但响应丢失
    const retryAfterLostCreate = await retryUpgradeHandoff(rebuiltApi1, { // 执行重试 1
      targetWorkspaceId: partialRes.workspaceId, // 目标多仓
      sourceWorkspaceId: "ws-native-retry", // 源单仓
      sourceAgentId: "ag-src-valid", // 源会话
    }, { index: rebuiltIdx1 }); // 传入新索引
    assert.equal(retryAfterLostCreate.handoff.status, "failed", "create 丢回包应返回 failed 并保留原 idempotencyKey"); // 校验失败态
    assert.equal(env.ledger.consumedCreateByKey.size, 1, "服务端已按稳定 key 实际建好 1 个 Lead"); // 校验服务端已消费 1 次

    // 重建服务端实例进入阶段 3：复用原 key 命中幂等 Lead，但注入 send 两次失败
    const rebuiltApi2 = env.makeApi(); // 模拟重启/重建后的服务端实例 2
    const rebuiltIdx2 = new MultiRepoIndex(); // 全新内存索引
    env.setNextSendFailCount(2); // 注入 send 首次+自动重试均失败
    const retryAfterSendFail = await retryUpgradeHandoff(rebuiltApi2, { // 执行重试 2
      targetWorkspaceId: partialRes.workspaceId, // 目标多仓
      sourceWorkspaceId: "ws-native-retry", // 源单仓
      sourceAgentId: "ag-src-valid", // 源会话
    }, { index: rebuiltIdx2 }); // 传入新索引
    assert.equal(retryAfterSendFail.handoff.status, "failed", "send 两次失败后应返回 failed 且已落盘 targetAgentId"); // 校验失败态
    const expectedLeadId = retryAfterSendFail.handoff.newAgentId; // 读取已落盘的目标 Lead ID
    assert.ok(expectedLeadId, "create 恢复后必须已持久化 targetAgentId"); // 校验 targetAgentId 存在
    assert.equal(env.ledger.consumedCreateByKey.size, 1, "复用原 idempotencyKey 不得产生第二个 Lead"); // 校验唯一 Lead

    // 重建服务端实例进入阶段 4：对同一目标并发发起 3 次重试，验证锁内跳过 create、复用 messageId、已成功直接幂等返回
    const rebuiltApi3 = env.makeApi(); // 模拟重启/重建后的服务端实例 3
    const rebuiltIdx3 = new MultiRepoIndex(); // 全新内存索引
    const createCountBeforeConcurrent = env.ledger.createCalls.length; // 记录并发前 create 调用数
    const sendCountBeforeConcurrent = env.ledger.sendCalls.length; // 记录并发前 send 调用数
    const [c1, c2, c3] = await Promise.all([ // 并发发起 3 次重试校验 withWorkspaceLock 串行幂等
      retryUpgradeHandoff(rebuiltApi3, { targetWorkspaceId: partialRes.workspaceId, sourceWorkspaceId: "ws-native-retry", sourceAgentId: "ag-src-valid" }, { index: rebuiltIdx3 }), // 并发重试 1
      retryUpgradeHandoff(rebuiltApi3, { targetWorkspaceId: partialRes.workspaceId, sourceWorkspaceId: "ws-native-retry", sourceAgentId: "ag-src-valid" }, { index: rebuiltIdx3 }), // 并发重试 2
      retryUpgradeHandoff(rebuiltApi3, { targetWorkspaceId: partialRes.workspaceId, sourceWorkspaceId: "ws-native-retry", sourceAgentId: "ag-src-valid" }, { index: rebuiltIdx3 }), // 并发重试 3
    ]); // 结束并发重试

    for (const res of [c1, c2, c3]) { // 三次并发调用全部返回同一成功结果
      assert.equal(res.handoff.status, "succeeded", "并发重试全部应收敛为 succeeded"); // 校验状态
      assert.equal(res.handoff.newAgentId, expectedLeadId, "并发重试全部应返回同一个目标 Lead ID"); // 校验目标 ID 一致
    } // 结束并发结果校验
    assert.equal(env.ledger.createCalls.length, createCountBeforeConcurrent, "已有 targetAgentId 的并发重试必须 0 新增 create"); // 校验零新增 create
    assert.equal(env.ledger.sendCalls.length, sendCountBeforeConcurrent + 1, "并发重试仅首位执行 1 次 send，其余 2 次命中 succeeded 幂等直返 0 新增 send"); // 校验仅 1 次实际投递
    assert.equal(env.ledger.sendCalls[env.ledger.sendCalls.length - 1]!.messageId, persistedMsgId, "最终投递必须复用最初持久化的 messageId"); // 校验 messageId 一致
    assert.equal(env.ledger.consumedSendByMessageId.size, 1, "全链路消费端最终严格只有 1 条已投递摘要"); // 校验唯一摘要
    assert.equal(env.ledger.sourceWorkspaceWrites, 0, "全链路对源单仓零写入"); // 校验原工作区只读
    assert.equal(env.ledger.sourceAgentWrites, 0, "全链路对旧会话零写入/零归档"); // 校验旧会话只读
  }); // 结束 TC-MRS001-17 & 21 套件
}); // 结束 MRS-001 T4-A 测试套件

// 改动原因：补齐 MRS-001 F1 服务端阻塞项单测（P0-01、P0-04、P1-02、P1-09、P2-02）；业务背景：以真实 @getpaseo/protocol 0.18.1 `{ agent, project }` 形状、不完整分页 fail-closed、首次 Handoff 锁与并发交错、createBranchOnly 原子竞态及同源优先错误码闭环验证；影响范围：tests/provisioner.test.ts
test("MRS-001 F1 服务端阻塞项契约套件（P0-01、P0-04、P1-02、P1-09、P2-02）", async (t) => { // 覆盖 5 项 provisioner 核心修复
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mrs001-f1-prov-")); // 创建隔离临时沙箱
  const realSandbox = await fs.realpath(sandbox); // 解析沙箱物理路径
  t.after(async () => { // 自动清理沙箱
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 递归删除
  }); // 结束清理钩子

  const baseDir = path.join(realSandbox, "multi-workspaces"); // 受管多仓根目录
  const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: baseDir, repositorySets: [] }); // 改动原因：通过 MultiRepoSettingsSchema.parse 补齐融合后的默认 ai 字段；业务背景：对齐 MRA-001 扩展后的 MultiRepoSettings 契约；影响范围：tests/provisioner.test.ts
  const repoA = await initRealGitRepo(path.join(realSandbox, "repo-a"), "main"); // 初始化真实仓 A
  const repoB = await initRealGitRepo(path.join(realSandbox, "repo-b"), "main"); // 初始化真实仓 B
  const repoC = await initRealGitRepo(path.join(realSandbox, "repo-c"), "main"); // 初始化真实仓 C

  await t.test("P0-01: 真实 SDK { agent, project } 两页数据阻断卸载零写入并恢复升级候选排序", async () => { // 验证真实协议行解包
    const mock = createMockPaseoApi(); // 创建多仓模拟宿主
    const ws = await createMultiRepoWorkspace(mock.api, settings, { // 创建双仓多仓工作区
      title: "P0-01 Real Agent Wrapper", // 标题
      slug: "p001-wrapper", // slug
      repos: [ // 双成员仓
        { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/p001-a" }, // 仓 A
        { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/p001-b" }, // 仓 B
      ], // 结束成员
    }); // 结束创建
    const targetB = ws.meta.repos.find((r) => r.alias === "svc-b")!; // 目标子仓 B

    // 构造两页严格符合 @getpaseo/protocol 0.18.1 FetchAgentsResponseMessage 的 { agent, project } 列表（外层严禁带 id/workspaceId）
    const wrappedApi: ProvisionerPaseoApi = { // 包装两页真实协议 agents.list
      ...mock.api, // 继承工作区与终端能力
      agents: { // 覆盖 agents.list 返回真实 { agent, project } 形状
        async list(opts) { // 返回两页真实数据
          if (!opts?.page?.cursor) { // 第 1 页：跨工作区 running、同工作区已归档、目标仓 idle+activeTurn（cwd 匹配）
            return sdkAgentPage([ // 每项仅外层含 { agent, project }，按真实 SDK 组装
                sdkAgentRow({ id: "ag-foreign", workspaceId: "ws-other", status: "running", cwd: targetB.worktreePath, title: "Other WS" }, "k-b", targetB.worktreePath), // 跨工作区行应被过滤
                sdkAgentRow({ id: "ag-archived", workspaceId: ws.workspaceId, status: "running", archivedAt: "2026-11-30T00:00:00.000Z", cwd: targetB.worktreePath, title: "Archived" }, "k-b", targetB.worktreePath), // 同工作区归档行应被过滤
                sdkAgentRow({ id: "ag-b-turn", workspaceId: ws.workspaceId, status: "idle", activeTurn: { turnId: "t-1", startedAt: null }, cwd: targetB.worktreePath, title: "Idle ActiveTurn Worker" }, "k-b", targetB.worktreePath), // 空闲但有 activeTurn 且重复跨页的会话必须阻断一次
              ], "page-2"); // 用 SDK pageInfo 验证游标契约
          } // 结束首页分支
          return sdkAgentPage([ // 第 2 页真实 { agent, project } 条目，按真实 SDK 组装
              sdkAgentRow({ id: "ag-b-turn", workspaceId: ws.workspaceId, status: "idle", activeTurn: { turnId: "t-1", startedAt: null }, cwd: targetB.worktreePath, title: "Idle ActiveTurn Worker" }, "k-b", targetB.worktreePath), // 空闲但有 activeTurn 且重复跨页的会话必须阻断一次
              sdkAgentRow({ id: "ag-b-running", workspaceId: ws.workspaceId, status: "running", cwd: ws.meta.rootDir, labels: { "paseo.multi-repo.repo-alias": "svc-b" }, title: "Running Label Worker" }, "k-root", ws.meta.rootDir), // 以目标服务标签识别占用
            ], null); // 用 SDK pageInfo 验证游标契约
        }, // 结束 agents.list
      }, // 结束 agents
    }; // 结束 wrappedApi

    const check = await preDetachCheck(wrappedApi, { workspaceId: ws.workspaceId, repoId: targetB.id }); // 执行只读预检
    assert.equal(check.blockingAgents.length, 2, "必须解包 { agent, project } 并精准检出两页中的 2 个活跃阻断会话且按 agent.id 去重"); // 校验检出数
    assert.deepEqual(check.blockingAgents.map((a) => a.agentId).sort(), ["ag-b-running", "ag-b-turn"], "必须检出 running 与 idle+activeTurn 两个会话"); // 校验精确 ID
    assert.equal(check.blockingAgents.find((a) => a.agentId === "ag-b-turn")?.status, "active_turn", "idle+activeTurn 必须映射为 active_turn"); // 校验状态映射
    assert.equal(check.canForceDetach, false, "存在活跃会话时严禁强删"); // 校验硬阻断

    // 锁内 detachRepo 即使 force=true 也必须硬阻断且零写入（metadata / 镜像 / worktree 均完好）
    const metaBefore = JSON.stringify(mock.store.get(ws.workspaceId)?.metadata.multiRepo); // 卸载前 metadata 快照
    const mirrorBefore = await fs.readFile(path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME), "utf8"); // 卸载前镜像快照
    await assert.rejects( // 断言锁内卸载硬阻断
      () => detachRepo(wrappedApi, { workspaceId: ws.workspaceId, repoId: targetB.id, force: true, confirmAlias: "svc-b" }, { baseDir }),
      /\[ACTIVE_AGENT_BLOCKED\]/, // 必须报活跃会话阻断码
    ); // 结束断言
    assert.equal(JSON.stringify(mock.store.get(ws.workspaceId)?.metadata.multiRepo), metaBefore, "阻断时 metadata 零写入"); // 校验零写入
    assert.equal(await fs.readFile(path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME), "utf8"), mirrorBefore, "阻断时磁盘镜像零写入"); // 校验零写镜像
    await fs.stat(targetB.worktreePath); // 校验目标 worktree 完好存在

    // 验证 preUpgradeCheck 解包两页真实 SDK 回包并排除归档、后台和内部会话。
    const nativeDir = path.join(realSandbox, "native-p001-wt"); // 原生单仓 worktree 目录
    await runGit(repoA, ["worktree", "add", "-b", "feat/native-p001", nativeDir, "main"]); // 创建真实原生单仓
    const nativeApi: ProvisionerPaseoApi = { // 构造原生单仓预检 API
      workspaces: { // 工作区接口
        create: mock.api.workspaces.create, // 复用
        ref: (id: string) => ({ // 返回原生单仓句柄
          id, // 工作区 ID
          directory: nativeDir, // 原生目录
          metadata: {}, // 非多仓
          async refresh() { // 权威刷新快照
            return { workspaceDirectory: nativeDir, projectId: "p-a", projectKind: "git", name: "Native A", metadata: {} }; // 返回原生 Git 单仓快照
          }, // 结束 refresh
          async setMetadata() {}, // 空实现
        }), // 结束 ref
      }, // 结束 workspaces
      agents: { // 两页真实 { agent, project } 候选会话
        async list(opts) { // 返回两页真实协议数据
          if (!opts?.page?.cursor) { // 第 1 页：最新合法会话、归档、后台和内部会话
            return sdkAgentPage([ // 真实 { agent, project } 数组，按真实 SDK 组装
                sdkAgentRow({ id: "ag-eligible-newest", workspaceId: "ws-native-p001", status: "idle", provider: "claude", model: "claude-sonnet-4", updatedAt: "2026-12-01T15:00:00.000Z", title: "Latest" }, "k-a", nativeDir), // 按真实更新时间排序
                sdkAgentRow({ id: "ag-archived-up", workspaceId: "ws-native-p001", status: "idle", archivedAt: "2026-11-30T00:00:00.000Z", updatedAt: "2026-12-01T16:00:00.000Z", title: "Archived" }, "k-a", nativeDir), // 归档会话不可升级
                sdkAgentRow({ id: "ag-bg-up", workspaceId: "ws-native-p001", status: "idle", background: true, updatedAt: "2026-12-01T16:00:00.000Z", title: "Bg" }, "k-a", nativeDir), // 后台会话不可升级
                sdkAgentRow({ id: "ag-int-up", workspaceId: "ws-native-p001", status: "idle", internal: true, updatedAt: "2026-12-01T16:00:00.000Z", title: "Internal" }, "k-a", nativeDir), // 内部会话不可升级
              ], "up-p2"); // 用 SDK pageInfo 验证游标契约
          } // 结束首页分支
          return sdkAgentPage([ // 第 2 页真实 SDK 回包包含两条合法会话与一条跨工作区会话
              sdkAgentRow({ id: "ag-main-old", workspaceId: "ws-native-p001", status: "idle", provider: "claude", model: "claude-sonnet-4", updatedAt: "2026-12-01T10:00:00.000Z", title: "Main Old" }, "k-a", nativeDir), // 保留较早的合法会话
              sdkAgentRow({ id: "ag-main-new", workspaceId: "ws-native-p001", status: "running", provider: "codex", model: "gpt-5", updatedAt: "2026-12-01T14:00:00.000Z", title: "Main New" }, "k-a", nativeDir), // 保留活跃的合法会话
              sdkAgentRow({ id: "ag-other-ws", workspaceId: "ws-other", status: "idle", updatedAt: "2026-12-01T16:00:00.000Z", title: "Other" }, "k-a", nativeDir), // 过滤其他工作区候选
            ], null); // 用 SDK pageInfo 验证游标契约
        }, // 结束 list
      }, // 结束 agents
    }; // 结束 nativeApi

    const preUp = await preUpgradeCheck(nativeApi, { sourceWorkspaceId: "ws-native-p001" }); // 执行升级预检
    assert.equal(preUp.isUpgradable, true, "原生单仓应可升级"); // 校验可升级
    assert.deepEqual( // 断言 SDK 快照按更新时间降序排列
      preUp.candidateAgents.map((c) => c.agentId),
      ["ag-eligible-newest", "ag-main-new", "ag-main-old"], // SDK 快照按观察到的更新时间排序
      "preUpgradeCheck 必须解包两页 { agent, project }、排除归档/后台/内部/跨仓并按 SDK 的 updatedAt 降序排序", // 真实 SDK 回包未提供顶层 parentAgentId
    ); // 结束排序断言
  }); // 结束 P0-01 测试

  await t.test("Retro P1-3 应用边界兼容行为：主会话优先于较新的子会话", async () => { // 与真实 SDK 分页测试独立验证排序
    const id = "ws-retro-session-order"; // 绑定候选会话的源工作区
    const mock = createMockPaseoApi(); // 复用应用侧工作区句柄
    mock.store.set(id, { id, directory: repoA, metadata: {} }); // 提供真实 Git 源目录
    const sourceRef = mock.api.workspaces.ref; // 保留应用夹具的原始句柄
    mock.api.workspaces.ref = (workspaceId) => ({ // 为原生单仓预检补足仓型信息
      ...sourceRef(workspaceId), // 保留工作区 ID 和路径
      async refresh() { return { workspaceDirectory: repoA, projectId: "p-a", projectKind: "git", metadata: {} }; }, // 返回应用读取的原生单仓快照
    }); // 完成源工作区装配
    // @getpaseo/plugin@0.18.1 的 AgentSnapshotPayloadSchema 顶层未暴露 parentAgentId，此处只模拟应用可消费的兼容标记。
    const agents: ProvisionerPaseoApi["agents"] = { async list() { return { // 在应用边界输入各来源父标记，不替换上方 SDK 分页夹具
      entries: [ // 刻意把更新更晚的子会话放在主会话前面
        { agent: { id: "child-field", workspaceId: id, updatedAt: "2026-12-01T16:00:00Z", parentAgentId: "main" } }, // 兼容快照父字段
        { agent: { id: "child-meta", workspaceId: id, updatedAt: "2026-12-01T15:00:00Z", metadata: { parentAgentId: "main" } } }, // 应用元数据父标记
        { agent: { id: "child-label", workspaceId: id, updatedAt: "2026-12-01T14:00:00Z", labels: { "paseo.parent-agent-id": "main" } } }, // Paseo 持久化父标签
        { agent: { id: "main", workspaceId: id, updatedAt: "2026-12-01T10:00:00Z" } }, // 更早更新的主会话应优先
      ], // 完成乱序快照
      pageInfo: { hasMore: false, nextCursor: null }, // 单页足以覆盖应用排序
    }; } }; // 完成兼容会话目录
    const result = await preUpgradeCheck({ ...mock.api, agents }, { sourceWorkspaceId: id }); // 执行生产预检入口
    assert.deepEqual(result.candidateAgents.map((agent) => agent.agentId), ["main", "child-field", "child-meta", "child-label"]); // 删除主子排序即报红
    assert.deepEqual(result.candidateAgents.slice(1).map((agent) => agent.parentAgentId), ["main", "main", "main"]); // 防止只靠输入顺序碰巧通过
  }); // 结束应用边界反例

  await t.test("P1-02: agents.list 能力缺失、空游标、重复游标与页上限截断均严格 fail-closed 抛 [ACTIVE_AGENT_CHECK_UNAVAILABLE]", async () => { // 验证不完整枚举 fail-closed
    const mock = createMockPaseoApi(); // 创建多仓模拟宿主
    const ws = await createMultiRepoWorkspace(mock.api, settings, { // 创建双仓工作区
      title: "P1-02 Fail Closed", // 标题
      slug: "p102-fail-closed", // slug
      repos: [ // 双仓
        { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/p102-a" }, // 仓 A
        { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/p102-b" }, // 仓 B
      ], // 结束双仓
    }); // 结束创建
    const targetB = ws.meta.repos.find((r) => r.alias === "svc-b")!; // 目标子仓

    // 1. 宿主缺失 agents.list 能力
    const noAgentsApi: ProvisionerPaseoApi = { workspaces: mock.api.workspaces, terminals: mock.api.terminals }; // 缺失 agents
    await assert.rejects( // 断言直接抛不可用错误
      () => preDetachCheck(noAgentsApi, { workspaceId: ws.workspaceId, repoId: targetB.id }),
      /\[ACTIVE_AGENT_CHECK_UNAVAILABLE\]/, // 严格 fail-closed
    ); // 结束能力缺失断言

    // 2. hasMore=true 但 nextCursor=null
    const nullCursorApi: ProvisionerPaseoApi = { // 构造空游标异常分页
      ...mock.api, // 继承基础能力
      agents: { // 覆盖 list
        async list() { // 返回缺失游标的 hasMore=true
          return { entries: [], pageInfo: { hasMore: true, nextCursor: null } }; // 不完整分页
        }, // 结束 list
      }, // 结束 agents
    }; // 结束 nullCursorApi
    await assert.rejects( // 断言 fail-closed
      () => preDetachCheck(nullCursorApi, { workspaceId: ws.workspaceId, repoId: targetB.id }),
      /\[ACTIVE_AGENT_CHECK_UNAVAILABLE\]/, // 严格 fail-closed
    ); // 结束空游标断言

    // 3. 游标无进展（重复游标）
    const stuckCursorApi: ProvisionerPaseoApi = { // 构造重复游标死循环页
      ...mock.api, // 继承基础能力
      agents: { // 覆盖 list
        async list() { // 永远返回同一个游标
          return { entries: [], pageInfo: { hasMore: true, nextCursor: "same-cursor" } }; // 无进展游标
        }, // 结束 list
      }, // 结束 agents
    }; // 结束 stuckCursorApi
    await assert.rejects( // 断言 fail-closed
      () => preDetachCheck(stuckCursorApi, { workspaceId: ws.workspaceId, repoId: targetB.id }),
      /\[ACTIVE_AGENT_CHECK_UNAVAILABLE\]/, // 严格 fail-closed
    ); // 结束重复游标断言

    // 4. 达到 50 页上限仍有 hasMore=true
    let pageCounter = 0; // 递增游标计数器
    const overflowPagesApi: ProvisionerPaseoApi = { // 构造超过 50 页的无限分页
      ...mock.api, // 继承基础能力
      agents: { // 覆盖 list
        async list() { // 每次返回递增游标且永不结束
          pageCounter += 1; // 递增页号
          return { entries: [], pageInfo: { hasMore: true, nextCursor: `cursor-${pageCounter}` } }; // 超过上限仍有下一页
        }, // 结束 list
      }, // 结束 agents
    }; // 结束 overflowPagesApi
    await assert.rejects( // 断言达到上限未完成枚举时 fail-closed
      () => preDetachCheck(overflowPagesApi, { workspaceId: ws.workspaceId, repoId: targetB.id }),
      /\[ACTIVE_AGENT_CHECK_UNAVAILABLE\]/, // 严格 fail-closed
    ); // 结束上限截断断言
  }); // 结束 P1-02 测试

  await t.test("P0-04: 首次 Handoff send 在途并发 attachRepo 与 setFileReviewed，最终双持久化、索引与 worktree 全保留不丢数据", async () => { // 验证首次 Handoff 锁内严格刷新合并
    const nativeDir = path.join(realSandbox, "native-p004-wt"); // 原生单仓目录
    await runGit(repoA, ["worktree", "add", "-b", "feat/native-p004", nativeDir, "main"]); // 准备原生单仓
    const workspaces = new Map<string, { id: string; directory: string; projectId?: string; projectKind?: string; metadata: Record<string, unknown> }>(); // 模拟宿主工作区存储
    workspaces.set("ws-native-p004", { id: "ws-native-p004", directory: nativeDir, projectId: "p-a", projectKind: "git", metadata: {} }); // 注册源原生工作区

    let wsSeq = 0; // 目标工作区 ID 递增器
    let notifySendStarted!: () => void; // 通知外部测试 send 已进入在途
    const sendStarted = new Promise<void>((resolve) => { notifySendStarted = resolve; }); // 等待 send 启动信号
    let releaseSend!: () => void; // 放行在途 send 的闸门
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; }); // 控制 send 暂停

    const makeWsHandle = (id: string): ProvisionerWorkspaceHandle => ({ // 构造支持严格刷新的工作区句柄
      id, // 工作区 ID
      get directory() { return workspaces.get(id)?.directory ?? null; }, // 实时目录
      get metadata() { return workspaces.get(id)?.metadata ?? null; }, // 实时元数据
      async refresh() { // 严格刷新返回最新状态副本
        const rec = workspaces.get(id); // 读取当前记录
        return rec ? { workspaceDirectory: rec.directory, projectId: rec.projectId, projectKind: rec.projectKind, metadata: structuredClone(rec.metadata) } : null; // 返回权威副本
      }, // 结束 refresh
      async setMetadata(patch: Record<string, unknown>) { // 写入权威元数据
        const rec = workspaces.get(id); // 读取记录
        if (!rec) throw new Error(`Workspace ${id} not found`); // 缺失抛错
        rec.metadata = { ...rec.metadata, ...structuredClone(patch) }; // 持久化合并
      }, // 结束 setMetadata
      agents: { // 目标工作区建会话接口
        async create() { return { id: "lead-p004-1" }; }, // 返回目标 Lead ID
      }, // 结束 agents
    }); // 结束 makeWsHandle

    const concurrentApi: ProvisionerPaseoApi = { // 构造支持并发交错验证的宿主 API
      workspaces: { // 工作区子接口
        async create(createOpts: PaseoWorkspaceCreateOptions) { // 创建新多仓工作区
          const id = `ws-p004-target-${++wsSeq}`; // 生成新工作区 ID
          const dir = createOpts.source.kind === "directory" ? createOpts.source.path : ""; // 解析聚合目录
          workspaces.set(id, { id, directory: dir, metadata: structuredClone(createOpts.metadata ?? {}) }); // 写入权威存储
          return makeWsHandle(id); // 返回句柄
        }, // 结束 create
        ref: (id: string) => makeWsHandle(id), // 返回动态句柄
      }, // 结束 workspaces
      agents: { // 会话子接口
        async list() { return { entries: [], pageInfo: { hasMore: false, nextCursor: null } }; }, // 空占用
        ref: (agentId: string) => ({ // 源/目标会话句柄
          async refresh() { // 返回合法源会话
            return { agent: { id: agentId, workspaceId: "ws-native-p004", provider: "claude", model: "claude-sonnet-4", archivedAt: null, background: false, internal: false } }; // 合法源快照
          }, // 结束 refresh
          timeline: { // 最小真实协议时间线
            async refetch() { // 返回单条记录
              return { // 真实协议页
                epoch: "ep-p004", // 纪元
                window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, // 窗口
                startCursor: { epoch: "ep-p004", seq: 1 }, // 游标
                endCursor: { epoch: "ep-p004", seq: 1 }, // 游标
                hasOlder: false, // 无更早页
                hasNewer: false, // 无更新页
                entries: [{ provider: "claude", timestamp: "2026-12-01T00:00:00Z", collapsed: [], seqStart: 1, seqEnd: 1, sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }], item: { type: "user_message", text: "并发交错测试" } } satisfies SdkTimelineEntry], // 并发夹具在编译期校验完整 SDK 条目
                error: null, // 无错
              }; // 结束页
            }, // 结束 refetch
          }, // 结束 timeline
          async send() { // 在途挂起等待并发写完成后再放行
            notifySendStarted(); // 通知外部进入 send 在途期
            await sendGate; // 等待并发 attachRepo 与 setFileReviewed 落盘
          }, // 结束 send
        }), // 结束 ref
      }, // 结束 agents
      terminals: { async list() { return { entries: [] }; } }, // 空终端列表
    }; // 结束 concurrentApi

    const localIndex = new MultiRepoIndex(); // 独立内存索引
    const upgradePromise = upgradeSingleWorkspaceToMultiRepo(concurrentApi, settings, { // 启动首次升级（含 Handoff）
      sourceWorkspaceId: "ws-native-p004", // 源原生工作区
      title: "P0-04 并发交错多仓", // 标题
      slug: "p004-concurrent", // slug
      sourceAlias: "svc-a", // 源仓别名
      sourceBranch: "feat/p004-src", // 源仓新分支
      additionalRepos: [{ projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/p004-b" }], // 追加仓 B
      handoff: { enabled: true, sourceAgentId: "ag-src-p004" }, // 启用 Handoff
    }, { index: localIndex }); // 传入索引

    await sendStarted; // 等待首次 Handoff 进入 send 在途阶段（此时新多仓已公开、targetAgentId 已落盘）
    const targetWorkspaceId = "ws-p004-target-1"; // 已公开的新多仓 ID

    // 在 send 在途期间，并发执行 attachRepo 追加第 3 个成员仓 svc-c，并调用 setFileReviewed 写入已阅记录
    const attachedC = await attachRepo(concurrentApi, { // 并发追加仓 C
      workspaceId: targetWorkspaceId, // 目标多仓 ID
      repo: { projectId: "p-c", repoRoot: repoC, alias: "svc-c", baseBranch: "main", branch: "feat/p004-c" }, // 仓 C 规格
      reason: "concurrent attach during handoff send", // 审计原因
    }, { baseDir, index: localIndex }); // 复用目标锁与索引
    assert.equal(attachedC.meta.repos.length, 3, "并发 attachRepo 应成功将成员数增至 3"); // 校验追加成功

    const repoAWorktree = attachedC.meta.repos.find((r) => r.alias === "svc-a")!.worktreePath; // 读取 svc-a worktree
    await fs.writeFile(path.join(repoAWorktree, "concurrent-note.txt"), "hello p004\n", "utf8"); // 制造一个待标记已阅的新文件
    await setFileReviewed(concurrentApi, { // 并发标记文件已阅
      workspaceId: targetWorkspaceId, // 目标多仓 ID
      repoId: attachedC.meta.repos.find((r) => r.alias === "svc-a")!.id, // svc-a ID
      path: "concurrent-note.txt", // 文件路径
      reviewed: true, // 标记已阅
    }, { baseDir, index: localIndex }); // 复用目标锁与索引

    releaseSend(); // 放行在途 send，触发最终 succeeded 持久化写回
    const upgraded = await upgradePromise; // 等待升级与首次 Handoff 全部完成

    assert.equal(upgraded.handoff.status, "succeeded", "首次 Handoff 应最终成功"); // 校验 Handoff 成功
    const hostMeta = workspaces.get(targetWorkspaceId)!.metadata.multiRepo as MultiRepoMeta; // 读宿主 metadata
    const mirrorMeta = JSON.parse(await fs.readFile(path.join(hostMeta.rootDir, MULTI_REPO_META_FILENAME), "utf8")) as MultiRepoMeta; // 读磁盘 .multi-repo.json 镜像
    const indexedMeta = localIndex.get(targetWorkspaceId)!; // 读进程内索引
    const svcAId = hostMeta.repos.find((r) => r.alias === "svc-a")!.id; // svc-a ID
    const reviewedKey = `${svcAId}:concurrent-note.txt`; // 预期已阅键名

    for (const [label, m] of [["宿主 metadata", hostMeta], ["磁盘镜像", mirrorMeta], ["MultiRepoIndex", indexedMeta], ["返回值 meta", upgraded.meta]] as const) { // 四处一致性逐一核验
      assert.equal(m.repos.length, 3, `${label} 必须完整保留并发追加的第 3 个成员仓 svc-c`); // 校验成员未丢失
      assert.equal(m.repos.some((r) => r.alias === "svc-c"), true, `${label} 必须包含 svc-c`); // 校验 svc-c 存在
      assert.equal(m.serviceAuditLog.some((a) => a.alias === "svc-c" && a.action === "attach"), true, `${label} 必须保留 svc-c 挂载审计`); // 校验审计未丢失
      assert.ok(m.reviewedHashes[reviewedKey], `${label} 必须完整保留并发写入的 reviewedHashes`); // 校验已阅记录未丢失
      assert.equal(m.upgradedFrom?.handoff?.status, "succeeded", `${label} 必须同时持久化 handoff.status === succeeded`); // 校验 handoff 终态
    } // 结束四处一致性核验
    await fs.stat(attachedC.added.worktreePath); // 校验磁盘 svc-c worktree 完好存在
  }); // 结束 P0-04 测试

  await t.test("P1-09 & P2-02: createBranchOnly 原子防 TOCTOU、人工 attach 保留检出既有分支，且同源同别名稳定返回 [REPO_ALREADY_ATTACHED]", async () => { // 验证 P1-09 底层与 P2-02 错误码顺序
    const mock = createMockPaseoApi(); // 创建多仓模拟宿主
    const ws = await createMultiRepoWorkspace(mock.api, settings, { // 创建单仓工作区
      title: "P1-09 & P2-02", // 标题
      slug: "p109-p202", // slug
      repos: [{ projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/p109-a" }], // 初始成员 A
    }); // 结束创建

    // P2-02：同源且同别名挂载必须稳定返回 [REPO_ALREADY_ATTACHED]（而非通用“工作区已存在别名”）
    await assert.rejects( // 断言同源同别名返回标准错误码
      () => attachRepo(mock.api, { workspaceId: ws.workspaceId, repo: { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/p202-dup" } }, { baseDir }),
      /\[REPO_ALREADY_ATTACHED\]/, // 同源检查置于同别名检查之前
    ); // 结束 P2-02 断言

    // 预建一个 repoB 本地已有分支供对比人工模式与 Agent createBranchOnly 模式
    await runGit(repoB, ["branch", "feat/existing-human", "main"]); // 预建本地分支
    // Agent createBranchOnly=true 遇本地已存在分支必须原子失败返回 [BRANCH_ALREADY_EXISTS] 且不删该已有分支
    await assert.rejects( // 断言 createBranchOnly 拒绝既有分支
      () => attachRepo(mock.api, { workspaceId: ws.workspaceId, repo: { projectId: "p-b", repoRoot: repoB, alias: "svc-b-agent", baseBranch: "main", branch: "feat/existing-human" } }, { baseDir, createBranchOnly: true }),
      /\[BRANCH_ALREADY_EXISTS\]/, // 原子拒绝错误码
    ); // 结束 createBranchOnly 断言
    assert.ok((await runGit(repoB, ["rev-parse", "--verify", "refs/heads/feat/existing-human"])).trim().length > 0, "失败回滚严禁误删已有分支"); // 校验分支完好

    // 人工模式（默认不传 createBranchOnly）仍保留检出已有本地分支能力
    const humanAttach = await attachRepo(mock.api, { // 人工挂载既有分支
      workspaceId: ws.workspaceId, // 工作区 ID
      repo: { projectId: "p-b", repoRoot: repoB, alias: "svc-b-human", baseBranch: "main", branch: "feat/existing-human" }, // 检出已有分支
    }, { baseDir }); // 默认人工模式
    assert.equal(humanAttach.added.branch, "feat/existing-human", "人工 attachRepo 必须继续支持检出既有本地分支"); // 校验人工模式回归
  }); // 结束 P1-09 & P2-02 测试

  await t.test("P1-05 R1: 直接调用 retryUpgradeHandoff 与 upgradeSingleWorkspaceToMultiRepo 时目标/源工作区 refresh 异步抛错必须经外层 catch 脱敏且零副作用", async () => { // 改动原因：补充服务层异步脱敏回归单测（P1-05 R1）；业务背景：防止 retryUpgradeHandoff 漏 await 导致 targetWorkspace.refresh() 异步 rejection 绕过外层 redactSecrets 脱敏块，同时锁死 upgradeSingleWorkspaceToMultiRepo 源刷新脱敏行为；影响范围：tests/provisioner.test.ts
    const sentinels = ["PROV_FAKE_TOKEN_R1_4419", "PROV_FAKE_BEARER_R1_7731", "PROV_FAKE_APIKEY_R1_9920"]; // 改动原因：构造三类虚构凭据哨兵（裸 token/Bearer/JSON api_key）；业务背景：模拟上游异常携带敏感凭据；影响范围：P1-05 R1 异步脱敏单测
    const makeSensitiveRefreshError = () => // 改动原因：统一构造含三类哨兵的异步异常；业务背景：覆盖三类主流凭据脱敏规则；影响范围：P1-05 R1 异步脱敏单测
      new Error(`upstream refresh fail token=${sentinels[0]} Authorization: Bearer ${sentinels[1]} {"api_key":"${sentinels[2]}"}`); // 改动原因：拼装含三类哨兵的原始错误文本；业务背景：验证 redactSecrets 完整清洗；影响范围：P1-05 R1 异步脱敏单测

    const retryCalls = { workspaceRefresh: 0, sourceRefresh: 0, create: 0, send: 0, setMetadata: 0 }; // 改动原因：记录 retryUpgradeHandoff 异常路径调用计数；业务背景：断言零 create/零 send/零写盘；影响范围：retryUpgradeHandoff 脱敏单测
    const retryFailApi: ProvisionerPaseoApi = { // 改动原因：构造 targetWorkspace.refresh() 异步抛敏感错误的最小宿主桩；业务背景：精准复现 P1-05 R1 外层漏 await 漏洞；影响范围：retryUpgradeHandoff 脱敏单测
      workspaces: { // 改动原因：模拟工作区 API；业务背景：拦截目标工作区刷新与写操作；影响范围：retryUpgradeHandoff 脱敏单测
        async create() { // 改动原因：兜底 create 探针；业务背景：断言异常路径零新建工作区；影响范围：retryUpgradeHandoff 脱敏单测
          throw new Error("unexpected workspace create"); // 改动原因：阻断意外调用；业务背景：保证测试严格性；影响范围：retryUpgradeHandoff 脱敏单测
        }, // 改动原因：结束 workspaces.create 桩；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
        ref: () => ({ // 改动原因：返回目标工作区句柄；业务背景：在 refresh 中抛出敏感异常；影响范围：retryUpgradeHandoff 脱敏单测
          id: "ws-r1-target", // 改动原因：固定测试目标工作区 ID；业务背景：与入参匹配；影响范围：retryUpgradeHandoff 脱敏单测
          directory: baseDir, // 改动原因：补齐 ProvisionerWorkspaceHandle 必需目录字段；业务背景：满足严格类型检查；影响范围：retryUpgradeHandoff 脱敏单测
          metadata: null, // 改动原因：补齐 ProvisionerWorkspaceHandle 必需元数据字段；业务背景：满足严格类型检查；影响范围：retryUpgradeHandoff 脱敏单测
          async refresh() { // 改动原因：异步抛出携带三类哨兵的刷新错误；业务背景：触发 withWorkspaceLock 内部异步拒绝；影响范围：retryUpgradeHandoff 脱敏单测
            retryCalls.workspaceRefresh += 1; // 改动原因：累加目标刷新计数；业务背景：确认确实命中刷新路径；影响范围：retryUpgradeHandoff 脱敏单测
            throw makeSensitiveRefreshError(); // 改动原因：抛出含哨兵凭据异常；业务背景：校验外层 await + catch 脱敏生效；影响范围：retryUpgradeHandoff 脱敏单测
          }, // 改动原因：结束 targetWorkspace.refresh 桩；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
          async setMetadata() { // 改动原因：监控 metadata 写入；业务背景：断言异常路径零写盘；影响范围：retryUpgradeHandoff 脱敏单测
            retryCalls.setMetadata += 1; // 改动原因：累加写盘计数；业务背景：用于断言为 0；影响范围：retryUpgradeHandoff 脱敏单测
          }, // 改动原因：结束 setMetadata 桩；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
          agents: { // 改动原因：监控目标工作区会话创建；业务背景：断言异常路径零 create；影响范围：retryUpgradeHandoff 脱敏单测
            async create() { // 改动原因：记录非法 create 调用；业务背景：断言为 0；影响范围：retryUpgradeHandoff 脱敏单测
              retryCalls.create += 1; // 改动原因：累加 create 计数；业务背景：用于断言为 0；影响范围：retryUpgradeHandoff 脱敏单测
              return { id: "ag-should-not-create" }; // 改动原因：占位返回；业务背景：满足类型签名；影响范围：retryUpgradeHandoff 脱敏单测
            }, // 改动原因：结束 agents.create 桩；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
          }, // 改动原因：结束 agents 桩；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
        }), // 改动原因：结束 workspaces.ref 桩；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
      }, // 改动原因：结束 workspaces 桩；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
      agents: { // 改动原因：监控源会话刷新与消息发送；业务背景：断言异常路径零 sourceRefresh 与零 send；影响范围：retryUpgradeHandoff 脱敏单测
        ref: () => ({ // 改动原因：返回源会话句柄桩；业务背景：监控意外调用；影响范围：retryUpgradeHandoff 脱敏单测
          async refresh() { // 改动原因：记录源会话刷新次数；业务背景：断言为 0；影响范围：retryUpgradeHandoff 脱敏单测
            retryCalls.sourceRefresh += 1; // 改动原因：累加 sourceRefresh 计数；业务背景：用于断言为 0；影响范围：retryUpgradeHandoff 脱敏单测
            return null; // 改动原因：占位返回；业务背景：满足类型签名；影响范围：retryUpgradeHandoff 脱敏单测
          }, // 改动原因：结束 sourceAgent.refresh 桩；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
          async send() { // 改动原因：记录消息发送次数；业务背景：断言为 0；影响范围：retryUpgradeHandoff 脱敏单测
            retryCalls.send += 1; // 改动原因：累加 send 计数；业务背景：用于断言为 0；影响范围：retryUpgradeHandoff 脱敏单测
          }, // 改动原因：结束 send 桩；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
        }), // 改动原因：结束 agents.ref 桩；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
      }, // 改动原因：结束 agents 桩；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
    }; // 改动原因：结束 retryFailApi 桩构造；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测

    let retryErr: unknown = null; // 改动原因：捕获 retryUpgradeHandoff 拒绝异常；业务背景：核对脱敏与标记；影响范围：retryUpgradeHandoff 脱敏单测
    try { // 改动原因：直接调用服务端函数（绕过 index.server.ts RPC 包装层）；业务背景：直接验证 provisioner.ts 服务层边界脱敏；影响范围：retryUpgradeHandoff 脱敏单测
      await retryUpgradeHandoff(retryFailApi, { // 改动原因：调用 retryUpgradeHandoff；业务背景：触发 targetWorkspace.refresh() 异步拒绝；影响范围：retryUpgradeHandoff 脱敏单测
        targetWorkspaceId: "ws-r1-target", // 改动原因：传入目标工作区 ID；业务背景：匹配故障桩；影响范围：retryUpgradeHandoff 脱敏单测
        sourceWorkspaceId: "ws-r1-source", // 改动原因：传入源工作区 ID；业务背景：满足契约入参；影响范围：retryUpgradeHandoff 脱敏单测
        sourceAgentId: "ag-r1-source", // 改动原因：传入源会话 ID；业务背景：满足契约入参；影响范围：retryUpgradeHandoff 脱敏单测
      }, { baseDir }); // 改动原因：透传测试 baseDir；业务背景：保持与真实运行一致；影响范围：retryUpgradeHandoff 脱敏单测
    } catch (err) { // 改动原因：接收预期拒绝异常；业务背景：供下方严格断言；影响范围：retryUpgradeHandoff 脱敏单测
      retryErr = err; // 改动原因：保存异常对象；业务背景：供后续文本与标记断言；影响范围：retryUpgradeHandoff 脱敏单测
    } // 改动原因：结束异常捕获；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
    assert.ok(retryErr instanceof Error, "retryUpgradeHandoff 在目标刷新异步抛错时必须 rejected"); // 改动原因：断言返回 rejected Error；业务背景：防止静默吞错；影响范围：retryUpgradeHandoff 脱敏单测
    const retryMsg = (retryErr as Error).message; // 改动原因：读取脱敏后的异常消息；业务背景：核对错误前缀、脱敏标记与零哨兵泄露；影响范围：retryUpgradeHandoff 脱敏单测
    assert.ok(retryMsg.includes("无法刷新工作区"), `retryUpgradeHandoff 异常应保留业务错误语义，实际: ${retryMsg}`); // 改动原因：校验可读业务语义未丢失；业务背景：符合排障体验与探针契约；影响范围：retryUpgradeHandoff 脱敏单测
    assert.ok(retryMsg.includes("[REDACTED]"), `retryUpgradeHandoff 异常必须包含 [REDACTED] 标记，实际: ${retryMsg}`); // 改动原因：校验脱敏标记存在；业务背景：证明外层 catch 真正拦截到异步 rejection；影响范围：retryUpgradeHandoff 脱敏单测
    for (const s of sentinels) { // 改动原因：遍历校验三类哨兵凭据；业务背景：确保零原值泄露；影响范围：retryUpgradeHandoff 脱敏单测
      assert.ok(!retryMsg.includes(s), `retryUpgradeHandoff 异常严禁泄露哨兵 ${s}，实际: ${retryMsg}`); // 改动原因：断言不含哨兵原文；业务背景：P1-05 核心安全红线；影响范围：retryUpgradeHandoff 脱敏单测
    } // 改动原因：结束哨兵遍历；业务背景：结构收尾；影响范围：retryUpgradeHandoff 脱敏单测
    assert.deepEqual(retryCalls, { workspaceRefresh: 1, sourceRefresh: 0, create: 0, send: 0, setMetadata: 0 }, "retryUpgradeHandoff 目标刷新异常时必须零 create/零 send/零写盘"); // 改动原因：断言精确零副作用；业务背景：确保刷新失败后立即中止；影响范围：retryUpgradeHandoff 脱敏单测

    // 同步覆盖 upgradeSingleWorkspaceToMultiRepo 直接调用时源工作区 refresh() 异步抛敏感异常的服务层脱敏保障
    const upgradeCalls = { sourceRefresh: 0, workspaceCreate: 0, agentCreate: 0, send: 0, setMetadata: 0 }; // 改动原因：记录 upgradeSingleWorkspaceToMultiRepo 异常路径调用计数；业务背景：断言零 create/零 send/零写盘；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
    const upgradeFailApi: ProvisionerPaseoApi = { // 改动原因：构造源工作区 refresh() 异步抛敏感错误的最小宿主桩；业务背景：锁死升级入口服务层异步脱敏回归；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
      workspaces: { // 改动原因：模拟工作区 API；业务背景：拦截源工作区刷新与新建工作区调用；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        async create() { // 改动原因：监控新建多仓工作区；业务背景：断言刷新失败时零创建；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          upgradeCalls.workspaceCreate += 1; // 改动原因：累加创建计数；业务背景：用于断言为 0；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          throw new Error("unexpected workspace create"); // 改动原因：阻断意外调用；业务背景：保证测试严格性；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        }, // 改动原因：结束 workspaces.create 桩；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        ref: () => ({ // 改动原因：返回源工作区句柄桩；业务背景：触发 sourceHandle.refresh() 异步拒绝；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          id: "ws-r1-upgrade-src", // 改动原因：固定源工作区 ID；业务背景：与入参匹配；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          directory: baseDir, // 改动原因：补齐 ProvisionerWorkspaceHandle 必需目录字段；业务背景：满足严格类型检查；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          metadata: null, // 改动原因：补齐 ProvisionerWorkspaceHandle 必需元数据字段；业务背景：满足严格类型检查；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          async refresh() { // 改动原因：异步抛出含三类哨兵的刷新错误；业务背景：验证阶段 A withWorkspaceLock 外层 catch 脱敏；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
            upgradeCalls.sourceRefresh += 1; // 改动原因：累加源刷新计数；业务背景：确认命中刷新路径；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
            throw makeSensitiveRefreshError(); // 改动原因：抛出含三类哨兵的异常；业务背景：验证脱敏效果；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          }, // 改动原因：结束 sourceHandle.refresh 桩；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          async setMetadata() { // 改动原因：监控 metadata 写入；业务背景：断言零写盘；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
            upgradeCalls.setMetadata += 1; // 改动原因：累加写盘计数；业务背景：用于断言为 0；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          }, // 改动原因：结束 setMetadata 桩；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          agents: { // 改动原因：监控会话创建；业务背景：断言零 agentCreate；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
            async create() { // 改动原因：记录非法会话创建；业务背景：用于断言为 0；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
              upgradeCalls.agentCreate += 1; // 改动原因：累加 agentCreate 计数；业务背景：用于断言为 0；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
              return { id: "ag-should-not-create" }; // 改动原因：占位返回；业务背景：满足类型签名；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
            }, // 改动原因：结束 agents.create 桩；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          }, // 改动原因：结束 agents 桩；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        }), // 改动原因：结束 workspaces.ref 桩；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
      }, // 改动原因：结束 workspaces 桩；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
      agents: { // 改动原因：监控源会话消息发送；业务背景：断言零 send；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        ref: () => ({ // 改动原因：返回源会话句柄桩；业务背景：监控意外 send；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          async send() { // 改动原因：记录非法 send；业务背景：用于断言为 0；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
            upgradeCalls.send += 1; // 改动原因：累加 send 计数；业务背景：用于断言为 0；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
          }, // 改动原因：结束 send 桩；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        }), // 改动原因：结束 agents.ref 桩；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
      }, // 改动原因：结束 agents 桩；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
    }; // 改动原因：结束 upgradeFailApi 桩构造；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测

    let upgradeErr: unknown = null; // 改动原因：捕获 upgradeSingleWorkspaceToMultiRepo 拒绝异常；业务背景：核对脱敏与标记；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
    try { // 改动原因：直接调用服务端升级入口；业务背景：验证服务层外层 catch 对阶段 A 异步拒绝的脱敏；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
      await upgradeSingleWorkspaceToMultiRepo(upgradeFailApi, settings, { // 改动原因：触发升级流程；业务背景：在源工作区 refresh 阶段抛出敏感异常；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        sourceWorkspaceId: "ws-r1-upgrade-src", // 改动原因：传入源工作区 ID；业务背景：匹配故障桩；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        title: "P1-05 R1 升级脱敏", // 改动原因：传入测试标题；业务背景：满足 Schema 必填校验；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        slug: "p105-r1-upgrade-redact", // 改动原因：传入测试 slug；业务背景：满足 Schema 必填校验；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        sourceAlias: "svc-a", // 改动原因：传入源仓别名；业务背景：满足 Schema 校验；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        sourceBranch: "feat/p105-r1-src", // 改动原因：传入源仓目标分支；业务背景：满足 Schema 校验；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        additionalRepos: [{ projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/p105-r1-b" }], // 改动原因：传入合法追加仓规格；业务背景：满足至少 1 个追加仓 Schema 约束；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
        handoff: { enabled: false }, // 改动原因：关闭 Handoff 聚焦阶段 A 源刷新异常；业务背景：验证阶段 A 异常直达外层 catch 脱敏；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
      }); // 改动原因：结束 upgradeSingleWorkspaceToMultiRepo 调用；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
    } catch (err) { // 改动原因：接收预期拒绝异常；业务背景：供下方断言；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
      upgradeErr = err; // 改动原因：保存异常对象；业务背景：供文本与标记校验；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
    } // 改动原因：结束异常捕获；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
    assert.ok(upgradeErr instanceof Error, "upgradeSingleWorkspaceToMultiRepo 在源刷新异步抛错时必须 rejected"); // 改动原因：断言返回 rejected Error；业务背景：防止静默吞错；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
    const upgradeMsg = (upgradeErr as Error).message; // 改动原因：读取脱敏后的异常消息；业务背景：核对脱敏标记与零哨兵泄露；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
    assert.ok(upgradeMsg.includes("[REDACTED]"), `upgradeSingleWorkspaceToMultiRepo 异常必须包含 [REDACTED] 标记，实际: ${upgradeMsg}`); // 改动原因：校验包含脱敏标记；业务背景：确认外层 catch 脱敏生效；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
    for (const s of sentinels) { // 改动原因：遍历校验三类哨兵凭据；业务背景：确保零原值泄露；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
      assert.ok(!upgradeMsg.includes(s), `upgradeSingleWorkspaceToMultiRepo 异常严禁泄露哨兵 ${s}，实际: ${upgradeMsg}`); // 改动原因：断言不含哨兵原文；业务背景：P1-05 核心安全红线；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
    } // 改动原因：结束哨兵遍历；业务背景：结构收尾；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
    assert.deepEqual(upgradeCalls, { sourceRefresh: 1, workspaceCreate: 0, agentCreate: 0, send: 0, setMetadata: 0 }, "upgradeSingleWorkspaceToMultiRepo 源刷新异常时必须零 create/零 send/零写盘"); // 改动原因：断言精确零副作用；业务背景：确保失败路径零残留；影响范围：upgradeSingleWorkspaceToMultiRepo 脱敏单测
  }); // 改动原因：结束 P1-05 R1 服务层异步脱敏单测；业务背景：结构收尾；影响范围：tests/provisioner.test.ts
}); // 结束 MRS-001 F1 服务端阻塞项测试套件


test("Retro P1-1 / P1-2 多仓普通归档与卸载保留未知 Git 状态和漂移提交", async (t) => { // 使用真实工作树、Meta 和 Git 调用入口验证零误删
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-retro-safety-")); // 隔离本轮真实 Git 夹具
  t.after(() => fs.rm(sandbox, { recursive: true, force: true })); // 只清理本测试目录
  const repoA = await initRealGitRepo(path.join(sandbox, "repo-a")); // 初始化可卸载子仓
  const repoB = await initRealGitRepo(path.join(sandbox, "repo-b")); // 保留卸载后至少一个成员
  const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 约束目标工作区路径
  for (const operation of ["archive", "detach"] as const) { // 分别执行真正会删除的入口
    for (const fault of ["head-128", "invalid-count", "detached-drift"] as const) { // 枚举两种未知和一次竞态
      await t.test(`Retro ${operation} ${fault}`, async () => { // 为红绿日志提供独立结果
        const mock = createMockPaseoApi(); // 每例使用独立宿主 Meta
        const slug = `retro-${operation}-${fault}`; // 每例分配独立注册路径和分支
        const ws = await createMultiRepoWorkspace(mock.api, settings, { title: slug, slug, repos: [ // 正常创建真正的受管工作树
          { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: `feat/${slug}-a` }, // 受影响成员
          { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: `feat/${slug}-b` }, // 保留另一成员
        ] }); // 完成工作区创建
        const target = ws.meta.repos[0]!; // 精确限定故障 Git 工作目录
        const mainSha = (await runGit(target.worktreePath, ["rev-parse", "refs/heads/main"])).trim(); // 改动原因：锁定主分支固定提交哈希；业务背景：CR-Fix P2-1 校验 rev-list 使用冻结 refSha 而非可变引用名；影响范围：tests/provisioner.test.ts
        const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 捕获真实镜像
        const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保留原始镜像字节
        const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保留原始远端快照
        let removeCalls = 0; // 记录子仓移除调用而不阻止正常执行
        let driftSha: string | undefined; // 记录外部进程新建的无分支提交
        let preWriteCount = 0; // 改动原因：单独统计双写前的冻结基准计数次数；业务背景：CR-Fix P2-1 拆分双写前后计数；影响范围：tests/provisioner.test.ts
        let postWriteCount = 0; // 改动原因：单独统计双写后的冻结基准计数次数；业务背景：CR-Fix P2-1 拆分双写前后计数；影响范围：tests/provisioner.test.ts
        let mirrorWriteBarrierHit = false; // 改动原因：记录镜像双写屏障已触发；业务背景：CR-Fix P2-1 确认双写前计数已完成；影响范围：tests/provisioner.test.ts
        let finalSafetyStarted = operation === "archive"; // 归档只有删除前复验，卸载以 Meta 双写完成为屏障
        let recursiveSubmoduleCalls = 0; // 记录无 gitlink 的安全检查是否仍启动递归子模块命令
        const moveHead = () => { // 在删除前由独立 Git 进程改动工作树
          const git = (...args: string[]) => execFileSync("git", ["-C", target.worktreePath, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); // 绕过注入调用真实 Git
          git("switch", "--detach"); // 脱离原工作分支
          git("commit", "--allow-empty", "-m", "detached commit after safety"); // 产生状态干净、无分支持有的新提交
          driftSha = git("rev-parse", "HEAD").trim(); // 为保留现场断言保存真实 SHA
        }; // 结束确定性屏障
        configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 在 Git 子进程边界注入可重复故障
          if (args?.includes("remove") && args.includes(target.worktreePath)) removeCalls++; // 只统计目标成员的删除
          const directory = String(opts?.cwd); // 只影响测试目标工作树
          if (directory === target.worktreePath && args) { // 其余 Git 操作保持真实
            if (args[0] === "submodule" && args[1] === "status") recursiveSubmoduleCalls++; // 只统计当前工作树的递归探测
            if (fault === "head-128" && args.includes("HEAD^{commit}")) return spawn(process.execPath, ["-e", "process.exit(128)"], opts); // 模拟无输出的 HEAD 致命失败
            if (fault === "invalid-count" && args.includes("--count") && args.includes("rev-list")) return spawn(process.execPath, ["-e", "console.log('0NaN')"], opts); // 模拟成功退出却输出非法计数
            if (fault === "head-128" && ["status", "ls-files", "submodule", "for-each-ref"].some((arg) => args.includes(arg))) return spawn(process.execPath, ["-e", ""], opts); // 其余安全探测返回正常空结果
            const child = spawn(command, args, opts); // Git 先执行并得到原安全状态
            const countedBase = args.includes("rev-list") && args.includes("--count") && args.some((arg) => arg.startsWith(`${mainSha}..`)); // 改动原因：精确匹配冻结基准 SHA 的 rev-list --count 调用；业务背景：CR-Fix P1-1/P2-1；影响范围：tests/provisioner.test.ts
            if (countedBase) { // 改动原因：按双写屏障拆相累加；业务背景：CR-Fix P2-1 分别验证双写前后各 1 次计数；影响范围：tests/provisioner.test.ts
              if (finalSafetyStarted) postWriteCount++; // 写后复验阶段计数
              else preWriteCount++; // 写前安全检查阶段计数
            } // 结束阶段计数累加
            const atBarrier = finalSafetyStarted && countedBase; // 将外部 HEAD 漂移锁定在卸载写后复验阶段
            if (fault === "detached-drift" && atBarrier && !driftSha) child.prependOnceListener("close", moveHead); // 提交完成以后才把旧探测结果交还给生产端
            return child; // 返回原 Git 子进程
          } // 完成目录过滤
          return spawn(command, args ?? [], opts); // 其余 Git 调用保持原样
        }) as typeof spawn }); // 测试替身只适配执行器实际使用的三参数重载
        try { // 无论红绿均恢复执行器
          if (operation === "archive") { // 验证预检及宿主归档后置清理
            const preflight = fault === "detached-drift" ? null : await preArchiveCheck(mock.api, ws.workspaceId); // 漂移只注入真正删除前的检查
            const result = await cleanupArchivedMultiRepo({ id: ws.workspaceId, cwd: ws.meta.rootDir, metadata: beforeMeta }); // 调用真实归档删除入口
            assert.ok(result.keptDirtyRepos.some(({ repoId }) => repoId === target.id), "归档必须保留目标"); // 旧实现会把风险工作树删掉
            if (preflight) assert.equal(preflight.allSafe, false); // Git 证据缺失不能展示为可归档
            if (preflight) assert.equal(preflight.repos.find(({ repoId }) => repoId === target.id)?.unpushedUnknown, true); // 未推送计数明确未知
          } else { // 验证卸载及远端和磁盘 Meta 补偿
            const preflight = fault === "detached-drift" ? null : await preDetachCheck(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }); // 在执行卸载前记录风险判定
            await assert.rejects(detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }, { hooks: { // 改动原因：串联双写前与双写后屏障校验分阶段计数；业务背景：CR-Fix P2-1；影响范围：tests/provisioner.test.ts
              beforeMirrorWrite: () => { // 远端 Meta 已写、镜像将写时双写前计数必须已完成
                mirrorWriteBarrierHit = true; // 标记镜像屏障命中
                assert.equal(preWriteCount, 1, "双写前必须完成且仅完成 1 次基准计数"); // 锁定写前严格为 1
              }, // 结束镜像前屏障
              beforeWorktreeRemove: () => { // 双写全部完成、进入写后复验前写后计数必须仍为 0
                assert.equal(mirrorWriteBarrierHit, true, "进入移除前必须先经过双写屏障"); // 确保屏障顺序成立
                assert.equal(postWriteCount, 0, "进入写后复验前写后计数必须为 0"); // 禁止写前计数漏算到写后
                finalSafetyStarted = true; // 切换到写后阶段
              }, // 结束移除前屏障
            } }), /REPO_NOT_CLEAN|HEAD/); // 在 Meta 双写完成后才允许注入漂移，且普通卸载必须中止
            if (preflight) assert.equal(preflight.detachSafeToRemove, false); // 预检也必须显示不可普通卸载
            if (preflight) assert.equal(preflight.aheadOfBaseUnknown, true); // 领先计数明确未知
            if (preflight) assert.equal(preflight.safety.unpushedUnknown, true); // 未推送计数同样明确未知
            assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta); // 校验宿主 Meta 完整恢复
            assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror); // 镜像逐字节保留
          } // 完成实际删除入口分派
          assert.equal(removeCalls, 0); // 风险发现后无需调用工作树移除
          assert.ok((await fs.stat(target.worktreePath)).isDirectory()); // 目标目录仍在原位
          if (fault === "detached-drift") { // 漂移必须真的发生并留在工作树
            assert.ok(driftSha, "屏障必须产生新的 detached 提交"); // 拒绝未命中屏障的假绿
            assert.equal((await runGit(target.worktreePath, ["rev-parse", "HEAD"])).trim(), driftSha); // 证实提交仍有工作树 HEAD 可恢复
            if (operation === "archive") { // 改动原因：按操作分别断言双写前后阶段次数；业务背景：CR-Fix P2-1；影响范围：tests/provisioner.test.ts
              assert.equal(preWriteCount, 0, "归档无写前计数阶段"); // 归档仅有写后/移除前检查
              assert.equal(postWriteCount, 1, "归档移除前应执行 1 次冻结基准 SHA 计数"); // 归档单轮精确 1 次
            } else { // 普通卸载拆分双写前与双写后
              assert.equal(preWriteCount, 1, "普通卸载双写前应执行 1 次冻结基准 SHA 计数"); // 写前严格 1 次
              assert.equal(postWriteCount, 1, "普通卸载双写后应执行 1 次冻结基准 SHA 计数"); // 写后严格 1 次
            } // 结束阶段次数断言
            assert.equal(recursiveSubmoduleCalls, 0, "无 gitlink 的工作树应免去递归探测"); // 用进程调用次数验证优化，避免为性能断言引入额外计时噪声
            if (operation === "detach") { // 在保留现场的目标上对照有 gitlink 的真实情况
              await runGit(target.worktreePath, ["-c", "protocol.file.allow=always", "submodule", "add", repoB, "nested"]); // 仅在本地夹具创建已初始化的 gitlink
              const preflight = await preDetachCheck(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }); // 走与实际卸载共用的安全检查
              assert.equal(preflight.safety.submoduleInitialized, true); // 证实快速探测没有漏掉已初始化子模块
              assert.equal(recursiveSubmoduleCalls, 1, "有 gitlink 时必须保留递归探测"); // 验证回退确实经过原 Git 检查
            } // 结束有无 gitlink 的对照
          } // 完成提交存续验证
        } finally { // 故障注入不可污染下一个测试
          configureGitExecForTest(); // 恢复原生 Git 执行器
        } // 结束用例
      }); // 完成独立矩阵单元
    } // 完成 Git 故障矩阵
  } // 完成归档与卸载矩阵
}); // 结束 Retro Git 安全测试

test("Retro P2-1 手动建区只有宿主显式确认同一工作区才算完成补偿", async (t) => { // 三类负例经过真实手动建区补偿
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-retro-archive-")); // 隔离临时仓与工作区
  t.after(() => fs.rm(sandbox, { recursive: true, force: true })); // 只删除本用例夹具
  const repoRoot = await initRealGitRepo(path.join(sandbox, "repo")); // 用真实工作树完成本地补偿
  const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 指定独立聚合根
  for (const fault of ["missing", "wrong-id", "error"] as const) { // 枚举无接口、错配 ID 和错误确认
    await t.test(fault, async () => { // 独立记录断言失败原因
      const id = "ws-retro-orphan"; // 锁定宿主实际创建 ID
      const api: ProvisionerPaseoApi = { workspaces: { // 构造只暴露必要能力的宿主
        async create() { return { // 建区成功，紧接着让元数据保存失败
          id, // 实际创建的工作区
          directory: null, // 不影响本地工作树补偿
          metadata: null, // 触发 setMetadata 保存路径
          async setMetadata() { throw new Error("[SLUG_CONFLICT] metadata write failed"); }, // 原错误看似可重试
          ...(fault === "missing" ? {} : { async archive() { return { workspaceId: fault === "wrong-id" ? "someone-else" : id, error: fault === "error" ? "archive failed" : null }; } }), // 输出指定的错误确认
        }; }, // 完成建区夹具
        ref() { throw new Error("unexpected ref"); }, // 补偿通过本次创建的句柄
      } }; // 完成宿主夹具
      await assert.rejects(createMultiRepoWorkspace(api, settings, { title: "Retro manual", slug: "retro-manual", repos: [ // 保持业务调用方式
        { projectId: "p-a", repoRoot, alias: "svc-a", baseBranch: "main", branch: "feat/retro-manual" }, // 真实受管成员
      ] }), (error: Error) => { // 验证不可重试诊断保留正确的孤儿 ID
        assert.match(error.message, /ROLLBACK_INCOMPLETE.*ws-retro-orphan/); // 缺失或错误确认均保留孤儿证据
        assert.doesNotMatch(error.message, /\[SLUG_CONFLICT\]/); // 阻断客户端误重试
        return true; // 结束失败诊断核验
      }); // 完成补偿负例
    }); // 结束独立宿主返回条件
  } // 完成宿主确认矩阵
}); // 结束手动建区补偿反例

test("Retro P1-1 只有可证明的 unborn HEAD 才视为无提交", async (t) => { // 用 Git 实际退出码区分空仓与损坏引用
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-retro-unborn-")); // 创建真正没有初始提交的仓库
  t.after(() => fs.rm(repo, { recursive: true, force: true })); // 回收本测试创建的空仓
  await runGit(repo, ["init", "-b", "main"]); // HEAD 仍指向未创建的本地分支
  assert.equal(await readWorktreeHead(repo), null); // 明确已证实无初始提交
  await fs.writeFile(path.join(repo, ".git", "refs", "heads", "main"), "not-a-ref\n"); // 让同名分支 ref 存在但内容损坏
  await assert.rejects(readWorktreeHead(repo), /HEAD/); // 不能把损坏引用折算成没有提交
}); // 结束 unborn 的正反对照

test("Retro P1-2 执行受管移除时 Git HEAD 锁仍阻止外部切换", async (t) => { // 验证比较 SHA 到启动实际删除之间的跨进程保护
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-retro-head-lock-")); // 创建独立真实 Git 夹具
  t.after(() => fs.rm(sandbox, { recursive: true, force: true })); // 只清理本次夹具
  const repoRoot = await initRealGitRepo(path.join(sandbox, "repo")); // 创建含初始提交的源仓
  const worktreePath = path.join(sandbox, "linked"); // 指向独立的受管工作树
  const branch = "retro-lock"; // 分配测试专属分支
  const baseCommitSha = (await runGit(repoRoot, ["rev-parse", "HEAD"])).trim(); // 保存补偿允许删除的原始 SHA
  await runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseCommitSha]); // 建立真实 linked worktree
  let attempted = false; // 保证实际移除命令打到了屏障
  configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 在最终 SHA 校验之后拦截真实删除
    if (args.includes("remove") && args.includes(worktreePath)) { // 仅作用于目标 worktree remove
      attempted = true; // 记录外部写入尝试
      const external = spawnSync("git", ["-C", worktreePath, "switch", "--detach"], { encoding: "utf8" }); // 用另一 Git 进程尝试游离 HEAD
      assert.notEqual(external.status, 0); // 写入不得在 Git 删除前越过门禁
      assert.match(external.stderr, /HEAD\.lock/); // 证明由 Git 自己的 refs 锁阻断，而非夹具异常
    } // 外部 Git 已退出，再调用实际移除
    return spawn(command, args, opts); // 保留原始工作树移除
  }) as typeof spawn }); // 测试替身只覆盖执行器的三参数重载
  try { // 调用真实建区补偿公共入口
    await removeUnchangedWorktree({ repoRoot, worktreePath, branch, baseCommitSha, createdNewBranch: false, ownedNewBranch: null }); // 基线数据可安全移除
    assert.equal(attempted, true); // 避免屏障未触发也报绿
    await assert.rejects(fs.access(worktreePath), { code: "ENOENT" }); // 没有新提交的工作树正常移除
  } finally { // 无论结果如何还原全局执行器
    configureGitExecForTest(); // 清除本用例的故障注入
  } // 完成补偿入口验证
}); // 结束 Git HEAD 锁反例

for (const force of [false, true]) { // 普通与人工强删入口分别生成一组回归
  test(`Retro R3 ${force ? "强删不可达" : "最后共享分支消失"}仍保护 detached 提交`, async (t) => { // 分别验证成功保护和失败补偿
    for (const failProtection of [false, true]) { // 同一入口分别验证真实写引用和注入非零退出
      await t.test(failProtection ? "保护引用写入失败时回滚 Meta 并保留工作树" : "移除前写保护引用且移除后提交仍可达", async (sub) => { // 单独记录每条红绿证据
        const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-retro-preserve-")); // 隔离每个真实 Git 夹具
        sub.after(() => fs.rm(sandbox, { recursive: true, force: true })); // 只清理本例创建的目录
        const repoA = await initRealGitRepo(path.join(sandbox, "repo-a")); // 目标工作树的源仓
        const repoB = await initRealGitRepo(path.join(sandbox, "repo-b")); // 保留第二个成员以通过末仓护栏
        const mock = createMockPaseoApi(); // 提供无会话和终端占用的宿主
        const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 绑定本例受管聚合根
        const ws = await createMultiRepoWorkspace(mock.api, settings, { title: "Retro R3", slug: "retro-r3", repos: [ // 经正常建区入口注册两棵工作树
          { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/retro-a" }, // 普通卸载以 main 为对比基准
          { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/retro-b" }, // 兄弟成员独立保留
        ] }); // 完成真实工作区建档
        const target = ws.meta.repos[0]!; // 只对目标成员注入 Git 竞态
        await runGit(target.worktreePath, ["switch", "--detach"]); // 使目标 HEAD 独立于原特性分支
        await runGit(target.worktreePath, ["commit", "--allow-empty", "-m", "detached-only commit"]); // 生成无脏文件的新游离提交
        const sha = (await runGit(target.worktreePath, ["rev-parse", "HEAD"])).trim(); // 记录必须保护的真实 SHA
        const sharedRefs = ["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"]; // 查询普通检查承认的全部共享引用
        if (!force) { // 普通路径需在检查时同时满足可达性和领先计数为零
          await runGit(repoA, ["switch", "-c", "source-base"]); // 源仓主工作树留在旧提交，使 main 可被独立删除
          await runGit(repoA, ["update-ref", "refs/heads/main", sha]); // 仅 main 持有游离提交并充当普通卸载基准
        } // 强删夹具保留无共享引用的初始状态
        assert.equal((await runGit(repoA, sharedRefs)).trim(), force ? "" : "refs/heads/main"); // 确认共享引用的初始条件真实成立
        assert.equal(await runGit(target.worktreePath, ["status", "--porcelain"]), ""); // 两组均为干净工作树
        const lockPath = (await runGit(target.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD.lock"])).trim(); // 只在最终持锁阶段触发删除屏障
        const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 读取待回滚的磁盘 Meta
        const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保存镜像原始字节
        const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保存宿主原始 Meta
        const protectedRefs = ["for-each-ref", "--format=%(objectname)", "refs/paseo/preserved-detached"]; // 同时核对保护命名空间与引用对象
        const sourceGit = (...args: string[]) => spawnSync("git", ["-C", repoA, ...args], { encoding: "utf8" }); // 使用独立 Git 进程绕过注入
        let deleteStatus: number | null | undefined; // 区分屏障未命中和真实删除退出码
        let removeArgs: readonly string[] | undefined; // 记录真正进入移除调用的参数
        let protectedBeforeRemove: string | undefined; // 在 Git 删除前读取已落盘的引用对象
        configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 拦截最窄的 Git 调用边界
          if (args[0] === "update-ref" && args.some((arg) => arg.startsWith("refs/paseo/preserved-detached/")) && failProtection) { // 只阻断本次独立保护引用写入
            return spawn(process.execPath, ["-e", "process.stderr.write('preserved ref write denied'); process.exitCode = 1"], opts); // 模拟 Git 非零退出并保留诊断
          } // 完成保护写入故障注入
          if (args[0] === "worktree" && args[1] === "remove" && args.includes(target.worktreePath)) { // 观察目标工作树真正的删除调用
            removeArgs = args; // 保存普通或强制删除参数
            protectedBeforeRemove = sourceGit(...protectedRefs).stdout.trim(); // 在启动删除前读取源仓持久引用
          } // 完成移除前取证
          const child = spawn(command, args, opts); // 其余命令仍执行真实 Git
          if (!force && opts.cwd === target.worktreePath && args[0] === "for-each-ref" && !args.includes("--contains") && existsSync(lockPath)) { // 改动原因：适配 R2 锁内末尾最后一次原子快照核验序；业务背景：CR-Fix R2 将引用复核后置于可达性检查之后，最后一次持锁引用核验为 reverifyLocked 的 for-each-ref；影响范围：tests/provisioner.test.ts
            child.prependOnceListener("close", () => { // Git 已返回旧结果，生产端尚未收到完成回调
              deleteStatus = sourceGit("update-ref", "-d", "refs/heads/main", sha).status; // 外部进程用 CAS 删除最后一个共享分支
            }); // 删除后才让生产端处理旧检查结果
          } // 完成确定性并发屏障安装
          return child; // 将原子进程交回执行器等待
        }) as typeof spawn }); // 适配执行器使用的三参数重载
        sub.after(() => configureGitExecForTest()); // 失败时也恢复 Git 执行器
        const input = { workspaceId: ws.workspaceId, repoId: target.id, ...(force ? { force, confirmAlias: target.alias } : {}) }; // 强删提交精确别名确认
        if (failProtection) { // 保护失败后禁止进入不可逆移除
          await assert.rejects(detachRepo(mock.api, input), /preserved ref write denied/); // 验证调用方收到实际 Git 写入诊断
          assert.equal(removeArgs, undefined); // 失败路径不发出 worktree remove
          assert.equal(await readWorktreeHead(target.worktreePath), sha); // 原工作树仍保有游离提交
          assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta); // 宿主 Meta 完整回滚
          assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror); // 磁盘 Meta 逐字节回滚
        } else { // 保护成功后允许普通或经确认的强制删除
          const result = await detachRepo(mock.api, input); // 走正常卸载入口与硬护栏
          assert.equal(result.removedRepoId, target.id); // 验证移除的是目标成员
          assert.deepEqual(removeArgs, ["worktree", "remove", ...(force ? ["--force"] : []), target.worktreePath]); // 确认实际 Git 移除模式
          if (!force) assert.equal(deleteStatus, 0, "必须在最终可达性检查后成功删除最后一个共享分支"); // 先确认真实竞态发生，再核对保护引用
          assert.equal(protectedBeforeRemove, sha, "移除命令启动前即应有独立持久引用"); // 顺序错或遗漏会使普通路径报红
          await assert.rejects(fs.access(target.worktreePath), { code: "ENOENT" }); // 确认目标工作树实际移除
          assert.equal((await runGit(repoA, protectedRefs)).trim(), sha); // 移除后源仓保护引用仍指向原提交
        } // 完成成功或补偿行为核验
    assert.equal(await runGit(repoA, sharedRefs), ""); // 最终确认原有分支、远端和标签均无法到达提交
      }); // 收尾单个真实用例
    } // 完成保护成功和失败的对照
  }); // 完成当前移除入口的回归组
} // 完成两组 detached 保护回归

test("CR-Fix P1-1: 写后并行复验与 HEAD 锁之间基准或 upstream 变化时拒绝卸载并双向补偿", async (t) => { // 改动原因：补充 P1-1a/P1-1b/P1-1c 并发引用漂移反例矩阵；业务背景：关闭并行基准计数与持锁删除间的过期零计数窗口；影响范围：tests/provisioner.test.ts
  const initTwoCommitRepo = async (dir: string) => { // 构造具备旧提交与基准新提交的真实仓
    const repoRoot = await initRealGitRepo(dir, "main"); // 生成首笔提交 commit1
    const commit1 = (await runGit(repoRoot, ["rev-parse", "HEAD"])).trim(); // 记录基准回退目标提交
    await fs.writeFile(path.join(repoRoot, "second.txt"), "second\n", "utf8"); // 写入第二笔干净文件
    await runGit(repoRoot, ["add", "second.txt"]); // 暂存第二笔文件
    await runGit(repoRoot, ["commit", "-m", "second commit"]); // 生成 commit2
    const commit2 = (await runGit(repoRoot, ["rev-parse", "HEAD"])).trim(); // 记录工作区起始提交
    return { repoRoot, commit1, commit2 }; // 返回双提交夹具
  }; // 结束双提交仓初始化

  await t.test("P1-1a: 写后检查期间 origin/<baseBranch> 回退而 HEAD 不变时拒绝卸载并双侧补偿", async () => { // 验证写后 rev-list 完成后远端基准回退被锁内复核拦截
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-crfix-p11a-")); // 隔离本例夹具
    try { // 确保测试沙箱回收
      const { repoRoot: repoA, commit1, commit2 } = await initTwoCommitRepo(path.join(sandbox, "repo-a")); // 目标双提交仓
      await runGit(repoA, ["update-ref", "refs/remotes/origin/main", commit2]); // 让 refs/remotes/origin/main 成为主基准锚点
      const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"), "main"); // 保留第二成员避免触发末仓护栏
      const mock = createMockPaseoApi(); // 构造宿主 Meta 夹具
      const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 指定受管聚合根
      const ws = await createMultiRepoWorkspace(mock.api, settings, { title: "P1-1a", slug: "p11a", repos: [ // 创建双成员工作区
        { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/p11a-a" }, // 处于 commit2 且相对 origin/main 领先 0
        { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/p11a-b" }, // 兄弟成员
      ] }); // 完成建区
      const target = ws.meta.repos[0]!; // 锁定目标工作树
      const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 记录镜像文件位置
      const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保存原始镜像字节
      const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保存原始宿主 Meta
      let finalSafetyStarted = false; // 标记进入写后复验阶段
      let removeCalls = 0; // 统计 worktree remove 调用次数
      let refMutated = false; // 确保外部引用回退实际发生
      configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 注入写后基准回退竞态
        if (args.includes("remove") && args.includes(target.worktreePath)) removeCalls++; // 观测是否发生删盘
        const child = spawn(command, args, opts); // 执行真实 Git 命令
        if (finalSafetyStarted && String(opts.cwd) === target.worktreePath && args.includes("rev-list") && args.includes("--count") && !refMutated) { // 拦截写后基准计数完成瞬间
          child.prependOnceListener("close", () => { // 在生产端收到 0 计数前将 origin/main 撤回 commit1
            if (refMutated) return; // 防止重复触发
            refMutated = true; // 标记已发生回退
            execFileSync("git", ["-C", repoA, "update-ref", "refs/remotes/origin/main", commit1], { stdio: "ignore" }); // 撤回远端基准而保持 target HEAD=commit2 不变
          }); // 完成竞态注入
        } // 结束 rev-list 拦截
        return child; // 交回真实 Git 进程
      }) as typeof spawn }); // 适配执行器三参数签名
      try { // 执行卸载并恢复全局 Git 钩子
        await assert.rejects(detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }, { hooks: { beforeWorktreeRemove: () => { finalSafetyStarted = true; } } }), /REPO_NOT_CLEAN/); // 锁内复核必须拦截过期零计数
        assert.equal(refMutated, true, "必须真实触发 origin/main 回退竞态"); // 防止未命中屏障假绿
        assert.equal(removeCalls, 0, "引用回退时严禁调用 worktree remove"); // 确认零删盘
        assert.equal((await runGit(target.worktreePath, ["rev-parse", "HEAD"])).trim(), commit2, "工作树 HEAD 必须完整保留"); // 确认 HEAD 未变且现场完好
        assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta, "宿主 Meta 必须完整回滚"); // 核对远端补偿
        assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror, "磁盘镜像 Meta 必须逐字节回滚"); // 核对镜像补偿
      } finally { // 还原 Git 执行器
        configureGitExecForTest(); // 清除本例钩子
      } // 结束 try/finally
    } finally { // 清理临时目录
      await fs.rm(sandbox, { recursive: true, force: true }); // 删除沙箱
    } // 结束沙箱清理
  }); // 结束 P1-1a 用例

  for (const mode of ["higher-priority-ref", "base-ref-deleted", "locked-probe-error"] as const) { // P1-1b 三类基准引用变更/异常矩阵
    await t.test(`P1-1b (${mode}): 基准引用被接管、删除或锁内探测失败时拒绝卸载并双侧补偿`, async () => { // 验证优先引用出现、基准缺失与锁内 Git 故障均阻断卸载
      const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), `mrs-crfix-p11b-${mode}-`)); // 隔离每项子用例
      try { // 确保沙箱清理
        const { repoRoot: repoA, commit1, commit2 } = await initTwoCommitRepo(path.join(sandbox, "repo-a")); // 目标双提交仓（无 origin 远端，基准锚定 refs/heads/main）
        if (mode === "base-ref-deleted") { // 为允许删除 refs/heads/main，把主仓 HEAD 切到独立分支
          await runGit(repoA, ["switch", "-c", "source-hold"]); // 主仓脱离 main 分支占用
        } // 完成删除前提准备
        const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"), "main"); // 兄弟仓
        const mock = createMockPaseoApi(); // 宿主夹具
        const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 受管聚合根
        const ws = await createMultiRepoWorkspace(mock.api, settings, { title: `P1-1b-${mode}`, slug: `p11b-${mode}`, repos: [ // 创建双成员工作区
          { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: `feat/p11b-${mode}-a` }, // 锚点为 refs/heads/main -> commit2
          { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: `feat/p11b-${mode}-b` }, // 兄弟仓
        ] }); // 完成建区
        const target = ws.meta.repos[0]!; // 锁定目标工作树
        const lockPath = (await runGit(target.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD.lock"])).trim(); // 获取真实 HEAD.lock 路径定位锁内探测
        const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 镜像文件
        const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保存镜像快照
        const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保存宿主快照
        let finalSafetyStarted = false; // 标记进入写后复验
        let removeCalls = 0; // 统计删除次数
        let faultInjected = false; // 确认故障或竞态实际命中
        configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 注入 P1-1b 故障
          if (args.includes("remove") && args.includes(target.worktreePath)) removeCalls++; // 记录误删
          if (mode === "locked-probe-error" && finalSafetyStarted && String(opts.cwd) === target.worktreePath && existsSync(lockPath) && args[0] === "for-each-ref" && args.includes("refs/heads/main")) { // 仅在持有 HEAD.lock 时让原子快照 for-each-ref 探测失败；改动原因：适配 R2 单次原子快照替代锁内 rev-parse；业务背景：CR-Fix R2；影响范围：tests/provisioner.test.ts
            faultInjected = true; // 标记命中锁内探测
            return spawn(process.execPath, ["-e", "process.exit(128)"], opts); // 模拟无输出致命探测错误
          } // 结束锁内故障拦截
          const child = spawn(command, args, opts); // 执行真实 Git
          if (mode !== "locked-probe-error" && finalSafetyStarted && String(opts.cwd) === target.worktreePath && args.includes("rev-list") && args.includes("--count") && !faultInjected) { // 在写后计数结束时变更引用
            child.prependOnceListener("close", () => { // 外部 Git 修改基准引用
              if (faultInjected) return; // 防重入
              faultInjected = true; // 标记竞态已发生
              if (mode === "higher-priority-ref") { // 更高优先级 refs/remotes/origin/main 出现并指向旧提交
                execFileSync("git", ["-C", repoA, "update-ref", "refs/remotes/origin/main", commit1], { stdio: "ignore" }); // 新建更高优先级远端跟踪引用
              } else { // 删除既有基准 refs/heads/main
                execFileSync("git", ["-C", repoA, "update-ref", "-d", "refs/heads/main", commit2], { stdio: "ignore" }); // 删除唯一基准引用
              } // 结束变更分支
            }); // 完成外部引用变更
          } // 结束 rev-list 关闭钩子
          return child; // 交回原 Git 进程
        }) as typeof spawn }); // 适配执行器签名
        try { // 执行卸载并校验阻断与补偿
          await assert.rejects(detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }, { hooks: { beforeWorktreeRemove: () => { finalSafetyStarted = true; } } }), /REPO_NOT_CLEAN|无法确认 Git 提交/); // 必须拒绝普通卸载
          assert.equal(faultInjected, true, "必须真实触发引用变更或锁内探测异常"); // 防止未触发假绿
          assert.equal(removeCalls, 0, "严禁执行 worktree remove"); // 确认零删盘
          assert.equal((await runGit(target.worktreePath, ["rev-parse", "HEAD"])).trim(), commit2, "工作树 HEAD 必须保持完整"); // 确认工作树保留
          assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta, "宿主 Meta 必须回滚"); // 核对远端补偿
          assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror, "磁盘镜像必须回滚"); // 核对镜像补偿
        } finally { // 恢复全局执行器
          configureGitExecForTest(); // 清除注入
        } // 结束 try/finally
      } finally { // 清理沙箱
        await fs.rm(sandbox, { recursive: true, force: true }); // 删除临时目录
      } // 结束沙箱清理
    }); // 结束 P1-1b 子用例
  } // 结束 P1-1b 矩阵

  for (const mode of ["upstream-only-rollback", "both-upstream-and-base-rollback"] as const) { // P1-1c 独立 upstream @{u} 变化反例矩阵
    await t.test(`P1-1c (${mode}): 独立 @{u} 变化时锁内复核必须阻断卸载并双侧补偿`, async () => { // 验证配置独立有效 @{u} 时仍闭环校验 @{u} 锚点
      const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), `mrs-crfix-p11c-${mode}-`)); // 隔离每项子用例
      try { // 确保清理
        const { repoRoot: repoA, commit1, commit2 } = await initTwoCommitRepo(path.join(sandbox, "repo-a")); // 目标双提交仓
        await runGit(repoA, ["remote", "add", "origin", repoA]); // 改动原因：补齐 origin 远端 fetch 映射；业务背景：CR-Fix P1-1c 使 @{u} 能真实解析至 refs/remotes/origin/feat-p11c-*；影响范围：tests/provisioner.test.ts
        await runGit(repoA, ["update-ref", "refs/remotes/origin/main", commit2]); // 设定基准远端锚点 origin/main=commit2
        const upstreamRef = `refs/remotes/origin/feat-p11c-${mode}`; // 为工作分支配置独立上游跟踪引用
        await runGit(repoA, ["update-ref", upstreamRef, commit2]); // 初始与工作分支同指向 commit2
        const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"), "main"); // 兄弟仓
        const mock = createMockPaseoApi(); // 宿主夹具
        const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 受管聚合根
        const ws = await createMultiRepoWorkspace(mock.api, settings, { title: `P1-1c-${mode}`, slug: `p11c-${mode}`, repos: [ // 建区
          { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: `feat/p11c-${mode}-a` }, // 工作分支处于 commit2
          { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: `feat/p11c-${mode}-b` }, // 兄弟仓
        ] }); // 完成建区
        const target = ws.meta.repos[0]!; // 锁定目标工作树
        await runGit(target.worktreePath, ["branch", `--set-upstream-to=origin/feat-p11c-${mode}`]); // 绑定独立上游分支（与 origin/main 独立）
        assert.equal((await runGit(target.worktreePath, ["rev-parse", "@{u}"])).trim(), commit2, "独立 @{u} 夹具必须真实可解析"); // 确认 @{u} 在进测试前真实解析到 commit2
        const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 镜像路径
        const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保存原始镜像
        const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保存原始宿主 Meta
        let finalSafetyStarted = false; // 标记进入写后复验
        let postWriteRevListClosed = 0; // 计数写后已完成的 rev-list --count 次数（等待 @{u} 与基准均拿完 0 计数）
        let removeCalls = 0; // 统计删除次数
        let mutated = false; // 标记竞态已执行
        configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 注入独立 @{u} 回退竞态
          if (args.includes("remove") && args.includes(target.worktreePath)) removeCalls++; // 记录删除
          const child = spawn(command, args, opts); // 执行真实 Git
          if (finalSafetyStarted && String(opts.cwd) === target.worktreePath && args.includes("rev-list") && args.includes("--count")) { // 在写后两路 rev-list 均返回 0 后撤回上游/基准
            child.prependOnceListener("close", () => { // 计数每条完成的 rev-list
              postWriteRevListClosed++; // 累计完成次数
              if (postWriteRevListClosed >= 2 && !mutated) { // 确保 unpushed 与 aheadOfBase 均已收到 0
                mutated = true; // 标记已发生回退
                execFileSync("git", ["-C", repoA, "update-ref", upstreamRef, commit1], { stdio: "ignore" }); // 撤回独立 @{u} 至 commit1
                if (mode === "both-upstream-and-base-rollback") { // 同时撤回 origin/main 的对照场景
                  execFileSync("git", ["-C", repoA, "update-ref", "refs/remotes/origin/main", commit1], { stdio: "ignore" }); // 同步撤回基准引用
                } // 结束可选基准回退
              } // 结束竞态注入
            }); // 结束 close 监听
          } // 结束写后 rev-list 拦截
          return child; // 返回 Git 子进程
        }) as typeof spawn }); // 适配签名
        try { // 执行卸载并验证补偿
          await assert.rejects(detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }, { hooks: { beforeWorktreeRemove: () => { finalSafetyStarted = true; } } }), /REPO_NOT_CLEAN/); // 必须拦截 @{u} 变更
          assert.equal(mutated, true, "必须真实触发独立 @{u} 回退竞态"); // 防止假绿
          assert.equal(removeCalls, 0, "严禁执行 worktree remove"); // 确认零删盘
          assert.equal((await runGit(target.worktreePath, ["rev-parse", "HEAD"])).trim(), commit2, "工作树 HEAD 必须保持完好"); // 确认工作树完整保留
          assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta, "宿主 Meta 必须完整回滚"); // 核对远端补偿
          assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror, "磁盘镜像必须逐字节回滚"); // 核对镜像补偿
        } finally { // 恢复全局执行器
          configureGitExecForTest(); // 清除注入
        } // 结束 try/finally
      } finally { // 清理临时目录
        await fs.rm(sandbox, { recursive: true, force: true }); // 删除沙箱
      } // 结束清理
    }); // 结束 P1-1c 子用例
  } // 结束 P1-1c 矩阵
}); // 结束 CR-Fix P1-1 回归测试

test("CR-Fix P1-2: 空索引、缺失索引与非 stage-0 索引条目必须回退递归核验并 fail-closed 阻断", async (t) => { // 改动原因：补充 P1-2a/P1-2b/P1-2c 索引边界反例矩阵；业务背景：防止 0 字节 ls-files 或冲突条目绕过 submodule status --recursive；影响范围：tests/provisioner.test.ts
  const initEmptyCommitRepo = async (dir: string) => { // 创建仅含空初始提交（索引为 0 条目）的真实仓
    await fs.mkdir(dir, { recursive: true }); // 创建仓根目录
    await runGit(dir, ["init", "-b", "main"]); // 初始化主分支
    await runGit(dir, ["config", "user.name", "Test User"]); // 配置测试用户名
    await runGit(dir, ["config", "user.email", "test@example.com"]); // 配置测试邮箱
    await runGit(dir, ["commit", "--allow-empty", "-m", "empty initial commit"]); // 产生 0 文件空提交使状态干净且索引 0 条目
    return await fs.realpath(dir); // 返回规范路径
  }; // 结束空提交仓初始化

  for (const indexKind of ["empty-index", "missing-index"] as const) { // P1-2a 与 P1-2b 覆盖空索引与缺失索引文件两类场景
    await t.test(`P1-2a/b (${indexKind}): 必须调用 submodule status --recursive 并在失败时 fail-closed 阻断卸载`, async () => { // 同一夹具分别验证必调递归与递归失败阻断
      const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), `mrs-crfix-p12-${indexKind}-`)); // 隔离每项子用例
      try { // 确保沙箱清理
        const repoA = await initEmptyCommitRepo(path.join(sandbox, "repo-a")); // 目标空提交仓
        const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"), "main"); // 兄弟仓
        const mock = createMockPaseoApi(); // 宿主夹具
        const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 受管聚合根
        const ws = await createMultiRepoWorkspace(mock.api, settings, { title: `P1-2-${indexKind}`, slug: `p12-${indexKind}`, repos: [ // 建区
          { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: `feat/p12-${indexKind}-a` }, // 0 条目干净工作树
          { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: `feat/p12-${indexKind}-b` }, // 兄弟仓
        ] }); // 完成建区
        const target = ws.meta.repos[0]!; // 锁定目标工作树
        if (indexKind === "missing-index") { // 构造缺失索引文件场景（Git 2.48.1 对 ls-files 仍退出 0 输出 0 字节）
          const indexPath = (await runGit(target.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim(); // 定位工作树实际索引文件
          await fs.rm(indexPath, { force: true }); // 删除索引文件，空提交下 git status 仍干净
        } // 完成索引缺失构造
        assert.equal(await runGit(target.worktreePath, ["ls-files", "--format=%(objectmode) %(stage)", "-z"]), ""); // 实证空/缺失索引在 ls-files 均返回 0 字节
        assert.equal(await runGit(target.worktreePath, ["status", "--porcelain=v1", "-z"]), ""); // 确认工作区干净，隔离测试子模块门禁
        const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 镜像路径
        const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保存镜像快照
        const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保存宿主快照

        // P1-2a: 正常健康空/缺失索引经 evaluateRepoArchiveSafety 仍必须调用 submodule status --recursive
        let recursiveCallsInEval = 0; // 统计 evaluateRepoArchiveSafety 触发递归次数
        configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 监听递归调用
          if (String(opts.cwd) === target.worktreePath && args[0] === "submodule" && args[1] === "status") recursiveCallsInEval++; // 统计目标工作树递归检查
          return spawn(command, args, opts); // 保留真实 Git 执行
        }) as typeof spawn }); // 适配签名
        try { // 运行直测
          const evalItem = await evaluateRepoArchiveSafety(target); // 调用统一安全评估入口
          assert.equal(evalItem.safeToRemove, true, "健康空提交工作树最终安全判定仍为 true"); // 健康场景正常放行
          assert.equal(recursiveCallsInEval, 1, `${indexKind} 不得跳过 git submodule status --recursive`); // 断言 P1-2a 必调递归
        } finally { // 清除本轮钩子
          configureGitExecForTest(); // 还原执行器
        } // 结束 P1-2a 验证

        // P1-2b: 递归回退且 submodule status --recursive 失败时普通卸载必须 fail-closed 阻断且零删盘
        let recursiveCallsInDetach = 0; // 统计卸载触发递归次数
        let removeCalls = 0; // 统计删除次数
        configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 注入递归子模块探测失败
          if (args.includes("remove") && args.includes(target.worktreePath)) removeCalls++; // 记录误删
          if (String(opts.cwd) === target.worktreePath && args[0] === "submodule" && args[1] === "status") { // 拦截递归子模块检查
            recursiveCallsInDetach++; // 记录命中递归回退
            return spawn(process.execPath, ["-e", "process.stderr.write('submodule status probe failed'); process.exit(128)"], opts); // 模拟递归探测非零失败
          } // 结束递归故障注入
          return spawn(command, args, opts); // 其余 Git 保持真实
        }) as typeof spawn }); // 适配签名
        try { // 执行普通卸载并验证 fail-closed 阻断
          await assert.rejects(detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }), /REPO_NOT_CLEAN/); // 必须因 submoduleInitialized=true 拒绝普通卸载
          assert.ok(recursiveCallsInDetach >= 1, `${indexKind} 必须先回退调用 git submodule status --recursive`); // 验证确经递归检查失败
          assert.equal(removeCalls, 0, "递归失败时严禁调用 worktree remove"); // 确认零删盘
          assert.ok((await fs.stat(target.worktreePath)).isDirectory(), "目标工作树目录必须完整保留"); // 确认工作树存在
          assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta, "宿主 Meta 必须保持原样"); // 确认写前拦截零污染
          assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror, "磁盘镜像必须保持原样"); // 确认镜像零污染
        } finally { // 还原执行器
          configureGitExecForTest(); // 清除注入
        } // 结束 P1-2b 验证
      } finally { // 清理沙箱
        await fs.rm(sandbox, { recursive: true, force: true }); // 删除临时目录
      } // 结束清理
    }); // 结束 P1-2a/b 子用例
  } // 结束空/缺失索引矩阵

  await t.test("P1-2c: 索引含非 stage-0 冲突条目时必须回退递归核验", async () => { // 验证 stage 1/2 冲突条目不被当成安全普通文件跳过
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-crfix-p12c-")); // 隔离本例夹具
    try { // 确保沙箱回收
      const repoA = await initRealGitRepo(path.join(sandbox, "repo-a"), "main"); // 标准含文件仓
      const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"), "main"); // 兄弟仓
      const mock = createMockPaseoApi(); // 宿主夹具
      const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 受管聚合根
      const ws = await createMultiRepoWorkspace(mock.api, settings, { title: "P1-2c", slug: "p12c", repos: [ // 建区
        { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/p12c-a" }, // 含 README.md 的正常索引
        { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/p12c-b" }, // 兄弟仓
      ] }); // 完成建区
      const target = ws.meta.repos[0]!; // 锁定目标工作树
      const blobSha = (await runGit(target.worktreePath, ["rev-parse", "HEAD:README.md"])).trim(); // 复用现有 blob 对象构建真实冲突索引条目
      execFileSync("git", ["-C", target.worktreePath, "update-index", "--index-info"], { input: `100644 ${blobSha} 1\tconflict.txt\n100644 ${blobSha} 2\tconflict.txt\n` }); // 写入真实 stage 1/2 非 stage-0 索引条目
      const lsRaw = await runGit(target.worktreePath, ["ls-files", "--format=%(objectmode) %(stage)", "-z"]); // 读取真实索引输出核验夹具构造
      assert.ok(lsRaw.includes("100644 1\0"), "夹具索引必须真实包含 stage 1 冲突条目"); // 确保夹具本身有效
      let recursiveCalls = 0; // 统计递归子模块调用次数
      configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 拦截递归检查并验证必须触发且失败阻断
        if (String(opts.cwd) === target.worktreePath && args[0] === "submodule" && args[1] === "status") { // 统计并注入递归失败
          recursiveCalls++; // 累加递归调用次数
          return spawn(process.execPath, ["-e", "process.stderr.write('submodule conflict probe failed'); process.exit(128)"], opts); // 模拟递归检查失败
        } // 结束拦截
        return spawn(command, args, opts); // 其余命令正常执行
      }) as typeof spawn }); // 适配签名
      try { // 调用安全评估并校验回退
        const item = await evaluateRepoArchiveSafety(target); // 执行工作树安全探测
        assert.equal(recursiveCalls, 1, "含非 stage-0 条目时严禁走快路径，必须回退调用 git submodule status --recursive"); // 断言 P1-2c 必走递归
        assert.equal(item.submoduleInitialized, true, "递归探测失败时必须 fail-closed 标记 submoduleInitialized=true"); // 断言 fail-closed 归因
        assert.equal(item.safeToRemove, false, "非 stage-0 回退递归失败后不得判定为可安全移除"); // 断言阻断移除
      } finally { // 还原全局执行器
        configureGitExecForTest(); // 清除注入
      } // 结束 try/finally
    } finally { // 清理沙箱
      await fs.rm(sandbox, { recursive: true, force: true }); // 删除临时目录
    } // 结束清理
  }); // 结束 P1-2c 用例
}); // 结束 CR-Fix P1-2 回归测试

test("CR-Fix R2: 锁内末尾 HEAD 核验、单进程原子引用快照、无上游/改向/取消及 unborn/detached 边界", async (t) => { // 改动原因：补齐增量复审 R2 全部 TDD 负例与边界矩阵；业务背景：闭环新增 P1（具名分支推进回归）、残留 P1-1（锁内双命令窗口与缺上游变可用）及 unborn/detached 场景；影响范围：tests/provisioner.test.ts
  const initTwoCommitRepo = async (dir: string) => { // 构造具备 commit1 与 commit2 的双提交真实源仓
    const repoRoot = await initRealGitRepo(dir, "main"); // 初始化主仓并产生首笔提交 commit1
    const commit1 = (await runGit(repoRoot, ["rev-parse", "HEAD"])).trim(); // 记录回退或落后对比基准 commit1
    await fs.writeFile(path.join(repoRoot, "second.txt"), "second\n", "utf8"); // 写入干净的第二个文件
    await runGit(repoRoot, ["add", "second.txt"]); // 暂存 second.txt
    await runGit(repoRoot, ["commit", "-m", "second commit"]); // 生成第二笔提交 commit2
    const commit2 = (await runGit(repoRoot, ["rev-parse", "HEAD"])).trim(); // 记录工作区起始提交 commit2
    return { repoRoot, commit1, commit2 }; // 返回双提交仓路径及 SHA
  }; // 结束双提交仓初始化

  await t.test("R2-P1-New: 命名分支工作树持 HEAD.lock 期间在 symbolic-ref 阶段被源仓推进同树新提交时必须拒删并双向补偿", async () => { // 验证命名分支在锁内末尾仍执行 HEAD 一致性校验
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-crfix-r2-p1new-")); // 隔离本例沙箱
    try { // 确保沙箱回收
      const { repoRoot: repoA, commit2 } = await initTwoCommitRepo(path.join(sandbox, "repo-a")); // 初始化目标服务源仓
      await runGit(repoA, ["update-ref", "refs/remotes/origin/main", commit2]); // 设定初始基准 origin/main=commit2
      const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"), "main"); // 保留第二成员通过末仓护栏
      const mock = createMockPaseoApi(); // 构造宿主 Meta 夹具
      const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 指定受管聚合根
      const ws = await createMultiRepoWorkspace(mock.api, settings, { title: "R2-P1-New", slug: "r2-p1new", repos: [ // 经建区入口注册双成员
        { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/r2-p1new-a" }, // 初始处于 commit2，领先基准 0
        { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/r2-p1new-b" }, // 兄弟成员
      ] }); // 完成建区
      const target = ws.meta.repos[0]!; // 锁定目标命名分支工作树
      const lockPath = (await runGit(target.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD.lock"])).trim(); // 获取真实 HEAD.lock 路径
      const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 记录磁盘镜像路径
      const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保存原始镜像字节
      const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保存原始宿主 Meta
      let removeCalls = 0; // 统计 worktree remove 调用次数
      let advancedSha = ""; // 记录外部推进后的新提交 SHA
      configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 注入命名分支 symbolic-ref 期间的外部推进竞态
        if (args.includes("remove") && args.includes(target.worktreePath)) removeCalls++; // 统计误删次数
        const child = spawn(command, args, opts); // 正常启动 Git 子进程
        if (String(opts.cwd) === target.worktreePath && args[0] === "symbolic-ref" && args.includes("HEAD") && existsSync(lockPath) && !advancedSha) { // 仅在持 HEAD.lock 且执行 symbolic-ref HEAD 时推进共享分支
          child.prependOnceListener("close", () => { // symbolic-ref 返回旧分支名后由源仓推进同一分支指向同树新提交
            if (advancedSha) return; // 防止重复推进
            const treeSha = execFileSync("git", ["-C", repoA, "rev-parse", `${commit2}^{tree}`], { encoding: "utf8" }).trim(); // 复用原树对象构造完全同树的干净提交
            const newCommit = execFileSync("git", ["-C", repoA, "commit-tree", treeSha, "-p", commit2, "-m", "same-tree advance during lock"], { encoding: "utf8" }).trim(); // 在源仓生成领先基准 1 提交的新 commit
            execFileSync("git", ["-C", repoA, "update-ref", `refs/heads/${target.branch}`, newCommit, commit2]); // 绕开工作树 HEAD.lock 推进共享分支引用
            advancedSha = newCommit; // 保存推进后的新提交 SHA
          }); // 完成同树新提交推进
        } // 结束 symbolic-ref 拦截
        return child; // 交回原 Git 子进程
      }) as typeof spawn }); // 适配三参数签名
      try { // 执行普通卸载并断言阻断与恢复
        await assert.rejects(detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }), /REPO_NOT_CLEAN|HEAD/); // 命名分支被推进后必须拒绝卸载
        assert.ok(advancedSha, "必须真实触发持锁期间共享分支推进"); // 拒绝未命中拦截点的假绿
        assert.equal(removeCalls, 0, "命名分支推进后严禁调用 worktree remove"); // 确认零删盘
        assert.equal(existsSync(lockPath), false, "阻断后必须清理本次持有的 HEAD.lock"); // 确认锁已释放
        assert.equal((await runGit(target.worktreePath, ["rev-parse", "HEAD"])).trim(), advancedSha, "工作树 HEAD 必须保留推进后的新提交"); // 确认提交完整保留
        assert.equal((await runGit(target.worktreePath, ["status", "--porcelain"])).trim(), "", "同树提交下工作树仍保持干净"); // 验证确实是同树干净新提交
        assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta, "宿主 Meta 必须双向回滚"); // 核对远端补偿
        assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror, "磁盘镜像必须逐字节回滚"); // 核对镜像补偿
      } finally { // 还原全局执行器
        configureGitExecForTest(); // 清除故障注入
      } // 结束 try/finally
    } finally { // 清理沙箱
      await fs.rm(sandbox, { recursive: true, force: true }); // 删除临时目录
    } // 结束沙箱清理
  }); // 结束 R2-P1-New 用例

  await t.test("R2-P1-1a: 锁内 reverifyLocked 仅发起 1 次 for-each-ref 且基准回退时拒删补偿", async () => { // 验证消除锁内双命令窗口
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-crfix-r2-1a-")); // 隔离本例沙箱
    try { // 确保沙箱清理
      const { repoRoot: repoA, commit1, commit2 } = await initTwoCommitRepo(path.join(sandbox, "repo-a")); // 目标双提交仓
      await runGit(repoA, ["remote", "add", "origin", repoA]); // 配置 origin 远端映射使 @{u} 可解析
      await runGit(repoA, ["update-ref", "refs/remotes/origin/main", commit2]); // 设定基准远端锚点
      await runGit(repoA, ["update-ref", "refs/remotes/origin/feat-r2-1a", commit2]); // 设定独立上游锚点
      const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"), "main"); // 兄弟仓
      const mock = createMockPaseoApi(); // 宿主夹具
      const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 受管聚合根
      const ws = await createMultiRepoWorkspace(mock.api, settings, { title: "R2-P1-1a", slug: "r2-1a", repos: [ // 建区
        { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/r2-1a" }, // 目标工作树
        { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/r2-1a-b" }, // 兄弟仓
      ] }); // 完成建区
      const target = ws.meta.repos[0]!; // 锁定目标工作树
      await runGit(target.worktreePath, ["branch", "--set-upstream-to=origin/feat-r2-1a"]); // 绑定独立上游跟踪分支
      const lockPath = (await runGit(target.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD.lock"])).trim(); // 获取真实 HEAD.lock 路径
      const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 镜像路径
      const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保存镜像快照
      const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保存宿主快照
      let finalSafetyStarted = false; // 标记进入写后复验
      let removeCalls = 0; // 统计删除次数
      let lockRevParseCalls = 0; // 统计锁内非 HEAD 的 rev-parse 调用次数（禁止再次拆用 rev-parse）
      let lockForEachRefCalls = 0; // 统计锁内 for-each-ref 调用次数（命名分支应严格为 1）
      let baseRolledBack = false; // 标记基准已回退
      configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 审计锁内命令数量并注入锁前基准回退
        if (args.includes("remove") && args.includes(target.worktreePath)) removeCalls++; // 记录误删
        if (finalSafetyStarted && String(opts.cwd) === target.worktreePath && existsSync(lockPath)) { // 仅在持有 HEAD.lock 时统计锁内引用探测
          if (args[0] === "rev-parse" && !args.includes("--absolute-git-dir")) lockRevParseCalls++; // 排除首步目录身份核对，禁止在锁内发起 rev-parse 查基准或 @{u}
          if (args[0] === "for-each-ref") { // 拦截锁内单次原子快照命令
            lockForEachRefCalls++; // 统计原子快照调用次数
            if (!baseRolledBack) { // 在 for-each-ref 执行前撤回基准到 commit1，验证单命令快照拦截
              baseRolledBack = true; // 标记已回退
              execFileSync("git", ["-C", repoA, "update-ref", "refs/remotes/origin/main", commit1], { stdio: "ignore" }); // 基准回退而 HEAD 与 @{u} 保持 commit2
            } // 结束基准回退注入
          } // 结束 for-each-ref 统计
        } // 结束锁内拦截
        return spawn(command, args, opts); // 执行真实 Git
      }) as typeof spawn }); // 适配三参数签名
      try { // 执行卸载并验证单命令原子快照与阻断补偿
        await assert.rejects(detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }, { hooks: { beforeWorktreeRemove: () => { finalSafetyStarted = true; } } }), /REPO_NOT_CLEAN/); // 必须阻断
        assert.equal(baseRolledBack, true, "必须真实触发基准回退"); // 防止未触发假绿
        assert.equal(lockRevParseCalls, 0, "锁内 reverifyLocked 不得调用 rev-parse 产生双命令窗口"); // 断言锁内零 rev-parse
        assert.equal(lockForEachRefCalls, 1, "锁内 reverifyLocked 必须且仅发起 1 次 for-each-ref"); // 断言单次原子快照
        assert.equal(removeCalls, 0, "严禁执行 worktree remove"); // 确认零删盘
        assert.equal(existsSync(lockPath), false, "锁内拒绝后必须释放 HEAD.lock"); // 确认锁已清理
        assert.equal((await runGit(target.worktreePath, ["rev-parse", "HEAD"])).trim(), commit2, "工作树 HEAD 必须保留"); // 确认工作树完好
        assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta, "宿主 Meta 必须回滚"); // 核对远端补偿
        assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror, "磁盘镜像必须回滚"); // 核对镜像补偿
      } finally { // 还原执行器
        configureGitExecForTest(); // 清除注入
      } // 结束 try/finally
    } finally { // 清理沙箱
      await fs.rm(sandbox, { recursive: true, force: true }); // 删除临时目录
    } // 结束沙箱清理
  }); // 结束 R2-P1-1a 用例

  for (const initialMode of ["no-upstream", "gone-upstream"] as const) { // R2-P1-1b 覆盖无上游与 [gone] 上游在写后复验通过后变为落后上游
    await t.test(`R2-P1-1b (${initialMode}): 写后复验通过后锁前绑定/恢复落后 upstream 必须拦截并双向补偿`, async () => { // 验证无可用上游到可用落后上游的变更无法逃逸锁内复核
      const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), `mrs-crfix-r2-1b-${initialMode}-`)); // 隔离每项子用例
      try { // 确保清理
        const { repoRoot: repoA, commit1, commit2 } = await initTwoCommitRepo(path.join(sandbox, "repo-a")); // 目标双提交仓
        await runGit(repoA, ["remote", "add", "origin", repoA]); // 配置 origin 远端
        await runGit(repoA, ["update-ref", "refs/remotes/origin/main", commit2]); // 基准指向 commit2
        await runGit(repoA, ["update-ref", "refs/remotes/origin/behind-up", commit1]); // 准备落后 1 提交的远端目标
        const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"), "main"); // 兄弟仓
        const mock = createMockPaseoApi(); // 宿主夹具
        const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 受管聚合根
        const ws = await createMultiRepoWorkspace(mock.api, settings, { title: `R2-1b-${initialMode}`, slug: `r2-1b-${initialMode}`, repos: [ // 建区
          { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: `feat/r2-1b-${initialMode}` }, // 处于 commit2
          { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: `feat/r2-1b-${initialMode}-b` }, // 兄弟仓
        ] }); // 完成建区
        const target = ws.meta.repos[0]!; // 锁定目标工作树
        if (initialMode === "gone-upstream") { // 构造 [gone] 上游初始状态
          await runGit(repoA, ["update-ref", "refs/remotes/origin/gone-up", commit2]); // 临时创建远端分支以绑定跟踪
          await runGit(target.worktreePath, ["branch", "--set-upstream-to=origin/gone-up"]); // 绑定后立即删除远端分支形成 [gone]
          await runGit(repoA, ["update-ref", "-d", "refs/remotes/origin/gone-up", commit2]); // 删除远端引用使其成为 [gone]
        } // 结束 [gone] 前置构造
        const lockPath = (await runGit(target.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD.lock"])).trim(); // 获取真实 HEAD.lock 路径
        const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 镜像路径
        const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保存镜像快照
        const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保存宿主快照
        let finalSafetyStarted = false; // 标记进入写后复验
        let removeCalls = 0; // 统计删除次数
        let upstreamBound = false; // 标记落后上游已在写后绑定/恢复
        configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 在写后基准计数完成后、进锁前绑定落后上游
          if (args.includes("remove") && args.includes(target.worktreePath)) removeCalls++; // 记录误删
          const child = spawn(command, args, opts); // 执行真实 Git
          if (finalSafetyStarted && String(opts.cwd) === target.worktreePath && args.includes("rev-list") && args.includes("--count") && !upstreamBound) { // 在写后计数返回 0 后绑定/恢复落后上游
            child.prependOnceListener("close", () => { // 模拟并发分支上游配置或远端恢复
              if (upstreamBound) return; // 防重入
              upstreamBound = true; // 标记已注入
              if (initialMode === "no-upstream") { // 无上游变为绑定到落后 1 提交的 origin/behind-up
                execFileSync("git", ["-C", target.worktreePath, "branch", "--set-upstream-to=origin/behind-up"], { stdio: "ignore" }); // 绑定落后上游
              } else { // [gone] 上游在远端被重新创建并指向落后 1 提交的 commit1
                execFileSync("git", ["-C", repoA, "update-ref", "refs/remotes/origin/gone-up", commit1], { stdio: "ignore" }); // 恢复原 upstream 引用但指向旧提交
              } // 结束分支处理
            }); // 结束 close 钩子
          } // 结束写后 rev-list 拦截
          return child; // 返回真实 Git 子进程
        }) as typeof spawn }); // 适配签名
        try { // 执行卸载并验证阻断与恢复
          await assert.rejects(detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }, { hooks: { beforeWorktreeRemove: () => { finalSafetyStarted = true; } } }), /REPO_NOT_CLEAN/); // 必须识别并阻断落后上游
          assert.equal(upstreamBound, true, "必须真实触发上游绑定/恢复竞态"); // 防止假绿
          assert.equal(removeCalls, 0, "严禁执行 worktree remove"); // 确认零删盘
          assert.equal(existsSync(lockPath), false, "锁文件必须清理"); // 确认锁释放
          assert.equal((await runGit(target.worktreePath, ["rev-parse", "HEAD"])).trim(), commit2, "工作树 HEAD 必须完整保留"); // 确认提交完好
          assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta, "宿主 Meta 必须回滚"); // 核对远端补偿
          assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror, "磁盘镜像必须回滚"); // 核对镜像补偿
        } finally { // 还原执行器
          configureGitExecForTest(); // 清除注入
        } // 结束 try/finally
      } finally { // 清理沙箱
        await fs.rm(sandbox, { recursive: true, force: true }); // 删除临时目录
      } // 结束清理
    }); // 结束 R2-P1-1b 子用例
  } // 结束 R2-P1-1b 矩阵

  for (const mutateMode of ["retarget-upstream", "unset-upstream"] as const) { // R2-P1-1c 已有独立 @{u} 在锁前改向或取消必须拦截
    for (const injectStage of ["after-rev-list", "after-probe-commit"] as const) { // 场景 A（rev-list 结束时）与场景 B（probeGitCommit 完成、rev-list 未结束前）双确定性竞态点
      await t.test(`R2-P1-1c (${mutateMode} / ${injectStage}): 已有 @{u} 在锁前改向或取消时必须拦截并双向补偿`, async () => { // 验证 upstream 指向变更与取消配置均被拦截且不依赖双路 rev-list 完成顺序
        const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), `mrs-crfix-r2-1c-${mutateMode}-${injectStage}-`)); // 隔离每项子用例
        try { // 确保沙箱清理
          const { repoRoot: repoA, commit2 } = await initTwoCommitRepo(path.join(sandbox, "repo-a")); // 目标双提交仓
          const treeSha = (await runGit(repoA, ["rev-parse", `${commit2}^{tree}`])).trim(); // 读取 commit2 树对象以构造唯一可辨的上游提交
          const commit3 = (await runGit(repoA, ["commit-tree", treeSha, "-p", commit2, "-m", "upstream ahead commit3"])).trim(); // 构造超前 commit2 的同谱系提交，确保 @{u} 的 rev-list 参数唯一可辨
          await runGit(repoA, ["remote", "add", "origin", repoA]); // 配置 origin 远端
          await runGit(repoA, ["update-ref", "refs/remotes/origin/main", commit2]); // 基准指向 commit2
          await runGit(repoA, ["update-ref", "refs/remotes/origin/up-a", commit3]); // 初始上游 up-a=commit3（与 origin/main 提交不同但工作树无未推送提交）
          await runGit(repoA, ["update-ref", "refs/remotes/origin/up-b", commit3]); // 改向目标 up-b=commit3（即使同 SHA 也属上游变更）
          const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"), "main"); // 兄弟仓
          const mock = createMockPaseoApi(); // 宿主夹具
          const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 受管聚合根
          const ws = await createMultiRepoWorkspace(mock.api, settings, { title: `R2-1c-${mutateMode}-${injectStage}`, slug: `r2-1c-${mutateMode}-${injectStage}`, repos: [ // 建区
            { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: `feat/r2-1c-${mutateMode}-${injectStage}` }, // 处于 commit2
            { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: `feat/r2-1c-${mutateMode}-${injectStage}-b` }, // 兄弟仓
          ] }); // 完成建区
          const target = ws.meta.repos[0]!; // 锁定目标工作树
          await runGit(target.worktreePath, ["branch", "--set-upstream-to=origin/up-a"]); // 初始绑定 up-a
          const lockPath = (await runGit(target.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD.lock"])).trim(); // 获取真实 HEAD.lock 路径
          const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 镜像路径
          const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保存镜像快照
          const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保存宿主快照
          let finalSafetyStarted = false; // 标记进入写后复验
          let removeCalls = 0; // 统计删除次数
          let mutated = false; // 标记 upstream 已修改
          const expectedRevListRange = `${commit3}..${commit2}`; // 仅 @{u} 计数使用的提交范围，避免受 origin/main 并发完成顺序影响
          configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 确定性在 @{u} 的 probeGitCommit 或 rev-list 节点触发改向或取消
            if (args.includes("remove") && args.includes(target.worktreePath)) removeCalls++; // 记录误删
            const child = spawn(command, args, opts); // 执行真实 Git
            const isTargetRepo = finalSafetyStarted && String(opts.cwd) === target.worktreePath; // 仅拦截写后复验阶段对目标工作树的 Git 调用
            const shouldInjectOnRevList = injectStage === "after-rev-list" && args.includes("rev-list") && args.includes("--count") && args.includes(expectedRevListRange); // 场景 A：精确匹配 @{u} 对应的 rev-list --count 结束节点
            const shouldInjectOnProbe = injectStage === "after-probe-commit" && args[0] === "rev-parse" && (args.includes("@{u}^{commit}") || args.includes("refs/remotes/origin/up-a^{commit}")); // 场景 B：精确匹配 up-a 的 probeGitCommit 完成、rev-list 尚未结束前节点
            if (isTargetRepo && (shouldInjectOnRevList || shouldInjectOnProbe) && !mutated) { // 精确命中目标阶段后确定性注入竞态
              child.prependOnceListener("close", () => { // 在 Promise 结算前同步改向或取消 upstream
                if (mutated) return; // 防重入
                mutated = true; // 标记已发生变更
                if (mutateMode === "retarget-upstream") { // 改向另一上游分支
                  execFileSync("git", ["-C", target.worktreePath, "branch", "--set-upstream-to=origin/up-b"], { stdio: "ignore" }); // 改向 up-b
                } else { // 取消 upstream 跟踪
                  execFileSync("git", ["-C", target.worktreePath, "branch", "--unset-upstream"], { stdio: "ignore" }); // 清除跟踪配置
                } // 结束修改分支
              }); // 结束 close 监听
            } // 结束竞态注入判断
            return child; // 交回真实 Git
          }) as typeof spawn }); // 适配签名
          try { // 执行卸载并验证阻断与补偿
            await assert.rejects(detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }, { hooks: { beforeWorktreeRemove: () => { finalSafetyStarted = true; } } }), /REPO_NOT_CLEAN/); // 必须阻断
            assert.equal(mutated, true, "必须真实触发 upstream 改向或取消"); // 防止假绿
            assert.equal(removeCalls, 0, "严禁执行 worktree remove"); // 确认零删盘
            assert.equal(existsSync(lockPath), false, "锁文件必须清理"); // 确认锁释放
            assert.equal((await runGit(target.worktreePath, ["rev-parse", "HEAD"])).trim(), commit2, "工作树 HEAD 必须保留"); // 确认提交完好
            assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta, "宿主 Meta 必须回滚"); // 核对远端补偿
            assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror, "磁盘镜像必须回滚"); // 核对镜像补偿
          } finally { // 还原执行器
            configureGitExecForTest(); // 清除注入
          } // 结束 try/finally
        } finally { // 清理沙箱
          await fs.rm(sandbox, { recursive: true, force: true }); // 删除临时目录
        } // 结束沙箱清理
      }); // 结束 R2-P1-1c 子用例
    } // 结束 injectStage 矩阵
  } // 结束 R2-P1-1c 矩阵

  await t.test("Unborn HEAD 正常卸载放行，持锁前新增提交必须阻断并双向补偿", async () => { // 验证明确 unborn HEAD 正反两路边界
    for (const commitDuringDetach of [false, true]) { // 覆盖保持 unborn 正常卸载与锁前新提交阻断
      const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), `mrs-crfix-r2-unborn-${String(commitDuringDetach)}-`)); // 隔离每项沙箱
      try { // 确保清理
        const repoA = await initRealGitRepo(path.join(sandbox, "repo-a"), "main"); // 目标源仓
        const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"), "main"); // 兄弟仓
        const mock = createMockPaseoApi(); // 宿主夹具
        const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 受管聚合根
        const ws = await createMultiRepoWorkspace(mock.api, settings, { title: `R2-unborn-${String(commitDuringDetach)}`, slug: `r2-unborn-${String(commitDuringDetach)}`, repos: [ // 建区
          { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/r2-unborn-seed" }, // 先建立受管 worktree
          { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/r2-unborn-b" }, // 兄弟仓
        ] }); // 完成建区
        const target = ws.meta.repos[0]!; // 锁定目标工作树
        await runGit(target.worktreePath, ["switch", "--orphan", "feat/r2-unborn-branch"]); // 切换为明确 unborn HEAD（工作树干净、无文件）
        assert.equal(await readWorktreeHead(target.worktreePath), null, "夹具前置必须是明确 unborn HEAD"); // 确认前置为 null
        const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 镜像路径
        const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保存镜像快照
        const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保存宿主快照
        let removeCalls = 0; // 统计删除次数
        let newCommitSha = ""; // 记录锁前新增提交 SHA
        configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 可选在 symbolic-ref 期间向 unborn 分支写入首个提交
          if (args.includes("remove") && args.includes(target.worktreePath)) removeCalls++; // 记录删除次数
          const child = spawn(command, args, opts); // 执行真实 Git
          if (commitDuringDetach && String(opts.cwd) === target.worktreePath && args[0] === "symbolic-ref" && args.includes("HEAD") && !newCommitSha) { // 模拟锁内持 HEAD.lock 时外部在同仓分支写入首个提交
            const lockPath = execFileSync("git", ["-C", target.worktreePath, "rev-parse", "--path-format=absolute", "--git-path", "HEAD.lock"], { encoding: "utf8" }).trim(); // 查询锁路径
            if (existsSync(lockPath)) { // 仅在持锁期注入
              child.prependOnceListener("close", () => { // symbolic-ref 返回后、最终 HEAD 核验前写入 refs/heads/feat/r2-unborn-branch
                if (newCommitSha) return; // 防重入
                const emptyTree = execFileSync("git", ["-C", repoA, "hash-object", "-t", "tree", "/dev/null"], { encoding: "utf8" }).trim(); // 计算空树 SHA
                newCommitSha = execFileSync("git", ["-C", repoA, "commit-tree", emptyTree, "-m", "first commit on unborn branch"], { encoding: "utf8" }).trim(); // 创建脱离 HEAD.lock 的首提交对象
                execFileSync("git", ["-C", repoA, "update-ref", "refs/heads/feat/r2-unborn-branch", newCommitSha, ""]); // 创建该分支使工作树不再 unborn
              }); // 结束 close 钩子
            } // 结束持锁判定
          } // 结束 symbolic-ref 拦截
          return child; // 交回真实 Git
        }) as typeof spawn }); // 适配签名
        try { // 按场景分别断言放行或阻断
          if (!commitDuringDetach) { // 始终保持 unborn HEAD 时普通卸载应成功移除
            const out = await detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }); // 执行普通卸载
            assert.equal(out.removedRepoId, target.id); // 验证卸载成功
            assert.equal(removeCalls, 1, "明确 unborn HEAD 应调用 1 次 worktree remove"); // 确认执行移除
            await assert.rejects(fs.access(target.worktreePath), { code: "ENOENT" }); // 确认目录已删除
          } else { // 持锁期间不再 unborn 时必须拒绝卸载并保留现场与补偿
            await assert.rejects(detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }), /工作树 HEAD 已变化|REPO_NOT_CLEAN/); // 末尾 HEAD 核验必拦截
            assert.ok(newCommitSha, "必须真实触发 unborn 分支新增提交"); // 防止假绿
            assert.equal(removeCalls, 0, "不再 unborn 时严禁调用 worktree remove"); // 确认零删盘
            assert.equal(await readWorktreeHead(target.worktreePath), newCommitSha, "工作树 HEAD 必须指向新提交"); // 确认提交完整保留
            assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta, "宿主 Meta 必须回滚"); // 核对远端补偿
            assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror, "磁盘镜像必须回滚"); // 核对镜像补偿
          } // 结束正反分支断言
        } finally { // 还原执行器
          configureGitExecForTest(); // 清除注入
        } // 结束 try/finally
      } finally { // 清理沙箱
        await fs.rm(sandbox, { recursive: true, force: true }); // 删除临时目录
      } // 结束清理
    } // 结束 unborn 正反对照
  }); // 结束 unborn HEAD 用例

  await t.test("Detached HEAD 锁内复核前基准回退必须拦截、释放锁并双向补偿", async () => { // 验证游离 HEAD 同样经过锁内基准原子复核
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-crfix-r2-detached-base-")); // 隔离本例沙箱
    try { // 确保清理
      const { repoRoot: repoA, commit1, commit2 } = await initTwoCommitRepo(path.join(sandbox, "repo-a")); // 目标双提交仓
      await runGit(repoA, ["update-ref", "refs/remotes/origin/main", commit2]); // 设定基准远端锚点 origin/main=commit2
      const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"), "main"); // 兄弟仓
      const mock = createMockPaseoApi(); // 宿主夹具
      const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: path.join(sandbox, "workspaces") }); // 受管聚合根
      const ws = await createMultiRepoWorkspace(mock.api, settings, { title: "R2-detached-base", slug: "r2-detached-base", repos: [ // 建区
        { projectId: "p-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/r2-detached-a" }, // 初始处于 commit2
        { projectId: "p-b", repoRoot: repoB, alias: "svc-b", baseBranch: "main", branch: "feat/r2-detached-b" }, // 兄弟仓
      ] }); // 完成建区
      const target = ws.meta.repos[0]!; // 锁定目标工作树
      await runGit(target.worktreePath, ["switch", "--detach", commit2]); // 切为游离 HEAD=commit2（与 origin/main 一致且可达）
      const lockPath = (await runGit(target.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD.lock"])).trim(); // 获取真实 HEAD.lock 路径
      const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME); // 镜像路径
      const beforeMirror = await fs.readFile(mirrorPath, "utf8"); // 保存镜像快照
      const beforeMeta = structuredClone(mock.store.get(ws.workspaceId)!.metadata); // 保存宿主快照
      let finalSafetyStarted = false; // 标记进入写后复验
      let removeCalls = 0; // 统计删除次数
      let rolledBack = false; // 标记锁内基准已回退
      configureGitExecForTest({ spawnFn: ((command: string, args: readonly string[], opts: SpawnOptions) => { // 注入游离 HEAD 持锁阶段基准回退竞态
        if (args.includes("remove") && args.includes(target.worktreePath)) removeCalls++; // 记录误删
        const child = spawn(command, args, opts); // 执行真实 Git
        if (finalSafetyStarted && String(opts.cwd) === target.worktreePath && args[0] === "for-each-ref" && args.includes("--contains") && existsSync(lockPath) && !rolledBack) { // 在锁内游离可达性探测完成、reverifyLocked 前回退基准
          child.prependOnceListener("close", () => { // 撤回 origin/main 到 commit1（commit2 仍可通过 feat/r2-detached-a 可达，纯测基准变化阻断）
            if (rolledBack) return; // 防重入
            rolledBack = true; // 标记已回退
            execFileSync("git", ["-C", repoA, "update-ref", "refs/remotes/origin/main", commit1], { stdio: "ignore" }); // 回退基准引用
          }); // 结束 close 钩子
        } // 结束锁内可达性拦截
        return child; // 交回真实 Git
      }) as typeof spawn }); // 适配签名
      try { // 执行卸载并验证阻断、锁释放与双向补偿
        await assert.rejects(detachRepo(mock.api, { workspaceId: ws.workspaceId, repoId: target.id }, { hooks: { beforeWorktreeRemove: () => { finalSafetyStarted = true; } } }), /REPO_NOT_CLEAN/); // 必须阻断
        assert.equal(rolledBack, true, "必须真实触发锁内基准回退"); // 防止假绿
        assert.equal(removeCalls, 0, "严禁执行 worktree remove"); // 确认零删盘
        assert.equal(existsSync(lockPath), false, "异常退出时必须清理 HEAD.lock"); // 确认锁文件已释放
        assert.equal(await readWorktreeHead(target.worktreePath), commit2, "游离 HEAD 必须保持完整"); // 确认工作树完好
        assert.deepEqual(mock.store.get(ws.workspaceId)!.metadata, beforeMeta, "宿主 Meta 必须回滚"); // 核对远端补偿
        assert.equal(await fs.readFile(mirrorPath, "utf8"), beforeMirror, "磁盘镜像必须回滚"); // 核对镜像补偿
      } finally { // 还原执行器
        configureGitExecForTest(); // 清除注入
      } // 结束 try/finally
    } finally { // 清理沙箱
      await fs.rm(sandbox, { recursive: true, force: true }); // 删除临时目录
    } // 结束沙箱清理
  }); // 结束 detached HEAD 锁内基准回退用例
}); // 结束 CR-Fix R2 回归测试

test("archiveWorkspaceWithConfirmation: 补偿归档向 handle.archive 与 workspaces.archive 传入 { force: true } 并维持严格确认门禁", async () => {
  // 正例 1：优先调用 handle.archive({ force: true })
  const handleCalls: unknown[] = [];
  const nsCalls: Array<[string, unknown]> = [];
  await archiveWorkspaceWithConfirmation(
    {
      async archive(id: string, options?: unknown) {
        nsCalls.push([id, options]);
        return { workspaceId: id, error: null };
      },
    },
    {
      id: "ws-force-handle",
      async archive(options?: unknown) {
        handleCalls.push(options);
        return { workspaceId: "ws-force-handle", error: null };
      },
    },
  );
  assert.deepEqual(handleCalls, [{ force: true }]);
  assert.deepEqual(nsCalls, []);

  // 正例 2：无 handle.archive 时回退 workspaces.archive(id, { force: true })
  const nsFallbackCalls: Array<[string, unknown]> = [];
  await archiveWorkspaceWithConfirmation(
    {
      async archive(id: string, options?: unknown) {
        nsFallbackCalls.push([id, options]);
        return { workspaceId: id, error: null };
      },
    },
    { id: "ws-force-ns" },
  );
  assert.deepEqual(nsFallbackCalls, [["ws-force-ns", { force: true }]]);

  // 反例 1：handle 与 workspaces 均无 archive 方法必须报错
  await assert.rejects(
    () => archiveWorkspaceWithConfirmation({}, { id: "ws-no-fn" }),
    /宿主未提供工作区归档补偿接口/,
  );

  // 反例 2：空回包（void / undefined）必须报错
  await assert.rejects(
    () =>
      archiveWorkspaceWithConfirmation(
        {},
        {
          id: "ws-void",
          async archive() {
            return undefined;
          },
        },
      ),
    /缺少确认返回/,
  );

  // 反例 3：workspaceId 不匹配必须报错
  await assert.rejects(
    () =>
      archiveWorkspaceWithConfirmation(
        {},
        {
          id: "ws-expected",
          async archive() {
            return { workspaceId: "ws-other", error: null };
          },
        },
      ),
    /返回工作区 ID 不匹配/,
  );

  // 反例 4：宿主返回非 null error（如被未强制放行的 hook 拦截）必须报错
  await assert.rejects(
    () =>
      archiveWorkspaceWithConfirmation(
        {},
        {
          id: "ws-hook-err",
          async archive() {
            return { workspaceId: "ws-hook-err", error: "blocked by workspace.archive.before" };
          },
        },
      ),
    /blocked by workspace\.archive\.before/,
  );
});

test("extractInheritableExternalMetadata: 通用提取外部 metadata、排除保留键与 null/undefined、深拷贝隔离并安全跳过循环引用", () => {
  assert.deepEqual(extractInheritableExternalMetadata(null), {});
  assert.deepEqual(extractInheritableExternalMetadata(undefined), {});
  assert.deepEqual(extractInheritableExternalMetadata({}), {});

  const nestedBadge = {
    "issue-tracker": {
      label: "PROJ-42",
      tone: "info",
      panelId: "issue-tracker/detail",
    },
  };
  const cyclic: Record<string, unknown> = { name: "loop" };
  cyclic.self = cyclic;

  const sourceMetadata: Record<string, unknown> = {
    "tracker.issueId": "PROJ-42",
    "paseo.externalBadges": nestedBadge,
    multiRepo: { version: 1 },
    requirementContext: { version: 1, summary: "reserved" },
    multiRepoRole: "lead",
    multiRepoWorkspaceId: "ws-old",
    nullableField: null,
    undefinedField: undefined,
    cyclicField: cyclic,
    fnField: () => "ignored",
  };

  const inherited = extractInheritableExternalMetadata(sourceMetadata);
  assert.deepEqual(inherited, {
    "tracker.issueId": "PROJ-42",
    "paseo.externalBadges": {
      "issue-tracker": {
        label: "PROJ-42",
        tone: "info",
        panelId: "issue-tracker/detail",
      },
    },
  });

  // 验证深拷贝隔离：修改源嵌套对象不影响提取结果
  nestedBadge["issue-tracker"].label = "MUTATED-99";
  assert.equal(
    ((inherited["paseo.externalBadges"] as Record<string, Record<string, unknown>>)["issue-tracker"] as Record<string, unknown>).label,
    "PROJ-42",
  );

  // 边界硬化：跳过 __proto__ / constructor / prototype 特殊键以及 NaN / Infinity（经 JSON 会退化为 null）
  const hostileMetadata = Object.assign(
    JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","tracker.issueId":"PROJ-77"}') as Record<string, unknown>,
    {
      nanField: Number.NaN,
      posInfField: Number.POSITIVE_INFINITY,
      negInfField: Number.NEGATIVE_INFINITY,
    },
  );
  const hardened = extractInheritableExternalMetadata(hostileMetadata);
  assert.equal(Object.getPrototypeOf(hardened), Object.prototype, "返回对象原型不得被 __proto__ 污染");
  assert.equal((hardened as Record<string, unknown>).polluted, undefined);
  assert.deepEqual(hardened, { "tracker.issueId": "PROJ-77" });
});

test("upgradeSingleWorkspaceToMultiRepo: 继承原单仓外部 metadata（深拷贝隔离）、支持 setMetadata 兜底补写与空 metadata 零回归", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mr-upgrade-ext-meta-"));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));

  const repoA = await initRealGitRepo(path.join(sandbox, "repo-a"));
  const repoB = await initRealGitRepo(path.join(sandbox, "repo-b"));
  const baseDir = path.join(sandbox, "multi-workspaces");
  const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir: baseDir });

  // 场景 1：原单仓含外部键 + 保留键 + null/undefined + 循环引用 -> 新多仓继承外部键且深拷贝隔离
  await t.test("正常继承外部键并排除保留键与 null/undefined/循环引用", async () => {
    const mock = createMockPaseoApi();
    const sharedBadges = {
      "issue-tracker": {
        label: "PROJ-42",
        tone: "info",
        panelId: "issue-tracker/detail",
      },
    };
    const cyclic: Record<string, unknown> = { marker: "cycle" };
    cyclic.self = cyclic;

    mock.store.set("ws-src-ext", {
      id: "ws-src-ext",
      directory: repoA,
      metadata: {
        "tracker.issueId": "PROJ-42",
        "paseo.externalBadges": sharedBadges,
        requirementContext: { version: 1 },
        multiRepoRole: "service-worker",
        emptyNull: null,
        emptyUndef: undefined,
        cyclicBad: cyclic,
      },
    });

    const result = await upgradeSingleWorkspaceToMultiRepo(mock.api, settings, {
      sourceWorkspaceId: "ws-src-ext",
      title: "Inherited External Metadata",
      slug: "upgrade-inherit-ext",
      sourceAlias: "svc-a",
      sourceBranch: "feat/upgrade-ext-a",
      additionalRepos: [
        {
          projectId: "proj-b",
          repoRoot: repoB,
          alias: "svc-b",
          baseBranch: "main",
          branch: "feat/upgrade-ext-b",
        },
      ],
      handoff: { enabled: false },
    });

    const createdRecord = mock.store.get(result.workspaceId);
    assert.ok(createdRecord, "新多仓应写入 mock store");
    assert.ok(createdRecord.metadata.multiRepo, "新多仓必须包含 multiRepo 元数据");
    assert.equal(createdRecord.metadata["tracker.issueId"], "PROJ-42");
    assert.deepEqual(createdRecord.metadata["paseo.externalBadges"], {
      "issue-tracker": {
        label: "PROJ-42",
        tone: "info",
        panelId: "issue-tracker/detail",
      },
    });
    assert.equal("requirementContext" in createdRecord.metadata, false);
    assert.equal("multiRepoRole" in createdRecord.metadata, false);
    assert.equal("emptyNull" in createdRecord.metadata, false);
    assert.equal("emptyUndef" in createdRecord.metadata, false);
    assert.equal("cyclicBad" in createdRecord.metadata, false);

    // 验证深拷贝隔离：修改原单仓 metadata 嵌套结构不影响新多仓
    sharedBadges["issue-tracker"].label = "PROJ-999";
    assert.equal(
      ((createdRecord.metadata["paseo.externalBadges"] as Record<string, Record<string, unknown>>)["issue-tracker"] as Record<string, unknown>).label,
      "PROJ-42",
    );
  });

  // 场景 2：模拟宿主 workspaces.create 忽略 metadata 或漏掉外部键，触发 setMetadata 兜底完整补写
  await t.test("宿主 create 忽略 metadata 时通过 setMetadata 兜底完整补写 multiRepo 与外部键", async () => {
    let setMetadataCalls = 0;
    let persistedTargetMeta: Record<string, unknown> = {};
    const dropMetadataApi: ProvisionerPaseoApi = {
      workspaces: {
        async create(options) {
          const dir = options.source?.kind === "directory" ? options.source.path : null;
          // 刻意丢弃 options.metadata，模拟旧版/部分宿主不透传 create.metadata
          return {
            id: "ws-new-fallback",
            directory: dir,
            metadata: null,
            async setMetadata(patch) {
              setMetadataCalls += 1;
              persistedTargetMeta = { ...persistedTargetMeta, ...patch };
            },
          };
        },
        ref(id) {
          if (id === "ws-src-drop") {
            return {
              id,
              directory: repoA,
              metadata: {
                "tracker.issueId": "PROJ-88",
                "paseo.externalBadges": {
                  "issue-tracker": { label: "PROJ-88", tone: "good" },
                },
                multiRepoRole: "should-strip",
              },
              async refresh() {
                return {
                  directory: repoA,
                  metadata: {
                    "tracker.issueId": "PROJ-88",
                    "paseo.externalBadges": {
                      "issue-tracker": { label: "PROJ-88", tone: "good" },
                    },
                    multiRepoRole: "should-strip",
                  },
                };
              },
              async setMetadata() {
                throw new Error("源单仓严禁被写入");
              },
            };
          }
          return {
            id,
            directory: null,
            metadata: persistedTargetMeta,
            async refresh() {
              return { directory: null, metadata: persistedTargetMeta };
            },
            async setMetadata(patch) {
              setMetadataCalls += 1;
              persistedTargetMeta = { ...persistedTargetMeta, ...patch };
            },
          };
        },
      },
    };

    const result = await upgradeSingleWorkspaceToMultiRepo(dropMetadataApi, settings, {
      sourceWorkspaceId: "ws-src-drop",
      title: "Fallback Metadata Copy",
      slug: "upgrade-fallback-ext",
      sourceAlias: "svc-a",
      sourceBranch: "feat/upgrade-fallback-a",
      additionalRepos: [
        {
          projectId: "proj-b",
          repoRoot: repoB,
          alias: "svc-b",
          baseBranch: "main",
          branch: "feat/upgrade-fallback-b",
        },
      ],
      handoff: { enabled: false },
    });

    assert.equal(result.workspaceId, "ws-new-fallback");
    assert.equal(setMetadataCalls, 1, "宿主 create 丢弃 metadata 时应调用 setMetadata 兜底补写 1 次");
    assert.ok(persistedTargetMeta.multiRepo, "兜底补写必须包含 multiRepo");
    assert.equal(persistedTargetMeta["tracker.issueId"], "PROJ-88");
    assert.deepEqual(persistedTargetMeta["paseo.externalBadges"], {
      "issue-tracker": { label: "PROJ-88", tone: "good" },
    });
    assert.equal("multiRepoRole" in persistedTargetMeta, false);
  });

  // 场景 3：原单仓无 metadata（null / undefined / {}）时零回归
  await t.test("原单仓无 metadata（null / undefined / {}）时升级零回归", async () => {
    const cases: Array<{ readonly name: string; readonly meta: Record<string, unknown> | null | undefined }> = [
      { name: "null", meta: null },
      { name: "undefined", meta: undefined },
      { name: "empty", meta: {} },
    ];
    for (const item of cases) {
      let createdMeta: Record<string, unknown> | undefined;
      const api: ProvisionerPaseoApi = {
        workspaces: {
          async create(options) {
            createdMeta = options.metadata as Record<string, unknown> | undefined;
            return {
              id: `ws-new-${item.name}`,
              directory: options.source?.kind === "directory" ? options.source.path : null,
              metadata: createdMeta ?? null,
              async setMetadata(patch) {
                createdMeta = { ...(createdMeta ?? {}), ...patch };
              },
            };
          },
          ref(id) {
            return {
              id,
              directory: repoA,
              metadata: item.meta ?? null,
              async refresh() {
                return { directory: repoA, metadata: item.meta ?? null };
              },
              async setMetadata() {
                throw new Error("源单仓严禁被写入");
              },
            };
          },
        },
      };

      const res = await upgradeSingleWorkspaceToMultiRepo(api, settings, {
        sourceWorkspaceId: `ws-src-${item.name}`,
        title: `No Meta ${item.name}`,
        slug: `upgrade-nometa-${item.name}`,
        sourceAlias: "svc-a",
        sourceBranch: `feat/upgrade-nometa-${item.name}-a`,
        additionalRepos: [
          {
            projectId: "proj-b",
            repoRoot: repoB,
            alias: "svc-b",
            baseBranch: "main",
            branch: `feat/upgrade-nometa-${item.name}-b`,
          },
        ],
        handoff: { enabled: false },
      });

      assert.equal(res.workspaceId, `ws-new-${item.name}`);
      assert.deepEqual(Object.keys(createdMeta ?? {}), ["multiRepo"]);
    }
  });

  // 场景 4：宿主 workspaces.create 保留 multiRepo 但将外部键置为 null 时，仍须触发 setMetadata 兜底补写
  await t.test("宿主 create 将继承外部键置为 null 时触发 setMetadata 补写", async () => {
    let setMetadataCalls = 0;
    let persistedMeta: Record<string, unknown> = {};
    const nullifiedExternalKeyApi: ProvisionerPaseoApi = {
      workspaces: {
        async create(options) {
          const passedMeta = (options.metadata ?? {}) as Record<string, unknown>;
          persistedMeta = {
            multiRepo: passedMeta.multiRepo,
            "tracker.issueId": null,
          };
          return {
            id: "ws-new-nullified",
            directory: options.source?.kind === "directory" ? options.source.path : null,
            metadata: persistedMeta,
            async setMetadata(patch) {
              setMetadataCalls += 1;
              persistedMeta = { ...persistedMeta, ...patch };
            },
          };
        },
        ref(id) {
          if (id === "ws-src-nullified") {
            return {
              id,
              directory: repoA,
              metadata: {
                "tracker.issueId": "PROJ-404",
                nanIgnored: Number.NaN,
              },
              async refresh() {
                return {
                  directory: repoA,
                  metadata: {
                    "tracker.issueId": "PROJ-404",
                    nanIgnored: Number.NaN,
                  },
                };
              },
              async setMetadata() {
                throw new Error("源单仓严禁被写入");
              },
            };
          }
          return {
            id,
            directory: null,
            metadata: persistedMeta,
            async refresh() {
              return { directory: null, metadata: persistedMeta };
            },
            async setMetadata(patch) {
              setMetadataCalls += 1;
              persistedMeta = { ...persistedMeta, ...patch };
            },
          };
        },
      },
    };

    const result = await upgradeSingleWorkspaceToMultiRepo(nullifiedExternalKeyApi, settings, {
      sourceWorkspaceId: "ws-src-nullified",
      title: "Nullified External Key Recovery",
      slug: "upgrade-nullified-ext",
      sourceAlias: "svc-a",
      sourceBranch: "feat/upgrade-nullified-a",
      additionalRepos: [
        {
          projectId: "proj-b",
          repoRoot: repoB,
          alias: "svc-b",
          baseBranch: "main",
          branch: "feat/upgrade-nullified-b",
        },
      ],
      handoff: { enabled: false },
    });

    assert.equal(result.workspaceId, "ws-new-nullified");
    assert.equal(setMetadataCalls, 1, "外部继承键被宿主置为 null 时必须调用 setMetadata 兜底补写 1 次");
    assert.equal(persistedMeta["tracker.issueId"], "PROJ-404");
    assert.equal("nanIgnored" in persistedMeta, false);
  });
});

test("provisioner: 干净归档保留聚合根目录与 .multi-repo.json 且重复调用幂等成功", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mr-archive-retain-"));
  const realSandbox = await fs.realpath(sandbox);
  t.after(async () => {
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const repoA = await initRealGitRepo(path.join(realSandbox, "repos/svc-a"), "main");
  const workspaceBaseDir = path.join(realSandbox, "multi-workspaces");
  const settings = MultiRepoSettingsSchema.parse({ workspaceBaseDir });
  const mock = createMockPaseoApi();
  const index = new MultiRepoIndex();

  const ws = await createMultiRepoWorkspace(
    mock.api,
    settings,
    {
      title: "归档保留根目录回归",
      slug: "archive-retain-idempotent",
      repos: [
        { projectId: "proj-a", repoRoot: repoA, alias: "svc-a", baseBranch: "main", branch: "feat/archive-retain" },
      ],
    },
    index,
  );
  assert.equal(index.has(ws.workspaceId), true);

  const mirrorPath = path.join(ws.meta.rootDir, MULTI_REPO_META_FILENAME);
  const agentsPath = path.join(ws.meta.rootDir, MULTI_REPO_AGENTS_FILENAME);
  const mirrorBefore = await fs.readFile(mirrorPath, "utf8");

  // 第一次归档：清理子仓 worktree 与未修改受管 AGENTS.md，保留聚合根目录与 .multi-repo.json，登记 archivedIds
  const first = await cleanupArchivedMultiRepo(
    { id: ws.workspaceId, cwd: ws.meta.rootDir, metadata: { multiRepo: ws.meta } },
    { baseDir: workspaceBaseDir, index, paseo: mock.api },
  );
  assert.equal(first.handled, true);
  assert.deepEqual(first.removedRepos, [ws.meta.repos[0]!.id]);
  assert.equal(first.keptDirtyRepos.length, 0);
  assert.equal(first.removedRootDir, false);
  await fs.access(ws.meta.rootDir);
  assert.equal(await fs.readFile(mirrorPath, "utf8"), mirrorBefore);
  await assert.rejects(() => fs.access(agentsPath));
  await assert.rejects(() => fs.access(ws.meta.repos[0]!.worktreePath));
  assert.equal(index.get(ws.workspaceId), undefined);
  assert.equal(index.wasArchived(ws.workspaceId), true);

  // 第二次重复归档：不抛错、不删根目录与 .multi-repo.json；因首轮已移除工作树与 Git 注册，
  // 现有 verifySingleRepoOwnership 会按安全边界（见用例 14）将其归入 keptDirtyRepos 而非静默跳过。
  const second = await cleanupArchivedMultiRepo(
    { id: ws.workspaceId, cwd: ws.meta.rootDir, metadata: { multiRepo: ws.meta } },
    { baseDir: workspaceBaseDir, index, paseo: mock.api },
  );
  assert.equal(second.handled, true);
  assert.deepEqual(second.removedRepos, []);
  assert.equal(second.keptDirtyRepos.length, 1);
  assert.match(second.keptDirtyRepos[0]!.reason, /未注册/);
  assert.equal(second.removedRootDir, false);
  await fs.access(ws.meta.rootDir);
  assert.equal(await fs.readFile(mirrorPath, "utf8"), mirrorBefore);
  await assert.rejects(() => fs.access(agentsPath));
  await assert.rejects(() => fs.access(ws.meta.repos[0]!.worktreePath));
  assert.equal(index.wasArchived(ws.workspaceId), true);
});
