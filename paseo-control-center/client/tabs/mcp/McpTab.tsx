import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与生命周期钩子
import { Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native"; // 引入纯 React Native 交互、输入与视口尺寸钩子（严禁 DOM 标签）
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
  mcpSetServerEnabledRpc,
  mcpSetToolPolicyRpc,
  mcpUpsertServerRpc,
} from "../../../shared/rpc"; // 引入全部 MCP RPC（含仅切启停的 set_server_enabled，修复 S01）与事件流契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 T0 冻结的 Tab 属性契约
import { ConfirmModal } from "../../shell/ConfirmModal"; // 引入全站可复用破坏性操作二次确认弹窗
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  isCompactViewport,
  resolveThemeToneColor,
} from "../../shell/tokens"; // 引入共享设计 Token、紧凑视口断点与统一语义色解析器
import { MagpieImportModal, type MagpiePreviewStateView } from "./MagpieImportModal"; // 引入 Magpie 只读预览确认弹窗
import {
  buildMcpToolMatrixModel,
  createInitialExpandedMcpPolicies,
  findAffectedMcpEndpoints,
  getMcpServerStatusBadge,
  isMcpPolicyExpanded,
  mergeMcpDisabledTools,
  stripToolFromManualText,
  toggleMcpPolicyExpanded,
  toggleMcpToolEnabledInDraft,
} from "./mcp-tab-helpers"; // 引入 MCP 策略折叠、工具勾选矩阵与历史未知工具保留纯逻辑辅助函数
import {
  createInitialMcpTabState,
  makeMcpPolicyDraftKey,
  mountMcpTabController,
  type McpServerItemView,
  type McpTabState,
  type McpTabStateController,
} from "./mcp-tab-state"; // 引入带 operationId 守卫、草稿保护、串行保存锁与 effect 生命周期挂载的纯状态控制器（修复 E01 / R2-01）

// 改动原因：升级 M2 MCP Hub 面板体验（T05a）：接入 tokens.ts 设计规范与全中文五态徽标、移除重复刷新按钮挂接 registerRefresh、端点策略默认折叠与 toolNames 可视化勾选矩阵（保留历史未知工具并支持手动补充合并及缺失降级）、删除上游接入 ConfirmModal 二次确认；影响范围：client/tabs/mcp/

const styles = StyleSheet.create({ // 纯 React Native 样式表（全部圆角/间距/字号/字重引用 tokens.ts，零硬编码静态 hex）
  root: { // Tab 根容器
    gap: PCC_SPACING.md, // 卡片纵向间距
  },
  card: { // 通用分区卡片
    padding: PCC_SPACING.lg, // 统一卡片内边距
    borderRadius: PCC_RADIUS.card, // 统一卡片圆角 12
    borderWidth: 1, // 细边框
    gap: PCC_SPACING.md, // 卡片内部间距
  },
  headerRow: { // 标题与右侧操作行
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 两端对齐
    flexWrap: "wrap", // 小屏换行
    gap: PCC_SPACING.sm, // 间距
  },
  titleGroup: { // 图标与标题组合
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    gap: PCC_SPACING.sm, // 间距
    flexShrink: 1, // 窄屏允许文本折行避免溢出
  },
  sectionTitle: { // 分区标题文字
    fontSize: PCC_FONT_SIZE.section, // 统一区块小标题字号
    fontWeight: PCC_FONT_WEIGHT.bold, // 统一粗体
  },
  subTitle: { // 副标题与辅助说明
    fontSize: PCC_FONT_SIZE.body, // 统一正文字号
    lineHeight: 17, // 行高
  },
  captionText: { // 辅助说明小号文案
    fontSize: PCC_FONT_SIZE.caption, // 统一说明字号
    lineHeight: 15, // 行高
  },
  rowWrap: { // 可换行横向操作组
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    flexWrap: "wrap", // 自动换行
    gap: PCC_SPACING.sm, // 间距
  },
  button: { // 通用点击按钮
    flexDirection: "row", // 图标+文字
    alignItems: "center", // 垂直居中
    gap: 5, // 间距
    paddingHorizontal: PCC_SPACING.md, // 水平内边距
    paddingVertical: 6, // 垂直内边距
    borderRadius: PCC_RADIUS.control, // 统一控件圆角 8
    borderWidth: 1, // 细边框
  },
  buttonText: { // 按钮标签文字
    fontSize: PCC_FONT_SIZE.body, // 统一正文字号
    fontWeight: PCC_FONT_WEIGHT.semibold, // 统一半粗体
  },
  badge: { // 状态或预算徽标
    paddingHorizontal: PCC_SPACING.sm, // 水平内边距
    paddingVertical: 3, // 垂直内边距
    borderRadius: PCC_RADIUS.badge, // 统一胶囊全圆角 999
    borderWidth: 1, // 边框
  },
  badgeText: { // 徽标文字
    fontSize: PCC_FONT_SIZE.caption, // 统一徽标字号
    fontWeight: PCC_FONT_WEIGHT.semibold, // 统一半粗体
  },
  serverRow: { // 上游列表单项卡片
    padding: PCC_SPACING.md, // 统一列表项内边距
    borderRadius: PCC_RADIUS.item, // 统一列表项圆角 10
    borderWidth: 1, // 细边框
    gap: 6, // 行距
  },
  policyRow: { // 端点下工具策略手风琴卡片
    padding: PCC_SPACING.md, // 统一列表项内边距
    borderRadius: PCC_RADIUS.item, // 统一列表项圆角 10
    borderWidth: 1, // 边框
    gap: PCC_SPACING.sm, // 内部间距
  },
  policyExpandTrigger: { // 策略行折叠/展开点击区域
    flexDirection: "row", // 水平排列折叠箭头与名称摘要
    alignItems: "center", // 垂直居中
    flexWrap: "wrap", // 窄屏折行
    gap: PCC_SPACING.sm, // 内部间距
    flex: 1, // 占满左侧剩余空间
  },
  policyBody: { // 展开后的策略详情区域
    gap: PCC_SPACING.sm, // 内部间距
    paddingTop: PCC_SPACING.xs, // 与标题行保持轻微分隔
  },
  toolChipGrid: { // 可视化工具勾选芯片矩阵容器
    flexDirection: "row", // 横向流式布局
    flexWrap: "wrap", // 自动换行形成芯片矩阵
    gap: 6, // 芯片间距
  },
  toolChip: { // 单个工具勾选芯片
    flexDirection: "row", // 复选图标 + 工具名
    alignItems: "center", // 垂直居中
    gap: 5, // 图标与文字间距
    paddingHorizontal: PCC_SPACING.sm, // 水平内边距
    paddingVertical: 5, // 垂直内边距
    borderRadius: PCC_RADIUS.control, // 统一控件圆角 8
    borderWidth: 1, // 细边框
  },
  toolChipText: { // 工具芯片文案
    fontSize: PCC_FONT_SIZE.caption, // 紧凑可读字号
    fontWeight: PCC_FONT_WEIGHT.semibold, // 半粗体
  },
  input: { // 纯 RN 单行文本输入框
    paddingHorizontal: PCC_SPACING.md, // 水平内边距
    paddingVertical: 6, // 垂直内边距
    borderRadius: PCC_RADIUS.control, // 统一控件圆角 8
    borderWidth: 1, // 边框
    fontSize: PCC_FONT_SIZE.body, // 统一正文字号
    minWidth: 160, // 默认最小宽度
    flexGrow: 1, // 弹性撑开
  },
  banner: { // 预算超限或错误提示横幅
    padding: PCC_SPACING.md, // 统一内边距
    borderRadius: PCC_RADIUS.item, // 统一列表项圆角 10
    borderWidth: 1, // 细边框
    gap: PCC_SPACING.sm, // 内部行距
  },
});

