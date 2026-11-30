import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAgentForest,
  // 新增导入：覆盖统一列表、repo 新建会话入参及子会话跨工作区归属单测
  buildRepoSessionCreateOptions,
  buildUnifiedSidebarModel,
  collectParentAgentIds,
  formatSubSessionCaption,
  groupAgentsByWorkspace,
  matchAgentRepoAlias,
  matchesSearchFilter,
  normalizeFsPath,
  resolveCurrentHostId,
  resolveDefaultProviderModel,
  // 新增导入：覆盖 P1-2 归档门禁与 P1-4 1-repo 聚合能力回归单测
  resolveWorkspaceArchiveDecision,
  resolveWorkspaceCapabilities,
  splitMultiAndSingleWorkspaces,
  toHostScopedKey,
  type AgentLike,
  type GitProjectResolution,
  type WorkspaceLike,
} from "../client/sidebar/sidebar-model";
import {
  clearGitProjectCacheForTest,
  parseGitCommonDirRepoName,
  resolveGitProjects,
} from "../server/git-exec";
import type { MultiRepoMeta } from "../shared/schema";

function makeWorkspace(overrides: Partial<WorkspaceLike> & { id: string }): WorkspaceLike {
  return {
    hostId: "host-1",
    projectId: "proj-1",
    projectDisplayName: "Proj One",
    projectRootPath: "/repos/proj-1",
    directory: "/repos/proj-1",
    kind: "checkout",
    name: overrides.id,
    title: null,
    branch: "main",
    indicator: "done",
    diffStat: null,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentLike> & { id: string }): AgentLike {
  return {
    hostId: "host-1",
    workspaceId: "ws-1",
    provider: "claude",
    status: "idle",
    title: null,
    cwd: "/repos/proj-1",
    parentAgent: null,
    parentAgentId: null,
    ...overrides,
  };
}

function makeMeta(slug: string): MultiRepoMeta {
  return {
    version: 1,
    kind: "multi-repo",
    slug,
    rootDir: `/multi/${slug}`,
    repos: [
      {
        id: "r-api",
        projectId: "p-api",
        alias: "api",
        repoRoot: "/src/api",
        worktreePath: `/multi/${slug}/api`,
        baseBranch: "main",
        branch: `feat/${slug}`,
      },
      {
        id: "r-api-v2",
        projectId: "p-api-v2",
        alias: "api-v2",
        repoRoot: "/src/api-v2",
        worktreePath: `/multi/${slug}/api-v2`,
        baseBranch: "main",
        branch: `feat/${slug}`,
      },
    ],
    reviewedHashes: {},
  };
}

test("splitMultiAndSingleWorkspaces: 无遗漏拆分为多项目工作区与按 projectId 分组的单仓工作区", () => {
  const wsMulti = makeWorkspace({ id: "ws-multi", projectId: "proj-multi", title: "Order Redesign" });
  const wsA1 = makeWorkspace({
    id: "ws-a1",
    projectId: "proj-a",
    projectDisplayName: "Service A",
    projectRootPath: "/src/service-a",
  });
  const wsA2 = makeWorkspace({
    id: "ws-a2",
    projectId: "proj-a",
    projectDisplayName: "Service A",
    projectRootPath: "/src/service-a",
    kind: "worktree",
    name: "exotic-jaguar",
  });
  const wsB1 = makeWorkspace({
    id: "ws-b1",
    projectId: "proj-b",
    projectDisplayName: "Service B",
    projectRootPath: "/src/service-b",
  });

  const meta = makeMeta("order-redesign");
  const scopedMultiKey = toHostScopedKey("host-1", "ws-multi");
  const multiMap = new Map<string, MultiRepoMeta>([[scopedMultiKey, meta]]);

  const res = splitMultiAndSingleWorkspaces([wsMulti, wsA1, wsB1, wsA2], multiMap);
  assert.equal(res.multiWorkspaces.length, 1);
  assert.equal(res.multiWorkspaces[0]!.workspace.id, "ws-multi");
  assert.equal(res.multiWorkspaces[0]!.meta.slug, "order-redesign");

  assert.equal(res.singleWorkspaces.length, 3);
  assert.equal(res.singleGroups.length, 2);
  assert.equal(res.singleGroups[0]!.projectId, "proj-a");
  assert.deepEqual(
    res.singleGroups[0]!.workspaces.map((w) => w.id),
    ["ws-a1", "ws-a2"],
  );
  assert.equal(res.singleGroups[1]!.projectId, "proj-b");
  assert.deepEqual(
    res.singleGroups[1]!.workspaces.map((w) => w.id),
    ["ws-b1"],
  );

  // 同时支持 Record 形式的 multiRepoMap，且严禁裸 ID 回退
  const resFromRecord = splitMultiAndSingleWorkspaces([wsMulti, wsA1], { [scopedMultiKey]: meta });
  assert.equal(resFromRecord.multiWorkspaces.length, 1);
  assert.equal(resFromRecord.singleGroups.length, 1);

  const resBareKeyIgnored = splitMultiAndSingleWorkspaces([wsMulti], { "ws-multi": meta });
  assert.equal(resBareKeyIgnored.multiWorkspaces.length, 0);
  assert.equal(resBareKeyIgnored.singleWorkspaces.length, 1);
});

test("buildAgentForest: 兼容多层嵌套父子会话树、计数统计与断环保护", () => {
  const lead = makeAgent({ id: "lead", status: "idle", title: "Lead" });
  const fe = makeAgent({
    id: "fe",
    status: "idle",
    parentAgent: { id: "lead" },
    title: "FE Worker",
  });
  const feSub1 = makeAgent({
    id: "fe-sub-1",
    status: "running",
    parentAgent: { id: "fe" },
    title: "FE Sub 1",
  });
  const feSub2 = makeAgent({
    id: "fe-sub-2",
    status: "initializing",
    parentAgentId: "fe",
    title: "FE Sub 2",
  });
  const rd = makeAgent({
    id: "rd",
    status: "idle",
    parentAgent: { id: "lead" },
    title: "RD Worker",
  });
  // 孤儿节点（父会话已被归档/不在列表中）自动提升为根节点
  const orphan = makeAgent({
    id: "orphan",
    status: "running",
    parentAgent: { id: "archived-parent" },
  });

  const forest = buildAgentForest([lead, fe, feSub1, feSub2, rd, orphan]);
  assert.equal(forest.length, 2);

  const leadNode = forest[0]!;
  assert.equal(leadNode.key, toHostScopedKey("host-1", "lead"));
  assert.equal(leadNode.descendantCount, 4);
  assert.equal(leadNode.runningDescendantCount, 2);
  assert.equal(leadNode.children.length, 2);

  const feNode = leadNode.children[0]!;
  assert.equal(feNode.key, toHostScopedKey("host-1", "fe"));
  assert.equal(feNode.descendantCount, 2);
  assert.equal(feNode.runningDescendantCount, 2);

  assert.deepEqual(collectParentAgentIds(forest), [
    toHostScopedKey("host-1", "lead"),
    toHostScopedKey("host-1", "fe"),
  ]);

  // 互环场景不得死循环，且保留全部节点
  const cycA = makeAgent({ id: "cyc-a", parentAgent: { id: "cyc-b" } });
  const cycB = makeAgent({ id: "cyc-b", parentAgent: { id: "cyc-a" } });
  const cycForest = buildAgentForest([cycA, cycB]);
  assert.equal(cycForest.length, 1);
  assert.equal(cycForest[0]!.descendantCount, 1);
});

test("formatSubSessionCaption: 覆盖折叠/展开与运行中/空闲 4 种状态", () => {
  assert.equal(
    formatSubSessionCaption({ total: 3, running: 1, expanded: false }),
    "运行中的下级会话：1 · 已折叠：3",
  );
  assert.equal(
    formatSubSessionCaption({ total: 2, running: 0, expanded: false }),
    "已折叠下级会话：2",
  );
  assert.equal(
    formatSubSessionCaption({ total: 3, running: 2, expanded: true }),
    "运行中的下级会话：2",
  );
  assert.equal(
    formatSubSessionCaption({ total: 2, running: 0, expanded: true }),
    "下级会话：2",
  );
  assert.equal(
    formatSubSessionCaption({ total: 0, running: 0, expanded: false }),
    "",
  );
});

test("matchAgentRepoAlias: S1-cli 优先 metadata/labels 并校验合法性，再回退 cwd 边界匹配", () => {
  const repos = makeMeta("demo").repos;

  assert.equal(normalizeFsPath("/multi/demo/api/./src/../"), "/multi/demo/api");

  // 精确命中子仓根目录
  assert.equal(matchAgentRepoAlias("/multi/demo/api", repos), "api");
  // 子仓深层子目录（含反斜杠、末尾斜杠、.. 片段）
  assert.equal(matchAgentRepoAlias("\\multi\\demo\\api\\src\\routes\\", repos), "api");
  // 目录边界防误匹配：api-v2 不得误匹配 api
  assert.equal(matchAgentRepoAlias("/multi/demo/api-v2", repos), "api-v2");
  assert.equal(matchAgentRepoAlias("/multi/demo/api-v2/index.ts", repos), "api-v2");
  assert.equal(
    matchAgentRepoAlias("/multi/demo/api-extra", [
      { alias: "api", worktreePath: "/multi/demo/api" },
    ]),
    null,
  );
  // 主控处于聚合父目录时返回 null
  assert.equal(matchAgentRepoAlias("/multi/demo", repos), null);
  assert.equal(matchAgentRepoAlias("", repos), null);
  assert.equal(matchAgentRepoAlias(null, repos), null);

  // S1-cli: cwd === rootDir 时优先命中 metadata.multiRepoRepoAlias
  assert.equal(
    matchAgentRepoAlias(
      {
        cwd: "/multi/demo",
        metadata: { multiRepoRepoAlias: "api" },
        labels: { "paseo.multi-repo.repo-alias": "api-v2" },
      },
      repos,
    ),
    "api",
  );
  // S1-cli: 无 metadata 时读取 labels["paseo.multi-repo.repo-alias"]
  assert.equal(
    matchAgentRepoAlias(
      {
        cwd: "/multi/demo",
        labels: { "paseo.multi-repo.repo-alias": "api-v2" },
      },
      repos,
    ),
    "api-v2",
  );
  // S1-cli: 非法 alias 拒绝，回退合法 label 或 cwd，若 cwd === rootDir 则返回 null
  assert.equal(
    matchAgentRepoAlias(
      {
        cwd: "/multi/demo",
        metadata: { multiRepoRepoAlias: "unknown-repo" },
        labels: { "paseo.multi-repo.repo-alias": "api-v2" },
      },
      repos,
    ),
    "api-v2",
  );
  assert.equal(
    matchAgentRepoAlias(
      {
        cwd: "/multi/demo",
        metadata: { multiRepoRepoAlias: "rogue" },
        labels: { "paseo.multi-repo.repo-alias": "also-rogue" },
      },
      repos,
    ),
    null,
  );
  assert.equal(
    matchAgentRepoAlias(
      {
        cwd: "/multi/demo/api",
        metadata: { multiRepoRepoAlias: "rogue" },
      },
      repos,
    ),
    "api",
  );
});

test("resolveCurrentHostId & S6 双 Host 同裸 ID（wks_1 / proj_1 / ag_1）严格隔离", () => {
  assert.equal(
    resolveCurrentHostId({
      selfServerId: "host-a",
      hosts: [{ serverId: "host-a" }, { serverId: "host-b" }],
    }),
    "host-a",
  );
  assert.equal(
    resolveCurrentHostId({
      selfServerId: null,
      hosts: [{ serverId: "host-only" }],
    }),
    "host-only",
  );
  // 多 Host 且 selfServerId 未知时 fail-closed 返回 null
  assert.equal(
    resolveCurrentHostId({
      selfServerId: null,
      hosts: [{ serverId: "host-a" }, { serverId: "host-b" }],
    }),
    null,
  );
  assert.equal(resolveCurrentHostId({ selfServerId: null, hosts: [] }), null);

  // Host A 与 Host B 拥有相同裸 ID: wks_1 / proj_1 / ag_1
  const metaA = makeMeta("alpha");
  const wsHostA = makeWorkspace({
    id: "wks_1",
    hostId: "host-a",
    projectId: "proj_1",
    projectDisplayName: "Project A",
  });
  const wsHostB = makeWorkspace({
    id: "wks_1",
    hostId: "host-b",
    projectId: "proj_1",
    projectDisplayName: "Project B",
  });
  const wsSingleA = makeWorkspace({
    id: "wks_single",
    hostId: "host-a",
    projectId: "proj_1",
    projectDisplayName: "Project A",
  });

  // multiRepoMap 仅登记 host-a:wks_1，host-b:wks_1 绝不误识别为多仓
  const split = splitMultiAndSingleWorkspaces(
    [wsHostA, wsHostB, wsSingleA],
    new Map([[toHostScopedKey("host-a", "wks_1"), metaA]]),
  );
  assert.equal(split.multiWorkspaces.length, 1);
  assert.equal(split.multiWorkspaces[0]!.workspace.hostId, "host-a");
  assert.equal(split.singleWorkspaces.length, 2);
  assert.equal(split.singleGroups.length, 2);
  assert.notEqual(split.singleGroups[0]!.projectKey, split.singleGroups[1]!.projectKey);

  // buildAgentForest 隔离同裸 ID 父子会话，绝不跨 Host 挂载
  const agA1 = makeAgent({ id: "ag_1", hostId: "host-a", workspaceId: "wks_1", title: "A1" });
  const agA2 = makeAgent({
    id: "ag_2",
    hostId: "host-a",
    workspaceId: "wks_1",
    parentAgentId: "ag_1",
    title: "A2",
  });
  const agB1 = makeAgent({ id: "ag_1", hostId: "host-b", workspaceId: "wks_1", title: "B1" });
  const agBCross = makeAgent({
    id: "ag_cross",
    hostId: "host-b",
    workspaceId: "wks_1",
    parentAgentId: "ag_2", // ag_2 仅存在于 host-a，host-b 不可挂载到 host-a 的 ag_2
    title: "B Cross",
  });

  const forest = buildAgentForest([agA1, agA2, agB1, agBCross]);
  assert.equal(forest.length, 3);
  assert.equal(forest[0]!.key, toHostScopedKey("host-a", "ag_1"));
  assert.equal(forest[0]!.children.length, 1);
  assert.equal(forest[0]!.children[0]!.key, toHostScopedKey("host-a", "ag_2"));
  assert.equal(forest[1]!.key, toHostScopedKey("host-b", "ag_1"));
  assert.equal(forest[1]!.children.length, 0);
  assert.equal(forest[2]!.key, toHostScopedKey("host-b", "ag_cross"));
});

test("matchesSearchFilter: 关键词大小写不敏感匹配", () => {
  assert.equal(matchesSearchFilter("", ["anything"]), true);
  assert.equal(matchesSearchFilter("API", ["Order", "svc-api", "main"]), true);
  assert.equal(matchesSearchFilter("payment", ["Order", "svc-api", "main"]), false);
});

test("groupAgentsByWorkspace: 按 workspaceId -> parentAgent -> labels -> cwd 精准归属子会话", () => {
  const wsMulti = makeWorkspace({
    id: "ws-multi",
    directory: "/multi/order",
    projectRootPath: "/multi/order",
  });
  const wsSingle = makeWorkspace({
    id: "ws-single",
    directory: "/src/single",
    projectRootPath: "/src/single",
  });
  const metaMulti = makeMeta("order");
  const multiMap = new Map<string, MultiRepoMeta>([[toHostScopedKey("host-1", "ws-multi"), metaMulti]]);

  // 1. 直属 workspaceId
  const agDirect = makeAgent({ id: "ag-direct", workspaceId: "ws-multi", cwd: "/tmp/other" });
  // 2. 子会话跨 workspaceId，通过 parentAgentId 继承父会话归属
  const agChild = makeAgent({
    id: "ag-child",
    workspaceId: "unknown-ws",
    parentAgentId: "ag-direct",
    cwd: "/tmp/elsewhere",
  });
  // 3. 孙会话通过 parentAgent 对象继承链归属
  const agGrandChild = makeAgent({
    id: "ag-grand",
    workspaceId: "",
    parentAgent: { id: "ag-child" },
    cwd: "/tmp/elsewhere",
  });
  // 4. labels["paseo.multi-repo.workspace-id"] 提示归属
  const agLabel = makeAgent({
    id: "ag-label",
    workspaceId: "other-ws",
    cwd: "/tmp/unrelated",
    labels: { "paseo.multi-repo.workspace-id": "ws-multi" },
  });
  // 5. cwd 最长目录前缀归属到子仓 worktreePath（/multi/order/api-v2）
  const agCwd = makeAgent({
    id: "ag-cwd",
    workspaceId: "other-ws",
    cwd: "/multi/order/api-v2/src",
  });
  // 6. 无法匹配任何工作区及路径的游离会话被安全忽略，不误归属
  const agOrphan = makeAgent({
    id: "ag-orphan",
    workspaceId: "unknown-ws",
    cwd: "/tmp/nowhere",
  });

  const grouped = groupAgentsByWorkspace(
    [wsMulti, wsSingle],
    multiMap,
    [agDirect, agChild, agGrandChild, agLabel, agCwd, agOrphan],
  );
  const multiAgents = grouped.get(toHostScopedKey("host-1", "ws-multi")) ?? [];
  assert.deepEqual(
    multiAgents.map((a) => a.id),
    ["ag-direct", "ag-child", "ag-grand", "ag-label", "ag-cwd"],
  );
  assert.equal(grouped.get(toHostScopedKey("host-1", "ws-single")), undefined);
});

test("buildUnifiedSidebarModel: 统一列表（单仓特例/多仓标记）与空工作区保留/隐藏规则（决策 C）", () => {
  // 无目录自由对话 .paseo-chat：仅在存在会话时进入 chatEntries
  const wsChatEmpty = makeWorkspace({
    id: "ws-chat-empty",
    projectId: "proj-chat",
    projectDisplayName: "Chat",
    projectRootPath: "/Users/me/.paseo-chat",
    directory: "/Users/me/.paseo-chat",
  });
  const wsChatActive = makeWorkspace({
    id: "ws-chat-active",
    projectId: "proj-chat-2",
    projectDisplayName: "Chat 2",
    projectRootPath: "/Users/me/.paseo-chat",
    directory: "/Users/me/.paseo-chat",
  });
  // Bots 固定项：即便 0 会话也始终保留在 botsEntries
  const wsBotsEmpty = makeWorkspace({
    id: "ws-bots-empty",
    projectId: "proj-bots",
    projectDisplayName: "Bots",
    projectRootPath: "/Users/me/.paseo/plugins/paseo-bots/shared/Bots",
    directory: "/Users/me/.paseo/plugins/paseo-bots/shared/Bots",
    kind: "directory",
  });
  // 多仓工作区（>=2 repos）：0 会话也保留可见，且 isMultiRepo === true
  const wsMultiEmpty = makeWorkspace({
    id: "ws-multi-empty",
    projectId: "proj-m",
    projectRootPath: "/multi/empty-multi",
    directory: "/multi/empty-multi",
    title: "Empty Multi",
  });
  // 单仓特例（meta !== null 但仅 1 repo）：0 会话因 meta !== null 保留可见，但 isMultiRepo === false
  const wsMetaSingleRepo = makeWorkspace({
    id: "ws-meta-one",
    projectId: "proj-one",
    projectRootPath: "/multi/one-repo",
    directory: "/multi/one-repo",
    title: "One Repo Meta",
  });
  // 普通单仓（meta === null）：0 会话默认隐藏；active 时保留；有会话时保留
  const wsSingleEmptyHidden = makeWorkspace({
    id: "ws-single-hidden",
    projectId: "proj-s1",
    projectRootPath: "/src/s1",
    directory: "/src/s1",
    title: "Hidden Single",
  });
  const wsSingleEmptyActive = makeWorkspace({
    id: "ws-single-active",
    projectId: "proj-s2",
    projectRootPath: "/src/s2",
    directory: "/src/s2",
    title: "Active Single",
  });
  const wsSingleWithAgent = makeWorkspace({
    id: "ws-single-busy",
    projectId: "proj-s3",
    projectRootPath: "/src/s3",
    directory: "/src/s3",
    title: "Busy Single",
  });

  const multiMeta = makeMeta("empty-multi");
  const oneRepoMeta: MultiRepoMeta = {
    version: 1,
    kind: "multi-repo",
    slug: "one-repo",
    rootDir: "/multi/one-repo",
    repos: [multiMeta.repos[0]!],
    reviewedHashes: {},
  };
  const multiMap = new Map<string, MultiRepoMeta>([
    [toHostScopedKey("host-1", "ws-multi-empty"), multiMeta],
    [toHostScopedKey("host-1", "ws-meta-one"), oneRepoMeta],
  ]);

  const chatAgent = makeAgent({ id: "ag-chat", workspaceId: "ws-chat-active", title: "Hi" });
  const singleAgent = makeAgent({ id: "ag-s3", workspaceId: "ws-single-busy", title: "Work" });

  const model = buildUnifiedSidebarModel({
    workspaces: [
      wsChatEmpty,
      wsChatActive,
      wsBotsEmpty,
      wsMultiEmpty,
      wsMetaSingleRepo,
      wsSingleEmptyHidden,
      wsSingleEmptyActive,
      wsSingleWithAgent,
    ],
    multiRepoMap: multiMap,
    agents: [chatAgent, singleAgent],
    ownChatDir: "/Users/me/.paseo-chat",
    activeWorkspaceKey: toHostScopedKey("host-1", "ws-single-active"),
  });

  // .paseo-chat 仅保留有会话的工作区
  assert.deepEqual(
    model.chatEntries.map((e) => e.workspace.id),
    ["ws-chat-active"],
  );
  // Bots 固定项即使 0 会话也始终保留
  assert.deepEqual(
    model.botsEntries.map((e) => e.workspace.id),
    ["ws-bots-empty"],
  );
  // 统一工作区列表：多仓空留、单仓特例留、单仓 active 留、单仓有会话留，仅隐藏非 active 空单仓
  assert.deepEqual(
    model.workspaceEntries.map((e) => ({ id: e.workspace.id, isMultiRepo: e.isMultiRepo })),
    [
      { id: "ws-multi-empty", isMultiRepo: true },
      { id: "ws-meta-one", isMultiRepo: false },
      { id: "ws-single-active", isMultiRepo: false },
      { id: "ws-single-busy", isMultiRepo: false },
    ],
  );
  assert.equal(model.hiddenEmptyCount, 1);
});

test("buildRepoSessionCreateOptions: 构造子仓直连新建会话标准化入参", () => {
  const repo = { id: "r-api", alias: "api", worktreePath: "/multi/order/api" };

  // 未传 title 时默认使用 `[alias] 会话`
  const defaultOpts = buildRepoSessionCreateOptions({
    workspaceId: "ws-order",
    repo,
    providerModel: "anthropic/claude-sonnet",
  });
  assert.deepEqual(defaultOpts, {
    config: { provider: "anthropic/claude-sonnet" },
    cwd: "/multi/order/api",
    workspaceId: "ws-order",
    title: "[api] 会话",
    metadata: {
      multiRepoRole: "service-worker",
      multiRepoWorkspaceId: "ws-order",
      multiRepoRepoId: "r-api",
      multiRepoRepoAlias: "api",
      multiRepoWorktreePath: "/multi/order/api",
    },
    labels: {
      "paseo.multi-repo.role": "service-worker",
      "paseo.multi-repo.workspace-id": "ws-order",
      "paseo.multi-repo.repo-id": "r-api",
      "paseo.multi-repo.repo-alias": "api",
    },
  });

  // 传入普通 title 时自动加 `[alias] ` 前缀；已有前缀时不重复拼接
  const customOpts = buildRepoSessionCreateOptions({
    workspaceId: "ws-order",
    repo,
    providerModel: "openai/gpt-5",
    title: "修复鉴权",
  });
  assert.equal(customOpts.title, "[api] 修复鉴权");

  const prefixedOpts = buildRepoSessionCreateOptions({
    workspaceId: "ws-order",
    repo,
    providerModel: "openai/gpt-5",
    title: "[api] 已有前缀",
  });
  assert.equal(prefixedOpts.title, "[api] 已有前缀");
});

test("resolveDefaultProviderModel: snapshot models 为空但 provider 可用时按需拉取模型", async () => {
  const listModelsCalls: string[] = []; // 记录按需拉取顺序，验证跳过不可用 Provider
  const result = await resolveDefaultProviderModel(
    {
      providers: {
        // 模拟 daemon 惰性发现阶段：snapshot 立即返回 loading 且 models 为空
        async snapshot() {
          return {
            entries: [
              { provider: "unavailable-p", status: "loading", enabled: true },
              { provider: "custom-p", status: "loading", enabled: true, models: [] },
            ],
          };
        },
        // 模拟 listAvailable 预先标出第一个不可用、第二个可用
        async listAvailable() {
          return {
            providers: [
              { provider: "unavailable-p", available: false },
              { provider: "custom-p", available: true },
            ],
          };
        },
        // 模拟按需 listModels 返回可选模型列表且含默认项
        async listModels(provider) {
          listModelsCalls.push(provider);
          return {
            provider,
            models: [
              { id: "model-alpha", isSelectable: true },
              { id: "model-beta", isSelectable: true, isDefault: true },
            ],
          };
        },
      },
    },
    "/tmp/repo-a",
    [],
  );

  assert.deepEqual(listModelsCalls, ["custom-p"]);
  assert.equal(result, "custom-p/model-beta");
});

test("resolveDefaultProviderModel: 优先使用 entry.defaultModel、isDefault 模型及 config agentProfiles 偏好", async () => {
  // 场景 A：snapshot 条目 models 为空但直接携带 defaultModel 字段
  const fromEntryDefault = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [{ provider: "alpha", status: "ready", enabled: true, defaultModel: "alpha-fast" }],
          };
        },
      },
    },
    "/tmp/repo-a",
    [],
  );
  assert.equal(fromEntryDefault, "alpha/alpha-fast");

  // 场景 B：存在 ready 模型列表且带有 isDefault 标记，且应优先于仍处于 loading 的条目
  const fromModelIsDefault = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [
              { provider: "loading-p", status: "loading", enabled: true },
              {
                provider: "ready-p",
                status: "ready",
                enabled: true,
                models: [
                  { id: "first-model", isSelectable: true },
                  { id: "default-model", isSelectable: true, isDefault: true },
                ],
              },
            ],
          };
        },
      },
    },
    "/tmp/repo-b",
    [],
  );
  assert.equal(fromModelIsDefault, "ready-p/default-model");

  // 场景 C：daemon config.agentProfiles 配置了偏好 Provider 与模型时优先选用
  const fromConfigProfile = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [
              { provider: "first-p", status: "ready", enabled: true, models: [{ id: "m1" }] },
              { provider: "preferred-p", status: "loading", enabled: true },
            ],
          };
        },
      },
      config: {
        async get() {
          return {
            config: {
              agentProfiles: [{ provider: "preferred-p", model: "pref-m" }],
            },
          };
        },
      },
    },
    "/tmp/repo-c",
    [],
  );
  assert.equal(fromConfigProfile, "preferred-p/pref-m");
});

