import type { ChildActivity } from "./personal-assistant-model";
import { formatAssistantRelativeTime, resolveOpenTargetUrl } from "../../shared/sidebar-task-flow";
import type { AssistantSummaryResultOutput } from "../../shared/rpc";
import type {
  OpenTarget,
  SourceAvailabilityStatus,
  SourceDutyStatus,
} from "../../shared/source-adapter-v1";
import type {
  SourceDiagnostic,
  SummaryItem,
  YuguangReadOnlySummary,
} from "../../shared/yuguang-readonly-summary-v1";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View, type ViewStyle } from "react-native";
import { assistantRows, preferences, type RowPreferences } from "./assistant-rows";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { withHexAlpha, type AtriumPalette } from "./atrium-primitives";
import type {
  AssistantSessionSummary,
  PersonalAssistantResolvedState,
} from "./personal-assistant-model";
import { toHostScopedKey, type AgentLike } from "./sidebar-model";

interface WebKeyboardEventLike {
  readonly key?: string;
  readonly code?: string;
  readonly repeat?: boolean;
  readonly altKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly target?: unknown;
  readonly currentTarget?: unknown;
  readonly preventDefault?: () => void;
  readonly stopPropagation?: () => void;
}

interface PressEventLike {
  readonly currentTarget?: unknown;
  readonly stopPropagation?: () => void;
}

export interface PersonalAssistantSectionProps<A extends AgentLike = AgentLike> {
  readonly state: PersonalAssistantResolvedState<A>;
  readonly viewMode?: string;
  readonly activeAgentKey: string | null;
  readonly openingAssistantSession: boolean;
  readonly canCreateAssistantSession: boolean;
  readonly actionError?: string | null;
  readonly onDismissActionError?: () => void;
  readonly mobileOrCompact?: boolean;
  readonly palette: AtriumPalette;
  readonly onOpenSession: (agent: A) => void;
  readonly sessions?: readonly AssistantSessionSummary<A>[];
  readonly assistantSummary?: AssistantSummaryResultOutput | null;
  readonly onOpenAssistantTarget?: (openTarget: OpenTarget, summaryHostId?: string) => void;
  readonly onNewAssistantSession: (intent?: "weekly_report" | "quick_ask") => void;
  readonly onBindPrimarySession: (agent: A) => void;
  readonly onClearInvalidBinding: () => void;
  readonly onOpenAgentActionMenu?: (agent: A, event?: PressEventLike) => void;
  readonly renderBotsSection: (onNavigate:()=>void) => ReactNode;
}

/**
 * 格式化助理会话管理列表中每条会话的上下文关联摘要（仅展示安全名称与任务数，绝不暴露私有绝对路径）。
 */
function formatAssistantSessionContext<A extends AgentLike>(
  item: AssistantSessionSummary<A>,
): string | null {
  const parts: string[] = [];
  const time = formatAssistantRelativeTime(item.agent.lastActivityAt ?? item.agent.createdAt);
  if (item.workspaceLabel) parts.push(item.workspaceLabel);
  if (item.trackedTaskCount > 0) parts.push(`${item.trackedTaskCount} 个关联任务`);
  if (item.isHistory) parts.push("点击恢复上下文");
  if (time) parts.push(time);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export type PersonalAssistantCardMode =
  | "not_installed"
  | "ready_with_todos"
  | "trustworthy_zero"
  | "degraded";

export interface PersonalAssistantCardViewModel {
  readonly mode: PersonalAssistantCardMode;
  readonly showDuty: boolean;
  readonly dutyText: string | null;
  readonly dutyTone: "listening" | "warning" | "muted";
  readonly showInboxButton: boolean;
  readonly inboxLabel: string | null;
  readonly inboxTone: "todo" | "zero_ok" | "warning";
  readonly isDegraded: boolean;
  readonly degradedReasons: readonly string[];
  readonly summary: YuguangReadOnlySummary | null;
}

function resolveDutyLabelAndTone(
  duty: SourceDutyStatus | undefined,
  fallbackText: string,
  fallbackTone: "listening" | "warning" | "muted",
): { readonly text: string; readonly tone: "listening" | "warning" | "muted" } {
  if (!duty) return { text: fallbackText, tone: fallbackTone };
  switch (duty.state) {
    case "listening":
      return { text: "值守中", tone: "listening" };
    case "idle":
      return { text: "未值守", tone: "muted" };
    case "stale":
      return { text: "待刷新", tone: "warning" };
    case "unknown":
    default:
      return { text: fallbackText, tone: fallbackTone };
  }
}

function collectDegradedReasons(
  result: AssistantSummaryResultOutput,
): readonly string[] {
  const list: string[] = [];
  const pushUnique = (raw?: string | null) => {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed && !list.includes(trimmed)) {
      list.push(trimmed);
    }
  };
  pushUnique(result.reason);
  if (result.summary) {
    for (const reason of result.summary.degradedReasons) {
      pushUnique(reason);
    }
    if (list.length === 0 && result.summary.availability !== "ready" && result.summary.availability !== "empty") {
      pushUnique(result.summary.availability);
    }
  } else if (list.length === 0) {
    pushUnique(result.installState);
  }
  return list;
}

/**
 * 将余光 v1.1 `AssistantSummaryResultOutput` 与侧栏实宽收敛为个人助理卡片 5 态视图模型：
 * - 态 D (`not_installed`)：无感降级，隐藏值守点与待办胶囊，保留原生能力；
 * - 态 A (`ready_with_todos`)：`待我处理 N`（宽）/ `待办 N`（窄）；
 * - 态 B (`trustworthy_zero`)：仅 `trustworthyZero === true` 且零降级时显示绿色「无待办」；
 * - 态 C (`degraded`)：任意异常/过期/未授权/不可信 0 均显示琥珀色「待刷新 / 待核对」，绝不冒充 0。
 */
