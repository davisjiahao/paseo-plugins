import assert from "node:assert/strict"; // 使用严格断言校验 Hook 构建器纯前端辅助函数
import test from "node:test"; // 使用 Node 原生测试运行器
import {
  HOOK_BUILDER_EVENTS_BY_TARGET,
  HOOK_BUILDER_TARGET_META,
  HOOK_BUILDER_TEMPLATES,
  MAX_HOOK_BUILDER_MATCHER_LENGTH,
  buildDefaultHookGroupId,
  builderRulesToCliEntries,
  cliEntriesToBuilderRules,
  createEmptyHookBuilderRule,
  createRuleFromHookTemplate,
  formatBuilderRulesJson,
  isHookTargetWritable,
  parseBuilderJsonWithLocation,
  resolveHookBuilderTargetStates,
  testHookMatcherSample,
} from "../../client/tabs/hooks/hook-builder-helpers"; // 引入 Hook 可视化构建器辅助函数
import type { CliHookGroupItem } from "../../client/tabs/hooks/hooks-tab-helpers"; // 引入既有分组视图类型

// 改动原因：新增 B2b Hook 可视化新建构建器单测；业务背景：覆盖 4 套场景模板、按 CLI 动态事件表（含 Pi 只读禁建）、正则试匹配沙盒（命中/未命中/非法语法/超长/ReDoS 拦截）与可视化↔JSON 双向保真转换及错误定位；影响范围：tests/hooks/hook-builder.test.ts

test("B2b-Hooks/1 · 4 套场景模板、动态事件表与 Pi 物理只读禁用新建", () => {
  // 1) 4 套模板 ID 完整齐备
  const templateIds = HOOK_BUILDER_TEMPLATES.map((t) => t.id);
  assert.deepEqual(templateIds, [
    "dangerous-cmd-guard",
    "post-write-format",
    "session-done-notify",
    "sensitive-path-audit",
  ]);

  // 2) 各可写 CLI 均有合法事件表，pi 明确为空且物理只读
  for (const targetId of ["claude", "codex", "opencode", "agy"] as const) {
    assert.ok(HOOK_BUILDER_EVENTS_BY_TARGET[targetId].length > 0, `${targetId} 应包含合法事件列表`);
    assert.equal(isHookTargetWritable(targetId), true);
    assert.equal(buildDefaultHookGroupId(targetId), `${targetId}:user`);
  }
  assert.deepEqual(HOOK_BUILDER_EVENTS_BY_TARGET.pi, []);
  assert.equal(isHookTargetWritable("pi"), false);
  const piMeta = HOOK_BUILDER_TARGET_META.find((m) => m.targetId === "pi");
  assert.equal(piMeta?.readonly, true);
  assert.ok(piMeta?.readonlyReason && piMeta.readonlyReason.includes("只读"));

  // 3) 套用 session-done-notify 模板时，opencode 无 Stop 自动回落至 SessionEnd
  const notifyTpl = HOOK_BUILDER_TEMPLATES.find((t) => t.id === "session-done-notify")!;
  const claudeRule = createRuleFromHookTemplate(notifyTpl, "claude");
  assert.equal(claudeRule.event, "Stop");
  const openCodeRule = createRuleFromHookTemplate(notifyTpl, "opencode");
  assert.equal(openCodeRule.event, "SessionEnd");
  assert.ok(HOOK_BUILDER_EVENTS_BY_TARGET.opencode.includes(openCodeRule.event));

  // 4) 目标 CLI 可选态：已有 user 组灰显、存在 herdr 受保护组仍可新建 user 组、pi 物理只读禁用
  const existingGroups: CliHookGroupItem[] = [
    {
      groupId: "claude:user",
      targetId: "claude",
      filePath: "~/.claude/settings.json",
      owner: "user",
      locked: false,
      entries: [],
    },
    {
      groupId: "codex:herdr",
      targetId: "codex",
      filePath: "~/.codex/hooks.json",
      owner: "herdr",
      locked: true,
      entries: [],
    },
  ];
  const states = resolveHookBuilderTargetStates(existingGroups);
  const claudeState = states.find((s) => s.targetId === "claude")!;
  const codexState = states.find((s) => s.targetId === "codex")!;
  const piState = states.find((s) => s.targetId === "pi")!;
  assert.equal(claudeState.creatable, false);
  assert.equal(claudeState.hasExistingUserGroup, true);
  assert.ok(claudeState.disabledReason?.includes("已存在用户组"));
  assert.equal(codexState.creatable, true);
  assert.equal(codexState.hasProtectedGroups, true);
  assert.equal(piState.creatable, false);
  assert.equal(piState.readonly, true);
});

