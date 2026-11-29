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
