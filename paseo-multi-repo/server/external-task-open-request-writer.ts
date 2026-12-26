import crypto from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  externalTaskOpenTargetSchema,
  type ExternalTaskOpenTarget,
} from "../shared/external-task-feed-contract";
import {
  EXTERNAL_TASK_FEED_DIR_ENV,
  EXTERNAL_TASK_FEED_HOME_ENV,
} from "./external-task-feed-reader";
import { expandHomeDir } from "./git-exec";
import { redactSecrets } from "./handoff-bridge";
import { sanitizeSecrets } from "./secret-sanitizer";

/** 外部任务打开信箱协议版本。 */
export const EXTERNAL_TASK_OPEN_REQUEST_VERSION = 1 as const;

/** 打开请求来源插件标识。 */
export const EXTERNAL_TASK_OPEN_REQUEST_SOURCE = "paseo-multi-repo" as const;

/** `requestId` 严格格式：`<timestamp-ms>-<random8hex>`。 */
export const EXTERNAL_TASK_OPEN_REQUEST_ID_REGEX = /^\d{10,16}-[0-9a-f]{8}$/;

const O_NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;

export interface ExternalTaskOpenRequestPayload {
  readonly version: typeof EXTERNAL_TASK_OPEN_REQUEST_VERSION;
  readonly requestId: string;
  readonly source: typeof EXTERNAL_TASK_OPEN_REQUEST_SOURCE;
  readonly createdAt: string;
  readonly open: ExternalTaskOpenTarget;
}

export interface WriteExternalTaskOpenRequestOptions {
  /** 可显式覆盖 Paseo 根目录（单测隔离用）。 */
  readonly paseoHome?: string;
  /** 可显式覆盖 external-task-feed 目录（单测隔离用）。 */
  readonly feedDir?: string;
  /** 可注入时钟便于单测校验时间戳与 requestId。 */
  readonly nowFn?: () => Date;
  readonly onWarn?: (message: string) => void;
}

export type WriteExternalTaskOpenRequestResult =
  | {
      readonly ok: true;
      readonly requestId: string;
      readonly filePath: string;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_target" | "unsafe_directory" | "unsafe_target" | "write_failed";
      readonly error: string;
    };

interface ResolvedOpenRequestPaths {
  /** 自顶向下需逐级核验非 symlink 的目录链 */
  readonly dirChain: readonly string[];
  /** 需强制设置 0o700 权限的受管子目录（不修改 ~/.paseo 本身） */
  readonly chmodDirs: readonly string[];
  readonly pluginDir: string;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === code;
}

function sanitizeWriterError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "写入打开请求失败");
  return (
    redactSecrets(sanitizeSecrets(raw))
      .replace(/(^|[^A-Za-z0-9_])(\/(?:Users|home)\/)[^/\\:\s"'`,;)\]]+/g, "$1$2[REDACTED]")
      .slice(0, 400) || "写入打开请求失败"
  );
}

/**
 * 解析目标插件的原子信箱目录（与读取端一致）：
 * 显式 `feedDir` → `PASEO_EXTERNAL_TASK_FEED_DIR` → 显式 `paseoHome` →
 * `PASEO_EXTERNAL_TASK_FEED_HOME` → `PASEO_HOME` → `~/.paseo`。
 */
export function resolveExternalTaskOpenRequestPaths(
  pluginId: string,
  options: Pick<WriteExternalTaskOpenRequestOptions, "paseoHome" | "feedDir"> = {},
): ResolvedOpenRequestPaths {
  const explicitFeedDir =
    options.feedDir?.trim() || process.env[EXTERNAL_TASK_FEED_DIR_ENV]?.trim();
  if (explicitFeedDir) {
    const feedDir = path.resolve(expandHomeDir(explicitFeedDir));
    const parentDir = path.dirname(feedDir);
    const openRequestsDir = path.join(feedDir, "open-requests");
    const pluginDir = path.join(openRequestsDir, pluginId);
    const dirChain =
      parentDir && parentDir !== feedDir
        ? [parentDir, feedDir, openRequestsDir, pluginDir]
        : [feedDir, openRequestsDir, pluginDir];
    return {
      dirChain,
      chmodDirs: [feedDir, openRequestsDir, pluginDir],
      pluginDir,
    };
  }

  const candidates = [
    options.paseoHome,
    process.env[EXTERNAL_TASK_FEED_HOME_ENV],
    process.env.PASEO_HOME,
  ];
  let baseHome = "";
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) {
      baseHome = path.resolve(expandHomeDir(trimmed));
      break;
    }
  }
  if (!baseHome) {
    baseHome = path.join(os.homedir(), ".paseo");
  }

  const pluginDataDir = path.join(baseHome, "plugin-data");
  const feedDir = path.join(pluginDataDir, "external-task-feed");
  const openRequestsDir = path.join(feedDir, "open-requests");
  const pluginDir = path.join(openRequestsDir, pluginId);

  return {
    dirChain: [baseHome, pluginDataDir, feedDir, openRequestsDir, pluginDir],
    chmodDirs: [feedDir, openRequestsDir, pluginDir],
    pluginDir,
  };
}

