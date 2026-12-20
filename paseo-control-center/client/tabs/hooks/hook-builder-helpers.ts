import type { CliHookGroupItem, CliHookTargetId } from "./hooks-tab-helpers"; // 复用既有 CLI Hook 分组与目标类型

// 改动原因：落地 B2b Hook 可视化新建构建器纯前端辅助模块；业务背景：提供 4 套场景模板、按 CLI 区分的合法事件表（显式标明 Pi 物理只读）、ReDoS 防护安全正则试匹配沙盒及可视化条目↔JSON 双向保真转换与错误定位；影响范围：client/tabs/hooks/hook-builder-helpers.ts

export const MAX_HOOK_BUILDER_MATCHER_LENGTH = 256; // 与服务端 validator.ts 严格对齐的 matcher 正则最大长度

export type HookBuilderTargetMode = "visual" | "json"; // 构建器双模式枚举

export interface HookBuilderTargetMeta { // 目标 CLI 元数据与新建能力声明
  readonly targetId: CliHookTargetId;
  readonly label: string;
  readonly configPathHint: string;
  readonly readonly: boolean;
  readonly readonlyReason?: string;
}

export const HOOK_BUILDER_TARGET_META: readonly HookBuilderTargetMeta[] = [ // 5 个 CLI 目标元数据（显式标明 pi 物理只读禁用新建）
  {
    targetId: "claude",
    label: "Claude Code",
    configPathHint: "~/.claude/settings.json",
    readonly: false,
  },
  {
    targetId: "codex",
    label: "Codex CLI",
    configPathHint: "~/.codex/hooks.json",
    readonly: false,
  },
  {
    targetId: "opencode",
    label: "OpenCode",
    configPathHint: "~/.config/opencode/cli.json",
    readonly: false,
  },
  {
    targetId: "agy",
    label: "Antigravity (AGY)",
    configPathHint: "~/.gemini/config/hooks.json",
    readonly: false,
  },
  {
    targetId: "pi",
    label: "Pi Agent",
    configPathHint: "~/.pi/agent/extensions/",
    readonly: true,
    readonlyReason: "Pi 独立扩展脚本为物理只读受保护资源，不支持通过 Control Center 新建或编辑声明式 Hook",
  },
];

/**
 * 按 CLI 区分的合法 Hook 事件白名单（与服务端 server/modules/hooks/validator.ts 的 SUPPORTED_CLI_HOOK_EVENTS 严格一致；
 * pi 为空数组且物理只读禁用新建）。
 */
export const HOOK_BUILDER_EVENTS_BY_TARGET: Readonly<Record<CliHookTargetId, readonly string[]>> = {
  claude: [
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PermissionRequest",
    "Notification",
    "UserPromptSubmit",
    "Stop",
    "SubagentStart",
    "SubagentStop",
    "PreCompact",
    "SessionStart",
    "SessionEnd",
  ],
  codex: [
    "PreToolUse",
    "PostToolUse",
    "UserPromptSubmit",
    "Stop",
    "SessionStart",
    "SessionEnd",
    "Notification",
  ],
  opencode: [
    "plugin",
    "PreToolUse",
    "PostToolUse",
    "SessionStart",
    "SessionEnd",
  ],
  agy: [
    "PreInvocation",
    "PostInvocation",
    "PreToolUse",
    "PostToolUse",
    "SessionStart",
    "SessionEnd",
    "Stop",
  ],
  pi: [],
};

export type HookBuilderTemplateId =
  | "dangerous-cmd-guard"
  | "post-write-format"
  | "session-done-notify"
  | "sensitive-path-audit"; // 4 套预设场景模板 ID

export interface HookBuilderTemplate { // 单套 Hook 场景模板定义
  readonly id: HookBuilderTemplateId;
  readonly title: string;
  readonly badge: string;
  readonly description: string;
  readonly preferredEvent: string;
  readonly fallbackEvent: string;
  readonly matcher: string;
  readonly command: string;
  readonly timeoutSec: number;
  readonly sampleInput: string;
}

