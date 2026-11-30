import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
// 原因：在 T1 TDD RED 阶段导入升级后的 SessionDockStateStore 及正反向迁移辅助函数；业务背景：验证无自锁迁移、失败不盲覆写与回滚再升级闭环；影响范围：state-migration 单测。
import {
  SessionDockStateStore,
  checkMigrationEnvPrecondition,
  handoffMigrateStateFile,
  mergeDockStates,
  readStateFileUnlocked,
  type PersistedSessionDockState,
} from "../server/state";

// 原因：构造标准测试用临时目录并在 finally 中安全还原权限并清理；业务背景：严格隔离 ~/.paseo/plugin-data 生产目录；影响范围：全部状态迁移单测。
async function withTempDirs(
  fn: (dirs: { rootDir: string; targetDir: string; legacyDir: string }) => Promise<void>,
): Promise<void> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "sd001-state-"));
  const targetDir = path.join(rootDir, "session-dock");
  const legacyDir = path.join(rootDir, "subagent-dock");
  try {
    await fn({ rootDir, targetDir, legacyDir });
  } finally {
    // 原因：还原可能被 chmod 改写为只读的目录与文件权限；业务背景：确保 rm 递归清理不会因 EACCES 失败；影响范围：临时目录清理。
    await chmod(rootDir, 0o700).catch(() => undefined);
    await chmod(targetDir, 0o700).catch(() => undefined);
    await chmod(legacyDir, 0o700).catch(() => undefined);
    await chmod(path.join(targetDir, "state.json"), 0o600).catch(() => undefined);
    await chmod(path.join(legacyDir, "state.json"), 0o600).catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true });
  }
}

test("TC-SD001-08: 首次直接调用 updateState 无自锁完成幂等迁移并保留旧备份", async () => {
  await withTempDirs(async ({ targetDir, legacyDir }) => {
    // 原因：写入旧版 version: 1 state.json（无 autoSteerRecords 字段）；业务背景：模拟升级前历史数据；影响范围：迁移输入。
    await mkdir(legacyDir, { recursive: true, mode: 0o700 });
    const legacyStatePath = path.join(legacyDir, "state.json");
    const legacyPayload = {
      version: 1,
      dispatchedChildren: {
        "child-0": { parentAgentId: "parent-0", createdAt: "2026-11-29T01:00:00.000Z" },
      },
      reportedTurns: {
        "child-0:turn-0": {
          parentAgentId: "parent-0",
          status: "completed",
          finishedAt: "2026-11-29T01:01:00.000Z",
        },
      },
    };
    await writeFile(legacyStatePath, `${JSON.stringify(legacyPayload, null, 2)}\n`, { mode: 0o600 });

    const store = new SessionDockStateStore(targetDir, { legacyBaseDir: legacyDir });
    const startedAt = Date.now();
    // 原因：跳过 readState 直接首调 markDispatchedTask（内部触发 updateState）；业务背景：验证 stateWriteQueue 内调无锁读绝不自锁；影响范围：updateState。
    await store.markDispatchedTask("child-1", "parent-0", "2026-11-29T01:02:00.000Z");
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 1000, `首次直接 updateState 耗时 ${elapsedMs}ms 应 < 1000ms`);

    const state = await store.readState();
    assert.ok(state.dispatchedChildren["child-0"], "应迁出旧 child-0");
    assert.ok(state.dispatchedChildren["child-1"], "应保留新写入 child-1");
    assert.ok(state.reportedTurns["child-0:turn-0"], "应迁出旧 reportedTurns");

    // 原因：校验目标目录 0700 与文件 0600 权限以及旧文件完整保留；业务背景：安全持久化与只读备份契约；影响范围：POSIX 权限。
    const dirStat = await stat(targetDir);
    const fileStat = await stat(store.stateFilePath);
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);
    const legacyAfter = JSON.parse(await readFile(legacyStatePath, "utf8")) as PersistedSessionDockState;
    assert.equal(Object.keys(legacyAfter.dispatchedChildren).length, 1);
  });
});

