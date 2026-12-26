import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { watchConfirmCoordinationRpc } from "../shared/contracts";
import {
  WATCH_CARD_KIND,
  WATCH_CARD_VERSION,
  watchTimelineCardDataSchema,
  type WatchBriefingSnapshot,
  type WatchConflictRecord,
  type WatchCoordinationPhase,
  type WatchRiskLevel,
} from "../shared/watch-types";

export type WatchConflictCardStep = "intro" | "plan" | "later" | "settled";

export function buildCoordinationRequest(
  input: Omit<RpcInput<typeof watchConfirmCoordinationRpc>, "requestId">,
) {
  // 请求号只标识单次点击。完整冲突信息由服务端另行构造去重键。
  const nonce = globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return { ...input, requestId: `ui-coord-${nonce}` };
}

export function resolveCoordinationSendError(error: unknown): string {
  // 只有明确的入参拒绝能确认本次未发送。断连也可能发生在接收端写入之后。
  const message = error instanceof Error ? error.message : String(error);
  if (/"code"\s*:\s*"too_big"/.test(message) && /"path"\s*:\s*\[\s*"requestId"\s*\]/.test(message)) {
    return "本次未发送分工。请求号过长，请更新插件后重新确认。";
  }
  return "暂时无法确认分工是否送达。请先核对双方回执，暂勿重发。";
}

export function resolveCoordinationSendNotice(
  result: Pick<RpcOutput<typeof watchConfirmCoordinationRpc>, "status" | "message">,
): string {
  switch (result.status) {
    case "blocked_disabled":
    case "blocked_revoked":
    case "blocked_generation_mismatch":
    case "blocked_host_mismatch":
      return "本次未发送分工。请检查当前助理会话的看护授权。";
    case "blocked_no_channel":
      return "本次未发送分工。隔离演练通道未开启，请检查通道设置。";
    case "blocked_not_found":
    case "blocked_scope_mismatch":
    case "blocked_stale_evidence":
      return "本次未发送分工。原方案已失效，请查看最新冲突并重新预览。";
    case "partial_failed":
      return "至少一方送达失败。请先只读核对双方回执，避免重复发送。";
    case "receipt_unknown":
      return "分工回执不完整，暂时无法确认是否全部送达。请先只读核对，暂勿重发。";
    case "delivered":
    case "deduplicated":
      return result.message;
  }
}

export interface WatchNavigationAdapter {
  readonly openAgent: (input: {
    readonly agentId: string;
    readonly serverId?: string;
  }) => void;
}

export interface WatchNavigationResult {
  readonly ok: boolean;
  readonly reason:
    | "navigated"
    | "navigation_unavailable"
    | "host_mismatch"
    | "missing_target";
  readonly hint: string;
}

/** 构造原生时间线渲染器注册契约（assistant-lab-watch-card v1，零 GenUI 依赖） */
export function createWatchTimelineRendererSpec<TComponent>(Component: TComponent) {
  return {
    kind: WATCH_CARD_KIND,
    version: WATCH_CARD_VERSION,
    schema: watchTimelineCardDataSchema,
    Component,
  };
}

/** 轻量客户端导航桥：仅在宿主提供 navigation 的入口（设置页/通知点击）注册引用；时间线缺口时优雅降级提示 */
class WatchNavigationBridge {
  private current: WatchNavigationAdapter | null = null;

  set(adapter: WatchNavigationAdapter | null): void {
    this.current = adapter;
  }

  get(): WatchNavigationAdapter | null {
    return this.current;
  }
}

export const watchNavigationBridge = new WatchNavigationBridge();

/** 解析单条冲突卡当前视图态（与 approved.ui 的 intro/plan/later/settled 四步流对齐） */
export function resolveWatchConflictStep(
  conflict: WatchConflictRecord,
  localStep?: WatchConflictCardStep,
): WatchConflictCardStep {
  if (conflict.reconflictAfterSettlement) {
    return localStep === "plan" ? "plan" : "intro";
  }
  if (
    conflict.coordinationPhase === "both_confirmed" ||
    conflict.coordinationPhase === "overlap_stopped" ||
    conflict.coordinationPhase === "verified"
  ) {
    return "settled";
  }
  if (
    conflict.snoozedAtVersion !== null &&
    conflict.snoozedAtVersion === conflict.evidenceVersion
  ) {
    return localStep === "plan" ? "plan" : "later";
  }
  return localStep ?? "intro";
}

export function resolveRiskLevelBadge(riskLevel: WatchRiskLevel): {
  readonly label: string;
  readonly tone: "muted" | "info" | "warn" | "danger";
} {
  switch (riskLevel) {
    case "high_risk_duplicate":
      return { label: "高危重复", tone: "danger" };
    case "substantive_conflict":
      return { label: "实质冲突", tone: "danger" };
    case "potential_overlap":
      return { label: "潜在重叠", tone: "warn" };
    case "unknown":
      return { label: "风险未知（缺依据）", tone: "warn" };
    case "parallel_safe":
      return { label: "可并行", tone: "muted" };
  }
}

export function resolveCoordinationPhaseLabel(
  phase: WatchCoordinationPhase,
): string {
  switch (phase) {
    case "suggested":
      return "建议分工（未发送）";
    case "requested":
      return "已请求隔离发送";
    case "delivered":
      return "已送达隔离接收端（待双方确认）";
    case "partial_failed":
      return "单边送达失败（未重发成功侧）";
    case "receipt_unknown":
      return "回执不明（待只读核对，不重发）";
    case "both_confirmed":
      return "双方已确认分工（待观察停止重叠）";
    case "overlap_stopped":
      return "实际已停止重叠（待验收）";
    case "verified":
      return "已完成验收";
    case "reconflicted":
      return "已协商分工再次冲突";
  }
}

export function resolveBriefingWatermarkLabel(
  briefing: Pick<WatchBriefingSnapshot, "watermarkKind" | "lastViewedAt">,
): string {
  if (briefing.watermarkKind === "since_last_view" && briefing.lastViewedAt) {
    return `按上次查看增量（基线 ${briefing.lastViewedAt}）`;
  }
  return "首次查看（无上次查看记录，展示当前基线）";
}

/** 定位原会话：校验宿主一致，优先走宿主 navigation.openAgent；SDK 时间线缺口时返回明确提示 */
export function navigateToWatchSession(input: {
  readonly currentHostId: string;
  readonly targetHostId: string;
  readonly targetSessionId: string;
  readonly targetShortTitle: string;
  readonly navigation?: WatchNavigationAdapter | null;
}): WatchNavigationResult {
  if (!input.targetSessionId.trim()) {
    return {
      ok: false,
      reason: "missing_target",
      hint: "缺少原会话标识，无法定位。",
    };
  }
  if (input.currentHostId !== input.targetHostId) {
    return {
      ok: false,
      reason: "host_mismatch",
      hint: `目标会话属于另一宿主（${input.targetHostId}），已拦截跨宿主跳转。`,
    };
  }
  if (!input.navigation || typeof input.navigation.openAgent !== "function") {
    return {
      ok: false,
      reason: "navigation_unavailable",
      hint: `当前时间线入口未暴露原生跳转 API（@getpaseo/plugin@0.18.1 缺口），请切换至隔离会话「${input.targetShortTitle}」（ID: ${input.targetSessionId}）。`,
    };
  }
  input.navigation.openAgent({
    agentId: input.targetSessionId,
    serverId: input.targetHostId,
  });
  return {
    ok: true,
    reason: "navigated",
    hint: `已定位至原会话「${input.targetShortTitle}」。`,
  };
}
