import type {
  ChangedFileItem,
  ChangedFileStatus,
  DiffHunk,
  DiffLineNode,
  FileDiffScope,
  RepoChangesItem,
  SplitPair,
} from "../../shared/schema";

/**
 * S5-cli 共享查询前缀：侧边栏批量列表与右侧面板详情元数据共用，拓扑变更时统一失效此前缀。
 */
export const MULTI_REPO_WORKSPACES_QUERY_KEY = ["multiRepo", "workspaces"] as const;

/**
 * S5-cli 拓扑变更检测：对比已缓存子仓 ID 与实时推送子仓 ID 的去重集合；
 * 出现新增、移除或替换时返回 `true`，仅顺序重排返回 `false`。
 */
export function hasRepoTopologyChanged(
  cachedRepoIds: readonly string[],
  pushedRepoIds: readonly string[],
): boolean {
  const cachedSet = new Set(cachedRepoIds);
  const pushedSet = new Set(pushedRepoIds);
  if (cachedSet.size !== pushedSet.size) return true;
  for (const id of pushedSet) {
    if (!cachedSet.has(id)) return true;
  }
  return false;
}

/**
 * 拍平后的 Unified Diff 单行视图模型（供单个 FlatList 虚拟化渲染）。
 */
export type UnifiedRenderRow =
  | {
      readonly kind: "hunk";
      readonly key: string;
      readonly hunkIndex: number;
      readonly header: string;
      readonly oldStart: number;
      readonly oldCount: number;
      readonly newStart: number;
      readonly newCount: number;
    }
  | {
      readonly kind: "line";
      readonly key: string;
      readonly hunkIndex: number;
      readonly lineIndex: number;
      readonly line: DiffLineNode;
    };

/**
 * 拍平后的 Split Diff 单行视图模型（供单个 FlatList 虚拟化渲染）。
 */
export type SplitRenderRow =
  | {
      readonly kind: "hunk";
      readonly key: string;
      readonly hunkIndex: number;
      readonly header: string;
      readonly oldStart: number;
      readonly oldCount: number;
      readonly newStart: number;
      readonly newCount: number;
    }
  | {
      readonly kind: "pair";
      readonly key: string;
      readonly hunkIndex: number;
      readonly pairIndex: number;
      readonly pair: SplitPair;
    };

/**
 * 当前选中的待预览文件上下文（对应 `getFileDiffRpc` 入参核心字段）。
 */
export interface DiffFileSelection {
  readonly repoId: string;
  readonly path: string;
  readonly scope: FileDiffScope;
  readonly commitSha: string | null;
}

/**
 * 多仓工作区全量变更统计摘要。
 */
export interface WorkspaceChangesSummary {
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly totalFiles: number;
  readonly commitsCount: number;
}

/**
 * 将 `DiffHunk[]` 拍平为单一 `FlatList` 可消费的 Unified 行数组。
 */
export function flattenUnifiedHunks(hunks: readonly DiffHunk[]): UnifiedRenderRow[] {
  const rows: UnifiedRenderRow[] = [];
  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex++) {
    const hunk = hunks[hunkIndex]!;
    rows.push({
      kind: "hunk",
      key: `u-hunk-${hunkIndex}`,
      hunkIndex,
      header: hunk.header,
      oldStart: hunk.oldStart,
      oldCount: hunk.oldCount,
      newStart: hunk.newStart,
      newCount: hunk.newCount,
    });
    for (let lineIndex = 0; lineIndex < hunk.lines.length; lineIndex++) {
      rows.push({
        kind: "line",
        key: `u-line-${hunkIndex}-${lineIndex}`,
        hunkIndex,
        lineIndex,
        line: hunk.lines[lineIndex]!,
      });
    }
  }
  return rows;
}

/**
 * 将 `DiffHunk[]` 拍平为单一 `FlatList` 可消费的 Split 左右配对行数组。
 */
export function flattenSplitHunks(hunks: readonly DiffHunk[]): SplitRenderRow[] {
  const rows: SplitRenderRow[] = [];
  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex++) {
    const hunk = hunks[hunkIndex]!;
    rows.push({
      kind: "hunk",
      key: `s-hunk-${hunkIndex}`,
      hunkIndex,
      header: hunk.header,
      oldStart: hunk.oldStart,
      oldCount: hunk.oldCount,
      newStart: hunk.newStart,
      newCount: hunk.newCount,
    });
    for (let pairIndex = 0; pairIndex < hunk.split.length; pairIndex++) {
      rows.push({
        kind: "pair",
        key: `s-pair-${hunkIndex}-${pairIndex}`,
        hunkIndex,
        pairIndex,
        pair: hunk.split[pairIndex]!,
      });
    }
  }
  return rows;
}

/**
 * 汇总多仓工作区下全部子仓的暂存、未暂存、未跟踪文件数、增删行数与去重总文件数。
 * 同一文件若同时存在 `staged` 与 `unstaged` 改动，在 `totalFiles` 中按单仓路径去重计为 1 个文件。
 */