test("TC-SD001-08: 并发读写与目标已存在时不覆盖，autoSteerRecords 向后兼容持久化", async () => {
  await withTempDirs(async ({ targetDir, legacyDir }) => {
    await mkdir(legacyDir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(legacyDir, "state.json"),
      JSON.stringify({
        version: 1,
        dispatchedChildren: { "child-legacy": { parentAgentId: "p-1", createdAt: "2026-11-29T01:00:00.000Z" } },
        reportedTurns: {},
      }),
    );

    const store = new SessionDockStateStore(targetDir, { legacyBaseDir: legacyDir });
    // 原因：并发触发 readState 与多次 updateState；业务背景：验证队列串行且仅迁移一次零丢失；影响范围：并发一致性。
    await Promise.all([
      store.readState(),
      store.markDispatchedTask("child-a", "p-1", "2026-11-29T01:01:00.000Z"),
      store.markReportedTurn("child-a", "turn-a", {
        parentAgentId: "p-1",
        status: "completed",
        finishedAt: "2026-11-29T01:02:00.000Z",
      }),
      store.updateAutoSteerRecord("p-1", {
        status: "inflight",
        turnId: "turn-main-1",
        lastAttemptAt: 1796000000000,
        lastSteerAt: 1796000000000,
        turnCount: 1,
        lastIssueKey: "looping:same:abc",
      }),
    ]);

    const current = await store.readState();
    assert.ok(current.dispatchedChildren["child-legacy"]);
    assert.ok(current.dispatchedChildren["child-a"]);
    assert.ok(current.reportedTurns["child-a:turn-a"]);
    assert.equal(current.autoSteerRecords?.["p-1"]?.status, "inflight");
    assert.equal(current.autoSteerRecords?.["p-1"]?.turnCount, 1);

    // 原因：向旧路径写入新键并新建 store；业务背景：验证目标文件已存在时绝不被旧文件覆盖；影响范围：幂等迁移。
    await writeFile(
      path.join(legacyDir, "state.json"),
      JSON.stringify({
        version: 1,
        dispatchedChildren: { "child-newer-legacy": { parentAgentId: "p-1", createdAt: "2026-11-29T02:00:00.000Z" } },
        reportedTurns: {},
      }),
    );
    const store2 = new SessionDockStateStore(targetDir, { legacyBaseDir: legacyDir });
    const afterReopen = await store2.readState();
    assert.ok(afterReopen.dispatchedChildren["child-a"]);
    assert.equal(afterReopen.dispatchedChildren["child-newer-legacy"], undefined);
  });
});

test("TC-SD001-08: 损坏 JSON 与无权限 EACCES 禁止盲覆写且恢复后可重试成功", async () => {
  await withTempDirs(async ({ targetDir, legacyDir }) => {
    const warnings: string[] = [];
    const logger = {
      info: () => {},
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => warnings.push(args.map(String).join(" ")),
    };

    // 原因：先写入损坏 JSON "{broken" 到目标文件；业务背景：验证损坏时读侧安全降级且写侧绝不盲写覆盖；影响范围：防丢历史。
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    const targetPath = path.join(targetDir, "state.json");
    await writeFile(targetPath, "{broken", { mode: 0o600 });

    const store = new SessionDockStateStore(targetDir, { legacyBaseDir: legacyDir, logger });
    const readFallback = await store.readState();
    assert.deepEqual(readFallback.dispatchedChildren, {});
    assert.ok(warnings.length > 0, "损坏 JSON 应输出 warn/error 告警");

    await assert.rejects(
      () => store.markDispatchedTask("child-x", "p-1", "2026-11-29T01:00:00.000Z"),
      /corrupt|invalid|state/i,
    );
    assert.equal(await readFile(targetPath, "utf8"), "{broken", "损坏文件绝不能被空态覆写");

    // 原因：验证空文件同样视作损坏/异常并不盲覆写；业务背景：防止 0 字节文件被当作全新空态覆写；影响范围：readStateFileUnlocked。
    await writeFile(targetPath, "", { mode: 0o600 });
    const emptyRead = await readStateFileUnlocked(targetPath);
    assert.equal(emptyRead.ok, false);
    assert.equal(emptyRead.reason, "corrupt");

    // 原因：写入合法数据后收紧目录/文件权限模拟 EACCES，确认不被覆写并在恢复权限后成功重试；业务背景：权限异常保护；影响范围：updateState。
    await writeFile(
      targetPath,
      JSON.stringify({
        version: 1,
        dispatchedChildren: { "child-safe": { parentAgentId: "p-1", createdAt: "2026-11-29T01:00:00.000Z" } },
        reportedTurns: {},
      }),
      { mode: 0o600 },
    );
    await chmod(targetPath, 0o000);
    await assert.rejects(() => store.markDispatchedTask("child-y", "p-1", "2026-11-29T01:01:00.000Z"));
    await chmod(targetPath, 0o600);
    await store.markDispatchedTask("child-y", "p-1", "2026-11-29T01:01:00.000Z");
    const recovered = await store.readState();
    assert.ok(recovered.dispatchedChildren["child-safe"]);
    assert.ok(recovered.dispatchedChildren["child-y"]);
  });
});

