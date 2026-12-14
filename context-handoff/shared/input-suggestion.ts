/**
 * 输入建议纯本地规则判断（零模型调用、零网络上传、零日志/落盘、零 Node/RN 依赖）。
 * 仅对明确新话题、相关分支探索或长上下文闲置续问给出建议；模糊/冲突/空/斜杠命令默认静默。
 */

export type InputSuggestionKind = "new" | "fork" | "handoff";

export interface InputSuggestionDecision {
  kind: InputSuggestionKind;
  /** 建议完整说明（用于按钮 title/无障碍描述，绝不将闲置估算宣称为缓存命中/失效）。 */
  hint: string;
  /** 紧凑短标签（适配宿主 160px Pill 上限，同时包含动作与附件警示）。 */
  shortLabel: string;
  actionLabel: string;
}

export interface EvaluateInputSuggestionInput {
  draft: string;
  usedTokens: number | null;
  idleMinutes: number | null;
}

/** 对齐 @getpaseo/client PaseoAgent (AgentSnapshotPayload) 真实字段的顶层资格入参。 */
export interface SuggestionAgentEligibilityInput {
  id: string;
  workspaceId?: string;
  status: string;
  activeTurn?: unknown;
  archivedAt?: string | null;
  background?: boolean;
  internal?: boolean;
  title: string | null;
  labels?: Readonly<Record<string, string>>;
}

export const HANDOFF_SUGGEST_MIN_TOKENS = 100_000;
export const HANDOFF_SUGGEST_MIN_IDLE_MINUTES = 30;

const SUBAGENT_PREFIX_RE = /^(?:\[Handoff\]\s*)*\[(?:rd|fe|qa|cr|easy|advisor|committee)\]/i;
const NEW_PHRASE =
  "换个话题|聊个别的|说个别的|新开(?:一个)?(?:话题|会话|任务|对话)|另开(?:一个)?新(?:话题|会话|任务)|开个新(?:会话|话题|任务)|顺便问个无关的|无关的话题|另外一件独立的事|切到新任务|change(?: the)? topic|new topic|unrelated question|separate task|start a new (?:session|chat|topic)|completely different topic";
const NEW_TOPIC_RE = new RegExp(`(?:^|[，,。；;！!\\s])(?:${NEW_PHRASE})`, "i");
const NEW_STRIP_RE = new RegExp(`(?:${NEW_PHRASE}|[，,。；;！!：:\\s])`, "gi");
const FORK_BRANCH_RE =
  /(?:^|[，,。；;！!\s])(?:另开(?:一个)?分支|开个分支|分叉(?:一下|出来|去)?|fork\s*(?:一下|一个|出来|this|a branch|from here)|并行探索|另外探索(?:一下)?(?:另一种|其他|替代|本地)?方案|保留当前(?:思路|会话|上下文).*?(?:另|探索|试试)|顺着(?:这个|当前)(?:方向|思路)?另(?:外)?(?:试|探|开)|branch off|explore an alternative|try a separate approach|parallel branch)/i;
const CONTINUE_FOLLOWUP_RE =
  /(?:继续|接着|回到刚才|接上|顺着刚才|沿用刚才|基于刚才|把刚才|刚才那个|上面那个|前面那个|接下来|下一步|再帮我看看刚才)|\b(?:continue|resume|pick up where|back to (?:the|our) (?:previous|earlier)|next step|keep going)\b/i;

export function normalizeDraftKey(draft: string): string {
  return draft.trim().replace(/\s+/g, " ");
}

/** 仅允许未归档、空闲态（idle）、非后台/内部、非子会话的普通顶层会话启用输入建议。 */
export function isEligibleTopLevelSuggestionAgent(
  agent: SuggestionAgentEligibilityInput | null | undefined,
): boolean {
  if (!agent?.id || !agent.workspaceId) return false;
  if (agent.archivedAt || agent.background === true || agent.internal === true) return false;
  if (agent.status !== "idle") return false;
  if (agent.activeTurn) return false;
  if (agent.labels?.["paseo.parent-agent-id"]?.trim()) return false;
  if (agent.labels?.["paseo.session-role"]?.trim().toLowerCase() === "subagent") return false;
  return !(agent.title && SUBAGENT_PREFIX_RE.test(agent.title.trim()));
}

/** 基于 PaseoAgent 真实字段 updatedAt / lastUserMessageAt 做本地闲置分钟估算。 */
export function estimateIdleMinutes(
  updatedAt: string | null | undefined,
  lastUserMessageAt: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  const raw = updatedAt?.trim() || lastUserMessageAt?.trim() || "";
  if (!raw) return null;
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts) || ts > nowMs) return null;
  return Math.floor((nowMs - ts) / 60_000);
}

/** 纯本地评估输入草稿；仅恰好命中 1 类明确信号时提示，空/斜杠/模糊/冲突静默返回 null。 */
export function evaluateInputSuggestion(
  input: EvaluateInputSuggestionInput,
): InputSuggestionDecision | null {
  const trimmed = input.draft.trim();
  if (!trimmed || trimmed.startsWith("/")) return null;

  const newHit = NEW_TOPIC_RE.test(trimmed) && trimmed.replace(NEW_STRIP_RE, "").trim().length >= 2;
  const forkHit = FORK_BRANCH_RE.test(trimmed);
  const longIdle =
    typeof input.usedTokens === "number" &&
    Number.isFinite(input.usedTokens) &&
    input.usedTokens >= HANDOFF_SUGGEST_MIN_TOKENS &&
    typeof input.idleMinutes === "number" &&
    Number.isFinite(input.idleMinutes) &&
    input.idleMinutes >= HANDOFF_SUGGEST_MIN_IDLE_MINUTES;
  // 意图冲突与闲置时间无关，短会话也不应把续问误判为独立任务。
  const continueHit = CONTINUE_FOLLOWUP_RE.test(trimmed);
  if (continueHit && (newHit || forkHit)) return null;
  const handoffHit = longIdle && continueHit;

  if (Number(newHit) + Number(forkHit) + Number(handoffHit) !== 1) return null;
  const attNote = " · 不复制原附件";

  if (newHit) {
    return {
      kind: "new",
      hint: `新话题 · 仅复制文字${attNote}`,
      shortLabel: "新建草稿·仅文字",
      actionLabel: "新建草稿",
    };
  }
  if (forkHit) {
    return {
      kind: "fork",
      hint: `附精简摘要${attNote}`,
      shortLabel: "分支草稿·无原附件",
      actionLabel: "分支草稿",
    };
  }
  return {
    kind: "handoff",
    hint: `${Math.round((input.usedTokens as number) / 1000)}K · 闲置 ${Math.floor(input.idleMinutes as number)} 分钟 · 仅估算${attNote}`,
    shortLabel: "接力草稿·无原附件",
    actionLabel: "接力草稿",
  };
}
