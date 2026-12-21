import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 RN 布局与文本原语（严禁裸导 TextInput）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { Icon, TextInput } from "@getpaseo/plugin/client/ui"; // 严格使用宿主图标与 TextInput
import { IconActionButton, StatusPill } from "../../shell/primitives"; // 引入 T01 公共无重描边 UI 原语
import type { DerivedPccTheme } from "../../shell/theme-derive"; // 引入派生色板类型（零静态 hex）
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入全局设计 Token
import { getMcpServerDisplayStatusBadge, isMcpServerIssue } from "./mcp-tab-helpers"; // 引入展示状态徽标与异常判定纯函数
import type { McpServerItemView } from "./mcp-tab-state"; // 引入上游脱敏视图类型
import { canTestMcpServer } from "./mcp-tool-tester-helpers"; // 引入 MCP 服务试调资格判定纯函数

// 改动原因：P2b 从 McpTab 拆出独立上游服务卡片组件 McpUpstreamCard 并新增「编辑」按钮（pcc-mcp-edit-btn-<serverId>），100% 保留全部既有 E2E testID 与文本契约；影响范围：client/tabs/mcp/

export interface McpCredentialDraftState { // 行内补配缺失凭据草稿
  readonly serverId: string;
  readonly values: Record<string, string>;
}

export interface McpUpstreamCardProps { // 单张上游 MCP 服务卡片属性契约
  readonly theme: PluginTheme;
  readonly derived: DerivedPccTheme;
  readonly server: McpServerItemView;
  readonly isRestarting: boolean;
  readonly credentialDraft: McpCredentialDraftState | null;
  readonly savingCredentials: boolean;
  readonly onToggleEnabled: (server: McpServerItemView) => void;
  readonly onTestTools: (server: McpServerItemView) => void;
  readonly onEdit: (server: McpServerItemView) => void;
  readonly onRestart: (serverId: string) => void;
  readonly onRequestDelete: (server: McpServerItemView) => void;
  readonly onToggleCredentialDraft: (server: McpServerItemView) => void;
  readonly onChangeCredentialValue: (serverId: string, fieldKey: string, value: string) => void;
  readonly onSaveCredentials: (server: McpServerItemView) => void;
}

