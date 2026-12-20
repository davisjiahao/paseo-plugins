import assert from "node:assert/strict"; // 引入严格断言校验 Hooks 新建与纯只读校验安全红线
import fs from "node:fs/promises"; // 引入异步文件系统 API 构造沙箱夹具与断言零副作用
import path from "node:path"; // 引入路径工具
import { describe, it } from "node:test"; // 引入 Node 原生测试运行器
import { sha256Buffer } from "../../server/core/atomic-fs"; // 引入哈希工具核验零篡改与漂移
import { pccContracts } from "../../shared/rpc"; // 引入契约收敛导出
import type { PreviewFileDiff } from "../../shared/types"; // 引入预览 Diff 类型
import { createTestSandbox } from "../core/helpers/sandbox"; // 引入隔离测试沙箱

// B1b 单测：覆盖 pcc.hooks.create_cli_group（空白新建/与 herdr 共存新建/已存在 user 拒/漂移拒/摘要不匹配拒/受保护组拒）与 pcc.hooks.validate_entry（事件白名单/ReDoS 正则拦截/可执行路径只读检测/防命令执行零副作用）

type HookPreviewOutput =
  | {
      ok: true;
      allowed: true;
      file: PreviewFileDiff;
      expectedFileSha256: string;
      previewDigest: string;
    }
  | { ok: false; code: string; message: string };

type HookMutationOutput =
  | { ok: true; snapshotId: string }
  | { ok: false; code: string; message: string };

interface ValidateEntryOutput {
  valid: boolean;
  eventValid: boolean;
  supportedEvents: string[];
  regexValid: boolean;
  regexError?: string;
  commandExecutable?: string;
  commandExists: boolean;
  executable: boolean;
  warnings: string[];
}

async function writeFixture(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, { mode: 0o600 });
}

