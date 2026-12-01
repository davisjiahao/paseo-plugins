import type { AgentTaskItem, AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { SubagentSnapshotLike } from "./subagents";

// 原因：定义纯函数规则引擎输入条目形状，兼容裸 AgentTimelineItem 与外层 TimelineEntry（含 turnId/timestamp）；业务背景：前后端共用零 Token 规则计算；影响范围：shared/hud-rules.ts。
export interface HudTimelineEntry {
  readonly item: AgentTimelineItem;
  readonly turnId?: string | null;
  readonly timestamp?: string | number | null;
}

export type HudTimelineInputItem = AgentTimelineItem | HudTimelineEntry;

export type LoopPattern = "same" | "pingpong" | "rotation" | "contract";
export type LiveIssueKind = "looping" | "stuck" | "repeat_fail" | "slow_tool" | "todo_drift";
export type LiveIssueSeverity = "high" | "warning" | "info";

// 原因：定义结构化 LiveIssue 告警对象（含稳定 key 供 dismiss 与自动 Steer 去重）；业务背景：支撑客户端折叠状态机与服务端自动 Steer；影响范围：client 与 server。
export interface LiveIssue {
  readonly kind: LiveIssueKind;
  readonly severity: LiveIssueSeverity;
  readonly key: string;
  readonly text: string;
  readonly pattern?: LoopPattern;
  readonly tool?: string | null;
  readonly count?: number;
  readonly toolRunning?: boolean;
  readonly evidence?: readonly string[];
}

export interface ToolStep {
  readonly callId: string;
  readonly turnId: string | null;
  readonly name: string;
  readonly input: string;
  readonly output: string;
  readonly status: "running" | "completed" | "failed" | "canceled";
  readonly errorText: string;
  readonly label: string;
  readonly at: number;
  readonly durationMs: number | null;
}

export interface LoopFinding {
  readonly pattern: LoopPattern;
  readonly count: number;
  readonly tool: string;
  readonly evidence: readonly string[];
  readonly key: string;
}

export interface SlowToolSignal {
  readonly callId: string;
  readonly name: string;
  readonly elapsedMs: number;
  readonly text: string;
}

export interface RepeatedFailSignal {
  readonly name: string;
  readonly shortLabel: string;
  readonly count: number;
  readonly key: string;
  readonly text: string;
}

export interface TestStatusSignal {
  readonly command: string;
  readonly status: "running" | "completed" | "failed";
  readonly text: string;
}

export interface EvaluateSessionHudInput {
  readonly items: readonly HudTimelineInputItem[];
  readonly firstSeenAt?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  readonly activeSubagents?: readonly Pick<SubagentSnapshotLike, "id" | "status" | "archivedAt" | "background">[];
  readonly agentStatus?: "initializing" | "idle" | "running" | "error" | "closed";
  readonly updatedAt?: string | number | null;
  readonly lastActivityAt?: string | number | null;
  readonly activeTurnId?: string | null;
  readonly nowMs?: number;
}

export interface SessionHudEvaluation {
  readonly liveIssues: readonly LiveIssue[];
  readonly activeHighIssues: readonly LiveIssue[];
  readonly slowTools: readonly SlowToolSignal[];
  readonly repeatedFails: readonly RepeatedFailSignal[];
  readonly stallMs: number | null;
  readonly stuckText: string | null;
  readonly testStatus: TestStatusSignal | null;
  readonly todos: readonly AgentTaskItem[];
  readonly hasIncompleteTodo: boolean;
  readonly todoDrift: boolean;
  readonly hasActiveAlert: boolean;
  readonly efficiencyBits: readonly string[];
}

// 原因：导出规则阈值常量，融合自 session-hud.ts 与 live-issue.ts；业务背景：03 §3.3 与 04 TC-SD001-01/02 精确锁定阈值；影响范围：规则评估。
export const LOOP_SAME = 4;
export const LOOP_WINDOW = 12;
export const LOOP_WINDOW_DISTINCT = 2;
export const LOOP_ROTATION_WINDOW = 16;
export const LOOP_ROTATION_DISTINCT = 4;
export const LOOP_CONTRACT = 3;
export const PACED_MS = 30_000;
export const LOOP_FINAL_SAME = 30;
export const LOOP_FINAL_MS = 60 * 60_000;
export const STUCK_MS = 10 * 60_000;
export const STUCK_TOOL_MS = 45 * 60_000;
export const SLOW_TOOL_MS = 20_000;
export const REPEAT_FAIL_THRESHOLD = 2;
export const REPEAT_FAIL_WINDOW = 20;
export const DRIFT_WINDOW = 12;
export const TEST_COMMAND_RE =
  /\b(test|pytest|jest|vitest|gradle\w*|mvn|npm\s+(?:run\s+)?test|compileJava|go\s+test|cargo\s+test)\b/;

const EVIDENCE_LIMIT = 6;
const FIELD_MAX = 2_000;
const HIGH_SEVERITY_KINDS = new Set<LiveIssueKind>(["looping", "stuck", "repeat_fail"]);

const POLLING_TOOLS = new Set([
  "TaskOutput",
  "BashOutput",
  "write_stdin",
  "wait",
  "sleep",
  "collab:wait",
  "KillShell",
]);

// 原因：在轮询豁免命令中同步覆盖 sleep、tail 与 paseo wait；业务背景：满足 TC-SD001-02 豁免规范，避免等待子任务时误报打转；影响范围：isPolling。
const POLLING_COMMAND_RE =
  /^\s*(?:sleep\s+\d+(?:\.\d+)?[smh]?|(?:\/usr\/bin\/|\/bin\/)?tail\s+(?:(?:-\d+|-n\s*\d+|-f)\s+)*[\w./@%+=,:-]+\.(?:log|out|txt)|paseo\s+wait(?:\s+.*)?)\s*$/;

// 原因：统一匹配工具契约与参数校验失败文本（覆盖 Edit/Write/Read 及 shell/other 缺失参数错误）；业务背景：满足 TC-SD001-02 contract×3 规则；影响范围：contractCategory。
const CONTRACT_PATTERNS: readonly { category: string; pattern: RegExp }[] = [
  {
    category: "missing",
    pattern: /required parameter[\s\S]{0,80}\bmissing\b|missing required parameter|参数缺失|缺少必要参数/i,
  },
  {
    category: "stale",
    pattern: /string to replace not found|old_string[\s\S]{0,60}not found/i,
  },
  {
    category: "ambiguous",
    pattern: /found \d+ matches of the string/i,
  },
  {
    category: "same",
    pattern: /old_string and new_string are exactly the same|no changes to make/i,
  },
  {
    category: "invalid_args",
    pattern: /invalid[_\s]+(?:argument|arguments|parameter|params)|unknown option|unrecognized option/i,
  },
];

// 原因：在纯函数层内置轻量脱敏正则（支持 Authorization/Bearer/sk-/带空格分号的成对引号凭据/空格分隔 CLI 敏感旗标与内联 kv），且保留换行以便先于 shell 切分执行；业务背景：闭合 CR P1-6 HUD 凭据脱敏顺序漏洞；影响范围：HUD 脱敏全链路。
const HUD_AUTH_HEADER_RE =
  /(\bAuthorization\s*[:=]\s*(?:(?:Bearer|Basic|Token|Digest)\s+)?)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|([^\s"',;}\r\n]+))/gi;
const HUD_QUOTED_SECRET_KV_RE =
  /((?:--?)?(?:[A-Za-z0-9_-]*[_-])?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|password|passwd|pwd|secret)\b\s*[:=]\s*)(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/gi;
// CR P1-6：普通脱敏、失败回显和命令投影共用敏感选项，避免短选项或请求头只在部分路径被遮盖。
const HUD_SECRET_FLAG = /(?:--?(?:[A-Za-z0-9_-]*[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|password|passwd|pwd|secret|key|auth|authorization|header|cookie|cred|user)|-[pHu])/;
// 等号形式优先匹配，避免旗标与等号之间的空白被误认成值的起点。
const HUD_SECRET_FLAG_PREFIX = "(?:^|[\\s;|&(])" + HUD_SECRET_FLAG.source + "(?:\\s*=\\s*|\\s+)";
const HUD_FLAG_SECRET_RE = new RegExp(
  "(" + HUD_SECRET_FLAG_PREFIX + ")" + String.raw`(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(?!--)([^\s"'\x60;&|<>()\r\n]+))`,
  "gi",
);
const HUD_INLINE_REDACT_RE =
  /((?:--?)?(?:[A-Za-z0-9_-]*[_-])?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|password|passwd|pwd|secret)\b\s*[:=]\s*)([^\s"',;}\r\n]{2,})/gi;
const HUD_BEARER_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{6,})/gi;
const HUD_SK_RE = /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g;
// 失败回显可能在采集端已截短。复用敏感选项前缀，带引号的值缺闭引号时遮盖到输入末尾。
const HUD_ERROR_QUOTED_SECRET_RE = new RegExp(
  "(" + HUD_SECRET_FLAG_PREFIX + "|" +
    /\bAuthorization\s*[:=]\s*(?:(?:Bearer|Basic|Token|Digest)\s+)?|\bBearer\s+|(?:--?)?(?:[A-Za-z0-9_-]*[_-])?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|password|passwd|pwd|secret)\b(?:\s*[:=]\s*|\s+)/.source +
    ")" + String.raw`(["'])(?:\\(?:[\s\S]|$)|(?!\2)[^\\])*(?:\2|$)`,
  "gi",
);

// CR P1-6：在安全投影和摘要截断前遮盖凭据，避免分号或长值的残片进入 HUD。
function redactHudSecrets(raw: string, isErrorOutput = false): string {
  const isAlreadyRedacted = (val: string): boolean =>
    !val || val === "[REDACTED]" || val === "undefined" || val === "null";
  // 容错只用于展示错误回显，避免给语法不完整的原始 Shell 命令补上闭引号。
  const source = isErrorOutput ? raw.replace(HUD_ERROR_QUOTED_SECRET_RE, "$1$2[REDACTED]$2") : raw;
  return source
    .replace(
      HUD_AUTH_HEADER_RE,
      (match, prefix: string, dqVal?: string, sqVal?: string, bareVal?: string) => {
        if (dqVal !== undefined) {
          return isAlreadyRedacted(dqVal) ? match : `${prefix}"[REDACTED]"`;
        }
        if (sqVal !== undefined) {
          return isAlreadyRedacted(sqVal) ? match : `${prefix}'[REDACTED]'`;
        }
        if (bareVal !== undefined && !isAlreadyRedacted(bareVal)) {
          return `${prefix}[REDACTED]`;
        }
        return match;
      },
    )
    .replace(HUD_BEARER_RE, "$1[REDACTED]")
    .replace(HUD_SK_RE, "[REDACTED]")
    .replace(HUD_QUOTED_SECRET_KV_RE, (match, prefix: string, dqVal?: string, sqVal?: string) => {
      const quote = dqVal !== undefined ? '"' : "'";
      const val = dqVal ?? sqVal ?? "";
      if (isAlreadyRedacted(val)) return match;
      return `${prefix}${quote}[REDACTED]${quote}`;
    })
    .replace(
      HUD_FLAG_SECRET_RE,
      (match, prefix: string, dqVal?: string, sqVal?: string, bareVal?: string) => {
        if (dqVal !== undefined) {
          return isAlreadyRedacted(dqVal) ? match : `${prefix}"[REDACTED]"`;
        }
        if (sqVal !== undefined) {
          return isAlreadyRedacted(sqVal) ? match : `${prefix}'[REDACTED]'`;
        }
        if (bareVal !== undefined && !isAlreadyRedacted(bareVal)) {
          return `${prefix}[REDACTED]`;
        }
        return match;
      },
    )
    .replace(HUD_INLINE_REDACT_RE, (match, prefix: string, val: string) => {
      if (isAlreadyRedacted(val)) return match;
      return `${prefix}[REDACTED]`;
    });
}

// 原因：匹配纯子 Agent 派发/等待命令与非测试外壳语句，防止参数文本含 test 字样时被误判为测试命令；业务背景：修复主 HUD 首行误报 ✓✓ PROMPT=$(cat <<'EOF' ... 通过；影响范围：extractEffectiveTestCommand。
const NON_TEST_DISPATCH_COMMAND_RE =
  /^(?:(?:\S*\/)?paseo-profile-run|(?:\S*\/)?paseo\s+(?:run|send|wait|ls|status|attach|kill|archive))\b/i;
const SHELL_ENV_ASSIGNMENT_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const NON_TEST_BUILTIN_EXEC_RE = /^(?:export|echo|printf|cat|rg|grep|git|sed|awk|curl|test|\[)$/i;
const DIRECT_TEST_RUNNER_RE = /^(?:pytest|jest|vitest|mocha|playwright)$/i;
const GRADLE_EXEC_RE = /^gradle\w*$/i;
const MAVEN_EXEC_RE = /^mvnw?$/i;
const PKG_MANAGER_EXEC_RE = /^(?:npm|pnpm|yarn|bun)$/i;
const PKG_RUNNER_EXEC_RE = /^(?:npx|pnpx|bunx)$/i;
const PYTHON_EXEC_RE = /^python(?:\d+(?:\.\d+)?)?$/i;
// HUD 命令投影丢弃与脱敏共用的旗标和它的空格分隔值。
const SENSITIVE_ARG_FLAG_RE = new RegExp("^" + HUD_SECRET_FLAG.source + "$", "i");
const SAFE_TEST_VALUE_FLAG_RE =
  /^(?:--tests?|--filter|--grep|--test-name-pattern|--reporter|-k|-t|-m|-c|--config|--project|-w|--workspace)$/i;
const SAFE_TEST_BOOL_FLAG_RE =
  /^(?:--info|--run|--verbose|--bail|--coverage|--watchAll=false|--watch=false|--no-watch|-v|-x|-q)$/i;
const SAFE_TEST_ARG_TOKEN_RE = /^[A-Za-z0-9._:@/-]+$/;
const SAFE_TEST_FILE_HINT_RE = /\.(?:test|spec)\.[A-Za-z0-9]+$|^tests?\//i;
const TEST_COMMAND_MAX_LEN = 60;

// 原因：引号感知剥离 shell 命令中的 << / <<- heredoc 正文，同时严格放行 <<< here-string 单行输入不吞后续行；业务背景：闭合 CR P1-5 here-string 漏报与 heredoc 误报；影响范围：extractEffectiveTestCommand。
function stripShellHeredocs(raw: string): string | null {
  const lines = raw.split("\n");
  const kept: string[] = [];
  const delimiters: { value: string; stripTabs: boolean }[] = [];
  let quote: "'" | '"' | null = null;
  let inBackticks = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "");
    const active = delimiters[0];
    if (active) {
      // POSIX 仅允许 <<- 剥离行首 Tab，普通 heredoc 的空白与尾部空格均属于正文。
      if ((active.stripTabs ? line.replace(/^\t+/, "") : line) === active.value) delimiters.shift();
      continue;
    }

    let start = 0;
    let commandLine = "";
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      // 反引号内的文本不属于外层命令，保留原文交给词法器判定完整性。
      if (inBackticks) {
        if (ch === "\\") i += 1;
        else if (ch === "`") inBackticks = false;
        continue;
      }
      if (quote === "'") {
        if (ch === "'") quote = null;
        continue;
      }
      if (quote === '"') {
        if (ch === "\\" && i + 1 < line.length) {
          i += 1;
          continue;
        }
        if (ch === '"') quote = null;
        else if (ch === "`") inBackticks = true;
        continue;
      }
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === "`") {
        inBackticks = true;
        continue;
      }
      if (ch === "#") {
        // 原因：行内非引号注释后的 << 不构成真实 heredoc；业务背景：防止注释吞后续命令；影响范围：stripShellHeredocs。
        if (i === 0 || /\s/.test(line[i - 1]!)) {
          break;
        }
      }
      if (ch === "<") {
        // 原因：严格区分 <<< here-string 与 << / <<- heredoc，遇到 <<< 跳过整个三字符运算符并保留当前行及后续行；业务背景：闭合 CR P1-5 cat <<<fixture\nnpm test 漏报；影响范围：stripShellHeredocs。
        if (line[i + 1] === "<" && line[i + 2] === "<") {
          i += 2;
          continue;
        }
        if (line[i + 1] === "<") {
          // CR P1-5：终止词可含普通标点，正文中的同名前缀不能提前结束 heredoc。
          const heredocMatch = line.slice(i).match(/^<<(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|([^ \t;&|<>()'"\\`]+))(?=$|[ \t;&|<>()])/);
          if (heredocMatch) {
            // 仅移除重定向本身，同行后缀仍须参与词法校验，终止符只从后续整行匹配。
            const value = (heredocMatch[2] ?? heredocMatch[3] ?? heredocMatch[4])!;
            delimiters.push({ value, stripTabs: heredocMatch[1] === "-" });
            commandLine += `${line.slice(start, i)} `;
            start = i + heredocMatch[0].length;
            i = start - 1;
          }
        }
      }
    }

    kept.push(commandLine + line.slice(start));
  }

  // 未见终止行时整条记录不完整，省略其中所有测试投影。
  return delimiters.length > 0 ? null : kept.join("\n");
}

interface ShellLexToken {
  readonly value: string;
  readonly quoted: boolean;
}

interface ShellLexSegment {
  readonly tokens: readonly ShellLexToken[];
  readonly valid: boolean;
}

// 原因：词法识别单/双引号与引号外 shell 控制运算符（;、&&、||、|、\n），将命令拆分为可信 token 片段并标记未闭合引号等不可靠片段；业务背景：闭合 CR P1-5 引号参数内测试词误报与不可靠片段省略展示；影响范围：extractEffectiveTestCommand。
function lexShellSegments(raw: string): ShellLexSegment[] | null {
  const segments: ShellLexSegment[] = [];
  let currentTokens: ShellLexToken[] = [];
  let currentBuf = "";
  let currentTokenStarted = false;
  let currentTokenQuoted = false;
  let quote: "'" | '"' | null = null;
  let inBackticks = false;
  let segmentValid = true;

  const flushToken = (): void => {
    if (currentTokenStarted) {
      currentTokens.push({ value: currentBuf, quoted: currentTokenQuoted });
      currentBuf = "";
      currentTokenStarted = false;
      currentTokenQuoted = false;
    }
  };

  const flushSegment = (): void => {
    flushToken();
    if (currentTokens.length > 0 || !segmentValid) {
      segments.push({ tokens: currentTokens, valid: segmentValid });
      currentTokens = [];
    }
    segmentValid = true;
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    // 反引号内的分隔符不切分外层命令，只有配对后才能继续检查其他片段。
    if (inBackticks) {
      if (ch === "\\") i += 1;
      else if (ch === "`") inBackticks = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        currentBuf += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          currentBuf += next;
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        quote = null;
      } else if (ch === "`") {
        inBackticks = true;
        segmentValid = false;
      } else {
        currentBuf += ch;
      }
      continue;
    }

    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === "\n") {
        // 原因：支持反斜杠续行符；业务背景：避免多行测试命令被错误截断；影响范围：lexShellSegments。
        i += 1;
        continue;
      }
      currentTokenStarted = true;
      currentBuf += next;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      currentTokenStarted = true;
      currentTokenQuoted = true;
      continue;
    }
    if (ch === "`") {
      // 原因：遇到反引号命令替换视为无法可靠解析的复杂片段并标记失效；业务背景：闭合 CR P1-5 不可靠片段省略命令展示；影响范围：lexShellSegments。
      inBackticks = true;
      segmentValid = false;
      currentTokenStarted = true;
      continue;
    }
    if (ch === "#" && !currentTokenStarted) {
      while (i < raw.length && raw[i] !== "\n") {
        i += 1;
      }
      if (i < raw.length && raw[i] === "\n") {
        flushSegment();
      }
      continue;
    }
    if (ch === "\n" || ch === ";") {
      flushSegment();
      continue;
    }
    if (ch === "&" && raw[i + 1] === "&") {
      flushSegment();
      i += 1;
      continue;
    }
    if (ch === "|") {
      flushSegment();
      if (raw[i + 1] === "|") {
        i += 1;
      }
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushToken();
      continue;
    }
    currentTokenStarted = true;
    currentBuf += ch;
  }

  // 任何未闭合引号使整条命令不可解释，已识别的前段测试也一并省略。
  if (quote !== null || inBackticks) return null;
  flushSegment();
  return segments;
}

function commandBasename(execToken: string): string {
  const idx = execToken.lastIndexOf("/");
  return idx >= 0 ? execToken.slice(idx + 1) : execToken;
}

function isSafeDisplayToken(token: ShellLexToken): boolean {
  if (token.quoted) return false;
  const val = token.value;
  if (!val || val.includes("[REDACTED]") || val.includes("=")) return false;
  if (/^sk-|^Bearer$/i.test(val)) return false;
  return SAFE_TEST_ARG_TOKEN_RE.test(val);
}

// CR P1-5：按 node --help 识别占用下一词元的常见 Node 选项，避免把值误当成脚本入口。
const NODE_OPTIONS_WITH_VALUE = new Set([
  "-r", "-e", "-C", "-p", "--require", "--import", "--loader", "--experimental-loader",
  "--eval", "--print", "--conditions", "--env-file", "--env-file-if-exists", "--input-type",
  "--title", "--diagnostic-dir", "--redirect-warnings",
  "--cpu-prof-dir", "--cpu-prof-name", "--cpu-prof-interval",
  "--heap-prof-dir", "--heap-prof-name", "--heap-prof-interval",
  "--report-directory", "--report-dir", "--report-filename", "--report-signal",
  "--test-name-pattern", "--test-skip-pattern", "--test-reporter", "--test-reporter-destination",
  "--test-shard", "--test-concurrency", "--test-timeout", "--test-isolation", "--experimental-test-isolation",
  "--test-coverage-branches", "--test-coverage-functions", "--test-coverage-lines",
  "--test-coverage-exclude", "--test-coverage-include",
]);

// 原因：仅投影安全测试程序名、安全子命令与安全路径/测试选择器参数，彻底丢弃敏感旗标与可疑值参数；业务背景：闭合 CR P1-6 安全展示边界；影响范围：extractEffectiveTestCommand。
function projectSafeTestCommand(rawTokens: readonly ShellLexToken[]): string | null {
  let idx = 0;
  // 原因：剥离前置环境变量赋值及 env 包装命令，定位真实可执行程序；业务背景：区分真实测试命令与纯变量赋值；影响范围：projectSafeTestCommand。
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (!tok.quoted && SHELL_ENV_ASSIGNMENT_TOKEN_RE.test(tok.value)) {
      idx += 1;
      continue;
    }
    if (!tok.quoted && commandBasename(tok.value) === "env") {
      idx += 1;
      continue;
    }
    break;
  }
  const tokens = rawTokens.slice(idx);
  if (tokens.length === 0) return null;

  const execToken = tokens[0]!;
  if (execToken.quoted || !execToken.value) return null;
  const execRaw = execToken.value;
  const base = commandBasename(execRaw);
  if (NON_TEST_BUILTIN_EXEC_RE.test(base)) return null;

  const headPair = tokens[1] && !tokens[1].quoted ? `${execRaw} ${tokens[1].value}` : execRaw;
  if (NON_TEST_DISPATCH_COMMAND_RE.test(headPair)) return null;

  let prefix: string[] | null = null;
  let restStart = 1;

  if (PKG_MANAGER_EXEC_RE.test(base)) {
    const sub = tokens[1];
    if (!sub || sub.quoted) return null;
    if (sub.value === "test") {
      prefix = [execRaw, "test"];
      restStart = 2;
    } else if (sub.value === "run") {
      const script = tokens[2];
      if (!script || script.quoted || !/\btest\b|test/i.test(script.value) || !isSafeDisplayToken(script)) {
        return null;
      }
      prefix = [execRaw, "run", script.value];
      restStart = 3;
    } else if (sub.value === "exec" || sub.value === "dlx") {
      const runner = tokens[2];
      if (!runner || runner.quoted || !DIRECT_TEST_RUNNER_RE.test(commandBasename(runner.value))) {
        return null;
      }
      prefix = [execRaw, sub.value, runner.value];
      restStart = 3;
    } else {
      return null;
    }
  } else if (PKG_RUNNER_EXEC_RE.test(base)) {
    let runnerIdx = 1;
    while (runnerIdx < tokens.length && !tokens[runnerIdx]!.quoted && /^-(?:y|-yes|-no-install)$/.test(tokens[runnerIdx]!.value)) {
      runnerIdx += 1;
    }
    const runner = tokens[runnerIdx];
    if (!runner || runner.quoted || !DIRECT_TEST_RUNNER_RE.test(commandBasename(runner.value))) {
      return null;
    }
    prefix = [execRaw, runner.value];
    restStart = runnerIdx + 1;
  } else if (DIRECT_TEST_RUNNER_RE.test(base)) {
    prefix = [execRaw];
    restStart = 1;
  } else if (GRADLE_EXEC_RE.test(base)) {
    const hasTestTask = tokens
      .slice(1)
      .some((t) => !t.quoted && !t.value.startsWith("-") && /(?:test|check|compileJava)/i.test(t.value));
    if (!hasTestTask) return null;
    prefix = [execRaw];
    restStart = 1;
  } else if (MAVEN_EXEC_RE.test(base)) {
    const hasTestGoal = tokens
      .slice(1)
      .some((t) => !t.quoted && !t.value.startsWith("-") && /(?:test|verify|compile)/i.test(t.value));
    if (!hasTestGoal) return null;
    prefix = [execRaw];
    restStart = 1;
  } else if ((base === "go" || base === "cargo") && tokens[1] && !tokens[1].quoted && tokens[1].value === "test") {
    prefix = [execRaw, "test"];
    restStart = 2;
  } else if (base === "node") {
    // Node 选项只出现在脚本入口之前。带值选项消耗下一个 token，等号形式已内联值。
    let testFlagIdx = 1;
    for (; testFlagIdx < tokens.length; testFlagIdx += 1) {
      const value = tokens[testFlagIdx]!.value;
      if (value === "--test") break;
      if (!value.startsWith("-") || value === "--" || value === "-") return null;
      // 带值选项的下一个词元即使写作 --test，也仍然属于选项值。
      if (NODE_OPTIONS_WITH_VALUE.has(value)) {
        testFlagIdx += 1;
      }
    }
    if (testFlagIdx >= tokens.length) return null;
    prefix = [execRaw, "--test"];
    restStart = testFlagIdx + 1;
  } else if (
    PYTHON_EXEC_RE.test(base) &&
    tokens[1] &&
    !tokens[1].quoted &&
    tokens[1].value === "-m" &&
    tokens[2] &&
    !tokens[2].quoted &&
    /^(?:pytest|unittest)$/i.test(tokens[2].value)
  ) {
    prefix = [execRaw, "-m", tokens[2].value];
    restStart = 3;
  } else {
    return null;
  }

  const safeParts: string[] = [...prefix];
  for (let i = restStart; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const val = tok.value;
    if (!val || val === "--") continue;
    if (val.includes("[REDACTED]") || val.includes("=")) continue;
    if (SENSITIVE_ARG_FLAG_RE.test(val)) {
      // 原因：丢弃敏感旗标及其空格分隔的参数值，防止凭据残片进入 HUD；业务背景：闭合 CR P1-6；影响范围：projectSafeTestCommand。
      i += 1;
      continue;
    }
    if (!tok.quoted && SAFE_TEST_BOOL_FLAG_RE.test(val)) {
      safeParts.push(val);
      continue;
    }
    if (!tok.quoted && SAFE_TEST_VALUE_FLAG_RE.test(val)) {
      const nextTok = tokens[i + 1];
      if (nextTok && isSafeDisplayToken(nextTok) && !nextTok.value.startsWith("-")) {
        safeParts.push(val, nextTok.value);
        i += 1;
      }
      continue;
    }
    if (!tok.quoted && val.startsWith("-")) {
      // 原因：未知选项默认丢弃；若紧随其后的非选项值不像安全测试文件路径，一并丢弃以防未知凭据旗标泄漏值；业务背景：闭合 CR P1-6；影响范围：projectSafeTestCommand。
      const nextTok = tokens[i + 1];
      if (nextTok && !nextTok.value.startsWith("-") && !SAFE_TEST_FILE_HINT_RE.test(nextTok.value)) {
        i += 1;
      }
      continue;
    }
    if (isSafeDisplayToken(tok)) {
      safeParts.push(val);
    }
  }

  const compact = sanitizeHudLine(safeParts.join(" ")).slice(0, TEST_COMMAND_MAX_LEN).trim();
  return compact || null;
}

