import assert from "node:assert/strict"; // 引入 Node 严格断言库
import { execFile } from "node:child_process"; // 引入子进程执行用于实测 bash 启动 AGY 隔离脚本
import fs from "node:fs/promises"; // 引入异步文件系统 API
import path from "node:path"; // 引入路径工具
import test from "node:test"; // 引入 Node 原生测试运行器
import { promisify } from "node:util"; // 引入 promisify 封装 execFile
import { AgyClientAdapter, resolveAgyLaunchCommand } from "../../server/core/adapters/agy"; // 引入 AGY 适配器与权限感知命令解析
import { HermesClientAdapter } from "../../server/core/adapters/hermes"; // 引入 Hermes 多配置档适配器
import type { TakeoverWriteContext } from "../../server/core/adapters/types"; // 引入正式共享写入上下文类型
import { Redactor } from "../../server/core/redactor"; // 引入统一脱敏器
import { FileSnapshotService } from "../../server/core/snapshot-service"; // 引入不可变快照实现类核验快照覆盖与还原
import { GATEWAY_TOKEN_ENV_VAR } from "../../shared/constants"; // 引入网关环境变量名常量
import { PreviewFileDiffSchema } from "../../shared/types"; // 引入预览文件差异 Schema 校验结构合法性
import { createTestSandbox, type TestSandbox } from "./helpers/sandbox"; // 引入强隔离测试沙箱

// 改动原因：新增 Hermes 多配置档/独立 MCP 与 AGY 隔离启动器专项正负例测试；业务背景：覆盖路径防逃逸/软链拦截、YAML 保注释合并、按服务独立 MCP 端点、0600 非可执行 bash 真启动与快照回滚闭环；影响范围：tests/core/six-isolated-adapters.test.ts

const execFileAsync = promisify(execFile);

function makeWriteCtx(
  sandbox: TestSandbox,
  overrides: Partial<TakeoverWriteContext> = {},
): TakeoverWriteContext { // 构造隔离写入上下文（不触碰真实配置）
  const gatewayToken = overrides.gatewayToken ?? "pcc_test_secret_token_9876543210";
  const redactor = overrides.redactor ?? new Redactor();
  redactor.registerSecret(gatewayToken);
  return {
    activePort: 3460,
    gatewayToken,
    gatewayTokenEpoch: 1,
    useEnvRef: false,
    envVarName: GATEWAY_TOKEN_ENV_VAR,
    redactor,
    fsOptions: {
      writableRootGuard: sandbox.writableRootGuard,
      faults: sandbox.faults,
      onWriteEvent: (ev) => sandbox.writeEvents.push(ev),
    },
    ...overrides,
  };
}

