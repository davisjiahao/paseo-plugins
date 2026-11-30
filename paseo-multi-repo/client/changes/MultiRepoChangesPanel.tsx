import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import * as pluginClient from "@getpaseo/plugin/client";
import {
  usePaseo,
  useRpc,
  useSubscription,
  useWorkspace,
  useWorkspaces,
  type PluginHostSummary,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  getFileDiffRpc,
  getRepoChangesRpc,
  getWorkspaceSummaryRpc,
  listMultiRepoWorkspacesRpc,
  watchSummarySubscription,
} from "../../shared/rpc";
import type {
  ChangedFileItem,
  ChangedFileStatus,
  MultiRepoMeta,
  RepoBinding,
  RepoChangesItem,
  RepoCommitItem,
  RepoSummary,
  WorkspaceSummary,
} from "../../shared/schema";
import {
  DiffStat,
  WorktreeBar,
  createAtriumPalette,
  withHexAlpha,
  worktreeColor,
  type AtriumPalette,
} from "../sidebar/atrium-primitives";
import { resolveCurrentHostId, toHostScopedKey } from "../sidebar/sidebar-model";
import {
  setDiffViewMode,
  setDiffWrapLines,
  setFocusedRepo,
  useUiStore,
} from "../store/ui-store";
import { DiffViewer } from "./DiffViewer";
import {
  MULTI_REPO_WORKSPACES_QUERY_KEY,
  canOpenWorkspaceChangesPanel,
  countRepoChangedFiles,
  filterVisibleRepos,
  formatFileStatusBadge,
  hasRepoTopologyChanged,
  isSelectionPresentInRepos,
  pickInitialSelection,
  resolveMonospaceFontFamily,
  resolveUnstagedItemScope,
  summarizeWorkspaceChanges,
  type DiffFileSelection,
} from "./diff-model";

// iOS 原生不识别 "monospace" 字体族，统一经 helper 按平台解析（影响状态徽章/哈希/路径等等宽文本）
const MONOSPACE_FONT_FAMILY = resolveMonospaceFontFamily(Platform.OS);

const EMPTY_HOSTS: readonly PluginHostSummary[] = [];
/**
 * 运行时安全读取宿主注入的 `useHosts`（`dist/client/index.js` 未直接导出，避免 tsx ESM 报错）。
 */
const useSafeHosts: () => readonly PluginHostSummary[] =
  typeof (pluginClient as { useHosts?: unknown }).useHosts === "function"
    ? (pluginClient as unknown as { useHosts: () => readonly PluginHostSummary[] }).useHosts
    : () => EMPTY_HOSTS;

const WIDE_LAYOUT_BREAKPOINT = 680;
const DEFAULT_MAX_DIFF_LINES = 1500;

export interface MultiRepoChangesPanelProps extends PluginWorkspacePanelProps {
  readonly onOpenCreateScreen?: () => void;
  readonly onOpenWorkspaceTab?: (workspaceId: string) => void;
}

function statusBadgeColor(status: ChangedFileStatus, theme: PluginTheme): string {
  switch (status) {
    case "added":
    case "untracked":
      return theme.colors.statusSuccess;
    case "deleted":
    case "unmerged":
      return theme.colors.statusDanger;
    case "renamed":
    case "copied":
      return theme.colors.accent;
    default:
      return theme.colors.statusWarning;
  }
}

