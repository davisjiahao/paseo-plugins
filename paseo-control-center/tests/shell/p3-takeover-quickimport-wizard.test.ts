import assert from "node:assert/strict"; // 使用严格断言校验 P3 向导与安全护栏纯逻辑及静态守卫
import fs from "node:fs"; // 读取 client 源码进行全仓静态守卫与契约核验
import path from "node:path"; // 构造跨平台稳定文件路径
import test from "node:test"; // Node 内置测试运行器
import type { CliBinaryStatus, ImportPreviewItem, ImportSourcePreview } from "../../shared/rpc"; // 引入本机二进制探测与导入预览共享类型
import type { SnapshotSummary, TargetInspection } from "../../shared/types"; // 引入受管目标与快照类型
import {
  QUICK_IMPORT_WIZARD_STEPS,
  areAllSourceGroupsCollapsed,
  groupQuickImportItemsBySource,
  toggleAllSourceGroupsCollapsed,
  toggleCollapsedSourceGroup,
  toggleDisabledImportSource,
} from "../../client/shell/quick-import-helpers"; // 引入 QuickImport 三步向导与来源分组折叠纯函数
import {
  TAKEOVER_DIMENSION_IMPACT,
  TAKEOVER_WIZARD_STEPS,
  classifyTakeoverBinaryState,
  clearTakeoverSuccessNoticeForTarget,
  formatSnapshotKindLabel,
  formatTakeoverStatusNote,
  listRestorableSnapshotsForTarget,
  pickDefaultRestoreSnapshot,
  type TakeoverSuccessNotice,
} from "../../client/tabs/takeover/takeover-helpers"; // 引入 Takeover 二进制区分、历史快照选择、还原清横幅与三步向导纯函数

// 改动原因：P3 新增单元测试，覆盖 TakeoverTab 本机二进制区分（未安装 vs 已安装无配置）、历史快照选择与强制确认还原、TakeoverModal 三步向导、QuickImportModal 三步向导与来源分组折叠，以及全仓 T04 静态守卫与 E2E 零破坏契约；影响范围：tests/shell/

const CLIENT_ROOT = path.resolve(import.meta.dirname, "../../client");

