import assert from "node:assert/strict"; // 严格断言库，校验 T03a 升级逻辑与静态契约
import fs from "node:fs/promises"; // 读取源码进行零硬编码 hex 与弹窗契约静态守卫
import path from "node:path"; // 构造相对源码路径
import { describe, it } from "node:test"; // Node 原生测试框架
import { fileURLToPath } from "node:url"; // 将模块 URL 转为物理路径
import {
  MCP_SERVER_FILTER_OPTIONS,
  computeMcpBudgetVisual,
  computeMcpServerFilterCounts,
  filterAndSortMcpServers,
  formatMcpByteSize,
} from "../../client/tabs/mcp/mcp-tab-helpers"; // 引入 MCP 搜索筛选、异常置顶与预算可视化纯函数
import type { McpServerItemView } from "../../client/tabs/mcp/mcp-tab-state"; // 引入 MCP 上游视图类型
import {
  TAKEOVER_FILTER_OPTIONS,
  buildTakeoverDimensionChips,
  filterTakeoverTargets,
  formatTakeoverDisplayPath,
  formatTakeoverStatusNote,
  getTakeoverCardAccentTone,
  summarizeTakeoverHealth,
} from "../../client/tabs/takeover/takeover-helpers"; // 引入工具接管进度统计与筛选纯函数
import type { TargetInspection } from "../../shared/types"; // 引入受管 CLI 目标类型

// 改动原因：T03a 新增单元测试，覆盖 MCP 上游搜索/多态筛选/异常置顶/预算变色、TakeoverTab 进度统计与筛选逻辑，以及零静态 hex / 弹窗去双滚 / layout 透传 / E2E 契约静态守卫；影响范围：tests/mcp/

function makeServer(overrides: Partial<McpServerItemView> & { serverId: string; name: string }): McpServerItemView {
  return {
    serverId: overrides.serverId,
    name: overrides.name,
    transport: overrides.transport ?? "http",
    enabled: overrides.enabled ?? true,
    needsCredentials: overrides.needsCredentials ?? false,
    missingCredentials: overrides.missingCredentials,
    url: overrides.url,
    command: overrides.command,
    status: overrides.status ?? "ready",
    configRevision: overrides.configRevision ?? 1,
    toolCount: overrides.toolCount ?? 2,
    toolNames: overrides.toolNames,
    dependsOnMagpie: overrides.dependsOnMagpie ?? false,
    lastError: overrides.lastError ?? null,
  };
}

function makeTarget(
  overrides: Partial<TargetInspection> & { targetId: TargetInspection["targetId"]; displayName: string },
): TargetInspection {
  return {
    targetId: overrides.targetId,
    displayName: overrides.displayName,
    status: overrides.status ?? "TakenOver",
    applicableDimensions: overrides.applicableDimensions ?? ["providers", "mcp"],
    dimensionStatuses: overrides.dimensionStatuses ?? { providers: "taken_over", mcp: "taken_over" },
    files: overrides.files ?? [{ path: `/Users/dev/.${overrides.targetId}/config.json`, existed: true, sha256: "abc" }],
    effectiveConfigFingerprint: overrides.effectiveConfigFingerprint ?? "fp",
    activePort: overrides.activePort ?? 3460,
    gatewayTokenEpoch: overrides.gatewayTokenEpoch ?? 1,
    magpieRefs: overrides.magpieRefs ?? [],
    parseErrors: overrides.parseErrors ?? [],
    notes: overrides.notes ?? [],
  };
}