export const HOOK_BUILDER_TEMPLATES: readonly HookBuilderTemplate[] = [ // 4 套高频场景 Hook 模板
  {
    id: "dangerous-cmd-guard",
    title: "危险命令拦截",
    badge: "安全防呆",
    description: "在工具执行前拦截高危 Shell 命令（如 rm -rf / 强制覆盖），阻止误操作落盘",
    preferredEvent: "PreToolUse",
    fallbackEvent: "PreToolUse",
    matcher: "^(Bash|Shell|RunCommand)$",
    command: "/usr/bin/env sh -c 'echo \"[guard] check dangerous shell command\"'",
    timeoutSec: 10,
    sampleInput: "Bash",
  },
  {
    id: "post-write-format",
    title: "保存后自动格式化",
    badge: "代码规范",
    description: "文件写入或编辑完成后自动触发本地代码格式化脚本，保持风格一致",
    preferredEvent: "PostToolUse",
    fallbackEvent: "PostToolUse",
    matcher: "^(Write|Edit|MultiEdit)$",
    command: "/usr/bin/env sh -c 'echo \"[format] post-write formatter triggered\"'",
    timeoutSec: 15,
    sampleInput: "Write",
  },
  {
    id: "session-done-notify",
    title: "任务完成通知",
    badge: "桌面提醒",
    description: "在会话或长任务结束时触发系统通知提示，无需持续盯屏",
    preferredEvent: "Stop",
    fallbackEvent: "SessionEnd",
    matcher: ".*",
    command: "/usr/bin/env sh -c 'echo \"[notify] session completed\"'",
    timeoutSec: 5,
    sampleInput: "Stop",
  },
  {
    id: "sensitive-path-audit",
    title: "敏感路径审计",
    badge: "合规审计",
    description: "对读写凭据目录或环境配置文件的工具调用记录只读审计日志",
    preferredEvent: "PreToolUse",
    fallbackEvent: "PreToolUse",
    matcher: "^(Read|Write|Edit|Bash)$",
    command: "/usr/bin/env sh -c 'echo \"[audit] sensitive path access check\"'",
    timeoutSec: 10,
    sampleInput: "Read",
  },
];

export interface HookBuilderTargetOptionState { // 目标 CLI 可选状态（含既有用户组或只读灰显说明）
  readonly targetId: CliHookTargetId;
  readonly label: string;
  readonly configPathHint: string;
  readonly defaultGroupId: string;
  readonly creatable: boolean;
  readonly readonly: boolean;
  readonly hasExistingUserGroup: boolean;
  readonly hasProtectedGroups: boolean;
  readonly disabledReason?: string;
}

export function buildDefaultHookGroupId(targetId: CliHookTargetId): string { // 构造与服务端 evaluateCreateGroupPolicy 严格对齐的默认 user 组 ID
  return `${targetId}:user`;
}

export function isHookTargetWritable(targetId: CliHookTargetId): boolean { // 判断目标 CLI 是否允许声明式 Hook 新建（pi 物理只读）
  return targetId !== "pi" && HOOK_BUILDER_EVENTS_BY_TARGET[targetId].length > 0;
}

export function resolveHookBuilderTargetStates( // 计算全部 5 个 CLI 在新建构建器中的可选态与灰显原因
  existingGroups: readonly CliHookGroupItem[],
): HookBuilderTargetOptionState[] {
  return HOOK_BUILDER_TARGET_META.map((meta) => {
    const defaultGroupId = buildDefaultHookGroupId(meta.targetId);
    const groupsForTarget = existingGroups.filter((g) => g.targetId === meta.targetId);
    const existingUser = groupsForTarget.find((g) => g.owner === "user" || g.groupId === defaultGroupId);
    const hasProtectedGroups = groupsForTarget.some((g) => g.locked || g.owner !== "user");

    if (meta.readonly) {
      return {
        targetId: meta.targetId,
        label: meta.label,
        configPathHint: meta.configPathHint,
        defaultGroupId,
        creatable: false,
        readonly: true,
        hasExistingUserGroup: false,
        hasProtectedGroups,
        disabledReason: meta.readonlyReason,
      };
    }

    if (existingUser) {
      return {
        targetId: meta.targetId,
        label: meta.label,
        configPathHint: meta.configPathHint,
        defaultGroupId,
        creatable: false,
        readonly: false,
        hasExistingUserGroup: true,
        hasProtectedGroups,
        disabledReason: `已存在用户组 ${existingUser.groupId}，请直接在列表卡片点击「编辑」`,
      };
    }

    return {
      targetId: meta.targetId,
      label: meta.label,
      configPathHint: meta.configPathHint,
      defaultGroupId,
      creatable: true,
      readonly: false,
      hasExistingUserGroup: false,
      hasProtectedGroups,
    };
  });
}

export type HookMatcherTestStatus = "empty" | "match" | "no_match" | "invalid"; // 正则试匹配沙盒四态

export interface HookMatcherTestResult { // 正则试匹配结果
  readonly status: HookMatcherTestStatus;
  readonly detail: string;
  readonly matchedText?: string;
}

