import assert from "node:assert/strict";
import test from "node:test";
// 原因：在 T2 TDD RED 阶段导入 Settings 与 RPC 共享契约 Schema；业务背景：验证默认值、锁定边界与 allowlist strip；影响范围：settings/rpc 契约单测。
import {
  GROK_DEFAULT_SUMMARY_MODEL,
  LEGACY_PI_DEFAULT_SUMMARY_MODEL,
  PI_DEFAULT_SUMMARY_MODEL,
  isLegacyPiSummaryModel,
  resolveEffectiveSummaryModel,
  sessionDockSettings,
  sessionDockSettingsSchema,
} from "../shared/settings";
import {
  AutoSteerInfoSchema,
  GetHudStateInputSchema,
  GetHudStateOutputSchema,
  GetSubagentUsageInputSchema,
  GetSubagentUsageOutputSchema,
  RefreshSummaryInputSchema,
  RefreshSummaryOutputSchema,
  SessionHudRemoteStateSchema,
  SessionSummaryDtoSchema,
  SummaryModelOutputSchema,
  TriggerSteerInputSchema,
  TriggerSteerOutputSchema,
  getHudStateRpc,
  getSubagentUsageRpc,
  refreshSummaryRpc,
  triggerSteerRpc,
} from "../shared/rpc";

test("TC-SD001-10 (Contract): Settings 默认值、锁定边界与 resolveEffectiveSummaryModel", () => {
  assert.equal(sessionDockSettings.id, "session-dock");
  assert.equal(sessionDockSettings.scope, "host");
  assert.equal(sessionDockSettings.version, 1);

  const defaults = sessionDockSettingsSchema.parse({});
  assert.deepEqual(defaults, {
    summaryEnabled: true,
    summaryRunner: "pi",
    summaryModel: PI_DEFAULT_SUMMARY_MODEL,
    summaryIntervalSec: 180,
    autoSteerEnabled: false,
    autoSteerCooldownSec: 300,
    autoSteerMaxPerTurn: 2,
  });

  // 原因：校验锁定边界不允许突破 300s 冷却下限与 2 次上限；业务背景：防自动 Steer 失控；影响范围：Settings Schema。
  assert.equal(sessionDockSettingsSchema.safeParse({ autoSteerCooldownSec: 299 }).success, false);
  assert.equal(sessionDockSettingsSchema.safeParse({ autoSteerCooldownSec: 3601 }).success, false);
  assert.equal(sessionDockSettingsSchema.safeParse({ autoSteerMaxPerTurn: 0 }).success, false);
  assert.equal(sessionDockSettingsSchema.safeParse({ autoSteerMaxPerTurn: 3 }).success, false);
  assert.equal(sessionDockSettingsSchema.safeParse({ summaryIntervalSec: 59 }).success, false);
  assert.equal(sessionDockSettingsSchema.safeParse({ summaryIntervalSec: 901 }).success, false);
  assert.equal(sessionDockSettingsSchema.safeParse({ summaryRunner: "openai" }).success, false);

  // 原因：验证切换 runner 时空值、旧失效默认模型 magpie/group/normal 或另一 runner 默认值自动解析为当前 runner 默认策略；业务背景：免手动改模型切换体验与旧配置平滑迁移；影响范围：resolveEffectiveSummaryModel。
  assert.equal(PI_DEFAULT_SUMMARY_MODEL, "");
  assert.equal(LEGACY_PI_DEFAULT_SUMMARY_MODEL, "magpie/group/normal");
  assert.equal(isLegacyPiSummaryModel("magpie/group/normal"), true);
  assert.equal(isLegacyPiSummaryModel("pcc/group/simple"), false);
  assert.equal(resolveEffectiveSummaryModel("pi", ""), PI_DEFAULT_SUMMARY_MODEL);
  assert.equal(resolveEffectiveSummaryModel("pi", LEGACY_PI_DEFAULT_SUMMARY_MODEL), PI_DEFAULT_SUMMARY_MODEL);
  assert.equal(resolveEffectiveSummaryModel("pi", GROK_DEFAULT_SUMMARY_MODEL), PI_DEFAULT_SUMMARY_MODEL);
  assert.equal(resolveEffectiveSummaryModel("pi", "custom/pi-model"), "custom/pi-model");
  assert.equal(resolveEffectiveSummaryModel("grok", ""), GROK_DEFAULT_SUMMARY_MODEL);
  assert.equal(resolveEffectiveSummaryModel("grok", PI_DEFAULT_SUMMARY_MODEL), GROK_DEFAULT_SUMMARY_MODEL);
  assert.equal(resolveEffectiveSummaryModel("grok", LEGACY_PI_DEFAULT_SUMMARY_MODEL), GROK_DEFAULT_SUMMARY_MODEL);
  assert.equal(resolveEffectiveSummaryModel("grok", "grok-custom"), "grok-custom");
});