describe("T03a · filterAndSortMcpServers 搜索、多态筛选与异常置顶", () => {
  const sampleServers: McpServerItemView[] = [
    makeServer({
      serverId: "github-ok",
      name: "GitHub Ready",
      transport: "http",
      url: "https://mcp.github.example/v1",
      status: "ready",
      toolNames: ["search_issues", "list_prs"],
    }),
    makeServer({
      serverId: "disabled-srv",
      name: "Disabled Tool",
      transport: "stdio",
      command: "npx -y disabled-mcp",
      enabled: false,
      status: "disabled",
    }),
    makeServer({
      serverId: "magpie-legacy",
      name: "Magpie Legacy",
      transport: "http",
      url: "http://127.0.0.1:3425/mcp/legacy",
      status: "ready",
      dependsOnMagpie: true,
    }),
    makeServer({
      serverId: "creds-wait",
      name: "Need Secret",
      transport: "sse",
      url: "https://api.secret.internal/sse",
      enabled: false,
      status: "disabled",
      needsCredentials: true,
    }),
    makeServer({
      serverId: "broken-trace",
      name: "LogInsight Trace",
      transport: "http",
      url: "http://127.0.0.1:8120/mcp",
      status: "offline",
      lastError: "连接超时",
    }),
    makeServer({
      serverId: "degraded-db",
      name: "Degraded DB",
      transport: "stdio",
      command: "node db-mcp.js",
      status: "degraded",
    }),
  ];

  it("自动将异常 > 待补凭据 > 依赖 3425 置顶，保持同类原始相对顺序且不修改入参", () => {
    const beforeIds = sampleServers.map((s) => s.serverId);
    const sorted = filterAndSortMcpServers(sampleServers, { query: "", filter: "all" });

    assert.deepEqual(
      sorted.map((s) => s.serverId),
      ["broken-trace", "degraded-db", "creds-wait", "magpie-legacy", "github-ok", "disabled-srv"],
    );
    assert.deepEqual(
      sampleServers.map((s) => s.serverId),
      beforeIds,
      "filterAndSortMcpServers 不得原地修改入参数组",
    );
  });

  it("准确计算 6 态筛选计数并支持多态筛选", () => {
    assert.deepEqual(
      MCP_SERVER_FILTER_OPTIONS.map((o) => o.key),
      ["all", "ready", "issue", "magpie3425", "needsCredentials", "disabled"],
    );

    assert.deepEqual(computeMcpServerFilterCounts(sampleServers), {
      all: 6,
      ready: 2,
      issue: 2,
      magpie3425: 1,
      needsCredentials: 1,
      disabled: 2,
    });

    assert.deepEqual(
      filterAndSortMcpServers(sampleServers, { filter: "ready" }).map((s) => s.serverId),
      ["magpie-legacy", "github-ok"],
    );
    assert.deepEqual(
      filterAndSortMcpServers(sampleServers, { filter: "issue" }).map((s) => s.serverId),
      ["broken-trace", "degraded-db"],
    );
    assert.deepEqual(
      filterAndSortMcpServers(sampleServers, { filter: "magpie3425" }).map((s) => s.serverId),
      ["magpie-legacy"],
    );
    assert.deepEqual(
      filterAndSortMcpServers(sampleServers, { filter: "needsCredentials" }).map((s) => s.serverId),
      ["creds-wait"],
    );
    assert.deepEqual(
      filterAndSortMcpServers(sampleServers, { filter: "disabled" }).map((s) => s.serverId),
      ["creds-wait", "disabled-srv"],
    );
  });

  it("支持按名称、URL、命令与缓存工具名不区分大小写搜索，未命中安全返回空数组", () => {
    assert.deepEqual(
      filterAndSortMcpServers(sampleServers, { query: "LOGINSIGHT" }).map((s) => s.serverId),
      ["broken-trace"],
    );
    assert.deepEqual(
      filterAndSortMcpServers(sampleServers, { query: "127.0.0.1:3425" }).map((s) => s.serverId),
      ["magpie-legacy"],
    );
    assert.deepEqual(
      filterAndSortMcpServers(sampleServers, { query: "db-mcp.js" }).map((s) => s.serverId),
      ["degraded-db"],
    );
    assert.deepEqual(
      filterAndSortMcpServers(sampleServers, { query: "SEARCH_ISSUES" }).map((s) => s.serverId),
      ["github-ok"],
    );
    assert.deepEqual(
      filterAndSortMcpServers(sampleServers, { query: "non-existent-server" }),
      [],
    );
  });
});

describe("T03a · computeMcpBudgetVisual 预算进度条平滑变色与边界处理", () => {
  it("正常（<75%）为绿、接近阈值（75%~99%）为黄、超预算（>=100% 或 overBudget）为红", () => {
    const low = computeMcpBudgetVisual(4096, 16384, false);
    assert.equal(low.tone, "success");
    assert.equal(low.percent, 25);
    assert.equal(low.ratio, 0.25);
    assert.equal(low.formattedBytes, "4 KB");

    const warn = computeMcpBudgetVisual(12800, 16384, false);
    assert.equal(warn.tone, "warning");
    assert.equal(warn.percent, 78);

    const over = computeMcpBudgetVisual(20480, 16384, true);
    assert.equal(over.tone, "danger");
    assert.equal(over.ratio, 1);
    assert.equal(over.percent, 125);

    // 边界：0 或非法字节数不抛错且安全钳位
    const zero = computeMcpBudgetVisual(-10, 0, false);
    assert.equal(zero.ratio, 0);
    assert.equal(formatMcpByteSize(512), "512 B");
    assert.equal(formatMcpByteSize(1536), "1.5 KB");
  });
});