// CR P1-5/P1-6：先排除 heredoc 正文并校验原始命令，再脱敏和切分，避免替换掩盖不完整的 Shell 语法。
export function extractEffectiveTestCommand(cmdRaw: string): string | null {
  if (!cmdRaw || !cmdRaw.trim()) return null;
  // 正文可包含任意引号。词法器只检查剥离正文后的原始命令，未闭合时省略整条 HUD 测试投影。
  const withoutHeredoc = stripShellHeredocs(cmdRaw);
  if (withoutHeredoc === null || lexShellSegments(withoutHeredoc) === null) return null;
  // 仍以脱敏后的词元构造展示内容，确保凭据内的空格和分号不进入 HUD。
  const segments = lexShellSegments(redactHudSecrets(withoutHeredoc));
  if (segments === null) return null;
  let matchedCommand: string | null = null;

  for (const segment of segments) {
    if (!segment.valid || segment.tokens.length === 0) continue;
    const projected = projectSafeTestCommand(segment.tokens);
    if (projected) {
      matchedCommand = projected;
    }
  }

  return matchedCommand;
}

// 原因：识别小模型在无真实阻塞时输出的否定/过程性假阻塞分句，按分句/转折拆解剔除假阻塞并保留真实阻塞；业务背景：闭合 CR P1-4 否定前缀吞掉后半句真实阻塞；影响范围：server/summarizer.ts、client/web.ts、index.client.tsx。
const NO_BLOCKED_EXACT_RE =
  /^(?:none|null|n\/a|na|nil|no\s+blockers?|no\s+blocking(?:\s+issues?)?|nothing\s+blocked|无|无阻塞|暂无|暂无阻塞|没有|没有阻塞|目前无阻塞|当前无阻塞|尚无阻塞|暂未阻塞|未阻塞)[。！!；;，,.\s]*$/i;
