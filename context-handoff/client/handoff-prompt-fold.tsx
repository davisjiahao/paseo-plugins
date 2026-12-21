import { type PluginTimelineItemProps, useSettings } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AutoHandoffPromptDisplay,
  contextHandoffSettings,
  DEFAULT_SETTINGS,
} from "../shared/settings";
import {
  AGY_EMPTY_TURN_WARNING_MESSAGE,
  HANDOFF_PROMPT_KIND,
  HANDOFF_PROMPT_MAX_RAW_BYTES,
  HANDOFF_PROMPT_VERSION,
  type HandoffPromptData,
  handoffPromptDataSchema,
  type HandoffPromptVariant,
  HOOK_EMPTY_TURN_NOTICE_KIND,
  HOOK_EMPTY_TURN_NOTICE_VERSION,
  hookEmptyTurnNoticeDataSchema,
} from "../shared/timeline";
import type { SilentHandoffController } from "./silent-handoff";

export const HANDOFF_PROMPT_TRANSFORMER_ID = "context-handoff-prompt-fold";
export const HOOK_EMPTY_TURN_NOTICE_TRANSFORMER_ID =
  "context-handoff-hook-empty-turn-notice-filter";
export { AGY_EMPTY_TURN_WARNING_MESSAGE };

/** 系统注入 Handoff 接力 Prompt 使用的固定 messageId / clientMessageId 前缀。 */
const HANDOFF_SYSTEM_MESSAGE_ID_PREFIXES = [
  "context-handoff-init:",
  "context-handoff-resume:",
  "context-handoff-in-place:",
  "context-handoff-fork-init:",
] as const;

/** 系统注入 Context Route 交接 / 自动降级使用的固定 messageId / clientMessageId 前缀。 */
const CONTEXT_ROUTE_SYSTEM_MESSAGE_ID_PREFIXES = [
  "context-route:",
  "context-route-fallback:",
] as const;

/** 精准匹配自动/手动 Context Handoff 接力 Prompt 首行（可选前导 [Handoff]/[role] 标签）。 */
const HANDOFF_PROMPT_HEADER_RE =
  /^\s*(?:\[(?:handoff|[a-z0-9_-]+)\]\s*)*接力任务（(自动|手动)\s+Context Handoff）[ \t]*(?:\r?\n|$)/i;

/** 精准匹配原会话原地续接元数据行。 */
const IN_PLACE_MARKER_RE = /^在当前会话\s+[^\s]+\s+内继续处理/m;

