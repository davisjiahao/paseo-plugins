import { useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与生命周期钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 仅引入纯 RN 布局与文本原语（禁裸导入 TextInput）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题色板类型
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 严格使用宿主统一 Modal、ScrollView、TextInput 与图标
import { FormField, SecretTextInput, useBlurThenLiveValidation } from "../../shell/FormField"; // 接入全站统一表单域、失焦即时校验与保险库安全密钥输入
import { LoadingSkeleton, StatusPill, ToggleSwitch } from "../../shell/primitives"; // 接入公共加载骨架、状态胶囊与开关原语
import { parseMcpJsonPaste, parsePosixArgs, type ParsedMcpDraftItem } from "../../shell/smart-paste-parsers"; // 接入 mcpServers JSON 解析与 POSIX 引号参数分词
import { derivePccTheme } from "../../shell/theme-derive"; // 引入 T01 亮/暗派生色引擎（零静态 hex）
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入全局设计 Token
import { DirtyGuardBanner, useDirtyCloseGuard } from "../../shell/useDirtyCloseGuard"; // 接入统一未保存草稿关闭拦截器与行内横幅
import {
  buildMcpProbeDraftPayload,
  buildMcpSubmitPayload,
  cloneMcpServerDraft,
  createEmptyKvRow,
  createEmptyMcpServerDraft,
  createKvRowKeyGenerator,
  createMcpArgsValidator,
  createMcpEndpointValidator,
  createMcpNameValidator,
  createMcpServerIdValidator,
  draftFromGetServerResponse,
  draftFromParsedMcpItem,
  isMcpServerDraftDirty,
  isSuggestedSensitiveKvKey,
  summarizeMcpKvChanges,
  type McpGetServerView,
  type McpKvRow,
  type McpProbeDraftPayload,
  type McpProbeDraftResult,
  type McpServerFormDraft,
  type McpServerModalSubmitPayload,
  type McpTransportKind,
} from "./mcp-server-form-helpers"; // 引入 P2b 表单纯辅助逻辑
import { formatMcpByteSize } from "./mcp-tab-helpers"; // 复用 UTF-8 字节格式化函数

// 改动原因：P2b 全面升级 McpServerModal：支持新增/编辑双模式与 get_server 脱敏回填（seqRef 防乱序）、顶部可视化表单/粘贴 mcpServers JSON 双模式、cwd/POSIX args/env & headers KV 编辑器（稳定 rowKey + 🔒 入保险库 + SecretTextInput vaultPlaceholder）/enabled 开关、底栏零落盘测试握手与工具预览胶囊，以及 FormField + useDirtyCloseGuard + prevOpenRef 跃迁重置；影响范围：client/tabs/mcp/

export type { McpServerModalSubmitPayload, McpTransportKind, McpProbeDraftPayload, McpProbeDraftResult };

export type McpServerModalMode = "create" | "edit"; // 弹窗业务模式：新增或编辑既有上游
type McpEditorInputMode = "form" | "json"; // 顶部录入模式：可视化表单或粘贴 mcpServers JSON

export type McpGetServerRpcResult =
  | ({ readonly ok: true } & McpGetServerView)
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface McpServerModalProps { // 新增 / 编辑上游 MCP 弹窗属性契约
  readonly open: boolean;
  readonly mode?: McpServerModalMode;
  readonly editingServerId?: string | null;
  readonly theme: PluginTheme;
  readonly saving: boolean;
  readonly errorMessage?: string | null;
  readonly onLoadServer?: (serverId: string) => Promise<McpGetServerRpcResult>;
  readonly onProbeDraft?: (payload: McpProbeDraftPayload) => Promise<McpProbeDraftResult>;
  readonly onSubmit: (payload: McpServerModalSubmitPayload) => Promise<boolean> | boolean;
  readonly onClose: () => void;
}

const TRANSPORT_OPTIONS: readonly { value: McpTransportKind; label: string; hint: string }[] = [
  { value: "http", label: "http", hint: "Streamable HTTP" },
  { value: "sse", label: "sse", hint: "Legacy SSE" },
  { value: "stdio", label: "stdio", hint: "本地命令行进程" },
];

export function McpServerModal({
  open,
  mode = "create",
  editingServerId = null,
  theme,
  saving,
  errorMessage = null,
  onLoadServer,
  onProbeDraft,
  onSubmit,
  onClose,
}: McpServerModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const isEdit = mode === "edit" && Boolean(editingServerId);

  // 稳定自增 rowKey 生成器与开窗/异步请求序号守卫
  const nextRowKeyRef = useRef<() => string>(createKvRowKeyGenerator("mcp-kv"));
  const manualVaultToggleKeysRef = useRef<Set<string>>(new Set()); // 记录用户手动切换过锁图标的行，避免键名编辑覆盖用户显式选择
  const prevOpenRef = useRef(false);
  const loadSeqRef = useRef(0);
  const probeSeqRef = useRef(0);

  const [inputMode, setInputMode] = useState<McpEditorInputMode>("form");
  const [draft, setDraft] = useState<McpServerFormDraft>(() => createEmptyMcpServerDraft());
  const [initialDraft, setInitialDraft] = useState<McpServerFormDraft>(() => createEmptyMcpServerDraft());

  // 编辑态异步加载 pcc.mcp.get_server 状态
  const [loadingServer, setLoadingServer] = useState(false);
  const [loadServerError, setLoadServerError] = useState<string | null>(null);

  // JSON 粘贴模式草稿与多条选中反馈
  const [jsonRaw, setJsonRaw] = useState("");
  const [jsonAppliedNote, setJsonAppliedNote] = useState<string | null>(null);
  const [selectedJsonItemId, setSelectedJsonItemId] = useState<string | null>(null);

  // 零落盘实探状态
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<McpProbeDraftResult | null>(null);
  const [probeToolsExpanded, setProbeToolsExpanded] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  // FormField 失焦 + 实时校验器
  const serverIdValidator = useMemo(() => createMcpServerIdValidator(), []);
  const nameValidator = useMemo(() => createMcpNameValidator(), []);
  const endpointValidator = useMemo(() => createMcpEndpointValidator(draft.transport), [draft.transport]);
  const argsValidator = useMemo(() => createMcpArgsValidator(), []);

  const serverIdValidation = useBlurThenLiveValidation(draft.serverId, serverIdValidator);
  const nameValidation = useBlurThenLiveValidation(draft.name, nameValidator);
  const endpointValidation = useBlurThenLiveValidation(draft.endpointVal, endpointValidator);
  const argsValidation = useBlurThenLiveValidation(draft.argsText, argsValidator);

  const isDirty = useMemo(
    () => !loadingServer && isMcpServerDraftDirty(draft, initialDraft),
    [draft, initialDraft, loadingServer],
  );

  const dirtyGuard = useDirtyCloseGuard({
    isDirty,
    onConfirmClose: onClose,
  });

  // 严格仅在 !prevOpen && open 开窗跃迁时初始化；编辑态经 loadSeqRef 防止切项/关闭后乱序回写
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;

    if (!wasOpen && open) {
      const fresh = createEmptyMcpServerDraft();
      manualVaultToggleKeysRef.current = new Set();
      setInputMode("form");
      setJsonRaw("");
      setJsonAppliedNote(null);
      setSelectedJsonItemId(null);
      setLocalError(null);
      setLoadServerError(null);
      probeSeqRef.current += 1;
      setProbing(false);
      setProbeResult(null);
      setProbeToolsExpanded(false);
      serverIdValidation.reset();
      nameValidation.reset();
      endpointValidation.reset();
      argsValidation.reset();
      dirtyGuard.resetGuard();

      if (mode === "edit" && editingServerId && onLoadServer) {
        const reqSeq = ++loadSeqRef.current;
        const placeholderDraft: McpServerFormDraft = {
          ...fresh,
          serverId: editingServerId,
        };
        setDraft(placeholderDraft);
        setInitialDraft(cloneMcpServerDraft(placeholderDraft));
        setLoadingServer(true);

        void onLoadServer(editingServerId)
          .then((res) => {
            if (loadSeqRef.current !== reqSeq) return; // 已关闭或切换目标，丢弃过期回包
            if (res.ok) {
              const hydrated = draftFromGetServerResponse(res, nextRowKeyRef.current);
              setDraft(hydrated);
              setInitialDraft(cloneMcpServerDraft(hydrated));
              setLoadServerError(null);
            } else {
              setLoadServerError(`[${res.code}] ${res.message}`);
            }
          })
          .catch((err) => {
            if (loadSeqRef.current !== reqSeq) return;
            setLoadServerError(err instanceof Error ? err.message : "加载 MCP 服务配置失败");
          })
          .finally(() => {
            if (loadSeqRef.current === reqSeq) {
              setLoadingServer(false);
            }
          });
      } else {
        loadSeqRef.current += 1;
        setLoadingServer(false);
        setDraft(fresh);
        setInitialDraft(cloneMcpServerDraft(fresh));
      }
    } else if (wasOpen && !open) {
      // 关窗立刻递增序号，使所有在途 get_server 与 probe_draft 响应失活
      loadSeqRef.current += 1;
      probeSeqRef.current += 1;
      setLoadingServer(false);
      setProbing(false);
    }
    // 严格仅追踪 open 跃迁；开窗瞬间读取最新 mode / editingServerId / onLoadServer
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 目标连接字段变动时作废旧探测结果，避免误导
  useEffect(() => {
    if (!open) return;
    probeSeqRef.current += 1;
    setProbing(false);
    setProbeResult(null);
    setProbeToolsExpanded(false);
  }, [open, draft.transport, draft.endpointVal, draft.argsText, draft.cwd, draft.envRows, draft.headerRows]);

  const parsedJson = useMemo(() => {
    if (!jsonRaw.trim()) return null;
    return parseMcpJsonPaste(jsonRaw);
  }, [jsonRaw]);

  const kvSummary = useMemo(
    () => summarizeMcpKvChanges(draft.transport === "stdio" ? draft.envRows : draft.headerRows),
    [draft.envRows, draft.headerRows, draft.transport],
  );

  if (!open) return null;

  const busy = saving || loadingServer;
  const displayError = localError ?? loadServerError ?? errorMessage;
  const hasArgsUnclosedQuote =
    draft.transport === "stdio" && Boolean(parsePosixArgs(draft.argsText).unclosedQuote);
  const saveDisabled = busy || Boolean(loadServerError) || hasArgsUnclosedQuote;

  const updateDraft = (updater: (prev: McpServerFormDraft) => McpServerFormDraft) => {
    setLocalError(null);
    setDraft(updater);
  };

  const handleApplyParsedJsonItem = (item: ParsedMcpDraftItem) => {
    const filled = draftFromParsedMcpItem(item, nextRowKeyRef.current, isEdit ? editingServerId : null);
    setDraft(filled);
    setSelectedJsonItemId(item.id);
    const secretCount = item.sensitiveEnvKeys.length + item.sensitiveHeaderKeys.length;
    setJsonAppliedNote(
      `已从 JSON 填入「${item.name}」(${item.transport})${
        secretCount > 0 ? `，已自动标记 ${secretCount} 个敏感键入保险库` : ""
      }${isEdit ? "（编辑态保留原 serverId）" : ""}`,
    );
    setLocalError(null);
    serverIdValidation.reset();
    nameValidation.reset();
    endpointValidation.reset();
    argsValidation.reset();
    setInputMode("form");
  };

  const handleProbe = async () => {
    if (!onProbeDraft || probing || busy) return;
    const built = buildMcpProbeDraftPayload(draft, {
      editingServerId: isEdit ? editingServerId : null,
    });
    if (!built.ok) {
      setLocalError(built.message);
      if (draft.transport === "stdio") {
        argsValidation.validateNow(draft.argsText);
      }
      endpointValidation.validateNow(draft.endpointVal);
      return;
    }

    setLocalError(null);
    const reqSeq = ++probeSeqRef.current;
    setProbing(true);
    setProbeResult(null);
    setProbeToolsExpanded(false);
    try {
      const res = await onProbeDraft(built.payload);
      if (probeSeqRef.current !== reqSeq) return;
      setProbeResult(res);
    } catch (err) {
      if (probeSeqRef.current !== reqSeq) return;
      setProbeResult({
        ok: false,
        latencyMs: 0,
        toolCount: 0,
        toolNames: [],
        estimatedUtf8Bytes: 0,
        error: err instanceof Error ? err.message : "测试握手失败",
      });
    } finally {
      if (probeSeqRef.current === reqSeq) {
        setProbing(false);
      }
    }
  };

  const handleSave = async () => {
    if (saveDisabled) return;

    const idState = isEdit ? { status: "valid" as const } : serverIdValidation.validateNow(draft.serverId);
    const endpointState = endpointValidation.validateNow(draft.endpointVal);
    const argsState =
      draft.transport === "stdio" ? argsValidation.validateNow(draft.argsText) : { status: "valid" as const };
    if (idState.status === "error" || endpointState.status === "error" || argsState.status === "error") {
      setLocalError("请先修正表单中的标红错误后再保存。");
      return;
    }

    const built = buildMcpSubmitPayload(draft, { isEdit });
    if (!built.ok) {
      setLocalError(built.message);
      return;
    }

    setLocalError(null);
    const ok = await onSubmit(built.payload);
    if (ok) {
      dirtyGuard.resetGuard();
    }
  };

  const renderKvEditor = (scope: "env" | "headers") => {
    const rows = scope === "env" ? draft.envRows : draft.headerRows;
    const isEnv = scope === "env";
    const label = isEnv ? "环境变量 (env)" : "HTTP 请求头 (headers)";
    const keyPlaceholder = isEnv ? "例如 GITHUB_TOKEN" : "例如 Authorization";
    const valuePlaceholder = isEnv ? "变量值" : "请求头值（如 Bearer ...）";

    const updateRows = (updater: (prev: readonly McpKvRow[]) => McpKvRow[]) => {
      updateDraft((prev) =>
        isEnv ? { ...prev, envRows: updater(prev.envRows) } : { ...prev, headerRows: updater(prev.headerRows) },
      );
    };

    return (
      <View
        testID={isEnv ? "pcc-mcp-env-editor" : "pcc-mcp-headers-editor"}
        style={[
          modalStyles.kvSection,
          { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={modalStyles.kvHeader}>
          <View style={modalStyles.kvTitleGroup}>
            <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>{label}</Text>
            <Text style={[modalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
              {rows.length > 0
                ? `${rows.length} 项${kvSummary.vaultLockedCount > 0 ? ` · ${kvSummary.vaultLockedCount} 项留空保原值` : ""}`
                : "可选 · 敏感凭据自动隔离入保险库"}
            </Text>
          </View>
          <Pressable
            testID={isEnv ? "pcc-mcp-env-add-btn" : "pcc-mcp-headers-add-btn"}
            accessibilityRole="button"
            disabled={busy}
            onPress={() => {
              updateRows((prev) => [...prev, createEmptyKvRow(nextRowKeyRef.current, false)]);
            }}
            style={({ pressed }) => [
              modalStyles.smallBtn,
              {
                borderColor: derived.borderSubtle,
                backgroundColor: theme.colors.surface2,
                opacity: busy ? 0.5 : pressed ? 0.8 : 1,
              },
            ]}
          >
            <Icon name="Plus" size={12} color={theme.colors.accent} />
            <Text style={[modalStyles.smallBtnText, { color: theme.colors.foreground }]}>
              {isEnv ? "添加变量" : "添加请求头"}
            </Text>
          </Pressable>
        </View>

        {rows.length === 0 ? (
          <Text style={[modalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
            {isEnv
              ? "暂未配置环境变量；需要传入 API Key 或运行时参数时可点击右上角添加。"
              : "暂未配置自定义请求头；如需 Bearer / X-API-Key 鉴权请点击右上角添加。"}
          </Text>
        ) : (
          <View style={modalStyles.kvList}>
            {rows.map((row, idx) => {
              const isSecretMode = row.sensitive || row.inVault;
              return (
                <View
                  key={row.rowKey}
                  testID={`pcc-mcp-${scope}-row-${idx}`}
                  style={[
                    modalStyles.kvRowCard,
                    { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <View style={modalStyles.kvRowTop}>
                    <TextInput
                      testID={`pcc-mcp-${scope}-key-${idx}`}
                      value={row.key}
                      onChangeText={(nextKey) => {
                        updateRows((prev) =>
                          prev.map((r) => {
                            if (r.rowKey !== row.rowKey) return r;
                            const shouldAutoLock =
                              !r.inVault &&
                              !r.sensitive &&
                              !manualVaultToggleKeysRef.current.has(r.rowKey) &&
                              isSuggestedSensitiveKvKey(nextKey);
                            return {
                              ...r,
                              key: nextKey,
                              ...(shouldAutoLock ? { sensitive: true } : {}),
                            };
                          }),
                        );
                      }}
                      editable={!busy && !row.inVault}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder={keyPlaceholder}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[
                        modalStyles.kvKeyInput,
                        {
                          borderColor: derived.borderStrong,
                          color: row.inVault ? theme.colors.foregroundMuted : theme.colors.foreground,
                          backgroundColor: row.inVault ? theme.colors.surface2 : theme.colors.surface1,
                        },
                      ]}
                    />

                    <Pressable
                      testID={`pcc-mcp-${scope}-vault-toggle-${idx}`}
                      accessibilityRole="switch"
                      accessibilityState={{ checked: isSecretMode, disabled: busy || row.inVault }}
                      disabled={busy || row.inVault}
                      onPress={() => {
                        manualVaultToggleKeysRef.current.add(row.rowKey);
                        updateRows((prev) =>
                          prev.map((r) =>
                            r.rowKey === row.rowKey ? { ...r, sensitive: !r.sensitive } : r,
                          ),
                        );
                      }}
                      style={({ pressed }) => [
                        modalStyles.vaultToggleChip,
                        {
                          borderColor: isSecretMode ? theme.colors.accent : derived.borderSubtle,
                          backgroundColor: isSecretMode ? derived.tintAccent : theme.colors.surface1,
                          opacity: busy || row.inVault ? 0.65 : pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Icon
                        name={isSecretMode ? "Lock" : "Unlock"}
                        size={11}
                        color={isSecretMode ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          modalStyles.smallBtnText,
                          { color: isSecretMode ? theme.colors.accent : theme.colors.foregroundMuted },
                        ]}
                      >
                        {row.inVault ? "🔒 保险库" : isSecretMode ? "🔒 入保险库" : "明文"}
                      </Text>
                    </Pressable>

                    <Pressable
                      testID={`pcc-mcp-${scope}-remove-${idx}`}
                      accessibilityRole="button"
                      accessibilityLabel={`删除第 ${idx + 1} 行`}
                      disabled={busy}
                      onPress={() => {
                        updateRows((prev) => prev.filter((r) => r.rowKey !== row.rowKey));
                      }}
                      style={({ pressed }) => [
                        modalStyles.removeRowBtn,
                        {
                          borderColor: derived.borderSubtle,
                          backgroundColor: theme.colors.surface1,
                          opacity: busy ? 0.45 : pressed ? 0.78 : 1,
                        },
                      ]}
                    >
                      <Icon name="Trash2" size={12} color={theme.colors.statusDanger} />
                    </Pressable>
                  </View>

                  {isSecretMode ? (
                    <SecretTextInput
                      theme={theme}
                      testID={`pcc-mcp-${scope}-val-${idx}`}
                      value={row.value}
                      editable={!busy}
                      vaultPlaceholder={row.inVault}
                      placeholder={row.inVault ? undefined : valuePlaceholder}
                      onChangeText={(nextVal) => {
                        updateRows((prev) =>
                          prev.map((r) => (r.rowKey === row.rowKey ? { ...r, value: nextVal } : r)),
                        );
                      }}
                    />
                  ) : (
                    <TextInput
                      testID={`pcc-mcp-${scope}-val-${idx}`}
                      value={row.value}
                      onChangeText={(nextVal) => {
                        updateRows((prev) =>
                          prev.map((r) => (r.rowKey === row.rowKey ? { ...r, value: nextVal } : r)),
                        );
                      }}
                      editable={!busy}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder={valuePlaceholder}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[
                        modalStyles.input,
                        {
                          borderColor: derived.borderStrong,
                          color: theme.colors.foreground,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    />
                  )}
                </View>
              );
            })}
          </View>
        )}
      </View>
    );
  };

  return (
    <Modal
      title={isEdit ? `编辑 MCP 服务（${editingServerId}）` : "新增上游 MCP 服务"}
      icon={<Icon name="Plug" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) {
          dirtyGuard.requestClose();
        }
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[modalStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View testID="pcc-mcp-server-modal" style={modalStyles.flexBody}>
          {/* 顶部固定模式切换条：可视化表单 / 粘贴 mcpServers JSON */}
          <View style={[modalStyles.topSwitchBar, { borderBottomColor: derived.borderSubtle }]}>
            <View style={modalStyles.modeTabsRow}>
              <Pressable
                testID="pcc-mcp-mode-form"
                accessibilityRole="tab"
                accessibilityState={{ selected: inputMode === "form" }}
                disabled={busy}
                onPress={() => setInputMode("form")}
                style={({ pressed }) => [
                  modalStyles.modeTabBtn,
                  {
                    borderColor: inputMode === "form" ? theme.colors.accent : derived.borderSubtle,
                    backgroundColor: inputMode === "form" ? derived.tintAccent : theme.colors.surface1,
                    opacity: pressed ? 0.82 : 1,
                  },
                ]}
              >
                <Icon
                  name="SlidersHorizontal"
                  size={13}
                  color={inputMode === "form" ? theme.colors.accent : theme.colors.foregroundMuted}
                />
                <Text
                  style={[
                    modalStyles.modeTabText,
                    { color: inputMode === "form" ? theme.colors.accent : theme.colors.foreground },
                  ]}
                >
                  可视化表单
                </Text>
              </Pressable>

              <Pressable
                testID="pcc-mcp-mode-json"
                accessibilityRole="tab"
                accessibilityState={{ selected: inputMode === "json" }}
                disabled={busy}
                onPress={() => setInputMode("json")}
                style={({ pressed }) => [
                  modalStyles.modeTabBtn,
                  {
                    borderColor: inputMode === "json" ? theme.colors.accent : derived.borderSubtle,
                    backgroundColor: inputMode === "json" ? derived.tintAccent : theme.colors.surface1,
                    opacity: pressed ? 0.82 : 1,
                  },
                ]}
              >
                <Icon
                  name="FileJson2"
                  size={13}
                  color={inputMode === "json" ? theme.colors.accent : theme.colors.foregroundMuted}
                />
                <Text
                  style={[
                    modalStyles.modeTabText,
                    { color: inputMode === "json" ? theme.colors.accent : theme.colors.foreground },
                  ]}
                >
                  粘贴 mcpServers JSON
                </Text>
              </Pressable>
            </View>

            {isEdit && (
              <StatusPill theme={theme} label="serverId 只读锁死" tone="muted" showDot={false} />
            )}
          </View>

          {/* 有界 Flex 单滚内容区 */}
          <ScrollView style={modalStyles.scrollArea} contentContainerStyle={modalStyles.scrollContent}>
            {loadingServer ? (
              <View style={modalStyles.loadingWrap} testID="pcc-mcp-edit-loading">
                <Text style={[modalStyles.introText, { color: theme.colors.foregroundMuted }]}>
                  正在安全读取上游「{editingServerId}」脱敏配置...
                </Text>
                <LoadingSkeleton theme={theme} lines={5} />
              </View>
            ) : inputMode === "json" ? (
              <View style={modalStyles.jsonModeWrap} testID="pcc-mcp-json-panel">
                <Text style={[modalStyles.introText, { color: theme.colors.foregroundMuted }]}>
                  支持直接粘贴 Cursor / Claude Desktop 的 {"`{ \"mcpServers\": { ... } }`"} 或单条 MCP JSON 配置（容忍尾逗号与 Markdown 代码块）；疑似密钥字段将自动勾选「🔒 入保险库」。
                </Text>

                <TextInput
                  testID="pcc-mcp-json-input"
                  value={jsonRaw}
                  onChangeText={setJsonRaw}
                  multiline
                  numberOfLines={8}
                  editable={!busy}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder={'{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]\n    }\n  }\n}'}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    modalStyles.jsonInput,
                    {
                      borderColor: derived.borderStrong,
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                />

                {parsedJson && !parsedJson.ok && (
                  <View
                    testID="pcc-mcp-json-error"
                    style={[modalStyles.errorBox, { backgroundColor: derived.tintDanger }]}
                  >
                    <Text style={[modalStyles.errorText, { color: theme.colors.statusDanger }]}>
                      {parsedJson.error}
                    </Text>
                  </View>
                )}

                {parsedJson && parsedJson.warnings.length > 0 && (
                  <View style={[modalStyles.infoBox, { backgroundColor: derived.tintWarning }]}>
                    {parsedJson.warnings.map((w, i) => (
                      <Text key={i} style={[modalStyles.captionText, { color: theme.colors.statusWarning }]}>
                        • {w}
                      </Text>
                    ))}
                  </View>
                )}

                {parsedJson && parsedJson.ok && parsedJson.items.length === 1 && (
                  <View
                    testID="pcc-mcp-json-single-preview"
                    style={[
                      modalStyles.jsonCard,
                      { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <View style={modalStyles.jsonCardHead}>
                      <View style={modalStyles.jsonCardMeta}>
                        <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                          识别到 1 条配置：{parsedJson.items[0]!.name} ({parsedJson.items[0]!.id})
                        </Text>
                        <Text style={[modalStyles.monoCaption, { color: theme.colors.foregroundMuted }]}>
                          {parsedJson.items[0]!.transport} ·{" "}
                          {parsedJson.items[0]!.transport === "stdio"
                            ? `${parsedJson.items[0]!.command ?? ""} ${parsedJson.items[0]!.args.join(" ")}`.trim()
                            : (parsedJson.items[0]!.url ?? "")}
                        </Text>
                      </View>
                      <Pressable
                        testID="pcc-mcp-json-apply-btn"
                        accessibilityRole="button"
                        onPress={() => handleApplyParsedJsonItem(parsedJson.items[0]!)}
                        style={({ pressed }) => [
                          modalStyles.primaryBtn,
                          {
                            backgroundColor: theme.colors.accent,
                            opacity: pressed ? 0.84 : 1,
                          },
                        ]}
                      >
                        <Icon name="Sparkles" size={13} color={theme.colors.accentForeground} />
                        <Text style={[modalStyles.btnText, { color: theme.colors.accentForeground }]}>
                          解析并填充表单
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                )}

                {parsedJson && parsedJson.ok && parsedJson.items.length > 1 && (
                  <View style={modalStyles.jsonMultiWrap} testID="pcc-mcp-json-multi-list">
                    <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                      识别到 {parsedJson.items.length} 条 MCP 配置，请选择其中 1 条填入表单：
                    </Text>
                    {parsedJson.items.map((item) => {
                      const isPicked = selectedJsonItemId === item.id;
                      const secretCount = item.sensitiveEnvKeys.length + item.sensitiveHeaderKeys.length;
                      return (
                        <View
                          key={item.id}
                          testID={`pcc-mcp-json-item-${item.id}`}
                          style={[
                            modalStyles.jsonCard,
                            {
                              borderColor: isPicked ? theme.colors.accent : derived.borderSubtle,
                              backgroundColor: isPicked ? derived.tintAccent : theme.colors.surface1,
                            },
                          ]}
                        >
                          <View style={modalStyles.jsonCardHead}>
                            <View style={modalStyles.jsonCardMeta}>
                              <View style={modalStyles.inlineRow}>
                                <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                                  {item.name} ({item.id})
                                </Text>
                                <StatusPill theme={theme} label={item.transport} tone="muted" showDot={false} />
                                {secretCount > 0 && (
                                  <StatusPill
                                    theme={theme}
                                    label={`${secretCount} 项敏感键`}
                                    tone="warning"
                                    showDot={false}
                                  />
                                )}
                              </View>
                              <Text
                                numberOfLines={1}
                                style={[modalStyles.monoCaption, { color: theme.colors.foregroundMuted }]}
                              >
                                {item.transport === "stdio"
                                  ? `${item.command ?? ""} ${item.args.join(" ")}`.trim()
                                  : (item.url ?? "")}
                              </Text>
                            </View>
                            <Pressable
                              testID={`pcc-mcp-json-pick-${item.id}`}
                              accessibilityRole="button"
                              onPress={() => handleApplyParsedJsonItem(item)}
                              style={({ pressed }) => [
                                modalStyles.smallBtn,
                                {
                                  borderColor: theme.colors.accent,
                                  backgroundColor: theme.colors.surface0,
                                  opacity: pressed ? 0.8 : 1,
                                },
                              ]}
                            >
                              <Text style={[modalStyles.smallBtnText, { color: theme.colors.accent }]}>
                                {isPicked ? "已选中 · 重新填入" : "选择并填入"}
                              </Text>
                            </Pressable>
                          </View>
                        </View>
                      );
                    })}
                  </View>
                )}
              </View>
            ) : (
              <>
                <Text style={[modalStyles.introText, { color: theme.colors.foregroundMuted }]}>
                  自动隔离敏感凭据入保险库并递增配置修订号（configRevision）；保存后立即同步至当前各受管端点。
                </Text>

                {jsonAppliedNote && (
                  <View
                    testID="pcc-mcp-json-applied-banner"
                    style={[modalStyles.infoBox, { backgroundColor: derived.tintAccent }]}
                  >
                    <Text style={[modalStyles.captionText, { color: theme.colors.accent }]}>
                      {jsonAppliedNote}
                    </Text>
                  </View>
                )}

                <FormField
                  theme={theme}
                  testID="pcc-mcp-field-id"
                  label="上游标识 (serverId)"
                  required
                  hint={
                    isEdit
                      ? "编辑模式锁死 serverId，避免破坏各端点的工具授权策略映射。"
                      : "仅支持字母、数字、点、下划线与短横线（如 github-mcp）。"
                  }
                  status={isEdit ? "idle" : serverIdValidation.status}
                  message={isEdit ? null : serverIdValidation.message}
                >
                  <TextInput
                    testID="pcc-mcp-form-id"
                    value={draft.serverId}
                    onChangeText={(text) => {
                      updateDraft((prev) => ({ ...prev, serverId: text }));
                      serverIdValidation.handleChange(text);
                    }}
                    onBlur={() => {
                      if (!isEdit) serverIdValidation.handleBlur(draft.serverId);
                    }}
                    editable={!busy && !isEdit}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="例如 my-mcp（仅字母、数字与短横线）"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      modalStyles.input,
                      {
                        borderColor: derived.borderStrong,
                        color: isEdit ? theme.colors.foregroundMuted : theme.colors.foreground,
                        backgroundColor: isEdit ? theme.colors.surface2 : theme.colors.surface1,
                      },
                    ]}
                  />
                </FormField>

                <FormField
                  theme={theme}
                  testID="pcc-mcp-field-name"
                  label="展示名称（可选）"
                  status={nameValidation.status}
                  message={nameValidation.message}
                >
                  <TextInput
                    testID="pcc-mcp-form-name"
                    value={draft.name}
                    onChangeText={(text) => {
                      updateDraft((prev) => ({ ...prev, name: text }));
                      nameValidation.handleChange(text);
                    }}
                    onBlur={() => nameValidation.handleBlur(draft.name)}
                    editable={!busy}
                    placeholder="留空默认与 serverId 一致"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      modalStyles.input,
                      {
                        borderColor: derived.borderStrong,
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  />
                </FormField>

                <View style={modalStyles.fieldGroup}>
                  <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>传输协议</Text>
                  <View style={modalStyles.transportRow}>
                    {TRANSPORT_OPTIONS.map((opt) => {
                      const active = draft.transport === opt.value;
                      return (
                        <Pressable
                          key={opt.value}
                          testID={`pcc-mcp-form-transport-${opt.value}`}
                          accessibilityRole="radio"
                          accessibilityState={{ checked: active, disabled: busy }}
                          disabled={busy}
                          onPress={() => {
                            updateDraft((prev) => ({ ...prev, transport: opt.value }));
                            endpointValidation.reset();
                            argsValidation.reset();
                          }}
                          style={({ pressed }) => [
                            modalStyles.transportOption,
                            {
                              borderColor: active ? theme.colors.accent : derived.borderSubtle,
                              backgroundColor: active ? derived.tintAccent : theme.colors.surface1,
                              opacity: pressed ? 0.8 : 1,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              modalStyles.transportName,
                              { color: active ? theme.colors.accent : theme.colors.foreground },
                            ]}
                          >
                            {opt.label}
                          </Text>
                          <Text style={[modalStyles.transportHint, { color: theme.colors.foregroundMuted }]}>
                            {opt.hint}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                <FormField
                  theme={theme}
                  testID="pcc-mcp-field-target"
                  label={draft.transport === "stdio" ? "启动命令 (command)" : "服务端点 URL"}
                  required
                  status={endpointValidation.status}
                  message={endpointValidation.message}
                >
                  <TextInput
                    testID="pcc-mcp-form-target"
                    value={draft.endpointVal}
                    onChangeText={(text) => {
                      updateDraft((prev) => ({ ...prev, endpointVal: text }));
                      endpointValidation.handleChange(text);
                    }}
                    onBlur={() => endpointValidation.handleBlur(draft.endpointVal)}
                    editable={!busy}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder={
                      draft.transport === "stdio"
                        ? "例如 npx 或 node"
                        : "例如 http://127.0.0.1:8120/mcp"
                    }
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      modalStyles.input,
                      {
                        borderColor: derived.borderStrong,
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  />
                </FormField>

                {draft.transport === "stdio" ? (
                  <>
                    <FormField
                      theme={theme}
                      testID="pcc-mcp-field-args"
                      label="命令参数 (args，支持 POSIX 引号与含空格路径)"
                      hint={'支持双引号/单引号包裹含空格路径，例如 -y @modelcontextprotocol/server-filesystem "/Users/My Folder"'}
                      status={argsValidation.status}
                      message={argsValidation.message}
                    >
                      <TextInput
                        testID="pcc-mcp-form-args"
                        value={draft.argsText}
                        onChangeText={(text) => {
                          updateDraft((prev) => ({ ...prev, argsText: text }));
                          // 遇未闭合引号即时标红阻断提交，闭合后即时转绿
                          if (parsePosixArgs(text).unclosedQuote) {
                            argsValidation.validateNow(text);
                          } else {
                            argsValidation.handleChange(text);
                          }
                        }}
                        onBlur={() => argsValidation.handleBlur(draft.argsText)}
                        editable={!busy}
                        autoCapitalize="none"
                        autoCorrect={false}
                        placeholder='例如 -y @modelcontextprotocol/server-filesystem "/path/with spaces"'
                        placeholderTextColor={theme.colors.foregroundMuted}
                        style={[
                          modalStyles.input,
                          {
                            borderColor:
                              argsValidation.status === "error"
                                ? theme.colors.statusDanger
                                : derived.borderStrong,
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      />
                    </FormField>

                    <FormField
                      theme={theme}
                      testID="pcc-mcp-field-cwd"
                      label="工作目录 (cwd，可选)"
                      hint="本地子进程启动时的当前工作目录，留空默认继承宿主目录。"
                    >
                      <TextInput
                        testID="pcc-mcp-form-cwd"
                        value={draft.cwd}
                        onChangeText={(text) => updateDraft((prev) => ({ ...prev, cwd: text }))}
                        editable={!busy}
                        autoCapitalize="none"
                        autoCorrect={false}
                        placeholder="例如 /Users/dev/workspace"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        style={[
                          modalStyles.input,
                          {
                            borderColor: derived.borderStrong,
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      />
                    </FormField>

                    {renderKvEditor("env")}
                  </>
                ) : (
                  renderKvEditor("headers")
                )}

                {/* 启用开关：创建后立即启用（默认 true，透传 upsert_server.enabled） */}
                <View
                  style={[
                    modalStyles.enabledRow,
                    { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <View style={modalStyles.enabledTextCol}>
                    <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                      {isEdit ? "保存后保持启用" : "创建后立即启用"}
                    </Text>
                    <Text style={[modalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                      启用后立即触发连接与工具列表同步；关闭则仅保存配置不启动连接。
                    </Text>
                  </View>
                  <ToggleSwitch
                    theme={theme}
                    checked={draft.enabled}
                    disabled={busy}
                    testID="pcc-mcp-form-enabled-toggle"
                    accessibilityLabel={isEdit ? "保存后保持启用" : "创建后立即启用"}
                    onChange={(nextEnabled) => updateDraft((prev) => ({ ...prev, enabled: nextEnabled }))}
                  />
                </View>
              </>
            )}

            {/* 内联零落盘探测结果胶囊 */}
            {probeResult && (
              <View
                testID="pcc-mcp-probe-result"
                style={[
                  modalStyles.probeBox,
                  {
                    borderColor: probeResult.ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
                    backgroundColor: probeResult.ok ? derived.tintSuccess : derived.tintDanger,
                  },
                ]}
              >
                {probeResult.ok ? (
                  <>
                    <View style={modalStyles.probeHead}>
                      <Text style={[modalStyles.probeTitle, { color: theme.colors.statusSuccess }]}>
                        ✓ 握手成功 · 发现 {probeResult.toolCount} 个工具 · 预估{" "}
                        {formatMcpByteSize(probeResult.estimatedUtf8Bytes)}
                        {probeResult.latencyMs > 0 ? ` (${probeResult.latencyMs}ms)` : ""}
                      </Text>
                      {probeResult.toolNames.length > 0 && (
                        <Pressable
                          testID="pcc-mcp-probe-tools-toggle"
                          accessibilityRole="button"
                          onPress={() => setProbeToolsExpanded((prev) => !prev)}
                          style={modalStyles.probeExpandBtn}
                        >
                          <Text style={[modalStyles.smallBtnText, { color: theme.colors.statusSuccess }]}>
                            {probeToolsExpanded ? "收起工具名" : "展开工具名"}
                          </Text>
                          <Icon
                            name={probeToolsExpanded ? "ChevronUp" : "ChevronDown"}
                            size={12}
                            color={theme.colors.statusSuccess}
                          />
                        </Pressable>
                      )}
                    </View>
                    {probeToolsExpanded && probeResult.toolNames.length > 0 && (
                      <Text
                        testID="pcc-mcp-probe-tools-list"
                        style={[modalStyles.monoCaption, { color: theme.colors.foreground }]}
                      >
                        {probeResult.toolNames.join(", ")}
                      </Text>
                    )}
                  </>
                ) : (
                  <Text style={[modalStyles.errorText, { color: theme.colors.statusDanger }]}>
                    握手失败{probeResult.errorCode ? ` [${probeResult.errorCode}]` : ""}：
                    {probeResult.error ?? "未知错误"}
                  </Text>
                )}
              </View>
            )}

            {displayError && (
              <View
                testID="pcc-mcp-form-error"
                style={[modalStyles.errorBox, { backgroundColor: derived.tintDanger }]}
              >
                <Text style={[modalStyles.errorText, { color: theme.colors.statusDanger }]}>
                  {displayError}
                </Text>
              </View>
            )}
          </ScrollView>

          {/* 未保存草稿关闭确认横幅 */}
          {dirtyGuard.guardVisible && (
            <View style={modalStyles.guardWrap}>
              <DirtyGuardBanner
                theme={theme}
                visible={dirtyGuard.guardVisible}
                message={dirtyGuard.promptMessage}
                onContinue={dirtyGuard.continueEditing}
                onDiscard={dirtyGuard.discardAndClose}
                testID="pcc-mcp-dirty-guard"
              />
            </View>
          )}

          {/* 固定底部操作栏：左侧测试握手 + 右侧取消/保存 */}
          <View style={[modalStyles.footerRow, { borderTopColor: derived.borderSubtle }]}>
            <View style={modalStyles.footerLeft}>
              {onProbeDraft && (
                <Pressable
                  testID="pcc-mcp-probe-btn"
                  accessibilityRole="button"
                  disabled={busy || probing || Boolean(loadServerError) || hasArgsUnclosedQuote}
                  onPress={() => {
                    void handleProbe();
                  }}
                  style={({ pressed }) => [
                    modalStyles.cancelBtn,
                    {
                      borderColor: derived.borderStrong,
                      backgroundColor: theme.colors.surface1,
                      opacity:
                        busy || probing || Boolean(loadServerError) || hasArgsUnclosedQuote
                          ? 0.5
                          : pressed
                            ? 0.8
                            : 1,
                    },
                  ]}
                >
                  <Icon name="Activity" size={13} color={theme.colors.accent} />
                  <Text style={[modalStyles.btnText, { color: theme.colors.foreground }]}>
                    {probing ? "探测中..." : "测试握手 & 预览工具"}
                  </Text>
                </Pressable>
              )}
            </View>

            <View style={modalStyles.footerRight}>
              <Pressable
                testID="pcc-mcp-form-cancel-btn"
                accessibilityRole="button"
                disabled={saving}
                onPress={() => dirtyGuard.requestClose()}
                style={({ pressed }) => [
                  modalStyles.cancelBtn,
                  {
                    borderColor: derived.borderSubtle,
                    backgroundColor: theme.colors.surface1,
                    opacity: saving ? 0.5 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Text style={[modalStyles.btnText, { color: theme.colors.foreground }]}>取消</Text>
              </Pressable>

              <Pressable
                testID="pcc-mcp-form-save-btn"
                accessibilityRole="button"
                disabled={saveDisabled}
                onPress={() => {
                  void handleSave();
                }}
                style={({ pressed }) => [
                  modalStyles.primaryBtn,
                  {
                    backgroundColor: saveDisabled ? theme.colors.surface2 : theme.colors.accent,
                    opacity: saveDisabled ? 0.55 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Icon
                  name="Check"
                  size={14}
                  color={saveDisabled ? theme.colors.foregroundMuted : theme.colors.accentForeground}
                />
                <Text
                  style={[
                    modalStyles.btnText,
                    {
                      color: saveDisabled
                        ? theme.colors.foregroundMuted
                        : theme.colors.accentForeground,
                    },
                  ]}
                >
                  {saving ? "保存中..." : isEdit ? "保存修改" : "保存上游"}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const modalStyles = StyleSheet.create({
  modalContent: {
    flex: 1,
    minHeight: 0,
  },
  flexBody: {
    flex: 1,
    minHeight: 0,
    flexDirection: "column",
  },
  topSwitchBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingBottom: PCC_SPACING.sm,
    borderBottomWidth: 1,
  },
  modeTabsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  modeTabBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  modeTabText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    gap: PCC_SPACING.md,
    paddingVertical: PCC_SPACING.md,
  },
  loadingWrap: {
    gap: PCC_SPACING.sm,
  },
  introText: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
  },
  monoCaption: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
    lineHeight: 16,
  },
  fieldGroup: {
    gap: 5,
  },
  fieldLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  input: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: PCC_FONT_SIZE.cardTitle,
  },
  transportRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  transportOption: {
    flexGrow: 1,
    minWidth: 100,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 2,
  },
  transportName: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
    fontFamily: "monospace",
  },
  transportHint: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  kvSection: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.item,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  kvHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  kvTitleGroup: {
    gap: 2,
    flexShrink: 1,
  },
  kvList: {
    gap: PCC_SPACING.sm,
  },
  kvRowCard: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    padding: PCC_SPACING.sm,
    gap: PCC_SPACING.sm,
  },
  kvRowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  kvKeyInput: {
    flex: 1,
    minWidth: 120,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: PCC_FONT_SIZE.body,
    fontFamily: "monospace",
  },
  vaultToggleChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  removeRowBtn: {
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  smallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  smallBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  enabledRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.md,
    padding: PCC_SPACING.md,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.item,
  },
  enabledTextCol: {
    flex: 1,
    gap: 2,
  },
  jsonModeWrap: {
    gap: PCC_SPACING.sm,
  },
  jsonInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: PCC_FONT_SIZE.body,
    fontFamily: "monospace",
    minHeight: 150,
    textAlignVertical: "top",
  },
  jsonMultiWrap: {
    gap: PCC_SPACING.sm,
  },
  jsonCard: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.item,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.xs,
  },
  jsonCardHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  jsonCardMeta: {
    flex: 1,
    minWidth: 180,
    gap: 3,
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  infoBox: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 3,
  },
  probeBox: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.item,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 6,
  },
  probeHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  probeTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    flexShrink: 1,
  },
  probeExpandBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  errorBox: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  errorText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  guardWrap: {
    paddingTop: PCC_SPACING.sm,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
  },
  footerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
  },
  footerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
    marginLeft: "auto",
  },
  cancelBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 32,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 32,
    paddingHorizontal: 14,
    borderRadius: PCC_RADIUS.control,
  },
  btnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});
