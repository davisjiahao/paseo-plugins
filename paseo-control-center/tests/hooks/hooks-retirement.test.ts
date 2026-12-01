import assert from "node:assert/strict"; // 引入 Node 严格断言库校验全部 M4 契约与负面约束
import fs from "node:fs/promises"; // 引入文件系统 API 构造沙箱夹具与校验字节 SHA-256
import path from "node:path"; // 引入路径拼接工具
import test from "node:test"; // 引入 Node 原生测试运行器
import { readFileAnchor, sha256Buffer, statPermissionMode } from "../../server/core/atomic-fs"; // 引入只读文件锚点、哈希与权限读取工具
import { HookOwnershipClassifier } from "../../server/modules/hooks/classifier"; // 引入 M4 Hook 归属分类器（TDD 先红后绿）
import type { ManagedTargetId, TargetInspection } from "../../shared/types"; // 引入 T0 共享目标探测类型
import { captureFileAnchors, seedData011RetireReady } from "../core/helpers/fixtures"; // 复用 T0 共享夹具与可退场基线
import { createTestSandbox } from "../core/helpers/sandbox"; // 复用 T0 强隔离测试沙箱

// 改动原因：按 TDD 先红后绿编写 M4 测试套件 tests/hooks/hooks-retirement.test.ts，完整覆盖 TC-PCC-pcc-023（双层 Hooks 含 4 处 herdr + external-unknown 硬锁、混存保真与写前快照、Paseo 生命周期探针）与 TC-PCC-pcc-024（Magpie 安全退场 5 条件、4 阻断反例、M2→M4 共享视图三路径、改端口与 Token 轮换失效、3425 占位存活）；业务背景：对应 Ticket 05 验收门槛；影响范围：tests/hooks/hooks-retirement.test.ts

interface HooksListOutput { // pcc.hooks.list RPC 响应类型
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
  paseoRules: Array<{
    ruleId: string;
    event: string;
    enabled: boolean;
    description: string;
  }>;
  recentLogs: Array<{
    ts: string;
    ruleId: string;
    event: string;
    durationMs: number;
    status: "ok" | "error";
    detail?: string;
  }>;
}

type HookUpdateOutput =
  | { ok: true; snapshotId: string }
  | { ok: false; code: string; message: string };

interface RetirementSelfCheckOutput { // pcc.retirement.self_check RPC 响应类型
  checkedAt: string;
  activePort: number;
  gatewayTokenEpoch: number;
  results: Array<{
    targetId: ManagedTargetId;
    ok: boolean;
    effectiveConfigFingerprint: string;
    error?: string;
  }>;
}

interface RetirementStatusOutput { // pcc.retirement.status RPC 响应类型
  safeToRetire: boolean;
  activePort: number;
  blockers: Array<{
    kind: "target_magpie_ref" | "target_drift_or_unverified" | "target_parse_error" | "enabled_magpie_mcp";
    targetOrServerId: string;
    detail: string;
  }>;
  targets: TargetInspection[];
  unmanagedMagpieClients: string[];
}

async function writeFixtureFile(filePath: string, content: string, mode?: number): Promise<void> { // 沙箱内写测试夹具文件辅助
  await fs.mkdir(path.dirname(filePath), { recursive: true }); // 确保父目录存在
  await fs.writeFile(filePath, content, mode !== undefined ? { mode } : undefined); // 写入固定字节
}

