import crypto from "node:crypto"; // 引入 SHA-256 与随机临时后缀生成
import fs from "node:fs/promises"; // 引入异步文件系统 API
import path from "node:path"; // 引入路径解析与规范化工具
import type { FileVersionAnchor } from "../../shared/types"; // 引入文件版本锚点类型
import type { FaultInjector } from "./faults"; // 引入可控故障注入接口

// 改动原因：实现带沙箱可写根守卫、权限强校验与零静默写观测的原子文件系统层；业务背景：保障 SandboxPathGuard 防逃逸、原子写 0600/0700 及 TC-001 零写入交叉取证（03 §8.1/CONTRACT-005/006）；影响范围：secrets-vault、config-store、snapshot-service、takeover-tx、adapters

export type WritableRootGuard = (targetPath: string, action: "mkdir" | "write" | "rename" | "unlink" | "chmod" | "symlink") => Promise<void>; // 可注入沙箱可写根校验函数

export interface FsWriteEvent { // 受管写操作观测记录（供 TC-001 零写取证与 TC-002 阶段序校验）
  action: "mkdir" | "write" | "rename" | "unlink" | "chmod"; // 写入动作类别
  path: string; // 涉及路径
  mode?: number; // 权限位（若有）
  ts: number; // 记录时间戳
}

export interface AtomicFsOptions { // 原子文件层可选接缝集合
  writableRootGuard?: WritableRootGuard; // 沙箱可写根守卫（测试强制注入）
  faults?: FaultInjector; // 故障注入器
  onWriteEvent?: (event: FsWriteEvent) => void; // 写操作观测回调
}

/**
 * 校验目标路径（及其最近已存在祖先与既有符号链接指向）严格位于允许的沙箱根目录内，越界立即抛 SANDBOX_ESCAPE_BLOCKED。
 */
export function createSandboxWritableRootGuard(sandboxRoot: string): WritableRootGuard { // 供生产测试接缝与 tests/core/helpers 复用
  const normalizedRoot = path.resolve(sandboxRoot); // 规范化沙箱根路径

  const isInside = (candidate: string, realRoot: string): boolean => { // 判断候选真实路径是否位于根内或等于根
    const rel = path.relative(realRoot, candidate); // 计算相对路径
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); // 无向上穿越且非跨盘绝对路径
  };

  return async (targetPath: string, action) => { // 对每次受控写操作执行 realpath 逃逸校验
    const realRoot = await fs.realpath(normalizedRoot).catch(() => normalizedRoot); // 解析沙箱根真实路径（兼容 macOS /var -> /private/var）
    const absTarget = path.resolve(targetPath); // 规范化待写路径

    let probe = absTarget; // 从目标路径逐级向上查找最近已存在节点
    const tailSegments: string[] = []; // 记录尚未创建的尾部路径段
    while (true) {
      try {
        const lstat = await fs.lstat(probe); // 先用 lstat 检查是否存在（不自动解引用）
        if (lstat.isSymbolicLink()) { // 若节点本身是符号链接，除删除符号链接本身外一律校验链接真实目标
          if (action === "unlink" && tailSegments.length === 0) { // 删除链接本身时只需检查其父目录位于沙箱内
            const parentReal = await fs.realpath(path.dirname(probe)); // 解析父目录真实路径
            if (!isInside(parentReal, realRoot)) { // 父目录在根外直接阻断
              throw new Error(`SANDBOX_ESCAPE_BLOCKED: unlink symlink parent outside root (${targetPath})`);
            }
            return; // 允许删除沙箱内的断链或合法链
          }
          const linkReal = await fs.realpath(probe).catch(async () => { // 尝试解析软链真实目标（兼容断链目标）
            const rawLink = await fs.readlink(probe); // 读取原始链接目标
            return path.resolve(path.dirname(probe), rawLink); // 相对路径按链接父目录解析
          });
          const resolvedTarget = tailSegments.length > 0 ? path.join(linkReal, ...tailSegments) : linkReal; // 拼接后续子路径
          if (!isInside(resolvedTarget, realRoot)) { // 符号链接指向沙箱外部立即阻断
            throw new Error(`SANDBOX_ESCAPE_BLOCKED: symlink target escapes sandbox root (${targetPath} -> ${resolvedTarget})`);
          }
          return; // 软链目标安全落在沙箱内
        }
        const realExisting = await fs.realpath(probe); // 解析已存在路径的真实路径
        const finalCandidate = tailSegments.length > 0 ? path.join(realExisting, ...tailSegments) : realExisting; // 拼回未创建子路径
        if (!isInside(finalCandidate, realRoot)) { // 真实路径落在沙箱根之外立即阻断
          throw new Error(`SANDBOX_ESCAPE_BLOCKED: path outside sandbox root (${targetPath} -> ${finalCandidate})`);
        }
        return; // 校验通过
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code; // 检查是否为 ENOENT
        if (code !== "ENOENT") throw err; // 其余错误（含 SANDBOX_ESCAPE_BLOCKED）直接上抛
        const parent = path.dirname(probe); // 回退到上一级目录
        if (parent === probe) { // 抵达卷根仍不存在直接按原始绝对路径拦截
          throw new Error(`SANDBOX_ESCAPE_BLOCKED: cannot resolve ancestor inside sandbox (${targetPath})`);
        }
        tailSegments.unshift(path.basename(probe)); // 记录被剥离的尾部段
        probe = parent; // 继续向上探测
      }
    }
  };
}