export function McpTab({ theme, runtimeStatus, onRefreshRuntime, registerRefresh }: ClientTabProps) { // 渲染 MCP Hub 主控面板（接入统一刷新注册回调）
  const { width: windowWidth } = useWindowDimensions(); // 监听宿主窗口宽度以响应紧凑视图断点
  const isCompact = isCompactViewport(undefined, windowWidth); // 统一复用 tokens.ts 窄视口判定
  const toast = useToast(); // 宿主吐司提示工具
  const fetchMcpList = useRpc(mcpListRpc); // 查询上游与端点列表 RPC
  const upsertServer = useRpc(mcpUpsertServerRpc); // 新增或更新上游 RPC
  const setServerEnabled = useRpc(mcpSetServerEnabledRpc); // 仅切换单上游全局启停态 RPC（保留原字段与 Vault 引用，修复 S01）
  const deleteServer = useRpc(mcpDeleteServerRpc); // 删除上游 RPC
  const restartServer = useRpc(mcpRestartServerRpc); // 重启故障上游 RPC
  const setEndpointMode = useRpc(mcpSetEndpointModeRpc); // 切换端点模式 RPC
  const setToolPolicy = useRpc(mcpSetToolPolicyRpc); // 更新端点工具策略 RPC
  const previewMagpie = useRpc(mcpImportMagpiePreviewRpc); // 只读预览 Magpie 导入 RPC
  const applyMagpie = useRpc(mcpImportMagpieApplyRpc); // 应用 Magpie 导入 RPC

  const unmountedRef = useRef(false); // 组件卸载守卫（阻止卸载后异步回包写 React 状态，修复 E01）
  const fetchMcpListRef = useRef(fetchMcpList); // 保存最新 fetchMcpList 引用供纯控制器调用
  fetchMcpListRef.current = fetchMcpList; // 同步最新引用
  const setToolPolicyRef = useRef(setToolPolicy); // 保存最新 setToolPolicy 引用供纯控制器调用
  setToolPolicyRef.current = setToolPolicy; // 同步最新引用
  const toastRef = useRef(toast); // 保存最新 toast 引用供错误提示回调调用
  toastRef.current = toast; // 同步最新引用

  const controllerRef = useRef<McpTabStateController | null>(null); // 持有当前活跃 effect 创建的控制器引用（修复 R2-01）
  const [tabState, setTabState] = useState<McpTabState>(() => createInitialMcpTabState()); // 初始空视图状态，由每次 effect setup 挂载的新控制器驱动（修复 R2-01）
  const { servers, endpoints, selectedAgentId, loading, savingPolicy, disabledInputs } = tabState; // 解构列表、端点、加载态与草稿状态
  const [restartingId, setRestartingId] = useState<string | null>(null); // 正在重启的上游 ID
  const [expandedPolicies, setExpandedPolicies] = useState<ReadonlySet<string>>(() => createInitialExpandedMcpPolicies()); // 端点策略默认全部折叠，仅记录主动展开项
  const [toolSearchByPolicy, setToolSearchByPolicy] = useState<Record<string, string>>({}); // 每行策略的工具矩阵关键词过滤词
  const [manualToolInputs, setManualToolInputs] = useState<Record<string, string>>({}); // 有工具缓存时保留「手动补充禁用工具」原始输入串
  const [pendingDeleteServer, setPendingDeleteServer] = useState<McpServerItemView | null>(null); // 待 ConfirmModal 二次确认删除的上游目标
  const [deletingServer, setDeletingServer] = useState(false); // 删除确认提交中加载态
  const [deleteError, setDeleteError] = useState<string | null>(null); // 删除确认弹窗内联错误文本

  // 新增上游轻量表单状态
  const [showAddForm, setShowAddForm] = useState(false); // 是否展开新增上游表单
  const [formServerId, setFormServerId] = useState(""); // 表单 serverId
  const [formName, setFormName] = useState(""); // 表单展示名称
  const [formTransport, setFormTransport] = useState<"stdio" | "http" | "sse">("http"); // 表单传输协议
  const [formEndpointVal, setFormEndpointVal] = useState(""); // 表单 URL 或 stdio command
  const [formArgsText, setFormArgsText] = useState(""); // 表单 stdio args（空格分隔）
  const [savingServer, setSavingServer] = useState(false); // 提交上游中标记

  const [credentialDraft, setCredentialDraft] = useState<{ serverId: string; values: Record<string, string> } | null>(null); // 编辑草稿仅在当前上游行暂存
  const [savingCredentials, setSavingCredentials] = useState(false); // 提交期间锁定补配表单
  const savingCredentialsRef = useRef(false); // 同一渲染周期内也防止重复提交

  // Magpie 只读导入弹窗状态
  const [magpieModalOpen, setMagpieModalOpen] = useState(false); // 弹窗显隐
  const [magpieLoading, setMagpieLoading] = useState(false); // 预览/导入加载中
  const [magpiePreview, setMagpiePreview] = useState<MagpiePreviewStateView | null>(null); // 预览结果
  const [magpieStrategy, setMagpieStrategy] = useState<"skip" | "overwrite">("skip"); // 冲突处置策略（默认 skip）
  const [magpieError, setMagpieError] = useState<string | null>(null); // 弹窗错误文本
  const magpieOpRef = useRef(0); // Magpie 预览弹窗操作序号守卫，防慢预览覆盖关闭态或新预览

  const loadList = useCallback(async () => { // 只读刷新上游状态与各端点预算（经纯控制器按 operationId 丢弃过期回包，修复 E01）
    await controllerRef.current?.refresh(); // 委托控制器执行带序号守卫的刷新
  }, []);

  useEffect(() => { // 向壳层统一刷新按钮注册 MCP 只读加载器
    return registerRefresh?.(loadList);
  }, [loadList, registerRefresh]);

  useEffect(() => { // 每次 effect setup 新建并发布独立控制器，cleanup 仅销毁本次实例，兼容 StrictMode 重连（修复 E01 / R2-01）
    unmountedRef.current = false; // 标记当前已挂载
    const mounted = mountMcpTabController(
      controllerRef,
      {
        fetchList: () => fetchMcpListRef.current({}), // 调用 pcc.mcp.list 拉取最新视图
        setToolPolicy: (input) => setToolPolicyRef.current(input), // 调用 pcc.mcp.set_tool_policy 保存策略
        onRefreshError: (err) => { // 仅在最新刷新失败时弹出错误吐司
          toastRef.current.error(err instanceof Error ? err.message : "加载 MCP Hub 列表失败");
        },
      },
      (next) => { // 监听本次控制器状态推送
        if (!unmountedRef.current) { // 卸载后严禁写 React 状态
          setTabState(next);
        }
      },
    );
    void mounted.initialRefresh; // 忽略未处理 Promise 告警（错误由 onRefreshError 兜底）
    return () => { // 卸载或重连前仅退订并销毁本次 effect 创建的控制器
      unmountedRef.current = true; // 置卸载守卫
      mounted.cleanup(); // 退订并销毁本次控制器实例
    };
  }, []);

  useSubscription(eventsStreamSubscription, {}, (event) => { // 监听后端 mcp_changed / runtime 变更事件即时刷新
    if (event.kind === "mcp_changed" || event.kind === "runtime_changed") {
      void loadList(); // 收到变更后同步视图（并发回包由 operationId 守卫有序收敛）
    }
  });

  const activeEndpoint = useMemo(() => { // 查找当前选中的端点配置与预算视图
    return endpoints.find((ep) => ep.agentId === selectedAgentId) ?? endpoints[0] ?? null;
  }, [endpoints, selectedAgentId]);

  const handleRestartServer = useCallback( // 执行单上游行内重启并刷新运行态
    async (serverId: string) => {
      setRestartingId(serverId); // 锁定当前行重启状态
      try {
        const res = await restartServer({ serverId }); // 调用 pcc.mcp.restart_server
        if (unmountedRef.current) return; // 卸载后不更新状态或弹吐司
        if (res.ok) {
          toast.show(`已重启上游 ${serverId}（rev ${res.configRevision}）`, { variant: "success" }); // 成功提示
        } else {
          toast.error(`重启上游 ${serverId} 失败：[${res.code}] ${res.message}`); // 失败提示
        }
        await loadList(); // 立即拉取最新健康状态
      } catch (err) {
        if (!unmountedRef.current) {
          toast.error(err instanceof Error ? err.message : "重启上游失败"); // 异常提示
        }
      } finally {
        if (!unmountedRef.current) {
          setRestartingId(null); // 解除按钮锁定
        }
      }
    },
    [loadList, restartServer, toast],
  );

  const handleConfirmDeleteServer = useCallback(async () => { // 仅在 ConfirmModal 确认后真实执行删除（取消严格零 RPC 零副作用）
    if (!pendingDeleteServer) return; // 保护性空值守卫
    const targetId = pendingDeleteServer.serverId; // 捕获目标上游 ID
    setDeletingServer(true); // 锁定确认与取消按钮防重入
    setDeleteError(null); // 清空历史错误
    try {
      const res = await deleteServer({ serverId: targetId }); // 调用 pcc.mcp.delete_server
      if (unmountedRef.current) return; // 卸载后中止写回
      if (res.ok) {
        setPendingDeleteServer(null); // 删除成功关闭二次确认弹窗
        toast.show(`已删除上游 ${targetId}`, { variant: "success" }); // 成功反馈
        await loadList(); // 刷新列表
        onRefreshRuntime(); // 通知外壳刷新配置版本
      } else {
        setDeleteError(`[${res.code}] ${res.message}`); // 在弹窗内联展示失败原因并保留重试能力
      }
    } catch (err) {
      if (!unmountedRef.current) {
        setDeleteError(err instanceof Error ? err.message : "删除上游失败"); // 异常内联展示
      }
    } finally {
      if (!unmountedRef.current) {
        setDeletingServer(false); // 解除按钮锁定
      }
    }
  }, [deleteServer, loadList, onRefreshRuntime, pendingDeleteServer, toast]);

  const handleToggleGlobalEnabled = useCallback( // 切换单上游全局启停开关（调用专用 set_server_enabled，完整保留 args/cwd/env/headers 与 Vault 引用，修复 S01）
    async (server: McpServerItemView) => {
      const nextEnabled = !server.enabled; // 目标启停状态
      try {
        const res = await setServerEnabled({ // 严禁拿脱敏列表摘要调用 upsert_server，防止覆盖丢失私有字段与凭据引用
          serverId: server.serverId,
          enabled: nextEnabled,
        });
        if (unmountedRef.current) return; // 卸载后中止写回
        if (res.ok) {
          toast.show(`${server.serverId} 已${nextEnabled ? "启用" : "停用"}（rev ${res.configRevision}）`, { variant: "success" }); // 反馈新版本
          await loadList(); // 刷新运行态
        } else {
          toast.error(`[${res.code}] ${res.message}`); // 错误提示
        }
      } catch (err) {
        if (!unmountedRef.current) {
          toast.error(err instanceof Error ? err.message : "更新上游启停态失败"); // 异常提示
        }
      }
    },
    [loadList, setServerEnabled, toast],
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
      if (unmountedRef.current) return; // 卸载后中止写回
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
      if (!unmountedRef.current) {
        toast.error(err instanceof Error ? err.message : "保存上游失败");
      }
    } finally {
      if (!unmountedRef.current) {
        setSavingServer(false); // 释放锁
      }
    }
  }, [formArgsText, formEndpointVal, formName, formServerId, formTransport, loadList, toast, upsertServer]);

  const handleSwitchMode = useCallback( // 切换当前端点的 transparent / meta-tool 暴露模式
    async (agentId: string, mode: "transparent" | "meta-tool") => {
      try {
        const res = await setEndpointMode({ agentId, mode }); // 调用 pcc.mcp.set_endpoint_mode
        if (unmountedRef.current) return; // 卸载后中止写回
        if (res.ok) {
          toast.show(`端点 ${agentId} 已切换至 ${mode}（${res.utf8Bytes} B）`, { variant: "success" });
          await loadList(); // 刷新最新预算与状态
        } else {
          toast.error(`[${res.code}] ${res.message}`);
        }
      } catch (err) {
        if (!unmountedRef.current) {
          toast.error(err instanceof Error ? err.message : "切换暴露模式失败");
        }
      }
    },
    [loadList, setEndpointMode, toast],
  );

  const handleSaveToolPolicy = useCallback( // 通过纯控制器串行队列保存单端点策略，防止并发保存与旧刷新覆盖（修复 E01）
    async (agentId: string, serverId: string, enabled: boolean, disabledRawText: string) => {
      try {
        const res = await controllerRef.current?.saveToolPolicy({ // 进入串行互斥队列提交 pcc.mcp.set_tool_policy
          agentId,
          serverId,
          enabled,
          disabledRawText,
        });
        if (!res || unmountedRef.current) return; // 已卸载时跳过提示
        if (res.ok) {
          const draftKey = makeMcpPolicyDraftKey(agentId, serverId); // 定位本次保存的策略草稿键
          setManualToolInputs((prev) => { // 清理手动补充输入覆盖态，使后续展示与服务端规整结果保持一致
            if (!Object.prototype.hasOwnProperty.call(prev, draftKey)) return prev;
            const next = { ...prev };
            delete next[draftKey];
            return next;
          });
          toast.show(`已更新 ${agentId}/${serverId} 策略（${res.utf8Bytes} B）`, { variant: "success" }); // 成功提示
        } else {
          toast.error(`[${res.code}] ${res.message}`); // 错误提示
        }
      } catch (err) {
        if (!unmountedRef.current) {
          toast.error(err instanceof Error ? err.message : "更新工具策略失败"); // 异常提示
        }
      }
    },
    [toast],
  );

  const handleOpenMagpieModal = useCallback(async () => { // 打开 Magpie 只读预览弹窗并触发零写入扫描
    const opId = (magpieOpRef.current += 1); // 递增弹窗操作序号防止旧预览回包覆盖
    setMagpieModalOpen(true); // 打开弹窗
    setMagpieLoading(true); // 标记加载中
    setMagpiePreview(null); // 清空旧预览
    setMagpieError(null); // 清空旧错误
    setMagpieStrategy("skip"); // 每次打开默认回到安全的 skip 策略
    try {
      const res = await previewMagpie({}); // 调用 pcc.mcp.import_magpie_preview
      if (unmountedRef.current || opId !== magpieOpRef.current) return; // 校验卸载与最新弹窗序号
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
      if (!unmountedRef.current && opId === magpieOpRef.current) {
        setMagpieError(err instanceof Error ? err.message : "预览 Magpie 配置失败");
      }
    } finally {
      if (!unmountedRef.current && opId === magpieOpRef.current) {
        setMagpieLoading(false); // 结束加载
      }
    }
  }, [previewMagpie]);

  const handleConfirmMagpieImport = useCallback(async () => { // 确认执行 Magpie 导入并刷新视图
    const opId = (magpieOpRef.current += 1); // 递增弹窗操作序号
    setMagpieLoading(true); // 锁定提交按钮
    setMagpieError(null); // 清除旧错误
    try {
      const res = await applyMagpie({ conflictStrategy: magpieStrategy }); // 调用 pcc.mcp.import_magpie_apply
      if (unmountedRef.current || opId !== magpieOpRef.current) return; // 校验卸载与操作序号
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
      if (!unmountedRef.current && opId === magpieOpRef.current) {
        setMagpieError(err instanceof Error ? err.message : "执行 Magpie 导入失败");
      }
    } finally {
      if (!unmountedRef.current && opId === magpieOpRef.current) {
        setMagpieLoading(false); // 解除锁定
      }
    }
  }, [applyMagpie, loadList, magpieStrategy, onRefreshRuntime, toast]);

  const saveCredentials = async (server: McpServerItemView) => { // 复用原 MCP 保存入口，仅提交明确填写的缺失字段
    if (savingCredentialsRef.current || credentialDraft?.serverId !== server.serverId) return; // 防重入及过期行草稿
    const credentials = { env: Object.create(null) as Record<string, string>, headers: Object.create(null) as Record<string, string> }; // 对两种 Vault 字段分组
    for (const field of server.missingCredentials ?? []) { // 只读取本行当前待补字段
      const value = credentialDraft.values[`${field.scope}:${field.key}`]; // 对应安全输入框的值
      if (value?.trim()) credentials[field.scope === "env" ? "env" : "headers"][field.key] = value; // 空白不提交，可分次补齐
    }
    if (!Object.keys(credentials.env).length && !Object.keys(credentials.headers).length) return; // 空表单保持原配置
    savingCredentialsRef.current = true; // 同步取得提交权
    setSavingCredentials(true); // 禁止编辑和再次点击
    try {
      const result = await upsertServer({ serverId: server.serverId, credentials }); // 不回传运行参数或已有引用
      if (unmountedRef.current) return; // 卸载后禁止更新页面
      if (!result.ok) { // 服务端发现字段已变化时保留草稿
        toast.error(result.message); // 错误来自固定的服务端消息
        return;
      }
      setCredentialDraft(null); // 保存后立刻清除输入值
      toast.show("已保存 MCP 凭据", { variant: "success" }); // 确认本次补配结果
      void loadList(); // 刷新待补状态与启用按钮
    } catch {
      if (!unmountedRef.current) toast.error("保存 MCP 凭据失败，请重试"); // 不显示可能包含输入值的异常
    } finally {
      savingCredentialsRef.current = false; // 结束本次提交
      if (!unmountedRef.current) setSavingCredentials(false); // 恢复仍挂载的表单
    }
  }; // 原手动新增表单继续走完整保存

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
                本地回环端点：{runtimeStatus.ready ? `http://${runtimeStatus.bindHost}:${runtimeStatus.activePort}/mcp/:agent` : "数据面未就绪"} · 已纳管上游 {servers.length} 个{loading ? " · 正在同步..." : ""}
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

            <Pressable // 展开或收起新增上游表单（已移除内部重复刷新按钮，统一由顶栏 registerRefresh 驱动）
              testID="pcc-mcp-add-server-btn" // 新增上游按钮测试标识
              accessibilityRole="button" // 按钮语义
              onPress={() => setShowAddForm((prev) => !prev)} // 切换表单显隐
              style={[styles.button, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}
            >
              <Icon name="Plus" size={14} color={theme.colors.foreground} />
              <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>{showAddForm ? "收起表单" : "新增上游"}</Text>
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
                onPress={() => controllerRef.current?.setSelectedAgentId(ep.agentId)} // 经状态控制器切换当前查看端点并保留脏草稿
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

        {activeEndpoint && activeEndpoint.serverPolicies.length > 0 && ( // 当前端点下的上游分配与工具级细粒度开关（默认折叠）
          <View style={{ gap: PCC_SPACING.sm }}>
            <Text style={[styles.subTitle, { color: theme.colors.foregroundMuted }]}>
              端点 /{activeEndpoint.agentId} 授权策略（点击单行展开工具勾选矩阵，修改即时生效并推送 notifications/tools/list_changed）：
            </Text>
            {activeEndpoint.serverPolicies.map((pol) => { // 逐上游渲染默认折叠的策略卡片
              const draftKey = makeMcpPolicyDraftKey(activeEndpoint.agentId, pol.serverId); // 输入草稿键
              const draftVal = disabledInputs[draftKey] ?? pol.disabledTools.join(", "); // 当前禁用工具串（兼顾并发草稿保护）
              const serverForPolicy = servers.find((item) => item.serverId === pol.serverId); // 查找对应上游元信息与缓存 toolNames
              const toolSearch = toolSearchByPolicy[draftKey] ?? ""; // 读取当前策略行工具搜索词
              const matrix = buildMcpToolMatrixModel({ // 构造工具芯片矩阵与未知历史工具保留模型
                toolNames: serverForPolicy?.toolNames,
                disabledRawText: draftVal,
                searchQuery: toolSearch,
              });
              const isExpanded = isMcpPolicyExpanded(expandedPolicies, activeEndpoint.agentId, pol.serverId); // 判断当前策略行是否展开
              const isDirty = tabState.dirtyDraftKeys.includes(draftKey); // 判断是否存在未保存草稿改动
              const manualVal = manualToolInputs[draftKey] ?? matrix.preservedUnknownTools.join(", "); // 矩阵模式下的手动补充输入值

              return (
                <View
                  key={draftKey} // 策略行键
                  testID={`pcc-mcp-policy-row-${activeEndpoint.agentId}-${pol.serverId}`} // 策略行标识
                  style={[styles.policyRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
                >
                  <View style={styles.headerRow}>
                    <Pressable // 单行折叠/展开触发器（默认折叠）
                      testID={`pcc-mcp-policy-expand-${activeEndpoint.agentId}-${pol.serverId}`} // 折叠切换按钮标识
                      accessibilityRole="button" // 按钮语义
                      accessibilityState={{ expanded: isExpanded }} // 无障碍展开态
                      onPress={() => {
                        setExpandedPolicies((prev) => toggleMcpPolicyExpanded(prev, activeEndpoint.agentId, pol.serverId)); // 切换单行展开或折叠
                      }}
                      style={styles.policyExpandTrigger}
                    >
                      <Icon
                        name={isExpanded ? "ChevronDown" : "ChevronRight"}
                        size={14}
                        color={theme.colors.foregroundMuted}
                      />
                      <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
                        {serverForPolicy ? `${serverForPolicy.name} (${pol.serverId})` : pol.serverId}
                      </Text>
                      <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
                        <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                          {matrix.hasCachedTools
                            ? `启用 ${matrix.enabledKnownTools.length}/${matrix.allKnownTools.length}`
                            : `已禁用 ${matrix.totalDisabledCount} 项`}
                        </Text>
                      </View>
                      {matrix.preservedUnknownTools.length > 0 && (
                        <View style={[styles.badge, { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 }]}>
                          <Text style={[styles.badgeText, { color: theme.colors.statusWarning }]}>
                            含 {matrix.preservedUnknownTools.length} 项历史/手动禁用
                          </Text>
                        </View>
                      )}
                      {isDirty && (
                        <View style={[styles.badge, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}>
                          <Text style={[styles.badgeText, { color: theme.colors.accent }]}>待保存</Text>
                        </View>
                      )}
                    </Pressable>

                    <Pressable // 切换该上游在当前端点的分配启停
                      testID={`pcc-mcp-policy-toggle-${activeEndpoint.agentId}-${pol.serverId}`} // 分配开关标识
                      accessibilityRole="switch" // 开关语义
                      accessibilityState={{ checked: pol.enabled }} // 启用态
                      disabled={savingPolicy} // 串行保存中避免连点交错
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

                  {isExpanded && ( // 仅当点击展开后渲染工具勾选矩阵或降级手动输入
                    <View
                      testID={`pcc-mcp-policy-body-${activeEndpoint.agentId}-${pol.serverId}`} // 策略展开区标识
                      style={styles.policyBody}
                    >
                      {matrix.hasCachedTools ? (
                        <>
                          <TextInput // 工具芯片矩阵搜索框
                            testID={`pcc-mcp-tool-search-${activeEndpoint.agentId}-${pol.serverId}`} // 搜索框标识
                            value={toolSearch} // 绑定搜索词
                            onChangeText={(text) => setToolSearchByPolicy((prev) => ({ ...prev, [draftKey]: text }))} // 更新行内搜索过滤
                            placeholder={`搜索 ${matrix.allKnownTools.length} 个缓存工具名...`} // 占位提示
                            placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                            style={[
                              styles.input,
                              {
                                minWidth: isCompact ? "100%" : 180,
                                borderColor: theme.colors.border,
                                color: theme.colors.foreground,
                                backgroundColor: theme.colors.surface1,
                              },
                            ]}
                          />

                          <View
                            testID={`pcc-mcp-tool-matrix-${activeEndpoint.agentId}-${pol.serverId}`} // 可视化勾选矩阵标识
                            style={styles.toolChipGrid}
                          >
                            {matrix.filteredKnownTools.map((toolName) => { // 逐工具渲染勾选芯片（勾选=启用，取消=禁用）
                              const toolEnabled = !matrix.disabledSet.has(toolName); // 判断是否处于启用状态
                              return (
                                <Pressable
                                  key={toolName} // 工具唯一键
                                  testID={`pcc-mcp-tool-chip-${activeEndpoint.agentId}-${pol.serverId}-${toolName}`} // 芯片标识
                                  accessibilityRole="checkbox" // 复选语义
                                  accessibilityState={{ checked: toolEnabled }} // 勾选态反映启用/禁用
                                  onPress={() => {
                                    const nextDraft = toggleMcpToolEnabledInDraft({ // 切换单工具并完整保留其他已知与未知历史工具
                                      knownToolNames: matrix.allKnownTools,
                                      currentDisabledRawText: draftVal,
                                      toolName,
                                      enabled: !toolEnabled,
                                    });
                                    if (!toolEnabled && Object.prototype.hasOwnProperty.call(manualToolInputs, draftKey)) {
                                      setManualToolInputs((prev) => ({ // 重新启用该工具时同步从手动补充覆盖串中移除同名项
                                        ...prev,
                                        [draftKey]: stripToolFromManualText(prev[draftKey] ?? "", toolName),
                                      }));
                                    }
                                    controllerRef.current?.editDisabledToolsDraft(activeEndpoint.agentId, pol.serverId, nextDraft); // 写入控制器脏草稿防刷新覆盖
                                  }}
                                  style={[
                                    styles.toolChip,
                                    {
                                      borderColor: toolEnabled ? theme.colors.statusSuccess : theme.colors.statusDanger,
                                      backgroundColor: toolEnabled ? theme.colors.surface1 : theme.colors.surface2,
                                    },
                                  ]}
                                >
                                  <Icon
                                    name={toolEnabled ? "CheckSquare" : "Square"}
                                    size={13}
                                    color={toolEnabled ? theme.colors.statusSuccess : theme.colors.statusDanger}
                                  />
                                  <Text
                                    style={[
                                      styles.toolChipText,
                                      { color: toolEnabled ? theme.colors.foreground : theme.colors.statusDanger },
                                    ]}
                                  >
                                    {toolName}
                                  </Text>
                                </Pressable>
                              );
                            })}
                            {matrix.filteredKnownTools.length === 0 && (
                              <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                                未匹配到包含「{toolSearch}」的缓存工具
                              </Text>
                            )}
                          </View>

                          {matrix.preservedUnknownTools.length > 0 && ( // 显式展示已保存在策略中但不在当前 toolNames 缓存里的历史条目
                            <Text
                              testID={`pcc-mcp-preserved-unknown-${activeEndpoint.agentId}-${pol.serverId}`} // 历史条目保留说明标识
                              style={[styles.captionText, { color: theme.colors.statusWarning }]}
                            >
                              已保留历史/未知禁用工具（不在当前工具缓存内）：{matrix.preservedUnknownTools.join(", ")}
                            </Text>
                          )}

                          <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                            手动补充禁用工具（逗号分隔，自动与上方勾选合并去重）：
                          </Text>
                          <View style={styles.rowWrap}>
                            <TextInput // 矩阵模式下的手动补充禁用工具输入框
                              testID={`pcc-mcp-disabled-tools-input-${activeEndpoint.agentId}-${pol.serverId}`} // 统一输入框标识
                              value={manualVal} // 绑定补充文本值
                              onChangeText={(text) => {
                                setManualToolInputs((prev) => ({ ...prev, [draftKey]: text })); // 暂存原始键入避免逗号被过早规整
                                const merged = mergeMcpDisabledTools({ // 与上方芯片取消勾选工具合并去重
                                  knownDisabledTools: matrix.disabledKnownTools,
                                  manualRawText: text,
                                });
                                controllerRef.current?.editDisabledToolsDraft(
                                  activeEndpoint.agentId,
                                  pol.serverId,
                                  merged.join(", "),
                                ); // 同步写入并发状态控制器受保护草稿
                              }}
                              placeholder="手动补充禁用工具（逗号分隔，如 legacy_tool, custom_op）" // 占位文案
                              placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                              style={[
                                styles.input,
                                {
                                  minWidth: isCompact ? "100%" : 180,
                                  borderColor: theme.colors.border,
                                  color: theme.colors.foreground,
                                  backgroundColor: theme.colors.surface1,
                                },
                              ]}
                            />
                            <Pressable // 保存细粒度禁用策略按钮
                              testID={`pcc-mcp-policy-save-${activeEndpoint.agentId}-${pol.serverId}`} // 保存策略按钮标识
                              accessibilityRole="button" // 按钮语义
                              disabled={savingPolicy} // 串行保存中锁定
                              onPress={() => {
                                void handleSaveToolPolicy(activeEndpoint.agentId, pol.serverId, pol.enabled, draftVal); // 提交合并去重后的禁用工具策略
                              }}
                              style={[styles.button, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}
                            >
                              <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
                                {savingPolicy ? "保存中..." : "应用工具策略"}
                              </Text>
                            </Pressable>
                          </View>
                        </>
                      ) : ( // 当服务端未返回 toolNames 或为空时自动降级为手动输入模式
                        <>
                          <Text
                            testID={`pcc-mcp-tool-degraded-${activeEndpoint.agentId}-${pol.serverId}`} // 降级提示标识
                            style={[styles.captionText, { color: theme.colors.foregroundMuted }]}
                          >
                            当前上游暂未命中工具名缓存，已自动降级为手动输入模式。
                          </Text>
                          <View style={styles.rowWrap}>
                            <TextInput // 降级态手动禁用工具输入框（逗号分隔）
                              testID={`pcc-mcp-disabled-tools-input-${activeEndpoint.agentId}-${pol.serverId}`} // 输入框标识
                              value={draftVal} // 直接绑定控制器受保护草稿值
                              onChangeText={(text) => controllerRef.current?.editDisabledToolsDraft(activeEndpoint.agentId, pol.serverId, text)} // 标记编辑态草稿防后台刷新覆盖（修复 E01）
                              placeholder="禁用工具名（逗号分隔，如 echo, danger_op）" // 占位文案
                              placeholderTextColor={theme.colors.foregroundMuted} // 占位色
                              style={[
                                styles.input,
                                {
                                  minWidth: isCompact ? "100%" : 180,
                                  borderColor: theme.colors.border,
                                  color: theme.colors.foreground,
                                  backgroundColor: theme.colors.surface1,
                                },
                              ]}
                            />
                            <Pressable // 保存细粒度禁用策略按钮
                              testID={`pcc-mcp-policy-save-${activeEndpoint.agentId}-${pol.serverId}`} // 保存策略按钮标识
                              accessibilityRole="button" // 按钮语义
                              disabled={savingPolicy} // 串行保存中锁定
                              onPress={() => {
                                void handleSaveToolPolicy(activeEndpoint.agentId, pol.serverId, pol.enabled, draftVal); // 提交 pcc.mcp.set_tool_policy
                              }}
                              style={[styles.button, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}
                            >
                              <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
                                {savingPolicy ? "保存中..." : "应用工具策略"}
                              </Text>
                            </Pressable>
                          </View>
                        </>
                      )}
                    </View>
                  )}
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

        {servers.map((server) => { // 逐项展示上游协议、全中文五态、工具数、Magpie 依赖与行内重启
          const statusMeta = getMcpServerStatusBadge(server.status); // 通过 tokens.ts 获取全中文状态标签与语义色
          const tone = resolveThemeToneColor(theme, statusMeta.tone); // 解析对应主题颜色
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
                    <Text style={[styles.badgeText, { color: tone }]}>{statusMeta.label}</Text>
                  </View>
                  <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
                    <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                      工具 {server.toolCount} · rev {server.configRevision}
                    </Text>
                  </View>
                  {server.needsCredentials && ( // 缺失时在上游行直接进入补配
                    <Pressable
                      testID={`pcc-mcp-credentials-btn-${server.serverId}`} // QA 使用真实行入口
                      accessibilityRole="button" // 提供键盘与读屏操作
                      accessibilityState={{ expanded: credentialDraft?.serverId === server.serverId }} // 展示当前表单状态
                      disabled={savingCredentials} // 保存期间不切换编辑目标
                      onPress={() => setCredentialDraft((draft) => draft?.serverId === server.serverId ? null : { serverId: server.serverId, values: {} })} // 再次点击或切行时清空旧值
                      style={[styles.button, { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 }]} // 复用现有行内按钮
                    >
                      <Text style={[styles.buttonText, { color: theme.colors.statusWarning }]}>待补凭据</Text>
                    </Pressable>
                  )}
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
                    disabled={!server.enabled && server.needsCredentials} // 待补齐时仅允许停用
                    onPress={() => {
                      void handleToggleGlobalEnabled(server); // 切换全局 enabled
                    }}
                    style={[styles.button, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
                  >
                    <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>{server.enabled ? "停用" : "启用"}</Text>
                  </Pressable>

                  <Pressable // 删除上游按钮（先弹出 ConfirmModal 二次确认，取消严格零写 RPC）
                    testID={`pcc-mcp-delete-btn-${server.serverId}`} // 删除按钮标识
                    accessibilityRole="button" // 按钮语义
                    onPress={() => {
                      setPendingDeleteServer(server); // 打开删除二次确认弹窗
                      setDeleteError(null); // 清空旧错误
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

              {credentialDraft?.serverId === server.serverId && server.needsCredentials && ( // 表单只显示当前上游仍缺失的输入
                <View style={styles.rowWrap}>
                  {(server.missingCredentials ?? []).map((field) => { // 不渲染已填凭据的值
                    const id = `${field.scope}:${field.key}`; // 保证同名 env/header 的草稿彼此独立
                    return (
                      <TextInput
                        key={id} // 同一字段保持输入焦点
                        accessibilityLabel={`MCP 凭据 ${field.key}`} // 按字段名识别输入
                        placeholder={field.key} // 用户知道需补哪一项
                        placeholderTextColor={theme.colors.foregroundMuted} // 适配宿主深浅主题
                        style={[styles.input, { color: theme.colors.foreground, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]} // 复用现有输入样式
                        secureTextEntry // 不直接显示凭据
                        autoComplete="off" // 避免浏览器自动回填账户
                        autoCapitalize="none" // 不修改令牌大小写
                        autoCorrect={false} // 关闭令牌拼写纠正
                        editable={!savingCredentials} // 提交期间暂时冻结输入
                        value={credentialDraft.values[id] ?? ""} // 只展示本次本地草稿
                        onChangeText={(value) => setCredentialDraft((draft) => draft?.serverId === server.serverId ? { ...draft, values: { ...draft.values, [id]: value } } : draft)} // 旧行不能写入新行
                      />
                    );
                  })}
                  <Pressable
                    accessibilityRole="button" // 复用行内操作语义
                    testID={`pcc-mcp-credentials-save-${server.serverId}`} // 供后续窄窗与存储验证
                    disabled={savingCredentials || !Object.values(credentialDraft.values).some((value) => value.trim())} // 禁止空提交
                    onPress={() => { void saveCredentials(server); }} // 使用既有 MCP 编辑 RPC
                    style={[styles.button, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1 }]} // 保留主题对比度
                  >
                    <Text style={[styles.buttonText, { color: theme.colors.accent }]}>{savingCredentials ? "保存中…" : "保存凭据"}</Text>
                  </Pressable>
                </View>
              )}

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
          magpieOpRef.current += 1; // 推进弹窗序号使关闭前在途预览回包失活
          setMagpieModalOpen(false); // 关闭弹窗（取消 0 写入）
          setMagpiePreview(null); // 清空预览
          setMagpieError(null); // 清空错误
        }}
      />

      {/* 5. 删除 MCP 上游二次确认弹窗（取消零副作用） */}
      <ConfirmModal
        open={pendingDeleteServer !== null} // 仅存在待删上游时显示弹窗
        theme={theme} // 宿主主题
        title={pendingDeleteServer ? `确认删除 MCP 上游「${pendingDeleteServer.name}」？` : "确认删除"}
        description={
          pendingDeleteServer
            ? `删除 ${pendingDeleteServer.serverId} 后，各端点的对应工具授权策略与进程缓存将被移除且不可撤销。`
            : ""
        }
        affectedItems={pendingDeleteServer ? findAffectedMcpEndpoints(pendingDeleteServer.serverId, endpoints) : undefined}
        affectedLabel="以下端点当前已分配启用该上游，删除后将同步失效："
        confirmLabel="确认删除"
        cancelLabel="取消"
        destructive
        loading={deletingServer}
        errorMessage={deleteError}
        testIDPrefix="pcc-confirm-delete-mcp"
        onConfirm={handleConfirmDeleteServer}
        onCancel={() => {
          setPendingDeleteServer(null); // 关闭确认弹窗，严格零写 RPC
          setDeleteError(null); // 清空错误文本
        }}
      />
    </View>
  );
}
