import assert from "node:assert/strict";
import fs from "node:fs"; // 改动原因：读取 MultiRepoSidebar.tsx 验证可见性门禁接入（BO-01）；业务背景：确保组件层使用路径白名单过滤后台工作区；影响范围：sidebar-model.test.ts
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path"; // 改动原因：构造侧栏组件源码路径（BO-01）；业务背景：跨工作目录定位 MultiRepoSidebar.tsx；影响范围：sidebar-model.test.ts
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  extractExternalWorkspaceBadges,
  isValidExternalWorkspacePanelId,
} from "../shared/schema";
import {
  buildAgentForest,
  buildAcyclicWorkspaceParentMap,
  // 新增导入：覆盖统一列表、repo 新建会话入参及子会话跨工作区归属单测
  buildRepoSessionCreateOptions,
  // 新增导入：覆盖聚合根新建会话入参构造（不附带任何子仓标签/metadata/前缀）
  buildWorkspaceRootSessionCreateOptions,
  buildUnifiedSidebarModel,
  collectActiveSelectionExpandedKeys,
  collectParentAgentIds,
  // 新增导入（MSG-001）：覆盖搜索三级临时展开计算纯函数单测
  collectSearchExpandedKeys,
  collectUnifiedSearchExpandedKeys,
  collectVisibleAgentRowIdentities,
  countNodeCombinedDescendants,
  // P1-3：新增导入覆盖聚合根标题子仓前缀冲突校验
  findConflictingWorkspaceRootTitleRepoAlias,
  // P1-2：新增导入覆盖三类模型（裸模型、同前缀、带其他命名空间斜杠）格式化校验
  formatDirectAgentRowTitle, // 改动原因：导入 BO-02 直属会话行标题格式化纯函数；业务背景：TDD 覆盖「Bot 名称 · 会话标题」与数据缺失兼容；影响范围：sidebar-model.test.ts
  formatProviderModelSelection,
  formatSubSessionCaption,
  groupAgentsByWorkspace,
  // 新增导入（MSG-001）：覆盖双仓歧义标题前缀判定与唯一归位分区模型单测
  hasAmbiguousMultiRepoTitlePrefix,
  // 改动原因：导入 BO-01 侧栏可见工作区过滤与 paseo-bots 托管路径校验函数；业务背景：TDD 覆盖真实 Bots 后台工作区放行与普通后台目录隔离；影响范围：sidebar-model.test.ts
  isAgentRowActive,
  isBotsProject,
  isPaseoBotsManagedPath,
  isVisibleSidebarWorkspace,
  matchAgentRepoAlias,
  matchesSearchFilter,
  normalizeFsPath,
  partitionMultiRepoAgents,
  resolveBotWorkspaceDisplayName, // 改动原因：导入 BO-02 Bot 工作区名称解析纯函数；业务背景：只认受管工作区非空 title，拒绝 slug/provider 回退；影响范围：sidebar-model.test.ts
  resolveCrossHostParentHint,
  resolveCurrentHostId,
  resolveDefaultProviderModel,
  resolveEffectiveSelectedAgentRow,
  resolveLiveHandoffTarget,
  resolveParentAgentId,
  resolveProjectGroupDisplayName,
  // 改动原因：新增导入 1-repo 容器分支与 Git 探测目录辅助函数；业务背景：覆盖 TC-MRS001-15 侧栏 1-repo 归组与真实分支单测；影响范围：sidebar-model.test.ts
  resolveSingleWorkspaceBranch,
  resolveSingleWorkspaceBranchLabel,
  resolveSingleWorkspaceGitProbeDir,
  resolveWorkspaceArchiveDecision,
  resolveWorkspaceCapabilities,
  resolveWorkspaceSourceLabel,
  resolveWorkspacePlanningBadge, // MRA-002：引入 C-1 规划状态徽标纯函数
  shouldShowPinnedChatSection, // 改动原因：导入 BO-02 固定自由对话区显隐判定纯函数；业务背景：无搜索时即便 0 条自由对话也保留独立入口；影响范围：sidebar-model.test.ts
  splitMultiAndSingleWorkspaces,
  toHostScopedKey,
  type AgentLike,
  type AgentTreeNode,
  type GitProjectResolution,
  type SidebarSortMode, // 改动原因：补充导入 SidebarSortMode 类型供 SSF-001 纯模型单测通过 tsc 校验；业务背景：消除 RED 单测缺导入编译错误；影响范围：tests/sidebar-model.test.ts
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

function makeMeta(slug: string, reposOverride?: MultiRepoMeta["repos"]): MultiRepoMeta { // 改动原因：支持可选覆盖 repos 夹具供跨仓/非字典序子仓单测复用；业务背景：修复 L2854 双参夹具调用；影响范围：tests/sidebar-model.test.ts
  return {
    version: 1,
    kind: "multi-repo",
    slug,
    rootDir: `/multi/${slug}`,
    repos: reposOverride ?? [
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
    serviceAuditLog: [], // 改动原因：适配 MRS-001 MultiRepoMetaSchema 新增 serviceAuditLog 字段；业务背景：makeMeta 侧边栏单测夹具需满足最新类型契约；影响范围：sidebar-model.test.ts 单元测试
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
    serviceAuditLog: [], // 改动原因：适配 MRS-001 MultiRepoMetaSchema 新增 serviceAuditLog 字段；业务背景：oneRepoMeta 单测夹具需满足最新类型契约；影响范围：sidebar-model.test.ts 单元测试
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

  // 改动原因：更新本机普通单仓归档路由断言为 single-modal；业务背景：单仓/worktree 归档统一收口至服务端预检与二次确认弹窗，不再直走原生无确认归档；影响范围：tests/sidebar-model.test.ts
  assert.deepEqual(
    resolveWorkspaceArchiveDecision({
      workspaceHostId: "host-1",
      currentHostId: "host-1",
      meta: null,
      queryStatus: "success",
    }),
    { mode: "single-modal", archiveDisabled: false, blockReason: null }, // 本机确认无聚合元数据后走单仓安全归档确认弹窗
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
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); // 改动原因：补充重试与间隔参数缓解 macOS 异步 git 子进程收尾导致的偶发 ENOTEMPTY（F3）；业务背景：保证 sidebar-model 单测清理稳定；影响范围：tests/sidebar-model.test.ts
  }
});

test("resolveGitProjects: 并发重叠目录合流、仅探测差集且全局峰值并发不超过 4", async () => {
  const os = await import("node:os");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");

  clearGitProjectCacheForTest();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-resolve-git-conc-"));
  const shimDir = path.join(tmpRoot, "shim-bin");
  const stateDir = path.join(tmpRoot, "stats");
  const lockDir = path.join(stateDir, "lock");
  const totalFile = path.join(stateDir, "total");
  const activeFile = path.join(stateDir, "active");
  const peakFile = path.join(stateDir, "peak");
  fs.mkdirSync(shimDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(totalFile, "0\n", "utf8");
  fs.writeFileSync(activeFile, "0\n", "utf8");
  fs.writeFileSync(peakFile, "0\n", "utf8");

  const realGitPath = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const repoDirs: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    const dir = path.join(tmpRoot, `svc-${String(i).padStart(2, "0")}`);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync(realGitPath, ["init"], { cwd: dir, stdio: "ignore" });
    repoDirs.push(dir);
  }

  // 构造原子计数的 git 包装脚本，验证真实子进程去重与全局并发上限 <= 4
  const shimGitPath = path.join(shimDir, "git");
  fs.writeFileSync(
    shimGitPath,
    [
      "#!/bin/sh",
      `LOCK=${JSON.stringify(lockDir)}`,
      `TOTAL=${JSON.stringify(totalFile)}`,
      `ACTIVE=${JSON.stringify(activeFile)}`,
      `PEAK=${JSON.stringify(peakFile)}`,
      `REAL_GIT=${JSON.stringify(realGitPath)}`,
      "acquire() { while ! mkdir \"$LOCK\" 2>/dev/null; do sleep 0.002; done; }",
      "release() { rmdir \"$LOCK\" 2>/dev/null || true; }",
      "acquire",
      "t=$(cat \"$TOTAL\"); t=$((t + 1)); printf '%s\\n' \"$t\" > \"$TOTAL\"",
      "a=$(cat \"$ACTIVE\"); a=$((a + 1)); printf '%s\\n' \"$a\" > \"$ACTIVE\"",
      "p=$(cat \"$PEAK\"); if [ \"$a\" -gt \"$p\" ]; then printf '%s\\n' \"$a\" > \"$PEAK\"; fi",
      "release",
      "sleep 0.04",
      "\"$REAL_GIT\" \"$@\"",
      "rc=$?",
      "acquire",
      "a=$(cat \"$ACTIVE\"); a=$((a - 1)); printf '%s\\n' \"$a\" > \"$ACTIVE\"",
      "release",
      "exit $rc",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );

  const prevPath = process.env.PATH ?? "";
  process.env.PATH = `${shimDir}${path.delimiter}${prevPath}`;
  try {
    // 并发三组重叠请求 + 中途增量请求（共 16 个唯一目录）
    const p1 = resolveGitProjects(repoDirs.slice(0, 10));
    const p2 = resolveGitProjects(repoDirs.slice(0, 12));
    const p3 = resolveGitProjects(repoDirs.slice(5, 15));
    const p4 = new Promise<Awaited<ReturnType<typeof resolveGitProjects>>>((resolve) => {
      setTimeout(() => {
        void resolveGitProjects(repoDirs.slice(0, 16)).then(resolve);
      }, 30);
    });

    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
    for (let i = 0; i < 16; i += 1) {
      const dir = repoDirs[i]!;
      assert.equal(r4.projects[dir]?.repoName, `svc-${String(i).padStart(2, "0")}`);
    }
    assert.equal(r1.projects[repoDirs[0]!]?.repoName, "svc-00");
    assert.equal(r2.projects[repoDirs[11]!]?.repoName, "svc-11");
    assert.equal(r3.projects[repoDirs[14]!]?.repoName, "svc-14");

    const total = Number(fs.readFileSync(totalFile, "utf8").trim());
    const peak = Number(fs.readFileSync(peakFile, "utf8").trim());
    assert.equal(total, 16, `应仅对 16 个目录差集各探测 1 次，实际=${total}`);
    assert.ok(peak >= 1 && peak <= 4, `全局峰值并发必须 <= 4，实际=${peak}`);

    // 再次请求全部目录应直接命中 30s TTL 缓存，零新增 git 子进程
    const cached = await resolveGitProjects(repoDirs);
    assert.equal(Object.keys(cached.projects).length, 16);
    const totalAfterCache = Number(fs.readFileSync(totalFile, "utf8").trim());
    assert.equal(totalAfterCache, 16, "命中缓存后不应再触发 git 子进程");
  } finally {
    process.env.PATH = prevPath;
    clearGitProjectCacheForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("resolveGitProjects: clearGitProjectCacheForTest 期间在途迟到探测完成调用方但不回写新缓存", async () => {
  const os = await import("node:os");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");

  clearGitProjectCacheForTest();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-resolve-git-gen-"));
  const shimDir = path.join(tmpRoot, "shim-bin");
  const startedFile = path.join(tmpRoot, "started");
  const gateFile = path.join(tmpRoot, "gate");
  const countFile = path.join(tmpRoot, "count");
  const repoDir = path.join(tmpRoot, "late-repo");
  fs.mkdirSync(shimDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(countFile, "0\n", "utf8");

  const realGitPath = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  execFileSync(realGitPath, ["init"], { cwd: repoDir, stdio: "ignore" });

  // 第 1 次探测在 startedFile 写入后等待 gateFile 放行，用于确定性制造清理前在途的迟到回写
  const shimGitPath = path.join(shimDir, "git");
  fs.writeFileSync(
    shimGitPath,
    [
      "#!/bin/sh",
      `STARTED=${JSON.stringify(startedFile)}`,
      `GATE=${JSON.stringify(gateFile)}`,
      `COUNT=${JSON.stringify(countFile)}`,
      `REAL_GIT=${JSON.stringify(realGitPath)}`,
      "c=$(cat \"$COUNT\"); c=$((c + 1)); printf '%s\\n' \"$c\" > \"$COUNT\"",
      "if [ \"$c\" -eq 1 ]; then",
      "  printf '1\\n' > \"$STARTED\"",
      "  while [ ! -f \"$GATE\" ]; do sleep 0.005; done",
      "fi",
      "\"$REAL_GIT\" \"$@\"",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );

  const prevPath = process.env.PATH ?? "";
  process.env.PATH = `${shimDir}${path.delimiter}${prevPath}`;
  try {
    const oldPromise = resolveGitProjects([repoDir]);
    for (let i = 0; i < 100 && !fs.existsSync(startedFile); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(fs.existsSync(startedFile), true, "旧探测必须已进入在途执行");

    // 在旧探测完成前执行清理，推进 generation token
    clearGitProjectCacheForTest();

    // 放行旧探测：旧调用方 Promise 仍应正常完成，但不得回写新缓存
    fs.writeFileSync(gateFile, "go\n", "utf8");
    const oldRes = await oldPromise;
    assert.equal(oldRes.projects[repoDir]?.repoName, "late-repo");

    // 新一轮请求必须重新触发 git 探测，证明旧探测未污染新缓存
    const newRes = await resolveGitProjects([repoDir]);
    assert.equal(newRes.projects[repoDir]?.repoName, "late-repo");
    assert.equal(Number(fs.readFileSync(countFile, "utf8").trim()), 2, "迟到旧探测不得回写新缓存");
  } finally {
    process.env.PATH = prevPath;
    clearGitProjectCacheForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// 辅助：构造 DATA-MSG001-01 标准的双子仓元数据（ins-matrix-public 与 uranus，含独立 ID 与真实目录边界）
function makeMsg001Meta(slug = "msg001-stack"): MultiRepoMeta { // 封装 MSG-001 测试专用多仓元数据夹具，避免重复构造
  return { // 返回符合 MultiRepoMeta 契约的双子仓定义
    version: 1, // 元数据版本号固定为 1
    kind: "multi-repo", // 多仓聚合工作区类型标识
    slug, // 工作区 slug 便于区分不同场景
    rootDir: `/multi/${slug}`, // 聚合工作区根目录路径
    repos: [ // 严格固定子仓顺序：ins-matrix-public 在前、uranus 在后
      { // 第 1 个子仓：ins-matrix-public
        id: "repo-ins", // 唯一仓库 ID
        projectId: "proj-ins", // 关联项目 ID
        alias: "ins-matrix-public", // 子仓短别名
        repoRoot: "/src/ins-matrix-public", // 源仓库根路径
        worktreePath: `/multi/${slug}/ins-matrix-public`, // 子仓 worktree 路径
        baseBranch: "main", // 基线分支
        branch: `feat/${slug}`, // 特性分支
      }, // 结束 ins-matrix-public 定义
      { // 第 2 个子仓：uranus
        id: "repo-uranus", // 唯一仓库 ID
        projectId: "proj-uranus", // 关联项目 ID
        alias: "uranus", // 子仓短别名
        repoRoot: "/src/uranus", // 源仓库根路径
        worktreePath: `/multi/${slug}/uranus`, // 子仓 worktree 路径
        baseBranch: "main", // 基线分支
        branch: `feat/${slug}`, // 特性分支
      }, // 结束 uranus 定义
    ], // 结束 repos 数组
    reviewedHashes: {}, // 空审阅记录
    serviceAuditLog: [], // 改动原因：适配 MRS-001 MultiRepoMetaSchema 新增 serviceAuditLog 字段；业务背景：makeMsg001Meta 单测夹具需满足最新类型契约；影响范围：sidebar-model.test.ts 单元测试
  }; // 结束返回对象
} // 结束 makeMsg001Meta

// 辅助：递归收集树森林中的所有 Host-scoped key，供唯一归位与无重复/无遗漏断言使用
function collectAllTreeKeys<A extends AgentLike>(nodes: readonly AgentTreeNode<A>[]): string[] { // 深度优先收集全部节点 key
  const keys: string[] = []; // 保存遍历到的全部节点键
  const walk = (list: readonly AgentTreeNode<A>[]) => { // 递归遍历同层节点列表
    for (const node of list) { // 逐个处理树节点
      keys.push(node.key); // 记录当前节点 Host-scoped key
      walk(node.children); // 递归收集子节点
    } // 结束循环
  }; // 结束 walk
  walk(nodes); // 从根节点启动遍历
  return keys; // 返回扁平 key 列表（保留重复以供长度与集合双重校验）
} // 结束 collectAllTreeKeys

test("TC-MSG001-01: matchAgentRepoAlias 7 级优先级（含旧键兼容与前后端冲突同序）、旧签名向后兼容及目录边界匹配", () => { // 覆盖 CONTRACT-MSG001-01 全部优先级与兼容边界
  const repos = [ // 构造 7 个不同子仓便于为 7 个优先级槽位配置互斥结果
    { id: "id-1", alias: "repo-1", worktreePath: "/multi/p/repo-1" }, // 对应 metadata.multiRepoRepoAlias
    { id: "id-2", alias: "repo-2", worktreePath: "/multi/p/repo-2" }, // 对应 labels["paseo.multi-repo.repo-alias"]
    { id: "id-3", alias: "repo-3", worktreePath: "/multi/p/repo-3" }, // 对应旧键 labels["multi-repo-alias"]
    { id: "id-4", alias: "repo-4", worktreePath: "/multi/p/repo-4" }, // 对应 metadata.multiRepoRepoId
    { id: "id-5", alias: "repo-5", worktreePath: "/multi/p/repo-5" }, // 对应 labels["paseo.multi-repo.repo-id"]
    { id: "id-6", alias: "repo-6", worktreePath: "/multi/p/repo-6" }, // 对应 cwd 路径边界
    { id: "id-7", alias: "repo-7", worktreePath: "/multi/p/repo-7" }, // 对应标题前导 [alias]
  ]; // 结束 7 槽位子仓列表

  // 1) 7 级互斥优先级逐级退化验证
  assert.equal( // 第 1 优先级：metadata.multiRepoRepoAlias 胜过后续全部 6 级
    matchAgentRepoAlias(
      {
        cwd: "/multi/p/repo-6/src",
        title: "[repo-7] task",
        metadata: { multiRepoRepoAlias: "repo-1", multiRepoRepoId: "id-4" },
        labels: {
          "paseo.multi-repo.repo-alias": "repo-2",
          "multi-repo-alias": "repo-3",
          "paseo.multi-repo.repo-id": "id-5",
        },
      },
      repos,
    ),
    "repo-1",
  );
  assert.equal( // 第 2 优先级：labels["paseo.multi-repo.repo-alias"]（metadata alias 无效时顺延）
    matchAgentRepoAlias(
      {
        cwd: "/multi/p/repo-6/src",
        title: "[repo-7] task",
        metadata: { multiRepoRepoAlias: "removed-repo", multiRepoRepoId: "id-4" },
        labels: {
          "paseo.multi-repo.repo-alias": "repo-2",
          "multi-repo-alias": "repo-3",
          "paseo.multi-repo.repo-id": "id-5",
        },
      },
      repos,
    ),
    "repo-2",
  );
  assert.equal( // 第 3 优先级：旧键 labels["multi-repo-alias"]（优先于 metadata.multiRepoRepoId）
    matchAgentRepoAlias(
      {
        cwd: "/multi/p/repo-6/src",
        title: "[repo-7] task",
        metadata: { multiRepoRepoId: "id-4" },
        labels: {
          "paseo.multi-repo.repo-alias": "removed-repo",
          "multi-repo-alias": "repo-3",
          "paseo.multi-repo.repo-id": "id-5",
        },
      },
      repos,
    ),
    "repo-3",
  );
  assert.equal( // 第 4 优先级：metadata.multiRepoRepoId 反查 alias
    matchAgentRepoAlias(
      {
        cwd: "/multi/p/repo-6/src",
        title: "[repo-7] task",
        metadata: { multiRepoRepoId: "id-4" },
        labels: { "multi-repo-alias": "", "paseo.multi-repo.repo-id": "id-5" },
      },
      repos,
    ),
    "repo-4",
  );
  assert.equal( // 第 5 优先级：labels["paseo.multi-repo.repo-id"] 反查 alias
    matchAgentRepoAlias(
      {
        cwd: "/multi/p/repo-6/src",
        title: "[repo-7] task",
        metadata: { multiRepoRepoId: "removed-id" },
        labels: { "paseo.multi-repo.repo-id": "id-5" },
      },
      repos,
    ),
    "repo-5",
  );
  assert.equal( // 第 6 优先级：cwd 归一化目录边界匹配
    matchAgentRepoAlias(
      {
        cwd: "/multi/p/repo-6/src/index.ts",
        title: "[repo-7] task",
        metadata: { multiRepoRepoId: "removed-id" },
        labels: { "paseo.multi-repo.repo-id": "removed-id-2" },
      },
      repos,
    ),
    "repo-6",
  );
  assert.equal( // 第 7 优先级：标题前导 [alias] 兜底（cwd 为聚合根）
    matchAgentRepoAlias(
      {
        cwd: "/multi/p",
        title: "[repo-7] task",
        metadata: {},
        labels: {},
      },
      repos,
    ),
    "repo-7",
  );

  // 2) 冲突样本 1 与冲突样本 2：与服务端 Bridge 严格对齐（label 标准键/旧键指向 A 优先于 metadata.multiRepoRepoId 指向 B）
  const msgMeta = makeMsg001Meta("conflict"); // 复用 ins-matrix-public(A) 与 uranus(B)
  assert.equal( // 冲突样本 1：标准键 labels["paseo.multi-repo.repo-alias"]=A + metadata.multiRepoRepoId=B -> 返回 A
    matchAgentRepoAlias(
      {
        cwd: msgMeta.rootDir,
        metadata: { multiRepoRepoId: "repo-uranus" },
        labels: { "paseo.multi-repo.repo-alias": "ins-matrix-public" },
      },
      msgMeta.repos,
    ),
    "ins-matrix-public",
  );
  assert.equal( // 冲突样本 2：兼容旧键 labels["multi-repo-alias"]=A + metadata.multiRepoRepoId=B -> 返回 A
    matchAgentRepoAlias(
      {
        cwd: msgMeta.rootDir,
        metadata: { multiRepoRepoId: "repo-uranus" },
        labels: { "multi-repo-alias": "ins-matrix-public" },
      },
      msgMeta.repos,
    ),
    "ins-matrix-public",
  );

  // 改动原因：新增 P1-1 前后端显式标记空白处理一致性断言；业务背景：与服务端 agent-bridge 复用同一组带前后空白的冲突输入，防止前端跳过而服务端命中造成展示与绑定分歧；影响范围：matchAgentRepoAlias
  const trimParityRepos = [
    { id: "repo-a", alias: "svc-a", worktreePath: "/multi/trim/svc-a" }, // 与 agent-bridge.test.ts 保持相同 repo-a / svc-a 标识
    { id: "repo-b", alias: "svc-b", worktreePath: "/multi/trim/svc-b" }, // 与 agent-bridge.test.ts 保持相同 repo-b / svc-b 标识
  ];
  // 改动原因：验证标准键 labels["paseo.multi-repo.repo-alias"] 含前后空白时仍优先于 metadata.multiRepoRepoId；业务背景：P1-1 冲突样本 1；影响范围：matchExplicitAgentRepoAlias 第 2 顺位
  assert.equal(
    matchAgentRepoAlias(
      {
        cwd: "/multi/trim",
        metadata: { multiRepoRepoId: "repo-b" },
        labels: { "paseo.multi-repo.repo-alias": " svc-a " },
      },
      trimParityRepos,
    ),
    "svc-a",
  );
  // 改动原因：验证兼容旧键 labels["multi-repo-alias"] 含前后空白时仍优先于 metadata.multiRepoRepoId；业务背景：P1-1 冲突样本 2；影响范围：matchExplicitAgentRepoAlias 第 3 顺位
  assert.equal(
    matchAgentRepoAlias(
      {
        cwd: "/multi/trim",
        metadata: { multiRepoRepoId: "repo-b" },
        labels: { "multi-repo-alias": " svc-a " },
      },
      trimParityRepos,
    ),
    "svc-a",
  );
  // 改动原因：验证其余 3 种显式标记（metadata alias / metadata repoId / label repoId）同样执行 trim 且纯空白顺延；业务背景：确保全部 5 种显式标记与服务端 getStringField 100% 同逻辑；影响范围：matchExplicitAgentRepoAlias 第 1/4/5 顺位
  assert.equal(
    matchAgentRepoAlias(
      {
        cwd: "/multi/trim",
        metadata: { multiRepoRepoAlias: "  svc-a\t" },
        labels: { "paseo.multi-repo.repo-alias": "svc-b" },
      },
      trimParityRepos,
    ),
    "svc-a",
  );
  assert.equal(
    matchAgentRepoAlias(
      {
        cwd: "/multi/trim",
        metadata: { multiRepoRepoAlias: "   ", multiRepoRepoId: " repo-b " },
        labels: { "paseo.multi-repo.repo-alias": "  ", "paseo.multi-repo.repo-id": "repo-a" },
      },
      trimParityRepos,
    ),
    "svc-b",
  );
  assert.equal(
    matchAgentRepoAlias(
      {
        cwd: "/multi/trim",
        metadata: { multiRepoRepoId: "   " },
        labels: { "paseo.multi-repo.repo-id": " repo-b " },
      },
      trimParityRepos,
    ),
    "svc-b",
  );

  // 3) 向后兼容旧签名：不含 title 字段的对象调用与字符串 cwd 调用均保留原匹配结果
  assert.equal( // 旧对象签名（无 title 属性）调用仍按 metadata/labels/cwd 正常工作
    matchAgentRepoAlias(
      {
        cwd: msgMeta.rootDir,
        labels: { "paseo.multi-repo.repo-id": "repo-uranus" },
      },
      msgMeta.repos,
    ),
    "uranus",
  );
  assert.equal( // 字符串 cwd 调用仍正常返回匹配子仓
    matchAgentRepoAlias("/multi/conflict/ins-matrix-public/src", msgMeta.repos),
    "ins-matrix-public",
  );
  assert.equal(matchAgentRepoAlias(undefined, msgMeta.repos), null); // undefined 安全返回 null

  // 4) 嵌套 worktree 最长路径与目录边界防误匹配：repo-a-old 绝不命中 repo-a
  const nestedRepos = [ // 构造嵌套路径与相似前缀路径测试目录边界
    { id: "ra", alias: "repo-a", worktreePath: "/multi/nest/repo-a" }, // 外层目录
    { id: "ra-sub", alias: "repo-a-sub", worktreePath: "/multi/nest/repo-a/sub" }, // 内嵌子目录（更长前缀应胜出）
  ]; // 结束嵌套子仓定义
  assert.equal( // 嵌套子目录内文件应命中更长的 repo-a-sub
    matchAgentRepoAlias("/multi/nest/repo-a/sub/file.ts", nestedRepos),
    "repo-a-sub",
  );
  assert.equal( // 兄弟前缀目录 repo-a-old 不得以字符串前缀误命中 repo-a
    matchAgentRepoAlias("/multi/nest/repo-a-old/file.ts", nestedRepos),
    null,
  );
}); // 结束 TC-MSG001-01

test("TC-MSG001-02: 标题前导连续 [alias] 严格前缀匹配与双仓歧义检测（hasAmbiguousMultiRepoTitlePrefix）", () => { // 覆盖 CONTRACT-MSG001-01 标题前缀与歧义规则
  const { rootDir, repos } = makeMsg001Meta("title-check"); // 复用 ins-matrix-public 与 uranus
  const validAliases = new Set(repos.map((r) => r.alias)); // 构造合法 alias 集合

  // 正常命中样本：单前缀、多前缀组合、无空格紧邻、前置空格、重复同 alias 均返回 uranus
  for (const title of [
    "[uranus]", // 纯单前缀
    "[uranus] 修复核保逻辑", // 单前缀带正文
    "[rd] [uranus] 排查问题", // 角色前缀后跟空格再跟子仓前缀
    "[rd][uranus] 紧邻前缀", // 连续无空格方括号前缀
    "   [rd] [uranus] 前置空格", // 开头带多余空白
    "[uranus][uranus] 重复同仓前缀", // 同 alias 重复去重后仍唯一
    "[uranus] [rd] [uranus] 交错重复同仓", // 夹杂未知 token 的同仓重复
  ]) { // 逐条验证合法标题前缀样本
    assert.equal( // 均应唯一命中 uranus
      matchAgentRepoAlias({ cwd: rootDir, title }, repos),
      "uranus",
      `标题 "${title}" 应命中 uranus`,
    );
    assert.equal( // 均不应被判为双仓歧义
      hasAmbiguousMultiRepoTitlePrefix(title, validAliases),
      false,
      `标题 "${title}" 不应为双仓歧义`,
    );
  } // 结束正常命中循环

  // 拒绝样本：未知 token、大小写差异、破损括号、正文提及均返回 null 且非歧义
  for (const title of [
    null, // 空标题
    "", // 空串
    "[rd] 未知角色前缀", // 仅未知 token
    "[Uranus] 大小写不匹配", // 大小写严格区分
    "[uranus 未闭合括号", // 破损括号立即停止
    "[rd] [uranus 未闭合", // 后续括号破损立即停止
    "[[uranus]] 嵌套括号", // 嵌套括号不匹配正则
    "[easy] 调研 uranus 接口", // 遇非 [ 字符立即终止，绝不扫描正文
    "修复 [uranus] 正文括号", // 开头非 [ 绝不扫描正文
  ]) { // 逐条验证拒绝样本
    assert.equal( // 全部返回 null
      matchAgentRepoAlias({ cwd: rootDir, title }, repos),
      null,
      `标题 "${String(title)}" 不应误归任何子仓`,
    );
    assert.equal( // 且均非双仓歧义
      hasAmbiguousMultiRepoTitlePrefix(title, repos),
      false,
      `标题 "${String(title)}" 不应触发双仓歧义`,
    );
  } // 结束拒绝样本循环

  // 双仓歧义样本：开头连续前缀命中 >=2 个不同已知子仓 alias -> matchAgentRepoAlias 返回 null，hasAmbiguousMultiRepoTitlePrefix 返回 true
  for (const title of [
    "[ins-matrix-public][uranus] 联调", // 紧邻双仓前缀
    "  [rd] [uranus] [ins-matrix-public] 跨仓排查", // 角色+双仓前缀
  ]) { // 逐条验证双仓歧义样本
    assert.equal(matchAgentRepoAlias({ cwd: rootDir, title }, repos), null); // 歧义返回 null 留在聚合区
    assert.equal(hasAmbiguousMultiRepoTitlePrefix(title, validAliases), true); // 明确识别为双仓歧义（Set 入参）
    assert.equal(hasAmbiguousMultiRepoTitlePrefix(title, repos), true); // 同步支持 repos 数组入参
  } // 结束歧义样本循环

  // 已有显式有效标记时保留显式归属，不受标题双仓或异仓前缀干扰
  assert.equal( // 显式 label 指向 ins-matrix-public 时无视标题中的 [uranus]
    matchAgentRepoAlias(
      {
        cwd: rootDir,
        title: "[uranus][ins-matrix-public] 联调",
        labels: { "paseo.multi-repo.repo-alias": "ins-matrix-public" },
      },
      repos,
    ),
    "ins-matrix-public",
  );
}); // 结束 TC-MSG001-02

test("TC-MSG001-03: partitionMultiRepoAgents 唯一归位、父链继承、双仓标题阻断继承、双 Host 与防环保护", () => { // 覆盖 CONTRACT-MSG001-02 核心分区算法
  const meta = makeMsg001Meta("part"); // ins-matrix-public(A) 与 uranus(B)
  const lead = makeAgent({ id: "lead", cwd: meta.rootDir, title: "聚合主控" }); // 聚合区根节点
  const crossChild = makeAgent({ // 聚合主控的跨仓子会话（留在聚合区）
    id: "cross-child",
    cwd: meta.rootDir,
    parentAgentId: "lead",
    title: "[easy] 跨仓规划",
  });
  const repoAChild = makeAgent({ // 带 A 显式标签的子会话（归位至 A 根）
    id: "repo-a-child",
    cwd: meta.rootDir,
    parentAgentId: "lead",
    status: "running",
    labels: { "paseo.multi-repo.repo-alias": "ins-matrix-public" },
    title: "[rd] A 服务改造",
  });
  const repoAGrand = makeAgent({ // 无标记的 A 孙会话（沿父链继承 A，嵌套在 repo-a-child 下）
    id: "repo-a-grand",
    cwd: meta.rootDir,
    parentAgentId: "repo-a-child",
    status: "idle",
    title: "无标记孙任务",
  });
  const ambigUnderA = makeAgent({ // 父节点已归属 A，但自身无显式标记且标题为双仓 [A][B] -> 跳过父仓继承落聚合区
    id: "ambig-under-a",
    cwd: meta.rootDir,
    parentAgentId: "repo-a-child",
    title: "[ins-matrix-public][uranus] 跨仓联调子任务",
  });
  const crossRepoGrandB = makeAgent({ // 父节点在 A，但显式标 B -> 归位至 B 并提升为 B 桶根
    id: "cross-grand-b",
    cwd: meta.rootDir,
    parentAgentId: "repo-a-child",
    status: "initializing",
    labels: { "paseo.multi-repo.repo-alias": "uranus" },
    title: "[uranus] B 侧适配",
  });
  const repoBRoot = makeAgent({ // 通过标题前缀归位至 B 的根会话
    id: "repo-b-root",
    cwd: meta.rootDir,
    title: "[uranus] 独立巡检",
  });
  const invalidOrphan = makeAgent({ // 无效标签且父节点缺失的孤儿会话 -> 留在聚合区
    id: "invalid-orphan",
    cwd: meta.rootDir,
    parentAgentId: "archived-parent",
    labels: { "paseo.multi-repo.repo-alias": "deleted-repo" },
    title: "无效标签孤儿",
  });

  const inputAgents = [lead, crossChild, repoAChild, repoAGrand, ambigUnderA, crossRepoGrandB, repoBRoot, invalidOrphan]; // 全部 8 个输入会话
  const part = partitionMultiRepoAgents(inputAgents, meta.repos); // 执行唯一归位分区

  // 1) 验证 repoGroups 严格保持 meta.repos 顺序
  assert.deepEqual(
    part.repoGroups.map((g) => g.repo.alias),
    ["ins-matrix-public", "uranus"],
  );

  // 2) 验证唯一归位守恒：unassigned + sum(repos) === agents.length 且 Host-scoped key 集合完全一致无重复
  const allTreeKeys = [
    ...collectAllTreeKeys(part.unassignedForest),
    ...part.repoGroups.flatMap((g) => collectAllTreeKeys(g.agentForest)),
  ];
  assert.equal(allTreeKeys.length, inputAgents.length); // 节点总数严格守恒
  assert.equal(new Set(allTreeKeys).size, inputAgents.length); // 绝无任何会话重复出现在两处
  assert.deepEqual( // 集合与输入完全一致
    new Set(allTreeKeys),
    new Set(inputAgents.map((a) => toHostScopedKey(a.hostId, a.id))),
  );

  // 3) 验证聚合区拓扑：lead(含 crossChild)、ambigUnderA(跳过 A 继承提升为根)、invalidOrphan(根)
  assert.deepEqual(
    part.unassignedForest.map((n) => n.agent.id),
    ["lead", "ambig-under-a", "invalid-orphan"],
  );
  assert.deepEqual(
    part.unassignedForest[0]!.children.map((n) => n.agent.id),
    ["cross-child"],
  );
  // lead 的归位后代包含 repoAChild(running) + repoAGrand(idle) + crossRepoGrandB(initializing) = 3 总数 / 2 运行中
  assert.equal(part.unassignedForest[0]!.delegatedRepoDescendantCount, 3);
  assert.equal(part.unassignedForest[0]!.delegatedRepoRunningCount, 2);

  // 4) 验证 A 仓内部父子嵌套：repoAChild 为根，其子节点仅有 repoAGrand（不含 ambigUnderA 和 crossRepoGrandB）
  const groupA = part.repoGroups[0]!;
  assert.deepEqual(
    groupA.agentForest.map((n) => n.agent.id),
    ["repo-a-child"],
  );
  assert.deepEqual(
    groupA.agentForest[0]!.children.map((n) => n.agent.id),
    ["repo-a-grand"],
  );

  // 5) 验证 B 仓根提升：crossRepoGrandB 与 repoBRoot 均位于 B 仓根层
  const groupB = part.repoGroups[1]!;
  assert.deepEqual(
    groupB.agentForest.map((n) => n.agent.id),
    ["cross-grand-b", "repo-b-root"],
  );

  // 6) 变体：同 ID 双 Host、缺失父节点与父子互环 -> 有限结束、零跨 Host 继承、不丢条目
  const hostAParent = makeAgent({ // host-a 上的 ag_1 归属 A
    id: "ag_1",
    hostId: "host-a",
    cwd: meta.rootDir,
    labels: { "paseo.multi-repo.repo-alias": "ins-matrix-public" },
  });
  const hostBChildSameParentId = makeAgent({ // host-b 上的 ag_2 指向 parentAgentId=ag_1，绝不能跨 Host 继承 host-a 的 A
    id: "ag_2",
    hostId: "host-b",
    cwd: meta.rootDir,
    parentAgentId: "ag_1",
  });
  const cyc1 = makeAgent({ id: "cyc-1", hostId: "host-a", cwd: meta.rootDir, parentAgentId: "cyc-2" }); // 互环节点 1
  const cyc2 = makeAgent({ id: "cyc-2", hostId: "host-a", cwd: meta.rootDir, parentAgentId: "cyc-1" }); // 互环节点 2
  const variantAgents = [hostAParent, hostBChildSameParentId, cyc1, cyc2];
  const variantPart = partitionMultiRepoAgents(variantAgents, meta.repos);
  const variantKeys = [
    ...collectAllTreeKeys(variantPart.unassignedForest),
    ...variantPart.repoGroups.flatMap((g) => collectAllTreeKeys(g.agentForest)),
  ];
  assert.equal(variantKeys.length, variantAgents.length); // 全部 4 个节点不丢不重
  assert.deepEqual( // host-a 的 ag_1 在 A 仓，host-b 的 ag_2 与环节点在聚合区
    variantPart.repoGroups[0]!.agents.map((a) => `${a.hostId}:${a.id}`),
    ["host-a:ag_1"],
  );
  assert.deepEqual(
    variantPart.unassignedAgents.map((a) => `${a.hostId}:${a.id}`),
    ["host-b:ag_2", "host-a:cyc-1", "host-a:cyc-2"],
  );
}); // 结束 TC-MSG001-03

test("TC-MSG001-04: buildUnifiedSidebarModel 归位祖先计数、allParentKeys 过滤与 formatSubSessionCaption 六行真值表", () => { // 覆盖 CONTRACT-MSG001-02/03
  // 1) formatSubSessionCaption 六行真值表与向后兼容调用全覆盖
  assert.equal(formatSubSessionCaption({ total: 0, running: 0, expanded: false }), ""); // 行 1：无本地、无归位（旧签名）
  assert.equal(
    formatSubSessionCaption({ total: 0, running: 0, expanded: true, delegatedRepoTotal: 0, delegatedRepoRunning: 0 }),
    "",
  ); // 行 1：显式传 0 同样为空串
  assert.equal(
    formatSubSessionCaption({ total: 2, running: 1, expanded: false, delegatedRepoTotal: 0, delegatedRepoRunning: 0 }),
    "运行中的下级会话：1 · 已折叠：2",
  ); // 行 2：仅有本地下级，与现网 100% 一致
  assert.equal(
    formatSubSessionCaption({ total: 0, running: 0, expanded: false, delegatedRepoTotal: 3, delegatedRepoRunning: 0 }),
    "子仓会话：3",
  ); // 行 3：仅归位子仓且全空闲
  assert.equal(
    formatSubSessionCaption({ total: 0, running: 0, expanded: true, delegatedRepoTotal: 3, delegatedRepoRunning: 2 }),
    "子仓运行中：2 · 子仓会话：3",
  ); // 行 4：仅归位子仓且有运行中
  assert.equal(
    formatSubSessionCaption({ total: 1, running: 0, expanded: false, delegatedRepoTotal: 2, delegatedRepoRunning: 0 }),
    "已折叠下级会话：1 · 子仓：2",
  ); // 行 5：混合（本地折叠空闲 + 子仓空闲）
  assert.equal(
    formatSubSessionCaption({ total: 1, running: 1, expanded: true, delegatedRepoTotal: 2, delegatedRepoRunning: 1 }),
    "运行中的下级会话：1 · 子仓运行中：1/2",
  ); // 行 6：混合（本地展开运行 + 子仓运行）

  // 2) buildUnifiedSidebarModel 集成验证：混合主会话 + 跨层递归节点归位计数 + 仅归位主会话不入 allParentKeys + 保留全量 agentForest
  const meta = makeMsg001Meta("caption-check"); // 构造双子仓工作区
  const wsMulti = makeWorkspace({ // 对应多仓工作区快照
    id: "ws-msg001",
    projectId: "proj-msg001",
    directory: meta.rootDir,
    projectRootPath: meta.rootDir,
    title: "MSG-001 Multi",
  });
  const leadMixed = makeAgent({ id: "lead-mixed", workspaceId: "ws-msg001", cwd: meta.rootDir, title: "混合主控" }); // 既有本地跨仓子节点又有归位子仓后代
  const crossSub = makeAgent({ // 挂在 leadMixed 下的跨仓子会话，自身再派出 1 个运行中 A 仓任务（递归节点归位计数场景）
    id: "cross-sub",
    workspaceId: "ws-msg001",
    cwd: meta.rootDir,
    parentAgentId: "lead-mixed",
    title: "跨仓协作子会话",
  });
  const subRepoARunning = makeAgent({ // 挂在 crossSub 下的运行中 A 仓任务
    id: "sub-repo-a-run",
    workspaceId: "ws-msg001",
    cwd: meta.rootDir,
    parentAgentId: "cross-sub",
    status: "running",
    labels: { "paseo.multi-repo.repo-alias": "ins-matrix-public" },
    title: "[ins-matrix-public] 实现接口",
  });
  const subRepoAGrandIdle = makeAgent({ // 挂在 subRepoARunning 下的未打标空闲孙任务（继承 A）
    id: "sub-repo-a-grand",
    workspaceId: "ws-msg001",
    cwd: meta.rootDir,
    parentAgentId: "sub-repo-a-run",
    status: "idle",
    title: "补单测",
  });
  const leadDelegatedOnly = makeAgent({ // 仅有 2 个归位子仓后代、无本地直属子节点的聚合主会话
    id: "lead-delegated-only",
    workspaceId: "ws-msg001",
    cwd: meta.rootDir,
    title: "纯归位主控",
  });
  const delRepoB1 = makeAgent({ // 纯归位主控派出的 B 仓运行中任务
    id: "del-b-1",
    workspaceId: "ws-msg001",
    cwd: meta.rootDir,
    parentAgentId: "lead-delegated-only",
    status: "running",
    labels: { "paseo.multi-repo.repo-alias": "uranus" },
    title: "[uranus] 任务 1",
  });
  const delRepoB2 = makeAgent({ // 纯归位主控派出的 B 仓空闲任务
    id: "del-b-2",
    workspaceId: "ws-msg001",
    cwd: meta.rootDir,
    parentAgentId: "lead-delegated-only",
    status: "idle",
    labels: { "paseo.multi-repo.repo-alias": "uranus" },
    title: "[uranus] 任务 2",
  });

  const model = buildUnifiedSidebarModel({
    workspaces: [wsMulti],
    multiRepoMap: new Map([[toHostScopedKey("host-1", "ws-msg001"), meta]]),
    agents: [leadMixed, crossSub, subRepoARunning, subRepoAGrandIdle, leadDelegatedOnly, delRepoB1, delRepoB2],
  });

  const entry = model.workspaceEntries[0]!;
  // 既有全量 agentForest 保持向后兼容，仍包含全部 7 个会话
  assert.equal(collectAllTreeKeys(entry.agentForest).length, 7);

  // 聚合树上：leadMixed 与其子节点 crossSub 均正确累计跨层归位子仓后代（2 总 / 1 运行中）
  const mixedNode = entry.unassignedAgentForest.find((n) => n.agent.id === "lead-mixed")!;
  assert.equal(mixedNode.descendantCount, 1); // 本地仅有 crossSub
  assert.equal(mixedNode.delegatedRepoDescendantCount, 2); // subRepoARunning + subRepoAGrandIdle
  assert.equal(mixedNode.delegatedRepoRunningCount, 1);
  const crossSubNode = mixedNode.children[0]!;
  assert.equal(crossSubNode.agent.id, "cross-sub");
  assert.equal(crossSubNode.descendantCount, 0); // crossSub 无本地子节点
  assert.equal(crossSubNode.delegatedRepoDescendantCount, 2); // 递归节点同样带归位后代计数
  assert.equal(crossSubNode.delegatedRepoRunningCount, 1);

  // 纯归位主会话：本地 descendantCount=0，归位计数=2（1 运行中），且不被列入 allParentKeys
  const delegatedOnlyNode = entry.unassignedAgentForest.find((n) => n.agent.id === "lead-delegated-only")!;
  assert.equal(delegatedOnlyNode.descendantCount, 0);
  assert.equal(delegatedOnlyNode.delegatedRepoDescendantCount, 2);
  assert.equal(delegatedOnlyNode.delegatedRepoRunningCount, 1);

  // allParentKeys 仅含真实拥有本地子节点的父会话：lead-mixed（聚合区）与 sub-repo-a-run（A 仓内有孙节点）
  assert.deepEqual(model.allParentKeys, [
    toHostScopedKey("host-1", "lead-mixed"),
    toHostScopedKey("host-1", "sub-repo-a-run"),
  ]);
  assert.equal(model.allParentKeys.includes(toHostScopedKey("host-1", "lead-delegated-only")), false);
  assert.equal(model.allParentKeys.includes(toHostScopedKey("host-1", "cross-sub")), false);
}); // 结束 TC-MSG001-04

test("TC-MSG001-05: 搜索命中临时展开计算、单仓/1-repo/.paseo-chat/Bots 回归与 buildRepoSessionCreateOptions 校验", () => { // 覆盖 CONTRACT-MSG001-02/05 搜索与兼容
  const multiMeta = makeMsg001Meta("search-multi"); // 双子仓多仓工作区
  const oneRepoMeta: MultiRepoMeta = { // 1-repo 特例工作区
    ...makeMsg001Meta("search-one"),
    repos: [multiMeta.repos[0]!],
  };

  const wsMulti = makeWorkspace({ id: "ws-m", directory: multiMeta.rootDir, projectRootPath: multiMeta.rootDir, title: "Multi App" });
  const wsOneRepo = makeWorkspace({ id: "ws-one", directory: oneRepoMeta.rootDir, projectRootPath: oneRepoMeta.rootDir, title: "One Repo" });
  const wsSingle = makeWorkspace({ id: "ws-s", projectId: "proj-s", directory: "/src/plain", projectRootPath: "/src/plain", title: "Plain Single" });
  const wsChat = makeWorkspace({
    id: "ws-chat",
    projectId: "proj-chat",
    directory: "/Users/me/.paseo-chat",
    projectRootPath: "/Users/me/.paseo-chat",
    title: "Chat",
  });
  const wsBots = makeWorkspace({
    id: "ws-bots",
    projectId: "proj-bots",
    projectDisplayName: "Bots",
    kind: "directory",
    directory: "/Users/me/.paseo/plugins/paseo-bots/shared/Bots",
    projectRootPath: "/Users/me/.paseo/plugins/paseo-bots/shared/Bots",
  });

  const multiMap = new Map<string, MultiRepoMeta>([
    [toHostScopedKey("host-1", "ws-m"), multiMeta],
    [toHostScopedKey("host-1", "ws-one"), oneRepoMeta],
  ]);

  const agParentA = makeAgent({ // A 仓父会话
    id: "ag-a-parent",
    workspaceId: "ws-m",
    cwd: multiMeta.rootDir,
    labels: { "paseo.multi-repo.repo-alias": "ins-matrix-public" },
    title: "[ins-matrix-public] 网关重构",
  });
  const agGrandA = makeAgent({ // A 仓孙会话（仅此节点标题含关键词 "needle-grand"）
    id: "ag-a-grand",
    workspaceId: "ws-m",
    cwd: multiMeta.rootDir,
    parentAgentId: "ag-a-parent",
    title: "排查 needle-grand 内存泄漏",
  });
  const agSingle = makeAgent({ id: "ag-single", workspaceId: "ws-s", title: "单仓任务" });
  const agOneRepo = makeAgent({ id: "ag-one", workspaceId: "ws-one", title: "单子仓任务" });
  const agChat = makeAgent({ id: "ag-chat", workspaceId: "ws-chat", title: "自由对话" });

  // 1) 全量无搜索：验证 1-repo/单仓 repoSessionGroups=[] 且 unassignedAgentForest 等于 agentForest，chat/bots 分组无回归
  const fullModel = buildUnifiedSidebarModel({
    workspaces: [wsMulti, wsOneRepo, wsSingle, wsChat, wsBots],
    multiRepoMap: multiMap,
    agents: [agParentA, agGrandA, agSingle, agOneRepo, agChat],
    ownChatDir: "/Users/me/.paseo-chat",
  });
  assert.equal(fullModel.chatEntries.length, 1); // .paseo-chat 保留
  assert.equal(fullModel.botsEntries.length, 1); // Bots 保留
  const oneEntry = fullModel.workspaceEntries.find((e) => e.workspace.id === "ws-one")!;
  const singleEntry = fullModel.workspaceEntries.find((e) => e.workspace.id === "ws-s")!;
  assert.deepEqual(oneEntry.repoSessionGroups, []); // 1-repo 不进入多仓分区
  assert.equal(oneEntry.unassignedAgentForest, oneEntry.agentForest);
  assert.deepEqual(singleEntry.repoSessionGroups, []); // 普通单仓不进入多仓分区
  assert.equal(singleEntry.unassignedAgentForest, singleEntry.agentForest);

  // 2) 空查询不产生任何临时展开键
  const multiEntry = fullModel.workspaceEntries.find((e) => e.workspace.id === "ws-m")!;
  const emptyExpand = collectSearchExpandedKeys({
    searchQuery: "   ",
    unassignedAgentForest: multiEntry.unassignedAgentForest,
    repoSessionGroups: multiEntry.repoSessionGroups,
  });
  assert.equal(emptyExpand.repoIds.size, 0);
  assert.equal(emptyExpand.parentAgentKeys.size, 0);

  // 3) 按子仓名搜索 "uranus"：命中多仓工作区并临时展开 uranus 子仓，不误展开父会话
  const byRepoModel = buildUnifiedSidebarModel({
    workspaces: [wsMulti, wsOneRepo, wsSingle],
    multiRepoMap: multiMap,
    agents: [agParentA, agGrandA, agSingle, agOneRepo],
    searchQuery: "uranus",
  });
  assert.deepEqual(
    byRepoModel.workspaceEntries.map((e) => e.workspace.id),
    ["ws-m"],
  );
  const byRepoExpand = collectSearchExpandedKeys({
    searchQuery: "uranus",
    unassignedAgentForest: byRepoModel.workspaceEntries[0]!.unassignedAgentForest,
    repoSessionGroups: byRepoModel.workspaceEntries[0]!.repoSessionGroups,
  });
  assert.deepEqual(Array.from(byRepoExpand.repoIds), ["repo-uranus"]);
  assert.equal(byRepoExpand.parentAgentKeys.size, 0);

  // 4) 按仅存在于子仓孙会话的标题关键词 "needle-grand" 搜索：同时临时展开 A 子仓与祖先父会话 ag-a-parent
  const byGrandModel = buildUnifiedSidebarModel({
    workspaces: [wsMulti, wsOneRepo, wsSingle],
    multiRepoMap: multiMap,
    agents: [agParentA, agGrandA, agSingle, agOneRepo],
    searchQuery: "needle-grand",
  });
  assert.deepEqual(
    byGrandModel.workspaceEntries.map((e) => e.workspace.id),
    ["ws-m"],
  );
  assert.deepEqual(byGrandModel.allParentKeys, [toHostScopedKey("host-1", "ag-a-parent")]);
  const byGrandExpand = collectSearchExpandedKeys({
    searchQuery: "needle-grand",
    unassignedAgentForest: byGrandModel.workspaceEntries[0]!.unassignedAgentForest,
    repoSessionGroups: byGrandModel.workspaceEntries[0]!.repoSessionGroups,
  });
  assert.deepEqual(Array.from(byGrandExpand.repoIds), ["repo-ins"]);
  assert.deepEqual(Array.from(byGrandExpand.parentAgentKeys), [toHostScopedKey("host-1", "ag-a-parent")]);

  // 5) 未命中词搜索：工作区全部过滤、allParentKeys 为空
  const missModel = buildUnifiedSidebarModel({
    workspaces: [wsMulti, wsOneRepo, wsSingle],
    multiRepoMap: multiMap,
    agents: [agParentA, agGrandA, agSingle, agOneRepo],
    searchQuery: "non-existent-keyword-xyz",
  });
  assert.equal(missModel.workspaceEntries.length, 0);
  assert.deepEqual(missModel.allParentKeys, []);

  // 6) 复核 buildRepoSessionCreateOptions 含完整 workspaceId、repo-id/alias 与 service-worker 标记
  const createOpts = buildRepoSessionCreateOptions({
    workspaceId: "ws-m",
    repo: multiMeta.repos[1]!,
    providerModel: "codex/gpt-5",
  });
  assert.equal(createOpts.workspaceId, "ws-m");
  assert.equal(createOpts.metadata.multiRepoRole, "service-worker");
  assert.equal(createOpts.metadata.multiRepoRepoId, "repo-uranus");
  assert.equal(createOpts.metadata.multiRepoRepoAlias, "uranus");
  assert.equal(createOpts.labels["paseo.multi-repo.role"], "service-worker");
  assert.equal(createOpts.labels["paseo.multi-repo.repo-id"], "repo-uranus");
  assert.equal(createOpts.labels["paseo.multi-repo.repo-alias"], "uranus");
}); // 结束 TC-MSG001-05

test("resolveDefaultProviderModel: 支持裸 provider + model 历史会话并严格按历史与 Profile 配置顺序加权排序", async () => {
  // 场景 A：providers.snapshot() 中 codex 排在 antigravity 前面，但 daemon agentProfiles 中 antigravity 排在前面 -> 必须选中 antigravity
  const byProfileOrder = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [
              {
                provider: "codex",
                status: "ready",
                enabled: true,
                models: [{ id: "gpt-5.4", isSelectable: true, isDefault: true }],
              },
              {
                provider: "antigravity",
                status: "ready",
                enabled: true,
                models: [{ id: "claude-opus-5-5", isSelectable: true, isDefault: true }],
              },
            ],
          };
        },
      },
      config: {
        async get() {
          return {
            config: {
              agentProfiles: [
                { provider: "antigravity", model: "claude-opus-5-5" },
                { provider: "codex", model: "gpt-5.4" },
              ],
            },
          };
        },
      },
    },
    "/tmp/repo-profile-order",
    [],
  );
  assert.equal(byProfileOrder, "antigravity/claude-opus-5-5");

  // 场景 B：Paseo 运行时真实 PluginAgentSnapshot 裸 provider + 独立 model 字段应被识别并按首次出现顺序优先于 codex
  const byBareProviderAndModel = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [
              {
                provider: "codex",
                status: "ready",
                enabled: true,
                models: [{ id: "gpt-5.4", isSelectable: true, isDefault: true }],
              },
              {
                provider: "antigravity",
                status: "ready",
                enabled: true,
                models: [
                  { id: "claude-opus-5-5", isSelectable: true, isDefault: true },
                  { id: "gemini-4-neon", isSelectable: true },
                ],
              },
            ],
          };
        },
      },
    },
    "/tmp/repo-bare-history",
    [
      { provider: "antigravity", model: "gemini-4-neon" },
      { provider: "codex", model: "gpt-5.4" },
    ],
  );
  assert.equal(byBareProviderAndModel, "antigravity/gemini-4-neon");

  // 场景 C：历史会话仅有裸 provider 且 model 为 null 时，仍须将有效 provider 记入 historyProviders 并按顺序优先选中
  const byBareProviderNullModel = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [
              {
                provider: "codex",
                status: "ready",
                enabled: true,
                models: [{ id: "gpt-5.4", isSelectable: true, isDefault: true }],
              },
              {
                provider: "antigravity",
                status: "ready",
                enabled: true,
                models: [{ id: "claude-opus-5-5", isSelectable: true, isDefault: true }],
              },
            ],
          };
        },
      },
    },
    "/tmp/repo-bare-null-model",
    [
      { provider: "antigravity", model: null },
      { provider: "codex", model: "gpt-5.4" },
    ],
  );
  assert.equal(byBareProviderNullModel, "antigravity/claude-opus-5-5");
});

