import assert from "node:assert/strict"; // 引入 Node 严格断言库
import fs from "node:fs/promises"; // 引入文件系统 API 用于只读检验与故障前磁盘构造
import http from "node:http"; // 引入原生 HTTP 客户端验证 127.0.0.1 Bearer 鉴权与管理路由 404
import path from "node:path"; // 引入路径工具
import test from "node:test"; // 引入 Node 原生测试运行器
import { parse as parseToml } from "smol-toml"; // 引入独立 TOML 解析器核对 Codex 接管后有效配置
import { readFileAnchor, sha256Buffer, statPermissionMode, writeFileAtomic } from "../../server/core/atomic-fs"; // 引入原子写与只读哈希/权限探测工具
import { LocalHttpServer } from "../../server/core/http-server"; // 引入本地数据面 HTTP Server 测非回环拒绝
import { buildRedactedDiff } from "../../server/core/adapters/types"; // 引入预览脱敏 Diff 函数用于 S03 未知格式反例单测
import { Redactor } from "../../server/core/redactor"; // 引入统一脱敏器
import { VaultError } from "../../server/core/secrets-vault"; // 引入 Vault 结构化错误类
import { reconcileUnknownTransaction } from "../../server/core/takeover-tx"; // 引入 UI Unknown 对账纯函数
import { DEFAULT_GATEWAY_PORT, GATEWAY_TOKEN_ENV_VAR } from "../../shared/constants"; // 引入默认端口与环境变量常量
import { isMagpieUrl } from "../../shared/magpie-detect"; // 引入共享 Magpie URL 判定纯函数
import type { RestoreOutput, TakeoverOutput } from "../../shared/rpc"; // 引入接管与还原出参类型
import {
  assertLoopbackBindHost,
  ControlCenterSettingsSchema,
  validateControlCenterSettings,
} from "../../shared/settings"; // 引入轻量三字段 Settings 契约校验
import type {
  ManagedTargetId,
  PreviewTakeoverResult,
  RuntimeStatusView,
  SnapshotManifest,
  TakeoverDimension,
  TargetInspection,
} from "../../shared/types"; // 引入共享领域契约类型
import {
  captureFileAnchors,
  CODEX_SYNTHETIC_TARGET_BYTES,
  createData003SecretsFixture,
  createMock005RpcDropper,
  DATA_004_PORT_CASES,
  seedData001MigratableAll,
  seedData001SixStates,
} from "./helpers/fixtures"; // 引入确定性 DATA 与 MOCK 夹具
import { runCleanup, runPreflight, runSeed } from "./helpers/runner"; // 引入 runner 预检/seed/cleanup 纯函数
import { assertLoopbackPortFree, createTestSandbox } from "./helpers/sandbox"; // 引入强隔离测试沙箱与端口核验工具

// 改动原因：实现 T0 核心底座集成测试 tests/core/core.test.ts，覆盖 TC-PCC-pcc-001..006 与 TC-PCC-pcc-008 全量断言；业务背景：按 04 §5.2 验收六态零写扫描、六目标接管/还原、预览漂移与回滚、双前像隔离、终态 journal 与对账、Vault 0600 与脱敏、端口冲突与 Settings 边界；影响范围：tests/core/core.test.ts

interface SimpleHttpResponse { // 轻量 HTTP 请求返回结构（仅用于本地回环测试）
  statusCode: number; // HTTP 状态码
  bodyText: string; // 原始响应体文本
}

async function requestLocalHttp( // 向 127.0.0.1:<port> 发起真实 HTTP 请求（无任何代理或 mock）
  port: number,
  reqPath: string,
  headers: Record<string, string> = {},
): Promise<SimpleHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: reqPath, method: "GET", headers },
      (res) => {
        const chunks: Buffer[] = []; // 收集响应字节
        res.on("data", (chunk: Buffer) => chunks.push(chunk)); // 累积数据块
        res.on("end", () => { // 响应结束汇总结果
          resolve({
            statusCode: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject); // 网络异常上抛
    req.end(); // 发送请求
  });
}

function createDeferred(): { promise: Promise<void>; resolve(): void } { // 构造可控异步同步屏障（严禁使用 sleep）
  let resolveFn!: () => void; // 捕获 resolve 句柄
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve; // 绑定触发器
  });
  return { promise, resolve: resolveFn }; // 返回屏障对象
}

async function readSnapshotManifest(snapshotPath: string): Promise<SnapshotManifest> { // 只读读取快照目录内的 manifest.json
  const raw = await fs.readFile(path.join(snapshotPath, "manifest.json"), "utf8"); // 读取原始文本
  return JSON.parse(raw) as SnapshotManifest; // 解析清单对象
}

// ============================================================================
// TC-PCC-pcc-001 · 启动与扫描零静默写
// ============================================================================
test("TC-PCC-pcc-001 · 启动与六态扫描严格零写盘", async () => {
  const sandbox = await createTestSandbox({ runId: "tc001" }); // 创建独立隔离沙箱
  try {
    const targetPort = 3461; // 避开宿主默认端口，使用测试专用端口
    const allPaths = await seedData001SixStates(sandbox.paths, targetPort); // 按 DATA-001 铺设六态基线
    const beforeAnchors = await captureFileAnchors(allPaths); // 记录启动前全量存在性与 SHA-256
    sandbox.clearWriteEvents(); // 清零写观测流水（seed 阶段不计入产品行为）

    const runtime = sandbox.createServer({ initialPort: targetPort }); // 启动真实 Plugin Server
    await runtime.readyPromise; // 等待只读引导与监听就绪

    const scanAll = await sandbox.host.invokeRpc<
      { targetId?: ManagedTargetId },
      { ok: true; activePort: number; gatewayTokenEpoch: number; targets: TargetInspection[] }
    >("pcc.cli.scan", {}); // 调用全量扫描 RPC
    assert.equal(scanAll.ok, true); // 校验成功
    assert.equal(scanAll.activePort, targetPort); // 校验参照端口

    const byId = new Map(scanAll.targets.map((t) => [t.targetId, t])); // 按目标 ID 建索引
    assert.equal(byId.get("agy")?.status, "Unmanaged"); // AGY -> Unmanaged
    assert.equal(byId.get("agy")?.dimensionStatuses.providers, "not_applicable"); // AGY providers 不适用
    assert.equal(byId.get("codex")?.status, "Magpie-Managed"); // Codex -> Magpie-Managed
    assert.equal(byId.get("claude")?.status, "TakenOver"); // Claude -> TakenOver
    assert.equal(byId.get("pi")?.status, "Drifted"); // Pi -> Drifted
    assert.equal(byId.get("opencode")?.status, "ParseError"); // OpenCode -> ParseError
    assert.equal(byId.get("paseo")?.status, "Missing"); // Paseo -> Missing
    assert.equal(byId.get("paseo")?.dimensionStatuses.mcp, "not_applicable"); // Paseo mcp 不适用

    // 模拟切换 Tab / 刷新触发只读状态与快照查询
    const status = await sandbox.host.invokeRpc<Record<string, never>, RuntimeStatusView>("pcc.runtime.status", {});
    assert.equal(status.ready, true); // 数据面就绪
    const snapshots = await sandbox.host.invokeRpc<Record<string, never>, { ok: true; snapshots: unknown[] }>("pcc.cli.snapshots", {});
    assert.equal(snapshots.snapshots.length, 0); // 无快照生成
    const scanPaseo = await sandbox.host.invokeRpc<
      { targetId: ManagedTargetId },
      { ok: true; targets: TargetInspection[] }
    >("pcc.cli.scan", { targetId: "paseo" }); // 单目标扫描
    assert.equal(scanPaseo.targets[0]?.status, "Missing"); // Missing 保持 Missing

    // 交叉核验：受管写事件计数 0 且全部受管路径 SHA-256/存在性 0 变化
    assert.equal(sandbox.writeEvents.length, 0, `启动与扫描阶段禁止任何磁盘写入，实际事件=${JSON.stringify(sandbox.writeEvents)}`);
    const afterAnchors = await captureFileAnchors(allPaths); // 重采全部目标锚点
    assert.deepEqual(afterAnchors, beforeAnchors); // 存在性与 SHA-256 完全一致
    const ccDirStat = await fs.stat(sandbox.paths.controlCenterDir()).catch(() => null); // 确认自有存储目录未被静默创建
    assert.equal(ccDirStat, null, "启动与只读扫描不应静默创建 ~/.paseo/control-center 目录");
  } finally {
    await sandbox.cleanup(); // 严格释放服务端、核验哨兵并清理沙箱
  }
});