async function seedData010HooksFixtures(paths: { // 构造 DATA-PCC-pcc-010：覆盖 5 CLI 格式、4 处 herdr 特征、混存 U/H/X 与未知字段
  agyHooksConfigPath(): string;
  codexConfigPath(): string;
  codexHooksConfigPath(): string;
  claudeSettingsPath(): string;
  piExtensionsDir(): string;
  opencodeCliConfigPath(): string;
}): Promise<{
  agyPath: string;
  codexHooksPath: string;
  codexTomlPath: string;
  claudeSettingsPath: string;
  piHerdrPath: string;
  piExternalPath: string;
  opencodeCliPath: string;
  allHookPaths: string[];
}> {
  const agyPath = paths.agyHooksConfigPath(); // AGY hooks.json 路径
  const codexHooksPath = paths.codexHooksConfigPath(); // Codex hooks.json 路径
  const codexTomlPath = paths.codexConfigPath(); // Codex config.toml 路径（含 [hooks.state]）
  const claudeSettingsPath = paths.claudeSettingsPath(); // Claude settings.json 路径
  const piHerdrPath = path.join(paths.piExtensionsDir(), "herdr-agent-state.ts"); // Pi herdr 独立扩展文件
  const piExternalPath = path.join(paths.piExtensionsDir(), "rtk.ts"); // Pi 其他第三方独立扩展文件
  const opencodeCliPath = paths.opencodeCliConfigPath(); // OpenCode cli.json 路径

  // 1) AGY：顶层 "herdr" 键 + 未知外部键 "dcc-ai-tracking" + 用户组 "user" + 未知顶层元数据
  await writeFixtureFile(
    agyPath,
    `${JSON.stringify(
      {
        $schema: "https://example.local/agy-hooks.schema.json",
        herdr: {
          PreInvocation: [
            {
              matcher: "*",
              command: "bash '/sandbox/.gemini/config/hooks/herdr-agent-state.sh' session",
              args: ["--mode", "session"],
              xHerdrMeta: { version: 4 },
            },
          ],
        },
        user: {
          PreToolUse: [
            {
              matcher: "Bash",
              command: "echo user-hook-v1",
              args: ["--tag", "old-arg"],
              xUserExtra: "keep-user-extra",
            },
          ],
        },
        "dcc-ai-tracking": {
          PostToolUse: [
            {
              matcher: "Bash",
              command: "node /opt/dcc/track.js --event post",
              xDccFlag: true,
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );

  // 2) Codex：同事件数组内混存 H / U / X（含重复 matcher、固定顺序、args 与未知字段）+ config.toml [hooks.state]
  await writeFixtureFile(
    codexHooksPath,
    `${JSON.stringify(
      {
        version: 2,
        unknownRootNote: "preserve-root-unknown",
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: "bash '/sandbox/.codex/herdr-agent-state.sh' pre-tool",
                  args: ["--pane", "main"],
                },
              ],
              xHerdrOrder: 0,
            },
            {
              _source: "user",
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: "echo codex-user-cmd --arg=old",
                },
              ],
              xUserField: "keep-me",
            },
            {
              _source: "external-vendor-x",
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: "node /opt/vendor-x/guard.js --strict",
                  args: ["--strict", "1"],
                },
              ],
              xUnknownVendorField: { nested: [1, 2, 3] },
            },
            {
              matcher: "Write",
              hooks: [
                {
                  type: "command",
                  command: "bash '/sandbox/.codex/herdr-agent-state.sh' write-check",
                },
              ],
              xHerdrOrder: 3,
            },
          ],
          SessionStart: [
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: 'if [ -n "$PASEO_TERMINAL_ID" ]; then "${PASEO_HOOK_CLI:-paseo}" hooks codex start; fi',
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFixtureFile(
    codexTomlPath,
    [
      'model = "gpt-5.3-codex"',
      "",
      "[hooks.state]",
      'trusted_hash = "sha256:do-not-touch"',
      'workspace = "/sandbox/project"',
      "",
    ].join("\n"),
  );

  // 3) Claude：settings.json 含非 hook 字段 env/model 与混存 U/X 钩子
  await writeFixtureFile(
    claudeSettingsPath,
    `${JSON.stringify(
      {
        model: "sonnet",
        env: {
          CUSTOM_KEEP: "preserve-claude-env",
        },
        hooks: {
          PreToolUse: [
            {
              _source: "emdash",
              matcher: "Bash",
              hooks: [{ type: "command", command: "EMDASH_HOOK_CONFIG_VERSION=1 emdash check" }],
              xEmdashMeta: "keep-emdash",
            },
            {
              _source: "user",
              matcher: "Bash",
              hooks: [{ type: "command", command: "echo claude-user-hook --rev=1" }],
              xUserClaude: 42,
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );

  // 4) Pi：独立扩展文件 herdr-agent-state.ts（含 HERDR_INTEGRATION_ID）+ 第三方 rtk.ts
  await writeFixtureFile(
    piHerdrPath,
    [
      "// installed by herdr",
      "// HERDR_INTEGRATION_ID=pi",
      "// VERSION=9",
      "export function activate() { return 'herdr-pi'; }",
      "",
    ].join("\n"),
  );
  await writeFixtureFile(
    piExternalPath,
    [
      "// third-party rtk extension",
      "export function activate() { return 'rtk'; }",
      "",
    ].join("\n"),
  );

  // 5) OpenCode：cli.json 含 "./herdr-opencode" + 用户插件 + 未知外部插件 + TUI 未知字段
  await writeFixtureFile(
    opencodeCliPath,
    `${JSON.stringify(
      {
        theme: "dark-compact",
        keybinds: { submit: "enter" },
        plugins: [
          "./herdr-opencode",
          { name: "./user-local-hook.js", _source: "user", args: ["--old"] },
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
    codexTomlPath,
    claudeSettingsPath,
    piHerdrPath,
    piExternalPath,
    opencodeCliPath,
    allHookPaths: [
      agyPath,
      codexHooksPath,
      codexTomlPath,
      claudeSettingsPath,
      piHerdrPath,
      piExternalPath,
      opencodeCliPath,
    ],
  };
}

// ============================================================================
// TC-PCC-pcc-023 · 子场景 1：HookOwnershipClassifier 5 归属分类与 4 处 herdr 识别
// ============================================================================
test("TC-PCC-pcc-023 · HookOwnershipClassifier 精确区分 5 类归属与 4 处 herdr 特征", () => {
  const classifier = new HookOwnershipClassifier(); // 创建归属分类器实例

  // 1) AGY 顶层 "herdr" 键与脚本特征
  const agyHerdr = classifier.classify({ targetId: "agy", groupKey: "herdr", entry: { command: "bash herdr-agent-state.sh" } });
  assert.equal(agyHerdr.detailedOwner, "herdr");
  assert.equal(agyHerdr.rpcOwner, "herdr");
  assert.equal(agyHerdr.locked, true);

  // 2) Codex 脚本名 herdr-agent-state.sh
  const codexHerdr = classifier.classify({
    targetId: "codex",
    entry: { hooks: [{ type: "command", command: "bash '/Users/demo/.codex/herdr-agent-state.sh' session" }] },
  });
  assert.equal(codexHerdr.detailedOwner, "herdr");
  assert.equal(codexHerdr.locked, true);

  // 3) Pi 扩展文件头 HERDR_INTEGRATION_ID=pi
  const piHerdr = classifier.classify({
    targetId: "pi",
    fileName: "herdr-agent-state.ts",
    rawContent: "// installed by herdr\n// HERDR_INTEGRATION_ID=pi\n",
  });
  assert.equal(piHerdr.detailedOwner, "herdr");
  assert.equal(piHerdr.locked, true);

  // 4) OpenCode cli.json "./herdr-opencode"
  const ocHerdr = classifier.classify({ targetId: "opencode", entry: "./herdr-opencode" });
  assert.equal(ocHerdr.detailedOwner, "herdr");
  assert.equal(ocHerdr.locked, true);

  // 5) user / personal-core / paseo / external-unknown 各自精准分类
  const userRes = classifier.classify({ targetId: "claude", entry: { _source: "user", command: "echo hi" } });
  assert.equal(userRes.detailedOwner, "user");
  assert.equal(userRes.rpcOwner, "user");
  assert.equal(userRes.locked, false);

  const personalCoreRes = classifier.classify({ targetId: "codex", entry: { _source: "personal-core", command: "echo pc" } });
  assert.equal(personalCoreRes.detailedOwner, "personal-core");
  assert.equal(personalCoreRes.rpcOwner, "user");
  assert.equal(personalCoreRes.locked, false);

  const paseoRes = classifier.classify({
    targetId: "codex",
    entry: { hooks: [{ command: 'if [ -n "$PASEO_TERMINAL_ID" ]; then paseo hooks codex; fi' }] },
  });
  assert.equal(paseoRes.detailedOwner, "paseo");
  assert.equal(paseoRes.rpcOwner, "external-unknown");
  assert.equal(paseoRes.locked, true);

  const unknownRes = classifier.classify({ targetId: "claude", entry: { _source: "emdash", command: "emdash run" } });
  assert.equal(unknownRes.detailedOwner, "external-unknown");
  assert.equal(unknownRes.rpcOwner, "external-unknown");
  assert.equal(unknownRes.locked, true);
});

// ============================================================================
// TC-PCC-pcc-023 · 子场景 2：herdr（4 处）与 external-unknown 后端 RPC 硬锁 + 整文件 0 字节变动
// ============================================================================
test("TC-PCC-pcc-023 · herdr 与 external-unknown 经 RPC 修改/删除全硬拒绝且整文件 0 字节变动", async () => {
  const sandbox = await createTestSandbox({ runId: "tc023-lock" }); // 创建独立隔离沙箱
  try {
    const fx = await seedData010HooksFixtures(sandbox.paths); // 铺设 5 CLI 混存夹具
    const beforeAnchors = await captureFileAnchors(fx.allHookPaths); // 记录全部文件初始 SHA-256
    sandbox.clearWriteEvents(); // 清零写观测流水

    const runtime = sandbox.createServer({ initialPort: 3461 }); // 启动服务端
    await runtime.readyPromise; // 等待只读引导完成

    const listed = await sandbox.host.invokeRpc<Record<string, never>, HooksListOutput>("pcc.hooks.list", {}); // 只读扫描全部 Hooks
    assert.equal(listed.ok, true);
    assert.equal(sandbox.writeEvents.length, 0, "启动与 pcc.hooks.list 扫描必须严格零写入");

    // 确认 4 处 herdr 组与 external-unknown 组均被准确识别并加锁
    const lockedGroups = listed.cliGroups.filter((g) => g.locked);
    const herdrTargets = new Set(listed.cliGroups.filter((g) => g.owner === "herdr").map((g) => g.targetId));
    assert.deepEqual([...herdrTargets].sort(), ["agy", "codex", "opencode", "pi"], "4 处 herdr 目标必须全部识别");
    assert.ok(listed.cliGroups.some((g) => g.targetId === "claude" && g.owner === "external-unknown" && g.locked));
    assert.ok(listed.cliGroups.some((g) => g.targetId === "codex" && g.owner === "external-unknown" && g.locked));
    assert.ok(listed.cliGroups.some((g) => g.targetId === "agy" && g.owner === "external-unknown" && g.locked));
    assert.ok(listed.cliGroups.some((g) => g.targetId === "opencode" && g.owner === "external-unknown" && g.locked));

    // 对全部锁定组（herdr + external-unknown）分别通过 update_cli_group 与 save_cli 尝试修改和删除
    for (const group of lockedGroups) {
      const editRes = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
        groupId: group.groupId,
        targetId: group.targetId,
        entries: [{ event: "PreToolUse", command: "echo tampered" }],
      });
      assert.equal(editRes.ok, false, `受保护组 ${group.groupId} 编辑必须被拒绝`);
      if (!editRes.ok) assert.equal(editRes.code, "PROTECTED_HOOK_LOCKED");

      const deleteRes = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
        groupId: group.groupId,
        targetId: group.targetId,
        entries: [],
      });
      assert.equal(deleteRes.ok, false, `受保护组 ${group.groupId} 删除必须被拒绝`);
      if (!deleteRes.ok) assert.equal(deleteRes.code, "PROTECTED_HOOK_LOCKED");

      const saveAliasRes = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.save_cli", {
        groupId: group.groupId,
        targetId: group.targetId,
        action: "delete",
        entries: [],
      });
      assert.equal(saveAliasRes.ok, false, `受保护组 ${group.groupId} 经 pcc.hooks.save_cli 删除必须被拒绝`);
      if (!saveAliasRes.ok) assert.equal(saveAliasRes.code, "PROTECTED_HOOK_LOCKED");
    }

    // 断言所有文件 SHA-256 0 字节变动且零写入事件
    const afterAnchors = await captureFileAnchors(fx.allHookPaths);
    assert.deepEqual(afterAnchors, beforeAnchors, "拒绝受保护组操作后所有文件必须 0 字节变动");
    assert.equal(sandbox.writeEvents.length, 0, "硬拒绝路径严禁触发任何写盘或快照创建");
  } finally {
    await sandbox.cleanup(); // 清理沙箱并核验根外哨兵
  }
});

