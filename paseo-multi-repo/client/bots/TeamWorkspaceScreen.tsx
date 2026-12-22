import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as pluginClient from "@getpaseo/plugin/client";
import { usePaseo, useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  appendTeamRunRpc,
  listBotsAndTeamsRpc,
  updateTeamRpc,
  type BotEntry,
  type TeamEntry,
  type TeamTopologyMode,
} from "../../shared/bots-teams";
import { createAtriumPalette, withHexAlpha, type AtriumPalette } from "../sidebar/atrium-primitives";
import { deriveTeamTopology, resolveBotFullConfigTarget } from "../sidebar/bots-teams-model";
import {
  formatProviderModelSelection,
  resolveDefaultProviderModel,
  type ProviderResolveClient,
} from "../sidebar/sidebar-model";
import { BotDetailDrawer } from "./BotDetailDrawer";
import {
  dispatchTeamScreenRoute,
  hasMountedTeamScreen,
  subscribeTeamScreenRoute,
  type TeamWorkspaceTabKey,
} from "./team-screen-bus";

export { dispatchTeamScreenRoute, hasMountedTeamScreen, subscribeTeamScreenRoute };
export const BOTS_TEAMS_QUERY_KEY = ["multi-repo", "bots-teams"] as const;

export interface PendingTeamDispatchState {
  /** 已创建但尚未确认回写进 Team 快照的主会话 Agent ID（重试时必须复用，严禁重复创建）。 */
  readonly pendingMainAgentId?: string;
  readonly pendingWorkspaceId?: string;
  /** pendingMainAgentId 是否已成功调用 updateTeam 绑定到小队（避免快照未刷新时重复绑定）。 */
  readonly bound?: boolean;
  /** 消息已发送但运行记录写入失败的待补录数据（重试时仅补录 run，严禁重复发消息）。 */
  readonly pendingRun?: {
    readonly teamId: string;
    readonly title: string;
    readonly status: "running";
    readonly agentId: string;
    readonly workspaceId?: string;
    readonly memberIds: string[];
    readonly summary: string;
  };
}

export type TeamDispatchTransactionResult =
  | {
      readonly ok: true;
      readonly agentId: string;
      readonly workspaceId?: string;
      readonly nextPending: null;
    }
  | {
      readonly ok: false;
      readonly stage: "no-model" | "create-agent" | "bind-team" | "send-message" | "append-run";
      readonly message: string;
      readonly nextPending: PendingTeamDispatchState | null;
      readonly retryLabel: string;
    };

export interface TeamDispatchTransactionDeps {
  readonly team: Pick<TeamEntry, "id" | "name" | "mainAgentId" | "workspaceId" | "memberBotIds">;
  readonly text: string;
  readonly pending: PendingTeamDispatchState | null;
  readonly resolveWorkspaceAndCreateAgent: () => Promise<
    | { readonly ok: true; readonly agentId: string; readonly workspaceId?: string }
    | { readonly ok: false; readonly stage: "no-model" | "create-agent"; readonly message: string }
  >;
  readonly updateTeam: (input: {
    readonly id: string;
    readonly mainAgentId: string;
    readonly workspaceId?: string;
  }) => Promise<unknown>;
  readonly sendMessage: (agentId: string, text: string) => Promise<unknown>;
  readonly appendTeamRun: (input: NonNullable<PendingTeamDispatchState["pendingRun"]>) => Promise<unknown>;
}

/**
 * 小队首次派发与消息发送可恢复事务编排：
 * - `createAgent` 成功后若 `updateTeam` 失败，保留 `pendingMainAgentId`（`bound: false`），下次重试直接复用同一 Agent 绑定；
 * - `updateTeam` 成功后若 `sendMessage` 失败且 `team.mainAgentId` 尚未回写快照，保留 `pendingMainAgentId`（`bound: true`），重试跳过创建与重复绑定直接重发；
 * - `sendMessage` 成功后若 `appendTeamRun` 失败，保留 `pendingRun`，下次重试仅补录运行记录不重复发消息。
 */