/** 精准匹配新会话接力元数据定位句。 */
const NEW_SESSION_META_RE = /^原会话\s+`[^`\r\n]+`（[^）\r\n]+）上下文用量已达/m;

/** 精准匹配系统信封必填元数据行与章节头。 */
const HANDOFF_TITLE_META_RE = /^- 原会话标题: /m;
const HANDOFF_CWD_META_RE = /^- 工作目录: /m;
const HANDOFF_GUARDRAILS_HEADING_RE = /^## 安全与事实源护栏（必读）[ \t]*$/m;
const HANDOFF_RELAY_HEADING_RE = /^## 接力指令[ \t]*$/m;

/** 精准匹配 Context Route 自动切换 / 自动降级消息首行（严格要求 provider/model 含 `/` 格式）。 */
const CONTEXT_ROUTE_HEADER_RE =
  /^\s*\[Context Route (交接|自动降级)\s*\|\s*([^\s/\n\]]+\/\S[^\n\]]*?)\s*->\s*([^\s/\n\]]+\/\S[^\n\]]*?)\][ \t]*(?:\r?\n|$)/;

const CONTEXT_ROUTE_HANDOFF_TAIL = "请直接基于当前同一会话历史继续处理，无需重复寒暄。";
const CONTEXT_ROUTE_FALLBACK_TAIL = "请基于当前同一会话历史继续完成用户未完成的请求；本回合请勿再切回 Astra。";
const CONTEXT_ROUTE_FALLBACK_LEAD_RE = /^检测到上一回合 Astra 服务不可用（/m;

/** 匹配归档路径元数据行（优先提取反引号包裹路径，兼容无反引号格式）。 */
const HANDOFF_FILE_PATH_LINE_RE =
  /^- 交接摘要归档(?:（[^）\r\n]*）)?\s*[:：]\s*(?:`([^`\r\n]+)`|([^\s（(\r\n]+))/m;

/** 原会话「切换并发送」合并消息使用的固定系统 messageId 前缀与精确模板标记。 */
const IN_PLACE_MERGED_SYSTEM_MESSAGE_ID_PREFIXES = [
  "context-handoff-in-place:",
  "context-handoff-resume:",
] as const;

const IN_PLACE_MERGED_HEADER =
  "用户已发出下一条新指令，请优先直接响应下方用户新指令；上方交接摘要仅作背景参考，严禁重复复述上一轮结果。";
const IN_PLACE_HOOK_MERGED_HEADER =
  "原会话已自动原地交接（接管用户新消息继续执行）";
const IN_PLACE_MERGED_SUMMARY_HEADINGS = new Set([
  "## 上下文交接摘要（只读背景参考）",
  "### 交接上下文摘要",
]);
const IN_PLACE_MERGED_USER_HEADINGS = new Set([
  "## 用户新指令（请直接响应）",
  "### 用户新指令",
]);

const RAW_TEXT_TRUNCATE_SUFFIX = "\n…（原文超出安全上限，预览已截断）";
const MAX_USER_NEXT_MESSAGE_CHARS = 240;
const MAX_IN_PLACE_MERGED_USER_MESSAGE_CHARS = 2000;

const COMPACT_TOGGLE_HIT_SLOP = { top: 9, bottom: 9, left: 10, right: 10 } as const;

/**
 * 纯 JS UTF-8 字节计数（零 Node/Web 依赖，严格兼容 iOS/Android/Web/Desktop）。
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * 按 UTF-8 字节上限安全截断字符串（不拆分代理对，正常 4KB 文本原样保留）。
 */
export function truncateUtf8Text(
  text: string,
  maxBytes: number,
  suffix = RAW_TEXT_TRUNCATE_SUFFIX,
): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const suffixBytes = utf8ByteLength(suffix);
  const budget = Math.max(0, maxBytes - suffixBytes);
  let used = 0;
  let endIndex = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    let stepLen = 1;
    let charBytes = 3;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        stepLen = 2;
        charBytes = 4;
      }
    }
    if (used + charBytes > budget) break;
    used += charBytes;
    endIndex = i + stepLen;
    if (stepLen === 2) i += 1;
  }
  return `${text.slice(0, endIndex)}${suffix}`;
}

/** 格式化字节大小为紧凑人类可读文本（如 3.8 KB）。 */
export function formatPromptByteSize(byteLength: number): string {
  if (byteLength < 1024) return `${byteLength} B`;
  return `${(byteLength / 1024).toFixed(1)} KB`;
}

/** 供系统身份优先判定的消息元数据（来自 user_message.messageId / clientMessageId）。 */
export interface HandoffPromptMessageMeta {
  messageId?: string;
  clientMessageId?: string;
}

/** 校验消息是否携带插件固定的系统注入 messageId / clientMessageId 前缀。 */
function hasSystemMessageId(
  meta: HandoffPromptMessageMeta | undefined,
  prefixes: readonly string[],
): boolean {
  if (!meta) return false;
  const candidates = [meta.messageId, meta.clientMessageId];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate) continue;
    for (const prefix of prefixes) {
      if (candidate.startsWith(prefix)) return true;
    }
  }
  return false;
}

/**
 * 无系统 messageId 时（如兼容历史旧会话），必须同时满足完整的系统生成 Handoff 信封结构，
 * 杜绝普通用户粘贴或讨论交接协议时被误折叠或误隐藏。
 */