test("resolveDefaultProviderModel: 全部 provider disabled 时返回 null", async () => {
  let listModelsCalled = false; // 确认全部禁用时不会越权触发 listModels
  const result = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [
              { provider: "p1", status: "ready", enabled: false, defaultModel: "m1", models: [{ id: "m1" }] },
              { provider: "p2", status: "loading", enabled: false },
            ],
          };
        },
        async listAvailable() {
          return {
            providers: [{ provider: "p1", available: true }],
          };
        },
        async listModels() {
          listModelsCalled = true;
          return { models: [{ id: "m1" }] };
        },
      },
    },
    "/tmp/repo-disabled",
    [],
  );

  assert.equal(listModelsCalled, false);
  assert.equal(result, null);
});

// P1-3 回归 1：全部 Provider 禁用时，即使存在历史会话模型也必须返回 null
test("resolveDefaultProviderModel: 全禁用且存在历史会话时仍返回 null，禁用项仅作候选偏好", async () => {
  // 场景 A：全部禁用 + 历史会话 codex/old-model -> 返回 null（不可绕过 enabled=false）
  const allDisabledWithHistory = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [
              {
                provider: "codex",
                status: "ready",
                enabled: false,
                defaultModel: "old-model",
                models: [{ id: "old-model", isSelectable: true }],
              },
            ],
          };
        },
      },
    },
    "/tmp/repo-all-disabled-history",
    [{ provider: "codex/old-model" }], // 传入历史会话模型作为候选偏好
  );
  assert.equal(allDisabledWithHistory, null);

  // 场景 B：历史 Provider 已禁用但仍有另一已启用 Provider -> 跳过历史并选中已启用 Provider
  const fallbackToEnabled = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [
              { provider: "codex", status: "ready", enabled: false, models: [{ id: "old-model" }] },
              {
                provider: "claude",
                status: "ready",
                enabled: true,
                models: [{ id: "claude-sonnet", isSelectable: true, isDefault: true }],
              },
            ],
          };
        },
      },
    },
    "/tmp/repo-history-disabled-fallback",
    [{ provider: "codex/old-model" }], // 历史会话所属 Provider 已禁用
  );
  assert.equal(fallbackToEnabled, "claude/claude-sonnet");
});

