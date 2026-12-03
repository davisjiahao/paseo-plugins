import type { PaseoAgent, PaseoAgentHandle } from "@getpaseo/client";
import { hasWebDom, type PluginLayoutLike } from "../shared/layout";
import {
  LEDGER_EPOCH_RE,
  type GetSteerRequestStatusOutputSchema,
  type SessionHudRemoteState,
  type SteerRequestRecordDto,
  type TriggerSteerOutputSchema,
} from "../shared/rpc";
import type { output as ZodOutput } from "zod";

// 原因：声明 Web sessionStorage 运行时只读探测句柄，避免在无 DOM lib 的 tsconfig 下报错；业务背景：DEC-MOB001-session-dock-05；影响范围：steer-lock-store.ts。
declare const sessionStorage:
  | {
      getItem(key: string): string | null;
      setItem(key: string, value: string): void;
      removeItem(key: string): void;
    }
  | undefined;

// 原因：定义客户端手动 Steer 四态锁枚举；业务背景：区分发前在途、超时未知锁存、已确认发送与可重试失败态（含 rejected_hold）；影响范围：steer-lock-store 与 timeline-monitor。
export type SteerLockStatus = "in_flight" | "locked_unknown" | "sent" | "unlocked_failed";

// 原因：定义单目标 Steer 锁记录结构；业务背景：跨组件卸载重挂与主会话切换保留完整请求绑定及拒绝原因；影响范围：steer-lock-store。
export interface SteerLockEntry {
  readonly targetKey: string;
  readonly hostId: string;
  readonly agentId: string;
  readonly parentAgentId: string | null;
  readonly expectedTurnId: string;
  readonly issueKey: string | null;
  readonly requestId: string | null;
  readonly status: SteerLockStatus;
  readonly rejectedHold: boolean;
  // 原因：记录服务端返回的冷却截止时间戳（ms），用于控制同回合冷却期内禁发与到期后恢复可发（Plan A 项 1）；影响范围：steer-lock-store。
  readonly cooldownUntilMs?: number | null;
  readonly code: string | null;
  readonly message: string | null;
  readonly updatedAtMs: number;
}

// 原因：定义归档保守锁存三态枚举；业务背景：DEC-MOB001-session-dock-05 区分在途、未知锁存与仅正向 archivedAt!=null 确认归档；影响范围：steer-lock-store 与 index.client。
export type ArchiveLockStatus = "in_flight" | "locked_unknown" | "confirmed_archived";

// 原因：定义归档锁记录结构，严格限定仅含非敏感字段 { agentId, hostId, lockedAt, status }；业务背景：sessionStorage 白名单落盘契约；影响范围：steer-lock-store。
export interface ArchiveLockEntry {
  readonly agentId: string;
  readonly hostId: string;
  readonly lockedAt: number;
  readonly status: ArchiveLockStatus;
}

// 原因：锁定 Web 端归档锁在 sessionStorage 的隔离键前缀，严禁写入 localStorage 或 Q5 deviceUiSettings；业务背景：DEC-MOB001-session-dock-05；影响范围：persistArchiveLocksForHost。
export const ARCHIVE_LOCK_STORAGE_PREFIX = "session-dock:archive-lock:v1:";

// 原因：定义模块级手动 Steer 锁与归档保守锁存储映射，确保卸载重挂与切会话期间状态不丢失；业务背景：TC-MOB001-SD-09；影响范围：steer-lock-store。
const steerLocksByKey = new Map<string, SteerLockEntry>();
export const pendingArchiveTargetsByKey = new Map<string, ArchiveLockEntry>();
const lockListeners = new Set<() => void>();

function notifyLockListeners(): void {
  for (const listener of lockListeners) {
    listener();
  }
}

// 原因：标准化 Host ID 缺省值为 "local"，避免空串键分裂；业务背景：多 Host 隔离与旧单 Host 兼容；影响范围：makeSteerTargetKey 与 makeArchiveTargetKey。
function normalizeHostId(hostId?: string | null): string {
  const trimmed = typeof hostId === "string" ? hostId.trim() : "";
  return trimmed || "local";
}

/** 构造 Steer 模块锁复合键 `${hostId}:${agentId}`。 */
export function makeSteerTargetKey(hostId: string | null | undefined, agentId: string): string {
  return `${normalizeHostId(hostId)}:${agentId.trim()}`;
}

