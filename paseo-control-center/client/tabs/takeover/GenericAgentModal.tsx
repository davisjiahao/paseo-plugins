import { useCallback, useEffect, useMemo, useState } from "react"; // 引入 React 状态与记忆化钩子
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native"; // 仅引入纯 RN 布局与文本原语（禁导入裸 TextInput）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题色板类型
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 严格使用宿主 UI 套件 Modal、TextInput、Icon 与 Toast
import { DEFAULT_GATEWAY_PORT } from "../../../shared/constants"; // 复用冻结默认本地网关端口（3460），严禁硬编码漂移端口
import { FormField } from "../../shell/FormField"; // 复用 B2a 统一表单域容器
import {
  PCC_LOCAL_TOKEN_PLACEHOLDER,
  generateGenericAgentSnippet,
  type GenericAgentPreset,
  type GenericAgentProtocol,
} from "../../shell/smart-paste-parsers"; // 复用 B2a 脱敏通用 Agent 配置片段生成器
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入全站共享尺寸 Token（零硬编码 hex）

// 改动原因：落地 B2b 通用 Agent 接入配置生成器弹窗；业务背景：无需改动 6-CLI 枚举即可为 Cursor/Windsurf/Cline/Zed/自定义 CLI 生成 100% 脱敏 .env 与 JSON 片段（仅含 ${PCC_LOCAL_TOKEN} 占位符，绝不输出明文密钥）；影响范围：client/tabs/takeover/GenericAgentModal.tsx

export const DEFAULT_GENERIC_AGENT_PORT = DEFAULT_GATEWAY_PORT; // 与 shared/constants.ts 严格对齐的默认本地回环端口（3460）

export const REGISTERED_GENERIC_MCP_AGENTS = ["claude", "codex", "opencode", "pi", "agy"] as const; // 与服务端 EndpointAuthorizer 严格对齐的 5 个已注册受管 MCP 端点
export type RegisteredGenericMcpAgent = (typeof REGISTERED_GENERIC_MCP_AGENTS)[number]; // 已注册受管 MCP 端点枚举
export const DEFAULT_GENERIC_MCP_AGENT: RegisteredGenericMcpAgent = "claude"; // 默认复用的已注册 MCP 端点（杜绝未注册路径 404）

export const GENERIC_AGENT_PRESET_OPTIONS: ReadonlyArray<{
  readonly id: GenericAgentPreset;
  readonly label: string;
}> = [ // 5 种通用 Agent 预设
  { id: "cursor", label: "Cursor" },
  { id: "windsurf", label: "Windsurf" },
  { id: "cline", label: "Cline" },
  { id: "zed", label: "Zed" },
  { id: "custom", label: "自定义 CLI" },
];

