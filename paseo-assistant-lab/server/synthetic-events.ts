import {
  DEFAULT_MATTER_ID,
  DEFAULT_MISSING_EVIDENCE_MATTER_ID,
  buildDeliveryDedupKey,
  type AssistantLabCardData,
  type SyntheticEventType,
} from "../shared/types";

export interface BuildSyntheticCardInput {
  readonly eventType: SyntheticEventType;
  readonly hostId: string;
  readonly agentId: string;
  readonly workspaceId: string;
  readonly matterId?: string;
  readonly evidenceVersion?: number;
  readonly nowIso: string;
}

const DEMO_NOTICE =
  "本地演示 · 虚构合成样本（不连接真实邮箱、GitHub 或公司系统，不会自动发送任何外部消息）";
const ANALYSIS_ORIGIN =
  "本地规则核对（基于预设合成样本比对问题编号 #42，非真实模型自动推理）";

export function defaultMatterIdForEvent(eventType: SyntheticEventType): string {
  switch (eventType) {
    case "missing_evidence_sample":
      return DEFAULT_MISSING_EVIDENCE_MATTER_ID;
    case "initial_feedback_mismatch":
    case "release_v1_9_includes_42":
    default:
      return DEFAULT_MATTER_ID;
  }
}

export function defaultEvidenceVersionForEvent(eventType: SyntheticEventType): number {
  switch (eventType) {
    case "release_v1_9_includes_42":
      return 2;
    case "initial_feedback_mismatch":
    case "missing_evidence_sample":
    default:
      return 1;
  }
}

