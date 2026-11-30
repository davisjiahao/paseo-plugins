import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  useProject,
  useProjects,
  useSettings,
  type PluginSurfaceProps,
  type ProjectRef,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  Modal,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_WORKSPACE_BASE_DIR,
  MultiRepoSettingsSchema,
  RepositorySetSchema,
  SafeAliasSchema,
  SafeBranchNameSchema,
  pluginSettings,
  type MultiRepoSettings,
  type RepositorySet,
  type RepositorySetItem,
} from "../../shared/schema";
import { basenameOfPath, suggestUniqueAlias } from "../wizard/repo-utils";
import {
  AddProjectModal, // 引入公共现场新增本地项目弹窗（MRW-001 三处复用之一，AC-MRW001-08）
  filterPendingAddedProjects, // 引入待同步临时项目过滤函数，确保推送前正常展示、到达后自动去重
  mergeAddedProjectSelection, // 引入本地新增项目双键去重合并函数
  upsertProjectSelection, // 引入草稿仓库列表幂等加入函数（已存在保持勾选不反转取消）
  type AddedProjectResult, // 引入项目添加成功结果类型
  type ProjectListItem, // 引入轻量项目描述符类型
} from "../wizard/AddProjectModal"; // 复用公共弹窗及其辅助逻辑

interface DraftSetRepo {
  readonly projectId: string;
  readonly repoRoot: string;
  readonly displayName: string;
  readonly alias: string;
  readonly defaultBaseBranch: string;
}

type RepoKeyValue = string;
type StringSet = ReadonlySet<RepoKeyValue>;

interface GitProjectCheckRowProps {
  readonly projectRef: ProjectRef;
  readonly selectedRoots: StringSet;
  readonly selectedProjectIds: StringSet;
  readonly theme: PluginSurfaceProps["theme"];
  readonly onToggle: (info: { projectId: string; repoRoot: string; displayName: string }) => void;
}

/**
 * 单个 Git 项目复选行：通过 `useProject` 解析展示名与本地根路径，确保符合 Hooks 调用规则。
 */
