/**
 * 时间线卡片窄屏/触控布局参数（纯函数，不直接依赖 react-native 运行时，便于单测）。
 */
export interface TimelineCardActionMetrics {
  readonly actionsRow: {
    readonly flexWrap: "wrap";
  };
  readonly actionButton: {
    readonly paddingHorizontal: number;
    readonly paddingVertical: number;
    readonly minHeight?: number;
    readonly minWidth?: number;
    readonly justifyContent?: "center";
  };
}

/** 根据宿主 `layout.compact` 返回时间线卡片操作区换行与触控尺寸，桌面保持紧凑、窄屏满足 >=44px 触控。 */
export function resolveTimelineCardActionMetrics(compact: boolean): TimelineCardActionMetrics {
  // 原因：compact 视口（<600px）下原 4px 垂直内边距按钮低于 44px 触控热区且无换行会横向挤出；业务背景：移动端 P1 修复；影响范围：SubagentResultCard 操作区。
  if (compact) {
    return {
      actionsRow: {
        flexWrap: "wrap",
      },
      actionButton: {
        paddingHorizontal: 12,
        paddingVertical: 10,
        minHeight: 44,
        minWidth: 44,
        justifyContent: "center",
      },
    };
  }

  return {
    actionsRow: {
      flexWrap: "wrap",
    },
    actionButton: {
      paddingHorizontal: 9,
      paddingVertical: 4,
    },
  };
}