export async function executeTeamDispatchTransaction(
  deps: TeamDispatchTransactionDeps,
): Promise<TeamDispatchTransactionResult> {
  const toErrorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

  // 1. 若仅剩待补录运行记录，直接重试补录，严禁再次创建会话或重复发送消息
  if (deps.pending?.pendingRun) {
    try {
      await deps.appendTeamRun(deps.pending.pendingRun);
      return {
        ok: true,
        agentId: deps.pending.pendingRun.agentId,
        workspaceId: deps.pending.pendingRun.workspaceId,
        nextPending: null,
      };
    } catch (err) {
      return {
        ok: false,
        stage: "append-run",
        message: `运行记录补录失败（重试不会重复发消息）: ${toErrorMessage(err)}`,
        nextPending: deps.pending,
        retryLabel: "重试补录记录",
      };
    }
  }

  const usingPendingAgent = !deps.team.mainAgentId && Boolean(deps.pending?.pendingMainAgentId);
  let targetAgentId = deps.team.mainAgentId || deps.pending?.pendingMainAgentId;
  // 若外部 team 快照已同步 mainAgentId，不再混用可能过期的 pendingWorkspaceId
  let targetWorkspaceId = deps.team.mainAgentId
    ? deps.team.workspaceId
    : deps.team.workspaceId || deps.pending?.pendingWorkspaceId;
  let needsBind = !deps.team.mainAgentId && !(usingPendingAgent && deps.pending?.bound === true);

  // 2. 尚无主会话且无待恢复 Agent 时才创建新 Agent
  if (!targetAgentId) {
    let created:
      | { readonly ok: true; readonly agentId: string; readonly workspaceId?: string }
      | { readonly ok: false; readonly stage: "no-model" | "create-agent"; readonly message: string };
    try {
      created = await deps.resolveWorkspaceAndCreateAgent();
    } catch (err) {
      return {
        ok: false,
        stage: "create-agent",
        message: `创建小队主会话失败: ${toErrorMessage(err)}`,
        nextPending: null,
        retryLabel: "重试派发",
      };
    }
    if (!created.ok) {
      return {
        ok: false,
        stage: created.stage,
        message: created.message,
        nextPending: null,
        retryLabel: "重试派发",
      };
    }
    targetAgentId = created.agentId;
    targetWorkspaceId = created.workspaceId;
    needsBind = true;
  }

  // 3. 绑定 mainAgentId 到小队；失败时保留 pendingMainAgentId 以便重试复用
  if (needsBind) {
    const pendingBind: PendingTeamDispatchState = {
      pendingMainAgentId: targetAgentId,
      pendingWorkspaceId: targetWorkspaceId,
      bound: false,
    };
    try {
      await deps.updateTeam({
        id: deps.team.id,
        mainAgentId: targetAgentId,
        workspaceId: targetWorkspaceId,
      });
    } catch (err) {
      return {
        ok: false,
        stage: "bind-team",
        message: `绑定小队主会话失败（已保留会话，重试不会重复创建）: ${toErrorMessage(err)}`,
        nextPending: pendingBind,
        retryLabel: "重试绑定并发送",
      };
    }
  }

  // 4. 发送消息；若新绑定的 mainAgentId 尚未回写进 team 快照，必须保留 bound pending 防止重试重复创建/绑定
  try {
    await deps.sendMessage(targetAgentId, deps.text);
  } catch (err) {
    const pendingAfterBind: PendingTeamDispatchState | null = !deps.team.mainAgentId
      ? {
          pendingMainAgentId: targetAgentId,
          pendingWorkspaceId: targetWorkspaceId,
          bound: true,
        }
      : null;
    return {
      ok: false,
      stage: "send-message",
      message: `消息发送失败（主会话已绑定，可重试发送）: ${toErrorMessage(err)}`,
      nextPending: pendingAfterBind,
      retryLabel: "重试发送",
    };
  }

  // 5. 写入运行记录；消息已发送，失败时保存 pendingRun 以便仅补录不重发
  const runPayload: NonNullable<PendingTeamDispatchState["pendingRun"]> = {
    teamId: deps.team.id,
    title: deps.text.slice(0, 80),
    status: "running",
    agentId: targetAgentId,
    workspaceId: targetWorkspaceId,
    memberIds: [...deps.team.memberBotIds],
    summary: `已派发至 ${deps.team.name}（${deps.team.memberBotIds.length} 成员）`,
  };
  try {
    await deps.appendTeamRun(runPayload);
  } catch (err) {
    return {
      ok: false,
      stage: "append-run",
      message: `消息已发送，但运行记录写入失败（重试仅补录记录，不会重复发消息）: ${toErrorMessage(err)}`,
      nextPending: { pendingRun: runPayload },
      retryLabel: "重试补录记录",
    };
  }

  return {
    ok: true,
    agentId: targetAgentId,
    workspaceId: targetWorkspaceId,
    nextPending: null,
  };
}

type TeamTabKey = TeamWorkspaceTabKey;

const TEAM_TABS: ReadonlyArray<{ readonly key: TeamTabKey; readonly label: string; readonly icon: string }> = [
  { key: "chat", label: "对话", icon: "MessageSquareText" },
  { key: "graph", label: "图谱", icon: "Network" },
  { key: "members", label: "成员", icon: "Users" },
  { key: "runs", label: "运行记录", icon: "Clock" },
];

const TOPOLOGY_LABELS: Record<TeamTopologyMode, string> = {
  "hub-spoke": "主从协调",
  pipeline: "流水线接力",
  "review-loop": "评审闭环",
};

/**
 * 小队主区视图（需求 6 & 7）：
 * - 点击第二列「小队」条目后在主区打开，提供「对话 / 图谱 / 成员 / 运行记录」四个轻量 Tab；
 * - 团队图谱完整展示在主区，绝不塞进侧栏；
 * - 延续 Orca 极简聊天视觉密度：无 Dashboard KPI 统计卡片，无常驻右侧管理面板。
 */