function hasCompleteHandoffEnvelope(text: string): boolean {
  const hasSessionLine = IN_PLACE_MARKER_RE.test(text) || NEW_SESSION_META_RE.test(text);
  return (
    hasSessionLine &&
    HANDOFF_TITLE_META_RE.test(text) &&
    HANDOFF_CWD_META_RE.test(text) &&
    HANDOFF_FILE_PATH_LINE_RE.test(text) &&
    HANDOFF_GUARDRAILS_HEADING_RE.test(text) &&
    HANDOFF_RELAY_HEADING_RE.test(text)
  );
}

/**
 * 无系统 messageId 时，要求 Context Route 文本末尾最后一行精确等于固定续接句
 * （绝非正文中间引用），且自动降级还须包含固定故障引导句。
 */
function hasCompleteContextRouteEnvelope(text: string, isFallback: boolean): boolean {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return false;
  const lastLine = lines[lines.length - 1]?.trim() ?? "";
  if (isFallback) {
    return lastLine === CONTEXT_ROUTE_FALLBACK_TAIL && CONTEXT_ROUTE_FALLBACK_LEAD_RE.test(text);
  }
  return lastLine === CONTEXT_ROUTE_HANDOFF_TAIL;
}

/** 从首行前导标签中提取首个非 [Handoff] 的角色前缀（如 [fe]、[rd]）。 */
function extractLeadingRolePrefix(firstLine: string): string | undefined {
  const beforeTitle = firstLine.split("接力任务")[0] ?? "";
  const tags = beforeTitle.match(/\[[a-z0-9_-]+\]/gi);
  if (!tags) return undefined;
  for (const tag of tags) {
    if (tag.toLowerCase() !== "[handoff]") {
      return tag;
    }
  }
  return undefined;
}

/**
 * 从手动 Handoff 的「## 接力指令」段落提取用户附带的显式指示内容（支持动态长度反引号围栏）。
 */