test("TC-SD001-10 & CONTRACT-SD001-02/03/05: 3 条 RPC Schema 与 SummaryModelOutputSchema strip", () => {
  // 原因：@getpaseo/plugin defineRpc 仅允许 [a-z][a-z0-9._-]* 字符集，点号命名与 SDK settings.js 约定一致；业务背景：校验契约名称；影响范围：3 条 RPC。
  assert.equal(getHudStateRpc.name, "session-dock.get-hud-state");
  assert.equal(triggerSteerRpc.name, "session-dock.trigger-steer");
  assert.equal(refreshSummaryRpc.name, "session-dock.refresh-summary");

  // 原因：验证畸形 input 在进入 handler 前即被 Zod 拒绝；业务背景：SDK 层边界校验；影响范围：3 条 RPC input。
  assert.equal(GetHudStateInputSchema.safeParse({ agentId: "" }).success, false);
  assert.equal(TriggerSteerInputSchema.safeParse({ agentId: "a", expectedTurnId: "" }).success, false);
  assert.equal(RefreshSummaryInputSchema.safeParse({}).success, false);

  const sampleAutoSteer = AutoSteerInfoSchema.parse({
    turnId: "turn-1",
    count: 1,
    maxPerTurn: 2,
    lastSteerAt: "2026-11-29T08:00:00.000Z",
    lastIssueKey: "looping:same:abc",
  });
  const sampleSummary = SessionSummaryDtoSchema.parse({
    goal: "修复会话卡顿监控",
    progressDone: "完成状态迁移",
    progressCurrent: "编写规则引擎",
    reviewFindings: [{ issue: "未处理空时间戳", severity: "low", fixed: true }],
    runner: "pi",
    model: PI_DEFAULT_SUMMARY_MODEL,
    updatedAt: "2026-11-29T08:00:00.000Z",
  });
  const sampleState = SessionHudRemoteStateSchema.parse({
    agentId: "agent-1",
    summary: sampleSummary,
    summaryRunning: false,
    autoSteer: sampleAutoSteer,
  });

  assert.equal(
    GetHudStateOutputSchema.safeParse({ ok: true, code: "OK", message: "ok", state: sampleState }).success,
    true,
  );
  assert.equal(
    GetHudStateOutputSchema.safeParse({ ok: false, code: "INVALID_TARGET", message: "invalid", state: null }).success,
    true,
  );
  assert.equal(
    TriggerSteerOutputSchema.safeParse({ ok: true, code: "OK", message: "sent", autoSteer: sampleAutoSteer }).success,
    true,
  );
  assert.equal(
    TriggerSteerOutputSchema.safeParse({ ok: false, code: "STALE_TURN", message: "stale" }).success,
    true,
  );
  assert.equal(
    RefreshSummaryOutputSchema.safeParse({
      ok: false,
      code: "THROTTLED",
      message: "throttled",
      retryAfterMs: 12000,
      state: sampleState,
    }).success,
    true,
  );

  // 原因：验证 SummaryModelOutputSchema 严格 allowlist 并强制 strip code_version 等未列字段；业务背景：闭合伪造版本证据风险；影响范围：CONTRACT-SD001-05。
  const modelParsed = SummaryModelOutputSchema.parse({
    goal: "测试目标",
    progress_done: "已完成",
    code_version: "deadbeef1234",
    extra_field: "should-be-stripped",
  });
  assert.equal("code_version" in modelParsed, false);
  assert.equal("extra_field" in modelParsed, false);

  // 原因：校验新增只读 RPC session-dock.get-subagent-usage 的命名与 Zod 入参/出参边界；业务背景：确保宿主 RPC 契约合法；影响范围：shared/rpc.ts。
  assert.equal(getSubagentUsageRpc.name, "session-dock.get-subagent-usage");
  assert.equal(GetSubagentUsageInputSchema.safeParse({ childAgentId: "  " }).success, false);
  assert.equal(GetSubagentUsageInputSchema.safeParse({ childAgentId: "child-1" }).success, true);
  assert.equal(
    GetSubagentUsageOutputSchema.safeParse({
      ok: true,
      code: "OK",
      childAgentId: "child-1",
      lastUsage: { contextWindowUsedTokens: 131_000, inputTokens: 120_000, outputTokens: 19_500 },
    }).success,
    true,
  );
  assert.equal(
    GetSubagentUsageOutputSchema.safeParse({
      ok: true,
      code: "OK",
      childAgentId: "child-1",
      lastUsage: null,
    }).success,
    true,
  );
  assert.equal(
    GetSubagentUsageOutputSchema.safeParse({
      ok: true,
      code: "OK",
      childAgentId: "child-1",
      lastUsage: { inputTokens: -1 },
    }).success,
    false,
  );
});
