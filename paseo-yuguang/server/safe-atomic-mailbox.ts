// @generated-sync-copy source=contracts/shared-utils/safe-atomic-mailbox.ts
// DO NOT EDIT DIRECTLY — edit the source template and run: node scripts/sync-shared-utils.mjs --sync
import crypto from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * 单文件零外部依赖安全原子信箱读写微工具模板（仅依赖 Node 内置模块）。
 * - 读：逐段 `lstat` 拒绝符号链接与非普通文件 + `O_RDONLY | O_NOFOLLOW` + 大小上限防 OOM + 打开前后 `(dev, ino)` / `realpath` 防 TOCTOU；
 * - 写：逐段 `lstat` 拒写符号链接 + `0o700` 目录 + `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` (`0o600`) + `fsync` + 原子 `rename`。
 */

export const DEFAULT_MAX_MAILBOX_FILE_BYTES = 524_288;
export const SAFE_SINGLE_SEGMENT_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const O_NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;

export interface SafeFileStatSnapshot {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

export type SafeReadFileFailureReason =
  | "not_found"
  | "symlink"
  | "not_regular_file"
  | "too_large"
  | "path_escape"
  | "toctou_mismatch"
  | "read_error";

export type SafeReadFileResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly stat: SafeFileStatSnapshot;
    }
  | {
      readonly ok: false;
      readonly reason: SafeReadFileFailureReason;
      readonly error: string;
    };

export type SafeDirEnsureResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "invalid_path" | "unsafe_directory" | "io_error";
      readonly error: string;
    };

export type SafeWriteFileResult =
  | {
      readonly ok: true;
      readonly filePath: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid_path"
        | "too_large"
        | "unsafe_directory"
        | "unsafe_target"
        | "write_failed";
      readonly error: string;
    };

function isErrnoCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === code;
}

/** 严格校验单段安全标识符（禁止 `/`、`\`、`..`、控制字符与空白）。 */
export function isSafeSingleSegmentId(raw: string): boolean {
  if (typeof raw !== "string") return false;
  if (raw.includes("..") || raw.includes("/") || raw.includes("\\") || raw.includes("\0")) {
    return false;
  }
  return SAFE_SINGLE_SEGMENT_ID_REGEX.test(raw);
}

/**
 * 逐段校验目录链均非符号链接且为目录，缺失时以 `0o700` 创建，并对受管子目录收口 `0o700` 权限。
 */
