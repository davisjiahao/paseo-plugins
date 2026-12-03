import type { AutoRetryCardStatus } from "../shared/timeline";

export interface RetryCardThemeColors {
  readonly statusWarning: string;
  readonly statusDanger: string;
  readonly statusSuccess: string;
  readonly accent: string;
}

export interface RetryCardStatusMeta {
  readonly status: AutoRetryCardStatus;
  readonly label: string;
  readonly icon: string;
  readonly toneKey: keyof RetryCardThemeColors;
  readonly color: string;
}

const STATUS_SPEC_MAP: Record<
  AutoRetryCardStatus,
  { label: string; icon: string; toneKey: keyof RetryCardThemeColors }
> = {
  Probing: {
    label: "等待网络恢复",
    icon: "WifiOff",
    toneKey: "statusWarning",
  },
  BackingOff: {
    label: "退避等待中",
    icon: "Clock",
    toneKey: "statusWarning",
  },
  Retrying: {
    label: "正在自动续跑",
    icon: "RotateCcw",
    toneKey: "accent",
  },
  ReloadInterrupted: {
    label: "重载中断待续",
    icon: "AlertTriangle",
    toneKey: "statusWarning",
  },
  Exhausted: {
    label: "重试已终止",
    icon: "AlertCircle",
    toneKey: "statusDanger",
  },
  Recovered: {
    label: "已自动恢复",
    icon: "CheckCircle2",
    toneKey: "statusSuccess",
  },
};

/**
 * 将时间线卡片 6 种状态映射为中文语义标签、图标名与主题语义色。
 */
export function getRetryCardStatusMeta(
  status: AutoRetryCardStatus,
  colors: RetryCardThemeColors,
): RetryCardStatusMeta {
  const spec = STATUS_SPEC_MAP[status];
  return {
    status,
    label: spec.label,
    icon: spec.icon,
    toneKey: spec.toneKey,
    color: colors[spec.toneKey],
  };
}

/**
 * 格式化退避毫秒延时为易读文本（<1000ms 显示 ms，否则显示 s）。
 */
export function formatDelayMs(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const sec = ms / 1000;
  return Number.isInteger(sec) ? `${sec} s` : `${Number(sec.toFixed(1))} s`;
}
