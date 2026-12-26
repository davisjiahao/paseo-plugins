import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_ENGINE_ID,
  PERSONAL_ASSISTANT_OWNER,
  buildScopeKey,
  sanitizePublicText,
  type AssistantBinding,
  type HostAgentSummary,
  type HostWorkspaceSummary,
} from "../shared/identity.ts";
import {
  EngineRegistry,
  createAcpEngineAdapter,
  hermesAcpEngineAdapter,
} from "../server/engine-registry.ts";
import { resolveAssistantIdentity } from "../server/identity-resolver.ts";

function makeAgent(overrides: Partial<HostAgentSummary> & { id: string }): HostAgentSummary {
  return {
    hostId: "host-local",
    provider: "hermes/default",
    status: "idle",
    title: "余光助理",
    workspaceId: "ws-chat",
    ...overrides,
  };
}

describe("Slice 1: Identity Resolution, Scope Consistency & Replaceable Engine", () => {
  it("resolves Hermes ACP as default self-use engine and matches hermes/hermes-acp variants", () => {
    const registry = new EngineRegistry();
    assert.equal(registry.getDefault().descriptor.engineId, DEFAULT_ENGINE_ID);
    assert.equal(registry.getDefault().descriptor.isDefaultSelfUse, true);
    assert.equal(hermesAcpEngineAdapter.matchesProvider("hermes"), true);
    assert.equal(hermesAcpEngineAdapter.matchesProvider("hermes/gpt-5"), true);
    assert.equal(hermesAcpEngineAdapter.matchesProvider("hermes-acp"), true);
    assert.equal(hermesAcpEngineAdapter.matchesProvider("codex"), false);
  });

  it("resolves explicit binding with consistent (hostId, userScope, assistantId, engineId, authGeneration) scope", () => {
    const registry = new EngineRegistry();
    const binding: AssistantBinding = {
      hostId: "host-alpha",
      userScope: "user-01",
      assistantId: "agent-yuguang-1",
      workspaceId: "ws-chat",
      engineId: DEFAULT_ENGINE_ID,
      provider: "hermes/default",
      handlerKey: "hermes-acp|hermes/default",
      boundAt: "2026-12-25T10:00:00.000Z",
    };

    const resolved = resolveAssistantIdentity({
      currentHostId: "host-alpha",
      userScope: "user-01",
      authGeneration: 3,
      explicitBinding: binding,
      agents: [
        makeAgent({
          id: "agent-yuguang-1",
          hostId: "host-alpha",
          provider: "hermes/default",
        }),
      ],
      engineRegistry: registry,
    });

    assert.equal(resolved.status, "bound");
    assert.equal(resolved.bindingSource, "explicit_binding");
    assert.equal(resolved.scope?.hostId, "host-alpha");
    assert.equal(resolved.scope?.userScope, "user-01");
    assert.equal(resolved.scope?.assistantId, "agent-yuguang-1");
    assert.equal(resolved.scope?.engineId, DEFAULT_ENGINE_ID);
    assert.equal(resolved.scope?.authGeneration, 3);
    assert.equal(resolved.engine?.engineId, DEFAULT_ENGINE_ID);
    assert.equal(
      buildScopeKey(resolved.scope!),
      "host-alpha::user-01::agent-yuguang-1::hermes-acp::g3",
    );
  });

  it("supports replacing the engine adapter without changing identity resolution logic", () => {
    const customEngine = createAcpEngineAdapter({
      engineId: "codex-acp",
      displayName: "Codex ACP",
      protocol: "acp",
      providerPrefixes: ["codex", "codex-acp"],
      isDefaultSelfUse: false,
    });
    const registry = new EngineRegistry([hermesAcpEngineAdapter, customEngine]);

    const resolved = resolveAssistantIdentity({
      currentHostId: "host-alpha",
      userScope: "user-01",
      authGeneration: 2,
      activeEngineId: "codex-acp",
      agents: [
        makeAgent({
          id: "agent-codex-primary",
          hostId: "host-alpha",
          provider: "codex/gpt-5",
          metadata: {
            "paseo.assistantOwner": PERSONAL_ASSISTANT_OWNER,
            "paseo.assistantRole": "primary",
          },
        }),
      ],
      engineRegistry: registry,
    });

    assert.equal(resolved.status, "bound");
    assert.equal(resolved.bindingSource, "protocol_primary");
    assert.equal(resolved.scope?.engineId, "codex-acp");
    assert.equal(resolved.engine?.engineId, "codex-acp");
  });

  it("never guesses when unbound and never hijacks ordinary sessions, project leads, rd workspaces, bots, or subagents", () => {
    const registry = new EngineRegistry();
    const workspaces: HostWorkspaceSummary[] = [
      { id: "ws-rd", hostId: "host-alpha", metadata: { "paseo.taskTrack": "rd" } },
      { id: "ws-bot", hostId: "host-alpha", metadata: { "paseo.botId": "bot-01" } },
      { id: "ws-chat", hostId: "host-alpha", directory: "/workspace/chat" },
    ];
    const agents: HostAgentSummary[] = [
      // Plain Hermes session with NO assistant binding or protocol signal -> must NOT be guessed
      makeAgent({ id: "plain-hermes", hostId: "host-alpha", workspaceId: "ws-chat" }),
      // Project lead -> must NOT be hijacked even if labeled primary
      makeAgent({
        id: "lead-1",
        hostId: "host-alpha",
        workspaceId: "ws-chat",
        labels: { "paseo.session-role": "main", "paseo.assistant-role": "primary" },
      }),
      // RD workspace agent -> excluded
      makeAgent({
        id: "rd-1",
        hostId: "host-alpha",
        workspaceId: "ws-rd",
        metadata: { "paseo.assistantOwner": PERSONAL_ASSISTANT_OWNER, "paseo.assistantRole": "primary" },
      }),
      // Bot workspace agent -> excluded
      makeAgent({
        id: "bot-1",
        hostId: "host-alpha",
        workspaceId: "ws-bot",
        metadata: { "paseo.assistantOwner": PERSONAL_ASSISTANT_OWNER, "paseo.assistantRole": "primary" },
      }),
      // Child subagent -> excluded
      makeAgent({
        id: "child-1",
        hostId: "host-alpha",
        workspaceId: "ws-chat",
        parentAgentId: "plain-hermes",
        metadata: { "paseo.assistantOwner": PERSONAL_ASSISTANT_OWNER, "paseo.assistantRole": "primary" },
      }),
      // Background helper -> excluded
      makeAgent({
        id: "bg-1",
        hostId: "host-alpha",
        workspaceId: "ws-chat",
        background: true,
        metadata: { "paseo.assistantOwner": PERSONAL_ASSISTANT_OWNER, "paseo.assistantRole": "primary" },
      }),
    ];

    const resolved = resolveAssistantIdentity({
      currentHostId: "host-alpha",
      authGeneration: 1,
      agents,
      workspaces,
      engineRegistry: registry,
    });

    assert.equal(resolved.status, "unbound");
    assert.equal(resolved.scope, null);
    assert.deepEqual(resolved.candidateAgentIds, []);
  });

  it("reports ambiguous on multiple explicit primaries and invalid_binding / host_mismatch instead of falling back", () => {
    const registry = new EngineRegistry();
    const a1 = makeAgent({
      id: "a1",
      hostId: "host-alpha",
      metadata: { "paseo.assistantOwner": PERSONAL_ASSISTANT_OWNER, "paseo.assistantRole": "primary" },
    });
    const a2 = makeAgent({
      id: "a2",
      hostId: "host-alpha",
      metadata: { "paseo.assistantOwner": PERSONAL_ASSISTANT_OWNER, "paseo.assistantRole": "primary" },
    });

    const ambiguous = resolveAssistantIdentity({
      currentHostId: "host-alpha",
      authGeneration: 1,
      agents: [a1, a2],
      engineRegistry: registry,
    });
    assert.equal(ambiguous.status, "ambiguous");
    assert.equal(ambiguous.scope, null);
    assert.deepEqual(ambiguous.candidateAgentIds, ["a1", "a2"]);

    const staleBinding: AssistantBinding = {
      hostId: "host-alpha",
      userScope: "default",
      assistantId: "missing-agent",
      workspaceId: "ws-chat",
      engineId: DEFAULT_ENGINE_ID,
      provider: "hermes",
      handlerKey: "hermes-acp|hermes",
      boundAt: "2026-12-25T10:00:00.000Z",
    };
    const invalid = resolveAssistantIdentity({
      currentHostId: "host-alpha",
      authGeneration: 1,
      explicitBinding: staleBinding,
      agents: [a1],
      engineRegistry: registry,
    });
    assert.equal(invalid.status, "invalid_binding");
    assert.equal(invalid.scope, null);

    const mismatch = resolveAssistantIdentity({
      currentHostId: "host-beta",
      authGeneration: 1,
      explicitBinding: staleBinding,
      agents: [a1],
      engineRegistry: registry,
    });
    assert.equal(mismatch.status, "host_mismatch");
    assert.equal(mismatch.scope, null);
  });

  it("sanitizes secrets and local absolute paths from public text", () => {
    const cleaned = sanitizePublicText(
      "Bearer sk_live_1234567890abcdef at /Users/alice/secret/repo/file.ts\nnext line",
      120,
    );
    assert.equal(cleaned.includes("sk_live_"), false);
    assert.equal(cleaned.includes("/Users/alice"), false);
    assert.equal(cleaned.includes("[REDACTED]"), true);
    assert.equal(cleaned.includes("[LOCAL_PATH]"), true);
  });
});
