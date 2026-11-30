import { useCallback, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginAgentSnapshot, PluginTheme, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import * as pluginClient from "@getpaseo/plugin/client";
import {
  useAgents,
  usePaseo,
  useProjects,
  useRpc,
  useSubscription,
  useWorkspaces,
  type AgentRef,
  type PluginHostSummary,
  type PluginSidebarViewProps,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { listMultiRepoWorkspacesRpc, watchSummarySubscription } from "../../shared/rpc";
import type { MultiRepoMeta, RepoBinding, RepoSummary, WorkspaceSummary } from "../../shared/schema";
import {
  MULTI_REPO_WORKSPACES_QUERY_KEY,
  canOpenWorkspaceChangesPanel,
  hasRepoTopologyChanged,
} from "../changes/diff-model";
import {
  collapseAllSubAgents,
  expandAllSubAgents,
  setFocusedRepo,
  toggleMultiWorkspace,
  toggleParentAgent,
  toggleProject,
  useUiStore,
} from "../store/ui-store";
import { ArchiveConfirmModal } from "../wizard/ArchiveConfirmModal";
import { AttachRepoModal } from "../wizard/AttachRepoModal";
import { basenameOfPath } from "../wizard/repo-utils";
import {
  CONNECT,
  PROJECT,
  ProviderMark,
  ProjectConnectorStub,
  ROW,
  StatusRing,
  TITLE_LINE,
  TreeConnectors,
  WorktreeBadge,
  WorktreeBar,
  DiffStat,
  agentBucket,
  createAtriumPalette,
  mostUrgent,
  slotX,
  withHexAlpha,
  worktreeColor,
  workspaceBucket,
  type AtriumPalette,
  type Bucket,
} from "./atrium-primitives";
import {
  buildAgentForest,
  collectParentAgentIds,
  formatSubSessionCaption,
  matchAgentRepoAlias,
  matchesSearchFilter,
  resolveCurrentHostId,
  splitMultiAndSingleWorkspaces,
  toHostScopedKey,
  type AgentLike,
  type AgentTreeNode,
  type SingleProjectGroup,
  type WorkspaceLike,
} from "./sidebar-model";

const EMPTY_HOSTS: readonly PluginHostSummary[] = [];
/**
 * 运行时安全读取宿主注入的 `useHosts`（`dist/client/index.js` 未直接导出，避免 tsx ESM 报错）。
 */
const useSafeHosts: () => readonly PluginHostSummary[] =
  typeof (pluginClient as { useHosts?: unknown }).useHosts === "function"
    ? (pluginClient as unknown as { useHosts: () => readonly PluginHostSummary[] }).useHosts
    : () => EMPTY_HOSTS;

export interface MultiRepoSidebarProps extends PluginSidebarViewProps {
  readonly onOpenCreateScreen: () => void;
  readonly onOpenChangesPanel?: (workspaceId: string) => void;
}

interface SidebarWorkspaceItem extends WorkspaceLike {
  readonly ref: WorkspaceRef;
  readonly createdAt: string | null;
}

interface SidebarAgentItem extends AgentLike {
  readonly ref: AgentRef;
  readonly createdAt: string;
}

interface WorkspaceActionTarget {
  readonly workspace: SidebarWorkspaceItem;
  readonly meta: MultiRepoMeta;
}

const visibleWorkspace = (w: PluginWorkspaceSnapshot) => !w.background && !w.archivingAt;
const visibleAgent = (a: PluginAgentSnapshot) => !a.background;

function computeTreeUrgentBucket<A extends SidebarAgentItem>(
  nodes: readonly AgentTreeNode<A>[],
  includeSelf = true,
): Bucket {
  const buckets: Bucket[] = [];
  const walk = (list: readonly AgentTreeNode<A>[], isRootLevel: boolean) => {
    for (const node of list) {
      if (!isRootLevel || includeSelf) {
        buckets.push(agentBucket(node.agent));
      }
      if (node.children.length > 0) {
        walk(node.children, false);
      }
    }
  };
  walk(nodes, true);
  return mostUrgent(...buckets);
}

function SubAgentBranch<A extends SidebarAgentItem>({
  node,
  depth,
  continues,
  last,
  parentWorktreeKey,
  multiRepos,
  expandedParentAgents,
  activeAgentKey,
  palette,
  onOpenAgent,
}: {
  readonly node: AgentTreeNode<A>;
  readonly depth: number;
  readonly continues: readonly boolean[];
  readonly last: boolean;
  readonly parentWorktreeKey: string;
  readonly multiRepos?: readonly RepoBinding[];
  readonly expandedParentAgents: Readonly<Record<string, true>>;
  readonly activeAgentKey: string | null;
  readonly palette: AtriumPalette;
  readonly onOpenAgent: (ref: AgentRef) => void;
}) {
  const { agent, children, descendantCount, runningDescendantCount } = node;
  const expanded = Boolean(expandedParentAgents[node.key]);
  const active = activeAgentKey === node.key;
  // S1-cli: 优先读 metadata.multiRepoRepoAlias 与 labels["paseo.multi-repo.repo-alias"]，再回退 cwd 前缀匹配
  const repoAlias = multiRepos ? matchAgentRepoAlias(agent, multiRepos) : null;
  const caption = formatSubSessionCaption({
    total: descendantCount,
    running: runningDescendantCount,
    expanded,
  });
  const urgentBelow = !expanded ? computeTreeUrgentBucket(children, true) : "done";
  const bucket = mostUrgent(agentBucket(agent), urgentBelow);
  const childContinues = useMemo(() => [...continues, !last], [continues, last]);
  const sameWorktreeAsParent =
    Boolean(agent.cwd) && Boolean(parentWorktreeKey) && agent.cwd === parentWorktreeKey;

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`打开子会话 ${agent.title ?? agent.provider}`}
        onPress={() => onOpenAgent(agent.ref)}
        style={({ pressed }) => ({
          minHeight: ROW.minHeight,
          paddingVertical: ROW.paddingVertical,
          paddingLeft: slotX(depth),
          paddingRight: 12,
          borderRadius: 8,
          marginBottom: ROW.gap,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          backgroundColor: active
            ? palette.selected
            : pressed
              ? palette.pressed
              : "transparent",
        })}
      >
        <TreeConnectors continues={continues} last={last} color={palette.guide} />
        {descendantCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? "折叠下级会话" : "展开下级会话"}
            // 窄按钮补足 40x44px 触控热区，改善移动端点击体验
            hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
            onPress={(e) => {
              e.stopPropagation();
              toggleParentAgent(node.key);
            }}
            style={{ width: 16, height: TITLE_LINE, alignItems: "center", justifyContent: "center" }}
          >
            <Icon
              name={expanded ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={palette.muted}
            />
          </Pressable>
        ) : null}
        <ProviderMark provider={agent.provider} palette={palette} />
        <View style={{ flex: 1, minWidth: 0, gap: ROW.lineGap }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                minWidth: 0,
                color: palette.foreground,
                fontSize: 13,
                lineHeight: TITLE_LINE,
                opacity: active ? 1 : 0.88,
              }}
            >
              {agent.title?.trim() || agent.provider}
            </Text>
            {repoAlias ? (
              <View
                style={{
                  borderRadius: 4,
                  borderWidth: 1,
                  borderColor: palette.guide,
                  backgroundColor: palette.hover,
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                }}
              >
                <Text numberOfLines={1} style={{ fontSize: 11, color: palette.accent }}>
                  [{repoAlias}]
                </Text>
              </View>
            ) : (
              <Icon
                name={sameWorktreeAsParent ? "GitBranch" : "FolderGit2"}
                size={12}
                color={
                  sameWorktreeAsParent
                    ? palette.muted
                    : worktreeColor(agent.cwd || agent.id, palette)
                }
              />
            )}
            <StatusRing bucket={bucket} palette={palette} />
          </View>
          {caption ? (
            <Pressable
              hitSlop={8}
              onPress={(e) => {
                e.stopPropagation();
                toggleParentAgent(node.key);
              }}
            >
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 12,
                  color: runningDescendantCount > 0 ? palette.running : palette.muted,
                }}
              >
                {caption}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </Pressable>

      {expanded
        ? children.map((child, index) => (
            <SubAgentBranch
              key={child.key}
              node={child}
              depth={depth + 1}
              continues={childContinues}
              last={index === children.length - 1}
              parentWorktreeKey={agent.cwd}
              multiRepos={multiRepos}
              expandedParentAgents={expandedParentAgents}
              activeAgentKey={activeAgentKey}
              palette={palette}
              onOpenAgent={onOpenAgent}
            />
          ))
        : null}
    </View>
  );
}

