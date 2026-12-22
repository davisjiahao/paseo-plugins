import { useEffect, useRef, type ReactNode } from "react";
import { Animated, Easing, Platform, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { type Bucket, URGENT, mostUrgent, agentBucket, workspaceBucket } from "./sidebar-status"; // 改动原因：从零 RN 纯模块导入状态桶类型与计算函数并重导出；业务背景：DEC-SSF001-02 消除与 sidebar-model 的重复定义；影响范围：atrium-primitives.tsx 与全部外部引用方

// 几何与配色常量像素级对齐本机 `atrium` 插件（`look.ts` / `marks.tsx` / `provider-icons.ts`）
export { type Bucket, URGENT, mostUrgent, agentBucket, workspaceBucket }; // 改动原因：原样重导出五符号保持既有组件/调用方导入零破坏；业务背景：DEC-SSF001-02；影响范围：atrium-primitives.tsx 外部消费方

export const TITLE_LINE = 20;
export const ROW = { minHeight: 36, paddingVertical: 8, gap: 2, lineGap: 4 } as const;
export const PROJECT = { gapBelow: 4, blockGap: 12 } as const;
export const INDENT = { step: 24 } as const;
export const CONNECT = { x0: 16, elbowY: ROW.paddingVertical + TITLE_LINE / 2 } as const;

export function connectorX(column: number): number {
  return CONNECT.x0 + column * INDENT.step;
}

export function slotX(depth: number): number {
  // 图标槽宽 16，居中对齐到下一个层级连接线列
  return connectorX(depth + 1) - 8;
}

export interface AtriumPalette {
  readonly dark: boolean;
  readonly background: string;
  readonly surface: string;
  readonly foreground: string;
  readonly muted: string;
  readonly idle: string;
  readonly guide: string;
  readonly hover: string;
  readonly pressed: string;
  readonly selected: string;
  readonly running: string;
  readonly warning: string;
  readonly danger: string;
  readonly success: string;
  readonly accent: string;
  readonly accentForeground: string;
  readonly worktrees: readonly string[];
}

const DOT = {
  dark: { success: "#35c264", danger: "#f7796d", warning: "#db932e", running: "#5caaf6" },
  light: { success: "#299f51", danger: "#f12e2f", warning: "#b37824", running: "#268ae0" },
} as const;

const WORKTREE_PALETTE = {
  dark: ["#7aa2f7", "#bb9af7", "#e0af68", "#73daca", "#f7768e", "#9ece6a", "#ff9e64", "#7dcfff"],
  light: ["#3b6fd4", "#8c4fd0", "#a8741a", "#1b8f7e", "#d03a5b", "#4f8a1c", "#cc5a14", "#1c82b0"],
} as const;

function parseRgb(color: string): [number, number, number] | null {
  const text = color.trim();
  const hex = /^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text);
  if (hex) {
    const h = hex[1]!;
    const full = h.length <= 4 ? [...h].map((c) => c + c).join("") : h;
    return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16)) as [number, number, number];
  }
  const fn = /^rgba?\(([^)]*)\)$/i.exec(text);
  if (!fn) return null;
  const parts = fn[1]!.split(/[\s,/]+/).filter(Boolean).slice(0, 3);
  if (parts.length < 3) return null;
  const channels = parts.map((part) => {
    const n = parseFloat(part);
    if (!Number.isFinite(n)) return NaN;
    return Math.max(0, Math.min(255, part.endsWith("%") ? (n / 100) * 255 : n));
  });
  return channels.some(Number.isNaN) ? null : (channels as [number, number, number]);
}

export function isDark(color: string): boolean {
  const rgb = parseRgb(color);
  if (!rgb) return true;
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] < 128;
}

export function withHexAlpha(color: string, alpha: number): string {
  const rgb = parseRgb(color);
  if (!rgb) return color;
  return `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${alpha})`;
}

export function createAtriumPalette(colors: PluginTheme["colors"]): AtriumPalette {
  const dark = isDark(colors.surface0);
  const dot = dark ? DOT.dark : DOT.light;
  return {
    dark,
    background: colors.surface0,
    surface: colors.surface1,
    foreground: colors.foreground,
    muted: colors.foregroundMuted,
    idle: colors.foregroundMuted,
    guide: colors.border,
    hover: colors.surface1,
    pressed: colors.surface2,
    selected: colors.surface2,
    running: dot.running,
    warning: dot.warning,
    danger: dot.danger,
    success: dot.success,
    accent: colors.accent,
    accentForeground: colors.accentForeground,
    worktrees: dark ? WORKTREE_PALETTE.dark : WORKTREE_PALETTE.light,
  };
}