const NO_BLOCKED_CLAUSE_RE =
  /^(?:未观察到|未发现|暂未发现|未检测到|未出现|暂无|目前无|当前无|暂时无|尚无|没有|无)(?:任何|明显|明确|实质性?)?(?:阻塞|阻断|卡点)(?:项|点|问题|情况)?$/i;
const NO_BLOCKED_TRIGGER_RE =
  /(?:(?:未观察到|未发现|暂未发现|未检测到|未出现|暂无|目前无|当前无|暂时无|尚无|没有|无)(?:任何|明显|明确|实质性?)?(?:阻塞|阻断|卡点)|no\s+blockers?|no\s+blocking(?:\s+issues?)?|nothing\s+blocked)/i;
const LEADING_TRANSITION_RE =
  /^(?:但是|但|不过|然而|只是|唯独|并且|且|同时|而|however|but|yet)\s*/i;
const RUNNING_PROCESS_EXCUSE_RE =
  /(?:正在对|正在执行|正在运行|正在处理|正在进行|仍在执行|仍在运行|仍在处理|仍在进行|工具仍在|尚未完成|还未完成|编辑尚未完成|尚未返回|还未返回|等待.{0,12}(?:返回|完成结果)|执行中|运行中|处理中|进行中|in\s+progress|still\s+running)/i;