/** 构造 Archive 保守锁复合键 `${hostId}:${subagentId}`。 */
export function makeArchiveTargetKey(hostId: string | null | undefined, subagentId: string): string {
  return `${normalizeHostId(hostId)}:${subagentId.trim()}`;
}

// 原因：生成 8 位以上随机十六进制后缀，优先使用 Web Crypto 保证不可预测性；业务背景：CONTRACT-MOB001-session-dock-04 结构化 requestId；影响范围：buildStructuredSteerRequestId。
function randomHex(length = 12): string {
  const byteLen = Math.ceil(length / 2);
  const cryptoObj = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto;
  if (cryptoObj?.getRandomValues) {
    const bytes = new Uint8Array(byteLen);
    cryptoObj.getRandomValues(bytes);
    let out = "";
    for (const b of bytes) {
      out += b.toString(16).padStart(2, "0");
    }
    return out.slice(0, length);
  }
  let out = "";
  while (out.length < length) {
    out += Math.floor(Math.random() * 0x100000000)
      .toString(16)
      .padStart(8, "0");
  }
  return out.slice(0, length);
}

/** 构造符合 `shared/rpc.ts` 校验的结构化手动 Steer `requestId`（`steer_<ledgerEpoch>_<createdAtMs>_<hex8+>`）。 */
export function buildStructuredSteerRequestId(ledgerEpoch: string, createdAtMs: number = Date.now()): string {
  if (!LEDGER_EPOCH_RE.test(ledgerEpoch)) {
    throw new Error(`非法 ledgerEpoch 格式: ${ledgerEpoch}`);
  }
  const safeTs = Math.max(1_000_000_000_000, Math.trunc(createdAtMs));
  return `steer_${ledgerEpoch}_${safeTs}_${randomHex(12)}`;
}

/** 订阅模块级 Steer/Archive 锁变化。 */
export function subscribeLockStore(listener: () => void): () => void {
  lockListeners.add(listener);
  return () => {
    lockListeners.delete(listener);
  };
}

/** 读取指定 Host 与目标 Agent 的 Steer 锁快照。 */
export function getSteerLock(hostId: string | null | undefined, agentId: string): SteerLockEntry | null {
  if (!agentId.trim()) return null;
  return steerLocksByKey.get(makeSteerTargetKey(hostId, agentId)) ?? null;
}

// 原因：定义 Steer 锁放行校验上下文，用于判定发前拒绝（rejectedHold）对应的前置条件是否已明确改善；业务背景：CR P1-6 防止同回合未改善条件下的无限重试；影响范围：isSteerTargetLocked。
export interface SteerLockContext {
  readonly issueKey?: string | null;
  readonly hasPendingPermissions?: boolean;
  readonly isRunning?: boolean;
  readonly nowMs?: number;
}

/** 判断目标在当前回合是否被 Steer 模块锁拦截（`in_flight` / `locked_unknown` / 同回合 `sent` 及未改善的 `rejectedHold` 均拦截）。 */
export function isSteerTargetLocked(
  hostId: string | null | undefined,
  agentId: string,
  expectedTurnId?: string | null,
  context?: SteerLockContext,
): boolean {
  const entry = getSteerLock(hostId, agentId);
  if (!entry) return false;
  if (entry.status === "locked_unknown") {
    return true;
  }
  if (entry.status === "in_flight" || entry.status === "sent") {
    if (!expectedTurnId) return true;
    return entry.expectedTurnId === expectedTurnId;
  }
  if (entry.status === "unlocked_failed" && entry.rejectedHold) {
    // 原因：同回合下若存在服务端下发的 cooldownUntilMs，冷却期内即使更换 issueKey 也不得放行，仅当回合切换或冷却到期后才解除 rejectedHold；无 cooldownUntilMs 时按原前置条件改善逻辑放行（Plan A 项 1 / CR P1-6）；影响范围：isSteerTargetLocked。
    const turnSwitched = Boolean(expectedTurnId && entry.expectedTurnId !== expectedTurnId);
    const currentNowMs = context?.nowMs ?? Date.now();
    const conditionImproved =
      entry.cooldownUntilMs != null
        ? turnSwitched || currentNowMs >= entry.cooldownUntilMs
        : turnSwitched ||
          (entry.code === "PERMISSION_PENDING" && context?.hasPendingPermissions === false) ||
          (entry.code === "AGENT_NOT_RUNNING" && context?.isRunning === true) ||
          (entry.code === "NO_ACTIVE_ISSUE" &&
            context?.issueKey !== undefined &&
            context.issueKey !== null &&
            context.issueKey !== entry.issueKey);
    if (!conditionImproved) {
      return true;
    }
    steerLocksByKey.set(entry.targetKey, {
      ...entry,
      rejectedHold: false,
      cooldownUntilMs: null,
    });
    return false;
  }
  return false;
}

