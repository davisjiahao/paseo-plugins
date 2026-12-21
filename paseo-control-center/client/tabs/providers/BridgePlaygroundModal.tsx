import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与副作用钩子
import { Platform, Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 RN 布局与交互组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题类型
import { useRpc } from "@getpaseo/plugin/client"; // 引入强类型 RPC 钩子
import { Icon, Modal, ScrollView, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal/ScrollView/TextInput/Icon 与剪贴板
import { providersDebugBridgeRpc } from "../../../shared/rpc"; // 引入 P4-A 协议调试 RPC 契约
import { SegmentedControl, StatusPill } from "../../shell/primitives"; // 复用全局柔和状态胶囊与分段控制器
import { derivePccTheme, getProtocolAccent, getToneTint } from "../../shell/theme-derive"; // 复用动态亮/暗派生色引擎（零静态 hex）
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
} from "../../shell/tokens"; // 复用全局设计 Token
import {
  BRIDGE_DEFAULT_TIMEOUT_SEC,
  BRIDGE_PLAYGROUND_PRESETS,
  BRIDGE_PROTOCOL_OPTIONS,
  buildBridgeResultSummary,
  classifyBridgeDebugError,
  createMonotonicOpGuard,
  formatBridgeFailureMessage,
  formatBridgeOutputJson,
  formatBridgePresetJson,
  formatBridgeSkippedReason,
  formatBridgeStrategyLabel,
  parseBridgePayloadJson,
  parseDebugTimeoutSecToMs,
  resolveBridgePlaygroundOpenTransition,
  resolveInitialPlaygroundGroupId,
  type BridgeErrorClassification,
  type BridgeInboundProtocol,
  type BridgeOutputTab,
  type BridgePresetId,
  type BridgeRunMode,
  type DebugBridgeSuccess,
  type PlaygroundRoutingGroup,
} from "./bridge-playground-helpers"; // 引入协议调试纯函数与单调 opId 守卫

// 改动原因：P4-B 新建 ProvidersTab 内嵌「协议调试」弹窗，支持 4 种入站协议 × 目标路由组、Dry-Run 默认零网络预演与 Live Run 实测、6 套预设模板、结构化选路/脱敏/耗时/Token 摘要及三视图 JSON 检查；影响范围：client/tabs/providers/

const MONO_FONT_FAMILY = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

export interface BridgePlaygroundModalProps { // 协议调试弹窗外部属性
  readonly open: boolean;
  readonly theme: PluginTheme;
  readonly groups: readonly PlaygroundRoutingGroup[];
  readonly initialGroupId?: string | null;
  readonly onClose: () => void;
}

export function BridgePlaygroundModal({
  open,
  theme,
  groups,
  initialGroupId = null,
  onClose,
}: BridgePlaygroundModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const toast = useToast();
  const runDebugBridge = useRpc(providersDebugBridgeRpc);

  const mountedRef = useRef(true);
  const runGuardRef = useRef(createMonotonicOpGuard());
  const prevOpenRef = useRef(false);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const initialGroupIdRef = useRef(initialGroupId);
  initialGroupIdRef.current = initialGroupId;

  const [inboundProtocol, setInboundProtocol] = useState<BridgeInboundProtocol>("openai_chat");
  const [selectedGroupId, setSelectedGroupId] = useState<string>("");
  const [groupPickerOpen, setGroupPickerOpen] = useState(false);
  const [mode, setMode] = useState<BridgeRunMode>("dry_run");
  const [activePreset, setActivePreset] = useState<BridgePresetId>("plain_text");
  const [payloadText, setPayloadText] = useState<string>("");
  const [payloadManuallyEdited, setPayloadManuallyEdited] = useState(false);
  const [timeoutSecText, setTimeoutSecText] = useState<string>(String(BRIDGE_DEFAULT_TIMEOUT_SEC));

  const [running, setRunning] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [rpcError, setRpcError] = useState<BridgeErrorClassification | null>(null);
  const [result, setResult] = useState<DebugBridgeSuccess | null>(null);
  const [outputTab, setOutputTab] = useState<BridgeOutputTab>("outbound_payload");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runGuardRef.current.invalidate();
    };
  }, []);

  const selectedGroup = useMemo(
    () => groups.find((g) => g.groupId === selectedGroupId) ?? null,
    [groups, selectedGroupId],
  );

  // 仅在弹窗由关闭 -> 打开跃迁时初始化重置；开窗期间 groups 刷新（如 Live Failover 触发 providers_changed）绝不清空草稿与调试结果
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    const transition = resolveBridgePlaygroundOpenTransition(wasOpen, open);
    if (transition === "close") {
      runGuardRef.current.invalidate();
      setRunning(false);
      setGroupPickerOpen(false);
      return;
    }
    if (transition === "initialize") {
      const currentGroups = groupsRef.current;
      const nextGroupId = resolveInitialPlaygroundGroupId(currentGroups, initialGroupIdRef.current);
      const matchedGroup = currentGroups.find((g) => g.groupId === nextGroupId);
      const defaultAlias = matchedGroup?.modelAlias ?? "group/default";
      setSelectedGroupId(nextGroupId);
      setGroupPickerOpen(false);
      setInboundProtocol("openai_chat");
      setMode("dry_run");
      setActivePreset("plain_text");
      setPayloadText(formatBridgePresetJson("plain_text", "openai_chat", defaultAlias));
      setPayloadManuallyEdited(false);
      setTimeoutSecText(String(BRIDGE_DEFAULT_TIMEOUT_SEC));
      setLocalError(null);
      setRpcError(null);
      setResult(null);
      setOutputTab("outbound_payload");
    }
  }, [open]);

  const handleSelectProtocol = useCallback(
    (nextProtocol: BridgeInboundProtocol) => {
      setInboundProtocol(nextProtocol);
      setLocalError(null);
      if (!payloadManuallyEdited) {
        setPayloadText(formatBridgePresetJson(activePreset, nextProtocol, selectedGroup?.modelAlias ?? "group/default"));
      }
    },
    [activePreset, payloadManuallyEdited, selectedGroup?.modelAlias],
  );

  const handleSelectGroup = useCallback(
    (group: PlaygroundRoutingGroup) => {
      setSelectedGroupId(group.groupId);
      setGroupPickerOpen(false);
      setLocalError(null);
      if (!payloadManuallyEdited) {
        setPayloadText(formatBridgePresetJson(activePreset, inboundProtocol, group.modelAlias));
      }
    },
    [activePreset, inboundProtocol, payloadManuallyEdited],
  );

  const handleApplyPreset = useCallback(
    (presetId: BridgePresetId) => {
      setActivePreset(presetId);
      setPayloadText(formatBridgePresetJson(presetId, inboundProtocol, selectedGroup?.modelAlias ?? "group/default"));
      setPayloadManuallyEdited(false);
      setLocalError(null);
    },
    [inboundProtocol, selectedGroup?.modelAlias],
  );

  const handleFormatJson = useCallback(() => {
    const parsed = parseBridgePayloadJson(payloadText);
    if (!parsed.ok) {
      setLocalError(parsed.message);
      return;
    }
    setPayloadText(JSON.stringify(parsed.payload, null, 2));
    setLocalError(null);
  }, [payloadText]);

  const handleRun = useCallback(async () => {
    if (running) return;
    if (!selectedGroupId) {
      setLocalError("请先选择或创建一个目标路由组后再执行调试。");
      return;
    }
    const parsedPayload = parseBridgePayloadJson(payloadText);
    if (!parsedPayload.ok) {
      setLocalError(parsedPayload.message);
      return;
    }
    const parsedTimeout = mode === "live" ? parseDebugTimeoutSecToMs(timeoutSecText) : { ok: true as const, timeoutMs: undefined };
    if (!parsedTimeout.ok) {
      setLocalError(parsedTimeout.message);
      return;
    }

    const opId = runGuardRef.current.begin();
    setRunning(true);
    setLocalError(null);
    setRpcError(null);
    try {
      const res = await runDebugBridge({
        inboundProtocol,
        groupId: selectedGroupId,
        mode,
        payload: parsedPayload.payload,
        ...(parsedTimeout.timeoutMs !== undefined ? { timeoutMs: parsedTimeout.timeoutMs } : {}),
      });
      if (!mountedRef.current || !runGuardRef.current.isCurrent(opId)) return;
      if (!res.ok) {
        setResult(null);
        setRpcError({
          unsupported: false,
          tone: "danger",
          message: formatBridgeFailureMessage(res),
        });
        return;
      }
      setResult(res);
      // 根据结果自动切到最相关视图：Live 回包优先看客户端回包，Dry-Run 优先看出站请求体
      if (res.mode === "live" && res.clientResponse !== undefined) {
        setOutputTab("client_response");
      } else if (res.outboundPayload !== undefined) {
        setOutputTab("outbound_payload");
      } else {
        setOutputTab("canonical_ir");
      }
    } catch (err) {
      if (!mountedRef.current || !runGuardRef.current.isCurrent(opId)) return;
      setResult(null);
      setRpcError(classifyBridgeDebugError(err));
    } finally {
      if (mountedRef.current && runGuardRef.current.isCurrent(opId)) {
        setRunning(false);
      }
    }
  }, [inboundProtocol, mode, payloadText, runDebugBridge, running, selectedGroupId, timeoutSecText]);

  const resultSummary = useMemo(() => (result ? buildBridgeResultSummary(result) : null), [result]);

  const activeJsonPreview = useMemo(() => {
    if (!result) return "";
    if (outputTab === "canonical_ir") {
      return formatBridgeOutputJson(
        result.canonicalIr,
        result.blockedByRedaction
          ? "已被脱敏阻断策略拦截，未输出 Canonical IR。"
          : "本次未产出 Canonical IR。",
      );
    }
    if (outputTab === "outbound_payload") {
      return formatBridgeOutputJson(
        result.outboundPayload,
        result.blockedByRedaction
          ? "已被脱敏阻断策略拦截，未生成出站请求体。"
          : result.validationError
            ? "协议转换校验失败，未生成出站请求体。"
            : "本次未生成出站请求体。",
      );
    }
    return formatBridgeOutputJson(
      result.clientResponse,
      result.mode === "dry_run"
        ? "Dry-Run 干跑模式不发送上游请求，无客户端回包。如需实测请切换至 Live Run。"
        : "本次请求未收到客户端回包内容。",
    );
  }, [outputTab, result]);

  const handleCopyActiveOutput = useCallback(() => {
    if (!activeJsonPreview) return;
    void copyText(activeJsonPreview)
      .then(() => {
        if (!mountedRef.current) return;
        toast.show("已复制当前调试 JSON 输出", { variant: "success" });
      })
      .catch(() => {
        if (!mountedRef.current) return;
        toast.error("复制失败，请手动选中复制");
      });
  }, [activeJsonPreview, toast]);

  const modeItems = useMemo(
    () => [
      { value: "dry_run" as const, label: "Dry-Run 干跑预演", testID: "pcc-bridge-mode-dry-run" },
      { value: "live" as const, label: "Live Run 真发实测", testID: "pcc-bridge-mode-live" },
    ],
    [],
  );

  const outputTabItems = useMemo(
    () => [
      { value: "canonical_ir" as const, label: "Canonical IR", testID: "pcc-bridge-out-tab-ir" },
      { value: "outbound_payload" as const, label: "出站请求体", testID: "pcc-bridge-out-tab-outbound" },
      { value: "client_response" as const, label: "客户端回包", testID: "pcc-bridge-out-tab-response" },
    ],
    [],
  );

  if (!open) return null;

  const errorBannerTint = rpcError ? getToneTint(derived, rpcError.tone) : null;

  return (
    <Modal
      title="协议转换调试台"
      icon={<Icon name="Terminal" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !running) {
          onClose();
        }
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[styles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View testID="pcc-bridge-playground-modal" style={styles.flexBody}>
          <ScrollView style={styles.scrollArea} contentContainerStyle={styles.scrollContent}>
            {/* 1. 模式切换 + Live 耗额警示 */}
            <View style={styles.sectionBlock}>
              <View style={styles.rowBetween}>
                <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>执行模式</Text>
                <SegmentedControl
                  theme={theme}
                  items={modeItems}
                  value={mode}
                  onChange={(nextMode) => {
                    if (!running) {
                      setMode(nextMode);
                      setLocalError(null);
                    }
                  }}
                />
              </View>

              {mode === "dry_run" ? (
                <View
                  testID="pcc-bridge-dryrun-hint"
                  style={[styles.noticeBanner, { backgroundColor: derived.tintAccent }]}
                >
                  <Icon name="ShieldCheck" size={14} color={theme.colors.accent} />
                  <Text style={[styles.noticeText, { color: theme.colors.accent }]}>
                    默认 Dry-Run 干跑预演：仅执行入站解码、出站脱敏、选路演练与出站协议编码，零网络请求、零额度消耗、零轮询/冷却副作用。
                  </Text>
                </View>
              ) : (
                <View
                  testID="pcc-bridge-live-warning"
                  accessibilityRole="alert"
                  style={[styles.noticeBanner, { backgroundColor: derived.tintWarning }]}
                >
                  <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                  <Text style={[styles.noticeText, { color: theme.colors.statusWarning }]}>
                    注意：Live Run 将向所选上游发出真实请求并消耗额度（所有回显均已自动脱敏并限制 64KB 截断）。
                  </Text>
                </View>
              )}
            </View>

            {/* 2. 入站协议与目标路由组选择 */}
            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>入站协议</Text>
              <View style={styles.chipWrap}>
                {BRIDGE_PROTOCOL_OPTIONS.map((opt) => {
                  const active = inboundProtocol === opt.value;
                  const accent = getProtocolAccent(
                    derived,
                    opt.value === "gemini" ? "gemini_native" : opt.value,
                  );
                  return (
                    <Pressable
                      key={opt.value}
                      testID={`pcc-bridge-proto-${opt.value}`}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: active, disabled: running }}
                      disabled={running}
                      onPress={() => handleSelectProtocol(opt.value)}
                      style={({ pressed }) => [
                        styles.protoChip,
                        {
                          borderColor: active ? accent.bar : derived.borderSubtle,
                          backgroundColor: active ? accent.bg : theme.colors.surface1,
                          opacity: running ? 0.55 : pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <View style={[styles.protoDot, { backgroundColor: accent.bar }]} />
                      <Text
                        style={[
                          styles.chipText,
                          { color: active ? accent.fg : theme.colors.foreground },
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>目标路由组</Text>
              {groups.length === 0 ? (
                <View
                  testID="pcc-bridge-no-groups"
                  style={[styles.noticeBanner, { backgroundColor: derived.tintWarning }]}
                >
                  <Icon name="Info" size={14} color={theme.colors.statusWarning} />
                  <Text style={[styles.noticeText, { color: theme.colors.statusWarning }]}>
                    暂无可用路由组，请先在「路由组」分段创建至少 1 个路由组后再调试。
                  </Text>
                </View>
              ) : (
                <>
                  <Pressable
                    testID="pcc-bridge-group-selector"
                    accessibilityRole="button"
                    disabled={running}
                    onPress={() => setGroupPickerOpen((prev) => !prev)}
                    style={[
                      styles.selectorBtn,
                      {
                        borderColor: groupPickerOpen ? theme.colors.accent : derived.borderSubtle,
                        backgroundColor: theme.colors.surface1,
                        opacity: running ? 0.55 : 1,
                      },
                    ]}
                  >
                    <View style={styles.selectorLeft}>
                      <Text numberOfLines={1} style={[styles.selectorTitle, { color: theme.colors.foreground }]}>
                        {selectedGroup ? `${selectedGroup.name} (${selectedGroup.modelAlias})` : "请选择路由组…"}
                      </Text>
                      {selectedGroup ? (
                        <StatusPill
                          theme={theme}
                          label={selectedGroup.disabled ? "已停用" : `${selectedGroup.members.length} 成员`}
                          tone={selectedGroup.disabled ? "muted" : "success"}
                          showDot={false}
                          size="sm"
                        />
                      ) : null}
                    </View>
                    <Icon
                      name={groupPickerOpen ? "ChevronUp" : "ChevronDown"}
                      size={14}
                      color={theme.colors.foregroundMuted}
                    />
                  </Pressable>

                  {groupPickerOpen ? (
                    <View
                      testID="pcc-bridge-group-list"
                      style={[
                        styles.dropdownList,
                        { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface1 },
                      ]}
                    >
                      {groups.map((grp) => {
                        const selected = grp.groupId === selectedGroupId;
                        return (
                          <Pressable
                            key={grp.groupId}
                            testID={`pcc-bridge-group-opt-${grp.groupId}`}
                            accessibilityRole="button"
                            onPress={() => handleSelectGroup(grp)}
                            style={[
                              styles.dropdownItem,
                              {
                                borderColor: selected ? theme.colors.accent : derived.borderSubtle,
                                backgroundColor: selected ? derived.surfaceSelected : theme.colors.surface0,
                              },
                            ]}
                          >
                            <View style={styles.selectorLeft}>
                              <Text style={[styles.chipText, { color: theme.colors.foreground }]}>
                                {grp.name}
                              </Text>
                              <Text style={[styles.monoCaption, { color: theme.colors.foregroundMuted }]}>
                                {grp.modelAlias}
                              </Text>
                            </View>
                            <StatusPill
                              theme={theme}
                              label={grp.disabled ? "已停用" : formatBridgeStrategyLabel(grp.strategy)}
                              tone={grp.disabled ? "muted" : "accent"}
                              showDot={false}
                              size="sm"
                            />
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </>
              )}
            </View>

            {/* Live 超时配置 */}
            {mode === "live" ? (
              <View style={styles.timeoutRow}>
                <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                  Live 请求超时（秒，1–60）
                </Text>
                <TextInput
                  testID="pcc-bridge-timeout-input"
                  value={timeoutSecText}
                  onChangeText={setTimeoutSecText}
                  editable={!running}
                  keyboardType="numeric"
                  placeholder="30"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.timeoutInput,
                    {
                      borderColor: derived.borderSubtle,
                      backgroundColor: theme.colors.surface1,
                      color: theme.colors.foreground,
                    },
                  ]}
                />
              </View>
            ) : null}

            {/* 3. 6 套一键预设模板 + JSON 请求体编辑器 */}
            <View style={styles.sectionBlock}>
              <View style={styles.rowBetween}>
                <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>
                  预设请求模板（6 套）
                </Text>
                <Pressable
                  testID="pcc-bridge-format-json-btn"
                  accessibilityRole="button"
                  disabled={running}
                  onPress={handleFormatJson}
                  style={({ pressed }) => [
                    styles.miniBtn,
                    {
                      backgroundColor: theme.colors.surface2,
                      opacity: running ? 0.5 : pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Icon name="Braces" size={12} color={theme.colors.foreground} />
                  <Text style={[styles.miniBtnText, { color: theme.colors.foreground }]}>格式化 JSON</Text>
                </Pressable>
              </View>

              <View style={styles.chipWrap}>
                {BRIDGE_PLAYGROUND_PRESETS.map((preset) => {
                  const active = activePreset === preset.id && !payloadManuallyEdited;
                  return (
                    <Pressable
                      key={preset.id}
                      testID={`pcc-bridge-preset-${preset.id}`}
                      accessibilityRole="button"
                      disabled={running}
                      onPress={() => handleApplyPreset(preset.id)}
                      style={({ pressed }) => [
                        styles.presetChip,
                        {
                          borderColor: active ? theme.colors.accent : derived.borderSubtle,
                          backgroundColor: active ? derived.tintAccent : theme.colors.surface1,
                          opacity: running ? 0.55 : pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.chipText,
                          { color: active ? theme.colors.accent : theme.colors.foreground },
                        ]}
                      >
                        {preset.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                {BRIDGE_PLAYGROUND_PRESETS.find((p) => p.id === activePreset)?.description ?? ""}
                {payloadManuallyEdited ? "（已手动编辑 JSON，可点选上方模板重新生成）" : ""}
              </Text>

              <TextInput
                testID="pcc-bridge-payload-input"
                value={payloadText}
                onChangeText={(text) => {
                  setPayloadText(text);
                  setPayloadManuallyEdited(true);
                  if (localError) setLocalError(null);
                }}
                editable={!running}
                multiline
                numberOfLines={9}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="输入合法的 JSON 请求体对象…"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.jsonInput,
                  {
                    borderColor: localError ? theme.colors.statusDanger : derived.borderSubtle,
                    backgroundColor: theme.colors.surface1,
                    color: theme.colors.foreground,
                  },
                ]}
              />
            </View>

            {/* 本地校验或 RPC 异常横幅 */}
            {localError ? (
              <View
                testID="pcc-bridge-local-error"
                accessibilityRole="alert"
                style={[styles.noticeBanner, { backgroundColor: derived.tintDanger }]}
              >
                <Icon name="AlertCircle" size={14} color={theme.colors.statusDanger} />
                <Text style={[styles.noticeText, { color: theme.colors.statusDanger }]}>{localError}</Text>
              </View>
            ) : null}

            {rpcError && errorBannerTint ? (
              <View
                testID="pcc-bridge-rpc-error"
                accessibilityRole="alert"
                style={[styles.noticeBanner, { backgroundColor: errorBannerTint.bg }]}
              >
                <Icon
                  name={rpcError.unsupported ? "Info" : "AlertCircle"}
                  size={14}
                  color={errorBannerTint.fg}
                />
                <Text style={[styles.noticeText, { color: errorBannerTint.fg }]}>{rpcError.message}</Text>
              </View>
            ) : null}

            {/* 4. 结构化调试结果面板 */}
            {result && resultSummary ? (
              <View
                testID="pcc-bridge-result-panel"
                style={[
                  styles.resultCard,
                  { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
                ]}
              >
                <View style={styles.rowBetween}>
                  <View style={styles.chipWrap}>
                    <StatusPill
                      testID="pcc-bridge-result-status"
                      theme={theme}
                      label={resultSummary.statusBadge.label}
                      tone={resultSummary.statusBadge.tone}
                      showDot
                    />
                    <StatusPill
                      testID="pcc-bridge-result-redaction"
                      theme={theme}
                      label={resultSummary.redactionBadge.label}
                      tone={resultSummary.redactionBadge.tone}
                      showDot={false}
                    />
                    {result.truncated ? (
                      <StatusPill
                        testID="pcc-bridge-result-truncated"
                        theme={theme}
                        label="已按 64KB 安全截断"
                        tone="warning"
                        showDot={false}
                      />
                    ) : null}
                  </View>
                </View>

                {/* 选路与协议转换摘要 */}
                <View style={[styles.metaGrid, { backgroundColor: theme.colors.surface0, borderColor: derived.borderSubtle }]}>
                  <Text style={[styles.metaLine, { color: theme.colors.foreground }]}>
                    命中候选：{resultSummary.routeText}
                  </Text>
                  <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                    协议转换：{resultSummary.protocolPairText} · 选路策略：{formatBridgeStrategyLabel(result.strategy)}
                  </Text>
                  {resultSummary.liveLatencyText || resultSummary.liveFailoverText ? (
                    <Text
                      testID="pcc-bridge-live-metrics"
                      style={[styles.captionText, { color: theme.colors.foreground }]}
                    >
                      {[resultSummary.liveLatencyText, resultSummary.liveFailoverText].filter(Boolean).join(" · ")}
                    </Text>
                  ) : null}
                  {resultSummary.usageText ? (
                    <Text
                      testID="pcc-bridge-usage-summary"
                      style={[styles.captionText, { color: theme.colors.accent }]}
                    >
                      Token 用量：{resultSummary.usageText}
                    </Text>
                  ) : null}
                </View>

                {/* 跳过候选原因明细 */}
                {result.skippedCandidates.length > 0 ? (
                  <View
                    testID="pcc-bridge-skipped-list"
                    style={[styles.noticeBanner, { backgroundColor: derived.tintWarning }]}
                  >
                    <Icon name="Filter" size={13} color={theme.colors.statusWarning} />
                    <Text style={[styles.noticeText, { color: theme.colors.statusWarning }]}>
                      已跳过候选（{result.skippedCandidates.length}）：
                      {result.skippedCandidates
                        .map((s) => `${s.label ?? s.accountId}（${formatBridgeSkippedReason(s.reason)}）`)
                        .join("、")}
                    </Text>
                  </View>
                ) : null}

                {/* 结构化错误 / 脱敏拦截提示 */}
                {resultSummary.errorSummary ? (
                  <View
                    testID="pcc-bridge-result-error"
                    style={[styles.noticeBanner, { backgroundColor: derived.tintDanger }]}
                  >
                    <Icon name="AlertTriangle" size={13} color={theme.colors.statusDanger} />
                    <Text style={[styles.noticeText, { color: theme.colors.statusDanger }]}>
                      {resultSummary.errorSummary}
                    </Text>
                  </View>
                ) : null}

                {/* 三分段 JSON 透视（Canonical IR / 出站请求体 / 客户端回包） */}
                <View style={styles.rowBetween}>
                  <SegmentedControl
                    theme={theme}
                    items={outputTabItems}
                    value={outputTab}
                    onChange={setOutputTab}
                    compact
                  />
                  <Pressable
                    testID="pcc-bridge-copy-output-btn"
                    accessibilityRole="button"
                    onPress={handleCopyActiveOutput}
                    style={({ pressed }) => [
                      styles.miniBtn,
                      { backgroundColor: theme.colors.surface2, opacity: pressed ? 0.78 : 1 },
                    ]}
                  >
                    <Icon name="Copy" size={12} color={theme.colors.foreground} />
                    <Text style={[styles.miniBtnText, { color: theme.colors.foreground }]}>复制 JSON</Text>
                  </Pressable>
                </View>

                <View
                  testID="pcc-bridge-json-viewer"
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
                      {activeJsonPreview}
                    </Text>
                  </ScrollView>
                </View>
              </View>
            ) : null}
          </ScrollView>

          {/* 固定底栏：关闭按钮（运行期禁用防误关）+ 主运行 CTA */}
          <View style={[styles.footerRow, { borderTopColor: derived.borderSubtle }]}>
            <Pressable
              testID="pcc-bridge-close-btn"
              accessibilityRole="button"
              disabled={running}
              onPress={onClose}
              style={({ pressed }) => [
                styles.cancelBtn,
                {
                  borderColor: derived.borderSubtle,
                  backgroundColor: theme.colors.surface1,
                  opacity: running ? 0.5 : pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[styles.btnText, { color: theme.colors.foreground }]}>关闭</Text>
            </Pressable>

            <Pressable
              testID="pcc-bridge-run-btn"
              accessibilityRole="button"
              disabled={running || groups.length === 0}
              onPress={() => {
                void handleRun();
              }}
              style={({ pressed }) => [
                styles.primaryBtn,
                {
                  backgroundColor: mode === "live" ? theme.colors.statusWarning : theme.colors.accent,
                  opacity: running || groups.length === 0 ? 0.55 : pressed ? 0.85 : 1,
                },
              ]}
            >
              <Icon
                name={mode === "live" ? "Zap" : "Play"}
                size={14}
                color={theme.colors.accentForeground}
              />
              <Text style={[styles.btnText, { color: theme.colors.accentForeground }]}>
                {running
                  ? mode === "live"
                    ? "实测请求中…"
                    : "干跑预演中…"
                  : mode === "live"
                    ? "发送真实请求 (Live)"
                    : "执行干跑预演 (Dry-Run)"}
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
    gap: 6,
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
  protoChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  protoDot: {
    width: 6,
    height: 6,
    borderRadius: PCC_RADIUS.badge,
  },
  presetChip: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  chipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  selectorBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  selectorLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  selectorTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    flexShrink: 1,
  },
  dropdownList: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 6,
    gap: 6,
  },
  dropdownItem: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    paddingHorizontal: 9,
    paddingVertical: 7,
    borderRadius: PCC_RADIUS.control - 2,
    borderWidth: 1,
  },
  timeoutRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
  },
  timeoutInput: {
    width: 84,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 8,
    paddingVertical: 5,
    fontSize: PCC_FONT_SIZE.body,
    textAlign: "right",
  },
  jsonInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 150,
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
    textAlignVertical: "top",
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
  resultCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: 12,
    gap: 9,
  },
  metaGrid: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  metaLine: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  monoCaption: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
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