export function buildSyntheticCard(input: BuildSyntheticCardInput): AssistantLabCardData {
  const matterId = input.matterId?.trim() || defaultMatterIdForEvent(input.eventType);
  const evidenceVersion =
    input.evidenceVersion ?? defaultEvidenceVersionForEvent(input.eventType);
  const dedupKey = buildDeliveryDedupKey({
    hostId: input.hostId,
    agentId: input.agentId,
    matterId,
    evidenceVersion,
  });
  const cardId = `yuguang-card-${matterId}-v${evidenceVersion}-${input.agentId.slice(0, 8)}`;

  if (input.eventType === "release_v1_9_includes_42") {
    return {
      cardId,
      hostId: input.hostId,
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      matterId,
      evidenceVersion,
      dedupKey,
      title: "可以回信了，修复 #42 已随 v1.9 发布",
      eyebrow: "跟进有了结果",
      projectLabel: "纸舟 · 导出空白页",
      issueRef: "#42",
      demoNotice: DEMO_NOTICE,
      analysisOrigin: ANALYSIS_ORIGIN,
      facts: [
        "新到达的合成发布清单显示：正式版 v1.9（周三 14:00）已收录 PR #42（修复导出 PDF 尾页空白）。",
        "此前收到的反馈邮件确认用户使用的是 v1.8，并询问 #42 是否已可用。",
      ],
      suggestion:
        "现在可以请反馈用户试用 v1.9 并确认导出尾页是否恢复正常；所有对外回复仍需由你亲自确认，插件不会自动发信。",
      whyNow:
        "你此前对该事项选择了「发布时提醒我」，新合成发布事件 v1.9 的清单中出现了 #42，触发一次主动跟进。",
      timelineSteps: [
        { label: "v1.8 发布", time: "周一 09:00", state: "done" },
        { label: "#42 已合并", time: "周二 16:40", state: "done" },
        { label: "收到反馈", time: "周三 09:20", state: "done" },
        { label: "v1.9 已收录 #42", time: "周三 14:00", state: "highlight" },
      ],
      evidenceItems: [
        {
          id: "ev-v18-release",
          source: "synthetic_release",
          sourceLabel: "合成发布清单 · v1.8",
          title: "纸舟正式版 v1.8（不含 #42）",
          timestampLabel: "周一 09:00",
          quote: "随包修复 #35、#38；发布清单未包含 #42。",
        },
        {
          id: "ev-pr-42",
          source: "synthetic_github",
          sourceLabel: "合成 GitHub · PR #42",
          title: "已合并「修复导出 PDF 时尾页空白」",
          timestampLabel: "周二 16:40",
          quote: "主分支已合入 PR #42，修复分页器末尾空页边界条件。",
        },
        {
          id: "ev-mail-feedback",
          source: "synthetic_mail",
          sourceLabel: "合成邮件 · 林溪",
          title: "纸舟 v1.8 导出 PDF 尾页空白反馈",
          timestampLabel: "周三 09:20",
          quote: "我在纸舟 v1.8 上导出 PDF，最后一页是空白。上次说的 #42 现在修好了吗？",
        },
        {
          id: "ev-v19-release",
          source: "synthetic_release",
          sourceLabel: "合成发布清单 · v1.9",
          title: "纸舟正式版 v1.9 已收录 #42",
          timestampLabel: "周三 14:00",
          quote: "本次正式发布 v1.9 包含 #42（修复导出 PDF 尾页空白）。",
        },
      ],
      authorizedSummary:
        "纸舟项目导出 PDF 尾页空白问题（#42）已列入正式版 v1.9 发布清单；此前反馈用户停留在 v1.8。当前可评估建议用户升级至 v1.9 复测（不自动发信）。",
      createdAt: input.nowIso,
    };
  }

  if (input.eventType === "missing_evidence_sample") {
    return {
      cardId,
      hostId: input.hostId,
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      matterId,
      evidenceVersion,
      dedupKey,
      title: "收到导出异常线索，但缺少可核对依据",
      eyebrow: "线索不全 · 安全降级演练",
      projectLabel: "纸舟 · 导出空白页",
      issueRef: "#42",
      demoNotice: DEMO_NOTICE,
      analysisOrigin: ANALYSIS_ORIGIN,
      facts: [
        "本合成样本故意省略邮件与发布清单原文依据，用于验证缺证据时追问的安全降级保护。",
      ],
      suggestion: "在补齐可核验依据前，不建议向助手发送追问或直接答复用户。",
      whyNow: "独立合成降级演练事件到达，核验缺证据阻断链路。",
      timelineSteps: [
        { label: "收到不完整线索", time: "演示时刻", state: "pending" },
        { label: "等待依据补齐", time: "未核实", state: "pending" },
      ],
      evidenceItems: [],
      authorizedSummary: "缺少可核验依据。",
      createdAt: input.nowIso,
    };
  }

  return {
    cardId,
    hostId: input.hostId,
    agentId: input.agentId,
    workspaceId: input.workspaceId,
    matterId,
    evidenceVersion,
    dedupKey,
    title: "先别建议用户升级到 v1.8",
    eyebrow: "主动发现",
    projectLabel: "纸舟 · 导出空白页",
    issueRef: "#42",
    demoNotice: DEMO_NOTICE,
    analysisOrigin: ANALYSIS_ORIGIN,
    facts: [
      "合成邮件反馈：用户报告纸舟 v1.8 导出 PDF 尾页空白，询问修复 #42 是否已上线。",
      "合成仓库与发布记录核对：GitHub 修复 PR #42 已于周二合并到主分支，但当前最新正式版 v1.8 的发布清单仅含 #35、#38，并未收录 #42。",
    ],
    suggestion:
      "暂不建议让用户升级或重装 v1.8；可先开启「发布时提醒我」，等包含 #42 的新正式版发布后再主动跟进回复（不自动发信）。",
    whyNow:
      "收到导出空白反馈邮件时，通过本地规则比对 #42 与 v1.8 正式版发布清单发现「已合并但未收录」错配，避免此刻误答用户。",
    timelineSteps: [
      { label: "v1.8 发布", time: "周一 09:00", state: "done" },
      { label: "#42 已合并", time: "周二 16:40", state: "done" },
      { label: "收到反馈", time: "周三 09:20", state: "highlight" },
      { label: "等待包含 #42 的正式版", time: "待定", state: "pending" },
    ],
    evidenceItems: [
      {
        id: "ev-v18-release",
        source: "synthetic_release",
        sourceLabel: "合成发布清单 · v1.8",
        title: "纸舟正式版 v1.8（不含 #42）",
        timestampLabel: "周一 09:00",
        quote: "随包修复 #35、#38；发布清单未列 #42。",
      },
      {
        id: "ev-pr-42",
        source: "synthetic_github",
        sourceLabel: "合成 GitHub · PR #42",
        title: "已合并「修复导出 PDF 时尾页空白」",
        timestampLabel: "周二 16:40",
        quote: "PR #42 已合入主分支，但合并不代表已进入正式版发布包。",
      },
      {
        id: "ev-mail-feedback",
        source: "synthetic_mail",
        sourceLabel: "合成邮件 · 林溪",
        title: "纸舟 v1.8 导出 PDF 尾页空白反馈",
        timestampLabel: "周三 09:20",
        quote: "我在纸舟 v1.8 上导出 PDF，最后一页是空白。上次说的 #42 现在修好了吗？",
      },
    ],
    authorizedSummary:
      "纸舟项目收到导出 PDF 尾页空白反馈（关联 #42）。规则核对显示 PR #42 已合入主分支，但当前最新正式版 v1.8 发布清单未收录 #42。",
    createdAt: input.nowIso,
  };
}
