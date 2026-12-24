import { constants as fsConstants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  computeExternalTaskFeedFingerprint,
  MELOS_EXTERNAL_TASK_FEED_SOURCE,
  parseExternalTaskFeed,
  type ExternalTaskFeedItem,
} from "../shared/external-task-feed-contract";
import { expandHomeDir } from "./git-exec";

/** 外部任务源单文件体积安全上限（1 MiB），防止异常大文件拖慢侧栏。 */
export const MAX_EXTERNAL_TASK_FEED_BYTES = 1_048_576;

/** 默认定时轮询间隔（30 秒）。 */
export const DEFAULT_EXTERNAL_TASK_FEED_POLL_INTERVAL_MS = 30_000;

/** 外部任务源默认文件名（Phase A melos-hub 原子落盘目标）。 */
export const EXTERNAL_TASK_FEED_FILENAME = "melos-hub.json";

/** 测试环境隔离变量（优先于 PASEO_HOME，避免单测误读真实 ~/.paseo）。 */
export const EXTERNAL_TASK_FEED_HOME_ENV = "PASEO_EXTERNAL_TASK_FEED_HOME";

const O_NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;

export interface ExternalTaskFeedPathOptions {
  /** 可显式覆盖 Paseo 根目录，优先于环境变量（单测隔离用）。 */
  readonly paseoHome?: string;
  /** 可显式覆盖 external-task-feed 目录（单测隔离用）。 */
  readonly feedDir?: string;
}

export interface ExternalTaskFeedSnapshot {
  readonly source: string;
  readonly generatedAt: string | null;
  readonly truncated: boolean;
  items: ExternalTaskFeedItem[];
}

export const EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT: ExternalTaskFeedSnapshot = {
  source: MELOS_EXTERNAL_TASK_FEED_SOURCE,
  generatedAt: null,
  truncated: false,
  items: [],
};

export interface ExternalTaskFeedReaderOptions extends ExternalTaskFeedPathOptions {
  readonly pollIntervalMs?: number;
  readonly onWarn?: (message: string) => void;
}

export interface ExternalTaskFeedReaderStats {
  readonly readCount: number;
  readonly parseCount: number;
  readonly cacheHitCount: number;
}

interface CachedFileStatKey {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

interface ResolvedFeedReadPaths {
  readonly dirChain: readonly string[];
  readonly feedDir: string;
  readonly filePath: string;
  readonly anchorDir: string;
  readonly relativeFromAnchor: string;
}

/**
 * 解析外部任务源读取路径：
 * 优先级：显式 `feedDir` → 显式 `paseoHome` → `PASEO_EXTERNAL_TASK_FEED_HOME` → `PASEO_HOME` → `~/.paseo`。
 */
export function resolveExternalTaskFeedReadPaths(
  options: ExternalTaskFeedPathOptions = {},
): ResolvedFeedReadPaths {
  const explicitFeedDir = options.feedDir?.trim();
  if (explicitFeedDir) {
    const feedDir = path.resolve(expandHomeDir(explicitFeedDir));
    const parentDir = path.dirname(feedDir);
    const dirChain = parentDir && parentDir !== feedDir ? [parentDir, feedDir] : [feedDir];
    return {
      dirChain,
      feedDir,
      filePath: path.join(feedDir, EXTERNAL_TASK_FEED_FILENAME),
      anchorDir: feedDir,
      relativeFromAnchor: EXTERNAL_TASK_FEED_FILENAME,
    };
  }

  const candidates = [
    options.paseoHome,
    process.env[EXTERNAL_TASK_FEED_HOME_ENV],
    process.env.PASEO_HOME,
  ];
  let resolvedHome = "";
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) {
      resolvedHome = path.resolve(expandHomeDir(trimmed));
      break;
    }
  }
  if (!resolvedHome) {
    resolvedHome = path.join(os.homedir(), ".paseo");
  }

  const pluginDataDir = path.join(resolvedHome, "plugin-data");
  const feedDir = path.join(pluginDataDir, "external-task-feed");
  return {
    dirChain: [resolvedHome, pluginDataDir, feedDir],
    feedDir,
    filePath: path.join(feedDir, EXTERNAL_TASK_FEED_FILENAME),
    anchorDir: resolvedHome,
    relativeFromAnchor: path.join("plugin-data", "external-task-feed", EXTERNAL_TASK_FEED_FILENAME),
  };
}