/**
 * 纯前端 ReDoS 灾难回溯静态检测（与服务端 validator.ts 同步）：
 * 拦截 `.*.*`、嵌套重复量词 `(a+)+` / `(.+)*` / `([a-z]+){2,}` 及受外部重复量词修饰的重叠分支 `(a|aa)+`。
 */
export function detectHookMatcherReDoS(pattern: string): string | null {
  if (/\.[*+]\s*\.[*+]/.test(pattern)) {
    return "检测到连续多重通配量词（潜在 ReDoS 回溯风险），请合并简化";
  }

  interface GroupFrame {
    hasRepeatQuantifier: boolean;
    hasAlternation: boolean;
    startIdx: number;
  }

  const stack: GroupFrame[] = [];
  let inCharClass = false;

  const isRepeatQuantifierAt = (idx: number): { isRepeat: boolean; nextIdx: number } => {
    const ch = pattern[idx];
    if (ch === "+" || ch === "*") {
      let next = idx + 1;
      if (pattern[next] === "?") next += 1;
      return { isRepeat: true, nextIdx: next };
    }
    if (ch === "{") {
      const match = /^\{(\d+)(?:,(\d*))?\}\??/.exec(pattern.slice(idx));
      if (match) {
        const min = Number(match[1]);
        const maxStr = match[2];
        const isRepeat = maxStr === "" || (maxStr !== undefined ? Number(maxStr) >= 2 : min >= 2);
        return { isRepeat, nextIdx: idx + match[0].length };
      }
    }
    return { isRepeat: false, nextIdx: idx };
  };

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasRepeatQuantifier: false, hasAlternation: false, startIdx: i });
      continue;
    }
    if (ch === "|") {
      const top = stack[stack.length - 1];
      if (top) top.hasAlternation = true;
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      if (!frame) continue;
      const quant = isRepeatQuantifierAt(i + 1);
      if (quant.isRepeat) {
        if (frame.hasRepeatQuantifier) {
          return "检测到嵌套重复量词（潜在 ReDoS 灾难回溯风险），请简化分组表达式";
        }
        if (frame.hasAlternation) {
          const groupBody = pattern.slice(frame.startIdx + 1, i).replace(/^\?(?::|=|!|<=|<!|<[^>]+>)/, "");
          const branches = groupBody.split("|").filter((b) => b.length > 0);
          const hasOverlap =
            branches.some((b) => /[.]|\\[wdsWDS]|\[/.test(b)) ||
            branches.some((a, idxA) =>
              branches.some((b, idxB) => idxA !== idxB && (a.startsWith(b) || b.startsWith(a))),
            );
          if (hasOverlap) {
            return "检测到可重叠分支受外部重复量词修饰（潜在 ReDoS 回溯风险），请改写为无歧义表达";
          }
        }
      }
      const parent = stack[stack.length - 1];
      if (parent && (frame.hasRepeatQuantifier || quant.isRepeat)) {
        parent.hasRepeatQuantifier = true;
      }
      if (quant.isRepeat) {
        i = quant.nextIdx - 1;
      }
      continue;
    }

    const quant = isRepeatQuantifierAt(i);
    if (quant.isRepeat) {
      const top = stack[stack.length - 1];
      if (top) top.hasRepeatQuantifier = true;
      i = quant.nextIdx - 1;
    }
  }

  return null;
}

/**
 * 纯前端安全正则试匹配函数：
 * 先校验长度 <=256 与 ReDoS 防护，再编译 RegExp 并对 sample 执行实时试匹配。
 */