const REAL_BLOCKED_HINT_RE =
  /(?:等待用户|待用户|等待批准|待批准|待审批|等待审批|需要确认|请确认|权限不足|无权限|拒绝|报错|失败|超时|缺少凭据|无法连接|不可用|被占用|缺失|403|401|500|502|503|504|waiting\s+for\s+user|approval|permission\s+denied|failed|error|timeout)/i;

/** 清洗摘要中的 blocked 文本：按分句剔除明确无阻塞否定句与纯工具运行过程描述，保留后续分句中的真实阻塞描述。 */
export function normalizeBlockedText(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (!trimmed) return null;

  const core = trimmed.replace(/^(?:⛔|⚠️|⚠|[-•*]+\s*)+/, "").trim();
  if (!core) return null;

  if (NO_BLOCKED_EXACT_RE.test(core)) {
    return null;
  }
  if (!NO_BLOCKED_TRIGGER_RE.test(core)) {
    return trimmed;
  }

  // 原因：在存在无阻塞声明时按句读、括注及紧贴转折词拆分分句，逐句过滤否定句与纯执行过程描述，保留其余真实阻塞分句；业务背景：闭合 CR P1-4；影响范围：normalizeBlockedText。
  const normalizedSeparators = core
    .replace(/(阻塞|阻断|卡点)(?=(?:但是|但|不过|然而))/g, "$1；")
    .replace(/[（(]([^（）()]+)[）)]/g, "；$1；");
  const rawClauses = normalizedSeparators.split(/[；;。！!，,]+/);
  const keptClauses: string[] = [];

  for (const rawClause of rawClauses) {
    const cleaned = rawClause.trim().replace(LEADING_TRANSITION_RE, "").trim();
    if (!cleaned) continue;
    if (NO_BLOCKED_EXACT_RE.test(cleaned) || NO_BLOCKED_CLAUSE_RE.test(cleaned)) {
      continue;
    }
    if (RUNNING_PROCESS_EXCUSE_RE.test(cleaned) && !REAL_BLOCKED_HINT_RE.test(cleaned)) {
      continue;
    }
    keptClauses.push(cleaned);
  }

  if (keptClauses.length === 0) {
    return null;
  }
  return keptClauses.join("，");
}