test("buildRepoSessionCreateOptions 透传配置选项与 buildWorkspaceRootSessionCreateOptions 隔离聚合根入参", () => {
  const repo = { id: "r-api", alias: "api", worktreePath: "/multi/order/api" };

  // 子仓入参：传入 modeId/thinkingOptionId/options 时透传至 config；未传时不写入多余键
  const repoWithExtras = buildRepoSessionCreateOptions({
    workspaceId: "ws-order",
    repo,
    providerModel: "antigravity/claude-opus-5-5",
    modeId: "auto",
    thinkingOptionId: "high",
    options: { fast_mode: true },
    title: "修复订单",
  });
  assert.deepEqual(repoWithExtras.config, {
    provider: "antigravity/claude-opus-5-5",
    modeId: "auto",
    thinkingOptionId: "high",
    options: { fast_mode: true },
  });
  assert.equal(repoWithExtras.title, "[api] 修复订单");

  // 聚合根入参：严禁包含任何子仓 labels/metadata/cwd 或 [子仓] 标题前缀
  const rootDefault = buildWorkspaceRootSessionCreateOptions({
    providerModel: "antigravity/claude-opus-5-5",
  });
  assert.deepEqual(rootDefault, {
    config: { provider: "antigravity/claude-opus-5-5" },
  });
  assert.equal("labels" in rootDefault, false);
  assert.equal("metadata" in rootDefault, false);
  assert.equal("title" in rootDefault, false);

  const rootWithExtras = buildWorkspaceRootSessionCreateOptions({
    providerModel: "antigravity/claude-opus-5-5",
    modeId: "auto",
    thinkingOptionId: "high",
    options: { service_tier: "priority" },
    title: "  跨仓架构梳理  ",
  });
  assert.deepEqual(rootWithExtras, {
    config: {
      provider: "antigravity/claude-opus-5-5",
      modeId: "auto",
      thinkingOptionId: "high",
      options: { service_tier: "priority" },
    },
    title: "跨仓架构梳理",
  });
});

