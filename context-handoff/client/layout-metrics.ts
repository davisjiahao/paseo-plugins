/**
 * 移动端触控最小尺寸常量（iOS HIG 与 Material 规范要求 >= 44px）。
 * 业务背景：Paseo 移动端（iOS/Android/Mobile Web <=430px）下按钮与选择器需保障可点击热区。
 * 影响范围：仅影响 client/option-picker.tsx 与 client/timeline-notice.tsx 的紧凑模式尺寸计算。
 */
export const MOBILE_MIN_TOUCH_TARGET = 44;

/** 桌面端手动 Fork 页面居中容器最大宽度，避免宽屏扁平拉伸；影响范围：client/manual-handoff-screen.tsx。 */
export const MANUAL_HANDOFF_DESKTOP_MAX_WIDTH = 720;

/** 移动端手动 Fork 主提交按钮最小触控高度（底部通栏主 CTA）；影响范围：client/manual-handoff-screen.tsx。 */
export const MANUAL_HANDOFF_MOBILE_SUBMIT_MIN_HEIGHT = 48;

/** 移动端消息级「从此节点 Fork」轻量标签外扩触控热区（视觉约 26px + 上下各 9px = 44px）。 */
export const MESSAGE_HANDOFF_ACTION_MOBILE_HIT_SLOP = {
  top: 9,
  bottom: 9,
  left: 10,
  right: 12,
} as const;

/** 移动端紧凑单行折叠条/详情按钮外扩触控热区（保障 >=44px 可点击区域）。 */
export const COMPACT_INLINE_HIT_SLOP = {
  top: 10,
  bottom: 10,
  left: 10,
  right: 10,
} as const;

/** 将 token 用量格式化为紧凑可读文案（如 330000 -> 330K，8500 -> 8.5K）。 */
export function formatCompactTokenCount(tokens: number): string {
  if (tokens >= 100_000) return `${Math.round(tokens / 1000)}K`;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(tokens);
}

/**
 * 判断「上一轮回复」卡片是否应默认进入预览折叠态：
 * - 移动端（compact=true）：超过 220 字符或 5 行默认折叠；
 * - 桌面端（compact=false）：超过 600 字符或 10 行默认折叠。
 */
export function shouldCollapsePreviousReplyByDefault(replyText: string, compact: boolean): boolean {
  const lines = replyText.split(/\r?\n/);
  if (compact) {
    return replyText.length > 220 || lines.length > 5;
  }
  return replyText.length > 600 || lines.length > 10;
}

/**
 * 生成「上一轮回复」默认折叠态的柔和预览文本与总字数统计。
 */
export function buildPreviousReplyPreview(
  replyText: string,
  compact: boolean,
): { previewText: string; charCount: number; lineCount: number } {
  const lines = replyText.split(/\r?\n/);
  const maxLines = compact ? 4 : 8;
  const maxChars = compact ? 220 : 600;
  let sliced = lines.slice(0, maxLines).join("\n");
  if (sliced.length > maxChars) {
    sliced = `${sliced.slice(0, maxChars).trimEnd()}…`;
  }
  return {
    previewText: sliced,
    charCount: replyText.length,
    lineCount: lines.length,
  };
}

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
 * 原因：桌面端原 290px 会截断长会话名与 provider/model（如 better-paseo-antigravity/gemini-4-neon），拓宽至 380px；
 * 移动端保留 44px 触控高度与 185px 行内兜底上限（默认 stackedOnCompact=true 时改为全宽上下堆叠）。
 * 影响范围：client/option-picker.tsx 中的触发按钮、弹窗内容边距与下拉选项行。
 */
export function getOptionPickerMetrics(compact: boolean): OptionPickerMetrics {
  // 移动端启用 44px 最小高度与外扩 hitSlop，桌面端拓宽触发按钮至 380px 避免长模型名截断
  return {
    triggerMinHeight: compact ? MOBILE_MIN_TOUCH_TARGET : undefined,
    triggerPaddingVertical: compact ? 10 : 6,
    triggerMaxWidth: compact ? 185 : 380,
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