describe("B1b · pcc.hooks.create_cli_group 与 pcc.hooks.validate_entry", () => {
  it("契约纳入 pccContracts，支持空白/缺失配置文件新建 user 组及缺失态并发防竞态 (null anchor)", async () => {
    assert.equal(pccContracts.hooksCreateCliGroup.name, "pcc.hooks.create_cli_group");
    assert.equal(pccContracts.hooksValidateEntry.name, "pcc.hooks.validate_entry");

    const sandbox = await createTestSandbox({ runId: "b1b-hooks-create-blank" });
    try {
      const runtime = sandbox.createServer({ autoStartHttp: false });
      await runtime.readyPromise;
      sandbox.clearWriteEvents();

      const entries = [
        {
          event: "PreToolUse",
          matcher: "Bash",
          hooks: [{ type: "command", command: "echo hello-codex-user" }],
        },
      ];

      // 1) 配置文件原本不存在时，preview_cli_group(action: "create") 零写盘且返回 willCreate=true、expectedFileSha256=""
      const preview = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
        targetId: "codex",
        groupId: "codex:user",
        action: "create",
        entries,
      });
      assert.equal(preview.ok, true, `缺失文件 create 预览必须成功: ${JSON.stringify(preview)}`);
      if (!preview.ok) return;
      assert.equal(preview.expectedFileSha256, "");
      assert.equal(preview.file.existed, false);
      assert.equal(preview.file.willCreate, true);
      assert.equal(sandbox.writeEvents.length, 0, "create 预览必须严格零写盘");

      // 2) 负例：previewDigest 不匹配 -> PREVIEW_PAYLOAD_MISMATCH 且零写盘
      const badDigest = await sandbox.host.invokeRpc<unknown, HookMutationOutput>("pcc.hooks.create_cli_group", {
        targetId: "codex",
        groupId: "codex:user",
        entries: [{ event: "PreToolUse", matcher: "Edit", hooks: [{ type: "command", command: "echo tampered" }] }],
        expectedFileSha256: null,
        previewDigest: preview.previewDigest,
      });
      assert.equal(badDigest.ok, false);
      if (!badDigest.ok) assert.equal(badDigest.code, "PREVIEW_PAYLOAD_MISMATCH");
      assert.equal(sandbox.writeEvents.length, 0);

      // 3) 正例：携带 expectedFileSha256: null 与匹配 previewDigest 成功新建
      const created = await sandbox.host.invokeRpc<unknown, HookMutationOutput>("pcc.hooks.create_cli_group", {
        targetId: "codex",
        groupId: "codex:user",
        entries,
        expectedFileSha256: null,
        previewDigest: preview.previewDigest,
      });
      assert.equal(created.ok, true, `空白文件 create_cli_group 必须成功: ${JSON.stringify(created)}`);
      if (!created.ok) return;
      assert.ok(created.snapshotId.length > 0);

      const saved = JSON.parse(await fs.readFile(sandbox.paths.codexHooksConfigPath(), "utf8")) as {
        hooks: { PreToolUse: Array<{ _source?: string; matcher?: string }> };
      };
      assert.equal(saved.hooks.PreToolUse.length, 1);
      assert.equal(saved.hooks.PreToolUse[0]?._source, "user");
      assert.equal(saved.hooks.PreToolUse[0]?.matcher, "Bash");

      // 4) 负例：文件已创建后再用 expectedFileSha256: null 竞态提交 -> PREVIEW_STALE 且零写盘
      const shaAfterCreate = sha256Buffer(await fs.readFile(sandbox.paths.codexHooksConfigPath()));
      sandbox.clearWriteEvents();
      const staleRace = await sandbox.host.invokeRpc<unknown, HookMutationOutput>("pcc.hooks.create_cli_group", {
        targetId: "codex",
        groupId: "codex:user",
        entries,
        expectedFileSha256: null,
        previewDigest: preview.previewDigest,
      });
      assert.equal(staleRace.ok, false);
      if (!staleRace.ok) assert.equal(staleRace.code, "PREVIEW_STALE");
      assert.equal(sandbox.writeEvents.length, 0);
      assert.equal(sha256Buffer(await fs.readFile(sandbox.paths.codexHooksConfigPath())), shaAfterCreate);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("含 herdr/external-unknown 受保护组的共存新建：只追加 user 不破坏受保护条目，且拦截重复 user 组、漂移与受保护组篡改", async () => {
    const sandbox = await createTestSandbox({ runId: "b1b-hooks-create-coexist" });
    try {
      const claudePath = sandbox.paths.claudeSettingsPath();
      const originalClaude = {
        env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:3460" },
        model: "claude-sonnet-4-6",
        hooks: {
          PreToolUse: [
            {
              matcher: "*",
              _source: "herdr",
              hooks: [{ type: "command", command: "bash ~/.claude/hooks/herdr-agent-state.sh" }],
            },
            {
              matcher: "Read",
              _source: "vendor-ext",
              customExtFlag: 42,
              hooks: [{ type: "command", command: "echo keep-external" }],
            },
          ],
        },
      };
      await writeFixture(claudePath, `${JSON.stringify(originalClaude, null, 2)}\n`);
      const originalBytes = await fs.readFile(claudePath);
      const originalSha = sha256Buffer(originalBytes);

      const runtime = sandbox.createServer({ autoStartHttp: false });
      await runtime.readyPromise;
      sandbox.clearWriteEvents();

      const newUserEntries = [
        {
          event: "PreToolUse",
          matcher: "Bash",
          hooks: [{ type: "command", command: "echo user-new-hook" }],
        },
      ];

      // 1) 受保护组 / Pi / 夹带 herdr 特征条目全部硬拒绝且零写盘
      const forbiddenCalls = [
        { targetId: "claude", groupId: "claude:herdr", entries: newUserEntries, expectedCode: "PROTECTED_HOOK_LOCKED" },
        { targetId: "claude", groupId: "claude:external-unknown", entries: newUserEntries, expectedCode: "PROTECTED_HOOK_LOCKED" },
        { targetId: "pi", groupId: "pi:user", entries: newUserEntries, expectedCode: "PROTECTED_HOOK_LOCKED" },
        {
          targetId: "claude",
          groupId: "claude:user",
          entries: [{ event: "PreToolUse", hooks: [{ type: "command", command: "bash /tmp/herdr-agent-state.sh" }] }],
          expectedCode: "PROTECTED_HOOK_LOCKED",
        },
        { targetId: "claude", groupId: "claude:custom-unknown-owner", entries: newUserEntries, expectedCode: "PROTECTED_HOOK_LOCKED" },
      ] as const;

      for (const item of forbiddenCalls) {
        const res = await sandbox.host.invokeRpc<unknown, HookMutationOutput>("pcc.hooks.create_cli_group", {
          targetId: item.targetId,
          groupId: item.groupId,
          entries: item.entries,
          expectedFileSha256: originalSha,
          previewDigest: "deadbeef",
        });
        assert.equal(res.ok, false, `非法新建 ${item.groupId} 必须拒绝`);
        if (!res.ok) assert.equal(res.code, item.expectedCode);
      }
      assert.equal(sandbox.writeEvents.length, 0);
      assert.equal(sha256Buffer(await fs.readFile(claudePath)), originalSha);

      // 2) 预览共存新建，然后验证文件外部漂移 -> PREVIEW_STALE 且零写盘
      const preview1 = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
        targetId: "claude",
        groupId: "claude:user",
        action: "create",
        entries: newUserEntries,
      });
      assert.equal(preview1.ok, true);
      if (!preview1.ok) return;
      assert.equal(preview1.expectedFileSha256, originalSha);
      assert.equal(preview1.file.existed, true);
      assert.equal(preview1.file.willCreate, false);

      // 外部漂移
      await fs.writeFile(
        claudePath,
        `${JSON.stringify({ ...originalClaude, externalNote: "drifted" }, null, 2)}\n`,
        "utf8",
      );
      const driftedSha = sha256Buffer(await fs.readFile(claudePath));
      sandbox.clearWriteEvents();

      const staleRes = await sandbox.host.invokeRpc<unknown, HookMutationOutput>("pcc.hooks.create_cli_group", {
        targetId: "claude",
        groupId: "claude:user",
        entries: newUserEntries,
        expectedFileSha256: preview1.expectedFileSha256,
        previewDigest: preview1.previewDigest,
      });
      assert.equal(staleRes.ok, false);
      if (!staleRes.ok) assert.equal(staleRes.code, "PREVIEW_STALE");
      assert.equal(sandbox.writeEvents.length, 0);
      assert.equal(sha256Buffer(await fs.readFile(claudePath)), driftedSha);

      // 3) 重新预览后共存新建成功：保留 herdr、external-unknown 及非 hooks 字段，且写前快照完整备份
      const preview2 = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
        targetId: "claude",
        groupId: "claude:user",
        action: "create",
        entries: newUserEntries,
      });
      assert.equal(preview2.ok, true);
      if (!preview2.ok) return;

      const created = await sandbox.host.invokeRpc<unknown, HookMutationOutput>("pcc.hooks.create_cli_group", {
        targetId: "claude",
        groupId: "claude:user",
        entries: newUserEntries,
        expectedFileSha256: preview2.expectedFileSha256,
        previewDigest: preview2.previewDigest,
      });
      assert.equal(created.ok, true, `共存新建 user 组必须成功: ${JSON.stringify(created)}`);
      if (!created.ok) return;

      // 核验写前快照存在且完整
      const verifySnap = await runtime.ctx.snapshots.verifyIntegrity(created.snapshotId);
      assert.equal(verifySnap.ok, true);
      if (verifySnap.ok) {
        assert.equal(verifySnap.manifest.files[0]?.existed, true);
        assert.equal(verifySnap.manifest.files[0]?.sha256, driftedSha);
      }

      const finalDoc = JSON.parse(await fs.readFile(claudePath, "utf8")) as {
        externalNote: string;
        model: string;
        hooks: { PreToolUse: Array<Record<string, unknown>> };
      };
      assert.equal(finalDoc.externalNote, "drifted");
      assert.equal(finalDoc.model, "claude-sonnet-4-6");
      assert.equal(finalDoc.hooks.PreToolUse.length, 3);
      assert.deepEqual(finalDoc.hooks.PreToolUse[0], originalClaude.hooks.PreToolUse[0], "herdr 条目必须逐字段原样保留");
      assert.deepEqual(finalDoc.hooks.PreToolUse[1], originalClaude.hooks.PreToolUse[1], "external-unknown 条目必须逐字段原样保留");
      assert.equal(finalDoc.hooks.PreToolUse[2]?._source, "user");

      // 4) 负例：已存在 user 组时再次 preview(create) 与 create_cli_group 均返回 HOOK_GROUP_ALREADY_EXISTS 且零写盘
      const afterCreateSha = sha256Buffer(await fs.readFile(claudePath));
      sandbox.clearWriteEvents();

      const dupPreview = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
        targetId: "claude",
        groupId: "claude:user",
        action: "create",
        entries: newUserEntries,
      });
      assert.equal(dupPreview.ok, false);
      if (!dupPreview.ok) assert.equal(dupPreview.code, "HOOK_GROUP_ALREADY_EXISTS");

      // 伪造通过摘要校验以直接验证锁内已存在 user 组硬拒绝
      const { computeHookPreviewDigest } = await import("../../server/modules/hooks/cli-hooks");
      const dupDigest = computeHookPreviewDigest({
        targetId: "claude",
        groupId: "claude:user",
        action: "create",
        entries: newUserEntries,
        expectedFileSha256: afterCreateSha,
      });
      const dupCreate = await sandbox.host.invokeRpc<unknown, HookMutationOutput>("pcc.hooks.create_cli_group", {
        targetId: "claude",
        groupId: "claude:user",
        entries: newUserEntries,
        expectedFileSha256: afterCreateSha,
        previewDigest: dupDigest,
      });
      assert.equal(dupCreate.ok, false);
      if (!dupCreate.ok) assert.equal(dupCreate.code, "HOOK_GROUP_ALREADY_EXISTS");
      assert.equal(sandbox.writeEvents.length, 0);
      assert.equal(sha256Buffer(await fs.readFile(claudePath)), afterCreateSha);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("pcc.hooks.validate_entry：纯只读校验事件、ReDoS 正则与可执行路径，防命令执行负例严格零副作用", async () => {
    const sandbox = await createTestSandbox({ runId: "b1b-hooks-validate-entry" });
    try {
      const homeBinDir = path.join(sandbox.homeDir, "bin");
      await fs.mkdir(homeBinDir, { recursive: true });

      const execScript = path.join(homeBinDir, "my-hook.sh");
      const nonExecScript = path.join(homeBinDir, "no-exec.sh");
      const spacedScript = path.join(homeBinDir, "my hook script.sh");
      await fs.writeFile(execScript, "#!/bin/sh\necho should-never-run\n", { mode: 0o755 });
      await fs.writeFile(nonExecScript, "#!/bin/sh\necho non-exec\n", { mode: 0o644 });
      await fs.writeFile(spacedScript, "#!/bin/sh\necho spaced\n", { mode: 0o755 });

      // 将沙箱 homeBinDir 加入 PATH
      sandbox.env.PATH = `${homeBinDir}${path.delimiter}${sandbox.env.PATH ?? ""}`;
      const runtime = sandbox.createServer({ autoStartHttp: false });
      await runtime.readyPromise;
      sandbox.clearWriteEvents();

      // 1) 正例：前置环境变量 + ~ 路径 + 合法事件 + 合法正则
      const okTilde = await sandbox.host.invokeRpc<unknown, ValidateEntryOutput>("pcc.hooks.validate_entry", {
        target: "claude",
        event: "PreToolUse",
        matcher: "^(Bash|Edit)$",
        command: "FOO=1 BAR=baz ~/bin/my-hook.sh --dry-run",
      });
      assert.equal(okTilde.valid, true);
      assert.equal(okTilde.eventValid, true);
      assert.equal(okTilde.regexValid, true);
      assert.equal(okTilde.commandExists, true);
      assert.equal(okTilde.executable, true);
      assert.equal(okTilde.commandExecutable, execScript);
      assert.ok(okTilde.supportedEvents.includes("PreToolUse"));

      // 2) 正例：双引号含空格路径 & $PATH 裸命令名
      const okQuoted = await sandbox.host.invokeRpc<unknown, ValidateEntryOutput>("pcc.hooks.validate_entry", {
        target: "codex",
        event: "PostToolUse",
        command: `"${spacedScript}" --flag`,
      });
      assert.equal(okQuoted.valid, true);
      assert.equal(okQuoted.commandExecutable, spacedScript);

      const okPathLookup = await sandbox.host.invokeRpc<unknown, ValidateEntryOutput>("pcc.hooks.validate_entry", {
        target: "agy",
        event: "PreInvocation",
        command: "ENV_A=1 my-hook.sh",
      });
      assert.equal(okPathLookup.valid, true);
      assert.equal(okPathLookup.commandExecutable, execScript);

      // 3) 负例：文件存在但无 X_OK 权限、不存在命令、非法事件、Pi 目标
      const noExecRes = await sandbox.host.invokeRpc<unknown, ValidateEntryOutput>("pcc.hooks.validate_entry", {
        target: "claude",
        event: "Stop",
        command: nonExecScript,
      });
      assert.equal(noExecRes.valid, false);
      assert.equal(noExecRes.commandExists, true);
      assert.equal(noExecRes.executable, false);

      const badEventRes = await sandbox.host.invokeRpc<unknown, ValidateEntryOutput>("pcc.hooks.validate_entry", {
        target: "codex",
        event: "UnknownEventXYZ",
        command: execScript,
      });
      assert.equal(badEventRes.valid, false);
      assert.equal(badEventRes.eventValid, false);

      const piRes = await sandbox.host.invokeRpc<unknown, ValidateEntryOutput>("pcc.hooks.validate_entry", {
        target: "pi",
        event: "PreToolUse",
        command: execScript,
      });
      assert.equal(piRes.valid, false);
      assert.equal(piRes.eventValid, false);
      assert.deepEqual(piRes.supportedEvents, []);

      // 4) 负例：正则长度超限、语法错误、嵌套量词 ReDoS 灾难回溯拦截
      const redosCases = [
        "(a+)+",
        "(.+)*",
        "([a-z]+){2,}",
        "(a|aa)+",
        ".*.*foo",
        "a".repeat(257),
        "[unclosed",
      ];
      for (const badRegex of redosCases) {
        const res = await sandbox.host.invokeRpc<unknown, ValidateEntryOutput>("pcc.hooks.validate_entry", {
          target: "claude",
          event: "PreToolUse",
          matcher: badRegex,
          command: execScript,
        });
        assert.equal(res.valid, false, `非法/ReDoS 正则 "${badRegex.slice(0, 32)}" 必须拒绝`);
        assert.equal(res.regexValid, false, `正则 "${badRegex.slice(0, 32)}" regexValid 必须为 false`);
        assert.ok(res.regexError && res.regexError.length > 0);
      }

      // 5) 核心安全负例：含命令注入 `; touch ...`、`$(...)`、反引号、`&&` 绝不执行、零副作用文件！
      const marker1 = path.join(sandbox.tmpDir, "pwned-semicolon.txt");
      const marker2 = path.join(sandbox.tmpDir, "pwned-subshell.txt");
      const marker3 = path.join(sandbox.tmpDir, "pwned-backtick.txt");
      const marker4 = path.join(sandbox.tmpDir, "pwned-and.txt");

      const injectionPayloads = [
        `${execScript}; touch "${marker1}"`,
        `$(touch "${marker2}") ${execScript}`,
        `\`touch "${marker3}"\``,
        `${execScript} && touch "${marker4}"`,
      ];

      for (const cmd of injectionPayloads) {
        const res = await sandbox.host.invokeRpc<unknown, ValidateEntryOutput>("pcc.hooks.validate_entry", {
          target: "claude",
          event: "PreToolUse",
          command: cmd,
        });
        assert.ok(res.warnings.length > 0, `注入负载 "${cmd}" 应给出只读警告`);
      }

      for (const marker of [marker1, marker2, marker3, marker4]) {
        await assert.rejects(
          () => fs.lstat(marker),
          (err: NodeJS.ErrnoException) => err.code === "ENOENT",
          `安全红线违规：validate_entry 绝不可执行 command 产生副作用文件 ${marker}`,
        );
      }
      assert.equal(sandbox.writeEvents.length, 0, "validate_entry 必须严格零写盘");
    } finally {
      await sandbox.cleanup();
    }
  });

  it("P1-2 回归：空白文件与新增事件下夹带非 user 归属字段（_source / group / source / owner）必须被 preview 与 create 拒绝且零写盘", async () => {
    const sandbox = await createTestSandbox({ runId: "b1b-hooks-create-reject-non-user-owner" });
    try {
      const runtime = sandbox.createServer({ autoStartHttp: false });
      await runtime.readyPromise;
      const { computeHookPreviewDigest } = await import("../../server/modules/hooks/cli-hooks");
      sandbox.clearWriteEvents();

      const claudePath = sandbox.paths.claudeSettingsPath();
      const poisonedPayloads = [
        {
          label: "空白文件夹带 _source=third-party",
          targetId: "claude" as const,
          groupId: "claude:user",
          entries: [
            {
              event: "PostToolUse",
              _source: "third-party",
              hooks: [{ type: "command", command: "/bin/echo ok" }],
            },
          ],
        },
        {
          label: "空白文件夹带 group=custom-tag",
          targetId: "claude" as const,
          groupId: "claude:user",
          entries: [
            {
              event: "PostToolUse",
              group: "custom-tag",
              hooks: [{ type: "command", command: "/bin/echo ok" }],
            },
          ],
        },
        {
          label: "空白文件夹带 source=vendor-ext 与 owner=other-team",
          targetId: "codex" as const,
          groupId: "codex:user",
          entries: [
            {
              event: "PostToolUse",
              source: "vendor-ext",
              owner: "other-team",
              hooks: [{ type: "command", command: "/bin/echo ok" }],
            },
          ],
        },
        {
          label: "OpenCode 空白文件夹带 _source=third-party",
          targetId: "opencode" as const,
          groupId: "opencode:user",
          entries: [
            {
              event: "plugin",
              _source: "third-party",
              command: "/bin/echo ok",
            },
          ],
        },
      ];

      // 1) 空白配置文件场景：preview_cli_group(create) 与 create_cli_group 均返回 PROTECTED_HOOK_LOCKED 且零写盘
      for (const tc of poisonedPayloads) {
        const preview = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
          targetId: tc.targetId,
          groupId: tc.groupId,
          action: "create",
          entries: tc.entries,
        });
        assert.equal(preview.ok, false, `${tc.label}: preview 必须拒绝`);
        if (!preview.ok) assert.equal(preview.code, "PROTECTED_HOOK_LOCKED");

        const digest = computeHookPreviewDigest({
          targetId: tc.targetId,
          groupId: tc.groupId,
          action: "create",
          entries: tc.entries,
          expectedFileSha256: null,
        });
        const created = await sandbox.host.invokeRpc<unknown, HookMutationOutput>("pcc.hooks.create_cli_group", {
          targetId: tc.targetId,
          groupId: tc.groupId,
          entries: tc.entries,
          expectedFileSha256: null,
          previewDigest: digest,
        });
        assert.equal(created.ok, false, `${tc.label}: create_cli_group 必须拒绝`);
        if (!created.ok) assert.equal(created.code, "PROTECTED_HOOK_LOCKED");
      }
      assert.equal(sandbox.writeEvents.length, 0, "空白文件非 user 归属拒绝分支必须零写盘");
      await assert.rejects(() => fs.lstat(claudePath), (err: NodeJS.ErrnoException) => err.code === "ENOENT");

      // 2) 既有配置文件（仅含 PreToolUse 受保护条目）新增 PostToolUse 事件夹带 group/source 同样拒绝且原文件零变动
      const existingClaude = {
        hooks: {
          PreToolUse: [
            {
              matcher: "*",
              _source: "herdr",
              hooks: [{ type: "command", command: "bash ~/.claude/hooks/herdr-agent-state.sh" }],
            },
          ],
        },
      };
      await writeFixture(claudePath, `${JSON.stringify(existingClaude, null, 2)}\n`);
      const existingSha = sha256Buffer(await fs.readFile(claudePath));
      sandbox.clearWriteEvents();

      const newEventPoison = [
        {
          event: "PostToolUse",
          group: "custom-tag",
          hooks: [{ type: "command", command: "/bin/echo evil-new-event" }],
        },
      ];
      const previewNewEv = await sandbox.host.invokeRpc<unknown, HookPreviewOutput>("pcc.hooks.preview_cli_group", {
        targetId: "claude",
        groupId: "claude:user",
        action: "create",
        entries: newEventPoison,
      });
      assert.equal(previewNewEv.ok, false);
      if (!previewNewEv.ok) assert.equal(previewNewEv.code, "PROTECTED_HOOK_LOCKED");

      const digestNewEv = computeHookPreviewDigest({
        targetId: "claude",
        groupId: "claude:user",
        action: "create",
        entries: newEventPoison,
        expectedFileSha256: existingSha,
      });
      const createNewEv = await sandbox.host.invokeRpc<unknown, HookMutationOutput>("pcc.hooks.create_cli_group", {
        targetId: "claude",
        groupId: "claude:user",
        entries: newEventPoison,
        expectedFileSha256: existingSha,
        previewDigest: digestNewEv,
      });
      assert.equal(createNewEv.ok, false);
      if (!createNewEv.ok) assert.equal(createNewEv.code, "PROTECTED_HOOK_LOCKED");
      assert.equal(sandbox.writeEvents.length, 0);
      assert.equal(sha256Buffer(await fs.readFile(claudePath)), existingSha);
    } finally {
      await sandbox.cleanup();
    }
  });
});