export async function ensureSafeMailboxDirChain(
  dirChain: readonly string[],
  chmodDirs: readonly string[] = [],
): Promise<SafeDirEnsureResult> {
  try {
    for (const seg of dirChain) {
      if (!seg || seg.includes("\0")) {
        return {
          ok: false,
          reason: "invalid_path",
          error: "directory path contains empty segment or null byte",
        };
      }
      let st: Stats | null = null;
      try {
        st = await fs.lstat(seg);
      } catch (err) {
        if (!isErrnoCode(err, "ENOENT")) {
          throw err;
        }
      }

      if (st) {
        if (st.isSymbolicLink() || !st.isDirectory()) {
          return {
            ok: false,
            reason: "unsafe_directory",
            error: "directory segment is symlink or non-directory",
          };
        }
      } else {
        try {
          await fs.mkdir(seg, { mode: 0o700 });
        } catch (err) {
          if (!isErrnoCode(err, "EEXIST")) {
            throw err;
          }
        }
        const created = await fs.lstat(seg);
        if (created.isSymbolicLink() || !created.isDirectory()) {
          return {
            ok: false,
            reason: "unsafe_directory",
            error: "created directory segment is symlink or non-directory",
          };
        }
      }
    }

    for (const dir of chmodDirs) {
      await fs.chmod(dir, 0o700);
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: "io_error",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 安全只读加载普通文件：
 * 1. 拒绝空字节与越出 `anchorDir` 的路径；
 * 2. 逐段 `lstat` 拒绝符号链接与非普通文件；
 * 3. `O_RDONLY | O_NOFOLLOW` 打开并二次核验文件类型、大小上限与 `(dev, ino)`；
 * 4. 打开后复验 `dirChain` 与 `realpath`，阻断目录替换 TOCTOU。
 */
export async function readSafeRegularFile(options: {
  readonly dirChain: readonly string[];
  readonly filePath: string;
  readonly anchorDir: string;
  readonly maxBytes?: number;
}): Promise<SafeReadFileResult> {
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_MAILBOX_FILE_BYTES;

  const resolvedAnchor = path.resolve(options.anchorDir);
  const resolvedFile = path.resolve(options.filePath);

  if (
    resolvedFile.includes("\0") ||
    resolvedAnchor.includes("\0") ||
    options.dirChain.some((seg) => !seg || seg.includes("\0"))
  ) {
    return {
      ok: false,
      reason: "path_escape",
      error: "file path contains null byte or empty segment",
    };
  }

  const relativeFromAnchor = path.relative(resolvedAnchor, resolvedFile);
  if (
    !relativeFromAnchor ||
    relativeFromAnchor.startsWith("..") ||
    path.isAbsolute(relativeFromAnchor)
  ) {
    return {
      ok: false,
      reason: "path_escape",
      error: "target file path escapes anchor directory",
    };
  }

  const segments = [...options.dirChain.map((s) => path.resolve(s)), resolvedFile];
  let fh: fs.FileHandle | null = null;

  try {
    const preStats: Stats[] = [];
    for (let i = 0; i < segments.length; i += 1) {
      let st: Stats;
      try {
        st = await fs.lstat(segments[i]!);
      } catch (err) {
        if (isErrnoCode(err, "ENOENT")) {
          return {
            ok: false,
            reason: "not_found",
            error: "target file or parent directory does not exist",
          };
        }
        throw err;
      }

      if (st.isSymbolicLink()) {
        return {
          ok: false,
          reason: "symlink",
          error: "refused to read symlink in directory chain or target file",
        };
      }
      if (i < segments.length - 1) {
        if (!st.isDirectory()) {
          return {
            ok: false,
            reason: "not_regular_file",
            error: "parent path segment is not a directory",
          };
        }
      } else {
        if (!st.isFile()) {
          return {
            ok: false,
            reason: "not_regular_file",
            error: "target path is not a regular file",
          };
        }
        if (st.size > maxBytes) {
          return {
            ok: false,
            reason: "too_large",
            error: `file size ${st.size} exceeds max limit ${maxBytes} bytes`,
          };
        }
      }
      preStats.push(st);
    }

    const preFileStat = preStats[preStats.length - 1]!;
    const realAnchor = await fs.realpath(resolvedAnchor);
    const expectedRealFilePath = path.join(realAnchor, relativeFromAnchor);

    try {
      fh = await fs.open(resolvedFile, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
    } catch (err) {
      if (isErrnoCode(err, "ELOOP")) {
        return {
          ok: false,
          reason: "symlink",
          error: "O_NOFOLLOW rejected symbolic link",
        };
      }
      if (isErrnoCode(err, "ENOENT")) {
        return {
          ok: false,
          reason: "not_found",
          error: "target file disappeared before open",
        };
      }
      throw err;
    }

    const fhStat = await fh.stat();
    if (!fhStat.isFile()) {
      return {
        ok: false,
        reason: "not_regular_file",
        error: "opened descriptor is not a regular file",
      };
    }
    if (fhStat.size > maxBytes) {
      return {
        ok: false,
        reason: "too_large",
        error: `opened file size ${fhStat.size} exceeds max limit ${maxBytes} bytes`,
      };
    }
    if (fhStat.dev !== preFileStat.dev || fhStat.ino !== preFileStat.ino) {
      return {
        ok: false,
        reason: "toctou_mismatch",
        error: "file identity (dev/ino) changed during open",
      };
    }

    for (let i = 0; i < segments.length; i += 1) {
      const postStat = await fs.lstat(segments[i]!);
      const preStat = preStats[i]!;
      const validType = i < segments.length - 1 ? postStat.isDirectory() : postStat.isFile();
      if (
        postStat.isSymbolicLink() ||
        !validType ||
        postStat.dev !== preStat.dev ||
        postStat.ino !== preStat.ino
      ) {
        return {
          ok: false,
          reason: "toctou_mismatch",
          error: "directory chain or target identity changed during open",
        };
      }
    }

    const realFile = await fs.realpath(resolvedFile);
    if (realFile !== expectedRealFilePath) {
      return {
        ok: false,
        reason: "toctou_mismatch",
        error: "resolved realpath diverged from expected anchor path",
      };
    }

    const rawBuffer = await fh.readFile();
    if (rawBuffer.byteLength > maxBytes) {
      return {
        ok: false,
        reason: "too_large",
        error: `read payload ${rawBuffer.byteLength} exceeds max limit ${maxBytes} bytes`,
      };
    }

    return {
      ok: true,
      text: rawBuffer.toString("utf8"),
      stat: {
        dev: fhStat.dev,
        ino: fhStat.ino,
        size: fhStat.size,
        mtimeMs: fhStat.mtimeMs,
      },
    };
  } catch (err) {
    return {
      ok: false,
      reason: "read_error",
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

/**
 * 安全原子写入信箱文件：`lstat` 拒写 symlink + `0o700` 目录 + `O_CREAT|O_EXCL|O_NOFOLLOW` (`0o600`) tmp -> `fsync` -> `rename`。
 */
export async function writeAtomicMailboxFile(options: {
  readonly dirChain: readonly string[];
  readonly chmodDirs?: readonly string[];
  readonly targetDir: string;
  readonly fileName: string;
  readonly content: string | Buffer;
  readonly maxBytes?: number;
}): Promise<SafeWriteFileResult> {
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_MAILBOX_FILE_BYTES;

  if (
    !options.fileName ||
    options.fileName.includes("/") ||
    options.fileName.includes("\\") ||
    options.fileName.includes("..") ||
    options.fileName.includes("\0")
  ) {
    return {
      ok: false,
      reason: "invalid_path",
      error: "fileName contains invalid path characters",
    };
  }

  const payloadBytes =
    typeof options.content === "string"
      ? Buffer.from(options.content, "utf8")
      : options.content;
  if (payloadBytes.byteLength > maxBytes) {
    return {
      ok: false,
      reason: "too_large",
      error: `payload size ${payloadBytes.byteLength} exceeds max limit ${maxBytes} bytes`,
    };
  }

  const resolvedTargetDir = path.resolve(options.targetDir);
  const finalPath = path.resolve(resolvedTargetDir, options.fileName);
  if (path.dirname(finalPath) !== resolvedTargetDir) {
    return {
      ok: false,
      reason: "unsafe_target",
      error: "final file path escaped target directory",
    };
  }

  const ensured = await ensureSafeMailboxDirChain(options.dirChain, options.chmodDirs ?? []);
  if (!ensured.ok) {
    return {
      ok: false,
      reason: ensured.reason === "invalid_path" ? "invalid_path" : "unsafe_directory",
      error: ensured.error,
    };
  }

  let tmpPath: string | null = null;
  let handle: fs.FileHandle | null = null;

  try {
    const tmpName = `.${options.fileName}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    const resolvedTmp = path.resolve(resolvedTargetDir, tmpName);
    if (path.dirname(resolvedTmp) !== resolvedTargetDir) {
      return {
        ok: false,
        reason: "unsafe_target",
        error: "temporary file path escaped target directory",
      };
    }
    tmpPath = resolvedTmp;

    const openFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      O_NOFOLLOW_FLAG;
    handle = await fs.open(tmpPath, openFlags, 0o600);
    await handle.writeFile(payloadBytes);
    await handle.sync();
    await handle.chmod(0o600);
    await handle.close();
    handle = null;

    const dirStat = await fs.lstat(resolvedTargetDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      await fs.unlink(tmpPath).catch(() => {});
      tmpPath = null;
      return {
        ok: false,
        reason: "unsafe_directory",
        error: "target directory became symlink or non-directory before rename",
      };
    }

    try {
      const targetStat = await fs.lstat(finalPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        await fs.unlink(tmpPath).catch(() => {});
        tmpPath = null;
        return {
          ok: false,
          reason: "unsafe_target",
          error: "target file exists as symlink or non-regular file",
        };
      }
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        throw err;
      }
    }

    await fs.rename(resolvedTmp, finalPath);
    tmpPath = null;
    return { ok: true, filePath: finalPath };
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    if (tmpPath) {
      await fs.unlink(tmpPath).catch(() => {});
    }
    return {
      ok: false,
      reason: "write_failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
