import assert from "node:assert/strict"; // 引入严格断言核验沙箱防逃逸与零残留
import { spawn } from "node:child_process"; // 引入子进程 API 验证白名单环境变量隔离
import fs from "node:fs/promises"; // 引入异步文件操作 API 构造软链与校验目录
import os from "node:os"; // 引入系统临时目录创建根外目标测试夹具
import path from "node:path"; // 引入路径工具构造越界路径与相似前缀目录
import test from "node:test"; // 引入 Node 原生测试框架
import { writeFileAtomic } from "../../server/core/atomic-fs"; // 引入受 SandboxPathGuard 保护的核心原子写函数
import { assertPathInsideSandbox, buildWhitelistedEnv, createSandboxWritableRootGuard } from "../core/helpers/SandboxPathGuard"; // 引入沙箱路径守卫与白名单环境构造器
import { assertLoopbackPortFree, createTestSandbox } from "../core/helpers/sandbox"; // 引入强隔离沙箱与端口空闲核验工具

// 改动原因：新增 M5 沙箱强隔离与资源零残留集成测试（TC-PCC-pcc-026）；业务背景：核验 SandboxPathGuard realpath 拒绝 .. 穿越/根外文件与目录软链/相似前缀目录、子进程 spawn env 白名单隔离、根外只读哨兵 SHA-256 零变动及 finally 端口与子进程 0 残留（04-test-plan.md §5.2）；影响范围：paseo-control-center/tests/integration/sandbox.test.ts

function isPidAlive(pid: number): boolean { // 使用无害 kill(pid, 0) 探活检测托管子进程是否已彻底退出
  try {
    process.kill(pid, 0); // 信号 0 仅检测存在性
    return true; // 未抛错代表仍存活
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH"; // ESRCH 表示进程已彻底退出
  }
}

async function runNodeEnvProbe(env: NodeJS.ProcessEnv): Promise<Record<string, string | undefined>> { // 启动真实子进程读取其接收到的环境变量集合
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath, // 使用当前 Node 可执行文件
      [
        "-e",
        "process.stdout.write(JSON.stringify({ keys: Object.keys(process.env), env: process.env }));",
      ],
      {
        env, // 严格传入白名单环境变量（严禁 spread 宿主 process.env）
        stdio: ["ignore", "pipe", "pipe"], // 仅采集 stdout/stderr
      },
    );
    let stdout = ""; // 累积标准输出
    let stderr = ""; // 累积错误输出
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.once("error", reject); // 启动失败上抛
    child.once("exit", (code) => { // 退出后解析 JSON 输出
      if (code !== 0) {
        reject(new Error(`Env probe exited with ${code}: ${stderr}`));
        return;
      }
      const parsed = JSON.parse(stdout) as { env: Record<string, string | undefined> };
      resolve(parsed.env);
    });
  });
}

