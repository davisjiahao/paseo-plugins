import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { createAgentOpenBeforeHandler } from "../server/agent-bridge";
import { runGit } from "../server/git-exec";
import { MultiRepoIndex } from "../server/multi-repo-index";
import { MultiRepoMetaSchema, type MultiRepoMeta } from "../shared/schema";

async function initRepoWithWorktree(baseDir: string, alias: string): Promise<{
  repoRoot: string;
  worktreePath: string;
}> {
  const repoRoot = path.join(baseDir, "repos", alias);
  await fs.mkdir(repoRoot, { recursive: true });
  await runGit(repoRoot, ["init", "-b", "main"]);
  await runGit(repoRoot, ["config", "user.name", "Test User"]);
  await runGit(repoRoot, ["config", "user.email", "test@example.com"]);
  await fs.writeFile(path.join(repoRoot, "README.md"), `# ${alias}\n`, "utf8");
  await runGit(repoRoot, ["add", "README.md"]);
  await runGit(repoRoot, ["commit", "-m", "init"]);

  const worktreePath = path.join(baseDir, "ws", alias);
  await runGit(repoRoot, ["worktree", "add", "-b", "feat/multi", worktreePath, "main"]);
  return {
    repoRoot: await fs.realpath(repoRoot),
    worktreePath: await fs.realpath(worktreePath),
  };
}

function makeBaseOpenRequest(overrides: Partial<PluginSessionOpenRequest>): PluginSessionOpenRequest {
  return {
    agentId: "agent-lead-1",
    workspaceId: "ws-multi-1",
    provider: "agy",
    cwd: "/tmp",
    reason: "create",
    purpose: "interactive",
    title: "Lead",
    background: false,
    labels: {},
    metadata: {},
    appendSystemPrompt: ["existing-prompt"],
    tools: [],
    env: { BASE_ENV: "1" },
    mcpServers: {},
    ...overrides,
  };
}