test("TC-SD001-08: 前置环境变量拦截、写入校验失败不归档及升级-回滚-再升级生命周期", async () => {
  await withTempDirs(async ({ targetDir, legacyDir }) => {
    // 原因：验证切换/回滚前若误设 PERSONAL_CORE_SUBAGENT_DOCK_STATE 指向旧备份必须拦截；业务背景：闭合 RISK-SD001-01/02；影响范围：checkMigrationEnvPrecondition。
    const blockedEnv = checkMigrationEnvPrecondition({
      PERSONAL_CORE_SUBAGENT_DOCK_STATE: "/tmp/old-backup/subagent-dock/state.json",
    });
    assert.equal(blockedEnv.ok, false);
    const cleanEnv = checkMigrationEnvPrecondition({});
    assert.equal(cleanEnv.ok, true);

    // 原因：构造阶段 1 旧态 child-0/turn-0；业务背景：测试完整 5 步生命周期；影响范围：正向与反向迁移。
    await mkdir(legacyDir, { recursive: true, mode: 0o700 });
    const legacyPath = path.join(legacyDir, "state.json");
    const targetPath = path.join(targetDir, "state.json");
    await writeFile(
      legacyPath,
      JSON.stringify({
        version: 1,
        dispatchedChildren: { "child-0": { parentAgentId: "p-1", createdAt: "2026-11-29T01:00:00.000Z" } },
        reportedTurns: {
          "child-0:turn-0": { parentAgentId: "p-1", status: "completed", finishedAt: "2026-11-29T01:00:10.000Z" },
        },
      }),
      { mode: 0o600 },
    );

    // 原因：升级并新写入 child-1/turn-1 与 autoSteerRecords；业务背景：模拟新版本运行期写入；影响范围：SessionDockStateStore。
    const storeV1 = new SessionDockStateStore(targetDir, { legacyBaseDir: legacyDir });
    await storeV1.markDispatchedTask("child-1", "p-1", "2026-11-29T01:01:00.000Z");
    await storeV1.markReportedTurn("child-1", "turn-1", {
      parentAgentId: "p-1",
      status: "completed",
      finishedAt: "2026-11-29T01:01:30.000Z",
    });
    await storeV1.updateAutoSteerRecord("p-1", {
      status: "sent",
      turnId: "turn-main",
      lastAttemptAt: 1796000001000,
      lastSteerAt: 1796000001000,
      turnCount: 1,
      lastIssueKey: "looping:same:1",
    });

    // 原因：注入写后读取校验失败模拟回滚交接中断；业务背景：验证校验失败时来源新文件绝不被归档；影响范围：handoffMigrateStateFile。
    const rollbackArchivePath = path.join(targetDir, "state.json.rollback-1.bak");
    const failedRollback = await handoffMigrateStateFile({
      sourcePath: targetPath,
      targetPath: legacyPath,
      archiveSourceAs: rollbackArchivePath,
      env: {},
      verifyRead: async () => ({ ok: false, reason: "corrupt" }),
    });
    assert.equal(failedRollback.ok, false);
    const sourceStillActive = await readStateFileUnlocked(targetPath);
    assert.equal(sourceStillActive.ok, true, "校验失败时来源激活态文件必须保持原状");

    // 原因：解除失败注入后重试回滚交接；业务背景：验证幂等重试成功并归档新文件；影响范围：回滚收敛。
    const okRollback = await handoffMigrateStateFile({
      sourcePath: targetPath,
      targetPath: legacyPath,
      archiveSourceAs: rollbackArchivePath,
      env: {},
    });
    assert.equal(okRollback.ok, true);
    const activeAfterRollback = await readStateFileUnlocked(targetPath);
    assert.equal(activeAfterRollback.ok, false);
    assert.equal(activeAfterRollback.reason, "not_found", "回滚成功后激活态 session-dock/state.json 应已归档");
    const archiveCheck = await readStateFileUnlocked(rollbackArchivePath);
    assert.equal(archiveCheck.ok, true);

    // 原因：模拟回滚后旧版向 legacyPath 写入 child-2/turn-2；业务背景：覆盖回滚期增量写入；影响范围：反向与再升级。
    const legacyRolledBack = await readStateFileUnlocked(legacyPath);
    assert.equal(legacyRolledBack.ok, true);
    if (legacyRolledBack.ok) {
      const withOldWrite = mergeDockStates(legacyRolledBack.state, {
        version: 1,
        dispatchedChildren: { "child-2": { parentAgentId: "p-1", createdAt: "2026-11-29T01:03:00.000Z" } },
        reportedTurns: {
          "child-2:turn-2": { parentAgentId: "p-1", status: "failed", finishedAt: "2026-11-29T01:03:30.000Z" },
        },
      });
      await writeFile(legacyPath, `${JSON.stringify(withOldWrite, null, 2)}\n`, { mode: 0o600 });
    }

    // 原因：再次构造 SessionDockStateStore 执行二次升级迁移；业务背景：验证 child-0..2 与 turn-0..2 完整保留；影响范围：再升级。
    const storeV2 = new SessionDockStateStore(targetDir, { legacyBaseDir: legacyDir });
    const finalState = await storeV2.readState();
    assert.deepEqual(Object.keys(finalState.dispatchedChildren).sort(), ["child-0", "child-1", "child-2"]);
    assert.deepEqual(Object.keys(finalState.reportedTurns).sort(), [
      "child-0:turn-0",
      "child-1:turn-1",
      "child-2:turn-2",
    ]);
  });
});