// ============================================================================
// TC-PCC-pcc-002 · 六目标有效接管及按源恢复（含单维、有/无 env、Missing 与反面漂移）
// ============================================================================
test("TC-PCC-pcc-002 · 六目标全维度接管读回、阶段序与 6/6 按源恢复", async () => {
  const sandbox = await createTestSandbox({
    runId: "tc002-full",
    extraEnv: { [GATEWAY_TOKEN_ENV_VAR]: "pcc-env-gw-token-tc002" },
  }); // 有合成网关 env 模式
  try {
    const seeded = await seedData001MigratableAll(sandbox.paths); // 铺设 6 目标有效起始配置
    const beforeAnchors = await captureFileAnchors(seeded.allManagedPaths); // 记录全部起始哈希
    const runtime = sandbox.createServer({ initialPort: 3461 }); // 在 3461 启动数据面
    await runtime.readyPromise; // 等待就绪

    const allApplicable: Record<ManagedTargetId, TakeoverDimension[]> = {
      agy: ["mcp"],
      codex: ["providers", "mcp"],
      claude: ["providers", "mcp"],
      pi: ["providers", "mcp"],
      opencode: ["providers", "mcp"],
      paseo: ["providers"],
    };

    // 1) AGY providers 与 Paseo mcp 均须拒绝 DIMENSION_NOT_APPLICABLE（零写盘）
    sandbox.clearWriteEvents(); // 清零写记录
    const agyBadPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "agy",
      dimensions: ["providers"],
    });
    assert.equal(agyBadPreview.allowed, false);
    if (!agyBadPreview.allowed) assert.equal(agyBadPreview.code, "DIMENSION_NOT_APPLICABLE");

    const paseoBadPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "paseo",
      dimensions: ["mcp"],
    });
    assert.equal(paseoBadPreview.allowed, false);
    if (!paseoBadPreview.allowed) assert.equal(paseoBadPreview.code, "DIMENSION_NOT_APPLICABLE");
    assert.equal(sandbox.writeEvents.length, 0); // 拒绝预览零写盘

    // 2) 逐目标：预览零写 -> 取消一轮 -> 新预览确认接管 -> 验证快照先于目标 rename
    const snapshotIds = new Map<ManagedTargetId, string>(); // 收集 6 目标源快照 ID
    const gatewayToken = runtime.ctx.secrets.getGatewayToken().token; // 读取本轮网关 Token（仅内存断言）
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = gatewayToken; // 对齐 S04：env 必须与当前 Vault 网关 Token 严格相等才会启用原生 env 引用模式

    for (const targetId of ["agy", "codex", "claude", "pi", "opencode", "paseo"] as const) {
      const dims = allApplicable[targetId];
      sandbox.clearWriteEvents(); // 校验预览零写
      const canceledPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId,
        dimensions: dims,
      });
      assert.equal(canceledPreview.allowed, true);
      assert.equal(sandbox.writeEvents.length, 0, `${targetId} 预览阶段禁止写盘`); // 首轮预览零写盘

      // 模拟取消后再次新预览并显式确认
      const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId,
        dimensions: dims,
      });
      assert.equal(preview.allowed, true);
      if (!preview.allowed) throw new Error("unexpected preview rejection");
      for (const diffItem of preview.files) { // 确认脱敏预览绝不含明文网关 Token
        assert.equal(diffItem.redactedDiff.includes(gatewayToken), false);
      }

      const opId = `op-tc002-takeover-${targetId}`;
      const result = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId,
        targetId,
        dimensions: dims,
        expectedFiles: preview.expectedFiles,
      });
      assert.equal(result.status, "committed", `${targetId} 接管应提交成功，实际=${JSON.stringify(result)}`);
      if (result.status !== "committed") throw new Error("unexpected");
      assert.equal(result.targetStatus, "TakenOver");
      snapshotIds.set(targetId, result.snapshotId); // 记录源快照 ID

      // 核验阶段序：快照 manifest 落盘必须严格早于首个目标文件 rename
      const snapshotManifestIdx = sandbox.writeEvents.findIndex(
        (e) => e.action === "rename" && e.path.includes(result.snapshotId) && e.path.endsWith("manifest.json"),
      );
      const managedPaths = new Set(preview.expectedFiles.map((f) => f.path));
      const firstTargetRenameIdx = sandbox.writeEvents.findIndex(
        (e) => e.action === "rename" && managedPaths.has(e.path),
      );
      assert.ok(snapshotManifestIdx >= 0, `${targetId} 必须先持久化快照 manifest.json`);
      assert.ok(firstTargetRenameIdx > snapshotManifestIdx, `${targetId} 首个目标文件 rename 必须晚于快照落盘`);
    }

    // 3) 逐目标语义读回 Oracle 断言（严格对照 04 §5.2 TC-002 表）
    // 3.1 AGY
    const agyJson = JSON.parse(await fs.readFile(sandbox.paths.agyMcpConfigPath(), "utf8"));
    assert.equal(agyJson.authMode, "oauth-personal"); // 保留原生 oauth-personal
    assert.equal(agyJson.mcpServers.pcc.url, "http://127.0.0.1:3461/mcp/agy");
    assert.equal(agyJson.mcpServers.pcc.headers.Authorization, `Bearer ${gatewayToken}`);
    assert.equal(agyJson.mcpServers.magpie, undefined); // 旧 Magpie 活动项移除
    assert.equal(agyJson.mcpServers.keepOther.url, "https://keep.example.com/mcp"); // 无关 MCP 保留

    // 3.2 Codex（23435B 原注释行 + 未知节保真 + 活动指针 + 禁 bearer_token）
    const codexRaw = await fs.readFile(sandbox.paths.codexConfigPath(), "utf8");
    const codexParsed = parseToml(codexRaw) as Record<string, any>;
    assert.equal(codexParsed.model_provider, "pcc"); // 顶层活动指针切为 pcc
    assert.equal(codexParsed.model_providers.pcc.base_url, "http://127.0.0.1:3461/v1");
    assert.equal(codexParsed.model_providers.pcc.wire_api, "responses");
    assert.equal(codexParsed.model_providers.pcc.env_key, GATEWAY_TOKEN_ENV_VAR); // 有 env 时优先 env_key
    assert.equal(codexParsed.mcp_servers.pcc.url, "http://127.0.0.1:3461/mcp/codex");
    assert.equal(codexParsed.mcp_servers.pcc.bearer_token_env_var, GATEWAY_TOKEN_ENV_VAR); // 规范 env 引用
    assert.equal("bearer_token" in codexParsed.mcp_servers.pcc, false); // 严禁废弃 bearer_token
    assert.equal(codexParsed.mcp_servers.magpie?.enabled, false); // 旧 3425 MCP 禁用或移除
    assert.ok(codexRaw.includes(seeded.codexUnknownSection), "Codex [hooks.state] 与未知节必须原样保留");
    for (const commentLine of seeded.codexCommentLines) { // 逐行核对 23435B 原件所有编号注释
      assert.ok(codexRaw.includes(commentLine), `Codex 编号注释丢失: ${commentLine}`);
    }

    // 3.3 Claude
    const claudeSettings = JSON.parse(await fs.readFile(sandbox.paths.claudeSettingsPath(), "utf8"));
    const claudeJson = JSON.parse(await fs.readFile(sandbox.paths.claudeJsonPath(), "utf8"));
    assert.equal(claudeSettings.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:3461");
    assert.equal(claudeSettings.env.ANTHROPIC_AUTH_TOKEN, `\${${GATEWAY_TOKEN_ENV_VAR}}`);
    assert.equal(claudeSettings.env.CUSTOM_KEEP, "yes"); // 保留无关 env
    assert.equal(claudeJson.mcpServers.pcc.url, "http://127.0.0.1:3461/mcp/claude");
    assert.equal(claudeJson.mcpServers.magpie, undefined); // 旧活动 3425 移除

    // 3.4 Pi（models.json + settings.json 同事务且双入快照 + mcp.json）
    const piModels = JSON.parse(await fs.readFile(sandbox.paths.piModelsPath(), "utf8"));
    const piSettings = JSON.parse(await fs.readFile(sandbox.paths.piSettingsPath(), "utf8"));
    const piMcp = JSON.parse(await fs.readFile(sandbox.paths.piMcpPath(), "utf8"));
    assert.equal(piModels.providers.pcc.baseUrl, "http://127.0.0.1:3461/v1");
    assert.equal(piModels.providers.pcc.authHeader, true);
    assert.equal(piSettings.defaultProvider, "pcc");
    assert.equal(piSettings.defaultModel, "group/normal"); // Pi 的 defaultModel 为裸 ID，defaultProvider=pcc 提供命名空间
    assert.deepEqual(piSettings.fallback, ["pcc/group/complex", "openai/gpt-5"]);
    assert.equal(piMcp.mcpServers.pcc.url, "http://127.0.0.1:3461/mcp/pi");
    assert.equal(piMcp.mcpServers.magpie, undefined);
    const piSnapManifest = await readSnapshotManifest(sandbox.paths.snapshotDir(snapshotIds.get("pi")!));
    const piSnapPaths = new Set(piSnapManifest.files.map((f) => f.originalPath));
    assert.ok(piSnapPaths.has(sandbox.paths.piModelsPath()) && piSnapPaths.has(sandbox.paths.piSettingsPath())); // 双文件均入快照

    // 3.5 OpenCode
    const ocJson = JSON.parse(await fs.readFile(sandbox.paths.opencodeConfigPath(), "utf8"));
    assert.equal(ocJson.provider.pcc.options.baseURL, "http://127.0.0.1:3461/v1");
    assert.equal(ocJson.provider.pcc.options.apiKey, `{env:${GATEWAY_TOKEN_ENV_VAR}}`);
    assert.equal(ocJson.model, "pcc/group/normal");
    assert.equal(ocJson.agents.coder.model, "pcc/group/complex");
    assert.equal(ocJson.mcp.pcc.enabled, true);
    assert.equal(ocJson.mcp.magpie, undefined);

    // 3.6 Paseo（保留 thinkingOptionId 与未知字段，通过宿主 Zod）
    const paseoJson = JSON.parse(await fs.readFile(sandbox.paths.paseoConfigPath(), "utf8"));
    assert.equal(paseoJson.agents.metadataGeneration.providers[0].model, "pcc/group/normal");
    assert.equal(paseoJson.agents.metadataGeneration.providers[0].thinkingOptionId, "high");
    assert.equal(paseoJson.agents.metadataGeneration.providers[0].extraField, "keep-zod-passthrough");

    // 4) 全部 6/6 执行独立 opId 一键还原，断言存在性与 SHA-256 100% 回到起点
    for (const targetId of ["agy", "codex", "claude", "pi", "opencode", "paseo"] as const) {
      const restoreRes = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
        opId: `op-tc002-restore-${targetId}`,
        snapshotId: snapshotIds.get(targetId)!,
      });
      assert.equal(restoreRes.status, "restored", `${targetId} 还原失败: ${JSON.stringify(restoreRes)}`);
    }
    const restoredAnchors = await captureFileAnchors(seeded.allManagedPaths); // 重采 9 文件指纹
    assert.deepEqual(restoredAnchors, beforeAnchors); // 6/6 字节级完全还原
    const codexRestoredBytes = (await fs.readFile(sandbox.paths.codexConfigPath())).byteLength;
    assert.equal(codexRestoredBytes, CODEX_SYNTHETIC_TARGET_BYTES); // Codex 精确还原 23435B
  } finally {
    await sandbox.cleanup();
  }
});

