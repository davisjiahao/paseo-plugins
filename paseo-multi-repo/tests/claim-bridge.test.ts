import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import {
  type AiSessionPlanningPaseoApi,
  AiSessionPlanningRegistry,
  startAiSessionPlanning,
} from "../server/ai-session-planning";
import {
  CLAIM_BRIDGE_ALLOWED_CALLERS_ENV_VAR,
  CLAIM_BRIDGE_ENV_VAR,
  CLAIM_BRIDGE_MAX_REQUEST_BYTES,
  CLAIM_BRIDGE_PROTOCOL_VERSION,
  ClaimBridgeError,
  type ClaimBridgeHandle,
  type ClaimBridgeResponse,
  startClaimBridge,
} from "../server/claim-bridge";
import { MultiRepoIndex } from "../server/multi-repo-index";
import { listMultiRepoWorkspacesRpc } from "../shared/rpc";
import { DEFAULT_MULTI_REPO_SETTINGS, type MultiRepoSettings } from "../shared/schema";

const tempDirs: string[] = [];
const activeBridges: ClaimBridgeHandle[] = [];

async function mkTmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackBridge<T extends ClaimBridgeHandle>(bridge: T): T {
  activeBridges.push(bridge);
  return bridge;
}

function makeEnvelope(requestId: string, overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    version: CLAIM_BRIDGE_PROTOCOL_VERSION,
    requestId,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    callerPlugin: "paseo-yuguang",
    input: {
      requirementText: "新增跨仓订单核销流程，涉及 order-api 与 settlement-svc",
    },
    ...overrides,
  };
}

async function writeRequestFile(requestsDir: string, filename: string, content: string | Buffer): Promise<string> {
  await fs.mkdir(requestsDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(requestsDir, filename);
  await fs.writeFile(filePath, content, { mode: 0o600 });
  return filePath;
}

async function waitForFile(filePath: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`等待文件超时: ${filePath}`);
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("等待条件超时");
}

async function readResponse<T = unknown>(responsesDir: string, requestId: string): Promise<ClaimBridgeResponse<T>> {
  const resPath = path.join(responsesDir, `res-${requestId}.json`);
  const raw = await fs.readFile(resPath, "utf8");
  return JSON.parse(raw) as ClaimBridgeResponse<T>;
}

function createMockPlanningPaseo() {
  const workspaces = new Map<
    string,
    { id: string; title: string; directory: string; metadata: Record<string, unknown>; archived: boolean }
  >();
  let wsSeq = 0;
  let agentSeq = 0;

  const makeWorkspaceHandle = (rec: {
    id: string;
    title: string;
    directory: string;
    metadata: Record<string, unknown>;
    archived: boolean;
  }) => ({
    id: rec.id,
    title: rec.title,
    directory: rec.directory,
    metadata: rec.metadata,
    get archivedAt() {
      return rec.archived ? new Date().toISOString() : null;
    },
    async refresh() {
      return makeWorkspaceHandle(rec);
    },
    async setMetadata(next: Record<string, unknown>) {
      rec.metadata = { ...next };
    },
    async archive() {
      rec.archived = true;
    },
  });

  const api = {
    projects: {
      async list() {
        return { projects: [] };
      },
    },
    workspaces: {
      async create(opts: { title?: string; source?: { path?: string }; metadata?: Record<string, unknown> }) {
        const id = `ws-bridge-${++wsSeq}`;
        const rec = {
          id,
          title: opts.title ?? id,
          directory: opts.source?.path ?? "",
          metadata: opts.metadata ? { ...opts.metadata } : {},
          archived: false,
        };
        workspaces.set(id, rec);
        return makeWorkspaceHandle(rec);
      },
      async list() {
        return { workspaces: Array.from(workspaces.values()).map(makeWorkspaceHandle) };
      },
      ref(id: string) {
        const existing = workspaces.get(id);
        return {
          async refresh() {
            if (!existing) throw new Error(`workspace not found: ${id}`);
            return makeWorkspaceHandle(existing);
          },
          async setMetadata(next: Record<string, unknown>) {
            if (!existing) throw new Error(`workspace not found: ${id}`);
            existing.metadata = { ...next };
          },
          async archive() {
            if (existing) existing.archived = true;
          },
        };
      },
    },
    providers: {
      async list() {
        return { providers: [{ id: "codex", available: true }] };
      },
      async modes() {
        return { modes: [{ id: "read-only", label: "只读规划", kind: "read-only" }] };
      },
      async models() {
        return { models: [{ id: "default", label: "Default" }] };
      },
      async availability() {
        return { available: true };
      },
      async snapshot() {
        return { providers: [] };
      },
    },
    agents: {
      async create() {
        const id = `agent-bridge-${++agentSeq}`;
        return {
          id,
          async refresh() {
            return { id, status: "idle", archivedAt: null };
          },
          async sendMessage() {},
          async archive() {},
        };
      },
      async list() {
        return { agents: [] };
      },
      ref(id: string) {
        return {
          async refresh() {
            return { id, status: "idle", archivedAt: null };
          },
          async sendMessage() {},
          async archive() {},
        };
      },
    },
  };

  return api as unknown as AiSessionPlanningPaseoApi;
}