export const GENERIC_AGENT_PROTOCOL_OPTIONS: ReadonlyArray<{
  readonly id: GenericAgentProtocol;
  readonly label: string;
}> = [ // 3 种协议选项
  { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Anthropic" },
  { id: "gemini", label: "Gemini" },
];

export type GenericMcpEndpointMode = "none" | "default" | "custom"; // 可选 MCP 端点模式
export type GenericSnippetTab = "env" | "json"; // 输出片段切换标签

export function resolveGenericGatewayPort(
  activePort?: number | null,
  configuredPort?: number | null,
): number { // 按运行态活跃端口 > 配置端口 > DEFAULT_GATEWAY_PORT（3460）解析有效端口
  return typeof activePort === "number" && activePort > 0
    ? activePort
    : typeof configuredPort === "number" && configuredPort > 0
      ? configuredPort
      : DEFAULT_GENERIC_AGENT_PORT;
}

export function resolveGenericGatewayBaseUrl(
  activePort?: number | null,
  configuredPort?: number | null,
  protocol: GenericAgentProtocol = "openai",
): string { // 严格对齐 server/modules/providers/router/gateway.ts：openai 拼 /v1，anthropic/gemini 用根路径防 /v1/v1/... 404
  const port = resolveGenericGatewayPort(activePort, configuredPort);
  return protocol === "openai" ? `http://127.0.0.1:${port}/v1` : `http://127.0.0.1:${port}`;
}

export function resolveGenericMcpEndpointUrl(
  mode: GenericMcpEndpointMode,
  registeredAgent: RegisteredGenericMcpAgent = DEFAULT_GENERIC_MCP_AGENT,
  activePort?: number | null,
  configuredPort?: number | null,
  customEndpoint?: string,
): string | undefined { // 计算可选本地 MCP 聚合端点地址（默认模式严格落在已注册 5 端点集合内，避免 404）
  if (mode === "none") return undefined;
  const port = resolveGenericGatewayPort(activePort, configuredPort);
  if (mode === "default") {
    const safeAgent = REGISTERED_GENERIC_MCP_AGENTS.includes(registeredAgent)
      ? registeredAgent
      : DEFAULT_GENERIC_MCP_AGENT;
    return `http://127.0.0.1:${port}/mcp/${safeAgent}`;
  }
  const trimmed = (customEndpoint ?? "").trim();
  return trimmed.length > 0 ? trimmed : `http://127.0.0.1:${port}/mcp/${DEFAULT_GENERIC_MCP_AGENT}`;
}

interface ClipboardGlobalLike { // 无 DOM lib 编译下安全探测 Web navigator.clipboard
  readonly navigator?: {
    readonly clipboard?: {
      readonly writeText?: (text: string) => Promise<void>;
    };
  };
}

async function copyTextToClipboard(text: string): Promise<boolean> { // 跨端安全复制文本至系统剪贴板
  const g = globalThis as unknown as ClipboardGlobalLike;
  const writeText = g.navigator?.clipboard?.writeText;
  if (typeof writeText !== "function") {
    return false;
  }
  try {
    await writeText.call(g.navigator?.clipboard, text);
    return true;
  } catch {
    return false;
  }
}

export interface GenericAgentModalProps { // 通用 Agent 接入弹窗入参（绝不接收明文令牌）
  readonly open: boolean;
  readonly theme: PluginTheme;
  readonly activePort?: number | null;
  readonly configuredPort?: number | null;
  readonly onClose: () => void;
}

const modalStyles = StyleSheet.create({ // Flex 单滚区 + 固定底栏布局（零硬编码静态 hex）
  shell: {
    flex: 1,
    minHeight: 0,
    maxHeight: 620,
    gap: PCC_SPACING.md,
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    gap: PCC_SPACING.md,
    paddingBottom: PCC_SPACING.sm,
  },
  securityBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
  },
  securityText: {
    flex: 1,
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    lineHeight: 17,
  },
  sectionBlock: {
    gap: PCC_SPACING.xs,
  },
  sectionLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 6,
  },
  chipText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  input: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: PCC_FONT_SIZE.body,
  },
  snippetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  tabGroup: {
    flexDirection: "row",
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  tabPill: {
    borderRadius: 6,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 5,
  },
  tabPillText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  codeBox: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
  },
  codeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
    lineHeight: 17,
  },
  guideBox: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: 6,
  },
  guideTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  guideLine: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  warningBox: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
    gap: 4,
  },
  warningText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    borderTopWidth: 1,
    paddingTop: PCC_SPACING.md,
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 7,
  },
  buttonText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export function GenericAgentModal({
  open,
  theme,
  activePort,
  configuredPort,
  onClose,
}: GenericAgentModalProps) {
  const toast = useToast();
  const [preset, setPreset] = useState<GenericAgentPreset>("cursor");
  const [protocol, setProtocol] = useState<GenericAgentProtocol>("openai");
  const [modelAlias, setModelAlias] = useState("");
  const [mcpMode, setMcpMode] = useState<GenericMcpEndpointMode>("default");
  const [mcpAgent, setMcpAgent] = useState<RegisteredGenericMcpAgent>(DEFAULT_GENERIC_MCP_AGENT);
  const [customMcpUrl, setCustomMcpUrl] = useState("");
  const [snippetTab, setSnippetTab] = useState<GenericSnippetTab>("env");
  const [copiedState, setCopiedState] = useState<"idle" | "copied" | "unsupported">("idle");

  const gatewayBaseUrl = useMemo(
    () => resolveGenericGatewayBaseUrl(activePort, configuredPort, protocol),
    [activePort, configuredPort, protocol],
  );

  const effectiveMcpUrl = useMemo(
    () => resolveGenericMcpEndpointUrl(mcpMode, mcpAgent, activePort, configuredPort, customMcpUrl),
    [activePort, configuredPort, customMcpUrl, mcpAgent, mcpMode],
  );

  useEffect(() => {
    setCopiedState("idle");
  }, [open, preset, protocol, modelAlias, mcpMode, mcpAgent, customMcpUrl, snippetTab]);

  const generated = useMemo(() => {
    try {
      const result = generateGenericAgentSnippet({
        agentPreset: preset,
        protocol,
        gatewayBaseUrl,
        modelAlias: modelAlias.trim() || undefined,
        mcpEndpointUrl: effectiveMcpUrl,
      });
      return { ok: true as const, result };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : "生成接入配置片段失败",
      };
    }
  }, [effectiveMcpUrl, gatewayBaseUrl, modelAlias, preset, protocol]);

  const activeSnippetText = generated.ok
    ? snippetTab === "env"
      ? generated.result.envSnippet
      : generated.result.jsonSnippet
    : "";

  const handleCopySnippet = useCallback(async () => {
    if (!activeSnippetText) return;
    const ok = await copyTextToClipboard(activeSnippetText);
    if (ok) {
      setCopiedState("copied");
      toast.show(`已复制 ${snippetTab === "env" ? ".env" : "JSON"} 脱敏配置片段`, { variant: "success" });
    } else {
      setCopiedState("unsupported");
      toast.show("当前运行环境不支持剪贴板 API，请手动选中上方片段复制", { variant: "info" });
    }
  }, [activeSnippetText, snippetTab, toast]);

  return (
    <Modal
      title="接入其他 Agent（通用脱敏配置生成器）"
      icon={<Icon name="Plug" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Modal.Content scrollable={false}>
        <View testID="pcc-generic-agent-modal" style={modalStyles.shell}>
          <ScrollView style={modalStyles.scrollArea} contentContainerStyle={modalStyles.scrollContent}>
            {/* 1. 醒目安全提示横幅 */}
            <View
              testID="pcc-generic-agent-security-banner"
              style={[
                modalStyles.securityBanner,
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
              ]}
            >
              <Icon name="ShieldCheck" size={16} color={theme.colors.statusWarning} />
              <Text style={[modalStyles.securityText, { color: theme.colors.foreground }]}>
                安全声明：所有配置片段仅含 {PCC_LOCAL_TOKEN_PLACEHOLDER} 占位符，绝不输出明文密钥。
              </Text>
            </View>

            {/* 2. 5 种 Agent 预设选择 */}
            <View style={modalStyles.sectionBlock}>
              <Text style={[modalStyles.sectionLabel, { color: theme.colors.foreground }]}>
                1. 选择目标 Agent 预设
              </Text>
              <View style={modalStyles.chipRow}>
                {GENERIC_AGENT_PRESET_OPTIONS.map((item) => {
                  const selected = preset === item.id;
                  return (
                    <Pressable
                      key={item.id}
                      testID={`pcc-generic-agent-preset-${item.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setPreset(item.id)}
                      style={[
                        modalStyles.chip,
                        {
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          modalStyles.chipText,
                          { color: selected ? theme.colors.accent : theme.colors.foreground },
                        ]}
                      >
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* 3. 3 种协议选择 */}
            <View style={modalStyles.sectionBlock}>
              <Text style={[modalStyles.sectionLabel, { color: theme.colors.foreground }]}>
                2. 选择对接协议
              </Text>
              <View style={modalStyles.chipRow}>
                {GENERIC_AGENT_PROTOCOL_OPTIONS.map((item) => {
                  const selected = protocol === item.id;
                  return (
                    <Pressable
                      key={item.id}
                      testID={`pcc-generic-agent-protocol-${item.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setProtocol(item.id)}
                      style={[
                        modalStyles.chip,
                        {
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          modalStyles.chipText,
                          { color: selected ? theme.colors.accent : theme.colors.foreground },
                        ]}
                      >
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* 4. 可选路由模型别名与 MCP 端点选择 */}
            <FormField
              theme={theme}
              label="路由模型别名（可选）"
              hint={`当前本地网关地址：${gatewayBaseUrl}`}
              testID="pcc-generic-agent-model-field"
            >
              <TextInput
                testID="pcc-generic-agent-model-input"
                value={modelAlias}
                onChangeText={setModelAlias}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="如 team-default / claude-sonnet（留空使用协议默认名）"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  modalStyles.input,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    color: theme.colors.foreground,
                  },
                ]}
              />
            </FormField>

            <View style={modalStyles.sectionBlock}>
              <Text style={[modalStyles.sectionLabel, { color: theme.colors.foreground }]}>
                3. 可选 MCP 聚合端点
              </Text>
              <View style={modalStyles.chipRow}>
                {(
                  [
                    { id: "default", label: "附带本地默认 MCP 端点" },
                    { id: "none", label: "仅模型路由（不含 MCP）" },
                    { id: "custom", label: "自定义本地 MCP 地址" },
                  ] as const
                ).map((opt) => {
                  const selected = mcpMode === opt.id;
                  return (
                    <Pressable
                      key={opt.id}
                      testID={`pcc-generic-agent-mcp-${opt.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setMcpMode(opt.id)}
                      style={[
                        modalStyles.chip,
                        {
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          modalStyles.chipText,
                          { color: selected ? theme.colors.accent : theme.colors.foregroundMuted },
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {mcpMode === "default" ? (
                <View style={modalStyles.sectionBlock}>
                  <Text style={[modalStyles.guideLine, { color: theme.colors.foregroundMuted }]}>
                    选择要复用的后端已注册受管 MCP 端点（未注册端点将返回 HTTP 404）：
                  </Text>
                  <View style={modalStyles.chipRow}>
                    {REGISTERED_GENERIC_MCP_AGENTS.map((agentId) => {
                      const selected = mcpAgent === agentId;
                      return (
                        <Pressable
                          key={agentId}
                          testID={`pcc-generic-agent-mcp-agent-${agentId}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          onPress={() => setMcpAgent(agentId)}
                          style={[
                            modalStyles.chip,
                            {
                              borderColor: selected ? theme.colors.accent : theme.colors.border,
                              backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              modalStyles.chipText,
                              { color: selected ? theme.colors.accent : theme.colors.foregroundMuted },
                            ]}
                          >
                            /mcp/{agentId}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {mcpMode === "custom" ? (
                <View style={modalStyles.sectionBlock}>
                  <TextInput
                    testID="pcc-generic-agent-mcp-custom-input"
                    value={customMcpUrl}
                    onChangeText={setCustomMcpUrl}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder={`http://127.0.0.1:${resolveGenericGatewayPort(activePort, configuredPort)}/mcp/${DEFAULT_GENERIC_MCP_AGENT}`}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      modalStyles.input,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                  <Text style={[modalStyles.guideLine, { color: theme.colors.foregroundMuted }]}>
                    注意：自定义端点需先在后端 EndpointAuthorizer 注册，未注册的 /mcp/&lt;agent&gt; 路径将返回 HTTP 404（默认已注册：claude / codex / opencode / pi / agy）。
                  </Text>
                </View>
              ) : null}
            </View>

            {/* 5. .env / JSON 脱敏片段展示与一键复制 */}
            <View style={modalStyles.sectionBlock}>
              <View style={modalStyles.snippetHeader}>
                <View
                  style={[
                    modalStyles.tabGroup,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Pressable
                    testID="pcc-generic-agent-tab-env"
                    accessibilityRole="tab"
                    accessibilityState={{ selected: snippetTab === "env" }}
                    onPress={() => setSnippetTab("env")}
                    style={[
                      modalStyles.tabPill,
                      {
                        backgroundColor:
                          snippetTab === "env" ? theme.colors.surface2 : "transparent",
                      },
                    ]}
                  >
                    <Text
                      style={[
                        modalStyles.tabPillText,
                        {
                          color:
                            snippetTab === "env" ? theme.colors.accent : theme.colors.foregroundMuted,
                        },
                      ]}
                    >
                      .env 环境变量
                    </Text>
                  </Pressable>
                  <Pressable
                    testID="pcc-generic-agent-tab-json"
                    accessibilityRole="tab"
                    accessibilityState={{ selected: snippetTab === "json" }}
                    onPress={() => setSnippetTab("json")}
                    style={[
                      modalStyles.tabPill,
                      {
                        backgroundColor:
                          snippetTab === "json" ? theme.colors.surface2 : "transparent",
                      },
                    ]}
                  >
                    <Text
                      style={[
                        modalStyles.tabPillText,
                        {
                          color:
                            snippetTab === "json" ? theme.colors.accent : theme.colors.foregroundMuted,
                        },
                      ]}
                    >
                      JSON 配置片段
                    </Text>
                  </Pressable>
                </View>

                <Pressable
                  testID="pcc-generic-agent-copy-btn"
                  accessibilityRole="button"
                  disabled={!generated.ok}
                  onPress={() => {
                    void handleCopySnippet();
                  }}
                  style={[
                    modalStyles.button,
                    {
                      borderColor:
                        copiedState === "copied" ? theme.colors.statusSuccess : theme.colors.accent,
                      backgroundColor: theme.colors.surface2,
                      opacity: generated.ok ? 1 : 0.45,
                    },
                  ]}
                >
                  <Icon
                    name={copiedState === "copied" ? "Check" : "Copy"}
                    size={13}
                    color={
                      copiedState === "copied" ? theme.colors.statusSuccess : theme.colors.accent
                    }
                  />
                  <Text
                    style={[
                      modalStyles.buttonText,
                      {
                        color:
                          copiedState === "copied"
                            ? theme.colors.statusSuccess
                            : theme.colors.accent,
                      },
                    ]}
                  >
                    {copiedState === "copied" ? "已复制片段" : "一键复制"}
                  </Text>
                </Pressable>
              </View>

              {generated.ok ? (
                <>
                  {generated.result.warnings.length > 0 ? (
                    <View
                      style={[
                        modalStyles.warningBox,
                        { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      {generated.result.warnings.map((warning, idx) => (
                        <Text
                          key={`${idx}-${warning}`}
                          style={[modalStyles.warningText, { color: theme.colors.statusWarning }]}
                        >
                          • {warning}
                        </Text>
                      ))}
                    </View>
                  ) : null}

                  <View
                    testID="pcc-generic-agent-snippet-output"
                    style={[
                      modalStyles.codeBox,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
                    <Text selectable style={[modalStyles.codeText, { color: theme.colors.foreground }]}>
                      {activeSnippetText}
                    </Text>
                  </View>

                  <View
                    style={[
                      modalStyles.guideBox,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <Text style={[modalStyles.guideTitle, { color: theme.colors.foreground }]}>
                      {generated.result.presetLabel} 接入步骤
                    </Text>
                    {generated.result.instructions.map((step, idx) => (
                      <Text
                        key={`${idx}-${step}`}
                        style={[modalStyles.guideLine, { color: theme.colors.foregroundMuted }]}
                      >
                        {idx + 1}. {step}
                      </Text>
                    ))}
                  </View>
                </>
              ) : (
                <View
                  testID="pcc-generic-agent-error"
                  accessibilityRole="alert"
                  style={[
                    modalStyles.warningBox,
                    { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
                  ]}
                >
                  <Text style={[modalStyles.warningText, { color: theme.colors.statusDanger }]}>
                    {generated.error}
                  </Text>
                </View>
              )}
            </View>
          </ScrollView>

          {/* 固定底栏 */}
          <View style={[modalStyles.footer, { borderTopColor: theme.colors.border }]}>
            <Text style={[modalStyles.guideLine, { color: theme.colors.foregroundMuted }]}>
              占位符：{PCC_LOCAL_TOKEN_PLACEHOLDER} · 零写入本机配置
            </Text>
            <View style={modalStyles.footerActions}>
              <Pressable
                testID="pcc-generic-agent-close-btn"
                accessibilityRole="button"
                onPress={onClose}
                style={[
                  modalStyles.button,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Text style={[modalStyles.buttonText, { color: theme.colors.foreground }]}>关闭</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