export function TeamWorkspaceScreen({
  params,
  theme,
  host,
  layout,
  navigation,
  onOpenBotConfig,
}: PluginScreenProps & {
  readonly onOpenBotConfig?: (botId: string) => void;
}) {
  const palette = useMemo(() => createAtriumPalette(theme.colors), [theme.colors]);
  const paseo = usePaseo();
  const toast = useToast();
  const queryClient = useQueryClient();
  const listBotsTeams = useRpc(listBotsAndTeamsRpc);
  const updateTeam = useRpc(updateTeamRpc);
  const appendTeamRun = useRpc(appendTeamRunRpc);

  const initialTab =
    params?.tab === "graph" || params?.tab === "members" || params?.tab === "runs"
      ? (params.tab as TeamTabKey)
      : "chat";
  const paramTeamId = typeof params?.teamId === "string" ? params.teamId : "";
  const [activeTab, setActiveTab] = useState<TeamTabKey>(initialTab);
  const [activeTeamId, setActiveTeamId] = useState<string>(paramTeamId);

  // 路由 params 变更时同步 teamId 与 tab
  useEffect(() => {
    if (paramTeamId) {
      setActiveTeamId(paramTeamId);
    }
    if (
      params?.tab === "chat" ||
      params?.tab === "graph" ||
      params?.tab === "members" ||
      params?.tab === "runs"
    ) {
      setActiveTab(params.tab);
    }
  }, [paramTeamId, params?.tab]);

  const focusTokenRef = useRef<symbol>(Symbol("team-workspace-screen"));
  const pendingDispatchByTeamRef = useRef<Record<string, PendingTeamDispatchState | null>>({});
  const [dispatchErrorByTeam, setDispatchErrorByTeam] = useState<
    Record<string, { readonly stage: string; readonly message: string; readonly retryLabel: string } | null>
  >({});

  // V3 P1-2 / V5 P1-3：挂载期间按 hostId 与平台活跃态订阅就地路由同步；原生端因无可靠失焦回调默认保守 active=false
  useEffect(() => {
    const token = focusTokenRef.current;
    const isWeb = Platform.OS === "web";
    const platform = Platform.OS === "ios" || Platform.OS === "android" ? Platform.OS : "web";
    return subscribeTeamScreenRoute(
      (next) => {
        if (next.teamId) {
          setActiveTeamId(next.teamId);
        }
        if (next.tab) {
          setActiveTab(next.tab);
        }
        setSelectedNodeId(null);
      },
      { hostId: host.id, active: isWeb, platform, token },
    );
  }, [host.id]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [drawerBot, setDrawerBot] = useState<BotEntry | null>(null);
  const [promptDraft, setPromptDraft] = useState("");
  const [dispatching, setDispatching] = useState(false);

  const query = useQuery({
    queryKey: BOTS_TEAMS_QUERY_KEY,
    queryFn: () => listBotsTeams({}),
  });

  const bots = Array.isArray(query.data?.bots) ? query.data.bots : [];
  const teams = Array.isArray(query.data?.teams) ? query.data.teams : [];
  const runs = Array.isArray(query.data?.runs) ? query.data.runs : [];
  const teamId = activeTeamId || paramTeamId;
  const team: TeamEntry | null = teams.find((t) => t.id === teamId) ?? teams[0] ?? null;

  const teamRuns = useMemo(
    () => (team ? runs.filter((r) => r.teamId === team.id) : []),
    [runs, team],
  );
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const topology = useMemo(
    () => (team ? deriveTeamTopology(team, bots) : null),
    [team, bots],
  );

  const handleOpenAgent = (agentId?: string) => {
    if (!agentId) return;
    navigation?.openAgent({ agentId, serverId: host.id });
  };

  const handleStartTeamConversation = async () => {
    if (!team || dispatching) return;
    const pending = pendingDispatchByTeamRef.current[team.id] ?? null;
    const text = promptDraft.trim();
    if (!pending?.pendingRun && !text) {
      toast.show("请输入要派发给小队的任务内容", { variant: "info" });
      return;
    }
    setDispatching(true);
    try {
      const result = await executeTeamDispatchTransaction({
        team,
        text,
        pending,
        resolveWorkspaceAndCreateAgent: async () => {
          // 优先使用队长 Bot 独立 workspaceDir，无则回退 ~/.paseo-chat，避免隔离环境污染无关路径
          const lead = team.leadBotId ? botById.get(team.leadBotId) : null;
          const preferredWorkspaceDir = lead?.workspaceDir?.trim() || "~/.paseo-chat";
          const ws = await paseo.workspaces.open(preferredWorkspaceDir);
          const preferredProviderModel =
            lead?.provider && lead?.model
              ? formatProviderModelSelection(lead.provider, lead.model)
              : null;
          const providerModel =
            preferredProviderModel ??
            (await resolveDefaultProviderModel(
              paseo as unknown as ProviderResolveClient,
              ws.directory ?? preferredWorkspaceDir,
              [],
            ));
          if (!providerModel) {
            return {
              ok: false,
              stage: "no-model",
              message: "未找到可用模型，请先在 Paseo 配置默认 Provider",
            };
          }
          const created = await paseo.workspaces.ref(ws.id).agents.create({
            config: { provider: providerModel },
            title: `[${team.name}] ${text.slice(0, 32)}`,
          });
          return { ok: true, agentId: created.id, workspaceId: ws.id };
        },
        updateTeam: (input) => updateTeam(input),
        sendMessage: (agentId, body) => paseo.agents.ref(agentId).send(body),
        appendTeamRun: (input) => appendTeamRun(input),
      });

      pendingDispatchByTeamRef.current[team.id] = result.nextPending;
      if (!result.ok) {
        setDispatchErrorByTeam((prev) => ({
          ...prev,
          [team.id]: { stage: result.stage, message: result.message, retryLabel: result.retryLabel },
        }));
        if (result.stage === "send-message" || result.stage === "append-run") {
          void queryClient.invalidateQueries({ queryKey: BOTS_TEAMS_QUERY_KEY });
        }
        toast.show(result.message, { variant: "error" });
        return;
      }

      setDispatchErrorByTeam((prev) => ({ ...prev, [team.id]: null }));
      setPromptDraft("");
      await queryClient.invalidateQueries({ queryKey: BOTS_TEAMS_QUERY_KEY });
      navigation?.openAgent({ agentId: result.agentId, serverId: host.id });
    } finally {
      setDispatching(false);
    }
  };

  const handleSwitchTopologyMode = async (mode: TeamTopologyMode) => {
    if (!team || team.topologyMode === mode) return;
    try {
      await updateTeam({ id: team.id, topologyMode: mode });
      await queryClient.invalidateQueries({ queryKey: BOTS_TEAMS_QUERY_KEY });
      toast.show(`已切换为「${TOPOLOGY_LABELS[mode]}」拓扑`, { variant: "info" });
    } catch (err) {
      toast.show(`更新拓扑失败: ${err instanceof Error ? err.message : String(err)}`, {
        variant: "error",
      });
    }
  };

  const handleToggleMember = async (botId: string) => {
    if (!team) return;
    const exists = team.memberBotIds.includes(botId);
    const nextMembers = exists
      ? team.memberBotIds.filter((id) => id !== botId)
      : [...team.memberBotIds, botId];
    if (nextMembers.length === 0) {
      toast.show("小队至少需要保留 1 名成员", { variant: "info" });
      return;
    }
    try {
      await updateTeam({ id: team.id, memberBotIds: nextMembers });
      await queryClient.invalidateQueries({ queryKey: BOTS_TEAMS_QUERY_KEY });
    } catch (err) {
      toast.show(`更新成员失败: ${err instanceof Error ? err.message : String(err)}`, {
        variant: "error",
      });
    }
  };

  const handleSetLead = async (botId: string) => {
    if (!team || team.leadBotId === botId) return;
    try {
      await updateTeam({ id: team.id, leadBotId: botId });
      await queryClient.invalidateQueries({ queryKey: BOTS_TEAMS_QUERY_KEY });
      toast.show("已更新小队队长", { variant: "info" });
    } catch (err) {
      toast.show(`设置队长失败: ${err instanceof Error ? err.message : String(err)}`, {
        variant: "error",
      });
    }
  };

  if (!team) {
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: palette.background,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          gap: 8,
        }}
      >
        <Icon name="Users" size={24} color={palette.muted} />
        <Text style={{ color: palette.foreground, fontSize: 15, fontWeight: "600" }}>
          尚未选择小队
        </Text>
        <Text style={{ color: palette.muted, fontSize: 12 }}>
          在左侧栏「小队」标题右侧点击 + 创建并打开一个小队
        </Text>
      </View>
    );
  }

  const leadBot = team.leadBotId ? botById.get(team.leadBotId) : null;
  const teamDispatchError = dispatchErrorByTeam[team.id] ?? null;

  return (
    <View testID="team-workspace-screen" style={{ flex: 1, backgroundColor: palette.background }}>
      {/* 紧凑主区顶栏：小队身份 + 4 项轻量 Tab（对话 / 图谱 / 成员 / 运行记录） */}
      <View
        style={{
          borderBottomWidth: 1,
          borderBottomColor: palette.guide,
          paddingHorizontal: layout.compact ? 14 : 24,
          paddingTop: 12,
          paddingBottom: 0,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
            <View
              style={{
                width: 30,
                height: 30,
                borderRadius: 8,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: palette.selected,
              }}
            >
              <Icon name="Users" size={15} color={palette.accent} />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={{ color: palette.foreground, fontSize: 15, fontWeight: "600" }} numberOfLines={1}>
                {team.name}
              </Text>
              <Text style={{ color: palette.muted, fontSize: 12 }} numberOfLines={1}>
                {`${team.memberBotIds.length} 成员${leadBot ? ` · 队长：${leadBot.name}` : ""} · ${TOPOLOGY_LABELS[team.topologyMode]}`}
              </Text>
            </View>
          </View>
          {team.mainAgentId ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="打开小队原生对话"
              onPress={() => handleOpenAgent(team.mainAgentId)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 10,
                height: 28,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: palette.guide,
                backgroundColor: pressed ? palette.pressed : palette.hover,
              })}
            >
              <Icon name="ExternalLink" size={12} color={palette.foreground} />
              <Text style={{ color: palette.foreground, fontSize: 12 }}>进入原生会话</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", flexWrap: layout.compact ? "wrap" : "nowrap", gap: layout.compact ? 2 : 4 }}>
          {TEAM_TABS.map((tab) => {
            const active = activeTab === tab.key;
            const webAriaProps =
              Platform.OS === "web" ? ({ "aria-selected": active } as Record<string, unknown>) : undefined;
            return (
              <Pressable
                key={tab.key}
                testID={`team-tab-${tab.key}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                {...webAriaProps}
                onPress={() => setActiveTab(tab.key)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: layout.compact ? 8 : 12,
                  paddingVertical: 8,
                  minHeight: layout.compact ? 36 : undefined,
                  borderBottomWidth: 2,
                  borderBottomColor: active ? palette.accent : "transparent",
                }}
              >
                <Icon name={tab.icon} size={13} color={active ? palette.accent : palette.muted} />
                <Text
                  style={{
                    color: active ? palette.foreground : palette.muted,
                    fontSize: 13,
                    fontWeight: active ? "600" : "400",
                  }}
                >
                  {tab.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* 主区内容：随 Tab 切换，绝无常驻右侧管理栏或统计卡片 */}
      {activeTab === "chat" ? (
        <View style={{ flex: 1, maxWidth: 820, width: "100%", alignSelf: "center", paddingHorizontal: layout.compact ? 14 : 24 }}>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingVertical: 20, gap: 12 }}>
            {teamRuns.length === 0 ? (
              <View style={{ paddingVertical: 32, gap: 8 }}>
                <Text style={{ color: palette.foreground, fontSize: 15, fontWeight: "600" }}>
                  向「{team.name}」发一条任务消息
                </Text>
                <Text style={{ color: palette.muted, fontSize: 13, lineHeight: 20 }}>
                  {team.description || "由队长接收任务并按协作图谱分派给小队成员，在真实会话中持续协同。"}
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 4 }}>
                  {team.memberBotIds.map((id) => {
                    const m = botById.get(id);
                    if (!m) return null;
                    return (
                      <Pressable
                        key={id}
                        onPress={() => setPromptDraft((prev) => `${prev}${prev ? " " : ""}@${m.name} `)}
                        style={{
                          paddingHorizontal: 9,
                          paddingVertical: 4,
                          borderRadius: 999,
                          borderWidth: 1,
                          borderColor: palette.guide,
                          backgroundColor: palette.hover,
                        }}
                      >
                        <Text style={{ color: palette.foreground, fontSize: 12 }}>@{m.name}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : (
              teamRuns.slice(0, 8).map((run) => (
                <Pressable
                  key={run.id}
                  onPress={() => handleOpenAgent(run.agentId ?? team.mainAgentId)}
                  style={({ pressed }) => ({
                    borderWidth: 1,
                    borderColor: palette.guide,
                    borderRadius: 10,
                    padding: 12,
                    backgroundColor: pressed ? palette.pressed : palette.surface,
                    gap: 4,
                  })}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <Text style={{ color: palette.foreground, fontSize: 13, fontWeight: "600", flex: 1 }} numberOfLines={1}>
                      {run.title}
                    </Text>
                    <RunStatusPill status={run.status} palette={palette} />
                  </View>
                  {run.summary ? (
                    <Text style={{ color: palette.muted, fontSize: 12 }} numberOfLines={2}>
                      {run.summary}
                    </Text>
                  ) : null}
                </Pressable>
              ))
            )}
          </ScrollView>

          {teamDispatchError ? (
            <View
              testID="team-dispatch-error-banner"
              style={{
                marginBottom: 8,
                borderWidth: 1,
                borderColor: withHexAlpha(palette.danger, 0.45),
                borderRadius: 10,
                paddingHorizontal: 10,
                paddingVertical: 8,
                backgroundColor: withHexAlpha(palette.danger, 0.1),
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                <Icon name="AlertCircle" size={14} color={palette.danger} />
                <Text style={{ color: palette.danger, fontSize: 12, flex: 1 }} numberOfLines={2}>
                  {teamDispatchError.message}
                </Text>
              </View>
              <Pressable
                testID="team-dispatch-retry-btn"
                accessibilityRole="button"
                accessibilityLabel={teamDispatchError.retryLabel}
                disabled={dispatching}
                onPress={() => void handleStartTeamConversation()}
                style={({ pressed }) => ({
                  paddingHorizontal: 10,
                  height: 26,
                  borderRadius: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? palette.pressed : palette.danger,
                  opacity: dispatching ? 0.5 : 1,
                })}
              >
                <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>
                  {dispatching ? "处理中…" : teamDispatchError.retryLabel}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {/* Orca 密度底部输入栏 */}
          <View
            style={{
              marginBottom: 16,
              borderWidth: 1,
              borderColor: palette.guide,
              borderRadius: 12,
              padding: 10,
              backgroundColor: palette.surface,
              gap: 8,
            }}
          >
            <TextInput
              value={promptDraft}
              onChangeText={setPromptDraft}
              multiline
              placeholder={`给 ${team.name} 发消息，可点上方 @成员 提及协同角色...`}
              placeholderTextColor={palette.muted}
              style={{
                minHeight: 44,
                maxHeight: 120,
                color: palette.foreground,
                fontSize: 13,
              }}
            />
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ color: palette.muted, fontSize: 11 }}>
                {leadBot ? `协调入口：${leadBot.name}` : "小队协同会话"}
              </Text>
              <Pressable
                testID="team-chat-send-btn"
                accessibilityRole="button"
                accessibilityLabel="发送小队消息"
                disabled={dispatching || !promptDraft.trim()}
                onPress={() => void handleStartTeamConversation()}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 12,
                  height: 30,
                  borderRadius: 8,
                  backgroundColor: pressed ? palette.pressed : palette.accent,
                  opacity: dispatching || !promptDraft.trim() ? 0.45 : 1,
                })}
              >
                <Icon name="Send" size={12} color={palette.accentForeground} />
                <Text style={{ color: palette.accentForeground, fontSize: 12, fontWeight: "600" }}>
                  {dispatching ? "派发中…" : "发送"}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}

      {activeTab === "graph" && topology ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            maxWidth: 920,
            width: "100%",
            alignSelf: "center",
            padding: layout.compact ? 14 : 24,
            gap: 16,
          }}
        >
          {/* 拓扑模式切换行（紧凑单行） */}
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <Text style={{ color: palette.foreground, fontSize: 14, fontWeight: "600" }}>
              团队协作图谱
            </Text>
            <View style={{ flexDirection: "row", gap: 6 }}>
              {(["hub-spoke", "pipeline", "review-loop"] as const).map((mode) => {
                const active = team.topologyMode === mode;
                return (
                  <Pressable
                    key={mode}
                    accessibilityRole="button"
                    onPress={() => void handleSwitchTopologyMode(mode)}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: active ? palette.accent : palette.guide,
                      backgroundColor: active ? palette.selected : palette.hover,
                    }}
                  >
                    <Text style={{ color: active ? palette.accent : palette.foreground, fontSize: 12, fontWeight: active ? "600" : "400" }}>
                      {TOPOLOGY_LABELS[mode]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* 主区交互式协作图谱画布：队长节点 -> 有向协作边 -> 执行成员节点 */}
          <View
            testID="team-topology-graph"
            style={{
              borderWidth: 1,
              borderColor: palette.guide,
              borderRadius: 12,
              backgroundColor: palette.surface,
              padding: 20,
              gap: 18,
              alignItems: "center",
            }}
          >
            {topology.leadNode ? (
              <GraphBotNodeCard
                node={topology.leadNode}
                selected={selectedNodeId === topology.leadNode.botId}
                palette={palette}
                onPress={() => setSelectedNodeId(topology.leadNode!.botId)}
                onOpenDetail={() => {
                  const b = botById.get(topology.leadNode!.botId);
                  if (b) setDrawerBot(b);
                }}
              />
            ) : null}

            {/* V3 P1-4：清晰的垂直树状拓扑连接（顶部队长 -> 清晰竖干 -> 独立关系胶囊行 -> 8px 净空 -> 下方干净分叉连线 -> 执行成员卡，0 穿字 0 断裂） */}
            {topology.memberNodes.length > 0 ? (() => {
              const lineColor = withHexAlpha(palette.foreground, palette.dark ? 0.34 : 0.24);
              const isMultiMembers = topology.memberNodes.length > 1;
              return (
                <View style={{ alignItems: "center", width: "100%" }}>
                  {/* 1. 队长节点向下的清晰主干竖线 */}
                  <View
                    testID="team-graph-trunk-top"
                    style={{ width: 2, height: 18, backgroundColor: lineColor, borderRadius: 1 }}
                  />

                  {/* 2. 独立成行的协作关系说明胶囊（绝无任何线条横穿文字或胶囊） */}
                  {topology.edges.length > 0 ? (
                    <View
                      testID="team-graph-edge-pills"
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        justifyContent: "center",
                        gap: 8,
                        marginTop: 6,
                        marginBottom: 8,
                      }}
                    >
                      {topology.edges.map((edge) => {
                        const fromName = botById.get(edge.fromBotId)?.name ?? edge.fromBotId;
                        const toName = botById.get(edge.toBotId)?.name ?? edge.toBotId;
                        const highlighted =
                          selectedNodeId !== null &&
                          (edge.fromBotId === selectedNodeId || edge.toBotId === selectedNodeId);
                        return (
                          <View
                            key={edge.id}
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 5,
                              paddingHorizontal: 10,
                              paddingVertical: 4,
                              borderRadius: 999,
                              borderWidth: 1,
                              borderColor: highlighted ? palette.accent : palette.guide,
                              backgroundColor: highlighted ? palette.selected : palette.background,
                            }}
                          >
                            <Text style={{ color: palette.foreground, fontSize: 11, fontWeight: "500" }}>
                              {fromName}
                            </Text>
                            <Icon name="ArrowRight" size={11} color={highlighted ? palette.accent : palette.muted} />
                            <Text style={{ color: palette.foreground, fontSize: 11, fontWeight: "500" }}>
                              {toName}
                            </Text>
                            <Text style={{ color: palette.muted, fontSize: 10 }}>· {edge.label}</Text>
                          </View>
                        );
                      })}
                    </View>
                  ) : null}

                  {/* 3. 胶囊下方分支连线：单成员/紧凑窄屏清晰垂直流（390px 零横向溢出）；宽屏多成员垂直短干 -> 干净水平横梁 -> 各成员顶部垂直下拉连线 */}
                  {isMultiMembers && !layout.compact ? (
                    <View
                      testID="team-graph-multi-branch"
                      style={{ alignItems: "center", width: "100%" }}
                    >
                      <View style={{ width: 2, height: 12, backgroundColor: lineColor }} />
                      <View
                        style={{
                          flexDirection: "row",
                          flexWrap: "wrap",
                          justifyContent: "center",
                          alignItems: "flex-start",
                          width: "100%",
                        }}
                      >
                        {topology.memberNodes.map((node, idx) => {
                          const isFirst = idx === 0;
                          const isLast = idx === topology.memberNodes.length - 1;
                          return (
                            <View
                              key={node.botId}
                              style={{
                                alignItems: "center",
                                paddingHorizontal: 7,
                                marginBottom: 10,
                              }}
                            >
                              {/* 当前成员列顶部的横梁片段 + 垂直下拉支线 */}
                              <View style={{ width: "100%", height: 16, alignItems: "center", position: "relative" }}>
                                <View
                                  style={{
                                    position: "absolute",
                                    top: 0,
                                    left: isFirst ? "50%" : -7,
                                    right: isLast ? "50%" : -7,
                                    height: 2,
                                    backgroundColor: lineColor,
                                  }}
                                />
                                <View
                                  style={{
                                    width: 2,
                                    height: 16,
                                    backgroundColor: lineColor,
                                  }}
                                />
                              </View>
                              <GraphBotNodeCard
                                node={node}
                                selected={selectedNodeId === node.botId}
                                palette={palette}
                                onPress={() => setSelectedNodeId(node.botId)}
                                onOpenDetail={() => {
                                  const b = botById.get(node.botId);
                                  if (b) setDrawerBot(b);
                                }}
                              />
                            </View>
                          );
                        })}
                      </View>
                    </View>
                  ) : (
                    <View
                      testID="team-graph-single-branch"
                      style={{ alignItems: "center", width: "100%", gap: 10 }}
                    >
                      <View style={{ width: 2, height: 18, backgroundColor: lineColor, borderRadius: 1 }} />
                      {topology.memberNodes.map((node) => (
                        <GraphBotNodeCard
                          key={node.botId}
                          node={node}
                          selected={selectedNodeId === node.botId}
                          compact={layout.compact}
                          palette={palette}
                          onPress={() => setSelectedNodeId(node.botId)}
                          onOpenDetail={() => {
                            const b = botById.get(node.botId);
                            if (b) setDrawerBot(b);
                          }}
                        />
                      ))}
                    </View>
                  )}
                </View>
              );
            })() : (
              <Text style={{ color: palette.muted, fontSize: 12 }}>
                前往「成员」Tab 添加更多成员 Bot 即可形成协作拓扑
              </Text>
            )}
          </View>
        </ScrollView>
      ) : null}

      {activeTab === "members" ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            maxWidth: 820,
            width: "100%",
            alignSelf: "center",
            padding: layout.compact ? 14 : 24,
            gap: 10,
          }}
        >
          <Text style={{ color: palette.foreground, fontSize: 14, fontWeight: "600" }}>
            小队成员（{team.memberBotIds.length}）
          </Text>
          {bots.map((bot) => {
            const inTeam = team.memberBotIds.includes(bot.id);
            const isLead = inTeam && team.leadBotId === bot.id;
            return (
              <View
                key={bot.id}
                style={{
                  flexDirection: "row",
                  flexWrap: layout.compact ? "wrap" : "nowrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: inTeam ? palette.guide : `${palette.guide}88`,
                  backgroundColor: inTeam ? palette.surface : palette.background,
                  opacity: inTeam ? 1 : 0.72,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
                  <View
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 8,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: `${bot.accentColor}22`,
                    }}
                  >
                    <Text style={{ color: bot.accentColor, fontSize: 11, fontWeight: "700" }}>
                      {bot.badgeText || bot.name.slice(0, 2)}
                    </Text>
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text style={{ color: palette.foreground, fontSize: 13, fontWeight: "600" }} numberOfLines={1}>
                        {bot.name}
                      </Text>
                      {isLead ? (
                        <Text style={{ color: palette.accent, fontSize: 11, fontWeight: "600" }}>队长</Text>
                      ) : null}
                    </View>
                    <Text style={{ color: palette.muted, fontSize: 12 }} numberOfLines={1}>
                      {bot.subtitle || "未填写职责"}
                    </Text>
                  </View>
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  {inTeam && !isLead ? (
                    <Pressable
                      onPress={() => void handleSetLead(bot.id)}
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: palette.guide,
                      }}
                    >
                      <Text style={{ color: palette.foreground, fontSize: 11 }}>设为队长</Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    onPress={() => setDrawerBot(bot)}
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 6,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: palette.hover,
                    }}
                  >
                    <Icon name="Ellipsis" size={14} color={palette.muted} />
                  </Pressable>
                  <Pressable
                    onPress={() => void handleToggleMember(bot.id)}
                    style={{
                      paddingHorizontal: 9,
                      paddingVertical: 4,
                      borderRadius: 6,
                      backgroundColor: inTeam ? palette.hover : palette.accent,
                    }}
                  >
                    <Text
                      style={{
                        color: inTeam ? palette.muted : palette.accentForeground,
                        fontSize: 11,
                        fontWeight: "600",
                      }}
                    >
                      {inTeam ? "移出" : "加入"}
                    </Text>
                  </Pressable>
                </View>
              </View>
            );
          })}
        </ScrollView>
      ) : null}

      {activeTab === "runs" ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            maxWidth: 820,
            width: "100%",
            alignSelf: "center",
            padding: layout.compact ? 14 : 24,
            gap: 8,
          }}
        >
          <Text style={{ color: palette.foreground, fontSize: 14, fontWeight: "600" }}>
            运行记录（{teamRuns.length}）
          </Text>
          {teamRuns.length === 0 ? (
            <View
              style={{
                borderWidth: 1,
                borderColor: palette.guide,
                borderRadius: 10,
                padding: 20,
                alignItems: "center",
                gap: 4,
              }}
            >
              <Text style={{ color: palette.muted, fontSize: 13 }}>暂无运行记录</Text>
              <Text style={{ color: palette.muted, fontSize: 12 }}>
                在「对话」Tab 发送任务后会自动记录每次协同派发
              </Text>
            </View>
          ) : (
            teamRuns.map((run) => (
              <Pressable
                key={run.id}
                onPress={() => handleOpenAgent(run.agentId ?? team.mainAgentId)}
                style={({ pressed }) => ({
                  borderWidth: 1,
                  borderColor: palette.guide,
                  borderRadius: 10,
                  padding: 12,
                  backgroundColor: pressed ? palette.pressed : palette.surface,
                  gap: 4,
                })}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ color: palette.foreground, fontSize: 13, fontWeight: "600", flex: 1 }} numberOfLines={1}>
                    {run.title}
                  </Text>
                  <RunStatusPill status={run.status} palette={palette} />
                </View>
                <Text style={{ color: palette.muted, fontSize: 11 }}>
                  {`${run.startedAt.replace("T", " ").slice(0, 16)}${run.summary ? ` · ${run.summary}` : ""}`}
                </Text>
              </Pressable>
            ))
          )}
        </ScrollView>
      ) : null}

      <BotDetailDrawer
        open={Boolean(drawerBot)}
        bot={drawerBot}
        hostId={host.id}
        sessionCount={0}
        migratedCount={0}
        palette={palette}
        onClose={() => setDrawerBot(null)}
        onNewSession={(b) => {
          setActiveTab("chat");
          setPromptDraft(`@${b.name} `);
        }}
        onOpenFullConfig={(target, b) => {
          const openUrl = (pluginClient as { openExternalUrl?: (url: string) => Promise<void> }).openExternalUrl;
          if (target.kind === "external-paseo-url" && typeof openUrl === "function") {
            void openUrl(target.url).catch(() => {
              onOpenBotConfig?.(b.id);
            });
          } else {
            onOpenBotConfig?.(b.id);
          }
        }}
      />
    </View>
  );
}

function GraphBotNodeCard({
  node,
  selected,
  compact = false,
  palette,
  onPress,
  onOpenDetail,
}: {
  readonly node: ReturnType<typeof deriveTeamTopology>["memberNodes"][number];
  readonly selected: boolean;
  readonly compact?: boolean;
  readonly palette: AtriumPalette;
  readonly onPress: () => void;
  readonly onOpenDetail: () => void;
}) {
  return (
    <Pressable
      testID={`team-graph-node-${node.botId}`}
      onPress={onPress}
      style={{
        minWidth: compact ? 0 : 180,
        width: compact ? "100%" : undefined,
        maxWidth: compact ? 300 : 230,
        borderRadius: 10,
        borderWidth: selected || node.isLead ? 1.5 : 1,
        borderColor: selected ? palette.accent : node.isLead ? `${node.accentColor}88` : palette.guide,
        backgroundColor: selected ? palette.selected : palette.background,
        padding: 12,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: 26,
              height: 26,
              borderRadius: 7,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: `${node.accentColor}22`,
            }}
          >
            <Text style={{ color: node.accentColor, fontSize: 10, fontWeight: "700" }}>
              {node.badgeText}
            </Text>
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: palette.foreground, fontSize: 13, fontWeight: "600" }} numberOfLines={1}>
              {node.name}
            </Text>
            <Text style={{ color: palette.muted, fontSize: 10 }}>{node.roleLabel}</Text>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`查看 ${node.name} 详情`}
          onPress={(e) => {
            e.stopPropagation();
            onOpenDetail();
          }}
          style={{
            width: 22,
            height: 22,
            borderRadius: 5,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: palette.hover,
          }}
        >
          <Icon name="Ellipsis" size={12} color={palette.muted} />
        </Pressable>
      </View>
      <Text style={{ color: palette.muted, fontSize: 11 }} numberOfLines={2}>
        {node.subtitle || "协同成员"}
      </Text>
    </Pressable>
  );
}

function RunStatusPill({
  status,
  palette,
}: {
  readonly status: "running" | "completed" | "attention" | "failed";
  readonly palette: AtriumPalette;
}) {
  const map = {
    running: { label: "运行中", color: palette.accent },
    completed: { label: "已完成", color: palette.success },
    attention: { label: "需关注", color: palette.warning },
    failed: { label: "失败", color: palette.danger },
  } as const;
  const spec = map[status];
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 999,
        backgroundColor: `${spec.color}1A`,
      }}
    >
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: spec.color }} />
      <Text style={{ color: spec.color, fontSize: 11, fontWeight: "600" }}>{spec.label}</Text>
    </View>
  );
}
