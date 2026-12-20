import type { TxKind, TxState } from "../../shared/types"; // 引入事务类型与状态枚举
import type { SemanticTone } from "./tokens"; // 引入全局语义色调类型

// 改动原因：P3-B2 新增超时/未知事务 pcc.tx.get 对账纯函数状态机与错误分类器；业务背景：接管或还原遇到 RPC 超时、网络断开或 unknown_journal_persist_failed 时，保留 txId 自动/手动对账并以单调 reconcileOpId 防止晚回包覆盖新状态，同时兼容老服务端未注册 pcc.tx.get 的优雅降级；影响范围：client/shell/ControlCenterScreen.tsx、TakeoverModal.tsx、takeover-preview-state.ts、client/tabs/takeover/TakeoverTab.tsx

export type TxReconcileCategory = // 事务对账归类终态/过渡态枚举
  | "committed" // 已落盘生效（绿色确认 + 刷新目标 + 可安全关闭）
  | "rolled_back" // 失败且已自动回滚（恢复原配置，解除盲目重提交风险）
  | "failed" // 事务失败或二次回滚失败（展示中文原因与人工恢复提示）
  | "in_progress" // 仍在进行中/排队中/预提交中（黄/蓝提示 + 手动查询 + 阻止盲目重复提交）
  | "unsupported" // 老服务端不支持 pcc.tx.get（优雅降级提示手动刷新）
  | "not_found" // 服务端查无此事务（优雅降级提示手动刷新确认目标状态）
  | "query_error"; // 对账查询本身发生临时异常（保留手动重查按钮，阻止盲目重提）

export interface TxJournalRecordLike { // 兼容服务端 TxJournalEntry 及历史/扩展字段形态
  readonly opId?: string;
  readonly txId?: string;
  readonly kind?: TxKind | string;
  readonly targetId?: string;
  readonly state?: TxState | "pending" | "prepared" | "failed" | string;
  readonly status?: string;
  readonly preOpSnapshotId?: string;
  readonly preOpSnapshotPath?: string;
  readonly sourceSnapshotId?: string;
  readonly sourceSnapshotPath?: string;
  readonly error?: string;
  readonly updatedAt?: string;
}

export interface TxGetResultLike { // 匹配 shared/rpc.ts txGetRpc 出参结构
  readonly found: boolean;
  readonly activeInProcess?: boolean;
  readonly tx?: TxJournalRecordLike;
}

export interface TxReconcileOutcome { // 供 UI 渲染与交互守卫消费的结构化对账结果
  readonly category: TxReconcileCategory;
  readonly txId: string | null;
  readonly shortTxId: string | null;
  readonly badgeLabel: string;
  readonly tone: SemanticTone;
  readonly title: string;
  readonly message: string;
  readonly suggestion: string;
  readonly shouldRefreshTargets: boolean;
  readonly allowSafeClose: boolean;
  readonly blockResubmit: boolean;
  readonly canManualReconcile: boolean;
  readonly requiresManualRecovery: boolean;
}

export interface TxReconcileState { // 带单调 reconcileOpId 的对账纯状态机快照
  readonly txId: string | null;
  readonly kind: "takeover" | "restore";
  readonly targetId: string | null;
  readonly reconcileOpId: number;
  readonly reconciling: boolean;
  readonly outcome: TxReconcileOutcome | null;
  readonly triggerReason: string | null;
}

export type TxReconcileAction = // 对账状态机合法跃迁动作
  | { readonly type: "RESET" }
  | { readonly type: "CLEAR_TARGET"; readonly targetId: string }
  | {
      readonly type: "BEGIN_RECONCILE";
      readonly txId: string;
      readonly kind?: "takeover" | "restore";
      readonly targetId?: string | null;
      readonly triggerReason?: string | null;
    }
  | {
      readonly type: "RECONCILE_RESOLVED";
      readonly reconcileOpId: number;
      readonly outcome: TxReconcileOutcome;
    };

const DEFINITIVE_TERMINAL_RESULT_STATUSES = new Set([ // 已确认终态的直返状态集合（非未知态）
  "committed",
  "restored",
  "idempotent",
  "rejected",
  "rolled_back",
  "rolled_back_to_pre_restore",
  "rollback_failed",
]);