test("CR P1-06: JSON 语法合法但内部字段结构损坏时，旧路径迁移与新路径写入均保留原始字节不覆写", async () => {
  await withTempDirs(async ({ targetDir, legacyDir }) => {
    const warnings: string[] = [];
    const logger = {
      info: () => {},
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => warnings.push(args.map(String).join(" ")),
    };
    const corruptPayloads = [
      // 原因：dispatchedChildren 为字符串而非记录映射；业务背景：验证 P1-06 运行时结构校验；影响范围：normalizeParsedState。
      JSON.stringify({ version: 1, dispatchedChildren: "bad-string", reportedTurns: {} }),
      // 原因：reportedTurns 为数组或状态非法；业务背景：验证 P1-06 运行时结构校验；影响范围：normalizeParsedState。
      JSON.stringify({
        version: 1,
        dispatchedChildren: {},
        reportedTurns: { "c1:t1": { parentAgentId: "p1", status: "unknown", finishedAt: "2026-11-29T00:00:00Z" } },
      }),
      // 原因：autoSteerRecords 内部 turnCount 非法负数；业务背景：验证 P1-06 运行时结构校验；影响范围：normalizeParsedState。
      JSON.stringify({
        version: 1,
        dispatchedChildren: {},
        reportedTurns: {},
        autoSteerRecords: {
          p1: {
            status: "sent",
            lastSteerAt: 1000,
            lastAttemptAt: 1000,
            turnId: "t1",
            turnCount: -1,
            lastIssueKey: null,
          },
        },
      }),
      // 原因：autoSteerRecords 内部 turnCount 为非整数 0.5；业务背景：验证 P1-06 闭合后拒绝迁移及覆写非整数计数；影响范围：normalizeParsedState。
      JSON.stringify({
        version: 1,
        dispatchedChildren: {},
        reportedTurns: {},
        autoSteerRecords: {
          p1: {
            status: "sent",
            lastSteerAt: 1000,
            lastAttemptAt: 1000,
            turnId: "t1",
            turnCount: 0.5,
            lastIssueKey: null,
          },
        },
      }),
    ];

    // ① 新路径结构损坏：readState 降级返回空态，后续写入必须拒绝并完整保留原始字节
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    const targetPath = path.join(targetDir, "state.json");
    for (const rawBytes of corruptPayloads) {
      await writeFile(targetPath, rawBytes, { mode: 0o600 });
      const store = new SessionDockStateStore(targetDir, { legacyBaseDir: legacyDir, logger });
      const readRes = await store.readState();
      assert.deepEqual(readRes.dispatchedChildren, {});
      await assert.rejects(() => store.markDispatchedTask("c-new", "p1", "2026-11-29T01:00:00Z"), /corrupt|阻止/);
      assert.equal(await readFile(targetPath, "utf8"), rawBytes, "新路径结构损坏文件字节必须原样保留");
    }

    // ② 旧路径结构损坏且新路径尚未创建：迁移与写入均必须拦截并完整保留旧路径原始字节，且不得在目标路径落盘空态
    await rm(targetPath, { force: true });
    await mkdir(legacyDir, { recursive: true, mode: 0o700 });
    const legacyPath = path.join(legacyDir, "state.json");
    for (const rawBytes of corruptPayloads) {
      await writeFile(legacyPath, rawBytes, { mode: 0o600 });
      const store = new SessionDockStateStore(targetDir, { legacyBaseDir: legacyDir, logger });
      const readRes = await store.readState();
      assert.deepEqual(readRes.dispatchedChildren, {});
      await assert.rejects(() => store.markDispatchedTask("c-new", "p1", "2026-11-29T01:00:00Z"), /corrupt|阻止/);
      assert.equal(await readFile(legacyPath, "utf8"), rawBytes, "旧路径结构损坏文件字节必须原样保留");
      const targetCheck = await readStateFileUnlocked(targetPath);
      assert.equal(targetCheck.ok, false);
      if (!targetCheck.ok) {
        assert.equal(targetCheck.reason, "not_found", "旧路径损坏时绝不得向新路径写入空状态覆盖历史");
      }
    }
  });
});