describe("T03a · TakeoverTab 进度统计、状态筛选与维度微胶囊", () => {
  const sampleTargets: TargetInspection[] = [
    makeTarget({ targetId: "claude", displayName: "Claude Code", status: "TakenOver" }),
    makeTarget({ targetId: "codex", displayName: "Codex CLI", status: "TakenOver" }),
    makeTarget({ targetId: "opencode", displayName: "OpenCode", status: "TakenOver" }),
    makeTarget({
      targetId: "agy",
      displayName: "Antigravity",
      status: "TakenOver",
      applicableDimensions: ["mcp"],
      dimensionStatuses: { providers: "not_applicable", mcp: "taken_over" },
      files: [{ path: "/Users/dev/.gemini/antigravity/mcp_config.json", existed: true, sha256: "xyz" }],
    }),
    makeTarget({
      targetId: "pi",
      displayName: "Pi Agent",
      status: "Magpie-Managed",
      dimensionStatuses: { providers: "taken_over", mcp: "magpie_managed" },
      magpieRefs: [
        {
          dimension: "mcp",
          filePath: "/Users/dev/.pi/config.json",
          location: "mcpServers.magpie",
          value: "http://127.0.0.1:3425/mcp",
        },
      ],
    }),
    makeTarget({
      targetId: "paseo",
      displayName: "Paseo Host",
      status: "ParseError",
      applicableDimensions: ["providers"],
      dimensionStatuses: { providers: "parse_error", mcp: "not_applicable" },
      parseErrors: [{ filePath: "/Users/dev/.paseo/config.json", message: "Unexpected token" }],
    }),
  ];

  it("准确统计接管进度、待处理计数、Magpie/解析错误计数与空数组安全降级", () => {
    assert.deepEqual(
      TAKEOVER_FILTER_OPTIONS.map((o) => o.label),
      ["全部", "已接管", "待处理"],
    );

    const summary = summarizeTakeoverHealth(sampleTargets);
    assert.equal(summary.total, 6);
    assert.equal(summary.takenOverCount, 4);
    assert.equal(summary.pendingCount, 2);
    assert.equal(summary.magpieCount, 1);
    assert.equal(summary.errorOrDriftCount, 1);
    assert.equal(summary.progressTone, "danger");
    assert.ok(Math.abs(summary.progressRatio - 4 / 6) < 1e-6);

    const empty = summarizeTakeoverHealth([]);
    assert.equal(empty.total, 0);
    assert.equal(empty.progressRatio, 0);
    assert.equal(empty.progressTone, "muted");

    const allOk = summarizeTakeoverHealth(sampleTargets.slice(0, 4));
    assert.equal(allOk.progressRatio, 1);
    assert.equal(allOk.progressTone, "success");
  });

  it("支持 all / takenOver / pending 筛选，并正确生成路径、微胶囊与状态说明", () => {
    assert.equal(filterTakeoverTargets(sampleTargets, "all").length, 6);
    assert.deepEqual(
      filterTakeoverTargets(sampleTargets, "takenOver").map((t) => t.targetId),
      ["claude", "codex", "opencode", "agy"],
    );
    assert.deepEqual(
      filterTakeoverTargets(sampleTargets, "pending").map((t) => t.targetId),
      ["pi", "paseo"],
    );

    assert.equal(getTakeoverCardAccentTone("TakenOver"), null);
    assert.equal(getTakeoverCardAccentTone("Magpie-Managed"), "warning");
    assert.equal(getTakeoverCardAccentTone("Drifted"), "danger");
    assert.equal(getTakeoverCardAccentTone("ParseError"), "danger");

    const agyChips = buildTakeoverDimensionChips(sampleTargets[3]!);
    assert.deepEqual(
      agyChips.map((c) => c.label),
      ["MCP", "Skills 只读"],
    );
    assert.equal(formatTakeoverDisplayPath(sampleTargets[3]!), "~/.gemini/antigravity");

    const piChips = buildTakeoverDimensionChips(sampleTargets[4]!);
    assert.equal(piChips[1]?.label, "MCP 待迁移");
    assert.equal(piChips[1]?.tone, "warning");
    assert.equal(formatTakeoverStatusNote(sampleTargets[4]!).tone, "warning");
    assert.equal(formatTakeoverStatusNote(sampleTargets[5]!).tone, "danger");
  });
});

