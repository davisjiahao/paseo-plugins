import * as pluginClient from "@getpaseo/plugin/client"; // 原因：运行时安全探测宿主可选注入的 useHosts Hook（CR P1-5）；影响范围：NativeSessionDockSheet。
import type {
  PluginButtonContentProps,
  PluginHostSummary,
  PluginOpenScreenInput,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { hasWebDom, isMobileOrCompact, type PluginLayoutLike } from "../shared/layout";
import {
  normalizeBlockedText,
  sanitizeHudLine,
  type SessionHudEvaluation,
} from "../shared/hud-rules";
import {
  canArchiveSubagent,
  formatCompactModelName,
  formatContextTokens,
  formatSubagentStatusWithElapsed,
  getMainSessionMetrics,
  getSubagentDisplayTitle,
  getSubagentDockList,
  getSubagentStatusMeta,
  getSubagentThinkingOption,
  getSubagentTokenDetails,
  type AgentTurnTimingRecord,
  type MainSessionMetrics,
  type SubagentSnapshotLike,
  type SubagentUsageLike,
} from "../shared/subagents";
import { SUBAGENT_OPEN_SCREEN_ID, buildSubagentOpenParams } from "./SubagentOpenScreen";
import {
  DeviceUiStoreSync,
  dismissDeviceIssueKey,
  getDeviceBlockedExpanded,
  getDeviceDismissedIssueKeys,
  setDeviceBlockedExpanded,
  setSessionActiveHighIssueKeys,
  subscribeDeviceUiStore,
} from "./device-ui-store-sync";
import { getBlockedExpandedState, setBlockedExpandedState } from "./web"; // 改动原因：与桌面 .sd-card 共享 blockedExpandedByParent 内存映射（MOB001-T09）；业务背景：TC-MOB001-SD-11 Web 宽窄切换连续且冷重启清空；影响范围：resolveBlockedExpanded / updateBlockedExpanded。
import {
  getSteerLock,
  isArchiveTargetLocked,
  isSteerTargetLocked,
  subscribeLockStore,
  type SteerLockEntry,
} from "./steer-lock-store";
import type { SessionMonitorSnapshot } from "./timeline-monitor";
import { aggregateDockAlertState, readDockUiState, writeDockUiState } from "./ui-state";

// 原因：声明最小 Web DOM 焦点与键盘事件接口，避免无 DOM lib 时报错且严禁在 !hasWebDom 环境触达；业务背景：TC-MOB001-SD-04；影响范围：NativeSessionDockSheet。
interface WebFocusNodeLike {
  focus?: () => void;
  isConnected?: boolean;
}

interface WebKeyEventLike {
  key?: string;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

declare const document:
  | {
      activeElement?: WebFocusNodeLike | null;
      addEventListener?: (type: string, listener: (event: WebKeyEventLike) => void) => void;
      removeEventListener?: (type: string, listener: (event: WebKeyEventLike) => void) => void;
    }
  | undefined;

// 原因：与 web.ts 保持一致的长阻塞折叠阈值与 3 行滚动触发阈值；业务背景：S1-A 信息密度与滚动容器契约；影响范围：NativeSessionDockSheet。
const VISIBLE_SUBAGENT_ROWS = 3;
const BLOCKED_EXPAND_THRESHOLD_CHARS = 80;
const MIN_HIT_TARGET_SIZE = 36;

export interface NativeSheetLiveData {
  readonly mainAgent: SubagentSnapshotLike | null;
  readonly subagents: readonly SubagentSnapshotLike[];
  readonly mainAgentUsage?: SubagentUsageLike | null;
  readonly mainAgentTurnTiming?: AgentTurnTimingRecord | null;
  readonly monitorSnapshot: SessionMonitorSnapshot | null;
  readonly hostConnected: boolean;
  readonly archivingIds: ReadonlySet<string>;
  readonly onSteer?: (issueKey?: string) => void | Promise<void>;
  readonly onSteerSubagent?: (child: SubagentSnapshotLike, issueKey?: string) => void | Promise<void>;
  readonly onRefreshSummary?: () => void | Promise<void>;
  readonly onRefreshSteerStatus?: (targetAgentId: string) => void | Promise<void>;
  readonly onArchiveSubagent?: (child: SubagentSnapshotLike) => void | Promise<void>;
  readonly openScreen?: (input: PluginOpenScreenInput) => void;
}

export interface NativeSheetDataSource {
  getData: (parentAgentId: string, hostId: string) => NativeSheetLiveData | null;
  subscribe: (listener: () => void) => () => void;
}

let activeSheetDataSource: NativeSheetDataSource | null = null;

/** 依据宿主 `useHosts()` 列表判定指定 `hostId` 在线状态（无函数、空列表或未命中时保守默认 `true`）。 */
export function resolveHostConnectedFromHosts(
  hosts: readonly PluginHostSummary[] | undefined,
  hostId: string,
): boolean {
  if (!hosts || hosts.length === 0) return true;
  const matched = hosts.find((item) => item.serverId === hostId);
  if (!matched) return true;
  return matched.status === "online";
}

/** 由 `index.client.tsx` 注册活跃运行时数据源，供宿主 `popover` 挂载 `NativeSessionDockSheet` 时实时读取。 */
export function registerNativeSheetDataSource(source: NativeSheetDataSource | null): void {
  activeSheetDataSource = source;
}

export type NativeSessionDockSheetProps = PluginButtonContentProps & {
  readonly mainAgent?: SubagentSnapshotLike | null;
  readonly subagents?: readonly SubagentSnapshotLike[];
  readonly mainAgentUsage?: SubagentUsageLike | null;
  readonly mainAgentTurnTiming?: AgentTurnTimingRecord | null;
  readonly monitorSnapshot?: SessionMonitorSnapshot | null;
  readonly hostConnected?: boolean;
  readonly archivingIds?: ReadonlySet<string>;
  readonly onSteer?: (issueKey?: string) => void | Promise<void>;
  readonly onSteerSubagent?: (child: SubagentSnapshotLike, issueKey?: string) => void | Promise<void>;
  readonly onRefreshSummary?: () => void | Promise<void>;
  readonly onRefreshSteerStatus?: (targetAgentId: string) => void | Promise<void>;
  readonly onArchiveSubagent?: (child: SubagentSnapshotLike) => void | Promise<void>;
  readonly openScreen?: (input: PluginOpenScreenInput) => void;
};

export interface NativeSubagentRowViewModel {
  readonly child: SubagentSnapshotLike;
  readonly title: string;
  readonly statusText: string;
  readonly tone: ReturnType<typeof getSubagentStatusMeta>["tone"];
  readonly compactModelText: string;
  readonly thinkingOption: string | null;
  readonly subSummaryRunningInline: boolean;
  readonly tokenParts: readonly string[];
  readonly subAlertText: string;
  readonly subHasAlert: boolean;
  readonly subHasHighAlert: boolean;
  readonly subSummaryText: string;
  readonly normalizedSubBlocked: string | null;
  readonly canSteerSubagent: boolean;
  readonly subTopIssueKey: string | undefined;
  readonly subSteerLock: SteerLockEntry | null;
  readonly subSteerLocked: boolean;
  readonly subSteerPending: boolean;
  readonly subActiveTurnId: string | null;
  readonly canArchiveChild: boolean;
  readonly isArchiving: boolean;
  readonly fieldCount: number;
}

export interface NativeSessionDockViewModel {
  readonly topbarItemsCount: number;
  readonly hudItemsCount: number;
  readonly headerTitle: string;
  readonly headerTone: "danger" | "warning" | "accent" | "success" | "muted";
  readonly countBadgeText: string;
  readonly mainMetrics: MainSessionMetrics | null;
  readonly totalHighIssuesCount: number;
  readonly autoSteerText: string | null;
  readonly canMainSteer: boolean;
  readonly topIssueKey: string | undefined;
  readonly mainSteerLock: SteerLockEntry | null;
  readonly mainSteerLocked: boolean;
  readonly mainSteerPending: boolean;
  readonly summaryBusy: boolean;
  readonly degraded: boolean;
  readonly statusLineText: string | null;
  readonly subAlertSummaryText: string | null;
  readonly goalText: string | null;
  readonly progressText: string | null;
  readonly findingsText: string | null;
  readonly normalizedMainBlocked: string | null;
  readonly blockedExpandable: boolean;
  readonly isBlockedExpanded: boolean;
  readonly feedbackErrorText: string | null;
  readonly dismissibleIssueKeys: readonly string[];
  readonly subagentList: readonly NativeSubagentRowViewModel[];
  readonly emptySubagentsText: string;
  readonly useScrollView: boolean;
  readonly scrollHintText: string | null;
}

function pickPreferredSteerIssueKey(evaluation: SessionHudEvaluation | null | undefined): string | undefined {
  if (!evaluation || evaluation.liveIssues.length === 0) return undefined;
  const high = evaluation.liveIssues.find((item) => item.severity === "high");
  return (high ?? evaluation.liveIssues[0])?.key;
}

function resolveBlockedExpanded(
  hostId: string,
  parentAgentId: string,
  layout?: Partial<PluginLayoutLike> | null,
): boolean {
  if (!parentAgentId) return false;
  if (hasWebDom(layout)) {
    return getBlockedExpandedState(parentAgentId);
  }
  return getDeviceBlockedExpanded(hostId, parentAgentId);
}

function updateBlockedExpanded(
  hostId: string,
  parentAgentId: string,
  expanded: boolean,
  layout?: Partial<PluginLayoutLike> | null,
): void {
  if (!parentAgentId) return;
  if (hasWebDom(layout)) {
    setBlockedExpandedState(parentAgentId, expanded);
    return;
  }
  setDeviceBlockedExpanded(hostId, parentAgentId, expanded);
}

/** 构建 `S1-A` 一体化 Sheet 视图模型，严格控制顶栏 `<=10`、主 HUD `<=6`、子列表 `<=12` 信息密度。 */
export function buildNativeSessionDockViewModel(input: {
  readonly parentAgentId: string;
  readonly hostId: string;
  readonly mainAgent: SubagentSnapshotLike | null;
  readonly subagents: readonly SubagentSnapshotLike[];
  readonly mainAgentUsage?: SubagentUsageLike | null;
  readonly mainAgentTurnTiming?: AgentTurnTimingRecord | null;
  readonly monitorSnapshot: SessionMonitorSnapshot | null;
  readonly layout?: Partial<PluginLayoutLike> | null;
  readonly hostConnected: boolean;
  readonly archivingIds: ReadonlySet<string>;
  readonly nowMs?: number;
}): NativeSessionDockViewModel {
  const nowMs = input.nowMs ?? Date.now();
  const evalData = input.monitorSnapshot?.evaluation ?? null;
  const remoteState = input.monitorSnapshot?.remoteState ?? null;
  const subagentEvaluations = input.monitorSnapshot?.subagentEvaluations ?? null;
  const activeTurnId = input.monitorSnapshot?.activeTurnId ?? null;

  const alertSummary = aggregateDockAlertState({
    mainEvaluation: evalData,
    subagents: input.subagents,
    subagentEvaluations,
  });

  const isWebEnv = hasWebDom(input.layout);
  const dismissedKeys = new Set(
    isWebEnv
      ? readDockUiState(input.parentAgentId).dismissedIssueKeys
      : getDeviceDismissedIssueKeys(input.hostId, input.parentAgentId),
  );

  // 原因：同步当前活跃高危告警键至设备偏好同步器，确保 128 会话淘汰豁免活跃高危键（MOB001-T08）；业务背景：TC-MOB001-SD-10；影响范围：device-ui-store-sync。
  if (!isWebEnv && input.parentAgentId) {
    setSessionActiveHighIssueKeys(
      input.hostId,
      input.parentAgentId,
      alertSummary.activeHighIssues.map((item) => item.key),
    );
  }

  const liveIssues = (evalData?.liveIssues ?? []).filter((item) => !dismissedKeys.has(item.key));
  const activeHighIssues = alertSummary.activeHighIssues.filter((item) => !dismissedKeys.has(item.key));
  const normalizedMainBlocked = normalizeBlockedText(remoteState?.summary?.blocked);
  const isBlockedExpanded =
    Boolean(normalizedMainBlocked) &&
    resolveBlockedExpanded(input.hostId, input.parentAgentId, input.layout);
  const blockedExpandable =
    Boolean(normalizedMainBlocked) &&
    (normalizedMainBlocked?.length ?? 0) >= BLOCKED_EXPAND_THRESHOLD_CHARS;

  const sortedSubagents = getSubagentDockList(input.subagents, input.parentAgentId);
  const activeCount = sortedSubagents.filter(
    (s) => s.status === "running" || s.status === "initializing",
  ).length;
  const hasSubBlocked = sortedSubagents.some((sub) =>
    Boolean(normalizeBlockedText(remoteState?.subagentSummaries?.[sub.id]?.summary?.blocked)),
  );

  const headerTone: NativeSessionDockViewModel["headerTone"] =
    activeHighIssues.length > 0 || input.mainAgent?.status === "error"
      ? "danger"
      : alertSummary.hasActiveAlert || Boolean(normalizedMainBlocked) || hasSubBlocked
        ? "warning"
        : activeCount > 0 ||
            input.mainAgent?.status === "running" ||
            input.mainAgent?.status === "initializing"
          ? "accent"
          : "success";

  const mainMetrics = input.mainAgent
    ? getMainSessionMetrics({
        agent: input.mainAgent,
        lastKnownUsage: input.mainAgentUsage ?? undefined,
        turnTiming: input.mainAgentTurnTiming ?? undefined,
        nowMs,
      })
    : null;

  const remoteAutoSteer = remoteState?.autoSteer ?? null;
  const autoSteerText =
    remoteAutoSteer && activeTurnId && remoteAutoSteer.turnId === activeTurnId && remoteAutoSteer.count > 0
      ? `已自动纠偏 ${remoteAutoSteer.count}/${remoteAutoSteer.maxPerTurn}`
      : null;

  const topIssueKey = pickPreferredSteerIssueKey(evalData);
  const mainSteerLock = input.parentAgentId ? getSteerLock(input.hostId, input.parentAgentId) : null;
  // 原因：向 isSteerTargetLocked 透传当前主会话 issueKey/权限阻塞/运行态上下文，对齐 P1-6 同回合 rejectedHold 放行语义（CR P1-5）；影响范围：buildNativeSessionDockViewModel。
  const mainSteerLocked = input.parentAgentId
    ? isSteerTargetLocked(input.hostId, input.parentAgentId, activeTurnId, {
        issueKey: topIssueKey ?? null,
        nowMs,
        ...(input.mainAgent
          ? {
              hasPendingPermissions: input.mainAgent.attentionReason === "permission",
              isRunning: input.mainAgent.status === "running",
            }
          : {}),
      })
    : false;
  const canMainSteer = Boolean(liveIssues.length > 0 && topIssueKey && activeTurnId);

  const countBadgeText =
    sortedSubagents.length > 0
      ? activeCount > 0
        ? `${sortedSubagents.length} · ${activeCount} 进行中`
        : `${sortedSubagents.length}`
      : "0";

  // 顶栏严格最多 10 项：状态灯、标题、子数、耗时、Token、高危数、自动纠偏、主Steer、刷新摘要、关闭
  let topbarItemsCount = 3; // 状态灯 + 标题 + 关闭
  if (countBadgeText) topbarItemsCount += 1;
  if (mainMetrics?.elapsedSummaryText) topbarItemsCount += 1;
  if (mainMetrics?.tokenText) topbarItemsCount += 1;
  if (activeHighIssues.length > 0) topbarItemsCount += 1;
  if (autoSteerText) topbarItemsCount += 1;
  if (canMainSteer) topbarItemsCount += 1;
  topbarItemsCount += 1; // 刷新摘要

  // 主 HUD 严格最多 6 项：告警/evalError、异常子汇总、goal、进度/Todo、AI复核、阻塞条
  const statusParts: string[] = [];
  for (const issue of liveIssues.slice(0, 2)) {
    statusParts.push(issue.text);
  }
  if (evalData?.testStatus) {
    statusParts.push(evalData.testStatus.text);
  }
  if (input.monitorSnapshot?.evaluationError) {
    statusParts.push(sanitizeHudLine(input.monitorSnapshot.evaluationError).slice(0, 80));
  }
  const statusLineText = statusParts.length > 0 ? statusParts.join(" · ") : null;

  const subAlertSummaryText =
    alertSummary.subAlertAgentCount > 0
      ? `子 Agent 告警: ${alertSummary.subAlertAgentCount} 个子任务共 ${alertSummary.subAlertCount} 条告警`
      : null;

  const summary = remoteState?.summary ?? null;
  const goalText = summary?.goal ?? null;

  const progressParts: string[] = [];
  if (summary?.progressCurrent) progressParts.push(summary.progressCurrent);
  if (summary?.progressDone) progressParts.push(`已完成 ${summary.progressDone}`);
  if (evalData && evalData.todos.length > 0) {
    const doneCount = evalData.todos.filter(
      (t) => Boolean(t.completed) || t.status === "completed",
    ).length;
    progressParts.push(`Todo ${doneCount}/${evalData.todos.length}`);
  }
  const progressText = progressParts.length > 0 ? progressParts.join(" · ") : null;

  const findings = summary?.reviewFindings ?? [];
  const findingsText =
    findings.length > 0
      ? findings
          .slice(0, 3)
          .map((f) => `${f.fixed ? "✓" : "!"}${f.issue}`)
          .join("；")
      : null;

  const rawFeedbackErr =
    input.monitorSnapshot?.steerError ?? input.monitorSnapshot?.summaryRefreshError ?? null;
  const feedbackErrorText = rawFeedbackErr ? sanitizeHudLine(rawFeedbackErr).slice(0, 120) : null;

  let hudItemsCount = 0;
  if (statusLineText) hudItemsCount += 1;
  if (subAlertSummaryText) hudItemsCount += 1;
  if (goalText) hudItemsCount += 1;
  if (progressText) hudItemsCount += 1;
  if (findingsText) hudItemsCount += 1;
  if (normalizedMainBlocked) hudItemsCount += 1;

  const subagentList: NativeSubagentRowViewModel[] = sortedSubagents.map((child) => {
    const statusMeta = getSubagentStatusMeta(child);
    const statusText = formatSubagentStatusWithElapsed(child, nowMs);
    const title = getSubagentDisplayTitle(child);
    const compactModelText = formatCompactModelName(child);
    const thinkingOption = getSubagentThinkingOption(child);
    const tokenDetails = getSubagentTokenDetails(child.lastUsage, child.provider);
    const fallbackCtx = !tokenDetails.fullText ? formatContextTokens(child.lastUsage) : "";
    const tokenParts = [
      tokenDetails.contextText,
      tokenDetails.inputText,
      tokenDetails.outputText,
      tokenDetails.cacheText,
    ].filter(Boolean);
    if (tokenParts.length === 0 && fallbackCtx) {
      tokenParts.push(`ctx ${fallbackCtx}`);
    }

    const subHud = subagentEvaluations?.[child.id] ?? null;
    const subEval = subHud?.evaluation ?? null;
    const subIssues = subEval?.liveIssues ?? [];
    const subAlertCount = subIssues.length + (subEval?.testStatus?.status === "failed" ? 1 : 0);
    const subHasAlert = Boolean(subEval?.hasActiveAlert) || subAlertCount > 0;
    const subHasHighAlert = (subEval?.activeHighIssues.length ?? 0) > 0;
    const leadIssue = subIssues[0]?.text ?? subEval?.testStatus?.text ?? "告警";
    const subAlertText = subHasAlert
      ? subAlertCount > 1
        ? `${subAlertCount} 告警 · ${leadIssue}`
        : leadIssue
      : "";

    const subSummaryState = remoteState?.subagentSummaries?.[child.id] ?? null;
    const subSummary = subSummaryState?.summary ?? null;
    const normalizedSubBlocked = normalizeBlockedText(subSummary?.blocked);
    const summaryBits: string[] = [];
    if (subSummary) {
      if (normalizedSubBlocked) summaryBits.push(`⛔ ${normalizedSubBlocked}`);
      if (subSummary.progressCurrent) summaryBits.push(subSummary.progressCurrent);
      else if (subSummary.progressDone) summaryBits.push(subSummary.progressDone);
      else if (subSummary.goal) summaryBits.push(subSummary.goal);
      if (subSummary.reviewFindings.length > 0) {
        const firstFinding = subSummary.reviewFindings[0]!;
        summaryBits.push(`⚖AI ${firstFinding.fixed ? "✓" : "!"}${firstFinding.issue}`);
      }
    }
    const subSummaryText = summaryBits.join(" · ");
    const subSummaryRunningInline = Boolean(subSummaryState && !subSummary && subSummaryState.summaryRunning);

    const subTopIssueKey = pickPreferredSteerIssueKey(subEval);
    const subActiveTurnId = subHud?.activeTurnId ?? null;
    const subSteerLock = getSteerLock(input.hostId, child.id);
    // 原因：向 isSteerTargetLocked 透传当前子会话上下文，避免同回合未改善的 rejectedHold 误亮可点击（CR P1-5）；影响范围：buildNativeSessionDockViewModel。
    const subSteerLocked = isSteerTargetLocked(input.hostId, child.id, subActiveTurnId, {
      issueKey: subTopIssueKey ?? null,
      nowMs,
      hasPendingPermissions: child.attentionReason === "permission",
      isRunning: child.status === "running",
    });
    const canSteerSubagent = Boolean(
      child.status === "running" && subIssues.length > 0 && subTopIssueKey && subActiveTurnId,
    );
    const canArchiveChild = canArchiveSubagent(child);
    const archiveLocked = isArchiveTargetLocked(input.hostId, child.id, input.layout);
    const isArchiving = input.archivingIds.has(child.id) || archiveLocked;

    // 原因：子行展示字段计数（最多 12 项）：灯、标题、状态胶囊、告警、模型、思考、摘要中、Token、摘要行、跳转、Steer、归档；业务背景：TC-MOB001-SD-03。
    let fieldCount = 4; // 灯 + 标题 + 状态胶囊 + 跳转
    if (subHasAlert) fieldCount += 1;
    if (compactModelText) fieldCount += 1;
    if (thinkingOption) fieldCount += 1;
    if (subSummaryRunningInline) fieldCount += 1;
    if (tokenParts.length > 0) fieldCount += 1;
    if (subSummaryText) fieldCount += 1;
    if (canSteerSubagent) fieldCount += 1;
    if (canArchiveChild) fieldCount += 1;

    return {
      child,
      title,
      statusText,
      tone: statusMeta.tone,
      compactModelText,
      thinkingOption,
      subSummaryRunningInline,
      tokenParts,
      subAlertText,
      subHasAlert,
      subHasHighAlert,
      subSummaryText,
      normalizedSubBlocked,
      canSteerSubagent,
      subTopIssueKey,
      subSteerLock,
      subSteerLocked,
      subSteerPending: Boolean(subHud?.steerPending),
      subActiveTurnId,
      canArchiveChild,
      isArchiving,
      fieldCount,
    };
  });

  const useScrollView = subagentList.length > VISIBLE_SUBAGENT_ROWS;
  const scrollHintText = useScrollView ? `共 ${subagentList.length} 个子 Agent · 上下滑动查看更多` : null;

  return {
    topbarItemsCount,
    hudItemsCount,
    // 原因：顶栏标题优先展示主会话真实标题，仅缺失或空白时回退默认“会话状态”（CR P2-2）；影响范围：buildNativeSessionDockViewModel。
    headerTitle: input.mainAgent?.title?.trim() || "会话状态",
    headerTone,
    countBadgeText,
    mainMetrics,
    totalHighIssuesCount: activeHighIssues.length,
    autoSteerText,
    canMainSteer,
    topIssueKey,
    mainSteerLock,
    mainSteerLocked,
    mainSteerPending: Boolean(input.monitorSnapshot?.steerPending),
    summaryBusy: Boolean(input.monitorSnapshot?.summaryRefreshPending || remoteState?.summaryRunning),
    degraded: Boolean(!input.monitorSnapshot || (!evalData && !remoteState && input.monitorSnapshot.evaluationError)),
    statusLineText,
    subAlertSummaryText,
    goalText,
    progressText,
    findingsText,
    normalizedMainBlocked,
    blockedExpandable,
    isBlockedExpanded,
    feedbackErrorText,
    dismissibleIssueKeys: liveIssues.map((i) => i.key),
    subagentList,
    emptySubagentsText: "当前主会话暂无直属子 Agent",
    useScrollView,
    scrollHintText,
  };
}

/**
 * 移动端与紧凑端一体化滚动 Sheet（`S1-A`）：
 * - 通过 `addComposerPill` `behavior: { kind: "popover", Content: NativeSessionDockSheet }` 按需展开，全生命周期 0 自动弹窗；
 * - 复用 `steer-lock-store`（4 态 Steer 锁与 3 态归档锁）、`SubagentOpenScreen` 三入口桥接与 `device-ui-store-sync` 设备偏好持久化；
 * - 严格满足 Web `role="dialog"` / 初始焦点 / `Escape` 回落及原生中文读屏与 `>=36px` 热区。
 */
export function NativeSessionDockSheet(props: NativeSessionDockSheetProps) {
  const toast = useToast();
  const [, setVersion] = useState(0);
  const closeBtnRef = useRef<WebFocusNodeLike | null>(null);
  const prevFocusedRef = useRef<WebFocusNodeLike | null>(null);

  const parentAgentId = props.context === "agent" ? props.agentId : "";
  const hostId = props.host?.id?.trim() || "local";
  const isWebEnv = hasWebDom(props.layout);

  // 订阅运行时数据源、Steer/归档锁与设备 UI 设置变化，保证 Sheet 打开期间原地刷新
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    const unsubData = activeSheetDataSource ? activeSheetDataSource.subscribe(bump) : () => {};
    const unsubLock = subscribeLockStore(bump);
    const unsubDevice = subscribeDeviceUiStore(bump);
    return () => {
      unsubData();
      unsubLock();
      unsubDevice();
    };
  }, []);

  // 原因：Web 紧凑端打开时将初始焦点移入关闭按钮，支持 Escape 关闭并在卸载时尽力回落焦点至原触发元素；业务背景：TC-MOB001-SD-04；影响范围：NativeSessionDockSheet。
  useEffect(() => {
    if (!isWebEnv || typeof document === "undefined") return;
    prevFocusedRef.current = document.activeElement ?? null;
    closeBtnRef.current?.focus?.();

    const handleKeyDown = (event: WebKeyEventLike) => {
      if (event.key === "Escape") {
        event.preventDefault?.();
        event.stopPropagation?.();
        props.close();
      }
    };
    document.addEventListener?.("keydown", handleKeyDown);
    return () => {
      document.removeEventListener?.("keydown", handleKeyDown);
      const prev = prevFocusedRef.current;
      if (prev && prev.isConnected !== false) {
        prev.focus?.();
      }
    };
  }, [isWebEnv, props.close]);

  const liveData =
    props.mainAgent !== undefined
      ? null
      : activeSheetDataSource?.getData(parentAgentId, hostId) ?? null;

  const mainAgent = props.mainAgent !== undefined ? props.mainAgent : (liveData?.mainAgent ?? null);
  const subagents = props.subagents ?? liveData?.subagents ?? [];
  const mainAgentUsage = props.mainAgentUsage ?? liveData?.mainAgentUsage ?? null;
  const mainAgentTurnTiming = props.mainAgentTurnTiming ?? liveData?.mainAgentTurnTiming ?? null;
  const monitorSnapshot =
    props.monitorSnapshot !== undefined ? props.monitorSnapshot : (liveData?.monitorSnapshot ?? null);
  // 原因：安全读取宿主 useHosts() 并与 liveData.hostConnected 融合，同时优先遵守测试显式传入的 props.hostConnected（CR P1-5）；影响范围：NativeSessionDockSheet。
  const maybeUseHosts = (pluginClient as { useHosts?: () => readonly PluginHostSummary[] }).useHosts;
  const hosts = typeof maybeUseHosts === "function" ? maybeUseHosts() : [];
  const hookHostConnected = resolveHostConnectedFromHosts(hosts, hostId);
  const hostConnected =
    props.hostConnected !== undefined
      ? props.hostConnected
      : liveData
        ? liveData.hostConnected && hookHostConnected
        : hookHostConnected;
  const archivingIds = props.archivingIds ?? liveData?.archivingIds ?? new Set<string>();
  const onSteer = props.onSteer ?? liveData?.onSteer;
  const onSteerSubagent = props.onSteerSubagent ?? liveData?.onSteerSubagent;
  const onRefreshSummary = props.onRefreshSummary ?? liveData?.onRefreshSummary;
  const onRefreshSteerStatus = props.onRefreshSteerStatus ?? liveData?.onRefreshSteerStatus;
  const onArchiveSubagent = props.onArchiveSubagent ?? liveData?.onArchiveSubagent;
  const openScreen = props.openScreen ?? liveData?.openScreen;

  const vm = useMemo(
    () =>
      buildNativeSessionDockViewModel({
        parentAgentId,
        hostId,
        mainAgent,
        subagents,
        mainAgentUsage,
        mainAgentTurnTiming,
        monitorSnapshot,
        layout: props.layout,
        hostConnected,
        archivingIds,
      }),
    [
      parentAgentId,
      hostId,
      mainAgent,
      subagents,
      mainAgentUsage,
      mainAgentTurnTiming,
      monitorSnapshot,
      props.layout,
      hostConnected,
      archivingIds,
    ],
  );

  const colors = props.theme.colors as unknown as Record<string, string | undefined>;
  const bg = colors.raised ?? colors.background ?? "#1e293b";
  const fg = colors.foreground ?? "#f8fafc";
  const muted = colors.mutedForeground ?? "#94a3b8";
  const border = colors.border ?? "#334155";
  const controlBg = colors.control ?? "#334155";
  const danger = colors.statusDanger ?? "#ef4444";
  const warning = colors.statusWarning ?? "#f59e0b";
  const success = colors.statusSuccess ?? "#22c55e";
  const accent = colors.accent ?? "#38bdf8";

  const toneColorMap: Record<NativeSessionDockViewModel["headerTone"], string> = {
    danger,
    warning,
    accent,
    success,
    muted,
  };
  const headerDotColor = toneColorMap[vm.headerTone];

  const handleDismissIssues = () => {
    if (vm.dismissibleIssueKeys.length === 0 || !parentAgentId) return;
    if (isWebEnv) {
      const prev = readDockUiState(parentAgentId);
      const merged = Array.from(new Set([...prev.dismissedIssueKeys, ...vm.dismissibleIssueKeys]));
      writeDockUiState(parentAgentId, {
        ...prev,
        dismissedIssueKeys: merged,
        updatedAt: Date.now(),
      });
    } else {
      for (const key of vm.dismissibleIssueKeys) {
        dismissDeviceIssueKey(hostId, parentAgentId, key);
      }
    }
    setVersion((v) => v + 1);
  };

  const handleToggleBlocked = () => {
    updateBlockedExpanded(hostId, parentAgentId, !vm.isBlockedExpanded, props.layout);
    setVersion((v) => v + 1);
  };

  const handleOpenSubagent = (child: SubagentSnapshotLike) => {
    if (typeof openScreen !== "function") {
      toast.error("当前宿主暂不支持子会话跳转");
      return;
    }
    openScreen({
      screenId: SUBAGENT_OPEN_SCREEN_ID,
      params: buildSubagentOpenParams({
        agentId: child.id,
        parentAgentId,
        serverId: hostId,
        parentServerId: hostId,
        workspaceId: child.workspaceId ?? props.workspaceId,
      }),
    });
    props.close();
  };

  const renderSubagentRow = (row: NativeSubagentRowViewModel) => {
    const rowDotColor =
      row.tone === "error" ? danger : row.tone === "attention" ? warning : row.tone === "running" ? accent : success;
    const subSteerUnknown = row.subSteerLock?.status === "locked_unknown";

    return (
      <View
        key={row.child.id}
        style={{
          borderWidth: 1,
          borderColor: row.subHasHighAlert ? danger : row.subHasAlert ? warning : border,
          borderRadius: 10,
          padding: 10,
          marginBottom: 8,
          backgroundColor: bg,
          gap: 6,
        }}
      >
        <Pressable
          testID={`sd-sheet-subagent-row-${row.child.id}`}
          accessibilityRole="button"
          accessibilityLabel={`打开子 Agent ${row.title}，当前状态 ${row.statusText}`}
          onPress={() => handleOpenSubagent(row.child)}
          style={{ minHeight: MIN_HIT_TARGET_SIZE, justifyContent: "center", gap: 4 }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: rowDotColor }} />
              <Text numberOfLines={1} style={{ color: fg, fontSize: 13, fontWeight: "600", flexShrink: 1 }}>
                {row.title}
              </Text>
              {row.subHasAlert ? (
                <Text
                  numberOfLines={1}
                  style={{ color: row.subHasHighAlert ? danger : warning, fontSize: 11, fontWeight: "600" }}
                >
                  {row.subAlertText}
                </Text>
              ) : null}
            </View>
            <Text style={{ color: rowDotColor, fontSize: 11, fontWeight: "600" }}>{row.statusText}</Text>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text numberOfLines={1} style={{ color: muted, fontSize: 11 }}>
              {[
                row.compactModelText,
                row.thinkingOption,
                row.subSummaryRunningInline ? "· 摘要中" : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
            {row.tokenParts.length > 0 ? (
              <Text numberOfLines={1} style={{ color: muted, fontSize: 11 }}>
                {row.tokenParts.join(" · ")}
              </Text>
            ) : null}
          </View>

          {row.subSummaryText ? (
            <Text
              numberOfLines={2}
              style={{ color: row.normalizedSubBlocked ? danger : muted, fontSize: 12 }}
            >
              {row.subSummaryText}
            </Text>
          ) : null}
        </Pressable>

        {(row.canSteerSubagent || subSteerUnknown || row.canArchiveChild) ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 8 }}>
            {subSteerUnknown ? (
              <Pressable
                testID={`sd-sheet-refresh-steer-btn-${row.child.id}`}
                accessibilityRole="button"
                accessibilityLabel={`刷新核对子 Agent ${row.title} 纠偏状态`}
                onPress={() => void onRefreshSteerStatus?.(row.child.id)}
                style={{
                  minWidth: MIN_HIT_TARGET_SIZE,
                  minHeight: MIN_HIT_TARGET_SIZE,
                  paddingHorizontal: 10,
                  borderRadius: 6,
                  backgroundColor: controlBg,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: warning, fontSize: 12, fontWeight: "600" }}>刷新核对</Text>
              </Pressable>
            ) : row.canSteerSubagent ? (
              <Pressable
                testID={`sd-sheet-steer-subagent-btn-${row.child.id}`}
                accessibilityRole="button"
                accessibilityLabel={`向子 Agent ${row.title} 发送纠偏指令`}
                accessibilityState={{ disabled: !hostConnected || row.subSteerLocked || row.subSteerPending }}
                disabled={!hostConnected || row.subSteerLocked || row.subSteerPending}
                onPress={() => {
                  if (!hostConnected || row.subSteerLocked || row.subSteerPending) return;
                  void onSteerSubagent?.(row.child, row.subTopIssueKey);
                }}
                style={{
                  minWidth: MIN_HIT_TARGET_SIZE,
                  minHeight: MIN_HIT_TARGET_SIZE,
                  paddingHorizontal: 10,
                  borderRadius: 6,
                  backgroundColor: controlBg,
                  opacity: !hostConnected || row.subSteerLocked || row.subSteerPending ? 0.45 : 1,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: fg, fontSize: 12, fontWeight: "600" }}>
                  {row.subSteerPending ? "纠偏中..." : "纠偏"}
                </Text>
              </Pressable>
            ) : null}

            {row.canArchiveChild ? (
              <Pressable
                testID={`sd-sheet-archive-subagent-btn-${row.child.id}`}
                accessibilityRole="button"
                accessibilityLabel={`归档子 Agent ${row.title}`}
                accessibilityState={{ disabled: !hostConnected || row.isArchiving }}
                disabled={!hostConnected || row.isArchiving}
                onPress={() => {
                  if (!hostConnected || row.isArchiving) return;
                  void onArchiveSubagent?.(row.child);
                }}
                style={{
                  minWidth: MIN_HIT_TARGET_SIZE,
                  minHeight: MIN_HIT_TARGET_SIZE,
                  paddingHorizontal: 10,
                  borderRadius: 6,
                  backgroundColor: controlBg,
                  opacity: !hostConnected || row.isArchiving ? 0.45 : 1,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: muted, fontSize: 12, fontWeight: "600" }}>
                  {row.isArchiving ? "归档中" : "归档"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  const mainSteerUnknown = vm.mainSteerLock?.status === "locked_unknown";

  return (
    <View
      testID="sd-native-sheet"
      {...(isWebEnv
        ? {
            role: "dialog",
            "aria-modal": true,
            "aria-label": "会话监控面板",
          }
        : {
            accessible: false,
            accessibilityLabel: "会话监控面板",
          })}
      style={{
        backgroundColor: bg,
        padding: 12,
        gap: 10,
        maxWidth: isMobileOrCompact(props.layout) ? 460 : 520,
      }}
    >
      <DeviceUiStoreSync />
      {/* S1-A 顶栏（<=10 项） */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, flexWrap: "wrap" }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: headerDotColor }} />
          <Text accessibilityRole="header" style={{ color: fg, fontSize: 14, fontWeight: "700" }}>
            {vm.headerTitle}
          </Text>
          <Text style={{ color: muted, fontSize: 12 }}>{vm.countBadgeText}</Text>
          {vm.mainMetrics?.elapsedSummaryText ? (
            <Text style={{ color: muted, fontSize: 11 }}>{vm.mainMetrics.elapsedSummaryText}</Text>
          ) : null}
          {vm.mainMetrics?.tokenText ? (
            <Text style={{ color: muted, fontSize: 11 }}>{vm.mainMetrics.tokenText}</Text>
          ) : null}
          {vm.totalHighIssuesCount > 0 ? (
            <Text style={{ color: danger, fontSize: 11, fontWeight: "700" }}>
              {vm.totalHighIssuesCount} 告警
            </Text>
          ) : null}
          {vm.autoSteerText ? (
            <Text style={{ color: accent, fontSize: 11, fontWeight: "600" }}>{vm.autoSteerText}</Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {mainSteerUnknown ? (
            <Pressable
              testID="sd-sheet-refresh-steer-btn"
              accessibilityRole="button"
              accessibilityLabel="刷新核对主会话纠偏状态"
              onPress={() => void onRefreshSteerStatus?.(parentAgentId)}
              style={{
                minWidth: MIN_HIT_TARGET_SIZE,
                minHeight: MIN_HIT_TARGET_SIZE,
                paddingHorizontal: 8,
                borderRadius: 6,
                backgroundColor: controlBg,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: warning, fontSize: 12, fontWeight: "600" }}>刷新核对</Text>
            </Pressable>
          ) : vm.canMainSteer ? (
            <Pressable
              testID="sd-sheet-main-steer-btn"
              accessibilityRole="button"
              accessibilityLabel="发送主会话手动纠偏指令"
              accessibilityState={{ disabled: !hostConnected || vm.mainSteerLocked || vm.mainSteerPending }}
              disabled={!hostConnected || vm.mainSteerLocked || vm.mainSteerPending}
              onPress={() => {
                if (!hostConnected || vm.mainSteerLocked || vm.mainSteerPending) return;
                void onSteer?.(vm.topIssueKey);
              }}
              style={{
                minWidth: MIN_HIT_TARGET_SIZE,
                minHeight: MIN_HIT_TARGET_SIZE,
                paddingHorizontal: 8,
                borderRadius: 6,
                backgroundColor: controlBg,
                opacity: !hostConnected || vm.mainSteerLocked || vm.mainSteerPending ? 0.45 : 1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: fg, fontSize: 12, fontWeight: "600" }}>
                {vm.mainSteerPending ? "纠偏中..." : "纠偏"}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            testID="sd-sheet-refresh-summary-btn"
            accessibilityRole="button"
            accessibilityLabel="刷新会话摘要"
            accessibilityState={{ disabled: !hostConnected || vm.summaryBusy }}
            disabled={!hostConnected || vm.summaryBusy}
            onPress={() => {
              if (!hostConnected || vm.summaryBusy) return;
              void onRefreshSummary?.();
            }}
            style={{
              minWidth: MIN_HIT_TARGET_SIZE,
              minHeight: MIN_HIT_TARGET_SIZE,
              paddingHorizontal: 8,
              borderRadius: 6,
              backgroundColor: controlBg,
              opacity: !hostConnected || vm.summaryBusy ? 0.45 : 1,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: fg, fontSize: 12 }}>{vm.summaryBusy ? "摘要中..." : "刷新"}</Text>
          </Pressable>

          <Pressable
            ref={(node: unknown) => {
              closeBtnRef.current = node as WebFocusNodeLike | null;
            }}
            testID="sd-sheet-close-btn"
            accessibilityRole="button"
            accessibilityLabel="关闭会话监控面板"
            onPress={props.close}
            style={{
              minWidth: MIN_HIT_TARGET_SIZE,
              minHeight: MIN_HIT_TARGET_SIZE,
              borderRadius: 6,
              backgroundColor: controlBg,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="X" size={16} color={fg} />
          </Pressable>
        </View>
      </View>

      {/* Host 失联与 Steer 未知锁存状态提示 */}
      {!hostConnected ? (
        <View style={{ padding: 8, borderRadius: 8, borderWidth: 1, borderColor: warning }}>
          <Text style={{ color: warning, fontSize: 12 }}>
            Host 已失联，写操作已禁用（仅保留只读查看与刷新核对）
          </Text>
        </View>
      ) : null}

      {mainSteerUnknown ? (
        <View style={{ padding: 8, borderRadius: 8, borderWidth: 1, borderColor: warning }}>
          <Text style={{ color: warning, fontSize: 12 }}>
            {vm.mainSteerLock?.message ?? "操作结果待确认，请先刷新核对状态"}
          </Text>
        </View>
      ) : null}

      {/* S1-A 主 HUD（<=6 项） */}
      <View style={{ gap: 6, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: border }}>
        {vm.statusLineText ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text style={{ color: warning, fontSize: 12, flex: 1 }}>{vm.statusLineText}</Text>
            {vm.dismissibleIssueKeys.length > 0 ? (
              <Pressable
                testID="sd-sheet-dismiss-issues-btn"
                accessibilityRole="button"
                accessibilityLabel="忽略当前规则告警"
                onPress={handleDismissIssues}
                style={{
                  minWidth: MIN_HIT_TARGET_SIZE,
                  minHeight: MIN_HIT_TARGET_SIZE,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  backgroundColor: controlBg,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: muted, fontSize: 11 }}>忽略</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {vm.subAlertSummaryText ? (
          <Text style={{ color: warning, fontSize: 12 }}>{vm.subAlertSummaryText}</Text>
        ) : null}

        {vm.goalText ? (
          <Text style={{ color: fg, fontSize: 12 }}>目标: {vm.goalText}</Text>
        ) : null}

        {vm.progressText ? (
          <Text style={{ color: muted, fontSize: 12 }}>进度: {vm.progressText}</Text>
        ) : null}

        {vm.findingsText ? (
          <Text style={{ color: muted, fontSize: 12 }}>⚖ AI 复核: {vm.findingsText}</Text>
        ) : null}

        {vm.normalizedMainBlocked ? (
          <View style={{ gap: 4 }}>
            <Text numberOfLines={vm.isBlockedExpanded ? undefined : 2} style={{ color: danger, fontSize: 12 }}>
              ⛔ {vm.normalizedMainBlocked}
            </Text>
            {vm.blockedExpandable ? (
              <Pressable
                testID="sd-sheet-blocked-toggle-btn"
                accessibilityRole="button"
                accessibilityLabel={vm.isBlockedExpanded ? "收起阻塞详情" : "展开阻塞详情"}
                onPress={handleToggleBlocked}
                style={{
                  alignSelf: "flex-start",
                  minWidth: MIN_HIT_TARGET_SIZE,
                  minHeight: MIN_HIT_TARGET_SIZE,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  backgroundColor: controlBg,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: fg, fontSize: 11 }}>{vm.isBlockedExpanded ? "收起" : "展开"}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {vm.feedbackErrorText ? (
          <Text style={{ color: danger, fontSize: 12 }}>{vm.feedbackErrorText}</Text>
        ) : null}

        {vm.hudItemsCount === 0 && !vm.feedbackErrorText ? (
          <Text style={{ color: muted, fontSize: 12 }}>
            {vm.degraded ? "状态监控暂不可用" : "主会话运行平稳，暂无异常告警"}
          </Text>
        ) : null}
      </View>

      {/* S1-A 排序子列表（<=12 项/行，>3 项启用 ScrollView） */}
      {vm.subagentList.length === 0 ? (
        <View style={{ paddingVertical: 10, alignItems: "center" }}>
          <Text style={{ color: muted, fontSize: 12 }}>{vm.emptySubagentsText}</Text>
        </View>
      ) : vm.useScrollView ? (
        <View style={{ gap: 6 }}>
          <ScrollView style={{ maxHeight: 260 }} showsVerticalScrollIndicator={true}>
            {vm.subagentList.map(renderSubagentRow)}
          </ScrollView>
          {vm.scrollHintText ? (
            <Text style={{ color: muted, fontSize: 11, textAlign: "center" }}>{vm.scrollHintText}</Text>
          ) : null}
        </View>
      ) : (
        <View>{vm.subagentList.map(renderSubagentRow)}</View>
      )}
    </View>
  );
}