function MultiRepoWorkspaceSection({
  workspace,
  meta,
  agentForest,
  collapsed,
  focusedRepoId,
  expandedParentAgents,
  activeWorkspaceKey,
  activeAgentKey,
  palette,
  onOpenWorkspace,
  onOpenAgent,
  onOpenActionMenu,
}: {
  readonly workspace: SidebarWorkspaceItem;
  readonly meta: MultiRepoMeta;
  readonly agentForest: readonly AgentTreeNode<SidebarAgentItem>[];
  readonly collapsed: boolean;
  readonly focusedRepoId: string | null;
  readonly expandedParentAgents: Readonly<Record<string, true>>;
  readonly activeWorkspaceKey: string | null;
  readonly activeAgentKey: string | null;
  readonly palette: AtriumPalette;
  readonly onOpenWorkspace: (ref: WorkspaceRef) => void;
  readonly onOpenAgent: (ref: AgentRef) => void;
  readonly onOpenActionMenu: (target: WorkspaceActionTarget) => void;
}) {
  const queryClient = useQueryClient();
  const workspaceKey = toHostScopedKey(workspace.hostId, workspace.id);
  const [liveSummary, setLiveSummary] = useState<WorkspaceSummary | null>(null);

  useSubscription(
    watchSummarySubscription,
    { workspaceId: workspace.id },
    useCallback(
      (event: WorkspaceSummary) => {
        if (event.workspaceId !== workspace.id) return;
        setLiveSummary(event);
        // S5-cli: 实时推送的子仓列表发生新增/移除/替换时，失效共享前缀以同步最新拓扑
        if (
          hasRepoTopologyChanged(
            meta.repos.map((r) => r.id),
            event.repos.map((r) => r.repoId),
          )
        ) {
          void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        }
      },
      [meta.repos, queryClient, workspace.id],
    ),
  );

  const summaryByRepoId = useMemo(() => {
    const map = new Map<string, RepoSummary>();
    if (liveSummary) {
      for (const repo of liveSummary.repos) {
        map.set(repo.repoId, repo);
      }
    }
    return map;
  }, [liveSummary]);

  const totalAdditions = liveSummary?.totalAdditions ?? workspace.diffStat?.additions ?? null;
  const totalDeletions = liveSummary?.totalDeletions ?? workspace.diffStat?.deletions ?? null;
  const totalChangedFiles = liveSummary?.totalChangedFiles ?? 0;

  const isWorkspaceActive = activeWorkspaceKey === workspaceKey && !activeAgentKey;
  const barColor = worktreeColor(meta.rootDir || workspaceKey, palette);
  const forestUrgency = computeTreeUrgentBucket(agentForest, true);
  const overallBucket = mostUrgent(workspaceBucket(workspace.indicator), forestUrgency);
  const displayTitle = workspace.title?.trim() || meta.slug || workspace.name;

  return (
    <View style={{ marginBottom: 10 }}>
      {/* L1 多仓工作区行 */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`多仓工作区 ${displayTitle}`}
        onPress={() => onOpenWorkspace(workspace.ref)}
        style={({ pressed }) => ({
          minHeight: ROW.minHeight,
          paddingVertical: ROW.paddingVertical,
          paddingLeft: 10,
          paddingRight: 8,
          borderRadius: 8,
          marginBottom: ROW.gap,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          backgroundColor: isWorkspaceActive
            ? palette.selected
            : pressed
              ? palette.pressed
              : palette.hover,
        })}
      >
        <WorktreeBar color={barColor} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={collapsed ? "展开多仓工作区" : "折叠多仓工作区"}
          // 窄按钮补足 40x44px 触控热区，改善移动端点击体验
          hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
          onPress={(e) => {
            e.stopPropagation();
            toggleMultiWorkspace(workspaceKey);
          }}
          style={{ width: 16, height: TITLE_LINE, alignItems: "center", justifyContent: "center" }}
        >
          <Icon
            name={collapsed ? "ChevronRight" : "ChevronDown"}
            size={14}
            color={palette.muted}
          />
        </Pressable>
        <Icon name="Layers" size={14} color={barColor} />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 0,
            color: palette.foreground,
            fontSize: 14,
            fontWeight: "600",
            lineHeight: TITLE_LINE,
          }}
        >
          {displayTitle}
        </Text>
        <View
          style={{
            borderRadius: 999,
            borderWidth: 1,
            borderColor: palette.guide,
            backgroundColor: palette.background,
            paddingHorizontal: 6,
            paddingVertical: 1,
          }}
        >
          <Text style={{ fontSize: 11, color: palette.muted, fontVariant: ["tabular-nums"] }}>
            {meta.repos.length} repos
          </Text>
        </View>
        <DiffStat additions={totalAdditions} deletions={totalDeletions} palette={palette} />
        {totalChangedFiles > 0 ? (
          <View
            style={{
              borderRadius: 4,
              backgroundColor: withHexAlpha(palette.warning, 0.16),
              paddingHorizontal: 4,
              paddingVertical: 1,
            }}
          >
            <Text style={{ fontSize: 10, color: palette.warning, fontVariant: ["tabular-nums"] }}>
              {totalChangedFiles}M
            </Text>
          </View>
        ) : null}
        <StatusRing bucket={overallBucket} palette={palette} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`多仓工作区 ${displayTitle} 操作菜单`}
          // 22x22 按钮补足至 44x44px 触控热区，防止移动端难以点击
          hitSlop={11}
          onPress={(e) => {
            e.stopPropagation();
            onOpenActionMenu({ workspace, meta });
          }}
          style={({ pressed }) => ({
            width: 22,
            height: 22,
            borderRadius: 5,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? palette.pressed : "transparent",
          })}
        >
          <Icon name="MoreHorizontal" size={14} color={palette.muted} />
        </Pressable>
      </Pressable>

      {/* L2 子仓库列表 + L2/L3 父子 Agent 会话树 */}
      {!collapsed ? (
        <View style={{ paddingLeft: 6 }}>
          {meta.repos.map((repo) => {
            const liveRepo = summaryByRepoId.get(repo.id);
            const branchName = liveRepo?.branch ?? repo.branch;
            const changedFiles = liveRepo?.changedFiles ?? 0;
            const repoColor = worktreeColor(repo.worktreePath || repo.id, palette);
            const isFocused = focusedRepoId === repo.id;

            return (
              <Pressable
                key={repo.id}
                accessibilityRole="button"
                accessibilityLabel={`子仓 ${repo.alias} 分支 ${branchName}`}
                onPress={() => {
                  setFocusedRepo(workspaceKey, repo.id);
                  onOpenWorkspace(workspace.ref);
                }}
                style={({ pressed }) => ({
                  minHeight: 30,
                  paddingVertical: 5,
                  paddingLeft: 20,
                  paddingRight: 10,
                  borderRadius: 6,
                  marginBottom: 2,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  backgroundColor: isFocused
                    ? palette.selected
                    : pressed
                      ? palette.pressed
                      : "transparent",
                })}
              >
                <Icon name="FolderGit2" size={13} color={repoColor} />
                <Text
                  numberOfLines={1}
                  style={{
                    color: palette.foreground,
                    fontSize: 13,
                    fontWeight: isFocused ? "600" : "500",
                    flexShrink: 1,
                    minWidth: 0,
                  }}
                >
                  {repo.alias}
                </Text>
                <View
                  style={{
                    flexShrink: 2,
                    minWidth: 28,
                    maxWidth: 130,
                    paddingHorizontal: 5,
                    paddingVertical: 1,
                    borderRadius: 4,
                    borderWidth: 1,
                    borderColor: withHexAlpha(repoColor, 0.55),
                    backgroundColor: withHexAlpha(repoColor, palette.dark ? 0.14 : 0.08),
                  }}
                >
                  <Text numberOfLines={1} style={{ fontSize: 11, color: repoColor }}>
                    {branchName}
                  </Text>
                </View>
                <View style={{ flex: 1 }} />
                {changedFiles > 0 ? (
                  <View
                    style={{
                      borderRadius: 4,
                      backgroundColor: withHexAlpha(palette.warning, 0.16),
                      paddingHorizontal: 5,
                      paddingVertical: 1,
                    }}
                  >
                    <Text
                      style={{ fontSize: 11, color: palette.warning, fontVariant: ["tabular-nums"] }}
                    >
                      {changedFiles} 变更
                    </Text>
                  </View>
                ) : null}
                {liveRepo ? (
                  <DiffStat
                    additions={liveRepo.additions}
                    deletions={liveRepo.deletions}
                    palette={palette}
                  />
                ) : null}
              </Pressable>
            );
          })}

          {agentForest.map((node) => {
            const { agent, children, descendantCount, runningDescendantCount } = node;
            const expanded = Boolean(expandedParentAgents[node.key]);
            const active = activeAgentKey === node.key;
            // S1-cli: 统一走 matchAgentRepoAlias 读取 metadata / labels / cwd 前缀
            const repoAlias = matchAgentRepoAlias(agent, meta.repos);
            const caption = formatSubSessionCaption({
              total: descendantCount,
              running: runningDescendantCount,
              expanded,
            });
            const urgentBelow = !expanded ? computeTreeUrgentBucket(children, true) : "done";
            const bucket = mostUrgent(agentBucket(agent), urgentBelow);

            return (
              <View key={node.key}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`会话 ${agent.title ?? agent.provider}`}
                  onPress={() => onOpenAgent(agent.ref)}
                  style={({ pressed }) => ({
                    minHeight: ROW.minHeight,
                    paddingVertical: ROW.paddingVertical,
                    paddingLeft: 18,
                    paddingRight: 10,
                    borderRadius: 8,
                    marginBottom: ROW.gap,
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: 8,
                    backgroundColor: active
                      ? palette.selected
                      : pressed
                        ? palette.pressed
                        : "transparent",
                  })}
                >
                  {descendantCount > 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={expanded ? "折叠下级会话" : "展开下级会话"}
                      // 窄按钮补足 40x44px 触控热区，改善移动端点击体验
                      hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
                      onPress={(e) => {
                        e.stopPropagation();
                        toggleParentAgent(node.key);
                      }}
                      style={{
                        width: 16,
                        height: TITLE_LINE,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Icon
                        name={expanded ? "ChevronDown" : "ChevronRight"}
                        size={14}
                        color={palette.muted}
                      />
                    </Pressable>
                  ) : null}
                  <ProviderMark provider={agent.provider} palette={palette} />
                  <View style={{ flex: 1, minWidth: 0, gap: ROW.lineGap }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          color: palette.foreground,
                          fontSize: 13,
                          lineHeight: TITLE_LINE,
                          opacity: active ? 1 : 0.9,
                        }}
                      >
                        {agent.title?.trim() || agent.provider}
                      </Text>
                      {repoAlias ? (
                        <View
                          style={{
                            borderRadius: 4,
                            borderWidth: 1,
                            borderColor: palette.guide,
                            backgroundColor: palette.hover,
                            paddingHorizontal: 5,
                            paddingVertical: 1,
                          }}
                        >
                          <Text numberOfLines={1} style={{ fontSize: 11, color: palette.accent }}>
                            [{repoAlias}]
                          </Text>
                        </View>
                      ) : null}
                      <StatusRing bucket={bucket} palette={palette} />
                    </View>
                    {caption ? (
                      <Pressable
                        hitSlop={8}
                        onPress={(e) => {
                          e.stopPropagation();
                          toggleParentAgent(node.key);
                        }}
                      >
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 12,
                            color: runningDescendantCount > 0 ? palette.running : palette.muted,
                          }}
                        >
                          {caption}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </Pressable>

                {expanded
                  ? children.map((child, index) => (
                      <SubAgentBranch
                        key={child.key}
                        node={child}
                        depth={1}
                        continues={[false]}
                        last={index === children.length - 1}
                        parentWorktreeKey={agent.cwd}
                        multiRepos={meta.repos}
                        expandedParentAgents={expandedParentAgents}
                        activeAgentKey={activeAgentKey}
                        palette={palette}
                        onOpenAgent={onOpenAgent}
                      />
                    ))
                  : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

function SingleWorkspaceRow({
  workspace,
  agentForest,
  last,
  expandedParentAgents,
  activeWorkspaceKey,
  activeAgentKey,
  palette,
  onOpenWorkspace,
  onOpenAgent,
}: {
  readonly workspace: SidebarWorkspaceItem;
  readonly agentForest: readonly AgentTreeNode<SidebarAgentItem>[];
  readonly last: boolean;
  readonly expandedParentAgents: Readonly<Record<string, true>>;
  readonly activeWorkspaceKey: string | null;
  readonly activeAgentKey: string | null;
  readonly palette: AtriumPalette;
  readonly onOpenWorkspace: (ref: WorkspaceRef) => void;
  readonly onOpenAgent: (ref: AgentRef) => void;
}) {
  const workspaceKey = toHostScopedKey(workspace.hostId, workspace.id);
  const isLinkedWorktree = workspace.kind === "worktree";
  const worktreeName = isLinkedWorktree
    ? workspace.name || basenameOfPath(workspace.directory)
    : null;
  const branchLabel = workspace.branch ?? "HEAD";
  const colorKey = workspace.directory || workspaceKey;

  // 单主 Agent 时完全复刻 `atrium` 的 3 行主会话卡片结构
  if (agentForest.length === 1) {
    const rootNode = agentForest[0]!;
    const { agent, children, descendantCount, runningDescendantCount } = rootNode;
    const expanded = Boolean(expandedParentAgents[rootNode.key]);
    const active =
      activeAgentKey === rootNode.key ||
      (activeWorkspaceKey === workspaceKey && !activeAgentKey);
    const caption = formatSubSessionCaption({
      total: descendantCount,
      running: runningDescendantCount,
      expanded,
    });
    const urgentBelow = !expanded ? computeTreeUrgentBucket(children, true) : "done";
    const bucket = mostUrgent(
      workspaceBucket(workspace.indicator),
      agentBucket(agent),
      urgentBelow,
    );
    const title = workspace.title?.trim() || agent.title?.trim() || workspace.name;

    return (
      <View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`打开会话 ${title}`}
          onPress={() => onOpenAgent(agent.ref)}
          style={({ pressed }) => ({
            minHeight: ROW.minHeight,
            paddingVertical: ROW.paddingVertical,
            paddingLeft: slotX(0),
            paddingRight: 12,
            borderRadius: 8,
            marginBottom: ROW.gap,
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 8,
            backgroundColor: active
              ? palette.selected
              : pressed
                ? palette.pressed
                : "transparent",
          })}
        >
          <TreeConnectors continues={[]} last={last && !expanded} color={palette.guide} />
          {isLinkedWorktree ? <WorktreeBar colorKey={colorKey} dark={palette.dark} /> : null}
          {descendantCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? "折叠下级会话" : "展开下级会话"}
              // 窄按钮补足 40x44px 触控热区，改善移动端点击体验
              hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
              onPress={(e) => {
                e.stopPropagation();
                toggleParentAgent(rootNode.key);
              }}
              style={{
                width: 16,
                height: TITLE_LINE,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon
                name={expanded ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={palette.muted}
              />
            </Pressable>
          ) : null}
          <ProviderMark provider={agent.provider} palette={palette} />
          <View style={{ flex: 1, minWidth: 0, gap: ROW.lineGap }}>
            {/* 第 1 行：折叠箭头 + Provider + 标题 + diffStat + StatusRing */}
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  minWidth: 0,
                  color: palette.foreground,
                  fontSize: 14,
                  lineHeight: TITLE_LINE,
                  opacity: active ? 1 : 0.85,
                }}
              >
                {title}
              </Text>
              <DiffStat
                additions={workspace.diffStat?.additions}
                deletions={workspace.diffStat?.deletions}
                palette={palette}
              />
              <StatusRing bucket={bucket} palette={palette} />
            </View>

            {/* 第 2 行：worktree 图标 + 分支名 + 圆角 worktree 名称药丸 */}
            {workspace.branch || isLinkedWorktree ? (
              <WorktreeBadge
                branch={branchLabel}
                worktreeName={worktreeName}
                colorKey={colorKey}
                tone={isLinkedWorktree ? "linked" : "quiet"}
                palette={palette}
              />
            ) : null}

            {/* 第 3 行：子会话状态副文案（默认折叠） */}
            {caption ? (
              <Pressable
                hitSlop={8}
                onPress={(e) => {
                  e.stopPropagation();
                  toggleParentAgent(rootNode.key);
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 12,
                    color: runningDescendantCount > 0 ? palette.running : palette.muted,
                  }}
                >
                  {caption}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </Pressable>

        {expanded
          ? children.map((child, index) => (
              <SubAgentBranch
                key={child.key}
                node={child}
                depth={1}
                continues={[!last]}
                last={index === children.length - 1}
                parentWorktreeKey={agent.cwd || workspace.directory}
                expandedParentAgents={expandedParentAgents}
                activeAgentKey={activeAgentKey}
                palette={palette}
                onOpenAgent={onOpenAgent}
              />
            ))
          : null}
      </View>
    );
  }

  // 空工作区或包含多个根 Agent 的工作区
  const active = activeWorkspaceKey === workspaceKey && !activeAgentKey;
  const title = workspace.title?.trim() || workspace.name;
  const urgentBelow = computeTreeUrgentBucket(agentForest, true);
  const overallBucket = mostUrgent(workspaceBucket(workspace.indicator), urgentBelow);

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`打开工作区 ${title}`}
        onPress={() => onOpenWorkspace(workspace.ref)}
        style={({ pressed }) => ({
          minHeight: ROW.minHeight,
          paddingVertical: ROW.paddingVertical,
          paddingLeft: slotX(0),
          paddingRight: 12,
          borderRadius: 8,
          marginBottom: ROW.gap,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          backgroundColor: active
            ? palette.selected
            : pressed
              ? palette.pressed
              : "transparent",
        })}
      >
        <TreeConnectors
          continues={[]}
          last={last && agentForest.length === 0}
          color={palette.guide}
        />
        {isLinkedWorktree ? <WorktreeBar colorKey={colorKey} dark={palette.dark} /> : null}
        <View style={{ width: 16, height: TITLE_LINE, alignItems: "center", justifyContent: "center" }}>
          <Icon name="FolderGit2" size={14} color={palette.muted} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: ROW.lineGap }}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                minWidth: 0,
                color: palette.foreground,
                fontSize: 14,
                lineHeight: TITLE_LINE,
                opacity: active ? 1 : 0.85,
              }}
            >
              {title}
            </Text>
            <DiffStat
              additions={workspace.diffStat?.additions}
              deletions={workspace.diffStat?.deletions}
              palette={palette}
            />
            <StatusRing bucket={overallBucket} palette={palette} />
          </View>
          {workspace.branch || isLinkedWorktree ? (
            <WorktreeBadge
              branch={branchLabel}
              worktreeName={worktreeName}
              colorKey={colorKey}
              tone={isLinkedWorktree ? "linked" : "quiet"}
              palette={palette}
            />
          ) : null}
        </View>
      </Pressable>

      {agentForest.map((rootNode, index) => (
        <SubAgentBranch
          key={rootNode.key}
          node={rootNode}
          depth={1}
          continues={[!last]}
          last={index === agentForest.length - 1}
          parentWorktreeKey={workspace.directory}
          expandedParentAgents={expandedParentAgents}
          activeAgentKey={activeAgentKey}
          palette={palette}
          onOpenAgent={onOpenAgent}
        />
      ))}
    </View>
  );
}

