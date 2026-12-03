import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import {
  GROK_DEFAULT_SUMMARY_MODEL,
  PI_DEFAULT_SUMMARY_MODEL,
  resolveEffectiveSummaryModel,
  sessionDockSettings,
  sessionDockSettingsSchema,
} from "../shared/settings";

const RUNNER_OPTIONS: readonly { label: string; value: "pi" | "grok" }[] = [
  { label: "pi（默认小模型）", value: "pi" },
  { label: "grok（CLI 隔离摘要）", value: "grok" },
];

const MAX_PER_TURN_OPTIONS: readonly { label: string; value: "1" | "2" }[] = [
  { label: "1 次/回合", value: "1" },
  { label: "2 次/回合（安全上限）", value: "2" },
];

function validateIntInRange(raw: string, min: number, max: number, label: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return `请输入${label}`;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < min || num > max) {
    return `${label}需为 ${min}–${max} 之间的整数`;
  }
  return null;
}

/**
 * Session Dock 插件设置页（宿主作用域 `host`）：
 * 1) 管理进度摘要开关、Runner 联动默认模型、自定义模型与刷新间隔（60–900s）；
 * 2) 管理自动 Steer 开关（默认关）、冷却时间（300–3600s）、单回合上限（1–2 次）及风险提示；
 * 3) 提供输入校验、保存与重置默认操作。
 */