/** 发起手动 Steer 前置入 `in_flight` 锁定状态。 */
export function beginSteerLock(input: {
  readonly hostId?: string | null;
  readonly agentId: string;
  readonly parentAgentId?: string | null;
  readonly expectedTurnId: string;
  readonly issueKey?: string | null;
  readonly requestId: string | null;
  readonly hasPendingPermissions?: boolean;
  readonly isRunning?: boolean;
  readonly nowMs?: number;
}): { readonly allowed: boolean; readonly entry: SteerLockEntry } {
  const hostId = normalizeHostId(input.hostId);
  const agentId = input.agentId.trim();
  const key = makeSteerTargetKey(hostId, agentId);
  const existing = steerLocksByKey.get(key);
  if (
    existing &&
    isSteerTargetLocked(hostId, agentId, input.expectedTurnId, {
      issueKey: input.issueKey ?? null,
      ...(input.hasPendingPermissions !== undefined
        ? { hasPendingPermissions: input.hasPendingPermissions }
        : {}),
      ...(input.isRunning !== undefined ? { isRunning: input.isRunning } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    })
  ) {
    return { allowed: false, entry: existing };
  }
  const entry: SteerLockEntry = {
    targetKey: key,
    hostId,
    agentId,
    parentAgentId: input.parentAgentId?.trim() || null,
    expectedTurnId: input.expectedTurnId,
    issueKey: input.issueKey ?? null,
    requestId: input.requestId,
    status: "in_flight",
    rejectedHold: false,
    cooldownUntilMs: null,
    code: null,
    message: null,
    updatedAtMs: input.nowMs ?? Date.now(),
  };
  steerLocksByKey.set(key, entry);
  notifyLockListeners();
  return { allowed: true, entry };
}

// 原因：核对当前锁条目是否仍属于本次发起请求，防止停/重启或新请求覆盖后旧请求迟到回写覆写新锁；业务背景：CR P2 代次与请求键双守卫；影响范围：steer-lock-store 状态迁移。
function isMatchingSteerLock(
  existing: SteerLockEntry | undefined,
  requestId: string | null,
  expectedTurnId: string,
): existing is SteerLockEntry {
  if (!existing) return false;
  if (requestId && existing.requestId) {
    return existing.requestId === requestId;
  }
  return existing.expectedTurnId === expectedTurnId;
}

const CONSERVATIVE_UNKNOWN_LOCK_CODES = new Set([
  "SEND_FAILED",
  "SEND_IN_PROGRESS",
  "REQUEST_ID_EXPIRED_OR_UNKNOWN",
  "LEDGER_FULL_IN_FLIGHT",
  "REQUEST_ID_CONFLICT",
]);

/** 根据 `session-dock.trigger-steer` RPC 响应迁移模块锁（仅明确 `rejected_pre_send` 解锁为 `unlocked_failed`，未知/冲突/满额/过期一律保守锁定）。 */
export function applyTriggerSteerResult(input: {
  readonly hostId?: string | null;
  readonly agentId: string;
  readonly expectedTurnId: string;
  readonly requestId: string | null;
  readonly response: ZodOutput<typeof TriggerSteerOutputSchema>;
  readonly nowMs?: number;
}): SteerLockEntry | null {
  const hostId = normalizeHostId(input.hostId);
  const key = makeSteerTargetKey(hostId, input.agentId);
  const existing = steerLocksByKey.get(key);
  if (!isMatchingSteerLock(existing, input.requestId, input.expectedTurnId)) {
    return null;
  }

  const nowMs = input.nowMs ?? Date.now();
  const res = input.response;
  if (res.ok || res.outcome === "sent" || res.executed === true) {
    const next: SteerLockEntry = {
      ...existing,
      status: "sent",
      rejectedHold: false,
      cooldownUntilMs: null,
      code: res.code,
      message: res.message,
      updatedAtMs: nowMs,
    };
    steerLocksByKey.set(key, next);
    notifyLockListeners();
    return next;
  }

  // 原因：仅当服务端权威返回 outcome=rejected_pre_send 且 executed=false 时解锁为 unlocked_failed（含 rejectedHold），无 outcome 旧端业务拒绝一律保守保留 locked_unknown（CR P1-6）；业务背景：防止无权威证明的拒绝误解锁；影响范围：applyTriggerSteerResult。
  const isExplicitPreSendRejection =
    !CONSERVATIVE_UNKNOWN_LOCK_CODES.has(res.code) &&
    res.outcome === "rejected_pre_send" &&
    res.executed === false;

  if (isExplicitPreSendRejection) {
    // 原因：服务端冷却拦截携带 retryAfterMs > 0 时锁定截止时间戳，保证冷却期内不重打且到期后原告警恢复可发（Plan A 项 1）；影响范围：applyTriggerSteerResult。
    const cooldownUntilMs =
      typeof res.retryAfterMs === "number" && res.retryAfterMs > 0
        ? nowMs + res.retryAfterMs
        : null;
    const next: SteerLockEntry = {
      ...existing,
      status: "unlocked_failed",
      rejectedHold: true,
      cooldownUntilMs,
      code: res.code,
      message: res.message,
      updatedAtMs: nowMs,
    };
    steerLocksByKey.set(key, next);
    notifyLockListeners();
    return next;
  }

  // 原因：超时、未知失败、在途、过期、满额与冲突均保守进入 locked_unknown；业务背景：04-test-plan TC-MOB001-SD-08 G；影响范围：applyTriggerSteerResult。
  const next: SteerLockEntry = {
    ...existing,
    status: "locked_unknown",
    rejectedHold: false,
    cooldownUntilMs: null,
    code: res.code,
    message: res.message || "操作结果待确认，请先刷新核对状态",
    updatedAtMs: nowMs,
  };
  steerLocksByKey.set(key, next);
  notifyLockListeners();
  return next;
}

/** `trigger-steer` 超时或断连时将对应目标锁置为保守 `locked_unknown`。 */
export function markSteerUnknown(input: {
  readonly hostId?: string | null;
  readonly agentId: string;
  readonly expectedTurnId: string;
  readonly requestId: string | null;
  readonly message?: string;
  readonly nowMs?: number;
}): SteerLockEntry | null {
  const hostId = normalizeHostId(input.hostId);
  const key = makeSteerTargetKey(hostId, input.agentId);
  const existing = steerLocksByKey.get(key);
  if (!isMatchingSteerLock(existing, input.requestId, input.expectedTurnId)) {
    return null;
  }
  const next: SteerLockEntry = {
    ...existing,
    status: "locked_unknown",
    rejectedHold: false,
    code: "UNKNOWN_PENDING_CHECK",
    message: input.message ?? "操作结果待确认，请先刷新核对状态",
    updatedAtMs: input.nowMs ?? Date.now(),
  };
  steerLocksByKey.set(key, next);
  notifyLockListeners();
  return next;
}

/**
 * 依据 `get-steer-request-status` 只读回查结果核销 `locked_unknown`：
 * 仅当 `supportsRequestLedger === true` 且命中权威终态 `rejected_pre_send`（`executed === false`）才解锁重发；
 * 命中 `sent`（`executed === true`）转 `sent`；其余一切未知/无权限/查无命中/旧服务端均保守保持锁定。
 */
export function applySteerStatusQueryResult(input: {
  readonly hostId?: string | null;
  readonly agentId: string;
  readonly requestId: string;
  readonly response: ZodOutput<typeof GetSteerRequestStatusOutputSchema>;
  readonly nowMs?: number;
}): { readonly entry: SteerLockEntry | null; readonly settledRecord: SteerRequestRecordDto | null } {
  const hostId = normalizeHostId(input.hostId);
  const key = makeSteerTargetKey(hostId, input.agentId);
  const existing = steerLocksByKey.get(key);
  if (!existing || existing.requestId !== input.requestId) {
    return { entry: existing ?? null, settledRecord: null };
  }

  const res = input.response;
  if (!res.ok || res.supportsRequestLedger !== true || !res.record || res.record.requestId !== input.requestId) {
    return { entry: existing, settledRecord: null };
  }

  const record = res.record;
  const nowMs = input.nowMs ?? Date.now();
  if (record.status === "sent" && record.executed === true) {
    const next: SteerLockEntry = {
      ...existing,
      status: "sent",
      rejectedHold: false,
      code: record.code,
      message: record.message,
      updatedAtMs: nowMs,
    };
    steerLocksByKey.set(key, next);
    notifyLockListeners();
    return { entry: next, settledRecord: record };
  }

  if (record.status === "rejected_pre_send" && record.executed === false) {
    const next: SteerLockEntry = {
      ...existing,
      status: "unlocked_failed",
      rejectedHold: true,
      code: record.code,
      message: record.message,
      updatedAtMs: nowMs,
    };
    steerLocksByKey.set(key, next);
    notifyLockListeners();
    return { entry: next, settledRecord: record };
  }

  // 原因：unknown_after_send / reserved_pre_send 不具备未执行权威证明，持续保持 locked_unknown；业务背景：DEC-MOB001-session-dock-04；影响范围：applySteerStatusQueryResult。
  return { entry: existing, settledRecord: null };
}

/** 依据 `get-hud-state` 返回的 `recentSteerRequests` 对同 Host 的未知 Steer 锁执行只读核对（仅 `supportsRequestLedger === true` 生效）。 */
export function reconcileSteerLocksFromHud(input: {
  readonly hostId?: string | null;
  readonly supportsRequestLedger?: boolean;
  readonly remoteState: SessionHudRemoteState;
  readonly nowMs?: number;
}): void {
  const supportsLedger =
    input.supportsRequestLedger === true || input.remoteState.supportsRequestLedger === true;
  if (!supportsLedger || !input.remoteState.recentSteerRequests) {
    return;
  }
  const hostId = normalizeHostId(input.hostId);
  const nowMs = input.nowMs ?? Date.now();
  let changed = false;

  for (const [key, entry] of steerLocksByKey.entries()) {
    if (entry.hostId !== hostId || entry.status !== "locked_unknown" || !entry.requestId) {
      continue;
    }
    const record = input.remoteState.recentSteerRequests[entry.requestId];
    if (!record || record.agentId !== entry.agentId) continue;
    if (record.status === "sent" && record.executed === true) {
      steerLocksByKey.set(key, {
        ...entry,
        status: "sent",
        rejectedHold: false,
        code: record.code,
        message: record.message,
        updatedAtMs: nowMs,
      });
      changed = true;
    } else if (record.status === "rejected_pre_send" && record.executed === false) {
      steerLocksByKey.set(key, {
        ...entry,
        status: "unlocked_failed",
        rejectedHold: true,
        code: record.code,
        message: record.message,
        updatedAtMs: nowMs,
      });
      changed = true;
    }
  }
  if (changed) {
    notifyLockListeners();
  }
}

// 原因：在 hasWebDom 成立时从 sessionStorage 恢复同 Host 归档保守锁存，绝不访问 localStorage；业务背景：DEC-MOB001-session-dock-05 Web 刷新跨重进锁存；影响范围：hydrateArchiveLocksForHost。
function hydrateArchiveLocksForHost(hostId: string, layout?: Partial<PluginLayoutLike> | null): void {
  if (!hasWebDom(layout) || typeof sessionStorage === "undefined") {
    return;
  }
  try {
    const raw = sessionStorage.getItem(`${ARCHIVE_LOCK_STORAGE_PREFIX}${hostId}`);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Partial<ArchiveLockEntry>;
      const agentId = typeof rec.agentId === "string" ? rec.agentId.trim() : "";
      const itemHostId = typeof rec.hostId === "string" ? normalizeHostId(rec.hostId) : hostId;
      const lockedAt = typeof rec.lockedAt === "number" && Number.isFinite(rec.lockedAt) ? rec.lockedAt : 0;
      const status = rec.status;
      if (
        !agentId ||
        itemHostId !== hostId ||
        (status !== "in_flight" && status !== "locked_unknown" && status !== "confirmed_archived")
      ) {
        continue;
      }
      const key = makeArchiveTargetKey(hostId, agentId);
      const existing = pendingArchiveTargetsByKey.get(key);
      // 原因：sessionStorage 中的旧状态不得降级内存中已确认或正在处理的锁；业务背景：防状态回退；影响范围：hydrateArchiveLocksForHost。
      if (!existing || (existing.status !== "confirmed_archived" && status === "confirmed_archived")) {
        pendingArchiveTargetsByKey.set(key, {
          agentId,
          hostId,
          lockedAt,
          status,
        });
      }
    }
  } catch {
    // 原因：sessionStorage 损坏或禁用时静默降级，依赖进程内模块 Map 保守锁存；业务背景：容错边界；影响范围：hydrateArchiveLocksForHost。
  }
}

