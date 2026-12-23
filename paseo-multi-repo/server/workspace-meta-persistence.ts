import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { MultiRepoMeta } from "../shared/schema";

export const MULTI_REPO_META_FILENAME = ".multi-repo.json";

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * T2: 按 `workspaceId` 维护进程内异步互斥锁，串行化对同一工作区的 metadata、镜像与 Git worktree 修改，
 * 防止并发读写发生后写覆盖或状态背离。
 */
const workspaceLocks = new Map<string, Promise<void>>();

export async function withWorkspaceLock<T>(
  workspaceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = workspaceLocks.get(workspaceId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(
    () => gate,
    () => gate,
  );
  workspaceLocks.set(workspaceId, tail);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (workspaceLocks.get(workspaceId) === tail) {
      workspaceLocks.delete(workspaceId);
    }
  }
}

/**
 * 聚合根目录通用原子写文件函数，供 `.multi-repo.json` 与受管 `AGENTS.md` 共用。
 */
export async function writeRootFileAtomic(
  rootDir: string,
  filename: string,
  payload: string,
): Promise<string> {
  const rootStat = await fs.lstat(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`拒绝写入受管根文件 (${filename})：聚合工作区根目录不是合法物理目录 (${rootDir})`);
  }

  const targetPath = path.join(rootDir, filename);
  const tmpPrefix = filename.startsWith(".") ? filename : `.${filename}`;
  const tmpPath = path.join(rootDir, `${tmpPrefix}.tmp.${process.pid}.${crypto.randomUUID()}`);

  try {
    const fh = await fs.open(tmpPath, "wx", 0o644);
    try {
      await fh.writeFile(payload, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * 将 `.multi-repo.json` 镜像文件原子替换到聚合工作区根目录。
 */
export async function writeMetaMirrorFile(rootDir: string, meta: MultiRepoMeta): Promise<void> {
  const payload = `${JSON.stringify(meta, null, 2)}\n`;
  await writeRootFileAtomic(rootDir, MULTI_REPO_META_FILENAME, payload);
}

/**
 * 双写远端 metadata 与磁盘 `.multi-repo.json` 镜像；镜像写失败时补偿回滚远端 metadata，双失败抛出明确中文告警。
 */
export async function persistWorkspaceMetaWithRollback(
  handle: { setMetadata(patch: Record<string, unknown>): Promise<void> },
  prevMeta: MultiRepoMeta,
  nextMeta: MultiRepoMeta,
  actionLabel: string,
  beforeMirrorWrite?: () => void | Promise<void>,
  extraPatch?: Record<string, unknown>,
  rollbackExtraPatch?: Record<string, unknown>,
): Promise<void> {
  await handle.setMetadata({ multiRepo: nextMeta, ...(extraPatch ?? {}) });
  try {
    await beforeMirrorWrite?.();
    await writeMetaMirrorFile(prevMeta.rootDir, nextMeta);
  } catch (err) {
    try {
      await handle.setMetadata({ multiRepo: prevMeta, ...(rollbackExtraPatch ?? {}) });
    } catch (rollbackErr) {
      throw new Error(
        `${actionLabel} 写入镜像失败 (${formatErrorMessage(err)})，且补偿回滚远端 metadata 失败 (${formatErrorMessage(rollbackErr)})；工作区元数据可能不一致`,
      );
    }
    throw err;
  }
}
