import assert from "node:assert/strict";
import { spawn } from "node:child_process"; // 改动原因：引入原生 spawn 用于包装测试并发观测钩子；业务背景：TC-MRS001-10 实测 T1 项目探测并发峰值 <= 4；影响范围：tests/agent-bridge.test.ts
import fs from "node:fs/promises";
import http from "node:http"; // 改动原因：引入原生 HTTP 模块启动本地回环 MCP 测试桩（CR-P1-07）；业务背景：端到端验证真实 HTTP Streamable MCP 只读探针与分页工具注解校验；影响范围：tests/agent-bridge.test.ts
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PaseoApi, PaseoProjectListResult } from "@getpaseo/client"; // 校验 MRS 生命周期夹具返回真实项目列表
import type { // 改动原因：双向合并 MRA-001 与 MRS-001 插件服务端类型导入；业务背景：兼容只读核验与 T2 工具分发单测；影响范围：tests/agent-bridge.test.ts
  AgentToolDefinition, // 引入工具定义类型用于 T2 真实分发校验
  PluginHookAgent,
  PluginNotifications, // 引入通知接口类型供模拟桌面通知与去重/容错测试
  PluginServerContext, // 引入服务端插件上下文类型用于测试 index.server.ts 注册 watchTopologySubscription
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import contribute from "../index.server"; // 导入服务端插件入口以真实测试 watchTopologySubscription 注册与退订
import {
  createAgentOpenBeforeHandler,
  createCachedMcpReadonlyVerifier, // 改动原因：保留带配置指纹缓存的 MCP 只读核验器（CR-P1-07）；业务背景：验证生产正向来源在 plan 模式下保留纯只读、剥离混合与白名单外 MCP；影响范围：tests/agent-bridge.test.ts
  evaluateMcpToolsReadonly, // 改动原因：保留 MCP 工具注解纯只读判定函数（CR-P1-07）；业务背景：覆盖无注解/破坏性标记 Fail-Closed 边界；影响范围：tests/agent-bridge.test.ts
  probeMcpServerReadonlyCapability, // 改动原因：保留真实 HTTP/Stdio MCP 探针函数（CR-P1-07）；业务背景：测试真实进程与 HTTP 探针三对照；影响范围：tests/agent-bridge.test.ts
  registerAgentBridge, // 改动原因：保留 registerAgentBridge 一并覆盖完整接线单测；业务背景：TC-MRS001-09/13；影响范围：tests/agent-bridge.test.ts
} from "../server/agent-bridge";
import { configureGitExecForTest, runGit } from "../server/git-exec"; // 改动原因：保留 Git 执行测试钩子以精确观测 T1 并发上限 <=4；业务背景：TC-MRS001-10；影响范围：tests/agent-bridge.test.ts
import { MultiRepoIndex, emitWorkspaceTopologyChanged } from "../server/multi-repo-index"; // 改动原因：保留拓扑事件发射器以验证 watch_topology 订阅与退订清理；业务背景：TC-MRS001-13；影响范围：tests/agent-bridge.test.ts
import { writeMetaMirrorFile } from "../server/provisioner"; // 改动原因：保留镜像写入工具构造真实可提交/可卸载多仓工作区夹具；业务背景：TC-MRS001-01/04..07/11/12/24；影响范围：tests/agent-bridge.test.ts
import { retryUpgradeHandoffRpc, upgradeToMultiRepoRpc, watchTopologySubscription } from "../shared/rpc"; // 通过真实 RPC Schema 验证升级源和重试目标的错误出口
import {
  DEFAULT_MULTI_REPO_SETTINGS, // 改动原因：保留默认设置与拓扑事件类型供 T2 完整单测使用；业务背景：CONTRACT-MRS001-06/T1..T3；影响范围：tests/agent-bridge.test.ts
  MultiRepoMetaSchema,
  type MultiRepoMeta,
  type TopologyChangedEvent,
} from "../shared/schema";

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
    assert.deepEqual(toolNames, [ // 改动原因：T2 对全部容器 Lead 统一注入 3 个服务生命周期工具（DEC-MRS001-02）；业务背景：Lead 工具总数由 4 扩展为 7；影响范围：tests/agent-bridge.test.ts 既有 Lead 断言
      "multi_repo_list",
      "multi_repo_git_status",
      "multi_repo_spawn_service_agent",
      "multi_repo_open_terminal",
      "multi_repo_list_projects", // 改动原因：新增 T1 项目发现工具；业务背景：CONTRACT-MRS001-T1；影响范围：Lead 工具断言
      "multi_repo_attach_service", // 改动原因：新增 T2 动态挂载服务工具；业务背景：CONTRACT-MRS001-T2；影响范围：Lead 工具断言
      "multi_repo_detach_service", // 改动原因：新增 T3 安全移除服务工具；业务背景：CONTRACT-MRS001-T3；影响范围：Lead 工具断言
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
      assert.deepEqual(leadRes.tools.map((tool) => tool.name), [ // 改动原因：对齐 T2 全部容器 Lead 7 工具清单（DEC-MRS001-02）；业务背景：显式 Lead 同样具备服务生命周期 3 工具；影响范围：TC-MSG001-08 回归用例
        "multi_repo_list",
        "multi_repo_git_status",
        "multi_repo_spawn_service_agent",
        "multi_repo_open_terminal",
        "multi_repo_list_projects", // 改动原因：校验 T1 工具注入；业务背景：CONTRACT-MRS001-T1；影响范围：显式 Lead 断言
        "multi_repo_attach_service", // 改动原因：校验 T2 工具注入；业务背景：CONTRACT-MRS001-T2；影响范围：显式 Lead 断言
        "multi_repo_detach_service", // 改动原因：校验 T3 工具注入；业务背景：CONTRACT-MRS001-T3；影响范围：显式 Lead 断言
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
        requireServiceMapSource: false,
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
        requireServiceMapSource: false,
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
          requireServiceMapSource: false,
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
          requireServiceMapSource: false,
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
// 改动原因：双向合并保留 defaultIndexForPlannerTest 与 MRS-001 T2 完整测试套件；业务背景：确保 MRA-001 planner 单测与 MRS-001 工具单测共存；影响范围：tests/agent-bridge.test.ts
// 改动原因：构造真实带 bare origin 的 Git 仓库初始化辅助函数；业务背景：支撑 T2（TC-MRS001-01/04..07/09..13/24）真实 Git worktree 与远端分支测试；影响范围：tests/agent-bridge.test.ts
async function initGitRepoWithOrigin( // 初始化本地 Git 仓并绑定 bare origin
  baseDir: string, // 测试临时沙箱目录
  name: string, // 仓库目录名
  defaultBranch = "main", // 默认主干分支名
): Promise<{ repoRoot: string; bareOrigin: string }> { // 返回真实解析后的主仓路径与裸远端路径
  const bareOrigin = path.join(baseDir, "origins", `${name}.git`); // 裸远端仓库路径
  const repoRoot = path.join(baseDir, "repos", name); // 本地主仓路径
  await fs.mkdir(bareOrigin, { recursive: true }); // 创建裸远端目录
  await fs.mkdir(repoRoot, { recursive: true }); // 创建本地主仓目录
  await runGit(bareOrigin, ["init", "--bare", "-b", defaultBranch]); // 初始化 bare 仓库
  await runGit(repoRoot, ["init", "-b", defaultBranch]); // 初始化本地工作仓
  await runGit(repoRoot, ["config", "user.name", "MRS001 Tester"]); // 设置测试提交用户名
  await runGit(repoRoot, ["config", "user.email", "mrs001@example.com"]); // 设置测试提交邮箱
  await fs.writeFile(path.join(repoRoot, "README.md"), `# ${name}\n`, "utf8"); // 写入初始 README 文件
  await runGit(repoRoot, ["add", "README.md"]); // 暂存初始文件
  await runGit(repoRoot, ["commit", "-m", `init ${name}`]); // 创建首个提交
  await runGit(repoRoot, ["remote", "add", "origin", bareOrigin]); // 关联本地 bare 远端
  await runGit(repoRoot, ["push", "-u", "origin", defaultBranch]); // 推送默认分支并设置跟踪
  await runGit(repoRoot, ["remote", "set-head", "origin", defaultBranch]); // 设置 origin/HEAD 供默认分支探测
  return { // 返回规范化实路径避免 macOS /var 与 /private/var 偏差
    repoRoot: await fs.realpath(repoRoot), // 主仓规范实路径
    bareOrigin: await fs.realpath(bareOrigin), // 裸远端规范实路径
  }; // 结束返回
} // 结束 initGitRepoWithOrigin

// 改动原因：构造贴近真实宿主 Tool 分发器的测试辅助函数（先经 Zod Schema 校验再调 execute）；业务背景：TC-MRS001-12 要求在真实 Tool 入口验证 .strict() 拒收多余字段且 handler 调用为 0；影响范围：tests/agent-bridge.test.ts
async function dispatchAgentTool( // 模拟 Paseo 宿主 Tool 分发链路
  tool: AgentToolDefinition, // 待调用的工具定义
  rawInput: unknown, // 原始未解析输入对象
  ctx: { agent: PluginHookAgent; paseo: PaseoApi; signal: AbortSignal }, // 工具执行上下文
): Promise<{ schemaRejected: true; error: string } | { schemaRejected: false; result: Awaited<ReturnType<AgentToolDefinition["execute"]>> }> { // 返回是否被 Schema 拦截或执行结果
  const parsed = tool.input.safeParse(rawInput); // 先按工具声明的 Zod Schema 严格校验
  if (!parsed.success) { // Schema 校验失败时直接拒收，不进入 execute handler
    return { schemaRejected: true, error: parsed.error.message }; // 返回拦截详情
  } // 结束 Schema 校验判断
  const result = await tool.execute(parsed.data, ctx); // 校验通过后执行真实 handler
  return { schemaRejected: false, result }; // 返回执行结果
} // 结束 dispatchAgentTool

// 改动原因：构造完整可读写多仓测试夹具（含可追踪 reload/agents/terminals/projects/notifications 的受控 Paseo Mock）；业务背景：复用于 TC-MRS001-01/04..07/09..12/24；影响范围：tests/agent-bridge.test.ts
async function createLifecycleHarness( // 创建 MRS-001 T2 生命周期测试上下文
  sandbox: string, // 临时沙箱物理路径
  initialRepos: Array<{ id: string; projectId: string; alias: string; repoRoot: string; baseBranch: string; branch: string }>, // 初始挂载子仓配置
  registeredProjects: Array<{ id: string; projectKind: PaseoProjectListResult["projects"][number]["projectKind"]; displayName: string; projectRootPath: string }>, // 从真实项目协议限制类型
) { // 返回夹具与可控状态对象
  const baseDir = path.join(sandbox, "multi-workspaces"); // 受管多仓根目录
  const slug = "mrs001-ws"; // 测试工作区 slug
  const rootDir = path.join(baseDir, slug); // 聚合工作区物理目录
  await fs.mkdir(rootDir, { recursive: true }); // 创建聚合根目录
  const realBaseDir = await fs.realpath(baseDir); // 规范化受管根目录
  const realRootDir = await fs.realpath(rootDir); // 规范化聚合工作区目录

  const repos = []; // 收集真实创建后的 RepoBinding
  for (const item of initialRepos) { // 逐仓创建真实 Git worktree
    const wtPath = path.join(realRootDir, item.alias); // 子仓 worktree 路径
    await runGit(item.repoRoot, ["worktree", "add", "-b", item.branch, wtPath, item.baseBranch]); // 创建真实特性分支 worktree
    repos.push({ // 组装标准 RepoBinding
      id: item.id, // 子仓 ID
      projectId: item.projectId, // 项目 ID
      alias: item.alias, // 子仓别名
      repoRoot: item.repoRoot, // 主仓实路径
      worktreePath: await fs.realpath(wtPath), // 子仓 worktree 实路径
      baseBranch: item.baseBranch, // 基准分支
      branch: item.branch, // 当前特性分支
    }); // 结束绑定追加
  } // 结束初始 worktree 构建

  const workspaceId = "ws-mrs001-1"; // 测试多仓工作区 ID
  let currentMeta: MultiRepoMeta = MultiRepoMetaSchema.parse({ // 构造权威初始 MultiRepoMeta
    version: 1, // Schema 版本
    kind: "multi-repo", // 多仓标识
    slug, // 工作区 slug
    rootDir: realRootDir, // 聚合根实路径
    repos, // 初始子仓数组
  }); // 结束初始 Meta 解析
  await writeMetaMirrorFile(realRootDir, currentMeta); // 落盘磁盘镜像 .multi-repo.json

  const index = new MultiRepoIndex(); // 隔离测试用进程内多仓索引
  index.set(workspaceId, currentMeta); // 写入初始索引缓存

  let reloadCount = 0; // 记录任何非法 reload() 调用次数（必须恒为 0）
  let agentsPages: Array<{ entries: Array<Record<string, unknown>>; nextCursor?: string | null; fail?: Error }> = [ // 默认空活跃会话列表
    { entries: [], nextCursor: null }, // 单页空结果
  ]; // 结束默认会话页配置
  let terminalsMode: "ok" | "unsupported" | "error" = "ok"; // 控制 terminals.list 模拟行为
  let terminalsEntries: Array<{ id: string; name?: string; cwd?: string }> = []; // 模拟活跃终端列表
  const notificationsSent: Array<Record<string, unknown>> = []; // 记录全部发送通知载荷
  const seenNotificationKeys = new Set<string>(); // 模拟 60s 窗口内按 key 去重集合
  let failNotificationError: Error | null = null; // 注入通知发送失败错误

  const notifications: PluginNotifications = { // 模拟 server.notifications
    async send(input) { // 捕获并校验每次通知发送
      if (failNotificationError) { // 若注入失败错误则抛错验证非致命容错
        throw failNotificationError; // 抛出模拟发送异常
      } // 结束故障注入分支
      notificationsSent.push(input as unknown as Record<string, unknown>); // 记录发送载荷
      if (input.key && seenNotificationKeys.has(input.key)) { // 模拟 60s 同 key 去重
        return { status: "deduplicated" as const }; // 返回去重结果
      } // 结束去重检查
      if (input.key) { // 记录已发送 key
        seenNotificationKeys.add(input.key); // 写入去重集合
      } // 结束 key 登记
      return { status: "sent" as const, notificationId: `ntf-${notificationsSent.length}` }; // 返回发送成功结果
    }, // 结束 send 实现
  }; // 结束 notifications Mock

  const mockPaseo = { // 组装满足 ProvisionerPaseoApi 与 PaseoApi 的测试 Mock
    workspaces: { // 工作区句柄子接口
      ref(id: string) { // 按 ID 返回工作区句柄
        if (id === workspaceId) { // 命中测试多仓工作区
          return { // 返回可变权威元数据句柄
            id, // 工作区 ID
            directory: realRootDir, // 宿主目录指向聚合根
            get metadata() { // 动态读取最新 metadata
              return { multiRepo: currentMeta }; // 返回当前权威 Meta
            }, // 结束 getter
            async refresh() { // 模拟宿主 refresh
              return { id, directory: realRootDir, metadata: { multiRepo: currentMeta } }; // 返回最新快照
            }, // 结束 refresh
            async setMetadata(next: Record<string, unknown>) { // 模拟宿主 setMetadata 持久化
              currentMeta = MultiRepoMetaSchema.parse(next.multiRepo); // 校验并更新权威 Meta
            }, // 结束 setMetadata
          }; // 结束句柄对象
        } // 结束多仓分支
        return { // 其他工作区（如原生单仓）返回空多仓元数据
          id, // 工作区 ID
          directory: registeredProjects[0]?.projectRootPath ?? sandbox, // 原生目录
          metadata: {}, // 无 multiRepo 元数据
          async refresh() { // 模拟原生工作区刷新
            return { id, directory: registeredProjects[0]?.projectRootPath ?? sandbox, metadata: {} }; // 返回原生快照
          }, // 结束 refresh
        }; // 结束原生句柄
      }, // 结束 ref
    }, // 结束 workspaces
    projects: { // 项目列表子接口
      async list() { // 返回当前 Host 已注册项目清单
        return { // 使用真实项目列表外壳而非旧 entries 路径
          requestId: "projects-lifecycle-test", // 绑定本次列表请求
          projects: registeredProjects.map(({ id, displayName, ...project }) => ({ ...project, projectId: id, projectDisplayName: displayName })), // 映射夹具输入到真实项目字段
        } satisfies PaseoProjectListResult; // SDK 改字段时让编译门禁失败
      }, // 结束 list
    }, // 结束 projects
    agents: { // 会话查询与引用子接口
      async list(opts?: { page?: { cursor?: string } }) { // 支持分页与故障注入的 agents.list
        const pageIndex = opts?.page?.cursor ? Number(opts.page.cursor.replace("p", "")) - 1 : 0; // 解析页码游标
        const page = agentsPages[pageIndex] ?? { entries: [], nextCursor: null }; // 取目标页数据
        if (page.fail) { // 模拟翻页异常
          throw page.fail; // 抛出异常验证 fail-closed
        } // 结束异常注入
        return { // 返回标准分页结构
          entries: page.entries, // 本页会话列表
          pageInfo: { // 分页元数据
            hasMore: Boolean(page.nextCursor), // 是否有下一页
            nextCursor: page.nextCursor ?? null, // 下一页游标
          }, // 结束 pageInfo
        }; // 结束返回
      }, // 结束 list
      ref(agentId: string) { // 会话句柄引用（附带 reload 哨兵）
        return { // 返回受控句柄
          id: agentId, // 会话 ID
          async reload() { // 严禁调用的 reload 哨兵方法
            reloadCount += 1; // 递增非法调用计数
            throw new Error("严禁在服务增删链路调用 reload()"); // 主动暴露违规
          }, // 结束 reload 哨兵
          async refresh() { // 常规只读刷新
            return { agent: { id: agentId, provider: "agy", model: "gemini-4-neon" } }; // 返回模型快照
          }, // 结束 refresh
        }; // 结束句柄
      }, // 结束 ref
    }, // 结束 agents
    terminals: { // 终端列表子接口
      async list(_opts: { workspaceId: string }) { // 按模式返回活跃终端或异常
        if (terminalsMode === "unsupported") { // 模拟低版本宿主缺失 workspaceTerminals 能力
          throw new Error("Host feature workspaceTerminals is not supported"); // 抛出能力不支持异常
        } // 结束 unsupported 分支
        if (terminalsMode === "error") { // 模拟终端查询一般异常
          throw new Error("terminal rpc timeout"); // 抛出一般异常
        } // 结束 error 分支
        return terminalsEntries; // 正常返回当前终端列表
      }, // 结束 list
    }, // 结束 terminals
  } as unknown as PaseoApi; // 转换为 PaseoApi 类型

  const readLatestSettings = async () => ({ // 提供最新工作区根目录设置读取器
    ...DEFAULT_MULTI_REPO_SETTINGS, // 继承默认配置
    workspaceBaseDir: realBaseDir, // 指向测试沙箱受管根目录
  }); // 结束 readLatestSettings

  const hookHandler = createAgentOpenBeforeHandler(index, undefined, { // 构造注入通知与设置的 agent.open.before 处理器
    notifications, // 注入模拟通知通道
    readLatestSettings, // 注入受管根目录读取器
  }); // 结束 handler 创建

  const leadAgent: PluginHookAgent = { // 构造位于聚合根的 Lead 会话上下文
    id: "agent-lead-1", // Lead ID
    workspaceId, // 绑定当前多仓工作区
    parentAgentId: null, // 无父会话
    provider: "agy", // 模型提供方
    cwd: realRootDir, // 进程位于聚合根目录
    title: "Lead", // 标题
    background: false, // 前台交互会话
    metadata: {}, // 默认无 worker 标记
  }; // 结束 leadAgent 定义

  return { // 返回完整测试夹具操作句柄
    workspaceId, // 工作区 ID
    baseDir: realBaseDir, // 受管多仓根目录
    rootDir: realRootDir, // 聚合工作区目录
    index, // 内存索引实例
    mockPaseo, // 受控 Paseo API
    hookHandler, // agent.open.before 处理器
    leadAgent, // Lead 上下文
    notifications, // 通知通道对象
    notificationsSent, // 已发送通知记录
    getMeta: () => currentMeta, // 读取最新权威 Meta
    getReloadCount: () => reloadCount, // 读取 reload 调用计数
    setAgentsPages: (pages: typeof agentsPages) => { // 注入活跃会话分页响应
      agentsPages = pages; // 更新会话页
    }, // 结束 setter
    setTerminalsState: (mode: typeof terminalsMode, entries: typeof terminalsEntries = []) => { // 注入终端检查状态与列表
      terminalsMode = mode; // 更新终端检查模式
      terminalsEntries = entries; // 更新终端列表
    }, // 结束 setter
    setFailNotification: (err: Error | null) => { // 注入或清除通知发送异常
      failNotificationError = err; // 更新异常对象
    }, // 结束 setter
  }; // 结束返回
} // 结束 createLifecycleHarness

// 改动原因：新增 MRS-001 T2 权限边界单测（TC-MRS001-09）；业务背景：验证 1-repo/多仓 Lead 统一注入 3 工具、Worker 剥离历史配置工具+dispatch 兜底拒绝、原生单仓零注入；影响范围：server/agent-bridge.ts
test("TC-MRS001-09: 1-repo/多仓 Lead 统一注入 3 工具，Worker 剥离历史配置与 dispatch 拒绝，原生单仓零注入", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mrs001-t09-")); // 创建隔离临时目录
  const realSandbox = await fs.realpath(sandbox); // 解析真实路径
  t.after(async () => { // 用例结束自动清理临时沙箱
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 递归删除临时目录
  }); // 结束清理钩子

  const apiRepo = await initGitRepoWithOrigin(realSandbox, "api"); // 初始化真实 api 仓
  const harness = await createLifecycleHarness( // 构造 1-repo 容器工作区夹具
    realSandbox, // 沙箱目录
    [{ id: "repo-api", projectId: "p-api", alias: "api", repoRoot: apiRepo.repoRoot, baseBranch: "main", branch: "feat/pay" }], // 仅含 1 个成员仓
    [{ id: "p-api", projectKind: "git", displayName: "api", projectRootPath: apiRepo.repoRoot }], // 注册 api 项目
  ); // 结束夹具创建

  // 1. 验证 1-repo 容器 Lead 同样统一注入全部 7 工具（含 T1–T3），且提示词声明以实时 multi_repo_list 为准
  const lead1RepoRes = await harness.hookHandler( // 触发 1-repo Lead 打开钩子
    makeBaseOpenRequest({ workspaceId: harness.workspaceId, cwd: harness.rootDir }), // 聚合根 Lead 请求
    harness.mockPaseo, // 注入受控 Paseo API
  ); // 结束钩子调用
  assert.ok(lead1RepoRes); // 断言 1-repo Lead 命中注入
  assert.deepEqual(lead1RepoRes.tools.map((item) => item.name), [ // 断言 1-repo Lead 获得完整 7 工具
    "multi_repo_list",
    "multi_repo_git_status",
    "multi_repo_spawn_service_agent",
    "multi_repo_open_terminal",
    "multi_repo_list_projects",
    "multi_repo_attach_service",
    "multi_repo_detach_service",
  ]); // 结束工具列表断言
  const leadPrompt = (lead1RepoRes.appendSystemPrompt ?? []).join("\n"); // 拼接 Lead 提示词
  assert.match(leadPrompt, /multi_repo_list/); // 断言提示词指引以实时 multi_repo_list 为准
  assert.match(leadPrompt, /multi_repo_attach_service/); // 断言提示词涵盖动态新增服务工具
  assert.match(leadPrompt, /multi_repo_detach_service/); // 断言提示词涵盖安全移除服务工具

  // 2. 验证历史配置预载了 3 个新工具的 Worker 打开时被彻底剥离，仅保留只读 multi_repo_list
  const preloadedTools = lead1RepoRes.tools.filter((item) => // 从 Lead 工具中取出 3 个新工具模拟历史配置预载
    ["multi_repo_list_projects", "multi_repo_attach_service", "multi_repo_detach_service"].includes(item.name), // 仅选 3 新工具
  ); // 结束预载工具筛选
  const workerRes = await harness.hookHandler( // 触发 Worker 打开钩子
    makeBaseOpenRequest({ // 构造携带历史预载工具的 Worker 请求
      agentId: "agent-worker-1", // Worker ID
      workspaceId: harness.workspaceId, // 当前工作区 ID
      cwd: harness.rootDir, // 模拟宿主 cwd 覆写回聚合根
      metadata: { multiRepoRole: "service-worker", multiRepoRepoAlias: "api" }, // 显式 Worker 标记
      tools: preloadedTools, // 预载 3 个新工具模拟历史残留配置
    }), // 结束请求构造
    harness.mockPaseo, // 注入受控 Paseo API
  ); // 结束钩子调用
  assert.ok(workerRes); // 断言 Worker 命中剥离重写
  assert.deepEqual(workerRes.tools.map((item) => item.name), ["multi_repo_list"]); // 断言 3 个新工具被彻底剥离仅剩 multi_repo_list

  // 3. 验证 Worker 绕过剥离直接走 Tool dispatch 调用 3 新工具一律拒绝且零副作用
  const workerAgent: PluginHookAgent = { // 构造 Worker 运行时上下文
    id: "agent-worker-1", // Worker ID
    workspaceId: harness.workspaceId, // 工作区 ID
    parentAgentId: harness.leadAgent.id, // 父会话为 Lead
    provider: "agy", // 模型提供方
    cwd: harness.getMeta().repos[0]!.worktreePath, // 位于子仓工作树目录
    title: "[api] Worker", // 标题
    background: false, // 前台会话
    metadata: { multiRepoRole: "service-worker", multiRepoRepoAlias: "api" }, // 显式 Worker 元数据
  }; // 结束 Worker 上下文
  const workerToolCtx = { agent: workerAgent, paseo: harness.mockPaseo, signal: new AbortController().signal }; // 组装 Worker 工具调用上下文
  const listProjTool = lead1RepoRes.tools.find((item) => item.name === "multi_repo_list_projects")!; // 获取 T1 工具
  const attachTool = lead1RepoRes.tools.find((item) => item.name === "multi_repo_attach_service")!; // 获取 T2 工具
  const detachTool = lead1RepoRes.tools.find((item) => item.name === "multi_repo_detach_service")!; // 获取 T3 工具

  const d1 = await dispatchAgentTool(listProjTool, {}, workerToolCtx); // Worker 直调 T1
  assert.equal(d1.schemaRejected, false); // Schema 通过后由角色门禁拒绝
  assert.equal(d1.result.isError, true); // 断言拒绝
  const d2 = await dispatchAgentTool(attachTool, { projectId: "p-api", reason: "worker try" }, workerToolCtx); // Worker 直调 T2
  assert.equal(d2.schemaRejected, false); // Schema 通过后由角色门禁拒绝
  assert.equal(d2.result.isError, true); // 断言拒绝
  const d3 = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: "worker try" }, workerToolCtx); // Worker 直调 T3
  assert.equal(d3.schemaRejected, false); // Schema 通过后由角色门禁拒绝
  assert.equal(d3.result.isError, true); // 断言拒绝
  assert.equal(harness.getMeta().repos.length, 1); // 断言拓扑零副作用
  assert.equal(harness.notificationsSent.length, 0); // 断言拒绝调用零通知

  // 4. 验证原生单仓工作区零注入（返回 undefined）
  const nativeRes = await harness.hookHandler( // 触发原生单仓请求
    makeBaseOpenRequest({ workspaceId: "ws-native-single", cwd: apiRepo.repoRoot }), // 非多仓工作区
    harness.mockPaseo, // 注入受控 Paseo API
  ); // 结束钩子调用
  assert.equal(nativeRes, undefined); // 断言原生单仓零干扰
}); // 结束 TC-MRS001-09

// 改动原因：新增 MRS-001 T1 项目发现工具单测（TC-MRS001-10）；业务背景：验证仅列 git 项目、并发上限 <=4、主仓/软链/linked worktree 同源 alreadyAttached 与 includeBranches；影响范围：server/agent-bridge.ts
test("TC-MRS001-10: multi_repo_list_projects 仅列 git 项目、并发 <= 4、同源实路径/软链/linked worktree 标注与可选分支", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mrs001-t10-")); // 创建隔离沙箱
  const realSandbox = await fs.realpath(sandbox); // 解析沙箱实路径
  t.after(async () => { // 测试后恢复钩子并清理目录
    configureGitExecForTest(); // 恢复 git-exec 测试钩子至默认实现
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 清理临时目录
  }); // 结束清理钩子

  const apiRepo = await initGitRepoWithOrigin(realSandbox, "api", "main"); // 创建 api 仓（已挂载）
  const billingRepo = await initGitRepoWithOrigin(realSandbox, "billing", "develop"); // 创建 billing 仓（默认分支 develop）
  const extraRepos = await Promise.all( // 创建 4 个额外 git 仓使总数 >= 6 以真实压测并发上限 <= 4
    ["svc-1", "svc-2", "svc-3", "svc-4"].map((name) => initGitRepoWithOrigin(realSandbox, name, "main")), // 初始化 4 个测试仓
  ); // 结束额外仓创建
  const apiSymlink = path.join(realSandbox, "api-link"); // 创建指向 api 的软链路径
  await fs.symlink(apiRepo.repoRoot, apiSymlink); // 建立软链目录
  const apiLinkedWt = path.join(realSandbox, "api-linked"); // 创建 api 的独立 linked worktree
  await runGit(apiRepo.repoRoot, ["worktree", "add", "-b", "feat/linked-probe", apiLinkedWt, "main"]); // 挂载独立 linked worktree
  const nonGitDir = path.join(realSandbox, "plain-dir"); // 创建非 Git 普通目录
  await fs.mkdir(nonGitDir, { recursive: true }); // 创建普通目录

  const harness = await createLifecycleHarness( // 构造含 1 仓 api 与 8 个注册项目的夹具
    realSandbox, // 沙箱目录
    [{ id: "repo-api", projectId: "p-api", alias: "api", repoRoot: apiRepo.repoRoot, baseBranch: "main", branch: "feat/pay" }], // 已挂载 api
    [ // 注册项目包含主仓、软链、linked worktree、billing、4 个额外仓与 1 个非 Git 目录
      { id: "p-api", projectKind: "git", displayName: "api", projectRootPath: apiRepo.repoRoot },
      { id: "p-api-link", projectKind: "git", displayName: "api-link", projectRootPath: apiSymlink },
      { id: "p-api-linked", projectKind: "git", displayName: "api-linked", projectRootPath: await fs.realpath(apiLinkedWt) },
      { id: "p-billing", projectKind: "git", displayName: "billing", projectRootPath: billingRepo.repoRoot },
      { id: "p-dir", projectKind: "directory", displayName: "plain-dir", projectRootPath: nonGitDir },
      ...extraRepos.map((repo, idx) => ({ // 注册 4 个额外仓保证并发探测数量 > 4
        id: `p-extra-${idx + 1}`, // 项目 ID
        projectKind: "git" as const, // 保留注册项目的 SDK 枚举类型
        displayName: `svc-${idx + 1}`, // 展示名
        projectRootPath: repo.repoRoot, // 主仓路径
      })), // 结束额外项目映射
    ], // 结束项目列表
  ); // 结束夹具构造

  const leadRes = await harness.hookHandler(makeBaseOpenRequest({ workspaceId: harness.workspaceId, cwd: harness.rootDir }), harness.mockPaseo); // 获取 Lead 工具集
  assert.ok(leadRes); // 断言注入成功
  const listProjectsTool = leadRes.tools.find((item) => item.name === "multi_repo_list_projects")!; // 取出 T1 工具
  const toolCtx = { agent: harness.leadAgent, paseo: harness.mockPaseo, signal: new AbortController().signal }; // 组装 Lead 上下文

  // 通过 git-exec spawnFn 测试钩子观测默认分支探测时的真实 Git 并发峰值（<= 4）
  let inFlightGit = 0; // 当前在飞 git 子进程计数
  let maxConcurrentGit = 0; // 观测到的最大并发子进程峰值
  configureGitExecForTest({ // 包装原生 spawn 统计真实并发峰值
    spawnFn: ((command: string, args?: readonly string[], options?: Record<string, unknown>) => { // 拦截 git 子进程启动
      inFlightGit += 1; // 递增在飞并发计数
      if (inFlightGit > maxConcurrentGit) { // 更新峰值
        maxConcurrentGit = inFlightGit; // 记录观测峰值
      } // 结束峰值更新
      const child = spawn(command, args ?? [], options as Parameters<typeof spawn>[2]); // 派生真实 git 子进程
      child.once("close", () => { // 子进程关闭时递减计数
        inFlightGit -= 1; // 释放并发槽位
      }); // 结束关闭监听
      return child; // 返回真实子进程句柄
    }) as typeof spawn, // 结束 spawnFn 包装
  }); // 结束测试钩子配置

  const defaultOut = await dispatchAgentTool(listProjectsTool, {}, toolCtx); // 1. 默认 includeBranches=false 调用
  assert.equal(defaultOut.schemaRejected, false); // 断言 Schema 通过
  assert.equal(defaultOut.result.isError, undefined); // 断言成功返回
  assert.ok(maxConcurrentGit >= 1 && maxConcurrentGit <= 4, `T1 探测并发峰值必须 <= 4，实测为 ${maxConcurrentGit}`); // 断言真实并发峰值严格 <= 4

  const defaultProjects = (defaultOut.result.structuredContent as { projects: Array<Record<string, unknown>> }).projects; // 提取结构化项目数组
  assert.equal(defaultProjects.some((p) => p.projectId === "p-dir"), false); // 断言非 Git 项目已过滤
  const byId = new Map(defaultProjects.map((p) => [String(p.projectId), p])); // 建立按 ID 索引映射
  assert.equal(byId.get("p-api")?.alreadyAttached, true); // 断言主仓标记已挂载
  assert.equal(byId.get("p-api")?.attachedAlias, "api"); // 断言主仓返回已挂别名
  assert.equal(byId.get("p-api-link")?.alreadyAttached, true); // 断言软链同源标记已挂载
  assert.equal(byId.get("p-api-link")?.attachedAlias, "api"); // 断言软链返回已挂别名
  assert.equal(byId.get("p-api-linked")?.alreadyAttached, true); // 断言 linked worktree 同源标记已挂载
  assert.equal(byId.get("p-api-linked")?.attachedAlias, "api"); // 断言 linked worktree 返回已挂别名
  assert.equal(byId.get("p-billing")?.alreadyAttached, false); // 断言未挂载 billing 标记 false
  assert.equal(byId.get("p-billing")?.defaultBranch, "develop"); // 断言准确探测 billing 默认分支 develop
  assert.equal("localBranches" in (byId.get("p-billing") ?? {}), false); // 断言默认不包含 localBranches

  configureGitExecForTest(); // 关闭测试钩子恢复原生 spawn
  const withBranchesOut = await dispatchAgentTool(listProjectsTool, { includeBranches: true }, toolCtx); // 2. includeBranches=true 调用
  assert.equal(withBranchesOut.schemaRejected, false); // 断言 Schema 通过
  assert.equal(withBranchesOut.result.isError, undefined); // 断言执行成功
  const branchProjects = (withBranchesOut.result.structuredContent as { projects: Array<Record<string, unknown>> }).projects; // 提取含分支项目列表
  const billingWithBranches = branchProjects.find((p) => p.projectId === "p-billing"); // 查找 billing 项
  assert.ok(Array.isArray(billingWithBranches?.localBranches)); // 断言包含本地分支数组
  assert.ok((billingWithBranches?.localBranches as string[]).includes("develop")); // 断言本地分支含 develop
  assert.ok(Array.isArray(billingWithBranches?.remoteBranches)); // 断言包含远端分支数组
  assert.ok((billingWithBranches?.remoteBranches as string[]).includes("origin/develop")); // 断言远端分支含 origin/develop
}); // 结束 TC-MRS001-10

// 改动原因：新增 MRS-001 T2 Agent 挂载服务单测（TC-MRS001-01/11）；业务背景：验证项目白名单、reason 约束、受保护主干拦截、分支对齐与冲突后缀、同源去重、索引/事件/通知与 reload=0；影响范围：server/agent-bridge.ts
test("TC-MRS001-01/11: multi_repo_attach_service 白名单/主干/同源拦截、分支对齐补后缀、审计通知与 reload=0", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mrs001-t11-")); // 创建隔离沙箱
  const realSandbox = await fs.realpath(sandbox); // 解析真实沙箱路径
  t.after(async () => { // 用例结束自动清理
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 删除临时沙箱
  }); // 结束清理钩子

  const apiRepo = await initGitRepoWithOrigin(realSandbox, "api", "main"); // 初始化 api 仓
  const billingRepo = await initGitRepoWithOrigin(realSandbox, "billing", "develop"); // 初始化 billing 仓（默认分支 develop）
  await runGit(billingRepo.repoRoot, ["branch", "feat/pay"]); // 在 billing 预建与工作区同名的 feat/pay 分支以测试自动补后缀 -2
  const apiSymlink = path.join(realSandbox, "api-link"); // 建立 api 软链
  await fs.symlink(apiRepo.repoRoot, apiSymlink); // 写入软链
  const apiLinkedWt = path.join(realSandbox, "api-linked"); // 建立 api linked worktree
  await runGit(apiRepo.repoRoot, ["worktree", "add", "-b", "feat/linked-a", apiLinkedWt, "main"]); // 创建 linked worktree
  const nonGitDir = path.join(realSandbox, "plain-dir"); // 创建非 Git 目录
  await fs.mkdir(nonGitDir, { recursive: true }); // 创建普通目录

  const harness = await createLifecycleHarness( // 构造初始 1-repo 容器夹具
    realSandbox, // 沙箱路径
    [{ id: "repo-api", projectId: "p-api", alias: "api", repoRoot: apiRepo.repoRoot, baseBranch: "main", branch: "feat/pay" }], // 初始挂载 api（分支 feat/pay）
    [ // 注册当前 Host 项目
      { id: "p-api", projectKind: "git", displayName: "api", projectRootPath: apiRepo.repoRoot },
      { id: "p-api-link", projectKind: "git", displayName: "api-link", projectRootPath: apiSymlink },
      { id: "p-api-linked", projectKind: "git", displayName: "api-linked", projectRootPath: await fs.realpath(apiLinkedWt) },
      { id: "p-billing", projectKind: "git", displayName: "billing", projectRootPath: billingRepo.repoRoot },
      { id: "p-dir", projectKind: "directory", displayName: "plain-dir", projectRootPath: nonGitDir },
    ], // 结束项目列表
  ); // 结束夹具构造

  const leadRes = await harness.hookHandler(makeBaseOpenRequest({ workspaceId: harness.workspaceId, cwd: harness.rootDir }), harness.mockPaseo); // 获取 Lead 工具集
  assert.ok(leadRes); // 断言注入成功
  const attachTool = leadRes.tools.find((item) => item.name === "multi_repo_attach_service")!; // 获取 T2 工具
  const toolCtx = { agent: harness.leadAgent, paseo: harness.mockPaseo, signal: new AbortController().signal }; // 组装 Lead 上下文

  // 1. 拒绝未注册项目 ID、非 Git 项目、裸路径及非法 reason
  for (const badProjectId of ["p-foreign", "p-dir", billingRepo.repoRoot]) { // 逐一校验白名单拦截
    const badRes = await dispatchAgentTool(attachTool, { projectId: badProjectId, reason: "need service" }, toolCtx); // 发起挂载
    assert.equal(badRes.schemaRejected, false); // 由业务逻辑拒绝
    assert.equal(badRes.result.isError, true); // 断言错误
    assert.match(badRes.result.text ?? "", /\[PROJECT_NOT_REGISTERED\]/); // 断言精确错误码
  } // 结束白名单校验
  const emptyReason = await dispatchAgentTool(attachTool, { projectId: "p-billing", reason: "   " }, toolCtx); // 空白 reason
  assert.equal(emptyReason.schemaRejected, true); // 断言 Schema 拦截空白 reason
  const longReason = await dispatchAgentTool(attachTool, { projectId: "p-billing", reason: "a".repeat(501) }, toolCtx); // 超长 reason
  assert.equal(longReason.schemaRejected, true); // 断言 Schema 拦截 501 字 reason

  // 2. 拒绝受保护主干（defaultBranch/main/master/develop/release/*）及显式已存在本地分支
  for (const protectedBranch of ["develop", "main", "master", "release/1.0"]) { // 逐一校验受保护分支
    const protRes = await dispatchAgentTool(attachTool, { projectId: "p-billing", reason: "try main", branch: protectedBranch }, toolCtx); // 尝试挂载主干
    assert.equal(protRes.schemaRejected, false); // 由业务门禁拒绝
    assert.equal(protRes.result.isError, true); // 断言拒绝
    assert.match(protRes.result.text ?? "", /\[PROTECTED_BRANCH_FORBIDDEN\]/); // 断言受保护分支错误码
  } // 结束主干校验
  const existingBranchRes = await dispatchAgentTool(attachTool, { projectId: "p-billing", reason: "dup branch", branch: "feat/pay" }, toolCtx); // 显式传已存在本地分支
  assert.equal(existingBranchRes.schemaRejected, false); // 由业务门禁拒绝
  assert.equal(existingBranchRes.result.isError, true); // 断言拒绝
  assert.match(existingBranchRes.result.text ?? "", /\[BRANCH_ALREADY_EXISTS\]/); // 断言已存在分支错误码

  // 3. TC-MRS001-01：同源主仓、软链、linked worktree 均拒绝 [REPO_ALREADY_ATTACHED] 且零通知
  for (const dupProjectId of ["p-api", "p-api-link", "p-api-linked"]) { // 逐一校验同源重复挂载
    const dupRes = await dispatchAgentTool(attachTool, { projectId: dupProjectId, alias: "api2", reason: "dup test" }, toolCtx); // 尝试别名 api2 挂载
    assert.equal(dupRes.schemaRejected, false); // 由同源校验拒绝
    assert.equal(dupRes.result.isError, true); // 断言拒绝
    assert.match(dupRes.result.text ?? "", /\[REPO_ALREADY_ATTACHED\]/); // 断言同源错误码
    assert.match(dupRes.result.text ?? "", /api/); // 断言指出已有别名 api
  } // 结束同源去重校验
  assert.equal(harness.notificationsSent.length, 0); // 断言全部业务拒绝均零通知

  // 4. 合法挂载 p-billing：自动对齐工作区分支 feat/pay 并因冲突自动补后缀 feat/pay-2，更新索引/审计/通知且 reload=0
  const okRes = await dispatchAgentTool(attachTool, { projectId: "p-billing", reason: "need billing" }, toolCtx); // 发起合法挂载
  assert.equal(okRes.schemaRejected, false); // 断言 Schema 通过
  assert.equal(okRes.result.isError, undefined, `预期挂载成功，实际报错: ${okRes.result.text}`); // 断言成功
  const okData = okRes.result.structuredContent as { workspaceId: string; added: { alias: string; branch: string; baseBranch: string; worktreePath: string }; repos: Array<{ alias: string }>; notice: string }; // 解析结构化结果
  assert.equal(okData.workspaceId, harness.workspaceId); // 断言工作区 ID 一致
  assert.equal(okData.added.alias, "billing"); // 断言自动推导别名 billing
  assert.equal(okData.added.baseBranch, "develop"); // 断言默认基准分支取自 detectDefaultBranch
  assert.equal(okData.added.branch, "feat/pay-2"); // 断言对齐 feat/pay 冲突后自动追加 -2 后缀
  assert.deepEqual(okData.repos.map((r) => r.alias), ["api", "billing"]); // 断言返回最新全量 repos[]
  assert.ok(okData.notice.length > 0); // 断言返回非空 notice
  const baseSha = (await runGit(billingRepo.repoRoot, ["rev-parse", "refs/heads/develop"])).trim(); // 读取基准分支 SHA
  const newHeadSha = (await runGit(okData.added.worktreePath, ["rev-parse", "HEAD"])).trim(); // 读取新 worktree HEAD SHA
  assert.equal(newHeadSha, baseSha); // 断言新特性分支精确基于 defaultBranch 创建
  assert.equal(harness.index.get(harness.workspaceId)?.repos.length, 2); // 断言进程内索引同步更新
  const lastAudit = harness.getMeta().serviceAuditLog.at(-1); // 读取最新审计条目
  assert.equal(lastAudit?.action, "attach"); // 断言审计动作 attach
  assert.equal(lastAudit?.actorType, "agent"); // 断言操作者为 agent
  assert.equal(lastAudit?.actorAgentId, harness.leadAgent.id); // 断言记录 Lead ID
  assert.equal(lastAudit?.reason, "need billing"); // 断言落盘业务原因
  assert.equal(harness.notificationsSent.length, 1); // 断言提交后发送 1 条通知
  assert.equal(harness.getReloadCount(), 0); // 断言全链路 reload=0
}); // 结束 TC-MRS001-01/11

