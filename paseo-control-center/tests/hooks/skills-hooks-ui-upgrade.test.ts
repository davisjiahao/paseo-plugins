import assert from "node:assert/strict"; // 引入 Node 严格断言校验纯逻辑与源码静态守卫
import fs from "node:fs"; // 引入文件系统读取源码执行静态守卫断言
import path from "node:path"; // 引入路径模块定位客户端源文件
import test from "node:test"; // 引入 Node 原生测试运行器
import {
  classifyHookLogLevel,
  computeHookLogLevelCounts,
  filterHookLogs,
  formatHookLogCopyText,
  groupCliHookGroupsByTarget,
  type CliHookGroupItem,
  type PaseoLogItem,
} from "../../client/tabs/hooks/hooks-tab-helpers"; // 引入 HooksTab 归组与日志筛选纯逻辑
import {
  SKILL_SORT_OPTIONS,
  sortSkills,
  summarizeAgyReadonlyIssues,
  type SkillRowItem,
} from "../../client/tabs/skills/skills-tab-helpers"; // 引入 SkillsTab 排序与 AGY 异常检测纯逻辑

// 改动原因：T03b 新增 Skills / SkillDocEditorModal / Hooks / RetirementPanel 升级单测与静态守卫，验证排序、CLI 归组、日志级别筛选、零静态 hex、真实 layout 透传、Modal 单滚配置及 RetirementPanel 全中文化；影响范围：tests/hooks/skills-hooks-ui-upgrade.test.ts

const PCC_ROOT = path.resolve(import.meta.dirname, "../..");

function makeSkill(
  slug: string,
  name: string,
  states: Partial<Record<"agy" | "codex" | "claude" | "pi" | "opencode", SkillRowItem["links"][string]["state"]>>,
): SkillRowItem {
  const targets = ["agy", "codex", "claude", "pi", "opencode"] as const;
  const links: Record<string, SkillRowItem["links"][string]> = {};
  for (const t of targets) {
    const state = states[t] ?? "unlinked";
    links[t] = {
      state,
      linkPath: `/tmp/${t}/${slug}`,
      actualTarget: state === "linked" ? `/src/${slug}` : state === "drifted" ? "/other" : null,
    };
  }
  return {
    slug,
    name,
    description: `${name} desc`,
    skillFilePath: `/Users/test/.agents/skills/${slug}/SKILL.md`,
    links,
  };
}

test("T03b/1 · SkillsTab sortSkills 支持异常优先、链接数优先与按名称排序且不修改原数组", () => {
  assert.deepEqual(
    SKILL_SORT_OPTIONS.map((o) => o.id),
    ["issues_first", "linked_desc", "name"],
  );

  const alphaHealthy = makeSkill("alpha", "Alpha", {
    claude: "linked",
    codex: "linked",
    opencode: "linked",
    pi: "linked",
    agy: "linked",
  });
  const betaBroken = makeSkill("beta", "Beta", {
    claude: "linked",
    codex: "broken",
  });
  const zetaConflict = makeSkill("zeta", "Zeta", {
    claude: "conflict_dir",
    codex: "broken",
  });
  const gammaUnlinked = makeSkill("gamma", "Gamma", {});

  const input = [gammaUnlinked, alphaHealthy, betaBroken, zetaConflict];
  const snapshotOrder = input.map((s) => s.slug);

  // 1. 异常优先：issueCount 降序 -> conflictCount 降序 -> linkedCount 降序 -> name 升序
  assert.deepEqual(
    sortSkills(input, "issues_first").map((s) => s.slug),
    ["zeta", "beta", "alpha", "gamma"],
  );

  // 2. 链接数优先：linkedCount 降序 -> issueCount 降序 -> name 升序
  assert.deepEqual(
    sortSkills(input, "linked_desc").map((s) => s.slug),
    ["alpha", "beta", "zeta", "gamma"],
  );

  // 3. 按名称升序
  assert.deepEqual(
    sortSkills(input, "name").map((s) => s.slug),
    ["alpha", "beta", "gamma", "zeta"],
  );

  // 原数组顺序严格不可变
  assert.deepEqual(
    input.map((s) => s.slug),
    snapshotOrder,
  );
});

