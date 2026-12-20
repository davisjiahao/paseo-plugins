import { constants as fsConstants } from "node:fs"; // 引入只读可执行权限位常量
import fs from "node:fs/promises"; // 仅使用只读 stat/access 校验可执行路径，严禁引入 child_process
import path from "node:path"; // 引入路径解析与 PATH 分隔符
import type { PathResolver } from "../../core/paths"; // 引入可注入路径解析器（遵循沙箱 HOME 与 env）
import type { CliHookTargetId, CliHookValidateEntryResult } from "./types"; // 引入目标与校验结果类型

// B1b：纯只读 Hook 规则校验器（事件白名单 + ReDoS 防护正则 + 只读可执行路径探测；安全铁律：严禁 spawn/exec/eval 用户 command）

export const MAX_HOOK_MATCHER_LENGTH = 256; // matcher 正则长度硬上限

/**
 * 各 CLI 官方支持的 Hook 事件白名单目录（Pi 独立扩展脚本物理只读，不支持声明式 Hook 事件编辑）。
 */
export const SUPPORTED_CLI_HOOK_EVENTS: Readonly<Record<CliHookTargetId, readonly string[]>> = {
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
  agy: [
    "PreInvocation",
    "PostInvocation",
    "PreToolUse",
    "PostToolUse",
    "SessionStart",
    "SessionEnd",
    "Stop",
  ],
  opencode: [
    "plugin",
    "PreToolUse",
    "PostToolUse",
    "SessionStart",
    "SessionEnd",
  ],
  pi: [],
};

/**
 * 检测正则表达式是否包含明显的嵌套量词灾难回溯（ReDoS）风险，如 `(a+)+`、`(.+)*`、`([a-z]+){2,}`、`(.*a){2,}`、`(a|aa)+`。
 */
function detectCatastrophicBacktracking(pattern: string): string | null {
  // 快速检测连续多重宽泛通配符（如 .*.* 或 .+.+）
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
        // {m,} 无上界或 {m,n} 上界 >= 2 均视为重复量词
        const isRepeat = maxStr === "" || (maxStr !== undefined ? Number(maxStr) >= 2 : min >= 2);
        return { isRepeat, nextIdx: idx + match[0].length };
      }
    }
    return { isRepeat: false, nextIdx: idx };
  };

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 1; // 跳过转义字符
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
          // 检查重叠分支（例如 (a|aa)+ 或含任意通配的分支重复）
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
      // 向上传播组内或该组自身的重复量词标记，以捕获三层嵌套如 ((a+))+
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
 * 校验 matcher 正则长度上限、ReDoS 风险与 JS RegExp 语法。
 */