test("TC-PCC-pcc-002 · 单维度隔离、无 env 局部 Bearer、Missing 新建还原删与反面漂移", async () => {
  const sandbox = await createTestSandbox({
    runId: "tc002-variants",
    extraEnv: { [GATEWAY_TOKEN_ENV_VAR]: undefined }, // 显式无网关 env 模式
  });
  try {
    await seedData001MigratableAll(sandbox.paths); // 初始化基础配置
    const runtime = sandbox.createServer({ initialPort: 3461 });
    await runtime.readyPromise;
    const localToken = runtime.ctx.secrets.getGatewayToken().token; // 获取本机局部网关 Token

    // 1) 单维度接管隔离：Claude 仅选 providers，.claude.json 必须零变化；再仅选 mcp，验证局部 Bearer fallback
    const claudeJsonBefore = await readFileAnchor(sandbox.paths.claudeJsonPath());
    const p1 = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers"],
    });
    assert.equal(p1.allowed, true);
    if (!p1.allowed) throw new Error("unexpected");
    const r1 = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-tc002-claude-providers-only",
      targetId: "claude",
      dimensions: ["providers"],
      expectedFiles: p1.expectedFiles,
    });
    assert.equal(r1.status, "committed");
    const claudeJsonAfterProviders = await readFileAnchor(sandbox.paths.claudeJsonPath());
    assert.deepEqual(claudeJsonAfterProviders, claudeJsonBefore, "仅选 providers 时 .claude.json 不得变化");
    const claudeSettingsNoEnv = JSON.parse(await fs.readFile(sandbox.paths.claudeSettingsPath(), "utf8"));
    assert.equal(claudeSettingsNoEnv.env.ANTHROPIC_AUTH_TOKEN, localToken, "无 env 时回退局部网关 Token");

    // 校验无 env 模式下 Codex 也使用 experimental_bearer_token / http_headers.Authorization 且无 bearer_token
    const pCodex = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "codex",
      dimensions: ["providers", "mcp"],
    });
    assert.equal(pCodex.allowed, true);
    if (!pCodex.allowed) throw new Error("unexpected");
    const rCodex = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-tc002-codex-no-env",
      targetId: "codex",
      dimensions: ["providers", "mcp"],
      expectedFiles: pCodex.expectedFiles,
    });
    assert.equal(rCodex.status, "committed");
    const codexNoEnvParsed = parseToml(await fs.readFile(sandbox.paths.codexConfigPath(), "utf8")) as Record<string, any>;
    assert.equal(codexNoEnvParsed.model_providers.pcc.experimental_bearer_token, localToken);
    assert.equal(codexNoEnvParsed.mcp_servers.pcc.http_headers.Authorization, `Bearer ${localToken}`);
    assert.equal("bearer_token" in codexNoEnvParsed.mcp_servers.pcc, false);

    // 2) Missing 三组验证：AGY MCP Missing、Claude 单文件缺失(.claude.json)、OpenCode 整目标 Missing
    await fs.rm(sandbox.paths.agyMcpConfigPath(), { force: true });
    await fs.rm(sandbox.paths.claudeJsonPath(), { force: true });
    await fs.rm(sandbox.paths.opencodeConfigPath(), { force: true });

    for (const [targetId, dims, missingPath] of [
      ["agy", ["mcp"], sandbox.paths.agyMcpConfigPath()],
      ["claude", ["providers", "mcp"], sandbox.paths.claudeJsonPath()],
      ["opencode", ["providers", "mcp"], sandbox.paths.opencodeConfigPath()],
    ] as Array<[ManagedTargetId, TakeoverDimension[], string]>) {
      const prev = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId,
        dimensions: dims,
      });
      assert.equal(prev.allowed, true);
      if (!prev.allowed) throw new Error("unexpected");
      const targetDiff = prev.files.find((f) => f.path === missingPath);
      assert.equal(targetDiff?.existed, false); // 预览标记原不存在
      assert.equal(targetDiff?.willCreate, true); // 显式将新建

      const tk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: `op-tc002-missing-tk-${targetId}`,
        targetId,
        dimensions: dims,
        expectedFiles: prev.expectedFiles,
      });
      assert.equal(tk.status, "committed");
      if (tk.status !== "committed") throw new Error("unexpected");
      assert.equal((await readFileAnchor(missingPath)).existed, true); // 新建成功

      const manifest = await readSnapshotManifest(sandbox.paths.snapshotDir(tk.snapshotId));
      const missingEntry = manifest.files.find((f) => f.originalPath === missingPath);
      assert.equal(missingEntry?.existed, false); // manifest 准确记录 existed=false

      // 首次还原：物理删除新建的文件
      const rs1 = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
        opId: `op-tc002-missing-rs1-${targetId}`,
        snapshotId: tk.snapshotId,
      });
      assert.equal(rs1.status, "restored");
      assert.equal((await readFileAnchor(missingPath)).existed, false); // 已物理删除

      // 合法新 opId 二次还原：直接 idempotent 且零写盘
      sandbox.clearWriteEvents();
      const rs2 = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
        opId: `op-tc002-missing-rs2-${targetId}`,
        snapshotId: tk.snapshotId,
      });
      assert.equal(rs2.status, "idempotent");
      assert.equal(sandbox.writeEvents.length, 0);
    }

    // 3) 反面校验：仅追加 provider.pcc 定义但未切活动指针不得标 TakenOver
    await fs.writeFile(
      sandbox.paths.codexConfigPath(),
      [
        'model_provider = "openai"',
        "[model_providers.pcc]",
        'base_url = "http://127.0.0.1:3461/v1"',
        'wire_api = "responses"',
        'env_key = "PASEO_CC_GATEWAY_TOKEN"',
      ].join("\n"),
      "utf8",
    );
    const scanCodex = await sandbox.host.invokeRpc<
      { targetId: ManagedTargetId },
      { ok: true; targets: TargetInspection[] }
    >("pcc.cli.scan", { targetId: "codex" });
    assert.notEqual(scanCodex.targets[0]?.status, "TakenOver");
    assert.equal(scanCodex.targets[0]?.status, "Drifted");
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// TC-PCC-pcc-003 · 预览漂移、串行与接管故障
// ============================================================================
test("TC-PCC-pcc-003 · PREVIEW_STALE、PARSE_ERROR、GATEWAY_NOT_READY、并发互斥与接管回滚", async () => {
  const sandbox = await createTestSandbox({ runId: "tc003" });
  try {
    await seedData001MigratableAll(sandbox.paths);
    const runtime = sandbox.createServer({ initialPort: 3461 });
    await runtime.readyPromise;

    // 1) PREVIEW_STALE（Claude 两文件改 1 字节 / 存在->删除 / 缺失->创建；以及 Pi 三文件复核）
    for (const [targetId, dims, mutateFn] of [
      [
        "claude",
        ["providers", "mcp"],
        async () => {
          const prev = await fs.readFile(sandbox.paths.claudeSettingsPath(), "utf8");
          await fs.writeFile(sandbox.paths.claudeSettingsPath(), `${prev}\n`, "utf8"); // 仅改 1 字节
        },
      ],
      [
        "claude",
        ["providers", "mcp"],
        async () => {
          await fs.rm(sandbox.paths.claudeJsonPath(), { force: true }); // 存在 -> 删除
        },
      ],
      [
        "claude",
        ["providers", "mcp"],
        async () => {
          await fs.writeFile(sandbox.paths.claudeJsonPath(), '{"mcpServers":{}}\n', "utf8"); // 缺失 -> 创建
        },
      ],
      [
        "pi",
        ["providers", "mcp"],
        async () => {
          const prev = await fs.readFile(sandbox.paths.piSettingsPath(), "utf8");
          await fs.writeFile(sandbox.paths.piSettingsPath(), `${prev} `, "utf8"); // Pi 3 文件改 1 字节
        },
      ],
    ] as Array<[ManagedTargetId, TakeoverDimension[], () => Promise<void>]>) {
      const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId,
        dimensions: dims,
      });
      assert.equal(preview.allowed, true);
      if (!preview.allowed) throw new Error("unexpected");
      await mutateFn(); // 制造漂移
      const beforeRejectDisk = await captureFileAnchors(preview.expectedFiles.map((f) => f.path));
      sandbox.clearWriteEvents();
      const res = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: `op-tc003-stale-${targetId}-${Math.random().toString(16).slice(2, 6)}`,
        targetId,
        dimensions: dims,
        expectedFiles: preview.expectedFiles,
      });
      assert.equal(res.status, "rejected");
      if (res.status === "rejected") assert.equal(res.code, "PREVIEW_STALE");
      assert.equal(sandbox.writeEvents.length, 0); // 零目标写且零 journal 写
      assert.deepEqual(await captureFileAnchors(preview.expectedFiles.map((f) => f.path)), beforeRejectDisk);
    }

    // 2) OpenCode 坏 JSON -> PARSE_ERROR（零目标写）
    await fs.writeFile(sandbox.paths.opencodeConfigPath(), "{", "utf8");
    sandbox.clearWriteEvents();
    const badOcPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "opencode",
      dimensions: ["providers", "mcp"],
    });
    assert.equal(badOcPreview.allowed, false);
    if (!badOcPreview.allowed) assert.equal(badOcPreview.code, "PARSE_ERROR");
    const badOcTk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-tc003-parse-err",
      targetId: "opencode",
      dimensions: ["providers", "mcp"],
      expectedFiles: [await readFileAnchor(sandbox.paths.opencodeConfigPath())],
    });
    assert.equal(badOcTk.status, "rejected");
    if (badOcTk.status === "rejected") assert.equal(badOcTk.code, "PARSE_ERROR");
    assert.equal(sandbox.writeEvents.length, 0);

    // 3) 停网关 -> GATEWAY_NOT_READY
    await runtime.httpServer.stop();
    const notReadyPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "agy",
      dimensions: ["mcp"],
    });
    assert.equal(notReadyPreview.allowed, false);
    if (!notReadyPreview.allowed) assert.equal(notReadyPreview.code, "GATEWAY_NOT_READY");
    await runtime.restartHttp(3461); // 恢复网关监听

    // 4) 同目标并发互斥 CONCURRENT_OP + 跨目标并行提交 journal 零丢失
    await seedData001MigratableAll(sandbox.paths);
    const claudePreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers", "mcp"],
    });
    assert.equal(claudePreview.allowed, true);
    if (!claudePreview.allowed) throw new Error("unexpected");

    const lockReached = createDeferred();
    const releaseLock = createDeferred();
    const unsubLock = sandbox.faults.addRule({
      stage: "lock_entered",
      opId: "op-tc003-conc-1",
      maxHits: 1,
      onHit: async () => {
        lockReached.resolve();
        await releaseLock.promise;
      },
    });
    const firstPromise = sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-tc003-conc-1",
      targetId: "claude",
      dimensions: ["providers", "mcp"],
      expectedFiles: claudePreview.expectedFiles,
    });
    await lockReached.promise; // 确保首个请求已持有目标锁
    const secondRes = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-tc003-conc-2",
      targetId: "claude",
      dimensions: ["providers", "mcp"],
      expectedFiles: claudePreview.expectedFiles,
    });
    assert.equal(secondRes.status, "rejected");
    if (secondRes.status === "rejected") assert.equal(secondRes.code, "CONCURRENT_OP");
    releaseLock.resolve(); // 释放首个请求
    unsubLock();
    const firstRes = await firstPromise;
    assert.equal(firstRes.status, "committed");

    // 跨目标（AGY 与 Paseo）并发提交，校验 tx-journal.json 两个 opId 终态均完整保存
    const [agyPrev, paseoPrev] = await Promise.all([
      sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", { targetId: "agy", dimensions: ["mcp"] }),
      sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", { targetId: "paseo", dimensions: ["providers"] }),
    ]);
    assert.equal(agyPrev.allowed && paseoPrev.allowed, true);
    if (!agyPrev.allowed || !paseoPrev.allowed) throw new Error("unexpected");
    const [agyTk, paseoTk] = await Promise.all([
      sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: "op-tc003-parallel-agy",
        targetId: "agy",
        dimensions: ["mcp"],
        expectedFiles: agyPrev.expectedFiles,
      }),
      sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: "op-tc003-parallel-paseo",
        targetId: "paseo",
        dimensions: ["providers"],
        expectedFiles: paseoPrev.expectedFiles,
      }),
    ]);
    assert.equal(agyTk.status, "committed");
    assert.equal(paseoTk.status, "committed");
    const txAgy = await sandbox.host.invokeRpc<unknown, { found: boolean; tx?: { state: string } }>("pcc.tx.get", {
      opId: "op-tc003-parallel-agy",
    });
    const txPaseo = await sandbox.host.invokeRpc<unknown, { found: boolean; tx?: { state: string } }>("pcc.tx.get", {
      opId: "op-tc003-parallel-paseo",
    });
    assert.equal(txAgy.found && txAgy.tx?.state === "committed", true);
    assert.equal(txPaseo.found && txPaseo.tx?.state === "committed", true);

    // 5) 单点故障矩阵：SNAPSHOT_FAILED / JOURNAL_INIT_FAILED / 第二文件写失败->rolled_back / 读回失败->rolled_back / 回滚失败->rollback_failed
    const runIsolatedTakeoverFault = async (
      caseName: string,
      setupFault: (opId: string) => void,
      assertFn: (res: TakeoverOutput, before: Awaited<ReturnType<typeof captureFileAnchors>>) => Promise<void>,
    ): Promise<void> => {
      await seedData001MigratableAll(sandbox.paths);
      sandbox.faults.clear();
      const prev = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: "claude",
        dimensions: ["providers", "mcp"],
      });
      assert.equal(prev.allowed, true);
      if (!prev.allowed) throw new Error("unexpected");
      const before = await captureFileAnchors(prev.expectedFiles.map((f) => f.path));
      const opId = `op-tc003-${caseName}`;
      setupFault(opId);
      const res = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId,
        targetId: "claude",
        dimensions: ["providers", "mcp"],
        expectedFiles: prev.expectedFiles,
      });
      await assertFn(res, before);
      sandbox.faults.clear();
    };

    await runIsolatedTakeoverFault(
      "snap-fail",
      (opId) => {
        sandbox.faults.addRule({ stage: "snapshot_create", opId, onHit: () => { throw new Error("ENOSPC_SNAPSHOT"); } });
      },
      async (res, before) => {
        assert.equal(res.status, "rejected");
        if (res.status === "rejected") assert.equal(res.code, "SNAPSHOT_FAILED");
        assert.deepEqual(await captureFileAnchors(before.map((b) => b.path)), before);
      },
    );

    await runIsolatedTakeoverFault(
      "journal-init-fail",
      (opId) => {
        sandbox.faults.addRule({ stage: "journal_init", opId, onHit: () => { throw new Error("EIO_JOURNAL_INIT"); } });
      },
      async (res, before) => {
        assert.equal(res.status, "rejected");
        if (res.status === "rejected") assert.equal(res.code, "JOURNAL_INIT_FAILED");
        assert.deepEqual(await captureFileAnchors(before.map((b) => b.path)), before);
      },
    );

    await runIsolatedTakeoverFault(
      "second-file-fail",
      (opId) => {
        sandbox.faults.addRule({ stage: "file_write", opId, fileIndex: 1, onHit: () => { throw new Error("EIO_SECOND_FILE"); } });
      },
      async (res, before) => {
        assert.equal(res.status, "rolled_back");
        assert.deepEqual(await captureFileAnchors(before.map((b) => b.path)), before); // 首文件已反向回滚
      },
    );

    await runIsolatedTakeoverFault(
      "verify-fail",
      (opId) => {
        sandbox.faults.addRule({ stage: "verify_effective", opId, onHit: () => { throw new Error("EFFECTIVE_VERIFY_MISMATCH"); } });
      },
      async (res, before) => {
        assert.equal(res.status, "rolled_back");
        assert.deepEqual(await captureFileAnchors(before.map((b) => b.path)), before); // 两文件均已反向回滚
      },
    );

    await runIsolatedTakeoverFault(
      "rollback-fail",
      (opId) => {
        sandbox.faults.addRule({ stage: "file_write", opId, fileIndex: 1, onHit: () => { throw new Error("EIO_WRITE_2"); } });
        sandbox.faults.addRule({ stage: "rollback_restore", opId, onHit: () => { throw new Error("EIO_ROLLBACK"); } });
      },
      async (res) => {
        assert.equal(res.status, "rollback_failed");
        if (res.status === "rollback_failed") {
          assert.ok(res.snapshotPath.includes(res.snapshotId)); // 提供快照路径供人工恢复
          const tx = await sandbox.host.invokeRpc<unknown, { found: boolean; tx?: { state: string } }>("pcc.tx.get", {
            opId: res.opId,
          });
          assert.equal(tx.tx?.state, "rollback_failed");
        }
      },
    );
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// TC-PCC-pcc-004 · 还原双前像隔离与坏快照预检
// ============================================================================
test("TC-PCC-pcc-004 · 双前像隔离、SNAPSHOT_CORRUPT、PRE_IMAGE_FAILED 与还原失败回滚", async () => {
  const sandbox = await createTestSandbox({ runId: "tc004" });
  try {
    await seedData001MigratableAll(sandbox.paths);
    // 让 Claude 的 .claude.json 原本缺失，以同时覆盖“删除原 Missing 项后在第二文件故障”场景
    await fs.rm(sandbox.paths.claudeJsonPath(), { force: true });
    const runtime = sandbox.createServer({ initialPort: 3461 });
    await runtime.readyPromise;

    const claudeFiles = [sandbox.paths.claudeSettingsPath(), sandbox.paths.claudeJsonPath()];
    const originalBeforeTakeover = await captureFileAnchors(claudeFiles); // 记录最原始锚点（.claude.json existed=false）

    const prev = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers", "mcp"],
    });
    assert.equal(prev.allowed, true);
    if (!prev.allowed) throw new Error("unexpected");
    const tk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-tc004-takeover",
      targetId: "claude",
      dimensions: ["providers", "mcp"],
      expectedFiles: prev.expectedFiles,
    });
    assert.equal(tk.status, "committed");
    if (tk.status !== "committed") throw new Error("unexpected");
    const sourceSnapshotId = tk.snapshotId;
    const sourceSnapshotDir = sandbox.paths.snapshotDir(sourceSnapshotId);

    // 接管后再修改一处合法无关值作为“还原前像”的独特状态
    const currentSettings = JSON.parse(await fs.readFile(sandbox.paths.claudeSettingsPath(), "utf8"));
    currentSettings.userEditedAfterTakeover = "keep-in-pre-restore-image";
    await fs.writeFile(sandbox.paths.claudeSettingsPath(), `${JSON.stringify(currentSettings, null, 2)}\n`, "utf8");
    const preRestoreExpectedAnchors = await captureFileAnchors(claudeFiles); // 期望回滚至该还原前像

    // 1) 源快照 blob 篡改 1 字节 & 移除 blob -> 均拒绝 SNAPSHOT_CORRUPT（零目标写、零前像创建）
    const sourceManifest = await readSnapshotManifest(sourceSnapshotDir);
    const firstBlobEntry = sourceManifest.files.find((f) => f.blobName !== null)!;
    const blobFullPath = path.join(sourceSnapshotDir, firstBlobEntry.blobName!);
    const originalBlobBytes = await fs.readFile(blobFullPath);

    // 1a) 篡改 1 字节
    await fs.writeFile(blobFullPath, Buffer.concat([originalBlobBytes, Buffer.from("X")]));
    const snapsBeforeCorrupt = (await sandbox.host.invokeRpc<unknown, { snapshots: unknown[] }>("pcc.cli.snapshots", {})).snapshots.length;
    sandbox.clearWriteEvents();
    const corruptRes1 = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
      opId: "op-tc004-corrupt-tamper",
      snapshotId: sourceSnapshotId,
    });
    assert.equal(corruptRes1.status, "rejected");
    if (corruptRes1.status === "rejected") assert.equal(corruptRes1.code, "SNAPSHOT_CORRUPT");
    assert.equal(sandbox.writeEvents.length, 0);
    assert.equal((await sandbox.host.invokeRpc<unknown, { snapshots: unknown[] }>("pcc.cli.snapshots", {})).snapshots.length, snapsBeforeCorrupt);

    // 1b) 移除 blob 文件
    await fs.rm(blobFullPath);
    const corruptRes2 = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
      opId: "op-tc004-corrupt-missing",
      snapshotId: sourceSnapshotId,
    });
    assert.equal(corruptRes2.status, "rejected");
    if (corruptRes2.status === "rejected") assert.equal(corruptRes2.code, "SNAPSHOT_CORRUPT");
    await fs.writeFile(blobFullPath, originalBlobBytes, { mode: 0o600 }); // 复原合法源快照

    // 2) PRE_IMAGE_FAILED 与 JOURNAL_INIT_FAILED 零目标写
    sandbox.faults.addRule({
      stage: "restore_pre_image",
      opId: "op-tc004-pre-image-fail",
      onHit: () => { throw new Error("ENOSPC_PRE_IMAGE"); },
    });
    const preImgFail = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
      opId: "op-tc004-pre-image-fail",
      snapshotId: sourceSnapshotId,
    });
    assert.equal(preImgFail.status, "rejected");
    if (preImgFail.status === "rejected") assert.equal(preImgFail.code, "PRE_IMAGE_FAILED");
    assert.deepEqual(await captureFileAnchors(claudeFiles), preRestoreExpectedAnchors);
    sandbox.faults.clear();

    sandbox.faults.addRule({
      stage: "journal_init",
      opId: "op-tc004-journal-fail",
      onHit: () => { throw new Error("EIO_RESTORE_JOURNAL_INIT"); },
    });
    const jInitFail = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
      opId: "op-tc004-journal-fail",
      snapshotId: sourceSnapshotId,
    });
    assert.equal(jInitFail.status, "rejected");
    if (jInitFail.status === "rejected") assert.equal(jInitFail.code, "JOURNAL_INIT_FAILED");
    assert.deepEqual(await captureFileAnchors(claudeFiles), preRestoreExpectedAnchors);
    sandbox.faults.clear();

    // 3) 还原第二文件失败 -> rolled_back_to_pre_restore（磁盘 100% 匹配 preRestoreImage，原 Missing 项恢复存在，源快照不变）
    sandbox.faults.addRule({
      stage: "restore_file",
      opId: "op-tc004-restore-mid-fail",
      fileIndex: 1,
      onHit: () => { throw new Error("EIO_RESTORE_FILE_2"); },
    });
    const midFail = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
      opId: "op-tc004-restore-mid-fail",
      snapshotId: sourceSnapshotId,
    });
    assert.equal(midFail.status, "rolled_back_to_pre_restore");
    if (midFail.status !== "rolled_back_to_pre_restore") throw new Error("unexpected");
    assert.notEqual(midFail.preRestoreImageId, sourceSnapshotId); // 两份快照 ID 独立不同
    assert.deepEqual(await captureFileAnchors(claudeFiles), preRestoreExpectedAnchors); // 100% 回到还原开始前像
    const verifySourceStillIntact = await runtime.ctx.snapshots.verifyIntegrity(sourceSnapshotId);
    assert.equal(verifySourceStillIntact.ok, true); // 源快照保持不可变
    sandbox.faults.clear();

    // 4) 还原失败 + 二次回滚再失败 -> rollback_failed 且返回双路径
    sandbox.faults.addRule({
      stage: "restore_file",
      opId: "op-tc004-double-fail",
      fileIndex: 1,
      onHit: () => { throw new Error("EIO_RESTORE_2"); },
    });
    sandbox.faults.addRule({
      stage: "rollback_restore",
      opId: "op-tc004-double-fail",
      onHit: () => { throw new Error("EIO_ROLLBACK_TO_PRE_RESTORE"); },
    });
    const dblFail = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
      opId: "op-tc004-double-fail",
      snapshotId: sourceSnapshotId,
    });
    assert.equal(dblFail.status, "rollback_failed");
    if (dblFail.status === "rollback_failed") {
      assert.ok(dblFail.sourceSnapshotPath.includes(sourceSnapshotId));
      assert.ok(dblFail.preRestoreImagePath.includes(dblFail.preRestoreImageId));
    }
    sandbox.faults.clear();

    // 5) 正常还原 -> restored（与源快照 100% 一致）+ 新 opId 重发 -> idempotent 零写
    const okRestore = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
      opId: "op-tc004-restore-ok",
      snapshotId: sourceSnapshotId,
    });
    assert.equal(okRestore.status, "restored");
    assert.deepEqual(await captureFileAnchors(claudeFiles), originalBeforeTakeover); // 100% 匹配源快照（含删除新建的 .claude.json）

    sandbox.clearWriteEvents();
    const idem = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
      opId: "op-tc004-restore-idem",
      snapshotId: sourceSnapshotId,
    });
    assert.equal(idem.status, "idempotent");
    assert.equal(sandbox.writeEvents.length, 0); // 幂等跳过零写盘
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// TC-PCC-pcc-005 · 终态 journal 持久化失败、activeInProcess 与 Unknown 对账全矩阵
// ============================================================================
test("TC-PCC-pcc-005 · 终态 journal 重试与双失败、activeInProcess 屏障及 Unknown 对账全矩阵", async () => {
  const sandbox = await createTestSandbox({ runId: "tc005" });
  try {
    await seedData001MigratableAll(sandbox.paths);
    const runtime = sandbox.createServer({ initialPort: 3461 });
    await runtime.readyPromise;

    // 1) Takeover 3 种终态（committed / rolled_back / rollback_failed）的首次失败后成功 vs 两次均失败
    const runTakeoverTerminalMatrix = async (
      finalKind: "committed" | "rolled_back" | "rollback_failed",
      failBothAttempts: boolean,
    ) => {
      await seedData001MigratableAll(sandbox.paths);
      sandbox.faults.clear();
      const prev = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: "claude",
        dimensions: ["providers", "mcp"],
      });
      assert.equal(prev.allowed, true);
      if (!prev.allowed) throw new Error("unexpected");
      const opId = `op-tc005-tk-${finalKind}-${failBothAttempts ? "both" : "once"}`;

      if (finalKind === "rolled_back" || finalKind === "rollback_failed") {
        sandbox.faults.addRule({ stage: "file_write", opId, fileIndex: 1, onHit: () => { throw new Error("EIO_W2"); } });
      }
      if (finalKind === "rollback_failed") {
        sandbox.faults.addRule({ stage: "rollback_restore", opId, onHit: () => { throw new Error("EIO_RB"); } });
      }
      sandbox.faults.addRule({
        stage: "journal_terminal",
        opId,
        attempt: 1,
        onHit: () => { throw new Error("EIO_JOURNAL_TERM_1"); },
      });
      if (failBothAttempts) {
        sandbox.faults.addRule({
          stage: "journal_terminal",
          opId,
          attempt: 2,
          onHit: () => { throw new Error("EIO_JOURNAL_TERM_2"); },
        });
      }

      const res = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId,
        targetId: "claude",
        dimensions: ["providers", "mcp"],
        expectedFiles: prev.expectedFiles,
      });

      const txRec = await sandbox.host.invokeRpc<unknown, { found: boolean; activeInProcess: boolean; tx?: { state: string } }>(
        "pcc.tx.get",
        { opId },
      );
      assert.equal(txRec.found, true);
      assert.equal(txRec.activeInProcess, false);
      if (failBothAttempts) {
        assert.equal(res.status, "unknown_journal_persist_failed");
        if (res.status === "unknown_journal_persist_failed") {
          assert.equal(res.attemptedFinalState, finalKind);
          assert.ok(res.snapshotPath.includes(res.snapshotId));
        }
        assert.equal(txRec.tx?.state, "in_progress"); // 两次均失败磁盘仍保留 in_progress
      } else {
        assert.equal(res.status, finalKind);
        assert.equal(txRec.tx?.state, finalKind); // 第二次持久化成功后才确定终态
      }
    };

    for (const finalKind of ["committed", "rolled_back", "rollback_failed"] as const) {
      await runTakeoverTerminalMatrix(finalKind, false);
      await runTakeoverTerminalMatrix(finalKind, true);
    }

    // 2) Restore 3 种终态的首次失败后成功 vs 两次均失败
    const runRestoreTerminalMatrix = async (
      finalKind: "committed" | "rolled_back" | "rollback_failed",
      failBothAttempts: boolean,
    ) => {
      await seedData001MigratableAll(sandbox.paths);
      sandbox.faults.clear();
      const prev = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
        targetId: "claude",
        dimensions: ["providers", "mcp"],
      });
      if (!prev.allowed) throw new Error("unexpected");
      const tk = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: `op-tc005-seed-rs-${finalKind}-${failBothAttempts}`,
        targetId: "claude",
        dimensions: ["providers", "mcp"],
        expectedFiles: prev.expectedFiles,
      });
      if (tk.status !== "committed") throw new Error("unexpected");

      const opId = `op-tc005-rs-${finalKind}-${failBothAttempts ? "both" : "once"}`;
      if (finalKind === "rolled_back" || finalKind === "rollback_failed") {
        sandbox.faults.addRule({ stage: "restore_file", opId, fileIndex: 1, onHit: () => { throw new Error("EIO_RS2"); } });
      }
      if (finalKind === "rollback_failed") {
        sandbox.faults.addRule({ stage: "rollback_restore", opId, onHit: () => { throw new Error("EIO_RSRB"); } });
      }
      sandbox.faults.addRule({
        stage: "journal_terminal",
        opId,
        attempt: 1,
        onHit: () => { throw new Error("EIO_RS_TERM_1"); },
      });
      if (failBothAttempts) {
        sandbox.faults.addRule({
          stage: "journal_terminal",
          opId,
          attempt: 2,
          onHit: () => { throw new Error("EIO_RS_TERM_2"); },
        });
      }

      const res = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
        opId,
        snapshotId: tk.snapshotId,
      });
      const txRec = await sandbox.host.invokeRpc<unknown, { found: boolean; tx?: { state: string } }>("pcc.tx.get", { opId });
      if (failBothAttempts) {
        assert.equal(res.status, "unknown_journal_persist_failed");
        if (res.status === "unknown_journal_persist_failed") {
          assert.equal(res.attemptedFinalState, finalKind);
          assert.ok(res.sourceSnapshotPath.includes(tk.snapshotId));
          assert.ok(res.preRestoreImagePath.includes(res.preRestoreImageId));
        }
        assert.equal(txRec.tx?.state, "in_progress");
      } else {
        const expectedStatus = finalKind === "committed" ? "restored" : finalKind === "rolled_back" ? "rolled_back_to_pre_restore" : "rollback_failed";
        assert.equal(res.status, expectedStatus);
        assert.equal(txRec.tx?.state, finalKind);
      }
    };

    for (const finalKind of ["committed", "rolled_back", "rollback_failed"] as const) {
      await runRestoreTerminalMatrix(finalKind, false);
      await runRestoreTerminalMatrix(finalKind, true);
    }

    // 3) 暂停第二文件写 + MOCK-005 消费侧丢回包 -> 核验 activeInProcess=true 禁止重提 -> 放行后对账收敛 Done
    await seedData001MigratableAll(sandbox.paths);
    sandbox.faults.clear();
    const dropper = createMock005RpcDropper(sandbox.host.invokeRpc.bind(sandbox.host));
    const prevDrop = await dropper.invoke<{ targetId: ManagedTargetId; dimensions: TakeoverDimension[] }, PreviewTakeoverResult>(
      "pcc.cli.preview_takeover",
      { targetId: "claude", dimensions: ["providers", "mcp"] },
    );
    if (!prevDrop.allowed) throw new Error("unexpected");

    const file2Entered = createDeferred();
    const releaseFile2 = createDeferred();
    const opActive = "op-tc005-active-drop";
    sandbox.faults.addRule({
      stage: "file_write",
      opId: opActive,
      fileIndex: 1,
      maxHits: 1,
      onHit: async () => {
        file2Entered.resolve();
        await releaseFile2.promise;
      },
    });
    dropper.addRule({ rpcName: "pcc.cli.takeover", opId: opActive, mode: "drop_response" });

    const inFlightCall = dropper
      .invoke("pcc.cli.takeover", {
        opId: opActive,
        targetId: "claude",
        dimensions: ["providers", "mcp"],
        expectedFiles: prevDrop.expectedFiles,
      })
      .catch((e: Error) => e);

    await file2Entered.promise; // 首文件已落盘，第二文件挂起中
    const txDuringFlight = await sandbox.host.invokeRpc<
      { opId: string },
      { found: boolean; activeInProcess: boolean; tx?: any }
    >("pcc.tx.get", { opId: opActive });
    assert.equal(txDuringFlight.activeInProcess, true); // 锁未释放前必须 activeInProcess=true
    const scanDuringFlight = (
      await sandbox.host.invokeRpc<{ targetId: ManagedTargetId }, { targets: TargetInspection[] }>("pcc.cli.scan", {
        targetId: "claude",
      })
    ).targets[0]!;
    const pendingOutcome = reconcileUnknownTransaction({
      kind: "takeover",
      txGet: txDuringFlight,
      scan: scanDuringFlight,
    });
    assert.equal(pendingOutcome.resolution, "pending_in_process"); // 保持待确认、禁止重提

    releaseFile2.resolve(); // 放行完成落盘，但消费侧被 MOCK-005 丢包
    const droppedErr = await inFlightCall;
    assert.ok(droppedErr instanceof Error && droppedErr.message.includes("RPC_RESPONSE_DROPPED"));
    assert.equal(dropper.records.length, 1);
    assert.equal(dropper.records[0]?.deliveredToServer, true);

    const txAfterFinish = await sandbox.host.invokeRpc<
      { opId: string },
      { found: boolean; activeInProcess: boolean; tx?: any }
    >("pcc.tx.get", { opId: opActive });
    const scanAfterFinish = (
      await sandbox.host.invokeRpc<{ targetId: ManagedTargetId }, { targets: TargetInspection[] }>("pcc.cli.scan", {
        targetId: "claude",
      })
    ).targets[0]!;
    const doneOutcome = reconcileUnknownTransaction({
      kind: "takeover",
      txGet: txAfterFinish,
      scan: scanAfterFinish,
    });
    assert.equal(doneOutcome.resolution, "done"); // 对账收敛为 Done

    // 4) Restore idempotent 回包丢失（found=false 且 activeInProcess=false 但磁盘已匹配源快照）-> 对账收敛 Done
    const sourceSnapId = txAfterFinish.tx.preOpSnapshotId as string;
    const sourceManifest = await readSnapshotManifest(sandbox.paths.snapshotDir(sourceSnapId));
    // 先正常还原 1 次使磁盘与源快照一致
    const rsNormal = await sandbox.host.invokeRpc<unknown, RestoreOutput>("pcc.cli.restore", {
      opId: "op-tc005-rs-normal",
      snapshotId: sourceSnapId,
    });
    assert.equal(rsNormal.status, "restored");
    // 二次重发为 idempotent（零 journal），同时丢弃回包
    const opIdemDrop = "op-tc005-rs-idem-drop";
    dropper.addRule({ rpcName: "pcc.cli.restore", opId: opIdemDrop, mode: "drop_response" });
    await assert.rejects(
      () => dropper.invoke("pcc.cli.restore", { opId: opIdemDrop, snapshotId: sourceSnapId }),
      /RPC_RESPONSE_DROPPED/,
    );
    const txIdem = await sandbox.host.invokeRpc<
      { opId: string },
      { found: boolean; activeInProcess: boolean; tx?: any }
    >("pcc.tx.get", { opId: opIdemDrop });
    assert.equal(txIdem.found, false); // idempotent 零写盘故无 journal
    const scanIdem = (
      await sandbox.host.invokeRpc<{ targetId: ManagedTargetId }, { targets: TargetInspection[] }>("pcc.cli.scan", {
        targetId: "claude",
      })
    ).targets[0]!;
    const idemOutcome = reconcileUnknownTransaction({
      kind: "restore",
      txGet: txIdem,
      scan: scanIdem,
      sourceSnapshotManifest: sourceManifest,
    });
    assert.equal(idemOutcome.resolution, "done"); // 规则 4 精准命中 Done

    // 5) 补齐 reconcileUnknownTransaction 规则 2 / 3 / 4 剩余全矩阵分支断言
    const fakeEntryBase = {
      opId: "op-matrix",
      targetId: "claude" as const,
      preOpSnapshotId: "snap-pre",
      preOpSnapshotPath: "/tmp/snap-pre",
      sourceSnapshotId: "snap-src",
      sourceSnapshotPath: "/tmp/snap-src",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    };
    // 规则 2：终态 rolled_back / rollback_failed
    assert.equal(
      reconcileUnknownTransaction({
        kind: "takeover",
        txGet: { found: true, activeInProcess: false, tx: { ...fakeEntryBase, kind: "takeover", state: "rolled_back" } },
        scan: scanIdem,
      }).resolution,
      "ready_retry",
    );
    const rbFailOutcome = reconcileUnknownTransaction({
      kind: "restore",
      txGet: { found: true, activeInProcess: false, tx: { ...fakeEntryBase, kind: "restore", state: "rollback_failed" } },
      scan: scanIdem,
    });
    assert.equal(rbFailOutcome.resolution, "manual_recovery");
    if (rbFailOutcome.resolution === "manual_recovery") {
      assert.equal(rbFailOutcome.sourceSnapshotPath, "/tmp/snap-src");
      assert.equal(rbFailOutcome.preOpSnapshotPath, "/tmp/snap-pre");
    }

    // 规则 3：in_progress 混合半态 -> manual_recovery，匹配前像 -> ready_retry，有效接管/匹配源 -> done
    assert.equal(
      reconcileUnknownTransaction({
        kind: "takeover",
        txGet: { found: true, activeInProcess: false, tx: { ...fakeEntryBase, kind: "takeover", state: "in_progress" } },
        scan: { ...scanIdem, status: "TakenOver" },
        effectiveConfigOk: true,
      }).resolution,
      "done",
    );
    assert.equal(
      reconcileUnknownTransaction({
        kind: "takeover",
        txGet: { found: true, activeInProcess: false, tx: { ...fakeEntryBase, kind: "takeover", state: "in_progress" } },
        scan: scanIdem,
        effectiveConfigOk: false,
        preOpSnapshotManifest: sourceManifest,
      }).resolution,
      "ready_retry",
    );
    assert.equal(
      reconcileUnknownTransaction({
        kind: "takeover",
        txGet: { found: true, activeInProcess: false, tx: { ...fakeEntryBase, kind: "takeover", state: "in_progress" } },
        scan: scanIdem,
        effectiveConfigOk: false,
      }).resolution,
      "manual_recovery",
    );
    assert.equal(
      reconcileUnknownTransaction({
        kind: "restore",
        txGet: { found: true, activeInProcess: false, tx: { ...fakeEntryBase, kind: "restore", state: "in_progress" } },
        scan: scanIdem,
        sourceSnapshotManifest: sourceManifest,
      }).resolution,
      "done",
    );
    assert.equal(
      reconcileUnknownTransaction({
        kind: "restore",
        txGet: { found: true, activeInProcess: false, tx: { ...fakeEntryBase, kind: "restore", state: "in_progress" } },
        scan: scanIdem,
        preOpSnapshotManifest: sourceManifest,
      }).resolution,
      "ready_retry",
    );
    const rsHalf = reconcileUnknownTransaction({
      kind: "restore",
      txGet: { found: true, activeInProcess: false, tx: { ...fakeEntryBase, kind: "restore", state: "in_progress" } },
      scan: scanIdem,
    });
    assert.equal(rsHalf.resolution, "manual_recovery");
    if (rsHalf.resolution === "manual_recovery") {
      assert.equal(rsHalf.sourceSnapshotPath, "/tmp/snap-src");
      assert.equal(rsHalf.preOpSnapshotPath, "/tmp/snap-pre");
    }

    // 规则 4：found=false（未送达 / 前置拒绝）takeover 未变->ready_retry、已变->drifted_repreview；restore 不匹配->ready_retry
    dropper.addRule({ rpcName: "pcc.cli.takeover", opId: "op-tc005-not-delivered", mode: "block_before_delivery" });
    await assert.rejects(
      () =>
        dropper.invoke("pcc.cli.takeover", {
          opId: "op-tc005-not-delivered",
          targetId: "claude",
          dimensions: ["providers"],
          expectedFiles: scanIdem.files,
        }),
      /RPC_TRANSPORT_LOST_BEFORE_DELIVERY/,
    );
    const txNotDelivered = await sandbox.host.invokeRpc<{ opId: string }, { found: boolean; activeInProcess: boolean }>(
      "pcc.tx.get",
      { opId: "op-tc005-not-delivered" },
    );
    assert.equal(txNotDelivered.found, false);
    assert.equal(
      reconcileUnknownTransaction({
        kind: "takeover",
        txGet: txNotDelivered,
        scan: scanIdem,
        expectedFiles: scanIdem.files,
      }).resolution,
      "ready_retry",
    );
    assert.equal(
      reconcileUnknownTransaction({
        kind: "takeover",
        txGet: txNotDelivered,
        scan: scanIdem,
        expectedFiles: [{ path: scanIdem.files[0]!.path, existed: true, sha256: "0".repeat(64) }],
      }).resolution,
      "drifted_repreview",
    );
    assert.equal(
      reconcileUnknownTransaction({
        kind: "restore",
        txGet: txNotDelivered,
        scan: { ...scanIdem, files: [{ path: scanIdem.files[0]!.path, existed: true, sha256: "f".repeat(64) }] },
        sourceSnapshotManifest: sourceManifest,
      }).resolution,
      "ready_retry",
    );
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// TC-PCC-pcc-006 · Vault 原子权限、chmod 失败拒绝、坏 JSON 零覆写与 Redactor
// ============================================================================
test("TC-PCC-pcc-006 · secrets.json 0700/0600 原子权限、收紧告警、chmod 失败与坏 JSON 拒绝及 Redactor", async () => {
  const sandbox = await createTestSandbox({ runId: "tc006" });
  try {
    const data003 = createData003SecretsFixture(sandbox.runId);
    const runtime = sandbox.createServer({ autoStartHttp: false });
    await runtime.readyPromise;
    const vault = runtime.ctx.secrets;
    const secretsPath = sandbox.paths.secretsPath();
    const ccDir = sandbox.paths.controlCenterDir();

    // 1) 首写与替换写入：核验每次临时文件与正式文件 0600、目录 0700
    sandbox.clearWriteEvents();
    await vault.set("provider:acct-1", "api_key", data003.apiKey);
    await vault.set("provider:acct-1", "api_key", data003.oauthAccess);
    assert.equal(vault.get("provider:acct-1"), data003.oauthAccess);
    assert.equal(await statPermissionMode(ccDir), 0o700);
    assert.equal(await statPermissionMode(secretsPath), 0o600);
    const tempWrites = sandbox.writeEvents.filter((e) => e.action === "write" && e.path.includes(".pcc-tmp-"));
    assert.ok(tempWrites.length >= 2);
    for (const ev of tempWrites) {
      assert.equal(ev.mode, 0o600, "所有临时文件创建权限必须严格为 0600");
    }

    // 2) 宽权限 0755 / 0644 seed -> reload 自动收紧至 0700 / 0600 并记录 warned=true
    await fs.chmod(ccDir, 0o755);
    await fs.chmod(secretsPath, 0o644);
    const tightened = await vault.reload();
    assert.equal(tightened.ok, true);
    if (tightened.ok) assert.equal(tightened.warned, true);
    assert.equal(await statPermissionMode(ccDir), 0o700);
    assert.equal(await statPermissionMode(secretsPath), 0o600);

    // 3) 注入目录与文件 chmod 失败 -> 读写均硬拒绝 SECRETS_PERM_ERROR，原字节 0 变化，主配置无旁路写
    await fs.chmod(ccDir, 0o755);
    const bytesBeforeChmodDirFail = await fs.readFile(secretsPath);
    sandbox.faults.addRule({
      stage: "chmod_dir",
      onHit: () => { throw new Error("EPERM_CHMOD_DIR"); },
    });
    const dirPermRes = await vault.reload();
    assert.equal(dirPermRes.ok, false);
    if (!dirPermRes.ok) assert.equal(dirPermRes.code, "SECRETS_PERM_ERROR");
    await assert.rejects(
      () => vault.set("provider:blocked", "api_key", data003.oauthRefresh),
      (err: unknown) => err instanceof VaultError && err.code === "SECRETS_PERM_ERROR",
    );
    assert.deepEqual(await fs.readFile(secretsPath), bytesBeforeChmodDirFail);
    assert.equal(await fs.stat(sandbox.paths.configPath()).catch(() => null), null); // 主配置无旁路写
    sandbox.faults.clear();
    await fs.chmod(ccDir, 0o700);
    assert.equal((await vault.reload()).ok, true); // 正常权限恢复对照

    // 文件 chmod 失败
    await fs.chmod(secretsPath, 0o644);
    const bytesBeforeChmodFileFail = await fs.readFile(secretsPath);
    sandbox.faults.addRule({
      stage: "chmod_file",
      onHit: () => { throw new Error("EPERM_CHMOD_FILE"); },
    });
    const filePermRes = await vault.reload();
    assert.equal(filePermRes.ok, false);
    if (!filePermRes.ok) assert.equal(filePermRes.code, "SECRETS_PERM_ERROR");
    await assert.rejects(
      () => vault.set("provider:blocked2", "api_key", data003.oauthRefresh),
      (err: unknown) => err instanceof VaultError && err.code === "SECRETS_PERM_ERROR",
    );
    assert.deepEqual(await fs.readFile(secretsPath), bytesBeforeChmodFileFail);
    sandbox.faults.clear();
    await fs.chmod(secretsPath, 0o600);

    // 4) 坏 JSON 字节 `{"keys":` -> 读/写/重载均报 SECRETS_CORRUPT，原字节与写入事件均 0 改动
    await fs.writeFile(secretsPath, data003.corruptJsonBytes, { mode: 0o600 });
    const corruptShaBefore = sha256Buffer(await fs.readFile(secretsPath));
    sandbox.clearWriteEvents();
    const corruptReload = await vault.reload();
    assert.equal(corruptReload.ok, false);
    if (!corruptReload.ok) assert.equal(corruptReload.code, "SECRETS_CORRUPT");
    await assert.rejects(
      () => vault.set("provider:after-corrupt", "api_key", data003.apiKey),
      (err: unknown) => err instanceof VaultError && err.code === "SECRETS_CORRUPT",
    );
    assert.equal(sha256Buffer(await fs.readFile(secretsPath)), corruptShaBefore); // 原字节 0 改动
    assert.equal(sandbox.writeEvents.length, 0); // 绝不覆写坏文件作假修复

    // 5) Redactor 全编码脱敏与短值（<8 字符）严格输出 ****
    const redactor = new Redactor();
    redactor.registerSecret(data003.apiKey);
    redactor.registerSecret(data003.shortSecret7);
    const encodedUrl = encodeURIComponent(data003.apiKey);
    const encodedB64 = Buffer.from(data003.apiKey, "utf8").toString("base64");
    const rawMsg = `key=${data003.apiKey} url=${encodedUrl} b64=${encodedB64} short=${data003.shortSecret7}`;
    const safeMsg = redactor.redactString(rawMsg);
    assert.equal(safeMsg.includes(data003.apiKey), false);
    assert.equal(safeMsg.includes(encodedUrl), false);
    assert.equal(safeMsg.includes(encodedB64), false);
    assert.equal(safeMsg.includes(data003.shortSecret7), false);
    assert.ok(safeMsg.includes("short=****"), `短值(<8)必须全掩码为 ****，实际=${safeMsg}`);
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// TC-PCC-pcc-008 · 端口冲突 <2s fail-fast、Settings 边界、loopback 鉴权、PluginCleanup 与共享视图
// ============================================================================
test("QI-03 QA2 · 动态端口占位报告实际绑定端口并可握手", async () => { // 防止测试误连接端口 0
  const sandbox = await createTestSandbox(); // 生命周期限本用例
  try {
    const port = await sandbox.occupyPort(0, "qi-dynamic"); // 由系统选取独占回环端口
    assert.ok(port.port > 0); // 句柄必须提供实际端口
    assert.equal((await port.verifyAlive()).alive, true); // 确认探活也使用实际端口
  } finally { // 保证匿名端口释放
    await sandbox.cleanup(); // 关闭本用例占位
  }
});

test("TC-PCC-pcc-008 · 动态端口占位冲突 <2s fail-fast、Settings 边界、回环鉴权、释端口与共享视图", async () => {
  const sandbox = await createTestSandbox({ runId: "tc008" });
  try {
    assert.equal(DEFAULT_GATEWAY_PORT, 3460); // 单独核对生产默认端口契约
    const occupied = await sandbox.occupyPort(0, "pcc-conflict"); // 唯一的动态端口专供冲突模拟
    const restartSlot = await sandbox.occupyPort(0, "pcc-restart"); // 预留另一个独立回环端口供重启
    const restartPort = restartSlot.port; // 记录操作系统分配的实际端口
    assert.equal((await occupied.verifyAlive()).alive, true); // 核对匿名占位服务确实存活

    const t0 = performance.now(); // 从发起实际绑定开始计时
    const runtime = sandbox.createServer({ initialPort: occupied.port }); // 只冲突测试拥有的端口
    await runtime.readyPromise; // 等待 fail-fast 返回
    const elapsedMs = performance.now() - t0;

    const conflictStatus = runtime.getStatus();
    assert.ok(elapsedMs < 2000, `端口冲突 fail-fast 必须 <2s，实际=${elapsedMs.toFixed(1)}ms`);
    assert.equal(conflictStatus.ready, false);
    assert.equal(conflictStatus.portConflict, true);
    assert.equal(conflictStatus.errorCode, "PORT_IN_USE");
    assert.equal(conflictStatus.activePort, null); // 严禁随机端口回退

    const stillAlive = await occupied.verifyAlive(); // 失败不得影响原占位
    assert.equal(stillAlive.alive, true); // 确认原监听保持存活
    assert.ok(stillAlive.reply.includes(`${occupied.pid}:${occupied.startedAt}`)); // 按身份确认仍是同一监听

    // 3) Settings v1 端口、请求体门禁与旧三字段向后兼容校验 + 非 loopback 地址硬拒绝
    assert.deepEqual(Object.keys(ControlCenterSettingsSchema.shape).sort(), [
      "maxGatewayBodyBytes",
      "port",
      "snapshotRetention",
      "syncPolicy",
    ]); // 仅暴露受控 4 字段（maxGatewayBodyBytes 向后兼容可选默认 16MB）
    const legacyThreeField = validateControlCenterSettings({
      port: 3460,
      snapshotRetention: 20,
      syncPolicy: "manual",
    });
    assert.equal(legacyThreeField.ok, true, "旧 3 字段配置必须零破坏向后兼容解析");
    if (legacyThreeField.ok) {
      assert.equal(legacyThreeField.value.maxGatewayBodyBytes, 16 * 1024 * 1024);
    }
    for (const badLimit of [0, 1024, 64 * 1024 - 1, 64 * 1024 * 1024 + 1, 1024 * 1024 + 0.5, "16mb", null]) {
      const check = validateControlCenterSettings({
        port: 3460,
        snapshotRetention: 20,
        syncPolicy: "manual",
        maxGatewayBodyBytes: badLimit,
      });
      assert.equal(check.ok, false, `非法 maxGatewayBodyBytes ${String(badLimit)} 必须拒绝`);
    }
    for (const okLimit of [64 * 1024, 16 * 1024 * 1024, 64 * 1024 * 1024]) {
      const check = validateControlCenterSettings({
        port: 3460,
        snapshotRetention: 20,
        syncPolicy: "manual",
        maxGatewayBodyBytes: okLimit,
      });
      assert.equal(check.ok, true, `合法边界 maxGatewayBodyBytes ${okLimit} 必须通过校验`);
    }
    for (const badPort of DATA_004_PORT_CASES.invalidPorts) {
      const check = validateControlCenterSettings({ port: badPort, snapshotRetention: 20, syncPolicy: "manual" });
      assert.equal(check.ok, false, `非法端口 ${badPort} 必须拒绝`);
    }
    for (const okPort of DATA_004_PORT_CASES.validBoundaryPorts) {
      const check = validateControlCenterSettings({ port: okPort, snapshotRetention: 20, syncPolicy: "manual" });
      assert.equal(check.ok, true, `合法边界端口 ${okPort} 必须通过校验`);
    }
    for (const emptyVal of DATA_004_PORT_CASES.emptyResetInputs) {
      const check = validateControlCenterSettings({ port: emptyVal, snapshotRetention: 20, syncPolicy: "manual" });
      assert.equal(check.ok, true);
      if (check.ok) assert.equal(check.value.port, DEFAULT_GATEWAY_PORT); // 清空恢复默认 3460
    }
    assert.equal(
      validateControlCenterSettings({ port: 3461, snapshotRetention: 20, syncPolicy: "manual", bindHost: "0.0.0.0" }).ok,
      false,
      "Settings strict 必须拒绝未知键 bindHost",
    );
    assert.throws(() => assertLoopbackBindHost("0.0.0.0"), /NON_LOOPBACK_FORBIDDEN/);
    assert.throws(
      () =>
        new LocalHttpServer({
          secrets: runtime.ctx.secrets,
          lifecycle: runtime.ctx.lifecycle,
          redactor: runtime.ctx.redactor,
          bindHost: "0.0.0.0",
        }),
      /NON_LOOPBACK_FORBIDDEN/,
    );

    // 4) 改用动态端口 重启 + Bearer 401/200 + 管理路由与未知 MCP 404 + Token 轮换旧值失效
    runtime.httpServer.registerPrefix("/v1/ping", async (_req, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    await restartSlot.close(); // 紧邻重启释放预留端口
    const restarted = await sandbox.host.invokeRpc<{ port: number }, RuntimeStatusView>("pcc.runtime.restart", {
      port: restartPort, // 从本用例预留端口启动
    });
    assert.equal(restarted.ready, true);
    assert.equal(restarted.activePort, restartPort); // 断言重启绑定预留端口
    assert.equal(restarted.bindHost, "127.0.0.1");

    const oldToken = runtime.ctx.secrets.getGatewayToken().token;
    assert.equal((await requestLocalHttp(restartPort, "/v1/ping")).statusCode, 401); // 无 Token 401
    assert.equal((await requestLocalHttp(restartPort, "/v1/ping", { Authorization: "Bearer wrong-token" })).statusCode, 401); // 错 Token 401
    assert.equal((await requestLocalHttp(restartPort, "/v1/ping", { Authorization: `Bearer ${oldToken}` })).statusCode, 200); // 正确 Token 200
    assert.equal((await requestLocalHttp(restartPort, "/pcc.cli.takeover", { Authorization: `Bearer ${oldToken}` })).statusCode, 404); // 管理路由 404
    assert.equal((await requestLocalHttp(restartPort, "/admin", { Authorization: `Bearer ${oldToken}` })).statusCode, 404); // /admin 404
    assert.equal(
      (await requestLocalHttp(restartPort, `/mcp/${DATA_004_PORT_CASES.unknownAgentName}`, { Authorization: `Bearer ${oldToken}` })).statusCode, // 仅向隔离的重启端口发探针
      404,
    ); // 未注册 agent 404

    // 轮换本地 Token：旧值 401、新值 200
    const rotated = await sandbox.host.invokeRpc<Record<string, never>, { ok: true; epoch: number; masked: string }>(
      "pcc.runtime.rotate_token",
      {},
    );
    assert.equal(rotated.ok, true);
    const newToken = runtime.ctx.secrets.getGatewayToken().token;
    assert.notEqual(newToken, oldToken);
    assert.equal((await requestLocalHttp(restartPort, "/v1/ping", { Authorization: `Bearer ${oldToken}` })).statusCode, 401); // 仅向隔离的重启端口发探针
    assert.equal((await requestLocalHttp(restartPort, "/v1/ping", { Authorization: `Bearer ${newToken}` })).statusCode, 200); // 仅向隔离的重启端口发探针

    // 5) PluginCleanup 彻底释放重启端口零残留
    await runtime.dispose();
    await assertLoopbackPortFree(restartPort); // 仅验证本用例拥有的端口

    // 6) ConfigStore.getEnabledMcpUpstreams() 与 shared/magpie-detect.ts isMagpieUrl() 契约校验
    await runtime.ctx.config.update("mcp", () => ({
      servers: {
        s1: { serverId: "s1", name: "Minimax", transport: "http", enabled: true, url: "http://127.0.0.1:3425/mcp/magpie/tools/minimax", configRevision: 3 },
        s2: { serverId: "s2", name: "DisabledOne", transport: "stdio", enabled: false, configRevision: 1 },
      },
    }));
    const enabledUpstreams = runtime.ctx.config.getEnabledMcpUpstreams();
    assert.equal(enabledUpstreams.length, 1);
    assert.equal(enabledUpstreams[0]?.serverId, "s1");
    assert.equal(enabledUpstreams[0]?.configRevision, 3);
    assert.equal(isMagpieUrl(enabledUpstreams[0]?.url), true);
    assert.equal(isMagpieUrl("http://localhost:3425/v1"), true);
    assert.equal(isMagpieUrl("http://127.0.0.1:3460/v1"), false);
    assert.equal(isMagpieUrl("https://api.example.com:3425/v1"), false);

    // 7) SandboxPathGuard 越界与软链逃逸阻断 + runner preflight/seed/cleanup(--resume) 自检
    await assert.rejects(
      () => writeFileAtomic(sandbox.sentinel.filePath, "escape", { writableRootGuard: sandbox.writableRootGuard }),
      /SANDBOX_ESCAPE_BLOCKED/,
    );
    const escapeLink = path.join(sandbox.homeDir, "escape-link.txt");
    await fs.symlink(sandbox.sentinel.filePath, escapeLink);
    await assert.rejects(
      () => writeFileAtomic(escapeLink, "escape-via-symlink", { writableRootGuard: sandbox.writableRootGuard }),
      /SANDBOX_ESCAPE_BLOCKED/,
    );
    await fs.unlink(escapeLink); // 清理测试软链

    const runnerRoot = path.join(sandbox.sandboxRoot, "runner-demo");
    const pf = await runPreflight({ runId: "tc008-runner", root: runnerRoot });
    assert.equal(pf.ok, true);
    const seededRun = await runSeed({ runId: "tc008-runner", root: runnerRoot, seed: 4242, variant: "six-states" });
    assert.ok(seededRun.manifest.createdIds.length > 0);
    const cl1 = await runCleanup({ runId: "tc008-runner", root: runnerRoot, manifestPath: seededRun.manifestPath });
    assert.equal(cl1.report.remainingErrors.length, 0);
    const cl2 = await runCleanup({
      runId: "tc008-runner",
      root: runnerRoot,
      manifestPath: seededRun.manifestPath,
      resume: true,
    });
    assert.equal(cl2.report.resumed, true);
    assert.equal(cl2.report.remainingErrors.length, 0);
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// CR 回归单测 · S03 / S04 / S05
// ============================================================================
test("CR-S03 · 接管预览结构化预脱敏：未导入 Vault 的无前缀旧凭据与未知格式 0 回显", async () => {
  const sandbox = await createTestSandbox({ runId: "cr-s03" }); // 创建独立沙箱
  try {
    const legacyPlainSecret = "custom-legacy-pass-98765"; // 无 sk- 前缀且未导入 Vault 的合成旧明文凭据
    const legacyHeaderSecret = "opaque-vendor-header-43210"; // 自定义敏感头中的未登记明文凭据
    const numericPassword = 987654321; // 非字符串数值型敏感值（修复 S03）
    const arraySecretToken = "arr-secret-val-654321"; // 数组型敏感字段中的明文凭据（修复 S03）
    const nestedSecretPin = 555666777; // 嵌套对象敏感字段中的数值凭据（修复 S03）
    const argFlagToken = "cli-arg-tok-888999"; // args 中 --token 后续凭据值（修复 S03）
    const argEqKey = "cli-arg-eqkey-112233"; // args 中 --api-key= 凭据值（修复 S03）
    const argKvSecret = "cli-arg-kvsec-445566"; // args 中 KEY=VALUE 敏感值（修复 S03）
    const argUrlPass = "cliurlpass778899"; // args 中 URL 凭据（修复 S03）
    await fs.mkdir(path.dirname(sandbox.paths.agyMcpConfigPath()), { recursive: true }); // 创建 AGY 配置目录
    await fs.writeFile(
      sandbox.paths.agyMcpConfigPath(),
      JSON.stringify(
        {
          mcpServers: {
            magpie: {
              url: "http://127.0.0.1:3425/mcp/agy",
              apiKey: legacyPlainSecret,
              password: numericPassword, // 数值型敏感键（无前缀、非字符串）
              tokens: [arraySecretToken, 222333444], // 数组型敏感键
              credentials: { pin: nestedSecretPin }, // 对象型敏感键
              args: [
                "--token",
                argFlagToken,
                `--api-key=${argEqKey}`,
                `MY_SECRET=${argKvSecret}`,
                `https://svc:${argUrlPass}@proxy.example.test/mcp?token=${argFlagToken}`,
              ], // 命令参数中的多形态凭据
              headers: {
                "X-Custom-Tenant-Auth": legacyHeaderSecret,
                Authorization: `CustomScheme ${legacyPlainSecret}`,
              },
            },
            keepOther: {
              url: "https://keep.example.com/mcp",
              headers: {
                "X-Partner-Key": legacyHeaderSecret,
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    ); // 写入含旧明文凭据（含非字符串数值/数组/对象与 args 凭据）与待删 magpie 项的 AGY 配置

    const runtime = sandbox.createServer({ initialPort: 0 }); // 启动数据面
    await runtime.readyPromise; // 等待就绪

    const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "agy",
      dimensions: ["mcp"],
    }); // 触发接管预览（删 magpie 项并重排 JSON）
    assert.equal(preview.allowed, true); // 预览允许
    const serialized = JSON.stringify(preview); // 序列化整个 preview RPC 响应做零回显检查
    assert.equal(serialized.includes(legacyPlainSecret), false, "preview RPC 严禁回显未导入 Vault 的旧明文凭据");
    assert.equal(serialized.includes(legacyHeaderSecret), false, "preview RPC 严禁回显自定义敏感头明文凭据");
    assert.equal(serialized.includes(String(numericPassword)), false, "preview RPC 严禁回显数值型 password");
    assert.equal(serialized.includes(arraySecretToken), false, "preview RPC 严禁回显数组型敏感字段值");
    assert.equal(serialized.includes("222333444"), false, "preview RPC 严禁回显数组型敏感字段中的数值项");
    assert.equal(serialized.includes(String(nestedSecretPin)), false, "preview RPC 严禁回显对象型敏感字段中的嵌套数值");
    assert.equal(serialized.includes(argFlagToken), false, "preview RPC 严禁回显 args 中的 --token 凭据");
    assert.equal(serialized.includes(argEqKey), false, "preview RPC 严禁回显 args 中的 --api-key= 凭据");
    assert.equal(serialized.includes(argKvSecret), false, "preview RPC 严禁回显 args 中的 KEY=VALUE 凭据");
    assert.equal(serialized.includes(argUrlPass), false, "preview RPC 严禁回显 args 中的 URL 密码");

    // 未知不可解析格式必须保守返回摘要，严禁回显原文
    const redactor = new Redactor(); // 创建空脱敏器模拟未登记凭据
    const unknownDiff = buildRedactedDiff(
      `<<<CUSTOM_BINARY_LIKE_FORMAT>>>\nsecret_line: ${legacyPlainSecret}\n<<<END>>>`,
      `<<<CUSTOM_BINARY_LIKE_FORMAT>>>\nsecret_line: next-secret-value\n<<<END>>>`,
      redactor,
    ); // 构造无法解析为 JSON/TOML/KV 的未知配置格式
    assert.equal(unknownDiff.includes(legacyPlainSecret), false, "未知配置格式 Diff 严禁回显原文凭据");
    assert.equal(unknownDiff.includes("next-secret-value"), false, "未知配置格式 Diff 严禁回显目标原文");
    assert.ok(unknownDiff.includes("未知配置格式"), "未知配置格式应返回保守操作摘要");
  } finally {
    await sandbox.cleanup(); // 清理沙箱
  }
});

test("CR-S03-R3 · OpenCode 本地 MCP command 删除行不回显未登记凭据", async () => { // 覆盖 OpenCode 实际预览 RPC
  const sandbox = await createTestSandbox({ runId: "cr-s03-r3" }); // 仅使用隔离配置
  try { // 保证失败时也清理沙箱
    const secret = "opencode-cmd-raw-secret-771"; // 未登记且无已知前缀的合成凭据
    const configPath = sandbox.paths.opencodeConfigPath(); // 定位沙箱内 opencode.json
    await fs.mkdir(path.dirname(configPath), { recursive: true }); // 创建 OpenCode 配置目录
    await fs.writeFile(configPath, JSON.stringify({ mcp: { magpie: { type: "local", command: ["node", "srv.js", "--api-key", secret, "APP_TOKEN=opencode-kv-value-771", "https://svc:opencode-url-value-771@example.test"] } } }, null, 2)); // 模拟待移除的旧本地 MCP
    const runtime = sandbox.createServer({ initialPort: 0 }); // 启动隔离的 RPC 服务
    await runtime.readyPromise; // 确保预览入口就绪
    const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", { targetId: "opencode", dimensions: ["mcp"] }); // 预览移除旧 Magpie 项
    assert.ok(preview.allowed && preview.files.some((file) => /^-.*"magpie"/m.test(file.redactedDiff)), "必须确实生成旧 MCP 删除行"); // 确保扫描有效 diff
    for (const value of [secret, "opencode-kv-value-771", "opencode-url-value-771"]) { // 覆盖分列参数、键值参数及 URL 密码
      assert.equal(JSON.stringify(preview).includes(value), false, "OpenCode 预览不得回显 command 向量凭据"); // 扫描完整 RPC 响应
    } // 完成三种格式的检查
  } finally { // 统一清理本轮隔离目录
    await sandbox.cleanup(); // 释放监听端口与沙箱
  } // 结束沙箱生命周期
}); // 结束 OpenCode 回归测试

test("CR-S04 · env 引用须与当前 Vault 网关 Token 严格相等，不匹配回退局部 Token 且支持轮换后再接管", async () => {
  const sandbox = await createTestSandbox({
    runId: "cr-s04",
    extraEnv: { [GATEWAY_TOKEN_ENV_VAR]: "stale-mismatched-env-token-000" }, // 故意注入与 Vault 不一致的过期 env 值
  });
  try {
    await seedData001MigratableAll(sandbox.paths); // 初始化受管目标配置
    const runtime = sandbox.createServer({ initialPort: 0 }); // 动态回环端口启动
    await runtime.readyPromise; // 等待就绪
    const port = runtime.getStatus().activePort!; // 获取监听端口
    assert.ok(port > 0);

    // 1) env 存在但与 Vault 不匹配：必须回退局部 Token 交付，严禁写入过期 env_key 引用
    const p1 = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "codex",
      dimensions: ["providers", "mcp"],
    });
    assert.equal(p1.allowed, true);
    if (!p1.allowed) throw new Error("unexpected");
    const t1 = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-s04-mismatch-fallback",
      targetId: "codex",
      dimensions: ["providers", "mcp"],
      expectedFiles: p1.expectedFiles,
    });
    assert.equal(t1.status, "committed", "env 不匹配时应回退局部 Token 并提交成功");

    // 按 Codex 真实规则从生成 config.toml 解析凭据并向数据面发起请求
    const parsed1 = parseToml(await fs.readFile(sandbox.paths.codexConfigPath(), "utf8")) as Record<string, any>;
    assert.equal(parsed1.model_providers.pcc.env_key, undefined, "env 不匹配时禁止写入 env_key");
    const extractedToken1 = parsed1.model_providers.pcc.experimental_bearer_token as string;
    assert.ok(extractedToken1 && extractedToken1.length > 0, "回退模式必须写入当前有效局部 Token");
    const res1 = await requestLocalHttp(port, "/v1/models", { Authorization: `Bearer ${extractedToken1}` });
    assert.equal(res1.statusCode, 200, "按生成配置解析出的凭据请求数据面必须返回 200");

    // 2) 将 env 同步为当前 Vault Token 后重新接管：启用 env_key 且真实解析凭据通过数据面鉴权
    const tokenBeforeRotate = runtime.ctx.secrets.getGatewayToken().token;
    sandbox.paths.getEnv()[GATEWAY_TOKEN_ENV_VAR] = tokenBeforeRotate;
    const p2 = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "codex",
      dimensions: ["providers", "mcp"],
    });
    assert.equal(p2.allowed, true);
    if (!p2.allowed) throw new Error("unexpected");
    const t2 = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-s04-matching-env",
      targetId: "codex",
      dimensions: ["providers", "mcp"],
      expectedFiles: p2.expectedFiles,
    });
    assert.equal(t2.status, "committed");
    const parsed2 = parseToml(await fs.readFile(sandbox.paths.codexConfigPath(), "utf8")) as Record<string, any>;
    assert.equal(parsed2.model_providers.pcc.env_key, GATEWAY_TOKEN_ENV_VAR, "env 与 Vault 相等时应启用 env_key");
    const envResolved2 = sandbox.paths.getEnv()[parsed2.model_providers.pcc.env_key as string]!;
    const res2 = await requestLocalHttp(port, "/v1/models", { Authorization: `Bearer ${envResolved2}` });
    assert.equal(res2.statusCode, 200, "匹配 env 解析出的凭据请求数据面必须返回 200");

    // 3) 轮换 Vault Token 但不更新 env：旧 env 读回校验必须拒绝，重新接管后自动回退为新局部 Token 并返回 200
    await sandbox.host.invokeRpc("pcc.runtime.rotate_token", {});
    const tokenAfterRotate = runtime.ctx.secrets.getGatewayToken().token;
    assert.notEqual(tokenAfterRotate, tokenBeforeRotate);
    const codexAdapter = runtime.ctx.adapters.get("codex")!;
    const staleVerify = await codexAdapter.verifyEffectiveConfig(["providers", "mcp"], port, tokenAfterRotate);
    assert.equal(staleVerify.ok, false, "轮换后过期 env 引用禁止通过 verifyEffectiveConfig 读回校验");
    const resStale = await requestLocalHttp(port, "/v1/models", { Authorization: `Bearer ${envResolved2}` });
    assert.equal(resStale.statusCode, 401, "旧 env Token 在数据面必须返回 401");

    const p3 = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "codex",
      dimensions: ["providers", "mcp"],
    });
    assert.equal(p3.allowed, true);
    if (!p3.allowed) throw new Error("unexpected");
    const t3 = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-s04-after-rotate",
      targetId: "codex",
      dimensions: ["providers", "mcp"],
      expectedFiles: p3.expectedFiles,
    });
    assert.equal(t3.status, "committed");
    const parsed3 = parseToml(await fs.readFile(sandbox.paths.codexConfigPath(), "utf8")) as Record<string, any>;
    assert.equal(parsed3.model_providers.pcc.env_key, undefined, "轮换后 env 已过期，再次接管必须切换为新局部 Token");
    const extractedToken3 = parsed3.model_providers.pcc.experimental_bearer_token as string;
    const res3 = await requestLocalHttp(port, "/v1/models", { Authorization: `Bearer ${extractedToken3}` });
    assert.equal(res3.statusCode, 200, "轮换后再次接管提取出的新凭据必须通过数据面 200 鉴权");
  } finally {
    await sandbox.cleanup(); // 清理沙箱
  }
});

