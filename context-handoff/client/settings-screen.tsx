import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  contextHandoffSettings,
  type ContextHandoffSettings,
} from "../shared/settings";
import { useModeOptions, useModelCatalog, withCurrent } from "./models";
import { OptionPicker, type PickerOption } from "./option-picker";

const INHERIT_OPTION: PickerOption = {
  label: "inherit / 沿用原会话",
  value: "",
  detail: "不指定固定目标，沿用触发 Handoff 时的原会话配置",
};

function parsePositiveTokens(raw: string): number | null {
  const trimmed = raw.trim().replace(/[,_\s]/g, "");
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 10_000 || parsed > 10_000_000) return null;
  return parsed;
}

/** 解析延迟归档分钟数输入：允许 >= -1 的整数（-1=永不自动归档，0=立即归档，>0=延迟分钟）；影响范围：设置页校验。 */
function parseArchiveDelayMinutes(raw: string): number | null {
  const trimmed = raw.trim().replace(/[,_\s]/g, "");
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < -1) return null;
  return parsed;
}

/**
 * Settings -> Plugins -> Context Handoff 设置页。
 * 支持启用/归档开关、主/子 Agent 阈值配置以及目标 provider/model、modeId、thinkingOptionId 选择。
 */
export function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(contextHandoffSettings);
  const toast = useToast();
  const catalog = useModelCatalog();

  const readyValues = settings.status === "ready" ? settings.values : null;

  const [mainHandoffDraft, setMainHandoffDraft] = useState("300000");
  const [mainCompactDraft, setMainCompactDraft] = useState("350000");
  const [mainModeDraft, setMainModeDraft] = useState("");
  const [mainThinkingDraft, setMainThinkingDraft] = useState("");

  const [subHandoffDraft, setSubHandoffDraft] = useState("250000");
  const [subCompactDraft, setSubCompactDraft] = useState("300000");
  const [subModeDraft, setSubModeDraft] = useState("");
  const [subThinkingDraft, setSubThinkingDraft] = useState("");
  // 延迟归档分钟数草稿状态，随配置加载同步；影响范围：General 卡片输入与保存。
  const [archiveDelayDraft, setArchiveDelayDraft] = useState("30");

  useEffect(() => {
    if (!readyValues) return;
    setMainHandoffDraft(String(readyValues.mainHandoffTokens));
    setMainCompactDraft(String(readyValues.mainCompactTokens));
    setMainModeDraft(readyValues.mainHandoffModeId);
    setMainThinkingDraft(readyValues.mainHandoffThinkingOptionId);
    setSubHandoffDraft(String(readyValues.subHandoffTokens));
    setSubCompactDraft(String(readyValues.subCompactTokens));
    setSubModeDraft(readyValues.subHandoffModeId);
    setSubThinkingDraft(readyValues.subHandoffThinkingOptionId);
    setArchiveDelayDraft(String(readyValues.archiveDelayMinutes));
  }, [readyValues]);

  const mainModes = useModeOptions(readyValues?.mainHandoffProviderModel ?? "");
  const subModes = useModeOptions(readyValues?.subHandoffProviderModel ?? "");

  const mainModelOptions = useMemo(
    () => [INHERIT_OPTION, ...withCurrent(catalog.options, readyValues?.mainHandoffProviderModel ?? "")],
    [catalog.options, readyValues?.mainHandoffProviderModel],
  );

  const subModelOptions = useMemo(
    () => [INHERIT_OPTION, ...withCurrent(catalog.options, readyValues?.subHandoffProviderModel ?? "")],
    [catalog.options, readyValues?.subHandoffProviderModel],
  );

  const mainModeOptions = useMemo(
    () => [
      { label: "inherit / 沿用原会话或默认", value: "" },
      ...withCurrent(mainModes.options, readyValues?.mainHandoffModeId ?? ""),
    ],
    [mainModes.options, readyValues?.mainHandoffModeId],
  );

  const subModeOptions = useMemo(
    () => [
      { label: "inherit / 沿用原会话或默认", value: "" },
      ...withCurrent(subModes.options, readyValues?.subHandoffModeId ?? ""),
    ],
    [subModes.options, readyValues?.subHandoffModeId],
  );

  const mainThinkingList = useMemo(() => {
    const key = readyValues?.mainHandoffProviderModel ?? "";
    return catalog.thinkingByProviderModel[key] ?? [];
  }, [catalog.thinkingByProviderModel, readyValues?.mainHandoffProviderModel]);

  const subThinkingList = useMemo(() => {
    const key = readyValues?.subHandoffProviderModel ?? "";
    return catalog.thinkingByProviderModel[key] ?? [];
  }, [catalog.thinkingByProviderModel, readyValues?.subHandoffProviderModel]);

  const mainThinkingOptions = useMemo(
    () => [
      { label: "inherit / 沿用原会话或模型默认", value: "" },
      ...withCurrent(mainThinkingList, readyValues?.mainHandoffThinkingOptionId ?? ""),
    ],
    [mainThinkingList, readyValues?.mainHandoffThinkingOptionId],
  );

  const subThinkingOptions = useMemo(
    () => [
      { label: "inherit / 沿用原会话或模型默认", value: "" },
      ...withCurrent(subThinkingList, readyValues?.subHandoffThinkingOptionId ?? ""),
    ],
    [subThinkingList, readyValues?.subHandoffThinkingOptionId],
  );

  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: layout.compact ? 12 : 20, gap: 16 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 13 },
      error: { color: theme.colors.statusDanger, fontSize: 13 },
    }),
    [theme, layout.compact],
  );

  if (settings.status === "loading") {
    return (
      <View style={[styles.screen, { padding: 20 }]}>
        <Text style={styles.muted}>正在加载 Context Handoff 配置...</Text>
      </View>
    );
  }

  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <View style={[styles.screen, { padding: 20, gap: 12 }]}>
        <Text style={styles.error}>{settings.error}</Text>
        <SettingsAction
          label="配置加载失败"
          actionLabel="重新加载"
          onPress={() => {
            void settings.reload();
          }}
        />
      </View>
    );
  }

  const { values, revision, saveError } = settings;

  function applyPatch(patch: Partial<ContextHandoffSettings>, successMessage: string): void {
    void settings
      .save({ ...values, ...patch }, revision)
      .then((ok) => {
        if (ok) {
          toast.show(successMessage, { variant: "success" });
        } else {
          toast.error(saveError ?? "配置保存失败，请重试");
        }
      })
      .catch((caught: unknown) => {
        toast.error(caught instanceof Error ? caught.message : String(caught));
      });
  }

  function saveMainThresholds(): void {
    const handoff = parsePositiveTokens(mainHandoffDraft);
    const compact = parsePositiveTokens(mainCompactDraft);
    if (handoff === null || compact === null) {
      toast.error("请输入 10,000 到 10,000,000 之间的整数 token 阈值");
      return;
    }
    if (compact < handoff) {
      toast.show("提示：压缩兜底阈值小于 Handoff 阈值", { variant: "warning" });
    }
    applyPatch(
      {
        mainHandoffTokens: handoff,
        mainCompactTokens: compact,
        ...(mainModes.options.length === 0 ? { mainHandoffModeId: mainModeDraft.trim() } : {}),
        ...(mainThinkingList.length === 0 ? { mainHandoffThinkingOptionId: mainThinkingDraft.trim() } : {}),
      },
      "主 Agent 配置已保存",
    );
  }

  function saveSubThresholds(): void {
    const handoff = parsePositiveTokens(subHandoffDraft);
    const compact = parsePositiveTokens(subCompactDraft);
    if (handoff === null || compact === null) {
      toast.error("请输入 10,000 到 10,000,000 之间的整数 token 阈值");
      return;
    }
    if (compact < handoff) {
      toast.show("提示：压缩兜底阈值小于 Handoff 阈值", { variant: "warning" });
    }
    applyPatch(
      {
        subHandoffTokens: handoff,
        subCompactTokens: compact,
        ...(subModes.options.length === 0 ? { subHandoffModeId: subModeDraft.trim() } : {}),
        ...(subThinkingList.length === 0 ? { subHandoffThinkingOptionId: subThinkingDraft.trim() } : {}),
      },
      "子 Agent 配置已保存",
    );
  }

  function saveArchiveDelay(): void {
    const minutes = parseArchiveDelayMinutes(archiveDelayDraft);
    if (minutes === null) {
      toast.error("请输入大于等于 -1 的整数分钟数（0=立即归档，-1=永不自动归档）");
      return;
    }
    applyPatch({ archiveDelayMinutes: minutes }, "已保存延迟归档配置");
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} automaticallyAdjustKeyboardInsets>
      <SettingsSection
        title="全局开关 (General)"
        info={
          <Text style={styles.muted}>
            在每次正常回合结束后检测上下文 token 用量，自动执行 Handoff 交接并按需触发 /compact 压缩兜底。
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSwitch
            label="启用 Context Handoff"
            hint="关闭后停止自动 Handoff 与 /compact 兜底，已有设置和历史交接文件保留。"
            value={values.enabled}
            onValueChange={(enabled) => applyPatch({ enabled }, enabled ? "已启用 Context Handoff" : "已暂停 Context Handoff")}
          />
          <SettingsInput
            key={`archive-delay-${values.archiveDelayMinutes}`}
            label="旧会话延迟归档分钟数 (Archive Delay Minutes)"
            hint="默认 30（接力会话完成首轮后开始计时）；0 表示立即归档，-1 表示永不自动归档。仅在对应归档开关开启时生效。"
            initialValue={String(values.archiveDelayMinutes)}
            placeholder="30"
            onChangeText={setArchiveDelayDraft}
          />
          <SettingsAction
            label="保存延迟归档分钟数"
            actionLabel="保存延迟归档设置"
            onPress={saveArchiveDelay}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="主 Agent Handoff 与压缩兜底"
        info={
          // 在主 Agent 阈值区展示环境变量优先级说明（纯 RN 组件，零 Node 依赖）；业务背景：避免用户误解设置页值被环境变量覆盖；影响范围：设置页主 Agent 说明文案。
          <View style={{ gap: 4 }}>
            <Text style={styles.muted}>
              达到 Handoff 阈值时在同一工作区创建独立顶层主会话并追加时间线链接；旧会话未归档且达到压缩阈值时自动发送 /compact。
            </Text>
            {/* 显式说明 AGENT_CTX_* 环境变量与 context-thresholds.env 的运行时最高优先级；影响范围：主 Agent 阈值区提示。 */}
            <Text style={styles.muted}>
              提示：若已配置 AGENT_CTX_* 环境变量或 ~/.agents/env/context-thresholds.env，运行时以环境变量优先。
            </Text>
          </View>
        }
      >
        <SettingsCard>
          <SettingsInput
            key={`main-handoff-${values.mainHandoffTokens}`}
            label="主 Agent Handoff 阈值 (tokens)"
            hint="默认 300000；达到后自动提取上下文落盘并创建新主会话。"
            initialValue={String(values.mainHandoffTokens)}
            placeholder="300000"
            onChangeText={setMainHandoffDraft}
          />
          <SettingsInput
            key={`main-compact-${values.mainCompactTokens}`}
            label="主 Agent /compact 兜底阈值 (tokens)"
            hint="默认 350000；旧主会话未归档且支持 /compact 时触发。"
            initialValue={String(values.mainCompactTokens)}
            placeholder="350000"
            onChangeText={setMainCompactDraft}
          />
          <OptionPicker
            label="目标模型 (provider/model)"
            title="选择主 Agent Handoff 目标模型"
            hint="选 inherit 表示沿用原主会话的 provider 与 model。"
            value={values.mainHandoffProviderModel}
            options={mainModelOptions}
            searchPlaceholder={catalog.loading ? "正在加载可用模型..." : "搜索 provider 或模型"}
            onSelect={(selected) =>
              applyPatch(
                {
                  mainHandoffProviderModel: selected,
                  mainHandoffModeId: "",
                  mainHandoffThinkingOptionId: "",
                },
                "已更新主 Agent 目标模型",
              )
            }
            theme={theme}
            compact={layout.compact}
          />
          {mainModes.options.length > 0 ? (
            <OptionPicker
              label="目标权限模式 (modeId)"
              title="选择主 Agent 目标权限模式"
              hint="切换 provider 时建议选定目标支持的 modeId，留空则自动兼容或用默认值。"
              value={values.mainHandoffModeId}
              options={mainModeOptions}
              onSelect={(selected) => applyPatch({ mainHandoffModeId: selected }, "已更新主 Agent 目标模式")}
              theme={theme}
              compact={layout.compact}
            />
          ) : (
            <SettingsInput
              key={`main-mode-${values.mainHandoffModeId}`}
              label="目标权限模式 (modeId)"
              hint="留空表示沿用原会话模式（跨 provider 时自动用目标默认模式）。"
              initialValue={values.mainHandoffModeId}
              placeholder="留空表示沿用/默认"
              onChangeText={setMainModeDraft}
            />
          )}
          {mainThinkingList.length > 0 ? (
            <OptionPicker
              label="目标思考强度 (thinkingOptionId)"
              title="选择主 Agent 目标思考强度"
              hint="仅列出当前所选模型支持的思考强度选项。"
              value={values.mainHandoffThinkingOptionId}
              options={mainThinkingOptions}
              onSelect={(selected) =>
                applyPatch({ mainHandoffThinkingOptionId: selected }, "已更新主 Agent 思考强度")
              }
              theme={theme}
              compact={layout.compact}
            />
          ) : (
            <SettingsInput
              key={`main-thinking-${values.mainHandoffThinkingOptionId}`}
              label="目标思考强度 (thinkingOptionId)"
              hint="留空表示沿用原会话或模型默认；创建不兼容时会自动降级重试。"
              initialValue={values.mainHandoffThinkingOptionId}
              placeholder="留空表示沿用/默认"
              onChangeText={setMainThinkingDraft}
            />
          )}
          <SettingsSwitch
            label="Handoff 后归档旧主会话"
            hint="默认关闭，保留旧主会话以便查看历史或继续作为兜底上下文。"
            value={values.archiveOldMainOnHandoff}
            onValueChange={(archiveOldMainOnHandoff) =>
              applyPatch({ archiveOldMainOnHandoff }, "已更新旧主会话归档策略")
            }
          />
          <SettingsAction
            label="保存主 Agent 阈值与文本项"
            actionLabel="保存主 Agent 设置"
            onPress={saveMainThresholds}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="子 Agent Handoff 与压缩兜底"
        info={
          // 在子 Agent 阈值区同步展示环境变量优先级说明（纯 RN 组件，零 Node 依赖）；业务背景：统一主/子设置区口径提示；影响范围：设置页子 Agent 说明文案。
          <View style={{ gap: 4 }}>
            <Text style={styles.muted}>
              达到阈值时以相同父 Agent ID 嵌套创建接力子 Agent，通知父 Agent 跟进新 ID，并默认归档旧子会话。
            </Text>
            {/* 显式说明 AGENT_CTX_* 环境变量与 context-thresholds.env 的运行时最高优先级；影响范围：子 Agent 阈值区提示。 */}
            <Text style={styles.muted}>
              提示：若已配置 AGENT_CTX_* 环境变量或 ~/.agents/env/context-thresholds.env，运行时以环境变量优先。
            </Text>
          </View>
        }
      >
        <SettingsCard>
          <SettingsInput
            key={`sub-handoff-${values.subHandoffTokens}`}
            label="子 Agent Handoff 阈值 (tokens)"
            hint="默认 250000；达到后自动创建同父接力子会话并通知父 Agent。"
            initialValue={String(values.subHandoffTokens)}
            placeholder="250000"
            onChangeText={setSubHandoffDraft}
          />
          <SettingsInput
            key={`sub-compact-${values.subCompactTokens}`}
            label="子 Agent /compact 兜底阈值 (tokens)"
            hint="默认 300000；当未归档旧子会话或跳过 Handoff 时触发。"
            initialValue={String(values.subCompactTokens)}
            placeholder="300000"
            onChangeText={setSubCompactDraft}
          />
          <OptionPicker
            label="目标模型 (provider/model)"
            title="选择子 Agent Handoff 目标模型"
            hint="选 inherit 表示沿用原分子 Agent 的 provider 与 model。"
            value={values.subHandoffProviderModel}
            options={subModelOptions}
            searchPlaceholder={catalog.loading ? "正在加载可用模型..." : "搜索 provider 或模型"}
            onSelect={(selected) =>
              applyPatch(
                {
                  subHandoffProviderModel: selected,
                  subHandoffModeId: "",
                  subHandoffThinkingOptionId: "",
                },
                "已更新子 Agent 目标模型",
              )
            }
            theme={theme}
            compact={layout.compact}
          />
          {subModes.options.length > 0 ? (
            <OptionPicker
              label="目标权限模式 (modeId)"
              title="选择子 Agent 目标权限模式"
              hint="切换 provider 时建议选定目标支持的 modeId，留空则自动兼容或用默认值。"
              value={values.subHandoffModeId}
              options={subModeOptions}
              onSelect={(selected) => applyPatch({ subHandoffModeId: selected }, "已更新子 Agent 目标模式")}
              theme={theme}
              compact={layout.compact}
            />
          ) : (
            <SettingsInput
              key={`sub-mode-${values.subHandoffModeId}`}
              label="目标权限模式 (modeId)"
              hint="留空表示沿用原会话模式（跨 provider 时自动用目标默认模式）。"
              initialValue={values.subHandoffModeId}
              placeholder="留空表示沿用/默认"
              onChangeText={setSubModeDraft}
            />
          )}
          {subThinkingList.length > 0 ? (
            <OptionPicker
              label="目标思考强度 (thinkingOptionId)"
              title="选择子 Agent 目标思考强度"
              hint="仅列出当前所选模型支持的思考强度选项。"
              value={values.subHandoffThinkingOptionId}
              options={subThinkingOptions}
              onSelect={(selected) =>
                applyPatch({ subHandoffThinkingOptionId: selected }, "已更新子 Agent 思考强度")
              }
              theme={theme}
              compact={layout.compact}
            />
          ) : (
            <SettingsInput
              key={`sub-thinking-${values.subHandoffThinkingOptionId}`}
              label="目标思考强度 (thinkingOptionId)"
              hint="留空表示沿用原会话或模型默认；创建不兼容时会自动降级重试。"
              initialValue={values.subHandoffThinkingOptionId}
              placeholder="留空表示沿用/默认"
              onChangeText={setSubThinkingDraft}
            />
          )}
          <SettingsSwitch
            label="Handoff 后归档旧子会话"
            hint="默认开启，防止父 Agent 误向旧子 Agent 继续派发后续消息。"
            value={values.archiveOldSubagentOnHandoff}
            onValueChange={(archiveOldSubagentOnHandoff) =>
              applyPatch({ archiveOldSubagentOnHandoff }, "已更新旧子会话归档策略")
            }
          />
          <SettingsAction
            label="保存子 Agent 阈值与文本项"
            actionLabel="保存子 Agent 设置"
            onPress={saveSubThresholds}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
