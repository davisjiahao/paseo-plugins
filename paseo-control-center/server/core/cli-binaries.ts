import { execFile } from "node:child_process"; // 仅使用 execFile 直接调用白名单二进制，严禁 exec / shell 拼接
import { constants as fsConstants } from "node:fs"; // 引入 X_OK 可执行权限常量
import fs from "node:fs/promises"; // 引入只读 stat/access 定位 PATH 内可执行文件
import path from "node:path"; // 引入路径拼接与 PATH 分隔符
import { MANAGED_TARGET_IDS } from "../../shared/constants"; // 引入 7 个受管 CLI 固定顺序
import type { CliBinaryStatus } from "../../shared/rpc"; // 引入契约输出类型
import type { ManagedTargetId } from "../../shared/types"; // 引入受管目标 ID 联合类型
import type { Redactor } from "./redactor"; // 引入统一脱敏器清洗版本号输出

// B1b：实现纯只读白名单本机 CLI 二进制探测（严禁 shell 拼接，单目标硬超时 <=2000ms，支持注入离线 runner）

export const MAX_BINARY_PROBE_TIMEOUT_MS = 2000; // 单目标硬超时上限（毫秒）
export const MAX_BINARY_VERSION_LENGTH = 120; // 版本号首行最大保留字符长度

interface CliBinarySpec { // 单目标白名单二进制定义
  readonly target: ManagedTargetId;
  readonly candidates: readonly string[]; // 按优先级排列的白名单可执行名（硬编码，绝不接受外部输入）
  readonly installHint: string; // 未安装时的安装提示
}

/**
 * 全部 7 个受管目标的硬编码二进制名白名单与安装指引。
 */
export const CLI_BINARY_SPECS: Readonly<Record<ManagedTargetId, CliBinarySpec>> = {
  agy: {
    target: "agy",
    candidates: ["agy", "antigravity"],
    installHint: "请安装 Antigravity CLI（agy）并确保其位于 PATH 中",
  },
  codex: {
    target: "codex",
    candidates: ["codex"],
    installHint: "npm install -g @openai/codex",
  },
  claude: {
    target: "claude",
    candidates: ["claude"],
    installHint: "npm install -g @anthropic-ai/claude-code",
  },
  pi: {
    target: "pi",
    candidates: ["pi"],
    installHint: "npm install -g @mariozechner/pi-coding-agent",
  },
  opencode: {
    target: "opencode",
    candidates: ["opencode"],
    installHint: "brew install anomalyco/tap/opencode",
  },
  hermes: {
    target: "hermes",
    candidates: ["hermes"],
    installHint: "请安装 Hermes Agent 并确保 hermes 位于 PATH 中",
  },
  paseo: {
    target: "paseo",
    candidates: ["paseo"],
    installHint: "npm install -g @getpaseo/cli",
  },
};

export interface BinaryProbeRequest { // 单次探测执行入参（供默认 execFile 与单测注入 runner 共用）
  readonly target: ManagedTargetId;
  readonly binaryName: string;
  readonly args: readonly ["--version"];
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
}

export interface BinaryProbeOutcome { // 单次探测原始结果
  readonly ok: boolean;
  readonly resolvedPath?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly timedOut?: boolean;
  readonly errorCode?: string;
}

export type BinaryProbeRunner = (request: BinaryProbeRequest) => Promise<BinaryProbeOutcome>; // 可注入离线探测 runner 签名

/**
 * 纯只读扫描 PATH 定位白名单二进制首个可执行绝对路径（绝不启动 which/shell）。
 */
async function resolveExecutableInPath(binaryName: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const pathEnv = env.PATH ?? "";
  if (!pathEnv) return undefined;
  const dirs = pathEnv.split(path.delimiter).filter((dir) => dir.trim().length > 0);
  for (const dir of dirs) {
    const candidate = path.join(dir, binaryName);
    try {
      const st = await fs.stat(candidate);
      if (!st.isFile()) continue;
      await fs.access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // 不存在或不可执行时继续向后查找
    }
  }
  return undefined;
}

/**
 * 默认本机二进制探测 runner：仅经 child_process.execFile 传入固定 ["--version"]，强制短超时且禁 shell。
 */