test("P1-2: formatProviderModelSelection 与 resolveDefaultProviderModel 正确保留带命名空间斜杠模型的所选 Provider", async () => {
  // 1) formatProviderModelSelection 直接校验三类模型：裸模型、已带当前 Provider 前缀、带其他命名空间斜杠
  assert.equal(
    formatProviderModelSelection("antigravity", "gemini-4-neon"),
    "antigravity/gemini-4-neon", // 裸模型正常拼接 provider/model
  );
  assert.equal(
    formatProviderModelSelection("pi", "pi/custom-v1"),
    "pi/custom-v1", // 已带当前 provider/ 前缀时不重复拼接
  );
  assert.equal(
    formatProviderModelSelection("opencode", "anthropic/claude-sonnet"),
    "opencode/anthropic/claude-sonnet", // 带其他命名空间斜杠的模型必须保留 opencode 前缀，防止 SDK 误判为 anthropic
  );

  // 2) resolveDefaultProviderModel：快照模型带命名空间斜杠（opencode + anthropic/claude-sonnet）
  const fromSnapshotNamespace = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [
              {
                provider: "opencode",
                status: "ready",
                enabled: true,
                models: [{ id: "anthropic/claude-sonnet", isSelectable: true, isDefault: true }],
              },
            ],
          };
        },
      },
    },
    "/tmp/repo-opencode-snapshot",
    [],
  );
  assert.equal(fromSnapshotNamespace, "opencode/anthropic/claude-sonnet"); // 首段严格为 opencode

  // 3) resolveDefaultProviderModel：agentProfiles 显式配置带命名空间斜杠的模型
  const fromProfileNamespace = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [
              {
                provider: "opencode",
                status: "loading",
                enabled: true,
              },
            ],
          };
        },
      },
      config: {
        async get() {
          return {
            config: {
              agentProfiles: [
                {
                  id: "oc-sonnet",
                  name: "OpenCode Sonnet",
                  provider: "opencode",
                  model: "anthropic/claude-sonnet",
                },
              ],
            },
          };
        },
      },
    },
    "/tmp/repo-opencode-profile",
    [],
  );
  assert.equal(fromProfileNamespace, "opencode/anthropic/claude-sonnet"); // 保留 opencode Provider 与完整子模型 ID

  // 4) resolveDefaultProviderModel：已带当前 Provider 前缀的 defaultModel（pi/custom-v1）不重复拼接
  const fromSamePrefixDefault = await resolveDefaultProviderModel(
    {
      providers: {
        async snapshot() {
          return {
            entries: [
              {
                provider: "pi",
                status: "ready",
                enabled: true,
                defaultModel: "pi/custom-v1",
              },
            ],
          };
        },
      },
    },
    "/tmp/repo-pi-default",
    [],
  );
  assert.equal(fromSamePrefixDefault, "pi/custom-v1"); // 兼容已含当前 Provider 前缀的模型
});

test("P1-3: findConflictingWorkspaceRootTitleRepoAlias 与 buildWorkspaceRootSessionCreateOptions 拦截误落子仓标题并验证合法标题留在聚合区", () => {
  const repos = [
    {
      id: "r-a", // 子仓 A 唯一标识
      projectId: "proj-a", // 子仓 A 项目标识
      alias: "svc-a", // 子仓 A 展示别名
      repoRoot: "/repos/svc-a", // 子仓 A 主仓路径
      worktreePath: "/multi/ws-1/svc-a", // 子仓 A 工作树路径
      baseBranch: "main", // 子仓 A 基线分支
      branch: "feat/a", // 子仓 A 当前分支
    },
    {
      id: "r-b", // 子仓 B 唯一标识
      projectId: "proj-b", // 子仓 B 项目标识
      alias: "svc-b", // 子仓 B 展示别名
      repoRoot: "/repos/svc-b", // 子仓 B 主仓路径
      worktreePath: "/multi/ws-1/svc-b", // 子仓 B 工作树路径
      baseBranch: "main", // 子仓 B 基线分支
      branch: "feat/b", // 子仓 B 当前分支
    },
  ];

  // 1) 单仓前缀与带角色前缀的已知子仓标题必须被拦截并准确指出冲突 alias
  assert.equal(findConflictingWorkspaceRootTitleRepoAlias("[svc-a] 排查", repos), "svc-a");
  assert.equal(findConflictingWorkspaceRootTitleRepoAlias("[rd] [svc-a] 排查", repos), "svc-a");
  assert.throws(
    () =>
      buildWorkspaceRootSessionCreateOptions({
        providerModel: "antigravity/claude-opus-5-5",
        title: "[svc-a] 排查",
        repos,
      }),
    /svc-a/, // 构参防御校验抛出含冲突子仓名的明确错误
  );
  assert.throws(
    () =>
      buildWorkspaceRootSessionCreateOptions({
        providerModel: "antigravity/claude-opus-5-5",
        title: "[rd] [svc-a] 排查",
        repos,
      }),
    /svc-a/, // 带前导角色前缀同样被拦截
  );

  // 2) 普通自定义标题、非子仓方括号前缀与双仓前缀放行
  const allowedTitles = ["跨仓架构梳理", "[需求] 排查", "[svc-a][svc-b] 联调"] as const;
  for (const title of allowedTitles) {
    assert.equal(findConflictingWorkspaceRootTitleRepoAlias(title, repos), null); // 全部合法放行
  }

  // 3) 用 buildWorkspaceRootSessionCreateOptions 构参生成的聚合根会话，经 partitionMultiRepoAgents 真实断言全部留在聚合区
  const rootAgents: AgentLike[] = allowedTitles.map((title, idx) => {
    const built = buildWorkspaceRootSessionCreateOptions({
      providerModel: "antigravity/claude-opus-5-5",
      title,
      repos,
    });
    assert.equal(built.title, title); // 原样保留合法标题
    return {
      id: `root-agent-${idx + 1}`,
      hostId: "host-1",
      workspaceId: "ws-1",
      provider: "antigravity",
      model: "claude-opus-5-5",
      status: "idle",
      cwd: "/multi/ws-1", // 聚合根目录，无任何子仓 labels/metadata
      title: built.title,
      createdAt: "2026-11-30T12:00:00.000Z",
    };
  });

  const partition = partitionMultiRepoAgents(rootAgents, repos); // 真实调用分区函数验证归位结果
  assert.deepEqual(
    partition.unassignedAgents.map((a) => a.id),
    ["root-agent-1", "root-agent-2", "root-agent-3"], // 3 个放行标题的聚合根会话全部留在聚合区
  );
  assert.equal(partition.repoGroups[0]?.agents.length, 0); // svc-a 子仓桶必须为 0
  assert.equal(partition.repoGroups[1]?.agents.length, 0); // svc-b 子仓桶必须为 0
});
// 改动原因：双向合并保留 MRA-001 选型/标题隔离单测与 MRS-001 1-repo 分组切换单测；业务背景：确保 rebase 零测试丢失；影响范围：tests/sidebar-model.test.ts
test("TC-MRS001-15/13/16: 1-repo 容器按 repos[0].worktreePath/projectId 归组、真实分支展示与 1→2 自动切多仓分组", () => { // 改动原因：补充 MRS-001 侧栏 1-repo 归组、分支与 1→2 拓扑切换单测；业务背景：确保新建 1-repo 容器无缝归属原项目分组且挂载第 2 仓后自动升入多仓分组；影响范围：sidebar-model.ts
  const repoOrder: MultiRepoMeta["repos"][number] = { // 构造 1-repo 容器的唯一子仓元数据
    id: "repo-order",
    projectId: "proj-order-real",
    alias: "order-center",
    repoRoot: "/repos/order-center",
    worktreePath: "/multi/ws-order-one/order-center",
    baseBranch: "main",
    branch: "feat/order-lifecycle",
  }; // 结束首仓元数据
  const repoPay: MultiRepoMeta["repos"][number] = { // 构造挂载后新增的第二子仓元数据
    id: "repo-pay",
    projectId: "proj-pay-real",
    alias: "pay-center",
    repoRoot: "/repos/pay-center",
    worktreePath: "/multi/ws-order-one/pay-center",
    baseBranch: "main",
    branch: "feat/order-lifecycle",
  }; // 结束次仓元数据

  const oneRepoMeta: MultiRepoMeta = { // 1-repo 容器元数据
    version: 1,
    kind: "multi-repo",
    slug: "ws-order-one",
    rootDir: "/multi/ws-order-one",
    repos: [repoOrder],
    reviewedHashes: {},
    serviceAuditLog: [],
  }; // 结束 1-repo 元数据

  const wsNativeOrder = makeWorkspace({ // 同仓库的原生单仓工作区
    id: "ws-native-order",
    projectId: "proj-order-real",
    projectDisplayName: "order-center",
    projectRootPath: "/repos/order-center",
    directory: "/repos/order-center",
    branch: "main",
    title: "Native Order",
  }); // 结束原生单仓
  const wsOneRepoContainer = makeWorkspace({ // 1-repo 容器工作区（宿主侧为普通 directory，branch 为空，projectId 为合成目录 ID）
    id: "ws-container-one",
    projectId: "proj-synthetic-dir",
    projectDisplayName: "ws-order-one",
    projectRootPath: "/multi/ws-order-one",
    projectKind: "directory",
    directory: "/multi/ws-order-one",
    kind: "directory",
    branch: undefined,
    title: "Order Lifecycle",
  }); // 结束 1-repo 容器工作区

  const oneRepoMap = new Map<string, MultiRepoMeta>([
    [toHostScopedKey("host-1", wsOneRepoContainer.id), oneRepoMeta],
  ]);

  // 1) splitMultiAndSingleWorkspaces：1-repo 容器归入单仓组并与同 projectId 原生单仓合并
  const splitOne = splitMultiAndSingleWorkspaces([wsNativeOrder, wsOneRepoContainer], oneRepoMap);
  assert.equal(splitOne.multiWorkspaces.length, 0); // 1-repo 不落入多仓列表
  assert.deepEqual(
    splitOne.singleWorkspaces.map((w) => w.id),
    ["ws-native-order", "ws-container-one"],
  ); // 两个工作区均在单仓列表
  assert.equal(splitOne.singleGroups.length, 1); // 经 repos[0].projectId 合并进同一项目分组
  assert.equal(splitOne.singleGroups[0]!.projectId, "proj-order-real"); // 保留真实项目 ID

  // 2) resolveSingleWorkspaceGitProbeDir：1-repo 传 repos[0].worktreePath（空时回退 repoRoot），原生单仓传 directory
  assert.equal(
    resolveSingleWorkspaceGitProbeDir(wsOneRepoContainer, oneRepoMeta),
    "/multi/ws-order-one/order-center",
  ); // 优先使用 repos[0].worktreePath
  assert.equal(
    resolveSingleWorkspaceGitProbeDir(wsOneRepoContainer, {
      ...oneRepoMeta,
      repos: [{ ...repoOrder, worktreePath: "" }],
    }),
    "/repos/order-center",
  ); // worktreePath 为空时安全回退 repos[0].repoRoot
  assert.equal(resolveSingleWorkspaceGitProbeDir(wsNativeOrder, null), "/repos/order-center"); // 原生单仓不变

  // 3) resolveSingleWorkspaceBranch / Label：1-repo 优先读取 repos[0].branch，避免宿主 directory 无 branch 显示空白/HEAD
  assert.equal(resolveSingleWorkspaceBranch(wsOneRepoContainer, oneRepoMeta), "feat/order-lifecycle"); // 展示真实子仓分支
  assert.equal(resolveSingleWorkspaceBranchLabel(wsOneRepoContainer, oneRepoMeta), "feat/order-lifecycle"); // 标签与真实分支一致
  assert.equal(resolveSingleWorkspaceBranchLabel(wsNativeOrder, null), "main"); // 原生单仓读取 workspace.branch
  assert.equal(
    resolveSingleWorkspaceBranchLabel(makeWorkspace({ id: "ws-no-branch", branch: undefined }), null),
    "HEAD",
  ); // 均缺失时回退 HEAD

  // 4) buildUnifiedSidebarModel（gitInfo 已就绪）：用 repos[0].worktreePath 命中 gitProjectByScopedDir，与原生单仓合并同一项目分组
  const gitMap = new Map<string, GitProjectResolution | null>([
    [
      toHostScopedKey("host-1", "/repos/order-center"),
      { commonDir: "/repos/order-center/.git", repoName: "order-center" },
    ],
    [
      toHostScopedKey("host-1", "/multi/ws-order-one/order-center"),
      { commonDir: "/repos/order-center/.git", repoName: "order-center" },
    ],
  ]); // 结束 git 映射
  const projects = [
    {
      id: "proj-order-real",
      hostId: "host-1",
      key: "host-1:proj-order-real",
      displayName: "order-center",
      rootPath: "/repos/order-center",
      kind: "git" as const, // 改动原因：收窄字面量类型以匹配 ProjectSnapshotLike；业务背景：消除 tsc 严格类型告警；影响范围：sidebar-model.test.ts
    },
  ]; // 结束项目快照
  const agNative = makeAgent({ id: "ag-native", workspaceId: wsNativeOrder.id }); // 确保原生单仓不被空工作区规则隐藏

  const unifiedWithGit = buildUnifiedSidebarModel({
    workspaces: [wsNativeOrder, wsOneRepoContainer],
    multiRepoMap: oneRepoMap,
    agents: [agNative],
    projects,
    gitProjectByScopedDir: gitMap,
  }); // 构建含 gitInfo 的统一模型
  assert.equal(unifiedWithGit.unifiedItems.length, 1); // 合并为唯一 1 个项目分组
  assert.equal(unifiedWithGit.unifiedItems[0]!.kind, "project-group"); // 归属项目分组
  if (unifiedWithGit.unifiedItems[0]!.kind === "project-group") {
    assert.equal(unifiedWithGit.unifiedItems[0]!.displayName, "order-center"); // 展示真实 Git 仓名
    assert.equal(unifiedWithGit.unifiedItems[0]!.projectId, "proj-order-real"); // 分组绑定真实项目 ID
    assert.deepEqual(
      unifiedWithGit.unifiedItems[0]!.entries.map((e) => e.workspace.id),
      ["ws-native-order", "ws-container-one"],
    ); // 原生单仓与 1-repo 容器同组展示
  }

  // 5) buildUnifiedSidebarModel（gitInfo 尚未返回）：通过 repos[0].projectId 匹配项目快照归入同组，不落入合成目录名
  const unifiedPendingGit = buildUnifiedSidebarModel({
    workspaces: [wsOneRepoContainer, wsNativeOrder],
    multiRepoMap: oneRepoMap,
    agents: [agNative],
    projects,
  }); // 不传 gitProjectByScopedDir 模拟探测进行中
  assert.equal(unifiedPendingGit.unifiedItems.length, 1); // 依然合并为同一项目分组
  if (unifiedPendingGit.unifiedItems[0]!.kind === "project-group") {
    assert.equal(unifiedPendingGit.unifiedItems[0]!.projectId, "proj-order-real"); // 用 repos[0].projectId 而非合成目录 projectId
    assert.equal(unifiedPendingGit.unifiedItems[0]!.displayName, "order-center"); // 展示真实项目名而非 ws-order-one
  }

  // 6) 1→2 拓扑变更：挂载第二服务后自动从单仓项目分组切换为多仓工作区分组
  const twoRepoMeta: MultiRepoMeta = { ...oneRepoMeta, repos: [repoOrder, repoPay] }; // 1→2 拓扑升级
  const twoRepoMap = new Map<string, MultiRepoMeta>([
    [toHostScopedKey("host-1", wsOneRepoContainer.id), twoRepoMeta],
  ]);
  const splitTwo = splitMultiAndSingleWorkspaces([wsNativeOrder, wsOneRepoContainer], twoRepoMap);
  assert.equal(splitTwo.multiWorkspaces.length, 1); // 升入多仓列表
  assert.equal(splitTwo.multiWorkspaces[0]!.workspace.id, wsOneRepoContainer.id); // 精准命中目标容器
  assert.equal(splitTwo.singleWorkspaces.length, 1); // 单仓仅剩原生单仓

  const unifiedTwo = buildUnifiedSidebarModel({
    workspaces: [wsNativeOrder, wsOneRepoContainer],
    multiRepoMap: twoRepoMap,
    agents: [agNative],
    projects,
    gitProjectByScopedDir: gitMap,
  }); // 构建 1→2 后统一模型
  assert.equal(unifiedTwo.unifiedItems.length, 2); // 拆分为 1 个单仓项目组 + 1 个多仓工作区
  assert.equal(unifiedTwo.unifiedItems[0]!.kind, "project-group"); // 原生单仓留在项目组
  assert.equal(unifiedTwo.unifiedItems[1]!.kind, "multi-repo"); // 容器自动切换为多仓分组
  if (unifiedTwo.unifiedItems[1]!.kind === "multi-repo") {
    assert.equal(unifiedTwo.unifiedItems[1]!.entry.workspace.id, wsOneRepoContainer.id); // ID 精确一致
    assert.equal(unifiedTwo.unifiedItems[1]!.entry.isMultiRepo, true); // 标记为多仓形态
  }
}); // 结束 TC-MRS001-15/13/16 侧栏单测

test("BO-01: 仅放行 paseo-bots 真实托管目录后台工作区，严格隔离 displayName 伪装/普通后台/归档项并保持多 Host 隔离", () => { // 改动原因：新增 BO-01 回归测试；业务背景：paseo-bots v0.3.1 将每 Bot 工作区标记为 background:true 导致侧栏 Bots 栏不显示会话；影响范围：isPaseoBotsManagedPath / isVisibleSidebarWorkspace / buildUnifiedSidebarModel / MultiRepoSidebar.tsx
  const realBotRoot = "/Users/didi/.paseo/plugin-data/paseo-bots/shared/Bots"; // paseo-bots v0.3.1 真实共享 Bots 项目根目录
  const realBotDirLed = `${realBotRoot}/bot-mwx9dpsm4g5z`; // 真实 led Bot 工作区目录
  const realBotDirFe = `${realBotRoot}/bot-mwyhrc2jo9ck`; // 真实 fe Bot 工作区目录

  assert.equal(isPaseoBotsManagedPath(realBotRoot), true); // 共享 Bots 根目录本身命中白名单
  assert.equal(isPaseoBotsManagedPath(realBotDirLed), true); // 单 Bot 子目录命中白名单
  assert.equal(isPaseoBotsManagedPath("/Users/didi/.paseo/plugin-data/personal-assistants/bots"), true); // personal-assistants Bots 根目录命中白名单
  assert.equal(
    isPaseoBotsManagedPath("/Users/didi/.paseo/plugin-data/personal-assistants/bots/primary/workspace"),
    true,
  ); // personal-assistants 单 Bot 工作区命中白名单
  assert.equal(
    isPaseoBotsManagedPath("/Users/didi/.paseo/plugin-data/personal-assistants/bots/primary"),
    false,
  ); // personal-assistants 非 workspace 中间目录不放行
  assert.equal(
    isPaseoBotsManagedPath("/Users/didi/.paseo/plugin-data/personal-assistants/bots/primary/workspace/nested"),
    false,
  ); // personal-assistants 深层嵌套目录绝不放行
  assert.equal(isPaseoBotsManagedPath("/tmp/custom/Bots"), false); // 同名 Bots 但非 paseo-bots 目录绝不命中
  assert.equal(isPaseoBotsManagedPath(`${realBotDirLed}/nested/repo`), false); // 更深层嵌套子目录绝不放行

  const wsBotsRealBg = makeWorkspace({ // 真实 paseo-bots v0.3.1 后台工作区（led）
    id: "wks_shared_bot", // 使用相同裸 ID 测试多 Host 隔离
    hostId: "host-1",
    projectId: "prj_bots_1",
    projectDisplayName: "Bots",
    projectRootPath: realBotRoot,
    directory: realBotDirLed,
    kind: "directory",
    title: "led",
    background: true,
    archivingAt: null,
  });
  const wsBotsRealHost2 = makeWorkspace({ // host-2 同裸 ID Bots 后台工作区，验证跨 Host 隔离
    id: "wks_shared_bot",
    hostId: "host-2",
    projectId: "prj_bots_2",
    projectDisplayName: "Bots",
    projectRootPath: realBotRoot,
    directory: realBotDirFe,
    kind: "directory",
    title: "fe",
    background: true,
    archivingAt: null,
  });
  const wsBotsVisibleLegacy = makeWorkspace({ // 兼容既有非后台可见 Bots 工作区
    id: "wks_bots_legacy",
    hostId: "host-1",
    projectId: "prj_bots_legacy",
    projectDisplayName: "Bots",
    projectRootPath: "/Users/me/.paseo/plugins/paseo-bots/shared/Bots",
    directory: "/Users/me/.paseo/plugins/paseo-bots/shared/Bots",
    kind: "directory",
    background: false,
    archivingAt: null,
  });
  const wsBotsArchiving = makeWorkspace({ // 正在归档的 Bots 后台工作区必须保持隐藏
    id: "wks_bots_archiving",
    hostId: "host-1",
    projectId: "prj_bots_1",
    projectDisplayName: "Bots",
    projectRootPath: realBotRoot,
    directory: `${realBotRoot}/bot-archiving`,
    kind: "directory",
    background: true,
    archivingAt: "2026-12-01T15:00:00.000Z",
  });
  const wsFakeDisplayNameBg = makeWorkspace({ // 仅 displayName === "Bots" 的普通后台目录必须保持隐藏
    id: "wks_fake_bots_bg",
    hostId: "host-1",
    projectId: "prj_fake",
    projectDisplayName: "Bots",
    projectRootPath: "/Users/didi/work/Bots",
    directory: "/Users/didi/work/Bots",
    kind: "directory",
    background: true,
    archivingAt: null,
  });
  const wsNormalBg = makeWorkspace({ // 普通后台工作区（非 Bots）必须保持隐藏
    id: "wks_normal_bg",
    hostId: "host-1",
    projectId: "prj_repo",
    projectDisplayName: "paseo-plugins",
    projectRootPath: "/Users/didi/paseo-plugins",
    directory: "/Users/didi/paseo-plugins",
    kind: "worktree",
    background: true,
    archivingAt: null,
  });
  const wsBotsNonDirKind = makeWorkspace({ // 非 directory 类型即使路径邻近也不按 Bots 后台放行
    id: "wks_bots_worktree_bg",
    hostId: "host-1",
    projectId: "prj_bots_1",
    projectDisplayName: "Bots",
    projectRootPath: realBotRoot,
    directory: realBotDirLed,
    kind: "worktree",
    background: true,
    archivingAt: null,
  });

  assert.equal(isVisibleSidebarWorkspace(wsBotsRealBg), true); // 放行 host-1 有效 Bots 后台工作区
  assert.equal(isVisibleSidebarWorkspace(wsBotsRealHost2), true); // 放行 host-2 有效 Bots 后台工作区
  assert.equal(isVisibleSidebarWorkspace(wsBotsVisibleLegacy), true); // 兼容现有可见 Bots 项
  assert.equal(isVisibleSidebarWorkspace(wsBotsArchiving), false); // 正在归档项保持隐藏
  assert.equal(isVisibleSidebarWorkspace(wsFakeDisplayNameBg), false); // 绝不凭 displayName 放开其他后台目录
  assert.equal(isVisibleSidebarWorkspace(wsNormalBg), false); // 普通后台工作区保持隐藏
  assert.equal(isVisibleSidebarWorkspace(wsBotsNonDirKind), false); // 非 directory 类型后台工作区保持隐藏

  const filteredWorkspaces = [
    wsBotsRealBg,
    wsBotsRealHost2,
    wsBotsVisibleLegacy,
    wsBotsArchiving,
    wsFakeDisplayNameBg,
    wsNormalBg,
    wsBotsNonDirKind,
  ].filter(isVisibleSidebarWorkspace);

  const agHost1Visible = makeAgent({ // host-1 Bot 主会话（background: false，携带 paseo-bots.bot 标签）
    id: "ag_shared", // 与 host-2 使用同裸 ID 测试隔离
    hostId: "host-1",
    workspaceId: "wks_shared_bot",
    provider: "antigravity/gemini-4-neon",
    title: "led 调度会话",
    cwd: realBotDirLed,
    background: false,
    labels: { "paseo-bots.bot": "bot-mwx9dpsm4g5z" },
  });
  const agHost2Visible = makeAgent({ // host-2 Bot 主会话
    id: "ag_shared",
    hostId: "host-2",
    workspaceId: "wks_shared_bot",
    provider: "antigravity/gemini-4-hydrogen",
    title: "fe 开发会话",
    cwd: realBotDirFe,
    background: false,
    labels: { "paseo-bots.bot": "bot-mwyhrc2jo9ck" },
  });
  const agHiddenBg = makeAgent({ // 后台 Agent 仍由 visibleAgent 过滤
    id: "ag_bg_hidden",
    hostId: "host-1",
    workspaceId: "wks_shared_bot",
    cwd: realBotDirLed,
    background: true,
  });

  const model = buildUnifiedSidebarModel({ // 构建侧栏模型验证 botsEntries 呈现与 Host 隔离
    workspaces: filteredWorkspaces,
    multiRepoMap: new Map(),
    agents: [agHost1Visible, agHost2Visible].filter((a) => !a.background), // 模拟 MultiRepoSidebar visibleAgent 过滤
  });

  assert.equal(model.workspaceEntries.length, 0); // Bots 工作区不进入普通项目列表
  assert.equal(model.unifiedItems.length, 0); // 不污染统一项目分组
  assert.equal(model.botsEntries.length, 3); // host-1 真实 + host-2 真实 + 既有可见 Bots
  const host1Entry = model.botsEntries.find((e) => e.scopedKey === toHostScopedKey("host-1", "wks_shared_bot"));
  const host2Entry = model.botsEntries.find((e) => e.scopedKey === toHostScopedKey("host-2", "wks_shared_bot"));
  assert.ok(host1Entry, "host-1 Bots 工作区应保留在 botsEntries");
  assert.ok(host2Entry, "host-2 Bots 工作区应保留在 botsEntries");
  assert.deepEqual(host1Entry.agentForest.map((n) => n.key), [toHostScopedKey("host-1", "ag_shared")]); // host-1 仅归属自身会话
  assert.deepEqual(host2Entry.agentForest.map((n) => n.key), [toHostScopedKey("host-2", "ag_shared")]); // host-2 仅归属自身会话
  assert.equal(Boolean(agHiddenBg.background), true); // 确认后台 Agent 仍被过滤条件排除

  const sidebarSource = fs.readFileSync( // 检查 MultiRepoSidebar.tsx 确实接入 isVisibleSidebarWorkspace 且保留 !a.background
    path.join(path.dirname(new URL(import.meta.url).pathname), "..", "client", "sidebar", "MultiRepoSidebar.tsx"),
    "utf8",
  );
  assert.match(sidebarSource, /const\s+visibleWorkspace\s*=\s*\([^)]*\)\s*=>\s*isVisibleSidebarWorkspace\(/); // 工作区可见性委托给纯函数
  assert.match(sidebarSource, /const\s+visibleAgent\s*=\s*\([^)]*\)\s*=>\s*![a-zA-Z0-9_]+\.background\b/); // 维持 Agent 后台过滤不变
}); // 结束 BO-01 回归单测