export function validateHookMatcherRegex(matcher: string | undefined): { valid: boolean; error?: string } {
  if (matcher === undefined || matcher.length === 0) {
    return { valid: true };
  }
  if (matcher.length > MAX_HOOK_MATCHER_LENGTH) {
    return {
      valid: false,
      error: `matcher 正则长度（${matcher.length}）超过上限 ${MAX_HOOK_MATCHER_LENGTH} 字符`,
    };
  }
  const redosError = detectCatastrophicBacktracking(matcher);
  if (redosError) {
    return { valid: false, error: redosError };
  }
  try {
    // 仅编译校验语法，绝不执行匹配
    new RegExp(matcher);
    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface ParsedCommandFirstToken { // 纯只读命令首可执行词解析结果
  readonly executableToken?: string;
  readonly hasShellMetachar: boolean;
  readonly warnings: string[];
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/; // POSIX 前置环境变量赋值模式

/**
 * 纯字符串状态机解析用户 command 的首个可执行程序名/路径：
 * - 跳过前置 `KEY=VAL` 环境变量赋值；
 * - 正确处理单引号、双引号与反斜杠转义；
 * - 遇 `;`/`&&`/`||`/`|` 等复合连接符仅截断分析首段并记录风险提示，绝不执行任何命令。
 */
export function parseFirstCommandExecutable(command: string): ParsedCommandFirstToken {
  const warnings: string[] = [];
  const trimmed = command.trim();
  if (!trimmed) {
    warnings.push("command 为空，请填写可执行命令或脚本路径");
    return { hasShellMetachar: false, warnings };
  }

  const tokens: Array<{ value: string; quoted: boolean }> = [];
  let current = "";
  let currentHasChars = false;
  let currentQuoted = false;
  let quoteMode: "'" | '"' | null = null;
  let hasShellMetachar = false;

  const flushToken = (): void => {
    if (currentHasChars) {
      tokens.push({ value: current, quoted: currentQuoted });
      current = "";
      currentHasChars = false;
      currentQuoted = false;
    }
  };

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;

    if (quoteMode === "'") {
      if (ch === "'") {
        quoteMode = null;
      } else {
        current += ch;
        currentHasChars = true;
      }
      continue;
    }

    if (quoteMode === '"') {
      if (ch === '"') {
        quoteMode = null;
      } else if (ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
        currentHasChars = true;
      } else {
        if ((ch === "$" && trimmed[i + 1] === "(") || ch === "`") {
          hasShellMetachar = true;
        }
        current += ch;
        currentHasChars = true;
      }
      continue;
    }

    // 非引号态：检测 shell 命令链/替换元字符
    if (ch === ";" || ch === "|" || ch === "&" || ch === "`" || ch === ">" || ch === "<" || (ch === "$" && trimmed[i + 1] === "(")) {
      hasShellMetachar = true;
      if (ch === ";" || ch === "|" || ch === "&") {
        // 遇到命令分隔符即截断，仅检查首条命令的可执行文件
        flushToken();
        break;
      }
    }

    if (ch === "'" || ch === '"') {
      quoteMode = ch;
      currentQuoted = true;
      currentHasChars = true;
      continue;
    }

    if (ch === "\\" && i + 1 < trimmed.length) {
      current += trimmed[i + 1]!;
      currentHasChars = true;
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }

    current += ch;
    currentHasChars = true;
  }
  flushToken();

  if (quoteMode !== null) {
    warnings.push("command 存在未闭合的引号");
  }
  if (hasShellMetachar) {
    warnings.push("检测到 Shell 元字符或复合命令语法，仅只读校验首条可执行项且不会执行命令");
  }

  // 跳过前置未加引号的 KEY=VAL 环境变量赋值（例如 FOO=bar NODE_ENV=test /usr/bin/node ...）
  for (const token of tokens) {
    if (!token.quoted && ENV_ASSIGNMENT_RE.test(token.value)) {
      continue;
    }
    if (token.value.length > 0) {
      return { executableToken: token.value, hasShellMetachar, warnings };
    }
  }

  warnings.push("未能从 command 中解析出可执行程序（仅包含环境变量赋值或空白）");
  return { hasShellMetachar, warnings };
}

/**
 * 纯只读通过 fs.stat + fs.access(X_OK) 校验单个文件路径是否存在且可执行。
 */
async function probeFileExecutable(filePath: string): Promise<{ exists: boolean; executable: boolean; isDirectory: boolean }> {
  try {
    const st = await fs.stat(filePath);
    if (st.isDirectory()) {
      return { exists: false, executable: false, isDirectory: true };
    }
    if (!st.isFile()) {
      return { exists: false, executable: false, isDirectory: false };
    }
    try {
      await fs.access(filePath, fsConstants.X_OK);
      return { exists: true, executable: true, isDirectory: false };
    } catch {
      return { exists: true, executable: false, isDirectory: false };
    }
  } catch {
    return { exists: false, executable: false, isDirectory: false };
  }
}

/**
 * 纯只读校验 Hook 规则条目：
 * 1. 按目标 CLI 校验事件是否在白名单内；
 * 2. 校验 matcher 正则长度、ReDoS 风险与语法；
 * 3. 安全解析 command 首可执行项并仅经 fs.stat + fs.access(X_OK) 验证存在性与可执行权限（严禁 spawn/exec/eval）。
 */
export async function validateHookEntry(params: {
  target: CliHookTargetId;
  event: string;
  matcher?: string;
  command: string;
  paths: PathResolver;
}): Promise<CliHookValidateEntryResult> {
  const warnings: string[] = [];
  const supportedEvents = [...SUPPORTED_CLI_HOOK_EVENTS[params.target]];
  const normalizedEvent = params.event.trim();
  const eventValid = supportedEvents.includes(normalizedEvent);

  if (params.target === "pi") {
    warnings.push("Pi 独立扩展脚本为物理只读受保护资源，不支持通过 Control Center 编辑或新增声明式 Hook");
  } else if (!eventValid) {
    warnings.push(`目标 ${params.target} 不支持事件 "${normalizedEvent || "(空)"}"`);
  }

  const regexCheck = validateHookMatcherRegex(params.matcher);
  const parsedCmd = parseFirstCommandExecutable(params.command);
  warnings.push(...parsedCmd.warnings);

  let commandExecutable: string | undefined;
  let commandExists = false;
  let executable = false;

  if (parsedCmd.executableToken) {
    const rawExec = parsedCmd.executableToken;
    const isTildePath = rawExec === "~" || rawExec.startsWith("~/");
    const expanded = isTildePath
      ? path.join(params.paths.homeDir(), rawExec.slice(2))
      : rawExec;
    const isExplicitPath = isTildePath || expanded.includes("/") || expanded.includes("\\");

    if (isExplicitPath) {
      const resolved = path.resolve(expanded);
      commandExecutable = resolved;
      if (!path.isAbsolute(expanded)) {
        warnings.push("检测到相对可执行路径，建议改为绝对路径以避免工作目录变化导致 Hook 失效");
      }
      const probe = await probeFileExecutable(resolved);
      commandExists = probe.exists;
      executable = probe.executable;
      if (probe.isDirectory) {
        warnings.push(`目标路径是目录而非可执行文件: ${resolved}`);
      } else if (!probe.exists) {
        warnings.push(`未找到可执行文件: ${resolved}`);
      } else if (!probe.executable) {
        warnings.push(`文件存在但缺少可执行权限 (chmod +x): ${resolved}`);
      }
    } else {
      // 裸命令名：只读遍历 PATH，绝不调用 which/shell
      commandExecutable = rawExec;
      const pathEnv = params.paths.getEnv().PATH ?? "";
      const dirs = pathEnv.split(path.delimiter).filter((d) => d.trim().length > 0);
      let firstExistingPath: string | undefined;
      for (const dir of dirs) {
        const candidate = path.join(dir, rawExec);
        const probe = await probeFileExecutable(candidate);
        if (probe.exists && probe.executable) {
          commandExecutable = candidate;
          commandExists = true;
          executable = true;
          break;
        }
        if (probe.exists && !firstExistingPath) {
          firstExistingPath = candidate;
        }
      }
      if (!commandExists && firstExistingPath) {
        commandExecutable = firstExistingPath;
        commandExists = true;
        executable = false;
        warnings.push(`在 PATH 中找到文件但缺少可执行权限 (chmod +x): ${firstExistingPath}`);
      } else if (!commandExists) {
        warnings.push(`在 PATH 中未找到可执行命令 "${rawExec}"`);
      }
    }
  }

  const valid = eventValid && regexCheck.valid && commandExists && executable;
  return {
    valid,
    eventValid,
    supportedEvents,
    regexValid: regexCheck.valid,
    ...(regexCheck.error ? { regexError: regexCheck.error } : {}),
    ...(commandExecutable ? { commandExecutable } : {}),
    commandExists,
    executable,
    warnings,
  };
}
