import {
  addPatternRule,
  DEFAULT_SETTINGS,
  validateAutoRetrySettings,
  type AutoRetrySettings,
  type PatternRuleField,
} from "../shared/settings";

export interface AutoRetryFormDraft {
  enabled: boolean;
  enableMainSession: boolean;
  enableSubagent: boolean;
  notifyParentOnSubagentRetry: boolean;
  autoDetectUnknownTransient: boolean;
  maxRetriesText: string;
  backoffMsText: string;
  maxOfflineWaitSecText: string;
  probeIntervalSecText: string;
  autoDetectMaxRetriesText: string;
  maxRetryAfterSecText: string;
  customMatchPatternsText: string;
  excludePatternsText: string;
  retryPrompt: string;
  toolAwareRetryPrompt: string;
}

export type AutoRetryFormErrors = Partial<Record<keyof AutoRetrySettings, string>>;

export type NumericDraftField =
  | "maxRetriesText"
  | "backoffMsText"
  | "maxOfflineWaitSecText"
  | "probeIntervalSecText"
  | "autoDetectMaxRetriesText"
  | "maxRetryAfterSecText";

export interface SettingsPersistPort {
  readonly values: AutoRetrySettings;
  readonly revision: string;
  readonly saveError?: string | null;
  save(values: AutoRetrySettings, revision: string): Promise<boolean>;
  reload(): Promise<void>;
}

/**
 * 将已就绪的 AutoRetrySettings 序列化为客户端表单草稿模型（零 React/Node 依赖）。
 */
export function settingsToFormDraft(settings: AutoRetrySettings = DEFAULT_SETTINGS): AutoRetryFormDraft {
  return {
    enabled: settings.enabled,
    enableMainSession: settings.enableMainSession,
    enableSubagent: settings.enableSubagent,
    notifyParentOnSubagentRetry: settings.notifyParentOnSubagentRetry,
    autoDetectUnknownTransient: settings.autoDetectUnknownTransient,
    maxRetriesText: String(settings.maxRetries),
    backoffMsText: settings.backoffMs.join(", "),
    maxOfflineWaitSecText: String(settings.maxOfflineWaitSec),
    probeIntervalSecText: String(settings.probeIntervalSec),
    autoDetectMaxRetriesText: String(settings.autoDetectMaxRetries),
    maxRetryAfterSecText: String(settings.maxRetryAfterSec),
    customMatchPatternsText: settings.customMatchPatterns.join("\n"),
    excludePatternsText: settings.excludePatterns.join("\n"),
    retryPrompt: settings.retryPrompt,
    toolAwareRetryPrompt: settings.toolAwareRetryPrompt,
  };
}

/**
 * 严格解析整数字段文本；非整数或含小数/非数字字符时返回 null，交由共享校验器生成精确错误。
 */
export function parseStrictInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * 解析逗号分隔的退避间隔数组（ms）。
 * 空白文本返回空数组 `[]` 交由 validateAutoRetrySettings 报空数组错误；若含非整数项则返回语法错误。
 */
export function parseBackoffMsText(
  raw: string,
): { ok: true; value: number[] } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: [] };
  }
  const parts = trimmed.split(",").map((part) => part.trim());
  const values: number[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]!;
    if (!token) {
      return { ok: false, error: `退避间隔第 ${i + 1} 项不能为空` };
    }
    const num = parseStrictInteger(token);
    if (num === null) {
      return { ok: false, error: `退避间隔第 ${i + 1} 项必须是整数（单位 ms）` };
    }
    values.push(num);
  }
  return { ok: true, value: values };
}

/**
 * 解析换行分隔的正则规则列表（忽略空行）。
 */
