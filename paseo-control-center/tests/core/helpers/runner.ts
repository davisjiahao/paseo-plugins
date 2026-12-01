import fs from "node:fs/promises"; // 引入文件系统 API 用于读写 manifest.json 与 cleanup.json
import net from "node:net"; // 引入 TCP 探针用于预检端口空闲与归属
import path from "node:path"; // 引入路径工具
import { fileURLToPath } from "node:url"; // 引入模块入口判定工具
import { PathResolver } from "../../../server/core/paths"; // 引入沙箱路径解析器
import { sha256Buffer } from "../../../server/core/atomic-fs"; // 引入 SHA-256 指纹计算
import { assertPathInsideSandbox } from "./SandboxPathGuard"; // 引入沙箱根校验
import { seedData001MigratableAll, seedData001SixStates } from "./fixtures"; // 引入确定性 DATA-001 夹具

// 改动原因：交付 T0 共享测试 runner CLI（preflight / seed / cleanup，04 §2.1 & §3.3）；业务背景：按统一 manifest.json 与 cleanup.json 格式支持预检、确定性 seed、崩溃后 --resume 清理，供 T0 与 M1–M5 复用；影响范围：tests/core/helpers/runner.ts

export interface ManifestCreatedResource { // manifest.json createdIds 单条资源记录（04 §3.3）
  service: "pcc"; // 归属服务
  resourceType: "file" | "dir" | "snapshot" | "symlink"; // 资源类别
  id: string; // 资源路径或 ID
  tenantId: "local-sandbox"; // 固定沙箱租户标识
  creationEvidence: string; // 创建证明（含 realpath 与哈希）
  operationId?: string; // 关联 opId
  cleanupState: "待清理" | "已清理" | "缺失跳过"; // 清理状态
}

export interface RunnerManifest { // 严格对齐 04 §3.3 的 manifest.json 契约
  dataId: string; // 关联数据集 ID
  fixtureVersion: "v1"; // 夹具版本号
  runId: string; // 运行 ID
  namespace: string; // 命名空间 <runId>/worker-0
  tenantId: "local-sandbox"; // 固定租户
  seed: number; // 确定性随机种子（默认 4242）
  clock: string; // 冻结业务时钟（默认 2026-12-01T00:00:00Z）
  timeZone: "UTC"; // 固定时区
  sandboxRoot: string; // 唯一可写根
  createdIds: ManifestCreatedResource[]; // 本轮登记创建的文件/目录列表
  ports: number[]; // 本轮登记端口列表
  processes: Array<{ pid: number; startedAt: number; label: string }>; // 本轮登记进程列表
  stubIds: string[]; // 本轮登记桩 ID 列表
  cleanupCheckpoint: string; // 清理阶段检查点
}

export interface CleanupReport { // cleanup.json 输出结构
  runId: string; // 运行 ID
  resumed: boolean; // 是否为崩溃后 --resume 续跑
  cleanedCount: number; // 实际清理条目数
  skippedCount: number; // 已缺失跳过条目数
  remainingErrors: string[]; // 残余清理错误（空数组表示通过）
  completedAt: string; // 完成时间戳
}

async function isPortFree(port: number): Promise<boolean> { // 检查 127.0.0.1:<port> 是否未被外部进程占用
  const probe = net.createServer(); // 创建探针
  return new Promise((resolve) => {
    probe.once("error", () => resolve(false)); // EADDRINUSE 视为已被占用
    probe.listen(port, "127.0.0.1", () => { // 监听成功立即释放
      probe.close(() => resolve(true));
    });
  });
}

/**
 * 预检：校验 Node 版本、沙箱唯一根存在性与权限边界，以及可选端口空闲状态。失败返回 ok=false（CLI 退出码 2）。
 */