test("BO-02: Bots 展示受管工作区非空 title（不回退 slug/provider）且无搜索时独立保留自由对话入口", () => { // 改动原因：新增 BO-02 TDD 回归单测；业务背景：固定 Bots 行需显示「Bot 名称 · 会话标题」区分同名会话，且自由对话入口不再借位 Bots 标题；影响范围：sidebar-model.ts / sidebar-model.test.ts
  const realBotRoot = "/Users/didi/.paseo/plugin-data/paseo-bots/shared/Bots"; // paseo-bots v0.3.1 真实托管根路径
  const wsFe = makeWorkspace({ // fe Bot 工作区（title 写入真实 bot.name，name 为内部目录 slug）
    id: "wks_bot_fe",
    projectId: "prj_bots",
    projectDisplayName: "Bots",
    projectRootPath: realBotRoot,
    directory: `${realBotRoot}/bot-mwyhrc2jo9ck`,
    kind: "directory",
    name: "bot-mwyhrc2jo9ck",
    title: "fe",
    background: true,
  });
  const wsLed = makeWorkspace({ // led Bot 工作区（改名/首尾空白均应被规范化读取）
    id: "wks_bot_led",
    projectId: "prj_bots",
    projectDisplayName: "Bots",
    projectRootPath: realBotRoot,
    directory: `${realBotRoot}/bot-mwx9dpsm4g5z`,
    kind: "directory",
    name: "bot-mwx9dpsm4g5z",
    title: "  led  ",
    background: true,
  });
  const wsMissingTitle = makeWorkspace({ // title 缺失或纯空白时绝不把 slug 或 projectDisplayName 当 Bot 名称
    id: "wks_bot_missing",
    projectId: "prj_bots",
    projectDisplayName: "Bots",
    projectRootPath: realBotRoot,
    directory: `${realBotRoot}/bot-missing`,
    kind: "directory",
    name: "bot-missing",
    title: "   ",
    background: true,
  });
  const wsNullTitle = makeWorkspace({ // title 为 null 时也应返回 null
    id: "wks_bot_null",
    projectId: "prj_bots",
    projectDisplayName: "Bots",
    projectRootPath: realBotRoot,
    directory: `${realBotRoot}/bot-null`,
    kind: "directory",
    name: "bot-null",
    title: null,
    background: true,
  });
  const wsOrdinaryNamedBots = makeWorkspace({ // 历史/普通同名 Bots 目录（非 paseo-bots 托管）绝不能把工作区 title 当 Bot 名称
    id: "wks_ordinary_bots_dir",
    projectId: "prj_bots_ordinary",
    projectDisplayName: "Bots",
    projectRootPath: "/Users/me/work/Bots",
    directory: "/Users/me/work/Bots",
    kind: "directory",
    name: "Bots",
    title: "My Custom Folder",
    background: false,
  });
  const wsNonDirBots = makeWorkspace({ // 非 directory 工作区即使路径邻近也不读取 Bot 名称
    id: "wks_non_dir_bots",
    projectId: "prj_bots",
    projectDisplayName: "Bots",
    projectRootPath: realBotRoot,
    directory: `${realBotRoot}/bot-worktree`,
    kind: "worktree",
    name: "bot-worktree",
    title: "fake-bot",
    background: false,
  });

  // 1. 解析受管工作区 Bot 名称：只取非空 title，绝不回退内部目录 slug，普通同名目录返回 null
  assert.equal(resolveBotWorkspaceDisplayName(wsFe), "fe");
  assert.equal(resolveBotWorkspaceDisplayName(wsLed), "led");
  assert.equal(resolveBotWorkspaceDisplayName(wsMissingTitle), null);
  assert.equal(resolveBotWorkspaceDisplayName(wsNullTitle), null);
  assert.equal(resolveBotWorkspaceDisplayName(wsOrdinaryNamedBots), null);
  assert.equal(resolveBotWorkspaceDisplayName(wsNonDirBots), null);

  // 2. 格式化直属会话标题：有 Bot 名称时拼接「Bot 名称 · 会话标题」，缺失或非受管目录时正常展示会话标题，不把 provider 当 Bot 名称
  const agFeHello = makeAgent({ id: "ag_fe", workspaceId: wsFe.id, provider: "codex", title: "hello" });
  const agLedHello = makeAgent({ id: "ag_led", workspaceId: wsLed.id, provider: "codex", title: "hello" });
  const agMissingTitle = makeAgent({ id: "ag_miss", workspaceId: wsMissingTitle.id, provider: "codex", title: "介绍一下你自己" });
  const agNoSessionTitle = makeAgent({ id: "ag_empty", workspaceId: wsFe.id, provider: "codex", title: null });
  const agMissingBoth = makeAgent({ id: "ag_both_miss", workspaceId: wsNullTitle.id, provider: "codex", title: null });
  const agOrdinaryBots = makeAgent({ id: "ag_ord_bots", workspaceId: wsOrdinaryNamedBots.id, provider: "codex", title: "hello" });

  assert.equal(formatDirectAgentRowTitle(agFeHello, resolveBotWorkspaceDisplayName(wsFe)), "fe · hello");
  assert.equal(formatDirectAgentRowTitle(agLedHello, resolveBotWorkspaceDisplayName(wsLed)), "led · hello");
  assert.equal(formatDirectAgentRowTitle(agMissingTitle, resolveBotWorkspaceDisplayName(wsMissingTitle)), "介绍一下你自己");
  assert.equal(formatDirectAgentRowTitle(agNoSessionTitle, resolveBotWorkspaceDisplayName(wsFe)), "fe · codex");
  assert.equal(formatDirectAgentRowTitle(agMissingBoth, resolveBotWorkspaceDisplayName(wsNullTitle)), "codex");
  assert.equal(formatDirectAgentRowTitle(agOrdinaryBots, resolveBotWorkspaceDisplayName(wsOrdinaryNamedBots)), "hello");
  // 普通项目与 .paseo-chat 行不传 botName 时保持原样
  assert.equal(formatDirectAgentRowTitle(agFeHello), "hello");

  // 3. 改名自动随 workspace snapshot 更新（仅变更 workspace.title 即可更新展示名）
  const wsFeRenamed = { ...wsFe, title: "fe-v2" };
  assert.equal(formatDirectAgentRowTitle(agFeHello, resolveBotWorkspaceDisplayName(wsFeRenamed)), "fe-v2 · hello");

  // 4. 搜索过滤兼容：输入「fe · hello」或「fe」或「hello」均应命中对应 Bot 条目
  const fullFormattedModel = buildUnifiedSidebarModel({
    workspaces: [wsFe, wsLed],
    multiRepoMap: new Map(),
    agents: [agFeHello, agLedHello],
    searchQuery: "fe · hello",
  });
  assert.deepEqual(fullFormattedModel.botsEntries.map((e) => e.workspace.id), [wsFe.id]);

  // 5. 自由对话固定区显隐：无搜索时即便 0 条自由对话也保留独立「自由对话」入口；搜索时沿用现有匹配惯例
  assert.equal(shouldShowPinnedChatSection({ searchQuery: "", chatEntryCount: 0 }), true);
  assert.equal(shouldShowPinnedChatSection({ searchQuery: "   ", chatEntryCount: 0 }), true);
  assert.equal(shouldShowPinnedChatSection({ searchQuery: "", chatEntryCount: 2 }), true);
  assert.equal(shouldShowPinnedChatSection({ searchQuery: "fe", chatEntryCount: 0 }), false);
  assert.equal(shouldShowPinnedChatSection({ searchQuery: "自由对话", chatEntryCount: 0 }), true);
  assert.equal(shouldShowPinnedChatSection({ searchQuery: "hello", chatEntryCount: 1 }), true);
}); // 结束 BO-02 回归单测

test("TC-SSF001-04..08: 省参保 default、原型键防御、按状态全层级/跨仓 effectiveBucket 排序、折叠分区、深层穿透与单仓搜索展开", async () => { // 改动原因：补齐 SSF-001 纯模型 RED 反例单测；业务背景：覆盖 TC-SSF001-04..08 纯模型部分；影响范围：sidebar-status.ts、sidebar-model.ts
  const statusMod = (await import("../client/sidebar/sidebar-status")) as Record<string, unknown>; // 动态导入新增零 RN 状态模块
  const modelMod = (await import("../client/sidebar/sidebar-model")) as Record<string, unknown>; // 动态读取侧栏模型新增导出

  const normalizeBucket = statusMod.normalizeBucket as ((v: unknown) => string) | undefined; // 归一化函数
  const getBucketRank = statusMod.getBucketRank as ((v: unknown) => number) | undefined; // 权重函数
  const isInactiveBucket = statusMod.isInactiveBucket as ((v: unknown) => boolean) | undefined; // 未活跃判定函数
  assert.equal(typeof normalizeBucket, "function", "必须导出 normalizeBucket"); // 断言状态模块存在
  assert.equal(typeof getBucketRank, "function", "必须导出 getBucketRank"); // 断言权重函数存在
  assert.equal(typeof isInactiveBucket, "function", "必须导出 isInactiveBucket"); // 断言未活跃判定存在
  if (!normalizeBucket || !getBucketRank || !isInactiveBucket) return; // 收窄类型

  // 1. 原型链键防御与 5 档权重排序
  for (const protoKey of ["constructor", "toString", "__proto__", "valueOf", "unknown", null, undefined]) { // 遍历原型链与坏值
    assert.equal(normalizeBucket(protoKey), "done"); // 必须安全归一为 done
    assert.equal(getBucketRank(protoKey), 4); // 权重必须为 4
    assert.equal(isInactiveBucket(protoKey), true); // 必须视为未活跃
  } // 结束原型键检查
  assert.deepEqual(
    ["done", "attention", "running", "failed", "needs_input"].map((b) => getBucketRank(b)),
    [4, 3, 2, 1, 0],
  ); // 校验 5 档优先级顺序

  // 2. 省参保留 default（保护 review-comments-model 等既有调用方）
  const agOldFail = makeAgent({ id: "ag-old-fail", workspaceId: "ws-1", status: "error", createdAt: "2026-12-02T09:00:00Z", lastActivityAt: "2026-12-02T09:00:00Z" }); // 先插入的失败会话
  const agNewDone = makeAgent({ id: "ag-new-done", workspaceId: "ws-1", status: "idle", createdAt: "2026-12-02T10:00:00Z", lastActivityAt: "2026-12-02T10:00:00Z" }); // 后插入的空闲会话
  const omittedForest = buildAgentForest([agNewDone, agOldFail]); // 省参调用
  const defaultForest = buildAgentForest([agNewDone, agOldFail], "default"); // 显式 default 调用
  assert.deepEqual(omittedForest.map((n) => n.agent.id), defaultForest.map((n) => n.agent.id)); // 省参必须严格等价于 default

  // 3. status 全层级排序、非法 lastActivityAt 回退 createdAt、双缺失置尾、>=3 层深树与跨仓四态 effectiveBucket 继承
  const resolveAgentNodeEffectiveBucket = modelMod.resolveAgentNodeEffectiveBucket as ((node: AgentTreeNode<AgentLike>) => string) | undefined; // 节点有效态函数
  const resolveWorkspaceEntryEffectiveBucket = modelMod.resolveWorkspaceEntryEffectiveBucket as ((entry: unknown) => string) | undefined; // 工作区有效态函数
  const resolveProjectGroupEffectiveBucket = modelMod.resolveProjectGroupEffectiveBucket as ((group: unknown) => string) | undefined; // 项目组有效态函数
  const nodeContainsAgentKey = modelMod.nodeContainsAgentKey as ((node: AgentTreeNode<AgentLike>, key: string | null) => boolean) | undefined; // 子树包含判断函数
  const partitionInactiveItems = modelMod.partitionInactiveItems as (<T>(p: { items: readonly T[]; isInactive: (i: T) => boolean; isExempt: (i: T) => boolean; expanded: boolean }) => { visibleItems: readonly T[]; foldedItems: readonly T[]; collapsibleCount: number; showFoldRow: boolean }) | undefined; // 分区函数
  const collectActiveSelectionExpandedKeys = modelMod.collectActiveSelectionExpandedKeys as ((p: { model: unknown; activeWorkspaceKey: string | null; activeAgentKey: string | null }) => { projectGroupKeys: ReadonlySet<string>; multiWorkspaceKeys: ReadonlySet<string>; multiRepoKeys: ReadonlySet<string>; parentAgentKeys: ReadonlySet<string> }) | undefined; // 深层穿透函数

  assert.equal(typeof resolveAgentNodeEffectiveBucket, "function"); // 断言导出
  assert.equal(typeof resolveWorkspaceEntryEffectiveBucket, "function"); // 断言导出
  assert.equal(typeof resolveProjectGroupEffectiveBucket, "function"); // 断言导出
  assert.equal(typeof nodeContainsAgentKey, "function"); // 断言导出
  assert.equal(typeof partitionInactiveItems, "function"); // 断言导出
  assert.equal(typeof collectActiveSelectionExpandedKeys, "function"); // 断言导出
  if (!resolveAgentNodeEffectiveBucket || !resolveWorkspaceEntryEffectiveBucket || !resolveProjectGroupEffectiveBucket || !nodeContainsAgentKey || !partitionInactiveItems || !collectActiveSelectionExpandedKeys) return; // 收窄类型

  // 3.1 本地父节点自身 done，3 层子孙含 needs_input / running，且测试非法 lastActivityAt 回退与双缺失置尾
  const pDoneWithNeed = makeAgent({ id: "p-need", workspaceId: "ws-sort", status: "idle", lastActivityAt: "2026-12-02T08:00:00Z" }); // 自身空闲但孙节点需审批
  const cMidNeed = makeAgent({ id: "c-mid-need", workspaceId: "ws-sort", parentAgentId: "p-need", status: "idle" }); // 中间层空闲子节点
  const gGrandNeed = makeAgent({ id: "g-need", workspaceId: "ws-sort", parentAgentId: "c-mid-need", status: "idle", requiresAttention: true, attentionReason: "permission" }); // 3 层孙节点待审批
  const pDoneOlder = makeAgent({ id: "p-done-older", workspaceId: "ws-sort", status: "idle", lastActivityAt: "2026-12-02T10:00:00Z" }); // 较旧空闲
  const pDoneNewer = makeAgent({ id: "p-done-newer", workspaceId: "ws-sort", status: "idle", lastActivityAt: "not-a-date", createdAt: "2026-12-02T10:05:00Z" }); // 非法 lastActivityAt 回退 createdAt (较新)
  const pDoneNoTime = makeAgent({ id: "p-done-notime", workspaceId: "ws-sort", status: "idle", lastActivityAt: undefined, createdAt: undefined }); // 双缺失置尾
  const pFailed = makeAgent({ id: "p-failed", workspaceId: "ws-sort", status: "error", lastActivityAt: "2026-12-02T07:00:00Z" }); // 报错
  const pRunning = makeAgent({ id: "p-running", workspaceId: "ws-sort", status: "running", lastActivityAt: "2026-12-02T07:00:00Z" }); // 运行中
  const pAttention = makeAgent({ id: "p-attn", workspaceId: "ws-sort", status: "idle", requiresAttention: true, attentionReason: "finished", lastActivityAt: "2026-12-02T07:00:00Z" }); // 待查看

  const statusForest = buildAgentForest(
    [pDoneNoTime, pDoneOlder, pAttention, pDoneNewer, pRunning, pDoneWithNeed, pFailed, cMidNeed, gGrandNeed],
    "status" as SidebarSortMode,
  ); // 按状态构树并排序
  assert.deepEqual(
    statusForest.map((n) => n.agent.id),
    ["p-need", "p-failed", "p-running", "p-attn", "p-done-newer", "p-done-older", "p-done-notime"],
  ); // 验证 5 档顺序 + 孙辈继承 + 非法时间回退 + 双缺失置尾
  assert.equal(resolveAgentNodeEffectiveBucket(statusForest[0]!), "needs_input"); // 祖父节点继承孙节点 needs_input

  // 3.2 跨仓归位：聚合区 m1 自身 done 且本地 children=[]，但归位至子仓的后代分别为 running / needs_input / failed / attention
  const crossRepos = [
    { id: "r-z", projectId: "pz", alias: "repo-z", repoRoot: "/src/z", worktreePath: "/m/repo-z", baseBranch: "main", branch: "main" },
    { id: "r-a", projectId: "pa", alias: "repo-a", repoRoot: "/src/a", worktreePath: "/m/repo-a", baseBranch: "main", branch: "main" },
  ]; // 非字典序子仓定义
  for (const [label, childOverrides, expectedBucket] of [
    ["running", { status: "running" as const }, "running"],
    ["needs_input", { status: "idle" as const, requiresAttention: true, attentionReason: "permission" as const }, "needs_input"],
    ["failed", { status: "error" as const }, "failed"],
    ["attention", { status: "idle" as const, requiresAttention: true, attentionReason: "finished" as const }, "attention"],
  ] as const) {
    const m1 = makeAgent({ id: "m1", workspaceId: "ws-m", status: "idle", title: "Lead", lastActivityAt: "2026-12-02T08:00:00Z" }); // 聚合区空闲父会话
    const mDone = makeAgent({ id: "m-done", workspaceId: "ws-m", status: "idle", title: "Done Sibling", lastActivityAt: "2026-12-02T11:00:00Z" }); // 时间更新但纯空闲兄弟
    const m1Child = makeAgent({ id: "m1-child", workspaceId: "ws-m", parentAgentId: "m1", cwd: "/m/repo-z", title: "Delegated Child", ...childOverrides }); // 跨仓归位子仓后代
    const partitioned = partitionMultiRepoAgents([mDone, m1, m1Child], crossRepos, "status" as SidebarSortMode); // 按状态分区
    assert.deepEqual(partitioned.repoGroups.map((g) => g.repo.alias), ["repo-z", "repo-a"], `${label}: 保持非字典序子仓顺序`); // 子仓原序不变
    assert.deepEqual(partitioned.unassignedForest.map((n) => n.agent.id), ["m1", "m-done"], `${label}: m1 继承跨仓后代紧迫度排前`); // m1 必须排在 m-done 之前
    assert.equal(resolveAgentNodeEffectiveBucket(partitioned.unassignedForest[0]!), expectedBucket, `${label}: effectiveBucket 必须跨仓继承`); // 必须继承跨仓后代状态
    const folded: { // 改动原因：显式标注返回值与参数类型消除 TS7022 闭包窄化推断循环；业务背景：使 RED 单测通过严格 tsc 校验；影响范围：tests/sidebar-model.test.ts
      readonly visibleItems: readonly AgentTreeNode<AgentLike>[];
      readonly foldedItems: readonly AgentTreeNode<AgentLike>[];
      readonly collapsibleCount: number;
      readonly showFoldRow: boolean;
    } = partitionInactiveItems<AgentTreeNode<AgentLike>>({
      items: partitioned.unassignedForest,
      isInactive: (n: AgentTreeNode<AgentLike>) => isInactiveBucket(resolveAgentNodeEffectiveBucket(n)),
      isExempt: () => false,
      expanded: false,
    }); // 检验未活跃折叠判定
    assert.deepEqual(folded.visibleItems.map((n) => n.agent.id), ["m1"], `${label}: m1 绝不进入未活跃折叠条`); // m1 保持可见
    assert.deepEqual(folded.foldedItems.map((n) => n.agent.id), ["m-done"], `${label}: 纯空闲兄弟被折叠`); // 仅 m-done 折叠
  }

  // 4. 全部 5 档排序模式下仅 done 默认折叠
  for (const mode of ["status", "default", "recent_activity", "newest", "name"] as const) {
    const forest = buildAgentForest([pDoneOlder, pAttention, pRunning, pFailed, pDoneWithNeed, cMidNeed, gGrandNeed], mode as SidebarSortMode); // 按当前模式构建森林
    const res: { // 改动原因：显式标注返回值与参数类型消除 TS7022 闭包窄化推断循环；业务背景：使 RED 单测通过严格 tsc 校验；影响范围：tests/sidebar-model.test.ts
      readonly visibleItems: readonly AgentTreeNode<AgentLike>[];
      readonly foldedItems: readonly AgentTreeNode<AgentLike>[];
      readonly collapsibleCount: number;
      readonly showFoldRow: boolean;
    } = partitionInactiveItems<AgentTreeNode<AgentLike>>({
      items: forest,
      isInactive: (n: AgentTreeNode<AgentLike>) => isInactiveBucket(resolveAgentNodeEffectiveBucket(n)),
      isExempt: () => false,
      expanded: false,
    }); // 折叠 done
    assert.deepEqual(res.foldedItems.map((n) => n.agent.id), ["p-done-older"], `${mode}: 仅纯 done 被折叠`); // 验证仅 done 折叠
  }

  // 5. partitionInactiveItems 边界矩阵（[1,2,3] 含 2 选中、唯一选中兜底）
  const items123 = [1, 2, 3]; // 3 条全未活跃样本
  const collapsed123 = partitionInactiveItems({ items: items123, isInactive: () => true, isExempt: (x) => x === 2, expanded: false }); // 折叠态
  assert.deepEqual(collapsed123.visibleItems, [2]); // 仅选中豁免项可见
  assert.deepEqual(collapsed123.foldedItems, [1, 3]); // 其余折叠
  assert.equal(collapsed123.collapsibleCount, 2); // 可折计数 2
  assert.equal(collapsed123.showFoldRow, true); // 展示折叠条
  const expanded123 = partitionInactiveItems({ items: items123, isInactive: () => true, isExempt: (x) => x === 2, expanded: true }); // 展开态
  assert.deepEqual(expanded123.visibleItems, [1, 2, 3]); // 连续有序零重复
  assert.deepEqual(expanded123.foldedItems, []); // 无被折叠项
  assert.equal(expanded123.collapsibleCount, 2); // 计数仍为 2
  assert.equal(expanded123.showFoldRow, true); // 仍展示收起条
  const onlySelected = partitionInactiveItems({ items: [2], isInactive: () => true, isExempt: (x) => x === 2, expanded: false }); // 唯一未活跃且选中
  assert.equal(onlySelected.collapsibleCount, 0); // 可折计数 0
  assert.equal(onlySelected.showFoldRow, false); // 绝不渲染空壳 · 0 按钮

  // 6. 单/多仓双平级深链穿透、三类切走恢复与单仓父会话搜索展开
  const wsChat = makeWorkspace({ id: "ws-chat", projectId: "p-chat", projectDisplayName: "Chat", projectRootPath: "/tmp/.paseo-chat", directory: "/tmp/.paseo-chat", kind: "directory" }); // 自由对话工作区
  const wsSingleB = makeWorkspace({ id: "ws-b", projectId: "proj-1", projectDisplayName: "Proj 1", projectRootPath: "/src/p1", directory: "/src/p1/b" }); // 单仓多根工作区 B
  const wsSingleSib = makeWorkspace({ id: "ws-sib", projectId: "proj-1", projectDisplayName: "Proj 1", projectRootPath: "/src/p1", directory: "/src/p1/sib" }); // 同项目兄弟工作区
  const wsSingleOther = makeWorkspace({ id: "ws-other", projectId: "proj-2", projectDisplayName: "Proj 2", projectRootPath: "/src/p2", directory: "/src/p2/o" }); // 另一项目工作区
  const wsMultiIdle = makeWorkspace({ id: "ws-mr-idle", projectId: "pm", projectDisplayName: "MR Idle", projectRootPath: "/m/idle", directory: "/m/idle" }); // 纯空闲多仓
  const deepModel = buildUnifiedSidebarModel({
    workspaces: [wsChat, wsSingleB, wsSingleSib, wsSingleOther, wsMultiIdle],
    multiRepoMap: new Map([[toHostScopedKey("host-1", "ws-mr-idle"), makeMeta("idle-m", crossRepos)]]),
    agents: [
      makeAgent({ id: "chat-1", workspaceId: "ws-chat", status: "idle", title: "Free Chat" }),
      makeAgent({ id: "b-parent", workspaceId: "ws-b", status: "idle", title: "B Parent" }),
      makeAgent({ id: "b-grand", workspaceId: "ws-b", parentAgentId: "b-parent", status: "idle", title: "needle-single-grand" }),
      makeAgent({ id: "b-other-root", workspaceId: "ws-b", status: "idle", title: "B Root 2" }),
      makeAgent({ id: "sib-parent", workspaceId: "ws-sib", status: "idle", title: "Sib Parent" }),
      makeAgent({ id: "sib-grand", workspaceId: "ws-sib", parentAgentId: "sib-parent", status: "idle", title: "Sib Grand" }),
      makeAgent({ id: "other-parent", workspaceId: "ws-other", status: "idle", title: "Other Parent" }),
      makeAgent({ id: "other-grand", workspaceId: "ws-other", parentAgentId: "other-parent", status: "idle", title: "Other Grand" }),
      makeAgent({ id: "mr-parent", workspaceId: "ws-mr-idle", cwd: "/m/repo-z", status: "idle", title: "MR Parent" }),
      makeAgent({ id: "mr-grand", workspaceId: "ws-mr-idle", parentAgentId: "mr-parent", status: "idle", title: "MR Grand" }),
    ],
    sortMode: "status" as SidebarSortMode,
  }); // 构建双深链模型

  // 单仓深链命中 b-grand
  const singleDeepExp = collectActiveSelectionExpandedKeys({
    model: deepModel,
    activeWorkspaceKey: toHostScopedKey("host-1", "ws-b"),
    activeAgentKey: toHostScopedKey("host-1", "b-grand"),
  }); // 计算单仓深链展开键
  assert.equal(singleDeepExp.projectGroupKeys.has(toHostScopedKey("host-1", "project:proj-1")), true); // 展开所属项目组
  assert.equal(singleDeepExp.parentAgentKeys.has(toHostScopedKey("host-1", "b-parent")), true); // 展开单仓父会话
  assert.equal(singleDeepExp.multiWorkspaceKeys.size, 0); // 不污染多仓工作区
  assert.equal(singleDeepExp.multiRepoKeys.size, 0); // 不污染多仓子仓

  // 多仓深链命中 mr-grand（位于 repo-z）
  const multiDeepExp = collectActiveSelectionExpandedKeys({
    model: deepModel,
    activeWorkspaceKey: toHostScopedKey("host-1", "ws-mr-idle"),
    activeAgentKey: toHostScopedKey("host-1", "mr-grand"),
  }); // 计算多仓深链展开键
  assert.equal(multiDeepExp.multiWorkspaceKeys.has(toHostScopedKey("host-1", "ws-mr-idle")), true); // 展开多仓工作区
  assert.equal(multiDeepExp.multiRepoKeys.has(`${toHostScopedKey("host-1", "ws-mr-idle")}:r-z`), true); // 展开命中的子仓 r-z
  assert.equal(multiDeepExp.multiRepoKeys.has(`${toHostScopedKey("host-1", "ws-mr-idle")}:r-a`), false); // 不误开未命中子仓 r-a
  assert.equal(multiDeepExp.parentAgentKeys.has(toHostScopedKey("host-1", "mr-parent")), true); // 展开子仓父会话

  // 切走场景 1：切至同项目共享祖先兄弟 sib-grand（保留 project:proj-1，撤销 b-parent）
  const switchSibExp = collectActiveSelectionExpandedKeys({
    model: deepModel,
    activeWorkspaceKey: toHostScopedKey("host-1", "ws-sib"),
    activeAgentKey: toHostScopedKey("host-1", "sib-grand"),
  }); // 复算兄弟深链
  assert.equal(switchSibExp.projectGroupKeys.has(toHostScopedKey("host-1", "project:proj-1")), true); // 共享祖先项目组保留
  assert.equal(switchSibExp.parentAgentKeys.has(toHostScopedKey("host-1", "b-parent")), false); // 旧独占父会话退出
  assert.equal(switchSibExp.parentAgentKeys.has(toHostScopedKey("host-1", "sib-parent")), true); // 新父会话加入

  // 切走场景 2：切至另一折叠项目深链 other-grand（旧路径独占键全退出，全局非空）
  const switchOtherExp = collectActiveSelectionExpandedKeys({
    model: deepModel,
    activeWorkspaceKey: toHostScopedKey("host-1", "ws-other"),
    activeAgentKey: toHostScopedKey("host-1", "other-grand"),
  }); // 复算另一项目深链
  assert.equal(switchOtherExp.projectGroupKeys.has(toHostScopedKey("host-1", "project:proj-1")), false); // 旧项目组退出
  assert.equal(switchOtherExp.projectGroupKeys.has(toHostScopedKey("host-1", "project:proj-2")), true); // 新项目组加入
  assert.equal(switchOtherExp.parentAgentKeys.has(toHostScopedKey("host-1", "other-parent")), true); // 新父会话加入

  // 切走场景 3：切至自由对话 chat-1（四集合全局均为空）
  const switchChatExp = collectActiveSelectionExpandedKeys({
    model: deepModel,
    activeWorkspaceKey: toHostScopedKey("host-1", "ws-chat"),
    activeAgentKey: toHostScopedKey("host-1", "chat-1"),
  }); // 复算自由对话目标
  assert.equal(switchChatExp.projectGroupKeys.size, 0); // 全局为空
  assert.equal(switchChatExp.multiWorkspaceKeys.size, 0); // 全局为空
  assert.equal(switchChatExp.multiRepoKeys.size, 0); // 全局为空
  assert.equal(switchChatExp.parentAgentKeys.size, 0); // 全局为空

  // 单仓父会话搜索展开扩展（collectSearchExpandedKeys 支持 agentForest）
  const singleEntryB = deepModel.workspaceEntries.find((e) => e.workspace.id === "ws-b")!; // 获取单仓 B 条目
  const singleSearchExp = (collectSearchExpandedKeys as unknown as (p: { searchQuery: string; agentForest?: readonly AgentTreeNode<AgentLike>[] }) => { repoIds: ReadonlySet<string>; parentAgentKeys: ReadonlySet<string> })({
    searchQuery: "needle-single-grand",
    agentForest: singleEntryB.agentForest,
  }); // 调用扩展后的搜索展开函数
  assert.equal(singleSearchExp.parentAgentKeys.has(toHostScopedKey("host-1", "b-parent")), true); // 单仓命中孙会话必须临时展开其父会话
}); // 结束 TC-SSF001-04..08 纯模型单测

