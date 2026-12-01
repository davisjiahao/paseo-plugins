import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSessionSubmitData, filterAvailableProfiles, filterAvailableProviders, resolveInitialModalSelection,
  type AgentProfileLike,
} from "../client/sidebar/create-session-model";
import type { ProviderSnapshotEntryLike } from "../client/sidebar/sidebar-model";

const PROFILES: readonly AgentProfileLike[] = [
  { id: "lead-agy-opus", name: "AGY Opus", provider: "antigravity", model: "claude-opus-5-5", modeId: "auto", thinkingOptionId: "high" },
  { id: "worker-agy-neon", name: "AGY Neon", provider: "antigravity", model: "gemini-4-neon", modeId: "auto" },
  { id: "qa-codex-sol", name: "Codex Sol", provider: "codex", model: "gpt-5.4", modeId: "full-access", options: { approval_policy: "never" } },
  { id: "disabled-claude", name: "Claude", provider: "claude", model: "claude-sonnet" },
];

const SNAPSHOTS: readonly ProviderSnapshotEntryLike[] = [
  { provider: "codex", status: "ready", enabled: true, models: [{ id: "gpt-5.3", isSelectable: true }, { id: "gpt-5.4", isSelectable: true, isDefault: true }] },
  { provider: "antigravity", status: "ready", enabled: true, models: [{ id: "claude-opus-5-5", isSelectable: true, isDefault: true }, { id: "gemini-4-neon", isSelectable: true }] },
  { provider: "claude", status: "ready", enabled: false, models: [{ id: "claude-sonnet", isSelectable: true }] },
  { provider: "broken", status: "error", enabled: true },
];

test("filterAvailableProviders 与 filterAvailableProfiles 过滤不可用项并保留配置顺序", () => {
  const providers = filterAvailableProviders(SNAPSHOTS, [
    { provider: "codex", available: true }, { provider: "antigravity", available: true },
    { provider: "claude", available: true }, { provider: "broken", available: true },
  ]);
  assert.deepEqual(providers.map((p) => p.provider), ["codex", "antigravity"]);
  assert.deepEqual(filterAvailableProfiles(PROFILES, providers).map((p) => p.id), ["lead-agy-opus", "worker-agy-neon", "qa-codex-sol"]);
  assert.deepEqual(filterAvailableProviders([{ provider: "codex", status: "ready", enabled: false }], [{ provider: "codex", available: true }]), []);
});

test("resolveInitialModalSelection 按 lastSelection -> 历史/Profile 顺序 -> 自定义回退解析", () => {
  const providers = filterAvailableProviders(SNAPSHOTS);
  const profiles = filterAvailableProfiles(PROFILES, providers);

  // 有效 lastSelection（Profile / Custom）最优先
  assert.deepEqual(
    resolveInitialModalSelection({ lastSelection: { kind: "profile", profileId: "worker-agy-neon" }, availableProfiles: profiles, availableProviders: providers, candidateAgents: [{ provider: "codex", model: "gpt-5.4" }] }),
    { kind: "profile", profileId: "worker-agy-neon", provider: "antigravity", model: "gemini-4-neon" },
  );
  assert.deepEqual(
    resolveInitialModalSelection({ lastSelection: { kind: "custom", provider: "codex", model: "gpt-5.3" }, availableProfiles: profiles, availableProviders: providers, candidateAgents: [] }),
    { kind: "custom", provider: "codex", model: "gpt-5.3" },
  );

  // 失效 lastSelection 降级到历史会话匹配（精确命中同模型），无历史按 config 首项 Profile
  assert.deepEqual(
    resolveInitialModalSelection({ lastSelection: { kind: "profile", profileId: "disabled-claude" }, availableProfiles: profiles, availableProviders: providers, candidateAgents: [{ provider: "antigravity", model: "gemini-4-neon" }] }),
    { kind: "profile", profileId: "worker-agy-neon", provider: "antigravity", model: "gemini-4-neon" },
  );
  assert.deepEqual(
    resolveInitialModalSelection({ lastSelection: null, availableProfiles: profiles, availableProviders: providers, candidateAgents: [] }),
    { kind: "profile", profileId: "lead-agy-opus", provider: "antigravity", model: "claude-opus-5-5" },
  );

  // 无可用 Profile 回退自定义模式；无可用 Provider 返回 null
  assert.deepEqual(
    resolveInitialModalSelection({ lastSelection: null, availableProfiles: [], availableProviders: providers, candidateAgents: [], preferredProviderModel: "antigravity/claude-opus-5-5" }),
    { kind: "custom", provider: "antigravity", model: "claude-opus-5-5" },
  );
  assert.equal(resolveInitialModalSelection({ lastSelection: null, availableProfiles: [], availableProviders: [], candidateAgents: [] }), null);
});

test("buildSessionSubmitData 统一构造提交载荷：命名空间斜杠、Profile 参数透传与空模型兜底", () => {
  const providers: ProviderSnapshotEntryLike[] = [
    ...filterAvailableProviders(SNAPSHOTS),
    { provider: "pi", status: "ready", enabled: true, models: [{ id: "pi/custom-v1", isSelectable: true, isDefault: true }] },
    { provider: "opencode", status: "ready", enabled: true, models: [{ id: "anthropic/claude-sonnet", isSelectable: true, isDefault: true }] },
  ];
  const profiles: AgentProfileLike[] = [
    ...filterAvailableProfiles(PROFILES, providers),
    { id: "p-nomodel", name: "NoModel", provider: "antigravity" },
    { id: "p-pi", name: "Pi", provider: "pi", model: "pi/custom-v1" },
    { id: "p-oc", name: "OpenCode", provider: "opencode", model: "anthropic/claude-sonnet" },
  ];

  // Profile 透传 modeId/thinkingOptionId/options 与 trim 后的 title
  assert.deepEqual(
    buildSessionSubmitData({ selection: { kind: "profile", profileId: "qa-codex-sol", provider: "codex", model: "gpt-5.4" }, profiles, providers, title: "  回归测试  " }),
    { providerModel: "codex/gpt-5.4", modeId: "full-access", thinkingOptionId: undefined, options: { approval_policy: "never" }, title: "回归测试", selection: { kind: "profile", profileId: "qa-codex-sol" } },
  );

  // 缺省模型回退默认；同前缀不重复拼接；异命名空间斜杠保留所选 provider；无模型返回 null
  assert.equal(buildSessionSubmitData({ selection: { kind: "profile", profileId: "p-nomodel", provider: "antigravity", model: "" }, profiles, providers })?.providerModel, "antigravity/claude-opus-5-5");
  assert.equal(buildSessionSubmitData({ selection: { kind: "profile", profileId: "p-pi", provider: "pi", model: "pi/custom-v1" }, profiles, providers })?.providerModel, "pi/custom-v1");
  assert.equal(buildSessionSubmitData({ selection: { kind: "profile", profileId: "p-oc", provider: "opencode", model: "anthropic/claude-sonnet" }, profiles, providers })?.providerModel, "opencode/anthropic/claude-sonnet");
  assert.equal(buildSessionSubmitData({ selection: { kind: "custom", provider: "opencode", model: "" }, profiles, providers })?.providerModel, "opencode/anthropic/claude-sonnet");
  assert.equal(buildSessionSubmitData({ selection: { kind: "custom", provider: "loading-p", model: "" }, profiles, providers: [{ provider: "loading-p", status: "loading" }] }), null);
});
