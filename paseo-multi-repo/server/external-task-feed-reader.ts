import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  computeExternalTaskFeedFingerprint,
  EXTERNAL_TASK_SOURCE_REGEX,
  parseExternalTaskFeed,
  type ExternalTaskFeedItem,
  type ExternalTaskFeedV1,
} from "../shared/external-task-feed-contract";
import { expandHomeDir } from "./git-exec";
import {
  readSafeRegularFile,
  type SafeFileStatSnapshot,
} from "./safe-atomic-mailbox";

/** 外部任务源单文件体积安全上限（1 MiB），防止异常大文件拖慢侧栏。 */
export const MAX_EXTERNAL_TASK_FEED_BYTES = 1_048_576;

/** 默认定时轮询间隔（30 秒）。 */
export const DEFAULT_EXTERNAL_TASK_FEED_POLL_INTERVAL_MS = 30_000;

/** 环境变量直接覆盖外部任务源目录（优先于 PASEO_EXTERNAL_TASK_FEED_HOME / PASEO_HOME）。 */
export const EXTERNAL_TASK_FEED_DIR_ENV = "PASEO_EXTERNAL_TASK_FEED_DIR";

/** 测试环境隔离变量（覆盖 Paseo 根目录，避免单测误读真实 ~/.paseo）。 */
export const EXTERNAL_TASK_FEED_HOME_ENV = "PASEO_EXTERNAL_TASK_FEED_HOME";

export interface ExternalTaskFeedPathOptions {
  /** 可显式覆盖 Paseo 根目录，优先于环境变量（单测隔离用）。 */
  readonly paseoHome?: string;
  /** 可显式覆盖 external-task-feed 目录（单测隔离用）。 */
  readonly feedDir?: string;
}

export interface ExternalTaskFeedSourceSummary {
  readonly source: string;
  readonly displayName?: string;
  readonly generatedAt: string;
  readonly truncated: boolean;
  readonly itemCount: number;
}

export type ExternalTaskFeedSnapshotItem = ExternalTaskFeedItem & {
  readonly source?: string;
  readonly sourceDisplayName?: string;
};

export interface ExternalTaskFeedSnapshot {
  readonly source: string;
  readonly generatedAt: string | null;
  readonly truncated: boolean;
  readonly feeds: ExternalTaskFeedSourceSummary[];
  items: ExternalTaskFeedSnapshotItem[];
}