test("MRH-001: D1/D2/D3/D4 分层拓扑、标签兜底、环路/跨Host阻断、搜索临时展开与固定区/1-repo零回归", () => {
  const wsParent = makeWorkspace({
    id: "ws-parent",
    projectId: "proj-main",
    projectDisplayName: "MainRepo",
    projectRootPath: "/repos/main",
    directory: "/repos/main",
    title: "Parent WS",
  });
  // D1 跨仓单主线派生工作区（仅含 1 条从父会话派生的子链）
  const wsDerivedD1 = makeWorkspace({
    id: "ws-d1",
    projectId: "proj-backend",
    projectDisplayName: "BackendRepo",
    projectRootPath: "/repos/backend",
    directory: "/repos/backend-wt1",
    kind: "worktree",
    title: "D1 Derived Task",
    parentWorkspace: { id: "ws-parent", key: "host-1:ws-parent" },
  });
  // D2 多会话派生工作区 + 空派生工作区（均升级为嵌套子工作区）
  const wsDerivedD2Multi = makeWorkspace({
    id: "ws-d2-multi",
    projectId: "proj-main",
    projectDisplayName: "MainRepo",
    projectRootPath: "/repos/main",
    directory: "/repos/main-wt2",
    kind: "worktree",
    title: "D2 Multi Root",
    parentWorkspace: { id: "ws-parent" },
  });
  const wsDerivedD2Empty = makeWorkspace({
    id: "ws-d2-empty",
    projectId: "proj-empty",
    projectDisplayName: "EmptyRepo",
    projectRootPath: "/repos/empty",
    directory: "/repos/empty-wt",
    kind: "worktree",
    title: "D2 Empty Active",
    parentWorkspace: { id: "ws-parent" },
  });
  // D3 无 parentWorkspace 但跨区子会话通过 labels['paseo.parent-agent-id'] 挂回父会话，原工作区保留
  const wsCrossD3 = makeWorkspace({
    id: "ws-d3",
    projectId: "proj-docs",
    projectDisplayName: "DocsRepo",
    projectRootPath: "/repos/docs",
    directory: "/repos/docs",
    title: "Docs Independent",
    parentWorkspace: null,
  });

  const agRoot = makeAgent({
    id: "ag-root",
    workspaceId: wsParent.id,
    title: "Coordinator",
    cwd: wsParent.directory,
    status: "idle",
  });
  const agD1Child = makeAgent({
    id: "ag-d1-child",
    workspaceId: wsDerivedD1.id,
    title: "Backend Sub",
    cwd: wsDerivedD1.directory,
    status: "running",
    parentAgent: { id: agRoot.id, key: "host-1:ag-root", hostId: "host-1" },
  });
  const agD1Grand = makeAgent({
    id: "ag-d1-grand",
    workspaceId: wsDerivedD1.id,
    title: "Backend Grand",
    cwd: wsDerivedD1.directory,
    parentAgent: null,
    parentAgentId: null,
    labels: { "paseo.parent-agent-id": agD1Child.id },
  });
  const agD2A = makeAgent({
    id: "ag-d2-a",
    workspaceId: wsDerivedD2Multi.id,
    title: "D2 Branch A",
    cwd: wsDerivedD2Multi.directory,
    parentAgent: { id: agRoot.id },
  });
  const agD2B = makeAgent({
    id: "ag-d2-b",
    workspaceId: wsDerivedD2Multi.id,
    title: "D2 Branch B",
    cwd: wsDerivedD2Multi.directory,
  });
  const agD3Child = makeAgent({
    id: "ag-d3-child",
    workspaceId: wsCrossD3.id,
    title: "Docs Helper",
    cwd: wsCrossD3.directory,
    labels: { "paseo.parent-agent-id": agRoot.id },
  });

  const model = buildUnifiedSidebarModel({
    workspaces: [wsParent, wsDerivedD1, wsDerivedD2Multi, wsDerivedD2Empty, wsCrossD3],
    multiRepoMap: new Map(),
    agents: [agRoot, agD1Child, agD1Grand, agD2A, agD2B, agD3Child],
    projects: [
      { id: "proj-main", hostId: "host-1", displayName: "MainRepo", rootPath: "/repos/main" },
      { id: "proj-backend", hostId: "host-1", displayName: "BackendRepo", rootPath: "/repos/backend" },
      { id: "proj-empty", hostId: "host-1", displayName: "EmptyRepo", rootPath: "/repos/empty" },
      { id: "proj-docs", hostId: "host-1", displayName: "DocsRepo", rootPath: "/repos/docs" },
    ],
    activeWorkspaceKey: toHostScopedKey("host-1", wsDerivedD2Empty.id),
  });

  // 1. D1/D2 已去重，仅剩余 MainRepo(wsParent) 与 DocsRepo(wsCrossD3)；空出来的 proj-backend / proj-empty 分组被剪除
  const topGroupIds = model.unifiedItems
    .filter((it) => it.kind === "project-group")
    .map((it) => it.projectId);
  assert.deepEqual(topGroupIds, ["proj-main", "proj-docs"]);
  const parentGroup = model.unifiedItems.find(
    (it) => it.kind === "project-group" && it.projectId === "proj-main",
  );
  assert.ok(parentGroup && parentGroup.kind === "project-group");
  assert.deepEqual(parentGroup.entries.map((e) => e.workspace.id), ["ws-parent"]);

  const parentEntry = parentGroup.entries[0]!;
  const rootNode = parentEntry.agentForest[0]!;
  // D1 挂载 + 跨仓徽标
  assert.equal(rootNode.derivedWorkspaces?.length, 1);
  assert.equal(rootNode.derivedWorkspaces![0]!.entry.workspace.id, "ws-d1");
  assert.equal(rootNode.derivedWorkspaces![0]!.sourceBadge?.isCrossRepo, true);
  assert.equal(rootNode.derivedWorkspaces![0]!.sourceBadge?.label, "BackendRepo");
  // D2 嵌套子工作区（多根 + 激活空工作区）
  assert.deepEqual(
    (parentEntry.childWorkspaces ?? []).map((w) => w.workspace.id),
    ["ws-d2-multi", "ws-d2-empty"],
  );
  // D3 跨区子会话挂载且保留 Docs Independent
  assert.equal(rootNode.crossWorkspaceChildren?.length, 1);
  assert.equal(rootNode.crossWorkspaceChildren![0]!.node.agent.id, "ag-d3-child");
  assert.equal(rootNode.crossWorkspaceChildren![0]!.sourceBadge.label, "DocsRepo");

  // 合并后代统计：D1(2个agent, 1个running) + D3(1个agent, 0个running)
  const counts = countNodeCombinedDescendants(rootNode);
  assert.equal(counts.total, 3);
  assert.equal(counts.running, 1);
  assert.ok(model.allParentWorkspaceKeys?.includes(toHostScopedKey("host-1", "ws-parent")));

  // 2. D4: 父工作区归档/缺失时，派生子工作区自动还原为独立顶层条目
  const modelParentMissing = buildUnifiedSidebarModel({
    workspaces: [wsDerivedD1],
    multiRepoMap: new Map(),
    agents: [agD1Child],
  });
  assert.equal(modelParentMissing.unifiedItems.length, 1);

  // 3. 环路检测 + 绝不读取 workspace.parentAgent + 跨 Host 阻断
  const wsCycleA = makeWorkspace({ id: "cyc-a", parentWorkspace: { id: "cyc-b" } });
  const wsCycleB = makeWorkspace({ id: "cyc-b", parentWorkspace: { id: "cyc-a" } });
  const wsSelf = makeWorkspace({ id: "cyc-self", parentWorkspace: { id: "cyc-self" } });
  const acyclicMap = buildAcyclicWorkspaceParentMap([wsCycleA, wsCycleB, wsSelf]);
  assert.equal(acyclicMap.size, 0);

  const wsWithLegacyParentAgent = {
    ...makeWorkspace({
      id: "ws-legacy",
      projectId: "proj-main",
      projectDisplayName: "MainRepo",
      projectRootPath: "/repos/main",
    }),
    parentAgent: { id: "ag-root" },
  } as WorkspaceLike;
  const legacyModel = buildUnifiedSidebarModel({
    workspaces: [wsParent, wsWithLegacyParentAgent],
    multiRepoMap: new Map(),
    agents: [agRoot, makeAgent({ id: "ag-legacy", workspaceId: "ws-legacy" })],
  });
  assert.equal(legacyModel.unifiedItems.length, 1);
  assert.equal(
    (legacyModel.unifiedItems[0]!.kind === "project-group" ? legacyModel.unifiedItems[0]!.entries.length : 0),
    2,
  );

  const crossHostAgent = makeAgent({
    id: "ag-cross-host",
    hostId: "host-2",
    parentAgent: { id: "ag-root", hostId: "host-1" },
    labels: { "paseo.parent-server-id": "host-1", "paseo.parent-agent-id": "ag-root" },
  });
  assert.equal(resolveCrossHostParentHint(crossHostAgent), "host-1");
  assert.equal(resolveParentAgentId(crossHostAgent), null);
  assert.equal(
    resolveWorkspaceSourceLabel({ workspace: wsDerivedD1 }),
    "backend-wt1",
  );

  // 4. 搜索仅命中子项时：父未命中则触发 D4 提升至顶层；父命中且子项命中时生成 tempExpansion（不触碰 ui-store）
  const searchD4Model = buildUnifiedSidebarModel({
    workspaces: [wsParent, wsDerivedD1, wsDerivedD2Multi, wsCrossD3],
    multiRepoMap: new Map(),
    agents: [agRoot, agD1Child, agD2A, agD2B, agD3Child],
    searchQuery: "D2 Branch B",
  });
  assert.equal(searchD4Model.unifiedItems.length, 1);

  const agD2MatchParent = makeAgent({ ...agD2B, title: "Parent D2 Child" });
  const searchModel = buildUnifiedSidebarModel({
    workspaces: [wsParent, wsDerivedD1, wsDerivedD2Multi, wsCrossD3],
    multiRepoMap: new Map(),
    agents: [agRoot, agD1Child, agD2A, agD2MatchParent, agD3Child],
    searchQuery: "Parent",
  });
  assert.equal(
    searchModel.tempExpansion?.parentWorkspaceKeys?.has(toHostScopedKey("host-1", "ws-parent")),
    true,
  );

  const agD1MatchParent = makeAgent({ ...agD1Child, title: "Parent Backend Sub" });
  const searchD1Model = buildUnifiedSidebarModel({
    workspaces: [wsParent, wsDerivedD1],
    multiRepoMap: new Map(),
    agents: [agRoot, agD1MatchParent],
    searchQuery: "Parent",
  });
  assert.equal(
    searchD1Model.tempExpansion?.parentAgentKeys.has(toHostScopedKey("host-1", "ag-root")),
    true,
  );

  // 5. 固定区（.paseo-chat / Bots）不参与派生工作区图谱吞并，且 1-repo 容器与多仓工作区正常工作
  const wsChat = makeWorkspace({
    id: "ws-chat-mrh",
    projectRootPath: "/home/user/.paseo-chat",
    directory: "/home/user/.paseo-chat",
    kind: "directory",
    parentWorkspace: { id: "ws-parent" },
  });
  const agChat = makeAgent({ id: "ag-chat-mrh", workspaceId: wsChat.id, title: "Quick Chat" });
  const ws1Repo = makeWorkspace({
    id: "ws-1repo",
    projectId: "p-1repo-container",
    directory: "/multi/one-repo",
    kind: "directory",
    branch: null,
  });
  const meta1Repo: MultiRepoMeta = {
    ...makeMeta("one-repo"),
    repos: [makeMeta("one-repo").repos[0]!],
  };
  const wsMulti = makeWorkspace({ id: "ws-multi-mrh", directory: "/multi/two-repos", kind: "directory" });
  const metaMulti = makeMeta("two-repos");

  const regModel = buildUnifiedSidebarModel({
    workspaces: [wsParent, wsChat, ws1Repo, wsMulti],
    multiRepoMap: new Map([
      [toHostScopedKey("host-1", ws1Repo.id), meta1Repo],
      [toHostScopedKey("host-1", wsMulti.id), metaMulti],
    ]),
    agents: [agRoot, agChat, makeAgent({ id: "ag-1r", workspaceId: ws1Repo.id }), makeAgent({ id: "ag-mr", workspaceId: wsMulti.id })],
  });
  assert.equal(regModel.chatEntries.length, 1);
  const regParentGroup = regModel.unifiedItems.find(
    (it) => it.kind === "project-group" && it.projectId === "proj-main",
  );
  assert.ok(regParentGroup && regParentGroup.kind === "project-group");
  const regParentEntry = regParentGroup.entries.find((e) => e.workspace.id === wsParent.id);
  assert.ok(regParentEntry);
  assert.equal((regParentEntry.childWorkspaces ?? []).some((c) => c.workspace.id === wsChat.id), false);
  assert.ok(regModel.unifiedItems.some((it) => it.kind === "multi-repo" && it.scopedKey === toHostScopedKey("host-1", wsMulti.id)));
  assert.ok(regModel.unifiedItems.some((it) => it.kind === "project-group" && it.projectId === "p-api"));
});

test("MRH-001 CR P1 回归: #1优先级 #2同父多根D2 #3非激活空D2 #4D3互环 #6搜索展开键 #8三层冒泡 #10多仓D2", () => {
  // #1: parentAgentId > labels["paseo.parent-agent-id"] > parentAgent.id，且跨 Host 拒绝
  assert.equal(
    resolveParentAgentId(
      makeAgent({
        id: "ag-1",
        parentAgentId: "p-direct",
        labels: { "paseo.parent-agent-id": "p-label" },
        parentAgent: { id: "p-ref", hostId: "host-1" },
      }),
    ),
    "p-direct",
  );
  assert.equal(
    resolveParentAgentId(
      makeAgent({
        id: "ag-2",
        parentAgentId: null,
        labels: { "paseo.parent-agent-id": "p-label" },
        parentAgent: { id: "p-ref", hostId: "host-1" },
      }),
    ),
    "p-label",
  );
  assert.equal(
    resolveParentAgentId(
      makeAgent({
        id: "ag-3",
        parentAgentId: null,
        labels: {},
        parentAgent: { id: "p-ref", hostId: "host-1" },
      }),
    ),
    "p-ref",
  );
  assert.equal(
    resolveParentAgentId(
      makeAgent({
        id: "ag-xhost",
        hostId: "host-2",
        parentAgentId: "p-direct",
        parentAgent: { id: "p-ref", hostId: "host-1" },
      }),
    ),
    null,
  );

  // #2 同父多根升级 D2 不丢根 + #3 非激活空叶子派生工作区默认隐藏（计入 hiddenEmptyCount） + #10 多仓聚合嵌套 D2
  const wsP = makeWorkspace({ id: "ws-p", projectId: "proj-p", projectRootPath: "/repos/p", directory: "/repos/p" });
  const wsSameParent2Roots = makeWorkspace({
    id: "ws-d2-same-parent",
    projectId: "proj-sp",
    projectRootPath: "/repos/sp",
    directory: "/repos/sp",
    parentWorkspace: { id: wsP.id },
  });
  const wsEmptyInactive = makeWorkspace({
    id: "ws-d2-empty-inactive",
    projectId: "proj-ei",
    projectRootPath: "/repos/ei",
    directory: "/repos/ei",
    parentWorkspace: { id: wsP.id },
  });
  const wsChildMulti = makeWorkspace({
    id: "ws-d2-multi",
    projectId: "proj-m",
    directory: "/multi/child",
    kind: "directory",
    parentWorkspace: { id: wsP.id },
  });
  const metaChildMulti = makeMeta("child-multi");
  const agP = makeAgent({ id: "ag-p", workspaceId: wsP.id, title: "Lead P" });
  const agR1 = makeAgent({ id: "ag-r1", workspaceId: wsSameParent2Roots.id, title: "Root 1", parentAgentId: agP.id });
  const agR2 = makeAgent({ id: "ag-r2", workspaceId: wsSameParent2Roots.id, title: "Root 2", parentAgentId: agP.id });
  const agMR = makeAgent({ id: "ag-mr", workspaceId: wsChildMulti.id, title: "MR Child", parentAgentId: agP.id });

  const d2Model = buildUnifiedSidebarModel({
    workspaces: [wsP, wsSameParent2Roots, wsEmptyInactive, wsChildMulti],
    multiRepoMap: new Map([[toHostScopedKey("host-1", wsChildMulti.id), metaChildMulti]]),
    agents: [agP, agR1, agR2, agMR],
    activeWorkspaceKey: null,
  });
  assert.equal(d2Model.hiddenEmptyCount, 1);
  const pGroup = d2Model.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-p");
  assert.ok(pGroup && pGroup.kind === "project-group");
  const pEntry = pGroup.entries[0]!;
  assert.equal(pEntry.agentForest[0]?.derivedWorkspaces?.length ?? 0, 0);
  const childWsIds = (pEntry.childWorkspaces ?? []).map((w) => w.workspace.id);
  assert.deepEqual(childWsIds, ["ws-d2-same-parent", "ws-d2-multi"]);
  const spEntry = pEntry.childWorkspaces!.find((w) => w.workspace.id === "ws-d2-same-parent")!;
  assert.equal(spEntry.agentForest.length, 2);
  const mrChildEntry = pEntry.childWorkspaces!.find((w) => w.workspace.id === "ws-d2-multi")!;
  assert.equal(mrChildEntry.isMultiRepo, true);

  // #4 D3 跨区互环 (a <-> b) 消除且保留双方工作区与会话
  const wsCycA = makeWorkspace({ id: "ws-ca", projectId: "proj-ca", projectRootPath: "/repos/ca", directory: "/repos/ca" });
  const wsCycB = makeWorkspace({ id: "ws-cb", projectId: "proj-cb", projectRootPath: "/repos/cb", directory: "/repos/cb" });
  const agCycA = makeAgent({ id: "ag-ca", workspaceId: wsCycA.id, labels: { "paseo.parent-agent-id": "ag-cb" } });
  const agCycB = makeAgent({ id: "ag-cb", workspaceId: wsCycB.id, labels: { "paseo.parent-agent-id": "ag-ca" } });
  const d3CycModel = buildUnifiedSidebarModel({
    workspaces: [wsCycA, wsCycB],
    multiRepoMap: new Map(),
    agents: [agCycA, agCycB],
  });
  assert.equal(d3CycModel.unifiedItems.length, 2);
  const crossCounts = d3CycModel.unifiedItems.map((it) =>
    it.kind === "project-group" ? (it.entries[0]!.agentForest[0]!.crossWorkspaceChildren?.length ?? 0) : 0,
  );
  assert.ok(crossCounts.some((c) => c === 0), "互环必须至少断开一侧防止互挂成环");

  // #8 3 层深层运行态 P/a -> W/b -> Q/c 冒泡到 a
  const wsL1 = makeWorkspace({ id: "ws-l1", projectId: "proj-l1", projectRootPath: "/repos/l1", directory: "/repos/l1" });
  const wsL2 = makeWorkspace({ id: "ws-l2", projectId: "proj-l2", projectRootPath: "/repos/l2", directory: "/repos/l2", parentWorkspace: { id: wsL1.id } });
  const wsL3 = makeWorkspace({ id: "ws-l3", projectId: "proj-l3", projectRootPath: "/repos/l3", directory: "/repos/l3", parentWorkspace: { id: wsL2.id } });
  const agL1 = makeAgent({ id: "ag-l1", workspaceId: wsL1.id, status: "idle" });
  const agL2 = makeAgent({ id: "ag-l2", workspaceId: wsL2.id, status: "idle", parentAgentId: agL1.id });
  const agL3 = makeAgent({ id: "ag-l3", workspaceId: wsL3.id, status: "running", parentAgentId: agL2.id });
  const deepModel = buildUnifiedSidebarModel({
    workspaces: [wsL1, wsL2, wsL3],
    multiRepoMap: new Map(),
    agents: [agL1, agL2, agL3],
  });
  const l1Group = deepModel.unifiedItems[0]!;
  assert.ok(l1Group.kind === "project-group");
  const l1Counts = countNodeCombinedDescendants(l1Group.entries[0]!.agentForest[0]!);
  assert.deepEqual(l1Counts, { total: 2, running: 1 });

  // #6 搜索临时展开：多仓 scopedRepoKeys + D2 parentWorkspaceKeys + D4 提升 projectGroupKeys
  const wsMultiTop = makeWorkspace({ id: "ws-mtop", directory: "/multi/top", kind: "directory", title: "TopMulti" });
  const metaTop = makeMeta("top");
  const wsChildD2Search = makeWorkspace({
    id: "ws-d2-search",
    projectId: "proj-d2s",
    projectRootPath: "/repos/d2s",
    directory: "/repos/d2s",
    title: "NeedleChild",
    parentWorkspace: { id: wsMultiTop.id },
  });
  const wsD4ParentHidden = makeWorkspace({ id: "ws-d4p", projectId: "proj-d4", projectRootPath: "/repos/d4", directory: "/repos/d4", title: "HiddenRoot" });
  const wsD4Promoted = makeWorkspace({
    id: "ws-d4c",
    projectId: "proj-d4c",
    projectRootPath: "/repos/d4c",
    directory: "/repos/d4c",
    title: "NeedlePromoted",
    parentWorkspace: { id: wsD4ParentHidden.id },
  });
  const agTopRepo = makeAgent({ id: "ag-top-repo", workspaceId: wsMultiTop.id, title: "NeedleRepoSession", cwd: metaTop.repos[0]!.worktreePath });
  const agD2Search = makeAgent({ id: "ag-d2s", workspaceId: wsChildD2Search.id, title: "SubNeedle" });
  const agD4Parent = makeAgent({ id: "ag-d4p", workspaceId: wsD4ParentHidden.id, title: "PlainRoot" });
  const agD4Child = makeAgent({ id: "ag-d4c", workspaceId: wsD4Promoted.id, title: "NeedleD4Session" });
  const searchExpModel = buildUnifiedSidebarModel({
    workspaces: [wsMultiTop, wsChildD2Search, wsD4ParentHidden, wsD4Promoted],
    multiRepoMap: new Map([[toHostScopedKey("host-1", wsMultiTop.id), metaTop]]),
    agents: [agTopRepo, agD2Search, agD4Parent, agD4Child],
    searchQuery: "Needle",
  });
  const topMultiKey = toHostScopedKey("host-1", wsMultiTop.id);
  assert.equal(searchExpModel.tempExpansion?.parentWorkspaceKeys?.has(topMultiKey), true);
  assert.equal(searchExpModel.tempExpansion?.scopedRepoKeys?.has(`${topMultiKey}:${metaTop.repos[0]!.id}`), true);
  assert.equal(searchExpModel.tempExpansion?.projectGroupKeys?.has(toHostScopedKey("host-1", "project:proj-d4c")), true);
});

