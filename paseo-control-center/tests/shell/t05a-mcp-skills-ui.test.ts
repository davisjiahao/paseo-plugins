import assert from "node:assert/strict"; // 使用严格断言校验 T05a 纯逻辑与中文状态不变量
import test from "node:test"; // 使用 Node 原生测试运行器执行 TDD 单测
import { getMcpStatusMeta, MCP_STATUS_LABELS } from "../../client/shell/tokens"; // 引入共享 MCP 全中文状态映射
import {
  buildMcpToolMatrixModel,
  createInitialExpandedMcpPolicies,
  filterMcpToolNames,
  findAffectedMcpEndpoints,
  getMcpServerStatusBadge,
  isMcpPolicyExpanded,
  mergeMcpDisabledTools,
  stripToolFromManualText,
  toggleMcpPolicyExpanded,
  toggleMcpToolEnabledInDraft,
} from "../../client/tabs/mcp/mcp-tab-helpers"; // 引入待实现的 McpTab 纯辅助函数
import {
  computeSkillFilterCounts,
  createInitialExpandedSkillSlugs,
  filterSkills,
  getClientSkillStateMeta,
  isSkillMatrixExpanded,
  SKILL_FILTER_OPTIONS,
  summarizeSkillLinks,
  toggleSkillMatrixExpanded,
  type SkillRowItem,
} from "../../client/tabs/skills/skills-tab-helpers"; // 引入待实现的 SkillsTab 纯辅助函数

// 改动原因：新增 T05a McpTab 与 SkillsTab 纯 TS 逻辑 TDD 单元测试；业务背景：验证 MCP 策略默认折叠、toolNames 可视化勾选矩阵/搜索/手动补充混合合并、历史未知工具保留、缺失降级、全中文状态徽标，以及 Skills 关键词搜索、三态筛选与默认折叠矩阵（T05a）；影响范围：tests/shell/t05a-mcp-skills-ui.test.ts

test("T05a/1 · McpTab 全中文五态徽标映射与受影响端点计算", () => {
  // 校验五态中文文案与语义色调严格对齐 tokens.ts
  assert.equal(MCP_STATUS_LABELS.ready, "健康");
  assert.equal(MCP_STATUS_LABELS.connecting, "连接中");
  assert.equal(MCP_STATUS_LABELS.degraded, "降级");
  assert.equal(MCP_STATUS_LABELS.offline, "离线");
  assert.equal(MCP_STATUS_LABELS.disabled, "已禁用");

  assert.deepEqual(getMcpServerStatusBadge("ready"), getMcpStatusMeta("ready"));
  assert.deepEqual(getMcpServerStatusBadge("connecting"), { label: "连接中", tone: "warning" });
  assert.deepEqual(getMcpServerStatusBadge("degraded"), { label: "降级", tone: "warning" });
  assert.deepEqual(getMcpServerStatusBadge("offline"), { label: "离线", tone: "danger" });
  assert.deepEqual(getMcpServerStatusBadge("disabled"), { label: "已禁用", tone: "muted" });

  // 校验删除上游前受影响已分配端点清单计算
  const affected = findAffectedMcpEndpoints("github", [
    {
      agentId: "agy",
      mode: "transparent",
      toolCount: 3,
      utf8Bytes: 256,
      overBudget: false,
      serverPolicies: [{ serverId: "github", enabled: true, disabledTools: [] }],
    },
    {
      agentId: "codex",
      mode: "meta-tool",
      toolCount: 1,
      utf8Bytes: 128,
      overBudget: false,
      serverPolicies: [{ serverId: "github", enabled: false, disabledTools: [] }],
    },
    {
      agentId: "claude",
      mode: "transparent",
      toolCount: 2,
      utf8Bytes: 180,
      overBudget: false,
      serverPolicies: [{ serverId: "github", enabled: true, disabledTools: ["delete_repo"] }],
    },
  ]);
  assert.deepEqual(affected, ["/mcp/agy (transparent)", "/mcp/claude (transparent)"]);
});

test("T05a/2 · McpTab 策略行默认折叠与单行展开收起切换", () => {
  let expanded = createInitialExpandedMcpPolicies();
  assert.equal(isMcpPolicyExpanded(expanded, "agy", "github"), false);
  assert.equal(isMcpPolicyExpanded(expanded, "codex", "github"), false);

  expanded = toggleMcpPolicyExpanded(expanded, "agy", "github");
  assert.equal(isMcpPolicyExpanded(expanded, "agy", "github"), true);
  assert.equal(isMcpPolicyExpanded(expanded, "codex", "github"), false);

  expanded = toggleMcpPolicyExpanded(expanded, "agy", "github");
  assert.equal(isMcpPolicyExpanded(expanded, "agy", "github"), false);
});