// 改动原因：新增 MRS-001 T3 严格入参、全护栏与成功移除单测（TC-MRS001-04/05/06/07/12）；业务背景：验证 .strict() 拒收 force/acknowledgeTerminalCheckWarning、handler 双保险、末仓/Git安全/活跃会话/终端非ok拦截及干净成功卸载；影响范围：server/agent-bridge.ts
test("TC-MRS001-04/05/06/07/12: multi_repo_detach_service 严格 Schema、双保险与全安全护栏及成功卸载", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mrs001-t12-")); // 创建隔离沙箱
  const realSandbox = await fs.realpath(sandbox); // 解析真实路径
  t.after(async () => { // 自动清理沙箱
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 递归删除
  }); // 结束清理钩子

  const apiRepo = await initGitRepoWithOrigin(realSandbox, "api", "main"); // 初始化 api 仓
  const webRepo = await initGitRepoWithOrigin(realSandbox, "web", "main"); // 初始化 web 仓
  const harness = await createLifecycleHarness( // 构造双仓工作区夹具
    realSandbox, // 沙箱目录
    [ // 初始挂载 api 与 web 双仓
      { id: "repo-api", projectId: "p-api", alias: "api", repoRoot: apiRepo.repoRoot, baseBranch: "main", branch: "feat/pay" },
      { id: "repo-web", projectId: "p-web", alias: "web", repoRoot: webRepo.repoRoot, baseBranch: "main", branch: "feat/pay" },
    ], // 结束双仓配置
    [ // 注册两个项目
      { id: "p-api", projectKind: "git", displayName: "api", projectRootPath: apiRepo.repoRoot },
      { id: "p-web", projectKind: "git", displayName: "web", projectRootPath: webRepo.repoRoot },
    ], // 结束项目列表
  ); // 结束夹具构造

  const leadRes = await harness.hookHandler(makeBaseOpenRequest({ workspaceId: harness.workspaceId, cwd: harness.rootDir }), harness.mockPaseo); // 获取 Lead 工具集
  assert.ok(leadRes); // 断言注入成功
  const detachTool = leadRes.tools.find((item) => item.name === "multi_repo_detach_service")!; // 获取 T3 工具
  const toolCtx = { agent: harness.leadAgent, paseo: harness.mockPaseo, signal: new AbortController().signal }; // 组装 Lead 上下文

  // 1. TC-MRS001-12：真实 Tool 分发 .strict() 直接拒收多余 force 与 acknowledgeTerminalCheckWarning，且空白/501 字 reason 拒绝
  const strictForce = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: "cleanup", force: true }, toolCtx); // 携带多余 force 字段
  assert.equal(strictForce.schemaRejected, true); // 断言 .strict() 直接拒收
  const strictAck = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: "cleanup", acknowledgeTerminalCheckWarning: true }, toolCtx); // 携带多余告警确认字段
  assert.equal(strictAck.schemaRejected, true); // 断言 .strict() 直接拒收
  const emptyReason = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: "   " }, toolCtx); // 空白 reason
  assert.equal(emptyReason.schemaRejected, true); // 断言拒收
  const overlongReason = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: "x".repeat(501) }, toolCtx); // 501 字 reason
  assert.equal(overlongReason.schemaRejected, true); // 断言拒收
  assert.equal(harness.getMeta().repos.length, 2); // 断言零副作用（未进入 handler/detachRepo）

  // 2. TC-MRS001-12：绕过 Schema 直测 handler，携 force:true 返回 [FORCE_FORBIDDEN_FOR_AGENT] 双保险
  const bypassOut = await detachTool.execute({ repoAlias: "api", reason: "bypass", force: true } as unknown as { repoAlias: string; reason: string }, toolCtx); // 绕过 Schema 直调
  assert.equal(bypassOut.isError, true); // 断言被 handler 双保险拦截
  assert.match(bypassOut.text ?? "", /\[FORCE_FORBIDDEN_FOR_AGENT\]/); // 断言精确错误码
  assert.equal((bypassOut.structuredContent as { ok: boolean; code: string }).code, "FORCE_FORBIDDEN_FOR_AGENT"); // 断言结构化错误码

  // 3. TC-MRS001-06：活跃 idle+activeTurn Worker 拦截 [ACTIVE_AGENT_BLOCKED]；agents.list 翻页失败拦截 [ACTIVE_AGENT_CHECK_UNAVAILABLE]
  harness.setAgentsPages([ // 构造两页活跃会话（第 1 页聚合根 Lead 豁免，第 2 页绑定 api 的 idle+activeTurn Worker）
    { entries: [{ id: harness.leadAgent.id, workspaceId: harness.workspaceId, status: "running", cwd: harness.rootDir, metadata: {} }], nextCursor: "p2" },
    { entries: [{ id: "worker-api-1", workspaceId: harness.workspaceId, status: "idle", activeTurn: { id: "turn-1" }, cwd: harness.rootDir, labels: { "multi-repo-alias": "api" } }], nextCursor: null },
  ]); // 结束会话页设置
  const activeAgentBlocked = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: "remove busy api" }, toolCtx); // 尝试移除被占用的 api
  assert.equal(activeAgentBlocked.schemaRejected, false); // Schema 通过
  assert.equal(activeAgentBlocked.result.isError, true); // 断言阻断
  assert.match(activeAgentBlocked.result.text ?? "", /\[ACTIVE_AGENT_BLOCKED\]/); // 断言活跃会话错误码
  const activeAgentDetails = (activeAgentBlocked.result.structuredContent as { details?: { blockingAgents?: Array<{ agentId: string; status: string; matchReason: string }> } }).details; // 读取结构化详情
  assert.equal(activeAgentDetails?.blockingAgents?.[0]?.agentId, "worker-api-1"); // 断言透出占用 Worker ID
  assert.equal(activeAgentDetails?.blockingAgents?.[0]?.status, "active_turn"); // 断言 idle+activeTurn 映射为 active_turn

  harness.setAgentsPages([ // 模拟第 2 页拉取失败
    { entries: [], nextCursor: "p2" },
    { entries: [], fail: new Error("agents rpc unavailable") },
  ]); // 结束失败页注入
  const agentCheckUnavailable = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: "remove when agents fail" }, toolCtx); // 尝试移除
  assert.equal(agentCheckUnavailable.schemaRejected, false); // Schema 通过
  assert.equal(agentCheckUnavailable.result.isError, true); // 断言 fail-closed 阻断
  assert.match(agentCheckUnavailable.result.text ?? "", /\[ACTIVE_AGENT_CHECK_UNAVAILABLE\]/); // 断言枚举失败错误码
  harness.setAgentsPages([{ entries: [{ id: harness.leadAgent.id, workspaceId: harness.workspaceId, status: "running", cwd: harness.rootDir, metadata: {} }], nextCursor: null }]); // 恢复仅聚合根 Lead（应豁免）

  // 4. TC-MRS001-07：子仓/子目录终端拦截 [ACTIVE_TERMINAL_BLOCKED]；unsupported/error 严格拦截 [TERMINAL_CHECK_UNAVAILABLE] 并保留 details
  const apiWt = harness.getMeta().repos.find((r) => r.alias === "api")!.worktreePath; // 获取 api 工作树实路径
  const apiSubDir = path.join(apiWt, "nested"); // 创建子目录路径
  await fs.mkdir(apiSubDir, { recursive: true }); // 创建子目录
  harness.setTerminalsState("ok", [{ id: "t-api-sub", name: "api-shell", cwd: apiSubDir }]); // 注入子目录终端
  const termBlocked = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: "remove with terminal" }, toolCtx); // 尝试移除
  assert.equal(termBlocked.schemaRejected, false); // Schema 通过
  assert.equal(termBlocked.result.isError, true); // 断言阻断
  assert.match(termBlocked.result.text ?? "", /\[ACTIVE_TERMINAL_BLOCKED\]/); // 断言终端占用码

  for (const badTermMode of ["unsupported", "error"] as const) { // 逐一验证两种终端不可用状态
    harness.setTerminalsState(badTermMode); // 设置终端检查失败模式
    const termUnknownRes = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: `term ${badTermMode}` }, toolCtx); // 尝试移除
    assert.equal(termUnknownRes.schemaRejected, false); // Schema 通过
    assert.equal(termUnknownRes.result.isError, true); // 断言 fail-closed 拒绝
    assert.match(termUnknownRes.result.text ?? "", /\[TERMINAL_CHECK_UNAVAILABLE\]/); // 断言终端不可用码
    const termDetails = (termUnknownRes.result.structuredContent as { details?: { terminalCheckStatus?: string } }).details; // 读取结构化 details
    assert.equal(termDetails?.terminalCheckStatus, badTermMode); // 断言结构化 details 保留真实 terminalCheckStatus
  } // 结束终端不可用校验
  harness.setTerminalsState("ok", [{ id: "t-root", name: "root", cwd: harness.rootDir }]); // 恢复仅聚合根终端（非阻断）

  // 5. TC-MRS001-05：已推送但领先 baseBranch 的提交拦截 [REPO_NOT_CLEAN] 并附结构化 details
  await fs.writeFile(path.join(apiWt, "pushed.txt"), "ahead of base\n", "utf8"); // 写入新文件
  await runGit(apiWt, ["add", "pushed.txt"]); // 暂存文件
  await runGit(apiWt, ["commit", "-m", "ahead commit"]); // 提交至特性分支
  await runGit(apiWt, ["push", "-u", "origin", "feat/pay"]); // 推送至远端确保 unpushed=0 但 aheadOfBase=1
  const notCleanRes = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: "remove ahead api" }, toolCtx); // 尝试移除已推送领先 base 分支
  assert.equal(notCleanRes.schemaRejected, false); // Schema 通过
  assert.equal(notCleanRes.result.isError, true); // 断言阻断
  assert.match(notCleanRes.result.text ?? "", /\[REPO_NOT_CLEAN\]/); // 断言不干净错误码
  const safetyDetails = (notCleanRes.result.structuredContent as { details?: { aheadOfBaseCount?: number; detachSafeToRemove?: boolean } }).details; // 读取安全详情
  assert.equal(safetyDetails?.aheadOfBaseCount, 1); // 断言识别领先 baseBranch 提交数 1
  assert.equal(safetyDetails?.detachSafeToRemove, false); // 断言不可安全移除
  assert.equal(harness.notificationsSent.length, 0); // 断言全部拒绝操作零通知

  // 6. TC-MRS001-12：干净子仓 web 成功卸载（聚合根 Lead 自动豁免、根终端非阻断）
  const cleanDetachRes = await dispatchAgentTool(detachTool, { repoAlias: "web", reason: "web scope done" }, toolCtx); // 移除干净子仓 web
  assert.equal(cleanDetachRes.schemaRejected, false); // Schema 通过
  assert.equal(cleanDetachRes.result.isError, undefined, `预期干净卸载成功，实际报错: ${cleanDetachRes.result.text}`); // 断言成功
  const detachData = cleanDetachRes.result.structuredContent as { ok: boolean; workspaceId: string; removedAlias: string; removedRepoId: string; repos: Array<{ alias: string }>; notice: string }; // 读取结构化响应
  assert.equal(detachData.ok, true); // 断言 ok=true
  assert.equal(detachData.removedAlias, "web"); // 断言移除别名 web
  assert.equal(detachData.removedRepoId, "repo-web"); // 断言移除 repoId
  assert.deepEqual(detachData.repos.map((r) => r.alias), ["api"]); // 断言返回最新剩余 repos[]
  assert.ok(detachData.notice.length > 0); // 断言返回非空 notice
  assert.equal(harness.index.get(harness.workspaceId)?.repos.length, 1); // 断言内存索引同步减至 1 仓
  assert.equal(harness.getMeta().serviceAuditLog.at(-1)?.action, "detach"); // 断言写入 detach 审计
  assert.equal(harness.getMeta().serviceAuditLog.at(-1)?.reason, "web scope done"); // 断言审计记录业务原因
  assert.equal(harness.notificationsSent.length, 1); // 断言发送 1 条通知
  assert.equal(harness.getReloadCount(), 0); // 断言 reload=0

  // 7. TC-MRS001-04：剩最后一仓 api 时实时拦截 [LAST_REPO_FORBIDDEN] 并引导安全归档
  const lastRepoRes = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: "try remove last" }, toolCtx); // 尝试移除末仓
  assert.equal(lastRepoRes.schemaRejected, false); // Schema 通过
  assert.equal(lastRepoRes.result.isError, true); // 断言末仓拒绝
  assert.match(lastRepoRes.result.text ?? "", /\[LAST_REPO_FORBIDDEN\]/); // 断言末仓错误码
  const lastDetails = (lastRepoRes.result.structuredContent as { details?: { isLastRepo?: boolean } }).details; // 读取结构化详情
  assert.equal(lastDetails?.isLastRepo, true); // 断言结构化 details 标注 isLastRepo=true
  assert.equal(harness.notificationsSent.length, 1); // 断言拒绝零新增通知
}); // 结束 TC-MRS001-04/05/06/07/12

