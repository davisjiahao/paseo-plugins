import type { ChildActivity } from "./personal-assistant-model";
import { formatDchatRelativeTime, type DchatTwinSidebarSummary } from "../../shared/sidebar-task-flow";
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
  readonly dchatTwinSummary?: DchatTwinSidebarSummary | null;
  readonly onOpenDchatTwin?: (id?: string) => void;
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
  const time = formatDchatRelativeTime(item.agent.lastActivityAt ?? item.agent.createdAt);
  if (item.workspaceLabel) parts.push(item.workspaceLabel);
  if (item.trackedTaskCount > 0) parts.push(`${item.trackedTaskCount} 个关联任务`);
  if (item.isHistory) parts.push("点击恢复上下文");
  if (time) parts.push(time);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * 侧栏筛选栏上方的单层「个人助理」卡片 + 默认收起的独立会话管理抽屉：
 * - 单层卡片与已定稿视觉一致，不渲染中间 Hermes / 置顶行；
 * - 主区域点击直达已绑定常驻 Hermes ACP 会话（反复点击不新建），未绑定/失效/多候选则展开管理面板引导选择，绝不误跳转；
 * - 右侧箭头按钮独立展开/收起会话管理（支持键盘 Enter/Space/Escape、明确 hover/a11y 提示、stopPropagation 防冒泡），
 *   展开后同时承载个人助理多会话管理与原有 `BotsUnifiedSection` 完整能力。
 */
function localTime(at?:string) {
  if(!at || !Number.isFinite(Date.parse(at)))return "未核对";
  return new Date(Date.parse(at)+8*3600000).toISOString().slice(5,16).replace("T"," ");
}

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
  dchatTwinSummary: summary,
  onOpenDchatTwin,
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
  const cardBgBase = withHexAlpha(palette.success, palette.dark ? 0.14 : 0.11);
  const cardBgHover = withHexAlpha(palette.success, palette.dark ? 0.2 : 0.15);
  const cardBgPressed = withHexAlpha(palette.success, palette.dark ? 0.24 : 0.19);
  const cardBorderColor = isPrimaryActive
    ? withHexAlpha(palette.success, palette.dark ? 0.55 : 0.45)
    : withHexAlpha(palette.success, palette.dark ? 0.22 : 0.14);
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

  const duty = !summary ? "状态未知" : summary.stale ? "待刷新" : summary.listening ? "值守中" : "未值守";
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

  const fresh=summary?.personalScope && summary.verified && !summary.stale;
  const pending=fresh?`待我处理 ${summary.pendingCount}`:summary?.personalScope&&summary.pendingCount?`待核对 · ${summary.pendingCount}`:"待核对";
  const muted={color:palette.muted,fontSize:11};
  const ink={color:palette.foreground,fontSize:13};
  const line={flexDirection:"row",alignItems:"center",gap:6,minHeight:27} as const;
  const button=(id:string,label:string,act:(event:PressEventLike)=>void)=>(
    <Pressable key={id} testID={id} accessibilityRole="button" accessibilityLabel={id==="sidebar-assistant-inbox"?"DChat 待办":id==="sidebar-assistant-more"?"快捷操作":label}
      onPress={act} style={({pressed})=>({padding:4,borderRadius:6,backgroundColor:pressed?palette.pressed:"transparent"})}>
      <Text style={{color:greenInk,fontSize:12}}>{label}</Text>
    </Pressable>
  );
  const renderRow=(row:AssistantSessionSummary<A>,full=false)=>{
    const id=row.agent.id;
    const active=row.key===activeAgentKey;
    const pref=settings.rows[row.key];
    const rowItems = indicators(row.childActivity, [row]);
    const tag=row.isPrimary?"主会话":active?"当前":pref?.pin?"置顶":formatDchatRelativeTime(row.agent.lastActivityAt??row.agent.createdAt);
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
            backgroundColor: cardHovered ? cardBgHover : cardBgBase,
            borderColor: cardBorderColor,
          },
        ]}
      >
        <Pressable
          testID="sidebar-personal-assistant-main"
          accessibilityRole="button"
          accessibilityLabel={[mainAccessibilityLabel, "DChat " + duty, ...activity, overviewLabel, describe(overview), pending].filter(Boolean).join("，")}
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
              <Text style={{ fontSize: 10, fontWeight: "500", color: summary?.listening && !summary.stale ? greenInk : palette.muted }}>
                {` ● ${duty}`}
              </Text>
            </Text>
            <View style={styles.statusItems}>
              {overview.length?<ChildIndicators items={overview} overview/>:null}
              {activity.map(item => (
                <Text key={item} style={[styles.statusText, { color: palette.muted }]}>{item}</Text>
              ))}
            </View>
          </View>
        </Pressable>

        {button("sidebar-assistant-inbox",width>=315?pending:pending.replace("待我处理 ","待办 "),e=>open("tasks",e))}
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
            <Text style={muted}>范围 · DChat 和本机审批</Text>
            <Text style={ink}>{fresh?pending:"摘要尚未核实，打开处理详情核对"}</Text>
            <Text style={muted}>北京时间 · 接收 {localTime(summary?.lastReceiveAt)} · 审批 {localTime(summary?.lastApprovalAt)}</Text>
            {onOpenDchatTwin?<>
              {summary?.personalScope?summary.urgentItems.map((i,n)=>button("task-"+i.id,(n+1)+" · "+i.title,()=>{close();onOpenDchatTwin(i.id);})):null}
              {button("sidebar-assistant-details","查看处理详情与来源",()=>{close();onOpenDchatTwin();})}
            </>:<Text style={muted}>当前宿主不支持直达，请打开 Work Hub</Text>}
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
});