// 原因：在 hasWebDom 成立时把指定 Host 的归档锁以白名单四字段写入 sessionStorage，严禁写入 localStorage 或 Q5；业务背景：DEC-MOB001-session-dock-05；影响范围：persistArchiveLocksForHost。
function persistArchiveLocksForHost(hostId: string, layout?: Partial<PluginLayoutLike> | null): void {
  if (!hasWebDom(layout) || typeof sessionStorage === "undefined") {
    return;
  }
  try {
    const entries: ArchiveLockEntry[] = [];
    for (const entry of pendingArchiveTargetsByKey.values()) {
      if (entry.hostId === hostId) {
        entries.push({
          agentId: entry.agentId,
          hostId: entry.hostId,
          lockedAt: entry.lockedAt,
          status: entry.status,
        });
      }
    }
    sessionStorage.setItem(`${ARCHIVE_LOCK_STORAGE_PREFIX}${hostId}`, JSON.stringify(entries));
  } catch {
    // 原因：容忍隐私模式或配额异常；业务背景：避免写存储失败破坏交互；影响范围：persistArchiveLocksForHost。
  }
}

/** 读取目标子 Agent 的归档保守锁状态（Web 端会自动水合 `sessionStorage`）。 */
export function getArchiveLock(
  hostId: string | null | undefined,
  subagentId: string,
  layout?: Partial<PluginLayoutLike> | null,
): ArchiveLockEntry | null {
  const cleanHost = normalizeHostId(hostId);
  const cleanAgent = subagentId.trim();
  if (!cleanAgent) return null;
  hydrateArchiveLocksForHost(cleanHost, layout);
  return pendingArchiveTargetsByKey.get(makeArchiveTargetKey(cleanHost, cleanAgent)) ?? null;
}

