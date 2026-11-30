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
import {
  AddProjectModal, // 引入公共现场新增本地项目弹窗（MRW-001 三处复用之一，AC-MRW001-08）
  filterPendingAddedProjects, // 引入待同步项目过滤函数，确保 useProjects 推送前不丢失展示、到达后自动去重
  mergeAddedProjectSelection, // 引入本地新增缓存双键幂等合并函数
  type AddedProjectResult, // 引入项目注册成功回调结构类型
  type ProjectListItem, // 引入轻量项目描述符类型
} from "./AddProjectModal"; // 复用 AddProjectModal 及其辅助函数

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
  const [addProjectOpen, setAddProjectOpen] = useState(false); // 控制公共 AddProjectModal 显隐（AC-MRW001-08）
  const [localAddedProjects, setLocalAddedProjects] = useState<ProjectListItem[]>([]); // 缓存本弹窗刚注册但尚未推送进 useProjects 的临时项目

  useEffect(() => {
    if (!open) {
      setSelected(null);
      setAlias("");
      setBaseBranch("main");
      setBaseEdited(false);
      setBranch(`feat/${workspaceSlug}`);
      setSubmitError(null);
      setAddProjectOpen(false); // 关闭追加弹窗时同步关闭嵌套的新增项目弹窗
      setLocalAddedProjects([]); // 关闭追加弹窗时清空临时新增项目缓存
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
  const knownProjectIds = useMemo( // 收集 useProjects 当前已推送到达的项目 ID 集合用于自动去重
    () => new Set(projectRefs.map((ref) => ref.id)), // 映射 ProjectRef ID
    [projectRefs], // 快照更新时重算
  ); // 结束已知 ID 集合
  const pendingAddedProjects = useMemo( // 筛选仍待 useProjects 推送的新注册项目，避免注册后列表短暂不可见
    () => filterPendingAddedProjects(localAddedProjects, knownProjectIds), // 快照到达后自动消去临时行
    [knownProjectIds, localAddedProjects], // 依赖快照与临时缓存
  ); // 结束待同步列表计算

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

  const handleProjectAdded = useCallback( // AddProjectModal 成功回调：幂等记录缓存并立即自动选中待追加仓库（TC-MRW001-20）
    (added: AddedProjectResult) => { // 接收服务端确认注册或复用的项目结果
      const nextItem: ProjectListItem = { // 构造临时回退展示项
        projectId: added.projectId, // 项目 ID
        rootPath: added.rootPath, // 规范化仓根路径
        displayName: added.displayName, // 展示名
      }; // 结束构造
      setLocalAddedProjects((prev) => mergeAddedProjectSelection(prev, [nextItem])); // 幂等合并入临时缓存，防止重复行
      handleSelectProject({ // 自动选中新注册的项目并填充默认 alias 与分支配置
        projectId: added.projectId, // 透传新 Project ID
        repoRoot: added.rootPath, // 透传规范化仓根
        displayName: added.displayName, // 透传展示名
      }); // 结束自动选中
      setAddProjectOpen(false); // 关闭新增项目弹窗返回追加表单
    },
    [handleSelectProject], // 依赖选中处理函数
  ); // 结束新增项目回调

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
    <>
      <Modal
        open={open}
        onOpenChange={onOpenChange}
        title="追加子仓库到工作区"
        // Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复追加子仓库弹窗标题图标不显示（影响 AttachRepoModal）
        icon={<Icon name="FolderPlus" size={16} color={theme.colors.foreground} />}
      >
      <Modal.Content>
        <View style={styles.stack}>
          {/* 仓库选择标题行：右侧挂载「+ 新增本地项目」入口，支持现场注册并自动选中（TC-MRW001-20） */}
          <View style={styles.sectionHeaderRow}>
            <Text style={[styles.sectionLabel, { color: theme.colors.foreground }]}>
              1. 选择本地 Git 仓库
            </Text>
            <Pressable
              onPress={() => setAddProjectOpen(true)} // 打开公共 AddProjectModal 现场添加本地项目
              accessibilityRole="button" // 无障碍角色
              accessibilityLabel="新增本地项目" // 无障碍名称供 E2E 定位
              style={[
                styles.addProjectBtn, // 紧凑按钮布局
                { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1 }, // 强调边框
              ]}
            >
              <Icon name="Plus" size={13} color={theme.colors.accent} />
              <Text style={[styles.addProjectBtnText, { color: theme.colors.accent }]}>
                新增本地项目
              </Text>
            </Pressable>
          </View>
          {projectRefs.length === 0 && pendingAddedProjects.length === 0 ? (
            <View
              style={[
                styles.emptyBox, // 空列表引导容器
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 卡片底色
              ]}
            >
              <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                当前主机暂无可用 Git 项目。
              </Text>
              <Pressable
                onPress={() => setAddProjectOpen(true)} // 空态直接引导打开 AddProjectModal
                accessibilityRole="button" // 无障碍角色
                accessibilityLabel="新增本地项目" // 无障碍名称
                style={[
                  styles.addProjectBtn, // 按钮样式
                  { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent }, // 空态主按钮高亮
                ]}
              >
                <Icon name="Plus" size={13} color={theme.colors.accentForeground} />
                <Text style={[styles.addProjectBtnText, { color: theme.colors.accentForeground }]}>
                  新增本地项目
                </Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.listStack}>
              {/* 尚未推送进 useProjects 的刚注册项目置顶临时渲染，推送到达后自动去重 */}
              {pendingAddedProjects.map((added) => { // 遍历待同步新项目
                const isSelected = selected?.projectId === added.projectId; // 判定选中态
                const isAttached = existingRoots.has(added.rootPath); // 判定是否已在当前工作区中
                return ( // 复用与 AttachCandidateRow 一致的单选行样式
                  <Pressable
                    key={`pending:${added.projectId}`} // 唯一键避免与后续快照冲突
                    onPress={() =>
                      handleSelectProject({ // 点击选中该临时项目
                        projectId: added.projectId, // 项目 ID
                        repoRoot: added.rootPath, // 仓根路径
                        displayName: added.displayName, // 展示名
                      })
                    }
                    style={[
                      styles.candidateRow, // 行样式
                      {
                        borderColor: isSelected ? theme.colors.accent : theme.colors.border, // 选中边框色
                        backgroundColor: isSelected ? theme.colors.surface2 : theme.colors.surface1, // 选中背景色
                      },
                    ]}
                  >
                    <Icon
                      name={isSelected ? "CheckCircle2" : "Circle"} // 白名单核验图标
                      size={15} // 图标尺寸
                      color={isSelected ? theme.colors.accent : theme.colors.foregroundMuted} // 状态色
                    />
                    <View style={styles.candidateText}>
                      <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
                        {added.displayName}
                        {isAttached ? "（已在当前工作区中）" : ""}
                      </Text>
                      <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                        {added.rootPath}
                      </Text>
                    </View>
                  </Pressable>
                ); // 结束临时行渲染
              })}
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
      {/* 以兄弟节点挂载公共现场新增项目弹窗，避免嵌套在父 Modal children 内引起焦点/层级冲突（AC-MRW001-08） */}
      <AddProjectModal
        visible={addProjectOpen} // 绑定新增项目弹窗开关
        hostId={hostId} // 透传当前目标主机 ID
        theme={theme} // 透传当前主题色板
        onClose={() => setAddProjectOpen(false)} // 关闭弹窗回调
        onProjectAdded={handleProjectAdded} // 注册成功后自动选中回调
      />
    </>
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
  sectionHeaderRow: { // 标题与右侧「+ 新增本地项目」按钮横排布局
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 左右两端对齐
    gap: 8, // 间距
  },
  addProjectBtn: { // 新增本地项目按钮样式
    flexDirection: "row", // 图标+文字横排
    alignItems: "center", // 垂直居中
    gap: 4, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 8, // 左右内边距
    paddingVertical: 4, // 上下内边距
  },
  addProjectBtnText: { // 新增本地项目按钮文字
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  },
  emptyBox: { // 空列表提示与引导按钮容器
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 12, // 内边距
    gap: 8, // 间距
    alignItems: "flex-start", // 左对齐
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