const UNKNOWN_OR_NON_TERMINAL_STATUSES = new Set([ // 触发 pcc.tx.get 对账的未知/非终态结果枚举
  "unknown_journal_persist_failed",
  "unknown",
  "in_progress",
  "pending",
  "prepared",
  "timeout",
  "timed_out",
]);

const TIMEOUT_OR_UNKNOWN_ERROR_CODES = new Set([ // 常见 RPC/传输超时或连接中断错误码
  "ETIMEDOUT",
  "TIMEOUT",
  "RPC_TIMEOUT",
  "DEADLINE_EXCEEDED",
  "ECONNRESET",
  "ECONNABORTED",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ABORT_ERR",
  "TX_UNKNOWN",
  "UNKNOWN_TX_STATE",
  "502",
  "503",
  "504",
]);

const TIMEOUT_OR_UNKNOWN_MESSAGE_RE =
  /timeout|timed\s*out|超时|deadline|abort(?:ed)?|econnreset|econnaborted|socket\s+hang\s+up|connection\s+(?:closed|reset|lost)|network\s+error|fetch\s+failed|unknown_journal_persist_failed|unknown\s+(?:state|outcome|status|tx)|未知状态|未知终态|504|502/i;

const EMBEDDED_TX_ID_RE = /(?:^|[\s([{"',;])(?:txId|opId|tx_id|op_id)\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9._:-]{1,127})["']?/i;

const UNSUPPORTED_RPC_CODES = new Set([ // 老服务端未注册 pcc.tx.get 常见 JSON-RPC / 插件错误码
  "-32601",
  "METHOD_NOT_FOUND",
  "RPC_NOT_FOUND",
  "NOT_IMPLEMENTED",
  "UNSUPPORTED",
  "ERR_RPC_NOT_FOUND",
]);

const UNSUPPORTED_RPC_MESSAGE_RE =
  /method\s+not\s+found|unknown\s+(?:rpc|method)|not\s+registered|not\s+implemented|no\s+(?:rpc\s+)?handler|unrecognized\s+(?:rpc|method)|不支持.*pcc\.tx\.get|pcc\.tx\.get.*(?:不存在|未注册|不支持)/i;

function readNonEmptyString(value: unknown): string | null { // 安全读取非空裁剪字符串
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asRecord(value: unknown): Record<string, unknown> | null { // 安全收窄非空对象
  if (!value || typeof value !== "object") return null;
  return value as Record<string, unknown>;
}

function readTxIdFromRecord(rec: Record<string, unknown>, depth = 0): string | null { // 从错误或结果对象中提取 txId/opId（最多递归 2 层防循环引用）
  const direct = readNonEmptyString(rec.txId) ?? readNonEmptyString(rec.opId);
  if (direct) return direct;
  if (depth >= 2) return null;
  for (const key of ["tx", "data", "details", "cause"] as const) {
    const nested = asRecord(rec[key]);
    if (nested) {
      const found = readTxIdFromRecord(nested, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function readTxIdFromMessage(message: string | null): string | null { // 从文本错误消息中提取显式 txId=... 或 opId=...
  if (!message) return null;
  const match = EMBEDDED_TX_ID_RE.exec(message);
  return match?.[1] ? match[1].trim() : null;
}

function extractErrorCode(err: unknown): string | null { // 读取错误对象上的数字或字符串错误码
  const rec = asRecord(err);
  if (!rec) return null;
  if (typeof rec.code === "number" && Number.isFinite(rec.code)) {
    return String(rec.code);
  }
  const directCode = readNonEmptyString(rec.code);
  if (directCode) return directCode;
  const nestedData = asRecord(rec.data);
  if (nestedData) {
    if (typeof nestedData.code === "number" && Number.isFinite(nestedData.code)) {
      return String(nestedData.code);
    }
    const dataCode = readNonEmptyString(nestedData.code);
    if (dataCode) return dataCode;
  }
  const nestedCause = asRecord(rec.cause);
  if (nestedCause) {
    if (typeof nestedCause.code === "number" && Number.isFinite(nestedCause.code)) {
      return String(nestedCause.code);
    }
    const causeCode = readNonEmptyString(nestedCause.code);
    if (causeCode) return causeCode;
  }
  return null;
}

function extractErrorMessage(err: unknown): string | null { // 安全提取脱敏友好错误摘要
  if (typeof err === "string") return readNonEmptyString(err);
  if (err instanceof Error) return readNonEmptyString(err.message) ?? readNonEmptyString(err.name);
  const rec = asRecord(err);
  if (!rec) return null;
  return (
    readNonEmptyString(rec.message) ??
    readNonEmptyString(rec.error) ??
    readNonEmptyString(asRecord(rec.data)?.message) ??
    readNonEmptyString(asRecord(rec.cause)?.message)
  );
}

function isTimeoutOrUnknownTransportError(err: unknown): boolean { // 判定异常是否属于超时/连接中断/未知事务终态
  if (typeof err === "string") {
    return TIMEOUT_OR_UNKNOWN_MESSAGE_RE.test(err);
  }
  const rec = asRecord(err);
  if (!rec) return false;

  const name = readNonEmptyString(rec.name);
  if (name === "TimeoutError" || name === "AbortError") {
    return true;
  }

  const code = extractErrorCode(rec);
  if (code && TIMEOUT_OR_UNKNOWN_ERROR_CODES.has(code.toUpperCase())) {
    return true;
  }

  const msg = extractErrorMessage(rec);
  if (msg && TIMEOUT_OR_UNKNOWN_MESSAGE_RE.test(msg)) {
    return true;
  }

  return false;
}

/**
 * 格式化事务 ID 为紧凑短码，便于弹窗与横幅卡片一眼辨识。
 */
export function formatShortTxId(txId: string | null | undefined): string | null {
  const normalized = readNonEmptyString(txId);
  if (!normalized) return null;
  if (normalized.length <= 16) return normalized;
  return `${normalized.slice(0, 8)}…${normalized.slice(-6)}`;
}

/**
 * 识别接管/还原返回或异常中的超时/未知态事务 ID（txId / opId）。
 * - 明确终态（committed/restored/idempotent/rejected/rolled_back/rollback_failed）返回 null；
 * - unknown_journal_persist_failed / in_progress / pending / prepared / 含 txId 错误 / 超时异常返回对应 txId（必要时回落到调用方持有的 fallbackTxId）。
 */
export function extractUnknownTxId(errOrResult: unknown, fallbackTxId?: string | null): string | null {
  const safeFallback = readNonEmptyString(fallbackTxId);
  if (errOrResult === null || errOrResult === undefined) return null;

  if (typeof errOrResult === "string") {
    const inlineId = readTxIdFromMessage(errOrResult);
    if (inlineId) return inlineId;
    return isTimeoutOrUnknownTransportError(errOrResult) ? safeFallback : null;
  }

  const rec = asRecord(errOrResult);
  if (!rec) return null;

  const isErrorLike = errOrResult instanceof Error || typeof rec.stack === "string";
  const rawStatus = readNonEmptyString(rec.status)?.toLowerCase() ?? readNonEmptyString(rec.state)?.toLowerCase() ?? null;

  // 1) 非 Error 返回体：优先按显式 status/state 区分确定终态与未知/非终态
  if (!isErrorLike && rawStatus) {
    if (DEFINITIVE_TERMINAL_RESULT_STATUSES.has(rawStatus)) {
      return null;
    }
    if (UNKNOWN_OR_NON_TERMINAL_STATUSES.has(rawStatus)) {
      return readTxIdFromRecord(rec) ?? safeFallback;
    }
  }

  // 2) 含显式 txId/opId 字段或消息内嵌 ID 的错误对象 / 未知对象
  const embeddedId = readTxIdFromRecord(rec) ?? readTxIdFromMessage(extractErrorMessage(rec));
  if (embeddedId) {
    return embeddedId;
  }

  // 3) 超时、断连或未知态传输异常：回落至调用方为本次 RPC 生成的 opId
  if (isTimeoutOrUnknownTransportError(rec)) {
    return safeFallback;
  }

  return null;
}

/**
 * 检测错误是否为老服务端尚未提供 pcc.tx.get RPC（Method not found 等）。
 */
export function isTxGetUnsupportedError(err: unknown): boolean {
  const code = extractErrorCode(err);
  if (code && UNSUPPORTED_RPC_CODES.has(code.toUpperCase())) {
    return true;
  }
  const msg = extractErrorMessage(err);
  if (msg && UNSUPPORTED_RPC_MESSAGE_RE.test(msg)) {
    return true;
  }
  return false;
}

function getActionLabel(kind: string | undefined): string { // 将事务类型映射为中文操作名
  if (kind === "restore") return "还原";
  if (kind === "hook_edit") return "Hook 编辑";
  return "接管";
}

function classifyTxRecord(
  record: TxJournalRecordLike,
  options: { readonly kind?: "takeover" | "restore"; readonly txId?: string | null; readonly activeInProcess?: boolean },
): TxReconcileOutcome {
  const txId = readNonEmptyString(record.opId) ?? readNonEmptyString(record.txId) ?? readNonEmptyString(options.txId);
  const shortTxId = formatShortTxId(txId);
  const actionLabel = getActionLabel(readNonEmptyString(record.kind) ?? options.kind);
  const rawState = (readNonEmptyString(record.state) ?? readNonEmptyString(record.status) ?? "").toLowerCase();
  const errorDetail = readNonEmptyString(record.error);
  const preOpPath = readNonEmptyString(record.preOpSnapshotPath);
  const sourcePath = readNonEmptyString(record.sourceSnapshotPath);

  if (options.activeInProcess) {
    return {
      category: "in_progress",
      txId,
      shortTxId,
      badgeLabel: "执行中",
      tone: "accent",
      title: `${actionLabel}事务仍在服务端执行中`,
      message: `该${actionLabel}事务仍持有服务端互斥锁，尚未落盘终态，请耐心等待。`,
      suggestion: "已阻止重复提交以防并发覆盖，请稍后点击「查询交易终态」确认结果。",
      shouldRefreshTargets: false,
      allowSafeClose: false,
      blockResubmit: true,
      canManualReconcile: true,
      requiresManualRecovery: false,
    };
  }

  if (rawState === "committed" || rawState === "restored" || rawState === "done" || rawState === "succeeded") {
    const isRestore = (readNonEmptyString(record.kind) ?? options.kind) === "restore";
    return {
      category: "committed",
      txId,
      shortTxId,
      badgeLabel: "已落盘生效",
      tone: "success",
      title: `${actionLabel}事务已落盘生效`,
      message: `对账确认该${actionLabel}事务已成功提交并写入目标配置，主屏目标状态将自动刷新。`,
      suggestion: isRestore ? "无需重复提交，目标状态已自动刷新。" : "无需重复提交，现在可以安全关闭弹窗。",
      shouldRefreshTargets: true,
      allowSafeClose: true,
      blockResubmit: true,
      canManualReconcile: false,
      requiresManualRecovery: false,
    };
  }

  if (rawState === "rolled_back" || rawState === "rolled_back_to_pre_restore") {
    return {
      category: "rolled_back",
      txId,
      shortTxId,
      badgeLabel: "已自动回滚",
      tone: "warning",
      title: `${actionLabel}未生效，已自动回滚`,
      message: errorDetail
        ? `服务端执行失败并已自动回滚至操作前快照：${errorDetail}`
        : `服务端执行未通过并已自动回滚至操作前快照，原配置保持完整。`,
      suggestion: "原事务已安全终止，排除上述原因后可点击「重新预览」再次安全发起。",
      shouldRefreshTargets: true,
      allowSafeClose: true,
      blockResubmit: false,
      canManualReconcile: false,
      requiresManualRecovery: false,
    };
  }

  if (rawState === "rollback_failed") {
    const pathParts = [
      sourcePath ? `源快照：${sourcePath}` : null,
      preOpPath ? `操作前像：${preOpPath}` : null,
    ].filter(Boolean);
    const pathHint = pathParts.length > 0 ? `（${pathParts.join(" ｜ ")}）` : "";
    return {
      category: "failed",
      txId,
      shortTxId,
      badgeLabel: "回滚失败",
      tone: "danger",
      title: `${actionLabel}失败且自动回滚失败`,
      message: errorDetail
        ? `写入与自动回滚均未成功：${errorDetail}${pathHint}`
        : `写入失败且自动回滚未能完成，目标文件可能处于半态${pathHint}。`,
      suggestion: "请勿重复提交，先依据上述快照路径完成人工恢复，再刷新目标状态核对。",
      shouldRefreshTargets: true,
      allowSafeClose: true,
      blockResubmit: true,
      canManualReconcile: false,
      requiresManualRecovery: true,
    };
  }

  if (rawState === "failed" || rawState === "error" || rawState === "aborted") {
    return {
      category: "failed",
      txId,
      shortTxId,
      badgeLabel: "事务失败",
      tone: "danger",
      title: `${actionLabel}事务执行失败`,
      message: errorDetail
        ? `服务端确认该${actionLabel}事务执行失败：${errorDetail}`
        : `服务端确认该${actionLabel}事务执行失败，未能落盘生效。`,
      suggestion: "请核对失败原因并刷新确认目标配置后，再决定是否重新预览重试。",
      shouldRefreshTargets: true,
      allowSafeClose: true,
      blockResubmit: false,
      canManualReconcile: false,
      requiresManualRecovery: false,
    };
  }

  if (rawState === "in_progress" || rawState === "pending" || rawState === "prepared") {
    const isQueued = rawState === "pending" || rawState === "prepared";
    const snapshotHint = preOpPath ? `（前像快照：${preOpPath}）` : "";
    return {
      category: "in_progress",
      txId,
      shortTxId,
      badgeLabel: rawState === "prepared" ? "预提交中" : rawState === "pending" ? "排队中" : "进行中",
      tone: isQueued ? "accent" : "warning",
      title: `${actionLabel}事务仍在进行中`,
      message: isQueued
        ? `该${actionLabel}事务当前处于${rawState === "prepared" ? "预提交" : "排队"}状态，尚未写入最终结果。`
        : `事务日志仍处于进行中状态（可能正在收尾或终态日志写盘受阻）${snapshotHint}。`,
      suggestion: "已阻止盲目重复提交，请点击「查询交易终态」复核，或手动刷新目标状态确认。",
      shouldRefreshTargets: false,
      allowSafeClose: false,
      blockResubmit: true,
      canManualReconcile: true,
      requiresManualRecovery: false,
    };
  }

  return {
    category: "in_progress",
    txId,
    shortTxId,
    badgeLabel: "状态待确认",
    tone: "warning",
    title: `${actionLabel}事务状态待确认`,
    message: `服务端返回了未识别的事务状态（${rawState || "空"}），暂无法确认是否已生效。`,
    suggestion: "请点击「查询交易终态」复查，或刷新主屏目标列表核对当前状态，勿重复提交。",
    shouldRefreshTargets: false,
    allowSafeClose: true,
    blockResubmit: true,
    canManualReconcile: true,
    requiresManualRecovery: false,
  };
}

/**
 * 将 pcc.tx.get 返回值、单条事务记录或 RPC 异常归类为统一中文 UI 对账结果。
 */
export function classifyTxReconcileOutcome(
  txRecordOrError: unknown,
  options: { readonly kind?: "takeover" | "restore"; readonly txId?: string | null } = {},
): TxReconcileOutcome {
  const fallbackTxId = readNonEmptyString(options.txId);
  const fallbackShortId = formatShortTxId(fallbackTxId);

  if (txRecordOrError === null || txRecordOrError === undefined) {
    return {
      category: "not_found",
      txId: fallbackTxId,
      shortTxId: fallbackShortId,
      badgeLabel: "未找到记录",
      tone: "warning",
      title: "未查到对应事务记录",
      message: "服务端未返回该事务的持久化记录，请求可能未送达或日志已被清理。",
      suggestion: "请点击「刷新目标状态」核对磁盘当前配置，确认后再重新预览操作。",
      shouldRefreshTargets: false,
      allowSafeClose: true,
      blockResubmit: true,
      canManualReconcile: true,
      requiresManualRecovery: false,
    };
  }

  // 1) RPC 异常或错误对象优先判定是否为老服务端不支持 pcc.tx.get
  if (txRecordOrError instanceof Error || typeof txRecordOrError === "string") {
    if (isTxGetUnsupportedError(txRecordOrError)) {
      return {
        category: "unsupported",
        txId: fallbackTxId,
        shortTxId: fallbackShortId,
        badgeLabel: "服务端未支持",
        tone: "warning",
        title: "当前服务端不支持自动事务对账",
        message: "当前连接的服务端版本未注册 pcc.tx.get 对账接口，已自动降级。",
        suggestion: "请点击「刷新目标状态」手动确认当前目标是否已生效，切勿盲目重复提交。",
        shouldRefreshTargets: false,
        allowSafeClose: true,
        blockResubmit: true,
        canManualReconcile: false,
        requiresManualRecovery: false,
      };
    }
    const errText = extractErrorMessage(txRecordOrError) ?? "网络或服务端暂时不可用";
    return {
      category: "query_error",
      txId: fallbackTxId,
      shortTxId: fallbackShortId,
      badgeLabel: "对账查询失败",
      tone: "warning",
      title: "暂时无法获取交易终态",
      message: `查询 pcc.tx.get 失败：${errText}`,
      suggestion: "请稍后点击「查询交易终态」重试，或点击「刷新目标状态」确认配置现状。",
      shouldRefreshTargets: false,
      allowSafeClose: true,
      blockResubmit: true,
      canManualReconcile: true,
      requiresManualRecovery: false,
    };
  }

  const rec = asRecord(txRecordOrError);
  if (!rec) {
    return classifyTxReconcileOutcome(null, options);
  }

  // 2) 标准 pcc.tx.get 响应体：{ found, activeInProcess, tx? }
  if (typeof rec.found === "boolean") {
    const activeInProcess = rec.activeInProcess === true;
    const txRec = asRecord(rec.tx) as TxJournalRecordLike | null;
    if (activeInProcess) {
      return classifyTxRecord(txRec ?? { opId: fallbackTxId ?? undefined, kind: options.kind, state: "in_progress" }, {
        ...options,
        activeInProcess: true,
      });
    }
    if (!rec.found || !txRec) {
      return {
        category: "not_found",
        txId: fallbackTxId,
        shortTxId: fallbackShortId,
        badgeLabel: "未找到记录",
        tone: "warning",
        title: "服务端未找到该事务记录",
        message: "事务日志中查无此记录，请求可能未送达、写前已被拒绝，或日志已过期清理。",
        suggestion: "请点击「刷新目标状态」确认目标是否已变更，确认无误后再重新预览操作。",
        shouldRefreshTargets: false,
        allowSafeClose: true,
        blockResubmit: true,
        canManualReconcile: true,
        requiresManualRecovery: false,
      };
    }
    return classifyTxRecord(txRec, { ...options, activeInProcess: false });
  }

  // 3) 直接传入 TxJournalEntry / 记录对象
  if (typeof rec.state === "string" || typeof rec.status === "string") {
    return classifyTxRecord(rec as TxJournalRecordLike, { ...options, activeInProcess: rec.activeInProcess === true });
  }

  // 4) 非 Error 形态的错误对象（如 JSON-RPC error payload `{ code: -32601, message: "Method not found" }`）
  if (isTxGetUnsupportedError(rec)) {
    return {
      category: "unsupported",
      txId: fallbackTxId,
      shortTxId: fallbackShortId,
      badgeLabel: "服务端未支持",
      tone: "warning",
      title: "当前服务端不支持自动事务对账",
      message: "当前连接的服务端版本未注册 pcc.tx.get 对账接口，已自动降级。",
      suggestion: "请点击「刷新目标状态」手动确认当前目标是否已生效，切勿盲目重复提交。",
      shouldRefreshTargets: false,
      allowSafeClose: true,
      blockResubmit: true,
      canManualReconcile: false,
      requiresManualRecovery: false,
    };
  }

  const fallbackErr = extractErrorMessage(rec);
  if (fallbackErr) {
    return {
      category: "query_error",
      txId: fallbackTxId,
      shortTxId: fallbackShortId,
      badgeLabel: "对账查询失败",
      tone: "warning",
      title: "暂时无法获取交易终态",
      message: `查询 pcc.tx.get 失败：${fallbackErr}`,
      suggestion: "请稍后点击「查询交易终态」重试，或点击「刷新目标状态」确认配置现状。",
      shouldRefreshTargets: false,
      allowSafeClose: true,
      blockResubmit: true,
      canManualReconcile: true,
      requiresManualRecovery: false,
    };
  }

  return classifyTxReconcileOutcome(null, options);
}

/**
 * 创建事务对账纯状态机初始快照。
 */
export function createInitialTxReconcileState(kind: "takeover" | "restore" = "takeover"): TxReconcileState {
  return {
    txId: null,
    kind,
    targetId: null,
    reconcileOpId: 0,
    reconciling: false,
    outcome: null,
    triggerReason: null,
  };
}

/**
 * 事务对账纯状态迁移函数：以单调递增 reconcileOpId 丢弃一切迟到旧回包，避免覆盖最新状态。
 */
export function txReconcileReducer(state: TxReconcileState, action: TxReconcileAction): TxReconcileState {
  switch (action.type) {
    case "RESET": // 重置对账上下文并递增代际，使尚未返回的旧对账请求自动作废
      return {
        txId: null,
        kind: state.kind,
        targetId: null,
        reconcileOpId: state.reconcileOpId + 1,
        reconciling: false,
        outcome: null,
        triggerReason: null,
      };
    case "CLEAR_TARGET": // 目标完成新一轮接管后清除该目标残留的旧还原对账状态（不影响其他目标）
      if (state.targetId !== action.targetId) {
        return state;
      }
      return {
        txId: null,
        kind: state.kind,
        targetId: null,
        reconcileOpId: state.reconcileOpId + 1,
        reconciling: false,
        outcome: null,
        triggerReason: null,
      };
    case "BEGIN_RECONCILE": { // 发起一次新对账（单调递增 reconcileOpId；若切换了 txId 则清空旧结果）
      const sameTx = state.txId === action.txId;
      return {
        txId: action.txId,
        kind: action.kind ?? state.kind,
        targetId: action.targetId !== undefined ? action.targetId : sameTx ? state.targetId : null,
        reconcileOpId: state.reconcileOpId + 1,
        reconciling: true,
        outcome: sameTx ? state.outcome : null,
        triggerReason: action.triggerReason !== undefined ? action.triggerReason : sameTx ? state.triggerReason : null,
      };
    }
    case "RECONCILE_RESOLVED": // 仅接纳与当前最新 reconcileOpId 严格匹配的回包
      if (action.reconcileOpId !== state.reconcileOpId) {
        return state; // 丢弃晚回包，严禁覆盖新状态
      }
      return {
        ...state,
        reconciling: false,
        outcome: action.outcome,
      };
    default:
      return state;
  }
}

/**
 * 判定当前对账状态是否应阻止盲目重复点击「确认接管/还原」。
 */
export function isSubmitBlockedByTxReconcile(state: TxReconcileState | null | undefined): boolean {
  if (!state) return false;
  if (state.reconciling) return true;
  if (!state.txId) return false;
  if (!state.outcome) return true;
  return state.outcome.blockResubmit;
}

/**
 * 判定还原页对账状态是否应阻塞同目标的后续还原操作。
 * 与接管弹窗防误重提不同：仅在正在对账、尚无对账结果、事务仍在进行中（in_progress）或对账查询异常（query_error）时阻塞；
 * committed / unsupported / not_found / rolled_back / failed 均不得永久锁死同目标后续「还原」按钮。
 */
export function isRestoreBlockedByTxReconcile(
  state: TxReconcileState | null | undefined,
  targetId?: string | null,
): boolean {
  if (!state) return false;
  if (targetId !== undefined && state.targetId !== targetId) return false;
  if (state.reconciling) return true;
  if (!state.txId) return false;
  if (!state.outcome) return true;
  return state.outcome.category === "in_progress" || state.outcome.category === "query_error";
}

/**
 * 按当前对账结果的 canManualReconcile 能力生成还原阻塞提示文案，避免不可手动重查时误导用户点击不存在的按钮。
 */
export function formatRestoreBlockedNotice(
  targetDisplayName: string,
  state: TxReconcileState | null | undefined,
): string {
  const canManual = !state?.outcome || state.outcome.canManualReconcile;
  if (canManual) {
    return `${targetDisplayName} 上一次还原事务仍在对账或执行中，请先点击「查询交易终态」确认`;
  }
  return `${targetDisplayName} 上一次还原事务仍在对账或执行中，请稍后刷新目标状态确认`;
}
