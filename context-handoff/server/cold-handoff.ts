import fs from "node:fs";
import { resolveThresholdEnvFilePath } from "./env-thresholds";

/** 主会话 AGY 冷缓存原地交接默认 token 阈值（120K）。 */
export const DEFAULT_MAIN_COLD_THRESHOLD_TOKENS = 120_000;
/** 主会话 AGY 冷缓存原地交接默认最小闲置秒数（300s = 5 分钟）。 */
export const DEFAULT_COLD_GAP_SECONDS = 300;

/** 冷缓存配置白名单环境变量名（独立于 4 键 context thresholds）。 */
export const AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR = "AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS";
export const AGENT_CTX_COLD_GAP_SECONDS_VAR = "AGENT_CTX_COLD_GAP_SECONDS";

const STRICT_DECIMAL_INT_RE = /^\d+$/;
const MAX_DECIMAL_DIGITS = 10;
const EXPORT_PREFIX_RE = /^export\s+/;

export type ColdConfigSource = "env-file" | "process.env" | "default";

export interface ResolvedColdHandoffConfig {
  /** 是否启用冷缓存待切（thresholdTokens > 0）。 */
  enabled: boolean;
  /** 生效 token 阈值；0 表示显式关闭。 */
  thresholdTokens: number;
  /** 生效最小闲置秒数（严格正整数）。 */
  gapSeconds: number;
  thresholdSource: ColdConfigSource;
  gapSource: ColdConfigSource;
}

/**
 * 严格解析冷缓存 token 阈值：
 * - 允许 0（显式关闭）或正整数（1..10 位纯十进制安全整数）；
 * - 拒绝负数、小数、科学计数法、带单位后缀或超长字符串，非法值返回 null 交由下一层回退。
 */
export function parseColdThresholdTokens(raw: string | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_DECIMAL_DIGITS) return null;
  if (!STRICT_DECIMAL_INT_RE.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

/**
 * 严格解析冷缓存最小闲置秒数：
 * - 仅允许严格正整数（> 0，1..10 位纯十进制安全整数）；
 * - 0、负数、小数或畸形文本返回 null 交由下一层回退。
 */
export function parseColdGapSeconds(raw: string | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_DECIMAL_DIGITS) return null;
  if (!STRICT_DECIMAL_INT_RE.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

function unwrapEnvValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("\"") || trimmed.startsWith("'")) {
    const quote = trimmed[0]!;
    const closeIdx = trimmed.indexOf(quote, 1);
    if (closeIdx > 0) {
      const trailing = trimmed.slice(closeIdx + 1).trim();
      if (trailing === "" || trailing.startsWith("#")) {
        return trimmed.slice(1, closeIdx).trim();
      }
    }
    return trimmed;
  }
  const commentIdx = trimmed.search(/\s+#/);
  return commentIdx >= 0 ? trimmed.slice(0, commentIdx).trim() : trimmed;
}

/**
 * 解析 .env 内容中的两个冷缓存白名单键（忽略其他任意键与注释）。
 * 仅在值通过严格校验后写入，避免后出现的非法行覆盖前一条合法配置。
 */
export function parseColdEnvFileContent(content: string): {
  thresholdTokens?: number;
  gapSeconds?: number;
} {
  const result: { thresholdTokens?: number; gapSeconds?: number } = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.replace(EXPORT_PREFIX_RE, "");
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    if (
      key !== AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR &&
      key !== AGENT_CTX_COLD_GAP_SECONDS_VAR
    ) {
      continue;
    }
    const candidate = unwrapEnvValue(withoutExport.slice(eqIdx + 1));
    if (key === AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR) {
      const parsed = parseColdThresholdTokens(candidate);
      if (parsed !== null) result.thresholdTokens = parsed;
    } else {
      const parsed = parseColdGapSeconds(candidate);
      if (parsed !== null) result.gapSeconds = parsed;
    }
  }
  return result;
}

function readColdEnvFile(envFilePath: string | null): {
  thresholdTokens?: number;
  gapSeconds?: number;
} {
  if (!envFilePath) return {};
  try {
    if (!fs.statSync(envFilePath).isFile()) return {};
    return parseColdEnvFileContent(fs.readFileSync(envFilePath, "utf8"));
  } catch {
    return {};
  }
}

/**
 * 解析主会话 AGY 冷缓存原地交接配置：
 * 优先级严格为 `.env 文件 > process.env > 默认值 (120000 / 300)`。
 */
export function resolveColdHandoffConfig(
  env: NodeJS.ProcessEnv = process.env,
  envFile?: string | null,
): ResolvedColdHandoffConfig {
  const envFilePath = resolveThresholdEnvFilePath(env, envFile);
  const fileValues = readColdEnvFile(envFilePath);

  let thresholdTokens = DEFAULT_MAIN_COLD_THRESHOLD_TOKENS;
  let thresholdSource: ColdConfigSource = "default";
  if (fileValues.thresholdTokens !== undefined) {
    thresholdTokens = fileValues.thresholdTokens;
    thresholdSource = "env-file";
  } else {
    const procVal = parseColdThresholdTokens(env[AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS_VAR]);
    if (procVal !== null) {
      thresholdTokens = procVal;
      thresholdSource = "process.env";
    }
  }

  let gapSeconds = DEFAULT_COLD_GAP_SECONDS;
  let gapSource: ColdConfigSource = "default";
  if (fileValues.gapSeconds !== undefined) {
    gapSeconds = fileValues.gapSeconds;
    gapSource = "env-file";
  } else {
    const procGap = parseColdGapSeconds(env[AGENT_CTX_COLD_GAP_SECONDS_VAR]);
    if (procGap !== null) {
      gapSeconds = procGap;
      gapSource = "process.env";
    }
  }

  return {
    enabled: thresholdTokens > 0,
    thresholdTokens,
    gapSeconds,
    thresholdSource,
    gapSource,
  };
}

/** 判断一条 pendingSilentInPlace 记录是否为冷缓存待切（区别于旧 300K 静默待切）。 */
export function isColdPendingSilentInPlace(
  pending: { coldMinIdleSeconds?: unknown } | null | undefined,
): boolean {
  return (
    typeof pending?.coldMinIdleSeconds === "number" &&
    Number.isFinite(pending.coldMinIdleSeconds) &&
    pending.coldMinIdleSeconds > 0
  );
}
