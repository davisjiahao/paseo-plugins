import type {
  AssistantLabCardData,
  V1ActionKind,
  V1ActionState,
  V1MatterState,
} from "../shared/types";

export interface V1CardActionDescriptor {
  readonly primaryLabel: string;
  readonly primaryKind: V1ActionKind;
  readonly secondaryLabel?: string;
  readonly secondaryKind?: V1ActionKind;
  readonly allowEditDraft: boolean;
  readonly allowDefer: boolean;
  readonly showStopFollowUp: boolean;
  readonly showReconcileOutbox: boolean;
  readonly showStandingRulePanel: boolean;
}

export interface V1StatusBadgeDescriptor {
  readonly label: string;
  readonly tone: "info" | "success" | "warn" | "muted";
}

/** 构造 V1 原位编辑草稿隔离键：严格按绑定代次 + 事项 + 证据版本隔离，切助手或不同事项绝不串稿 */
export function buildV1MatterDraftKey(
  bindingScopeKey: string,
  matterId: string,
  evidenceVersion: number,
): string {
  return `${bindingScopeKey}::v1draft::${encodeURIComponent(matterId)}::v${evidenceVersion}`;
}

export function resolveV1StatusBadge(
  actionState: V1ActionState | null,
  card: AssistantLabCardData,
): V1StatusBadgeDescriptor {
  switch (actionState) {
    case "executing":
      return { label: "正在办理", tone: "info" };
    case "waiting_feedback":
      return { label: "等对方反馈", tone: "info" };
    case "tested_only":
      return { label: "已复测 · 未发送", tone: "success" };
    case "uncertain":
      return { label: "待核实 · 不重发", tone: "warn" };
    case "failed":
      return { label: "已暂停 · 没有发信", tone: "warn" };
    case "handled_manually":
      return { label: "已自行处理 · 自动收起", tone: "success" };
    case "investigating":
      return { label: "只读排查 · 缺一项信息", tone: "info" };
    case "resolved":
      return { label: "已收尾", tone: "success" };
    case "needs_next_step":
      return { label: "仍能复现 · 待下一步", tone: "warn" };
    case "stopped":
      return { label: "已停止跟进", tone: "muted" };
    case "deferred":
      return { label: "已稍后 · 草稿保留", tone: "muted" };
    case "prefilled_missing_info":
      return { label: "已预填 · 只缺完整车牌", tone: "warn" };
    case "manual_takeover":
      return { label: "由你办理 · 等回执", tone: "info" };
    case "parked":
      return { label: "已收起 · 不建任务", tone: "muted" };
    case "mockup_ready":
      return { label: "页面样稿已生成 · 未建单", tone: "success" };
    case "brief_ready":
      return { label: "开发简报已生成 · 未建单", tone: "success" };
    case "ready":
    default:
      if (card.v1?.scenario === "deadline_prefill") {
        return {
          label: card.v1.deadlineLabel || "临期风险 · 仅你能改",
          tone: "warn",
        };
      }
      if (card.v1?.scenario === "gentle_insight") {
        return { label: "忙完再看 · 不计待办", tone: "muted" };
      }
      return { label: card.eyebrow || "等你决定", tone: "info" };
  }
}

