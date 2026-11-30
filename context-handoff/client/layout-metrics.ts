/**
 * 移动端触控最小尺寸常量（iOS HIG 与 Material 规范要求 >= 44px）。
 * 业务背景：Paseo 移动端（iOS/Android/Mobile Web <=430px）下按钮与选择器需保障可点击热区。
 * 影响范围：仅影响 client/option-picker.tsx 与 client/timeline-notice.tsx 的紧凑模式尺寸计算。
 */
export const MOBILE_MIN_TOUCH_TARGET = 44;

export interface OptionPickerMetrics {
  triggerMinHeight: number | undefined;
  triggerPaddingVertical: number;
  triggerMaxWidth: number;
  triggerHitSlop: number;
  rowMinHeight: number | undefined;
  contentPadding: number;
}

export interface TimelineNoticeMetrics {
  linkButtonMinHeight: number | undefined;
  linkButtonPaddingVertical: number;
  linkButtonPaddingHorizontal: number;
  linkButtonHitSlop: number;
  openScreenPadding: number;
  openScreenActionMinHeight: number | undefined;
  openScreenActionPaddingVertical: number;
  openScreenActionHitSlop: number;
}

/**
 * 计算 OptionPicker 在紧凑（移动端）与非紧凑（桌面端）下的布局与触控热区参数。
 * 原因：原 trigger 与单行列表项在 compact 下高度约 32-41px（<44px），需在不影响桌面端紧凑度的前提下放大移动端热区。
 * 影响范围：client/option-picker.tsx 中的触发按钮、弹窗内容边距与下拉选项行。
 */
export function getOptionPickerMetrics(compact: boolean): OptionPickerMetrics {
  // 移动端启用 44px 最小高度与外扩 hitSlop，桌面端保持原有紧凑尺寸
  return {
    triggerMinHeight: compact ? MOBILE_MIN_TOUCH_TARGET : undefined,
    triggerPaddingVertical: compact ? 10 : 6,
    triggerMaxWidth: compact ? 185 : 290,
    triggerHitSlop: compact ? 6 : 0,
    rowMinHeight: compact ? MOBILE_MIN_TOUCH_TARGET : undefined,
    contentPadding: compact ? 12 : 16,
  };
}

/**
 * 计算 HandoffNoticeRow 与 HandoffOpenScreen 在紧凑与桌面端下的布局与触控热区参数。
 * 原因：原时间线操作按钮 paddingVertical=4（约 24px 高）、HandoffOpenScreen 主按钮约 34px 高，均低于 44px 移动端触控门槛。
 * 影响范围：client/timeline-notice.tsx 中的时间线操作按钮与跳转辅助页主按钮。
 */
export function getTimelineNoticeMetrics(compact: boolean): TimelineNoticeMetrics {
  // 移动端放大按钮热区并收紧外边距，桌面端保持原有视觉比例
  return {
    linkButtonMinHeight: compact ? MOBILE_MIN_TOUCH_TARGET : undefined,
    linkButtonPaddingVertical: compact ? 10 : 4,
    linkButtonPaddingHorizontal: compact ? 12 : 8,
    linkButtonHitSlop: compact ? 6 : 0,
    openScreenPadding: compact ? 16 : 24,
    openScreenActionMinHeight: compact ? MOBILE_MIN_TOUCH_TARGET : undefined,
    openScreenActionPaddingVertical: compact ? 10 : 8,
    openScreenActionHitSlop: compact ? 6 : 0,
  };
}