function extractManualUserNextMessage(text: string): string | undefined {
  const marker = "优先执行用户本次明确交接指示";
  const markerIdx = text.indexOf(marker);
  if (markerIdx < 0) return undefined;
  const tail = text.slice(markerIdx);
  const lines = tail.split(/\r?\n/);
  let fenceLen = 0;
  const collected: string[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (fenceLen === 0) {
      const openMatch = line.match(/^ {0,3}(`{3,})/);
      if (openMatch) {
        fenceLen = openMatch[1]!.length;
      }
      continue;
    }
    const closeMatch = line.match(/^ {0,3}(`{3,})[ \t]*$/);
    if (closeMatch && closeMatch[1]!.length >= fenceLen) {
      break;
    }
    collected.push(line);
  }
  const joined = collected.join("\n").trim();
  if (!joined) return undefined;
  if (joined.length <= MAX_USER_NEXT_MESSAGE_CHARS) return joined;
  return `${joined.slice(0, MAX_USER_NEXT_MESSAGE_CHARS - 1)}…`;
}

/**
 * 精准解析原会话原地交接合并消息（buildSilentInPlaceMergedPrompt 产物）：
 * - 手动「切换并发送」首行 -> variant: "in_place_merged"（前端展示用户新指令 + 折叠摘要）；
 * - Hook 无感回车接管首行 -> variant: "in_place_hook_merged"（前端单行折叠不重复渲染上方用户原消息）；
 * 校验精确首行 + 两个章节头 + 合法成对动态反引号围栏，且无系统 ID 时闭合后无多余尾随正文，确保普通讨论零误折。
 */
function parseInPlaceMergedEnvelope(
  text: string,
  allowTrailingWithSystemId: boolean,
): { variant: "in_place_merged" | "in_place_hook_merged"; userNextMessage: string } | null {
  const lines = text.split(/\r?\n/);
  const firstLine = lines[0]?.trim() ?? "";
  let variant: "in_place_merged" | "in_place_hook_merged";
  if (firstLine === IN_PLACE_MERGED_HEADER) {
    variant = "in_place_merged";
  } else if (firstLine === IN_PLACE_HOOK_MERGED_HEADER) {
    variant = "in_place_hook_merged";
  } else {
    return null;
  }

  let idx = 1;
  const skipBlankLines = () => {
    while (idx < lines.length && (lines[idx]?.trim() ?? "") === "") {
      idx += 1;
    }
  };

  const readFencedSection = (expectedHeadings: ReadonlySet<string>): string | null => {
    skipBlankLines();
    if (idx >= lines.length || !expectedHeadings.has(lines[idx]?.trim() ?? "")) {
      return null;
    }
    idx += 1;
    skipBlankLines();
    if (idx >= lines.length) return null;
    const openMatch = (lines[idx] ?? "").match(/^ {0,3}(`{3,})[a-zA-Z0-9_-]*[ \t]*$/);
    if (!openMatch) return null;
    const fenceLen = openMatch[1]!.length;
    idx += 1;
    const collected: string[] = [];
    let closed = false;
    while (idx < lines.length) {
      const line = lines[idx] ?? "";
      const closeMatch = line.match(/^ {0,3}(`{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1]!.length >= fenceLen) {
        closed = true;
        idx += 1;
        break;
      }
      collected.push(line);
      idx += 1;
    }
    if (!closed) return null;
    return collected.join("\n");
  };

  const summaryBlock = readFencedSection(IN_PLACE_MERGED_SUMMARY_HEADINGS);
  if (summaryBlock === null) return null;
  const userBlock = readFencedSection(IN_PLACE_MERGED_USER_HEADINGS);
  if (userBlock === null) return null;

  if (!allowTrailingWithSystemId) {
    skipBlankLines();
    if (idx < lines.length) return null;
  }

  const trimmedUser = userBlock.trim();
  if (!trimmedUser) return null;
  const userNextMessage =
    trimmedUser.length <= MAX_IN_PLACE_MERGED_USER_MESSAGE_CHARS
      ? trimmedUser
      : `${trimmedUser.slice(0, MAX_IN_PLACE_MERGED_USER_MESSAGE_CHARS - 1)}…`;
  return { variant, userNextMessage };
}

/**
 * 纯同步、确定性解析 user_message 文本：
 * - 优先校验插件固定系统 messageId / clientMessageId 前缀 + 精确首行；
 * - 无系统 messageId 时（兼容历史旧会话）要求同时满足完整的系统生成信封结构；
 * - 其余一切普通用户提问或协议讨论返回 null（由 transformer 返回 undefined 原样放行）。
 */
export function parseHandoffPromptText(
  text: string,
  meta?: HandoffPromptMessageMeta,
): HandoffPromptData | null {
  if (!text) return null;

  // 优先识别原会话原地交接合并消息（手动切换保留用户新指令展示；Hook 接管仅单行折叠不重复渲染上方原消息）。
  const hasMergedSystemId = hasSystemMessageId(meta, IN_PLACE_MERGED_SYSTEM_MESSAGE_ID_PREFIXES);
  const mergedEnvelope = parseInPlaceMergedEnvelope(text, hasMergedSystemId);
  if (mergedEnvelope) {
    if (mergedEnvelope.variant === "in_place_hook_merged") {
      return {
        variant: "in_place_hook_merged",
        byteLength: utf8ByteLength(text),
        rawText: truncateUtf8Text(text, HANDOFF_PROMPT_MAX_RAW_BYTES),
      };
    }
    return {
      variant: "in_place_merged",
      byteLength: utf8ByteLength(text),
      userNextMessage: mergedEnvelope.userNextMessage,
      rawText: truncateUtf8Text(text, HANDOFF_PROMPT_MAX_RAW_BYTES),
    };
  }

  const handoffMatch = HANDOFF_PROMPT_HEADER_RE.exec(text);
  if (
    handoffMatch &&
    (hasSystemMessageId(meta, HANDOFF_SYSTEM_MESSAGE_ID_PREFIXES) || hasCompleteHandoffEnvelope(text))
  ) {
    const isManual = handoffMatch[1] === "手动";
    const isInPlace = IN_PLACE_MARKER_RE.test(text);
    const variant: HandoffPromptVariant = isManual
      ? "manual_handoff"
      : isInPlace
        ? "in_place"
        : "new_session";
    const firstLineEnd = text.indexOf("\n");
    const firstLine = firstLineEnd >= 0 ? text.slice(0, firstLineEnd) : text;
    const rolePrefix = extractLeadingRolePrefix(firstLine);
    const fileMatch = HANDOFF_FILE_PATH_LINE_RE.exec(text);
    const handoffFilePath = (fileMatch?.[1] ?? fileMatch?.[2])?.trim() || undefined;
    const userNextMessage = isManual ? extractManualUserNextMessage(text) : undefined;
    const byteLength = utf8ByteLength(text);

    return {
      variant,
      ...(rolePrefix ? { rolePrefix } : {}),
      byteLength,
      ...(handoffFilePath ? { handoffFilePath } : {}),
      ...(userNextMessage ? { userNextMessage } : {}),
      rawText: truncateUtf8Text(text, HANDOFF_PROMPT_MAX_RAW_BYTES),
    };
  }

  const routeMatch = CONTEXT_ROUTE_HEADER_RE.exec(text);
  if (routeMatch) {
    const isFallback = routeMatch[1] === "自动降级";
    if (
      hasSystemMessageId(meta, CONTEXT_ROUTE_SYSTEM_MESSAGE_ID_PREFIXES) ||
      hasCompleteContextRouteEnvelope(text, isFallback)
    ) {
      const routeFrom = routeMatch[2]!.trim();
      const routeTo = routeMatch[3]!.trim();
      const byteLength = utf8ByteLength(text);

      return {
        variant: isFallback ? "context_route_fallback" : "context_route",
        byteLength,
        routeFrom,
        routeTo,
        rawText: truncateUtf8Text(text, HANDOFF_PROMPT_MAX_RAW_BYTES),
      };
    }
  }

  return null;
}

/** 供 transformer 输入使用的最小 user_message 类型。 */
export interface UserMessageTimelineItemLike {
  type: "user_message";
  text?: string;
  messageId?: string;
  clientMessageId?: string;
}

/**
 * 创建纯同步确定性的自动 Handoff / Context Route 文本折叠时间线变换器：
 * 仅精准替换系统注入的接力 Prompt 与 Context Route 消息，所有普通 user_message 一律返回 undefined 原样放行。
 */
export function createHandoffPromptTransformer() {
  return {
    id: HANDOFF_PROMPT_TRANSFORMER_ID,
    query: { itemType: "user_message" as const },
    transform({ item }: { item: UserMessageTimelineItemLike; phase: "streaming" | "complete" }) {
      if (!item || item.type !== "user_message" || typeof item.text !== "string") {
        return undefined;
      }
      const parsed = parseHandoffPromptText(item.text, {
        messageId: item.messageId,
        clientMessageId: item.clientMessageId,
      });
      if (!parsed) return undefined;
      return {
        items: [
          {
            type: "plugin" as const,
            kind: HANDOFF_PROMPT_KIND,
            version: HANDOFF_PROMPT_VERSION,
            data: parsed,
          },
        ],
      };
    },
  };
}

/**
 * 根据折叠载荷与当前视口紧凑度生成单行摘要文本与右侧展开按钮文案（纯函数，便于单测）。
 */
export function buildHandoffPromptSummary(
  data: HandoffPromptData,
  compact: boolean,
): { summaryText: string; expandLabel: string } {
  const sizeLabel = formatPromptByteSize(data.byteLength);
  const prefix = data.rolePrefix ? `${data.rolePrefix} ` : "";

  if (data.variant === "in_place_hook_merged") {
    return {
      summaryText: "已自动原地交接上下文（接管上条消息）",
      expandLabel: "展开 ▾",
    };
  }
  if (data.variant === "in_place_merged") {
    return {
      summaryText: `已附带交接摘要 (${sizeLabel})`,
      expandLabel: compact ? "查看 ▾" : "查看原文 ▾",
    };
  }
  if (data.variant === "in_place") {
    return {
      summaryText: `${prefix}已折叠自动交接 Prompt（约 ${sizeLabel} · 原会话续接）`,
      expandLabel: compact ? "查看 ▾" : "查看原文 ▾",
    };
  }
  if (data.variant === "new_session") {
    return {
      summaryText: `${prefix}已折叠自动交接 Prompt（约 ${sizeLabel} · 新会话接力）`,
      expandLabel: compact ? "查看 ▾" : "查看原文 ▾",
    };
  }
  if (data.variant === "manual_handoff") {
    if (data.userNextMessage) {
      const singleLine = data.userNextMessage.replace(/\s+/g, " ").trim();
      const snippet = singleLine.length > 64 ? `${singleLine.slice(0, 63)}…` : singleLine;
      return {
        summaryText: `${prefix}手动交接：${snippet}`,
        expandLabel: "查看交接详情 ▾",
      };
    }
    return {
      summaryText: `${prefix}已折叠手动交接 Prompt（约 ${sizeLabel}）`,
      expandLabel: compact ? "查看 ▾" : "查看原文 ▾",
    };
  }
  if (data.variant === "context_route_fallback") {
    return {
      summaryText: `已自动切换模型（自动降级）：${data.routeFrom ?? ""} → ${data.routeTo ?? ""}`,
      expandLabel: "查看摘要 ▾",
    };
  }
  return {
    summaryText: `已自动切换模型：${data.routeFrom ?? ""} → ${data.routeTo ?? ""}`,
    expandLabel: "查看摘要 ▾",
  };
}

/**
 * 自动 Handoff / Context Route 接力 Prompt 折叠/隐藏渲染器：
 * - hidden：直接返回 null（0px 彻底不占位）；
 * - collapsed（默认）：渲染精致单行紧凑条，点开后在固定上限 ScrollView 内就地预览原文与复制；
 * - expanded：默认展开固定上限预览框，保留「复制原文」与「收起 ▴」。
 */
export function HandoffPromptFoldRow(props: PluginTimelineItemProps<unknown>) {
  const settings = useSettings(contextHandoffSettings);
  const toast = useToast();
  const parsed = handoffPromptDataSchema.safeParse(props.item.data);

  const displayMode: AutoHandoffPromptDisplay =
    settings.status === "ready"
      ? settings.values.autoHandoffPromptDisplay
      : DEFAULT_SETTINGS.autoHandoffPromptDisplay;

  const itemIdentityKey = parsed.success
    ? `${parsed.data.variant}:${parsed.data.byteLength}:${parsed.data.rawText}`
    : "";

  const [expanded, setExpanded] = useState(displayMode === "expanded");

  // 设置项实时切换或虚拟列表复用实例承载新条目时同步重置展开态，防止跨条目串态。
  useEffect(() => {
    setExpanded(displayMode === "expanded");
  }, [displayMode, itemIdentityKey]);

  const colors = props.theme.colors;
  const compact = props.layout.compact;
  const hitSlop = compact ? COMPACT_TOGGLE_HIT_SLOP : undefined;

  const styles = useMemo(
    () => ({
      wrapper: {
        marginVertical: 3,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        overflow: "hidden" as const,
      },
      bar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        paddingHorizontal: compact ? 10 : 12,
        paddingVertical: compact ? 5 : 6,
        gap: 8,
      },
      barLeft: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        minWidth: 0,
      },
      summaryText: {
        flex: 1,
        color: colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 18,
      },
      summaryHighlight: {
        flex: 1,
        color: colors.foreground,
        fontSize: 12,
        lineHeight: 18,
        fontWeight: "500" as const,
      },
      toggleButton: {
        paddingVertical: 2,
        paddingHorizontal: 6,
        borderRadius: 4,
      },
      toggleText: {
        color: colors.accent,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      previewContainer: {
        borderTopWidth: 1,
        borderTopColor: colors.border,
        backgroundColor: colors.surface0,
        paddingHorizontal: compact ? 10 : 12,
        paddingTop: 8,
        paddingBottom: 6,
        gap: 8,
      },
      previewScroll: {
        maxHeight: compact ? 240 : 280,
      },
      rawText: {
        color: colors.foreground,
        fontSize: 12,
        lineHeight: 18,
      },
      footerActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        gap: 10,
        paddingTop: 4,
        borderTopWidth: 1,
        borderTopColor: colors.border,
      },
      footerButton: {
        paddingVertical: compact ? 6 : 4,
        paddingHorizontal: 10,
        borderRadius: 6,
        backgroundColor: colors.surface1,
      },
      footerButtonText: {
        color: colors.accent,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      mergedContainer: {
        gap: 6,
        marginVertical: 3,
      },
      mergedUserText: {
        color: colors.foreground,
        fontSize: 14,
        lineHeight: 20,
      },
    }),
    [colors, compact],
  );

  if (!parsed.success) return null;
  const data = parsed.data;
  const isInPlaceMerged = data.variant === "in_place_merged" && Boolean(data.userNextMessage);

  // hidden 模式隐藏自动注入的交接摘要，但对于「切换并发送」合并消息必须保留展示用户自己的新指令。
  if (displayMode === "hidden") {
    if (!isInPlaceMerged) return null;
    return (
      <View style={styles.mergedContainer}>
        <Text selectable style={styles.mergedUserText}>
          {data.userNextMessage}
        </Text>
      </View>
    );
  }

  const { summaryText, expandLabel } = buildHandoffPromptSummary(data, compact);
  const iconColor =
    data.variant === "context_route_fallback" ? colors.statusWarning : colors.accent;
  const hasHighlightText = data.variant === "manual_handoff" && Boolean(data.userNextMessage);

  function handleCopyRaw(): void {
    void copyText(data.rawText)
      .then(() => toast.show("已复制交接 Prompt 原文", { variant: "success" }))
      .catch(() => toast.error("复制交接 Prompt 原文失败"));
  }

  const foldCard = (
    <View style={styles.wrapper}>
      <View style={styles.bar}>
        <View style={styles.barLeft}>
          <Icon name="ArrowRightLeft" size={13} color={iconColor} />
          <Text
            style={hasHighlightText ? styles.summaryHighlight : styles.summaryText}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            {summaryText}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={expanded ? "收起交接 Prompt" : expandLabel}
          hitSlop={hitSlop}
          style={styles.toggleButton}
          onPress={() => setExpanded((prev) => !prev)}
        >
          <Text style={styles.toggleText}>{expanded ? "收起 ▴" : expandLabel}</Text>
        </Pressable>
      </View>

      {expanded ? (
        <View style={styles.previewContainer}>
          <ScrollView style={styles.previewScroll} nestedScrollEnabled>
            <Text selectable style={styles.rawText}>
              {data.rawText}
            </Text>
          </ScrollView>
          <View style={styles.footerActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制原文"
              hitSlop={hitSlop}
              style={styles.footerButton}
              onPress={handleCopyRaw}
            >
              <Text style={styles.footerButtonText}>复制原文</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="收起"
              hitSlop={hitSlop}
              style={styles.footerButton}
              onPress={() => setExpanded(false)}
            >
              <Text style={styles.footerButtonText}>收起 ▴</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );

  if (isInPlaceMerged) {
    return (
      <View style={styles.mergedContainer}>
        <Text selectable style={styles.mergedUserText}>
          {data.userNextMessage}
        </Text>
        {foldCard}
      </View>
    );
  }

  return foldCard;
}

/** 供 notification transformer 输入使用的最小 notification 条目结构。 */
export interface NotificationTimelineItemLike {
  type: "notification";
  level?: "info" | "warning" | "error";
  message?: string;
}

/**
 * 创建精准过滤 AGY PreInvocation Hook 终止空回合误报告警的时间线变换器：
 * 仅精准匹配目标 warning 常量文案时转为插件条目，其余所有 notification 一律返回 undefined 原样放行。
 */
export function createHookEmptyTurnNoticeTransformer() {
  return {
    id: HOOK_EMPTY_TURN_NOTICE_TRANSFORMER_ID,
    query: { itemType: "notification" as const },
    transform({ item }: { item: NotificationTimelineItemLike; phase: "streaming" | "complete" }) {
      if (
        !item ||
        item.type !== "notification" ||
        item.level !== "warning" ||
        item.message !== AGY_EMPTY_TURN_WARNING_MESSAGE
      ) {
        return undefined;
      }
      return {
        items: [
          {
            type: "plugin" as const,
            kind: HOOK_EMPTY_TURN_NOTICE_KIND,
            version: HOOK_EMPTY_TURN_NOTICE_VERSION,
            data: {
              level: item.level,
              message: item.message,
            },
          },
        ],
      };
    },
  };
}

function resolveNoticeTimestampMs(timestamp: unknown): number {
  if (timestamp instanceof Date) return timestamp.getTime();
  if (typeof timestamp === "number") return timestamp;
  if (typeof timestamp === "string") return Date.parse(timestamp);
  return Number.NaN;
}

export type HookEmptyTurnNoticeRowProps = PluginTimelineItemProps<unknown> & {
  silentHandoff?: Pick<
    SilentHandoffController,
    "subscribeState" | "shouldSuppressEmptyTurnNotice"
  >;
};

/**
 * AGY Hook 空回合告警渲染器（纯 React Native，零 Web DOM API）：
 * - 仅在精确匹配已确认拦截毫秒时间戳，或 better-paseo-antigravity 处于 8s 在途宽限窗时返回 null 隐藏；
 * - 宽限窗到期或切换完成仍未确认时通过单次有界 setTimeout / 状态推送触发重算恢复显示，防真实 CLI 告警被吞。
 */
export function HookEmptyTurnNoticeRow(props: HookEmptyTurnNoticeRowProps) {
  const [, setTick] = useState(0);
  const parsed = hookEmptyTurnNoticeDataSchema.safeParse(props.item.data);
  const silentHandoff = props.silentHandoff;
  const timestampMs = resolveNoticeTimestampMs(props.timestamp);

  // 订阅服务端静默交接状态推送，确保确认回执落盘或宽限失效时立即收敛。
  useEffect(() => {
    if (!silentHandoff) return;
    return silentHandoff.subscribeState(() => {
      setTick((tick) => tick + 1);
    });
  }, [silentHandoff]);

  const verdict =
    parsed.success && silentHandoff
      ? silentHandoff.shouldSuppressEmptyTurnNotice(props.agentId, timestampMs)
      : { suppress: false };
  const recheckInMs = verdict.suppress ? verdict.recheckInMs : undefined;

  useEffect(() => {
    if (recheckInMs === undefined) return;
    const timer = setTimeout(() => {
      setTick((tick) => tick + 1);
    }, recheckInMs);
    return () => {
      clearTimeout(timer);
    };
  }, [props.agentId, timestampMs, recheckInMs]);

  const colors = props.theme.colors;
  const compact = props.layout.compact;

  const styles = useMemo(
    () => ({
      container: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 8,
        marginVertical: 4,
        paddingHorizontal: compact ? 10 : 12,
        paddingVertical: compact ? 7 : 8,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.statusWarning,
        backgroundColor: colors.surface1,
      },
      iconWrap: {
        paddingTop: 2,
      },
      messageText: {
        flex: 1,
        color: colors.foreground,
        fontSize: 12,
        lineHeight: 18,
      },
    }),
    [colors, compact],
  );

  if (!parsed.success) return null;
  if (verdict.suppress) return null;

  return (
    <View accessibilityRole="alert" style={styles.container}>
      <View style={styles.iconWrap}>
        <Icon name="AlertTriangle" size={14} color={colors.statusWarning} />
      </View>
      <Text selectable style={styles.messageText}>
        {parsed.data.message}
      </Text>
    </View>
  );
}