export function parsePatternLines(raw: string): string[] {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export type ValidateDraftResult =
  | { ok: true; settings: AutoRetrySettings }
  | { ok: false; errors: AutoRetryFormErrors };

/**
 * 将表单草稿解析并调用共享 validateAutoRetrySettings 进行全字段校验，精确映射字段级行内错误。
 */
export function validateAndBuildSettingsFromDraft(draft: AutoRetryFormDraft): ValidateDraftResult {
  const backoffParsed = parseBackoffMsText(draft.backoffMsText);
  const maxRetries = parseStrictInteger(draft.maxRetriesText);
  const maxOfflineWaitSec = parseStrictInteger(draft.maxOfflineWaitSecText);
  const probeIntervalSec = parseStrictInteger(draft.probeIntervalSecText);
  const autoDetectMaxRetries = parseStrictInteger(draft.autoDetectMaxRetriesText);
  const maxRetryAfterSec = parseStrictInteger(draft.maxRetryAfterSecText);

  const candidate: AutoRetrySettings = {
    enabled: draft.enabled,
    enableMainSession: draft.enableMainSession,
    enableSubagent: draft.enableSubagent,
    notifyParentOnSubagentRetry: draft.notifyParentOnSubagentRetry,
    autoDetectUnknownTransient: draft.autoDetectUnknownTransient,
    maxRetries: maxRetries ?? Number.NaN,
    backoffMs: backoffParsed.ok ? backoffParsed.value : [],
    maxOfflineWaitSec: maxOfflineWaitSec ?? Number.NaN,
    probeIntervalSec: probeIntervalSec ?? Number.NaN,
    autoDetectMaxRetries: autoDetectMaxRetries ?? Number.NaN,
    maxRetryAfterSec: maxRetryAfterSec ?? Number.NaN,
    customMatchPatterns: parsePatternLines(draft.customMatchPatternsText),
    excludePatterns: parsePatternLines(draft.excludePatternsText),
    retryPrompt: draft.retryPrompt,
    toolAwareRetryPrompt: draft.toolAwareRetryPrompt,
  };

  const validation = validateAutoRetrySettings(candidate);
  const errors: AutoRetryFormErrors = validation.ok ? {} : { ...validation.errors };
  if (!backoffParsed.ok) {
    errors.backoffMs = backoffParsed.error;
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, settings: candidate };
}

export type SaveFormDraftResult =
  | { ok: true; settings: AutoRetrySettings }
  | { ok: false; kind: "validation"; errors: AutoRetryFormErrors }
  | { ok: false; kind: "save_failed"; error: string };

/**
 * 校验并持久化表单草稿；校验失败时不调用 settings.save（完整保留用户输入），保存失败/冲突时自动 reload。
 */
export async function saveFormDraft(
  draft: AutoRetryFormDraft,
  port: SettingsPersistPort,
): Promise<SaveFormDraftResult> {
  const validated = validateAndBuildSettingsFromDraft(draft);
  if (!validated.ok) {
    return { ok: false, kind: "validation", errors: validated.errors };
  }

  const saved = await port.save(validated.settings, port.revision);
  if (!saved) {
    const errorMessage = port.saveError ?? "配置保存失败，可能存在版本冲突，已刷新最新配置";
    await port.reload();
    return { ok: false, kind: "save_failed", error: errorMessage };
  }

  return { ok: true, settings: validated.settings };
}

export type QuickPatternRuleOutcome =
  | { ok: true; added: boolean; pattern: string; settings: AutoRetrySettings }
  | { ok: false; error: string };

/**
 * 一键加白 / 一键加黑编排（RULE-07）：
 * 基于最新 readyValues 调用共享 addPatternRule（前置脱敏 -> <=240 截断 -> 元字符转义 -> <=300 收缩 -> 去重），
 * 仅当新增规则时调用 settings.save 持久化，使服务端 settingsHandle.subscribe 立即热生效。
 */
export async function applyQuickPatternRule(
  port: SettingsPersistPort,
  field: PatternRuleField,
  rawSummary: string,
): Promise<QuickPatternRuleOutcome> {
  const result = addPatternRule(port.values, field, rawSummary);
  if (!result.ok) {
    return { ok: false, error: result.error };
  }

  if (!result.added) {
    return {
      ok: true,
      added: false,
      pattern: result.pattern,
      settings: port.values,
    };
  }

  const saved = await port.save(result.settings, port.revision);
  if (!saved) {
    const errorMessage = port.saveError ?? "规则保存失败，可能存在配置版本冲突，已刷新最新配置";
    await port.reload();
    return { ok: false, error: errorMessage };
  }

  return {
    ok: true,
    added: true,
    pattern: result.pattern,
    settings: result.settings,
  };
}
