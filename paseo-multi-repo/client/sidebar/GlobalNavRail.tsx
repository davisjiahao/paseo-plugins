import { useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { withHexAlpha, type AtriumPalette } from "./atrium-primitives";
import { GLOBAL_NAV_RAIL_WIDTH, type GlobalNavRailItem } from "./host-nav-rail";

export interface GlobalNavRailProps {
  readonly items: readonly GlobalNavRailItem[];
  /** 宿主 `[data-testid="sidebar-nav-scroll"]` 是否存在；决定底部切换开关是否展示。 */
  readonly hostNavAvailable: boolean;
  /** 当前是否处于工作台态（非外部插件页）。 */
  readonly workspacesActive: boolean;
  /** 当前激活的外部宿主全局模块 ID（null 表示处于工作台态）。 */
  readonly activeExternalId: string | null;
  /** 宿主原生纵向大菜单当前是否已展开（true=展开可见，此时隐藏竖栏镜像图标杜绝双显）。 */
  readonly hostMenuExpanded: boolean;
  /** 点击最左侧顶部「工作台」图标：恢复第二列并切回工作台主视图。 */
  readonly onSelectWorkspaces: () => void;
  /** 点击外部全局模块图标：触发活 DOM 导航并自动收起第二列让右侧 100% 铺满。 */
  readonly onSelectExternalItem: (item: GlobalNavRailItem) => void;
  /** 底部唯一双向原生菜单切换开关。 */
  readonly onToggleHostMenu: () => void;
  readonly palette: AtriumPalette;
}

/**
 * V4 最左侧固定 40px 竖向纯图标栏（延续 macOS/Orca 高级克制感）：
 * - 顶位固定「工作台」入口（Layers）+ 20px 轻分隔线；
 * - 收起原生菜单时展示去重后的真实宿主全局模块图标（0 重复 Eye、0 空心圆、0 冗余机器人/建区）；
 * - 展开原生菜单时自动隐藏镜像全局图标（绝不上下/左右双显），底部开关高亮可一键收起；
 * - 所有图标均于 Web 端显式透出 `aria-selected` / `aria-expanded`，悬停右侧浮层 `zIndex: 9999` 绝不裁切。
 */
interface TooltipAnchorRect {
  readonly top: number;
  readonly right: number;
  readonly height: number;
}

export function GlobalNavRail({
  items,
  hostNavAvailable,
  workspacesActive,
  activeExternalId,
  hostMenuExpanded,
  onSelectWorkspaces,
  onSelectExternalItem,
  onToggleHostMenu,
  palette,
}: GlobalNavRailProps) {
  const [hoveredState, setHoveredState] = useState<{
    readonly key: string;
    readonly rect: TooltipAnchorRect | null;
  } | null>(null);
  const btnRefs = useRef<Record<string, { getBoundingClientRect?: () => TooltipAnchorRect } | null>>({});

  const hoveredKey = hoveredState?.key ?? null;
  const hoveredRect = hoveredState?.rect ?? null;

  const handleHoverIn = (key: string, event?: unknown) => {
    let rect: TooltipAnchorRect | null = null;
    if (Platform.OS === "web") {
      const ev = event as { currentTarget?: { getBoundingClientRect?: () => TooltipAnchorRect } } | undefined;
      const raw = ev?.currentTarget?.getBoundingClientRect?.() ?? btnRefs.current[key]?.getBoundingClientRect?.();
      if (raw && Number.isFinite(raw.top) && Number.isFinite(raw.right)) {
        rect = { top: raw.top, right: raw.right, height: raw.height };
      }
    }
    setHoveredState({ key, rect });
  };

  const handleHoverOut = (key: string) => {
    setHoveredState((prev) => (prev?.key === key ? null : prev));
  };

  const railBg = palette.dark ? withHexAlpha(palette.surface, 0.92) : "#F5F6F8";
  const activeBg = palette.dark ? withHexAlpha(palette.foreground, 0.12) : "#FFFFFF";
  const activeShadow =
    Platform.OS === "web"
      ? ({
          boxShadow: palette.dark
            ? "0 1px 3px rgba(0, 0, 0, 0.4), 0 0 0 1px rgba(255, 255, 255, 0.08)"
            : "0 1px 3px rgba(15, 23, 42, 0.12), 0 0 0 0.5px rgba(15, 23, 42, 0.06)",
        } as any)
      : undefined;

  const toggleLabel = hostMenuExpanded ? "收起原生菜单" : "展开原生菜单";

  return (
    <View
      testID="global-nav-icon-rail"
      style={[
        styles.rail,
        {
          width: GLOBAL_NAV_RAIL_WIDTH,
          backgroundColor: railBg,
          borderRightColor: palette.guide,
        },
      ]}
    >
      {/* 顶部区域：工作台入口 + 20px 分隔线 + 去重宿主全局模块图标（原生菜单展开时隐藏防双显） */}
      <View style={styles.topGroup}>
        {/* 顶位固定入口：工作台 */}
        <View style={styles.slotWrapper}>
          {workspacesActive ? (
            <View
              testID="global-nav-indicator-__workspace__"
              pointerEvents="none"
              style={[styles.activeIndicatorBar, { backgroundColor: palette.accent }]}
            />
          ) : null}
          <Pressable
            ref={(node) => {
              btnRefs.current.__workspace__ = node as { getBoundingClientRect?: () => TooltipAnchorRect } | null;
            }}
            testID="global-nav-item-__workspace__"
            accessibilityRole="tab"
            accessibilityLabel="工作台"
            accessibilityState={{ selected: workspacesActive }}
            {...(Platform.OS === "web" ? ({ "aria-selected": workspacesActive } as Record<string, unknown>) : undefined)}
            onPress={() => {
              setHoveredState(null);
              onSelectWorkspaces();
            }}
            onHoverIn={(event) => handleHoverIn("__workspace__", event)}
            onHoverOut={() => handleHoverOut("__workspace__")}
            style={({ pressed }) => [
              styles.iconBtn,
              workspacesActive
                ? [{ backgroundColor: activeBg }, activeShadow]
                : {
                    backgroundColor: pressed
                      ? palette.pressed
                      : hoveredKey === "__workspace__"
                        ? palette.hover
                        : "transparent",
                  },
            ]}
          >
            <Icon
              name="Layers"
              size={16}
              color={workspacesActive ? palette.accent : palette.muted}
            />
          </Pressable>
          {hoveredKey === "__workspace__" ? (
            <RailTooltip
              testID="global-nav-tooltip-__workspace__"
              text="工作台（Bots · 小队 · 工作区）"
              rect={hoveredRect}
              palette={palette}
            />
          ) : null}
        </View>

        {/* 20px 宽轻分隔线 */}
        {!hostMenuExpanded && items.length > 0 ? (
          <View style={[styles.divider, { backgroundColor: palette.guide }]} />
        ) : null}

        {/* 去重后的真实宿主全局模块图标（仅在原生菜单收起态展示，杜绝双显） */}
        {!hostMenuExpanded
          ? items.map((item) => {
              const isActive = activeExternalId === item.id;
              const isHovered = hoveredKey === item.id;
              return (
                <View key={item.id} style={styles.slotWrapper}>
                  {isActive ? (
                    <View
                      testID={`global-nav-indicator-${item.id}`}
                      pointerEvents="none"
                      style={[styles.activeIndicatorBar, { backgroundColor: palette.accent }]}
                    />
                  ) : null}
                  <Pressable
                    ref={(node) => {
                      btnRefs.current[item.id] = node as { getBoundingClientRect?: () => TooltipAnchorRect } | null;
                    }}
                    testID={`global-nav-item-${item.id}`}
                    accessibilityRole="tab"
                    accessibilityLabel={item.badge ? `${item.label} (${item.badge})` : item.label}
                    accessibilityState={{ selected: isActive }}
                    {...(Platform.OS === "web" ? ({ "aria-selected": isActive } as Record<string, unknown>) : undefined)}
                    onPress={() => {
                      setHoveredState(null);
                      onSelectExternalItem(item);
                    }}
                    onHoverIn={(event) => handleHoverIn(item.id, event)}
                    onHoverOut={() => handleHoverOut(item.id)}
                    style={({ pressed }) => [
                      styles.iconBtn,
                      isActive
                        ? [{ backgroundColor: activeBg }, activeShadow]
                        : {
                            backgroundColor: pressed
                              ? palette.pressed
                              : isHovered
                                ? palette.hover
                                : "transparent",
                          },
                    ]}
                  >
                    <Icon
                      name={item.icon}
                      size={16}
                      color={isActive ? palette.accent : palette.muted}
                    />
                    {item.badge ? (
                      <View
                        testID={`global-nav-badge-${item.id}`}
                        pointerEvents="none"
                        style={[
                          styles.unreadBadge,
                          {
                            backgroundColor: palette.accent,
                            borderColor: railBg,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[styles.unreadBadgeText, { color: palette.accentForeground }]}
                        >
                          {item.badge}
                        </Text>
                      </View>
                    ) : null}
                  </Pressable>
                  {isHovered ? (
                    <RailTooltip
                      testID={`global-nav-tooltip-${item.id}`}
                      text={item.badge ? `${item.label} · ${item.badge}` : item.label}
                      rect={hoveredRect}
                      palette={palette}
                    />
                  ) : null}
                </View>
              );
            })
          : null}
      </View>

      {/* 底部唯一双向原生菜单切换开关 */}
      {hostNavAvailable ? (
        <View style={styles.bottomGroup}>
          <View style={styles.slotWrapper}>
            <Pressable
              ref={(node) => {
                btnRefs.current.__toggle_host_nav__ = node as { getBoundingClientRect?: () => TooltipAnchorRect } | null;
              }}
              testID="sidebar-toggle-host-nav-btn"
              accessibilityRole="button"
              accessibilityLabel={toggleLabel}
              accessibilityState={{ expanded: hostMenuExpanded }}
              {...(Platform.OS === "web" ? ({ "aria-expanded": hostMenuExpanded } as Record<string, unknown>) : undefined)}
              onPress={() => {
                setHoveredState(null);
                onToggleHostMenu();
              }}
              onHoverIn={(event) => handleHoverIn("__toggle_host_nav__", event)}
              onHoverOut={() => handleHoverOut("__toggle_host_nav__")}
              style={({ pressed }) => [
                styles.iconBtn,
                {
                  borderWidth: hostMenuExpanded ? 1 : 0,
                  borderColor: hostMenuExpanded
                    ? withHexAlpha(palette.accent, palette.dark ? 0.55 : 0.4)
                    : "transparent",
                  backgroundColor: pressed
                    ? palette.pressed
                    : hostMenuExpanded
                      ? withHexAlpha(palette.accent, palette.dark ? 0.22 : 0.14)
                      : hoveredKey === "__toggle_host_nav__"
                        ? palette.hover
                        : "transparent",
                },
              ]}
            >
              <Icon
                name={hostMenuExpanded ? "ChevronsDownUp" : "PanelLeft"}
                size={15}
                color={hostMenuExpanded ? palette.accent : palette.muted}
              />
            </Pressable>
            {hoveredKey === "__toggle_host_nav__" ? (
              <RailTooltip
                testID="global-nav-tooltip-__toggle_host_nav__"
                text={toggleLabel}
                rect={hoveredRect}
                palette={palette}
              />
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

function RailTooltip({
  testID,
  text,
  rect,
  palette,
}: {
  readonly testID: string;
  readonly text: string;
  readonly rect: TooltipAnchorRect | null;
  readonly palette: AtriumPalette;
}) {
  // Web 端使用 fixed + 图标包围盒定位，确保宿主侧栏收窄至 40px 且 overflow: hidden 时 hover tooltip 仍完整浮出不被裁切
  const webStyle =
    Platform.OS === "web"
      ? ({
          whiteSpace: "nowrap",
          ...(rect
            ? {
                position: "fixed",
                left: Math.round(rect.right + 8),
                top: Math.round(rect.top + Math.max(0, (rect.height - 24) / 2)),
              }
            : null),
          boxShadow: palette.dark
            ? "0 4px 12px rgba(0, 0, 0, 0.45)"
            : "0 4px 12px rgba(15, 23, 42, 0.12)",
        } as any)
      : undefined;

  return (
    <View
      testID={testID}
      pointerEvents="none"
      style={[
        styles.tooltip,
        {
          borderColor: palette.guide,
          backgroundColor: palette.surface,
        },
        webStyle,
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          styles.tooltipText,
          { color: palette.foreground },
          Platform.OS === "web" ? ({ whiteSpace: "nowrap" } as any) : undefined,
        ]}
      >
        {text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  rail: {
    flexShrink: 0,
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 8,
    borderRightWidth: 1,
    overflow: "visible",
    zIndex: 50,
  },
  topGroup: {
    width: "100%",
    alignItems: "center",
    gap: 5,
    overflow: "visible",
  },
  bottomGroup: {
    width: "100%",
    alignItems: "center",
    paddingTop: 6,
    overflow: "visible",
  },
  slotWrapper: {
    width: "100%",
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
    overflow: "visible",
  },
  activeIndicatorBar: {
    position: "absolute",
    left: 0,
    top: 6,
    bottom: 6,
    width: 3,
    borderTopRightRadius: 2,
    borderBottomRightRadius: 2,
  },
  iconBtn: {
    width: 30,
    height: 30,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  divider: {
    width: 20,
    height: 1,
    marginVertical: 3,
    opacity: 0.8,
  },
  unreadBadge: {
    position: "absolute",
    top: -3,
    right: -3,
    minWidth: 14,
    height: 14,
    borderRadius: 7,
    paddingHorizontal: 3,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  unreadBadgeText: {
    fontSize: 9,
    fontWeight: "700",
    lineHeight: 11,
  },
  tooltip: {
    position: "absolute",
    left: GLOBAL_NAV_RAIL_WIDTH + 2,
    top: 3,
    zIndex: 9999,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  tooltipText: {
    fontSize: 11,
    fontWeight: "500",
  },
});
