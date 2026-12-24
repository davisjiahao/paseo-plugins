import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse as parseToml } from "smol-toml";
import { ClaudeClientAdapter } from "../../server/core/adapters/claude";
import { CodexClientAdapter } from "../../server/core/adapters/codex";
import type { NativeTakeoverSettings } from "../../server/core/adapters/native-settings";
import { OpenCodeClientAdapter } from "../../server/core/adapters/opencode";
import { PiClientAdapter } from "../../server/core/adapters/pi";
import type { TakeoverWriteContext } from "../../server/core/adapters/types";
import { PathResolver } from "../../server/core/paths";
import { Redactor } from "../../server/core/redactor";
import type { TargetInspection } from "../../shared/types";

type InspectionWithSettings = TargetInspection & { settings?: NativeTakeoverSettings };
type ContextWithSettings = TakeoverWriteContext & { settings?: NativeTakeoverSettings };

interface IsolatedEnv {
  rootDir: string;
  paths: PathResolver;
  cleanup: () => Promise<void>;
}

async function createIsolatedEnv(extraEnv: Record<string, string> = {}): Promise<IsolatedEnv> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "pcc-six-native-"));
  const homeDir = path.join(rootDir, "home");
  const paseoHome = path.join(homeDir, ".paseo");
  const xdgConfigHome = path.join(homeDir, ".config");
  await Promise.all([
    fs.mkdir(homeDir, { recursive: true }),
    fs.mkdir(paseoHome, { recursive: true }),
    fs.mkdir(xdgConfigHome, { recursive: true }),
  ]);
  const paths = new PathResolver({
    homeDir,
    paseoHome,
    xdgConfigHome,
    env: {
      HOME: homeDir,
      PASEO_HOME: paseoHome,
      XDG_CONFIG_HOME: xdgConfigHome,
      ...extraEnv,
    },
  });
  return {
    rootDir,
    paths,
    cleanup: () => fs.rm(rootDir, { recursive: true, force: true }),
  };
}

function makeCtx(
  rootDir: string,
  settings?: NativeTakeoverSettings,
  overrides: Partial<TakeoverWriteContext> = {},
): ContextWithSettings {
  const gatewayToken = "pcc_test_secret_token_9876543210";
  const redactor = new Redactor();
  redactor.registerSecret(gatewayToken);
  return {
    activePort: 3460,
    gatewayToken,
    gatewayTokenEpoch: 1,
    useEnvRef: false,
    envVarName: "PASEO_CC_GATEWAY_TOKEN",
    redactor,
    fsOptions: {},
    ...overrides,
    ...(settings !== undefined ? { settings } : {}),
  };
}

