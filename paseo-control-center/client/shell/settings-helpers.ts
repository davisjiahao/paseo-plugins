import {
  DEFAULT_MAX_GATEWAY_BODY_BYTES,
  MAX_GATEWAY_BODY_BYTES,
  MAX_SNAPSHOT_RETENTION,
  MIN_GATEWAY_BODY_BYTES,
  MIN_SNAPSHOT_RETENTION,
} from "../../shared/constants"; // 引入端口、快照与网关请求体门禁范围常量
import {
  type ControlCenterSettings,
  GatewayPortSchema,
  type SyncPolicy,
  validateControlCenterSettings,
} from "../../shared/settings"; // 引入 Settings 强校验 Schema 与类型

// 改动原因：P2-B 抽离 SettingsScreen 纯校验与格式化逻辑，支持 maxGatewayBodyBytes（64KB–64MB，MB/KB/B 输入与回显）并确保保存设置时完整保留不静默重置；影响范围：client/shell/SettingsScreen.tsx

const BYTES_PER_KB = 1024;
const BYTES_PER_MB = 1024 * 1024;

export interface SettingsFormDraft { // 设置表单 4 字段用户输入草稿
  readonly portDraft: string;
  readonly retentionDraft: string;
  readonly syncPolicyDraft: SyncPolicy;
  readonly bodyLimitDraft: string;
}

export type ParseGatewayBodyLimitResult =
  | { readonly ok: true; readonly bytes: number; readonly normalizedDisplay: string; readonly wasBlank: boolean }
  | { readonly ok: false; readonly message: string };

export type ValidateSettingsFormResult =
  | {
      readonly ok: true;
      readonly value: ControlCenterSettings;
      readonly normalizedPortDisplay: string | null;
      readonly normalizedBodyLimitDisplay: string | null;
    }
  | {
      readonly ok: false;
      readonly portError: string | null;
      readonly retentionError: string | null;
      readonly bodyLimitError: string | null;
      readonly summaryError: string;
      readonly firstInvalidField: "port" | "retention" | "bodyLimit";
    };

/**
 * 将字节数格式化为人类可读且无损往返的 MB / KB / B 展示文本（如 16MB、64KB、65537B）。
 */
export function formatGatewayBodyLimitInput(bytes: number): string {
  const safeBytes =
    typeof bytes === "number" && Number.isInteger(bytes) && bytes > 0 ? bytes : DEFAULT_MAX_GATEWAY_BODY_BYTES;
  if (safeBytes % BYTES_PER_MB === 0) {
    return `${safeBytes / BYTES_PER_MB}MB`;
  }
  if (safeBytes % BYTES_PER_KB === 0) {
    return `${safeBytes / BYTES_PER_KB}KB`;
  }
  return `${safeBytes}B`;
}

/**
 * 解析并校验网关最大请求体输入（支持 MB/M、KB/K、B 及默认按 MB 解析的纯数字；留空恢复默认 16MB）。
 */