export function sha256Buffer(buf: Buffer | string): string { // 计算内存缓冲区或 UTF-8 字符串的 SHA-256 十六进制摘要
  return crypto.createHash("sha256").update(buf).digest("hex"); // 返回标准 64 位小写 hex
}

export interface PreloadedFileEntry { // 单次读取派生的文件完整字节、权限与锚点（消除预览与快照阶段 TOCTOU 多读分叉）
  path: string;
  existed: boolean;
  bytes: Buffer | null;
  sha256: string | null;
  mode: number | null;
}

export async function readPreloadedFile(filePath: string): Promise<PreloadedFileEntry> { // 单次 readFile + stat 派生 existed/bytes/sha256/mode
  try {
    const [bytes, stat] = await Promise.all([fs.readFile(filePath), fs.stat(filePath)]);
    return {
      path: filePath,
      existed: true,
      bytes,
      sha256: sha256Buffer(bytes),
      mode: stat.mode & 0o777,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { path: filePath, existed: false, bytes: null, sha256: null, mode: null };
    }
    throw err;
  }
}

export async function readFileAnchor(filePath: string): Promise<FileVersionAnchor> { // 只读采集单文件的存在性与 SHA-256 锚点（零写入）
  try {
    const content = await fs.readFile(filePath); // 读取原始字节
    return { path: filePath, existed: true, sha256: sha256Buffer(content) }; // 返回存在态及字节哈希
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") { // 文件不存在返回 existed=false 与 sha256=null
      return { path: filePath, existed: false, sha256: null };
    }
    throw err; // 其余权限/IO 错误上抛
  }
}

export async function ensureDirSafe( // 安全创建目录并在指定 mode 时执行 chmod 校验
  dirPath: string,
  options: AtomicFsOptions & { mode?: number; opId?: string } = {},
): Promise<void> {
  await options.writableRootGuard?.(dirPath, "mkdir"); // 沙箱写前守卫
  options.onWriteEvent?.({ action: "mkdir", path: dirPath, mode: options.mode, ts: Date.now() }); // 记录观测事件
  await fs.mkdir(dirPath, { recursive: true, mode: options.mode }); // 递归创建目录
  if (options.mode !== undefined) { // 若指定强制权限（如 0700）则显式 chmod 并支持故障注入
    await options.faults?.check({ stage: "chmod_dir", filePath: dirPath, opId: options.opId }); // 触发目录 chmod 故障注入点
    await options.writableRootGuard?.(dirPath, "chmod"); // 二次守卫
    options.onWriteEvent?.({ action: "chmod", path: dirPath, mode: options.mode, ts: Date.now() }); // 记录 chmod 事件
    await fs.chmod(dirPath, options.mode); // 收紧目录权限
  }
}

