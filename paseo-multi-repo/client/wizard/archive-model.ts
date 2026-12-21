import type { PreArchiveCheck, RepoArchiveCheckItem } from "../../shared/schema";

/**
 * `ArchiveConfirmModal` 确认按钮可用性校验输入。
 */
export interface CanConfirmArchiveInput {
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly hasData: boolean;
  readonly isArchiving: boolean;
}

/**
 * S3-cli fail-closed 门禁：
 * 仅当预归档检查已成功返回数据，且当前既不在加载/重试、也未报错或提交归档中时，才允许触发确认归档。
 */
export function canConfirmArchive({
  isLoading,
  isError,
  hasData,
  isArchiving,
}: CanConfirmArchiveInput): boolean {
  return !isLoading && !isError && hasData && !isArchiving;
}

/**
 * Phase 1 防误触：判断单仓归档检查结果是否属于高风险行（含未推未知/脏态/隔离失败等）。
 */
export function isRepoArchiveRisky(repo: RepoArchiveCheckItem): boolean {
  return (
    !repo.safeToRemove ||
    Boolean(repo.unpushedUnknown) ||
    Boolean(repo.detachedHead) ||
    Boolean(repo.unreachableCommit) ||
    Boolean(repo.submoduleInitialized) ||
    (repo.sensitiveIgnoredCount ?? 0) > 0 ||
    repo.ownershipValid === false ||
    repo.dirtyCount > 0 ||
    repo.untrackedCount > 0 ||
    repo.unpushedCount > 0
  );
}

/**
 * Phase 1 防误触：将高风险子仓排序置顶，同档保持原稳定顺序。
 */
export function sortArchiveCheckRepos(
  repos: readonly RepoArchiveCheckItem[],
): RepoArchiveCheckItem[] {
  return [...repos].sort((a, b) => {
    const ar = isRepoArchiveRisky(a) ? 1 : 0;
    const br = isRepoArchiveRisky(b) ? 1 : 0;
    return br - ar;
  });
}

export interface ArchiveConfirmGuardDecision {
  readonly canConfirm: boolean;
  readonly hasRisk: boolean;
  /** 仅无任何风险时允许 Enter 快捷确认；存在风险行或检查异常时强制禁用。 */
  readonly allowEnterConfirm: boolean;
  /** 存在风险时视觉首选焦点应落在 Cancel 按钮。 */
  readonly preferCancelFocus: boolean;
}

/**
 * Phase 1 防误触：统一计算归档弹窗确认门禁、风险标记与焦点安全策略。
 */
export function evaluateArchiveConfirmGuard(params: {
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly checkData: PreArchiveCheck | null | undefined;
  readonly isArchiving: boolean;
}): ArchiveConfirmGuardDecision {
  const canConfirm = canConfirmArchive({
    isLoading: params.isLoading,
    isError: params.isError,
    hasData: Boolean(params.checkData),
    isArchiving: params.isArchiving,
  });
  const hasRisk =
    params.isError ||
    !params.checkData ||
    !params.checkData.allSafe ||
    params.checkData.repos.some(isRepoArchiveRisky);

  return {
    canConfirm,
    hasRisk,
    allowEnterConfirm: canConfirm && !hasRisk,
    preferCancelFocus: hasRisk,
  };
}
