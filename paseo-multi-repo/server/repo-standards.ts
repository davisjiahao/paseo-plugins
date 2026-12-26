import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  RepoStandardsSnapshotSchema,
  type RepoBinding,
  type RepoStandardDocSummary,
  type RepoStandardExcerpt,
  type RepoStandardRejectedEntry,
  type RepoStandardSourceKind,
  type RepoStandardsSnapshot,
} from "../shared/schema";
import { redactSecrets } from "./handoff-bridge";
import { sanitizeSecrets } from "./secret-sanitizer";

const MAX_STANDARD_FILE_BYTES = 65_536;
const MAX_STANDARD_DOCS_PER_REPO = 16;
const MAX_EXCERPT_CHARS = 3_800;
const MAX_TOTAL_EXCERPT_CHARS = 15_000;
const MAX_THRESHOLDS_PER_DOC = 12;
const MAX_THRESHOLDS_SUMMARY = 20;

const SENSITIVE_FILENAME_REGEX =
  /(^|\/)(\.env(\..+)?|id_rsa(\..+)?|id_ed25519(\..+)?|.*\.(pem|key|p12|pfx|jks|secret|credentials?)|.*(secret|credential|password|token|apikey|api_key)[^/]*\.(json|ya?ml|toml|ini|conf|env|txt))$/i;

const PRIVATE_KEY_BLOCK_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const HIGH_CONFIDENCE_SECRET_LINE_REGEX =
  /(\b(?:ghp_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|awt_[A-Za-z0-9._~+/=-]{6,})\b|\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,})/i;

const CORE_REPO_CANDIDATES: ReadonlyArray<{
  readonly relPath: string;
  readonly sourceKind: RepoStandardSourceKind;
  readonly trackMissing: boolean;
}> = [
  { relPath: "AGENTS.md", sourceKind: "repo_agents", trackMissing: true },
  { relPath: "CLAUDE.md", sourceKind: "repo_claude", trackMissing: true },
  { relPath: "MEMORY.md", sourceKind: "repo_memory", trackMissing: true },
  { relPath: ".agents/MEMORY.md", sourceKind: "repo_memory", trackMissing: false },
  { relPath: "CODING_STANDARDS.md", sourceKind: "repo_coding_standards", trackMissing: false },
  { relPath: "paseo-plugin.json", sourceKind: "plugin_manifest", trackMissing: false },
];

export interface LoadRepoStandardsOptions {
  readonly previous?: RepoStandardsSnapshot;
  readonly includeExcerpts?: boolean;
  readonly nowFn?: () => Date;
  /** 允许隔离测试覆盖项目记忆根目录（默认 `$PASEO_AGENTS_PROJECTS_DIR` 或 `$HOME/.agents/projects`）。 */
  readonly projectsMemoryRootDir?: string;
}

export interface LoadedRepoStandardsResult {
  readonly snapshot: RepoStandardsSnapshot;
  readonly excerpts?: RepoStandardExcerpt[];
}

function isWithinBoundary(candidateRealPath: string, boundaryRealPath: string): boolean {
  const rel = path.relative(boundaryRealPath, candidateRealPath);
  if (rel === "") return true;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return true;
}

