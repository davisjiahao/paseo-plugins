import { useCallback, useEffect, useMemo, useState } from "react"; // 引入 React 状态与生命周期钩子
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native"; // 引入纯 React Native 交互与输入组件（严禁 DOM 标签）
import { useRpc, useSubscription } from "@getpaseo/plugin/client"; // 引入 Paseo 客户端 RPC 与事件订阅钩子
import { Icon, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo Lucide 图标与吐司提示
import { META_TOOL_MAX_UTF8_BYTES, TRANSPARENT_WARN_UTF8_BYTES } from "../../../shared/constants"; // 引入 6144B / 16384B 预算阈值常量
import {
  eventsStreamSubscription,
  mcpDeleteServerRpc,
  mcpImportMagpieApplyRpc,
  mcpImportMagpiePreviewRpc,
  mcpListRpc,
  mcpRestartServerRpc,
  mcpSetEndpointModeRpc,
  mcpSetToolPolicyRpc,
  mcpUpsertServerRpc,
} from "../../../shared/rpc"; // 引入 T0 冻结的 8 条 MCP RPC 与事件流契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 T0 冻结的 Tab 属性契约
import { MagpieImportModal, type MagpiePreviewStateView } from "./MagpieImportModal"; // 引入 Magpie 只读预览确认弹窗

// 改动原因：实现 M2 MCP Hub 纯 React Native 主 Tab 面板 McpTab；业务背景：提供上游状态监测与行内故障重启、多端点暴露模式与字节预算徽标、工具级细粒度权限策略管理及 Magpie 24 MCP 只读导入闭环（REQ-007..009/AC-009..012/TC-016..020/TC-025）；影响范围：client/tabs/mcp/

interface McpServerItemView { // 服务端 pcc.mcp.list 返回的单条上游视图
  readonly serverId: string; // 上游唯一 ID
  readonly name: string; // 展示名称
  readonly transport: "stdio" | "http" | "sse"; // 传输类型
  readonly enabled: boolean; // 全局启停态
  readonly url?: string; // HTTP/SSE URL
  readonly command?: string; // stdio 命令
  readonly status: "ready" | "connecting" | "degraded" | "offline" | "disabled"; // 运行态状态
  readonly configRevision: number; // 当前配置修订号
  readonly toolCount: number; // 缓存工具数
  readonly dependsOnMagpie: boolean; // 是否依赖 Magpie 3425
  readonly lastError: string | null; // 脱敏后的最近故障摘要
}

interface McpEndpointPolicyView { // 端点对单上游的细粒度授权策略视图
  readonly serverId: string; // 上游 ID
  readonly enabled: boolean; // 在当前端点是否启用
  readonly disabledTools: readonly string[]; // 当前端点细粒度禁用工具名清单
}

interface McpEndpointItemView { // 服务端返回的按端点隔离视图
  readonly agentId: string; // 端点名称
  readonly mode: "transparent" | "meta-tool"; // 当前暴露模式
  readonly toolCount: number; // 暴露工具数量
  readonly utf8Bytes: number; // 精确 UTF-8 字节开销
  readonly overBudget: boolean; // 是否超当前模式预算阈值
  readonly serverPolicies: readonly McpEndpointPolicyView[]; // 该端点对所有上游的策略列表
}

const styles = StyleSheet.create({ // 纯 React Native 样式表（零 DOM CSS）
  root: { // Tab 根容器
    gap: 12, // 卡片纵向间距
  },
  card: { // 通用分区卡片
    padding: 14, // 内边距
    borderRadius: 10, // 圆角
    borderWidth: 1, // 细边框
    gap: 10, // 卡片内部间距
  },
  headerRow: { // 标题与右侧操作行
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 两端对齐
    flexWrap: "wrap", // 小屏换行
    gap: 8, // 间距
  },
  titleGroup: { // 图标与标题组合
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    gap: 8, // 间距
  },
  sectionTitle: { // 分区标题文字
    fontSize: 15, // 标题字号
    fontWeight: "600", // 半粗体
  },
  subTitle: { // 副标题与辅助说明
    fontSize: 12, // 辅助字号
    lineHeight: 17, // 行高
  },
  rowWrap: { // 可换行横向操作组
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    flexWrap: "wrap", // 自动换行
    gap: 8, // 间距
  },
  button: { // 通用点击按钮
    flexDirection: "row", // 图标+文字
    alignItems: "center", // 垂直居中
    gap: 5, // 间距
    paddingHorizontal: 10, // 水平内边距
    paddingVertical: 6, // 垂直内边距
    borderRadius: 8, // 圆角
    borderWidth: 1, // 细边框
  },
  buttonText: { // 按钮标签文字
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  },
  badge: { // 状态或预算徽标
    paddingHorizontal: 8, // 水平内边距
    paddingVertical: 3, // 垂直内边距
    borderRadius: 6, // 圆角
    borderWidth: 1, // 边框
  },
  badgeText: { // 徽标文字
    fontSize: 11, // 字号
    fontWeight: "600", // 半粗体
  },
  serverRow: { // 上游列表单项卡片
    padding: 10, // 内边距
    borderRadius: 8, // 圆角
    borderWidth: 1, // 细边框
    gap: 6, // 行距
  },
  policyRow: { // 端点下工具策略编辑行
    padding: 8, // 内边距
    borderRadius: 8, // 圆角
    borderWidth: 1, // 边框
    gap: 6, // 内部间距
  },
  input: { // 纯 RN 单行文本输入框
    paddingHorizontal: 10, // 水平内边距
    paddingVertical: 6, // 垂直内边距
    borderRadius: 6, // 圆角
    borderWidth: 1, // 边框
    fontSize: 12, // 字号
    minWidth: 160, // 最小宽度
    flexGrow: 1, // 弹性撑开
  },
  banner: { // 预算超限或错误提示横幅
    padding: 10, // 内边距
    borderRadius: 8, // 圆角
    borderWidth: 1, // 细边框
    gap: 6, // 内部行距
  },
});

function runtimeStatusColor(status: McpServerItemView["status"], theme: ClientTabProps["theme"]): string { // 将上游运行态映射为主题语义色
  switch (status) {
    case "ready": // 健康就绪态
      return theme.colors.statusSuccess;
    case "degraded": // 降级或重连中
    case "connecting": // 建连中
      return theme.colors.statusWarning;
    case "offline": // 故障离线态
      return theme.colors.statusDanger;
    default: // 全局禁用态
      return theme.colors.foregroundMuted;
  }
}

function runtimeStatusText(status: McpServerItemView["status"]): string { // 将运行态转换为可读展示标签
  switch (status) {
    case "ready": // 就绪
      return "healthy";
    case "connecting": // 连接中
      return "connecting";
    case "degraded": // 降级
      return "degraded";
    case "offline": // 离线
      return "offline";
    default: // 停用
      return "disabled";
  }
}

export function McpTab({ theme, runtimeStatus, onRefreshRuntime }: ClientTabProps) { // 渲染 MCP Hub 主控面板
  const toast = useToast(); // 宿主吐司提示工具
  const fetchMcpList = useRpc(mcpListRpc); // 查询上游与端点列表 RPC
  const upsertServer = useRpc(mcpUpsertServerRpc); // 新增或更新上游 RPC
  const deleteServer = useRpc(mcpDeleteServerRpc); // 删除上游 RPC
  const restartServer = useRpc(mcpRestartServerRpc); // 重启故障上游 RPC
  const setEndpointMode = useRpc(mcpSetEndpointModeRpc); // 切换端点模式 RPC
  const setToolPolicy = useRpc(mcpSetToolPolicyRpc); // 更新端点工具策略 RPC
  const previewMagpie = useRpc(mcpImportMagpiePreviewRpc); // 只读预览 Magpie 导入 RPC
  const applyMagpie = useRpc(mcpImportMagpieApplyRpc); // 应用 Magpie 导入 RPC

  const [servers, setServers] = useState<McpServerItemView[]>([]); // 上游服务清单
  const [endpoints, setEndpoints] = useState<McpEndpointItemView[]>([]); // 端点视图清单
  const [selectedAgentId, setSelectedAgentId] = useState<string>("agy"); // 当前查看的受管端点（默认 agy）
  const [loading, setLoading] = useState(false); // 列表拉取状态
  const [restartingId, setRestartingId] = useState<string | null>(null); // 正在重启的上游 ID
  const [disabledInputs, setDisabledInputs] = useState<Record<string, string>>({}); // 细粒度禁用工具名编辑框缓存

  // 新增上游轻量表单状态
  const [showAddForm, setShowAddForm] = useState(false); // 是否展开新增上游表单
  const [formServerId, setFormServerId] = useState(""); // 表单 serverId
  const [formName, setFormName] = useState(""); // 表单展示名称
  const [formTransport, setFormTransport] = useState<"stdio" | "http" | "sse">("http"); // 表单传输协议
  const [formEndpointVal, setFormEndpointVal] = useState(""); // 表单 URL 或 stdio command
  const [formArgsText, setFormArgsText] = useState(""); // 表单 stdio args（空格分隔）
  const [savingServer, setSavingServer] = useState(false); // 提交上游中标记

  // Magpie 只读导入弹窗状态
  const [magpieModalOpen, setMagpieModalOpen] = useState(false); // 弹窗显隐
  const [magpieLoading, setMagpieLoading] = useState(false); // 预览/导入加载中
  const [magpiePreview, setMagpiePreview] = useState<MagpiePreviewStateView | null>(null); // 预览结果
  const [magpieStrategy, setMagpieStrategy] = useState<"skip" | "overwrite">("skip"); // 冲突处置策略（默认 skip）
  const [magpieError, setMagpieError] = useState<string | null>(null); // 弹窗错误文本

  const loadList = useCallback(async () => { // 只读刷新上游状态与各端点预算
    setLoading(true); // 标记刷新中
    try {
      const res = await fetchMcpList({}); // 调用 pcc.mcp.list
      setServers(res.servers); // 更新上游列表
      setEndpoints(res.endpoints); // 更新端点列表
      setSelectedAgentId((prev) => { // 保持当前选中端点或回退首个有效端点
        if (res.endpoints.some((ep) => ep.agentId === prev)) return prev;
        return res.endpoints[0]?.agentId ?? "agy";
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载 MCP Hub 列表失败"); // 展示错误提示
    } finally {
      setLoading(false); // 结束刷新状态
    }
  }, [fetchMcpList, toast]);

  useEffect(() => { // 挂载时触发初始加载
    void loadList(); // 读取只读视图
  }, [loadList]);

  useSubscription(eventsStreamSubscription, {}, (event) => { // 监听后端 mcp_changed / runtime 变更事件即时刷新
    if (event.kind === "mcp_changed" || event.kind === "runtime_changed") {
      void loadList(); // 收到变更后同步视图
    }
  });

  const activeEndpoint = useMemo(() => { // 查找当前选中的端点配置与预算视图
    return endpoints.find((ep) => ep.agentId === selectedAgentId) ?? endpoints[0] ?? null;
  }, [endpoints, selectedAgentId]);

  useEffect(() => { // 当切换端点或列表刷新时同步禁用工具编辑草稿
    if (!activeEndpoint) return;
    const nextDrafts: Record<string, string> = {};
    for (const pol of activeEndpoint.serverPolicies) {
      nextDrafts[`${activeEndpoint.agentId}:${pol.serverId}`] = pol.disabledTools.join(", ");
    }
    setDisabledInputs(nextDrafts); // 更新草稿映射
  }, [activeEndpoint]);

  const handleRestartServer = useCallback( // 执行单上游行内重启并刷新运行态
    async (serverId: string) => {
      setRestartingId(serverId); // 锁定当前行重启状态
      try {
        const res = await restartServer({ serverId }); // 调用 pcc.mcp.restart_server
        if (res.ok) {
          toast.show(`已重启上游 ${serverId}（rev ${res.configRevision}）`, { variant: "success" }); // 成功提示
        } else {
          toast.error(`重启上游 ${serverId} 失败：[${res.code}] ${res.message}`); // 失败提示
        }
        await loadList(); // 立即拉取最新健康状态
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "重启上游失败"); // 异常提示
      } finally {
        setRestartingId(null); // 解除按钮锁定
      }
    },
    [loadList, restartServer, toast],
  );

  const handleDeleteServer = useCallback( // 删除指定上游并刷新列表
    async (serverId: string) => {
      try {
        const res = await deleteServer({ serverId }); // 调用 pcc.mcp.delete_server
        if (res.ok) {
          toast.show(`已删除上游 ${serverId}`, { variant: "success" }); // 成功反馈
          await loadList(); // 刷新列表
          onRefreshRuntime(); // 通知外壳刷新配置版本
        } else {
          toast.error(`[${res.code}] ${res.message}`); // 错误提示
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "删除上游失败"); // 异常提示
      }
    },
    [deleteServer, loadList, onRefreshRuntime, toast],
  );

  const handleToggleGlobalEnabled = useCallback( // 切换单上游全局启停开关
    async (server: McpServerItemView) => {
      try {
        const res = await upsertServer({
          serverId: server.serverId,
          name: server.name,
          transport: server.transport,
          enabled: !server.enabled,
          ...(server.url !== undefined ? { url: server.url } : {}),
          ...(server.command !== undefined ? { command: server.command } : {}),
        });
        if (res.ok) {
          toast.show(`${server.serverId} 已${!server.enabled ? "启用" : "停用"}（rev ${res.configRevision}）`, { variant: "success" });
          await loadList(); // 刷新状态
        } else {
          toast.error(`[${res.code}] ${res.message}`); // 错误提示
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "更新上游启停态失败");
      }
    },
    [loadList, toast, upsertServer],
  );

  const handleSaveNewServer = useCallback(async () => { // 提交新增/更新上游表单
    const sid = formServerId.trim(); // 规整 ID
    const sname = formName.trim() || sid; // 规整名称
    const endpointVal = formEndpointVal.trim(); // 规整命令或 URL
    if (!sid || !endpointVal) {
      toast.error("请填写 serverId 及 URL / command"); // 校验提示
      return;
    }
    setSavingServer(true); // 锁定提交按钮
    try {
      const args = formTransport === "stdio" && formArgsText.trim() ? formArgsText.trim().split(/\s+/) : undefined; // 解析参数数组
      const res = await upsertServer({
        serverId: sid,
        name: sname,
        transport: formTransport,
        enabled: true,
        ...(formTransport === "stdio" ? { command: endpointVal, ...(args ? { args } : {}) } : { url: endpointVal }),
      });
      if (res.ok) {
        toast.show(`已保存上游 ${res.serverId}（rev ${res.configRevision}）`, { variant: "success" });
        setShowAddForm(false); // 收起表单
        setFormServerId(""); // 重置表单字段
        setFormName("");
        setFormEndpointVal("");
        setFormArgsText("");
        await loadList(); // 刷新列表
      } else {
        toast.error(`[${res.code}] ${res.message}`); // 显示拒绝原因
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存上游失败");
    } finally {
      setSavingServer(false); // 释放锁
    }
  }, [formArgsText, formEndpointVal, formName, formServerId, formTransport, loadList, toast, upsertServer]);

  const handleSwitchMode = useCallback( // 切换当前端点的 transparent / meta-tool 暴露模式
    async (agentId: string, mode: "transparent" | "meta-tool") => {
      try {
        const res = await setEndpointMode({ agentId, mode }); // 调用 pcc.mcp.set_endpoint_mode
        if (res.ok) {
          toast.show(`端点 ${agentId} 已切换至 ${mode}（${res.utf8Bytes} B）`, { variant: "success" });
          await loadList(); // 刷新最新预算与状态
        } else {
          toast.error(`[${res.code}] ${res.message}`);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换暴露模式失败");
      }
    },
    [loadList, setEndpointMode, toast],
  );

  const handleSaveToolPolicy = useCallback( // 保存单端点对某上游的分配启停与细粒度禁用工具名单
    async (agentId: string, serverId: string, enabled: boolean, disabledRawText: string) => {
      const disabledTools = disabledRawText
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0); // 解析逗号分隔工具名
      try {
        const res = await setToolPolicy({ agentId, serverId, enabled, disabledTools }); // 调用 pcc.mcp.set_tool_policy
        if (res.ok) {
          toast.show(`已更新 ${agentId}/${serverId} 策略（${res.utf8Bytes} B）`, { variant: "success" });
          await loadList(); // 同步预算与策略视图
        } else {
          toast.error(`[${res.code}] ${res.message}`);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "更新工具策略失败");
      }
    },
    [loadList, setToolPolicy, toast],
  );

  const handleOpenMagpieModal = useCallback(async () => { // 打开 Magpie 只读预览弹窗并触发零写入扫描
    setMagpieModalOpen(true); // 打开弹窗
    setMagpieLoading(true); // 标记加载中
    setMagpiePreview(null); // 清空旧预览
    setMagpieError(null); // 清空旧错误
    setMagpieStrategy("skip"); // 每次打开默认回到安全的 skip 策略
    try {
      const res = await previewMagpie({}); // 调用 pcc.mcp.import_magpie_preview
      if (res.ok) {
        setMagpiePreview({
          totalCount: res.totalCount,
          items: res.items,
          unmanagedClients: res.unmanagedClients,
        });
      } else {
        setMagpieError(`[${res.code}] ${res.message}`); // 显示预览失败原因
      }
    } catch (err) {
      setMagpieError(err instanceof Error ? err.message : "预览 Magpie 配置失败");
    } finally {
      setMagpieLoading(false); // 结束加载
    }
  }, [previewMagpie]);

  const handleConfirmMagpieImport = useCallback(async () => { // 确认执行 Magpie 导入并刷新视图
    setMagpieLoading(true); // 锁定提交按钮
    setMagpieError(null); // 清除旧错误
    try {
      const res = await applyMagpie({ conflictStrategy: magpieStrategy }); // 调用 pcc.mcp.import_magpie_apply
      if (res.ok) {
        toast.show(
          `Magpie 导入完成：成功 ${res.imported.length}、跳过 ${res.skipped.length}、坏项 ${res.invalid.length}`,
          { variant: "success" },
        );
        setMagpieModalOpen(false); // 关闭弹窗
        setMagpiePreview(null); // 清理缓存
        await loadList(); // 刷新上游与端点预算
        onRefreshRuntime(); // 同步外壳运行态
      } else {
        setMagpieError(`[${res.code}] ${res.message}`); // 显示应用错误
      }
    } catch (err) {
      setMagpieError(err instanceof Error ? err.message : "执行 Magpie 导入失败");
    } finally {
      setMagpieLoading(false); // 解除锁定
    }
  }, [applyMagpie, loadList, magpieStrategy, onRefreshRuntime, toast]);

  const budgetLimitBytes = activeEndpoint?.mode === "meta-tool" ? META_TOOL_MAX_UTF8_BYTES : TRANSPARENT_WARN_UTF8_BYTES; // 当前模式对应的字节阈值
  const isOverTransparentWarn = Boolean(
    activeEndpoint && activeEndpoint.mode === "transparent" && activeEndpoint.utf8Bytes > TRANSPARENT_WARN_UTF8_BYTES,
  ); // 透明模式超 16384B 告警标志
  const budgetTone = activeEndpoint?.overBudget ? theme.colors.statusDanger : theme.colors.statusSuccess; // 预算徽标语义色

  return (
    <View testID="pcc-tab-panel-mcp" style={styles.root}>
      {/* 1. 顶部 MCP Hub 概览与 Magpie 导入入口 */}
      <View style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
        <View style={styles.headerRow}>
          <View style={styles.titleGroup}>
            <Icon name="Plug" size={18} color={theme.colors.accent} />
            <View>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>MCP Hub &amp; Magpie 只读导入</Text>
              <Text style={[styles.subTitle, { color: theme.colors.foregroundMuted }]}>
                本地回环端点：{runtimeStatus.ready ? `http://${runtimeStatus.bindHost}:${runtimeStatus.activePort}/mcp/:agent` : "数据面未就绪"} · 已纳管上游 {servers.length} 个
              </Text>
            </View>
          </View>

          <View style={styles.rowWrap}>
            <Pressable // 一键只读预览导入 Magpie 24 MCP
              testID="pcc-mcp-import-magpie-btn" // 供 E2E 点击
              accessibilityRole="button" // 按钮语义
              onPress={() => {
                void handleOpenMagpieModal(); // 打开只读预览弹窗
              }}
              style={[styles.button, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
            >
              <Icon name="Download" size={14} color={theme.colors.accent} />
              <Text style={[styles.buttonText, { color: theme.colors.accent }]}>导入 Magpie MCP</Text>
            </Pressable>

            <Pressable // 展开或收起新增上游表单
              testID="pcc-mcp-add-server-btn" // 新增上游按钮测试标识
              accessibilityRole="button" // 按钮语义
              onPress={() => setShowAddForm((prev) => !prev)} // 切换表单显隐
              style={[styles.button, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}
            >
              <Icon name="Plus" size={14} color={theme.colors.foreground} />
              <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>{showAddForm ? "收起表单" : "新增上游"}</Text>
            </Pressable>

            <Pressable // 手动刷新列表
              testID="pcc-mcp-refresh-btn" // 刷新按钮标识
              accessibilityRole="button" // 按钮语义
              onPress={() => {
                void loadList(); // 拉取最新状态
              }}
              style={[styles.button, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}
            >
              <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
              <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>{loading ? "刷新中..." : "刷新"}</Text>
            </Pressable>
          </View>
        </View>

        {showAddForm && ( // 新增手动 MCP 上游表单（纯 RN TextInput）
          <View style={[styles.serverRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
            <Text style={[styles.subTitle, { color: theme.colors.foreground }]}>新增 / 更新上游（自动隔离敏感凭据并递增 configRevision）</Text>
            <View style={styles.rowWrap}>
              <TextInput // serverId 输入
                testID="pcc-mcp-form-id" // 表单 ID 输入框
                value={formServerId} // 绑定值
                onChangeText={setFormServerId} // 更新回调
                placeholder="serverId（如 my-mcp）" // 占位文案
                placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 }]}
              />
              <TextInput // 展示名称输入
                testID="pcc-mcp-form-name" // 名称输入框
                value={formName} // 绑定值
                onChangeText={setFormName} // 更新回调
                placeholder="展示名称" // 占位文案
                placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 }]}
              />
            </View>
            <View style={styles.rowWrap}>
              {(["http", "sse", "stdio"] as const).map((kind) => { // 三传输协议选择按钮
                const active = formTransport === kind;
                return (
                  <Pressable
                    key={kind} // 协议键
                    testID={`pcc-mcp-form-transport-${kind}`} // 传输选择标识
                    accessibilityRole="radio" // 单选角色
                    accessibilityState={{ checked: active }} // 选中态
                    onPress={() => setFormTransport(kind)} // 切换协议
                    style={[
                      styles.button,
                      {
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      },
                    ]}
                  >
                    <Text style={[styles.buttonText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>{kind}</Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={styles.rowWrap}>
              <TextInput // URL 或 command 输入
                testID="pcc-mcp-form-target" // 目标输入框
                value={formEndpointVal} // 绑定值
                onChangeText={setFormEndpointVal} // 更新回调
                placeholder={formTransport === "stdio" ? "command（如 node）" : "http(s)://... URL"} // 占位提示
                placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 }]}
              />
              {formTransport === "stdio" && ( // stdio 额外参数输入
                <TextInput
                  testID="pcc-mcp-form-args" // 参数输入框
                  value={formArgsText} // 绑定值
                  onChangeText={setFormArgsText} // 更新回调
                  placeholder="args（空格分隔）" // 占位提示
                  placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                  style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 }]}
                />
              )}
              <Pressable // 保存上游按钮
                testID="pcc-mcp-form-save-btn" // 保存按钮标识
                accessibilityRole="button" // 按钮语义
                disabled={savingServer} // 保存中禁用
                onPress={() => {
                  void handleSaveNewServer(); // 提交表单
                }}
                style={[styles.button, { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent }]}
              >
                <Text style={[styles.buttonText, { color: theme.colors.accentForeground }]}>{savingServer ? "保存中..." : "保存上游"}</Text>
              </Pressable>
            </View>
          </View>
        )}
      </View>

      {/* 2. 按端点暴露模式切换、字节预算徽标与工具级策略 */}
      <View style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
        <View style={styles.headerRow}>
          <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>端点暴露模式与工具预算</Text>

          {activeEndpoint && ( // 实时预算徽标（与服务端/协议层 UTF-8 字节同源）
            <View
              testID="pcc-mcp-budget-badge" // 供 M5 E2E 精确读取与校验
              style={[
                styles.badge,
                { borderColor: budgetTone, backgroundColor: theme.colors.surface2 },
              ]}
            >
              <Text style={[styles.badgeText, { color: budgetTone }]}>
                {activeEndpoint.mode === "meta-tool" ? "Meta-Tool" : "Transparent"} · {activeEndpoint.toolCount} 工具 · {activeEndpoint.utf8Bytes} B / {budgetLimitBytes} B{activeEndpoint.overBudget ? "（超预算）" : ""}
              </Text>
            </View>
          )}
        </View>

        <View style={styles.rowWrap}>
          {endpoints.map((ep) => { // 5 个受管端点选择器（agy/codex/claude/pi/opencode）
            const selected = ep.agentId === activeEndpoint?.agentId;
            return (
              <Pressable
                key={ep.agentId} // 端点键
                testID={`pcc-mcp-endpoint-${ep.agentId}`} // 端点切换测试标识
                accessibilityRole="tab" // Tab 语义
                accessibilityState={{ selected }} // 选中态
                onPress={() => setSelectedAgentId(ep.agentId)} // 切换当前查看端点
                style={[
                  styles.button,
                  {
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                    backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                  },
                ]}
              >
                <Text style={[styles.buttonText, { color: selected ? theme.colors.accent : theme.colors.foreground }]}>
                  /mcp/{ep.agentId} ({ep.mode})
                </Text>
              </Pressable>
            );
          })}
        </View>

        {activeEndpoint && ( // 暴露模式即时切换栏
          <View style={styles.rowWrap}>
            <Pressable // 切换 Transparent 透明聚合模式
              testID="pcc-mcp-mode-transparent" // 透明模式按钮标识
              accessibilityRole="radio" // 单选语义
              accessibilityState={{ checked: activeEndpoint.mode === "transparent" }} // 选中态
              onPress={() => {
                void handleSwitchMode(activeEndpoint.agentId, "transparent"); // 即时切换并推送 list_changed
              }}
              style={[
                styles.button,
                {
                  borderColor: activeEndpoint.mode === "transparent" ? theme.colors.accent : theme.colors.border,
                  backgroundColor: activeEndpoint.mode === "transparent" ? theme.colors.surface2 : theme.colors.surface0,
                },
              ]}
            >
              <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>Transparent 透明聚合</Text>
            </Pressable>

            <Pressable // 切换 Meta-Tool 紧凑预算保护模式
              testID="pcc-mcp-mode-meta-tool" // 元工具模式按钮标识
              accessibilityRole="radio" // 单选语义
              accessibilityState={{ checked: activeEndpoint.mode === "meta-tool" }} // 选中态
              onPress={() => {
                void handleSwitchMode(activeEndpoint.agentId, "meta-tool"); // 即时切换并压缩至 <= 6144 B
              }}
              style={[
                styles.button,
                {
                  borderColor: activeEndpoint.mode === "meta-tool" ? theme.colors.accent : theme.colors.border,
                  backgroundColor: activeEndpoint.mode === "meta-tool" ? theme.colors.surface2 : theme.colors.surface0,
                },
              ]}
            >
              <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>Meta-Tool 预算保护（≤6144 B）</Text>
            </Pressable>
          </View>
        )}

        {isOverTransparentWarn && activeEndpoint && ( // 透明模式超 16384B 时高亮告警并提供一键切换按钮
          <View
            testID="pcc-mcp-budget-warning" // 超预算告警横幅标识
            accessibilityRole="alert" // 无障碍告警语义
            style={[styles.banner, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 }]}
          >
            <View style={styles.headerRow}>
              <Text style={[styles.subTitle, { color: theme.colors.statusDanger }]}>
                当前端点 {activeEndpoint.agentId} 透明工具集已达 {activeEndpoint.utf8Bytes} B（超过 {TRANSPARENT_WARN_UTF8_BYTES} B 警戒线），建议切换至 Meta-Tool 模式保护宿主上下文预算。
              </Text>
              <Pressable // 一键切至 meta-tool 按钮
                testID="pcc-mcp-switch-meta-btn" // 供 E2E 一键切换
                accessibilityRole="button" // 按钮语义
                onPress={() => {
                  void handleSwitchMode(activeEndpoint.agentId, "meta-tool"); // 切换至 meta-tool
                }}
                style={[styles.button, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }]}
              >
                <Text style={[styles.buttonText, { color: theme.colors.statusDanger }]}>一键切至 Meta-Tool</Text>
              </Pressable>
            </View>
          </View>
        )}

        {activeEndpoint && activeEndpoint.serverPolicies.length > 0 && ( // 当前端点下的上游分配与工具级细粒度开关
          <View style={{ gap: 6 }}>
            <Text style={[styles.subTitle, { color: theme.colors.foregroundMuted }]}>
              端点 /{activeEndpoint.agentId} 授权策略（修改即时生效并推送 notifications/tools/list_changed）：
            </Text>
            {activeEndpoint.serverPolicies.map((pol) => { // 逐上游渲染分配开关与禁用工具列表
              const draftKey = `${activeEndpoint.agentId}:${pol.serverId}`; // 输入草稿键
              const draftVal = disabledInputs[draftKey] ?? pol.disabledTools.join(", "); // 当前禁用工具串
              return (
                <View
                  key={draftKey} // 策略行键
                  testID={`pcc-mcp-policy-row-${activeEndpoint.agentId}-${pol.serverId}`} // 策略行标识
                  style={[styles.policyRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
                >
                  <View style={styles.headerRow}>
                    <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>{pol.serverId}</Text>
                    <Pressable // 切换该上游在当前端点的分配启停
                      testID={`pcc-mcp-policy-toggle-${activeEndpoint.agentId}-${pol.serverId}`} // 分配开关标识
                      accessibilityRole="switch" // 开关语义
                      accessibilityState={{ checked: pol.enabled }} // 启用态
                      onPress={() => {
                        void handleSaveToolPolicy(activeEndpoint.agentId, pol.serverId, !pol.enabled, draftVal); // 立即翻转启停
                      }}
                      style={[
                        styles.button,
                        {
                          borderColor: pol.enabled ? theme.colors.statusSuccess : theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Text style={[styles.buttonText, { color: pol.enabled ? theme.colors.statusSuccess : theme.colors.foregroundMuted }]}>
                        {pol.enabled ? "已分配" : "未分配"}
                      </Text>
                    </Pressable>
                  </View>

                  <View style={styles.rowWrap}>
                    <TextInput // 细粒度禁用工具名输入框（逗号分隔）
                      testID={`pcc-mcp-disabled-tools-input-${activeEndpoint.agentId}-${pol.serverId}`} // 输入框标识
                      value={draftVal} // 绑定草稿值
                      onChangeText={(text) => setDisabledInputs((prev) => ({ ...prev, [draftKey]: text }))} // 更新草稿
                      placeholder="禁用工具名（逗号分隔，如 echo, danger_op）" // 占位文案
                      placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                      style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 }]}
                    />
                    <Pressable // 保存细粒度禁用策略按钮
                      testID={`pcc-mcp-policy-save-${activeEndpoint.agentId}-${pol.serverId}`} // 保存策略按钮标识
                      accessibilityRole="button" // 按钮语义
                      onPress={() => {
                        void handleSaveToolPolicy(activeEndpoint.agentId, pol.serverId, pol.enabled, draftVal); // 提交 pcc.mcp.set_tool_policy
                      }}
                      style={[styles.button, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}
                    >
                      <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>应用工具策略</Text>
                    </Pressable>
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>

      {/* 3. 上游 MCP 服务运行态列表与行内故障重启 */}
      <View style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
        <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>托管上游 MCP 列表（stdio / HTTP / SSE）</Text>

        {servers.length === 0 && ( // 空状态指引
          <Text style={[styles.subTitle, { color: theme.colors.foregroundMuted }]}>
            暂无已配置 MCP 上游，可点击上方“导入 Magpie MCP”或“新增上游”。
          </Text>
        )}

        {servers.map((server) => { // 逐项展示上游协议、运行态、工具数、Magpie 依赖与行内重启
          const tone = runtimeStatusColor(server.status, theme); // 计算状态色
          const isFaulty = server.status === "degraded" || server.status === "offline"; // 故障高亮标志
          const isRestarting = restartingId === server.serverId; // 当前行是否正在重启

          return (
            <View
              key={server.serverId} // 上游唯一键
              testID={`pcc-mcp-server-row-${server.serverId}`} // 行测试标识
              style={[
                styles.serverRow,
                {
                  borderColor: isFaulty ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <View style={styles.headerRow}>
                <View style={styles.rowWrap}>
                  <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
                    {server.name} ({server.serverId})
                  </Text>
                  <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
                    <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>{server.transport}</Text>
                  </View>
                  <View
                    testID={`pcc-mcp-status-${server.serverId}`} // 运行态徽标标识
                    style={[styles.badge, { borderColor: tone, backgroundColor: theme.colors.surface1 }]}
                  >
                    <Text style={[styles.badgeText, { color: tone }]}>{runtimeStatusText(server.status)}</Text>
                  </View>
                  <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
                    <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                      工具 {server.toolCount} · rev {server.configRevision}
                    </Text>
                  </View>
                  {server.dependsOnMagpie && ( // 显式标注依赖外部 Magpie 3425
                    <View
                      testID={`pcc-mcp-magpie-dep-${server.serverId}`} // Magpie 依赖徽标标识
                      style={[styles.badge, { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 }]}
                    >
                      <Text style={[styles.badgeText, { color: theme.colors.statusWarning }]}>依赖 Magpie 3425</Text>
                    </View>
                  )}
                </View>

                <View style={styles.rowWrap}>
                  <Pressable // 行内重启按钮（稳定 testID 供 M5 E2E 对故障上游 M2 真实点击）
                    testID={`pcc-mcp-restart-btn-${server.serverId}`} // 精确对齐工单与 TC-025 契约
                    accessibilityRole="button" // 按钮语义
                    disabled={isRestarting} // 重启中防重入
                    onPress={() => {
                      void handleRestartServer(server.serverId); // 调用 pcc.mcp.restart_server 并刷新状态
                    }}
                    style={[
                      styles.button,
                      {
                        borderColor: isFaulty ? theme.colors.statusDanger : theme.colors.border,
                        backgroundColor: isFaulty ? theme.colors.surface2 : theme.colors.surface1,
                      },
                    ]}
                  >
                    <Icon name="RotateCw" size={13} color={isFaulty ? theme.colors.statusDanger : theme.colors.foreground} />
                    <Text style={[styles.buttonText, { color: isFaulty ? theme.colors.statusDanger : theme.colors.foreground }]}>
                      {isRestarting ? "重启中..." : "重启"}
                    </Text>
                  </Pressable>

                  <Pressable // 全局启停按钮
                    testID={`pcc-mcp-toggle-btn-${server.serverId}`} // 启停按钮标识
                    accessibilityRole="button" // 按钮语义
                    onPress={() => {
                      void handleToggleGlobalEnabled(server); // 切换全局 enabled
                    }}
                    style={[styles.button, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
                  >
                    <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>{server.enabled ? "停用" : "启用"}</Text>
                  </Pressable>

                  <Pressable // 删除上游按钮
                    testID={`pcc-mcp-delete-btn-${server.serverId}`} // 删除按钮标识
                    accessibilityRole="button" // 按钮语义
                    onPress={() => {
                      void handleDeleteServer(server.serverId); // 调用 pcc.mcp.delete_server
                    }}
                    style={[styles.button, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
                  >
                    <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                    <Text style={[styles.buttonText, { color: theme.colors.statusDanger }]}>删除</Text>
                  </Pressable>
                </View>
              </View>

              <Text style={[styles.subTitle, { color: theme.colors.foregroundMuted }]}>
                入口：{server.url ?? server.command ?? "-"}
              </Text>

              {server.lastError && ( // 展示脱敏后的最近故障原因
                <Text testID={`pcc-mcp-error-${server.serverId}`} style={[styles.subTitle, { color: theme.colors.statusDanger }]}>
                  最近故障：{server.lastError}
                </Text>
              )}
            </View>
          );
        })}
      </View>

      {/* 4. Magpie 只读预览与确认导入弹窗 */}
      <MagpieImportModal
        open={magpieModalOpen} // 弹窗开关
        theme={theme} // 宿主主题
        loading={magpieLoading} // 加载态
        preview={magpiePreview} // 预览结果
        conflictStrategy={magpieStrategy} // 冲突策略
        errorMessage={magpieError} // 错误消息
        onChangeStrategy={setMagpieStrategy} // 策略切换
        onConfirm={() => {
          void handleConfirmMagpieImport(); // 确认应用导入
        }}
        onClose={() => {
          setMagpieModalOpen(false); // 关闭弹窗（取消 0 写入）
          setMagpiePreview(null); // 清空预览
          setMagpieError(null); // 清空错误
        }}
      />
    </View>
  );
}