function GitProjectCheckRow({
  projectRef,
  selectedRoots,
  selectedProjectIds,
  theme,
  onToggle,
}: GitProjectCheckRowProps) {
  const project = useProject(projectRef);
  if (!project) return null;
  const selected = selectedRoots.has(project.rootPath) || selectedProjectIds.has(projectRef.id);

  return (
    <Pressable
      onPress={() =>
        onToggle({
          projectId: projectRef.id,
          repoRoot: project.rootPath,
          displayName: project.displayName,
        })
      }
      style={[
        styles.pickerRow,
        {
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        },
      ]}
    >
      <View style={styles.pickerRowLeft}>
        <Icon
          // Paseo 0.18.1 Icon 仅查 PascalCase Lucide 导出表；修复设置页仓库勾选框图标不渲染（影响 Repository Sets 选仓列表）
          name={selected ? "CheckSquare" : "Square"}
          size={16}
          color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
        />
        <View style={styles.pickerRowText}>
          <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
            {project.displayName}
          </Text>
          <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
            {project.rootPath}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}

function createSetId(): string {
  return `set-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Repository Sets 与基础工作区路径设置页（注册于 `addSettingsScreen`）。
 */
export function RepoSetsScreen({ theme, host, layout }: PluginSurfaceProps) {
  const settings = useSettings(pluginSettings);
  const toast = useToast();
  const baseDirInputRef = useRef<SettingsInputHandle>(null);

  const projectRefs = useProjects({
    hosts: [host.id],
    where: (p) => p.kind === "git",
    orderBy: ["displayName", "asc"],
  });

  const [baseDirDraft, setBaseDirDraft] = useState(DEFAULT_WORKSPACE_BASE_DIR);
  const [baseDirError, setBaseDirError] = useState(null as string | null);

  // Repository Set 编辑弹窗状态
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingSetId, setEditingSetId] = useState(null as string | null);
  const [setName, setSetName] = useState("");
  const [setDescription, setSetDescription] = useState("");
  const [setDefaultBaseBranch, setSetDefaultBaseBranch] = useState("");
  const [draftRepos, setDraftRepos] = useState([] as DraftSetRepo[]);
  const [editorError, setEditorError] = useState(null as string | null);
  const [addProjectOpen, setAddProjectOpen] = useState(false); // 控制编辑仓库组弹窗内的 AddProjectModal 显隐
  const [localAddedProjects, setLocalAddedProjects] = useState<ProjectListItem[]>([]); // 缓存刚注册但尚未到达 useProjects 快照的临时项目

  const currentValues: MultiRepoSettings | null =
    settings.status === "ready" ? settings.values : null;

  useEffect(() => {
    if (settings.status === "ready") {
      const nextDir = settings.values.workspaceBaseDir;
      setBaseDirDraft(nextDir);
      baseDirInputRef.current?.replaceText(nextDir);
      setBaseDirError(null);
    }
  }, [settings.status, settings.status === "ready" ? settings.values.workspaceBaseDir : ""]);

  const saveFullSettings = useCallback(
    async (nextValues: MultiRepoSettings, successMessage: string) => {
      if (settings.status !== "ready") return false;
      const parsed = MultiRepoSettingsSchema.safeParse(nextValues);
      if (!parsed.success) {
        toast.error(parsed.error.issues[0]?.message ?? "设置校验失败");
        return false;
      }
      const ok = await settings.save(parsed.data, settings.revision);
      if (ok) {
        toast.show(successMessage, { variant: "success" });
      } else {
        toast.error(settings.saveError ?? "保存设置失败，请重试");
      }
      return ok;
    },
    [settings, toast],
  );

  const handleSaveBaseDir = useCallback(async () => {
    if (settings.status !== "ready") return;
    const trimmed = baseDirDraft.trim();
    if (!trimmed) {
      setBaseDirError("工作区基础目录不能为空");
      return;
    }
    setBaseDirError(null);
    await saveFullSettings(
      {
        ...settings.values,
        workspaceBaseDir: trimmed,
      },
      "已保存工作区基础目录",
    );
  }, [baseDirDraft, saveFullSettings, settings]);

  const openCreateSetModal = useCallback(() => {
    setEditingSetId(null);
    setSetName("");
    setSetDescription("");
    setSetDefaultBaseBranch("");
    setDraftRepos([]);
    setEditorError(null);
    setAddProjectOpen(false); // 新建仓库组时确保嵌套新增项目弹窗处于关闭态
    setEditorOpen(true);
  }, []);

  const openEditSetModal = useCallback((target: RepositorySet) => {
    setEditingSetId(target.id);
    setSetName(target.name);
    setSetDescription(target.description ?? "");
    setSetDefaultBaseBranch(target.defaultBaseBranch ?? "");
    setDraftRepos(
      target.repos.map((r) => ({
        projectId: r.projectId,
        repoRoot: r.repoRoot,
        displayName: basenameOfPath(r.repoRoot) || r.alias,
        alias: r.alias,
        defaultBaseBranch: r.defaultBaseBranch ?? "",
      })),
    );
    setEditorError(null);
    setAddProjectOpen(false); // 编辑仓库组时确保嵌套新增项目弹窗处于关闭态
    setEditorOpen(true);
  }, []);

  const handleToggleDraftRepo = useCallback(
    (info: { projectId: string; repoRoot: string; displayName: string }) => {
      setDraftRepos((prev) => {
        const exists = prev.some((item) => item.repoRoot === info.repoRoot);
        if (exists) {
          return prev.filter((item) => item.repoRoot !== info.repoRoot);
        }
        const alias = suggestUniqueAlias(
          basenameOfPath(info.repoRoot) || info.displayName,
          prev.map((item) => item.alias),
        );
        return [
          ...prev,
          {
            projectId: info.projectId,
            repoRoot: info.repoRoot,
            displayName: info.displayName,
            alias,
            defaultBaseBranch: "",
          },
        ];
      });
    },
    [],
  );

  const handleProjectAdded = useCallback((added: AddedProjectResult) => { // AddProjectModal 成功回调：幂等加入 draftRepos（已存在保持勾选不反转取消，TC-MRW001-20）
    const nextListItem: ProjectListItem = { // 构造待同步回退项
      projectId: added.projectId, // 项目 ID
      rootPath: added.rootPath, // 规范化仓根
      displayName: added.displayName, // 展示名
    }; // 结束构造
    setLocalAddedProjects((prev) => mergeAddedProjectSelection(prev, [nextListItem])); // 幂等写入临时展示缓存
    setDraftRepos((prev) => { // 使用 upsertProjectSelection 保证重复选入同一项目不取消勾选、不重复条目
      const alias = suggestUniqueAlias( // 预先为新仓计算唯一目录别名
        basenameOfPath(added.rootPath) || added.displayName, // 优先用路径末级名
        prev.map((item) => item.alias), // 避开草稿中已有别名
      ); // 结束别名生成
      return upsertProjectSelection(prev, { // 幂等合并进 draftRepos
        projectId: added.projectId, // 项目 ID
        repoRoot: added.rootPath, // 规范化仓根路径
        displayName: added.displayName, // 展示名
        alias, // 唯一别名
        defaultBaseBranch: "", // 默认留空走自动检测
      }); // 结束幂等合并
    }); // 结束草稿状态更新
    setEditorError(null); // 清除可能存在的「至少选择一个仓库」报错
    setAddProjectOpen(false); // 关闭新增项目弹窗
  }, []); // 结束新增项目回调

  const handleUpdateDraftRepo = useCallback(
    (repoRoot: string, patch: Partial<Pick<DraftSetRepo, "alias" | "defaultBaseBranch">>) => {
      setDraftRepos((prev) =>
        prev.map((item) => (item.repoRoot === repoRoot ? { ...item, ...patch } : item)),
      );
    },
    [],
  );

  const handleSaveSetModal = useCallback(async () => {
    if (settings.status !== "ready") return;
    setEditorError(null);

    const trimmedName = setName.trim();
    if (!trimmedName) {
      setEditorError("模板名称不能为空");
      return;
    }
    if (draftRepos.length === 0) {
      setEditorError("请至少选择一个本地 Git 仓库");
      return;
    }

    const trimmedDefaultBase = setDefaultBaseBranch.trim();
    if (trimmedDefaultBase && !SafeBranchNameSchema.safeParse(trimmedDefaultBase).success) {
      setEditorError(`默认基准分支 "${trimmedDefaultBase}" 格式不合法`);
      return;
    }

    const seenAliases = new Set(Array.from(draftRepos, () => "").filter(Boolean));
    const items: RepositorySetItem[] = [];
    for (const repo of draftRepos) {
      const aliasRes = SafeAliasSchema.safeParse(repo.alias);
      if (!aliasRes.success) {
        setEditorError(
          `仓库 ${repo.displayName} 的别名 "${repo.alias}" 不合法：${aliasRes.error.issues[0]?.message ?? ""}`,
        );
        return;
      }
      const lowerKey = aliasRes.data.toLowerCase();
      if (seenAliases.has(lowerKey)) {
        setEditorError(`子仓别名重复（忽略大小写）：${aliasRes.data}`);
        return;
      }
      seenAliases.add(lowerKey);

      const repoBase = repo.defaultBaseBranch.trim();
      if (repoBase && !SafeBranchNameSchema.safeParse(repoBase).success) {
        setEditorError(`仓库 ${repo.displayName} 的默认基准分支 "${repoBase}" 不合法`);
        return;
      }

      items.push({
        projectId: repo.projectId,
        repoRoot: repo.repoRoot,
        alias: aliasRes.data,
        ...(repoBase ? { defaultBaseBranch: repoBase } : {}),
      });
    }

    const candidateSet: RepositorySet = {
      id: editingSetId ?? createSetId(),
      name: trimmedName,
      ...(setDescription.trim() ? { description: setDescription.trim() } : {}),
      ...(trimmedDefaultBase ? { defaultBaseBranch: trimmedDefaultBase } : {}),
      repos: items,
    };

    const parsedSet = RepositorySetSchema.safeParse(candidateSet);
    if (!parsedSet.success) {
      setEditorError(parsedSet.error.issues[0]?.message ?? "Repository Set 校验失败");
      return;
    }

    const existingSets = settings.values.repositorySets;
    const nextSets = editingSetId
      ? existingSets.map((item) => (item.id === editingSetId ? parsedSet.data : item))
      : [...existingSets, parsedSet.data];

    const ok = await saveFullSettings(
      {
        ...settings.values,
        repositorySets: nextSets,
      },
      editingSetId ? "已更新 Repository Set" : "已创建 Repository Set",
    );
    if (ok) {
      setEditorOpen(false);
    }
  }, [
    draftRepos,
    editingSetId,
    saveFullSettings,
    setDefaultBaseBranch,
    setDescription,
    setName,
    settings,
  ]);

  const handleDeleteSet = useCallback(
    async (setId: string) => {
      if (settings.status !== "ready") return;
      const nextSets = settings.values.repositorySets.filter((item) => item.id !== setId);
      await saveFullSettings(
        {
          ...settings.values,
          repositorySets: nextSets,
        },
        "已删除 Repository Set",
      );
    },
    [saveFullSettings, settings],
  );

  const selectedRootSet = useMemo(
    () => new Set(draftRepos.map((item) => item.repoRoot)),
    [draftRepos],
  );
  const selectedProjectIdSet = useMemo(
    () => new Set(draftRepos.map((item) => item.projectId)),
    [draftRepos],
  );
  const knownProjectIds = useMemo( // 汇总 useProjects 已同步的项目 ID，用于在快照推送到达后自动去除临时行
    () => new Set(projectRefs.map((ref) => ref.id)), // 抽取所有 ProjectRef ID
    [projectRefs], // 快照变更时重算
  ); // 结束已知 ID 集合
  const pendingAddedProjects = useMemo( // 计算尚在推送途中的新注册项目列表，确保注册后立即正常展示
    () => filterPendingAddedProjects(localAddedProjects, knownProjectIds), // 快照到达后自动去重
    [knownProjectIds, localAddedProjects], // 依赖快照与临时缓存
  ); // 结束待同步项目列表计算

  if (settings.status === "loading") {
    return (
      <View style={styles.centerState}>
        <Loading />
      </View>
    );
  }

  if (settings.status === "error") {
    return (
      <View style={styles.centerState}>
        <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
          加载插件设置失败：{settings.error}
        </Text>
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <ScrollView contentContainerStyle={styles.container}>
        <SettingsSection title="配置异常">
          <SettingsCard>
            <SettingsRow
              label="当前配置校验失败"
              hint={settings.error}
              error="可尝试重置为默认配置以恢复使用"
            />
            <SettingsAction
              label="恢复默认设置"
              actionLabel={settings.saving ? "重置中..." : "重置配置"}
              disabled={settings.saving}
              onPress={() => {
                void settings.reset();
              }}
            />
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    );
  }

  const repoSets = currentValues?.repositorySets ?? [];

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <SettingsSection title="工作区目录配置">
        <SettingsCard>
          <SettingsInput
            ref={baseDirInputRef}
            label="工作区基础目录 (workspaceBaseDir)"
            hint="新建多仓工作区的聚合父目录将在该路径下生成"
            initialValue={baseDirDraft}
            placeholder={DEFAULT_WORKSPACE_BASE_DIR}
            error={baseDirError ?? settings.saveError}
            disabled={settings.saving}
            onChangeText={(text) => {
              setBaseDirDraft(text);
              if (baseDirError) setBaseDirError(null);
            }}
          />
          <SettingsAction
            label="保存基础目录"
            hint={`当前主机：${host.label}`}
            actionLabel={settings.saving ? "保存中..." : "保存"}
            disabled={settings.saving}
            onPress={() => {
              void handleSaveBaseDir();
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Repository Sets 预设模板"
        trailing={
          <Pressable
            hitSlop={6}
            onPress={openCreateSetModal}
            style={[styles.smallButton, { backgroundColor: theme.colors.accent }]}
          >
            {/* Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复设置页新建组合按钮图标不显示（影响 RepoSetsScreen） */}
            <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
            <Text style={[styles.smallButtonText, { color: theme.colors.accentForeground }]}>
              新建组合
            </Text>
          </Pressable>
        }
      >
        {repoSets.length === 0 ? (
          <SettingsCard>
            <SettingsRow
              label="暂无 Repository Set"
              hint="将常用的多服务项目组合保存为模板，在新建多仓工作区时可一键套用"
            />
          </SettingsCard>
        ) : (
          <View style={styles.listStack}>
            {repoSets.map((repoSet) => (
              <SettingsCard key={repoSet.id}>
                {/* 窄屏/compact 下切换为纵向堆叠，避免组合标题与操作按钮互相挤压 */}
                <View style={[styles.setCardHeader, layout.compact && styles.setCardHeaderCompact]}>
                  <View style={[styles.setCardInfo, layout.compact && styles.setCardInfoCompact]}>
                    <Text style={[styles.setTitle, { color: theme.colors.foreground }]}>
                      {repoSet.name}
                    </Text>
                    {repoSet.description ? (
                      <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                        {repoSet.description}
                      </Text>
                    ) : null}
                    <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                      包含 {repoSet.repos.length} 个仓库
                      {repoSet.defaultBaseBranch ? ` · 默认基准分支 ${repoSet.defaultBaseBranch}` : ""}
                    </Text>
                  </View>
                  <View style={styles.cardActions}>
                    <Pressable
                      // 补足移动端触控热区
                      hitSlop={8}
                      onPress={() => openEditSetModal(repoSet)}
                      style={[
                        styles.ghostButton,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      {/* Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复组合卡片编辑图标不显示（影响 RepoSetsScreen） */}
                      <Icon name="Edit2" size={13} color={theme.colors.foreground} />
                      <Text style={[styles.ghostButtonText, { color: theme.colors.foreground }]}>
                        编辑
                      </Text>
                    </Pressable>
                    <Pressable
                      // 补足移动端触控热区
                      hitSlop={8}
                      onPress={() => {
                        void handleDeleteSet(repoSet.id);
                      }}
                      disabled={settings.saving}
                      style={[
                        styles.ghostButton,
                        { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
                      ]}
                    >
                      {/* Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复组合卡片删除图标不显示（影响 RepoSetsScreen） */}
                      <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                      <Text style={[styles.ghostButtonText, { color: theme.colors.statusDanger }]}>
                        删除
                      </Text>
                    </Pressable>
                  </View>
                </View>
                <View style={styles.repoTagList}>
                  {repoSet.repos.map((item) => (
                    <View
                      key={`${repoSet.id}-${item.alias}`}
                      style={[
                        styles.repoTag,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Text style={[styles.repoTagText, { color: theme.colors.foreground }]}>
                        {item.alias}
                        {item.defaultBaseBranch ? ` (${item.defaultBaseBranch})` : ""}
                      </Text>
                    </View>
                  ))}
                </View>
              </SettingsCard>
            ))}
          </View>
        )}
      </SettingsSection>

      <View
        style={[
          styles.tipBox,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        {/* Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复提示条信息图标不显示（影响 RepoSetsScreen） */}
        <Icon name="Info" size={16} color={theme.colors.accent} />
        <Text style={[styles.tipText, { color: theme.colors.foregroundMuted }]}>
          提示：安装本插件后，请前往 Settings &gt; Sidebar 手动选择 Multi-Repo 侧边栏视图，以启用多仓聚合分组、子仓变更汇总与全部折叠操作。
        </Text>
      </View>

      <Modal
        open={editorOpen}
        onOpenChange={setEditorOpen}
        title={editingSetId ? "编辑 Repository Set" : "新建 Repository Set"}
        // Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复新建/编辑组合弹窗标题图标不显示（影响 RepoSetsScreen Modal）
        icon={<Icon name="Layers" size={16} color={theme.colors.foreground} />}
      >
        <Modal.Content>
          <View style={styles.modalStack}>
            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>模板名称 *</Text>
              <TextInput
                value={setName}
                onChangeText={setSetName}
                placeholder="例如：订单支付联调组合"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.textInput,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    color: theme.colors.foreground,
                  },
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>描述（可选）</Text>
              <TextInput
                value={setDescription}
                onChangeText={setSetDescription}
                placeholder="简要说明该组合涵盖的服务职责"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.textInput,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    color: theme.colors.foreground,
                  },
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                默认基准分支（可选）
              </Text>
              <TextInput
                value={setDefaultBaseBranch}
                onChangeText={setSetDefaultBaseBranch}
                placeholder="如 main 或 develop（留空则自动检测仓库默认分支）"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.textInput,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    color: theme.colors.foreground,
                  },
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              {/* 仓库选择标题行：右侧挂载「+ 新增本地项目」入口，支持在设置仓库组时现场新增项目（TC-MRW001-20） */}
              <View style={styles.sectionHeaderRow}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  选择本地 Git 仓库 ({draftRepos.length} 已选)
                </Text>
                <Pressable
                  onPress={() => setAddProjectOpen(true)} // 打开公共 AddProjectModal
                  accessibilityRole="button" // 无障碍角色
                  accessibilityLabel="新增本地项目" // 无障碍名称供 E2E 定位
                  style={[
                    styles.addProjectBtn, // 按钮样式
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
                    styles.emptyPickerBox, // 空态引导容器
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }, // 表面色
                  ]}
                >
                  <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]}>
                    当前主机暂无可用的本地 Git 项目。
                  </Text>
                  <Pressable
                    onPress={() => setAddProjectOpen(true)} // 空态引导打开 AddProjectModal
                    accessibilityRole="button" // 按钮角色
                    accessibilityLabel="新增本地项目" // 无障碍名称
                    style={[
                      styles.addProjectBtn, // 按钮样式
                      { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent }, // 主强调底色
                    ]}
                  >
                    <Icon name="Plus" size={13} color={theme.colors.accentForeground} />
                    <Text style={[styles.addProjectBtnText, { color: theme.colors.accentForeground }]}>
                      新增本地项目
                    </Text>
                  </Pressable>
                </View>
              ) : (
                <View style={styles.pickerList}>
                  {/* 尚未推送进 useProjects 的新注册项目置顶回退渲染，推送到达后自动去重 */}
                  {pendingAddedProjects.map((added) => { // 渲染待同步临时项目行
                    const selected =
                      selectedRootSet.has(added.rootPath) || selectedProjectIdSet.has(added.projectId); // 判定勾选状态
                    return ( // 沿用 GitProjectCheckRow 同款视觉与勾选行为
                      <Pressable
                        key={`pending:${added.projectId}`} // 唯一键
                        onPress={() =>
                          handleToggleDraftRepo({ // 点击可正常切换勾选状态
                            projectId: added.projectId, // 项目 ID
                            repoRoot: added.rootPath, // 仓根路径
                            displayName: added.displayName, // 展示名
                          })
                        }
                        style={[
                          styles.pickerRow, // 行样式
                          {
                            borderColor: selected ? theme.colors.accent : theme.colors.border, // 勾选边框色
                            backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1, // 勾选底色
                          },
                        ]}
                      >
                        <View style={styles.pickerRowLeft}>
                          <Icon
                            name={selected ? "CheckSquare" : "Square"} // 白名单核验勾选图标
                            size={16} // 图标尺寸
                            color={selected ? theme.colors.accent : theme.colors.foregroundMuted} // 状态色
                          />
                          <View style={styles.pickerRowText}>
                            <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
                              {added.displayName}
                            </Text>
                            <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                              {added.rootPath}
                            </Text>
                          </View>
                        </View>
                      </Pressable>
                    ); // 结束临时行渲染
                  })}
                  {projectRefs.map((ref) => (
                    <GitProjectCheckRow
                      key={ref.key}
                      projectRef={ref}
                      selectedRoots={selectedRootSet}
                      selectedProjectIds={selectedProjectIdSet}
                      theme={theme}
                      onToggle={handleToggleDraftRepo}
                    />
                  ))}
                </View>
              )}
            </View>

            {draftRepos.length > 0 ? (
              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  配置子目录别名与单仓基准分支
                </Text>
                <View style={styles.pickerList}>
                  {draftRepos.map((repo) => (
                    <View
                      key={repo.repoRoot}
                      style={[
                        styles.repoConfigCard,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                      ]}
                    >
                      <Text style={[styles.itemTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
                        {repo.displayName}
                      </Text>
                      <Text style={[styles.itemHint, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                        {repo.repoRoot}
                      </Text>
                      {/* compact 窄屏 Modal 内将两列输入框改为纵向堆叠，避免每列过窄无法输入 */}
                      <View style={[styles.inlineInputs, layout.compact && styles.inlineInputsCompact]}>
                        <View style={[styles.inlineField, layout.compact && styles.inlineFieldCompact]}>
                          <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                            目录别名 (alias)
                          </Text>
                          <TextInput
                            value={repo.alias}
                            onChangeText={(text) => handleUpdateDraftRepo(repo.repoRoot, { alias: text })}
                            placeholder="svc-api"
                            placeholderTextColor={theme.colors.foregroundMuted}
                            style={[
                              styles.textInput,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface0,
                                color: theme.colors.foreground,
                              },
                            ]}
                          />
                        </View>
                        <View style={[styles.inlineField, layout.compact && styles.inlineFieldCompact]}>
                          <Text style={[styles.miniLabel, { color: theme.colors.foregroundMuted }]}>
                            基准分支覆盖（可选）
                          </Text>
                          <TextInput
                            value={repo.defaultBaseBranch}
                            onChangeText={(text) =>
                              handleUpdateDraftRepo(repo.repoRoot, { defaultBaseBranch: text })
                            }
                            placeholder={setDefaultBaseBranch || "自动"}
                            placeholderTextColor={theme.colors.foregroundMuted}
                            style={[
                              styles.textInput,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface0,
                                color: theme.colors.foreground,
                              },
                            ]}
                          />
                        </View>
                      </View>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}

            {editorError ? (
              <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                {editorError}
              </Text>
            ) : null}

            <View style={styles.modalFooter}>
              <Pressable
                onPress={() => setEditorOpen(false)}
                style={[
                  styles.footerButton,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Text style={[styles.footerButtonText, { color: theme.colors.foreground }]}>取消</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  void handleSaveSetModal();
                }}
                disabled={settings.saving}
                style={[styles.footerButton, { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent }]}
              >
                <Text style={[styles.footerButtonText, { color: theme.colors.accentForeground }]}>
                  {settings.saving ? "保存中..." : "保存模板"}
                </Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>
      {/* 挂载公共现场新增项目弹窗，注册成功后幂等加入仓库组草稿（AC-MRW001-08 / TC-MRW001-20） */}
      <AddProjectModal
        visible={addProjectOpen} // 绑定弹窗可见性
        hostId={host.id} // 透传当前主机 ID
        theme={theme} // 透传当前主题色板
        onClose={() => setAddProjectOpen(false)} // 关闭弹窗回调
        onProjectAdded={handleProjectAdded} // 注册成功后幂等加入草稿回调
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    padding: 16,
    gap: 20,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  listStack: {
    gap: 12,
  },
  setCardHeader: {
    padding: 12,
    flexDirection: "row",
    // 允许中等窄屏自动换行，防止卡片头溢出
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 12,
  },
  setCardHeaderCompact: {
    // compact 窄屏改为纵向排布，保证信息区与操作按钮各有完整宽度
    flexDirection: "column",
    alignItems: "stretch",
  },
  setCardInfo: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  setCardInfoCompact: {
    // 纵向父容器内取消 flex:1，防止 React Native 高度塌缩
    // QA 实测 RN Web 将 flex:0 编译为 flex-basis:0% 致信息区高度为 0，显式 flexBasis:auto 按内容撑开（仅影响 compact 卡片头）
    flex: 0,
    flexShrink: 0,
    flexBasis: "auto",
  },
  setTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  cardActions: {
    flexDirection: "row",
    gap: 8,
  },
  smallButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
  },
  smallButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  ghostButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
  },
  ghostButtonText: {
    fontSize: 12,
    fontWeight: "500",
  },
  repoTagList: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingHorizontal: 12,
    paddingBottom: 12,
  },
  repoTag: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  repoTagText: {
    fontSize: 12,
  },
  tipBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
  },
  tipText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  modalStack: {
    gap: 14,
  },
  fieldGroup: {
    gap: 6,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: "600",
  },
  sectionHeaderRow: { // 编辑弹窗选仓标题与右侧「+ 新增本地项目」按钮横排
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 左右分布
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
  emptyPickerBox: { // 空列表提示与引导按钮容器
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 12, // 内边距
    gap: 8, // 间距
    alignItems: "flex-start", // 左对齐
  },
  miniLabel: {
    fontSize: 11,
  },
  textInput: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  pickerList: {
    gap: 8,
  },
  pickerRow: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  pickerRowLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  pickerRowText: {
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
  repoConfigCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  inlineInputs: {
    flexDirection: "row",
    gap: 8,
  },
  inlineInputsCompact: {
    // compact 窄屏 Modal 下两列输入框改为纵向堆叠
    flexDirection: "column",
  },
  inlineField: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  inlineFieldCompact: {
    // 纵向堆叠时重置 flex:1，防止输入框高度受压
    // QA 实测 RN Web 下 flex:0（flex-basis:0%）使别名与基准分支输入框重叠 25px，显式 flexBasis:auto 按内容高度堆叠（仅影响 compact Modal）
    flex: 0,
    flexShrink: 0,
    flexBasis: "auto",
  },
  errorText: {
    fontSize: 13,
  },
  modalFooter: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 10,
    paddingTop: 6,
  },
  footerButton: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  footerButtonText: {
    fontSize: 13,
    fontWeight: "600",
  },
});
