import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题色板类型
import type { SemanticTone } from "./tokens"; // 引入全局语义色调枚举

// 改动原因：T01 新建纯函数视觉派生引擎，基于宿主 PluginTheme 12 色动态识别亮/暗主题并生成柔和半透明语义色与协议色条；影响范围：client/shell/ 与后续全部 Tab/弹窗

export interface RgbColor { // 归一化后的 0-255 RGB 通道
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export type ProtocolAccentKey =
  | "openai_chat"
  | "openai_responses"
  | "anthropic_messages"
  | "gemini_native"
  | "default";

export interface ProtocolAccent { // 协议标识的 3px 左侧色条与柔和胶囊配色
  readonly key: ProtocolAccentKey;
  readonly label: string;
  readonly bar: string;
  readonly bg: string;
  readonly fg: string;
}

export interface ToneTintColors { // 语义色调对应的柔和背景、前景文字与圆点色
  readonly bg: string;
  readonly fg: string;
  readonly dot: string;
}

export interface DerivedPccTheme { // 基于宿主主题色板实时派生的扩展视觉 Token（零静态底色硬编码）
  readonly isDark: boolean;
  readonly colors: PluginTheme["colors"];
  readonly borderSubtle: string;
  readonly borderStrong: string;
  readonly surfaceHover: string;
  readonly surfaceSelected: string;
  readonly surfaceCard: string;
  readonly tintSuccess: string;
  readonly tintWarning: string;
  readonly tintDanger: string;
  readonly tintAccent: string;
  readonly tintMuted: string;
  readonly diffAddBg: string;
  readonly diffRemoveBg: string;
  readonly diffHunkBg: string;
}

function clampChannel(value: number): number { // 约束 RGB 通道在 [0, 255] 整数区间
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(255, Math.round(value)));
}

function clampAlpha(alpha: number): number { // 约束透明度在 [0, 1] 保留三位小数
  if (!Number.isFinite(alpha)) return 1;
  return Math.max(0, Math.min(1, Math.round(alpha * 1000) / 1000));
}

function parseRgbNumberToken(token: string): number | null { // 解析单通道数字或百分比写法
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("%")) {
    const pct = Number(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? clampChannel((pct / 100) * 255) : null;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? clampChannel(num) : null;
}

/**
 * 解析 CSS 颜色字符串为 RGB，兼容 #rgb / #rgba / #rrggbb / #rrggbbaa / rgb() / rgba()；非法格式安全返回 null。
 */
export function parseColorToRgb(input: unknown): RgbColor | null {
  if (typeof input !== "string") return null;
  const raw = input.trim().toLowerCase();
  if (!raw) return null;

  if (raw.startsWith("#")) {
    const hex = raw.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      return { r, g, b };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      return { r, g, b };
    }
    return null;
  }

  const rgbMatch = /^rgba?\(\s*([^)]+?)\s*\)$/.exec(raw);
  if (!rgbMatch) return null;

  const body = rgbMatch[1]!;
  // 同时兼容逗号分隔 `rgb(1, 2, 3)` 与现代空格分隔 `rgb(1 2 3 / 0.5)`
  const withoutSlash = body.split("/")[0]?.trim() ?? "";
  const parts = withoutSlash.includes(",")
    ? withoutSlash.split(",").map((p) => p.trim())
    : withoutSlash.split(/\s+/).filter(Boolean);

  if (parts.length < 3) return null;
  const r = parseRgbNumberToken(parts[0]!);
  const g = parseRgbNumberToken(parts[1]!);
  const b = parseRgbNumberToken(parts[2]!);
  if (r === null || g === null || b === null) return null;
  return { r, g, b };
}