// 改动原因：新增 MRS-001 通知去重/失败不回滚、5 次 attach/detach Git 耗时 <2s 与 reload=0 单测（TC-MRS001-24）；业务背景：覆盖 DEC-MRS001-02/03 稳定性与性能门禁；影响范围：server/agent-bridge.ts
test("TC-MRS001-24: 同毫秒 randomUUID 通知防去重、发送失败不回滚、5 次 attach/detach Git 耗时 < 2s 与 reload=0", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mrs001-t24-")); // 创建隔离沙箱
  const realSandbox = await fs.realpath(sandbox); // 解析真实路径
  t.after(async () => { // 清理沙箱
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 递归删除
  }); // 结束清理钩子

  const apiRepo = await initGitRepoWithOrigin(realSandbox, "api", "main"); // 初始化初始仓 api
  const svcRepos = await Promise.all( // 初始化 5 个待循环 attach/detach 的真实服务仓
    ["s1", "s2", "s3", "s4", "s5"].map((name) => initGitRepoWithOrigin(realSandbox, name, "main")), // 创建 5 个独立 Git 仓
  ); // 结束服务仓初始化

  const harness = await createLifecycleHarness( // 构造 1-repo 容器初始夹具（模拟同回合 1->2->1 扩缩容）
    realSandbox, // 沙箱目录
    [{ id: "repo-api", projectId: "p-api", alias: "api", repoRoot: apiRepo.repoRoot, baseBranch: "main", branch: "feat/bench" }], // 初始 1-repo 容器
    [ // 注册全部 6 个 Git 项目
      { id: "p-api", projectKind: "git", displayName: "api", projectRootPath: apiRepo.repoRoot },
      ...svcRepos.map((repo, idx) => ({ // 注册 s1..s5 项目
        id: `p-s${idx + 1}`, // 项目 ID
        projectKind: "git" as const, // 保留注册项目的 SDK 枚举类型
        displayName: `s${idx + 1}`, // 展示名
        projectRootPath: repo.repoRoot, // 主仓路径
      })), // 结束映射
    ], // 结束注册列表
  ); // 结束夹具构造

  const leadRes = await harness.hookHandler(makeBaseOpenRequest({ workspaceId: harness.workspaceId, cwd: harness.rootDir }), harness.mockPaseo); // 获取 1-repo Lead 工具
  assert.ok(leadRes); // 断言注入成功
  const attachTool = leadRes.tools.find((item) => item.name === "multi_repo_attach_service")!; // 获取 T2 工具
  const detachTool = leadRes.tools.find((item) => item.name === "multi_repo_detach_service")!; // 获取 T3 工具
  const toolCtx = { agent: harness.leadAgent, paseo: harness.mockPaseo, signal: new AbortController().signal }; // 组装 Lead 上下文

  // 1. 固定同毫秒时钟验证连续成功 T2 与 T3 生成不同 randomUUID key、open 指向工作区且 data <= 1024B
  const originalDateNow = Date.now; // 暂存原始 Date.now
  Date.now = () => 1796101800000; // 锁死同一毫秒时间戳
  try { // 在同毫秒窗口内执行连续挂载与卸载
    const a1 = await dispatchAgentTool(attachTool, { projectId: "p-s1", reason: "same-ms attach" }, toolCtx); // 挂载 s1
    assert.equal(a1.schemaRejected, false); // Schema 通过
    assert.equal(a1.result.isError, undefined); // 挂载成功
    const d1 = await dispatchAgentTool(detachTool, { repoAlias: "s1", reason: "same-ms detach" }, toolCtx); // 立即卸载 s1
    assert.equal(d1.schemaRejected, false); // Schema 通过
    assert.equal(d1.result.isError, undefined); // 卸载成功
  } finally { // 务必恢复原始时钟
    Date.now = originalDateNow; // 恢复 Date.now
  } // 结束同毫秒验证

  assert.equal(harness.notificationsSent.length, 2); // 断言两次均进入通知发送
  const key1 = String(harness.notificationsSent[0]?.key ?? ""); // 提取首条通知 key
  const key2 = String(harness.notificationsSent[1]?.key ?? ""); // 提取次条通知 key
  assert.notEqual(key1, key2); // 断言同毫秒下 key 严格不同防 60s 去重
  assert.match(key1, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i); // 断言 key 含标准 UUID
  assert.match(key2, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i); // 断言 key 含标准 UUID
  for (const ntf of harness.notificationsSent) { // 逐条核对 open 目标与 data 字节上限
    assert.deepEqual(ntf.open, { type: "workspace", workspaceId: harness.workspaceId }); // 断言点击打开工作区
    const dataBytes = Buffer.byteLength(JSON.stringify(ntf.data ?? {}), "utf8"); // 计算 UTF-8 字节数
    assert.ok(dataBytes <= 1024, `通知 data UTF-8 字节数超过 1024B: ${dataBytes}`); // 断言 <= 1024B
  } // 结束通知载荷核对

  // 2. 注入通知发送失败：T2 与 T3 仅降级写 notice 与日志，绝不回滚已提交拓扑状态
  harness.setFailNotification(new Error("desktop notification bus offline")); // 注入通知发送异常
  const attachFailNtf = await dispatchAgentTool(attachTool, { projectId: "p-s2", reason: "attach despite ntf err" }, toolCtx); // 挂载 s2
  assert.equal(attachFailNtf.schemaRejected, false); // Schema 通过
  assert.equal(attachFailNtf.result.isError, undefined); // 断言挂载结果仍成功不回滚
  assert.equal(harness.getMeta().repos.some((r) => r.alias === "s2"), true); // 断言权威 Meta 保留 s2
  assert.equal(harness.index.get(harness.workspaceId)?.repos.some((r) => r.alias === "s2"), true); // 断言内存索引保留 s2
  assert.match((attachFailNtf.result.structuredContent as { notice: string }).notice, /通知/); // 断言 notice 提示通知降级

  const detachFailNtf = await dispatchAgentTool(detachTool, { repoAlias: "s2", reason: "detach despite ntf err" }, toolCtx); // 卸载 s2
  assert.equal(detachFailNtf.schemaRejected, false); // Schema 通过
  assert.equal(detachFailNtf.result.isError, undefined); // 断言卸载结果仍成功不回滚
  assert.equal(harness.getMeta().repos.some((r) => r.alias === "s2"), false); // 断言权威 Meta 已移除 s2
  assert.equal(harness.index.get(harness.workspaceId)?.repos.some((r) => r.alias === "s2"), false); // 断言索引已同步移除 s2
  assert.match((detachFailNtf.result.structuredContent as { notice: string }).notice, /通知/); // 断言 notice 提示通知降级
  harness.setFailNotification(null); // 清除故障注入

  // 3. 连续 5 次 attach/detach Git 耗时实测（每次 < 2000ms）且 reload=0
  const benchSamples: Array<{ round: number; attachMs: number; detachMs: number }> = []; // 收集 5 轮耗时样本
  for (let i = 0; i < 5; i++) { // 执行 5 次完整 attach + detach 闭环
    const projectId = `p-s${i + 1}`; // 目标项目 ID
    const alias = `bench-s${i + 1}`; // 目标唯一别名
    const tAttachStart = performance.now(); // 记录挂载开始时间
    const aRes = await dispatchAgentTool(attachTool, { projectId, alias, reason: `bench attach ${i + 1}` }, toolCtx); // 执行挂载
    const attachMs = performance.now() - tAttachStart; // 计算挂载耗时
    assert.equal(aRes.schemaRejected, false); // Schema 通过
    assert.equal(aRes.result.isError, undefined, `第 ${i + 1} 轮 attach 失败: ${aRes.result.text}`); // 断言成功

    const tDetachStart = performance.now(); // 记录卸载开始时间
    const dRes = await dispatchAgentTool(detachTool, { repoAlias: alias, reason: `bench detach ${i + 1}` }, toolCtx); // 执行卸载
    const detachMs = performance.now() - tDetachStart; // 计算卸载耗时
    assert.equal(dRes.schemaRejected, false); // Schema 通过
    assert.equal(dRes.result.isError, undefined, `第 ${i + 1} 轮 detach 失败: ${dRes.result.text}`); // 断言成功

    benchSamples.push({ round: i + 1, attachMs: Number(attachMs.toFixed(1)), detachMs: Number(detachMs.toFixed(1)) }); // 记录本轮样本
    assert.ok(attachMs < 2000, `第 ${i + 1} 轮 attach 耗时超 2s: ${attachMs.toFixed(1)}ms`); // 断言挂载耗时 < 2s
    assert.ok(detachMs < 2000, `第 ${i + 1} 轮 detach 耗时超 2s: ${detachMs.toFixed(1)}ms`); // 断言卸载耗时 < 2s
  } // 结束 5 轮性能基准循环
  console.info("[MRS001-T2-BENCH]", JSON.stringify(benchSamples)); // 输出实测 5 次样本供验收摘要引用
  assert.equal(harness.getReloadCount(), 0); // 断言全程 0 次 reload 调用
}); // 结束 TC-MRS001-24