export async function writeFileAtomic( // 原子写盘：同目录临时文件 -> 写字节 -> chmod -> fsync -> rename（失败清理临时文件）
  filePath: string,
  content: Buffer | string,
  options: AtomicFsOptions & { fileMode?: number; dirMode?: number; opId?: string } = {},
): Promise<void> {
  const dir = path.dirname(filePath); // 提取目标父目录
  await ensureDirSafe(dir, { ...options, mode: options.dirMode }); // 确保父目录存在并满足权限要求
  await options.writableRootGuard?.(filePath, "write"); // 校验目标路径位于沙箱根内

  const tempPath = path.join(dir, `.${path.basename(filePath)}.pcc-tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`); // 构造同分区唯一临时文件名
  const buffer = typeof content === "string" ? Buffer.from(content, "utf8") : content; // 统一转换为 Buffer
  const fileMode = options.fileMode ?? 0o600; // 默认收紧至 0600

  let handle: fs.FileHandle | null = null; // 持有文件句柄以便 finally 关闭
  try {
    options.onWriteEvent?.({ action: "write", path: tempPath, mode: fileMode, ts: Date.now() }); // 记录临时文件写事件
    handle = await fs.open(tempPath, "wx", fileMode); // 排他新建临时文件并指定初始权限
    await handle.writeFile(buffer); // 写入完整字节
    await handle.sync(); // 刷盘保证崩溃前字节落盘
    await handle.close(); // 关闭句柄
    handle = null; // 清空引用

    await options.faults?.check({ stage: "chmod_file", filePath: tempPath, opId: options.opId }); // 触发文件 chmod 故障注入点
    options.onWriteEvent?.({ action: "chmod", path: tempPath, mode: fileMode, ts: Date.now() }); // 记录临时文件 chmod 事件
    await fs.chmod(tempPath, fileMode); // 显式收紧权限抵御 umask 偏差

    await options.writableRootGuard?.(filePath, "rename"); // 原子重命名前校验沙箱根
    options.onWriteEvent?.({ action: "rename", path: filePath, mode: fileMode, ts: Date.now() }); // 记录 rename 事件
    await fs.rename(tempPath, filePath); // 同文件系统原子替换目标文件
  } catch (err) {
    if (handle) { // 异常时关闭尚未关闭的句柄
      await handle.close().catch(() => undefined);
    }
    await fs.unlink(tempPath).catch(() => undefined); // 失败时清理残留临时文件
    throw err; // 原样上抛错误由上层事务或 Vault 处置
  }
}

export async function removeFileSafe( // 安全删除目标文件（忽略 ENOENT，受沙箱守卫保护）
  filePath: string,
  options: AtomicFsOptions & { opId?: string } = {},
): Promise<boolean> {
  await options.writableRootGuard?.(filePath, "unlink"); // 校验沙箱可写根
  try {
    await fs.lstat(filePath); // 仅当存在时才记录并删除
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false; // 本来不存在则返回 false
    throw err; // 其余错误上抛
  }
  await options.faults?.check({ stage: "file_unlink", filePath, opId: options.opId }); // 触发删除故障点
  options.onWriteEvent?.({ action: "unlink", path: filePath, ts: Date.now() }); // 记录删除事件
  await fs.unlink(filePath); // 执行删除
  return true; // 返回已删除标记
}

export async function statPermissionMode(targetPath: string): Promise<number> { // 读取文件或目录的低 9 位 POSIX 权限掩码（如 0o600 / 0o700）
  const stat = await fs.stat(targetPath); // 读取元数据
  return stat.mode & 0o777; // 返回低 9 位权限位
}