// P1-3 回归 2：loading 条目即便被早期 listAvailable 过滤，仍须触发 waitForReady 并使用新快照选模型
test("resolveDefaultProviderModel: loading 条目不被早期快照过滤且 waitForReady 就绪后被选中", async () => {
  let waitForReadyCalled = 0; // 记录 waitForReady 实际调用次数，确保未因早期过滤提前退出
  const result = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [{ provider: "custom-p", status: "loading", enabled: true }], // 初始快照为启用且 loading
          };
        },
        async listAvailable() {
          return {
            providers: [{ provider: "custom-p", available: false }], // 模拟早期可用性探测返回假阴性 false
          };
        },
        async waitForReady() {
          waitForReadyCalled += 1; // 验证进入限时等待分支
          return {
            entries: [
              {
                provider: "custom-p",
                status: "ready",
                enabled: true,
                models: [
                  { id: "m-first", isSelectable: true },
                  { id: "m-ready", isSelectable: true, isDefault: true },
                ],
              },
            ],
          };
        },
      },
    },
    "/tmp/repo-loading-wait",
    [],
  );

  assert.equal(waitForReadyCalled, 1);
  assert.equal(result, "custom-p/m-ready");
});

// P1-2 回归：多仓元数据慢查询（pending）/ 失败（error）/ Host 未明时严禁走宿主原生 archive()
test("resolveWorkspaceArchiveDecision: 慢查询与失败时禁用归档，确认聚合后走弹窗", () => {
  // 慢查询（pending）且尚无 meta：必须禁用原生归档
  assert.deepEqual(
    resolveWorkspaceArchiveDecision({
      workspaceHostId: "host-1",
      currentHostId: "host-1",
      meta: null,
      queryStatus: "pending",
    }),
    { mode: "blocked", archiveDisabled: true, blockReason: "loading" },
  );

  // 查询失败（error）且尚无 meta：必须禁用原生归档，防止跳过子仓检查
  assert.deepEqual(
    resolveWorkspaceArchiveDecision({
      workspaceHostId: "host-1",
      currentHostId: "host-1",
      meta: null,
      queryStatus: "error",
    }),
    { mode: "blocked", archiveDisabled: true, blockReason: "error" },
  );

  // currentHostId 尚未解析（null）：fail-closed 禁用原生归档
  assert.deepEqual(
    resolveWorkspaceArchiveDecision({
      workspaceHostId: "host-1",
      currentHostId: null,
      meta: null,
      queryStatus: "pending",
    }),
    { mode: "blocked", archiveDisabled: true, blockReason: "host-unresolved" },
  );

  // 查询成功且确认无 meta：才允许走宿主原生单仓归档
  assert.deepEqual(
    resolveWorkspaceArchiveDecision({
      workspaceHostId: "host-1",
      currentHostId: "host-1",
      meta: null,
      queryStatus: "success",
    }),
    { mode: "single-native", archiveDisabled: false, blockReason: null },
  );
});