export const EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT: ExternalTaskFeedSnapshot = {
  source: "",
  generatedAt: null,
  truncated: false,
  feeds: [],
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

interface CachedSourceEntry {
  readonly stat: SafeFileStatSnapshot;
  readonly rawText: string;
  readonly feed: ExternalTaskFeedV1;
  readonly fingerprint: string;
}

interface ResolvedFeedReadPaths {
  readonly dirChain: readonly string[];
  readonly feedDir: string;
  readonly anchorDir: string;
}

/**
 * 解析外部任务源读取目录：
 * 优先级：显式 `feedDir` → `PASEO_EXTERNAL_TASK_FEED_DIR` → 显式 `paseoHome` → `PASEO_EXTERNAL_TASK_FEED_HOME` → `PASEO_HOME` → `~/.paseo`。
 */
export function resolveExternalTaskFeedReadPaths(
  options: ExternalTaskFeedPathOptions = {},
): ResolvedFeedReadPaths {
  const explicitFeedDir = options.feedDir?.trim() || process.env[EXTERNAL_TASK_FEED_DIR_ENV]?.trim();
  if (explicitFeedDir) {
    const feedDir = path.resolve(expandHomeDir(explicitFeedDir));
    const parentDir = path.dirname(feedDir);
    const dirChain = parentDir && parentDir !== feedDir ? [parentDir, feedDir] : [feedDir];
    return {
      dirChain,
      feedDir,
      anchorDir: feedDir,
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
    anchorDir: resolvedHome,
  };
}

function sameStatKey(
  a: SafeFileStatSnapshot | undefined,
  b: { readonly dev: number; readonly ino: number; readonly size: number; readonly mtimeMs: number },
): boolean {
  if (!a) return false;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs
  );
}

/**
 * 多源外部任务流服务端读取器：
 * - 扫描 `${PASEO_HOME:-~/.paseo}/plugin-data/external-task-feed/`（或 `PASEO_EXTERNAL_TASK_FEED_DIR`）下全部合法单段 `<sourceId>.json` 文件；
 * - 逐段 `lstat` 拒绝符号链接 + `O_RDONLY | O_NOFOLLOW` + 1 MiB 上限 + `(dev, ino)` / `realpath` 防 TOCTOU；
 * - 按 `source` 确定性排序合并，返回多源 `feeds` 摘要与带 `source` / `sourceDisplayName` 的 items；
 * - 按文件级 stat + rawText 双级缓存跳过重复解析，异常源 fail-open 隔离不影响其余合法源。
 */
export class ExternalTaskFeedReader {
  private readonly options: ExternalTaskFeedReaderOptions;
  private readonly pollIntervalMs: number;
  private cachedSnapshot: ExternalTaskFeedSnapshot = EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT;
  private lastCombinedFingerprint: string | null = null;
  private readonly fileCache = new Map<string, CachedSourceEntry>();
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

  getFeedDir(): string {
    return resolveExternalTaskFeedReadPaths(this.options).feedDir;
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

  start(): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => {
      void this.refresh();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.listeners.clear();
  }

  subscribe(listener: (snapshot: ExternalTaskFeedSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getSnapshot(): Promise<ExternalTaskFeedSnapshot> {
    if (!this.hasLoaded) {
      return await this.refresh();
    }
    return this.cachedSnapshot;
  }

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
    const hadData =
      this.cachedSnapshot.items.length > 0 ||
      this.cachedSnapshot.feeds.length > 0 ||
      this.lastCombinedFingerprint !== null;
    this.cachedSnapshot = EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT;
    this.lastCombinedFingerprint = null;
    this.fileCache.clear();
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
    try {
      const paths = resolveExternalTaskFeedReadPaths(this.options);

      // 逐段校验目录链非 symlink 且为目录
      for (const seg of paths.dirChain) {
        const st = await fs.lstat(seg);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          return this.resetToEmpty();
        }
      }

      const entries = await fs.readdir(paths.feedDir);
      const candidateFiles = entries
        .filter((name) => {
          if (!name.endsWith(".json") || name.startsWith(".")) return false;
          const sourceId = name.slice(0, -".json".length);
          return EXTERNAL_TASK_SOURCE_REGEX.test(sourceId);
        })
        .sort();

      if (candidateFiles.length === 0) {
        return this.resetToEmpty();
      }

      const presentSet = new Set(candidateFiles);
      for (const cachedKey of Array.from(this.fileCache.keys())) {
        if (!presentSet.has(cachedKey)) {
          this.fileCache.delete(cachedKey);
        }
      }

      const loadedFeeds: Array<{ readonly feed: ExternalTaskFeedV1; readonly fingerprint: string }> = [];

      for (const fileName of candidateFiles) {
        const expectedSourceId = fileName.slice(0, -".json".length);
        const filePath = path.join(paths.feedDir, fileName);

        let preStat;
        try {
          preStat = await fs.lstat(filePath);
        } catch {
          this.fileCache.delete(fileName);
          continue;
        }
        if (
          preStat.isSymbolicLink() ||
          !preStat.isFile() ||
          preStat.size <= 0 ||
          preStat.size > MAX_EXTERNAL_TASK_FEED_BYTES
        ) {
          this.fileCache.delete(fileName);
          continue;
        }

        const existingCache = this.fileCache.get(fileName);
        if (existingCache && sameStatKey(existingCache.stat, preStat)) {
          this.cacheHitCount += 1;
          loadedFeeds.push({
            feed: existingCache.feed,
            fingerprint: existingCache.fingerprint,
          });
          continue;
        }

        const readRes = await readSafeRegularFile({
          dirChain: paths.dirChain,
          filePath,
          anchorDir: paths.anchorDir,
          maxBytes: MAX_EXTERNAL_TASK_FEED_BYTES,
        });
        if (!readRes.ok || readRes.stat.size <= 0) {
          this.fileCache.delete(fileName);
          continue;
        }

        this.readCount += 1;

        if (existingCache && existingCache.rawText === readRes.text) {
          this.cacheHitCount += 1;
          this.fileCache.set(fileName, {
            ...existingCache,
            stat: readRes.stat,
          });
          loadedFeeds.push({
            feed: existingCache.feed,
            fingerprint: existingCache.fingerprint,
          });
          continue;
        }

        this.parseCount += 1;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(readRes.text);
        } catch {
          this.fileCache.delete(fileName);
          continue;
        }

        const validated = parseExternalTaskFeed(parsedJson);
        if (!validated.ok) {
          this.options.onWarn?.(
            `[paseo-multi-repo:external-task-feed] 外部任务源 ${fileName} 校验失败，已跳过: ${validated.error}`,
          );
          this.fileCache.delete(fileName);
          continue;
        }

        if (validated.data.source !== expectedSourceId) {
          this.options.onWarn?.(
            `[paseo-multi-repo:external-task-feed] 外部任务源 ${fileName} 的 source="${validated.data.source}" 与文件名不匹配，已跳过`,
          );
          this.fileCache.delete(fileName);
          continue;
        }

        const fingerprint = computeExternalTaskFeedFingerprint(validated.data);
        this.fileCache.set(fileName, {
          stat: readRes.stat,
          rawText: readRes.text,
          feed: validated.data,
          fingerprint,
        });
        loadedFeeds.push({
          feed: validated.data,
          fingerprint,
        });
      }

      if (loadedFeeds.length === 0) {
        return this.resetToEmpty();
      }

      loadedFeeds.sort((a, b) => a.feed.source.localeCompare(b.feed.source));

      const feeds: ExternalTaskFeedSourceSummary[] = [];
      const items: ExternalTaskFeedSnapshotItem[] = [];
      let latestGeneratedAt: string | null = null;
      let latestGeneratedAtMs = -1;
      let truncated = false;

      for (const entry of loadedFeeds) {
        const { feed } = entry;
        feeds.push({
          source: feed.source,
          ...(feed.displayName ? { displayName: feed.displayName } : {}),
          generatedAt: feed.generatedAt,
          truncated: feed.truncated,
          itemCount: feed.items.length,
        });
        if (feed.truncated) {
          truncated = true;
        }
        const ts = Date.parse(feed.generatedAt);
        if (Number.isFinite(ts) && ts >= latestGeneratedAtMs) {
          latestGeneratedAtMs = ts;
          latestGeneratedAt = feed.generatedAt;
        }
        for (const item of feed.items) {
          items.push({
            ...item,
            source: feed.source,
            ...(feed.displayName ? { sourceDisplayName: feed.displayName } : {}),
          });
        }
      }

      const nextSnapshot: ExternalTaskFeedSnapshot = {
        source: loadedFeeds.length === 1 ? loadedFeeds[0]!.feed.source : "multi",
        generatedAt: latestGeneratedAt,
        truncated,
        feeds,
        items,
      };
      const combinedFingerprint = JSON.stringify(loadedFeeds.map((entry) => entry.fingerprint));
      const changed = combinedFingerprint !== this.lastCombinedFingerprint;

      this.cachedSnapshot = nextSnapshot;
      this.lastCombinedFingerprint = combinedFingerprint;
      this.hasLoaded = true;

      if (changed) {
        this.notifyListeners(nextSnapshot);
      }
      return nextSnapshot;
    } catch {
      return this.resetToEmpty();
    }
  }
}