/**
 * FNV-1a 8 色哈希：同一 worktree 路径/工作区 key 始终映射到固定色彩，供左侧竖条与药丸共用。
 */
export function worktreeColor(key: string, darkOrPalette: boolean | AtriumPalette = true): string {
  const swatches =
    typeof darkOrPalette === "boolean"
      ? darkOrPalette
        ? WORKTREE_PALETTE.dark
        : WORKTREE_PALETTE.light
      : darkOrPalette.worktrees;
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  }
  return swatches[(h >>> 0) % swatches.length]!;
}

/** 左侧 3px 彩色状态竖条，标识所属 worktree / 多仓聚合空间。 */
export function WorktreeBar({
  colorKey,
  color,
  dark = true,
}: {
  readonly colorKey?: string;
  readonly color?: string;
  readonly dark?: boolean;
}) {
  const resolved = color ?? worktreeColor(colorKey ?? "default", dark);
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        left: 2,
        top: 6,
        bottom: 6,
        width: 3,
        borderRadius: 2,
        backgroundColor: resolved,
        opacity: 0.85,
      }}
    />
  );
}

/** 细灰 L 形层级树连接线，严格对齐 `CONNECT` 与 `INDENT` 坐标。 */
export function TreeConnectors({
  continues,
  last,
  color,
}: {
  readonly continues: readonly boolean[];
  readonly last: boolean;
  readonly color: string;
}) {
  const own = continues.length;
  const x = (column: number) => connectorX(column) - 0.5;
  const tick = slotX(own) - connectorX(own) - 2;
  return (
    <>
      {continues.map((on, column) =>
        on ? (
          <View
            key={column}
            pointerEvents="none"
            style={{
              position: "absolute",
              left: x(column),
              top: -2,
              bottom: -2,
              width: 1,
              backgroundColor: color,
            }}
          />
        ) : null,
      )}
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          left: x(own),
          top: -2,
          width: 1,
          backgroundColor: color,
          ...(last ? { height: CONNECT.elbowY + 2.5 } : { bottom: -2 }),
        }}
      />
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          left: x(own),
          top: CONNECT.elbowY - 0.5,
          width: tick,
          height: 1,
          backgroundColor: color,
        }}
      />
    </>
  );
}

/** 项目分组头折叠箭头下方连接到首行会话的 1px 引导竖线。 */
export function ProjectConnectorStub({ color }: { readonly color: string }) {
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        left: CONNECT.x0 - 0.5,
        top: ROW.minHeight / 2 + 9,
        height: ROW.minHeight / 2 - 9 + PROJECT.gapBelow + 2,
        width: 1,
        backgroundColor: color,
      }}
    />
  );
}

function SpinningStatusArc({ color }: { readonly color: string }) {
  const spin = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 900,
        easing: Easing.linear,
        useNativeDriver: Platform.OS !== "web",
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [spin]);

  const rotate = spin.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  const circle = { width: 12, height: 12, borderRadius: 6, borderWidth: 1.5 } as const;

  return (
    <View style={{ width: 14, height: 14, alignItems: "center", justifyContent: "center" }}>
      <View style={{ ...circle, position: "absolute", borderColor: color, opacity: 0.3 }} />
      <Animated.View style={{ position: "absolute", width: 12, height: 12, transform: [{ rotate }] }}>
        <View style={{ ...circle, borderColor: "transparent", borderTopColor: color, opacity: 0.95 }} />
      </Animated.View>
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
    </View>
  );
}

/** 状态指示环/点：运行中同心蓝圈动画 / 完成提示绿点 / 待输入橙点 / 失败红点 / 静默灰点。 */
export function StatusRing({
  bucket,
  palette,
}: {
  readonly bucket: Bucket;
  readonly palette: AtriumPalette;
}) {
  let mark: ReactNode;
  if (bucket === "running") {
    mark = <SpinningStatusArc color={palette.running} />;
  } else if (bucket === "needs_input") {
    mark = (
      <View
        style={{
          width: 8,
          height: 8,
          borderRadius: 4,
          backgroundColor: palette.warning,
        }}
      />
    );
  } else {
    const color =
      bucket === "failed"
        ? palette.danger
        : bucket === "attention"
          ? palette.success
          : palette.idle;
    mark = (
      <View
        style={{
          width: 6,
          height: 6,
          borderRadius: 3,
          backgroundColor: color,
          opacity: bucket === "done" ? 0.35 : 1,
        }}
      />
    );
  }

  return (
    <View style={{ width: 16, height: TITLE_LINE, alignItems: "center", justifyContent: "center" }}>
      {mark}
    </View>
  );
}

