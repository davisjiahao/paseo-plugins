import { useCallback, useEffect, useMemo, useState } from "react"; // 引入 React 状态与回调钩子
import { Pressable, Text, useWindowDimensions, View } from "react-native"; // 引入 React Native 核心组件与窗口尺寸响应式钩子
import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client"; // 引入 Paseo 客户端 RPC、订阅与 Screen 属性类型
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主 UI 控件
import { DEFAULT_GATEWAY_PORT, LOCALHOST_BIND_HOST } from "../../shared/constants"; // 引入默认端口与回环地址常量
import {
  cliPreviewTakeoverRpc,
  cliRestoreRpc,
  cliScanRpc,
  cliSnapshotsRpc,
  cliTakeoverRpc,
  eventsStreamSubscription,
  runtimeRestartRpc,
  runtimeStatusRpc,
} from "../../shared/rpc"; // 引入 T0 核心管理面 RPC 与事件流契约
import type {
  ClientTabDefinition,
  ManagedTargetId,
  PreviewTakeoverResult,
  RuntimeStatusView,
  SnapshotSummary,
  TabId,
  TakeoverDimension,
  TargetInspection,
} from "../../shared/types"; // 引入共享领域类型
import { tabDefinition as hooksTab } from "../tabs/hooks"; // 引入 M4 Hooks Tab 空壳槽
import { tabDefinition as mcpTab } from "../tabs/mcp"; // 引入 M2 MCP Tab 空壳槽
import { tabDefinition as providersTab } from "../tabs/providers"; // 引入 M1 Providers Tab 空壳槽
import { tabDefinition as skillsTab } from "../tabs/skills"; // 引入 M3 Skills Tab 空壳槽
import { QuickImportModal } from "./QuickImportModal"; // 引入跨工具快速导入弹窗
import { TakeoverModal } from "./TakeoverModal"; // 引入接管预览确认弹窗
import { shellStyles } from "./styles"; // 引入公共壳层样式

// 改动原因：按方案 A 优化 ControlCenterScreen 首屏信息层级、窄窗/深浅主题适配并接入「导入配置」主 CTA 与折叠式安全诊断栏；业务背景：QI-01 首页与 MCP 快速导入闭环（01 PRD / 03 CONTRACT4 / TC-QI-01/02/11）；影响范围：client/shell/

const TAB_DEFINITIONS: readonly ClientTabDefinition[] = [ // 固定 4-Tab 装配顺序（M1–M4 原地替换对应文件）
  providersTab,
  mcpTab,
  skillsTab,
  hooksTab,
];

const INITIAL_RUNTIME_STATUS: RuntimeStatusView = { // 首屏加载前的保守占位运行态
  ready: false,
  bindHost: LOCALHOST_BIND_HOST,
  configuredPort: DEFAULT_GATEWAY_PORT,
  activePort: null,
  portConflict: false,
  errorCode: null,
  errorMessage: null,
  gatewayTokenEpoch: 0,
  gatewayTokenMasked: "****",
  configVersion: 0,
};

function createClientOpId(prefix: string): string { // 为每次接管或还原生成唯一客户端操作 ID
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; // 毫秒时间戳 + 随机后缀
}

function statusBadgeTone( // 按六态探测结果映射主题语义色
  status: TargetInspection["status"],
  theme: PluginScreenProps["theme"],
): string {
  switch (status) {
    case "TakenOver":
      return theme.colors.statusSuccess;
    case "ParseError":
    case "Drifted":
      return theme.colors.statusDanger;
    case "Magpie-Managed":
      return theme.colors.statusWarning;
    default:
      return theme.colors.foregroundMuted;
  }
}

function statusBadgeLabel(status: TargetInspection["status"]): string { // 将六态英文枚举映射为方案 A 精简中文状态标签
  switch (status) {
    case "TakenOver":
      return "已接管";
    case "Magpie-Managed":
      return "Magpie 托管";
    case "Drifted":
      return "配置漂移";
    case "ParseError":
      return "解析错误";
    case "Missing":
      return "未检测到";
    default:
      return "未接管";
  }
}