export function resolvePersonalAssistantCardViewModel(
  assistantSummary: AssistantSummaryResultOutput | null | undefined,
  width: number,
): PersonalAssistantCardViewModel {
  if (
    !assistantSummary ||
    assistantSummary.installState === "not_installed" ||
    assistantSummary.summary?.availability === "not_installed"
  ) {
    return {
      mode: "not_installed",
      showDuty: false,
      dutyText: null,
      dutyTone: "muted",
      showInboxButton: false,
      inboxLabel: null,
      inboxTone: "zero_ok",
      isDegraded: false,
      degradedReasons: [],
      summary: null,
    };
  }

  const isWide = width >= 315;
  const summary = assistantSummary.summary;
  const reasons = collectDegradedReasons(assistantSummary);
  const hasDegradedReasons = reasons.length > 0;

  if (
    assistantSummary.installState === "ready" &&
    summary &&
    summary.availability === "ready" &&
    summary.counts.todoTotal > 0 &&
    !hasDegradedReasons
  ) {
    const dutyResolved = resolveDutyLabelAndTone(summary.duty, "值守中", "listening");
    const total = summary.counts.todoTotal;
    return {
      mode: "ready_with_todos",
      showDuty: true,
      dutyText: dutyResolved.text,
      dutyTone: dutyResolved.tone,
      showInboxButton: true,
      inboxLabel: isWide ? `待我处理 ${total}` : `待办 ${total}`,
      inboxTone: "todo",
      isDegraded: false,
      degradedReasons: [],
      summary,
    };
  }

  if (
    assistantSummary.installState === "ready" &&
    summary &&
    (summary.availability === "empty" || summary.availability === "ready") &&
    summary.trustworthyZero === true &&
    summary.counts.todoTotal === 0 &&
    !hasDegradedReasons
  ) {
    const dutyResolved = resolveDutyLabelAndTone(summary.duty, "值守中", "listening");
    return {
      mode: "trustworthy_zero",
      showDuty: true,
      dutyText: dutyResolved.text,
      dutyTone: dutyResolved.tone,
      showInboxButton: true,
      inboxLabel: "无待办",
      inboxTone: "zero_ok",
      isDegraded: false,
      degradedReasons: [],
      summary,
    };
  }

  const degradedFallbackDuty =
    assistantSummary.installState === "version_mismatch" ||
    summary?.availability === "version_mismatch"
      ? "版本不兼容"
      : "待刷新";
  const dutyResolved = resolveDutyLabelAndTone(
    summary?.duty,
    degradedFallbackDuty,
    "warning",
  );
  const knownTodoTotal = summary?.counts.todoTotal ?? 0;
  return {
    mode: "degraded",
    showDuty: true,
    dutyText: dutyResolved.tone === "listening" ? degradedFallbackDuty : dutyResolved.text,
    dutyTone: "warning",
    showInboxButton: true,
    inboxLabel: knownTodoTotal > 0 && isWide ? `待核对 · ${knownTodoTotal}` : "待核对",
    inboxTone: "warning",
    isDegraded: true,
    degradedReasons: reasons.length > 0 ? reasons : ["来源状态待核对"],
    summary: summary ?? null,
  };
}

function formatSourceStatusLabel(source: SourceDiagnostic): string {
  if (source.duty?.state === "listening" && !source.stale && source.status === "ready") {
    return "值守中";
  }
  const map: Readonly<Record<SourceAvailabilityStatus, string>> = {
    ready: source.stale ? "已过期" : "正常",
    empty: "无待办",
    unauthorized: "未授权",
    unavailable: "不可用",
    stale: "已过期",
    version_mismatch: "版本不兼容",
    not_installed: "未安装",
  };
  return map[source.status] ?? source.status;
}

function formatShortLocalTime(at?: string | null): string | null {
  if (!at || !Number.isFinite(Date.parse(at))) return null;
  return new Date(Date.parse(at) + 8 * 3600000).toISOString().slice(11, 16);
}

function isNavigableOpenTarget(
  openTarget: OpenTarget | undefined,
  hostId: string | null | undefined,
): openTarget is OpenTarget {
  return resolveOpenTargetUrl(openTarget, hostId) !== null;
}

/**
 * 侧栏筛选栏上方的单层「个人助理」卡片 + 默认收起的独立会话管理抽屉：
 * - 单层卡片与已定稿视觉一致，不渲染中间 Hermes / 置顶行；
 * - 主区域点击直达已绑定常驻 Hermes ACP 会话（反复点击不新建），未绑定/失效/多候选则展开管理面板引导选择，绝不误跳转；
 * - 右侧箭头按钮独立展开/收起会话管理（支持键盘 Enter/Space/Escape、明确 hover/a11y 提示、stopPropagation 防冒泡），
 *   展开后同时承载个人助理多会话管理与原有 `BotsUnifiedSection` 完整能力。
 */
// 根聊天不计入子任务；只把归属明确、仍需确认的根加入展示。
function indicators(children: readonly ChildActivity[] = [], roots: readonly AssistantSessionSummary[]) {
  const items = new Map(children.map(item => [item.key, item]));
  for (const row of roots) {
    // 模型已按活跃副本核验待确认；isHistory 仅决定原会话的操作语义。
    if (row.isPendingConfirm) {
      items.set(row.key, { key: row.key, name: row.agent.title?.trim() || "助理会话", pending: true });
    }
  }
  return [...items.values()];
}

function ChildIndicators({items,overview=false}:{items:readonly ChildActivity[];overview?:boolean}) {
  const web=Platform.OS==="web";
  const reduced=!web || (globalThis as any).matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  return <View style={{flexDirection:"row",gap:4,alignItems:"center"}}>
    {[false,true].map(pending=>{
      const count=items.filter(i=>i.pending===pending).length;
      if(!count)return null;
      const color=pending?"#B7660C":"#1274DF";
      const display=count>99?"99+":String(count);
      const diameter=display.length>1?22:17;
      return <View key={String(pending)} style={{flexDirection:"row",alignItems:"center",gap:2}}
        testID={"child-"+(pending?"pending":"running")} accessibilityLabel={count+(pending?" 个待确认":" 个子任务运行中")}>
        {pending||overview?<Text style={{fontSize:14,color}}>{pending?"⏸":"⑂"}</Text>:
          <View pointerEvents="none" testID="child-ring"
            ref={(node:any)=>{
              if(!node || reduced || !node.animate || node.getAnimations?.().length)return;
              node.animate([{transform:"rotate(0deg)"},{transform:"rotate(360deg)"}],{duration:1100,iterations:Infinity});
            }}
            style={{position:"absolute",width:diameter,height:diameter,borderRadius:diameter/2,
              borderWidth:1.7,borderColor:color,borderTopColor:"#AECEF3"}}/>}
        <Text style={{minWidth:pending||overview?8:diameter,textAlign:"center",color,fontSize:display.length>2?9:11,fontWeight:"600"}}>{display}</Text>
      </View>;
    })}
  </View>;
}