test("HERMES-01 · 多配置档隔离、YAML 注释/手工字段保留、辅助角色与思考档位增删及负例拒绝", async () => {
  const sandbox = await createTestSandbox({ runId: "hermes-multi-profile" });
  try {
    const defaultYamlPath = path.join(sandbox.homeDir, ".hermes", "config.yaml");
    const workYamlPath = path.join(sandbox.homeDir, ".hermes", "profiles", "work-default", "config.yaml");
    const researchYamlPath = path.join(sandbox.homeDir, ".hermes", "profiles", "research-deep", "config.yaml");
    await fs.mkdir(path.dirname(workYamlPath), { recursive: true });
    await fs.mkdir(path.dirname(researchYamlPath), { recursive: true });

    await fs.writeFile(
      defaultYamlPath,
      [
        "# 默认 Hermes 顶层注释（必须保留）",
        "model:",
        "  provider: openrouter",
        "  default: default-base-model",
        "database:",
        "  journal_mode: wal",
        "",
      ].join("\n"),
      "utf8",
    );

    const unregisteredSecret = "sk-ant-unregistered-hermes-secret-999999";
    await fs.writeFile(
      workYamlPath,
      [
        "# work-default 头部注释",
        "database:",
        "  journal_mode: wal # 手工内联注释",
        "model:",
        "  provider: magpie",
        "  default: magpie/group/normal",
        "  base_url: http://127.0.0.1:3425/v1",
        `  api_key: ${unregisteredSecret}`,
        "auxiliary:",
        "  vision:",
        "    provider: auto",
        "    model: old-vision",
        "    download_timeout: 45 # 必须保留的手工字段",
        "delegation:",
        "  max_concurrent_children: 8 # 必须保留的子代理手工上限",
        "mcp_servers:",
        "  local-custom-notes:",
        "    command: npx",
        "    args:",
        "      - -y",
        "      - notes-mcp",
        "",
      ].join("\n"),
      "utf8",
    );

    await fs.writeFile(
      researchYamlPath,
      "model:\n  default: o4-pro-codex\nagent:\n  reasoning_effort: xhigh\n",
      "utf8",
    );

    // 1) 按请求新建两个独立 adapter 实例，确认不共享可变路径状态
    const defaultAdapter = new HermesClientAdapter(sandbox.paths);
    const workAdapter = new HermesClientAdapter(sandbox.paths, "work-default");
    assert.deepEqual(defaultAdapter.getManagedFiles(["providers"]), [defaultYamlPath]);
    assert.deepEqual(workAdapter.getManagedFiles(["providers", "mcp"]), [workYamlPath]);

    // 2) inspect 准确识别 Magpie-Managed、多 profile 枚举（key=default 与实际目录名）
    const beforeInspect = await workAdapter.inspect(3460, 1);
    assert.equal(beforeInspect.status, "Magpie-Managed");
    assert.equal(beforeInspect.dimensionStatuses.providers, "magpie_managed");
    assert.equal(beforeInspect.settings?.profile, "work-default");
    assert.equal(beforeInspect.profiles?.default?.primaryModel, "default-base-model");
    assert.equal(beforeInspect.profiles?.["work-default"]?.primaryModel, "magpie/group/normal");
    assert.equal(beforeInspect.profiles?.["research-deep"]?.primaryEffort, "xhigh");

    // 3) 仅 providers 维度预览：必须脱敏网关令牌与未登记明文密钥，且结构通过 PreviewFileDiffSchema
    const ctx = makeWriteCtx(sandbox, {
      settings: {
        profile: "work-default",
        primaryModel: "qwen3-coder-480b",
        primaryEffort: "MEDIUM", // 验证自动规范化为小写 medium
        roles: {
          vision: { model: "gpt-5.3-vision", effort: "low" },
          compact: { model: "route/fast-compact", effort: "minimal" },
          summary: { model: "gemini-3.1-flash", effort: "none" },
          subagent: { model: "deepseek-reasoner-r2", effort: "high" },
        },
      },
    });
    const preview = await workAdapter.previewTakeover(["providers"], ctx);
    assert.equal(preview.allowed, true);
    if (!preview.allowed) throw new Error("unexpected preview deny");
    assert.equal(preview.files.length, 1);
    PreviewFileDiffSchema.parse(preview.files[0]);
    const previewDump = JSON.stringify(preview);
    assert.ok(!previewDump.includes(ctx.gatewayToken), "Hermes 预览严禁泄露 gatewayToken");
    assert.ok(!previewDump.includes(unregisteredSecret), "Hermes 预览严禁泄露配置自带未登记明文密钥");

    // 4) 仅 providers 维度落盘 + 读回校验 + 注释/手工字段/原 MCP 服务保留 + 默认 profile 未被误改
    await workAdapter.applyTakeover(["providers"], ctx);
    const verifyOk = await workAdapter.verifyEffectiveConfig(["providers"], 3460, ctx.gatewayToken, ctx);
    assert.deepEqual(verifyOk, { ok: true });

    const writtenYaml = await fs.readFile(workYamlPath, "utf8");
    assert.ok(writtenYaml.includes("# work-default 头部注释"), "必须保留顶层注释");
    assert.ok(writtenYaml.includes("# 手工内联注释"), "必须保留手工内联注释");
    assert.ok(writtenYaml.includes("download_timeout: 45"), "必须保留 auxiliary.vision 手工字段");
    assert.ok(writtenYaml.includes("max_concurrent_children: 8"), "必须保留 delegation 手工字段");
    assert.ok(writtenYaml.includes("local-custom-notes:"), "providers 单维接管不得触碰手工 MCP 服务");

    const defaultYamlAfter = await fs.readFile(defaultYamlPath, "utf8");
    assert.ok(defaultYamlAfter.includes("default-base-model"), "修改命名 profile 绝不可串改 default profile");

    const afterInspect = await workAdapter.inspect(3460, 1, ctx.gatewayToken);
    assert.equal(afterInspect.dimensionStatuses.providers, "taken_over");
    assert.equal(afterInspect.settings?.primaryModel, "qwen3-coder-480b");
    assert.equal(afterInspect.settings?.primaryEffort, "medium");
    assert.equal(afterInspect.settings?.roles?.vision?.model, "gpt-5.3-vision");
    assert.equal(afterInspect.settings?.roles?.compact?.effort, "minimal");
    assert.equal(afterInspect.settings?.roles?.summary?.model, "gemini-3.1-flash");
    assert.equal(afterInspect.settings?.roles?.subagent?.effort, "high");

    // 5) 空串清除思考档位，且未提及角色保持原样
    const clearCtx = makeWriteCtx(sandbox, {
      gatewayToken: ctx.gatewayToken,
      settings: {
        primaryEffort: "",
        roles: {
          vision: { model: "gpt-5.3-vision", effort: "" },
        },
      },
    });
    await workAdapter.applyTakeover(["providers"], clearCtx);
    assert.deepEqual(await workAdapter.verifyEffectiveConfig(["providers"], 3460, ctx.gatewayToken, clearCtx), { ok: true });
    const clearedInspect = await workAdapter.inspect(3460, 1, ctx.gatewayToken);
    assert.equal(clearedInspect.settings?.primaryEffort, undefined, "空串应清除主思考档位");
    assert.equal(clearedInspect.settings?.roles?.vision?.effort, undefined, "空串应清除角色思考档位");
    assert.equal(clearedInspect.settings?.roles?.subagent?.model, "deepseek-reasoner-r2", "未提交角色必须保持不变");

    // 6) 负例：Hermes 不支持 max 思考档位与未知角色名，必须显性报错
    await assert.rejects(
      () =>
        workAdapter.previewTakeover(
          ["providers"],
          makeWriteCtx(sandbox, { settings: { primaryEffort: "max" } }),
        ),
      /INVALID_EFFORT/,
    );
    await assert.rejects(
      () =>
        workAdapter.previewTakeover(
          ["providers"],
          makeWriteCtx(sandbox, { settings: { roles: { unknownRole: { model: "x" } } } }),
        ),
      /INVALID_HERMES_ROLE/,
    );
  } finally {
    await sandbox.cleanup();
  }
});

