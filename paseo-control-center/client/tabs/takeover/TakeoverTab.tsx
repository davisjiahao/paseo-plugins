import { useCallback, useEffect, useMemo, useState } from "react"; // 引入 React 状态与记忆化钩子
import { Pressable, Text, useWindowDimensions, View } from "react-native"; // 引入 React Native 核心组件与窗口尺寸钩子
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标组件
import { cliScanRpc, cliSnapshotsRpc } from "../../../shared/rpc"; // 引入只读扫描与快照查询 RPC
import type { ClientTabProps, ManagedTargetId, SnapshotSummary, TargetInspection } from "../../../shared/types"; // 引入共享领域类型
import { shellStyles } from "../../shell/styles"; // 引入共享壳层样式
import { getTargetStatusMeta, isCompactViewport, resolveThemeToneColor } from "../../shell/tokens"; // 引入共享设计 Token 与全中文状态映射

// 改动原因：新建独立第 2 Tab TakeoverTab 承接 6 大受管 CLI 接管矩阵；业务背景：消除原页面底部常驻 6 卡负担，使非接管 Tab 专注各自业务并支持独立深链直达（03 §6.2 / T03）；影响范围：client/tabs/takeover/

export interface TakeoverTabProps extends ClientTabProps { // 支持由壳层注入共享扫描状态，亦支持独立挂载时自拉取
  readonly targets?: readonly TargetInspection[]; // 壳层共享的 6 目标探测列表
  readonly snapshots?: readonly SnapshotSummary[]; // 壳层共享的快照清单
  readonly restoreBanner?: string | null; // 最近一次还原结果提示横幅
  readonly onPreviewTakeover?: (target: TargetInspection) => void; // 打开接管预览弹窗回调
  readonly onRestoreTarget?: (target: TargetInspection, snapshot: SnapshotSummary) => void | Promise<void>; // 执行一键还原回调
}