export function parseGatewayBodyLimitInput(raw: string): ParseGatewayBodyLimitResult {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return {
      ok: true,
      bytes: DEFAULT_MAX_GATEWAY_BODY_BYTES,
      normalizedDisplay: formatGatewayBodyLimitInput(DEFAULT_MAX_GATEWAY_BODY_BYTES),
      wasBlank: true,
    };
  }

  const matched = /^(\d+(?:\.\d+)?)\s*(mb|m|kb|k|b)?$/i.exec(trimmed);
  if (!matched) {
    return {
      ok: false,
      message: "网关最大请求体格式无效，请输入 64KB–64MB 之间的值（如 16MB、512KB 或 65536B）。",
    };
  }

  const numeric = Number(matched[1]);
  const unit = (matched[2] ?? "mb").toLowerCase();
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return {
      ok: false,
      message: "网关最大请求体必须为大于 0 的数字（范围 64KB–64MB）。",
    };
  }

  let rawBytes: number;
  if (unit === "b") {
    if (!Number.isInteger(numeric)) {
      return { ok: false, message: "按字节 (B) 指定网关最大请求体时必须为整数。" };
    }
    rawBytes = numeric;
  } else if (unit === "kb" || unit === "k") {
    rawBytes = numeric * BYTES_PER_KB;
  } else {
    rawBytes = numeric * BYTES_PER_MB;
  }

  if (!Number.isInteger(rawBytes)) {
    return {
      ok: false,
      message: "网关最大请求体换算为字节后必须为整数（请使用如 16MB、1.5MB 或整数 KB）。",
    };
  }

  if (rawBytes < MIN_GATEWAY_BODY_BYTES || rawBytes > MAX_GATEWAY_BODY_BYTES) {
    return {
      ok: false,
      message: "网关最大请求体必须在 64KB–64MB 之间（例如 64KB、16MB、64MB）。",
    };
  }

  return {
    ok: true,
    bytes: rawBytes,
    normalizedDisplay: formatGatewayBodyLimitInput(rawBytes),
    wasBlank: false,
  };
}

/**
 * 校验 SettingsScreen 全量 4 字段草稿并产出严格对齐 ControlCenterSettingsSchema 的保存载荷，避免丢弃 maxGatewayBodyBytes。
 */
export function validateSettingsFormDraft(draft: SettingsFormDraft): ValidateSettingsFormResult {
  let portError: string | null = null;
  let retentionError: string | null = null;
  let bodyLimitError: string | null = null;

  const portParsed = GatewayPortSchema.safeParse(draft.portDraft);
  if (!portParsed.success) {
    portError = portParsed.error.issues[0]?.message ?? "端口必须为 1024–65535 之间的整数";
  }

  const trimmedRetention = draft.retentionDraft.trim();
  const retentionNum = /^\d+$/.test(trimmedRetention) ? Number(trimmedRetention) : Number.NaN;
  if (
    !Number.isInteger(retentionNum) ||
    retentionNum < MIN_SNAPSHOT_RETENTION ||
    retentionNum > MAX_SNAPSHOT_RETENTION
  ) {
    retentionError = `快照保留数必须为 ${MIN_SNAPSHOT_RETENTION}–${MAX_SNAPSHOT_RETENTION} 之间的整数`;
  }

  const bodyLimitParsed = parseGatewayBodyLimitInput(draft.bodyLimitDraft);
  if (!bodyLimitParsed.ok) {
    bodyLimitError = bodyLimitParsed.message;
  }

  if (portError || retentionError || bodyLimitError) {
    const firstInvalidField: "port" | "retention" | "bodyLimit" = portError
      ? "port"
      : retentionError
        ? "retention"
        : "bodyLimit";
    return {
      ok: false,
      portError,
      retentionError,
      bodyLimitError,
      summaryError: portError ?? retentionError ?? bodyLimitError ?? "设置参数校验失败",
      firstInvalidField,
    };
  }

  const validated = validateControlCenterSettings({
    port: portParsed.data,
    snapshotRetention: retentionNum,
    syncPolicy: draft.syncPolicyDraft,
    maxGatewayBodyBytes: (bodyLimitParsed as Extract<ParseGatewayBodyLimitResult, { ok: true }>).bytes,
  });

  if (!validated.ok) {
    return {
      ok: false,
      portError: null,
      retentionError: null,
      bodyLimitError: null,
      summaryError: validated.message,
      firstInvalidField: "port",
    };
  }

  return {
    ok: true,
    value: validated.value,
    normalizedPortDisplay: draft.portDraft.trim() === "" ? String(validated.value.port) : null,
    normalizedBodyLimitDisplay: (bodyLimitParsed as Extract<ParseGatewayBodyLimitResult, { ok: true }>).wasBlank
      ? formatGatewayBodyLimitInput(validated.value.maxGatewayBodyBytes)
      : null,
  };
}