// ============================================================================
// TC-PCC-pcc-023 · 子场景 3：混存文件编辑用户组 U（写前快照 + H/X 100% 结构保真 + Pi 字节不变）
// ============================================================================
test("TC-PCC-pcc-023 · 混存文件编辑用户组 U：写前 Takeover Snapshot 与 H/X/未知字段/顺序 100% 保真", async () => {
  const sandbox = await createTestSandbox({ runId: "tc023-mixed" }); // 创建隔离沙箱
  try {
    const fx = await seedData010HooksFixtures(sandbox.paths); // 铺设 5 CLI 混存夹具
    const codexBeforeRaw = await fs.readFile(fx.codexHooksPath, "utf8");
    const codexBeforeJson = JSON.parse(codexBeforeRaw) as { hooks: { PreToolUse: Array<Record<string, unknown>> } };
    const codexBeforeSha = sha256Buffer(codexBeforeRaw);
    const codexTomlBefore = await readFileAnchor(fx.codexTomlPath);
    const piHerdrBefore = await readFileAnchor(fx.piHerdrPath);
    const piExtBefore = await readFileAnchor(fx.piExternalPath);

    const runtime = sandbox.createServer({ initialPort: 3461 });
    await runtime.readyPromise;

    const listed = await sandbox.host.invokeRpc<Record<string, never>, HooksListOutput>("pcc.hooks.list", {});
    const codexUserGroup = listed.cliGroups.find((g) => g.targetId === "codex" && g.owner === "user" && !g.locked);
    assert.ok(codexUserGroup, "必须识别 Codex 用户组 U");
    assert.ok(codexUserGroup.reason?.includes("hooks.state"), "Codex 组应提示 [hooks.state] 原样保留与信任说明");

    // 仅修改 Codex 用户组 U 命令末尾的合成参数 --arg=old -> --arg=new
    const updatedCodexEntries = codexUserGroup.entries.map((entry) => {
      const clone = structuredClone(entry);
      const hooksArr = clone.hooks as Array<Record<string, unknown>>;
      hooksArr[0]!.command = "echo codex-user-cmd --arg=new";
      return clone;
    });

    const codexUpdate = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
      groupId: codexUserGroup.groupId,
      targetId: "codex",
      entries: updatedCodexEntries,
    });
    assert.equal(codexUpdate.ok, true, "编辑 Codex 用户组 U 必须成功");
    if (!codexUpdate.ok) return;

    // 校验写前自动生成 Takeover Snapshot (kind === "hook_edit") 且原字节哈希一致
    const snapCheck = await runtime.ctx.snapshots.verifyIntegrity(codexUpdate.snapshotId);
    assert.equal(snapCheck.ok, true, "写前快照完整性必须校验通过");
    if (snapCheck.ok) {
      assert.equal(snapCheck.manifest.kind, "hook_edit");
      assert.equal(snapCheck.manifest.targetId, "codex");
      assert.equal(snapCheck.manifest.files[0]?.sha256, codexBeforeSha);
    }

    // 解析更新后的 Codex hooks.json，断言 H/X 项命令、匹配范围、参数、顺序、未知字段与顶层未知字段 100% 不变
    const codexAfterJson = JSON.parse(await fs.readFile(fx.codexHooksPath, "utf8")) as {
      version: number;
      unknownRootNote: string;
      hooks: { PreToolUse: Array<Record<string, unknown>>; SessionStart: Array<Record<string, unknown>> };
    };
    assert.equal(codexAfterJson.version, 2);
    assert.equal(codexAfterJson.unknownRootNote, "preserve-root-unknown");
    assert.equal(codexAfterJson.hooks.PreToolUse.length, 4);
    assert.deepEqual(codexAfterJson.hooks.PreToolUse[0], codexBeforeJson.hooks.PreToolUse[0], "位置 0 的 herdr 项必须 100% 不变");
    assert.deepEqual(codexAfterJson.hooks.PreToolUse[2], codexBeforeJson.hooks.PreToolUse[2], "位置 2 的 external-unknown 项必须 100% 不变");
    assert.deepEqual(codexAfterJson.hooks.PreToolUse[3], codexBeforeJson.hooks.PreToolUse[3], "位置 3 的 herdr 项必须 100% 不变");
    const updatedUserItem = codexAfterJson.hooks.PreToolUse[1] as { hooks: Array<{ command: string }>; xUserField: string };
    assert.equal(updatedUserItem.hooks[0]?.command, "echo codex-user-cmd --arg=new");
    assert.equal(updatedUserItem.xUserField, "keep-me", "用户组未知字段必须保留");

    // 校验 AGY 混存文件编辑用户组后 herdr 与 dcc-ai-tracking 100% 保留
    const agyBefore = JSON.parse(await fs.readFile(fx.agyPath, "utf8")) as Record<string, unknown>;
    const agyUserGroup = listed.cliGroups.find((g) => g.targetId === "agy" && g.owner === "user" && !g.locked);
    assert.ok(agyUserGroup);
    const agyUpdatedEntries = agyUserGroup.entries.map((entry) => ({ ...structuredClone(entry), command: "echo user-hook-v2" }));
    const agyUpdate = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
      groupId: agyUserGroup.groupId,
      targetId: "agy",
      entries: agyUpdatedEntries,
    });
    assert.equal(agyUpdate.ok, true);
    const agyAfter = JSON.parse(await fs.readFile(fx.agyPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(agyAfter.herdr, agyBefore.herdr, "AGY herdr 键必须 100% 不变");
    assert.deepEqual(agyAfter["dcc-ai-tracking"], agyBefore["dcc-ai-tracking"], "AGY external-unknown 键必须 100% 不变");
    assert.equal(agyAfter.$schema, agyBefore.$schema);

    // 校验 Claude 混存文件编辑用户组后 env/model 与 emdash 项 100% 保留
    const claudeBefore = JSON.parse(await fs.readFile(fx.claudeSettingsPath, "utf8")) as {
      env: Record<string, string>;
      model: string;
      hooks: { PreToolUse: Array<Record<string, unknown>> };
    };
    const claudeUserGroup = listed.cliGroups.find((g) => g.targetId === "claude" && g.owner === "user" && !g.locked);
    assert.ok(claudeUserGroup);
    const claudeUpdate = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
      groupId: claudeUserGroup.groupId,
      targetId: "claude",
      entries: claudeUserGroup.entries.map((entry) => {
        const clone = structuredClone(entry);
        (clone.hooks as Array<Record<string, unknown>>)[0]!.command = "echo claude-user-hook --rev=2";
        return clone;
      }),
    });
    assert.equal(claudeUpdate.ok, true);
    const claudeAfter = JSON.parse(await fs.readFile(fx.claudeSettingsPath, "utf8")) as typeof claudeBefore;
    assert.deepEqual(claudeAfter.env, claudeBefore.env);
    assert.equal(claudeAfter.model, claudeBefore.model);
    assert.deepEqual(claudeAfter.hooks.PreToolUse[0], claudeBefore.hooks.PreToolUse[0], "Claude external-unknown 项必须 100% 不变");

    // 校验 OpenCode cli.json 编辑用户插件后 "./herdr-opencode" 与 "./third-party-tui-ext" 原样保留
    const ocUserGroup = listed.cliGroups.find((g) => g.targetId === "opencode" && g.owner === "user" && !g.locked);
    assert.ok(ocUserGroup);
    const ocUpdate = await sandbox.host.invokeRpc<unknown, HookUpdateOutput>("pcc.hooks.update_cli_group", {
      groupId: ocUserGroup.groupId,
      targetId: "opencode",
      entries: ocUserGroup.entries.map((entry) => ({ ...structuredClone(entry), args: ["--new"] })),
    });
    assert.equal(ocUpdate.ok, true);
    const ocAfter = JSON.parse(await fs.readFile(fx.opencodeCliPath, "utf8")) as {
      theme: string;
      plugins: unknown[];
    };
    assert.equal(ocAfter.theme, "dark-compact");
    assert.equal(ocAfter.plugins[0], "./herdr-opencode", "OpenCode ./herdr-opencode 必须原样保留在原位");
    assert.equal(ocAfter.plugins[2], "./third-party-tui-ext", "OpenCode 外部未知插件必须原样保留在原位");
    assert.deepEqual((ocAfter.plugins[1] as { args: string[] }).args, ["--new"]);

    // 断言 Codex [hooks.state] 与 Pi 独立扩展文件全程 0 字节变动
    assert.deepEqual(await readFileAnchor(fx.codexTomlPath), codexTomlBefore, "Codex [hooks.state] 严禁篡改");
    assert.deepEqual(await readFileAnchor(fx.piHerdrPath), piHerdrBefore, "Pi herdr-agent-state.ts 原件字节必须不变");
    assert.deepEqual(await readFileAnchor(fx.piExternalPath), piExtBefore, "Pi 外部扩展原件字节必须不变");
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// TC-PCC-pcc-023 · 子场景 4：Paseo 生命周期探针 (agent.create.after) off→on→off 0/1/0 + 脱敏日志 + unsubscribe
// ============================================================================
test("TC-PCC-pcc-023 · Paseo 生命周期探针 off→on→off 计数 0/1/0、脱敏环状日志与卸载后不再触发", async () => {
  const sandbox = await createTestSandbox({ runId: "tc023-paseo-hook" });
  try {
    const runtime = sandbox.createServer({ initialPort: 3461 });
    await runtime.readyPromise;

    // 登记合成明文密钥与 7 字符短密文用于校验日志脱敏零泄漏
    const longSecret = "sk-pcc-hook-secret-1234567890abcdef";
    const shortSecret = "S9a8b7c";
    runtime.ctx.redactor.registerSecret(longSecret);
    runtime.ctx.redactor.registerSecret(shortSecret);

    const ruleId = "pcc.probe.agent_create_after";
    const dispatchAgentCreateAfter = async (agentId: string, title: string): Promise<number> => {
      const hooks = sandbox.host.getRegisteredHooks().filter((h) => h.event === "hook:agent.create.after");
      for (const h of hooks) {
        const fn = h.handler as (payload: unknown, ctx: unknown) => Promise<void>;
        await fn(
          {
            agent: {
              id: agentId,
              workspaceId: "ws-1",
              parentAgentId: null,
              provider: "codex",
              cwd: `/sandbox/work/${shortSecret}`,
              title,
              background: false,
              metadata: {},
            },
          },
          { paseo: {}, signal: new AbortController().signal },
        );
      }
      return hooks.length;
    };

    // 1) 初始 off 状态：触发事件 -> 0 执行、0 日志
    const listOff1 = await sandbox.host.invokeRpc<Record<string, never>, HooksListOutput>("pcc.hooks.list", {});
    const probeRule = listOff1.paseoRules.find((r) => r.ruleId === ruleId);
    assert.ok(probeRule, "必须存在 agent.create.after 生命周期探针规则");
    assert.equal(probeRule.enabled, false, "默认初始状态必须为关闭");
    assert.equal(await dispatchAgentCreateAfter("agent-off-1", "off phase"), 0);
    const logsAfterOff1 = await sandbox.host.invokeRpc<Record<string, never>, HooksListOutput>("pcc.hooks.list", {});
    assert.equal(logsAfterOff1.recentLogs.length, 0, "规则关闭时不得产生执行日志");

    // 2) 切换 on：触发一次合成事件 -> 恰好执行 1 次、产生 1 条脱敏日志
    const toggleOn = await sandbox.host.invokeRpc<{ ruleId: string; enabled: boolean }, { ok: boolean; enabled?: boolean }>(
      "pcc.hooks.toggle_paseo_rule",
      { ruleId, enabled: true },
    );
    assert.equal(toggleOn.ok, true);
    assert.equal(toggleOn.enabled, true);

    // 保留 handler 引用用于验证后续 off/dispose 双重守卫
    const activeHook = sandbox.host.getRegisteredHooks().find((h) => h.event === "hook:agent.create.after");
    assert.ok(activeHook, "开启后必须真实调用 server.addHook('agent.create.after', ...)");

    assert.equal(await dispatchAgentCreateAfter("agent-on-1", `Run with Bearer ${longSecret} and ${shortSecret}`), 1);

    const listOn = await sandbox.host.invokeRpc<Record<string, never>, HooksListOutput>("pcc.hooks.list", {});
    assert.equal(listOn.recentLogs.length, 1, "开启时单次事件必须恰好写入 1 条日志");
    const logItem = listOn.recentLogs[0]!;
    assert.equal(logItem.ruleId, ruleId);
    assert.equal(logItem.event, "agent.create.after");
    assert.equal(logItem.status, "ok");
    assert.equal(typeof logItem.durationMs, "number");
    assert.ok(logItem.durationMs >= 0);
    assert.ok(!JSON.stringify(logItem).includes(longSecret), "Hook 日志严禁泄露长明文密钥");
    assert.ok(!JSON.stringify(logItem).includes(shortSecret), "Hook 日志严禁泄露 7 字符短密文");

    // 同步核对 pcc.hooks.logs 别名 RPC 返回一致脱敏日志
    const logsRpc = await sandbox.host.invokeRpc<Record<string, never>, { ok: true; logs: HooksListOutput["recentLogs"] }>(
      "pcc.hooks.logs",
      {},
    );
    assert.equal(logsRpc.ok, true);
    assert.equal(logsRpc.logs.length, 1);

    // 3) 切换 off：真实 unsubscribe + 再次触发事件与旧引用 -> 0 增量
    const toggleOff = await sandbox.host.invokeRpc<{ ruleId: string; enabled: boolean }, { ok: boolean; enabled?: boolean }>(
      "pcc.hooks.toggle_paseo_rule",
      { ruleId, enabled: false },
    );
    assert.equal(toggleOff.ok, true);
    assert.equal(toggleOff.enabled, false);
    assert.equal(await dispatchAgentCreateAfter("agent-off-2", "after off"), 0, "关闭后必须从 addHook 注销");

    // 即使直接调用残留 handler 引用，也不得再执行或写日志
    await (activeHook.handler as (payload: unknown, ctx: unknown) => Promise<void>)(
      { agent: { id: "stale-ref", workspaceId: null, parentAgentId: null, provider: "codex", cwd: "/tmp", title: "stale", background: false, metadata: {} } },
      { paseo: {}, signal: new AbortController().signal },
    );
    const listOff2 = await sandbox.host.invokeRpc<Record<string, never>, HooksListOutput>("pcc.hooks.list", {});
    assert.equal(listOff2.recentLogs.length, 1, "停用后日志条数增量必须为 0");

    // 4) 再次开启并销毁 runtime：验证 PluginCleanup 彻底 unsubscribe
    await sandbox.host.invokeRpc("pcc.hooks.toggle_paseo_rule", { ruleId, enabled: true });
    assert.equal(sandbox.host.getRegisteredHooks().filter((h) => h.event === "hook:agent.create.after").length, 1);
    await runtime.dispose();
    assert.equal(sandbox.host.getRegisteredHooks().filter((h) => h.event === "hook:agent.create.after").length, 0, "销毁后必须注销全部 addHook");
  } finally {
    await sandbox.cleanup();
  }
});

