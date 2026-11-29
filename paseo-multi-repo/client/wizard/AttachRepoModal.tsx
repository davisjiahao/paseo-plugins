import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  useProject,
  useProjects,
  useRpc,
  type ProjectRef,
} from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { attachRepoRpc, listBranchesRpc } from "../../shared/rpc";
import {
  SafeAliasSchema,
  SafeBranchNameSchema,
  type AttachRepoOutput,
  type RepoBinding,
} from "../../shared/schema";
import { basenameOfPath, suggestUniqueAlias } from "./repo-utils";

export interface AttachRepoModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly existingRepos: readonly RepoBinding[];
  readonly hostId: string;
  readonly theme: PluginTheme;
  readonly onAttached?: (result: AttachRepoOutput) => void;
}

interface CandidateProject {
  readonly projectId: string;
  readonly repoRoot: string;
  readonly displayName: string;
}

type RepoPathValue = string;
type RootPathSet = ReadonlySet<RepoPathValue>;

interface AttachCandidateRowProps {
  readonly projectRef: ProjectRef;
  readonly selected: boolean;
  readonly alreadyAttachedRoots: RootPathSet;
  readonly theme: PluginTheme;
  readonly onSelect: (candidate: CandidateProject) => void;
}

function AttachCandidateRow({
  projectRef,
  selected,
  alreadyAttachedRoots,
  theme,
  onSelect,
}: AttachCandidateRowProps) {
  const project = useProject(projectRef);
  if (!project) return null;

  const isAttached = alreadyAttachedRoots.has(project.rootPath);

  return (
    <Pressable
      onPress={() =>
        onSelect({
          projectId: projectRef.id,
          repoRoot: project.rootPath,
          displayName: project.displayName,
        })
      }
      style={[
        styles.candidateRow,
        {
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        },
      ]}
    >
      <Icon
        // Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；对齐 DiffViewer 使用 CheckCircle2/Circle（影响 AttachRepoModal 单选行）
        name={selected ? "CheckCircle2" : "Circle"}
        size={15}
        color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <View style={styles.candidateText}>
        <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
          {project.displayName}
          {isAttached ? "（已在当前工作区中）" : ""}
        </Text>
        <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
          {project.rootPath}
        </Text>
      </View>
    </Pressable>
  );
}

/**
 * 运行期向已有多仓工作区追加兄弟仓 Modal：复查分支占用冲突后调用 `attachRepoRpc`。
 */
