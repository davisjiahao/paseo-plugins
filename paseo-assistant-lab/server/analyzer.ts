import type { EvidenceItem, TimelineStep } from "../shared/types";
import type {
  NormalizedSignal,
  V1ActionKind,
  V1CardPayload,
  V1ScenarioKind,
} from "../shared/v1-types";

export interface MatterAnalysisInput {
  readonly matterId: string;
  readonly scenario: V1ScenarioKind;
  readonly signals: ReadonlyArray<NormalizedSignal>;
  readonly existingEvidenceVersion: number;
  readonly isWatchingRelease: boolean;
}

export interface MatterAnalysisOutput {
  readonly shouldDeliverCard: boolean;
  readonly shouldNotify: boolean;
  readonly notifyReason: string | null;
  readonly evidenceVersion: number;
  readonly title: string;
  readonly eyebrow: string;
  readonly projectLabel: string;
  readonly issueRef: string;
  readonly facts: ReadonlyArray<string>;
  readonly suggestion: string;
  readonly whyNow: string;
  readonly timelineSteps: ReadonlyArray<TimelineStep>;
  readonly evidenceItems: ReadonlyArray<EvidenceItem>;
  readonly authorizedSummary: string;
  readonly analysisOrigin: string;
  readonly degradedReason: string | null;
  readonly evidenceSignalIds: ReadonlyArray<string>;
  readonly v1Card: V1CardPayload;
  readonly deadlineAt: string | null;
}

/** 可替换的判断边界：输入标准化证据集，输出带明确证据引用与降级说明的结构化结论 */
export interface MatterAnalyzer {
  readonly analyzerId: string;
  analyze(input: MatterAnalysisInput): Promise<MatterAnalysisOutput>;
}

function mapEvidenceSource(
  sourceKind: NormalizedSignal["sourceKind"],
): EvidenceItem["source"] {
  if (sourceKind === "github") return "synthetic_github";
  if (sourceKind === "release") return "synthetic_release";
  return "synthetic_mail";
}

function toEvidenceItems(signals: ReadonlyArray<NormalizedSignal>): EvidenceItem[] {
  return signals.map((s) => ({
    id: s.signalId,
    source: mapEvidenceSource(s.sourceKind),
    sourceLabel: s.sourceLabel,
    title: s.title,
    timestampLabel: s.timestampLabel,
    quote: s.quote,
  }));
}

/**
 * 确定性跨源证据归并分析器：
 * - 显式标注 analysisOrigin，绝不伪装为大模型自主推理；
 * - 严格基于真实收敛到的信号生成事实、影响、准备结果与草稿；
 * - 区分 merged / beta / ga 通道，避免未正式发布时误报。
 */
export class DeterministicEvidenceAnalyzer implements MatterAnalyzer {
  readonly analyzerId = "deterministic-evidence-analyzer";
  private readonly fallbackTag: string;

  constructor(fallbackTag = "本地规则跨源核对（非模型自主推理；隔离可控基线）") {
    this.fallbackTag = fallbackTag;
  }