test("T05a/3 · McpTab toolNames 工具矩阵搜索、勾选禁用、未知历史条目保留与手动补充混合合并", () => {
  const toolNames = ["search_issues", "get_issue", "create_issue", "delete_repo"];

  // 搜索过滤不区分大小写且去重保序
  assert.deepEqual(filterMcpToolNames([...toolNames, "get_issue"], "ISSUE"), [
    "search_issues",
    "get_issue",
    "create_issue",
  ]);
  assert.deepEqual(filterMcpToolNames(toolNames, "   "), toolNames);

  // 已保存策略含缓存内工具(delete_repo)与缓存外未知历史工具(legacy_hidden_tool)
  const model = buildMcpToolMatrixModel({
    toolNames,
    disabledRawText: "delete_repo, legacy_hidden_tool",
    searchQuery: "issue",
  });
  assert.equal(model.hasCachedTools, true);
  assert.deepEqual(model.filteredKnownTools, ["search_issues", "get_issue", "create_issue"]);
  assert.deepEqual(model.disabledKnownTools, ["delete_repo"]);
  assert.deepEqual(model.enabledKnownTools, ["search_issues", "get_issue", "create_issue"]);
  assert.deepEqual(model.preservedUnknownTools, ["legacy_hidden_tool"]);

  // 取消勾选 create_issue（加入禁用列表）必须保留 legacy_hidden_tool
  const afterDisable = toggleMcpToolEnabledInDraft({
    knownToolNames: toolNames,
    currentDisabledRawText: "delete_repo, legacy_hidden_tool",
    toolName: "create_issue",
    enabled: false,
  });
  assert.equal(afterDisable, "delete_repo, legacy_hidden_tool, create_issue");

  // 重新勾选 delete_repo（从禁用移除）同样不得丢失 legacy_hidden_tool 与 create_issue
  const afterEnable = toggleMcpToolEnabledInDraft({
    knownToolNames: toolNames,
    currentDisabledRawText: afterDisable,
    toolName: "delete_repo",
    enabled: true,
  });
  assert.equal(afterEnable, "legacy_hidden_tool, create_issue");

  // 手动补充与矩阵勾选混合合并去重
  const merged = mergeMcpDisabledTools({
    knownDisabledTools: ["create_issue", "delete_repo"],
    manualRawText: "legacy_hidden_tool, delete_repo, custom_future_tool, legacy_hidden_tool",
  });
  assert.deepEqual(merged, [
    "create_issue",
    "delete_repo",
    "legacy_hidden_tool",
    "custom_future_tool",
  ]);

  // 当通过芯片重新启用某工具时，同步从手动补充串中剔除同名项且保留其余手动条目
  assert.equal(
    stripToolFromManualText("legacy_hidden_tool, delete_repo, custom_future_tool", "delete_repo"),
    "legacy_hidden_tool, custom_future_tool",
  );
});

test("T05a/4 · McpTab toolNames 缺失或为空时自动降级并保留已存禁用工具", () => {
  const missingModel = buildMcpToolMatrixModel({
    toolNames: undefined,
    disabledRawText: "manual_a, manual_b",
  });
  assert.equal(missingModel.hasCachedTools, false);
  assert.deepEqual(missingModel.filteredKnownTools, []);
  assert.deepEqual(missingModel.preservedUnknownTools, ["manual_a", "manual_b"]);
  assert.equal(missingModel.totalDisabledCount, 2);

  const emptyModel = buildMcpToolMatrixModel({
    toolNames: [],
    disabledRawText: "manual_a",
  });
  assert.equal(emptyModel.hasCachedTools, false);
  assert.deepEqual(emptyModel.preservedUnknownTools, ["manual_a"]);
});

