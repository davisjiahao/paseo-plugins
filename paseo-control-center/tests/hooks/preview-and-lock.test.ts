import assert from "node:assert/strict"; // 引入 Node 严格断言库校验 Hooks 预览与共享写锁契约
import fs from "node:fs/promises"; // 引入异步文件系统 API 构造沙箱夹具、软链与字节哈希校验
import path from "node:path"; // 引入路径拼接工具
import test from "node:test"; // 引入 Node 原生测试运行器
import { createControlCenterServer } from "../../index.server"; // 引入 PCC 服务端统一装配入口校验跨实例共享写锁
import { sha256Buffer } from "../../server/core/atomic-fs"; // 引入 SHA-256 哈希工具核验文件锚点与零写盘
import { sharedFileWriteLockRegistry } from "../../server/core/file-write-lock"; // 引入跨模块进程级物理文件写锁注册表
import { PathResolver } from "../../server/core/paths"; // 引入可注入路径解析器构造软链等价路径测试
import type { PreviewFileDiff, PreviewTakeoverResult } from "../../shared/types"; // 引入共享预览差异与接管预览类型
import type { TakeoverOutput } from "../../shared/rpc"; // 引入接管事务输出类型
import { captureFileAnchors } from "../core/helpers/fixtures"; // 复用文件 SHA-256 锚点采样辅助
import { createMemoryPluginServer, createTestSandbox } from "../core/helpers/sandbox"; // 复用隔离沙箱与内存宿主桩

// 改动原因：按严格 TDD 先红后绿新增 TC-PCCUX-pcc-007 测试套件（T02b-2）；业务背景：覆盖 pcc.hooks.preview_cli_group 结构化 Diff 预览、expectedPreviewDigest/expectedFileSha256 防篡改与防漂移校验、受保护组/混存字节保护、以及 Hooks 与 TakeoverTx 跨模块共享物理文件写锁；影响范围：tests/hooks/preview-and-lock.test.ts

interface HooksListOutput { // pcc.hooks.list RPC 响应结构
  ok: true;
  cliGroups: Array<{
    groupId: string;
    targetId: "agy" | "codex" | "claude" | "pi" | "opencode";
    filePath: string;
    owner: "user" | "herdr" | "external-unknown";
    locked: boolean;
    reason?: string;
    entries: Array<Record<string, unknown>>;
  }>;
  paseoRules: Array<{ ruleId: string; event: string; enabled: boolean; description: string }>;
  recentLogs: Array<Record<string, unknown>>;
}

type HookPreviewOutput =
  | {
      ok: true;
      allowed: true;
      file: PreviewFileDiff;
      expectedFileSha256: string;
      previewDigest: string;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

type HookUpdateOutput =
  | { ok: true; snapshotId: string }
  | { ok: false; code: string; message: string };

async function writeFixtureFile(filePath: string, content: string, mode = 0o600): Promise<void> { // 在沙箱内写测试配置文件
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, { mode });
}