function linearizeSrgbChannel(channel: number): number { // WCAG 2.x sRGB 线性化
  const s = clampChannel(channel) / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/**
 * 计算 RGB 颜色的 WCAG 相对亮度（0 = 纯黑，1 = 纯白）。
 */
export function getRelativeLuminance(rgb: RgbColor): number {
  const r = linearizeSrgbChannel(rgb.r);
  const g = linearizeSrgbChannel(rgb.g);
  const b = linearizeSrgbChannel(rgb.b);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * 基于源颜色合成指定透明度的 rgba() 字符串；源颜色不可解析时安全降级为 fallback。
 */
export function withAlpha(color: string, alpha: number, fallback: string): string {
  const rgb = parseColorToRgb(color);
  if (!rgb) return fallback;
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${clampAlpha(alpha)})`;
}

/**
 * 纯函数派生 PCC 亮/暗扩展主题：严禁写死静态 UI 底色，完全由宿主 theme.colors 推导。
 */
export function derivePccTheme(theme: PluginTheme): DerivedPccTheme {
  const { colors } = theme;
  const surface0Rgb = parseColorToRgb(colors.surface0);
  const foregroundRgb = parseColorToRgb(colors.foreground);

  // 优先依据 surface0 相对亮度判断暗色主题；非法格式时回退到 foreground 亮度推断
  const isDark =
    surface0Rgb !== null
      ? getRelativeLuminance(surface0Rgb) < 0.5
      : foregroundRgb !== null
        ? getRelativeLuminance(foregroundRgb) >= 0.5
        : false;

  const borderSubtle = withAlpha(colors.foreground, isDark ? 0.09 : 0.08, colors.border);
  const borderStrong = withAlpha(colors.foreground, isDark ? 0.17 : 0.15, colors.border);
  const surfaceHover = withAlpha(colors.foreground, isDark ? 0.055 : 0.04, colors.surface2);
  const surfaceSelected = withAlpha(colors.accent, isDark ? 0.16 : 0.1, colors.surface2);

  return {
    isDark,
    colors,
    borderSubtle,
    borderStrong,
    surfaceHover,
    surfaceSelected,
    surfaceCard: colors.surface1,
    tintSuccess: withAlpha(colors.statusSuccess, isDark ? 0.16 : 0.1, colors.surface2),
    tintWarning: withAlpha(colors.statusWarning, isDark ? 0.16 : 0.12, colors.surface2),
    tintDanger: withAlpha(colors.statusDanger, isDark ? 0.16 : 0.1, colors.surface2),
    tintAccent: withAlpha(colors.accent, isDark ? 0.16 : 0.1, colors.surface2),
    tintMuted: withAlpha(colors.foregroundMuted, isDark ? 0.16 : 0.1, colors.surface2),
    diffAddBg: withAlpha(colors.statusSuccess, isDark ? 0.15 : 0.1, colors.surface2),
    diffRemoveBg: withAlpha(colors.statusDanger, isDark ? 0.15 : 0.1, colors.surface2),
    diffHunkBg: withAlpha(colors.accent, isDark ? 0.13 : 0.08, colors.surface2),
  };
}

/**
 * 将全局语义色调映射为柔和半透明胶囊底色、高对比前景文字与圆点色。
 */
export function getToneTint(derived: DerivedPccTheme, tone: SemanticTone): ToneTintColors {
  switch (tone) {
    case "success":
      return {
        bg: derived.tintSuccess,
        fg: derived.colors.statusSuccess,
        dot: derived.colors.statusSuccess,
      };
    case "warning":
      return {
        bg: derived.tintWarning,
        fg: derived.colors.statusWarning,
        dot: derived.colors.statusWarning,
      };
    case "danger":
      return {
        bg: derived.tintDanger,
        fg: derived.colors.statusDanger,
        dot: derived.colors.statusDanger,
      };
    case "accent":
      return {
        bg: derived.tintAccent,
        fg: derived.colors.accent,
        dot: derived.colors.accent,
      };
    default:
      return {
        bg: derived.tintMuted,
        fg: derived.colors.foregroundMuted,
        dot: derived.colors.foregroundMuted,
      };
  }
}

const PROTOCOL_PALETTE_LIGHT: Readonly<Record<Exclude<ProtocolAccentKey, "default">, ProtocolAccent>> = {
  openai_chat: {
    key: "openai_chat",
    label: "OpenAI Chat",
    bar: "#2B7CB3",
    bg: "rgba(43, 124, 179, 0.1)",
    fg: "#1D6190",
  },
  openai_responses: {
    key: "openai_responses",
    label: "Responses",
    bar: "#6E56CF",
    bg: "rgba(110, 86, 207, 0.1)",
    fg: "#543DB2",
  },
  anthropic_messages: {
    key: "anthropic_messages",
    label: "Anthropic",
    bar: "#C06B2B",
    bg: "rgba(192, 107, 43, 0.11)",
    fg: "#994F18",
  },
  gemini_native: {
    key: "gemini_native",
    label: "Gemini",
    bar: "#168773",
    bg: "rgba(22, 135, 115, 0.1)",
    fg: "#0F6A59",
  },
};

const PROTOCOL_PALETTE_DARK: Readonly<Record<Exclude<ProtocolAccentKey, "default">, ProtocolAccent>> = {
  openai_chat: {
    key: "openai_chat",
    label: "OpenAI Chat",
    bar: "#54A4DC",
    bg: "rgba(84, 164, 220, 0.15)",
    fg: "#84C4F0",
  },
  openai_responses: {
    key: "openai_responses",
    label: "Responses",
    bar: "#9B86F2",
    bg: "rgba(155, 134, 242, 0.15)",
    fg: "#BFB0FA",
  },
  anthropic_messages: {
    key: "anthropic_messages",
    label: "Anthropic",
    bar: "#DF9352",
    bg: "rgba(223, 147, 82, 0.15)",
    fg: "#F0B680",
  },
  gemini_native: {
    key: "gemini_native",
    label: "Gemini",
    bar: "#3BBCA5",
    bg: "rgba(59, 188, 165, 0.15)",
    fg: "#72DBC8",
  },
};

function normalizeProtocolKey(protocol?: string): ProtocolAccentKey { // 归一化协议标识与常见别名
  if (!protocol) return "default";
  const normalized = protocol.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (
    normalized === "openai_chat" ||
    normalized === "openai_compatible" ||
    normalized === "openai" ||
    normalized === "chat"
  ) {
    return "openai_chat";
  }
  if (normalized === "openai_responses" || normalized === "responses") {
    return "openai_responses";
  }
  if (normalized === "anthropic_messages" || normalized === "anthropic" || normalized === "claude") {
    return "anthropic_messages";
  }
  if (normalized === "gemini_native" || normalized === "gemini" || normalized === "google") {
    return "gemini_native";
  }
  return "default";
}

/**
 * 为上游协议返回亮/暗自适应的左侧 3px 色条色、柔和胶囊底色与文字色。
 */
export function getProtocolAccent(derived: DerivedPccTheme, protocol?: string): ProtocolAccent {
  const key = normalizeProtocolKey(protocol);
  if (key !== "default") {
    return derived.isDark ? PROTOCOL_PALETTE_DARK[key] : PROTOCOL_PALETTE_LIGHT[key];
  }
  return {
    key: "default",
    label: protocol?.trim() || "自定义协议",
    bar: derived.colors.accent,
    bg: derived.tintAccent,
    fg: derived.colors.accent,
  };
}