// 改动原因：新增 MRS-001 watchTopologySubscription 注册、推送与退订零泄漏单测（TC-MRS001-13），并于 T4 收口同步更新 3 个 T4 升级 RPC 正向注册断言；业务背景：T4-A2 已在 index.server.ts 正式注册 pre_upgrade_check/upgrade_to_multi_repo/retry_upgrade_handoff，与 tests/schema.test.ts 保持一致；影响范围：index.server.ts、server/agent-bridge.ts、tests/agent-bridge.test.ts
test("TC-MRS001-13: index.server 注册 watchTopologySubscription 推送 5 类动作、退订即清理并注册 T4 升级三 RPC", async (t) => { // 复用真实 RPC 接线检验异步脱敏；改动原因：按 T4-C 要求同步 TC-MRS001-13 用例标题；业务背景：T4-A 已在 index.server.ts 正式注册单仓升级预检/提交/重试三 RPC；影响范围：仅 tests/agent-bridge.test.ts TC-MRS001-13
  const registeredContracts = new Map<string, (...args: unknown[]) => unknown>(); // 记录全部 server.handle 注册映射
  const registeredHooks = new Map<string, (...args: unknown[]) => unknown>(); // 记录全部 server.addHook 注册映射
  const notificationsMock: PluginNotifications = { // 模拟插件通知通道
    async send() { // 模拟通知发送成功
      return { status: "sent", notificationId: "ntf-sub-1" }; // 返回成功态
    }, // 结束 send
  }; // 结束 notificationsMock

  const fakeServer = { // 构造最小 PluginServerContext 桩以测试 contribute 接线
    notifications: notificationsMock, // 挂接通知通道
    registerSettings() { // 模拟配置句柄
      return { // 返回就绪态默认配置
        async read() { // 读取默认配置
          return { status: "ready", revision: "1", values: DEFAULT_MULTI_REPO_SETTINGS }; // 返回配置快照
        }, // 结束 read
        subscribe() { // 订阅配置变更
          return () => {}; // 返回空清理函数
        }, // 结束 subscribe
      }; // 结束配置句柄
    }, // 结束 registerSettings
    handle(contract: { name: string }, handler: (...args: unknown[]) => unknown) { // 捕获全部 RPC 与订阅处理器
      registeredContracts.set(contract.name, handler); // 按契约名登记处理器
    }, // 结束 handle
    addHook(name: string, handler: (...args: unknown[]) => unknown) { // 捕获全部生命周期钩子
      registeredHooks.set(name, handler); // 按钩子名登记
      return () => { // 返回移除清理函数
        registeredHooks.delete(name); // 清理钩子
      }; // 结束清理函数
    }, // 结束 addHook
  } as unknown as PluginServerContext; // 转为服务端上下文类型

  const disposePlugin = contribute(fakeServer); // 执行插件服务端注册入口
  try { // 验证注册表与订阅行为并在结束时释放插件资源
    assert.equal(registeredContracts.has(watchTopologySubscription.name), true); // 断言已注册 multi_repo.watch_topology
    assert.equal(registeredContracts.has("multi_repo.pre_upgrade_check"), true); // 改动原因：T4-A2 已在 index.server.ts 正式注册升级预检 RPC，与 tests/schema.test.ts 正向断言保持一致；业务背景：替代 T2 阶段未注册临时断言；影响范围：tests/agent-bridge.test.ts TC-MRS001-13
    assert.equal(registeredContracts.has("multi_repo.upgrade_to_multi_repo"), true); // 改动原因：T4-A2 已在 index.server.ts 正式注册升级提交 RPC，与 tests/schema.test.ts 正向断言保持一致；业务背景：替代 T2 阶段未注册临时断言；影响范围：tests/agent-bridge.test.ts TC-MRS001-13
    assert.equal(registeredContracts.has("multi_repo.retry_upgrade_handoff"), true); // 改动原因：T4-A2 已在 index.server.ts 正式注册升级 Handoff 重试 RPC，与 tests/schema.test.ts 正向断言保持一致；业务背景：替代 T2 阶段未注册临时断言；影响范围：tests/agent-bridge.test.ts TC-MRS001-13
    assert.equal(registeredHooks.has("agent.open.before"), true); // 断言已注册 agent.open.before 钩子

    await t.test("P1-05：源和目标 refresh 的异步拒绝经真实 RPC 出口脱敏", async () => { // 与 provisioner Service 用例组成四象限
      const secret = "P1_05_RPC_SYNTHETIC_TOKEN"; // 仅使用合成凭据检验出口
      const sourceWorkspaceId = "rpc-source"; // 区分触发异常的源句柄
      const targetWorkspaceId = "rpc-target"; // 区分触发异常的目标句柄
      const cases = [ // 使用真实 RPC 输入 Schema 生成有效请求
        { name: upgradeToMultiRepoRpc.name, expectedId: sourceWorkspaceId, input: upgradeToMultiRepoRpc.input.parse({ sourceWorkspaceId, title: "升级脱敏", slug: "rpc-redaction", sourceBranch: "feat/rpc-source", additionalRepos: [{ projectId: "p", repoRoot: "/tmp/svc", alias: "svc", baseBranch: "main", branch: "feat/rpc-svc" }], handoff: { enabled: false } }) }, // 首次升级读取源工作区
        { name: retryUpgradeHandoffRpc.name, expectedId: targetWorkspaceId, input: retryUpgradeHandoffRpc.input.parse({ sourceWorkspaceId, targetWorkspaceId, sourceAgentId: "rpc-agent" }) }, // 重试读取目标工作区
      ]; // 结束双通道故障入口表
      for (const entry of cases) { // 各自检查命中的句柄与脱敏结果
        const touched: string[] = []; // 记录唯一一次预期的只读刷新
        const paseo = { // 阻断所有写操作或错误读取
          workspaces: { // 构造升级入口真正消费的最小宿主能力
            ref(id: string) { // 绑定当前读取的工作区
              return { id, directory: null, metadata: null, async refresh() { touched.push(id); throw new Error(`refresh failed token=${secret}`); } }; // 在 Promise 内抛故障，覆盖外层异步 catch
            }, // 结束工作区句柄替身
          }, // 结束宿主只读接口
        }; // 结束 RPC 注入对象
        const handler = registeredContracts.get(entry.name); // 取贡献端真正注册的处理器
        assert.ok(handler); // 未注册时直接失败
        await assert.rejects(async () => handler(entry.input, { paseo }), (error: Error) => { // 检验完整 RPC 出口异常
          assert.match(error.message, /\[REDACTED\]/); // 保留一致的清洗标记
          assert.ok(!error.message.includes(secret)); // 哨兵原文不得穿过 RPC
          return true; // 确认拒绝符合预期
        }); // 结束当前 RPC 负例
        assert.deepEqual(touched, [entry.expectedId]); // 确认读取预期工作区且没有后续操作
      } // 结束源和目标矩阵
    }); // 结束实际注册 RPC 脱敏回归

    // 校验 5 类拓扑变更动作均按顺序原样推送，且退订后即时释放 listener 零后续投递
    const watchHandler = registeredContracts.get(watchTopologySubscription.name)!; // 取出订阅处理器
    const controller = new AbortController(); // 创建订阅取消控制器
    const received: TopologyChangedEvent[] = []; // 收集推送事件
    const ret = watchHandler({}, { // 启动订阅（不返回已 resolve Promise 以保持长连）
      paseo: {} as PaseoApi, // 零额外 FS Watcher 无需访问 paseo
      signal: controller.signal, // 绑定取消信号
      async push(event: TopologyChangedEvent) { // 捕获推送事件
        received.push(event); // 记录事件
      }, // 结束 push
    }); // 结束订阅启动
    assert.equal(ret, undefined); // 断言 handler 同步返回 void 保持订阅打开直至 signal.abort

    const actions: Array<TopologyChangedEvent["action"]> = ["created", "attached", "detached", "archived", "upgraded"]; // 覆盖 5 类标准拓扑动作
    for (let i = 0; i < actions.length; i++) { // 依次发射 5 类事件
      emitWorkspaceTopologyChanged({ // 经进程内内存总线广播
        workspaceId: `ws-${i + 1}`, // 工作区 ID
        action: actions[i]!, // 动作类型
        repoCount: i + 1, // 成员仓数
        updatedAt: `2026-12-01T00:00:0${i}Z`, // 时间戳
      }); // 结束广播
    } // 结束循环
    assert.deepEqual(received.map((e) => e.action), actions); // 断言 5 类事件全部精准送达

    controller.abort(); // 触发退订清理
    emitWorkspaceTopologyChanged({ // 退订后继续广播新事件验证零泄漏
      workspaceId: "ws-after-abort", // 退订后事件 ID
      action: "attached", // 动作
      repoCount: 2, // 成员数
      updatedAt: "2026-12-01T00:01:00Z", // 时间戳
    }); // 结束广播
    assert.equal(received.length, 5); // 断言退订后零新增推送，listener 已即时释放
  } finally { // 清理插件资源
    disposePlugin(); // 调用插件释放函数
  } // 结束 try/finally
}); // 结束 TC-MRS001-13