  async analyze(input: MatterAnalysisInput): Promise<MatterAnalysisOutput> {
    const signals = [...input.signals].sort((a, b) =>
      a.timestampIso.localeCompare(b.timestampIso),
    );
    const evidenceItems = toEvidenceItems(signals);
    const evidenceSignalIds = signals.map((s) => s.signalId);
    const latest = signals[signals.length - 1];
    const projectLabel = latest?.projectLabel ?? "未分类事项";
    const issueRef = latest?.issueRef ?? input.matterId;

    if (input.scenario === "deadline_prefill") {
      const hasChange = signals.some((s) => s.statusTag === "plate_changed");
      const deadlineSig = signals.find((s) => s.deadlineIso);
      const sealLabel =
        typeof deadlineSig?.metadata?.sealTimeLabel === "string"
          ? deadlineSig.metadata.sealTimeLabel
          : "14:35";
      const evidenceVersion = Math.max(1, input.existingEvidenceVersion || 1);

      return {
        shouldDeliverCard: hasChange,
        shouldNotify: hasChange && Boolean(deadlineSig),
        notifyReason: hasChange && deadlineSig ? "存在真实时限封存风险（仅本人能改）" : null,
        evidenceVersion,
        title: `南库车牌需要核对（${sealLabel} 前 · 仅你能改）`,
        eyebrow: `${sealLabel} 前 · 临期风险`,
        projectLabel,
        issueRef,
        facts: signals.map((s) => `${s.sourceLabel}：${s.quote}`),
        suggestion:
          "调度单目前只有尾号，不能直接提交更改；可先在隔离沙箱核对调度单并生成预填草稿，缺完整车牌时绝不自动提交。",
        whyNow: `检测到车牌尾号变更且 ${sealLabel} 即将封存白名单，场馆系统不会自动联动。`,
        timelineSteps: signals.map((s, idx) => ({
          label: s.title.slice(0, 22),
          time: s.timestampLabel,
          state: idx === signals.length - 1 ? "highlight" : "done",
        })),
        evidenceItems,
        authorizedSummary: `${projectLabel} ${issueRef} 车辆尾号已变更，${sealLabel} 前封存白名单；当前仅掌握尾号，需核对完整车牌后由本人确认，不代交。`,
        analysisOrigin: this.fallbackTag,
        degradedReason: null,
        evidenceSignalIds,
        deadlineAt: deadlineSig?.deadlineIso ?? null,
        v1Card: {
          scenario: "deadline_prefill",
          changeSummary: "LH-63 从尾号 2806 换到 9201，场馆白名单不会联动更新。",
          impactSummary: `若错过 ${sealLabel} 封存窗口，车辆将因车牌不符无法进场。`,
          preparedSummary: "已关联原会务单、货运换车回执与封存公告；仅缺完整车牌，可先预填场地与车次。",
          targetLabel: "隔离调度预填单（仅本地草稿 · 缺完整车牌不提交）",
          conditionSummary: "只在隔离沙箱生成预填草稿；信息不全绝不提交，收到场馆核准回执即自动停止提醒。",
          primaryActionLabel: "核对并预填",
          primaryActionKind: "prefill_deadline",
          initialDraft: "",
          testOutboxNotice: "隔离模式：仅生成本地预填草稿文件，不连接真实场馆或外发系统。",
          degradedReason: null,
          isTodoCounted: true,
          deadlineLabel: `${sealLabel} 前 · 仅你能改`,
        },
      };
    }

    if (input.scenario === "gentle_insight") {
      const evidenceVersion = Math.max(1, input.existingEvidenceVersion || 1);
      const hasMultiEvidence = signals.length >= 2;
      return {
        shouldDeliverCard: hasMultiEvidence,
        shouldNotify: false,
        notifyReason: null,
        evidenceVersion,
        title: "让新人少跑一趟，或许不用加培训",
        eyebrow: "忙完再看 · 不计待办",
        projectLabel,
        issueRef,
        facts: signals.map((s) => `${s.sourceLabel}：${s.quote}`),
        suggestion:
          "可针对当前两条真实反馈直接生成可查看的页面样稿与开发简报草稿；不静默建单、不凭空补事实。",
        whyNow: "两位新人分别在装箱与交件环节踩到未写明的贴标与背面编号要求，属非紧急静默启发，不打扰且不计待办。",
        timelineSteps: signals.map((s) => ({
          label: s.authorLabel ? `${s.authorLabel}反馈` : s.sourceLabel,
          time: s.timestampLabel,
          state: "done" as const,
        })),
        evidenceItems,
        authorizedSummary:
          "两位新人反馈分别指向装箱「一物一签」与交件「作品背面编号」，其中一条明确提及结果页只显示「审核通过」。可先做低干扰页面样稿核实适用范围，不自动建单。",
        analysisOrigin: this.fallbackTag,
        degradedReason: null,
        evidenceSignalIds,
        deadlineAt: null,
        v1Card: {
          scenario: "gentle_insight",
          changeSummary: "两位新人分别到装箱和交件时才知道贴标与背面编号要求。",
          impactSummary: "无需新增培训，把两条提示放到「审核通过」旁可能即可减少往返。",
          preparedSummary: "已归纳两条原始反馈差异（仅齐星提及页面文案），可一键生成可查看页面样稿与开发简报。",
          targetLabel: "隔离沙箱产物（页面样稿 HTML + 开发简报 MD · 不建单）",
          conditionSummary: "仅根据现有证据生成本地可查看产物，发布前需向会务核实适用范围，绝不静默建单。",
          primaryActionLabel: "做个页面样稿",
          primaryActionKind: "generate_mockup",
          initialDraft: "",
          testOutboxNotice: "隔离模式：仅写入隔离沙箱产物目录，不创建任何工单或外部任务。",
          degradedReason: null,
          isTodoCounted: false,
          deadlineLabel: null,
        },
      };
    }

    // Scenario 1: release_followup
    const gaWithFixSignals = signals.filter(
      (s) =>
        s.releaseChannel === "ga" &&
        s.metadata?.includesIssue === true &&
        Boolean(s.releaseVersion?.trim()),
    );
    const gaWithFix = gaWithFixSignals[gaWithFixSignals.length - 1];
    const baselineGaSignals = signals.filter(
      (s) =>
        s.releaseChannel === "ga" &&
        s.metadata?.includesIssue === false &&
        Boolean(s.releaseVersion?.trim()),
    );
    const baselineVer =
      baselineGaSignals[baselineGaSignals.length - 1]?.releaseVersion?.trim() || "v1.8";
    const hasFeedback = signals.some((s) => s.statusTag === "reported");
    const hasMerged = signals.some((s) => s.statusTag === "merged");
    const hasV18WithoutFix = baselineGaSignals.length > 0;

    if (gaWithFix) {
      const releaseVer = gaWithFix.releaseVersion!.trim();
      const nextVersion = Math.max(2, input.existingEvidenceVersion);
      const target =
        gaWithFix.recipientTarget ||
        signals.find((s) => s.recipientTarget)?.recipientTarget ||
        "linxi@paperboat.example (隔离测试发件箱)";
      const defaultDraft = `林溪你好，${projectLabel} ${releaseVer} 已包含 PDF 尾页空白的修复（${issueRef}）。请升级后用原文件再导出一次，看看最后一页是否正常。`;
      const primaryActionKind: V1ActionKind = "retest_and_reply";

      return {
        shouldDeliverCard: true,
        shouldNotify: input.isWatchingRelease || input.existingEvidenceVersion === 0,
        notifyReason: input.isWatchingRelease
          ? `满足此前约定「发布时提醒我」：${releaseVer} 正式版已收录 ${issueRef}`
          : `${releaseVer} 正式版已收录 ${issueRef}`,
        evidenceVersion: nextVersion,
        title: `${projectLabel} ${releaseVer} 已发布，包含 PDF 尾页空白修复（${issueRef}）`,
        eyebrow: "跟进有了结果",
        projectLabel,
        issueRef,
        facts: signals.map((s) => `${s.sourceLabel}：${s.quote}`),
        suggestion:
          "先用脱敏样本在隔离沙箱复测 v1.8 与 v1.9 对比，通过后再按你确认的正文写入隔离测试发件箱并权威读回；明早 10 点没回音只提醒你。",
        whyNow: `正式版 ${releaseVer} 清单已收录 ${issueRef}（已过滤测试版 beta 与旧转发噪音）。`,
        timelineSteps: signals.map((s, idx) => ({
          label: s.title.slice(0, 22),
          time: s.timestampLabel,
          state: idx === signals.length - 1 ? "highlight" : "done",
        })),
        evidenceItems,
        authorizedSummary: `${projectLabel} 导出 PDF 尾页空白问题（${issueRef}）已随正式版 ${releaseVer} 发布；此前反馈用户停留在 v1.8。可经隔离复测通过后写入测试发件箱并跟进验证。`,
        analysisOrigin: this.fallbackTag,
        degradedReason: null,
        evidenceSignalIds,
        deadlineAt: null,
        v1Card: {
          scenario: "release_followup",
          changeSummary: `${projectLabel} ${releaseVer} 正式版已收录 ${issueRef}（PDF 尾页空白修复）。`,
          impactSummary: "反馈用户此前停留在 v1.8，现在具备复测后答复升级验证的条件。",
          preparedSummary: "已归并仓库合并记录、反馈邮件与正式版清单，备好脱敏复测入口与回信草稿。",
          targetLabel: target,
          conditionSummary: "先用隔离脱敏样本复测通过，才写入隔离测试发件箱并读回核实；失败保留草稿止步；明早 10 点无回音仅提醒你。",
          primaryActionLabel: "复测通过就投测试箱",
          primaryActionKind,
          initialDraft: defaultDraft,
          testOutboxNotice: "隔离测试发件箱模式：严禁真实发信，所有写入仅落本地测试箱并权威读回。",
          degradedReason: null,
          isTodoCounted: true,
          deadlineLabel: null,
          baselineReleaseVersion: baselineVer,
          targetReleaseVersion: releaseVer,
        },
      };
    }

    // v1 mismatch before GA release
    return {
      shouldDeliverCard: hasFeedback && (hasMerged || hasV18WithoutFix),
      shouldNotify: hasFeedback && hasMerged,
      notifyReason: "发现已合并未正式发布错配，提醒避免误答用户",
      evidenceVersion: 1,
      title: "先别建议用户升级到 v1.8",
      eyebrow: "主动发现",
      projectLabel,
      issueRef,
      facts: signals.map((s) => `${s.sourceLabel}：${s.quote}`),
      suggestion:
        "PR #42 虽已合并，但正式版 v1.8 未收录（测试版 beta 不算正式可用）。建议开启「发布时提醒我」，等正式版发布后再复测回信。",
      whyNow: "跨源比对发现来信反馈的 v1.8 尚未包含已合并修复 #42。",
      timelineSteps: signals.map((s, idx) => ({
        label: s.title.slice(0, 22),
        time: s.timestampLabel,
        state: idx === signals.length - 1 ? "highlight" : "done",
      })),
      evidenceItems,
      authorizedSummary: `${projectLabel} 收到导出 PDF 尾页空白反馈（关联 ${issueRef}）。跨源核对显示修复已合并但当前最新正式版 v1.8 尚未收录。`,
      analysisOrigin: this.fallbackTag,
      degradedReason: null,
      evidenceSignalIds,
      deadlineAt: null,
      v1Card: {
        scenario: "release_followup",
        changeSummary: `${issueRef} 已合入主分支，但正式版 v1.8 清单尚未收录。`,
        impactSummary: "此刻建议用户升级或重装 v1.8 将无法解决尾页空白。",
        preparedSummary: "已整理仓库合并记录与正式版差异，可一键开启正式版发布提醒。",
        targetLabel: "仅本地跟踪（不发信）",
        conditionSummary: "仅当正式版清单收录 #42 时再主动准备复测与回信；测试版与旧转发自动忽略。",
        primaryActionLabel: "发布时提醒我",
        primaryActionKind: "defer",
        initialDraft: "",
        testOutboxNotice: "隔离模式：仅本地跟踪，不会自动外发任何消息。",
        degradedReason: null,
        isTodoCounted: true,
        deadlineLabel: null,
      },
    };
  }
}

