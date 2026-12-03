import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import {
  applyQuickPatternRule,
  parseBackoffMsText,
  parsePatternLines,
  saveFormDraft,
  settingsToFormDraft,
  validateAndBuildSettingsFromDraft,
  type SettingsPersistPort,
} from "../client/settings-form-state";
import {
  formatDelayMs,
  getRetryCardStatusMeta,
} from "../client/timeline-card-model";
import {
  DEFAULT_SETTINGS,
  type AutoRetrySettings,
} from "../shared/settings";
import {
  AUTO_RETRY_CARD_KIND,
  AUTO_RETRY_CARD_VERSION,
  autoRetryCardDataSchema,
  type AutoRetryCardStatus,
} from "../shared/timeline";

function createFakePersistPort(
  initial: AutoRetrySettings = DEFAULT_SETTINGS,
  options?: {
    saveResult?: boolean;
    saveError?: string | null;
  },
) {
  let current = initial;
  let revision = "rev-1";
  const saveCalls: Array<{ values: AutoRetrySettings; revision: string }> = [];
  let reloadCalls = 0;

  const port: SettingsPersistPort = {
    get values() {
      return current;
    },
    get revision() {
      return revision;
    },
    get saveError() {
      return options?.saveError ?? null;
    },
    async save(values, rev) {
      saveCalls.push({ values, revision: rev });
      if (options?.saveResult === false) {
        return false;
      }
      current = values;
      revision = `rev-${saveCalls.length + 1}`;
      return true;
    },
    async reload() {
      reloadCalls += 1;
      revision = `rev-reloaded-${reloadCalls}`;
    },
  };

  return {
    port,
    getSaveCalls: () => saveCalls,
    getReloadCalls: () => reloadCalls,
  };
}

