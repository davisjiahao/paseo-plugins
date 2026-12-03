import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  TextInput,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { clearHistoryRpc, getHistoryRpc, type HistoryEntry } from "../shared/rpc";
import {
  autoRetrySettings,
  DEFAULT_SETTINGS,
  type AutoRetrySettings,
  type PatternRuleField,
} from "../shared/settings";
import {
  applyQuickPatternRule,
  saveFormDraft,
  settingsToFormDraft,
  type AutoRetryFormDraft,
  type AutoRetryFormErrors,
  type SettingsPersistPort,
} from "./settings-form-state";

/**
 * Settings -> Plugins -> Auto Retry 设置页（RULE-01 ~ RULE-08、AC-09）：
 * - 全字段开关、数值/退避、正则规则、续跑提示词编辑与逐项行内校验
 * - 校验失败阻止持久化并完整保留用户输入；保存成功立即通过 Host Settings 订阅热生效
 * - 展示脱敏后的最近重试与自动识别记录，支持刷新、清空及幂等「一键加白 / 一键加黑」
 */
export function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(autoRetrySettings);
  const toast = useToast();
  const getHistory = useRpc(getHistoryRpc);
  const clearHistory = useRpc(clearHistoryRpc);

  const maxRetriesRef = useRef<SettingsInputHandle>(null);
  const backoffMsRef = useRef<SettingsInputHandle>(null);
  const maxOfflineWaitRef = useRef<SettingsInputHandle>(null);
  const probeIntervalRef = useRef<SettingsInputHandle>(null);
  const autoDetectMaxRef = useRef<SettingsInputHandle>(null);
  const maxRetryAfterRef = useRef<SettingsInputHandle>(null);

  const [draft, setDraft] = useState<AutoRetryFormDraft>(() =>
    settingsToFormDraft(DEFAULT_SETTINGS),
  );
  const [fieldErrors, setFieldErrors] = useState<AutoRetryFormErrors>({});
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  // 仅在全量基线同步（首次加载、表单保存成功、reset/reload）时递增，确保非受控输入框与草稿一致且打字不丢光标。
  const [inputRevision, setInputRevision] = useState(0);

  const [historyEntries, setHistoryEntries] = useState<HistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [busyHistoryAction, setBusyHistoryAction] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const prevSyncedRevisionRef = useRef<string | null>(null);
  // 记录刚刚由本页面一键加白/加黑触发的持久化，避免刷新无关未保存表单草稿。
  const pendingQuickRuleFieldRef = useRef<PatternRuleField | null>(null);
  const getHistoryRef = useRef(getHistory);
  getHistoryRef.current = getHistory;

  const readyRevision = settings.status === "ready" ? settings.revision : null;
  const readyValues = settings.status === "ready" ? settings.values : null;

  const syncAllFromValues = useCallback((values: AutoRetrySettings) => {
    const next = settingsToFormDraft(values);
    setDraft(next);
    setFieldErrors({});
    setSummaryError(null);
    setInputRevision((rev) => rev + 1);
    maxRetriesRef.current?.replaceText(next.maxRetriesText);
    backoffMsRef.current?.replaceText(next.backoffMsText);
    maxOfflineWaitRef.current?.replaceText(next.maxOfflineWaitSecText);
    probeIntervalRef.current?.replaceText(next.probeIntervalSecText);
    autoDetectMaxRef.current?.replaceText(next.autoDetectMaxRetriesText);
    maxRetryAfterRef.current?.replaceText(next.maxRetryAfterSecText);
  }, []);

  useEffect(() => {
    if (!readyValues || !readyRevision) return;
    if (prevSyncedRevisionRef.current === readyRevision) return;
    prevSyncedRevisionRef.current = readyRevision;

    // 若本次 revision 变化源于一键加白/加黑，仅增量同步目标规则列表，保留用户正在编辑的其他未保存字段。
    const quickField = pendingQuickRuleFieldRef.current;
    pendingQuickRuleFieldRef.current = null;
    if (quickField) {
      const nextText = readyValues[quickField].join("\n");
      const draftKey =
        quickField === "customMatchPatterns" ? "customMatchPatternsText" : "excludePatternsText";
      setDraft((prev) => ({ ...prev, [draftKey]: nextText }));
      setFieldErrors((prev) => {
        if (!prev[quickField]) return prev;
        const copy = { ...prev };
        delete copy[quickField];
        return copy;
      });
      return;
    }

    syncAllFromValues(readyValues);
  }, [readyRevision, readyValues, syncAllFromValues]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const res = await getHistoryRef.current({});
      if (!mountedRef.current) return;
      setHistoryEntries(res.entries);
    } catch (err) {
      if (!mountedRef.current) return;
      setHistoryError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setHistoryLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadHistory();
    return () => {
      mountedRef.current = false;
    };
  }, [loadHistory]);

  const latestSaveErrorRef = useRef<string | null>(null);
  latestSaveErrorRef.current = settings.saveError;

  const styles = useMemo(() => {
    const colors = theme.colors;
    const compact = layout.compact;
    return {
      screen: { flex: 1, backgroundColor: colors.surface0 },
      content: { padding: compact ? 12 : 20, gap: 16 },
      muted: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 },
      errorBanner: {
        padding: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.statusDanger,
        backgroundColor: colors.surface1,
        gap: 4,
      },
      errorBannerTitle: {
        color: colors.statusDanger,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      errorText: {
        color: colors.statusDanger,
        fontSize: 12,
        lineHeight: 17,
      },
      multilineInput: {
        minHeight: 84,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        color: colors.foreground,
        paddingHorizontal: 10,
        paddingVertical: 8,
        fontSize: 13,
        lineHeight: 18,
        textAlignVertical: "top" as const,
      },
      historyToolbar: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        alignItems: "center" as const,
      },
      smallButton: {
        paddingHorizontal: compact ? 12 : 10,
        paddingVertical: compact ? 10 : 6,
        minHeight: compact ? 44 : undefined,
        justifyContent: "center" as const,
        alignItems: "center" as const,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      },
      smallButtonText: {
        color: colors.foreground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      dangerButton: {
        borderColor: colors.statusDanger,
      },
      dangerButtonText: {
        color: colors.statusDanger,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      accentButton: {
        borderColor: colors.accent,
      },
      accentButtonText: {
        color: colors.accent,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      historyRow: {
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        gap: 6,
      },
      historyHeader: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      historyMeta: {
        color: colors.foregroundMuted,
        fontSize: 11,
        lineHeight: 16,
      },
      historySummary: {
        color: colors.foreground,
        fontSize: 12,
        lineHeight: 17,
      },
      historyActions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginTop: 2,
      },
    };
  }, [theme.colors, layout.compact]);

  if (settings.status === "loading") {
    return <Loading />;
  }

  if (settings.status === "error") {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <SettingsSection title="Auto Retry 设置">
          <SettingsCard>
            <SettingsRow label="读取设置失败" error={settings.error} />
            <SettingsAction
              testID="auto-retry-reload"
              label="重新加载配置"
              actionLabel="重试"
              onPress={() => {
                void settings.reload();
              }}
            />
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    );
  }

  if (settings.status === "invalid") {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <SettingsSection title="Auto Retry 设置">
          <SettingsCard>
            <SettingsRow
              label="当前设置文件校验异常"
              hint="可点击恢复默认值重置为安全默认配置"
              error={settings.error}
            />
            <SettingsAction
              testID="auto-retry-reset-invalid"
              label="恢复默认配置"
              actionLabel={settings.saving ? "重置中..." : "重置默认"}
              disabled={settings.saving}
              onPress={() => {
                void settings.reset().then((ok) => {
                  if (!mountedRef.current) return;
                  if (ok) toast.show("已重置为 Auto Retry 默认配置", { variant: "success" });
                  else toast.error(latestSaveErrorRef.current ?? "重置配置失败");
                });
              }}
            />
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    );
  }

  const buildPersistPort = (): SettingsPersistPort => ({
    values: settings.values,
    revision: settings.revision,
    get saveError() {
      return latestSaveErrorRef.current;
    },
    save: settings.save,
    reload: settings.reload,
  });

  const updateDraftField = <K extends keyof AutoRetryFormDraft>(
    draftKey: K,
    value: AutoRetryFormDraft[K],
    errorKey?: keyof AutoRetrySettings,
  ) => {
    setDraft((prev) => ({ ...prev, [draftKey]: value }));
    if (errorKey) {
      setFieldErrors((prev) => {
        if (!prev[errorKey]) return prev;
        const copy = { ...prev };
        delete copy[errorKey];
        return copy;
      });
    }
    if (summaryError) setSummaryError(null);
  };

  const handleSave = async () => {
    if (savingForm || settings.saving) return;
    setSavingForm(true);
    try {
      const result = await saveFormDraft(draft, buildPersistPort());
      if (!mountedRef.current) return;

      if (!result.ok) {
        if (result.kind === "validation") {
          setFieldErrors(result.errors);
          const firstError = Object.values(result.errors)[0] ?? "部分配置项校验未通过";
          setSummaryError(firstError);
          toast.error(firstError);
          return;
        }
        setSummaryError(result.error);
        toast.error(result.error);
        return;
      }

      setFieldErrors({});
      setSummaryError(null);
      toast.show("Auto Retry 配置已保存并热生效", { variant: "success" });
    } finally {
      if (mountedRef.current) {
        setSavingForm(false);
      }
    }
  };

  const handleReset = async () => {
    if (savingForm || settings.saving) return;
    const ok = await settings.reset();
    if (!mountedRef.current) return;
    if (ok) {
      toast.show("已恢复 Auto Retry 默认配置", { variant: "success" });
    } else {
      toast.error(latestSaveErrorRef.current ?? "恢复默认配置失败");
    }
  };

  const handleClearHistory = async () => {
    if (busyHistoryAction !== null) return;
    setBusyHistoryAction("clear");
    try {
      await clearHistory({});
      if (!mountedRef.current) return;
      setHistoryEntries([]);
      toast.show("已清空重试与识别历史", { variant: "success" });
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(err instanceof Error ? err.message : "清空历史失败");
    } finally {
      if (mountedRef.current) {
        setBusyHistoryAction(null);
      }
    }
  };

  const handleQuickRule = async (
    entry: HistoryEntry,
    field: PatternRuleField,
    actionKey: string,
  ) => {
    if (busyHistoryAction !== null || settings.saving) return;
    setBusyHistoryAction(actionKey);
    pendingQuickRuleFieldRef.current = field;
    try {
      const outcome = await applyQuickPatternRule(
        buildPersistPort(),
        field,
        entry.sanitizedSummary,
      );
      if (!mountedRef.current) return;

      const label = field === "customMatchPatterns" ? "白名单" : "黑名单";
      if (!outcome.ok) {
        pendingQuickRuleFieldRef.current = null;
        toast.error(outcome.error);
        return;
      }

      const draftKey =
        field === "customMatchPatterns" ? "customMatchPatternsText" : "excludePatternsText";
      setDraft((prev) => ({
        ...prev,
        [draftKey]: outcome.settings[field].join("\n"),
      }));

      if (outcome.added) {
        toast.show(`已加入${label}并热生效`, { variant: "success" });
      } else {
        pendingQuickRuleFieldRef.current = null;
        toast.show(`该${label}规则已存在（已幂等去重）`, { variant: "info" });
      }
    } finally {
      if (mountedRef.current) {
        setBusyHistoryAction(null);
      }
    }
  };

  const formDisabled = settings.saving || savingForm;

  return (
    <ScrollView
      testID="auto-retry-settings-screen"
      style={styles.screen}
      contentContainerStyle={styles.content}
    >
      <SettingsSection
        title="开关与作用域 (RULE-01 / RULE-05)"
        info={
          <Text style={styles.muted}>
            控制会话自动重试总开关、主/子会话适用范围、父会话协同唤醒及未知瞬态错误自动识别。
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSwitch
            testID="auto-retry-switch-enabled"
            label="启用 Auto Retry"
            hint="关闭后立即取消全部挂起定时器并停止自动重试。"
            value={draft.enabled}
            onValueChange={(val) => updateDraftField("enabled", val, "enabled")}
            disabled={formDisabled}
          />
          <SettingsSwitch
            testID="auto-retry-switch-main"
            label="启用主会话自动重试 (enableMainSession)"
            hint="允许顶层主会话在遭遇瞬态断网或 429 限流时自动续跑。"
            value={draft.enableMainSession}
            onValueChange={(val) =>
              updateDraftField("enableMainSession", val, "enableMainSession")
            }
            disabled={formDisabled}
          />
          <SettingsSwitch
            testID="auto-retry-switch-subagent"
            label="启用子 Agent 自动重试 (enableSubagent)"
            hint="允许非后台子 Agent 自动续跑，并在终态时触发插件级二次唤醒。"
            value={draft.enableSubagent}
            onValueChange={(val) => updateDraftField("enableSubagent", val, "enableSubagent")}
            disabled={formDisabled}
          />
          <SettingsSwitch
            testID="auto-retry-switch-notify-parent"
            label="向父会话发送子 Agent 重试通知 (notifyParentOnSubagentRetry)"
            hint="统一控制首轮重试通知、重载中断提醒及最终完成/耗尽二次唤醒。"
            value={draft.notifyParentOnSubagentRetry}
            onValueChange={(val) =>
              updateDraftField(
                "notifyParentOnSubagentRetry",
                val,
                "notifyParentOnSubagentRetry",
              )
            }
            disabled={formDisabled}
          />
          <SettingsSwitch
            testID="auto-retry-switch-auto-detect"
            label="自动识别未知瞬态错误 (autoDetectUnknownTransient)"
            hint="开启 Layer 3 结构化瞬态识别；关闭后策略禁试疑似断网回合绝不误发完成通知。"
            value={draft.autoDetectUnknownTransient}
            onValueChange={(val) =>
              updateDraftField(
                "autoDetectUnknownTransient",
                val,
                "autoDetectUnknownTransient",
              )
            }
            disabled={formDisabled}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="次数、退避与探活窗口 (RULE-02 ~ RULE-06)"
        info={
          <Text style={styles.muted}>
            所有时间与次数配置在保存后即时热生效；若调低上限至当前链已达次数，挂起链将立即终止。
          </Text>
        }
      >
        <SettingsCard>
          <SettingsInput
            key={`maxRetries-${inputRevision}`}
            ref={maxRetriesRef}
            testID="auto-retry-input-maxRetries"
            label="单链最大重试次数 (maxRetries)"
            hint="整数 1..20，默认 5（原始断网不计入次数）。"
            initialValue={draft.maxRetriesText}
            placeholder="5"
            error={fieldErrors.maxRetries ?? null}
            onChangeText={(text) => updateDraftField("maxRetriesText", text, "maxRetries")}
            disabled={formDisabled}
          />
          <SettingsInput
            key={`backoffMs-${inputRevision}`}
            ref={backoffMsRef}
            testID="auto-retry-input-backoffMs"
            label="退避间隔序列 ms (backoffMs)"
            hint="逗号分隔整数（1..20 项，每项 500..600000 ms），默认 2000, 5000, 15000, 30000, 60000。"
            initialValue={draft.backoffMsText}
            placeholder="2000, 5000, 15000, 30000, 60000"
            error={fieldErrors.backoffMs ?? null}
            onChangeText={(text) => updateDraftField("backoffMsText", text, "backoffMs")}
            disabled={formDisabled}
          />
          <SettingsInput
            key={`maxOfflineWaitSec-${inputRevision}`}
            ref={maxOfflineWaitRef}
            testID="auto-retry-input-maxOfflineWaitSec"
            label="最大断网探活等待时长 秒 (maxOfflineWaitSec)"
            hint="整数 0..1800 秒，默认 300；设为 0 表示跳过探活直入退避。"
            initialValue={draft.maxOfflineWaitSecText}
            placeholder="300"
            error={fieldErrors.maxOfflineWaitSec ?? null}
            onChangeText={(text) =>
              updateDraftField("maxOfflineWaitSecText", text, "maxOfflineWaitSec")
            }
            disabled={formDisabled}
          />
          <SettingsInput
            key={`probeIntervalSec-${inputRevision}`}
            ref={probeIntervalRef}
            testID="auto-retry-input-probeIntervalSec"
            label="网络探活间隔 秒 (probeIntervalSec)"
            hint="整数 2..60 秒，默认 5。"
            initialValue={draft.probeIntervalSecText}
            placeholder="5"
            error={fieldErrors.probeIntervalSec ?? null}
            onChangeText={(text) =>
              updateDraftField("probeIntervalSecText", text, "probeIntervalSec")
            }
            disabled={formDisabled}
          />
          <SettingsInput
            key={`autoDetectMaxRetries-${inputRevision}`}
            ref={autoDetectMaxRef}
            testID="auto-retry-input-autoDetectMaxRetries"
            label="自动识别单链上限 (autoDetectMaxRetries)"
            hint="整数 1..10，默认 3（实际受 min(autoDetectMaxRetries, maxRetries) 约束）。"
            initialValue={draft.autoDetectMaxRetriesText}
            placeholder="3"
            error={fieldErrors.autoDetectMaxRetries ?? null}
            onChangeText={(text) =>
              updateDraftField("autoDetectMaxRetriesText", text, "autoDetectMaxRetries")
            }
            disabled={formDisabled}
          />
          <SettingsInput
            key={`maxRetryAfterSec-${inputRevision}`}
            ref={maxRetryAfterRef}
            testID="auto-retry-input-maxRetryAfterSec"
            label="Retry-After 钳制上限 秒 (maxRetryAfterSec)"
            hint="整数 5..600 秒，默认 120（> 3600 秒仍触发长期封禁终止）。"
            initialValue={draft.maxRetryAfterSecText}
            placeholder="120"
            error={fieldErrors.maxRetryAfterSec ?? null}
            onChangeText={(text) =>
              updateDraftField("maxRetryAfterSecText", text, "maxRetryAfterSec")
            }
            disabled={formDisabled}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="规则列表与续跑提示词 (RULE-07 / RULE-08)"
        info={
          <Text style={styles.muted}>
            自定义匹配与排除规则每行一条 JS 正则（基于脱敏后文本匹配，最多 50 条、每条 1..300 字符）；绝对硬黑名单始终优先。
          </Text>
        }
      >
        <SettingsCard>
          <SettingsRow
            testID="auto-retry-row-customMatchPatterns"
            label="自定义重试白名单正则 (customMatchPatterns)"
            hint="每行一条正则；命中时归类为可重试（受硬黑名单与排除规则约束）。"
            error={fieldErrors.customMatchPatterns ?? null}
          >
            <TextInput
              testID="auto-retry-input-customMatchPatterns"
              accessibilityLabel="自定义重试白名单正则"
              multiline
              numberOfLines={4}
              editable={!formDisabled}
              value={draft.customMatchPatternsText}
              placeholder="每行一条正则，如：upstream reset"
              placeholderTextColor={theme.colors.foregroundMuted}
              onChangeText={(text) =>
                updateDraftField("customMatchPatternsText", text, "customMatchPatterns")
              }
              style={styles.multilineInput}
            />
          </SettingsRow>

          <SettingsRow
            testID="auto-retry-row-excludePatterns"
            label="自定义排除黑名单正则 (excludePatterns)"
            hint="每行一条正则；命中时绝不自动重试，优先级高于白名单与自动识别。"
            error={fieldErrors.excludePatterns ?? null}
          >
            <TextInput
              testID="auto-retry-input-excludePatterns"
              accessibilityLabel="自定义排除黑名单正则"
              multiline
              numberOfLines={4}
              editable={!formDisabled}
              value={draft.excludePatternsText}
              placeholder="每行一条正则，如：custom fatal code"
              placeholderTextColor={theme.colors.foregroundMuted}
              onChangeText={(text) =>
                updateDraftField("excludePatternsText", text, "excludePatterns")
              }
              style={styles.multilineInput}
            />
          </SettingsRow>

          <SettingsRow
            testID="auto-retry-row-retryPrompt"
            label="默认续跑提示词 (retryPrompt)"
            hint="用于无工具调用中断回合的续跑注入（非空，1..1000 字符）。"
            error={fieldErrors.retryPrompt ?? null}
          >
            <TextInput
              testID="auto-retry-input-retryPrompt"
              accessibilityLabel="默认续跑提示词"
              multiline
              numberOfLines={3}
              editable={!formDisabled}
              value={draft.retryPrompt}
              placeholder="请输入默认续跑提示词"
              placeholderTextColor={theme.colors.foregroundMuted}
              onChangeText={(text) => updateDraftField("retryPrompt", text, "retryPrompt")}
              style={styles.multilineInput}
            />
          </SettingsRow>

          <SettingsRow
            testID="auto-retry-row-toolAwareRetryPrompt"
            label="工具防重续跑提示词 (toolAwareRetryPrompt)"
            hint="失败回合存在 tool_call 时自动切换此提示词，避免重复写文件或副作用命令（1..1000 字符）。"
            error={fieldErrors.toolAwareRetryPrompt ?? null}
          >
            <TextInput
              testID="auto-retry-input-toolAwareRetryPrompt"
              accessibilityLabel="工具防重续跑提示词"
              multiline
              numberOfLines={3}
              editable={!formDisabled}
              value={draft.toolAwareRetryPrompt}
              placeholder="请输入工具防重续跑提示词"
              placeholderTextColor={theme.colors.foregroundMuted}
              onChangeText={(text) =>
                updateDraftField("toolAwareRetryPrompt", text, "toolAwareRetryPrompt")
              }
              style={styles.multilineInput}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="保存与重置">
        <SettingsCard>
          {summaryError ? (
            <View
              testID="auto-retry-validation-summary"
              accessibilityRole="alert"
              style={styles.errorBanner}
            >
              <Text style={styles.errorBannerTitle}>配置校验或保存未通过</Text>
              <Text style={styles.errorText}>{summaryError}</Text>
            </View>
          ) : null}
          {settings.saveError ? (
            <SettingsRow label="最近保存错误" error={settings.saveError} />
          ) : null}
          <SettingsAction
            testID="auto-retry-save"
            label="保存当前配置"
            hint="全部字段校验通过后立即持久化至 Host 配置并热生效。"
            actionLabel={formDisabled ? "保存中..." : "保存配置"}
            disabled={formDisabled}
            onPress={() => {
              void handleSave();
            }}
          />
          <SettingsAction
            testID="auto-retry-reset"
            label="恢复默认配置"
            hint="将全部规则与阈值还原为安全默认值。"
            actionLabel="重置默认"
            disabled={formDisabled}
            onPress={() => {
              void handleReset();
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="最近重试与自动识别记录"
        info={
          <Text style={styles.muted}>
            所有错误文本在落盘与展示前均已完成凭据脱敏与 240 字符截断；点击一键加白/加黑将自动转义正则元字符并去重持久化。
          </Text>
        }
      >
        <SettingsCard>
          <View style={styles.historyToolbar}>
            <Pressable
              testID="auto-retry-history-refresh"
              accessibilityRole="button"
              accessibilityLabel="刷新历史"
              disabled={historyLoading || busyHistoryAction !== null}
              style={styles.smallButton}
              onPress={() => {
                void loadHistory();
              }}
            >
              <Text style={styles.smallButtonText}>
                {historyLoading ? "刷新中..." : "刷新历史"}
              </Text>
            </Pressable>
            <Pressable
              testID="auto-retry-history-clear"
              accessibilityRole="button"
              accessibilityLabel="清空历史"
              disabled={historyLoading || busyHistoryAction !== null || historyEntries.length === 0}
              style={[styles.smallButton, styles.dangerButton]}
              onPress={() => {
                void handleClearHistory();
              }}
            >
              <Text style={styles.dangerButtonText}>清空历史</Text>
            </Pressable>
          </View>

          {historyError ? (
            <Text testID="auto-retry-history-error" style={styles.errorText}>
              历史加载失败: {historyError}
            </Text>
          ) : null}

          {!historyLoading && historyEntries.length === 0 ? (
            <Text testID="auto-retry-history-empty" style={styles.muted}>
              暂无重试或自动识别记录。
            </Text>
          ) : null}

          {historyEntries.map((entry, index) => (
            <View
              key={entry.id || entry.fingerprint}
              testID={`auto-retry-history-row-${index}`}
              style={styles.historyRow}
            >
              <View style={styles.historyHeader}>
                <Text style={styles.historyMeta}>
                  {`来源: ${entry.matchedBy} · 回合: ${entry.outcomeKind} · 次数: ${entry.count}`}
                </Text>
                <Text style={styles.historyMeta}>{entry.lastSeenAt}</Text>
              </View>
              <Text style={styles.historySummary}>{entry.sanitizedSummary}</Text>
              <View style={styles.historyActions}>
                <Pressable
                  testID={`auto-retry-whitelist-${index}`}
                  accessibilityRole="button"
                  accessibilityLabel={`一键加白 ${entry.sanitizedSummary}`}
                  disabled={busyHistoryAction !== null || formDisabled}
                  style={[styles.smallButton, styles.accentButton]}
                  onPress={() => {
                    void handleQuickRule(entry, "customMatchPatterns", `wl-${index}`);
                  }}
                >
                  <Text style={styles.accentButtonText}>一键加白</Text>
                </Pressable>
                <Pressable
                  testID={`auto-retry-blacklist-${index}`}
                  accessibilityRole="button"
                  accessibilityLabel={`一键加黑 ${entry.sanitizedSummary}`}
                  disabled={busyHistoryAction !== null || formDisabled}
                  style={[styles.smallButton, styles.dangerButton]}
                  onPress={() => {
                    void handleQuickRule(entry, "excludePatterns", `bl-${index}`);
                  }}
                >
                  <Text style={styles.dangerButtonText}>一键加黑</Text>
                </Pressable>
              </View>
            </View>
          ))}
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