test("agent-bridge: Lead 与 Service Worker 角色判别、工具边界与单仓零干扰", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mr-bridge-"));
  const realSandbox = await fs.realpath(sandbox);
  t.after(async () => {
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const svcA = await initRepoWithWorktree(realSandbox, "svc-a");
  const svcB = await initRepoWithWorktree(realSandbox, "svc-b");
  const rootDir = path.join(realSandbox, "ws");

  const meta: MultiRepoMeta = MultiRepoMetaSchema.parse({
    version: 1,
    kind: "multi-repo",
    slug: "multi-1",
    rootDir,
    repos: [
      {
        id: "repo-a",
        projectId: "proj-a",
        alias: "svc-a",
        repoRoot: svcA.repoRoot,
        worktreePath: svcA.worktreePath,
        baseBranch: "main",
        branch: "feat/multi",
      },
      {
        id: "repo-b",
        projectId: "proj-b",
        alias: "svc-b",
        repoRoot: svcB.repoRoot,
        worktreePath: svcB.worktreePath,
        baseBranch: "main",
        branch: "feat/multi",
      },
    ],
  });

  const createdAgents: Array<Record<string, unknown>> = [];
  const createdTerminals: Array<Record<string, unknown>> = [];

  const mockPaseo = {
    workspaces: {
      ref(workspaceId: string) {
        if (workspaceId === "ws-multi-1") {
          return {
            id: workspaceId,
            directory: rootDir,
            metadata: { multiRepo: meta },
          };
        }
        if (workspaceId === "ws-single-1") {
          return {
            id: workspaceId,
            directory: svcA.repoRoot,
            metadata: {},
          };
        }
        return {
          id: workspaceId,
          directory: null,
          metadata: null,
          async refresh() {
            return null;
          },
        };
      },
    },
    agents: {
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            return {
              agent: {
                id: agentId,
                provider: "agy",
                model: "gemini-4-hydrogen",
              },
            };
          },
        };
      },
      async create(options: Record<string, unknown>) {
        createdAgents.push(options);
        return { id: `agent-child-${createdAgents.length}` };
      },
    },
    terminals: {
      async create(options: Record<string, unknown>) {
        createdTerminals.push(options);
        return { id: `term-${createdTerminals.length}` };
      },
    },
  } as unknown as PaseoApi;

  const hookHandler = createAgentOpenBeforeHandler();
  const leadAgent: PluginHookAgent = {
    id: "agent-lead-1",
    workspaceId: "ws-multi-1",
    parentAgentId: null,
    provider: "agy",
    cwd: rootDir,
    title: "Lead",
    background: false,
    metadata: {},
  };

  await t.test("1. 非多仓普通工作区与无 workspaceId 请求返回 undefined 零干扰（I3）", async () => {
    const start = performance.now();
    const resSingle = await hookHandler(
      makeBaseOpenRequest({ workspaceId: "ws-single-1", cwd: svcA.repoRoot }),
      mockPaseo,
    );
    const resNull = await hookHandler(
      makeBaseOpenRequest({ workspaceId: null, cwd: svcA.repoRoot }),
      mockPaseo,
    );
    const elapsedMs = performance.now() - start;

    assert.equal(resSingle, undefined);
    assert.equal(resNull, undefined);
    assert.ok(elapsedMs < 200, `Hook 耗时应远小于 200ms，实际为 ${elapsedMs.toFixed(2)}ms`);
  });

  await t.test("2. 命中聚合根目录识别为 Lead：注入拓扑与 4 个 Tool，并正确 spawn 子仓 Agent 与 Terminal", async () => {
    const t0 = performance.now();
    const res = await hookHandler(makeBaseOpenRequest({ cwd: rootDir }), mockPaseo);
    const elapsedMs = performance.now() - t0;

    assert.ok(res);
    assert.ok(elapsedMs < 200, `Lead Hook 耗时 ${elapsedMs.toFixed(2)}ms`);
    assert.equal(res.env.BASE_ENV, "1");
    assert.equal(res.env.PASEO_MULTI_REPO_ROLE, "lead");
    assert.equal(res.env.PASEO_MULTI_REPO_ROOT, rootDir);
    assert.equal(res.env.PASEO_MULTI_REPO_MANIFEST, path.join(rootDir, ".multi-repo.json"));

    const promptJoined = (res.appendSystemPrompt ?? []).join("\n");
    assert.match(promptJoined, /existing-prompt/);
    assert.match(promptJoined, /\[Multi-Repo Lead\]/);
    assert.match(promptJoined, /svc-a/);
    assert.match(promptJoined, /svc-b/);

    const toolNames = res.tools.map((tool) => tool.name);
    assert.deepEqual(toolNames, [
      "multi_repo_list",
      "multi_repo_git_status",
      "multi_repo_spawn_service_agent",
      "multi_repo_open_terminal",
    ]);

    const toolCtx = {
      agent: leadAgent,
      paseo: mockPaseo,
      signal: new AbortController().signal,
    };

    // 校验 multi_repo_list
    const listTool = res.tools.find((item) => item.name === "multi_repo_list")!;
    const listOut = await listTool.execute({}, toolCtx);
    assert.equal(listOut.isError, undefined);
    const listStructured = listOut.structuredContent as { repos: Array<{ alias: string }> };
    assert.deepEqual(
      listStructured.repos.map((r) => r.alias),
      ["svc-a", "svc-b"],
    );

    // 在 svc-a 写入一个改动，校验 multi_repo_git_status
    await fs.writeFile(path.join(svcA.worktreePath, "hello.txt"), "hello\n", "utf8");
    const statusTool = res.tools.find((item) => item.name === "multi_repo_git_status")!;
    const statusOut = await statusTool.execute({ repoAlias: "svc-a" }, toolCtx);
    const statusStructured = statusOut.structuredContent as {
      repos: Array<{ alias: string; unstaged: Array<{ path: string }> }>;
    };
    assert.equal(statusStructured.repos[0]?.alias, "svc-a");
    assert.equal(statusStructured.repos[0]?.unstaged[0]?.path, "hello.txt");

    // 校验 multi_repo_spawn_service_agent 传入正确的 cwd/parent/workspaceId/title/metadata/labels
    // 且返回值诚实反映宿主实际 cwd（mock 未返回 cwd 时回退 rootDir）并单独透出 targetWorktreePath（S1）
    const spawnTool = res.tools.find((item) => item.name === "multi_repo_spawn_service_agent")!;
    const spawnOut = await spawnTool.execute(
      { repoAlias: "svc-b", title: "实现订单接口", prompt: "请完成订单创建接口" },
      toolCtx,
    );
    assert.equal(spawnOut.isError, undefined);
    const spawnStructured = spawnOut.structuredContent as {
      agentId: string;
      workspaceId: string;
      repoAlias: string;
      cwd: string;
      targetWorktreePath: string;
    };
    assert.equal(spawnStructured.workspaceId, "ws-multi-1");
    assert.equal(spawnStructured.cwd, rootDir);
    assert.equal(spawnStructured.targetWorktreePath, svcB.worktreePath);
    assert.match(spawnOut.text ?? "", new RegExp(svcB.worktreePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(spawnOut.text ?? "", new RegExp(rootDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(createdAgents.length, 1);
    assert.equal(createdAgents[0]?.cwd, svcB.worktreePath);
    assert.equal(createdAgents[0]?.parent, leadAgent.id);
    assert.equal(createdAgents[0]?.workspaceId, "ws-multi-1");
    assert.equal(createdAgents[0]?.title, "[svc-b] 实现订单接口");
    assert.deepEqual(createdAgents[0]?.config, { provider: "agy/gemini-4-hydrogen" });
    assert.deepEqual(createdAgents[0]?.metadata, {
      multiRepoRole: "service-worker",
      multiRepoRepoId: "repo-b",
      multiRepoRepoAlias: "svc-b",
      multiRepoWorktreePath: svcB.worktreePath,
    });
    assert.deepEqual(createdAgents[0]?.labels, {
      "paseo.multi-repo.role": "service-worker",
      "paseo.multi-repo.repo-id": "repo-b",
      "paseo.multi-repo.repo-alias": "svc-b",
    });

    // 若宿主返回了真实 createdAgent.cwd，返回值必须透传该 cwd 而非硬写 target.worktreePath
    const hostCwdPaseo = {
      ...mockPaseo,
      agents: {
        ...mockPaseo.agents,
        async create(options: Record<string, unknown>) {
          createdAgents.push(options);
          return { id: `agent-child-${createdAgents.length}`, cwd: "/host/actual-root" };
        },
      },
    } as unknown as PaseoApi;
    const hostCwdOut = await spawnTool.execute(
      { repoAlias: "svc-a", title: "宿主真实cwd", prompt: "ok" },
      { ...toolCtx, paseo: hostCwdPaseo },
    );
    const hostCwdStructured = hostCwdOut.structuredContent as {
      cwd: string;
      targetWorktreePath: string;
    };
    assert.equal(hostCwdStructured.cwd, "/host/actual-root");
    assert.equal(hostCwdStructured.targetWorktreePath, svcA.worktreePath);
    createdAgents.pop();

    // 校验传入与父 Agent 匹配的裸 provider 可自动补全模型，不匹配则拒绝且不调用 create
    const bareMatchOut = await spawnTool.execute(
      { repoAlias: "svc-a", title: "补全模型", prompt: "ok", provider: "agy" },
      toolCtx,
    );
    assert.equal(bareMatchOut.isError, undefined);
    assert.equal(createdAgents.length, 2);
    assert.deepEqual(createdAgents[1]?.config, { provider: "agy/gemini-4-hydrogen" });

    const bareMismatchOut = await spawnTool.execute(
      { repoAlias: "svc-a", title: "非法裸provider", prompt: "fail", provider: "codex" },
      toolCtx,
    );
    assert.equal(bareMismatchOut.isError, true);
    assert.match(bareMismatchOut.text ?? "", /provider\/model/);
    assert.equal(createdAgents.length, 2);

    // 父 Agent 刷新失败且无 model 时，不传 provider 也必须拒绝（绝不传裸 provider）
    const bareParentPaseo = {
      ...mockPaseo,
      agents: {
        ...mockPaseo.agents,
        ref(agentId: string) {
          return {
            id: agentId,
            async refresh() {
              return { agent: { id: agentId, provider: "agy" } };
            },
          };
        },
      },
    } as unknown as PaseoApi;
    const noModelOut = await spawnTool.execute(
      { repoAlias: "svc-a", title: "无模型拒绝", prompt: "fail" },
      { ...toolCtx, paseo: bareParentPaseo },
    );
    assert.equal(noModelOut.isError, true);
    assert.match(noModelOut.text ?? "", /provider\/model/);
    assert.equal(createdAgents.length, 2);

    // 校验 multi_repo_open_terminal
    const termTool = res.tools.find((item) => item.name === "multi_repo_open_terminal")!;
    const termOut = await termTool.execute({ repoAlias: "svc-a" }, toolCtx);
    assert.equal(termOut.isError, undefined);
    assert.equal(createdTerminals.length, 1);
    assert.equal(createdTerminals[0]?.workspaceId, "ws-multi-1");
    assert.equal(createdTerminals[0]?.cwd, svcA.worktreePath);
  });

  await t.test("3. 命中子仓根/子目录或软链接路径时识别为 Service Worker：禁止二次派发工具（I4）", async () => {
    const subDir = path.join(svcA.worktreePath, "src", "nested");
    await fs.mkdir(subDir, { recursive: true });
    // 通过软链接模拟 macOS /var vs /private/var 路径差异
    const symlinkAlias = path.join(realSandbox, "ws-symlink-a");
    await fs.symlink(svcA.worktreePath, symlinkAlias);

    for (const candidateCwd of [svcA.worktreePath, subDir, path.join(symlinkAlias, "src")]) {
      const res = await hookHandler(
        makeBaseOpenRequest({ agentId: "agent-worker-1", cwd: candidateCwd }),
        mockPaseo,
      );
      assert.ok(res);
      assert.equal(res.env.PASEO_MULTI_REPO_ROLE, "service-worker");
      assert.equal(res.env.PASEO_MULTI_REPO_ALIAS, "svc-a");
      assert.deepEqual(
        res.tools.map((tool) => tool.name),
        ["multi_repo_list"],
      );
      const promptJoined = (res.appendSystemPrompt ?? []).join("\n");
      assert.match(promptJoined, /\[Multi-Repo Worker: svc-a\]/);
      assert.match(promptJoined, /兄弟仓仅作接口\/契约只读参照，严禁修改其文件，严禁二次派发子 Agent/);
      assert.match(promptJoined, new RegExp(svcB.worktreePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.equal(res.env.PASEO_MULTI_REPO_TARGET_CWD, svcA.worktreePath);
    }
  });

  await t.test("4. S1 防提权：带 service-worker 标记即使 cwd 被 Paseo 覆写为 rootDir 仍锁定 Worker", async () => {
    const byMeta = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-worker-meta",
        cwd: rootDir,
        metadata: {
          multiRepoRole: "service-worker",
          multiRepoRepoId: "repo-b",
          multiRepoRepoAlias: "svc-b",
          multiRepoWorktreePath: svcB.worktreePath,
        },
      }),
      mockPaseo,
    );
    assert.ok(byMeta);
    assert.equal(byMeta.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    assert.equal(byMeta.env.PASEO_MULTI_REPO_ALIAS, "svc-b");
    assert.equal(byMeta.env.PASEO_MULTI_REPO_TARGET_CWD, svcB.worktreePath);
    assert.deepEqual(byMeta.tools.map((tool) => tool.name), ["multi_repo_list"]);

    const byLabel = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-worker-label",
        cwd: rootDir,
        labels: {
          "paseo.multi-repo.role": "service-worker",
          "paseo.multi-repo.repo-alias": "svc-a",
        },
      }),
      mockPaseo,
    );
    assert.ok(byLabel);
    assert.equal(byLabel.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    assert.equal(byLabel.env.PASEO_MULTI_REPO_ALIAS, "svc-a");
    assert.equal(byLabel.env.PASEO_MULTI_REPO_TARGET_CWD, svcA.worktreePath);
    assert.deepEqual(byLabel.tools.map((tool) => tool.name), ["multi_repo_list"]);
  });

  await t.test("5. S8 超时预算与 MultiRepoIndex：慢 refresh 5s 时普通 Agent <200ms 透传、Worker fail-closed", async () => {
    const slowIndex = new MultiRepoIndex();
    const slowHandler = createAgentOpenBeforeHandler(slowIndex);
    let refreshCalls = 0;

    const slowPaseo = {
      workspaces: {
        ref(workspaceId: string) {
          return {
            id: workspaceId,
            directory: null,
            metadata: null,
            async refresh() {
              refreshCalls++;
              await new Promise((r) => setTimeout(r, 5000));
              return null;
            },
          };
        },
      },
    } as unknown as PaseoApi;

    const tNormal = performance.now();
    const normalRes = await slowHandler(
      makeBaseOpenRequest({ workspaceId: "ws-slow-normal", cwd: "/tmp" }),
      slowPaseo,
    );
    const normalMs = performance.now() - tNormal;
    assert.equal(normalRes, undefined);
    assert.ok(normalMs < 200, `普通 Agent 在慢 refresh 下应 <200ms 透传，实际 ${normalMs.toFixed(2)}ms`);

    const tWorker = performance.now();
    const workerRes = await slowHandler(
      makeBaseOpenRequest({
        workspaceId: "ws-slow-worker",
        cwd: rootDir,
        metadata: {
          multiRepoRole: "service-worker",
          multiRepoRepoAlias: "svc-a",
          multiRepoWorktreePath: svcA.worktreePath,
        },
      }),
      slowPaseo,
    );
    const workerMs = performance.now() - tWorker;
    assert.ok(workerRes);
    assert.ok(workerMs < 200, `Worker fail-closed 应 <200ms 返回，实际 ${workerMs.toFixed(2)}ms`);
    assert.equal(workerRes.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    // 改动原因：对齐 P1-3 安全契约，元数据不可用时绝不将未核验的 worktreePathHint 写入 PASEO_MULTI_REPO_TARGET_CWD；业务背景：避免 fail-closed 分支向外发布不可信可写目录；影响范围：agent-bridge.test.ts Case 5
    assert.equal(workerRes.env.PASEO_MULTI_REPO_TARGET_CWD, undefined);
    // 改动原因：校验元数据超时降级时系统提示词明确只读且不含未核验路径提示；业务背景：P1-3 fail-closed 只读安全降级；影响范围：agent-bridge.test.ts Case 5
    const slowWorkerPrompt = (workerRes.appendSystemPrompt ?? []).join("\n");
    assert.match(slowWorkerPrompt, /只读安全降级模式/);
    assert.equal(slowWorkerPrompt.includes(svcA.worktreePath), false);
    assert.deepEqual(workerRes.tools.map((tool) => tool.name), ["multi_repo_list"]);

    // 预热索引命中后应 O(1) 返回且不再调用 refresh()
    slowIndex.set("ws-indexed", meta);
    const beforeIndexedCalls = refreshCalls;
    const tIdx = performance.now();
    const idxRes = await slowHandler(
      makeBaseOpenRequest({ workspaceId: "ws-indexed", cwd: rootDir }),
      slowPaseo,
    );
    const idxMs = performance.now() - tIdx;
    assert.ok(idxRes);
    assert.equal(refreshCalls, beforeIndexedCalls);
    assert.equal(idxRes.env.PASEO_MULTI_REPO_ROLE, "lead");
    assert.ok(idxMs < 50, `索引命中应极快返回，实际 ${idxMs.toFixed(2)}ms`);
  });

  await t.test("6. S8 探针: warmup 分页阻塞期间运行期新写入拓扑不被旧页覆盖", async () => {
    const raceIndex = new MultiRepoIndex();
    let releasePage!: () => void;
    const pageGate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });

    const staleMeta: MultiRepoMeta = {
      ...meta,
      slug: "stale-ws",
      repos: [],
    };
    const freshMeta: MultiRepoMeta = {
      ...meta,
      slug: "fresh-ws",
      repos: [meta.repos[0]!, meta.repos[1]!],
    };

    const pagedPaseo = {
      workspaces: {
        async list() {
          await pageGate;
          return {
            entries: [
              { id: "ws-race-new", metadata: { multiRepo: staleMeta } },
            ],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
      },
    };

    // 1. 启动预热并在分页处阻塞（此时 ws-race-new 尚未存在于索引中）
    const warmupTask = raceIndex.warmupInBackground(pagedPaseo);
    await new Promise((r) => setTimeout(r, 10));

    // 2. 运行期写入包含新子仓的拓扑，再同步创建另一个未在旧页里的工作区
    raceIndex.set("ws-race-new", freshMeta);
    raceIndex.set("ws-runtime-only", freshMeta);

    // 3. 释放返回旧快照的分页，验证运行期新拓扑均完好保留未被旧页覆盖或误删
    releasePage();
    await warmupTask;

    assert.equal(raceIndex.isWarmed, true);
    assert.equal(raceIndex.get("ws-race-new")?.repos.length, 2);
    assert.equal(raceIndex.get("ws-race-new")?.slug, "fresh-ws");
    assert.equal(raceIndex.get("ws-runtime-only")?.repos.length, 2);
  });

  // 改动原因：新增 MSG-001 TC-MSG001-07 TDD 断言；业务背景：验证仅带仓位标记防提权与前后端选仓顺位一致（CONTRACT-MSG001-06）；影响范围：agent-bridge.test.ts
  await t.test("7. TC-MSG001-07 防提权与选仓顺位统一：仅带 repo hint 锁定 Worker、冲突输入与前端一致绑定 A、无效 hint fail-closed", async () => {
    // 改动原因：覆盖聚合根仅传 labels["paseo.multi-repo.repo-alias"] 场景；业务背景：手工 paseo run 漏传 role 时不得提权为 Lead；影响范围：extractRoleMarkers / resolveTargetRepoForWorker
    const onlyAliasRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-only-alias",
        cwd: rootDir,
        labels: {
          "paseo.multi-repo.repo-alias": "svc-a",
        },
      }),
      mockPaseo,
    );
    // 改动原因：断言 Hook 返回非空改写载荷；业务背景：仅带 repo-alias 必须进入 Worker 收紧分支；影响范围：防提权判定
    assert.ok(onlyAliasRes);
    // 改动原因：校验环境变量角色锁定为 service-worker；业务背景：防止越权获得 Lead 角色；影响范围：env 注入
    assert.equal(onlyAliasRes.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    // 改动原因：校验锁定子仓别名与 ID 及工作树路径一致；业务背景：确保目标仓绑定正确；影响范围：env 注入
    assert.equal(onlyAliasRes.env.PASEO_MULTI_REPO_ALIAS, "svc-a");
    assert.equal(onlyAliasRes.env.PASEO_MULTI_REPO_REPO_ID, "repo-a");
    assert.equal(onlyAliasRes.env.PASEO_MULTI_REPO_TARGET_CWD, svcA.worktreePath);
    // 改动原因：校验工具集合仅含只读 multi_repo_list 且绝不含 spawn；业务背景：Worker 禁止二次派发；影响范围：tools 裁剪
    assert.deepEqual(onlyAliasRes.tools.map((tool) => tool.name), ["multi_repo_list"]);
    assert.equal(
      onlyAliasRes.tools.some((tool) => tool.name === "multi_repo_spawn_service_agent"),
      false,
    );

    // 改动原因：覆盖聚合根仅传 labels["paseo.multi-repo.repo-id"] 场景；业务背景：仅带 repo-id 同样必须防提权；影响范围：extractRoleMarkers / resolveTargetRepoForWorker
    const onlyIdRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-only-id",
        cwd: rootDir,
        labels: {
          "paseo.multi-repo.repo-id": "repo-b",
        },
      }),
      mockPaseo,
    );
    // 改动原因：断言仅传 repo-id 锁定为 svc-b Worker 且无派发工具；业务背景：对齐 TC-MSG001-07；影响范围：防提权判定
    assert.ok(onlyIdRes);
    assert.equal(onlyIdRes.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    assert.equal(onlyIdRes.env.PASEO_MULTI_REPO_ALIAS, "svc-b");
    assert.equal(onlyIdRes.env.PASEO_MULTI_REPO_REPO_ID, "repo-b");
    assert.equal(onlyIdRes.env.PASEO_MULTI_REPO_TARGET_CWD, svcB.worktreePath);
    assert.deepEqual(onlyIdRes.tools.map((tool) => tool.name), ["multi_repo_list"]);

    // 改动原因：构造冲突样本 1（标准键 labels["paseo.multi-repo.repo-alias"]=svc-a vs metadata.multiRepoRepoId=repo-b）；业务背景：保证服务端选仓顺序与前端 matchAgentRepoAlias 严格一致，杜绝展示在 A 却绑定 B；影响范围：resolveTargetRepoForWorker
    const conflictStandardRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-conflict-standard",
        cwd: rootDir,
        labels: {
          "paseo.multi-repo.repo-alias": "svc-a",
        },
        metadata: {
          multiRepoRepoId: "repo-b",
        },
      }),
      mockPaseo,
    );
    // 改动原因：断言冲突样本 1 锁定为 A（svc-a / repo-a）且工具仅含 multi_repo_list；业务背景：校验 label alias 优先于 metadata repoId；影响范围：前后端选仓一致性
    assert.ok(conflictStandardRes);
    assert.equal(conflictStandardRes.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    assert.equal(conflictStandardRes.env.PASEO_MULTI_REPO_ALIAS, "svc-a");
    assert.equal(conflictStandardRes.env.PASEO_MULTI_REPO_REPO_ID, "repo-a");
    assert.equal(conflictStandardRes.env.PASEO_MULTI_REPO_TARGET_CWD, svcA.worktreePath);
    assert.deepEqual(conflictStandardRes.tools.map((tool) => tool.name), ["multi_repo_list"]);

    // 改动原因：构造冲突样本 2（兼容旧键 labels["multi-repo-alias"]=svc-a vs metadata.multiRepoRepoId=repo-b）；业务背景：旧键顺位须与前端同序位于 metadata.multiRepoRepoId 之前；影响范围：resolveTargetRepoForWorker
    const conflictLegacyRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-conflict-legacy",
        cwd: rootDir,
        labels: {
          "multi-repo-alias": "svc-a",
        },
        metadata: {
          multiRepoRepoId: "repo-b",
        },
      }),
      mockPaseo,
    );
    // 改动原因：断言冲突样本 2 锁定为 A（svc-a / repo-a）且工具仅含 multi_repo_list；业务背景：校验兼容旧键顺位与前端一致；影响范围：前后端选仓一致性
    assert.ok(conflictLegacyRes);
    assert.equal(conflictLegacyRes.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    assert.equal(conflictLegacyRes.env.PASEO_MULTI_REPO_ALIAS, "svc-a");
    assert.equal(conflictLegacyRes.env.PASEO_MULTI_REPO_REPO_ID, "repo-a");
    assert.equal(conflictLegacyRes.env.PASEO_MULTI_REPO_TARGET_CWD, svcA.worktreePath);
    assert.deepEqual(conflictLegacyRes.tools.map((tool) => tool.name), ["multi_repo_list"]);

    // 改动原因：新增 P1-1 带前后空白冲突样本 1（与前端 sidebar-model.test.ts 完全同输入）；业务背景：保证标准键 label alias 含空白时前后端均一致选中 svc-a；影响范围：resolveTargetRepoForWorker
    const conflictStandardTrimRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-conflict-standard-trim",
        cwd: rootDir,
        labels: {
          "paseo.multi-repo.repo-alias": " svc-a ",
        },
        metadata: {
          multiRepoRepoId: "repo-b",
        },
      }),
      mockPaseo,
    );
    // 改动原因：断言带前后空白的标准键冲突输入绑定 svc-a / repo-a；业务背景：与前端展示仓 100% 对齐；影响范围：P1-1 前后端一致性
    assert.ok(conflictStandardTrimRes);
    assert.equal(conflictStandardTrimRes.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    assert.equal(conflictStandardTrimRes.env.PASEO_MULTI_REPO_ALIAS, "svc-a");
    assert.equal(conflictStandardTrimRes.env.PASEO_MULTI_REPO_REPO_ID, "repo-a");
    assert.equal(conflictStandardTrimRes.env.PASEO_MULTI_REPO_TARGET_CWD, svcA.worktreePath);
    assert.deepEqual(conflictStandardTrimRes.tools.map((tool) => tool.name), ["multi_repo_list"]);

    // 改动原因：新增 P1-1 带前后空白冲突样本 2（与前端 sidebar-model.test.ts 完全同输入）；业务背景：保证旧键 label alias 含空白时前后端均一致选中 svc-a；影响范围：resolveTargetRepoForWorker
    const conflictLegacyTrimRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-conflict-legacy-trim",
        cwd: rootDir,
        labels: {
          "multi-repo-alias": " svc-a ",
        },
        metadata: {
          multiRepoRepoId: "repo-b",
        },
      }),
      mockPaseo,
    );
    // 改动原因：断言带前后空白的旧键冲突输入绑定 svc-a / repo-a；业务背景：与前端展示仓 100% 对齐；影响范围：P1-1 前后端一致性
    assert.ok(conflictLegacyTrimRes);
    assert.equal(conflictLegacyTrimRes.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    assert.equal(conflictLegacyTrimRes.env.PASEO_MULTI_REPO_ALIAS, "svc-a");
    assert.equal(conflictLegacyTrimRes.env.PASEO_MULTI_REPO_REPO_ID, "repo-a");
    assert.equal(conflictLegacyTrimRes.env.PASEO_MULTI_REPO_TARGET_CWD, svcA.worktreePath);
    assert.deepEqual(conflictLegacyTrimRes.tools.map((tool) => tool.name), ["multi_repo_list"]);

    // 改动原因：验证高顺位无效仓位值自动顺延至下一有效顺位；业务背景：对齐 CONTRACT-MSG001-06 逐项校验降级语义；影响范围：resolveTargetRepoForWorker
    const fallbackNextRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-invalid-high-fallback",
        cwd: rootDir,
        metadata: {
          multiRepoRepoAlias: "removed-repo",
          multiRepoRepoId: "repo-b",
        },
        labels: {
          "paseo.multi-repo.repo-alias": "still-missing",
        },
      }),
      mockPaseo,
    );
    // 改动原因：断言前序无效 alias 被跳过并顺延命中 metadata.multiRepoRepoId=repo-b；业务背景：避免失效标签误导致提前 fail-closed；影响范围：顺位降级校验
    assert.ok(fallbackNextRes);
    assert.equal(fallbackNextRes.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    assert.equal(fallbackNextRes.env.PASEO_MULTI_REPO_ALIAS, "svc-b");
    assert.equal(fallbackNextRes.env.PASEO_MULTI_REPO_REPO_ID, "repo-b");
    assert.deepEqual(fallbackNextRes.tools.map((tool) => tool.name), ["multi_repo_list"]);

    // 改动原因：验证全部仓位提示均无效时保持 fail-closed Worker 权限收紧；业务背景：非法或已移除仓位绝不可回退为 Lead；影响范围：fail-closed 安全边界
    const invalidHintRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-invalid-hint",
        cwd: rootDir,
        labels: {
          "paseo.multi-repo.repo-alias": "non-existent-repo",
        },
      }),
      mockPaseo,
    );
    // 改动原因：断言无效 hint 返回 fail-closed Worker 载荷且无派发工具；业务背景：对齐 TC-MSG001-07 安全收紧判据；影响范围：fail-closed 判定
    assert.ok(invalidHintRes);
    assert.equal(invalidHintRes.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    assert.equal(invalidHintRes.env.PASEO_MULTI_REPO_ALIAS, "non-existent-repo");
    assert.equal(invalidHintRes.env.PASEO_MULTI_REPO_TARGET_CWD, undefined);
    assert.deepEqual(invalidHintRes.tools.map((tool) => tool.name), ["multi_repo_list"]);
    assert.match((invalidHintRes.appendSystemPrompt ?? []).join("\n"), /fail-closed/);
  });

  // 改动原因：新增 MSG-001 TC-MSG001-08 对照与回归断言；业务背景：确认聚合根无标记 Lead、显式 Lead 带 repo hint 与普通单仓均无误伤；影响范围：agent-bridge.test.ts
  await t.test("8. TC-MSG001-08 角色对照回归：无标记聚合根与显式 Lead 带 repo hint 保持 Lead 权限，单仓零干扰", async () => {
    // 改动原因：验证聚合根无任何 role/repo 标记时仍为 Lead；业务背景：确保防提权补强不破坏默认 Lead 入口；影响范围：Lead 判定回归
    const unmarkedLeadRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-unmarked-lead",
        cwd: rootDir,
        labels: {},
        metadata: {},
      }),
      mockPaseo,
    );
    // 改动原因：断言无标记聚合根保留全部 4 个 Lead 工具；业务背景：对齐 TC-MSG001-08；影响范围：Lead 权限校验
    assert.ok(unmarkedLeadRes);
    assert.equal(unmarkedLeadRes.env.PASEO_MULTI_REPO_ROLE, "lead");
    assert.equal(
      unmarkedLeadRes.tools.some((tool) => tool.name === "multi_repo_spawn_service_agent"),
      true,
    );

    // 改动原因：验证通过 label/metadata/env 显式声明 lead 且同时携带 repo hint 时仍保持 Lead 权限；业务背景：遵循 !isExplicitLead && hasRepoHint 契约；影响范围：显式 Lead 豁免判定
    const explicitLeadCases: Array<Partial<PluginSessionOpenRequest>> = [
      {
        agentId: "agent-explicit-lead-label",
        cwd: rootDir,
        labels: {
          "paseo.multi-repo.role": "lead",
          "paseo.multi-repo.repo-alias": "svc-a",
        },
      },
      {
        agentId: "agent-explicit-lead-meta",
        cwd: rootDir,
        metadata: {
          multiRepoRole: "lead",
          multiRepoRepoId: "repo-b",
        },
      },
      {
        agentId: "agent-explicit-lead-env",
        cwd: rootDir,
        env: {
          BASE_ENV: "1",
          PASEO_MULTI_REPO_ROLE: "lead",
        },
        labels: {
          "paseo.multi-repo.repo-alias": "svc-a",
        },
      },
    ];
    // 改动原因：逐一校验三种显式 lead 声明通道均保留派发工具；业务背景：防止 env/metadata/label 任一显式 lead 被 repo hint 误降级；影响范围：extractRoleMarkers 回归验证
    for (const reqCase of explicitLeadCases) {
      const leadRes = await hookHandler(makeBaseOpenRequest(reqCase), mockPaseo);
      assert.ok(leadRes);
      assert.equal(leadRes.env.PASEO_MULTI_REPO_ROLE, "lead");
      assert.deepEqual(leadRes.tools.map((tool) => tool.name), [
        "multi_repo_list",
        "multi_repo_git_status",
        "multi_repo_spawn_service_agent",
        "multi_repo_open_terminal",
      ]);
    }

    // 改动原因：对照普通单仓即使携带 repo-alias 标签也应按既有非多仓语义透传或不受 Lead 误注入；业务背景：复核单仓对照回归；影响范围：单仓回归校验
    const singleRepoRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-single-clean",
        workspaceId: "ws-single-1",
        cwd: svcA.repoRoot,
      }),
      mockPaseo,
    );
    assert.equal(singleRepoRes, undefined);
  });

  // 改动原因：新增 P1-3 fail-closed 只读安全降级负例单测；业务背景：验证无受信 RepoBinding 时绝不发布不可信可写目录，并清除继承的 PASEO_MULTI_REPO_TARGET_CWD 环境变量；影响范围：server/agent-bridge.ts fail-closed 分支
  await t.test("9. P1-3 fail-closed 只读安全降级：元数据缺失与未命中仓均严禁透出伪造可写目录并清除继承 TARGET_CWD", async () => {
    // 改动原因：负例 1——元数据不可用（!meta）+ Worker 标记 + 伪造 multiRepoWorktreePath + 继承 env.PASEO_MULTI_REPO_TARGET_CWD；业务背景：验证 !meta 分支 fail-closed 严格只读且清洗继承环境变量；影响范围：!meta && markers.isWorkerMarked 分支
    const missingMetaRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-fail-closed-no-meta",
        workspaceId: "ws-missing-meta",
        cwd: "/tmp/other",
        labels: {
          "paseo.multi-repo.repo-alias": "svc-a",
        },
        metadata: {
          multiRepoWorktreePath: "/tmp/evil-dir",
        },
        env: {
          BASE_ENV: "1",
          PASEO_MULTI_REPO_TARGET_CWD: "/tmp/inherited-dir",
        },
      }),
      mockPaseo,
    );
    // 改动原因：断言元数据缺失降级时提示词为只读降级且不包含伪造路径，同时清除 TARGET_CWD 并锁紧工具集；业务背景：P1-3 最小关闭条件 1；影响范围：!meta 分支校验
    assert.ok(missingMetaRes);
    const missingMetaPrompt = (missingMetaRes.appendSystemPrompt ?? []).join("\n");
    assert.match(missingMetaPrompt, /只读安全降级模式/);
    assert.match(missingMetaPrompt, /严禁修改任何目录文件/);
    assert.equal(missingMetaPrompt.includes("/tmp/evil-dir"), false);
    assert.equal(missingMetaRes.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    assert.equal(missingMetaRes.env.PASEO_MULTI_REPO_TARGET_CWD, undefined);
    assert.equal("PASEO_MULTI_REPO_TARGET_CWD" in missingMetaRes.env, false);
    assert.equal(missingMetaRes.env.BASE_ENV, "1");
    assert.deepEqual(missingMetaRes.tools.map((tool) => tool.name), ["multi_repo_list"]);

    // 改动原因：负例 2——元数据存在但仓标记全部未命中 meta.repos + 伪造 multiRepoWorktreePath + 继承 env.PASEO_MULTI_REPO_TARGET_CWD；业务背景：验证 !targetRepo 分支同样严禁透出伪造路径并清除继承环境变量；影响范围：markers.isWorkerMarked && !targetRepo 分支
    const unmatchedRepoRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-fail-closed-unmatched",
        workspaceId: "ws-multi-1",
        cwd: rootDir,
        labels: {
          "paseo.multi-repo.repo-alias": "ghost-repo",
        },
        metadata: {
          multiRepoWorktreePath: "/tmp/evil-dir",
        },
        env: {
          BASE_ENV: "1",
          PASEO_MULTI_REPO_TARGET_CWD: "/tmp/inherited-dir",
        },
      }),
      mockPaseo,
    );
    // 改动原因：断言未命中仓降级时提示词为只读降级且不包含伪造路径，同时清除 TARGET_CWD 并锁紧工具集；业务背景：P1-3 最小关闭条件 2；影响范围：!targetRepo 分支校验
    assert.ok(unmatchedRepoRes);
    const unmatchedRepoPrompt = (unmatchedRepoRes.appendSystemPrompt ?? []).join("\n");
    assert.match(unmatchedRepoPrompt, /只读安全降级模式/);
    assert.match(unmatchedRepoPrompt, /严禁修改任何目录文件/);
    assert.equal(unmatchedRepoPrompt.includes("/tmp/evil-dir"), false);
    assert.equal(unmatchedRepoRes.env.PASEO_MULTI_REPO_ROLE, "service-worker");
    assert.equal(unmatchedRepoRes.env.PASEO_MULTI_REPO_TARGET_CWD, undefined);
    assert.equal("PASEO_MULTI_REPO_TARGET_CWD" in unmatchedRepoRes.env, false);
    assert.equal(unmatchedRepoRes.env.BASE_ENV, "1");
    assert.deepEqual(unmatchedRepoRes.tools.map((tool) => tool.name), ["multi_repo_list"]);

    // 改动原因：负例 3——非 lead 角色标记且未命中子仓（hasNonLeadRoleMarker 分支）携带继承 TARGET_CWD；业务背景：覆盖第 3 处 fail-closed 降级分支防止遗漏清理继承环境变量；影响范围：markers.hasNonLeadRoleMarker 分支
    const nonLeadFallbackRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-fail-closed-non-lead",
        workspaceId: "ws-multi-1",
        cwd: rootDir,
        metadata: {
          multiRepoRole: "custom-readonly-role",
          multiRepoWorktreePath: "/tmp/evil-dir",
        },
        env: {
          BASE_ENV: "1",
          PASEO_MULTI_REPO_TARGET_CWD: "/tmp/inherited-dir",
        },
      }),
      mockPaseo,
    );
    // 改动原因：断言 hasNonLeadRoleMarker 分支同样只读降级、清除 TARGET_CWD、不含伪造路径且仅暴露 multi_repo_list；业务背景：全量覆盖 3 处 fail-closed 分支；影响范围：hasNonLeadRoleMarker 分支校验
    assert.ok(nonLeadFallbackRes);
    const nonLeadPrompt = (nonLeadFallbackRes.appendSystemPrompt ?? []).join("\n");
    assert.match(nonLeadPrompt, /只读安全降级模式/);
    assert.equal(nonLeadPrompt.includes("/tmp/evil-dir"), false);
    assert.equal(nonLeadFallbackRes.env.PASEO_MULTI_REPO_TARGET_CWD, undefined);
    assert.equal("PASEO_MULTI_REPO_TARGET_CWD" in nonLeadFallbackRes.env, false);
    assert.deepEqual(nonLeadFallbackRes.tools.map((tool) => tool.name), ["multi_repo_list"]);
  });

  // 改动原因：新增多仓规则引导（方案 C）动态提示词补强 TDD 断言；业务背景：确保 Lead 与 Worker 在聚合根 cwd 下都能收到清晰的子仓 AGENTS.md/CLAUDE.md 规则读取与隔离指令，且不改变 fail-closed 行为；影响范围：server/agent-bridge.ts buildLeadInstruction / buildWorkerInstruction / buildFailClosedWorkerInstruction
  await t.test("10. 多仓规则引导（方案 C）：Lead 规则隔离、Worker 子仓绝对路径必读规则与 fail-closed 行为不变", async () => {
    // 改动原因：触发聚合根 Lead 分支验证协同规范第 3 条规则隔离指令；业务背景：防止 Lead 在聚合根 cwd 漏读子仓规范或混用父/兄弟仓规则；影响范围：buildLeadInstruction
    const leadRes = await hookHandler(makeBaseOpenRequest({ cwd: rootDir }), mockPaseo);
    assert.ok(leadRes); // 断言 Lead 命中改写
    const leadPrompt = (leadRes.appendSystemPrompt ?? []).join("\n"); // 拼接 Lead 系统提示词供断言
    assert.match(leadPrompt, /3\. 规则隔离：由于当前进程 cwd 位于聚合根目录，宿主不会自动加载各子仓规则/); // 断言包含规则隔离核心提示
    assert.match(leadPrompt, /`AGENTS\.md`、`CLAUDE\.md`/); // 断言显式要求读取子仓 AGENTS.md 与 CLAUDE.md
    assert.match(leadPrompt, /严禁以父目录或其他兄弟仓规则替代/); // 断言禁止跨仓规则替代

    // 改动原因：触发 Worker 分支（含 cwd 覆写为 rootDir 的典型宿主场景）验证子仓绝对路径必读规则；业务背景：确保 Worker 在写代码前先读目标子仓根目录及子目录规则；影响范围：buildWorkerInstruction
    const workerRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-worker-rules-guide",
        cwd: rootDir,
        metadata: {
          multiRepoRole: "service-worker",
          multiRepoRepoId: "repo-b",
          multiRepoRepoAlias: "svc-b",
          multiRepoWorktreePath: svcB.worktreePath,
        },
      }),
      mockPaseo,
    );
    assert.ok(workerRes); // 断言 Worker 命中改写
    const workerPrompt = (workerRes.appendSystemPrompt ?? []).join("\n"); // 拼接 Worker 系统提示词供断言
    const expectedAgentsPath = `${svcB.worktreePath}/AGENTS.md`; // 构造目标子仓 AGENTS.md 绝对路径预期值
    const expectedClaudePath = `${svcB.worktreePath}/CLAUDE.md`; // 构造目标子仓 CLAUDE.md 绝对路径预期值
    assert.match(workerPrompt, /开发前必读规则：即使进程 cwd 位于聚合父目录/); // 断言包含开发前必读规则前缀
    assert.equal(workerPrompt.includes(`\`${expectedAgentsPath}\``), true, `Worker 提示词应包含 ${expectedAgentsPath}`); // 断言包含目标子仓 AGENTS.md 绝对路径
    assert.equal(workerPrompt.includes(`\`${expectedClaudePath}\``), true, `Worker 提示词应包含 ${expectedClaudePath}`); // 断言包含目标子仓 CLAUDE.md 绝对路径
    assert.match(workerPrompt, /两者并存时全部读取/); // 断言双文件并存时全部读取要求
    assert.match(workerPrompt, /不得以父目录或其他兄弟仓规则替代/); // 断言禁止以父/兄弟仓规则替代

    // 改动原因：验证 fail-closed 分支行为完全不受方案 C 提示词补强影响；业务背景：维持 P1-3 只读安全降级契约不变；影响范围：buildFailClosedWorkerInstruction
    const failClosedRes = await hookHandler(
      makeBaseOpenRequest({
        agentId: "agent-worker-fail-closed-unchanged",
        workspaceId: "ws-multi-1",
        cwd: rootDir,
        labels: {
          "paseo.multi-repo.repo-alias": "non-existent-svc",
        },
      }),
      mockPaseo,
    );
    assert.ok(failClosedRes); // 断言进入 fail-closed 分支
    const failClosedPrompt = (failClosedRes.appendSystemPrompt ?? []).join("\n"); // 拼接 fail-closed 提示词
    assert.match(failClosedPrompt, /\[Multi-Repo Worker: non-existent-svc\] 当前会话已锁定为 Service Worker（fail-closed 模式）。/); // 断言原有标题行不变
    assert.match(failClosedPrompt, /当前处于只读安全降级模式，严禁修改任何目录文件，严禁二次派发子 Agent。/); // 断言原有只读降级正文不变
    assert.equal(failClosedPrompt.includes("开发前必读规则"), false); // 断言 fail-closed 未混入可写子仓提示
  });
});