function sameStatKey(a: CachedFileStatKey | null, st: Stats): boolean {
  if (!a) return false;
  return (
    a.dev === st.dev &&
    a.ino === st.ino &&
    a.size === st.size &&
    a.mtimeMs === st.mtimeMs
  );
}

/**
 * 外部任务源服务端读取器：
 * - 定时（默认 30s）安全只读加载 `${PASEO_HOME:-~/.paseo}/plugin-data/external-task-feed/melos-hub.json`；
 * - 逐段 `lstat` 拒绝符号链接 + `O_RDONLY | O_NOFOLLOW` + 打开前后 `(dev, ino)` / `realpath` 复验；
 * - 双级缓存：文件 stat（dev/ino/size/mtimeMs）或文本内容未变化时跳过重复解析，降低磁盘与 CPU 开销；
 * - 文件缺失、symlink、超限、JSON 损坏或 Zod 校验失败一律 fail-open 返回空列表，不阻塞主任务流。
 */
export class ExternalTaskFeedReader {
  private readonly options: ExternalTaskFeedReaderOptions;
  private readonly pollIntervalMs: number;
  private cachedSnapshot: ExternalTaskFeedSnapshot = EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT;
  private lastFingerprint: string | null = null;
  private lastStatKey: CachedFileStatKey | null = null;
  private lastRawText: string | null = null;
  private hasLoaded = false;
  private readCount = 0;
  private parseCount = 0;
  private cacheHitCount = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<ExternalTaskFeedSnapshot> | null = null;
  private readonly listeners = new Set<(snapshot: ExternalTaskFeedSnapshot) => void>();

  constructor(options: ExternalTaskFeedReaderOptions = {}) {
    this.options = options;
    this.pollIntervalMs =
      typeof options.pollIntervalMs === "number" &&
      Number.isFinite(options.pollIntervalMs) &&
      options.pollIntervalMs > 0
        ? Math.floor(options.pollIntervalMs)
        : DEFAULT_EXTERNAL_TASK_FEED_POLL_INTERVAL_MS;
  }

  getFilePath(): string {
    return resolveExternalTaskFeedReadPaths(this.options).filePath;
  }

  getStats(): ExternalTaskFeedReaderStats {
    return {
      readCount: this.readCount,
      parseCount: this.parseCount,
      cacheHitCount: this.cacheHitCount,
    };
  }

  getCachedSnapshot(): ExternalTaskFeedSnapshot {
    return this.cachedSnapshot;
  }

  /** 启动后台定时刷新（timer 调用 unref，避免测试或进程退出时挂起）。 */
  start(): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => {
      void this.refresh();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  /** 停止后台定时刷新并清理订阅者。 */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.listeners.clear();
  }

