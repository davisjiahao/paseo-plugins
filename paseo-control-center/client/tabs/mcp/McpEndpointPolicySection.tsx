import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 RN 布局与文本原语（严禁裸导 TextInput）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { Icon, TextInput } from "@getpaseo/plugin/client/ui"; // 严格使用宿主图标与 TextInput
import { StatusPill, ToggleSwitch } from "../../shell/primitives"; // 引入 T01 公共无重描边 UI 原语
import type { DerivedPccTheme } from "../../shell/theme-derive"; // 引入派生色板类型（零静态 hex）
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入全局设计 Token
import {
  buildMcpToolMatrixModel,
  isMcpPolicyExpanded,
  mergeMcpDisabledTools,
  stripToolFromManualText,
  toggleMcpToolEnabledInDraft,
} from "./mcp-tab-helpers"; // 引入工具矩阵构建、切换与合并纯函数
import {
  makeMcpPolicyDraftKey,
  type McpEndpointItemView,
  type McpServerItemView,
} from "./mcp-tab-state"; // 引入端点、上游与草稿键契约

// 改动原因：P2b 从 McpTab 拆出独立端点工具授权策略区块组件 McpEndpointPolicySection，为 McpTab 瘦身并 100% 保留全部既有 E2E testID 与交互行为；影响范围：client/tabs/mcp/

export interface McpEndpointPolicySectionProps { // 端点工具授权策略区块属性契约
  readonly theme: PluginTheme;
  readonly derived: DerivedPccTheme;
  readonly isCompact: boolean;
  readonly activeEndpoint: McpEndpointItemView;
  readonly servers: readonly McpServerItemView[];
  readonly disabledInputs: Readonly<Record<string, string>>;
  readonly dirtyDraftKeys: readonly string[];
  readonly savingPolicy: boolean;
  readonly expandedPolicies: ReadonlySet<string>;
  readonly toolSearchByPolicy: Readonly<Record<string, string>>;
  readonly manualToolInputs: Readonly<Record<string, string>>;
  readonly onToggleExpand: (agentId: string, serverId: string) => void;
  readonly onChangeToolSearch: (draftKey: string, text: string) => void;
  readonly onChangeManualToolInput: (draftKey: string, text: string) => void;
  readonly onEditDisabledToolsDraft: (agentId: string, serverId: string, rawText: string) => void;
  readonly onSaveToolPolicy: (
    agentId: string,
    serverId: string,
    enabled: boolean,
    disabledRawText: string,
  ) => void;
}

