import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态与副作用钩子
import { StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础布局组件
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client"; // 引入 Paseo Settings 与 RPC 钩子
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  useToast,
} from "@getpaseo/plugin/client/ui"; // 引入宿主标准 Settings UI 控件（内建宿主 TextInput 与键盘定位）
import { DEFAULT_GATEWAY_PORT, MAX_SNAPSHOT_RETENTION, MIN_SNAPSHOT_RETENTION } from "../../shared/constants"; // 引入默认端口与快照保留范围常量
import { runtimeRestartRpc } from "../../shared/rpc"; // 引入重启本地数据面 RPC 契约
import {
  DEFAULT_CONTROL_CENTER_SETTINGS,
  type SyncPolicy,
  controlCenterSettings,
} from "../../shared/settings"; // 引入 Settings 契约与类型
import { CopyableBadge, StatusPill } from "./primitives"; // 引入 T01 公共无重描边状态胶囊与一键复制徽标
import { formatGatewayBodyLimitInput, validateSettingsFormDraft } from "./settings-helpers"; // 引入 4 字段校验与网关最大请求体格式化纯函数
import { shellStyles } from "./styles"; // 引入公共壳层样式
import { derivePccTheme } from "./theme-derive"; // 引入亮/暗柔和派生色引擎
import { PCC_RADIUS, PCC_SPACING } from "./tokens"; // 引入全局设计 Token（零硬编码静态 hex）

// 改动原因：T04 + P2-B 升级 SettingsScreen：补齐 maxGatewayBodyBytes（64KB–64MB，默认 16MB）配置项与保存保真，修复保存旧 3 字段时静默重置 maxGatewayBodyBytes 的问题，完整保留全部 testID 与校验错误聚焦定位；影响范围：client/shell/SettingsScreen.tsx

const SYNC_POLICY_OPTIONS: readonly { label: string; value: SyncPolicy }[] = [ // 同步策略下拉选项
  { label: "手动确认同步（默认）", value: "manual" }, // 手动同步模式
  { label: "Token 轮换后提示同步", value: "auto_after_rotate" }, // 轮换后提示同步模式
];

const settingsStyles = StyleSheet.create({ // 设置页局部样式（全量复用 tokens.ts）
  bindHostRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  errorSummaryBanner: {
    marginHorizontal: PCC_SPACING.md,
    marginVertical: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.control,
    borderLeftWidth: 3,
    padding: 10,
  },
});