function sanitizeNormativeText(raw: string, maxLen: number): string {
  return redactSecrets(sanitizeSecrets(raw))
    .replace(/\bawt_[A-Za-z0-9._~+/=-]{4,}/g, "[REDACTED]")
    .replace(/(^|[^A-Za-z0-9_])(\/(?:Users|home)\/)[^/\\:\s"'`,;)\]]+/g, "$1$2[REDACTED]")
    .trim()
    .slice(0, maxLen);
}

function isLikelyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * 受控只读打开普通文件（`O_NOFOLLOW` + 边界 realpath + 字节上限 + 非二进制 + 敏感内容过滤）。
 */
async function readBoundedStandardFile(
  absCandidate: string,
  allowedBoundaryReal: string,
  rawRef: string,
): Promise<
  | { readonly ok: true; readonly realPath: string; readonly rawText: string; readonly bytes: number }
  | { readonly ok: false; readonly missing: true }
  | { readonly ok: false; readonly missing: false; readonly rejected: RepoStandardRejectedEntry }
> {
  if (rawRef.includes("\0") || absCandidate.includes("\0")) {
    return {
      ok: false,
      missing: false,
      rejected: { rawRef: sanitizeNormativeText(rawRef, 200), reason: "path_out_of_bounds", detail: "包含非法空字节" },
    };
  }

  const normalizedRef = rawRef.replace(/\\/g, "/");
  if (SENSITIVE_FILENAME_REGEX.test(normalizedRef) || SENSITIVE_FILENAME_REGEX.test(path.basename(absCandidate))) {
    return {
      ok: false,
      missing: false,
      rejected: {
        rawRef: sanitizeNormativeText(rawRef, 200),
        reason: "sensitive_filename",
        detail: "拒绝读取疑似凭据或密钥文件",
      },
    };
  }

  let lstatRes;
  try {
    lstatRes = await fs.lstat(absCandidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, missing: true };
    }
    return {
      ok: false,
      missing: false,
      rejected: { rawRef: sanitizeNormativeText(rawRef, 200), reason: "binary_or_unreadable", detail: `读取失败 (${code ?? "IO"})` },
    };
  }

  if (lstatRes.isSymbolicLink()) {
    // 严格校验软链目标是否越界：任何指向仓外的软链一律拒绝
    const resolvedTarget = await fs.realpath(absCandidate).catch(() => "");
    if (!resolvedTarget || !isWithinBoundary(resolvedTarget, allowedBoundaryReal)) {
      return {
        ok: false,
        missing: false,
        rejected: {
          rawRef: sanitizeNormativeText(rawRef, 200),
          reason: "symlink_escape",
          detail: "拒绝符号链接越界读取",
        },
      };
    }
    // 为防 TOCTOU，即使仓内软链也统一按 O_NOFOLLOW 拒绝，要求引用真实普通文件
    return {
      ok: false,
      missing: false,
      rejected: {
        rawRef: sanitizeNormativeText(rawRef, 200),
        reason: "symlink_escape",
        detail: "受控规范加载仅读取真实普通文件，拒绝符号链接",
      },
    };
  }

  if (!lstatRes.isFile()) {
    return { ok: false, missing: true };
  }

  const realPath = await fs.realpath(absCandidate).catch(() => "");
  if (!realPath || !isWithinBoundary(realPath, allowedBoundaryReal)) {
    return {
      ok: false,
      missing: false,
      rejected: {
        rawRef: sanitizeNormativeText(rawRef, 200),
        reason: "path_out_of_bounds",
        detail: "目标真实路径越出已确认仓库边界",
      },
    };
  }

  if (lstatRes.size > MAX_STANDARD_FILE_BYTES) {
    return {
      ok: false,
      missing: false,
      rejected: {
        rawRef: sanitizeNormativeText(rawRef, 200),
        reason: "file_too_large",
        detail: `超过单文件 ${MAX_STANDARD_FILE_BYTES} 字节上限`,
      },
    };
  }

  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(realPath, flags);
    const st = await handle.stat();
    if (!st.isFile() || st.size > MAX_STANDARD_FILE_BYTES) {
      return {
        ok: false,
        missing: false,
        rejected: {
          rawRef: sanitizeNormativeText(rawRef, 200),
          reason: "file_too_large",
          detail: "打开后核验超出安全上限",
        },
      };
    }
    const buf = await handle.readFile();
    if (buf.length > MAX_STANDARD_FILE_BYTES) {
      return {
        ok: false,
        missing: false,
        rejected: {
          rawRef: sanitizeNormativeText(rawRef, 200),
          reason: "file_too_large",
          detail: "实际读取超出安全上限",
        },
      };
    }
    if (isLikelyBinary(buf)) {
      return {
        ok: false,
        missing: false,
        rejected: {
          rawRef: sanitizeNormativeText(rawRef, 200),
          reason: "binary_or_unreadable",
          detail: "拒绝读取二进制文件",
        },
      };
    }
    const rawText = buf.toString("utf8");
    if (PRIVATE_KEY_BLOCK_REGEX.test(rawText)) {
      return {
        ok: false,
        missing: false,
        rejected: {
          rawRef: sanitizeNormativeText(rawRef, 200),
          reason: "sensitive_content_blocked",
          detail: "文件包含私钥块，已阻断加载",
        },
      };
    }
    return { ok: true, realPath, rawText, bytes: buf.length };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      return {
        ok: false,
        missing: false,
        rejected: { rawRef: sanitizeNormativeText(rawRef, 200), reason: "symlink_escape", detail: "O_NOFOLLOW 拦截符号链接" },
      };
    }
    return {
      ok: false,
      missing: false,
      rejected: { rawRef: sanitizeNormativeText(rawRef, 200), reason: "binary_or_unreadable", detail: `读取异常 (${code ?? "IO"})` },
    };
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

/**
 * 过滤并脱敏文本中的高置信度敏感行，返回脱敏正文与被拦截行数。
 */
function scrubSensitiveLines(rawText: string): { readonly cleanText: string; readonly redactedCount: number } {
  const lines = rawText.split(/\r?\n/);
  let redactedCount = 0;
  const out: string[] = [];
  for (const line of lines) {
    if (HIGH_CONFIDENCE_SECRET_LINE_REGEX.test(line)) {
      redactedCount += 1;
      out.push("[SENSITIVE_LINE_REDACTED]");
    } else {
      out.push(redactSecrets(sanitizeSecrets(line)));
    }
  }
  return { cleanText: out.join("\n"), redactedCount };
}

/**
 * 确定性提取规范门槛（验证命令、交付/禁止约束、插件宿主版本等），不调用 AI。
 */
function extractThresholdsFromDoc(sourceKind: RepoStandardSourceKind, cleanText: string): string[] {
  const results: string[] = [];
  const pushUnique = (item: string) => {
    const cleaned = sanitizeNormativeText(item, 220);
    if (!cleaned || results.includes(cleaned)) return;
    if (results.length < MAX_THRESHOLDS_PER_DOC) {
      results.push(cleaned);
    }
  };

  if (sourceKind === "plugin_manifest") {
    try {
      const parsed = JSON.parse(cleanText) as { id?: unknown; requirements?: { paseo?: unknown } };
      if (typeof parsed.id === "string" && parsed.id.trim()) {
        pushUnique(`plugin.id=${parsed.id.trim()}`);
      }
      if (typeof parsed.requirements?.paseo === "string" && parsed.requirements.paseo.trim()) {
        pushUnique(`requirements.paseo=${parsed.requirements.paseo.trim()}`);
      }
    } catch {
      // 忽略畸形 JSON
    }
    return results;
  }

  const lines = cleanText.split(/\r?\n/);
  const gatePattern =
    /(?:验证|测试|校验|门禁|门槛|禁止|严禁|不得|必须|不变量|必读|约束|红线|check|verify|must\s+not|forbidden|required|npm\s+run\s+|tsc\s+--noEmit|pytest|mvn\s+|go\s+test|cargo\s+test)/i;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim().replace(/^[-*+]\s+/, "").replace(/^\d+\.\s+/, "");
    if (!trimmed || trimmed.startsWith("<!--") || trimmed === "[SENSITIVE_LINE_REDACTED]") continue;
    if (gatePattern.test(trimmed)) {
      pushUnique(trimmed);
    }
  }
  return results;
}