  /** 注册快照变化监听器，返回幂等取消订阅函数。 */
  subscribe(listener: (snapshot: ExternalTaskFeedSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 获取当前快照：首次调用自动执行一次磁盘加载，后续直接命中内存缓存（定时任务负责后台刷新）。
   */
  async getSnapshot(): Promise<ExternalTaskFeedSnapshot> {
    if (!this.hasLoaded) {
      return await this.refresh();
    }
    return this.cachedSnapshot;
  }

  /** 主动从磁盘刷新一次快照（并发调用自动合并为单次读取）。 */
  async refresh(): Promise<ExternalTaskFeedSnapshot> {
    if (this.inFlight) {
      return await this.inFlight;
    }
    const run = this.executeRefresh();
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    }
  }

  private resetToEmpty(): ExternalTaskFeedSnapshot {
    const hadData = this.cachedSnapshot.items.length > 0 || this.lastFingerprint !== null;
    this.cachedSnapshot = EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT;
    this.lastFingerprint = null;
    this.lastStatKey = null;
    this.lastRawText = null;
    this.hasLoaded = true;
    if (hadData) {
      this.notifyListeners(this.cachedSnapshot);
    }
    return this.cachedSnapshot;
  }

  private notifyListeners(snapshot: ExternalTaskFeedSnapshot): void {
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // 隔离单个订阅者回调异常
      }
    }
  }

  private async executeRefresh(): Promise<ExternalTaskFeedSnapshot> {
    let fh: fs.FileHandle | null = null;
    try {
      const paths = resolveExternalTaskFeedReadPaths(this.options);
      const segments = [...paths.dirChain, paths.filePath];

      // 逐段 lstat，拒绝目录链或目标文件为符号链接（仅检受管路径段，避免误伤系统祖先软链）
      const preStats: Stats[] = [];
      for (let i = 0; i < segments.length; i += 1) {
        const st = await fs.lstat(segments[i]!);
        if (st.isSymbolicLink()) {
          return this.resetToEmpty();
        }
        if (i < segments.length - 1) {
          if (!st.isDirectory()) return this.resetToEmpty();
        } else if (!st.isFile() || st.size <= 0 || st.size > MAX_EXTERNAL_TASK_FEED_BYTES) {
          return this.resetToEmpty();
        }
        preStats.push(st);
      }

      const preFileStat = preStats[preStats.length - 1]!;

      // 一级缓存命中：stat（dev/ino/size/mtimeMs）完全一致且已有合法快照，跳过磁盘读与解析
      if (this.hasLoaded && this.lastRawText !== null && sameStatKey(this.lastStatKey, preFileStat)) {
        this.cacheHitCount += 1;
        return this.cachedSnapshot;
      }

      const realAnchor = await fs.realpath(paths.anchorDir);
      const expectedRealFilePath = path.join(realAnchor, paths.relativeFromAnchor);

      fh = await fs.open(paths.filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
      const fhStat = await fh.stat();
      if (
        !fhStat.isFile() ||
        fhStat.size <= 0 ||
        fhStat.size > MAX_EXTERNAL_TASK_FEED_BYTES ||
        fhStat.dev !== preFileStat.dev ||
        fhStat.ino !== preFileStat.ino
      ) {
        return this.resetToEmpty();
      }

      // 打开后复验每段非 symlink 与 (dev, ino) 一致，防止父目录替换 TOCTOU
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
          return this.resetToEmpty();
        }
      }
      if ((await fs.realpath(paths.filePath)) !== expectedRealFilePath) {
        return this.resetToEmpty();
      }

      const rawText = await fh.readFile({ encoding: "utf8" });
      this.readCount += 1;

      const nextStatKey: CachedFileStatKey = {
        dev: fhStat.dev,
        ino: fhStat.ino,
        size: fhStat.size,
        mtimeMs: fhStat.mtimeMs,
      };

      // 二级缓存命中：文件被触碰或等价重写但原始文本未变，跳过 JSON.parse 与 Zod 校验
      if (this.hasLoaded && this.lastRawText !== null && rawText === this.lastRawText) {
        this.lastStatKey = nextStatKey;
        this.cacheHitCount += 1;
        return this.cachedSnapshot;
      }

      this.parseCount += 1;
      const parsedJson = JSON.parse(rawText) as unknown;
      const validated = parseExternalTaskFeed(parsedJson);
      if (!validated.ok) {
        this.options.onWarn?.(
          `[paseo-multi-repo:external-task-feed] 外部任务源校验失败，已降级为空列表: ${validated.error}`,
        );
        return this.resetToEmpty();
      }

      const nextSnapshot: ExternalTaskFeedSnapshot = {
        source: validated.data.source,
        generatedAt: validated.data.generatedAt,
        truncated: validated.data.truncated,
        items: [...validated.data.items],
      };
      const nextFingerprint = computeExternalTaskFeedFingerprint(validated.data);
      const changed = nextFingerprint !== this.lastFingerprint;

      this.cachedSnapshot = nextSnapshot;
      this.lastFingerprint = nextFingerprint;
      this.lastStatKey = nextStatKey;
      this.lastRawText = rawText;
      this.hasLoaded = true;

      if (changed) {
        this.notifyListeners(nextSnapshot);
      }
      return nextSnapshot;
    } catch {
      // 文件不存在、权限受限或 JSON 损坏一律 fail-open 返回空列表
      return this.resetToEmpty();
    } finally {
      if (fh) {
        await fh.close().catch(() => {});
      }
    }
  }
}