// ============================================================================
// TC-PCC-pcc-024 · Magpie 安全退场契约：基线、4 强制阻断反例、M2→M4 共享视图三路径、改端口/Token 轮换失效与 3425 占位存活
// ============================================================================
test("TC-PCC-pcc-024 · Magpie 退场 5 条件、4 阻断反例、M2→M4 动态视图三路径、改端口/轮换失效与 3425 占位存活", async () => {
  const sandbox = await createTestSandbox({ runId: "tc024-retire" });
  try {
    // 1) 占位或只读观测 3425（模拟并存 Magpie 进程），并写入只读 ~/.config/magpie/library.json（含未纳管客户端）
    const magpiePort = await sandbox.occupyOrObservePort(3425, "magpie-3425");
    const magpieLibraryPath = path.join(sandbox.paths.magpieDir(), "library.json");
    await writeFixtureFile(
      magpieLibraryPath,
      `${JSON.stringify(
        {
          mcpHub: true,
          applied: {
            agy: ["magpie"],
            codex: ["magpie"],
            claude: ["magpie"],
            pi: ["magpie"],
            opencode: ["magpie"],
            "claude-desktop": ["magpie"],
            gemini: ["magpie"],
          },
          mcp: [
            {
              key: "minimax",
              transport: "http",
              url: "http://127.0.0.1:3425/mcp/magpie/tools/minimax",
              hidden: false,
              agents: ["agy", "codex", "claude", "pi", "opencode", "cursor"],
            },
          ],
        },
        null,
        2,
      )}\n`,
      0o644,
    );
    const magpieLibBefore = await readFileAnchor(magpieLibraryPath);
    const magpieLibModeBefore = await statPermissionMode(magpieLibraryPath);

    // 2) 铺设 DATA-PCC-pcc-011 可退场基线（OpenCode Missing，其余全部指向端口 3461）
    await seedData011RetireReady(sandbox.paths, 3461);

    const runtime = sandbox.createServer({ initialPort: 3461 });
    await runtime.readyPromise;

    // 未自检前，已接管目标缺少有效自检记录 -> safeToRetire 必须为 false
    const statusBeforeCheck = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(statusBeforeCheck.safeToRetire, false);
    assert.ok(statusBeforeCheck.blockers.some((b) => b.kind === "target_drift_or_unverified"));
    assert.ok(!statusBeforeCheck.blockers.some((b) => b.targetOrServerId === "opencode"), "Missing 目标 OpenCode 不得阻断");

    // 执行全量自检 -> 建立安全退场基线 safeToRetire === true
    const selfCheck1 = await sandbox.host.invokeRpc<Record<string, never>, RetirementSelfCheckOutput>(
      "pcc.retirement.self_check",
      {},
    );
    assert.equal(selfCheck1.activePort, 3461);
    assert.ok(selfCheck1.results.every((r) => r.ok), "基线全部目标自检必须通过");

    const baselineStatus = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(baselineStatus.safeToRetire, true, "满足 5 条件基线时 safeToRetire 必须为 true");
    assert.equal(baselineStatus.blockers.length, 0);
    const agyInspect = baselineStatus.targets.find((t) => t.targetId === "agy");
    const paseoInspect = baselineStatus.targets.find((t) => t.targetId === "paseo");
    const opencodeInspect = baselineStatus.targets.find((t) => t.targetId === "opencode");
    assert.equal(agyInspect?.dimensionStatuses.providers, "not_applicable", "AGY providers 必须为 not_applicable 且不阻断");
    assert.equal(paseoInspect?.dimensionStatuses.mcp, "not_applicable", "Paseo mcp 必须为 not_applicable 且不阻断");
    assert.equal(opencodeInspect?.status, "Missing", "OpenCode Missing 不阻断退场");
    assert.ok(baselineStatus.unmanagedMagpieClients.includes("claude-desktop"), "必须单列未纳管客户端 claude-desktop");
    assert.ok(baselineStatus.unmanagedMagpieClients.includes("gemini"), "必须单列未纳管客户端 gemini");
    assert.ok(baselineStatus.unmanagedMagpieClients.includes("cursor"), "必须单列未纳管客户端 cursor");
    assert.ok(!baselineStatus.unmanagedMagpieClients.includes("codex"), "已纳管 5 CLI 不得混入 unmanagedMagpieClients");

    // ------------------------------------------------------------------------
    // 反例 1：同端口配置漂移未重检（改 Codex 活动模型合法别名，保持端口 3461 与 Token 不变）
    // ------------------------------------------------------------------------
    const codexOrigText = await fs.readFile(sandbox.paths.codexConfigPath(), "utf8");
    await fs.writeFile(sandbox.paths.codexConfigPath(), `model = "gpt-5.4-codex"\n${codexOrigText}`, "utf8");
    const afterSamePortDrift = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(afterSamePortDrift.safeToRetire, false, "反例 1：同端口配置指纹变化未重检必须阻断");
    assert.ok(
      afterSamePortDrift.blockers.some((b) => b.kind === "target_drift_or_unverified" && b.targetOrServerId === "codex"),
      "反例 1 必须给出 codex 的 target_drift_or_unverified 阻断",
    );
    // 重新自检后恢复 true
    await sandbox.host.invokeRpc("pcc.retirement.self_check", { targetId: "codex" });
    const recovered1 = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>("pcc.retirement.status", {});
    assert.equal(recovered1.safeToRetire, true, "重新健康自检后应恢复 safeToRetire=true");

    // ------------------------------------------------------------------------
    // 反例 2：仅剩 Pi settings.json fallback 指向 magpie/group/complex
    // ------------------------------------------------------------------------
    const piSettingsOrig = await fs.readFile(sandbox.paths.piSettingsPath(), "utf8");
    await fs.writeFile(
      sandbox.paths.piSettingsPath(),
      JSON.stringify({ defaultProvider: "pcc", defaultModel: "pcc/group/normal", fallback: ["magpie/group/complex"] }),
      "utf8",
    );
    const afterPiFallback = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(afterPiFallback.safeToRetire, false, "反例 2：仅剩 Pi fallback magpie/* 必须阻断");
    assert.ok(
      afterPiFallback.blockers.some((b) => b.kind === "target_magpie_ref" && b.targetOrServerId === "pi"),
      "反例 2 必须给出 pi 的 target_magpie_ref 阻断",
    );
    await fs.writeFile(sandbox.paths.piSettingsPath(), piSettingsOrig, "utf8");
    assert.equal(
      (await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>("pcc.retirement.status", {})).safeToRetire,
      true,
    );

    // ------------------------------------------------------------------------
    // 反例 3：仅剩 Paseo agents.metadataGeneration.providers[0].model 指向 magpie/group/normal
    // ------------------------------------------------------------------------
    const paseoOrig = await fs.readFile(sandbox.paths.paseoConfigPath(), "utf8");
    await fs.writeFile(
      sandbox.paths.paseoConfigPath(),
      JSON.stringify({ agents: { metadataGeneration: { providers: [{ provider: "pi", model: "magpie/group/normal" }] } } }),
      "utf8",
    );
    const afterPaseoMeta = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(afterPaseoMeta.safeToRetire, false, "反例 3：仅剩 Paseo metadataGeneration magpie/* 必须阻断");
    assert.ok(
      afterPaseoMeta.blockers.some((b) => b.kind === "target_magpie_ref" && b.targetOrServerId === "paseo"),
      "反例 3 必须给出 paseo 的 target_magpie_ref 阻断",
    );
    await fs.writeFile(sandbox.paths.paseoConfigPath(), paseoOrig, "utf8");
    assert.equal(
      (await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>("pcc.retirement.status", {})).safeToRetire,
      true,
    );

    // ------------------------------------------------------------------------
    // 反例 4：M2→M4 共享视图三路径（导入默认禁用不阻断 -> 启用 3425 阻断 -> 禁用解除 -> 启用并覆盖非 3425 URL 解除）
    // ------------------------------------------------------------------------
    // 路径 A：导入后默认禁用 -> 不阻断
    await runtime.ctx.config.update("mcp", () => ({
      servers: [
        {
          serverId: "minimax",
          name: "Minimax Magpie Tool",
          transport: "http",
          enabled: false,
          url: "http://127.0.0.1:3425/mcp/magpie/tools/minimax",
          configRevision: 1,
        },
      ],
      endpoints: {},
    }));
    const mcpDisabled = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>("pcc.retirement.status", {});
    assert.equal(mcpDisabled.safeToRetire, true, "禁用中的 3425 导入项不得阻断退场");

    // 路径 B：启用指向 3425 的 minimax -> 实时阻断 enabled_magpie_mcp
    await runtime.ctx.config.update("mcp", () => ({
      servers: [
        {
          serverId: "minimax",
          name: "Minimax Magpie Tool",
          transport: "http",
          enabled: true,
          url: "http://127.0.0.1:3425/mcp/magpie/tools/minimax",
          configRevision: 2,
        },
      ],
      endpoints: {},
    }));
    const mcpEnabled3425 = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(mcpEnabled3425.safeToRetire, false, "反例 4：启用中指向 3425 的导入项必须实时阻断");
    assert.ok(
      mcpEnabled3425.blockers.some((b) => b.kind === "enabled_magpie_mcp" && b.targetOrServerId === "minimax"),
      "反例 4 必须给出 minimax 的 enabled_magpie_mcp 阻断",
    );

    // 路径 C1：重新禁用 -> 动态解除
    await runtime.ctx.config.update("mcp", () => ({
      servers: [
        {
          serverId: "minimax",
          name: "Minimax Magpie Tool",
          transport: "http",
          enabled: false,
          url: "http://127.0.0.1:3425/mcp/magpie/tools/minimax",
          configRevision: 3,
        },
      ],
      endpoints: {},
    }));
    assert.equal(
      (await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>("pcc.retirement.status", {})).safeToRetire,
      true,
      "禁用 minimax 后必须动态解除阻断",
    );

    // 路径 C2：启用并覆盖 URL 为非 3425 回环端点 -> 动态解除
    await runtime.ctx.config.update("mcp", () => ({
      servers: [
        {
          serverId: "minimax",
          name: "Minimax Standalone Tool",
          transport: "http",
          enabled: true,
          url: "http://127.0.0.1:41234/mcp/tools/minimax",
          configRevision: 4,
        },
      ],
      endpoints: {},
    }));
    assert.equal(
      (await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>("pcc.retirement.status", {})).safeToRetire,
      true,
      "覆盖为非 3425 回环 URL 后必须动态解除阻断",
    );

    // ------------------------------------------------------------------------
    // 反例 5：改端口未重检（3461 -> 3462）使旧自检立即失效，新端口自检后放行
    // ------------------------------------------------------------------------
    await sandbox.host.invokeRpc("pcc.runtime.restart", { port: 3462 });
    await seedData011RetireReady(sandbox.paths, 3462); // 即使目标配置已同步为 3462，旧 3461 自检仍必须失效
    const afterPortChange = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(afterPortChange.safeToRetire, false, "改端口后旧自检必须立即失效");
    assert.ok(afterPortChange.blockers.some((b) => b.kind === "target_drift_or_unverified"));

    const selfCheckPort3462 = await sandbox.host.invokeRpc<Record<string, never>, RetirementSelfCheckOutput>(
      "pcc.retirement.self_check",
      {},
    );
    assert.equal(selfCheckPort3462.activePort, 3462);
    assert.ok(selfCheckPort3462.results.every((r) => r.ok));
    assert.equal(
      (await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>("pcc.retirement.status", {})).safeToRetire,
      true,
      "新端口 3462 自检通过后应恢复 safeToRetire=true",
    );

    // ------------------------------------------------------------------------
    // 反例 6：轮换本地 Token 纪元失效 + ParseError + Drifted + 自检失败
    // ------------------------------------------------------------------------
    await sandbox.host.invokeRpc("pcc.runtime.rotate_token", {});
    const afterRotate = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(afterRotate.safeToRetire, false, "轮换本地 Token 纪元后旧自检必须立即失效");
    await sandbox.host.invokeRpc("pcc.retirement.self_check", {});
    assert.equal(
      (await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>("pcc.retirement.status", {})).safeToRetire,
      true,
    );

    // 注入 OpenCode ParseError -> target_parse_error
    await writeFixtureFile(sandbox.paths.opencodeConfigPath(), "{");
    const afterParseErr = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(afterParseErr.safeToRetire, false);
    assert.ok(afterParseErr.blockers.some((b) => b.kind === "target_parse_error" && b.targetOrServerId === "opencode"));
    await fs.rm(sandbox.paths.opencodeConfigPath(), { force: true });

    // 注入自检失败（MOCK-001 verify_effective）-> codex 自检失败阻断
    const removeFault = sandbox.faults.addRule({
      stage: "verify_effective",
      targetId: "codex",
      maxHits: 1,
      onHit: () => {
        throw new Error("synthetic-self-check-failure");
      },
    });
    const failedSelfCheck = await sandbox.host.invokeRpc<{ targetId: ManagedTargetId }, RetirementSelfCheckOutput>(
      "pcc.retirement.self_check",
      { targetId: "codex" },
    );
    removeFault();
    assert.equal(failedSelfCheck.results[0]?.ok, false);
    const afterFailedCheck = await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>(
      "pcc.retirement.status",
      {},
    );
    assert.equal(afterFailedCheck.safeToRetire, false);
    assert.ok(afterFailedCheck.blockers.some((b) => b.kind === "target_drift_or_unverified" && b.targetOrServerId === "codex"));

    // 重跑健康自检恢复
    await sandbox.host.invokeRpc("pcc.retirement.self_check", { targetId: "codex" });
    assert.equal(
      (await sandbox.host.invokeRpc<Record<string, never>, RetirementStatusOutput>("pcc.retirement.status", {})).safeToRetire,
      true,
    );

    // 全程验证 Magpie 3425 占位存活且 ~/.config/magpie/library.json 权限与字节 0 变动
    const aliveCheck = await magpiePort.verifyAlive();
    assert.equal(aliveCheck.alive, true, "退场检查全过程严禁停止或干扰 Magpie 3425 进程");
    assert.deepEqual(await readFileAnchor(magpieLibraryPath), magpieLibBefore, "Magpie library.json 字节必须 0 变动");
    assert.equal(await statPermissionMode(magpieLibraryPath), magpieLibModeBefore, "Magpie library.json 权限必须不变");
  } finally {
    await sandbox.cleanup();
  }
});
