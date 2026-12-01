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
  buildAttachedRepoRootSet, // 改动原因：引入归一化已挂载仓根集合纯函数（TC-MRS001-03）；业务背景：按规范化路径识别同源重复仓库；影响范围：AttachRepoModal.tsx
  canSubmitAttachRepo, // 改动原因：引入含去重守卫的提交许可纯函数（TC-MRS001-03）；业务背景：阻断同源仓库重复提交；影响范围：AttachRepoModal.tsx
  evaluateAttachRepoBranchFeedback, // 改动原因：MRS-001 F2 P1-10 引入分支查询失败反馈与重试按钮视图派生纯函数；业务背景：在保留 branchError 守卫下展示错误原因与重试入口；影响范围：AttachRepoModal.tsx
  isRepoRootAlreadyAttached, // 改动原因：引入同源仓根查重纯函数（TC-MRS001-03）；业务背景：禁用候选行并标注「已挂载」；影响范围：AttachRepoModal.tsx
  normalizeRepoRootForCompare, // 改动原因：引入并再导出跨平台仓根归一化纯函数供单测复用；业务背景：去尾斜杠与跨平台路径规范化；影响范围：AttachRepoModal.tsx
} from "./detach-repo-model"; // 复用纯模型层去重函数避免单测拉入 react-native

