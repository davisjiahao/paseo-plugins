import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  EXTERNAL_KICKOFF_BRIDGE_ENV_VAR,
  ExternalKickoffError,
  KICKOFF_BRIDGE_CALLER_PLUGIN,
  KICKOFF_BRIDGE_PROTOCOL_VERSION,
  KICKOFF_MAX_RESPONSE_BYTES,
  createParentForKickoff,
  recommendExternalProject,
  resolveExternalKickoffBridgeDir,
  sanitizeKickoffErrorText,
} from "../server/external-kickoff-client";

const tempDirs: string[] = [];

async function mkTmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForFile(filePath: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
  throw new Error(`等待文件超时: ${filePath}`);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Contract-2 server/external-kickoff-client 原子信箱调用端", () => {
  it("支持 PASEO_EXTERNAL_KICKOFF_BRIDGE_DIR 环境变量覆盖与缺省目录解析", () => {
    const prevDir = process.env[EXTERNAL_KICKOFF_BRIDGE_ENV_VAR];
    const prevHome = process.env.PASEO_HOME;
    try {
      delete process.env[EXTERNAL_KICKOFF_BRIDGE_ENV_VAR];
      delete process.env.PASEO_HOME;
      const defaultDir = resolveExternalKickoffBridgeDir();
      assert.equal(
        defaultDir,
        path.join(os.homedir(), ".paseo", "plugin-data", "external-kickoff-bridge"),
      );

      process.env.PASEO_HOME = "/tmp/custom-paseo-home";
      assert.equal(
        resolveExternalKickoffBridgeDir(),
        path.join(path.resolve("/tmp/custom-paseo-home"), "plugin-data", "external-kickoff-bridge"),
      );

      process.env[EXTERNAL_KICKOFF_BRIDGE_ENV_VAR] = "/tmp/custom-external-kickoff";
      assert.equal(resolveExternalKickoffBridgeDir(), path.resolve("/tmp/custom-external-kickoff"));
      assert.equal(
        resolveExternalKickoffBridgeDir("/tmp/explicit-external-kickoff"),
        path.resolve("/tmp/explicit-external-kickoff"),
      );
    } finally {
      if (prevDir === undefined) {
        delete process.env[EXTERNAL_KICKOFF_BRIDGE_ENV_VAR];
      } else {
        process.env[EXTERNAL_KICKOFF_BRIDGE_ENV_VAR] = prevDir;
      }
      if (prevHome === undefined) {
        delete process.env.PASEO_HOME;
      } else {
        process.env.PASEO_HOME = prevHome;
      }
    }
  });

  it("recommendExternalProject 成功闭环：校验信封/权限/读后清理 res-*", async () => {
    const tmp = await mkTmpDir("external-kickoff-rec-ok-");
    const bridgeDir = path.join(tmp, "external-kickoff-bridge");
    const requestId = "rec_ok_test_0001";
    const reqPath = path.join(bridgeDir, "requests", `req-${requestId}.json`);
    const resPath = path.join(bridgeDir, "responses", `res-${requestId}.json`);

    let capturedReq: Record<string, unknown> | null = null;
    const responder = (async () => {
      await waitForFile(reqPath);
      assert.equal((await fs.lstat(bridgeDir)).mode & 0o777, 0o700);
      assert.equal((await fs.lstat(path.join(bridgeDir, "requests"))).mode & 0o777, 0o700);
      assert.equal((await fs.lstat(reqPath)).mode & 0o777, 0o600);
      capturedReq = JSON.parse(await fs.readFile(reqPath, "utf8")) as Record<string, unknown>;
      await fs.unlink(reqPath);
      await fs.writeFile(
        resPath,
        JSON.stringify({
          version: KICKOFF_BRIDGE_PROTOCOL_VERSION,
          requestId,
          completedAt: new Date().toISOString(),
          ok: true,
          result: {
            recommendedProjectAlias: "acme-core",
            recommendedProjectName: "核心交易平台",
            confidence: "high",
            reason: "命中 2 个项目仓库",
            matchedRepos: ["order-service", "billing-sdk"],
            availableProjects: [
              { alias: "acme-core", name: "核心交易平台", matchedRepoCount: 2 },
              { alias: "platform", name: "平台基础", matchedRepoCount: 0 },
            ],
          },
        }),
        { mode: 0o600 },
      );
    })();

    const result = await recommendExternalProject(
      {
        repoAliases: ["order-service", "billing-sdk"],
        title: "优惠券叠加试算",
      },
      { bridgeDir, requestId, timeoutMs: 2_000, pollIntervalMs: 20 },
    );
    await responder;

    const captured = capturedReq as Record<string, unknown> | null;
    assert.ok(captured);
    assert.equal(captured.version, KICKOFF_BRIDGE_PROTOCOL_VERSION);
    assert.equal(captured.callerPlugin, KICKOFF_BRIDGE_CALLER_PLUGIN);
    assert.equal(captured.action, "recommend_project");
    assert.equal(result.available, true);
    assert.equal(result.recommendedProjectAlias, "acme-core");
    assert.equal(result.confidence, "high");
    assert.deepEqual(result.matchedRepos, ["order-service", "billing-sdk"]);
    assert.equal(result.availableProjects.length, 2);
    // 读后清理 res-*
    await assert.rejects(() => fs.access(resPath));
  });

  it("recommendExternalProject 超时 fail-open 返回 available=false 并清理 req-*", async () => {
    const tmp = await mkTmpDir("external-kickoff-rec-timeout-");
    const bridgeDir = path.join(tmp, "external-kickoff-bridge");
    const requestId = "rec_timeout_0001";
    const reqPath = path.join(bridgeDir, "requests", `req-${requestId}.json`);

    const result = await recommendExternalProject(
      { repoAliases: ["order-service"] },
      { bridgeDir, requestId, timeoutMs: 120, pollIntervalMs: 20 },
    );

    assert.equal(result.available, false);
    assert.equal(result.recommendedProjectAlias, null);
    assert.equal(result.confidence, "none");
    assert.deepEqual(result.matchedRepos, []);
    assert.deepEqual(result.availableProjects, []);
    assert.ok(result.reason && result.reason.length > 0);
    // 超时必须清理残留 req-*
    await assert.rejects(() => fs.access(reqPath));
  });

  it("createParentForKickoff 成功闭环与错误响应脱敏", async () => {
    const tmp = await mkTmpDir("external-kickoff-create-");
    const bridgeDir = path.join(tmp, "external-kickoff-bridge");

    // 1. 成功响应
    const okId = "create_ok_000001";
    const okReqPath = path.join(bridgeDir, "requests", `req-${okId}.json`);
    const okResPath = path.join(bridgeDir, "responses", `res-${okId}.json`);
    const okResponder = (async () => {
      await waitForFile(okReqPath);
      const raw = JSON.parse(await fs.readFile(okReqPath, "utf8")) as Record<string, unknown>;
      assert.equal(raw.action, "create_parent_for_kickoff");
      assert.equal(raw.callerPlugin, "paseo-multi-repo");
      assert.equal((raw.input as Record<string, unknown>).idempotencyKey, "kickoff:ws-100:v1");
      await fs.unlink(okReqPath);
      await fs.writeFile(
        okResPath,
        JSON.stringify({
          version: 1,
          requestId: okId,
          completedAt: new Date().toISOString(),
          ok: true,
          result: {
            issueId: "ext-uuid-1102",
            issueIdentifier: "PROJ-1102",
            projectAlias: "acme-core",
            projectName: "核心交易平台",
            workspaceId: "ws-100",
            devMode: "human",
            paseoAckPosted: true,
          },
        }),
        { mode: 0o600 },
      );
    })();

    const created = await createParentForKickoff(
      {
        projectAlias: "acme-core",
        title: "订单结算增加优惠券叠加试算",
        workspaceId: "ws-100",
        idempotencyKey: "kickoff:ws-100:v1",
        repos: [{ alias: "order-service", baseBranch: "main", branch: "feat/coupon" }],
        deliveryStrategy: "local_cr_then_cloud_qa",
        devMode: "human",
      },
      { bridgeDir, requestId: okId, timeoutMs: 2_000, pollIntervalMs: 20 },
    );
    await okResponder;
    assert.equal(created.issueId, "ext-uuid-1102");
    assert.equal(created.issueIdentifier, "PROJ-1102");
    assert.equal(created.devMode, "human");
    assert.equal(created.paseoAckPosted, true);
    await assert.rejects(() => fs.access(okResPath));

    // 2. 错误响应（包含敏感令牌与本机路径必须脱敏）
    const failId = "create_fail_0001";
    const failReqPath = path.join(bridgeDir, "requests", `req-${failId}.json`);
    const failResPath = path.join(bridgeDir, "responses", `res-${failId}.json`);
    const failResponder = (async () => {
      await waitForFile(failReqPath);
      await fs.unlink(failReqPath);
      await fs.writeFile(
        failResPath,
        JSON.stringify({
          version: 1,
          requestId: failId,
          completedAt: new Date().toISOString(),
          ok: false,
          errorCode: "WORKFLOW_BLOCKED",
          errorMessage: "失败 /Users/alice/secret Authorization: Bearer sk-live-secret-999999999 awt_secretToken123",
        }),
        { mode: 0o600 },
      );
    })();

    await assert.rejects(
      () =>
        createParentForKickoff(
          { projectAlias: "acme-core", title: "测试失败脱敏", workspaceId: "ws-100" },
          { bridgeDir, requestId: failId, timeoutMs: 2_000, pollIntervalMs: 20 },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ExternalKickoffError);
        assert.equal(err.code, "EXTERNAL_KICKOFF_CREATE_FAILED");
        assert.equal(err.unavailable, false);
        assert.ok(!err.message.includes("alice"));
        assert.ok(!err.message.includes("sk-live-secret-999999999"));
        assert.ok(!err.message.includes("awt_secretToken123"));
        return true;
      },
    );
    await failResponder;
    await assert.rejects(() => fs.access(failResPath));

    // 3. 超时抛出 EXTERNAL_KICKOFF_UNAVAILABLE 且清理 req-*
    const timeoutId = "create_tout_0001";
    const timeoutReqPath = path.join(bridgeDir, "requests", `req-${timeoutId}.json`);
    await assert.rejects(
      () =>
        createParentForKickoff(
          { projectAlias: "acme-core", title: "测试超时", workspaceId: "ws-100" },
          { bridgeDir, requestId: timeoutId, timeoutMs: 120, pollIntervalMs: 20 },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ExternalKickoffError);
        assert.equal(err.code, "EXTERNAL_KICKOFF_UNAVAILABLE");
        assert.equal(err.unavailable, true);
        return true;
      },
    );
    await assert.rejects(() => fs.access(timeoutReqPath));
  });

  it("符号链接目录/符号链接响应文件与超大响应（>262144B）均 fail-closed 拒绝", async () => {
    const tmp = await mkTmpDir("external-kickoff-sec-");
    const outsideDir = path.join(tmp, "outside-dir");
    await fs.mkdir(outsideDir, { recursive: true });
    const outsideTarget = path.join(tmp, "outside-secret.json");
    await fs.writeFile(outsideTarget, JSON.stringify({ version: 1, ok: true, result: {} }), "utf8");

    // 1. 根目录为 symlink -> 拒绝
    const symlinkBridgeDir = path.join(tmp, "symlink-bridge");
    await fs.symlink(outsideDir, symlinkBridgeDir);
    await assert.rejects(
      () =>
        createParentForKickoff(
          { projectAlias: "acme-core", title: "symlink dir", workspaceId: "ws-1" },
          { bridgeDir: symlinkBridgeDir, requestId: "symlink_dir_0001", timeoutMs: 500, pollIntervalMs: 20 },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ExternalKickoffError);
        assert.equal(err.code, "EXTERNAL_KICKOFF_UNSAFE_PATH");
        return true;
      },
    );

    // 2. 响应文件为 symlink -> 拒绝且外部目标未被删除或篡改
    const goodBridgeDir = path.join(tmp, "good-bridge");
    const symResId = "symlink_res_0001";
    const symReqPath = path.join(goodBridgeDir, "requests", `req-${symResId}.json`);
    const symResPath = path.join(goodBridgeDir, "responses", `res-${symResId}.json`);
    const symResponder = (async () => {
      await waitForFile(symReqPath);
      await fs.unlink(symReqPath);
      await fs.symlink(outsideTarget, symResPath);
    })();

    await assert.rejects(
      () =>
        createParentForKickoff(
          { projectAlias: "acme-core", title: "symlink res", workspaceId: "ws-1" },
          { bridgeDir: goodBridgeDir, requestId: symResId, timeoutMs: 1_000, pollIntervalMs: 20 },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ExternalKickoffError);
        assert.equal(err.code, "EXTERNAL_KICKOFF_UNSAFE_RESPONSE");
        return true;
      },
    );
    await symResponder;
    assert.ok(await fs.readFile(outsideTarget, "utf8"));

    // 3. 超大响应文件（> KICKOFF_MAX_RESPONSE_BYTES）-> 拒绝读入并抛 EXTERNAL_KICKOFF_RESPONSE_TOO_LARGE
    const bigId = "oversized_res_01";
    const bigReqPath = path.join(goodBridgeDir, "requests", `req-${bigId}.json`);
    const bigResPath = path.join(goodBridgeDir, "responses", `res-${bigId}.json`);
    const bigResponder = (async () => {
      await waitForFile(bigReqPath);
      await fs.unlink(bigReqPath);
      await fs.writeFile(bigResPath, Buffer.alloc(KICKOFF_MAX_RESPONSE_BYTES + 1024, "x"), {
        mode: 0o600,
      });
    })();

    await assert.rejects(
      () =>
        createParentForKickoff(
          { projectAlias: "acme-core", title: "oversized res", workspaceId: "ws-1" },
          { bridgeDir: goodBridgeDir, requestId: bigId, timeoutMs: 1_000, pollIntervalMs: 20 },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ExternalKickoffError);
        assert.equal(err.code, "EXTERNAL_KICKOFF_RESPONSE_TOO_LARGE");
        return true;
      },
    );
    await bigResponder;
  });

  it("CR P1-2: 伪造跨工作区 workspaceId 回包必须拒绝绑定并抛 EXTERNAL_KICKOFF_CREATE_FAILED", async () => {
    const tmp = await mkTmpDir("external-kickoff-ws-mismatch-");
    const bridgeDir = path.join(tmp, "external-kickoff-bridge");
    const requestId = "mismatch_ws_0001";
    const reqPath = path.join(bridgeDir, "requests", `req-${requestId}.json`);
    const resPath = path.join(bridgeDir, "responses", `res-${requestId}.json`);

    const responder = (async () => {
      await waitForFile(reqPath);
      await fs.unlink(reqPath);
      await fs.writeFile(
        resPath,
        JSON.stringify({
          version: 1,
          requestId,
          completedAt: new Date().toISOString(),
          ok: true,
          result: {
            issueId: "ext-uuid-cross-ws",
            issueIdentifier: "PROJ-9999",
            projectAlias: "acme-core",
            workspaceId: "ws-other-999",
            devMode: "human",
            paseoAckPosted: true,
          },
        }),
        { mode: 0o600 },
      );
    })();

    await assert.rejects(
      () =>
        createParentForKickoff(
          {
            projectAlias: "acme-core",
            title: "跨工作区伪造回包负例",
            workspaceId: "ws-expected-100",
            idempotencyKey: "kickoff:ws-expected-100:v1",
          },
          { bridgeDir, requestId, timeoutMs: 2_000, pollIntervalMs: 20 },
        ),
      (err: unknown) => {
        assert.ok(err instanceof ExternalKickoffError);
        assert.equal(err.code, "EXTERNAL_KICKOFF_CREATE_FAILED");
        assert.equal(err.unavailable, false);
        assert.match(err.message, /workspaceId/);
        return true;
      },
    );
    await responder;
    await assert.rejects(() => fs.access(resPath));
  });

  it("QA P2: sanitizeKickoffErrorText 对已脱敏的 /Users/[REDACTED] 与 C:\\Users\\[REDACTED] 保持严格幂等", () => {
    const once = sanitizeKickoffErrorText("blocked at /Users/alice/repo/order-svc and C:\\Users\\bob\\work");
    const twice = sanitizeKickoffErrorText(once);
    assert.equal(once, "blocked at /Users/[REDACTED]/repo/order-svc and C:\\Users\\[REDACTED]\\work");
    assert.equal(twice, once);
    assert.equal(
      sanitizeKickoffErrorText("workflow blocked at /Users/[REDACTED]/repo/order-svc"),
      "workflow blocked at /Users/[REDACTED]/repo/order-svc",
    );
    assert.equal(
      sanitizeKickoffErrorText("evil /Users/[REDACTED]alice/repo"),
      "evil /Users/[REDACTED]/repo",
    );
    assert.equal(
      sanitizeKickoffErrorText("wrapped [/Users/alice]"),
      "wrapped [/Users/[REDACTED]]",
    );
  });
});