test("MRH-001 CR-R2 #5/#10 回归：D3 搜索移除挂载后原位恢复高亮、D2 多仓顶行新建走聚合根弹窗", () => {
  // #5：点击 P/a 下挂的 D3 跨区行 Q/b 后，搜索仅命中 Q/b 使挂载行被过滤，原位行必须恢复高亮
  const wsP = makeWorkspace({ id: "ws-r2-p", projectId: "proj-r2-p", projectRootPath: "/repos/r2p", directory: "/repos/r2p", title: "AlphaParent" });
  const wsQ = makeWorkspace({ id: "ws-r2-q", projectId: "proj-r2-q", projectRootPath: "/repos/r2q", directory: "/repos/r2q", title: "BetaIndep" });
  const agA = makeAgent({ id: "ag-r2-a", workspaceId: wsP.id, title: "LeadOnly" });
  const agB = makeAgent({ id: "ag-r2-b", workspaceId: wsQ.id, title: "UniqueTargetChild", parentAgentId: agA.id });

  const fullModel = buildUnifiedSidebarModel({
    workspaces: [wsP, wsQ],
    multiRepoMap: new Map(),
    agents: [agA, agB],
  });
  const pGroup = fullModel.unifiedItems.find((it) => it.kind === "project-group" && it.entries[0]?.workspace.id === wsP.id);
  assert.ok(pGroup && pGroup.kind === "project-group");
  const crossMount = pGroup.entries[0]!.agentForest[0]!.crossWorkspaceChildren?.[0];
  assert.ok(crossMount, "完整视图下应存在 D3 跨区挂载行");

  const bKey = toHostScopedKey("host-1", agB.id);
  const clickedD3Row = { agentKey: bKey, rowIdentity: crossMount.mountKey };
  const fullVisibleIds = collectVisibleAgentRowIdentities(fullModel);
  assert.equal(fullVisibleIds.has(crossMount.mountKey), true);
  assert.equal(fullVisibleIds.has(bKey), true);
  assert.equal(
    isAgentRowActive({
      nodeKey: bKey,
      rowIdentity: crossMount.mountKey,
      isCrossMounted: true,
      activeAgentKey: bKey,
      selectedAgentRow: clickedD3Row,
      visibleRowIdentities: fullVisibleIds,
    }),
    true,
    "完整视图下仅点击的 D3 挂载行高亮",
  );
  assert.equal(
    isAgentRowActive({
      nodeKey: bKey,
      rowIdentity: bKey,
      isCrossMounted: false,
      activeAgentKey: bKey,
      selectedAgentRow: clickedD3Row,
      visibleRowIdentities: fullVisibleIds,
    }),
    false,
    "完整视图下未点击的原位行不应同时高亮",
  );

  // 搜索仅命中 Q/b，D3 挂载行消失，原位行保留
  const filteredModel = buildUnifiedSidebarModel({
    workspaces: [wsP, wsQ],
    multiRepoMap: new Map(),
    agents: [agA, agB],
    searchQuery: "UniqueTargetChild",
  });
  const filteredVisibleIds = collectVisibleAgentRowIdentities(filteredModel);
  assert.equal(filteredVisibleIds.has(crossMount.mountKey), false);
  assert.equal(filteredVisibleIds.has(bKey), true);
  assert.equal(
    resolveEffectiveSelectedAgentRow({
      activeAgentKey: bKey,
      selectedAgentRow: clickedD3Row,
      visibleRowIdentities: filteredVisibleIds,
    }),
    null,
    "D3 挂载行被搜索过滤后生效行身份应回退为 null",
  );
  assert.equal(
    isAgentRowActive({
      nodeKey: bKey,
      rowIdentity: bKey,
      isCrossMounted: false,
      activeAgentKey: bKey,
      selectedAgentRow: clickedD3Row,
      visibleRowIdentities: filteredVisibleIds,
    }),
    true,
    "搜索移除 D3 挂载行后，仍可见的原位行必须恢复高亮",
  );

  // #10：验证 NestedChildWorkspaceBranch 多仓顶行 `+` 优先调用 onCreateWorkspaceRootSession，且 handleCreateWorkspaceSession 对多仓元数据转聚合根弹窗
  const sidebarSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "../client/sidebar/MultiRepoSidebar.tsx"),
    "utf8",
  );
  const nestedStart = sidebarSrc.indexOf("function NestedChildWorkspaceBranch");
  const nestedEnd = sidebarSrc.indexOf("function MultiRepoWorkspaceSection", nestedStart);
  assert.ok(nestedStart > 0 && nestedEnd > nestedStart);
  const nestedBlock = sidebarSrc.slice(nestedStart, nestedEnd);
  assert.match(
    nestedBlock,
    /isMulti && entry\.meta && onCreateWorkspaceRootSession[\s\S]*?onPress=\{\(\) => onCreateWorkspaceRootSession\(ws, entry\.meta!\)\}/,
    "D2 嵌套多仓工作区顶行 `+` 必须走聚合根新建回调",
  );
  const createWsStart = sidebarSrc.indexOf("const handleCreateWorkspaceSession = useCallback");
  const createWsEnd = sidebarSrc.indexOf("const handleArchiveSingleWorkspace = useCallback", createWsStart);
  assert.ok(createWsStart > 0 && createWsEnd > createWsStart);
  const createWsBlock = sidebarSrc.slice(createWsStart, createWsEnd);
  assert.match(
    createWsBlock,
    /meta && meta\.repos\.length > 1[\s\S]*?handleOpenCreateWorkspaceRootModal\(workspace, meta\)/,
    "handleCreateWorkspaceSession 遇多仓元数据时须兜底转聚合根弹窗，避免直建首仓",
  );
});

test("需求 A: 空派生叶子工作区默认隐藏，激活/多仓/空中间桥接祖先工作区自底向上保留", () => {
  const wsP = makeWorkspace({ id: "ws-a-p", projectId: "proj-a", projectRootPath: "/repos/a", directory: "/repos/a", title: "Root P" });
  const wsEmptyLeaf = makeWorkspace({
    id: "ws-a-empty-leaf",
    projectId: "proj-a-leaf",
    projectRootPath: "/repos/a-leaf",
    directory: "/repos/a-leaf",
    kind: "worktree",
    title: "Empty Leaf",
    parentWorkspace: { id: wsP.id },
  });
  const wsActiveEmpty = makeWorkspace({
    id: "ws-a-active-empty",
    projectId: "proj-a-active",
    projectRootPath: "/repos/a-active",
    directory: "/repos/a-active",
    kind: "worktree",
    title: "Active Empty",
    parentWorkspace: { id: wsP.id },
  });
  const wsMultiEmpty = makeWorkspace({
    id: "ws-a-multi-empty",
    projectId: "proj-a-multi",
    directory: "/multi/a-empty",
    kind: "directory",
    title: "Multi Empty",
    parentWorkspace: { id: wsP.id },
  });
  const wsBridge1 = makeWorkspace({
    id: "ws-a-bridge-1",
    projectId: "proj-a-b1",
    projectRootPath: "/repos/a-b1",
    directory: "/repos/a-b1",
    kind: "worktree",
    title: "Empty Bridge 1",
    parentWorkspace: { id: wsP.id },
  });
  const wsBridge2 = makeWorkspace({
    id: "ws-a-bridge-2",
    projectId: "proj-a-b2",
    projectRootPath: "/repos/a-b2",
    directory: "/repos/a-b2",
    kind: "worktree",
    title: "NonEmpty Descendant",
    parentWorkspace: { id: wsBridge1.id },
  });
  // 空孤立互环工作区：无任何非空/保留后代，不得误保留
  const wsCycleEmpty1 = makeWorkspace({ id: "ws-a-cyc1", projectId: "proj-c1", directory: "/repos/c1", parentWorkspace: { id: "ws-a-cyc2" } });
  const wsCycleEmpty2 = makeWorkspace({ id: "ws-a-cyc2", projectId: "proj-c2", directory: "/repos/c2", parentWorkspace: { id: "ws-a-cyc1" } });

  const agP = makeAgent({ id: "ag-a-p", workspaceId: wsP.id, title: "Lead A" });
  const agW2 = makeAgent({ id: "ag-a-w2", workspaceId: wsBridge2.id, title: "Leaf Agent" }); // 无 parentAgentId，迫使 W2 作为 D2 挂载在 W1 下

  const model = buildUnifiedSidebarModel({
    workspaces: [wsP, wsEmptyLeaf, wsActiveEmpty, wsMultiEmpty, wsBridge1, wsBridge2, wsCycleEmpty1, wsCycleEmpty2],
    multiRepoMap: new Map([[toHostScopedKey("host-1", wsMultiEmpty.id), makeMeta("a-empty")]]),
    agents: [agP, agW2],
    activeWorkspaceKey: toHostScopedKey("host-1", wsActiveEmpty.id),
  });

  // wsEmptyLeaf + wsCycleEmpty1 + wsCycleEmpty2 共 3 个非激活普通空叶子工作区被隐藏
  assert.equal(model.hiddenEmptyCount, 3);
  const group = model.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-a");
  assert.ok(group && group.kind === "project-group");
  const parentEntry = group.entries[0]!;
  const directChildIds = (parentEntry.childWorkspaces ?? []).map((c) => c.workspace.id);
  assert.deepEqual(directChildIds, ["ws-a-active-empty", "ws-a-multi-empty", "ws-a-bridge-1"]);
  const bridge1Entry = parentEntry.childWorkspaces!.find((c) => c.workspace.id === "ws-a-bridge-1")!;
  assert.deepEqual(
    (bridge1Entry.childWorkspaces ?? []).map((c) => c.workspace.id),
    ["ws-a-bridge-2"],
  );
});

test("需求 B: 单仓单根工作区 childWorkspaces 纳入 allParentKeys、搜索/选中展开穿透与 SingleWorkspaceRow 源码不变量", () => {
  const wsP = makeWorkspace({ id: "ws-b-p", projectId: "proj-b", projectRootPath: "/repos/b", directory: "/repos/b", title: "Single Root P" });
  const wsChildD2 = makeWorkspace({
    id: "ws-b-d2",
    projectId: "proj-b-d2",
    projectRootPath: "/repos/b-d2",
    directory: "/repos/b-d2",
    kind: "worktree",
    title: "Child D2 Worktree",
    parentWorkspace: { id: wsP.id },
  });
  const agP = makeAgent({ id: "ag-b-p", workspaceId: wsP.id, title: "Main Lead" });
  const agD2A = makeAgent({ id: "ag-b-d2-a", workspaceId: wsChildD2.id, title: "Task Alpha" });
  const agD2B = makeAgent({ id: "ag-b-d2-b", workspaceId: wsChildD2.id, title: "Needle Bravo", parentAgentId: agD2A.id });

  const model = buildUnifiedSidebarModel({
    workspaces: [wsP, wsChildD2],
    multiRepoMap: new Map(),
    agents: [agP, agD2A, agD2B],
  });
  const rootKey = toHostScopedKey("host-1", agP.id);
  // allParentKeys 包含单仓单根唯一根会话且不重复
  assert.equal(model.allParentKeys.filter((k) => k === rootKey).length, 1);

  // 搜索命中 childWorkspaces 内子会话时，rootKey 进入 parentAgentKeys
  const searchExp = collectUnifiedSearchExpandedKeys({
    searchQuery: "Needle Bravo",
    unifiedItems: model.unifiedItems,
  });
  assert.equal(searchExp.parentAgentKeys.has(rootKey), true);
  assert.equal(searchExp.parentAgentKeys.has(toHostScopedKey("host-1", agD2A.id)), true);

  // 当前激活会话落在 childWorkspaces 内时，rootKey 进入 parentAgentKeys（且 NestedChildWorkspaceBranch ws-b-d2 进入 parentWorkspaceKeys）
  const activeExp = collectActiveSelectionExpandedKeys({
    model,
    activeWorkspaceKey: toHostScopedKey("host-1", wsChildD2.id),
    activeAgentKey: toHostScopedKey("host-1", agD2B.id),
  });
  assert.equal(activeExp.parentAgentKeys.has(rootKey), true);
  assert.equal(activeExp.parentWorkspaceKeys.has(toHostScopedKey("host-1", wsChildD2.id)), true);
  assert.equal(activeExp.parentAgentKeys.has(toHostScopedKey("host-1", agD2A.id)), true);

  // SingleWorkspaceRow 单根分支 AST/源码守卫：safeChildWorkspaces 位于 {expanded} 内，纳入 hasExpandable/caption/totalExpandableChildren/last
  const sidebarSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "../client/sidebar/MultiRepoSidebar.tsx"),
    "utf8",
  );
  const singleStart = sidebarSrc.indexOf("if (agentForest.length === 1) {");
  const singleEnd = sidebarSrc.indexOf("// 空单仓（如当前激活工作区）或包含多个根会话的工作区", singleStart);
  assert.ok(singleStart > 0 && singleEnd > singleStart);
  const singleBlock = sidebarSrc.slice(singleStart, singleEnd);
  assert.match(singleBlock, /hasExpandable\s*=\s*combinedTotal\s*>\s*0\s*\|\|\s*safeChildWorkspaces\.length\s*>\s*0/);
  assert.match(singleBlock, /total:\s*combinedTotal\s*\+\s*safeChildWorkspaces\.length/);
  assert.match(singleBlock, /running:\s*combinedRunning\s*\+\s*runningChildWsCount/);
  assert.match(singleBlock, /hasRunningDescendant:\s*combinedRunning\s*>\s*0\s*\|\|\s*hasChildWsRunning/);
  const expandedStart = singleBlock.indexOf("{expanded ? (");
  const childMapIdx = singleBlock.indexOf("{safeChildWorkspaces.map(");
  assert.ok(expandedStart > 0 && childMapIdx > expandedStart, "safeChildWorkspaces.map 必须位于 {expanded ? (...) : null} 内部");
  const afterChildMap = singleBlock.slice(childMapIdx);
  assert.match(afterChildMap, /children\.length\s*\+\s*derivedWorkspaces\.length\s*\+\s*crossWorkspaceChildren\.length\s*\+\s*index\s*===\s*totalExpandableChildren\s*-\s*1/);
});

test("需求 C: context-handoff 链路溯源 L1（单跳/多跳/多分支择优/防环/跨Host/未归档保真）与 L2（多跳全归档安全兜底与反例拒挂）", () => {
  const wsP = makeWorkspace({ id: "ws-c-p", projectId: "proj-c-p", projectRootPath: "/repos/cp", directory: "/repos/cp", title: "Main P" });
  const wsD1 = makeWorkspace({
    id: "ws-c-d1",
    projectId: "proj-c-d1",
    projectRootPath: "/repos/cd1",
    directory: "/repos/cd1",
    kind: "worktree",
    title: "Derived D1",
    parentWorkspace: { id: wsP.id },
  });
  const wsD3 = makeWorkspace({
    id: "ws-c-d3",
    projectId: "proj-c-d3",
    projectRootPath: "/repos/cd3",
    directory: "/repos/cd3",
    title: "Cross D3",
    parentWorkspace: null,
  });

  // 1. L1 单跳 + 多跳可见接力链（ag-0 已归档，ag-1 仅作为中间接力转发节点挂在 wsMid，ag-2 在 wsP 中）
  const wsMid = makeWorkspace({ id: "ws-c-mid", projectId: "proj-c-mid", projectRootPath: "/repos/cmid", directory: "/repos/cmid" });
  const agHop1 = makeAgent({
    id: "ag-hop1",
    workspaceId: wsMid.id,
    title: "Hop1",
    labels: { "context-handoff.from-agent": "ag-hop0-archived" },
  });
  const agHop2 = makeAgent({
    id: "ag-hop2",
    workspaceId: wsP.id,
    title: "Hop2 Live Lead",
    labels: { "context-handoff.from-agent": "ag-hop1" },
  });
  const agLocalSub = makeAgent({
    id: "ag-local-sub",
    workspaceId: wsP.id,
    title: "Local Sub",
    parentAgentId: "ag-hop0-archived", // 指向已归档 hop0，需经 hop1 -> hop2
  });
  // 注意：同工作区 buildAcyclicParentMap(wsAgents) 仅见 wsP 的 agHop2 与 agLocalSub，但当 hop1 也在 wsP 时可直接多跳；
  // 下面构造同工作区内 2 跳接力 + D1/D3 全局 2 跳接力
  const agD1Sub = makeAgent({
    id: "ag-d1-sub",
    workspaceId: wsD1.id,
    title: "D1 Task",
    parentAgentId: "ag-hop0-archived",
  });
  const agD3Sub = makeAgent({
    id: "ag-d3-sub",
    workspaceId: wsD3.id,
    title: "D3 Helper",
    labels: { "paseo.parent-agent-id": "ag-hop0-archived" },
  });

  const l1Model = buildUnifiedSidebarModel({
    workspaces: [wsP, wsMid, wsD1, wsD3],
    multiRepoMap: new Map(),
    agents: [agHop1, agHop2, agD1Sub, agD3Sub],
  });
  const pGroupL1 = l1Model.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-c-p");
  assert.ok(pGroupL1 && pGroupL1.kind === "project-group");
  const pEntryL1 = pGroupL1.entries[0]!;
  const pRootL1 = pEntryL1.agentForest[0]!;
  assert.equal(pRootL1.agent.id, "ag-hop2");
  // D1 沿 ag-hop0-archived -> ag-hop1 -> ag-hop2 归属到 ag-hop2，未退化为 D2
  assert.equal(pRootL1.derivedWorkspaces?.length, 1);
  assert.equal(pRootL1.derivedWorkspaces![0]!.entry.workspace.id, wsD1.id);
  assert.equal(pEntryL1.childWorkspaces?.length ?? 0, 0);
  // D3 在 wsMid 命中最近的存活节点 ag-hop1（globalAcyclicParentOf 命中最近 live 节点 ag-hop1）
  const midGroup = l1Model.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-c-mid");
  assert.ok(midGroup && midGroup.kind === "project-group");
  assert.equal(midGroup.entries[0]!.agentForest[0]!.crossWorkspaceChildren?.[0]?.node.agent.id, "ag-d3-sub");

  // 1b. 同工作区内 L1 单跳/多跳接力 + 多分支择优 + 旧父未归档保真 + 跨Host隔离 + 防环
  const agLocalH0 = makeAgent({ id: "lh-1", workspaceId: wsP.id, labels: { "context-handoff.from-agent": "lh-0-arch" }, createdAt: "2026-12-03T10:00:00Z" });
  const agLocalH2Old = makeAgent({ id: "lh-2a", workspaceId: wsP.id, labels: { "context-handoff.from-agent": "lh-1" }, createdAt: "2026-12-03T11:00:00Z" });
  const agLocalH2New = makeAgent({ id: "lh-2b", workspaceId: wsP.id, labels: { "context-handoff.from-agent": "lh-1" }, createdAt: "2026-12-03T12:00:00Z" });
  const agLocalChild = makeAgent({ id: "lh-child", workspaceId: wsP.id, parentAgentId: "lh-0-arch" });
  const forestL1 = buildAgentForest([agLocalChild, agLocalH0, agLocalH2Old, agLocalH2New]);
  // lh-1 仍在，且 lh-0-arch 已归档 -> lh-child 挂在 lh-1 下
  assert.equal(forestL1.find((n) => n.agent.id === "lh-1")?.children.map((c) => c.agent.id).includes("lh-child"), true);
  // 若 lh-1 也归档了，但存在两个分支 lh-2a (11:00) 和 lh-2b (12:00) 都声称 from-agent=lh-1，按最新 createdAt 确定性选 lh-2b（与输入顺序无关）
  const agBranchChild = makeAgent({ id: "br-child", workspaceId: wsP.id, parentAgentId: "lh-1" });
  const forestBranch1 = buildAgentForest([agLocalH2Old, agLocalH2New, agBranchChild]);
  const forestBranch2 = buildAgentForest([agLocalH2New, agLocalH2Old, agBranchChild]);
  assert.equal(forestBranch1.find((n) => n.agent.id === "lh-2b")?.children[0]?.agent.id, "br-child");
  assert.equal(forestBranch2.find((n) => n.agent.id === "lh-2b")?.children[0]?.agent.id, "br-child");
  // 同 createdAt 时按 id 稳定破平
  const agTieA = makeAgent({ id: "tie-a", workspaceId: wsP.id, labels: { "context-handoff.from-agent": "tie-0" }, createdAt: "2026-12-03T12:00:00Z" });
  const agTieB = makeAgent({ id: "tie-b", workspaceId: wsP.id, labels: { "context-handoff.from-agent": "tie-0" }, createdAt: "2026-12-03T12:00:00Z" });
  const agTieChild = makeAgent({ id: "tie-child", workspaceId: wsP.id, parentAgentId: "tie-0" });
  const forestTie = buildAgentForest([agTieB, agTieA, agTieChild]);
  assert.equal(forestTie.find((n) => n.agent.id === "tie-b")?.children[0]?.agent.id, "tie-child");

  // 旧父未归档可见时：绝不改挂到接力后继
  const agOldLive = makeAgent({ id: "old-live", workspaceId: wsP.id, title: "Old Still Live" });
  const agNewHandoff = makeAgent({ id: "new-handoff", workspaceId: wsP.id, labels: { "context-handoff.from-agent": "old-live" } });
  const agStayWithOld = makeAgent({ id: "stay-old", workspaceId: wsP.id, parentAgentId: "old-live" });
  const forestKeepOld = buildAgentForest([agOldLive, agNewHandoff, agStayWithOld]);
  assert.deepEqual(forestKeepOld.find((n) => n.agent.id === "old-live")?.children.map((c) => c.agent.id), ["stay-old"]);
  assert.equal(forestKeepOld.find((n) => n.agent.id === "new-handoff")?.children.length, 0);

  // 合成 from-agent 环路防死循环
  const cycMap = new Map<string, string>([
    ["host-1:missing", "host-1:cyc-a"],
    ["host-1:cyc-a", "host-1:cyc-b"],
    ["host-1:cyc-b", "host-1:cyc-a"],
  ]);
  assert.equal(resolveLiveHandoffTarget("host-1:missing", new Set(["host-1:other"]), cycMap), null);

  // 跨 Host 隔离：host-2 的接力会话绝不接管 host-1 的缺失父节点
  const agHost2Successor = makeAgent({
    id: "ag-h2-succ",
    hostId: "host-2",
    workspaceId: wsP.id,
    labels: { "context-handoff.from-agent": "shared-old-id" },
  });
  const agHost1Orphan = makeAgent({
    id: "ag-h1-orphan",
    hostId: "host-1",
    workspaceId: wsP.id,
    parentAgentId: "shared-old-id",
  });
  const crossHostForest = buildAgentForest([agHost2Successor, agHost1Orphan]);
  assert.equal(crossHostForest.length, 2);

  // 2. L2 多跳中间态全归档兜底（hop0 已归档，hop1..5 全归档，P 仅剩带接力标记的唯一根 ag-hop6；W 与 P 内子会话均指向 ag-hop0）
  const agHop6 = makeAgent({
    id: "ag-hop6",
    workspaceId: wsP.id,
    title: "Lead Hop 6",
    labels: { "context-handoff.from-agent": "ag-hop5-archived", "context-handoff.hop": "6" },
  });
  const agOrphanInP = makeAgent({
    id: "ag-p-orphan",
    workspaceId: wsP.id,
    title: "Orphan In P",
    parentAgentId: "ag-hop0-archived",
  });
  const agD1ToHop0 = makeAgent({
    id: "ag-d1-hop0",
    workspaceId: wsD1.id,
    title: "D1 Child Of Hop0",
    parentAgentId: "ag-hop0-archived",
  });
  const agD3ToHop0 = makeAgent({
    id: "ag-d3-hop0",
    workspaceId: wsD3.id,
    title: "D3 Unrelated To P",
    parentAgentId: "ag-hop0-archived",
  });

  const l2Model = buildUnifiedSidebarModel({
    workspaces: [wsP, wsD1, wsD3],
    multiRepoMap: new Map(),
    agents: [agHop6, agOrphanInP, agD1ToHop0, agD3ToHop0],
  });
  const pGroupL2 = l2Model.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-c-p");
  assert.ok(pGroupL2 && pGroupL2.kind === "project-group");
  const pEntryL2 = pGroupL2.entries[0]!;
  // 同区孤儿已归附 agHop6，P 保持单根
  assert.equal(pEntryL2.agentForest.length, 1);
  assert.equal(pEntryL2.agentForest[0]!.agent.id, "ag-hop6");
  assert.deepEqual(pEntryL2.agentForest[0]!.children.map((c) => c.agent.id), ["ag-p-orphan"]);
  // D1 成功归附 agHop6，未退化为 D2
  assert.equal(pEntryL2.agentForest[0]!.derivedWorkspaces?.length, 1);
  assert.equal(pEntryL2.agentForest[0]!.derivedWorkspaces![0]!.entry.workspace.id, wsD1.id);
  assert.equal(pEntryL2.childWorkspaces?.length ?? 0, 0);
  // 无 parentWorkspace 关系的无关跨区 D3 严禁误用 L2 挂进 agHop6
  assert.equal(pEntryL2.agentForest[0]!.crossWorkspaceChildren?.length ?? 0, 0);

  // 2b. L2 反例 1：P 有多个根会话（歧义），拒绝误挂
  const agUnrelatedRoot = makeAgent({ id: "ag-p-other-root", workspaceId: wsP.id, title: "Unrelated Root" });
  const l2AmbigModel = buildUnifiedSidebarModel({
    workspaces: [wsP, wsD1],
    multiRepoMap: new Map(),
    agents: [agHop6, agUnrelatedRoot, agOrphanInP, agD1ToHop0],
  });
  const pGroupAmbig = l2AmbigModel.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-c-p");
  assert.ok(pGroupAmbig && pGroupAmbig.kind === "project-group");
  const pEntryAmbig = pGroupAmbig.entries[0]!;
  assert.equal(pEntryAmbig.agentForest.length, 3); // agHop6, agUnrelatedRoot, agOrphanInP 均独立
  assert.equal(pEntryAmbig.childWorkspaces?.map((c) => c.workspace.id).includes(wsD1.id), true); // 退回 D2

  // 2c. L2 反例 2：P 唯一根会话无任何 handoff 标记，拒绝误挂
  const agPlainRoot = makeAgent({ id: "ag-plain-root", workspaceId: wsP.id, title: "Plain Root" });
  const l2NoMarkerModel = buildUnifiedSidebarModel({
    workspaces: [wsP, wsD1],
    multiRepoMap: new Map(),
    agents: [agPlainRoot, agOrphanInP, agD1ToHop0],
  });
  const pGroupPlain = l2NoMarkerModel.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-c-p");
  assert.ok(pGroupPlain && pGroupPlain.kind === "project-group");
  const pEntryPlain = pGroupPlain.entries[0]!;
  assert.equal(pEntryPlain.agentForest.length, 2); // agOrphanInP 不得误挂到 agPlainRoot
  assert.equal(pEntryPlain.childWorkspaces?.map((c) => c.workspace.id).includes(wsD1.id), true);

  // 2d. L2 反例 3：仅带正整数 hop（无 from-agent）合法生效；hop="0" 非法不生效
  const agHopOnlyValid = makeAgent({ id: "ag-hop-only", workspaceId: wsP.id, labels: { "context-handoff.hop": "3" } });
  const l2HopOnlyModel = buildUnifiedSidebarModel({
    workspaces: [wsP, wsD1],
    multiRepoMap: new Map(),
    agents: [agHopOnlyValid, agD1ToHop0],
  });
  const pGroupHopOnly = l2HopOnlyModel.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-c-p");
  assert.ok(pGroupHopOnly && pGroupHopOnly.kind === "project-group");
  assert.equal(pGroupHopOnly.entries[0]!.agentForest[0]!.derivedWorkspaces?.length, 1);

  const agHopZero = makeAgent({ id: "ag-hop-zero", workspaceId: wsP.id, labels: { "context-handoff.hop": "0" } });
  const l2HopZeroModel = buildUnifiedSidebarModel({
    workspaces: [wsP, wsD1],
    multiRepoMap: new Map(),
    agents: [agHopZero, agD1ToHop0],
  });
  const pGroupHopZero = l2HopZeroModel.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-c-p");
  assert.ok(pGroupHopZero && pGroupHopZero.kind === "project-group");
  assert.equal(pGroupHopZero.entries[0]!.childWorkspaces?.length, 1);
});

