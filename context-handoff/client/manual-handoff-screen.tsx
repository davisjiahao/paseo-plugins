import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  listHandoffSessionsRpc,
  triggerManualHandoffRpc,
  type HandoffSessionSummary,
  type TriggerManualHandoffOutput,
} from "../shared/rpc";
import { parseProviderModel } from "../shared/settings";
import type { ForkAttachmentController, ForkAttachmentStatus } from "./fork-attachment";
import {
  getTimelineNoticeMetrics,
  MANUAL_HANDOFF_DESKTOP_MAX_WIDTH,
  MANUAL_HANDOFF_MOBILE_SUBMIT_MIN_HEIGHT,
  MOBILE_MIN_TOUCH_TARGET,
} from "./layout-metrics";
import { applyManualSourceChange, resolveManualSourceSelection } from "./manual-handoff-state";
import { useModelCatalog } from "./models";
import { OptionPicker, type PickerOption } from "./option-picker";

const AUTO_TARGET_OPTION: PickerOption = {
  label: "自动 / 沿用源会话（或异构自动选择）",
  value: "",
  detail: "不显式固定模型；开启避开当前 Provider 时将自动选择异构可用 Provider",
};

/** 生成轻量客户端幂等 intentKey，防止连点重复创建 Fork 会话。 */
function createIntentKey(): string {
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

type ForkAttachmentUiState = "attaching" | ForkAttachmentStatus;

function getForkAttachmentStatusText(status: ForkAttachmentUiState | null): string {
  switch (status) {
    case "attaching":
      return "正在挂载上下文附件…";
    case "attached":
      return "上下文已挂入输入框待命";
    case "attached_unfocused":
      return "上下文已挂入输入框，请点击前往新会话查看";
    case "degraded":
      return "未自动挂入，可通过 + -> Fork 上下文快照挂载";
    case "cancelled":
      return "未自动挂入，可通过 + -> Fork 上下文快照挂载";
    default:
      return "正在挂载上下文附件…";
  }
}

/** 生成「高级选项」折叠摘要栏单行文案，实时反映上下文模式与异构路由状态；影响范围：ManualHandoffScreen。 */
export function buildManualHandoffAdvancedSummary(
  mode: "focused" | "full",
  avoidSourceAgent: boolean,
): string {
  const modeLabel = mode === "focused" ? "精炼 Focused" : "完整 Full";
  const routeLabel = avoidSourceAgent ? "异构避开当前 Provider" : "默认路由";
  return `${modeLabel} · ${routeLabel}`;
}

export interface ManualHandoffScreenProps extends PluginScreenProps {
  scheduleForkComposerAttachment?: ForkAttachmentController["scheduleForkComposerAttachment"];
}

/**
 * 纯 RN 手动 Fork 会话页面：
 * 支持选源会话（含运行中会话随时 Fork）、focused/full 模式、目标 Provider/Model、
 * 避开当前 Provider（异构 Fork）与双模式启动（留空挂附件待命 / 填写立即发送首轮）。
 */
export function ManualHandoffScreen({
  theme,
  layout,
  params,
  navigation,
  scheduleForkComposerAttachment,
}: ManualHandoffScreenProps) {
  const toast = useToast();
  const listSessions = useRpc(listHandoffSessionsRpc);
  const triggerHandoff = useRpc(triggerManualHandoffRpc);
  const catalog = useModelCatalog();

  const initialSourceAgentId = params.sourceAgentId ?? "";
  const initialWorkspaceId = params.workspaceId ?? "";
  const parsedUpToSeq =
    params.upToSeq && /^\d+$/.test(params.upToSeq) ? Number.parseInt(params.upToSeq, 10) : undefined;
  const parsedExpectedTailSeq =
    params.expectedTailSeq && /^\d+$/.test(params.expectedTailSeq)
      ? Number.parseInt(params.expectedTailSeq, 10)
      : undefined;
  const initialExpectedProvider = params.expectedProvider?.trim() || undefined;
  const initialAvoidSource = params.avoidSourceAgent === "true" || params.avoidSourceAgent === "1";

  const [sessions, setSessions] = useState<HandoffSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [missingSourceError, setMissingSourceError] = useState<string | null>(null);

  const [sourceAgentId, setSourceAgentId] = useState(initialSourceAgentId);
  const [upToSeq, setUpToSeq] = useState<number | undefined>(parsedUpToSeq);
  const [expectedTailSeq, setExpectedTailSeq] = useState<number | undefined>(parsedExpectedTailSeq);
  const [expectedProvider, setExpectedProvider] = useState<string | undefined>(initialExpectedProvider);
  const [mode, setMode] = useState<"focused" | "full">("focused");
  const [targetProviderModel, setTargetProviderModel] = useState("");
  const [avoidSourceAgent, setAvoidSourceAgent] = useState(initialAvoidSource);
  // 次级配置默认折叠；若从额度触顶等入口携带 avoidSourceAgent=true 跳转则默认展开，避免用户遗漏异构避让状态
  const [advancedExpanded, setAdvancedExpanded] = useState(initialAvoidSource);
  const [nextMessage, setNextMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitResult, setSubmitResult] = useState<TriggerManualHandoffOutput | null>(null);
  const [attachmentStatus, setAttachmentStatus] = useState<ForkAttachmentUiState | null>(null);

  const intentKeyRef = useRef<string>(createIntentKey());
  const mountedRef = useRef(true);
  const attachRunIdRef = useRef(0);
  const listSessionsRef = useRef(listSessions);
  listSessionsRef.current = listSessions;
  const sourceAgentIdRef = useRef(sourceAgentId);
  sourceAgentIdRef.current = sourceAgentId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 参数变化时同步重置截断序号、防漂移绑定与避开策略，保持单屏实例切换准确。
  useEffect(() => {
    if (params.sourceAgentId !== undefined) {
      setSourceAgentId(params.sourceAgentId);
      sourceAgentIdRef.current = params.sourceAgentId;
    }
    setUpToSeq(parsedUpToSeq);
    setExpectedTailSeq(parsedExpectedTailSeq);
    setExpectedProvider(initialExpectedProvider);
    setAvoidSourceAgent(initialAvoidSource);
    setAdvancedExpanded(initialAvoidSource);
    setMissingSourceError(null);
    setSubmitResult(null);
    setAttachmentStatus(null);
    attachRunIdRef.current += 1;
    intentKeyRef.current = createIntentKey();
  }, [params.sourceAgentId, parsedUpToSeq, parsedExpectedTailSeq, initialExpectedProvider, initialAvoidSource]);

  const loadSessionList = useCallback(async () => {
    if (!mountedRef.current) return;
    setLoadingSessions(true);
    setLoadError(null);
    const activeSourceId = sourceAgentIdRef.current.trim() || initialSourceAgentId.trim();
    try {
      const res = await listSessionsRef.current({
        includeSubagents: true,
        ...(activeSourceId ? { includeAgentId: activeSourceId } : {}),
      });
      if (!mountedRef.current) return;
      const list = Array.isArray(res?.sessions) ? res.sessions : [];
      setSessions(list);
      const resolved = resolveManualSourceSelection({
        sessions: list,
        currentSourceAgentId: sourceAgentIdRef.current,
        initialSourceAgentId,
        initialWorkspaceId,
      });
      setSourceAgentId(resolved.sourceAgentId);
      sourceAgentIdRef.current = resolved.sourceAgentId;
      setMissingSourceError(resolved.missingSourceError);
    } catch (err) {
      if (!mountedRef.current) return;
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setLoadingSessions(false);
      }
    }
  }, [initialSourceAgentId, initialWorkspaceId]);

  useEffect(() => {
    void loadSessionList();
  }, [loadSessionList]);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === sourceAgentId) ?? null,
    [sessions, sourceAgentId],
  );

  const sessionOptions = useMemo<PickerOption[]>(() => {
    const mapped = sessions.map((s) => ({
      label: s.title?.trim() || s.id,
      value: s.id,
      detail: `${s.role === "subagent" ? "子" : "主"} · ${s.provider}${s.model ? `/${s.model}` : ""} · ${s.usedTokens.toLocaleString("en-US")} tokens${s.isActive ? " · 运行中（可随时 Fork）" : ""}`,
    }));
    if (sourceAgentId && !mapped.some((opt) => opt.value === sourceAgentId)) {
      mapped.unshift({
        label: sourceAgentId,
        value: sourceAgentId,
        detail: missingSourceError ? "指定源会话不存在或已归档" : "当前指定会话",
      });
    }
    return mapped;
  }, [sessions, sourceAgentId, missingSourceError]);

  const targetModelOptions = useMemo<PickerOption[]>(() => {
    if (!avoidSourceAgent || !selectedSession) {
      return [AUTO_TARGET_OPTION, ...catalog.options];
    }
    const sourceProviderLower = selectedSession.provider.trim().toLowerCase();
    const filtered = catalog.options.filter(
      (opt) => parseProviderModel(opt.value).provider.trim().toLowerCase() !== sourceProviderLower,
    );
    return [AUTO_TARGET_OPTION, ...filtered];
  }, [avoidSourceAgent, catalog.options, selectedSession]);

  const resetIntentKey = useCallback(() => {
    intentKeyRef.current = createIntentKey();
  }, []);

  // 开启避开当前 Provider 或切换源会话时，若已选目标模型与源会话同 Provider，自动清空为 ""（自动异构），确保界面与服务端选型一致。
  useEffect(() => {
    if (!avoidSourceAgent || !selectedSession || !targetProviderModel) return;
    const sourceProviderLower = selectedSession.provider.trim().toLowerCase();
    const targetProviderLower = parseProviderModel(targetProviderModel).provider.trim().toLowerCase();
    if (targetProviderLower && targetProviderLower === sourceProviderLower) {
      setTargetProviderModel("");
      resetIntentKey();
    }
  }, [avoidSourceAgent, selectedSession, targetProviderModel, resetIntentKey]);

  const colors = theme.colors;
  const metrics = useMemo(() => getTimelineNoticeMetrics(layout.compact), [layout.compact]);
  // 移动端为交互按钮补齐外扩触控容错，桌面端保持紧凑不外扩；影响范围：ManualHandoffScreen 按钮组
  const actionHitSlop = metrics.openScreenActionHitSlop > 0 ? metrics.openScreenActionHitSlop : undefined;
  const advancedSummary = useMemo(
    () => buildManualHandoffAdvancedSummary(mode, avoidSourceAgent),
    [mode, avoidSourceAgent],
  );
  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: colors.surface0 },
      content: { padding: layout.compact ? 14 : 20, gap: 14 },
      // 桌面端约束 720px 居中卡片流保持呼吸感，移动端保持 100% 全宽铺满；影响范围：ManualHandoffScreen 主容器
      container: {
        width: "100%" as const,
        ...(layout.compact
          ? {}
          : {
              maxWidth: MANUAL_HANDOFF_DESKTOP_MAX_WIDTH,
              alignSelf: "center" as const,
            }),
      },
      muted: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
      badge: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        flexWrap: "wrap" as const,
        padding: 10,
        borderRadius: 8,
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        gap: 8,
      },
      badgeText: { color: colors.accent, fontSize: 12, fontWeight: "600" as const, flex: 1, flexShrink: 1 },
      // 「清除截断」升级为胶囊按钮，移动端保证 >=44px 触控高度，告别 16px 纯文字难点击问题
      clearTruncateBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        ...(layout.compact ? { minHeight: MOBILE_MIN_TOUCH_TARGET } : { minHeight: 28 }),
        paddingHorizontal: layout.compact ? 14 : 10,
        paddingVertical: layout.compact ? 10 : 4,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
      },
      clearTruncateText: { color: colors.foreground, fontSize: 12, fontWeight: "600" as const },
      advancedBox: {
        borderRadius: 8,
        borderWidth: 1,
        borderColor: avoidSourceAgent ? colors.statusWarning : colors.border,
        backgroundColor: colors.surface0,
        overflow: "hidden" as const,
      },
      advancedToggle: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 10,
        minHeight: layout.compact ? MOBILE_MIN_TOUCH_TARGET : 42,
        paddingHorizontal: 12,
        paddingVertical: layout.compact ? 10 : 8,
      },
      advancedToggleTextWrap: { flex: 1, gap: 2 },
      advancedTitle: { color: colors.foreground, fontSize: 13, fontWeight: "600" as const },
      advancedSummaryHighlight: { color: colors.statusWarning, fontSize: 12, fontWeight: "600" as const, lineHeight: 18 },
      advancedAction: { color: colors.accent, fontSize: 12, fontWeight: "600" as const },
      advancedBody: {
        paddingHorizontal: 12,
        paddingBottom: 12,
        paddingTop: 8,
        gap: 12,
        borderTopWidth: 1,
        borderTopColor: colors.border,
      },
      modeRow: { flexDirection: "row" as const, gap: 8, flexWrap: "wrap" as const },
      modePill: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        ...(layout.compact ? { minHeight: MOBILE_MIN_TOUCH_TARGET } : {}),
        paddingVertical: layout.compact ? 10 : 7,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      },
      modePillActive: {
        borderColor: colors.accent,
        backgroundColor: colors.accent,
      },
      modeText: { color: colors.foreground, fontSize: 12, fontWeight: "600" as const },
      modeTextActive: { color: colors.accentForeground, fontSize: 12, fontWeight: "600" as const },
      textInput: {
        color: colors.foreground,
        fontSize: 13,
        minHeight: 72,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        textAlignVertical: "top" as const,
      },
      // 主提交按钮：移动端通栏全宽居中（48px 高）；桌面端规整右对齐
      submitBtn: {
        alignSelf: layout.compact ? ("stretch" as const) : ("flex-end" as const),
        justifyContent: "center" as const,
        minHeight: layout.compact ? MANUAL_HANDOFF_MOBILE_SUBMIT_MIN_HEIGHT : 38,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingVertical: layout.compact ? 12 : 9,
        paddingHorizontal: 18,
        borderRadius: 8,
        backgroundColor: colors.accent,
      },
      submitBtnDisabled: { opacity: 0.5 },
      submitText: { color: colors.accentForeground, fontSize: 13, fontWeight: "600" as const },
      errorText: { color: colors.statusDanger, fontSize: 12, lineHeight: 18 },
      successBox: {
        padding: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.statusSuccess,
        backgroundColor: colors.surface1,
        gap: 6,
      },
      successTitle: { color: colors.statusSuccess, fontSize: 13, fontWeight: "600" as const },
      // 成功态卡片内主/次按钮统一保障移动端 >=44px 触控高度
      successPrimaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        ...(layout.compact ? { minHeight: MOBILE_MIN_TOUCH_TARGET } : {}),
        paddingVertical: layout.compact ? 10 : 8,
        paddingHorizontal: 14,
        borderRadius: 8,
        backgroundColor: colors.accent,
      },
      successSecondaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        ...(layout.compact ? { minHeight: MOBILE_MIN_TOUCH_TARGET } : {}),
        paddingVertical: layout.compact ? 10 : 7,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
      },
    }),
    [colors, layout.compact, avoidSourceAgent],
  );

  async function handleSubmit(): Promise<void> {
    if (!sourceAgentId.trim()) {
      toast.error("请先选择需要 Fork 的源会话");
      return;
    }
    if (missingSourceError) {
      toast.error(missingSourceError);
      return;
    }
    setSubmitting(true);
    setSubmitResult(null);
    setAttachmentStatus(null);
    attachRunIdRef.current += 1;
    try {
      const parsedTarget = parseProviderModel(targetProviderModel);
      const resolvedExpectedProvider = expectedProvider ?? selectedSession?.provider;
      // 运行中会话时间线会流式增长，除非外部显式锁定 expectedTailSeq，否则不主动绑定 tailSeq 以支持随时 Fork。
      const resolvedExpectedTailSeq =
        expectedTailSeq ?? (selectedSession?.isActive ? undefined : (selectedSession?.tailSeq ?? undefined));
      const res = await triggerHandoff({
        sourceAgentId: sourceAgentId.trim(),
        ...(upToSeq !== undefined ? { upToSeq } : {}),
        mode,
        ...(parsedTarget.provider ? { targetProvider: parsedTarget.provider } : {}),
        ...(parsedTarget.model ? { targetModel: parsedTarget.model } : {}),
        avoidSourceAgent,
        nextMessage: nextMessage.trim(),
        ...(resolvedExpectedProvider ? { expectedProvider: resolvedExpectedProvider } : {}),
        ...(resolvedExpectedTailSeq !== undefined ? { expectedTailSeq: resolvedExpectedTailSeq } : {}),
        intentKey: intentKeyRef.current,
      });
      setSubmitResult(res);
      if (res.ok) {
        if (res.launchMode === "idle_attached") {
          if (res.forkAttachment && scheduleForkComposerAttachment) {
            const attachRunId = attachRunIdRef.current + 1;
            attachRunIdRef.current = attachRunId;
            setAttachmentStatus("attaching");
            toast.show(`已创建 Fork 会话 ${res.targetAgentId} (${res.resolvedProviderModel})，正在挂载上下文附件…`, {
              variant: "success",
            });
            void scheduleForkComposerAttachment(res.targetAgentId, res.forkAttachment, {
              onDegraded: (msg) => toast.show(msg, { variant: "warning" }),
              onUnfocused: (msg) => toast.show(msg, { variant: "warning" }),
            }).then((attachRes) => {
              if (attachRes.status === "attached") {
                toast.show("上下文已挂入输入框待命", { variant: "success" });
              }
              if (!mountedRef.current || attachRunIdRef.current !== attachRunId) return;
              setAttachmentStatus(attachRes.status);
            });
          } else {
            setAttachmentStatus("degraded");
            toast.show(
              `已创建 Fork 会话 ${res.targetAgentId} (${res.resolvedProviderModel})，未自动挂入，可通过 + -> Fork 上下文快照挂载`,
              { variant: "warning" },
            );
          }
        } else {
          setAttachmentStatus(null);
          toast.show(`已创建 Fork 会话 ${res.targetAgentId} (${res.resolvedProviderModel}) 并发送首轮`, {
            variant: "success",
          });
        }
        if (navigation?.openAgent) {
          navigation.openAgent({ agentId: res.targetAgentId });
        }
      } else {
        // 保留 intentKey：发送前孤儿归档已由服务端递增创建代次，发送确认超时则依赖同键收敛避免重复执行。
        toast.error(res.error);
        if (res.code === "provider_changed" || res.code === "tail_changed") {
          void loadSessionList();
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(`Fork 会话失败: ${msg}`);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} automaticallyAdjustKeyboardInsets>
      <View style={styles.container}>
        <SettingsSection
          title="Fork 会话"
          info={
            <Text style={styles.muted}>
              从任意会话（含运行中会话）提取脱敏上下文快照并创建同工作区独立并行新会话，不归档原会话、不触发自动接力通知。
            </Text>
          }
        >
          <SettingsCard>
            <OptionPicker
              label="源会话"
              title="选择要 Fork 的源会话"
              hint={loadingSessions ? "正在加载活跃会话..." : `共 ${sessions.length} 个未归档会话`}
              value={sourceAgentId}
              options={sessionOptions}
              searchPlaceholder="按标题、ID 或 provider 搜索"
              onSelect={(val) => {
                const next = applyManualSourceChange(
                  {
                    sourceAgentId,
                    upToSeq,
                    expectedTailSeq,
                    expectedProvider,
                  },
                  val,
                );
                setSourceAgentId(next.sourceAgentId);
                sourceAgentIdRef.current = next.sourceAgentId;
                setUpToSeq(next.upToSeq);
                setExpectedTailSeq(next.expectedTailSeq);
                setExpectedProvider(next.expectedProvider);
                setMissingSourceError(
                  sessions.some((s) => s.id === next.sourceAgentId)
                    ? null
                    : `指定的源会话 ${next.sourceAgentId} 不存在或已归档，请刷新或重新选择。`,
                );
                setSubmitResult(null);
                setAttachmentStatus(null);
                attachRunIdRef.current += 1;
                resetIntentKey();
              }}
              theme={theme}
              compact={layout.compact}
            />
            {missingSourceError ? <Text style={styles.errorText}>{missingSourceError}</Text> : null}
            {selectedSession ? (
              <Text style={styles.muted}>
                {`当前模型: ${selectedSession.provider}${selectedSession.model ? `/${selectedSession.model}` : ""} · 用量 ${selectedSession.usedTokens.toLocaleString("en-US")} tokens · 目录 ${selectedSession.cwd}${selectedSession.isActive ? " · 运行中（可随时 Fork）" : ""}`}
              </Text>
            ) : null}
            {loadError ? <Text style={styles.errorText}>{`加载会话列表失败: ${loadError}`}</Text> : null}

            {upToSeq !== undefined ? (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{`消息级截断已锁定：仅提取 seq <= ${upToSeq} 的历史上下文`}</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="清除截断"
                  hitSlop={actionHitSlop}
                  onPress={() => {
                    setUpToSeq(undefined);
                    resetIntentKey();
                  }}
                  style={styles.clearTruncateBtn}
                >
                  <Text style={styles.clearTruncateText}>清除截断</Text>
                </Pressable>
              </View>
            ) : null}

            <OptionPicker
              label="目标模型 (provider/model)"
              title="选择目标 Provider / Model"
              hint="留空表示自动沿用（若开启避开当前 Provider 则自动选择异构可用 Provider）。"
              value={targetProviderModel}
              options={targetModelOptions}
              searchPlaceholder={catalog.loading ? "正在加载可用模型..." : "搜索 provider 或模型"}
              onSelect={(val) => {
                setTargetProviderModel(val);
                resetIntentKey();
              }}
              theme={theme}
              compact={layout.compact}
            />

            <View style={{ gap: 6 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                首条问题 / 指令（可选）
              </Text>
              <Text style={styles.muted}>
                留空将创建空闲 Fork 会话并把上下文作为附件挂入输入框待命；填写内容则带上下文附件立即发送首轮。
              </Text>
              <TextInput
                value={nextMessage}
                onChangeText={(text) => {
                  setNextMessage(text);
                  resetIntentKey();
                }}
                placeholder="留空将创建空闲 Fork 会话并把上下文作为附件挂入输入框待命；填写内容则带上下文附件立即发送首轮"
                placeholderTextColor={colors.foregroundMuted}
                multiline
                style={styles.textInput}
              />
            </View>

            {/* 次级配置默认折叠为单行摘要栏，若开启异构避开当前 Provider 则高亮提示并默认展开 */}
            <View style={styles.advancedBox}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={advancedExpanded ? "收起高级选项" : "展开高级选项"}
                hitSlop={actionHitSlop}
                onPress={() => setAdvancedExpanded((prev) => !prev)}
                style={styles.advancedToggle}
              >
                <View style={styles.advancedToggleTextWrap}>
                  <Text style={styles.advancedTitle}>{advancedExpanded ? "高级选项 ▴" : "高级选项 ▾"}</Text>
                  <Text
                    numberOfLines={1}
                    style={avoidSourceAgent ? styles.advancedSummaryHighlight : styles.muted}
                  >
                    {advancedSummary}
                  </Text>
                </View>
                <Text style={styles.advancedAction}>{advancedExpanded ? "收起" : "展开"}</Text>
              </Pressable>

              {advancedExpanded ? (
                <View style={styles.advancedBody}>
                  <View style={{ gap: 6 }}>
                    <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>上下文注入模式</Text>
                    <View style={styles.modeRow}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Focused (精炼)"
                        hitSlop={actionHitSlop}
                        onPress={() => {
                          setMode("focused");
                          resetIntentKey();
                        }}
                        style={[styles.modePill, mode === "focused" ? styles.modePillActive : null]}
                      >
                        <Text style={mode === "focused" ? styles.modeTextActive : styles.modeText}>Focused (精炼)</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Full (完整)"
                        hitSlop={actionHitSlop}
                        onPress={() => {
                          setMode("full");
                          resetIntentKey();
                        }}
                        style={[styles.modePill, mode === "full" ? styles.modePillActive : null]}
                      >
                        <Text style={mode === "full" ? styles.modeTextActive : styles.modeText}>Full (完整)</Text>
                      </Pressable>
                    </View>
                  </View>

                  <SettingsSwitch
                    label="避开当前会话 Provider (异构 Fork)"
                    hint="额度触顶或限流时推荐开启，自动排除源会话所用 Provider。"
                    value={avoidSourceAgent}
                    onValueChange={(val) => {
                      setAvoidSourceAgent(val);
                      resetIntentKey();
                    }}
                  />

                  <SettingsAction
                    label="刷新源会话状态"
                    actionLabel={loadingSessions ? "刷新中..." : "刷新列表"}
                    disabled={loadingSessions || submitting}
                    onPress={() => {
                      void loadSessionList();
                    }}
                  />
                </View>
              ) : null}
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={submitting ? "正在 Fork..." : "立即 Fork 会话"}
              hitSlop={actionHitSlop}
              disabled={submitting || !sourceAgentId.trim() || Boolean(missingSourceError)}
              onPress={() => {
                void handleSubmit();
              }}
              style={[
                styles.submitBtn,
                submitting || !sourceAgentId.trim() || Boolean(missingSourceError) ? styles.submitBtnDisabled : null,
              ]}
            >
              <Icon name="GitFork" size={14} color={colors.accentForeground} />
              <Text style={styles.submitText}>{submitting ? "正在 Fork..." : "立即 Fork 会话"}</Text>
            </Pressable>

            {submitResult && !submitResult.ok ? (
              <Text style={styles.errorText}>{submitResult.error}</Text>
            ) : null}

            {submitResult && submitResult.ok ? (
              <View style={styles.successBox}>
                <Text style={styles.successTitle}>Fork 会话已创建</Text>
                <Text style={styles.muted}>
                  {submitResult.launchMode === "idle_attached"
                    ? `启动方式: 空闲 Fork（未触发首轮运行） · ${getForkAttachmentStatusText(attachmentStatus)}`
                    : "启动方式: 已携带上下文附件发送首轮"}
                </Text>
                <Text selectable style={styles.muted}>{`新会话 ID: ${submitResult.targetAgentId}`}</Text>
                <Text selectable style={styles.muted}>{`目标模型: ${submitResult.resolvedProviderModel}`}</Text>
                <Text selectable style={styles.muted}>{`4KB 摘要: ${submitResult.handoffFilePath}`}</Text>
                {submitResult.fullTranscriptPath ? (
                  <Text selectable style={styles.muted}>{`48KB 详档: ${submitResult.fullTranscriptPath}`}</Text>
                ) : null}
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
                  {navigation?.openAgent ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="前往 Fork 会话"
                      hitSlop={actionHitSlop}
                      onPress={() => navigation.openAgent({ agentId: submitResult.targetAgentId })}
                      style={styles.successPrimaryBtn}
                    >
                      <Text style={styles.submitText}>前往 Fork 会话</Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="复制会话 ID"
                    hitSlop={actionHitSlop}
                    onPress={() => {
                      void copyText(submitResult.targetAgentId).then(() =>
                        toast.show("已复制会话 ID", { variant: "success" }),
                      );
                    }}
                    style={styles.successSecondaryBtn}
                  >
                    <Text style={styles.modeText}>复制会话 ID</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="复制摘要路径"
                    hitSlop={actionHitSlop}
                    onPress={() => {
                      void copyText(submitResult.handoffFilePath).then(() =>
                        toast.show("已复制摘要路径", { variant: "success" }),
                      );
                    }}
                    style={styles.successSecondaryBtn}
                  >
                    <Text style={styles.modeText}>复制摘要路径</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
          </SettingsCard>
        </SettingsSection>
      </View>
    </ScrollView>
  );
}
