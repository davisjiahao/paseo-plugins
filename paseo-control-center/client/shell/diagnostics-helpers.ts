import type { SnapshotSummary, TargetInspection } from "../../shared/types"; // 引入快照摘要与受管目标探测类型

// 改动原因：T04 抽离诊断抽屉快照筛选与分页纯逻辑辅助模块，突破原 12 条静默截断上限并支持按目标 CLI 筛选与展开/收起切换；影响范围：client/shell/DiagnosticsDrawerModal.tsx

export const DIAGNOSTICS_SNAPSHOT_DEFAULT_LIMIT = 12; // 历史快照默认折叠展示条数上限

export interface SnapshotTargetFilterOption { // 按目标筛选胶囊选项结构
  readonly value: string; // "all" 或具体 targetId
  readonly label: string; // 展示名称（优先使用目标展示名）
  readonly count: number; // 匹配快照数量
}

export interface SnapshotPaginationResult { // 快照筛选与分页输出结构
  readonly totalMatched: number; // 当前筛选条件下总快照数
  readonly visibleSnapshots: readonly SnapshotSummary[]; // 当前实际渲染的快照子集
  readonly hiddenCount: number; // 被折叠隐藏的快照数量
  readonly canToggleExpand: boolean; // 是否超过默认上限从而需要展示展开/收起按钮
}

/**
 * 从快照列表与受管目标元数据提取「全部 + 各有快照的目标 CLI」筛选选项。
 */
export function extractSnapshotTargetOptions(
  snapshots: readonly SnapshotSummary[],
  targets: readonly Pick<TargetInspection, "targetId" | "displayName">[],
): SnapshotTargetFilterOption[] {
  const displayNameById = new Map<string, string>(
    targets.map((target) => [target.targetId, target.displayName]),
  );
  const countByTarget = new Map<string, number>();
  const orderedIds: string[] = [];

  for (const snap of snapshots) {
    const prev = countByTarget.get(snap.targetId);
    if (prev === undefined) {
      orderedIds.push(snap.targetId);
      countByTarget.set(snap.targetId, 1);
    } else {
      countByTarget.set(snap.targetId, prev + 1);
    }
  }

  const options: SnapshotTargetFilterOption[] = [
    { value: "all", label: "全部", count: snapshots.length },
  ];
  for (const targetId of orderedIds) {
    options.push({
      value: targetId,
      label: displayNameById.get(targetId) ?? targetId,
      count: countByTarget.get(targetId) ?? 0,
    });
  }
  return options;
}

/**
 * 按目标筛选并计算快照分页结果：默认展示最近 12 条，展开后展示全部匹配记录（不再静默截断）。
 */
export function filterAndPaginateSnapshots(
  snapshots: readonly SnapshotSummary[],
  options: {
    readonly targetId: string;
    readonly expanded: boolean;
    readonly defaultLimit?: number;
  },
): SnapshotPaginationResult {
  const limit = Math.max(1, Math.floor(options.defaultLimit ?? DIAGNOSTICS_SNAPSHOT_DEFAULT_LIMIT));
  const matched =
    options.targetId === "all"
      ? snapshots
      : snapshots.filter((snap) => snap.targetId === options.targetId);

  const canToggleExpand = matched.length > limit;
  const visibleSnapshots = options.expanded || !canToggleExpand ? matched : matched.slice(0, limit);
  const hiddenCount = Math.max(0, matched.length - visibleSnapshots.length);

  return {
    totalMatched: matched.length,
    visibleSnapshots,
    hiddenCount,
    canToggleExpand,
  };
}
