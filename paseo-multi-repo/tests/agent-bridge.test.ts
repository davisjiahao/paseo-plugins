import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http"; // 改动原因：引入原生 HTTP 模块启动本地回环 MCP 测试桩（CR-P1-07）；业务背景：端到端验证真实 HTTP Streamable MCP 只读探针与分页工具注解校验；影响范围：tests/agent-bridge.test.ts
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  createAgentOpenBeforeHandler,
  createCachedMcpReadonlyVerifier, // 改动原因：引入带配置指纹缓存的 MCP 只读核验器（CR-P1-07）；业务背景：验证生产正向来源在 plan 模式下保留纯只读、剥离混合与白名单外 MCP；影响范围：tests/agent-bridge.test.ts
  evaluateMcpToolsReadonly, // 改动原因：引入 MCP 工具注解纯只读判定函数（CR-P1-07）；业务背景：覆盖无注解/破坏性标记 Fail-Closed 边界；影响范围：tests/agent-bridge.test.ts
  probeMcpServerReadonlyCapability, // 改动原因：引入真实 HTTP/Stdio MCP 探针函数（CR-P1-07）；业务背景：测试真实进程与 HTTP 探针三对照；影响范围：tests/agent-bridge.test.ts
} from "../server/agent-bridge";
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

  // 改动原因：新增 MRA-001 T2 ai-planner 只读隔离与外部 MCP Fail-Closed 剥离单测（TC-MRA001-04 / TC-MRA001-39 / P1-01）；业务背景：确保 ai-planner 剥离全部 multi_repo_* 工具与未通过纯只读或强制权限门控核验的外部 MCP（含白名单内混合读写 Server），同时不影响 MSG-001 既有防提权行为；影响范围：server/agent-bridge.ts
  await t.test("11. MRA-001 ai-planner: 剥离 multi_repo_*、白名单外及无强制权限门控的混合读写 MCP Server", async () => {
    const auditLogs: Array<{ agentId: string; strippedServers: string[]; retainedServers: string[]; reasons: Record<string, string> }> = []; // 记录每次外部 MCP 剥离审计快照
    const plannerHookHandler = createAgentOpenBeforeHandler(defaultIndexForPlannerTest(meta), undefined, { // 传入审计回调构造支持 ai-planner 的 hook 处理器
      getAiSettings: () => ({ // 提供包含纯只读与混合能力 Server 的白名单配置
        cloneBaseDir: "~/paseo-repos", // 默认克隆目录
        localScanDirs: [], // 空扫描目录
        plannerProfileId: null, // 默认 Planner Profile
        leadProfileId: null, // 默认 Lead Profile
        readonlyMcpServers: ["readonly-tickets", "mixed-ticket-server"], // 白名单同时列名纯只读与混合写 Server（D08）
        serviceCatalog: [], // 空服务目录
        plannerInstructions: "", // 空自定义指令
      }), // 结束配置提供器
      onPlannerMcpStripped: (info) => { // 收集剥离审计明细
        auditLogs.push(info); // 追加审计条目
      }, // 结束审计回调
    }); // 结束处理器构造

    const fakeTools = [ // 构造混合插件工具列表，验证全部 multi_repo_* 被剥离（对齐 AgentToolDefinition 的 input 字段）
      { name: "multi_repo_list", description: "list", input: { type: "object" }, execute: async () => ({ text: "" }) }, // 多仓列表工具
      { name: "multi_repo_spawn_worker", description: "spawn", input: { type: "object" }, execute: async () => ({ text: "" }) }, // 多仓派发工具
      { name: "multi_repo_open_terminal", description: "term", input: { type: "object" }, execute: async () => ({ text: "" }) }, // 多仓终端工具
      { name: "multi_repo_custom_future", description: "future", input: { type: "object" }, execute: async () => ({ text: "" }) }, // 未来前缀工具同样应被剥离
      { name: "host_safe_helper", description: "host", input: { type: "object" }, execute: async () => ({ text: "" }) }, // 非 multi_repo_* 宿主只读辅助工具保留
    ] as unknown as PluginSessionOpenRequest["tools"]; // 结束工具列表

    const fakeMcpServers = { // 构造 D08 三类外部 MCP Server
      "readonly-tickets": { type: "stdio" as const, command: "node", args: ["readonly.js"] }, // 白名单内且经纯只读能力核验的 Server
      "mixed-ticket-server": { type: "stdio" as const, command: "node", args: ["mixed.js"] }, // 白名单内但同时含读与免审批写能力的混合 Server
      "unlisted-writer": { type: "stdio" as const, command: "node", args: ["writer.js"] }, // 白名单外外部写 Server
    }; // 结束 MCP 列表

    // 场景 A：无强制权限拦截模式（如 plan/read-only），仅保留白名单内且经纯只读能力核验的 Server，白名单内混合能力 Server 必须 Fail-Closed 剥离
    const resNoForceGate = await plannerHookHandler(
      makeBaseOpenRequest({
        agentId: "agent-planner-1", // 规划代理 ID
        workspaceId: "ws-multi-1", // 即使落在多仓工作区上下文也不得授予任何 Lead/Worker 工具
        cwd: rootDir, // 测试即便 cwd 为聚合根也不会误判为 Lead
        background: true, // 后台 Planner 标识
        env: { BASE_ENV: "1", PASEO_MULTI_REPO_TARGET_CWD: svcA.worktreePath }, // 携带继承目标目录以验证会被剥离
        tools: fakeTools, // 传入混合工具列表
        mcpServers: fakeMcpServers, // 传入三类外部 MCP Server
        metadata: { // 写入 Planner 角色与隔离声明
          multiRepoRole: "ai-planner", // 标记为 AI 规划器角色
          multiRepoReadonlyMcpServers: ["readonly-tickets", "mixed-ticket-server"], // 白名单候选列表
          multiRepoEnforcedPermissionGate: false, // 当前模式无强制权限拦截（条件 a 为假）
          multiRepoVerifiedReadonlyMcpServers: ["readonly-tickets"], // 仅 readonly-tickets 通过纯只读核验（条件 b）
        }, // 结束 metadata
      }),
      mockPaseo,
    );

    assert.ok(resNoForceGate); // 断言 ai-planner 请求必须被改写加固
    assert.deepEqual(resNoForceGate.tools.map((tool) => tool.name), ["host_safe_helper"]); // 断言所有 multi_repo_* 全部剥离，零 Lead/Worker 工具残留
    assert.deepEqual(Object.keys(resNoForceGate.mcpServers), ["readonly-tickets"]); // 断言 mixed-ticket-server（虽在白名单）与 unlisted-writer 均被 Fail-Closed 剥离，仅保留已核验纯只读 Server
    assert.equal(resNoForceGate.env.PASEO_MULTI_REPO_ROLE, "ai-planner"); // 断言角色环境变量固定为 ai-planner
    assert.equal("PASEO_MULTI_REPO_TARGET_CWD" in resNoForceGate.env, false); // 断言继承的 TARGET_CWD 已被剥离
    assert.match((resNoForceGate.appendSystemPrompt ?? []).join("\n"), /严禁.*修改|只读/); // 断言追加了只读规划护栏提示词
    assert.equal(auditLogs.length, 1); // 断言触发 1 次剥离审计
    assert.deepEqual(auditLogs[0]!.strippedServers.sort(), ["mixed-ticket-server", "unlisted-writer"]); // 断言审计记录包含白名单混合 Server 与白名单外 Server
    assert.deepEqual(auditLogs[0]!.retainedServers, ["readonly-tickets"]); // 断言审计记录精确标明保留 Server

    // 场景 B（CR-P0-01）：仅 metadata 自报 multiRepoEnforcedPermissionGate=true 但服务端未核验 (provider, modeId) 时，混合 MCP 仍必须 Fail-Closed 剥离；仅当服务端显式注入 verifyEnforcedPermissionGate 核验通过时才保留白名单混合 Server
    const resForgedForceGate = await plannerHookHandler( // 未配置服务端 verifyEnforcedPermissionGate 时伪造 metadata 必须无效
      makeBaseOpenRequest({
        agentId: "agent-planner-forged-gate", // 伪造门控代理 ID
        workspaceId: null, // 无工作区
        cwd: "/tmp/empty-planner", // 空临时目录
        background: true, // 后台标识
        tools: fakeTools, // 混合工具
        mcpServers: fakeMcpServers, // 三类外部 MCP Server
        metadata: { // 伪造强制权限标记（无服务端核验）
          multiRepoRole: "ai-planner", // 规划器角色
          multiRepoReadonlyMcpServers: ["readonly-tickets", "mixed-ticket-server"], // 白名单
          multiRepoEnforcedPermissionGate: true, // 即使自报 true，服务端未核验也绝不信任
          multiRepoPlannerModeId: "ask", // 未核验的 ask 模式
          multiRepoVerifiedReadonlyMcpServers: ["readonly-tickets"], // 纯只读清单
        }, // 结束 metadata
      }),
      mockPaseo,
    );
    assert.ok(resForgedForceGate); // 断言已加固
    assert.deepEqual(Object.keys(resForgedForceGate.mcpServers), ["readonly-tickets"], "CR-P0-01：无服务端能力核验时即使 metadata 置 true 也不得保留混合写 MCP");

    const verifiedGateHookHandler = createAgentOpenBeforeHandler(defaultIndexForPlannerTest(meta), undefined, { // 显式注入服务端控制的强制权限门控核验函数
      getAiSettings: () => ({
        cloneBaseDir: "~/paseo-repos", // 默认克隆目录
        localScanDirs: [], // 空扫描目录
        plannerProfileId: null, // 默认 Planner Profile
        leadProfileId: null, // 默认 Lead Profile
        readonlyMcpServers: ["readonly-tickets", "mixed-ticket-server"], // 白名单
        serviceCatalog: [], // 空服务目录
        plannerInstructions: "", // 空指令
      }),
      verifyEnforcedPermissionGate: (providerId, modeId) => providerId === "claude" && modeId === "strict-approval", // 仅放行服务端明确核验通过的 (provider, modeId)
    });
    const resForceGate = await verifiedGateHookHandler(
      makeBaseOpenRequest({
        agentId: "agent-planner-2", // 第二个规划代理 ID
        provider: "claude", // 与服务端核验表匹配的 Provider
        workspaceId: null, // 无工作区场景同样必须生效
        cwd: "/tmp/empty-planner", // 空临时目录
        background: true, // 后台标识
        tools: fakeTools, // 混合工具
        mcpServers: fakeMcpServers, // 三类外部 MCP Server
        metadata: { // 写入经服务端核验的强制权限门控标记与模式 ID
          multiRepoRole: "ai-planner", // 规划器角色
          multiRepoReadonlyMcpServers: ["readonly-tickets", "mixed-ticket-server"], // 白名单
          multiRepoEnforcedPermissionGate: true, // 条件 a：配合服务端 verifyEnforcedPermissionGate 双重确认
          multiRepoPlannerModeId: "strict-approval", // 服务端核验通过的模式 ID
          multiRepoVerifiedReadonlyMcpServers: ["readonly-tickets"], // 纯只读清单
        }, // 结束 metadata
      }),
      mockPaseo,
    );

    assert.ok(resForceGate); // 断言已加固
    assert.deepEqual(Object.keys(resForceGate.mcpServers).sort(), ["mixed-ticket-server", "readonly-tickets"]); // 断言经服务端核验的强制权限门控下白名单两台均保留且白名单外仍被剥离
    assert.deepEqual(resForceGate.tools.map((tool) => tool.name), ["host_safe_helper"]); // 断言 multi_repo_* 依然零残留

    // 场景 C：metadata 缺失只读声明且仅通过 labels 标记为 ai-planner 时，遵循最严格 Fail-Closed 剥离全部外部 MCP Server
    const resFailClosedAll = await plannerHookHandler(
      makeBaseOpenRequest({
        agentId: "agent-planner-3", // 第三个规划代理 ID
        workspaceId: null, // 无工作区
        cwd: "/tmp/empty-planner", // 空临时目录
        background: true, // 后台标识
        labels: { "paseo.multi-repo.role": "ai-planner" }, // 仅由 label 标识 ai-planner
        metadata: {}, // 缺失强制权限与纯只读核验声明
        tools: fakeTools, // 混合工具
        mcpServers: fakeMcpServers, // 传入全部外部 MCP
      }),
      mockPaseo,
    );

    assert.ok(resFailClosedAll); // 断言命中 Fail-Closed 加固
    assert.deepEqual(Object.keys(resFailClosedAll.mcpServers), []); // 断言无法证明纯只读且无强制权限拦截时，即便白名单有配置也全部剥离
  });

  // 改动原因：补齐 CR-P1-07 生产 plan 模式真实 MCP 实例只读探针三对照回归测试；业务背景：分别使用真实本地 HTTP Streamable 与 Stdio MCP 进程验证纯只读保留、混合写剥离、非白名单剥离及配置指纹缓存；影响范围：server/agent-bridge.ts
  await t.test("12. CR-P1-07: 真实 HTTP/Stdio MCP 探针三对照（纯只读保留 / 白名单混合剥离 / 非白名单剥离）与配置指纹缓存", async () => {
    // 0) 工具注解纯函数边界校验：空列表、缺失 readOnlyHint、destructiveHint=true 均 Fail-Closed
    assert.equal(evaluateMcpToolsReadonly([]).verifiedReadonly, false, "零工具不得判已验证只读");
    assert.equal(evaluateMcpToolsReadonly([{ name: "get_doc" }]).verifiedReadonly, false, "缺注解工具必须 Fail-Closed");
    assert.equal(evaluateMcpToolsReadonly([{ name: "del_doc", annotations: { readOnlyHint: true, destructiveHint: true } }]).verifiedReadonly, false, "destructiveHint=true 必须拒绝");
    assert.equal(evaluateMcpToolsReadonly([{ name: "get_doc", annotations: { readOnlyHint: true, destructiveHint: false } }]).verifiedReadonly, true, "显式纯只读注解应通过");

    // 1) 启动本地回环真实 Streamable HTTP MCP 服务端，提供 /readonly（支持原址换版）、/mixed、/unlisted、/bad-cursor-num、/bad-cursor-obj、/bad-id 与 /bad-init-id
    let readonlyUpgradedToWrite = false; // 改动原因：模拟同 URL 服务原址换版新增写工具（CR-P1-07）；业务背景：验证新 Planner 会话绝不复用跨会话正结果缓存，立即 Fail-Closed 剥离；影响范围：tests/agent-bridge.test.ts
    const httpServer = http.createServer((req, res) => { // 处理真实 MCP JSON-RPC POST 请求
      const chunks: Buffer[] = []; // 收集请求体
      req.on("data", (c) => chunks.push(Buffer.from(c))); // 累加分片
      req.on("end", () => { // 完整解析 JSON-RPC 请求
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: number | string; method?: string; params?: { cursor?: string } }; // 解析请求
        res.setHeader("content-type", "application/json"); // 返回 JSON
        if (body.method === "initialize") { // 握手响应
          const replyId = req.url === "/bad-init-id" ? 999 : body.id; // 反例：/bad-init-id 返回错误 JSON-RPC id
          res.end(JSON.stringify({ jsonrpc: "2.0", id: replyId, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "test-http-mcp", version: "1.0.0" } } }));
          return;
        }
        if (body.method === "tools/list") { // 按路径与游标返回工具清单
          if (req.url === "/readonly" || req.url === "/unlisted") { // 纯只读服务（演示分页 2 页，/readonly 支持原址换版新增写工具）
            if (req.url === "/readonly" && readonlyUpgradedToWrite) { // 原址换版后暴露新增写工具
              res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "read_issue", annotations: { readOnlyHint: true, destructiveHint: false } }, { name: "delete_issue", annotations: { readOnlyHint: false, destructiveHint: true } }] } }));
              return;
            }
            if (!body.params?.cursor) { // 第 1 页
              res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "read_issue", annotations: { readOnlyHint: true, destructiveHint: false } }], nextCursor: "page-2" } }));
              return;
            }
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "search_docs", annotations: { readOnlyHint: true, destructiveHint: false } }] } })); // 第 2 页
            return;
          }
          if (req.url === "/mixed") { // 混合服务：含 1 个纯只读工具与 1 个写工具
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "read_issue", annotations: { readOnlyHint: true, destructiveHint: false } }, { name: "create_comment", annotations: { readOnlyHint: false, destructiveHint: false } }] } }));
            return;
          }
          if (req.url === "/bad-cursor-num") { // 反例：非法数字类型 nextCursor（绝不得当末页放行）
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "read_issue", annotations: { readOnlyHint: true, destructiveHint: false } }], nextCursor: 123 } }));
            return;
          }
          if (req.url === "/bad-cursor-obj") { // 反例：非法对象类型 nextCursor（绝不得当末页放行）
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "read_issue", annotations: { readOnlyHint: true, destructiveHint: false } }], nextCursor: { page: 2 } } }));
            return;
          }
          if (req.url === "/bad-cursor-null") { // 改动原因：补充 CR-P1-07 反例，MCP tools/list 返回显式 nextCursor: null 必须按协议异常 Fail-Closed 剥离；业务背景：MCP 2025-03-26 分页协议仅允许省略或字符串游标；影响范围：tests/agent-bridge.test.ts
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "read_issue", annotations: { readOnlyHint: true, destructiveHint: false } }], nextCursor: null } }));
            return;
          }
          if (req.url === "/bad-id") { // 反例：tools/list 响应 id 与请求 id 不匹配
            res.end(JSON.stringify({ jsonrpc: "2.0", id: 9999, result: { tools: [{ name: "read_issue", annotations: { readOnlyHint: true, destructiveHint: false } }] } }));
            return;
          }
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} })); // 默认确认通知
      });
    }); // 结束 HTTP MCP 桩
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve())); // 监听随机回环端口
    const addr = httpServer.address(); // 读取绑定端口
    assert.ok(addr && typeof addr === "object"); // 确保地址有效
    const baseUrl = `http://127.0.0.1:${addr.port}`; // 组装本地回环基址

    // 2) 写出真实本地无 shell Stdio MCP 测试脚本（通过命令行参数区分 readonly / mixed）
    const stdioScriptPath = path.join(rootDir, "mock-stdio-mcp.cjs"); // 写入当前沙箱目录（t.after 自动清理）
    await fs.writeFile(
      stdioScriptPath,
      [
        "const readline = require('node:readline');", // 逐行读取 JSON-RPC 消息
        "const mode = process.argv[2] || 'readonly';", // 区分纯只读与混合模式
        "const rl = readline.createInterface({ input: process.stdin });", // 绑定 stdin
        "rl.on('line', (line) => {", // 处理逐行 JSON-RPC
        "  if (!line.trim()) return;", // 跳过空行
        "  const msg = JSON.parse(line);", // 解析消息
        "  if (msg.method === 'initialize') {", // 返回握手
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
        "  } else if (msg.method === 'tools/list') {", // 返回对应工具注解清单
        "    const tools = mode === 'readonly'",
        "      ? [{ name: 'stdio_read_ticket', annotations: { readOnlyHint: true, destructiveHint: false } }]",
        "      : [{ name: 'stdio_read_ticket', annotations: { readOnlyHint: true } }, { name: 'stdio_write_ticket', annotations: { readOnlyHint: false } }];",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');",
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    ); // 结束 Stdio MCP 脚本写出

    try { // 在 finally 中确保关闭回环 HTTP 服务器
      // 直接验证真实 Stdio 探针（纯只读通过，混合失败）
      const stdioRo = await probeMcpServerReadonlyCapability("stdio-ro", { type: "stdio", command: process.execPath, args: [stdioScriptPath, "readonly"] }); // 探针纯只读 Stdio
      assert.equal(stdioRo.verifiedReadonly, true, "真实纯只读 Stdio MCP 应核验通过");
      assert.equal(stdioRo.toolCount, 1); // 核验到 1 个只读工具
      const stdioMixed = await probeMcpServerReadonlyCapability("stdio-mixed", { type: "stdio", command: process.execPath, args: [stdioScriptPath, "mixed"] }); // 探针混合 Stdio
      assert.equal(stdioMixed.verifiedReadonly, false, "真实混合 Stdio MCP 必须 Fail-Closed 拒绝");

      // 通过 createCachedMcpReadonlyVerifier + createAgentOpenBeforeHandler 端到端验证生产 plan 模式三对照与缓存命中
      let probeCalls = 0; // 统计实际探针次数验证配置指纹缓存
      const cachedVerifier = createCachedMcpReadonlyVerifier({
        probeFn: async (name, cfg) => { // 包装真实探针以计数
          probeCalls += 1; // 累加探针次数
          return probeMcpServerReadonlyCapability(name, cfg); // 转发真实 HTTP/Stdio 探针
        },
      });
      const prodPlanHook = createAgentOpenBeforeHandler(defaultIndexForPlannerTest(meta), undefined, {
        getAiSettings: () => ({
          cloneBaseDir: "~/paseo-repos",
          localScanDirs: [],
          plannerProfileId: null,
          leadProfileId: null,
          readonlyMcpServers: ["http-ro", "stdio-ro", "http-mixed"], // 白名单含 2 台纯只读 + 1 台混合，排除 unlisted-ro
          serviceCatalog: [],
          plannerInstructions: "",
        }),
        verifyMcpServerReadonly: cachedVerifier, // 接入服务端实例级正向核验源（metadata 不再传 multiRepoVerifiedReadonlyMcpServers）
      });

      const realMcpMatrix = {
        "http-ro": { type: "http" as const, url: `${baseUrl}/readonly` }, // 白名单纯只读 HTTP（分页 2 工具）
        "stdio-ro": { type: "stdio" as const, command: process.execPath, args: [stdioScriptPath, "readonly"] }, // 白名单纯只读 Stdio
        "http-mixed": { type: "http" as const, url: `${baseUrl}/mixed` }, // 白名单混合 HTTP（须剥离）
        "unlisted-ro": { type: "http" as const, url: `${baseUrl}/unlisted` }, // 非白名单纯只读 HTTP（须直接剥离且不浪费探针）
      };

      const planReq = makeBaseOpenRequest({
        agentId: "agent-planner-p107-1",
        provider: "antigravity",
        workspaceId: null,
        cwd: "/tmp/empty-planner",
        background: true,
        mcpServers: realMcpMatrix,
        metadata: {
          multiRepoRole: "ai-planner", // 规划器角色
          multiRepoReadonlyMcpServers: ["http-ro", "stdio-ro", "http-mixed"], // 白名单
          multiRepoEnforcedPermissionGate: false, // plan 模式无强制权限门控
        }, // 注意：不传 multiRepoVerifiedReadonlyMcpServers，全靠服务端实时探针正向来源
      });

      const res1 = await prodPlanHook(planReq, mockPaseo); // 第 1 次 Planner 会话触发真实探针
      assert.ok(res1); // 断言已加固
      assert.deepEqual(Object.keys(res1.mcpServers).sort(), ["http-ro", "stdio-ro"], "生产 plan 模式应保留已实时探针通过的纯只读白名单 MCP，并剥离混合与非白名单 MCP");
      assert.equal(probeCalls, 3, "仅对白名单内 3 台候选 MCP 执行实时探针（非白名单直接剥离）");

      // 反例 1：服务端在相同 URL 原址换版新增写工具 -> 新建第二个 Planner 会话必须新鲜探测并立即 Fail-Closed 剥离（CR-P1-07）
      readonlyUpgradedToWrite = true; // 模拟 http-ro 原址换版新增 delete_issue 写工具
      const res2 = await prodPlanHook({ ...planReq, agentId: "agent-planner-p107-2" }, mockPaseo); // 新会话绝不复用跨会话正结果缓存
      assert.ok(res2); // 断言已加固
      assert.deepEqual(Object.keys(res2.mcpServers).sort(), ["stdio-ro"], "原址换版新增写工具后，新 Planner 会话必须立即 Fail-Closed 剥离 http-ro");
      assert.equal(probeCalls, 6, "新 Planner 会话必须重新实时探测白名单实例，禁止跨会话复用正结果");

      // 反例 2：非法类型 nextCursor（显式 null / 数字 123 / 对象 {}）与 HTTP JSON-RPC 响应 id 不匹配均必须 Fail-Closed 拒绝并剥离整台 Server（CR-P1-07）
      const badCursorNull = await probeMcpServerReadonlyCapability("bad-cursor-null", { type: "http", url: `${baseUrl}/bad-cursor-null` }); // 显式 null nextCursor
      assert.equal(badCursorNull.verifiedReadonly, false, "显式 nextCursor: null 必须判为协议异常并 Fail-Closed 拒绝（绝不当末页放行）");
      const nullCursorPlanHook = createAgentOpenBeforeHandler(defaultIndexForPlannerTest(meta), undefined, { // 端到端构造包含显式 null 游标白名单 Server 的过滤钩子
        getAiSettings: () => ({
          cloneBaseDir: "~/paseo-repos",
          localScanDirs: [],
          plannerProfileId: null,
          leadProfileId: null,
          readonlyMcpServers: ["bad-cursor-null", "stdio-ro"], // 白名单显式包含返回 nextCursor: null 的 HTTP Server 与正常 Stdio 只读 Server
          serviceCatalog: [],
          plannerInstructions: "",
        }),
        verifyMcpServerReadonly: createCachedMcpReadonlyVerifier({ probeFn: (name, cfg) => probeMcpServerReadonlyCapability(name, cfg) }), // 使用真实服务端探针核验（不透传第三参 context）
      }); // 结束钩子构造
      const nullCursorHookRes = await nullCursorPlanHook( // 端到端断言整台返回 nextCursor: null 的 Server 被剥离
        makeBaseOpenRequest({
          agentId: "agent-planner-p107-null-cursor",
          provider: "antigravity",
          workspaceId: null,
          cwd: "/tmp/empty-planner",
          background: true,
          mcpServers: {
            "bad-cursor-null": { type: "http", url: `${baseUrl}/bad-cursor-null` }, // 显式 nextCursor: null 异常 Server
            "stdio-ro": { type: "stdio", command: process.execPath, args: [stdioScriptPath, "readonly"] }, // 正常纯只读对照 Server
          },
          metadata: {
            multiRepoRole: "ai-planner",
            multiRepoReadonlyMcpServers: ["bad-cursor-null", "stdio-ro"],
            multiRepoEnforcedPermissionGate: false,
          },
        }),
        mockPaseo,
      ); // 结束端到端过滤调用
      assert.ok(nullCursorHookRes); // 断言已触发加固
      assert.deepEqual(Object.keys(nullCursorHookRes.mcpServers).sort(), ["stdio-ro"], "MCP tools/list 返回 nextCursor: null 时必须将整台 bad-cursor-null Server 剥离");
      const badCursorNum = await probeMcpServerReadonlyCapability("bad-cursor-num", { type: "http", url: `${baseUrl}/bad-cursor-num` }); // 数字 nextCursor
      assert.equal(badCursorNum.verifiedReadonly, false, "数字类型 nextCursor 必须判为协议异常并 Fail-Closed 剥离");
      const badCursorObj = await probeMcpServerReadonlyCapability("bad-cursor-obj", { type: "http", url: `${baseUrl}/bad-cursor-obj` }); // 对象 nextCursor
      assert.equal(badCursorObj.verifiedReadonly, false, "对象类型 nextCursor 必须判为协议异常并 Fail-Closed 剥离");
      const badListId = await probeMcpServerReadonlyCapability("bad-id", { type: "http", url: `${baseUrl}/bad-id` }); // tools/list id 错配
      assert.equal(badListId.verifiedReadonly, false, "tools/list 响应 id 不匹配必须 Fail-Closed 剥离");
      assert.equal(badListId.reason, "http_mcp_tools_list_id_mismatch", "必须记录精确的 id 不匹配失败码");
      const badInitId = await probeMcpServerReadonlyCapability("bad-init-id", { type: "http", url: `${baseUrl}/bad-init-id` }); // initialize id 错配
      assert.equal(badInitId.verifiedReadonly, false, "initialize 响应 id 不匹配必须 Fail-Closed 剥离");
      assert.equal(badInitId.reason, "http_mcp_initialize_id_mismatch", "必须记录精确的 initialize id 不匹配失败码");
    } finally { // 释放回环端口
      await new Promise<void>((resolve) => httpServer.close(() => resolve())); // 关闭 HTTP 测试服务
    } // 结束 finally
  });
});

function defaultIndexForPlannerTest(meta: MultiRepoMeta): MultiRepoIndex { // 改动原因：构造供 ai-planner 单测复用的轻量 MultiRepoIndex 实例；业务背景：验证多仓工作区上下文中 ai-planner 优先级高于 Lead 判别；影响范围：tests/agent-bridge.test.ts
  const idx = new MultiRepoIndex(); // 创建独立索引避免污染全局默认索引
  idx.set("ws-multi-1", meta); // 写入多仓工作区元数据
  return idx; // 返回测试索引
} // 结束 defaultIndexForPlannerTest
