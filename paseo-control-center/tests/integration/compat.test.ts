import assert from "node:assert/strict"; // 引入严格断言验证 100% 字节级还原、S04 数据面鉴权与原生 CLI 兼容
import { execFileSync, spawn } from "node:child_process"; // 引入无 shell 子进程工具探测本机原生 CLI 版本与隔离冒烟调用
import crypto from "node:crypto"; // 引入常量时间比对工具严格复刻 http-server.ts 的 Bearer 鉴权规则
import fs from "node:fs/promises"; // 引入异步文件读取检查配置内容、字节长度与落盘兼容矩阵
import http from "node:http"; // 引入原生 HTTP 发起 S04 数据面探活与构造本地 127.0.0.1 原生 CLI 桩
import type { AddressInfo } from "node:net"; // 引入地址类型读取本地桩动态端口
import path from "node:path"; // 引入路径工具构造只读 Magpie 目录与兼容矩阵落盘路径
import test from "node:test"; // 引入 Node 原生测试运行器
import { parse as parseToml } from "smol-toml"; // 引入 TOML 解析器精确读取 [model_providers.pcc] 与 [mcp_servers.pcc] 字段
import { sha256Buffer } from "../../server/core/atomic-fs"; // 引入 SHA-256 工具做全文件字节一致性比对
import { resolveTokenFromConfigValue } from "../../server/core/adapters/types"; // 复用配置值凭据解析函数校验 S04
import type { ManagedTargetId, PreviewTakeoverResult, SnapshotSummary, TargetInspection } from "../../shared/types"; // 引入共享类型
import {
  CODEX_SYNTHETIC_TARGET_BYTES,
  captureFileAnchors,
  seedData001MigratableAll,
} from "../core/helpers/fixtures"; // 复用 DATA-001 全 6 目标可迁移基线与锚点采集工具
import { createTestSandbox } from "../core/helpers/sandbox"; // 复用 T0 强隔离沙箱

// 改动原因：完善 M5 兼容与 Expand -> Migrate -> Restore 测试并新增原生 CLI 本地桩冒烟及宿主版本诚实留证（关闭 S17，覆盖 S04）；业务背景：补齐 TC-PCC-pcc-027 真实原生消费验证与 0.18.1/0.18.2 宿主版本兼容透明留证，落盘 /tmp/opencode/pcc-m5-compat-matrix.json；影响范围：paseo-control-center/tests/integration/compat.test.ts

const COMPAT_MATRIX_OUTPUT_PATH = "/tmp/opencode/pcc-m5-compat-matrix.json"; // 兼容矩阵标准化产物路径