test("HERMES-02 · 按服务独立 MCP 维度（encodeURIComponent、保留手工与同名冲突避让、独立快照还原）", async () => {
  const sandbox = await createTestSandbox({ runId: "hermes-independent-mcp" });
  try {
    const cfgPath = path.join(sandbox.homeDir, ".hermes", "config.yaml");
    await fs.mkdir(path.dirname(cfgPath), { recursive: true });
    const initialYaml = [
      "# 手工模型与 MCP 基线",
      "model:",
      "  provider: openrouter",
      "  default: user-manual-model",
      "mcp_servers:",
      "  magpie:",
      "    url: http://127.0.0.1:3425/mcp/hermes",
      "  local-stdio:",
      "    command: npx",
      "    args:",
      "      - -y",
      "      - my-manual-mcp",
      "  team/code graph:",
      "    command: node",
      "    args:",
      "      - manual-collision.js",
      "",
    ].join("\n");
    await fs.writeFile(cfgPath, initialYaml, "utf8");

    const adapter = new HermesClientAdapter(sandbox.paths, "default");
    const snapshots = new FileSnapshotService({
      paths: sandbox.paths,
      clock: sandbox.clock,
      writableRootGuard: sandbox.writableRootGuard,
    });
    const preSnap = await snapshots.create("hermes", adapter.getManagedFiles(["mcp"]), {
      opId: "op-hermes-snap",
      profile: "default",
      kind: "takeover",
      dimensions: ["mcp"],
      port: 3460,
    });

    const ctx = makeWriteCtx(sandbox, {
      mcpServerIds: ["dchat-smartwork", "team/code graph", "loginsight-trace"],
      settings: {
        selectedMcpIds: ["dchat-smartwork", "team/code graph", "not-in-catalog"],
      },
    });

    // 仅 mcp 维度预览：过滤未知服务并给告警
    const prev = await adapter.previewTakeover(["mcp"], ctx);
    assert.equal(prev.allowed, true);
    if (!prev.allowed) throw new Error("unexpected deny");
    assert.ok(prev.warnings?.some((w) => w.includes("not-in-catalog")), "不在真实清单的服务应给出跳过告警");

    // 仅 mcp 维度落盘：不触碰 model，按 encodeURIComponent 写入独立端点，同名手工服务绝不被覆写
    await adapter.applyTakeover(["mcp"], ctx);
    assert.deepEqual(await adapter.verifyEffectiveConfig(["mcp"], 3460, ctx.gatewayToken, ctx), { ok: true });

    const yamlAfter = await fs.readFile(cfgPath, "utf8");
    assert.ok(yamlAfter.includes("default: user-manual-model"), "仅接管 MCP 时不得改动 model 配置");
    assert.ok(yamlAfter.includes("http://127.0.0.1:3460/mcp/hermes/dchat-smartwork"));
    assert.ok(yamlAfter.includes("http://127.0.0.1:3460/mcp/hermes/team%2Fcode%20graph"));
    assert.ok(!yamlAfter.includes("3425"), "必须清除旧 Magpie 3425 MCP 条目");
    assert.ok(yamlAfter.includes("manual-collision.js"), "同名手工 MCP 服务必须保留，不得被 PCC 覆盖");
    assert.ok(yamlAfter.includes("my-manual-mcp"), "其他手工 MCP 服务必须原样保留");

    const inspected = await adapter.inspect(3460, 1, ctx.gatewayToken);
    assert.equal(inspected.dimensionStatuses.mcp, "taken_over");
    assert.equal(inspected.dimensionStatuses.providers, "unmanaged");
    assert.deepEqual(inspected.settings?.selectedMcpIds?.sort(), ["dchat-smartwork", "team/code graph"]);

    const probes = await adapter.resolveEffectiveProbes(3460);
    assert.ok(probes.some((p) => p.dimension === "mcp" && p.endpointPath === "/mcp/hermes/team%2Fcode%20graph" && p.token === ctx.gatewayToken));

    // 取消勾选其中一个服务后，只删被取消的 PCC 项，保留其余 PCC 项与手工服务
    const shrinkCtx = makeWriteCtx(sandbox, {
      gatewayToken: ctx.gatewayToken,
      mcpServerIds: ["dchat-smartwork", "team/code graph"],
      settings: { selectedMcpIds: ["dchat-smartwork"] },
    });
    await adapter.applyTakeover(["mcp"], shrinkCtx);
    assert.deepEqual(await adapter.verifyEffectiveConfig(["mcp"], 3460, ctx.gatewayToken, shrinkCtx), { ok: true });
    const shrunkYaml = await fs.readFile(cfgPath, "utf8");
    assert.ok(!shrunkYaml.includes("/mcp/hermes/team%2Fcode%20graph"));
    assert.ok(shrunkYaml.includes("manual-collision.js"));

    // 空选（selectedMcpIds: []）：仅移除 PCC 托管条目，绝不误删任何手工服务
    const emptyCtx = makeWriteCtx(sandbox, {
      gatewayToken: ctx.gatewayToken,
      mcpServerIds: ["dchat-smartwork", "team/code graph"],
      settings: { selectedMcpIds: [] },
    });
    await adapter.applyTakeover(["mcp"], emptyCtx);
    assert.deepEqual(await adapter.verifyEffectiveConfig(["mcp"], 3460, ctx.gatewayToken, emptyCtx), { ok: true });
    const emptiedYaml = await fs.readFile(cfgPath, "utf8");
    assert.ok(!emptiedYaml.includes("/mcp/hermes/"), "空选应清理全部自有 PCC 端点");
    assert.ok(emptiedYaml.includes("manual-collision.js"), "空选不得误删同名冲突手工服务");
    assert.ok(emptiedYaml.includes("my-manual-mcp"), "空选不得误删其他手工服务");
    const emptiedInspect = await adapter.inspect(3460, 1, ctx.gatewayToken);
    assert.equal(emptiedInspect.dimensionStatuses.mcp, "unmanaged");

    // 快照还原可 100% 恢复至初始文本
    await snapshots.restoreFiles(preSnap.snapshotId, { opId: "op-hermes-restore", isRollback: false });
    assert.equal(await fs.readFile(cfgPath, "utf8"), initialYaml);

    // 新建命名配置档（config.yaml 原不存在）：空选不造空 mcp_servers，隔离不串改 default，快照还原可删新建文件
    const freshPath = path.join(sandbox.homeDir, ".hermes", "profiles", "fresh-new", "config.yaml");
    const freshAdapter = new HermesClientAdapter(sandbox.paths, "fresh-new");
    const freshBefore = await freshAdapter.inspect(3460, 1);
    assert.equal(freshBefore.status, "Missing");
    const freshSnap = await snapshots.create("hermes", freshAdapter.getManagedFiles(["providers", "mcp"]), {
      opId: "op-hermes-fresh-snap",
      profile: "fresh-new",
      kind: "takeover",
      dimensions: ["providers", "mcp"],
      port: 3460,
    });
    const freshEmptyCtx = makeWriteCtx(sandbox, {
      mcpServerIds: ["dchat-smartwork"],
      settings: { profile: "fresh-new", primaryModel: "fresh-model-1", selectedMcpIds: [] },
    });
    await freshAdapter.applyTakeover(["providers", "mcp"], freshEmptyCtx);
    assert.deepEqual(await freshAdapter.verifyEffectiveConfig(["providers", "mcp"], 3460, freshEmptyCtx.gatewayToken, freshEmptyCtx), { ok: true });
    const freshYaml = await fs.readFile(freshPath, "utf8");
    assert.ok(freshYaml.includes("default: fresh-model-1"));
    assert.ok(!freshYaml.includes("mcp_servers:"), "新建配置空选时不应写入多余空 mcp_servers");
    assert.equal(await fs.readFile(cfgPath, "utf8"), initialYaml, "新建命名 profile 不得串改 default 配置");

    // 对新建配置补选单个独立服务，验证正常新增及快照还原删除新建文件
    const freshMcpCtx = makeWriteCtx(sandbox, {
      gatewayToken: freshEmptyCtx.gatewayToken,
      mcpServerIds: ["dchat-smartwork"],
      settings: { profile: "fresh-new", selectedMcpIds: ["dchat-smartwork"] },
    });
    await freshAdapter.applyTakeover(["mcp"], freshMcpCtx);
    assert.deepEqual(await freshAdapter.verifyEffectiveConfig(["mcp"], 3460, freshEmptyCtx.gatewayToken, freshMcpCtx), { ok: true });
    assert.ok((await fs.readFile(freshPath, "utf8")).includes("http://127.0.0.1:3460/mcp/hermes/dchat-smartwork"));

    await snapshots.restoreFiles(freshSnap.snapshotId, { opId: "op-hermes-fresh-restore", isRollback: false });
    await assert.rejects(() => fs.stat(freshPath), /ENOENT/);
  } finally {
    await sandbox.cleanup();
  }
});