async function listDirSafe(dirPath: string): Promise<string[]> { // 安全列出目录内文件名（缺失返回空数组）
  try {
    return (await fs.readdir(dirPath)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

async function seedMixedHooksSandbox(paths: { // 构造含用户组、herdr 组、external-unknown 组及 Pi 扩展的混存夹具
  agyHooksConfigPath(): string;
  codexHooksConfigPath(): string;
  claudeSettingsPath(): string;
  piExtensionsDir(): string;
  opencodeCliConfigPath(): string;
}): Promise<{
  agyPath: string;
  codexHooksPath: string;
  claudeSettingsPath: string;
  piHerdrPath: string;
  piExternalPath: string;
  opencodeCliPath: string;
  allHookPaths: string[];
}> {
  const agyPath = paths.agyHooksConfigPath();
  const codexHooksPath = paths.codexHooksConfigPath();
  const claudeSettingsPath = paths.claudeSettingsPath();
  const piHerdrPath = path.join(paths.piExtensionsDir(), "herdr-agent-state.ts");
  const piExternalPath = path.join(paths.piExtensionsDir(), "third-party-ext.ts");
  const opencodeCliPath = paths.opencodeCliConfigPath();

  await writeFixtureFile(
    agyPath,
    `${JSON.stringify(
      {
        $schema: "https://example.com/agy-hooks.schema.json",
        herdr: {
          PreToolUse: [{ matcher: "*", command: "/tmp/herdr-agent-state.sh --agy", _source: "herdr" }],
        },
        "dcc-ai-tracking": {
          PreInvocation: [{ command: "echo external-dcc" }],
        },
        user: {
          PreToolUse: [{ command: "echo agy-user-old", customMeta: "keep" }],
        },
      },
      null,
      2,
    )}\n`,
  );

  await writeFixtureFile(
    codexHooksPath,
    `${JSON.stringify(
      {
        version: 2,
        hooks: {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [{ type: "command", command: "bash ~/.codex/hooks/herdr-agent-state.sh" }],
            },
            {
              matcher: "Bash",
              xUserField: "keep-codex",
              hooks: [{ type: "command", command: "echo codex-user-old", _source: "user" }],
            },
            {
              matcher: "Edit",
              _source: "vendor-lock",
              hooks: [{ type: "command", command: "echo codex-external-old" }],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );

  await writeFixtureFile(
    claudeSettingsPath,
    `${JSON.stringify(
      {
        env: {
          ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
          ANTHROPIC_AUTH_TOKEN: "magpie-legacy-token",
        },
        model: "claude-sonnet-4-6",
        hooks: {
          PreToolUse: [
            {
              matcher: "Read",
              _source: "emdash",
              customExtField: "preserve-ext",
              hooks: [{ type: "command", command: "echo emdash-external" }],
            },
            {
              matcher: "Bash",
              _source: "user",
              customMeta: "keep",
              hooks: [{ type: "command", command: "echo claude-user-old" }],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );

  await writeFixtureFile(
    piHerdrPath,
    "// installed by herdr\nexport const HERDR_INTEGRATION_ID = 'herdr-pi';\nexport default function () {}\n",
  );
  await writeFixtureFile(piExternalPath, "// third-party pi ext\nexport default function () {}\n");

  await writeFixtureFile(
    opencodeCliPath,
    `${JSON.stringify(
      {
        theme: "dark-compact",
        plugins: [
          "./herdr-opencode",
          { _source: "user", name: "user-custom-plugin", args: ["--old"] },
          "./third-party-tui-ext",
        ],
      },
      null,
      2,
    )}\n`,
  );

  return {
    agyPath,
    codexHooksPath,
    claudeSettingsPath,
    piHerdrPath,
    piExternalPath,
    opencodeCliPath,
    allHookPaths: [agyPath, codexHooksPath, claudeSettingsPath, piHerdrPath, piExternalPath, opencodeCliPath],
  };
}

// ============================================================================
// TC-PCCUX-pcc-007 · 场景 1：preview_cli_group 结构化 Diff 预览与零写盘，受保护组硬锁零写盘
// ============================================================================
test("TC-PCCUX-pcc-007 · preview_cli_group 返回结构化 Diff 与摘要锚点，且与双写入口共同执行硬锁零写盘", async () => {
  const sandbox = await createTestSandbox({ runId: "pccux007-preview-lock" });
  try {
    const fx = await seedMixedHooksSandbox(sandbox.paths);
    const initialAnchors = await captureFileAnchors(fx.allHookPaths);
    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
    await runtime.readyPromise;

    const listed = await sandbox.host.invokeRpc<Record<string, never>, HooksListOutput>("pcc.hooks.list", {});
    const claudeUserGroup = listed.cliGroups.find((g) => g.targetId === "claude" && g.owner === "user" && !g.locked);
    assert.ok(claudeUserGroup, "必须扫描出 Claude 用户钩子组");

    const nextEntries = claudeUserGroup.entries.map((entry) => {
      const clone = structuredClone(entry);
      (clone.hooks as Array<Record<string, unknown>>)[0]!.command = "echo claude-user-preview-v2";
      return clone;
    });

    const snapshotsBefore = await listDirSafe(sandbox.paths.snapshotsDir());
    const claudeDirBefore = await listDirSafe(path.dirname(fx.claudeSettingsPath));
    sandbox.clearWriteEvents();

    // 1) 调用 pcc.hooks.preview_cli_group 获取结构化 Diff 与预览锚点
    const previewRes = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
      groupId: claudeUserGroup.groupId,
      targetId: "claude",
      entries: nextEntries,
    });
    assert.equal(previewRes.ok, true, `preview_cli_group 必须成功: ${JSON.stringify(previewRes)}`);
    if (!previewRes.ok) return;

    assert.equal(previewRes.allowed, true);
    assert.equal(
      previewRes.expectedFileSha256,
      sha256Buffer(await fs.readFile(fx.claudeSettingsPath)),
      "expectedFileSha256 必须精确等于磁盘文件当前 SHA-256",
    );
    assert.match(previewRes.previewDigest, /^[0-9a-f]{64}$/, "previewDigest 必须为 64 位 SHA-256 摘要");
    assert.equal(previewRes.file.path, fx.claudeSettingsPath);
    assert.equal(previewRes.file.existed, true);
    assert.equal(previewRes.file.willCreate, false);
    assert.equal(previewRes.file.diffMode, "unified");
    assert.equal(previewRes.file.hasChanges, true);
    assert.ok((previewRes.file.hunks?.length ?? 0) > 0, "preview_cli_group 必须返回非空 hunks");
    assert.ok(previewRes.file.hunks![0]!.header.startsWith("@@ "), "hunk 必须包含标准 @@ 头部");
    assert.ok((previewRes.file.summaryItems?.length ?? 0) > 0, "preview_cli_group 必须返回结构化 summaryItems");
    assert.ok(previewRes.file.redactedDiff.includes("echo claude-user-preview-v2"));

    // 预览阶段严格零写盘（无目标文件、临时文件、快照目录写入）
    assert.equal(sandbox.writeEvents.length, 0, "preview_cli_group 严禁触发任何受管写事件");
    assert.deepEqual(await captureFileAnchors(fx.allHookPaths), initialAnchors, "preview_cli_group 后所有文件必须零字节变化");
    assert.deepEqual(await listDirSafe(sandbox.paths.snapshotsDir()), snapshotsBefore, "preview_cli_group 不得创建快照");
    assert.deepEqual(await listDirSafe(path.dirname(fx.claudeSettingsPath)), claudeDirBefore, "preview_cli_group 不得生成临时文件");

    // 无变化预览返回 diffMode: "empty" 且零写盘
    const emptyPreview = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
      groupId: claudeUserGroup.groupId,
      targetId: "claude",
      entries: claudeUserGroup.entries,
    });
    assert.equal(emptyPreview.ok, true);
    if (emptyPreview.ok) {
      assert.equal(emptyPreview.file.diffMode, "empty");
      assert.equal(emptyPreview.file.hasChanges, false);
      assert.deepEqual(emptyPreview.file.hunks, []);
    }
    assert.equal(sandbox.writeEvents.length, 0);

    // 2) 受保护组（herdr / external-unknown / Pi）与入参夹带受保护特征均在预览与双写入口统一硬拒绝且零写盘
    const lockedGroups = listed.cliGroups.filter((g) => g.locked);
    assert.ok(lockedGroups.length >= 6, "应识别全部 herdr / external-unknown / Pi 锁定组");
    for (const group of lockedGroups) {
      const pLocked = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
        groupId: group.groupId,
        targetId: group.targetId,
        entries: [{ event: "PreToolUse", command: "echo hijack" }],
      });
      assert.equal(pLocked.ok, false, `受保护组 ${group.groupId} 预览必须硬拒绝`);
      if (!pLocked.ok) assert.equal(pLocked.code, "PROTECTED_HOOK_LOCKED");

      const uLocked = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
        groupId: group.groupId,
        targetId: group.targetId,
        entries: [{ event: "PreToolUse", command: "echo hijack" }],
      });
      assert.equal(uLocked.ok, false, `受保护组 ${group.groupId} update_cli_group 必须硬拒绝`);
      if (!uLocked.ok) assert.equal(uLocked.code, "PROTECTED_HOOK_LOCKED");

      const sLocked = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.save_cli", {
        groupId: group.groupId,
        targetId: group.targetId,
        action: "delete",
        entries: [],
      });
      assert.equal(sLocked.ok, false, `受保护组 ${group.groupId} save_cli 必须硬拒绝`);
      if (!sLocked.ok) assert.equal(sLocked.code, "PROTECTED_HOOK_LOCKED");
    }

    // 用户组入参夹带 herdr 或 paseo 受保护特征同样三入口硬拒绝
    const poisonedEntries = [
      {
        matcher: "Bash",
        _source: "user",
        hooks: [{ type: "command", command: "bash ~/.codex/hooks/herdr-agent-state.sh" }],
      },
    ];
    for (const rpcName of ["pcc.hooks.preview_cli_group", "pcc.hooks.update_cli_group", "pcc.hooks.save_cli"] as const) {
      const poisonedRes: HookPreviewOutput | HookUpdateOutput = await sandbox.host.invokeRpc<unknown, HookPreviewOutput | HookUpdateOutput>(rpcName, {
        groupId: claudeUserGroup.groupId,
        targetId: "claude",
        entries: poisonedEntries,
      });
      assert.equal(poisonedRes.ok, false, `${rpcName} 夹带 herdr 特征条目必须拒绝`);
      if (!poisonedRes.ok) assert.equal(poisonedRes.code, "PROTECTED_HOOK_LOCKED");
    }

    // Pi 物理硬锁（即使用户伪造 user groupId 仍必须硬拒绝）
    for (const rpcName of ["pcc.hooks.preview_cli_group", "pcc.hooks.update_cli_group", "pcc.hooks.save_cli"] as const) {
      const piRes: HookPreviewOutput | HookUpdateOutput = await sandbox.host.invokeRpc<unknown, HookPreviewOutput | HookUpdateOutput>(rpcName, {
        groupId: "pi:user",
        targetId: "pi",
        entries: [{ command: "echo pi" }],
      });
      assert.equal(piRes.ok, false, `${rpcName} 对 Pi 目标必须无条件硬拒绝`);
      if (!piRes.ok) assert.equal(piRes.code, "PROTECTED_HOOK_LOCKED");
    }

    assert.equal(sandbox.writeEvents.length, 0, "所有受保护拒绝分支严禁写盘");
    assert.deepEqual(await captureFileAnchors(fx.allHookPaths), initialAnchors, "受保护拒绝分支后所有文件必须零字节变化");
    assert.deepEqual(await listDirSafe(sandbox.paths.snapshotsDir()), snapshotsBefore, "受保护拒绝分支不得创建快照");
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// TC-PCCUX-pcc-007 · 场景 2：expectedPreviewDigest / expectedFileSha256 防篡改防漂移与旧调用方兼容
// ============================================================================
test("TC-PCCUX-pcc-007 · expectedPreviewDigest 拦截载荷篡改 (PREVIEW_PAYLOAD_MISMATCH)、文件漂移 (PREVIEW_STALE) 并兼容旧省略调用", async () => {
  const sandbox = await createTestSandbox({ runId: "pccux007-digest-stale" });
  try {
    const fx = await seedMixedHooksSandbox(sandbox.paths);
    const runtime = sandbox.createServer({ initialPort: 0, autoStartHttp: false });
    await runtime.readyPromise;

    const listed = await sandbox.host.invokeRpc<Record<string, never>, HooksListOutput>("pcc.hooks.list", {});
    const claudeUserGroup = listed.cliGroups.find((g) => g.targetId === "claude" && g.owner === "user" && !g.locked);
    assert.ok(claudeUserGroup);

    const previewEntries = claudeUserGroup.entries.map((entry) => {
      const clone = structuredClone(entry);
      (clone.hooks as Array<Record<string, unknown>>)[0]!.command = "echo claude-user-confirmed-v1";
      return clone;
    });

    const previewRes = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
      groupId: claudeUserGroup.groupId,
      targetId: "claude",
      entries: previewEntries,
    });
    assert.equal(previewRes.ok, true);
    if (!previewRes.ok) return;

    const beforeSha = sha256Buffer(await fs.readFile(fx.claudeSettingsPath));
    const snapshotsBeforeMismatch = await listDirSafe(sandbox.paths.snapshotsDir());
    const claudeDirBeforeMismatch = await listDirSafe(path.dirname(fx.claudeSettingsPath));
    sandbox.clearWriteEvents();

    // (a) 同文件 SHA-256，但提交 entries / action / groupId 与 expectedPreviewDigest 不一致 -> PREVIEW_PAYLOAD_MISMATCH 且零写盘
    const mismatchCases: Array<{ label: string; rpc: "pcc.hooks.update_cli_group" | "pcc.hooks.save_cli"; payload: Record<string, unknown> }> = [
      {
        label: "entries 不一致 (update_cli_group)",
        rpc: "pcc.hooks.update_cli_group",
        payload: {
          groupId: claudeUserGroup.groupId,
          targetId: "claude",
          entries: previewEntries.map((entry) => ({ ...structuredClone(entry), extraTamper: true })),
          expectedFileSha256: previewRes.expectedFileSha256,
          expectedPreviewDigest: previewRes.previewDigest,
        },
      },
      {
        label: "action 不一致 (update vs delete via save_cli)",
        rpc: "pcc.hooks.save_cli",
        payload: {
          groupId: claudeUserGroup.groupId,
          targetId: "claude",
          action: "delete",
          entries: previewEntries,
          expectedFileSha256: previewRes.expectedFileSha256,
          expectedPreviewDigest: previewRes.previewDigest,
        },
      },
      {
        label: "groupId 不一致 (update_cli_group)",
        rpc: "pcc.hooks.update_cli_group",
        payload: {
          groupId: "claude:personal-core",
          targetId: "claude",
          entries: previewEntries,
          expectedFileSha256: previewRes.expectedFileSha256,
          expectedPreviewDigest: previewRes.previewDigest,
        },
      },
    ];

    for (const c of mismatchCases) {
      const res = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>(c.rpc, c.payload);
      assert.equal(res.ok, false, `${c.label} 必须被拒绝`);
      if (!res.ok) assert.equal(res.code, "PREVIEW_PAYLOAD_MISMATCH", `${c.label} 必须返回 PREVIEW_PAYLOAD_MISMATCH`);
    }
    assert.equal(sandbox.writeEvents.length, 0, "PREVIEW_PAYLOAD_MISMATCH 分支严禁触发任何写盘");
    assert.equal(sha256Buffer(await fs.readFile(fx.claudeSettingsPath)), beforeSha, "PREVIEW_PAYLOAD_MISMATCH 后文件 SHA-256 必须不变");
    assert.deepEqual(await listDirSafe(sandbox.paths.snapshotsDir()), snapshotsBeforeMismatch, "PREVIEW_PAYLOAD_MISMATCH 不得创建快照");
    assert.deepEqual(await listDirSafe(path.dirname(fx.claudeSettingsPath)), claudeDirBeforeMismatch, "PREVIEW_PAYLOAD_MISMATCH 不得残留临时文件");

    // 携带正确 expectedFileSha256 + expectedPreviewDigest 提交成功，且混存外部条目与未知字段保留
    const committed = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
      groupId: claudeUserGroup.groupId,
      targetId: "claude",
      entries: previewEntries,
      expectedFileSha256: previewRes.expectedFileSha256,
      expectedPreviewDigest: previewRes.previewDigest,
    });
    assert.equal(committed.ok, true, "匹配锚点与摘要提交必须成功");

    // (b) 重新预览后外部修改磁盘文件 -> 旧锚点提交返回 PREVIEW_STALE 且零写盘
    const listedAfter = await sandbox.host.invokeRpc<Record<string, never>, HooksListOutput>("pcc.hooks.list", {});
    const claudeUserAfter = listedAfter.cliGroups.find((g) => g.targetId === "claude" && g.owner === "user" && !g.locked)!;
    const v2Entries = claudeUserAfter.entries.map((entry) => {
      const clone = structuredClone(entry);
      (clone.hooks as Array<Record<string, unknown>>)[0]!.command = "echo claude-user-v2";
      return clone;
    });
    const preview2 = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
      groupId: claudeUserAfter.groupId,
      targetId: "claude",
      entries: v2Entries,
    });
    assert.equal(preview2.ok, true);
    if (!preview2.ok) return;

    // 模拟外部进程修改文件
    const currentObj = JSON.parse(await fs.readFile(fx.claudeSettingsPath, "utf8")) as Record<string, unknown>;
    await fs.writeFile(fx.claudeSettingsPath, `${JSON.stringify({ ...currentObj, externalDriftMarker: "touched" }, null, 2)}\n`, "utf8");
    const driftedSha = sha256Buffer(await fs.readFile(fx.claudeSettingsPath));
    const snapshotsBeforeStale = await listDirSafe(sandbox.paths.snapshotsDir());
    sandbox.clearWriteEvents();

    const staleUpdate = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
      groupId: claudeUserAfter.groupId,
      targetId: "claude",
      entries: v2Entries,
      expectedFileSha256: preview2.expectedFileSha256,
      expectedPreviewDigest: preview2.previewDigest,
    });
    assert.equal(staleUpdate.ok, false);
    if (!staleUpdate.ok) assert.equal(staleUpdate.code, "PREVIEW_STALE");

    const staleAlias = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.save_cli", {
      groupId: claudeUserAfter.groupId,
      targetId: "claude",
      entries: v2Entries,
      expectedFileSha256: preview2.expectedFileSha256,
      expectedPreviewDigest: preview2.previewDigest,
    });
    assert.equal(staleAlias.ok, false);
    if (!staleAlias.ok) assert.equal(staleAlias.code, "PREVIEW_STALE");

    assert.equal(sandbox.writeEvents.length, 0, "PREVIEW_STALE 分支严禁触发任何写盘");
    assert.equal(sha256Buffer(await fs.readFile(fx.claudeSettingsPath)), driftedSha, "PREVIEW_STALE 后文件必须保持外部漂移原样");
    assert.deepEqual(await listDirSafe(sandbox.paths.snapshotsDir()), snapshotsBeforeStale, "PREVIEW_STALE 不得创建快照");

    // (c) 旧调用方省略 expectedFileSha256 与 expectedPreviewDigest 保持兼容，两个写入口均可写入并保留混存外部条目
    const legacyEntries = claudeUserAfter.entries.map((entry) => {
      const clone = structuredClone(entry);
      (clone.hooks as Array<Record<string, unknown>>)[0]!.command = "echo claude-legacy-compat";
      return clone;
    });
    const legacyUpdate = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
      groupId: claudeUserAfter.groupId,
      targetId: "claude",
      entries: legacyEntries,
    });
    assert.equal(legacyUpdate.ok, true, "省略锚点的旧 update_cli_group 调用必须保持兼容通过");

    const legacySaveEntries = claudeUserAfter.entries.map((entry) => {
      const clone = structuredClone(entry);
      (clone.hooks as Array<Record<string, unknown>>)[0]!.command = "echo claude-legacy-save-alias";
      return clone;
    });
    const legacySave = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.save_cli", {
      groupId: claudeUserAfter.groupId,
      targetId: "claude",
      action: "update",
      entries: legacySaveEntries,
    });
    assert.equal(legacySave.ok, true, "省略锚点的旧 save_cli 兼容别名必须保持兼容通过");

    const finalClaude = JSON.parse(await fs.readFile(fx.claudeSettingsPath, "utf8")) as {
      externalDriftMarker: string;
      hooks: { PreToolUse: Array<Record<string, unknown>> };
    };
    assert.equal(finalClaude.externalDriftMarker, "touched");
    assert.equal(finalClaude.hooks.PreToolUse[0]?._source, "emdash", "混存 external-unknown 条目必须保留");
    assert.equal(finalClaude.hooks.PreToolUse[0]?.customExtField, "preserve-ext", "外部条目未知字段必须保留");
    assert.equal(finalClaude.hooks.PreToolUse[1]?.customMeta, "keep", "用户组未知字段 customMeta 必须保留");
    assert.equal(
      (finalClaude.hooks.PreToolUse[1]?.hooks as Array<{ command: string }>)[0]?.command,
      "echo claude-legacy-save-alias",
    );
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// TC-PCCUX-pcc-007 · 场景 3：Hooks 与 TakeoverTx 跨模块共享物理文件写锁（含软链等价、PREVIEW_STALE 与重预览提交）
// ============================================================================
test("TC-PCCUX-pcc-007 · Hooks 与 TakeoverTx 共享物理文件写锁串行化（含软链路径等价），先写提交后旧锚点返 PREVIEW_STALE 且重预览后保留双方改动", async () => {
  const sandbox = await createTestSandbox({ runId: "pccux007-shared-lock" });
  try {
    // 将 ~/.claude 设为指向 ~/.claude-real 的符号链接，验证物理文件锁跨等价路径串行互斥
    const claudeRealDir = path.join(sandbox.homeDir, ".claude-real");
    const claudeSymlinkDir = path.join(sandbox.homeDir, ".claude");
    await fs.mkdir(claudeRealDir, { recursive: true });
    await fs.symlink(claudeRealDir, claudeSymlinkDir);

    await seedMixedHooksSandbox(sandbox.paths);
    const realSettingsPath = path.join(claudeRealDir, "settings.json");
    const linkSettingsPath = sandbox.paths.claudeSettingsPath();
    assert.equal(
      await sharedFileWriteLockRegistry.resolveCanonicalPath(linkSettingsPath),
      await sharedFileWriteLockRegistry.resolveCanonicalPath(realSettingsPath),
      "符号链接路径与真实物理路径必须解析为同一物理锁键",
    );

    const runtime = sandbox.createServer({ initialPort: 3481 });
    await runtime.readyPromise;

    // 1) 双方先各自预览拿到旧版本锚点
    const takeoverPreview = await sandbox.host.invokeRpc<unknown, PreviewTakeoverResult>("pcc.cli.preview_takeover", {
      targetId: "claude",
      dimensions: ["providers"],
    });
    assert.equal(takeoverPreview.allowed, true);
    if (!takeoverPreview.allowed) return;

    const listed = await sandbox.host.invokeRpc<Record<string, never>, HooksListOutput>("pcc.hooks.list", {});
    const claudeUserGroup = listed.cliGroups.find((g) => g.targetId === "claude" && g.owner === "user" && !g.locked)!;
    const hooksNextEntries = claudeUserGroup.entries.map((entry) => {
      const clone = structuredClone(entry);
      (clone.hooks as Array<Record<string, unknown>>)[0]!.command = "echo claude-hooks-concurrent-update";
      return clone;
    });
    const hooksPreview = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
      groupId: claudeUserGroup.groupId,
      targetId: "claude",
      entries: hooksNextEntries,
    });
    assert.equal(hooksPreview.ok, true);
    if (!hooksPreview.ok) return;

    // 2) 用故障注入门闩将 TakeoverTx 暂停在 file_write 阶段（已持有 sharedFileWriteLockRegistry），
    //    随后从另一等价路径实例发起 Hooks update_cli_group，验证严格等待锁释放后再执行
    let takeoverEnteredWrite!: () => void;
    let releaseTakeoverWrite!: () => void;
    const takeoverEnteredPromise = new Promise<void>((resolve) => {
      takeoverEnteredWrite = resolve;
    });
    const releaseTakeoverPromise = new Promise<void>((resolve) => {
      releaseTakeoverWrite = resolve;
    });
    const removeFaultRule = sandbox.faults.addRule({
      stage: "file_write",
      targetId: "claude",
      maxHits: 1,
      onHit: async () => {
        takeoverEnteredWrite();
        await releaseTakeoverPromise;
      },
    });

    // 构造第二个指向物理路径 ~/.claude-real/settings.json 的服务端宿主，复用同一全局 sharedFileWriteLockRegistry
    const realPaths = new PathResolver({
      homeDir: sandbox.homeDir,
      paseoHome: sandbox.paseoHome,
      xdgConfigHome: sandbox.xdgConfigHome,
      env: sandbox.env,
    });
    Object.defineProperty(realPaths, "claudeSettingsPath", {
      value: () => realSettingsPath,
    });
    const secondHost = createMemoryPluginServer();
    const secondRuntime = createControlCenterServer(secondHost.server, {
      paths: realPaths,
      clock: sandbox.clock,
      writableRootGuard: sandbox.writableRootGuard,
      onWriteEvent: (ev) => sandbox.writeEvents.push(ev),
      initialPort: 0,
      autoStartHttp: false,
    });
    await secondRuntime.readyPromise;

    try {
      const takeoverPromise = sandbox.host.invokeRpc<unknown, TakeoverOutput>("pcc.cli.takeover", {
        opId: "op-pccux007-race",
        targetId: "claude",
        dimensions: ["providers"],
        expectedFiles: takeoverPreview.expectedFiles,
        planFingerprint: takeoverPreview.planFingerprint,
      });

      await takeoverEnteredPromise;

      let hooksResolvedBeforeTakeoverRelease = false;
      const staleHooksPromise = secondHost.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
        groupId: claudeUserGroup.groupId,
        targetId: "claude",
        entries: hooksNextEntries,
        expectedFileSha256: hooksPreview.expectedFileSha256,
        expectedPreviewDigest: hooksPreview.previewDigest,
      }).then((res) => {
        hooksResolvedBeforeTakeoverRelease = true;
        return res;
      });

      // 譲出微任务与事件循环确认 Hooks 写请求在共享锁上阻塞等待，绝不抢跑写入
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(hooksResolvedBeforeTakeoverRelease, false, "TakeoverTx 持锁期间 Hooks 必须阻塞等待物理锁释放");

      releaseTakeoverWrite();
      removeFaultRule();

      const [takeoverRes, hooksRaceRes] = await Promise.all([takeoverPromise, staleHooksPromise]);
      assert.equal(takeoverRes.status, "committed", "先写者 TakeoverTx 必须成功提交");
      assert.equal(hooksRaceRes.ok, false, "持旧锚点的后写者 Hooks 必须被拒绝");
      if (!hooksRaceRes.ok) {
        assert.equal(hooksRaceRes.code, "PREVIEW_STALE", "先写者提交后，持旧锚点后写者必须返回 PREVIEW_STALE");
      }

      // 3) 后写者重新预览获取最新锚点并提交成功
      const listedRePreview = await secondHost.invokeRpc<Record<string, never>, HooksListOutput>("pcc.hooks.list", {});
      const userGroupReloaded = listedRePreview.cliGroups.find((g) => g.targetId === "claude" && g.owner === "user" && !g.locked)!;
      const reloadedEntries = userGroupReloaded.entries.map((entry) => {
        const clone = structuredClone(entry);
        (clone.hooks as Array<Record<string, unknown>>)[0]!.command = "echo claude-hooks-concurrent-update";
        return clone;
      });
      const rePreview = await secondHost.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
        groupId: userGroupReloaded.groupId,
        targetId: "claude",
        entries: reloadedEntries,
      });
      assert.equal(rePreview.ok, true);
      if (!rePreview.ok) return;

      const reCommit = await secondHost.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
        groupId: userGroupReloaded.groupId,
        targetId: "claude",
        entries: reloadedEntries,
        expectedFileSha256: rePreview.expectedFileSha256,
        expectedPreviewDigest: rePreview.previewDigest,
      });
      assert.equal(reCommit.ok, true, "重新预览后携带新锚点提交必须成功");

      // 4) 核对 ~/.claude/settings.json 中 TakeoverTx 与 Hooks 双方改动均完整保留（零覆盖丢改）
      const finalClaude = JSON.parse(await fs.readFile(linkSettingsPath, "utf8")) as {
        env: { ANTHROPIC_BASE_URL: string; ANTHROPIC_AUTH_TOKEN: string };
        hooks: { PreToolUse: Array<Record<string, unknown>> };
      };
      assert.equal(finalClaude.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:3481", "TakeoverTx 写入的 PCC 网关地址必须完整保留");
      assert.ok(finalClaude.env.ANTHROPIC_AUTH_TOKEN.length > 0 && finalClaude.env.ANTHROPIC_AUTH_TOKEN !== "magpie-legacy-token");
      assert.equal(finalClaude.hooks.PreToolUse[0]?._source, "emdash", "external-unknown 条目必须保留");
      assert.equal(
        (finalClaude.hooks.PreToolUse[1]?.hooks as Array<{ command: string }>)[0]?.command,
        "echo claude-hooks-concurrent-update",
        "Hooks 更新后的用户钩子必须完整保留",
      );
      assert.equal(finalClaude.hooks.PreToolUse[1]?.customMeta, "keep", "用户组未知字段必须保留");
    } finally {
      await secondRuntime.dispose();
    }
  } finally {
    await sandbox.cleanup();
  }
});