/* 状态分桶实现已迁移至 ./sidebar-status 并于文件顶部原样重导出，保持外部调用零破坏。 */

/** 分支名 + 同色浅底圆角边框 worktree 名称药丸（如 `[exotic-ja...]`）。 */
export function WorktreeBadge({
  branch,
  worktreeName,
  colorKey,
  tone = "linked",
  palette,
}: {
  readonly branch: string;
  readonly worktreeName?: string | null;
  readonly colorKey: string;
  readonly tone?: "linked" | "quiet";
  readonly palette: AtriumPalette;
}) {
  const linked = tone === "linked" && Boolean(worktreeName);
  const color = linked ? worktreeColor(colorKey, palette) : palette.muted;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        minWidth: 0,
        maxWidth: "100%",
        overflow: "hidden",
      }}
    >
      <View style={{ flexShrink: 0 }}>
        <Icon name={linked ? "FolderGit2" : "GitBranch"} size={12} color={color} />
      </View>
      <Text
        numberOfLines={1}
        style={{
          flexShrink: 4,
          minWidth: 0,
          color,
          fontSize: 12,
          opacity: linked ? 1 : 0.85,
        }}
      >
        {branch}
      </Text>
      {worktreeName ? (
        <View
          style={{
            flexShrink: 1,
            minWidth: 24,
            maxWidth: 112,
            paddingHorizontal: 5,
            paddingVertical: 1,
            borderRadius: 4,
            borderWidth: 1,
            borderColor: color,
            backgroundColor: withHexAlpha(color, palette.dark ? 0.14 : 0.1),
          }}
        >
          <Text numberOfLines={1} style={{ color, fontSize: 11 }}>
            {worktreeName}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const LT = "\u003C";

const buildSvg = (viewBox: string, body: string, extraAttrs = "") =>
  `${LT}svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" fill="currentColor"${extraAttrs}>${body}${LT}/svg>`;

const svgPath = (attrs: string) => `${LT}path ${attrs}/>`;

const CODEX_SVG = buildSvg(
  "0 0 24 24",
  svgPath(
    'fill-rule="evenodd" d="M21.55 10.004a5.416 5.416 0 00-.478-4.501c-1.217-2.09-3.662-3.166-6.05-2.66A5.59 5.59 0 0010.831 1C8.39.995 6.224 2.546 5.473 4.838A5.553 5.553 0 001.76 7.496a5.487 5.487 0 00.691 6.5 5.416 5.416 0 00.477 4.502c1.217 2.09 3.662 3.165 6.05 2.66A5.586 5.586 0 0013.168 23c2.443.006 4.61-1.546 5.361-3.84a5.553 5.553 0 003.715-2.66 5.488 5.488 0 00-.693-6.497v.001zm-8.381 11.558a4.199 4.199 0 01-2.675-.954c.034-.018.093-.05.132-.074l4.44-2.53a.71.71 0 00.364-.623v-6.176l1.877 1.069c.02.01.033.029.036.05v5.115c-.003 2.274-1.87 4.118-4.174 4.123zM4.192 17.78a4.059 4.059 0 01-.498-2.763c.032.02.09.055.131.078l4.44 2.53c.225.13.504.13.73 0l5.42-3.088v2.138a.068.068 0 01-.027.057L9.9 19.288c-1.999 1.136-4.552.46-5.707-1.51h-.001zM3.023 8.216A4.15 4.15 0 015.198 6.41l-.002.151v5.06a.711.711 0 00.364.624l5.42 3.087-1.876 1.07a.067.067 0 01-.063.005l-4.489-2.559c-1.995-1.14-2.679-3.658-1.53-5.63h.001zm15.417 3.54l-5.42-3.088L14.896 7.6a.067.067 0 01.063-.006l4.489 2.557c1.998 1.14 2.683 3.662 1.529 5.633a4.163 4.163 0 01-2.174 1.807V12.38a.71.71 0 00-.363-.623zm1.867-2.773a6.04 6.04 0 00-.132-.078l-4.44-2.53a.731.731 0 00-.729 0l-5.42 3.088V7.325a.068.068 0 01.027-.057L14.1 4.713c2-1.137 4.555-.46 5.707 1.513.487.833.664 1.809.499 2.757h.001zm-11.741 3.81l-1.877-1.068a.065.065 0 01-.036-.051V6.559c.001-2.277 1.873-4.122 4.181-4.12.976 0 1.92.338 2.671.954-.034.018-.092.05-.131.073l-4.44 2.53a.71.71 0 00-.365.623l-.003 6.173v.002zm1.02-2.168L12 9.25l2.414 1.375v2.75L12 14.75l-2.415-1.375v-2.75z"',
  ),
);

const ANTIGRAVITY_SVG = buildSvg(
  "0 0 24 24",
  svgPath(
    'transform="translate(12 12) scale(0.24) translate(-55.738 -56.945)" d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z"',
  ),
);

const CLAUDE_BOT_SVG = (() => {
  const art = [" ▐▛███▜▌ ", "▝▜█████▛▘", "  ▘▘ ▝▝  "];
  const cells: Record<string, readonly number[]> = {
    " ": [0, 0, 0, 0],
    "█": [1, 1, 1, 1],
    "▐": [0, 1, 0, 1],
    "▌": [1, 0, 1, 0],
    "▛": [1, 1, 1, 0],
    "▜": [1, 1, 0, 1],
    "▝": [0, 1, 0, 0],
    "▘": [1, 0, 0, 0],
  };
  const rects: string[] = [];
  art.forEach((line, row) => {
    [...line].forEach((ch, col) => {
      const [tl, tr, bl, br] = cells[ch] ?? cells[" "]!;
      const x = col * 2;
      const y = row * 4;
      if (tl) rects.push(`M${x} ${y}h1v2h-1z`);
      if (tr) rects.push(`M${x + 1} ${y}h1v2h-1z`);
      if (bl) rects.push(`M${x} ${y + 2}h1v2h-1z`);
      if (br) rects.push(`M${x + 1} ${y + 2}h1v2h-1z`);
    });
  });
  return buildSvg("0 -3 18 18", svgPath(`d="${rects.join("")}"`), ' shape-rendering="crispEdges"');
})();

interface ProviderMarkSpec {
  readonly svg: string;
  readonly color: string | null;
}

const PROVIDER_MARKS: Readonly<Record<string, ProviderMarkSpec>> = {
  claude: { svg: CLAUDE_BOT_SVG, color: "#d97757" },
  codex: { svg: CODEX_SVG, color: null },
  antigravity: { svg: ANTIGRAVITY_SVG, color: "#3186ff" },
  agy: { svg: ANTIGRAVITY_SVG, color: "#3186ff" },
};

export function resolveProviderMark(provider: string): ProviderMarkSpec | null {
  const id = provider.trim().toLowerCase();
  if (!id) return null;
  if (PROVIDER_MARKS[id]) return PROVIDER_MARKS[id]!;
  const base = id.split(/[-_/.:\s]/)[0] ?? "";
  return PROVIDER_MARKS[base] ?? null;
}

/** Provider 图标（Claude / Codex / Antigravity），未知 provider 优雅降级为通用 Bot 图标。 */
export function ProviderMark({
  provider,
  palette,
}: {
  readonly provider: string;
  readonly palette: AtriumPalette;
}) {
  const spec = resolveProviderMark(provider);
  return (
    <View
      accessible
      accessibilityLabel={provider}
      style={{ width: 16, height: TITLE_LINE, alignItems: "center", justifyContent: "center" }}
    >
      {spec ? (
        <Icon icon={{ svg: spec.svg }} size={15} color={spec.color ?? palette.muted} />
      ) : (
        <Icon name="Bot" size={14} color={palette.muted} />
      )}
    </View>
  );
}

/** 等宽数字 `+add -del` 变更统计（V3 P1-1：强制单行不折行，绝不出现 `+0` / `-0` 两行压叠）。 */
export function DiffStat({
  additions,
  deletions,
  palette,
}: {
  readonly additions: number | null | undefined;
  readonly deletions: number | null | undefined;
  readonly palette: AtriumPalette;
}) {
  if (additions === null || additions === undefined || deletions === null || deletions === undefined) {
    return null;
  }
  const webNoWrap = Platform.OS === "web" ? ({ whiteSpace: "nowrap" } as any) : undefined;
  return (
    <View
      testID="diff-stat"
      style={{
        flexDirection: "row",
        flexWrap: "nowrap",
        flexShrink: 0,
        alignItems: "center",
      }}
    >
      <Text
        numberOfLines={1}
        style={[
          {
            color: palette.success,
            fontSize: 12,
            lineHeight: TITLE_LINE,
            fontVariant: ["tabular-nums"],
            flexShrink: 0,
          },
          webNoWrap,
        ]}
      >
        +{additions}
      </Text>
      <Text
        numberOfLines={1}
        style={[
          {
            color: palette.danger,
            fontSize: 12,
            lineHeight: TITLE_LINE,
            fontVariant: ["tabular-nums"],
            flexShrink: 0,
          },
          webNoWrap,
        ]}
      >
        {" "}
        -{deletions}
      </Text>
    </View>
  );
}
