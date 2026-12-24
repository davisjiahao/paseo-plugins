import assert from "node:assert/strict"; // 引入严格断言校验 CLI 二进制只读探测行为与安全边界
import fs from "node:fs/promises"; // 引入异步文件系统构建沙箱内临时可执行脚本
import path from "node:path"; // 引入路径工具
import { describe, it } from "node:test"; // 引入 Node 原生测试运行器
import {
  CLI_BINARY_SPECS,
  MAX_BINARY_VERSION_LENGTH,
  type BinaryProbeRunner,
  detectCliBinaries,
} from "../../server/core/cli-binaries"; // 引入 B1b CLI 二进制只读探测实现
import { Redactor } from "../../server/core/redactor"; // 引入统一脱敏器
import { type CliBinaryStatus, pccContracts } from "../../shared/rpc"; // 引入契约收敛导出
import { createTestSandbox } from "./helpers/sandbox"; // 引入隔离沙箱

// B1b 单测：覆盖 pcc.cli.detect_binaries 白名单探测、版本首行截断与脱敏、ENOENT、超时、非法目标与真实 execFile 超时中止

interface DetectBinariesOutput {
  binaries: Record<string, CliBinaryStatus>;
}

describe("B1b · pcc.cli.detect_binaries 纯只读白名单 CLI 二进制探测", () => {
  it("收敛至 pccContracts，默认探测全部 7 目标，正确处理已安装版本截断脱敏、候选回退、ENOENT 与超时", async () => {
    assert.equal(pccContracts.cliDetectBinaries.name, "pcc.cli.detect_binaries");

    const sandbox = await createTestSandbox({ runId: "b1b-cli-binaries-mock" });
    try {
      const secretToken = "sk-live-secret-token-9876543210abcdef";
      const longTail = "x".repeat(200);
      const calls: Array<{ target: string; binaryName: string; args: readonly string[]; timeoutMs: number }> = [];

      const runner: BinaryProbeRunner = async (req) => {
        calls.push({
          target: req.target,
          binaryName: req.binaryName,
          args: req.args,
          timeoutMs: req.timeoutMs,
        });
        assert.deepEqual(req.args, ["--version"], "只允许固定传递 --version 参数");
        assert.ok(req.timeoutMs <= 2000 && req.timeoutMs > 0, "单目标超时必须硬封顶 <=2000ms");

        // agy 主名 ENOENT，回退到白名单第二候选 antigravity 成功
        if (req.binaryName === "agy") {
          return { ok: false, errorCode: "ENOENT" };
        }
        if (req.binaryName === "antigravity") {
          return {
            ok: true,
            resolvedPath: "/usr/local/bin/antigravity",
            stdout: `\n  antigravity 2.38.0 (token=${secretToken}) ${longTail}\nsecond-line-should-be-dropped\n`,
          };
        }
        // codex 正常安装带版本号
        if (req.binaryName === "codex") {
          return {
            ok: true,
            resolvedPath: "/opt/homebrew/bin/codex",
            stdout: "codex-cli 0.42.1\nBuild 2026-12-01\n",
          };
        }
        // claude 未安装 (ENOENT)
        if (req.binaryName === "claude") {
          return { ok: false, errorCode: "ENOENT" };
        }
        // pi 探测超时
        if (req.binaryName === "pi") {
          return { ok: false, timedOut: true, errorCode: "ETIMEDOUT" };
        }
        // opencode 将版本打到 stderr
        if (req.binaryName === "opencode") {
          return {
            ok: true,
            resolvedPath: "/opt/homebrew/bin/opencode",
            stdout: "",
            stderr: "opencode v1.5.2\n",
          };
        }
        // paseo 正常安装
        return {
          ok: true,
          resolvedPath: "/usr/local/bin/paseo",
          stdout: "paseo 0.18.1\n",
        };
      };

      const runtime = sandbox.createServer({
        autoStartHttp: false,
        binaryProbeRunner: runner,
        binaryProbeTimeoutMs: 9999, // 即使外部传入 >2000ms 也必须被硬封顶至 <=2000ms
      });
      await runtime.readyPromise;
      runtime.ctx.redactor.registerSecret(secretToken);
      sandbox.clearWriteEvents();

      const res = await sandbox.host.invokeRpc<Record<string, never>, DetectBinariesOutput>(
        "pcc.cli.detect_binaries",
        {},
      );

      // 默认覆盖全部 7 受管 CLI
      assert.deepEqual(Object.keys(res.binaries).sort(), ["agy", "claude", "codex", "hermes", "opencode", "paseo", "pi"]);

      // agy 回退到 antigravity，首行截断 <=120 且脱敏不含 secretToken
      assert.equal(res.binaries.agy?.installed, true);
      assert.equal(res.binaries.agy?.binaryName, "antigravity");
      assert.equal(res.binaries.agy?.resolvedPath, "/usr/local/bin/antigravity");
      assert.ok(res.binaries.agy?.version && res.binaries.agy.version.length <= MAX_BINARY_VERSION_LENGTH);
      assert.ok(!res.binaries.agy.version.includes(secretToken), "版本号输出绝不可泄露明文密钥");
      assert.ok(!res.binaries.agy.version.includes("second-line"), "版本号必须仅取首行");

      // codex 正常首行
      assert.equal(res.binaries.codex?.installed, true);
      assert.equal(res.binaries.codex?.binaryName, "codex");
      assert.equal(res.binaries.codex?.version, "codex-cli 0.42.1");

      // claude 未安装 (ENOENT)
      assert.equal(res.binaries.claude?.installed, false);
      assert.equal(res.binaries.claude?.binaryName, CLI_BINARY_SPECS.claude.candidates[0]);
      assert.equal(res.binaries.claude?.version, undefined);
      assert.ok(res.binaries.claude?.installHint.length > 0);

      // pi 超时返回 installed=false 且无版本，不阻断其他目标
      assert.equal(res.binaries.pi?.installed, false);
      assert.equal(res.binaries.pi?.version, undefined);

      // opencode stderr 版本回退提取
      assert.equal(res.binaries.opencode?.installed, true);
      assert.equal(res.binaries.opencode?.version, "opencode v1.5.2");

      // paseo 正常安装
      assert.equal(res.binaries.paseo?.installed, true);
      assert.equal(res.binaries.paseo?.version, "paseo 0.18.1");

      // 严格零磁盘写入
      assert.equal(sandbox.writeEvents.length, 0, "detect_binaries 必须为纯只读操作");

      // 子集查询与去重、空列表边界
      const subset = await sandbox.host.invokeRpc<{ targets: string[] }, DetectBinariesOutput>(
        "pcc.cli.detect_binaries",
        { targets: ["codex", "claude", "codex"] },
      );
      assert.deepEqual(Object.keys(subset.binaries).sort(), ["claude", "codex"]);

      const empty = await sandbox.host.invokeRpc<{ targets: string[] }, DetectBinariesOutput>(
        "pcc.cli.detect_binaries",
        { targets: [] },
      );
      assert.deepEqual(empty.binaries, {});

      // 负例：非法目标名称被契约 Zod 严格拒绝
      await assert.rejects(
        () => sandbox.host.invokeRpc("pcc.cli.detect_binaries", { targets: ["rm -rf /"] }),
        /Invalid enum value|Invalid option/i,
      );
    } finally {
      await sandbox.cleanup();
    }
  });

  it("真实 execFile 路径：验证沙箱内假可执行脚本的版本探测、真实硬超时中止与缺失 ENOENT", async () => {
    const sandbox = await createTestSandbox({ runId: "b1b-cli-binaries-real-execfile" });
    try {
      const binDir = path.join(sandbox.tmpDir, "fake-bin");
      await fs.mkdir(binDir, { recursive: true });

      // 1. 构造快速输出版本号的 codex 脚本（用轻量 /bin/sh 并显式 chmod 0o755 抵御 umask 偏差）
      const fakeCodex = path.join(binDir, "codex");
      await fs.writeFile(
        fakeCodex,
        `#!/bin/sh\nprintf 'codex-real 9.9.9\\nignored line\\n'\n`,
        { mode: 0o755 },
      );
      await fs.chmod(fakeCodex, 0o755);

      // 2. 构造挂起 5 秒的 pi 脚本（exec sleep 替换 shell 进程确保 SIGTERM 立即回收无孤儿进程）
      const slowPi = path.join(binDir, "pi");
      await fs.writeFile(
        slowPi,
        `#!/bin/sh\nexec /bin/sleep 5\n`,
        { mode: 0o755 },
      );
      await fs.chmod(slowPi, 0o755);

      const isolatedEnv: NodeJS.ProcessEnv = {
        ...sandbox.env,
        PATH: binDir, // 仅指向沙箱 fake-bin，确保 claude 为 ENOENT
      };
      const redactor = new Redactor();

      const startedAt = Date.now();
      const result = await detectCliBinaries({
        targets: ["codex", "pi", "claude"],
        env: isolatedEnv,
        redactor,
        // 留足 macOS 新建临时可执行脚本首次安全扫描耗时（约 300ms），同时远低于 slowPi 的 5s 挂起以验证真实硬超时中止
        timeoutMs: 1800,
      });
      const elapsedMs = Date.now() - startedAt;

      assert.ok(elapsedMs < 3500, `真实超时脚本必须在硬超时内中止，实际耗时 ${elapsedMs}ms`);
      assert.equal(result.binaries.codex?.installed, true);
      assert.equal(result.binaries.codex?.resolvedPath, fakeCodex);
      assert.equal(result.binaries.codex?.version, "codex-real 9.9.9");

      assert.equal(result.binaries.pi?.installed, false, "挂起超时目标必须返回 installed=false");
      assert.equal(result.binaries.pi?.version, undefined);

      assert.equal(result.binaries.claude?.installed, false, "缺失二进制 (ENOENT) 必须返回 installed=false");
      assert.equal(result.binaries.claude?.version, undefined);
    } finally {
      await sandbox.cleanup();
    }
  });
});