export function PersonalAssistantSection<A extends AgentLike = AgentLike>({
  state,
  sessions = state.allAssistantSessions,
  assistantSummary = null,
  onOpenAssistantTarget,
  activeAgentKey,
  viewMode,
  openingAssistantSession,
  canCreateAssistantSession,
  actionError = null,
  onDismissActionError,
  mobileOrCompact = false,
  palette,
  onOpenSession,
  onNewAssistantSession,
  onBindPrimarySession,
  onClearInvalidBinding,
  onOpenAgentActionMenu,
  renderBotsSection,
}: PersonalAssistantSectionProps<A>) {
  // 初始展开，只有主动选择才覆盖默认值。
  const [width,setWidth]=useState(0);
  const store=preferences(state.targetHostId);
  const [settings,setSettings]=useState(()=>store.read());
  const managementExpanded=settings.expanded;
  const [volatile,setVolatile]=useState(false);
  function save(expanded:boolean,rows:RowPreferences){
    setSettings({expanded,rows});
    setVolatile(!store.save(expanded,rows));
  }
  const setManagementExpanded=(value:boolean|((prev:boolean)=>boolean))=>
    save(typeof value==="boolean"?value:value(managementExpanded),settings.rows);
  const [panel,setPanel]=useState<"list"|"more"|"tasks"|null>(null);
  const [showLegacy,setShowLegacy]=useState(false);
  const [archived,setArchived]=useState(false);
  const [query,setQuery]=useState("");
  const [menuKey,setMenuKey]=useState<string|null>(null);
  const [name,setName]=useState("");
  const origin=useRef<{focus?():void}|null>(null);
  const open=(which:typeof panel,e?:PressEventLike)=>{
    origin.current=e?.currentTarget as typeof origin.current;
    setPanel(which);setQuery("");setArchived(false);setMenuKey(null);setShowLegacy(false);
  };
  const close=()=>{setPanel(null);origin.current?.focus?.();};
  const rows=assistantRows(sessions,activeAgentKey,settings.rows);
  const title=(row:AssistantSessionSummary<A>)=>settings.rows[row.key]?.name||row.agent.title?.trim()||"未命名助理会话";
  const edit=(key:string,delta:RowPreferences[string])=>{
    save(managementExpanded,{...settings.rows,[key]:{...settings.rows[key],...delta}});
    setMenuKey(null);
  };
  const [cardHovered, setCardHovered] = useState(false);
  const [toggleHovered, setToggleHovered] = useState(false);
  // QA T3 防重入守卫：在 Web 端 React Native Web Pressable 上，onKeyDown/onKeyUp 处理 Enter/Space 后
  // 宿主 Pressable 可能再派发一次 onPress 造成双击回弹；记录短窗口一次性抑制。
  // 同时 Paseo 0.22.4 宿主在 window 捕获阶段注册了全局 Space 快捷键（voice-mute-toggle）并执行
  // preventDefault + stopImmediatePropagation，导致按键仅在 keyup 到达焦点按钮；通过
  // spaceHandledOnKeyDownRef 区分「keydown 已处理」与「keydown 被宿主吞掉仅剩 keyup」，防双触发。
  const suppressNextTogglePressAtRef = useRef<number>(0);
  const suppressNextMainPressAtRef = useRef<number>(0);
  const toggleSpaceHandledOnKeyDownRef = useRef<number>(0);
  const mainSpaceHandledOnKeyDownRef = useRef<number>(0);

  const primaryAgent = state.primarySession;
  const primaryScopedKey = primaryAgent
    ? toHostScopedKey(primaryAgent.hostId, primaryAgent.id)
    : null;
  const isPrimaryActive = Boolean(primaryScopedKey && activeAgentKey === primaryScopedKey);

  const greenInk = palette.dark ? palette.success : "#1B7A43";
  const warningInk = palette.dark ? palette.warning : "#B7660C";
  const cardBgBase = withHexAlpha(palette.success, palette.dark ? 0.14 : 0.11);
  const cardBgDegraded = withHexAlpha(palette.warning, palette.dark ? 0.16 : 0.1);
  const cardBgHover = withHexAlpha(palette.success, palette.dark ? 0.2 : 0.15);
  const cardBgPressed = withHexAlpha(palette.success, palette.dark ? 0.24 : 0.19);
  const cardBorderColor = isPrimaryActive
    ? withHexAlpha(palette.success, palette.dark ? 0.55 : 0.45)
    : withHexAlpha(palette.success, palette.dark ? 0.22 : 0.14);
  const cardBorderDegraded = withHexAlpha(palette.warning, palette.dark ? 0.5 : 0.35);
  const iconBoxBg = withHexAlpha(palette.success, palette.dark ? 0.24 : 0.2);

  const handlePressMainArea = () => {
    if (suppressNextMainPressAtRef.current > 0 && Date.now() - suppressNextMainPressAtRef.current < 350) {
      suppressNextMainPressAtRef.current = 0;
      return;
    }
    suppressNextMainPressAtRef.current = 0;
    if (state.status === "bound" && primaryAgent) {
      onOpenSession(primaryAgent);
      return;
    }
    // 未绑定 / 绑定失效 / 多候选歧义：绝不误跳转至任意会话，展开管理面板引导显式处理
    setManagementExpanded(true);open("list");
  };

  const handleToggleManagement = (event?: PressEventLike) => {
    event?.stopPropagation?.();
    if (suppressNextTogglePressAtRef.current > 0 && Date.now() - suppressNextTogglePressAtRef.current < 350) {
      suppressNextTogglePressAtRef.current = 0;
      return;
    }
    suppressNextTogglePressAtRef.current = 0;
    setManagementExpanded((prev) => !prev);
  };

  const isSpaceKey = (event: WebKeyboardEventLike): boolean =>
    event.key === " " || event.key === "Spacebar" || event.code === "Space";

  const hasModifierKey = (event: WebKeyboardEventLike): boolean =>
    Boolean(event.altKey || event.ctrlKey || event.metaKey);

  const isTargetWithinCurrent = (event: WebKeyboardEventLike): boolean => {
    if (!event.target || !event.currentTarget) return true;
    if (event.target === event.currentTarget) return true;
    const container = event.currentTarget as { contains?: (node: unknown) => boolean };
    return typeof container.contains === "function" ? container.contains(event.target) : true;
  };

  const handleMainKeyDown = (event: WebKeyboardEventLike) => {
    if (hasModifierKey(event) || event.repeat) return;
    if (event.key === "Enter" || isSpaceKey(event)) {
      event.preventDefault?.();
      event.stopPropagation?.();
      if (isSpaceKey(event)) {
        mainSpaceHandledOnKeyDownRef.current = Date.now();
      }
      suppressNextMainPressAtRef.current = 0;
      handlePressMainArea();
      suppressNextMainPressAtRef.current = Date.now();
    }
  };

  const handleMainKeyUp = (event: WebKeyboardEventLike) => {
    if (hasModifierKey(event) || !isSpaceKey(event)) return;
    if (
      mainSpaceHandledOnKeyDownRef.current > 0 &&
      Date.now() - mainSpaceHandledOnKeyDownRef.current < 1500
    ) {
      mainSpaceHandledOnKeyDownRef.current = 0;
      return;
    }
    mainSpaceHandledOnKeyDownRef.current = 0;
    if (!isTargetWithinCurrent(event)) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    suppressNextMainPressAtRef.current = 0;
    handlePressMainArea();
    suppressNextMainPressAtRef.current = Date.now();
  };

  const handleToggleKeyDown = (event: WebKeyboardEventLike) => {
    if (hasModifierKey(event) || event.repeat) return;
    if (event.key === "Enter" || isSpaceKey(event)) {
      event.preventDefault?.();
      event.stopPropagation?.();
      if (isSpaceKey(event)) {
        toggleSpaceHandledOnKeyDownRef.current = Date.now();
      }
      suppressNextTogglePressAtRef.current = Date.now();
      setManagementExpanded((prev) => !prev);
      return;
    }
    if (event.key === "Escape" && managementExpanded) {
      event.preventDefault?.();
      event.stopPropagation?.();
      setManagementExpanded(false);
    }
  };

  const handleToggleKeyUp = (event: WebKeyboardEventLike) => {
    if (hasModifierKey(event) || !isSpaceKey(event)) return;
    if (
      toggleSpaceHandledOnKeyDownRef.current > 0 &&
      Date.now() - toggleSpaceHandledOnKeyDownRef.current < 1500
    ) {
      toggleSpaceHandledOnKeyDownRef.current = 0;
      return;
    }
    toggleSpaceHandledOnKeyDownRef.current = 0;
    if (!isTargetWithinCurrent(event)) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    suppressNextTogglePressAtRef.current = Date.now();
    setManagementExpanded((prev) => !prev);
  };

  const toggleTooltip = managementExpanded
    ? "收起助理会话管理（Enter / Space）"
    : "展开助理会话管理（Enter / Space）";

  const cardVm = resolvePersonalAssistantCardViewModel(assistantSummary, width);
  const summary = cardVm.summary;
  const summaryHostId = assistantSummary?.hostId;
  const effectiveSummaryHostId = summaryHostId ?? state.targetHostId ?? null;
  const sourceDisplayNameById = new Map(
    (summary?.sources ?? []).map((src) => [src.sourceId, src.displayName]),
  );
  // 只保存交互目标。数据更新时从当前行重算描述，避免残留旧任务或旧权限。
  const [hintKey, setHintKey] = useState<string | null>(null);
  const overview = indicators(state.childActivity, state.allAssistantSessions);
  useEffect(() => setHintKey(null), [viewMode, activeAgentKey, panel, managementExpanded, archived, query]);
  const describe=(items:readonly ChildActivity[]=[])=>items.map(i=>{
    const elapsed=i.startedAt?Date.now()-Date.parse(i.startedAt):-1;
    return i.name+" · "+(i.pending?"待确认":"运行中")+
      (!i.pending&&elapsed>=0?" · "+Math.floor(elapsed/60000)+" 分钟":"");
  }).join("，");
  const hintProps = (key: string) => {
    const show = () => setHintKey(key);
    const clear = () => setHintKey(current => current === key ? null : current);
    return { onFocus: show, onBlur: clear, onPointerEnter: show, onPointerLeave: clear };
  };
  const running = state.childActivity ? overview.filter(i => !i.pending).length : state.runningCount;
  const pendingChildren = state.childActivity ? overview.filter(i => i.pending).length : state.pendingConfirmCount;
  const overviewLabel=[running?running+" 个任务进行中":"",pendingChildren?pendingChildren+" 个待确认":""].filter(Boolean).join("，");
  const activity = state.status === "invalid_binding" ? ["已绑会话失效，请重新绑定"]
    : state.status === "ambiguous" ? ["请选择主会话"]
    : state.status === "unbound" ? ["未绑定常驻会话"]
    : [
        !state.childActivity && state.runningCount && `${state.runningCount} 个任务进行中`,
        !state.childActivity && state.pendingConfirmCount && `${state.pendingConfirmCount} 个待确认`,
        state.errorCount && `${state.errorCount} 个任务异常`,
      ].filter((item): item is string => typeof item === "string");

  const muted={color:palette.muted,fontSize:11};
  const ink={color:palette.foreground,fontSize:13};
  const line={flexDirection:"row",alignItems:"center",gap:6,minHeight:27} as const;
  const button=(id:string,label:string,act:(event:PressEventLike)=>void,a11yLabel?:string)=>(
    <Pressable key={id} testID={id} accessibilityRole="button" accessibilityLabel={a11yLabel ?? (id==="sidebar-assistant-inbox"?"待我处理":id==="sidebar-assistant-more"?"快捷操作":label)}
      onPress={act} style={({pressed})=>({padding:4,borderRadius:6,backgroundColor:pressed?palette.pressed:"transparent"})}>
      <Text style={{color:greenInk,fontSize:12}}>{label}</Text>
    </Pressable>
  );
  const renderRow=(row:AssistantSessionSummary<A>,full=false)=>{
    const id=row.agent.id;
    const active=row.key===activeAgentKey;
    const pref=settings.rows[row.key];
    const rowItems = indicators(row.childActivity, [row]);
    const tag=row.isPrimary?"主会话":active?"当前":pref?.pin?"置顶":formatAssistantRelativeTime(row.agent.lastActivityAt??row.agent.createdAt);
    return <View key={row.key} style={{backgroundColor:active?palette.selected:"transparent",borderRadius:6,paddingHorizontal:5}}>
      <View style={line}>
        <Pressable testID={`sidebar-assistant-${full?"catalog":"session"}-${id}`} accessibilityRole="button"
          {...hintProps(row.key)}
          accessibilityLabel={[title(row),describe(rowItems)].filter(Boolean).join("，")} style={[line,{flex:1,minWidth:0}]}
          onPress={()=>{if(full)close();onOpenSession(row.agent);}}>
          <Icon name={pref?.pin?"Sparkles":"MessageSquareText"} size={12} color={active?greenInk:palette.muted}/>
          <Text numberOfLines={1} style={[ink,{flex:1,color:active?greenInk:palette.foreground}]}>{title(row)}</Text>
          {rowItems.length?<ChildIndicators items={rowItems}/>:null}
          {row.isUnread?<Text accessibilityLabel="未读" style={{color:greenInk}}>●</Text>:null}
          <Text style={[muted,row.isPrimary||active?{color:greenInk}:null]}>{tag}</Text>
        </Pressable>
        {full?button("sidebar-assistant-menu-"+id,"⋯",()=>{setName(title(row));setMenuKey(menuKey===row.key?null:row.key);}):null}
      </View>
      {full&&menuKey===row.key?<View style={{gap:4}}>
        <Text style={muted}>{formatAssistantSessionContext(row)}</Text>
        <View style={line}>
          <TextInput testID={"rename-"+id} value={name} onChangeText={setName} maxLength={80} accessibilityLabel="本机名称" style={[ink,{flex:1,borderWidth:1,borderColor:palette.guide,padding:5}]}/>
          {button("save-"+id,"保存名称",()=>edit(row.key,{name:name.trim()}))}
        </View>
        <View style={[line,{flexWrap:"wrap"}]}>
          {!archived&&row.canBindAsPrimary?button("sidebar-assistant-bind-"+id,"设为主会话",e=>{e?.stopPropagation?.();setMenuKey(null);onBindPrimarySession(row.agent);}):null}
          {!archived?button("pin-"+id,pref?.pin?"取消置顶":"置顶",()=>edit(row.key,{pin:!pref?.pin})):null}
          {!row.isPrimary?button("archive-"+id,archived?"恢复":"归档",()=>edit(row.key,{archived:!archived})):null}
          {onOpenAgentActionMenu?button("host-"+id,"宿主操作",e=>{close();onOpenAgentActionMenu(row.agent,e);}):null}
        </View>
      </View>:null}
    </View>;
  };
  const shown=(archived?rows.archived:rows.live).filter(row=>
    [title(row),row.agent.title].some(v=>v?.toLowerCase().includes(query.trim().toLowerCase())));
  const hintRow = (panel === "list" ? shown : rows.top).find(row => row.key === hintKey);
  const hint = hintKey === "overview" && !panel ? describe(overview)
    : hintRow && (panel === "list" || (!panel && managementExpanded))
      ? describe(indicators(hintRow.childActivity, [hintRow])) : "";
  const hintBox = hint ? (
    <View pointerEvents="none" testID="child-hint"
      style={[{padding:7,borderRadius:6,backgroundColor:palette.foreground},
        !panel && {position:"absolute",top:59,left:12,right:12,zIndex:20}]}>
      <Text numberOfLines={4} style={{fontSize:11,lineHeight:14,color:palette.dark?"#20242A":"#fff"}}>{hint}</Text>
    </View>
  ) : null;

  const mainAccessibilityLabel =
    state.status === "bound"
      ? "个人助理，点击直达已绑定常驻主会话"
      : state.status === "invalid_binding"
        ? "个人助理，已绑定主会话已失效，点击展开重新绑定"
        : state.status === "ambiguous"
          ? `个人助理，发现 ${state.candidates.length} 个候选会话，点击展开选择主会话`
          : "个人助理，未绑定常驻会话，点击展开新建或管理会话";

  return (
    <View testID="sidebar-personal-assistant-section" style={styles.sectionBlock}>
      {/* 单层「个人助理」卡片：主体与右侧箭头兄弟并排，彻底避免嵌套 button 冒泡与键盘冲突 */}
      <View
        testID="sidebar-personal-assistant-card"
        accessibilityLabel={overviewLabel}
        onLayout={event=>setWidth(event.nativeEvent.layout.width)}
        style={[
          styles.cardShell,
          {
            backgroundColor: cardVm.isDegraded
              ? cardBgDegraded
              : cardHovered
                ? cardBgHover
                : cardBgBase,
            borderColor: cardVm.isDegraded ? cardBorderDegraded : cardBorderColor,
          },
        ]}
      >
        <Pressable
          testID="sidebar-personal-assistant-main"
          accessibilityRole="button"
          accessibilityLabel={[mainAccessibilityLabel, cardVm.dutyText, ...activity, overviewLabel, describe(overview), cardVm.inboxLabel].filter(Boolean).join("，")}
          accessibilityState={{ selected: isPrimaryActive }}
          {...(Platform.OS === "web"
            ? ({
                "aria-selected": isPrimaryActive,
                title:
                  state.status === "bound"
                    ? "点击直达个人助理常驻主会话并恢复上下文"
                    : "点击展开会话管理以绑定或新建个人助理会话",
                onKeyDown: handleMainKeyDown,
                onKeyUp: handleMainKeyUp,
              } as Record<string, unknown>)
            : undefined)}
          onPress={handlePressMainArea}
          onPressIn={() => {
            suppressNextMainPressAtRef.current = 0;
          }}
          {...hintProps("overview")}
          onPointerEnter={() => {setCardHovered(true);setHintKey("overview");}}
          onPointerLeave={() => {setCardHovered(false);setHintKey(null);}}
          style={({ pressed }) => [
            styles.cardMainPress,
            pressed ? { backgroundColor: cardBgPressed } : undefined,
          ]}
        >
          <View style={[styles.iconBadge, { backgroundColor: iconBoxBg }]}>
            <Icon name="Bot" size={20} color={greenInk} />
          </View>

          <View style={styles.textCol}>
            <Text
              numberOfLines={1}
              style={[styles.cardTitle, { color: palette.foreground }]}
            >
              个人助理
              {cardVm.showDuty && cardVm.dutyText ? (
                <Text
                  testID="sidebar-assistant-duty"
                  style={{
                    fontSize: 10,
                    fontWeight: "500",
                    color:
                      cardVm.dutyTone === "listening"
                        ? greenInk
                        : cardVm.dutyTone === "warning"
                          ? warningInk
                          : palette.muted,
                  }}
                >
                  {` ● ${cardVm.dutyText}`}
                </Text>
              ) : null}
            </Text>
            <View style={styles.statusItems}>
              {overview.length?<ChildIndicators items={overview} overview/>:null}
              {activity.map(item => (
                <Text key={item} style={[styles.statusText, { color: palette.muted }]}>{item}</Text>
              ))}
            </View>
          </View>
        </Pressable>

        {cardVm.showInboxButton && cardVm.inboxLabel ? (
          <Pressable
            testID="sidebar-assistant-inbox"
            accessibilityRole="button"
            accessibilityLabel={cardVm.inboxLabel}
            onPress={(e) => {
              e?.stopPropagation?.();
              open("tasks", e);
            }}
            style={({ pressed }) => [
              styles.inboxPillBtn,
              {
                borderColor:
                  cardVm.inboxTone === "warning"
                    ? cardBorderDegraded
                    : cardVm.inboxTone === "zero_ok"
                      ? withHexAlpha(palette.success, 0.28)
                      : withHexAlpha(palette.success, 0.34),
                backgroundColor: pressed
                  ? palette.pressed
                  : cardVm.inboxTone === "warning"
                    ? withHexAlpha(palette.warning, palette.dark ? 0.2 : 0.12)
                    : cardVm.inboxTone === "zero_ok"
                      ? withHexAlpha(palette.success, palette.dark ? 0.14 : 0.08)
                      : withHexAlpha(palette.success, palette.dark ? 0.22 : 0.12),
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={{
                color: cardVm.inboxTone === "warning" ? warningInk : greenInk,
                fontSize: 11.5,
                fontWeight: "600",
              }}
            >
              {cardVm.inboxLabel}
            </Text>
          </Pressable>
        ) : null}
        <Pressable testID="sidebar-assistant-new-session-btn" accessibilityRole="button" accessibilityLabel="新建个人助理会话"
          {...(Platform.OS==="web"?{title:"新建个人助理会话"}:{})}
          accessibilityHint="创建并打开新会话，保留原主会话"
          disabled={!canCreateAssistantSession||openingAssistantSession}
          onPress={e=>{e?.stopPropagation?.();onNewAssistantSession();}}
          style={{flexDirection:"row",alignItems:"center",minHeight:28,paddingHorizontal:4,borderRadius:6,
            borderWidth:1,borderColor:cardBorderColor,opacity:canCreateAssistantSession?1:0.45}}>
          <Icon name={openingAssistantSession?"RefreshCw":"Plus"} size={15} color={greenInk}/>
          {width>=315?<Text style={[ink,{fontSize:11,color:greenInk}]}>{openingAssistantSession?"创建中":"新建会话"}</Text>:null}
        </Pressable>
        {state.unreadCount > 0 && !managementExpanded ? (
          <View
            testID="sidebar-personal-assistant-unread-dot"
            accessibilityLabel={`个人助理有 ${state.unreadCount} 条未读回复`}
            style={[styles.unreadDot, { backgroundColor: palette.success }]}
          />
        ) : null}

        <Pressable
          testID="sidebar-personal-assistant-manage-toggle"
          accessibilityRole="button"
          accessibilityLabel={
            managementExpanded ? "收起助理会话管理" : "展开助理会话管理"
          }
          accessibilityHint="独立展开或收起会话管理面板，不跳转主会话"
          accessibilityState={{ expanded: managementExpanded }}
          hitSlop={mobileOrCompact ? 4 : 6}
          {...(Platform.OS === "web"
            ? ({
                "aria-expanded": managementExpanded,
                "aria-controls": "sidebar-personal-assistant-management-panel",
                title: toggleTooltip,
                onKeyDown: handleToggleKeyDown,
                onKeyUp: handleToggleKeyUp,
              } as Record<string, unknown>)
            : undefined)}
          onPress={handleToggleManagement}
          onPressIn={() => {
            suppressNextTogglePressAtRef.current = 0;
          }}
          onPointerEnter={() => setToggleHovered(true)}
          onPointerLeave={() => setToggleHovered(false)}
          style={({ pressed }) => [
            styles.chevronBtn,
            mobileOrCompact ? styles.mobileTouchBtn : undefined,
            {
              backgroundColor: pressed
                ? cardBgPressed
                : toggleHovered
                  ? withHexAlpha(palette.foreground, palette.dark ? 0.1 : 0.06)
                  : "transparent",
            },
          ]}
        >
          <Icon
            name={managementExpanded ? "ChevronDown" : "ChevronRight"}
            size={15}
            color={palette.muted}
          />
        </Pressable>
      </View>

      {!panel && hintBox}
      {actionError?<View role="alert" testID="sidebar-assistant-action-error" style={line}>
        <Text style={[muted,{color:palette.danger,flex:1}]}>{actionError}</Text>
        {onDismissActionError?button("sidebar-assistant-action-error-dismiss","关闭",onDismissActionError):null}
      </View>:null}
      {managementExpanded?<View testID="sidebar-personal-assistant-management-panel">
        {rows.top.map(row=>renderRow(row))}
        <View style={[line,{justifyContent:"space-between"}]}>
          {button("assistant-catalog","全部会话 "+rows.live.length,e=>open("list",e))}
          {button("sidebar-assistant-more","⋯",e=>open("more",e))}
        </View>
      </View>:null}
      {panel?<Modal open title={panel==="list"?"全部会话":panel==="tasks"?"待我处理":"快捷操作"} onOpenChange={v=>{if(!v)close();}}>
        {/* Web 小窗给标题及边距留出空间，列表滚动，提示留在弹层内。 */}
        <View style={{padding:16,gap:10,maxHeight:panel==="list" && Platform.OS==="web"
          ? "min(520px, calc(100vh - 104px))" as ViewStyle["maxHeight"] : 520}}>
          {panel==="list"?<>
            <TextInput autoFocus testID="assistant-search" accessibilityLabel="搜索会话标题" placeholder="搜索会话标题" value={query}
              onChangeText={setQuery} style={[ink,{padding:9,borderColor:palette.guide,borderWidth:1,borderRadius:8}]}/>
            <View style={[line,{justifyContent:"space-between"}]}>
              <Text style={muted}>{volatile?"仅本次会话保存":"名称、置顶和归档仅影响本机列表"}</Text>
              {button("assistant-history",archived?"返回全部":"已归档 "+rows.archived.length,()=>{setArchived(!archived);setMenuKey(null);setQuery("");})}
            </View>
            {state.status==="invalid_binding"?button("sidebar-assistant-clear-invalid-binding-btn","清除失效绑定",onClearInvalidBinding):null}
            <ScrollView keyboardShouldPersistTaps="handled" testID="sidebar-assistant-sessions-manager">
              {shown.map(row=>renderRow(row,true))}
              {!shown.length?<Text style={muted}>没有匹配的会话</Text>:null}
            </ScrollView>
            {/* 有活动时预留四行提示和上下内边距，悬停和聚焦不改变列表视口。 */}
            {shown.some(row => row.isPendingConfirm || row.childActivity?.length) ? (
              <View pointerEvents="none" style={{height: 4 * 14 + 2 * 7, flexShrink: 0}}>
                {hintBox}
              </View>
            ) : null}
          </>:panel==="more"?<ScrollView>
            {canCreateAssistantSession&&!openingAssistantSession?<>
              {button("sidebar-assistant-weekly_report","写周报",()=>{close();onNewAssistantSession("weekly_report");})}
              {button("sidebar-assistant-quick_ask","随手问",()=>{close();onNewAssistantSession("quick_ask");})}
            </>:null}
            {button("legacy-toggle","旧 Bot 管理",()=>setShowLegacy(!showLegacy))}
            {showLegacy?<View testID="sidebar-legacy-bots-manager">{renderBotsSection(close)}</View>:null}
          </ScrollView>:<>
            {/* 顶部动态来源健康条：严格按 summary.sources 渲染，零内网品牌硬编码 */}
            {summary && summary.sources.length > 0 ? (
              <View
                testID="sidebar-assistant-sources-strip"
                style={[styles.sourcesStrip, { borderColor: palette.guide, backgroundColor: palette.hover }]}
              >
                <Text style={[muted, { fontWeight: "700", color: palette.foreground }]}>来源</Text>
                <View style={styles.sourcesChipsWrap}>
                  {summary.sources.map((src) => {
                    const statusText = formatSourceStatusLabel(src);
                    const receiveTime = formatShortLocalTime(src.duty?.lastReceiveAt);
                    const approvalTime = formatShortLocalTime(src.duty?.lastApprovalAt);
                    const timeMeta = [
                      receiveTime ? `接收 ${receiveTime}` : null,
                      approvalTime ? `审批 ${approvalTime}` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    const isSourceDegraded = src.stale || src.status !== "ready";
                    return (
                      <View
                        key={src.sourceId}
                        testID={`sidebar-assistant-source-${src.sourceId}`}
                        style={[
                          styles.sourceChip,
                          {
                            borderColor: isSourceDegraded ? cardBorderDegraded : palette.guide,
                            backgroundColor: isSourceDegraded
                              ? withHexAlpha(palette.warning, palette.dark ? 0.16 : 0.08)
                              : palette.background,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 11,
                            color: isSourceDegraded ? warningInk : palette.foreground,
                          }}
                        >
                          {`${src.displayName}（${statusText}${timeMeta ? ` · ${timeMeta}` : ""}）`}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {/* 降级横幅：任意异常、部分源降级或不可信 0 必须显式警示，绝不冒充 0 */}
            {cardVm.isDegraded ? (
              <View
                testID="sidebar-assistant-degraded-banner"
                style={[
                  styles.degradedBanner,
                  {
                    borderColor: cardBorderDegraded,
                    backgroundColor: withHexAlpha(palette.warning, palette.dark ? 0.16 : 0.1),
                  },
                ]}
              >
                <Text style={{ fontSize: 12, fontWeight: "700", color: warningInk }}>
                  部分或全部来源已降级，当前状态待核对（绝不冒充 0 待办）
                </Text>
                {cardVm.degradedReasons.map((reason) => (
                  <Text key={reason} style={{ fontSize: 11, color: warningInk }}>
                    {`• ${reason}`}
                  </Text>
                ))}
              </View>
            ) : null}

            {/* 计数总览行 */}
            {summary ? (
              <View style={styles.countsSummaryRow}>
                <Text style={[muted, { color: greenInk, fontWeight: "600" }]}>
                  {`待我决策 ${summary.counts.waitingDecision}`}
                </Text>
                <Text style={[muted, { color: "#1274DF", fontWeight: "600" }]}>
                  {`进行中 ${summary.counts.inProgress}`}
                </Text>
                <Text style={muted}>{`低打扰发现 ${summary.counts.discoveryCount}`}</Text>
                <Text style={muted}>不覆盖原生任务与审批计数</Text>
              </View>
            ) : null}

            {/* 分层列表：waitingDecision -> inProgress -> discoveries */}
            <ScrollView style={{ maxHeight: 300 }} contentContainerStyle={{ gap: 10 }}>
              {summary && summary.waitingDecision.length > 0 ? (
                <View testID="sidebar-assistant-bucket-waiting-decision" style={{ gap: 6 }}>
                  <Text style={[muted, { fontWeight: "700", color: palette.foreground }]}>
                    {`待我决策 (${summary.waitingDecision.length})`}
                  </Text>
                  {summary.waitingDecision.map((item: SummaryItem) => {
                    const sourceLabel = sourceDisplayNameById.get(item.sourceId) ?? item.sourceId;
                    const priorityLabel =
                      item.priority === "high" ? "高优" : item.priority === "low" ? "低优" : "常规";
                    const relTime = formatAssistantRelativeTime(item.updatedAt);
                    const clickable = Boolean(
                      onOpenAssistantTarget &&
                        isNavigableOpenTarget(item.openTarget, effectiveSummaryHostId),
                    );
                    const content = (
                      <View style={{ flex: 1, gap: 3 }}>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
                          <Text style={[ink, { fontSize: 12.5, fontWeight: "600" }]}>{item.title}</Text>
                          <Text
                            style={{
                              fontSize: 10,
                              fontWeight: "600",
                              color: item.priority === "high" ? palette.danger : palette.muted,
                            }}
                          >
                            {priorityLabel}
                          </Text>
                          {item.reopenCount > 0 ? (
                            <Text style={{ fontSize: 10, fontWeight: "600", color: warningInk }}>
                              {`重开 ×${item.reopenCount}`}
                            </Text>
                          ) : null}
                          <Text style={[muted, { fontSize: 10 }]}>{sourceLabel}</Text>
                        </View>
                        <Text style={muted}>
                          {[item.statusLabel, relTime].filter(Boolean).join(" · ")}
                        </Text>
                      </View>
                    );
                    return clickable ? (
                      <Pressable
                        key={`${item.sourceId}:${item.matterId}:${item.actionKey}`}
                        testID={`assistant-item-${item.sourceId}-${item.matterId}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${item.title}，${priorityLabel}，${sourceLabel}`}
                        onPress={() => {
                          close();
                          onOpenAssistantTarget!(
                            item.openTarget!,
                            effectiveSummaryHostId ?? undefined,
                          );
                        }}
                        style={({ pressed }) => [
                          styles.matterCard,
                          {
                            borderColor: palette.guide,
                            borderLeftColor: greenInk,
                            backgroundColor: pressed ? palette.pressed : palette.background,
                          },
                        ]}
                      >
                        {content}
                        <Text style={{ fontSize: 11, fontWeight: "600", color: greenInk }}>
                          {item.openTarget?.label?.trim() || "打开"}
                        </Text>
                      </Pressable>
                    ) : (
                      <View
                        key={`${item.sourceId}:${item.matterId}:${item.actionKey}`}
                        testID={`assistant-item-${item.sourceId}-${item.matterId}`}
                        style={[
                          styles.matterCard,
                          {
                            borderColor: palette.guide,
                            borderLeftColor: greenInk,
                            backgroundColor: palette.background,
                          },
                        ]}
                      >
                        {content}
                      </View>
                    );
                  })}
                </View>
              ) : null}

              {summary && summary.inProgress.length > 0 ? (
                <View testID="sidebar-assistant-bucket-in-progress" style={{ gap: 6 }}>
                  <Text style={[muted, { fontWeight: "700", color: palette.foreground }]}>
                    {`进行中 (${summary.inProgress.length})`}
                  </Text>
                  {summary.inProgress.map((item: SummaryItem) => {
                    const sourceLabel = sourceDisplayNameById.get(item.sourceId) ?? item.sourceId;
                    const relTime = formatAssistantRelativeTime(item.updatedAt);
                    const clickable = Boolean(
                      onOpenAssistantTarget &&
                        isNavigableOpenTarget(item.openTarget, effectiveSummaryHostId),
                    );
                    const content = (
                      <View style={{ flex: 1, gap: 3 }}>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
                          <Text style={[ink, { fontSize: 12.5, fontWeight: "600" }]}>{item.title}</Text>
                          <Text style={{ fontSize: 10, fontWeight: "600", color: "#1274DF" }}>进行中</Text>
                          <Text style={[muted, { fontSize: 10 }]}>{sourceLabel}</Text>
                        </View>
                        <Text style={muted}>
                          {[item.statusLabel, relTime].filter(Boolean).join(" · ")}
                        </Text>
                      </View>
                    );
                    return clickable ? (
                      <Pressable
                        key={`${item.sourceId}:${item.matterId}:${item.actionKey}`}
                        testID={`assistant-item-${item.sourceId}-${item.matterId}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${item.title}，进行中，${sourceLabel}`}
                        onPress={() => {
                          close();
                          onOpenAssistantTarget!(
                            item.openTarget!,
                            effectiveSummaryHostId ?? undefined,
                          );
                        }}
                        style={({ pressed }) => [
                          styles.matterCard,
                          {
                            borderColor: palette.guide,
                            borderLeftColor: "#1274DF",
                            backgroundColor: pressed ? palette.pressed : palette.background,
                          },
                        ]}
                      >
                        {content}
                        <Text style={{ fontSize: 11, fontWeight: "600", color: "#1274DF" }}>
                          {item.openTarget?.label?.trim() || "查看"}
                        </Text>
                      </Pressable>
                    ) : (
                      <View
                        key={`${item.sourceId}:${item.matterId}:${item.actionKey}`}
                        testID={`assistant-item-${item.sourceId}-${item.matterId}`}
                        style={[
                          styles.matterCard,
                          {
                            borderColor: palette.guide,
                            borderLeftColor: "#1274DF",
                            backgroundColor: palette.background,
                          },
                        ]}
                      >
                        {content}
                      </View>
                    );
                  })}
                </View>
              ) : null}

              {summary && summary.discoveries.length > 0 ? (
                <View testID="sidebar-assistant-bucket-discoveries" style={{ gap: 6 }}>
                  <Text style={[muted, { fontWeight: "700" }]}>
                    {`低打扰发现 (${summary.discoveries.length}) · 不计待办`}
                  </Text>
                  {summary.discoveries.map((item: SummaryItem) => {
                    const sourceLabel = sourceDisplayNameById.get(item.sourceId) ?? item.sourceId;
                    const relTime = formatAssistantRelativeTime(item.updatedAt);
                    const clickable = Boolean(
                      onOpenAssistantTarget &&
                        isNavigableOpenTarget(item.openTarget, effectiveSummaryHostId),
                    );
                    const content = (
                      <View style={{ flex: 1, gap: 2 }}>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
                          <Text style={[muted, { fontSize: 12, color: palette.foreground }]}>{item.title}</Text>
                          <Text style={[muted, { fontSize: 10 }]}>不计待办</Text>
                          <Text style={[muted, { fontSize: 10 }]}>{sourceLabel}</Text>
                        </View>
                        <Text style={muted}>
                          {[item.statusLabel, relTime].filter(Boolean).join(" · ")}
                        </Text>
                      </View>
                    );
                    return clickable ? (
                      <Pressable
                        key={`${item.sourceId}:${item.matterId}:${item.actionKey}`}
                        testID={`assistant-item-${item.sourceId}-${item.matterId}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${item.title}，低打扰发现，${sourceLabel}`}
                        onPress={() => {
                          close();
                          onOpenAssistantTarget!(
                            item.openTarget!,
                            effectiveSummaryHostId ?? undefined,
                          );
                        }}
                        style={({ pressed }) => [
                          styles.matterCard,
                          {
                            borderColor: palette.guide,
                            borderLeftColor: palette.muted,
                            backgroundColor: pressed ? palette.pressed : palette.hover,
                          },
                        ]}
                      >
                        {content}
                        <Text style={muted}>{item.openTarget?.label?.trim() || "只读"}</Text>
                      </Pressable>
                    ) : (
                      <View
                        key={`${item.sourceId}:${item.matterId}:${item.actionKey}`}
                        testID={`assistant-item-${item.sourceId}-${item.matterId}`}
                        style={[
                          styles.matterCard,
                          {
                            borderColor: palette.guide,
                            borderLeftColor: palette.muted,
                            backgroundColor: palette.hover,
                          },
                        ]}
                      >
                        {content}
                      </View>
                    );
                  })}
                </View>
              ) : null}

              {cardVm.mode === "trustworthy_zero" &&
              summary &&
              summary.waitingDecision.length === 0 &&
              summary.inProgress.length === 0 &&
              summary.discoveries.length === 0 ? (
                <Text testID="sidebar-assistant-empty-zero" style={muted}>
                  当前所有已接入来源均健康，暂无待我处理事项
                </Text>
              ) : null}
            </ScrollView>

            {/* 底部动态入口：有 defaultOpenTarget 时用动态 label 跳转；未配置时展示通用只读说明 */}
            <View testID="sidebar-assistant-modal-footer" style={{ paddingTop: 6, borderTopWidth: 1, borderTopColor: palette.guide }}>
              {onOpenAssistantTarget &&
              isNavigableOpenTarget(summary?.defaultOpenTarget, effectiveSummaryHostId) ? (
                button(
                  "sidebar-assistant-details",
                  summary.defaultOpenTarget.label?.trim() || "打开来源工作台",
                  () => {
                    close();
                    onOpenAssistantTarget(
                      summary.defaultOpenTarget!,
                      effectiveSummaryHostId ?? undefined,
                    );
                  },
                )
              ) : (
                <Text style={muted}>当前为通用只读摘要，来源未配置外部跳转入口</Text>
              )}
            </View>
          </>}
        </View>
      </Modal>:null}
    </View>
  );
}

const styles = StyleSheet.create({
  quickRow: { flexDirection: "row", flexWrap: "wrap", borderTopWidth: 1 },
  quickAction: { flex: 1, minWidth: 68, minHeight: 32, flexDirection: "row", gap: 4, alignItems: "center", justifyContent: "center" },
  sectionBlock: {
    minHeight: 0,
    paddingHorizontal: 8,
    paddingTop: 8,
    paddingBottom: 4,
    gap: 6,
  },
  cardShell: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 12,
    borderWidth: 1,
    paddingLeft: 6,
    paddingRight: 6,
    paddingVertical: 8,
    minHeight: 58,
    gap: 2,
  },
  cardMainPress: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 2,
    paddingRight: 0,
    borderRadius: 8,
  },
  iconBadge: {
    width: 24,
    height: 24,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  textCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  cardTitle: {
    fontSize: 13,
    lineHeight: 19,
    fontWeight: "600",
  },
  statusItems: { flexDirection: "row", flexWrap: "wrap", columnGap: 8 },
  statusText: {
    fontSize: 12,
    lineHeight: 16,
  },
  unreadDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    flexShrink: 0,
  },
  chevronBtn: {
    width: 23,
    height: 28,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  mobileTouchBtn: {
    minWidth: 36,
    minHeight: 36,
  },
  inboxPillBtn: {
    paddingHorizontal: 7,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    flexShrink: 0,
  },
  sourcesStrip: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 6,
  },
  sourcesChipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  sourceChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  degradedBanner: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 4,
  },
  countsSummaryRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  matterCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderLeftWidth: 3,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 7,
  },
});