export function SettingsScreen({ theme }: PluginSurfaceProps) { // Paseo Settings 页注册组件
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 派生亮/暗柔和色板
  const settings = useSettings(controlCenterSettings); // 绑定宿主持久化三字段设置
  const restartRuntime = useRpc(runtimeRestartRpc); // 绑定端口保存后重启数据面 RPC
  const toast = useToast(); // 绑定宿主提示吐司

  const portInputRef = useRef<SettingsInputHandle>(null); // 端口输入框句柄（校验失败时自动定位焦点）
  const retentionInputRef = useRef<SettingsInputHandle>(null); // 快照保留数输入框句柄（校验失败时自动定位焦点）
  const bodyLimitInputRef = useRef<SettingsInputHandle>(null); // 网关最大请求体输入框句柄（校验失败时自动定位焦点）

  const [portDraft, setPortDraft] = useState(String(DEFAULT_CONTROL_CENTER_SETTINGS.port)); // 端口草稿文本
  const [retentionDraft, setRetentionDraft] = useState(String(DEFAULT_CONTROL_CENTER_SETTINGS.snapshotRetention)); // 快照保留数草稿文本
  const [syncPolicyDraft, setSyncPolicyDraft] = useState<SyncPolicy>(DEFAULT_CONTROL_CENTER_SETTINGS.syncPolicy); // 同步策略草稿
  const [bodyLimitDraft, setBodyLimitDraft] = useState(
    formatGatewayBodyLimitInput(DEFAULT_CONTROL_CENTER_SETTINGS.maxGatewayBodyBytes),
  ); // 网关最大请求体草稿文本（MB/KB/B）
  const [portError, setPortError] = useState<string | null>(null); // 端口字段校验错误
  const [retentionError, setRetentionError] = useState<string | null>(null); // 快照保留数字段校验错误
  const [bodyLimitError, setBodyLimitError] = useState<string | null>(null); // 网关最大请求体字段校验错误
  const [summaryError, setSummaryError] = useState<string | null>(null); // 表单错误摘要（无障碍定位）
  const [saving, setSaving] = useState(false); // 保存中状态标记

  const readyRevision = settings.status === "ready" ? settings.revision : ""; // 监听宿主设置修订号变化

  useEffect(() => { // 仅当宿主持久化 revision 变化时同步远端值，绝不覆盖用户未提交的合法草稿
    if (settings.status !== "ready") return; // 未就绪时跳过
    const nextPort = String(settings.values.port); // 读取持久化端口
    const nextRetention = String(settings.values.snapshotRetention); // 读取持久化快照保留数
    const nextBodyLimit = formatGatewayBodyLimitInput(
      settings.values.maxGatewayBodyBytes ?? DEFAULT_CONTROL_CENTER_SETTINGS.maxGatewayBodyBytes,
    ); // 读取持久化网关最大请求体并格式化回显
    setPortDraft(nextPort); // 同步端口草稿
    setRetentionDraft(nextRetention); // 同步保留数草稿
    setSyncPolicyDraft(settings.values.syncPolicy); // 同步策略草稿
    setBodyLimitDraft(nextBodyLimit); // 同步最大请求体草稿
    portInputRef.current?.replaceText(nextPort); // 同步原生输入框内容
    retentionInputRef.current?.replaceText(nextRetention); // 同步原生输入框内容
    bodyLimitInputRef.current?.replaceText(nextBodyLimit); // 同步原生输入框内容
    setPortError(null); // 清理旧错误
    setRetentionError(null); // 清理旧错误
    setBodyLimitError(null); // 清理旧错误
    setSummaryError(null); // 清理旧摘要
  }, [readyRevision]);

  const handleSave = useCallback(async () => { // 校验并持久化全量 4 字段设置（完整提交 maxGatewayBodyBytes）；失败时聚焦首个非法字段且保留所有合法输入
    if (settings.status !== "ready" || saving) return; // 未就绪或保存中忽略重复点击

    const result = validateSettingsFormDraft({
      portDraft,
      retentionDraft,
      syncPolicyDraft,
      bodyLimitDraft,
    });

    if (!result.ok) { // 存在任意字段校验错误时阻断提交并聚焦首个非法字段
      setPortError(result.portError);
      setRetentionError(result.retentionError);
      setBodyLimitError(result.bodyLimitError);
      setSummaryError(result.summaryError);
      if (result.firstInvalidField === "port") {
        portInputRef.current?.focus();
      } else if (result.firstInvalidField === "retention") {
        retentionInputRef.current?.focus();
      } else {
        bodyLimitInputRef.current?.focus();
      }
      return; // 完整保留所有用户已输入的非敏感合法字段值
    }

    setPortError(null);
    setRetentionError(null);
    setBodyLimitError(null);
    setSaving(true); // 锁定提交状态
    setSummaryError(null); // 清空错误摘要
    try {
      const ok = await settings.save(result.value, settings.revision); // 完整持久化 4 字段至 Paseo Host Settings（保留 maxGatewayBodyBytes）
      if (!ok) { // 宿主保存失败
        const msg = settings.saveError ?? "保存设置失败，请重试"; // 取宿主错误信息
        setSummaryError(msg); // 展示摘要
        toast.error(msg); // 弹出吐司提示
        return;
      }
      if (result.normalizedPortDisplay !== null) { // 仅当用户主动清空时同步回显默认 3460
        setPortDraft(result.normalizedPortDisplay); // 更新端口草稿
        portInputRef.current?.replaceText(result.normalizedPortDisplay); // 回显 3460
      }
      if (result.normalizedBodyLimitDisplay !== null) { // 仅当用户主动清空时同步回显默认 16MB
        setBodyLimitDraft(result.normalizedBodyLimitDisplay);
        bodyLimitInputRef.current?.replaceText(result.normalizedBodyLimitDisplay);
      }
      const runtimeAfter = await restartRuntime({ port: result.value.port }); // 立即在最新端口重启 127.0.0.1 数据面
      if (runtimeAfter.ready) { // 新端口监听成功
        toast.show(
          `已保存设置并监听 127.0.0.1:${runtimeAfter.activePort}（请求体上限 ${formatGatewayBodyLimitInput(result.value.maxGatewayBodyBytes)}）`,
          { variant: "success" },
        ); // 成功提示
      } else { // 新端口冲突或受阻
        const conflictMsg = runtimeAfter.errorMessage ?? `端口 ${result.value.port} 启动受阻`; // 读取脱敏错误信息
        setSummaryError(conflictMsg); // 展示运行态冲突摘要
        toast.error(conflictMsg); // 弹出错误提示
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存或重启本地数据面失败"; // 提取异常文本
      setSummaryError(msg); // 展示错误摘要
      toast.error(msg); // 弹出提示
    } finally {
      setSaving(false); // 释放保存中状态
    }
  }, [bodyLimitDraft, portDraft, restartRuntime, retentionDraft, saving, settings, syncPolicyDraft, toast]);

  return (
    <ScrollView
      testID="pcc-settings-screen"
      style={[shellStyles.root, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={shellStyles.scrollContent}
    >
      <SettingsSection
        title="Paseo Control Center 基础设置"
        testID="pcc-settings-section"
        trailing={
          <StatusPill
            theme={theme}
            label={saving ? "保存中..." : settings.status === "ready" ? "配置已就绪" : "加载中..."}
            tone={saving ? "accent" : settings.status === "ready" ? "success" : "muted"}
          />
        }
      >
        <SettingsCard testID="pcc-settings-card">
          <SettingsRow
            label="绑定地址"
            hint="安全约束：数据面固定仅绑定本机回环 127.0.0.1，不允许暴露到局域网或 0.0.0.0。"
            testID="pcc-settings-bindhost-readonly"
          >
            <View style={settingsStyles.bindHostRow}>
              <CopyableBadge
                theme={theme}
                testID="pcc-settings-bindhost-copy"
                text="127.0.0.1"
                copyValue="127.0.0.1"
                toastMessage="已复制绑定地址 127.0.0.1"
              />
              <StatusPill theme={theme} label="固定只读" tone="muted" showDot={false} />
            </View>
          </SettingsRow>

          <SettingsInput
            ref={portInputRef}
            testID="pcc-settings-port-input"
            label="本地数据面端口（port）"
            hint={`合法范围 1024–65535 整数；清空后保存将自动恢复默认 ${DEFAULT_GATEWAY_PORT}（避让 Magpie 3425）。`}
            initialValue={portDraft}
            placeholder={String(DEFAULT_GATEWAY_PORT)}
            error={portError}
            onChangeText={(text) => {
              setPortDraft(text); // 更新端口草稿
              if (portError) setPortError(null); // 用户修改后清除行级错误
            }}
          />

          <SettingsInput
            ref={retentionInputRef}
            testID="pcc-settings-retention-input"
            label="快照保留上限（snapshotRetention）"
            hint={`单受管目标保留的不可变 Takeover Snapshot 数量（${MIN_SNAPSHOT_RETENTION}–${MAX_SNAPSHOT_RETENTION}）。`}
            initialValue={retentionDraft}
            placeholder={String(DEFAULT_CONTROL_CENTER_SETTINGS.snapshotRetention)}
            error={retentionError}
            onChangeText={(text) => {
              setRetentionDraft(text); // 更新保留数草稿
              if (retentionError) setRetentionError(null); // 用户修改后清除行级错误
            }}
          />

          <SettingsSelect
            testID="pcc-settings-sync-policy"
            label="配置同步策略（syncPolicy）"
            hint="轮换本地网关 Token 后是否立即提示同步已接管目标配置。"
            value={syncPolicyDraft}
            options={SYNC_POLICY_OPTIONS}
            onValueChange={(nextPolicy) => setSyncPolicyDraft(nextPolicy)}
          />

          <SettingsInput
            ref={bodyLimitInputRef}
            testID="pcc-settings-body-limit-input"
            label="网关最大请求体（MB / KB）"
            hint="限制经本地网关转发的单次请求体上限（范围 64KB–64MB，支持如 16MB、512KB 或纯数字按 MB 计算；留空自动恢复默认 16MB）。"
            initialValue={bodyLimitDraft}
            placeholder={formatGatewayBodyLimitInput(DEFAULT_CONTROL_CENTER_SETTINGS.maxGatewayBodyBytes)}
            error={bodyLimitError}
            onChangeText={(text) => {
              setBodyLimitDraft(text); // 更新网关最大请求体草稿
              if (bodyLimitError) setBodyLimitError(null); // 用户修改后清除行级错误
            }}
          />

          {summaryError && (
            <View
              testID="pcc-settings-error-summary"
              accessibilityRole="alert"
              style={[
                settingsStyles.errorSummaryBanner,
                {
                  borderLeftColor: theme.colors.statusDanger,
                  backgroundColor: derived.tintDanger,
                },
              ]}
            >
              <Text style={[shellStyles.errorText, { color: theme.colors.statusDanger }]}>{summaryError}</Text>
            </View>
          )}

          <SettingsAction
            testID="pcc-settings-save-btn"
            label="保存并应用配置"
            hint="保存基础与网关请求体设置并尝试在新端口重新绑定 127.0.0.1 数据面。"
            actionLabel={saving ? "保存中..." : "保存设置"}
            disabled={saving || settings.status !== "ready"}
            onPress={() => {
              void handleSave(); // 触发校验、保存与重启
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