/** 判断目标子 Agent 是否处于归档保守锁定中（含 `in_flight` / `locked_unknown` / `confirmed_archived`）。 */
export function isArchiveTargetLocked(
  hostId: string | null | undefined,
  subagentId: string,
  layout?: Partial<PluginLayoutLike> | null,
): boolean {
  return getArchiveLock(hostId, subagentId, layout) !== null;
}

/** 发起子 Agent 归档前登记 `in_flight` 锁；若已被锁存则返回 `allowed: false` 禁止重复调用 `archive()`。 */
export function beginArchiveLock(
  hostId: string | null | undefined,
  subagentId: string,
  layout?: Partial<PluginLayoutLike> | null,
  nowMs: number = Date.now(),
): { readonly allowed: boolean; readonly entry: ArchiveLockEntry } {
  const cleanHost = normalizeHostId(hostId);
  const cleanAgent = subagentId.trim();
  hydrateArchiveLocksForHost(cleanHost, layout);
  const key = makeArchiveTargetKey(cleanHost, cleanAgent);
  const existing = pendingArchiveTargetsByKey.get(key);
  if (existing) {
    return { allowed: false, entry: existing };
  }
  const entry: ArchiveLockEntry = {
    agentId: cleanAgent,
    hostId: cleanHost,
    lockedAt: nowMs,
    status: "in_flight",
  };
  pendingArchiveTargetsByKey.set(key, entry);
  persistArchiveLocksForHost(cleanHost, layout);
  notifyLockListeners();
  return { allowed: true, entry };
}