test("T03b/2 · SkillsTab summarizeAgyReadonlyIssues 精准识别 AGY 冲突与 skills.json 解析异常", () => {
  assert.equal(summarizeAgyReadonlyIssues(null).hasIssue, false);

  const clean = summarizeAgyReadonlyIssues({
    ok: true,
    primaryDir: "~/.gemini/skills",
    extraDirs: [
      {
        dirPath: "~/.gemini/antigravity/skills",
        exists: true,
        entries: [
          {
            slug: "verify",
            state: "linked",
            entryPath: "~/.gemini/antigravity/skills/verify",
            actualTarget: "~/.agents/skills/verify",
            conflictsWithPrimary: false,
          },
        ],
      },
    ],
    skillsJson: {
      filePath: "~/.gemini/skills.json",
      exists: true,
      validJson: true,
      referencesAuthorityDir: true,
      declaredPaths: ["~/.agents/skills"],
      summary: "已引用权威目录",
    },
  });
  assert.equal(clean.hasIssue, false);
  assert.equal(clean.conflictCount, 0);
  assert.equal(clean.extraEntryCount, 1);

  const withConflict = summarizeAgyReadonlyIssues({
    ok: true,
    primaryDir: "~/.gemini/skills",
    extraDirs: [
      {
        dirPath: "~/.gemini/antigravity/skills",
        exists: true,
        entries: [
          {
            slug: "dup-skill",
            state: "conflict_dir",
            entryPath: "~/.gemini/antigravity/skills/dup-skill",
            actualTarget: null,
            conflictsWithPrimary: true,
          },
        ],
      },
    ],
    skillsJson: {
      filePath: "~/.gemini/skills.json",
      exists: true,
      validJson: false,
      referencesAuthorityDir: false,
      declaredPaths: [],
      summary: "JSON 损坏",
      parseError: "Unexpected token",
    },
  });
  assert.equal(withConflict.hasIssue, true);
  assert.equal(withConflict.conflictCount, 1);
  assert.equal(withConflict.hasJsonError, true);
});

test("T03b/3 · HooksTab groupCliHookGroupsByTarget 按 CLI 归组且组内可编辑优先于只读硬锁", () => {
  const groups: CliHookGroupItem[] = [
    {
      groupId: "agy:herdr",
      targetId: "agy",
      filePath: "~/.gemini/agy/hooks.json",
      owner: "herdr",
      locked: true,
      reason: "由 herdr 管理",
      entries: [{ command: "herdr-check" }, { command: "herdr-audit" }],
    },
    {
      groupId: "claude:herdr",
      targetId: "claude",
      filePath: "~/.claude/settings.json",
      owner: "herdr",
      locked: true,
      reason: "由 herdr 管理",
      entries: [{ command: "herdr-guard" }],
    },
    {
      groupId: "claude:user",
      targetId: "claude",
      filePath: "~/.claude/settings.json",
      owner: "user",
      locked: false,
      entries: [{ command: "echo hi" }, { command: "echo bye" }],
    },
    {
      groupId: "codex:user",
      targetId: "codex",
      filePath: "~/.codex/hooks.json",
      owner: "user",
      locked: false,
      entries: [{ command: "echo codex" }],
    },
  ];

  const grouped = groupCliHookGroupsByTarget(groups);
  assert.deepEqual(
    grouped.map((g) => g.targetId),
    ["claude", "codex", "agy"],
  );
  assert.equal(grouped[0]!.displayName, "Claude Code");
  assert.equal(grouped[0]!.totalCount, 2);
  assert.equal(grouped[0]!.editableCount, 1);
  assert.equal(grouped[0]!.lockedCount, 1);
  assert.equal(grouped[0]!.entryCount, 3);
  // 同 CLI 内用户可编辑组应排在只读硬锁组之前
  assert.deepEqual(
    grouped[0]!.groups.map((g) => g.groupId),
    ["claude:user", "claude:herdr"],
  );

  assert.equal(grouped[2]!.displayName, "Antigravity");
  assert.equal(grouped[2]!.editableCount, 0);
  assert.equal(grouped[2]!.lockedCount, 1);
  assert.deepEqual(groupCliHookGroupsByTarget([]), []);
});