afterEach(async () => {
  while (activeBridges.length > 0) {
    activeBridges.pop()?.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("paseo-multi-repo claim-bridge 原子文件信箱消费端", () => {
  it("① 端到端请求→响应原子闭环并透传 W3 externalIssueId/seedContext 至 startAiSessionPlanning", async () => {
    const tmp = await mkTmpDir("claim-bridge-e2e-");
    const bridgeDir = path.join(tmp, "claim-bridge");
    const workspaceBaseDir = path.join(tmp, "multi-workspaces");
    const settings: MultiRepoSettings = { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir };
    const paseo = createMockPlanningPaseo();
    const registry = new AiSessionPlanningRegistry();
    const index = new MultiRepoIndex();

    const bridge = trackBridge(
      startClaimBridge({
        bridgeDir,
        pollIntervalMs: 50,
        debounceMs: 10,
        cleanupIntervalMs: 60_000,
        execute: (input) => startAiSessionPlanning(paseo, settings, input, { registry, index }),
      }),
    );

    const requestId = "req_e2e_w3_001";
    const reqPath = await writeRequestFile(
      bridge.requestsDir,
      `req-${requestId}.json`,
      JSON.stringify(
        makeEnvelope(requestId, {
          input: {
            requirementText: "新增订单折扣与结算校验，涉及 order-svc 与 contract-idl",
            slug: "proj-902-bridge",
            externalIssueId: "issue-uuid-902",
            externalIssueIdentifier: "PROJ-902",
            externalProjectAlias: "acme-core",
            releaseOrder: ["contract-idl", "order-svc"],
            mapSnapshotId: "snap-2026-12-21",
            seedContext: {
              domain: "交易结算",
              prdSummary: "支持多仓联动折扣校验",
              projectResources: ["order-svc", "contract-idl"],
            },
          },
        }),
      ),
    );

    const resPath = path.join(bridge.responsesDir, `res-${requestId}.json`);
    await waitForFile(resPath);

    // 验证目录权限 0o700、响应文件权限 0o600
    assert.equal((await fs.lstat(bridge.rootDir)).mode & 0o777, 0o700);
    assert.equal((await fs.lstat(bridge.requestsDir)).mode & 0o777, 0o700);
    assert.equal((await fs.lstat(bridge.responsesDir)).mode & 0o777, 0o700);
    assert.equal((await fs.lstat(resPath)).mode & 0o777, 0o600);

    // 验证请求文件已移走，且响应原子落盘后的 finally 清理完成 .processing 领取文件
    await assert.rejects(() => fs.access(reqPath));
    await waitForCondition(async () => {
      try {
        await fs.access(`${reqPath}.processing`);
        return false;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
        throw err;
      }
    });
    await assert.rejects(() => fs.access(`${reqPath}.processing`));

    const res = await readResponse<{
      workspaceId: string;
      meta: {
        externalIssueId?: string;
        externalIssueIdentifier?: string;
        externalProjectAlias?: string;
        releaseOrder?: string[];
        mapSnapshotId?: string;
        seedContext?: { domain?: string; prdSummary?: string; projectResources?: string[] };
        rootDir: string;
      };
      planningSession: { status: string };
    }>(bridge.responsesDir, requestId);

    assert.equal(res.version, 1);
    assert.equal(res.requestId, requestId);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.result.workspaceId, "ws-bridge-1");
      assert.equal(res.result.meta.externalIssueId, "issue-uuid-902");
      assert.equal(res.result.meta.externalIssueIdentifier, "PROJ-902");
      assert.equal(res.result.meta.externalProjectAlias, "acme-core");
      assert.deepEqual(res.result.meta.releaseOrder, ["contract-idl", "order-svc"]);
      assert.equal(res.result.meta.mapSnapshotId, "snap-2026-12-21");
      assert.deepEqual(res.result.meta.seedContext, {
        domain: "交易结算",
        prdSummary: "支持多仓联动折扣校验",
        projectResources: ["order-svc", "contract-idl"],
      });
      const diskMetaRaw = await fs.readFile(path.join(res.result.meta.rootDir, ".multi-repo.json"), "utf8");
      assert.match(diskMetaRaw, /issue-uuid-902/);
    }

    bridge.stop();
    registry.disposeAll();
  });

  it("② 并发扫描 .processing 原子抢占保证零重复执行（同实例与跨实例）", async () => {
    const tmp = await mkTmpDir("claim-bridge-race-");
    const bridgeDir = path.join(tmp, "claim-bridge");
    let execCount = 0;

    const execute = async () => {
      execCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { executed: execCount };
    };

    const bridgeA = trackBridge(
      startClaimBridge({
        bridgeDir,
        pollIntervalMs: 60_000,
        cleanupIntervalMs: 60_000,
        execute,
      }),
    );
    const bridgeB = trackBridge(
      startClaimBridge({
        bridgeDir,
        pollIntervalMs: 60_000,
        cleanupIntervalMs: 60_000,
        execute,
      }),
    );

    const requestId = "race_singleflight_01";
    await waitForCondition(() => bridgeA.isRunning() && bridgeB.isRunning());
    await writeRequestFile(
      bridgeA.requestsDir,
      `req-${requestId}.json`,
      JSON.stringify(makeEnvelope(requestId)),
    );

    await Promise.all([
      bridgeA.scanOnce(),
      bridgeA.scanOnce(),
      bridgeB.scanOnce(),
      bridgeB.scanOnce(),
    ]);
    await waitForFile(path.join(bridgeA.responsesDir, `res-${requestId}.json`));

    assert.equal(execCount, 1, "并发扫描必须通过原子 rename 抢占仅执行一次");
    const res = await readResponse<{ executed: number }>(bridgeA.responsesDir, requestId);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.result.executed, 1);
    }
    await waitForCondition(async () => (await fs.readdir(bridgeA.requestsDir)).length === 0);
    const leftEntries = await fs.readdir(bridgeA.requestsDir);
    assert.equal(leftEntries.length, 0);
  });

  it("③ symlink 请求文件、symlink 根目录/子目录及运行期软链替换均 fail-closed 拒处理", async () => {
    const tmp = await mkTmpDir("claim-bridge-symlink-");
    const outsideTarget = path.join(tmp, "outside-req.json");
    const outsideDir = path.join(tmp, "outside-dir");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(outsideTarget, JSON.stringify(makeEnvelope("symlink_req_01")), "utf8");

    const warnings: string[] = [];
    const logger = { warn: (msg: string) => warnings.push(msg) };

    // 3a: symlink 根目录降级不阻断启动
    const symlinkRoot = path.join(tmp, "symlink-root");
    await fs.symlink(outsideDir, symlinkRoot);
    const rootBridge = trackBridge(
      startClaimBridge({
        bridgeDir: symlinkRoot,
        logger,
        execute: async () => ({ unexpected: true }),
      }),
    );
    await waitForCondition(() => warnings.length >= 1);
    assert.equal(rootBridge.isRunning(), false);

    // 3b: requests/ 为 symlink 降级
    const reqSymlinkRoot = path.join(tmp, "req-symlink-root");
    await fs.mkdir(reqSymlinkRoot, { recursive: true, mode: 0o700 });
    await fs.symlink(outsideDir, path.join(reqSymlinkRoot, "requests"));
    const reqDirBridge = trackBridge(
      startClaimBridge({
        bridgeDir: reqSymlinkRoot,
        logger,
        execute: async () => ({ unexpected: true }),
      }),
    );
    await waitForCondition(() => !reqDirBridge.isRunning());
    assert.equal(reqDirBridge.isRunning(), false);

    // 3c: responses/ 为 symlink 降级
    const resSymlinkRoot = path.join(tmp, "res-symlink-root");
    await fs.mkdir(resSymlinkRoot, { recursive: true, mode: 0o700 });
    await fs.symlink(outsideDir, path.join(resSymlinkRoot, "responses"));
    const resDirBridge = trackBridge(
      startClaimBridge({
        bridgeDir: resSymlinkRoot,
        logger,
        execute: async () => ({ unexpected: true }),
      }),
    );
    await waitForCondition(() => !resDirBridge.isRunning());
    assert.equal(resDirBridge.isRunning(), false);

    // 3d: 正常目录中出现 symlink 请求文件，拒处理且外部目标 untouched
    let executed = 0;
    const goodRoot = path.join(tmp, "good-bridge");
    const goodBridge = trackBridge(
      startClaimBridge({
        bridgeDir: goodRoot,
        pollIntervalMs: 60_000,
        cleanupIntervalMs: 60_000,
        logger,
        execute: async () => {
          executed += 1;
          return { ok: true };
        },
      }),
    );
    await goodBridge.scanOnce();
    await fs.symlink(outsideTarget, path.join(goodBridge.requestsDir, "req-symlink_req_01.json"));
    await goodBridge.scanOnce();
    assert.equal(executed, 0);
    await assert.rejects(() => fs.access(path.join(goodBridge.responsesDir, "res-symlink_req_01.json")));
    assert.ok(await fs.readFile(outsideTarget, "utf8"));

    // 3e: 运行期 responses/ 被替换为 symlink 后，拒绝写出响应
    await fs.rm(goodBridge.responsesDir, { recursive: true, force: true });
    await fs.symlink(outsideDir, goodBridge.responsesDir);
    await writeRequestFile(
      goodBridge.requestsDir,
      "req-swap_check_001.json",
      JSON.stringify(makeEnvelope("swap_check_001")),
    );
    await goodBridge.scanOnce();
    assert.equal(executed, 0);
    await assert.rejects(() => fs.access(path.join(outsideDir, "res-swap_check_001.json")));
  });

  it("④ 超 64KB / 非法 JSON / 信封异常 / Schema 失败 / 执行异常均返回明确错误码并脱敏清理", async () => {
    const tmp = await mkTmpDir("claim-bridge-errors-");
    const bridgeDir = path.join(tmp, "claim-bridge");
    let throwKind: "secret" | "not_ready" = "secret";

    const bridge = trackBridge(
      startClaimBridge({
        bridgeDir,
        pollIntervalMs: 60_000,
        cleanupIntervalMs: 60_000,
        execute: async () => {
          if (throwKind === "not_ready") {
            throw new ClaimBridgeError("PASEO_NOT_READY", "宿主 Paseo 上下文未就绪");
          }
          throw new Error("执行失败 Authorization: Bearer sk-test-secret-1234567890 token=my_secret_tok");
        },
      }),
    );
    await bridge.scanOnce();

    // 1. 非法文件名 / 穿越名被忽略，不执行
    await writeRequestFile(bridge.requestsDir, "evil.json", JSON.stringify(makeEnvelope("evil_id_0001")));
    await writeRequestFile(bridge.requestsDir, "req-short.json", JSON.stringify(makeEnvelope("short")));

    // 2. 超 64KB
    const oversized = Buffer.alloc(CLAIM_BRIDGE_MAX_REQUEST_BYTES + 128, "a");
    await writeRequestFile(bridge.requestsDir, "req-oversized_0001.json", oversized);

    // 3. 非法 JSON
    await writeRequestFile(bridge.requestsDir, "req-badjson_00001.json", "{not-json");

    // 4. 不支持的协议版本
    await writeRequestFile(
      bridge.requestsDir,
      "req-badver_000001.json",
      JSON.stringify(makeEnvelope("badver_000001", { version: 2 })),
    );

    // 5. requestId 与文件名不一致
    await writeRequestFile(
      bridge.requestsDir,
      "req-mismatch_0001.json",
      JSON.stringify(makeEnvelope("other_id_9999")),
    );

    // 6. callerPlugin 非法
    await writeRequestFile(
      bridge.requestsDir,
      "req-badcaller_001.json",
      JSON.stringify(makeEnvelope("badcaller_001", { callerPlugin: "evil-plugin" })),
    );

    // 7. Schema 校验失败（空白 requirementText + 非法 slug）
    await writeRequestFile(
      bridge.requestsDir,
      "req-badschema_001.json",
      JSON.stringify(
        makeEnvelope("badschema_001", {
          input: { requirementText: "   ", slug: "../escape" },
        }),
      ),
    );

    // 8. 执行异常脱敏
    await writeRequestFile(
      bridge.requestsDir,
      "req-execfail_0001.json",
      JSON.stringify(makeEnvelope("execfail_0001")),
    );

    await bridge.scanOnce();

    // 9. PASEO_NOT_READY
    throwKind = "not_ready";
    await writeRequestFile(
      bridge.requestsDir,
      "req-notready_0001.json",
      JSON.stringify(makeEnvelope("notready_0001")),
    );
    await bridge.scanOnce();

    const oversizedRes = await readResponse(bridge.responsesDir, "oversized_0001");
    assert.equal(oversizedRes.ok, false);
    if (!oversizedRes.ok) assert.equal(oversizedRes.errorCode, "REQUEST_TOO_LARGE");

    const badJsonRes = await readResponse(bridge.responsesDir, "badjson_00001");
    assert.equal(badJsonRes.ok, false);
    if (!badJsonRes.ok) assert.equal(badJsonRes.errorCode, "INVALID_JSON");

    const badVerRes = await readResponse(bridge.responsesDir, "badver_000001");
    assert.equal(badVerRes.ok, false);
    if (!badVerRes.ok) assert.equal(badVerRes.errorCode, "UNSUPPORTED_VERSION");

    const mismatchRes = await readResponse(bridge.responsesDir, "mismatch_0001");
    assert.equal(mismatchRes.ok, false);
    if (!mismatchRes.ok) assert.equal(mismatchRes.errorCode, "REQUEST_ID_MISMATCH");

    const badCallerRes = await readResponse(bridge.responsesDir, "badcaller_001");
    assert.equal(badCallerRes.ok, false);
    if (!badCallerRes.ok) assert.equal(badCallerRes.errorCode, "INVALID_CALLER");

    const badSchemaRes = await readResponse(bridge.responsesDir, "badschema_001");
    assert.equal(badSchemaRes.ok, false);
    if (!badSchemaRes.ok) {
      assert.equal(badSchemaRes.errorCode, "INVALID_INPUT");
      assert.match(badSchemaRes.errorMessage, /requirementText|slug/);
    }

    const execFailRes = await readResponse(bridge.responsesDir, "execfail_0001");
    assert.equal(execFailRes.ok, false);
    if (!execFailRes.ok) {
      assert.equal(execFailRes.errorCode, "EXECUTION_FAILED");
      assert.ok(!execFailRes.errorMessage.includes("sk-test-secret-1234567890"));
      assert.ok(!execFailRes.errorMessage.includes("my_secret_tok"));
    }

    const notReadyRes = await readResponse(bridge.responsesDir, "notready_0001");
    assert.equal(notReadyRes.ok, false);
    if (!notReadyRes.ok) assert.equal(notReadyRes.errorCode, "PASEO_NOT_READY");

    const remainingReqEntries = (await fs.readdir(bridge.requestsDir)).sort();
    assert.deepEqual(remainingReqEntries, ["evil.json", "req-short.json"]);
  });

  it("④b 默认白名单允许 personal-assistants、paseo-bots 与 paseo-yuguang，支持 PASEO_CLAIM_BRIDGE_ALLOWED_CALLERS 扩展并拒绝未知调用方", async () => {
    const tmp = await mkTmpDir("claim-bridge-bot-caller-");
    const bridgeDir = path.join(tmp, "claim-bridge");
    const seen: string[] = [];
    const prevAllowed = process.env[CLAIM_BRIDGE_ALLOWED_CALLERS_ENV_VAR];
    process.env[CLAIM_BRIDGE_ALLOWED_CALLERS_ENV_VAR] = "custom-tracker-plugin, ../evil";

    try {
      const bridge = trackBridge(
        startClaimBridge({
          bridgeDir,
          pollIntervalMs: 60_000,
          cleanupIntervalMs: 60_000,
          execute: async (input) => {
            seen.push(input.requirementText);
            return { workspaceId: "wks_bot_multi_01", meta: { slug: "bot-multi" }, planningSession: { agentId: "ag_plan_01" } };
          },
        }),
      );
      await bridge.scanOnce();

      await writeRequestFile(
        bridge.requestsDir,
        "req-bot_allow_0001.json",
        JSON.stringify(
          makeEnvelope("bot_allow_0001", {
            callerPlugin: "personal-assistants",
            input: { requirementText: "跨 order-api 与 billing-sdk 联调改造", title: "跨仓联调" },
          }),
        ),
      );
      await writeRequestFile(
        bridge.requestsDir,
        "req-bot_allow_0002.json",
        JSON.stringify(
          makeEnvelope("bot_allow_0002", {
            callerPlugin: "paseo-bots",
            input: { requirementText: "跨 gateway-svc 与 order-api 后端改造", title: "后端多仓" },
          }),
        ),
      );
      await writeRequestFile(
        bridge.requestsDir,
        "req-custom_allow_01.json",
        JSON.stringify(
          makeEnvelope("custom_allow_01", {
            callerPlugin: "custom-tracker-plugin",
            input: { requirementText: "外部插件发起结算页 504 超时兜底规划", title: "结算页超时兜底" },
          }),
        ),
      );
      await writeRequestFile(
        bridge.requestsDir,
        "req-bot_deny_00001.json",
        JSON.stringify(makeEnvelope("bot_deny_00001", { callerPlugin: "unknown-caller" })),
      );
      await bridge.scanOnce();

      const okRes = await readResponse(bridge.responsesDir, "bot_allow_0001");
      assert.equal(okRes.ok, true);
      if (okRes.ok) {
        assert.equal((okRes.result as { workspaceId?: string }).workspaceId, "wks_bot_multi_01");
      }
      const okRes2 = await readResponse(bridge.responsesDir, "bot_allow_0002");
      assert.equal(okRes2.ok, true);
      if (okRes2.ok) {
        assert.equal((okRes2.result as { workspaceId?: string }).workspaceId, "wks_bot_multi_01");
      }
      const okRes3 = await readResponse(bridge.responsesDir, "custom_allow_01");
      assert.equal(okRes3.ok, true);
      if (okRes3.ok) {
        assert.equal((okRes3.result as { workspaceId?: string }).workspaceId, "wks_bot_multi_01");
      }
      assert.deepEqual([...seen].sort(), [
        "跨 order-api 与 billing-sdk 联调改造",
        "跨 gateway-svc 与 order-api 后端改造",
        "外部插件发起结算页 504 超时兜底规划",
      ].sort());

      const denyRes = await readResponse(bridge.responsesDir, "bot_deny_00001");
      assert.equal(denyRes.ok, false);
      if (!denyRes.ok) assert.equal(denyRes.errorCode, "INVALID_CALLER");
    } finally {
      if (prevAllowed === undefined) {
        delete process.env[CLAIM_BRIDGE_ALLOWED_CALLERS_ENV_VAR];
      } else {
        process.env[CLAIM_BRIDGE_ALLOWED_CALLERS_ENV_VAR] = prevAllowed;
      }
    }
  });

  it("⑤ 过期请求返回 REQUEST_EXPIRED，且 120s 陈旧响应与残留 .processing 自动清理", async () => {
    const tmp = await mkTmpDir("claim-bridge-expiry-");
    const bridgeDir = path.join(tmp, "claim-bridge");
    let nowMs = Date.parse("2026-12-21T05:00:00.000Z");
    let executed = 0;

    const bridge = trackBridge(
      startClaimBridge({
        bridgeDir,
        nowFn: () => new Date(nowMs),
        pollIntervalMs: 60_000,
        cleanupIntervalMs: 60_000,
        staleTtlMs: 120_000,
        execute: async () => {
          executed += 1;
          return { ok: true };
        },
      }),
    );

    const expiredId = "expired_req_0001";
    await writeRequestFile(
      bridge.requestsDir,
      `req-${expiredId}.json`,
      JSON.stringify(
        makeEnvelope(expiredId, {
          createdAt: new Date(nowMs - 60_000).toISOString(),
          expiresAt: new Date(nowMs - 1_000).toISOString(),
        }),
      ),
    );
    await bridge.scanOnce();
    await waitForFile(path.join(bridge.responsesDir, `res-${expiredId}.json`));

    assert.equal(executed, 0);
    const expiredRes = await readResponse(bridge.responsesDir, expiredId);
    assert.equal(expiredRes.ok, false);
    if (!expiredRes.ok) assert.equal(expiredRes.errorCode, "REQUEST_EXPIRED");
    await assert.rejects(() => fs.access(path.join(bridge.requestsDir, `req-${expiredId}.json.processing`)));

    // 构造陈旧（121s 前）与新鲜（30s 前）的响应/临时/.processing 文件
    const staleResPath = path.join(bridge.responsesDir, "res-stale_resp_0001.json");
    const freshResPath = path.join(bridge.responsesDir, "res-fresh_resp_0001.json");
    const staleTmpPath = path.join(bridge.responsesDir, ".tmp-stale_resp_0001-deadbeef");
    const staleProcPath = path.join(bridge.requestsDir, "req-stale_proc_0001.json.processing");
    const freshProcPath = path.join(bridge.requestsDir, "req-fresh_proc_0001.json.processing");
    await fs.writeFile(staleResPath, "{}", { mode: 0o600 });
    await fs.writeFile(freshResPath, "{}", { mode: 0o600 });
    await fs.writeFile(staleTmpPath, "{}", { mode: 0o600 });
    await fs.writeFile(staleProcPath, "{}", { mode: 0o600 });
    await fs.writeFile(freshProcPath, "{}", { mode: 0o600 });

    const staleTime = new Date(nowMs - 121_000);
    const freshTime = new Date(nowMs - 30_000);
    await fs.utimes(staleResPath, staleTime, staleTime);
    await fs.utimes(staleTmpPath, staleTime, staleTime);
    await fs.utimes(staleProcPath, staleTime, staleTime);
    await fs.utimes(freshResPath, freshTime, freshTime);
    await fs.utimes(freshProcPath, freshTime, freshTime);

    await bridge.cleanupStaleFiles();

    await assert.rejects(() => fs.access(staleResPath));
    await assert.rejects(() => fs.access(staleTmpPath));
    await assert.rejects(() => fs.access(staleProcPath));
    await fs.access(freshResPath);
    await fs.access(freshProcPath);
  });

  it("⑥ stop() 幂等关闭 watcher 与 timer，无后续执行且无句柄残留", async () => {
    const tmp = await mkTmpDir("claim-bridge-stop-");
    const bridgeDir = path.join(tmp, "claim-bridge");
    let count = 0;

    const getWatcherCount = () => {
      const fn = (process as unknown as { getActiveResourcesInfo?: () => string[] }).getActiveResourcesInfo;
      if (typeof fn !== "function") return 0;
      return fn().filter((name) => name === "FSStatWatcher" || name === "FSEventWrap" || name === "FSWatcher").length;
    };

    const watchersBefore = getWatcherCount();
    const bridge = trackBridge(
      startClaimBridge({
        bridgeDir,
        pollIntervalMs: 30,
        debounceMs: 10,
        cleanupIntervalMs: 50,
        execute: async () => {
          count += 1;
          return { count };
        },
      }),
    );

    const firstId = "before_stop_0001";
    await writeRequestFile(bridge.requestsDir, `req-${firstId}.json`, JSON.stringify(makeEnvelope(firstId)));
    await waitForFile(path.join(bridge.responsesDir, `res-${firstId}.json`));
    assert.equal(count, 1);

    bridge.stop();
    bridge.stop(); // 幂等重复调用
    assert.equal(bridge.isRunning(), false);

    // stop 后新写入请求不得再被消费
    const secondId = "after_stop_00002";
    await writeRequestFile(bridge.requestsDir, `req-${secondId}.json`, JSON.stringify(makeEnvelope(secondId)));
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(count, 1);
    await assert.rejects(() => fs.access(path.join(bridge.responsesDir, `res-${secondId}.json`)));

    const watchersAfter = getWatcherCount();
    assert.ok(watchersAfter <= watchersBefore, `stop() 后 watcher 句柄数不应残留: before=${watchersBefore}, after=${watchersAfter}`);
  });

  it("⑦ 冷启动 contribute(server) 无 server.paseo：先返 PASEO_NOT_READY，空载 RPC 捕获后预热一次并闭环成功", async () => {
    const tmp = await mkTmpDir("claim-bridge-cold-");
    const bridgeDir = path.join(tmp, "claim-bridge");
    const workspaceBaseDir = path.join(tmp, "multi-workspaces");
    const prevEnv = process.env[CLAIM_BRIDGE_ENV_VAR];
    process.env[CLAIM_BRIDGE_ENV_VAR] = bridgeDir;

    const registeredContracts = new Map<string, (input: unknown, context: { paseo?: unknown }) => unknown>();
    const fakeServer = {
      notifications: {
        async send() {
          return { status: "sent", notificationId: "ntf-cold-1" };
        },
      },
      registerSettings() {
        return {
          async read() {
            return {
              status: "ready",
              revision: "1",
              values: { ...DEFAULT_MULTI_REPO_SETTINGS, workspaceBaseDir },
            };
          },
          subscribe() {
            return () => {};
          },
        };
      },
      handle(contract: { name: string }, handler: (input: unknown, context: { paseo?: unknown }) => unknown) {
        registeredContracts.set(contract.name, handler);
      },
      addHook() {
        return () => {};
      },
    } as unknown as PluginServerContext;

    const disposePlugin = contribute(fakeServer);
    try {
      const requestsDir = path.join(bridgeDir, "requests");
      const responsesDir = path.join(bridgeDir, "responses");

      // 1. 未触发任何 RPC 前，server.paseo === undefined -> 返回 PASEO_NOT_READY
      const beforeId = "cold_before_0001";
      await writeRequestFile(requestsDir, `req-${beforeId}.json`, JSON.stringify(makeEnvelope(beforeId)));
      await waitForFile(path.join(responsesDir, `res-${beforeId}.json`));
      const beforeRes = await readResponse(responsesDir, beforeId);
      assert.equal(beforeRes.ok, false);
      if (!beforeRes.ok) {
        assert.equal(beforeRes.errorCode, "PASEO_NOT_READY");
      }

      // 2. 触发空载 listMultiRepoWorkspacesRpc({ workspaceIds: [] }) 捕获 paseo 并验证只预热一次
      const basePaseo = createMockPlanningPaseo() as unknown as {
        workspaces: { list: (opts?: unknown) => Promise<{ entries: unknown[]; workspaces: unknown[] }> };
      };
      let warmupListCalls = 0;
      const coldPaseo = {
        ...basePaseo,
        workspaces: {
          ...basePaseo.workspaces,
          async list() {
            warmupListCalls += 1;
            return { entries: [], workspaces: [] };
          },
        },
      };

      const listHandler = registeredContracts.get(listMultiRepoWorkspacesRpc.name);
      assert.ok(listHandler, "必须已注册 listMultiRepoWorkspacesRpc");
      const emptyResult = await listHandler({ workspaceIds: [] }, { paseo: coldPaseo });
      assert.deepEqual(emptyResult, { workspaces: [] });
      await listHandler({ workspaceIds: [] }, { paseo: coldPaseo });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(warmupListCalls, 1, "首次捕获 paseo 应仅触发一次后台预热");

      // 3. 捕获后再次经信箱发起规划请求，端到端成功
      const afterId = "cold_after_00002";
      await writeRequestFile(requestsDir, `req-${afterId}.json`, JSON.stringify(makeEnvelope(afterId)));
      await waitForFile(path.join(responsesDir, `res-${afterId}.json`));
      const afterRes = await readResponse<{ workspaceId: string }>(responsesDir, afterId);
      assert.equal(afterRes.ok, true);
      if (afterRes.ok) {
        assert.equal(afterRes.result.workspaceId, "ws-bridge-1");
      }
    } finally {
      disposePlugin();
      if (prevEnv === undefined) {
        delete process.env[CLAIM_BRIDGE_ENV_VAR];
      } else {
        process.env[CLAIM_BRIDGE_ENV_VAR] = prevEnv;
      }
    }
  });

  it("⑧ 消费端脱敏本机路径与 awt_* 令牌，且 cleanupStaleFiles 仅清理 requests/ 下过期普通 .tmp-* 文件", async () => {
    const tmp = await mkTmpDir("claim-bridge-p24-");
    const bridgeDir = path.join(tmp, "claim-bridge");
    const nowMs = Date.parse("2026-12-21T06:00:00.000Z");

    const bridge = trackBridge(
      startClaimBridge({
        bridgeDir,
        nowFn: () => new Date(nowMs),
        pollIntervalMs: 60_000,
        cleanupIntervalMs: 60_000,
        staleTtlMs: 120_000,
        execute: async () => {
          throw new Error(
            "读取 /Users/alice/.paseo/a.json 与 /home/bob/b.json 及 C:\\Users\\carol\\c.json 失败 awt_test_secret_token_999",
          );
        },
      }),
    );
    await bridge.scanOnce();

    const redactId = "redact_p24_00001";
    await writeRequestFile(
      bridge.requestsDir,
      `req-${redactId}.json`,
      JSON.stringify(
        makeEnvelope(redactId, {
          createdAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + 60_000).toISOString(),
        }),
      ),
    );
    await bridge.scanOnce();
    const redactRes = await readResponse(bridge.responsesDir, redactId);
    assert.equal(redactRes.ok, false);
    if (!redactRes.ok) {
      assert.equal(redactRes.errorCode, "EXECUTION_FAILED");
      assert.ok(!redactRes.errorMessage.includes("alice"));
      assert.ok(!redactRes.errorMessage.includes("bob"));
      assert.ok(!redactRes.errorMessage.includes("carol"));
      assert.ok(!redactRes.errorMessage.includes("awt_test_secret_token_999"));
      assert.match(redactRes.errorMessage, /\/Users\/\[REDACTED\]/);
      assert.match(redactRes.errorMessage, /\/home\/\[REDACTED\]/);
      assert.match(redactRes.errorMessage, /C:\\Users\\\[REDACTED\]/);
    }

    const outsideFile = path.join(tmp, "outside-keep.txt");
    await fs.writeFile(outsideFile, "keep", { mode: 0o600 });
    const staleTmp = path.join(bridge.requestsDir, ".tmp-orphan_req_0001-deadbeef");
    const freshTmp = path.join(bridge.requestsDir, ".tmp-fresh_req_00001-cafebabe");
    const symlinkTmp = path.join(bridge.requestsDir, ".tmp-symlink_req_01-01234567");
    const dirTmp = path.join(bridge.requestsDir, ".tmp-dir_req_000001-89abcdef");
    await fs.writeFile(staleTmp, "{}", { mode: 0o600 });
    await fs.writeFile(freshTmp, "{}", { mode: 0o600 });
    await fs.symlink(outsideFile, symlinkTmp);
    await fs.mkdir(dirTmp, { mode: 0o700 });

    const staleTime = new Date(nowMs - 121_000);
    const freshTime = new Date(nowMs - 30_000);
    await fs.utimes(outsideFile, staleTime, staleTime);
    await fs.utimes(staleTmp, staleTime, staleTime);
    await fs.utimes(dirTmp, staleTime, staleTime);
    await fs.utimes(freshTmp, freshTime, freshTime);

    await bridge.cleanupStaleFiles();

    await assert.rejects(() => fs.access(staleTmp));
    await fs.access(freshTmp);
    await fs.lstat(symlinkTmp);
    await fs.access(outsideFile);
    await fs.access(dirTmp);
  });
});