test("HERMES-03 · 安全负例：拒绝非法 profile 名、路径穿越与符号链接逃逸", async () => {
  const sandbox = await createTestSandbox({ runId: "hermes-security-guard" });
  try {
    // 1) 非法 profile 名在构造期即拒绝
    for (const badName of ["../escape", "a/b", "a\\b", ".", "..", "-leading", "space name", "dir/sub"]) {
      assert.throws(() => new HermesClientAdapter(sandbox.paths, badName), /INVALID_HERMES_PROFILE/);
    }

    // 2) 符号链接 profile 目录指向沙箱外只读哨兵：inspect/preview/apply/verify 全部阻断且哨兵零变更
    const profilesDir = path.join(sandbox.homeDir, ".hermes", "profiles");
    await fs.mkdir(profilesDir, { recursive: true });
    await fs.symlink(sandbox.sentinel.dirPath, path.join(profilesDir, "evil-dir"));

    const evilDirAdapter = new HermesClientAdapter(sandbox.paths, "evil-dir");
    const evilInspect = await evilDirAdapter.inspect(3460, 1);
    assert.equal(evilInspect.status, "ParseError");
    assert.ok(evilInspect.parseErrors.some((e) => e.message.includes("SYMLINK_BLOCKED")));

    const evilPreview = await evilDirAdapter.previewTakeover(["providers"], makeWriteCtx(sandbox));
    assert.equal(evilPreview.allowed, false);
    if (!evilPreview.allowed) assert.equal(evilPreview.code, "PARSE_ERROR");

    await assert.rejects(() => evilDirAdapter.applyTakeover(["providers"], makeWriteCtx(sandbox)), /SYMLINK_BLOCKED/);
    const evilVerify = await evilDirAdapter.verifyEffectiveConfig(["providers"], 3460);
    assert.equal(evilVerify.ok, false);

    // 3) 真实目录内 config.yaml 本身是符号链接：同样阻断，且安全枚举跳过该 profile
    const linkFileProfileDir = path.join(profilesDir, "evil-file");
    await fs.mkdir(linkFileProfileDir, { recursive: true });
    await fs.symlink(sandbox.sentinel.filePath, path.join(linkFileProfileDir, "config.yaml"));

    const evilFileAdapter = new HermesClientAdapter(sandbox.paths, "evil-file");
    await assert.rejects(() => evilFileAdapter.applyTakeover(["mcp"], makeWriteCtx(sandbox)), /SYMLINK_BLOCKED/);

    const defaultInspect = await new HermesClientAdapter(sandbox.paths).inspect(3460, 1);
    assert.equal(defaultInspect.profiles?.["evil-dir"], undefined, "profile 枚举必须跳过符号链接目录");
    assert.equal(defaultInspect.profiles?.["evil-file"], undefined, "profile 枚举必须跳过符号链接 config.yaml");

    await sandbox.sentinel.verifyUnchanged();
  } finally {
    await sandbox.cleanup();
  }
});

