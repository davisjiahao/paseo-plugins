import { useCallback, useEffect, useMemo, useState } from "react"; // 引入 React 状态、记忆化与副作用钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 React Native 基础组件（无 DOM lib）
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一图标与提示吐司
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型
import { retirementSelfCheckRpc, retirementStatusRpc } from "../../../shared/rpc"; // 引入 T0 冻结退场自检与状态 RPC 契约
import type { DimensionStatus, RuntimeStatusView, TargetInspection } from "../../../shared/types"; // 引入运行态、目标探测与维度状态类型
import { IconActionButton, LoadingSkeleton, StatusPill } from "../../shell/primitives"; // 引入 T01 公共无重描边 UI 原语
import { derivePccTheme, getToneTint } from "../../shell/theme-derive"; // 引入亮/暗派生色引擎
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  getTargetStatusMeta,
  type SemanticTone,
} from "../../shell/tokens"; // 引入全局设计 Token 与全中文目标状态映射

// 改动原因：T03b 全面升级 Magpie 退场面板 RetirementPanel：全量接入 tokens.ts + theme-derive.ts + StatusPill + LoadingSkeleton 消除硬编码字号/圆角，用 getTargetStatusMeta 彻底替换裸英文 target.status，并将 providers/mcp 维度状态升级为柔和中文微徽标；影响范围：client/tabs/hooks/RetirementPanel.tsx

export interface RetirementPanelProps { // RetirementPanel 组件入参
  readonly theme: PluginTheme; // 宿主主题色板
  readonly runtimeStatus: RuntimeStatusView; // 当前运行态（端口与 Token 纪元变更触发重刷）
  readonly refreshToken: number; // 父组件下发的刷新序号
}

interface RetirementStatusView { // pcc.retirement.status 返回结构
  readonly safeToRetire: boolean;
  readonly activePort: number;
  readonly blockers: Array<{
    readonly kind: "target_magpie_ref" | "target_drift_or_unverified" | "target_parse_error" | "enabled_magpie_mcp";
    readonly targetOrServerId: string;
    readonly detail: string;
  }>;
  readonly targets: TargetInspection[];
  readonly unmanagedMagpieClients: string[];
}

function blockerKindLabel(kind: RetirementStatusView["blockers"][number]["kind"]): string { // 阻断类型中文标签映射
  switch (kind) {
    case "target_magpie_ref":
      return "Magpie 残留引用";
    case "target_drift_or_unverified":
      return "漂移或未通过当前自检";
    case "target_parse_error":
      return "配置语法损坏";
    case "enabled_magpie_mcp":
      return "启用中 3425 MCP 上游";
  }
}

function getDimensionStatusDisplay( // 将单维度英文枚举映射为清晰中文状态与柔和语义色
  dim: "providers" | "mcp",
  dimStatus: DimensionStatus,
): { readonly label: string; readonly tone: SemanticTone } {
  const dimName = dim === "providers" ? "模型路由" : "MCP 网关";
  switch (dimStatus) {
    case "taken_over":
      return { label: `${dimName} 已接管`, tone: "success" };
    case "magpie_managed":
      return { label: `${dimName} 待迁移`, tone: "warning" };
    case "drifted":
      return { label: `${dimName} 配置漂移`, tone: "danger" };
    case "parse_error":
      return { label: `${dimName} 解析错误`, tone: "danger" };
    case "missing":
      return { label: `${dimName} 未检测到`, tone: "muted" };
    case "not_applicable":
      return { label: `${dimName} 不适用`, tone: "muted" };
    default:
      return { label: `${dimName} 未接管`, tone: "muted" };
  }
}