test("CR-S05 · AGY 统一兼容 serverUrl：非 magpie 名称 3425 条目贯穿扫描、接管清理与读回/退场阻断", async () => {
  const sandbox = await createTestSandbox({ runId: "cr-s05" }); // 创建独立沙箱
  try {
    await fs.mkdir(path.dirname(sandbox.paths.agyMcpConfigPath()), { recursive: true }); // 创建 AGY 配置目录
    await fs.writeFile(
      sandbox.paths.agyMcpConfigPath(),
      JSON.stringify(
        {
          mcpServers: {
            "custom-legacy-hub": {
              serverUrl: "http://127.0.0.1:3425/mcp/agy",
            },
            keepSafe: {
              serverUrl: "https://safe.example.com/mcp",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    ); // 写入仅使用 serverUrl 且非 magpie 命名的 3425 条目

    const runtime = sandbox.createServer({ initialPort: 0 }); // 启动数据面
    await runtime.readyPromise; // 等待就绪
    const port = runtime.getStatus().activePort!;

    // 1) 只读扫描必须检出 serverUrl 的 3425 引用并判为 Magpie-Managed
    const scan1 = await sandbox.host.invokeRpc<unknown, { ok: true; targets: TargetInspection[] }>("pcc.cli.scan", {
      targetId: "agy",
    });
    assert.equal(scan1.targets[0]?.status, "Magpie-Managed", "非 magpie 名称的 serverUrl 3425 必须被扫描识别");
    assert.ok(
      scan1.targets[0]?.magpieRefs.some((r) => r.location === "mcpServers.custom-legacy-hub.serverUrl"),
      "扫描结果必须精确报告 serverUrl 位置",
    );

    // 2) 接管后必须自动清理该 serverUrl 3425 条目并保留无关 serverUrl 条目
    const preview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "agy",
      dimensions: ["mcp"],
    });
    assert.equal(preview.allowed, true);
    if (!preview.allowed) throw new Error("unexpected");
    const takeover = await sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
      opId: "op-s05-agy-serverurl",
      targetId: "agy",
      dimensions: ["mcp"],
      expectedFiles: preview.expectedFiles,
    });
    assert.equal(takeover.status, "committed");
    const afterJson = JSON.parse(await fs.readFile(sandbox.paths.agyMcpConfigPath(), "utf8"));
    assert.equal(afterJson.mcpServers["custom-legacy-hub"], undefined, "接管后非 magpie 名称的 3425 serverUrl 条目必须被清理");
    assert.equal(afterJson.mcpServers.keepSafe.serverUrl, "https://safe.example.com/mcp", "无关安全 serverUrl 条目必须保留");

    // 3) 若磁盘再次引入仅用 serverUrl 的 3425 残留，verifyEffectiveConfig 与退场扫描均必须阻断
    afterJson.mcpServers["reinjected-3425"] = { serverUrl: "http://127.0.0.1:3425/mcp/legacy" };
    await fs.writeFile(sandbox.paths.agyMcpConfigPath(), JSON.stringify(afterJson, null, 2), "utf8");
    const agyAdapter = runtime.ctx.adapters.get("agy")!;
    const verifyRes = await agyAdapter.verifyEffectiveConfig(["mcp"], port, runtime.ctx.secrets.getGatewayToken().token);
    assert.equal(verifyRes.ok, false, "含 serverUrl 3425 残留时读回校验必须失败");
    const scanAfterInject = await agyAdapter.inspect(port, runtime.ctx.secrets.getGatewayToken().epoch);
    assert.equal(scanAfterInject.status, "Drifted", "含 serverUrl 3425 残留时六态必须降级为 Drifted");
    assert.ok(scanAfterInject.magpieRefs.length > 0, "含 serverUrl 3425 残留时 magpieRefs 必须非空以阻断退场");
  } finally {
    await sandbox.cleanup(); // 清理沙箱
  }
});