// P1-2 跨 Host 回归：本机查询无法确认远程工作区分类，缺少远程元数据时应禁用原生归档。
test("resolveWorkspaceArchiveDecision: 跨 Host 仅在明确识别聚合工作区时允许归档预检", () => { // 固定远程工作区的归档入口规则
  for (const queryStatus of ["pending", "error", "success"] as const) { // 覆盖本机查询的所有状态，包括成功
    assert.deepEqual( // 校验远程按钮禁用状态及点击拦截原因
      resolveWorkspaceArchiveDecision({ workspaceHostId: "host-2", currentHostId: "host-1", meta: null, queryStatus }), // 远程工作区缺少分类依据
      { mode: "blocked", archiveDisabled: true, blockReason: "remote-unverified" }, // 禁止跳过远程子仓检查
      `本机查询状态为 ${queryStatus} 时，远程工作区仍未经分类`, // 标记失败对应的本机查询状态
    ); // 完成当前查询状态的断言
  } // 本机查询状态不改变远程工作区的分类结论
  assert.deepEqual( // 校验已识别的远程聚合工作区保留安全归档入口
    resolveWorkspaceArchiveDecision({ workspaceHostId: "host-2", currentHostId: "host-1", meta: makeMeta("remote-agg"), queryStatus: "error" }), // 显式元数据优先于本机查询状态
    { mode: "multi-modal", archiveDisabled: false, blockReason: null }, // 归档前打开多仓预检弹窗
  ); // 完成远程聚合工作区的断言
}); // 结束跨 Host 归档回归用例