export const defaultBinaryProbeRunner: BinaryProbeRunner = async (request) => {
  const resolvedPath = await resolveExecutableInPath(request.binaryName, request.env);
  const executable = resolvedPath ?? request.binaryName;
  const effectiveTimeoutMs = Math.max(1, Math.min(request.timeoutMs, MAX_BINARY_PROBE_TIMEOUT_MS));

  return new Promise<BinaryProbeOutcome>((resolve) => {
    execFile(
      executable,
      [...request.args],
      {
        timeout: effectiveTimeoutMs,
        maxBuffer: 64 * 1024,
        env: request.env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            ok: true,
            resolvedPath,
            stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
            stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
          });
          return;
        }
        const errObj = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        const timedOut = Boolean(errObj.killed || errObj.code === "ETIMEDOUT");
        resolve({
          ok: false,
          resolvedPath,
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
          stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
          timedOut,
          errorCode: typeof errObj.code === "string" ? errObj.code : timedOut ? "ETIMEDOUT" : "EXEC_FAILED",
        });
      },
    );
  });
};

/**
 * 从探测输出提取安全版本号：先脱敏防截断破坏凭据模式，再取首非空行并裁剪至 <=120 字符。
 */
function sanitizeVersionOutput(rawOutput: string | undefined, redactor: Redactor): string | undefined {
  if (!rawOutput) return undefined;
  const redactedFull = redactor.redactString(rawOutput);
  const firstNonEmptyLine = redactedFull
    .split(/\r?\n/)
    .map((line) => line.replace(/[\u0000-\u001f\u007f]/g, " ").trim())
    .find((line) => line.length > 0);
  if (!firstNonEmptyLine) return undefined;
  const clipped =
    firstNonEmptyLine.length > MAX_BINARY_VERSION_LENGTH
      ? firstNonEmptyLine.slice(0, MAX_BINARY_VERSION_LENGTH).trimEnd()
      : firstNonEmptyLine;
  return clipped.length > 0 ? redactor.redactString(clipped) : undefined;
}

export interface DetectCliBinariesOptions { // detectCliBinaries 可注入选项
  readonly targets?: readonly ManagedTargetId[]; // 省略时探测全部 7 个受管 CLI
  readonly env?: NodeJS.ProcessEnv; // 环境变量源（默认 process.env）
  readonly redactor: Redactor; // 统一脱敏器
  readonly runner?: BinaryProbeRunner; // 可选单测离线探测 runner
  readonly timeoutMs?: number; // 单目标探测超时（硬封顶 <=2000ms）
}

/**
 * 纯只读探测指定（或全部 7 个）受管 CLI 本机二进制安装与版本信息。
 */
export async function detectCliBinaries(
  options: DetectCliBinariesOptions,
): Promise<{ binaries: Record<string, CliBinaryStatus> }> {
  const requestedTargets = options.targets === undefined ? [...MANAGED_TARGET_IDS] : [...new Set(options.targets)];
  const env = options.env ?? process.env;
  const runner = options.runner ?? defaultBinaryProbeRunner;
  const targetTimeoutBudgetMs = Math.max(
    1,
    Math.min(options.timeoutMs ?? MAX_BINARY_PROBE_TIMEOUT_MS, MAX_BINARY_PROBE_TIMEOUT_MS),
  );

  const probeSingleTarget = async (target: ManagedTargetId): Promise<CliBinaryStatus> => {
    const spec = CLI_BINARY_SPECS[target];
    const deadline = Date.now() + targetTimeoutBudgetMs;

    for (const candidate of spec.candidates) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        break;
      }
      let outcome: BinaryProbeOutcome;
      try {
        outcome = await runner({
          target,
          binaryName: candidate,
          args: ["--version"],
          timeoutMs: remainingMs,
          env,
        });
      } catch {
        continue;
      }

      if (outcome.ok) {
        const version =
          sanitizeVersionOutput(outcome.stdout, options.redactor) ??
          sanitizeVersionOutput(outcome.stderr, options.redactor);
        return {
          target,
          installed: true,
          binaryName: candidate,
          ...(outcome.resolvedPath ? { resolvedPath: outcome.resolvedPath } : {}),
          ...(version ? { version } : {}),
          installHint: spec.installHint,
        };
      }

      // 若已命中超时，单目标预算已耗尽，停止继续尝试避免叠加等待
      if (outcome.timedOut) {
        break;
      }
    }

    return {
      target,
      installed: false,
      binaryName: spec.candidates[0]!,
      installHint: spec.installHint,
    };
  };

  const results = await Promise.all(requestedTargets.map((target) => probeSingleTarget(target)));
  const binaries: Record<string, CliBinaryStatus> = {};
  for (const item of results) {
    binaries[item.target] = item;
  }
  return { binaries };
}