function formatCommitTime(isoDate: string): string {
  if (!isoDate) return "";
  const parsed = Date.parse(isoDate);
  if (Number.isNaN(parsed)) return isoDate;
  const d = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildFallbackRepoChanges(repo: RepoBinding, summary?: RepoSummary): RepoChangesItem {
  return {
    repoId: repo.id,
    alias: repo.alias,
    branch: summary?.branch ?? repo.branch,
    baseBranch: repo.baseBranch,
    staged: [],
    unstaged: [],
    commits: [],
    fingerprint: summary?.fingerprint ?? "initial",
    error: null,
  };
}

function splitFilePath(fullPath: string): { readonly name: string; readonly dir: string } {
  const idx = fullPath.lastIndexOf("/");
  if (idx < 0) return { name: fullPath, dir: "" };
  return {
    name: fullPath.slice(idx + 1),
    dir: fullPath.slice(0, idx),
  };
}

function isSameSelection(a: DiffFileSelection | null, b: DiffFileSelection | null): boolean {
  if (!a || !b) return false;
  return (
    a.repoId === b.repoId &&
    a.scope === b.scope &&
    a.path === b.path &&
    (a.commitSha ?? null) === (b.commitSha ?? null)
  );
}

interface ChangedFileRowProps {
  readonly file: ChangedFileItem;
  readonly repoId: string;
  readonly scope: "staged" | "unstaged" | "untracked";
  readonly selected: boolean;
  readonly theme: PluginTheme;
  readonly palette: AtriumPalette;
  readonly onSelect: (selection: DiffFileSelection) => void;
}

function ChangedFileRow({
  file,
  repoId,
  scope,
  selected,
  theme,
  palette,
  onSelect,
}: ChangedFileRowProps) {
  const badge = formatFileStatusBadge(file.status);
  const badgeColor = statusBadgeColor(file.status, theme);
  const { name, dir } = splitFilePath(file.path);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${badge.label} ${file.path}`}
      onPress={() =>
        onSelect({
          repoId,
          path: file.path,
          scope,
          commitSha: null,
        })
      }
      style={({ pressed }) => [
        styles.fileRow,
        {
          backgroundColor: selected
            ? theme.colors.surface2
            : pressed
              ? theme.colors.surface1
              : "transparent",
          borderLeftColor: selected ? theme.colors.accent : "transparent",
        },
      ]}
    >
      <View
        style={[
          styles.statusBadge,
          {
            backgroundColor: `${badgeColor}22`,
            borderColor: `${badgeColor}55`,
          },
        ]}
      >
        <Text style={[styles.statusBadgeText, { color: badgeColor }]}>{badge.code}</Text>
      </View>

      <View style={styles.filePathCol}>
        <Text
          numberOfLines={1}
          style={[
            styles.fileNameText,
            {
              color: theme.colors.foreground,
              fontWeight: selected ? "600" : "400",
            },
          ]}
        >
          {name}
        </Text>
        {dir || file.oldPath ? (
          <Text numberOfLines={1} style={[styles.fileDirText, { color: theme.colors.foregroundMuted }]}>
            {file.oldPath ? `${file.oldPath} → ${file.path}` : dir}
          </Text>
        ) : null}
      </View>

      {file.isBinary ? (
        <Text style={[styles.binaryTag, { color: theme.colors.foregroundMuted }]}>BIN</Text>
      ) : (
        <DiffStat additions={file.additions} deletions={file.deletions} palette={palette} />
      )}
    </Pressable>
  );
}

interface CommitRowProps {
  readonly commit: RepoCommitItem;
  readonly expanded: boolean;
  readonly theme: PluginTheme;
  readonly onToggle: () => void;
}

function CommitRow({ commit, expanded, theme, onToggle }: CommitRowProps) {
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`提交 ${commit.shortHash} ${commit.subject}`}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.commitRow,
          {
            backgroundColor: expanded
              ? theme.colors.surface2
              : pressed
                ? theme.colors.surface1
                : "transparent",
          },
        ]}
      >
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={13}
          color={theme.colors.foregroundMuted}
        />
        <View
          style={[
            styles.hashPill,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Text style={[styles.hashPillText, { color: theme.colors.accent }]}>
            {commit.shortHash}
          </Text>
        </View>
        <Text numberOfLines={1} style={[styles.commitSubject, { color: theme.colors.foreground }]}>
          {commit.subject || "(无提交说明)"}
        </Text>
      </Pressable>

      {expanded ? (
        <View
          style={[
            styles.commitDetailCard,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Text style={[styles.commitDetailHash, { color: theme.colors.accent }]}>
            {commit.hash}
          </Text>
          <Text style={[styles.commitDetailSubject, { color: theme.colors.foreground }]}>
            {commit.subject || "(无提交说明)"}
          </Text>
          <Text style={[styles.commitDetailMeta, { color: theme.colors.foregroundMuted }]}>
            {commit.author || "Unknown"} · {formatCommitTime(commit.date)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

interface RepoSectionProps {
  readonly repoMeta: RepoBinding;
  readonly repoChanges: RepoChangesItem;
  readonly repoSummary?: RepoSummary;
  readonly repoCollapsed: boolean;
  readonly collapsedGroups: Readonly<Record<string, true>>;
  readonly expandedCommits: Readonly<Record<string, true>>;
  readonly selection: DiffFileSelection | null;
  readonly showInlineDiffPreview: boolean;
  readonly narrowPreviewOpen: boolean;
  readonly theme: PluginTheme;
  readonly palette: AtriumPalette;
  readonly onToggleRepo: () => void;
  readonly onToggleGroup: (groupKey: string) => void;
  readonly onToggleCommit: (commitKey: string) => void;
  readonly onSelectFile: (selection: DiffFileSelection) => void;
  readonly renderInlineDiff?: () => React.ReactNode;
}

function RepoChangesSection({
  repoMeta,
  repoChanges,
  repoSummary,
  repoCollapsed,
  collapsedGroups,
  expandedCommits,
  selection,
  showInlineDiffPreview,
  narrowPreviewOpen,
  theme,
  palette,
  onToggleRepo,
  onToggleGroup,
  onToggleCommit,
  onSelectFile,
  renderInlineDiff,
}: RepoSectionProps) {
  const repoColor = worktreeColor(repoMeta.worktreePath || repoMeta.id, palette);
  const branchName = repoSummary?.branch ?? repoChanges.branch ?? repoMeta.branch;
  const baseBranch = repoChanges.baseBranch || repoMeta.baseBranch;
  const additions =
    repoSummary?.additions ??
    [...repoChanges.staged, ...repoChanges.unstaged].reduce(
      (sum, item) => sum + (item.additions ?? 0),
      0,
    );
  const deletions =
    repoSummary?.deletions ??
    [...repoChanges.staged, ...repoChanges.unstaged].reduce(
      (sum, item) => sum + (item.deletions ?? 0),
      0,
    );

  const stagedKey = `${repoMeta.id}:staged`;
  const unstagedKey = `${repoMeta.id}:unstaged`;
  const commitsKey = `${repoMeta.id}:commits`;

  const stagedOpen = !collapsedGroups[stagedKey];
  const unstagedOpen = !collapsedGroups[unstagedKey];
  const commitsOpen = Boolean(collapsedGroups[commitsKey]); // 提交历史默认收起，保持工作区变更优先

  const totalWorkingFiles = repoChanges.staged.length + repoChanges.unstaged.length;

  return (
    <View
      style={[
        styles.repoSection,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
      ]}
    >
      {/* 一级：子仓头部（与侧边栏同色系 WorktreeBar + alias + branch + baseBranch + +add/-del） */}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: !repoCollapsed }}
        accessibilityLabel={`子仓 ${repoMeta.alias}`}
        onPress={onToggleRepo}
        style={({ pressed }) => [
          styles.repoHeader,
          {
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
            borderBottomColor: repoCollapsed ? "transparent" : theme.colors.border,
            borderBottomWidth: repoCollapsed ? 0 : 1,
          },
        ]}
      >
        <WorktreeBar color={repoColor} />
        <Icon
          name={repoCollapsed ? "ChevronRight" : "ChevronDown"}
          size={14}
          color={theme.colors.foregroundMuted}
        />
        <Text numberOfLines={1} style={[styles.repoAlias, { color: theme.colors.foreground }]}>
          {repoMeta.alias}
        </Text>
        <View
          style={[
            styles.branchPill,
            {
              borderColor: withHexAlpha(repoColor, 0.55),
              backgroundColor: withHexAlpha(repoColor, palette.dark ? 0.14 : 0.08),
            },
          ]}
        >
          <Text numberOfLines={1} style={[styles.branchPillText, { color: repoColor }]}>
            {branchName}
          </Text>
        </View>
        <Text numberOfLines={1} style={[styles.baseBranchText, { color: theme.colors.foregroundMuted }]}>
          ← {baseBranch}
        </Text>
        <View style={{ flex: 1 }} />
        <DiffStat additions={additions} deletions={deletions} palette={palette} />
      </Pressable>

      {!repoCollapsed ? (
        <View style={styles.repoBody}>
          {repoChanges.error ? (
            <View
              style={[
                styles.repoErrorBanner,
                {
                  borderColor: theme.colors.statusDanger,
                  backgroundColor: `${theme.colors.statusDanger}14`,
                },
              ]}
            >
              <Text style={[styles.repoErrorText, { color: theme.colors.statusDanger }]}>
                采集变更失败：{repoChanges.error}
              </Text>
            </View>
          ) : null}

          {totalWorkingFiles === 0 && repoChanges.commits.length === 0 && !repoChanges.error ? (
            <Text style={[styles.cleanHint, { color: theme.colors.foregroundMuted }]}>
              工作区干净（无未提交变更或本地领先提交）
            </Text>
          ) : null}

          {/* 二级：Staged */}
          {repoChanges.staged.length > 0 ? (
            <View>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: stagedOpen }}
                onPress={() => onToggleGroup(stagedKey)}
                style={({ pressed }) => [
                  styles.groupHeader,
                  { backgroundColor: pressed ? theme.colors.surface1 : "transparent" },
                ]}
              >
                <Icon
                  name={stagedOpen ? "ChevronDown" : "ChevronRight"}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={[styles.groupTitle, { color: theme.colors.statusSuccess }]}>
                  Staged ({repoChanges.staged.length})
                </Text>
              </Pressable>
              {stagedOpen
                ? repoChanges.staged.map((file) => {
                    const candidate: DiffFileSelection = {
                      repoId: repoMeta.id,
                      path: file.path,
                      scope: "staged",
                      commitSha: null,
                    };
                    const isSelected = isSameSelection(selection, candidate);
                    return (
                      <View key={`staged:${file.path}`}>
                        <ChangedFileRow
                          file={file}
                          repoId={repoMeta.id}
                          scope="staged"
                          selected={isSelected}
                          theme={theme}
                          palette={palette}
                          onSelect={onSelectFile}
                        />
                        {showInlineDiffPreview && narrowPreviewOpen && isSelected
                          ? renderInlineDiff?.()
                          : null}
                      </View>
                    );
                  })
                : null}
            </View>
          ) : null}

          {/* 二级：Unstaged (含 Untracked) */}
          {repoChanges.unstaged.length > 0 ? (
            <View>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: unstagedOpen }}
                onPress={() => onToggleGroup(unstagedKey)}
                style={({ pressed }) => [
                  styles.groupHeader,
                  { backgroundColor: pressed ? theme.colors.surface1 : "transparent" },
                ]}
              >
                <Icon
                  name={unstagedOpen ? "ChevronDown" : "ChevronRight"}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={[styles.groupTitle, { color: theme.colors.statusWarning }]}>
                  Unstaged ({repoChanges.unstaged.length})
                </Text>
              </Pressable>
              {unstagedOpen
                ? repoChanges.unstaged.map((file) => {
                    const scope = resolveUnstagedItemScope(file);
                    const candidate: DiffFileSelection = {
                      repoId: repoMeta.id,
                      path: file.path,
                      scope,
                      commitSha: null,
                    };
                    const isSelected = isSameSelection(selection, candidate);
                    return (
                      <View key={`${scope}:${file.path}`}>
                        <ChangedFileRow
                          file={file}
                          repoId={repoMeta.id}
                          scope={scope}
                          selected={isSelected}
                          theme={theme}
                          palette={palette}
                          onSelect={onSelectFile}
                        />
                        {showInlineDiffPreview && narrowPreviewOpen && isSelected
                          ? renderInlineDiff?.()
                          : null}
                      </View>
                    );
                  })
                : null}
            </View>
          ) : null}

          {/* 二级：Commits */}
          {repoChanges.commits.length > 0 ? (
            <View>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: commitsOpen }}
                onPress={() => onToggleGroup(commitsKey)}
                style={({ pressed }) => [
                  styles.groupHeader,
                  { backgroundColor: pressed ? theme.colors.surface1 : "transparent" },
                ]}
              >
                <Icon
                  name={commitsOpen ? "ChevronDown" : "ChevronRight"}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={[styles.groupTitle, { color: theme.colors.foregroundMuted }]}>
                  Commits ({repoChanges.commits.length})
                </Text>
              </Pressable>
              {commitsOpen
                ? repoChanges.commits.map((commit) => {
                    const commitKey = `${repoMeta.id}:${commit.hash}`;
                    return (
                      <CommitRow
                        key={commitKey}
                        commit={commit}
                        expanded={Boolean(expandedCommits[commitKey])}
                        theme={theme}
                        onToggle={() => onToggleCommit(commitKey)}
                      />
                    );
                  })
                : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

interface MultiRepoChangesBodyProps extends MultiRepoChangesPanelProps {
  readonly meta: MultiRepoMeta;
}

function MultiRepoChangesBody({
  workspaceId,
  host,
  meta,
  theme,
  layout,
  onOpenWorkspaceTab,
}: MultiRepoChangesBodyProps) {
  const palette = useMemo(() => createAtriumPalette(theme.colors), [theme.colors]);
  const uiState = useUiStore();
  const queryClient = useQueryClient();
  // S6: 按 host.id + workspaceId 构造作用域键隔离聚焦子仓状态与 React Query 缓存
  const workspaceKey = toHostScopedKey(host.id, workspaceId);

  const getWorkspaceSummary = useRpc(getWorkspaceSummaryRpc);
  const getRepoChanges = useRpc(getRepoChangesRpc);
  const getFileDiff = useRpc(getFileDiffRpc);

  const [panelWidth, setPanelWidth] = useState(layout.compact ? 380 : 840);
  const [liveSummary, setLiveSummary] = useState<WorkspaceSummary | null>(null);
  const [filterRepoId, setFilterRepoId] = useState(
    (uiState.focusedRepoByWorkspace[workspaceKey] ?? null) as string | null,
  );
  const [selection, setSelection] = useState<DiffFileSelection | null>(null);
  const [narrowPreviewOpen, setNarrowPreviewOpen] = useState(false);
  const [maxLines, setMaxLines] = useState(DEFAULT_MAX_DIFF_LINES);
  const [collapsedRepos, setCollapsedRepos] = useState<Record<string, true>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, true>>({});
  const [expandedCommits, setExpandedCommits] = useState<Record<string, true>>({});

  const focusedRepoId = uiState.focusedRepoByWorkspace[workspaceKey] ?? null;

  // 侧边栏切换聚焦子仓时，自动同步面板过滤条与展开状态
  useEffect(() => {
    setFilterRepoId(focusedRepoId);
    if (focusedRepoId) {
      setCollapsedRepos((prev) => {
        if (!prev[focusedRepoId]) return prev;
        const next = { ...prev };
        delete next[focusedRepoId];
        return next;
      });
    }
  }, [focusedRepoId]);

  // 初次加载工作区 Summary（用于获取各子仓初始 fingerprint）
  const summaryQuery = useQuery({
    queryKey: ["multiRepo", "summary", host.id, workspaceId],
    queryFn: () => getWorkspaceSummary({ workspaceId }),
    staleTime: 30_000,
  });

  // 接入服务端基于真实 gitDir 的防抖 Subscription（严禁客户端轮询）
  const subscriptionState = useSubscription(
    watchSummarySubscription,
    { workspaceId },
    useCallback(
      (event: WorkspaceSummary) => {
        if (event.workspaceId !== workspaceId) return;
        setLiveSummary(event);
        queryClient.setQueryData(["multiRepo", "summary", host.id, workspaceId], event);
        // S5-cli: 推送的子仓集合发生增删/替换时失效共享工作区元数据前缀，同步左侧与面板拓扑
        if (
          hasRepoTopologyChanged(
            meta.repos.map((r) => r.id),
            event.repos.map((r) => r.repoId),
          )
        ) {
          void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        }
      },
      [host.id, meta.repos, queryClient, workspaceId],
    ),
  );

  const effectiveSummary = liveSummary ?? summaryQuery.data ?? null;

  const summaryByRepoId = useMemo(() => {
    const map = new Map<string, RepoSummary>();
    if (effectiveSummary) {
      for (const repo of effectiveSummary.repos) {
        map.set(repo.repoId, repo);
      }
    }
    return map;
  }, [effectiveSummary]);

  // 按每个子仓自身的 fingerprint 作为 queryKey 一部分：兄弟仓未变动时零重复 IO
  const repoQueries = useQueries({
    queries: meta.repos.map((repo) => {
      const repoFingerprint = summaryByRepoId.get(repo.id)?.fingerprint ?? "initial";
      return {
        queryKey: ["multiRepo", "repoChanges", host.id, workspaceId, repo.id, repoFingerprint] as const,
        queryFn: () => getRepoChanges({ workspaceId, repoId: repo.id }),
        staleTime: Number.POSITIVE_INFINITY,
      };
    }),
  });

  const repoMetaMap = useMemo(() => {
    const map = new Map<string, RepoBinding>();
    for (const repo of meta.repos) {
      map.set(repo.id, repo);
    }
    return map;
  }, [meta.repos]);

  const repoChangesList = useMemo<RepoChangesItem[]>(() => {
    return meta.repos.map((repo, index) => {
      const queryResult = repoQueries[index];
      const item = queryResult?.data?.repos?.[0];
      if (item) return item;
      return buildFallbackRepoChanges(repo, summaryByRepoId.get(repo.id));
    });
  }, [meta.repos, repoQueries, summaryByRepoId]);

  const repoChangesById = useMemo(() => {
    const map = new Map<string, RepoChangesItem>();
    for (const item of repoChangesList) {
      map.set(item.repoId, item);
    }
    return map;
  }, [repoChangesList]);

  const workspaceSummary = useMemo(
    () => summarizeWorkspaceChanges(repoChangesList),
    [repoChangesList],
  );

  const visibleRepos = useMemo(
    () => filterVisibleRepos(repoChangesList, filterRepoId),
    [filterRepoId, repoChangesList],
  );

  // 自动定位初始选中文件，并在当前聚焦/列表更新时保持选中合法
  useEffect(() => {
    const valid = isSelectionPresentInRepos(selection, repoChangesList);
    if (!valid) {
      const next = pickInitialSelection(visibleRepos, focusedRepoId ?? filterRepoId);
      setSelection(next);
      return;
    }
    if (filterRepoId && selection && selection.repoId !== filterRepoId) {
      const nextInFiltered = pickInitialSelection(visibleRepos, filterRepoId);
      if (nextInFiltered) {
        setSelection(nextInFiltered);
      }
    }
  }, [filterRepoId, focusedRepoId, repoChangesList, selection, visibleRepos]);

  // 切换文件后重置 maxLines 为默认 1500 行
  const selectionKey = selection
    ? `${selection.repoId}:${selection.scope}:${selection.path}:${selection.commitSha ?? ""}`
    : "";
  useEffect(() => {
    setMaxLines(DEFAULT_MAX_DIFF_LINES);
  }, [selectionKey]);

  const selectedRepoFingerprint = selection
    ? summaryByRepoId.get(selection.repoId)?.fingerprint ??
      repoChangesById.get(selection.repoId)?.fingerprint ??
      "initial"
    : "none";

  const fileDiffQuery = useQuery({
    queryKey: [
      "multiRepo",
      "fileDiff",
      host.id,
      workspaceId,
      selection?.repoId ?? null,
      selection?.scope ?? null,
      selection?.path ?? null,
      selection?.commitSha ?? null,
      selectedRepoFingerprint,
      maxLines,
    ] as const,
    enabled: Boolean(selection),
    queryFn: () => {
      if (!selection) {
        throw new Error("未选择文件");
      }
      return getFileDiff({
        workspaceId,
        repoId: selection.repoId,
        path: selection.path,
        scope: selection.scope,
        commitSha: selection.commitSha ?? undefined,
        maxLines,
      });
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (nextWidth > 0) {
      setPanelWidth(nextWidth);
    }
  }, []);

  const handleRefreshAll = useCallback(() => {
    void summaryQuery.refetch();
    void queryClient.invalidateQueries({
      queryKey: ["multiRepo", "repoChanges", host.id, workspaceId],
    });
    void queryClient.invalidateQueries({
      queryKey: ["multiRepo", "fileDiff", host.id, workspaceId],
    });
  }, [host.id, queryClient, summaryQuery, workspaceId]);

  const handleSelectFilterRepo = useCallback(
    (repoId: string | null) => {
      setFilterRepoId(repoId);
      setFocusedRepo(workspaceKey, repoId);
    },
    [workspaceKey],
  );

  const handleSelectFile = useCallback(
    (next: DiffFileSelection) => {
      if (panelWidth < WIDE_LAYOUT_BREAKPOINT) {
        if (isSameSelection(selection, next)) {
          setNarrowPreviewOpen((prev) => !prev);
        } else {
          setSelection(next);
          setNarrowPreviewOpen(true);
        }
      } else {
        setSelection(next);
      }
    },
    [panelWidth, selection],
  );

  const isWideMode = panelWidth >= WIDE_LAYOUT_BREAKPOINT;
  const isAnyRepoFetching = repoQueries.some((q) => q.isFetching) || summaryQuery.isFetching;

  const selectedRepoMeta = selection ? repoMetaMap.get(selection.repoId) : undefined;
  const selectedRepoColor = selectedRepoMeta
    ? worktreeColor(selectedRepoMeta.worktreePath || selectedRepoMeta.id, palette)
    : theme.colors.accent;

  const renderFilterPills = () => (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.filterPillsRow}
    >
      <Pressable
        accessibilityRole="button"
        onPress={() => handleSelectFilterRepo(null)}
        style={({ pressed }) => [
          styles.filterPill,
          {
            borderColor: !filterRepoId ? theme.colors.accent : theme.colors.border,
            backgroundColor: !filterRepoId
              ? `${theme.colors.accent}22`
              : pressed
                ? theme.colors.surface2
                : theme.colors.surface1,
          },
        ]}
      >
        <Text
          style={[
            styles.filterPillText,
            { color: !filterRepoId ? theme.colors.accent : theme.colors.foreground },
          ]}
        >
          All ({workspaceSummary.totalFiles})
        </Text>
      </Pressable>

      {meta.repos.map((repo) => {
        const changes = repoChangesById.get(repo.id);
        const count = changes ? countRepoChangedFiles(changes) : 0;
        const active = filterRepoId === repo.id;
        const repoColor = worktreeColor(repo.worktreePath || repo.id, palette);

        return (
          <Pressable
            key={repo.id}
            accessibilityRole="button"
            onPress={() => handleSelectFilterRepo(active ? null : repo.id)}
            style={({ pressed }) => [
              styles.filterPill,
              {
                borderColor: active ? repoColor : theme.colors.border,
                backgroundColor: active
                  ? withHexAlpha(repoColor, palette.dark ? 0.2 : 0.12)
                  : pressed
                    ? theme.colors.surface2
                    : theme.colors.surface1,
              },
            ]}
          >
            <View style={[styles.filterDot, { backgroundColor: repoColor }]} />
            <Text
              numberOfLines={1}
              style={[
                styles.filterPillText,
                { color: active ? repoColor : theme.colors.foreground },
              ]}
            >
              {repo.alias} ({count})
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );

  const renderInlineNarrowDiff = () => (
    <View
      style={[
        styles.inlinePreviewBox,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
      ]}
    >
      <View
        style={[
          styles.inlinePreviewHeader,
          {
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <View style={styles.inlineToggleGroup}>
          <Pressable
            accessibilityRole="button"
            // 窄屏补足触控热区，不影响按钮紧凑视觉尺寸
            hitSlop={6}
            onPress={() => setDiffViewMode("unified")}
            style={[
              styles.smallToggleBtn,
              {
                backgroundColor:
                  uiState.diffViewMode === "unified"
                    ? `${theme.colors.accent}22`
                    : "transparent",
              },
            ]}
          >
            <Text
              style={[
                styles.smallToggleText,
                {
                  color:
                    uiState.diffViewMode === "unified"
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted,
                },
              ]}
            >
              Unified
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            // 窄屏补足触控热区，不影响按钮紧凑视觉尺寸
            hitSlop={6}
            onPress={() => setDiffViewMode("split")}
            style={[
              styles.smallToggleBtn,
              {
                backgroundColor:
                  uiState.diffViewMode === "split"
                    ? `${theme.colors.accent}22`
                    : "transparent",
              },
            ]}
          >
            <Text
              style={[
                styles.smallToggleText,
                {
                  color:
                    uiState.diffViewMode === "split"
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted,
                },
              ]}
            >
              Split
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            // 窄屏补足触控热区，不影响按钮紧凑视觉尺寸
            hitSlop={6}
            onPress={() => setDiffWrapLines(!uiState.diffWrapLines)}
            style={[
              styles.smallToggleBtn,
              {
                backgroundColor: !uiState.diffWrapLines
                  ? `${theme.colors.accent}22`
                  : "transparent",
              },
            ]}
          >
            <Text
              style={[
                styles.smallToggleText,
                {
                  color: !uiState.diffWrapLines
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted,
                },
              ]}
            >
              {uiState.diffWrapLines ? "折行" : "横滚"}
            </Text>
          </Pressable>
        </View>

        {/* Paseo compact 端不支持 workspace panel（compactSheet: null），隐藏无效放大入口 */}
        {canOpenWorkspaceChangesPanel(layout.compact) && onOpenWorkspaceTab ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="在主工作区 Tab 中放大查看"
            hitSlop={6}
            onPress={() => onOpenWorkspaceTab(workspaceId)}
            style={({ pressed }) => [
              styles.expandTabBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
              },
            ]}
          >
            <Icon name="Maximize2" size={12} color={theme.colors.accent} />
            <Text style={[styles.expandTabBtnText, { color: theme.colors.accent }]}>放大</Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.inlineDiffViewport}>
        <DiffViewer
          diff={fileDiffQuery.data}
          isLoading={fileDiffQuery.isLoading}
          isFetching={fileDiffQuery.isFetching}
          errorMessage={
            fileDiffQuery.error instanceof Error ? fileDiffQuery.error.message : null
          }
          viewMode={uiState.diffViewMode}
          wrapLines={uiState.diffWrapLines}
          maxLines={maxLines}
          onLoadFullDiff={setMaxLines}
          theme={theme}
          compact
          // 内联 Diff 位于外层垂直 ScrollView 内，开启 nestedInScrollView 规避 RN 嵌套虚拟列表异常
          nestedInScrollView
        />
      </View>
    </View>
  );

  const renderRepoList = (inlinePreview: boolean) => (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.repoListContent}>
      {visibleRepos.map((repoChanges) => {
        const repoMeta = repoMetaMap.get(repoChanges.repoId);
        if (!repoMeta) return null;
        return (
          <RepoChangesSection
            key={repoMeta.id}
            repoMeta={repoMeta}
            repoChanges={repoChanges}
            repoSummary={summaryByRepoId.get(repoMeta.id)}
            repoCollapsed={Boolean(collapsedRepos[repoMeta.id])}
            collapsedGroups={collapsedGroups}
            expandedCommits={expandedCommits}
            selection={selection}
            showInlineDiffPreview={inlinePreview}
            narrowPreviewOpen={narrowPreviewOpen}
            theme={theme}
            palette={palette}
            onToggleRepo={() =>
              setCollapsedRepos((prev) => {
                const next = { ...prev };
                if (next[repoMeta.id]) delete next[repoMeta.id];
                else next[repoMeta.id] = true;
                return next;
              })
            }
            onToggleGroup={(groupKey) =>
              setCollapsedGroups((prev) => {
                const next = { ...prev };
                if (next[groupKey]) delete next[groupKey];
                else next[groupKey] = true;
                return next;
              })
            }
            onToggleCommit={(commitKey) =>
              setExpandedCommits((prev) => {
                const next = { ...prev };
                if (next[commitKey]) delete next[commitKey];
                else next[commitKey] = true;
                return next;
              })
            }
            onSelectFile={handleSelectFile}
            renderInlineDiff={inlinePreview ? renderInlineNarrowDiff : undefined}
          />
        );
      })}
    </ScrollView>
  );

  return (
    <View
      onLayout={handleLayout}
      style={[styles.root, { backgroundColor: theme.colors.surface0 }]}
    >
      {/* 窄屏 Explorer 模式 (< 680px) */}
      {!isWideMode ? (
        <View style={styles.narrowRoot}>
          <View
            style={[
              styles.narrowTopBar,
              {
                borderBottomColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <View style={styles.narrowHeaderLine}>
              <View style={styles.summaryTitleRow}>
                <Icon name="GitCompare" size={14} color={theme.colors.accent} />
                <Text
                  numberOfLines={1}
                  style={[styles.summaryTitleText, { color: theme.colors.foreground }]}
                >
                  {meta.slug} · {workspaceSummary.totalFiles} 文件
                </Text>
                <DiffStat
                  additions={workspaceSummary.additions}
                  deletions={workspaceSummary.deletions}
                  palette={palette}
                />
              </View>
              <View style={styles.headerActions}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="刷新多仓变更"
                  // 26x26 图标按钮补足 44px 级触控热区，防止移动端误触/难点击
                  hitSlop={9}
                  onPress={handleRefreshAll}
                  style={({ pressed }) => [
                    styles.iconBtn,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                    },
                  ]}
                >
                  <Icon
                    name="RefreshCw"
                    size={13}
                    color={isAnyRepoFetching ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                </Pressable>
                {/* Paseo compact 端不支持 workspace panel（compactSheet: null），隐藏无效打开 Tab 入口 */}
                {canOpenWorkspaceChangesPanel(layout.compact) && onOpenWorkspaceTab ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="在主工作区 Tab 打开"
                    hitSlop={9}
                    onPress={() => onOpenWorkspaceTab(workspaceId)}
                    style={({ pressed }) => [
                      styles.iconBtn,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon name="Maximize2" size={13} color={theme.colors.accent} />
                  </Pressable>
                ) : null}
              </View>
            </View>
            {renderFilterPills()}
          </View>

          {renderRepoList(true)}
        </View>
      ) : (
        /* 宽屏 Workspace Tab 模式 (>= 680px)：左栏 280px 文件树 + 右栏全高虚拟化 Diff */
        <View style={styles.wideRoot}>
          <View
            style={[
              styles.wideLeftPane,
              {
                borderRightColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          >
            <View
              style={[
                styles.wideLeftHeader,
                {
                  borderBottomColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <View style={styles.narrowHeaderLine}>
                <View style={styles.summaryTitleRow}>
                  <Icon name="Layers" size={14} color={theme.colors.accent} />
                  <Text
                    numberOfLines={1}
                    style={[styles.summaryTitleText, { color: theme.colors.foreground }]}
                  >
                    {workspaceSummary.totalFiles} 文件变更
                  </Text>
                </View>
                <View style={styles.headerActions}>
                  <Text
                    style={[
                      styles.liveBadgeText,
                      {
                        color:
                          subscriptionState.status === "live"
                            ? theme.colors.statusSuccess
                            : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {subscriptionState.status === "live" ? "● LIVE" : "○ SYNC"}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="刷新多仓变更"
                    // 26x26 图标按钮补足 44px 级触控热区
                    hitSlop={9}
                    onPress={handleRefreshAll}
                    style={({ pressed }) => [
                      styles.iconBtn,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon
                      name="RefreshCw"
                      size={13}
                      color={isAnyRepoFetching ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                  </Pressable>
                </View>
              </View>

              <View style={styles.wideStatLine}>
                <Text style={[styles.wideStatText, { color: theme.colors.foregroundMuted }]}>
                  Staged {workspaceSummary.stagedCount} · Unstaged {workspaceSummary.unstagedCount}
                  {workspaceSummary.untrackedCount > 0
                    ? ` · Untracked ${workspaceSummary.untrackedCount}`
                    : ""}
                </Text>
                <DiffStat
                  additions={workspaceSummary.additions}
                  deletions={workspaceSummary.deletions}
                  palette={palette}
                />
              </View>

              {renderFilterPills()}
            </View>

            {renderRepoList(false)}
          </View>

          <View style={[styles.wideRightPane, { backgroundColor: theme.colors.surface0 }]}>
            {/* 右栏顶部文件元信息与视图控制条 */}
            <View
              style={[
                styles.diffHeaderBar,
                {
                  borderBottomColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              {selection && selectedRepoMeta ? (
                <View style={styles.diffMetaLeft}>
                  <View
                    style={[
                      styles.repoChip,
                      {
                        borderColor: withHexAlpha(selectedRepoColor, 0.55),
                        backgroundColor: withHexAlpha(selectedRepoColor, palette.dark ? 0.16 : 0.1),
                      },
                    ]}
                  >
                    <Text style={[styles.repoChipText, { color: selectedRepoColor }]}>
                      {selectedRepoMeta.alias}
                    </Text>
                  </View>
                  <Text
                    numberOfLines={1}
                    style={[styles.selectedPathText, { color: theme.colors.foreground }]}
                  >
                    {selection.path}
                  </Text>
                  <View
                    style={[
                      styles.scopeBadge,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                      },
                    ]}
                  >
                    <Text style={[styles.scopeBadgeText, { color: theme.colors.foregroundMuted }]}>
                      {selection.scope}
                    </Text>
                  </View>
                  {fileDiffQuery.data?.diffHash ? (
                    <Text
                      style={[styles.diffHashText, { color: theme.colors.foregroundMuted }]}
                    >
                      #{fileDiffQuery.data.diffHash}
                    </Text>
                  ) : null}
                </View>
              ) : (
                <Text style={[styles.emptyMetaText, { color: theme.colors.foregroundMuted }]}>
                  只读 Diff 预览（Phase 1）
                </Text>
              )}

              <View style={styles.diffControls}>
                <View
                  style={[
                    styles.segmentedControl,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setDiffViewMode("unified")}
                    style={[
                      styles.segmentBtn,
                      {
                        backgroundColor:
                          uiState.diffViewMode === "unified"
                            ? `${theme.colors.accent}22`
                            : "transparent",
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.segmentBtnText,
                        {
                          color:
                            uiState.diffViewMode === "unified"
                              ? theme.colors.accent
                              : theme.colors.foregroundMuted,
                        },
                      ]}
                    >
                      Unified
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setDiffViewMode("split")}
                    style={[
                      styles.segmentBtn,
                      {
                        backgroundColor:
                          uiState.diffViewMode === "split"
                            ? `${theme.colors.accent}22`
                            : "transparent",
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.segmentBtnText,
                        {
                          color:
                            uiState.diffViewMode === "split"
                              ? theme.colors.accent
                              : theme.colors.foregroundMuted,
                        },
                      ]}
                    >
                      Split
                    </Text>
                  </Pressable>
                </View>

                <Pressable
                  accessibilityRole="button"
                  onPress={() => setDiffWrapLines(!uiState.diffWrapLines)}
                  style={({ pressed }) => [
                    styles.controlBtn,
                    {
                      borderColor: !uiState.diffWrapLines
                        ? theme.colors.accent
                        : theme.colors.border,
                      backgroundColor: !uiState.diffWrapLines
                        ? `${theme.colors.accent}18`
                        : pressed
                          ? theme.colors.surface2
                          : theme.colors.surface0,
                    },
                  ]}
                >
                  <Icon
                    name={uiState.diffWrapLines ? "WrapText" : "MoveHorizontal"}
                    size={13}
                    color={
                      !uiState.diffWrapLines ? theme.colors.accent : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    style={[
                      styles.controlBtnText,
                      {
                        color: !uiState.diffWrapLines
                          ? theme.colors.accent
                          : theme.colors.foreground,
                      },
                    ]}
                  >
                    {uiState.diffWrapLines ? "自动折行" : "横向滚动"}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="刷新当前 Diff"
                  // 26x26 图标按钮补足 44px 级触控热区
                  hitSlop={9}
                  onPress={handleRefreshAll}
                  style={({ pressed }) => [
                    styles.iconBtn,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                    },
                  ]}
                >
                  <Icon
                    name="RefreshCw"
                    size={13}
                    color={
                      fileDiffQuery.isFetching
                        ? theme.colors.accent
                        : theme.colors.foregroundMuted
                    }
                  />
                </Pressable>
              </View>
            </View>

            {/* 右栏全高 FlatList 虚拟化 Diff */}
            <DiffViewer
              diff={fileDiffQuery.data}
              isLoading={Boolean(selection) && fileDiffQuery.isLoading}
              isFetching={fileDiffQuery.isFetching}
              errorMessage={
                fileDiffQuery.error instanceof Error ? fileDiffQuery.error.message : null
              }
              viewMode={uiState.diffViewMode}
              wrapLines={uiState.diffWrapLines}
              maxLines={maxLines}
              onLoadFullDiff={setMaxLines}
              theme={theme}
              compact={layout.compact}
            />
          </View>
        </View>
      )}
    </View>
  );
}

/**
 * Wave 3B T7：右侧按仓只读 Changes / Diff 主面板（同时服务窄屏 Explorer 与宽屏 Workspace Tab）。
 */
export function MultiRepoChangesPanel(props: MultiRepoChangesPanelProps) {
  const { workspaceId, host, theme, onOpenCreateScreen } = props;
  const paseo = usePaseo();
  const configuredHosts = useSafeHosts();
  // S6: 使用 hosts: [host.id] 精确绑定面板所属 Host 的 WorkspaceRef，避免同裸 ID 串台
  const hostWorkspaceRefs = useWorkspaces({ hosts: [host.id] });
  const workspaceRef = useMemo(
    () => hostWorkspaceRefs.find((ref) => ref.id === workspaceId) ?? null,
    [hostWorkspaceRefs, workspaceId],
  );
  const rawWorkspace = useWorkspace(workspaceRef ?? workspaceId);
  const workspace = rawWorkspace?.hostId === host.id ? rawWorkspace : null;
  const listMultiRepoWorkspaces = useRpc(listMultiRepoWorkspacesRpc);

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
  const isCurrentHost = Boolean(currentHostId) && host.id === currentHostId;

  const metaQuery = useQuery({
    queryKey: [...MULTI_REPO_WORKSPACES_QUERY_KEY, "detail", host.id, workspaceId],
    queryFn: () => listMultiRepoWorkspaces({ workspaceIds: [workspaceId] }),
    enabled: Boolean(workspaceId) && isCurrentHost,
    staleTime: 15_000,
  });

  const meta = useMemo(
    () => metaQuery.data?.workspaces.find((item) => item.workspaceId === workspaceId)?.meta ?? null,
    [metaQuery.data, workspaceId],
  );

  if (hostDirectoryQuery.isLoading && !currentHostId) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  if (!isCurrentHost) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <View
          style={[
            styles.emptyCard,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Icon name="Layers" size={22} color={theme.colors.accent} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            当前面板属于远端主机
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
            多仓 Changes / Diff 面板仅对当前安装主机可用（面板 Host: {host.label || host.id}）。
          </Text>
        </View>
      </View>
    );
  }

  if (metaQuery.isLoading && !metaQuery.data) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  if (metaQuery.error) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <View
          style={[
            styles.emptyCard,
            {
              borderColor: theme.colors.statusDanger,
              backgroundColor: `${theme.colors.statusDanger}14`,
            },
          ]}
        >
          <Icon name="AlertCircle" size={20} color={theme.colors.statusDanger} />
          <Text style={[styles.emptyTitle, { color: theme.colors.statusDanger }]}>
            读取多仓工作区元数据失败
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
            {metaQuery.error instanceof Error ? metaQuery.error.message : String(metaQuery.error)}
          </Text>
        </View>
      </View>
    );
  }

  if (!meta) {
    const wsName = workspace?.title?.trim() || workspace?.name || workspaceId;
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <View
          style={[
            styles.emptyCard,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Icon name="Layers" size={22} color={theme.colors.accent} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            当前工作区并非多仓工作区
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
            工作区「{wsName}」为单仓工作区。多仓 Changes / Diff 面板仅展示聚合多服务工作区的跨仓变更。
          </Text>
          {onOpenCreateScreen ? (
            <Pressable
              accessibilityRole="button"
              onPress={onOpenCreateScreen}
              style={({ pressed }) => [
                styles.createBtn,
                {
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.accent,
                },
              ]}
            >
              <Icon name="FolderPlus" size={14} color={theme.colors.accentForeground} />
              <Text style={[styles.createBtnText, { color: theme.colors.accentForeground }]}>
                新建多仓工作区
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  }

  return <MultiRepoChangesBody {...props} meta={meta} />;
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
  },
  emptyCard: {
    maxWidth: 420,
    borderWidth: 1,
    borderRadius: 10,
    padding: 18,
    alignItems: "flex-start",
    gap: 10,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  emptyHint: {
    fontSize: 13,
    lineHeight: 19,
  },
  createBtn: {
    marginTop: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  createBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
  narrowRoot: {
    flex: 1,
    minHeight: 0,
  },
  narrowTopBar: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: 1,
  },
  narrowHeaderLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  summaryTitleRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  summaryTitleText: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  iconBtn: {
    width: 26,
    height: 26,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  filterPillsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 1,
  },
  filterPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  filterDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  filterPillText: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  repoListContent: {
    padding: 8,
    gap: 10,
  },
  repoSection: {
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  repoHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 8,
    paddingLeft: 12,
    paddingRight: 10,
  },
  repoAlias: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  branchPill: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    maxWidth: 120,
  },
  branchPillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  baseBranchText: {
    fontSize: 11,
    maxWidth: 90,
  },
  repoBody: {
    paddingVertical: 4,
  },
  repoErrorBanner: {
    marginHorizontal: 8,
    marginVertical: 4,
    padding: 8,
    borderWidth: 1,
    borderRadius: 6,
  },
  repoErrorText: {
    fontSize: 11,
  },
  cleanHint: {
    fontSize: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  groupTitle: {
    fontSize: 11,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  fileRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderLeftWidth: 2,
  },
  statusBadge: {
    width: 18,
    height: 18,
    borderRadius: 4,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  statusBadgeText: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
    fontWeight: "700",
  },
  filePathCol: {
    flex: 1,
    minWidth: 0,
  },
  fileNameText: {
    fontSize: 12,
    lineHeight: 16,
  },
  fileDirText: {
    fontSize: 11,
    lineHeight: 14,
  },
  binaryTag: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
    fontWeight: "600",
  },
  commitRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  hashPill: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    flexShrink: 0,
  },
  hashPillText: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
    fontWeight: "600",
  },
  commitSubject: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
  },
  commitDetailCard: {
    marginHorizontal: 10,
    marginBottom: 6,
    padding: 8,
    borderWidth: 1,
    borderRadius: 6,
    gap: 3,
  },
  commitDetailHash: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
  },
  commitDetailSubject: {
    fontSize: 12,
    fontWeight: "500",
  },
  commitDetailMeta: {
    fontSize: 11,
  },
  inlinePreviewBox: {
    marginHorizontal: 8,
    marginVertical: 6,
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  inlinePreviewHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderBottomWidth: 1,
    gap: 6,
  },
  inlineToggleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  smallToggleBtn: {
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  smallToggleText: {
    fontSize: 11,
    fontWeight: "600",
  },
  expandTabBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  expandTabBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  inlineDiffViewport: {
    height: 280,
  },
  wideRoot: {
    flex: 1,
    flexDirection: "row",
    minHeight: 0,
  },
  wideLeftPane: {
    width: 280,
    flexShrink: 0,
    borderRightWidth: 1,
    minHeight: 0,
  },
  wideLeftHeader: {
    paddingHorizontal: 10,
    paddingVertical: 10,
    gap: 6,
    borderBottomWidth: 1,
  },
  liveBadgeText: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
    fontWeight: "700",
  },
  wideStatLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  wideStatText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  wideRightPane: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  diffHeaderBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
    gap: 10,
    flexWrap: "wrap",
  },
  diffMetaLeft: {
    flex: 1,
    minWidth: 200,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  repoChip: {
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    flexShrink: 0,
  },
  repoChipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  selectedPathText: {
    flexShrink: 1,
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 12,
    fontWeight: "600",
  },
  scopeBadge: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 1,
    flexShrink: 0,
  },
  scopeBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  diffHashText: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
    flexShrink: 0,
  },
  emptyMetaText: {
    fontSize: 12,
  },
  diffControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 0,
  },
  segmentedControl: {
    flexDirection: "row",
    borderWidth: 1,
    borderRadius: 6,
    overflow: "hidden",
  },
  segmentBtn: {
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  segmentBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  controlBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  controlBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
});