// P1-4 回归：含 .multi-repo.json 元数据的 1-repo 聚合工作区保持单仓外观但保留挂载/Diff 菜单与安全归档
test("resolveWorkspaceCapabilities: 1-repo 聚合工作区保持单仓外观但保留聚合菜单与安全归档", () => {
  const fullMeta = makeMeta("one-repo-agg");
  const oneRepoMeta: MultiRepoMeta = {
    ...fullMeta,
    repos: [fullMeta.repos[0]!], // 仅含 1 个子仓的聚合工作区元数据
  };
  const wsAggOne = makeWorkspace({
    id: "ws-agg-one",
    projectId: "proj-agg-one",
    projectRootPath: "/multi/one-repo-agg",
    directory: "/multi/one-repo-agg",
  });
  const wsPlainSingle = makeWorkspace({
    id: "ws-plain-single",
    projectId: "proj-plain",
    projectRootPath: "/src/plain",
    directory: "/src/plain",
  });

  const model = buildUnifiedSidebarModel({
    workspaces: [wsAggOne, wsPlainSingle],
    multiRepoMap: new Map([[toHostScopedKey("host-1", "ws-agg-one"), oneRepoMeta]]),
    agents: [makeAgent({ id: "ag-plain", workspaceId: "ws-plain-single" })],
  });

  const aggEntry = model.workspaceEntries.find((e) => e.workspace.id === "ws-agg-one")!;
  const plainEntry = model.workspaceEntries.find((e) => e.workspace.id === "ws-plain-single")!;

  // 外观保持单仓（isMultiRepo === false），但按 meta 保留聚合操作菜单与安全归档弹窗
  assert.deepEqual(resolveWorkspaceCapabilities(aggEntry), {
    showAggregateMenu: true,
    showMultiRepoVisual: false,
  });
  assert.equal(
    resolveWorkspaceArchiveDecision({
      workspaceHostId: wsAggOne.hostId,
      currentHostId: "host-1",
      meta: aggEntry.meta,
      queryStatus: "pending", // 即便触发后台重刷，只要已确认 meta 仍统一走聚合安全归档
    }).mode,
    "multi-modal",
  );

  // 普通单仓（meta === null）不显示聚合菜单
  assert.deepEqual(resolveWorkspaceCapabilities(plainEntry), {
    showAggregateMenu: false,
    showMultiRepoVisual: false,
  });
});