export function testHookMatcherSample(matcher: string, sample: string): HookMatcherTestResult {
  const trimmedMatcher = matcher.trim();
  if (trimmedMatcher.length === 0) {
    return {
      status: "empty",
      detail: "未填写 matcher 正则（留空默认匹配该事件的全部触发）",
    };
  }

  if (trimmedMatcher.length > MAX_HOOK_BUILDER_MATCHER_LENGTH) {
    return {
      status: "invalid",
      detail: `matcher 长度（${trimmedMatcher.length}）超过上限 ${MAX_HOOK_BUILDER_MATCHER_LENGTH} 字符`,
    };
  }

  const redosError = detectHookMatcherReDoS(trimmedMatcher);
  if (redosError) {
    return {
      status: "invalid",
      detail: redosError,
    };
  }

  let compiled: RegExp;
  try {
    compiled = new RegExp(trimmedMatcher);
  } catch (err) {
    return {
      status: "invalid",
      detail: `正则语法错误：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (sample.length === 0) {
    return {
      status: "empty",
      detail: "正则语法合法，请输入试匹配样本文本以验证命中效果",
    };
  }

  const matched = compiled.exec(sample);
  if (matched) {
    return {
      status: "match",
      matchedText: matched[0],
      detail: `命中样本（匹配片段："${matched[0]}"）`,
    };
  }

  return {
    status: "no_match",
    detail: `未命中样本 "${sample}"`,
  };
}

export interface HookBuilderRuleDraft { // 可视化构建器单条规则草稿
  readonly id: string;
  readonly event: string;
  readonly matcher: string;
  readonly command: string;
  readonly timeoutSec: string;
  readonly sampleInput: string;
  readonly extraFields: Record<string, unknown>;
}

function cloneJson<T>(val: T): T { // 深拷贝纯 JSON 值避免草稿引用串扰
  if (val === undefined) return val;
  return JSON.parse(JSON.stringify(val)) as T;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> { // 判断普通 JSON 对象
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function resolveEventForTarget(targetId: CliHookTargetId, preferred: string, fallback = "PreToolUse"): string { // 将事件归一化为当前 CLI 支持的合法事件
  const supported = HOOK_BUILDER_EVENTS_BY_TARGET[targetId];
  if (supported.length === 0) return "";
  if (supported.includes(preferred)) return preferred;
  if (supported.includes(fallback)) return fallback;
  return supported[0]!;
}

export function createEmptyHookBuilderRule(targetId: CliHookTargetId, seed = 0): HookBuilderRuleDraft { // 构造空白可视化规则条目
  const defaultEvent = resolveEventForTarget(targetId, "PreToolUse");
  return {
    id: `builder-rule-${Date.now().toString(36)}-${seed}-${Math.random().toString(36).slice(2, 6)}`,
    event: defaultEvent,
    matcher: "",
    command: "",
    timeoutSec: "10",
    sampleInput: "Bash",
    extraFields: {},
  };
}

export function createRuleFromHookTemplate(
  template: HookBuilderTemplate,
  targetId: CliHookTargetId,
): HookBuilderRuleDraft { // 按目标 CLI 套用场景模板生成规则条目
  return {
    id: `tpl-${template.id}-${Date.now().toString(36)}`,
    event: resolveEventForTarget(targetId, template.preferredEvent, template.fallbackEvent),
    matcher: template.matcher,
    command: template.command,
    timeoutSec: String(template.timeoutSec),
    sampleInput: template.sampleInput,
    extraFields: {},
  };
}

function parsePositiveTimeoutSec(raw: string): number | undefined { // 解析正整数超时秒数
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.floor(num);
}

/**
 * 可视化规则条目 -> 目标 CLI 对应格式 JSON 条目数组（供 preview_cli_group / create_cli_group 提交与 JSON 视图展示）。
 */
export function builderRulesToCliEntries(
  targetId: CliHookTargetId,
  rules: readonly HookBuilderRuleDraft[],
): Array<Record<string, unknown>> {
  const isNestedEventTarget = targetId === "claude" || targetId === "codex";
  return rules.map((rule) => {
    const out: Record<string, unknown> = cloneJson(rule.extraFields);
    const event = rule.event.trim() || resolveEventForTarget(targetId, "PreToolUse");
    const matcher = rule.matcher.trim();
    const command = rule.command.trim();
    const timeout = parsePositiveTimeoutSec(rule.timeoutSec);

    if (event) {
      out.__event = event;
      if (!isNestedEventTarget) {
        out.event = event;
      }
    }

    if (matcher) {
      out.matcher = matcher;
    } else {
      delete out.matcher;
    }

    if (isNestedEventTarget) {
      const existingHooks = Array.isArray(out.hooks) ? (out.hooks as unknown[]) : [];
      const baseFirst: Record<string, unknown> =
        existingHooks.length > 0 && isPlainRecord(existingHooks[0])
          ? { ...existingHooks[0] }
          : { type: "command" };
      baseFirst.command = command;
      if (timeout !== undefined) {
        baseFirst.timeout = timeout;
      } else {
        delete baseFirst.timeout;
      }
      out.hooks = [baseFirst, ...existingHooks.slice(1)];
      delete out.command;
      delete out.timeout;
      if (typeof out._source !== "string" && typeof out.source !== "string" && typeof out.owner !== "string") {
        out._source = "user";
      }
    } else {
      out.command = command;
      if (timeout !== undefined) {
        out.timeout = timeout;
      } else {
        delete out.timeout;
      }
      if (
        targetId === "opencode" &&
        typeof out._source !== "string" &&
        typeof out.source !== "string" &&
        typeof out.owner !== "string"
      ) {
        out._source = "user";
      }
    }

    return out;
  });
}

/**
 * JSON 条目数组 -> 可视化构建器规则条目数组（完整保留扩展字段，支持双向保真切换）。
 */
export function cliEntriesToBuilderRules(
  entries: readonly Record<string, unknown>[],
  targetId: CliHookTargetId,
): HookBuilderRuleDraft[] {
  return entries.map((entry, idx) => {
    const rawEvent =
      typeof entry.__event === "string" && entry.__event.trim().length > 0
        ? entry.__event.trim()
        : typeof entry.event === "string" && entry.event.trim().length > 0
          ? entry.event.trim()
          : resolveEventForTarget(targetId, "PreToolUse");
    const matcher = typeof entry.matcher === "string" ? entry.matcher : "";

    let command = "";
    let timeoutSec = "";
    if (typeof entry.command === "string") {
      command = entry.command;
      if (typeof entry.timeout === "number" && Number.isFinite(entry.timeout)) {
        timeoutSec = String(entry.timeout);
      }
    } else if (Array.isArray(entry.hooks) && entry.hooks.length > 0 && isPlainRecord(entry.hooks[0])) {
      const first = entry.hooks[0];
      if (typeof first.command === "string") {
        command = first.command;
      }
      if (typeof first.timeout === "number" && Number.isFinite(first.timeout)) {
        timeoutSec = String(first.timeout);
      }
    }

    const extraFields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(entry)) {
      if (k === "event" || k === "__event" || k === "matcher" || k === "command" || k === "timeout") {
        continue;
      }
      if (v !== undefined) {
        extraFields[k] = cloneJson(v);
      }
    }

    return {
      id: `builder-json-${idx}-${rawEvent || "rule"}`,
      event: rawEvent,
      matcher,
      command,
      timeoutSec,
      sampleInput: matcher ? "Bash" : "",
      extraFields,
    };
  });
}

export function formatBuilderRulesJson(
  targetId: CliHookTargetId,
  rules: readonly HookBuilderRuleDraft[],
): string { // 格式化当前可视化规则为两空格缩进 JSON
  return JSON.stringify(builderRulesToCliEntries(targetId, rules), null, 2);
}

function computeLineAndColumnFromOffset(text: string, offset: number): { line: number; column: number } { // 从字符偏移反推 1-based 行号与列号
  const clamped = Math.max(0, Math.min(text.length, offset));
  let line = 1;
  let column = 1;
  for (let i = 0; i < clamped; i += 1) {
    if (text[i] === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

export type BuilderJsonParseResult =
  | {
      readonly ok: true;
      readonly entries: Array<Record<string, unknown>>;
      readonly rules: HookBuilderRuleDraft[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly line?: number;
      readonly column?: number;
    };

/**
 * 解析高级 JSON 文本并提取尽量精确的行列定位提示，校验顶层为对象数组后同步还原可视化规则草稿。
 */
export function parseBuilderJsonWithLocation(
  rawJson: string,
  targetId: CliHookTargetId,
): BuilderJsonParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    let line: number | undefined;
    let column: number | undefined;

    const lineColMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(rawMsg);
    if (lineColMatch) {
      line = Number(lineColMatch[1]);
      column = Number(lineColMatch[2]);
    } else {
      const posMatch = /position\s+(\d+)/i.exec(rawMsg);
      if (posMatch) {
        const loc = computeLineAndColumnFromOffset(rawJson, Number(posMatch[1]));
        line = loc.line;
        column = loc.column;
      }
    }

    const locationHint = line !== undefined && column !== undefined ? `（第 ${line} 行，第 ${column} 列）` : "";
    return {
      ok: false,
      error: `JSON 语法错误${locationHint}：${rawMsg}`,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      error: "JSON 顶层必须是规则对象数组（[...]）",
      line: 1,
      column: 1,
    };
  }

  for (let i = 0; i < parsed.length; i += 1) {
    if (!isPlainRecord(parsed[i])) {
      return {
        ok: false,
        error: `第 ${i + 1} 条规则不是合法 JSON 对象`,
      };
    }
  }

  const entries = cloneJson(parsed as Array<Record<string, unknown>>);
  return {
    ok: true,
    entries,
    rules: cliEntriesToBuilderRules(entries, targetId),
  };
}
