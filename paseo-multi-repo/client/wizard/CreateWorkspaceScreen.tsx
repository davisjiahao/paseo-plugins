import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import {
  // 决策 B：单仓提交改用 paseo.projects.ref(projectRef).createWorkspace，移除不再使用的 getPaseoClient
  usePaseo,
  useProject,
  useProjects,
  useRpc,
  useSettings,
  type PluginScreenProps,
  type ProjectRef,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { createWorkspaceRpc, listBranchesRpc } from "../../shared/rpc";
import {
  DEFAULT_WORKSPACE_BASE_DIR,
  RepositorySetSchema,
  SafeAliasSchema,
  SafeBranchNameSchema,
  SafeSlugSchema,
  pluginSettings,
  type BranchList,
  type CreateRepoSpec,
  type RepositorySet,
} from "../../shared/schema";
import {
  basenameOfPath,
  buildMultiRepoWorkspaceCreateInput,
  buildSingleRepoWorkspaceCreateInput,
  formatWorkspacePreviewPath,
  slugifyTitle,
  suggestUniqueAlias,
  type WorkspaceCreateMode,
} from "./repo-utils";

interface SelectedRepoDraft {
  // 决策 B：保留 ProjectRef 供单仓提交直接调用 paseo.projects.ref(projectRef).createWorkspace
  readonly projectRef?: ProjectRef;
  readonly projectId: string;
  readonly repoRoot: string;
  readonly displayName: string;
  readonly alias: string;
  /** 用户显式覆写的基准分支；为 null 时优先取所属仓库的 defaultBranch 或 "main"。 */
  readonly baseBranchOverride: string | null;
  /** 用户显式覆写的目标分支；为 null 时继承顶部统一分支名。 */
  readonly branchOverride: string | null;
}

interface BranchQueryEntry {
  readonly data?: BranchList;
  readonly isLoading: boolean;
  readonly errorMessage?: string;
}

type RepoKeyValue = string;
type StringSet = ReadonlySet<RepoKeyValue>;

interface GitProjectSelectableRowProps {
  readonly projectRef: ProjectRef;
  readonly selectedRoots: StringSet;
  readonly selectedProjectIds: StringSet;
  readonly selectionMode: WorkspaceCreateMode;
  readonly theme: PluginScreenProps["theme"];
  // 决策 B：透传 ProjectRef，使单仓提交可直接构造官方项目句柄
  readonly onToggle: (info: {
    projectRef: ProjectRef;
    projectId: string;
    repoRoot: string;
    displayName: string;
  }) => void;
}

/**
 * 仓库选择行：支持单仓库（单选圆圈）与多仓库（多选方框），实时展示项目名称与路径。
 */
function GitProjectSelectableRow({
  projectRef,
  selectedRoots,
  selectedProjectIds,
  selectionMode,
  theme,
  onToggle,
}: GitProjectSelectableRowProps) {
  const project = useProject(projectRef);
  if (!project) return null;
  const selected = selectedRoots.has(project.rootPath) || selectedProjectIds.has(projectRef.id);
  const checkboxIcon =
    selectionMode === "single"
      ? selected
        ? "CheckCircle2"
        : "Circle"
      : selected
        ? "CheckSquare"
        : "Square";

  return (
    <Pressable
      onPress={() =>
        onToggle({
          // 决策 B：回传完整 projectRef，供 handleSubmit 单仓分支调用 paseo.projects.ref()
          projectRef,
          projectId: projectRef.id,
          repoRoot: project.rootPath,
          displayName: project.displayName,
        })
      }
      style={[
        styles.projectRow,
        {
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        },
      ]}
    >
      <Icon
        // Paseo 0.18.1 Icon 仅支持 PascalCase Lucide 导出表；单/多选图标均命中白名单
        name={checkboxIcon}
        size={16}
        color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <View style={styles.projectRowText}>
        <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
          {project.displayName}
        </Text>
        <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
          {project.rootPath}
        </Text>
      </View>
    </Pressable>
  );
}

interface RepoBranchConfigRowProps {
  readonly hostId: string;
  readonly repo: SelectedRepoDraft;
  readonly unifiedBranch: string;
  readonly slug: string;
  readonly duplicateAlias: boolean;
  readonly theme: PluginScreenProps["theme"];
  readonly onChange: (
    repoRoot: string,
    patch: Partial<Pick<SelectedRepoDraft, "alias" | "baseBranchOverride" | "branchOverride">>,
  ) => void;
  readonly onRemove: (repoRoot: string) => void;
  readonly onBranchState: (repoRoot: string, entry: BranchQueryEntry) => void;
}

/**
 * 单仓配置行（`unified_with_override`）：
 * 经 `useRpc(listBranchesRpc) + useQuery` 拉取仓库默认分支与 worktree 占用映射，支持单仓覆写与占用一键修复。
 */
function RepoBranchConfigRow({
  hostId,
  repo,
  unifiedBranch,
  slug,
  duplicateAlias,
  theme,
  onChange,
  onRemove,
  onBranchState,
}: RepoBranchConfigRowProps) {
  const listBranches = useRpc(listBranchesRpc);
  const query = useQuery({
    queryKey: ["multi-repo", "listBranches", hostId, repo.repoRoot],
    queryFn: () => listBranches({ repoRoot: repo.repoRoot }),
    staleTime: 30_000,
  });

  useEffect(() => {
    onBranchState(repo.repoRoot, {
      data: query.data,
      isLoading: query.isLoading,
      errorMessage: query.error instanceof Error ? query.error.message : undefined,
    });
  }, [onBranchState, query.data, query.error, query.isLoading, repo.repoRoot]);

  const effectiveBaseBranch =
    repo.baseBranchOverride ?? query.data?.defaultBranch ?? "main";
  const effectiveBranch = repo.branchOverride ?? unifiedBranch;
  const occupiedPath = effectiveBranch
    ? query.data?.occupiedByWorktrees[effectiveBranch]
    : undefined;

  const aliasValid = SafeAliasSchema.safeParse(repo.alias).success && !duplicateAlias;
  const baseValid = SafeBranchNameSchema.safeParse(effectiveBaseBranch).success;
  const branchValid = SafeBranchNameSchema.safeParse(effectiveBranch).success;
  const hasConflict = Boolean(occupiedPath);

  const quickBaseOptions = useMemo(() => {
    const list: string[] = [];
    if (query.data?.defaultBranch) list.push(query.data.defaultBranch);
    for (const b of query.data?.localBranches ?? []) {
      if (!list.includes(b)) list.push(b);
      if (list.length >= 4) break;
    }
    return list;
  }, [query.data]);

  const suggestedSuffix = slug.trim() || "ws";

  return (
    <View
      style={[
        styles.repoMatrixCard,
        {
          borderColor: hasConflict || !aliasValid ? theme.colors.statusDanger : theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ]}
    >
      <View style={styles.repoMatrixHeader}>
        <View style={styles.repoMatrixTitleWrap}>
          <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
            {repo.displayName}
          </Text>
          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
            {repo.repoRoot}
          </Text>
        </View>
        <Pressable
          onPress={() => onRemove(repo.repoRoot)}
          style={[styles.iconChip, { borderColor: theme.colors.border }]}
        >
          {/* Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复移除已选仓库按钮图标不显示（影响 CreateWorkspaceScreen） */}
          <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      <View style={styles.matrixGrid}>
        <View style={styles.matrixField}>
          <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
            子仓目录别名 (alias)
          </Text>
          <TextInput
            value={repo.alias}
            onChangeText={(text) => onChange(repo.repoRoot, { alias: text })}
            placeholder="svc-api"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                borderColor: aliasValid ? theme.colors.border : theme.colors.statusDanger,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
              },
            ]}
          />
          {!aliasValid ? (
            <Text style={[styles.miniError, { color: theme.colors.statusDanger }]}>
              {duplicateAlias ? "别名与其他仓库重复" : "仅支持字母/数字/._-，禁止 .."}
            </Text>
          ) : null}
        </View>

        <View style={styles.matrixField}>
          <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
            基准分支 (baseBranch)
          </Text>
          <TextInput
            value={effectiveBaseBranch}
            onChangeText={(text) => onChange(repo.repoRoot, { baseBranchOverride: text })}
            placeholder="main"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                borderColor: baseValid ? theme.colors.border : theme.colors.statusDanger,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
              },
            ]}
          />
          {quickBaseOptions.length > 0 ? (
            <View style={styles.chipRow}>
              {quickBaseOptions.map((branchName) => {
                const active = effectiveBaseBranch === branchName;
                return (
                  <Pressable
                    key={branchName}
                    onPress={() => onChange(repo.repoRoot, { baseBranchOverride: branchName })}
                    style={[
                      styles.miniChip,
                      {
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      },
                    ]}
                  >
                    <Text style={[styles.miniChipText, { color: theme.colors.foreground }]}>
                      {branchName}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>

        <View style={styles.matrixField}>
          <View style={styles.branchLabelRow}>
            <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
              目标分支 (branch)
            </Text>
            {repo.branchOverride !== null ? (
              <Pressable onPress={() => onChange(repo.repoRoot, { branchOverride: null })}>
                <Text style={[styles.linkText, { color: theme.colors.accent }]}>恢复统一分支</Text>
              </Pressable>
            ) : null}
          </View>
          <TextInput
            value={effectiveBranch}
            onChangeText={(text) => onChange(repo.repoRoot, { branchOverride: text })}
            placeholder={unifiedBranch || "feat/my-ws"}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                borderColor:
                  hasConflict || !branchValid ? theme.colors.statusDanger : theme.colors.border,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
              },
            ]}
          />
        </View>
      </View>

      {query.isLoading ? (
        <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
          正在探测仓库分支与 worktree 占用状态...
        </Text>
      ) : null}

      {query.isError ? (
        <Text style={[styles.miniError, { color: theme.colors.statusDanger }]}>
          读取分支列表失败：{query.error instanceof Error ? query.error.message : String(query.error)}
        </Text>
      ) : null}

      {occupiedPath ? (
        <View
          style={[
            styles.conflictBanner,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 },
          ]}
        >
          <View style={styles.conflictTextWrap}>
            {/* Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复分支占用冲突告警图标不显示（影响 CreateWorkspaceScreen） */}
            <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
            <Text style={[styles.miniError, { color: theme.colors.statusDanger, flex: 1 }]}>
              分支 "{effectiveBranch}" 已被现有 worktree 占用（{occupiedPath}），已阻断提交。
            </Text>
          </View>
          <Pressable
            onPress={() =>
              onChange(repo.repoRoot, {
                branchOverride: `${effectiveBranch}-${suggestedSuffix}`,
              })
            }
            style={[styles.fixButton, { backgroundColor: theme.colors.statusDanger }]}
          >
            <Text style={[styles.fixButtonText, { color: theme.colors.accentForeground }]}>
              一键追加 -{suggestedSuffix}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

/**
 * 新建多仓聚合工作区向导页（注册于 `addScreen("create-multi-repo")`）。
 */
export function CreateWorkspaceScreen({
  theme,
  host,
  navigation,
  params,
}: PluginScreenProps) {
  const paseo = usePaseo();
  const toast = useToast();
  const settings = useSettings(pluginSettings);
  const createWorkspace = useRpc(createWorkspaceRpc);

  const projectRefs = useProjects({
    hosts: [host.id],
    where: (p) => p.kind === "git",
    orderBy: ["displayName", "asc"],
  });

  // 统一「新建工作区」支持单仓库 / 多仓库模式切换（需求 2）；若 URL 指定 setId 则自动进入多仓库模式
  const [mode, setMode] = useState<WorkspaceCreateMode>(
    params.mode === "single" && !params.setId ? "single" : "multi",
  );
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("multi-ws");
  const [slugEdited, setSlugEdited] = useState(false);
  const [unifiedBranch, setUnifiedBranch] = useState("feat/multi-ws");
  const [branchEdited, setBranchEdited] = useState(false);
  const [selectedSetId, setSelectedSetId] = useState(undefined as string | undefined);
  const [selectedRepos, setSelectedRepos] = useState([] as SelectedRepoDraft[]);
  const [branchStates, setBranchStates] = useState({} as Record<string, BranchQueryEntry>);

  const [saveAsSet, setSaveAsSet] = useState(false);
  const [newSetName, setNewSetName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(null as string | null);

  const baseDir =
    settings.status === "ready" ? settings.values.workspaceBaseDir : DEFAULT_WORKSPACE_BASE_DIR;
  const repoSets = settings.status === "ready" ? settings.values.repositorySets : [];

  const applyRepositorySet = useCallback(
    (repoSet: RepositorySet) => {
      setSelectedSetId(repoSet.id);
      setSelectedRepos(
        repoSet.repos.map((item) => ({
          projectId: item.projectId,
          repoRoot: item.repoRoot,
          displayName: basenameOfPath(item.repoRoot) || item.alias,
          alias: item.alias,
          baseBranchOverride: item.defaultBaseBranch ?? repoSet.defaultBaseBranch ?? null,
          branchOverride: null,
        })),
      );
      setSubmitError(null);
    },
    [],
  );

  // 若 URL params 指定了 setId，且设置加载完成时自动套用一次
  const [appliedInitialParamSet, setAppliedInitialParamSet] = useState(false);
  useEffect(() => {
    if (appliedInitialParamSet || !params.setId || settings.status !== "ready") return;
    const found = settings.values.repositorySets.find((s) => s.id === params.setId);
    if (found) {
      applyRepositorySet(found);
    }
    setAppliedInitialParamSet(true);
  }, [appliedInitialParamSet, applyRepositorySet, params.setId, settings]);

  const handleTitleChange = useCallback(
    (nextTitle: string) => {
      setTitle(nextTitle);
      if (!slugEdited) {
        const nextSlug = slugifyTitle(nextTitle);
        setSlug(nextSlug);
        if (!branchEdited) {
          setUnifiedBranch(`feat/${nextSlug}`);
        }
      }
    },
    [branchEdited, slugEdited],
  );

  const handleSlugChange = useCallback(
    (nextSlug: string) => {
      setSlug(nextSlug);
      setSlugEdited(true);
      if (!branchEdited) {
        const safePart = nextSlug.trim() || "multi-ws";
        setUnifiedBranch(`feat/${safePart}`);
      }
    },
    [branchEdited],
  );

  const handleModeChange = useCallback((nextMode: WorkspaceCreateMode) => {
    setMode(nextMode);
    setSubmitError(null);
    if (nextMode === "single") {
      // 切回单仓库模式时保留首项所选仓库，清空多仓模板关联（需求 2）
      setSelectedSetId(undefined);
      setSaveAsSet(false);
      setSelectedRepos((prev) => (prev.length > 1 ? [prev[0]!] : prev));
    }
  }, []);

  const handleToggleProject = useCallback(
    (info: {
      projectRef: ProjectRef;
      projectId: string;
      repoRoot: string;
      displayName: string;
    }) => {
      setSelectedSetId(undefined);
      setSelectedRepos((prev) => {
        const exists = prev.some((r) => r.repoRoot === info.repoRoot);
        if (mode === "single") {
          // 单仓库模式采用单选覆盖语义，便于用户直接切换目标仓库
          if (exists) return [];
          return [
            {
              // 决策 B：记录选中项的 projectRef 供单仓提交直接调用 projects.ref(projectRef).createWorkspace
              projectRef: info.projectRef,
              projectId: info.projectId,
              repoRoot: info.repoRoot,
              displayName: info.displayName,
              alias: suggestUniqueAlias(basenameOfPath(info.repoRoot) || info.displayName, []),
              baseBranchOverride: null,
              branchOverride: null,
            },
          ];
        }
        if (exists) {
          return prev.filter((r) => r.repoRoot !== info.repoRoot);
        }
        const alias = suggestUniqueAlias(
          basenameOfPath(info.repoRoot) || info.displayName,
          prev.map((r) => r.alias),
        );
        return [
          ...prev,
          {
            // 决策 B：多仓选择也保存 projectRef，切换单仓模式时可直接沿用
            projectRef: info.projectRef,
            projectId: info.projectId,
            repoRoot: info.repoRoot,
            displayName: info.displayName,
            alias,
            baseBranchOverride: null,
            branchOverride: null,
          },
        ];
      });
    },
    [mode],
  );

  const handleRepoChange = useCallback(
    (
      repoRoot: string,
      patch: Partial<Pick<SelectedRepoDraft, "alias" | "baseBranchOverride" | "branchOverride">>,
    ) => {
      setSelectedRepos((prev) =>
        prev.map((item) => (item.repoRoot === repoRoot ? { ...item, ...patch } : item)),
      );
    },
    [],
  );

  const handleRemoveRepo = useCallback((repoRoot: string) => {
    setSelectedSetId(undefined);
    setSelectedRepos((prev) => prev.filter((item) => item.repoRoot !== repoRoot));
  }, []);

  const handleBranchState = useCallback((repoRoot: string, entry: BranchQueryEntry) => {
    setBranchStates((prev) => {
      const current = prev[repoRoot];
      if (
        current &&
        current.isLoading === entry.isLoading &&
        current.errorMessage === entry.errorMessage &&
        current.data === entry.data
      ) {
        return prev;
      }
      return { ...prev, [repoRoot]: entry };
    });
  }, []);

  const duplicateAliasSet = useMemo(() => {
    const counts = new Map(
      selectedRepos.map((r) => [r.alias.trim().toLowerCase(), 0 as number]),
    );
    for (const r of selectedRepos) {
      const key = r.alias.trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const dups: string[] = [];
    for (const [k, count] of counts.entries()) {
      if (count > 1) dups.push(k);
    }
    return new Set(dups);
  }, [selectedRepos]);

  const validationProblem = useMemo(() => {
    if (!title.trim()) return "请输入工作区标题";
    if (!SafeSlugSchema.safeParse(slug).success) return "工作区 slug 格式不合法";
    if (selectedRepos.length === 0) return "请至少选择一个本地 Git 仓库";
    if (duplicateAliasSet.size > 0) return "存在重复的子仓目录别名，请先修正";

    for (const repo of selectedRepos) {
      const branchState = branchStates[repo.repoRoot];
      if (!branchState || branchState.isLoading) {
        return `正在校验 ${repo.displayName} 的分支占用状态...`;
      }
      if (branchState.errorMessage) {
        return `仓库 ${repo.displayName} 分支读取失败，无法安全创建`;
      }
      if (!SafeAliasSchema.safeParse(repo.alias).success) {
        return `仓库 ${repo.displayName} 的别名不合法`;
      }
      const effectiveBase =
        repo.baseBranchOverride ?? branchState.data?.defaultBranch ?? "main";
      if (!SafeBranchNameSchema.safeParse(effectiveBase).success) {
        return `仓库 ${repo.displayName} 的基准分支不合法`;
      }
      const effectiveBranch = repo.branchOverride ?? unifiedBranch;
      if (!SafeBranchNameSchema.safeParse(effectiveBranch).success) {
        return `仓库 ${repo.displayName} 的目标分支不合法`;
      }
      if (branchState.data?.occupiedByWorktrees[effectiveBranch]) {
        return `仓库 ${repo.displayName} 的分支 "${effectiveBranch}" 已被 worktree 占用`;
      }
    }
    return null;
  }, [branchStates, duplicateAliasSet.size, selectedRepos, slug, title, unifiedBranch]);

  const handleSubmit = useCallback(async () => {
    if (validationProblem) {
      setSubmitError(validationProblem);
      return;
    }

    setSubmitting(true);
    setSubmitError(null);

    try {
      const reposPayload: CreateRepoSpec[] = selectedRepos.map((repo) => {
        const branchState = branchStates[repo.repoRoot];
        const baseBranch =
          (repo.baseBranchOverride ?? branchState?.data?.defaultBranch ?? "main").trim();
        const branch = (repo.branchOverride ?? unifiedBranch).trim();
        return {
          projectId: repo.projectId,
          repoRoot: repo.repoRoot,
          alias: repo.alias.trim(),
          baseBranch,
          branch,
        };
      });

      if (mode === "single") {
        // 决策 B：单仓库模式直接走 Paseo 原生 paseo.projects.ref(projectRef).createWorkspace，不建包装目录与 .multi-repo.json
        const singleRepo = reposPayload[0]!;
        // 优先使用草稿内缓存的 projectRef；若通过 Repository Set 切换单仓则从 projectRefs 按 projectId 查找
        const targetProjectRef =
          selectedRepos[0]?.projectRef ??
          projectRefs.find((ref) => ref.id === singleRepo.projectId);
        if (!targetProjectRef) {
          throw new Error("未找到所选仓库的项目引用，无法创建单仓工作区");
        }
        const created = await paseo.projects.ref(targetProjectRef).createWorkspace(
          buildSingleRepoWorkspaceCreateInput({
            title,
            slug,
            repoRoot: singleRepo.repoRoot,
            projectId: singleRepo.projectId,
            baseBranch: singleRepo.baseBranch,
            branch: singleRepo.branch,
          }),
        );
        toast.show(`工作区「${title.trim()}」创建成功`, { variant: "success" });
        if (navigation?.openWorkspace) {
          navigation.openWorkspace({ workspaceId: created.id, serverId: host.id });
        }
        return;
      }

      const result = await createWorkspace(
        buildMultiRepoWorkspaceCreateInput({
          title,
          slug,
          selectedSetId,
          repos: reposPayload,
        }),
      );

      // 若用户勾选了创建后保存为新 Repository Set，则追加保存（保存失败仅提示，不影响工作区创建结果）
      if (saveAsSet && settings.status === "ready") {
        const setCandidate = RepositorySetSchema.safeParse({
          id: `set-${Date.now().toString(36)}`,
          name: (newSetName.trim() || title.trim()).slice(0, 80),
          repos: reposPayload.map((r) => ({
            projectId: r.projectId,
            repoRoot: r.repoRoot,
            alias: r.alias,
            defaultBaseBranch: r.baseBranch,
          })),
        });
        if (setCandidate.success) {
          const saved = await settings.save(
            {
              ...settings.values,
              repositorySets: [...settings.values.repositorySets, setCandidate.data],
            },
            settings.revision,
          );
          if (!saved) {
            toast.show("工作区已创建，但保存为 Repository Set 失败", { variant: "warning" });
          }
        }
      }

      toast.show(`工作区「${title.trim()}」创建成功`, { variant: "success" });

      if (navigation?.openWorkspace) {
        navigation.openWorkspace({ workspaceId: result.workspaceId, serverId: host.id });
      } else {
        await paseo.workspaces.open(result.meta.rootDir).catch(() => {});
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSubmitError(message);
      toast.error(`创建工作区失败：${message}`);
    } finally {
      setSubmitting(false);
    }
  }, [
    branchStates,
    createWorkspace,
    host.id,
    mode,
    navigation,
    newSetName,
    // 决策 B：单仓分支依赖 paseo.projects 与 projectRefs
    paseo.projects,
    paseo.workspaces,
    projectRefs,
    saveAsSet,
    selectedRepos,
    selectedSetId,
    settings,
    slug,
    title,
    toast,
    unifiedBranch,
    validationProblem,
  ]);

  const selectedRoots = useMemo(
    () => new Set(selectedRepos.map((item) => item.repoRoot)),
    [selectedRepos],
  );
  const selectedProjectIds = useMemo(
    () => new Set(selectedRepos.map((item) => item.projectId)),
    [selectedRepos],
  );

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <View style={styles.headerBlock}>
        <Text style={[styles.screenTitle, { color: theme.colors.foreground }]}>新建工作区</Text>
        <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
          {mode === "single"
            ? `目标主机：${host.label} · 单仓库标准 worktree 模式`
            : `目标主机：${host.label} · 聚合路径预览：${formatWorkspacePreviewPath(baseDir, slug)}`}
        </Text>
      </View>

      {/* 单仓库 / 多仓库模式切换（需求 2） */}
      <View
        style={[
          styles.sectionCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>工作区类型</Text>
        <View style={styles.chipRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="单仓库模式"
            onPress={() => handleModeChange("single")}
            style={[
              styles.setChip,
              {
                borderColor: mode === "single" ? theme.colors.accent : theme.colors.border,
                backgroundColor: mode === "single" ? theme.colors.surface2 : theme.colors.surface0,
              },
            ]}
          >
            <Icon
              name="FolderGit2"
              size={14}
              color={mode === "single" ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text style={[styles.setChipText, { color: theme.colors.foreground }]}>
              单仓库（标准 worktree）
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="多仓库模式"
            onPress={() => handleModeChange("multi")}
            style={[
              styles.setChip,
              {
                borderColor: mode === "multi" ? theme.colors.accent : theme.colors.border,
                backgroundColor: mode === "multi" ? theme.colors.surface2 : theme.colors.surface0,
              },
            ]}
          >
            <Icon
              name="Layers"
              size={14}
              color={mode === "multi" ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text style={[styles.setChipText, { color: theme.colors.foreground }]}>
              多仓库（聚合协同）
            </Text>
          </Pressable>
        </View>
      </View>

      {mode === "multi" && repoSets.length > 0 ? (
        <View
          style={[
            styles.sectionCard,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
            一键套用 Repository Set
          </Text>
          <View style={styles.chipRow}>
            {repoSets.map((setItem) => {
              const active = selectedSetId === setItem.id;
              return (
                <Pressable
                  key={setItem.id}
                  onPress={() => applyRepositorySet(setItem)}
                  style={[
                    styles.setChip,
                    {
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                    },
                  ]}
                >
                  <Icon
                    // Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复预设组合芯片图标不显示（影响 CreateWorkspaceScreen）
                    name="Layers"
                    size={13}
                    color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <Text style={[styles.setChipText, { color: theme.colors.foreground }]}>
                    {setItem.name} ({setItem.repos.length})
                  </Text>
                </Pressable>
              );
            })}
            {selectedSetId ? (
              <Pressable
                onPress={() => {
                  setSelectedSetId(undefined);
                  setSelectedRepos([]);
                }}
                style={[styles.setChip, { borderColor: theme.colors.border }]}
              >
                <Text style={[styles.setChipText, { color: theme.colors.foregroundMuted }]}>
                  清空模板
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      <View
        style={[
          styles.sectionCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
          工作区与统一分支（unified_with_override）
        </Text>
        <View style={styles.matrixGrid}>
          <View style={styles.matrixField}>
            <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
              工作区标题 *
            </Text>
            <TextInput
              value={title}
              onChangeText={handleTitleChange}
              placeholder="例如：支付与订单联调"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                },
              ]}
            />
          </View>

          <View style={styles.matrixField}>
            <View style={styles.branchLabelRow}>
              <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                目录名 (slug) *
              </Text>
              {slugEdited ? (
                <Pressable
                  onPress={() => {
                    const nextSlug = slugifyTitle(title);
                    setSlugEdited(false);
                    setSlug(nextSlug);
                    if (!branchEdited) {
                      setUnifiedBranch(`feat/${nextSlug}`);
                    }
                  }}
                >
                  <Text style={[styles.linkText, { color: theme.colors.accent }]}>跟随标题</Text>
                </Pressable>
              ) : null}
            </View>
            <TextInput
              value={slug}
              onChangeText={handleSlugChange}
              placeholder="pay-order-sync"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  borderColor: SafeSlugSchema.safeParse(slug).success
                    ? theme.colors.border
                    : theme.colors.statusDanger,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                },
              ]}
            />
          </View>

          <View style={styles.matrixField}>
            <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
              统一目标分支 *
            </Text>
            <TextInput
              value={unifiedBranch}
              onChangeText={(text) => {
                setBranchEdited(true);
                setUnifiedBranch(text);
              }}
              placeholder="feat/pay-order-sync"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  borderColor: SafeBranchNameSchema.safeParse(unifiedBranch).success
                    ? theme.colors.border
                    : theme.colors.statusDanger,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                },
              ]}
            />
          </View>
        </View>
      </View>

      <View
        style={[
          styles.sectionCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
          选择本地 Git 仓库 ({selectedRepos.length} 已选)
        </Text>
        {projectRefs.length === 0 ? (
          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
            当前主机尚未添加任何 Git 项目。
          </Text>
        ) : (
          <View style={styles.pickerList}>
            {projectRefs.map((ref) => (
              <GitProjectSelectableRow
                key={ref.key}
                projectRef={ref}
                selectedRoots={selectedRoots}
                selectedProjectIds={selectedProjectIds}
                selectionMode={mode}
                theme={theme}
                onToggle={handleToggleProject}
              />
            ))}
          </View>
        )}
      </View>

      {selectedRepos.length > 0 ? (
        <View style={styles.matrixSection}>
          <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
            {mode === "single" ? "仓库分支配置" : "子仓别名与分支覆写矩阵"}
          </Text>
          {selectedRepos.map((repo) => (
            <RepoBranchConfigRow
              key={repo.repoRoot}
              hostId={host.id}
              repo={repo}
              unifiedBranch={unifiedBranch}
              slug={slug}
              duplicateAlias={duplicateAliasSet.has(repo.alias.trim().toLowerCase())}
              theme={theme}
              onChange={handleRepoChange}
              onRemove={handleRemoveRepo}
              onBranchState={handleBranchState}
            />
          ))}
        </View>
      ) : null}

      {mode === "multi" ? (
        <View
          style={[
            styles.sectionCard,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <View style={styles.switchRow}>
            <View style={styles.switchLabelWrap}>
              <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>
                创建后保存为新的 Repository Set
              </Text>
              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                将本次所选仓库、别名与基准分支保存为可复用模板
              </Text>
            </View>
            <Switch value={saveAsSet} onValueChange={setSaveAsSet} />
          </View>
          {saveAsSet ? (
            <TextInput
              value={newSetName}
              onChangeText={setNewSetName}
              placeholder={title.trim() || "输入新模板名称"}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                },
              ]}
            />
          ) : null}
        </View>
      ) : null}

      {submitError ? (
        <View
          style={[
            styles.errorBanner,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
          ]}
        >
          {/* Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复提交失败横幅告警图标不显示（影响 CreateWorkspaceScreen） */}
          <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
          <Text style={[styles.errorBannerText, { color: theme.colors.statusDanger }]}>
            {submitError}
          </Text>
        </View>
      ) : null}

      <View style={styles.submitRow}>
        <Pressable
          onPress={() => {
            void handleSubmit();
          }}
          disabled={submitting || Boolean(validationProblem)}
          style={[
            styles.submitButton,
            {
              backgroundColor:
                submitting || validationProblem ? theme.colors.surface2 : theme.colors.accent,
            },
          ]}
        >
          <Icon
            // Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复创建工作区主按钮图标不显示（影响 CreateWorkspaceScreen）
            name="FolderPlus"
            size={16}
            color={
              submitting || validationProblem
                ? theme.colors.foregroundMuted
                : theme.colors.accentForeground
            }
          />
          <Text
            style={[
              styles.submitButtonText,
              {
                color:
                  submitting || validationProblem
                    ? theme.colors.foregroundMuted
                    : theme.colors.accentForeground,
              },
            ]}
          >
            {submitting ? "正在创建工作区..." : "创建并打开工作区"}
          </Text>
        </Pressable>
        {validationProblem && !submitting ? (
          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
            {validationProblem}
          </Text>
        ) : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    padding: 16,
    gap: 16,
  },
  headerBlock: {
    gap: 4,
  },
  screenTitle: {
    fontSize: 18,
    fontWeight: "700",
  },
  sectionCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 10,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  setChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  setChipText: {
    fontSize: 12,
    fontWeight: "500",
  },
  matrixSection: {
    gap: 10,
  },
  matrixGrid: {
    gap: 10,
  },
  matrixField: {
    gap: 4,
  },
  branchLabelRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  miniLabel: {
    fontSize: 12,
  },
  linkText: {
    fontSize: 12,
    fontWeight: "500",
  },
  input: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  pickerList: {
    gap: 8,
  },
  projectRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  projectRowText: {
    flex: 1,
    gap: 2,
  },
  itemTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  itemHint: {
    fontSize: 12,
  },
  repoMatrixCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 10,
  },
  repoMatrixHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 8,
  },
  repoMatrixTitleWrap: {
    flex: 1,
    gap: 2,
  },
  iconChip: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 4,
  },
  miniChip: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  miniChipText: {
    fontSize: 11,
  },
  miniError: {
    fontSize: 12,
  },
  conflictBanner: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  conflictTextWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  fixButton: {
    alignSelf: "flex-start",
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  fixButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  switchLabelWrap: {
    flex: 1,
    gap: 2,
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
  },
  errorBannerText: {
    flex: 1,
    fontSize: 13,
  },
  submitRow: {
    gap: 6,
    paddingBottom: 16,
  },
  submitButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    borderRadius: 8,
    paddingVertical: 11,
    paddingHorizontal: 16,
  },
  submitButtonText: {
    fontSize: 14,
    fontWeight: "600",
  },
});