test("T05a/5 · SkillsTab 关键词搜索、三态筛选胶囊、摘要计数与默认折叠矩阵", () => {
  assert.deepEqual(
    SKILL_FILTER_OPTIONS.map((item) => item.label),
    ["全部", "已链接", "异常/冲突"],
  );

  const skills: SkillRowItem[] = [
    {
      slug: "code-review",
      name: "Code Review",
      description: "Automated PR review assistant",
      skillFilePath: "/Users/test/.agents/skills/code-review/SKILL.md",
      links: {
        agy: { state: "linked", linkPath: "/a/code-review", actualTarget: "/src/code-review" },
        codex: { state: "linked", linkPath: "/b/code-review", actualTarget: "/src/code-review" },
        claude: { state: "linked", linkPath: "/c/code-review", actualTarget: "/src/code-review" },
        pi: { state: "unlinked", linkPath: "/d/code-review", actualTarget: null },
        opencode: { state: "unlinked", linkPath: "/e/code-review", actualTarget: null },
      },
    },
    {
      slug: "legacy-helper",
      name: "Legacy Helper",
      description: "Contains broken and conflict links",
      skillFilePath: "/Users/test/.agents/skills/legacy-helper/SKILL.md",
      links: {
        agy: { state: "conflict_dir", linkPath: "/a/legacy-helper", actualTarget: null },
        codex: { state: "broken", linkPath: "/b/legacy-helper", actualTarget: "/missing" },
        claude: { state: "drifted", linkPath: "/c/legacy-helper", actualTarget: "/other" },
        pi: { state: "unlinked", linkPath: "/d/legacy-helper", actualTarget: null },
        opencode: { state: "unlinked", linkPath: "/e/legacy-helper", actualTarget: null },
      },
    },
    {
      slug: "draft-skill",
      name: "Draft Skill",
      description: "Not linked anywhere yet",
      skillFilePath: "/Users/test/.agents/skills/draft-skill/SKILL.md",
      links: {
        agy: { state: "unlinked", linkPath: "/a/draft-skill", actualTarget: null },
        codex: { state: "unlinked", linkPath: "/b/draft-skill", actualTarget: null },
        claude: { state: "unlinked", linkPath: "/c/draft-skill", actualTarget: null },
        pi: { state: "unlinked", linkPath: "/d/draft-skill", actualTarget: null },
        opencode: { state: "unlinked", linkPath: "/e/draft-skill", actualTarget: null },
      },
    },
  ];

  // 校验摘要计数（3/5 已链接、冲突/断链/漂移统计）
  const reviewSummary = summarizeSkillLinks(skills[0]!);
  assert.equal(reviewSummary.linkedCount, 3);
  assert.equal(reviewSummary.totalCount, 5);
  assert.equal(reviewSummary.issueCount, 0);
  assert.equal(reviewSummary.linkedRatioLabel, "3/5 已链接");

  const issueSummary = summarizeSkillLinks(skills[1]!);
  assert.equal(issueSummary.linkedCount, 0);
  assert.equal(issueSummary.conflictCount, 1);
  assert.equal(issueSummary.brokenCount, 1);
  assert.equal(issueSummary.driftedCount, 1);
  assert.equal(issueSummary.issueCount, 3);

  // 校验三态过滤计数
  assert.deepEqual(computeSkillFilterCounts(skills), {
    all: 3,
    linked: 1,
    issues: 1,
  });

  // 校验关键词搜索（名称 / 描述 / 目录路径，不区分大小写）
  assert.deepEqual(
    filterSkills(skills, { query: "REVIEW", filter: "all" }).map((s) => s.slug),
    ["code-review"],
  );
  assert.deepEqual(
    filterSkills(skills, { query: "broken and conflict", filter: "all" }).map((s) => s.slug),
    ["legacy-helper"],
  );
  assert.deepEqual(
    filterSkills(skills, { query: ".agents/skills/draft-skill", filter: "all" }).map((s) => s.slug),
    ["draft-skill"],
  );

  // 校验三态筛选胶囊组合
  assert.deepEqual(
    filterSkills(skills, { query: "", filter: "linked" }).map((s) => s.slug),
    ["code-review"],
  );
  assert.deepEqual(
    filterSkills(skills, { query: "", filter: "issues" }).map((s) => s.slug),
    ["legacy-helper"],
  );

  // 校验默认折叠与展开切换
  let expanded = createInitialExpandedSkillSlugs();
  assert.equal(isSkillMatrixExpanded(expanded, "code-review"), false);
  expanded = toggleSkillMatrixExpanded(expanded, "code-review");
  assert.equal(isSkillMatrixExpanded(expanded, "code-review"), true);
  expanded = toggleSkillMatrixExpanded(expanded, "code-review");
  assert.equal(isSkillMatrixExpanded(expanded, "code-review"), false);

  // 校验 6 态中文映射复用 tokens.ts
  assert.deepEqual(getClientSkillStateMeta("linked"), { label: "已链接", tone: "success" });
  assert.deepEqual(getClientSkillStateMeta("broken"), { label: "断链", tone: "danger" });
  assert.deepEqual(getClientSkillStateMeta("drifted"), { label: "已漂移", tone: "warning" });
  assert.deepEqual(getClientSkillStateMeta("conflict_dir"), { label: "实体目录冲突", tone: "danger" });
  assert.deepEqual(getClientSkillStateMeta("conflict_file"), { label: "普通文件冲突", tone: "danger" });
});
