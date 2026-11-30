import { isSafePathSegment, type CreateRepoSpec } from "../../shared/schema";

/**
 * 提取本地路径末级目录名（兼容 `/` 与 `\`）。
 */
export function basenameOfPath(targetPath: string): string {
  const normalized = targetPath.trim().replace(/[\\/]+$/, "");
  if (!normalized) return "";
  const idx = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * 将自由文本（标题或仓库目录名）规整为合法路径安全片段（`SafeSlugSchema` / `SafeAliasSchema`）。
 */
export function toSafeSegment(raw: string, fallback = "multi-ws"): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[._-]+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);

  if (isSafePathSegment(cleaned)) {
    return cleaned;
  }
  return fallback;
}

/**
 * 根据工作区标题生成默认目录 slug（纯中文等无 ASCII 字符场景安全回退 `"multi-ws"`）。
 */
export function slugifyTitle(title: string): string {
  return toSafeSegment(title, "multi-ws");
}

/**
 * 为待加入的仓库生成唯一子仓别名（大小写不敏感去重，冲突时自动追加 `-2`、`-3`）。
 */
export function suggestUniqueAlias(rawName: string, usedAliases: readonly string[]): string {
  const usedLower = new Set(
    Array.from(usedAliases, (alias) => alias.trim().toLowerCase()).filter(Boolean),
  );

  const base = toSafeSegment(rawName, "repo");
  if (!usedLower.has(base.toLowerCase())) {
    return base;
  }

  for (let index = 2; index < 1000; index++) {
    const suffix = `-${index}`;
    const trimmedBase = base.slice(0, Math.max(1, 64 - suffix.length)).replace(/-+$/, "") || "repo";
    const candidate = `${trimmedBase}${suffix}`;
    if (isSafePathSegment(candidate) && !usedLower.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${base.slice(0, 56)}-${Date.now().toString(36).slice(-6)}`;
}

/**
 * 拼接聚合工作区预览路径（仅用于 UI 展示）。
 */
export function formatWorkspacePreviewPath(baseDir: string, slug: string): string {
  const cleanBase = baseDir.trim().replace(/[\\/]+$/, "") || "~/.paseo/multi-workspaces";
  const cleanSlug = slug.trim() || "[slug]";
  return `${cleanBase}/${cleanSlug}`;
}

export type WorkspaceCreateMode = "single" | "multi";

/**
 * 构造「单仓库」模式调用 Paseo 原生 `workspaces.create` 的标准化入参（单仓视为工作区特例，直接建标准 worktree）。
 */
export function buildSingleRepoWorkspaceCreateInput({
  title,
  slug,
  repoRoot,
  projectId,
  baseBranch,
  branch,
}: {
  readonly title: string;
  readonly slug: string;
  readonly repoRoot: string;
  readonly projectId: string;
  readonly baseBranch: string;
  readonly branch: string;
}) {
  const trimmedSlug = slug.trim();
  return {
    title: title.trim(),
    source: {
      kind: "worktree" as const,
      cwd: repoRoot,
      projectId,
      action: "branch-off" as const,
      baseBranch: baseBranch.trim(),
      branchName: branch.trim(),
      ...(trimmedSlug ? { worktreeSlug: trimmedSlug } : {}),
    },
  };
}

/**
 * 构造「多仓库」模式调用 `createWorkspaceRpc` 的标准化入参。
 */
export function buildMultiRepoWorkspaceCreateInput({
  title,
  slug,
  selectedSetId,
  repos,
}: {
  readonly title: string;
  readonly slug: string;
  readonly selectedSetId?: string;
  readonly repos: readonly CreateRepoSpec[];
}) {
  return {
    title: title.trim(),
    slug: slug.trim(),
    ...(selectedSetId ? { setId: selectedSetId } : {}),
    repos: [...repos],
  };
}