/** 归档超时、断连或未返回正向 `archivedAt` 时转为跨重进 `locked_unknown` 保守锁存。 */
export function markArchiveUnknown(
  hostId: string | null | undefined,
  subagentId: string,
  layout?: Partial<PluginLayoutLike> | null,
  nowMs: number = Date.now(),
): ArchiveLockEntry {
  const cleanHost = normalizeHostId(hostId);
  const cleanAgent = subagentId.trim();
  hydrateArchiveLocksForHost(cleanHost, layout);
  const key = makeArchiveTargetKey(cleanHost, cleanAgent);
  const existing = pendingArchiveTargetsByKey.get(key);
  if (existing?.status === "confirmed_archived") {
    return existing;
  }
  const next: ArchiveLockEntry = {
    agentId: cleanAgent,
    hostId: cleanHost,
    lockedAt: existing?.lockedAt ?? nowMs,
    status: "locked_unknown",
  };
  pendingArchiveTargetsByKey.set(key, next);
  persistArchiveLocksForHost(cleanHost, layout);
  notifyLockListeners();
  return next;
}

/**
 * 仅在正向观测到 `archivedAt != null` 时转为 `confirmed_archived`；
 * 普通分页缺席、`refresh()` 返回 `null` 或活跃快照（`archivedAt == null`）绝不解锁！
 */