async function writeText(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

// ==================== 1. Codex CLI ====================

test("Codex: 原生模型/强度/subagent 落盘保留注释与未知节，preview/write/verify/inspect 四致且脱敏", async () => {
  const env = await createIsolatedEnv();
  try {
    const adapter = new CodexClientAdapter(env.paths);
    const configPath = env.paths.codexConfigPath();
    const original = [
      "# 用户手工主注释",
      'model_provider = "openai"',
      'model = "o3" # 旧模型行尾注释',
      'model_reasoning_effort = "low"',
      "",
      "[agents]",
      "# 子 Agent 手工保留注释",
      "max_threads = 6",
      'default_subagent_model = "old-sub"',
      "",
      "[agents.explorer]",
      'description = "保留自定义子角色节"',
      "",
      "[hooks.state]",
      "trusted = true",
      "",
      "[model_providers.custom]",
      'api_key = "sk-unregistered-codex-secret-112233"',
      "",
    ].join("\n");
    await writeText(configPath, original);

    const settings: NativeTakeoverSettings = {
      primaryModel: "pcc/gpt-5.4-codex",
      primaryEffort: "HIGH",
      protocol: "openai_responses",
      roles: {
        subagent: { model: "gpt-5.4-mini", effort: "medium" },
      },
    };
    const ctx = makeCtx(env.rootDir, settings);

    const preview = await adapter.previewTakeover(["providers"], ctx);
    assert.equal(preview.allowed, true);
    if (preview.allowed) {
      assert.equal(preview.warnings, undefined);
      const diff = preview.files[0]!;
      assert.equal(diff.redactedDiff.includes("pcc_test_secret_token_9876543210"), false);
      assert.equal(diff.redactedDiff.includes("sk-unregistered-codex-secret-112233"), false);
      assert.equal(diff.afterRedacted?.includes('model = "gpt-5.4-codex"'), true);
      assert.equal(diff.afterRedacted?.includes('default_subagent_model = "gpt-5.4-mini"'), true);
    }

    await adapter.applyTakeover(["providers"], ctx);
    const afterRaw = await fs.readFile(configPath, "utf8");
    assert.equal(afterRaw.includes("# 用户手工主注释"), true);
    assert.equal(afterRaw.includes("# 旧模型行尾注释"), true);
    assert.equal(afterRaw.includes("# 子 Agent 手工保留注释"), true);
    assert.equal(afterRaw.includes("max_threads = 6"), true);
    assert.equal(afterRaw.includes("[agents.explorer]"), true);
    assert.equal(afterRaw.includes("[hooks.state]"), true);

    const parsed = parseToml(afterRaw) as Record<string, unknown>;
    assert.equal(parsed.model, "gpt-5.4-codex");
    assert.equal(parsed.model_reasoning_effort, "high");
    const agents = parsed.agents as Record<string, unknown>;
    assert.equal(agents.default_subagent_model, "gpt-5.4-mini");
    assert.equal(agents.default_subagent_reasoning_effort, "medium");

    const verifyRes = await adapter.verifyEffectiveConfig(["providers"], 3460, ctx.gatewayToken, ctx);
    assert.deepEqual(verifyRes, { ok: true });

    const inspected = (await adapter.inspect(3460, 1, ctx.gatewayToken)) as InspectionWithSettings;
    assert.equal(inspected.dimensionStatuses.providers, "taken_over");
    assert.deepEqual(inspected.settings, {
      primaryModel: "gpt-5.4-codex",
      primaryEffort: "high",
      protocol: "openai_responses",
      roles: {
        subagent: { model: "gpt-5.4-mini", effort: "medium" },
      },
    });

    // 空串清除 + 未传入字段保持原样
    const clearCtx = makeCtx(env.rootDir, {
      primaryEffort: "",
      roles: { subagent: { model: "", effort: "" } },
    });
    await adapter.applyTakeover(["providers"], clearCtx);
    const afterClear = parseToml(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
    assert.equal(afterClear.model, "gpt-5.4-codex"); // 未传 primaryModel 保留
    assert.equal(afterClear.model_reasoning_effort, undefined);
    const agentsAfterClear = afterClear.agents as Record<string, unknown>;
    assert.equal(agentsAfterClear.max_threads, 6);
    assert.equal(agentsAfterClear.default_subagent_model, undefined);
    assert.equal(agentsAfterClear.default_subagent_reasoning_effort, undefined);
    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers"], 3460, clearCtx.gatewayToken, clearCtx), { ok: true });
  } finally {
    await env.cleanup();
  }
});

test("Codex 负例与边界: compact 不虚构字段并告警，非法档位/协议显式报错，仅 MCP 维度不误改模型", async () => {
  const env = await createIsolatedEnv();
  try {
    const adapter = new CodexClientAdapter(env.paths);
    const configPath = env.paths.codexConfigPath();
    await writeText(configPath, 'model_provider = "openai"\nmodel = "keep-me"\n');

    // 1) roles.compact 不写假键且输出告警
    const compactCtx = makeCtx(env.rootDir, {
      roles: { compact: { model: "gpt-4.1-mini-compact" } },
    });
    const prev = await adapter.previewTakeover(["providers"], compactCtx);
    assert.equal(prev.allowed, true);
    if (prev.allowed) {
      assert.equal(Boolean(prev.warnings?.some((w) => w.includes("roles.compact"))), true);
      assert.equal(prev.files[0]!.afterRedacted?.includes("compact_model"), false);
    }
    await adapter.applyTakeover(["providers"], compactCtx);
    const raw = await fs.readFile(configPath, "utf8");
    assert.equal(raw.includes("compact_model"), false);
    assert.equal(raw.includes('model = "keep-me"'), true);

    // 2) 非法档位（Codex 不支持 max）显式抛错
    await assert.rejects(
      () => adapter.previewTakeover(["providers"], makeCtx(env.rootDir, { primaryEffort: "max" })),
      /INVALID_SETTINGS/,
    );
    // 3) 不支持的协议（openai_chat）显式抛错
    await assert.rejects(
      () => adapter.applyTakeover(["providers"], makeCtx(env.rootDir, { protocol: "openai_chat" })),
      /INVALID_SETTINGS/,
    );
    // 4) 仅接管 mcp 维度不误改顶层 model
    await adapter.applyTakeover(["mcp"], makeCtx(env.rootDir, { primaryModel: "should-not-write" }));
    const mcpParsed = parseToml(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
    assert.equal(mcpParsed.model, "keep-me");
  } finally {
    await env.cleanup();
  }
});

// ==================== 2. Claude Code ====================

test("Claude Code: 主模型/effortLevel/五角色含 subagent.effort 落盘与清除，清理旧 CLAUDE_CODE_EFFORT_LEVEL 覆写", async () => {
  const env = await createIsolatedEnv();
  try {
    const adapter = new ClaudeClientAdapter(env.paths);
    const settingsPath = env.paths.claudeSettingsPath();
    await writeText(
      settingsPath,
      JSON.stringify(
        {
          permissions: { allow: ["Read"] },
          env: {
            CUSTOM_KEEP_VAR: "stay",
            CLAUDE_CODE_EFFORT_LEVEL: "low",
            EXTRA_SECRET_TOKEN: "sk-unregistered-claude-secret-998877",
          },
        },
        null,
        2,
      ),
    );

    const settings: NativeTakeoverSettings = {
      primaryModel: "claude-opus-4-6",
      primaryEffort: "high",
      roles: {
        opus: { model: "claude-opus-4-6" },
        sonnet: { model: "claude-sonnet-4-6" },
        haiku: { model: "claude-haiku-4-5" },
        fable: { model: "claude-fable-4-5" },
        subagent: { model: "claude-sonnet-4-6", effort: "low" },
      },
    };
    const ctx = makeCtx(env.rootDir, settings);

    const preview = await adapter.previewTakeover(["providers"], ctx);
    assert.equal(preview.allowed, true);
    if (preview.allowed) {
      assert.equal(preview.warnings, undefined);
      assert.equal(preview.files[0]!.redactedDiff.includes("sk-unregistered-claude-secret-998877"), false);
      assert.equal(preview.files[0]!.redactedDiff.includes("pcc_test_secret_token_9876543210"), false);
    }

    await adapter.applyTakeover(["providers"], ctx);
    const disk = JSON.parse(await fs.readFile(settingsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(disk.permissions, { allow: ["Read"] });
    assert.equal(disk.model, "claude-opus-4-6");
    assert.equal(disk.effortLevel, "high");
    const envObj = disk.env as Record<string, unknown>;
    assert.equal(envObj.CUSTOM_KEEP_VAR, "stay");
    assert.equal(envObj.CLAUDE_CODE_EFFORT_LEVEL, undefined); // 已清理旧 env 覆写避免掩盖 effortLevel
    assert.equal(envObj.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-4-6");
    assert.equal(envObj.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-4-6");
    assert.equal(envObj.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-4-5");
    assert.equal(envObj.ANTHROPIC_DEFAULT_FABLE_MODEL, "claude-fable-4-5");
    assert.equal(envObj.CLAUDE_CODE_SUBAGENT_MODEL, "claude-sonnet-4-6");
    assert.equal(envObj.CLAUDE_CODE_SUBAGENT_EFFORT, "low");

    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers"], 3460, ctx.gatewayToken, ctx), { ok: true });

    const inspected = (await adapter.inspect(3460, 1, ctx.gatewayToken)) as InspectionWithSettings;
    assert.deepEqual(inspected.settings, {
      primaryModel: "claude-opus-4-6",
      primaryEffort: "high",
      protocol: "anthropic_messages",
      roles: {
        opus: { model: "claude-opus-4-6" },
        sonnet: { model: "claude-sonnet-4-6" },
        haiku: { model: "claude-haiku-4-5" },
        fable: { model: "claude-fable-4-5" },
        subagent: { model: "claude-sonnet-4-6", effort: "low" },
      },
    });

    // 空串清除
    const clearCtx = makeCtx(env.rootDir, {
      primaryModel: "",
      primaryEffort: "",
      roles: { fable: { model: "" }, subagent: { model: "", effort: "" } },
    });
    await adapter.applyTakeover(["providers"], clearCtx);
    const cleared = JSON.parse(await fs.readFile(settingsPath, "utf8")) as Record<string, unknown>;
    assert.equal(cleared.model, undefined);
    assert.equal(cleared.effortLevel, undefined);
    const clearedEnv = cleared.env as Record<string, unknown>;
    assert.equal(clearedEnv.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-4-6"); // 未改动的 opus 保留
    assert.equal(clearedEnv.ANTHROPIC_DEFAULT_FABLE_MODEL, undefined);
    assert.equal(clearedEnv.CLAUDE_CODE_SUBAGENT_MODEL, undefined);
    assert.equal(clearedEnv.CLAUDE_CODE_SUBAGENT_EFFORT, undefined);
    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers"], 3460, clearCtx.gatewayToken, clearCtx), { ok: true });
  } finally {
    await env.cleanup();
  }
});

test("Claude Code 负例与边界: 分档位 effort 不虚构环境变量并告警，非法档位/协议显式报错", async () => {
  const env = await createIsolatedEnv();
  try {
    const adapter = new ClaudeClientAdapter(env.paths);
    const warnCtx = makeCtx(env.rootDir, {
      roles: { opus: { model: "claude-opus-4-6", effort: "max" } },
    });
    const prev = await adapter.previewTakeover(["providers"], warnCtx);
    assert.equal(prev.allowed, true);
    if (prev.allowed) {
      assert.equal(Boolean(prev.warnings?.some((w) => w.includes("opus"))), true);
      assert.equal(prev.files[0]!.afterRedacted?.includes("OPUS_EFFORT"), false);
    }
    await assert.rejects(
      () => adapter.previewTakeover(["providers"], makeCtx(env.rootDir, { primaryEffort: "xhigh" })),
      /INVALID_SETTINGS/,
    );
    await assert.rejects(
      () => adapter.applyTakeover(["providers"], makeCtx(env.rootDir, { protocol: "openai_chat" })),
      /INVALID_SETTINGS/,
    );
  } finally {
    await env.cleanup();
  }
});

// ==================== 3. Pi Agent ====================

test("Pi Agent: 三协议切换（含 anthropic_messages 根路径与 openai_responses）、none<->off 映射与读回四致", async () => {
  const env = await createIsolatedEnv();
  try {
    const adapter = new PiClientAdapter(env.paths);
    const modelsPath = env.paths.piModelsPath();
    const settingsPath = env.paths.piSettingsPath();
    await writeText(settingsPath, JSON.stringify({ theme: "dark", defaultModel: "old-model" }, null, 2));

    // 1) anthropic_messages + primaryEffort="none" (-> "off")
    const anthropicCtx = makeCtx(env.rootDir, {
      primaryModel: "pcc/claude-sonnet-4-6",
      primaryEffort: "none",
      protocol: "anthropic_messages",
    });
    const preview = await adapter.previewTakeover(["providers"], anthropicCtx);
    assert.equal(preview.allowed, true);
    await adapter.applyTakeover(["providers"], anthropicCtx);

    const modelsDisk = JSON.parse(await fs.readFile(modelsPath, "utf8")) as Record<string, unknown>;
    const pccProv = (modelsDisk.providers as Record<string, Record<string, unknown>>).pcc!;
    assert.equal(pccProv.api, "anthropic-messages");
    assert.equal(pccProv.baseUrl, "http://127.0.0.1:3460");

    const settingsDisk = JSON.parse(await fs.readFile(settingsPath, "utf8")) as Record<string, unknown>;
    assert.equal(settingsDisk.theme, "dark"); // 保留手工配置
    assert.equal(settingsDisk.defaultProvider, "pcc");
    assert.equal(settingsDisk.defaultModel, "claude-sonnet-4-6"); // 裸 ID
    assert.equal(settingsDisk.defaultThinkingLevel, "off");

    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers"], 3460, anthropicCtx.gatewayToken, anthropicCtx), { ok: true });
    const inspected = (await adapter.inspect(3460, 1, anthropicCtx.gatewayToken)) as InspectionWithSettings;
    assert.equal(inspected.dimensionStatuses.providers, "taken_over");
    assert.deepEqual(inspected.settings, {
      primaryModel: "claude-sonnet-4-6",
      primaryEffort: "none",
      protocol: "anthropic_messages",
    });
    const probes = await adapter.resolveEffectiveProbes(3460);
    assert.equal(probes.find((p) => p.dimension === "providers")?.token, anthropicCtx.gatewayToken);

    // 2) 切到 openai_responses + xhigh，再空串清除 defaultThinkingLevel
    const respCtx = makeCtx(env.rootDir, { protocol: "openai_responses", primaryEffort: "xhigh" });
    await adapter.applyTakeover(["providers"], respCtx);
    const pccResp = ((JSON.parse(await fs.readFile(modelsPath, "utf8")) as Record<string, unknown>).providers as Record<string, Record<string, unknown>>).pcc!;
    assert.equal(pccResp.api, "openai-responses");
    assert.equal(pccResp.baseUrl, "http://127.0.0.1:3460/v1");
    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers"], 3460, respCtx.gatewayToken, respCtx), { ok: true });

    const clearCtx = makeCtx(env.rootDir, { primaryEffort: "" });
    await adapter.applyTakeover(["providers"], clearCtx);
    const clearedSettings = JSON.parse(await fs.readFile(settingsPath, "utf8")) as Record<string, unknown>;
    assert.equal(clearedSettings.defaultThinkingLevel, undefined);
    assert.equal(clearedSettings.defaultModel, "claude-sonnet-4-6"); // 未改字段保留
    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers"], 3460, clearCtx.gatewayToken, clearCtx), { ok: true });
  } finally {
    await env.cleanup();
  }
});

test("Pi Agent 负例: roles.submodel 不虚构字段并显式告警，非法协议/档位抛错", async () => {
  const env = await createIsolatedEnv();
  try {
    const adapter = new PiClientAdapter(env.paths);
    const subCtx = makeCtx(env.rootDir, { roles: { submodel: { model: "claude-haiku-4-5", effort: "low" } } });
    const prev = await adapter.previewTakeover(["providers"], subCtx);
    assert.equal(prev.allowed, true);
    if (prev.allowed) {
      assert.equal(Boolean(prev.warnings?.some((w) => w.includes("roles.submodel"))), true);
    }
    await adapter.applyTakeover(["providers"], subCtx);
    const settingsDisk = JSON.parse(await fs.readFile(env.paths.piSettingsPath(), "utf8")) as Record<string, unknown>;
    assert.equal("submodel" in settingsDisk, false);
    assert.equal("subagent" in settingsDisk, false);

    await assert.rejects(
      () => adapter.previewTakeover(["providers"], makeCtx(env.rootDir, { protocol: "gemini_native" })),
      /INVALID_SETTINGS/,
    );
    await assert.rejects(
      () => adapter.previewTakeover(["providers"], makeCtx(env.rootDir, { primaryEffort: "ultra" })),
      /INVALID_SETTINGS/,
    );
  } finally {
    await env.cleanup();
  }
});

// ==================== 4. OpenCode ====================

test("OpenCode: 协议 npm 映射、主模型/small_model、variant 与 provider.pcc.models.*.variants 落盘及清除", async () => {
  const env = await createIsolatedEnv();
  try {
    const adapter = new OpenCodeClientAdapter(env.paths);
    const configPath = env.paths.opencodeConfigPath();
    await writeText(
      configPath,
      JSON.stringify(
        {
          theme: "custom",
          provider: {
            pcc: {
              models: {
                "kimi-k3.1-pro-nexus": {
                  name: "Kimi K3.1",
                  variants: { low: { reasoningEffort: "low" } },
                },
              },
            },
          },
        },
        null,
        2,
      ),
    );

    const ctx = makeCtx(env.rootDir, {
      primaryModel: "kimi-k3.1-pro-nexus",
      primaryEffort: "high",
      protocol: "openai_responses",
      roles: {
        small: { model: "route/fast-compact" },
      },
    });

    const preview = await adapter.previewTakeover(["providers"], ctx);
    assert.equal(preview.allowed, true);
    if (preview.allowed) {
      assert.equal(preview.warnings, undefined);
      assert.equal(preview.files[0]!.redactedDiff.includes("pcc_test_secret_token_9876543210"), false);
    }

    await adapter.applyTakeover(["providers"], ctx);
    const disk = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
    assert.equal(disk.theme, "custom");
    assert.equal(disk.model, "pcc/kimi-k3.1-pro-nexus");
    assert.equal(disk.variant, "high");
    assert.equal(disk.small_model, "pcc/route/fast-compact");
    const pcc = (disk.provider as Record<string, Record<string, unknown>>).pcc!;
    assert.equal(pcc.npm, "@ai-sdk/openai");
    const kimiVariants = ((pcc.models as Record<string, Record<string, unknown>>)["kimi-k3.1-pro-nexus"]!.variants) as Record<string, unknown>;
    assert.deepEqual(kimiVariants.low, { reasoningEffort: "low" }); // 保留原已有 variant
    assert.deepEqual(kimiVariants.high, { reasoningEffort: "high" }); // 新增 high variant

    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers"], 3460, ctx.gatewayToken, ctx), { ok: true });

    const inspected = (await adapter.inspect(3460, 1, ctx.gatewayToken)) as InspectionWithSettings;
    assert.equal(inspected.dimensionStatuses.providers, "taken_over");
    assert.deepEqual(inspected.settings, {
      primaryModel: "kimi-k3.1-pro-nexus",
      primaryEffort: "high",
      protocol: "openai_responses",
      roles: { small: { model: "route/fast-compact" } },
    });

    // 切换 anthropic_messages 并空串清除 variant 与 small_model
    const clearCtx = makeCtx(env.rootDir, {
      protocol: "anthropic_messages",
      primaryEffort: "",
      roles: { small: { model: "" } },
    });
    await adapter.applyTakeover(["providers"], clearCtx);
    const cleared = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
    assert.equal(((cleared.provider as Record<string, Record<string, unknown>>).pcc!).npm, "@ai-sdk/anthropic");
    assert.equal(cleared.model, "pcc/kimi-k3.1-pro-nexus"); // 未改字段保留
    assert.equal(cleared.variant, undefined);
    assert.equal(cleared.small_model, undefined);
    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers"], 3460, clearCtx.gatewayToken, clearCtx), { ok: true });
  } finally {
    await env.cleanup();
  }
});

test("OpenCode 负例与边界: small.effort 仅注册 variants 定义并告警，无 settings 旧逻辑照常且仅 MCP 不改模型", async () => {
  const env = await createIsolatedEnv();
  try {
    const adapter = new OpenCodeClientAdapter(env.paths);
    const configPath = env.paths.opencodeConfigPath();
    await writeText(configPath, JSON.stringify({ model: "openai/gpt-4o", variant: "medium" }, null, 2));

    // 1) 无 settings 保留原自定义模型与 variant
    await adapter.applyTakeover(["providers"], makeCtx(env.rootDir));
    const kept = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
    assert.equal(kept.model, "openai/gpt-4o");
    assert.equal(kept.variant, "medium");

    // 2) small.effort 注册 variants 且显式告警，不虚构 small_model_variant
    const smallCtx = makeCtx(env.rootDir, {
      roles: { small: { model: "route/fast-compact", effort: "low" } },
    });
    const prev = await adapter.previewTakeover(["providers"], smallCtx);
    assert.equal(prev.allowed, true);
    if (prev.allowed) {
      assert.equal(Boolean(prev.warnings?.some((w) => w.includes("small_model"))), true);
      assert.equal(prev.files[0]!.afterRedacted?.includes("small_model_variant"), false);
    }

    // 3) 仅 mcp 维度不改动 model/variant
    await adapter.applyTakeover(["mcp"], makeCtx(env.rootDir, { primaryModel: "should-not-touch" }));
    const afterMcp = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
    assert.equal(afterMcp.model, "openai/gpt-4o");

    // 4) 非法协议抛错
    await assert.rejects(
      () => adapter.previewTakeover(["providers"], makeCtx(env.rootDir, { protocol: "gemini_native" })),
      /INVALID_SETTINGS/,
    );
  } finally {
    await env.cleanup();
  }
});