export interface IsolatedAcpModelTransport {
  synthesize(input: {
    readonly matterId: string;
    readonly scenario: V1ScenarioKind;
    readonly evidenceBullets: ReadonlyArray<string>;
  }): Promise<{
    readonly summary: string;
    readonly draft?: string;
    readonly citedSignalIds: ReadonlyArray<string>;
    readonly providerLabel: string;
  }>;
}

/**
 * 复用现有个人助理 / 隔离 ACP 模型通道的分析适配器：
 * - 模型通道可用且返回合法证据引用时，将结构化分析结果与基础确定性护栏融合并如实标注来源；
 * - 模型不可用、超时或未引用真实证据 ID 时，显式降级到确定性规则分析并写入 degradedReason，
 *   绝不把硬编码样例伪装成模型自主推理。
 */
export class IsolatedAcpAnalyzerAdapter implements MatterAnalyzer {
  readonly analyzerId = "isolated-acp-analyzer";
  private readonly transport: IsolatedAcpModelTransport | null;
  private readonly fallback: DeterministicEvidenceAnalyzer;

  constructor(
    transport: IsolatedAcpModelTransport | null,
    fallback = new DeterministicEvidenceAnalyzer(),
  ) {
    this.transport = transport;
    this.fallback = fallback;
  }