test("T03b/4 · HooksTab filterHookLogs 与日志级别统计/复制格式化准确无重叠", () => {
  const logs: PaseoLogItem[] = [
    {
      ts: "2026-12-20T10:00:00Z",
      ruleId: "rule-audit",
      event: "PreToolUse",
      durationMs: 4,
      status: "ok",
      detail: "allowed bash read",
    },
    {
      ts: "2026-12-20T10:01:00Z",
      ruleId: "rule-guard",
      event: "PreToolUse",
      durationMs: 6,
      status: "ok",
      detail: "已阻断敏感命令执行",
    },
    {
      ts: "2026-12-20T10:02:00Z",
      ruleId: "rule-guard",
      event: "PreToolUse",
      durationMs: 2,
      status: "ok",
      detail: "blocked dangerous rm",
    },
    {
      ts: "2026-12-20T10:03:00Z",
      ruleId: "rule-crash",
      event: "PostToolUse",
      durationMs: 12,
      status: "error",
      detail: "script exited 1",
    },
  ];

  assert.equal(classifyHookLogLevel(logs[0]!), "allowed");
  assert.equal(classifyHookLogLevel(logs[1]!), "blocked");
  assert.equal(classifyHookLogLevel(logs[2]!), "blocked");
  assert.equal(classifyHookLogLevel(logs[3]!), "error");

  assert.deepEqual(computeHookLogLevelCounts(logs), {
    all: 4,
    error: 1,
    blocked: 2,
    allowed: 1,
  });

  assert.equal(filterHookLogs(logs, "all").length, 4);
  assert.deepEqual(
    filterHookLogs(logs, "error").map((l) => l.ruleId),
    ["rule-crash"],
  );
  assert.equal(filterHookLogs(logs, "blocked").length, 2);
  assert.deepEqual(
    filterHookLogs(logs, "allowed").map((l) => l.ruleId),
    ["rule-audit"],
  );

  const copied = formatHookLogCopyText(logs[1]!);
  assert.ok(copied.includes("[阻断]"));
  assert.ok(copied.includes("rule-guard"));
  assert.ok(copied.includes("已阻断敏感命令执行"));
});