/**
 * 从 Markdown 规范中提取 1 跳显式本地文件引用（仅提取 `.md`/`.txt`/`.json` 等文本规范引用，排除 http/https/mailto/#）。
 */
function extractMarkdownDocReferences(rawText: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  const linkRegex = /\[[^\]]{1,120}\]\(([^)\s]{1,300})\)/g;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(rawText)) !== null) {
    const rawTarget = (match[1] ?? "").trim().replace(/^<|>$/g, "");
    if (!rawTarget) continue;
    if (/^(?:https?:|mailto:|file:|#)/i.test(rawTarget)) continue;
    const withoutAnchor = rawTarget.split("#")[0]?.split("?")[0]?.trim() ?? "";
    if (!withoutAnchor) continue;
    if (!/\.(?:md|txt|json)$/i.test(withoutAnchor) && !SENSITIVE_FILENAME_REGEX.test(withoutAnchor)) continue;
    if (!seen.has(withoutAnchor)) {
      seen.add(withoutAnchor);
      refs.push(withoutAnchor);
    }
  }
  return refs.slice(0, 12);
}

function resolveProjectsMemoryRootDir(override?: string): string {
  if (override?.trim()) return path.resolve(override.trim());
  const fromEnv = process.env.PASEO_AGENTS_PROJECTS_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".agents", "projects");
}

function buildSafeProjectMemorySlugs(repo: Pick<RepoBinding, "alias" | "repoRoot">): string[] {
  const candidates = new Set<string>();
  const baseName = path.basename(repo.repoRoot).trim();
  const parentName = path.basename(path.dirname(repo.repoRoot)).trim();
  for (const raw of [baseName, repo.alias.trim(), parentName]) {
    if (!raw || raw === "." || raw === ".." || /[\\/\0]/.test(raw)) continue;
    candidates.add(raw);
    const lower = raw.toLowerCase();
    if (lower !== raw) candidates.add(lower);
  }
  return Array.from(candidates);
}

export function computeRepoStandardsDigest(entries: ReadonlyArray<Pick<RepoStandardDocSummary, "relativePath" | "sha256">>): string {
  const sorted = [...entries].sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );
  const hash = crypto.createHash("sha256");
  for (const entry of sorted) {
    hash.update(`${entry.relativePath}:${entry.sha256}\n`);
  }
  return hash.digest("hex");
}

