import { type Stats, constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { MelosWatchBindingsOutput } from "../shared/rpc";

/** 读取 melos-watch-state.json 的最大允许字节数（2 MiB），防止超大异常文件阻塞侧栏。 */
export const MAX_MELOS_WATCH_STATE_BYTES = 2 * 1024 * 1024;

/** 严格 Melos 单号格式（纯单号整串校验，绝不透出路径或任意文本）。 */
const SAFE_MELOS_ISSUE_EXACT_RE = /^[A-Z][A-Z0-9]{1,15}-\d{1,8}$/i;

export interface LoadMelosWatchBindingsOptions {
  /** 可覆盖 Paseo 根目录，便于单测完全隔离 ~/.paseo。 */
  readonly paseoHome?: string;
}

const EMPTY_BINDINGS: MelosWatchBindingsOutput = {
  byWorkspaceId: {},
  byAgentId: {},
};

function resolveWatchStatePaseoHome(options?: LoadMelosWatchBindingsOptions): string {
  const candidates = [
    options?.paseoHome,
    process.env.PASEO_MELOS_WATCH_STATE_HOME,
    process.env.PASEO_HOME,
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return join(homedir(), ".paseo");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeSafeIssueIdentifier(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_MELOS_ISSUE_EXACT_RE.test(trimmed)) return null;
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
  // seen_at 相等时按 seenKey 字典序做确定性择优，避免依赖 JSON 键顺序
  return next.seenKey > current.seenKey ? next : current;
}

/**
 * 轻量只读投影 `<paseoHome>/plugin-data/smartspace-bridge/melos-watch-state.json`：
 * - 逐段 lstat（含 baseHome 自身）拒绝 symlink，配合 O_NOFOLLOW 打开、读前校验大小 <= 2MB 及打开前后 (dev, ino) / realpath 一致性；
 * - 仅提取通过安全正则校验的大写 Melos 单号映射（workspaceId / agentId -> identifier）；
 * - 严禁修改外部文件、严禁透出 issue_file / ws / title / PII；
 * - 文件缺失、权限异常、符号链接、超限或 JSON 畸形一律 fail-open 静默返回空映射。
 */
export async function loadMelosWatchBindings(
  options?: LoadMelosWatchBindingsOptions,
): Promise<MelosWatchBindingsOutput> {
  try {
    const baseHome = resolve(resolveWatchStatePaseoHome(options));
    const segments = [
      baseHome,
      join(baseHome, "plugin-data"),
      join(baseHome, "plugin-data", "smartspace-bridge"),
      join(baseHome, "plugin-data", "smartspace-bridge", "melos-watch-state.json"),
    ] as const;

    // 逐段检查（含 baseHome 自身），拒绝任何目录段或目标文件为符号链接，仅检这 4 段避免误伤系统祖先软链（如 macOS /var -> /private/var）
    const preStats: Stats[] = [];
    for (let i = 0; i < segments.length; i += 1) {
      const st = await lstat(segments[i]!);
      if (st.isSymbolicLink()) {
        return EMPTY_BINDINGS;
      }
      if (i < segments.length - 1) {
        if (!st.isDirectory()) return EMPTY_BINDINGS;
      } else if (!st.isFile() || st.size <= 0 || st.size > MAX_MELOS_WATCH_STATE_BYTES) {
        return EMPTY_BINDINGS;
      }
      preStats.push(st);
    }

    const preFileStat = preStats[preStats.length - 1]!;
    const realBaseHome = await realpath(baseHome);
    const filePath = segments[segments.length - 1]!;
    const expectedRealFilePath = join(
      realBaseHome,
      "plugin-data",
      "smartspace-bridge",
      "melos-watch-state.json",
    );
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const fh = await open(filePath, openFlags);
    let rawText: string;
    try {
      const fhStat = await fh.stat();
      if (
        !fhStat.isFile() ||
        fhStat.size <= 0 ||
        fhStat.size > MAX_MELOS_WATCH_STATE_BYTES ||
        fhStat.dev !== preFileStat.dev ||
        fhStat.ino !== preFileStat.ino
      ) {
        return EMPTY_BINDINGS;
      }

      // 打开后复检各段非 symlink 且 (dev, ino) 与打开前一致，并核验 realpath 归属，防父目录替换 TOCTOU
      for (let i = 0; i < segments.length; i += 1) {
        const postStat = await lstat(segments[i]!);
        const preStat = preStats[i]!;
        const validType =
          i < segments.length - 1 ? postStat.isDirectory() : postStat.isFile();
        if (
          postStat.isSymbolicLink() ||
          !validType ||
          postStat.dev !== preStat.dev ||
          postStat.ino !== preStat.ino
        ) {
          return EMPTY_BINDINGS;
        }
      }
      if ((await realpath(filePath)) !== expectedRealFilePath) {
        return EMPTY_BINDINGS;
      }

      rawText = await fh.readFile({ encoding: "utf8" });
    } finally {
      await fh.close();
    }

    const parsed = JSON.parse(rawText) as unknown;
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.seen)) {
      return EMPTY_BINDINGS;
    }

    const bestByWorkspace = new Map<string, CandidateBinding>();
    const bestByAgent = new Map<string, CandidateBinding>();

    const seenKeys = Object.keys(parsed.seen).sort();
    for (const seenKey of seenKeys) {
      const entry = parsed.seen[seenKey];
      if (!isPlainRecord(entry)) continue;
      const identifier = normalizeSafeIssueIdentifier(entry.identifier);
      if (!identifier) continue;

      const candidate: CandidateBinding = {
        identifier,
        seenAtMs: parseSeenAtMs(entry.seen_at),
        seenKey,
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