// 改动原因：补齐 MRS-001 F1 服务端阻塞项单测（P0-02 真实 projects.list 协议形状、P1-03 统一正向 Lead 归属判定、P1-09 Agent T2 原子仅新建分支防 TOCTOU）；业务背景：按真实 @getpaseo/protocol 0.18.1 与 @getpaseo/plugin 0.18.1 契约闭环验证；影响范围：tests/agent-bridge.test.ts
test("MRS-001 F1 P0-02: 真实 SDK projects.list { requestId, projects } 与 projectId/projectDisplayName/projectRootPath/projectKind 白名单", async (t) => { // 验证真实协议项目列表形状下 T1 发现与 T2 挂载
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mrs001-p002-")); // 创建隔离沙箱
  const realSandbox = await fs.realpath(sandbox); // 解析真实路径
  t.after(async () => { // 清理临时沙箱
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 递归删除
  }); // 结束清理钩子

  const apiRepo = await initGitRepoWithOrigin(realSandbox, "api", "main"); // 已挂载仓
  const webRepo = await initGitRepoWithOrigin(realSandbox, "web", "main"); // 待挂载合法 Git 仓
  const nonGitDir = path.join(realSandbox, "notes-dir"); // 非 Git 普通目录
  await fs.mkdir(nonGitDir, { recursive: true }); // 创建普通目录

  const harness = await createLifecycleHarness( // 构造基础 1-repo 容器夹具
    realSandbox, // 沙箱目录
    [{ id: "repo-api", projectId: "proj-api", alias: "api", repoRoot: apiRepo.repoRoot, baseBranch: "main", branch: "feat/sdk" }], // 初始挂载 api
    [], // 清空旧字段数组，改为下方严格真实协议响应
  ); // 结束基础夹具

  // 覆写 projects.list 为严格 @getpaseo/protocol 0.18.1 ProjectListResponseMessage["payload"] 形状（严禁含 entries/id/displayName）
  const protocolPaseo = { // 构造严格协议形状 PaseoApi
    ...(harness.mockPaseo as unknown as Record<string, unknown>), // 继承其余真实能力
    projects: { // 严格真实协议 projects.list
      async list() { // 返回 { requestId, projects }
        return { // 严格对齐 ProjectListResponseMessageSchema.shape.payload
          requestId: "req-proj-list-0181", // 请求 ID
          projects: [ // 真实 WorkspaceProjectDescriptorPayload 列表
            { projectId: "proj-api", projectDisplayName: "API Service", projectRootPath: apiRepo.repoRoot, projectKind: "git" }, // 已挂载 Git 项目
            { projectId: "proj-web", projectDisplayName: "Web App", projectRootPath: webRepo.repoRoot, projectKind: "git" }, // 待挂载 Git 项目
            { projectId: "proj-notes", projectDisplayName: "Plain Notes", projectRootPath: nonGitDir, projectKind: "non_git" }, // 非 Git 项目应过滤
            { projectId: "proj-dir", projectDisplayName: "Plain Dir", projectRootPath: nonGitDir, projectKind: "directory" }, // 目录项目应过滤
          ], // 结束真实项目数组
        }; // 结束真实协议响应
      }, // 结束 list
    }, // 结束 projects
  } as unknown as PaseoApi; // 转为 PaseoApi

  const leadRes = await harness.hookHandler(makeBaseOpenRequest({ workspaceId: harness.workspaceId, cwd: harness.rootDir }), protocolPaseo); // 触发聚合根 Lead 工具注入
  assert.ok(leadRes); // 断言注入成功
  const listProjectsTool = leadRes.tools.find((item) => item.name === "multi_repo_list_projects")!; // 取出 T1 工具
  const attachTool = leadRes.tools.find((item) => item.name === "multi_repo_attach_service")!; // 取出 T2 工具
  const toolCtx = { agent: harness.leadAgent, paseo: protocolPaseo, signal: new AbortController().signal }; // Lead 调用上下文

  // 1. T1 应准确发现两个合法 Git 项目（proj-api/proj-web）并过滤 non_git/directory
  const listOut = await dispatchAgentTool(listProjectsTool, {}, toolCtx); // 调用 T1
  assert.equal(listOut.schemaRejected, false); // Schema 通过
  assert.equal(listOut.result.isError, undefined, `T1 应成功，实际报错: ${listOut.result.text}`); // 断言成功
  const projects = (listOut.result.structuredContent as { projects: Array<Record<string, unknown>> }).projects; // 提取结果项目
  assert.deepEqual(projects.map((p) => p.projectId).sort(), ["proj-api", "proj-web"], "T1 必须基于真实 { projects } 返回全部 Git 项目并排除非 Git"); // 校验精确列表
  assert.equal(projects.find((p) => p.projectId === "proj-web")?.displayName, "Web App", "应读取 projectDisplayName"); // 校验展示名

  // 2. T2 对合法 Git 项目挂载成功，对非 Git / 未注册项目拒绝 [PROJECT_NOT_REGISTERED]
  for (const rejectedId of ["proj-notes", "proj-dir", "proj-unknown"]) { // 遍历非法项目 ID
    const badRes = await dispatchAgentTool(attachTool, { projectId: rejectedId, reason: "should reject" }, toolCtx); // 尝试挂载
    assert.equal(badRes.schemaRejected, false); // 收窄联合类型为业务执行结果
    assert.equal(badRes.result.isError, true); // 断言失败
    assert.match(badRes.result.text ?? "", /\[PROJECT_NOT_REGISTERED\]/); // 断言精准错误码
  } // 结束非法校验
  const okAttach = await dispatchAgentTool(attachTool, { projectId: "proj-web", reason: "attach real sdk project" }, toolCtx); // 挂载合法 proj-web
  assert.equal(okAttach.schemaRejected, false); // Schema 通过
  assert.equal(okAttach.result.isError, undefined, `T2 合法项目挂载应成功，实际报错: ${okAttach.result.text}`); // 断言挂载成功
  assert.equal(harness.getMeta().repos.some((r) => r.projectId === "proj-web"), true, "元数据中应已挂载 proj-web"); // 校验已落盘
}); // 结束 P0-02 测试

