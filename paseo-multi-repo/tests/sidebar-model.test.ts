import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAgentForest,
  collectParentAgentIds,
  formatSubSessionCaption,
  matchAgentRepoAlias,
  matchesSearchFilter,
  normalizeFsPath,
  resolveCurrentHostId,
  splitMultiAndSingleWorkspaces,
  toHostScopedKey,
  type AgentLike,
  type WorkspaceLike,
} from "../client/sidebar/sidebar-model";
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
