import { useCallback, useEffect, useState } from "react"; // 引入 React 状态与副作用钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 React Native 基础组件（无 DOM lib）
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一图标与提示吐司
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型
import { retirementSelfCheckRpc, retirementStatusRpc } from "../../../shared/rpc"; // 引入 T0 冻结退场自检与状态 RPC 契约
import type { RuntimeStatusView, TargetInspection } from "../../../shared/types"; // 引入运行态与目标探测类型

// 改动原因：实现 Magpie 退场清单与自检面板 RetirementPanel；业务背景：实时呈现 03 §4.4 5 项安全退场判据、阻断项、未纳管外部客户端提醒，且仅当 safeToRetire === true 时渲染 pcc-retirement-safe-banner 人工退场指引（严禁自动停用 Magpie）；影响范围：client/tabs/hooks/

export interface RetirementPanelProps { // RetirementPanel 组件入参
  theme: PluginTheme; // 宿主主题色板
  runtimeStatus: RuntimeStatusView; // 当前运行态（端口与 Token 纪元变更触发重刷）
  refreshToken: number; // 父组件下发的刷新序号
}

interface RetirementStatusView { // pcc.retirement.status 返回结构
  safeToRetire: boolean;
  activePort: number;
  blockers: Array<{
    kind: "target_magpie_ref" | "target_drift_or_unverified" | "target_parse_error" | "enabled_magpie_mcp";
    targetOrServerId: string;
    detail: string;
  }>;
  targets: TargetInspection[];
  unmanagedMagpieClients: string[];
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

export function RetirementPanel({ theme, runtimeStatus, refreshToken }: RetirementPanelProps) { // Magpie 退场自检与清单面板
  const toast = useToast(); // 宿主吐司提示
  const fetchRetirementStatus = useRpc(retirementStatusRpc); // 绑定只读退场清单 RPC
  const runSelfCheck = useRpc(retirementSelfCheckRpc); // 绑定连通自检 RPC

  const [status, setStatus] = useState<RetirementStatusView | null>(null); // 最新退场清单状态
  const [loading, setLoading] = useState(false); // 刷新中标记
  const [checking, setChecking] = useState(false); // 自检执行中标记
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null); // 最近一次自检时间
  const [errorText, setErrorText] = useState<string | null>(null); // 异常提示文案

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
      await loadStatus(); // 同步更新 safeToRetire 判定
    } catch (err) {
      const msg = err instanceof Error ? err.message : "执行退场自检失败";
      setErrorText(msg);
      toast.error(msg);
    } finally {
      setChecking(false);
    }
  }, [loadStatus, runSelfCheck, toast]);

  return (
    <View
      testID="pcc-retirement-panel"
      style={[
        styles.card,
        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
      ]}
    >
      {/* 1. 面板头部与自检/刷新按钮 */}
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Icon name="ShieldCheck" size={18} color={theme.colors.accent} />
          <View>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              Magpie 安全退场清单（仅只读核查，严禁自动停用 Magpie）
            </Text>
            <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
              当前核验端口 127.0.0.1:{status?.activePort ?? runtimeStatus.activePort ?? runtimeStatus.configuredPort} · Token 纪元 #{runtimeStatus.gatewayTokenEpoch}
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
            style={[
              styles.button,
              { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 },
            ]}
          >
            <Icon name="Activity" size={14} color={theme.colors.accent} />
            <Text style={[styles.buttonText, { color: theme.colors.accent }]}>
              {checking ? "自检中..." : "执行连通自检"}
            </Text>
          </Pressable>

          <Pressable
            testID="pcc-retirement-refresh-btn"
            accessibilityRole="button"
            disabled={loading}
            onPress={() => {
              void loadStatus();
            }}
            style={[
              styles.button,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
            ]}
          >
            <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
            <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
              {loading ? "刷新中..." : "刷新清单"}
            </Text>
          </Pressable>
        </View>
      </View>

      {errorText && (
        <View
          accessibilityRole="alert"
          style={[styles.banner, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 }]}
        >
          <Text style={[styles.bodyText, { color: theme.colors.statusDanger }]}>{errorText}</Text>
        </View>
      )}

      {/* 2. 安全退场横幅：严格仅在 safeToRetire === true 时渲染（TC-024 / TC-025） */}
      {status?.safeToRetire === true && (
        <View
          testID="pcc-retirement-safe-banner"
          accessibilityRole="summary"
          style={[
            styles.banner,
            { borderColor: theme.colors.statusSuccess, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <View style={styles.titleGroup}>
            <Icon name="CheckCircle2" size={16} color={theme.colors.statusSuccess} />
            <Text style={[styles.bannerTitle, { color: theme.colors.statusSuccess }]}>
              已满足安全退场条件（safeToRetire = true）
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
            { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <View style={styles.titleGroup}>
            <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
            <Text style={[styles.bannerTitle, { color: theme.colors.statusWarning }]}>
              尚未满足退场条件（{status.blockers.length} 项阻断）
            </Text>
          </View>
          {status.blockers.map((blocker, idx) => (
            <View
              key={`${blocker.kind}-${blocker.targetOrServerId}-${idx}`}
              style={[styles.blockerRow, { borderColor: theme.colors.border }]}
            >
              <Text style={[styles.blockerLabel, { color: theme.colors.statusDanger }]}>
                [{blockerKindLabel(blocker.kind)}] {blocker.targetOrServerId}
              </Text>
              <Text style={[styles.subText, { color: theme.colors.foreground }]}>{blocker.detail}</Text>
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
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <View style={styles.titleGroup}>
            <Icon name="Info" size={15} color={theme.colors.foregroundMuted} />
            <Text style={[styles.bannerTitle, { color: theme.colors.foreground }]}>
              检测到未纳管外部 Magpie 客户端提醒（不阻断，但停用 Magpie 前请人工核查）
            </Text>
          </View>
          <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
            {status.unmanagedMagpieClients.join("、")}
          </Text>
        </View>
      )}

      {/* 5. 6 受管目标维度状态概览（显式展示 Missing 与 not_applicable） */}
      {status && (
        <View style={styles.targetGrid}>
          {status.targets.map((target) => (
            <View
              key={target.targetId}
              testID={`pcc-retirement-target-${target.targetId}`}
              style={[
                styles.targetItem,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <View style={styles.headerRow}>
                <Text style={[styles.targetName, { color: theme.colors.foreground }]}>
                  {target.displayName} ({target.targetId})
                </Text>
                <Text
                  style={[
                    styles.statusTag,
                    {
                      color:
                        target.status === "TakenOver"
                          ? theme.colors.statusSuccess
                          : target.status === "Missing"
                            ? theme.colors.foregroundMuted
                            : theme.colors.statusWarning,
                    },
                  ]}
                >
                  {target.status}
                </Text>
              </View>
              <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
                providers: {target.dimensionStatuses.providers} · mcp: {target.dimensionStatuses.mcp}
              </Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({ // 纯 React Native 样式表（零 DOM CSS 依赖）
  card: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 12,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: "700",
  },
  bannerTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  subText: {
    fontSize: 12,
  },
  bodyText: {
    fontSize: 12,
    lineHeight: 18,
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  buttonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  banner: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  blockerRow: {
    borderTopWidth: 1,
    paddingTop: 6,
    gap: 2,
  },
  blockerLabel: {
    fontSize: 12,
    fontWeight: "700",
  },
  targetGrid: {
    gap: 8,
  },
  targetItem: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 10,
    gap: 4,
  },
  targetName: {
    fontSize: 13,
    fontWeight: "600",
  },
  statusTag: {
    fontSize: 11,
    fontWeight: "700",
  },
});