test("parseGitCommonDirRepoName: 支持普通 .git、裸仓、尾斜杠与非法路径兜底", () => {
  // 普通仓库 .git 目录：取父目录 basename
  assert.equal(
    parseGitCommonDirRepoName("/Users/didi/open_src/insurance-mcp-server/.git"),
    "insurance-mcp-server",
  );
  // 末尾带多斜杠：先去尾斜杠再取父目录 basename
  assert.equal(
    parseGitCommonDirRepoName("/Users/didi/open_src/insurance-mcp-server/.git///"),
    "insurance-mcp-server",
  );
  // 裸仓目录（以 .git 结尾）：去掉 .git 后缀取 basename
  assert.equal(parseGitCommonDirRepoName("/srv/git/order-center.git"), "order-center");
  assert.equal(parseGitCommonDirRepoName("/srv/git/order-center.git/"), "order-center");
  // 自定义 gitdir 目录：直接取 basename
  assert.equal(parseGitCommonDirRepoName("/tmp/custom-gitdir"), "custom-gitdir");
  // 空串、根目录与孤立 .git 返回 null
  assert.equal(parseGitCommonDirRepoName(""), null);
  assert.equal(parseGitCommonDirRepoName("/"), null);
  assert.equal(parseGitCommonDirRepoName("/.git"), null);
});