// 原因：导出轻量单行脱敏函数供 shared 与 client/web.ts 复用；业务背景：统一前端错误与命令首行脱敏；影响范围：hud-rules 与 client/web.ts。
export function sanitizeHudLine(raw: string): string {
  return redactHudSecrets(raw)
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// 原因：将多种时间戳入参统一规范化为有效毫秒数（非法/空/NaN 一律转 null）；业务背景：闭合 P1-01/04 时钟 NaN 导致停滞失效风险；影响范围：全规则时间计算。
export function toEpochMs(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function clip(value: string, max = FIELD_MAX): string {
  return value.length > max ? value.slice(0, max) : value;
}

function oneLine(value: string, max = 90): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

// 原因：兼容裸 AgentTimelineItem 与外层 TimelineEntry 结构；业务背景：同时支持单测与 timeline-monitor 入口；影响范围：evaluateSessionHud。
function unwrapTimelineEntry(entry: HudTimelineInputItem): {
  item: AgentTimelineItem | null;
  turnId: string | null;
  tsMs: number | null;
} {
  if (!entry || typeof entry !== "object") {
    return { item: null, turnId: null, tsMs: null };
  }
  if ("item" in entry && entry.item && typeof entry.item === "object") {
    return {
      item: entry.item as AgentTimelineItem,
      turnId: typeof entry.turnId === "string" ? entry.turnId : null,
      tsMs: toEpochMs(entry.timestamp),
    };
  }
  return {
    item: entry as AgentTimelineItem,
    turnId: null,
    tsMs: null,
  };
}

// 原因：将 tool_call 归一化为 ToolStep，兼容 ACP name==="other"（读取 metadata.kind/title 与 detail.label）；业务背景：复用 live-issue.ts 语义；影响范围：循环与失败规则。
export function toolStepOf(item: AgentTimelineItem | unknown, at: number, turnId: string | null = null): ToolStep | null {
  const raw = asObject(item);
  if (raw.type !== "tool_call") return null;

  const detail = asObject(raw.detail);
  const metadata = asObject(raw.metadata);
  const statusRaw = asString(raw.status);
  const rawName = asString(raw.name);
  const name =
    rawName === "other" || !rawName
      ? asString(metadata.kind) || asString(detail.label) || "tool"
      : rawName;
  const type = asString(detail.type);
  // 失败详情与工具错误都可能回显凭据，先清洗完整来源，再应用各字段长度限制。
  const rawOutput = type === "shell" ? asString(detail.output) : asText(detail.output);
  const errorOutput = statusRaw === "failed" ? redactHudSecrets(rawOutput, true) : rawOutput;

  let input = "";
  let output = "";
  let label = "";
  switch (type) {
    case "shell":
      input = asString(detail.command);
      output = `${asText(detail.exitCode)}:${clip(errorOutput)}`;
      label = asString(detail.command);
      break;
    case "read":
      input = `${asString(detail.filePath)}:${asText(detail.offset)}:${asText(detail.limit)}`;
      output = clip(asString(detail.content));
      label = asString(detail.filePath);
      break;
    case "edit":
      input = `${asString(detail.filePath)}:${clip(asString(detail.oldString))}:${clip(asString(detail.newString))}`;
      output = clip(asString(detail.unifiedDiff));
      label = asString(detail.filePath);
      break;
    case "write":
      input = `${asString(detail.filePath)}:${clip(asString(detail.content))}`;
      label = asString(detail.filePath);
      break;
    case "search":
      input = `${asString(detail.toolName)}:${asString(detail.query)}`;
      output = `${asText(detail.numMatches)}:${asText(detail.numFiles)}:${clip(asString(detail.content))}`;
      label = asString(detail.query);
      break;
    case "fetch":
      input = asString(detail.url);
      output = `${asText(detail.code)}:${clip(asString(detail.result))}`;
      label = asString(detail.url);
      break;
    case "sub_agent":
      input = `${asString(detail.subAgentType)}:${asString(detail.description)}`;
      label = asString(detail.description);
      break;
    case "plain_text":
      input = `${asString(detail.label)}:${asString(detail.text)}`;
      label = asString(detail.label) || asString(detail.text) || asString(metadata.title);
      break;
    case "plan":
      input = clip(asString(detail.text));
      label = "plan";
      break;
    default:
      input = clip(asText(detail.input));
      output = clip(errorOutput);
      label = asString(metadata.title) || rawName;
  }

  const error = raw.error == null ? "" : redactHudSecrets(asText(raw.error), true);
  const title = rawName === "other" || !rawName ? asString(metadata.title) : "";
  const durationMs =
    typeof detail.durationMs === "number" && Number.isFinite(detail.durationMs)
      ? detail.durationMs
      : typeof detail.durationSeconds === "number" && Number.isFinite(detail.durationSeconds)
        ? detail.durationSeconds * 1000
        : null;

  return {
    callId: asString(raw.callId),
    turnId,
    name,
    input: `${name}|${type}|${title}|${input}`,
    output: `${statusRaw}|${clip(error)}|${output}`,
    status:
      statusRaw === "running" || statusRaw === "failed" || statusRaw === "canceled"
        ? statusRaw
        : "completed",
    errorText: clip(`${error} ${errorOutput}`.trim(), 600),
    label: oneLine(label || name),
    at,
    durationMs,
  };
}

// 原因：识别已知轮询工具与轮询 shell 命令（sleep / tail / paseo wait）；业务背景：防止等待场景误报打转；影响范围：detectLoop。
export function isPolling(step: Pick<ToolStep, "name" | "label" | "input">): boolean {
  if (POLLING_TOOLS.has(step.name)) return true;
  if (/\|shell\|/.test(step.input) && POLLING_COMMAND_RE.test(step.label)) return true;
  return false;
}

function contractCategory(step: ToolStep): string | null {
  if (step.status !== "failed" && !/error/i.test(step.errorText)) return null;
  if (!step.errorText || step.errorText.length > 600) return null;
  for (const matcher of CONTRACT_PATTERNS) {
    if (matcher.pattern.test(step.errorText)) return matcher.category;
  }
  return null;
}

// 原因：使用 FNV-1a 生成确定性短哈希以构造稳定 issue.key；业务背景：供 dismiss 与自动 Steer 同 key 去重；影响范围：LiveIssue.key。
export function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

function loopIn(steps: readonly ToolStep[]): { finding: LoopFinding; inputs: Set<string> } | null {
  if (steps.length < LOOP_CONTRACT) return null;
  const full = (step: ToolStep) => `${step.input}\u0000${step.output}`;
  // 原因：对打转证据先执行单行脱敏再暴露到 LiveIssue.evidence；业务背景：防止证据文本携带命令行凭据；影响范围：looping evidence。
  const evidence = (from: readonly ToolStep[]) =>
    from.slice(-EVIDENCE_LIMIT).map((step) => sanitizeHudLine(`${step.name} ${step.label}`));
  const makeFinding = (
    pattern: LoopPattern,
    count: number,
    run: readonly ToolStep[],
    signature: string,
  ) => ({
    finding: {
      pattern,
      count,
      tool: run[run.length - 1]!.name,
      evidence: evidence(run),
      key: `looping:${pattern}:${shortHash(signature)}`,
    },
    inputs: new Set(run.map((step) => step.input)),
  });

  // 原因：先检查超越慢间隔阈值的兜底上限（连续 30 次或持续 >=60m）；业务背景：防止长期慢速空转漏检；影响范围：detectLoop。
  let same = 1;
  while (same < steps.length && full(steps[steps.length - 1 - same]!) === full(steps[steps.length - 1]!)) {
    same++;
  }
  const run = steps.slice(-same);
  if (same >= LOOP_FINAL_SAME || (same >= 3 && run[run.length - 1]!.at - run[0]!.at >= LOOP_FINAL_MS)) {
    return makeFinding("same", same, run, full(run[0]!));
  }

  // 原因：仅截取连续步间间隔 < 30s 的快速连击尾段进入常规 4 模式检测；业务背景：落实 PACED_MS=30s 慢调用豁免；影响范围：detectLoop。
  let start = steps.length - 1;
  while (start > 0 && steps[start]!.at - steps[start - 1]!.at < PACED_MS) {
    start--;
  }
  const fast = steps.slice(start);
  let fastSame = 1;
  while (
    fastSame < fast.length &&
    full(fast[fast.length - 1 - fastSame]!) === full(fast[fast.length - 1]!)
  ) {
    fastSame++;
  }
  if (fastSame >= LOOP_SAME) {
    return makeFinding("same", fastSame, fast.slice(-fastSame), full(fast[fast.length - 1]!));
  }

  const tail = fast.slice(-LOOP_CONTRACT);
  const categories = tail.map(contractCategory);
  if (
    tail.length === LOOP_CONTRACT &&
    categories[0] &&
    categories.every((category) => category === categories[0]) &&
    tail.every((step) => step.name === tail[0]!.name)
  ) {
    return makeFinding("contract", LOOP_CONTRACT, tail, `${tail[0]!.name}:${categories[0]}`);
  }

  const windowed = (size: number, limit: number, pattern: LoopPattern) => {
    if (fast.length < size) return null;
    const window = fast.slice(-size);
    const distinct = [...new Set(window.map((step) => step.input))].sort();
    return distinct.length <= limit
      ? makeFinding(pattern, size, window, distinct.join("\u0001"))
      : null;
  };
  return (
    windowed(LOOP_WINDOW, LOOP_WINDOW_DISTINCT, "pingpong") ??
    windowed(LOOP_ROTATION_WINDOW, LOOP_ROTATION_DISTINCT, "rotation")
  );
}

// 原因：检测工具步骤序列末尾是否陷入 4 模式原地打转，并在存在新的非打转运行中工具时解除告警；业务背景：避免 Agent 切到新任务后仍误报；影响范围：HUD 与自动 Steer。
export function detectLoop(all: readonly ToolStep[]): LoopFinding | null {
  const steps = all.filter((step) => step.status !== "running" && !isPolling(step));
  const found = loopIn(steps);
  if (!found) return null;
  const lastFinished = steps[steps.length - 1]!;
  const newer = all.slice(all.lastIndexOf(lastFinished) + 1);
  const inLoop = (step: ToolStep) =>
    found.inputs.has(step.input) || (found.finding.pattern === "contract" && step.name === found.finding.tool);
  return newer.some((step) => step.status === "running" && !isPolling(step) && !inLoop(step))
    ? null
    : found.finding;
}

// 原因：导出别名 detectLoopIssue 对齐测试方案术语；业务背景：兼容调用习惯；影响范围：hud-rules。
export const detectLoopIssue = detectLoop;

// 原因：判定是否存在未完成 Todo（同时兼容传 AgentTaskItem[] 或时间线条目数组，覆盖 pending 与 in_progress）；业务背景：满足 AC-SD001-03；影响范围：卡片自动展开。
export function hasIncompleteTodo(items: readonly (HudTimelineInputItem | AgentTaskItem)[]): boolean {
  if (!Array.isArray(items) || items.length === 0) return false;
  const first = items[0];
  if (first && typeof first === "object" && !("type" in first) && !("item" in first)) {
    return (items as readonly AgentTaskItem[]).some(
      (task) => Boolean(task) && !task.completed && task.status !== "completed",
    );
  }
  for (let idx = items.length - 1; idx >= 0; idx--) {
    const { item } = unwrapTimelineEntry(items[idx] as HudTimelineInputItem);
    if (item?.type === "todo" && Array.isArray(item.items)) {
      return item.items.some((task) => Boolean(task) && !task.completed && task.status !== "completed");
    }
  }
  return false;
}

// 原因：判断 LiveIssue 是否属于触发强制破窗展开的高等级告警（looping / stuck / repeat_fail）；业务背景：与慢工具/Todo 漂移提示级严格分层；影响范围：cardExpanded 状态机。
export function isHighSeverityIssue(issue: Pick<LiveIssue, "kind">): boolean {
  return HIGH_SEVERITY_KINDS.has(issue.kind);
}

const KEYWORD_RE = /[\w\u4e00-\u9fff]{2,}/g;

function extractKeywords(text: string): Set<string> {
  const out = new Set<string>();
  KEYWORD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = KEYWORD_RE.exec(text)) !== null) {
    out.add(match[0].toLowerCase());
  }
  return out;
}