/**
 * Wave 3A-2 统一侧边栏（KanDev 多项目 3 级树 + Atrium 风格普通单仓会话，默认折叠全部子会话）。
 */
export function MultiRepoSidebar({
  theme,
  layout,
  active,
  navigation,
  onOpenCreateScreen,
  onOpenChangesPanel,
}: MultiRepoSidebarProps) {
  const palette = useMemo(() => createAtriumPalette(theme.colors), [theme.colors]);
  const uiState = useUiStore();
  const paseo = usePaseo();
  const configuredHosts = useSafeHosts();
  const listMultiRepoWorkspaces = useRpc(listMultiRepoWorkspacesRpc);
  const queryClient = useQueryClient();
  const toast = useToast();

  // S6: 通过直连 daemon 的 hosts.list().self.serverId 解析当前安装 Host ID（多 Host 未明时 fail-closed 返回 null）
  const hostDirectoryQuery = useQuery({
    queryKey: ["multiRepo", "hostDirectory"],
    queryFn: async () => {
      if (typeof paseo.hosts?.list !== "function") return null;
      return paseo.hosts.list();
    },
    staleTime: 60_000,
  });
  const currentHostId = useMemo(
    () =>
      resolveCurrentHostId({
        selfServerId: hostDirectoryQuery.data?.self?.serverId ?? null,
        hosts: hostDirectoryQuery.data?.hosts ?? configuredHosts,
      }),
    [configuredHosts, hostDirectoryQuery.data],
  );

  const [searchQuery, setSearchQuery] = useState("");
  const [menuTarget, setMenuTarget] = useState<WorkspaceActionTarget | null>(null);
  const [attachTarget, setAttachTarget] = useState<WorkspaceActionTarget | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<WorkspaceActionTarget | null>(null);

  // 借助 groupBy 投影从 SDK 公开 Hook 中实时提取完整工作区与 Agent 字段，严禁调用未导出内部 API
  const workspaceGroups = useWorkspaces({
    where: visibleWorkspace,
    orderBy: ["createdAt", "desc"],
    groupBy: (w) =>
      JSON.stringify({
        id: w.id,
        hostId: w.hostId,
        projectId: w.projectId,
        projectKey: w.project.key,
        projectDisplayName: w.projectDisplayName,
        projectRootPath: w.projectRootPath,
        directory: w.directory,
        kind: w.kind,
        name: w.name,
        title: w.title,
        branch: w.branch,
        indicator: w.indicator,
        diffStat: w.diffStat,
        createdAt: w.createdAt,
      }),
  });

  const workspaces = useMemo<SidebarWorkspaceItem[]>(() => {
    const items: SidebarWorkspaceItem[] = [];
    for (const group of workspaceGroups) {
      const ref = group.items[0];
      if (!ref) continue;
      try {
        const parsed = JSON.parse(group.key) as Omit<SidebarWorkspaceItem, "ref"> & {
          projectKey?: string;
        };
        items.push({
          ...parsed,
          ref,
          project: { key: parsed.projectKey ?? `${parsed.hostId}:${parsed.projectId}` },
        });
      } catch {
        // 忽略异常投影项
      }
    }
    return items;
  }, [workspaceGroups]);

  const agentGroups = useAgents({
    where: visibleAgent,
    orderBy: ["createdAt", "asc"],
    groupBy: (a) =>
      JSON.stringify({
        id: a.id,
        hostId: a.hostId,
        workspaceId: a.workspaceId,
        provider: a.provider,
        status: a.status,
        title: a.title,
        cwd: a.cwd,
        requiresAttention: a.requiresAttention,
        attentionReason: a.attentionReason,
        parentAgent: a.parentAgent ? { id: a.parentAgent.id, key: a.parentAgent.key } : null,
        parentAgentId: a.parentAgentId,
        labels: a.labels,
        // S1-cli: 透传 metadata 供侧边栏识别 multiRepoRepoAlias
        metadata: a.metadata,
        createdAt: a.createdAt,
      }),
  });

  const agents = useMemo<SidebarAgentItem[]>(() => {
    const items: SidebarAgentItem[] = [];
    for (const group of agentGroups) {
      const ref = group.items[0];
      if (!ref) continue;
      try {
        const parsed = JSON.parse(group.key) as Omit<SidebarAgentItem, "ref">;
        items.push({ ...parsed, ref });
      } catch {
        // 忽略异常投影项
      }
    }
    return items;
  }, [agentGroups]);

  const projectRefs = useProjects({ orderBy: ["displayName", "asc"] });
  const projectRefMap = useMemo(() => {
    const map = new Map<string, ProjectRef>();
    for (const ref of projectRefs) {
      // S6: 仅写入 host-qualified key，避免多 Host 同 projectId 相互覆盖
      map.set(toHostScopedKey(ref.hostId, ref.id), ref);
      map.set(ref.key, ref);
    }
    return map;
  }, [projectRefs]);

  // S6: 绝不把远端 Host 的 workspace ID 传给当前 Host 的 listMultiRepoWorkspacesRpc
  const currentHostWorkspaceIds = useMemo(
    () =>
      currentHostId
        ? workspaces
            .filter((w) => w.hostId === currentHostId)
            .map((w) => w.id)
            .sort()
        : [],
    [currentHostId, workspaces],
  );
  const workspaceIdsKey = useMemo(
    () => currentHostWorkspaceIds.join(","),
    [currentHostWorkspaceIds],
  );

  const multiRepoQuery = useQuery({
    queryKey: [
      ...MULTI_REPO_WORKSPACES_QUERY_KEY,
      "list",
      currentHostId ?? "unknown",
      workspaceIdsKey,
    ],
    queryFn: () => listMultiRepoWorkspaces({ workspaceIds: currentHostWorkspaceIds }),
    enabled: Boolean(currentHostId) && currentHostWorkspaceIds.length > 0,
    staleTime: 15_000,
  });

  const multiRepoMap = useMemo(() => {
    const map = new Map<string, MultiRepoMeta>();
    if (!currentHostId) return map;
    for (const item of multiRepoQuery.data?.workspaces ?? []) {
      map.set(toHostScopedKey(currentHostId, item.workspaceId), item.meta);
    }
    return map;
  }, [currentHostId, multiRepoQuery.data]);

  const { multiWorkspaces, singleGroups } = useMemo(
    () => splitMultiAndSingleWorkspaces(workspaces, multiRepoMap),
    [workspaces, multiRepoMap],
  );

  // 按 Host+工作区构建父子 Agent 森林，同时收集全部 Host-qualified 父节点键供顶部一键展开/折叠
  const { forestByWorkspace, allParentKeys } = useMemo(() => {
    const grouped = new Map<string, SidebarAgentItem[]>();
    for (const agent of agents) {
      const wsKey = toHostScopedKey(agent.hostId, agent.workspaceId);
      const list = grouped.get(wsKey);
      if (list) list.push(agent);
      else grouped.set(wsKey, [agent]);
    }
    const forests = new Map<string, readonly AgentTreeNode<SidebarAgentItem>[]>();
    const parentKeys: string[] = [];
    for (const [wsKey, wsAgents] of grouped) {
      const forest = buildAgentForest(wsAgents);
      forests.set(wsKey, forest);
      parentKeys.push(...collectParentAgentIds(forest));
    }
    return { forestByWorkspace: forests, allParentKeys: parentKeys };
  }, [agents]);

  const hasAnyExpanded = useMemo(
    () => allParentKeys.some((id) => Boolean(uiState.expandedParentAgents[id])),
    [allParentKeys, uiState.expandedParentAgents],
  );

  // 搜索过滤：匹配标题 / 分支 / 子仓 alias / 项目名 / 会话标题（严格按 hostId + workspaceId 关联会话）
  const filteredMultiWorkspaces = useMemo(() => {
    if (!searchQuery.trim()) return multiWorkspaces;
    return multiWorkspaces.filter(({ workspace, meta }) => {
      const wsAgents = agents.filter(
        (a) => a.hostId === workspace.hostId && a.workspaceId === workspace.id,
      );
      return matchesSearchFilter(searchQuery, [
        workspace.title,
        workspace.name,
        workspace.branch,
        meta.slug,
        ...meta.repos.flatMap((r) => [r.alias, r.branch]),
        ...wsAgents.map((a) => a.title),
      ]);
    });
  }, [agents, multiWorkspaces, searchQuery]);

  const filteredSingleGroups = useMemo(() => {
    if (!searchQuery.trim()) return singleGroups;
    const result: SingleProjectGroup<SidebarWorkspaceItem>[] = [];
    for (const group of singleGroups) {
      const projectMatched = matchesSearchFilter(searchQuery, [group.projectDisplayName]);
      const matchingWorkspaces = projectMatched
        ? group.workspaces
        : group.workspaces.filter((ws) => {
            const wsAgents = agents.filter((a) => a.hostId === ws.hostId && a.workspaceId === ws.id);
            return matchesSearchFilter(searchQuery, [
              ws.title,
              ws.name,
              ws.branch,
              ...wsAgents.map((a) => a.title),
            ]);
          });
      if (matchingWorkspaces.length > 0) {
        result.push({ ...group, workspaces: matchingWorkspaces });
      }
    }
    return result;
  }, [agents, searchQuery, singleGroups]);

  const activeWorkspaceKey = active.workspace
    ? toHostScopedKey(active.workspace.hostId, active.workspace.id)
    : null;
  const activeAgentKey = active.agent
    ? toHostScopedKey(active.agent.hostId, active.agent.id)
    : null;

  const refreshMultiRepoWorkspaces = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
  }, [queryClient]);

  return (
    <View style={[styles.root, { backgroundColor: palette.background }]}>
      {/* 顶部工具栏：+ 新建多仓 | 一键折叠/展开子会话 + 轻搜索框 */}
      <View style={[styles.toolbar, { borderBottomColor: palette.guide }]}>
        <View style={styles.toolbarActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="新建多仓工作区"
            onPress={onOpenCreateScreen}
            style={({ pressed }) => [
              styles.newMultiBtn,
              {
                backgroundColor: pressed ? palette.pressed : palette.accent,
              },
            ]}
          >
            <Icon name="FolderPlus" size={13} color={palette.accentForeground} />
            <Text style={[styles.newMultiBtnText, { color: palette.accentForeground }]}>
              + 新建多仓
            </Text>
          </Pressable>

          {hasAnyExpanded ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="折叠全部子会话"
              onPress={collapseAllSubAgents}
              style={({ pressed }) => [
                styles.toggleAllBtn,
                {
                  borderColor: palette.guide,
                  backgroundColor: pressed ? palette.pressed : palette.hover,
                },
              ]}
            >
              <Icon name="ChevronsDownUp" size={13} color={palette.muted} />
              <Text style={[styles.toggleAllBtnText, { color: palette.foreground }]}>
                折叠子会话
              </Text>
            </Pressable>
          ) : allParentKeys.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="展开全部子会话"
              onPress={() => expandAllSubAgents(allParentKeys)}
              style={({ pressed }) => [
                styles.toggleAllBtn,
                {
                  borderColor: palette.guide,
                  backgroundColor: pressed ? palette.pressed : palette.hover,
                },
              ]}
            >
              <Icon name="ChevronsUpDown" size={13} color={palette.muted} />
              <Text style={[styles.toggleAllBtnText, { color: palette.foreground }]}>
                展开子会话
              </Text>
            </Pressable>
          ) : null}
        </View>

        <View
          style={[
            styles.searchBox,
            {
              borderColor: palette.guide,
              backgroundColor: palette.hover,
            },
          ]}
        >
          <Icon name="Search" size={13} color={palette.muted} />
          <TextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="筛选标题 / 分支 / 子仓 alias"
            placeholderTextColor={palette.muted}
            style={[styles.searchInput, { color: palette.foreground }]}
          />
          {searchQuery ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="清空筛选"
              // 清空图标 13x13 补足触控热区
              hitSlop={12}
              onPress={() => setSearchQuery("")}
            >
              <Icon name="X" size={13} color={palette.muted} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: 8, paddingTop: 8, paddingBottom: 18 }}
      >
        {/* 上半区 · 多项目合成工作区（KanDev 3 级树） */}
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: palette.muted }]}>
            多项目工作区 ({filteredMultiWorkspaces.length})
          </Text>
        </View>

        {filteredMultiWorkspaces.length === 0 ? (
          <View
            style={[
              styles.emptyCard,
              { borderColor: palette.guide, backgroundColor: palette.hover },
            ]}
          >
            <Text style={{ fontSize: 12, color: palette.muted }}>
              {searchQuery.trim()
                ? "没有匹配的多项目工作区"
                : "暂无多项目工作区，点击上方「+ 新建多仓」创建"}
            </Text>
          </View>
        ) : (
          filteredMultiWorkspaces.map(({ workspace, meta }) => {
            const workspaceKey = toHostScopedKey(workspace.hostId, workspace.id);
            return (
              <MultiRepoWorkspaceSection
                key={workspaceKey}
                workspace={workspace}
                meta={meta}
                agentForest={forestByWorkspace.get(workspaceKey) ?? []}
                collapsed={Boolean(uiState.collapsedMultiWorkspaces[workspaceKey])}
                focusedRepoId={uiState.focusedRepoByWorkspace[workspaceKey] ?? null}
                expandedParentAgents={uiState.expandedParentAgents}
                activeWorkspaceKey={activeWorkspaceKey}
                activeAgentKey={activeAgentKey}
                palette={palette}
                onOpenWorkspace={navigation.openWorkspace}
                onOpenAgent={navigation.openAgent}
                onOpenActionMenu={setMenuTarget}
              />
            );
          })
        )}

        {/* 下半区 · 普通单仓工作区 / 单会话（像素级对齐 atrium） */}
        <View style={[styles.sectionHeader, { marginTop: 8 }]}>
          <Text style={[styles.sectionTitle, { color: palette.muted }]}>
            单仓项目 ({filteredSingleGroups.length})
          </Text>
        </View>

        {filteredSingleGroups.length === 0 ? (
          <View style={styles.emptySingleHint}>
            <Text style={{ fontSize: 12, color: palette.muted }}>
              {searchQuery.trim() ? "没有匹配的单仓会话" : "暂无单仓工作区"}
            </Text>
          </View>
        ) : (
          filteredSingleGroups.map((group) => {
            const projectOpen = !uiState.collapsedProjects[group.projectKey];
            const projectRef =
              projectRefMap.get(toHostScopedKey(group.hostId, group.projectId)) ??
              projectRefMap.get(group.projectKey);

            return (
              <View
                key={group.projectKey}
                style={{ paddingBottom: projectOpen ? PROJECT.blockGap : 2 }}
              >
                {/* 项目分组头 */}
                <View style={{ marginBottom: PROJECT.gapBelow }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: projectOpen }}
                    accessibilityLabel={group.projectDisplayName}
                    onPress={() => toggleProject(group.projectKey)}
                    style={({ pressed }) => ({
                      minHeight: ROW.minHeight,
                      paddingVertical: ROW.paddingVertical,
                      paddingLeft: 8,
                      paddingRight: 38,
                      borderRadius: 8,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      backgroundColor: pressed ? palette.pressed : "transparent",
                    })}
                  >
                    <View
                      style={{
                        width: 16,
                        height: 16,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Icon
                        name={projectOpen ? "ChevronDown" : "ChevronRight"}
                        size={14}
                        color={palette.muted}
                      />
                    </View>
                    <Text
                      numberOfLines={1}
                      style={{ flex: 1, color: palette.muted, fontSize: 14 }}
                    >
                      {group.projectDisplayName}
                    </Text>
                  </Pressable>

                  {projectRef ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`在 ${group.projectDisplayName} 中新建工作区`}
                      // 24x24 按钮补足至 44x44px 触控热区，防止移动端误触或点不到
                      hitSlop={10}
                      onPress={() => navigation.openProject(projectRef)}
                      style={({ pressed }) => ({
                        position: "absolute",
                        right: 6,
                        top: 6,
                        width: 24,
                        height: 24,
                        borderRadius: 6,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed ? palette.pressed : "transparent",
                      })}
                    >
                      <Icon name="Plus" size={14} color={palette.muted} />
                    </Pressable>
                  ) : null}
                </View>

                {projectOpen && group.workspaces.length > 0 ? (
                  <View>
                    <ProjectConnectorStub color={palette.guide} />
                    {group.workspaces.map((ws, index) => {
                      const wsKey = toHostScopedKey(ws.hostId, ws.id);
                      return (
                        <SingleWorkspaceRow
                          key={wsKey}
                          workspace={ws}
                          agentForest={forestByWorkspace.get(wsKey) ?? []}
                          last={index === group.workspaces.length - 1}
                          expandedParentAgents={uiState.expandedParentAgents}
                          activeWorkspaceKey={activeWorkspaceKey}
                          activeAgentKey={activeAgentKey}
                          palette={palette}
                          onOpenWorkspace={navigation.openWorkspace}
                          onOpenAgent={navigation.openAgent}
                        />
                      );
                    })}
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </ScrollView>

      {/* L1 `...` 动作菜单弹窗 */}
      <Modal
        open={Boolean(menuTarget)}
        onOpenChange={(open) => {
          if (!open) setMenuTarget(null);
        }}
        title={
          menuTarget
            ? `操作：${menuTarget.workspace.title?.trim() || menuTarget.meta.slug}`
            : "工作区操作"
        }
        icon={<Icon name="Layers" size={16} color={palette.foreground} />}
      >
        <Modal.Content>
          {menuTarget ? (
            <View style={{ gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  const current = menuTarget;
                  setMenuTarget(null);
                  setAttachTarget(current);
                }}
                style={({ pressed }) => [
                  styles.menuRow,
                  {
                    borderColor: palette.guide,
                    backgroundColor: pressed ? palette.pressed : palette.hover,
                  },
                ]}
              >
                <Icon name="FolderPlus" size={15} color={palette.accent} />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.menuRowTitle, { color: palette.foreground }]}>
                    挂载兄弟仓
                  </Text>
                  <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                    向当前多仓工作区追加一个新的 Git 仓库 worktree
                  </Text>
                </View>
              </Pressable>

              {/* Paseo 0.18.1 compact 端不支持 workspace panel（compactSheet: null），隐藏无效的打开右侧 Diff 面板菜单项 */}
              {canOpenWorkspaceChangesPanel(layout.compact) ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    const current = menuTarget;
                    setMenuTarget(null);
                    const currentWorkspaceKey = toHostScopedKey(
                      current.workspace.hostId,
                      current.workspace.id,
                    );
                    const firstRepoId = current.meta.repos[0]?.id ?? null;
                    if (firstRepoId && !uiState.focusedRepoByWorkspace[currentWorkspaceKey]) {
                      setFocusedRepo(currentWorkspaceKey, firstRepoId);
                    }
                    navigation.openWorkspace(current.workspace.ref);
                    // S6: openPanel 仅对当前安装 Host 生效，禁止向本地 openPanel 透传远端 workspaceId
                    if (
                      onOpenChangesPanel &&
                      currentHostId &&
                      current.workspace.hostId === currentHostId
                    ) {
                      onOpenChangesPanel(current.workspace.id);
                    } else {
                      toast.show("已聚焦多仓工作区", { variant: "info" });
                    }
                  }}
                  style={({ pressed }) => [
                    styles.menuRow,
                    {
                      borderColor: palette.guide,
                      backgroundColor: pressed ? palette.pressed : palette.hover,
                    },
                  ]}
                >
                  <Icon name="GitCompare" size={15} color={palette.foreground} />
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.menuRowTitle, { color: palette.foreground }]}>
                      聚焦多仓 Diff 面板
                    </Text>
                    <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                      切换并打开右侧 multi-repo-changes 面板查看跨仓变更
                    </Text>
                  </View>
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  const current = menuTarget;
                  setMenuTarget(null);
                  setArchiveTarget(current);
                }}
                style={({ pressed }) => [
                  styles.menuRow,
                  {
                    borderColor: palette.danger,
                    backgroundColor: pressed ? palette.pressed : palette.hover,
                  },
                ]}
              >
                <Icon name="Archive" size={15} color={palette.danger} />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.menuRowTitle, { color: palette.danger }]}>
                    安全归档工作区
                  </Text>
                  <Text style={[styles.menuRowHint, { color: palette.muted }]}>
                    扫描所有子仓未提交/未推送状态后安全归档并清理干净 worktree
                  </Text>
                </View>
              </Pressable>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>

      {/* 复用 Wave 3A-1 的挂载兄弟仓 Modal */}
      {attachTarget ? (
        <AttachRepoModal
          open={Boolean(attachTarget)}
          onOpenChange={(open) => {
            if (!open) setAttachTarget(null);
          }}
          workspaceId={attachTarget.workspace.id}
          workspaceSlug={attachTarget.meta.slug}
          existingRepos={attachTarget.meta.repos}
          hostId={attachTarget.workspace.hostId}
          theme={theme as PluginTheme}
          onAttached={() => {
            refreshMultiRepoWorkspaces();
          }}
        />
      ) : null}

      {/* 复用 Wave 3A-1 的安全归档确认 Modal */}
      {archiveTarget ? (
        <ArchiveConfirmModal
          open={Boolean(archiveTarget)}
          onOpenChange={(open) => {
            if (!open) setArchiveTarget(null);
          }}
          workspaceId={archiveTarget.workspace.id}
          workspaceRef={archiveTarget.workspace.ref}
          workspaceTitle={
            archiveTarget.workspace.title?.trim() ||
            archiveTarget.meta.slug ||
            archiveTarget.workspace.name
          }
          theme={theme as PluginTheme}
          onArchived={() => {
            refreshMultiRepoWorkspaces();
          }}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  toolbar: {
    paddingHorizontal: 10,
    paddingTop: 10,
    paddingBottom: 8,
    gap: 8,
    borderBottomWidth: 1,
  },
  toolbarActions: {
    flexDirection: "row",
    // 窄屏侧边栏或大字号下允许操作按钮自动换行，防止溢出
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  newMultiBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  newMultiBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  toggleAllBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  toggleAllBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    paddingVertical: 0,
  },
  sectionHeader: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  sectionTitle: {
    fontSize: 11,
    fontWeight: "600",
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 10,
    marginHorizontal: 4,
    marginBottom: 8,
  },
  emptySingleHint: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  menuRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  menuRowTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  menuRowHint: {
    fontSize: 11,
    marginTop: 2,
  },
});