test("AGY-01 · 保留现有 MCP + providers 隔离启动器真执行（0600 走 bash、零凭据入参/预览、不污染原生登录与终端）", async () => {
  const sandbox = await createTestSandbox({ runId: "agy-isolated-launcher" });
  try {
    // 准备原生 ~/.gemini/antigravity-cli/settings.json（模拟原生 Google 登录态）与 mcp_config.json
    const nativeAgySettingsPath = path.join(sandbox.homeDir, ".gemini", "antigravity-cli", "settings.json");
    await fs.mkdir(path.dirname(nativeAgySettingsPath), { recursive: true });
    const nativeSettingsRaw = `${JSON.stringify({ authMode: "oauth-personal", account: "user@example.com" }, null, 2)}\n`;
    await fs.writeFile(nativeAgySettingsPath, nativeSettingsRaw, "utf8");

    const mcpPath = sandbox.paths.agyMcpConfigPath();
    await fs.mkdir(path.dirname(mcpPath), { recursive: true });
    await fs.writeFile(
      mcpPath,
      `${JSON.stringify({
        mcpServers: {
          local3425: { serverUrl: "http://127.0.0.1:3425/mcp/agy" },
          magpie: { url: "https://remote-magpie.example.com/mcp" },
        },
      }, null, 2)}\n`,
      "utf8",
    );

    const adapter = new AgyClientAdapter(sandbox.paths);
    const providerFiles = adapter.getManagedFiles(["providers"]);
    const mcpFiles = adapter.getManagedFiles(["mcp"]);
    assert.equal(mcpFiles.length, 1);
    assert.equal(mcpFiles[0], mcpPath);
    assert.ok(providerFiles.every((p) => p.startsWith(path.join(sandbox.homeDir, ".paseo", "agy-profiles", "pcc-work"))));

    // 1) 拍摄双维度快照，验证快照覆盖全部隔离文件与 MCP 文件
    const snapshots = new FileSnapshotService({
      paths: sandbox.paths,
      clock: sandbox.clock,
      writableRootGuard: sandbox.writableRootGuard,
    });
    const preSnap = await snapshots.create("agy", adapter.getManagedFiles(["providers", "mcp"]), {
      opId: "op-agy-snap",
      kind: "takeover",
      dimensions: ["providers", "mcp"],
      port: 3460,
    });

    const ctx = makeWriteCtx(sandbox, {
      useEnvRef: false,
      settings: {
        isolatedLaunch: true,
        primaryModel: "gemini-3.1-pro",
        primaryEffort: "high",
      },
    });

    // 2) 写前预览：全量脱敏（零 gatewayToken 明文），且所有文件 diff 通过 Schema
    const preview = await adapter.previewTakeover(["providers", "mcp"], ctx);
    assert.equal(preview.allowed, true);
    if (!preview.allowed) throw new Error("unexpected agy preview deny");
    assert.equal(preview.files.length, 5);
    for (const f of preview.files) PreviewFileDiffSchema.parse(f);
    assert.ok(!JSON.stringify(preview).includes(ctx.gatewayToken), "AGY 预览严禁泄露 gatewayToken");

    // 3) 落盘 + 强语义读回校验 + 原生 Google 登录配置零变更
    await adapter.applyTakeover(["providers", "mcp"], ctx);
    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers", "mcp"], 3460, ctx.gatewayToken, ctx), { ok: true });
    assert.equal(await fs.readFile(nativeAgySettingsPath, "utf8"), nativeSettingsRaw, "严禁修改原生 ~/.gemini 登录态");

    // 验证既有 MCP 逻辑完整保留：删本地 3425，留远端同名 magpie，写 inline pcc
    const mcpAfter = JSON.parse(await fs.readFile(mcpPath, "utf8")) as { mcpServers: Record<string, { url?: string }> };
    assert.equal(mcpAfter.mcpServers.local3425, undefined);
    assert.equal(mcpAfter.mcpServers.magpie?.url, "https://remote-magpie.example.com/mcp");
    assert.equal(mcpAfter.mcpServers.pcc?.url, "http://127.0.0.1:3460/mcp/agy");

    // 4) 启动器文件权限为 0600（无可执行位），按权限自动选 bash 命令，且脚本正文零明文密钥、不覆盖无关 OPENAI/ANTHROPIC 变量
    const launcherPath = path.join(sandbox.homeDir, ".paseo", "agy-profiles", "pcc-work", "agy-pcc");
    const launcherText = await fs.readFile(launcherPath, "utf8");
    assert.ok(!launcherText.includes(ctx.gatewayToken), "启动脚本本身不得包含明文令牌");
    assert.ok(!launcherText.includes("--profile"), "本机 agy 1.6.4 无 --profile，脚本不得出现 --profile");
    assert.ok(!/(?:OPENAI_API_KEY|OPENAI_BASE_URL|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL)=/.test(launcherText), "启动脚本不得覆盖无关 OPENAI/ANTHROPIC 变量");
    assert.equal(await resolveAgyLaunchCommand(launcherPath), 'bash "$HOME/.paseo/agy-profiles/pcc-work/agy-pcc"');

    // 5) 真实通过 bash 运行 0600 启动脚本（注入沙箱内假 agy 可执行桩，核实仅注入 Gemini 官方变量、不覆盖父环境 OPENAI/ANTHROPIC 且 argv 零凭据）
    const stubBinPath = path.join(sandbox.tmpDir, "fake-agy.sh");
    await fs.writeFile(
      stubBinPath,
      [
        "#!/usr/bin/env bash",
        'printf "ARGS=%s\\n" "$*"',
        'printf "GEMINI_API_KEY=%s\\n" "${GEMINI_API_KEY:-}"',
        'printf "GOOGLE_GEMINI_BASE_URL=%s\\n" "${GOOGLE_GEMINI_BASE_URL:-}"',
        'printf "OPENAI_API_KEY=%s\\n" "${OPENAI_API_KEY:-}"',
        'printf "OPENAI_BASE_URL=%s\\n" "${OPENAI_BASE_URL:-}"',
        'printf "ANTHROPIC_AUTH_TOKEN=%s\\n" "${ANTHROPIC_AUTH_TOKEN:-}"',
        'printf "ANTHROPIC_BASE_URL=%s\\n" "${ANTHROPIC_BASE_URL:-}"',
      ].join("\n") + "\n",
      { mode: 0o700 },
    );

    const { stdout } = await execFileAsync("bash", [launcherPath, "--print", "hello"], {
      env: {
        ...sandbox.env,
        AGY_BIN: stubBinPath,
        OPENAI_API_KEY: "user-real-openai-key",
        OPENAI_BASE_URL: "https://user-openai.example.com/v1",
        ANTHROPIC_AUTH_TOKEN: "user-real-anthropic-token",
        ANTHROPIC_BASE_URL: "https://user-anthropic.example.com",
      },
    });
    const settingsPath = path.join(sandbox.homeDir, ".paseo", "agy-profiles", "pcc-work", "settings.json");
    assert.ok(stdout.includes(`ARGS=--settings ${settingsPath} --model gemini-3.1-pro --effort high --print hello`));
    assert.ok(!stdout.split("\n")[0]!.includes(ctx.gatewayToken), "CLI 参数严禁携带任何凭据");
    assert.ok(stdout.includes(`GEMINI_API_KEY=${ctx.gatewayToken}`), "子进程应注入 Gemini 官方 GEMINI_API_KEY");
    assert.ok(stdout.includes("GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:3460"), "子进程应注入 Gemini 官方 GOOGLE_GEMINI_BASE_URL");
    assert.ok(stdout.includes("OPENAI_API_KEY=user-real-openai-key"), "不得覆盖无关 OPENAI_API_KEY");
    assert.ok(stdout.includes("OPENAI_BASE_URL=https://user-openai.example.com/v1"), "不得覆盖无关 OPENAI_BASE_URL");
    assert.ok(stdout.includes("ANTHROPIC_AUTH_TOKEN=user-real-anthropic-token"), "不得覆盖无关 ANTHROPIC_AUTH_TOKEN");
    assert.ok(stdout.includes("ANTHROPIC_BASE_URL=https://user-anthropic.example.com"), "不得覆盖无关 ANTHROPIC_BASE_URL");
    assert.ok(!launcherText.includes("PCC_AGY_"));
    assert.deepEqual(JSON.parse(await fs.readFile(settingsPath, "utf8")), { modelProvider: "gemini", model: "gemini-3.1-pro" });

    // 确认 inspect 报告双维 TakenOver 及正确设置回读
    const inspected = await adapter.inspect(3460, 1, ctx.gatewayToken);
    assert.equal(inspected.status, "TakenOver");
    assert.equal(inspected.dimensionStatuses.providers, "taken_over");
    assert.equal(inspected.dimensionStatuses.mcp, "taken_over");
    assert.equal(inspected.settings?.isolatedLaunch, true);
    assert.equal(inspected.settings?.primaryModel, "gemini-3.1-pro");
    assert.equal(inspected.settings?.primaryEffort, "high");
    assert.ok(inspected.notes.some((n) => n.includes('bash "$HOME/.paseo/agy-profiles/pcc-work/agy-pcc"')));

    // 确认 chmod +x 后权限感知命令切为直连路径
    await fs.chmod(launcherPath, 0o700);
    assert.equal(await resolveAgyLaunchCommand(launcherPath), '"$HOME/.paseo/agy-profiles/pcc-work/agy-pcc"');

    // 6) 关闭独立启动（isolatedLaunch: false）：保留模型与档位，不再注入 PCC 环境变量或 --settings，且清空局部令牌文件
    const disableCtx = makeWriteCtx(sandbox, {
      gatewayToken: ctx.gatewayToken,
      settings: { isolatedLaunch: false },
    });
    await adapter.applyTakeover(["providers"], disableCtx);
    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers"], 3460, ctx.gatewayToken, disableCtx), { ok: true });
    const disabledInspect = await adapter.inspect(3460, 1, ctx.gatewayToken);
    assert.equal(disabledInspect.dimensionStatuses.providers, "unmanaged");
    assert.equal(disabledInspect.settings?.isolatedLaunch, false);
    assert.equal(disabledInspect.settings?.primaryModel, "gemini-3.1-pro", "关闭独立启动应保留已选模型供下次启用");
    const { stdout: nativeOut } = await execFileAsync("bash", [launcherPath, "--print", "native-check"], {
      env: { ...sandbox.env, AGY_BIN: stubBinPath },
    });
    assert.ok(nativeOut.includes("ARGS=--print native-check"));
    assert.ok(nativeOut.includes("GEMINI_API_KEY=\n"), "关闭态不得注入网关凭据");
    assert.ok(nativeOut.includes("GOOGLE_GEMINI_BASE_URL=\n"), "关闭态不得注入网关地址");

    // 7) 快照还原：删除新建的隔离启动器文件并还原 mcp_config.json
    await snapshots.restoreFiles(preSnap.snapshotId, { opId: "op-agy-restore", isRollback: false });
    await assert.rejects(() => fs.stat(launcherPath), /ENOENT/);
    const restoredMcp = JSON.parse(await fs.readFile(mcpPath, "utf8")) as { mcpServers: Record<string, unknown> };
    assert.ok(restoredMcp.mcpServers.local3425 !== undefined, "快照还原应完整恢复旧 MCP 配置");
  } finally {
    await sandbox.cleanup();
  }
});