describe("T03a · 静态契约守卫（零硬编码 hex、弹窗去双滚、layout 透传与 E2E 契约保护）", () => {
  it("Takeover 与 MCP 全目录零静态 hex，弹窗设 scrollable={false}，Tab 消费真实 layout 且保留全部 E2E 契约", async () => {
    const clientTabsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/tabs");
    const targetFiles = [
      "takeover/TakeoverTab.tsx",
      "takeover/takeover-helpers.ts",
      "mcp/McpTab.tsx",
      "mcp/McpUpstreamCard.tsx",
      "mcp/McpEndpointPolicySection.tsx",
      "mcp/McpServerModal.tsx",
      "mcp/MagpieImportModal.tsx",
      "mcp/mcp-server-form-helpers.ts",
      "mcp/mcp-tab-helpers.ts",
      "mcp/mcp-tab-state.ts",
    ];
    const hexRe = /#[0-9a-fA-F]{3,8}\b/;
    for (const rel of targetFiles) {
      const src = await fs.readFile(path.join(clientTabsDir, rel), "utf8");
      assert.equal(hexRe.test(src), false, `${rel} 严禁包含硬编码静态 hex 颜色`);
    }

    // 校验两处弹窗均使用 Modal.Content scrollable={false} 且无 react-native TextInput
    for (const modalRel of ["mcp/McpServerModal.tsx", "mcp/MagpieImportModal.tsx"]) {
      const src = await fs.readFile(path.join(clientTabsDir, modalRel), "utf8");
      assert.equal(src.includes("scrollable={false}"), true, `${modalRel} 必须显式设置 Modal.Content scrollable={false}`);
      assert.equal(src.includes("ScrollView"), true, `${modalRel} 必须包含有界 Flex ScrollView`);
    }

    // 校验 TakeoverTab 与 McpTab 均消费 layout 透传而非 undefined
    const takeoverSrc = await fs.readFile(path.join(clientTabsDir, "takeover/TakeoverTab.tsx"), "utf8");
    assert.equal(takeoverSrc.includes("isCompactViewport(layout"), true, "TakeoverTab 必须向 isCompactViewport 透传 layout");
    assert.equal(takeoverSrc.includes("isCompactViewport(undefined"), false, "TakeoverTab 不得继续传 undefined");
    for (const token of [
      'testID="pcc-takeover-tab"',
      'testID="pcc-restore-result"',
      "testID={`pcc-target-row-${target.targetId}`}",
      "testID={`pcc-preview-btn-${target.targetId}`}",
      "testID={`pcc-restore-btn-${target.targetId}`}",
      "ProgressBar",
      "LoadingSkeleton",
      "EmptyState",
    ]) {
      assert.equal(takeoverSrc.includes(token), true, `TakeoverTab 缺少关键契约片段: ${token}`);
    }

    const mcpTabSrc = await fs.readFile(path.join(clientTabsDir, "mcp/McpTab.tsx"), "utf8");
    const mcpCardSrc = await fs.readFile(path.join(clientTabsDir, "mcp/McpUpstreamCard.tsx"), "utf8");
    const mcpPolicySrc = await fs.readFile(path.join(clientTabsDir, "mcp/McpEndpointPolicySection.tsx"), "utf8");
    const mcpCombinedSrc = `${mcpTabSrc}\n${mcpCardSrc}\n${mcpPolicySrc}`;
    assert.equal(mcpTabSrc.includes("isCompactViewport(layout"), true, "McpTab 必须向 isCompactViewport 透传 layout");
    assert.equal(mcpTabSrc.includes("isCompactViewport(undefined"), false, "McpTab 不得继续传 undefined");
    assert.equal(/import\s*\{[^}]*\bTextInput\b[^}]*\}\s*from\s*["']react-native["']/.test(mcpCombinedSrc), false, "McpTab 及子组件必须迁移至宿主 @getpaseo/plugin/client/ui 的 TextInput");
    for (const token of [
      'testID="pcc-tab-panel-mcp"',
      "testID={`pcc-mcp-endpoint-${ep.agentId}`}",
      "testID={`pcc-mcp-policy-row-${activeEndpoint.agentId}-${pol.serverId}`}",
      "testID={`pcc-mcp-policy-expand-${activeEndpoint.agentId}-${pol.serverId}`}",
      "testID={`pcc-mcp-policy-body-${activeEndpoint.agentId}-${pol.serverId}`}",
      "testID={`pcc-mcp-policy-save-${activeEndpoint.agentId}-${pol.serverId}`}",
      "testID={`pcc-mcp-disabled-tools-input-${activeEndpoint.agentId}-${pol.serverId}`}",
      "testID={`pcc-mcp-tool-matrix-${activeEndpoint.agentId}-${pol.serverId}`}",
      "testID={`pcc-mcp-tool-chip-${activeEndpoint.agentId}-${pol.serverId}-${toolName}`}",
      "testID={`pcc-mcp-server-row-${server.serverId}`}",
      "testID={`pcc-mcp-status-${server.serverId}`}",
      "testID={`pcc-mcp-toggle-btn-${server.serverId}`}",
      "testID={`pcc-mcp-edit-btn-${server.serverId}`}",
      "testID={`pcc-mcp-restart-btn-${server.serverId}`}",
      "testID={`pcc-mcp-delete-btn-${server.serverId}`}",
      'testIDPrefix="pcc-confirm-delete-mcp"',
      'server.enabled ? "停用" : "启用"',
      "ProgressBar",
      "CopyableBadge",
      "McpServerModal",
    ]) {
      assert.equal(mcpCombinedSrc.includes(token), true, `McpTab 及其子组件缺少关键契约片段: ${token}`);
    }
  });
});