/**
 * 逐段检查目录链均不为 symlink，自动创建缺失目录并确保受管信箱目录权限为 `0o700`。
 */
async function ensureSafeOpenRequestDirChain(
  paths: ResolvedOpenRequestPaths,
): Promise<boolean> {
  for (const seg of paths.dirChain) {
    if (!seg || seg.includes("\0")) return false;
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
        return false;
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
        return false;
      }
    }
  }

  for (const dir of paths.chmodDirs) {
    await fs.chmod(dir, 0o700);
  }
  return true;
}

/** 生成符合 `<timestamp-ms>-<random8hex>` 约定的唯一请求 ID。 */
export function generateExternalTaskOpenRequestId(nowMs = Date.now()): string {
  const safeTs = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  const suffix = crypto.randomBytes(4).toString("hex");
  return `${safeTs}-${suffix}`;
}

/**
 * 将用户点击外部任务卡片产生的页面打开请求原子写入信箱目录：
 * - 目标路径：`${PASEO_HOME:-~/.paseo}/plugin-data/external-task-feed/open-requests/<pluginId>/<requestId>.json`；
 * - 严格 Zod 校验入参，拒绝任意非法 pluginId/screenId/issue 路径注入；
 * - 父目录链逐段 `lstat` 拒写 symlink，目录权限 `0o700`，文件权限 `0o600`；
 * - 写入走同目录独占 tmp（`O_CREAT | O_EXCL | O_NOFOLLOW`）→ `fsync` → `chmod(0o600)` → `rename`；
 * - 全链路 fail-open：返回结构化失败结果并脱敏日志，绝不抛出未捕获异常阻塞用户操作。
 */
export async function writeExternalTaskOpenRequest(
  target: ExternalTaskOpenTarget,
  options: WriteExternalTaskOpenRequestOptions = {},
): Promise<WriteExternalTaskOpenRequestResult> {
  const parsed = externalTaskOpenTargetSchema.safeParse(target);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    return {
      ok: false,
      reason: "invalid_target",
      error: summary || "invalid external task open target",
    };
  }

  const validTarget = parsed.data;
  const paths = resolveExternalTaskOpenRequestPaths(validTarget.pluginId, options);
  let tmpPath: string | null = null;
  let handle: fs.FileHandle | null = null;

  try {
    const dirSafe = await ensureSafeOpenRequestDirChain(paths);
    if (!dirSafe) {
      const msg =
        "[paseo-multi-repo:open-request] 父目录或目标信箱目录为符号链接或非目录，已拒绝写入";
      options.onWarn?.(msg);
      return {
        ok: false,
        reason: "unsafe_directory",
        error: "unsafe directory (symlink or non-directory)",
      };
    }

    const now = options.nowFn ? options.nowFn() : new Date();
    const requestId = generateExternalTaskOpenRequestId(now.getTime());
    const finalPath = path.resolve(paths.pluginDir, `${requestId}.json`);
    if (path.dirname(finalPath) !== paths.pluginDir) {
      return {
        ok: false,
        reason: "unsafe_target",
        error: "request file path escaped plugin directory",
      };
    }

    const payload: ExternalTaskOpenRequestPayload = {
      version: EXTERNAL_TASK_OPEN_REQUEST_VERSION,
      requestId,
      source: EXTERNAL_TASK_OPEN_REQUEST_SOURCE,
      createdAt: now.toISOString(),
      open: validTarget,
    };
    const payloadBytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");

    const tmpName = `.${requestId}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    const resolvedTmp = path.resolve(paths.pluginDir, tmpName);
    if (path.dirname(resolvedTmp) !== paths.pluginDir) {
      return {
        ok: false,
        reason: "unsafe_target",
        error: "temporary file path escaped plugin directory",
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

    // rename 前复核目标目录与目标文件均非符号链接，缩小 TOCTOU 窗口
    const dirStat = await fs.lstat(paths.pluginDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      await fs.unlink(tmpPath).catch(() => {});
      tmpPath = null;
      return {
        ok: false,
        reason: "unsafe_directory",
        error: "plugin directory became symlink or non-directory before rename",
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
          error: "target file exists as symlink or non-file",
        };
      }
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) {
        throw err;
      }
    }

    await fs.rename(resolvedTmp, finalPath);
    tmpPath = null;

    return {
      ok: true,
      requestId,
      filePath: finalPath,
    };
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    if (tmpPath) {
      await fs.unlink(tmpPath).catch(() => {});
    }
    const safeError = sanitizeWriterError(err);
    options.onWarn?.(
      `[paseo-multi-repo:open-request] 写入外部任务打开请求失败（已 fail-open）: ${safeError}`,
    );
    return {
      ok: false,
      reason: "write_failed",
      error: safeError,
    };
  }
}