test("T03b/5 · 静态守卫：Skills & Hooks 全文件零静态 hex、真实 layout 透传、Modal 单滚、RetirementPanel 全中文化与 E2E testID 契约", () => {
  const skillsDir = path.join(PCC_ROOT, "client/tabs/skills");
  const hooksDir = path.join(PCC_ROOT, "client/tabs/hooks");

  const targetFiles = [
    ...fs.readdirSync(skillsDir).map((f) => path.join(skillsDir, f)),
    ...fs.readdirSync(hooksDir).map((f) => path.join(hooksDir, f)),
  ].filter((p) => p.endsWith(".ts") || p.endsWith(".tsx"));

  assert.ok(targetFiles.length >= 8, "应覆盖全部 skills/hooks 源文件");

  const hexPattern = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/;
  for (const filePath of targetFiles) {
    const content = fs.readFileSync(filePath, "utf8");
    const rel = path.relative(PCC_ROOT, filePath);
    assert.equal(
      hexPattern.test(content),
      false,
      `${rel} 不得包含硬编码静态 hex 颜色`,
    );
  }

  const skillsTabSrc = fs.readFileSync(path.join(skillsDir, "SkillsTab.tsx"), "utf8");
  const skillEditorSrc = fs.readFileSync(path.join(skillsDir, "SkillDocEditorModal.tsx"), "utf8");
  const hooksTabSrc = fs.readFileSync(path.join(hooksDir, "HooksTab.tsx"), "utf8");
  const hookCardSrc = fs.readFileSync(path.join(hooksDir, "CliHookGroupCard.tsx"), "utf8");
  const retirementSrc = fs.readFileSync(path.join(hooksDir, "RetirementPanel.tsx"), "utf8");

  // 真实 layout 透传与宿主 TextInput
  assert.ok(skillsTabSrc.includes("isCompactViewport(layout, windowWidth)"), "SkillsTab 必须透传真实 layout");
  assert.equal(skillsTabSrc.includes("isCompactViewport(undefined"), false, "SkillsTab 禁止传 undefined 给 isCompactViewport");
  assert.ok(skillsTabSrc.includes("derivePccTheme(theme)"), "SkillsTab 必须接入 derivePccTheme");
  assert.ok(skillsTabSrc.includes('from "@getpaseo/plugin/client/ui"'), "SkillsTab 必须使用宿主 UI 组件");
  assert.equal(/import\s*\{[^}]*\bTextInput\b[^}]*\}\s*from\s*"react-native"/.test(skillsTabSrc), false, "SkillsTab 禁止从 react-native 引入裸 TextInput");

  assert.ok(hooksTabSrc.includes("isCompactViewport(layout, windowWidth)"), "HooksTab 必须透传真实 layout");
  assert.equal(hooksTabSrc.includes("isCompactViewport(undefined"), false, "HooksTab 禁止传 undefined 给 isCompactViewport");
  assert.ok(hooksTabSrc.includes("derivePccTheme(theme)"), "HooksTab 必须接入 derivePccTheme");
  assert.ok(hooksTabSrc.includes("LoadingSkeleton"), "HooksTab 必须补齐 LoadingSkeleton");
  assert.ok(hooksTabSrc.includes("ToggleSwitch"), "HooksTab Paseo 规则必须接入 ToggleSwitch");

  // Modal 单滚 scrollable={false} 守卫
  assert.ok(skillEditorSrc.includes("scrollable={false}"), "SkillDocEditorModal 必须启用 Modal.Content scrollable={false}");
  assert.ok(skillEditorSrc.includes("继续编辑") && skillEditorSrc.includes("放弃改动"), "SkillDocEditorModal 必须具备未保存改动行内确认保护");
  assert.ok(hooksTabSrc.includes("scrollable={false}"), "HooksTab 预览弹窗必须启用 Modal.Content scrollable={false}");

  // RetirementPanel 全中文化守卫
  assert.ok(retirementSrc.includes("getTargetStatusMeta(target.status)"), "RetirementPanel 必须通过 getTargetStatusMeta 映射中文状态");
  assert.equal(retirementSrc.includes("{target.status}"), false, "RetirementPanel 禁止直接渲染裸英文 {target.status}");
  assert.equal(retirementSrc.includes("providers: {target.dimensionStatuses.providers}"), false, "RetirementPanel 禁止直接渲染裸英文 providers/mcp 维度串");
  assert.ok(retirementSrc.includes("LoadingSkeleton"), "RetirementPanel 必须接入 LoadingSkeleton");

  // E2E 契约关键 testID 守卫
  for (const tid of [
    "pcc-skills-search-input",
    "pcc-skill-expand-btn-",
    "pcc-skill-matrix-",
    "pcc-skills-agy-readonly-card",
  ]) {
    assert.ok(skillsTabSrc.includes(tid), `SkillsTab 缺失关键 E2E 契约标识: ${tid}`);
  }
  for (const tid of [
    "pcc-hook-group-",
    "pcc-hook-lock-badge-",
    "pcc-hook-edit-btn-",
    "pcc-hook-delete-btn-",
    "pcc-hook-mode-structured-",
    "pcc-hook-mode-json-",
    "pcc-hook-editor-",
    "pcc-hook-entry-command-",
    "pcc-hook-save-btn-",
  ]) {
    assert.ok(hookCardSrc.includes(tid), `CliHookGroupCard 缺失关键 E2E 契约标识: ${tid}`);
  }
  for (const tid of [
    "pcc-hook-preview-modal",
    "pcc-hook-preview-confirm-btn",
    "pcc-hook-clear-confirm",
  ]) {
    assert.ok(hooksTabSrc.includes(tid), `HooksTab 缺失关键 E2E 契约标识: ${tid}`);
  }
});