function makeTarget(overrides: Partial<TargetInspection> & { targetId: TargetInspection["targetId"] }): TargetInspection {
  return {
    displayName: overrides.targetId.toUpperCase(),
    status: "Missing",
    activePort: 3460,
    gatewayTokenEpoch: 1,
    applicableDimensions: ["providers", "mcp"],
    dimensionStatuses: { providers: "missing", mcp: "missing" },
    files: [{ path: `/Users/demo/.${overrides.targetId}/config.toml`, existed: false, sha256: null }],
    parseErrors: [],
    magpieRefs: [],
    effectiveConfigFingerprint: "fp-demo",
    notes: [],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<SnapshotSummary> & { snapshotId: string }): SnapshotSummary {
  return {
    snapshotPath: `/tmp/snapshots/${overrides.snapshotId}.json`,
    opId: `op-${overrides.snapshotId}`,
    targetId: "codex",
    kind: "takeover",
    createdAt: "2026-12-20T10:00:00.000Z",
    port: 3460,
    fileCount: 1,
    ...overrides,
  };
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

test("P3/1 · TakeoverTab 本机二进制探测精准区分 Missing（未安装附 installHint vs 已安装附 version 按需初始化）", () => {
  const missingTarget = makeTarget({ targetId: "codex", displayName: "Codex CLI", status: "Missing" });

  // 1. Missing + 未安装二进制 -> 清晰提示未安装并附带 installHint
  const notInstalledBinary: CliBinaryStatus = {
    target: "codex",
    installed: false,
    binaryName: "codex",
    installHint: "npm install -g @openai/codex",
  };
  const notInstalledView = classifyTakeoverBinaryState(missingTarget, notInstalledBinary);
  assert.equal(notInstalledView.kind, "not_installed");
  assert.equal(notInstalledView.tone, "warning");
  assert.match(notInstalledView.badgeLabel, /未安装 codex/);
  assert.equal(notInstalledView.installHint, "npm install -g @openai/codex");

  const notInstalledNote = formatTakeoverStatusNote(missingTarget, notInstalledBinary);
  assert.equal(notInstalledNote.tone, "warning");
  assert.match(notInstalledNote.text, /未安装 CLI 二进制/);
  assert.match(notInstalledNote.text, /npm install -g @openai\/codex/);

  // 2. Missing + 已安装二进制但尚无配置 -> 展示版本号并说明接管时按需初始化
  const installedNoConfigBinary: CliBinaryStatus = {
    target: "codex",
    installed: true,
    binaryName: "codex",
    resolvedPath: "/usr/local/bin/codex",
    version: "0.42.0",
    installHint: "npm install -g @openai/codex",
  };
  const installedNoCfgView = classifyTakeoverBinaryState(missingTarget, installedNoConfigBinary);
  assert.equal(installedNoCfgView.kind, "installed_no_config");
  assert.equal(installedNoCfgView.tone, "accent");
  assert.match(installedNoCfgView.badgeLabel, /0\.42\.0/);
  assert.match(installedNoCfgView.badgeLabel, /尚无配置/);

  const installedNoCfgNote = formatTakeoverStatusNote(missingTarget, installedNoConfigBinary);
  assert.equal(installedNoCfgNote.tone, "accent");
  assert.match(installedNoCfgNote.text, /0\.42\.0/);
  assert.match(installedNoCfgNote.text, /按需初始化/);

  // 3. 已接管目标 + 已安装二进制 -> success 状态且展示版本号与路径
  const takenOverTarget = makeTarget({ targetId: "codex", displayName: "Codex CLI", status: "TakenOver" });
  const installedView = classifyTakeoverBinaryState(takenOverTarget, installedNoConfigBinary);
  assert.equal(installedView.kind, "installed");
  assert.equal(installedView.tone, "success");
  assert.match(installedView.detail, /\/usr\/local\/bin\/codex/);

  // 4. 未提供 binary（兜底/旧调用）保持向后兼容
  const fallbackNote = formatTakeoverStatusNote(missingTarget);
  assert.equal(fallbackNote.tone, "muted");
  assert.match(fallbackNote.text, /未检测到本机配置/);
});

test("P3/2 · 历史快照选择器优先默认选中最新 takeover 快照并支持切换同目标其他历史快照（含 restore_pre_image）", () => {
  const snapshots: SnapshotSummary[] = [
    makeSnapshot({ snapshotId: "snap-codex-old-takeover", targetId: "codex", kind: "takeover", createdAt: "2026-12-20T09:00:00.000Z" }),
    makeSnapshot({ snapshotId: "snap-codex-pre-restore", targetId: "codex", kind: "restore_pre_image", createdAt: "2026-12-20T12:00:00.000Z" }),
    makeSnapshot({ snapshotId: "snap-codex-latest-takeover", targetId: "codex", kind: "takeover", createdAt: "2026-12-20T11:00:00.000Z" }),
    makeSnapshot({ snapshotId: "snap-codex-hook", targetId: "codex", kind: "hook_edit", createdAt: "2026-12-20T13:00:00.000Z" }),
    makeSnapshot({ snapshotId: "snap-claude-takeover", targetId: "claude", kind: "takeover", createdAt: "2026-12-20T14:00:00.000Z" }),
  ];

  // 同目标仅列出 takeover 与 restore_pre_image，并按时间倒序排列（隔离其他目标及 hook_edit）
  const codexCandidates = listRestorableSnapshotsForTarget(snapshots, "codex");
  assert.deepEqual(
    codexCandidates.map((s) => s.snapshotId),
    ["snap-codex-pre-restore", "snap-codex-latest-takeover", "snap-codex-old-takeover"],
  );

  // 默认优先选中最新 kind === "takeover" 快照（即使存在更新的 restore_pre_image）
  const defaultPick = pickDefaultRestoreSnapshot(snapshots, "codex");
  assert.equal(defaultPick?.snapshotId, "snap-codex-latest-takeover");

  // 若该目标仅有 restore_pre_image，则安全回退选中最新 restore_pre_image
  const onlyPreRestore = [
    makeSnapshot({ snapshotId: "snap-pi-pre", targetId: "pi", kind: "restore_pre_image", createdAt: "2026-12-20T12:00:00.000Z" }),
  ];
  assert.equal(pickDefaultRestoreSnapshot(onlyPreRestore, "pi")?.snapshotId, "snap-pi-pre");
  assert.equal(pickDefaultRestoreSnapshot(snapshots, "opencode"), null);

  // 快照类型中文标签与向导元数据完备
  assert.equal(formatSnapshotKindLabel("takeover"), "接管前像");
  assert.equal(formatSnapshotKindLabel("restore_pre_image"), "还原前像");
  assert.equal(TAKEOVER_WIZARD_STEPS.length, 3);
  assert.ok(TAKEOVER_DIMENSION_IMPACT.providers.length > 0);
  assert.ok(TAKEOVER_DIMENSION_IMPACT.mcp.length > 0);
});

test("P3/3 · QuickImportModal 三步向导元数据、按来源分组折叠、一键全展/全收与 Step 1 来源开关纯逻辑", () => {
  assert.deepEqual(
    QUICK_IMPORT_WIZARD_STEPS.map((s) => s.step),
    [1, 2, 3],
  );

  const sources: ImportSourcePreview[] = [
    {
      sourceId: "cc_switch",
      displayName: "CC Switch",
      fileDisplayHint: "~/.cc-switch/config.json",
      status: "ready",
      items: [makeImportItem({ itemId: "cc:1", sourceId: "cc_switch", safeName: "CC Relay" })],
    },
    {
      sourceId: "magpie",
      displayName: "Magpie",
      fileDisplayHint: "~/.config/magpie/library.json",
      status: "ready",
      items: [
        makeImportItem({ itemId: "mag:1", sourceId: "magpie", safeName: "Mag MCP", kind: "mcp" }),
        makeImportItem({ itemId: "mag:2", sourceId: "magpie", safeName: "Mag Disabled", selectable: false }),
      ],
    },
    {
      sourceId: "claude",
      displayName: "Claude Code",
      fileDisplayHint: "~/.claude.json",
      status: "missing",
      items: [],
    },
  ];

  const visibleItems = [...sources[0]!.items, ...sources[1]!.items];
  const selectedIds = new Set<string>(["cc:1", "mag:1"]);

  // 1. 按来源顺序分组，跳过 0 条目的空来源，准确统计可选数与已选数
  const groups = groupQuickImportItemsBySource(visibleItems, sources, selectedIds);
  assert.deepEqual(
    groups.map((g) => ({
      sourceId: g.sourceId,
      count: g.items.length,
      selectable: g.selectableCount,
      selected: g.selectedCount,
    })),
    [
      { sourceId: "cc_switch", count: 1, selectable: 1, selected: 1 },
      { sourceId: "magpie", count: 2, selectable: 1, selected: 1 },
    ],
  );

  // 2. 单组折叠/展开与一键全收/全展
  let collapsed = new Set<ImportSourcePreview["sourceId"]>();
  assert.equal(areAllSourceGroupsCollapsed(groups, collapsed), false);

  collapsed = toggleCollapsedSourceGroup(collapsed, "magpie");
  assert.equal(collapsed.has("magpie"), true);
  assert.equal(areAllSourceGroupsCollapsed(groups, collapsed), false);

  collapsed = toggleAllSourceGroupsCollapsed(groups, collapsed);
  assert.equal(areAllSourceGroupsCollapsed(groups, collapsed), true);
  assert.deepEqual([...collapsed].sort(), ["cc_switch", "magpie"]);

  collapsed = toggleAllSourceGroupsCollapsed(groups, collapsed);
  assert.equal(areAllSourceGroupsCollapsed(groups, collapsed), false);
  assert.equal(collapsed.size, 0);

  // 3. Step 1 来源开关不可变切换
  let disabledSources = new Set<ImportSourcePreview["sourceId"]>();
  disabledSources = toggleDisabledImportSource(disabledSources, "cc_switch");
  assert.equal(disabledSources.has("cc_switch"), true);
  disabledSources = toggleDisabledImportSource(disabledSources, "cc_switch");
  assert.equal(disabledSources.has("cc_switch"), false);
});

test("P3/4 · Takeover + QuickImport + ConfirmModal + E2E 源码静态守卫与零破坏契约校验", () => {
  const takeoverModalSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/TakeoverModal.tsx"), "utf8");
  const takeoverTabSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/takeover/TakeoverTab.tsx"), "utf8");
  const quickImportModalSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/QuickImportModal.tsx"), "utf8");
  const quickImportStepsSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/QuickImportSteps.tsx"), "utf8");
  const confirmModalSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/ConfirmModal.tsx"), "utf8");

  // 1. TakeoverModal 三步向导 + prevOpenRef + loading 拦截关闭 + 本机探测徽标
  for (const token of [
    'testID="pcc-takeover-stepper"',
    "testID={`pcc-takeover-step-${item.step}`}",
    'testID="pcc-takeover-binary-pill"',
    'testID="pcc-takeover-step1-summary"',
    "prevOpenRef",
    "TAKEOVER_WIZARD_STEPS",
    "TAKEOVER_DIMENSION_IMPACT",
  ]) {
    assert.ok(takeoverModalSrc.includes(token), `TakeoverModal 缺少 P3 关键片段: ${token}`);
  }

  // 2. TakeoverTab 强制走 ConfirmModal + 历史快照选择器 + 非阻塞 detect_binaries + 第 3 步验证指引横幅
  for (const token of [
    "cliDetectBinariesRpc",
    'testIDPrefix="pcc-confirm-restore"',
    'testID="pcc-restore-snapshot-picker"',
    "testID={`pcc-restore-snapshot-opt-${snap.snapshotId}`}",
    'testID="pcc-takeover-success-banner"',
    'testID="pcc-takeover-success-snapshot-copy"',
    'testID="pcc-takeover-success-view-diff-btn"',
    'testID="pcc-takeover-success-dismiss-btn"',
    "prevRestoreOpenRef",
  ]) {
    assert.ok(takeoverTabSrc.includes(token), `TakeoverTab 缺少 P3 关键片段: ${token}`);
  }
  assert.equal(
    /pcc-restore-btn-\$\{target\.targetId\}[\s\S]{0,160}onRestoreTarget\?\./.test(takeoverTabSrc),
    false,
    "TakeoverTab 还原按钮严禁绕过 ConfirmModal 直接调用 onRestoreTarget",
  );

  // 3. QuickImportModal 三步向导 + 按来源分组折叠 + QuickImportSteps 拆分 + prevOpenRef + CR-R1/1 契约
  for (const token of [
    "QuickImportStepper",
    "QuickImportSourceStepPanel",
    "QuickImportSourceGroupHeader",
    'testID="pcc-import-group-by-source-toggle"',
    'testID="pcc-import-toggle-all-groups-btn"',
    "testID={`pcc-import-group-${group.sourceId}`}",
    "prevOpenRef",
    "layoutRef",
    "const removedIds = new Set(src.items.map((it) => it.itemId));",
  ]) {
    assert.ok(quickImportModalSrc.includes(token), `QuickImportModal 缺少 P3 关键片段: ${token}`);
  }
  for (const token of [
    'testID="pcc-import-stepper"',
    'testID="pcc-import-step1-panel"',
    'testID="pcc-import-go-step2-btn"',
    "testID={`pcc-import-group-header-${group.sourceId}`}",
  ]) {
    assert.ok(quickImportStepsSrc.includes(token), `QuickImportSteps 缺少关键片段: ${token}`);
  }

  // 4. ConfirmModal 扩展 children 与 confirmDisabled 且保持 scrollable={false}
  assert.ok(confirmModalSrc.includes("readonly children?: ReactNode;"));
  assert.ok(confirmModalSrc.includes("readonly confirmDisabled?: boolean;"));
  assert.ok(confirmModalSrc.includes("scrollable={false}"));

  // 5. 所有新增/修改的 shell 与 takeover 文件零静态 hex、零裸 RN TextInput、零禁用 maxHeight
  for (const [name, src] of [
    ["TakeoverModal.tsx", takeoverModalSrc],
    ["TakeoverTab.tsx", takeoverTabSrc],
    ["QuickImportModal.tsx", quickImportModalSrc],
    ["QuickImportSteps.tsx", quickImportStepsSrc],
    ["ConfirmModal.tsx", confirmModalSrc],
  ] as const) {
    assert.deepEqual(src.match(/["'`]#[0-9a-fA-F]{3,8}["'`]/g) ?? [], [], `${name} 不得包含静态 hex`);
    assert.equal(/\bmaxHeight\s*:\s*(220|280|560)\b/.test(src), false, `${name} 不得包含 maxHeight: 220/280/560`);
    assert.equal(src.includes("PCC_MODAL_BACKDROP_COLOR"), false, `${name} 不得包含 PCC_MODAL_BACKDROP_COLOR`);
  }
});

test("P3/5 · QuickImportModal 窄屏工具栏 actionRow 与 QuickImportSteps 收缩防溢出回归守卫", () => {
  const quickImportModalSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/QuickImportModal.tsx"), "utf8");
  const quickImportStepsSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/QuickImportSteps.tsx"), "utf8");

  // 1. QuickImportModal.actionRow 与 toolbarFilter（toolbarRow 内同行子容器）必须声明 maxWidth: "100%"、flexShrink: 1、minWidth: 0 防止 RNW 390px 横向溢出
  for (const blockName of ["actionRow", "toolbarFilter"] as const) {
    const match = quickImportModalSrc.match(new RegExp(`${blockName}:\\s*\\{([\\s\\S]*?)\\},`));
    assert.ok(match, `QuickImportModal 缺少样式块 ${blockName}`);
    const body = match[1]!;
    assert.match(body, /maxWidth:\s*["']100%["']/, `QuickImportModal.${blockName} 必须包含 maxWidth: "100%"`);
    assert.match(body, /flexShrink:\s*1\b/, `QuickImportModal.${blockName} 必须包含 flexShrink: 1`);
    assert.match(body, /minWidth:\s*0\b/, `QuickImportModal.${blockName} 必须包含 minWidth: 0`);
    assert.match(body, /flexWrap:\s*["']wrap["']/, `QuickImportModal.${blockName} 必须包含 flexWrap: "wrap"`);
  }

  // 2. QuickImportSteps 中 stepperRow / groupHeaderLeft / metaText 具备防长文本撑爆视口样式守卫
  const stepperMatch = quickImportStepsSrc.match(/stepperRow:\s*\{([\s\S]*?)\},/);
  assert.ok(stepperMatch, "QuickImportSteps 缺少 stepperRow 样式块");
  assert.match(stepperMatch[1]!, /flexWrap:\s*["']wrap["']/);
  assert.match(stepperMatch[1]!, /maxWidth:\s*["']100%["']/);
  assert.match(stepperMatch[1]!, /flexShrink:\s*1\b/);
  assert.match(stepperMatch[1]!, /minWidth:\s*0\b/);

  const groupLeftMatch = quickImportStepsSrc.match(/groupHeaderLeft:\s*\{([\s\S]*?)\},/);
  assert.ok(groupLeftMatch, "QuickImportSteps 缺少 groupHeaderLeft 样式块");
  assert.match(groupLeftMatch[1]!, /flexShrink:\s*1\b/);
  assert.match(groupLeftMatch[1]!, /minWidth:\s*0\b/);

  const metaTextMatch = quickImportStepsSrc.match(/metaText:\s*\{([\s\S]*?)\},/);
  assert.ok(metaTextMatch, "QuickImportSteps 缺少 metaText 样式块");
  assert.match(metaTextMatch[1]!, /flexShrink:\s*1\b/);
  assert.match(metaTextMatch[1]!, /minWidth:\s*0\b/);
});

test("P3/6 · 还原目标成功时自动清除该目标过期「接管完成与生效验证指引」横幅且保留其他目标横幅", () => {
  const codexNotice: TakeoverSuccessNotice = {
    targetId: "codex",
    displayName: "Codex CLI",
    snapshotId: "snap-codex-1",
    dimensions: ["providers", "mcp"],
  };

  // 1. 同一 targetId 还原成功 -> 自动置空横幅
  assert.equal(clearTakeoverSuccessNoticeForTarget(codexNotice, "codex"), null);

  // 2. 其他 targetId 还原成功 -> 不误清当前展示横幅
  assert.equal(clearTakeoverSuccessNoticeForTarget(codexNotice, "claude"), codexNotice);

  // 3. 空横幅或空目标安全幂等
  assert.equal(clearTakeoverSuccessNoticeForTarget(null, "codex"), null);
  assert.equal(clearTakeoverSuccessNoticeForTarget(codexNotice, null), codexNotice);

  // 4. 源码接线守卫：ControlCenterScreen 在还原成功（restored）与还原对账确认（committed）分支均调用清理函数
  const screenSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/ControlCenterScreen.tsx"), "utf8");
  assert.match(
    screenSrc,
    /if\s*\(result\.status\s*===\s*"restored"\)[\s\S]{0,400}clearTakeoverSuccessNoticeForTarget\(prev,\s*snapshot\.targetId\)/,
    "ControlCenterScreen 在 result.status === 'restored' 时必须清除同目标 takeoverSuccessBanner",
  );
  assert.match(
    screenSrc,
    /if\s*\(outcome\.category\s*===\s*"committed"\)[\s\S]{0,260}clearTakeoverSuccessNoticeForTarget\(prev,\s*targetId\)/,
    "ControlCenterScreen 在还原对账 committed 时也应同步清除同目标 takeoverSuccessBanner",
  );
});