test("TC-PCC-pcc-026: SandboxPathGuard realpath 防逃逸、子进程白名单环境隔离、根外哨兵零变动与 finally 零残留", async () => {
  const sandbox = await createTestSandbox({ runId: "m5-tc026" });
  const outsideSiblingDir = `${sandbox.sandboxRoot}-sibling`; // 构造相似前缀的根外兄弟目录，防止 startsWith 前缀漏洞
  const outsideTargetDir = await fs.mkdtemp(path.join(os.tmpdir(), "pcc-tc026-outside-dir-")); // 构造根外目标目录用于目录软链逃逸测试
  const stdioLogFile = path.join(sandbox.tmpDir, "stdio-child.ndjson"); // 记录真实托管 stdio MCP 子进程事件与 PID 用于退出校验

  // 在父进程临时注入敏感哨兵环境变量（finally 中无条件还原）
  const parentSentinelEnvKeys = [
    "PCC_PARENT_SECRET_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
  ] as const;
  const savedParentEnv = new Map<string, string | undefined>();
  for (const key of parentSentinelEnvKeys) {
    savedParentEnv.set(key, process.env[key]); // 备份原有值
    process.env[key] = `SENTINEL_DO_NOT_LEAK_${key}_${sandbox.runId}`; // 注入父进程敏感哨兵变量
  }

  let boundGatewayPort: number | null = null; // 记录测试期绑定端口供 cleanup 后回绑核验
  let spawnedStdioPid: number | null = null; // 记录被托管 stdio 子进程 PID

  try {
    await fs.mkdir(outsideSiblingDir, { recursive: true }); // 创建相似前缀根外目录
    const guard = createSandboxWritableRootGuard(sandbox.sandboxRoot); // 初始化唯一可写根守卫

    // ==================== 1. SandboxPathGuard 越界与软链逃逸全矩阵断言 ====================
    // 1a) .. 父目录路径穿越必须抛出 SANDBOX_ESCAPE_BLOCKED
    const dotDotTarget = path.join(sandbox.sandboxRoot, "..", path.basename(outsideTargetDir), "escaped-dotdot.txt");
    await assert.rejects(
      () => writeFileAtomic(dotDotTarget, "forbidden", { writableRootGuard: guard }),
      /SANDBOX_ESCAPE_BLOCKED/,
      ".. 路径穿越必须被 SandboxPathGuard 严格拒绝",
    );

    // 1b) 相似前缀根外目录（<sandboxRoot>-sibling）必须拒绝
    const siblingFile = path.join(outsideSiblingDir, "sibling-escape.txt");
    await assert.rejects(
      () => writeFileAtomic(siblingFile, "forbidden", { writableRootGuard: guard }),
      /SANDBOX_ESCAPE_BLOCKED/,
      "相似前缀的根外目录必须被严格拒绝",
    );

    // 1c) 根内文件软链指向根外只读哨兵 -> 经 realpath 严格拒绝且哨兵零变动
    const symlinkToSentinel = path.join(sandbox.homeDir, "link-to-outside-sentinel.txt");
    await fs.symlink(sandbox.sentinel.filePath, symlinkToSentinel);
    await assert.rejects(
      () => writeFileAtomic(symlinkToSentinel, "tamper-attempt", { writableRootGuard: guard }),
      /SANDBOX_ESCAPE_BLOCKED/,
      "指向根外只读哨兵的文件软链必须经 realpath 拒绝",
    );
    await assert.rejects(
      () => assertPathInsideSandbox(sandbox.sandboxRoot, symlinkToSentinel),
      /SANDBOX_ESCAPE_BLOCKED/,
      "assertPathInsideSandbox 必须拒绝指向根外的软链",
    );

    // 1d) 根内目录软链指向根外目录 -> 经逃逸父目录新建尚不存在文件必须拒绝
    const symlinkToOutsideDir = path.join(sandbox.homeDir, "link-to-outside-dir");
    await fs.symlink(outsideTargetDir, symlinkToOutsideDir);
    const nestedViaSymlinkDir = path.join(symlinkToOutsideDir, "sub", "escape-new.txt");
    await assert.rejects(
      () => writeFileAtomic(nestedViaSymlinkDir, "forbidden-nested", { writableRootGuard: guard }),
      /SANDBOX_ESCAPE_BLOCKED/,
      "经逃逸目录软链在根外新建文件必须被最近现存父目录 realpath 拒绝",
    );
    assert.deepEqual(
      await fs.readdir(outsideTargetDir),
      [],
      "逃逸拦截后根外目标目录必须保持零部分写入",
    );

    // 1e) 正常沙盒内路径对照写入必须成功
    const legitInsideFile = path.join(sandbox.homeDir, "inside-ok", "legit.txt");
    await writeFileAtomic(legitInsideFile, "safe-inside-content", { writableRootGuard: guard });
    assert.equal(await fs.readFile(legitInsideFile, "utf8"), "safe-inside-content", "正常沙盒内写入必须成功");

    // ==================== 2. 子进程 spawn 环境变量白名单隔离 ====================
    const whitelistedEnv = buildWhitelistedEnv({
      homeDir: sandbox.homeDir,
      paseoHome: sandbox.paseoHome,
      xdgConfigHome: sandbox.xdgConfigHome,
      tmpDir: sandbox.tmpDir,
      extra: { PCC_ALLOWED_MARKER: `ok-${sandbox.runId}` },
    });
    const childEnv = await runNodeEnvProbe(whitelistedEnv);
    for (const key of parentSentinelEnvKeys) { // 确认父进程全部敏感哨兵变量绝未透传进子进程
      assert.equal(childEnv[key], undefined, `父进程敏感变量 ${key} 绝不可泄入白名单子进程`);
    }
    assert.equal(childEnv.HOME, path.resolve(sandbox.homeDir), "子进程 HOME 必须严格指向沙箱内");
    assert.equal(childEnv.PASEO_HOME, path.resolve(sandbox.paseoHome), "子进程 PASEO_HOME 必须严格指向沙箱内");
    assert.equal(childEnv.XDG_CONFIG_HOME, path.resolve(sandbox.xdgConfigHome), "子进程 XDG_CONFIG_HOME 必须指向沙箱内");
    assert.equal(childEnv.TMPDIR, path.resolve(sandbox.tmpDir), "子进程 TMPDIR 必须指向沙箱内");
    assert.equal(childEnv.PCC_ALLOWED_MARKER, `ok-${sandbox.runId}`, "显式允许的合成变量应正常透传");

    // ==================== 3. 启动真实服务端 + 托管 stdio MCP 子进程并验证清理零残留 ====================
    const runtime = sandbox.createServer({ initialPort: 0 });
    await runtime.readyPromise;
    boundGatewayPort = runtime.getStatus().activePort;
    assert.ok(boundGatewayPort && boundGatewayPort > 0, "服务端必须成功绑定测试回环端口");

    // 启动真实受管 stdio echo MCP 上游（由 M2 Pool 托管生命周期），经 MCP_FIXTURE_LOG_FILE 记录其真实 PID 供 dispose 后验证退出
    const stdioScriptPath = path.resolve(import.meta.dirname, "../mcp/fixtures/stdio-echo-server.ts");
    const upsertRes = await sandbox.host.invokeRpc<unknown, { ok: boolean }>("pcc.mcp.upsert_server", {
      serverId: "tc026-stdio",
      name: "tc026-stdio",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: ["--import", "tsx", stdioScriptPath],
      env: {
        MCP_FIXTURE_SERVER_ID: "tc026-stdio",
        MCP_FIXTURE_LOG_FILE: stdioLogFile,
      },
    });
    assert.equal(upsertRes.ok, true, "托管 stdio MCP 上游注册必须成功");

    // 触发一次重启/连接确保 stdio 子进程实际拉起并落盘启动事件 PID
    const restartRes = await sandbox.host.invokeRpc<unknown, { ok: boolean }>("pcc.mcp.restart_server", {
      serverId: "tc026-stdio",
    });
    assert.equal(restartRes.ok, true, "stdio 上游拉起必须成功");

    const logLines = (await fs.readFile(stdioLogFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; pid: number });
    const startEvents = logLines.filter((ev) => ev.type === "start");
    const latestStart = startEvents[startEvents.length - 1]; // 取最新一次拉起（restart 后活跃）的托管 stdio 子进程 PID
    spawnedStdioPid = latestStart?.pid ?? null;
    assert.ok(spawnedStdioPid && Number.isInteger(spawnedStdioPid) && spawnedStdioPid > 0, "必须捕获到真实托管 stdio 子进程 PID");
    assert.equal(isPidAlive(spawnedStdioPid), true, "关闭前托管 stdio 子进程应处于存活状态");

    // 核验运行期根外只读哨兵哈希 0 变动
    await sandbox.sentinel.verifyUnchanged();
  } finally {
    // 恢复父进程环境变量，避免影响同进程后续串行测试文件
    for (const [key, val] of savedParentEnv.entries()) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }

    // 执行沙箱统一清理（释放服务端、托管子进程、核验并删除根外哨兵与沙箱）
    await sandbox.cleanup();

    // 清理本用例额外构造的根外辅助目录
    await fs.rm(outsideSiblingDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(outsideTargetDir, { recursive: true, force: true }).catch(() => undefined);
  }

  // ==================== 4. 清理完成后断言：测试端口彻底释放、托管子进程彻底退出 ====================
  if (boundGatewayPort !== null) {
    await assertLoopbackPortFree(boundGatewayPort); // 回绑验证端口已完全释放
  }
  if (spawnedStdioPid !== null) {
    // 允许最多 1.5s 等待子进程收尾 SIGTERM 退出
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && isPidAlive(spawnedStdioPid)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(isPidAlive(spawnedStdioPid), false, `finally 清理后托管 stdio 子进程 PID=${spawnedStdioPid} 必须彻底退出`);
  }
});
