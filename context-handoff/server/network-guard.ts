import type { TimelineEntryLike } from "./extractor";

// 已知 agy 伪装完成态断网报错正文特征（零 auto-retry 依赖，由 context-handoff 独立内置维护）。
const KNOWN_AGY_NETWORK_RE =
  /there was a network issue connecting to the server,?\s*please try again\.?/i;

// 独立尾行告警前缀（仅允许直接以 ⚠/⚠️ 开头后随空白，天然豁免列表、引用、反引号与引号）。
const STANDALONE_WARNING_PREFIX_RE = /^\u26A0\uFE0F?\s+(.+)$/;

// 剥离行内反引号、中文引号与成对英文引号引用片段（不含 = 后键值属性），避免说明文档或诊断示例中的引用文案误触发守卫。
const INLINE_CITATION_RE =
  /`[^`\r\n]*`|\u201C[^\u201D\r\n]*\u201D|\u2018[^\u2019\r\n]*\u2019|\u300C[^\u300D\r\n]*\u300D|\u300E[^\u300F\r\n]*\u300F|(?<=^|[\s(\[:\uFF1A\uFF08\u3010\u3001])"[^"\r\n]*"(?=$|[\s.,;:!?)\]\u3002\uFF0C\uFF1B\uFF1A\uFF01\uFF1F\uFF09\u3011\u3001])|(?<=^|[\s(\[:\uFF1A\uFF08\u3010\u3001])'[^'\r\n]*'(?=$|[\s.,;:!?)\]\u3002\uFF0C\uFF1B\uFF1A\uFF01\uFF1F\uFF09\u3011\u3001])/g;

// 代码/测试/参数校验等非传输错误豁免（优先于传输信号，防止 Increase unit test timeout 等误抑制 Handoff）。
const CODE_OR_TEST_EXCLUSION_RE =
  /\b(?:ValidationError|TypeError|SyntaxError|ReferenceError|RangeError|AssertionError|Jest|Vitest|Mocha|unit test|integration test|e2e test|schema validation)\b/i;

// 配置/人工核对建议豁免（仅当未同时命中明确传输/过载故障特征时生效，放行纯配置核对告警，同时不掩盖附带调参建议的 504 故障）。
const CONFIG_HINT_EXCLUSION_RE =
  /\b(?:requires?|needs?)\s+manual\s+(?:review|check|verification|inspection|confirmation)\b|\b(?:timeout|gateway|upstream|proxy|network)\s+(?:setting|settings|config|configuration)\b|\bincrease\b.*\btimeout\b/i;

// 匹配瞬态 HTTP 状态码（429/502/503/504），排除常见度量单位后缀，防止 "504 ms" 等配置数值误判为 HTTP 504。
const TRANSIENT_HTTP_CODE_TOKEN =
  "\\b(?:429|502|503|504)\\b(?!\\s*(?:(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|bytes?|kb|mb|gb|tb|px|pt|em|rem)\\b|%))";

// 匹配超时故障语义（排除 timeout setting/config/configuration/manual review 等配置说明语境）。
const TIMEOUT_EVENT_TOKEN =
  "(?:timed?\\s+out\\b|timeout\\b(?!\\s+(?:setting|settings|config|configuration|option|options|parameter|parameters|threshold|thresholds|value|values|policy|policies)\\b))";

// 明确传输/过载故障特征：优先于配置提示词组生效，防止明确 504/429/断连等告警附带配置说明时误放行 Handoff。
const EXPLICIT_TRANSPORT_FAULT_RE = new RegExp(
  `(?:${TRANSIENT_HTTP_CODE_TOKEN}|\\bbad gateway\\b|\\bgateway\\s+${TIMEOUT_EVENT_TOKEN}|\\bservice unavailable\\b|\\btemporarily unavailable\\b|\\btemporary(?: server)? overload\\b|\\bserver overload\\b|\\brate[_ ]limit(?:ed|ing)?\\b|\\btoo many requests\\b|\\bconnection (?:reset|closed|lost|dropped|aborted|refused)\\b|\\bsocket hang up\\b|\\bfetch failed\\b|\\bstream disconnected\\b|\\bbroken pipe\\b|\\bnetwork error\\b|\\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH)\\b|\\b(?:upstream|gateway|proxy|server|connection|socket|network|request|tls|ssl)\\b[^.\\n]{0,40}\\b${TIMEOUT_EVENT_TOKEN})`,
  "i",
);

// 独立告警尾行瞬态网络/过载语义特征（timeout/upstream/gateway 均需伴随瞬态故障或不可用上下文）。
const TRANSIENT_WARNING_TAIL_RE = new RegExp(
  `(?:network issue|connecting to the server|temporary(?: server)? overload|server overload|overloaded|temporarily unavailable|service unavailable|rate limit|too many requests|try again(?:\\s+later)?|retry later|\\b(?:network|transport|upstream|gateway|proxy|server|api|http|grpc|tls|ssl|socket|request|connection|stream|fetch|client|read|write|connect)\\b[^.\\n]{0,40}\\b${TIMEOUT_EVENT_TOKEN}|\\b${TIMEOUT_EVENT_TOKEN}[^.\\n]{0,40}\\b(?:network|transport|upstream|gateway|proxy|server|api|http|grpc|tls|ssl|socket|request|connection|stream|connecting)\\b|\\bupstream\\b[^.\\n]{0,40}\\b(?:error|failed|failure|unavailable|overload(?:ed)?|reset|closed|disconnect(?:ed)?|refused|unreachable|${TIMEOUT_EVENT_TOKEN})|\\b(?:gateway|proxy)\\b[^.\\n]{0,40}\\b(?:error|failed|failure|unavailable|overload(?:ed)?|unreachable|bad gateway|${TIMEOUT_EVENT_TOKEN})|\\bbad gateway\\b|connection (?:reset|closed|lost|dropped|aborted|refused)|socket hang up|fetch failed|stream disconnected|${TRANSIENT_HTTP_CODE_TOKEN}|\\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\\b)`,
  "i",
);

function stripInlineCitations(text: string): string {
  return text.replace(INLINE_CITATION_RE, " ");
}

/**
 * 独立于 auto-retry 的断网假完成文本判定守卫：
 * 仅检查末条非空行是否为独立 ⚠/⚠️ 瞬态网络/过载告警（豁免反引号/引号/列表/闭合围栏引用与普通业务/配置建议警告）。
 */
export function isDisguisedNetworkCompletion(text: string): boolean {
  if (!text) return false;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const match = trimmed.match(STANDALONE_WARNING_PREFIX_RE);
    if (!match) return false;
    const body = match[1]!.trim();
    const effectiveBody = stripInlineCitations(body).trim();
    if (!effectiveBody) return false;
    if (KNOWN_AGY_NETWORK_RE.test(effectiveBody)) return true;
    if (CODE_OR_TEST_EXCLUSION_RE.test(effectiveBody)) return false;
    if (EXPLICIT_TRANSPORT_FAULT_RE.test(effectiveBody)) return true;
    if (CONFIG_HINT_EXCLUSION_RE.test(effectiveBody)) return false;
    return TRANSIENT_WARNING_TAIL_RE.test(effectiveBody);
  }
  return false;
}

/**
 * 从当前回合的时间线条目中提取最后一条非空 assistant_message 文本（忽略尾随空白文本块）。
 */
export function findLastNonEmptyAssistantText(
  entries: readonly TimelineEntryLike[],
  turnId: string,
): string | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry) continue;
    if (entry.turnId && entry.turnId !== turnId) continue;
    if (
      entry.item.type === "assistant_message" &&
      typeof entry.item.text === "string" &&
      entry.item.text.trim().length > 0
    ) {
      return entry.item.text;
    }
  }
  return null;
}