export function TakeoverTab({ // 工具接管专页主组件
  theme,
  onRefreshRuntime,
  registerRefresh,
  targets: providedTargets,
  snapshots: providedSnapshots,
  restoreBanner = null,
  onPreviewTakeover,
  onRestoreTarget,
}: TakeoverTabProps) {
  const { width: windowWidth } = useWindowDimensions(); // 监听当前窗口宽度
  const compact = isCompactViewport(undefined, windowWidth); // 统一紧凑视口判断
  const scanCliTargets = useRpc(cliScanRpc); // 独立挂载兜底扫描 RPC
  const fetchSnapshots = useRpc(cliSnapshotsRpc); // 独立挂载兜底快照 RPC

  const [localTargets, setLocalTargets] = useState<TargetInspection[]>([]); // 独立挂载本地探测缓存
  const [localSnapshots, setLocalSnapshots] = useState<SnapshotSummary[]>([]); // 独立挂载本地快照缓存

  const isControlledByShell = providedTargets !== undefined; // 区分由 ControlCenterScreen 共享驱动还是独立挂载
  const targets = isControlledByShell ? providedTargets : localTargets;
  const snapshots = providedSnapshots ?? localSnapshots;

  const refreshStandalone = useCallback(async () => { // 独立挂载时或统一刷新回调触发扫描
    if (isControlledByShell) {
      onRefreshRuntime(); // 由壳层统一 refreshAll 同步刷新，避免重复发 RPC
      return;
    }
    const [scanRes, snapRes] = await Promise.all([scanCliTargets({}), fetchSnapshots({})]); // 仅独立挂载时自行拉取
    setLocalTargets(scanRes.targets);
    setLocalSnapshots(snapRes.snapshots);
  }, [fetchSnapshots, isControlledByShell, onRefreshRuntime, scanCliTargets]);

  useEffect(() => { // 独立挂载时首屏拉取数据；非独立时由壳层直接管理，避免双重扫描
    if (!isControlledByShell) {
      void refreshStandalone();
    }
  }, [isControlledByShell, refreshStandalone]);

  useEffect(() => { // 向壳层统一刷新按钮注册回调（仅在非壳层托管或需要补充触发时启用）
    if (!registerRefresh || isControlledByShell) return; // 壳层驱动模式下 refreshAll 已包含 cli.scan 与 cli.snapshots
    return registerRefresh(refreshStandalone);
  }, [isControlledByShell, refreshStandalone, registerRefresh]);

  const latestSnapshotByTarget = useMemo(() => { // 为每个受管目标索引最新一份可还原的 takeover 源快照
    const map = new Map<ManagedTargetId, SnapshotSummary>();
    for (const snap of snapshots) {
      if (snap.kind !== "takeover") continue; // 仅取接管前像作为默认一键还原入口
      if (!map.has(snap.targetId)) {
        map.set(snap.targetId, snap);
      }
    }
    return map;
  }, [snapshots]);

  const takenOverCount = useMemo(() => targets.filter((item) => item.status === "TakenOver").length, [targets]); // 统计已接管数量

  return (
    <View
      testID="pcc-takeover-tab"
      style={[
        shellStyles.sectionCard,
        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
      ]}
    >
      <View style={shellStyles.targetRowHeader}>
        <View style={{ gap: 2 }}>
          <Text style={[shellStyles.sectionTitle, { color: theme.colors.foreground }]}>
            工具接管（{takenOverCount}/{targets.length || 6}）
          </Text>
          <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
            覆盖 Antigravity、Codex CLI、Claude Code、Pi Agent、OpenCode 与 Paseo Host；写前强制脱敏预览与快照备份
          </Text>
        </View>
      </View>

      {restoreBanner && (
        <View
          testID="pcc-restore-result"
          style={[
            shellStyles.banner,
            { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Text style={[shellStyles.subtitleText, { color: theme.colors.foreground }]}>{restoreBanner}</Text>
        </View>
      )}

      <View style={shellStyles.targetGrid}>
        {targets.map((target) => {
          const meta = getTargetStatusMeta(target.status); // 解析统一全中文状态徽标
          const toneColor = resolveThemeToneColor(theme, meta.tone); // 解析宿主主题语义色
          const latestSnapshot = latestSnapshotByTarget.get(target.targetId); // 查找最新可还原源快照

          return (
            <View
              key={target.targetId}
              testID={`pcc-target-row-${target.targetId}`}
              style={[
                shellStyles.targetRow,
                compact ? shellStyles.targetCardCompact : shellStyles.targetCardWide,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <View style={shellStyles.targetRowHeader}>
                <Text
                  numberOfLines={1}
                  style={[shellStyles.sectionTitle, { color: theme.colors.foreground, flexShrink: 1 }]}
                >
                  {target.displayName}
                </Text>
                <View
                  testID={`pcc-target-status-${target.targetId}`}
                  style={[
                    shellStyles.badge,
                    { borderColor: toneColor, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Text style={[shellStyles.badgeText, { color: toneColor }]}>{meta.label}</Text>
                </View>
              </View>

              <View style={shellStyles.targetRowHeader}>
                <Text
                  numberOfLines={1}
                  style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted, flexShrink: 1 }]}
                >
                  {target.applicableDimensions.join(" · ")}
                  {target.magpieRefs.length > 0 ? ` · Magpie ${target.magpieRefs.length}` : ""}
                  {target.parseErrors.length > 0 ? " · 解析错误" : ""}
                </Text>

                <View style={shellStyles.actionRow}>
                  <Pressable
                    testID={`pcc-preview-btn-${target.targetId}`}
                    accessibilityRole="button"
                    onPress={() => onPreviewTakeover?.(target)}
                    style={[
                      shellStyles.button,
                      { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <Text style={[shellStyles.buttonText, { color: theme.colors.accent }]}>
                      {compact ? "接管" : "预览接管"}
                    </Text>
                  </Pressable>

                  {latestSnapshot && (
                    <Pressable
                      testID={`pcc-restore-btn-${target.targetId}`}
                      accessibilityRole="button"
                      onPress={() => {
                        void onRestoreTarget?.(target, latestSnapshot); // 触发双前像一键还原
                      }}
                      style={[
                        shellStyles.button,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                      ]}
                    >
                      <Icon name="RotateCcw" size={13} color={theme.colors.foreground} />
                      <Text style={[shellStyles.buttonText, { color: theme.colors.foreground }]}>
                        {compact ? "还原" : "一键还原"}
                      </Text>
                    </Pressable>
                  )}
                </View>
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
}