export function McpEndpointPolicySection({
  theme,
  derived,
  isCompact,
  activeEndpoint,
  servers,
  disabledInputs,
  dirtyDraftKeys,
  savingPolicy,
  expandedPolicies,
  toolSearchByPolicy,
  manualToolInputs,
  onToggleExpand,
  onChangeToolSearch,
  onChangeManualToolInput,
  onEditDisabledToolsDraft,
  onSaveToolPolicy,
}: McpEndpointPolicySectionProps) {
  if (activeEndpoint.serverPolicies.length === 0) return null;

  return (
    <View
      style={[
        policyStyles.policySectionCard,
        { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface1 },
      ]}
    >
      <View style={policyStyles.policySectionHead}>
        <Text style={[policyStyles.sectionTitle, { color: theme.colors.foreground }]}>
          端点 /{activeEndpoint.agentId} 工具授权策略
        </Text>
        <Text style={[policyStyles.captionText, { color: theme.colors.foregroundMuted }]}>
          点击单行展开工具矩阵，修改即时生效并推送 notifications/tools/list_changed
        </Text>
      </View>

      <View style={policyStyles.policyList}>
        {activeEndpoint.serverPolicies.map((pol) => {
          const draftKey = makeMcpPolicyDraftKey(activeEndpoint.agentId, pol.serverId);
          const draftVal = disabledInputs[draftKey] ?? pol.disabledTools.join(", ");
          const serverForPolicy = servers.find((item) => item.serverId === pol.serverId);
          const toolSearch = toolSearchByPolicy[draftKey] ?? "";
          const matrix = buildMcpToolMatrixModel({
            toolNames: serverForPolicy?.toolNames,
            disabledRawText: draftVal,
            searchQuery: toolSearch,
          });
          const isExpanded = isMcpPolicyExpanded(
            expandedPolicies,
            activeEndpoint.agentId,
            pol.serverId,
          );
          const isDirty = dirtyDraftKeys.includes(draftKey);
          const manualVal = manualToolInputs[draftKey] ?? matrix.preservedUnknownTools.join(", ");

          return (
            <View
              key={draftKey}
              testID={`pcc-mcp-policy-row-${activeEndpoint.agentId}-${pol.serverId}`}
              style={[
                policyStyles.policyRow,
                { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <View style={policyStyles.headerRow}>
                <Pressable
                  testID={`pcc-mcp-policy-expand-${activeEndpoint.agentId}-${pol.serverId}`}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: isExpanded }}
                  onPress={() => onToggleExpand(activeEndpoint.agentId, pol.serverId)}
                  style={policyStyles.policyExpandTrigger}
                >
                  <Icon
                    name={isExpanded ? "ChevronDown" : "ChevronRight"}
                    size={14}
                    color={theme.colors.foregroundMuted}
                  />
                  <Text style={[policyStyles.policyName, { color: theme.colors.foreground }]}>
                    {serverForPolicy ? `${serverForPolicy.name} (${pol.serverId})` : pol.serverId}
                  </Text>
                  <StatusPill
                    theme={theme}
                    tone="muted"
                    showDot={false}
                    label={
                      matrix.hasCachedTools
                        ? `启用 ${matrix.enabledKnownTools.length}/${matrix.allKnownTools.length}`
                        : `已禁用 ${matrix.totalDisabledCount} 项`
                    }
                  />
                  {matrix.preservedUnknownTools.length > 0 && (
                    <StatusPill
                      theme={theme}
                      tone="warning"
                      showDot={false}
                      label={`含 ${matrix.preservedUnknownTools.length} 项历史/手动禁用`}
                    />
                  )}
                  {isDirty && (
                    <StatusPill theme={theme} tone="accent" showDot={false} label="待保存" />
                  )}
                </Pressable>

                <View style={policyStyles.policyToggleWrap}>
                  <Text
                    style={[
                      policyStyles.captionText,
                      {
                        color: pol.enabled
                          ? theme.colors.statusSuccess
                          : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {pol.enabled ? "已分配" : "未分配"}
                  </Text>
                  <ToggleSwitch
                    theme={theme}
                    checked={pol.enabled}
                    disabled={savingPolicy}
                    testID={`pcc-mcp-policy-toggle-${activeEndpoint.agentId}-${pol.serverId}`}
                    accessibilityLabel={`${pol.enabled ? "取消分配" : "分配"} ${pol.serverId}`}
                    onChange={(nextEnabled) => {
                      onSaveToolPolicy(activeEndpoint.agentId, pol.serverId, nextEnabled, draftVal);
                    }}
                  />
                </View>
              </View>

              {isExpanded && (
                <View
                  testID={`pcc-mcp-policy-body-${activeEndpoint.agentId}-${pol.serverId}`}
                  style={[policyStyles.policyBody, { borderTopColor: derived.borderSubtle }]}
                >
                  {matrix.hasCachedTools ? (
                    <>
                      <TextInput
                        testID={`pcc-mcp-tool-search-${activeEndpoint.agentId}-${pol.serverId}`}
                        value={toolSearch}
                        onChangeText={(text) => onChangeToolSearch(draftKey, text)}
                        placeholder={`搜索 ${matrix.allKnownTools.length} 个缓存工具名...`}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        style={[
                          policyStyles.inlineInput,
                          {
                            minWidth: isCompact ? "100%" : 180,
                            borderColor: derived.borderStrong,
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      />

                      <View
                        testID={`pcc-mcp-tool-matrix-${activeEndpoint.agentId}-${pol.serverId}`}
                        style={policyStyles.toolChipGrid}
                      >
                        {matrix.filteredKnownTools.map((toolName) => {
                          const toolEnabled = !matrix.disabledSet.has(toolName);
                          return (
                            <Pressable
                              key={toolName}
                              testID={`pcc-mcp-tool-chip-${activeEndpoint.agentId}-${pol.serverId}-${toolName}`}
                              accessibilityRole="checkbox"
                              accessibilityState={{ checked: toolEnabled }}
                              onPress={() => {
                                const nextDraft = toggleMcpToolEnabledInDraft({
                                  knownToolNames: matrix.allKnownTools,
                                  currentDisabledRawText: draftVal,
                                  toolName,
                                  enabled: !toolEnabled,
                                });
                                if (
                                  !toolEnabled &&
                                  Object.prototype.hasOwnProperty.call(manualToolInputs, draftKey)
                                ) {
                                  onChangeManualToolInput(
                                    draftKey,
                                    stripToolFromManualText(manualToolInputs[draftKey] ?? "", toolName),
                                  );
                                }
                                onEditDisabledToolsDraft(
                                  activeEndpoint.agentId,
                                  pol.serverId,
                                  nextDraft,
                                );
                              }}
                              style={({ pressed }) => [
                                policyStyles.toolChip,
                                {
                                  borderColor: toolEnabled
                                    ? theme.colors.statusSuccess
                                    : theme.colors.statusDanger,
                                  backgroundColor: toolEnabled
                                    ? theme.colors.surface1
                                    : derived.tintDanger,
                                  opacity: pressed ? 0.8 : 1,
                                },
                              ]}
                            >
                              <Icon
                                name={toolEnabled ? "CheckSquare" : "Square"}
                                size={13}
                                color={
                                  toolEnabled
                                    ? theme.colors.statusSuccess
                                    : theme.colors.statusDanger
                                }
                              />
                              <Text
                                style={[
                                  policyStyles.toolChipText,
                                  {
                                    color: toolEnabled
                                      ? theme.colors.foreground
                                      : theme.colors.statusDanger,
                                  },
                                ]}
                              >
                                {toolName}
                              </Text>
                            </Pressable>
                          );
                        })}
                        {matrix.filteredKnownTools.length === 0 && (
                          <Text
                            style={[
                              policyStyles.captionText,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            未匹配到包含「{toolSearch}」的缓存工具
                          </Text>
                        )}
                      </View>

                      {matrix.preservedUnknownTools.length > 0 && (
                        <Text
                          testID={`pcc-mcp-preserved-unknown-${activeEndpoint.agentId}-${pol.serverId}`}
                          style={[policyStyles.captionText, { color: theme.colors.statusWarning }]}
                        >
                          已保留历史/未知禁用工具（不在当前工具缓存内）：
                          {matrix.preservedUnknownTools.join(", ")}
                        </Text>
                      )}

                      <Text style={[policyStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                        手动补充禁用工具（逗号分隔，自动与上方勾选合并去重）：
                      </Text>
                      <View style={policyStyles.rowWrap}>
                        <TextInput
                          testID={`pcc-mcp-disabled-tools-input-${activeEndpoint.agentId}-${pol.serverId}`}
                          value={manualVal}
                          onChangeText={(text) => {
                            onChangeManualToolInput(draftKey, text);
                            const merged = mergeMcpDisabledTools({
                              knownDisabledTools: matrix.disabledKnownTools,
                              manualRawText: text,
                            });
                            onEditDisabledToolsDraft(
                              activeEndpoint.agentId,
                              pol.serverId,
                              merged.join(", "),
                            );
                          }}
                          placeholder="手动补充禁用工具（逗号分隔，如 legacy_tool, custom_op）"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          style={[
                            policyStyles.inlineInput,
                            {
                              minWidth: isCompact ? "100%" : 180,
                              borderColor: derived.borderStrong,
                              color: theme.colors.foreground,
                              backgroundColor: theme.colors.surface1,
                            },
                          ]}
                        />
                        <Pressable
                          testID={`pcc-mcp-policy-save-${activeEndpoint.agentId}-${pol.serverId}`}
                          accessibilityRole="button"
                          disabled={savingPolicy}
                          onPress={() => {
                            onSaveToolPolicy(
                              activeEndpoint.agentId,
                              pol.serverId,
                              pol.enabled,
                              draftVal,
                            );
                          }}
                          style={({ pressed }) => [
                            policyStyles.softBtn,
                            {
                              borderColor: derived.borderSubtle,
                              backgroundColor: theme.colors.surface2,
                              opacity: savingPolicy ? 0.5 : pressed ? 0.8 : 1,
                            },
                          ]}
                        >
                          <Text style={[policyStyles.btnText, { color: theme.colors.foreground }]}>
                            {savingPolicy ? "保存中..." : "应用工具策略"}
                          </Text>
                        </Pressable>
                      </View>
                    </>
                  ) : (
                    <>
                      <Text
                        testID={`pcc-mcp-tool-degraded-${activeEndpoint.agentId}-${pol.serverId}`}
                        style={[policyStyles.captionText, { color: theme.colors.foregroundMuted }]}
                      >
                        当前上游暂未命中工具名缓存，已自动降级为手动输入模式。
                      </Text>
                      <View style={policyStyles.rowWrap}>
                        <TextInput
                          testID={`pcc-mcp-disabled-tools-input-${activeEndpoint.agentId}-${pol.serverId}`}
                          value={draftVal}
                          onChangeText={(text) =>
                            onEditDisabledToolsDraft(activeEndpoint.agentId, pol.serverId, text)
                          }
                          placeholder="禁用工具名（逗号分隔，如 echo, danger_op）"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          style={[
                            policyStyles.inlineInput,
                            {
                              minWidth: isCompact ? "100%" : 180,
                              borderColor: derived.borderStrong,
                              color: theme.colors.foreground,
                              backgroundColor: theme.colors.surface1,
                            },
                          ]}
                        />
                        <Pressable
                          testID={`pcc-mcp-policy-save-${activeEndpoint.agentId}-${pol.serverId}`}
                          accessibilityRole="button"
                          disabled={savingPolicy}
                          onPress={() => {
                            onSaveToolPolicy(
                              activeEndpoint.agentId,
                              pol.serverId,
                              pol.enabled,
                              draftVal,
                            );
                          }}
                          style={({ pressed }) => [
                            policyStyles.softBtn,
                            {
                              borderColor: derived.borderSubtle,
                              backgroundColor: theme.colors.surface2,
                              opacity: savingPolicy ? 0.5 : pressed ? 0.8 : 1,
                            },
                          ]}
                        >
                          <Text style={[policyStyles.btnText, { color: theme.colors.foreground }]}>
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
    </View>
  );
}

const policyStyles = StyleSheet.create({
  policySectionCard: {
    padding: 14,
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    gap: 10,
  },
  policySectionHead: {
    gap: 2,
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
  },
  policyList: {
    gap: PCC_SPACING.sm,
  },
  policyRow: {
    padding: PCC_SPACING.md,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    gap: PCC_SPACING.sm,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  policyExpandTrigger: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flex: 1,
  },
  policyName: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  policyToggleWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  policyBody: {
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.sm,
    borderTopWidth: 1,
  },
  toolChipGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  toolChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  toolChipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  rowWrap: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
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
  softBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 11,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  btnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});