test("MRS-001 F1 P1-03: Tool dispatch 与 open hook 复用同一正向 Lead 归属判定，非聚合根/缺上下文/伪造 lead 一律零副作用拒绝", async (t) => { // 验证正向 Lead 归属判定
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mrs001-p103-")); // 创建隔离沙箱
  const realSandbox = await fs.realpath(sandbox); // 解析真实路径
  t.after(async () => { // 自动清理
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 删除目录
  }); // 结束清理钩子

  const apiRepo = await initGitRepoWithOrigin(realSandbox, "api", "main"); // 初始仓
  const webRepo = await initGitRepoWithOrigin(realSandbox, "web", "main"); // 候选仓
  const outsideDir = path.join(realSandbox, "outside-dir"); // 聚合根之外的外部目录
  await fs.mkdir(outsideDir, { recursive: true }); // 创建外部目录

  const harness = await createLifecycleHarness( // 构造双仓测试夹具
    realSandbox, // 沙箱目录
    [ // 初始挂载 api 与 web
      { id: "repo-api", projectId: "proj-api", alias: "api", repoRoot: apiRepo.repoRoot, baseBranch: "main", branch: "feat/p103" },
    ], // 结束成员
    [], // 空旧数组
  ); // 结束夹具

  const protocolPaseo = { // 使用真实协议项目响应
    ...(harness.mockPaseo as unknown as Record<string, unknown>), // 继承能力
    projects: { // 真实协议 projects.list
      async list() { // 返回注册项目
        return { // 真实响应结构
          requestId: "req-p103", // 请求 ID
          projects: [ // 项目列表
            { projectId: "proj-api", projectDisplayName: "api", projectRootPath: apiRepo.repoRoot, projectKind: "git" }, // api
            { projectId: "proj-web", projectDisplayName: "web", projectRootPath: webRepo.repoRoot, projectKind: "git" }, // web
          ], // 结束项目列表
        }; // 结束返回
      }, // 结束 list
    }, // 结束 projects
  } as unknown as PaseoApi; // 转为 PaseoApi

  const leadRes = await harness.hookHandler(makeBaseOpenRequest({ workspaceId: harness.workspaceId, cwd: harness.rootDir }), protocolPaseo); // 获取 Lead 工具集
  assert.ok(leadRes); // 断言注入成功
  const listTool = leadRes.tools.find((item) => item.name === "multi_repo_list_projects")!; // T1 工具
  const attachTool = leadRes.tools.find((item) => item.name === "multi_repo_attach_service")!; // T2 工具
  const detachTool = leadRes.tools.find((item) => item.name === "multi_repo_detach_service")!; // T3 工具

  const apiWorktreePath = harness.getMeta().repos[0]!.worktreePath; // 读取子仓目录路径
  const unauthorizedCallers: Array<{ label: string; agent: PluginHookAgent }> = [ // 覆盖全部非法归属调用方（严禁依赖 PluginHookAgent 不存在的 labels 放行）
    { label: "外部非聚合根目录调用方", agent: { ...harness.leadAgent, id: "ag-outside", cwd: outsideDir, metadata: {} } }, // 非聚合根 cwd
    { label: "缺失 cwd 上下文调用方", agent: { ...harness.leadAgent, id: "ag-empty-cwd", cwd: "", metadata: {} } }, // 空 cwd
    { label: "伪造显式 lead 但在外部目录", agent: { ...harness.leadAgent, id: "ag-fake-lead-out", cwd: outsideDir, metadata: { multiRepoRole: "lead" } } }, // 显式 lead 不可绕过 cwd
    { label: "伪造显式 lead 但在子仓目录", agent: { ...harness.leadAgent, id: "ag-fake-lead-sub", cwd: apiWorktreePath, metadata: { multiRepoRole: "lead" } } }, // 子仓内显式 lead 也必须拒
    { label: "子仓目录无标记调用方", agent: { ...harness.leadAgent, id: "ag-sub-unmarked", cwd: apiWorktreePath, metadata: {} } }, // 子仓目录
    { label: "聚合根但显式 service-worker", agent: { ...harness.leadAgent, id: "ag-root-worker", cwd: harness.rootDir, metadata: { multiRepoRole: "service-worker" } } }, // 显式 worker
  ]; // 结束非法调用方集合

  for (const caller of unauthorizedCallers) { // 逐一验证 T1/T2/T3 全拒且零副作用
    const ctx = { agent: caller.agent, paseo: protocolPaseo, signal: new AbortController().signal }; // 构造上下文
    const r1 = await dispatchAgentTool(listTool, {}, ctx); // 调用 T1
    assert.equal(r1.schemaRejected, false); // 收窄联合类型
    assert.equal(r1.result.isError, true, `${caller.label} 调 T1 必须拒绝`); // 断言拒绝
    assert.match(r1.result.text ?? "", /\[LEAD_ONLY_TOOL\]/, `${caller.label} 调 T1 必须返回 [LEAD_ONLY_TOOL]`); // 断言错误码

    const r2 = await dispatchAgentTool(attachTool, { projectId: "proj-web", reason: "unauthorized attach" }, ctx); // 调用 T2
    assert.equal(r2.schemaRejected, false); // 收窄联合类型
    assert.equal(r2.result.isError, true, `${caller.label} 调 T2 必须拒绝`); // 断言拒绝
    assert.match(r2.result.text ?? "", /\[LEAD_ONLY_TOOL\]/, `${caller.label} 调 T2 必须返回 [LEAD_ONLY_TOOL]`); // 断言错误码

    const r3 = await dispatchAgentTool(detachTool, { repoAlias: "api", reason: "unauthorized detach" }, ctx); // 调用 T3
    assert.equal(r3.schemaRejected, false); // 收窄联合类型
    assert.equal(r3.result.isError, true, `${caller.label} 调 T3 必须拒绝`); // 断言拒绝
    assert.match(r3.result.text ?? "", /\[LEAD_ONLY_TOOL\]/, `${caller.label} 调 T3 必须返回 [LEAD_ONLY_TOOL]`); // 断言错误码
  } // 结束非法调用方循环

  assert.equal(harness.getMeta().repos.length, 1, "全部非法调用必须零业务副作用（未挂载也未移除）"); // 校验零拓扑变化
  assert.equal(harness.notificationsSent.length, 0, "全部非法调用必须零通知"); // 校验零通知

  // 正向核验：聚合根正常无 labels 的 Lead 放行 T1 并成功返回项目列表
  const validLeadRes = await dispatchAgentTool(listTool, {}, { agent: harness.leadAgent, paseo: protocolPaseo, signal: new AbortController().signal }); // 聚合根 Lead 调用 T1
  assert.equal(validLeadRes.schemaRejected, false); // 收窄联合类型
  assert.equal(validLeadRes.result.isError, undefined, "聚合根正常 Lead 必须放行"); // 校验放行
}); // 结束 P1-03 测试

