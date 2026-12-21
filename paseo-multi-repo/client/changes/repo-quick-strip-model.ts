import type { RepoBinding, RepoChangesItem, RepoSummary } from "../../shared/schema";
import { countRepoReviewStats } from "./diff-model";

/**
 * Phase 1：顶部切仓胶囊条的单个子仓视图项模型（纯 TS 零 RN 依赖，供单测直接导入）。
 */
export interface RepoQuickStripItem {
  readonly repoId: string;
  readonly alias: string;
  readonly branch: string;
  readonly changedFiles: number;
  readonly unreviewedCount: number;
  readonly staleCount: number;
  /** 存在未阅或已变更待重审文件时为 true，用于展示状态圆点。 */
  readonly hasUnreviewed: boolean;
  readonly focused: boolean;
}

/**
 * 构建顶部切仓胶囊条渲染数据。
 */
export function buildRepoStripItems(params: {
  readonly repos: readonly RepoBinding[];
  readonly repoChangesById?: ReadonlyMap<string, RepoChangesItem>;
  readonly summaryByRepoId?: ReadonlyMap<string, RepoSummary>;
  readonly reviewedHashes?: Readonly<Record<string, string>>;
  readonly focusedRepoId: string | null;
}): RepoQuickStripItem[] {
  const { repos, repoChangesById, summaryByRepoId, reviewedHashes = {}, focusedRepoId } = params;
  return repos.map((repo) => {
    const repoChanges = repoChangesById?.get(repo.id);
    const repoSummary = summaryByRepoId?.get(repo.id);
    const stats = repoChanges
      ? countRepoReviewStats(repoChanges, reviewedHashes)
      : { total: 0, reviewed: 0, unreviewed: 0, stale: 0 };
    const changedFiles =
      repoSummary?.changedFiles ??
      (repoChanges ? repoChanges.staged.length + repoChanges.unstaged.length : 0);
    return {
      repoId: repo.id,
      alias: repo.alias,
      branch: repoSummary?.branch ?? repoChanges?.branch ?? repo.branch,
      changedFiles,
      unreviewedCount: stats.unreviewed,
      staleCount: stats.stale,
      hasUnreviewed: stats.unreviewed > 0 || stats.stale > 0,
      focused: focusedRepoId === repo.id,
    };
  });
}

/**
 * 计算下一子仓 ID（支持循环切换；当前为空或不在列表时返回首仓 ID）。
 */
export function computeNextRepoId(
  repos: readonly Pick<RepoBinding, "id">[],
  currentFocusedId: string | null | undefined,
): string | null {
  if (repos.length === 0) return null;
  if (!currentFocusedId) return repos[0]!.id;
  const idx = repos.findIndex((r) => r.id === currentFocusedId);
  if (idx < 0) return repos[0]!.id;
  return repos[(idx + 1) % repos.length]!.id;
}

/**
 * 计算上一子仓 ID（支持反向循环切换；当前为空或不在列表时返回末仓 ID）。
 */
export function computePrevRepoId(
  repos: readonly Pick<RepoBinding, "id">[],
  currentFocusedId: string | null | undefined,
): string | null {
  if (repos.length === 0) return null;
  if (!currentFocusedId) return repos[repos.length - 1]!.id;
  const idx = repos.findIndex((r) => r.id === currentFocusedId);
  if (idx < 0) return repos[repos.length - 1]!.id;
  return repos[(idx - 1 + repos.length) % repos.length]!.id;
}
