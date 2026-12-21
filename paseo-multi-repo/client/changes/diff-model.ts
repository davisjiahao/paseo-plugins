import type {
  ChangedFileItem,
  ChangedFileStatus,
  DiffHunk,
  DiffLineNode,
  FileDiffScope,
  PendingRepoMember,
  PrFeedbackResult,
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
 * 切仓过滤时同步校准当前 Diff 选区：若切到无变更目标仓则返回 `null`，避免保留上一仓的可写 Diff。
 */
export function reconcileSelectionForFilterRepo(params: {
  readonly currentSelection: DiffFileSelection | null;
  readonly filterRepoId: string | null;
  readonly repoChangesList: readonly RepoChangesItem[];
  readonly existingRepoIds: ReadonlySet<string>;
}): DiffFileSelection | null {
  const { currentSelection, filterRepoId, repoChangesList, existingRepoIds } = params;
  if (filterRepoId && existingRepoIds.has(filterRepoId)) {
    if (
      currentSelection &&
      currentSelection.repoId === filterRepoId &&
      isSelectionPresentInRepos(currentSelection, repoChangesList)
    ) {
      return currentSelection;
    }
    return pickInitialSelection(filterVisibleRepos(repoChangesList, filterRepoId), filterRepoId);
  }
  if (
    currentSelection &&
    existingRepoIds.has(currentSelection.repoId) &&
    isSelectionPresentInRepos(currentSelection, repoChangesList)
  ) {
    return currentSelection;
  }
  return pickInitialSelection(repoChangesList, null);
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

/**
 * 解析跨端等宽字体族：iOS 原生不存在 `"monospace"` 字体族，需回退系统自带 `"Menlo"`（影响 DiffViewer 与 MultiRepoChangesPanel 等宽文本）。
 */
export function resolveMonospaceFontFamily(platformOS: string): string {
  return platformOS === "ios" ? "Menlo" : "monospace";
}

/**
 * 判定 DiffViewer 是否需要启用外层横向滚动：
 * 1. 关闭自动折行（`wrapLines === false`）时始终启用横向滚动；
 * 2. 窄屏/compact 下的 Split 双栏模式每栏 `minWidth: 260`（合计 520px），即使开启折行也需横向滚动防止溢出。
 */
export function shouldUseHorizontalDiffScroll(options: {
  readonly wrapLines: boolean;
  readonly viewMode: "unified" | "split";
  readonly compact: boolean;
}): boolean {
  return !options.wrapLines || (options.compact && options.viewMode === "split");
}

/**
 * 判定当前布局下工作区面板（`addWorkspacePanel`）是否可用：
 * Paseo 0.18.1 在 `compact`（<600px 移动端）下对插件工作区面板配置 `compactSheet: null`，需隐藏无效打开入口。
 */
export function canOpenWorkspaceChangesPanel(compact: boolean): boolean {
  return !compact;
}

/**
 * MR-01：窄栏内联 Diff 预览每页最大挂载行数上限（防默认 1,500 行或完整 20,000 行一次性挂载阻塞移动端）。
 * 影响范围：仅用于 `DiffViewer` 的 `nestedInScrollView` 窄栏内联模式。
 */
export const INLINE_DIFF_PAGE_SIZE = 200;

/**
 * MR-01：窄栏内联 Diff 有界分页切片结构（统一提供 1-based 页码与行区间供分页条渲染）。
 */
export interface DiffPageSlice<T> {
  /** 当前页实际需要挂载的行切片（长度严格 <= pageSize） */
  readonly items: T[];
  /** 归一化并钳制后的当前页码（1-based） */
  readonly page: number;
  /** 总页数（空列表时兜底为 1，保证分页展示稳定） */
  readonly totalPages: number;
  /** 输入总行数 */
  readonly totalItems: number;
  /** 当前页起始行号（1-based，空列表时为 0） */
  readonly startRow: number;
  /** 当前页结束行号（1-based，空列表时为 0） */
  readonly endRow: number;
  /** 是否可翻至上一页/首页 */
  readonly hasPrev: boolean;
  /** 是否可翻至下一页/末页 */
  readonly hasNext: boolean;
}

/**
 * MR-01：对拍平后的 Unified/Split Diff 行数组进行有界分页切片。
 * 业务背景：窄栏内联预览嵌入外层垂直 ScrollView，无法使用 FlatList 虚拟化，需按页截断挂载规模避免移动端卡顿与内存激增。
 * 影响范围：仅被 `DiffViewer` 窄栏模式（`nestedInScrollView=true`）消费，宽屏 FlatList 路径不调用。
 */
export function paginateDiffRows<T>(
  rows: readonly T[],
  requestedPage: number,
  pageSize: number = INLINE_DIFF_PAGE_SIZE,
): DiffPageSlice<T> {
  // 读取输入总行数，空数组走零态语义提前返回
  const totalItems = rows.length;
  if (totalItems === 0) {
    return {
      items: [],
      page: 1,
      totalPages: 1,
      totalItems: 0,
      startRow: 0,
      endRow: 0,
      hasPrev: false,
      hasNext: false,
    };
  }

  // 页大小防御性归一化：非有限值回退默认上限 200，小数取整且兜底 >= 1 防止除零或死循环
  const safePageSize = Number.isFinite(pageSize)
    ? Math.max(1, Math.floor(pageSize))
    : INLINE_DIFF_PAGE_SIZE;
  // 按安全页大小计算总页数（非空列表至少 1 页）
  const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
  // 归一化请求页码：NaN/Infinity 等非有限值回退第 1 页，合法浮点向下取整
  const normalizedRequested = Number.isFinite(requestedPage) ? Math.floor(requestedPage) : 1;
  // 将页码钳制在 [1, totalPages]，防止负数、0 或行数缩减后越界
  const page = Math.min(totalPages, Math.max(1, normalizedRequested));

  // 计算 0-based 切片起止下标并截取当前页行数据
  const startIndex = (page - 1) * safePageSize;
  const endIndex = Math.min(totalItems, startIndex + safePageSize);
  const items = rows.slice(startIndex, endIndex);

  return {
    items,
    page,
    totalPages,
    totalItems,
    // 转换为面向用户的 1-based 行号区间
    startRow: startIndex + 1,
    endRow: endIndex,
    // 上下页可用状态供首页/上一页/下一页/末页按钮禁用态复用
    hasPrev: page > 1,
    hasNext: page < totalPages,
  };
}

// 改动原因：从 diff-model 聚合重导出 Phase 2 纯逻辑辅助函数；业务背景：方便前端组件与单测统一从 changes 模型入口消费；影响范围：client/changes 内部导入与测试
export { // 重导出 Phase 2 纯状态机与缓存失效辅助函数
  MAX_COMMIT_MESSAGE_LENGTH, // 导出提交说明字符上限常量
  NARROW_TOUCH_TARGET_SIZE, // 导出窄屏 44px 触控热区常量
  WIDE_LAYOUT_BREAKPOINT, // 导出 680px 宽窄屏断点常量
  computeCacheInvalidationKeys, // 导出 03 §4.7 缓存失效矩阵函数
  countRepoReviewStats, // 导出子仓已阅统计函数
  evaluateHunkWriteEligibility, // 导出 Hunk 写操作资格函数
  evaluateMetaFingerprintUpdate, // 导出冷启动与跨端 metaFingerprint 状态机
  resolveFileReviewStatus, // 导出单文件已阅/已变更状态判定函数
  resolveSafeRepoCommitCapabilities, // 导出旧服务端兼容的单仓提交能力解析函数
  toReviewedFileKey, // 导出 `${repoId}:${filePath}` 键构造器
  type FileReviewStatus, // 导出三态已阅类型
  type HunkWriteEligibility, // 导出 Hunk 写操作资格类型
  type MetaFingerprintTransitionResult, // 导出指纹变迁结果类型
} from "./changes-actions-model"; // 指向同目录零依赖纯逻辑模块

export interface PrFeedbackDisplayState {
  readonly hasPartialFailure: boolean;
  readonly partialFailureMessage: string | null;
  readonly showCleanEmptyBanner: boolean;
  readonly emptyChecksWithoutFullReviewMessage: string | null;
}

/**
 * 解析 PR 反馈展示状态：当行级 Review Threads 拉取部分失败或超时时，严禁误显「无待处理 Review 评论」。
 */
export function resolvePrFeedbackDisplayState(
  feedback: PrFeedbackResult | null,
  actionableCheckCount: number,
): PrFeedbackDisplayState {
  if (!feedback || feedback.status !== "ok") {
    return {
      hasPartialFailure: false,
      partialFailureMessage: null,
      showCleanEmptyBanner: false,
      emptyChecksWithoutFullReviewMessage: null,
    };
  }
  const detail =
    feedback.reviewThreadsError?.trim() ||
    feedback.warnings?.find((w) => w.trim().length > 0)?.trim() ||
    "";
  const hasPartialFailure = Boolean(feedback.partialFailure || detail);
  const partialFailureMessage = hasPartialFailure
    ? detail
      ? `行级 Review 评论拉取失败/超时：${detail}`
      : "行级 Review 评论拉取失败/超时，当前仅显示已获取的顶层反馈"
    : null;
  const isEmpty = actionableCheckCount === 0 && feedback.comments.length === 0;
  return {
    hasPartialFailure,
    partialFailureMessage,
    showCleanEmptyBanner: isEmpty && !hasPartialFailure,
    emptyChecksWithoutFullReviewMessage:
      isEmpty && hasPartialFailure
        ? "无红灯/进行中 Check（行级 Review 评论未拉取成功，请重试）"
        : null,
  };
}

export interface PendingMemberDisplayState {
  readonly canRetryOrDrop: boolean;
  readonly isStale: boolean;
  readonly stateText: string;
  readonly isDangerTone: boolean;
}

/**
 * 解析待处理子仓成员的前端展示态与操作可用性：
 * 仅真正活跃中的 `queued`/`creating` 隐藏 Retry/Drop；
 * 对 `failed`/`interrupted` 或非本进程活跃的滞留占位（`stale === true`）统一标注可恢复态并开放 Retry/Drop。
 */
export function resolvePendingMemberDisplayState(
  member: Pick<PendingRepoMember, "state" | "stale">,
): PendingMemberDisplayState {
  const isStale = (member.state === "creating" || member.state === "queued") && member.stale === true;
  const canRetryOrDrop =
    member.state === "failed" || member.state === "interrupted" || isStale;
  const stateText = isStale
    ? "滞留可恢复"
    : member.state === "queued"
      ? "排队中"
      : member.state === "creating"
        ? "创建中"
        : member.state === "interrupted"
          ? "已中断"
          : "创建失败";
  return {
    canRetryOrDrop,
    isStale,
    stateText,
    isDangerTone: canRetryOrDrop,
  };
}