test("DispatchedChildRecord.lastUsage 读写闭环、旧版无 lastUsage 兼容读取与损坏字段严格隔离", async () => {
  await withTempDirs(async ({ targetDir, legacyDir }) => {
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    const targetPath = path.join(targetDir, "state.json");

    // 原因：先写入不含 lastUsage 的旧版 state.json，验证 100% 向后兼容读取；业务背景：不破坏既有持久化记录与 personal_core_guard.py；影响范围：normalizeParsedState。
    await writeFile(
      targetPath,
      JSON.stringify({
        version: 1,
        dispatchedChildren: {
          "child-legacy": { parentAgentId: "p-1", createdAt: "2026-11-30T01:00:00.000Z" },
        },
        reportedTurns: {},
      }),
      { mode: 0o600 },
    );

    const store = new SessionDockStateStore(targetDir, { legacyBaseDir: legacyDir });
    const legacyState = await store.readState();
    assert.equal(legacyState.dispatchedChildren["child-legacy"]?.parentAgentId, "p-1");
    assert.equal(legacyState.dispatchedChildren["child-legacy"]?.lastUsage, undefined);
    assert.equal(await store.getDispatchedChildUsage("child-legacy"), null);

    // 原因：验证 recordDispatchedChildUsage 持久化有效 Token 用量并在重新实例化后完整读回；业务背景：跨重启恢复派发卡 Token；影响范围：recordDispatchedChildUsage/getDispatchedChildUsage。
    const saved = await store.recordDispatchedChildUsage("child-legacy", {
      contextWindowUsedTokens: 131_000,
      inputTokens: 120_000,
      cachedInputTokens: 625_000,
      cacheWriteInputTokens: 10_000,
      outputTokens: 19_500,
    });
    assert.equal(saved, true);

    // 原因：未登记在 dispatchedChildren 的子会话调用 recordDispatchedChildUsage 必须直接 no-op 返回 false 且不补建条目；业务背景：P1-1 严守 create.after 唯一建项边界；影响范围：recordDispatchedChildUsage。
    assert.equal(
      await store.recordDispatchedChildUsage("child-unregistered", { contextWindowUsedTokens: 500 }),
      false,
    );
    assert.equal(await store.hasDispatchedTask("child-unregistered"), false);

    // 原因：空对象或全 0 写入应返回 false 且绝不覆盖已有有效 lastUsage；业务背景：保护持久化用量不被清空；影响范围：recordDispatchedChildUsage。
    assert.equal(
      await store.recordDispatchedChildUsage("child-legacy", { contextWindowUsedTokens: 0, inputTokens: 0 }),
      false,
    );
    // 原因：重复调用 markDispatchedTask 时保留已有 lastUsage；业务背景：防重复标记抹除用量；影响范围：markDispatchedTask。
    await store.markDispatchedTask("child-legacy", "p-1", "2026-11-30T01:00:00.000Z");

    const reopened = new SessionDockStateStore(targetDir, { legacyBaseDir: legacyDir });
    const reloadedUsage = await reopened.getDispatchedChildUsage("child-legacy");
    assert.deepEqual(reloadedUsage, {
      contextWindowUsedTokens: 131_000,
      inputTokens: 120_000,
      cachedInputTokens: 625_000,
      cacheWriteInputTokens: 10_000,
      outputTokens: 19_500,
    });

    // 原因：验证损坏的 lastUsage（非对象/负数/字符串）触发严格校验判 corrupt 且不覆写原始文件；业务背景：遵循既有 corrupt 隔离规则；影响范围：normalizeParsedState。
    const corruptLastUsagePayloads = [
      JSON.stringify({
        version: 1,
        dispatchedChildren: {
          "child-bad": { parentAgentId: "p-1", createdAt: "2026-11-30T01:00:00.000Z", lastUsage: "bad" },
        },
        reportedTurns: {},
      }),
      JSON.stringify({
        version: 1,
        dispatchedChildren: {
          "child-bad": {
            parentAgentId: "p-1",
            createdAt: "2026-11-30T01:00:00.000Z",
            lastUsage: { contextWindowUsedTokens: -10 },
          },
        },
        reportedTurns: {},
      }),
      JSON.stringify({
        version: 1,
        dispatchedChildren: {
          "child-bad": {
            parentAgentId: "p-1",
            createdAt: "2026-11-30T01:00:00.000Z",
            lastUsage: { inputTokens: "120k" },
          },
        },
        reportedTurns: {},
      }),
    ];

    for (const rawBytes of corruptLastUsagePayloads) {
      await writeFile(targetPath, rawBytes, { mode: 0o600 });
      const checked = await readStateFileUnlocked(targetPath);
      assert.equal(checked.ok, false);
      if (!checked.ok) {
        assert.equal(checked.reason, "corrupt");
      }
      await assert.rejects(
        () => reopened.recordDispatchedChildUsage("child-other", { contextWindowUsedTokens: 100 }),
        /corrupt|阻止/,
      );
      assert.equal(await readFile(targetPath, "utf8"), rawBytes);
    }
  });
});