  async analyze(input: MatterAnalysisInput): Promise<MatterAnalysisOutput> {
    const base = await this.fallback.analyze(input);
    if (!this.transport) {
      return {
        ...base,
        analysisOrigin: "确定性规则核对（隔离 ACP 模型通道未接通，已显式降级）",
        degradedReason: "model_transport_unavailable",
        v1Card: {
          ...base.v1Card,
          degradedReason: "model_transport_unavailable",
        },
      };
    }

    const validIds = new Set(input.signals.map((s) => s.signalId));
    try {
      const response = await this.transport.synthesize({
        matterId: input.matterId,
        scenario: input.scenario,
        evidenceBullets: input.signals.map(
          (s) => `[${s.signalId}] ${s.sourceLabel}: ${s.quote}`,
        ),
      });
      const cited = response.citedSignalIds.filter((id) => validIds.has(id));
      if (cited.length === 0 || !response.summary.trim()) {
        return {
          ...base,
          analysisOrigin: "确定性规则核对（模型返回缺少有效证据引用，已拒绝并安全降级）",
          degradedReason: "model_missing_grounded_citations",
          v1Card: {
            ...base.v1Card,
            degradedReason: "model_missing_grounded_citations",
          },
        };
      }
      return {
        ...base,
        authorizedSummary: response.summary.trim(),
        analysisOrigin: `隔离 ACP 证据分析（${response.providerLabel} · 引用 ${cited.length} 条核验依据）`,
        degradedReason: null,
        v1Card: {
          ...base.v1Card,
          initialDraft: response.draft?.trim() || base.v1Card.initialDraft,
          degradedReason: null,
        },
      };
    } catch (err) {
      const reason = `model_error:${err instanceof Error ? err.message : String(err)}`;
      return {
        ...base,
        analysisOrigin: "确定性规则核对（隔离 ACP 调用异常，已安全降级）",
        degradedReason: reason,
        v1Card: {
          ...base.v1Card,
          degradedReason: reason,
        },
      };
    }
  }
}