export function RetirementPanel({ theme, runtimeStatus, refreshToken }: RetirementPanelProps) { // Magpie 退场自检与清单面板
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const toast = useToast();
  const fetchRetirementStatus = useRpc(retirementStatusRpc);
  const runSelfCheck = useRpc(retirementSelfCheckRpc);

  const [status, setStatus] = useState<RetirementStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const loadStatus = useCallback(async () => { // 只读刷新退场清单（0 磁盘写入）
    setLoading(true);
    setErrorText(null);
    try {
      const res = await fetchRetirementStatus({});
      setStatus(res);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "加载 Magpie 退场清单失败");
    } finally {
      setLoading(false);
    }
  }, [fetchRetirementStatus]);

  useEffect(() => { // 挂载或端口/Token 纪元/父刷新信号变化时重新只读拉取
    void loadStatus();
  }, [loadStatus, refreshToken, runtimeStatus.activePort, runtimeStatus.gatewayTokenEpoch, runtimeStatus.configVersion]);

  const handleRunSelfCheck = useCallback(async () => { // 触发 6 目标实时连通自检并立即刷新退场清单
    setChecking(true);
    setErrorText(null);
    try {
      const checkRes = await runSelfCheck({});
      setLastCheckedAt(checkRes.checkedAt);
      const passedCount = checkRes.results.filter((r) => r.ok).length;
      toast.show(`退场自检完成：${passedCount}/${checkRes.results.length} 项通过（端口 ${checkRes.activePort}）`, {
        variant: passedCount === checkRes.results.length ? "success" : "warning",
      });
      await loadStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "执行退场自检失败";
      setErrorText(msg);
      toast.error(msg);
    } finally {
      setChecking(false);
    }
  }, [loadStatus, runSelfCheck, toast]);

  const activePort = status?.activePort ?? runtimeStatus.activePort ?? runtimeStatus.configuredPort;

  return (
    <View
      testID="pcc-retirement-panel"
      style={[
        styles.card,
        {
          borderColor: derived.borderSubtle,
          backgroundColor: theme.colors.surface1,
        },
      ]}
    >
      {/* 1. 面板头部与自检/刷新按钮 */}
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Icon name="ShieldCheck" size={17} color={theme.colors.accent} />
          <View style={styles.titleTextWrap}>
            <View style={styles.titleLine}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                Magpie 安全退场清单
              </Text>
              {status && (
                <StatusPill
                  theme={theme}
                  label={
                    status.safeToRetire
                      ? "可安全退场"
                      : `${status.blockers.length} 项阻断`
                  }
                  tone={status.safeToRetire ? "success" : "warning"}
                  testID="pcc-retirement-summary-pill"
                />
              )}
            </View>
            <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
              仅只读核查，严禁自动停用 Magpie · 端口 127.0.0.1:{activePort} · Token 纪元 #
              {runtimeStatus.gatewayTokenEpoch}
              {lastCheckedAt ? ` · 上次自检 ${lastCheckedAt}` : ""}
            </Text>
          </View>
        </View>

        <View style={styles.actionRow}>
          <Pressable
            testID="pcc-retirement-self-check-btn"
            accessibilityRole="button"
            disabled={checking}
            onPress={() => {
              void handleRunSelfCheck();
            }}
            style={({ pressed }) => [
              styles.primarySoftBtn,
              {
                backgroundColor: derived.tintAccent,
                opacity: checking ? 0.55 : pressed ? 0.78 : 1,
              },
            ]}
          >
            <Icon name="Activity" size={13} color={theme.colors.accent} />
            <Text style={[styles.buttonText, { color: theme.colors.accent }]}>
              {checking ? "自检中..." : "执行连通自检"}
            </Text>
          </Pressable>

          <IconActionButton
            theme={theme}
            icon="RefreshCw"
            label={loading ? "刷新中..." : "刷新清单"}
            size={13}
            disabled={loading}
            accessibilityLabel="刷新 Magpie 退场清单"
            testID="pcc-retirement-refresh-btn"
            onPress={() => {
              void loadStatus();
            }}
          />
        </View>
      </View>

      {errorText && (
        <View
          accessibilityRole="alert"
          style={[
            styles.banner,
            {
              borderColor: derived.borderSubtle,
              backgroundColor: derived.tintDanger,
            },
          ]}
        >
          <Text style={[styles.bodyText, { color: theme.colors.statusDanger }]}>{errorText}</Text>
        </View>
      )}

      {/* 首屏柔和加载骨架 */}
      {loading && !status && (
        <LoadingSkeleton
          theme={theme}
          lines={4}
          testID="pcc-retirement-loading-skeleton"
        />
      )}

      {/* 2. 安全退场横幅：严格仅在 safeToRetire === true 时渲染（TC-024 / TC-025） */}
      {status?.safeToRetire === true && (
        <View
          testID="pcc-retirement-safe-banner"
          accessibilityRole="summary"
          style={[
            styles.banner,
            {
              borderColor: derived.borderSubtle,
              backgroundColor: derived.tintSuccess,
            },
          ]}
        >
          <View style={styles.titleLine}>
            <Icon name="CheckCircle2" size={15} color={theme.colors.statusSuccess} />
            <Text style={[styles.bannerTitle, { color: theme.colors.statusSuccess }]}>
              已满足安全退场条件
            </Text>
          </View>
          <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
            全部已接管目标均已通过当前端口与 Token 纪元指纹自检，且无活动 Magpie 3425 引用或启用中的 3425 MCP 上游。请按需人工手动停用 Magpie；本插件不会自动停止、修改或删除 Magpie 进程与 ~/.config/magpie/ 目录。
          </Text>
        </View>
      )}

      {/* 3. 阻断项列表：safeToRetire === false 时逐条展示阻断类别与详情 */}
      {status && !status.safeToRetire && (
        <View
          testID="pcc-retirement-blockers"
          style={[
            styles.banner,
            {
              borderColor: derived.borderSubtle,
              backgroundColor: derived.tintWarning,
            },
          ]}
        >
          <View style={styles.titleLine}>
            <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
            <Text style={[styles.bannerTitle, { color: theme.colors.statusWarning }]}>
              尚未满足退场条件（{status.blockers.length} 项阻断）
            </Text>
          </View>
          {status.blockers.map((blocker, idx) => (
            <View
              key={`${blocker.kind}-${blocker.targetOrServerId}-${idx}`}
              style={[styles.blockerRow, { borderTopColor: derived.borderSubtle }]}
            >
              <View style={styles.blockerHead}>
                <StatusPill
                  theme={theme}
                  label={blockerKindLabel(blocker.kind)}
                  tone="danger"
                  showDot={false}
                />
                <Text style={[styles.blockerTarget, { color: theme.colors.foreground }]}>
                  {blocker.targetOrServerId}
                </Text>
              </View>
              <Text style={[styles.captionText, { color: theme.colors.foreground }]}>
                {blocker.detail}
              </Text>
            </View>
          ))}
        </View>
      )}

      {/* 4. 未纳管 Magpie 客户端单列提醒（来自只读 ~/.config/magpie/library.json） */}
      {status && status.unmanagedMagpieClients.length > 0 && (
        <View
          testID="pcc-retirement-unmanaged-clients"
          style={[
            styles.banner,
            {
              borderColor: derived.borderSubtle,
              backgroundColor: theme.colors.surface2,
            },
          ]}
        >
          <View style={styles.titleLine}>
            <Icon name="Info" size={14} color={theme.colors.foregroundMuted} />
            <Text style={[styles.bannerTitle, { color: theme.colors.foreground }]}>
              未纳管外部 Magpie 客户端提醒（不阻断，停用 Magpie 前请人工核查）
            </Text>
          </View>
          <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
            {status.unmanagedMagpieClients.join("、")}
          </Text>
        </View>
      )}

      {/* 5. 6 受管目标维度状态概览（全中文状态与柔和微徽标） */}
      {status && (
        <View style={styles.targetGrid}>
          {status.targets.map((target) => {
            const targetMeta = getTargetStatusMeta(target.status);
            const providerDim = getDimensionStatusDisplay(
              "providers",
              target.dimensionStatuses.providers,
            );
            const mcpDim = getDimensionStatusDisplay("mcp", target.dimensionStatuses.mcp);

            return (
              <View
                key={target.targetId}
                testID={`pcc-retirement-target-${target.targetId}`}
                style={[
                  styles.targetItem,
                  {
                    borderColor: derived.borderSubtle,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <View style={styles.headerRow}>
                  <View style={styles.titleLine}>
                    <Text style={[styles.targetName, { color: theme.colors.foreground }]}>
                      {target.displayName}
                    </Text>
                    <Text style={[styles.targetIdText, { color: theme.colors.foregroundMuted }]}>
                      {target.targetId}
                    </Text>
                  </View>
                  <StatusPill
                    theme={theme}
                    label={targetMeta.label}
                    tone={targetMeta.tone}
                    testID={`pcc-retirement-target-status-${target.targetId}`}
                  />
                </View>

                <View style={styles.dimRow}>
                  {[providerDim, mcpDim].map((dimItem) => {
                    const palette =
                      dimItem.tone === "muted" ? null : getToneTint(derived, dimItem.tone);
                    return (
                      <View
                        key={dimItem.label}
                        style={[
                          styles.dimBadge,
                          {
                            backgroundColor: palette ? palette.bg : theme.colors.surface2,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.dimBadgeText,
                            {
                              color: palette ? palette.fg : theme.colors.foregroundMuted,
                            },
                          ]}
                        >
                          {dimItem.label}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({ // 全量采用 tokens.ts 的纯 React Native 样式表（零硬编码静态 hex）
  card: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: PCC_SPACING.lg,
    gap: PCC_SPACING.md,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
  },
  titleTextWrap: {
    gap: 2,
    flexShrink: 1,
  },
  titleLine: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.xs,
    flexWrap: "wrap",
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  bannerTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  bodyText: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 18,
  },
  primarySoftBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 30,
    paddingHorizontal: PCC_SPACING.md,
    borderRadius: PCC_RADIUS.control,
  },
  buttonText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  banner: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  blockerRow: {
    borderTopWidth: 1,
    paddingTop: PCC_SPACING.sm,
    gap: PCC_SPACING.xs,
  },
  blockerHead: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
  },
  blockerTarget: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: "monospace",
  },
  targetGrid: {
    gap: PCC_SPACING.sm,
  },
  targetItem: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
    gap: 6,
  },
  targetName: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  targetIdText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontFamily: "monospace",
  },
  dimRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  dimBadge: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 5,
  },
  dimBadgeText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});