test("MRS-001 F1 P1-09: Agent T2 原子仅新建分支防 TOCTOU 竞态（间隙建分支失败、零挂载、零通知且不误删他人分支）", async (t) => { // 验证 T2 在前置检查与 git worktree add 间隙分支被新建时原子拒绝
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mrs001-p109-")); // 创建隔离沙箱
  const realSandbox = await fs.realpath(sandbox); // 解析真实路径
  t.after(async () => { // 清理测试钩子与沙箱
    configureGitExecForTest(); // 恢复默认 spawn
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 清理目录
  }); // 结束清理钩子

  const apiRepo = await initGitRepoWithOrigin(realSandbox, "api", "main"); // 初始仓
  const webRepo = await initGitRepoWithOrigin(realSandbox, "web", "main"); // 待挂载仓
  const harness = await createLifecycleHarness( // 构造夹具
    realSandbox, // 沙箱目录
    [{ id: "repo-api", projectId: "proj-api", alias: "api", repoRoot: apiRepo.repoRoot, baseBranch: "main", branch: "feat/base" }], // 初始成员
    [], // 清空旧字段数组
  ); // 结束夹具

  const protocolPaseo = { // 真实协议 projects.list
    ...(harness.mockPaseo as unknown as Record<string, unknown>), // 继承能力
    projects: { // 项目列表
      async list() { // 返回合法 Git 项目
        return { // 真实协议响应
          requestId: "req-p109", // 请求 ID
          projects: [ // 合法项目数组
            { projectId: "proj-api", projectDisplayName: "api", projectRootPath: apiRepo.repoRoot, projectKind: "git" }, // api
            { projectId: "proj-web", projectDisplayName: "web", projectRootPath: webRepo.repoRoot, projectKind: "git" }, // web
          ], // 结束数组
        }; // 结束响应
      }, // 结束 list
    }, // 结束 projects
  } as unknown as PaseoApi; // 转为 PaseoApi

  const leadRes = await harness.hookHandler(makeBaseOpenRequest({ workspaceId: harness.workspaceId, cwd: harness.rootDir }), protocolPaseo); // 注入 Lead 工具
  assert.ok(leadRes); // 断言注入成功
  const attachTool = leadRes.tools.find((item) => item.name === "multi_repo_attach_service")!; // 取出 T2 工具

  // 利用 git-exec spawnFn 同步注入精确 TOCTOU 竞态：当 T2 刚通过外层 localBranchExists 后、在真正执行 git worktree add 前同步抢先创建该本地分支
  const raceBranch = "feat/race-branch"; // 竞态目标分支名
  let raceInjected = false; // 保证仅触发一次抢先建分支
  const { execFileSync } = await import("node:child_process"); // 引入同步执行辅助以保证 100% 确定性竞态时序
  configureGitExecForTest({ // 包装 spawn 注入确定性 TOCTOU 竞态
    spawnFn: ((command: string, args?: readonly string[], options?: Record<string, unknown>) => { // 拦截 git 子进程
      const argList = args ?? []; // 读取参数
      if (!raceInjected && argList.includes("worktree") && argList.includes("add") && argList.includes(raceBranch)) { // 在 T2 通过外层检查、即将落盘 worktree add -b 的精确间隙同步建分支
        raceInjected = true; // 标记已注入竞态
        execFileSync("git", ["branch", raceBranch, "main"], { cwd: webRepo.repoRoot, stdio: "ignore" }); // 同步模拟另一操作在检查与写入间隙抢先创建同名分支
      } // 结束确定性竞态注入
      return spawn(command, argList, options as Parameters<typeof spawn>[2]); // 启动真实 git worktree add -b
    }) as typeof spawn, // 结束 spawnFn
  }); // 结束测试钩子配置

  const toolCtx = { agent: harness.leadAgent, paseo: protocolPaseo, signal: new AbortController().signal }; // Lead 上下文
  const raceRes = await dispatchAgentTool(attachTool, { projectId: "proj-web", branch: raceBranch, reason: "toctou race test" }, toolCtx); // 执行 T2 挂载
  configureGitExecForTest(); // 立即恢复原生 spawn

  assert.equal(raceRes.schemaRejected, false); // Schema 通过
  assert.equal(raceRes.result.isError, true, "TOCTOU 间隙分支已存在时 T2 必须原子拒绝，绝不回退 checkout 既有分支"); // 断言拒绝
  assert.match(raceRes.result.text ?? "", /\[BRANCH_ALREADY_EXISTS\]/, "必须返回 [BRANCH_ALREADY_EXISTS] 错误码"); // 断言错误码
  assert.equal(harness.getMeta().repos.some((r) => r.projectId === "proj-web"), false, "竞态失败必须零挂载"); // 校验零挂载
  assert.equal(harness.notificationsSent.length, 0, "竞态失败必须零通知"); // 校验零通知
  const branchRefAfter = (await runGit(webRepo.repoRoot, ["rev-parse", "--verify", `refs/heads/${raceBranch}`])).trim(); // 验证并发方创建的已有分支完好未被误删
  assert.ok(branchRefAfter.length > 0, "回滚严禁误删竞态前已由他人创建的本地分支"); // 校验分支完好
}); // 结束 P1-09 测试