test("B2b-Hooks/2 · testHookMatcherSample 覆盖空态、命中、未命中、非法语法、超长与 ReDoS 防护", () => {
  // 空 matcher 与空样本
  assert.equal(testHookMatcherSample("", "Bash").status, "empty");
  assert.equal(testHookMatcherSample("^(Bash|Write)$", "").status, "empty");

  // 正常命中与未命中
  const hit = testHookMatcherSample("^(Bash|Write)$", "Bash");
  assert.equal(hit.status, "match");
  assert.equal(hit.matchedText, "Bash");
  assert.ok(hit.detail.includes("命中"));

  const miss = testHookMatcherSample("^(Bash|Write)$", "Read");
  assert.equal(miss.status, "no_match");
  assert.ok(miss.detail.includes("未命中"));

  // 非法语法
  const invalidSyntax = testHookMatcherSample("[unclosed", "Bash");
  assert.equal(invalidSyntax.status, "invalid");
  assert.ok(invalidSyntax.detail.includes("语法错误"));

  // 超过 256 字符上限
  const tooLong = "a".repeat(MAX_HOOK_BUILDER_MATCHER_LENGTH + 1);
  const overLimit = testHookMatcherSample(tooLong, "aaa");
  assert.equal(overLimit.status, "invalid");
  assert.ok(overLimit.detail.includes("超过上限"));

  // ReDoS 灾难回溯模式全部拦截
  const redosPatterns = [
    "(a+)+$",
    "(.+)*",
    "([a-z]+){2,}",
    "(a|aa)+",
    ".*.*foo",
  ];
  for (const pattern of redosPatterns) {
    const res = testHookMatcherSample(pattern, "aaaaaaaaaaaaaaaaaaaa!");
    assert.equal(res.status, "invalid", `必须拦截 ReDoS 模式: ${pattern}`);
    assert.ok(res.detail.includes("ReDoS"), `错误信息应明确提示 ReDoS: ${res.detail}`);
  }
});

test("B2b-Hooks/3 · 可视化规则条目与 JSON 双向转换及语法错误行列定位", () => {
  // 1) Claude/Codex 嵌套 hooks[0] 结构双向转换并保留扩展字段
  const claudeSeed = createEmptyHookBuilderRule("claude", 0);
  const claudeRules = [
    {
      ...claudeSeed,
      event: "PreToolUse",
      matcher: "^Bash$",
      command: "/usr/bin/env sh -c 'echo ok'",
      timeoutSec: "12",
      extraFields: { customTag: "keep-me" },
    },
  ];
  const claudeJson = formatBuilderRulesJson("claude", claudeRules);
  const parsedClaude = parseBuilderJsonWithLocation(claudeJson, "claude");
  assert.equal(parsedClaude.ok, true);
  if (parsedClaude.ok) {
    assert.equal(parsedClaude.entries.length, 1);
    const entry = parsedClaude.entries[0]!;
    assert.equal(entry.__event, "PreToolUse");
    assert.equal(entry._source, "user");
    assert.equal(entry.customTag, "keep-me");
    assert.ok(Array.isArray(entry.hooks));
    assert.equal((entry.hooks as Array<Record<string, unknown>>)[0]?.command, "/usr/bin/env sh -c 'echo ok'");
    assert.equal((entry.hooks as Array<Record<string, unknown>>)[0]?.timeout, 12);

    assert.equal(parsedClaude.rules[0]?.event, "PreToolUse");
    assert.equal(parsedClaude.rules[0]?.matcher, "^Bash$");
    assert.equal(parsedClaude.rules[0]?.command, "/usr/bin/env sh -c 'echo ok'");
    assert.equal(parsedClaude.rules[0]?.timeoutSec, "12");
    assert.equal(parsedClaude.rules[0]?.extraFields.customTag, "keep-me");
  }

  // 2) AGY 扁平顶层 command 格式双向保真
  const agyEntries = builderRulesToCliEntries("agy", [
    {
      id: "r1",
      event: "PreInvocation",
      matcher: "Write",
      command: "/bin/echo agy",
      timeoutSec: "8",
      sampleInput: "Write",
      extraFields: {},
    },
  ]);
  assert.equal(agyEntries[0]?.event, "PreInvocation");
  assert.equal(agyEntries[0]?.command, "/bin/echo agy");
  assert.equal(agyEntries[0]?.timeout, 8);
  const roundTripAgy = cliEntriesToBuilderRules(agyEntries, "agy");
  assert.equal(roundTripAgy[0]?.event, "PreInvocation");
  assert.equal(roundTripAgy[0]?.command, "/bin/echo agy");
  assert.equal(roundTripAgy[0]?.timeoutSec, "8");

  // 3) 非法 JSON 与非对象数组错误提示
  const brokenJson = '[\n  {\n    "event": "PreToolUse",\n  }\n]';
  const syntaxFail = parseBuilderJsonWithLocation(brokenJson, "claude");
  assert.equal(syntaxFail.ok, false);
  if (!syntaxFail.ok) {
    assert.ok(syntaxFail.error.includes("JSON 语法错误"));
  }

  const nonArray = parseBuilderJsonWithLocation('{"event":"PreToolUse"}', "claude");
  assert.equal(nonArray.ok, false);
  if (!nonArray.ok) {
    assert.ok(nonArray.error.includes("数组"));
  }

  const badElement = parseBuilderJsonWithLocation('["not-an-object"]', "claude");
  assert.equal(badElement.ok, false);
  if (!badElement.ok) {
    assert.ok(badElement.error.includes("第 1 条规则"));
  }
});