function lookupFirstSeenAt(
  map: EvaluateSessionHudInput["firstSeenAt"],
  turnId: string | null,
  callId: string,
): number | null {
  if (!map || !callId) return null;
  const compositeKey = `${turnId ?? "__unknown__"}:${callId}`;
  const rawVal =
    map instanceof Map
      ? (map.get(compositeKey) ?? map.get(callId))
      : ((map as Readonly<Record<string, number>>)[compositeKey] ??
        (map as Readonly<Record<string, number>>)[callId]);
  return typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : null;
}

// 原因：保留未截短基础目标名用于构造独立 rawKey；业务背景：避免不同敏感参数在脱敏截短后误归并；影响范围：repeat_fail。
function rawTargetBase(step: ToolStep): string {
  return step.label.includes("/") && !/\s/.test(step.label)
    ? step.label.split("/").pop() || step.label
    : step.label;
}

// 原因：先执行 sanitizeHudLine 脱敏后再截短 24 字符作为展示标签；业务背景：禁止截断半个凭据外泄到 UI；影响范围：shortTargetLabel。
function shortTargetLabel(step: ToolStep): string {
  const sanitized = sanitizeHudLine(rawTargetBase(step));
  return sanitized.slice(0, 24) || step.name;
}

// 原因：抽取前后端共用的活跃回合取证窗口构造方法（严格隔离旧回合工具/失败，仅在当前回合无 todo 时保留最近一条跨回合 todo）；业务背景：闭合 CR P1-2 客户端与服务端 triggerManualSteer 取证范围失配；影响范围：shared/hud-rules.ts、client/timeline-monitor.ts、client/web.ts、server/auto-steer.ts。
export function buildActiveTurnEvaluationEntries<T extends HudTimelineInputItem>(
  entries: readonly T[],
  targetTurnId: string | null | undefined,
): T[] {
  const normalizedTurnId = typeof targetTurnId === "string" ? targetTurnId.trim() : "";
  if (!normalizedTurnId) {
    return [...entries];
  }

  const currentTurnEntries: T[] = [];
  const callIndex = new Map<string, number>();

  for (const entry of entries) {
    const isWrapped = Boolean(
      entry && typeof entry === "object" && "item" in entry && entry.item && typeof entry.item === "object",
    );
    const { item, turnId } = unwrapTimelineEntry(entry);
    if (!item) continue;
    if (isWrapped && turnId !== normalizedTurnId) continue;

    if (item.type === "tool_call" && typeof item.callId === "string" && item.callId) {
      const callId = item.callId;
      const existingIdx = callIndex.get(callId);
      if (existingIdx !== undefined) {
        const existingItem = unwrapTimelineEntry(currentTurnEntries[existingIdx]!).item;
        const existingTerminal =
          existingItem?.type === "tool_call" && existingItem.status !== "running";
        const nextRunning = item.status === "running";
        // 原因：终态不可倒退回 running；业务背景：保证状态机单调性；影响范围：buildActiveTurnEvaluationEntries。
        if (existingTerminal && nextRunning) {
          continue;
        }
        currentTurnEntries[existingIdx] = entry;
        continue;
      }
      callIndex.set(callId, currentTurnEntries.length);
    }
    currentTurnEntries.push(entry);
  }

  if (currentTurnEntries.some((entry) => unwrapTimelineEntry(entry).item?.type === "todo")) {
    return currentTurnEntries;
  }
  let latestTodoEntry: T | null = null;
  for (const entry of entries) {
    const { item } = unwrapTimelineEntry(entry);
    if (item?.type === "todo" && Array.isArray(item.items)) {
      latestTodoEntry = entry;
    }
  }
  return latestTodoEntry ? [latestTodoEntry, ...currentTurnEntries] : currentTurnEntries;
}