export function resolveV1CardActions(
  matter: V1MatterState | null,
  card: AssistantLabCardData,
): V1CardActionDescriptor | null {
  const v1 = card.v1;
  if (!v1) return null;
  const state = matter?.actionState ?? "ready";
  const scenario = matter?.scenario ?? v1.scenario;

  if (scenario === "release_followup") {
    if (card.evidenceVersion < 2) return null; // v1 沿用「发布时提醒我」
    if (state === "uncertain") {
      return {
        primaryLabel: "只读核对测试发件箱",
        primaryKind: "reconcile_outbox_receipt",
        allowEditDraft: false,
        allowDefer: false,
        showStopFollowUp: true,
        showReconcileOutbox: true,
        showStandingRulePanel: false,
      };
    }
    if (state === "failed" || state === "needs_next_step") {
      return {
        primaryLabel: "只排查原因，不改代码",
        primaryKind: "investigate_readonly",
        allowEditDraft: true,
        allowDefer: false,
        showStopFollowUp: false,
        showReconcileOutbox: false,
        showStandingRulePanel: false,
      };
    }
    if (state === "waiting_feedback") {
      return {
        primaryLabel: "停止跟进",
        primaryKind: "stop_followup",
        allowEditDraft: false,
        allowDefer: false,
        showStopFollowUp: true,
        showReconcileOutbox: false,
        showStandingRulePanel: true,
      };
    }
    if (state === "deferred" || state === "tested_only") {
      return {
        primaryLabel: state === "deferred" ? "现在处理" : "查看原稿并决定",
        primaryKind: "resume_ready",
        allowEditDraft: true,
        allowDefer: false,
        showStopFollowUp: false,
        showReconcileOutbox: false,
        showStandingRulePanel: false,
      };
    }
    if (
      state === "resolved" ||
      state === "handled_manually" ||
      state === "stopped" ||
      state === "investigating"
    ) {
      return {
        primaryLabel: "生成受控只读交接包",
        primaryKind: "prepare_handoff",
        allowEditDraft: false,
        allowDefer: false,
        showStopFollowUp: false,
        showReconcileOutbox: false,
        showStandingRulePanel: state === "resolved",
      };
    }
    return {
      primaryLabel: "复测通过就投测试箱",
      primaryKind: "retest_and_reply",
      secondaryLabel: "只复测",
      secondaryKind: "retest_only",
      allowEditDraft: true,
      allowDefer: true,
      showStopFollowUp: false,
      showReconcileOutbox: false,
      showStandingRulePanel: true,
    };
  }

  if (scenario === "deadline_prefill") {
    if (state === "resolved" || state === "handled_manually") {
      return null;
    }
    if (state === "prefilled_missing_info" || state === "manual_takeover") {
      return {
        primaryLabel: "生成受控核对交接包",
        primaryKind: "prepare_handoff",
        allowEditDraft: false,
        allowDefer: false,
        showStopFollowUp: true,
        showReconcileOutbox: false,
        showStandingRulePanel: false,
      };
    }
    return {
      primaryLabel: "核对并预填",
      primaryKind: "prefill_deadline",
      secondaryLabel: "我自己办",
      secondaryKind: "manual_takeover",
      allowEditDraft: false,
      allowDefer: false,
      showStopFollowUp: false,
      showReconcileOutbox: false,
      showStandingRulePanel: false,
    };
  }

  // gentle_insight
  if (state === "parked") {
    return {
      primaryLabel: "重新查看启发",
      primaryKind: "resume_ready",
      allowEditDraft: false,
      allowDefer: false,
      showStopFollowUp: false,
      showReconcileOutbox: false,
      showStandingRulePanel: false,
    };
  }
  if (state === "mockup_ready") {
    return {
      primaryLabel: "整理成开发简报",
      primaryKind: "generate_brief",
      secondaryLabel: "先放着",
      secondaryKind: "park_insight",
      allowEditDraft: false,
      allowDefer: false,
      showStopFollowUp: false,
      showReconcileOutbox: false,
      showStandingRulePanel: false,
    };
  }
  if (state === "brief_ready") {
    return {
      primaryLabel: "生成受控交接包",
      primaryKind: "prepare_handoff",
      allowEditDraft: false,
      allowDefer: false,
      showStopFollowUp: false,
      showReconcileOutbox: false,
      showStandingRulePanel: false,
    };
  }
  return {
    primaryLabel: "做个页面样稿",
    primaryKind: "generate_mockup",
    secondaryLabel: "先放着",
    secondaryKind: "park_insight",
    allowEditDraft: false,
    allowDefer: false,
    showStopFollowUp: false,
    showReconcileOutbox: false,
    showStandingRulePanel: false,
  };
}