export function SessionDockSettingsScreen(_props: PluginSurfaceProps) {
  const settings = useSettings(sessionDockSettings);
  const toast = useToast();

  const modelInputRef = useRef<SettingsInputHandle>(null);
  const intervalInputRef = useRef<SettingsInputHandle>(null);
  const cooldownInputRef = useRef<SettingsInputHandle>(null);

  const [summaryEnabled, setSummaryEnabled] = useState(true);
  const [summaryRunner, setSummaryRunner] = useState<"pi" | "grok">("pi");
  const [summaryModel, setSummaryModel] = useState(PI_DEFAULT_SUMMARY_MODEL);
  const [summaryIntervalText, setSummaryIntervalText] = useState("180");
  const [autoSteerEnabled, setAutoSteerEnabled] = useState(false);
  const [autoSteerCooldownText, setAutoSteerCooldownText] = useState("300");
  const [autoSteerMaxPerTurnText, setAutoSteerMaxPerTurnText] = useState<"1" | "2">("2");

  const readyRevision = settings.status === "ready" ? settings.revision : null;
  const readyValues = settings.status === "ready" ? settings.values : null;

  // 原因：仅当远端已就绪配置的 revision 变更时同步表单草稿与受控输入框文本；业务背景：避免用户编辑中被覆盖，同时保证 reset/保存后回显一致；影响范围：Settings 表单同步。
  useEffect(() => {
    if (!readyValues || !readyRevision) return;
    // 原因：命中已下线历史默认模型时在表单回显阶段规范化为空，引导走自动探测/全局默认；业务背景：平滑迁移旧 settings；影响范围：SessionDockSettingsScreen。
    const normalizedModel = resolveEffectiveSummaryModel(
      readyValues.summaryRunner,
      readyValues.summaryModel,
    );
    setSummaryEnabled(readyValues.summaryEnabled);
    setSummaryRunner(readyValues.summaryRunner);
    setSummaryModel(normalizedModel);
    setSummaryIntervalText(String(readyValues.summaryIntervalSec));
    setAutoSteerEnabled(readyValues.autoSteerEnabled);
    setAutoSteerCooldownText(String(readyValues.autoSteerCooldownSec));
    setAutoSteerMaxPerTurnText(readyValues.autoSteerMaxPerTurn === 1 ? "1" : "2");
    modelInputRef.current?.replaceText(normalizedModel);
    intervalInputRef.current?.replaceText(String(readyValues.summaryIntervalSec));
    cooldownInputRef.current?.replaceText(String(readyValues.autoSteerCooldownSec));
  }, [readyRevision, readyValues]);

  if (settings.status === "loading") {
    return <Loading />;
  }

  if (settings.status === "error") {
    return (
      <ScrollView>
        <SettingsSection title="Session Dock 设置">
          <SettingsCard>
            <SettingsRow label="读取设置失败" error={settings.error} />
            <SettingsAction
              label="重新加载"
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
      <ScrollView>
        <SettingsSection title="Session Dock 设置">
          <SettingsCard>
            <SettingsRow
              label="当前设置文件校验异常"
              hint="可点击恢复默认值重置为安全默认配置"
              error={settings.error}
            />
            <SettingsAction
              label="恢复默认配置"
              actionLabel={settings.saving ? "重置中..." : "重置默认"}
              disabled={settings.saving}
              onPress={() => {
                void settings.reset().then((ok) => {
                  if (ok) toast.show("已重置为默认设置", { variant: "success" });
                  else toast.error("重置设置失败");
                });
              }}
            />
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    );
  }

  const intervalError = validateIntInRange(summaryIntervalText, 60, 900, "刷新间隔");
  const cooldownError = validateIntInRange(autoSteerCooldownText, 300, 3600, "冷却时间");
  const runnerDefaultHint =
    summaryRunner === "grok"
      ? GROK_DEFAULT_SUMMARY_MODEL
      : "自动探测轻量模型（如 pcc/group/simple）或使用 pi 全局默认";
  const runnerModelPlaceholder =
    summaryRunner === "grok"
      ? GROK_DEFAULT_SUMMARY_MODEL
      : "留空自动探测轻量模型或跟随 pi 全局默认";

  const handleRunnerChange = (nextRunner: "pi" | "grok") => {
    setSummaryRunner(nextRunner);
    // 原因：仅在当前模型为空或停留在另一 Runner 默认值时自动联动切换对应默认模型；业务背景：DEC-SD001-05；影响范围：summaryModel。
    const nextModel = resolveEffectiveSummaryModel(nextRunner, summaryModel);
    if (nextModel !== summaryModel) {
      setSummaryModel(nextModel);
      modelInputRef.current?.replaceText(nextModel);
    }
  };

  const handleSave = async () => {
    if (intervalError || cooldownError) {
      toast.error(intervalError ?? cooldownError ?? "请检查参数输入范围");
      return;
    }
    const candidate = {
      summaryEnabled,
      summaryRunner,
      summaryModel: resolveEffectiveSummaryModel(summaryRunner, summaryModel),
      summaryIntervalSec: Number(summaryIntervalText.trim()),
      autoSteerEnabled,
      autoSteerCooldownSec: Number(autoSteerCooldownText.trim()),
      autoSteerMaxPerTurn: autoSteerMaxPerTurnText === "1" ? 1 : 2,
    };
    const parsed = sessionDockSettingsSchema.safeParse(candidate);
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? "设置参数校验失败");
      return;
    }
    const ok = await settings.save(parsed.data, settings.revision);
    if (ok) {
      toast.show("Session Dock 设置已保存", { variant: "success" });
    } else {
      toast.error(settings.saveError ?? "保存设置失败");
    }
  };

  const handleReset = async () => {
    const ok = await settings.reset();
    if (ok) {
      toast.show("已恢复默认设置", { variant: "success" });
    } else {
      toast.error(settings.saveError ?? "恢复默认设置失败");
    }
  };

  return (
    <ScrollView>
      <SettingsSection title="进度摘要与模型">
        <SettingsCard>
          <SettingsSwitch
            label="启用后台进度摘要"
            hint="默认开启；周期性生成目标/已完成/进行中/阻塞四态摘要与评审发现"
            value={summaryEnabled}
            onValueChange={setSummaryEnabled}
            disabled={settings.saving}
          />
          <SettingsSelect
            label="摘要执行器 (Runner)"
            hint="切换 Runner 时若当前模型为空或为另一 Runner 默认值将自动联动"
            value={summaryRunner}
            options={RUNNER_OPTIONS}
            onValueChange={handleRunnerChange}
            disabled={settings.saving}
          />
          <SettingsInput
            ref={modelInputRef}
            label="自定义摘要模型"
            hint={`留空将使用 ${summaryRunner} 默认策略 (${runnerDefaultHint})`}
            initialValue={summaryModel}
            onChangeText={setSummaryModel}
            placeholder={runnerModelPlaceholder}
            disabled={settings.saving}
          />
          <SettingsInput
            ref={intervalInputRef}
            label="摘要刷新间隔（秒）"
            hint="允许范围：60–900 秒（默认 180 秒）"
            error={intervalError}
            initialValue={summaryIntervalText}
            onChangeText={setSummaryIntervalText}
            placeholder="180"
            disabled={settings.saving}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="自动纠偏 (Auto-Steer)">
        <SettingsCard>
          <SettingsSwitch
            label="启用自动纠偏 (Auto-Steer)"
            hint="风险提示：默认关闭。开启后，仅对合格顶层主会话当前活跃回合命中高置信原地打转时自动发送固定纠偏提示；可能介入运行中上下文，请先在隔离/测试会话验证后开启。"
            value={autoSteerEnabled}
            onValueChange={setAutoSteerEnabled}
            disabled={settings.saving}
          />
          <SettingsInput
            ref={cooldownInputRef}
            label="自动纠偏冷却时间（秒）"
            hint="安全锁定下限 300 秒，上限 3600 秒（默认 300 秒）"
            error={cooldownError}
            initialValue={autoSteerCooldownText}
            onChangeText={setAutoSteerCooldownText}
            placeholder="300"
            disabled={settings.saving}
          />
          <SettingsSelect
            label="单回合自动纠偏上限"
            hint="安全锁定每回合最多 2 次，防止无限纠偏循环"
            value={autoSteerMaxPerTurnText}
            options={MAX_PER_TURN_OPTIONS}
            onValueChange={(value) => setAutoSteerMaxPerTurnText(value === "1" ? "1" : "2")}
            disabled={settings.saving}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="保存与维护">
        <SettingsCard>
          {settings.saveError ? (
            <SettingsRow label="最近保存错误" error={settings.saveError} />
          ) : null}
          <SettingsAction
            label="保存当前配置"
            hint="修改将立即生效并持久化至宿主配置"
            actionLabel={settings.saving ? "保存中..." : "保存设置"}
            disabled={settings.saving || Boolean(intervalError) || Boolean(cooldownError)}
            onPress={() => {
              void handleSave();
            }}
          />
          <SettingsAction
            label="恢复默认设置"
            hint="将全部选项还原为安全默认值（关闭自动 Steer）"
            actionLabel="重置默认"
            disabled={settings.saving}
            onPress={() => {
              void handleReset();
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
