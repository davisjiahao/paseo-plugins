import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExternalWatchBindingsOutput } from "../shared/rpc";
import { expandHomeDir } from "./git-exec";
import {
  isSafeSingleSegmentId,
  readSafeRegularFile,
} from "./safe-atomic-mailbox";

/** 环境变量覆盖外部任务值守绑定目录（优先于 PASEO_HOME）。 */
export const EXTERNAL_WATCH_STATE_ENV_VAR = "PASEO_EXTERNAL_WATCH_STATE_DIR" as const;

/** 单文件最大允许字节数（2 MiB），防止超大异常文件阻塞侧栏。 */
export const MAX_EXTERNAL_WATCH_STATE_BYTES = 2 * 1024 * 1024;

/** 严格外部工单单号格式（纯单号整串校验，绝不透出路径或任意文本）。 */
const SAFE_EXTERNAL_ISSUE_EXACT_RE = /^[A-Z][A-Z0-9]{1,15}-\d{1,8}$/i;

export interface LoadExternalWatchBindingsOptions {
  /** 可显式覆盖外部值守绑定目录（单测隔离用，优先于环境变量）。 */
  readonly watchStateDir?: string;
  /** 可覆盖 Paseo 根目录（单测隔离用）。 */
  readonly paseoHome?: string;
}

const EMPTY_BINDINGS: ExternalWatchBindingsOutput = {
  byWorkspaceId: {},
  byAgentId: {},
};

interface ResolvedWatchStateDir {
  readonly dirChain: readonly string[];
  readonly watchDir: string;
  readonly anchorDir: string;
}

/**
 * 解析外部任务值守绑定目录：
 * 优先级：显式 `watchStateDir` → `PASEO_EXTERNAL_WATCH_STATE_DIR` → 显式 `paseoHome` → `PASEO_HOME` → `~/.paseo`。
 * 默认目录：`${PASEO_HOME:-~/.paseo}/plugin-data/external-task-watch`。
 */
export function resolveExternalWatchStateDir(
  options?: LoadExternalWatchBindingsOptions,
): ResolvedWatchStateDir {
  const explicitDir = options?.watchStateDir?.trim() || process.env[EXTERNAL_WATCH_STATE_ENV_VAR]?.trim();
  if (explicitDir) {
    const watchDir = path.resolve(expandHomeDir(explicitDir));
    const parentDir = path.dirname(watchDir);
    const dirChain = parentDir && parentDir !== watchDir ? [parentDir, watchDir] : [watchDir];
    return { dirChain, watchDir, anchorDir: watchDir };
  }

  const rawHome = options?.paseoHome?.trim() || process.env.PASEO_HOME?.trim();
  const baseHome = rawHome ? path.resolve(expandHomeDir(rawHome)) : path.join(os.homedir(), ".paseo");
  const pluginDataDir = path.join(baseHome, "plugin-data");
  const watchDir = path.join(pluginDataDir, "external-task-watch");
  return {
    dirChain: [baseHome, pluginDataDir, watchDir],
    watchDir,
    anchorDir: baseHome,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeSafeIssueIdentifier(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_EXTERNAL_ISSUE_EXACT_RE.test(trimmed)) return null;
  return trimmed.toUpperCase();
}

function parseSeenAtMs(raw: unknown): number {
  if (typeof raw !== "string" || !raw.trim()) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

interface CandidateBinding {
  readonly identifier: string;
  readonly seenAtMs: number;
  readonly seenKey: string;
}

function pickBetterCandidate(
  current: CandidateBinding | undefined,
  next: CandidateBinding,
): CandidateBinding {
  if (!current) return next;
  if (next.seenAtMs !== current.seenAtMs) {
    return next.seenAtMs > current.seenAtMs ? next : current;
  }
  return next.seenKey > current.seenKey ? next : current;
}

/**
 * 轻量只读投影 `${PASEO_HOME:-~/.paseo}/plugin-data/external-task-watch/*.json`：
 * - 扫描目录下全部合法单段 `<sourceId>.json` 文件并安全合并；
 * - 逐段 `lstat` 拒绝符号链接，配合 `O_RDONLY | O_NOFOLLOW`、2 MiB 体积上限及 `(dev, ino)` / `realpath` 复验；
 * - 仅提取通过安全正则校验的大写工单单号映射（`workspaceId` / `agentId` -> `identifier`）；
 * - 严禁透出本地路径、标题或 PII；缺失、损坏、超限或符号链接一律 fail-open 返回空映射。
 */
export async function loadExternalWatchBindings(
  options?: LoadExternalWatchBindingsOptions,
): Promise<ExternalWatchBindingsOutput> {
  try {
    const resolved = resolveExternalWatchStateDir(options);

    // 校验目录链均非符号链接且为目录
    for (const seg of resolved.dirChain) {
      const st = await fs.lstat(seg);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return EMPTY_BINDINGS;
      }
    }

    const entries = await fs.readdir(resolved.watchDir);
    const jsonFiles = entries
      .filter((name) => {
        if (!name.endsWith(".json") || name.startsWith(".")) return false;
        const base = name.slice(0, -".json".length);
        return isSafeSingleSegmentId(base);
      })
      .sort();

    if (jsonFiles.length === 0) {
      return EMPTY_BINDINGS;
    }

    const bestByWorkspace = new Map<string, CandidateBinding>();
    const bestByAgent = new Map<string, CandidateBinding>();

    for (const fileName of jsonFiles) {
      const filePath = path.join(resolved.watchDir, fileName);
      const readRes = await readSafeRegularFile({
        dirChain: resolved.dirChain,
        filePath,
        anchorDir: resolved.anchorDir,
        maxBytes: MAX_EXTERNAL_WATCH_STATE_BYTES,
      });
      if (!readRes.ok || readRes.stat.size <= 0) {
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(readRes.text);
      } catch {
        continue;
      }
      if (!isPlainRecord(parsed) || !isPlainRecord(parsed.seen)) {
        continue;
      }

      const seenKeys = Object.keys(parsed.seen).sort();
      for (const seenKey of seenKeys) {
        const entry = parsed.seen[seenKey];
        if (!isPlainRecord(entry)) continue;
        const identifier = normalizeSafeIssueIdentifier(entry.identifier);
        if (!identifier) continue;

        const candidate: CandidateBinding = {
          identifier,
          seenAtMs: parseSeenAtMs(entry.seen_at),
          seenKey: `${fileName}:${seenKey}`,
        };

        const wsId =
          typeof entry.paseo_workspace_id === "string" ? entry.paseo_workspace_id.trim() : "";
        if (wsId) {
          bestByWorkspace.set(wsId, pickBetterCandidate(bestByWorkspace.get(wsId), candidate));
        }

        const agentId =
          typeof entry.paseo_agent_id === "string" ? entry.paseo_agent_id.trim() : "";
        if (agentId) {
          bestByAgent.set(agentId, pickBetterCandidate(bestByAgent.get(agentId), candidate));
        }
      }
    }

    const byWorkspaceId: Record<string, string> = {};
    for (const [wsId, best] of bestByWorkspace.entries()) {
      byWorkspaceId[wsId] = best.identifier;
    }

    const byAgentId: Record<string, string> = {};
    for (const [agentId, best] of bestByAgent.entries()) {
      byAgentId[agentId] = best.identifier;
    }

    return { byWorkspaceId, byAgentId };
  } catch {
    return EMPTY_BINDINGS;
  }
}
