import fs from "node:fs/promises"; // 引入异步文件系统 API 用于解析物理路径
import path from "node:path"; // 引入路径工具规范化路径

// 改动原因：新增跨模块共享物理文件写锁注册表（03 CONTRACT-005 / CONTRACT-006）；业务背景：按 fs.realpath 解析真实物理文件，串行化 TakeoverTx 与 CliHooksService 对 ~/.claude/settings.json 等共享文件的读写校验与原子写盘；影响范围：server/core/file-write-lock.ts、takeover-tx.ts、hooks/cli-hooks.ts

/**
 * 解析目标路径对应的规范物理路径键；若目标尚不存在或为断链，沿最近存在祖先 realpath 拼接，确保符号链接与 macOS /var->/private/var 映射到同一锁键。
 */
export async function resolvePhysicalFileKey(filePath: string): Promise<string> { // 将逻辑路径规范化为唯一物理文件键
  const absPath = path.resolve(filePath); // 规范化为绝对路径
  let probe = absPath; // 从目标路径向上探测最近已存在节点
  const tailSegments: string[] = []; // 记录尚未创建的尾部路径段

  while (true) {
    try {
      const lstat = await fs.lstat(probe); // 不跟随软链检查节点是否存在
      if (lstat.isSymbolicLink()) { // 符号链接需解析真实指向（兼容断链目标）
        const linkReal = await fs.realpath(probe).catch(async () => {
          const rawLink = await fs.readlink(probe); // 读取符号链接目标
          return path.resolve(path.dirname(probe), rawLink); // 相对目标按链接所在目录解析
        });
        return tailSegments.length > 0 ? path.join(linkReal, ...tailSegments) : linkReal; // 拼回尾部未创建段
      }
      const realExisting = await fs.realpath(probe); // 解析已存在节点真实物理路径
      return tailSegments.length > 0 ? path.join(realExisting, ...tailSegments) : realExisting; // 返回规范物理键
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") { // 非 ENOENT 异常保守回退为绝对路径避免死锁或掩盖权限错误
        return absPath; // 回退规范绝对路径
      }
      const parent = path.dirname(probe); // 回退上一级父目录
      if (parent === probe) { // 已达文件系统根目录仍不存在
        return absPath; // 返回规范绝对路径
      }
      tailSegments.unshift(path.basename(probe)); // 记录缺失的尾部段
      probe = parent; // 继续向上探测
    }
  }
}

/**
 * 进程内按物理文件真实路径索引的异步串行互斥锁注册表。
 */
export class FileWriteLockRegistry { // 跨模块共享物理文件写锁注册表
  private readonly queues = new Map<string, Promise<void>>(); // 每个物理路径独立维护串行队列尾

  async resolveCanonicalPath(filePath: string): Promise<string> { // 暴露物理路径归一化方法便于测试与调用方核对
    return resolvePhysicalFileKey(filePath); // 委托物理路径解析器
  }

  async withLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> { // 获取单个物理文件写锁并在临界区结束后释放
    const key = await resolvePhysicalFileKey(filePath); // 解析唯一物理锁键
    return this.acquireKeyedLock(key, fn); // 在该物理键队列中串行执行
  }

  async withLocks<T>(filePaths: readonly string[], fn: () => Promise<T>): Promise<T> { // 按字典序去重获取多个物理文件写锁防止死锁
    const resolved = await Promise.all(filePaths.map((p) => resolvePhysicalFileKey(p))); // 并行解析全部物理路径
    const uniqueSortedKeys = [...new Set(resolved)].sort((a, b) => a.localeCompare(b)); // 去重并按固定字典序排列以消除环路死锁
    const runAt = (index: number): Promise<T> => { // 递归依次加锁
      if (index >= uniqueSortedKeys.length) { // 全部锁已持有，执行受保护任务
        return fn();
      }
      return this.acquireKeyedLock(uniqueSortedKeys[index]!, () => runAt(index + 1)); // 按顺序逐层入锁
    };
    return runAt(0); // 启动多锁获取链
  }

  private async acquireKeyedLock<T>(key: string, fn: () => Promise<T>): Promise<T> { // 在指定规范物理键上排队执行临界区
    const prev = this.queues.get(key) ?? Promise.resolve(); // 获取前序锁尾
    let release!: () => void; // 准备当前锁释放信号
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next, () => next); // 挂接队列尾（前序成功或失败均继续流转）
    this.queues.set(key, tail); // 更新当前物理路径锁尾
    await prev; // 等待前序写操作彻底结束
    try {
      return await fn(); // 执行受保护读写临界区
    } finally {
      release(); // 释放当前锁唤醒下一等待者
      if (this.queues.get(key) === tail) { // 队尾无后续等待者时回收 Map 项防止内存泄漏
        this.queues.delete(key);
      }
    }
  }
}

export const sharedFileWriteLockRegistry = new FileWriteLockRegistry(); // 供 TakeoverTx 与 CliHooksService 共享的进程级写锁单例