export function McpUpstreamCard({
  theme,
  derived,
  server,
  isRestarting,
  credentialDraft,
  savingCredentials,
  onToggleEnabled,
  onTestTools,
  onEdit,
  onRestart,
  onRequestDelete,
  onToggleCredentialDraft,
  onChangeCredentialValue,
  onSaveCredentials,
}: McpUpstreamCardProps) {
  const statusMeta = getMcpServerDisplayStatusBadge(server);
  const isFaulty = isMcpServerIssue(server);
  const isWarnPinned = !isFaulty && (Boolean(server.needsCredentials) || server.dependsOnMagpie);
  const leftBarColor = isFaulty
    ? theme.colors.statusDanger
    : isWarnPinned
      ? theme.colors.statusWarning
      : null;
  const toggleDisabled = !server.enabled && Boolean(server.needsCredentials);
  const testEligibility = canTestMcpServer(server);
  const isEditingCreds = credentialDraft?.serverId === server.serverId;

  return (
    <View
      testID={`pcc-mcp-server-row-${server.serverId}`}
      style={[
        cardStyles.serverCard,
        {
          borderColor: isFaulty ? derived.borderStrong : derived.borderSubtle,
          backgroundColor: theme.colors.surface1,
        },
      ]}
    >
      {leftBarColor && (
        <View style={[cardStyles.cardAccentBar, { backgroundColor: leftBarColor }]} />
      )}

      <View style={[cardStyles.serverCardBody, leftBarColor ? cardStyles.serverCardBodyWithBar : null]}>
        <View style={cardStyles.serverTopRow}>
          <View style={cardStyles.serverMainCol}>
            <View style={cardStyles.serverHeadRow}>
              <Text
                numberOfLines={1}
                style={[cardStyles.serverName, { color: theme.colors.foreground }]}
              >
                {server.name}
              </Text>
              {server.name !== server.serverId && (
                <Text
                  numberOfLines={1}
                  style={[cardStyles.monoCaption, { color: theme.colors.foregroundMuted }]}
                >
                  ({server.serverId})
                </Text>
              )}
              <StatusPill
                theme={theme}
                label={statusMeta.label}
                tone={statusMeta.tone}
                testID={`pcc-mcp-status-${server.serverId}`}
              />
              <View style={[cardStyles.microTag, { backgroundColor: theme.colors.surface2 }]}>
                <Text style={[cardStyles.microTagText, { color: theme.colors.foregroundMuted }]}>
                  {server.transport}
                </Text>
              </View>
              {server.dependsOnMagpie && (
                <StatusPill
                  theme={theme}
                  label="依赖 Magpie 3425"
                  tone="warning"
                  showDot={false}
                  testID={`pcc-mcp-magpie-dep-${server.serverId}`}
                />
              )}
              {server.needsCredentials && (
                <Pressable
                  testID={`pcc-mcp-credentials-btn-${server.serverId}`}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: isEditingCreds }}
                  disabled={savingCredentials}
                  onPress={() => onToggleCredentialDraft(server)}
                  style={({ pressed }) => [
                    cardStyles.credPill,
                    {
                      backgroundColor: derived.tintWarning,
                      opacity: pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Icon name="KeyRound" size={11} color={theme.colors.statusWarning} />
                  <Text style={[cardStyles.captionStrong, { color: theme.colors.statusWarning }]}>
                    待补凭据
                  </Text>
                </Pressable>
              )}
            </View>

            <View style={cardStyles.serverMetaRow}>
              <Text
                numberOfLines={1}
                style={[cardStyles.monoCaption, { color: theme.colors.foregroundMuted, flexShrink: 1 }]}
              >
                {server.url ?? server.command ?? "-"}
              </Text>
              <Text style={[cardStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                · 工具 {server.toolCount} · rev {server.configRevision}
              </Text>
            </View>
          </View>

          {/* 右侧操作组：工具试调入口 + 紧凑启停开关胶囊（兼容 E2E 文案断言）+ 编辑/重启/删除按钮 */}
          <View style={cardStyles.serverActions}>
            <Pressable
              testID={`pcc-mcp-test-btn-${server.serverId}`}
              accessibilityRole="button"
              accessibilityLabel={
                testEligibility.allowed
                  ? `试调 ${server.name} 工具`
                  : `${server.name} 不可试调：${testEligibility.reason ?? "需先启用"}`
              }
              accessibilityHint={testEligibility.reason}
              accessibilityState={{ disabled: !testEligibility.allowed }}
              disabled={!testEligibility.allowed}
              onPress={() => {
                if (testEligibility.allowed) {
                  onTestTools(server);
                }
              }}
              style={({ pressed }) => [
                cardStyles.testToolBtn,
                {
                  backgroundColor: testEligibility.allowed
                    ? derived.tintAccent
                    : theme.colors.surface2,
                  opacity: !testEligibility.allowed ? 0.45 : pressed ? 0.78 : 1,
                },
              ]}
            >
              <Icon
                name="Wrench"
                size={12}
                color={
                  testEligibility.allowed
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted
                }
              />
              <Text
                style={[
                  cardStyles.compactToggleText,
                  {
                    color: testEligibility.allowed
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted,
                  },
                ]}
              >
                {server.enabled ? "试调" : "需先启用"}
              </Text>
            </Pressable>

            <Pressable
              testID={`pcc-mcp-toggle-btn-${server.serverId}`}
              accessibilityRole="switch"
              accessibilityLabel={`${server.enabled ? "停用" : "启用"} ${server.name}`}
              accessibilityState={{ checked: server.enabled, disabled: toggleDisabled }}
              disabled={toggleDisabled}
              onPress={() => onToggleEnabled(server)}
              style={({ pressed }) => [
                cardStyles.compactToggleBtn,
                {
                  backgroundColor: theme.colors.surface2,
                  opacity: toggleDisabled ? 0.45 : pressed ? 0.78 : 1,
                },
              ]}
            >
              <View
                style={[
                  cardStyles.miniSwitchTrack,
                  {
                    backgroundColor: server.enabled ? theme.colors.accent : derived.borderStrong,
                    justifyContent: server.enabled ? "flex-end" : "flex-start",
                  },
                ]}
              >
                <View
                  style={[
                    cardStyles.miniSwitchThumb,
                    {
                      backgroundColor: server.enabled
                        ? theme.colors.accentForeground
                        : theme.colors.surface1,
                    },
                  ]}
                />
              </View>
              <Text
                style={[
                  cardStyles.compactToggleText,
                  {
                    color: server.enabled ? theme.colors.foregroundMuted : theme.colors.accent,
                  },
                ]}
              >
                {server.enabled ? "停用" : "启用"}
              </Text>
            </Pressable>

            <IconActionButton
              theme={theme}
              icon="Pencil"
              tone="default"
              size={14}
              title="编辑上游"
              accessibilityLabel={`编辑 ${server.name}`}
              testID={`pcc-mcp-edit-btn-${server.serverId}`}
              onPress={() => onEdit(server)}
            />

            <IconActionButton
              theme={theme}
              icon="RotateCw"
              tone={isFaulty ? "danger" : "default"}
              size={14}
              title={isRestarting ? "重启中..." : "重启上游"}
              accessibilityLabel={isRestarting ? "重启中..." : "重启"}
              disabled={isRestarting}
              testID={`pcc-mcp-restart-btn-${server.serverId}`}
              onPress={() => onRestart(server.serverId)}
            />

            <IconActionButton
              theme={theme}
              icon="Trash2"
              tone="danger"
              size={14}
              title="删除上游"
              accessibilityLabel="删除"
              testID={`pcc-mcp-delete-btn-${server.serverId}`}
              onPress={() => onRequestDelete(server)}
            />
          </View>
        </View>

        {isEditingCreds && server.needsCredentials && credentialDraft && (
          <View style={[cardStyles.credFormRow, { borderTopColor: derived.borderSubtle }]}>
            {(server.missingCredentials ?? []).map((field) => {
              const fieldKey = `${field.scope}:${field.key}`;
              return (
                <TextInput
                  key={fieldKey}
                  accessibilityLabel={`MCP 凭据 ${field.key}`}
                  placeholder={field.key}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    cardStyles.inlineInput,
                    {
                      color: theme.colors.foreground,
                      borderColor: derived.borderStrong,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                  secureTextEntry
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!savingCredentials}
                  value={credentialDraft.values[fieldKey] ?? ""}
                  onChangeText={(value) => onChangeCredentialValue(server.serverId, fieldKey, value)}
                />
              );
            })}
            <Pressable
              accessibilityRole="button"
              testID={`pcc-mcp-credentials-save-${server.serverId}`}
              disabled={
                savingCredentials ||
                !Object.values(credentialDraft.values).some((value) => value.trim())
              }
              onPress={() => onSaveCredentials(server)}
              style={({ pressed }) => [
                cardStyles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity:
                    savingCredentials ||
                    !Object.values(credentialDraft.values).some((v) => v.trim())
                      ? 0.5
                      : pressed
                        ? 0.84
                        : 1,
                },
              ]}
            >
              <Text style={[cardStyles.btnText, { color: theme.colors.accentForeground }]}>
                {savingCredentials ? "保存中…" : "保存凭据"}
              </Text>
            </Pressable>
          </View>
        )}

        {server.lastError && (
          <Text
            testID={`pcc-mcp-error-${server.serverId}`}
            style={[cardStyles.captionText, { color: theme.colors.statusDanger }]}
          >
            最近故障：{server.lastError}
          </Text>
        )}
      </View>
    </View>
  );
}

const cardStyles = StyleSheet.create({
  serverCard: {
    position: "relative",
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    overflow: "hidden",
  },
  cardAccentBar: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
  },
  serverCardBody: {
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
    gap: 6,
  },
  serverCardBodyWithBar: {
    paddingLeft: 14,
  },
  serverTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 10,
  },
  serverMainCol: {
    flex: 1,
    minWidth: 200,
    gap: 4,
  },
  serverHeadRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  serverName: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.bold,
    flexShrink: 1,
  },
  monoCaption: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
  },
  captionStrong: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  microTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  microTagText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: "monospace",
  },
  credPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: PCC_RADIUS.badge,
  },
  serverMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  serverActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    maxWidth: "100%",
  },
  testToolBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 28,
    paddingHorizontal: 9,
    borderRadius: PCC_RADIUS.badge,
  },
  compactToggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 28,
    paddingHorizontal: 8,
    borderRadius: PCC_RADIUS.badge,
  },
  miniSwitchTrack: {
    width: 24,
    height: 14,
    borderRadius: PCC_RADIUS.badge,
    padding: 2,
    flexDirection: "row",
    alignItems: "center",
  },
  miniSwitchThumb: {
    width: 10,
    height: 10,
    borderRadius: PCC_RADIUS.badge,
  },
  compactToggleText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  credFormRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.sm,
    borderTopWidth: 1,
  },
  inlineInput: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    fontSize: PCC_FONT_SIZE.body,
    minWidth: 160,
    flexGrow: 1,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
  },
  btnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});