export function confirmArchiveFromSnapshot(
  hostId: string | null | undefined,
  subagentId: string,
  snapshotOrArchivedAt: Pick<PaseoAgent, "archivedAt"> | { readonly archivedAt?: string | Date | null } | null | undefined,
  layout?: Partial<PluginLayoutLike> | null,
  nowMs: number = Date.now(),
): boolean {
  const archivedAt = snapshotOrArchivedAt?.archivedAt ?? null;
  if (archivedAt == null || archivedAt === "") {
    return false;
  }
  const cleanHost = normalizeHostId(hostId);
  const cleanAgent = subagentId.trim();
  if (!cleanAgent) return false;
  hydrateArchiveLocksForHost(cleanHost, layout);
  const key = makeArchiveTargetKey(cleanHost, cleanAgent);
  const existing = pendingArchiveTargetsByKey.get(key);
  const next: ArchiveLockEntry = {
    agentId: cleanAgent,
    hostId: cleanHost,
    lockedAt: existing?.lockedAt ?? nowMs,
    status: "confirmed_archived",
  };
  pendingArchiveTargetsByKey.set(key, next);
  persistArchiveLocksForHost(cleanHost, layout);
  notifyLockListeners();
  return true;
}

/** 通过真实 `PaseoAgentHandle.current()` / `refresh()` 正向核对归档锁；`null`/活跃/抛错一律保留原锁。 */
export async function reconcileArchiveLockForTarget(
  hostId: string | null | undefined,
  handle: Pick<PaseoAgentHandle, "id" | "archivedAt" | "current" | "refresh"> | null | undefined,
  layout?: Partial<PluginLayoutLike> | null,
  nowMs: number = Date.now(),
): Promise<ArchiveLockEntry | null> {
  if (!handle?.id) return null;
  const cleanHost = normalizeHostId(hostId);
  const existing = getArchiveLock(cleanHost, handle.id, layout);
  if (!existing || existing.status === "confirmed_archived") {
    return existing;
  }

  try {
    const cached = typeof handle.current === "function" ? handle.current() : null;
    if (cached?.archivedAt != null || handle.archivedAt != null) {
      confirmArchiveFromSnapshot(
        cleanHost,
        handle.id,
        { archivedAt: cached?.archivedAt ?? handle.archivedAt },
        layout,
        nowMs,
      );
      return getArchiveLock(cleanHost, handle.id, layout);
    }
    if (typeof handle.refresh === "function") {
      const refreshed = await handle.refresh();
      const refreshedArchivedAt = refreshed?.agent?.archivedAt ?? handle.archivedAt ?? handle.current?.()?.archivedAt ?? null;
      if (refreshedArchivedAt != null) {
        confirmArchiveFromSnapshot(
          cleanHost,
          handle.id,
          { archivedAt: refreshedArchivedAt },
          layout,
          nowMs,
        );
      }
    }
  } catch {
    // 原因：refresh 查询失败/断连时绝不解锁，继续维持 locked_unknown；业务背景：TC-MOB001-SD-09；影响范围：reconcileArchiveLockForTarget。
  }
  return getArchiveLock(cleanHost, handle.id, layout);
}

/** 测试专用重置入口：清空模块级 Steer 锁与归档锁。 */
export function resetSteerAndArchiveLocksForTest(): void {
  steerLocksByKey.clear();
  pendingArchiveTargetsByKey.clear();
  notifyLockListeners();
}