function collectTsFiles(dirPath: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dirPath)) {
    const full = path.join(dirPath, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results;
}

describe("AR-001 Slice 2 client form state & validation (RULE-01~08, AC-09)", () => {
  it("serializes and parses settings <-> form draft cleanly", () => {
    const custom: AutoRetrySettings = {
      ...DEFAULT_SETTINGS,
      enabled: false,
      maxRetries: 8,
      backoffMs: [1000, 3000, 10000],
      customMatchPatterns: ["foo.*bar", "baz\\+qux"],
      excludePatterns: ["ignore-me"],
    };
    const draft = settingsToFormDraft(custom);
    assert.equal(draft.enabled, false);
    assert.equal(draft.maxRetriesText, "8");
    assert.equal(draft.backoffMsText, "1000, 3000, 10000");
    assert.equal(draft.customMatchPatternsText, "foo.*bar\nbaz\\+qux");
    assert.equal(draft.excludePatternsText, "ignore-me");

    const parsed = validateAndBuildSettingsFromDraft(draft);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.deepEqual(parsed.settings, custom);
    }
  });

  it("parses backoffMs and pattern lines accurately", () => {
    assert.deepEqual(parseBackoffMsText("2000, 5000, 15000"), {
      ok: true,
      value: [2000, 5000, 15000],
    });
    assert.deepEqual(parseBackoffMsText("   "), {
      ok: true,
      value: [],
    });
    const bad = parseBackoffMsText("2000, abc, 5000");
    assert.equal(bad.ok, false);

    assert.deepEqual(parsePatternLines("  rule1 \n\n  rule2\r\n"), ["rule1", "rule2"]);
  });

  it("rejects invalid regex, out-of-range numbers, empty backoff, and blank prompts without calling save", async () => {
    const baseDraft = settingsToFormDraft(DEFAULT_SETTINGS);
    const invalidDraft = {
      ...baseDraft,
      maxRetriesText: "21",
      backoffMsText: "",
      maxOfflineWaitSecText: "1801",
      probeIntervalSecText: "1",
      autoDetectMaxRetriesText: "0",
      maxRetryAfterSecText: "601",
      customMatchPatternsText: "[unclosed-regex",
      excludePatternsText: "(unclosed-group",
      retryPrompt: "   ",
      toolAwareRetryPrompt: "",
    };

    const fake = createFakePersistPort(DEFAULT_SETTINGS);
    const result = await saveFormDraft(invalidDraft, fake.port);

    assert.equal(result.ok, false);
    if (!result.ok && result.kind === "validation") {
      assert.ok(result.errors.maxRetries);
      assert.ok(result.errors.backoffMs);
      assert.ok(result.errors.maxOfflineWaitSec);
      assert.ok(result.errors.probeIntervalSec);
      assert.ok(result.errors.autoDetectMaxRetries);
      assert.ok(result.errors.maxRetryAfterSec);
      assert.ok(result.errors.customMatchPatterns);
      assert.ok(result.errors.excludePatterns);
      assert.ok(result.errors.retryPrompt);
      assert.ok(result.errors.toolAwareRetryPrompt);
    } else {
      assert.fail("Expected validation failure");
    }

    // 校验失败严禁调用 settings.save，且用户输入草稿对象未被篡改
    assert.equal(fake.getSaveCalls().length, 0);
    assert.equal(invalidDraft.maxRetriesText, "21");
    assert.equal(invalidDraft.customMatchPatternsText, "[unclosed-regex");
    assert.equal(invalidDraft.retryPrompt, "   ");
  });

  it("calls settings.reload on persistence conflict and preserves error info", async () => {
    const fake = createFakePersistPort(DEFAULT_SETTINGS, {
      saveResult: false,
      saveError: "revision conflict",
    });
    const draft = {
      ...settingsToFormDraft(DEFAULT_SETTINGS),
      maxRetriesText: "7",
    };

    const result = await saveFormDraft(draft, fake.port);
    assert.equal(result.ok, false);
    if (!result.ok && result.kind !== "validation") {
      assert.equal(result.error, "revision conflict");
    } else {
      assert.fail("Expected save failure");
    }
    assert.equal(fake.getSaveCalls().length, 1);
    assert.equal(fake.getReloadCalls(), 1);
  });

  it("applies one-click whitelist and blacklist idempotently with sanitization, escaping, truncation, and persistence", async () => {
    const fake = createFakePersistPort(DEFAULT_SETTINGS);
    const rawError =
      "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM Authorization: Bearer secret_jwt_token_999 Cookie: sid=secretCookie; token=abc123 api_key=sk-test-1234567890abcdef (edge-node-1).";

    // 一键加白
    const wl1 = await applyQuickPatternRule(fake.port, "customMatchPatterns", rawError);
    assert.equal(wl1.ok, true);
    if (!wl1.ok) return;
    assert.equal(wl1.added, true);
    assert.equal(fake.getSaveCalls().length, 1);
    assert.equal(wl1.pattern.includes("secret_jwt_token_999"), false);
    assert.equal(wl1.pattern.includes("secretCookie"), false);
    assert.equal(wl1.pattern.includes("abc123"), false);
    assert.equal(wl1.pattern.includes("sk-test-1234567890abcdef"), false);
    assert.ok(wl1.pattern.includes("\\[REDACTED\\]"));
    assert.ok(wl1.pattern.length <= 300);

    // 重复一键加白应幂等去重，不再触发额外 save
    const wl2 = await applyQuickPatternRule(fake.port, "customMatchPatterns", rawError);
    assert.equal(wl2.ok, true);
    if (!wl2.ok) return;
    assert.equal(wl2.added, false);
    assert.equal(fake.getSaveCalls().length, 1);
    assert.equal(fake.port.values.customMatchPatterns.length, 1);

    // 一键加黑（含超长大量正则元字符，验证截断与 <=300 收缩）
    const metaRaw = `${".*+?^${}()|[]\\".repeat(25)} token=rawSecretTokenXYZ`;
    const bl1 = await applyQuickPatternRule(fake.port, "excludePatterns", metaRaw);
    assert.equal(bl1.ok, true);
    if (!bl1.ok) return;
    assert.equal(bl1.added, true);
    assert.equal(bl1.pattern.includes("rawSecretTokenXYZ"), false);
    assert.ok(bl1.pattern.length <= 300);
    assert.doesNotThrow(() => new RegExp(bl1.pattern));
    assert.equal(fake.getSaveCalls().length, 2);

    // 重复一键加黑同样幂等
    const bl2 = await applyQuickPatternRule(fake.port, "excludePatterns", metaRaw);
    assert.equal(bl2.ok, true);
    if (!bl2.ok) return;
    assert.equal(bl2.added, false);
    assert.equal(fake.getSaveCalls().length, 2);

    // P1-S2: 带空格引号凭据经过 applyQuickPatternRule 后仅保留 [REDACTED]
    const quotedRes = await applyQuickPatternRule(fake.port, "excludePatterns", 'fetch failed password="dummy two parts"');
    assert.equal(quotedRes.ok, true);
    if (quotedRes.ok) {
      assert.equal(quotedRes.pattern.includes("dummy two parts"), false);
      assert.ok(quotedRes.pattern.includes('password="\\[REDACTED\\]"'));
    }
  });
});

