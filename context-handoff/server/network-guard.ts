import type { TimelineEntryLike } from "./extractor";

// 已知 agy 伪装完成态断网报错正文特征（零 auto-retry 依赖，由 context-handoff 独立内置维护）。
const KNOWN_AGY_NETWORK_RE =
  /there was a network issue connecting to the server,?\s*please try again\.?/i;

// 额度/配额触顶严格错误特征（用于无 ⚠ 前缀的错误/系统提示语境，避免 "the monthly usage limit" 等正常说明文误判）。
const USAGE_LIMIT_ERROR_RE =
  /\b(?:insufficient_quota|exceeded\s+your\s+current\s+quota|credit\s+balance\s+is\s+too\s+low|out\s+of\s+credits|you(?:'ve|\s+have)?\s+(?:hit|reached|exceeded)\s+(?:your|the)\s+(?:[\w-]+\s+){0,2}(?:usage|plan|billing|token|credit|monthly|daily|weekly|hourly|api)?\s*(?:limit|quota)s?|(?:usage|plan|billing|token|monthly|daily|weekly)\s+(?:limit|quota)\s+(?:reached|exceeded|exhausted|hit)|(?:quota|credits?)\s+(?:exhausted|exceeded|depleted))\b/i;

// 带 ⚠/⚠️ 独立告警前缀时的额度触顶特征（允许更简洁的告警短语）。
const USAGE_LIMIT_WARNING_RE = new RegExp(
  `${USAGE_LIMIT_ERROR_RE.source}|\\b(?:quota\\s+exhausted|usage\\s+limit|billing\\s+limit|plan\\s+limit)\\b`,
  "i",
);

// 非 ⚠ 行中用于识别普通助手说明正文/Markdown 结构的排除模式，防止正文提及额度词组误触发。
const PROSE_USAGE_EXCLUSION_RE =
  /^(?:#{1,6}\s|[-*•>]\s|\d+[.)]\s)|\b(?:i've|i\s+have|i\s+fixed|i\s+updated|i\s+added|i\s+implemented|we\s+(?:configured|updated|fixed|added|track|enforce|support)|this\s+(?:pr|change|patch|function|handler|test|file)|example|sample|mention(?:s|ing)?)\b|\b(?:the\s+)?(?:api|server|endpoint|service|provider|backend|client|sdk|system|gateway|docs?|documentation|spec|comment|note)\s+(?:returns?|throws?|raises?|emits?|reports?|states?|notes?|explains?|defines?|documents?|describes?|handles?|checks?|tests?|verifies?|simulates?|mocks?|triggers?)\b|\b(?:insufficient_quota|usage\s+limit|out\s+of\s+credits|credit\s+balance\s+is\s+too\s+low|quota\s+(?:exhausted|exceeded|depleted))\s+(?:error\s+)?(?:means?|indicates?|occurs?|happens?|is\s+returned|is\s+thrown|is\s+raised|triggers?)\b|\b(?:returns?|throws?|raises?|occurs?|happens?|means?|indicates?|is\s+returned)\b[^.\n]*\b(?:when|if|whenever)\b|^(?:when|if|whenever)\b[^.\n]*\b(?:runs?\s+out|reaches?|hits?|exceeds?|exhausts?|is\s+(?:out|exhausted|exceeded|too\s+low))\b|\b(?:might|may|could|would|can|will)\s+(?:see|get|receive|return|hit|trigger|encounter|cause)\b|\b(?:for\s+example|e\.g\.|such\s+as|note\s+that|in\s+case\s+of|configured\s+to|designed\s+to|supposed\s+to|expected\s+to)\b/i;

// 识别结构化 JSON 错误行，避免引号错误码被剥离且不让 message 内尾随帮助语触发说明文排除。
const JSON_ERROR_LINE_RE =
  /^\s*(?:\{.*\}|"(?:error|code|error_?code|type|reason|status|message|detail)"\s*:)/i;

// 识别结构化 JSON、明确错误前缀、错误码声明或 HTTP 状态码报错行，优先于全文说明排除。
const STRUCTURED_ERROR_LINE_RE = new RegExp(
  `${JSON_ERROR_LINE_RE.source}|^\\s*(?:[a-z_]*error|err|fatal|code|error_?code|type|reason|status)\\s*[:=]|^\\s*(?:http(?:/\\d(?:\\.\\d)?)?\\s+|status(?:\\s+code)?\\s*[:=]?\\s*|error\\s+)(?:402|403|429)\\b|^\\s*(?:402|429)\\s*(?:[:=-]|too\\s+many\\s+requests\\b|payment\\s+required\\b)|^\\s*insufficient_quota(?:\\s*[:=.\\-;!]|$)`,
  "i",
);

// 识别紧跟在报错主句之后的简短帮助/重试/升级提示尾行（如 "Try again later."、"You can get more credits..."）。
const TRAILING_HELP_PHRASE =
  "(?:try\\s+again|please\\s+(?:try|check|upgrade|visit|contact|see)|for\\s+(?:more|help|details)|see\\s+|visit\\s+|learn\\s+more|upgrade\\s+|contact\\s+support|you\\s+can\\s+(?:get|add|buy|purchase|upgrade|check|view|manage|see|visit|find|top\\s+up)|https?:\\/\\/)";

const TRAILING_HELP_OR_RETRY_RE = new RegExp(`^${TRAILING_HELP_PHRASE}`, "i");

// 识别句尾或分隔符后附带的同行帮助提示（用于剥离结构化/报错主句之后的帮助语，防止 "can get" 等触发说明排除）。
const SENTENCE_TRAILING_HELP_RE = new RegExp(`[.!?;]+\\s+${TRAILING_HELP_PHRASE}.*$`, "i");
const STRUCTURED_INLINE_HELP_RE = new RegExp(
  `(?:[.!?;,]+\\s*|\\s+[-\\u2013\\u2014]\\s+|\\s+)${TRAILING_HELP_PHRASE}.*$`,
  "i",
);

export type CompletionErrorKind = "none" | "transient_network" | "usage_limit";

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

function normalizeCurlyQuotes(text: string): string {
  return text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
}

function stripInlineCitations(text: string): string {
  return text.replace(INLINE_CITATION_RE, " ");
}

function hasProseExclusionInStructuredLine(normalizedLine: string): boolean {
  // JSON 报错载荷天然属于结构化数据，仅受代码/测试错误排除约束，不受自然语言说明正则排除。
  if (JSON_ERROR_LINE_RE.test(normalizedLine)) return false;
  // 按句末/破折号分段并剥离同行帮助提示，仅对前置报错主句执行说明文排除。
  const segments = normalizedLine.split(/[.!?;]+(?:\s+|$)|\s+[-\u2013\u2014]\s+/);
  for (const rawSegment of segments) {
    const segment = rawSegment.replace(STRUCTURED_INLINE_HELP_RE, "").trim();
    if (!segment) continue;
    if (PROSE_USAGE_EXCLUSION_RE.test(segment)) return true;
    if (USAGE_LIMIT_ERROR_RE.test(segment)) return false;
  }
  return PROSE_USAGE_EXCLUSION_RE.test(normalizedLine.replace(STRUCTURED_INLINE_HELP_RE, "").trim());
}

function isPlainUsageLimitLine(trimmedLine: string): boolean {
  const normalizedLine = normalizeCurlyQuotes(trimmedLine);
  const isStructuredError = STRUCTURED_ERROR_LINE_RE.test(normalizedLine);
  if (isStructuredError) {
    if (hasProseExclusionInStructuredLine(normalizedLine)) return false;
  } else {
    const proseCheckTarget = normalizedLine.replace(SENTENCE_TRAILING_HELP_RE, "").trim();
    if (PROSE_USAGE_EXCLUSION_RE.test(proseCheckTarget || normalizedLine)) return false;
  }
  const effectiveSource = isStructuredError
    ? trimmedLine
    : stripInlineCitations(trimmedLine);
  const effective = normalizeCurlyQuotes(effectiveSource).trim();
  if (!effective || CODE_OR_TEST_EXCLUSION_RE.test(effective)) return false;
  return USAGE_LIMIT_ERROR_RE.test(effective);
}

/**
 * 对完成态助手回复进行三分类错误判定：
 * - "usage_limit": 额度/配额触顶（仅识别独立告警/系统报错及伴随简短帮助尾行的报错，排除普通助手正文语义提及）
 * - "transient_network": 独立尾行 ⚠/⚠️ 瞬态网络或服务端过载假完成告警
 * - "none": 正常完成回复
 */
export function classifyCompletionError(text: string): CompletionErrorKind {
  if (!text) return "none";
  const nonEmptyLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length === 0) return "none";

  const tailLine = nonEmptyLines[nonEmptyLines.length - 1]!;
  // 1) 先检查末条非空行是否为独立 ⚠/⚠️ 告警行（豁免引用与代码/配置提示）；影响范围：断网与额度触顶分流
  const warningMatch = tailLine.match(STANDALONE_WARNING_PREFIX_RE);
  if (warningMatch) {
    const body = warningMatch[1]!.trim();
    const effectiveBody = normalizeCurlyQuotes(stripInlineCitations(body).trim()).trim();
    if (!effectiveBody) return "none";
    if (USAGE_LIMIT_WARNING_RE.test(effectiveBody)) return "usage_limit";
    if (KNOWN_AGY_NETWORK_RE.test(effectiveBody)) return "transient_network";
    if (CODE_OR_TEST_EXCLUSION_RE.test(effectiveBody)) return "none";
    if (EXPLICIT_TRANSPORT_FAULT_RE.test(effectiveBody)) return "transient_network";
    if (CONFIG_HINT_EXCLUSION_RE.test(effectiveBody)) return "none";
    return TRANSIENT_WARNING_TAIL_RE.test(effectiveBody) ? "transient_network" : "none";
  }

  // 2) 非 ⚠ 尾行：检查末行本身是否为严格额度/配额系统报错（排除普通助手正文、列表、标题与引用）
  if (isPlainUsageLimitLine(tailLine)) {
    return "usage_limit";
  }

  // 3) 若末行是简短帮助/重试/升级说明（如 "Try again later." 或 "For more details see..."），向前回看最多 2 行主报错行
  if (nonEmptyLines.length >= 2 && tailLine.length <= 240 && TRAILING_HELP_OR_RETRY_RE.test(tailLine)) {
    const lookbackStart = Math.max(0, nonEmptyLines.length - 3);
    for (let i = nonEmptyLines.length - 2; i >= lookbackStart; i -= 1) {
      const candidate = nonEmptyLines[i]!;
      const candWarning = candidate.match(STANDALONE_WARNING_PREFIX_RE);
      if (candWarning) {
        const eff = normalizeCurlyQuotes(stripInlineCitations(candWarning[1]!.trim()).trim()).trim();
        if (eff && USAGE_LIMIT_WARNING_RE.test(eff)) return "usage_limit";
        continue;
      }
      if (candidate.length <= 320 && isPlainUsageLimitLine(candidate)) {
        return "usage_limit";
      }
    }
  }

  return "none";
}

/**
 * 独立于 auto-retry 的断网假完成文本判定守卫：
 * 仅检查末条非空行是否为独立 ⚠/⚠️ 瞬态网络/过载告警（豁免反引号/引号/列表/闭合围栏引用与普通业务/配置建议警告）。
 * 保持向后兼容：仅对 transient_network 返回 true，usage_limit 交由 classifyCompletionError 分流处理。
 */
export function isDisguisedNetworkCompletion(text: string): boolean {
  return classifyCompletionError(text) === "transient_network";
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
