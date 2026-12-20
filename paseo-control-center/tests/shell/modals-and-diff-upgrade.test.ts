import assert from "node:assert/strict"; // 使用严格断言校验 T04 纯逻辑与全 client 静态守卫
import fs from "node:fs"; // 读取 client 目录源码执行静态守卫扫描
import path from "node:path"; // 构造跨平台稳定源码路径
import test from "node:test"; // 使用 Node 内置测试运行器
import type { ImportPreviewItem } from "../../shared/rpc"; // 引入导入预览条目类型
import type { SnapshotSummary, TargetInspection } from "../../shared/types"; // 引入快照与目标探测类型
import {
  DIAGNOSTICS_SNAPSHOT_DEFAULT_LIMIT,
  extractSnapshotTargetOptions,
  filterAndPaginateSnapshots,
} from "../../client/shell/diagnostics-helpers"; // 引入诊断快照筛选与分页纯函数
import {
  filterQuickImportItems,
  formatQuickImportModelMetadata,
} from "../../client/shell/quick-import-helpers"; // 引入快速导入搜索与元数据去噪纯函数
import { createQuickImportOperations } from "../../client/shell/quick-import-operations"; // 引入快速导入并发操作锁用于 P1-1 回归验证
import {
  createHttpAuditState,
  evaluateHttpZeroLeakAudit,
  trackHttpResponseForAudit,
} from "../e2e/http-audit.mjs"; // 引入 E2E HTTP 审计模块验证 PWA manifest 跳过与普通 JSON 读取失败阻断

// 改动原因：T04 补充单测与全 client 静态守卫，验证 QuickImport 关键词搜索与去噪元数据、诊断抽屉快照按目标筛选与突破 12 条上限分页，以及全目录弹窗去双滚/零硬编码 hex/零裸 RN TextInput/PCC_MODAL_BACKDROP_COLOR 清理不变量；影响范围：tests/shell/

const CLIENT_ROOT = path.resolve(import.meta.dirname, "../../client");