describe("AR-001 Slice 2 timeline status card & client boundary checks", () => {
  it("validates autoRetryCardDataSchema and maps all 6 RetryStatusCard states", () => {
    const mockColors = {
      surface0: "#000000",
      surface1: "#111111",
      surface2: "#222222",
      border: "#333333",
      foreground: "#ffffff",
      foregroundMuted: "#999999",
      accent: "#3b82f6",
      accentForeground: "#ffffff",
      statusSuccess: "#22c55e",
      statusWarning: "#f59e0b",
      statusDanger: "#ef4444",
    };

    const statuses: AutoRetryCardStatus[] = [
      "Probing",
      "BackingOff",
      "Retrying",
      "ReloadInterrupted",
      "Exhausted",
      "Recovered",
    ];

    assert.equal(AUTO_RETRY_CARD_KIND, "auto-retry-status");
    assert.equal(AUTO_RETRY_CARD_VERSION, 1);

    for (const status of statuses) {
      const payload = {
        chainId: "chain-1",
        agentId: "agent-1",
        status,
        attempt: 2,
        maxRetries: 5,
        autoDetectAttempt: 1,
        autoDetectMaxRetries: 3,
        matchedBy: "auto-detect",
        sanitizedSummary: "HTTP/2 GOAWAY token=[REDACTED]",
        scheduledDelayMs: 5000,
        reason: status === "Exhausted" ? "预算已耗尽" : undefined,
        updatedAt: "2026-12-03T00:00:00.000Z",
      };
      const parsed = autoRetryCardDataSchema.safeParse(payload);
      assert.equal(parsed.success, true, `Expected valid card payload for ${status}`);

      const meta = getRetryCardStatusMeta(status, mockColors);
      assert.ok(meta.label.length > 0);
      assert.ok(meta.color.startsWith("#"));
      assert.ok(meta.icon.length > 0);
    }

    assert.equal(getRetryCardStatusMeta("Probing", mockColors).color, mockColors.statusWarning);
    assert.equal(getRetryCardStatusMeta("BackingOff", mockColors).color, mockColors.statusWarning);
    assert.equal(getRetryCardStatusMeta("Retrying", mockColors).color, mockColors.accent);
    assert.equal(getRetryCardStatusMeta("ReloadInterrupted", mockColors).color, mockColors.statusWarning);
    assert.equal(getRetryCardStatusMeta("Exhausted", mockColors).color, mockColors.statusDanger);
    assert.equal(getRetryCardStatusMeta("Recovered", mockColors).color, mockColors.statusSuccess);

    assert.equal(formatDelayMs(500), "500 ms");
    assert.equal(formatDelayMs(5000), "5 s");
    assert.equal(formatDelayMs(2500), "2.5 s");

    const invalidCard = autoRetryCardDataSchema.safeParse({ status: "UnknownStatus" });
    assert.equal(invalidCard.success, false);
  });

  it("ensures zero node:* or server/ imports in client/ and index.client.tsx", () => {
    const pluginRoot = path.resolve(import.meta.dirname, "..");
    const clientDir = path.join(pluginRoot, "client");
    const filesToCheck = [
      path.join(pluginRoot, "index.client.tsx"),
      ...collectTsFiles(clientDir),
    ];

    assert.ok(filesToCheck.length >= 4, "Expected index.client.tsx and client/* files");
    for (const filePath of filesToCheck) {
      const content = readFileSync(filePath, "utf8");
      assert.equal(
        /from\s+["']node:|require\(\s*["']node:/.test(content),
        false,
        `Forbidden node:* import in ${filePath}`,
      );
      assert.equal(
        /from\s+["'][^"']*\/server\/|from\s+["']\.\.?\/server|require\(\s*["'][^"']*\/server/.test(content),
        false,
        `Forbidden server/ import in ${filePath}`,
      );
    }
  });

  it("registers settings screen, timeline renderer, command center item, and cleans up on dispose", async () => {
    type LoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
    const moduleAny = Module as unknown as { _load: LoadFn };
    const originalLoad = moduleAny._load;

    moduleAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
      if (request === "react-native") {
        return { Pressable: () => null, Text: () => null, View: () => null };
      }
      if (request === "@getpaseo/plugin/client" || request === "@getpaseo/plugin/client/ui") {
        return {
          useSettings: () => ({ status: "loading" }),
          useRpc: () => async () => ({ entries: [] }),
          useToast: () => ({ show: () => {}, error: () => {} }),
          Icon: () => null,
          Loading: () => null,
          ScrollView: () => null,
          SettingsAction: () => null,
          SettingsCard: () => null,
          SettingsInput: () => null,
          SettingsRow: () => null,
          SettingsSection: () => null,
          SettingsSwitch: () => null,
          TextInput: () => null,
        };
      }
      return originalLoad.apply(this, [request, parent, isMain]);
    };

    try {
      const mod = await import("../index.client");
      const contribute = mod.default as (client: unknown) => () => void;

      const settingsScreens: Array<{ id: string; title: string; icon: string; Component: unknown }> = [];
      const timelineRenderers: Array<{ kind: string; version: number; schema: unknown; Component: unknown }> = [];
      const commandItems: Array<{
        id: string;
        title: string;
        icon: string;
        keywords?: readonly string[];
        context: string;
        onSelect: (ctx: { openSettings: (id: string) => void }) => void;
      }> = [];
      let cleanedCount = 0;

      const cleanup = contribute({
        addSettingsScreen(entry: (typeof settingsScreens)[number]) {
          settingsScreens.push(entry);
          return () => {
            cleanedCount += 1;
          };
        },
        addTimelineRenderer(entry: (typeof timelineRenderers)[number]) {
          timelineRenderers.push(entry);
          return () => {
            cleanedCount += 1;
          };
        },
        addCommandCenterItem(entry: (typeof commandItems)[number]) {
          commandItems.push(entry);
          return () => {
            cleanedCount += 1;
          };
        },
      });

      assert.equal(settingsScreens.length, 1);
      assert.equal(settingsScreens[0]!.id, "auto-retry");
      assert.equal(settingsScreens[0]!.title, "Auto Retry");
      assert.equal(settingsScreens[0]!.icon, "RotateCcw");

      assert.equal(timelineRenderers.length, 1);
      assert.equal(timelineRenderers[0]!.kind, AUTO_RETRY_CARD_KIND);
      assert.equal(timelineRenderers[0]!.version, AUTO_RETRY_CARD_VERSION);
      assert.equal(timelineRenderers[0]!.schema, autoRetryCardDataSchema);

      assert.equal(commandItems.length, 1);
      assert.equal(commandItems[0]!.id, "auto-retry-settings");
      assert.equal(commandItems[0]!.context, "global");
      assert.ok(commandItems[0]!.keywords?.includes("auto-retry"));

      const openedIds: string[] = [];
      commandItems[0]!.onSelect({
        openSettings(id: string) {
          openedIds.push(id);
        },
      });
      assert.deepEqual(openedIds, ["auto-retry"]);

      cleanup();
      assert.equal(cleanedCount, 3);
    } finally {
      moduleAny._load = originalLoad;
    }
  });
});