// 原因：零 Token 主会话 HUD 纯函数规则引擎，统一推导停滞/慢工具/重复失败/测试三态/Todo 漂移与 4 模式打转；业务背景：前端 5s 刷新与服务端自动 Steer 共用；影响范围：Session Dock 全规则层。
export function evaluateSessionHud(input: EvaluateSessionHudInput): SessionHudEvaluation {
  const nowMs = typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const liveIssues: LiveIssue[] = [];
  const slowTools: SlowToolSignal[] = [];
  const steps: ToolStep[] = [];
  const runningSteps: ToolStep[] = [];
  let latestTodos: AgentTaskItem[] = [];
  let maxTimelineTs = 0;
  let latestTest: { step: ToolStep; command: string } | null = null;

  for (const rawEntry of input.items) {
    const { item, turnId, tsMs } = unwrapTimelineEntry(rawEntry);
    if (!item) continue;
    if (tsMs !== null && tsMs > maxTimelineTs) {
      maxTimelineTs = tsMs;
    }
    if (item.type === "todo" && Array.isArray(item.items)) {
      latestTodos = item.items;
      continue;
    }
    if (item.type !== "tool_call") continue;

    const step = toolStepOf(item, tsMs ?? 0, turnId);
    if (!step) continue;
    steps.push(step);

    if (step.status === "running") {
      runningSteps.push(step);
      // 原因：仅基于实时观测到的 firstSeenAt 或原生 detail.durationMs 计时，不反推历史耗时；业务背景：避免历史重连条目误报 ⏱；影响范围：slowTools。
      const seenAt = lookupFirstSeenAt(input.firstSeenAt, turnId, step.callId);
      const elapsedMs = seenAt !== null ? Math.max(0, nowMs - seenAt) : step.durationMs;
      if (elapsedMs !== null && elapsedMs >= SLOW_TOOL_MS) {
        const sec = Math.round(elapsedMs / 1000);
        const text = `⏱ ${step.name} ${sec}s`;
        slowTools.push({ callId: step.callId, name: step.name, elapsedMs, text });
      }
    }

    if (item.detail && typeof item.detail === "object" && (item.detail as { type?: unknown }).type === "shell") {
      const cmdRaw = asString((item.detail as { command?: unknown }).command);
      // 原因：剥离 heredoc 正文并跳过子 Agent 派发/等待命令后再匹配测试命令，且截短为 <=60 字符精简文本；业务背景：彻底消除 PROMPT=$(cat <<'EOF' ...) 误判为测试通过；影响范围：latestTest。
      const effectiveTestCmd = cmdRaw ? extractEffectiveTestCommand(cmdRaw) : null;
      if (effectiveTestCmd) {
        latestTest = { step, command: effectiveTestCmd };
      }
    }
  }

  for (const s of slowTools.slice(-2)) {
    liveIssues.push({
      kind: "slow_tool",
      severity: "warning",
      key: `slow_tool:${s.callId || s.name}`,
      text: s.text,
      tool: s.name,
    });
  }

  // 原因：取最近 20 条终态工具按独立 rawKey 统计重复失败（遇成功清零），展示用 shortLabel 已先脱敏再截短；业务背景：防止敏感参数截断泄漏或误碰撞；影响范围：repeat_fail。
  const terminalSteps = steps.filter((s) => s.status !== "running").slice(-REPEAT_FAIL_WINDOW);
  const failMap = new Map<string, { name: string; shortLabel: string; count: number }>();
  for (const step of terminalSteps) {
    const shortLabel = shortTargetLabel(step);
    const rawKey = `${step.name}\u0000${rawTargetBase(step)}`;
    if (step.status === "completed") {
      failMap.delete(rawKey);
      continue;
    }
    if (step.status === "failed") {
      const prev = failMap.get(rawKey) ?? { name: step.name, shortLabel, count: 0 };
      prev.count += 1;
      failMap.set(rawKey, prev);
    }
  }

  const repeatedFails: RepeatedFailSignal[] = [];
  for (const [rawKey, info] of failMap.entries()) {
    if (info.count >= REPEAT_FAIL_THRESHOLD) {
      const issueKey = `repeat_fail:${shortHash(rawKey)}`;
      const text = `✗ ${info.name}×${info.count} ${info.shortLabel}`;
      repeatedFails.push({
        name: info.name,
        shortLabel: info.shortLabel,
        count: info.count,
        key: issueKey,
        text,
      });
    }
  }
  const cappedRepeated = repeatedFails.slice(-2);
  for (const rf of cappedRepeated) {
    liveIssues.push({
      kind: "repeat_fail",
      severity: "high",
      key: rf.key,
      text: rf.text,
      tool: rf.name,
      count: rf.count,
    });
  }

  // 原因：检查是否存在活跃运行中子 Agent；业务背景：父会话等待子 Agent 时必须抑制 ⏸ 停滞误报；影响范围：stuck 判定。
  const hasActiveSubagent = Boolean(
    input.activeSubagents?.some(
      (sub) =>
        !sub.archivedAt &&
        !sub.background &&
        (sub.status === "running" || sub.status === "initializing"),
    ),
  );
  const isMainRunning = input.agentStatus === "running" || input.agentStatus === "initializing";
  const lastActivityMs = Math.max(
    maxTimelineTs,
    toEpochMs(input.updatedAt) ?? 0,
    toEpochMs(input.lastActivityAt) ?? 0,
  );
  const hasRunningTool = runningSteps.length > 0;
  const stuckThreshold = hasRunningTool ? STUCK_TOOL_MS : STUCK_MS;

  let stallMs: number | null = null;
  let stuckText: string | null = null;
  if (isMainRunning && !hasActiveSubagent && lastActivityMs > 0) {
    const diff = nowMs - lastActivityMs;
    if (diff >= stuckThreshold) {
      stallMs = diff;
      const mins = Math.round(diff / 60_000);
      stuckText = `⏸ 无进展 ${mins}m`;
      liveIssues.push({
        kind: "stuck",
        severity: "high",
        key: `stuck:${hasRunningTool ? "tool" : "idle"}`,
        text: stuckText,
        count: mins,
        toolRunning: hasRunningTool,
      });
    }
  }

  // 原因：若指定 activeTurnId 则仅针对该回合工具步骤执行 4 模式打转检测；业务背景：避免历史回合打转触发当前回合误纠偏；影响范围：looping。
  const loopCandidates = input.activeTurnId
    ? steps.filter((s) => s.turnId === null || s.turnId === input.activeTurnId)
    : steps;
  const loopFinding = detectLoop(loopCandidates);
  if (loopFinding) {
    liveIssues.push({
      kind: "looping",
      severity: "high",
      key: loopFinding.key,
      text: `↻ 原地打转 (${loopFinding.pattern}: ${loopFinding.tool}×${loopFinding.count})`,
      pattern: loopFinding.pattern,
      tool: loopFinding.tool,
      count: loopFinding.count,
      evidence: loopFinding.evidence,
    });
  }

  // 原因：计算测试/构建命令最新三态展示；业务背景：对应 session-hud ◐ / ✓✓ / ✓✗ 规则并已脱敏单行；影响范围：testStatus。
  let testStatus: TestStatusSignal | null = null;
  if (latestTest) {
    const { step, command } = latestTest;
    if (step.status === "running") {
      testStatus = { command, status: "running", text: `◐ ${command} 运行中` };
    } else if (step.status === "failed") {
      // errorText 已在完整错误源上脱敏，此处仅归一化空白并限制展示宽度。
      const errLine = oneLine(step.errorText, 600).slice(0, 60);
      testStatus = {
        command,
        status: "failed",
        text: errLine ? `✓✗ ${command} 失败 ${errLine}` : `✓✗ ${command} 失败`,
      };
    } else {
      testStatus = { command, status: "completed", text: `✓✓ ${command} 通过` };
    }
  }

  // 原因：检测 in_progress Todo 是否与最近 12 条工具调用关键词重合（无工具记录时不误报）；业务背景：对应 ⚠ Todo 漂移规则；影响范围：todoDrift。
  const incompleteTodo = latestTodos.some((t) => Boolean(t) && !t.completed && t.status !== "completed");
  let todoDrift = false;
  if (steps.length > 0 && latestTodos.length > 0) {
    const inProgress = latestTodos.filter(
      (t) => Boolean(t) && (t.status === "in_progress" || (!t.completed && Boolean(t.activeForm))),
    );
    if (inProgress.length > 0) {
      const recentToolKeywords = new Set<string>();
      for (const s of steps.slice(-DRIFT_WINDOW)) {
        recentToolKeywords.add(s.name.toLowerCase());
        for (const k of extractKeywords(s.label)) {
          recentToolKeywords.add(k);
        }
      }
      for (const t of inProgress) {
        const kw = extractKeywords(`${t.activeForm ?? ""} ${t.text ?? ""}`);
        if (kw.size === 0) continue;
        let matched = false;
        for (const k of kw) {
          if (recentToolKeywords.has(k)) {
            matched = true;
            break;
          }
        }
        if (!matched) {
          todoDrift = true;
          break;
        }
      }
    }
  }
  if (todoDrift) {
    liveIssues.push({
      kind: "todo_drift",
      severity: "warning",
      key: "todo_drift",
      text: "⚠ Todo 漂移",
    });
  }

  const activeHighIssues = liveIssues.filter(isHighSeverityIssue);
  const efficiencyBits: string[] = [
    ...cappedRepeated.map((rf) => rf.text),
    ...slowTools.slice(-2).map((s) => s.text),
    ...(stuckText ? [stuckText] : []),
  ];

  return {
    liveIssues,
    activeHighIssues,
    slowTools,
    repeatedFails: cappedRepeated,
    stallMs,
    stuckText,
    testStatus,
    todos: latestTodos,
    hasIncompleteTodo: incompleteTodo,
    todoDrift,
    hasActiveAlert: liveIssues.length > 0 || testStatus?.status === "failed",
    efficiencyBits,
  };
}