function walkClientSourceFiles(dir: string): string[] { // 递归遍历 client 目录下全部 .ts / .tsx 源码文件
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkClientSourceFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function makeImportItem(overrides: Partial<ImportPreviewItem> & { itemId: string }): ImportPreviewItem {
  return {
    sourceId: "magpie",
    kind: "provider",
    safeName: "Demo Provider",
    normalizedKey: overrides.itemId,
    transportOrProtocol: "openai_chat",
    status: "new",
    selectable: true,
    defaultSelected: true,
    needsCredentials: false,
    hasSecrets: false,
    sourceDisabled: false,
    ...overrides,
  };
}

function makeSnapshot(index: number, targetId: SnapshotSummary["targetId"]): SnapshotSummary {
  return {
    snapshotId: `snap-${targetId}-${String(index).padStart(2, "0")}`,
    snapshotPath: `/tmp/snapshots/${targetId}-${index}.json`,
    opId: `op-${targetId}-${index}`,
    targetId,
    kind: index % 3 === 0 ? "hook_edit" : "takeover",
    createdAt: `2026-12-20T10:${String(index % 60).padStart(2, "0")}:00Z`,
    port: 3460,
    fileCount: 2,
  };
}

test("T04/1 · filterQuickImportItems 支持按标题/来源/协议/模型/命令/URL 多词检索与空查询透传", () => {
  const items: ImportPreviewItem[] = [
    makeImportItem({
      itemId: "cc:provider:relay",
      sourceId: "cc_switch",
      kind: "provider",
      safeName: "QI CC Switch Relay",
      transportOrProtocol: "anthropic_messages",
      endpointHint: "https://relay.example.com/anthropic",
      modelMetadata: [
        { id: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5", contextWindow: 200_000 },
      ],
    }),
    makeImportItem({
      itemId: "magpie:mcp:stdio-1",
      sourceId: "magpie",
      kind: "mcp",
      safeName: "codegraph-mcp",
      transportOrProtocol: "stdio",
      endpointHint: "npx -y @demo/codegraph-mcp --serve",
      detailNote: "本地代码图谱索引服务",
    }),
    makeImportItem({
      itemId: "magpie:group:smart",
      sourceId: "magpie",
      kind: "routing_group",
      safeName: "smart-failover",
      transportOrProtocol: "routing_group",
      detailNote: "主备自动切换组",
    }),
  ];

  // 空串与空白原样返回全部条目副本
  assert.equal(filterQuickImportItems(items, "").length, 3);
  assert.equal(filterQuickImportItems(items, "   ").length, 3);

  // 按标题 / 来源 / 协议 / URL / 模型 / 命令关键词精准命中（大小写不敏感）
  assert.deepEqual(
    filterQuickImportItems(items, "cc_switch").map((i) => i.itemId),
    ["cc:provider:relay"],
  );
  assert.deepEqual(
    filterQuickImportItems(items, "CLAUDE-SONNET").map((i) => i.itemId),
    ["cc:provider:relay"],
  );
  assert.deepEqual(
    filterQuickImportItems(items, "relay.example.com").map((i) => i.itemId),
    ["cc:provider:relay"],
  );
  assert.deepEqual(
    filterQuickImportItems(items, "npx --serve").map((i) => i.itemId),
    ["magpie:mcp:stdio-1"],
  );
  assert.deepEqual(
    filterQuickImportItems(items, "路由组 smart").map((i) => i.itemId),
    ["magpie:group:smart"],
  );

  // 无命中边界返回空数组
  assert.deepEqual(filterQuickImportItems(items, "non-existent-keyword"), []);
});

test("T04/2 · formatQuickImportModelMetadata 剔除「未提供」噪音且保留模型 ID 与有效限值（兼容 E2E 契约）", () => {
  assert.equal(formatQuickImportModelMetadata(undefined), null);
  assert.equal(formatQuickImportModelMetadata([]), null);

  // 复刻 E2E 夹具：gemini-2.5-pro 仅有 maxInputTokens=1M，其余字段缺省
  const single = formatQuickImportModelMetadata([
    {
      id: "gemini-2.5-pro",
      maxInputTokens: 1_000_000,
    },
  ]);
  assert.ok(single);
  assert.match(single, /gemini-2\.5-pro/);
  assert.match(single, /输入 1M/);
  assert.equal(single.includes("未提供"), false, "去噪摘要不得渲染满屏「未提供」");

  // 无任何限值/能力时仅保留模型 ID，严禁出现「未提供」
  const bare = formatQuickImportModelMetadata([{ id: "gpt-4o-mini" }]);
  assert.equal(bare, "gpt-4o-mini");

  // 超过 maxVisible 时截断并标注模型总数
  const many = formatQuickImportModelMetadata(
    [
      { id: "m1", contextWindow: 128_000 },
      { id: "m2", maxOutputTokens: 16_000 },
      { id: "m3", capabilities: { reasoning: true } },
      { id: "m4", contextWindow: 200_000 },
    ],
    2,
  );
  assert.ok(many);
  assert.match(many, /m1（上下文 128K）/);
  assert.match(many, /m2（输出 16K）/);
  assert.match(many, /等 4 个模型/);
  assert.equal(many.includes("未提供"), false);
});

test("T04/3 · DiagnosticsDrawer 快照按目标筛选与突破 12 条上限展开/收起分页", () => {
  assert.equal(DIAGNOSTICS_SNAPSHOT_DEFAULT_LIMIT, 12);

  const snapshots: SnapshotSummary[] = [
    ...Array.from({ length: 14 }, (_, idx) => makeSnapshot(idx + 1, "codex")),
    ...Array.from({ length: 3 }, (_, idx) => makeSnapshot(idx + 1, "claude")),
  ];
  const targets: Pick<TargetInspection, "targetId" | "displayName">[] = [
    { targetId: "codex", displayName: "Codex CLI" },
    { targetId: "claude", displayName: "Claude Code" },
  ];

  // 提取按目标筛选选项并附带中文展示名与计数
  const options = extractSnapshotTargetOptions(snapshots, targets);
  assert.deepEqual(options, [
    { value: "all", label: "全部", count: 17 },
    { value: "codex", label: "Codex CLI", count: 14 },
    { value: "claude", label: "Claude Code", count: 3 },
  ]);

  // 默认折叠为最近 12 条且允许展开全部 17 条
  const allCollapsed = filterAndPaginateSnapshots(snapshots, { targetId: "all", expanded: false });
  assert.equal(allCollapsed.totalMatched, 17);
  assert.equal(allCollapsed.visibleSnapshots.length, 12);
  assert.equal(allCollapsed.hiddenCount, 5);
  assert.equal(allCollapsed.canToggleExpand, true);

  const allExpanded = filterAndPaginateSnapshots(snapshots, { targetId: "all", expanded: true });
  assert.equal(allExpanded.totalMatched, 17);
  assert.equal(allExpanded.visibleSnapshots.length, 17);
  assert.equal(allExpanded.hiddenCount, 0);
  assert.equal(allExpanded.canToggleExpand, true);

  // 按目标筛选：codex 14 条可展开，claude 3 条不需折叠按钮，未知目标返回空列表
  const codexCollapsed = filterAndPaginateSnapshots(snapshots, { targetId: "codex", expanded: false });
  assert.equal(codexCollapsed.totalMatched, 14);
  assert.equal(codexCollapsed.visibleSnapshots.length, 12);
  assert.equal(codexCollapsed.hiddenCount, 2);
  assert.equal(codexCollapsed.canToggleExpand, true);

  const claudePage = filterAndPaginateSnapshots(snapshots, { targetId: "claude", expanded: false });
  assert.equal(claudePage.totalMatched, 3);
  assert.equal(claudePage.visibleSnapshots.length, 3);
  assert.equal(claudePage.hiddenCount, 0);
  assert.equal(claudePage.canToggleExpand, false);

  const missingTarget = filterAndPaginateSnapshots(snapshots, { targetId: "cursor", expanded: false });
  assert.equal(missingTarget.totalMatched, 0);
  assert.equal(missingTarget.visibleSnapshots.length, 0);
  assert.equal(missingTarget.canToggleExpand, false);
});

test("T04/4 · 全 client/ 目录静态守卫（弹窗 scrollable={false}、零双滚 maxHeight、清旧常量、零静态 hex、零裸 RN TextInput 与契约保真）", () => {
  const allFiles = walkClientSourceFiles(CLIENT_ROOT);
  assert.ok(allFiles.length >= 15, "应扫描到全部 client 源码文件");

  let modalContentCount = 0;
  const modalFiles: string[] = [];

  for (const absPath of allFiles) {
    const relPath = path.relative(CLIENT_ROOT, absPath).replace(/\\/g, "/");
    const content = fs.readFileSync(absPath, "utf8");

    // 1. 全目录所有 <Modal.Content> 均必须显式声明 scrollable={false}
    const modalContentTags = content.match(/<Modal\.Content\b[\s\S]*?>/g) ?? [];
    if (modalContentTags.length > 0) {
      modalFiles.push(relPath);
      for (const tag of modalContentTags) {
        modalContentCount += 1;
        assert.match(
          tag,
          /\bscrollable=\{\s*false\s*\}/,
          `${relPath} 中的 <Modal.Content> 必须显式设置 scrollable={false} 防止双重滚动`,
        );
      }
    }

    // 2. 全部弹窗文件与 DiffPreviewContent 禁止残留硬编码 maxHeight: 220 / 280 / 560 双滚高度
    if (modalContentTags.length > 0 || relPath === "shell/DiffPreviewContent.tsx") {
      assert.equal(
        /\bmaxHeight\s*:\s*(220|280|560)\b/.test(content),
        false,
        `${relPath} 不得保留硬编码双滚 maxHeight: 220/280/560`,
      );
    }

    // 3. PCC_MODAL_BACKDROP_COLOR 必须在全 client 目录彻底清理
    assert.equal(
      content.includes("PCC_MODAL_BACKDROP_COLOR"),
      false,
      `${relPath} 仍残留已废弃的 PCC_MODAL_BACKDROP_COLOR`,
    );

    // 4. 除 theme-derive.ts 协议色条调色板外，全 client 目录严禁散落硬编码静态 hex
    if (relPath !== "shell/theme-derive.ts") {
      const hexMatches = content.match(/["'`]#[0-9a-fA-F]{3,8}["'`]/g) ?? [];
      assert.deepEqual(
        hexMatches,
        [],
        `${relPath} 不得硬编码静态 hex 颜色: ${hexMatches.join(", ")}`,
      );
    }

    // 5. 全 client 目录严禁从 react-native 值导入 TextInput（允许 type TextInput 仅作 ref 类型标注）
    const rnImports = content.match(/import\s+\{([^}]*)\}\s+from\s+["']react-native["']/g) ?? [];
    for (const stmt of rnImports) {
      const inner = stmt.slice(stmt.indexOf("{") + 1, stmt.lastIndexOf("}"));
      const specifiers = inner
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const spec of specifiers) {
        if (/^type\s+/.test(spec)) continue;
        assert.equal(
          /\bTextInput\b/.test(spec),
          false,
          `${relPath} 不得从 react-native 直接值导入 TextInput，请统一使用 @getpaseo/plugin/client/ui`,
        );
      }
    }
  }

  // 确认覆盖全部 >= 8 处弹窗（实际为 4 个壳层弹窗 + 6 个 Tab 弹窗）
  assert.ok(
    modalContentCount >= 8,
    `全 client 目录应至少校验 8 处 <Modal.Content scrollable={false}>，实际仅发现 ${modalContentCount} 处 (${modalFiles.join(", ")})`,
  );

  // 6. 核对 T04 壳层组件关键 testID、还焦修复与安全边界契约
  const quickImportSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/QuickImportModal.tsx"), "utf8");
  assert.equal(quickImportSrc.includes("<dialog"), false, "QuickImportModal 必须移除旧 Web <dialog> 分支");
  assert.equal(quickImportSrc.includes("WebImportDialog"), false, "QuickImportModal 必须移除 WebImportDialog");
  assert.equal(quickImportSrc.includes("::backdrop"), false, "QuickImportModal 必须移除 ::backdrop 注入");
  assert.match(quickImportSrc, /scheduleFocusQuickImportTriggerOnWeb\(/);
  assert.match(quickImportSrc, /scheduleFocusQuickImportDialogOnWeb\(/);
  assert.match(quickImportSrc, /role:\s*"dialog"/);
  for (const tid of [
    "pcc-quick-import-modal",
    "pcc-import-search-input",
    "pcc-import-scroll",
    "pcc-import-cancel-btn",
    "pcc-import-clear-all-btn",
    "pcc-import-confirm-btn",
    "pcc-import-sync-deps-btn",
    "pcc-import-result-banner",
    "pcc-import-kind-",
    "pcc-import-item-kind-",
  ]) {
    assert.ok(quickImportSrc.includes(tid), `QuickImportModal 缺少关键 testID: ${tid}`);
  }

  const diffSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/DiffPreviewContent.tsx"), "utf8");
  assert.match(diffSrc, /derivePccTheme/);
  assert.match(diffSrc, /diffAddBg/);
  assert.match(diffSrc, /diffRemoveBg/);
  assert.match(diffSrc, /diffHunkBg/);
  assert.match(diffSrc, /SegmentedControl/);
  assert.ok(diffSrc.includes("${testIDPrefix}-summary-header"));
  assert.ok(diffSrc.includes("${testIDPrefix}-mode-${option.id}"));

  const takeoverSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/TakeoverModal.tsx"), "utf8");
  for (const tid of [
    "pcc-takeover-preview-modal",
    "pcc-takeover-preview-rejected",
    "pcc-takeover-error",
    "pcc-repreview-btn",
    "pcc-cancel-btn",
    "pcc-confirm-btn",
  ]) {
    assert.ok(takeoverSrc.includes(tid), `TakeoverModal 缺少关键 testID: ${tid}`);
  }

  const diagSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/DiagnosticsDrawerModal.tsx"), "utf8");
  for (const tid of [
    "pcc-diagnostics-modal",
    "pcc-diagnostics-close-btn",
    "pcc-diag-rotate-token-btn",
    "pcc-diag-gateway-address-copy",
    "pcc-diag-snapshots-toggle-btn",
  ]) {
    assert.ok(diagSrc.includes(tid), `DiagnosticsDrawerModal 缺少关键 testID: ${tid}`);
  }
  assert.equal(
    /CopyableBadge[\s\S]{0,200}gatewayToken/.test(diagSrc),
    false,
    "DiagnosticsDrawerModal 严禁为 Vault Token 提供 CopyableBadge 复制",
  );

  const settingsSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/SettingsScreen.tsx"), "utf8");
  for (const tid of [
    "pcc-settings-screen",
    "pcc-settings-port-input",
    "pcc-settings-retention-input",
    "pcc-settings-save-btn",
    "pcc-settings-error-summary",
    "pcc-settings-bindhost-copy",
  ]) {
    assert.ok(settingsSrc.includes(tid), `SettingsScreen 缺少关键 testID: ${tid}`);
  }
});

test("QA-R1/2 · ProvidersTab 窄屏工具栏防裁切与 DiffPreviewContent 长摘要折行静态守卫", () => {
  // 1. ProvidersTab toolbarLeft / toolbarRight / filterCluster 必须声明 flexShrink: 1、maxWidth: "100%" 与 minWidth: 0
  const providersSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/providers/ProvidersTab.tsx"), "utf8");
  for (const blockName of ["toolbarLeft", "filterCluster", "toolbarRight"] as const) {
    const match = providersSrc.match(new RegExp(`${blockName}:\\s*\\{([\\s\\S]*?)\\},`));
    assert.ok(match, `ProvidersTab 缺少样式块 ${blockName}`);
    const body = match[1]!;
    assert.match(body, /flexShrink:\s*1\b/, `ProvidersTab.${blockName} 必须包含 flexShrink: 1`);
    assert.match(body, /maxWidth:\s*["']100%["']/, `ProvidersTab.${blockName} 必须包含 maxWidth: "100%"`);
    assert.match(body, /minWidth:\s*0\b/, `ProvidersTab.${blockName} 必须包含 minWidth: 0`);
  }
  assert.match(providersSrc, /toolbarLeftCompact:\s*\{[\s\S]*?width:\s*["']100%["']/, "ProvidersTab 窄屏应设置 toolbarLeftCompact 占满换行");
  assert.match(providersSrc, /filterClusterCompact:\s*\{[\s\S]*?width:\s*["']100%["']/, "ProvidersTab 窄屏应设置 filterClusterCompact 独立成行");

  // 2. DiffPreviewContent 结构化摘要文本与容器必须具备 flex: 1 / flexShrink: 1 / minWidth: 0 防止长 JSON 右侧硬裁断
  const diffSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/DiffPreviewContent.tsx"), "utf8");
  const chipMatch = diffSrc.match(/summaryChip:\s*\{([\s\S]*?)\},/);
  assert.ok(chipMatch, "DiffPreviewContent 缺少 summaryChip 样式块");
  assert.match(chipMatch[1]!, /flexShrink:\s*1\b/, "DiffPreviewContent.summaryChip 必须包含 flexShrink: 1");
  assert.match(chipMatch[1]!, /maxWidth:\s*["']100%["']/, 'DiffPreviewContent.summaryChip 必须包含 maxWidth: "100%"');
  assert.match(chipMatch[1]!, /minWidth:\s*0\b/, "DiffPreviewContent.summaryChip 必须包含 minWidth: 0");

  const chipTextMatch = diffSrc.match(/summaryChipText:\s*\{([\s\S]*?)\},/);
  assert.ok(chipTextMatch, "DiffPreviewContent 缺少 summaryChipText 样式块");
  assert.match(chipTextMatch[1]!, /flex:\s*1\b/, "DiffPreviewContent.summaryChipText 必须包含 flex: 1");
  assert.match(chipTextMatch[1]!, /flexShrink:\s*1\b/, "DiffPreviewContent.summaryChipText 必须包含 flexShrink: 1");
  assert.match(chipTextMatch[1]!, /minWidth:\s*0\b/, "DiffPreviewContent.summaryChipText 必须包含 minWidth: 0");
});

test("QA-R3 · http-audit 跳过浏览器 PWA manifest 响应且严格保留普通 JSON readFailed 阻断门禁", async () => {
  const state = createHttpAuditState();

  // 1. application/manifest+json 响应被直接跳过，不触发正文读取与 readFailed
  const manifestCtTracked = trackHttpResponseForAudit(state, {
    url: () => "http://127.0.0.1:4173/manifest.json",
    status: () => 200,
    headers: () => ({ "content-type": "application/manifest+json; charset=utf-8" }),
    text: async () => {
      throw new Error("protocol error: No resource with given identifier found");
    },
  });
  assert.equal(manifestCtTracked, false);

  // 2. resourceType === "manifest"（即便响应头返回 application/json）同样被跳过，不计入 readFailed
  const manifestResourceTracked = trackHttpResponseForAudit(state, {
    url: () => "http://127.0.0.1:4173/manifest.json",
    status: () => 200,
    headers: () => ({ "content-type": "application/json" }),
    request: () => ({ resourceType: () => "manifest" }),
    text: async () => {
      throw new Error("protocol error: No resource with given identifier found");
    },
  });
  assert.equal(manifestResourceTracked, false);

  await Promise.all(state.pendingReads);
  assert.equal(state.stats.totalMatched, 0);
  assert.equal(state.stats.readFailed, 0);
  const manifestOnlyAudit = evaluateHttpZeroLeakAudit(state, () => []);
  assert.equal(manifestOnlyAudit.passed, true);
  assert.equal(manifestOnlyAudit.status, "PASS");

  // 3. 普通 application/json（fetch）读取抛错仍必须严格计入 readFailed > 0 并阻断通过
  const normalJsonTracked = trackHttpResponseForAudit(state, {
    url: () => "http://127.0.0.1:4173/api/rpc/snapshot",
    status: () => 200,
    headers: () => ({ "content-type": "application/json; charset=utf-8" }),
    request: () => ({ resourceType: () => "fetch" }),
    text: async () => {
      throw new Error("No resource with given identifier found");
    },
  });
  assert.equal(normalJsonTracked, true);

  await Promise.all(state.pendingReads);
  assert.equal(state.stats.totalMatched, 1);
  assert.equal(state.stats.readFailed, 1);
  const failedAudit = evaluateHttpZeroLeakAudit(state, () => []);
  assert.equal(failedAudit.passed, false);
  assert.equal(failedAudit.status, "FAIL");
  assert.ok(
    failedAudit.reasons.some((reason) => reason.includes("http_response_read_failed(count=1)")),
    `应包含 readFailed 阻断原因，实际: ${failedAudit.reasons.join(", ")}`,
  );
});

test("CR-R1/1 · QuickImportModal 使用 layoutRef 且 useLayoutEffect 依赖收敛为 [open, operations]（跨断点缩放不作废在途导入）", () => {
  const quickImportSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/QuickImportModal.tsx"), "utf8");

  // 1. 静态验证：必须通过 layoutRef 持有最新 layout，requestClose 与 useLayoutEffect 均传 layoutRef.current
  assert.match(quickImportSrc, /const\s+layoutRef\s*=\s*useRef\(layout\);/);
  assert.match(quickImportSrc, /layoutRef\.current\s*=\s*layout;/);
  assert.match(quickImportSrc, /scheduleFocusQuickImportTriggerOnWeb\(layoutRef\.current\)/);
  assert.match(quickImportSrc, /scheduleFocusQuickImportDialogOnWeb\(layoutRef\.current\)/);

  const effectMatch = quickImportSrc.match(/useLayoutEffect\(\(\)\s*=>\s*\{[\s\S]*?\},\s*\[([^\]]*)\]\);/);
  assert.ok(effectMatch, "QuickImportModal 应包含显隐同步 useLayoutEffect");
  const effectDeps = effectMatch[1]!
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  assert.deepEqual(
    effectDeps,
    ["open", "operations"],
    `QuickImportModal useLayoutEffect 依赖必须严格收敛为 [open, operations]，严禁依赖 layout，实际: [${effectDeps.join(", ")}]`,
  );

  // 2. 运行时并发守卫验证：保持 open=true（跨断点仅刷新 layoutRef 而不触发 effect cleanup）时在途 apply 事务不被作废
  const operations = createQuickImportOperations();
  operations.setOpen(true);
  const previewOp = operations.begin("preview");
  assert.ok(previewOp);
  assert.equal(operations.isCurrent(previewOp), true);
  operations.finish(previewOp);

  const applyOp = operations.begin("apply");
  assert.ok(applyOp);
  assert.equal(operations.isCurrent(applyOp), true);
  assert.equal(applyOp.signal.aborted, false);

  // 模拟宿主重渲染但弹窗未关闭（幂等 setOpen(true) 不会递增代际或中止在途 apply）
  operations.setOpen(true);
  assert.equal(operations.isCurrent(applyOp), true);
  assert.equal(applyOp.signal.aborted, false);
  // 提交期间并发 preview 仍被互斥拒绝
  assert.equal(operations.begin("preview"), undefined);

  // 显式关闭后立即作废在途 apply 并中止信号
  operations.setOpen(false);
  assert.equal(operations.isCurrent(applyOp), false);
  assert.equal(applyOp.signal.aborted, true);
});

test("CR-R1/2 · TakeoverModal 提交/加载期拦截关闭、剪贴板卸载守卫与 SkillsTab 读盘代际/失败保护", () => {
  // 1. TakeoverModal 在 loading（预览加载或提交事务）期间拦截遮罩/ESC 关闭并禁用取消按钮
  const takeoverSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/TakeoverModal.tsx"), "utf8");
  assert.match(
    takeoverSrc,
    /onOpenChange=\{\(nextOpen\)\s*=>\s*\{\s*if\s*\(!nextOpen\s*&&\s*!loading\)\s*onClose\(\);/,
    "TakeoverModal onOpenChange 必须在 loading 期拦截关闭",
  );
  assert.match(
    takeoverSrc,
    /testID="pcc-cancel-btn"[\s\S]{0,220}disabled=\{loading\}/,
    "TakeoverModal 取消按钮应在 loading 期禁用",
  );

  // 2. CopyableBadge 与 ControlCenterScreen 剪贴板异步回调均具备 mountedRef 卸载守卫
  const primitivesSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/primitives.tsx"), "utf8");
  assert.match(primitivesSrc, /const\s+mountedRef\s*=\s*useRef\(true\);/);
  assert.match(primitivesSrc, /mountedRef\.current\s*=\s*false;/);
  assert.match(primitivesSrc, /copyText\(targetValue\)[\s\S]{0,160}if\s*\(!mountedRef\.current\)\s*return;/);

  const screenSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/ControlCenterScreen.tsx"), "utf8");
  assert.match(screenSrc, /const\s+mountedRef\s*=\s*useRef\(true\);/);
  assert.match(screenSrc, /mountedRef\.current\s*=\s*false;/);
  assert.match(screenSrc, /copyText\(portDisplay\)[\s\S]{0,160}if\s*\(!mountedRef\.current\)\s*return;/);

  // 3. SkillsTab 具备 docReadSeqRef 单调读盘代际守卫与 editorLoadFailed 状态，并透传禁用 SkillDocEditorModal 保存按钮
  const skillsTabSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/skills/SkillsTab.tsx"), "utf8");
  assert.match(skillsTabSrc, /const\s+docReadSeqRef\s*=\s*useRef\(0\);/);
  assert.match(skillsTabSrc, /const\s+reqSeq\s*=\s*\+\+docReadSeqRef\.current;/);
  assert.match(skillsTabSrc, /if\s*\(docReadSeqRef\.current\s*!==\s*reqSeq\)\s*return;/);
  assert.match(skillsTabSrc, /if\s*\(docReadSeqRef\.current\s*===\s*reqSeq\)/);
  assert.match(skillsTabSrc, /const\s+\[editorLoadFailed,\s*setEditorLoadFailed\]\s*=\s*useState\(false\);/);
  assert.match(skillsTabSrc, /loadFailed=\{editorLoadFailed\}/);

  const editorModalSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/skills/SkillDocEditorModal.tsx"), "utf8");
  assert.match(editorModalSrc, /readonly\s+loadFailed\?:\s*boolean;/);
  assert.match(editorModalSrc, /const\s+saveDisabled\s*=\s*loading\s*\|\|\s*saving\s*\|\|\s*loadFailed;/);
  assert.match(editorModalSrc, /testID="pcc-skill-editor-save"[\s\S]{0,200}disabled=\{saveDisabled\}/);
});