test("P1-1 回归: 同 Host 祖孙 P -> W1(空) -> W2 中 W2 会话指向 P.root 时保留 P.root 下的 D3 行", () => {
  const wsP = makeWorkspace({
    id: "ws-p1-1-p",
    projectId: "proj-p1-1-p",
    projectRootPath: "/repos/p11-p",
    directory: "/repos/p11-p",
    title: "Grandparent P",
  });
  const wsW1 = makeWorkspace({
    id: "ws-p1-1-w1",
    projectId: "proj-p1-1-w1",
    projectRootPath: "/repos/p11-w1",
    directory: "/repos/p11-w1",
    kind: "worktree",
    title: "Empty Bridge W1",
    parentWorkspace: { id: wsP.id },
  });
  const wsW2 = makeWorkspace({
    id: "ws-p1-1-w2",
    projectId: "proj-p1-1-w2",
    projectRootPath: "/repos/p11-w2",
    directory: "/repos/p11-w2",
    kind: "worktree",
    title: "Grandchild W2",
    parentWorkspace: { id: wsW1.id },
  });
  const agPRoot = makeAgent({
    id: "ag-p1-1-root",
    workspaceId: wsP.id,
    title: "P Root",
    cwd: wsP.directory,
  });
  const agW2Child = makeAgent({
    id: "ag-p1-1-child",
    workspaceId: wsW2.id,
    title: "W2 Child",
    cwd: wsW2.directory,
    parentAgentId: agPRoot.id,
  });

  const model = buildUnifiedSidebarModel({
    workspaces: [wsP, wsW1, wsW2],
    multiRepoMap: new Map(),
    agents: [agPRoot, agW2Child],
  });
  const pGroup = model.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-p1-1-p");
  assert.ok(pGroup && pGroup.kind === "project-group");
  const pRootNode = pGroup.entries[0]!.agentForest[0]!;
  assert.equal(pRootNode.crossWorkspaceChildren?.length, 1);
  assert.equal(pRootNode.crossWorkspaceChildren![0]!.node.agent.id, agW2Child.id);
});

test("P1-2 回归: 旧父在第三工作区 R 仍可见时，绝不提前 L1 改挂到 P/successor 或误判 D1", () => {
  const wsR = makeWorkspace({
    id: "ws-p1-2-r",
    projectId: "proj-p1-2-r",
    projectRootPath: "/repos/p12-r",
    directory: "/repos/p12-r",
    title: "Third Workspace R",
  });
  const wsP = makeWorkspace({
    id: "ws-p1-2-p",
    projectId: "proj-p1-2-p",
    projectRootPath: "/repos/p12-p",
    directory: "/repos/p12-p",
    title: "Container P",
  });
  const wsW = makeWorkspace({
    id: "ws-p1-2-w",
    projectId: "proj-p1-2-w",
    projectRootPath: "/repos/p12-w",
    directory: "/repos/p12-w",
    kind: "worktree",
    title: "Derived W",
    parentWorkspace: { id: wsP.id },
  });
  const agOld = makeAgent({ id: "ag-p1-2-old", workspaceId: wsR.id, title: "Old Live" });
  const agSuccessor = makeAgent({
    id: "ag-p1-2-succ",
    workspaceId: wsP.id,
    title: "P Successor",
    labels: { "context-handoff.from-agent": agOld.id },
  });
  const agChild1 = makeAgent({
    id: "ag-p1-2-c1",
    workspaceId: wsP.id,
    title: "Child1 In P",
    parentAgentId: agOld.id,
  });
  const agChild2 = makeAgent({
    id: "ag-p1-2-c2",
    workspaceId: wsW.id,
    title: "Child2 In W",
    parentAgentId: agOld.id,
  });

  const model = buildUnifiedSidebarModel({
    workspaces: [wsR, wsP, wsW],
    multiRepoMap: new Map(),
    agents: [agOld, agSuccessor, agChild1, agChild2],
  });
  const rGroup = model.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-p1-2-r");
  const pGroup = model.unifiedItems.find((it) => it.kind === "project-group" && it.projectId === "proj-p1-2-p");
  assert.ok(rGroup && rGroup.kind === "project-group");
  assert.ok(pGroup && pGroup.kind === "project-group");

  const oldNode = rGroup.entries[0]!.agentForest[0]!;
  assert.deepEqual(
    (oldNode.crossWorkspaceChildren ?? []).map((c) => c.node.agent.id).sort(),
    [agChild1.id, agChild2.id],
  );

  const pEntry = pGroup.entries[0]!;
  const succNode = pEntry.agentForest.find((n) => n.agent.id === agSuccessor.id);
  assert.ok(succNode);
  assert.equal(succNode.children.length, 0);
  assert.equal(succNode.derivedWorkspaces?.length ?? 0, 0);
  assert.deepEqual(
    (pEntry.childWorkspaces ?? []).map((cw) => cw.workspace.id),
    [wsW.id],
  );
});

test("P1-3 回归: 多仓工作区 P 的 api 桶内 L2 孤儿归附同步反映在 repoSessionGroups[api].agentForest 与 allParentKeys", () => {
  const wsMulti = makeWorkspace({
    id: "ws-p1-3-multi",
    projectId: "proj-p1-3-multi",
    projectRootPath: "/multi/p13",
    directory: "/multi/p13",
    title: "Multi P1-3",
  });
  const meta = makeMeta("p13");
  const agNewRoot = makeAgent({
    id: "ag-p1-3-new-root",
    workspaceId: wsMulti.id,
    title: "API New Root",
    cwd: "/multi/p13/api",
    labels: { "context-handoff.from-agent": "ag-p1-3-hop2-archived" },
  });
  const agChild = makeAgent({
    id: "ag-p1-3-child",
    workspaceId: wsMulti.id,
    title: "API Child",
    cwd: "/multi/p13/api",
    parentAgentId: "ag-p1-3-hop1-archived",
  });

  const model = buildUnifiedSidebarModel({
    workspaces: [wsMulti],
    multiRepoMap: new Map([[toHostScopedKey("host-1", wsMulti.id), meta]]),
    agents: [agNewRoot, agChild],
  });
  const multiItem = model.unifiedItems.find((it) => it.kind === "multi-repo");
  assert.ok(multiItem && multiItem.kind === "multi-repo");
  const apiGroup = multiItem.entry.repoSessionGroups.find((g) => g.repo.alias === "api");
  assert.ok(apiGroup);
  assert.equal(apiGroup.agentForest.length, 1);
  assert.equal(apiGroup.agentForest[0]!.agent.id, agNewRoot.id);
  assert.deepEqual(
    apiGroup.agentForest[0]!.children.map((c) => c.agent.id),
    [agChild.id],
  );
  assert.equal(model.allParentKeys.includes(toHostScopedKey("host-1", agNewRoot.id)), true);
});

test("MRA-002: 空多仓规划工作区分类、MRS-001 单仓特例隔离与 C-1 五态状态徽标", () => {
  const wsEmptyPlanning = makeWorkspace({
    id: "ws-empty-plan",
    projectId: "proj-empty-plan",
    directory: "/tmp/ws-empty-plan",
    projectRootPath: "/tmp/ws-empty-plan",
    title: "AI 规划工作区",
  });
  const wsOneRepo = makeWorkspace({
    id: "ws-one-repo",
    projectId: "proj-one-repo",
    directory: "/tmp/ws-one-repo",
    projectRootPath: "/tmp/ws-one-repo",
    title: "1-repo 容器",
  });

  const metaEmptyPlanning: MultiRepoMeta = {
    version: 1,
    kind: "multi-repo",
    slug: "ai-plan",
    rootDir: "/tmp/ws-empty-plan",
    repos: [],
    reviewedHashes: {},
    serviceAuditLog: [],
    planningOrigin: "ai-session",
    planningPhase: "planning",
  };
  const metaOneRepo: MultiRepoMeta = {
    version: 1,
    kind: "multi-repo",
    slug: "one-repo",
    rootDir: "/tmp/ws-one-repo",
    repos: [
      {
        id: "repo-1",
        projectId: "proj-orig",
        alias: "svc-a",
        repoRoot: "/repos/svc-a",
        worktreePath: "/tmp/ws-one-repo/svc-a",
        branch: "feat/one",
        baseBranch: "main",
      },
    ],
    reviewedHashes: {},
    serviceAuditLog: [],
  };
  const metaHistoricalReadyEmpty: MultiRepoMeta = {
    version: 1,
    kind: "multi-repo",
    slug: "hist-empty",
    rootDir: "/tmp/hist-empty",
    repos: [],
    reviewedHashes: {},
    serviceAuditLog: [],
  };

  // 1. splitMultiAndSingleWorkspaces 与 buildUnifiedSidebarModel：空多仓规划态归入 multi-repo，1-repo 仍归入单仓组
  const map = new Map<string, MultiRepoMeta>([
    [toHostScopedKey("host-1", "ws-empty-plan"), metaEmptyPlanning],
    [toHostScopedKey("host-1", "ws-one-repo"), metaOneRepo],
  ]);
  const split = splitMultiAndSingleWorkspaces([wsEmptyPlanning, wsOneRepo], map);
  assert.deepEqual(
    split.multiWorkspaces.map((m) => m.workspace.id),
    ["ws-empty-plan"],
  );
  assert.deepEqual(
    split.singleWorkspaces.map((s) => s.id),
    ["ws-one-repo"],
  );

  const model = buildUnifiedSidebarModel({
    workspaces: [wsEmptyPlanning, wsOneRepo],
    multiRepoMap: map,
    agents: [],
  });
  assert.equal(model.unifiedItems.filter((i) => i.kind === "multi-repo").length, 1);
  assert.equal(
    (model.unifiedItems.find((i) => i.kind === "multi-repo") as { scopedKey: string } | undefined)?.scopedKey,
    toHostScopedKey("host-1", "ws-empty-plan"),
  );
  assert.equal(model.unifiedItems.filter((i) => i.kind === "project-group").length, 1);

  // 2. resolveWorkspacePlanningBadge 五态与历史/null 映射
  assert.equal(resolveWorkspacePlanningBadge(null), null);
  assert.equal(resolveWorkspacePlanningBadge(metaHistoricalReadyEmpty), null);
  assert.equal(resolveWorkspacePlanningBadge({ ...metaEmptyPlanning, planningPhase: "planning" })?.label, "规划中");
  assert.equal(resolveWorkspacePlanningBadge({ ...metaEmptyPlanning, planningPhase: "proposal_ready" })?.label, "待确认");
  assert.equal(resolveWorkspacePlanningBadge({ ...metaEmptyPlanning, planningPhase: "provisioning" })?.label, "准备中");
  assert.equal(resolveWorkspacePlanningBadge({ ...metaEmptyPlanning, planningPhase: "failed" })?.label, "失败");
  assert.equal(resolveWorkspacePlanningBadge({ ...metaEmptyPlanning, planningPhase: "ready" }), null);
});

test("MRA-002 × 9bd45ae 防回归: 四种规划态空多仓工作区（顶层与派生）绝不被空派生隐藏逻辑过滤", () => {
  const wsParent = makeWorkspace({
    id: "ws-mra-parent",
    projectId: "proj-mra-parent",
    directory: "/repos/mra-parent",
    projectRootPath: "/repos/mra-parent",
    title: "Parent Workspace",
  });
  const agParent = makeAgent({ id: "ag-mra-parent", workspaceId: wsParent.id, title: "Parent Lead" });
  const wsOrdinaryEmptyLeaf = makeWorkspace({
    id: "ws-mra-ordinary-empty-leaf",
    projectId: "proj-mra-ord-empty",
    directory: "/repos/mra-ord-empty",
    projectRootPath: "/repos/mra-ord-empty",
    kind: "worktree",
    title: "Ordinary Empty Leaf",
    parentWorkspace: { id: wsParent.id },
  });

  const phases = ["planning", "proposal_ready", "provisioning", "failed"] as const;
  const planWorkspaces = phases.flatMap((phase) => [
    makeWorkspace({
      id: `ws-plan-top-${phase}`,
      projectId: `proj-plan-top-${phase}`,
      directory: `/multi/plan-top-${phase}`,
      projectRootPath: `/multi/plan-top-${phase}`,
      title: `Plan Top ${phase}`,
    }),
    makeWorkspace({
      id: `ws-plan-derived-${phase}`,
      projectId: `proj-plan-derived-${phase}`,
      directory: `/multi/plan-derived-${phase}`,
      projectRootPath: `/multi/plan-derived-${phase}`,
      title: `Plan Derived ${phase}`,
      parentWorkspace: { id: wsParent.id },
    }),
  ]);

  const multiRepoMap = new Map<string, MultiRepoMeta>();
  for (const phase of phases) {
    for (const prefix of ["top", "derived"] as const) {
      const id = `ws-plan-${prefix}-${phase}`;
      multiRepoMap.set(toHostScopedKey("host-1", id), {
        version: 1,
        kind: "multi-repo",
        slug: `plan-${prefix}-${phase}`,
        rootDir: `/multi/plan-${prefix}-${phase}`,
        repos: [],
        reviewedHashes: {},
        serviceAuditLog: [],
        planningOrigin: "ai-session",
        planningPhase: phase,
      });
    }
  }

  // activeWorkspaceKey=null 且 0 会话时：普通空派生叶子应被隐藏（hiddenEmptyCount=1），而 8 个规划态空多仓工作区全部保留
  const model = buildUnifiedSidebarModel({
    workspaces: [wsParent, wsOrdinaryEmptyLeaf, ...planWorkspaces],
    multiRepoMap,
    agents: [agParent],
    activeWorkspaceKey: null,
  });

  assert.equal(model.hiddenEmptyCount, 1);

  const visibleTopMultiIds = model.unifiedItems
    .filter((item): item is Extract<typeof item, { kind: "multi-repo" }> => item.kind === "multi-repo")
    .map((item) => item.entry.workspace.id);
  assert.deepEqual(
    visibleTopMultiIds.sort(),
    phases.map((phase) => `ws-plan-top-${phase}`).sort(),
  );

  const parentGroup = model.unifiedItems.find(
    (item) => item.kind === "project-group" && item.projectId === "proj-mra-parent",
  );
  assert.ok(parentGroup && parentGroup.kind === "project-group");
  const parentEntry = parentGroup.entries[0]!;
  const visibleDerivedIds = (parentEntry.childWorkspaces ?? []).map((child) => child.workspace.id);
  assert.deepEqual(
    visibleDerivedIds.sort(),
    phases.map((phase) => `ws-plan-derived-${phase}`).sort(),
  );
  assert.equal(visibleDerivedIds.includes(wsOrdinaryEmptyLeaf.id), false);
});

test("Paseo 0.22.0+ 无项目独立工作区（project/project* 为 null/undefined/空串）不崩溃且独立分组", () => {
  // 1) isBotsProject 接受 null/undefined/"" projectDisplayName 与 projectRootPath 不抛 TypeError
  for (const displayName of [null, undefined, "", "   "] as const) {
    for (const rootPath of [null, undefined, ""] as const) {
      assert.equal(
        isBotsProject({
          kind: "directory",
          projectDisplayName: displayName,
          projectRootPath: rootPath,
          directory: "/tmp/standalone-notes",
        }),
        false,
      );
    }
  }
  // 正例：托管 Bots 目录路径仍归入 Bots，projectDisplayName === "Bots" 仍识别为 Bots
  assert.equal(
    isBotsProject({
      kind: "directory",
      projectDisplayName: null,
      projectRootPath: null,
      directory: "/Users/test/.paseo/plugin-data/paseo-bots/shared/Bots/bot-alpha",
    }),
    true,
  );
  assert.equal(
    isBotsProject({
      kind: "directory",
      projectDisplayName: " Bots ",
      projectRootPath: undefined,
      directory: "/tmp/legacy-bots",
    }),
    true,
  );

  // 2) isVisibleSidebarWorkspace 兼容无项目工作区（projectRootPath 为 null/undefined）
  assert.equal(
    isVisibleSidebarWorkspace({
      background: false,
      archivingAt: null,
      kind: "directory",
      projectRootPath: null,
      directory: "/tmp/standalone-alpha",
    }),
    true,
  );
  assert.equal(
    isVisibleSidebarWorkspace({
      background: true,
      archivingAt: null,
      kind: "directory",
      projectRootPath: undefined,
      directory: "/tmp/standalone-bg",
    }),
    false,
  );

  // 3) buildUnifiedSidebarModel 与 splitMultiAndSingleWorkspaces 正确处理多个无项目独立工作区，不合并为同一空组且不生成 host:null/host: 碰撞 key
  const wsA = makeWorkspace({
    id: "ws-noproj-a",
    projectId: "",
    projectDisplayName: "",
    projectRootPath: "",
    directory: "/tmp/standalone-alpha",
    kind: "directory",
    name: "standalone-alpha",
    project: undefined,
  });
  const wsB = makeWorkspace({
    id: "ws-noproj-b",
    projectId: null,
    projectDisplayName: null,
    projectRootPath: null,
    directory: "/tmp/standalone-beta",
    kind: "directory",
    name: "standalone-beta",
    project: null,
  });
  const wsC = makeWorkspace({
    id: "ws-noproj-c",
    projectId: undefined,
    projectDisplayName: undefined,
    projectRootPath: undefined,
    directory: "/tmp/standalone-gamma",
    kind: "directory",
    name: "standalone-gamma",
    project: undefined,
  });
  const agA = makeAgent({ id: "ag-a", workspaceId: "ws-noproj-a", title: "Alpha task" });
  const agB = makeAgent({ id: "ag-b", workspaceId: "ws-noproj-b", title: "Beta task" });
  const agC = makeAgent({ id: "ag-c", workspaceId: "ws-noproj-c", title: "Gamma task" });

  const split = splitMultiAndSingleWorkspaces([wsA, wsB, wsC], new Map());
  assert.equal(split.singleGroups.length, 3);
  assert.deepEqual(
    split.singleGroups.map((g) => g.projectDisplayName).sort(),
    ["standalone-alpha", "standalone-beta", "standalone-gamma"],
  );
  assert.equal(new Set(split.singleGroups.map((g) => g.projectKey)).size, 3);

  const model = buildUnifiedSidebarModel({
    workspaces: [wsA, wsB, wsC],
    multiRepoMap: new Map(),
    agents: [agA, agB, agC],
    activeWorkspaceKey: null,
  });
  const projectGroups = model.unifiedItems.filter(
    (item): item is Extract<typeof item, { kind: "project-group" }> => item.kind === "project-group",
  );
  assert.equal(projectGroups.length, 3);
  assert.deepEqual(
    projectGroups.map((g) => g.displayName).sort(),
    ["standalone-alpha", "standalone-beta", "standalone-gamma"],
  );
  // 校验 projectKey 互不碰撞，绝不退化为 "host:" / "host:null" / "host:undefined"
  const projectKeys = projectGroups.map((g) => g.projectKey);
  assert.equal(new Set(projectKeys).size, 3);
  for (const key of projectKeys) {
    assert.equal(/:(?:|null|undefined)$/.test(key), false, `非法退化 projectKey: ${key}`);
  }
  for (const group of projectGroups) {
    assert.equal(group.projectId, "");
    assert.equal(group.project, null);
  }

  // 4) resolveProjectGroupDisplayName、resolveWorkspaceSourceLabel 与搜索过滤在无项目空字段下均安全工作
  assert.equal(
    resolveProjectGroupDisplayName({ workspace: wsB, gitInfo: undefined, project: null }),
    "standalone-beta",
  );
  assert.equal(
    resolveWorkspaceSourceLabel({ workspace: wsB, gitInfo: undefined, matchedProject: null }),
    "standalone-beta",
  );
  const searched = buildUnifiedSidebarModel({
    workspaces: [wsA, wsB, wsC],
    multiRepoMap: new Map(),
    agents: [agA, agB, agC],
    activeWorkspaceKey: null,
    searchQuery: "beta",
  });
  const searchedGroups = searched.unifiedItems.filter(
    (item): item is Extract<typeof item, { kind: "project-group" }> => item.kind === "project-group",
  );
  assert.equal(searchedGroups.length, 1);
  assert.equal(searchedGroups[0]!.displayName, "standalone-beta");

  // 5) 源码防回归守卫：MultiRepoSidebar.tsx 严禁裸解引用 .project.key / projectDisplayName. / projectRootPath.
  const sidebarSource = fs.readFileSync(
    path.resolve(import.meta.dirname, "../client/sidebar/MultiRepoSidebar.tsx"),
    "utf8",
  );
  assert.equal(/\bw\.project\.key\b/.test(sidebarSource), false, "MultiRepoSidebar.tsx 严禁裸解引用 w.project.key");
  assert.equal(/\bprojectDisplayName\./.test(sidebarSource), false, "MultiRepoSidebar.tsx 严禁裸解引用 projectDisplayName.*");
  assert.equal(/\bprojectRootPath\./.test(sidebarSource), false, "MultiRepoSidebar.tsx 严禁裸解引用 projectRootPath.*");
});