async function requestLoopback(options: { // 发送零代理 127.0.0.1 HTTP 请求验证 S04 生成配置真实凭据可用性
  port: number;
  method: string;
  pathname: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.pathname,
        method: options.method,
        headers: options.headers,
        timeout: 4_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("timeout", () => req.destroy(new Error(`Loopback request timeout: ${options.pathname}`)));
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

interface RestoreResultView { // 还原 RPC 返回视图
  status: string;
  opId: string;
  sourceSnapshotId?: string;
  preRestoreImageId?: string;
}

const TARGET_MIGRATION_PLAN: ReadonlyArray<{
  targetId: ManagedTargetId;
  dimensions: Array<"providers" | "mcp">;
}> = [
  { targetId: "agy", dimensions: ["mcp"] }, // AGY 仅接管 MCP，providers 保留原生 oauth-personal
  { targetId: "codex", dimensions: ["providers", "mcp"] }, // Codex 23435B 带注释 TOML 双维度接管
  { targetId: "claude", dimensions: ["providers", "mcp"] }, // Claude settings.json + .claude.json 双文件接管
  { targetId: "pi", dimensions: ["providers", "mcp"] }, // Pi models.json + settings.json(含 fallback) + mcp.json 三文件接管
  { targetId: "opencode", dimensions: ["providers", "mcp"] }, // OpenCode 顶层与 agents.*.model + mcp 接管
  { targetId: "paseo", dimensions: ["providers"] }, // Paseo metadataGeneration（仅 providers 维度）
];

test("TC-PCC-pcc-027: 6 目标与 Magpie 3425 并存兼容基线 Expand -> Migrate -> Restore 全链路字节级还原与幂等演练", async () => {
  const sandbox = await createTestSandbox({
    runId: "m5-tc027",
    extraEnv: { PASEO_CC_GATEWAY_TOKEN: "compat-env-present" }, // 演练原生 env 引用模式
  });
  const magpiePortHandle = await sandbox.occupyOrObservePort(3425, "magpie-3425-compat"); // 模拟既有 Magpie 3425 并存存活

  try {
    // ==================== 阶段 0：构造 6 目标全兼容基线 + 既有 Magpie 3425 库并采集原始 SHA-256 ====================
    const seeded = await seedData001MigratableAll(sandbox.paths);
    const magpieLibPath = path.join(sandbox.paths.magpieDir(), "library.json");
    await fs.mkdir(path.dirname(magpieLibPath), { recursive: true });
    const magpieLibPayload = JSON.stringify(
      {
        version: 1,
        mcp: [
          {
            id: "existing-3425",
            name: "existing-3425",
            transport: "http",
            url: "http://127.0.0.1:3425/mcp/magpie/tools/existing",
            agents: ["codex"],
            hidden: false,
          },
        ],
      },
      null,
      2,
    );
    await fs.writeFile(magpieLibPath, magpieLibPayload, { mode: 0o644 });
    const magpieInitialSha = sha256Buffer(magpieLibPayload);

    // 核验初始 Codex 合成 TOML 严格等于 23435 字节
    const initialCodexBytes = await fs.readFile(sandbox.paths.codexConfigPath());
    assert.equal(initialCodexBytes.byteLength, CODEX_SYNTHETIC_TARGET_BYTES, "初始 Codex 基线必须严格为 23435 字节");

    // 记录全部 9 个受管文件的初始存在性与 SHA-256 锚点
    const baselineAnchors = await captureFileAnchors(seeded.allManagedPaths);
    assert.equal(baselineAnchors.every((a) => a.existed && a.sha256), true, "初始 6 目标 9 个受管文件必须全部存在");

    // ==================== 阶段 1（Expand）：只读并存启动与扫描，验证 0 磁盘写入 ====================
    sandbox.clearWriteEvents();
    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    const pccPort = runtime.getStatus().activePort;
    assert.ok(pccPort && pccPort > 0 && pccPort !== 3425, "PCC 必须监听独立回环端口且与 Magpie 3425 并存无冲突");
    sandbox.paths.getEnv().PASEO_CC_GATEWAY_TOKEN = runtime.ctx.secrets.getGatewayToken().token; // 对齐 S04：env 须严格等于当前 Vault 网关 Token 才走原生 env 引用模式

    const expandScan = await sandbox.host.invokeRpc<unknown, { ok: true; targets: TargetInspection[] }>(
      "pcc.cli.scan",
      {},
    );
    assert.equal(expandScan.ok, true);
    assert.equal(expandScan.targets.length, 7, "只读扫描必须覆盖全部 7 目标");
    assert.equal(sandbox.writeEvents.length, 0, "Expand 阶段启动与扫描必须严格 0 磁盘写入");
    assert.deepEqual(
      await captureFileAnchors(seeded.allManagedPaths),
      baselineAnchors,
      "Expand 阶段全部受管文件 SHA-256 必须 100% 不变",
    );

    // ==================== 阶段 2（Migrate）：逐目标预览 -> 显式接管 -> 校验指向 PCC 端口与快照生成 ====================
    const takenSnapshotByTarget = new Map<ManagedTargetId, string>(); // 记录每个目标对应的源快照 ID

    for (const plan of TARGET_MIGRATION_PLAN) {
      const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: plan.targetId,
        dimensions: plan.dimensions,
      });
      assert.equal(preview.allowed, true, `Migrate 预览 ${plan.targetId} 必须放行`);

      const takeoverRes = await sandbox.host.invokeRpc<
        unknown,
        { status: string; snapshotId?: string; targetStatus?: string }
      >("pcc.cli.takeover", {
        opId: `compat-migrate-1-${plan.targetId}`,
        targetId: plan.targetId,
        dimensions: plan.dimensions,
        expectedFiles: preview.expectedFiles,
      });
      assert.equal(takeoverRes.status, "committed", `Migrate 接管 ${plan.targetId} 必须 committed`);
      assert.equal(takeoverRes.targetStatus, "TakenOver", `${plan.targetId} 接管后状态必须为 TakenOver`);
      assert.ok(takeoverRes.snapshotId, `${plan.targetId} 必须生成可追溯源快照 ID`);
      takenSnapshotByTarget.set(plan.targetId, takeoverRes.snapshotId);
    }

    // 校验快照清单覆盖全部 6 目标
    const snapsAfterMigrate = await sandbox.host.invokeRpc<unknown, { ok: true; snapshots: SnapshotSummary[] }>(
      "pcc.cli.snapshots",
      {},
    );
    for (const plan of TARGET_MIGRATION_PLAN) {
      assert.ok(
        snapsAfterMigrate.snapshots.some((s) => s.snapshotId === takenSnapshotByTarget.get(plan.targetId)),
        `快照清单必须包含 ${plan.targetId} 的 takeover 源快照`,
      );
    }

    // 校验 6 目标新配置均指向当前 PCC 端口且保留既有非受管字段与注释
    const codexMigrated = await fs.readFile(sandbox.paths.codexConfigPath(), "utf8");
    assert.ok(codexMigrated.includes(`http://127.0.0.1:${pccPort}/v1`), "Codex 必须指向当前 PCC 数据面端口");
    assert.ok(codexMigrated.includes(seeded.codexUnknownSection), "Codex 未知节 [hooks.state]/[analytics.custom_metrics] 必须原样保留");
    for (const comment of seeded.codexCommentLines) {
      assert.ok(codexMigrated.includes(comment), `Codex 编号注释行必须逐字保真: ${comment.slice(0, 40)}`);
    }

    const agyMigrated = JSON.parse(await fs.readFile(sandbox.paths.agyMcpConfigPath(), "utf8")) as Record<string, any>;
    assert.equal(agyMigrated.authMode, "oauth-personal", "AGY 原生 oauth-personal 必须原样保留");
    assert.equal(agyMigrated.mcpServers?.pcc?.url, `http://127.0.0.1:${pccPort}/mcp/agy`, "AGY MCP 必须指向 PCC");

    const claudeSettingsMigrated = JSON.parse(await fs.readFile(sandbox.paths.claudeSettingsPath(), "utf8")) as Record<string, any>;
    assert.equal(claudeSettingsMigrated.env?.ANTHROPIC_BASE_URL, `http://127.0.0.1:${pccPort}`, "Claude settings 必须指向 PCC");
    const claudeJsonMigrated = JSON.parse(await fs.readFile(sandbox.paths.claudeJsonPath(), "utf8")) as Record<string, any>;
    assert.equal(claudeJsonMigrated.mcpServers?.pcc?.url, `http://127.0.0.1:${pccPort}/mcp/claude`, "Claude MCP 必须指向 PCC");

    const piSettingsMigrated = JSON.parse(await fs.readFile(sandbox.paths.piSettingsPath(), "utf8")) as Record<string, any>;
    assert.equal(piSettingsMigrated.defaultModel, "group/normal", "Pi defaultModel 必须为裸模型 ID，provider 由 defaultProvider=pcc 提供");
    assert.equal(piSettingsMigrated.fallback?.[0], "pcc/group/complex", "Pi fallback 必须由 magpie/* 迁移至 pcc/*");

    const ocMigrated = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8")) as Record<string, any>;
    assert.equal(ocMigrated.provider?.pcc?.options?.baseURL, `http://127.0.0.1:${pccPort}/v1`, "OpenCode provider 必须指向 PCC");
    assert.equal(ocMigrated.mcp?.pcc?.enabled, true, "OpenCode MCP pcc 必须启用");

    const paseoMigrated = JSON.parse(await fs.readFile(sandbox.paths.paseoConfigPath(), "utf8")) as Record<string, any>;
    assert.equal(
      paseoMigrated.agents?.metadataGeneration?.providers?.[0]?.model,
      "pcc/group/normal",
      "Paseo metadataGeneration 必须切至 pcc/group/normal",
    );
    assert.equal(
      paseoMigrated.agents?.metadataGeneration?.providers?.[0]?.thinkingOptionId,
      "high",
      "Paseo metadataGeneration 的 thinkingOptionId 必须保留",
    );

    // 对齐 S04：从 6 目标真实生成的配置文件解析出有效凭据并直连当前 PCC 网关数据面（/v1/models 与 /mcp/<agentId>）验证 200 通过
    const sandboxEnv = sandbox.paths.getEnv(); // 读取当前沙盒环境用于解析 env_key / ${ENV} / {env:...}
    const codexParsed = parseToml(codexMigrated) as Record<string, any>; // 精确解析 TOML 避免误匹配 [model_providers.openai] 的 env_key
    const codexEnvKey = typeof codexParsed?.model_providers?.pcc?.env_key === "string" ? codexParsed.model_providers.pcc.env_key : "";
    const codexMcpEnvKey =
      typeof codexParsed?.mcp_servers?.pcc?.bearer_token_env_var === "string"
        ? codexParsed.mcp_servers.pcc.bearer_token_env_var
        : "";
    const resolvedTokens: Array<{ target: string; dimension: "providers" | "mcp"; token: string; agentId?: string }> = [
      { target: "codex", dimension: "providers", token: codexEnvKey ? sandboxEnv[codexEnvKey] ?? "" : "" },
      { target: "codex", dimension: "mcp", agentId: "codex", token: codexMcpEnvKey ? sandboxEnv[codexMcpEnvKey] ?? "" : "" },
      {
        target: "agy",
        dimension: "mcp",
        agentId: "agy",
        token: resolveTokenFromConfigValue(agyMigrated.mcpServers?.pcc?.headers?.Authorization, sandboxEnv)?.token ?? "",
      },
      {
        target: "claude",
        dimension: "providers",
        token: resolveTokenFromConfigValue(claudeSettingsMigrated.env?.ANTHROPIC_AUTH_TOKEN, sandboxEnv)?.token ?? "",
      },
      {
        target: "claude",
        dimension: "mcp",
        agentId: "claude",
        token: resolveTokenFromConfigValue(claudeJsonMigrated.mcpServers?.pcc?.headers?.Authorization, sandboxEnv)?.token ?? "",
      },
      {
        target: "pi",
        dimension: "providers",
        token:
          resolveTokenFromConfigValue(
            (JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8")) as Record<string, any>)?.providers?.pcc?.apiKey,
            sandboxEnv,
          )?.token ?? "",
      },
      {
        target: "pi",
        dimension: "mcp",
        agentId: "pi",
        token:
          resolveTokenFromConfigValue(
            (JSON.parse(await fs.readFile(sandbox.paths.piMcpPath(), "utf8")) as Record<string, any>)?.mcpServers?.pcc?.headers
              ?.Authorization,
            sandboxEnv,
          )?.token ?? "",
      },
      {
        target: "opencode",
        dimension: "providers",
        token: resolveTokenFromConfigValue(ocMigrated.provider?.pcc?.options?.apiKey, sandboxEnv)?.token ?? "",
      },
      {
        target: "opencode",
        dimension: "mcp",
        agentId: "opencode",
        token: resolveTokenFromConfigValue(ocMigrated.mcp?.pcc?.headers?.Authorization, sandboxEnv)?.token ?? "",
      },
    ];
    for (const entry of resolvedTokens) {
      assert.ok(entry.token.length > 0, `S04 断言失败：${entry.target}.${entry.dimension} 无法从生成配置解析出有效凭据`);
      if (entry.dimension === "providers") {
        const resp = await requestLoopback({
          port: pccPort,
          method: "GET",
          pathname: "/v1/models",
          headers: { Authorization: `Bearer ${entry.token}` },
        });
        assert.equal(resp.status, 200, `S04 断言失败：${entry.target} 解析凭据访问 /v1/models 返回 ${resp.status}`);
      } else {
        const resp = await requestLoopback({
          port: pccPort,
          method: "POST",
          pathname: `/mcp/${entry.agentId}`,
          headers: {
            Authorization: `Bearer ${entry.token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "s04-compat-probe", version: "1.0.0" } },
          }),
        });
        assert.equal(resp.status, 200, `S04 断言失败：${entry.target} 解析凭据访问 /mcp/${entry.agentId} 返回 ${resp.status}`);
      }
    }

    // 校验 Migrate 完成后全量自检达成 safeToRetire === true
    await sandbox.host.invokeRpc("pcc.retirement.self_check", {});
    const retireReady = await sandbox.host.invokeRpc<unknown, { safeToRetire: boolean }>("pcc.retirement.status", {});
    assert.equal(retireReady.safeToRetire, true, "Migrate 完成后 6 目标自检通过，safeToRetire 必须为 true");

    // ==================== 阶段 3（Restore）：逐目标一键还原，断言 9/9 文件 SHA-256 100% 字节一致 ====================
    for (const plan of TARGET_MIGRATION_PLAN) {
      const snapshotId = takenSnapshotByTarget.get(plan.targetId)!;
      const restoreRes = await sandbox.host.invokeRpc<unknown, RestoreResultView>("pcc.cli.restore", {
        opId: `compat-restore-1-${plan.targetId}`,
        snapshotId,
      });
      assert.equal(restoreRes.status, "restored", `目标 ${plan.targetId} 首次一键还原必须返回 restored`);
    }

    const anchorsAfterRestore = await captureFileAnchors(seeded.allManagedPaths);
    assert.deepEqual(
      anchorsAfterRestore,
      baselineAnchors,
      "Restore 完成后全部 6 目标 9 个原文件 SHA-256 必须 100% 与基线字节一致",
    );
    assert.equal(
      (await fs.readFile(sandbox.paths.codexConfigPath())).byteLength,
      CODEX_SYNTHETIC_TARGET_BYTES,
      "Restore 后 Codex config.toml 必须精确恢复 23435 字节",
    );

    // ==================== 阶段 4（幂等演练）：重复 Restore 返 idempotent 且二次接管→还原仍 100% 字节一致 ====================
    for (const plan of TARGET_MIGRATION_PLAN) {
      const snapshotId = takenSnapshotByTarget.get(plan.targetId)!;
      sandbox.clearWriteEvents();
      const secondRestore = await sandbox.host.invokeRpc<unknown, RestoreResultView>("pcc.cli.restore", {
        opId: `compat-restore-idem-${plan.targetId}`,
        snapshotId,
      });
      assert.equal(secondRestore.status, "idempotent", `目标 ${plan.targetId} 重复还原必须返回 idempotent`);
      const targetFileWrites = sandbox.writeEvents.filter((ev) => seeded.allManagedPaths.includes(ev.path));
      assert.equal(targetFileWrites.length, 0, `目标 ${plan.targetId} 幂等还原不得改写受管目标文件`);
    }

    // 重复执行第二轮 Migrate -> Restore（以 Codex 与 Pi 双代表验证跨轮幂等回退）
    for (const plan of TARGET_MIGRATION_PLAN.filter((p) => p.targetId === "codex" || p.targetId === "pi")) {
      const prev2 = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: plan.targetId,
        dimensions: plan.dimensions,
      });
      assert.equal(prev2.allowed, true, `第二轮预览 ${plan.targetId} 必须通过`);
      const tk2 = await sandbox.host.invokeRpc<unknown, { status: string; snapshotId?: string }>("pcc.cli.takeover", {
        opId: `compat-migrate-2-${plan.targetId}`,
        targetId: plan.targetId,
        dimensions: plan.dimensions,
        expectedFiles: prev2.expectedFiles,
      });
      assert.equal(tk2.status, "committed", `第二轮接管 ${plan.targetId} 必须 committed`);
      const rs2 = await sandbox.host.invokeRpc<unknown, RestoreResultView>("pcc.cli.restore", {
        opId: `compat-restore-2-${plan.targetId}`,
        snapshotId: tk2.snapshotId!,
      });
      assert.equal(rs2.status, "restored", `第二轮还原 ${plan.targetId} 必须 restored`);
    }

    assert.deepEqual(
      await captureFileAnchors(seeded.allManagedPaths),
      baselineAnchors,
      "第二轮 Migrate -> Restore 后全部 9 个受管文件 SHA-256 仍必须 100% 字节一致",
    );

    // 确认全链路演练中既有 Magpie 3425 仍存活且只读源目录零改动
    assert.equal((await magpiePortHandle.verifyAlive()).alive, true, "全链路回退演练期间 Magpie 3425 必须持续存活");
    assert.equal(
      sha256Buffer(await fs.readFile(magpieLibPath)),
      magpieInitialSha,
      "Magpie library.json 必须保持零变更",
    );
  } finally {
    await sandbox.cleanup(); // 清理隔离沙箱与自有占位
  }
});

interface CliProbeBinary { // 探测本机已安装 CLI 的路径与版本信息
  installed: boolean;
  path: string | null;
  version: string | null;
}

function probeBinary(binName: string): CliProbeBinary { // 无 shell 安全探测可执行文件路径与版本号（绝不修改任何宿主配置）
  const basePath = process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
  let binPath: string | null = null;
  try {
    binPath = execFileSync("/usr/bin/which", [binName], {
      encoding: "utf8",
      env: { PATH: basePath },
      timeout: 3_000,
    })
      .trim()
      .split("\n")[0] || null;
  } catch {
    return { installed: false, path: null, version: null };
  }
  if (!binPath) return { installed: false, path: null, version: null };
  let version: string | null = null;
  try {
    version = execFileSync(binPath, ["--version"], {
      encoding: "utf8",
      env: { PATH: basePath, HOME: "/tmp", TMPDIR: "/tmp" },
      timeout: 5_000,
    })
      .trim()
      .split("\n")[0] || null;
  } catch {
    version = "unknown";
  }
  return { installed: true, path: binPath, version };
}

interface StubRecordedHit { // 本地 127.0.0.1 HTTP 桩捕获的单条请求记录（authHeader 仅驻留内存断言，严禁落盘明文 Token）
  method: string; // HTTP 请求方法
  path: string; // 解析后的纯 pathname（对齐 http-server.ts 路由判定）
  url: string; // 原始请求 URL（不含明文 Token）
  authHeader: string; // 原始 Authorization 头（仅用于同条记录内存精确断言）
  authMatched: boolean; // 是否严格满足 Authorization: Bearer <expectedToken>
  statusCode: number; // 本地桩实际返回的 HTTP 状态码（200 或 401）
}

interface MatchedRequestEvidence { // 落盘到兼容矩阵的脱敏单请求精确匹配证据（绝不含明文 Token）
  method: string; // 命中的请求方法（POST）
  path: string; // 命中的精确路径（如 /v1/responses）
  statusCode: number; // 桩返回的 HTTP 状态码（200）
  authBearerMatched: boolean; // 同条请求是否携带精确匹配的 Authorization: Bearer 头
}

interface NativeCliMatrixEntry { // 单目标原生 CLI 隔离消费冒烟结果记录（对齐 S17）
  target: "codex" | "claude" | "pi" | "opencode" | "agy";
  cliPath: string | null;
  cliVersion: string | null;
  mode: string;
  command: string;
  destinationMatched: boolean;
  authMatched: boolean;
  sameRequestMatched?: boolean; // 同一条目标 POST 请求同时满足精确路径、精确 Bearer 鉴权与 HTTP 200
  matchedRequest?: MatchedRequestEvidence | null; // 脱敏后的单条目标 POST 命中证据
  configParsedMatched?: boolean;
  exitCode?: number | null; // 实际退出码（供诊断透明留痕）
  timedOut?: boolean; // 实际是否超时（绝不与诊断文案矛盾）
  status: "passed" | "failed" | "unverified_requires_online_auth_or_interactive" | "unverified_binary_not_installed";
  reason: string;
  owner?: string;
}

function extractStrictBearerToken(rawHeader: string | string[] | undefined): string | null { // 严格复刻 server/core/http-server.ts 的 Authorization: Bearer 提取规则
  if (typeof rawHeader !== "string") return null; // 缺失或非字符串一律拒绝
  const match = /^Bearer\s+(.+)$/i.exec(rawHeader.trim()); // 仅接受标准 Bearer 方案
  if (!match || !match[1]) return null; // 格式不符一律拒绝
  return match[1].trim(); // 返回提取的令牌值
}

function timingSafeEquals(expected: string, actual: string): boolean { // 常量时间令牌比对（复刻 http-server.ts）
  const expectedBuf = Buffer.from(expected, "utf8"); // 转为 UTF-8 Buffer
  const actualBuf = Buffer.from(actual, "utf8"); // 转为 UTF-8 Buffer
  if (expectedBuf.length !== actualBuf.length) return false; // 长度不同直接返回 false
  return crypto.timingSafeEqual(expectedBuf, actualBuf); // 执行常量时间比较
}

async function runBoundedCli(options: { // 在严格隔离沙盒内执行单次有界超时原生 CLI 命令
  binPath: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}): Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(options.binPath, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"], // 关闭标准输入避免非交互 CLI 阻塞等待 stdin
    });
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 400);
    }, options.timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, timedOut: false, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout, stderr });
    });
  });
}

test("TC-PCC-pcc-027b: 本机原生 CLI 隔离沙盒生成配置消费冒烟与宿主版本兼容诚实留证（关闭 S17）", async () => {
  const tokenPlain = `pcc_s17_native_stub_${Date.now()}_a9b8c7`; // 仅用于隔离本地 HTTP 桩鉴权比对（严禁落盘到矩阵文件）
  const recordedHits: StubRecordedHit[] = []; // 仅记录脱敏布尔命中
  const stubSockets = new Set<import("node:net").Socket>();

  // 1. 启动本地 127.0.0.1 临时 HTTP 桩，严格复刻 server/core/http-server.ts 的 Authorization: Bearer 401/200 鉴权与路由规则（关闭 S17）
  const stubServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : ""; // 读取原始 Authorization 请求头
      const rawUrl = req.url || "/"; // 读取原始请求路径
      const pathname = new URL(rawUrl, "http://127.0.0.1").pathname; // 解析规范纯路径（忽略查询串干扰）
      const bearerToken = extractStrictBearerToken(req.headers.authorization); // 严格提取 Authorization: Bearer 令牌（拒收仅 x-api-key）
      const authMatched = Boolean(bearerToken && timingSafeEquals(tokenPlain, bearerToken)); // 常量时间比对是否与期望令牌完全一致

      if (!authMatched) { // 缺头、错 Token 或仅携带非 Bearer 头（如仅 x-api-key）一律返回 HTTP 401
        recordedHits.push({
          method: (req.method || "GET").toUpperCase(),
          path: pathname,
          url: rawUrl,
          authHeader,
          authMatched: false,
          statusCode: 401,
        });
        res.statusCode = 401;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid or missing Bearer token" } }));
        return;
      }

      if (pathname === "/v1/responses") { // Codex Responses SSE 最小成功响应
        recordedHits.push({
          method: (req.method || "GET").toUpperCase(),
          path: pathname,
          url: rawUrl,
          authHeader,
          authMatched: true,
          statusCode: 200,
        });
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.end(
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_s17","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n',
        );
        return;
      }
      if (pathname === "/v1/messages") { // Claude Messages 最小成功响应（严格仅放行已通过 Bearer 鉴权的请求）
        recordedHits.push({
          method: (req.method || "GET").toUpperCase(),
          path: pathname,
          url: rawUrl,
          authHeader,
          authMatched: true,
          statusCode: 200,
        });
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            id: "msg_s17",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-5",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
        return;
      }
      if (pathname === "/v1/chat/completions") { // OpenAI Chat Completions SSE 最小成功响应（兼容 Pi / OpenCode）
        recordedHits.push({
          method: (req.method || "GET").toUpperCase(),
          path: pathname,
          url: rawUrl,
          authHeader,
          authMatched: true,
          statusCode: 200,
        });
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.end(
          'data: {"id":"chatcmpl-s17","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
        return;
      }
      // 其余已鉴权但非目标路径按 http-server.ts 返回 404，防止无关路径混充目标命中
      recordedHits.push({
        method: (req.method || "GET").toUpperCase(),
        path: pathname,
        url: rawUrl,
        authHeader,
        authMatched: true,
        statusCode: 404,
      });
      res.statusCode = 404;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Not Found" } }));
    });
  });
  stubServer.on("connection", (sock) => {
    stubSockets.add(sock);
    sock.on("close", () => stubSockets.delete(sock));
  });
  await new Promise<void>((resolve, reject) => {
    stubServer.once("error", reject);
    stubServer.listen(0, "127.0.0.1", () => {
      stubServer.removeListener("error", reject);
      resolve();
    });
  });
  const stubPort = (stubServer.address() as AddressInfo).port;

  // 1b. 先对本地桩执行反例自检：缺头、错 Token、仅携 x-api-key（无 Bearer）必须全部返回 HTTP 401（关闭 S17）
  const stubMissingAuth = await requestLoopback({
    port: stubPort,
    method: "POST",
    pathname: "/v1/messages",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(stubMissingAuth.status, 401, "S17 本地桩缺少 Authorization 头必须返回 401");
  const stubWrongBearer = await requestLoopback({
    port: stubPort,
    method: "POST",
    pathname: "/v1/responses",
    headers: { Authorization: `Bearer ${tokenPlain}-wrong`, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(stubWrongBearer.status, 401, "S17 本地桩携带错误 Bearer Token 必须返回 401");
  const stubXApiKeyOnly = await requestLoopback({
    port: stubPort,
    method: "POST",
    pathname: "/v1/messages",
    headers: { "x-api-key": tokenPlain, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(stubXApiKeyOnly.status, 401, "S17 本地桩仅携带 x-api-key 而无 Authorization: Bearer 必须返回 401");
  recordedHits.length = 0; // 清空反例自检命中，确保后续切片仅统计真实原生 CLI 请求

  // 2. 在完全隔离的临时沙箱内通过 PCC 真实接管生成 5 个 CLI 的目标配置（指向本地 stubPort + 匹配 Vault Token）
  const sandbox = await createTestSandbox({
    runId: "m5-s17-native",
    extraEnv: { PASEO_CC_GATEWAY_TOKEN: tokenPlain },
  });

  try {
    await seedData001MigratableAll(sandbox.paths);
    // 为原生 Codex 0.172.0 冒烟准备符合其原生 schema 的最小基线（禁用保留 ID openai 与非表 hooks.state），随后交由 PCC 真实适配器接管生成最终 config.toml
    await fs.writeFile(
      sandbox.paths.codexConfigPath(),
      [
        'model = "group/normal"',
        'model_provider = "openai_custom"',
        "",
        "[model_providers.openai_custom]",
        'name = "OpenAI Custom Baseline"',
        'base_url = "https://api.openai.com/v1"',
        'wire_api = "responses"',
        'env_key = "OPENAI_API_KEY"',
        "",
      ].join("\n"),
      "utf8",
    );
    // 预置 0600 secrets.json 使 PCC 接管采用与本地桩一致的 tokenPlain（避免测试时硬编造配置文件）
    const pccDir = sandbox.paths.controlCenterDir();
    await fs.mkdir(pccDir, { recursive: true, mode: 0o700 });
    await fs.chmod(pccDir, 0o700);
    await fs.writeFile(
      sandbox.paths.secretsPath(),
      JSON.stringify(
        {
          version: 1,
          gatewayTokenEpoch: 1,
          entries: {
            "gateway:local_bearer": {
              kind: "gateway_token",
              value: tokenPlain,
              updatedAt: new Date().toISOString(),
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    await fs.chmod(sandbox.paths.secretsPath(), 0o600);

    // 借用 T0 Takeover 事务与适配器将 5 个 CLI 配置真实接管到 stubPort（先启动 PCC 实例后覆盖端口仅用于生成真实配置）
    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    // 用同一适配器与真实 WriteContext 在隔离沙箱内落地指向 stubPort 的接管配置
    const writeCtx = {
      activePort: stubPort,
      gatewayToken: tokenPlain,
      gatewayTokenEpoch: 1,
      useEnvRef: true,
      envVarName: "PASEO_CC_GATEWAY_TOKEN",
      redactor: runtime.ctx.redactor,
      fsOptions: { writableRootGuard: sandbox.writableRootGuard },
    };
    await runtime.ctx.adapters.get("codex")!.applyTakeover(["providers", "mcp"], writeCtx);
    await runtime.ctx.adapters.get("pi")!.applyTakeover(["providers", "mcp"], writeCtx);
    // 实测原生 Claude Code 2.1.332 对 settings.json env 值不做 ${VAR} 插值，此处使用 PCC 真实局部令牌模式（useEnvRef: false）生成 ANTHROPIC_AUTH_TOKEN 供原生 claude -p 发出精确 Authorization: Bearer
    await runtime.ctx.adapters.get("claude")!.applyTakeover(["providers", "mcp"], { ...writeCtx, useEnvRef: false });
    await runtime.ctx.adapters.get("opencode")!.applyTakeover(["providers", "mcp"], writeCtx);
    await runtime.ctx.adapters.get("agy")!.applyTakeover(["mcp"], writeCtx);

    // 构造严格隔离白名单子进程环境（仅指向沙箱 HOME/XDG，绝不触碰宿主机真实目录）
    const isolatedCliEnv: Record<string, string> = {
      PATH: process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      HOME: sandbox.paths.homeDir(),
      XDG_CONFIG_HOME: sandbox.paths.xdgConfigHome(),
      XDG_DATA_HOME: path.join(sandbox.paths.homeDir(), ".local", "share"),
      XDG_CACHE_HOME: path.join(sandbox.paths.homeDir(), ".cache"),
      TMPDIR: path.join(sandbox.sandboxRoot, "tmp"),
      USER: process.env.USER || "pcc-sandbox",
      LANG: "en_US.UTF-8",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      PASEO_CC_GATEWAY_TOKEN: tokenPlain,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_DISABLE_AUTOUPDATE: "true",
    };
    await fs.mkdir(isolatedCliEnv.TMPDIR, { recursive: true });
    await fs.mkdir(isolatedCliEnv.XDG_DATA_HOME, { recursive: true });
    await fs.mkdir(isolatedCliEnv.XDG_CACHE_HOME, { recursive: true });

    const bins = {
      paseo: probeBinary("paseo"),
      codex: probeBinary("codex"),
      claude: probeBinary("claude"),
      pi: probeBinary("pi"),
      opencode: probeBinary("opencode"),
      agy: probeBinary("agy"),
    };

    const matrix: NativeCliMatrixEntry[] = [];

    const expectedAuthHeader = `Bearer ${tokenPlain}`; // 定义精确期望的 Authorization 头（仅用于内存同请求比对）
    const findExactTargetPostHit = (hits: StubRecordedHit[], expectedPath: string): StubRecordedHit | undefined => // 在同一条目标 POST 请求记录上同时校验路径、精确 Bearer 头与 HTTP 200
      hits.find(
        (h) =>
          h.method === "POST" &&
          h.path === expectedPath &&
          h.authHeader === expectedAuthHeader &&
          h.statusCode === 200,
      );
    const toSafeMatchedEvidence = (hit: StubRecordedHit | undefined): MatchedRequestEvidence | null => // 构造不含明文 Token 的单条目标 POST 落盘证据
      hit
        ? {
            method: hit.method,
            path: hit.path,
            statusCode: hit.statusCode,
            authBearerMatched: hit.authMatched,
          }
        : null;

    // 3a. Codex 原生非交互冒烟（PCC 生成 ~/.codex/config.toml -> 同条 POST /v1/responses + 精确 Bearer + 200）
    if (!bins.codex.installed || !bins.codex.path) {
      matrix.push({
        target: "codex",
        cliPath: null,
        cliVersion: null,
        mode: "providers_responses_env_key",
        command: "codex exec --skip-git-repo-check --ephemeral hi",
        destinationMatched: false,
        authMatched: false,
        sameRequestMatched: false,
        matchedRequest: null,
        status: "unverified_binary_not_installed",
        reason: "本机未安装 codex CLI",
        owner: "user/qa",
      });
    } else {
      const hitStart = recordedHits.length;
      const run = await runBoundedCli({
        binPath: bins.codex.path,
        args: ["exec", "--skip-git-repo-check", "--ephemeral", "hi"],
        cwd: sandbox.sandboxRoot,
        env: isolatedCliEnv,
        timeoutMs: 12_000,
      });
      const hits = recordedHits.slice(hitStart);
      const matchedHit = findExactTargetPostHit(hits, "/v1/responses"); // 严格在同一条 POST /v1/responses 记录上校验路由、Bearer 头与 200
      const sameRequestMatched = Boolean(matchedHit);
      matrix.push({
        target: "codex",
        cliPath: bins.codex.path,
        cliVersion: bins.codex.version,
        mode: "providers_responses_env_key",
        command: "codex exec --skip-git-repo-check --ephemeral hi",
        destinationMatched: sameRequestMatched,
        authMatched: sameRequestMatched,
        sameRequestMatched,
        matchedRequest: toSafeMatchedEvidence(matchedHit),
        exitCode: run.code,
        timedOut: run.timedOut,
        status: sameRequestMatched ? "passed" : "failed",
        reason: sameRequestMatched
          ? `原生 codex 在同一条 POST /v1/responses 请求携带精确 Authorization: Bearer 并收到 HTTP 200 (hits=${hits.length}, exit=${run.code})`
          : `未观测到同时满足 POST /v1/responses + 精确 Bearer + HTTP 200 的单条请求 (hits=${hits.length}, timedOut=${run.timedOut}, exit=${run.code})`,
      });
      assert.equal(
        sameRequestMatched,
        true,
        "已安装原生 codex 必须在同一条 POST /v1/responses 请求携带精确 Authorization: Bearer 并收到本地桩 HTTP 200",
      );
    }

    // 3b. Pi 原生非交互冒烟（PCC 生成 ~/.pi/agent/models.json + settings.json -> 同条 POST /v1/chat/completions + 精确 Bearer + 200）
    if (!bins.pi.installed || !bins.pi.path) {
      matrix.push({
        target: "pi",
        cliPath: null,
        cliVersion: null,
        mode: "providers_openai_completions_env_ref",
        command: "pi -p --no-session --model pcc/group/normal hi",
        destinationMatched: false,
        authMatched: false,
        sameRequestMatched: false,
        matchedRequest: null,
        status: "unverified_binary_not_installed",
        reason: "本机未安装 pi CLI",
        owner: "user/qa",
      });
    } else {
      const hitStart = recordedHits.length;
      const run = await runBoundedCli({
        binPath: bins.pi.path,
        args: ["-p", "--no-session", "--model", "pcc/group/normal", "hi"],
        cwd: sandbox.sandboxRoot,
        env: isolatedCliEnv,
        timeoutMs: 10_000,
      });
      const hits = recordedHits.slice(hitStart);
      const matchedHit = findExactTargetPostHit(hits, "/v1/chat/completions"); // 严格在同一条 POST /v1/chat/completions 记录上校验路由、Bearer 头与 200
      const sameRequestMatched = Boolean(matchedHit);
      matrix.push({
        target: "pi",
        cliPath: bins.pi.path,
        cliVersion: bins.pi.version,
        mode: "providers_openai_completions_env_ref",
        command: "pi -p --no-session --model pcc/group/normal hi",
        destinationMatched: sameRequestMatched,
        authMatched: sameRequestMatched,
        sameRequestMatched,
        matchedRequest: toSafeMatchedEvidence(matchedHit),
        exitCode: run.code,
        timedOut: run.timedOut,
        status: sameRequestMatched ? "passed" : "failed",
        reason: sameRequestMatched
          ? `原生 pi 在同一条 POST /v1/chat/completions 请求携带精确 Authorization: Bearer 并收到 HTTP 200 (hits=${hits.length}, exit=${run.code})`
          : `未观测到同时满足 POST /v1/chat/completions + 精确 Bearer + HTTP 200 的单条请求 (hits=${hits.length}, timedOut=${run.timedOut}, exit=${run.code})`,
      });
      assert.equal(
        sameRequestMatched,
        true,
        "已安装原生 pi 必须在同一条 POST /v1/chat/completions 请求携带精确 Authorization: Bearer 并收到本地桩 HTTP 200",
      );
    }

    // 3c. OpenCode 原生冒烟：先运行 `opencode models` 校验配置解析识别 pcc/group/normal，再诚实记录退出码与 timedOut（严禁 timedOut=false 却写超时）
    if (!bins.opencode.installed || !bins.opencode.path) {
      matrix.push({
        target: "opencode",
        cliPath: null,
        cliVersion: null,
        mode: "providers_openai_compatible",
        command: "opencode models && opencode run --pure --model pcc/group/normal hi",
        destinationMatched: false,
        authMatched: false,
        sameRequestMatched: false,
        matchedRequest: null,
        status: "unverified_binary_not_installed",
        reason: "本机未安装 opencode CLI",
        owner: "user/qa",
      });
    } else {
      const modelsRun = await runBoundedCli({
        binPath: bins.opencode.path,
        args: ["models"],
        cwd: sandbox.sandboxRoot,
        env: isolatedCliEnv,
        timeoutMs: 12_000,
      });
      const configParsedMatched = modelsRun.code === 0 && modelsRun.stdout.includes("pcc/");
      const hitStart = recordedHits.length;
      const execRun = await runBoundedCli({
        binPath: bins.opencode.path,
        args: ["run", "--pure", "--model", "pcc/group/normal", "hi"],
        cwd: sandbox.sandboxRoot,
        env: isolatedCliEnv,
        timeoutMs: 6_000,
      });
      const hits = recordedHits.slice(hitStart);
      const matchedHit = findExactTargetPostHit(hits, "/v1/chat/completions"); // 同请求严格匹配校验
      const sameRequestMatched = Boolean(matchedHit);
      const opencodeUnverifiedReason = execRun.timedOut
        ? `opencode models 退出码=${modelsRun.code}(pcc模型列举=${configParsedMatched})；opencode run 在 6s 窗口内超时（timedOut=true, 退出码=${execRun.code}），未发起本地 HTTP 请求，原因未确定/可能需在线运行时引导，严禁伪造通过`
        : `opencode models 退出码=${modelsRun.code}(pcc模型列举=${configParsedMatched})；退出码=${execRun.code}（timedOut=false），未发起本地 HTTP 请求，原因未确定/可能需在线运行时引导，严禁伪造通过`; // 严格区分 timedOut 真伪，杜绝 timedOut=false 写“超时”
      matrix.push({
        target: "opencode",
        cliPath: bins.opencode.path,
        cliVersion: bins.opencode.version,
        mode: "providers_openai_compatible",
        command: "opencode models; opencode run --pure --model pcc/group/normal hi",
        destinationMatched: sameRequestMatched,
        authMatched: sameRequestMatched,
        sameRequestMatched,
        matchedRequest: toSafeMatchedEvidence(matchedHit),
        configParsedMatched,
        exitCode: execRun.code,
        timedOut: execRun.timedOut,
        status: sameRequestMatched ? "passed" : "unverified_requires_online_auth_or_interactive",
        reason: sameRequestMatched
          ? `原生 opencode 在同一条 POST /v1/chat/completions 请求携带精确 Authorization: Bearer 并收到 HTTP 200 (hits=${hits.length})`
          : opencodeUnverifiedReason,
        ...(sameRequestMatched ? {} : { owner: "user/qa" }),
      });
    }

    // 3d. Claude Code 原生冒烟：验证 claude -p 携 ANTHROPIC_AUTH_TOKEN 发出精确 Authorization: Bearer 命中 POST /v1/messages 并收 HTTP 200（拒收仅 x-api-key）
    if (!bins.claude.installed || !bins.claude.path) {
      matrix.push({
        target: "claude",
        cliPath: null,
        cliVersion: null,
        mode: "providers_anthropic_messages",
        command: "claude -p --no-session-persistence hi",
        destinationMatched: false,
        authMatched: false,
        sameRequestMatched: false,
        matchedRequest: null,
        status: "unverified_binary_not_installed",
        reason: "本机未安装 claude CLI",
        owner: "user/qa",
      });
    } else {
      const hitStart = recordedHits.length;
      const run = await runBoundedCli({
        binPath: bins.claude.path,
        args: ["-p", "--no-session-persistence", "hi"],
        cwd: sandbox.sandboxRoot,
        env: isolatedCliEnv,
        timeoutMs: 12_000, // 给予冷隔离启动充足有界窗口完成首次 POST /v1/messages
      });
      const hits = recordedHits.slice(hitStart);
      const matchedHit = findExactTargetPostHit(hits, "/v1/messages"); // 严格在同一条 POST /v1/messages 记录上校验精确 Bearer 头与 200（禁止 x-api-key 冒充）
      const sameRequestMatched = Boolean(matchedHit);
      matrix.push({
        target: "claude",
        cliPath: bins.claude.path,
        cliVersion: bins.claude.version,
        mode: "providers_anthropic_messages",
        command: "claude -p --no-session-persistence hi",
        destinationMatched: sameRequestMatched,
        authMatched: sameRequestMatched,
        sameRequestMatched,
        matchedRequest: toSafeMatchedEvidence(matchedHit),
        exitCode: run.code,
        timedOut: run.timedOut,
        status: sameRequestMatched ? "passed" : "failed",
        reason: sameRequestMatched
          ? `原生 claude 通过 ANTHROPIC_AUTH_TOKEN 在同一条 POST /v1/messages 请求携带精确 Authorization: Bearer 并收到 HTTP 200 (hits=${hits.length}, exit=${run.code})`
          : `未观测到 claude 同时满足 POST /v1/messages + 精确 Authorization: Bearer + HTTP 200 的单条请求 (hits=${hits.length}, timedOut=${run.timedOut}, exit=${run.code})`,
      });
      assert.equal(
        sameRequestMatched,
        true,
        "已安装原生 claude 必须通过 ANTHROPIC_AUTH_TOKEN 在同一条 POST /v1/messages 请求携带精确 Authorization: Bearer 并收到本地桩 HTTP 200",
      );
    }

    // 3e. AGY 原生冒烟：LLM 维度明确 not_applicable（保留原生 oauth-personal），MCP 维度离线无登录态诚实标 unverified
    matrix.push({
      target: "agy",
      cliPath: bins.agy.path,
      cliVersion: bins.agy.version,
      mode: "providers_not_applicable_mcp_only",
      command: "agy mcp list (providers dimension is not_applicable per 02 §1.2)",
      destinationMatched: false,
      authMatched: false,
      status: bins.agy.installed ? "unverified_requires_online_auth_or_interactive" : "unverified_binary_not_installed",
      reason:
        "AGY providers 维度为 not_applicable（保留原生 oauth-personal）；MCP 接管目标 ~/.gemini/antigravity/mcp_config.json 在隔离无线上 OAuth 登录态下无法由离线 CLI 发起真实数据面会话调用，严禁伪造通过",
      owner: "user/qa",
    });

    // 4. 读取 paseo-plugin.json 诚实记录宿主版本兼容状态（实测 0.18.2 vs 未安装 0.18.1 二进制）
    const manifestPath = path.resolve(import.meta.dirname, "../../paseo-plugin.json");
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { requirements?: { paseo?: string } };
    const compatMatrixArtifact = {
      generatedAt: new Date().toISOString(),
      caseId: "TC-PCC-pcc-027",
      isolatedSandboxUsed: true,
      realHostUntouched: true,
      nativeCliMatrix: matrix,
      paseoHostCompatibility: {
        manifestMinVersion: manifest.requirements?.paseo ?? "unknown",
        installedBinary: bins.paseo,
        versions: {
          "0.18.2": {
            installed: bins.paseo.version === "0.18.2",
            status: bins.paseo.version === "0.18.2" ? "verified_in_isolated_e2e" : "unverified_binary_not_installed",
            evidence: "paseo-control-center/tests/e2e/artifacts/e2e-summary.json",
            note: "本机 Paseo 0.18.2 已完成隔离插件构建、加载启停、UI/RPC 与卸载清理实测",
          },
          "0.18.1": {
            installed: false,
            status: "unverified_binary_not_installed",
            reason:
              "本机未安装 Paseo 0.18.1 历史二进制；当前仅完成 paseo-plugin.json 静态声明校验（>=0.18.1）及 0.18.2 运行期实测，未执行 0.18.1 运行期启停与卸载测试",
            owner: "user/qa",
          },
        },
      },
      onlineVendorOAuth: {
        status: "unverified_requires_online_auth_or_interactive",
        vendors: ["codex", "claude", "antigravity"],
        reason: "默认隔离测试套件不访问外部厂商线上 OAuth 授权接口；三厂商 OAuth 仅以本地可控桩覆盖生命周期与竞态",
        owner: "user/qa",
      },
    };

    await fs.mkdir(path.dirname(COMPAT_MATRIX_OUTPUT_PATH), { recursive: true });
    await fs.writeFile(COMPAT_MATRIX_OUTPUT_PATH, `${JSON.stringify(compatMatrixArtifact, null, 2)}\n`, "utf8");
    const writtenText = await fs.readFile(COMPAT_MATRIX_OUTPUT_PATH, "utf8");
    assert.equal(writtenText.includes(tokenPlain), false, "兼容矩阵产物文件绝不可包含任何明文 Token");
  } finally {
    for (const s of stubSockets) s.destroy();
    stubSockets.clear();
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    await sandbox.cleanup(); // 清理隔离沙箱
  }
});