test("AGY-02 · 负例：环境变量模式零明文落盘、无效 effort/role 拒绝、符号链接隔离目录阻断", async () => {
  const sandbox = await createTestSandbox({
    runId: "agy-negative-cases",
    extraEnv: { [GATEWAY_TOKEN_ENV_VAR]: "pcc_env_mode_token_1234567890" },
  });
  try {
    const adapter = new AgyClientAdapter(sandbox.paths);
    const envCtx = makeWriteCtx(sandbox, {
      gatewayToken: "pcc_env_mode_token_1234567890",
      useEnvRef: true,
      settings: { isolatedLaunch: true, primaryModel: "gemini-3.1-pro", primaryEffort: "xhigh" },
    });
    await adapter.applyTakeover(["providers"], envCtx);
    const tokenFile = await fs.readFile(
      path.join(sandbox.homeDir, ".paseo", "agy-profiles", "pcc-work", "gateway.token"),
      "utf8",
    );
    assert.ok(!tokenFile.includes("pcc_env_mode_token_1234567890"), "useEnvRef=true 时绝不落盘明文令牌");
    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers"], 3460, envCtx.gatewayToken, envCtx), { ok: true });

    // 旧版保存的 effort 只迁移到命令行，显式清空时参数和配置一起清除。
    const settingsPath = path.join(sandbox.homeDir, ".paseo", "agy-profiles", "pcc-work", "settings.json");
    await fs.writeFile(settingsPath, JSON.stringify({ modelProvider: "gemini", model: "gemini-3.1-pro", effort: "xhigh" }));
    const cleared = { ...envCtx, settings: { primaryEffort: "" } };
    await adapter.applyTakeover(["providers"], cleared);
    assert.equal(JSON.parse(await fs.readFile(settingsPath, "utf8")).effort, undefined);
    assert.equal((await adapter.inspect(3460, 1, envCtx.gatewayToken)).settings?.primaryEffort, undefined);
    assert.deepEqual(await adapter.verifyEffectiveConfig(["providers"], 3460, envCtx.gatewayToken, cleared), { ok: true });

    // 启动脚本若被外部篡改写入无关 OPENAI/ANTHROPIC 覆盖，verifyEffectiveConfig 必须拒绝
    const launcherPath = path.join(sandbox.homeDir, ".paseo", "agy-profiles", "pcc-work", "agy-pcc");
    const origLauncher = await fs.readFile(launcherPath, "utf8");
    assert.ok(!origLauncher.includes("--effort"));
    await fs.writeFile(launcherPath, `${origLauncher}\n# OPENAI_API_KEY=bad\n`, "utf8");
    const tamperedVerify = await adapter.verifyEffectiveConfig(["providers"], 3460, envCtx.gatewayToken, envCtx);
    assert.equal(tamperedVerify.ok, false);
    assert.ok(!tamperedVerify.ok && tamperedVerify.reason.includes("OPENAI/ANTHROPIC"));
    await fs.writeFile(launcherPath, origLauncher, "utf8");

    // 非法 effort（minimal 不在 agy 1.6.4 --effort 枚举中）与非法角色必须报错
    await assert.rejects(
      () => adapter.previewTakeover(["providers"], makeWriteCtx(sandbox, { settings: { primaryEffort: "minimal" } })),
      /INVALID_EFFORT/,
    );
    for (const role of ["compact", "subagent", "vision"]) {
      await assert.rejects(
        () => adapter.previewTakeover(["providers"], makeWriteCtx(sandbox, { settings: { roles: { [role]: { model: "x" } } } })),
        /INVALID_AGY_ROLE/,
      );
    }

    // 符号链接 pcc-work 目录指向外部哨兵：必须阻断
    const profilesRoot = path.join(sandbox.homeDir, ".paseo", "agy-profiles");
    await fs.rm(path.join(profilesRoot, "pcc-work"), { recursive: true, force: true });
    await fs.symlink(sandbox.sentinel.dirPath, path.join(profilesRoot, "pcc-work"));

    const symInspect = await adapter.inspect(3460, 1);
    assert.equal(symInspect.status, "ParseError");
    assert.ok(symInspect.parseErrors.some((e) => e.message.includes("SYMLINK_BLOCKED")));
    const symPreview = await adapter.previewTakeover(["providers"], makeWriteCtx(sandbox));
    assert.equal(symPreview.allowed, false);
    await assert.rejects(() => adapter.applyTakeover(["providers"], makeWriteCtx(sandbox)), /SYMLINK_BLOCKED/);
    assert.equal((await adapter.verifyEffectiveConfig(["providers"], 3460)).ok, false);
    await sandbox.sentinel.verifyUnchanged();
  } finally {
    await sandbox.cleanup();
  }
});
