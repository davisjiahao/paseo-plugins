import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import {
  createTracker,
  getSessionHealth,
  handleTurnAfter,
  splitToFreshSession,
} from "./server/fresh-engine.ts";
import { getSessionHealthRpc, muteSessionRpc, splitSessionRpc } from "./shared/rpc.ts";
import {
  DEFAULT_SETTINGS,
  sessionFreshSettings,
  sessionFreshSettingsSchema,
  type SessionFreshSettings,
} from "./shared/settings.ts";

function extractSettings(
  state: PluginSettingsState<typeof sessionFreshSettingsSchema>,
): SessionFreshSettings {
  if (state.status !== "ready") return DEFAULT_SETTINGS;
  const parsed = sessionFreshSettingsSchema.safeParse(state.values);
  return parsed.success ? parsed.data : DEFAULT_SETTINGS;
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(sessionFreshSettings);
  const tracker = createTracker();
  let currentSettings: SessionFreshSettings = DEFAULT_SETTINGS;
  void settingsHandle.read().then((state) => {
    currentSettings = extractSettings(state);
  }).catch(() => undefined);

  const unsubSettings = settingsHandle.subscribe((state) => {
    currentSettings = extractSettings(state);
  });

  const removeTurnHook = server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    await handleTurnAfter({
      paseo,
      agent,
      outcome,
      settings: currentSettings,
      tracker,
    });
  });

  const removeArchiveHook = server.addHook("agent.archive.after", async ({ agent }) => {
    tracker.lastTurnAtMs.delete(agent.id);
    tracker.mutedAgents.delete(agent.id);
    tracker.lastTippedTokens.delete(agent.id);
  });

  server.handle(getSessionHealthRpc, async ({ agentId }, { paseo }) => {
    return getSessionHealth({
      paseo,
      agentId,
      settings: currentSettings,
      tracker,
    });
  });

  server.handle(splitSessionRpc, async (input, { paseo }) => {
    return splitToFreshSession({
      paseo,
      sourceAgentId: input.sourceAgentId,
      draftPrompt: input.draftPrompt,
      includeSummary: input.includeSummary,
      archiveSource: input.archiveSource,
      customTitle: input.customTitle,
      settings: currentSettings,
    });
  });

  server.handle(muteSessionRpc, async ({ agentId, muted }) => {
    if (muted) {
      tracker.mutedAgents.add(agentId);
    } else {
      tracker.mutedAgents.delete(agentId);
    }
    return { agentId, muted };
  });

  return () => {
    unsubSettings();
    removeTurnHook();
    removeArchiveHook();
    tracker.lastTurnAtMs.clear();
    tracker.mutedAgents.clear();
    tracker.lastTippedTokens.clear();
  };
}