test("AI UX Batch 1: 已解锁 ready+unlocked 会话（含 handoff 后继与旧 labels 残留）权威放行且不再注入只读规划护栏", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-unlock-bridge-"));
  const realSandbox = await fs.realpath(sandbox);
  t.after(async () => {
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const rootDir = path.join(realSandbox, "unlocked-ws");
  await fs.mkdir(rootDir, { recursive: true });
  const index = new MultiRepoIndex();
  const unlockedMeta: MultiRepoMeta = MultiRepoMetaSchema.parse({
    version: 1,
    kind: "multi-repo",
    slug: "unlocked-ws",
    rootDir,
    repos: [],
    planningOrigin: "ai-session",
    planningPhase: "ready",
    planningSession: { agentId: "ag-plan-unlocked", status: "unlocked" },
    devLeadSession: { agentId: "ag-plan-unlocked", status: "active", createdAt: "2026-12-21T10:00:00.000Z" },
  });
  await writeMetaMirrorFile(rootDir, unlockedMeta);
  index.set("ws-unlocked", unlockedMeta);

  const mockPaseo = {
    workspaces: {
      ref(id: string) {
        return {
          id,
          directory: rootDir,
          metadata: { multiRepo: index.get(id) ?? unlockedMeta },
          async refresh() {
            return { id, directory: rootDir, metadata: { multiRepo: index.get(id) ?? unlockedMeta } };
          },
        };
      },
    },
    projects: {
      async list() {
        return { requestId: "req-u", projects: [] };
      },
    },
  } as unknown as PaseoApi;

  const hook = createAgentOpenBeforeHandler(index);

  // 1. 原会话即使残留 planning-readonly label & metadata，agent.open.before 也必须放行并注入 Ready 提示
  const origRes = await hook(
    {
      ...makeBaseOpenRequest({ agentId: "ag-plan-unlocked", workspaceId: "ws-unlocked", cwd: rootDir }),
      metadata: { multiRepoRole: "planning-readonly" },
      labels: { "multiRepo.role": "planning-readonly", "paseo.multi-repo.role": "planning-readonly" },
    },
    mockPaseo,
  );
  assert.ok(origRes);
  const origPrompt = (origRes.appendSystemPrompt ?? []).join("\n");
  assert.match(origPrompt, /\[Multi-Repo Ready\]/);
  assert.doesNotMatch(origPrompt, /\[Multi-Repo Planning\]/);
  assert.equal(origRes.env?.PASEO_MULTI_REPO_ROLE, "lead");
  assert.equal(origRes.tools.some((tool) => tool.name === "multi_repo_submit_plan"), false);
  assert.equal(origRes.tools.some((tool) => tool.name === "multi_repo_spawn_service_agent"), true);

  // 2. context-handoff 后继会话同样放行，且调用 multi_repo_spawn_service_agent 不报 PLANNING_READONLY_FORBIDDEN
  const succRes = await hook(
    {
      ...makeBaseOpenRequest({ agentId: "ag-plan-succ", workspaceId: "ws-unlocked", cwd: rootDir }),
      metadata: { multiRepoRole: "planning-readonly" },
      labels: {
        "context-handoff.from-agent": "ag-plan-unlocked",
        "multiRepo.role": "planning-readonly",
      },
    },
    mockPaseo,
  );
  assert.ok(succRes);
  assert.match((succRes.appendSystemPrompt ?? []).join("\n"), /\[Multi-Repo Ready\]/);
  const spawnTool = succRes.tools.find((tool) => tool.name === "multi_repo_spawn_service_agent")!;
  const callRes = await dispatchAgentTool(
    spawnTool,
    { repoAlias: "svc-a", title: "test", prompt: "hi" },
    {
      agent: {
        id: "ag-plan-succ",
        workspaceId: "ws-unlocked",
        cwd: rootDir,
        provider: "codex/gpt-5.4",
        metadata: { multiRepoRole: "planning-readonly" },
        labels: { "context-handoff.from-agent": "ag-plan-unlocked", "multiRepo.role": "planning-readonly" },
      } as unknown as PluginHookAgent,
      paseo: mockPaseo,
      signal: new AbortController().signal,
    },
  );
  assert.equal(callRes.schemaRejected, false);
  assert.doesNotMatch(callRes.result.text ?? "", /PLANNING_READONLY_FORBIDDEN/);

  // 3. 对照负例：未解锁 proposal_ready 会话仍被锁定为只读规划护栏
  index.set("ws-locked", {
    ...unlockedMeta,
    planningPhase: "proposal_ready",
    planningSession: { agentId: "ag-plan-locked", status: "active" },
    devLeadSession: undefined,
  });
  const lockedRes = await hook(
    {
      ...makeBaseOpenRequest({ agentId: "ag-plan-locked", workspaceId: "ws-locked", cwd: rootDir }),
      metadata: { multiRepoRole: "planning-readonly" },
      labels: { "multiRepo.role": "planning-readonly" },
    },
    mockPaseo,
  );
  assert.ok(lockedRes);
  assert.match((lockedRes.appendSystemPrompt ?? []).join("\n"), /\[Multi-Repo Planning\]/);
  assert.equal(lockedRes.env?.PASEO_MULTI_REPO_ROLE, "planning-readonly");

  // 4. planningSession.agentId 缺失但 devLeadSession.agentId 存在时仍权威放行（CR P1-1 纵深兜底）
  index.set("ws-unlocked-devlead-only", {
    ...unlockedMeta,
    planningSession: { status: "unlocked" },
    devLeadSession: { agentId: "ag-devlead-only", status: "active", createdAt: "2026-12-21T10:00:00.000Z" },
  });
  const devLeadOnlyRes = await hook(
    {
      ...makeBaseOpenRequest({ agentId: "ag-devlead-only", workspaceId: "ws-unlocked-devlead-only", cwd: rootDir }),
      metadata: { multiRepoRole: "planning-readonly" },
      labels: { "multiRepo.role": "planning-readonly" },
    },
    mockPaseo,
  );
  assert.ok(devLeadOnlyRes);
  assert.equal(devLeadOnlyRes.env?.PASEO_MULTI_REPO_ROLE, "lead");
  assert.match((devLeadOnlyRes.appendSystemPrompt ?? []).join("\n"), /\[Multi-Repo Ready\]/);

  // 5. CR P2-1：已解锁会话若 cwd 位于子仓目录，open 期不得误授 Lead 工具（应落入 Worker 判定）
  const subRepoDir = path.join(rootDir, "svc-sub");
  await fs.mkdir(subRepoDir, { recursive: true });
  index.set("ws-unlocked-subrepo", {
    ...unlockedMeta,
    repos: [
      {
        id: "repo-sub-1",
        projectId: "proj-sub-1",
        alias: "svc-sub",
        repoRoot: subRepoDir,
        worktreePath: subRepoDir,
        baseBranch: "main",
        branch: "feat/sub",
      },
    ],
  });
  const subRepoRes = await hook(
    {
      ...makeBaseOpenRequest({ agentId: "ag-plan-unlocked", workspaceId: "ws-unlocked-subrepo", cwd: subRepoDir }),
      metadata: { multiRepoRole: "planning-readonly" },
      labels: { "multiRepo.role": "planning-readonly" },
    },
    mockPaseo,
  );
  assert.ok(subRepoRes);
  assert.equal(subRepoRes.env?.PASEO_MULTI_REPO_ROLE, "service-worker");
  assert.equal(subRepoRes.tools.some((tool) => tool.name === "multi_repo_spawn_service_agent"), false);
});

test("agent-bridge: 归档标记工作区取消归档后在 isWarmed=true 下通过 bounded refresh 自愈索引，普通单仓 0ms 短路", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mr-unarchive-heal-"));
  const realSandbox = await fs.realpath(sandbox);
  t.after(async () => {
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const rootDir = path.join(realSandbox, "archived-ws");
  const singleDir = path.join(realSandbox, "single-ws");
  await fs.mkdir(rootDir, { recursive: true });
  await fs.mkdir(singleDir, { recursive: true });

  const archivedMeta: MultiRepoMeta = MultiRepoMetaSchema.parse({
    version: 1,
    kind: "multi-repo",
    slug: "archived-ws",
    rootDir,
    repos: [],
  });

  const index = new MultiRepoIndex();
  index.set("ws-reopened", archivedMeta);
  index.replaceFromScan([{ workspaceId: "ws-reopened", meta: archivedMeta }], 0);
  assert.equal(index.isWarmed, true);

  // 模拟归档清理移除索引并登记 archivedIds，同时保持 index.isWarmed === true
  index.markArchived("ws-reopened");
  assert.equal(index.get("ws-reopened"), undefined);
  assert.equal(index.wasArchived("ws-reopened"), true);

  let reopenedRefreshCalls = 0;
  let singleRefreshCalls = 0;
  const mockPaseo = {
    workspaces: {
      ref(id: string) {
        if (id === "ws-reopened") {
          return {
            id,
            directory: rootDir,
            metadata: {},
            async refresh() {
              reopenedRefreshCalls += 1;
              return { id, directory: rootDir, metadata: { multiRepo: archivedMeta } };
            },
          };
        }
        return {
          id,
          directory: singleDir,
          metadata: {},
          async refresh() {
            singleRefreshCalls += 1;
            return { id, directory: singleDir, metadata: {} };
          },
        };
      },
    },
  } as unknown as PaseoApi;

  const hook = createAgentOpenBeforeHandler(index);

  // 1. 普通未归档单仓在 index.isWarmed === true 时必须 0ms 短路，不调用 handle.refresh()
  const singleRes = await hook(
    makeBaseOpenRequest({ agentId: "ag-single", workspaceId: "ws-normal-single", cwd: singleDir }),
    mockPaseo,
  );
  assert.equal(singleRes, undefined);
  assert.equal(singleRefreshCalls, 0);

  // 2. 曾归档工作区取消归档后，即使 index.isWarmed === true 仍会走有界 refresh 恢复索引并清除 archived 标记
  const reopenedRes = await hook(
    makeBaseOpenRequest({ agentId: "ag-reopened", workspaceId: "ws-reopened", cwd: rootDir }),
    mockPaseo,
  );
  assert.ok(reopenedRes);
  assert.equal(reopenedRefreshCalls, 1);
  assert.equal(reopenedRes.env?.PASEO_MULTI_REPO_ROLE, "lead");
  assert.equal(index.get("ws-reopened")?.slug, "archived-ws");
  assert.equal(index.wasArchived("ws-reopened"), false);

  // 3. 索引恢复后再次进入走 O(1) 缓存命中，不再重复调用 refresh
  const reopenedAgain = await hook(
    makeBaseOpenRequest({ agentId: "ag-reopened-2", workspaceId: "ws-reopened", cwd: rootDir }),
    mockPaseo,
  );
  assert.ok(reopenedAgain);
  assert.equal(reopenedRefreshCalls, 1);
});
