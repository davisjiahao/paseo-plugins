import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  handleAgentTurnAfter,
  type AgentSnapshotLike as HandoffAgentSnapshotLike,
  type PaseoServerLike as HandoffPaseoServerLike,
} from "../../context-handoff/server/handoff-engine";
import { HandoffStateStore } from "../../context-handoff/server/state";
import { DEFAULT_SETTINGS as DEFAULT_HANDOFF_SETTINGS } from "../../context-handoff/shared/settings";
import { RetryEngine } from "../server/retry-engine";
import { AutoRetryStateStore } from "../server/state-store";
import { DEFAULT_SETTINGS as DEFAULT_AUTO_RETRY_SETTINGS } from "../shared/settings";

const tempDirs: string[] = [];
let savedEnvFile: string | undefined;

beforeEach(() => {
  savedEnvFile = process.env.AGENT_CTX_ENV_FILE;
  process.env.AGENT_CTX_ENV_FILE = path.join(os.tmpdir(), "auto-retry-synergy-nonexistent.env");
});

afterEach(async () => {
  if (savedEnvFile === undefined) delete process.env.AGENT_CTX_ENV_FILE;
  else process.env.AGENT_CTX_ENV_FILE = savedEnvFile;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("P1-NEW1 & P1-B3: auto-retry + context-handoff synergy", () => {
  it("D (synergy): high-context subagent with active retry chain & autoDetectUnknownTransient=false skips handoff AND emits exhausted instead of fake completion", async () => {
    const chDir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-syn-"));
    const arDir = await fs.mkdtemp(path.join(os.tmpdir(), "ar-syn-"));
    tempDirs.push(chDir, arDir);

    const chStore = new HandoffStateStore(chDir);
    const arStore = new AutoRetryStateStore(arDir);

    const created: Array<{ id: string }> = [];
    const parentSent: string[] = [];
    const subEntries: Array<{ turnId: string; timestamp: string; seqStart: number; item: AgentTimelineItem }> = [
      {
        turnId: "turn-overload",
        timestamp: "2026-12-03T00:05:00Z",
        seqStart: 10,
        item: {
          type: "assistant_message",
          text: "部分结果。\n⚠ Temporary server overload, please retry later.\n",
        },
      },
    ];

    const subSnapshot: HandoffAgentSnapshotLike = {
      id: "sub-syn-1",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/tmp/repo",
      workspaceId: "wks-1",
      title: "[fe] Synergy Subagent",
      currentModeId: "full-access",
      lastUsage: { contextWindowUsedTokens: 265_000, contextWindowMaxTokens: 1_000_000 },
      labels: { "paseo.session-role": "subagent" },
    };

    const parentSnapshot: HandoffAgentSnapshotLike = {
      id: "parent-syn",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/tmp/repo",
      workspaceId: "wks-1",
      title: "Main",
      currentModeId: "full-access",
      labels: {},
    };

    const sharedPaseo: HandoffPaseoServerLike = {
      agents: {
        ref: (id) => {
          const snap = id === "parent-syn" ? parentSnapshot : subSnapshot;
          return {
            archivedAt: null,
            activeTurn: null,
            lastUsage: snap.lastUsage ?? null,
            current: () => snap,
            refresh: async () => ({ agent: snap }),
            commands: async () => ({ commands: [{ name: "/compact", kind: "builtin" }] }),
            timeline: {
              refetch: async () => ({ epoch: "e1", entries: id === "sub-syn-1" ? subEntries : [] }),
              append: async () => ({}),
            },
            send: async (text) => {
              if (id === "parent-syn") parentSent.push(text);
            },
            archive: async () => ({}),
          };
        },
        create: async () => {
          const next = { id: `succ-${created.length + 1}` };
          created.push(next);
          return next;
        },
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              const next = { id: `succ-${created.length + 1}` };
              created.push(next);
              return next;
            },
          },
        }),
      },
    };

    await arStore.saveChain({
      agentId: "sub-syn-1",
      chainId: "chain-syn-1",
      sentCount: 1,
      autoDetectSentCount: 0,
      lastHandledTurnId: "turn-prev",
      pendingDispatch: null,
      parentAgentId: "parent-syn",
      parentNotifiedStart: true,
      parentNotifiedReloadInterrupt: false,
      parentNotifiedFinal: false,
      status: "Retrying",
      updatedAt: "2026-12-03T00:04:00Z",
    });

    const arEngine = new RetryEngine({
      store: arStore,
      getSettings: () => ({ ...DEFAULT_AUTO_RETRY_SETTINGS, autoDetectUnknownTransient: false }),
      probeFn: async () => true,
      jitterFn: () => 0,
    });

    const event = {
      agent: {
        id: "sub-syn-1",
        workspaceId: "wks-1",
        parentAgentId: "parent-syn",
        provider: "antigravity",
        cwd: "/tmp/repo",
        title: "[fe] Synergy Subagent",
        background: false,
        metadata: {},
        labels: { "paseo.session-role": "subagent" },
      },
      turnId: "turn-overload",
      outcome: { kind: "completed" as const },
    };

    await Promise.all([
      handleAgentTurnAfter(
        { store: chStore, getSettings: () => DEFAULT_HANDOFF_SETTINGS, env: {}, thresholdEnvFile: null },
        event,
        sharedPaseo,
      ),
      arEngine.handleTurnAfter(event, sharedPaseo as never),
    ]);

    assert.equal(created.length, 0);
    assert.equal(parentSent.some((t) => t.includes("[Auto-Retry 完成通知]")), false);
    assert.equal(parentSent.some((t) => t.includes("[Auto-Retry 重试耗尽]")), true);
    arEngine.dispose();
  });

  it("P1-B3: cited Chinese quotes and upstream/gateway config review warning complete normally in auto-retry AND allow handoff", async () => {
    const chDir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-biz-"));
    const arDir = await fs.mkdtemp(path.join(os.tmpdir(), "ar-biz-"));
    tempDirs.push(chDir, arDir);

    const chStore = new HandoffStateStore(chDir);
    const arStore = new AutoRetryStateStore(arDir);

    const created: Array<{ id: string }> = [];
    const subSent: string[] = [];
    const subEntries: Array<{ turnId: string; timestamp: string; seqStart: number; item: AgentTimelineItem }> = [
      {
        turnId: "turn-biz-warn",
        timestamp: "2026-12-03T00:10:00Z",
        seqStart: 1,
        item: {
          type: "assistant_message",
          text: "引用：“There was a network issue connecting to the server, please try again.”\n⚠ The upstream gateway configuration still requires manual review.",
        },
      },
    ];

    const subSnapshot: HandoffAgentSnapshotLike = {
      id: "sub-biz-1",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/tmp/repo",
      workspaceId: "wks-1",
      title: "[fe] Biz Warn Subagent",
      currentModeId: "full-access",
      lastUsage: { contextWindowUsedTokens: 265_000, contextWindowMaxTokens: 1_000_000 },
      labels: { "paseo.session-role": "subagent" },
    };

    const sharedPaseo: HandoffPaseoServerLike = {
      agents: {
        ref: (id) => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: subSnapshot.lastUsage ?? null,
          current: () => subSnapshot,
          refresh: async () => ({ agent: subSnapshot }),
          commands: async () => ({ commands: [] }),
          timeline: {
            refetch: async () => ({ epoch: "e1", entries: id === "sub-biz-1" ? subEntries : [] }),
            append: async () => ({}),
          },
          send: async (text) => {
            if (id === "sub-biz-1") subSent.push(text);
          },
          archive: async () => ({}),
        }),
        create: async () => {
          const next = { id: `succ-${created.length + 1}` };
          created.push(next);
          return next;
        },
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              const next = { id: `succ-${created.length + 1}` };
              created.push(next);
              return next;
            },
          },
        }),
      },
    };

    const arEngine = new RetryEngine({
      store: arStore,
      getSettings: () => DEFAULT_AUTO_RETRY_SETTINGS,
      probeFn: async () => true,
      jitterFn: () => 0,
    });

    const event = {
      agent: {
        id: "sub-biz-1",
        workspaceId: "wks-1",
        parentAgentId: "parent-syn",
        provider: "antigravity",
        cwd: "/tmp/repo",
        title: "[fe] Biz Warn Subagent",
        background: false,
        metadata: {},
        labels: { "paseo.session-role": "subagent" },
      },
      turnId: "turn-biz-warn",
      outcome: { kind: "completed" as const },
    };

    await Promise.all([
      handleAgentTurnAfter(
        { store: chStore, getSettings: () => DEFAULT_HANDOFF_SETTINGS, env: {}, thresholdEnvFile: null },
        event,
        sharedPaseo,
      ),
      arEngine.handleTurnAfter(event, sharedPaseo as never),
    ]);

    assert.equal(created.length, 1);
    assert.equal(subSent.length, 0);
    assert.equal(await arStore.getChain("sub-biz-1"), null);
    arEngine.dispose();
  });
});