test("buildUnifiedSidebarModel: 同仓多 worktree 跨 projectId 合并为同一项目分组、非 git 回退目录名、空组隐藏与多仓同级共存", () => {
  // 同一 git 仓的两个 worktree，拥有不同 projectId 与随机 hash 展示名
  const wsGitMain = makeWorkspace({
    id: "ws-git-main",
    projectId: "proj-hash-1",
    projectDisplayName: "9f8e7d6c",
    projectRootPath: "/Users/didi/open_src/insurance-mcp-server",
    directory: "/Users/didi/open_src/insurance-mcp-server",
    title: "Main Checkout",
  });
  const wsGitWorktree = makeWorkspace({
    id: "ws-git-wt",
    projectId: "proj-hash-2",
    projectDisplayName: "exotic-jaguar",
    projectRootPath: "/Users/didi/.paseo/worktrees/1vvv5jth/exotic-jaguar",
    directory: "/Users/didi/.paseo/worktrees/1vvv5jth/exotic-jaguar",
    kind: "worktree",
    name: "exotic-jaguar",
    title: "Fix Regression",
  });

  // 多仓工作区（>=2 repos）：与单仓项目分组在统一列表同级共存
  const wsMulti = makeWorkspace({
    id: "ws-multi-coexist",
    projectId: "proj-multi",
    projectRootPath: "/multi/payment-stack",
    directory: "/multi/payment-stack",
    title: "Payment Stack",
  });

  // 确认非 git 目录（gitInfo === null / projectKind === "directory"）：展示工作区目录名
  const wsNonGit = makeWorkspace({
    id: "ws-non-git",
    projectId: "proj-non-git",
    projectDisplayName: "Fallback Hash Name",
    projectRootPath: "/Users/didi/scratch/notes-workspace",
    directory: "/Users/didi/scratch/notes-workspace",
    projectKind: "directory",
    title: "Notes",
  });

  // git 查询尚未返回（undefined）：临时回退 projectDisplayName || basenameOfPath(directory)
  const wsPendingGit = makeWorkspace({
    id: "ws-pending-git",
    projectId: "proj-pending",
    projectDisplayName: "Pending Repo Label",
    projectRootPath: "/Users/didi/code/pending-repo",
    directory: "/Users/didi/code/pending-repo",
    title: "Pending Work",
  });

  // 全为空的非 active 单仓工作区：所属项目分组在过滤后剩余 0 个工作区，整组隐藏
  const wsEmptyGroupA = makeWorkspace({
    id: "ws-empty-a",
    projectId: "proj-empty-group",
    projectDisplayName: "Should Hide Group",
    projectRootPath: "/Users/didi/code/empty-proj",
    directory: "/Users/didi/code/empty-proj",
    title: "Empty WS",
  });

  const multiMeta = makeMeta("payment-stack");
  const multiMap = new Map<string, MultiRepoMeta>([
    [toHostScopedKey("host-1", "ws-multi-coexist"), multiMeta],
  ]);

  const commonGitDir = "/Users/didi/open_src/insurance-mcp-server/.git";
  const gitProjectByScopedDir = new Map<string, GitProjectResolution | null>([
    [
      toHostScopedKey("host-1", wsGitMain.directory),
      { commonDir: commonGitDir, repoName: "insurance-mcp-server" },
    ],
    [
      toHostScopedKey("host-1", wsGitWorktree.directory),
      { commonDir: commonGitDir, repoName: "insurance-mcp-server" },
    ],
    [toHostScopedKey("host-1", wsNonGit.directory), null],
  ]);

  const model = buildUnifiedSidebarModel({
    workspaces: [wsGitMain, wsMulti, wsGitWorktree, wsNonGit, wsPendingGit, wsEmptyGroupA],
    multiRepoMap: multiMap,
    agents: [
      makeAgent({ id: "ag-m", workspaceId: "ws-git-main" }),
      makeAgent({ id: "ag-w", workspaceId: "ws-git-wt" }),
      makeAgent({ id: "ag-n", workspaceId: "ws-non-git" }),
      makeAgent({ id: "ag-p", workspaceId: "ws-pending-git" }),
    ],
    gitProjectByScopedDir,
  });

  // 验证统一列表自然顺序与同级共存：git项目分组 -> 多仓工作区 -> 非git项目分组 -> 待返回项目分组（全空分组已隐藏）
  assert.equal(model.unifiedItems.length, 4);
  assert.equal(model.hiddenEmptyCount, 1);

  const item0 = model.unifiedItems[0]!;
  assert.equal(item0.kind, "project-group");
  if (item0.kind === "project-group") {
    assert.equal(item0.groupKey, toHostScopedKey("host-1", `git:${commonGitDir}`));
    assert.equal(item0.displayName, "insurance-mcp-server");
    assert.equal(item0.projectId, "proj-hash-1"); // 保留组内首个可见工作区 projectId 供分组头 + 按钮使用
    assert.deepEqual(
      item0.entries.map((e) => e.workspace.id),
      ["ws-git-main", "ws-git-wt"],
    );
  }

  const item1 = model.unifiedItems[1]!;
  assert.equal(item1.kind, "multi-repo");
  if (item1.kind === "multi-repo") {
    assert.equal(item1.entry.workspace.id, "ws-multi-coexist");
    assert.equal(item1.entry.isMultiRepo, true);
  }

  const item2 = model.unifiedItems[2]!;
  assert.equal(item2.kind, "project-group");
  if (item2.kind === "project-group") {
    assert.equal(item2.groupKey, toHostScopedKey("host-1", "project:proj-non-git"));
    assert.equal(item2.displayName, "notes-workspace"); // 非 git 展示工作区目录名而非 hash/fallback 名
  }

  const item3 = model.unifiedItems[3]!;
  assert.equal(item3.kind, "project-group");
  if (item3.kind === "project-group") {
    assert.equal(item3.displayName, "Pending Repo Label"); // git 探测未返回时临时回退 projectDisplayName
  }
});

test("resolveGitProjects: 真实目录探测（git 仓返回 commonDir/repoName，非 git 与根目录返回 null）与缓存复用", async () => {
  const os = await import("node:os");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");

  clearGitProjectCacheForTest();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-resolve-git-"));
  const repoDir = path.join(tmpRoot, "real-service-repo");
  const nonGitDir = path.join(tmpRoot, "plain-folder");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });

  try {
    const res = await resolveGitProjects([repoDir, nonGitDir, "/", repoDir]); // 含重复与根目录
    assert.equal(Object.keys(res.projects).length, 3);
    assert.equal(res.projects[repoDir]?.repoName, "real-service-repo");
    assert.ok(res.projects[repoDir]?.commonDir.endsWith("/.git"));
    assert.equal(res.projects[nonGitDir], null);
    assert.equal(res.projects["/"], null);
  } finally {
    clearGitProjectCacheForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