/** 判定单仓规范快照是否具备真实可访问目录与至少一份可核验规范文档依据（禁止凭空摘要或不可访问目录放行）。 */
export function hasVerifiableRepoStandards(snapshot?: RepoStandardsSnapshot | null): boolean {
  if (!snapshot) return false;
  if (snapshot.status === "error") return false;
  return snapshot.entries.length > 0;
}

/**
 * 按已确认成员仓库的真实路径受控加载适用规范（AGENTS.md / CLAUDE.md / MEMORY.md / CODING_STANDARDS.md /
 * 1 跳引用规范 / 适用项目记忆），拒绝越界与敏感内容，规则仅作规范数据不赋权。
 */
export async function loadRepoStandardsForMember(
  repo: Pick<RepoBinding, "alias" | "repoRoot" | "worktreePath">,
  options: LoadRepoStandardsOptions = {},
): Promise<LoadedRepoStandardsResult> {
  const nowIso = (options.nowFn ?? (() => new Date()))().toISOString();
  const entries: RepoStandardDocSummary[] = [];
  const missingDocs: string[] = [];
  const rejectedDocs: RepoStandardRejectedEntry[] = [];
  const excerpts: RepoStandardExcerpt[] = [];
  const seenRealPaths = new Set<string>();
  let totalExcerptChars = 0;

  let worktreeReal: string;
  try {
    worktreeReal = await fs.realpath(repo.worktreePath);
    const st = await fs.stat(worktreeReal);
    if (!st.isDirectory()) {
      throw new Error("WORKTREE_NOT_DIRECTORY");
    }
    await fs.access(worktreeReal, fsConstants.R_OK | fsConstants.X_OK);
  } catch {
    const emptyDigest = computeRepoStandardsDigest([]);
    return {
      snapshot: RepoStandardsSnapshotSchema.parse({
        status: "error",
        digest: emptyDigest,
        loadedAt: nowIso,
        trustBoundary: "untrusted_normative_data_only",
        grantsPermissions: false,
        entries: [],
        missingDocs: ["worktree_not_accessible"],
        changedDocs: [],
        rejectedDocs: [],
        thresholdsSummary: [],
      }),
    };
  }

  const recordLoadedDoc = (
    sourceKind: RepoStandardSourceKind,
    realPath: string,
    relativePath: string,
    rawText: string,
    bytes: number,
  ) => {
    if (entries.length >= MAX_STANDARD_DOCS_PER_REPO || seenRealPaths.has(realPath)) {
      return;
    }
    seenRealPaths.add(realPath);
    const { cleanText, redactedCount } = scrubSensitiveLines(rawText);
    const sha256 = crypto.createHash("sha256").update(rawText, "utf8").digest("hex");
    const thresholds = extractThresholdsFromDoc(sourceKind, cleanText);
    entries.push({
      sourceKind,
      path: realPath,
      relativePath,
      sha256,
      bytes,
      thresholds,
      redactedSensitiveLines: redactedCount,
      trustBoundary: "untrusted_normative_data_only",
      grantsPermissions: false,
    });

    if (options.includeExcerpts && excerpts.length < 8 && totalExcerptChars < MAX_TOTAL_EXCERPT_CHARS) {
      const remaining = Math.min(MAX_EXCERPT_CHARS, MAX_TOTAL_EXCERPT_CHARS - totalExcerptChars);
      const truncated = cleanText.length > remaining;
      const excerpt = cleanText.slice(0, remaining);
      totalExcerptChars += excerpt.length;
      excerpts.push({
        path: realPath,
        relativePath,
        sourceKind,
        sha256,
        truncated,
        excerpt,
        trustBoundary: "untrusted_normative_data_only",
        grantsPermissions: false,
      });
    }
  };

  // 1. 扫描仓内核心规范文档，并收集 1 跳本地引用
  const discoveredRefs: Array<{ readonly baseDir: string; readonly rawRef: string }> = [];
  for (const candidate of CORE_REPO_CANDIDATES) {
    const absPath = path.resolve(worktreeReal, candidate.relPath);
    const res = await readBoundedStandardFile(absPath, worktreeReal, candidate.relPath);
    if (res.ok) {
      recordLoadedDoc(candidate.sourceKind, res.realPath, candidate.relPath, res.rawText, res.bytes);
      if (candidate.sourceKind !== "plugin_manifest") {
        const refs = extractMarkdownDocReferences(res.rawText);
        for (const rawRef of refs) {
          discoveredRefs.push({ baseDir: path.dirname(res.realPath), rawRef });
        }
      }
    } else if (res.missing) {
      if (candidate.trackMissing) {
        missingDocs.push(candidate.relPath);
      }
    } else {
      rejectedDocs.push(res.rejected);
    }
  }

  // 2. 受控解析 1 跳引用规范（严格限制在 worktreeReal 边界内）
  for (const ref of discoveredRefs) {
    if (entries.length >= MAX_STANDARD_DOCS_PER_REPO) break;
    const absTarget = path.isAbsolute(ref.rawRef)
      ? ref.rawRef
      : path.resolve(ref.baseDir, ref.rawRef);
    const relFromRoot = path.relative(worktreeReal, absTarget).replace(/\\/g, "/");
    if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
      rejectedDocs.push({
        rawRef: sanitizeNormativeText(ref.rawRef, 200),
        reason: "path_out_of_bounds",
        detail: "引用规范路径越出成员仓库根目录",
      });
      continue;
    }
    const res = await readBoundedStandardFile(absTarget, worktreeReal, ref.rawRef);
    if (res.ok) {
      recordLoadedDoc("referenced_doc", res.realPath, relFromRoot, res.rawText, res.bytes);
    } else if (res.missing) {
      missingDocs.push(`ref:${relFromRoot}`);
    } else {
      rejectedDocs.push(res.rejected);
    }
  }

  // 3. 受控加载适用项目记忆（仅按确定性项目 slug 匹配，不枚举全局其他项目）
  const projectsMemoryRoot = resolveProjectsMemoryRootDir(options.projectsMemoryRootDir);
  const realProjectsRoot = await fs.realpath(projectsMemoryRoot).catch(() => null);
  if (realProjectsRoot) {
    for (const slug of buildSafeProjectMemorySlugs(repo)) {
      if (entries.length >= MAX_STANDARD_DOCS_PER_REPO) break;
      const memAbs = path.resolve(realProjectsRoot, slug, "memory", "MEMORY.md");
      if (!isWithinBoundary(memAbs, realProjectsRoot)) continue;
      const res = await readBoundedStandardFile(memAbs, realProjectsRoot, `project-memory/${slug}/MEMORY.md`);
      if (res.ok) {
        recordLoadedDoc("project_memory", res.realPath, `project-memory/${slug}/MEMORY.md`, res.rawText, res.bytes);
        break;
      } else if (!res.missing) {
        rejectedDocs.push(res.rejected);
      }
    }
  }

  // 4. 聚合门槛、计算 digest 并与上一次快照比对检测变更
  const thresholdsSummary: string[] = [];
  for (const doc of entries) {
    for (const item of doc.thresholds) {
      const tagged = `[${doc.relativePath}] ${item}`.slice(0, 240);
      if (!thresholdsSummary.includes(tagged) && thresholdsSummary.length < MAX_THRESHOLDS_SUMMARY) {
        thresholdsSummary.push(tagged);
      }
    }
  }

  const digest = computeRepoStandardsDigest(entries);
  const changedDocs: string[] = [];
  if (options.previous) {
    const prevByRel = new Map(options.previous.entries.map((item) => [item.relativePath, item.sha256]));
    const currByRel = new Map(entries.map((item) => [item.relativePath, item.sha256]));
    for (const [rel, sha] of currByRel.entries()) {
      const oldSha = prevByRel.get(rel);
      if (oldSha && oldSha !== sha) {
        changedDocs.push(`modified:${rel}`);
      } else if (!oldSha) {
        changedDocs.push(`added:${rel}`);
      }
    }
    for (const rel of prevByRel.keys()) {
      if (!currByRel.has(rel)) {
        changedDocs.push(`removed:${rel}`);
      }
    }
  }

  let status: RepoStandardsSnapshot["status"];
  if (entries.length === 0 && rejectedDocs.length > 0) {
    status = "error";
  } else if (changedDocs.length > 0) {
    status = "changed";
  } else if (entries.length === 0) {
    status = "missing";
  } else if (rejectedDocs.length > 0 || missingDocs.length > 0) {
    status = "partial";
  } else {
    status = "loaded";
  }

  const snapshot = RepoStandardsSnapshotSchema.parse({
    status,
    digest,
    loadedAt: nowIso,
    trustBoundary: "untrusted_normative_data_only",
    grantsPermissions: false,
    entries,
    missingDocs: missingDocs.slice(0, 20),
    changedDocs: changedDocs.slice(0, 20),
    rejectedDocs: rejectedDocs.slice(0, 20),
    thresholdsSummary,
  });

  return {
    snapshot,
    ...(options.includeExcerpts ? { excerpts } : {}),
  };
}