test("extractExternalWorkspaceBadges: 合法解析、确定性排序、空/畸形输入容错、>2 截断、超长文本截断与非法字段清洗", () => {
  // 1) 空值与畸形输入容错
  assert.deepEqual(extractExternalWorkspaceBadges(null), []);
  assert.deepEqual(extractExternalWorkspaceBadges(undefined), []);
  assert.deepEqual(extractExternalWorkspaceBadges("raw-string"), []);
  assert.deepEqual(extractExternalWorkspaceBadges([]), []);
  assert.deepEqual(extractExternalWorkspaceBadges({}), []);
  assert.deepEqual(extractExternalWorkspaceBadges({ "paseo.externalBadges": null }), []);
  assert.deepEqual(extractExternalWorkspaceBadges({ "paseo.externalBadges": [] }), []);
  assert.deepEqual(
    extractExternalWorkspaceBadges({
      "paseo.externalBadges": {
        "bad-null": null,
        "bad-num": 42,
        "empty-label": { label: "   ", tone: "info" },
        "": { label: "PROJ-0" },
        ["x".repeat(65)]: { label: "PROJ-TOO-LONG-PLUGIN" },
      },
    }),
    [],
  );

  // 2) 合法解析 + pluginId 字典序确定性排序 + 字段保留
  const parsed = extractExternalWorkspaceBadges({
    "paseo.externalBadges": {
      "zeta-plugin": {
        label: "  Release Ready  ",
        tone: "good",
        icon: "CheckCircle2",
        tooltip: "Deployment verified",
        panelId: "zeta-plugin/release-status",
      },
      "alpha-tracker": {
        label: "PROJ-42",
        tone: "info",
        icon: "Layers",
        tooltip: "Issue tracker item PROJ-42",
        panelId: "alpha-tracker/issue-panel",
      },
    },
  });
  assert.deepEqual(parsed, [
    {
      pluginId: "alpha-tracker",
      label: "PROJ-42",
      tone: "info",
      icon: "Layers",
      tooltip: "Issue tracker item PROJ-42",
      panelId: "alpha-tracker/issue-panel",
    },
    {
      pluginId: "zeta-plugin",
      label: "Release Ready",
      tone: "good",
      icon: "CheckCircle2",
      tooltip: "Deployment verified",
      panelId: "zeta-plugin/release-status",
    },
  ]);

  // 3) >2 枚上限截断（按 pluginId 字典序保留前 2 枚有效项）
  const capped = extractExternalWorkspaceBadges({
    "paseo.externalBadges": {
      "plugin-d": { label: "PROJ-4", tone: "bad" },
      "plugin-a": { label: "   " }, // 无效空 label 被跳过
      "plugin-c": { label: "PROJ-3", tone: "warn" },
      "plugin-b": { label: "PROJ-2", tone: "info" },
      "plugin-e": { label: "PROJ-5", tone: "good" },
    },
  });
  assert.deepEqual(
    capped.map((b) => [b.pluginId, b.label]),
    [
      ["plugin-b", "PROJ-2"],
      ["plugin-c", "PROJ-3"],
    ],
  );

  // 4) 超长 label（>60 截断并追加 …）、超长 tooltip（截断 <=120）以及非法 tone/icon/panelId 清洗
  const longLabel = "A".repeat(75);
  const longTooltip = "T".repeat(150);
  const sanitized = extractExternalWorkspaceBadges({
    "paseo.externalBadges": {
      "issue-tracker": {
        label: `  ${longLabel}  `,
        tone: "not-a-valid-tone",
        icon: "../evil-icon",
        tooltip: ` ${longTooltip} `,
        panelId: "../../etc/passwd",
      },
      "ci-status": {
        label: "CI-99",
        tone: 123,
        icon: "123InvalidStart",
        panelId: "missing-slash",
      },
    },
  });
  assert.equal(sanitized.length, 2);
  assert.deepEqual(sanitized[0], {
    pluginId: "ci-status",
    label: "CI-99",
    tone: "neutral",
  });
  assert.deepEqual(sanitized[1], {
    pluginId: "issue-tracker",
    label: `${"A".repeat(60)}…`,
    tone: "neutral",
    tooltip: "T".repeat(120),
  });

  // 5) panelId 注入与边界校验
  assert.equal(isValidExternalWorkspacePanelId("issue-tracker/detail-panel"), true);
  assert.equal(isValidExternalWorkspacePanelId("plugin.v2/panel_1"), true);
  assert.equal(isValidExternalWorkspacePanelId("no-slash"), false);
  assert.equal(isValidExternalWorkspacePanelId("a/b/c"), false);
  assert.equal(isValidExternalWorkspacePanelId("issue-tracker/panel?inject=1"), false);
  assert.equal(isValidExternalWorkspacePanelId("../escape/panel"), false);
  assert.equal(isValidExternalWorkspacePanelId("issue-tracker/panel space"), false);
});

test("buildUnifiedSidebarModel: 透传 externalBadges 至多仓组与单仓行模型，且侧栏 groupBy 与 panelId 降级守卫生效", () => {
  const trackerBadges = extractExternalWorkspaceBadges({
    "paseo.externalBadges": {
      "issue-tracker": {
        label: "PROJ-42",
        tone: "info",
        panelId: "issue-tracker/detail",
      },
    },
  });
  const ciBadges = extractExternalWorkspaceBadges({
    "paseo.externalBadges": {
      "ci-bot": {
        label: "Checks OK",
        tone: "good",
      },
    },
  });

  const wsMulti = makeWorkspace({
    id: "ws-ext-multi",
    directory: "/multi/ext-multi",
    kind: "directory",
    title: "Multi With Badges",
    externalBadges: trackerBadges,
  });
  const wsSingle = makeWorkspace({
    id: "ws-ext-single",
    projectId: "proj-ext",
    projectRootPath: "/repos/ext-single",
    directory: "/repos/ext-single",
    title: "Single With Badges",
    externalBadges: ciBadges,
  });
  const wsPlain = makeWorkspace({
    id: "ws-ext-plain",
    projectId: "proj-ext",
    projectRootPath: "/repos/ext-single",
    directory: "/repos/ext-plain",
    title: "Single Plain",
  });

  const model = buildUnifiedSidebarModel({
    workspaces: [wsMulti, wsSingle, wsPlain],
    multiRepoMap: new Map([[toHostScopedKey("host-1", wsMulti.id), makeMeta("ext-multi")]]),
    agents: [
      makeAgent({ id: "ag-ext-m", workspaceId: wsMulti.id, title: "Lead" }),
      makeAgent({ id: "ag-ext-s", workspaceId: wsSingle.id, title: "Worker" }),
      makeAgent({ id: "ag-ext-p", workspaceId: wsPlain.id, title: "Plain Worker" }),
    ],
  });

  const multiItem = model.unifiedItems.find(
    (item): item is Extract<typeof item, { kind: "multi-repo" }> =>
      item.kind === "multi-repo" && item.entry.workspace.id === wsMulti.id,
  );
  assert.ok(multiItem, "多仓项应存在于统一侧栏模型");
  assert.deepEqual(multiItem.entry.externalBadges, trackerBadges);
  assert.deepEqual(multiItem.entry.workspace.externalBadges, trackerBadges);

  const singleGroup = model.unifiedItems.find(
    (item): item is Extract<typeof item, { kind: "project-group" }> =>
      item.kind === "project-group" && item.projectId === "proj-ext",
  );
  assert.ok(singleGroup, "单仓项目分组应存在于统一侧栏模型");
  const singleWithBadges = singleGroup.entries.find((e) => e.workspace.id === wsSingle.id);
  const singlePlain = singleGroup.entries.find((e) => e.workspace.id === wsPlain.id);
  assert.deepEqual(singleWithBadges?.externalBadges, ciBadges);
  assert.deepEqual(singleWithBadges?.workspace.externalBadges, ciBadges);
  assert.equal(singlePlain?.externalBadges, undefined);

  // 源码守卫：useWorkspaces({ groupBy }) 仅纳入归一化后的 externalBadges，绝不序列化整份 w.metadata
  const sidebarSource = fs.readFileSync(
    path.resolve(import.meta.dirname, "../client/sidebar/MultiRepoSidebar.tsx"),
    "utf8",
  );
  const groupByStart = sidebarSource.indexOf("const workspaceGroups = useWorkspaces(");
  const groupByEnd = sidebarSource.indexOf("const workspaces = useMemo", groupByStart);
  assert.ok(groupByStart > 0 && groupByEnd > groupByStart);
  const groupByBlock = sidebarSource.slice(groupByStart, groupByEnd);
  assert.match(groupByBlock, /extractExternalWorkspaceBadges\(/, "groupBy 必须使用 extractExternalWorkspaceBadges 归一化提取");
  assert.equal(/\bmetadata:\s*w\.metadata\b/.test(groupByBlock), false, "groupBy 严禁把整份 w.metadata 纳入序列化键");

  // 源码守卫：index.client.tsx onOpenExternalPanel 校验 panelId、同 host 并在 try/catch 内调用 workspaceLayout explorer 面板
  const indexClientSource = fs.readFileSync(
    path.resolve(import.meta.dirname, "../index.client.tsx"),
    "utf8",
  );
  const panelHandlerStart = indexClientSource.indexOf("onOpenExternalPanel=");
  assert.ok(panelHandlerStart > 0, "index.client.tsx 必须向 MultiRepoSidebar 传入 onOpenExternalPanel");
  const panelHandlerEnd = indexClientSource.indexOf("/>", panelHandlerStart);
  assert.ok(panelHandlerEnd > panelHandlerStart, "index.client.tsx 必须闭合 MultiRepoSidebar 标签");
  const panelHandlerBlock = indexClientSource.slice(panelHandlerStart, panelHandlerEnd);
  assert.match(panelHandlerBlock, /isValidExternalWorkspacePanelId\(panelId\)/, "打开面板前必须严格校验 panelId");
  assert.match(panelHandlerBlock, /placement:\s*\{\s*type:\s*"explorer"\s*\}/, "打开外部面板必须使用 explorer placement");
  assert.match(panelHandlerBlock, /workspaceLayout\?\.open\?\.\(\{\s*panelId\s*\}\)/, "explorer 位置不被面板允许时必须回退默认位置打开");
});

test("SingleWorkspaceRow 回归：D1 DerivedWorkspaceBranch 与 D2 NestedChildWorkspaceBranch 均透传并渲染可点按 ExternalBadgeRow，点击阻止冒泡且命中回调", async (t) => {
  const rnStubUrl = new URL("./helpers/react-native-stub.ts", import.meta.url).href;
  const tempStubDir = fs.mkdtempSync(path.join(os.tmpdir(), "p0-ext-badge-branch-stubs-"));
  const writeTempStub = (fileName: string, content: string): string => {
    const filePath = path.join(tempStubDir, fileName);
    fs.writeFileSync(filePath, content, "utf8");
    return pathToFileURL(filePath).href;
  };

  const reactStubUrl = writeTempStub(
    "react-stub.ts",
    [
      "export const Fragment = Symbol.for('react.fragment');",
      "export function createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {",
      "  const flatChildren = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;",
      "  return { $$typeof: Symbol.for('react.transitional.element'), type, props: { ...(props ?? {}), ...(flatChildren !== undefined ? { children: flatChildren } : {}) } };",
      "}",
      "export function useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {",
      "  return [typeof init === 'function' ? (init as () => T)() : init, () => {}];",
      "}",
      "export function useRef<T>(init: T) { return { current: init }; }",
      "export function useMemo<T>(factory: () => T) { return factory(); }",
      "export function useCallback<T>(fn: T) { return fn; }",
      "export function useEffect() {}",
      "export function useLayoutEffect() {}",
      "export function useSyncExternalStore(_sub: unknown, getSnapshot: () => unknown) { return getSnapshot(); }",
      "export default { Fragment, createElement, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore };",
    ].join("\n"),
  );
  const reactJsxRuntimeStubUrl = writeTempStub(
    "react-jsx-runtime-stub.ts",
    [
      "export const Fragment = Symbol.for('react.fragment');",
      "export function jsx(type: unknown, props: Record<string, unknown> | null, key?: string) {",
      "  return { $$typeof: Symbol.for('react.transitional.element'), type, key: key ?? null, props: props ?? {} };",
      "}",
      "export const jsxs = jsx;",
      "export const jsxDEV = jsx;",
    ].join("\n"),
  );
  const uiStubUrl = writeTempStub(
    "plugin-ui-stub.ts",
    [
      "export const Icon = function Icon(props: Record<string, unknown>) { return { type: 'Icon', props }; };",
      "const ModalContent = function ModalContent(props: Record<string, unknown>) { return { type: 'ModalContent', props }; };",
      "export const Modal = Object.assign(function Modal(props: Record<string, unknown>) { return { type: 'Modal', props }; }, { Content: ModalContent });",
      "export const ScrollView = function ScrollView(props: Record<string, unknown>) { return { type: 'ScrollView', props }; };",
      "export const FlatList = function FlatList(props: Record<string, unknown>) { return { type: 'FlatList', props }; };",
      "export const TextInput = function TextInput(props: Record<string, unknown>) { return { type: 'TextInput', props }; };",
      "export const SidebarRow = function SidebarRow(props: Record<string, unknown>) { return { type: 'SidebarRow', props }; };",
      "export function useToast() { return { show() {}, error() {} }; }",
    ].join("\n"),
  );
  const rnExtendedStubUrl = writeTempStub(
    "react-native-extended-stub.ts",
    [
      `export * from ${JSON.stringify(rnStubUrl)};`,
      "export const Pressable = function Pressable(props: Record<string, unknown>) { return { type: 'Pressable', props }; };",
      "export const Text = function Text(props: Record<string, unknown>) { return { type: 'Text', props }; };",
      "export const View = function View(props: Record<string, unknown>) { return { type: 'View', props }; };",
      "export const StyleSheet = { create: <T,>(styles: T): T => styles };",
      "export const Animated = { Value: class { constructor(public v: number) {} interpolate() { return 0; } }, View: 'AnimatedView', loop: () => ({ start() {}, stop() {} }), timing: () => ({}) };",
      "export const Easing = { linear: () => 0 };",
    ].join("\n"),
  );
  const tanstackStubUrl = writeTempStub(
    "tanstack-stub.ts",
    "export function useQuery() { return { data: undefined, status: 'success' }; } export function useQueryClient() { return { invalidateQueries: async () => {} }; }",
  );
  const pluginClientStubUrl = writeTempStub(
    "plugin-client-stub.ts",
    "export function usePaseo() { return {}; } export function useWorkspaces() { return []; } export function useAgents() { return []; } export function useProjects() { return []; } export function useRpc() { return async () => ({}); } export function useSubscription() {} export function useHosts() { return []; } export function getPaseoClient() { return {}; }",
  );
  const wizardStubUrl = writeTempStub(
    "wizard-stub.ts",
    "export const ArchiveConfirmModal = () => null; export const AttachRepoModal = () => null; export const DetachRepoConfirmModal = () => null; export const SingleWorkspaceArchiveModal = () => null; export const UpgradeToMultiRepoModal = () => null;",
  );
  const createModalStubUrl = writeTempStub("create-modal-stub.ts", "export const CreateSessionModal = () => null;");
  const deviceSyncStubUrl = writeTempStub("device-sync-stub.ts", "export const DeviceUiStoreSync = () => null;");
  const hostNavStubUrl = writeTempStub(
    "host-nav-stub.ts",
    "export function createHostHeaderNavCollapseController() { return { sync() {}, dispose() {} }; }",
  );

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "react") return { url: reactStubUrl, shortCircuit: true };
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") {
        return { url: reactJsxRuntimeStubUrl, shortCircuit: true };
      }
      if (specifier === "@getpaseo/plugin/client/ui") return { url: uiStubUrl, shortCircuit: true };
      if (specifier === "@getpaseo/plugin/client") return { url: pluginClientStubUrl, shortCircuit: true };
      if (specifier === "react-native") return { url: rnExtendedStubUrl, shortCircuit: true };
      if (specifier === "@tanstack/react-query") return { url: tanstackStubUrl, shortCircuit: true };
      if (context.parentURL?.includes("/client/sidebar/")) {
        if (specifier.includes("Wizard") || specifier.includes("Modal")) {
          if (specifier === "./CreateSessionModal") return { url: createModalStubUrl, shortCircuit: true };
          return { url: wizardStubUrl, shortCircuit: true };
        }
        if (specifier === "../store/use-device-ui-store-sync") return { url: deviceSyncStubUrl, shortCircuit: true };
        if (specifier === "./host-nav-collapse") return { url: hostNavStubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => {
    hooks.deregister();
    fs.rmSync(tempStubDir, { recursive: true, force: true });
  });

  const sidebarMod = (await import(
    `${new URL("../client/sidebar/MultiRepoSidebar.tsx", import.meta.url).href}?ext-badge-regression=1`
  )) as {
    readonly SingleWorkspaceRow: (props: Record<string, unknown>) => unknown;
  };

  interface RenderedNode {
    readonly type: unknown;
    readonly props: Record<string, unknown>;
  }
  const HOST_PRIMITIVES = new Set(["Pressable", "View", "Text", "Icon", "ScrollView", "FlatList", "TextInput"]);
  const expandTree = (node: unknown): RenderedNode[] => {
    if (node == null || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(expandTree);
    const el = node as RenderedNode;
    if (el.type === Symbol.for("react.fragment")) {
      return expandTree(el.props?.children);
    }
    if (typeof el.type === "function") {
      const fnName = el.type.name;
      if (HOST_PRIMITIVES.has(fnName)) {
        const rendered = (el.type as (p: Record<string, unknown>) => RenderedNode)(el.props);
        return [
          {
            type: rendered.type,
            props: { ...rendered.props, expandedChildren: expandTree(el.props?.children) },
          },
        ];
      }
      return expandTree((el.type as (p: Record<string, unknown>) => unknown)(el.props));
    }
    if (typeof el.type === "string") {
      return [{ type: el.type, props: { ...el.props, expandedChildren: expandTree(el.props?.children) } }];
    }
    return [];
  };
  const collectNodes = (nodes: RenderedNode[]): RenderedNode[] => {
    const out: RenderedNode[] = [];
    const visit = (list: RenderedNode[]) => {
      for (const item of list) {
        out.push(item);
        const kids = item.props.expandedChildren as RenderedNode[] | undefined;
        if (kids?.length) visit(kids);
      }
    };
    visit(nodes);
    return out;
  };

  const makeSidebarWs = (id: string, title: string, externalBadges?: ReturnType<typeof extractExternalWorkspaceBadges>) => ({
    ...makeWorkspace({
      id,
      title,
      directory: `/repos/${id}`,
      projectId: "proj-ext-reg",
      projectRootPath: "/repos/proj-ext-reg",
      kind: "worktree",
      externalBadges,
    }),
    ref: { kind: "workspace", id, hostId: "host-1", key: `host-1:${id}` },
  });
  const makeSidebarAg = (id: string, workspaceId: string, title: string) => ({
    ...makeAgent({ id, workspaceId, title, cwd: `/repos/${workspaceId}` }),
    ref: { kind: "agent", id, hostId: "host-1", key: `host-1:${id}` },
  });

  const d1Badges = extractExternalWorkspaceBadges({
    "paseo.externalBadges": {
      "issue-tracker": {
        label: "PROJ-101",
        tone: "info",
        panelId: "issue-tracker/detail",
      },
    },
  });
  const d2SingleBadges = extractExternalWorkspaceBadges({
    "paseo.externalBadges": {
      "ci-bot": {
        label: "CI-202",
        tone: "good",
        panelId: "ci-bot/build-log",
      },
    },
  });
  const d2MultiBadges = extractExternalWorkspaceBadges({
    "paseo.externalBadges": {
      "review-hub": {
        label: "PR-303",
        tone: "warn",
        panelId: "review-hub/pr-panel",
      },
    },
  });

  const parentWs = makeSidebarWs("ws-parent-single", "Parent Single");
  const d1Ws = makeSidebarWs("ws-child-d1", "Derived Child D1", d1Badges);
  const d2SingleWs = makeSidebarWs("ws-child-d2-single", "Nested Child D2 Single", d2SingleBadges);
  const d2MultiWs = makeSidebarWs("ws-child-d2-multi", "Nested Child D2 Multi", d2MultiBadges);

  const rootAg = makeSidebarAg("ag-root", parentWs.id, "Root Agent");
  const d1Ag = makeSidebarAg("ag-d1", d1Ws.id, "D1 Root Agent");
  const d2SingleAg = makeSidebarAg("ag-d2-single", d2SingleWs.id, "D2 Single Agent");
  const d2MultiAg = makeSidebarAg("ag-d2-multi", d2MultiWs.id, "D2 Multi Agent");

  const d1Entry = {
    scopedKey: `host-1:${d1Ws.id}`,
    workspace: d1Ws,
    meta: null,
    hasAggregateMeta: false,
    isMultiRepo: false,
    repos: [],
    agents: [d1Ag],
    agentForest: [{ key: `host-1:${d1Ag.id}`, agent: d1Ag, children: [], descendantCount: 0, runningDescendantCount: 0 }],
    unassignedAgentForest: [{ key: `host-1:${d1Ag.id}`, agent: d1Ag, children: [], descendantCount: 0, runningDescendantCount: 0 }],
    repoSessionGroups: [],
    externalBadges: d1Badges,
  };
  const d2SingleEntry = {
    scopedKey: `host-1:${d2SingleWs.id}`,
    workspace: d2SingleWs,
    meta: null,
    hasAggregateMeta: false,
    isMultiRepo: false,
    repos: [],
    agents: [d2SingleAg],
    agentForest: [{ key: `host-1:${d2SingleAg.id}`, agent: d2SingleAg, children: [], descendantCount: 0, runningDescendantCount: 0 }],
    unassignedAgentForest: [{ key: `host-1:${d2SingleAg.id}`, agent: d2SingleAg, children: [], descendantCount: 0, runningDescendantCount: 0 }],
    repoSessionGroups: [],
    externalBadges: d2SingleBadges,
  };
  const d2MultiEntry = {
    scopedKey: `host-1:${d2MultiWs.id}`,
    workspace: d2MultiWs,
    meta: null,
    hasAggregateMeta: false,
    isMultiRepo: false,
    repos: [],
    agents: [d2MultiAg],
    agentForest: [{ key: `host-1:${d2MultiAg.id}`, agent: d2MultiAg, children: [], descendantCount: 0, runningDescendantCount: 0 }],
    unassignedAgentForest: [{ key: `host-1:${d2MultiAg.id}`, agent: d2MultiAg, children: [], descendantCount: 0, runningDescendantCount: 0 }],
    repoSessionGroups: [],
    externalBadges: d2MultiBadges,
  };

  const palette = {
    dark: true,
    background: "#111111",
    foreground: "#eeeeee",
    muted: "#888888",
    idle: "#888888",
    guide: "#333333",
    hover: "#222222",
    pressed: "#2a2a2a",
    selected: "#1e293b",
    accent: "#38bdf8",
    accentForeground: "#0f172a",
    running: "#22c55e",
    success: "#22c55e",
    warning: "#f59e0b",
    danger: "#ef4444",
    worktrees: ["#7aa2f7", "#bb9af7", "#e0af68", "#73daca"],
  };
  const themeColors = {
    surface0: "#111111",
    surface1: "#222222",
    surface2: "#1e293b",
    border: "#333333",
    foreground: "#eeeeee",
    foregroundMuted: "#888888",
    accent: "#38bdf8",
    accentForeground: "#0f172a",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  };

  let openWorkspaceCalls = 0;
  let openAgentCalls = 0;
  const badgePanelCalls: Array<{ readonly workspaceId: string; readonly pluginId: string; readonly panelId?: string }> = [];

  const commonProps = {
    workspace: parentWs,
    meta: null,
    capabilities: { showAggregateMenu: false },
    expandedParentAgents: { [`host-1:${rootAg.id}`]: true as const },
    collapsedParentAgents: {},
    expandedParentWorkspaces: {},
    collapsedParentWorkspaces: {},
    hasSearchQuery: false,
    expandedInactiveGroups: {},
    onToggleInactiveGroup: () => {},
    activeWorkspaceKey: null,
    activeAgentKey: null,
    creatingSession: false,
    mobileOrCompact: false,
    compactLayout: true,
    themeColors,
    palette,
    onOpenWorkspace: () => {
      openWorkspaceCalls += 1;
    },
    onOpenExternalBadgePanel: (ws: { readonly id: string }, badge: { readonly pluginId: string; readonly panelId?: string }) => {
      badgePanelCalls.push({ workspaceId: ws.id, pluginId: badge.pluginId, panelId: badge.panelId });
    },
    onOpenAgent: () => {
      openAgentCalls += 1;
    },
    onCreateWorkspaceSession: () => {},
    onOpenActionMenu: () => {},
    onArchiveAgent: () => {},
    onOpenAgentActionMenu: () => {},
  };

  // 1) 单根分支：同时覆盖 D1 DerivedWorkspaceBranch 与 D2 NestedChildWorkspaceBranch
  const singleRootNodes = collectNodes(
    expandTree(
      sidebarMod.SingleWorkspaceRow({
        ...commonProps,
        agentForest: [
          {
            key: `host-1:${rootAg.id}`,
            agent: rootAg,
            children: [],
            derivedWorkspaces: [{ entry: d1Entry, rootAgent: d1Ag }],
            descendantCount: 1,
            runningDescendantCount: 0,
          },
        ],
        childWorkspaces: [d2SingleEntry],
      }),
    ),
  );

  // 2) 多根/空仓分支：覆盖 D2 NestedChildWorkspaceBranch
  const multiRootNodes = collectNodes(
    expandTree(
      sidebarMod.SingleWorkspaceRow({
        ...commonProps,
        agentForest: [],
        childWorkspaces: [d2MultiEntry],
      }),
    ),
  );

  const expectations = [
    { nodes: singleRootNodes, wsId: d1Ws.id, pluginId: "issue-tracker", panelId: "issue-tracker/detail", desc: "单根分支 D1 DerivedWorkspaceBranch" },
    { nodes: singleRootNodes, wsId: d2SingleWs.id, pluginId: "ci-bot", panelId: "ci-bot/build-log", desc: "单根分支 D2 NestedChildWorkspaceBranch" },
    { nodes: multiRootNodes, wsId: d2MultiWs.id, pluginId: "review-hub", panelId: "review-hub/pr-panel", desc: "多根/空仓分支 D2 NestedChildWorkspaceBranch" },
  ] as const;

  for (const item of expectations) {
    const testId = `external-badge-${item.wsId}-${item.pluginId}`;
    const badgeNode = item.nodes.find((n) => n.props.testID === testId);
    assert.ok(badgeNode, `${item.desc} 必须渲染 ExternalBadgeRow (${testId})`);
    assert.equal(badgeNode.type, "Pressable", `${item.desc} 带 panelId 的外部徽标必须渲染为可点按 Pressable`);
    assert.equal(badgeNode.props.accessibilityRole, "button");
    assert.deepEqual(
      badgeNode.props.hitSlop,
      { top: 6, bottom: 6, left: 2, right: 2 },
      `${item.desc} 必须透传 compactLayout=true 紧凑触控热区`,
    );

    let stopPropagationCalls = 0;
    const onPress = badgeNode.props.onPress as ((event: { stopPropagation: () => void }) => void) | undefined;
    assert.equal(typeof onPress, "function", `${item.desc} 外部徽标必须绑定 onPress 回调`);
    onPress!({
      stopPropagation() {
        stopPropagationCalls += 1;
      },
    });
    assert.equal(stopPropagationCalls, 1, `${item.desc} 点击外部徽标必须调用 stopPropagation()`);
  }

  assert.deepEqual(badgePanelCalls, [
    { workspaceId: d1Ws.id, pluginId: "issue-tracker", panelId: "issue-tracker/detail" },
    { workspaceId: d2SingleWs.id, pluginId: "ci-bot", panelId: "ci-bot/build-log" },
    { workspaceId: d2MultiWs.id, pluginId: "review-hub", panelId: "review-hub/pr-panel" },
  ]);
  assert.equal(openWorkspaceCalls, 0, "点击外部徽标不得冒泡触发外层 onOpenWorkspace");
  assert.equal(openAgentCalls, 0, "点击外部徽标不得冒泡触发外层 onOpenAgent");
});
