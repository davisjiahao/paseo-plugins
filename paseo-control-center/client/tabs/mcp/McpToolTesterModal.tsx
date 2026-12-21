import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与副作用钩子
import { Platform, Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 RN 布局与交互组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题类型
import { useRpc } from "@getpaseo/plugin/client"; // 引入强类型 RPC 钩子
import { Icon, Modal, ScrollView, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal/ScrollView/TextInput/Icon 与剪贴板
import {
  mcpCallToolRpc,
  mcpListToolSchemasRpc,
  type McpToolSchemaView,
} from "../../../shared/rpc"; // 引入 P4-A MCP 工具元数据与试调 RPC 契约
import { SegmentedControl, StatusPill } from "../../shell/primitives"; // 复用全局柔和状态胶囊与分段控制器
import { derivePccTheme, getToneTint } from "../../shell/theme-derive"; // 复用亮/暗派生色引擎（零静态 hex）
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
} from "../../shell/tokens"; // 复用全局设计 Token
import type { McpServerItemView } from "./mcp-tab-state"; // 引入 MCP 服务视图类型
import {
  MCP_TESTER_DEFAULT_TIMEOUT_SEC,
  buildBestEffortMcpArgsJsonFromForm,
  buildInitialMcpFormValues,
  buildMcpArgsFromForm,
  classifyMcpTesterError,
  createMonotonicMcpOpGuard,
  extractMcpSchemaFields,
  filterMcpToolSchemas,
  formatEnumOptionLabel,
  formatMcpCallResultDisplay,
  formatMcpErrorCodeLabel,
  hydrateMcpFormFromJson,
  parseMcpRawArgsJson,
  parseMcpTimeoutSecToMs,
  serializeMcpArgsToJson,
  type McpCallToolOutput,
  type McpTesterErrorInfo,
} from "./mcp-tool-tester-helpers"; // 引入 MCP 工具试调纯函数与单调 opId 守卫

// 改动原因：P4-B 新建 McpTab 内嵌「工具试调」弹窗，自动调用 pcc.mcp.list_tool_schemas 拉取工具列表，按 inputSchema 生成表单并支持 JSON 原文切换，通过 pcc.mcp.call_tool 受控试调并展示脱敏结果与截断提示；影响范围：client/tabs/mcp/

const MONO_FONT_FAMILY = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

type McpInputMode = "form" | "json";
type McpResultViewMode = "text" | "content_json";

export interface McpToolTesterModalProps { // MCP 工具试调弹窗外部属性
  readonly open: boolean;
  readonly theme: PluginTheme;
  readonly server: McpServerItemView | null;
  readonly onClose: () => void;
}

export function McpToolTesterModal({
  open,
  theme,
  server,
  onClose,
}: McpToolTesterModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const toast = useToast();
  const listToolSchemas = useRpc(mcpListToolSchemasRpc);
  const callTool = useRpc(mcpCallToolRpc);

  const mountedRef = useRef(true);
  const schemaGuardRef = useRef(createMonotonicMcpOpGuard());
  const callGuardRef = useRef(createMonotonicMcpOpGuard());

  const [loadingSchemas, setLoadingSchemas] = useState(false);
  const [schemaError, setSchemaError] = useState<McpTesterErrorInfo | null>(null);
  const [tools, setTools] = useState<McpToolSchemaView[]>([]);
  const [toolSearch, setToolSearch] = useState("");
  const [selectedToolName, setSelectedToolName] = useState<string | null>(null);
  const selectedToolNameRef = useRef<string | null>(null);
  selectedToolNameRef.current = selectedToolName;

  const [inputMode, setInputMode] = useState<McpInputMode>("form");
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [rawJsonText, setRawJsonText] = useState<string>("{}");
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const [timeoutSecText, setTimeoutSecText] = useState<string>(String(MCP_TESTER_DEFAULT_TIMEOUT_SEC));

  const [calling, setCalling] = useState(false);
  const [callRpcError, setCallRpcError] = useState<McpTesterErrorInfo | null>(null);
  const [callResult, setCallResult] = useState<McpCallToolOutput | null>(null);
  const [resultViewMode, setResultViewMode] = useState<McpResultViewMode>("text");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      schemaGuardRef.current.invalidate();
      callGuardRef.current.invalidate();
    };
  }, []);

  const selectedTool = useMemo(
    () => tools.find((t) => t.name === selectedToolName) ?? null,
    [selectedToolName, tools],
  );
  const schemaFields = useMemo(
    () => extractMcpSchemaFields(selectedTool?.inputSchema),
    [selectedTool],
  );
  const filteredTools = useMemo(
    () => filterMcpToolSchemas(tools, toolSearch),
    [toolSearch, tools],
  );

  const initializeToolInputs = useCallback((tool: McpToolSchemaView | null) => {
    const fields = extractMcpSchemaFields(tool?.inputSchema);
    const initial = buildInitialMcpFormValues(fields);
    setFormValues(initial);
    setFieldErrors({});
    setRawJsonText(buildBestEffortMcpArgsJsonFromForm(fields, initial));
    setInputMode(fields.length > 0 ? "form" : "json");
    setSyncNotice(null);
    setInputError(null);
    setCallRpcError(null);
    setCallResult(null);
  }, []);

  const loadSchemas = useCallback(
    async (serverId: string) => {
      const opId = schemaGuardRef.current.begin();
      setLoadingSchemas(true);
      setSchemaError(null);
      try {
        const res = await listToolSchemas({ serverId });
        if (!mountedRef.current || !schemaGuardRef.current.isCurrent(opId)) return;
        if (!res.ok) {
          setTools([]);
          selectedToolNameRef.current = null;
          setSelectedToolName(null);
          setSchemaError({
            unsupported: false,
            tone: "danger",
            message: `${formatMcpErrorCodeLabel(res.code)} (${res.code})：${res.message}`,
          });
          return;
        }
        setTools(res.tools);
        const prevName = selectedToolNameRef.current;
        const kept = prevName && res.tools.some((t) => t.name === prevName) ? prevName : (res.tools[0]?.name ?? null);
        const nextTool = res.tools.find((t) => t.name === kept) ?? null;
        selectedToolNameRef.current = kept;
        setSelectedToolName(kept);
        initializeToolInputs(nextTool);
      } catch (err) {
        if (!mountedRef.current || !schemaGuardRef.current.isCurrent(opId)) return;
        setTools([]);
        selectedToolNameRef.current = null;
        setSelectedToolName(null);
        setSchemaError(classifyMcpTesterError(err, "pcc.mcp.list_tool_schemas"));
      } finally {
        if (mountedRef.current && schemaGuardRef.current.isCurrent(opId)) {
          setLoadingSchemas(false);
        }
      }
    },
    [initializeToolInputs, listToolSchemas],
  );

  useEffect(() => {
    if (!open || !server) {
      schemaGuardRef.current.invalidate();
      callGuardRef.current.invalidate();
      setLoadingSchemas(false);
      setCalling(false);
      return;
    }
    setToolSearch("");
    setTools([]);
    selectedToolNameRef.current = null;
    setSelectedToolName(null);
    setSchemaError(null);
    setInputError(null);
    setSyncNotice(null);
    setCallRpcError(null);
    setCallResult(null);
    setResultViewMode("text");
    setTimeoutSecText(String(MCP_TESTER_DEFAULT_TIMEOUT_SEC));
    void loadSchemas(server.serverId);
  }, [loadSchemas, open, server]);

  const handleSelectTool = useCallback(
    (tool: McpToolSchemaView) => {
      if (calling) return;
      callGuardRef.current.invalidate();
      selectedToolNameRef.current = tool.name;
      setSelectedToolName(tool.name);
      initializeToolInputs(tool);
    },
    [calling, initializeToolInputs],
  );

  const handleSwitchInputMode = useCallback(
    (nextMode: McpInputMode) => {
      if (calling || nextMode === inputMode) return;
      setInputError(null);
      setSyncNotice(null);

      if (nextMode === "json") {
        // 从表单安全同步到 JSON 原文：逐字段按 kind 独立转型，避免因其他必填项留空劣化参数类型
        const built = buildMcpArgsFromForm(schemaFields, formValues);
        if (built.ok) {
          setRawJsonText(serializeMcpArgsToJson(built.args));
          setFieldErrors({});
        } else {
          setRawJsonText(buildBestEffortMcpArgsJsonFromForm(schemaFields, formValues));
        }
        setInputMode("json");
        return;
      }

      // 从 JSON 原文安全同步回表单：若 JSON 语法非法则留在 JSON 模式并给出清晰提示，绝不静默丢弃草稿
      const hydrated = hydrateMcpFormFromJson(schemaFields, rawJsonText);
      if (!hydrated.ok) {
        setInputError(`无法切回表单模式：${hydrated.message}`);
        return;
      }
      setFormValues(hydrated.values);
      setFieldErrors({});
      if (hydrated.extraKeys.length > 0) {
        setSyncNotice(
          `JSON 中包含未在 schema 声明的额外字段（${hydrated.extraKeys.join("、")}），表单模式仅提交已声明字段；如需保留请切回 JSON 原文模式。`,
        );
      }
      setInputMode("form");
    },
    [calling, formValues, inputMode, rawJsonText, schemaFields],
  );

  const handleRunToolCall = useCallback(async () => {
    if (!server || !selectedTool || calling) return;
    const parsedTimeout = parseMcpTimeoutSecToMs(timeoutSecText);
    if (!parsedTimeout.ok) {
      setInputError(parsedTimeout.message);
      return;
    }

    let args: Record<string, unknown>;
    if (inputMode === "form") {
      const built = buildMcpArgsFromForm(schemaFields, formValues);
      if (!built.ok) {
        setFieldErrors(built.fieldErrors);
        setInputError(built.message);
        return;
      }
      setFieldErrors({});
      args = built.args;
    } else {
      const parsed = parseMcpRawArgsJson(rawJsonText);
      if (!parsed.ok) {
        setInputError(parsed.message);
        return;
      }
      args = parsed.args;
    }

    const opId = callGuardRef.current.begin();
    setCalling(true);
    setInputError(null);
    setCallRpcError(null);
    try {
      const res = await callTool({
        serverId: server.serverId,
        toolName: selectedTool.name,
        args,
        timeoutMs: parsedTimeout.timeoutMs,
      });
      if (!mountedRef.current || !callGuardRef.current.isCurrent(opId)) return;
      setCallResult(res);
      setResultViewMode("text");
    } catch (err) {
      if (!mountedRef.current || !callGuardRef.current.isCurrent(opId)) return;
      setCallResult(null);
      setCallRpcError(classifyMcpTesterError(err, "pcc.mcp.call_tool"));
    } finally {
      if (mountedRef.current && callGuardRef.current.isCurrent(opId)) {
        setCalling(false);
      }
    }
  }, [callTool, calling, formValues, inputMode, rawJsonText, schemaFields, selectedTool, server, timeoutSecText]);

  const resultDisplay = useMemo(
    () => (callResult ? formatMcpCallResultDisplay(callResult) : null),
    [callResult],
  );

  const activeOutputString = useMemo(() => {
    if (!resultDisplay) return "";
    return resultViewMode === "text" ? resultDisplay.outputText : resultDisplay.structuredJson;
  }, [resultDisplay, resultViewMode]);

  const handleCopyOutput = useCallback(() => {
    if (!activeOutputString) return;
    void copyText(activeOutputString)
      .then(() => {
        if (!mountedRef.current) return;
        toast.show("已复制试调返回内容", { variant: "success" });
      })
      .catch(() => {
        if (!mountedRef.current) return;
        toast.error("复制失败，请手动选中复制");
      });
  }, [activeOutputString, toast]);

  const inputModeItems = useMemo(
    () => [
      { value: "form" as const, label: "表单参数", testID: "pcc-mcp-tester-mode-form" },
      { value: "json" as const, label: "JSON 原文", testID: "pcc-mcp-tester-mode-json" },
    ],
    [],
  );

  const resultModeItems = useMemo(
    () => [
      { value: "text" as const, label: "文本输出", testID: "pcc-mcp-tester-res-text" },
      { value: "content_json" as const, label: "Content JSON", testID: "pcc-mcp-tester-res-json" },
    ],
    [],
  );

  if (!open || !server) return null;

  const isBusy = calling || loadingSchemas;
  const schemaErrorTint = schemaError ? getToneTint(derived, schemaError.tone) : null;
  const callErrorTint = callRpcError ? getToneTint(derived, callRpcError.tone) : null;

  return (
    <Modal
      title={`工具试调 · ${server.name}`}
      icon={<Icon name="Wrench" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !calling) {
          onClose();
        }
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[styles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View testID="pcc-mcp-tool-tester-modal" style={styles.flexBody}>
          <ScrollView style={styles.scrollArea} contentContainerStyle={styles.scrollContent}>
            {/* 1. 顶部服务信息与刷新工具列表 */}
            <View style={styles.rowBetween}>
              <View style={styles.chipWrap}>
                <StatusPill theme={theme} label={server.serverId} tone="accent" showDot={false} size="sm" />
                <StatusPill theme={theme} label={server.transport} tone="muted" showDot={false} size="sm" />
                <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                  共 {tools.length} 个工具
                </Text>
              </View>

              <Pressable
                testID="pcc-mcp-tester-refresh-btn"
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => {
                  void loadSchemas(server.serverId);
                }}
                style={({ pressed }) => [
                  styles.miniBtn,
                  {
                    backgroundColor: theme.colors.surface2,
                    opacity: isBusy ? 0.5 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
                <Text style={[styles.miniBtnText, { color: theme.colors.foreground }]}>
                  {loadingSchemas ? "拉取中…" : "刷新工具"}
                </Text>
              </Pressable>
            </View>

            {/* 工具列表搜索 + 选择区 */}
            <View style={styles.sectionBlock}>
              <View
                style={[
                  styles.searchWrap,
                  { backgroundColor: theme.colors.surface1, borderColor: derived.borderSubtle },
                ]}
              >
                <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
                <TextInput
                  testID="pcc-mcp-tester-tool-search"
                  value={toolSearch}
                  onChangeText={setToolSearch}
                  editable={!loadingSchemas}
                  placeholder="搜索工具名称或功能描述…"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  style={[styles.searchInput, { color: theme.colors.foreground }]}
                />
              </View>

              {loadingSchemas && tools.length === 0 ? (
                <View
                  testID="pcc-mcp-tester-loading-schemas"
                  style={[styles.noticeBanner, { backgroundColor: derived.tintAccent }]}
                >
                  <Icon name="Loader" size={14} color={theme.colors.accent} />
                  <Text style={[styles.noticeText, { color: theme.colors.accent }]}>
                    正在通过 pcc.mcp.list_tool_schemas 拉取「{server.name}」的完整工具元数据…
                  </Text>
                </View>
              ) : schemaError && schemaErrorTint ? (
                <View
                  testID="pcc-mcp-tester-schema-error"
                  accessibilityRole="alert"
                  style={[styles.noticeBanner, { backgroundColor: schemaErrorTint.bg }]}
                >
                  <Icon
                    name={schemaError.unsupported ? "Info" : "AlertCircle"}
                    size={14}
                    color={schemaErrorTint.fg}
                  />
                  <Text style={[styles.noticeText, { color: schemaErrorTint.fg }]}>{schemaError.message}</Text>
                </View>
              ) : filteredTools.length === 0 ? (
                <View
                  testID="pcc-mcp-tester-empty-tools"
                  style={[styles.noticeBanner, { backgroundColor: derived.tintMuted }]}
                >
                  <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
                    {tools.length === 0 ? "该服务当前未暴露可调用工具。" : `未找到匹配「${toolSearch}」的工具。`}
                  </Text>
                </View>
              ) : (
                <View testID="pcc-mcp-tester-tool-list" style={styles.toolList}>
                  {filteredTools.map((tool) => {
                    const selected = tool.name === selectedToolName;
                    const fieldsCount = extractMcpSchemaFields(tool.inputSchema).length;
                    return (
                      <Pressable
                        key={tool.name}
                        testID={`pcc-mcp-tester-tool-item-${tool.name}`}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected, disabled: calling }}
                        disabled={calling}
                        onPress={() => handleSelectTool(tool)}
                        style={({ pressed }) => [
                          styles.toolItem,
                          {
                            borderColor: selected ? theme.colors.accent : derived.borderSubtle,
                            backgroundColor: selected ? derived.surfaceSelected : theme.colors.surface1,
                            opacity: calling ? 0.6 : pressed ? 0.82 : 1,
                          },
                        ]}
                      >
                        <View style={styles.rowBetween}>
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.toolName,
                              { color: selected ? theme.colors.accent : theme.colors.foreground },
                            ]}
                          >
                            {tool.name}
                          </Text>
                          <Text style={[styles.microText, { color: theme.colors.foregroundMuted }]}>
                            {fieldsCount} 参数
                          </Text>
                        </View>
                        {tool.description ? (
                          <Text
                            numberOfLines={2}
                            style={[styles.captionText, { color: theme.colors.foregroundMuted }]}
                          >
                            {tool.description}
                          </Text>
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              )}
            </View>

            {/* 2. 选中工具参数编辑区（动态表单 + JSON 原文一键切换） */}
            {selectedTool ? (
              <View
                testID="pcc-mcp-tester-args-section"
                style={[
                  styles.sectionCard,
                  { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
                ]}
              >
                <View style={styles.rowBetween}>
                  <View style={styles.toolHeaderCol}>
                    <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>
                      入参配置 · {selectedTool.name}
                    </Text>
                    {selectedTool.description ? (
                      <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                        {selectedTool.description}
                      </Text>
                    ) : null}
                  </View>
                  <SegmentedControl
                    theme={theme}
                    items={inputModeItems}
                    value={inputMode}
                    onChange={handleSwitchInputMode}
                    compact
                  />
                </View>

                {syncNotice ? (
                  <View style={[styles.noticeBanner, { backgroundColor: derived.tintWarning }]}>
                    <Icon name="Info" size={13} color={theme.colors.statusWarning} />
                    <Text style={[styles.noticeText, { color: theme.colors.statusWarning }]}>{syncNotice}</Text>
                  </View>
                ) : null}

                {inputMode === "form" ? (
                  schemaFields.length === 0 ? (
                    <Text
                      testID="pcc-mcp-tester-no-params"
                      style={[styles.captionText, { color: theme.colors.foregroundMuted }]}
                    >
                      该工具未声明入参字段，可直接点击下方「运行试调」，或切至「JSON 原文」补充自定义参数。
                    </Text>
                  ) : (
                    <View style={styles.fieldsList}>
                      {schemaFields.map((field) => {
                        const value = formValues[field.name] ?? "";
                        const errMsg = fieldErrors[field.name];

                        return (
                          <View key={field.name} style={styles.fieldGroup}>
                            <View style={styles.fieldHead}>
                              <Text style={[styles.fieldName, { color: theme.colors.foreground }]}>
                                {field.name}
                              </Text>
                              <Text style={[styles.microTag, { color: theme.colors.foregroundMuted }]}>
                                {field.kind}
                              </Text>
                              {field.required ? (
                                <Text style={[styles.requiredTag, { color: theme.colors.statusDanger }]}>
                                  * 必填
                                </Text>
                              ) : null}
                            </View>
                            {field.description ? (
                              <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                                {field.description}
                              </Text>
                            ) : null}

                            {field.kind === "boolean" ? (
                              <View style={styles.chipWrap}>
                                {(
                                  [
                                    ...(field.required ? [] : [{ val: "", label: "未设置" }]),
                                    { val: "true", label: "true" },
                                    { val: "false", label: "false" },
                                  ] as const
                                ).map((opt) => {
                                  const active = value === opt.val;
                                  return (
                                    <Pressable
                                      key={opt.label}
                                      testID={`pcc-mcp-field-${field.name}-${opt.val || "unset"}`}
                                      accessibilityRole="radio"
                                      accessibilityState={{ checked: active }}
                                      disabled={calling}
                                      onPress={() => {
                                        setFormValues((prev) => ({ ...prev, [field.name]: opt.val }));
                                        setFieldErrors((prev) => {
                                          if (!prev[field.name]) return prev;
                                          const next = { ...prev };
                                          delete next[field.name];
                                          return next;
                                        });
                                      }}
                                      style={[
                                        styles.choiceChip,
                                        {
                                          borderColor: active ? theme.colors.accent : derived.borderSubtle,
                                          backgroundColor: active ? derived.tintAccent : theme.colors.surface0,
                                        },
                                      ]}
                                    >
                                      <Text
                                        style={[
                                          styles.captionStrong,
                                          { color: active ? theme.colors.accent : theme.colors.foreground },
                                        ]}
                                      >
                                        {opt.label}
                                      </Text>
                                    </Pressable>
                                  );
                                })}
                              </View>
                            ) : field.kind === "enum" && field.enumValues ? (
                              <View style={styles.chipWrap}>
                                {!field.required ? (
                                  <Pressable
                                    testID={`pcc-mcp-field-${field.name}-unset`}
                                    accessibilityRole="radio"
                                    accessibilityState={{ checked: value === "" }}
                                    disabled={calling}
                                    onPress={() => setFormValues((prev) => ({ ...prev, [field.name]: "" }))}
                                    style={[
                                      styles.choiceChip,
                                      {
                                        borderColor: value === "" ? theme.colors.accent : derived.borderSubtle,
                                        backgroundColor: value === "" ? derived.tintAccent : theme.colors.surface0,
                                      },
                                    ]}
                                  >
                                    <Text
                                      style={[
                                        styles.captionStrong,
                                        { color: value === "" ? theme.colors.accent : theme.colors.foregroundMuted },
                                      ]}
                                    >
                                      未设置
                                    </Text>
                                  </Pressable>
                                ) : null}
                                {field.enumValues.map((enumVal) => {
                                  const label = formatEnumOptionLabel(enumVal);
                                  const active = value === label;
                                  return (
                                    <Pressable
                                      key={label}
                                      testID={`pcc-mcp-field-${field.name}-opt-${label}`}
                                      accessibilityRole="radio"
                                      accessibilityState={{ checked: active }}
                                      disabled={calling}
                                      onPress={() => {
                                        setFormValues((prev) => ({ ...prev, [field.name]: label }));
                                        setFieldErrors((prev) => {
                                          if (!prev[field.name]) return prev;
                                          const next = { ...prev };
                                          delete next[field.name];
                                          return next;
                                        });
                                      }}
                                      style={[
                                        styles.choiceChip,
                                        {
                                          borderColor: active ? theme.colors.accent : derived.borderSubtle,
                                          backgroundColor: active ? derived.tintAccent : theme.colors.surface0,
                                        },
                                      ]}
                                    >
                                      <Text
                                        style={[
                                          styles.captionStrong,
                                          { color: active ? theme.colors.accent : theme.colors.foreground },
                                        ]}
                                      >
                                        {label}
                                      </Text>
                                    </Pressable>
                                  );
                                })}
                              </View>
                            ) : (
                              <TextInput
                                testID={`pcc-mcp-field-input-${field.name}`}
                                value={value}
                                onChangeText={(text) => {
                                  setFormValues((prev) => ({ ...prev, [field.name]: text }));
                                  if (errMsg) {
                                    setFieldErrors((prev) => {
                                      const next = { ...prev };
                                      delete next[field.name];
                                      return next;
                                    });
                                  }
                                  if (inputError) setInputError(null);
                                }}
                                editable={!calling}
                                multiline={field.kind === "json"}
                                numberOfLines={field.kind === "json" ? 4 : 1}
                                keyboardType={
                                  field.kind === "number" || field.kind === "integer" ? "numeric" : "default"
                                }
                                autoCapitalize="none"
                                autoCorrect={false}
                                placeholder={
                                  field.kind === "json"
                                    ? "输入 JSON 对象或数组，例如 {\"key\": \"value\"}"
                                    : field.kind === "integer"
                                      ? "输入整数"
                                      : field.kind === "number"
                                        ? "输入数字"
                                        : `输入 ${field.name}`
                                }
                                placeholderTextColor={theme.colors.foregroundMuted}
                                style={[
                                  field.kind === "json" ? styles.jsonFieldInput : styles.input,
                                  {
                                    borderColor: errMsg ? theme.colors.statusDanger : derived.borderSubtle,
                                    backgroundColor: theme.colors.surface0,
                                    color: theme.colors.foreground,
                                  },
                                ]}
                              />
                            )}

                            {errMsg ? (
                              <Text style={[styles.captionText, { color: theme.colors.statusDanger }]}>
                                {errMsg}
                              </Text>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  )
                ) : (
                  <View style={styles.fieldGroup}>
                    <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                      直接编辑工具入参 JSON 对象（适合复杂嵌套对象、数组或动态扩展字段）：
                    </Text>
                    <TextInput
                      testID="pcc-mcp-tester-raw-json-input"
                      value={rawJsonText}
                      onChangeText={(text) => {
                        setRawJsonText(text);
                        if (inputError) setInputError(null);
                      }}
                      editable={!calling}
                      multiline
                      numberOfLines={7}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder='{"query": "example"}'
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[
                        styles.rawJsonInput,
                        {
                          borderColor: inputError ? theme.colors.statusDanger : derived.borderSubtle,
                          backgroundColor: theme.colors.surface0,
                          color: theme.colors.foreground,
                        },
                      ]}
                    />
                  </View>
                )}

                {/* 超时设置 */}
                <View style={[styles.timeoutRow, { borderTopColor: derived.borderSubtle }]}>
                  <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                    调用超时上限（秒，1–60，默认 30；超时中止不自动重试）
                  </Text>
                  <TextInput
                    testID="pcc-mcp-tester-timeout-input"
                    value={timeoutSecText}
                    onChangeText={setTimeoutSecText}
                    editable={!calling}
                    keyboardType="numeric"
                    placeholder="30"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.timeoutInput,
                      {
                        borderColor: derived.borderSubtle,
                        backgroundColor: theme.colors.surface0,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </View>
              </View>
            ) : null}

            {/* 参数校验或调用异常提示 */}
            {inputError ? (
              <View
                testID="pcc-mcp-tester-input-error"
                accessibilityRole="alert"
                style={[styles.noticeBanner, { backgroundColor: derived.tintDanger }]}
              >
                <Icon name="AlertCircle" size={14} color={theme.colors.statusDanger} />
                <Text style={[styles.noticeText, { color: theme.colors.statusDanger }]}>{inputError}</Text>
              </View>
            ) : null}

            {callRpcError && callErrorTint ? (
              <View
                testID="pcc-mcp-tester-rpc-error"
                accessibilityRole="alert"
                style={[styles.noticeBanner, { backgroundColor: callErrorTint.bg }]}
              >
                <Icon
                  name={callRpcError.unsupported ? "Info" : "AlertCircle"}
                  size={14}
                  color={callErrorTint.fg}
                />
                <Text style={[styles.noticeText, { color: callErrorTint.fg }]}>{callRpcError.message}</Text>
              </View>
            ) : null}

            {/* 3. 工具试调结果面板 */}
            {callResult && resultDisplay ? (
              <View
                testID="pcc-mcp-tester-result-panel"
                style={[
                  styles.sectionCard,
                  { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
                ]}
              >
                <View style={styles.rowBetween}>
                  <View style={styles.chipWrap}>
                    <StatusPill
                      testID="pcc-mcp-tester-result-status"
                      theme={theme}
                      label={resultDisplay.statusBadge.label}
                      tone={resultDisplay.statusBadge.tone}
                      showDot
                    />
                    <StatusPill
                      testID="pcc-mcp-tester-result-duration"
                      theme={theme}
                      label={resultDisplay.durationText}
                      tone="muted"
                      showDot={false}
                      size="sm"
                    />
                    {callResult.truncated ? (
                      <StatusPill
                        testID="pcc-mcp-tester-result-truncated"
                        theme={theme}
                        label="已按 64KB 安全截断"
                        tone="warning"
                        showDot={false}
                        size="sm"
                      />
                    ) : null}
                  </View>

                  <Pressable
                    testID="pcc-mcp-tester-copy-result-btn"
                    accessibilityRole="button"
                    onPress={handleCopyOutput}
                    style={({ pressed }) => [
                      styles.miniBtn,
                      { backgroundColor: theme.colors.surface2, opacity: pressed ? 0.78 : 1 },
                    ]}
                  >
                    <Icon name="Copy" size={12} color={theme.colors.foreground} />
                    <Text style={[styles.miniBtnText, { color: theme.colors.foreground }]}>复制结果</Text>
                  </Pressable>
                </View>

                {resultDisplay.errorSummary ? (
                  <View
                    testID="pcc-mcp-tester-result-error"
                    style={[styles.noticeBanner, { backgroundColor: derived.tintDanger }]}
                  >
                    <Icon name="AlertTriangle" size={13} color={theme.colors.statusDanger} />
                    <Text style={[styles.noticeText, { color: theme.colors.statusDanger }]}>
                      {resultDisplay.errorSummary}
                    </Text>
                  </View>
                ) : null}

                {resultDisplay.truncatedNotice ? (
                  <View style={[styles.noticeBanner, { backgroundColor: derived.tintWarning }]}>
                    <Icon name="Scissors" size={13} color={theme.colors.statusWarning} />
                    <Text style={[styles.noticeText, { color: theme.colors.statusWarning }]}>
                      {resultDisplay.truncatedNotice}
                    </Text>
                  </View>
                ) : null}

                <SegmentedControl
                  theme={theme}
                  items={resultModeItems}
                  value={resultViewMode}
                  onChange={setResultViewMode}
                  compact
                />

                <View
                  testID="pcc-mcp-tester-output-box"
                  style={[
                    styles.codeBox,
                    { backgroundColor: theme.colors.surface0, borderColor: derived.borderSubtle },
                  ]}
                >
                  <ScrollView
                    nestedScrollEnabled
                    style={styles.codeBoxScroll}
                    contentContainerStyle={styles.codeBoxContent}
                  >
                    <Text selectable style={[styles.codeText, { color: theme.colors.foreground }]}>
                      {activeOutputString}
                    </Text>
                  </ScrollView>
                </View>
              </View>
            ) : null}
          </ScrollView>

          {/* 固定底栏：关闭（调用期拦截防误关）+ 运行试调 */}
          <View style={[styles.footerRow, { borderTopColor: derived.borderSubtle }]}>
            <Pressable
              testID="pcc-mcp-tester-close-btn"
              accessibilityRole="button"
              disabled={calling}
              onPress={onClose}
              style={({ pressed }) => [
                styles.cancelBtn,
                {
                  borderColor: derived.borderSubtle,
                  backgroundColor: theme.colors.surface1,
                  opacity: calling ? 0.5 : pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[styles.btnText, { color: theme.colors.foreground }]}>关闭</Text>
            </Pressable>

            <Pressable
              testID="pcc-mcp-tester-run-btn"
              accessibilityRole="button"
              disabled={calling || loadingSchemas || !selectedTool}
              onPress={() => {
                void handleRunToolCall();
              }}
              style={({ pressed }) => [
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: calling || loadingSchemas || !selectedTool ? 0.55 : pressed ? 0.85 : 1,
                },
              ]}
            >
              <Icon name="Play" size={14} color={theme.colors.accentForeground} />
              <Text style={[styles.btnText, { color: theme.colors.accentForeground }]}>
                {calling ? "试调执行中…" : "运行试调"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  modalContent: {
    flex: 1,
    minHeight: 0,
  },
  flexBody: {
    flex: 1,
    minHeight: 0,
    flexDirection: "column",
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    gap: PCC_SPACING.md,
    paddingBottom: PCC_SPACING.md,
  },
  sectionBlock: {
    gap: 8,
  },
  sectionCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  sectionLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  chipWrap: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 32,
    paddingHorizontal: 9,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontSize: PCC_FONT_SIZE.body,
    paddingVertical: 0,
    minWidth: 0,
  },
  toolList: {
    gap: 6,
  },
  toolItem: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 3,
  },
  toolName: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: MONO_FONT_FAMILY,
    flexShrink: 1,
  },
  toolHeaderCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  fieldsList: {
    gap: 10,
  },
  fieldGroup: {
    gap: 4,
  },
  fieldHead: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  fieldName: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: MONO_FONT_FAMILY,
  },
  microTag: {
    fontSize: PCC_FONT_SIZE.micro,
    fontFamily: MONO_FONT_FAMILY,
  },
  requiredTag: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  input: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: PCC_FONT_SIZE.body,
  },
  jsonFieldInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
    minHeight: 74,
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
    textAlignVertical: "top",
  },
  rawJsonInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 132,
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
    textAlignVertical: "top",
  },
  choiceChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  timeoutRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    paddingTop: 8,
    borderTopWidth: 1,
  },
  timeoutInput: {
    width: 78,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 8,
    paddingVertical: 5,
    fontSize: PCC_FONT_SIZE.body,
    textAlign: "right",
  },
  noticeBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 7,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  noticeText: {
    flex: 1,
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  codeBox: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    maxHeight: 340,
    overflow: "hidden",
  },
  codeBoxScroll: {
    maxHeight: 338,
  },
  codeBoxContent: {
    padding: 10,
  },
  codeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
    lineHeight: 17,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  captionStrong: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  microText: {
    fontSize: PCC_FONT_SIZE.micro,
  },
  miniBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 26,
    paddingHorizontal: 9,
    borderRadius: 6,
  },
  miniBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
  },
  cancelBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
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