export function ControlCenterScreen({ theme, layout, params }: PluginScreenProps) { // Paseo 主控全屏组件
  const { width: windowWidth } = useWindowDimensions(); // 监听宿主视口宽度以自适应窄窗布局
  const isCompact = Boolean(layout?.compact) || windowWidth < 640; // 同时响应宿主 compact 标志与窄视口断点
  const toast = useToast(); // 宿主提示吐司
  const fetchRuntimeStatus = useRpc(runtimeStatusRpc); // 拉取运行态 RPC
  const restartRuntime = useRpc(runtimeRestartRpc); // 重试启动数据面 RPC
  const scanCliTargets = useRpc(cliScanRpc); // 只读扫描 6 目标 RPC
  const previewTakeover = useRpc(cliPreviewTakeoverRpc); // 预览接管差异 RPC
  const confirmTakeover = useRpc(cliTakeoverRpc); // 执行确认接管 RPC
  const restoreTarget = useRpc(cliRestoreRpc); // 执行一键还原 RPC
  const fetchSnapshots = useRpc(cliSnapshotsRpc); // 拉取历史快照列表 RPC

  const initialTab = ((): TabId => { // 支持通过 screen params.tab 深链打开指定 Tab
    const candidate = params.tab; // 读取路由参数
    if (candidate === "providers" || candidate === "mcp" || candidate === "skills" || candidate === "hooks") {
      return candidate; // 返回合法 Tab
    }
    return "providers"; // 默认首屏 Providers Tab
  })();

  const [activeTab, setActiveTab] = useState<TabId>(initialTab); // 当前选中 Tab
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatusView>(INITIAL_RUNTIME_STATUS); // 最新运行态快照
  const [targets, setTargets] = useState<TargetInspection[]>([]); // 6 目标探测列表
  const [snapshots, setSnapshots] = useState<SnapshotSummary[]>([]); // 历史快照列表
  const [refreshing, setRefreshing] = useState(false); // 刷新中状态
  const [restoreBanner, setRestoreBanner] = useState<string | null>(null); // 最近一次还原结果或恢复指引文案
  const [quickImportOpen, setQuickImportOpen] = useState(false); // 快速导入弹窗开关
  const [diagnosticsExpanded, setDiagnosticsExpanded] = useState(false); // 底部「安全与运行诊断」默认折叠

  // 接管预览弹窗局部状态
  const [modalTarget, setModalTarget] = useState<TargetInspection | null>(null); // 待接管目标
  const [selectedDimensions, setSelectedDimensions] = useState<TakeoverDimension[]>([]); // 已勾选接管维度
  const [previewResult, setPreviewResult] = useState<PreviewTakeoverResult | null>(null); // 最新脱敏预览结果
  const [modalLoading, setModalLoading] = useState(false); // 弹窗加载或提交中标记
  const [modalError, setModalError] = useState<string | null>(null); // 弹窗错误提示

  const refreshAll = useCallback(async () => { // 并行只读刷新运行态、6 目标与快照清单（严格 0 写盘）
    setRefreshing(true); // 标记刷新中
    try {
      const [statusRes, scanRes, snapRes] = await Promise.all([
        fetchRuntimeStatus({}),
        scanCliTargets({}),
        fetchSnapshots({}),
      ]);
      setRuntimeStatus(statusRes); // 更新运行态视图
      setTargets(scanRes.targets); // 更新 6 目标六态列表
      setSnapshots(snapRes.snapshots); // 更新快照清单
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "刷新 Control Center 状态失败"); // 展示可读错误
    } finally {
      setRefreshing(false); // 结束刷新状态
    }
  }, [fetchRuntimeStatus, fetchSnapshots, scanCliTargets, toast]);

  useEffect(() => { // 挂载时触发首屏只读扫描
    void refreshAll(); // 执行初始拉取
  }, [refreshAll]);

  useSubscription(eventsStreamSubscription, {}, () => { // 监听服务端推送的 runtime/target/tx 变更事件自动刷新
    void refreshAll(); // 收到事件后重新只读拉取
  });

  const latestSnapshotByTarget = useMemo(() => { // 为每个受管目标索引最新一份可还原的 takeover 快照
    const map = new Map<ManagedTargetId, SnapshotSummary>(); // 目标 ID -> 最新快照
    for (const snap of snapshots) { // snapshots 已按时间倒序排列
      if (snap.kind !== "takeover") continue; // 仅以 takeover 源快照作为默认一键还原入口
      if (!map.has(snap.targetId)) { // 保留最新一条
        map.set(snap.targetId, snap); // 写入映射
      }
    }
    return map; // 返回索引表
  }, [snapshots]);

  const requestPreview = useCallback( // 请求服务端计算脱敏预览 Diff 与版本锚点（0 写盘）
    async (targetId: ManagedTargetId, dims: TakeoverDimension[]) => {
      if (dims.length === 0) { // 未勾选任何维度时不发请求
        setPreviewResult(null); // 清空预览
        return;
      }
      setModalLoading(true); // 标记拉取预览中
      setModalError(null); // 清除旧错误
      try {
        const res = await previewTakeover({ targetId, dimensions: dims }); // 调用 pcc.cli.preview_takeover
        setPreviewResult(res); // 更新预览结果
      } catch (err) {
        setModalError(err instanceof Error ? err.message : "拉取接管预览失败"); // 展示错误
      } finally {
        setModalLoading(false); // 结束加载状态
      }
    },
    [previewTakeover],
  );

  const openTakeoverModal = useCallback( // 打开单目标接管预览弹窗
    (target: TargetInspection) => {
      const dims = [...target.applicableDimensions]; // 默认勾选该目标全部适用维度
      setModalTarget(target); // 设置弹窗目标
      setSelectedDimensions(dims); // 设置默认维度
      setPreviewResult(null); // 清空旧预览
      setModalError(null); // 清空旧错误
      void requestPreview(target.targetId, dims); // 立即拉取最新脱敏预览
    },
    [requestPreview],
  );

  const handleToggleDimension = useCallback( // 切换单个接管维度并实时重算脱敏预览
    (dim: TakeoverDimension) => {
      if (!modalTarget) return; // 无目标忽略
      const exists = selectedDimensions.includes(dim); // 判断是否已勾选
      const nextDims = exists
        ? selectedDimensions.filter((item) => item !== dim)
        : [...selectedDimensions, dim]; // 生成新维度集合
      setSelectedDimensions(nextDims); // 更新选中状态
      void requestPreview(modalTarget.targetId, nextDims); // 重新请求预览
    },
    [modalTarget, requestPreview, selectedDimensions],
  );

  const handleConfirmTakeover = useCallback(async () => { // 显式确认执行接管事务
    if (!modalTarget || !previewResult || !previewResult.allowed || selectedDimensions.length === 0) return; // 守卫前置条件
    setModalLoading(true); // 锁定提交状态
    setModalError(null); // 清除旧错误
    try {
      const opId = createClientOpId(`takeover-${modalTarget.targetId}`); // 生成独立 opId
      const result = await confirmTakeover({
        opId,
        targetId: modalTarget.targetId,
        dimensions: selectedDimensions,
        expectedFiles: previewResult.expectedFiles,
      });
      if (result.status === "committed") { // 接管成功提交
        toast.show(`已接管 ${modalTarget.displayName}（快照 ${result.snapshotId}）`, { variant: "success" }); // 弹出成功提示
        setModalTarget(null); // 关闭弹窗
        setPreviewResult(null); // 清理预览缓存
        await refreshAll(); // 立即刷新最新状态
      } else if (result.status === "rejected") { // 锁内前置拒绝（如 PREVIEW_STALE）
        setModalError(`[${result.code}] ${result.message}`); // 展示拒绝原因供用户重新预览
      } else if (result.status === "rolled_back") { // 写入/读回失败并已自动回滚
        setModalError(`接管失败并已自动回滚至原快照（${result.snapshotId}）：${result.error}`); // 展示自动回滚结果
      } else { // rollback_failed 或 unknown_journal_persist_failed
        setModalError(`需核对或人工恢复（快照路径：${result.snapshotPath}）：${result.error}`); // 暴露快照路径指引
      }
    } catch (err) {
      setModalError(err instanceof Error ? err.message : "执行接管事务失败"); // 展示传输异常
    } finally {
      setModalLoading(false); // 释放加载锁
    }
  }, [confirmTakeover, modalTarget, previewResult, refreshAll, selectedDimensions, toast]);

  const handleRestoreTarget = useCallback( // 执行一键双前像还原
    async (target: TargetInspection, snapshot: SnapshotSummary) => {
      try {
        const opId = createClientOpId(`restore-${target.targetId}`); // 生成独立还原 opId
        const result = await restoreTarget({ opId, snapshotId: snapshot.snapshotId }); // 调用 pcc.cli.restore
        if (result.status === "restored") { // 还原成功
          const msg = `${target.displayName} 已按源快照 ${result.sourceSnapshotId} 还原（前像 ${result.preRestoreImageId}）`; // 组装成功摘要
          setRestoreBanner(msg); // 写入可测试结果横幅
          toast.show(msg, { variant: "success" }); // 弹出提示
          await refreshAll(); // 刷新 6 目标状态
        } else if (result.status === "idempotent") { // 磁盘已与源快照一致
          const msg = `${target.displayName} 当前配置已与源快照 ${result.sourceSnapshotId} 完全一致（幂等跳过）`; // 组装幂等摘要
          setRestoreBanner(msg); // 写入结果横幅
          toast.show(msg, { variant: "info" }); // 弹出提示
        } else if (result.status === "rejected") { // 源快照损坏或并发冲突
          const msg = `还原被拒绝 [${result.code}]：${result.message}`; // 组装拒绝摘要
          setRestoreBanner(msg); // 写入结果横幅
          toast.error(msg); // 弹出错误提示
        } else if (result.status === "rolled_back_to_pre_restore") { // 还原中途失败并回滚至还原前像
          const msg = `还原失败并已自动回滚至还原前像 ${result.preRestoreImageId}：${result.error}`; // 组装回滚摘要
          setRestoreBanner(msg); // 写入结果横幅
          toast.error(msg); // 弹出错误提示
        } else { // 二次回滚失败或终态未知
          const msg = `需人工恢复：源快照 ${result.sourceSnapshotPath} ｜ 还原前像 ${result.preRestoreImagePath}（${result.error}）`; // 输出双快照路径
          setRestoreBanner(msg); // 写入结果横幅
          toast.error(msg); // 弹出错误提示
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "执行还原失败"; // 捕获异常文本
        setRestoreBanner(msg); // 写入结果横幅
        toast.error(msg); // 弹出错误提示
      }
    },
    [refreshAll, restoreTarget, toast],
  );

  const handleRetryStart = useCallback(async () => { // 端口冲突横幅中的一键重试绑定
    try {
      const next = await restartRuntime({}); // 按当前配置重新尝试绑定端口
      setRuntimeStatus(next); // 更新运行态视图
      if (next.ready) { // 重启成功
        toast.show(`本地数据面已恢复监听 127.0.0.1:${next.activePort}`, { variant: "success" }); // 提示恢复
      } else { // 仍然冲突
        toast.error(next.errorMessage ?? "端口仍被占用，请在 Settings 中修改端口"); // 提示前往设置
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重试启动数据面失败"); // 展示异常
    }
  }, [restartRuntime, toast]);

  const activeTabDef = TAB_DEFINITIONS.find((tab) => tab.id === activeTab) ?? TAB_DEFINITIONS[0]; // 解析当前激活 Tab 定义
  const ActiveTabComponent = activeTabDef.Component; // 获取当前 Tab 渲染组件

  return (
    <ScrollView
      testID="pcc-control-center-screen"
      style={[shellStyles.root, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={shellStyles.scrollContent}
    >
      {/* 1. 顶部方案 A 精简概览与主导入 CTA */}
      <View
        style={[
          shellStyles.headerCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={shellStyles.headerRow}>
          <View style={shellStyles.titleGroup}>
            <Icon name="SlidersHorizontal" size={20} color={theme.colors.accent} />
            <Text style={[shellStyles.titleText, { color: theme.colors.foreground }]}>
              Paseo 控制中心
            </Text>
            <View
              style={[
                shellStyles.badge,
                {
                  borderColor: runtimeStatus.ready ? theme.colors.statusSuccess : theme.colors.statusDanger,
                  backgroundColor: theme.colors.surface2,
                },
              ]}
            >
              <Text
                style={[
                  shellStyles.badgeText,
                  { color: runtimeStatus.ready ? theme.colors.statusSuccess : theme.colors.statusDanger },
                ]}
              >
                {runtimeStatus.ready
                  ? isCompact
                    ? `● :${runtimeStatus.activePort}`
                    : `● 运行中 · :${runtimeStatus.activePort}`
                  : `● 未就绪 · :${runtimeStatus.configuredPort}`}
              </Text>
            </View>
          </View>

          <View style={shellStyles.actionRow}>
            <Pressable
              testID="pcc-refresh-btn"
              accessibilityRole="button"
              onPress={() => {
                void refreshAll(); // 手动只读刷新
              }}
              style={[
                shellStyles.button,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
              ]}
            >
              <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
              {!isCompact && (
                <Text style={[shellStyles.buttonText, { color: theme.colors.foreground }]}>
                  {refreshing ? "刷新中..." : "刷新"}
                </Text>
              )}
            </Pressable>

            {!isCompact && (
              <Pressable
                testID="pcc-quick-import-btn"
                accessibilityRole="button"
                onPress={() => setQuickImportOpen(true)}
                style={[
                  shellStyles.primaryCtaButton,
                  { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent },
                ]}
              >
                <Icon name="Plus" size={15} color={theme.colors.accentForeground} />
                <Text style={[shellStyles.buttonText, { color: theme.colors.accentForeground }]}>
                  导入配置
                </Text>
              </Pressable>
            )}
          </View>
        </View>

        {!isCompact && (
          <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
            统一管理模型账号、MCP 服务、Skills 与受管工具配置
          </Text>
        )}

        {isCompact && (
          <Pressable
            testID="pcc-quick-import-btn"
            accessibilityRole="button"
            onPress={() => setQuickImportOpen(true)}
            style={[
              shellStyles.primaryCtaButton,
              shellStyles.primaryCtaButtonCompact,
              { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent },
            ]}
          >
            <Icon name="Plus" size={16} color={theme.colors.accentForeground} />
            <Text style={[shellStyles.buttonText, { color: theme.colors.accentForeground, fontSize: 13 }]}>
              从本地工具导入配置
            </Text>
          </Pressable>
        )}
      </View>

      {/* 2. 端口冲突或 Vault 故障横幅（稳定 testID: pcc-port-conflict-banner） */}
      {(runtimeStatus.portConflict || runtimeStatus.errorCode !== null) && (
        <View
          testID="pcc-port-conflict-banner"
          accessibilityRole="alert"
          style={[
            shellStyles.banner,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <View style={shellStyles.bannerRow}>
            <View style={shellStyles.titleGroup}>
              <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
              <Text style={[shellStyles.sectionTitle, { color: theme.colors.statusDanger }]}>
                运行异常 [{runtimeStatus.errorCode ?? "UNKNOWN"}]
              </Text>
            </View>
            <Pressable
              testID="pcc-retry-start-btn"
              accessibilityRole="button"
              onPress={() => {
                void handleRetryStart(); // 重试绑定当前端口
              }}
              style={[
                shellStyles.button,
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text style={[shellStyles.buttonText, { color: theme.colors.statusDanger }]}>重试绑定</Text>
            </Pressable>
          </View>
          <Text style={[shellStyles.subtitleText, { color: theme.colors.foreground }]}>
            {runtimeStatus.errorMessage ?? "端口被占用或凭据库受阻，请打开 Paseo Settings → Control Center 修改端口或排查权限。"}
          </Text>
        </View>
      )}

      {/* 3. 四 Tab 导航栏（Providers / MCP / Skills / Hooks） */}
      <View accessibilityRole="tablist" style={shellStyles.tabBar}>
        {TAB_DEFINITIONS.map((tab) => {
          const selected = activeTab === tab.id; // 判断是否为当前选中 Tab
          return (
            <Pressable
              key={tab.id}
              testID={`pcc-tab-${tab.id}`}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => setActiveTab(tab.id)}
              style={[
                shellStyles.tabButton,
                {
                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                  backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                },
              ]}
            >
              <Icon
                name={tab.icon}
                size={15}
                color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text
                style={[
                  shellStyles.tabLabel,
                  { color: selected ? theme.colors.accent : theme.colors.foreground },
                ]}
              >
                {tab.title}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* 4. 当前激活 Tab 面板主体 */}
      <ActiveTabComponent
        theme={theme}
        runtimeStatus={runtimeStatus}
        onRefreshRuntime={() => {
          void refreshAll(); // 供子 Tab 回调刷新运行态
        }}
      />

      {/* 5. 工具接管矩阵（6 受管 CLI 配置状态与显式接管/一键还原） */}
      <View
        style={[
          shellStyles.sectionCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={{ gap: 2 }}>
          <Text style={[shellStyles.sectionTitle, { color: theme.colors.foreground }]}>
            工具接管
          </Text>
          <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
            点击「预览接管」可查看脱敏差异，已接管工具支持一键还原快照
          </Text>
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
            const tone = statusBadgeTone(target.status, theme); // 获取状态语义色
            const latestSnapshot = latestSnapshotByTarget.get(target.targetId); // 查找最新可还原源快照
            return (
              <View
                key={target.targetId}
                testID={`pcc-target-row-${target.targetId}`}
                style={[
                  shellStyles.targetRow,
                  isCompact ? shellStyles.targetCardCompact : shellStyles.targetCardWide,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <View style={shellStyles.targetRowHeader}>
                  <Text numberOfLines={1} style={[shellStyles.sectionTitle, { color: theme.colors.foreground, flexShrink: 1 }]}>
                    {target.displayName}
                  </Text>
                  <View
                    style={[
                      shellStyles.badge,
                      { borderColor: tone, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <Text style={[shellStyles.badgeText, { color: tone }]}>{statusBadgeLabel(target.status)}</Text>
                  </View>
                </View>

                <View style={shellStyles.targetRowHeader}>
                  <Text numberOfLines={1} style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted, flexShrink: 1 }]}>
                    {target.applicableDimensions.join(" · ")}
                    {target.magpieRefs.length > 0 ? ` · Magpie ${target.magpieRefs.length}` : ""}
                    {target.parseErrors.length > 0 ? " · 解析错误" : ""}
                  </Text>

                  <View style={shellStyles.actionRow}>
                    <Pressable
                      testID={`pcc-preview-btn-${target.targetId}`}
                      accessibilityRole="button"
                      onPress={() => openTakeoverModal(target)}
                      style={[
                        shellStyles.button,
                        { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Text style={[shellStyles.buttonText, { color: theme.colors.accent }]}>
                        {isCompact ? "接管" : "预览接管"}
                      </Text>
                    </Pressable>

                    {latestSnapshot && (
                      <Pressable
                        testID={`pcc-restore-btn-${target.targetId}`}
                        accessibilityRole="button"
                        onPress={() => {
                          void handleRestoreTarget(target, latestSnapshot); // 触发双前像一键还原
                        }}
                        style={[
                          shellStyles.button,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                        ]}
                      >
                        <Icon name="RotateCcw" size={13} color={theme.colors.foreground} />
                        <Text style={[shellStyles.buttonText, { color: theme.colors.foreground }]}>
                          {isCompact ? "还原" : "一键还原"}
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

      {/* 6. 底部折叠式「安全与运行诊断」详情 */}
      <Pressable
        testID="pcc-diagnostics-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded: diagnosticsExpanded }}
        onPress={() => setDiagnosticsExpanded((prev) => !prev)}
        style={[
          shellStyles.diagnosticsToggle,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={shellStyles.titleGroup}>
          <Icon
            name={diagnosticsExpanded ? "ChevronDown" : "ChevronRight"}
            size={15}
            color={theme.colors.foregroundMuted}
          />
          <Text style={[shellStyles.subtitleText, { color: theme.colors.foreground, fontWeight: "600" }]}>
            安全与运行诊断
          </Text>
          <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
            · 凭据仅存本地 Vault (Token #{runtimeStatus.gatewayTokenEpoch}) · 回环 {runtimeStatus.bindHost}:
            {runtimeStatus.activePort ?? runtimeStatus.configuredPort}
          </Text>
        </View>
        <Text style={[shellStyles.buttonText, { color: theme.colors.accent }]}>
          {diagnosticsExpanded ? "收起" : "展开详情"}
        </Text>
      </Pressable>

      {diagnosticsExpanded && (
        <View
          testID="pcc-diagnostics-panel"
          style={[
            shellStyles.diagnosticsPanel,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <View style={shellStyles.metaRow}>
            <View style={[shellStyles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}>
              <Text style={[shellStyles.badgeText, { color: theme.colors.foregroundMuted }]}>
                Gateway Token #{runtimeStatus.gatewayTokenEpoch} ({runtimeStatus.gatewayTokenMasked})
              </Text>
            </View>
            <View style={[shellStyles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}>
              <Text style={[shellStyles.badgeText, { color: theme.colors.foregroundMuted }]}>
                配置版本 v{runtimeStatus.configVersion}
              </Text>
            </View>
          </View>
          <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
            所有导入来源均按只读方式扫描且绝不修改源工具配置；API Key 与敏感环境变量隔离保存在 0600 SecretsVault，新导入 MCP 默认保持禁用态。
          </Text>
        </View>
      )}

      {/* 7. 跨工具快速导入弹窗 */}
      <QuickImportModal
        open={quickImportOpen}
        theme={theme}
        compact={isCompact}
        onImported={() => {
          void refreshAll();
        }}
        onClose={() => setQuickImportOpen(false)}
      />

      {/* 8. 接管预览与二次确认弹窗 */}
      <TakeoverModal
        open={modalTarget !== null}
        theme={theme}
        target={modalTarget}
        selectedDimensions={selectedDimensions}
        preview={previewResult}
        loading={modalLoading}
        errorMessage={modalError}
        onToggleDimension={handleToggleDimension}
        onConfirm={() => {
          void handleConfirmTakeover(); // 执行显式确认接管
        }}
        onClose={() => {
          setModalTarget(null); // 取消并关闭弹窗
          setPreviewResult(null); // 清理预览数据
          setModalError(null); // 清理弹窗错误
        }}
      />
    </ScrollView>
  );
}