export function summarizeWorkspaceChanges(
  repos: readonly RepoChangesItem[],
): WorkspaceChangesSummary {
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  let additions = 0;
  let deletions = 0;
  let totalFiles = 0;
  let commitsCount = 0;

  for (const repo of repos) {
    const uniquePaths = new Set([] as string[]);
    stagedCount += repo.staged.length;
    commitsCount += repo.commits.length;

    for (const item of repo.staged) {
      uniquePaths.add(item.path);
      additions += item.additions ?? 0;
      deletions += item.deletions ?? 0;
    }

    for (const item of repo.unstaged) {
      uniquePaths.add(item.path);
      if (item.status === "untracked") {
        untrackedCount++;
      } else {
        unstagedCount++;
      }
      additions += item.additions ?? 0;
      deletions += item.deletions ?? 0;
    }

    totalFiles += uniquePaths.size;
  }

  return {
    stagedCount,
    unstagedCount,
    untrackedCount,
    additions,
    deletions,
    totalFiles,
    commitsCount,
  };
}

/**
 * 计算单个子仓内去重后的变更文件数（Staged 与 Unstaged 同路径合并计 1）。
 */
export function countRepoChangedFiles(
  repo: Pick<RepoChangesItem, "staged" | "unstaged">,
): number {
  const uniquePaths = new Set([] as string[]);
  for (const item of repo.staged) uniquePaths.add(item.path);
  for (const item of repo.unstaged) uniquePaths.add(item.path);
  return uniquePaths.size;
}

/**
 * 将 `unstaged` 列表项精确映射为 `getFileDiff` 所需 scope（未跟踪文件需走 `--no-index`）。
 */
export function resolveUnstagedItemScope(
  item: Pick<ChangedFileItem, "status">,
): "untracked" | "unstaged" {
  return item.status === "untracked" ? "untracked" : "unstaged";
}

function pickFirstFileInRepo(repo: RepoChangesItem): DiffFileSelection | null {
  const firstStaged = repo.staged[0];
  if (firstStaged) {
    return {
      repoId: repo.repoId,
      path: firstStaged.path,
      scope: "staged",
      commitSha: null,
    };
  }
  const firstUnstaged = repo.unstaged[0];
  if (firstUnstaged) {
    return {
      repoId: repo.repoId,
      path: firstUnstaged.path,
      scope: resolveUnstagedItemScope(firstUnstaged),
      commitSha: null,
    };
  }
  return null;
}

/**
 * 初始选中文件决策：
 * 优先选择 `focusedRepoId`（与侧边栏 `focusedRepoByWorkspace` 联动）下的首个变更文件；
 * 若聚焦仓库无工作区变更或未指定聚焦仓库，则回退到首个含变更的子仓文件。
 */
export function pickInitialSelection(
  repos: readonly RepoChangesItem[],
  focusedRepoId?: string | null,
): DiffFileSelection | null {
  if (focusedRepoId) {
    const focused = repos.find((repo) => repo.repoId === focusedRepoId);
    if (focused) {
      const picked = pickFirstFileInRepo(focused);
      if (picked) return picked;
    }
  }

  for (const repo of repos) {
    const picked = pickFirstFileInRepo(repo);
    if (picked) return picked;
  }

  return null;
}

/**
 * 校验当前已选文件在最新变更快照中是否仍然存在（防止文件被恢复或切仓后悬空）。
 */
export function isSelectionPresentInRepos(
  selection: DiffFileSelection | null,
  repos: readonly RepoChangesItem[],
): boolean {
  if (!selection) return false;
  const repo = repos.find((item) => item.repoId === selection.repoId);
  if (!repo) return false;

  if (selection.scope === "staged") {
    return repo.staged.some((file) => file.path === selection.path);
  }
  if (selection.scope === "unstaged" || selection.scope === "untracked") {
    return repo.unstaged.some(
      (file) =>
        file.path === selection.path && resolveUnstagedItemScope(file) === selection.scope,
    );
  }
  return Boolean(
    selection.commitSha && repo.commits.some((commit) => commit.hash === selection.commitSha),
  );
}

/**
 * 按筛选子仓过滤展示列表；传入无效或空 `filterRepoId` 时返回全部子仓。
 */
export function filterVisibleRepos(
  repos: readonly RepoChangesItem[],
  filterRepoId: string | null | undefined,
): readonly RepoChangesItem[] {
  if (!filterRepoId) return repos;
  const matched = repos.filter((repo) => repo.repoId === filterRepoId);
  return matched.length > 0 ? matched : repos;
}

/**
 * 统计当前已解析 `DiffHunk[]` 内实际渲染的代码行数（不含 hunk 头）。
 */
export function countRenderedDiffLines(hunks: readonly DiffHunk[]): number {
  let count = 0;
  for (const hunk of hunks) {
    count += hunk.lines.length;
  }
  return count;
}

/**
 * 将变更状态枚举映射为短徽章字符与语义说明。
 */
export function formatFileStatusBadge(status: ChangedFileStatus): {
  readonly code: string;
  readonly label: string;
} {
  switch (status) {
    case "added":
      return { code: "A", label: "新增" };
    case "deleted":
      return { code: "D", label: "删除" };
    case "renamed":
      return { code: "R", label: "重命名" };
    case "copied":
      return { code: "C", label: "复制" };
    case "untracked":
      return { code: "U", label: "未跟踪" };
    case "unmerged":
      return { code: "!", label: "冲突" };
    default:
      return { code: "M", label: "修改" };
  }
}