export function AttachRepoModal({
  open,
  onOpenChange,
  workspaceId,
  workspaceSlug,
  existingRepos,
  hostId,
  theme,
  onAttached,
}: AttachRepoModalProps) {
  const toast = useToast();
  const listBranches = useRpc(listBranchesRpc);
  const attachRepo = useRpc(attachRepoRpc);

  const projectRefs = useProjects({
    hosts: [hostId],
    where: (p) => p.kind === "git",
    orderBy: ["displayName", "asc"],
  });

  const [selected, setSelected] = useState<CandidateProject | null>(null);
  const [alias, setAlias] = useState("");
  const [baseBranch, setBaseBranch] = useState("main");
  const [baseEdited, setBaseEdited] = useState(false);
  const [branch, setBranch] = useState(`feat/${workspaceSlug}`);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(null as string | null);

  useEffect(() => {
    if (!open) {
      setSelected(null);
      setAlias("");
      setBaseBranch("main");
      setBaseEdited(false);
      setBranch(`feat/${workspaceSlug}`);
      setSubmitError(null);
    }
  }, [open, workspaceSlug]);

  const branchQuery = useQuery({
    queryKey: ["multi-repo", "listBranches", hostId, selected?.repoRoot ?? ""],
    queryFn: () => listBranches({ repoRoot: selected!.repoRoot }),
    enabled: open && Boolean(selected?.repoRoot),
    staleTime: 30_000,
  });

  useEffect(() => {
    if (!baseEdited && branchQuery.data?.defaultBranch) {
      setBaseBranch(branchQuery.data.defaultBranch);
    }
  }, [baseEdited, branchQuery.data?.defaultBranch]);

  const existingAliases = useMemo(
    () => new Set(existingRepos.map((r) => r.alias.toLowerCase())),
    [existingRepos],
  );
  const existingRoots = useMemo(
    () => new Set(existingRepos.map((r) => r.repoRoot)),
    [existingRepos],
  );

  const handleSelectProject = useCallback(
    (candidate: CandidateProject) => {
      setSelected(candidate);
      setAlias(
        suggestUniqueAlias(
          basenameOfPath(candidate.repoRoot) || candidate.displayName,
          existingRepos.map((r) => r.alias),
        ),
      );
      setBaseEdited(false);
      setBaseBranch("main");
      setBranch(`feat/${workspaceSlug}`);
      setSubmitError(null);
    },
    [existingRepos, workspaceSlug],
  );

  const occupiedPath = branch.trim()
    ? branchQuery.data?.occupiedByWorktrees[branch.trim()]
    : undefined;
  const aliasDuplicate = existingAliases.has(alias.trim().toLowerCase());
  const aliasValid = SafeAliasSchema.safeParse(alias).success && !aliasDuplicate;
  const baseValid = SafeBranchNameSchema.safeParse(baseBranch).success;
  const branchValid = SafeBranchNameSchema.safeParse(branch).success;

  const canSubmit =
    Boolean(selected) &&
    aliasValid &&
    baseValid &&
    branchValid &&
    !occupiedPath &&
    !branchQuery.isLoading &&
    !branchQuery.isError &&
    !submitting;

  const handleAttach = useCallback(async () => {
    if (!selected || !canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await attachRepo({
        workspaceId,
        repo: {
          projectId: selected.projectId,
          repoRoot: selected.repoRoot,
          alias: alias.trim(),
          baseBranch: baseBranch.trim(),
          branch: branch.trim(),
        },
      });
      toast.show(`已追加子仓 ${result.added.alias}`, { variant: "success" });
      onAttached?.(result);
      onOpenChange(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSubmitError(msg);
      toast.error(`追加子仓失败：${msg}`);
    } finally {
      setSubmitting(false);
    }
  }, [
    alias,
    attachRepo,
    baseBranch,
    branch,
    canSubmit,
    onAttached,
    onOpenChange,
    selected,
    toast,
    workspaceId,
  ]);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="追加子仓库到工作区"
      // Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复追加子仓库弹窗标题图标不显示（影响 AttachRepoModal）
      icon={<Icon name="FolderPlus" size={16} color={theme.colors.foreground} />}
    >
      <Modal.Content>
        <View style={styles.stack}>
          <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>
            1. 选择本地 Git 仓库
          </Text>
          {projectRefs.length === 0 ? (
            <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
              当前主机暂无可用 Git 项目。
            </Text>
          ) : (
            <View style={styles.listStack}>
              {projectRefs.map((ref) => (
                <AttachCandidateRow
                  key={ref.key}
                  projectRef={ref}
                  selected={selected?.projectId === ref.id}
                  alreadyAttachedRoots={existingRoots}
                  theme={theme}
                  onSelect={handleSelectProject}
                />
              ))}
            </View>
          )}

          {selected ? (
            <View
              style={[
                styles.configBox,
                {
                  borderColor: occupiedPath ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>
                2. 配置子仓别名与分支
              </Text>
              <View style={styles.fieldGroup}>
                <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                  目录别名 (alias)
                </Text>
                <TextInput
                  value={alias}
                  onChangeText={setAlias}
                  placeholder="svc-worker"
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
                  <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                    {aliasDuplicate ? "该别名已在当前工作区中存在" : "别名格式不合法"}
                  </Text>
                ) : null}
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                  基准分支 (baseBranch)
                </Text>
                <TextInput
                  value={baseBranch}
                  onChangeText={(text) => {
                    setBaseEdited(true);
                    setBaseBranch(text);
                  }}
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
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                  目标分支 (branch)
                </Text>
                <TextInput
                  value={branch}
                  onChangeText={setBranch}
                  placeholder={`feat/${workspaceSlug}`}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.input,
                    {
                      borderColor:
                        occupiedPath || !branchValid
                          ? theme.colors.statusDanger
                          : theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      color: theme.colors.foreground,
                    },
                  ]}
                />
              </View>

              {branchQuery.isLoading ? (
                <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                  正在检查分支占用状态...
                </Text>
              ) : null}

              {occupiedPath ? (
                <View
                  style={[
                    styles.conflictBox,
                    { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                    分支 "{branch.trim()}" 已被现有 worktree 占用（{occupiedPath}），已阻断提交。
                  </Text>
                  <Pressable
                    onPress={() => setBranch(`${branch.trim()}-${workspaceSlug}`)}
                    style={[styles.fixButton, { backgroundColor: theme.colors.statusDanger }]}
                  >
                    <Text style={[styles.fixButtonText, { color: theme.colors.accentForeground }]}>
                      一键追加 -{workspaceSlug}
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          ) : null}

          {submitError ? (
            <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
              {submitError}
            </Text>
          ) : null}

          <View style={styles.footer}>
            <Pressable
              onPress={() => onOpenChange(false)}
              style={[
                styles.footerBtn,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text style={[styles.footerBtnText, { color: theme.colors.foreground }]}>取消</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                void handleAttach();
              }}
              disabled={!canSubmit}
              style={[
                styles.footerBtn,
                {
                  borderColor: canSubmit ? theme.colors.accent : theme.colors.border,
                  backgroundColor: canSubmit ? theme.colors.accent : theme.colors.surface2,
                },
              ]}
            >
              <Text
                style={[
                  styles.footerBtnText,
                  {
                    color: canSubmit
                      ? theme.colors.accentForeground
                      : theme.colors.foregroundMuted,
                  },
                ]}
              >
                {submitting ? "追加中..." : "确认追加"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  stack: {
    gap: 12,
  },
  sectionLabel: {
    fontSize: 13,
    fontWeight: "600",
  },
  listStack: {
    gap: 6,
  },
  candidateRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  candidateText: {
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
  configBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 10,
  },
  fieldGroup: {
    gap: 4,
  },
  miniLabel: {
    fontSize: 11,
  },
  input: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
  },
  errorText: {
    fontSize: 12,
  },
  conflictBox: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 8,
    gap: 6,
  },
  fixButton: {
    alignSelf: "flex-start",
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  fixButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  footer: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 4,
  },
  footerBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  footerBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
});