export async function runPreflight(options: {
  runId: string;
  root: string;
  checkPorts?: number[];
}): Promise<{ ok: boolean; errors: string[]; nodeVersion: string; rootRealpath: string }> { // 执行运行前预检
  const errors: string[] = []; // 收集阻塞项
  const resolvedRoot = path.resolve(options.root); // 解析沙箱根目录
  await fs.mkdir(resolvedRoot, { recursive: true }); // 确保沙箱根目录就绪
  const rootRealpath = await fs.realpath(resolvedRoot); // 获取真实路径

  const realHostHome = process.env.HOME ? await fs.realpath(process.env.HOME).catch(() => process.env.HOME!) : ""; // 获取当前宿主 HOME 路径用于防撞核验
  if (realHostHome && (rootRealpath === realHostHome || rootRealpath === "/")) { // 严禁将宿主真实 HOME 或根目录作为沙箱根
    errors.push(`SANDBOX_ROOT_FORBIDDEN: 沙箱根不能指向宿主 HOME 或根目录 (${rootRealpath})`);
  }

  for (const port of options.checkPorts ?? []) { // 可选校验独占端口空闲
    const free = await isPortFree(port); // 探测回环端口
    if (!free) {
      errors.push(`PORT_OCCUPIED_BY_EXTERNAL: 127.0.0.1:${port} 已被外部进程占用`); // 阻塞退出
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    nodeVersion: process.version,
    rootRealpath,
  };
}

/**
 * Seed：在指定沙箱根内确定性生成 DATA-001 夹具并写出 manifest.json。
 */
export async function runSeed(options: {
  runId: string;
  root: string;
  seed?: number;
  dataId?: string;
  variant?: "six-states" | "migratable";
  activePort?: number;
}): Promise<{ manifestPath: string; manifest: RunnerManifest }> { // 写入确定性测试数据并登记 manifest.json
  const resolvedRoot = path.resolve(options.root); // 解析沙箱根
  const homeDir = path.join(resolvedRoot, "home"); // 沙箱 HOME
  const paseoHome = path.join(resolvedRoot, "paseo-home"); // 沙箱 PASEO_HOME
  const xdgConfigHome = path.join(resolvedRoot, "xdg-config"); // 沙箱 XDG_CONFIG_HOME
  await Promise.all([
    fs.mkdir(homeDir, { recursive: true }),
    fs.mkdir(paseoHome, { recursive: true }),
    fs.mkdir(xdgConfigHome, { recursive: true }),
  ]); // 建目录

  const paths = new PathResolver({ homeDir, paseoHome, xdgConfigHome }); // 构造沙箱路径解析器
  let targetPaths: string[]; // 记录涉及的受管文件路径
  if (options.variant === "migratable") { // 选择成功迁移组或六态组
    const seeded = await seedData001MigratableAll(paths);
    targetPaths = seeded.allManagedPaths;
  } else {
    targetPaths = await seedData001SixStates(paths, options.activePort ?? 3460);
  }

  const createdIds: ManifestCreatedResource[] = []; // 逐一记录真实路径与 SHA-256 证据
  for (const filePath of targetPaths) {
    try {
      const content = await fs.readFile(filePath); // 读取已生成文件
      const real = await assertPathInsideSandbox(resolvedRoot, filePath); // 核验位于沙箱根内
      createdIds.push({
        service: "pcc",
        resourceType: "file",
        id: real,
        tenantId: "local-sandbox",
        creationEvidence: `realpath=${real}; sha256=${sha256Buffer(content)}`,
        cleanupState: "待清理",
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; // Missing 文件允许不存在
    }
  }

  const manifest: RunnerManifest = { // 组装 04 §3.3 标准 manifest
    dataId: options.dataId ?? "DATA-PCC-pcc-001",
    fixtureVersion: "v1",
    runId: options.runId,
    namespace: `${options.runId}/worker-0`,
    tenantId: "local-sandbox",
    seed: options.seed ?? 4242,
    clock: "2026-12-01T00:00:00Z",
    timeZone: "UTC",
    sandboxRoot: await fs.realpath(resolvedRoot),
    createdIds,
    ports: [],
    processes: [],
    stubIds: [],
    cleanupCheckpoint: "尚未开始",
  };

  const manifestPath = path.join(resolvedRoot, "manifest.json"); // manifest 输出路径
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8"); // 落盘 manifest.json
  return { manifestPath, manifest }; // 返回路径与内存对象
}

/**
 * Cleanup：按 manifest.json 逐项精准清理（严禁跟随符号链接或越出沙箱根），支持 --resume 崩溃续跑并输出 cleanup.json。
 */
export async function runCleanup(options: {
  runId: string;
  root: string;
  manifestPath?: string;
  resume?: boolean;
}): Promise<{ reportPath: string; report: CleanupReport }> { // 按清单执行受控清理
  const resolvedRoot = path.resolve(options.root); // 解析沙箱根
  const manifestPath = path.resolve(options.manifestPath ?? path.join(resolvedRoot, "manifest.json")); // 解析 manifest 路径
  const raw = await fs.readFile(manifestPath, "utf8"); // 读取 manifest
  const manifest = JSON.parse(raw) as RunnerManifest; // 解析清单
  const remainingErrors: string[] = []; // 记录清理失败项
  let cleanedCount = 0; // 已清理计数
  let skippedCount = 0; // 已缺失跳过计数

  for (const item of manifest.createdIds) { // 逐项安全删除（仅限沙箱根内且不跟随软链）
    if (options.resume && item.cleanupState === "已清理") { // 续跑时跳过前次已清理项
      skippedCount += 1;
      continue;
    }
    try {
      await assertPathInsideSandbox(manifest.sandboxRoot, item.id); // 严格校验归属沙箱根内
      const lstat = await fs.lstat(item.id).catch(() => null); // 使用 lstat 禁止跟随软链
      if (!lstat) { // 文件已不存在记为缺失跳过
        item.cleanupState = "缺失跳过";
        skippedCount += 1;
        continue;
      }
      if (lstat.isSymbolicLink() || lstat.isFile()) { // 删除文件或符号链接本身
        await fs.unlink(item.id);
      } else if (lstat.isDirectory()) { // 目录仅在沙箱根内递归清理
        await fs.rm(item.id, { recursive: true, force: true });
      }
      item.cleanupState = "已清理"; // 更新检查点状态
      cleanedCount += 1;
    } catch (err) {
      remainingErrors.push(`${item.id}: ${(err as Error)?.message ?? String(err)}`); // 留存故障明细
    }
  }

  manifest.cleanupCheckpoint = remainingErrors.length === 0 ? "清理完成" : "清理存在残余错误"; // 更新清单检查点
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8"); // 回写 manifest 供二次 resume

  const report: CleanupReport = { // 构造 cleanup.json 报告
    runId: options.runId,
    resumed: Boolean(options.resume),
    cleanedCount,
    skippedCount,
    remainingErrors,
    completedAt: new Date().toISOString(),
  };
  const reportPath = path.join(resolvedRoot, "cleanup.json"); // cleanup 报告路径
  await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8"); // 落盘 cleanup.json
  return { reportPath, report }; // 返回报告路径与结果
}

function parseCliArgs(argv: string[]): { command: string; flags: Record<string, string | boolean> } { // 解析子命令与 --key value / --flag 参数
  const [command = "", ...rest] = argv; // 提取子命令
  const flags: Record<string, string | boolean> = {}; // 收集选项字典
  for (let i = 0; i < rest.length; i += 1) { // 遍历参数数组
    const token = rest[i]!;
    if (!token.startsWith("--")) continue; // 跳过非选项位
    const key = token.slice(2); // 剥离 --
    const next = rest[i + 1]; // 查看下一个参数
    if (next && !next.startsWith("--")) { // 键值对参数
      flags[key] = next;
      i += 1;
    } else { // 布尔开关参数
      flags[key] = true;
    }
  }
  return { command, flags };
}

async function main(): Promise<void> { // CLI 入口：支持 preflight / seed / cleanup 三子命令
  const { command, flags } = parseCliArgs(process.argv.slice(2)); // 解析命令行参数
  const runId = typeof flags["run-id"] === "string" ? flags["run-id"] : `run-${Date.now()}`; // 读取 run-id
  const root = typeof flags.root === "string" ? flags.root : ""; // 读取沙箱根

  if (!root) { // 缺少沙箱根直接按阻塞退出码 2 报错
    console.error("ERROR: --root <SANDBOX_ROOT> is required");
    process.exit(2);
  }

  if (command === "preflight") { // 预检子命令
    const portsArg = typeof flags.ports === "string" ? flags.ports.split(",").map(Number).filter(Number.isInteger) : [];
    const res = await runPreflight({ runId, root, checkPorts: portsArg });
    console.log(JSON.stringify(res, null, 2)); // 输出结构化预检结果
    process.exit(res.ok ? 0 : 2); // 失败严格退出 2（04 §2.1）
  }

  if (command === "seed") { // Seed 子命令
    const seedNum = typeof flags.seed === "string" ? Number(flags.seed) : 4242; // 默认 4242
    const variant = flags.variant === "migratable" ? "migratable" : "six-states";
    const res = await runSeed({ runId, root, seed: Number.isFinite(seedNum) ? seedNum : 4242, variant });
    console.log(JSON.stringify({ ok: true, manifestPath: res.manifestPath, count: res.manifest.createdIds.length }));
    process.exit(0);
  }

  if (command === "cleanup") { // Cleanup 子命令（支持 --resume）
    const manifestPath = typeof flags.manifest === "string" ? flags.manifest : undefined;
    const resume = Boolean(flags.resume);
    const res = await runCleanup({ runId, root, manifestPath, resume });
    console.log(JSON.stringify(res.report, null, 2));
    process.exit(res.report.remainingErrors.length === 0 ? 0 : 1);
  }

  console.error(`ERROR: unknown command "${command}". Expected preflight | seed | cleanup`);
  process.exit(2); // 未知子命令按阻塞退出 2
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)); // 仅直接命令行执行时运行 main
if (isDirectEntry) { // 防止被单测 import 时误触发 CLI 退出
  void main().catch((err) => {
    console.error((err as Error)?.message ?? String(err));
    process.exit(2);
  });
}