export {
  buildAttachedRepoRootSet, // 再导出已挂仓根集合构建函数供外部或测试按模块引用
  canSubmitAttachRepo, // 再导出提交许可判定函数
  isRepoRootAlreadyAttached, // 再导出同源已挂载判定函数
  normalizeRepoRootForCompare, // 再导出跨平台归一化路径函数
}; // 结束纯 helper 再导出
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

  const isAttached = isRepoRootAlreadyAttached(project.rootPath, alreadyAttachedRoots); // 改动原因：改用归一化仓根查重替代原始字符串匹配（TC-MRS001-03）；业务背景：消除尾斜杠与跨平台分隔符差异导致的漏检；影响范围：AttachCandidateRow

  return (
    <Pressable
      disabled={isAttached} // 改动原因：对同源已挂载项目硬禁用候选行点击（TC-MRS001-03）；业务背景：阻断用户重复选中已挂载仓库；影响范围：AttachCandidateRow
      accessibilityRole="button" // 声明按钮无障碍角色
      accessibilityLabel={`${project.displayName}${isAttached ? " 已挂载" : ""}`} // 无障碍标签透出「已挂载」状态便于读屏与 E2E 定位
      accessibilityState={{ disabled: isAttached, selected: selected && !isAttached }} // 同步禁用态与选中态给辅助技术
      onPress={() => {
        if (isAttached) return; // 二次防御：禁用态直接短路不触发选中回调
        onSelect({
          projectId: projectRef.id,
          repoRoot: project.rootPath,
          displayName: project.displayName,
        });
      }}
      style={[
        styles.candidateRow,
        {
          borderColor: !isAttached && selected ? theme.colors.accent : theme.colors.border, // 已挂载行强制使用中性边框
          backgroundColor: !isAttached && selected ? theme.colors.surface2 : theme.colors.surface1, // 已挂载行不高亮选中底色
          opacity: isAttached ? 0.55 : 1, // 已挂载行视觉置灰提示不可选
        },
      ]}
    >
      <Icon
        // Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；对齐 DiffViewer 使用 CheckCircle2/Circle（影响 AttachRepoModal 单选行）
        name={isAttached || selected ? "CheckCircle2" : "Circle"} // 已挂载行展示已勾选图标（柔和色）区分待选行
        size={15}
        color={!isAttached && selected ? theme.colors.accent : theme.colors.foregroundMuted} // 仅未挂载选中态高亮主题强调色
      />
      <View style={styles.candidateText}>
        <View style={styles.candidateTitleRow}>
          <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
            {project.displayName}
          </Text>
          {isAttached ? ( // 改动原因：对已挂载项目明确渲染「已挂载」状态徽标（TC-MRS001-03）；业务背景：视觉与语义清晰提示禁用原因；影响范围：AttachCandidateRow
            <View
              style={[
                styles.attachedBadge, // 胶囊徽标布局
                {
                  borderColor: theme.colors.border, // 使用主题边框色
                  backgroundColor: theme.colors.surface2, // 使用主题次级表面色
                },
              ]}
            >
              <Text style={[styles.attachedBadgeText, { color: theme.colors.foregroundMuted }]}>
                已挂载
              </Text>
            </View>
          ) : null}
        </View>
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
  const existingRoots = useMemo( // 改动原因：构建归一化已挂载仓根集合（TC-MRS001-03）；业务背景：统一去尾斜杠与跨平台路径比较；影响范围：AttachRepoModal
    () => buildAttachedRepoRootSet(existingRepos), // 归一化所有已绑定仓库根路径
    [existingRepos], // 成员列表变化时重算
  ); // 结束已挂集合构建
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
      if (isRepoRootAlreadyAttached(candidate.repoRoot, existingRoots)) { // 改动原因：选中回调二次守卫阻断同源已挂载仓（TC-MRS001-03）；业务背景：避免程序化调用绕过禁用行；影响范围：handleSelectProject
        setSubmitError("该仓库已挂载到当前工作区，不可重复添加"); // 提示用户该仓已挂载
        return; // 短路不写入选中态
      } // 结束同源重复守卫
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
    [existingRepos, existingRoots, workspaceSlug],
  );

  const handleProjectAdded = useCallback( // AddProjectModal 成功回调：幂等记录缓存并仅对未挂载新仓自动选中（TC-MRW001-20 / TC-MRS001-03）
    (added: AddedProjectResult) => { // 接收服务端确认注册或复用的项目结果
      const nextItem: ProjectListItem = { // 构造临时回退展示项
        projectId: added.projectId, // 项目 ID
        rootPath: added.rootPath, // 规范化仓根路径
        displayName: added.displayName, // 展示名
      }; // 结束构造
      setLocalAddedProjects((prev) => mergeAddedProjectSelection(prev, [nextItem])); // 幂等合并入临时缓存，防止重复行
      if (isRepoRootAlreadyAttached(added.rootPath, existingRoots)) { // 改动原因：现场新增复用同源已挂项目时禁止自动选中；业务背景：TC-MRS001-03 同源去重闭环；影响范围：handleProjectAdded
        setSubmitError(`仓库「${added.displayName}」已挂载到当前工作区`); // 给出明确反馈
      } else { // 未挂载新项目照常自动选中并填充默认别名与分支
        handleSelectProject({ // 自动选中新注册的项目并填充默认 alias 与分支配置
          projectId: added.projectId, // 透传新 Project ID
          repoRoot: added.rootPath, // 透传规范化仓根
          displayName: added.displayName, // 透传展示名
        }); // 结束自动选中
      } // 结束同源检查
      setAddProjectOpen(false); // 关闭新增项目弹窗返回追加表单
    },
    [existingRoots, handleSelectProject], // 依赖已挂集合与选中处理函数
  ); // 结束新增项目回调

  const occupiedPath = branch.trim()
    ? branchQuery.data?.occupiedByWorktrees[branch.trim()]
    : undefined;
  const selectedAlreadyAttached = Boolean( // 改动原因：实时判定当前已选仓是否因列表更新变为已挂载（TC-MRS001-03）；业务背景：阻断并发重复提交；影响范围：canSubmit 与 handleAttach
    selected && isRepoRootAlreadyAttached(selected.repoRoot, existingRoots), // 归一化查重
  ); // 结束当前选仓已挂判定
  const aliasDuplicate = existingAliases.has(alias.trim().toLowerCase());
  const aliasValid = SafeAliasSchema.safeParse(alias).success && !aliasDuplicate;
  const baseValid = SafeBranchNameSchema.safeParse(baseBranch).success;
  const branchValid = SafeBranchNameSchema.safeParse(branch).success;

  const branchCheckFeedback = evaluateAttachRepoBranchFeedback({ // 改动原因：MRS-001 F2 P1-10 派生分支检查加载态、错误诊断文案与重试按钮可用态；业务背景：branchQuery.isError 时给用户清晰反馈与可点击重试入口，避免永久无提示禁用；影响范围：AttachRepoModal
    hasSelectedRepo: Boolean(selected), // 仅选中候选仓库后展示分支检查反馈
    isLoading: branchQuery.isLoading, // 首次分支查询加载态
    isFetching: branchQuery.isFetching, // 重试拉取在途态
    isError: branchQuery.isError, // 分支查询报错态
    error: branchQuery.error, // 原始分支查询错误对象
  }); // 结束分支检查反馈派生

  const canSubmit = canSubmitAttachRepo({ // 改动原因：复用纯函数统一校验同源去重与全部表单门禁（TC-MRS001-03）；业务背景：确保测试覆盖与运行逻辑 100% 同源；影响范围：AttachRepoModal
    selectedRepoRoot: selected?.repoRoot, // 当前选中仓根
    attachedRoots: existingRoots, // 已挂载归一化仓根集合
    aliasValid, // 别名合法且不重名
    baseValid, // 基准分支合法
    branchValid, // 目标分支合法
    hasOccupiedBranch: Boolean(occupiedPath), // 目标分支是否被占用
    branchLoading: branchQuery.isLoading, // 分支加载态
    branchError: branchQuery.isError, // 保留 branchError 提交阻断守卫（重试成功后自动恢复）
    submitting, // 提交忙碌态
  }); // 结束提交许可计算

  const handleAttach = useCallback(async () => {
    if (!selected || !canSubmit || selectedAlreadyAttached) { // 改动原因：提交入口二次拦截同源已挂载仓库（TC-MRS001-03）；业务背景：防止竞态下重复调用 attachRepoRpc；影响范围：handleAttach
      if (selectedAlreadyAttached) { // 给出明确内联提示
        setSubmitError("该仓库已挂载到当前工作区，不可重复添加"); // 内联报错
      } // 结束提示分支
      return; // 阻断提交
    } // 结束二次守卫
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
    selectedAlreadyAttached, // 改动原因：将已挂载实时标志纳入依赖数组防旧闭包；业务背景：TC-MRS001-03；影响范围：handleAttach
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
                const isAttached = isRepoRootAlreadyAttached(added.rootPath, existingRoots); // 改动原因：临时新项目行同样使用归一化仓根查重（TC-MRS001-03）；业务背景：与正式列表行为一致；影响范围：AttachRepoModal
                return ( // 复用与 AttachCandidateRow 一致的单选行样式与已挂载禁用态
                  <Pressable
                    key={`pending:${added.projectId}`} // 唯一键避免与后续快照冲突
                    disabled={isAttached} // 同源已挂载项目硬禁用点击
                    accessibilityRole="button" // 声明按钮角色
                    accessibilityLabel={`${added.displayName}${isAttached ? " 已挂载" : ""}`} // 无障碍标签透出「已挂载」
                    accessibilityState={{ disabled: isAttached, selected: isSelected && !isAttached }} // 同步禁用与选中态
                    onPress={() => {
                      if (isAttached) return; // 禁用态短路防误选
                      handleSelectProject({ // 点击选中该临时项目
                        projectId: added.projectId, // 项目 ID
                        repoRoot: added.rootPath, // 仓根路径
                        displayName: added.displayName, // 展示名
                      });
                    }}
                    style={[
                      styles.candidateRow, // 行样式
                      {
                        borderColor: !isAttached && isSelected ? theme.colors.accent : theme.colors.border, // 选中边框色
                        backgroundColor: !isAttached && isSelected ? theme.colors.surface2 : theme.colors.surface1, // 选中背景色
                        opacity: isAttached ? 0.55 : 1, // 已挂载行置灰提示禁用
                      },
                    ]}
                  >
                    <Icon
                      name={isAttached || isSelected ? "CheckCircle2" : "Circle"} // 白名单核验图标
                      size={15} // 图标尺寸
                      color={!isAttached && isSelected ? theme.colors.accent : theme.colors.foregroundMuted} // 状态色
                    />
                    <View style={styles.candidateText}>
                      <View style={styles.candidateTitleRow}>
                        <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
                          {added.displayName}
                        </Text>
                        {isAttached ? ( // 同源已挂载渲染「已挂载」徽标
                          <View
                            style={[
                              styles.attachedBadge, // 徽标容器
                              {
                                borderColor: theme.colors.border, // 主题边框色
                                backgroundColor: theme.colors.surface2, // 次级表面色
                              },
                            ]}
                          >
                            <Text style={[styles.attachedBadgeText, { color: theme.colors.foregroundMuted }]}>
                              已挂载
                            </Text>
                          </View>
                        ) : null}
                      </View>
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

              {branchCheckFeedback.showLoading ? ( // 改动原因：MRS-001 F2 P1-10 统一由 branchCheckFeedback 控制首次加载提示显隐；业务背景：避免与错误卡片重试态文案重叠；影响范围：AttachRepoModal
                <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                  正在检查分支占用状态...
                </Text>
              ) : null}

              {branchCheckFeedback.showError ? ( // 改动原因：MRS-001 F2 P1-10 在 branchQuery.isError 时渲染明确错误原因与可点击「重试检查分支」按钮；业务背景：解决人工追加遇分支查询报错时永久禁用且无诊断入口问题；影响范围：AttachRepoModal
                <View
                  style={[
                    styles.conflictBox, // 复用高对比告警卡片容器
                    {
                      borderColor: theme.colors.statusDanger, // 遵循主题危险色边框规范
                      backgroundColor: theme.colors.surface0, // 使用基础表面底色保证可读性
                    },
                  ]}
                >
                  <View style={styles.branchErrorHeader}>
                    <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
                    <Text style={[styles.errorText, styles.branchErrorText, { color: theme.colors.statusDanger }]}>
                      {branchCheckFeedback.errorMessage}
                    </Text>
                  </View>
                  <Pressable
                    accessibilityRole="button" // 声明无障碍按钮角色
                    accessibilityLabel="重试检查分支" // 明确无障碍名称便于读屏与测试定位
                    accessibilityState={{ disabled: !branchCheckFeedback.canRetry }} // 同步禁用态给辅助技术
                    disabled={!branchCheckFeedback.canRetry} // 重试请求在途期间禁用防连点
                    onPress={() => {
                      void branchQuery.refetch(); // 原地重试分支查询，保留当前所选仓库、别名、基准分支与目标分支表单值
                    }}
                    style={[
                      styles.retryBranchBtn, // 紧凑图标+文案横排按钮样式
                      {
                        borderColor: theme.colors.statusDanger, // 危险色描边标识重试恢复动作
                        backgroundColor: theme.colors.surface1, // 次级表面底色
                        opacity: branchCheckFeedback.canRetry ? 1 : 0.6, // 重试中降不透明度提供视觉反馈
                      },
                    ]}
                  >
                    <Icon name="RefreshCw" size={13} color={theme.colors.statusDanger} />
                    <Text style={[styles.retryBranchBtnText, { color: theme.colors.statusDanger }]}>
                      {branchCheckFeedback.retryButtonLabel}
                    </Text>
                  </Pressable>
                </View>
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
  candidateTitleRow: { // 改动原因：候选行标题与「已挂载」徽标同行排版（TC-MRS001-03）；业务背景：不挤压长项目名省略号；影响范围：AttachRepoModal
    flexDirection: "row", // 水平排布
    alignItems: "center", // 垂直居中
    gap: 6, // 标题与徽标间距
  },
  attachedBadge: { // 改动原因：「已挂载」状态胶囊徽标样式；业务背景：视觉区分不可选已挂载仓库；影响范围：AttachRepoModal
    borderWidth: 1, // 细边框
    borderRadius: 999, // 胶囊圆角
    paddingHorizontal: 6, // 左右内边距
    paddingVertical: 1, // 上下内边距
  },
  attachedBadgeText: { // 改动原因：「已挂载」徽标文字样式；业务背景：紧凑展示已挂载状态；影响范围：AttachRepoModal
    fontSize: 10, // 紧凑字号
    fontWeight: "600", // 半粗体
  },
  itemTitle: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1, // 允许长名称省略而不挤出「已挂载」徽标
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
  branchErrorHeader: { // 改动原因：MRS-001 F2 P1-10 分支查询失败图标与错误文案横排布局；业务背景：清晰对齐 AlertTriangle 与多行错误原因；影响范围：AttachRepoModal
    flexDirection: "row", // 图标与文字水平排列
    alignItems: "flex-start", // 多行错误文案时顶部对齐图标
    gap: 6, // 图标与文字间距
  },
  branchErrorText: { // 改动原因：MRS-001 F2 P1-10 错误文案允许在横排容器内自动折行；业务背景：避免长报错文本溢出裁剪；影响范围：AttachRepoModal
    flex: 1, // 占满剩余行宽支持自然换行
  },
  retryBranchBtn: { // 改动原因：MRS-001 F2 P1-10 「重试检查分支」按钮样式；业务背景：提供可点击原位重试入口；影响范围：AttachRepoModal
    alignSelf: "flex-start", // 按内容宽度自适应左对齐
    flexDirection: "row", // 刷新图标与按钮文字横排
    alignItems: "center", // 垂直居中对齐
    gap: 5, // 图标与文字间距
    borderWidth: 1, // 细边框强调可点击性
    borderRadius: 6, // 与弹窗其余按钮保持统一圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 5, // 上下内边距
  },
  retryBranchBtnText: { // 改动原因：MRS-001 F2 P1-10 重试按钮文字样式；业务背景：与其余操作按钮字号字重一致；影响范围：AttachRepoModal
    fontSize: 12, // 紧凑字号
    fontWeight: "600", // 半粗体增强可识别性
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
